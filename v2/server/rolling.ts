import type { Database } from "bun:sqlite";
import {
	effectiveThreshold,
	formatTokens,
	readBufferEnforcement,
	readBufferSpec,
	readCompactPromptTokens,
	readContextKeepTokens,
	readContextMode,
	readLimitSpec,
	readModelLimitSpec,
} from "../core/context";
import type { ActiveContextMessage, RollingMessage } from "../core/rolling";
import {
	estimateOverheadTokens,
	estimateRequestTokens,
	measuredRequestTokens,
	rollMessages,
} from "../core/rolling";
import { BALANCER_PROVIDER_ID } from "./connectors";
import type { SessionTarget } from "./hooks";

/** The threshold a target's shares put its conversation at. */
export function thresholdForTarget(
	db: Database,
	target: SessionTarget,
): number {
	return effectiveThreshold({
		buffer: readBufferSpec(db),
		bufferEnforcement: readBufferEnforcement(db),
		globalLimit: readLimitSpec(db),
		modelLimit: readModelLimitSpec(db, target.familyKey),
		// The measured summary-instruction size, so a reserve the user made tiny
		// still leaves the request that compacts this conversation somewhere to go.
		promptTokens: readCompactPromptTokens(db),
		realContext: target.context,
	});
}

/** A row the session has run, and the threshold its shares put it at. */
export type WeighedTarget = { target: SessionTarget; threshold: number };

/**
 * Every model the session has run, weighed, smallest first: a conversation that
 * moves between models has to fit all of them, so the tightest window is the
 * one that decides. Taking the newest instead let a wide model's window govern
 * a narrow model's request.
 */
export function weighTargets(
	db: Database,
	targets: readonly SessionTarget[],
): WeighedTarget[] {
	return targets
		.map((target) => ({ target, threshold: thresholdForTarget(db, target) }))
		.filter((entry) => entry.threshold > 0)
		.sort((left, right) => left.threshold - right.threshold);
}

/** The event a primary model request hands the context hook. */
export type RollingContextEvent<M extends RollingMessage = RollingMessage> = {
	sessionID: string;
	/** Which provider the request is for; only the balancer's rows are ours. */
	model: { providerID?: unknown };
	system?: readonly unknown[];
	tools?: Readonly<Record<string, unknown>>;
	messages: M[];
};

/**
 * The rolling and trim windows enforced on the way out.
 *
 * In `rolling` and `trim` modes the watcher never asks the host to compact;
 * instead this hook looks at each primary request before it is sent. While the
 * conversation is under its threshold the request goes out untouched. Once it
 * is over, the hook drops the oldest whole turns, snapping to a user-message
 * boundary so no tool result is left without its call, and leaves the stored
 * history alone.
 *
 * In `rolling` mode it keeps only the newest whole turns that fit the kept
 * size, so the next step's measured size falls back to roughly the keep and the
 * window rolls forward a turn at a time as the conversation grows again. In
 * `trim` mode it instead gives the conversation the whole threshold less the
 * request's system and tool overhead, so only what exceeds the limit is dropped
 * and the newest turns stay until they actually reach it.
 *
 * The trigger size comes from OpenCode itself when it reports one: the last
 * completed step's measured prompt plus the host-style estimate of messages
 * added after it. Only when no measured step is available does it fall back to
 * counting the request directly. A request without a balancer-routed session,
 * or one whose messages would not yield safely, is left alone.
 */
export function createRollingHook(input: {
	db: Database;
	resolve: (sessionID: string) => SessionTarget[] | Promise<SessionTarget[]>;
	/**
	 * OpenCode's active context for a session, used for its provider-measured
	 * token count. Absent in tests and old hosts, where the request is counted.
	 */
	sessionContext?: (
		sessionID: string,
	) => Promise<readonly ActiveContextMessage[] | undefined>;
	recordLog: (kind: "compact" | "error", text: string) => void;
}) {
	return async <M extends RollingMessage>(
		event: RollingContextEvent<M>,
	): Promise<boolean> => {
		const mode = readContextMode(input.db);
		if (mode !== "rolling" && mode !== "trim") return false;
		// The host fires this hook for every primary request, whoever answers.
		// Only a model the balancer declared is the balancer's to cut; a direct
		// provider's conversation is left for the host to compact.
		if (event.model.providerID !== BALANCER_PROVIDER_ID) return false;

		const targets = await input.resolve(event.sessionID);
		if (targets.length === 0) return false;
		const tightest = weighTargets(input.db, targets)[0];
		if (!tightest) return false;

		let active: readonly ActiveContextMessage[] | undefined;
		if (input.sessionContext) {
			try {
				active = await input.sessionContext(event.sessionID);
			} catch {
				// The session lookup is an optimization, not a requirement: if it
				// fails, count the request rather than breaking the turn.
				active = undefined;
			}
		}
		const estimate =
			measuredRequestTokens(event, active) ?? estimateRequestTokens(event);
		if (estimate < tightest.threshold) return false;

		if (mode === "trim") {
			// The system prompt and tools are not the conversation and cannot be
			// cut, so only what the limit leaves after them is the message budget.
			// A non-positive budget leaves nothing safe to keep and cuts nothing.
			const budget = tightest.threshold - estimateOverheadTokens(event);
			if (!Number.isFinite(budget) || budget <= 0) return false;
			const trimmed = rollMessages(event.messages, budget);
			if (!trimmed) return false;

			event.messages = trimmed.messages;
			input.recordLog(
				"compact",
				`${tightest.target.familyKey}: reached ${estimate} of ${tightest.threshold} tokens; trim dropped ${trimmed.dropped} older messages, keeping ${formatTokens(trimmed.keptTokens)}`,
			);
			return true;
		}

		const keep = readContextKeepTokens(input.db, tightest.threshold);
		const fitted = rollMessages(event.messages, keep);
		if (!fitted) return false;

		event.messages = fitted.messages;
		input.recordLog(
			"compact",
			`${tightest.target.familyKey}: reached ${estimate} of ${tightest.threshold} tokens; rolling dropped ${fitted.dropped} older messages, keeping ${formatTokens(fitted.keptTokens)}`,
		);
		return true;
	};
}
