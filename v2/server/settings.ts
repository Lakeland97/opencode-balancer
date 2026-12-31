import type { Database } from "bun:sqlite";
import {
	CONTEXT_KEEP_DEFAULT,
	DEFAULT_PERCENT,
	formatTokens,
	parseBuffer,
	parseContextKeep,
	parseLimit,
	parseUnknownWindow,
	readActiveTurnTrim,
	readBuffer,
	readContextKeep,
	readUnknownWindowTokens,
	type SizeOrShare,
	setActiveTurnTrim,
	setBuffer,
	setBufferEnforcement,
	setContextKeep,
	setContextMode,
	setLimit,
	setModelLimit,
	setToolResultCollapse,
	setUnknownWindowMode,
	setUnknownWindowSize,
	type UnknownWindowMode,
} from "../core/context";
import { setBalancingEnabled } from "../core/priority";
import { invalidateCatalog } from "./connectors";
import { forgetRoutingMemory } from "./hooks";
import { recordLog } from "./log";

// The `check every` writes live in check-every.ts so their validation message,
// log line and routing-memory reset have one source. These aliases keep the
// older names importable from the settings module while sharing that one body.
export {
	writeCheckEvery,
	writeCheckEvery as writeRebalance,
	writeCheckEveryAuto,
	writeCheckEveryAuto as writeRebalanceAuto,
} from "./check-every";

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

const UNKNOWN_WINDOW_MODES: readonly UnknownWindowMode[] = [
	"auto",
	"largest",
	"smallest",
	"manual",
];

/**
 * Setting writes live here, not in the RPC handlers, because the command
 * surface writes the same settings. One body means one validation message, one
 * log line and one routing-memory reset, whichever front end asked.
 */
/**
 * How unpublished windows are resolved: dynamic consensus across providers,
 * borrowing the largest or smallest published window, or one custom size.
 *
 * The catalogue is invalidated because the resolved window is part of a route,
 * and the panel would otherwise keep showing the old answer for its whole TTL.
 */
export function writeUnknownWindowMode(
	db: Database,
	mode: string,
): WriteResult {
	if (!UNKNOWN_WINDOW_MODES.includes(mode as UnknownWindowMode)) {
		return {
			message: `"${mode}" is not a setting for unpublished windows: give "auto" (dynamic), "largest" (borrow largest published), "smallest" (borrow smallest published) or "manual" (use one custom size).`,
			ok: false,
		};
	}
	const accepted = mode as UnknownWindowMode;
	setUnknownWindowMode(db, accepted);
	invalidateCatalog();
	if (accepted === "auto") {
		recordLog("config", "unpublished windows use dynamic (auto)");
		return {
			message:
				"Unpublished windows use dynamic (auto): the published window most providers agree on, smallest on a tie.",
			ok: true,
		};
	}
	if (accepted === "largest") {
		recordLog(
			"config",
			"unpublished windows borrow the largest published window",
		);
		return {
			message:
				"Unpublished windows borrow the largest published window from an identically named model on another provider.",
			ok: true,
		};
	}
	if (accepted === "smallest") {
		recordLog(
			"config",
			"unpublished windows borrow the smallest published window",
		);
		return {
			message:
				"Unpublished windows borrow the smallest published window from an identically named model on another provider.",
			ok: true,
		};
	}
	const tokens = readUnknownWindowTokens(db);
	if (tokens === undefined) {
		recordLog("config", "unpublished windows use one custom size");
		return {
			message:
				"Unpublished windows use one custom size; no size is stored yet.",
			ok: true,
		};
	}
	const size = formatTokens(tokens);
	recordLog("config", `unpublished windows use the custom size (${size})`);
	return {
		message: `Unpublished windows use the custom size (${size}).`,
		ok: true,
	};
}

/**
 * The one custom size applied to every unknown window: a size only, kept as
 * typed; empty clears it and leaves unknown windows unresolved in manual mode.
 */
export function writeUnknownWindowSize(
	db: Database,
	value: string,
): WriteResult {
	const parsed = parseUnknownWindow(value);
	if (!parsed.ok) return { message: parsed.message, ok: false };
	setUnknownWindowSize(db, value);
	invalidateCatalog();
	const tokens = readUnknownWindowTokens(db);
	if (tokens === undefined) {
		recordLog("config", "the custom size for unpublished windows is unset");
		return {
			message: "The custom size for unpublished windows is unset.",
			ok: true,
		};
	}
	const size = formatTokens(tokens);
	recordLog(
		"config",
		`the custom size for unpublished windows is ${size} tokens`,
	);
	return {
		message: `The custom size for unpublished windows is ${size} tokens.`,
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
 * Whether a conversation at its limit is compacted, rolled or trimmed. The
 * choice decides what the watcher and the context hook do at a breach, so
 * switching it is a configuration write like any other.
 */
export function writeContextMode(db: Database, value: string): WriteResult {
	if (value !== "compact" && value !== "rolling" && value !== "trim") {
		return {
			message: `"${value}" is not a context mode: give "compact", "rolling" or "trim".`,
			ok: false,
		};
	}
	setContextMode(db, value);
	recordLog("config", `context mode ${value}`);
	if (value === "rolling") {
		return {
			message:
				"Context mode is rolling: a conversation at its limit drops to its newest turns.",
			ok: true,
		};
	}
	if (value === "trim") {
		return {
			message:
				"Context mode is trim: a conversation at its limit drops its oldest turns just enough to stay at the limit.",
			ok: true,
		};
	}
	return {
		message:
			"Context mode is compact: a conversation at its limit is summarised.",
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
	const where = parsed.size
		? "tokens" in parsed.size
			? `${formatTokens(parsed.size.tokens)} tokens`
			: describeLimit(parsed.size, "the context limit")
		: "";
	recordLog("config", `the rolling keep is ${where}`);
	return {
		message: `The rolling keep is ${where}.`,
		ok: true,
	};
}

/**
 * Whether rolling/trim may prune inside an active tool/assistant turn instead
 * of waiting for the next genuine user prompt. Turning it off also turns the
 * dependent tool-result collapse off, so the child can never outlive its parent.
 */
export function writeActiveTurnTrim(
	db: Database,
	enabled: boolean,
): WriteResult {
	setActiveTurnTrim(db, enabled);
	if (!enabled) {
		setToolResultCollapse(db, false);
		recordLog(
			"config",
			"active-turn trimming off; tool-result collapse off (needs active-turn trim)",
		);
		return { message: "Active-turn trimming is off.", ok: true };
	}
	recordLog("config", "active-turn trimming on");
	return { message: "Active-turn trimming is on.", ok: true };
}

/**
 * Whether removed tool-result payloads are saved to temp files before being
 * replaced with a stub. Needs active-turn trimming on first.
 */
export function writeToolResultCollapse(
	db: Database,
	enabled: boolean,
): WriteResult {
	if (enabled && !readActiveTurnTrim(db)) {
		return {
			message:
				"Tool-result collapse needs active-turn trim: turn that on first.",
			ok: false,
		};
	}
	setToolResultCollapse(db, enabled);
	recordLog("config", `tool-result collapse ${enabled ? "on" : "off"}`);
	return {
		message: `Tool-result collapse is ${enabled ? "on" : "off"}.`,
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
