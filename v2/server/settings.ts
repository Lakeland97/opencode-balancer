import type { Database } from "bun:sqlite";
import {
	CONTEXT_KEEP_DEFAULT,
	DEFAULT_PERCENT,
	formatTokens,
	parseBuffer,
	parseContextKeep,
	parseLimit,
	readBuffer,
	readContextKeep,
	readContextKeepTokens,
	type SizeOrShare,
	setBuffer,
	setBufferEnforcement,
	setContextKeep,
	setContextMode,
	setLimit,
	setModelLimit,
} from "../core/context";
import { setAssumeWindows, setBalancingEnabled } from "../core/priority";
import {
	formatDuration,
	parseDuration,
	readRebalance,
	rebalanceAfterMs,
	setRebalance,
	setRebalanceAuto,
} from "../core/rebalance";
import { invalidateCatalog } from "./connectors";
import { forgetRoutingMemory } from "./hooks";
import { recordLog } from "./log";

/** The answer every setting write gives: a sentence for the user, or a refusal. */
export type WriteResult = { ok: boolean; message: string };

/**
 * How a limit reads in a sentence: a size in tokens, or a share of the window it
 * is measured against.
 */
function describeLimit(size: SizeOrShare, window: string): string {
	return "tokens" in size
		? formatTokens(size.tokens)
		: `${size.percent}% of ${window}`;
}

/**
 * Setting writes live here, not in the RPC handlers, because the command
 * surface writes the same settings. One body means one validation message, one
 * log line and one routing-memory reset, whichever front end asked.
 */
/**
 * Whether a connector may borrow a window from an identical model elsewhere.
 *
 * The catalogue is invalidated because the borrowed number is part of a route,
 * and the panel would otherwise keep showing the old answer for its whole TTL.
 */
export function writeAssumeWindows(
	db: Database,
	providerID: string,
	enabled: boolean,
): WriteResult {
	setAssumeWindows(db, providerID, enabled);
	invalidateCatalog();
	recordLog(
		"config",
		`${providerID} ${enabled ? "may borrow" : "will not borrow"} windows from identical models elsewhere`,
	);
	return {
		message: enabled
			? `${providerID} now borrows the window of an identically named model when it publishes none.`
			: `${providerID} keeps its window unknown unless it publishes one.`,
		ok: true,
	};
}

export function writeBalancing(db: Database, enabled: boolean): WriteResult {
	setBalancingEnabled(db, enabled);
	// Turning routing back on starts from the order as it now stands; a trail
	// from before the switch describes another world.
	if (enabled) forgetRoutingMemory(db);
	recordLog("config", `automatic balancing ${enabled ? "on" : "off"}`);
	return {
		message: `Automatic balancing ${enabled ? "enabled" : "disabled"}.`,
		ok: true,
	};
}

export function writeBufferEnforcement(
	db: Database,
	value: string,
): WriteResult {
	if (value !== "always" && value !== "necessary") {
		return {
			message: `"${value}" is not when the buffer is enforced: give "always" or "necessary".`,
			ok: false,
		};
	}
	setBufferEnforcement(db, value);
	recordLog(
		"config",
		value === "necessary"
			? "buffer enforced only where it is needed"
			: "buffer always enforced",
	);
	return {
		message:
			value === "necessary"
				? "The buffer is enforced only when the limit has reached what the model holds."
				: "The buffer comes off every cut.",
		ok: true,
	};
}

export function writeContextBuffer(db: Database, value: string): WriteResult {
	const parsed = parseBuffer(value);
	if (!parsed.ok) return { message: parsed.message, ok: false };
	setBuffer(db, value);
	const stored = readBuffer(db);
	recordLog(
		"config",
		stored === undefined
			? "the compaction buffer follows the built-in rule again"
			: `the compaction buffer is ${stored}`,
	);
	return {
		message:
			stored === undefined
				? "the compaction buffer follows the built-in rule again."
				: `the compaction buffer is ${stored}.`,
		ok: true,
	};
}

/**
 * Whether a conversation at its limit is compacted or rolled to its newest
 * turns. The choice decides what the watcher does at a breach, so switching it
 * is a configuration write like any other.
 */
export function writeContextMode(db: Database, value: string): WriteResult {
	if (value !== "compact" && value !== "rolling") {
		return {
			message: `"${value}" is not a context mode: give "compact" or "rolling".`,
			ok: false,
		};
	}
	setContextMode(db, value);
	recordLog("config", `context mode ${value}`);
	return {
		message:
			value === "rolling"
				? "Context mode is rolling: a conversation at its limit drops to its newest turns."
				: "Context mode is compact: a conversation at its limit is summarised.",
		ok: true,
	};
}

/**
 * The rolling keep: how many tokens of the newest turns survive when the window
 * rolls. A size in thousands, kept as typed; empty restores the 15k default.
 */
export function writeContextKeep(db: Database, value: string): WriteResult {
	const parsed = parseContextKeep(value);
	if (!parsed.ok) return { message: parsed.message, ok: false };
	setContextKeep(db, value);
	const stored = readContextKeep(db);
	if (stored === undefined) {
		const size = formatTokens(CONTEXT_KEEP_DEFAULT);
		recordLog(
			"config",
			`the rolling keep follows the default (${size} tokens) again`,
		);
		return {
			message: `The rolling keep is back to the default (${size} tokens).`,
			ok: true,
		};
	}
	const size = formatTokens(readContextKeepTokens(db));
	recordLog("config", `the rolling keep is ${size} tokens`);
	return {
		message: `The rolling keep is ${size} tokens.`,
		ok: true,
	};
}

export function writeContextLimit(db: Database, value: string): WriteResult {
	const parsed = parseLimit(value);
	if (!parsed.ok) return { message: parsed.message, ok: false };
	setLimit(db, value);
	const where =
		parsed.size && describeLimit(parsed.size, "the declared window");
	recordLog(
		"config",
		where ? `context limit ${where}` : "context limit back to the default",
	);
	return {
		message: where
			? `Context limit is ${where}.`
			: `Context limit is back to the default (${DEFAULT_PERCENT}% of the declared window).`,
		ok: true,
	};
}

export function writeModelLimit(
	db: Database,
	key: string,
	value: string,
): WriteResult {
	const parsed = parseLimit(value);
	if (!parsed.ok) return { message: parsed.message, ok: false };
	setModelLimit(db, key, value);
	const where = parsed.size && describeLimit(parsed.size, "its own window");
	recordLog(
		"config",
		where ? `${key} compacts at ${where}` : `${key} follows the global limit`,
	);
	return {
		message: where
			? `${key} compacts at ${where}.`
			: `${key} follows the global limit again.`,
		ok: true,
	};
}

export function writeRebalance(db: Database, value: string): WriteResult {
	const parsed = parseDuration(value);
	if (!parsed.ok) return { message: parsed.error, ok: false };
	setRebalance(db, value);
	// The field is authoritative over the switch in both directions: a length of
	// zero is the window being turned off, and any positive length is it being
	// turned back on. Otherwise the same field would mean two things depending on
	// which way it was last typed, and a length typed while the switch read
	// "off" would do nothing visible.
	const shut = parsed.ms !== undefined && parsed.ms <= 0;
	setRebalanceAuto(db, !shut);
	// A new length is a new balance: the old clock would make the first check
	// happen at a moment nobody chose.
	forgetRoutingMemory(db);
	const ms = rebalanceAfterMs(db);
	recordLog(
		"config",
		ms > 0
			? `rebalance after ${formatDuration(ms)}`
			: "rebalance window off; a row never re-checks the head on its own",
	);
	return {
		message:
			ms > 0
				? `A row checks the head of the order again after ${formatDuration(ms)}.`
				: "A row no longer re-checks the head of the order on its own; only a change to the order moves it.",
		ok: true,
	};
}

export function writeRebalanceAuto(
	db: Database,
	enabled: boolean,
): WriteResult {
	if (!enabled) {
		setRebalanceAuto(db, false);
		forgetRoutingMemory(db);
		recordLog(
			"config",
			"rebalance window off; a row never re-checks the head on its own",
		);
		return {
			message:
				"A row no longer re-checks the head of the order on its own; only a change to the order moves it.",
			ok: true,
		};
	}
	// Switching it on has to mean something: a stored zero would leave the toggle
	// on and the window still shut, so that length is cleared and the built-in
	// one comes back. Any other length is the user's and stays.
	const stored = readRebalance(db);
	const storedWindow = stored === undefined ? undefined : parseDuration(stored);
	if (
		storedWindow?.ok &&
		storedWindow.ms !== undefined &&
		storedWindow.ms <= 0
	) {
		setRebalance(db, "");
	}
	setRebalanceAuto(db, true);
	forgetRoutingMemory(db);
	const ms = rebalanceAfterMs(db);
	recordLog("config", `rebalance after ${formatDuration(ms)}`);
	return {
		message: `A row checks the head of the order again after ${formatDuration(ms)}.`,
		ok: true,
	};
}
