import type { Database } from "bun:sqlite";
import type { Context } from "@opencode/plugin/promise/plugin";
import {
	type ChainTarget,
	deleteChain,
	getStoredChain,
	moveTarget,
	moveTargetTo,
	resolveTargetIndex,
	saveChain,
} from "../core/chains";
import { readModelLimit } from "../core/context";
import {
	ambiguousModels,
	type ModelCandidate,
	matchModel,
} from "../core/models";
import {
	type FamilyRoute,
	invalidateCatalog,
	loadCatalog,
	type ModelFamily,
	resolveChain,
	sortRoutes,
} from "./connectors";
import { modelUnavailable } from "./model-availability";
import { servedEntries } from "./route-memory";
import { enabledAccounts } from "./selection";
import { usePinFor } from "./use-pin";

const DEFAULT_CHAIN_PACKAGE = "@opencode/ai/providers/openai-compatible";

/**
 * One model a provider can serve for a chain edit, whether it came from the
 * host's declared model list or from the live catalog's family routes (which
 * include a provider's published/remote catalogue rows). Both the GUI's
 * "add target" list and the chain writes resolve against this merged view, so
 * a declared-only or remote-catalogue provider like Deep Infra can be picked
 * and added even when `ctx.model.list()` never mentioned it.
 */
export type RoutableCandidate = {
	baseURL: string;
	context?: number;
	modelID: string;
	name: string;
	package: string;
};

/**
 * Every model the provider can route, merged from `ctx.model.list()` and the
 * catalog's family routes for that provider. Declared host rows come first;
 * catalog routes then fill in what the host did not list (remote catalogue
 * entries, providers with no declared models). Deduplicated by model id and
 * package (one id can be offered on more than one wire), and only rows with a
 * usable base URL are routable.
 */
export async function routableModelsFor(
	ctx: Context,
	db: Database,
	providerID: string,
): Promise<RoutableCandidate[]> {
	const candidates: RoutableCandidate[] = [];
	const seen = new Set<string>();
	const add = (candidate: RoutableCandidate) => {
		if (!candidate.modelID || !candidate.baseURL) return;
		const key = `${candidate.modelID}\u0000${candidate.package}`;
		if (seen.has(key)) return;
		seen.add(key);
		candidates.push(candidate);
	};
	const list = await ctx.model.list();
	for (const model of list.data) {
		if (model.providerID !== providerID) continue;
		if (model.type && model.type !== "chat") continue;
		if (model.enabled === false) continue;
		const baseURL = model.settings?.baseURL;
		if (typeof baseURL !== "string") continue;
		add({
			baseURL,
			context: model.limit?.context,
			modelID: model.modelID,
			name: model.name ?? model.modelID,
			package: model.package ?? DEFAULT_CHAIN_PACKAGE,
		});
	}
	let catalog: Awaited<ReturnType<typeof loadCatalog>> | undefined;
	try {
		catalog = await loadCatalog(ctx, db);
	} catch {
		catalog = undefined;
	}
	for (const family of catalog?.families ?? []) {
		for (const route of family.routes) {
			if (route.providerID !== providerID) continue;
			if (route.available === false) continue;
			add({
				baseURL: route.baseURL,
				context: route.context,
				modelID: route.modelID,
				name: route.name ?? route.modelID,
				package: route.package ?? family.package ?? DEFAULT_CHAIN_PACKAGE,
			});
		}
	}
	return candidates;
}

export type ActionResult =
	| { ok: true; message: string }
	| { ok: false; message: string };

export type RowResolution =
	| { kind: "row"; family: ModelFamily }
	| { kind: "ambiguous"; ties: readonly ModelFamily[] };

/** A query that named the family but not the variant: list, never guess. */
function ambiguousModel(
	query: string,
	providerID: string,
	ties: readonly ModelCandidate[],
): ActionResult {
	return {
		message: [
			`"${query}" matches ${ties.length} ${providerID} models:`,
			...ties.map(
				(model) => `  ${model.modelID}  (${model.name ?? model.modelID})`,
			),
			"Use the exact id.",
		].join("\n"),
		ok: false,
	};
}

/** Resolve what the user typed to a row, by key or by the picker's label. */
export async function findRow(
	ctx: Context,
	db: Database,
	query: string,
): Promise<RowResolution | undefined> {
	const catalog = await loadCatalog(ctx, db);
	const match = matchModel(
		query,
		catalog.families.map((family) => ({
			modelID: family.key,
			name: family.name,
		})),
	);
	if (!match) return undefined;

	const byKey = new Map(catalog.families.map((family) => [family.key, family]));
	const ties = ambiguousModels(match).flatMap((entry) => {
		const family = byKey.get(entry.modelID);
		return family ? [family] : [];
	});
	if (ties.length > 0) return { kind: "ambiguous", ties };

	const family = byKey.get(match.model.modelID);
	return family ? { family, kind: "row" } : undefined;
}

/** Resolve a stored or automatic row by its exact key. */
export async function rowByKey(
	ctx: Context,
	db: Database,
	key: string,
): Promise<ModelFamily | undefined> {
	const catalog = await loadCatalog(ctx, db);
	return catalog.families.find((family) => family.key === key);
}

/**
 * The routes the user's edits own.
 *
 * A stored row owns exactly its stored targets. An automatic row owns its own
 * exact group routes — never the automatic stand-in candidates its row lists
 * for routing — so editing an automatic variant row cannot silently freeze
 * another group's routes into the user's chain.
 */
export function ownedTargets(db: Database, family: ModelFamily): FamilyRoute[] {
	if (family.stored) return resolveChain(db, family);
	const exact = family.exactRoutes ?? family.routes ?? family.targets;
	return sortRoutes(exact, db);
}

/** The target list a row routes in, as plain targets ready to store. */
export function rowTargets(db: Database, family: ModelFamily): ChainTarget[] {
	return ownedTargets(db, family).map((route) => ({
		baseURL: route.baseURL,
		modelID: route.modelID,
		package: route.package,
		providerID: route.providerID,
	}));
}

function store(
	db: Database,
	family: ModelFamily,
	targets: ChainTarget[],
	invalidate = true,
): void {
	saveChain(db, {
		familyKey: family.key,
		label: family.name,
		package: family.package,
		targets,
	});
	if (invalidate) invalidateCatalog();
}

type AdoptionMatch =
	| { ok: true; record: RoutableCandidate }
	| { ok: false; message: string };

function matchAdoptionTarget(
	familyKey: string,
	providerID: string,
	candidates: readonly RoutableCandidate[],
): AdoptionMatch {
	if (candidates.length === 0) {
		return {
			message: `${providerID} has no routable model to send ${familyKey} to.`,
			ok: false,
		};
	}
	const match = matchModel(
		familyKey,
		candidates.map((model) => ({
			modelID: model.modelID,
			name: model.name,
		})),
	);
	// The row's own model on that provider, when it publishes one. There is no
	// fallback: sorting the provider's ids by length and taking the first
	// attached whatever happened to be shortest (`openai/o3`, for a real
	// catalogue) to rows of every shape. A target that names a model the row
	// does not mean is worse than no target — it routes, succeeds, and answers
	// as the wrong model. A provider that dropped this exact id may still serve
	// it under another name, but only a real match says so.
	const record = match
		? candidates.find((model) => model.modelID === match.model.modelID)
		: undefined;
	if (!record) {
		return {
			message: `${providerID} has no model matching ${familyKey}.`,
			ok: false,
		};
	}
	return { ok: true, record };
}

function adoptMatchedTarget(
	db: Database,
	family: ModelFamily,
	providerID: string,
	record: RoutableCandidate,
	invalidate = true,
): ActionResult & { adopted?: boolean } {
	const current = rowTargets(db, family);
	// Only the matched model being an owned exact target is a refusal: the same
	// provider may own a different model of this row already (a distinct target
	// is appended), and a provider that appears only as an automatic stand-in
	// owns nothing yet.
	if (
		current.some(
			(target) =>
				target.providerID === providerID && target.modelID === record.modelID,
		)
	) {
		return {
			message: `${providerID} ${record.modelID} is already a target of ${family.key}.`,
			ok: true,
		};
	}
	store(
		db,
		family,
		[
			...current,
			{
				baseURL: record.baseURL.replace(/\/+$/, ""),
				modelID: record.modelID,
				package: record.package,
				providerID,
			},
		],
		invalidate,
	);
	return {
		adopted: true,
		message: `Added ${providerID} ${record.modelID} to ${family.key}.`,
		ok: true,
	};
}

/**
 * Make a provider a target of one row, for a pick that names it.
 *
 * `use` is an instruction about where the next request starts, so a pick for a
 * provider this row did not hold has to hand the row that provider rather than
 * leave the user with a pick routing cannot spend. The model is the family's own
 * on that provider when it publishes one; otherwise the closest name it routes
 * (which is how a free spelling or a re-tagged build is found).
 *
 * Any package is eligible: the dispatcher encodes each target with its own
 * package, so a row holding several protocols is supported rather than refused.
 */
export async function adoptTarget(
	ctx: Context,
	db: Database,
	family: ModelFamily,
	providerID: string,
): Promise<ActionResult & { adopted?: boolean }> {
	const candidates = await routableModelsFor(ctx, db, providerID);
	const match = matchAdoptionTarget(family.key, providerID, candidates);
	if (!match.ok) return { message: match.message, ok: false };
	return adoptMatchedTarget(db, family, providerID, match.record);
}

/**
 * Adopt one provider across every row that does not hold it yet.
 *
 * `use` is one click, so the provider's routable models are matched once and
 * the catalogue is invalidated once after the batch. Reloading inside each row
 * turned a click over a full catalogue into a per-row rebuild; every row after
 * an adoption walked the host model list and rebuilt every family again.
 */
export function adoptProviderTargets(
	db: Database,
	families: readonly ModelFamily[],
	providerID: string,
	candidates: readonly RoutableCandidate[],
): { adopted: string[]; refusal: string } {
	const adopted: string[] = [];
	let refusal = "";
	let changed = false;
	for (const family of families) {
		if (
			family.key === providerID ||
			family.targets.some((target) => target.providerID === providerID)
		) {
			continue;
		}
		const match = matchAdoptionTarget(family.key, providerID, candidates);
		if (!match.ok) {
			refusal ||= match.message;
			continue;
		}
		const result = adoptMatchedTarget(
			db,
			family,
			providerID,
			match.record,
			false,
		);
		if (result.ok && result.adopted) {
			adopted.push(family.key);
			changed = true;
		} else if (!result.ok) {
			refusal ||= result.message;
		}
	}
	if (changed) invalidateCatalog();
	return { adopted, refusal };
}

/**
 * Appends a target the user chose by hand.
 *
 * A target only has to be new: the point of a chain is that each hop can be a
 * different model, so the query is matched against everything the provider
 * routes rather than only this row's family. A provider may appear more than
 * once in a row when the models differ; an exact `(provider, model)` pair only
 * once. A different model on the same provider is added here rather than
 * requiring a new row.
 *
 * Any package is accepted. The target stores its own package, and routing hands
 * that package's model to the dispatcher, so a hop may speak another protocol.
 */
export async function addTarget(
	ctx: Context,
	db: Database,
	family: ModelFamily,
	providerID: string,
	query: string,
): Promise<ActionResult> {
	const current = rowTargets(db, family);
	const candidates = await routableModelsFor(ctx, db, providerID);
	const match = matchModel(
		query,
		candidates.map((model) => ({
			modelID: model.modelID,
			name: model.name,
		})),
	);
	const ties = ambiguousModels(match);
	if (ties.length > 0) return ambiguousModel(query, providerID, ties);
	const record = match
		? candidates.find((model) => model.modelID === match.model.modelID)
		: undefined;
	if (!record) {
		return {
			message: `No routable ${providerID} model matches "${query}".`,
			ok: false,
		};
	}
	if (
		current.some(
			(target) =>
				target.providerID === providerID && target.modelID === record.modelID,
		)
	) {
		return {
			message: `${providerID} ${record.modelID} is already in this chain.`,
			ok: false,
		};
	}
	store(db, family, [
		...current,
		{
			baseURL: record.baseURL.replace(/\/+$/, ""),
			modelID: record.modelID,
			package: record.package,
			providerID,
		},
	]);
	return { message: `Added ${providerID} ${record.modelID}.`, ok: true };
}

/**
 * Start a custom row from one routable model. The row is stored immediately, so
 * it survives even when no connector offers that model as a family, and its key
 * is derived from the model so the picker lists it as `balancer/<key>`.
 */
export async function createChain(
	ctx: Context,
	db: Database,
	providerID: string,
	query: string,
): Promise<ActionResult & { key?: string }> {
	const candidates = await routableModelsFor(ctx, db, providerID);
	if (candidates.length === 0) {
		return { message: `No routable models for ${providerID}.`, ok: false };
	}
	const match = matchModel(
		query,
		candidates.map((model) => ({
			modelID: model.modelID,
			name: model.name,
		})),
	);
	const ties = ambiguousModels(match);
	if (ties.length > 0) return ambiguousModel(query, providerID, ties);
	const record = match
		? candidates.find((model) => model.modelID === match.model.modelID)
		: undefined;
	if (!record) {
		return {
			message: `No routable ${providerID} model matches "${query}".`,
			ok: false,
		};
	}

	const catalog = await loadCatalog(ctx, db);
	// Ownership is the row's own exact targets: a model that appears only as an
	// automatic stand-in of another row does not claim that row's key.
	const existing = catalog.families.find((family) =>
		ownedTargets(db, family).some(
			(target) =>
				target.providerID === providerID && target.modelID === record.modelID,
		),
	);
	const key = existing?.key ?? familyKeyFor(record.modelID);
	// Creating a row replaces its whole target list. A stored chain is the
	// user's own configuration, so it is never silently reshaped; an automatic
	// row is just the catalogue's order, and registering it is what `create` is
	// for. Add to a stored row instead.
	if (existing?.stored || getStoredChain(db, key)) {
		return {
			message: `${key} already exists; use its model row to add or edit targets.`,
			ok: false,
		};
	}
	saveChain(db, {
		familyKey: key,
		label: record.name ?? existing?.name ?? record.modelID,
		package: record.package ?? existing?.package ?? DEFAULT_CHAIN_PACKAGE,
		targets: [
			{
				baseURL: record.baseURL.replace(/\/+$/, ""),
				modelID: record.modelID,
				package: record.package,
				providerID,
			},
		],
	});
	invalidateCatalog();
	return { key, message: `Started ${key} with ${providerID}.`, ok: true };
}

/** A stable, readable row key from a model id. */
function familyKeyFor(modelID: string) {
	return modelID
		.toLowerCase()
		.replace(/[^a-z0-9.]+/g, "-")
		.replace(/^-+|-+$/g, "");
}

function ambiguousTarget(
	providerID: string,
	targets: readonly ChainTarget[],
): ActionResult {
	return {
		message: `${providerID} has ${targets.length} targets in this chain: ${targets.map((target) => target.modelID).join(", ")}. Name the model.`,
		ok: false,
	};
}

export function removeTarget(
	db: Database,
	family: ModelFamily,
	providerID: string,
	modelID?: string,
): ActionResult {
	const current = rowTargets(db, family);
	const resolved = resolveTargetIndex(current, providerID, modelID);
	if (!resolved) {
		return { message: `${providerID} is not in this chain.`, ok: false };
	}
	if ("ambiguous" in resolved) {
		return ambiguousTarget(providerID, resolved.ambiguous);
	}
	const removed = current[resolved.index] as ChainTarget;
	const next = current.filter((_, index) => index !== resolved.index);
	if (next.length === 0) {
		return {
			message: "That is the last target; a row needs at least one.",
			ok: false,
		};
	}
	store(db, family, next);
	return {
		message: `Removed ${providerID} ${removed.modelID} from ${family.key}.`,
		ok: true,
	};
}

export function shiftTarget(
	db: Database,
	family: ModelFamily,
	providerID: string,
	direction: "up" | "down",
	modelID?: string,
): ActionResult {
	// Moving an automatic row snapshots it first, so the order the user saw is
	// the order they keep editing.
	if (!family.stored) store(db, family, rowTargets(db, family));
	const current = rowTargets(db, family);
	const resolved = resolveTargetIndex(current, providerID, modelID);
	if (resolved && "ambiguous" in resolved) {
		return ambiguousTarget(providerID, resolved.ambiguous);
	}
	const target = resolved
		? (current[resolved.index] as ChainTarget)
		: undefined;
	const moved = target
		? moveTarget(
				db,
				family.key,
				providerID,
				direction === "up" ? -1 : 1,
				target.modelID,
			)
		: false;
	invalidateCatalog();
	if (target) {
		return moved
			? {
					message: `Moved ${providerID} ${target.modelID} ${direction}.`,
					ok: true,
				}
			: {
					message: `${providerID} ${target.modelID} cannot move further ${direction}.`,
					ok: false,
				};
	}
	return {
		message: `${providerID} cannot move further ${direction}.`,
		ok: false,
	};
}

/** Moves one target to a position, for a drag rather than a single step. */
export function shiftTargetTo(
	db: Database,
	family: ModelFamily,
	providerID: string,
	to: number,
	modelID?: string,
): ActionResult {
	// The same snapshot as a step, for the same reason: the order a drag lands in
	// has to be the one the user was looking at.
	if (!family.stored) store(db, family, rowTargets(db, family));
	const current = rowTargets(db, family);
	const resolved = resolveTargetIndex(current, providerID, modelID);
	if (resolved && "ambiguous" in resolved) {
		return ambiguousTarget(providerID, resolved.ambiguous);
	}
	const target = resolved
		? (current[resolved.index] as ChainTarget)
		: undefined;
	const moved = target
		? moveTargetTo(db, family.key, providerID, to, target.modelID)
		: false;
	invalidateCatalog();
	if (target) {
		return moved
			? { message: `Moved ${providerID} ${target.modelID}.`, ok: true }
			: {
					message: `${providerID} ${target.modelID} is already there.`,
					ok: false,
				};
	}
	return { message: `${providerID} is already there.`, ok: false };
}

/** Hands a row back to provider priority. Returns false when it was automatic. */
export function resetRow(db: Database, family: ModelFamily): boolean {
	const existed = deleteChain(db, family.key);
	invalidateCatalog();
	return existed;
}

/**
 * The model a target will actually be sent to, and what to call it.
 *
 * `free` is a property of the credential now, so the row shows the free spelling
 * when the credential that would serve is told to spend nothing, and the id it
 * was configured with otherwise. The walk is the one routing makes: down the
 * credentials in the balancer's order, stopping at the first that can answer, so
 * a free-only credential whose provider has no free spelling is passed over
 * exactly as routing passes it over.
 *
 * A park is not a reason to stop saying it. The park is temporary and the row's
 * `state` already reports it; consulting only *healthy* credentials meant the
 * free spelling vanished the moment the key was parked, which is how the panel
 * stopped telling the user that a free model was the one in play.
 */
function resolvedTarget(db: Database, target: FamilyRoute) {
	const same = {
		context: target.context ?? 0,
		id: target.modelID,
		name: target.name ?? target.modelID,
	};
	// Unknown `free` is not free: only an explicit free route serves a
	// free-only credential directly, and otherwise a free sibling must exist.
	if (target.free === true) return same;
	const free = target.freeVariant;
	if (!free) return same;
	const accounts = enabledAccounts(db, target.providerID);
	if (accounts.length === 0) return same;
	if (!accounts.every((account) => account.freeOnly)) return same;
	// The free spelling is what is sent, so it is also what the row calls
	// this target. Joining the two with an arrow made the line read as
	// "DeepSeek V4.1 Flash → deepseek-v4.1-flash-free", which names the same
	// thing twice and leaves the reader to work out which one answers.
	return {
		context: free.context ?? same.context,
		id: free.modelID,
		name: free.name ?? free.modelID,
	};
}

function targetState(
	db: Database,
	target: FamilyRoute,
	served: ReadonlyArray<{ modelID: string; providerID: string }>,
	/** The target the user's pick heads for this row, if any. */
	pick?: { modelID: string; providerID: string },
): string {
	// The model itself is gone from the connector, or a provider refused this
	// exact pair (a price gate writes the same mark). Either way nothing can be
	// sent here, whoever holds the key.
	if (target.available === false) return "unavailable";
	if (modelUnavailable(db, target.providerID, target.modelID))
		return "unavailable";

	const accounts = enabledAccounts(db, target.providerID);
	if (accounts.length === 0) return "unavailable";
	// A healthy credential is not automatically able to serve this target: a
	// paid target behind a free-only credential needs a free spelling to swap
	// in. With none, the row said "available" (and even "pending" after a
	// pick) while routing skipped the target every time.
	const canServe = accounts.some(
		(account) =>
			!account.freeOnly ||
			target.free === true ||
			target.freeVariant !== undefined,
	);
	if (!canServe) return "unavailable";

	// "In use" is any target this row is serving right now. Two sessions on the
	// same row can be served by different providers at once, so every live note
	// is checked rather than only the newest one. The most recently used
	// credential is global, so a row could otherwise claim a provider that had
	// served another model while this row was elsewhere. A repeated provider is
	// distinguished by model: either the configured id or the resolved free
	// spelling matches. A row with no note of its own has not served since the
	// plugin started, which is better than pointing at whoever answered last.
	const resolved = resolvedTarget(db, target);
	const inUse = served.some(
		(entry) =>
			entry.providerID === target.providerID &&
			(entry.modelID === target.modelID || entry.modelID === resolved.id),
	);

	// The provider list says `limited` for as long as a park is recorded, because
	// a park is cleared by the next attempt rather than by its own expiry. A row
	// reading only the clock went back to `available` while the credential above
	// it still said `limited`, which is the contradiction this vocabulary exists
	// to remove. `ready` is the routing question; `parked` is what is reported.
	const ready = accounts.some((account) => account.rateLimitedUntil == null);
	const parked = accounts.some((account) => account.rateLimitedUntil != null);

	const state = ready ? "available" : parked ? "limited" : "unavailable";
	// A pick is the row's next start, so the row has to say so before the request
	// happens. Its credential row already reads `pending`; a row that kept saying
	// `in use` about the target that answered *last* made the button look inert
	// even when the pick was recorded. `pending` is the newer statement, so it
	// outranks `in use` exactly as it does in the credential list.
	if (
		pick &&
		pick.providerID === target.providerID &&
		pick.modelID === target.modelID
	)
		return state === "available" ? "pending" : `pending, ${state}`;
	// A parked target that also served is both facts, spelled the way the
	// credential rows spell them, rather than one word hiding the other.
	if (inUse) return state === "available" ? "in use" : `in use, ${state}`;
	return state;
}

export type ChainRow = {
	key: string;
	label: string;
	package: string;
	/**
	 * The tightest window any target of this row reports, or 0 when none does.
	 * The row declares 1M so it can compact on its own schedule; this is what the
	 * request can actually be sent into.
	 */
	context: number;
	/** This model's own limit as typed, or empty when it follows the global one. */
	limit: string;
	stored: boolean;
	targets: Array<{
		providerID: string;
		modelID: string;
		/** The connector's own name for the model, which tells a row's targets apart. */
		name: string;
		/** The window this target reports, or 0 when it reports none. */
		context: number;
		resolved: string;
		state: string;
	}>;
};

/**
 * Every row the panel can show, shaped once. The RPC returns them all and the
 * `/balancer chains` command filters; either way the panel and the terminal are
 * describing the same catalogue with the same state words.
 */
export async function listChainRows(
	ctx: Context,
	db: Database,
): Promise<ChainRow[]> {
	const catalog = await loadCatalog(ctx, db);
	// Read once per listing: the pick heads the first target of that provider, so
	// the panel cannot disagree with itself row by row.
	const pickedProvider = usePinFor(db)?.providerID;
	const servedByFamily = new Map<
		string,
		Array<{ modelID: string; providerID: string }>
	>();
	for (const entry of servedEntries(db)) {
		const entries = servedByFamily.get(entry.familyKey);
		if (entries) entries.push(entry);
		else servedByFamily.set(entry.familyKey, [entry]);
	}
	return catalog.families.map((family) => {
		const served = servedByFamily.get(family.key) ?? [];
		const targets = resolveChain(db, family);
		const pendingTarget = pickedProvider
			? targets.find((target) => target.providerID === pickedProvider)
			: undefined;
		const pick =
			pickedProvider && pendingTarget
				? { modelID: pendingTarget.modelID, providerID: pickedProvider }
				: undefined;
		const windows = targets
			.map((target) => target.context)
			.filter(
				(value): value is number => typeof value === "number" && value > 0,
			);
		return {
			// A row must fit every target it may be sent to, so the smallest
			// window is the one that bounds the conversation.
			context: windows.length > 0 ? Math.min(...windows) : 0,
			key: family.key,
			label: family.name,
			// One value per model: the credential serving it does not change it.
			limit: readModelLimit(db, family.key) ?? "",
			package: family.package,
			stored: Boolean(family.stored),
			targets: targets.map((target) => {
				const resolved = resolvedTarget(db, target);
				// `modelID` stays the id the row was configured with and `resolved`
				// the one actually sent, because the two answer different
				// questions. The name follows what is sent: a free-only credential
				// means the free spelling answers, so that is the model the row
				// names. Printing both read as the same model twice.
				return {
					assumedFrom: target.assumedFrom ?? "",
					context: resolved.context,
					contextSource: target.contextSource ?? "unknown",
					modelID: target.modelID,
					name: resolved.name,
					providerID: target.providerID,
					resolved: resolved.id,
					state: targetState(db, target, served, pick),
				};
			}),
		};
	});
}
