import { Database } from "bun:sqlite";
import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	test,
} from "bun:test";

import {
	getAccount,
	orderedAccounts,
	saveAccount,
	setAccountFreeOnly,
} from "../core/accounts";
import { getStoredChain, saveChain } from "../core/chains";
import { migrate } from "../core/schema";
import { balancerDefinition } from "../rpc";
import { adoptTarget } from "../server/chain-actions";
import { invalidateCatalog, loadCatalog } from "../server/connectors";
import {
	invalidateRemoteModels,
	refreshRemoteModels,
} from "../server/remote-models";
import { markRateLimited } from "../server/request-state";
import { noteServed } from "../server/route-memory";
import { registerBalancerRpc } from "../server/rpc";
import { writeUsePin } from "../server/use-pin";

type Schema = {
	items?: Schema;
	properties?: Record<string, Schema>;
	required?: string[];
};

/**
 * The RPC layer validates handler output against this contract, so a key that
 * is required but never declared makes every call fail at runtime.
 */
function assertContractIsWellFormed(schema: Schema, path: string) {
	for (const key of schema.required ?? []) {
		if (!schema.properties?.[key]) {
			throw new Error(`${path}: required ${key} is not declared`);
		}
	}
	for (const [key, value] of Object.entries(schema.properties ?? {})) {
		assertContractIsWellFormed(value, `${path}.${key}`);
	}
	if (schema.items) assertContractIsWellFormed(schema.items, `${path}[]`);
}

describe("contract", () => {
	test("every declared requirement exists and validates against output", async () => {
		for (const [name, method] of Object.entries(
			balancerDefinition.methods as Record<string, { output: Schema }>,
		)) {
			assertContractIsWellFormed(method.output, name);
		}

		// The shapes the panel reads are also checked against real output.
		const db = freshDb();
		const rpc = await handlers(db);
		await rpc.chains({});
		await rpc.inUse({});
		await rpc.list({});
		await rpc.priority({});
		await rpc.contextLimit({});
		await rpc.contextMode({});
		await rpc.unknownWindow({});
		await rpc.rebalance({});
	});
});

const PACKAGE = "@opencode/ai/providers/openai-compatible";
const OTHER_PACKAGE = "@opencode/ai/providers/anthropic-compatible";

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
	context: number,
	pkg = PACKAGE,
	name = modelID,
) {
	return {
		enabled: true,
		limit: { context, output: 4096 },
		modelID,
		name,
		package: pkg,
		providerID,
		settings: { baseURL: `https://${providerID}.invalid/v1` },
		type: "chat",
	};
}

const connectors = [
	model("p1", "deepseek-v4.1-flash", 1_000_000, PACKAGE, "DeepSeek V4.1 Flash"),
	model("p2", "mimo-v2.6-flash", 200_000, PACKAGE, "MiMo V2.6 Flash"),
];

/** A client whose provider list answers normally. */
function workingCtx(data: unknown[]) {
	return {
		model: { list: async () => ({ data }) },
		provider: {
			list: async () => ({
				data: [{ id: "p1", name: "Provider One" }],
			}),
		},
		rpc: {
			register: async (
				_definition: unknown,
				registered: Record<string, unknown>,
			) => ({
				...registered,
				events: { emit: async () => {} },
			}),
		},
	} as never;
}

/** The registered handlers, as a client would call them. */
async function handlers(db: Database, data: unknown[] = connectors) {
	return (await registerBalancerRpc({
		ctx: workingCtx(data),
		db,
	})) as unknown as Record<string, (input: unknown) => Promise<unknown>>;
}

/** A client whose provider list throws, as the Desktop panel's does. */
async function handlersFailingProviderList(db: Database) {
	const ctx = {
		model: { list: async () => ({ data: connectors }) },
		provider: {
			list: async () => {
				throw new Error("no provider catalogue in this context");
			},
		},
		rpc: {
			register: async (
				_definition: unknown,
				registered: Record<string, unknown>,
			) => ({
				...registered,
				events: { emit: async () => {} },
			}),
		},
	} as never;
	return (await registerBalancerRpc({ ctx, db })) as unknown as Record<
		string,
		(input: unknown) => Promise<unknown>
	>;
}

// The chain answers must depend on the declared models and the stored order,
// never on whether a provider's `/models` happened to answer during the run. A
// `.invalid` host usually fails at once, but a runner with a DNS proxy can answer
// it, and the catalogue then adds a target the test never asked for.
const originalFetch = globalThis.fetch;
beforeAll(() => {
	globalThis.fetch = (async () =>
		new Response("{}", { status: 404 })) as unknown as typeof fetch;
});
afterAll(() => {
	globalThis.fetch = originalFetch;
	invalidateRemoteModels();
});
beforeEach(() => {
	invalidateCatalog();
	invalidateRemoteModels();
});

describe("chain rpc", () => {
	test("chains carries targets and no window of its own", async () => {
		const db = freshDb();
		const rpc = await handlers(db);
		const listed = (await rpc.chains({})) as {
			rows: {
				key: string;
				context: number;
				limit: string;
				targets: unknown[];
			}[];
		};
		const row = listed.rows.find(
			(entry) => entry.key === "deepseek-v4.1-flash",
		);
		expect(row).toBeDefined();
		// The row declares 1M to the host so it can compact on its own schedule,
		// but it reports the tightest window its targets actually hold: the panel
		// clamps its cut readout to that, so a number promising more room than the
		// serving model has is never shown.
		expect(row?.context).toBe(1_000_000);
		expect(row && "trip" in row).toBe(false);
		expect(row?.targets.length).toBe(1);
		// The limit belongs to the row, not to a credential.
		expect(row?.limit).toBe("");

		await rpc.chainAdd({
			key: "deepseek-v4.1-flash",
			modelID: "mimo-v2.6-flash",
			providerID: "p2",
		});
		const after = (await rpc.chains({})) as {
			rows: { key: string; context: number; targets: unknown[] }[];
		};
		const mixed = after.rows.find(
			(entry) => entry.key === "deepseek-v4.1-flash",
		);
		expect(mixed?.targets.length).toBe(2);
		// A second target with a smaller window tightens what the row can be sent
		// into, so the reported window follows the narrowest one, not the first.
		expect(mixed?.context).toBe(200_000);
	});

	test("chainAdd adds a second model from the same provider and rejects exact duplicate", async () => {
		const db = freshDb();
		const rpc = await handlers(db, [
			...connectors,
			model("p1", "p1-extra", 400_000, PACKAGE, "P1 Extra"),
			model("p2", "other-model", 100_000, PACKAGE, "Other Model"),
		]);

		const added = (await rpc.chainAdd({
			key: "deepseek-v4.1-flash",
			modelID: "p1-extra",
			providerID: "p1",
		})) as { ok: boolean };
		expect(added.ok).toBe(true);
		expect(
			getStoredChain(db, "deepseek-v4.1-flash")?.targets.map(
				(target) => `${target.providerID}/${target.modelID}`,
			),
		).toEqual(["p1/deepseek-v4.1-flash", "p1/p1-extra"]);

		const duplicate = (await rpc.chainAdd({
			key: "deepseek-v4.1-flash",
			modelID: "p1-extra",
			providerID: "p1",
		})) as { message: string; ok: boolean };
		expect(duplicate.ok).toBe(false);
		expect(duplicate.message).toContain("already in this chain");

		const created = (await rpc.chainCreate({
			modelID: "other-model",
			providerID: "p2",
		})) as { key: string; ok: boolean };
		expect(created.ok).toBe(true);
		const otherAdded = (await rpc.chainAdd({
			key: created.key,
			modelID: "p1-extra",
			providerID: "p1",
		})) as { ok: boolean };
		expect(otherAdded.ok).toBe(true);
		expect(
			getStoredChain(db, created.key)?.targets.map(
				(target) => `${target.providerID}/${target.modelID}`,
			),
		).toEqual(["p2/other-model", "p1/p1-extra"]);
	});

	test("chainAdd accepts a model whose package differs from the row", async () => {
		const db = freshDb();
		const rpc = await handlers(db, [
			...connectors,
			model("p2", "claude-opus-5-5", 200_000, OTHER_PACKAGE),
		]);

		const added = (await rpc.chainAdd({
			key: "deepseek-v4.1-flash",
			modelID: "claude-opus-5-5",
			providerID: "p2",
		})) as { ok: boolean };
		expect(added.ok).toBe(true);
		const stored = getStoredChain(db, "deepseek-v4.1-flash");
		expect(stored?.targets.map((target) => target.modelID)).toEqual([
			"deepseek-v4.1-flash",
			"claude-opus-5-5",
		]);
		// The target keeps its own package; the row's package is only the
		// pre-v3 fallback.
		expect(
			stored?.targets.find((target) => target.modelID === "claude-opus-5-5")
				?.package,
		).toBe(OTHER_PACKAGE);

		const duplicate = (await rpc.chainAdd({
			key: "deepseek-v4.1-flash",
			modelID: "claude-opus-5-5",
			providerID: "p2",
		})) as { message: string; ok: boolean };
		expect(duplicate.ok).toBe(false);
		expect(duplicate.message).toContain("already in this chain");
	});

	test("chainMove and chainRemove address repeated providers by modelID and reject ambiguity", async () => {
		const db = freshDb();
		const data = [
			model("p1", "m1", 200_000, PACKAGE, "M1"),
			model("p1", "m2", 1_000_000, PACKAGE, "M2"),
			model("p2", "m1", 200_000, PACKAGE, "P2 M1"),
		];
		saveChain(db, {
			familyKey: "m1",
			label: "M1",
			package: PACKAGE,
			targets: [
				{
					baseURL: "https://p1.invalid/v1",
					modelID: "m1",
					providerID: "p1",
				},
				{
					baseURL: "https://p1.invalid/v1",
					modelID: "m2",
					providerID: "p1",
				},
			],
		});
		const rpc = await handlers(db, data);
		const keys = () =>
			getStoredChain(db, "m1")?.targets.map(
				(target) => `${target.providerID}/${target.modelID}`,
			);

		const ambiguousMove = (await rpc.chainMove({
			direction: "down",
			key: "m1",
			providerID: "p1",
		})) as { message: string; ok: boolean };
		expect(ambiguousMove.ok).toBe(false);
		expect(ambiguousMove.message).toContain("Name the model");
		expect(keys()).toEqual(["p1/m1", "p1/m2"]);

		const moved = (await rpc.chainMove({
			direction: "up",
			key: "m1",
			modelID: "m2",
			providerID: "p1",
		})) as { ok: boolean };
		expect(moved.ok).toBe(true);
		expect(keys()).toEqual(["p1/m2", "p1/m1"]);

		const dragged = (await rpc.chainMove({
			key: "m1",
			modelID: "m2",
			providerID: "p1",
			to: 1,
		})) as { ok: boolean };
		expect(dragged.ok).toBe(true);
		expect(keys()).toEqual(["p1/m1", "p1/m2"]);

		const ambiguousRemove = (await rpc.chainRemove({
			key: "m1",
			providerID: "p1",
		})) as { message: string; ok: boolean };
		expect(ambiguousRemove.ok).toBe(false);
		expect(ambiguousRemove.message).toContain("Name the model");
		expect(keys()).toEqual(["p1/m1", "p1/m2"]);

		const removed = (await rpc.chainRemove({
			key: "m1",
			modelID: "m1",
			providerID: "p1",
		})) as { ok: boolean };
		expect(removed.ok).toBe(true);
		expect(keys()).toEqual(["p1/m2"]);
	});

	test("listChainRows marks only the served and first picked target of a repeated provider", async () => {
		const db = freshDb();
		const data = [
			model("p1", "m1", 200_000, PACKAGE, "M1"),
			model("p1", "m2", 1_000_000, PACKAGE, "M2"),
			model("p2", "m1", 200_000, PACKAGE, "P2 M1"),
		];
		saveChain(db, {
			familyKey: "m1",
			label: "M1",
			package: PACKAGE,
			targets: [
				{
					baseURL: "https://p1.invalid/v1",
					modelID: "m1",
					providerID: "p1",
				},
				{
					baseURL: "https://p1.invalid/v1",
					modelID: "m2",
					providerID: "p1",
				},
				{
					baseURL: "https://p2.invalid/v1",
					modelID: "m1",
					providerID: "p2",
				},
			],
		});
		noteServed(db, "m1", { alias: "a", modelID: "m2", providerID: "p1" });
		const rpc = await handlers(db, data);
		type Listed = {
			rows: {
				key: string;
				targets: { modelID: string; providerID: string; state: string }[];
			}[];
		};
		const states = async () => {
			const listed = (await rpc.chains({})) as Listed;
			const row = listed.rows.find((entry) => entry.key === "m1");
			return Object.fromEntries(
				(row?.targets ?? []).map((target) => [
					`${target.providerID}/${target.modelID}`,
					target.state,
				]),
			);
		};

		const first = await states();
		expect(first["p1/m2"]).toContain("in use");
		expect(first["p1/m1"]).not.toContain("in use");

		writeUsePin(db, "p1", "a");
		const second = await states();
		expect(second["p1/m1"]).toContain("pending");
		expect(second["p1/m2"]).not.toContain("pending");
		expect(second["p1/m2"]).toContain("in use");
		expect(second["p2/m1"]).not.toContain("pending");
		expect(second["p2/m1"]).not.toContain("in use");
	});

	test("two sessions on one row mark both providers and targets in use", async () => {
		const db = freshDb();
		const data = [
			model("p1", "m1", 200_000, PACKAGE, "P1 M1"),
			model("p2", "m1", 200_000, PACKAGE, "P2 M1"),
		];
		saveChain(db, {
			familyKey: "m1",
			label: "M1",
			package: PACKAGE,
			targets: [
				{
					baseURL: "https://p1.invalid/v1",
					modelID: "m1",
					providerID: "p1",
				},
				{
					baseURL: "https://p2.invalid/v1",
					modelID: "m1",
					providerID: "p2",
				},
			],
		});
		const at = Date.now();
		noteServed(
			db,
			"m1",
			{
				alias: "a",
				modelID: "m1",
				providerID: "p1",
				sessionID: "s1",
			},
			at,
		);
		noteServed(
			db,
			"m1",
			{
				alias: "a",
				modelID: "m1",
				providerID: "p2",
				sessionID: "s2",
			},
			at + 1,
		);
		const rpc = await handlers(db, data);

		const serving = (await rpc.inUse({})) as {
			entries: {
				alias: string;
				familyKey: string;
				providerID: string;
				sessionID?: string;
			}[];
		};
		expect(serving.entries).toHaveLength(2);
		expect(
			serving.entries
				.map((entry) => `${entry.sessionID}:${entry.providerID}/${entry.alias}`)
				.sort(),
		).toEqual(["s1:p1/a", "s2:p2/a"]);

		const listed = (await rpc.list({})) as {
			accounts: { alias: string; inUse: boolean; providerID: string }[];
		};
		expect(
			listed.accounts
				.filter((account) => account.inUse)
				.map((account) => `${account.providerID}/${account.alias}`)
				.sort(),
		).toEqual(["p1/a", "p2/a"]);

		const chains = (await rpc.chains({})) as {
			rows: {
				key: string;
				targets: { modelID: string; providerID: string; state: string }[];
			}[];
		};
		const row = chains.rows.find((entry) => entry.key === "m1");
		const states = Object.fromEntries(
			(row?.targets ?? []).map((target) => [
				`${target.providerID}/${target.modelID}`,
				target.state,
			]),
		);
		expect(states["p1/m1"]).toContain("in use");
		expect(states["p2/m1"]).toContain("in use");
	});

	test("chainMove rejects an unknown row", async () => {
		const db = freshDb();
		const rpc = await handlers(db);

		const reply = (await rpc.chainMove({
			direction: "up",
			key: "no-such-row",
			providerID: "p1",
		})) as { ok: boolean };
		expect(reply.ok).toBe(false);
	});

	test("a chain drop names the slot it landed on", async () => {
		const db = freshDb();
		const rpc = await handlers(db);

		await rpc.chainAdd({
			key: "deepseek-v4.1-flash",
			modelID: "mimo-v2.6-flash",
			providerID: "p2",
		});

		const reply = (await rpc.chainMove({
			key: "deepseek-v4.1-flash",
			providerID: "p2",
			to: 0,
		})) as { ok: boolean };

		expect(reply.ok).toBe(true);
		expect(
			getStoredChain(db, "deepseek-v4.1-flash")?.targets.map(
				(target) => target.providerID,
			)[0],
		).toBe("p2");
	});

	test("priority carries provider names", async () => {
		const db = freshDb();
		const rpc = await handlers(db);

		const listed = (await rpc.priority({})) as {
			entries: { name: string; providerID: string }[];
		};
		expect(listed.entries[0]?.name).toBe("Provider One");
	});

	test("priority still lists providers when names are unavailable", async () => {
		const db = freshDb();
		const rpc = await handlersFailingProviderList(db);

		const listed = (await rpc.priority({})) as {
			entries: { freeOnly: boolean; name: string; providerID: string }[];
		};
		const entry = listed.entries.find((row) => row.providerID === "p1");
		expect(entry?.name).toBe("p1");
		expect(entry?.freeOnly).toBe(false);
	});

	test("priority lists one row per credential, in the routing order", async () => {
		const db = freshDb();
		saveAccount(db, "p1", "b", { key: "k3", type: "api" });
		const rpc = await handlers(db);

		const listed = (await rpc.priority({})) as {
			entries: {
				alias: string;
				assumeWindows?: boolean;
				providerID: string;
				position: number;
			}[];
		};
		expect(
			listed.entries.map((row) => `${row.providerID}/${row.alias}`),
		).toEqual(["p1/a", "p2/a", "p1/b"]);
		expect(listed.entries.map((row) => row.position)).toEqual([0, 1, 2]);
		// Window borrowing is a global setting now, not a provider row switch.
		expect(listed.entries.every((row) => !("assumeWindows" in row))).toBe(true);
	});

	test("the switches apply to one credential, not its provider", async () => {
		const db = freshDb();
		saveAccount(db, "p1", "b", { key: "k3", type: "api" });
		const rpc = await handlers(db);

		await rpc.setFreeOnly({ alias: "b", enabled: true, providerID: "p1" });
		await rpc.setEnabled({ alias: "b", enabled: false, providerID: "p1" });

		expect(getAccount(db, "p1", "b")?.freeOnly).toBe(true);
		expect(getAccount(db, "p1", "b")?.disabled).toBe(true);
		expect(getAccount(db, "p1", "a")?.freeOnly).toBe(false);
		expect(getAccount(db, "p1", "a")?.disabled).toBe(false);
	});

	test("an arrow moves one credential through the order", async () => {
		const db = freshDb();
		const rpc = await handlers(db);

		await rpc.move({ alias: "a", direction: "down", providerID: "p1" });

		expect(
			orderedAccounts(db).map((row) => `${row.providerID}/${row.alias}`),
		).toEqual(["p2/a", "p1/a"]);
	});

	test("a drop names the slot, not a number of steps", async () => {
		const db = freshDb();
		saveAccount(db, "p3", "a", { key: "k3", type: "api" });
		const rpc = await handlers(db);

		expect(orderedAccounts(db).map((row) => row.providerID)).toEqual([
			"p1",
			"p2",
			"p3",
		]);

		// The top row dropped on the last slot: one call, two places, which the
		// step control could not have done without being pressed twice.
		await rpc.move({ alias: "a", providerID: "p1", to: 2 });

		expect(orderedAccounts(db).map((row) => row.providerID)).toEqual([
			"p2",
			"p3",
			"p1",
		]);
	});

	test("a drop on a credential the store does not have is refused", async () => {
		const db = freshDb();
		const rpc = await handlers(db);

		const reply = (await rpc.move({
			alias: "gone",
			providerID: "p1",
			to: 0,
		})) as { ok: boolean };

		expect(reply.ok).toBe(false);
	});

	test("chainCreate starts a custom row from one model", async () => {
		const db = freshDb();
		const rpc = await handlers(db);

		const created = (await rpc.chainCreate({
			modelID: "mimo-v2.6-flash",
			providerID: "p2",
		})) as { key?: string; ok: boolean };

		expect(created.ok).toBe(true);
		expect(created.key).toBe("mimo-v2.6-flash");
		const stored = getStoredChain(db, "mimo-v2.6-flash");
		expect(stored?.targets.map((target) => target.providerID)).toEqual(["p2"]);
		expect(stored?.label).toBe("MiMo V2.6 Flash");

		const listed = (await rpc.chains({})) as {
			rows: { key: string; stored: boolean; targets: unknown[] }[];
		};
		const row = listed.rows.find((entry) => entry.key === "mimo-v2.6-flash");
		expect(row?.stored).toBe(true);
		expect(row?.targets.length).toBe(1);
	});

	test("a custom row keeps the connector's own name for each target", async () => {
		const db = freshDb();
		saveAccount(db, "p3", "a", { key: "k3", type: "api" });
		const rpc = (await registerBalancerRpc({
			ctx: workingCtx([
				model(
					"p1",
					"deepseek-v4.1-flash",
					1_000_000,
					PACKAGE,
					"DeepSeek V4.1 Flash 1017",
				),
				model(
					"p3",
					"deepseek-v4.1-flash",
					1_000_000,
					PACKAGE,
					"DeepSeek V4.1 Flash",
				),
			]),
			db,
		})) as unknown as Record<string, (input: unknown) => Promise<unknown>>;
		const created = (await rpc.chainCreate({
			modelID: "deepseek-v4.1-flash",
			providerID: "p1",
		})) as { key?: string };
		expect(created.key).toBe("deepseek-v4.1-flash-1017");
		await rpc.chainAdd({
			key: String(created.key),
			modelID: "deepseek-v4.1-flash",
			providerID: "p3",
		});
		invalidateCatalog();

		const listed = (await rpc.chains({})) as {
			rows: {
				key: string;
				targets: { modelID: string; name: string; providerID: string }[];
			}[];
		};
		const row = listed.rows.find(
			(entry) => entry.key === "deepseek-v4.1-flash-1017",
		);
		// A stored chain is built from the ids in the store, but the row still
		// has to say what each provider calls that model: the ids repeat across
		// a row and the names are what tell them apart.
		expect(row?.targets.map((target) => target.name)).toEqual([
			"DeepSeek V4.1 Flash 1017",
			"DeepSeek V4.1 Flash",
		]);
		expect(row?.targets[0]?.modelID).toBe("deepseek-v4.1-flash");
	});

	test("a free-only credential shows the model it will actually use", async () => {
		const db = freshDb();
		saveAccount(db, "p3", "a", { key: "k3", type: "api" });
		const rpc = (await registerBalancerRpc({
			ctx: workingCtx([
				...connectors,
				model("p1", "deepseek-v4.1-flash-free", 200_000),
				model("p3", "deepseek-v4.1-flash", 1_000_000),
			]),
			db,
		})) as unknown as Record<string, (input: unknown) => Promise<unknown>>;
		setAccountFreeOnly(db, "p1", "a", true);
		invalidateCatalog();

		const listed = (await rpc.chains({})) as {
			rows: {
				key: string;
				targets: { modelID: string; providerID: string; resolved: string }[];
			}[];
		};
		const row = listed.rows.find(
			(entry) => entry.key === "deepseek-v4.1-flash",
		);
		const paid = row?.targets.find((target) => target.providerID === "p1");
		expect(paid?.modelID).toBe("deepseek-v4.1-flash");
		expect(paid?.resolved).toBe("deepseek-v4.1-flash-free");
	});

	test("a parked free-only credential still shows the free model it will use", async () => {
		const db = freshDb();
		saveAccount(db, "p3", "a", { key: "k3", type: "api" });
		const rpc = (await registerBalancerRpc({
			ctx: workingCtx([
				...connectors,
				model("p1", "deepseek-v4.1-flash-free", 200_000),
				model("p3", "deepseek-v4.1-flash", 1_000_000),
			]),
			db,
		})) as unknown as Record<string, (input: unknown) => Promise<unknown>>;
		setAccountFreeOnly(db, "p1", "a", true);
		invalidateCatalog();
		// The row must keep saying which model this target sends while its key
		// sits out a park: the park is temporary and the `state` marker already
		// reports it, so losing the free spelling here is losing the answer to
		// "is a free model in play".
		markRateLimited(db, "p1", "a");

		const listed = (await rpc.chains({})) as {
			rows: {
				key: string;
				targets: { modelID: string; providerID: string; resolved: string }[];
			}[];
		};
		const row = listed.rows.find(
			(entry) => entry.key === "deepseek-v4.1-flash",
		);
		const free = row?.targets.find((target) => target.providerID === "p1");
		expect(free?.resolved).toBe("deepseek-v4.1-flash-free");
	});

	test("a free-only credential whose provider has no free spelling keeps the paid id", async () => {
		const db = freshDb();
		const rpc = (await registerBalancerRpc({
			ctx: workingCtx(connectors),
			db,
		})) as unknown as Record<string, (input: unknown) => Promise<unknown>>;
		setAccountFreeOnly(db, "p1", "a", true);
		invalidateCatalog();

		const listed = (await rpc.chains({})) as {
			rows: {
				key: string;
				targets: {
					modelID: string;
					providerID: string;
					resolved: string;
					state: string;
				}[];
			}[];
		};
		const row = listed.rows.find(
			(entry) => entry.key === "deepseek-v4.1-flash",
		);
		const paid = row?.targets.find((target) => target.providerID === "p1");
		// p1 offers no `-free` spelling, so free-only cannot substitute and the
		// id it was configured with is the one the row must show. It also cannot
		// serve this target at all, so the row must not advertise it as available.
		expect(paid?.resolved).toBe("deepseek-v4.1-flash");
		expect(paid?.state).toBe("unavailable");
	});

	test("chainModels lists only routable models for a provider", async () => {
		const db = freshDb();
		const rpc = await handlers(db);

		const listed = (await rpc.chainModels({ providerID: "p2" })) as {
			models: { modelID: string }[];
		};
		expect(listed.models.map((entry) => entry.modelID)).toEqual([
			"mimo-v2.6-flash",
		]);
	});

	test("chainModels lists every routable provider model", async () => {
		const db = freshDb();
		const rpc = await handlers(db, [
			...connectors,
			model("p2", "claude-fable-5-1", 200_000, PACKAGE, "Claude Fable 5.1"),
			model(
				"p2",
				"claude-fable-5-1",
				200_000,
				"@opencode/ai/providers/anthropic-compatible",
				"Claude Fable 5.1",
			),
			model("p2", "gemini-6-pro", 200_000, "@opencode/ai/providers/google"),
			model("p2", "gpt-6", 200_000, "@opencode/ai/providers/openai/responses"),
			model(
				"p2",
				"vercel-alpha",
				200_000,
				"@opencode/ai/providers/vercel-ai-gateway",
			),
		]);

		// The legacy `package` key is still accepted, but it no longer filters:
		// every package the provider routes is offered to every row.
		const listed = (await rpc.chainModels({
			package: PACKAGE,
			providerID: "p2",
		})) as { models: { modelID: string }[] };
		expect(listed.models.map((entry) => entry.modelID).sort()).toEqual([
			"claude-fable-5-1",
			"gemini-6-pro",
			"gpt-6",
			"mimo-v2.6-flash",
			"vercel-alpha",
		]);
	});

	test("chainAdd stores Responses and Google targets with their own packages", async () => {
		const db = freshDb();
		const openaiResponses = "@opencode/ai/providers/openai/responses";
		const openResponses = "@opencode/ai/providers/openai-compatible/responses";
		const google = "@opencode/ai/providers/google";
		const googleInteractions = "@opencode/ai/providers/google/interactions";
		const rpc = await handlers(db, [
			...connectors,
			model("p2", "gpt-5.5-responses", 200_000, openaiResponses),
			model("p2", "generic-responses", 200_000, openResponses),
			model("p2", "gemini-6-pro", 200_000, google),
			model("p2", "interactions-6", 200_000, googleInteractions),
		]);

		const listed = (await rpc.chainModels({
			package: PACKAGE,
			providerID: "p2",
		})) as { models: { modelID: string }[] };
		expect(listed.models.map((entry) => entry.modelID).sort()).toEqual([
			"gemini-6-pro",
			"generic-responses",
			"gpt-5.5-responses",
			"interactions-6",
			"mimo-v2.6-flash",
		]);

		const foreign = [
			["gpt-5.5-responses", openaiResponses],
			["generic-responses", openResponses],
			["gemini-6-pro", google],
			["interactions-6", googleInteractions],
		] as const;
		for (const [modelID, pkg] of foreign) {
			const added = (await rpc.chainAdd({
				key: "deepseek-v4.1-flash",
				modelID,
				providerID: "p2",
			})) as { ok: boolean };
			expect(added.ok).toBe(true);
			const target = getStoredChain(db, "deepseek-v4.1-flash")?.targets.find(
				(entry) => entry.modelID === modelID,
			);
			expect(target?.package).toBe(pkg);
		}
	});
});

describe("log rpc", () => {
	test("log reports what the balancer did and can be cleared", async () => {
		const db = freshDb();
		const rpc = await handlers(db);

		await rpc.setBalancing({ enabled: false });
		const listed = (await rpc.log({})) as {
			entries: { kind: string; text: string }[];
		};
		expect(
			listed.entries.some((entry) => entry.text.includes("balancing off")),
		).toBe(true);

		await rpc.clearLog({});
		const cleared = (await rpc.log({})) as { entries: unknown[] };
		expect(cleared.entries).toEqual([]);
	});
});

describe("context limit rpc", () => {
	test("the global limit reads as its default until it is set", async () => {
		const rpc = await handlers(freshDb());

		expect(await rpc.contextLimit({})).toEqual({ value: "" });
	});

	test("a set limit is reported back as typed, and empty restores the default", async () => {
		const rpc = await handlers(freshDb());

		const share = (await rpc.setContextLimit({ value: "35%" })) as {
			ok: boolean;
		};
		expect(share.ok).toBe(true);
		expect(await rpc.contextLimit({})).toEqual({ value: "35%" });

		// The same field takes a size in thousands, kept as typed so the panel
		// reads back what was written.
		const size = (await rpc.setContextLimit({ value: "200" })) as {
			ok: boolean;
		};
		expect(size.ok).toBe(true);
		expect(await rpc.contextLimit({})).toEqual({ value: "200" });

		await rpc.setContextLimit({ value: "" });
		expect(await rpc.contextLimit({})).toEqual({ value: "" });
	});

	test("the buffer round-trips, and what it cannot read it refuses", async () => {
		const rpc = await handlers(freshDb());
		expect(await rpc.contextBuffer({})).toEqual({
			enforce: "always",
			value: "",
		});

		const set = (await rpc.setContextBuffer({ value: "20" })) as {
			ok: boolean;
		};
		expect(set.ok).toBe(true);
		expect(await rpc.contextBuffer({})).toEqual({
			enforce: "always",
			value: "20",
		});

		// A refused value leaves the working one in place rather than clearing it.
		const refused = (await rpc.setContextBuffer({ value: "lots" })) as {
			message: string;
			ok: boolean;
		};
		expect(refused.ok).toBe(false);
		expect(refused.message.length).toBeGreaterThan(0);
		expect(await rpc.contextBuffer({})).toEqual({
			enforce: "always",
			value: "20",
		});

		await rpc.setContextBuffer({ value: "" });
		expect(await rpc.contextBuffer({})).toEqual({
			enforce: "always",
			value: "",
		});
	});

	test("when the buffer is enforced round-trips, and a third state is refused", async () => {
		const rpc = await handlers(freshDb());
		expect(((await rpc.contextBuffer({})) as { enforce: string }).enforce).toBe(
			"always",
		);

		const necessary = (await rpc.setBufferEnforce({
			value: "necessary",
		})) as { ok: boolean };
		expect(necessary.ok).toBe(true);
		// It changes the rule, not the value: an empty field stays empty.
		expect(await rpc.contextBuffer({})).toEqual({
			enforce: "necessary",
			value: "",
		});

		const refused = (await rpc.setBufferEnforce({ value: "sometimes" })) as {
			message: string;
			ok: boolean;
		};
		expect(refused.ok).toBe(false);
		expect(refused.message.length).toBeGreaterThan(0);
		expect(((await rpc.contextBuffer({})) as { enforce: string }).enforce).toBe(
			"necessary",
		);

		await rpc.setBufferEnforce({ value: "always" });
		expect(((await rpc.contextBuffer({})) as { enforce: string }).enforce).toBe(
			"always",
		);
	});

	test("a limit is outside what it may be, and nothing is stored", async () => {
		const rpc = await handlers(freshDb());

		for (const value of ["0%", "0", "-5", "abc", "101%", "2m"]) {
			const result = (await rpc.setContextLimit({ value })) as {
				message: string;
				ok: boolean;
			};
			expect(result.ok).toBe(false);
			expect(result.message.length).toBeGreaterThan(0);
		}
		expect(await rpc.contextLimit({})).toEqual({ value: "" });
	});

	test("a model's limit is reported on its own row", async () => {
		const db = freshDb();
		const rpc = await handlers(db);

		const set = (await rpc.setModelLimit({
			key: "deepseek-v4.1-flash",
			value: "50%",
		})) as { ok: boolean };
		expect(set.ok).toBe(true);

		const listed = (await rpc.chains({})) as {
			rows: {
				key: string;
				limit: string;
				targets: { limit?: string; providerID: string }[];
			}[];
		};
		const row = listed.rows.find(
			(entry) => entry.key === "deepseek-v4.1-flash",
		);
		expect(row?.limit).toBe("50%");
		// One limit for the model, so no credential carries a private one.
		expect(row?.targets.every((target) => target.limit === undefined)).toBe(
			true,
		);
		expect(row?.targets.length).toBeGreaterThan(0);

		// Clearing it hands the model back to the global limit.
		await rpc.setModelLimit({ key: "deepseek-v4.1-flash", value: "" });
		const after = (await rpc.chains({})) as {
			rows: { key: string; limit: string }[];
		};
		expect(
			after.rows.find((entry) => entry.key === "deepseek-v4.1-flash")?.limit,
		).toBe("");
	});

	test("contextMode and contextLimit answer the panel's first read", async () => {
		const db = freshDb();
		const rpc = await handlers(db);
		await rpc.contextMode({});
		await rpc.contextLimit({});
	});
	test("the context mode and rolling keep round-trip, and bad values are refused", async () => {
		const rpc = await handlers(freshDb());
		expect(await rpc.contextMode({})).toEqual({
			activeTurnTrim: false,
			keep: "",
			mode: "compact",
			toolResultCollapse: false,
		});

		const rolling = (await rpc.setContextMode({ value: "rolling" })) as {
			ok: boolean;
		};
		expect(rolling.ok).toBe(true);
		expect(await rpc.contextMode({})).toEqual({
			activeTurnTrim: false,
			keep: "",
			mode: "rolling",
			toolResultCollapse: false,
		});

		const badMode = (await rpc.setContextMode({ value: "sometimes" })) as {
			message: string;
			ok: boolean;
		};
		expect(badMode.ok).toBe(false);
		expect(badMode.message).toContain("trim");
		expect(((await rpc.contextMode({})) as { mode: string }).mode).toBe(
			"rolling",
		);

		const trim = (await rpc.setContextMode({ value: "trim" })) as {
			ok: boolean;
		};
		expect(trim.ok).toBe(true);
		expect(await rpc.contextMode({})).toEqual({
			activeTurnTrim: false,
			keep: "",
			mode: "trim",
			toolResultCollapse: false,
		});
		await rpc.setContextMode({ value: "rolling" });

		const keep = (await rpc.setContextKeep({ value: "20" })) as {
			ok: boolean;
		};
		expect(keep.ok).toBe(true);
		expect(await rpc.contextMode({})).toEqual({
			activeTurnTrim: false,
			keep: "20",
			mode: "rolling",
			toolResultCollapse: false,
		});

		const sharedKeep = (await rpc.setContextKeep({ value: "10%" })) as {
			ok: boolean;
		};
		expect(sharedKeep.ok).toBe(true);
		expect(await rpc.contextMode({})).toEqual({
			activeTurnTrim: false,
			keep: "10%",
			mode: "rolling",
			toolResultCollapse: false,
		});

		// A malformed keep is refused and leaves the stored value alone.
		const badKeep = (await rpc.setContextKeep({ value: "10%%" })) as {
			message: string;
			ok: boolean;
		};
		expect(badKeep.ok).toBe(false);
		expect(badKeep.message.length).toBeGreaterThan(0);
		expect(await rpc.contextMode({})).toEqual({
			activeTurnTrim: false,
			keep: "10%",
			mode: "rolling",
			toolResultCollapse: false,
		});

		await rpc.setContextKeep({ value: "" });
		expect(await rpc.contextMode({})).toEqual({
			activeTurnTrim: false,
			keep: "",
			mode: "rolling",
			toolResultCollapse: false,
		});
	});
	test("the context mode read carries both switches and defaults off", async () => {
		const rpc = await handlers(freshDb());
		expect(await rpc.contextMode({})).toMatchObject({
			activeTurnTrim: false,
			toolResultCollapse: false,
		});
		expect(
			(await rpc.setActiveTurnTrim({ enabled: true })) as { ok: boolean },
		).toMatchObject({ ok: true });
		expect(await rpc.contextMode({})).toMatchObject({
			activeTurnTrim: true,
			toolResultCollapse: false,
		});
		expect(
			(await rpc.setToolResultCollapse({ enabled: true })) as { ok: boolean },
		).toMatchObject({ ok: true });
		expect(await rpc.contextMode({})).toMatchObject({
			activeTurnTrim: true,
			toolResultCollapse: true,
		});
		expect(
			(await rpc.setActiveTurnTrim({ enabled: false })) as { ok: boolean },
		).toMatchObject({ ok: true });
		expect(await rpc.contextMode({})).toMatchObject({
			activeTurnTrim: false,
			toolResultCollapse: false,
		});
	});
	test("setToolResultCollapse is refused while active trim is off", async () => {
		const rpc = await handlers(freshDb());
		const before = await rpc.contextMode({});
		const refused = (await rpc.setToolResultCollapse({ enabled: true })) as {
			message: string;
			ok: boolean;
		};
		expect(refused.ok).toBe(false);
		expect(refused.message).toContain("active-turn trim");
		expect(await rpc.contextMode({})).toEqual(before);
	});
	test("the global unknown window round-trips four modes and refuses bad values", async () => {
		const rpc = await handlers(freshDb());
		expect(await rpc.unknownWindow({})).toEqual({ mode: "auto", value: "" });

		for (const mode of ["largest", "smallest", "manual", "auto"] as const) {
			const changed = (await rpc.setUnknownWindowMode({ mode })) as {
				ok: boolean;
			};
			expect(changed.ok).toBe(true);
			expect(await rpc.unknownWindow({})).toEqual({ mode, value: "" });
		}

		await rpc.setUnknownWindowMode({ mode: "manual" });
		const size = (await rpc.setUnknownWindowSize({ value: "200" })) as {
			ok: boolean;
		};
		expect(size.ok).toBe(true);
		expect(await rpc.unknownWindow({})).toEqual({
			mode: "manual",
			value: "200",
		});

		for (const mode of ["largest", "smallest", "auto"] as const) {
			const changed = (await rpc.setUnknownWindowMode({ mode })) as {
				ok: boolean;
			};
			expect(changed.ok).toBe(true);
			expect(await rpc.unknownWindow({})).toEqual({ mode, value: "200" });
		}
		await rpc.setUnknownWindowMode({ mode: "manual" });

		const badMode = (await rpc.setUnknownWindowMode({
			mode: "sometimes",
		})) as { message: string; ok: boolean };
		expect(badMode.ok).toBe(false);
		expect(badMode.message.length).toBeGreaterThan(0);
		const badAlias = (await rpc.setUnknownWindowMode({
			mode: "custom",
		})) as { message: string; ok: boolean };
		expect(badAlias.ok).toBe(false);
		expect(badAlias.message.length).toBeGreaterThan(0);

		const badSize = (await rpc.setUnknownWindowSize({
			value: "10%",
		})) as { message: string; ok: boolean };
		expect(badSize.ok).toBe(false);
		expect(badSize.message.length).toBeGreaterThan(0);
		expect(await rpc.unknownWindow({})).toEqual({
			mode: "manual",
			value: "200",
		});

		await rpc.setUnknownWindowSize({ value: "" });
		expect(await rpc.unknownWindow({})).toEqual({ mode: "manual", value: "" });
	});
	test("a model's own size is accepted and kept as typed", async () => {
		const rpc = await handlers(freshDb());

		const set = (await rpc.setModelLimit({
			key: "deepseek-v4.1-flash",
			value: "200",
		})) as { ok: boolean };
		expect(set.ok).toBe(true);

		const listed = (await rpc.chains({})) as {
			rows: { key: string; limit: string }[];
		};
		expect(
			listed.rows.find((entry) => entry.key === "deepseek-v4.1-flash")?.limit,
		).toBe("200");
	});

	test("a limit outside what it may be is refused, and changes nothing", async () => {
		const rpc = await handlers(freshDb());

		const refused = (await rpc.setModelLimit({
			key: "deepseek-v4.1-flash",
			value: "lots",
		})) as { message: string; ok: boolean };
		expect(refused.ok).toBe(false);
		expect(refused.message.length).toBeGreaterThan(0);

		const listed = (await rpc.chains({})) as {
			rows: { key: string; limit: string }[];
		};
		expect(
			listed.rows.find((entry) => entry.key === "deepseek-v4.1-flash")?.limit,
		).toBe("");
	});
});

describe("check-every rpc (rebalance method)", () => {
	test("the interval reads as unset and switched on until it is typed", async () => {
		const rpc = await handlers(freshDb());
		// On until it is turned off, so an install that never touched the field
		// keeps the behaviour it had before the switch existed.
		expect(await rpc.rebalance({})).toMatchObject({ auto: true, value: "" });

		const set = (await rpc.setRebalance({ value: "2h" })) as { ok: boolean };
		expect(set.ok).toBe(true);
		expect(await rpc.rebalance({})).toMatchObject({ auto: true, value: "2h" });

		// Clearing the field puts the built-in interval back, so the panel's
		// placeholder is what describes the behaviour again.
		await rpc.setRebalance({ value: "" });
		expect(await rpc.rebalance({})).toMatchObject({ auto: true, value: "" });
	});

	test("the switch keeps the length, so turning it back on restores it", async () => {
		const rpc = await handlers(freshDb());
		await rpc.setRebalance({ value: "90m" });

		const off = (await rpc.setRebalanceAuto({ enabled: false })) as {
			message: string;
			ok: boolean;
		};
		expect(off.ok).toBe(true);
		expect(off.message).toContain("no longer checked");
		// The length is still reported with the switch off: that is what the
		// field shows and what turning the switch back on would restore.
		expect(await rpc.rebalance({})).toMatchObject({
			auto: false,
			value: "90m",
		});

		const on = (await rpc.setRebalanceAuto({ enabled: true })) as {
			message: string;
			ok: boolean;
		};
		expect(on.ok).toBe(true);
		expect(on.message).toContain("90m");
		expect(await rpc.rebalance({})).toMatchObject({ auto: true, value: "90m" });
	});

	test("typing a length and the switch always agree, both ways", async () => {
		const rpc = await handlers(freshDb());
		await rpc.setRebalance({ value: "0" });
		expect(await rpc.rebalance({})).toMatchObject({ auto: false, value: "0" });

		// A positive length turns the check back on: the field and the switch
		// must not be able to say different things about the same setting.
		for (const value of ["2h", "never", "off", "90m"]) {
			await rpc.setRebalance({ value });
			const shut = value === "never" || value === "off";
			expect(await rpc.rebalance({})).toMatchObject({
				auto: !shut,
				value,
			});
		}
	});

	test("switching on over a stored zero brings the built-in interval back", async () => {
		const rpc = await handlers(freshDb());
		await rpc.setRebalance({ value: "0" });

		// On with the check still off would be a switch that does nothing, so
		// the zero is cleared and the default comes back.
		const on = (await rpc.setRebalanceAuto({ enabled: true })) as {
			message: string;
			ok: boolean;
		};
		expect(on.ok).toBe(true);
		expect(on.message).toContain("5h");
		expect(await rpc.rebalance({})).toMatchObject({ auto: true, value: "" });
	});

	test("what is not a duration is refused and changes nothing", async () => {
		const rpc = await handlers(freshDb());
		await rpc.setRebalance({ value: "90m" });

		for (const value of ["5", "5 hours", "five", "h5"]) {
			const refused = (await rpc.setRebalance({ value })) as {
				message: string;
				ok: boolean;
			};
			expect(refused.ok).toBe(false);
			expect(refused.message.length).toBeGreaterThan(0);
		}
		expect(await rpc.rebalance({})).toMatchObject({ auto: true, value: "90m" });
	});

	test("switching the check off says so, in words that match", async () => {
		const rpc = await handlers(freshDb());
		const off = (await rpc.setRebalance({ value: "0" })) as {
			message: string;
			ok: boolean;
		};
		expect(off.ok).toBe(true);
		expect(off.message).toContain("no longer checked");
		expect(await rpc.rebalance({})).toMatchObject({ auto: false, value: "0" });
	});
});

describe("the published contract", () => {
	// The handler accepted `to` long before the schema did, so a live drag or
	// stepper was refused as invalid input while every unit test passed.
	test("a reorder may name a step or the slot it lands on", () => {
		for (const name of ["move", "chainMove"]) {
			const method = (
				balancerDefinition.methods as Record<string, { input: Schema }>
			)[name];
			const properties = Object.keys(method.input.properties ?? {});
			expect(properties).toContain("to");
			expect(properties).toContain("direction");
			expect(method.input.required ?? []).not.toContain("direction");
			expect(method.input.required ?? []).not.toContain("to");
		}
	});

	test("the published contract allows optional modelID on chainMove and chainRemove", () => {
		for (const name of ["chainMove", "chainRemove"]) {
			const method = (
				balancerDefinition.methods as Record<string, { input: Schema }>
			)[name];
			const properties = Object.keys(method.input.properties ?? {});
			expect(properties).toContain("modelID");
			expect(method.input.required ?? []).not.toContain("modelID");
			expect(method.input.required ?? []).toContain("key");
			expect(method.input.required ?? []).toContain("providerID");
		}
	});
});

describe("use has authority over the rows it names", () => {
	// A row holds only the providers that offer its model, but a pick is made
	// per credential. The provider that answers for the row the user clicked on
	// must not be the only one the pick reaches, and a row that does not hold it
	// at all must gain it — the alternative is a pick the router cannot spend,
	// which is what "I clicked use and it did nothing" was.
	const both = [
		model(
			"p1",
			"deepseek-v4.1-flash",
			1_000_000,
			PACKAGE,
			"DeepSeek V4.1 Flash",
		),
		model("p2", "deepseek-v4.1-flash-1017", 200_000, PACKAGE, "DeepSeek 1017"),
	];

	test("the row gains the picked provider when it was missing", async () => {
		const db = freshDb();
		// p2 sells the same model under its own build tag, so the row has a real
		// route to it once the pick gives it one.
		const rpc = await handlers(db, [
			model(
				"p1",
				"deepseek-v4.1-flash",
				1_000_000,
				PACKAGE,
				"DeepSeek V4.1 Flash",
			),
			model("p3", "glm-5.3", 200_000, PACKAGE, "GLM 5.3"),
			model(
				"p2",
				"deepseek-v4.1-flash-p2",
				200_000,
				PACKAGE,
				"DeepSeek V4.1 Flash P2",
			),
		]);
		const before = (await rpc.chains({})) as { rows: ChainRow[] };
		const row = before.rows.find(
			(entry) => entry.key === "deepseek-v4.1-flash",
		);
		expect(row?.targets.map((target) => target.providerID)).toEqual(["p1"]);

		await rpc.use({ alias: "a", providerID: "p2" });

		const after = (await rpc.chains({})) as { rows: ChainRow[] };
		const updated = after.rows.find(
			(entry) => entry.key === "deepseek-v4.1-flash",
		);
		// The picked provider is a target now, and the row says the pick heads it
		// before any request has been sent.
		expect(updated?.targets.map((target) => target.providerID)).toEqual([
			"p1",
			"p2",
		]);
		expect(
			updated?.targets.find((target) => target.providerID === "p2")?.state,
		).toBe("pending");
		expect(
			updated?.targets.find((target) => target.providerID === "p1")?.state,
		).not.toBe("pending");
	});

	test("a pick that provider cannot serve is refused, not filled with another model", async () => {
		const db = freshDb();
		// p2 sells nothing of the deepseek family. The old behaviour attached
		// whichever id was shortest — `openai/o3` for a real provider — so the
		// row claimed to route deepseek through a model that was not deepseek at
		// all, and every request on that target asked for the wrong model.
		const rpc = await handlers(db, [
			model(
				"p1",
				"deepseek-v4.1-flash",
				1_000_000,
				PACKAGE,
				"DeepSeek V4.1 Flash",
			),
			model("p2", "zzz-unrelated-model", 200_000, PACKAGE, "Unrelated"),
		]);

		await rpc.use({ alias: "a", providerID: "p2" });

		const after = (await rpc.chains({})) as { rows: ChainRow[] };
		const row = after.rows.find((entry) => entry.key === "deepseek-v4.1-flash");
		// The row keeps only the provider that actually serves it.
		expect(row?.targets.map((target) => target.providerID)).toEqual(["p1"]);
	});

	test("one provider's subscription tier is preferred over its credit tier", async () => {
		const db = freshDb();
		// The same weights under two billings: `cline-pass/…` draws on a
		// subscription, the bare vendor id spends credits. They normalise to one
		// family and both score exactly, so the winner was whichever the host
		// listed first — a row pointed at credits while the subscription paid.
		// The bundle namespace is recognisable without naming it: it hosts many
		// vendors' models, where a vendor namespace hosts only its own.
		const rpc = await handlers(db, [
			model(
				"p1",
				"deepseek-v4.1-flash",
				1_000_000,
				PACKAGE,
				"DeepSeek V4.1 Flash",
			),
			// The vendor namespaces: one vendor each.
			model("p2", "deepseek/deepseek-v4.1-flash", 200_000, PACKAGE),
			model("p2", "z-ai/glm-5.3", 200_000, PACKAGE),
			model("p2", "moonshotai/kimi-k3", 200_000, PACKAGE),
			// The bundle namespace: the same vendors' models under one prefix.
			model("p2", "cline-pass/deepseek-v4.1-flash", 200_000, PACKAGE),
			model("p2", "cline-pass/glm-5.3", 200_000, PACKAGE),
			model("p2", "cline-pass/kimi-k3", 200_000, PACKAGE),
		]);

		await rpc.use({ alias: "a", providerID: "p2" });

		const after = (await rpc.chains({})) as { rows: ChainRow[] };
		const row = after.rows.find((entry) => entry.key === "deepseek-v4.1-flash");
		const target = row?.targets.find((entry) => entry.providerID === "p2");
		expect(target?.modelID).toBe("cline-pass/deepseek-v4.1-flash");
	});

	test("a picked credential that was switched off is switched back on", async () => {
		const db = freshDb();
		const rpc = await handlers(db, both);
		await rpc.setEnabled({ alias: "a", enabled: false, providerID: "p2" });
		const off = (await rpc.list({})) as {
			accounts: Array<{
				enabled?: boolean;
				disabled: boolean;
				providerID: string;
			}>;
		};
		expect(
			off.accounts.find((account) => account.providerID === "p2")?.disabled,
		).toBe(true);

		await rpc.use({ alias: "a", providerID: "p2" });

		const on = (await rpc.list({})) as {
			accounts: Array<{
				disabled: boolean;
				pending: boolean;
				providerID: string;
			}>;
		};
		const picked = on.accounts.find((account) => account.providerID === "p2");
		expect(picked?.disabled).toBe(false);
		expect(picked?.pending).toBe(true);
	});
});

type ChainRow = {
	key: string;
	targets: Array<{ providerID: string; modelID?: string; state: string }>;
};

describe("use toggling", () => {
	test("the use contract declares the pending result", () => {
		const output = balancerDefinition.methods.use.output as Schema;
		const pending = output.properties?.pending as { type?: string } | undefined;
		expect(pending).toEqual({ type: "boolean" });
		expect(output.required).toContain("pending");
	});

	test("use toggles pending on and off and leaves the rows normal", async () => {
		const db = freshDb();
		const rpc = await handlers(db);
		const first = (await rpc.use({ alias: "a", providerID: "p1" })) as {
			ok: boolean;
			pending: boolean;
		};
		expect(first.ok).toBe(true);
		expect(first.pending).toBe(true);
		const listed = (await rpc.list({})) as {
			accounts: Array<{
				active: boolean;
				alias: string;
				pending: boolean;
				providerID: string;
			}>;
		};
		const pendingAccount = listed.accounts.find(
			(account) => account.providerID === "p1" && account.alias === "a",
		);
		expect(pendingAccount?.pending).toBe(true);
		const chains = (await rpc.chains({})) as { rows: ChainRow[] };
		const picked = chains.rows
			.find((row) => row.key === "deepseek-v4.1-flash")
			?.targets.find((target) => target.providerID === "p1");
		expect(picked?.state).toBe("pending");

		const second = (await rpc.use({ alias: "a", providerID: "p1" })) as {
			message: string;
			ok: boolean;
			pending: boolean;
		};
		expect(second).toEqual({
			message: "Cleared the pending pick for p1/a.",
			ok: true,
			pending: false,
		});
		const cleared = (await rpc.list({})) as {
			accounts: Array<{
				active: boolean;
				alias: string;
				pending: boolean;
				providerID: string;
			}>;
		};
		const clearedAccount = cleared.accounts.find(
			(account) => account.providerID === "p1" && account.alias === "a",
		);
		expect(clearedAccount?.pending).toBe(false);
		expect(clearedAccount?.active).toBe(true);
		const after = (await rpc.chains({})) as { rows: ChainRow[] };
		const normal = after.rows
			.find((row) => row.key === "deepseek-v4.1-flash")
			?.targets.find((target) => target.providerID === "p1");
		expect(normal?.state).toBe("available");

		const third = (await rpc.use({ alias: "a", providerID: "p1" })) as {
			pending: boolean;
		};
		expect(third.pending).toBe(true);
		const again = (await rpc.chains({})) as { rows: ChainRow[] };
		const repicked = again.rows
			.find((row) => row.key === "deepseek-v4.1-flash")
			?.targets.find((target) => target.providerID === "p1");
		expect(repicked?.state).toBe("pending");
	});

	test("clearing a pending pick keeps the row it adopted and does not re-adopt", async () => {
		const db = freshDb();
		const rpc = await handlers(db, [
			model(
				"p1",
				"deepseek-v4.1-flash",
				1_000_000,
				PACKAGE,
				"DeepSeek V4.1 Flash",
			),
			model(
				"p2",
				"deepseek-v4.1-flash-p2",
				200_000,
				PACKAGE,
				"DeepSeek V4.1 Flash P2",
			),
		]);
		const first = (await rpc.use({ alias: "a", providerID: "p2" })) as {
			pending: boolean;
		};
		expect(first.pending).toBe(true);
		const chain = async () =>
			((await rpc.chains({})) as { rows: ChainRow[] }).rows.find(
				(row) => row.key === "deepseek-v4.1-flash",
			);
		const adopted = await chain();
		expect(adopted?.targets.map((target) => target.providerID)).toEqual([
			"p1",
			"p2",
		]);
		expect(
			adopted?.targets.find((target) => target.providerID === "p2")?.state,
		).toBe("pending");

		const second = (await rpc.use({ alias: "a", providerID: "p2" })) as {
			pending: boolean;
		};
		expect(second.pending).toBe(false);
		const kept = await chain();
		expect(kept?.targets.map((target) => target.providerID)).toEqual([
			"p1",
			"p2",
		]);
		expect(
			kept?.targets.find((target) => target.providerID === "p2")?.state,
		).toBe("available");
		const listed = (await rpc.list({})) as {
			accounts: Array<{
				alias: string;
				pending: boolean;
				providerID: string;
			}>;
		};
		expect(
			listed.accounts.find(
				(account) => account.providerID === "p2" && account.alias === "a",
			)?.pending,
		).toBe(false);
	});

	test("use only clears the exact pending provider and alias through rpc", async () => {
		const db = freshDb();
		saveAccount(db, "p1", "b", { key: "k3", type: "api" });
		const rpc = await handlers(db);
		const pendingOf = async (providerID: string, alias: string) => {
			const listed = (await rpc.list({})) as {
				accounts: Array<{
					alias: string;
					pending: boolean;
					providerID: string;
				}>;
			};
			return listed.accounts.find(
				(account) =>
					account.providerID === providerID && account.alias === alias,
			)?.pending;
		};
		await rpc.use({ alias: "a", providerID: "p1" });
		const moved = (await rpc.use({ alias: "b", providerID: "p1" })) as {
			pending: boolean;
		};
		expect(moved.pending).toBe(true);
		expect(await pendingOf("p1", "a")).toBe(false);
		expect(await pendingOf("p1", "b")).toBe(true);
		const cleared = (await rpc.use({ alias: "b", providerID: "p1" })) as {
			pending: boolean;
		};
		expect(cleared.pending).toBe(false);
		const p2 = (await rpc.use({ alias: "a", providerID: "p2" })) as {
			pending: boolean;
		};
		expect(p2.pending).toBe(true);
		const p1 = (await rpc.use({ alias: "a", providerID: "p1" })) as {
			pending: boolean;
		};
		expect(p1.pending).toBe(true);
		expect(await pendingOf("p1", "a")).toBe(true);
		expect(await pendingOf("p2", "a")).toBe(false);
	});
});

/** A ctx with provider metadata (baseURL) and a model list. */
function richCtx(data: unknown[], providers: unknown[]) {
	return {
		model: { list: async () => ({ data }) },
		provider: { list: async () => ({ data: providers }) },
		rpc: {
			register: async (
				_definition: unknown,
				registered: Record<string, unknown>,
			) => ({
				...registered,
				events: { emit: async () => {} },
			}),
		},
	} as never;
}

describe("chain GUI add with catalog-backed rows (deepinfra shape)", () => {
	const DEEPINFRA_BASE = "https://deepinfra.invalid/v1";
	// Deep Infra publishes its own protocol package, not the default
	// openai-compatible one the chain's row speaks.
	const DEEPINFRA_PACKAGE = "@opencode/ai/providers/deepinfra";

	function deepInfraDb() {
		const db = freshDb();
		saveAccount(db, "deepinfra", "a", { key: "di-key", type: "api" });
		return db;
	}

	async function rpcWithDeepInfra(db: Database, wire?: string) {
		const ctx = richCtx(
			// The host's model list has no deepinfra row at all (declared-only /
			// remote catalog shape), only the other two connectors.
			connectors,
			[
				{
					id: "deepinfra",
					name: "Deep Infra",
					package: wire ?? DEEPINFRA_PACKAGE,
					settings: { baseURL: DEEPINFRA_BASE },
				},
			],
		);
		return (await registerBalancerRpc({ ctx, db })) as unknown as Record<
			string,
			(input: unknown) => Promise<unknown>
		>;
	}

	/** Serve a remote /models catalogue for deepinfra only. */
	async function withCatalogue(body: unknown[], run: () => Promise<void>) {
		const original = globalThis.fetch;
		globalThis.fetch = (async (input: string | URL | Request) => {
			const url = String(input);
			if (url.startsWith(DEEPINFRA_BASE)) {
				return new Response(JSON.stringify({ data: body }), {
					headers: { "content-type": "application/json" },
					status: 200,
				});
			}
			return new Response("{}", { status: 404 });
		}) as unknown as typeof fetch;
		try {
			await run();
		} finally {
			globalThis.fetch = original;
			invalidateRemoteModels();
			invalidateCatalog();
		}
	}

	function warm(db: Database) {
		return withCatalogue(
			[{ context_length: 327_680, id: "deepinfra/deepseek-v4.1-flash" }],
			async () => {
				await refreshRemoteModels(db, [
					{ baseURL: DEEPINFRA_BASE, providerID: "deepinfra" },
				]);
				invalidateCatalog();
			},
		);
	}

	test("chainModels lists a remote row whose provider package differs from the chain's", async () => {
		const db = deepInfraDb();
		await warm(db);
		const rpc = await rpcWithDeepInfra(db);

		// A chain stored for another provider has the row that is the add target.
		// Cold start: the model is in no model.list() row, only the remote catalogue.
		await withCatalogue(
			[{ context_length: 327_680, id: "deepinfra/deepseek-v4.1-flash" }],
			async () => {
				// The remote cache is warmed by a loadCatalog read (the cache-miss
				// path starts a background fetch and returns empty for now).
				await rpc.chains({});
				await new Promise((resolve) => setTimeout(resolve, 10));
				invalidateCatalog();
				const listed = (await rpc.chainModels({
					package: PACKAGE,
					providerID: "deepinfra",
				})) as { models: { modelID: string; name: string }[] };
				// The model's route package is deepinfra's own, but a chat row
				// speaks the openai-compatible protocol the provider implements.
				expect(listed.models.map((entry) => entry.modelID)).toEqual([
					"deepinfra/deepseek-v4.1-flash",
				]);
				expect(listed.models[0]?.name).toBeTypeOf("string");
				expect(Object.keys(listed).sort()).toEqual(["models"]);
			},
		);
	});

	test("chainAdd persists a cross-package Deep Infra target and refuses only the exact duplicate", async () => {
		const db = deepInfraDb();
		await warm(db);
		const rpc = await rpcWithDeepInfra(db);

		await withCatalogue(
			[{ context_length: 327_680, id: "deepinfra/deepseek-v4.1-flash" }],
			async () => {
				await rpc.chains({});
				await new Promise((resolve) => setTimeout(resolve, 10));
				invalidateCatalog();
				// Adding it to another chain persists the catalog-backed target in
				// model_chain_targets, even though its package is deepinfra's own.
				const added = (await rpc.chainAdd({
					key: "mimo-v2.6-flash",
					modelID: "deepinfra/deepseek-v4.1-flash",
					providerID: "deepinfra",
				})) as { message: string; ok: boolean };
				expect(added.ok).toBe(true);
				expect(
					getStoredChain(db, "mimo-v2.6-flash")?.targets.map(
						(target) => `${target.providerID}/${target.modelID}`,
					),
				).toContain("deepinfra/deepinfra/deepseek-v4.1-flash");
				const persisted = db
					.query<{ model_id: string; provider_id: string }, [string]>(
						"SELECT provider_id, model_id FROM model_chain_targets WHERE family_key = ?",
					)
					.all("mimo-v2.6-flash");
				expect(
					persisted.some(
						(entry) =>
							entry.provider_id === "deepinfra" &&
							entry.model_id === "deepinfra/deepseek-v4.1-flash",
					),
				).toBe(true);

				// The exact duplicate in the same chain is still refused visibly.
				const duplicate = (await rpc.chainAdd({
					key: "mimo-v2.6-flash",
					modelID: "deepinfra/deepseek-v4.1-flash",
					providerID: "deepinfra",
				})) as { message: string; ok: boolean };
				expect(duplicate.ok).toBe(false);
				expect(duplicate.message).toContain("already in this chain");
			},
		);
	});

	test("the automatic Deep Infra route joins the chat row and its pair is a duplicate", async () => {
		const db = deepInfraDb();
		await warm(db);
		const rpc = await rpcWithDeepInfra(db);

		await withCatalogue(
			[{ context_length: 327_680, id: "deepinfra/deepseek-v4.1-flash" }],
			async () => {
				await rpc.chains({});
				await new Promise((resolve) => setTimeout(resolve, 10));
				invalidateCatalog();
				const listed = (await rpc.chains({})) as {
					rows: { key: string; targets: { providerID: string }[] }[];
				};
				expect(
					listed.rows.some(
						(row) => row.key === "deepseek-v4.1-flash-deepinfra",
					),
				).toBe(false);
				const chat = listed.rows.find(
					(row) => row.key === "deepseek-v4.1-flash",
				);
				expect(chat?.targets.map((target) => target.providerID)).toContain(
					"deepinfra",
				);
				// The automatic order already carries the remote route on the chat
				// row, so the exact pair is refused as present.
				const automatic = (await rpc.chainAdd({
					key: "deepseek-v4.1-flash",
					modelID: "deepinfra/deepseek-v4.1-flash",
					providerID: "deepinfra",
				})) as { message: string; ok: boolean };
				expect(automatic.ok).toBe(false);
				expect(automatic.message).toContain("already in this chain");
			},
		);
	});

	test("chainCreate also resolves the catalog-backed row, not only ctx.model.list() rows", async () => {
		const db = deepInfraDb();
		await warm(db);
		const rpc = await rpcWithDeepInfra(db);

		await withCatalogue(
			[{ context_length: 327_680, id: "deepinfra/deepseek-v4.1-flash" }],
			async () => {
				await rpc.chains({});
				await new Promise((resolve) => setTimeout(resolve, 10));
				invalidateCatalog();
				const created = (await rpc.chainCreate({
					modelID: "deepinfra/deepseek-v4.1-flash",
					providerID: "deepinfra",
				})) as { key: string; message: string; ok: boolean };
				expect(created.ok).toBe(true);
				expect(
					getStoredChain(db, created.key)?.targets.map(
						(target) => `${target.providerID}/${target.modelID}`,
					),
				).toEqual(["deepinfra/deepinfra/deepseek-v4.1-flash"]);
			},
		);
	});

	test("a model in another chain is offered for a second chain and deduped by modelID", async () => {
		const db = deepInfraDb();
		// Chain A already stores the deepinfra model (another chain's target row).
		saveChain(db, {
			familyKey: "deepseek-v4.1-flash",
			label: "DeepSeek V4.1 Flash",
			package: PACKAGE,
			targets: [
				{
					baseURL: DEEPINFRA_BASE,
					modelID: "deepinfra/deepseek-v4.1-flash",
					providerID: "deepinfra",
				},
			],
		});
		await withCatalogue(
			[
				{ context_length: 327_680, id: "deepinfra/deepseek-v4.1-flash" },
				{ context_length: 327_680, id: "deepinfra/deepseek-v4.1-flash" },
				{ context_length: 200_000, id: "deepinfra/qwen3-coder" },
			],
			async () => {
				await warm(db);
				const rpc = await rpcWithDeepInfra(db);
				await rpc.chains({});
				await new Promise((resolve) => setTimeout(resolve, 10));
				invalidateCatalog();
				const listed = (await rpc.chainModels({
					package: PACKAGE,
					providerID: "deepinfra",
				})) as { models: { modelID: string }[] };
				const ids = listed.models.map((entry) => entry.modelID);
				expect(ids).toContain("deepinfra/deepseek-v4.1-flash");
				expect(ids).toContain("deepinfra/qwen3-coder");
				// Deduped: each model id appears once even though it is already in
				// chain A and was listed twice by the remote catalogue.
				expect(new Set(ids).size).toBe(ids.length);
				expect(
					ids.filter((id) => id === "deepinfra/deepseek-v4.1-flash"),
				).toHaveLength(1);

				// The package key no longer filters: another row's package still
				// sees every model the provider routes, because a row may hold
				// targets of any protocol now.
				const otherWire = (await rpc.chainModels({
					package: OTHER_PACKAGE,
					providerID: "deepinfra",
				})) as { models: { modelID: string }[] };
				expect(otherWire.models.map((entry) => entry.modelID).sort()).toEqual(
					ids.slice().sort(),
				);

				// Adding to the other existing chain works even though chain A has
				// the same provider/model.
				const added = (await rpc.chainAdd({
					key: "mimo-v2.6-flash",
					modelID: "deepinfra/deepseek-v4.1-flash",
					providerID: "deepinfra",
				})) as { message: string; ok: boolean };
				expect(added.ok).toBe(true);
				expect(
					getStoredChain(db, "mimo-v2.6-flash")?.targets.map(
						(target) => `${target.providerID}/${target.modelID}`,
					),
				).toContain("deepinfra/deepinfra/deepseek-v4.1-flash");
			},
		);
	});

	test("use pins Deep Infra on the chat row without storing a chain", async () => {
		const db = deepInfraDb();
		await warm(db);
		const rpc = await rpcWithDeepInfra(db);
		await withCatalogue(
			[{ context_length: 327_680, id: "deepinfra/deepseek-v4.1-flash" }],
			async () => {
				// Warm the remote cache the authority step reads.
				await rpc.chains({});
				await new Promise((resolve) => setTimeout(resolve, 10));
				invalidateCatalog();
				const picked = (await rpc.use({
					alias: "a",
					providerID: "deepinfra",
				})) as { message: string; pending: boolean };
				expect(picked.pending).toBe(true);
				// Deep Infra is already an automatic candidate of the chat row, so
				// the pick is a pending pin rather than a stored chain snapshot.
				expect(getStoredChain(db, "deepseek-v4.1-flash")).toBeUndefined();
				const listed = (await rpc.chains({})) as {
					rows: {
						key: string;
						stored: boolean;
						targets: { providerID: string; state: string }[];
					}[];
				};
				const row = listed.rows.find(
					(entry) => entry.key === "deepseek-v4.1-flash",
				);
				expect(row?.stored).toBe(false);
				expect(
					row?.targets.find((target) => target.providerID === "deepinfra")
						?.state,
				).toBe("pending");
			},
		);
	});

	test("a genuinely empty provider returns [] and chainAdd refuses with a clear message", async () => {
		const db = deepInfraDb();
		await warm(db);
		// Nothing was ever published for the provider's catalogue.
		await withCatalogue([], async () => {
			const rpc = await rpcWithDeepInfra(db);
			const listed = (await rpc.chainModels({
				providerID: "deepinfra",
			})) as { models: { modelID: string }[] };
			expect(listed.models).toEqual([]);
			const refused = (await rpc.chainAdd({
				key: "deepseek-v4.1-flash",
				modelID: "deepinfra/deepseek-v4.1-flash",
				providerID: "deepinfra",
			})) as { message: string; ok: boolean };
			expect(refused.ok).toBe(false);
			expect(refused.message).toMatch(/No routable deepinfra model matches/);
		});
	});

	test("a remote catalogue refresh changes what chainModels offers and a removed provider returns [] without crashing", async () => {
		const db = deepInfraDb();
		await warm(db);
		const rpc = await rpcWithDeepInfra(db);
		await withCatalogue(
			[{ context_length: 100_000, id: "deepinfra/new-model" }],
			async () => {
				await refreshRemoteModels(db, [
					{ baseURL: DEEPINFRA_BASE, providerID: "deepinfra" },
				]);
				invalidateCatalog();
				await rpc.chains({});
				await new Promise((resolve) => setTimeout(resolve, 10));
				invalidateCatalog();
				const listed = (await rpc.chainModels({
					providerID: "deepinfra",
				})) as { models: { modelID: string }[] };
				expect(listed.models.map((entry) => entry.modelID)).toEqual([
					"deepinfra/new-model",
				]);
			},
		);
		// A provider that disappears while the add row is open: empty list, and a
		// subsequent add is refused rather than crashing.
		invalidateRemoteModels();
		invalidateCatalog();
		const removed = await rpcWithDeepInfra(db, undefined);
		void removed;
		const ctx = richCtx(connectors, []);
		const goneRpc = (await registerBalancerRpc({
			ctx,
			db,
		})) as unknown as Record<string, (input: unknown) => Promise<unknown>>;
		const listed = (await goneRpc.chainModels({
			providerID: "deepinfra",
		})) as { models: { modelID: string }[] };
		expect(listed.models).toEqual([]);
	});
});

describe("provider-agnostic adoption", () => {
	test("adoptTarget adopts a provider with no same-wire model", async () => {
		const db = freshDb();
		saveChain(db, {
			familyKey: "deepseek-v4.1-flash",
			label: "DeepSeek V4.1 Flash",
			package: PACKAGE,
			targets: [
				{
					baseURL: "https://p1.invalid/v1",
					modelID: "deepseek-v4.1-flash",
					package: PACKAGE,
					providerID: "p1",
				},
			],
		});
		const ctx = workingCtx([
			...connectors,
			model("p2", "deepseek-v4.1-flash", 200_000, OTHER_PACKAGE),
		]);
		invalidateCatalog();
		const catalog = await loadCatalog(ctx as never, db);
		const family = catalog.families.find(
			(entry) => entry.key === "deepseek-v4.1-flash",
		);
		expect(family).toBeDefined();

		const adopted = await adoptTarget(ctx as never, db, family!, "p2");
		expect(adopted.ok).toBe(true);
		expect(adopted.adopted).toBe(true);
		const stored = getStoredChain(db, "deepseek-v4.1-flash");
		expect(stored?.targets.map((target) => target.providerID)).toEqual([
			"p1",
			"p2",
		]);
		expect(stored?.targets[1]?.package).toBe(OTHER_PACKAGE);
	});
});

describe("automatic variant ownership and pinned use", () => {
	const ROW_1214 = "deepseek-v4.1-flash-1214";
	const ROW_1017 = "deepseek-v4.1-flash-1017";
	const ROW_BASE = "deepseek-v4.1-flash";

	function ownershipModels() {
		return [
			model("p1", ROW_BASE, 1_000_000, PACKAGE, "DeepSeek V4.1 Flash"),
			model("p1", ROW_1214, 1_000_000, PACKAGE, "DeepSeek V4.1 Flash 1214"),
			model(
				"p1",
				"deepseek-v4.1-flash-1214-tee",
				1_000_000,
				PACKAGE,
				"DeepSeek V4.1 Flash 1214 TEE",
			),
			model("p2", ROW_BASE, 1_000_000, PACKAGE, "DeepSeek V4.1 Flash"),
			model("p2", ROW_1214, 1_000_000, PACKAGE, "DeepSeek V4.1 Flash 1214"),
			model("p2", ROW_1017, 1_000_000, PACKAGE, "DeepSeek V4.1 Flash 1017"),
			model("p3", ROW_BASE, 1_000_000, PACKAGE, "DeepSeek V4.1 Flash"),
		];
	}

	async function ownershipRpc(db: Database) {
		saveAccount(db, "p3", "a", { key: "k3", type: "api" });
		return (await registerBalancerRpc({
			ctx: workingCtx(ownershipModels()),
			db,
		})) as unknown as Record<string, (input: unknown) => Promise<unknown>>;
	}

	function stored(db: Database, key: string) {
		return getStoredChain(db, key)?.targets.map(
			(target) => `${target.providerID}:${target.modelID}`,
		);
	}

	test("createChain resolves the exact owning row, not a stand-in row", async () => {
		const db = freshDb();
		const rpc = await ownershipRpc(db);
		const base = (await rpc.chainCreate({
			modelID: ROW_BASE,
			providerID: "p1",
		})) as { key?: string; ok: boolean };
		expect(base.ok).toBe(true);
		expect(base.key).toBe(ROW_BASE);
		const createdBaseAgain = (await rpc.chainCreate({
			modelID: ROW_BASE,
			providerID: "p1",
		})) as { ok: boolean };
		expect(createdBaseAgain.ok).toBe(false);

		const db2 = freshDb();
		const rpc2 = await ownershipRpc(db2);
		const low = (await rpc2.chainCreate({
			modelID: ROW_1017,
			providerID: "p2",
		})) as { key?: string; ok: boolean };
		expect(low.ok).toBe(true);
		expect(low.key).toBe(ROW_1017);

		const db3 = freshDb();
		const rpc3 = await ownershipRpc(db3);
		const exact = (await rpc3.chainCreate({
			modelID: ROW_1214,
			providerID: "p1",
		})) as { key?: string; ok: boolean };
		expect(exact.ok).toBe(true);
		expect(exact.key).toBe(ROW_1214);
	});

	test("addTarget allows a stand-in target without snapshotting other stand-ins", async () => {
		const db = freshDb();
		const rpc = await ownershipRpc(db);
		const added = (await rpc.chainAdd({
			key: ROW_1214,
			modelID: ROW_BASE,
			providerID: "p3",
		})) as { ok: boolean };
		expect(added.ok).toBe(true);
		expect(stored(db, ROW_1214)).toEqual([
			"p1:deepseek-v4.1-flash-1214",
			"p2:deepseek-v4.1-flash-1214",
			"p3:deepseek-v4.1-flash",
		]);
		const duplicate = (await rpc.chainAdd({
			key: ROW_1214,
			modelID: ROW_1214,
			providerID: "p1",
		})) as { message: string; ok: boolean };
		expect(duplicate.ok).toBe(false);
		expect(duplicate.message).toContain("already in this chain");
	});

	test("removeTarget refuses a stand-in-only provider and stores remaining exact routes", async () => {
		const db = freshDb();
		const rpc = await ownershipRpc(db);
		const refused = (await rpc.chainRemove({
			key: ROW_1214,
			providerID: "p3",
		})) as { message: string; ok: boolean };
		expect(refused.ok).toBe(false);
		expect(refused.message).toContain("p3 is not in this chain");

		const removed = (await rpc.chainRemove({
			key: ROW_1214,
			modelID: ROW_1214,
			providerID: "p2",
		})) as { ok: boolean };
		expect(removed.ok).toBe(true);
		expect(stored(db, ROW_1214)).toEqual(["p1:deepseek-v4.1-flash-1214"]);
	});

	test("chainMove snapshots only exact routes before moving", async () => {
		const db = freshDb();
		const rpc = await ownershipRpc(db);
		const moved = (await rpc.chainMove({
			direction: "up",
			key: ROW_1214,
			modelID: ROW_1214,
			providerID: "p2",
		})) as { ok: boolean };
		expect(moved.ok).toBe(true);
		expect(stored(db, ROW_1214)).toEqual([
			"p2:deepseek-v4.1-flash-1214",
			"p1:deepseek-v4.1-flash-1214",
		]);

		const db2 = freshDb();
		const rpc2 = await ownershipRpc(db2);
		const dragged = (await rpc2.chainMove({
			key: ROW_1214,
			modelID: ROW_1214,
			providerID: "p1",
			to: 1,
		})) as { ok: boolean };
		expect(dragged.ok).toBe(true);
		expect(stored(db2, ROW_1214)).toEqual([
			"p2:deepseek-v4.1-flash-1214",
			"p1:deepseek-v4.1-flash-1214",
		]);
	});

	test("adoptTarget appends a distinct matched model without snapshotting stand-ins", async () => {
		const db = freshDb();
		saveAccount(db, "p3", "a", { key: "k3", type: "api" });
		saveChain(db, {
			familyKey: ROW_1214,
			label: "Stored 1214",
			package: PACKAGE,
			targets: [
				{
					baseURL: "https://p1.invalid/v1",
					modelID: ROW_BASE,
					providerID: "p1",
				},
			],
		});
		invalidateCatalog();
		const ctx = workingCtx(ownershipModels());
		const catalog = await loadCatalog(ctx as never, db);
		const family = catalog.families.find((entry) => entry.key === ROW_1214);
		expect(family).toBeDefined();
		const adopted = await adoptTarget(ctx as never, db, family!, "p1");
		expect(adopted.ok).toBe(true);
		expect(adopted.adopted).toBe(true);
		expect(stored(db, ROW_1214)).toEqual([
			"p1:deepseek-v4.1-flash",
			`p1:${ROW_1214}`,
		]);

		invalidateCatalog();
		const refreshed = (await loadCatalog(ctx as never, db)).families.find(
			(entry) => entry.key === ROW_1214,
		);
		expect(refreshed).toBeDefined();
		const duplicate = await adoptTarget(ctx as never, db, refreshed!, "p1");
		expect(duplicate.ok).toBe(true);
		expect(duplicate.adopted).toBeUndefined();
		expect(duplicate.message).toContain("already a target");
		expect(stored(db, ROW_1214)).toEqual([
			"p1:deepseek-v4.1-flash",
			`p1:${ROW_1214}`,
		]);
	});

	test("adoptTarget appends a stand-in-only provider's matched model directly", async () => {
		const db = freshDb();
		saveAccount(db, "p3", "a", { key: "k3", type: "api" });
		const data = [
			model("p1", ROW_BASE, 1_000_000, PACKAGE, "DeepSeek V4.1 Flash"),
			model("p2", ROW_1214, 1_000_000, PACKAGE, "DeepSeek V4.1 Flash 1214"),
		];
		const ctx = workingCtx(data);
		const catalog = await loadCatalog(ctx as never, db);
		const family = catalog.families.find((entry) => entry.key === ROW_1214);
		expect(family).toBeDefined();
		const adopted = await adoptTarget(ctx as never, db, family!, "p1");
		expect(adopted.adopted).toBe(true);
		expect(stored(db, ROW_1214)).toEqual([`p2:${ROW_1214}`, `p1:${ROW_BASE}`]);
	});

	test("use on a stand-in-only provider sets pending and stores no chain", async () => {
		const db = freshDb();
		const data = [
			model("p1", ROW_BASE, 1_000_000, PACKAGE, "DeepSeek V4.1 Flash"),
			model("p2", ROW_1214, 1_000_000, PACKAGE, "DeepSeek V4.1 Flash 1214"),
		];
		const rpc = (await registerBalancerRpc({
			ctx: workingCtx(data),
			db,
		})) as unknown as Record<string, (input: unknown) => Promise<unknown>>;
		const picked = (await rpc.use({
			alias: "a",
			providerID: "p1",
		})) as { pending: boolean };
		expect(picked.pending).toBe(true);
		expect(getStoredChain(db, ROW_1214)).toBeUndefined();
		expect(getStoredChain(db, ROW_BASE)).toBeUndefined();
		const listed = (await rpc.chains({})) as {
			rows: {
				key: string;
				stored: boolean;
				targets: { providerID: string; state: string }[];
			}[];
		};
		const row = listed.rows.find((entry) => entry.key === ROW_1214);
		expect(row?.stored).toBe(false);
		expect(
			row?.targets.find((target) => target.providerID === "p1")?.state,
		).toBe("pending");
	});

	test("chains lists automatic rows provider-priority once per provider and keeps stored order", async () => {
		const db = freshDb();
		saveAccount(db, "p3", "a", { key: "k3", type: "api" });
		saveAccount(db, "p4", "a", { key: "k4", type: "api" });
		const tee = "deepseek-v4.1-flash-1214-tee";
		const rpc = (await registerBalancerRpc({
			ctx: workingCtx([
				model("p1", ROW_BASE, 1_000_000, PACKAGE, "DeepSeek V4.1 Flash"),
				model("p2", ROW_BASE, 1_000_000, PACKAGE, "DeepSeek V4.1 Flash"),
				model("p2", ROW_1214, 1_000_000, PACKAGE, "DeepSeek V4.1 Flash 1214"),
				model("p3", ROW_1214, 1_000_000, PACKAGE, "DeepSeek V4.1 Flash 1214"),
				model("p3", ROW_1017, 1_000_000, PACKAGE, "DeepSeek V4.1 Flash 1017"),
				model("p4", tee, 1_000_000, PACKAGE, "DeepSeek V4.1 Flash 1214 TEE"),
			]),
			db,
		})) as unknown as Record<string, (input: unknown) => Promise<unknown>>;
		const listed = (await rpc.chains({})) as {
			rows: {
				key: string;
				stored: boolean;
				targets: {
					modelID: string;
					providerID: string;
					state: string;
				}[];
			}[];
		};
		const automatic = listed.rows.find((entry) => entry.key === ROW_1214);
		expect(automatic?.stored).toBe(false);
		const automaticTargets = automatic?.targets ?? [];
		expect(
			automaticTargets.map((target) => [target.providerID, target.modelID]),
		).toEqual([
			["p1", ROW_BASE],
			["p2", ROW_1214],
			["p3", ROW_1214],
			["p4", tee],
		]);
		expect(
			new Set(automaticTargets.map((target) => target.providerID)).size,
		).toBe(automaticTargets.length);

		saveChain(db, {
			familyKey: ROW_1214,
			label: "Stored 1214",
			package: PACKAGE,
			targets: [
				{
					baseURL: "https://p1.invalid/v1",
					modelID: ROW_BASE,
					providerID: "p1",
				},
				{
					baseURL: "https://p3.invalid/v1",
					modelID: ROW_1214,
					providerID: "p3",
				},
			],
		});
		invalidateCatalog();
		const stored = (await rpc.chains({})) as typeof listed;
		const row = stored.rows.find((entry) => entry.key === ROW_1214);
		expect(row?.stored).toBe(true);
		expect(
			row?.targets.map((target) => [target.providerID, target.modelID]),
		).toEqual([
			["p1", ROW_BASE],
			["p3", ROW_1214],
		]);
	});
});

describe("targetState unknown free predicate", () => {
	async function chainsFor(
		db: Database,
		data: unknown[],
		key: string,
	): Promise<
		| {
				resolved: string;
				state: string;
		  }
		| undefined
	> {
		const rpc = (await registerBalancerRpc({
			ctx: workingCtx(data),
			db,
		})) as unknown as Record<string, (input: unknown) => Promise<unknown>>;
		const listed = (await rpc.chains({})) as {
			rows: {
				key: string;
				targets: { providerID: string; resolved: string; state: string }[];
			}[];
		};
		return listed.rows
			.find((row) => row.key === key)
			?.targets.find((target) => target.providerID === "p1");
	}

	async function withGhostListed(run: () => Promise<void>) {
		const original = globalThis.fetch;
		globalThis.fetch = (async () =>
			new Response(
				JSON.stringify({
					data: [{ context_length: 500_000, id: "ghost-model" }],
				}),
				{ headers: { "content-type": "application/json" }, status: 200 },
			)) as unknown as typeof fetch;
		try {
			await run();
		} finally {
			globalThis.fetch = original;
			invalidateRemoteModels();
			invalidateCatalog();
		}
	}

	test("unknown free without a free sibling is unavailable for a free-only credential", async () => {
		const db = freshDb();
		saveChain(db, {
			familyKey: "ghost-row",
			label: "Ghost Row",
			package: PACKAGE,
			targets: [
				{
					baseURL: "https://p1.invalid/v1",
					modelID: "ghost-model",
					providerID: "p1",
				},
			],
		});
		setAccountFreeOnly(db, "p1", "a", true);
		await withGhostListed(async () => {
			await refreshRemoteModels(db, [
				{ baseURL: "https://p1.invalid/v1", providerID: "p1" },
			]);
			invalidateCatalog();
			const target = await chainsFor(
				db,
				[model("p1", "other-model", 1_000_000, PACKAGE, "Other Model")],
				"ghost-row",
			);
			expect(target?.resolved).toBe("ghost-model");
			expect(target?.state).toBe("unavailable");
		});

		setAccountFreeOnly(db, "p1", "a", false);
		await withGhostListed(async () => {
			await refreshRemoteModels(db, [
				{ baseURL: "https://p1.invalid/v1", providerID: "p1" },
			]);
			invalidateCatalog();
			const target = await chainsFor(
				db,
				[model("p1", "other-model", 1_000_000, PACKAGE, "Other Model")],
				"ghost-row",
			);
			expect(target?.resolved).toBe("ghost-model");
			expect(target?.state).toBe("available");
		});
	});

	test("a free sibling resolves and becomes available even when free is unknown", async () => {
		const db = freshDb();
		saveChain(db, {
			familyKey: "ghost-row",
			label: "Ghost Row",
			package: PACKAGE,
			targets: [
				{
					baseURL: "https://p1.invalid/v1",
					modelID: "ghost-model",
					providerID: "p1",
				},
			],
		});
		setAccountFreeOnly(db, "p1", "a", true);
		await withGhostListed(async () => {
			await refreshRemoteModels(db, [
				{ baseURL: "https://p1.invalid/v1", providerID: "p1" },
			]);
			invalidateCatalog();
			const freeModel = {
				...model(
					"p1",
					"ghost-model-free",
					1_000_000,
					PACKAGE,
					"Ghost Model Free",
				),
				cost: [{ input: 0, output: 0 }],
			};
			const target = await chainsFor(
				db,
				[
					model("p1", "other-model", 1_000_000, PACKAGE, "Other Model"),
					freeModel,
				],
				"ghost-row",
			);
			expect(target?.resolved).toBe("ghost-model-free");
			expect(target?.state).toBe("available");
		});
	});
});
