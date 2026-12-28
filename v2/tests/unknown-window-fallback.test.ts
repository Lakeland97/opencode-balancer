import { Database } from "bun:sqlite";
import { beforeEach, describe, expect, test } from "bun:test";
import type { Context } from "@opencode/plugin/promise/plugin";
import {
	getAccount,
	readLimitedUntil,
	saveAccount,
	setAccountFreeOnly,
} from "../core/accounts";
import {
	readUnknownWindowFallback,
	setUnknownWindowMode,
	setUnknownWindowSize,
} from "../core/context";
import { setBalancingEnabled } from "../core/priority";
import { migrate } from "../core/schema";
import { invalidateCatalog, loadCatalog } from "../server/connectors";
import { forgetRoutingMemory, registerHooks } from "../server/hooks";
import { clearLog, readLog } from "../server/log";
import {
	invalidateRemoteModels,
	refreshRemoteModels,
} from "../server/remote-models";

const PACKAGE = "@opencode/ai/providers/openai-compatible";

type HookCallback = (event: Record<string, unknown>) => unknown;

function freshDb() {
	const db = new Database(":memory:");
	migrate(db);
	return db;
}

const apiAuth = (key: string) => ({ key, type: "api" as const });

function model(
	providerID: string,
	modelID = "alpha-1",
	options: { context?: number; cost?: number } = {},
) {
	return {
		cost: options.cost,
		enabled: true,
		limit:
			options.context === undefined
				? undefined
				: { context: options.context, output: 4096 },
		modelID,
		name: modelID === "alpha-1" ? "Alpha" : "Alpha Free",
		package: PACKAGE,
		providerID,
		settings: { baseURL: `https://${providerID}.invalid/v1` },
		type: "chat",
	};
}

function catalogues(map: Record<string, unknown[]>) {
	return (async (url: string) => {
		const base = Object.keys(map).find((entry) =>
			String(url).startsWith(entry),
		);
		if (!base) return new Response("{}", { status: 404 });
		return new Response(JSON.stringify({ data: map[base] }), {
			headers: { "content-type": "application/json" },
			status: 200,
		});
	}) as unknown as typeof fetch;
}

async function warm(
	db: Database,
	map: Record<string, unknown[]>,
	providers: string[],
) {
	const original = globalThis.fetch;
	globalThis.fetch = catalogues(map);
	try {
		invalidateRemoteModels();
		await refreshRemoteModels(
			db,
			providers.map((providerID) => ({
				baseURL: `https://${providerID}.invalid/v1`,
				providerID,
			})),
		);
	} finally {
		globalThis.fetch = original;
	}
}

const PUBLISHED = {
	"https://p1.invalid/v1": [{ id: "alpha-1" }],
	"https://p2.invalid/v1": [{ context_length: 1_048_000, id: "alpha-1" }],
	"https://p3.invalid/v1": [{ context_length: 1_048_000, id: "alpha-1" }],
	"https://p4.invalid/v1": [{ context_length: 200_000, id: "alpha-1" }],
};

type SetupOptions = {
	declaredP1?: number;
	freeP1?: boolean;
	freeOnlyP1?: boolean;
	mode?: "auto" | "largest" | "smallest" | "manual";
	publishedP1?: number;
	size?: string;
	warmMap?: Record<string, unknown[]>;
};

async function harness(options: SetupOptions = {}) {
	const db = freshDb();
	for (const index of [1, 2, 3, 4]) {
		saveAccount(db, `p${index}`, "a", apiAuth(`sk-${index}`));
	}
	setBalancingEnabled(db, true);
	if (options.mode) setUnknownWindowMode(db, options.mode);
	if (options.size !== undefined) setUnknownWindowSize(db, options.size);
	if (options.freeOnlyP1) setAccountFreeOnly(db, "p1", "a", true);
	const data = ["p1", "p2", "p3", "p4"].map((providerID) =>
		model(providerID, "alpha-1", {
			context: providerID === "p1" ? options.declaredP1 : undefined,
		}),
	);
	if (options.freeP1) {
		data.push(model("p1", "alpha-1-free", { context: 200_000, cost: 0 }));
	}
	const registry: Record<string, HookCallback> = {};
	const compactions: string[] = [];
	const synthetic: { description?: string; sessionID: string; text: string }[] =
		[];
	const ctx = {
		model: { list: async () => ({ data }) },
		session: {
			compact: async ({ sessionID }: { sessionID: string }) => {
				compactions.push(sessionID);
			},
			hook: async (name: string, callback: HookCallback) => {
				registry[name] = callback;
				return { dispose: async () => {} };
			},
			synthetic: async (input: {
				description?: string;
				sessionID: string;
				text: string;
			}) => {
				synthetic.push(input);
				return {};
			},
		},
	} as unknown as Context;
	await registerHooks({ ctx, db });
	const map = {
		...PUBLISHED,
		...(options.publishedP1 === undefined
			? {}
			: {
					"https://p1.invalid/v1": [
						{ context_length: options.publishedP1, id: "alpha-1" },
					],
				}),
		...(options.warmMap ?? {}),
	};
	await warm(db, map, ["p1", "p2", "p3", "p4"]);
	invalidateCatalog();
	return { compactions, ctx, db, registry, synthetic };
}

const row = (sessionID: string) => ({
	agent: "build",
	headers: {} as Record<string, string>,
	kind: "primary",
	model: { id: "alpha-1", providerID: "balancer" },
	sessionID,
});

function overflow(sessionID: string) {
	return {
		agent: "build",
		attempt: 1,
		decision: { delay: 1_000, retry: false },
		error: { message: "maximum context length exceeded", status: 400 },
		model: { id: "alpha-1", providerID: "balancer" },
		sessionID,
	};
}

async function familyTarget(
	ctx: Context,
	db: Database,
	providerID: string,
	modelID = "alpha-1",
) {
	const catalog = await loadCatalog(ctx, db);
	const family = catalog.families.find((entry) => entry.key === modelID);
	return family?.targets.find((target) => target.providerID === providerID);
}

beforeEach(() => {
	invalidateCatalog();
	invalidateRemoteModels();
	forgetRoutingMemory();
	clearLog();
});

describe("overflowing a borrowed unpublished window", () => {
	test("an overflow on an auto assumed window records fallback, invalidates the catalog, and uses the smallest published window next", async () => {
		const { compactions, ctx, db, registry } = await harness();
		const before = await familyTarget(ctx, db, "p1");
		expect(before).toMatchObject({
			assumedFrom: "p2",
			context: 1_048_000,
			contextSource: "assumed",
		});

		const event = row("s1");
		await registry["model.request"](event);
		expect(event.headers.authorization).toBe("Bearer sk-1");

		const failure = overflow("s1");
		await registry.retry(failure);
		expect(failure.decision).toEqual({ delay: 0, retry: true });
		expect(compactions).toEqual(["s1"]);
		expect(readUnknownWindowFallback(db, "p1", "alpha-1")).toBe(true);
		expect(getAccount(db, "p1", "a")?.rateLimitedUntil).toBeUndefined();
		expect(readLimitedUntil(db, "p1", "a")).toBeUndefined();
		expect(
			readLog().some(
				(entry) =>
					entry.kind === "route" &&
					entry.text.includes("overflowed with a borrowed window") &&
					entry.text.includes("smallest published window"),
			),
		).toBe(true);

		// No manual invalidation: the overflow hook itself must drop the cache.
		const after = await familyTarget(ctx, db, "p1");
		expect(after).toMatchObject({
			assumedFrom: "p4",
			context: 200_000,
			contextSource: "assumed",
		});

		const next = row("s1");
		await registry["model.request"](next);
		expect(next.headers.authorization).toBe("Bearer sk-1");
		expect(readUnknownWindowFallback(db, "p1", "alpha-1")).toBe(true);
		expect(await familyTarget(ctx, db, "p1")).toMatchObject({
			assumedFrom: "p4",
			context: 200_000,
		});
	});

	test("non-auto and non-assumed routes do not record a fallback and still compact", async () => {
		const cases: { label: string; options: SetupOptions }[] = [
			{ label: "largest", options: { mode: "largest" } },
			{ label: "manual", options: { mode: "manual", size: "128" } },
			{
				label: "declared",
				options: {
					declaredP1: 300_000,
					warmMap: { "https://p1.invalid/v1": [] },
				},
			},
			{ label: "published", options: { publishedP1: 500_000 } },
		];
		for (const { label, options } of cases) {
			const { compactions, db, registry } = await harness(options);
			invalidateCatalog();
			const event = row(`s-${label}`);
			await registry["model.request"](event);
			expect(event.headers.authorization).toBe("Bearer sk-1");
			const failure = overflow(`s-${label}`);
			await registry.retry(failure);
			expect(readUnknownWindowFallback(db, "p1", "alpha-1")).toBe(false);
			expect(compactions).toEqual([`s-${label}`]);
			expect(failure.decision).toEqual({ delay: 0, retry: true });
			expect(getAccount(db, "p1", "a")?.rateLimitedUntil).toBeUndefined();
		}
	});

	test("a free spelling substituted by a free-only credential does not record a fallback", async () => {
		const { compactions, db, registry } = await harness({
			freeOnlyP1: true,
			freeP1: true,
		});
		const event = row("free-s1");
		await registry["model.request"](event);
		expect(event.headers.authorization).toBe("Bearer sk-1");

		const failure = overflow("free-s1");
		await registry.retry(failure);
		expect(readUnknownWindowFallback(db, "p1", "alpha-1")).toBe(false);
		expect(readUnknownWindowFallback(db, "p1", "alpha-1-free")).toBe(false);
		expect(compactions).toContain("free-s1");
		expect(failure.decision).toEqual({ delay: 0, retry: true });
	});

	test("a second overflow after compaction keeps handover and logs fallback once", async () => {
		const { compactions, db, registry } = await harness();
		await registry["model.request"](row("s2"));
		await registry.retry(overflow("s2"));
		expect(compactions).toEqual(["s2"]);
		expect(readUnknownWindowFallback(db, "p1", "alpha-1")).toBe(true);

		const second = {
			...overflow("s2"),
			decision: { delay: 1_000, retry: false },
		};
		await registry.retry(second);
		expect(compactions).toEqual(["s2"]);
		expect(second.decision).toEqual({ delay: 1_000, retry: false });
		expect(
			readLog().filter((entry) =>
				entry.text.includes("overflowed with a borrowed window"),
			),
		).toHaveLength(1);
		expect(readUnknownWindowFallback(db, "p1", "alpha-1")).toBe(true);
	});

	test("an overflow fallback is scoped to the provider and normalized model", async () => {
		const { ctx, db, registry } = await harness();
		await registry["model.request"](row("s3"));
		await registry.retry(overflow("s3"));

		expect(readUnknownWindowFallback(db, "p1", "alpha-1")).toBe(true);
		expect(readUnknownWindowFallback(db, "p1", "ALPHA-1")).toBe(true);
		expect(readUnknownWindowFallback(db, "p2", "alpha-1")).toBe(false);
		expect(readUnknownWindowFallback(db, "p1", "alpha-2")).toBe(false);

		invalidateCatalog();
		expect(await familyTarget(ctx, db, "p2")).toMatchObject({
			context: 1_048_000,
			contextSource: "published",
		});
	});
});
