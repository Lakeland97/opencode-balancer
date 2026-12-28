import type { Database } from "bun:sqlite";
import { createHash, randomBytes } from "node:crypto";
import { now } from "../core/time";

/**
 * The credential the user picked with `use`: the row's head until another pick.
 *
 * `use` deliberately does not reorder providers — a credential picked for one
 * model must not become the first provider tried for every other model. That
 * made the pick invisible to routing, though: a stored row still walked its
 * chain from the top, and the sticky note from the last answer outranked the
 * pick, so the button looked like it did nothing whenever the row was already
 * serving somewhere else.
 *
 * The pin is the row's own memory of that choice. It is read before the sticky
 * note and the trail, so every request starts on the picked target while it can
 * serve; a refusal inside the request then fails over from there in the usual
 * way. It outlives a reload and is not erased by an answer.
 *
 * The pick is row-global but consumed per session: every known conversation on
 * the row makes its next primary request on the picked target. Consumption is
 * recorded as a hash of `(secret, sessionID, target)` under a separate settings
 * key (the `use_pin` value itself stays exactly `{providerID, alias, at}`), and
 * the pin clears only once every known session of the row has consumed it — so
 * a pick moves all sessions rather than being spent by the first one. It is
 * also cleared by another pick, by `forgetRoutingMemory`, or when the known
 * conversation set is exceeded (newest 256 win; older sessions re-derive from
 * order instead of holding the pin forever).
 */
export type UsePin = { providerID: string; alias: string; at: number };

/** One hashed consumption per session/target; 64 is plenty and bounded. */
export type UsePinConsumed = {
	secret: string;
	consumed: string[];
	targets: Record<string, string>;
};

const KEY = "use_pin";
const CONSUMED_KEY = "use_pin_consumed";
const CONSUMED_LIMIT = 64;
const KNOWN_SESSION_LIMIT = 256;
/** A session row older than this is stale, matching routing memory's window. */
const SESSION_ROW_TTL_MS = 10 * 60_000;
const ROWS_PREFIX = "session_rows:";

function read(db: Database): UsePin | undefined {
	try {
		const value = db
			.query<{ value: string }, [string]>(
				"SELECT value FROM settings WHERE key = ?",
			)
			.get(KEY)?.value;
		if (value === undefined) return undefined;
		const pin = JSON.parse(value) as UsePin;
		if (
			typeof pin?.providerID !== "string" ||
			typeof pin?.alias !== "string" ||
			typeof pin?.at !== "number"
		) {
			return undefined;
		}
		// Only the three documented fields leave here; a hand-edited or older
		// value carrying extra fields still reads back as the plain pin.
		return { alias: pin.alias, at: pin.at, providerID: pin.providerID };
	} catch {
		return undefined;
	}
}

function writeSetting(db: Database, key: string, value: string) {
	try {
		db.query<unknown, [string, string]>(
			`INSERT INTO settings (key, value) VALUES (?, ?)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
		).run(key, value);
	} catch {}
}

function deleteSetting(db: Database, key: string) {
	try {
		db.query<unknown, [string]>("DELETE FROM settings WHERE key = ?").run(key);
	} catch {}
}

function newSecret() {
	return randomBytes(16).toString("hex");
}

function hashConsumed(secret: string, sessionID: string, targetKey: string) {
	return createHash("sha256")
		.update(`${secret}${sessionID}\u0000${targetKey}`)
		.digest("hex");
}

/** The stored consumed state, or undefined when absent or unreadable. */
export function usePinConsumedFor(db: Database): UsePinConsumed | undefined {
	try {
		const value = db
			.query<{ value: string }, [string]>(
				"SELECT value FROM settings WHERE key = ?",
			)
			.get(CONSUMED_KEY)?.value;
		if (value === undefined) return undefined;
		const raw = JSON.parse(value) as Partial<UsePinConsumed>;
		if (typeof raw?.secret !== "string" || raw.secret === "") return undefined;
		const consumed = Array.isArray(raw.consumed)
			? raw.consumed.filter(
					(entry): entry is string => typeof entry === "string",
				)
			: [];
		const targets: Record<string, string> = {};
		if (raw.targets && typeof raw.targets === "object") {
			for (const [sessionID, targetKey] of Object.entries(raw.targets)) {
				if (typeof targetKey === "string") targets[sessionID] = targetKey;
			}
		}
		return { consumed, secret: raw.secret, targets };
	} catch {
		return undefined;
	}
}

export function writeUsePin(
	db: Database,
	providerID: string,
	alias: string,
	at: number = now(),
) {
	try {
		writeSetting(
			db,
			KEY,
			JSON.stringify({ alias, at, providerID } satisfies UsePin),
		);
		// A new pick is a new instruction: a fresh secret invalidates every hash
		// recorded for the previous pick, so all sessions move to the new target.
		writeSetting(
			db,
			CONSUMED_KEY,
			JSON.stringify({
				consumed: [],
				secret: newSecret(),
				targets: {},
			} satisfies UsePinConsumed),
		);
	} catch {}
}

export function usePinFor(db: Database): UsePin | undefined {
	return read(db);
}

/**
 * Clear the pick and its consumed set together: a stale consumed set must never
 * be interpreted against a later pick's secret.
 */
export function clearUsePin(db: Database) {
	deleteSetting(db, KEY);
	deleteSetting(db, CONSUMED_KEY);
}

/**
 * Forget only the consumed set and its secret, keeping the pin. Used when the
 * routing order is reset so the pick starts being consumed afresh.
 */
export function clearUsePinConsumed(db: Database) {
	const pin = read(db);
	if (pin) {
		writeSetting(
			db,
			CONSUMED_KEY,
			JSON.stringify({
				consumed: [],
				secret: newSecret(),
				targets: {},
			} satisfies UsePinConsumed),
		);
	} else {
		deleteSetting(db, CONSUMED_KEY);
	}
}

/** The old one-shot take, kept for callers and tests that use it directly. */
export function takeUsePin(db: Database): UsePin | undefined {
	const pin = read(db);
	if (pin) clearUsePin(db);
	return pin;
}

type StoredSessionRow = {
	at?: number;
	familyKey?: string;
	providerID?: string;
};

/**
 * The live sessions known to be on a row's family, newest first and bounded to
 * 256. Live `session_rows:<sessionID>` settings are read directly (the same
 * rows the compaction watcher uses) and a session's recency is the newest `at`
 * among its rows for the family; a session older than the row TTL is stale.
 * Sorting is by descending `at`, then descending session id, so the cap is
 * deterministic and an older session never holds the pin forever.
 */
export function knownSessionsForPin(
	db: Database,
	familyKey: string,
	at: number = now(),
): string[] {
	const sessions: Array<{ at: number; sessionID: string }> = [];
	try {
		const stored = db
			.query<{ key: string; value: string }, [string]>(
				"SELECT key, value FROM settings WHERE key LIKE ?",
			)
			.all(`${ROWS_PREFIX}%`);
		for (const entry of stored) {
			let rows: unknown;
			try {
				rows = JSON.parse(entry.value);
			} catch {
				continue;
			}
			if (!Array.isArray(rows)) continue;
			let newest: number | undefined;
			let match = false;
			for (const raw of rows) {
				if (!raw || typeof raw !== "object") continue;
				const row = raw as StoredSessionRow;
				if (row.familyKey !== familyKey) continue;
				match = true;
				const rowAt = typeof row.at === "number" ? row.at : 0;
				if (newest === undefined || rowAt > newest) newest = rowAt;
			}
			if (!match) continue;
			const rowAt = newest ?? 0;
			if (at - rowAt > SESSION_ROW_TTL_MS) continue;
			sessions.push({
				at: rowAt,
				sessionID: entry.key.slice(ROWS_PREFIX.length),
			});
		}
	} catch {
		return [];
	}
	sessions.sort((left, right) => {
		if (right.at !== left.at) return right.at - left.at;
		return right.sessionID < left.sessionID
			? -1
			: right.sessionID > left.sessionID
				? 1
				: 0;
	});
	return sessions.slice(0, KNOWN_SESSION_LIMIT).map((entry) => entry.sessionID);
}

/** The family a consuming session belongs to, from its newest row for the chosen provider. */
function familyForSession(
	db: Database,
	sessionID: string,
	providerID: string,
): string | undefined {
	try {
		const stored = db
			.query<{ value: string }, [string]>(
				"SELECT value FROM settings WHERE key = ?",
			)
			.get(`${ROWS_PREFIX}${sessionID}`)?.value;
		if (stored === undefined) return undefined;
		const rows = JSON.parse(stored) as StoredSessionRow[];
		if (!Array.isArray(rows)) return undefined;
		let best: { at: number; familyKey: string } | undefined;
		for (const row of rows) {
			if (
				typeof row?.familyKey !== "string" ||
				(providerID !== "" && row.providerID !== providerID)
			) {
				continue;
			}
			const rowAt = typeof row.at === "number" ? row.at : 0;
			if (!best || rowAt > best.at) {
				best = { at: rowAt, familyKey: row.familyKey };
			}
		}
		return best?.familyKey;
	} catch {
		return undefined;
	}
}

function hasConsumed(
	state: UsePinConsumed,
	sessionID: string,
	secret: string,
): boolean {
	const targetKey = state.targets[sessionID];
	if (targetKey === undefined) return false;
	return state.consumed.includes(hashConsumed(secret, sessionID, targetKey));
}

/**
 * Record that a session's primary request was routed with the pin active. The
 * entry is the hashed `(sessionID, targetKey)` pair, bounded to the newest 64.
 * The pin clears once every known session of the row's family (plus this one)
 * has consumed it and at least one session was recorded; a session that routed
 * away from a blocked pick counts as consumed too, so a pick that can never
 * serve is not held forever.
 */
export function consumeUsePin(
	db: Database,
	sessionID: string,
	targetKey: string,
	at: number = now(),
): void {
	const pin = read(db);
	if (!pin) return;
	let state = usePinConsumedFor(db);
	if (!state) state = { consumed: [], secret: newSecret(), targets: {} };
	let changed = false;
	const hash = hashConsumed(state.secret, sessionID, targetKey);
	if (!state.consumed.includes(hash)) {
		state.consumed.push(hash);
		changed = true;
	}
	if (state.targets[sessionID] !== targetKey) {
		state.targets[sessionID] = targetKey;
		changed = true;
	}
	// Bound the set: the oldest entry falls out first. Its session can no longer
	// prove consumption, which is what keeps a pin that outgrew the bound from
	// silently clearing on a stale record.
	while (state.consumed.length > CONSUMED_LIMIT) state.consumed.shift();
	for (const known of Object.keys(state.targets)) {
		if (!hasConsumed(state, known, state.secret)) {
			delete state.targets[known];
		}
	}
	if (changed) writeSetting(db, CONSUMED_KEY, JSON.stringify(state));

	const routeProvider = targetKey.includes("/")
		? (targetKey.split("/")[0] ?? "")
		: targetKey;
	const familyKey = familyForSession(db, sessionID, routeProvider);
	const known = new Set(
		familyKey ? knownSessionsForPin(db, familyKey, at) : [],
	);
	known.add(sessionID);
	if (known.size === 0 || state.consumed.length === 0) return;
	for (const knownSession of known) {
		if (!hasConsumed(state, knownSession, state.secret)) return;
	}
	clearUsePin(db);
}
