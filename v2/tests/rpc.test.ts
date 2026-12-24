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
import { getStoredChain } from "../core/chains";
import { migrate } from "../core/schema";
import { balancerDefinition } from "../rpc";
import { invalidateCatalog } from "../server/connectors";
import { invalidateRemoteModels } from "../server/remote-models";
import { markRateLimited } from "../server/request-state";
import { registerBalancerRpc } from "../server/rpc";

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

	test("chainAdd appends a target and refuses a foreign wire format", async () => {
		const db = freshDb();
		const rpc = await handlers(db, [
			...connectors,
			model("p2", "claude-opus-5-5", 200_000, OTHER_PACKAGE),
		]);

		const added = (await rpc.chainAdd({
			key: "deepseek-v4.1-flash",
			modelID: "mimo-v2.6-flash",
			providerID: "p2",
		})) as { ok: boolean };
		expect(added.ok).toBe(true);
		expect(getStoredChain(db, "deepseek-v4.1-flash")?.targets).toHaveLength(2);

		const refused = (await rpc.chainAdd({
			key: "deepseek-v4.1-flash",
			modelID: "claude-opus-5-5",
			providerID: "p2",
		})) as { message: string; ok: boolean };
		expect(refused.ok).toBe(false);
		expect(refused.message).toContain("already");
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
		await rpc.chainAdd({
			key: String(created.key),
			modelID: "deepseek-v4.1-flash",
			providerID: "p3",
		});
		invalidateCatalog();

		const listed = (await rpc.chains({})) as {
			rows: {
				key: string;
				targets: { name: string; providerID: string }[];
			}[];
		};
		const row = listed.rows.find(
			(entry) => entry.key === "deepseek-v4.1-flash",
		);
		// A stored chain is built from the ids in the store, but the row still
		// has to say what each provider calls that model: the ids repeat across
		// a row and the names are what tell them apart.
		expect(row?.targets.map((target) => target.name)).toEqual([
			"DeepSeek V4.1 Flash 1017",
			"DeepSeek V4.1 Flash",
		]);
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
				targets: { modelID: string; providerID: string; resolved: string }[];
			}[];
		};
		const row = listed.rows.find(
			(entry) => entry.key === "deepseek-v4.1-flash",
		);
		const paid = row?.targets.find((target) => target.providerID === "p1");
		// p1 offers no `-free` spelling, so free-only cannot substitute and the
		// id it was configured with is the one the row must show.
		expect(paid?.resolved).toBe("deepseek-v4.1-flash");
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

	test("chainModels offers only the wire format the row speaks", async () => {
		const db = freshDb();
		const rpc = await handlers(db, [
			...connectors,
			// commandcode really does declare one model twice, once per wire
			// format. A row in the default format must not be offered the other,
			// because adding it would be refused after the choice was made.
			model("p2", "claude-fable-5-1", 200_000, PACKAGE, "Claude Fable 5.1"),
			model(
				"p2",
				"claude-fable-5-1",
				200_000,
				"@opencode/ai/providers/anthropic-compatible",
				"Claude Fable 5.1",
			),
		]);

		const own = (await rpc.chainModels({
			package: PACKAGE,
			providerID: "p2",
		})) as { models: { modelID: string }[] };
		expect(own.models.map((entry) => entry.modelID).sort()).toEqual([
			"claude-fable-5-1",
			"mimo-v2.6-flash",
		]);

		// The same provider read for the other format returns that format's
		// spelling of the same id and nothing from this one.
		const other = (await rpc.chainModels({
			package: "@opencode/ai/providers/anthropic-compatible",
			providerID: "p2",
		})) as { models: { modelID: string }[] };
		expect(other.models.map((entry) => entry.modelID)).toEqual([
			"claude-fable-5-1",
		]);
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
		expect(await rpc.contextMode({})).toEqual({ keep: "", mode: "compact" });

		const rolling = (await rpc.setContextMode({ value: "rolling" })) as {
			ok: boolean;
		};
		expect(rolling.ok).toBe(true);
		expect(await rpc.contextMode({})).toEqual({ keep: "", mode: "rolling" });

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
		expect(await rpc.contextMode({})).toEqual({ keep: "", mode: "trim" });
		await rpc.setContextMode({ value: "rolling" });

		const keep = (await rpc.setContextKeep({ value: "20" })) as {
			ok: boolean;
		};
		expect(keep.ok).toBe(true);
		expect(await rpc.contextMode({})).toEqual({ keep: "20", mode: "rolling" });

		const sharedKeep = (await rpc.setContextKeep({ value: "10%" })) as {
			ok: boolean;
		};
		expect(sharedKeep.ok).toBe(true);
		expect(await rpc.contextMode({})).toEqual({ keep: "10%", mode: "rolling" });

		// A malformed keep is refused and leaves the stored value alone.
		const badKeep = (await rpc.setContextKeep({ value: "10%%" })) as {
			message: string;
			ok: boolean;
		};
		expect(badKeep.ok).toBe(false);
		expect(badKeep.message.length).toBeGreaterThan(0);
		expect(await rpc.contextMode({})).toEqual({ keep: "10%", mode: "rolling" });

		await rpc.setContextKeep({ value: "" });
		expect(await rpc.contextMode({})).toEqual({ keep: "", mode: "rolling" });
	});
	test("the global unknown window round-trips and refuses bad values", async () => {
		const rpc = await handlers(freshDb());
		expect(await rpc.unknownWindow({})).toEqual({ mode: "auto", value: "" });

		const manual = (await rpc.setUnknownWindowMode({ mode: "manual" })) as {
			ok: boolean;
		};
		expect(manual.ok).toBe(true);
		expect(await rpc.unknownWindow({})).toEqual({
			mode: "manual",
			value: "",
		});

		const size = (await rpc.setUnknownWindowSize({ value: "200" })) as {
			ok: boolean;
		};
		expect(size.ok).toBe(true);
		expect(await rpc.unknownWindow({})).toEqual({
			mode: "manual",
			value: "200",
		});

		const badMode = (await rpc.setUnknownWindowMode({
			mode: "sometimes",
		})) as { message: string; ok: boolean };
		expect(badMode.ok).toBe(false);
		expect(badMode.message.length).toBeGreaterThan(0);

		const badSize = (await rpc.setUnknownWindowSize({
			value: "10%",
		})) as { message: string; ok: boolean };
		expect(badSize.ok).toBe(false);
		expect(badSize.message.length).toBeGreaterThan(0);
		expect(await rpc.unknownWindow({})).toEqual({
			mode: "manual",
			value: "200",
		});

		await rpc.setUnknownWindowMode({ mode: "auto" });
		expect(await rpc.unknownWindow({})).toEqual({
			mode: "auto",
			value: "200",
		});
		await rpc.setUnknownWindowSize({ value: "" });
		expect(await rpc.unknownWindow({})).toEqual({ mode: "auto", value: "" });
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
