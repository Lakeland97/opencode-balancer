import type { Database } from "bun:sqlite";
import type { LanguageModel, LLMRequest } from "@opencode/ai/effect";
import type { Context } from "@opencode/plugin/promise/plugin";
import { markAccountUsed } from "../core/accounts";
import { readContextMode } from "../core/context";
import type { AuthInfo } from "../core/types";
import { loadCatalog } from "./connectors";
import {
	DISPATCH_GLOBAL,
	DISPATCH_PACKAGE,
	DISPATCH_RUNTIMES_GLOBAL,
	type DispatchRuntime,
	type DispatchTarget,
	targetTools,
} from "./dispatch-spec";
import { recordLog } from "./log";
import { markRateLimited } from "./request-state";
import {
	noteAnswered,
	noteIdle,
	noteServed,
	sessionTokens,
} from "./route-memory";
import { type ChosenRoute, chooseFailoverRoute } from "./routing";

/** A target package the plugin tree cannot import. */
export class UnsupportedTargetPackage extends Error {
	constructor(packageName: string, cause?: unknown) {
		super(
			`${packageName} is not resolvable from the plugin tree, so the Balancer cannot route to it (host-only packages are out of scope).`,
			{ cause },
		);
		this.name = "UnsupportedTargetPackage";
	}
}

const TOKEN_TTL_MS = 60 * 60_000;
const TOKEN_SWEEP_AT = 256;
/** Matches hooks.ts's per-request failover attempt cap. */
const ATTEMPT_CAP = 12;

type TokenEntry = {
	agent?: string;
	applied?: string;
	createdAt: number;
	familyKey: string;
	/** The host call kind, e.g. `primary`, `title`, `generate`. */
	kind?: string;
	route: ChosenRoute;
	sessionID?: string;
	/** Auxiliary title/generate calls must not alter the conversation's notes. */
	side: boolean;
	settled: boolean;
	used: boolean;
	variant?: string;
};

/**
 * Tokens live on the process, not in one plugin activation's module scope.
 *
 * The host can load a fresh copy of this module while a request is in flight
 * and disposes old activations; a token minted by the hook must still be
 * resolvable by the provider whichever activation answers it.
 */
const DISPATCH_TOKENS_GLOBAL = Symbol.for("opencode-balancer.dispatch.tokens");

function tokenStore(): Map<string, TokenEntry> {
	const slot = globalThis as Record<symbol, unknown>;
	let tokens = slot[DISPATCH_TOKENS_GLOBAL] as
		| Map<string, TokenEntry>
		| undefined;
	if (!tokens) {
		tokens = new Map<string, TokenEntry>();
		slot[DISPATCH_TOKENS_GLOBAL] = tokens;
	}
	return tokens;
}

function activeRuntimes(): Set<DispatchRuntime> {
	const slot = globalThis as Record<symbol, unknown>;
	let runtimes = slot[DISPATCH_RUNTIMES_GLOBAL] as
		| Set<DispatchRuntime>
		| undefined;
	if (!runtimes) {
		runtimes = new Set<DispatchRuntime>();
		slot[DISPATCH_RUNTIMES_GLOBAL] = runtimes;
	}
	return runtimes;
}

/** A model factory from a provider package, cached per specifier. */
type ProviderModule = { model?: unknown };
const packages = new Map<string, Promise<ProviderModule>>();

function sweepTokens(tokens: Map<string, TokenEntry>) {
	const cutoff = Date.now() - TOKEN_TTL_MS;
	for (const [token, entry] of tokens) {
		if (entry.createdAt <= cutoff) tokens.delete(token);
	}
}

/** Resolve a token, expiring it on lookup so the TTL holds below the sweep threshold. */
function liveToken(token: string): TokenEntry | undefined {
	const tokens = tokenStore();
	const entry = tokens.get(token);
	if (!entry) return undefined;
	if (Date.now() - entry.createdAt >= TOKEN_TTL_MS) {
		tokens.delete(token);
		return undefined;
	}
	return entry;
}

function routeMinContext(db: Database, sessionID?: string): number | undefined {
	if (!sessionID || readContextMode(db) !== "compact") return undefined;
	return sessionTokens(db, sessionID);
}

/**
 * Mints the per-request token `model.request` hands to the dispatch provider.
 *
 * The token names one already-chosen route, so route selection, sticky order,
 * free-only gating, and the pick stay in the hook that owns them.
 */
export function createDispatchToken(input: {
	agent?: string;
	applied?: string;
	familyKey: string;
	kind?: string;
	route: ChosenRoute;
	sessionID?: string;
	side?: boolean;
	variant?: string;
}): string {
	const tokens = tokenStore();
	if (tokens.size >= TOKEN_SWEEP_AT) sweepTokens(tokens);
	const token = crypto.randomUUID();
	tokens.set(token, {
		agent: input.agent,
		applied: input.applied,
		createdAt: Date.now(),
		familyKey: input.familyKey,
		kind: input.kind,
		route: input.route,
		sessionID: input.sessionID,
		settled: false,
		side: input.side === true,
		used: false,
		variant: input.variant,
	});
	return token;
}

async function loadPackage(specifier: string): Promise<ProviderModule> {
	const cached = packages.get(specifier);
	if (cached) return cached;
	const pending = (async () => {
		try {
			return (await import(specifier)) as ProviderModule;
		} catch (error) {
			packages.delete(specifier);
			throw new UnsupportedTargetPackage(specifier, error);
		}
	})();
	packages.set(specifier, pending);
	return pending;
}

function authSettings(auth: AuthInfo): {
	apiKey: string;
	headers: Record<string, string>;
} {
	if (auth.type === "oauth") {
		return {
			apiKey: auth.access,
			headers: { Authorization: `Bearer ${auth.access}` },
		};
	}
	if (auth.type === "wellknown") {
		return { apiKey: auth.token, headers: { [auth.key]: auth.token } };
	}
	return { apiKey: auth.key, headers: {} };
}

function mergeTargetSettings(
	providerSettings: Record<string, unknown> | undefined,
	modelSettings: Record<string, unknown> | undefined,
	route: ChosenRoute,
): Record<string, unknown> {
	const settings: Record<string, unknown> = {
		...(providerSettings ?? {}),
		...(modelSettings ?? {}),
		baseURL: route.baseURL,
	};
	// Both levels are deployments of the same package; their extra body fields
	// merge rather than one silently replacing the other.
	const providerBody = providerSettings?.body;
	const modelBody = modelSettings?.body;
	if (
		typeof providerBody === "object" &&
		providerBody !== null &&
		typeof modelBody === "object" &&
		modelBody !== null
	) {
		settings.body = { ...providerBody, ...modelBody };
	}
	const auth = authSettings(route.account.auth);
	settings.apiKey = auth.apiKey;
	// Provider and model settings are both deployments of the same package, so
	// their headers merge instead of one replacing the other.
	const headers = {
		...((providerSettings?.headers as Record<string, string> | undefined) ??
			{}),
		...((modelSettings?.headers as Record<string, string> | undefined) ?? {}),
		...auth.headers,
	};
	if (Object.keys(headers).length > 0) settings.headers = headers;
	return settings;
}

async function targetFrom(
	ctx: Context,
	familyKey: string,
	route: ChosenRoute,
	request: LLMRequest,
): Promise<DispatchTarget> {
	// An already-loaded provider module may still encode the host's freeform
	// tools as Chat `type:"custom"` tools. Normalize the request in place here
	// as well as in `targetRequestFor`, so a reloaded plugin repairs the live
	// dispatch path without requiring a host restart.
	const tools = targetTools((request as { tools?: unknown }).tools);
	if (tools !== undefined && tools !== (request as { tools?: unknown }).tools) {
		(request as { tools?: unknown }).tools = tools;
	}
	const packageName = route.package;
	if (!packageName) {
		throw new UnsupportedTargetPackage(`${route.providerID} (no package)`);
	}
	const module = await loadPackage(packageName);
	if (typeof module.model !== "function") {
		throw new UnsupportedTargetPackage(packageName);
	}
	let providers: unknown[] = [];
	try {
		const list = await ctx.provider.list();
		providers = list?.data ?? [];
	} catch {
		// An older host without a provider list still has model records.
	}
	let models: unknown[] = [];
	try {
		const list = await ctx.model.list();
		models = list?.data ?? [];
	} catch {
		// A stored target outlives the live catalogue; its own package and
		// baseURL are enough to build it.
	}
	const provider = providers.find(
		(entry) =>
			typeof entry === "object" &&
			entry !== null &&
			(entry as { id?: unknown }).id === route.providerID,
	) as { settings?: Record<string, unknown> } | undefined;
	const record = models.find(
		(entry) =>
			typeof entry === "object" &&
			entry !== null &&
			(entry as { modelID?: unknown }).modelID === route.modelID &&
			(entry as { providerID?: unknown }).providerID === route.providerID,
	) as { settings?: Record<string, unknown> } | undefined;
	const settings = mergeTargetSettings(
		provider?.settings,
		record?.settings,
		route,
	);
	const model = (
		module.model as (id: string, values: Record<string, unknown>) => unknown
	)(route.modelID, settings) as LanguageModel;
	const routeShape = model as unknown as {
		route?: { body?: { from?: unknown } };
	};
	if (!routeShape.route || typeof routeShape.route.body?.from !== "function") {
		throw new UnsupportedTargetPackage(packageName);
	}
	return {
		familyKey,
		model,
		packageName,
		request,
		route,
	};
}

function retryDelayOf(error: unknown): number | undefined {
	const reason = (error as { reason?: { retryAfterMs?: unknown } } | undefined)
		?.reason;
	const value = reason?.retryAfterMs;
	return typeof value === "number" && value > 0 ? value : undefined;
}

function describe(error: unknown): string {
	if (error instanceof Error) return error.message;
	const reason = (error as { reason?: { message?: unknown } } | undefined)
		?.reason;
	if (typeof reason?.message === "string") return reason.message;
	return String(error);
}

/**
 * Installs the plugin-side dispatch runtime the host-loaded provider reads.
 *
 * Every target package is imported from the plugin tree: the 2.7.0 host loader
 * is internal to `ModelResolver` and `ctx.provider` exposes no loader, so a
 * host-only package fails closed rather than silently falling back to a table.
 */
export async function registerDispatch(input: {
	ctx: Context;
	db: Database;
}): Promise<{ dispose: () => Promise<void>; packageSpec: string }> {
	const { ctx, db } = input;
	const runtime: DispatchRuntime = {
		failed: ({ error, target, token }) => {
			const route = target.route;
			markRateLimited(
				db,
				route.providerID,
				route.account.alias,
				retryDelayOf(error) ?? 60_000,
				describe(error),
			);
			const entry = liveToken(token);
			// A stream that failed before answering must not leave the row
			// claiming to be working; the next target (or an idle row) takes over.
			// Auxiliary title/generate calls still park their failed credential,
			// but never touch the conversation's working marker.
			if (entry && !entry.side) {
				noteIdle(db, target.familyKey, Date.now(), entry.sessionID);
			}
			recordLog(
				"failover",
				`${route.providerID}/${route.account.alias} failed on ${route.modelID}: ${describe(error).slice(0, 120)}`,
			);
		},
		next: async ({ token, tried, request }) => {
			const entry = liveToken(token);
			if (!entry || entry.settled) return undefined;
			if (tried.size >= ATTEMPT_CAP) return undefined;
			const catalog = await loadCatalog(ctx, db);
			const family = catalog.families.find(
				(candidate) => candidate.key === entry.familyKey,
			);
			if (!family) return undefined;
			const route = chooseFailoverRoute(
				db,
				family,
				tried,
				routeMinContext(db, entry.sessionID),
				{ wrap: false },
			);
			if (!route) return undefined;
			return targetFrom(ctx, entry.familyKey, route, request);
		},
		prepare: async ({ token, request }) => {
			const entry = liveToken(token);
			if (!entry) {
				throw new Error("This Balancer dispatch token is unknown or expired.");
			}
			if (entry.used) {
				throw new Error("This Balancer dispatch token was already used.");
			}
			entry.used = true;
			return targetFrom(ctx, entry.familyKey, entry.route, request);
		},
		served: ({ target, token }) => {
			const route = target.route;
			const entry = liveToken(token);
			if (entry) entry.settled = true;
			for (const [, other] of tokenStore()) {
				if (other.route !== route) continue;
				other.settled = true;
			}
			if (!entry) return;
			// A title/generate call that finishes must not mark the owner
			// session's serving row answered, idle, or used.
			if (entry.side) return;
			const sessionID = entry.sessionID;
			noteServed(db, target.familyKey, {
				agent: entry.agent,
				alias: route.account.alias,
				applied: entry.applied,
				modelID: route.modelID,
				providerID: route.providerID,
				...(sessionID ? { sessionID } : {}),
				variant: entry.variant,
			});
			noteAnswered(db, target.familyKey, Date.now(), sessionID);
			markAccountUsed(db, route.providerID, route.account.alias);
		},
	};
	const slot = globalThis as Record<symbol, unknown>;
	const runtimes = activeRuntimes();
	runtimes.add(runtime);
	slot[DISPATCH_GLOBAL] = runtime;
	return {
		dispose: async () => {
			runtimes.delete(runtime);
			if (slot[DISPATCH_GLOBAL] === runtime) {
				const fallback = Array.from(runtimes).at(-1);
				if (fallback) slot[DISPATCH_GLOBAL] = fallback;
				else delete slot[DISPATCH_GLOBAL];
			}
			// Tokens must survive a reload: an in-flight request can still be
			// prepared by another activation. They expire by TTL instead.
			packages.clear();
		},
		packageSpec: DISPATCH_PACKAGE,
	};
}
