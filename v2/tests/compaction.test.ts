import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";

import { setContextMode, setLimit, setModelLimit } from "../core/context";
import { migrate } from "../core/schema";
import * as compactionStore from "../server/compaction";
import {
	type CompactionEvent,
	contextTokens,
	createCompactionController,
	type SessionTarget,
	targetsForFamily,
	withPublishedWindows,
} from "../server/compaction";
import type { FamilyRoute, ModelFamily } from "../server/connectors";
import { sessionTokens, sessionWindowKey } from "../server/route-memory";

function freshDb() {
	const db = new Database(":memory:");
	migrate(db);
	return db;
}

const fiveFieldTokens = {
	cache: { read: 7, write: 1 },
	input: 10,
	output: 3,
	reasoning: 2,
};

function step(sessionID: string, tokens: unknown): CompactionEvent {
	return { data: { sessionID, tokens }, type: "session.step.ended" };
}

const TARGET: SessionTarget = {
	context: 1_000_000,
	familyKey: "deepseek-v4.1-flash",
	providerID: "p1",
};

/** One controller per harness, so the in-flight guard is the thing under test. */
function harness(db: Database, target: SessionTarget | undefined) {
	const compacted: string[] = [];
	const logs: string[] = [];
	const controller = createCompactionController({
		compact: async (sessionID) => {
			compacted.push(sessionID);
		},
		db,
		recordLog: (kind, text) => logs.push(`${kind}: ${text}`),
		resolve: () => (target ? [target] : []),
	});
	return {
		compacted,
		handle: (event: CompactionEvent) => controller.handle(event),
		logs,
	};
}

describe("what a request filled", () => {
	test("it sums every part of the usage, cache included", () => {
		// A cached prefix still occupies the prompt, so it is part of the fill.
		expect(contextTokens(fiveFieldTokens)).toBe(23);
	});

	test("missing detail counts as nothing rather than as a hole", () => {
		expect(contextTokens(undefined)).toBe(0);
		expect(contextTokens({})).toBe(0);
		expect(contextTokens({ input: 5 })).toBe(5);
		expect(contextTokens({ input: Number.NaN, output: 4 })).toBe(4);
	});
});

describe("when a conversation is compacted", () => {
	test("it compacts at the threshold and not below it", async () => {
		const db = freshDb();
		const { compacted, handle } = harness(db, TARGET);

		// 20% of the declared 1M asks for 200k, less the built-in reserve of a
		// tenth of that limit.
		expect(await handle(step("s1", { input: 179_999 }))).toBe(false);
		expect(compacted).toEqual([]);

		expect(await handle(step("s1", { input: 180_000 }))).toBe(true);
		expect(compacted).toEqual(["s1"]);
	});

	test("a conversation never routed here is left alone", async () => {
		const db = freshDb();
		const { compacted, handle } = harness(db, undefined);

		expect(await handle(step("plain", { input: 5_000_000 }))).toBe(false);
		expect(compacted).toEqual([]);
	});

	test("the tightest window of the models a session ran decides the cut", async () => {
		const db = freshDb();
		const compacted: string[] = [];
		const logs: string[] = [];
		const wide: SessionTarget = {
			context: 1_000_000,
			familyKey: "wide-1",
			providerID: "p1",
		};
		const narrow: SessionTarget = {
			context: 100_000,
			familyKey: "narrow-1",
			providerID: "q",
		};
		const controller = createCompactionController({
			compact: async (sessionID) => {
				compacted.push(sessionID);
			},
			db,
			recordLog: (kind, text) => logs.push(`${kind}: ${text}`),
			// Wide first, so this cannot pass by taking the newest or the first:
			// the narrow window is what the conversation has to fit.
			resolve: () => [wide, narrow],
		});

		// 100k is inside the wide row's 180k cut and past the narrow row's 80k,
		// so nothing but the narrow window can explain compacting here.
		expect(await controller.handle(step("s1", { input: 100_000 }))).toBe(true);
		expect(compacted).toEqual(["s1"]);
		expect(logs.some((line) => line.includes("narrow-1"))).toBe(true);
	});

	test("a step that reports no usage does not compact at nothing", async () => {
		const db = freshDb();
		const { compacted, handle } = harness(db, TARGET);

		expect(await handle(step("s1", undefined))).toBe(false);
		expect(compacted).toEqual([]);
	});

	test("the share is clamped by the model that is actually serving", async () => {
		const db = freshDb();
		setLimit(db, "30%");
		// 30% of the declared 1M is 300k, but this connector holds 200k, so the
		// cut starts there. The reserve is a tenth of that window — 20k — and
		// not of the 300k the limit asked for, so the cut is 180k.
		const { compacted, handle } = harness(db, { ...TARGET, context: 200_000 });

		expect(await handle(step("s1", { input: 179_999 }))).toBe(false);
		expect(await handle(step("s1", { input: 180_000 }))).toBe(true);
		expect(compacted).toEqual(["s1"]);
	});

	test("a model's own share overrides the global and measures its window", async () => {
		const db = freshDb();
		setLimit(db, "90%");
		setModelLimit(db, "deepseek-v4.1-flash", "50%");
		const { compacted, handle } = harness(db, { ...TARGET, context: 200_000 });

		// 50% of this model's own 200k is 100k, not 90% of the declared window,
		// and it takes the built-in 20k reserve off that.
		expect(await handle(step("s1", { input: 79_999 }))).toBe(false);
		expect(await handle(step("s1", { input: 80_000 }))).toBe(true);
		expect(compacted).toEqual(["s1"]);
	});

	test("the model's share follows the model, not the credential serving it", async () => {
		const db = freshDb();
		// Set while one credential served it; the other credential must not
		// compact the same model at the global share instead.
		setLimit(db, "90%");
		setModelLimit(db, "deepseek-v4.1-flash", "50%");
		const { handle } = harness(db, {
			...TARGET,
			context: 200_000,
			providerID: "p2",
		});

		expect(await handle(step("s1", { input: 79_999 }))).toBe(false);
		expect(await handle(step("s1", { input: 80_000 }))).toBe(true);
	});

	test("an unknown window still compacts on the share", async () => {
		const db = freshDb();
		const { compacted, handle } = harness(db, {
			familyKey: "mystery",
			providerID: "p9",
		});

		expect(await handle(step("s1", { input: 200_000 }))).toBe(true);
		expect(compacted).toEqual(["s1"]);
	});
});

describe("one compaction per breach", () => {
	test("a second step past the threshold does not compact again", async () => {
		const db = freshDb();
		const { compacted, handle } = harness(db, TARGET);

		await handle(step("s1", { input: 250_000 }));
		await handle(step("s1", { input: 260_000 }));
		await handle(step("s1", { input: 300_000 }));
		expect(compacted).toEqual(["s1"]);
	});

	test("a conversation back inside its window re-arms the check", async () => {
		const db = freshDb();
		const { compacted, handle } = harness(db, TARGET);

		await handle(step("s1", { input: 250_000 }));
		// The compaction worked: the conversation is small again.
		await handle(step("s1", { input: 40_000 }));
		// Then it grows back past the threshold, which is a new breach.
		await handle(step("s1", { input: 250_000 }));

		expect(compacted).toEqual(["s1", "s1"]);
	});

	test("a compaction already running is not doubled", async () => {
		const db = freshDb();
		const { compacted, handle } = harness(db, TARGET);

		// A manual compaction, or one the user asked for from another window.
		await handle({
			data: { sessionID: "s1" },
			type: "session.compaction.started",
		});
		expect(await handle(step("s1", { input: 900_000 }))).toBe(false);
		expect(compacted).toEqual([]);

		await handle({
			data: { sessionID: "s1" },
			type: "session.compaction.ended",
		});
		expect(await handle(step("s1", { input: 900_000 }))).toBe(true);
		expect(compacted).toEqual(["s1"]);
	});

	test("a compaction that failed can be tried again", async () => {
		const db = freshDb();
		const { compacted, handle } = harness(db, TARGET);

		await handle(step("s1", { input: 250_000 }));
		await handle({
			data: { sessionID: "s1" },
			type: "session.compaction.failed",
		});
		await handle(step("s1", { input: 250_000 }));

		expect(compacted).toEqual(["s1", "s1"]);
	});

	test("a compaction the host refuses is reported and can be retried", async () => {
		const db = freshDb();
		const compacted: string[] = [];
		const logs: string[] = [];
		const controller = createCompactionController({
			compact: async (sessionID) => {
				compacted.push(sessionID);
				throw new Error("session is busy");
			},
			db,
			recordLog: (kind, text) => logs.push(`${kind}: ${text}`),
			resolve: () => [TARGET],
		});
		const handle = (event: CompactionEvent) => controller.handle(event);

		await handle(step("s1", { input: 250_000 }));
		expect(logs.some((line) => line.includes("session is busy"))).toBe(true);

		// The failure cleared the guard, so the next step tries again rather
		// than leaving the conversation with nothing protecting it.
		await handle(step("s1", { input: 250_000 }));
		expect(compacted).toEqual(["s1", "s1"]);
	});

	test("in rolling mode the watcher records the size and never compacts", async () => {
		const db = freshDb();
		setContextMode(db, "rolling");
		const { compacted, logs, handle } = harness(db, TARGET);

		expect(await handle(step("s1", { input: 250_000 }))).toBe(false);

		expect(compacted).toEqual([]);
		// Routing still sees the conversation's real size while the request
		// hook is the one that rolls it.
		expect(sessionTokens(db, "s1")).toBe(250_000);
		expect(logs).toEqual([]);
	});

	test("in trim mode the watcher records the size and never compacts", async () => {
		const db = freshDb();
		setContextMode(db, "trim");
		const { compacted, logs, handle } = harness(db, TARGET);

		expect(await handle(step("s1", { input: 250_000 }))).toBe(false);

		expect(compacted).toEqual([]);
		// Trim is handled on the way out like rolling; routing still sees the
		// conversation's real size.
		expect(sessionTokens(db, "s1")).toBe(250_000);
		expect(logs).toEqual([]);
	});

	test("switching back to compact lets the next breach compact again", async () => {
		for (const mode of ["rolling", "trim"] as const) {
			const db = freshDb();
			setContextMode(db, mode);
			const { compacted, handle } = harness(db, TARGET);

			await handle(step("s1", { input: 250_000 }));
			expect(compacted).toEqual([]);

			setContextMode(db, "compact");
			expect(await handle(step("s1", { input: 250_000 }))).toBe(true);
			expect(compacted).toEqual(["s1"]);
		}
	});
});

const CATALOG_PACKAGE = "@opencode/ai/providers/openai-compatible";
const FREE_PACKAGE = "@opencode/ai/providers/anthropic-compatible";

function catalogRoute(
	providerID: string,
	context: number | undefined,
	extra: Partial<FamilyRoute> = {},
): FamilyRoute {
	return {
		available: true,
		baseURL: `https://${providerID}.invalid/v1`,
		context,
		contextSource: context === undefined ? "unknown" : "published",
		modelID: "alpha-1",
		package: CATALOG_PACKAGE,
		providerID,
		...extra,
	};
}

function catalogFamily(
	routes: readonly FamilyRoute[],
	targets: readonly FamilyRoute[] = [],
): ModelFamily {
	return {
		key: "alpha-1",
		name: "Alpha One",
		package: CATALOG_PACKAGE,
		routes,
		targets,
	};
}

function windowsFromCatalog(db: Database, families: readonly ModelFamily[]) {
	const fn = (
		compactionStore as typeof compactionStore & {
			windowsFromCatalog?: (
				db: Database,
				families: readonly ModelFamily[],
			) => {
				freeWindows: Map<string, number | undefined>;
				windows: Map<string, number | undefined>;
			};
		}
	).windowsFromCatalog;
	expect(fn).toBeDefined();
	return fn
		? fn(db, families)
		: {
				freeWindows: new Map<string, number | undefined>(),
				windows: new Map<string, number | undefined>(),
			};
}

describe("targets from the live family", () => {
	test("uses live routes, free spellings and one target per provider/free pair", () => {
		const family = catalogFamily(
			[
				catalogRoute("p1", 327_680, {
					freeVariant: {
						baseURL: "https://p1.invalid/v1",
						context: 180_000,
						modelID: "alpha-1-free",
						package: FREE_PACKAGE,
					},
				}),
				catalogRoute("p2", 200_000, { free: true }),
				catalogRoute("p3", 999_999, { available: false }),
				// A duplicate paid route for p1 must not add a second target.
				catalogRoute("p1", 327_680),
			],
			// A stored chain is deliberately not consulted.
			[catalogRoute("stored", 1_048_576)],
		);

		const targets = targetsForFamily(family);

		expect(
			targets.map((target) => [
				target.providerID,
				target.free === true,
				target.context,
			]),
		).toEqual([
			["p1", false, 327_680],
			["p1", true, 180_000],
			["p2", true, 200_000],
		]);
		expect(targets.every((target) => target.familyKey === "alpha-1")).toBe(
			true,
		);
	});

	test("a family with no live routes returns nothing even with stored targets", () => {
		const family = catalogFamily([], [catalogRoute("stored", 1_048_576)]);
		expect(targetsForFamily(family)).toEqual([]);
	});

	test("unavailable live routes are not fallback targets", () => {
		const family = catalogFamily(
			[catalogRoute("p1", 327_680, { available: false })],
			[catalogRoute("stored", 1_048_576, { available: true })],
		);
		expect(targetsForFamily(family)).toEqual([]);
	});

	test("targetsForFamily keeps two models from the same provider", () => {
		const family = catalogFamily(
			[
				catalogRoute("p1", 327_680, {
					freeVariant: {
						baseURL: "https://p1.invalid/v1",
						context: 180_000,
						modelID: "alpha-1-free",
						package: FREE_PACKAGE,
					},
				}),
				catalogRoute("p1", 200_000, { modelID: "alpha-2" }),
				catalogRoute("p1", 327_680),
				catalogRoute("p2", 100_000, {
					available: false,
					modelID: "alpha-4",
				}),
			],
			[catalogRoute("stored", 1_048_576)],
		);

		const targets = targetsForFamily(family);

		expect(
			targets.map((target) => [
				target.providerID,
				target.modelID,
				target.free === true,
				target.context,
				target.package,
			]),
		).toEqual([
			["p1", "alpha-1", false, 327_680, CATALOG_PACKAGE],
			["p1", "alpha-1-free", true, 180_000, FREE_PACKAGE],
			["p1", "alpha-2", false, 200_000, CATALOG_PACKAGE],
		]);
	});

	test("free target window uses the free variant package", () => {
		const family = catalogFamily([
			catalogRoute("p1", 327_680, {
				freeVariant: {
					baseURL: "https://p1.invalid/v1",
					context: 180_000,
					modelID: "alpha-1-free",
					package: FREE_PACKAGE,
				},
			}),
		]);

		const free = targetsForFamily(family).find(
			(target) => target.modelID === "alpha-1-free",
		);
		expect(free?.package).toBe(FREE_PACKAGE);
		expect(free?.package).not.toBe(CATALOG_PACKAGE);
	});

	test("windowsFromCatalog keys free variants by free model id and skips unavailable targets", () => {
		const db = freshDb();
		const family: ModelFamily = {
			key: "alpha-1",
			name: "Alpha One",
			package: CATALOG_PACKAGE,
			routes: [],
			stored: true,
			targets: [
				catalogRoute("p1", 1_000_000, {
					freeVariant: {
						baseURL: "https://p1.invalid/v1",
						context: 180_000,
						modelID: "alpha-1-free",
						package: FREE_PACKAGE,
					},
					modelID: "alpha-1",
				}),
				catalogRoute("p1", 180_000, {
					free: true,
					modelID: "alpha-1-free",
				}),
				catalogRoute("p2", undefined, {
					available: false,
					modelID: "gone",
				}),
			],
		};

		const { freeWindows, windows } = windowsFromCatalog(db, [family]);

		expect(windows.get(sessionWindowKey("p1", "alpha-1", "alpha-1"))).toBe(
			1_000_000,
		);
		expect(
			freeWindows.get(sessionWindowKey("p1", "alpha-1", "alpha-1-free")),
		).toBe(180_000);
		expect(freeWindows.has(sessionWindowKey("p1", "alpha-1", "alpha-1"))).toBe(
			false,
		);
		expect(windows.has(sessionWindowKey("p2", "alpha-1", "gone"))).toBe(false);
		expect(freeWindows.has(sessionWindowKey("p2", "alpha-1", "gone"))).toBe(
			false,
		);

		const paid = withPublishedWindows(
			[
				{
					context: 500_000,
					familyKey: "alpha-1",
					modelID: "alpha-1",
					providerID: "p1",
				},
			],
			windows,
			freeWindows,
		);
		expect(paid[0]?.context).toBe(1_000_000);

		const free = withPublishedWindows(
			[
				{
					context: 500_000,
					familyKey: "alpha-1",
					free: true,
					modelID: "alpha-1-free",
					providerID: "p1",
				},
			],
			windows,
			freeWindows,
		);
		expect(free[0]?.context).toBe(180_000);

		const unavailable = withPublishedWindows(
			[
				{
					context: 200_000,
					familyKey: "alpha-1",
					modelID: "gone",
					providerID: "p2",
				},
			],
			windows,
			freeWindows,
		);
		expect(unavailable[0]?.context).toBe(200_000);

		const unknown = withPublishedWindows(
			[
				{
					context: 200_000,
					familyKey: "alpha-1",
					modelID: "mystery",
					providerID: "p1",
				},
			],
			new Map([[sessionWindowKey("p1", "alpha-1", "mystery"), undefined]]),
			freeWindows,
		);
		expect(unknown[0]?.context).toBe(0);
	});
});

describe("the window a conversation is measured against", () => {
	test("the provider's current silence replaces a recorded placeholder", () => {
		// The recorded 200k was the host's fallback, and SayGM publishes no
		// window at all. The live catalogue has the last word, so the row is
		// measured against the declared window instead.
		const [target] = withPublishedWindows(
			[TARGET],
			new Map([[sessionWindowKey("p1", TARGET.familyKey), undefined]]),
		);
		expect(target.context).toBe(0);
	});

	test("a published window replaces a different recorded one", () => {
		const [target] = withPublishedWindows(
			[{ ...TARGET, context: 200_000 }],
			new Map([[sessionWindowKey("p1", TARGET.familyKey), 1_048_000]]),
		);
		expect(target.context).toBe(1_048_000);
	});

	test("a provider that no longer offers the model keeps the last window", () => {
		// No entry means the row is not in any catalogue now; dropping the only
		// measurement would make the conversation look unmetered.
		const [target] = withPublishedWindows(
			[{ ...TARGET, context: 200_000 }],
			new Map(),
		);
		expect(target.context).toBe(200_000);
	});

	test("a row served by the free spelling is measured by the free window", () => {
		// The paid route publishes 1M while the free sibling holds 200k. A
		// free-only credential is sent to the sibling, so refreshing the recorded
		// window from the paid target would put the rolling cut at 250k on a
		// 200k model and trigger the host's compaction on the refused request.
		const key = sessionWindowKey("p1", TARGET.familyKey);
		const paid = withPublishedWindows(
			[{ ...TARGET, context: 200_000 }],
			new Map([[key, 1_000_000]]),
			new Map([[key, 200_000]]),
		);
		expect(paid[0]?.context).toBe(1_000_000);

		const free = withPublishedWindows(
			[{ ...TARGET, context: 200_000, free: true }],
			new Map([[key, 1_000_000]]),
			new Map([[key, 200_000]]),
		);
		expect(free[0]?.context).toBe(200_000);

		// Without a free spelling in the catalogue the ordinary published window
		// still stands, as it did before.
		const fallback = withPublishedWindows(
			[{ ...TARGET, context: 200_000, free: true }],
			new Map([[key, 1_000_000]]),
			new Map(),
		);
		expect(fallback[0]?.context).toBe(1_000_000);
	});

	test("withPublishedWindows keys windows per provider, family and model", () => {
		const m1: SessionTarget = {
			context: 200_000,
			familyKey: "alpha-1",
			modelID: "m1",
			providerID: "p1",
		};
		const m2: SessionTarget = {
			context: 1_000_000,
			familyKey: "alpha-1",
			modelID: "m2",
			providerID: "p1",
		};
		const windows = new Map<string, number | undefined>([
			[sessionWindowKey("p1", "alpha-1", "m1"), 300_000],
			[sessionWindowKey("p1", "alpha-1", "m2"), 500_000],
		]);

		const both = withPublishedWindows([m1, m2], windows);
		expect(both.map((target) => target.context)).toEqual([300_000, 500_000]);

		const missing = withPublishedWindows(
			[m1, m2],
			new Map([[sessionWindowKey("p1", "alpha-1", "m1"), 300_000]]),
		);
		expect(missing.map((target) => target.context)).toEqual([
			300_000, 1_000_000,
		]);

		const zeroed = withPublishedWindows(
			[m1],
			new Map([[sessionWindowKey("p1", "alpha-1", "m1"), undefined]]),
		);
		expect(zeroed[0]?.context).toBe(0);

		const freeWindows = new Map<string, number | undefined>([
			[sessionWindowKey("p1", "alpha-1", "m2-free"), 250_000],
		]);
		const freeTarget: SessionTarget = {
			...m2,
			context: 100_000,
			free: true,
			modelID: "m2-free",
		};
		const free = withPublishedWindows([freeTarget, m2], windows, freeWindows);
		expect(free.map((target) => target.context)).toEqual([250_000, 500_000]);

		const legacy = withPublishedWindows(
			[{ context: 200_000, familyKey: "alpha-1", providerID: "p1" }],
			new Map([[sessionWindowKey("p1", "alpha-1"), 400_000]]),
		);
		expect(legacy[0]?.context).toBe(400_000);
	});
});
