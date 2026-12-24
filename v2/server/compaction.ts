import type { Database } from "bun:sqlite";
import type { Context } from "@opencode/plugin/promise/plugin";
import { readContextMode } from "../core/context";
import { loadCatalog } from "./connectors";
import { balancerTargetsFor, type SessionTarget } from "./hooks";
import { recordLog } from "./log";
import { createRollingHook, weighTargets } from "./rolling";
import {
	forgetSessionTokens,
	noteSessionTokens,
	sessionWindowKey,
} from "./route-memory";

/** The row and connector a session is running on, as the watcher needs it. */
export type { SessionTarget };

type TokenInfo = {
	input?: number;
	output?: number;
	reasoning?: number;
	cache?: { read?: number; write?: number };
};

/**
 * The tokens a request filled, which is what the model's window has to hold.
 * Cached tokens count: a cached prefix still occupies the prompt. This is the
 * same sum the host itself uses to show a session's context percentage, so the
 * balancer compacts at the point the host would have.
 */
export function contextTokens(tokens: TokenInfo | undefined): number {
	if (!tokens) return 0;
	const part = (value: number | undefined) =>
		typeof value === "number" && Number.isFinite(value) ? value : 0;
	return (
		part(tokens.input) +
		part(tokens.output) +
		part(tokens.reasoning) +
		part(tokens.cache?.read) +
		part(tokens.cache?.write)
	);
}

/** One host event, as much of it as the decision needs. */
export type CompactionEvent = {
	type: string;
	data?: { sessionID?: unknown; tokens?: unknown };
};

/**
 * Replace each row's recorded window with what its provider publishes now.
 *
 * The record says where the conversation ran; it is not evidence of what the
 * provider holds today. A key that is absent means the provider no longer
 * offers that model, so the stored number is the last word and is kept.
 */
export function withPublishedWindows(
	targets: readonly SessionTarget[],
	windows: ReadonlyMap<string, number | undefined>,
): SessionTarget[] {
	return targets.map((target) => {
		const key = sessionWindowKey(target.providerID, target.familyKey);
		return windows.has(key)
			? { ...target, context: windows.get(key) ?? 0 }
			: target;
	});
}

/**
 * Decides when a conversation has filled its window and asks the host to
 * compact it.
 *
 * Kept separate from the event stream so the decision can be driven directly:
 * the stream is wiring, the guard is the part worth proving.
 */
export function createCompactionController(input: {
	db: Database;
	resolve: (sessionID: string) => SessionTarget[] | Promise<SessionTarget[]>;
	compact: (sessionID: string) => Promise<unknown>;
	recordLog: (kind: "compact" | "error", text: string) => void;
}) {
	/** Sessions with a compaction in flight, so one breach compacts once. */
	const inFlight = new Set<string>();

	return {
		/** Feed one event. Returns true when it asked the host to compact. */
		async handle(event: CompactionEvent): Promise<boolean> {
			const sessionID =
				typeof event.data?.sessionID === "string" ? event.data.sessionID : "";
			if (!sessionID) return false;

			// The host compacts for its own reasons too, and a second compaction
			// running alongside the first would only fight it. A compaction is
			// "in flight" from the moment it starts until it ends or fails.
			if (event.type === "session.compaction.started") {
				inFlight.add(sessionID);
				return false;
			}
			if (
				event.type === "session.compaction.ended" ||
				event.type === "session.compaction.failed"
			) {
				inFlight.delete(sessionID);
				// The conversation shrank (or the attempt failed); what was measured
				// before it no longer describes the prompt.
				forgetSessionTokens(input.db, sessionID);
				return false;
			}
			if (event.type !== "session.step.ended") return false;

			// A session the balancer has never routed is somebody else's
			// conversation, and its window is not the one we declared.
			const targets = await input.resolve(sessionID);
			if (targets.length === 0) return false;

			// Every model the session has run, weighed, smallest first: a
			// conversation that moves between models has to fit all of them, so
			// the tightest window is the one that decides.
			const tightest = weighTargets(input.db, targets)[0];
			if (!tightest) return false;

			const threshold = tightest.threshold;
			const tokens = contextTokens(event.data?.tokens as TokenInfo | undefined);
			// Routing uses this so a failover never walks into a target whose
			// window is smaller than the conversation already fills.
			noteSessionTokens(input.db, sessionID, tokens);
			if (readContextMode(input.db) !== "compact") {
				// In rolling and trim modes the context hook cuts the request on
				// its way out; the watcher only keeps routing's size note current
				// and never asks the host to compact. A manual compaction the user
				// ran still clears the guard through its own started/ended events.
				if (tokens < threshold) inFlight.delete(sessionID);
				return false;
			}
			if (tokens < threshold) {
				// Comfortably inside the window, which also means a compaction
				// that was in flight has served its purpose as a guard.
				inFlight.delete(sessionID);
				return false;
			}
			if (inFlight.has(sessionID)) return false;

			inFlight.add(sessionID);
			input.recordLog(
				"compact",
				`${tightest.target.familyKey} reached ${tokens} of ${threshold} tokens; compacting`,
			);
			try {
				await input.compact(sessionID);
			} catch (error) {
				// The guard comes off so the next step can try again: a refused
				// compaction must not leave the conversation with nothing
				// protecting it.
				inFlight.delete(sessionID);
				input.recordLog(
					"error",
					`compaction failed: ${
						error instanceof Error ? error.message : String(error)
					}`,
				);
			}
			return true;
		},
	};
}

/**
 * Watch the host's own events and compact a routed session when its row
 * reaches the threshold its shares put it at.
 */
export async function registerCompaction({
	ctx,
	db,
}: {
	ctx: Context;
	db: Database;
}) {
	/** The window each provider/model publishes right now, by session row key. */
	const windowsFor = async () => {
		const catalog = await loadCatalog(ctx, db);
		const windows = new Map<string, number | undefined>();
		for (const family of catalog.families) {
			for (const target of family.routes) {
				windows.set(
					sessionWindowKey(target.providerID, family.key),
					target.context,
				);
			}
		}
		return windows;
	};

	const resolve = async (sessionID: string) => {
		const targets = balancerTargetsFor(db, sessionID);
		if (targets.length === 0) return targets;
		let windows: Map<string, number | undefined>;
		try {
			windows = await windowsFor();
		} catch {
			return targets;
		}
		return withPublishedWindows(targets, windows);
	};

	const controller = createCompactionController({
		compact: (sessionID) => ctx.session.compact({ sessionID }),
		db,
		recordLog,
		// The catalogue is the claim about a provider **now**; the stored note is
		// only where the conversation last ran. Reading the window from the live
		// catalogue keeps a number recorded hours ago — say, the host's 200k
		// placeholder — from deciding where a conversation is cut today.
		resolve,
	});

	// In rolling and trim modes the watcher never compacts: this hook is what
	// makes room, cutting each primary request once it is over the same
	// threshold the watcher would have compacted at — to the last kept tokens in
	// rolling mode, or to the limit itself in trim mode. It is registered
	// unconditionally and reads the mode per request, so switching modes takes
	// effect without a reload.
	const rolling = createRollingHook({
		db,
		recordLog,
		resolve,
		sessionContext: (sessionID) => ctx.session.context({ sessionID }),
	});
	await ctx.session.hook("context", async (event) => {
		try {
			await rolling(event);
		} catch (error) {
			// A balancer fault must not break the user's request; leave the
			// conversation as the host loaded it and say what went wrong.
			const prefix = readContextMode(db) === "trim" ? "trim" : "rolling";
			recordLog(
				"error",
				`${prefix} check failed: ${
					error instanceof Error ? error.message : String(error)
				}`,
			);
		}
	});

	// The catalogue is read per event (via the cached catalog), so the comment
	// above the resolve explains why the stored window is not trusted.
	void (async () => {
		try {
			for await (const event of ctx.event.subscribe({
				types: [
					"session.step.ended",
					"session.compaction.started",
					"session.compaction.ended",
					"session.compaction.failed",
				],
			})) {
				try {
					await controller.handle(event as unknown as CompactionEvent);
				} catch (error) {
					recordLog(
						"error",
						`compaction check failed: ${
							error instanceof Error ? error.message : String(error)
						}`,
					);
				}
			}
		} catch {
			// The event stream ended; nothing more to watch this run.
		}
	})();
}
