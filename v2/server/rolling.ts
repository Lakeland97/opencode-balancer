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
import type { RollingMessage } from "../core/rolling";
import { estimateRequestTokens, rollMessages } from "../core/rolling";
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
 * The rolling window enforced on the way out.
 *
 * In `rolling` mode the watcher never asks the host to compact; instead this
 * hook looks at each primary request before it is sent. While the conversation
 * is under its threshold the request goes out untouched. Once it is over, the
 * hook drops everything before the newest whole turns that fit the kept size,
 * snapping to a user-message boundary so no tool result is left without its
 * call, and leaves the stored history alone: the provider only sees the tail,
 * so the next step's measured size falls back to roughly the keep and the
 * window rolls forward a turn at a time as the conversation grows again.
 *
 * The estimate mirrors the host's own (system, tool schemas and messages), so
 * the decision is made at the same point the compaction watcher would have made
 * it. A request without a balancer-routed session, or one whose messages would
 * not yield safely, is left alone.
 */
export function createRollingHook(input: {
	db: Database;
	resolve: (sessionID: string) => SessionTarget[] | Promise<SessionTarget[]>;
	recordLog: (kind: "compact" | "error", text: string) => void;
}) {
	return async <M extends RollingMessage>(
		event: RollingContextEvent<M>,
	): Promise<boolean> => {
		if (readContextMode(input.db) !== "rolling") return false;
		// The host fires this hook for every primary request, whoever answers.
		// Only a model the balancer declared is the balancer's to cut; a direct
		// provider's conversation is left for the host to compact.
		if (event.model.providerID !== BALANCER_PROVIDER_ID) return false;

		const targets = await input.resolve(event.sessionID);
		if (targets.length === 0) return false;
		const tightest = weighTargets(input.db, targets)[0];
		if (!tightest) return false;

		const estimate = estimateRequestTokens(event);
		if (estimate < tightest.threshold) return false;

		const keep = readContextKeepTokens(input.db);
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
