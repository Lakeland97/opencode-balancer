import type { LanguageModel, LLMRequest } from "@opencode/ai/effect";
import type { ChosenRoute } from "./routing";

/**
 * Stable identity of the local dispatch provider.
 *
 * Every Balancer virtual model is declared with `DISPATCH_PACKAGE`, so the host
 * loads this file as a native provider package and calls its `model()` export.
 */
export const DISPATCH_PROVIDER_ID = "balancer";
/** Internal header carrying the per-request target token. */
export const DISPATCH_HEADER = "x-balancer-dispatch";
/** Internal header distinguishing a routed dispatch request from a direct call. */
export const DISPATCH_KIND_HEADER = "x-balancer-kind";
/** The process-wide slot the plugin installs its dispatch runtime on. */
export const DISPATCH_GLOBAL = Symbol.for("opencode-balancer.dispatch");
/**
 * Every live plugin activation registers its runtime here. OpenCode activates
 * the plugin per scope and reloads it on source changes, so more than one
 * runtime can exist in the process; a disposed one must not take the dispatch
 * slot away from the others.
 */
export const DISPATCH_RUNTIMES_GLOBAL = Symbol.for(
	"opencode-balancer.dispatch.runtimes",
);
/**
 * The `file://` URL the host imports to construct every virtual model.
 *
 * The file sits beside this module, so it resolves from the local `v2` source
 * layout; whether a published bundle keeps that layout is out of scope here.
 */
export const DISPATCH_PACKAGE = new URL(
	"./dispatch-provider.ts",
	import.meta.url,
).href;

/** One selected target, ready for the dispatcher to encode a request with. */
export type DispatchTarget = {
	familyKey: string;
	route: ChosenRoute;
	packageName: string;
	/** The target package's 2.2.5 model; adapted, never handed to the host. */
	model: LanguageModel;
	/** The canonical request rewritten onto the target model. */
	request: LLMRequest;
	/** Host prepare middleware, reused only on a retry. */
	middleware?: unknown;
};

/** The plugin-side registry the provider reads from `globalThis`. */
export type DispatchRuntime = {
	prepare(input: {
		token: string;
		request: LLMRequest;
	}): Promise<DispatchTarget>;
	next(input: {
		token: string;
		tried: ReadonlySet<string>;
		request: LLMRequest;
	}): Promise<DispatchTarget | undefined>;
	served(input: { token: string; target: DispatchTarget }): void;
	failed(input: {
		token: string;
		target: DispatchTarget;
		error: unknown;
	}): void;
};

/**
 * The exclusion key for one attempted target.
 *
 * It matches `targetTriedKey` from routing so the dispatcher's failover walk
 * and the HTTP hook's walk exclude the same credential/model pair.
 */
/**
 * Headers the virtual provider's own credential must never sign a target with.
 * The target package applies the real credential; the host's canonical request
 * still carries the virtual one, so it is removed before target signing.
 */
const STALE_AUTH_HEADERS = new Set([
	"authorization",
	"x-api-key",
	"api-key",
	"anthropic-api-key",
	"x-auth-token",
	"cookie",
]);

/** The canonical request's headers without dispatch bookkeeping or virtual auth. */
export function cleanDispatchHeaders(
	request: LLMRequest,
): Record<string, string> | undefined {
	const headers = request.http?.headers;
	if (!headers) return undefined;
	const cleaned: Record<string, string> = {};
	for (const [key, value] of Object.entries(headers)) {
		const lower = key.toLowerCase();
		if (lower === DISPATCH_HEADER || lower === DISPATCH_KIND_HEADER) continue;
		if (STALE_AUTH_HEADERS.has(lower)) continue;
		cleaned[key] = value;
	}
	return cleaned;
}

/**
 * The canonical request rewritten onto the target model, without signature.
 *
 * A 2.7.0 request object is not a 2.2.5 class instance, so this copies its own
 * fields and prototype rather than reconstructing it; the target route reads
 * `model`, `messages`, and `http`, and every one of those is carried.
 */
type HostHttpTimeout = {
	total?: number | false;
	headers?: number | false;
	chunk?: number | false;
};

/**
 * The 2.7.0 canonical request carries timeouts as one object
 * (`http.timeout:{total,headers,chunk}`); the 2.2.5 target routes read their
 * own `timeout`/`headerTimeout`/`chunkTimeout` numbers. Passing the object
 * through makes the target build a bad Duration and crash in subtract.
 */
function targetHttp(request: LLMRequest): LLMRequest["http"] {
	const source = request.http as
		| (Record<string, unknown> & { timeout?: unknown })
		| undefined;
	if (!source) return undefined;
	const { timeout, headerTimeout, chunkTimeout, ...rest } = source;
	const http: Record<string, unknown> = { ...rest };
	if (timeout !== undefined) {
		if (typeof timeout === "object" && timeout !== null) {
			const value = timeout as HostHttpTimeout;
			if (value.total !== undefined) http.timeout = value.total;
			if (value.headers !== undefined) http.headerTimeout = value.headers;
			if (value.chunk !== undefined) http.chunkTimeout = value.chunk;
		} else {
			http.timeout = timeout;
		}
	}
	if (headerTimeout !== undefined) http.headerTimeout = headerTimeout;
	if (chunkTimeout !== undefined) http.chunkTimeout = chunkTimeout;
	http.headers = cleanDispatchHeaders(request);
	return http as LLMRequest["http"];
}

type MediaAssetLike = {
	inline?: () =>
		| { mime?: string; mediaType?: string; base64?: string }
		| undefined;
	mediaType?: string;
	source?: { type?: string; data?: unknown; mediaType?: string };
	__balancerMediaCompat?: boolean;
};

/**
 * 2.7.0 media assets return `{mediaType, base64, dataUrl}` from `inline()`;
 * every 2.2.5 protocol reads `inline().mime` (and some read `asset.mediaType`).
 * Wrap the host asset so both shapes work without mutating host messages.
 */
function compatMediaAsset(asset: unknown): unknown {
	if (!asset || typeof asset !== "object") return asset;
	const media = asset as MediaAssetLike;
	if (media.__balancerMediaCompat) return asset;
	return new Proxy(media, {
		get(target, property) {
			if (property === "__balancerMediaCompat") return true;
			if (property === "inline") {
				return () => {
					const result =
						typeof target.inline === "function" ? target.inline() : undefined;
					if (!result) return result;
					return {
						...result,
						mime: result.mime ?? result.mediaType,
					};
				};
			}
			const value = Reflect.get(target, property, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}

function compatToolResultItem(part: unknown): unknown {
	if (part && typeof part === "object") {
		const item = part as {
			type?: unknown;
			media?: unknown;
			filename?: unknown;
		};
		if (item.type === "media" && item.media !== undefined) {
			const media = compatMediaAsset(item.media) as MediaAssetLike;
			const inline =
				typeof media.inline === "function" ? media.inline() : undefined;
			if (inline?.mime) {
				const uri =
					(inline as { dataUrl?: string }).dataUrl ??
					`data:${inline.mime};base64,${inline.base64 ?? ""}`;
				return {
					mime: inline.mime,
					type: "file",
					uri,
					...(typeof item.filename === "string" ? { name: item.filename } : {}),
				};
			}
		}
	}
	return compatPart(part);
}

function compatPart(part: unknown): unknown {
	if (!part || typeof part !== "object") return part;
	const value = part as {
		type?: unknown;
		media?: unknown;
		result?: { type?: unknown; value?: unknown };
	};
	if (value.type === "media" && value.media !== undefined) {
		return { ...value, media: compatMediaAsset(value.media) };
	}
	if (
		value.type === "tool-result" &&
		value.result?.type === "content" &&
		Array.isArray(value.result.value)
	) {
		let changed = false;
		const mapped = value.result.value.map((entry) => {
			const next = compatToolResultItem(entry);
			if (next !== entry) changed = true;
			return next;
		});
		if (!changed) return part;
		return {
			...value,
			result: {
				...value.result,
				value: mapped,
			},
		};
	}
	return part;
}

function targetMessages(messages: unknown): unknown {
	if (!Array.isArray(messages)) return messages;
	let changed = false;
	const next = messages.map((message) => {
		if (!message || typeof message !== "object") return message;
		const content = (message as { content?: unknown }).content;
		if (!Array.isArray(content)) return message;
		let contentChanged = false;
		const nextContent = content.map((part) => {
			const mapped = compatPart(part);
			if (mapped !== part) contentChanged = true;
			return mapped;
		});
		if (!contentChanged) return message;
		changed = true;
		return { ...message, content: nextContent };
	});
	return changed ? next : messages;
}

/**
 * Freeform tools target the host's generic dispatch protocol and reach a
 * compatible target as OpenAI Chat's newer `type:"custom"` tool, which many
 * compatible upstreams reject as an invalid request. The direct host route
 * sends the same canonical tool as a function with its existing schema, so
 * remove only the `freeform` marker before target encoding.
 */
export function targetTools(tools: unknown): unknown {
	if (!Array.isArray(tools)) return tools;
	let changed = false;
	const next = tools.map((tool) => {
		if (!tool || typeof tool !== "object") return tool;
		const record = tool as Record<string, unknown>;
		if (record.type === "namespace" && Array.isArray(record.tools)) {
			const nested = targetTools(record.tools);
			if (nested === record.tools) return tool;
			changed = true;
			const clone = Object.create(Object.getPrototypeOf(tool));
			Object.assign(clone, record, { tools: nested });
			return clone;
		}
		if (record.freeform === undefined || record.native !== undefined) {
			return tool;
		}
		changed = true;
		const clone = Object.create(Object.getPrototypeOf(tool));
		Object.assign(clone, record);
		delete clone.freeform;
		return clone;
	});
	return changed ? next : tools;
}

export function targetRequestFor(
	request: LLMRequest,
	model: LanguageModel,
): LLMRequest {
	const clone = Object.create(
		Object.getPrototypeOf(request) ?? Object.prototype,
	) as LLMRequest;
	const tools = targetTools((request as { tools?: unknown }).tools);
	Object.assign(clone, request, {
		http: targetHttp(request),
		messages: targetMessages(
			(request as { messages?: unknown }).messages,
		) as LLMRequest["messages"],
		model,
		...(tools === undefined ? {} : { tools }),
	});
	return clone;
}

/**
 * Whether the plugin has installed its dispatch runtime.
 *
 * Production installs it before `registerHooks`, so every routed row takes the
 * dispatch path. A bare harness that registers the HTTP hooks without the
 * plugin keeps the legacy rewriting path, which is why this is a read rather
 * than a build-time constant.
 */
export function dispatchRegistered(): boolean {
	return Boolean((globalThis as Record<symbol, unknown>)[DISPATCH_GLOBAL]);
}

export function dispatchTriedKey(target: {
	route: { account: { alias: string }; modelID: string; providerID: string };
}): string {
	return `${target.route.providerID}/${target.route.account.alias}#${target.route.modelID}`;
}
