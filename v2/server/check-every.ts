import type { Database } from "bun:sqlite";
import {
	formatDuration,
	parseDuration,
	readRebalance,
	rebalanceAfterMs,
	setRebalance,
	setRebalanceAuto,
} from "../core/rebalance";
import { forgetRoutingMemory } from "./hooks";
import { recordLog } from "./log";
import type { WriteResult } from "./settings";

/**
 * The writes behind the visible `check every` setting.
 *
 * Kept beside the other setting writes rather than in the RPC handler, so the
 * command surface and the panel share one validation message, one log line and
 * one routing-memory reset. The stored values keep their old internal names so
 * a database written by an earlier version still carries the chosen interval.
 */
function checkEveryMessage(ms: number) {
	return ms > 0
		? `Limited credentials are checked every ${formatDuration(ms)}.`
		: "Limited credentials are no longer checked on a timer.";
}

export function writeCheckEvery(db: Database, value: string): WriteResult {
	const parsed = parseDuration(value);
	if (!parsed.ok) return { message: parsed.error, ok: false };
	setRebalance(db, value);
	// The field is authoritative over the switch in both directions: a length of
	// zero turns the check off, and any positive length turns it back on.
	const shut = parsed.ms !== undefined && parsed.ms <= 0;
	setRebalanceAuto(db, !shut);
	// A new interval starts the clock again: the old check time would make the
	// first check happen at a moment nobody chose.
	forgetRoutingMemory(db);
	const ms = rebalanceAfterMs(db);
	recordLog(
		"config",
		ms > 0 ? `check every ${formatDuration(ms)}` : "check every off",
	);
	return { message: checkEveryMessage(ms), ok: true };
}

export function writeCheckEveryAuto(
	db: Database,
	enabled: boolean,
): WriteResult {
	if (!enabled) {
		setRebalanceAuto(db, false);
		forgetRoutingMemory(db);
		recordLog("config", "check every off");
		return {
			message: "Limited credentials are no longer checked on a timer.",
			ok: true,
		};
	}
	// Switching it on has to mean something: a stored zero would leave the
	// toggle on and the check still off, so that length is cleared and the
	// built-in interval comes back. Any other length is the user's and stays.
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
	recordLog("config", `check every ${formatDuration(ms)}`);
	return { message: checkEveryMessage(ms), ok: true };
}
