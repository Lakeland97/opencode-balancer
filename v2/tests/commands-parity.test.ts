import { Database } from "bun:sqlite";
import { beforeEach, describe, expect, test } from "bun:test";
import { markAccountUsed, saveAccount } from "../core/accounts";
import { getStoredChain, saveChain } from "../core/chains";
import {
	readActiveTurnTrim,
	readBuffer,
	readBufferEnforcement,
	readContextKeep,
	readContextMode,
	readLimit,
	readModelLimit,
	readToolResultCollapse,
	readUnknownWindowFallback,
	readUnknownWindowMode,
	readUnknownWindowSize,
	writeUnknownWindowFallback,
} from "../core/context";
import { getRebalanceAuto } from "../core/rebalance";
import { migrate } from "../core/schema";
import { runCommand } from "../server/commands";
import { invalidateCatalog, loadCatalog } from "../server/connectors";
import { clearLog, readLog, recordLog } from "../server/log";
import {
	invalidateRemoteModels,
	refreshRemoteModels,
} from "../server/remote-models";
import { markRateLimited } from "../server/request-state";
import { noteServed, resetRouteMemory } from "../server/route-memory";
import {
	writeContextBuffer,
	writeContextLimit,
	writeModelLimit,
	writeRebalance,
	writeRebalanceAuto,
} from "../server/settings";
import { usePinFor } from "../server/use-pin";

const PACKAGE = "@opencode/ai/providers/openai-compatible";
const KEY = "deepseek-v4.1-flash";
const apiAuth = (key: string) => ({ key, type: "api" as const });

function freshDb() {
	const db = new Database(":memory:");
	migrate(db);
	return db;
}

function connectorModel(providerID: string) {
	return {
		enabled: true,
		limit: { context: 1_000_000, output: 4096 },
		modelID: KEY,
		name: "DeepSeek V4.1 Flash",
		package: PACKAGE,
		providerID,
		settings: { baseURL: `https://${providerID}.invalid/v1` },
		type: "chat",
	};
}

function workingCtx() {
	return {
		model: { list: async () => ({ data: [connectorModel("p1")] }) },
		provider: {
			list: async () => ({ data: [{ id: "p1", name: "Provider One" }] }),
		},
	} as never;
}

function variantModel(providerID: string, modelID: string, name: string) {
	return { ...connectorModel(providerID), modelID, name };
}

function variantCtx() {
	return {
		model: {
			list: async () => ({
				data: [
					variantModel("p1", "deepseek-v4.1-flash", "DeepSeek V4.1 Flash"),
					variantModel("p1", "deepseek-v4.1-eco", "DeepSeek V4.1 Eco"),
					variantModel("p1", "deepseek-v4.1-cloud", "DeepSeek V4.1 Cloud"),
					variantModel("p2", "deepseek-v4.1-eco", "DeepSeek V4.1 Eco"),
					variantModel("p2", "deepseek-v4.1-cloud", "DeepSeek V4.1 Cloud"),
				],
			}),
		},
		provider: {
			list: async () => ({
				data: [
					{ id: "p1", name: "Provider One" },
					{ id: "p2", name: "Provider Two" },
				],
			}),
		},
	} as never;
}

function chainFixture() {
	return {
		familyKey: KEY,
		label: "DeepSeek V4.1 Flash",
		package: PACKAGE,
		targets: [
			{
				baseURL: "https://p1.invalid/v1",
				modelID: KEY,
				providerID: "p1",
			},
		],
	};
}

function fourProviderHost() {
	return {
		model: {
			list: async () => ({
				data: ["p1", "p2", "p3", "p4"].map((providerID) => ({
					enabled: true,
					modelID: KEY,
					name: "DeepSeek V4.1 Flash",
					package: PACKAGE,
					providerID,
					settings: { baseURL: `https://${providerID}.invalid/v1` },
					type: "chat",
				})),
			}),
		},
	} as never;
}

async function warmRemote(db: Database, map: Record<string, unknown[]>) {
	const original = globalThis.fetch;
	globalThis.fetch = (async (url: string) => {
		const base = Object.keys(map).find((entry) =>
			String(url).startsWith(entry),
		);
		if (!base) return new Response("{}", { status: 404 });
		return new Response(JSON.stringify({ data: map[base] }), {
			headers: { "content-type": "application/json" },
			status: 200,
		});
	}) as unknown as typeof fetch;
	try {
		invalidateRemoteModels();
		await refreshRemoteModels(
			db,
			["p1", "p2", "p3", "p4"].map((providerID) => ({
				baseURL: `https://${providerID}.invalid/v1`,
				providerID,
			})),
		);
	} finally {
		globalThis.fetch = original;
	}
}

beforeEach(() => {
	clearLog();
	invalidateCatalog();
	invalidateRemoteModels();
	resetRouteMemory();
});

describe("command read parity", () => {
	test("errors shows the park, its refill and the last attempt", async () => {
		const db = freshDb();
		saveAccount(db, "p1", "a", apiAuth("k1"));
		markAccountUsed(db, "p1", "a");
		markRateLimited(db, "p1", "a", 60_000, "resets in 12d 23h");
		const out = await runCommand({ ctx: {} as never, db, raw: "errors" });
		expect(out).toContain("p1/a");
		expect(out).toContain("limited");
		expect(out).toContain("resets");
		expect(out).toContain("last tried");
	});
	test("status counts any park, not only unexpired ones", async () => {
		const db = freshDb();
		saveAccount(db, "p1", "a", apiAuth("k1"));
		markRateLimited(db, "p1", "a", -5_000, "old");
		expect(await runCommand({ ctx: {} as never, db, raw: "status" })).toContain(
			"Currently rate limited: 1",
		);
	});
	test("settings reports the stored values and cut", async () => {
		const db = freshDb();
		writeContextLimit(db, "200");
		writeContextBuffer(db, "20");
		const out = await runCommand({ ctx: {} as never, db, raw: "settings" });
		expect(out).toContain("Context limit: 200");
		expect(out).toContain("Buffer: 20");
		expect(out).toContain("at 180k");
	});
	test("midturn and collapse commands write, report and depend on each other", async () => {
		const db = freshDb();
		const help = await runCommand({ ctx: {} as never, db, raw: "help" });
		expect(help).toContain("midturn");
		expect(help).toContain("collapse");

		const refused = await runCommand({
			ctx: {} as never,
			db,
			raw: "collapse on",
		});
		expect(refused).toContain("active-turn trim");
		expect(readActiveTurnTrim(db)).toBe(false);
		expect(readToolResultCollapse(db)).toBe(false);

		const active = await runCommand({
			ctx: {} as never,
			db,
			raw: "midturn on",
		});
		expect(active).toContain("on");
		expect(readActiveTurnTrim(db)).toBe(true);
		expect(readToolResultCollapse(db)).toBe(false);

		const collapseOn = await runCommand({
			ctx: {} as never,
			db,
			raw: "collapse on",
		});
		expect(collapseOn).toContain("on");
		expect(readToolResultCollapse(db)).toBe(true);
		const settings = await runCommand({
			ctx: {} as never,
			db,
			raw: "settings",
		});
		expect(settings).toContain("Active-turn trim: on");
		expect(settings).toContain("Tool-result collapse: on");

		const off = await runCommand({ ctx: {} as never, db, raw: "midturn off" });
		expect(off).toContain("off");
		expect(readActiveTurnTrim(db)).toBe(false);
		expect(readToolResultCollapse(db)).toBe(false);
		const after = await runCommand({
			ctx: {} as never,
			db,
			raw: "settings",
		});
		expect(after).toContain("Active-turn trim: off");
		expect(after).toContain(
			"Tool-result collapse: off (needs active-turn trim)",
		);

		expect(
			await runCommand({ ctx: {} as never, db, raw: "midturn maybe" }),
		).toContain("Usage:");
		expect(
			await runCommand({ ctx: {} as never, db, raw: "collapse" }),
		).toContain("Usage:");
	});

	test("the settings summary marks collapse as dependent when the parent is off", async () => {
		const db = freshDb();
		const out = await runCommand({ ctx: {} as never, db, raw: "settings" });
		expect(out).toContain("Active-turn trim: off");
		expect(out).toContain("Tool-result collapse: off (needs active-turn trim)");
	});

	test("mode and keep commands write the context settings and show in settings", async () => {
		const db = freshDb();
		const mode = await runCommand({
			ctx: {} as never,
			db,
			raw: "mode rolling",
		});
		expect(mode).toContain("rolling");
		expect(readContextMode(db)).toBe("rolling");

		const trim = await runCommand({
			ctx: {} as never,
			db,
			raw: "mode trim",
		});
		expect(trim).toContain("Context mode is trim");
		expect(readContextMode(db)).toBe("trim");

		const refused = await runCommand({
			ctx: {} as never,
			db,
			raw: "mode sometimes",
		});
		expect(refused).toContain("compact");
		expect(refused).toContain("rolling");
		expect(refused).toContain("trim");
		expect(readContextMode(db)).toBe("trim");

		const keep = await runCommand({ ctx: {} as never, db, raw: "keep 20" });
		expect(keep).toContain("20k");
		expect(readContextKeep(db)).toBe("20");

		// The keep command stays available in trim mode to set the value, but
		// the summary shows it only while rolling is the active mode.
		const trimOut = await runCommand({
			ctx: {} as never,
			db,
			raw: "settings",
		});
		expect(trimOut).toContain("Context mode: trim");
		expect(trimOut).not.toContain("Rolling keep");

		await runCommand({ ctx: {} as never, db, raw: "mode rolling" });
		const out = await runCommand({ ctx: {} as never, db, raw: "settings" });
		expect(out).toContain("Context mode: rolling");
		expect(out).toContain("Rolling keep: 20");

		await runCommand({ ctx: {} as never, db, raw: "mode compact" });
		const compactOut = await runCommand({
			ctx: {} as never,
			db,
			raw: "settings",
		});
		expect(compactOut).toContain("Context mode: compact");
		expect(compactOut).not.toContain("Rolling keep");
		expect(readContextKeep(db)).toBe("20");

		await runCommand({ ctx: {} as never, db, raw: "mode rolling" });
		await runCommand({ ctx: {} as never, db, raw: "keep default" });
		expect(readContextKeep(db)).toBeUndefined();
		expect(
			await runCommand({ ctx: {} as never, db, raw: "settings" }),
		).toContain("Rolling keep: default (15k)");

		expect(await runCommand({ ctx: {} as never, db, raw: "mode" })).toContain(
			"Usage: /balancer mode <compact|rolling|trim>",
		);
		expect(await runCommand({ ctx: {} as never, db, raw: "keep" })).toContain(
			"Usage",
		);
		const help = await runCommand({ ctx: {} as never, db, raw: "help" });
		expect(help).toContain("mode compact|rolling|trim");
		expect(help).toContain("keep <value|default>");
		expect(help.toLowerCase()).toContain("rolling-only");
	});
	test("diag shows the context mode and hides the rolling keep outside rolling", async () => {
		const db = freshDb();
		await runCommand({ ctx: {} as never, db, raw: "keep 20" });
		await runCommand({ ctx: {} as never, db, raw: "mode trim" });
		const diagTrim = await runCommand({ ctx: {} as never, db, raw: "diag" });
		expect(diagTrim).toContain("Context mode: trim");
		expect(diagTrim).not.toContain("Rolling keep");
		expect(readContextKeep(db)).toBe("20");

		await runCommand({ ctx: {} as never, db, raw: "mode rolling" });
		const diagRolling = await runCommand({ ctx: {} as never, db, raw: "diag" });
		expect(diagRolling).toContain("Context mode: rolling");
		expect(diagRolling).toContain("Rolling keep: 20");
	});
	test("unknown command explains four modes and hides custom size outside custom mode", async () => {
		const db = freshDb();
		const help = await runCommand({ ctx: {} as never, db, raw: "help" });
		expect(help).toContain(
			"unknown auto|largest|smallest|manual|custom|<value>|default",
		);
		expect(help).toContain("most providers agree");
		expect(help).toContain("largest");
		expect(help).toContain("smallest");
		expect(help).toContain("custom");

		const usage = await runCommand({ ctx: {} as never, db, raw: "unknown" });
		expect(usage).toContain("Usage: /balancer unknown");
		expect(usage).toContain("most providers agree");

		const defaults = await runCommand({
			ctx: {} as never,
			db,
			raw: "settings",
		});
		expect(defaults).toContain("Unpublished window: dynamic (auto)");
		expect(defaults).not.toContain("Custom size");

		const largest = await runCommand({
			ctx: {} as never,
			db,
			raw: "unknown largest",
		});
		expect(largest).toContain(
			"Unpublished windows borrow the largest published window from an identically named model on another provider.",
		);
		expect(
			await runCommand({ ctx: {} as never, db, raw: "settings" }),
		).toContain("Unpublished window: borrow largest published");

		const smallest = await runCommand({
			ctx: {} as never,
			db,
			raw: "unknown smallest",
		});
		expect(smallest).toContain(
			"Unpublished windows borrow the smallest published window from an identically named model on another provider.",
		);
		expect(
			await runCommand({ ctx: {} as never, db, raw: "settings" }),
		).toContain("Unpublished window: borrow smallest published");

		const custom = await runCommand({
			ctx: {} as never,
			db,
			raw: "unknown custom",
		});
		expect(custom).toContain(
			"Unpublished windows use one custom size; no size is stored yet.",
		);
		expect(readUnknownWindowMode(db)).toBe("manual");
		expect(
			await runCommand({ ctx: {} as never, db, raw: "settings" }),
		).toContain("Unpublished window: custom");

		const manual = await runCommand({
			ctx: {} as never,
			db,
			raw: "unknown manual",
		});
		expect(manual).toContain("Unpublished windows use one custom size");

		const sized = await runCommand({
			ctx: {} as never,
			db,
			raw: "unknown 200",
		});
		expect(sized).toContain("Unpublished windows use the custom size (200k).");
		const sizedOut = await runCommand({
			ctx: {} as never,
			db,
			raw: "settings",
		});
		expect(sizedOut).toContain("Unpublished window: custom");
		expect(sizedOut).toContain("Custom size: 200 (200k)");

		// Switching to a borrow mode keeps the stored custom size but hides it.
		await runCommand({ ctx: {} as never, db, raw: "unknown largest" });
		const hidden = await runCommand({
			ctx: {} as never,
			db,
			raw: "settings",
		});
		expect(hidden).toContain("Unpublished window: borrow largest published");
		expect(hidden).not.toContain("Custom size");

		writeUnknownWindowFallback(db, "p1", KEY);
		const reset = await runCommand({
			ctx: {} as never,
			db,
			raw: "unknown default",
		});
		expect(reset).toContain("Cleared learned unpublished-window fallbacks.");
		expect(readLog().at(-1)).toMatchObject({
			kind: "config",
			text: "learned unpublished-window fallbacks cleared",
		});
		expect(readUnknownWindowFallback(db, "p1", KEY)).toBe(false);
		expect(readUnknownWindowMode(db)).toBe("auto");
		expect(readUnknownWindowSize(db)).toBeUndefined();

		const again = await runCommand({
			ctx: {} as never,
			db,
			raw: "unknown default",
		});
		expect(again).toBe("Unpublished windows already use dynamic (auto).");
	});
	test("unknown default invalidates a cached fallback catalog even when mode is already auto and size is unset", async () => {
		const db = freshDb();
		for (const providerID of ["p1", "p2", "p3", "p4"]) {
			saveAccount(db, providerID, "a", apiAuth(`sk-${providerID}`));
		}
		const host = fourProviderHost();
		await warmRemote(db, {
			"https://p1.invalid/v1": [{ id: KEY }],
			"https://p2.invalid/v1": [{ context_length: 1_048_000, id: KEY }],
			"https://p3.invalid/v1": [{ context_length: 1_048_000, id: KEY }],
			"https://p4.invalid/v1": [{ context_length: 200_000, id: KEY }],
		});
		writeUnknownWindowFallback(db, "p1", KEY);
		expect(readUnknownWindowMode(db)).toBe("auto");
		expect(readUnknownWindowSize(db)).toBeUndefined();

		const p1 = (catalog: Awaited<ReturnType<typeof loadCatalog>>) =>
			catalog.families
				.find((family) => family.key === KEY)
				?.targets.find((target) => target.providerID === "p1");

		invalidateCatalog();
		const before = await loadCatalog(host, db);
		expect(p1(before)).toMatchObject({
			assumedFrom: "p4",
			context: 200_000,
		});

		const reset = await runCommand({
			ctx: {} as never,
			db,
			raw: "unknown default",
		});
		expect(reset).toContain("Cleared learned unpublished-window fallbacks.");
		expect(readUnknownWindowFallback(db, "p1", KEY)).toBe(false);

		// No manual invalidation: the command itself must drop the module cache.
		const after = await loadCatalog(host, db);
		expect(p1(after)).toMatchObject({
			assumedFrom: "p2",
			context: 1_048_000,
			contextSource: "assumed",
		});
	});
	test("chains lists a stored row with its count", async () => {
		const db = freshDb();
		saveAccount(db, "p1", "a", apiAuth("k1"));
		saveChain(db, chainFixture());
		const out = await runCommand({ ctx: workingCtx(), db, raw: "chains" });
		expect(out).toContain(KEY);
		expect(out).toContain("custom");
	});
	test("chain detail shows the model limit and target state", async () => {
		const db = freshDb();
		saveAccount(db, "p1", "a", apiAuth("k1"));
		saveChain(db, chainFixture());
		writeModelLimit(db, KEY, "100");
		const out = await runCommand({
			ctx: workingCtx(),
			db,
			raw: `chain ${KEY}`,
		});
		expect(out).toContain("100");
		expect(out).toContain("available");
	});
	test("log shows and clears entries", async () => {
		const db = freshDb();
		recordLog("config", "a setting changed");
		expect(await runCommand({ ctx: {} as never, db, raw: "log" })).toContain(
			"a setting changed",
		);
		expect(
			await runCommand({ ctx: {} as never, db, raw: "log clear" }),
		).toContain("Cleared");
		expect(await runCommand({ ctx: {} as never, db, raw: "log" })).toContain(
			"The log is empty.",
		);
	});
	test("diag names the store and the counts", async () => {
		const db = freshDb();
		saveAccount(db, "p1", "a", apiAuth("k1"));
		const out = await runCommand({ ctx: workingCtx(), db, raw: "diag" });
		expect(out).toContain("balancer.sqlite");
		expect(out).toContain("1 credential");
	});
});

describe("command write parity", () => {
	test("limit sets and default clears", async () => {
		const db = freshDb();
		await runCommand({ ctx: {} as never, db, raw: "limit 200" });
		expect(readLimit(db)).toBe("200");
		await runCommand({ ctx: {} as never, db, raw: "limit default" });
		expect(readLimit(db)).toBeUndefined();
	});
	test("buffer validates both parts before writing either", async () => {
		const db = freshDb();
		await runCommand({ ctx: {} as never, db, raw: "buffer 20 necessary" });
		expect(readBuffer(db)).toBe("20");
		expect(readBufferEnforcement(db)).toBe("necessary");
		await runCommand({ ctx: {} as never, db, raw: "buffer nonsense always" });
		expect(readBuffer(db)).toBe("20");
		expect(readBufferEnforcement(db)).toBe("necessary");
	});
	test("check off with a length is refused, and the old rebalance verb still works", async () => {
		const db = freshDb();
		const before = getRebalanceAuto(db);
		for (const verb of ["check", "rebalance"]) {
			const out = await runCommand({
				ctx: {} as never,
				db,
				raw: `${verb} off 90m`,
			});
			expect(out).toContain("Usage:");
			expect(getRebalanceAuto(db)).toBe(before);
		}
	});
	test("a model limit sets and clears", async () => {
		const db = freshDb();
		saveAccount(db, "p1", "a", apiAuth("k1"));
		const ctx = workingCtx();
		await runCommand({
			ctx,
			db,
			raw: `chain ${KEY} limit 100`,
		});
		expect(readModelLimit(db, KEY)).toBe("100");
		await runCommand({
			ctx,
			db,
			raw: `chain ${KEY} limit default`,
		});
		expect(readModelLimit(db, KEY)).toBeUndefined();
	});
	test("create registers a row", async () => {
		const db = freshDb();
		saveAccount(db, "p1", "a", apiAuth("k1"));
		const out = await runCommand({
			ctx: workingCtx(),
			db,
			raw: `create p1 ${KEY}`,
		});
		expect(out).toContain(KEY);
		expect(getStoredChain(db, KEY)).toBeDefined();
	});
	test("existing verbs now write the config log", async () => {
		const db = freshDb();
		clearLog();
		saveAccount(db, "p1", "a", apiAuth("k1"));
		await runCommand({ ctx: {} as never, db, raw: "enable p1/a" });
		expect(readLog().some((entry) => entry.text === "p1/a enabled")).toBe(true);
		await runCommand({ ctx: {} as never, db, raw: "free p1 on" });
		expect(
			readLog().some((entry) => entry.text === "p1/a free models only"),
		).toBe(true);
	});
});

describe("review parity cases", () => {
	test("errors keeps last-served and disabled markers", async () => {
		const db = freshDb();
		saveAccount(db, "p1", "a", apiAuth("k1"));
		saveAccount(db, "p1", "b", apiAuth("k2"));
		saveAccount(db, "p2", "a", apiAuth("k3"));
		saveAccount(db, "p3", "a", apiAuth("k4"));
		// Used then parked: both markers belong on the row.
		markAccountUsed(db, "p1", "a");
		markRateLimited(db, "p1", "a", 60_000, "quota");
		// Parked while switched off: the switch word is not lost.
		markRateLimited(db, "p2", "a", 60_000, "quota");
		await runCommand({ ctx: {} as never, db, raw: "disable p2/a" });
		// Parked with no words from the endpoint: the fallback explains it.
		markRateLimited(db, "p3", "a");
		const out = await runCommand({ ctx: {} as never, db, raw: "errors" });
		expect(out).toContain("[in use, limited]");
		expect(out).toContain("[limited, disabled]");
		expect(out).toContain("no reason was recorded for this park");
	});
	test("settings keeps the stored interval while the check is off", async () => {
		const db = freshDb();
		writeRebalance(db, "90m");
		writeRebalanceAuto(db, false);
		const out = await runCommand({ ctx: {} as never, db, raw: "settings" });
		expect(out).toContain("Check every: off");
		expect(out).toContain("stored 90m");
		expect(out).not.toContain("Rebalance after");
	});
	test("the check command speaks check every and covers the interval", async () => {
		const db = freshDb();
		const set = await runCommand({ ctx: {} as never, db, raw: "check 90m" });
		expect(set).toContain("checked every 90m");
		const settings = await runCommand({
			ctx: {} as never,
			db,
			raw: "settings",
		});
		expect(settings).toContain("Check every: 90m");
		const off = await runCommand({
			ctx: {} as never,
			db,
			raw: "rebalance off",
		});
		expect(off).toContain("no longer checked");
		const after = await runCommand({
			ctx: {} as never,
			db,
			raw: "settings",
		});
		expect(after).toContain("Check every: off");
		expect(after).toContain("stored 90m");
	});
	test("diag survives a missing catalogue", async () => {
		const db = freshDb();
		saveAccount(db, "p1", "a", apiAuth("k1"));
		const failing = {
			model: {
				list: async () => {
					throw new Error("catalogue unavailable");
				},
			},
		} as never;
		const out = await runCommand({ ctx: failing, db, raw: "diag" });
		expect(out).toContain("balancer.sqlite");
		expect(out).toContain("1 credential");
		expect(out).toContain("rows unavailable: catalogue unavailable");
	});
	test("a target is in use when a provider's second key served", async () => {
		const db = freshDb();
		saveAccount(db, "p1", "a", apiAuth("k1"));
		saveAccount(db, "p1", "b", apiAuth("k2"));
		markAccountUsed(db, "p1", "b");
		noteServed(db, KEY, { modelID: KEY, providerID: "p1" });
		const out = await runCommand({
			ctx: workingCtx(),
			db,
			raw: `chain ${KEY}`,
		});
		expect(out).toContain("[in use]");
	});

	test("a row marks the target it served, not the most recent one elsewhere", async () => {
		const db = freshDb();
		saveAccount(db, "p1", "a", apiAuth("k1"));
		saveAccount(db, "p2", "a", apiAuth("k2"));
		const ctx = {
			model: {
				list: async () => ({
					data: [connectorModel("p1"), connectorModel("p2")],
				}),
			},
		} as never;

		// This row served through p2 ...
		noteServed(db, KEY, { modelID: KEY, providerID: "p2" });
		// ... while an unrelated request used p1 last. The row must not adopt
		// p1's provider just because its credential is the global newest.
		markAccountUsed(db, "p1", "a");

		const out = await runCommand({ ctx, db, raw: `chain ${KEY}` });
		const lines = out.split("\n");
		const first = lines.find((line) => line.includes("1. p1")) ?? "";
		const second = lines.find((line) => line.includes("2. p2")) ?? "";
		expect(first).not.toContain("in use");
		expect(second).toContain("in use");
	});

	test("two sessions on one row mark both chain targets in use", async () => {
		const db = freshDb();
		saveAccount(db, "p1", "a", apiAuth("k1"));
		saveAccount(db, "p2", "a", apiAuth("k2"));
		saveChain(db, {
			...chainFixture(),
			targets: [
				{
					baseURL: "https://p1.invalid/v1",
					modelID: KEY,
					providerID: "p1",
				},
				{
					baseURL: "https://p2.invalid/v1",
					modelID: KEY,
					providerID: "p2",
				},
			],
		});
		const ctx = {
			model: {
				list: async () => ({
					data: [connectorModel("p1"), connectorModel("p2")],
				}),
			},
		} as never;
		const at = Date.now();
		noteServed(
			db,
			KEY,
			{
				alias: "a",
				modelID: KEY,
				providerID: "p1",
				sessionID: "s1",
			},
			at,
		);
		noteServed(
			db,
			KEY,
			{
				alias: "a",
				modelID: KEY,
				providerID: "p2",
				sessionID: "s2",
			},
			at + 1,
		);

		const out = await runCommand({ ctx, db, raw: `chain ${KEY}` });
		const lines = out.split("\n");
		const first = lines.find((line) => line.includes("1. p1")) ?? "";
		const second = lines.find((line) => line.includes("2. p2")) ?? "";
		expect(first).toContain("[in use]");
		expect(second).toContain("[in use]");
	});

	test("list and priority mark every served provider in use", async () => {
		const db = freshDb();
		saveAccount(db, "p1", "a", apiAuth("k1"));
		saveAccount(db, "p2", "a", apiAuth("k2"));
		const at = Date.now();
		noteServed(
			db,
			KEY,
			{
				alias: "a",
				modelID: KEY,
				providerID: "p1",
				sessionID: "s1",
			},
			at,
		);
		noteServed(
			db,
			KEY,
			{
				alias: "a",
				modelID: KEY,
				providerID: "p2",
				sessionID: "s2",
			},
			at + 1,
		);

		for (const raw of ["list", "priority"]) {
			const lines = (await runCommand({ ctx: {} as never, db, raw })).split(
				"\n",
			);
			expect(lines.find((line) => line.includes("p1/a"))).toContain("[in use]");
			expect(lines.find((line) => line.includes("p2/a"))).toContain("[in use]");
		}
	});
	test("trailing arguments are refused before any write", async () => {
		const db = freshDb();
		await runCommand({ ctx: {} as never, db, raw: "buffer 20 always" });
		const buffer = await runCommand({
			ctx: {} as never,
			db,
			raw: "buffer 30 always junk",
		});
		expect(buffer).toContain("Usage:");
		expect(readBuffer(db)).toBe("20");
		expect(readBufferEnforcement(db)).toBe("always");
		recordLog("config", "kept");
		const log = await runCommand({
			ctx: {} as never,
			db,
			raw: "log clear junk",
		});
		expect(log).toContain("Usage:");
		expect(readLog().some((entry) => entry.text === "kept")).toBe(true);
		const limit = await runCommand({
			ctx: {} as never,
			db,
			raw: "limit default extra",
		});
		expect(limit).toContain("Usage:");
		expect(readLimit(db)).toBeUndefined();
	});
});

describe("model queries that name variants", () => {
	function accounts(db: Database) {
		saveAccount(db, "p1", "a", apiAuth("k1"));
		saveAccount(db, "p2", "a", apiAuth("k2"));
	}

	test("a partial row query lists the rows instead of taking the first", async () => {
		const db = freshDb();
		accounts(db);
		const out = await runCommand({
			ctx: variantCtx(),
			db,
			raw: "chain deepseek",
		});
		expect(out).toContain("matches 3 rows");
		expect(out).toContain("deepseek-v4.1-flash");
		expect(out).toContain("deepseek-v4.1-eco");
		expect(out).toContain("deepseek-v4.1-cloud");
		expect(out).toContain("Use the exact key.");
	});

	test("an add query that names the family lists the variants", async () => {
		const db = freshDb();
		accounts(db);
		const out = await runCommand({
			ctx: variantCtx(),
			db,
			raw: "chain deepseek-v4.1-flash add p2 deepseek 4.1",
		});
		expect(out).toContain("matches 2 p2 models");
		expect(out).toContain("deepseek-v4.1-eco");
		expect(out).toContain("deepseek-v4.1-cloud");
		expect(out).toContain("Use the exact id.");
		expect(getStoredChain(db, "deepseek-v4.1-flash")).toBeUndefined();
	});

	test("naming the variant adds exactly that model", async () => {
		const db = freshDb();
		accounts(db);
		const out = await runCommand({
			ctx: variantCtx(),
			db,
			raw: "chain deepseek-v4.1-flash add p2 deepseek 4.1 eco",
		});
		expect(out).toContain("Added p2 deepseek-v4.1-eco.");
		expect(
			getStoredChain(db, "deepseek-v4.1-flash")?.targets.map(
				(target) => `${target.providerID}:${target.modelID}`,
			),
		).toEqual(["p1:deepseek-v4.1-flash", "p2:deepseek-v4.1-eco"]);
	});
});

describe("chain repeated provider commands", () => {
	function accounts(db: Database) {
		saveAccount(db, "p1", "a", apiAuth("k1"));
		saveAccount(db, "p2", "a", apiAuth("k2"));
	}
	const keys = (db: Database) =>
		getStoredChain(db, KEY)?.targets.map(
			(target) => `${target.providerID}:${target.modelID}`,
		);

	test("chain add and remove with model words work through the command parser", async () => {
		const db = freshDb();
		accounts(db);
		const added = await runCommand({
			ctx: variantCtx(),
			db,
			raw: `chain ${KEY} add p1 deepseek 4.1 eco`,
		});
		expect(added).toContain("Added p1 deepseek-v4.1-eco.");
		expect(keys(db)).toEqual([`p1:${KEY}`, "p1:deepseek-v4.1-eco"]);

		const duplicate = await runCommand({
			ctx: variantCtx(),
			db,
			raw: `chain ${KEY} add p1 deepseek 4.1 eco`,
		});
		expect(duplicate.toLowerCase()).toContain("already");

		await runCommand({
			ctx: variantCtx(),
			db,
			raw: `chain ${KEY} up p1 deepseek 4.1 eco`,
		});
		expect(keys(db)).toEqual(["p1:deepseek-v4.1-eco", `p1:${KEY}`]);

		await runCommand({
			ctx: variantCtx(),
			db,
			raw: `chain ${KEY} up p1 deepseek 4.1 flash`,
		});
		expect(keys(db)).toEqual([`p1:${KEY}`, "p1:deepseek-v4.1-eco"]);

		const removed = await runCommand({
			ctx: variantCtx(),
			db,
			raw: `chain ${KEY} remove p1 deepseek 4.1 eco`,
		});
		expect(removed).toContain("Removed p1 deepseek-v4.1-eco");
		expect(keys(db)).toEqual([`p1:${KEY}`]);

		await runCommand({
			ctx: variantCtx(),
			db,
			raw: `chain ${KEY} add p1 deepseek 4.1 eco`,
		});
		await runCommand({
			ctx: variantCtx(),
			db,
			raw: `chain ${KEY} add p1 deepseek 4.1 cloud`,
		});
		expect(keys(db)).toEqual([
			`p1:${KEY}`,
			"p1:deepseek-v4.1-eco",
			"p1:deepseek-v4.1-cloud",
		]);

		const ambiguous = await runCommand({
			ctx: variantCtx(),
			db,
			raw: `chain ${KEY} remove p1 deepseek 4.1`,
		});
		expect(ambiguous).toContain("matches");
		expect(ambiguous).toContain("p1 targets");
		expect(ambiguous).toContain("Use the exact id.");
		expect(keys(db)).toEqual([
			`p1:${KEY}`,
			"p1:deepseek-v4.1-eco",
			"p1:deepseek-v4.1-cloud",
		]);
	});

	test("chain reset and automatic order are unchanged", async () => {
		const db = freshDb();
		accounts(db);
		const automatic = await runCommand({
			ctx: variantCtx(),
			db,
			raw: `chain ${KEY}`,
		});
		expect(automatic).toContain("automatic order");

		saveChain(db, {
			familyKey: KEY,
			label: "DeepSeek V4.1 Flash",
			package: PACKAGE,
			targets: [
				{
					baseURL: "https://p1.invalid/v1",
					modelID: KEY,
					providerID: "p1",
				},
				{
					baseURL: "https://p1.invalid/v1",
					modelID: "deepseek-v4.1-eco",
					providerID: "p1",
				},
			],
		});
		invalidateCatalog();
		const detail = await runCommand({
			ctx: variantCtx(),
			db,
			raw: `chain ${KEY}`,
		});
		expect(detail).toContain("custom order");

		const reset = await runCommand({
			ctx: variantCtx(),
			db,
			raw: `chain ${KEY} reset`,
		});
		expect(reset.toLowerCase()).toContain("automatic");
		expect(getStoredChain(db, KEY)).toBeUndefined();
		const after = await runCommand({
			ctx: variantCtx(),
			db,
			raw: `chain ${KEY}`,
		});
		expect(after).toContain("automatic order");
	});
});

describe("use toggle commands", () => {
	test("use toggles the same pending credential through the command", async () => {
		const db = freshDb();
		saveAccount(db, "p1", "a", apiAuth("k1"));
		saveAccount(db, "p1", "b", apiAuth("k2"));
		saveAccount(db, "p2", "a", apiAuth("k3"));
		const ctx = workingCtx();
		expect(await runCommand({ ctx, db, raw: "use p1 a" })).toBe(
			"Serving with p1/a.",
		);
		expect(usePinFor(db)).toMatchObject({ alias: "a", providerID: "p1" });
		expect(await runCommand({ ctx, db, raw: "use p1 a" })).toBe(
			"Cleared the pending pick for p1/a.",
		);
		expect(usePinFor(db)).toBeUndefined();
		expect(await runCommand({ ctx, db, raw: "use p1 a" })).toBe(
			"Serving with p1/a.",
		);
		expect(usePinFor(db)).toMatchObject({ alias: "a", providerID: "p1" });
		expect(await runCommand({ ctx, db, raw: "use p1 b" })).toBe(
			"Serving with p1/b.",
		);
		expect(usePinFor(db)).toMatchObject({ alias: "b", providerID: "p1" });
	});

	test("use toggles when no model catalogue is available", async () => {
		const db = freshDb();
		saveAccount(db, "p1", "a", apiAuth("k1"));
		const ctx = {} as never;
		expect(await runCommand({ ctx, db, raw: "use p1 a" })).toBe(
			"Serving with p1/a.",
		);
		expect(usePinFor(db)).toMatchObject({ alias: "a", providerID: "p1" });
		expect(await runCommand({ ctx, db, raw: "use p1 a" })).toBe(
			"Cleared the pending pick for p1/a.",
		);
		expect(usePinFor(db)).toBeUndefined();
	});

	test("use help says repeating a pending pick clears it", async () => {
		const db = freshDb();
		const out = await runCommand({ ctx: {} as never, db, raw: "help" });
		expect(out).toContain("use <provider> <alias>");
		expect(out).toContain("repeat while pending to clear");
	});
});
