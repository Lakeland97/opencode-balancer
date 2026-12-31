import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";

import {
	accountKey,
	getAccount,
	saveAccount,
	setAccountEnabled,
	setAccountFreeOnly,
} from "../core/accounts";
import { saveChain } from "../core/chains";
import { isFreeModel } from "../core/models";
import { migrate } from "../core/schema";
import {
	type FamilyRoute,
	invalidateCatalog,
	loadCatalog,
	type ModelFamily,
} from "../server/connectors";
import { noteModelUnavailable } from "../server/model-availability";
import { invalidateRemoteModels } from "../server/remote-models";
import { markRateLimited } from "../server/request-state";
import { noteServed } from "../server/route-memory";
import * as routingStore from "../server/routing";
import {
	chooseFailoverRoute,
	chooseLargestTarget,
	chooseLastServed,
	chooseRoute,
	chooseRouteAtAnyCost,
	chooseRouteForRequest,
	chooseRouteIgnoringParks,
	hasAlternativeRoute,
	routeForAccount,
} from "../server/routing";
import { writeUsePin } from "../server/use-pin";

const PACKAGE = "@opencode/ai/providers/openai-compatible";

function freshDb() {
	const db = new Database(":memory:");
	migrate(db);
	saveAccount(db, "p1", "a", { key: "k1", type: "api" });
	saveAccount(db, "p2", "a", { key: "k2", type: "api" });
	return db;
}

function model(providerID: string, modelID: string, context: number) {
	return {
		enabled: true,
		limit: { context, output: 4096 },
		modelID,
		name: modelID,
		package: PACKAGE,
		providerID,
		settings: { baseURL: `https://${providerID}.invalid/v1` },
		type: "chat",
	};
}

function paid(providerID: string, modelID: string) {
	const record = model(providerID, modelID, 1_000_000);
	return { ...record, cost: [{ input: 0.5, output: 1 }] };
}

function free(providerID: string, modelID: string) {
	const record = model(providerID, modelID, 200_000);
	return { ...record, cost: [{ input: 0, output: 0 }] };
}

const ordinary = [
	model("p1", "deepseek-v4.1-flash", 1_000_000),
	model("p2", "deepseek-v4.1-flash", 200_000),
];

async function familyFor(db: Database, data: unknown[]) {
	invalidateCatalog();
	const catalog = await loadCatalog(
		{ model: { list: async () => ({ data }) } } as never,
		db,
	);
	const family = catalog.families.find(
		(entry) => entry.key === "deepseek-v4.1-flash",
	);
	if (!family) throw new Error("family missing");
	return family;
}

function store(
	db: Database,
	targets: { providerID: string; modelID: string }[],
) {
	saveChain(db, {
		familyKey: "deepseek-v4.1-flash",
		label: "DeepSeek V4.1 Flash",
		package: PACKAGE,
		targets: targets.map((target) => ({
			baseURL: `https://${target.providerID}.invalid/v1`,
			modelID: target.modelID,
			providerID: target.providerID,
		})),
	});
}

describe("chain routing", () => {
	test("the second target serves when the first provider is limited", async () => {
		const db = freshDb();
		const family = await familyFor(db, ordinary);
		markRateLimited(db, "p1", "a");

		expect(chooseRoute(db, family)?.providerID).toBe("p2");
	});

	test("a disabled credential is skipped in a stored chain", async () => {
		const db = freshDb();
		store(db, [
			{ modelID: "deepseek-v4.1-flash", providerID: "p1" },
			{ modelID: "deepseek-v4.1-flash", providerID: "p2" },
		]);
		const family = await familyFor(db, ordinary);
		setAccountEnabled(db, "p1", "a", false);

		expect(chooseRoute(db, family)?.providerID).toBe("p2");
	});

	test("a disabled credential is skipped in an automatic chain", async () => {
		const db = freshDb();
		const family = await familyFor(db, ordinary);
		setAccountEnabled(db, "p1", "a", false);

		expect(chooseRoute(db, family)?.providerID).toBe("p2");
	});

	test("a disabled credential comes back when re-enabled", async () => {
		const db = freshDb();
		const family = await familyFor(db, ordinary);
		setAccountEnabled(db, "p1", "a", false);
		setAccountEnabled(db, "p1", "a", true);

		expect(chooseRoute(db, family)?.providerID).toBe("p1");
	});

	test("the other credential of a provider answers when one is limited", async () => {
		// A provider's second credential is a second chance, not a provider the
		// router writes off along with the first.
		const db = freshDb();
		store(db, [
			{ modelID: "deepseek-v4.1-flash", providerID: "p1" },
			{ modelID: "deepseek-v4.1-flash", providerID: "p2" },
		]);
		saveAccount(db, "p1", "b", { key: "k3", type: "api" });
		const family = await familyFor(db, ordinary);
		markRateLimited(db, "p1", "a");

		const route = chooseRoute(db, family);
		expect(route?.providerID).toBe("p1");
		expect(route?.account.alias).toBe("b");
		// Which is exactly what the session is asked before handing it the
		// failure: parking p1/a leaves p1/b to try.
		expect(hasAlternativeRoute(db, family, accountKey("p1", "a"))).toBe(true);
	});

	test("the order the panel shows is the order routing walks", async () => {
		const db = freshDb();
		// The order is p1/a, p2/a, p1/b: p1's second credential sits below p2/a,
		// because that is where the panel puts it and the list is the order.
		saveAccount(db, "p1", "b", { key: "k3", type: "api" });
		const family = await familyFor(db, ordinary);

		markRateLimited(db, "p1", "a");
		expect(chooseRoute(db, family)?.providerID).toBe("p2");
		markRateLimited(db, "p2", "a");
		const next = chooseRoute(db, family);
		expect(next?.providerID).toBe("p1");
		expect(next?.account.alias).toBe("b");
	});

	test("a stored chain keeps the provider order it was written with", async () => {
		const db = freshDb();
		// Same credentials, but the row was handed an explicit order, so p1's
		// other credential is tried before p2 is, as the chain says.
		store(db, [
			{ modelID: "deepseek-v4.1-flash", providerID: "p1" },
			{ modelID: "deepseek-v4.1-flash", providerID: "p2" },
		]);
		saveAccount(db, "p1", "b", { key: "k3", type: "api" });
		const family = await familyFor(db, ordinary);
		markRateLimited(db, "p1", "a");

		expect(chooseRoute(db, family)?.account.alias).toBe("b");
	});

	test("an unavailable target does not break the row", async () => {
		const db = freshDb();
		store(db, [
			{ modelID: "withdrawn", providerID: "p1" },
			{ modelID: "deepseek-v4.1-flash", providerID: "p2" },
		]);
		const family = await familyFor(db, ordinary);

		expect(chooseRoute(db, family)?.providerID).toBe("p2");
	});

	test("excluded credentials are not retried", async () => {
		const db = freshDb();
		store(db, [
			{ modelID: "deepseek-v4.1-flash", providerID: "p1" },
			{ modelID: "deepseek-v4.1-flash", providerID: "p2" },
		]);
		const family = await familyFor(db, ordinary);

		expect(
			chooseRoute(db, family, new Set([accountKey("p1", "a")]))?.providerID,
		).toBe("p2");
	});

	test("a conversation is never held back for being large", async () => {
		const db = freshDb();
		const family = await familyFor(db, [
			model("p1", "deepseek-v4.1-flash", 200_000),
			model("p2", "deepseek-v4.1-flash", 1_000_000),
		]);

		// Which connector is too small for the conversation is no longer a
		// routing question: the balancer compacts the conversation itself, so
		// the row keeps to the first healthy target and reports its window for
		// the compaction threshold to be clamped by.
		expect(chooseRoute(db, family)?.providerID).toBe("p1");
		expect(chooseRoute(db, family)?.context).toBe(200_000);
	});

	test("a conversation that fills a target's window is not handed to it", async () => {
		const db = freshDb();
		const family = await familyFor(db, [
			model("p1", "deepseek-v4.1-flash", 200_000),
			model("p2", "deepseek-v4.1-flash", 1_000_000),
		]);

		// 250k already fills p1's window. The provider would reject the request
		// outright, so it must not be a failover target for this prompt.
		expect(chooseRoute(db, family, new Set(), 250_000)?.providerID).toBe("p2");

		// A prompt that fits still prefers the first target.
		expect(chooseRoute(db, family, new Set(), 150_000)?.providerID).toBe("p1");
	});
});

describe("free-only credentials", () => {
	test("free variants are recognised by id or zero cost", () => {
		// No pricing data means unknown, which must not be read as free.
		expect(isFreeModel({ cost: [], modelID: "openai/gpt-5" })).toBe(false);
		expect(isFreeModel({ modelID: "openai/gpt-5" })).toBe(false);
		expect(
			isFreeModel({
				cost: [{ input: 0, output: 0 }],
				modelID: "deepseek-v4.1",
			}),
		).toBe(true);
		expect(
			isFreeModel({
				cost: [{ input: 0.5, output: 1 }],
				modelID: "deepseek-v4.1-flash",
			}),
		).toBe(false);
		expect(
			isFreeModel({
				cost: [{ input: 0.5, output: 1 }],
				modelID: "opencode/deepseek-v4.1-flash-free",
			}),
		).toBe(true);
		expect(
			isFreeModel({ cost: [{ input: 0.5, output: 1 }], modelID: "ling:free" }),
		).toBe(true);
	});

	test("a free-only credential is skipped for a paid target", async () => {
		const db = freshDb();
		const family = await familyFor(db, [
			paid("p1", "deepseek-v4.1-flash"),
			paid("p2", "deepseek-v4.1-flash"),
		]);
		setAccountFreeOnly(db, "p1", "a", true);

		expect(chooseRoute(db, family)?.providerID).toBe("p2");
	});

	test("a free-only credential serves its own free spelling instead", async () => {
		const db = freshDb();
		const family = await familyFor(db, [
			paid("p1", "deepseek-v4.1-flash"),
			free("p1", "deepseek-v4.1-flash-free"),
			paid("p2", "deepseek-v4.1-flash"),
		]);
		setAccountFreeOnly(db, "p1", "a", true);

		expect(chooseRoute(db, family)?.modelID).toBe("deepseek-v4.1-flash-free");
		expect(chooseRoute(db, family)?.providerID).toBe("p1");
	});

	test("free-only belongs to the credential, not the provider", async () => {
		const db = freshDb();
		const family = await familyFor(db, [
			paid("p1", "deepseek-v4.1-flash"),
			free("p1", "deepseek-v4.1-flash-free"),
			paid("p2", "deepseek-v4.1-flash"),
		]);
		saveAccount(db, "p1", "b", { key: "k3", type: "api" });
		// Only the first credential is told to spend nothing.
		setAccountFreeOnly(db, "p1", "a", true);

		expect(chooseRoute(db, family)?.account.alias).toBe("a");
		expect(chooseRoute(db, family)?.modelID).toBe("deepseek-v4.1-flash-free");

		// With that credential parked, the next row in the order serves: the
		// panel's list is the routing order, and p2/a sits above p1/b.
		markRateLimited(db, "p1", "a");
		expect(chooseRoute(db, family)?.providerID).toBe("p2");

		// Its neighbour is still a chance rather than written off with the
		// provider. It is a paid credential, and the row's own free sibling of
		// the same candidate group ranks before the paid route there.
		markRateLimited(db, "p2", "a");
		const next = chooseRoute(db, family);
		expect(next?.providerID).toBe("p1");
		expect(next?.account.alias).toBe("b");
		expect(next?.modelID).toBe("deepseek-v4.1-flash-free");
	});
});

describe("the target that last answered", () => {
	test("it answers a row nothing else can route", async () => {
		const db = freshDb();
		const family = await familyFor(db, ordinary);
		noteServed(db, family.key, {
			alias: "a",
			modelID: "deepseek-v4.1-flash",
			providerID: "p2",
		});

		// Everything about the row is a prediction; this is the one fact in it.
		const route = chooseLastServed(db, family);
		expect(route?.providerID).toBe("p2");
		expect(route?.account.alias).toBe("a");
	});

	test("a row that has never answered has nothing to fall back to", async () => {
		const db = freshDb();
		const family = await familyFor(db, ordinary);

		expect(chooseLastServed(db, family)).toBeUndefined();
	});

	test("the credential that answered is preferred over another on the same provider", async () => {
		const db = freshDb();
		saveAccount(db, "p2", "b", { key: "k3", type: "api" });
		const family = await familyFor(db, ordinary);
		noteServed(db, family.key, {
			alias: "b",
			modelID: "deepseek-v4.1-flash",
			providerID: "p2",
		});

		expect(chooseLastServed(db, family)?.account.alias).toBe("b");
	});

	test("a spent credential falls through to the provider's other key", async () => {
		const db = freshDb();
		saveAccount(db, "p2", "b", { key: "k3", type: "api" });
		const family = await familyFor(db, ordinary);
		noteServed(db, family.key, {
			alias: "b",
			modelID: "deepseek-v4.1-flash",
			providerID: "p2",
		});

		// The walk already tried `b`; the same model on the same provider with a
		// different key is still an attempt worth making.
		expect(chooseLastServed(db, family, new Set(["p2/b"]))?.account.alias).toBe(
			"a",
		);
	});

	test("a target already tried in this walk is not offered again", async () => {
		const db = freshDb();
		const family = await familyFor(db, ordinary);
		noteServed(db, family.key, {
			alias: "a",
			modelID: "deepseek-v4.1-flash",
			providerID: "p2",
		});

		expect(chooseLastServed(db, family, new Set(["p2/a"]))).toBeUndefined();
	});

	test("a disabled provider is not a fallback", async () => {
		const db = freshDb();
		const family = await familyFor(db, ordinary);
		noteServed(db, family.key, {
			alias: "a",
			modelID: "deepseek-v4.1-flash",
			providerID: "p2",
		});
		setAccountEnabled(db, "p2", "a", false);

		expect(chooseLastServed(db, family)).toBeUndefined();
	});

	test("a row with nothing enabled and nothing served sends nowhere", async () => {
		const db = freshDb();
		const family = await familyFor(db, ordinary);
		setAccountEnabled(db, "p1", "a", false);
		setAccountEnabled(db, "p2", "a", false);

		// The last resort still needs a key: sending a request with no credential
		// would fail as an authentication error nobody can act on.
		expect(chooseRouteAtAnyCost(db, family)).toBeUndefined();
	});
});

describe("a conversation larger than a healthy target", () => {
	test("the healthy small window is cut to fit before a parked large one", async () => {
		const db = freshDb();
		const family = await familyFor(db, ordinary);
		// p1 holds 1M and p2 holds 200k. The conversation is past 200k, so the
		// only healthy target cannot take it as written — but cutting the oldest
		// turns fits it, and that beats handing it to a parked 1M target.
		markRateLimited(db, "p1", "a");

		const route = chooseFailoverRoute(db, family, undefined, 250_000);

		expect(route?.providerID).toBe("p2");
	});

	test("a target that can hold the conversation is preferred without a cut", async () => {
		const db = freshDb();
		const family = await familyFor(db, ordinary);

		const route = chooseFailoverRoute(db, family, undefined, 250_000);

		expect(route?.providerID).toBe("p1");
	});

	test("the widest healthy window is chosen, because it loses the least", async () => {
		const db = freshDb();
		saveAccount(db, "p3", "a", { key: "k3", type: "api" });
		const family = await familyFor(db, [
			model("p1", "deepseek-v4.1-flash", 400_000),
			model("p2", "deepseek-v4.1-flash", 300_000),
			model("p3", "deepseek-v4.1-flash", 200_000),
		]);
		markRateLimited(db, "p1", "a");

		const route = chooseFailoverRoute(db, family, undefined, 500_000);

		expect(route?.providerID).toBe("p2");
	});

	test("with no healthy window left the largest target still answers", async () => {
		const db = freshDb();
		const family = await familyFor(db, ordinary);
		markRateLimited(db, "p1", "a");
		markRateLimited(db, "p2", "a");

		const route = chooseFailoverRoute(db, family, undefined, 250_000);

		expect(route?.providerID).toBe("p1");
	});
});

type PinRoute = {
	providerID: string;
	modelID: string;
	freeVariant?: { modelID: string };
};

function targetKey(providerID: string, modelID: string, alias: string): string {
	const fn = (
		routingStore as typeof routingStore & {
			targetTriedKey?: (
				providerID: string,
				modelID: string | undefined,
				alias: string,
			) => string;
		}
	).targetTriedKey;
	expect(fn).toBeDefined();
	return fn ? fn(providerID, modelID, alias) : "";
}

function pinnedTargets<T extends PinRoute>(
	targets: readonly T[],
	remembered: { providerID: string; modelID?: string },
): readonly T[] {
	const fn = (
		routingStore as typeof routingStore & {
			pinnedTargetsFor?: (
				targets: readonly T[],
				remembered: { providerID: string; modelID?: string },
			) => readonly T[];
		}
	).pinnedTargetsFor;
	expect(fn).toBeDefined();
	return fn ? fn(targets, remembered) : [];
}

async function storedFamily(
	db: Database,
	data: unknown[],
	key: string,
	targets: { providerID: string; modelID: string }[],
) {
	saveChain(db, {
		familyKey: key,
		label: key,
		package: PACKAGE,
		targets: targets.map((target) => ({
			baseURL: `https://${target.providerID}.invalid/v1`,
			modelID: target.modelID,
			providerID: target.providerID,
		})),
	});
	invalidateCatalog();
	invalidateRemoteModels();
	const catalog = await loadCatalog(
		{ model: { list: async () => ({ data }) } } as never,
		db,
	);
	const family = catalog.families.find((entry) => entry.key === key);
	if (!family) throw new Error("family missing");
	return family;
}

const repeated = [
	model("p1", "alpha-1", 200_000),
	model("p1", "alpha-2", 1_000_000),
	model("p2", "alpha-1", 200_000),
];

describe("repeated provider targets", () => {
	test("repeated provider targets route in chain order using their own model ids", async () => {
		const db = freshDb();
		const family = await storedFamily(db, repeated, "alpha-1", [
			{ modelID: "alpha-1", providerID: "p1" },
			{ modelID: "alpha-2", providerID: "p1" },
		]);

		const first = chooseRoute(db, family);
		expect(first?.providerID).toBe("p1");
		expect(first?.modelID).toBe("alpha-1");

		noteModelUnavailable(db, "p1", "alpha-1");
		const second = chooseRoute(db, family);
		expect(second?.providerID).toBe("p1");
		expect(second?.modelID).toBe("alpha-2");
		expect(second?.account.alias).toBe("a");

		const wide = freshDb();
		const wideFamily = await storedFamily(wide, repeated, "alpha-1", [
			{ modelID: "alpha-1", providerID: "p1" },
			{ modelID: "alpha-2", providerID: "p1" },
		]);
		const fit = chooseRoute(wide, wideFamily, undefined, 250_000);
		expect(fit?.providerID).toBe("p1");
		expect(fit?.modelID).toBe("alpha-2");
	});

	test("target-keyed exclusion keeps the same provider's next model while legacy account exclusion still excludes it", async () => {
		const db = freshDb();
		const family = await storedFamily(db, repeated, "alpha-1", [
			{ modelID: "alpha-1", providerID: "p1" },
			{ modelID: "alpha-2", providerID: "p1" },
			{ modelID: "alpha-1", providerID: "p2" },
		]);
		const tried = targetKey("p1", "alpha-1", "a");

		expect(hasAlternativeRoute(db, family, tried)).toBe(true);
		const next = chooseRoute(db, family, new Set([tried]));
		expect(next?.providerID).toBe("p1");
		expect(next?.modelID).toBe("alpha-2");

		const legacy = chooseRoute(db, family, new Set([accountKey("p1", "a")]));
		expect(legacy?.providerID).toBe("p2");
		expect(legacy?.modelID).toBe("alpha-1");

		const failover = chooseFailoverRoute(
			db,
			family,
			new Set([tried]),
			undefined,
			{ wrap: false },
		);
		expect(failover?.providerID).toBe("p1");
		expect(failover?.modelID).toBe("alpha-2");
	});

	test("chooseLastServed prefers the exact model on a repeated provider", async () => {
		const db = freshDb();
		const family = await storedFamily(db, repeated, "alpha-1", [
			{ modelID: "alpha-1", providerID: "p1" },
			{ modelID: "alpha-2", providerID: "p1" },
		]);
		noteServed(db, "alpha-1", {
			alias: "a",
			modelID: "alpha-2",
			providerID: "p1",
		});

		const last = chooseLastServed(db, family);
		expect(last?.providerID).toBe("p1");
		expect(last?.modelID).toBe("alpha-2");

		expect(
			chooseLastServed(db, family, new Set([targetKey("p1", "alpha-2", "a")])),
		).toBeUndefined();
	});

	test("chooseLastServed and the sticky pin match a remembered free spelling to its paid route's free variant", async () => {
		const db = freshDb();
		const freeSibling = {
			...model("p1", "alpha-1-free", 180_000),
			cost: [{ input: 0, output: 0 }],
		};
		const family = await storedFamily(
			db,
			[paid("p1", "alpha-1"), freeSibling],
			"alpha-1",
			[{ modelID: "alpha-1", providerID: "p1" }],
		);
		expect(family.targets[0]?.freeVariant?.modelID).toBe("alpha-1-free");
		noteServed(db, "alpha-1", {
			alias: "a",
			modelID: "alpha-1-free",
			providerID: "p1",
		});

		const last = chooseLastServed(db, family);
		expect(last?.providerID).toBe("p1");
		expect(last?.modelID).toBe("alpha-1");
		expect(last?.freeVariant?.modelID).toBe("alpha-1-free");

		expect(
			chooseLastServed(
				db,
				family,
				new Set([targetKey("p1", "alpha-1-free", "a")]),
			),
		).toBeUndefined();

		const pinned = pinnedTargets(family.targets, {
			modelID: "alpha-1-free",
			providerID: "p1",
		});
		expect(pinned).toHaveLength(1);
		expect(pinned[0]?.freeVariant?.modelID).toBe("alpha-1-free");
	});
});

async function rowFor(db: Database, data: unknown[], key: string) {
	invalidateCatalog();
	const catalog = await loadCatalog(
		{ model: { list: async () => ({ data }) } } as never,
		db,
	);
	const family = catalog.families.find((entry) => entry.key === key);
	if (!family) throw new Error(`family missing: ${key}`);
	return family;
}

function manualRoute(
	providerID: string,
	modelID: string,
	extra: Partial<FamilyRoute> = {},
): FamilyRoute {
	return {
		available: true,
		baseURL: `https://${providerID}.invalid/v1`,
		context: 1_000_000,
		contextSource: "declared",
		free: false,
		modelID,
		name: modelID,
		package: PACKAGE,
		providerID,
		...extra,
	};
}

function manualFamily(
	routes: FamilyRoute[],
	options: { stored?: boolean } = {},
): ModelFamily {
	return {
		exactRoutes: routes,
		key: "manual-row",
		name: "Manual Row",
		package: PACKAGE,
		routes,
		stored: options.stored,
		targets: routes,
	};
}

const D1214 = "deepseek-v4.1-flash-1214";
const D1214_FREE = "deepseek-v4.1-flash-1214-free";
const D_BASE = "deepseek-v4.1-flash";

describe("free sibling packages", () => {
	test("free-only route carries the free sibling package", () => {
		const db = freshDb();
		setAccountFreeOnly(db, "p1", "a", true);
		const paidPackage = "@opencode/ai/providers/openai-compatible";
		const freePackage = "@opencode/ai/providers/anthropic-compatible";
		const family = manualFamily([
			manualRoute("p1", "alpha-1", {
				freeVariant: {
					baseURL: "https://p1.invalid/v1",
					context: 180_000,
					modelID: "alpha-1-free",
					package: freePackage,
				},
				package: paidPackage,
			}),
		]);

		const chosen = chooseRoute(db, family);
		expect(chosen?.modelID).toBe("alpha-1-free");
		expect(chosen?.free).toBe(true);
		expect(chosen?.package).toBe(freePackage);
		expect(chosen?.package).not.toBe(paidPackage);
	});
});

describe("automatic variant routing", () => {
	test("provider priority is authoritative over candidate class and ties use provider order", async () => {
		const db = freshDb();
		const family = await rowFor(
			db,
			[paid("p1", D_BASE), paid("p2", D1214)],
			D1214,
		);
		expect(
			family.targets.map((target) => [
				target.providerID,
				target.modelID,
				target.candidateClass,
			]),
		).toEqual([
			["p1", D_BASE, 9],
			["p2", D1214, 0],
		]);
		const route = chooseRoute(db, family);
		expect(route?.providerID).toBe("p1");
		expect(route?.modelID).toBe(D_BASE);

		const reversed = new Database(":memory:");
		migrate(reversed);
		saveAccount(reversed, "p2", "a", { key: "k2", type: "api" });
		saveAccount(reversed, "p1", "a", { key: "k1", type: "api" });
		const reversedFamily = await rowFor(
			reversed,
			[paid("p1", D_BASE), paid("p2", D1214)],
			D1214,
		);
		expect(
			reversedFamily.targets.map((target) => [
				target.providerID,
				target.candidateClass,
			]),
		).toEqual([
			["p2", 0],
			["p1", 9],
		]);
		expect(chooseRoute(reversed, reversedFamily)?.providerID).toBe("p2");
		expect(chooseRoute(reversed, reversedFamily)?.modelID).toBe(D1214);

		const sameClassDb = freshDb();
		const sameClass = await rowFor(
			sameClassDb,
			[paid("p1", D1214), paid("p2", D1214)],
			D1214,
		);
		expect(chooseRoute(sameClassDb, sameClass)?.providerID).toBe("p1");
		const reversedSame = await rowFor(
			reversed,
			[paid("p1", D1214), paid("p2", D1214)],
			D1214,
		);
		expect(chooseRoute(reversed, reversedSame)?.providerID).toBe("p2");
	});

	test("screenshot provider priority walks every provider once with its closest candidate", async () => {
		const db = new Database(":memory:");
		migrate(db);
		const providerOrder = [
			"opencode",
			"tokenrouter",
			"opencode-go",
			"commandcode",
			"deepinfra",
			"saygm",
			"cline-pass",
			"open-design",
		];
		for (const providerID of providerOrder) {
			saveAccount(db, providerID, "a", {
				key: `k-${providerID}`,
				type: "api",
			});
		}
		const family = await rowFor(
			db,
			[
				paid("opencode", D1214),
				paid("tokenrouter", D1214),
				paid("opencode-go", D1214),
				{
					...paid("commandcode", D_BASE),
					name: "DeepSeek V4.1 Flash (latest)",
				},
				{
					...paid("commandcode", "deepseek-v4.1-flash-fast"),
					name: "DeepSeek V4.1 Flash Fast (latest)",
				},
				paid("deepinfra", D1214),
				paid("saygm", D1214),
				paid("cline-pass", D1214),
				paid("open-design", D_BASE),
			],
			D1214,
		);
		expect(
			family.targets.map((target) => [
				target.providerID,
				target.modelID,
				target.candidateClass,
			]),
		).toEqual([
			["opencode", D1214, 0],
			["tokenrouter", D1214, 0],
			["opencode-go", D1214, 0],
			["commandcode", D_BASE, 0],
			["deepinfra", D1214, 0],
			["saygm", D1214, 0],
			["cline-pass", D1214, 0],
			["open-design", D_BASE, 9],
		]);
		expect(
			family.targets.filter((target) => target.providerID === "commandcode"),
		).toHaveLength(1);
		expect(
			family.targets.find((target) => target.providerID === "commandcode")
				?.modelID,
		).toBe(D_BASE);
		expect(
			new Set(family.targets.map((target) => target.providerID)).size,
		).toBe(providerOrder.length);

		const exclude = new Set<string>();
		const walked: string[] = [];
		for (;;) {
			const chosen = chooseRoute(db, family, exclude);
			if (!chosen) break;
			walked.push(chosen.providerID);
			exclude.add(
				targetKey(chosen.providerID, chosen.modelID, chosen.account.alias),
			);
		}
		expect(walked).toEqual(providerOrder);
		expect(
			chooseRoute(
				db,
				family,
				new Set([
					targetKey("opencode", D1214, "a"),
					targetKey("tokenrouter", D1214, "a"),
					targetKey("opencode-go", D1214, "a"),
					targetKey("commandcode", D_BASE, "a"),
				]),
			)?.providerID,
		).toBe("deepinfra");
	});

	test("a provider with exact 1214 has no same-provider automatic stand-in", async () => {
		const db = freshDb();
		const family = await rowFor(
			db,
			[
				paid("p1", D1214),
				paid("p1", D_BASE),
				paid("p1", "deepseek-v4.1-flash-1214-tee"),
				paid("p2", D1214),
			],
			D1214,
		);
		expect(
			family.targets.map(
				(target) =>
					`${target.providerID}:${target.modelID}:${target.candidateClass}`,
			),
		).toEqual([
			"p1:deepseek-v4.1-flash-1214:0",
			"p2:deepseek-v4.1-flash-1214:0",
		]);
		expect(chooseRoute(db, family)?.providerID).toBe("p1");
		expect(chooseRoute(db, family)?.modelID).toBe(D1214);

		const moved = chooseRoute(
			db,
			family,
			new Set([targetKey("p1", D1214, "a")]),
		);
		expect(moved?.providerID).toBe("p2");
		expect(moved?.modelID).toBe(D1214);
		expect(
			chooseRoute(
				db,
				family,
				new Set([targetKey("p1", D1214, "a"), targetKey("p2", D1214, "a")]),
			),
		).toBeUndefined();

		const soloDb = freshDb();
		const solo = await rowFor(
			soloDb,
			[
				paid("p1", D1214),
				paid("p1", D_BASE),
				paid("p1", "deepseek-v4.1-flash-1214-tee"),
			],
			D1214,
		);
		expect(
			solo.targets.map((target) => `${target.providerID}:${target.modelID}`),
		).toEqual(["p1:deepseek-v4.1-flash-1214"]);
		expect(
			chooseRoute(soloDb, solo, new Set([targetKey("p1", D1214, "a")])),
		).toBeUndefined();
	});

	test("semantic versions are never automatic fallbacks in routing", async () => {
		const db = freshDb();
		saveAccount(db, "p3", "a", { key: "k3", type: "api" });
		const family = await rowFor(
			db,
			[paid("p1", "glm"), paid("p2", "glm-5.3"), paid("p3", "glm-5.2")],
			"glm-5.3",
		);
		expect(
			family.targets.map((target) => [
				target.providerID,
				target.modelID,
				target.candidateClass,
			]),
		).toEqual([["p2", "glm-5.3", 0]]);
		expect(chooseRoute(db, family)?.providerID).toBe("p2");
		expect(chooseRoute(db, family)?.modelID).toBe("glm-5.3");
		expect(
			chooseRoute(db, family, new Set([targetKey("p2", "glm-5.3", "a")])),
		).toBeUndefined();

		const sameSemanticDb = freshDb();
		saveAccount(sameSemanticDb, "p3", "a", { key: "k3", type: "api" });
		saveAccount(sameSemanticDb, "p4", "a", { key: "k4", type: "api" });
		const sameSemantic = await rowFor(
			sameSemanticDb,
			[
				paid("p1", "glm"),
				paid("p2", "glm-5.3"),
				paid("p3", "glm-5.2"),
				paid("p4", "glm-5.3-fast"),
			],
			"glm-5.3",
		);
		expect(
			sameSemantic.targets.map((target) => [
				target.providerID,
				target.modelID,
				target.candidateClass,
			]),
		).toEqual([
			["p2", "glm-5.3", 0],
			["p4", "glm-5.3-fast", 3],
		]);
		const next = chooseRoute(
			sameSemanticDb,
			sameSemantic,
			new Set([targetKey("p2", "glm-5.3", "a")]),
		);
		expect(next?.providerID).toBe("p4");
		expect(next?.modelID).toBe("glm-5.3-fast");
		expect(next?.modelID).not.toBe("glm-5.2");
		expect(next?.modelID).not.toBe("glm");
	});

	test("provider priority orders TEE-only and base-only stand-ins with every provider reached once", async () => {
		const db = freshDb();
		saveAccount(db, "p3", "a", { key: "k3", type: "api" });
		const tee = "deepseek-v4.1-flash-1214-tee";
		const family = await rowFor(
			db,
			[paid("p1", D_BASE), paid("p2", tee), paid("p3", D1214)],
			D1214,
		);
		expect(
			family.targets.map((target) => [
				target.providerID,
				target.modelID,
				target.candidateClass,
			]),
		).toEqual([
			["p1", D_BASE, 9],
			["p2", tee, 1],
			["p3", D1214, 0],
		]);
		expect(
			new Set(family.targets.map((target) => target.providerID)).size,
		).toBe(family.targets.length);
		expect(chooseRoute(db, family)?.providerID).toBe("p1");
		expect(
			chooseRoute(db, family, new Set([targetKey("p1", D_BASE, "a")]))
				?.providerID,
		).toBe("p2");
		expect(
			chooseRoute(
				db,
				family,
				new Set([targetKey("p1", D_BASE, "a"), targetKey("p2", tee, "a")]),
			)?.providerID,
		).toBe("p3");
		expect(
			chooseRoute(
				db,
				family,
				new Set([
					targetKey("p1", D_BASE, "a"),
					targetKey("p2", tee, "a"),
					targetKey("p3", D1214, "a"),
				]),
			),
		).toBeUndefined();
	});

	test("version ceiling and versionless placement hold", async () => {
		const db = freshDb();
		const ceiling = await rowFor(
			db,
			[paid("p1", D1214), paid("p2", "deepseek-v4.1-flash-1017")],
			"deepseek-v4.1-flash-1017",
		);
		expect(ceiling.targets.some((route) => route.modelID === D1214)).toBe(
			false,
		);
		expect(chooseRoute(db, ceiling)?.modelID).toBe("deepseek-v4.1-flash-1017");

		const fastDb = freshDb();
		saveAccount(fastDb, "p3", "a", { key: "k3", type: "api" });
		const fast = await rowFor(
			fastDb,
			[
				paid("p1", D_BASE),
				paid("p1", "deepseek-v4.1-flash-fast"),
				paid("p2", "deepseek-v4.1-flash-1214-fast"),
				paid("p3", D_BASE),
			],
			"deepseek-v4.1-flash-1214-fast",
		);
		expect(
			fast.targets.map((target) => [
				target.providerID,
				target.modelID,
				target.candidateClass,
			]),
		).toEqual([
			["p1", "deepseek-v4.1-flash-fast", 3],
			["p2", "deepseek-v4.1-flash-1214-fast", 0],
			["p3", D_BASE, 9],
		]);
		const chosen = chooseRoute(fastDb, fast);
		expect(chosen?.providerID).toBe("p1");
		expect(chosen?.modelID).toBe("deepseek-v4.1-flash-fast");
		expect(
			chooseRoute(
				fastDb,
				fast,
				new Set([targetKey("p1", "deepseek-v4.1-flash-fast", "a")]),
			)?.modelID,
		).toBe("deepseek-v4.1-flash-1214-fast");
		expect(
			chooseRoute(
				fastDb,
				fast,
				new Set([
					targetKey("p1", "deepseek-v4.1-flash-fast", "a"),
					targetKey("p2", "deepseek-v4.1-flash-1214-fast", "a"),
				]),
			)?.providerID,
		).toBe("p3");

		const variantDb = freshDb();
		saveAccount(variantDb, "p3", "a", { key: "k3", type: "api" });
		const variant = await rowFor(
			variantDb,
			[
				paid("p1", D_BASE),
				paid("p2", "deepseek-v4.1-flash-fast"),
				paid("p3", "deepseek-v4.1-flash-1214-tee"),
			],
			"deepseek-v4.1-flash-fast",
		);
		expect(
			variant.targets.map((target) => [
				target.providerID,
				target.modelID,
				target.candidateClass,
			]),
		).toEqual([
			["p1", D_BASE, 9],
			["p2", "deepseek-v4.1-flash-fast", 0],
			["p3", "deepseek-v4.1-flash-1214-tee", 2],
		]);
		expect(chooseRoute(variantDb, variant)?.modelID).toBe(D_BASE);
		expect(chooseRoute(variantDb, variant)?.providerID).toBe("p1");
		const next = chooseRoute(
			variantDb,
			variant,
			new Set([targetKey("p1", D_BASE, "a")]),
		);
		expect(next?.modelID).toBe("deepseek-v4.1-flash-fast");
		expect(next?.providerID).toBe("p2");
		const last = chooseRoute(
			variantDb,
			variant,
			new Set([
				targetKey("p1", D_BASE, "a"),
				targetKey("p2", "deepseek-v4.1-flash-fast", "a"),
			]),
		);
		expect(last?.modelID).toBe("deepseek-v4.1-flash-1214-tee");
		expect(last?.providerID).toBe("p3");
	});

	test("free-only credentials are hard-gated and unknown-free is skipped everywhere", async () => {
		const db = freshDb();
		const family = await rowFor(
			db,
			[paid("p1", D1214), paid("p2", D1214)],
			D1214,
		);
		setAccountFreeOnly(db, "p1", "a", true);
		const chosen = chooseRoute(db, family);
		expect(chosen?.providerID).toBe("p2");
		expect(chosen?.modelID).toBe(D1214);

		const unknownDb = freshDb();
		setAccountFreeOnly(unknownDb, "p1", "a", true);
		const account = getAccount(unknownDb, "p1", "a");
		expect(account).toBeDefined();
		const route = manualRoute("p1", "mystery", { free: undefined });
		const automatic = manualFamily([route]);
		expect(chooseRoute(unknownDb, automatic)).toBeUndefined();
		expect(routeForAccount(unknownDb, automatic, account!)).toBeUndefined();
		expect(chooseRouteAtAnyCost(unknownDb, automatic)).toBeUndefined();
		expect(chooseRouteIgnoringParks(unknownDb, automatic)).toBeUndefined();
		expect(chooseLargestTarget(unknownDb, automatic)).toBeUndefined();
		noteServed(unknownDb, automatic.key, {
			alias: "a",
			modelID: "mystery",
			providerID: "p1",
		});
		expect(chooseLastServed(unknownDb, automatic)).toBeUndefined();

		const stored = manualFamily([route], { stored: true });
		expect(chooseRoute(unknownDb, stored)).toBeUndefined();
		expect(routeForAccount(unknownDb, stored, account!)).toBeUndefined();
		expect(chooseRouteAtAnyCost(unknownDb, stored)).toBeUndefined();
		expect(chooseLastServed(unknownDb, stored)).toBeUndefined();

		const withFree = manualRoute("p1", "mystery", {
			free: undefined,
			freeVariant: {
				baseURL: "https://p1.invalid/v1",
				context: 180_000,
				modelID: "mystery-free",
				package: "@opencode/ai/providers/anthropic-compatible",
			},
		});
		for (const familyMode of [
			manualFamily([withFree]),
			manualFamily([withFree], { stored: true }),
		]) {
			expect(chooseRoute(unknownDb, familyMode)?.modelID).toBe("mystery-free");
			expect(routeForAccount(unknownDb, familyMode, account!)?.modelID).toBe(
				"mystery-free",
			);
			expect(chooseRouteAtAnyCost(unknownDb, familyMode)?.modelID).toBe(
				"mystery-free",
			);
			expect(chooseRouteIgnoringParks(unknownDb, familyMode)?.modelID).toBe(
				"mystery-free",
			);
			expect(chooseLargestTarget(unknownDb, familyMode)?.modelID).toBe(
				"mystery-free",
			);
			expect(chooseLastServed(unknownDb, familyMode)?.modelID).toBe(
				"mystery-free",
			);
		}
	});

	test("paid credentials prefer only the same group's free sibling, never a farther free candidate", async () => {
		const db = freshDb();
		const family = await rowFor(
			db,
			[paid("p1", D1214), free("p1", D1214_FREE), paid("p2", D1214)],
			D1214,
		);
		const chosen = chooseRoute(db, family);
		expect(chosen?.providerID).toBe("p1");
		expect(chosen?.modelID).toBe(D1214_FREE);
		setAccountFreeOnly(db, "p1", "a", true);
		expect(chooseRoute(db, family)?.modelID).toBe(D1214_FREE);

		const orderDb = freshDb();
		const orderFamily = await rowFor(
			orderDb,
			[
				paid("p1", "deepseek-v4.1-flash-1214-tee"),
				free("p1", "deepseek-v4.1-flash-1214-uncensored-tee-free"),
				free("p1", "deepseek-v4.1-flash-1017-free"),
				paid("p2", D_BASE),
				paid("p2", D1214),
			],
			D1214,
		);
		expect(
			orderFamily.targets.map((target) => [
				target.providerID,
				target.modelID,
				target.candidateClass,
			]),
		).toEqual([
			["p1", "deepseek-v4.1-flash-1214-tee", 1],
			["p2", D1214, 0],
		]);
		expect(
			orderFamily.targets
				.filter((target) => target.providerID === "p1")
				.map((target) => target.modelID),
		).toEqual(["deepseek-v4.1-flash-1214-tee"]);
		expect(
			orderFamily.targets.some((target) => target.modelID.includes("free")),
		).toBe(false);
		const picked = chooseRoute(orderDb, orderFamily);
		expect(picked?.providerID).toBe("p1");
		expect(picked?.modelID).toBe("deepseek-v4.1-flash-1214-tee");
		setAccountEnabled(orderDb, "p1", "a", false);
		const onlyP2 = chooseRoute(orderDb, orderFamily);
		expect(onlyP2?.providerID).toBe("p2");
		expect(onlyP2?.modelID).toBe(D1214);
	});

	test("automatic exclusions are checked per actual candidate", async () => {
		const db = freshDb();
		const family = await rowFor(
			db,
			[paid("p1", D1214), free("p1", D1214_FREE), paid("p2", D1214)],
			D1214,
		);
		const freeExcluded = new Set([targetKey("p1", D1214_FREE, "a")]);
		const paidExcluded = new Set([targetKey("p1", D1214, "a")]);
		const both = new Set([
			targetKey("p1", D1214_FREE, "a"),
			targetKey("p1", D1214, "a"),
		]);

		expect(chooseRoute(db, family)?.modelID).toBe(D1214_FREE);
		const paidAfterFree = chooseRoute(db, family, freeExcluded);
		expect(paidAfterFree?.providerID).toBe("p1");
		expect(paidAfterFree?.modelID).toBe(D1214);
		const freeAfterPaid = chooseRoute(db, family, paidExcluded);
		expect(freeAfterPaid?.providerID).toBe("p1");
		expect(freeAfterPaid?.modelID).toBe(D1214_FREE);
		expect(chooseRoute(db, family, both)?.providerID).toBe("p2");

		const freeOnlyDb = freshDb();
		const freeOnlyFamily = await rowFor(
			freeOnlyDb,
			[paid("p1", D1214), free("p1", D1214_FREE), paid("p2", D1214)],
			D1214,
		);
		setAccountFreeOnly(freeOnlyDb, "p1", "a", true);
		const skipped = chooseRoute(freeOnlyDb, freeOnlyFamily, freeExcluded);
		expect(skipped?.providerID).toBe("p2");
		expect(skipped?.modelID).toBe(D1214);

		const ignoringDb = freshDb();
		const ignoringFamily = await rowFor(
			ignoringDb,
			[paid("p1", D1214), free("p1", D1214_FREE), paid("p2", D1214)],
			D1214,
		);
		expect(
			chooseRouteIgnoringParks(ignoringDb, ignoringFamily, freeExcluded)
				?.modelID,
		).toBe(D1214);
		setAccountFreeOnly(ignoringDb, "p1", "a", true);
		setAccountEnabled(ignoringDb, "p2", "a", false);
		expect(
			chooseRouteIgnoringParks(ignoringDb, ignoringFamily, freeExcluded),
		).toBeUndefined();

		const accountDb = freshDb();
		const accountFamily = await rowFor(
			accountDb,
			[paid("p1", D1214), free("p1", D1214_FREE), paid("p2", D1214)],
			D1214,
		);
		const p1Account = getAccount(accountDb, "p1", "a")!;
		expect(routeForAccount(accountDb, accountFamily, p1Account)?.modelID).toBe(
			D1214_FREE,
		);
		setAccountFreeOnly(accountDb, "p1", "a", true);
		const restricted = getAccount(accountDb, "p1", "a")!;
		expect(routeForAccount(accountDb, accountFamily, restricted)?.modelID).toBe(
			D1214_FREE,
		);
	});

	test("stored chains keep written order and free-variant exclusion semantics", async () => {
		const db = freshDb();
		const family = await storedFamily(
			db,
			[paid("p1", D1214), free("p1", D1214_FREE), paid("p2", D1214)],
			D1214,
			[
				{ modelID: D1214, providerID: "p2" },
				{ modelID: D1214, providerID: "p1" },
			],
		);
		expect(chooseRoute(db, family)?.providerID).toBe("p2");
		const excluded = chooseRoute(
			db,
			family,
			new Set([targetKey("p1", D1214_FREE, "a")]),
		);
		expect(excluded?.providerID).toBe("p2");
		// Stored chain exclusion still names the free spelling at route level.
		const onlyP1 = await storedFamily(
			db,
			[paid("p1", D1214), free("p1", D1214_FREE)],
			D1214,
			[{ modelID: D1214, providerID: "p1" }],
		);
		expect(
			chooseRoute(db, onlyP1, new Set([targetKey("p1", D1214_FREE, "a")])),
		).toBeUndefined();
	});

	test("automatic rows are provider-priority authoritative and use starts at the pinned provider", async () => {
		const db = new Database(":memory:");
		migrate(db);
		saveAccount(db, "p2", "c", { key: "kc", type: "api" });
		saveAccount(db, "p1", "a", { key: "ka", type: "api" });
		saveAccount(db, "p1", "b", { key: "kb", type: "api" });
		const family = await rowFor(
			db,
			[
				paid("p1", D1214),
				paid("p1", D_BASE),
				paid("p1", "deepseek-v4.1-flash-1214-tee"),
				paid("p2", D1214),
			],
			D1214,
		);
		expect(family.stored).toBeFalsy();
		expect(
			family.targets.map((target) => [
				target.providerID,
				target.modelID,
				target.candidateClass,
			]),
		).toEqual([
			["p2", D1214, 0],
			["p1", D1214, 0],
		]);
		const unpinned = chooseRoute(db, family);
		expect(unpinned?.providerID).toBe("p2");
		expect(unpinned?.account.alias).toBe("c");

		writeUsePin(db, "p1", "a");
		const pinned = chooseRouteForRequest(db, family);
		expect(pinned?.providerID).toBe("p1");
		expect(pinned?.account.alias).toBe("a");
		expect(pinned?.modelID).toBe(D1214);

		const nextCredential = chooseRoute(
			db,
			family,
			new Set([targetKey("p1", D1214, "a")]),
		);
		expect(nextCredential?.providerID).toBe("p1");
		expect(nextCredential?.account.alias).toBe("b");
		expect(nextCredential?.modelID).toBe(D1214);

		const noStandIn = chooseRoute(
			db,
			family,
			new Set([targetKey("p1", D1214, "a"), targetKey("p1", D1214, "b")]),
		);
		expect(noStandIn?.providerID).toBe("p2");
		expect(noStandIn?.account.alias).toBe("c");
		expect(noStandIn?.modelID).toBe(D1214);
		expect(
			family.targets.some(
				(target) =>
					target.modelID === D_BASE || target.modelID.endsWith("-tee"),
			),
		).toBe(false);
	});

	test("a cross-class use pin starts at the pinned provider", async () => {
		const db = new Database(":memory:");
		migrate(db);
		saveAccount(db, "p2", "a", { key: "k2", type: "api" });
		saveAccount(db, "p1", "a", { key: "k1", type: "api" });
		const family = await rowFor(
			db,
			[paid("p1", D_BASE), paid("p2", D1214)],
			D1214,
		);
		expect(
			family.targets.map((target) => [
				target.providerID,
				target.modelID,
				target.candidateClass,
			]),
		).toEqual([
			["p2", D1214, 0],
			["p1", D_BASE, 9],
		]);
		expect(chooseRoute(db, family)?.providerID).toBe("p2");
		writeUsePin(db, "p1", "a");
		const pinned = chooseRouteForRequest(db, family);
		expect(pinned?.providerID).toBe("p1");
		expect(pinned?.account.alias).toBe("a");
		expect(pinned?.modelID).toBe(D_BASE);
		expect(
			chooseRoute(db, family, new Set([targetKey("p1", D_BASE, "a")]))
				?.providerID,
		).toBe("p2");
	});

	test("a stored chain pin rotates stored targets as before", async () => {
		const db = freshDb();
		const family = await storedFamily(
			db,
			[paid("p1", D1214), paid("p2", D1214)],
			D1214,
			[
				{ modelID: D1214, providerID: "p2" },
				{ modelID: D1214, providerID: "p1" },
			],
		);
		expect(chooseRouteForRequest(db, family)?.providerID).toBe("p2");
		writeUsePin(db, "p1", "a");
		expect(chooseRouteForRequest(db, family)?.providerID).toBe("p1");
	});
});
