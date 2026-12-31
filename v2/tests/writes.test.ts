import { Database } from "bun:sqlite";
import { beforeEach, describe, expect, test } from "bun:test";
import {
	getAccount,
	orderedAccounts,
	saveAccount,
	setAccountEnabled,
} from "../core/accounts";
import { getStoredChain, saveChain } from "../core/chains";
import { migrate } from "../core/schema";
import { invalidateCatalog } from "../server/connectors";
import { clearLog, readLog } from "../server/log";
import { markRateLimited } from "../server/request-state";
import {
	noteSessionRow,
	readCheckSince,
	writeCheckSince,
} from "../server/route-memory";
import {
	consumeUsePin,
	takeUsePin,
	usePinConsumedFor,
	usePinFor,
	writeUsePin,
} from "../server/use-pin";
import {
	writeChainAdd,
	writeChainCreate,
	writeChainMove,
	writeChainRemove,
	writeChainReset,
	writeMove,
	writeSetEnabled,
	writeSetFreeOnly,
	writeUse,
	writeUseWithAuthority,
} from "../server/writes";

function freshDb() {
	const db = new Database(":memory:");
	migrate(db);
	saveAccount(db, "p1", "a", { key: "k1", type: "api" as const });
	saveAccount(db, "p1", "b", { key: "k2", type: "api" as const });
	return db;
}
beforeEach(() => {
	clearLog();
	invalidateCatalog();
});

const PACKAGE = "@opencode/ai/providers/openai-compatible";

function offered(providerID: string) {
	return {
		enabled: true,
		limit: { context: 1_000_000, output: 4096 },
		modelID: "deepseek-v4.1-flash",
		name: "DeepSeek V4.1 Flash",
		package: PACKAGE,
		providerID,
		settings: { baseURL: `https://${providerID}.invalid/v1` },
		type: "chat",
	};
}

/** A client that offers the same family on two providers. */
const ctx = {
	model: { list: async () => ({ data: [offered("p1"), offered("p2")] }) },
	provider: {
		list: async () => ({
			data: [
				{ id: "p1", name: "Provider One" },
				{ id: "p2", name: "Provider Two" },
			],
		}),
	},
} as never;

const targets = (db: Database, key: string) =>
	getStoredChain(db, key)?.targets.map((target) => target.providerID);

const targetKeys = (db: Database, key: string) =>
	getStoredChain(db, key)?.targets.map(
		(target) => `${target.providerID}:${target.modelID}`,
	);

function multiModel(providerID: string, modelID: string, context: number) {
	return {
		enabled: true,
		limit: { context, output: 4096 },
		modelID,
		name: `${providerID} ${modelID}`,
		package: PACKAGE,
		providerID,
		settings: { baseURL: `https://${providerID}.invalid/v1` },
		type: "chat",
	};
}

const multiCtx = {
	model: {
		list: async () => ({
			data: [
				multiModel("p1", "m1", 200_000),
				multiModel("p1", "m2", 1_000_000),
				multiModel("p2", "m1", 200_000),
			],
		}),
	},
	provider: {
		list: async () => ({
			data: [
				{ id: "p1", name: "Provider One" },
				{ id: "p2", name: "Provider Two" },
			],
		}),
	},
} as never;

describe("account writes", () => {
	test("disable writes the account and a config line", () => {
		const db = freshDb();
		expect(
			writeSetEnabled(db, { alias: "a", enabled: false, providerID: "p1" }).ok,
		).toBe(true);
		expect(getAccount(db, "p1", "a")?.disabled).toBe(true);
		expect(readLog().at(-1)?.text).toBe("p1/a disabled");
	});
	test("free-only writes the flag and a config line", () => {
		const db = freshDb();
		expect(
			writeSetFreeOnly(db, { alias: "a", enabled: true, providerID: "p1" }).ok,
		).toBe(true);
		expect(getAccount(db, "p1", "a")?.freeOnly).toBe(true);
		expect(readLog().at(-1)?.text).toBe("p1/a free models only");
	});
	test("use clears a park and records the pick", () => {
		const db = freshDb();
		markRateLimited(db, "p1", "a", 60_000, "resets in 1h");
		expect(writeUse(db, { alias: "a", providerID: "p1" }).ok).toBe(true);
		expect(getAccount(db, "p1", "a")?.rateLimitedUntil).toBeUndefined();
		expect(readLog().at(-1)?.text).toBe("serving with p1/a");
		expect(usePinFor(db)).toEqual({
			alias: "a",
			at: expect.any(Number),
			providerID: "p1",
		});
	});
	test("use never moves the provider order", () => {
		const db = freshDb();
		saveAccount(db, "p2", "a", { key: "k3", type: "api" as const });
		// The pick is a credential choice. Moving p2 to the head would make that
		// credential the first provider tried for every other model as well,
		// which is a provider-order change the user did not ask for.
		expect(writeUse(db, { alias: "a", providerID: "p2" }).ok).toBe(true);
		expect(
			orderedAccounts(db).map(
				(account) => `${account.providerID}/${account.alias}`,
			),
		).toEqual(["p1/a", "p1/b", "p2/a"]);
	});
	test("move changes the order", () => {
		const db = freshDb();
		writeMove(db, { alias: "b", direction: "up", providerID: "p1" });
		expect(orderedAccounts(db).map((account) => account.alias)).toEqual([
			"b",
			"a",
		]);
	});
});

describe("chain writes", () => {
	test("create, add, move and reset a chain", async () => {
		const db = freshDb();
		const created = await writeChainCreate(ctx, db, {
			modelID: "deepseek-v4.1-flash",
			providerID: "p1",
		});
		expect(created.ok).toBe(true);
		expect(created.key).toBe("deepseek-v4.1-flash");
		expect(targets(db, created.key)).toEqual(["p1"]);

		expect(
			(
				await writeChainAdd(ctx, db, {
					key: created.key,
					modelID: "deepseek-v4.1-flash",
					providerID: "p2",
				})
			).ok,
		).toBe(true);
		expect(targets(db, created.key)).toEqual(["p1", "p2"]);

		expect(
			(
				await writeChainMove(ctx, db, {
					direction: "up",
					key: created.key,
					providerID: "p2",
				})
			).ok,
		).toBe(true);
		expect(targets(db, created.key)).toEqual(["p2", "p1"]);

		expect(
			(
				await writeChainRemove(ctx, db, {
					key: created.key,
					providerID: "p2",
				})
			).ok,
		).toBe(true);
		expect(targets(db, created.key)).toEqual(["p1"]);

		expect((await writeChainReset(ctx, db, created.key)).ok).toBe(true);
		expect(getStoredChain(db, created.key)).toBeUndefined();
	});
	test("add, move and remove repeated-provider targets by model", async () => {
		const db = freshDb();
		const created = await writeChainCreate(multiCtx, db, {
			modelID: "m1",
			providerID: "p1",
		});
		expect(created.ok).toBe(true);
		expect(created.key).toBe("m1");
		expect(targetKeys(db, created.key)).toEqual(["p1:m1"]);

		const added = await writeChainAdd(multiCtx, db, {
			key: created.key,
			modelID: "m2",
			providerID: "p1",
		});
		expect(added.ok).toBe(true);
		expect(targetKeys(db, created.key)).toEqual(["p1:m1", "p1:m2"]);

		const duplicate = await writeChainAdd(multiCtx, db, {
			key: created.key,
			modelID: "m2",
			providerID: "p1",
		});
		expect(duplicate.ok).toBe(false);
		expect(duplicate.message).toContain("already in this chain");
		expect(targetKeys(db, created.key)).toEqual(["p1:m1", "p1:m2"]);

		const ambiguousMove = await writeChainMove(multiCtx, db, {
			direction: "up",
			key: created.key,
			providerID: "p1",
		});
		expect(ambiguousMove.ok).toBe(false);
		expect(ambiguousMove.message).toContain("Name the model");
		expect(targetKeys(db, created.key)).toEqual(["p1:m1", "p1:m2"]);

		const moved = await writeChainMove(multiCtx, db, {
			direction: "up",
			key: created.key,
			modelID: "m2",
			providerID: "p1",
		});
		expect(moved.ok).toBe(true);
		expect(targetKeys(db, created.key)).toEqual(["p1:m2", "p1:m1"]);

		const ambiguousRemove = await writeChainRemove(multiCtx, db, {
			key: created.key,
			providerID: "p1",
		});
		expect(ambiguousRemove.ok).toBe(false);
		expect(ambiguousRemove.message).toContain("Name the model");
		expect(targetKeys(db, created.key)).toEqual(["p1:m2", "p1:m1"]);

		const removed = await writeChainRemove(multiCtx, db, {
			key: created.key,
			modelID: "m2",
			providerID: "p1",
		});
		expect(removed.ok).toBe(true);
		expect(targetKeys(db, created.key)).toEqual(["p1:m1"]);

		expect(
			(
				await writeChainAdd(multiCtx, db, {
					key: created.key,
					modelID: "m1",
					providerID: "p2",
				})
			).ok,
		).toBe(true);
		expect(targetKeys(db, created.key)).toEqual(["p1:m1", "p2:m1"]);

		const providerMove = await writeChainMove(multiCtx, db, {
			direction: "down",
			key: created.key,
			providerID: "p1",
		});
		expect(providerMove.ok).toBe(true);
		expect(targetKeys(db, created.key)).toEqual(["p2:m1", "p1:m1"]);

		const providerRemove = await writeChainRemove(multiCtx, db, {
			key: created.key,
			providerID: "p1",
		});
		expect(providerRemove.ok).toBe(true);
		expect(targetKeys(db, created.key)).toEqual(["p2:m1"]);
	});

	test("writeChainAdd allows the same target in a second chain", async () => {
		const db = freshDb();
		const rowA = await writeChainCreate(multiCtx, db, {
			modelID: "m1",
			providerID: "p1",
		});
		const rowB = await writeChainCreate(multiCtx, db, {
			modelID: "m2",
			providerID: "p1",
		});
		expect(rowA.key).toBe("m1");
		expect(rowB.key).toBe("m2");

		expect(
			(
				await writeChainAdd(multiCtx, db, {
					key: "m1",
					modelID: "m2",
					providerID: "p1",
				})
			).ok,
		).toBe(true);
		expect(
			(
				await writeChainAdd(multiCtx, db, {
					key: "m2",
					modelID: "m1",
					providerID: "p1",
				})
			).ok,
		).toBe(true);
		expect(targetKeys(db, "m1")).toEqual(["p1:m1", "p1:m2"]);
		expect(targetKeys(db, "m2")).toEqual(["p1:m2", "p1:m1"]);

		expect((await writeChainReset(multiCtx, db, "m1")).ok).toBe(true);
		expect(getStoredChain(db, "m1")).toBeUndefined();
		expect(targetKeys(db, "m2")).toEqual(["p1:m2", "p1:m1"]);
	});

	test("an unknown row is refused without writing", async () => {
		const db = freshDb();
		const added = await writeChainAdd(ctx, db, {
			key: "missing",
			modelID: "x",
			providerID: "p1",
		});
		expect(added).toMatchObject({
			message: "No row named missing.",
			ok: false,
		});
		const reset = await writeChainReset(ctx, db, "missing");
		expect(reset).toMatchObject({
			message: "No row named missing.",
			ok: false,
		});
		expect(readLog()).toHaveLength(0);
	});
});

describe("create safety", () => {
	test("create refuses to replace an existing chain", async () => {
		const db = freshDb();
		const target = (providerID: string) => ({
			baseURL: `https://${providerID}.invalid/v1`,
			modelID: "deepseek-v4.1-flash",
			providerID,
		});
		saveChain(db, {
			familyKey: "deepseek-v4.1-flash",
			label: "DeepSeek V4.1 Flash",
			package: PACKAGE,
			targets: [target("p1"), target("p2")],
		});

		const created = await writeChainCreate(ctx, db, {
			modelID: "deepseek-v4.1-flash",
			providerID: "p1",
		});

		expect(created.ok).toBe(false);
		expect(created.key).toBe("");
		expect(targets(db, "deepseek-v4.1-flash")).toEqual(["p1", "p2"]);
	});
});

describe("use toggle", () => {
	test("use toggles a pending credential off and back on", () => {
		const db = freshDb();
		expect(writeUse(db, { alias: "a", providerID: "p1" })).toEqual({
			message: "Serving with p1/a.",
			ok: true,
			pending: true,
		});
		expect(usePinFor(db)).toEqual({
			alias: "a",
			at: expect.any(Number),
			providerID: "p1",
		});
		expect(readLog().at(-1)?.text).toBe("serving with p1/a");
		expect(writeUse(db, { alias: "a", providerID: "p1" })).toEqual({
			message: "Cleared the pending pick for p1/a.",
			ok: true,
			pending: false,
		});
		expect(usePinFor(db)).toBeUndefined();
		expect(readLog().at(-1)?.text).toBe("cleared pending pick p1/a");
		expect(writeUse(db, { alias: "a", providerID: "p1" }).pending).toBe(true);
	});

	test("use only clears the exact pending provider and alias", () => {
		const db = freshDb();
		saveAccount(db, "p2", "a", { key: "k3", type: "api" as const });
		expect(writeUse(db, { alias: "a", providerID: "p1" }).pending).toBe(true);
		expect(writeUse(db, { alias: "b", providerID: "p1" })).toMatchObject({
			ok: true,
			pending: true,
		});
		expect(usePinFor(db)).toMatchObject({ alias: "b", providerID: "p1" });
		expect(writeUse(db, { alias: "b", providerID: "p1" })).toEqual({
			message: "Cleared the pending pick for p1/b.",
			ok: true,
			pending: false,
		});
		expect(usePinFor(db)).toBeUndefined();
		expect(writeUse(db, { alias: "a", providerID: "p2" }).pending).toBe(true);
		expect(writeUse(db, { alias: "a", providerID: "p1" })).toMatchObject({
			ok: true,
			pending: true,
		});
		expect(usePinFor(db)).toMatchObject({ alias: "a", providerID: "p1" });
		expect(writeUse(db, { alias: "a", providerID: "p1" })).toEqual({
			message: "Cleared the pending pick for p1/a.",
			ok: true,
			pending: false,
		});
		expect(usePinFor(db)).toBeUndefined();
	});

	test("clearing a pending pick leaves parks, check clock and order alone", () => {
		const db = freshDb();
		markRateLimited(db, "p1", "a", 60_000, "resets in 1h");
		markRateLimited(db, "p1", "b", 60_000, "resets in 1h");
		expect(writeUse(db, { alias: "b", providerID: "p1" }).pending).toBe(true);
		expect(
			orderedAccounts(db).map(
				(account) => `${account.providerID}/${account.alias}`,
			),
		).toEqual(["p1/b", "p1/a"]);
		expect(getAccount(db, "p1", "b")?.rateLimitedUntil).toBeUndefined();
		expect(getAccount(db, "p1", "a")?.rateLimitedUntil).toBeDefined();
		writeCheckSince(db, 4242);
		expect(writeUse(db, { alias: "b", providerID: "p1" })).toEqual({
			message: "Cleared the pending pick for p1/b.",
			ok: true,
			pending: false,
		});
		expect(usePinFor(db)).toBeUndefined();
		expect(getAccount(db, "p1", "b")?.rateLimitedUntil).toBeUndefined();
		expect(getAccount(db, "p1", "a")?.rateLimitedUntil).toBeDefined();
		expect(readCheckSince(db)).toBe(4242);
		expect(
			orderedAccounts(db).map(
				(account) => `${account.providerID}/${account.alias}`,
			),
		).toEqual(["p1/b", "p1/a"]);
		expect(readLog().at(-1)?.text).toBe("cleared pending pick p1/b");
	});

	test("a disabled pending credential clears its pin without re-enabling", () => {
		const db = freshDb();
		expect(writeUse(db, { alias: "a", providerID: "p1" }).pending).toBe(true);
		setAccountEnabled(db, "p1", "a", false);
		expect(writeUse(db, { alias: "a", providerID: "p1" })).toEqual({
			message: "Cleared the pending pick for p1/a.",
			ok: true,
			pending: false,
		});
		expect(usePinFor(db)).toBeUndefined();
		expect(getAccount(db, "p1", "a")?.disabled).toBe(true);
	});

	test("a pick consumed by a request is pinned afresh by the next use", () => {
		const db = freshDb();
		expect(writeUse(db, { alias: "a", providerID: "p1" }).pending).toBe(true);
		expect(takeUsePin(db)?.alias).toBe("a");
		expect(writeUse(db, { alias: "a", providerID: "p1" }).pending).toBe(true);
		expect(usePinFor(db)).toMatchObject({ alias: "a", providerID: "p1" });
	});

	test("an unknown credential does not clear an existing pin", () => {
		const db = freshDb();
		writeUse(db, { alias: "a", providerID: "p1" });
		expect(writeUse(db, { alias: "x", providerID: "p1" })).toEqual({
			message: "No credential p1/x.",
			ok: false,
			pending: false,
		});
		expect(usePinFor(db)).toMatchObject({ alias: "a", providerID: "p1" });
	});

	test("authority adopts a row whose model speaks another package", async () => {
		const db = freshDb();
		saveAccount(db, "p2", "a", { key: "k3", type: "api" as const });
		const otherPackage = "@opencode/ai/providers/anthropic-compatible";
		const otherCtx = {
			model: {
				list: async () => ({
					data: [{ ...offered("p2"), package: otherPackage }],
				}),
			},
			provider: {
				list: async () => ({
					data: [{ id: "p2", name: "Provider Two" }],
				}),
			},
		} as never;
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

		const use = await writeUseWithAuthority(otherCtx, db, {
			alias: "a",
			providerID: "p2",
		});
		expect(use.ok).toBe(true);
		const stored = getStoredChain(db, "deepseek-v4.1-flash");
		expect(stored?.targets.map((target) => target.providerID)).toContain("p2");
		expect(
			stored?.targets.find((target) => target.providerID === "p2")?.package,
		).toBe(otherPackage);
	});

	test("authority reads the provider once for a bulk adoption instead of per row", async () => {
		const db = freshDb();
		saveAccount(db, "p2", "a", { key: "k3", type: "api" as const });
		const rows = Array.from({ length: 16 }, (_, index) => ({
			modelID: `alpha-${index}`,
			name: `Alpha ${index}`,
		}));
		for (const row of rows) {
			saveChain(db, {
				familyKey: row.modelID,
				label: row.name,
				package: PACKAGE,
				targets: [
					{
						baseURL: "https://p1.invalid/v1",
						modelID: row.modelID,
						package: PACKAGE,
						providerID: "p1",
					},
				],
			});
		}
		const data = rows.flatMap((row) =>
			["p1", "p2"].map((providerID) => ({
				...offered(providerID),
				modelID: row.modelID,
				name: row.name,
			})),
		);
		let modelLists = 0;
		const bulkCtx = {
			model: {
				list: async () => {
					modelLists += 1;
					return { data };
				},
			},
			provider: {
				list: async () => ({
					data: [
						{ id: "p1", name: "Provider One" },
						{ id: "p2", name: "Provider Two" },
					],
				}),
			},
		} as never;

		const result = await writeUseWithAuthority(bulkCtx, db, {
			alias: "a",
			providerID: "p2",
		});
		expect(result).toMatchObject({ ok: true, pending: true });
		expect(modelLists).toBeLessThanOrEqual(4);
		for (const row of rows) {
			expect(targetKeys(db, row.modelID)).toEqual([
				`p1:${row.modelID}`,
				`p2:${row.modelID}`,
			]);
		}
	});

	test("authority reports cleared when no row holds the provider", async () => {
		const db = freshDb();
		saveAccount(db, "p2", "a", { key: "k3", type: "api" as const });
		const singleCtx = {
			model: { list: async () => ({ data: [offered("p1")] }) },
			provider: {
				list: async () => ({
					data: [{ id: "p1", name: "Provider One" }],
				}),
			},
		} as never;
		expect(
			await writeUseWithAuthority(singleCtx, db, {
				alias: "a",
				providerID: "p2",
			}),
		).toEqual({
			message:
				"p2/a cannot be pending: p2 has no routable model to send deepseek-v4.1-flash to.",
			ok: true,
			pending: false,
		});
		expect(usePinFor(db)).toBeUndefined();
	});

	test("writeUseWithAuthority short-circuits a pending toggle-off without adopting rows", async () => {
		const db = freshDb();
		saveAccount(db, "p2", "a", { key: "k3", type: "api" as const });
		const singleCtx = {
			model: {
				list: async () => ({
					data: [
						offered("p1"),
						{
							...offered("p2"),
							modelID: "deepseek-v4.1-flash-p2",
							name: "DeepSeek V4.1 Flash P2",
						},
					],
				}),
			},
			provider: {
				list: async () => ({
					data: [
						{ id: "p1", name: "Provider One" },
						{ id: "p2", name: "Provider Two" },
					],
				}),
			},
		} as never;
		writeUsePin(db, "p2", "a");
		expect(
			await writeUseWithAuthority(singleCtx, db, {
				alias: "a",
				providerID: "p2",
			}),
		).toMatchObject({ ok: true, pending: false });
		expect(usePinFor(db)).toBeUndefined();
		expect(getStoredChain(db, "deepseek-v4.1-flash")).toBeUndefined();
	});
});

describe("toggle-clearing a pending pick", () => {
	test("clears the consumed set and secret and logs the clear once", () => {
		const db = freshDb();
		noteSessionRow(db, "A", {
			context: 1_000_000,
			familyKey: "deepseek-v4.1-flash",
			modelID: "deepseek-v4.1-flash",
			package: PACKAGE,
			providerID: "p1",
		});
		noteSessionRow(db, "B", {
			context: 1_000_000,
			familyKey: "deepseek-v4.1-flash",
			modelID: "deepseek-v4.1-flash",
			package: PACKAGE,
			providerID: "p1",
		});
		writeUse(db, { alias: "a", providerID: "p1" });
		const written = usePinFor(db);
		// A consumes the pick while B has not: the pin and its consumed set hold.
		consumeUsePin(db, "A", "p1/a");
		expect(usePinFor(db)?.providerID).toBe("p1");
		expect(usePinConsumedFor(db)?.consumed).toHaveLength(1);

		clearLog();
		expect(writeUse(db, { alias: "a", providerID: "p1" })).toEqual({
			message: "Cleared the pending pick for p1/a.",
			ok: true,
			pending: false,
		});
		// Both the pin and the consumed state/secret are gone, and `at` is still
		// the value the original pick was written with.
		expect(usePinFor(db)).toBeUndefined();
		expect(usePinConsumedFor(db)).toBeUndefined();
		expect(written?.at).toEqual(expect.any(Number));
		expect(
			readLog().filter((entry) => entry.text.includes("cleared pending pick")),
		).toHaveLength(1);
	});
});
