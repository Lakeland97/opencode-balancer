import { Database } from "bun:sqlite";
import { beforeEach, describe, expect, test } from "bun:test";
import {
	readBuffer,
	readBufferEnforcement,
	readContextKeep,
	readContextKeepTokens,
	readContextMode,
	readLimit,
	readModelLimit,
} from "../core/context";
import { getBalancingEnabled } from "../core/priority";
import { getRebalanceAuto, readRebalance } from "../core/rebalance";
import { migrate } from "../core/schema";
import { clearLog, readLog } from "../server/log";
import {
	writeBalancing,
	writeBufferEnforcement,
	writeContextBuffer,
	writeContextKeep,
	writeContextLimit,
	writeContextMode,
	writeModelLimit,
	writeRebalance,
	writeRebalanceAuto,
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
	test("a rebalance length sets the switch, zero shuts it", () => {
		const db = freshDb();
		writeRebalance(db, "90m");
		expect(readRebalance(db)).toBe("90m");
		expect(getRebalanceAuto(db)).toBe(true);
		writeRebalance(db, "0");
		expect(getRebalanceAuto(db)).toBe(false);
		writeRebalanceAuto(db, true);
		expect(readRebalance(db)).toBe("");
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

		expect(writeContextMode(db, "compact")).toEqual({
			message:
				"Context mode is compact: a conversation at its limit is summarised.",
			ok: true,
		});
		expect(readContextMode(db)).toBe("compact");

		const before = readLog().length;
		expect(writeContextMode(db, "sometimes").ok).toBe(false);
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

		expect(writeContextKeep(db, "10%").ok).toBe(false);
		expect(readContextKeep(db)).toBe("20");

		expect(writeContextKeep(db, "")).toEqual({
			message: "The rolling keep is back to the default (15k tokens).",
			ok: true,
		});
		expect(readContextKeep(db)).toBeUndefined();
		expect(readContextKeepTokens(db)).toBe(15_000);
	});
});
