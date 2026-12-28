import { Database } from "bun:sqlite";
import { beforeEach, describe, expect, test } from "bun:test";
import {
	readBuffer,
	readBufferEnforcement,
	readBufferSpec,
	readContextKeep,
	readContextKeepTokens,
	readContextMode,
	readLimit,
	readModelLimit,
	readUnknownWindowMode,
	readUnknownWindowSize,
	readUnknownWindowTokens,
} from "../core/context";
import { getBalancingEnabled } from "../core/priority";
import { getRebalanceAuto, readRebalance } from "../core/rebalance";
import { migrate } from "../core/schema";
import { clearLog, readLog } from "../server/log";
import {
	writeBalancing,
	writeBufferEnforcement,
	writeCheckEvery,
	writeCheckEveryAuto,
	writeContextBuffer,
	writeContextKeep,
	writeContextLimit,
	writeContextMode,
	writeModelLimit,
	writeRebalance,
	writeRebalanceAuto,
	writeUnknownWindowMode,
	writeUnknownWindowSize,
} from "../server/settings";

function freshDb() {
	const db = new Database(":memory:");
	migrate(db);
	return db;
}
beforeEach(() => clearLog());

describe("setting writes", () => {
	test("a limit writes, logs and reports", () => {
		const db = freshDb();
		expect(writeContextLimit(db, "200")).toEqual({
			message: "Context limit is 200k.",
			ok: true,
		});
		expect(readLimit(db)).toBe("200");
		expect(readLog().at(-1)).toMatchObject({ kind: "config" });
	});
	test("a bad limit writes nothing", () => {
		const db = freshDb();
		expect(writeContextLimit(db, "soon").ok).toBe(false);
		expect(readLimit(db)).toBeUndefined();
		expect(readLog()).toHaveLength(0);
	});
	test("buffer and enforcement are separate writes", () => {
		const db = freshDb();
		expect(writeContextBuffer(db, "20").ok).toBe(true);
		expect(writeBufferEnforcement(db, "necessary").ok).toBe(true);
		expect(readBuffer(db)).toBe("20");
		expect(readBufferEnforcement(db)).toBe("necessary");
		expect(writeBufferEnforcement(db, "sometimes").ok).toBe(false);
	});

	test("a zero buffer writes, so rolling and trim can opt out of the reserve", () => {
		const db = freshDb();
		expect(writeContextBuffer(db, "0")).toEqual({
			message: "the compaction buffer is 0.",
			ok: true,
		});
		expect(readBuffer(db)).toBe("0");
		expect(readBufferSpec(db)).toEqual({ tokens: 0 });
	});
	test("a check-every length sets the switch, zero shuts it, and logs the new wording", () => {
		const db = freshDb();
		expect(writeCheckEvery(db, "90m")).toEqual({
			message: "Limited credentials are checked every 90m.",
			ok: true,
		});
		expect(readLog().at(-1)).toMatchObject({
			kind: "config",
			text: "check every 90m",
		});
		expect(readRebalance(db)).toBe("90m");
		expect(getRebalanceAuto(db)).toBe(true);
		// The old name is a compatibility alias for the same write, never a
		// second implementation with older wording.
		expect(writeRebalance(db, "90m")).toEqual({
			message: "Limited credentials are checked every 90m.",
			ok: true,
		});
		expect(writeRebalance(db, "0")).toEqual({
			message: "Limited credentials are no longer checked on a timer.",
			ok: true,
		});
		expect(readLog().at(-1)).toMatchObject({
			kind: "config",
			text: "check every off",
		});
		expect(getRebalanceAuto(db)).toBe(false);
		expect(writeCheckEveryAuto(db, true)).toEqual({
			message: "Limited credentials are checked every 5h.",
			ok: true,
		});
		expect(readRebalance(db)).toBe("");
		expect(getRebalanceAuto(db)).toBe(true);
		expect(readLog().at(-1)).toMatchObject({
			kind: "config",
			text: "check every 5h",
		});
		expect(writeRebalanceAuto(db, false)).toEqual({
			message: "Limited credentials are no longer checked on a timer.",
			ok: true,
		});
		expect(readLog().at(-1)).toMatchObject({
			kind: "config",
			text: "check every off",
		});
	});
	test("a model limit is stored against its row", () => {
		const db = freshDb();
		expect(writeModelLimit(db, "deepseek", "100").ok).toBe(true);
		expect(readModelLimit(db, "deepseek")).toBe("100");
	});
	test("balancing writes and logs", () => {
		const db = freshDb();
		writeBalancing(db, true);
		expect(getBalancingEnabled(db)).toBe(true);
	});
	test("the context mode writes, logs and refuses anything else", () => {
		const db = freshDb();
		expect(writeContextMode(db, "rolling")).toEqual({
			message:
				"Context mode is rolling: a conversation at its limit drops to its newest turns.",
			ok: true,
		});
		expect(readContextMode(db)).toBe("rolling");
		expect(readLog().at(-1)).toMatchObject({
			kind: "config",
			text: "context mode rolling",
		});

		expect(writeContextMode(db, "trim")).toEqual({
			message:
				"Context mode is trim: a conversation at its limit drops its oldest turns just enough to stay at the limit.",
			ok: true,
		});
		expect(readContextMode(db)).toBe("trim");
		expect(readLog().at(-1)).toMatchObject({
			kind: "config",
			text: "context mode trim",
		});

		expect(writeContextMode(db, "compact")).toEqual({
			message:
				"Context mode is compact: a conversation at its limit is summarised.",
			ok: true,
		});
		expect(readContextMode(db)).toBe("compact");

		const before = readLog().length;
		expect(writeContextMode(db, "sometimes")).toEqual({
			message:
				'"sometimes" is not a context mode: give "compact", "rolling" or "trim".',
			ok: false,
		});
		expect(readContextMode(db)).toBe("compact");
		expect(readLog()).toHaveLength(before);
	});
	test("the rolling keep writes a size, reports it in tokens, and clears to the default", () => {
		const db = freshDb();
		expect(writeContextKeep(db, "20")).toEqual({
			message: "The rolling keep is 20k tokens.",
			ok: true,
		});
		expect(readContextKeep(db)).toBe("20");
		expect(readContextKeepTokens(db)).toBe(20_000);
		expect(readLog().at(-1)).toMatchObject({
			kind: "config",
			text: "the rolling keep is 20k tokens",
		});

		expect(writeContextKeep(db, "10%")).toEqual({
			message: "The rolling keep is 10% of the context limit.",
			ok: true,
		});
		expect(readContextKeep(db)).toBe("10%");
		expect(readLog().at(-1)).toMatchObject({
			kind: "config",
			text: "the rolling keep is 10% of the context limit",
		});
		writeContextLimit(db, "350");
		writeBufferEnforcement(db, "necessary");
		expect(readContextKeepTokens(db)).toBe(35_000);
		expect(readContextKeepTokens(db, 200_000)).toBe(20_000);
		expect(writeContextKeep(db, "50%")).toEqual({
			message: "The rolling keep is 50% of the context limit.",
			ok: true,
		});
		expect(readContextKeepTokens(db)).toBe(175_000);

		const before = readLog().length;
		expect(writeContextKeep(db, "10%%").ok).toBe(false);
		expect(readContextKeep(db)).toBe("50%");
		expect(readLog()).toHaveLength(before);

		expect(writeContextKeep(db, "")).toEqual({
			message: "The rolling keep is back to the default (15k tokens).",
			ok: true,
		});
		expect(readContextKeep(db)).toBeUndefined();
		expect(readContextKeepTokens(db)).toBe(15_000);
	});
	test("the unknown-window mode accepts four exact values and refuses anything else", () => {
		const db = freshDb();
		const expected = {
			auto: {
				log: "unpublished windows use dynamic (auto)",
				message:
					"Unpublished windows use dynamic (auto): the published window most providers agree on, smallest on a tie.",
			},
			largest: {
				log: "unpublished windows borrow the largest published window",
				message:
					"Unpublished windows borrow the largest published window from an identically named model on another provider.",
			},
			manual: {
				log: "unpublished windows use one custom size",
				message:
					"Unpublished windows use one custom size; no size is stored yet.",
			},
			smallest: {
				log: "unpublished windows borrow the smallest published window",
				message:
					"Unpublished windows borrow the smallest published window from an identically named model on another provider.",
			},
		};
		expect(readUnknownWindowMode(db)).toBe("auto");
		for (const mode of ["auto", "largest", "smallest", "manual"] as const) {
			expect(writeUnknownWindowMode(db, mode)).toEqual({
				message: expected[mode].message,
				ok: true,
			});
			expect(readUnknownWindowMode(db)).toBe(mode);
			expect(readLog().at(-1)).toMatchObject({
				kind: "config",
				text: expected[mode].log,
			});
		}

		const before = readLog().length;
		expect(writeUnknownWindowMode(db, "sometimes").ok).toBe(false);
		expect(writeUnknownWindowMode(db, "custom").ok).toBe(false);
		expect(readUnknownWindowMode(db)).toBe("manual");
		expect(readLog()).toHaveLength(before);
	});
	test("the custom unknown window writes a size, reports tokens, survives mode switches, and clears", () => {
		const db = freshDb();
		expect(writeUnknownWindowSize(db, "200")).toEqual({
			message: "The custom size for unpublished windows is 200k tokens.",
			ok: true,
		});
		expect(readUnknownWindowSize(db)).toBe("200");
		expect(readUnknownWindowTokens(db)).toBe(200_000);
		expect(readLog().at(-1)).toMatchObject({
			kind: "config",
			text: "the custom size for unpublished windows is 200k tokens",
		});
		expect(writeUnknownWindowMode(db, "manual")).toEqual({
			message: "Unpublished windows use the custom size (200k).",
			ok: true,
		});
		expect(readLog().at(-1)).toMatchObject({
			kind: "config",
			text: "unpublished windows use the custom size (200k)",
		});

		expect(writeUnknownWindowMode(db, "largest")).toEqual({
			message:
				"Unpublished windows borrow the largest published window from an identically named model on another provider.",
			ok: true,
		});
		expect(readUnknownWindowMode(db)).toBe("largest");
		expect(readUnknownWindowSize(db)).toBe("200");
		expect(writeUnknownWindowMode(db, "smallest")).toEqual({
			message:
				"Unpublished windows borrow the smallest published window from an identically named model on another provider.",
			ok: true,
		});
		expect(readUnknownWindowMode(db)).toBe("smallest");
		expect(readUnknownWindowSize(db)).toBe("200");

		const before = readLog().length;
		expect(writeUnknownWindowSize(db, "10%").ok).toBe(false);
		expect(readUnknownWindowSize(db)).toBe("200");
		expect(readLog()).toHaveLength(before);

		expect(writeUnknownWindowSize(db, "")).toEqual({
			message: "The custom size for unpublished windows is unset.",
			ok: true,
		});
		expect(readLog().at(-1)).toMatchObject({
			kind: "config",
			text: "the custom size for unpublished windows is unset",
		});
		expect(readUnknownWindowSize(db)).toBeUndefined();
		expect(readUnknownWindowTokens(db)).toBeUndefined();
	});
});
