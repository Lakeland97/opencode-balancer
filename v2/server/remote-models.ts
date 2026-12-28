import type { Database } from "bun:sqlite";
import { listAccounts } from "../core/accounts";
import { now } from "../core/time";
import { recordLog } from "./log";

/**
 * What a provider says it can serve, asked of the provider itself.
 *
 * The host's model list is assembled from configuration — whatever was written
 * into `opencode.json` when the provider was connected — so a provider that adds
 * a model, changes a window, or renames its catalogue is invisible until
 * somebody edits that file by hand. Every OpenAI-compatible endpoint this
 * balancer speaks publishes `GET {base}/models`, so reading it is the only
 * honest source: no list to maintain and nothing to guess.
 *
 * Discovery never blocks routing. A read that has no answer yet returns what was
 * cached (or nothing) and starts the fetch in the background; when it lands, the
 * caller is told it changed so the host can rebuild. A provider that does not
 * answer, answers with something other than a catalogue, or refuses the key is
 * left out of this pass; the declared models still stand and the next refresh
 * tries again.
 */

export type RemoteModel = {
	/** The provider's own id for the model. */
	id: string;
	/** The provider's display name when it sent one. */
	name?: string;
	/** The window the provider reports, when it reports one. */
	context?: number;
	/** The answer cap the provider reports, when it reports one. */
	output?: number;
	/** The endpoints this model answers on, when the provider publishes them. */
	endpoints?: readonly string[];
	/** The provider's own creation instant, for ordering a catalogue by age. */
	created?: number;
};

type Cached = {
	at: number;
	models: readonly RemoteModel[];
	failed?: string;
	/** Consecutive failed reads for this provider/baseURL key. */
	failures: number;
	/** When the next attempt is allowed; 0 when the answer was a success. */
	nextRetry: number;
	/** The reason the last failure line was written for, to log transitions only. */
	loggedFailure?: { failures: number; reason: string };
};

/** Long enough that a chatty session is not one request per call, short enough to notice a new model. */
const TTL_MS = 10 * 60_000;
/** A provider that hangs must not hold a catalogue read open. */
const TIMEOUT_MS = 8_000;
/**
 * The retry ladder for a failed catalogue read, in minutes: one, two, five,
 * ten, thirty, then the one hour cap. A provider whose `/models` refuses the
 * key (403/404/401) or hangs is re-asked on this ladder rather than on every
 * catalogue rebuild, so the provider is not pinged every minute for a list it
 * will never publish; the declared models serve it meanwhile.
 */
const BACKOFF_MINUTES = [1, 2, 5, 10, 30, 60] as const;
/** How many provider/baseURL keys keep failure state, so the map stays bounded. */
const MAX_KEYS = 512;

/**
 * The wait after `failures` consecutive failed reads: 1, 2, 5, 10, 30 minutes,
 * then 60 minutes for every later failure. Exported so the ladder is pinned by
 * tests rather than buried in the cache.
 */
export function failureBackoffMs(failures: number): number {
	const step = Number.isFinite(failures)
		? Math.max(1, Math.floor(failures))
		: 1;
	const minutes =
		BACKOFF_MINUTES[Math.min(step, BACKOFF_MINUTES.length) - 1] ??
		BACKOFF_MINUTES[BACKOFF_MINUTES.length - 1] ??
		60;
	return minutes * 60_000;
}
/**
 * Sent with every catalogue read.
 *
 * A bare runtime user agent is a signature some gateways block outright (a
 * Python probe answered Cloudflare 1010 while the same request with this header
 * answered 200), so the request names itself instead of borrowing whichever
 * client Bun shipped with.
 */
const USER_AGENT =
	"opencode-balancer/0.6 (+https://github.com/Lakeland97/opencode-balancer)";

const cache = new Map<string, Cached>();
const inFlight = new Map<string, Promise<string>>();
/** Bumped by invalidate; a read started before it must not settle into cache. */
let generation = 0;

export function invalidateRemoteModels() {
	cache.clear();
	inFlight.clear();
	generation += 1;
}

/**
 * Forget every in-memory failure record. Only for tests: production state is
 * dropped with the module on reload.
 */
export function resetRemoteModelsState() {
	cache.clear();
	inFlight.clear();
	generation += 1;
}

function numeric(value: unknown) {
	return typeof value === "number" && Number.isFinite(value) && value > 0
		? Math.round(value)
		: undefined;
}

/**
 * The window a catalogue entry describes, in whichever spelling that provider
 * used. The OpenAI shape has no window at all, so a provider that reports one
 * does it in one of a handful of fields; none of them is required.
 */
function windowOf(entry: Record<string, unknown>) {
	const limit = entry.limit as Record<string, unknown> | undefined;
	const metadata = entry.metadata as Record<string, unknown> | undefined;
	const top =
		entry.context_window ??
		entry.context_length ??
		entry.max_context_tokens ??
		metadata?.context_limit ??
		metadata?.context_length;
	return numeric(limit?.context) ?? numeric(top);
}

/**
 * The routes a provider says serve this model, when it says so.
 *
 * CommandCode answers Claude models only on `/messages` and open models on
 * `/chat/completions`. Naming the wire format per model is what keeps a row
 * from being sent to an endpoint that answers 400 for it.
 */
function endpointsOf(entry: Record<string, unknown>) {
	const raw = entry.supported_endpoints ?? entry.endpoints;
	if (!Array.isArray(raw)) return undefined;
	const endpoints = raw.filter(
		(value): value is string => typeof value === "string",
	);
	return endpoints.length > 0 ? endpoints : undefined;
}

function outputOf(entry: Record<string, unknown>) {
	const limit = entry.limit as Record<string, unknown> | undefined;
	const metadata = entry.metadata as Record<string, unknown> | undefined;
	const top =
		entry.max_output_tokens ??
		entry.max_completion_tokens ??
		metadata?.output_budget ??
		metadata?.max_output_tokens;
	return numeric(limit?.output) ?? numeric(top);
}

/**
 * One catalogue answer, in either shape worth accepting: `{data: [...]}` (OpenAI
 * and Anthropic) or a bare array. Anything else is not a catalogue.
 */
export function parseCatalogue(body: unknown): RemoteModel[] | undefined {
	const list = Array.isArray(body)
		? body
		: body &&
				typeof body === "object" &&
				Array.isArray((body as { data?: unknown }).data)
			? (body as { data: unknown[] }).data
			: undefined;
	if (!list) return undefined;

	const models: RemoteModel[] = [];
	for (const raw of list) {
		if (!raw || typeof raw !== "object") continue;
		const entry = raw as Record<string, unknown>;
		const id = entry.id ?? entry.modelID;
		if (typeof id !== "string" || id.trim() === "") continue;
		models.push({
			context: windowOf(entry),
			created: numeric(entry.created),
			endpoints: endpointsOf(entry),
			id,
			name: typeof entry.name === "string" ? entry.name : undefined,
			output: outputOf(entry),
		});
	}
	return models;
}

/** The credential that may read this provider's catalogue. */
function authFor(db: Database, providerID: string) {
	// A disabled credential is switched off for routing, not deleted: the store
	// still holds the key. Reading the catalogue with it is what keeps a
	// provider the user has turned off for now from being described by the
	// hardcoded list in `opencode.json` until it is switched back on. Prefer an
	// enabled one so a provider with several keys reads the same account that
	// serves it.
	const accounts = listAccounts(db, providerID);
	const account = accounts.find((entry) => !entry.disabled) ?? accounts[0];
	if (!account) return undefined;
	const auth = account.auth;
	const key =
		auth.type === "api"
			? auth.key
			: auth.type === "wellknown"
				? auth.token
				: auth.access;
	return { auth, key };
}

async function fetchCatalogue(
	db: Database,
	providerID: string,
	baseURL: string,
): Promise<Cached> {
	const credential = authFor(db, providerID);
	if (!credential)
		return {
			at: now(),
			failed: "no credential",
			failures: 0,
			models: [],
			nextRetry: 0,
		};

	const url = `${baseURL.replace(/\/+$/, "")}/models`;
	let response: Response;
	try {
		response = await fetch(url, {
			headers: {
				accept: "application/json",
				authorization: `Bearer ${credential.key}`,
				"user-agent": USER_AGENT,
				"x-api-key": credential.key,
			},
			signal: AbortSignal.timeout(TIMEOUT_MS),
		});
	} catch (error) {
		return {
			at: now(),
			failed: error instanceof Error ? error.message : String(error),
			failures: 0,
			models: [],
			nextRetry: 0,
		};
	}
	if (!response.ok) {
		return {
			at: now(),
			failed: `HTTP ${response.status}`,
			failures: 0,
			models: [],
			nextRetry: 0,
		};
	}
	let body: unknown;
	try {
		body = await response.json();
	} catch {
		return {
			at: now(),
			failed: "unreadable body",
			failures: 0,
			models: [],
			nextRetry: 0,
		};
	}
	const models = parseCatalogue(body);
	return models
		? { at: now(), failures: 0, models, nextRetry: 0 }
		: {
				at: now(),
				failed: "not a model list",
				failures: 0,
				models: [],
				nextRetry: 0,
			};
}

function cacheKey(providerID: string, baseURL: string) {
	return `${providerID}\u0000${baseURL}`;
}

/** Move a key to the end of the map, dropping the oldest entry when full. */
function remember(key: string, value: Cached) {
	cache.delete(key);
	cache.set(key, value);
	while (cache.size > MAX_KEYS) {
		const oldest = cache.keys().next().value;
		if (oldest === undefined) break;
		cache.delete(oldest);
	}
}

/**
 * Whether a failure line is a policy transition: the reason changed, or the
 * failure count crossed a power-of-two step (2, 4, 8, ...). Rebuilding the
 * catalogue over and over within one backoff window never writes twice.
 */
function logPolicyStep(previous: Cached | undefined, next: Cached): boolean {
	if (!next.failed) return false;
	if (!previous?.failed) return true;
	if (previous.failed !== next.failed) return true;
	const before = previous.loggedFailure?.failures ?? 0;
	const crossed = (next.failures & (next.failures - 1)) === 0;
	return crossed && next.failures !== before;
}

/**
 * Fold one finished read into the key's state: failures extend the backoff
 * ladder and write a log line only on a transition; a success clears the
 * failures and is trusted for the full success TTL.
 */
function settle(key: string, providerID: string, result: Cached): Cached {
	const previous = cache.get(key);
	const at = result.at;
	let next: Cached;
	if (result.failed) {
		const failures = (previous?.failures ?? 0) + 1;
		next = {
			at,
			failed: result.failed,
			failures,
			models: [],
			nextRetry: at + failureBackoffMs(failures),
		};
		if (logPolicyStep(previous, next)) {
			// A provider that has stopped publishing a catalogue is worth a line;
			// the declared models still serve it. Only a transition is written,
			// so a provider that keeps refusing is not logged on every rebuild.
			recordLog(
				"route",
				`${providerID} did not publish a model list (${result.failed}); using the declared models`,
			);
			next.loggedFailure = { failures, reason: result.failed };
		} else {
			next.loggedFailure = previous?.loggedFailure;
		}
	} else {
		next = { at, failures: 0, models: result.models, nextRetry: 0 };
	}
	remember(key, next);
	return next;
}

/**
 * The read a key already has running, or a new one started now. A key whose
 * in-flight read is already running shares it rather than starting a second
 * concurrent fetch. `before` is the id signature the caller wants compared
 * with the settled answer (a forced refresh), or undefined to skip reporting.
 */
function readRemoteModels(
	db: Database,
	providerID: string,
	baseURL: string,
	before: string | undefined,
): Promise<boolean> {
	const key = cacheKey(providerID, baseURL);
	const running = inFlight.get(key);
	if (running)
		return running.then((after) => before !== undefined && before !== after);
	const startedAt = generation;
	const started = fetchCatalogue(db, providerID, baseURL)
		.then((result) => {
			if (startedAt !== generation) return "";
			const next = settle(key, providerID, result);
			return next.models.map((model) => model.id).join("\n");
		})
		.catch(
			() =>
				cache
					.get(key)
					?.models.map((model) => model.id)
					.join("\n") ?? "",
		)
		.finally(() => {
			inFlight.delete(key);
		});
	inFlight.set(key, started);
	return started.then((after) => before !== undefined && before !== after);
}

/**
 * The catalogue this provider publishes, from cache. A miss starts the read and
 * returns empty for now: a catalogue request must never be able to hold a routed
 * call or a panel render open. A failure is remembered on its backoff ladder, so
 * a catalogue invalidation or expiry inside the window does not re-ask a
 * provider that refused the list.
 */
export function cachedRemoteModels(
	db: Database,
	providerID: string,
	baseURL: string,
): readonly RemoteModel[] {
	const key = cacheKey(providerID, baseURL);
	const cached = cache.get(key);
	const at = now();
	if (cached) {
		if (cached.failed) {
			if (at < cached.nextRetry) return cached.models;
		} else if (at - cached.at < TTL_MS) {
			return cached.models;
		}
	}
	void readRemoteModels(db, providerID, baseURL, undefined);
	return cached?.models ?? [];
}

/**
 * Read every connector's catalogue now and report whether the answer changed.
 *
 * Used when the plugin wants the picker to be complete before it is opened, and
 * by the provider watcher so a model added on the provider's side shows up
 * without editing `opencode.json`. A key whose read is already running shares
 * that read; a key inside its failure backoff is left alone until the backoff
 * expires, and a key with a fresh successful answer is not re-fetched.
 */
export async function refreshRemoteModels(
	db: Database,
	sources: ReadonlyArray<{ baseURL: string; providerID: string }>,
): Promise<boolean> {
	const results = await Promise.all(
		sources.map(async (source) => {
			const key = cacheKey(source.providerID, source.baseURL);
			const before = cache
				.get(key)
				?.models.map((model) => model.id)
				.join("\n");
			if (!inFlight.has(key)) {
				const cached = cache.get(key);
				const at = now();
				if (cached) {
					if (cached.failed) {
						if (at < cached.nextRetry) return false;
					} else if (at - cached.at < TTL_MS) {
						return false;
					}
				}
			}
			return readRemoteModels(
				db,
				source.providerID,
				source.baseURL,
				before ?? "",
			);
		}),
	);
	return results.some(Boolean);
}
