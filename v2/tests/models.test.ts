import { describe, expect, test } from "bun:test";
import {
	ambiguousModels,
	groupByBrand,
	matchModel,
	modelBrand,
	modelFamily,
	normalizeModel,
} from "../core/models";

describe("model names", () => {
	test("normalise collapses the spellings providers disagree about", () => {
		expect(normalizeModel("deepseek/deepseek-v4.1-flash")).toBe(
			"deepseek-v4.1-flash",
		);
		expect(normalizeModel("DeepSeek V4.1 Flash")).toBe("deepseek-v4.1-flash");
		expect(normalizeModel("moonshotai/Kimi-K3.1-Pro")).toBe("kimi-k3.1-pro");
		expect(normalizeModel("Kimi K3.1 Pro")).toBe("kimi-k3.1-pro");
		expect(normalizeModel("inclusionai/ling-3.1-flash:free")).toBe(
			"ling-3.1-flash",
		);
	});

	test("family drops a build tag but keeps a version", () => {
		expect(modelFamily("deepseek-v4.1-flash-1017")).toBe("deepseek-v4.1-flash");
		expect(modelFamily("DeepSeek V4.1 Flash 1017")).toBe("deepseek-v4.1-flash");
		expect(modelFamily("claude-haiku-4-5-20251001")).toBe("claude-haiku-4.5");
		expect(modelFamily("glm-5.3")).toBe("glm-5.3");
		expect(modelFamily("claude-opus-4-8")).toBe("claude-opus-4.8");
	});

	test("a version spelled with a hyphen is the same version spelled with a dot", () => {
		// commandcode and saygm write `claude-fable-5-2`; cline-pass and
		// open-design write `claude-fable-5.2`. Two keys meant two picker rows
		// with one label, and the same model could not fail over between them.
		expect(modelFamily("claude-fable-5-2")).toBe(
			modelFamily("claude-fable-5.2"),
		);
		expect(modelFamily("claude-opus-4-8")).toBe(
			modelFamily("anthropic/claude-opus-4.8"),
		);
		expect(modelFamily("deepseek-v4-1-flash")).toBe("deepseek-v4.1-flash");
	});

	test("a trailing number that is not a version is left alone", () => {
		// Folding `-3-70b` would invent a version out of a size, and `-8x7b`
		// is a shape. Only digits on both sides of the separator fold.
		expect(modelFamily("llama-3-70b")).toBe("llama-3-70b");
		expect(modelFamily("mixtral-8x7b")).toBe("mixtral-8x7b");
		expect(modelFamily("deepseek-r1")).toBe("deepseek-r1");
	});
});

describe("model matching", () => {
	const candidates = [
		{ modelID: "deepseek/deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash" },
		{
			modelID: "deepseek/deepseek-v4.1-flash-fast",
			name: "DeepSeek V4.1 Flash Fast",
		},
		{ modelID: "moonshotai/Kimi-K3.1-Pro", name: "Kimi K3.1 Pro" },
	];

	test("an exact id outranks everything", () => {
		const match = matchModel("deepseek/deepseek-v4.1-flash-fast", candidates);
		expect(match?.model.modelID).toBe("deepseek/deepseek-v4.1-flash-fast");
		expect(match?.score).toBe(5);
	});

	test("a build tag is what the query names, not a stripped identity", () => {
		// `deepseek-v4.1-flash-1017` is one model's exact id and, with its build
		// tag folded, also matches the plain model. Scoring the two the same left
		// the picker's choice decided by list order, so choosing the 1017 build
		// stored the plain one and the chain never showed the tag.
		const builds = [
			{ modelID: "deepseek-v4.1-flash", name: "DeepSeek-V4.1-Flash" },
			{ modelID: "deepseek-v4.1-flash-1017", name: "DeepSeek-V4.1-Flash-1017" },
		];
		const match = matchModel("deepseek-v4.1-flash-1017", builds);
		expect(match?.model.modelID).toBe("deepseek-v4.1-flash-1017");
		expect(ambiguousModels(match)).toHaveLength(0);
	});

	test("the picker's label resolves to the provider id", () => {
		const match = matchModel("Kimi K3.1 Pro", candidates);
		expect(match?.model.modelID).toBe("moonshotai/Kimi-K3.1-Pro");
	});

	test("a build-tagged variant resolves to the untagged model", () => {
		const match = matchModel("DeepSeek V4.1 Flash 1017", candidates);
		expect(match?.model.modelID).toBe("deepseek/deepseek-v4.1-flash");
	});

	test("a model that is merely similar does not match", () => {
		expect(matchModel("DeepSeek V4.1 Flash Ultrafast", candidates)).toBe(
			undefined,
		);
	});

	test("a name shared by two families reports the tie", () => {
		const twins = [
			{ modelID: "vendor/thing-1", name: "Thing" },
			{ modelID: "vendor/thing-2", name: "Thing" },
		];
		const match = matchModel("Thing", twins);
		expect(match?.ties.length).toBe(2);
	});
});

describe("model matching by the question people type", () => {
	const variants = [
		{ modelID: "deepseek/deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash" },
		{ modelID: "deepseek/deepseek-v4.1-eco", name: "DeepSeek V4.1 Eco" },
		{ modelID: "deepseek/deepseek-v4.1-cloud", name: "DeepSeek V4.1 Cloud" },
	];

	test("a spaced query without the v finds every variant", () => {
		const match = matchModel("deepseek 4.1", variants);
		expect(match?.ties.map((model) => model.modelID).sort()).toEqual(
			variants.map((model) => model.modelID).sort(),
		);
	});

	test("naming the variant resolves it instead of the family", () => {
		const match = matchModel("deepseek 4.1 eco", variants);
		expect(match?.model.modelID).toBe("deepseek/deepseek-v4.1-eco");
	});

	test("a partial query is ambiguous, not silently the first row", () => {
		expect(ambiguousModels(matchModel("deepseek 4.1", variants))).toHaveLength(
			3,
		);
		expect(
			ambiguousModels(matchModel("deepseek 4.1 eco", variants)),
		).toHaveLength(0);
	});
});

describe("modelBrand", () => {
	test("a version suffix is dropped", () => {
		expect(modelBrand("Qwen3.7 Max")).toBe("Qwen");
		expect(modelBrand("GLM 5.3 Flash")).toBe("GLM");
	});

	test("plain brand names pass through", () => {
		expect(modelBrand("Claude Fable 5.2")).toBe("Claude");
		expect(modelBrand("DeepSeek V4.1 Flash")).toBe("DeepSeek");
		expect(modelBrand("MiMo V2.6 Flash")).toBe("MiMo");
		expect(modelBrand("Kimi K3.1 Pro")).toBe("Kimi");
	});

	test("a label that is not a brand keeps its first word", () => {
		expect(modelBrand("gpt-5")).toBe("gpt");
		expect(modelBrand("5")).toBe("5");
	});

	test("a hyphenated label groups by what precedes the dash", () => {
		expect(modelBrand("GLM-5.3")).toBe("GLM");
		expect(modelBrand("Claude-Fable-5.2")).toBe("Claude");
		expect(modelBrand("deepseek-v4.1-flash")).toBe("deepseek");
		expect(modelBrand("kimi-k3.1-pro")).toBe("kimi");
	});

	test("a vendor prefix is not part of the brand", () => {
		// A row labelled with its raw id would otherwise brand itself
		// `deepseek/deepseek`, a third DeepSeek header beside `DeepSeek` and
		// `deepseek` for the same vendor.
		expect(modelBrand("deepseek/deepseek-v4.1-flash-1017-free")).toBe(
			"deepseek",
		);
		expect(modelBrand("anthropic/claude-sonnet-5.5")).toBe("claude");
	});
});

describe("groupByBrand", () => {
	test("rows gather under their brand, groups in order", () => {
		const rows = [
			{ label: "Claude Fable 5.1" },
			{ label: "DeepSeek V4 Pro" },
			{ label: "Claude Opus 5.5" },
			{ label: "GLM-5.3" },
		];
		const grouped = groupByBrand(rows);

		expect(grouped.map((group) => group.brand)).toEqual([
			"Claude",
			undefined,
			undefined,
		]);
		expect(grouped[0]?.rows.map((row) => row.label)).toEqual([
			"Claude Fable 5.1",
			"Claude Opus 5.5",
		]);
		expect(grouped[1]?.rows.map((row) => row.label)).toEqual([
			"DeepSeek V4 Pro",
		]);
	});

	test("the same vendor is one header whatever its spelling", () => {
		// The panel showed three DeepSeek headers: the human label, a raw id in
		// lower case, and a vendor-prefixed raw id. One vendor, one header.
		const rows = [
			{ label: "DeepSeek V4 Flash" },
			{ label: "DeepSeek V4.1 Flash" },
			{ label: "deepseek-v3.2-tee" },
			{ label: "deepseek-v4.1-flash-eco" },
			{ label: "deepseek/deepseek-v4.1-flash-1017-free" },
		];
		const grouped = groupByBrand(rows);

		const headers = grouped.filter((group) => group.brand);
		expect(headers).toHaveLength(1);
		expect(headers[0]?.rows).toHaveLength(5);
		// The header keeps the vendor's own capitalisation rather than the
		// lower-case of whichever raw id happened to sort first.
		expect(headers[0]?.brand).toBe("DeepSeek");
	});

	test("an empty list has no groups", () => {
		expect(groupByBrand([])).toEqual([]);
	});
});
