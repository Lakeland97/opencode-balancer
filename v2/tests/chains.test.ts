import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import * as chainStore from "../core/chains";
import {
	deleteChain,
	getStoredChain,
	listStoredChains,
	moveTarget,
	moveTargetTo,
	saveChain,
} from "../core/chains";
import { migrate } from "../core/schema";

function freshDb() {
	const db = new Database(":memory:");
	migrate(db);
	return db;
}

function target(providerID: string, modelID = `${providerID}-model`) {
	return {
		baseURL: `https://${providerID}.invalid/v1`,
		modelID,
		providerID,
	};
}

const chain = (familyKey: string, targets: ReturnType<typeof target>[]) => ({
	familyKey,
	label: "DeepSeek V4.1 Flash",
	package: "@opencode/ai/providers/openai-compatible",
	targets,
});

describe("wire identity guard", () => {
	const sourceOf = (name: string) =>
		readFileSync(`${import.meta.dir}/../${name}`, "utf8");

	test("production code keeps no wire-family allowlist", () => {
		const files = [
			"core/chains.ts",
			"server/connectors.ts",
			"server/chain-actions.ts",
			"server/rpc.ts",
			"server/routing.ts",
			"server/compaction.ts",
		];
		for (const file of files) {
			const source = sourceOf(file);
			for (const banned of [
				"WIRE_FAMILIES",
				"sameWire",
				"wireFamilyOf",
				"wireGroupTag",
				"wireLabelTag",
			]) {
				expect(source).not.toContain(banned);
			}
		}
	});

	test("the legacy suffix resolver only normalizes stored rows", () => {
		const connectors = sourceOf("server/connectors.ts");
		// One definition and one call, inside storedRowKey; grouping and
		// listing never consult it.
		expect(connectors.match(/stripLegacyStoredSuffix/g)).toHaveLength(2);
		expect(connectors).toContain("function storedRowKey");
		expect(connectors).toContain("chain.legacyKey");
	});
});

describe("chain store", () => {
	test("saving a chain replaces its targets atomically", () => {
		const db = freshDb();
		saveChain(db, chain("deepseek-v4.1-flash", [target("a"), target("b")]));
		saveChain(db, chain("deepseek-v4.1-flash", [target("c")]));

		expect(
			getStoredChain(db, "deepseek-v4.1-flash")?.targets.map(
				(entry) => entry.providerID,
			),
		).toEqual(["c"]);
		expect(listStoredChains(db)).toHaveLength(1);
	});

	test("targets come back in stored order", () => {
		const db = freshDb();
		saveChain(db, chain("row", [target("b"), target("a")]));

		expect(
			getStoredChain(db, "row")?.targets.map((entry) => entry.providerID),
		).toEqual(["b", "a"]);
	});

	test("moveTarget swaps neighbours and ignores the edges", () => {
		const db = freshDb();
		saveChain(db, chain("row", [target("a"), target("b")]));

		expect(moveTarget(db, "row", "b", -1)).toBe(true);
		expect(
			getStoredChain(db, "row")?.targets.map((entry) => entry.providerID),
		).toEqual(["b", "a"]);

		expect(moveTarget(db, "row", "a", 1)).toBe(false);
		expect(moveTarget(db, "row", "missing", -1)).toBe(false);
	});

	test("deleteChain removes the row and reports whether it existed", () => {
		const db = freshDb();
		saveChain(db, chain("row", [target("a")]));

		expect(deleteChain(db, "row")).toBe(true);
		expect(deleteChain(db, "row")).toBe(false);
		expect(getStoredChain(db, "row")).toBeUndefined();
	});

	test("a chain with no targets is not stored", () => {
		const db = freshDb();
		saveChain(db, chain("row", [target("a")]));
		saveChain(db, chain("row", []));

		expect(getStoredChain(db, "row")).toBeUndefined();
		expect(listStoredChains(db)).toEqual([]);
	});

	test("saves and reads targets from the same provider in order", () => {
		const db = freshDb();
		saveChain(db, chain("row", [target("p1", "m1"), target("p1", "m2")]));

		expect(
			getStoredChain(db, "row")?.targets.map(
				(entry) => `${entry.providerID}:${entry.modelID}`,
			),
		).toEqual(["p1:m1", "p1:m2"]);
		expect(
			listStoredChains(db)[0]?.targets.map(
				(entry) => `${entry.providerID}:${entry.modelID}`,
			),
		).toEqual(["p1:m1", "p1:m2"]);
	});

	test("rejects an exact duplicate target before writing", () => {
		const db = freshDb();
		saveChain(db, chain("row", [target("p1", "m1"), target("p1", "m2")]));

		expect(() =>
			saveChain(db, chain("row", [target("p1", "m2"), target("p1", "m2")])),
		).toThrow(/appears more than once/);
		expect(
			getStoredChain(db, "row")?.targets.map(
				(entry) => `${entry.providerID}:${entry.modelID}`,
			),
		).toEqual(["p1:m1", "p1:m2"]);
	});

	test("allows the same provider and model in two different chains", () => {
		const db = freshDb();
		saveChain(db, chain("row-a", [target("p1", "m1")]));
		saveChain(db, chain("row-b", [target("p1", "m1")]));

		expect(getStoredChain(db, "row-a")?.targets).toHaveLength(1);
		expect(getStoredChain(db, "row-b")?.targets).toHaveLength(1);

		deleteChain(db, "row-a");
		expect(getStoredChain(db, "row-a")).toBeUndefined();
		expect(getStoredChain(db, "row-b")?.targets[0]?.modelID).toBe("m1");
	});

	test("moveTarget targets the named model when a provider repeats", () => {
		const db = freshDb();
		saveChain(
			db,
			chain("row", [
				target("p1", "m1"),
				target("p1", "m2"),
				target("p2", "m1"),
			]),
		);

		expect(moveTarget(db, "row", "p1", 1, "m2")).toBe(true);
		expect(
			getStoredChain(db, "row")?.targets.map(
				(entry) => `${entry.providerID}:${entry.modelID}`,
			),
		).toEqual(["p1:m1", "p2:m1", "p1:m2"]);

		expect(moveTarget(db, "row", "p1", -1)).toBe(false);
		expect(moveTarget(db, "row", "missing", -1)).toBe(false);
	});

	test("moveTargetTo and reorder rewrite positions by full target identity", () => {
		const db = freshDb();
		saveChain(
			db,
			chain("row", [
				target("p1", "m1"),
				target("p1", "m2"),
				target("p2", "m1"),
			]),
		);

		expect(moveTargetTo(db, "row", "p1", 0, "m2")).toBe(true);
		expect(
			getStoredChain(db, "row")?.targets.map(
				(entry) => `${entry.providerID}:${entry.modelID}`,
			),
		).toEqual(["p1:m2", "p1:m1", "p2:m1"]);

		const positions = db
			.query<{ position: number }, []>(
				"SELECT position FROM model_chain_targets WHERE family_key = 'row' ORDER BY position",
			)
			.all()
			.map((row) => row.position);
		expect(positions).toEqual([0, 1, 2]);
	});

	test("resolveTargetIndex reports exact, unique and ambiguous matches", () => {
		const targets = [
			target("p1", "m1"),
			target("p1", "m2"),
			target("p2", "m1"),
		];
		const resolve = (
			chainStore as typeof chainStore & {
				resolveTargetIndex?: (
					targets: readonly {
						baseURL: string;
						modelID: string;
						providerID: string;
					}[],
					providerID: string,
					modelID?: string,
				) => unknown;
			}
		).resolveTargetIndex;

		expect(resolve?.(targets, "p2")).toEqual({ index: 2 });
		expect(resolve?.(targets, "p1")).toEqual({
			ambiguous: [targets[0], targets[1]],
		});
		expect(resolve?.(targets, "p1", "m2")).toEqual({ index: 1 });
		expect(resolve?.(targets, "p1", "missing")).toBeUndefined();
		expect(resolve?.(targets, "missing")).toBeUndefined();
	});

	test("migrates legacy model_chain_targets primary key without losing rows or positions", () => {
		const db = legacyDb();

		migrate(db);

		expect(
			getStoredChain(db, "row")?.targets.map(
				(entry) => `${entry.providerID}:${entry.modelID}`,
			),
		).toEqual(["p1:m1", "p2:m2"]);
		expect(
			db
				.query<{ position: number; provider_id: string }, []>(
					"SELECT position, provider_id FROM model_chain_targets WHERE family_key = 'row' ORDER BY position",
				)
				.all(),
		).toEqual([
			{ position: 0, provider_id: "p1" },
			{ position: 1, provider_id: "p2" },
		]);
		expect(
			db
				.query<{ label: string }, []>(
					"SELECT label FROM model_chains WHERE family_key = 'row'",
				)
				.get(),
		).toEqual({ label: "Legacy" });

		db.query<unknown, [string, number, string, string, string]>(
			`INSERT INTO model_chain_targets
                 (family_key, position, provider_id, model_id, base_url)
             VALUES (?, ?, ?, ?, ?)`,
		).run("row", 2, "p1", "m3", "https://p1.invalid/m3");
		expect(() =>
			db
				.query<unknown, [string, number, string, string, string]>(
					`INSERT INTO model_chain_targets
                     (family_key, position, provider_id, model_id, base_url)
                 VALUES (?, ?, ?, ?, ?)`,
				)
				.run("row", 3, "p1", "m1", "https://p1.invalid/m1-again"),
		).toThrow();

		expect(
			db
				.query<{ version: number }, []>(
					"SELECT version FROM schema_migrations ORDER BY version",
				)
				.all()
				.map((row) => row.version),
		).toEqual([1, 2, 3]);

		const pk = db
			.query<{ name: string; pk: number }, []>(
				"PRAGMA table_info(model_chain_targets)",
			)
			.all()
			.filter((column) => column.pk > 0)
			.sort((a, b) => a.pk - b.pk)
			.map((column) => column.name);
		expect(pk).toEqual(["family_key", "provider_id", "model_id"]);
	});

	test("migrate is a no-op after version 3", () => {
		const db = freshDb();
		saveChain(db, chain("row", [target("p1", "m1")]));

		migrate(db);

		expect(
			getStoredChain(db, "row")?.targets.map((entry) => entry.modelID),
		).toEqual(["m1"]);
		expect(
			db
				.query<{ version: number }, []>(
					"SELECT version FROM schema_migrations ORDER BY version",
				)
				.all()
				.map((row) => row.version),
		).toEqual([1, 2, 3]);

		const legacy = legacyDb();
		migrate(legacy);
		migrate(legacy);
		expect(
			legacy
				.query<{ count: number }, []>(
					"SELECT COUNT(*) AS count FROM model_chain_targets",
				)
				.get()?.count,
		).toBe(2);
		expect(
			legacy
				.query<{ count: number }, []>(
					"SELECT COUNT(*) AS count FROM schema_migrations",
				)
				.get()?.count,
		).toBe(3);
	});

	test("v3 migration adds package to legacy targets", () => {
		const db = legacyDb();

		migrate(db);

		expect(
			getStoredChain(db, "row")?.targets.map((entry) => entry.package),
		).toEqual([
			"@opencode/ai/providers/openai-compatible",
			"@opencode/ai/providers/openai-compatible",
		]);
	});

	test("v3 migration marks only pre-existing suffix keys", () => {
		const db = v2DbWithChain("foo-anthropic", "Foo");

		migrate(db);

		expect(getStoredChain(db, "foo-anthropic")?.legacyKey).toBe(true);

		saveChain(db, {
			...chain("new-anthropic", [target("p1")]),
			label: "New",
		});
		expect(getStoredChain(db, "new-anthropic")?.legacyKey).toBe(false);
	});

	test("saves and reads per-target packages in stored order", () => {
		const db = freshDb();
		const packageA = "@opencode/ai/providers/openai-compatible";
		const packageB = "@opencode/ai/providers/anthropic-compatible";

		saveChain(db, {
			...chain("row", []),
			targets: [
				{ ...target("p1", "m1"), package: packageA },
				{ ...target("p2", "m2"), package: packageB },
			],
		});

		expect(
			getStoredChain(db, "row")?.targets.map((entry) => entry.package),
		).toEqual([packageA, packageB]);
		expect(
			listStoredChains(db)[0]?.targets.map((entry) => entry.package),
		).toEqual([packageA, packageB]);

		saveChain(db, {
			...chain("row", []),
			targets: [
				{ ...target("p3", "m3"), package: packageB },
				{ ...target("p4", "m4") },
			],
		});
		expect(
			getStoredChain(db, "row")?.targets.map((entry) => entry.package),
		).toEqual([packageB, undefined]);
	});

	test("migrate skips malformed legacy target rows without aborting", () => {
		const db = new Database(":memory:");
		db.exec(`
            CREATE TABLE schema_migrations (
                version INTEGER PRIMARY KEY,
                applied_at INTEGER NOT NULL
            );
            INSERT INTO schema_migrations (version, applied_at) VALUES (1, 1);
            CREATE TABLE model_chains (
                family_key TEXT PRIMARY KEY,
                label TEXT NOT NULL,
                package TEXT NOT NULL,
                updated_at INTEGER NOT NULL
            );
            INSERT INTO model_chains (family_key, label, package, updated_at)
                VALUES ('row', 'Legacy', '@opencode/ai/providers/openai-compatible', 1);
            CREATE TABLE model_chain_targets (
                family_key TEXT,
                position INTEGER,
                provider_id TEXT,
                model_id TEXT,
                base_url TEXT
            );
            INSERT INTO model_chain_targets (family_key, position, provider_id, model_id, base_url)
                VALUES ('row', 0, 'p1', 'm1', 'https://p1.invalid/v1');
            INSERT INTO model_chain_targets (family_key, position, provider_id, model_id, base_url)
                VALUES ('row', 1, 'p2', NULL, 'https://p2.invalid/v1');
        `);

		expect(() => migrate(db)).not.toThrow();

		expect(
			getStoredChain(db, "row")?.targets.map(
				(entry) => `${entry.providerID}:${entry.modelID}`,
			),
		).toEqual(["p1:m1"]);
		expect(
			db
				.query<{ version: number }, []>(
					"SELECT version FROM schema_migrations ORDER BY version",
				)
				.all()
				.map((row) => row.version),
		).toEqual([1, 2, 3]);
	});
});

function v2DbWithChain(familyKey: string, label: string) {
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
	db.query<unknown, [string, string, string]>(
		`INSERT INTO model_chains (family_key, label, package, updated_at)
         VALUES (?, ?, ?, 1)`,
	).run(familyKey, label, "@opencode/ai/providers/openai-compatible");
	db.query<unknown, [string]>(
		`INSERT INTO model_chain_targets
             (family_key, position, provider_id, model_id, base_url)
         VALUES (?, 0, 'p1', 'm1', 'https://p1.invalid/v1')`,
	).run(familyKey);
	return db;
}

function legacyDb() {
	const db = new Database(":memory:");
	db.exec(`
        CREATE TABLE schema_migrations (
            version INTEGER PRIMARY KEY,
            applied_at INTEGER NOT NULL
        );
        INSERT INTO schema_migrations (version, applied_at) VALUES (1, 1);
        CREATE TABLE model_chains (
            family_key TEXT PRIMARY KEY,
            label TEXT NOT NULL,
            package TEXT NOT NULL,
            updated_at INTEGER NOT NULL
        );
        INSERT INTO model_chains (family_key, label, package, updated_at)
            VALUES ('row', 'Legacy', '@opencode/ai/providers/openai-compatible', 1);
        CREATE TABLE model_chain_targets (
            family_key TEXT NOT NULL,
            position INTEGER NOT NULL,
            provider_id TEXT NOT NULL,
            model_id TEXT NOT NULL,
            base_url TEXT NOT NULL,
            PRIMARY KEY (family_key, provider_id)
        );
        INSERT INTO model_chain_targets (family_key, position, provider_id, model_id, base_url)
            VALUES ('row', 0, 'p1', 'm1', 'https://p1.invalid/v1');
        INSERT INTO model_chain_targets (family_key, position, provider_id, model_id, base_url)
            VALUES ('row', 1, 'p2', 'm2', 'https://p2.invalid/v1');
    `);
	return db;
}
