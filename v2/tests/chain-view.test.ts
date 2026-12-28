import { describe, expect, test } from "bun:test";
import * as chainView from "../core/chain-view";
import { mergeChainRows, sameChain } from "../core/chain-view";
import type { Chain, Target } from "../types";

const PACKAGE = "@opencode/ai/providers/openai-compatible";

function targetRowKey(
	chainKey: string,
	providerID: string,
	modelID: string,
): string {
	const fn = (
		chainView as typeof chainView & {
			targetRowKey?: (
				chainKey: string,
				providerID: string,
				modelID: string,
			) => string;
		}
	).targetRowKey;
	expect(fn).toBeDefined();
	return fn ? fn(chainKey, providerID, modelID) : "";
}

function matchingTarget(
	targets: readonly Target[],
	providerID: string,
	modelID?: string,
): Target | undefined {
	const fn = (
		chainView as typeof chainView & {
			matchingTarget?: (
				targets: readonly Target[],
				providerID: string,
				modelID?: string,
			) => Target | undefined;
		}
	).matchingTarget;
	expect(fn).toBeDefined();
	return fn ? fn(targets, providerID, modelID) : undefined;
}

function targetRowLabel(
	target: Pick<Target, "name" | "resolved" | "state">,
	expanded = false,
): string {
	const fn = (
		chainView as typeof chainView & {
			targetRowLabel?: (
				target: Pick<Target, "name" | "resolved" | "state">,
				expanded?: boolean,
			) => string;
		}
	).targetRowLabel;
	expect(fn).toBeDefined();
	return fn ? fn(target, expanded) : "";
}

function chain(
	key: string,
	targets: {
		context?: number;
		modelID?: string;
		providerID: string;
		state?: string;
	}[],
): Chain {
	return {
		context: 200_000,
		key,
		label: key,
		limit: "",
		package: PACKAGE,
		stored: false,
		targets: targets.map((target) => ({
			assumedFrom: "",
			context: target.context ?? 0,
			contextSource: "unknown",
			modelID: target.modelID ?? key,
			name: target.modelID ?? key,
			providerID: target.providerID,
			resolved: target.modelID ?? key,
			state: target.state ?? "available",
		})),
	};
}

describe("a polled row list", () => {
	test("an unchanged row keeps the object the panel already rendered", () => {
		const before = [chain("a", [{ providerID: "p1" }])];
		const after = [chain("a", [{ providerID: "p1" }])];

		// Identity is what Solid's <For> keys on. A fresh object for an unchanged
		// row makes the panel throw away the DOM under it, which is what closed
		// the model picker every two seconds while somebody was choosing in it.
		expect(sameChain(before[0], after[0])).toBe(true);
		expect(mergeChainRows(before, after)[0]).toBe(before[0]);
	});

	test("a list that changed nothing is the same list, not a new one", () => {
		const before = [chain("a", [{ providerID: "p1" }])];
		const after = [chain("a", [{ providerID: "p1" }])];
		expect(mergeChainRows(before, after)).toBe(before);
	});

	test("a row whose target changed is replaced", () => {
		const before = [chain("a", [{ providerID: "p1", state: "available" }])];
		const after = [chain("a", [{ providerID: "p1", state: "limited" }])];

		expect(sameChain(before[0], after[0])).toBe(false);
		expect(mergeChainRows(before, after)[0]).toBe(after[0]);
	});

	test("a target added or removed changes the row", () => {
		const one = chain("a", [{ providerID: "p1" }]);
		const two = chain("a", [{ providerID: "p1" }, { providerID: "p2" }]);
		expect(sameChain(one, two)).toBe(false);
		expect(sameChain(two, one)).toBe(false);
	});

	test("the model actually sent is part of the row", () => {
		// `resolved` is the free spelling a free-only credential gets; a row that
		// stopped substituting must not keep showing the substituted id.
		const paid = chain("a", [{ providerID: "p1" }]);
		const free = chain("a", [{ modelID: "a-free", providerID: "p1" }]);
		expect(sameChain(paid, free)).toBe(false);
	});

	test("a row the server dropped leaves, and a new one arrives", () => {
		const before = [
			chain("a", [{ providerID: "p1" }]),
			chain("b", [{ providerID: "p1" }]),
		];
		const after = [
			chain("a", [{ providerID: "p1" }]),
			chain("c", [{ providerID: "p1" }]),
		];

		const merged = mergeChainRows(before, after);
		expect(merged.map((row) => row.key)).toEqual(["a", "c"]);
		expect(merged[0]).toBe(before[0]);
		expect(merged[1]).toBe(after[1]);
	});

	test("a reordered list follows the server's order", () => {
		const a = chain("a", [{ providerID: "p1" }]);
		const b = chain("b", [{ providerID: "p1" }]);

		const merged = mergeChainRows(
			[a, b],
			[chain("b", [{ providerID: "p1" }]), chain("a", [{ providerID: "p1" }])],
		);
		expect(merged.map((row) => row.key)).toEqual(["b", "a"]);
		expect(merged[0]).toBe(b);
		expect(merged[1]).toBe(a);
	});

	test("targetRowKey distinguishes repeated providers by model", () => {
		expect(targetRowKey("row", "p1", "m1")).not.toBe(
			targetRowKey("row", "p1", "m2"),
		);
		expect(targetRowKey("row", "p1", "m1")).toBe(
			targetRowKey("row", "p1", "m1"),
		);
		expect(targetRowKey("row", "p1", "m1")).not.toBe(
			targetRowKey("other", "p1", "m1"),
		);
	});

	test("sameChain treats reordered repeated-provider targets as changed", () => {
		const before = [
			chain("a", [
				{ modelID: "m1", providerID: "p1" },
				{ modelID: "m2", providerID: "p1" },
			]),
		];
		const reordered = [
			chain("a", [
				{ modelID: "m2", providerID: "p1" },
				{ modelID: "m1", providerID: "p1" },
			]),
		];
		expect(sameChain(before[0], reordered[0])).toBe(false);
		expect(mergeChainRows(before, reordered)[0]).toBe(reordered[0]);

		const identical = [
			chain("a", [
				{ modelID: "m1", providerID: "p1" },
				{ modelID: "m2", providerID: "p1" },
			]),
		];
		expect(sameChain(before[0], identical[0])).toBe(true);
		expect(mergeChainRows(before, identical)).toBe(before);

		const onlyModel = chain("a", [{ modelID: "m1", providerID: "p1" }]);
		const otherModel = chain("a", [{ modelID: "m2", providerID: "p1" }]);
		otherModel.targets[0]!.name = onlyModel.targets[0]!.name;
		otherModel.targets[0]!.resolved = onlyModel.targets[0]!.resolved;
		expect(sameChain(onlyModel, otherModel)).toBe(false);
	});

	test("matchingTarget picks the serving model on a repeated provider", () => {
		const targets = chain("a", [
			{ context: 200_000, modelID: "m1", providerID: "p1" },
			{ context: 1_000_000, modelID: "m2", providerID: "p1" },
		]).targets;
		const resolvedTargets = targets.map((entry) =>
			entry.modelID === "m2" ? { ...entry, resolved: "m2-free" } : entry,
		);

		expect(matchingTarget(targets, "p1", "m2")?.modelID).toBe("m2");
		expect(matchingTarget(resolvedTargets, "p1", "m2-free")?.resolved).toBe(
			"m2-free",
		);
		expect(matchingTarget(targets, "p1", "m1")?.modelID).toBe("m1");
		expect(matchingTarget(targets, "p1")?.modelID).toBe("m1");
		expect(matchingTarget(targets, "p1", "missing")).toBeUndefined();
		expect(matchingTarget(targets, "p2", "m1")).toBeUndefined();
	});
});

describe("target row label", () => {
	const target = {
		name: "DeepSeek V4.1 Flash 1214",
		resolved: "deepseek-v4.1-flash-1214",
		state: "available",
	};

	test("an in-use target includes the full resolved model ID", () => {
		expect(targetRowLabel({ ...target, state: "in use" })).toBe(
			"DeepSeek V4.1 Flash 1214 (deepseek-v4.1-flash-1214)",
		);
		expect(targetRowLabel({ ...target, state: "in use, limited" })).toBe(
			"DeepSeek V4.1 Flash 1214 (deepseek-v4.1-flash-1214)",
		);
		expect(targetRowLabel({ ...target, state: "in use, unavailable" })).toBe(
			"DeepSeek V4.1 Flash 1214 (deepseek-v4.1-flash-1214)",
		);
	});

	test("non-in-use rows keep the compact display name", () => {
		expect(targetRowLabel(target)).toBe("DeepSeek V4.1 Flash 1214");
		expect(targetRowLabel({ ...target, state: "pending" })).toBe(
			"DeepSeek V4.1 Flash 1214",
		);
		expect(targetRowLabel({ ...target, state: "limited" })).toBe(
			"DeepSeek V4.1 Flash 1214",
		);
	});

	test("expanded rows show the resolved model ID", () => {
		expect(targetRowLabel({ ...target, state: "in use" }, true)).toBe(
			"deepseek-v4.1-flash-1214",
		);
		expect(targetRowLabel(target, true)).toBe("deepseek-v4.1-flash-1214");
	});

	test("a name that already is the resolved ID is not duplicated", () => {
		expect(
			targetRowLabel({
				name: "deepseek-v4.1-flash-1214",
				resolved: "deepseek-v4.1-flash-1214",
				state: "in use",
			}),
		).toBe("deepseek-v4.1-flash-1214");
		expect(
			targetRowLabel({
				name: "",
				resolved: "deepseek-v4.1-flash-1214",
				state: "in use",
			}),
		).toBe("deepseek-v4.1-flash-1214");
	});
});
