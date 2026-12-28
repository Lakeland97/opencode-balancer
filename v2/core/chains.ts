import type { Database } from "bun:sqlite";
import { now } from "./time";

export type ChainTarget = {
	providerID: string;
	modelID: string;
	baseURL: string;
};

/**
 * Wire-protocol families for packages proven to speak the same request shape.
 *
 * A chain row stores the package its targets are routed with, but a provider
 * may publish its own package even when it implements a protocol another
 * package already names: Deep Infra's package uses `OpenAIChat.protocol`
 * directly, and `openai-compatible` reuses that protocol end to end. Grouping
 * them lets a chat row list and add Deep Infra models.
 *
 * Only packages whose protocols are identical are merged. Open Responses and
 * OpenAI Responses share an endpoint but not a body, and Gemini generateContent
 * and Google interactions are different calls, so each keeps its own family.
 * Anything not listed falls back to its exact package string, which preserves
 * the old exact-match behavior for native protocols such as Mistral, Bedrock
 * or Cohere.
 */
export const WIRE_FAMILIES: Readonly<Record<string, string>> = {
	"@opencode/ai/providers/anthropic": "anthropic",
	"@opencode/ai/providers/anthropic-compatible": "anthropic",
	"@opencode/ai/providers/deepinfra": "chat",
	"@opencode/ai/providers/google": "google-gemini",
	"@opencode/ai/providers/google/interactions": "google-interactions",
	"@opencode/ai/providers/openai-compatible": "chat",
	"@opencode/ai/providers/openai-compatible-responses": "open-responses",
	"@opencode/ai/providers/openai-compatible/responses": "open-responses",
	"@opencode/ai/providers/openai/chat": "chat",
	"@opencode/ai/providers/openai/responses": "openai-responses",
};

/** The protocol family a package speaks, or its exact string when unknown. */
export function wireFamilyOf(packageName: string | undefined): string {
	return WIRE_FAMILIES[packageName ?? ""] ?? `package:${packageName ?? ""}`;
}

/** Whether two packages speak the same wire protocol. */
export function sameWire(
	left: string | undefined,
	right: string | undefined,
): boolean {
	return wireFamilyOf(left) === wireFamilyOf(right);
}

/** The unique key suffix for a wire family; chat stays untagged. */
export function wireGroupTag(packageName: string | undefined): string {
	const family = wireFamilyOf(packageName);
	if (family === "chat") return "";
	if (
		family === "anthropic" ||
		family === "open-responses" ||
		family === "openai-responses" ||
		family === "google-gemini" ||
		family === "google-interactions"
	) {
		return family;
	}
	const pkg = family.startsWith("package:") ? family.slice(8) : family;
	const sanitized = pkg
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "");
	return `package-${sanitized || "unknown"}`;
}

/** The human-readable label suffix for a wire family. */
export function wireLabelTag(packageName: string | undefined): string {
	const family = wireFamilyOf(packageName);
	if (family === "chat") return "";
	if (family === "anthropic") return "anthropic";
	if (family === "open-responses") return "responses";
	if (family === "openai-responses") return "openai-responses";
	if (family === "google-gemini") return "google";
	if (family === "google-interactions") return "google-interactions";
	const pkg = packageName ?? "";
	return (pkg.split("/").pop() ?? pkg).replace(/-compatible$/, "");
}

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
	targets: ChainTarget[];
};

type ChainRow = { family_key: string; label: string; package: string };

type TargetRow = {
	family_key: string;
	position: number;
	provider_id: string;
	model_id: string;
	base_url: string;
};

function readTargets(db: Database, familyKey: string): ChainTarget[] {
	return db
		.query<TargetRow, [string]>(
			`SELECT family_key, position, provider_id, model_id, base_url
             FROM model_chain_targets
             WHERE family_key = ?
             ORDER BY position`,
		)
		.all(familyKey)
		.map((row) => ({
			baseURL: row.base_url,
			modelID: row.model_id,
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
			"SELECT family_key, label, package FROM model_chains WHERE family_key = ?",
		)
		.get(familyKey);
	if (!row) return undefined;
	return {
		familyKey: row.family_key,
		label: row.label,
		package: row.package,
		targets: readTargets(db, familyKey),
	};
}

export function listStoredChains(db: Database): StoredChain[] {
	const chains = db
		.query<ChainRow, []>(
			"SELECT family_key, label, package FROM model_chains ORDER BY family_key",
		)
		.all();
	const targets = db
		.query<TargetRow, []>(
			`SELECT family_key, position, provider_id, model_id, base_url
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
			providerID: row.provider_id,
		});
		byKey.set(row.family_key, list);
	}

	return chains.map((row) => ({
		familyKey: row.family_key,
		label: row.label,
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

		const insert = db.query<unknown, [string, number, string, string, string]>(
			`INSERT INTO model_chain_targets
                 (family_key, position, provider_id, model_id, base_url)
             VALUES (?, ?, ?, ?, ?)`,
		);
		for (const [position, target] of chain.targets.entries()) {
			insert.run(
				chain.familyKey,
				position,
				target.providerID,
				target.modelID,
				target.baseURL,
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
