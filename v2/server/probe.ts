import type { Database } from "bun:sqlite";
import type { Context } from "@opencode/plugin/promise/plugin";
import {
	clearAccountPark,
	getAccount,
	orderedAccounts,
} from "../core/accounts";
import { now } from "../core/time";
import type { Account } from "../core/types";
import { applyAuthToHeaders } from "./apply-auth";
import { loadCatalog, type ModelFamily } from "./connectors";
import { recordLog } from "./log";
import { markRateLimited } from "./request-state";
import { type ChosenRoute, routeForAccount } from "./routing";

/**
 * How long one probe may take before it is abandoned. A check must never hold
 * a routed request open behind a provider that has stopped answering.
 */
export const PROBE_TIMEOUT_MS = 10_000;
/** The smallest request that can still return a real completion. */
export const PROBE_PROMPT = "ping";
export const PROBE_MAX_TOKENS = 1;

/** The wire format a probe speaks, selected from the connector's package. */
export type ProbeFormat = "anthropic" | "openai";

export type ProbeOutcome =
	| {
			alias: string;
			/** The rows this credential can serve and that should start over. */
			familyKeys: string[];
			ok: true;
			providerID: string;
	  }
	| {
			alias: string;
			ok: false;
			providerID: string;
			reason: string;
	  };

export type ScanResult = {
	/** Limited credential rows a valid completion cleared. */
	cleared: Array<{ alias: string; providerID: string }>;
	/** Row keys whose routing memory should be dropped in favour of the head. */
	families: string[];
	outcomes: ProbeOutcome[];
	/** Limited credentials actually sent a request. */
	probed: number;
	/** Limited credentials with no probe route available. */
	skipped: number;
};

export type ScanInput = {
	ctx: Context;
	db: Database;
	/** Injected in tests so a scan never reaches the network. */
	fetch?: typeof fetch;
	timeoutMs?: number;
};

/** Whether a connector speaks Anthropic's `/messages` or OpenAI's shape. */
export function probeFormat(packageName: string | undefined): ProbeFormat {
	return /anthropic/i.test(packageName ?? "") ? "anthropic" : "openai";
}

/**
 * Build the one tiny completion request a probe sends to a credential's own
 * provider, model and endpoint.
 *
 * The URL and body follow the connector's wire format, and the credential is
 * applied through the same `applyAuthToHeaders` the request hook uses, so a
 * probe authenticates exactly as a routed request would.
 */
export function buildProbeRequest(
	route: ChosenRoute,
	options: { signal?: AbortSignal } = {},
): Request {
	const format = probeFormat(route.package);
	const base = route.baseURL.replace(/\/+$/, "");
	const headers = new Headers({
		accept: "application/json",
		"content-type": "application/json",
	});
	const messages = [{ content: PROBE_PROMPT, role: "user" }];
	let body: Record<string, unknown>;
	let url: string;
	if (format === "anthropic") {
		url = `${base}/messages`;
		headers.set("anthropic-version", "2023-06-01");
		// `applyAuthToHeaders` rewrites an existing `x-api-key` header for a
		// saved API key; seeding it keeps the key where this wire format reads
		// it rather than on a bearer header it ignores.
		if (route.account.auth.type === "api") {
			headers.set("x-api-key", "pending");
		}
		body = {
			max_tokens: PROBE_MAX_TOKENS,
			messages,
			model: route.modelID,
		};
	} else {
		url = `${base}/chat/completions`;
		body = {
			max_tokens: PROBE_MAX_TOKENS,
			messages,
			model: route.modelID,
			stream: false,
		};
	}
	applyAuthToHeaders(headers, route.account.auth);
	return new Request(url, {
		body: JSON.stringify(body),
		headers,
		method: "POST",
		...(options.signal ? { signal: options.signal } : {}),
	});
}

/** Whether a 2xx body is actually a completion for the wire format. */
export function isCompletionResponse(
	format: ProbeFormat,
	text: string,
): boolean {
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		return false;
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		return false;
	}
	const body = parsed as Record<string, unknown>;
	if (body.error || body.ok === false) return false;
	// Reject a completion field that is present but malformed; otherwise a
	// provider-specific success body with none of these names is still a 2xx
	// JSON answer from its completion endpoint.
	if ("choices" in body) {
		return Array.isArray(body.choices);
	}
	if ("content" in body) {
		return Array.isArray(body.content) || typeof body.content === "string";
	}
	if ("output" in body) {
		return (
			Array.isArray(body.output) ||
			typeof body.output === "string" ||
			typeof body.output_text === "string"
		);
	}
	if (typeof body.type === "string") {
		if (body.type.toLowerCase() === "error") return false;
		if (format === "anthropic") return body.type === "message";
	}
	return true;
}

function described(error: unknown): string {
	const text =
		error instanceof Error ? error.message || error.name : String(error);
	return text.slice(0, 160) || "probe failed";
}

function routeForCredit(
	db: Database,
	families: readonly ModelFamily[],
	account: Account,
): ChosenRoute | undefined {
	for (const family of families) {
		const route = routeForAccount(db, family, account);
		if (route) return route;
	}
	return undefined;
}

async function probeAccount(input: {
	account: Account;
	db: Database;
	doFetch: typeof fetch;
	families: readonly ModelFamily[];
	timeoutMs: number;
}): Promise<ProbeOutcome> {
	const { account, db, doFetch, families, timeoutMs } = input;
	const { alias, providerID } = account;
	let route: ChosenRoute | undefined;
	try {
		route = routeForCredit(db, families, account);
	} catch (error) {
		return { alias, ok: false, providerID, reason: described(error) };
	}
	if (!route) {
		return {
			alias,
			ok: false,
			providerID,
			reason: "no model route for this provider",
		};
	}

	let response: Response;
	try {
		response = await doFetch(
			buildProbeRequest(route, { signal: AbortSignal.timeout(timeoutMs) }),
		);
	} catch (error) {
		return { alias, ok: false, providerID, reason: described(error) };
	}
	let text: string;
	try {
		text = await response.text();
	} catch (error) {
		return { alias, ok: false, providerID, reason: described(error) };
	}
	if (!response.ok) {
		const status = `HTTP ${response.status}${
			response.statusText ? ` ${response.statusText}` : ""
		}`;
		return { alias, ok: false, providerID, reason: status };
	}
	if (!isCompletionResponse(probeFormat(route.package), text)) {
		return {
			alias,
			ok: false,
			providerID,
			reason: "response was not a completion",
		};
	}

	try {
		// The probe is the credential being tried again, so the proper park
		// helper clears the limited mark, reason and refill instant without
		// pretending the credential served a real request.
		clearAccountPark(db, providerID, alias);
	} catch (error) {
		return { alias, ok: false, providerID, reason: described(error) };
	}
	let familyKeys: string[] = [];
	try {
		familyKeys = families
			.filter((family) => routeForAccount(db, family, account) !== undefined)
			.map((family) => family.key);
	} catch {
		// The park is already cleared; failing to enumerate rows must not undo
		// that or abort the rest of the scan.
	}
	recordLog(
		"route",
		`${providerID}/${alias} answered a check; limited cleared`,
	);
	return { alias, familyKeys, ok: true, providerID };
}

/**
 * Probe every credential row marked limited, one minimal completion request
 * each, and clear the park on a valid answer.
 *
 * This is the scanner only: the trigger decides when it runs, so a background
 * timer and a lazy request hook can share the same tested body. Failures are
 * kept per credential and never thrown: a provider that refuses, hangs or
 * answers nonsense leaves its row parked, and the remaining rows still answer.
 * Healthy credentials are never touched.
 */
export async function scanLimitedCredentials(
	input: ScanInput,
): Promise<ScanResult> {
	const { ctx, db } = input;
	let limited: Account[];
	try {
		limited = orderedAccounts(db).filter(
			(account) => account.rateLimitedUntil != null,
		);
	} catch (error) {
		recordLog(
			"error",
			`could not read limited credentials to check: ${described(error)}`,
		);
		return {
			cleared: [],
			families: [],
			outcomes: [],
			probed: 0,
			skipped: 0,
		};
	}
	if (limited.length === 0) {
		return {
			cleared: [],
			families: [],
			outcomes: [],
			probed: 0,
			skipped: 0,
		};
	}

	let families: readonly ModelFamily[];
	try {
		families = (await loadCatalog(ctx, db)).families;
	} catch (error) {
		recordLog(
			"error",
			`could not read the catalogue to check limited credentials: ${described(error)}`,
		);
		return {
			cleared: [],
			families: [],
			outcomes: [],
			probed: 0,
			skipped: 0,
		};
	}

	const doFetch = input.fetch ?? globalThis.fetch;
	const timeoutMs = input.timeoutMs ?? PROBE_TIMEOUT_MS;
	const outcomes = await Promise.all(
		limited.map((account) =>
			probeAccount({ account, db, doFetch, families, timeoutMs }),
		),
	);
	// A failed probe must leave the credential parked. The old park can be past
	// its clock by the time the interval fires — the credential was skipped
	// because it stayed marked limited — and a due check now restarts routing
	// from the head, so an expired park would let the just-refused credential
	// serve again immediately. Keep any park still in force, and renew one that
	// has aged out with the refusal as its reason.
	for (const outcome of outcomes) {
		if (outcome.ok) continue;
		if (outcome.reason === "no model route for this provider") continue;
		const account = getAccount(db, outcome.providerID, outcome.alias);
		if (!account || account.rateLimitedUntil == null) continue;
		if (account.rateLimitedUntil > now()) continue;
		markRateLimited(
			db,
			outcome.providerID,
			outcome.alias,
			Math.max(timeoutMs, 60_000),
			outcome.reason,
		);
	}
	const cleared = outcomes
		.filter(
			(outcome): outcome is Extract<ProbeOutcome, { ok: true }> => outcome.ok,
		)
		.map((outcome) => ({
			alias: outcome.alias,
			providerID: outcome.providerID,
		}));
	const familySet = new Set<string>();
	for (const outcome of outcomes) {
		if (!outcome.ok) continue;
		for (const key of outcome.familyKeys) familySet.add(key);
	}
	const skipped = outcomes.filter(
		(outcome) =>
			!outcome.ok && outcome.reason === "no model route for this provider",
	).length;
	return {
		cleared,
		families: [...familySet],
		outcomes,
		probed: outcomes.length - skipped,
		skipped,
	};
}
