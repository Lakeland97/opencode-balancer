import { Database } from "bun:sqlite";
import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { Effect, Stream } from "effect";

import {
	getAccount,
	readLimitedReason,
	saveAccount,
	setAccountFreeOnly,
} from "../core/accounts";
import { saveChain } from "../core/chains";
import { setContextMode } from "../core/context";
import { migrate } from "../core/schema";
import { invalidateCatalog, loadCatalog } from "../server/connectors";
import {
	createDispatchToken,
	registerDispatch,
	UnsupportedTargetPackage,
} from "../server/dispatch";
import { model as dispatchProviderModel } from "../server/dispatch-provider";
import {
	DISPATCH_GLOBAL,
	DISPATCH_HEADER,
	DISPATCH_RUNTIMES_GLOBAL,
	type DispatchRuntime,
	dispatchTriedKey,
} from "../server/dispatch-spec";
import { markRateLimited } from "../server/request-state";
import {
	noteServed,
	noteSessionTokens,
	servedEntries,
	servedFor,
	servedForSession,
} from "../server/route-memory";
import { chooseRouteForRequest } from "../server/routing";

const PACKAGE = "@opencode/ai/providers/openai-compatible";
const ANTHROPIC = "@opencode/ai/providers/anthropic-compatible";

const tempDirs: string[] = [];
const disposers: Array<() => Promise<void>> = [];

afterEach(async () => {
	for (const dispose of disposers.splice(0)) await dispose();
	delete (globalThis as Record<symbol, unknown>)[DISPATCH_GLOBAL];
	delete (globalThis as Record<symbol, unknown>)[DISPATCH_RUNTIMES_GLOBAL];
	for (const dir of tempDirs.splice(0))
		rmSync(dir, { force: true, recursive: true });
});

function freshDb() {
	const db = new Database(":memory:");
	migrate(db);
	return db;
}

/** A provider package the plugin tree can import, and whose calls we can see. */
function fakePackage(): {
	specifier: string;
	calls: Array<{ id: string; settings: Record<string, unknown> }>;
} {
	const calls: Array<{ id: string; settings: Record<string, unknown> }> = [];
	const dir = mkdtempSync(join(tmpdir(), "balancer-dispatch-"));
	tempDirs.push(dir);
	const file = join(dir, "package.mjs");
	Bun.write(
		file,
		`export function model(id, settings) {
	globalThis.__balancerDispatchFake.push({ id, settings });
	return {
		id,
		provider: "fake",
		route: {
			body: {
				schema: {},
				from: (request) => {
					const from = globalThis.__balancerDispatchBodyFrom;
					if (typeof from === "function") return from(id, request);
					return Promise.resolve({ model: id });
				},
			},
			prepareTransport: (body, request, options) => {
				const prepare = globalThis.__balancerDispatchPrepare;
				if (typeof prepare === "function") return prepare(id, body, request, options);
				return Promise.resolve({});
			},
			streamPrepared: () => {
				const streamFor = globalThis.__balancerDispatchStreamFor;
				if (typeof streamFor === "function") return streamFor(id);
				return {};
			},
		},
	};
}
`,
	);
	(globalThis as Record<string, unknown>).__balancerDispatchFake = calls;
	return { calls, specifier: pathToFileURL(file).href };
}

function chosen(
	db: Database,
	providerID: string,
	modelID: string,
	packageName: string,
	baseURL = `https://${providerID}.invalid/v1`,
) {
	const account = getAccount(db, providerID, "a");
	if (!account) throw new Error(`missing account ${providerID}`);
	return {
		account,
		available: true,
		baseURL,
		modelID,
		package: packageName,
		providerID,
	};
}

function request(body: Record<string, unknown> = {}) {
	return {
		http: { headers: {} },
		messages: [],
		system: [],
		tools: [],
		...body,
	} as never;
}

function ctxWith(models: unknown[] = [], providers: unknown[] = []): never {
	return {
		model: { list: async () => ({ data: models }) },
		provider: {
			list: async () => ({ data: providers }),
		},
	} as never;
}

function runtime(): DispatchRuntime {
	return (globalThis as Record<symbol, DispatchRuntime>)[DISPATCH_GLOBAL]!;
}

describe("dispatch runtime", () => {
	test("prepare builds a target model from its own package and settings", async () => {
		const db = freshDb();
		saveAccount(db, "p1", "a", { key: "secret", type: "api" });
		const fake = fakePackage();
		const route = chosen(
			db,
			"p1",
			"m1",
			fake.specifier,
			"https://route.invalid/v1",
		);
		const token = createDispatchToken({ familyKey: "row", route });
		await registerDispatch({
			ctx: ctxWith(
				[
					{
						modelID: "m1",
						providerID: "p1",
						settings: {
							baseURL: "https://model.invalid/v1",
							headers: { "x-model": "m" },
						},
					},
				],
				[
					{
						id: "p1",
						settings: {
							baseURL: "https://provider.invalid/v1",
							body: { custom: 1 },
							headers: { "x-provider": "p" },
						},
					},
				],
			),
			db,
		});

		const target = await runtime().prepare({ request: request(), token });
		expect(target.packageName).toBe(fake.specifier);
		expect(target.model.id as string).toBe("m1");
		expect(fake.calls).toHaveLength(1);
		expect(fake.calls[0]?.id).toBe("m1");
		expect(fake.calls[0]?.settings).toMatchObject({
			apiKey: "secret",
			baseURL: "https://route.invalid/v1",
			body: { custom: 1 },
			headers: { "x-model": "m", "x-provider": "p" },
		});
	});

	test("a token survives a second plugin runtime and the first runtime's dispose", async () => {
		const db = freshDb();
		saveAccount(db, "p1", "a", { key: "k", type: "api" });
		const fake = fakePackage();
		const route = chosen(db, "p1", "m1", fake.specifier);
		const first = await registerDispatch({ ctx: ctxWith([], []), db });
		const token = createDispatchToken({ familyKey: "row", route });
		const second = await registerDispatch({ ctx: ctxWith([], []), db });
		await first.dispose();

		const target = await runtime().prepare({ request: request(), token });
		expect(target.model.id as string).toBe("m1");
		await second.dispose();
	});

	test("served keeps the agent metadata the request hook minted", async () => {
		const db = freshDb();
		saveAccount(db, "p1", "a", { key: "k", type: "api" });
		const fake = fakePackage();
		const route = chosen(db, "p1", "m1", fake.specifier);
		const token = createDispatchToken({
			agent: "build",
			applied: "high",
			familyKey: "row",
			route,
			variant: "max",
		});
		await registerDispatch({ ctx: ctxWith([], []), db });
		const target = await runtime().prepare({ request: request(), token });
		runtime().served({ target, token });
		expect(servedFor(db, "row")).toMatchObject({
			agent: "build",
			applied: "high",
			variant: "max",
		});
	});

	test("disposing the active runtime falls back to another live runtime", async () => {
		const db = freshDb();
		saveAccount(db, "p1", "a", { key: "k", type: "api" });
		const fake = fakePackage();
		const route = chosen(db, "p1", "m1", fake.specifier);
		const first = await registerDispatch({ ctx: ctxWith([], []), db });
		const second = await registerDispatch({ ctx: ctxWith([], []), db });
		const token = createDispatchToken({ familyKey: "row", route });
		await second.dispose();
		expect(
			(globalThis as Record<symbol, unknown>)[DISPATCH_GLOBAL],
		).toBeDefined();

		const target = await runtime().prepare({ request: request(), token });
		expect(target.model.id as string).toBe("m1");
		await first.dispose();
		expect(
			(globalThis as Record<symbol, unknown>)[DISPATCH_GLOBAL],
		).toBeUndefined();
	});

	test("stored target with no live catalog entry still builds its package model", async () => {
		const db = freshDb();
		saveAccount(db, "p2", "a", { key: "k2", type: "api" });
		const fake = fakePackage();
		const route = chosen(db, "p2", "gone-model", fake.specifier);
		const token = createDispatchToken({ familyKey: "row", route });
		await registerDispatch({ ctx: ctxWith([], []), db });

		const target = await runtime().prepare({ request: request(), token });
		expect(target.model.id as string).toBe("gone-model");
		expect(fake.calls[0]?.settings).toMatchObject({
			apiKey: "k2",
			baseURL: "https://p2.invalid/v1",
		});
	});

	test("a token is consumed by one request but remains readable for its retries", async () => {
		const db = freshDb();
		saveAccount(db, "p1", "a", { key: "k", type: "api" });
		const fake = fakePackage();
		const first = chosen(db, "p1", "m1", fake.specifier);
		const second = chosen(db, "p1", "m2", fake.specifier);
		saveChain(db, {
			familyKey: "row",
			label: "Row",
			package: fake.specifier,
			targets: [
				{
					baseURL: first.baseURL,
					modelID: "m1",
					package: fake.specifier,
					providerID: "p1",
				},
				{
					baseURL: second.baseURL,
					modelID: "m2",
					package: fake.specifier,
					providerID: "p1",
				},
			],
		});
		invalidateCatalog();
		const token = createDispatchToken({ familyKey: "row", route: first });
		await registerDispatch({
			ctx: ctxWith([
				{
					modelID: "m1",
					package: fake.specifier,
					providerID: "p1",
					settings: {},
				},
				{
					modelID: "m2",
					package: fake.specifier,
					providerID: "p1",
					settings: {},
				},
			]),
			db,
		});

		const prepared = await runtime().prepare({ request: request(), token });
		await expect(
			runtime().prepare({ request: request(), token }),
		).rejects.toThrow(/already used/);

		const next = await runtime().next({
			request: request(),
			token,
			tried: new Set([dispatchTriedKey(prepared)]),
		});
		expect(next?.model.id as string | undefined).toBe("m2");
	});

	test("different packages produce different protocols", async () => {
		const db = freshDb();
		saveAccount(db, "p1", "a", { key: "k1", type: "api" });
		saveAccount(db, "p2", "a", { key: "k2", type: "api" });
		const chatRoute = chosen(db, "p1", "alpha", PACKAGE);
		const anthropicRoute = chosen(db, "p2", "alpha", ANTHROPIC);
		const chatToken = createDispatchToken({
			familyKey: "row",
			route: chatRoute,
		});
		const anthropicToken = createDispatchToken({
			familyKey: "row",
			route: anthropicRoute,
		});
		await registerDispatch({ ctx: ctxWith(), db });

		const chat = await runtime().prepare({
			request: request(),
			token: chatToken,
		});
		const anthropic = await runtime().prepare({
			request: request(),
			token: anthropicToken,
		});
		const chatProtocol = (chat.model.route as { protocol?: unknown }).protocol;
		const anthropicProtocol = (anthropic.model.route as { protocol?: unknown })
			.protocol;
		expect(chatProtocol).toBeDefined();
		expect(anthropicProtocol).toBeDefined();
		expect(chatProtocol).not.toEqual(anthropicProtocol);
		expect(chat.model).not.toBe(anthropic.model);
	});

	test("host-only package fails closed", async () => {
		const db = freshDb();
		saveAccount(db, "p1", "a", { key: "k", type: "api" });
		const route = chosen(
			db,
			"p1",
			"alpha",
			"@opencode/ai/providers/host-only-missing",
		);
		const token = createDispatchToken({ familyKey: "row", route });
		await registerDispatch({ ctx: ctxWith(), db });

		let error: unknown;
		try {
			await runtime().prepare({ request: request(), token });
		} catch (caught) {
			error = caught;
		}
		expect(error).toBeInstanceOf(UnsupportedTargetPackage);
		expect((error as Error).message).toContain("host-only-missing");
		expect((error as Error).message).toContain("not resolvable");
	});

	test("records the actual resolved type versions", () => {
		const ai = JSON.parse(
			readFileSync(
				join(import.meta.dir, "../../node_modules/@opencode/ai/package.json"),
				"utf8",
			),
		) as { version: string };
		const plugin = JSON.parse(
			readFileSync(
				join(
					import.meta.dir,
					"../../node_modules/@opencode/plugin/package.json",
				),
				"utf8",
			),
		) as { version: string };
		const declared = JSON.parse(
			readFileSync(join(import.meta.dir, "../package.json"), "utf8"),
		) as { devDependencies: Record<string, string> };
		// The repo resolves the hoisted 2.2.5 packages while v2/package.json still
		// declares 2.0.26; that mismatch is recorded, not hidden.
		expect(ai.version).toBe("2.2.5");
		expect(plugin.version).toBe("2.2.5");
		expect(declared.devDependencies["@opencode/plugin"]).toBe("2.0.26");
	});
});

describe("dispatch failover", () => {
	function record(
		providerID: string,
		modelID: string,
		packageName: string,
		context = 200_000,
	) {
		return {
			enabled: true,
			limit: { context, output: 4096 },
			modelID,
			name: modelID,
			package: packageName,
			providerID,
			settings: { baseURL: `https://${providerID}.invalid/v1` },
			type: "chat",
		};
	}

	async function familyFor(db: Database, data: unknown[]) {
		invalidateCatalog();
		const catalog = await loadCatalog(
			{ model: { list: async () => ({ data }) } } as never,
			db,
		);
		const family = catalog.families.find((entry) => entry.key === "row");
		if (!family) throw new Error("row missing");
		return family;
	}

	test("free-only cross-package free spelling carries the sibling package", async () => {
		const db = freshDb();
		saveAccount(db, "p1", "a", { key: "paid-key", type: "api" });
		setAccountFreeOnly(db, "p1", "a", true);
		saveChain(db, {
			familyKey: "row",
			label: "Row",
			package: PACKAGE,
			targets: [
				{
					baseURL: "https://p1.invalid/v1",
					modelID: "alpha-1",
					package: PACKAGE,
					providerID: "p1",
				},
			],
		});
		const family = await familyFor(db, [
			record("p1", "alpha-1", PACKAGE),
			record("p1", "alpha-1-free", ANTHROPIC),
		]);
		const route = chooseRouteForRequest(db, family);
		expect(route?.modelID).toBe("alpha-1-free");
		expect(route?.free).toBe(true);
		expect(route?.package).toBe(ANTHROPIC);

		const token = createDispatchToken({ familyKey: "row", route: route! });
		await registerDispatch({
			ctx: ctxWith([record("p1", "alpha-1-free", ANTHROPIC)]),
			db,
		});
		const target = await runtime().prepare({ request: request(), token });
		// The free spelling's package built the model, not the paid route's.
		expect(target.packageName).toBe(ANTHROPIC);
		expect(target.model.id as string).toBe("alpha-1-free");
	});

	test("free spelling package survives the failover walk", async () => {
		const db = freshDb();
		saveAccount(db, "p1", "a", { key: "k1", type: "api" });
		saveAccount(db, "p2", "a", { key: "k2", type: "api" });
		setAccountFreeOnly(db, "p1", "a", true);
		setAccountFreeOnly(db, "p2", "a", true);
		const freeA = ANTHROPIC;
		const freeB = "@opencode/ai/providers/openai/responses";
		saveChain(db, {
			familyKey: "row",
			label: "Row",
			package: PACKAGE,
			targets: [
				{
					baseURL: "https://p1.invalid/v1",
					modelID: "alpha-1",
					package: PACKAGE,
					providerID: "p1",
				},
				{
					baseURL: "https://p2.invalid/v1",
					modelID: "alpha-1",
					package: PACKAGE,
					providerID: "p2",
				},
			],
		});
		const family = await familyFor(db, [
			record("p1", "alpha-1", PACKAGE),
			record("p1", "alpha-1-free", freeA),
			record("p2", "alpha-1", PACKAGE),
			record("p2", "alpha-1-free", freeB),
		]);
		const first = chooseRouteForRequest(db, family);
		expect(first?.providerID).toBe("p1");
		expect(first?.package).toBe(freeA);
		const token = createDispatchToken({
			familyKey: "row",
			route: first!,
		});
		await registerDispatch({
			ctx: ctxWith([
				record("p1", "alpha-1-free", freeA),
				record("p2", "alpha-1-free", freeB),
			]),
			db,
		});

		const target = await runtime().prepare({ request: request(), token });
		expect(target.packageName).toBe(freeA);
		const next = await runtime().next({
			request: request(),
			token,
			tried: new Set([dispatchTriedKey(target)]),
		});
		expect(next?.route.providerID).toBe("p2");
		expect(next?.packageName).toBe(freeB);
	});

	test("served settles the token and updates route memory", async () => {
		const db = freshDb();
		saveAccount(db, "p1", "a", { key: "k", type: "api" });
		const fake = fakePackage();
		const route = chosen(db, "p1", "m1", fake.specifier);
		const token = createDispatchToken({ familyKey: "row", route });
		await registerDispatch({ ctx: ctxWith(), db });

		const target = await runtime().prepare({ request: request(), token });
		runtime().served({ target, token });
		expect(getAccount(db, "p1", "a")?.lastUsedAt).toBeDefined();
		const next = await runtime().next({
			request: request(),
			token,
			tried: new Set([dispatchTriedKey(target)]),
		});
		expect(next).toBeUndefined();
	});

	test("served clears the park and leaves the row answered and idle", async () => {
		const db = freshDb();
		saveAccount(db, "p1", "a", { key: "k", type: "api" });
		const fake = fakePackage();
		markRateLimited(db, "p1", "a", 60_000, "HTTP 429 free limit exceeded");
		const route = chosen(db, "p1", "m1", fake.specifier);
		const token = createDispatchToken({ familyKey: "row", route });
		await registerDispatch({ ctx: ctxWith(), db });

		const target = await runtime().prepare({ request: request(), token });
		runtime().served({ target, token });
		expect(getAccount(db, "p1", "a")?.rateLimitedUntil).toBeUndefined();
		expect(readLimitedReason(db, "p1", "a")).toBeUndefined();
		expect(servedFor(db, "row")).toMatchObject({
			alias: "a",
			modelID: "m1",
			providerID: "p1",
			working: false,
		});
	});

	test("two sessions on one row keep both served entries", async () => {
		const db = freshDb();
		saveAccount(db, "p1", "a", { key: "k1", type: "api" });
		saveAccount(db, "p2", "a", { key: "k2", type: "api" });
		const fake = fakePackage();
		const first = chosen(db, "p1", "m1", fake.specifier);
		const second = chosen(db, "p2", "m1", fake.specifier);
		const firstToken = createDispatchToken({
			familyKey: "row",
			route: first,
			sessionID: "s1",
		});
		const secondToken = createDispatchToken({
			familyKey: "row",
			route: second,
			sessionID: "s2",
		});
		await registerDispatch({ ctx: ctxWith([], []), db });

		const firstTarget = await runtime().prepare({
			request: request(),
			token: firstToken,
		});
		const secondTarget = await runtime().prepare({
			request: request(),
			token: secondToken,
		});
		runtime().served({ target: firstTarget, token: firstToken });
		runtime().served({ target: secondTarget, token: secondToken });

		const entries = servedEntries(db);
		expect(entries).toHaveLength(2);
		expect(
			entries
				.map(
					(entry) =>
						`${entry.sessionID}:${entry.providerID}/${entry.alias}:${entry.working}`,
				)
				.sort(),
		).toEqual(["s1:p1/a:false", "s2:p2/a:false"]);
	});

	test("failed idles only the session that owned the token", async () => {
		const db = freshDb();
		saveAccount(db, "p1", "a", { key: "k1", type: "api" });
		saveAccount(db, "p2", "a", { key: "k2", type: "api" });
		const fake = fakePackage();
		const first = chosen(db, "p1", "m1", fake.specifier);
		const second = chosen(db, "p2", "m1", fake.specifier);
		const at = Date.now();
		noteServed(
			db,
			"row",
			{
				alias: "a",
				modelID: "m1",
				providerID: "p1",
				sessionID: "s1",
				working: true,
			},
			at,
		);
		noteServed(
			db,
			"row",
			{
				alias: "a",
				modelID: "m1",
				providerID: "p2",
				sessionID: "s2",
				working: true,
			},
			at + 1,
		);
		const token = createDispatchToken({
			familyKey: "row",
			route: first,
			sessionID: "s1",
		});
		await registerDispatch({ ctx: ctxWith([], []), db });
		const target = await runtime().prepare({ request: request(), token });

		runtime().failed({
			error: { reason: { message: "limited", retryAfterMs: 5_000 } },
			target,
			token,
		});

		expect(servedForSession(db, "row", "s1")?.working).toBe(false);
		expect(servedForSession(db, "row", "s2")).toMatchObject({
			providerID: "p2",
			working: true,
		});
	});

	test("side tokens leave the primary working note and account use untouched", async () => {
		const db = freshDb();
		saveAccount(db, "p1", "a", { key: "k1", type: "api" });
		const fake = fakePackage();
		const route = chosen(db, "p1", "m1", fake.specifier);
		const at = Date.now();
		noteServed(
			db,
			"row",
			{
				alias: "a",
				modelID: "m1",
				providerID: "p1",
				sessionID: "s1",
				working: true,
			},
			at,
		);
		const servedToken = createDispatchToken({
			familyKey: "row",
			kind: "title",
			route,
			sessionID: "s1",
			side: true,
		});
		const failedToken = createDispatchToken({
			familyKey: "row",
			kind: "title",
			route,
			sessionID: "s1",
			side: true,
		});
		await registerDispatch({ ctx: ctxWith(), db });
		const before = getAccount(db, "p1", "a")?.lastUsedAt;

		const servedTarget = await runtime().prepare({
			request: request(),
			token: servedToken,
		});
		runtime().served({ target: servedTarget, token: servedToken });
		expect(servedForSession(db, "row", "s1")).toMatchObject({
			at,
			providerID: "p1",
			working: true,
		});
		expect(getAccount(db, "p1", "a")?.lastUsedAt).toBe(before);

		const failedTarget = await runtime().prepare({
			request: request(),
			token: failedToken,
		});
		runtime().failed({
			error: { reason: { message: "limited", retryAfterMs: 5_000 } },
			target: failedTarget,
			token: failedToken,
		});
		expect(servedForSession(db, "row", "s1")).toMatchObject({
			at,
			providerID: "p1",
			working: true,
		});
		expect(getAccount(db, "p1", "a")?.rateLimitedUntil).toBeDefined();
	});

	test("an expired token does not fall back to a legacy note", async () => {
		const db = freshDb();
		saveAccount(db, "p1", "a", { key: "k1", type: "api" });
		const fake = fakePackage();
		const route = chosen(db, "p1", "m1", fake.specifier);
		const start = new Date("2026-01-01T00:00:00.000Z");
		setSystemTime(start);
		try {
			const token = createDispatchToken({
				familyKey: "row",
				route,
				sessionID: "s1",
			});
			await registerDispatch({ ctx: ctxWith(), db });
			setSystemTime(new Date(start.getTime() + 60 * 60_000 + 1));
			const target = { familyKey: "row", route };

			runtime().served({ target: target as never, token });
			runtime().failed({
				error: { reason: { message: "limited", retryAfterMs: 5_000 } },
				target: target as never,
				token,
			});

			expect(servedEntries(db)).toEqual([]);
			expect(getAccount(db, "p1", "a")?.rateLimitedUntil).toBeDefined();
		} finally {
			setSystemTime();
		}
	});

	test("failed parks the failed account with its retry-after", async () => {
		const db = freshDb();
		saveAccount(db, "p1", "a", { key: "k", type: "api" });
		const fake = fakePackage();
		const route = chosen(db, "p1", "m1", fake.specifier);
		const token = createDispatchToken({ familyKey: "row", route });
		await registerDispatch({ ctx: ctxWith(), db });

		const target = await runtime().prepare({ request: request(), token });
		runtime().failed({
			error: { reason: { message: "limited", retryAfterMs: 5_000 } },
			target,
			token,
		});
		expect(getAccount(db, "p1", "a")?.rateLimitedUntil).toBeDefined();
	});

	test("a failed stream parks and stops claiming the row is working", async () => {
		const db = freshDb();
		saveAccount(db, "p1", "a", { key: "k", type: "api" });
		const fake = fakePackage();
		const route = chosen(db, "p1", "m1", fake.specifier);
		const token = createDispatchToken({ familyKey: "row", route });
		await registerDispatch({ ctx: ctxWith(), db });
		noteServed(
			db,
			"row",
			{ alias: "a", modelID: "m1", providerID: "p1", working: true },
			Date.now(),
		);

		const target = await runtime().prepare({ request: request(), token });
		runtime().failed({
			error: {
				reason: { message: "free limit exceeded", retryAfterMs: 5_000 },
			},
			target,
			token,
		});
		expect(getAccount(db, "p1", "a")?.rateLimitedUntil).toBeDefined();
		expect(readLimitedReason(db, "p1", "a")).toContain("free limit exceeded");
		expect(servedFor(db, "row")?.working).toBe(false);
	});

	test("next does not wrap onto the failed single target", async () => {
		const db = freshDb();
		saveAccount(db, "p1", "a", { key: "k", type: "api" });
		const fake = fakePackage();
		const route = chosen(db, "p1", "m1", fake.specifier);
		saveChain(db, {
			familyKey: "row",
			label: "Row",
			package: fake.specifier,
			targets: [
				{
					baseURL: route.baseURL,
					modelID: "m1",
					package: fake.specifier,
					providerID: "p1",
				},
			],
		});
		invalidateCatalog();
		const token = createDispatchToken({ familyKey: "row", route });
		await registerDispatch({
			ctx: ctxWith([
				{
					modelID: "m1",
					package: fake.specifier,
					providerID: "p1",
					settings: {},
				},
			]),
			db,
		});

		const target = await runtime().prepare({ request: request(), token });
		const next = await runtime().next({
			request: request(),
			token,
			tried: new Set([dispatchTriedKey(target)]),
		});
		expect(next).toBeUndefined();
	});

	test("next stops at the hooks-style attempt cap", async () => {
		const db = freshDb();
		saveAccount(db, "p1", "a", { key: "k", type: "api" });
		const fake = fakePackage();
		const first = chosen(db, "p1", "m1", fake.specifier);
		const second = chosen(db, "p1", "m2", fake.specifier);
		saveChain(db, {
			familyKey: "row",
			label: "Row",
			package: fake.specifier,
			targets: [
				{
					baseURL: first.baseURL,
					modelID: "m1",
					package: fake.specifier,
					providerID: "p1",
				},
				{
					baseURL: second.baseURL,
					modelID: "m2",
					package: fake.specifier,
					providerID: "p1",
				},
			],
		});
		invalidateCatalog();
		const token = createDispatchToken({ familyKey: "row", route: first });
		await registerDispatch({
			ctx: ctxWith([
				{
					modelID: "m1",
					package: fake.specifier,
					providerID: "p1",
					settings: {},
				},
				{
					modelID: "m2",
					package: fake.specifier,
					providerID: "p1",
					settings: {},
				},
			]),
			db,
		});

		await runtime().prepare({ request: request(), token });
		const tried = new Set(
			Array.from({ length: 12 }, (_, index) => `p1/a#attempt-${index}`),
		);
		const next = await runtime().next({
			request: request(),
			token,
			tried,
		});
		expect(next).toBeUndefined();
	});

	test("next carries compact-mode minContext into failover", async () => {
		const db = freshDb();
		saveAccount(db, "p1", "a", { key: "k1", type: "api" });
		saveAccount(db, "p2", "a", { key: "k2", type: "api" });
		saveAccount(db, "p3", "a", { key: "k3", type: "api" });
		const fake = fakePackage();
		const first = chosen(db, "p1", "m1", fake.specifier);
		const second = chosen(db, "p2", "m2", fake.specifier);
		const third = chosen(db, "p3", "m3", fake.specifier);
		saveChain(db, {
			familyKey: "row",
			label: "Row",
			package: fake.specifier,
			targets: [
				{
					baseURL: first.baseURL,
					modelID: "m1",
					package: fake.specifier,
					providerID: "p1",
				},
				{
					baseURL: second.baseURL,
					modelID: "m2",
					package: fake.specifier,
					providerID: "p2",
				},
				{
					baseURL: third.baseURL,
					modelID: "m3",
					package: fake.specifier,
					providerID: "p3",
				},
			],
		});
		setContextMode(db, "compact");
		noteSessionTokens(db, "compact-session", 500_000);
		invalidateCatalog();
		const token = createDispatchToken({
			familyKey: "row",
			route: first,
			sessionID: "compact-session",
		});
		await registerDispatch({
			ctx: ctxWith([
				record("p1", "m1", fake.specifier, 1_000_000),
				record("p2", "m2", fake.specifier, 200_000),
				record("p3", "m3", fake.specifier, 1_000_000),
			]),
			db,
		});

		const target = await runtime().prepare({ request: request(), token });
		const next = await runtime().next({
			request: request(),
			token,
			tried: new Set([dispatchTriedKey(target)]),
		});
		// p2 is next in chain order but cannot hold 500k compact tokens; p3 can.
		expect(next?.route.providerID).toBe("p3");
	});

	test("expired tokens are rejected on lookup", async () => {
		const db = freshDb();
		saveAccount(db, "p1", "a", { key: "k", type: "api" });
		const fake = fakePackage();
		const route = chosen(db, "p1", "m1", fake.specifier);
		const start = new Date("2026-01-01T00:00:00.000Z");
		setSystemTime(start);
		try {
			const token = createDispatchToken({ familyKey: "row", route });
			await registerDispatch({ ctx: ctxWith(), db });
			setSystemTime(new Date(start.getTime() + 60 * 60_000 + 1));
			await expect(
				runtime().prepare({ request: request(), token }),
			).rejects.toThrow(/unknown or expired/);
			const next = await runtime().next({
				request: request(),
				token,
				tried: new Set(),
			});
			expect(next).toBeUndefined();
		} finally {
			setSystemTime();
		}
	});

	test("real failover serves only the successful target and records its route memory", async () => {
		const db = freshDb();
		saveAccount(db, "p1", "a", { key: "k1", type: "api" });
		saveAccount(db, "p2", "a", { key: "k2", type: "api" });
		const fake = fakePackage();
		const first = chosen(db, "p1", "m1", fake.specifier);
		const second = chosen(db, "p2", "m2", fake.specifier);
		saveChain(db, {
			familyKey: "row",
			label: "Row",
			package: fake.specifier,
			targets: [
				{
					baseURL: first.baseURL,
					modelID: "m1",
					package: fake.specifier,
					providerID: "p1",
				},
				{
					baseURL: second.baseURL,
					modelID: "m2",
					package: fake.specifier,
					providerID: "p2",
				},
			],
		});
		invalidateCatalog();
		const token = createDispatchToken({ familyKey: "row", route: first });
		await registerDispatch({
			ctx: ctxWith([
				{
					modelID: "m1",
					package: fake.specifier,
					providerID: "p1",
					settings: {},
				},
				{
					modelID: "m2",
					package: fake.specifier,
					providerID: "p2",
					settings: {},
				},
			]),
			db,
		});
		const globals = globalThis as Record<string, unknown>;
		globals.__balancerDispatchBodyFrom = (id: string) =>
			Effect.succeed({ model: id });
		globals.__balancerDispatchPrepare = () => Effect.succeed({});
		globals.__balancerDispatchStreamFor = (id: string) =>
			id === "m1"
				? Stream.fail(new Error("chat failed") as never)
				: Stream.fromIterable([
						{ reason: { normalized: "stop" }, type: "finish" } as never,
					]);
		try {
			const dispatch = dispatchProviderModel("row", {});
			const canonical = {
				http: { headers: { [DISPATCH_HEADER]: token } },
				messages: [],
				model: dispatch,
				system: [],
				tools: [],
			} as never;
			await Effect.runPromise(dispatch.api.protocol.body.from(canonical));
			const prepared = await Effect.runPromise(
				dispatch.api.transport.prepare({
					auth: undefined,
					body: {},
					encodeBody: (value: unknown) => JSON.stringify(value),
					endpoint: dispatch.api.endpoint,
					middleware: undefined,
					request: canonical,
					webSocket: undefined,
				} as never),
			);
			const execution = await Effect.runPromise(
				dispatch.api.transport.execute(
					prepared,
					canonical,
					{ http: {} } as never,
					{},
				) as unknown as Effect.Effect<
					{ frames: Stream.Stream<unknown, unknown> },
					unknown,
					never
				>,
			);
			const frames = Array.from(
				await Effect.runPromise(Stream.runCollect(execution.frames)),
			);
			expect(frames).toHaveLength(1);
			expect(servedFor(db, "row")).toMatchObject({
				modelID: "m2",
				providerID: "p2",
			});
		} finally {
			delete globals.__balancerDispatchBodyFrom;
			delete globals.__balancerDispatchPrepare;
			delete globals.__balancerDispatchStreamFor;
		}
	});

	test("resolvable package without model() fails closed", async () => {
		const db = freshDb();
		saveAccount(db, "p1", "a", { key: "k", type: "api" });
		const dir = mkdtempSync(join(tmpdir(), "balancer-dispatch-nomodel-"));
		tempDirs.push(dir);
		const file = join(dir, "no-model.mjs");
		Bun.write(file, "export const value = 1;\n");
		const route = chosen(db, "p1", "m1", pathToFileURL(file).href);
		const token = createDispatchToken({ familyKey: "row", route });
		await registerDispatch({ ctx: ctxWith(), db });

		let error: unknown;
		try {
			await runtime().prepare({ request: request(), token });
		} catch (caught) {
			error = caught;
		}
		expect(error).toBeInstanceOf(UnsupportedTargetPackage);
		expect((error as Error).message).toContain("no-model.mjs");
	});
});
