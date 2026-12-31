import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
	copy as coreCopy,
	normalizeUnknownWindowMode as coreNormalizeUnknownWindowMode,
	unknownWindowModeLabel as coreUnknownWindowModeLabel,
	unknownWindowModeOptions as coreUnknownWindowModeOptions,
} from "../copy";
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

	test("unknown-window helpers match core and expose four ordered options", () => {
		const modes: unknown[] = [
			"auto",
			"largest",
			"smallest",
			"manual",
			"custom",
			"LARGEST",
			"",
			undefined,
			null,
			42,
		];
		for (const mode of modes) {
			expect(pluginCopy.unknownWindowModeLabel(mode)).toBe(
				coreUnknownWindowModeLabel(mode),
			);
			expect(pluginCopy.normalizeUnknownWindowMode(mode)).toBe(
				coreNormalizeUnknownWindowMode(mode),
			);
		}
		expect(pluginCopy.unknownWindowModeOptions()).toEqual(
			coreUnknownWindowModeOptions(),
		);
		expect(coreUnknownWindowModeOptions()).toEqual([
			{ label: "dynamic (auto)", value: "auto" },
			{ label: "borrow largest published", value: "largest" },
			{ label: "borrow smallest published", value: "smallest" },
			{ label: "custom", value: "manual" },
		]);
		expect(coreUnknownWindowModeLabel("auto")).toBe("dynamic (auto)");
		expect(coreUnknownWindowModeLabel("largest")).toBe(
			"borrow largest published",
		);
		expect(coreUnknownWindowModeLabel("smallest")).toBe(
			"borrow smallest published",
		);
		expect(coreUnknownWindowModeLabel("manual")).toBe("custom");
		expect(coreUnknownWindowModeLabel("bogus")).toBe("dynamic (auto)");
		for (const mode of ["auto", "largest", "smallest", "manual"] as const) {
			expect(coreNormalizeUnknownWindowMode(mode)).toBe(mode);
		}
		expect(coreNormalizeUnknownWindowMode("custom")).toBe("auto");
	});

	test("GUI and TUI wire four options, manual-only size and no legacy borrow copy", () => {
		const sources = {
			commands: readFileSync(
				new URL("../server/commands.ts", import.meta.url),
				"utf8",
			),
			coreCopy: readFileSync(new URL("../copy.ts", import.meta.url), "utf8"),
			guiCopy: readFileSync(
				new URL("../gui-plugin/copy.js", import.meta.url),
				"utf8",
			),
			guiInit: readFileSync(
				new URL("../gui-plugin/init.js", import.meta.url),
				"utf8",
			),
			readme: readFileSync(new URL("../../README.md", import.meta.url), "utf8"),
			tui: readFileSync(new URL("../tui/panel.tsx", import.meta.url), "utf8"),
		};
		for (const [name, source] of Object.entries(sources)) {
			expect(source, name).not.toContain("unknownWindowBorrow");
		}

		const gui = sources.guiInit;
		expect(gui).toMatch(
			/state\.unknownWindowMode\s*=\s*normalizeUnknownWindowMode\(\s*unknownState\?\.mode,?\s*\)/,
		);
		expect(gui).toMatch(/options:\s*unknownWindowModeOptions\(\)/);
		expect(gui).toMatch(
			/const mode = normalizeUnknownWindowMode\(event\.value\)/,
		);
		expect(gui).toMatch(
			/unknownWindowModeLabel\(\s*state\.unknownWindowMode,?\s*\)/,
		);
		const guiGuard = gui.indexOf('if (state.unknownWindowMode === "manual")');
		const guiLabel = gui.indexOf('"unknown-window-size-label"');
		expect(guiGuard).toBeGreaterThan(-1);
		expect(guiLabel).toBeGreaterThan(guiGuard);
		expect(gui).toMatch(
			/state\.unknownWindowMode === "manual" && state\.unknownWindowSize/,
		);

		const tui = sources.tui;
		expect(tui).toMatch(
			/unknownWindowModeOptions\(\)[\s\S]{0,200}?title:\s*option\.label,[\s\S]{0,80}?value:\s*option\.value/,
		);
		expect(tui).toMatch(
			/normalizeUnknownWindowMode\(\s*unknownWindow\(\)\.mode,?\s*\)/,
		);
		expect(
			tui.match(/unknownWindowModeLabel\(\s*unknownWindow\(\)\.mode,?\s*\)/g)
				?.length ?? 0,
		).toBeGreaterThanOrEqual(2);
		expect(tui).toMatch(
			/<Show when=\{unknownWindow\(\)\.mode === "manual"\}>[\s\S]{0,400}?itemID\("unknown-window-size"\)/,
		);
		expect(tui).toMatch(
			/if \(unknownWindow\(\)\.mode === "manual"\) \{[\s\S]{0,200}?id: "unknown-window-size"/,
		);
	});

	test("context readout arithmetic matches core", () => {
		expect(pluginContext.MAX_PERCENT).toBe(coreContext.MAX_PERCENT);
		for (const limit of ["", "200", "10%", "272", "abc", "100%", "1m"]) {
			for (const buffer of ["", "20", "5%", "0.5", "10%", "0", "0%"]) {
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
			{
				agent: "plan",
				alias: "b",
				applied: "",
				at: now - 10_000,
				familyKey: "m1",
				label: "M1",
				modelID: "m1",
				providerID: "p2",
				sessionID: "session-b",
				variant: "",
				working: false,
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
			{
				account: account({ providerID: "p2" }),
				alias: "b",
				now,
				providerID: "p2",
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

test("use control wording matches core", () => {
	for (const pending of [false, true]) {
		expect(pluginFormat.useAction(pending)).toEqual(
			coreFormat.useAction(pending),
		);
	}
});

test("plugin chain-view copies targetRowKey and matchingTarget from core", () => {
	const targets = [
		target({
			context: 200_000,
			modelID: "m1",
			providerID: "p1",
			resolved: "m1",
		}),
		target({
			context: 1_000_000,
			modelID: "m2",
			providerID: "p1",
			resolved: "m2-free",
		}),
	];
	expect(typeof pluginChainView.targetRowKey).toBe("function");
	expect(typeof pluginChainView.matchingTarget).toBe("function");
	for (const key of [
		["row", "p1", "m1"],
		["row", "p1", "m2"],
		["other", "p1", "m1"],
	] as const) {
		expect(pluginChainView.targetRowKey(key[0], key[1], key[2])).toBe(
			coreChainView.targetRowKey(key[0], key[1], key[2]),
		);
	}
	for (const [providerID, modelID] of [
		["p1", "m1"],
		["p1", "m2"],
		["p1", "m2-free"],
		["p1", undefined],
		["p1", "missing"],
		["p2", "m1"],
	] as const) {
		expect(
			pluginChainView.matchingTarget(targets, providerID, modelID),
		).toEqual(coreChainView.matchingTarget(targets, providerID, modelID));
	}
	expect(pluginChainView.matchingTarget(targets, "p1", "m1")?.modelID).toBe(
		"m1",
	);
	expect(
		pluginChainView.matchingTarget(targets, "p1", "m2-free")?.modelID,
	).toBe("m2");
	expect(pluginChainView.matchingTarget(targets, "p1")).toEqual(targets[0]);
	expect(
		pluginChainView.matchingTarget(targets, "p1", "missing"),
	).toBeUndefined();
	expect(pluginCopy.copy.noProviders).toBe("no providers saved");
	expect(coreCopy.noProviders).toBe("no providers saved");
	expect("everyProviderUsed" in coreCopy).toBe(false);
	expect("everyProviderUsed" in pluginCopy.copy).toBe(false);
	for (const source of [
		readFileSync(new URL("../copy.ts", import.meta.url), "utf8"),
		readFileSync(new URL("../gui-plugin/copy.js", import.meta.url), "utf8"),
	]) {
		expect(source).not.toContain("everyProviderUsed");
	}
});

test("plugin chain-view targetRowLabel matches core for in-use and expanded rows", () => {
	expect(typeof pluginChainView.targetRowLabel).toBe("function");
	expect(typeof coreChainView.targetRowLabel).toBe("function");
	const rows = [
		target({
			name: "DeepSeek V4.1 Flash 1214",
			resolved: "deepseek-v4.1-flash-1214",
			state: "available",
		}),
		target({
			name: "DeepSeek V4.1 Flash 1214",
			resolved: "deepseek-v4.1-flash-1214",
			state: "in use",
		}),
		target({
			name: "DeepSeek V4.1 Flash 1214",
			resolved: "deepseek-v4.1-flash-1214",
			state: "in use, limited",
		}),
		target({
			name: "DeepSeek V4.1 Flash 1214",
			resolved: "deepseek-v4.1-flash-1214",
			state: "pending",
		}),
		target({
			name: "deepseek-v4.1-flash-1214",
			resolved: "deepseek-v4.1-flash-1214",
			state: "in use",
		}),
		target({
			name: "",
			resolved: "deepseek-v4.1-flash-1214",
			state: "in use",
		}),
	];
	for (const row of rows) {
		for (const expanded of [undefined, false, true]) {
			expect(pluginChainView.targetRowLabel(row, expanded)).toBe(
				coreChainView.targetRowLabel(row, expanded),
			);
		}
	}
	expect(coreChainView.targetRowLabel(rows[1]!)).toBe(
		"DeepSeek V4.1 Flash 1214 (deepseek-v4.1-flash-1214)",
	);
	expect(coreChainView.targetRowLabel(rows[2]!, true)).toBe(
		"deepseek-v4.1-flash-1214",
	);
});

test("GUI and TUI render the message banner and address targets by provider and model", () => {
	const gui = readFileSync(
		new URL("../gui-plugin/init.js", import.meta.url),
		"utf8",
	);
	const tui = readFileSync(
		new URL("../tui/panel.tsx", import.meta.url),
		"utf8",
	);
	const coreCopySource = readFileSync(
		new URL("../copy.ts", import.meta.url),
		"utf8",
	);
	const guiCopySource = readFileSync(
		new URL("../gui-plugin/copy.js", import.meta.url),
		"utf8",
	);

	expect(gui).toMatch(
		/const\s*\{[^}]*\btargetRowKey\b[^}]*\}\s*=\s*require\("\.\/chain-view\.js"\)/,
	);
	expect(gui).toMatch(
		/const\s*\{[^}]*\bmatchingTarget\b[^}]*\}\s*=\s*require\("\.\/chain-view\.js"\)/,
	);
	expect(gui).toMatch(
		/const\s*\{[^}]*\btargetRowLabel\b[^}]*\}\s*=\s*require\("\.\/chain-view\.js"\)/,
	);
	expect(gui).toContain("targetRowLabel(target, open)");
	expect(gui).toMatch(/if \(state\.message\) \{[\s\S]{0,160}?children\.push\(/);
	expect(gui).toMatch(
		/ui\.text\(state\.message,\s*\{[\s\S]{0,160}?key: "panel-message"/,
	);
	const renderPanelGui = gui.slice(gui.indexOf("function renderPanel"));
	expect(renderPanelGui).toContain('state.message || ""');

	const addableBlock =
		/function addableProviders\([^)]*\) \{[\s\S]*?\n\t\}/.exec(gui)?.[0] ?? "";
	expect(addableBlock).not.toBe("");
	expect(addableBlock).not.toContain("chain.targets");
	expect(gui).toContain(
		"targetRowKey(chain.key, target.providerID, target.modelID)",
	);
	expect(gui).toMatch(
		/call\("chainMove",\s*\{[\s\S]{0,200}?modelID: target\.modelID/,
	);
	expect(gui).toMatch(
		/call\("chainRemove",\s*\{[\s\S]{0,160}?modelID: target\.modelID/,
	);
	expect(gui).toContain('t("noProviders")');
	expect(gui).toMatch(
		/disabled: addable\.length === 0,\s*help: addable\.length === 0 \? t\("noProviders"\)/,
	);
	expect(gui).not.toContain("everyProviderUsed");

	const guiRun =
		/async function run\(action\) \{[\s\S]*?\n\t\}/.exec(gui)?.[0] ?? "";
	expect(guiRun).toContain("return reply");

	const addTargetBlock =
		/async function addTarget\(chainKey, modelID\) \{[\s\S]*?\n\t\}/.exec(
			gui,
		)?.[0] ?? "";
	expect(addTargetBlock).toContain("const reply = await run(");
	const guardAt = addTargetBlock.indexOf("reply?.ok === true");
	const clearAt = addTargetBlock.indexOf('state.adding = ""');
	expect(guardAt).toBeGreaterThan(-1);
	expect(clearAt).toBeGreaterThan(guardAt);

	const contextBlock =
		/function currentRowContext\(props\) \{[\s\S]*?\n\t\}/.exec(gui)?.[0] ?? "";
	expect(contextBlock).toContain(
		"matchingTarget(row.targets, serving.providerID, serving.modelID)",
	);
	expect(contextBlock).toMatch(
		/entry\.sessionID === sessionId|entry\.sessionID === sessionID/,
	);
	expect(contextBlock).not.toMatch(
		/\.find\(\(entry\)\s*=>\s*entry\.providerID === serving\.providerID\)/,
	);

	expect(tui).toMatch(
		/import\s*\{[^}]*\btargetRowLabel\b[^}]*\}\s*from\s*"\.\.\/core\/chain-view"/,
	);
	expect(tui).toMatch(
		/targetRowLabel\(\s*target,\s*openId\(\) === rowKey,?\s*\)/,
	);
	expect(tui).toMatch(
		/<Show when=\{message\(\)\}>[\s\S]{0,120}?<text>\{message\(\)\}<\/text>[\s\S]{0,20}?<\/Show>/,
	);
	expect(tui).not.toContain("Nothing here for errors");
	expect(tui).not.toContain("everyProviderUsed");

	const tuiRun =
		/const run = async \(action: \(\) => Promise<unknown>\) => \{[\s\S]*?\n\t\};/.exec(
			tui,
		)?.[0] ?? "";
	expect(tuiRun).toContain("return reply");

	const startAddBlock =
		/const startAdd = async \(chain: Chain\) => \{[\s\S]*?\n\t\};/.exec(
			tui,
		)?.[0] ?? "";
	expect(startAddBlock).toContain('setMessage("")');
	expect(startAddBlock).not.toContain("everyProviderUsed");
	expect(startAddBlock).not.toContain("used");
	expect(startAddBlock).toContain("copy.noProviders");
	expect(startAddBlock).toMatch(/const reply = await run\(/);
	expect(startAddBlock).toMatch(
		/if \(reply\?\.ok === true\) \{[\s\S]{0,160}?setCollapsed/,
	);

	const servedBlock =
		/const servedContext = \(\) => \{[\s\S]*?\n\t\};/.exec(tui)?.[0] ?? "";
	expect(servedBlock).toMatch(
		/matchingTarget\(\s*row\?\.targets \?\? \[\],\s*entry\.providerID,\s*entry\.modelID,?\s*\)/,
	);
	expect(servedBlock).toContain("entry.sessionID === props.panel.sessionID");
	expect(servedBlock).not.toContain(
		"entryTarget.providerID === entry.providerID",
	);

	expect(
		(
			tui.match(
				/targetRowKey\(\s*chain\.key,\s*target\.providerID,\s*target\.modelID,?\s*\)/g,
			) ?? []
		).length,
	).toBeGreaterThanOrEqual(2);
	expect(tui).toMatch(
		/client\.chainRemove\(\{[\s\S]{0,160}?modelID: target\.modelID/,
	);
	expect(tui).toMatch(/client\.chainMove\(\{[\s\S]{0,200}?modelID/);

	const moveBlock =
		/const moveTarget = async \([\s\S]*?\n\t\};/.exec(tui)?.[0] ?? "";
	expect(moveBlock).toContain("modelID: string");
	expect(moveBlock).toContain("target.modelID === modelID");
	expect(moveBlock).toContain("targetRowKey(chain.key, providerID, modelID)");
	expect(moveBlock).toMatch(/client\.chainMove\(\{[\s\S]{0,200}?modelID/);

	for (const source of [coreCopySource, guiCopySource]) {
		expect(source).not.toContain("everyProviderUsed");
	}
});

test("GUI and TUI expose the two dependent switches", () => {
	for (const key of [
		"activeTurnTrim",
		"toolResultCollapse",
		"on",
		"off",
	] as const) {
		expect(typeof coreCopy[key]).toBe("string");
		expect(pluginCopy.copy[key]).toBe(coreCopy[key]);
	}
	const gui = readFileSync(
		new URL("../gui-plugin/init.js", import.meta.url),
		"utf8",
	);
	expect(gui).toContain('call("setActiveTurnTrim"');
	expect(gui).toContain('call("setToolResultCollapse"');
	expect(gui).toMatch(/state\.activeTurnTrim\s*=/);
	expect(gui).toMatch(/state\.toolResultCollapse\s*=/);
	expect(gui).toContain("mode.activeTurnTrim");
	expect(gui).toContain("mode.toolResultCollapse");
	expect(gui).toContain('key: "active-turn-trim"');
	const switchAt = gui.indexOf("if (state.activeTurnTrim)");
	expect(switchAt).toBeGreaterThan(-1);
	const collapseAt = gui.indexOf('key: "tool-result-collapse"');
	expect(collapseAt).toBeGreaterThan(switchAt);
	expect(gui.slice(switchAt, collapseAt)).toContain("ui.checkbox");
	const modeAt = gui.indexOf('key: "context-mode-row"');
	const activeRowAt = gui.indexOf('key: "active-turn-trim-row"');
	const collapseRowAt = gui.indexOf('key: "tool-result-collapse-row"');
	const unknownRowAt = gui.indexOf("const unknownRow", collapseRowAt);
	expect(modeAt).toBeGreaterThan(-1);
	expect(activeRowAt).toBeGreaterThan(modeAt);
	expect(collapseRowAt).toBeGreaterThan(activeRowAt);
	expect(unknownRowAt).toBeGreaterThan(collapseRowAt);
	const modeBlock = gui.slice(modeAt, activeRowAt);
	expect(modeBlock).not.toContain('key: "active-turn-trim"');
	expect(modeBlock).not.toContain('key: "tool-result-collapse"');
	expect(gui.slice(activeRowAt, collapseRowAt)).toMatch(
		/\[\s*ui\.checkbox\(\{[\s\S]{0,800}?key: "active-turn-trim"/,
	);
	expect(gui.slice(collapseRowAt, unknownRowAt)).toMatch(
		/\[\s*ui\.checkbox\(\{[\s\S]{0,800}?key: "tool-result-collapse"/,
	);

	const tui = readFileSync(
		new URL("../tui/panel.tsx", import.meta.url),
		"utf8",
	);
	expect(tui).toContain("client.setActiveTurnTrim");
	expect(tui).toContain("client.setToolResultCollapse");
	expect(tui).toContain('id: "active-turn-trim"');
	expect(tui).toContain('id: "tool-result-collapse"');
	expect(tui).toMatch(
		/<Show when=\{contextMode\(\)\.activeTurnTrim\}>[\s\S]{0,400}?itemID\("tool-result-collapse"\)/,
	);
	expect(tui).toMatch(/active-turn-trim[\s\S]{0,400}?copy\.activeTurnTrim/);
});

test("GUI expanded provider note wraps at full width", () => {
	const gui = readFileSync(
		new URL("../gui-plugin/init.js", import.meta.url),
		"utf8",
	);
	const noteAt = gui.indexOf('key: "note",');
	const textAt = gui.indexOf('key: "note-text"', noteAt);
	expect(noteAt).toBeGreaterThan(-1);
	expect(textAt).toBeGreaterThan(noteAt);
	expect(gui.slice(noteAt, textAt)).toContain('w: open ? "full" : undefined');
	const textBlock = gui.slice(textAt, textAt + 300);
	expect(textBlock).toContain("minW: 0");
	expect(textBlock).toContain('w: open ? "full" : undefined');
	expect(textBlock).toContain("wrap: open");
});

test("docs describe repeatable provider targets and per-target limits", () => {
	const readme = readFileSync(
		new URL("../../README.md", import.meta.url),
		"utf8",
	);
	const chainsDoc = readFileSync(
		new URL("../design/model-chains.md", import.meta.url),
		"utf8",
	);
	const parityDoc = readFileSync(
		new URL("../design/tui-panel-parity.md", import.meta.url),
		"utf8",
	);

	const readmeText = readme.replace(/\s+/g, " ");
	const chainsText = chainsDoc.replace(/\s+/g, " ");

	expect(readme).toContain("Each target is a `(provider, model)` pair");
	expect(readme).toMatch(/chain\s+may repeat a provider/);
	expect(readme).toContain("remove|up|down <provider> [model]");
	expect(readme).toContain("target model's own");
	expect(readme).toContain("package-tag");
	expect(readme).toContain("free spelling");
	expect(readme).toContain("row's limit");
	expect(readme).not.toContain("same provider cannot appear twice");
	expect(readmeText).toContain("provider priority is authoritative");
	expect(readmeText).not.toContain("which follows the credential order");
	expect(readmeText).not.toContain("only when every kept message has an id");
	for (const phrase of [
		"derived key",
		"matching tool-call id",
		"chained content digest",
		"leading instruction ids",
	]) {
		expect(readmeText).toContain(phrase);
	}

	expect(chainsDoc).not.toContain(
		"Two models from the same provider in one chain",
	);
	expect(chainsDoc).toContain("provider-priority");
	expect(chainsDoc).toContain("closest candidate");
	expect(chainsDoc).toContain("semantic-version");
	expect(chainsDoc).not.toContain("account-major and class-minor");
	expect(chainsDoc).toContain(
		"PRIMARY KEY (family_key, provider_id, model_id)",
	);
	expect(chainsDoc).toContain("exact duplicate");
	expect(chainsDoc).toContain("repeated provider");
	expect(chainsDoc).toContain("freeVariant");
	expect(chainsDoc).toContain("target-keyed");
	for (const stale of [
		"class/tier-major",
		"class-major",
		"class-ordered",
		"class-first",
		"provider-order-first",
		"within-class tiebreak",
		"tiebreak within one class",
	]) {
		expect(readmeText).not.toContain(stale);
		expect(chainsText).not.toContain(stale);
	}

	expect(parityDoc).toContain("[model]");
	expect(parityDoc).toContain("message banner");
	expect(parityDoc).toContain("stays open");
	expect(parityDoc).toContain("servedContext");
	expect(parityDoc).toContain("matchingTarget");
	expect(parityDoc).toContain("targetRowLabel");
	expect(parityDoc).toContain("full resolved model ID");
	expect(parityDoc).not.toContain("everyProviderUsed");
	expect(parityDoc).not.toContain("only providers not already used");
});

describe("provider-agnostic UI", () => {
	test("chain model requests do not pass a wire package", () => {
		const init = readFileSync(
			new URL("../gui-plugin/init.js", import.meta.url),
			"utf8",
		);
		expect(init).toContain('call("chainModels", { providerID })');
		expect(init).not.toContain("chain.package");
		expect(init).not.toContain("package: wire");
	});
});
