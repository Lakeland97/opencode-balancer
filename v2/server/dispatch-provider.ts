import {
	type AIError,
	AIError as AIErrorClass,
	LLMEvent,
	type LLMRequest,
	UnknownProviderError,
} from "@opencode/ai/effect";
import { Effect, Exit, Schema, type Scope, Stream } from "effect";
import {
	DISPATCH_GLOBAL,
	DISPATCH_HEADER,
	DISPATCH_PROVIDER_ID,
	type DispatchRuntime,
	type DispatchTarget,
	dispatchTriedKey,
	targetRequestFor,
} from "./dispatch-spec";

/**
 * Local structural mirror of the active 2.7.0 model/API surface.
 *
 * This is not a 2.2.5 `LanguageModel`: the host's `ModelResolver` requires
 * `kind:"language"` and `.api`, and `LLM.compile` requires `api.baseURL` before
 * it calls `api.protocol.*` / `api.transport.*`. Keep these types local and cast
 * only where the host hands over its own objects.
 */
export type DispatchStream270 = {
	event: Schema.Codec<LLMEvent, LLMEvent>;
	initial: (request: LLMRequest) => unknown;
	step: (
		state: unknown,
		event: LLMEvent,
	) => Effect.Effect<readonly [unknown, readonly LLMEvent[]], AIError>;
	terminal?: (event: LLMEvent) => boolean;
	onHalt?: (state: unknown) => Effect.Effect<readonly LLMEvent[], AIError>;
};
export type DispatchProtocol270 = {
	id: string;
	provider?: string;
	nativeKeys: readonly string[];
	body: {
		schema: Schema.Codec<unknown, unknown>;
		from: (request: LLMRequest) => Effect.Effect<unknown, AIError>;
	};
	stream: DispatchStream270;
	supportsEffortUpdates?: (request: LLMRequest) => boolean;
};
export type DispatchTransport270 = {
	id: string;
	prepare(input: {
		body: unknown;
		request: LLMRequest;
		endpoint: unknown;
		auth: unknown;
		encodeBody: (body: unknown) => string;
		middleware?: unknown;
		webSocket?: unknown;
	}): Effect.Effect<unknown, AIError>;
	execute(
		prepared: unknown,
		request: LLMRequest,
		runtime: unknown,
		options?: { webSocket?: unknown },
	): Effect.Effect<
		{
			frames: Stream.Stream<LLMEvent, AIError>;
			http?: unknown;
			complete?: Effect.Effect<void>;
		},
		AIError,
		Scope.Scope
	>;
};
export type DispatchApi270 = {
	name: string;
	kind: "language";
	baseURL: string;
	path: string;
	query?: Record<string, string>;
	nativeKeys: readonly string[];
	protocol: DispatchProtocol270;
	transport: DispatchTransport270;
	endpoint: { baseURL?: string; path: string; query?: Record<string, string> };
	auth?: unknown;
	defaults: Record<string, unknown>;
	with: (patch: {
		baseURL?: string;
		path?: string;
		query?: Record<string, string>;
	}) => DispatchApi270;
	compact?: unknown;
};
export type DispatchModel270 = {
	kind: "language";
	id: string;
	provider: string;
	api: DispatchApi270;
	/** Host `Model.auth` is required; a missing one crashes auth resolution. */
	auth: { type: "none" };
	options: Record<string, unknown>;
	capabilities: Record<string, unknown>;
};

/** A placeholder the host's endpoint builder needs; the target owns the real one. */
const PLACEHOLDER_BASE_URL = "https://dispatch.invalid";
function headerOf(request: LLMRequest, name: string): string | undefined {
	const headers = request.http?.headers;
	if (!headers) return undefined;
	const wanted = name.toLowerCase();
	for (const [key, value] of Object.entries(headers)) {
		if (key.toLowerCase() === wanted) return value;
	}
	return undefined;
}

function runtimeOf(): DispatchRuntime {
	const runtime = (
		globalThis as unknown as Record<symbol, DispatchRuntime | undefined>
	)[DISPATCH_GLOBAL];
	if (!runtime) {
		throw new Error(
			"The Balancer dispatch runtime is not registered; the plugin has not loaded.",
		);
	}
	return runtime;
}

function dispatchError(message: string, cause?: unknown): AIError {
	return new AIErrorClass({
		partial: undefined,
		reason: new UnknownProviderError({
			message,
			...(cause === undefined ? {} : { cause }),
		}),
	});
}

function toAIError(cause: unknown): AIError {
	if (cause instanceof AIErrorClass) return cause;
	return dispatchError(
		cause instanceof Error ? cause.message : String(cause),
		cause,
	);
}

/** The target cache for one canonical request, filled by `protocol.body.from`. */
const targets = new WeakMap<LLMRequest, DispatchTarget>();

/** One prepared target attempt: prepared by the target route, ready to stream. */
type PreparedEntry = {
	middleware: unknown;
	prepared: unknown;
	request: LLMRequest;
	target: DispatchTarget;
};

/**
 * Retry bookkeeping for one stream: content or a terminal event ends retries,
 * tried excludes hops, and successTarget is the target whose stream completed.
 */
type RetryState = {
	content: boolean;
	successTarget?: DispatchTarget;
	terminal: boolean;
	tried: Set<string>;
};

function cachedTarget(request: LLMRequest): DispatchTarget | undefined {
	return targets.get(request);
}

function isContentEvent(event: LLMEvent): boolean {
	const type = (event as { type?: unknown }).type;
	return (
		type === "text-delta" ||
		type === "reasoning-delta" ||
		(typeof type === "string" && type.startsWith("tool-"))
	);
}

function isTerminalEvent(event: LLMEvent): boolean {
	return (event as { type?: unknown }).type === "finish";
}

type UnknownRecord = Record<string, unknown>;

function isRecord(value: unknown): value is UnknownRecord {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

const HOST_FINISH_REASONS = new Set([
	"stop",
	"length",
	"tool-calls",
	"content-filter",
	"error",
	"unknown",
]);

/**
 * A 2.2.5 finish event carries `reason:{normalized,raw,category,explanation}`,
 * while the 2.7.0 host event carries a string `reason` plus optional
 * `detail`/`raw`. Passing the object through puts a non-string into the host
 * `Session.Message.Assistant.finish` enum, which fails host schema decoding.
 */
function hostFinishFields(
	value: unknown,
): { detail?: string; raw?: string; reason: string } | undefined {
	if (typeof value === "string") {
		return { reason: HOST_FINISH_REASONS.has(value) ? value : "unknown" };
	}
	if (!isRecord(value)) return undefined;
	const normalized = value.normalized;
	const reason =
		typeof normalized === "string" && HOST_FINISH_REASONS.has(normalized)
			? normalized
			: "unknown";
	const detail =
		typeof value.explanation === "string"
			? value.explanation
			: typeof value.category === "string"
				? value.category
				: undefined;
	const raw = typeof value.raw === "string" ? value.raw : undefined;
	return {
		reason,
		...(detail === undefined ? {} : { detail }),
		...(raw === undefined ? {} : { raw }),
	};
}

/**
 * 2.2.5 usage uses a numeric `cost` and `providerMetadata`; the 2.7.0 host
 * reads `cost:{usd,source}` and `native`. Token breakdown fields match.
 */
function hostUsage(value: unknown): unknown {
	if (!isRecord(value)) return value;
	const { cost, providerMetadata, ...rest } = value;
	const usage: UnknownRecord = { ...rest };
	if (typeof cost === "number" && Number.isFinite(cost)) {
		usage.cost = { source: "provider", usd: cost };
	} else if (cost !== undefined) {
		usage.cost = cost;
	}
	const native = usage.native ?? providerMetadata;
	if (native !== undefined) usage.native = native;
	return usage;
}

/** Translate one decoded 2.2.5 target event into the 2.7.0 host event shape. */
function hostEvent(event: LLMEvent): LLMEvent {
	if (!isRecord(event)) return event;
	const original = event as UnknownRecord;
	const { providerMetadata, ...rest } = original;
	const out: UnknownRecord = { ...rest };
	if (providerMetadata !== undefined) {
		out.native = out.native ?? providerMetadata;
	}
	if (out.type === "finish" || out.type === "step-finish") {
		const fields = hostFinishFields(original.reason);
		delete out.reason;
		delete out.detail;
		delete out.raw;
		out.reason = fields?.reason ?? "unknown";
		if (typeof original.reason === "string") {
			if (typeof original.detail === "string") out.detail = original.detail;
			if (typeof original.raw === "string") out.raw = original.raw;
		} else if (fields) {
			if (fields.detail !== undefined) out.detail = fields.detail;
			if (fields.raw !== undefined) out.raw = fields.raw;
		}
	}
	if (out.usage !== undefined) out.usage = hostUsage(out.usage);
	return out as LLMEvent;
}

async function prepareNext(
	target: DispatchTarget,
	middleware: unknown,
	webSocket: unknown,
): Promise<PreparedEntry> {
	// `runtime.next` hands back the canonical 2.7.0 request whose model is the
	// dispatch proxy. Target routes read `request.model.route`, so rewrite onto
	// the next target model before calling its body/prepare seams.
	const request = targetRequestFor(target.request, target.model);
	const body = await Effect.runPromise(
		target.model.route.body.from(request as never),
	);
	const prepared = await Effect.runPromise(
		target.model.route.prepareTransport(
			body as never,
			request as never,
			{ http: middleware, webSocket } as never,
		),
	);
	return {
		middleware,
		prepared,
		request,
		target,
	};
}

/**
 * The target's events, with a cross-protocol retry until the first content
 * event. After content has streamed a retry cannot be transparent, so the
 * failure is surfaced to the host's own retry hook instead.
 */
function framesFor(
	entry: PreparedEntry,
	canonical: LLMRequest,
	hostRuntime: unknown,
	options: { webSocket?: unknown } | undefined,
	state: RetryState,
): Stream.Stream<LLMEvent, AIError> {
	state.tried.add(dispatchTriedKey(entry.target));
	const targetStream = entry.target.model.route.streamPrepared(
		entry.prepared as never,
		entry.request as never,
		hostRuntime as never,
		{ webSocket: options?.webSocket } as never,
	) as Stream.Stream<LLMEvent, AIError>;
	const tapped = Stream.tap(targetStream, (event) =>
		Effect.sync(() => {
			if (isContentEvent(event)) state.content = true;
			if (isTerminalEvent(event)) state.terminal = true;
		}),
	);
	// Remember the target whose own stream reached a clean exit; recovery wraps
	// another target's stream, so only the top-level exit reports served.
	const completed = Stream.onExit(tapped, (exit) =>
		Effect.sync(() => {
			if (Exit.isSuccess(exit)) state.successTarget = entry.target;
		}),
	);
	return Stream.catchIf(
		completed,
		() => true,
		(error) => recover(entry, canonical, hostRuntime, options, state, error),
	);
}

function recover(
	entry: PreparedEntry,
	canonical: LLMRequest,
	hostRuntime: unknown,
	options: { webSocket?: unknown } | undefined,
	state: RetryState,
	error: AIError,
): Stream.Stream<LLMEvent, AIError> {
	if (state.content || state.terminal) return Stream.fail(error);
	const token = headerOf(canonical, DISPATCH_HEADER);
	if (!token) return Stream.fail(error);
	const runtime = runtimeOf();
	return Stream.unwrap(
		Effect.tryPromise({
			catch: (cause) => toAIError(cause),
			try: async () => {
				runtime.failed({ error, target: entry.target, token });
				const next = await runtime.next({
					request: canonical,
					token,
					tried: state.tried,
				});
				if (!next) throw error;
				const prepared = await prepareNext(
					next,
					entry.middleware,
					options?.webSocket,
				);
				return framesFor(prepared, canonical, hostRuntime, options, state);
			},
		}),
	) as Stream.Stream<LLMEvent, AIError>;
}

function buildApi(): DispatchApi270 {
	const protocol: DispatchProtocol270 = {
		body: {
			from: (request) =>
				Effect.tryPromise({
					catch: (cause) => toAIError(cause),
					try: async () => {
						const token = headerOf(request, DISPATCH_HEADER);
						if (!token) {
							throw dispatchError(
								`A Balancer model request arrived without ${DISPATCH_HEADER}.`,
							);
						}
						const runtime = runtimeOf();
						const target = await runtime.prepare({ request, token });
						const preparedRequest = targetRequestFor(request, target.model);
						targets.set(request, {
							...target,
							request: preparedRequest,
						});
						return await Effect.runPromise(
							target.model.route.body.from(preparedRequest as never),
						);
					},
				}),
			schema: Schema.Unknown as unknown as Schema.Codec<unknown, unknown>,
		},
		id: "balancer-dispatch",
		nativeKeys: [],
		provider: DISPATCH_PROVIDER_ID,
		stream: {
			event: LLMEvent as unknown as Schema.Codec<LLMEvent, LLMEvent>,
			initial: () => ({}),
			step: (state, event) =>
				Effect.succeed([state, [hostEvent(event)]] as const),
			terminal: (event) => (event as { type?: unknown }).type === "finish",
		},
	};
	const transport: DispatchTransport270 = {
		execute: (prepared, request, hostRuntime, options) =>
			Effect.sync(() => {
				const entry = prepared as PreparedEntry;
				const state: RetryState = {
					content: false,
					terminal: false,
					tried: new Set(),
				};
				const frames = framesFor(entry, request, hostRuntime, options, state);
				const token = headerOf(request, DISPATCH_HEADER);
				const settled = token
					? Stream.onExit(frames, (exit) =>
							Effect.sync(() => {
								if (!Exit.isSuccess(exit)) return;
								runtimeOf().served({
									target: state.successTarget ?? entry.target,
									token,
								});
							}),
						)
					: frames;
				return { frames: settled };
			}),
		id: "balancer-dispatch",
		prepare: (input) =>
			Effect.tryPromise({
				catch: (cause) => toAIError(cause),
				try: async () => {
					const entry = cachedTarget(input.request);
					if (!entry) {
						throw dispatchError(
							"The dispatch target was not built for this request.",
						);
					}
					// The host's prepare input is not the target's: the target
					// 2.2.5 route takes its body and its own options, with the host
					// middleware forwarded as `http` so target hooks still observe
					// the request and can park or trim it.
					const prepared = await Effect.runPromise(
						entry.model.route.prepareTransport(
							input.body as never,
							entry.request as never,
							{
								http: input.middleware,
								webSocket: input.webSocket,
							} as never,
						),
					);
					return {
						middleware: input.middleware,
						prepared,
						request: entry.request,
						target: entry,
					};
				},
			}),
	};

	const build = (
		patch: {
			baseURL?: string;
			path?: string;
			query?: Record<string, string>;
		} = {},
	): DispatchApi270 => ({
		auth: undefined,
		baseURL: patch.baseURL ?? PLACEHOLDER_BASE_URL,
		compact: compactOperations(),
		defaults: {},
		endpoint: {
			baseURL: patch.baseURL ?? PLACEHOLDER_BASE_URL,
			path: patch.path ?? "/",
			...(patch.query ? { query: patch.query } : {}),
		},
		kind: "language",
		name: "balancer-dispatch",
		nativeKeys: [],
		path: patch.path ?? "/",
		protocol,
		...(patch.query ? { query: patch.query } : {}),
		transport,
		with: (next) =>
			build({
				baseURL: next.baseURL ?? patch.baseURL,
				path: next.path ?? patch.path,
				query: next.query ?? patch.query,
			}),
	});

	return build();
}

/**
 * Compact operations resolved per request: the target route owns the real
 * endpoint/trigger call, so the proxy simply forwards to the selected target.
 */
function compactOperations() {
	const operation =
		(kind: "endpoint" | "trigger") =>
		(request: LLMRequest, ...rest: unknown[]) =>
			Effect.tryPromise({
				catch: (cause) => toAIError(cause),
				try: async () => {
					const target =
						cachedTarget(request) ?? (await prepareTargetFor(request));
					if (!target) {
						throw dispatchError("No dispatch target is available to compact.");
					}
					const compact = target.model.route.compact;
					const selected = compact?.[kind];
					if (!selected) {
						throw dispatchError(
							`The target route has no ${kind} compaction operation.`,
						);
					}
					return await Effect.runPromise(
						(
							selected as (
								...args: unknown[]
							) => Effect.Effect<unknown, AIError>
						)(request as never, ...rest),
					);
				},
			});
	return { endpoint: operation("endpoint"), trigger: operation("trigger") };
}

async function prepareTargetFor(
	request: LLMRequest,
): Promise<DispatchTarget | undefined> {
	const token = headerOf(request, DISPATCH_HEADER);
	if (!token) return undefined;
	const runtime = runtimeOf();
	const target = await runtime.prepare({ request, token });
	const preparedRequest = targetRequestFor(request, target.model);
	return { ...target, request: preparedRequest };
}

/**
 * The host's native provider-package entrypoint.
 *
 * The host loads this `file://` module and calls `model(familyKey, settings)`;
 * the returned envelope is a 2.7.0 language model, not a 2.2.5 `LanguageModel`.
 */
export function model(
	modelID: string,
	_settings: Record<string, unknown>,
): DispatchModel270 {
	return {
		api: buildApi(),
		// The proxy never carries a host credential; the target route owns auth.
		auth: { type: "none" },
		capabilities: {},
		id: modelID,
		kind: "language",
		options: {},
		provider: DISPATCH_PROVIDER_ID,
	};
}
