import type { Database } from "bun:sqlite";
import { now } from "./time";

export type ChainTarget = {
	providerID: string;
	modelID: string;
	baseURL: string;
	/**
	 * The provider package this target is encoded with.
	 *
	 * A row may hold targets speaking different protocols, so the package is
	 * stored on the target rather than only on the row. Rows written before v3
	 * carry no target package and fall back to the row's package.
	 */
	package?: string;
};

/**
 * Row-key suffixes that older versions appended when one model existed in more
 * than one wire format.
 *
 * Release 2.7 no longer splits a family by wire format, so a stored row such as
 * `claude-opus-4-8-anthropic` belongs to `claude-opus-4-8`. Only the v3
 * migration marks such rows (`legacy_key`), and only the stored-row resolver
 * strips the marker, so a suffix the user typed today is kept as written.
 */
export const LEGACY_STORED_SUFFIXES = [
	"-openai-responses",
	"-google-interactions",
	"-anthropic",
	"-responses",
	"-google",
] as const;

export type TargetIndex =
	| { index: number }
	| { ambiguous: readonly ChainTarget[] };

export function resolveTargetIndex(
	targets: readonly ChainTarget[],
	providerID: string,
	modelID?: string,
): TargetIndex | undefined {
	if (modelID !== undefined) {
		const index = targets.findIndex(
			(target) =>
				target.providerID === providerID && target.modelID === modelID,
		);
		return index === -1 ? undefined : { index };
	}
	const indices: number[] = [];
	for (const [index, target] of targets.entries()) {
		if (target.providerID === providerID) indices.push(index);
	}
	if (indices.length === 0) return undefined;
	if (indices.length === 1) return { index: indices[0] as number };
	return {
		ambiguous: indices.map((index) => targets[index] as ChainTarget),
	};
}

export type StoredChain = {
	familyKey: string;
	label: string;
	package: string;
	/**
	 * True when this row existed before v3 and its key ends in a former
	 * wire-format suffix; only such rows may be folded onto the canonical key.
	 */
	legacyKey: boolean;
	targets: ChainTarget[];
};

type ChainRow = {
	family_key: string;
	label: string;
	package: string;
	legacy_key: number;
};

type TargetRow = {
	family_key: string;
	position: number;
	provider_id: string;
	model_id: string;
	base_url: string;
	package: string | null;
};

function readTargets(db: Database, familyKey: string): ChainTarget[] {
	return db
		.query<TargetRow, [string]>(
			`SELECT family_key, position, provider_id, model_id, base_url, package
             FROM model_chain_targets
             WHERE family_key = ?
             ORDER BY position`,
		)
		.all(familyKey)
		.map((row) => ({
			baseURL: row.base_url,
			modelID: row.model_id,
			package: row.package ?? undefined,
			providerID: row.provider_id,
		}));
}

/** The stored chain for a row, or undefined when the row is still automatic. */
export function getStoredChain(
	db: Database,
	familyKey: string,
): StoredChain | undefined {
	const row = db
		.query<ChainRow, [string]>(
			"SELECT family_key, label, package, legacy_key FROM model_chains WHERE family_key = ?",
		)
		.get(familyKey);
	if (!row) return undefined;
	return {
		familyKey: row.family_key,
		label: row.label,
		legacyKey: row.legacy_key === 1,
		package: row.package,
		targets: readTargets(db, familyKey),
	};
}

export function listStoredChains(db: Database): StoredChain[] {
	const chains = db
		.query<ChainRow, []>(
			"SELECT family_key, label, package, legacy_key FROM model_chains ORDER BY family_key",
		)
		.all();
	const targets = db
		.query<TargetRow, []>(
			`SELECT family_key, position, provider_id, model_id, base_url, package
             FROM model_chain_targets
             ORDER BY family_key, position`,
		)
		.all();

	const byKey = new Map<string, ChainTarget[]>();
	for (const row of targets) {
		const list = byKey.get(row.family_key) ?? [];
		list.push({
			baseURL: row.base_url,
			modelID: row.model_id,
			package: row.package ?? undefined,
			providerID: row.provider_id,
		});
		byKey.set(row.family_key, list);
	}

	return chains.map((row) => ({
		familyKey: row.family_key,
		label: row.label,
		legacyKey: row.legacy_key === 1,
		package: row.package,
		targets: byKey.get(row.family_key) ?? [],
	}));
}

/**
 * Replaces a row's chain. An empty target list clears the stored chain, which
 * hands the row back to automatic routing.
 */
export function saveChain(
	db: Database,
	chain: {
		familyKey: string;
		label: string;
		package: string;
		targets: readonly ChainTarget[];
	},
) {
	if (chain.targets.length === 0) {
		deleteChain(db, chain.familyKey);
		return;
	}

	const seen = new Set<string>();
	for (const target of chain.targets) {
		const key = `${target.providerID}\u0000${target.modelID}`;
		if (seen.has(key)) {
			throw new Error(
				`Chain target ${target.providerID} ${target.modelID} appears more than once.`,
			);
		}
		seen.add(key);
	}

	const write = db.transaction(() => {
		db.query<unknown, [string, string, string, number]>(
			`INSERT INTO model_chains (family_key, label, package, updated_at)
             VALUES (?, ?, ?, ?)
             ON CONFLICT(family_key) DO UPDATE SET
                 label = excluded.label,
                 package = excluded.package,
                 updated_at = excluded.updated_at`,
		).run(chain.familyKey, chain.label, chain.package, now());

		db.query<unknown, [string]>(
			"DELETE FROM model_chain_targets WHERE family_key = ?",
		).run(chain.familyKey);

		const insert = db.query<
			unknown,
			[string, number, string, string, string, string | null]
		>(
			`INSERT INTO model_chain_targets
                 (family_key, position, provider_id, model_id, base_url, package)
             VALUES (?, ?, ?, ?, ?, ?)`,
		);
		for (const [position, target] of chain.targets.entries()) {
			insert.run(
				chain.familyKey,
				position,
				target.providerID,
				target.modelID,
				target.baseURL,
				target.package ?? null,
			);
		}
	});
	write();
}

export function deleteChain(db: Database, familyKey: string): boolean {
	const remove = db.transaction(() => {
		db.query<unknown, [string]>(
			"DELETE FROM model_chain_targets WHERE family_key = ?",
		).run(familyKey);
		return db
			.query<unknown, [string]>("DELETE FROM model_chains WHERE family_key = ?")
			.run(familyKey).changes;
	});
	return Number(remove()) > 0;
}

/** Moves one target by one slot. Returns false at the edges or for unknown rows. */
export function moveTarget(
	db: Database,
	familyKey: string,
	providerID: string,
	direction: -1 | 1,
	modelID?: string,
): boolean {
	const chain = getStoredChain(db, familyKey);
	if (!chain) return false;
	const resolved = resolveTargetIndex(chain.targets, providerID, modelID);
	if (!resolved || "ambiguous" in resolved) return false;
	const index = resolved.index;
	const destination = index + direction;
	if (destination < 0 || destination >= chain.targets.length) return false;
	return reorderTarget(db, familyKey, index, destination);
}

/**
 * Moves one target to a position, for a drag rather than a single step. Out of
 * range lands on the nearest end rather than being refused: a drop past the last
 * row means the last row.
 */
export function moveTargetTo(
	db: Database,
	familyKey: string,
	providerID: string,
	to: number,
	modelID?: string,
): boolean {
	const chain = getStoredChain(db, familyKey);
	if (!chain) return false;
	const resolved = resolveTargetIndex(chain.targets, providerID, modelID);
	if (!resolved || "ambiguous" in resolved) return false;
	const index = resolved.index;
	const destination = Math.max(0, Math.min(to, chain.targets.length - 1));
	if (destination === index) return false;
	return reorderTarget(db, familyKey, index, destination);
}

/** Rewrites the order once the move has been decided. */
function reorderTarget(
	db: Database,
	familyKey: string,
	index: number,
	destination: number,
): boolean {
	const chain = getStoredChain(db, familyKey);
	if (!chain) return false;

	const reordered = chain.targets.slice();
	const [moved] = reordered.splice(index, 1);
	reordered.splice(destination, 0, moved);

	const write = db.transaction(() => {
		const insert = db.query<unknown, [number, string, string, string]>(
			`UPDATE model_chain_targets SET position = ?
             WHERE family_key = ? AND provider_id = ? AND model_id = ?`,
		);
		for (const [position, target] of reordered.entries()) {
			insert.run(position, familyKey, target.providerID, target.modelID);
		}
		db.query<unknown, [number, string]>(
			"UPDATE model_chains SET updated_at = ? WHERE family_key = ?",
		).run(now(), familyKey);
	});
	write();
	return true;
}
