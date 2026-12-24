import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { copy as coreCopy } from "../copy";
import * as coreChainView from "../core/chain-view";
import * as coreContext from "../core/context";
import * as coreFormat from "../core/format";
import * as coreModels from "../core/models";
import * as coreRebalance from "../core/rebalance";
import type { Account, Chain, Target } from "../types";

// The GUI plugin cannot import outside its own folder, so its helper modules are
// copies of the core arithmetic and wording. These tests keep the copies in step.
// Load them through the same CommonJS wrapper the Psychoscript runtime provides;
// v2/package.json's "type": "module" would otherwise make Bun treat them as ESM.
function loadHelper(name: string): Record<string, any> {
	const source = readFileSync(
		new URL(`../gui-plugin/${name}`, import.meta.url),
		"utf8",
	);
	const module = { exports: {} as Record<string, any> };
	const run = new Function("module", "exports", "require", source);
	run(module, module.exports, (id: string) => {
		throw new Error(`unexpected helper require: ${id}`);
	});
	return module.exports;
}

const pluginCopy = loadHelper("copy.js");
const pluginContext = loadHelper("context.js");
const pluginFormat = loadHelper("format.js");
const pluginModels = loadHelper("models.js");
const pluginRebalance = loadHelper("rebalance.js");
const pluginChainView = loadHelper("chain-view.js");

function target(overrides: Partial<Target> = {}): Target {
	return {
		assumedFrom: "",
		context: 200_000,
		contextSource: "published",
		modelID: "m1",
		name: "M1",
		providerID: "p1",
		resolved: "m1",
		state: "available",
		...overrides,
	};
}

function chain(key: string, targets: Target[] = [target()]): Chain {
	return {
		context: 200_000,
		key,
		label: key,
		limit: "",
		package: "pkg",
		stored: false,
		targets,
	};
}

function account(overrides: Partial<Account> = {}): Account {
	return {
		active: true,
		alias: "a",
		failures: 0,
		inUse: false,
		lastUsedAt: 0,
		limited: false,
		limitedReason: "",
		limitedUntil: 0,
		providerID: "p1",
		...overrides,
	};
}

describe("GUI plugin helper copies", () => {
	test("copy table matches the shared copy", () => {
		expect(Object.keys(pluginCopy.copy).sort()).toEqual(
			Object.keys(coreCopy).sort(),
		);
		for (const key of Object.keys(coreCopy) as (keyof typeof coreCopy)[]) {
			expect(pluginCopy.copy[key]).toBe(coreCopy[key]);
			expect(pluginCopy.t(key)).toBe(coreCopy[key]);
		}
		expect(pluginCopy.t("missing-key")).toBe("missing-key");
		expect(coreCopy.trim).toBe("trim to limit");
		expect(pluginCopy.copy.trim).toBe("trim to limit");
		expect(pluginCopy.t("trim")).toBe("trim to limit");
	});

	test("context readout arithmetic matches core", () => {
		expect(pluginContext.MAX_PERCENT).toBe(coreContext.MAX_PERCENT);
		for (const limit of ["", "200", "10%", "272", "abc", "100%", "1m"]) {
			for (const buffer of ["", "20", "5%", "0.5", "10%"]) {
				for (const enforce of ["always", "necessary"]) {
					for (const real of [undefined, 200_000, 1_000_000, 64_000]) {
						expect(pluginContext.cutFor(limit, buffer, enforce, real)).toBe(
							coreContext.cutFor(limit, buffer, enforce, real),
						);
					}
				}
			}
		}
		for (const value of ["", "15", "15k", "1m", "10%", "x", "0"]) {
			for (const real of [undefined, 0, 200_000, 350_000]) {
				expect(pluginContext.contextKeepTokens(value, real)).toBe(
					coreContext.contextKeepTokens(value, real),
				);
			}
			expect(pluginContext.bufferTokens(value)).toBe(
				coreContext.bufferTokens(value),
			);
		}
		expect(pluginContext.contextKeepTokens("50%", 350_000)).toBe(175_000);
		expect(pluginContext.contextKeepTokens("10%", 0)).toBe(0);
		for (const value of [
			"",
			"200",
			"200k",
			"1m",
			"0.5",
			"10%",
			"x",
			"0",
			"2m",
		]) {
			expect(pluginContext.unknownWindowTokens(value)).toBe(
				coreContext.unknownWindowTokens(value),
			);
			expect(pluginContext.parseUnknownWindow(value)).toEqual(
				coreContext.parseUnknownWindow(value),
			);
		}
		for (const value of [
			0,
			1,
			999,
			1000,
			100_000,
			1_234_567,
			1_000_000,
			-5,
			NaN,
		]) {
			expect(pluginContext.formatTokens(value)).toBe(
				coreContext.formatTokens(value),
			);
		}
	});

	test("credential wording and markers match core", () => {
		const now = new Date(2026, 11, 24, 14, 0, 0).getTime();
		for (const active of [false, true]) {
			for (const inUse of [false, true]) {
				for (const pending of [false, true]) {
					for (const limited of [false, true]) {
						const input = { active, inUse, limited, pending };
						expect(pluginFormat.routeMarkers(input)).toEqual(
							coreFormat.routeMarkers(input),
						);
					}
				}
			}
		}

		for (const at of [
			0,
			now - 1_000,
			now - 45_000,
			now - 60_000,
			now - 59 * 60_000,
			now - 3_600_000,
			now - 23 * 3_600_000,
			now - 48 * 3_600_000,
			now + 5_000,
		]) {
			expect(pluginFormat.formatAgo(at, now)).toBe(
				coreFormat.formatAgo(at, now),
			);
		}

		const serving = [
			{
				agent: "build",
				alias: "a",
				applied: "high",
				at: now - 120_000,
				familyKey: "m1",
				label: "M1",
				modelID: "m1",
				providerID: "p1",
				variant: "",
				working: false,
			},
			{
				agent: "build",
				alias: "b",
				applied: "",
				at: now - 5_000,
				familyKey: "m1",
				label: "M1",
				modelID: "m1",
				providerID: "p1",
				variant: "",
				working: true,
			},
		];

		const details: Parameters<typeof coreFormat.credentialDetail>[0][] = [
			{
				account: account(),
				alias: "a",
				now,
				providerID: "p1",
				resets: "resets",
				serving,
			},
			{
				account: account(),
				alias: "never",
				now,
				providerID: "p1",
				resets: "resets",
				serving,
			},
			{ alias: "a", now, providerID: "p1", resets: "resets", serving },
			{
				account: account({ limited: true }),
				alias: "a",
				now,
				providerID: "p1",
				resets: "resets",
				serving,
			},
			{
				account: account({
					limited: true,
					limitedReason: "HTTP 429",
					limitedUntil: now + 3_600_000,
				}),
				alias: "a",
				now,
				providerID: "p1",
				resets: "resets",
				serving,
			},
			{
				account: account({
					limited: true,
					limitedUntil: now + 48 * 3_600_000,
				}),
				alias: "a",
				now,
				providerID: "p1",
				resets: "resets",
			},
			{
				account: account({
					limited: true,
					limitedUntil: now + 400 * 86_400_000,
				}),
				alias: "a",
				now,
				providerID: "p1",
				resets: "resets",
			},
			{
				account: account(),
				alias: "b",
				now,
				providerID: "p1",
				resets: "resets",
				serving,
			},
		];
		for (const detail of details) {
			expect(pluginFormat.credentialDetail(detail)).toBe(
				coreFormat.credentialDetail(detail),
			);
		}
	});

	test("brand grouping matches core", () => {
		const labels = [
			"Claude Sonnet 4.5",
			"Claude Opus 4.1",
			"claude-haiku-4",
			"DeepSeek V4 Flash",
			"deepseek/deepseek-v4.1-eco",
			"Kimi K2",
			"GLM 5.3",
			"Gemini 2.5 Pro",
			"gemini-2.5-flash",
			"x",
		];
		for (const label of labels) {
			expect(pluginModels.modelBrand(label)).toBe(coreModels.modelBrand(label));
		}
		const rows = labels.map((label) => ({ label, value: label.length }));
		expect(pluginModels.groupByBrand(rows)).toEqual(
			coreModels.groupByBrand(rows),
		);
	});

	test("check-every wording matches core", () => {
		expect(pluginCopy.copy.checkEvery).toBe("check every");
		expect(pluginRebalance.DEFAULT_REBALANCE_MS).toBe(
			coreRebalance.DEFAULT_REBALANCE_MS,
		);
		const durations = [
			-1, 0, 500, 30_000, 60_000, 90_000, 3_600_000, 5_400_000, 86_400_000,
			172_800_000,
		];
		for (const ms of durations) {
			expect(pluginRebalance.formatDuration(ms)).toBe(
				coreRebalance.formatDuration(ms),
			);
		}
		for (const ms of [
			NaN,
			-1,
			0,
			59_000,
			60_000,
			90_000,
			5_400_000,
			86_400_000,
		]) {
			expect(pluginRebalance.formatRemaining(ms)).toBe(
				coreRebalance.formatRemaining(ms),
			);
		}
	});

	test("chain row merging matches core and keeps object identity", () => {
		const first = chain("first");
		const second = chain("second");
		const sameFirst = chain("first");

		expect(pluginChainView.sameChain(first, sameFirst)).toBe(
			coreChainView.sameChain(first, sameFirst),
		);
		expect(
			pluginChainView.sameChain(
				first,
				chain("first", [target({ resolved: "x" })]),
			),
		).toBe(
			coreChainView.sameChain(
				first,
				chain("first", [target({ resolved: "x" })]),
			),
		);

		const rows = [first, second];
		const unchanged = pluginChainView.mergeChainRows(rows, [
			chain("first"),
			chain("second"),
		]);
		expect(unchanged).toBe(rows);

		const changed = pluginChainView.mergeChainRows(rows, [
			chain("first"),
			chain("second", [target({ modelID: "m2" })]),
		]);
		expect(changed).not.toBe(rows);
		expect(changed[0]).toBe(first);
		expect(changed[1]).not.toBe(second);

		const before = [
			{ brand: "A", rows: [first, second] },
			{ brand: "B", rows: [chain("third")] },
		];
		const groups = pluginChainView.mergeChainGroups(before, [
			{ brand: "A", rows: [first, second] },
			{ brand: "B", rows: [before[1].rows[0]] },
		]);
		expect(groups).toBe(before);
		expect(pluginChainView.mergeChainGroups(before, [before[0]])).toEqual([
			before[0],
		]);
	});
});
