import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { migrate } from "../core/schema";
import { now } from "../core/time";
import { noteSessionRow } from "../server/route-memory";
import {
	clearUsePin,
	consumeUsePin,
	knownSessionsForPin,
	takeUsePin,
	usePinConsumedFor,
	usePinFor,
	writeUsePin,
} from "../server/use-pin";

function freshDb() {
	const db = new Database(":memory:");
	migrate(db);
	return db;
}

const FAMILY = "deepseek-v4.1-flash";

function rowFor(
	db: Database,
	sessionID: string,
	familyKey = FAMILY,
	at = now(),
) {
	noteSessionRow(
		db,
		sessionID,
		{
			context: 1_000_000,
			familyKey,
			modelID: familyKey,
			package: "@opencode/ai/providers/openai-compatible",
			providerID: "p1",
		},
		at,
	);
}

function setting(db: Database, key: string) {
	return db
		.query<{ value: string }, [string]>(
			"SELECT value FROM settings WHERE key = ?",
		)
		.get(key)?.value;
}

describe("the use pin", () => {
	test("a pick is read back, and age alone does not drop it", () => {
		const db = freshDb();
		// Written a year ago: a pick is an instruction, not a hint with a shelf
		// life. The row stays on it until the user picks something else or the
		// credential cannot serve.
		writeUsePin(db, "p1", "a", now() - 365 * 24 * 60 * 60 * 1000);
		expect(usePinFor(db)).toEqual({
			alias: "a",
			at: expect.any(Number),
			providerID: "p1",
		});
	});

	test("a later pick replaces the earlier one", () => {
		const db = freshDb();
		writeUsePin(db, "p1", "a");
		writeUsePin(db, "p2", "b");
		expect(usePinFor(db)?.providerID).toBe("p2");
		expect(usePinFor(db)?.alias).toBe("b");
	});

	test("clearing forgets the pick", () => {
		const db = freshDb();
		writeUsePin(db, "p1", "a");
		clearUsePin(db);
		expect(usePinFor(db)).toBeUndefined();
	});

	test("taking a pick consumes it", () => {
		const db = freshDb();
		writeUsePin(db, "p1", "a");
		expect(takeUsePin(db)?.alias).toBe("a");
		expect(usePinFor(db)).toBeUndefined();
		expect(takeUsePin(db)).toBeUndefined();
	});
});

describe("the per-session consumed set", () => {
	test("the stored pin JSON stays exactly providerID, alias and at", () => {
		const db = freshDb();
		writeUsePin(db, "p1", "a", 1234);
		expect(JSON.parse(setting(db, "use_pin") ?? "null")).toEqual({
			alias: "a",
			at: 1234,
			providerID: "p1",
		});
		// A separate key carries the consumed set and its secret; a pick written
		// afresh starts with nothing consumed.
		const consumed = JSON.parse(setting(db, "use_pin_consumed") ?? "null") as {
			consumed: string[];
			secret: string;
			targets: Record<string, string>;
		};
		expect(consumed.consumed).toEqual([]);
		expect(consumed.targets).toEqual({});
		expect(consumed.secret.length).toBeGreaterThan(0);
		expect(usePinFor(db)).toEqual({ alias: "a", at: 1234, providerID: "p1" });
	});

	test("a session's consumption is hashed with the secret and keyed by session and target", () => {
		const db = freshDb();
		rowFor(db, "A");
		rowFor(db, "B");
		rowFor(db, "C");
		writeUsePin(db, "p1", "a");
		const first = JSON.parse(setting(db, "use_pin_consumed") ?? "{}") as {
			secret: string;
		};
		consumeUsePin(db, "A", "p1/a");
		const state = usePinConsumedFor(db);
		expect(state?.secret).toBe(first.secret);
		expect(state?.consumed).toHaveLength(1);
		// The raw session id and target never appear in the stored hash.
		expect(state?.consumed[0]).not.toContain("A");
		expect(state?.consumed[0]).not.toContain("p1/a");
		expect(state?.consumed[0]).toHaveLength(64);
		expect(state?.targets).toEqual({ A: "p1/a" });
		// The same session consuming again is idempotent.
		consumeUsePin(db, "A", "p1/a");
		expect(usePinConsumedFor(db)?.consumed).toEqual(state?.consumed);
		// Another session's entry (same target) hashes differently.
		consumeUsePin(db, "B", "p1/a");
		expect(usePinConsumedFor(db)?.consumed).toHaveLength(2);
		expect(new Set(usePinConsumedFor(db)?.consumed).size).toBe(2);
	});

	test("a fresh use resets the secret and consumed set", () => {
		const db = freshDb();
		rowFor(db, "A");
		writeUsePin(db, "p1", "a");
		const before = usePinConsumedFor(db)?.secret;
		consumeUsePin(db, "A", "p1/a");
		writeUsePin(db, "p2", "b");
		const after = usePinConsumedFor(db);
		expect(after?.secret).not.toBe(before);
		expect(after?.consumed).toEqual([]);
		expect(after?.targets).toEqual({});
		expect(usePinFor(db)?.providerID).toBe("p2");
	});

	test("clearing removes the pin, the consumed set and the secret", () => {
		const db = freshDb();
		rowFor(db, "A");
		writeUsePin(db, "p1", "a");
		consumeUsePin(db, "A", "p1/a");
		clearUsePin(db);
		expect(usePinFor(db)).toBeUndefined();
		expect(usePinConsumedFor(db)).toBeUndefined();
		expect(setting(db, "use_pin_consumed")).toBeUndefined();
	});

	test("the pin clears only once every known session for the row has consumed it", () => {
		const db = freshDb();
		rowFor(db, "A");
		rowFor(db, "B");
		writeUsePin(db, "p1", "a");

		// A is consumed while B is still unconsumed: the pin stays so B moves too.
		consumeUsePin(db, "A", "p1/a");
		expect(usePinFor(db)?.providerID).toBe("p1");
		// A repeated request from A keeps the pin as well.
		consumeUsePin(db, "A", "p1/a");
		expect(usePinFor(db)?.providerID).toBe("p1");
		// B consumes: every known session has now consumed it, so it clears.
		consumeUsePin(db, "B", "p1/a");
		expect(usePinFor(db)).toBeUndefined();
		expect(usePinConsumedFor(db)).toBeUndefined();
	});

	test("a new session consuming does not by itself clear a pin another known session holds", () => {
		const db = freshDb();
		rowFor(db, "A");
		writeUsePin(db, "p1", "a");
		// The newcomer's first request records its row before consuming, as the
		// request hook's served note does.
		rowFor(db, "newcomer");
		consumeUsePin(db, "newcomer", "p1/a");
		expect(usePinFor(db)?.providerID).toBe("p1");
	});

	test("a session with no recorded row clears its own pin on its first request", () => {
		const db = freshDb();
		writeUsePin(db, "p1", "a");
		consumeUsePin(db, "only", "p1/a");
		expect(usePinFor(db)).toBeUndefined();
	});

	test("a blocked pick still counts as that session's consumption", () => {
		const db = freshDb();
		rowFor(db, "A");
		writeUsePin(db, "p2", "a");
		// The picked provider could not serve, so the request went to p1/a.
		consumeUsePin(db, "A", "p1/a");
		expect(usePinFor(db)).toBeUndefined();
	});

	test("overflow past 64 consumed entries evicts the oldest and keeps the pin", () => {
		const db = freshDb();
		for (let index = 0; index < 65; index += 1) {
			rowFor(db, `s${index}`, "other-family");
		}
		writeUsePin(db, "p1", "a", now());
		// 65 sessions in the row's family: the 65th consumption pushes the first
		// entry out of the bounded set, so not every known session is consumed.
		for (let index = 0; index < 65; index += 1) {
			noteSessionRow(
				db,
				`s${index}`,
				{
					context: 1_000_000,
					familyKey: FAMILY,
					modelID: FAMILY,
					package: "@opencode/ai/providers/openai-compatible",
					providerID: "p1",
				},
				now() - index,
			);
		}
		for (let index = 0; index < 65; index += 1) {
			consumeUsePin(db, `s${index}`, "p1/a");
		}
		const state = usePinConsumedFor(db);
		expect(state?.consumed.length).toBe(64);
		expect(state?.targets.s0).toBeUndefined();
		expect(state?.targets.s64).toBe("p1/a");
		expect(usePinFor(db)?.providerID).toBe("p1");
	});

	test("known sessions are capped at the newest 256 deterministically", () => {
		const db = freshDb();
		const at = now();
		for (let index = 0; index < 260; index += 1) {
			rowFor(
				db,
				`s${String(index).padStart(3, "0")}`,
				FAMILY,
				at - 10_000 + index,
			);
		}
		const known = knownSessionsForPin(db, FAMILY, at);
		expect(known).toHaveLength(256);
		// Newest at first; the oldest four are not part of the known set.
		expect(known[0]).toBe("s259");
		expect(known.at(-1)).toBe("s004");
		expect(known).not.toContain("s003");

		// The cap keeps the newest 256 deterministic, and a session outside it
		// (s000) is not in the known set at all.
		expect(known).not.toContain("s000");
	});

	test("stale session rows are ignored as known sessions", () => {
		const db = freshDb();
		const at = now();
		rowFor(db, "stale", FAMILY, at - 11 * 60_000);
		rowFor(db, "fresh", FAMILY, at - 60_000);
		expect(knownSessionsForPin(db, FAMILY, at)).toEqual(["fresh"]);
		writeUsePin(db, "p1", "a", at);
		consumeUsePin(db, "fresh", "p1/a");
		expect(usePinFor(db)).toBeUndefined();
	});

	test("old rows without a consumed-set key are tolerated and read-only lookups stay read-only", () => {
		const db = freshDb();
		db.query("INSERT INTO settings (key, value) VALUES (?, ?)").run(
			"use_pin",
			JSON.stringify({ alias: "a", at: 12, providerID: "p1" }),
		);
		expect(usePinFor(db)).toEqual({ alias: "a", at: 12, providerID: "p1" });
		expect(usePinConsumedFor(db)).toBeUndefined();
		// Reading the pin never writes a consumed-set or changes the pin.
		expect(
			db.query("SELECT key FROM settings WHERE key = 'use_pin_consumed'").all(),
		).toEqual([]);
		expect(setting(db, "use_pin")).toBe(
			JSON.stringify({ alias: "a", at: 12, providerID: "p1" }),
		);
	});
});
