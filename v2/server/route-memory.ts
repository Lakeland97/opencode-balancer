import type { Database } from "bun:sqlite";

/**
 * Three facts routing learns as it works: which target a row last served, how
 * large a session's conversation has grown, and when the periodic check of
 * limited credentials last ran.
 *
 * Both used to live only in module memory, and editing any file reloads the
 * plugin: the panel's `in use` mark vanished on every reload, and a resumed
 * conversation forgot its size, so a failover could hand it to a model with a
 * smaller window and the provider answered with a hard overflow. They are kept
 * in the settings table now, beside every other thing the balancer remembers.
 *
 * A memory cache sits in front of the store. Routing writes a note twice per
 * request (the model hook and the HTTP hook cover the same call), and the store
 * is shared with settings the user is editing, so a write happens only when the
 * value actually changed; reading fills the cache once after a reload.
 *
 * Every function takes the database first and is defensive about it: a store
 * that cannot be read falls back to the cache rather than taking a routed
 * request down with it.
 */
type Served = {
	at: number;
	/** The credential that answered, when the note knows it. */
	alias?: string;
	/** The agent that made the call (`build`, `plan`, a subagent name). */
	agent?: string;
	/**
	 * The rung the connector was actually asked for, after the row's level was
	 * mapped onto that connector's own ladder. This is the honest answer to
	 * "what effort is running": the row's level may not exist on the target.
	 */
	applied?: string;
	modelID: string;
	providerID: string;
	/** The conversation this note belongs to, when stored per session. */
	sessionID?: string;
	/** The thinking level the request asked for, when it asked for one. */
	variant?: string;
	/**
	 * True between sending a request to this target and hearing anything back.
	 *
	 * The timestamp alone cannot answer "is it working right now": a request
	 * that takes three minutes to answer would sit at "3m ago" for all three,
	 * which reads as idle. This says the call is still open, so the panel can
	 * say so, and the clock starts from the answer rather than from the send.
	 */
	working?: boolean;
};
type Measured = { at: number; value: number };
/**
 * One row a session has run, with the window the connector that answered holds.
 * Recorded so the compaction watcher still knows where a conversation is after a
 * reload; without it the watcher resolves no rows and quietly stops compacting.
 */
type SessionRow = {
	at?: number;
	context?: number;
	familyKey: string;
	/** Whether the request was served by the provider's free spelling. */
	free?: boolean;
	/** The configured target model, or resolved free spelling. */
	modelID?: string;
	package?: string;
	providerID: string;
};

/**
 * How long a "last served" note is meaningful for the panel.
 *
 * The note is a clock, so it has to move: a row that keeps serving must keep
 * saying so. A write per request would turn an in-memory hint into a store write
 * on every hook call, so the stored timestamp is refreshed at most this often.
 */
const SERVED_TTL_MS = 10 * 60_000;
/** How stale the stored clock may get before a repeat note rewrites it. */
const SERVED_REFRESH_MS = 60_000;
/**
 * How long a measured conversation size is trusted.
 *
 * Deliberately unbounded: the figure describes a conversation that has already
 * happened, and it only shrinks when compaction says so. Expiring it would make a
 * resumed session forget it had ever grown, which is precisely when handing it to
 * a smaller model produces the overflow this figure exists to prevent. The note is
 * cleared by compaction and overwritten by the next step that ends.
 */

const SERVED_PREFIX = "served:";
const TOKENS_PREFIX = "session_tokens:";
const ROWS_PREFIX = "session_rows:";

/**
 * The caches are per store, not per process.
 *
 * A process can hold more than one database — a test builds a fresh one per
 * case, and the TUI and the server can each open the file — and a cache shared
 * across them answered one store's question with another's note. That is how an
 * "in use" mark from one in-memory database made a second one report a
 * credential it had never routed to.
 */
type Store = {
	rows: Map<string, SessionRow[]>;
	served: Map<string, Served>;
	tokens: Map<string, Measured>;
};

const stores = new WeakMap<Database, Store>();

/**
 * Every store this process has built.
 *
 * `resetRouteMemory` is the one operation that has no database to name — it
 * exists so a test that reuses a file starts clean — so it has to reach all of
 * them. Real work always names its store.
 */
const everyStore: Store[] = [];

function storeFor(db: Database): Store {
	const existing = stores.get(db);
	if (existing) return existing;
	const store = { rows: new Map(), served: new Map(), tokens: new Map() };
	stores.set(db, store);
	everyStore.push(store);
	return store;
}

function readJSON<T>(db: Database, key: string): T | undefined {
	try {
		const value = db
			.query<{ value: string }, [string]>(
				"SELECT value FROM settings WHERE key = ?",
			)
			.get(key)?.value;
		if (value === undefined) return undefined;
		return JSON.parse(value) as T;
	} catch {
		// An unreadable store is not a reason to lose a route: the cache still
		// holds what this run has learned.
		return undefined;
	}
}

function writeRow(db: Database, key: string, value: string) {
	try {
		db.query<unknown, [string, string]>(
			`INSERT INTO settings (key, value) VALUES (?, ?)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
		).run(key, value);
	} catch {
		// Same reasoning as `readJSON`: the note is a hint, not a request.
	}
}

function deleteRow(db: Database, key: string) {
	try {
		db.query<unknown, [string]>("DELETE FROM settings WHERE key = ?").run(key);
	} catch {}
}

type StoredServedKey = {
	familyKey: string;
	sessionID?: string;
};

/**
 * Served notes are filed per family and, once a request names its conversation,
 * per session. The legacy `served:<family>` key is still written and read when
 * no session is known (old notes and direct tests), so upgrades keep reading
 * what the previous build stored.
 */
function servedStorageKey(familyKey: string, sessionID?: string) {
	return sessionID
		? `${SERVED_PREFIX}${familyKey}\u0000${sessionID}`
		: `${SERVED_PREFIX}${familyKey}`;
}

function parseServedStorageKey(key: string): StoredServedKey | undefined {
	if (!key.startsWith(SERVED_PREFIX)) return undefined;
	const rest = key.slice(SERVED_PREFIX.length);
	const separator = rest.indexOf("\u0000");
	if (separator === -1) return { familyKey: rest };
	const sessionID = rest.slice(separator + 1);
	return {
		familyKey: rest.slice(0, separator),
		...(sessionID ? { sessionID } : {}),
	};
}

function sameServed(left: Served | undefined, right: Served) {
	return (
		left !== undefined &&
		left.alias === right.alias &&
		left.agent === right.agent &&
		left.modelID === right.modelID &&
		left.providerID === right.providerID &&
		left.applied === right.applied &&
		left.variant === right.variant &&
		left.working === right.working
	);
}

/**
 * The note at one exact key, or undefined when missing or stale.
 *
 * Read through the store as well as the cache: the plugin is reloaded on every
 * edit, so the instance that answers a request is often not the one that sent
 * it, and its cache has never seen this note.
 */
function liveServedAt(
	db: Database,
	familyKey: string,
	sessionID: string | undefined,
	at: number,
): Served | undefined {
	const session = sessionID || undefined;
	const key = servedStorageKey(familyKey, session);
	const { served } = storeFor(db);
	const entry = newestOf(served.get(key), readJSON<Served>(db, key));
	if (!entry) return undefined;
	if (at - entry.at > SERVED_TTL_MS) {
		served.delete(key);
		deleteRow(db, key);
		return undefined;
	}
	const live: Served = session ? { ...entry, sessionID: session } : entry;
	served.set(key, live);
	return live;
}

/**
 * Record that a request this row already sent has come back.
 *
 * The note's clock is "when this row last answered", not "when it was last
 * asked", and those differ by however long the model took. A three-minute
 * answer used to leave the panel saying "3m ago" for the whole three minutes,
 * which reads as an idle row. Stamping the answer is what makes the number mean
 * what it says, and it clears the working mark in the same write.
 */
export function noteAnswered(
	db: Database,
	familyKey: string,
	at: number = Date.now(),
	sessionID?: string,
) {
	const entry = liveServedAt(db, familyKey, sessionID, at);
	if (!entry) return;
	noteServed(db, familyKey, { ...entry, working: false }, at);
}

/**
 * Say that nothing is working on this row any more.
 *
 * Every attempt marks its target as working before it is sent, so a walk that
 * ends without an answer — every target refused, or nothing left to try — would
 * otherwise leave the panel claiming a request that finished minutes ago is
 * still running. The clock stays where it was: a walk that produced no answer
 * has no answer to stamp.
 */
export function noteIdle(
	db: Database,
	familyKey: string,
	at: number = Date.now(),
	sessionID?: string,
) {
	const entry = liveServedAt(db, familyKey, sessionID, at);
	if (!entry?.working) return;
	noteServed(db, familyKey, { ...entry, working: false }, entry.at);
}

export function noteServed(
	db: Database,
	familyKey: string,
	route: {
		agent?: string;
		alias?: string;
		applied?: string;
		modelID: string;
		providerID: string;
		/**
		 * The conversation this note belongs to. Omitted keeps the legacy
		 * per-family key, so calls that cannot name a session behave as before.
		 */
		sessionID?: string;
		variant?: string;
		/**
		 * Whether a request to this target is still open. Omitted leaves the
		 * previous value alone, so a note written by the request hook does not
		 * erase the "working" mark the answer is about to clear.
		 */
		working?: boolean;
	},
	at: number = Date.now(),
) {
	const { served } = storeFor(db);
	const sessionID = route.sessionID || undefined;
	const key = servedStorageKey(familyKey, sessionID);
	const before = served.get(key);
	const entry: Served = {
		agent: route.agent,
		alias: route.alias,
		applied: route.applied,
		at,
		modelID: route.modelID,
		providerID: route.providerID,
		...(sessionID ? { sessionID } : {}),
		variant: route.variant,
		working: route.working ?? before?.working,
	};
	// The hook pair stamps the same target twice a few milliseconds apart, and a
	// chatty row would otherwise write on every request. The stored note is a
	// clock though: skipping the write outright froze it at the first request, so
	// `servedFor` eventually judged a row that was still serving stale and
	// deleted it, and `in use` could not come back for that row in this process.
	//
	// The cache still takes the new timestamp every time — it is what the panel
	// reads in the process that served the request — and only the store write is
	// coalesced, so the clock a *reloaded* panel sees is at most this far behind.
	if (sameServed(before, entry) && at - (before?.at ?? 0) < SERVED_REFRESH_MS) {
		served.set(key, entry);
		return;
	}
	served.set(key, entry);
	writeRow(db, key, JSON.stringify(entry));
}

/**
 * The note that is truest right now: the cache and the store can each be newer.
 *
 * The plugin is reloaded on every edit, and a reload builds a second store
 * object over the same file. Each keeps its own cache, so "this run wrote it,
 * therefore the cache wins" is wrong the moment two instances share a file: the
 * panel then names whichever target *that* instance last remembered, which need
 * not be the one that answered. The timestamps settle it.
 */
function newestOf(cached: Served | undefined, stored: Served | undefined) {
	if (!cached) return stored;
	if (!stored) return cached;
	return stored.at > cached.at ? stored : cached;
}

/**
 * The target this row last served with, across every session and legacy note.
 *
 * Routing's sticky choice and the chain/command views only need the newest
 * answer for the row; session-aware callers use `servedForSession` so two
 * conversations on the same row do not overwrite each other.
 */
export function servedFor(
	db: Database,
	familyKey: string,
	at: number = Date.now(),
): Served | undefined {
	const entry = servedEntries(db, at).find(
		(candidate) => candidate.familyKey === familyKey,
	);
	if (!entry) return undefined;
	const { familyKey: _familyKey, ...served } = entry;
	return served;
}

/** The note one session left on this row, or undefined when it has none. */
export function servedForSession(
	db: Database,
	familyKey: string,
	sessionID: string,
	at: number = Date.now(),
): Served | undefined {
	return liveServedAt(db, familyKey, sessionID, at);
}

/**
 * Drop every row's note outright.
 *
 * A due `check every` restarts every row from the head of its order. The
 * previous answer cannot be allowed to pin the row straight back to the target
 * the check was meant to reconsider, so its note goes with the trails.
 */
export function forgetAllServed(db: Database) {
	storeFor(db).served.clear();
	try {
		db.query<unknown, [string]>("DELETE FROM settings WHERE key LIKE ?").run(
			`${SERVED_PREFIX}%`,
		);
	} catch {
		// The cache is already gone; an unreadable store has nothing to clear.
	}
}

/**
 * Drop a row's note outright.
 *
 * With a session, only that conversation's note goes; without one, every
 * session's note and the legacy row note for the family are dropped.
 *
 * A walk that produced no answer served nothing, so a note it wrote must not
 * outlive it: the panel would otherwise name a target the session never got an
 * answer from, and the next request would be charged to it.
 */
export function forgetServed(
	db: Database,
	familyKey: string,
	sessionID?: string,
) {
	const { served } = storeFor(db);
	const session = sessionID || undefined;
	if (session) {
		const key = servedStorageKey(familyKey, session);
		served.delete(key);
		deleteRow(db, key);
		return;
	}
	for (const key of [...served.keys()]) {
		if (parseServedStorageKey(key)?.familyKey === familyKey) served.delete(key);
	}
	try {
		const stored = db
			.query<{ key: string }, [string]>(
				"SELECT key FROM settings WHERE key LIKE ?",
			)
			.all(`${SERVED_PREFIX}%`);
		for (const row of stored) {
			if (parseServedStorageKey(row.key)?.familyKey === familyKey) {
				deleteRow(db, row.key);
			}
		}
	} catch {
		// The cache is already gone; a store that cannot be read has no notes.
	}
}

/**
 * Every row currently being served, and by which credential, model and level.
 *
 * One row can be served by one provider while another row is served by a
 * different one, and two sessions on the same row can be served by two providers
 * at once. Each session's note lives under its own key, so both are reported
 * rather than the latest one overwriting the other. Reading the store rather
 * than the cache is what makes a reload show the same picture, and a note whose
 * conversation has gone idle is dropped rather than reported as current.
 */
export function servedEntries(
	db: Database,
	at: number = Date.now(),
): Array<Served & { familyKey: string }> {
	const rows = new Map<string, Served>();
	const { served } = storeFor(db);
	try {
		const stored = db
			.query<{ key: string; value: string }, [string]>(
				"SELECT key, value FROM settings WHERE key LIKE ?",
			)
			.all(`${SERVED_PREFIX}%`);
		for (const row of stored) {
			try {
				const entry = JSON.parse(row.value) as Served;
				if (typeof entry?.at !== "number") continue;
				rows.set(row.key, entry);
			} catch {}
		}
	} catch {
		// The cache below is still worth reporting.
	}
	// A note written in this run can be older than one another instance wrote to
	// the same file — the plugin is reloaded on every edit, and each instance
	// keeps its own cache. The timestamps settle which one is true.
	for (const [key, entry] of served) {
		rows.set(key, newestOf(entry, rows.get(key)) ?? entry);
	}

	const live: Array<Served & { familyKey: string }> = [];
	for (const [key, entry] of rows) {
		if (at - entry.at > SERVED_TTL_MS) {
			served.delete(key);
			deleteRow(db, key);
			continue;
		}
		const parsed = parseServedStorageKey(key);
		if (!parsed) continue;
		live.push({
			...entry,
			familyKey: parsed.familyKey,
			...(parsed.sessionID ? { sessionID: parsed.sessionID } : {}),
		});
	}
	return live.sort((left, right) => right.at - left.at);
}

const CHECK_SINCE_KEY = "check_since";
const LEGACY_SINCE_PREFIX = "rebalance_since:";

/**
 * When the last limited-credential check ran, in epoch milliseconds.
 *
 * The interval is measured from here rather than from the last request: a
 * conversation that keeps talking must still let a credential parked for a
 * quota window be probed again once that window has passed. The first route
 * seeds it; a check moves it forward.
 */
export function readCheckSince(db: Database): number | undefined {
	return readJSON<number>(db, CHECK_SINCE_KEY);
}

export function writeCheckSince(db: Database, at: number) {
	writeRow(db, CHECK_SINCE_KEY, JSON.stringify(at));
}

/** Drop the check clock, which is what a changed order means. */
export function clearCheckSince(db: Database) {
	deleteRow(db, CHECK_SINCE_KEY);
	// An older version kept one clock per row; a changed order clears those too
	// so an upgrade cannot inherit an interval nobody chose.
	try {
		db.query<unknown, [string]>("DELETE FROM settings WHERE key LIKE ?").run(
			`${LEGACY_SINCE_PREFIX}%`,
		);
	} catch {
		// The global clock is already gone; a store that cannot be read has no
		// pending check to report.
	}
}

/**
 * When the next check is due, or undefined when nothing is pending. A clock
 * already past its window is not pending: the next request runs the check, and
 * the countdown would otherwise claim a moment that has already gone.
 */
export function nextCheckDue(
	db: Database,
	window: number,
	at: number = Date.now(),
): number | undefined {
	if (window <= 0) return undefined;
	const since = readCheckSince(db);
	if (since === undefined || !Number.isFinite(since)) return undefined;
	const due = since + window;
	return due > at ? due : undefined;
}

/**
 * The per-row clock the earlier balance window kept. It is no longer what the
 * check trigger reads, but the helpers stay exported for callers that still
 * seed a legacy store, and `nextCheckAt` falls back to them when no global
 * check clock exists.
 */
export function readRebalanceSince(
	db: Database,
	familyKey: string,
): number | undefined {
	return readJSON<number>(db, `${LEGACY_SINCE_PREFIX}${familyKey}`);
}

export function writeRebalanceSince(
	db: Database,
	familyKey: string,
	at: number,
) {
	writeRow(db, `${LEGACY_SINCE_PREFIX}${familyKey}`, JSON.stringify(at));
}

export function clearRebalanceSince(db: Database) {
	try {
		db.query<unknown, [string]>("DELETE FROM settings WHERE key LIKE ?").run(
			`${LEGACY_SINCE_PREFIX}%`,
		);
	} catch {
		// The next request seeds a clock again.
	}
}

export function nextRebalanceDue(
	db: Database,
	window: number,
	at: number = Date.now(),
): number | undefined {
	if (window <= 0) return undefined;
	let soonest: number | undefined;
	try {
		const rows = db
			.query<{ key: string; value: string }, [string]>(
				"SELECT key, value FROM settings WHERE key LIKE ?",
			)
			.all(`${LEGACY_SINCE_PREFIX}%`);
		for (const row of rows) {
			const since = Number(row.value);
			if (!Number.isFinite(since)) continue;
			const due = since + window;
			if (due <= at) continue;
			if (soonest === undefined || due < soonest) soonest = due;
		}
	} catch {
		// A store that cannot be read has no pending check to report.
	}
	return soonest;
}

/**
 * The conversation size last measured for a session. Routing uses it so a
 * failover never hands a conversation to a model with a smaller window than the
 * conversation already fills.
 */
export function noteSessionTokens(
	db: Database,
	sessionID: string,
	value: number,
	at: number = Date.now(),
) {
	if (!Number.isFinite(value) || value <= 0) return;
	const entry: Measured = { at, value: Math.round(value) };
	const { tokens } = storeFor(db);
	const before = tokens.get(sessionID);
	if (before && before.value === entry.value) {
		tokens.set(sessionID, entry);
		return;
	}
	tokens.set(sessionID, entry);
	writeRow(db, `${TOKENS_PREFIX}${sessionID}`, JSON.stringify(entry));
}

export function sessionTokens(
	db: Database,
	sessionID: string,
	_at: number = Date.now(),
): number | undefined {
	const key = `${TOKENS_PREFIX}${sessionID}`;
	const { tokens } = storeFor(db);
	const entry = tokens.get(sessionID) ?? readJSON<Measured>(db, key);
	if (!entry) return undefined;
	// The figure has no clock: it describes what the conversation holds, and it
	// is cleared by compaction or replaced by the next step that ends.
	tokens.set(sessionID, entry);
	return entry.value;
}

export function forgetSessionTokens(db: Database, sessionID: string) {
	storeFor(db).tokens.delete(sessionID);
	deleteRow(db, `${TOKENS_PREFIX}${sessionID}`);
}

/**
 * Record one row a session has run, with the window that answered it.
 *
 * The compaction watcher asks this for every row a session has touched and
 * measures the conversation against the tightest of them. In memory only, a
 * reload left it with no rows at all — so a session that had already routed
 * stopped being compacted and simply overflowed on the next long turn.
 */
export function noteSessionRow(
	db: Database,
	sessionID: string,
	row: SessionRow,
	at: number = Date.now(),
) {
	const key = `${ROWS_PREFIX}${sessionID}`;
	const { rows } = storeFor(db);
	const existing = rows.get(sessionID) ?? readJSON<SessionRow[]>(db, key);
	const next = (existing ?? []).filter((entry) => {
		if (entry.familyKey !== row.familyKey) return true;
		// A legacy row without a model id is replaced by the target that takes
		// over its family; other models in the same family stay alongside it.
		if (entry.modelID === undefined) return false;
		return entry.modelID !== row.modelID;
	});
	const entry: SessionRow = { ...row, at };
	next.push(entry);
	rows.set(sessionID, next);
	writeRow(db, key, JSON.stringify(next));
}

/** The rows this session has run that are still inside the idle window. */
export function sessionRows(
	db: Database,
	sessionID: string,
	at: number = Date.now(),
	ttlMs: number = SERVED_TTL_MS,
): SessionRow[] {
	const key = `${ROWS_PREFIX}${sessionID}`;
	const { rows } = storeFor(db);
	const stored = rows.get(sessionID) ?? readJSON<SessionRow[]>(db, key);
	if (!stored) return [];
	const live = stored.filter((entry) => at - (entry.at ?? 0) <= ttlMs);
	if (live.length === stored.length) {
		rows.set(sessionID, stored);
		return live;
	}
	if (live.length === 0) {
		rows.delete(sessionID);
		deleteRow(db, key);
		return [];
	}
	rows.set(sessionID, live);
	writeRow(db, key, JSON.stringify(live));
	return live;
}

/**
 * The key one row's window is filed under when a live catalogue is applied.
 *
 * A row is the model, not the provider: the same family is served by several
 * connectors with different windows, and each one answers for its own.
 */
export function sessionWindowKey(
	providerID: string,
	familyKey: string,
	modelID?: string,
) {
	return modelID !== undefined
		? `${providerID}\u0000${familyKey}\u0000${modelID}`
		: `${providerID}\u0000${familyKey}`;
}

/**
 * Drop the cache this run has built. The store is the record, so this only
 * matters to a test that reuses one database across cases; a fresh database
 * already starts empty.
 */
export function resetRouteMemory() {
	for (const store of everyStore) {
		store.rows.clear();
		store.served.clear();
		store.tokens.clear();
	}
}
