import { Database } from "bun:sqlite";
import { beforeEach, describe, expect, test } from "bun:test";

import { saveAccount, setAccountEnabled } from "../core/accounts";
import { saveChain } from "../core/chains";
import {
	clearUnknownWindowFallback,
	readUnknownWindowFallback,
	readUnknownWindowSize,
	setUnknownWindowMode,
	setUnknownWindowSize,
	writeUnknownWindowFallback,
} from "../core/context";
import { migrate } from "../core/schema";
import {
	invalidateCatalog,
	loadCatalog,
	refreshBalancerProvider,
	registerBalancerProvider,
	resolveChain,
} from "../server/connectors";
import {
	invalidateRemoteModels,
	refreshRemoteModels,
} from "../server/remote-models";

const PACKAGE = "@opencode/ai/providers/openai-compatible";

function freshDb() {
	const db = new Database(":memory:");
	migrate(db);
	saveAccount(db, "p1", "a", { key: "k1", type: "api" });
	saveAccount(db, "p2", "a", { key: "k2", type: "api" });
	return db;
}

function model(
	providerID: string,
	modelID: string,
	name: string,
	limit?: { context: number; output?: number },
) {
	return {
		enabled: true,
		limit: limit
			? { context: limit.context, output: limit.output ?? 4096 }
			: undefined,
		modelID,
		name,
		package: PACKAGE,
		providerID,
		settings: { baseURL: `https://${providerID}.invalid/v1` },
		type: "chat",
	};
}

function ctxWith(data: unknown[]) {
	return { model: { list: async () => ({ data }) } } as never;
}

const twoConnectors = [
	model("p1", "deepseek-v4.1-flash", "DeepSeek V4.1 Flash", {
		context: 1_000_000,
		output: 384_000,
	}),
	model("p2", "deepseek-v4.1-flash", "DeepSeek V4.1 Flash", {
		context: 200_000,
		output: 32_000,
	}),
];

beforeEach(() => {
	invalidateCatalog();
	// The provider catalogue is cached for ten minutes across the whole process,
	// so one test's feed answer would otherwise stand in for another's.
	invalidateRemoteModels();
});

describe("catalog rows", () => {
	test("a stored chain replaces the automatic route order", async () => {
		const db = freshDb();
		saveChain(db, {
			familyKey: "deepseek-v4.1-flash",
			label: "DeepSeek V4.1 Flash",
			package: PACKAGE,
			targets: [
				{
					baseURL: "https://p2.invalid/v1",
					modelID: "deepseek-v4.1-flash",
					providerID: "p2",
				},
				{
					baseURL: "https://p1.invalid/v1",
					modelID: "deepseek-v4.1-flash",
					providerID: "p1",
				},
			],
		});

		const catalog = await loadCatalog(ctxWith(twoConnectors), db);
		const family = catalog.families.find(
			(entry) => entry.key === "deepseek-v4.1-flash",
		);
		expect(family?.stored).toBe(true);
		expect(resolveChain(db, family!).map((route) => route.providerID)).toEqual([
			"p2",
			"p1",
		]);
	});

	test("a stored chain with no catalog family still yields a row", async () => {
		const db = freshDb();
		saveChain(db, {
			familyKey: "withdrawn-model",
			label: "Withdrawn Model",
			package: PACKAGE,
			targets: [
				{ baseURL: "https://p1.invalid/v1", modelID: "gone", providerID: "p1" },
			],
		});

		const catalog = await loadCatalog(ctxWith(twoConnectors), db);
		const family = catalog.families.find(
			(entry) => entry.key === "withdrawn-model",
		);
		expect(family?.name).toBe("Withdrawn Model");
		expect(resolveChain(db, family!).map((route) => route.modelID)).toEqual([
			"gone",
		]);
	});

	test("a stored chain with zero targets is ignored", async () => {
		const db = freshDb();
		db.query(
			`INSERT INTO model_chains (family_key, label, package, updated_at)
             VALUES (?, ?, ?, ?)`,
		).run("empty-row", "Empty", PACKAGE, Date.now());

		const catalog = await loadCatalog(ctxWith(twoConnectors), db);
		expect(catalog.families.some((family) => family.key === "empty-row")).toBe(
			false,
		);
	});

	test("a route carries the free spelling a credential may be pointed at", async () => {
		const db = freshDb();
		const catalog = await loadCatalog(
			ctxWith([
				model("p1", "deepseek-v4.1-flash", "DeepSeek V4.1 Flash", {
					context: 1_000_000,
					output: 384_000,
				}),
				model("p1", "deepseek-v4.1-flash-free", "DeepSeek V4.1 Flash", {
					context: 200_000,
					output: 32_000,
				}),
				model("p2", "deepseek-v4.1-flash", "DeepSeek V4.1 Flash", {
					context: 1_000_000,
					output: 384_000,
				}),
			]),
			db,
		);
		const family = catalog.families.find(
			(entry) => entry.key === "deepseek-v4.1-flash",
		);
		const p1 = family?.targets.find((route) => route.providerID === "p1");

		// Whether the free spelling is sent is a per-credential decision, so the
		// route is the model it names and carries the free one beside it. A
		// credential told to spend nothing gets the variant, whose window is what
		// the compaction share is then clamped by.
		expect(p1?.modelID).toBe("deepseek-v4.1-flash");
		expect(p1?.context).toBe(1_000_000);
		expect(p1?.freeVariant?.modelID).toBe("deepseek-v4.1-flash-free");
		expect(p1?.freeVariant?.context).toBe(200_000);
		expect(p1?.freeVariant?.output).toBe(32_000);
	});

	test("a catalogue route carries the host's free spelling too", async () => {
		const db = freshDb();
		// `p2` declares a free spelling in the host list, while its paid spelling
		// arrives only through the provider's `/models` feed. The remote route
		// must still carry the free sibling so a free-only credential on `p2`
		// can serve the row instead of silently skipping the target.
		const host = [
			model("p1", "deepseek-v4.1-flash", "DeepSeek V4.1 Flash", {
				context: 1_000_000,
				output: 384_000,
			}),
			model("p2", "deepseek-v4.1-flash-free", "DeepSeek V4.1 Flash", {
				context: 200_000,
				output: 32_000,
			}),
		];
		await warm(
			db,
			{
				"https://p2.invalid/v1": [
					{
						context_length: 1_000_000,
						id: "deepseek-v4.1-flash",
						name: "DeepSeek V4.1 Flash",
					},
				],
			},
			["p2"],
		);
		invalidateCatalog();
		const catalog = await loadCatalog(ctxWith(host), db);
		const family = catalog.families.find(
			(entry) => entry.key === "deepseek-v4.1-flash",
		);
		const p2 = family?.targets.find((route) => route.providerID === "p2");
		expect(p2?.modelID).toBe("deepseek-v4.1-flash");
		expect(p2?.freeVariant?.modelID).toBe("deepseek-v4.1-flash-free");
		expect(p2?.freeVariant?.context).toBe(200_000);
		expect(p2?.freeVariant?.output).toBe(32_000);
	});

	test("a stored chain target carries its free spelling too", async () => {
		const db = freshDb();
		saveChain(db, {
			familyKey: "deepseek-v4.1-flash",
			label: "DeepSeek V4.1 Flash",
			package: PACKAGE,
			targets: [
				{
					baseURL: "https://p1.invalid/v1",
					modelID: "deepseek-v4.1-flash",
					providerID: "p1",
				},
			],
		});
		const catalog = await loadCatalog(
			ctxWith([
				model("p1", "deepseek-v4.1-flash", "DeepSeek V4.1 Flash", {
					context: 1_000_000,
					output: 384_000,
				}),
				model("p1", "deepseek-v4.1-flash-free", "DeepSeek V4.1 Flash", {
					context: 200_000,
					output: 32_000,
				}),
			]),
			db,
		);
		const family = catalog.families.find(
			(entry) => entry.key === "deepseek-v4.1-flash",
		);

		expect(family?.targets[0]?.context).toBe(1_000_000);
		expect(family?.targets[0]?.freeVariant?.modelID).toBe(
			"deepseek-v4.1-flash-free",
		);
		expect(family?.targets[0]?.freeVariant?.context).toBe(200_000);
	});

	test("two spellings of one version share a row", async () => {
		const db = freshDb();
		const catalog = await loadCatalog(
			ctxWith([
				model("p1", "claude-fable-5-2", "Claude Fable 5.2"),
				// cline-pass and open-design spell it with a dot; the picker showed
				// both as `Claude Fable 5.2`, and the model could not fail over
				// between the two halves of itself.
				model("p2", "anthropic/claude-fable-5.2", "Claude Fable 5.2"),
			]),
			db,
		);

		const rows = catalog.families.filter((family) =>
			family.name.startsWith("Claude Fable 5.2"),
		);
		expect(rows).toHaveLength(1);
		expect(rows[0]?.targets.map((route) => route.providerID).sort()).toEqual([
			"p1",
			"p2",
		]);
	});

	test("a label shared across id spellings is one row", async () => {
		const db = freshDb();
		const catalog = await loadCatalog(
			ctxWith([
				// The same model, one provider pinning the version the other
				// leaves off. Both call it `Muse Wonder`, so two rows gave the
				// picker two identical entries and neither could fail over.
				model("p1", "meta/muse-wonder-1.0", "Muse Wonder"),
				model("p2", "muse-wonder", "Muse Wonder"),
			]),
			db,
		);

		const rows = catalog.families.filter((family) =>
			family.name.startsWith("Muse Wonder"),
		);
		expect(rows).toHaveLength(1);
		expect(rows[0]?.targets.map((route) => route.providerID).sort()).toEqual([
			"p1",
			"p2",
		]);
	});

	test("a price marker is never merged away by a matching label", async () => {
		const db = freshDb();
		const catalog = await loadCatalog(
			ctxWith([
				// `hy3-paid` and `hy3` may well be the same weights, but one says
				// it bills and the other does not. Merging them would let a free
				// row spend, so they stay apart and are told apart by their labels
				// instead of both reading `Hy3`.
				model("p1", "hy3", "Hy3"),
				model("p2", "tencent/hy3-paid", "Hy3"),
			]),
			db,
		);

		const rows = catalog.families.filter((family) =>
			family.name.startsWith("Hy3"),
		);
		expect(rows).toHaveLength(2);
		expect(new Set(rows.map((row) => row.name)).size).toBe(2);
		expect(rows.map((row) => row.name).sort()).toEqual(["Hy3", "Hy3 (paid)"]);
	});

	test("a stored target keeps its own baseURL", async () => {
		const db = freshDb();
		saveChain(db, {
			familyKey: "deepseek-v4.1-flash",
			label: "DeepSeek V4.1 Flash",
			package: PACKAGE,
			targets: [
				{
					baseURL: "https://mirror.invalid/v1/",
					modelID: "deepseek-v4.1-flash",
					providerID: "p1",
				},
			],
		});

		const catalog = await loadCatalog(ctxWith(twoConnectors), db);
		const family = catalog.families.find(
			(entry) => entry.key === "deepseek-v4.1-flash",
		);
		expect(resolveChain(db, family!)[0]?.baseURL).toBe(
			"https://mirror.invalid/v1",
		);
	});
});

describe("provider registration", () => {
	test("a row with no source model still has the fields the host sorts on", async () => {
		const db = freshDb();
		saveChain(db, {
			familyKey: "withdrawn-model",
			label: "Withdrawn Model",
			package: PACKAGE,
			targets: [
				{ baseURL: "https://p1.invalid/v1", modelID: "gone", providerID: "p1" },
			],
		});

		let added: {
			id?: string;
			time?: { released: number };
			cost?: unknown[];
		}[] = [];
		const ctx = {
			model: { list: async () => ({ data: twoConnectors }) },
			provider: {
				transform: async (
					fn: (editor: { add: (value: { models: unknown[] }) => void }) => void,
				) => {
					fn({
						add: (value) => {
							added = value.models as typeof added;
						},
					});
				},
			},
		} as never;

		await registerBalancerProvider({
			ctx,
			db,
		});

		const row = added.find((entry) => entry.id === "withdrawn-model");
		expect(row).toBeDefined();
		expect(typeof row?.time?.released).toBe("number");
		expect(Array.isArray(row?.cost)).toBe(true);
	});

	test("a row declares one thinking ladder merged from every target", async () => {
		const db = freshDb();
		const withVariants = (
			providerID: string,
			variants: { id: string; settings: Record<string, string> }[],
		) => ({
			...model(providerID, "deepseek-v4.1-flash", "DeepSeek V4.1 Flash", {
				context: 200_000,
			}),
			variants,
		});

		let added: { id?: string; variants?: { id: string }[] }[] = [];
		const ctx = {
			model: {
				list: async () => ({
					data: [
						// The two shapes the real connectors return: three rungs
						// with a middle, four with a `none` and a `max`.
						withVariants("p1", [
							{ id: "low", settings: { reasoningEffort: "low" } },
							{ id: "medium", settings: { reasoningEffort: "medium" } },
							{ id: "high", settings: { reasoningEffort: "high" } },
						]),
						withVariants("p2", [
							{ id: "none", settings: { reasoningEffort: "none" } },
							{ id: "low", settings: { reasoningEffort: "low" } },
							{ id: "high", settings: { reasoningEffort: "high" } },
							{ id: "max", settings: { reasoningEffort: "max" } },
						]),
					],
				}),
			},
			provider: {
				transform: async (
					fn: (editor: { add: (value: { models: unknown[] }) => void }) => void,
				) => {
					fn({
						add: (value) => {
							added = value.models as typeof added;
						},
					});
				},
			},
		} as never;

		await registerBalancerProvider({ ctx, db });

		const row = added.find((entry) => entry.id === "deepseek-v4.1-flash");
		// The picker offers three levels whatever its targets publish; routing
		// folds each onto the target's own ladder, and a target with none gets
		// the level dropped instead of an error.
		expect(row?.variants?.map((variant) => variant.id)).toEqual([
			"low",
			"medium",
			"high",
		]);
	});

	test("every declared model claims the same 1M window", async () => {
		const db = freshDb();
		saveChain(db, {
			familyKey: "deepseek-v4.1-flash",
			label: "DeepSeek V4.1 Flash",
			package: PACKAGE,
			targets: [
				{
					baseURL: "https://p1.invalid/v1",
					modelID: "deepseek-v4.1-flash",
					providerID: "p1",
				},
				{
					baseURL: "https://p2.invalid/v1",
					modelID: "deepseek-v4.1-flash",
					providerID: "p2",
				},
			],
		});

		const host = hostingCtx(twoConnectors);
		await registerBalancerProvider({ ctx: host.ctx, db });

		// The window is not the row's own: the host must be unable to decide
		// when the conversation is trimmed. The output is the smallest any hop
		// can answer, so every target can serve it.
		expect(host.declaredOf("deepseek-v4.1-flash")).toEqual({
			context: 1_000_000,
			output: 32_000,
		});
	});

	test("a declared row always names its type and family", async () => {
		const db = freshDb();
		// A connector that leaves `type` and `family` off its record: the host
		// keeps such a model out of the picker, which is how the open-design
		// rows vanished while the provider was serving.
		const bare = twoConnectors.map((entry) => {
			const { type: _type, ...rest } = entry as Record<string, unknown>;
			return { ...rest, family: undefined };
		});
		const host = hostingCtx(bare);
		await registerBalancerProvider({ ctx: host.ctx, db });

		const row = host.declared("deepseek-v4.1-flash");
		expect(row?.type).toBe("chat");
		expect(row?.family).toBe("deepseek-v4.1-flash");
	});
});

type DeclaredModel = {
	family?: string;
	id: string;
	limit?: { context: number; output?: number };
	package?: string;
	type?: string;
};

/** A host that keeps the provider transform and replays it on reload. */
function hostingCtx(data: unknown[]) {
	let transform: ((editor: Editor) => void) | undefined;
	let models: DeclaredModel[] = [];
	const editor: Editor = {
		add: (input) => {
			models = input.models;
		},
	};
	const ctx = {
		model: { list: async () => ({ data }) },
		provider: {
			reload: async () => {
				models = [];
				transform?.(editor);
			},
			transform: async (callback: (editor: Editor) => void) => {
				transform = callback;
				callback(editor);
				return { dispose: async () => {} };
			},
		},
	} as never;
	return {
		ctx,
		declared: (id: string) => models.find((entry) => entry.id === id),
		declaredOf: (id: string) => models.find((entry) => entry.id === id)?.limit,
	};
}

type Editor = { add: (input: { models: DeclaredModel[] }) => void };

describe("provider re-declaration", () => {
	test("declared Balancer models use the dispatch package", async () => {
		const db = freshDb();
		const host = hostingCtx(twoConnectors);
		// Registration reads remote catalogues when models carry base URLs; keep
		// that read local so a slow DNS resolver cannot timeout the test.
		const original = globalThis.fetch;
		globalThis.fetch = (async () => {
			throw new Error("offline");
		}) as unknown as typeof fetch;
		try {
			await registerBalancerProvider({ ctx: host.ctx, db });
		} finally {
			globalThis.fetch = original;
		}

		const row = host.declared("deepseek-v4.1-flash");
		expect(row).toBeDefined();
		expect(row?.family).toBe("deepseek-v4.1-flash");
		expect(row?.package?.startsWith("file://")).toBe(true);
		expect(row?.package?.endsWith("dispatch-provider.ts")).toBe(true);
	});

	test("a window the provider never published is not the host's placeholder", async () => {
		const db = freshDb();
		// The host fills a default window into every connector it loads, so a
		// model the provider lists without one arrives here looking like a 200k
		// model. It is not: the number is the host's own fallback, and trusting
		// it makes the balancer cut a conversation that the provider can hold —
		// SayGM answered 253k for a 200k-declared model.
		const host = [
			model("p2", "deepseek-v4.1-flash", "DeepSeek V4.1 Flash", {
				context: 200_000,
				output: 32_000,
			}),
		];
		const original = globalThis.fetch;
		globalThis.fetch = (async () =>
			new Response(JSON.stringify({ data: [{ id: "deepseek-v4.1-flash" }] }), {
				headers: { "content-type": "application/json" },
				status: 200,
			})) as unknown as typeof fetch;
		try {
			invalidateRemoteModels();
			// The catalogue read is never awaited by routing, so the first pass
			// starts it and the second one sees the answer.
			await refreshRemoteModels(db, [
				{ baseURL: "https://p2.invalid/v1", providerID: "p2" },
			]);
			invalidateCatalog();
			const catalog = await loadCatalog(ctxWith(host), db);
			const family = catalog.families.find(
				(entry) => entry.key === "deepseek-v4.1-flash",
			);
			const route = family?.targets.find(
				(target) => target.providerID === "p2",
			);
			expect(route?.context).toBeUndefined();
		} finally {
			globalThis.fetch = original;
		}
	});

	test("a window the provider did publish still wins", async () => {
		const db = freshDb();
		const host = [
			model("p2", "deepseek-v4.1-flash", "DeepSeek V4.1 Flash", {
				context: 200_000,
				output: 32_000,
			}),
		];
		const original = globalThis.fetch;
		globalThis.fetch = (async () =>
			new Response(
				JSON.stringify({
					data: [{ context_length: 1048000, id: "deepseek-v4.1-flash" }],
				}),
				{ headers: { "content-type": "application/json" }, status: 200 },
			)) as unknown as typeof fetch;
		try {
			invalidateRemoteModels();
			await refreshRemoteModels(db, [
				{ baseURL: "https://p2.invalid/v1", providerID: "p2" },
			]);
			invalidateCatalog();
			const catalog = await loadCatalog(ctxWith(host), db);
			const family = catalog.families.find(
				(entry) => entry.key === "deepseek-v4.1-flash",
			);
			const route = family?.targets.find(
				(target) => target.providerID === "p2",
			);
			expect(route?.context).toBe(1_048_000);
		} finally {
			globalThis.fetch = original;
		}
	});

	test("a provider with no catalogue at all keeps its declared window", async () => {
		const db = freshDb();
		const host = [
			model("p2", "deepseek-v4.1-flash", "DeepSeek V4.1 Flash", {
				context: 200_000,
				output: 32_000,
			}),
		];
		const original = globalThis.fetch;
		globalThis.fetch = (async () =>
			new Response("nope", { status: 404 })) as unknown as typeof fetch;
		try {
			invalidateRemoteModels();
			await refreshRemoteModels(db, [
				{ baseURL: "https://p2.invalid/v1", providerID: "p2" },
			]);
			invalidateCatalog();
			const catalog = await loadCatalog(ctxWith(host), db);
			const family = catalog.families.find(
				(entry) => entry.key === "deepseek-v4.1-flash",
			);
			const route = family?.targets.find(
				(target) => target.providerID === "p2",
			);
			expect(route?.context).toBe(200_000);
		} finally {
			globalThis.fetch = original;
		}
	});

	test("a credential switched off for routing still reads the catalogue", async () => {
		// Switching a provider off is a routing decision, not a deleted key. It
		// must not also switch the provider back to the hardcoded list in
		// `opencode.json`: with every other provider disabled, that is the whole
		// difference between the provider's own catalogue and a stale snapshot.
		const db = freshDb();
		setAccountEnabled(db, "p2", "a", false);

		const original = globalThis.fetch;
		let sent: RequestInit | undefined;
		globalThis.fetch = (async (_url: string, init: RequestInit) => {
			sent = init;
			return new Response(JSON.stringify({ data: [{ id: "fresh" }] }), {
				headers: { "content-type": "application/json" },
				status: 200,
			});
		}) as unknown as typeof fetch;
		try {
			invalidateRemoteModels();
			await refreshRemoteModels(db, [
				{ baseURL: "https://p2.invalid/v1", providerID: "p2" },
			]);

			expect(sent).toBeDefined();
			const headers = sent?.headers as Record<string, string>;
			expect(headers.authorization).toBe("Bearer k2");
			expect(headers["user-agent"]).toContain("opencode-balancer");
		} finally {
			globalThis.fetch = original;
		}
	});

	test("a refreshed provider follows the chain it now has", async () => {
		const db = freshDb();
		const host = hostingCtx(twoConnectors);
		await registerBalancerProvider({
			ctx: host.ctx,
			db,
		});

		// Two targets, so the row can only promise the smaller output; the
		// window is the declared 1M either way.
		expect(host.declaredOf("deepseek-v4.1-flash")).toEqual({
			context: 1_000_000,
			output: 32_000,
		});

		// Narrow the row to the 1M connector alone.
		saveChain(db, {
			familyKey: "deepseek-v4.1-flash",
			label: "DeepSeek V4.1 Flash",
			package: PACKAGE,
			targets: [
				{
					baseURL: "https://p1.invalid/v1",
					modelID: "deepseek-v4.1-flash",
					providerID: "p1",
				},
			],
		});
		await refreshBalancerProvider({
			ctx: host.ctx,
			db,
		});

		// One target left, so the row can promise its larger output.
		expect(host.declaredOf("deepseek-v4.1-flash")).toEqual({
			context: 1_000_000,
			output: 384_000,
		});
	});
});

/**
 * A host that describes its providers separately from their models, which is
 * what makes a provider with no `opencode.json` models visible at all.
 */
function hostWith(
	providers: Array<{
		baseURL: string;
		id: string;
		name?: string;
		package?: string;
	}>,
	data: unknown[],
) {
	return {
		model: { list: async () => ({ data }) },
		provider: {
			list: async () => ({
				data: providers.map((provider) => ({
					id: provider.id,
					name: provider.name,
					package: provider.package ?? PACKAGE,
					settings: { baseURL: provider.baseURL },
				})),
			}),
		},
	} as never;
}

/** One answer per provider base URL, the way their `/models` would answer. */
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

describe("a provider described only by its catalogue", () => {
	test("rows exist with no declared models at all", async () => {
		const db = freshDb();
		await warm(
			db,
			{
				"https://p1.invalid/v1": [{ context_length: 500_000, id: "alpha-1" }],
			},
			["p1"],
		);
		invalidateCatalog();
		const catalog = await loadCatalog(
			hostWith([{ baseURL: "https://p1.invalid/v1", id: "p1" }], []),
			db,
		);
		const family = catalog.families.find((entry) => entry.key === "alpha-1");
		expect(family?.targets.map((target) => target.providerID)).toEqual(["p1"]);
		expect(family?.targets[0].context).toBe(500_000);
		expect(family?.targets[0].contextSource).toBe("published");
	});

	test("a model that answers only on /messages picks the Anthropic package", async () => {
		const db = freshDb();
		await warm(
			db,
			{
				"https://p1.invalid/v1": [
					{
						id: "claude-speaker",
						supported_endpoints: ["/messages"],
					},
					{
						id: "open-speaker",
						supported_endpoints: ["/chat/completions", "/responses"],
					},
				],
			},
			["p1"],
		);
		invalidateCatalog();
		const catalog = await loadCatalog(
			hostWith([{ baseURL: "https://p1.invalid/v1", id: "p1" }], []),
			db,
		);
		const claude = catalog.families.find(
			(entry) => entry.targets[0]?.modelID === "claude-speaker",
		);
		const open = catalog.families.find(
			(entry) => entry.targets[0]?.modelID === "open-speaker",
		);
		expect(claude?.package).toBe("@opencode/ai/providers/anthropic-compatible");
		expect(open?.package).toBe(PACKAGE);
	});
});

describe("where a target's window came from", () => {
	test("a declared limit says so", async () => {
		const db = freshDb();
		const host = [
			model("p1", "deepseek-v4.1-flash", "DeepSeek V4.1 Flash", {
				context: 200_000,
			}),
		];
		invalidateCatalog();
		const catalog = await loadCatalog(ctxWith(host), db);
		const route = catalog.families[0]?.targets.find(
			(target) => target.providerID === "p1",
		);
		expect(route?.contextSource).toBe("declared");
	});

	test("a provider that publishes no window leaves it unknown", async () => {
		const db = freshDb();
		await warm(
			db,
			{ "https://p1.invalid/v1": [{ id: "deepseek-v4.1-flash" }] },
			["p1"],
		);
		invalidateCatalog();
		const catalog = await loadCatalog(
			hostWith([{ baseURL: "https://p1.invalid/v1", id: "p1" }], []),
			db,
		);
		const route = catalog.families[0]?.targets[0];
		expect(route?.context).toBeUndefined();
		expect(route?.contextSource).toBe("unknown");
	});
});

describe("borrowing a window from an identical model", () => {
	const providers = [
		{ baseURL: "https://p1.invalid/v1", id: "p1" },
		{ baseURL: "https://p2.invalid/v1", id: "p2" },
	];
	const fourProviders = [
		...providers,
		{ baseURL: "https://p3.invalid/v1", id: "p3" },
		{ baseURL: "https://p4.invalid/v1", id: "p4" },
	];

	function hostOf(ids: readonly string[]) {
		return hostWith(
			ids.map((id) => ({ baseURL: `https://${id}.invalid/v1`, id })),
			[],
		);
	}

	function borrowed(catalog: {
		families: readonly { key: string; targets: readonly unknown[] }[];
	}) {
		const family =
			catalog.families.find((entry) => entry.key === "deepseek-v4.1-flash") ??
			catalog.families[0];
		const targets = family?.targets as readonly {
			assumedFrom?: string;
			context?: number;
			contextSource?: string;
			modelID: string;
			providerID: string;
		}[];
		return targets?.find((target) => target.providerID === "p1");
	}

	async function consensusSides(db: Database) {
		saveAccount(db, "p3", "a", { key: "k3", type: "api" });
		saveAccount(db, "p4", "a", { key: "k4", type: "api" });
		await warm(
			db,
			{
				"https://p1.invalid/v1": [{ id: "deepseek-v4.1-flash" }],
				"https://p2.invalid/v1": [
					{ context_length: 1_048_000, id: "deepseek-v4.1-flash" },
				],
				"https://p3.invalid/v1": [
					{ context_length: 1_048_000, id: "deepseek-v4.1-flash" },
				],
				"https://p4.invalid/v1": [
					{ context_length: 200_000, id: "deepseek-v4.1-flash" },
				],
			},
			["p1", "p2", "p3", "p4"],
		);
	}

	test("auto consensus picks the value most providers publish", async () => {
		const db = freshDb();
		// A store written by the per-provider switch version may still hold an
		// off key; it must not change the global default.
		db.query(
			"INSERT INTO settings (key, value) VALUES ('assume_windows:p1', '0')",
		).run();
		await consensusSides(db);
		invalidateCatalog();
		const catalog = await loadCatalog(hostOf(["p1", "p2", "p3", "p4"]), db);
		expect(borrowed(catalog)).toMatchObject({
			assumedFrom: "p2",
			context: 1_048_000,
			contextSource: "assumed",
		});
	});

	test("auto consensus tie falls to the smallest published value", async () => {
		const db = freshDb();
		saveAccount(db, "p3", "a", { key: "k3", type: "api" });
		await warm(
			db,
			{
				"https://p1.invalid/v1": [{ id: "deepseek-v4.1-flash" }],
				"https://p2.invalid/v1": [
					{ context_length: 1_048_000, id: "deepseek-v4.1-flash" },
				],
				"https://p3.invalid/v1": [
					{ context_length: 1_000_000, id: "deepseek-v4.1-flash" },
				],
			},
			["p1", "p2", "p3"],
		);
		invalidateCatalog();
		const catalog = await loadCatalog(hostOf(["p1", "p2", "p3"]), db);
		expect(borrowed(catalog)).toMatchObject({
			assumedFrom: "p3",
			context: 1_000_000,
		});
	});

	test("no matching published value leaves the window unknown in every borrowing mode", async () => {
		for (const mode of ["auto", "largest", "smallest"] as const) {
			const db = freshDb();
			setUnknownWindowMode(db, mode);
			await warm(
				db,
				{
					"https://p1.invalid/v1": [{ id: "deepseek-v4.1-flash" }],
					"https://p2.invalid/v1": [
						{ context_length: 900_000, id: "other-model" },
						{ context_length: 999_000, id: "deepseek-v4.1-flash-free" },
					],
				},
				["p1", "p2"],
			);
			invalidateCatalog();
			const target = borrowed(
				await loadCatalog(
					hostWith(
						[...providers, { baseURL: "https://p3.invalid/v1", id: "p3" }],
						[
							model("p1", "deepseek-v4.1-flash", "DeepSeek V4.1 Flash"),
							model("p2", "other-model", "Other Model"),
						],
					),
					db,
				),
			);
			expect(target?.context).toBeUndefined();
			expect(target?.contextSource).toBe("unknown");
		}
	});

	test("largest borrows the largest published value and smallest the smallest", async () => {
		const db = freshDb();
		saveAccount(db, "p3", "a", { key: "k3", type: "api" });
		await warm(
			db,
			{
				"https://p1.invalid/v1": [{ id: "deepseek-v4.1-flash" }],
				"https://p2.invalid/v1": [
					{ context_length: 1_048_000, id: "deepseek-v4.1-flash" },
				],
				"https://p3.invalid/v1": [
					{ context_length: 1_000_000, id: "deepseek-v4.1-flash" },
				],
			},
			["p1", "p2", "p3"],
		);
		setUnknownWindowMode(db, "largest");
		invalidateCatalog();
		expect(
			borrowed(await loadCatalog(hostOf(["p1", "p2", "p3"]), db)),
		).toMatchObject({ assumedFrom: "p2", context: 1_048_000 });

		setUnknownWindowMode(db, "smallest");
		invalidateCatalog();
		expect(
			borrowed(await loadCatalog(hostOf(["p1", "p2", "p3"]), db)),
		).toMatchObject({ assumedFrom: "p3", context: 1_000_000 });
	});

	test("manual still applies one size and custom size is ignored by borrow modes", async () => {
		const db = freshDb();
		saveAccount(db, "p3", "a", { key: "k3", type: "api" });
		await warm(
			db,
			{
				"https://p1.invalid/v1": [{ id: "deepseek-v4.1-flash" }],
				"https://p2.invalid/v1": [
					{ context_length: 1_048_000, id: "deepseek-v4.1-flash" },
				],
				"https://p3.invalid/v1": [
					{ context_length: 1_000_000, id: "deepseek-v4.1-flash" },
				],
			},
			["p1", "p2", "p3"],
		);
		setUnknownWindowSize(db, "128");
		for (const mode of ["largest", "smallest", "auto"] as const) {
			setUnknownWindowMode(db, mode);
			invalidateCatalog();
			const target = borrowed(
				await loadCatalog(hostOf(["p1", "p2", "p3"]), db),
			);
			expect(target?.contextSource).toBe("assumed");
			expect(target?.context).not.toBe(128_000);
		}
		setUnknownWindowMode(db, "manual");
		invalidateCatalog();
		const manual = borrowed(await loadCatalog(hostOf(["p1", "p2", "p3"]), db));
		expect(manual?.context).toBe(128_000);
		expect(manual?.contextSource).toBe("manual");
		expect(readUnknownWindowSize(db)).toBe("128");
	});

	test("declared host placeholders are not borrowing evidence", async () => {
		for (const mode of ["auto", "largest", "smallest"] as const) {
			const db = freshDb();
			setUnknownWindowMode(db, mode);
			invalidateCatalog();
			const catalog = await loadCatalog(
				ctxWith([
					model("p1", "deepseek-v4.1-flash", "DeepSeek V4.1 Flash"),
					model("p2", "deepseek-v4.1-flash", "DeepSeek V4.1 Flash", {
						context: 200_000,
					}),
				]),
				db,
			);
			const target = borrowed(catalog);
			expect(target?.context).toBeUndefined();
			expect(target?.contextSource).toBe("unknown");
			const declared = catalog.families[0]?.targets.find(
				(entry) => entry.providerID === "p2",
			);
			expect(declared?.contextSource).toBe("declared");
		}
	});

	test("free-tagged IDs neither lend nor borrow", async () => {
		const label = "DeepSeek V4.1 Flash";
		// (a) The free spelling on p1 is not a borrower.
		const freeBorrower = freshDb();
		saveChain(freeBorrower, {
			familyKey: "deepseek-v4.1-flash",
			label,
			package: PACKAGE,
			targets: [
				{
					baseURL: "https://p1.invalid/v1",
					modelID: "deepseek-v4.1-flash-free",
					providerID: "p1",
				},
				{
					baseURL: "https://p2.invalid/v1",
					modelID: "deepseek-v4.1-flash",
					providerID: "p2",
				},
			],
		});
		await warm(
			freeBorrower,
			{
				"https://p1.invalid/v1": [{ id: "deepseek-v4.1-flash-free" }],
				"https://p2.invalid/v1": [
					{ context_length: 1_000_000, id: "deepseek-v4.1-flash" },
				],
			},
			["p1", "p2"],
		);
		invalidateCatalog();
		expect(
			borrowed(await loadCatalog(hostOf(["p1", "p2"]), freeBorrower)),
		).toMatchObject({ context: undefined, contextSource: "unknown" });

		// (b) A free spelling on p2 is not a lender.
		const freeLender = freshDb();
		saveChain(freeLender, {
			familyKey: "deepseek-v4.1-flash",
			label,
			package: PACKAGE,
			targets: [
				{
					baseURL: "https://p1.invalid/v1",
					modelID: "deepseek-v4.1-flash",
					providerID: "p1",
				},
				{
					baseURL: "https://p2.invalid/v1",
					modelID: "deepseek-v4.1-flash-free",
					providerID: "p2",
				},
			],
		});
		await warm(
			freeLender,
			{
				"https://p1.invalid/v1": [{ id: "deepseek-v4.1-flash" }],
				"https://p2.invalid/v1": [
					{ context_length: 1_000_000, id: "deepseek-v4.1-flash-free" },
				],
			},
			["p1", "p2"],
		);
		invalidateCatalog();
		expect(
			borrowed(await loadCatalog(hostOf(["p1", "p2"]), freeLender)),
		).toMatchObject({ context: undefined, contextSource: "unknown" });
	});

	test("assumedFrom is deterministic across provider order for every borrowing mode", async () => {
		const db = freshDb();
		saveAccount(db, "p3", "a", { key: "k3", type: "api" });
		await warm(
			db,
			{
				"https://p1.invalid/v1": [{ id: "deepseek-v4.1-flash" }],
				"https://p2.invalid/v1": [
					{ context_length: 1_000_000, id: "deepseek-v4.1-flash" },
				],
				"https://p3.invalid/v1": [
					{ context_length: 1_000_000, id: "deepseek-v4.1-flash" },
				],
			},
			["p1", "p2", "p3"],
		);
		for (const mode of ["auto", "largest", "smallest"] as const) {
			setUnknownWindowMode(db, mode);
			invalidateCatalog();
			expect(
				borrowed(await loadCatalog(hostOf(["p1", "p2", "p3"]), db)),
			).toMatchObject({ assumedFrom: "p2", context: 1_000_000 });
			invalidateCatalog();
			expect(
				borrowed(await loadCatalog(hostOf(["p3", "p2", "p1"]), db)),
			).toMatchObject({ assumedFrom: "p2", context: 1_000_000 });
		}
	});

	test("a stored fallback makes auto borrow the smallest published value", async () => {
		const db = freshDb();
		await consensusSides(db);
		invalidateCatalog();
		expect(
			borrowed(await loadCatalog(hostOf(["p1", "p2", "p3", "p4"]), db)),
		).toMatchObject({ assumedFrom: "p2", context: 1_048_000 });

		writeUnknownWindowFallback(db, "p1", "deepseek-v4.1-flash");
		invalidateCatalog();
		expect(
			borrowed(await loadCatalog(hostOf(["p1", "p2", "p3", "p4"]), db)),
		).toMatchObject({ assumedFrom: "p4", context: 200_000 });
	});

	test("fallback and custom size survive mode switches but only apply in their own mode", async () => {
		const db = freshDb();
		await consensusSides(db);
		writeUnknownWindowFallback(db, "p1", "deepseek-v4.1-flash");
		setUnknownWindowSize(db, "128");

		setUnknownWindowMode(db, "largest");
		invalidateCatalog();
		expect(
			borrowed(await loadCatalog(hostOf(["p1", "p2", "p3", "p4"]), db)),
		).toMatchObject({ assumedFrom: "p2", context: 1_048_000 });
		expect(readUnknownWindowFallback(db, "p1", "deepseek-v4.1-flash")).toBe(
			true,
		);

		setUnknownWindowMode(db, "smallest");
		invalidateCatalog();
		expect(
			borrowed(await loadCatalog(hostOf(["p1", "p2", "p3", "p4"]), db)),
		).toMatchObject({ assumedFrom: "p4", context: 200_000 });

		setUnknownWindowMode(db, "manual");
		invalidateCatalog();
		expect(
			borrowed(await loadCatalog(hostOf(["p1", "p2", "p3", "p4"]), db)),
		).toMatchObject({ context: 128_000, contextSource: "manual" });

		setUnknownWindowMode(db, "auto");
		invalidateCatalog();
		expect(
			borrowed(await loadCatalog(hostOf(["p1", "p2", "p3", "p4"]), db)),
		).toMatchObject({ assumedFrom: "p4", context: 200_000 });
		expect(readUnknownWindowSize(db)).toBe("128");
	});

	test("a fallback with no matching published value leaves the window unknown and survives, and clearing it restores consensus", async () => {
		const db = freshDb();
		await consensusSides(db);
		writeUnknownWindowFallback(db, "p1", "deepseek-v4.1-flash");
		invalidateCatalog();
		expect(
			borrowed(await loadCatalog(hostOf(["p1", "p2", "p3", "p4"]), db)),
		).toMatchObject({ assumedFrom: "p4", context: 200_000 });

		await warm(
			db,
			{
				"https://p1.invalid/v1": [{ id: "deepseek-v4.1-flash" }],
				"https://p2.invalid/v1": [{ id: "other-model" }],
				"https://p3.invalid/v1": [{ id: "other-model" }],
				"https://p4.invalid/v1": [{ id: "other-model" }],
			},
			["p1", "p2", "p3", "p4"],
		);
		invalidateCatalog();
		expect(
			borrowed(await loadCatalog(hostOf(["p1", "p2", "p3", "p4"]), db)),
		).toMatchObject({ context: undefined, contextSource: "unknown" });
		expect(readUnknownWindowFallback(db, "p1", "deepseek-v4.1-flash")).toBe(
			true,
		);

		await consensusSides(db);
		invalidateCatalog();
		expect(
			borrowed(await loadCatalog(hostOf(["p1", "p2", "p3", "p4"]), db)),
		).toMatchObject({ assumedFrom: "p4", context: 200_000 });

		clearUnknownWindowFallback(db, "p1", "deepseek-v4.1-flash");
		invalidateCatalog();
		expect(
			borrowed(await loadCatalog(hostOf(["p1", "p2", "p3", "p4"]), db)),
		).toMatchObject({ assumedFrom: "p2", context: 1_048_000 });
		expect(readUnknownWindowFallback(db, "p1", "deepseek-v4.1-flash")).toBe(
			false,
		);
	});

	test("a published window retires the fallback while free or other-model publications do not", async () => {
		const db = freshDb();
		const label = "DeepSeek V4.1 Flash";
		const target = (providerID: string) => ({
			baseURL: `https://${providerID}.invalid/v1`,
			modelID: "deepseek-v4.1-flash",
			providerID,
		});
		saveAccount(db, "p3", "a", { key: "k3", type: "api" });
		saveAccount(db, "p4", "a", { key: "k4", type: "api" });
		saveChain(db, {
			familyKey: "deepseek-v4.1-flash",
			label,
			package: PACKAGE,
			targets: ["p1", "p2", "p3", "p4"].map(target),
		});
		writeUnknownWindowFallback(db, "p1", "deepseek-v4.1-flash");
		await warm(
			db,
			{
				"https://p1.invalid/v1": [{ id: "deepseek-v4.1-flash" }],
				"https://p2.invalid/v1": [
					{ context_length: 1_048_000, id: "deepseek-v4.1-flash" },
				],
				"https://p3.invalid/v1": [
					{ context_length: 1_048_000, id: "deepseek-v4.1-flash" },
				],
				"https://p4.invalid/v1": [
					{ context_length: 200_000, id: "deepseek-v4.1-flash" },
				],
			},
			["p1", "p2", "p3", "p4"],
		);
		invalidateCatalog();
		expect(
			borrowed(await loadCatalog(hostOf(["p1", "p2", "p3", "p4"]), db)),
		).toMatchObject({ assumedFrom: "p4", context: 200_000 });
		expect(readUnknownWindowFallback(db, "p1", "deepseek-v4.1-flash")).toBe(
			true,
		);

		// A free spelling is a different deal: it neither replaces the paid
		// target nor clears the fallback learned for it.
		await warm(
			db,
			{
				"https://p1.invalid/v1": [
					{ context_length: 999_000, id: "deepseek-v4.1-flash-free" },
				],
				"https://p2.invalid/v1": [
					{ context_length: 1_048_000, id: "other-model" },
				],
				"https://p3.invalid/v1": [
					{ context_length: 1_048_000, id: "deepseek-v4.1-flash" },
				],
				"https://p4.invalid/v1": [
					{ context_length: 200_000, id: "deepseek-v4.1-flash" },
				],
			},
			["p1", "p2", "p3", "p4"],
		);
		invalidateCatalog();
		expect(
			borrowed(await loadCatalog(hostOf(["p1", "p2", "p3", "p4"]), db)),
		).toMatchObject({ assumedFrom: "p4", context: 200_000 });
		expect(readUnknownWindowFallback(db, "p1", "deepseek-v4.1-flash")).toBe(
			true,
		);

		// The provider's own paid publication is used as-is and retires the
		// learned fallback.
		await warm(
			db,
			{
				"https://p1.invalid/v1": [
					{ context_length: 321_000, id: "deepseek-v4.1-flash" },
				],
				"https://p2.invalid/v1": [
					{ context_length: 1_048_000, id: "other-model" },
				],
				"https://p3.invalid/v1": [
					{ context_length: 1_048_000, id: "deepseek-v4.1-flash" },
				],
				"https://p4.invalid/v1": [
					{ context_length: 200_000, id: "deepseek-v4.1-flash" },
				],
			},
			["p1", "p2", "p3", "p4"],
		);
		invalidateCatalog();
		expect(
			borrowed(await loadCatalog(hostOf(["p1", "p2", "p3", "p4"]), db)),
		).toMatchObject({ context: 321_000, contextSource: "published" });
		expect(readUnknownWindowFallback(db, "p1", "deepseek-v4.1-flash")).toBe(
			false,
		);

		// Losing the publication does not revive the retired fallback.
		await warm(
			db,
			{
				"https://p1.invalid/v1": [{ id: "deepseek-v4.1-flash" }],
				"https://p2.invalid/v1": [
					{ context_length: 1_048_000, id: "deepseek-v4.1-flash" },
				],
				"https://p3.invalid/v1": [
					{ context_length: 1_048_000, id: "deepseek-v4.1-flash" },
				],
				"https://p4.invalid/v1": [
					{ context_length: 200_000, id: "deepseek-v4.1-flash" },
				],
			},
			["p1", "p2", "p3", "p4"],
		);
		invalidateCatalog();
		expect(
			borrowed(await loadCatalog(hostOf(["p1", "p2", "p3", "p4"]), db)),
		).toMatchObject({ assumedFrom: "p2", context: 1_048_000 });
	});

	test("a published window in the merged family retires the fallback", async () => {
		const db = freshDb();
		const label = "DeepSeek V4.1 Flash";
		const anthropic = "@opencode/ai/providers/anthropic-compatible";
		saveAccount(db, "p3", "a", { key: "k3", type: "api" });
		saveAccount(db, "p4", "a", { key: "k4", type: "api" });
		writeUnknownWindowFallback(db, "p1", "deepseek-v4.1-flash");
		const data = [
			model("p1", "deepseek-v4.1-flash", label),
			{
				...model("p1", "deepseek-v4.1-flash", label),
				package: anthropic,
			},
			model("p2", "deepseek-v4.1-flash", label),
			model("p3", "deepseek-v4.1-flash", label),
			model("p4", "deepseek-v4.1-flash", label),
		];
		await warm(
			db,
			{
				"https://p1.invalid/v1": [
					{
						context_length: 321_000,
						endpoints: ["/messages"],
						id: "deepseek-v4.1-flash",
					},
				],
				"https://p2.invalid/v1": [
					{ context_length: 1_048_000, id: "deepseek-v4.1-flash" },
				],
				"https://p3.invalid/v1": [
					{ context_length: 1_048_000, id: "deepseek-v4.1-flash" },
				],
				"https://p4.invalid/v1": [
					{ context_length: 200_000, id: "deepseek-v4.1-flash" },
				],
			},
			["p1", "p2", "p3", "p4"],
		);
		invalidateCatalog();
		const catalog = await loadCatalog(hostWith(fourProviders, data), db);
		// The two spellings are one family now, so the provider's own published
		// window lands on the row that routes and retires the fallback there.
		const family = catalog.families.find(
			(entry) => entry.key === "deepseek-v4.1-flash",
		);
		expect(
			catalog.families.some((entry) =>
				entry.key.startsWith("deepseek-v4.1-flash-"),
			),
		).toBe(false);
		expect(
			family?.targets.find((entry) => entry.providerID === "p1"),
		).toMatchObject({ context: 321_000, contextSource: "published" });
		expect(readUnknownWindowFallback(db, "p1", "deepseek-v4.1-flash")).toBe(
			false,
		);
	});

	test("a tee or free spelling is not the same model", async () => {
		const db = freshDb();
		await warm(
			db,
			{
				"https://p1.invalid/v1": [{ id: "deepseek-v4.1-flash-tee" }],
				"https://p2.invalid/v1": [
					{ context_length: 1_000_000, id: "deepseek-v4.1-flash" },
				],
			},
			["p1", "p2"],
		);
		invalidateCatalog();
		const catalog = await loadCatalog(hostWith(providers, []), db);
		const tee = catalog.families.find((family) =>
			family.targets.some((target) => target.modelID.endsWith("-tee")),
		);
		expect(
			tee?.targets.find((target) => target.providerID === "p1")?.contextSource,
		).toBe("unknown");
	});
});

describe("one model under two billings", () => {
	// A provider can sell the same weights twice: a namespace that bundles many
	// vendors' models draws on a subscription, the vendor's own namespace spends
	// credits. Both spellings drop to one family, so the row has to pick one —
	// and it used to pick whichever the host listed last, which is how a row
	// kept spending credits while a subscription covering it sat unused.
	const both = (order: "bundle-first" | "vendor-first") => {
		const vendor = model(
			"p2",
			"deepseek/deepseek-v4.1-flash",
			"DeepSeek V4.1 Flash",
			{
				context: 200_000,
			},
		);
		const bundle = model(
			"p2",
			"cline-pass/deepseek-v4.1-flash",
			"DeepSeek V4.1 Flash",
			{ context: 200_000 },
		);
		// The bundle hosts other vendors too, which is what marks it as a bundle.
		const others = [
			model("p2", "z-ai/glm-5.3", "GLM-5.3", { context: 200_000 }),
			model("p2", "cline-pass/glm-5.3", "GLM-5.3", { context: 200_000 }),
			model("p2", "moonshotai/kimi-k3", "Kimi K3", { context: 200_000 }),
			model("p2", "cline-pass/kimi-k3", "Kimi K3", { context: 200_000 }),
		];
		return order === "bundle-first"
			? [bundle, vendor, ...others]
			: [vendor, bundle, ...others];
	};

	for (const order of ["bundle-first", "vendor-first"] as const) {
		test(`the subscription spelling is taken, listed ${order}`, async () => {
			const db = freshDb();
			invalidateCatalog();
			invalidateRemoteModels();
			const catalog = await loadCatalog(ctxWith(both(order)), db);
			const row = catalog.families.find(
				(family) => family.key === "deepseek-v4.1-flash",
			);
			expect(row?.targets.map((target) => target.modelID)).toEqual([
				"cline-pass/deepseek-v4.1-flash",
			]);
		});
	}
});

describe("a pay-per-use feed does not invent rows", () => {
	// Cline publishes two catalogues: the models its subscription covers, which
	// are written down in the config, and a pay-per-use feed at `{base}/models`
	// carrying 446 credit-only ids. Reading the feed as rows synthesised a row
	// per credit id, each of which can only ever answer "insufficient credits".
	test("an id only the feed knows is not turned into a row", async () => {
		const db = freshDb();
		invalidateCatalog();
		invalidateRemoteModels();
		const host = [
			model("p2", "cline-pass/deepseek-v4-pro", "DeepSeek V4 Pro", {
				context: 200_000,
			}),
		];
		const original = globalThis.fetch;
		globalThis.fetch = (async () =>
			new Response(
				JSON.stringify({
					data: [
						{ id: "cline-pass/deepseek-v4-pro" },
						// A credits id the config never declares.
						{ id: "z-ai/glm-5.4" },
					],
				}),
				{ headers: { "content-type": "application/json" }, status: 200 },
			)) as unknown as typeof fetch;
		try {
			await refreshRemoteModels(db, [
				{ baseURL: "https://p2.invalid/v1", providerID: "p2" },
			]);

			const catalog = await loadCatalog(ctxWith(host), db);
			const keys = catalog.families.map((family) => family.key);
			expect(keys).toContain("deepseek-v4-pro");
			// The feed's extra id must not exist as a row of its own.
			expect(keys).not.toContain("glm-5.4");
		} finally {
			globalThis.fetch = original;
		}
	});

	test("a model the config declared still gets the feed's window", async () => {
		const db = freshDb();
		invalidateCatalog();
		invalidateRemoteModels();
		const host = [
			model("p2", "cline-pass/deepseek-v4-pro", "DeepSeek V4 Pro", {
				context: 200_000,
			}),
		];
		const original = globalThis.fetch;
		globalThis.fetch = (async () =>
			new Response(
				JSON.stringify({
					data: [
						{
							context_window: 400_000,
							id: "cline-pass/deepseek-v4-pro",
						},
					],
				}),
				{ headers: { "content-type": "application/json" }, status: 200 },
			)) as unknown as typeof fetch;
		try {
			await refreshRemoteModels(db, [
				{ baseURL: "https://p2.invalid/v1", providerID: "p2" },
			]);

			const catalog = await loadCatalog(ctxWith(host), db);
			const family = catalog.families.find(
				(entry) => entry.key === "deepseek-v4-pro",
			);
			const route = family?.targets.find(
				(target) => target.providerID === "p2",
			);
			// Discovery still supplies the window: it is evidence, not a source
			// of new rows.
			expect(route?.context).toBe(400_000);
		} finally {
			globalThis.fetch = original;
		}
	});
});

function ensureAccount(db: Database, providerID: string) {
	saveAccount(db, providerID, "a", {
		key: `k-${providerID}`,
		type: "api",
	});
}

function priced(
	providerID: string,
	modelID: string,
	name: string,
	options: {
		context?: number;
		package?: string;
		free?: boolean;
	} = {},
) {
	const record = {
		...model(
			providerID,
			modelID,
			name,
			options.context ? { context: options.context, output: 4096 } : undefined,
		),
		cost: options.free
			? [{ input: 0, output: 0 }]
			: [{ input: 0.5, output: 1 }],
		package: options.package ?? PACKAGE,
	};
	return record;
}

function familyOf(
	catalog: { families: readonly { key: string }[] },
	key: string,
) {
	return catalog.families.find((family) => family.key === key) as
		| {
				key: string;
				name: string;
				exactRoutes?: readonly { modelID: string; providerID: string }[];
				package: string;
				routes: readonly {
					free?: boolean;
					freeVariant?: { modelID: string; package: string };
					modelID: string;
					package: string;
					providerID: string;
				}[];
				stored?: boolean;
				targets: readonly {
					baseURL?: string;
					candidateClass?: number;
					free?: boolean;
					freeVariant?: {
						context?: number;
						modelID: string;
						package: string;
					};
					modelID: string;
					package: string;
					providerID: string;
				}[];
		  }
		| undefined;
}

describe("generic containment families", () => {
	test("nearest exposed ancestors make balanced base and variant rows", async () => {
		const db = freshDb();
		ensureAccount(db, "p3");
		const catalog = await loadCatalog(
			ctxWith([
				model("p1", "alpha", "Alpha"),
				model("p2", "alpha-beta", "Alpha Beta"),
				model("p3", "alpha-beta-8812", "Alpha Beta 8812"),
			]),
			db,
		);
		const keys = catalog.families.map((family) => family.key);
		expect(keys).toContain("alpha");
		expect(keys).toContain("alpha-beta");
		expect(keys).toContain("alpha-beta-8812");
		expect(keys).not.toContain("alpha-8812-beta");
		expect(
			keys.some((key) => key.includes("8812") && key !== "alpha-beta-8812"),
		).toBe(false);

		const middle = familyOf(catalog, "alpha-beta");
		expect(middle?.targets.map((route) => route.providerID)).toEqual(["p2"]);

		const variant = familyOf(catalog, "alpha-beta-8812");
		expect(variant?.exactRoutes?.map((route) => route.providerID)).toEqual([
			"p3",
		]);
		const providers = new Set(
			(variant?.targets ?? []).map((route) => route.providerID),
		);
		expect(providers.has("p2")).toBe(true);
		expect(providers.has("p3")).toBe(true);
		expect(providers.has("p1")).toBe(false);
	});

	test("free, provider decoration, parentheticals and spelling aliases fold generically", async () => {
		const db = freshDb();
		ensureAccount(db, "acme-gateway");
		const catalog = await loadCatalog(
			hostWith(
				[
					{
						baseURL: "https://acme-gateway.invalid/v1",
						id: "acme-gateway",
						name: "Acme Gateway",
					},
				],
				[
					priced("acme-gateway", "alpha-beta", "Acme Gateway Alpha Beta"),
					priced(
						"acme-gateway",
						"alpha-beta-1214",
						"Acme Gateway Alpha Beta 1214",
					),
					priced(
						"acme-gateway",
						"alpha-beta-1214-free",
						"Acme Gateway Alpha Beta 1214 (free)",
						{ free: true },
					),
					model("p2", "meta/muse-wonder-1.0", "Muse Wonder"),
					model("p1", "muse-wonder", "Muse Wonder"),
				],
			),
			db,
		);

		const base = familyOf(catalog, "alpha-beta");
		expect(base?.name).toBe("Alpha Beta");
		const variant = familyOf(catalog, "alpha-beta-1214");
		expect(variant?.name).toBe("Alpha Beta 1214");
		expect(variant?.name).not.toMatch(/free/i);
		expect(variant?.name).not.toContain("Acme");
		const paid = variant?.targets.find(
			(route) => route.providerID === "acme-gateway",
		);
		expect(paid?.modelID).toBe("alpha-beta-1214");
		expect(paid?.freeVariant?.modelID).toBe("alpha-beta-1214-free");
		expect(
			catalog.families.some((family) => family.key === "alpha-beta-1214-free"),
		).toBe(false);

		const muse = catalog.families.filter((family) =>
			family.name.startsWith("Muse Wonder"),
		);
		expect(muse).toHaveLength(1);
		expect(muse[0]?.key).toBe("muse-wonder");
		expect(muse[0]?.targets.map((route) => route.providerID).sort()).toEqual([
			"p1",
			"p2",
		]);
	});
});

describe("provider-agnostic families", () => {
	test("one family holds chat, messages, responses, and Vercel routes", async () => {
		const db = freshDb();
		for (const providerID of ["p3", "p4"]) ensureAccount(db, providerID);
		const openResponses = "@opencode/ai/providers/openai/responses";
		const anthropic = "@opencode/ai/providers/anthropic-compatible";
		const vercel = "@opencode/ai/providers/vercel-ai-gateway";

		const catalog = await loadCatalog(
			ctxWith([
				priced("p1", "alpha-beta", "Alpha Beta"),
				priced("p2", "alpha-beta", "Alpha Beta", { package: anthropic }),
				priced("p3", "alpha-beta", "Alpha Beta", {
					package: openResponses,
				}),
				priced("p4", "alpha-beta", "Alpha Beta", { package: vercel }),
			]),
			db,
		);

		const family = familyOf(catalog, "alpha-beta");
		expect(family).toBeDefined();
		// The mixed-package row carries no wire suffix in its label.
		expect(family?.name).toBe("Alpha Beta");
		expect(
			catalog.families.filter((entry) => entry.name === "Alpha Beta"),
		).toHaveLength(1);
		expect(family?.targets.map((route) => route.providerID).sort()).toEqual([
			"p1",
			"p2",
			"p3",
			"p4",
		]);
		const packages = new Map(
			family?.targets.map((route) => [route.providerID, route.package]),
		);
		expect(packages.get("p1")).toBe(PACKAGE);
		expect(packages.get("p2")).toBe(anthropic);
		expect(packages.get("p3")).toBe(openResponses);
		expect(packages.get("p4")).toBe(vercel);
	});

	test("legacy wire-suffixed stored chains merge deterministically without losing targets", async () => {
		const load = async (order: "base-first" | "suffix-first") => {
			const db = v2ChainDb(order);
			migrate(db);
			invalidateCatalog();
			return { catalog: await loadCatalog(ctxWith([]), db), db };
		};

		for (const order of ["base-first", "suffix-first"] as const) {
			const { catalog, db } = await load(order);
			const merged = familyOf(catalog, "alpha-beta");
			expect(merged).toBeDefined();
			expect(merged?.name).toBe("Alpha Beta");
			expect(merged?.targets.map((route) => route.providerID)).toEqual([
				"p1",
				"p2",
			]);
			expect(merged?.package).toBe(PACKAGE);
			expect(familyOf(catalog, "alpha-beta-anthropic")).toBeUndefined();

			// A row the user names with the same suffix after v3 is their own
			// name, not a leftover marker.
			saveChain(db, {
				familyKey: "gamma-anthropic",
				label: "Gamma",
				package: PACKAGE,
				targets: [
					{
						baseURL: "https://p1.invalid/v1",
						modelID: "gamma",
						providerID: "p1",
					},
				],
			});
			invalidateCatalog();
			const after = await loadCatalog(ctxWith([]), db);
			expect(familyOf(after, "gamma-anthropic")).toBeDefined();
			expect(familyOf(after, "gamma")).toBeUndefined();
		}
	});

	test("stored catalog route uses each target's package", async () => {
		const db = freshDb();
		const packageB = "@opencode/ai/providers/anthropic-compatible";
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
					package: packageB,
					providerID: "p2",
				},
				{
					baseURL: "https://p3.invalid/v1",
					modelID: "alpha-1",
					providerID: "p3",
				},
			],
		});

		const catalog = await loadCatalog(ctxWith([]), db);
		const targets = familyOf(catalog, "row")?.targets ?? [];
		expect(targets.map((target) => target.package)).toEqual([
			PACKAGE,
			packageB,
			PACKAGE,
		]);
	});

	test("free spelling carries its own package", async () => {
		const db = freshDb();
		const freePackage = "@opencode/ai/providers/anthropic-compatible";
		const catalog = await loadCatalog(
			ctxWith([
				priced("p1", "alpha-1", "Alpha 1"),
				priced("p1", "alpha-1-free", "Alpha 1", {
					free: true,
					package: freePackage,
				}),
			]),
			db,
		);

		const route = familyOf(catalog, "alpha-1")?.targets.find(
			(entry) => entry.providerID === "p1",
		);
		expect(route?.package).toBe(PACKAGE);
		expect(route?.freeVariant?.modelID).toBe("alpha-1-free");
		expect(route?.freeVariant?.package).toBe(freePackage);
	});

	test("two free siblings without an exact paid package pick a stable winner", async () => {
		const paidPackage = "@opencode/ai/providers/openai-compatible";
		const packageB = "@opencode/ai/providers/anthropic-compatible";
		const packageC = "@opencode/ai/providers/google-interactions";
		const load = async (reversed: boolean) => {
			const db = freshDb();
			saveChain(db, {
				familyKey: "alpha-1",
				label: "Alpha 1",
				package: paidPackage,
				targets: [
					{
						baseURL: "https://p1.invalid/v1",
						modelID: "alpha-1",
						package: paidPackage,
						providerID: "p1",
					},
				],
			});
			const siblings = [
				priced("p1", "alpha-1-free", "Alpha 1", {
					free: true,
					package: packageB,
				}),
				priced("p1", "alpha-1-free", "Alpha 1", {
					free: true,
					package: packageC,
				}),
			];
			if (reversed) siblings.reverse();
			invalidateCatalog();
			const catalog = await loadCatalog(ctxWith(siblings), db);
			return familyOf(catalog, "alpha-1")?.targets.find(
				(entry) => entry.providerID === "p1",
			)?.freeVariant;
		};

		const forward = await load(false);
		const reversed = await load(true);
		expect(forward?.package).toBe(packageB);
		expect(forward?.modelID).toBe("alpha-1-free");
		expect(reversed).toEqual(forward);
	});
});

describe("provider-standalone automatic rows", () => {
	const deepinfra = "@opencode/ai/providers/deepinfra";

	function screenshotFixture() {
		return [
			priced("saygm", "deepseek-v4.1-flash", "DeepSeek V4.1 Flash", {
				context: 327_680,
			}),
			priced("saygm", "deepseek-v4.1-flash-1017", "DeepSeek V4.1 Flash 1017"),
			priced("saygm", "deepseek-v4.1-flash-1214", "DeepSeek V4.1 Flash 1214"),
			priced(
				"saygm",
				"deepseek-v4.1-flash-1214-tee",
				"DeepSeek V4.1 Flash 1214 TEE",
			),
			priced(
				"saygm",
				"deepseek-v4.1-flash-1214-uncensored-tee",
				"DeepSeek V4.1 Flash 1214 Uncensored TEE",
			),
			priced(
				"tokenrouter",
				"deepseek/deepseek-v4.1-flash",
				"DeepSeek V4.1 Flash",
			),
			priced(
				"tokenrouter",
				"deepseek/deepseek-v4.1-flash-1017",
				"DeepSeek V4.1 Flash 1017",
			),
			priced(
				"tokenrouter",
				"deepseek/deepseek-v4.1-flash-1214",
				"DeepSeek V4.1 Flash 1214",
			),
			priced("opencode", "deepseek-v4.1-flash", "DeepSeek V4.1 Flash 1214"),
			priced(
				"opencode",
				"deepseek-v4.1-flash-free",
				"DeepSeek V4.1 Flash 1214 Free",
				{ free: true },
			),
			priced(
				"opencode",
				"deepseek-v4.1-flash-fast",
				"DeepSeek V4.1 Flash 1214 Fast",
			),
			priced("opencode-go", "deepseek-v4.1-flash", "DeepSeek V4.1 Flash 1214"),
			priced(
				"opencode-go",
				"deepseek-v4.1-flash-fast",
				"DeepSeek V4.1 Flash 1214 Fast",
			),
			priced(
				"commandcode",
				"deepseek/deepseek-v4.1-flash",
				"DeepSeek V4.1 Flash (latest)",
			),
			priced(
				"commandcode",
				"deepseek/deepseek-v4.1-flash-fast",
				"DeepSeek V4.1 Flash Fast (latest)",
			),
			priced(
				"deepinfra",
				"deepseek-ai/DeepSeek-V4.1-Flash-1214",
				"DeepSeek V4.1 Flash 1214",
				{ package: deepinfra },
			),
			priced(
				"deepinfra",
				"deepseek-ai/DeepSeek-V4.1-Flash-1017",
				"DeepSeek V4.1 Flash 1017",
				{ package: deepinfra },
			),
			priced(
				"deepinfra",
				"deepseek-ai/DeepSeek-V4.1-Flash",
				"DeepSeek V4.1 Flash",
				{ package: deepinfra },
			),
			priced("cline-pass", "deepseek-v4.1-flash", "DeepSeek V4.1 Flash"),
			priced(
				"cline-pass",
				"deepseek-v4.1-flash-1017",
				"DeepSeek V4.1 Flash 1017",
			),
			priced(
				"cline-pass",
				"deepseek-v4.1-flash-1214",
				"DeepSeek V4.1 Flash 1214",
			),
			priced(
				"cline-pass",
				"deepseek-v4.1-flash-1214-tee",
				"DeepSeek V4.1 Flash 1214 TEE",
			),
			priced("open-design", "deepseek-v4.1-flash", "DeepSeek V4.1 Flash"),
		];
	}

	test("each provider appears once in provider priority order with its closest candidate", async () => {
		const db = freshDb();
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
			ensureAccount(db, providerID);
		}
		const catalog = await loadCatalog(ctxWith(screenshotFixture()), db);
		const keys = catalog.families.map((family) => family.key);

		const base = familyOf(catalog, "deepseek-v4.1-flash");
		expect(base?.name).toBe("DeepSeek V4.1 Flash");
		expect(base?.targets.map((route) => route.providerID)).toEqual([
			"tokenrouter",
			"commandcode",
			"deepinfra",
			"saygm",
			"cline-pass",
			"open-design",
		]);
		expect(
			base?.targets.find((route) => route.providerID === "commandcode")
				?.candidateClass,
		).toBe(1);
		expect(
			base?.targets.some((route) =>
				/(?:1017|1214|-tee|-fast)/i.test(route.modelID),
			),
		).toBe(false);

		const v1214 = familyOf(catalog, "deepseek-v4.1-flash-1214");
		expect(v1214?.name).toBe("DeepSeek V4.1 Flash 1214");
		expect(v1214?.targets.map((route) => route.providerID)).toEqual(
			providerOrder,
		);
		expect(v1214?.targets.map((route) => route.candidateClass)).toEqual([
			0, 0, 0, 0, 0, 0, 0, 9,
		]);
		for (const providerID of providerOrder) {
			expect(
				v1214?.targets.filter((route) => route.providerID === providerID),
			).toHaveLength(1);
		}
		const byProvider = (providerID: string) =>
			v1214?.targets.filter((route) => route.providerID === providerID) ?? [];
		// Closest candidate only: no same-provider lower, base or variant stand-in.
		expect(byProvider("opencode").map((route) => route.modelID)).toEqual([
			"deepseek-v4.1-flash",
		]);
		expect(byProvider("tokenrouter").map((route) => route.modelID)).toEqual([
			"deepseek/deepseek-v4.1-flash-1214",
		]);
		expect(byProvider("opencode-go").map((route) => route.modelID)).toEqual([
			"deepseek-v4.1-flash",
		]);
		expect(byProvider("commandcode").map((route) => route.modelID)).toEqual([
			"deepseek/deepseek-v4.1-flash",
		]);
		expect(
			byProvider("commandcode").map((route) => route.modelID),
		).not.toContain("deepseek/deepseek-v4.1-flash-fast");
		expect(byProvider("deepinfra").map((route) => route.modelID)).toEqual([
			"deepseek-ai/DeepSeek-V4.1-Flash-1214",
		]);
		expect(byProvider("saygm").map((route) => route.modelID)).toEqual([
			"deepseek-v4.1-flash-1214",
		]);
		expect(byProvider("cline-pass").map((route) => route.modelID)).toEqual([
			"deepseek-v4.1-flash-1214",
		]);
		expect(byProvider("open-design").map((route) => route.modelID)).toEqual([
			"deepseek-v4.1-flash",
		]);
		expect(
			v1214?.targets.findIndex((route) => route.providerID === "commandcode"),
		).toBe(3);
		expect(v1214?.exactRoutes?.map((route) => route.providerID).sort()).toEqual(
			[
				"cline-pass",
				"deepinfra",
				"opencode",
				"opencode-go",
				"saygm",
				"tokenrouter",
			],
		);

		const opencode = byProvider("opencode")[0];
		expect(opencode?.free).toBe(false);
		expect(opencode?.freeVariant?.modelID).toBe("deepseek-v4.1-flash-free");

		const v1017 = familyOf(catalog, "deepseek-v4.1-flash-1017");
		expect(v1017?.targets.map((route) => route.providerID)).toEqual([
			"tokenrouter",
			"deepinfra",
			"saygm",
			"cline-pass",
			"open-design",
		]);
		expect(v1017?.targets.map((route) => route.candidateClass)).toEqual([
			0, 0, 0, 0, 9,
		]);
		expect(v1017?.exactRoutes?.map((route) => route.providerID).sort()).toEqual(
			["cline-pass", "deepinfra", "saygm", "tokenrouter"],
		);
		expect(
			v1017?.targets.some((route) => /(?:1214|-tee)/i.test(route.modelID)),
		).toBe(false);
		expect(
			v1017?.targets.some((route) => route.providerID === "commandcode"),
		).toBe(false);

		const vTee = familyOf(catalog, "deepseek-v4.1-flash-1214-tee");
		expect(vTee?.exactRoutes?.map((route) => route.providerID).sort()).toEqual([
			"cline-pass",
			"saygm",
		]);
		expect(vTee?.targets.map((route) => route.providerID)).toEqual(
			providerOrder,
		);
		expect(vTee?.targets.map((route) => route.candidateClass)).toEqual([
			1, 1, 1, 1, 1, 0, 0, 9,
		]);
		expect(
			vTee?.targets.filter((route) => route.providerID === "cline-pass"),
		).toHaveLength(1);

		const vUncensored = familyOf(
			catalog,
			"deepseek-v4.1-flash-1214-uncensored-tee",
		);
		expect(vUncensored?.exactRoutes?.map((route) => route.providerID)).toEqual([
			"saygm",
		]);
		expect(vUncensored?.targets.map((route) => route.providerID)).toEqual(
			providerOrder,
		);
		expect(vUncensored?.targets.map((route) => route.candidateClass)).toEqual([
			1, 1, 1, 1, 1, 0, 1, 9,
		]);

		const vFast = familyOf(catalog, "deepseek-v4.1-flash-1214-fast");
		expect(vFast?.exactRoutes?.map((route) => route.providerID).sort()).toEqual(
			["opencode", "opencode-go"],
		);
		expect(vFast?.targets.map((route) => route.providerID)).toEqual(
			providerOrder,
		);
		expect(vFast?.targets.map((route) => route.candidateClass)).toEqual([
			0, 1, 0, 0, 1, 1, 1, 9,
		]);
		expect(
			vFast?.targets.find((route) => route.providerID === "commandcode")
				?.modelID,
		).toBe("deepseek/deepseek-v4.1-flash-fast");

		for (const key of [
			"deepseek-v4.1-flash-1017",
			"deepseek-v4.1-flash-1214-tee",
			"deepseek-v4.1-flash-1214-uncensored-tee",
			"deepseek-v4.1-flash-1214-fast",
		]) {
			expect(keys).toContain(key);
		}
		expect(keys).not.toContain("deepseek-v4.1-flash-fast");
		expect(keys).not.toContain("deepseek-v4.1-flash-latest");
		expect(keys).not.toContain("deepseek-v4.1-flash-latest-fast");
		expect(keys).not.toContain("deepseek-v4.1-flash-deepinfra");
		expect(keys.some((key) => key.endsWith("-free"))).toBe(false);
	});

	test("a rolling latest model aliases the newest build without provider-specific rules", async () => {
		const db = freshDb();
		for (const providerID of [
			"p-latest",
			"p-exact",
			"p-old",
			"p-fast",
			"p-base",
		]) {
			ensureAccount(db, providerID);
		}
		const catalog = await loadCatalog(
			ctxWith([
				priced("p-latest", "nova-flash", "Nova Flash (latest)"),
				priced("p-latest", "nova-flash-fast", "Nova Flash Fast (latest)"),
				priced("p-exact", "nova-flash-1214", "Nova Flash 1214"),
				priced("p-old", "nova-flash-1017", "Nova Flash 1017"),
				priced("p-fast", "nova-flash-1214-fast", "Nova Flash 1214 Fast"),
				priced("p-base", "nova-flash", "Nova Flash"),
			]),
			db,
		);
		const target = (key: string, providerID: string) =>
			familyOf(catalog, key)?.targets.find(
				(route) => route.providerID === providerID,
			);

		expect(target("nova-flash-1214", "p-latest")).toMatchObject({
			candidateClass: 0,
			modelID: "nova-flash",
		});
		expect(target("nova-flash-1214", "p-exact")).toMatchObject({
			candidateClass: 0,
			modelID: "nova-flash-1214",
		});
		expect(target("nova-flash-1214", "p-old")).toMatchObject({
			candidateClass: 2,
			modelID: "nova-flash-1017",
		});
		expect(target("nova-flash-1214", "p-base")).toMatchObject({
			candidateClass: 9,
			modelID: "nova-flash",
		});

		expect(target("nova-flash-1214-fast", "p-latest")).toMatchObject({
			candidateClass: 0,
			modelID: "nova-flash-fast",
		});
		expect(target("nova-flash-1214-fast", "p-fast")).toMatchObject({
			candidateClass: 0,
			modelID: "nova-flash-1214-fast",
		});
		expect(target("nova-flash-1214-fast", "p-exact")).toMatchObject({
			candidateClass: 1,
			modelID: "nova-flash-1214",
		});
		expect(target("nova-flash-1017", "p-latest")).toBeUndefined();
		expect(target("nova-flash", "p-base")).toMatchObject({
			candidateClass: 0,
			modelID: "nova-flash",
		});
		expect(target("nova-flash", "p-latest")).toMatchObject({
			candidateClass: 1,
			modelID: "nova-flash",
		});

		expect(
			catalog.families.some((family) => family.key === "nova-flash-latest"),
		).toBe(false);
		expect(
			catalog.families.some(
				(family) => family.key === "nova-flash-latest-fast",
			),
		).toBe(false);
	});

	test("rolling variants stay in the shared base family and do not fall through to a different variant", async () => {
		const db = freshDb();
		for (const providerID of ["p-shared", "p-latest"]) {
			ensureAccount(db, providerID);
		}
		const catalog = await loadCatalog(
			ctxWith([
				priced("p-shared", "nova-flash", "Nova Flash"),
				priced("p-shared", "nova-flash-fast", "Nova Flash Fast"),
				priced("p-shared", "nova-flash-1017", "Nova Flash 1017"),
				priced("p-shared", "nova-flash-1017-fast", "Nova Flash 1017 Fast"),
				priced("p-shared", "nova-flash-1214", "Nova Flash 1214"),
				priced("p-shared", "nova-flash-1214-fast", "Nova Flash 1214 Fast"),
				priced("p-latest", "nova-flash", "Nova Flash (latest)"),
				priced("p-latest", "nova-flash-fast", "Nova Flash Fast (latest)"),
				priced("p-latest", "nova-flash-ultrafast", "Nova Flash Ultrafast"),
			]),
			db,
		);
		const target = (key: string, providerID: string) =>
			familyOf(catalog, key)?.targets.find(
				(route) => route.providerID === providerID,
			);
		const keys = catalog.families.map((family) => family.key);

		expect(target("nova-flash-1214", "p-latest")).toMatchObject({
			candidateClass: 0,
			modelID: "nova-flash",
		});
		expect(target("nova-flash-1214-fast", "p-latest")).toMatchObject({
			candidateClass: 0,
			modelID: "nova-flash-fast",
		});
		expect(target("nova-flash-fast", "p-latest")).toMatchObject({
			candidateClass: 0,
			modelID: "nova-flash-fast",
		});
		expect(target("nova-flash-1017", "p-latest")).toBeUndefined();
		expect(target("nova-flash-1017-fast", "p-latest")).toBeUndefined();
		expect(keys).not.toContain("nova-flash-fast-latest");
		expect(keys).not.toContain("nova-flash-latest-fast");
		expect(keys).toContain("nova-flash-ultrafast");
	});

	test("a latest-only family keeps its rolling row visible and pairs variants", async () => {
		const db = freshDb();
		for (const providerID of ["p-latest", "p-alt", "p-base"]) {
			ensureAccount(db, providerID);
		}
		const catalog = await loadCatalog(
			ctxWith([
				priced("p-latest", "nova-flash", "Nova Flash (latest)"),
				priced("p-latest", "nova-flash-fast", "Nova Flash Fast (latest)"),
				priced("p-alt", "nova-flash", "Nova Flash (latest)"),
				priced("p-base", "nova-flash", "Nova Flash"),
			]),
			db,
		);
		const target = (key: string, providerID: string) =>
			familyOf(catalog, key)?.targets.find(
				(route) => route.providerID === providerID,
			);

		expect(familyOf(catalog, "nova-flash-latest")?.name).toBe(
			"Nova Flash (latest)",
		);
		expect(target("nova-flash-latest", "p-latest")).toMatchObject({
			candidateClass: 0,
			modelID: "nova-flash",
		});
		expect(target("nova-flash-latest", "p-alt")).toMatchObject({
			candidateClass: 0,
			modelID: "nova-flash",
		});
		expect(target("nova-flash-latest", "p-base")).toMatchObject({
			candidateClass: 9,
			modelID: "nova-flash",
		});

		expect(familyOf(catalog, "nova-flash-latest-fast")?.name).toBe(
			"Nova Flash Fast (latest)",
		);
		expect(target("nova-flash-latest-fast", "p-latest")).toMatchObject({
			candidateClass: 0,
			modelID: "nova-flash-fast",
		});
		expect(target("nova-flash-latest-fast", "p-alt")).toMatchObject({
			candidateClass: 1,
			modelID: "nova-flash",
		});
		expect(target("nova-flash-latest-fast", "p-base")).toMatchObject({
			candidateClass: 9,
			modelID: "nova-flash",
		});
	});
});

describe("semantic-version separation", () => {
	test("shared exposed roots keep semantic versions separate while allowing same-version variants", async () => {
		const db = freshDb();
		for (const providerID of ["p3", "p4", "p5", "p6", "p7"]) {
			ensureAccount(db, providerID);
		}
		const catalog = await loadCatalog(
			ctxWith([
				priced("p1", "glm", "GLM"),
				priced("p2", "glm-5.3", "GLM 5.3"),
				priced("p3", "glm-5.2", "GLM 5.2"),
				priced("p4", "glm-5.3-fast", "GLM 5.3 Fast"),
				priced("p5", "qwen", "Qwen"),
				priced("p6", "qwen-4.1", "Qwen 4.1"),
				priced("p7", "qwen-4", "Qwen 4"),
			]),
			db,
		);
		const keys = catalog.families.map((family) => family.key);
		for (const key of [
			"glm",
			"glm-5.3",
			"glm-5.2",
			"glm-5.3-fast",
			"qwen",
			"qwen-4.1",
			"qwen-4",
		]) {
			expect(keys).toContain(key);
		}

		const glm = familyOf(catalog, "glm-5.3");
		expect(
			glm?.targets.map((route) => ({
				class: route.candidateClass,
				modelID: route.modelID,
				providerID: route.providerID,
			})),
		).toEqual([
			{ class: 0, modelID: "glm-5.3", providerID: "p2" },
			{ class: 3, modelID: "glm-5.3-fast", providerID: "p4" },
		]);
		expect(glm?.targets.some((route) => route.modelID === "glm-5.2")).toBe(
			false,
		);
		expect(glm?.targets.some((route) => route.modelID === "glm")).toBe(false);
		expect(glm?.targets.some((route) => route.providerID === "p3")).toBe(false);
		expect(glm?.exactRoutes?.map((route) => route.providerID)).toEqual(["p2"]);

		expect(
			familyOf(catalog, "glm-5.3-fast")?.targets.map((route) => [
				route.providerID,
				route.candidateClass,
			]),
		).toEqual([
			["p2", 3],
			["p4", 0],
		]);
		expect(
			familyOf(catalog, "glm-5.2")?.targets.map((route) => [
				route.providerID,
				route.candidateClass,
			]),
		).toEqual([["p3", 0]]);
		expect(
			familyOf(catalog, "qwen-4.1")?.targets.map((route) => [
				route.providerID,
				route.candidateClass,
			]),
		).toEqual([["p6", 0]]);
		expect(
			familyOf(catalog, "qwen-4")?.targets.map((route) => [
				route.providerID,
				route.candidateClass,
			]),
		).toEqual([["p7", 0]]);
		expect(
			familyOf(catalog, "qwen-4.1")?.targets.some(
				(route) => route.candidateClass === 2 || route.candidateClass === 3,
			),
		).toBe(false);
		expect(
			familyOf(catalog, "glm")?.targets.map((route) => route.providerID),
		).toEqual(["p1"]);
		expect(
			familyOf(catalog, "qwen")?.targets.map((route) => route.providerID),
		).toEqual(["p5"]);
	});

	test("standalone semantic rows stay separate without a shared exposed root", async () => {
		const db = freshDb();
		const catalog = await loadCatalog(
			ctxWith([
				priced("p1", "glm-5.3", "GLM 5.3"),
				priced("p2", "glm-5.2", "GLM 5.2"),
			]),
			db,
		);
		const keys = catalog.families.map((family) => family.key);
		expect(keys).toContain("glm-5.3");
		expect(keys).toContain("glm-5.2");
		expect(
			familyOf(catalog, "glm-5.3")?.targets.map((route) => [
				route.providerID,
				route.modelID,
			]),
		).toEqual([["p1", "glm-5.3"]]);
		expect(
			familyOf(catalog, "glm-5.2")?.targets.map((route) => [
				route.providerID,
				route.modelID,
			]),
		).toEqual([["p2", "glm-5.2"]]);
		expect(
			familyOf(catalog, "glm-5.3")?.targets.some(
				(route) => route.modelID === "glm-5.2",
			),
		).toBe(false);
	});

	test("build numbers keep fallback and the ceiling while stored custom semantic chains keep their order", async () => {
		const db = freshDb();
		ensureAccount(db, "p3");
		const catalog = await loadCatalog(
			ctxWith([
				priced("p1", "deepseek-v4.1-flash-1214", "DeepSeek V4.1 Flash 1214"),
				priced("p2", "deepseek-v4.1-flash-1017", "DeepSeek V4.1 Flash 1017"),
				priced("p3", "deepseek-v4.1-flash", "DeepSeek V4.1 Flash"),
			]),
			db,
		);
		expect(
			familyOf(catalog, "deepseek-v4.1-flash-1214")?.targets.map((route) => [
				route.providerID,
				route.modelID,
				route.candidateClass,
			]),
		).toEqual([
			["p1", "deepseek-v4.1-flash-1214", 0],
			["p2", "deepseek-v4.1-flash-1017", 2],
			["p3", "deepseek-v4.1-flash", 9],
		]);
		const ceiling = familyOf(catalog, "deepseek-v4.1-flash-1017");
		expect(
			ceiling?.targets.map((route) => [
				route.providerID,
				route.modelID,
				route.candidateClass,
			]),
		).toEqual([
			["p2", "deepseek-v4.1-flash-1017", 0],
			["p3", "deepseek-v4.1-flash", 9],
		]);
		expect(
			ceiling?.targets.some(
				(route) => route.providerID === "p1" || route.modelID.includes("1214"),
			),
		).toBe(false);

		saveChain(db, {
			familyKey: "glm-5.3",
			label: "Custom GLM",
			package: PACKAGE,
			targets: [
				{
					baseURL: "https://p3.invalid/v1",
					modelID: "glm-5.2",
					providerID: "p3",
				},
				{
					baseURL: "https://p2.invalid/v1",
					modelID: "glm-5.3",
					providerID: "p2",
				},
			],
		});
		invalidateCatalog();
		const mixed = await loadCatalog(
			ctxWith([
				priced("p1", "glm", "GLM"),
				priced("p2", "glm-5.3", "GLM 5.3"),
				priced("p3", "glm-5.2", "GLM 5.2"),
			]),
			db,
		);
		const stored = familyOf(mixed, "glm-5.3");
		expect(stored?.stored).toBe(true);
		expect(
			stored?.targets.map((route) => [route.providerID, route.modelID]),
		).toEqual([
			["p3", "glm-5.2"],
			["p2", "glm-5.3"],
		]);
	});
});

describe("remote catalogue overlay", () => {
	function remoteModel(
		id: string,
		context: number,
		name?: string,
	): { context_length: number; id: string; name?: string } {
		return { context_length: context, id, name };
	}

	test("declared SayGM routes update in place by provider and model identity", async () => {
		const db = freshDb();
		ensureAccount(db, "saygm");
		const host = [
			priced("saygm", "deepseek-v4.1-flash", "DeepSeek V4.1 Flash", {
				context: 327_680,
			}),
			priced("saygm", "deepseek-v4.1-flash-1017", "DeepSeek V4.1 Flash 1017", {
				context: 327_680,
			}),
			priced("saygm", "deepseek-v4.1-flash-1214", "DeepSeek V4.1 Flash 1214", {
				context: 327_680,
			}),
		];
		await warm(
			db,
			{
				"https://saygm.invalid/v1": [
					remoteModel(
						"deepseek-v4.1-flash",
						500_000,
						"DeepSeek V4.1 Flash Remote Base",
					),
					remoteModel(
						"deepseek-v4.1-flash-1017",
						900_000,
						"DeepSeek V4.1 Flash Remote 1017",
					),
					remoteModel(
						"deepseek-v4.1-flash-1214",
						1_048_000,
						"DeepSeek V4.1 Flash Remote 1214",
					),
				],
			},
			["saygm"],
		);
		invalidateCatalog();
		const catalog = await loadCatalog(
			hostWith(
				[
					{
						baseURL: "https://saygm.invalid/v1",
						id: "saygm",
						name: "SayGM",
					},
				],
				host,
			),
			db,
		);

		for (const [key, context, name] of [
			["deepseek-v4.1-flash", 500_000, "DeepSeek V4.1 Flash Remote Base"],
			["deepseek-v4.1-flash-1017", 900_000, "DeepSeek V4.1 Flash Remote 1017"],
			[
				"deepseek-v4.1-flash-1214",
				1_048_000,
				"DeepSeek V4.1 Flash Remote 1214",
			],
		] as const) {
			const route = familyOf(catalog, key)?.targets.find(
				(entry) => entry.providerID === "saygm",
			) as
				| {
						context?: number;
						contextSource?: string;
						modelID: string;
						name?: string;
				  }
				| undefined;
			expect(route?.context).toBe(context);
			expect(route?.contextSource).toBe("published");
			expect(route?.name).toBe(name);
			expect(route?.modelID.startsWith("deepseek-v4.1-flash")).toBe(true);
		}
	});

	test("a published rolling latest name moves a declared model into the rolling candidate group", async () => {
		const db = freshDb();
		for (const providerID of [
			"saygm",
			"opencode",
			"opencode-go",
			"vercel",
			"commandcode",
		]) {
			ensureAccount(db, providerID);
		}
		const host = [
			priced("saygm", "deepseek-v4.1-flash", "DeepSeek V4.1 Flash"),
			priced("saygm", "deepseek-v4.1-flash-1017", "DeepSeek V4.1 Flash 1017"),
			priced("saygm", "deepseek-v4.1-flash-1214", "DeepSeek V4.1 Flash 1214"),
			priced("opencode", "deepseek-v4.1-flash", "DeepSeek V4.1 Flash 1214"),
			priced(
				"opencode",
				"deepseek-v4.1-flash-fast",
				"DeepSeek V4.1 Flash 1214 Fast",
			),
			priced("opencode-go", "deepseek-v4.1-flash", "DeepSeek V4.1 Flash 1214"),
			priced(
				"opencode-go",
				"deepseek-v4.1-flash-fast",
				"DeepSeek V4.1 Flash 1214 Fast",
			),
			priced("vercel", "deepseek/deepseek-v4.1-flash", "DeepSeek V4.1 Flash"),
			priced(
				"vercel",
				"deepseek/deepseek-v4.1-flash-fast",
				"DeepSeek V4.1 Flash Fast",
			),
			priced(
				"vercel",
				"deepseek/deepseek-v4.1-flash-1214",
				"DeepSeek V4.1 Flash 1214",
			),
			priced(
				"vercel",
				"deepseek/deepseek-v4.1-flash-1214-fast",
				"DeepSeek V4.1 Flash 1214 Fast",
			),
			// The host declares CommandCode without the provider's `(latest)`
			// spelling; the live catalogue publishes it for the same ids.
			priced(
				"commandcode",
				"deepseek/deepseek-v4.1-flash",
				"DeepSeek V4.1 Flash",
			),
			priced(
				"commandcode",
				"deepseek/deepseek-v4.1-flash-fast",
				"DeepSeek V4.1 Flash Fast",
			),
		];
		await warm(
			db,
			{
				"https://commandcode.invalid/v1": [
					remoteModel(
						"deepseek/deepseek-v4.1-flash",
						1_048_576,
						"DeepSeek V4.1 Flash (latest)",
					),
					remoteModel(
						"deepseek/deepseek-v4.1-flash-fast",
						1_048_576,
						"DeepSeek V4.1 Flash Fast (latest)",
					),
					remoteModel(
						"deepseek/deepseek-v4.1-flash-ultrafast",
						1_048_576,
						"DeepSeek V4.1 Flash Ultrafast",
					),
				],
			},
			["commandcode"],
		);
		invalidateCatalog();
		const catalog = await loadCatalog(
			hostWith(
				host
					.map((model) => model.providerID)
					.map((providerID) => ({
						baseURL: `https://${providerID}.invalid/v1`,
						id: providerID,
						name: providerID,
					})),
				host,
			),
			db,
		);
		const target = (key: string, providerID: string) =>
			familyOf(catalog, key)?.targets.find(
				(route) => route.providerID === providerID,
			);
		const keys = catalog.families.map((family) => family.key);

		expect(target("deepseek-v4.1-flash-1214", "commandcode")).toMatchObject({
			candidateClass: 0,
			modelID: "deepseek/deepseek-v4.1-flash",
			name: "DeepSeek V4.1 Flash (latest)",
		});
		expect(target("deepseek-v4.1-flash-1017", "commandcode")).toBeUndefined();
		expect(keys).not.toContain("deepseek-v4.1-flash-latest");
		expect(keys).not.toContain("deepseek-v4.1-flash-latest-fast");
	});

	test("a declared provider joins an existing sibling key and ignores a feed-only id", async () => {
		const db = freshDb();
		ensureAccount(db, "saygm");
		ensureAccount(db, "pjoin");
		const host = [
			priced("saygm", "deepseek-v4.1-flash-1214", "DeepSeek V4.1 Flash 1214"),
			priced("pjoin", "deepseek-v4.1-flash", "DeepSeek V4.1 Flash"),
		];
		await warm(
			db,
			{
				"https://pjoin.invalid/v1": [
					remoteModel(
						"deepseek-v4.1-flash-1214",
						1_000_000,
						"DeepSeek V4.1 Flash 1214",
					),
					remoteModel(
						"deepseek-v4.1-flash-7777",
						400_000,
						"DeepSeek V4.1 Flash 7777",
					),
				],
			},
			["pjoin"],
		);
		invalidateCatalog();
		const catalog = await loadCatalog(
			hostWith(
				[
					{
						baseURL: "https://saygm.invalid/v1",
						id: "saygm",
					},
					{
						baseURL: "https://pjoin.invalid/v1",
						id: "pjoin",
					},
				],
				host,
			),
			db,
		);
		expect(
			familyOf(catalog, "deepseek-v4.1-flash")?.targets.find(
				(route) => route.providerID === "pjoin",
			)?.modelID,
		).toBe("deepseek-v4.1-flash");
		const joined = familyOf(catalog, "deepseek-v4.1-flash-1214")?.targets.find(
			(route) => route.providerID === "pjoin",
		) as { context?: number; modelID: string } | undefined;
		expect(joined?.modelID).toBe("deepseek-v4.1-flash-1214");
		expect(joined?.context).toBe(1_000_000);
		expect(catalog.families.some((family) => family.key.includes("7777"))).toBe(
			false,
		);
	});

	test("a remote free entry attaches as a sibling and a remote-only provider creates rows", async () => {
		const db = freshDb();
		ensureAccount(db, "pfree");
		ensureAccount(db, "ponlyfree");
		const host = [
			priced("pfree", "deepseek-v4.1-flash", "DeepSeek V4.1 Flash"),
		];
		await warm(
			db,
			{
				"https://pfree.invalid/v1": [
					remoteModel(
						"deepseek-v4.1-flash-free",
						200_000,
						"DeepSeek V4.1 Flash",
					),
				],
				"https://ponlyfree.invalid/v1": [
					remoteModel(
						"deepseek-v4.1-flash-free",
						180_000,
						"DeepSeek V4.1 Flash",
					),
				],
			},
			["pfree", "ponlyfree"],
		);
		invalidateCatalog();
		const catalog = await loadCatalog(
			hostWith(
				[
					{
						baseURL: "https://pfree.invalid/v1",
						id: "pfree",
					},
					{
						baseURL: "https://ponlyfree.invalid/v1",
						id: "ponlyfree",
					},
				],
				host,
			),
			db,
		);
		const family = familyOf(catalog, "deepseek-v4.1-flash");
		const paid = family?.targets.find((route) => route.providerID === "pfree");
		expect(paid?.modelID).toBe("deepseek-v4.1-flash");
		expect(paid?.freeVariant?.modelID).toBe("deepseek-v4.1-flash-free");
		expect(paid?.freeVariant?.context).toBe(200_000);
		const onlyFree = family?.targets.find(
			(route) => route.providerID === "ponlyfree",
		);
		expect(onlyFree?.modelID).toBe("deepseek-v4.1-flash-free");
		expect(onlyFree?.free).toBe(true);
	});
});

describe("free attributes and stored chains", () => {
	test("free spellings share the variant row and never become their own group", async () => {
		const db = freshDb();
		ensureAccount(db, "p3");
		saveChain(db, {
			familyKey: "deepseek-v4.1-flash-1214-free",
			label: "Legacy Free Row",
			package: PACKAGE,
			targets: [
				{
					baseURL: "https://p3.invalid/v1",
					modelID: "deepseek-v4.1-flash-1214-free",
					providerID: "p3",
				},
			],
		});
		const catalog = await loadCatalog(
			ctxWith([
				priced("p1", "deepseek-v4.1-flash-1214", "DeepSeek V4.1 Flash 1214"),
				priced(
					"p1",
					"deepseek-v4.1-flash-1214-free",
					"DeepSeek V4.1 Flash 1214 (free)",
					{ free: true },
				),
				priced(
					"p3",
					"deepseek-v4.1-flash-1214-free",
					"DeepSeek V4.1 Flash 1214 (free)",
					{ free: true },
				),
			]),
			db,
		);
		const family = familyOf(catalog, "deepseek-v4.1-flash-1214");
		expect(family?.name).toBe("DeepSeek V4.1 Flash 1214");
		const p1 = family?.targets.find((route) => route.providerID === "p1");
		expect(p1?.modelID).toBe("deepseek-v4.1-flash-1214");
		expect(p1?.freeVariant?.modelID).toBe("deepseek-v4.1-flash-1214-free");
		const p3 = family?.targets.find((route) => route.providerID === "p3");
		expect(p3?.free).toBe(true);
		expect(p3?.modelID).toBe("deepseek-v4.1-flash-1214-free");
		expect(
			catalog.families.find(
				(entry) => entry.key === "deepseek-v4.1-flash-1214-free",
			)?.stored,
		).toBe(true);

		const legacy = familyOf(catalog, "deepseek-v4.1-flash-1214-free");
		expect(legacy?.stored).toBe(true);
		expect(legacy?.targets.map((route) => route.modelID)).toEqual([
			"deepseek-v4.1-flash-1214-free",
		]);
	});

	test("stored rows keep explicit order, URLs, names and repeated providers without stand-ins", async () => {
		const db = freshDb();
		saveChain(db, {
			familyKey: "deepseek-v4.1-flash",
			label: "Kept Row",
			package: PACKAGE,
			targets: [
				{
					baseURL: "https://p2-mirror.invalid/v1",
					modelID: "deepseek-v4.1-flash",
					providerID: "p2",
				},
				{
					baseURL: "https://p2-mirror.invalid/v1",
					modelID: "deepseek-v4.1-flash-1017",
					providerID: "p2",
				},
				{
					baseURL: "https://p1-mirror.invalid/v1",
					modelID: "deepseek-v4.1-flash",
					providerID: "p1",
				},
			],
		});
		const catalog = await loadCatalog(
			ctxWith([
				priced("p1", "deepseek-v4.1-flash", "DeepSeek V4.1 Flash"),
				priced("p1", "deepseek-v4.1-flash-1214", "DeepSeek V4.1 Flash 1214"),
				priced("p2", "deepseek-v4.1-flash", "DeepSeek V4.1 Flash"),
				priced("p2", "deepseek-v4.1-flash-1017", "DeepSeek V4.1 Flash 1017"),
			]),
			db,
		);
		const family = familyOf(catalog, "deepseek-v4.1-flash");
		expect(family?.stored).toBe(true);
		expect(family?.name).toBe("Kept Row");
		expect(
			family?.targets.map((route) => `${route.providerID}:${route.modelID}`),
		).toEqual([
			"p2:deepseek-v4.1-flash",
			"p2:deepseek-v4.1-flash-1017",
			"p1:deepseek-v4.1-flash",
		]);
		expect(family?.targets[0]?.baseURL).toBe("https://p2-mirror.invalid/v1");
		expect(family?.targets[1]?.baseURL).toBe("https://p2-mirror.invalid/v1");
		expect(
			family?.targets.some((route) => route.modelID.includes("1214")),
		).toBe(false);
		expect(() =>
			saveChain(db, {
				familyKey: "deepseek-v4.1-flash",
				label: "Kept Row",
				package: PACKAGE,
				targets: [
					{
						baseURL: "https://p1-mirror.invalid/v1",
						modelID: "deepseek-v4.1-flash",
						providerID: "p1",
					},
					{
						baseURL: "https://p1-mirror.invalid/v1",
						modelID: "deepseek-v4.1-flash",
						providerID: "p1",
					},
				],
			}),
		).toThrow();
	});
});

describe("fallback candidate classes", () => {
	const candidateProviders = [
		"p-base",
		"p-1214-tee",
		"p-tee",
		"p-1017",
		"p-1214-fast",
		"p-1017-tee",
		"p-fast",
		"p-exact",
		"p-1214-uncensored",
	];
	const candidateModels = [
		priced("p-base", "deepseek-v4.1-flash", "DeepSeek V4.1 Flash"),
		priced(
			"p-1214-tee",
			"deepseek-v4.1-flash-1214-tee",
			"DeepSeek V4.1 Flash 1214 TEE",
		),
		priced("p-tee", "deepseek-v4.1-flash-tee", "DeepSeek V4.1 Flash TEE"),
		priced("p-1017", "deepseek-v4.1-flash-1017", "DeepSeek V4.1 Flash 1017"),
		priced(
			"p-1214-fast",
			"deepseek-v4.1-flash-1214-fast",
			"DeepSeek V4.1 Flash 1214 Fast",
		),
		priced(
			"p-1017-tee",
			"deepseek-v4.1-flash-1017-tee",
			"DeepSeek V4.1 Flash 1017 TEE",
		),
		priced("p-fast", "deepseek-v4.1-flash-fast", "DeepSeek V4.1 Flash Fast"),
		priced("p-exact", "deepseek-v4.1-flash-1214", "DeepSeek V4.1 Flash 1214"),
		priced(
			"p-1214-uncensored",
			"deepseek-v4.1-flash-1214-uncensored-tee",
			"DeepSeek V4.1 Flash 1214 Uncensored TEE",
		),
	];

	async function distinctCatalog() {
		const db = new Database(":memory:");
		migrate(db);
		for (const providerID of candidateProviders) ensureAccount(db, providerID);
		return loadCatalog(ctxWith(candidateModels), db);
	}

	function rowsFor(
		catalog: Awaited<ReturnType<typeof loadCatalog>>,
		key: string,
	) {
		return (
			familyOf(catalog, key)?.targets.map((route) => ({
				class: route.candidateClass,
				modelID: route.modelID,
				providerID: route.providerID,
			})) ?? []
		);
	}

	test("versioned rows are provider-priority authoritative with candidate class retained per provider", async () => {
		const catalog = await distinctCatalog();
		const expected1214 = [
			{
				class: 9,
				modelID: "deepseek-v4.1-flash",
				providerID: "p-base",
			},
			{
				class: 1,
				modelID: "deepseek-v4.1-flash-1214-tee",
				providerID: "p-1214-tee",
			},
			{
				class: 5,
				modelID: "deepseek-v4.1-flash-tee",
				providerID: "p-tee",
			},
			{
				class: 2,
				modelID: "deepseek-v4.1-flash-1017",
				providerID: "p-1017",
			},
			{
				class: 1,
				modelID: "deepseek-v4.1-flash-1214-fast",
				providerID: "p-1214-fast",
			},
			{
				class: 4,
				modelID: "deepseek-v4.1-flash-1017-tee",
				providerID: "p-1017-tee",
			},
			{
				class: 5,
				modelID: "deepseek-v4.1-flash-fast",
				providerID: "p-fast",
			},
			{
				class: 0,
				modelID: "deepseek-v4.1-flash-1214",
				providerID: "p-exact",
			},
			{
				class: 1,
				modelID: "deepseek-v4.1-flash-1214-uncensored-tee",
				providerID: "p-1214-uncensored",
			},
		];
		expect(rowsFor(catalog, "deepseek-v4.1-flash-1214")).toEqual(expected1214);
		expect(
			familyOf(catalog, "deepseek-v4.1-flash-1214")?.exactRoutes?.map(
				(route) => [route.providerID, route.modelID],
			),
		).toEqual([["p-exact", "deepseek-v4.1-flash-1214"]]);

		const teeRows = rowsFor(catalog, "deepseek-v4.1-flash-1214-tee");
		expect(teeRows.map((row) => [row.providerID, row.class])).toEqual([
			["p-base", 9],
			["p-1214-tee", 0],
			["p-tee", 3],
			["p-1017", 4],
			["p-1214-fast", 1],
			["p-1017-tee", 2],
			["p-fast", 5],
			["p-exact", 1],
			["p-1214-uncensored", 1],
		]);
		expect(teeRows.find((row) => row.providerID === "p-exact")?.class).toBe(1);

		const fastRows = rowsFor(catalog, "deepseek-v4.1-flash-1214-fast");
		expect(fastRows.map((row) => [row.providerID, row.class])).toEqual([
			["p-base", 9],
			["p-1214-tee", 1],
			["p-tee", 5],
			["p-1017", 4],
			["p-1214-fast", 0],
			["p-1017-tee", 4],
			["p-fast", 3],
			["p-exact", 1],
			["p-1214-uncensored", 1],
		]);
		expect(fastRows.find((row) => row.providerID === "p-fast")?.modelID).toBe(
			"deepseek-v4.1-flash-fast",
		);
	});

	test("build-version ceiling excludes higher versions and base row stays base-only", async () => {
		const catalog = await distinctCatalog();
		const rows1017 = rowsFor(catalog, "deepseek-v4.1-flash-1017");
		expect(rows1017).toEqual([
			{
				class: 9,
				modelID: "deepseek-v4.1-flash",
				providerID: "p-base",
			},
			{
				class: 5,
				modelID: "deepseek-v4.1-flash-tee",
				providerID: "p-tee",
			},
			{
				class: 0,
				modelID: "deepseek-v4.1-flash-1017",
				providerID: "p-1017",
			},
			{
				class: 1,
				modelID: "deepseek-v4.1-flash-1017-tee",
				providerID: "p-1017-tee",
			},
			{
				class: 5,
				modelID: "deepseek-v4.1-flash-fast",
				providerID: "p-fast",
			},
		]);
		expect(
			rows1017.some(
				(row) =>
					row.modelID.includes("1214") ||
					row.providerID === "p-exact" ||
					row.providerID === "p-1214-tee" ||
					row.providerID === "p-1214-fast" ||
					row.providerID === "p-1214-uncensored",
			),
		).toBe(false);

		const baseRows = rowsFor(catalog, "deepseek-v4.1-flash");
		expect(baseRows).toEqual([
			{
				class: 0,
				modelID: "deepseek-v4.1-flash",
				providerID: "p-base",
			},
		]);
		expect(
			familyOf(catalog, "deepseek-v4.1-flash")?.exactRoutes?.map(
				(route) => route.providerID,
			),
		).toEqual(["p-base"]);
	});

	test("a multi-model provider contributes only its closest group once in a row", async () => {
		const db = freshDb();
		const catalog = await loadCatalog(
			ctxWith([
				priced("p1", "deepseek-v4.1-flash", "DeepSeek V4.1 Flash"),
				priced("p1", "deepseek-v4.1-flash-1017", "DeepSeek V4.1 Flash 1017"),
				priced("p1", "deepseek-v4.1-flash-1214", "DeepSeek V4.1 Flash 1214"),
				priced(
					"p1",
					"deepseek-v4.1-flash-1214-tee",
					"DeepSeek V4.1 Flash 1214 TEE",
				),
				priced(
					"p1",
					"deepseek-v4.1-flash-1214-uncensored-tee",
					"DeepSeek V4.1 Flash 1214 Uncensored TEE",
				),
				priced(
					"p2",
					"deepseek-v4.1-flash-1214-tee",
					"DeepSeek V4.1 Flash 1214 TEE",
				),
			]),
			db,
		);
		expect(rowsFor(catalog, "deepseek-v4.1-flash-1214")).toEqual([
			{
				class: 0,
				modelID: "deepseek-v4.1-flash-1214",
				providerID: "p1",
			},
			{
				class: 1,
				modelID: "deepseek-v4.1-flash-1214-tee",
				providerID: "p2",
			},
		]);
		expect(
			familyOf(catalog, "deepseek-v4.1-flash-1214")?.exactRoutes?.map(
				(route) => [route.providerID, route.modelID],
			),
		).toEqual([["p1", "deepseek-v4.1-flash-1214"]]);
		// No same-provider lower/base/variant fallback: each provider contributes
		// exactly its closest candidate group.
		expect(
			familyOf(catalog, "deepseek-v4.1-flash-1214")
				?.targets.filter((route) => route.providerID === "p1")
				.map((route) => route.modelID),
		).toEqual(["deepseek-v4.1-flash-1214"]);
		expect(
			familyOf(catalog, "deepseek-v4.1-flash-1214")
				?.targets.filter((route) => route.providerID === "p2")
				.map((route) => route.modelID),
		).toEqual(["deepseek-v4.1-flash-1214-tee"]);

		const tee = familyOf(catalog, "deepseek-v4.1-flash-1214-tee");
		expect(tee?.targets.map((route) => route.providerID)).toEqual(["p1", "p2"]);
		expect(
			tee?.targets
				.filter((route) => route.providerID === "p2")
				.map((route) => route.modelID),
		).toEqual(["deepseek-v4.1-flash-1214-tee"]);
		expect(tee?.targets.every((route) => route.candidateClass === 0)).toBe(
			true,
		);
	});
});

/** A v2 database (schema_migrations 1 and 2) with two colliding stored chains. */
function v2ChainDb(order: "base-first" | "suffix-first") {
	const db = new Database(":memory:");
	db.exec(`
        CREATE TABLE schema_migrations (
            version INTEGER PRIMARY KEY,
            applied_at INTEGER NOT NULL
        );
        INSERT INTO schema_migrations (version, applied_at) VALUES (1, 1);
        INSERT INTO schema_migrations (version, applied_at) VALUES (2, 1);
        CREATE TABLE model_chains (
            family_key TEXT PRIMARY KEY,
            label TEXT NOT NULL,
            package TEXT NOT NULL,
            updated_at INTEGER NOT NULL
        );
        CREATE TABLE model_chain_targets (
            family_key TEXT NOT NULL,
            position INTEGER NOT NULL,
            provider_id TEXT NOT NULL,
            model_id TEXT NOT NULL,
            base_url TEXT NOT NULL,
            PRIMARY KEY (family_key, provider_id, model_id)
        );
    `);
	const chains = [
		{
			familyKey: "alpha-beta",
			label: "Alpha Beta",
			providerID: "p1",
		},
		{
			familyKey: "alpha-beta-anthropic",
			label: "Alpha Beta (anthropic)",
			providerID: "p2",
		},
	];
	const ordered = order === "base-first" ? chains : [chains[1], chains[0]];
	for (const entry of ordered) {
		db.query<unknown, [string, string, string]>(
			`INSERT INTO model_chains (family_key, label, package, updated_at)
             VALUES (?, ?, ?, 1)`,
		).run(entry.familyKey, entry.label, PACKAGE);
		db.query<unknown, [string, string, string, string]>(
			`INSERT INTO model_chain_targets
                 (family_key, position, provider_id, model_id, base_url)
             VALUES (?, 0, ?, ?, ?)`,
		).run(
			entry.familyKey,
			entry.providerID,
			"alpha-beta",
			`https://${entry.providerID}.invalid/v1`,
		);
	}
	return db;
}
