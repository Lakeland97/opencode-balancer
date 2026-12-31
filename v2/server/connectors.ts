import type { Database } from "bun:sqlite";
import type { Context } from "@opencode/plugin/promise/plugin";
import { listAccounts } from "../core/accounts";
import {
	LEGACY_STORED_SUFFIXES,
	listStoredChains,
	type StoredChain,
} from "../core/chains";
import {
	clearUnknownWindowFallback,
	DECLARED_CONTEXT,
	readUnknownWindowFallback,
	readUnknownWindowMode,
	readUnknownWindowTokens,
} from "../core/context";
import { isFreeModel, modelFamily, normalizeModel } from "../core/models";
import { providerOrder } from "../core/priority";
import { DISPATCH_PACKAGE } from "./dispatch-spec";
import {
	cachedRemoteModels,
	type RemoteModel,
	refreshRemoteModels,
} from "./remote-models";
import { canonicalVariants, type Variant } from "./variants";

/** The provider this plugin registers; sessions pin it and never change. */
export const BALANCER_PROVIDER_ID = "balancer";
/** Never reached: every routed request is rewritten to a real connector first. */
export const BALANCER_BASE_URL = "https://balancer.invalid/v1";
/** The wire format the stub provider itself speaks. */
const DEFAULT_PACKAGE = "@opencode/ai/providers/openai-compatible";
/**
 * The answer cap a row declares when none of its targets reported one.
 *
 * The host requires `limit.output` on every model it encodes and fails the
 * whole model list when it is missing. This is the conservative figure the
 * catalogues that do report one bottom out near, so it caps an answer without
 * pretending the provider promised more.
 */
const DEFAULT_DECLARED_OUTPUT = 32_000;

type ModelRecord = Awaited<
	ReturnType<Context["model"]["list"]>
>["data"][number];

export type FamilyRoute = {
	providerID: string;
	modelID: string;
	/**
	 * The connector's own display name for this model, when it published one.
	 *
	 * Ids repeat across a row — six providers spell the same weights
	 * `deepseek-v4.1-flash` — while the names say what each actually is:
	 * "DeepSeek V4.1 Flash 1017", "… Fast", "… Free". The panel lists the name so
	 * the rows can be told apart; the id stays beside it because that is what
	 * the provider is actually asked for.
	 */
	name?: string;
	/** The provider's API root, already normalised without a trailing slash. */
	baseURL: string;
	package: string;
	/** The model's own window, which clamps the share it is compacted at. */
	context?: number;
	/**
	 * Where that window came from.
	 *
	 * `published` is the provider's own catalogue, `declared` is what
	 * `opencode.json` said, `assumed` is a published window borrowed from the
	 * same model on another connector, and `unknown` is the honest answer when
	 * nobody said. The panel prints this, so a host default can never read as a
	 * measurement.
	 */
	contextSource?: ContextSource;
	/** The connector a window was borrowed from, when it was assumed. */
	assumedFrom?: string;
	output?: number;
	/** False when the connector no longer offers this model. */
	available?: boolean;
	/** True when the model costs nothing, which free-only providers require. */
	free?: boolean;
	/** This connector's own thinking levels, as it named them. */
	variants?: readonly Variant[];
	/** This provider's free spelling of the same model, when it offers one. */
	freeVariant?: {
		baseURL: string;
		context?: number;
		modelID: string;
		/** The provider's own name for that free spelling, when it published one. */
		name?: string;
		output?: number;
		/**
		 * The package the free spelling is encoded with.
		 *
		 * A free sibling may be published by a different package than the paid
		 * route (a provider can expose its free tier only on another wire), so
		 * routing must carry this rather than reuse the paid route's package.
		 */
		package: string;
	};
	/** Candidate class within an automatic row, for tests and UI ordering. */
	candidateClass?: number;
};

export type ModelFamily = {
	/** Stable id shown to the user, e.g. `deepseek-v4.1-flash`. */
	key: string;
	/** Label from the connector that spells the family canonically. */
	name: string;
	package: string;
	routes: readonly FamilyRoute[];
	/** The row's own exact group routes, without automatic stand-ins. */
	exactRoutes?: readonly FamilyRoute[];
	/** True when the user has taken over this row's order. */
	stored?: boolean;
	/** The effective order: the stored chain, or the automatic routes. */
	targets: readonly FamilyRoute[];
	/**
	 * One thinking ladder for the row, merged from every target's own names.
	 * Declared to the host so the picker offers every level some target has;
	 * a target missing one gets the nearest rung it does have when routed.
	 */
	variants?: readonly Variant[];
};

type Catalog = {
	families: readonly ModelFamily[];
	/** The route used as the template when cloning a model into the stub provider. */
	sources: ReadonlyMap<string, ModelRecord>;
};

const CACHE_MS = 30_000;
let cached: { at: number; catalog: Catalog } | undefined;

export function invalidateCatalog() {
	cached = undefined;
}

function stripTrailingSlash(value: string) {
	return value.replace(/\/+$/, "");
}

/**
 * The providers the host knows, with the URL and wire format each declares.
 *
 * A provider describes itself even when none of its models is written down, so
 * this is what lets a catalogue-only provider exist. The call is guarded because
 * a host (or a test double) that predates `provider.list` still has model
 * records that carry the same URL; the caller fills the gaps from those.
 */
type ProviderMeta = {
	baseURL?: string;
	package?: string;
	name?: string;
};

async function providerMetaOf(ctx: Context) {
	const meta = new Map<string, ProviderMeta>();
	try {
		if (typeof ctx.provider.list !== "function") return meta;
		const list = await ctx.provider.list();
		for (const provider of list?.data ?? []) {
			const baseURL = provider.settings?.baseURL;
			const name = (provider as { name?: unknown }).name;
			meta.set(provider.id, {
				baseURL:
					typeof baseURL === "string" ? stripTrailingSlash(baseURL) : undefined,
				name: typeof name === "string" ? name : undefined,
				package: provider.package,
			});
		}
	} catch {
		// The host did not describe itself; model records still can.
	}
	return meta;
}

/**
 * The free spelling a paid target may be pointed at, when the provider offered
 * both spellings in the host's model list. Built in one place because the same
 * host sibling has to travel with a route whether the route itself came from
 * `opencode.json` or from the provider's own `/models` feed.
 */
function freeVariantOf(
	record: CatalogRecord | undefined,
): FamilyRoute["freeVariant"] | undefined {
	if (!record) return undefined;
	return {
		baseURL: record.baseURL,
		context: record.context,
		modelID: record.modelID,
		name: record.name,
		output: record.output,
		package: record.package,
	};
}

/**
 * A stable order for free spellings the provider publishes more than once.
 *
 * The order must not be the host's listing order: two of them can speak
 * different packages, and the request is encoded with whichever one this picks.
 * Package then model id is fixed, so a filtered model list and a refreshed
 * catalogue choose the same spelling.
 */
function compareFreeSiblings(left: CatalogRecord, right: CatalogRecord) {
	if (left.package !== right.package) {
		return left.package < right.package ? -1 : 1;
	}
	if (left.modelID !== right.modelID) {
		return left.modelID < right.modelID ? -1 : 1;
	}
	return 0;
}

/**
 * The free spelling a paid route should carry, preferring the paid route's own
 * package and otherwise the first in the fixed comparator order.
 */
function pickFreeSibling(
	candidates: readonly CatalogRecord[] | undefined,
	paidPackage: string | undefined,
): CatalogRecord | undefined {
	if (!candidates || candidates.length === 0) return undefined;
	const sorted = candidates.slice().sort(compareFreeSiblings);
	if (paidPackage !== undefined) {
		const exact = sorted.find((record) => record.package === paidPackage);
		if (exact) return exact;
	}
	return sorted[0];
}

/**
 * Which of two spellings of one model to keep.
 *
 * One provider can sell the same weights under two billings: a namespace that
 * bundles many vendors' models draws on a subscription, the vendor's own
 * namespace spends credits. Both drop to one family, so one has to be kept, and
 * keeping the last one the host happened to list meant a row spent credits while
 * a subscription covering it sat unused.
 *
 * The rule is structural, not a list of provider names: the bundle (a namespace
 * that hosts more than one vendor) wins over the vendor's own namespace. When
 * neither is a bundle, the listing order stands.
 */
function preferredSpelling(
	incoming: { modelID: string },
	held: { modelID: string },
	namespaces: ReadonlyMap<string, ReadonlySet<string>>,
): boolean {
	const breadth = (modelID: string) =>
		namespaces.get(modelID.split("/")[0] ?? "")?.size ?? 1;
	return breadth(incoming.modelID) > breadth(held.modelID);
}

/** Where a route's window came from; absent means the same as `unknown`. */
export type ContextSource =
	| "published"
	| "declared"
	| "assumed"
	| "manual"
	| "unknown";

/** The wire format a model speaks when it answers on Anthropic's route only. */
const ANTHROPIC_PACKAGE = "@opencode/ai/providers/anthropic-compatible";

/** The free spelling is a different deal, never a window source. */
export function isFreeID(id: string) {
	return /(^|[/:_-])free$/i.test(id);
}

/**
 * The wire format one catalogue entry actually speaks.
 *
 * A provider is not one format end to end: CommandCode answers open models on
 * `/chat/completions` and Claude models on `/messages` only. The entry's own
 * endpoint list is the only place that distinction is written down, so it picks
 * the package rather than the provider's default.
 */
function wirePackage(providerPackage: string, endpoints?: readonly string[]) {
	if (!endpoints || endpoints.length === 0) return providerPackage;
	const messages = endpoints.includes("/messages");
	const chat = endpoints.some(
		(endpoint) => endpoint === "/chat/completions" || endpoint === "/responses",
	);
	return messages && !chat ? ANTHROPIC_PACKAGE : providerPackage;
}

type BorrowStrategy = "consensus" | "largest" | "smallest";

/**
 * Pick one published window for a borrowing route.
 *
 * `consensus` takes the value the most distinct providers publish, with the
 * smaller value winning a tie; `largest` and `smallest` take that extreme. The
 * reported source is the lexicographically smallest provider at the chosen
 * value, so the answer does not depend on the order the host listed providers.
 */
function pickBorrowed(
	matches: readonly FamilyRoute[],
	strategy: BorrowStrategy,
): { context: number; providerID: string } | undefined {
	const value = (route: FamilyRoute) => route.context ?? 0;
	let chosen = 0;
	if (strategy === "largest") {
		chosen = Math.max(...matches.map(value));
	} else if (strategy === "smallest") {
		chosen = Math.min(...matches.map(value));
	} else {
		// One vote per provider, not per route: a provider publishing the same
		// window twice has not made it more true.
		const votes = new Map<number, Set<string>>();
		for (const route of matches) {
			const providers = votes.get(value(route)) ?? new Set<string>();
			providers.add(route.providerID);
			votes.set(value(route), providers);
		}
		let best = -1;
		for (const [context, providers] of votes) {
			if (
				providers.size > best ||
				(providers.size === best && context < chosen)
			) {
				best = providers.size;
				chosen = context;
			}
		}
	}
	let source: string | undefined;
	for (const route of matches) {
		if (value(route) !== chosen) continue;
		if (source === undefined || route.providerID < source) {
			source = route.providerID;
		}
	}
	return source === undefined
		? undefined
		: { context: chosen, providerID: source };
}

/**
 * Lend an unpublished window the value an identically named model publishes on
 * another connector.
 *
 * Only an exact normalized id counts: `deepseek-v4.1-flash` may borrow from the
 * same id on opencode, while `deepseek-v4.1-flash-free` and `-tee` are different
 * deals and keep their own (unknown) answer. A provider publishing its own paid
 * window for a pair retires any fallback the balancer learned while it had none;
 * that retirement runs over every family first, so a publication appearing in a
 * later family cannot be missed by an earlier one.
 */
function applyAssumedWindows(db: Database, families: readonly ModelFamily[]) {
	for (const family of families) {
		const routes = [...new Set([...family.routes, ...family.targets])];
		for (const route of routes) {
			if (route.contextSource !== "published") continue;
			if (typeof route.context !== "number" || route.context <= 0) continue;
			if (isFreeID(route.modelID)) continue;
			clearUnknownWindowFallback(db, route.providerID, route.modelID);
		}
	}

	const mode = readUnknownWindowMode(db);
	const manualTokens =
		mode === "manual" ? readUnknownWindowTokens(db) : undefined;
	for (const family of families) {
		const routes = [...new Set([...family.routes, ...family.targets])];
		if (mode === "manual") {
			if (manualTokens === undefined || manualTokens <= 0) continue;
			for (const route of routes) {
				if (route.contextSource !== "unknown") continue;
				route.context = manualTokens;
				route.contextSource = "manual";
				route.assumedFrom = "";
			}
			continue;
		}
		const published = routes.filter(
			(route) =>
				route.contextSource === "published" &&
				typeof route.context === "number" &&
				route.context > 0 &&
				!isFreeID(route.modelID),
		);
		if (published.length === 0) continue;
		for (const route of routes) {
			if (route.contextSource !== "unknown") continue;
			if (isFreeID(route.modelID)) continue;
			const wanted = normalizeModel(route.modelID);
			const matches = published.filter(
				(entry) =>
					entry.providerID !== route.providerID &&
					normalizeModel(entry.modelID) === wanted,
			);
			if (matches.length === 0) continue;
			// A pair that already overflowed on a borrowed window stops trusting
			// consensus and borrows the smallest value anyone publishes.
			const strategy: BorrowStrategy =
				mode === "auto"
					? readUnknownWindowFallback(db, route.providerID, route.modelID)
						? "smallest"
						: "consensus"
					: mode;
			const borrowed = pickBorrowed(matches, strategy);
			if (!borrowed) continue;
			route.context = borrowed.context;
			route.contextSource = "assumed";
			route.assumedFrom = borrowed.providerID;
		}
	}
}

/**
 * Whether a model's own id says it bills, and which way: `hy3-paid` says paid,
 * `…-free` says free, and an id that says nothing says nothing.
 *
 * This is the one thing a matching *title* must not merge away. Two providers
 * calling the same weights `Hy3` is a reason to treat them as one row; one
 * calling its spelling `hy3-paid` and the other not is a reason not to, because
 * the paid one can spend and the free one must not.
 */
function priceTag(modelID: string): string | undefined {
	const match = /(?:^|[/:_.-])(paid|free)(?=$|[/:_.-])/i.exec(
		normalizeModel(modelID),
	);
	return match?.[1]?.toLowerCase();
}

/** The price tags a whole row's targets carry, as a comparable set. */
function rowPriceTags(routes: readonly FamilyRoute[]) {
	return [
		...new Set(
			routes
				.map((route) => priceTag(route.modelID))
				.filter((tag): tag is string => tag !== undefined),
		),
	]
		.sort()
		.join(",");
}

type NodeInfo = {
	familyRoot: string[];
	groupStem: string;
	version?: string;
	variantTokens: string[];
	isBase: boolean;
};

type CatalogRecord = {
	kind: "declared" | "remote";
	providerID: string;
	modelID: string;
	name: string;
	package: string;
	baseURL: string;
	context?: number;
	contextSource: ContextSource;
	output?: number;
	free: boolean;
	variants: readonly Variant[];
	declared?: ModelRecord;
	providerName?: string;
	publishedName?: string;
	idTokens: string[];
	nameTokens: string[];
	cleanName: string;
	exposed: string[];
	info: NodeInfo;
};

type Node = {
	tokens: string[];
	parent?: Node;
	children: Node[];
	isBase: boolean;
	info: NodeInfo;
};

type Group = {
	family: string;
	label: string;
	/** Higher is a more canonical spelling of the family. */
	score: number;
	package: string;
	routes: FamilyRoute[];
	source?: ModelRecord;
	groupStem: string;
	stemTokens: string[];
	familyRoot: string[];
	version?: string;
	variantTokens: string[];
	isBase: boolean;
	records: CatalogRecord[];
};

function foldVersion(value: string) {
	let current = value;
	for (let pass = 0; pass < 2; pass += 1) {
		const next = current.replace(/(\d)-(\d+)(?=-|\.|$)/g, "$1.$2");
		if (next === current) break;
		current = next;
	}
	return current;
}

function tokenize(value: string): string[] {
	return foldVersion(normalizeModel(value)).split("-").filter(Boolean);
}

function stripTrailingFreeTokens(tokens: readonly string[]): string[] {
	const copy = tokens.slice();
	while (copy.length > 0 && copy[copy.length - 1] === "free") copy.pop();
	return copy;
}

function isVersionToken(token: string | undefined): boolean {
	return token !== undefined && /^\d{4,8}$/.test(token);
}

/**
 * A provider's rolling build marker. Unlike a numeric build, `latest` has no
 * numeric ceiling of its own; candidate matching lets it stand in for the
 * newest numeric build in the same exposed family.
 */
function isRollingToken(token: string | undefined): boolean {
	return token === "latest";
}

function isBuildToken(token: string | undefined): boolean {
	return isVersionToken(token) || isRollingToken(token);
}

function exposedTokens(
	namespaced: boolean,
	idTokens: readonly string[],
	nameTokens: readonly string[],
): string[] {
	if (!namespaced && isSubsequence(idTokens, nameTokens)) {
		return nameTokens.slice();
	}
	const rolling =
		nameTokens[nameTokens.length - 1] === "latest" &&
		idTokens[idTokens.length - 1] !== "latest";
	return rolling ? [...idTokens, "latest"] : idTokens.slice();
}

function isSubsequence(
	needle: readonly string[],
	haystack: readonly string[],
): boolean {
	let index = 0;
	for (const token of haystack) {
		if (needle[index] === token) index += 1;
		if (index === needle.length) return true;
	}
	return needle.length === 0;
}

function sameTokens(
	left: readonly string[],
	right: readonly string[],
): boolean {
	return (
		left.length === right.length &&
		left.every((token, index) => token === right[index])
	);
}

function cleanDisplay(
	rawName: string,
	providerID: string,
	providerName: string | undefined,
	idTokens: readonly string[],
): { cleanName: string; tokens: string[] } {
	let text = rawName
		.replace(/\(([^)]*)\)/g, (_match, inner: string) =>
			tokenize(inner).includes("latest") ? ` (${inner}) ` : " ",
		)
		.replace(/\s+/g, " ")
		.trim();
	while (/(?:^|[\s._:-])free$/i.test(text)) {
		const next = text.replace(/(?:^|[\s._:-])free$/i, "").trim();
		if (!next) break;
		text = next;
	}
	if (!text) text = rawName;
	const decoration = new Set<string>([
		...tokenize(providerID),
		...(providerName ? tokenize(providerName) : []),
	]);
	const words = text.split(/\s+/).filter(Boolean);
	const perWord = words.map((word) => tokenize(word));
	let lead = 0;
	while (
		lead < perWord.length &&
		perWord[lead]!.length > 0 &&
		perWord[lead]!.every((token) => decoration.has(token))
	) {
		lead += 1;
	}
	let tail = perWord.length;
	while (tail > lead) {
		const word = perWord[tail - 1]!;
		const rollingMarker = word.length === 1 && isRollingToken(word[0]);
		if (
			rollingMarker ||
			word.length === 0 ||
			!word.every((token) => decoration.has(token))
		) {
			break;
		}
		tail -= 1;
	}
	const remaining = words.slice(lead, tail);
	const remainingTokens = remaining.flatMap((word) => tokenize(word));
	if (remaining.length > 0 && isSubsequence(idTokens, remainingTokens)) {
		text = remaining.join(" ");
	}
	const tokens = stripTrailingFreeTokens(
		remaining.length > 0 && isSubsequence(idTokens, remainingTokens)
			? remainingTokens
			: words.flatMap((word) => tokenize(word)),
	);
	return { cleanName: text, tokens };
}

function buildNodeInfos(records: CatalogRecord[]) {
	const nodes = new Map<string, Node>();
	for (const record of records) {
		if (record.exposed.length === 0) continue;
		const key = record.exposed.join("-");
		if (!nodes.has(key)) {
			nodes.set(key, {
				children: [],
				info: {
					familyRoot: [],
					groupStem: "",
					isBase: false,
					variantTokens: [],
				},
				isBase: false,
				tokens: record.exposed.slice(),
			});
		}
	}
	for (const node of nodes.values()) {
		for (let length = node.tokens.length - 1; length >= 1; length -= 1) {
			const parent = nodes.get(node.tokens.slice(0, length).join("-"));
			if (parent) {
				node.parent = parent;
				parent.children.push(node);
				break;
			}
		}
	}
	const ordered = [...nodes.values()].sort(
		(left, right) => left.tokens.length - right.tokens.length,
	);
	for (const node of ordered) {
		// A rolling `(latest)` child aliases a build of the family it sits in;
		// it must not promote a versionless variant node into a separate base.
		const versionedChild = node.children.some((child) =>
			child.tokens.slice(node.tokens.length).some(isVersionToken),
		);
		node.isBase = node.parent === undefined || versionedChild;
		if (node.isBase) {
			node.info = {
				familyRoot: node.tokens.slice(),
				groupStem: node.tokens.join("-"),
				isBase: true,
				variantTokens: [],
			};
			continue;
		}
		const parent = node.parent;
		if (!parent) continue;
		const increment = node.tokens.slice(parent.tokens.length);
		// A numeric build wins over a redundant `(latest)` marker, and the marker
		// never becomes a variant token.
		const numericIndex = increment.findIndex(isVersionToken);
		const versionIndex =
			numericIndex >= 0 ? numericIndex : increment.findIndex(isRollingToken);
		const versionToken =
			versionIndex >= 0 ? increment[versionIndex] : undefined;
		const added = increment.filter(
			(token, index) => index !== versionIndex && !isRollingToken(token),
		);
		const version = versionToken ?? parent.info.version;
		const variantTokens = [...parent.info.variantTokens, ...added];
		const familyRoot = parent.info.familyRoot.slice();
		node.info = {
			familyRoot,
			groupStem: [
				...familyRoot,
				...(version ? [version] : []),
				...variantTokens,
			].join("-"),
			isBase: false,
			variantTokens,
			...(version ? { version } : {}),
		};
	}
	return nodes;
}

function recordNodeInfo(
	record: CatalogRecord,
	nodes: ReadonlyMap<string, Node>,
) {
	const node = nodes.get(record.exposed.join("-"));
	if (!node) return record.info ?? nodeFallbackInfo(record);
	if (!node.isBase && node.parent) {
		const parent = node.parent;
		const suffix = node.tokens.slice(parent.tokens.length);
		const versioned = suffix.some(isBuildToken);
		const priced = suffix.some((token) => token === "paid" || token === "free");
		if (
			suffix.length > 0 &&
			!versioned &&
			!priced &&
			sameTokens(record.nameTokens, parent.tokens)
		) {
			return parent.info;
		}
	}
	return node.info;
}

function nodeFallbackInfo(record: CatalogRecord): NodeInfo {
	const tokens = record.exposed.length > 0 ? record.exposed : ["model"];
	return {
		familyRoot: tokens.slice(),
		groupStem: tokens.join("-"),
		isBase: true,
		variantTokens: [],
	};
}

/**
 * One group per exposed model family, whatever package each record speaks.
 *
 * The family is the user's unit ("Claude Opus 4.8"), not the wire format; a row
 * holding chat, messages, responses, and Vercel targets is the point of the
 * dispatch provider, so the package must not take part in the key.
 */
function groupKeyOf(record: CatalogRecord) {
	return record.info.groupStem;
}

/** Sibling variants share an exposed root, regardless of their packages. */
function siblingKeyOf(group: Group) {
	return group.familyRoot.join("-");
}

function makeGroup(record: CatalogRecord): Group {
	const info = record.info;
	return {
		family: info.groupStem,
		familyRoot: info.familyRoot.slice(),
		groupStem: info.groupStem,
		isBase: info.isBase,
		label: record.cleanName || record.name,
		package: record.package,
		records: [record],
		routes: [],
		score: -1,
		stemTokens: info.groupStem.split("-"),
		variantTokens: info.variantTokens.slice(),
		...(info.version ? { version: info.version } : {}),
	};
}

function recordIdStem(record: CatalogRecord) {
	return stripTrailingFreeTokens(tokenize(record.modelID)).join("-");
}

function buildRoutesForGroup(
	group: Group,
	namespaces: ReadonlyMap<string, ReadonlySet<string>>,
) {
	const byProvider = new Map<string, CatalogRecord[]>();
	for (const record of group.records) {
		const list = byProvider.get(record.providerID) ?? [];
		list.push(record);
		byProvider.set(record.providerID, list);
	}
	const routes: FamilyRoute[] = [];
	const routeRecords = new Map<string, CatalogRecord>();
	for (const [providerID, records] of byProvider) {
		const paid = records.filter((record) => !record.free);
		const free = records.filter((record) => record.free);
		let chosen: CatalogRecord | undefined;
		for (const candidate of paid) {
			if (!chosen) {
				chosen = candidate;
				continue;
			}
			const candidateExact = recordIdStem(candidate) === group.groupStem;
			const heldExact = recordIdStem(chosen) === group.groupStem;
			if (candidateExact && !heldExact) {
				chosen = candidate;
			} else if (
				candidateExact === heldExact &&
				preferredSpelling(candidate, chosen, namespaces)
			) {
				chosen = candidate;
			}
		}
		const freeRecord = pickFreeSibling(free, chosen?.package);
		if (chosen) {
			const freeVariant = freeVariantOf(freeRecord);
			routes.push({
				available: true,
				baseURL: chosen.baseURL,
				context: chosen.context,
				contextSource: chosen.contextSource,
				free: false,
				...(freeVariant ? { freeVariant } : {}),
				modelID: chosen.modelID,
				name: chosen.name,
				output: chosen.output,
				package: chosen.package,
				providerID,
				variants: [...chosen.variants],
			});
			routeRecords.set(providerID, chosen);
			continue;
		}
		if (freeRecord) {
			routes.push({
				available: true,
				baseURL: freeRecord.baseURL,
				context: freeRecord.context,
				contextSource: freeRecord.contextSource,
				free: true,
				modelID: freeRecord.modelID,
				name: freeRecord.name,
				output: freeRecord.output,
				package: freeRecord.package,
				providerID,
				variants: [...freeRecord.variants],
			});
			routeRecords.set(providerID, freeRecord);
		}
	}
	group.routes = routes;
	group.package = routes.some((route) => route.package === DEFAULT_PACKAGE)
		? DEFAULT_PACKAGE
		: (routes[0]?.package ?? group.records[0]?.package ?? group.package);
	for (const record of group.records) {
		const score =
			(recordIdStem(record) === group.groupStem ? 2 : 0) +
			(normalizeModel(record.cleanName) === group.groupStem ? 1 : 0);
		if (record.kind === "declared" && score > group.score) {
			group.score = score;
			group.source = record.declared;
		}
	}
	if (!group.source) {
		const declared = group.records.find(
			(record) => record.kind === "declared" && record.declared,
		);
		if (declared) group.source = declared.declared;
	}
	// Keep the source on a route that the row actually carries, preferring a
	// billed record when one exists.
	const carried = new Set(
		[...routeRecords.values()]
			.filter((record) => record.kind === "declared" && record.declared)
			.map((record) => record.declared as ModelRecord),
	);
	if (carried.size > 0 && group.source && !carried.has(group.source)) {
		const first = [...routeRecords.values()].find(
			(record) => record.kind === "declared" && record.declared,
		);
		if (first?.declared) group.source = first.declared;
	}
}

function selectBaseLabel(group: Group): string {
	const ranked = group.records
		.map((record, index) => ({
			exactId: recordIdStem(record) === group.groupStem,
			index,
			record,
			rootContained: isSubsequence(group.familyRoot, record.nameTokens),
			titleCase: /[A-Z]/.test(record.cleanName),
		}))
		.filter((entry) => entry.record.cleanName.length > 0);
	ranked.sort((left, right) => {
		if (left.rootContained !== right.rootContained) {
			return Number(right.rootContained) - Number(left.rootContained);
		}
		if (left.titleCase !== right.titleCase) {
			return Number(right.titleCase) - Number(left.titleCase);
		}
		if (left.exactId !== right.exactId) {
			return Number(right.exactId) - Number(left.exactId);
		}
		const lengthDiff =
			left.record.cleanName.length - right.record.cleanName.length;
		if (lengthDiff !== 0) return lengthDiff;
		return left.index - right.index;
	});
	return ranked[0]?.record.cleanName ?? group.groupStem;
}

function suffixDisplayFromName(
	cleanName: string,
	rootTokens: readonly string[],
	suffixTokens: readonly string[],
): string | undefined {
	const words = cleanName.split(/\s+/).filter(Boolean);
	if (words.length === 0) return undefined;
	const flat: string[] = [];
	const wordEnds: number[] = [];
	for (const word of words) {
		flat.push(...tokenize(word));
		wordEnds.push(flat.length);
	}
	const expected = [...rootTokens, ...suffixTokens];
	if (!sameTokens(flat, expected)) return undefined;
	const boundary = wordEnds.indexOf(rootTokens.length);
	if (boundary < 0) return undefined;
	const suffixWords = words.slice(boundary + 1);
	return suffixWords.length > 0 ? suffixWords.join(" ") : undefined;
}

function displayToken(token: string) {
	return token.length > 0
		? `${token.charAt(0).toUpperCase()}${token.slice(1)}`
		: token;
}

function selectVariantLabel(
	group: Group,
	baseLabel: string,
	baseLabelTokens: readonly string[],
): string {
	const suffixTokens = [
		...(group.version ? [group.version] : []),
		...group.variantTokens,
	];
	const suffixOrders = [
		suffixTokens,
		...(group.version ? [[...group.variantTokens, group.version]] : []),
	];
	const nonNumericMarker =
		group.version === undefined &&
		group.variantTokens.length > 0 &&
		group.variantTokens.every((token) => !isVersionToken(token));
	if (nonNumericMarker) {
		const matching = group.records.find(
			(record) =>
				record.cleanName.length > 0 &&
				sameTokens(record.nameTokens, baseLabelTokens),
		);
		if (matching) return matching.cleanName;
	}
	const ranked = group.records
		.map((record, index) => {
			let suffix: string | undefined;
			for (const order of suffixOrders) {
				suffix = suffixDisplayFromName(
					record.cleanName,
					group.familyRoot,
					order,
				);
				if (suffix !== undefined) break;
			}
			return { index, record, suffix };
		})
		.filter(
			(
				entry,
			): entry is { index: number; record: CatalogRecord; suffix: string } =>
				entry.suffix !== undefined,
		)
		.sort((left, right) => {
			const leftTitle = /[A-Z]/.test(left.record.cleanName);
			const rightTitle = /[A-Z]/.test(right.record.cleanName);
			if (leftTitle !== rightTitle) {
				return Number(rightTitle) - Number(leftTitle);
			}
			return left.index - right.index;
		});
	if (ranked[0]) return `${baseLabel} ${ranked[0].suffix}`;
	const fallback = suffixTokens.map(displayToken).join(" ");
	return fallback ? `${baseLabel} ${fallback}` : baseLabel;
}

function mergeByTitle(groups: Map<string, Group>) {
	const kept = new Map<string, Group>();
	const alias = new Map<string, string>();
	for (const [key, group] of groups) {
		const title = normalizeModel(group.label);
		const price = rowPriceTags(group.routes);
		let target: string | undefined;
		for (const [candidateKey, candidate] of kept) {
			if (normalizeModel(candidate.label) !== title) continue;
			if (rowPriceTags(candidate.routes) !== price) continue;
			target = candidateKey;
			break;
		}
		if (target === undefined) {
			kept.set(key, group);
			alias.set(key, key);
			continue;
		}
		const existing = kept.get(target);
		if (!existing) {
			kept.set(key, group);
			continue;
		}
		for (const route of group.routes) {
			const same = existing.routes.findIndex(
				(entry) => entry.providerID === route.providerID,
			);
			if (same < 0) {
				existing.routes.push(route);
				continue;
			}
			if (
				normalizeModel(route.modelID) === existing.family &&
				normalizeModel(existing.routes[same]?.modelID ?? "") !== existing.family
			) {
				existing.routes[same] = route;
			}
		}
		if (group.score > existing.score) {
			existing.label = group.label;
			existing.score = group.score;
			if (group.source) existing.source = group.source;
		}
		alias.set(key, target);
	}
	return { alias, groups: kept };
}

function distinguishTitles(groups: Map<string, Group>) {
	const byTitle = new Map<string, string[]>();
	for (const [key, group] of groups) {
		const title = `${normalizeModel(group.label)}|${group.package}`;
		const keys = byTitle.get(title) ?? [];
		keys.push(key);
		byTitle.set(title, keys);
	}
	for (const keys of byTitle.values()) {
		if (keys.length < 2) continue;
		const words = keys.map(
			(key) => groups.get(key)?.stemTokens ?? key.split("-"),
		);
		let shared = 0;
		while (words.every((list) => list[shared] === words[0]?.[shared])) {
			shared += 1;
			if (words.every((list) => list.length <= shared)) break;
		}
		for (const [index, key] of keys.entries()) {
			const note = (words[index] ?? []).slice(shared).join(" ");
			const group = groups.get(key);
			if (!group || note === "") continue;
			group.label = `${group.label} (${note})`;
		}
	}
}

function variantDistance(
	left: readonly string[],
	right: readonly string[],
): number {
	const leftSet = new Set(left);
	const rightSet = new Set(right);
	let distance = 0;
	for (const token of leftSet) if (!rightSet.has(token)) distance += 1;
	for (const token of rightSet) if (!leftSet.has(token)) distance += 1;
	return distance;
}

function versionValue(token: string) {
	const value = Number(token);
	return Number.isFinite(value) ? value : 0;
}

function compareVersionDesc(left: Group, right: Group) {
	const diff =
		versionValue(right.version ?? "0") - versionValue(left.version ?? "0");
	return diff !== 0 ? diff : left.groupStem.localeCompare(right.groupStem);
}

/**
 * Semantic version tokens under a shared exposed root, such as `5.3`, `5.2`,
 * `4.1` or `4`. Build numbers (`1017`, `1214`) stay version tokens, so they do
 * not participate in this signature and keep their existing build fallback.
 */
function semanticVersionTokens(group: Group): string[] {
	return group.variantTokens.filter(
		(token) => !isVersionToken(token) && /^v?\d+(?:\.\d+)*$/i.test(token),
	);
}

/**
 * Whether two sibling groups may be automatic fallbacks for each other.
 *
 * Semantic versions are separate model lines: a semantic-version selection
 * accepts only non-base candidates with the same semantic signature, and a
 * non-semantic selection rejects semantic-version candidates. Build-number
 * groups have empty signatures and keep their existing lower-version/base
 * fallback within the build-version family.
 */
function semanticCompatible(selected: Group, candidate: Group): boolean {
	const selectedTokens = semanticVersionTokens(selected);
	const candidateTokens = semanticVersionTokens(candidate);
	if (selectedTokens.length > 0) {
		return !candidate.isBase && sameTokens(selectedTokens, candidateTokens);
	}
	return candidateTokens.length === 0;
}

function isRolling(version: string | undefined): boolean {
	return version !== undefined && isRollingToken(version);
}

function numericBuildValue(group: Group): number | undefined {
	if (group.version === undefined || isRolling(group.version)) return undefined;
	return versionValue(group.version);
}

/**
 * The newest numeric build in a sibling family, ignoring rolling `latest`
 * aliases. A rolling group has no value of its own, so it inherits this newest
 * value when comparing against numeric builds.
 */
function newestNumericBuild(
	selected: Group,
	compatible: readonly Group[],
): number | undefined {
	let newest = numericBuildValue(selected);
	for (const candidate of compatible) {
		if (candidate.isBase) continue;
		const value = numericBuildValue(candidate);
		if (value !== undefined && (newest === undefined || value > newest)) {
			newest = value;
		}
	}
	return newest;
}

/**
 * Whether a rolling group is only an alias for an explicit newest-build group
 * with the same variants. Such a duplicate row stays in the sibling pool for
 * matching but is not offered as a second picker entry.
 */
function rollingAliasesNumeric(
	group: Group,
	siblings: readonly Group[],
): boolean {
	if (group.isBase || !isRolling(group.version)) return false;
	const compatible = siblings.filter(
		(candidate) => candidate !== group && semanticCompatible(group, candidate),
	);
	const newest = newestNumericBuild(group, compatible);
	if (newest === undefined) return false;
	return compatible.some(
		(candidate) =>
			!candidate.isBase &&
			candidate.version !== undefined &&
			!isRolling(candidate.version) &&
			versionValue(candidate.version) === newest &&
			sameTokens(candidate.variantTokens, group.variantTokens),
	);
}

type CandidateGroup = {
	cls: number;
	group: Group;
	/**
	 * Providers whose rolling `latest` candidate was ruled out by the build
	 * ceiling are also skipped for versionless non-base fallbacks; their
	 * unpinned sibling must not turn an older pinned chain into a different
	 * variant (for example `ultrafast`).
	 */
	skipProviders?: ReadonlySet<string>;
};

/**
 * Candidate groups ordered by closeness. Rolling `latest` groups stand in for
 * the newest numeric build when their variant matches (or differ only by
 * variant): both sides of the comparison use that equivalence, while a chain
 * capped at an older numeric build does not accept a newer `latest` alias.
 */
function candidateGroupsFor(
	group: Group,
	siblings: readonly Group[],
): CandidateGroup[] {
	const compatible = siblings.filter(
		(candidate) => candidate !== group && semanticCompatible(group, candidate),
	);
	const bases = compatible
		.filter((candidate) => candidate.isBase)
		.sort((left, right) => left.groupStem.localeCompare(right.groupStem));
	const rolling = compatible.filter(
		(candidate) => !candidate.isBase && isRolling(candidate.version),
	);
	const sameVariants = (candidate: Group) =>
		sameTokens(candidate.variantTokens, group.variantTokens);
	if (group.isBase) {
		const result: CandidateGroup[] = [{ cls: 0, group }];
		const rollingBase = rolling
			.filter((candidate) => candidate.variantTokens.length === 0)
			.sort((left, right) => left.groupStem.localeCompare(right.groupStem));
		for (const candidate of rollingBase) {
			result.push({ cls: 1, group: candidate });
		}
		return result;
	}

	const newest = newestNumericBuild(group, compatible);
	if (group.version !== undefined) {
		const selectedIsRolling = isRolling(group.version);
		const selected =
			selectedIsRolling && newest !== undefined
				? String(newest)
				: group.version;
		const selectedValue = versionValue(selected);
		const aliasesNewest =
			selectedIsRolling || (newest !== undefined && selectedValue === newest);
		const numeric = compatible.filter(
			(candidate) =>
				!candidate.isBase &&
				candidate.version !== undefined &&
				!isRolling(candidate.version),
		);
		const rollingEffective = aliasesNewest ? rolling : [];
		const exactEquivalents = [
			...numeric.filter(
				(candidate) =>
					candidate.version === selected && sameVariants(candidate),
			),
			...rollingEffective.filter(sameVariants),
		].sort((left, right) => left.groupStem.localeCompare(right.groupStem));
		const result: CandidateGroup[] = [
			{ cls: 0, group },
			...exactEquivalents.map((candidate) => ({ cls: 0, group: candidate })),
		];
		const class1 = [
			...numeric.filter(
				(candidate) =>
					candidate.version === selected && !sameVariants(candidate),
			),
			...rollingEffective.filter((candidate) => !sameVariants(candidate)),
		].sort((left, right) => {
			const distance =
				variantDistance(left.variantTokens, group.variantTokens) -
				variantDistance(right.variantTokens, group.variantTokens);
			if (distance !== 0) return distance;
			const count = left.variantTokens.length - right.variantTokens.length;
			if (count !== 0) return count;
			return left.groupStem.localeCompare(right.groupStem);
		});
		const allowed = numeric.filter(
			(candidate) => versionValue(candidate.version ?? "0") <= selectedValue,
		);
		const class2 = allowed
			.filter(
				(candidate) =>
					versionValue(candidate.version ?? "0") < selectedValue &&
					sameVariants(candidate),
			)
			.sort(compareVersionDesc);
		const class3 = compatible
			.filter(
				(candidate) =>
					!candidate.isBase &&
					candidate.version === undefined &&
					sameVariants(candidate),
			)
			.sort((left, right) => left.groupStem.localeCompare(right.groupStem));
		const class4 = allowed
			.filter(
				(candidate) =>
					versionValue(candidate.version ?? "0") < selectedValue &&
					!sameVariants(candidate),
			)
			.sort((left, right) => {
				const version =
					versionValue(right.version ?? "0") -
					versionValue(left.version ?? "0");
				if (version !== 0) return version;
				const distance =
					variantDistance(left.variantTokens, group.variantTokens) -
					variantDistance(right.variantTokens, group.variantTokens);
				if (distance !== 0) return distance;
				const count = left.variantTokens.length - right.variantTokens.length;
				if (count !== 0) return count;
				return left.groupStem.localeCompare(right.groupStem);
			});
		const class5 = compatible
			.filter(
				(candidate) =>
					!candidate.isBase &&
					candidate.version === undefined &&
					!sameVariants(candidate),
			)
			.sort((left, right) => {
				const distance =
					variantDistance(left.variantTokens, group.variantTokens) -
					variantDistance(right.variantTokens, group.variantTokens);
				if (distance !== 0) return distance;
				const count = left.variantTokens.length - right.variantTokens.length;
				if (count !== 0) return count;
				return left.groupStem.localeCompare(right.groupStem);
			});
		let skipProviders: ReadonlySet<string> | undefined;
		if (!aliasesNewest && rolling.length > 0) {
			const excluded = new Set<string>();
			for (const candidate of rolling) {
				for (const route of candidate.routes) excluded.add(route.providerID);
			}
			if (excluded.size > 0) skipProviders = excluded;
		}
		for (const [cls, list] of [
			[1, class1],
			[2, class2],
			[3, class3],
			[4, class4],
			[5, class5],
		] as const) {
			for (const candidate of list) {
				result.push({
					cls,
					group: candidate,
					...(skipProviders && (cls === 3 || cls === 5)
						? { skipProviders }
						: {}),
				});
			}
		}
		for (const candidate of bases) result.push({ cls: 9, group: candidate });
		return result;
	}

	const explicit = compatible.filter(
		(candidate) =>
			!candidate.isBase &&
			candidate.version !== undefined &&
			!isRolling(candidate.version),
	);
	const versionless = compatible.filter(
		(candidate) => !candidate.isBase && candidate.version === undefined,
	);
	const rollingExact = rolling
		.filter(sameVariants)
		.sort((left, right) => left.groupStem.localeCompare(right.groupStem));
	const result: CandidateGroup[] = [
		{ cls: 0, group },
		...rollingExact.map((candidate) => ({ cls: 0, group: candidate })),
	];
	const class1 = explicit.filter(sameVariants).sort(compareVersionDesc);
	const rollingValue = newest ?? 0;
	const class2 = [
		...explicit.filter((candidate) => !sameVariants(candidate)),
		...rolling.filter((candidate) => !sameVariants(candidate)),
	].sort((left, right) => {
		const distance =
			variantDistance(left.variantTokens, group.variantTokens) -
			variantDistance(right.variantTokens, group.variantTokens);
		if (distance !== 0) return distance;
		const leftValue = isRolling(left.version)
			? rollingValue
			: versionValue(left.version ?? "0");
		const rightValue = isRolling(right.version)
			? rollingValue
			: versionValue(right.version ?? "0");
		const version = rightValue - leftValue;
		if (version !== 0) return version;
		const count = left.variantTokens.length - right.variantTokens.length;
		if (count !== 0) return count;
		return left.groupStem.localeCompare(right.groupStem);
	});
	const class3 = versionless
		.filter((candidate) => !sameVariants(candidate))
		.sort((left, right) => {
			const distance =
				variantDistance(left.variantTokens, group.variantTokens) -
				variantDistance(right.variantTokens, group.variantTokens);
			if (distance !== 0) return distance;
			const count = left.variantTokens.length - right.variantTokens.length;
			if (count !== 0) return count;
			return left.groupStem.localeCompare(right.groupStem);
		});
	for (const [cls, list] of [
		[1, class1],
		[2, class2],
		[3, class3],
	] as const) {
		for (const candidate of list) result.push({ cls, group: candidate });
	}
	for (const candidate of bases) result.push({ cls: 9, group: candidate });
	return result;
}

function candidateRoutesFor(
	group: Group,
	siblings: readonly Group[],
	db: Database,
) {
	const ordered = candidateGroupsFor(group, siblings);
	const seen = new Set<string>();
	const candidates: FamilyRoute[] = [];
	for (const entry of ordered) {
		const selected = new Set<string>();
		for (const route of entry.group.routes) {
			if (entry.skipProviders?.has(route.providerID)) continue;
			if (seen.has(route.providerID)) continue;
			selected.add(route.providerID);
			candidates.push({ ...route, candidateClass: entry.cls });
		}
		for (const providerID of selected) seen.add(providerID);
	}
	return sortRoutes(candidates, db);
}

/**
 * The output any hop of this row can hold. The declared output is the smallest
 * the row may be sent, so every target can answer it.
 */
function rowOutput(targets: readonly FamilyRoute[]): number {
	const outputs = targets
		.map((target) => target.output)
		.filter((value): value is number => typeof value === "number" && value > 0);
	return outputs.length > 0 ? Math.min(...outputs) : 0;
}

/**
 * The key a stored chain contributes to.
 *
 * A row stored before v3 may carry the old wire-format suffix, and the loader
 * cannot know whether `foo-anthropic` was a suffix or the user's own name. The
 * v3 migration marks only the rows that existed then, so this strips a suffix
 * only when that marker says it was one; everything else keeps its key.
 */
function storedRowKey(
	alias: ReadonlyMap<string, string>,
	chain: StoredChain,
): string {
	const folded = chain.legacyKey
		? stripLegacyStoredSuffix(chain.familyKey)
		: undefined;
	return alias.get(chain.familyKey) ?? folded ?? chain.familyKey;
}

/** The one suffix resolver, migration-only; never used to group live records. */
function stripLegacyStoredSuffix(key: string): string | undefined {
	for (const suffix of LEGACY_STORED_SUFFIXES) {
		if (key.endsWith(suffix) && key.length > suffix.length) {
			return key.slice(0, -suffix.length);
		}
	}
	const packaged = /-package-[a-z0-9]+(?:-[a-z0-9]+)*$/.exec(key);
	if (packaged && packaged.index > 0) return key.slice(0, packaged.index);
	return undefined;
}

/**
 * The canonical exact key first, then a fixed string order. Never the order the
 * database happened to return, so two runs union the same row the same way.
 */
function compareStoredChains(rowKey: string) {
	return (left: StoredChain, right: StoredChain) => {
		const leftExact = left.familyKey === rowKey ? 0 : 1;
		const rightExact = right.familyKey === rowKey ? 0 : 1;
		if (leftExact !== rightExact) return leftExact - rightExact;
		if (left.familyKey === right.familyKey) return 0;
		return left.familyKey < right.familyKey ? -1 : 1;
	};
}

/**
 * One stored target as a route, carrying the target's own package.
 *
 * The row's package is only a fallback for rows written before v3: a chain may
 * mix packages now, and resolving the row's package for every hop is what used
 * to make a mixed row impossible.
 */
function storedTargetRoute(input: {
	byRef: ReadonlyMap<string, ModelRecord>;
	chain: StoredChain;
	freeSiblings: ReadonlyMap<string, readonly CatalogRecord[]>;
	listedByRef: ReadonlyMap<string, RemoteModel>;
	target: {
		baseURL: string;
		modelID: string;
		package?: string;
		providerID: string;
	};
}): FamilyRoute {
	const { byRef, chain, freeSiblings, listedByRef, target } = input;
	const record = byRef.get(`${target.providerID}:${target.modelID}`);
	const listed = listedByRef.get(`${target.providerID}:${target.modelID}`);
	const packageName = target.package ?? chain.package;
	// The stored id may be paid while the credential serving it is told to
	// spend nothing, in which case the provider's free spelling is what is
	// sent. Carry it on the target so routing can swap it in. The lookup is the
	// free-stripped group stem, so a stored 1214 target pairs with the
	// provider's 1214 free sibling rather than the base family's, and the paid
	// package picks the sibling that speaks it when the provider publishes more
	// than one.
	const targetFree = record
		? isFreeModel({ cost: record.cost, modelID: target.modelID })
		: isFreeID(target.modelID);
	const stem = stripTrailingFreeTokens(tokenize(target.modelID)).join("-");
	const sibling =
		!targetFree && stem
			? pickFreeSibling(
					freeSiblings.get(`${target.providerID}:${stem}`),
					packageName,
				)
			: undefined;
	const freeVariant = freeVariantOf(sibling);
	const context = listed?.context ?? record?.limit?.context;
	const contextSource: ContextSource = listed
		? listed.context
			? "published"
			: "unknown"
		: record?.limit?.context
			? "declared"
			: "unknown";
	return {
		available: Boolean(record ?? listed),
		baseURL: stripTrailingSlash(target.baseURL),
		context,
		contextSource,
		free: record
			? isFreeModel({ cost: record.cost, modelID: target.modelID })
			: undefined,
		...(freeVariant ? { freeVariant } : {}),
		modelID: target.modelID,
		name: listed?.name ?? record?.name ?? target.modelID,
		output: listed?.output ?? record?.limit?.output,
		package: packageName,
		providerID: target.providerID,
		variants: (record?.variants ?? []) as Variant[],
	};
}

/**
 * Groups every connector's models into families, so
 * `deepseek/deepseek-v4.1-flash` and `deepseek-v4.1-flash` collapse into one
 * picker row that can route to either connector.
 *
 * A family is the exposed model, not its wire format. A row may hold routes
 * that speak different protocols; each route carries its own package and the
 * dispatcher encodes the request with that package. Two spellings of one model
 * therefore share a row instead of becoming one row per protocol.
 *
 * Only providers the balancer has accounts for are connectors: anything else is
 * somebody else's to bill.
 */
export async function loadCatalog(
	ctx: Context,
	db: Database,
): Promise<Catalog> {
	if (cached && Date.now() - cached.at < CACHE_MS) return cached.catalog;

	const connectorIDs = new Set(
		listAccounts(db).map((account) => account.providerID),
	);
	const models = await ctx.model.list();
	// The URL and wire format live on the provider itself, not only on its
	// models. Reading them there is what lets a provider whose `opencode.json`
	// entry declares no models at all still be described by its catalogue.
	const providerMeta = await providerMetaOf(ctx);
	// A model record's URL is the one that provider actually answered on before,
	// and for a multi-route provider it can differ from the provider-level one
	// (opencode exposes a Google route on its models and an OpenAI route on the
	// provider). First declared model wins, matching the old discovery order;
	// the provider URL is what a model-less provider falls back to.
	const fromModel = new Set<string>();
	for (const model of models.data) {
		if (fromModel.has(model.providerID)) continue;
		const baseURL = model.settings?.baseURL;
		if (typeof baseURL !== "string") continue;
		fromModel.add(model.providerID);
		const known = providerMeta.get(model.providerID);
		providerMeta.set(model.providerID, {
			baseURL: stripTrailingSlash(baseURL),
			name: known?.name,
			package: known?.package ?? model.package,
		});
	}

	// What each connector itself publishes, when it publishes anything. The
	// host's list is a snapshot of `opencode.json`, which is why a provider that
	// adds a model stayed invisible until somebody edited the file. A catalogue
	// read here is cached and never awaited, so a slow provider cannot hold the
	// catalogue open; the entries it adds are real models of that provider, with
	// the window the provider itself reports.
	const remote = new Map<string, RemoteModel[]>();
	for (const [providerID, meta] of providerMeta) {
		if (!connectorIDs.has(providerID)) continue;
		if (!meta.baseURL) continue;
		const listed = cachedRemoteModels(db, providerID, meta.baseURL);
		if (listed.length > 0) remote.set(providerID, [...listed]);
	}

	// Which vendors each id namespace sells. A namespace that hosts many
	// vendors bundles them (a subscription tier); a vendor's own namespace hosts
	// only itself (sold against credits). This is what tells the two spellings
	// of one model apart without naming either provider.
	const namespaces = new Map<string, Set<string>>();
	for (const model of models.data) {
		const [head, ...rest] = model.modelID.split("/");
		if (!head || rest.length === 0) continue;
		const set = namespaces.get(head) ?? new Set<string>();
		set.add((rest[0] ?? "").split("-")[0] ?? "");
		namespaces.set(head, set);
	}

	const declaredRecords: CatalogRecord[] = [];
	for (const model of models.data) {
		const providerID = model.providerID;
		if (providerID === BALANCER_PROVIDER_ID) continue;
		if (!connectorIDs.has(providerID)) continue;
		if (model.type && model.type !== "chat") continue;
		if (model.enabled === false) continue;
		const baseURL = stripTrailingSlash(
			model.settings?.baseURL ?? providerMeta.get(providerID)?.baseURL ?? "",
		);
		if (!baseURL) continue;
		if (!modelFamily(model.modelID)) continue;
		const idTokens = stripTrailingFreeTokens(tokenize(model.modelID));
		if (idTokens.length === 0) continue;
		const pkg =
			model.package ?? providerMeta.get(providerID)?.package ?? DEFAULT_PACKAGE;
		const providerName = providerMeta.get(providerID)?.name;
		const rawName = model.name ?? model.modelID;
		const cleaned = cleanDisplay(rawName, providerID, providerName, idTokens);
		const namespaced = /^[^/]+\//.test(model.modelID);
		const exposed = exposedTokens(namespaced, idTokens, cleaned.tokens);
		declaredRecords.push({
			baseURL,
			cleanName: cleaned.cleanName,
			context: model.limit?.context,
			contextSource: model.limit?.context ? "declared" : "unknown",
			declared: model,
			exposed,
			free: isFreeModel({ cost: model.cost, modelID: model.modelID }),
			idTokens,
			info: {
				familyRoot: [],
				groupStem: "",
				isBase: false,
				variantTokens: [],
			},
			kind: "declared",
			modelID: model.modelID,
			name: rawName,
			nameTokens: cleaned.tokens,
			output: model.limit?.output,
			package: pkg,
			providerID,
			providerName,
			variants: (model.variants ?? []) as Variant[],
		});
	}

	const remoteRecords = new Map<string, CatalogRecord[]>();
	const declaredCounts = new Map<string, number>();
	for (const [providerID, listed] of remote) {
		const meta = providerMeta.get(providerID);
		const sibling =
			models.data.find(
				(model) =>
					model.providerID === providerID &&
					!model.type &&
					typeof model.settings?.baseURL === "string",
			) ??
			models.data.find(
				(model) =>
					model.providerID === providerID &&
					model.type === "chat" &&
					typeof model.settings?.baseURL === "string",
			);
		const baseURL =
			meta?.baseURL ??
			(typeof sibling?.settings?.baseURL === "string"
				? stripTrailingSlash(sibling.settings.baseURL)
				: undefined);
		if (!baseURL) continue;
		const providerPackage =
			sibling?.package ?? meta?.package ?? DEFAULT_PACKAGE;
		const declaredCount = models.data.filter(
			(model) => model.providerID === providerID,
		).length;
		declaredCounts.set(providerID, declaredCount);
		const providerName = meta?.name;
		const list: CatalogRecord[] = [];
		for (const entry of listed) {
			if (!isChatCatalogueEntry(entry.id)) continue;
			if (!modelFamily(entry.id)) continue;
			const entryPackage = wirePackage(providerPackage, entry.endpoints);
			const idTokens = stripTrailingFreeTokens(tokenize(entry.id));
			if (idTokens.length === 0) continue;
			const rawName = entry.name ?? entry.id;
			const cleaned = cleanDisplay(rawName, providerID, providerName, idTokens);
			const namespaced = /^[^/]+\//.test(entry.id);
			const exposed = exposedTokens(namespaced, idTokens, cleaned.tokens);
			list.push({
				baseURL,
				cleanName: cleaned.cleanName,
				context: entry.context,
				contextSource: entry.context ? "published" : "unknown",
				exposed,
				free: isFreeID(entry.id),
				idTokens,
				info: {
					familyRoot: [],
					groupStem: "",
					isBase: false,
					variantTokens: [],
				},
				kind: "remote",
				modelID: entry.id,
				name: rawName,
				nameTokens: cleaned.tokens,
				output: entry.output,
				package: entryPackage,
				providerID,
				providerName,
				publishedName: entry.name,
				variants: [],
			});
		}
		if (list.length > 0) remoteRecords.set(providerID, list);
	}

	// A host's declared name can lag the provider's live catalogue. An ordinary
	// display-name update stays in place after grouping, but a published rolling
	// `(latest)` marker changes which build/variant group the id belongs to, so
	// adopt that identity before nodes and groups are built.
	const publishedByID = new Map<string, CatalogRecord>();
	for (const list of remoteRecords.values()) {
		for (const record of list) {
			publishedByID.set(`${record.providerID}:${record.modelID}`, record);
		}
	}
	for (const declared of declaredRecords) {
		const published = publishedByID.get(
			`${declared.providerID}:${declared.modelID}`,
		);
		if (!published) continue;
		if (published.exposed[published.exposed.length - 1] !== "latest") continue;
		if (sameTokens(published.exposed, declared.exposed)) continue;
		declared.cleanName = published.cleanName;
		declared.exposed = published.exposed.slice();
		declared.nameTokens = published.nameTokens.slice();
	}

	const allRecords = [...declaredRecords];
	for (const list of remoteRecords.values()) allRecords.push(...list);
	const nodes = buildNodeInfos(allRecords);
	for (const record of allRecords) {
		record.info = recordNodeInfo(record, nodes);
	}

	// A provider often offers the same model twice, once paid and once with a
	// free marker. Which one is sent is a per-credential decision, so the row
	// carries the free spelling alongside the paid one and routing picks between
	// them; a credential told to spend nothing is pointed at the sibling.
	const freeSiblings = new Map<string, CatalogRecord[]>();
	for (const record of allRecords) {
		if (!record.free) continue;
		const key = `${record.providerID}:${record.info.groupStem}`;
		const list = freeSiblings.get(key) ?? [];
		list.push(record);
		freeSiblings.set(key, list);
	}

	const groups = new Map<string, Group>();
	const addRecord = (record: CatalogRecord) => {
		const key = groupKeyOf(record);
		let group = groups.get(key);
		if (!group) {
			group = makeGroup(record);
			groups.set(key, group);
		} else {
			group.records.push(record);
		}
	};

	for (const record of declaredRecords) addRecord(record);

	// A provider that declares no models of its own is catalogue-only, and the
	// feed is the only thing that can give it rows. One that declares models has
	// already said which catalogue it sells: Cline publishes its 15 ClinePass
	// models in the config and a separate pay-per-use feed of 446 credit ids,
	// and taking the feed as rows made 446 rows that could only answer
	// "insufficient credits". Discovery still supplies windows and prices for
	// ids the config already names, which is evidence, not a source of new rows.
	for (const [providerID, list] of remoteRecords) {
		if ((declaredCounts.get(providerID) ?? 0) > 0) continue;
		for (const record of list) addRecord(record);
	}

	for (const [providerID, list] of remoteRecords) {
		if ((declaredCounts.get(providerID) ?? 0) === 0) continue;
		for (const record of list) {
			const declared = declaredRecords.find(
				(candidate) =>
					candidate.providerID === providerID &&
					candidate.modelID === record.modelID,
			);
			if (declared) {
				// The provider's own entry replaces the host's record for this id,
				// window included, without moving it to a key computed from the
				// remote display name.
				declared.baseURL = record.baseURL;
				declared.context = record.context;
				declared.contextSource = record.contextSource;
				declared.name = record.publishedName ?? declared.name;
				declared.output = record.output ?? declared.output;
				declared.package = record.package;
				continue;
			}
			const key = groupKeyOf(record);
			const group = groups.get(key);
			if (!group) continue;
			group.records.push(record);
		}
	}

	for (const group of groups.values()) {
		buildRoutesForGroup(group, namespaces);
	}
	for (const [key, group] of [...groups]) {
		if (group.routes.length === 0) groups.delete(key);
	}

	const baseLabels = new Map<string, string>();
	for (const group of groups.values()) {
		if (!group.isBase) continue;
		const label = selectBaseLabel(group);
		group.label = label;
		baseLabels.set(siblingKeyOf(group), label);
	}
	for (const group of groups.values()) {
		if (group.isBase) continue;
		const siblingKey = siblingKeyOf(group);
		const baseLabel =
			baseLabels.get(siblingKey) ??
			group.familyRoot.map(displayToken).join(" ");
		group.label = selectVariantLabel(group, baseLabel, tokenize(baseLabel));
	}

	// Every id spelling has been grouped; now merge the groups that are the one
	// model under different names, and tell apart the ones that stay.
	const merged = mergeByTitle(groups);
	distinguishTitles(merged.groups);

	const siblingIndex = new Map<string, Group[]>();
	for (const group of merged.groups.values()) {
		const siblingKey = siblingKeyOf(group);
		const list = siblingIndex.get(siblingKey) ?? [];
		list.push(group);
		siblingIndex.set(siblingKey, list);
	}

	const families: ModelFamily[] = [];
	const sources = new Map<string, ModelRecord>();
	for (const [key, group] of merged.groups) {
		const siblings = siblingIndex.get(siblingKeyOf(group)) ?? [group];
		if (rollingAliasesNumeric(group, siblings)) continue;
		const candidates = candidateRoutesFor(group, siblings, db);
		families.push({
			exactRoutes: group.routes.slice(),
			key,
			name: group.label,
			package: group.package,
			routes: candidates,
			targets: candidates,
			// The picker offers one ladder for the row. Merging it here means a
			// level `saygm` has but `cline-pass` spells differently is still
			// selectable, and routing translates it target by target.
			variants: canonicalVariants(
				group.routes.map((route) => [...(route.variants ?? [])]),
			),
		});
		if (group.source) sources.set(key, group.source);
	}

	// A stored chain wins over the automatic order, and keeps the row alive even
	// when no connector offers that family any more.
	const byRef = new Map<string, ModelRecord>();
	for (const model of models.data) {
		byRef.set(`${model.providerID}:${model.modelID}`, model);
	}
	// A stored row's window must come from the provider too: with no declared
	// models left in `opencode.json`, the record is absent while the catalogue
	// still answers for it.
	const listedByRef = new Map<string, RemoteModel>();
	for (const [providerID, listed] of remote) {
		for (const entry of listed) {
			listedByRef.set(`${providerID}:${entry.id}`, entry);
		}
	}

	const storedChains = listStoredChains(db);
	if (storedChains.length > 0) {
		const byRowKey = new Map<string, StoredChain[]>();
		for (const chain of storedChains) {
			if (chain.targets.length === 0) continue;
			const rowKey = storedRowKey(merged.alias, chain);
			const list = byRowKey.get(rowKey) ?? [];
			list.push(chain);
			byRowKey.set(rowKey, list);
		}
		for (const [rowKey, chains] of byRowKey) {
			// A row stored before a spelling was folded still names the family by
			// its old key (`claude-opus-4-8`); the row it belongs to now lives
			// under the folded one (`claude-opus-4.8`), so both chains feed one
			// family. The canonical exact key is the base; the rest append in a
			// fixed order, and a repeated provider+model keeps the base entry.
			const ordered = chains.slice().sort(compareStoredChains(rowKey));
			const base = ordered[0];
			if (!base) continue;
			const targets: FamilyRoute[] = [];
			const seenTargets = new Set<string>();
			for (const chain of ordered) {
				for (const target of chain.targets) {
					const targetKey = `${target.providerID}\u0000${target.modelID}`;
					if (seenTargets.has(targetKey)) continue;
					seenTargets.add(targetKey);
					targets.push(
						storedTargetRoute({
							byRef,
							chain,
							freeSiblings,
							listedByRef,
							target,
						}),
					);
				}
			}
			if (targets.length === 0) continue;
			const name = base.label;
			const variants = canonicalVariants(
				targets.map((target) => [...(target.variants ?? [])]),
			);
			const existing = families.find((family) => family.key === rowKey);
			if (existing) {
				existing.name = name;
				existing.package = base.package;
				existing.stored = true;
				existing.targets = targets;
				existing.variants = variants;
				continue;
			}
			families.push({
				exactRoutes: [],
				key: rowKey,
				name,
				package: base.package,
				routes: [],
				stored: true,
				targets,
				variants,
			});
			const head = byRef.get(`${targets[0].providerID}:${targets[0].modelID}`);
			if (head) sources.set(rowKey, head);
		}
	}

	applyAssumedWindows(db, families);

	const catalog = { families, sources };
	// A target the host has not listed yet is a fact about this moment, not
	// about the model. A fresh process can read an incomplete model list while
	// a provider is still loading, and caching that verdict made every row call
	// the provider "gone" for half a minute — a row with one healthy credential
	// then refused to hand over. Only a catalogue with every target present is
	// worth keeping; an absence is re-read on the next request.
	const settled = catalog.families.every((family) =>
		family.targets.every((target) => target.available !== false),
	);
	if (settled) cached = { at: Date.now(), catalog };
	else cached = undefined;
	return catalog;
}

/**
 * Whether a catalogue entry is a chat model this balancer can send to.
 *
 * A provider's `/models` lists everything it sells, including batch endpoints,
 * embeddings, speech and image generation. A row is a chat model and routing
 * rewrites a chat body, so a non-chat entry would be a row that can only fail.
 */
export function isChatCatalogueEntry(id: string) {
	if (/:(batch|embedding|embeddings)$/i.test(id)) return false;
	return !/(^|[/:_-])(embed|embedding|embeddings|whisper|tts|audio|speech|rerank|moderation|image-gen|video)([/:_-]|$)/i.test(
		id,
	);
}

export function resolveChain(db: Database, family: ModelFamily): FamilyRoute[] {
	return family.stored
		? family.targets.slice()
		: sortRoutes(family.targets, db);
}

/**
 * Sort routes by provider priority first, then by candidate class within one
 * provider.
 *
 * Provider/credential priority is authoritative for automatic rows: each
 * provider keeps its slot in the credential order, and candidate class only
 * picks which candidate that provider contributes (closest first) and orders
 * routes inside that one provider. Providers missing from the order fall back
 * to provider id.
 */
export function sortRoutes(
	routes: readonly FamilyRoute[],
	db: Database,
): FamilyRoute[] {
	const order = providerOrder(db);
	return routes.slice().sort((a, b) => {
		const left = order.get(a.providerID) ?? Number.MAX_SAFE_INTEGER;
		const right = order.get(b.providerID) ?? Number.MAX_SAFE_INTEGER;
		if (left !== right) return left - right;
		const providerDiff = a.providerID.localeCompare(b.providerID);
		if (providerDiff !== 0) return providerDiff;
		return (a.candidateClass ?? 0) - (b.candidateClass ?? 0);
	});
}

/**
 * Declares the balancer provider: one virtual model per family, named so the
 * picker reads as a single choice instead of one row per connector.
 */
/** What the declared models are built from; replaced whenever the host reloads. */
let declarations: { catalog: Catalog } | undefined;

/** The balancer's virtual models, one per family, at the window each settles on. */
function declaredModels(catalog: Catalog) {
	return catalog.families.map((family) => {
		const source = catalog.sources.get(family.key);
		const output = rowOutput(family.targets);
		return {
			// A stored row outlives its family, so it may have no source
			// record at all; the host sorts on these fields and crashes
			// without them.
			...(source ?? {
				capabilities: { input: ["text"], output: ["text"], tools: true },
				cost: [],
				enabled: true,
				status: "active" as const,
				time: { released: 0 },
				variants: [],
			}),
			// The host filters the picker on `family` and `type`. A source record
			// that carries neither is otherwise dropped on the floor, which made
			// every open-design-only row vanish from the picker while the provider
			// itself was serving. The row is a chat model by construction, and the
			// family has to be its own key: a shared label makes the host keep one
			// row per family and drop the rest.
			family: source?.family ?? family.key,
			id: family.key,
			// Every balancer model claims the same large window. The host trims
			// a conversation when it reaches what it was told the model holds,
			// so declaring the real window would hand it the timing; the
			// balancer trims on its own threshold instead. The output stays
			// real, because it caps one answer rather than the conversation.
			limit: {
				context: DECLARED_CONTEXT,
				// The host requires this key on every model it encodes, so a row
				// whose targets never reported an answer cap still has to carry
				// one. A conservative figure is better than a missing field: the
				// host refused the whole model list when it was absent.
				output: output > 0 ? output : DEFAULT_DECLARED_OUTPUT,
			},
			modelID: family.key,
			name: `Balancer · ${family.name}`,
			// Every virtual model is constructed by the local dispatch package.
			// `family.package` remains the row's display/migration value; it is no
			// longer the package a request is encoded with, because each target
			// carries its own.
			package: DISPATCH_PACKAGE,
			providerID: BALANCER_PROVIDER_ID,
			settings: {
				...(source?.settings ?? {}),
				apiKey: "balancer",
				baseURL: BALANCER_BASE_URL,
			},
			// A source record from a provider that leaves `type` unset inherits
			// that omission. The host then keeps the model out of the picker,
			// which is how half a provider's rows disappeared from the list. A
			// family only ever holds chat routes (the catalogue drops anything
			// else), so declaring it is the correct type, not a guess.
			type: "chat",
			// One ladder for the whole row: the union of every target's rungs, so
			// the picker never offers a level the row cannot send anywhere, and
			// never hides one some target supports. Routing maps the chosen level
			// onto the target it lands on.
			variants: family.variants ?? source?.variants ?? [],
		};
	});
}

export async function registerBalancerProvider({
	ctx,
	db,
}: {
	ctx: Context;
	db: Database;
}) {
	// Accounts were just imported, so a catalogue cached before that import is
	// missing every provider it added. Reading it again is what makes a provider
	// that arrived while the plugin was loading visible from the first request.
	invalidateCatalog();
	// What the providers publish about themselves, before the first read: the
	// startup catalogue is the one the picker shows, and a model added on the
	// provider's side should be in it. This is the only await on the network, it
	// is bounded, and a provider that does not answer costs nothing but its own
	// declared models.
	const connectorIDs = new Set(
		listAccounts(db).map((account) => account.providerID),
	);
	const sources = new Map<string, string>();
	for (const [providerID, meta] of await providerMetaOf(ctx)) {
		if (providerID === BALANCER_PROVIDER_ID) continue;
		if (!connectorIDs.has(providerID)) continue;
		if (!meta.baseURL) continue;
		sources.set(providerID, meta.baseURL);
	}
	// A host without `provider.list` describes the same URL on its models.
	const connectorList = await ctx.model.list();
	for (const model of connectorList.data) {
		if (model.providerID === BALANCER_PROVIDER_ID) continue;
		if (!connectorIDs.has(model.providerID)) continue;
		if (sources.has(model.providerID)) continue;
		const baseURL = model.settings?.baseURL;
		if (typeof baseURL === "string") {
			sources.set(model.providerID, stripTrailingSlash(baseURL));
		}
	}
	await refreshRemoteModels(
		db,
		[...sources].map(([providerID, baseURL]) => ({ baseURL, providerID })),
	);
	const catalog = await loadCatalog(ctx, db);
	if (catalog.families.length === 0) return;
	declarations = { catalog };

	await ctx.provider.transform((editor) => {
		const current = declarations;
		if (!current) return;
		editor.add({
			info: {
				activation: "enabled",
				id: BALANCER_PROVIDER_ID,
				name: "Balancer",
				package: DEFAULT_PACKAGE,
				settings: {
					apiKey: "balancer",
					baseURL: BALANCER_BASE_URL,
					provider: BALANCER_PROVIDER_ID,
				},
			},
			models: declaredModels(current.catalog),
		} as never);
	});
}

/**
 * Re-reads the catalog and has the host rebuild its models when the set of rows
 * actually changed. An unchanged catalogue is left alone: `provider.reload()`
 * emits `provider.updated`, and reloading on every event would keep the watcher
 * awake forever.
 *
 * Returns whether the host was asked to rebuild.
 */
export async function syncDeclarations({
	ctx,
	db,
}: {
	ctx: Context;
	db: Database;
}): Promise<boolean> {
	invalidateCatalog();
	const catalog = await loadCatalog(ctx, db);
	// What the host needs to rebuild is not only which rows exist. A row's
	// thinking ladder and its declared windows ride along with the model, so a
	// row that keeps its key but gains a level would otherwise stay stale until
	// the next reload for some other reason.
	const before = declarations?.catalog.families.map(declarationSignature);
	const after = catalog.families.map(declarationSignature);
	if (before && sameKeys(before, after)) return false;
	declarations = { catalog };
	try {
		await ctx.provider.reload();
	} finally {
		// The rebuild reads the host's list while it runs, and that list is
		// momentarily partial. A catalogue cached in that window would hold the
		// partial answer for its whole lifetime, so the next reader starts clean.
		invalidateCatalog();
	}
	return true;
}

function declarationSignature(family: ModelFamily) {
	return `${family.key}|${family.variants?.map((variant) => variant.id).join(",") ?? ""}`;
}

function sameKeys(left: readonly string[], right: readonly string[]) {
	return (
		left.length === right.length &&
		left.every((key, index) => key === right[index])
	);
}

/**
 * Re-reads the catalog and has the host rebuild its models, so an edited chain,
 * a limit or a toggled free-only provider reaches the declared windows without
 * restarting the application.
 */
export async function refreshBalancerProvider({
	ctx,
	db,
}: {
	ctx: Context;
	db: Database;
}) {
	invalidateCatalog();
	const catalog = await loadCatalog(ctx, db);
	declarations = { catalog };
	try {
		await ctx.provider.reload();
	} finally {
		invalidateCatalog();
	}
}
