import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { Effect, Schema, type Scope, Stream } from "effect";

import { saveAccount } from "../core/accounts";
import { saveChain } from "../core/chains";
import { migrate } from "../core/schema";
import { invalidateCatalog, loadCatalog } from "../server/connectors";
import { createDispatchToken, registerDispatch } from "../server/dispatch";
import { model } from "../server/dispatch-provider";
import {
	DISPATCH_GLOBAL,
	DISPATCH_HEADER,
	DISPATCH_KIND_HEADER,
	type DispatchTarget,
	targetRequestFor,
} from "../server/dispatch-spec";
import { chooseRouteForRequest, targetTriedKey } from "../server/routing";

const PACKAGE = "@opencode/ai/providers/openai-compatible";

function cleanRuntime() {
	delete (globalThis as Record<symbol, unknown>)[DISPATCH_GLOBAL];
}
afterEach(cleanRuntime);

type Log = unknown[][];

function fakeCanonical(headers: Record<string, string> = {}) {
	return {
		http: { headers },
		messages: [],
		model: { id: "grant-row", provider: "balancer" },
		system: [],
		tools: [],
	} as never;
}

function fakeRoute(name: string, log: Log, events: unknown[] = []) {
	return {
		body: {
			from: (request: unknown) =>
				Effect.sync(() => {
					log.push(["body", name, request]);
					return { target: name };
				}),
			schema: {},
		},
		compact: {
			endpoint: (request: unknown) =>
				Effect.sync(() => {
					log.push(["compact", name, request]);
					return { compacted: name };
				}),
		},
		prepareTransport: (body: unknown, request: unknown, options: unknown) =>
			Effect.sync(() => {
				log.push(["prepare", name, body, request, options]);
				return { options, signed: name };
			}),
		streamPrepared: (
			prepared: unknown,
			request: unknown,
			runtime: unknown,
			options: unknown,
		) => {
			log.push(["stream", name, prepared, request, runtime, options]);
			return Stream.fromIterable(events as never[]);
		},
	};
}

function fakeModel(name: string, log: Log, events: unknown[] = []) {
	return {
		id: name,
		provider: "fake",
		route: fakeRoute(name, log, events),
	} as never;
}

function fakeTarget(name: string, log: Log, events: unknown[] = []) {
	return {
		familyKey: "grant-row",
		model: fakeModel(name, log, events),
		packageName: "fake",
		request: fakeCanonical(),
		route: {
			account: { alias: "a", providerID: name },
			baseURL: `https://${name}.invalid/v1`,
			modelID: name,
			package: "fake",
			providerID: name,
		},
	} as unknown as DispatchTarget;
}

function installRuntime(prepare: (token: string) => DispatchTarget) {
	const calls = { failed: [] as unknown[], next: 0, served: [] as unknown[] };
	const runtime = {
		failed: (input: unknown) => calls.failed.push(input),
		next: async () => {
			calls.next += 1;
			return undefined;
		},
		prepare: async (input: { token: string }) => prepare(input.token),
		served: (input: unknown) => calls.served.push(input),
	};
	(globalThis as Record<symbol, unknown>)[DISPATCH_GLOBAL] = runtime;
	return calls;
}

function runExecute<A, E>(
	effect: Effect.Effect<A, E, Scope.Scope>,
): Promise<A> {
	return Effect.runPromise(effect as Effect.Effect<A, E, never>);
}

async function hostCompile(
	api: ReturnType<typeof model>["api"],
	request: never,
) {
	const body = await Effect.runPromise(api.protocol.body.from(request));
	const prepared = await Effect.runPromise(
		api.transport.prepare({
			auth: undefined,
			body,
			encodeBody: (value: unknown) => JSON.stringify(value),
			endpoint: api.endpoint,
			middleware: undefined,
			request,
			webSocket: undefined,
		} as never),
	);
	const execution = await runExecute(
		api.transport.execute(
			prepared,
			request,
			{ http: {} } as never,
			{} as never,
		),
	);
	const events = await Effect.runPromise(Stream.runCollect(execution.frames));
	return { body, events: Array.from(events), prepared };
}

/**
 * Mirrors the 2.7.0 host `Lfe` pipeline: decode target frames through
 * `protocol.stream.event`, stop after the terminal event, and emit
 * `protocol.stream.step` output.
 */
async function hostEvents(
	api: ReturnType<typeof model>["api"],
	request: never,
): Promise<unknown[]> {
	const { events: frames } = await hostCompile(api, request);
	const decode = Schema.decodeUnknownEffect(
		api.protocol.stream.event as Schema.Codec<unknown, unknown>,
	);
	const stream = api.protocol.stream;
	let state = stream.initial(request);
	const emitted: unknown[] = [];
	for (const frame of frames) {
		const event = await Effect.runPromise(decode(frame));
		const [next, output] = (await Effect.runPromise(
			stream.step(state, event as never),
		)) as readonly [unknown, readonly unknown[]];
		state = next;
		emitted.push(...output);
		if (stream.terminal?.(event as never)) break;
	}
	return emitted;
}

describe("2.7.0 dispatch proxy", () => {
	test("the returned model carries the host-required envelope", () => {
		const dispatch = model("grant-row", {});
		expect(dispatch.kind).toBe("language");
		expect(dispatch.id).toBe("grant-row");
		expect(dispatch.provider).toBe("balancer");
		expect(dispatch.auth).toEqual({ type: "none" });
		const api = dispatch.api;
		expect(api.kind).toBe("language");
		expect(typeof api.baseURL).toBe("string");
		expect(api.baseURL.length).toBeGreaterThan(0);
		expect(typeof api.path).toBe("string");
		expect(api.protocol.id).toBe("balancer-dispatch");
		expect(Array.isArray(api.protocol.nativeKeys)).toBe(true);
		expect(api.nativeKeys).toEqual([]);
		expect(api.transport.id).toBe("balancer-dispatch");
		expect(api.endpoint).toBeDefined();
		expect(api.defaults).toEqual({});
		expect(typeof api.with).toBe("function");
		expect(api.compact).toBeDefined();
		// The 2.2.5 target seams must never be the host seam.
		expect((api as Record<string, unknown>).prepareTransport).toBeUndefined();
		expect((api as Record<string, unknown>).streamPrepared).toBeUndefined();
		expect(
			(api.transport as unknown as Record<string, unknown>).prepareTransport,
		).toBeUndefined();
	});

	test("maps the 2.7.0 http timeout object onto the 2.2.5 target shape", () => {
		const canonical = fakeCanonical() as {
			http: { timeout?: unknown; [key: string]: unknown };
		};
		canonical.http.timeout = {
			chunk: 90_000,
			headers: 30_000,
			total: 120_000,
		};
		const target = targetRequestFor(canonical as never, {} as never);
		const http = target.http as unknown as Record<string, unknown>;
		expect(http.timeout).toBe(120_000);
		expect(http.headerTimeout).toBe(30_000);
		expect(http.chunkTimeout).toBe(90_000);
		expect(typeof http.timeout).toBe("number");
	});

	test("maps 2.7 inline media assets to the 2.2.5 mime shape", async () => {
		const anthropic = (await import(
			"@opencode/ai/providers/anthropic-compatible"
		)) as unknown as {
			model: (
				id: string,
				settings: Record<string, unknown>,
			) => {
				route: {
					body: { from: (request: unknown) => Effect.Effect<unknown> };
				};
			};
		};
		const target = anthropic.model("claude-sonnet-4-5", {
			apiKey: "k",
			baseURL: "https://anthropic.invalid/v1",
		});
		const media = {
			inline: () => ({
				base64: "aGVsbG8=",
				dataUrl: "data:image/png;base64,aGVsbG8=",
				mediaType: "image/png",
			}),
			mediaType: "image/png",
			source: { data: "aGVsbG8=", mediaType: "image/png", type: "base64" },
		};
		const canonical = {
			generation: {},
			messages: [{ content: [{ media, type: "media" }], role: "user" }],
			model: {},
			providerOptions: {},
			system: [],
			tools: [],
		} as never;
		const prepared = targetRequestFor(canonical, target as never);
		const body = (await Effect.runPromise(
			target.route.body.from(prepared),
		)) as { messages: Array<{ content: Array<Record<string, unknown>> }> };
		const block = body.messages[0]?.content[0];
		expect(block?.type).toBe("image");
		expect((block?.source as { media_type?: string })?.media_type).toBe(
			"image/png",
		);
	});

	test("preserves message identity when no media parts need rewriting", () => {
		const messages = [
			{
				content: [
					{
						id: "call_1",
						name: "read",
						result: {
							type: "content" as const,
							value: [{ text: "ok", type: "text" as const }],
						},
						type: "tool-result" as const,
					},
				],
				role: "tool" as const,
			},
		];
		const canonical = {
			generation: {},
			messages,
			model: {},
			providerOptions: {},
			system: [],
			tools: [],
		} as never;
		const prepared = targetRequestFor(canonical, {} as never);
		expect(prepared.messages).toBe(messages);
		expect(prepared.messages[0]).toBe(messages[0]);
		expect(
			(prepared.messages[0] as unknown as { content: unknown[] }).content[0],
		).toBe(messages[0]?.content[0]);
	});

	test("maps media inside a 2.7 tool-result through the real anthropic body", async () => {
		const anthropic = (await import(
			"@opencode/ai/providers/anthropic-compatible"
		)) as unknown as {
			model: (
				id: string,
				settings: Record<string, unknown>,
			) => {
				route: {
					body: { from: (request: unknown) => Effect.Effect<unknown> };
				};
			};
		};
		const target = anthropic.model("claude-sonnet-4-5", {
			apiKey: "k",
			baseURL: "https://anthropic.invalid/v1",
		});
		const media = {
			inline: () => ({
				base64: "aGVsbG8=",
				dataUrl: "data:image/png;base64,aGVsbG8=",
				mediaType: "image/png",
			}),
			mediaType: "image/png",
			source: { data: "aGVsbG8=", mediaType: "image/png", type: "base64" },
		};
		const messages = [
			{
				content: [
					{
						id: "call_1",
						input: {},
						name: "read",
						type: "tool-call",
					},
				],
				role: "assistant",
			},
			{
				content: [
					{
						id: "call_1",
						name: "read",
						result: {
							type: "content",
							value: [{ media, type: "media" }],
						},
						type: "tool-result",
					},
				],
				role: "tool",
			},
		];
		const canonical = {
			generation: {},
			messages,
			model: {},
			providerOptions: {},
			system: [],
			tools: [],
		} as never;
		const prepared = targetRequestFor(canonical, target as never);
		expect(prepared.messages).not.toBe(messages);
		const body = (await Effect.runPromise(
			target.route.body.from(prepared),
		)) as {
			messages: Array<{
				content: Array<{
					type?: string;
					content?: Array<Record<string, unknown>>;
				}>;
			}>;
		};
		const toolMessage = body.messages.find((message) =>
			message.content.some((block) => block.type === "tool_result"),
		);
		const resultBlock = toolMessage?.content.find(
			(block) => block.type === "tool_result",
		);
		const image = resultBlock?.content?.find((block) => block.type === "image");
		expect((image?.source as { media_type?: string })?.media_type).toBe(
			"image/png",
		);
	});

	test("delegates body/prepare/execute through the 2.7.0 surface", async () => {
		const log: Log = [];
		let current = "a";
		installRuntime(() => fakeTarget(current, log));
		const dispatch = model("grant-row", {});
		const request = fakeCanonical({
			[DISPATCH_HEADER]: "token-1",
			[DISPATCH_KIND_HEADER]: "chat",
		});

		await hostCompile(dispatch.api, request);
		expect(log.find((entry) => entry[0] === "body")?.[1]).toBe("a");

		current = "b";
		const second = fakeCanonical({ [DISPATCH_HEADER]: "token-2" });
		await hostCompile(dispatch.api, second);
		const bodies = log.filter((entry) => entry[0] === "body");
		expect(bodies.map((entry) => entry[1])).toEqual(["a", "b"]);
	});

	test("target prepare receives host middleware as http", async () => {
		const log: Log = [];
		installRuntime(() => fakeTarget("a", log));
		const dispatch = model("grant-row", {});
		const request = fakeCanonical({ [DISPATCH_HEADER]: "token" });
		const middleware = () => {};

		const body = await Effect.runPromise(
			dispatch.api.protocol.body.from(request),
		);
		const prepared = (await Effect.runPromise(
			dispatch.api.transport.prepare({
				auth: undefined,
				body,
				encodeBody: (value: unknown) => JSON.stringify(value),
				endpoint: dispatch.api.endpoint,
				middleware,
				request,
				webSocket: undefined,
			} as never),
		)) as { middleware?: unknown; prepared: unknown };

		const prepareCall = log.find((entry) => entry[0] === "prepare");
		expect(prepareCall?.[1]).toBe("a");
		expect(prepareCall?.[4]).toEqual({
			http: middleware,
			webSocket: undefined,
		});
		// The target prepared value keeps the host middleware for retries.
		expect(prepared.middleware).toBe(middleware);

		const execution = await runExecute(
			dispatch.api.transport.execute(
				prepared,
				request,
				{ http: { marker: "host-runtime" } } as never,
				{ webSocket: "socket" },
			),
		);
		await Effect.runPromise(Stream.runCollect(execution.frames));
		const streamCall = log.find((entry) => entry[0] === "stream");
		expect(streamCall?.[4]).toEqual({ http: { marker: "host-runtime" } });
		expect(streamCall?.[5]).toEqual({ webSocket: "socket" });
	});

	test("target requests are cleaned of dispatch and stale auth headers", async () => {
		const log: Log = [];
		installRuntime(() => fakeTarget("a", log));
		const dispatch = model("grant-row", {});
		const request = fakeCanonical({
			[DISPATCH_HEADER]: "token",
			[DISPATCH_KIND_HEADER]: "chat",
			authorization: "Bearer balancer",
			"x-api-key": "balancer",
			"x-opencode-session-id": "sess-1",
		});

		await Effect.runPromise(dispatch.api.protocol.body.from(request));
		await Effect.runPromise(
			dispatch.api.protocol.body.from(
				fakeCanonical({ [DISPATCH_HEADER]: "t2" }),
			),
		);
		const targetRequest = log.find((entry) => entry[0] === "body")?.[2] as {
			http?: { headers?: Record<string, string> };
		};
		expect(targetRequest.http?.headers).toEqual({
			"x-opencode-session-id": "sess-1",
		});
	});
});

describe("2.2.5 target adapter under a 2.7.0 host", () => {
	test("the adapter calls the installed package route and re-emits its events", async () => {
		const { LLMRequest } = await import("@opencode/ai/effect");
		const real = (await import(
			"@opencode/ai/providers/openai-compatible"
		)) as unknown as {
			model: (id: string, settings: Record<string, unknown>) => unknown;
		};
		const realModel = real.model("alpha-1", {
			apiKey: "k",
			baseURL: "https://p.invalid/v1",
		}) as {
			id: string;
			provider: string;
			route: Record<string, unknown>;
		};
		const seen: unknown[][] = [];
		const events = [
			{ id: "t1", text: "hi", type: "text-delta" },
			{ reason: { normalized: "stop" }, type: "finish" },
		];
		const adapted = {
			...realModel,
			route: {
				...realModel.route,
				streamPrepared: (
					prepared: unknown,
					request: unknown,
					runtime: unknown,
					options: unknown,
				) => {
					seen.push([prepared, request, runtime, options]);
					return Stream.fromIterable(events as never[]);
				},
			},
		};
		const request = new LLMRequest({
			messages: [],
			model: realModel as never,
			system: [],
			tools: [],
		});
		const log: Log = [];
		installRuntime(() => ({
			...fakeTarget("real", log),
			model: adapted as never,
		}));
		const dispatch = model("grant-row", {});
		const canonical = Object.assign(
			Object.create(Object.getPrototypeOf(request)),
			request,
			{
				http: { headers: { [DISPATCH_HEADER]: "token" } },
			},
		) as never;

		const body = (await Effect.runPromise(
			dispatch.api.protocol.body.from(canonical),
		)) as { model?: string };
		expect(body.model).toBe("alpha-1");

		const prepared = await Effect.runPromise(
			dispatch.api.transport.prepare({
				auth: undefined,
				body,
				encodeBody: (value: unknown) => JSON.stringify(value),
				endpoint: dispatch.api.endpoint,
				middleware: undefined,
				request: canonical,
				webSocket: undefined,
			} as never),
		);
		const execution = await runExecute(
			dispatch.api.transport.execute(
				prepared,
				canonical,
				{ http: {} } as never,
				{},
			),
		);
		const collected = Array.from(
			await Effect.runPromise(Stream.runCollect(execution.frames)),
		);
		expect(collected).toEqual(events as never[]);
		expect(seen).toHaveLength(1);
	});

	test("translates 2.2.5 finish events into the 2.7.0 host event shape", async () => {
		// 2.7.0's host `AI.Event.Finish` and `AI.FinishDetails` use a string
		// reason plus optional detail/raw, `native` instead of providerMetadata,
		// and `{usd, source}` cost. A 2.2.5 reason object leaks into the host
		// assistant message `finish` enum and fails schema validation there.
		const HostFinishReason = Schema.Literals([
			"stop",
			"length",
			"tool-calls",
			"content-filter",
			"error",
			"unknown",
		]);
		const HostFinishEvent = Schema.Struct({
			detail: Schema.optional(Schema.String),
			native: Schema.optional(Schema.Unknown),
			raw: Schema.optional(Schema.String),
			reason: HostFinishReason,
			type: Schema.Literal("finish"),
			usage: Schema.optional(Schema.Unknown),
		});
		const HostAssistantFinish = Schema.Struct({
			finish: Schema.optional(HostFinishReason),
		});
		const usage = {
			cacheReadInputTokens: 0,
			cacheWriteInputTokens: 0,
			cost: 0.01,
			inputTokens: 10,
			nonCachedInputTokens: 10,
			outputTokens: 5,
			providerMetadata: { anthropic: { cache: 1 } },
			reasoningTokens: 1,
			totalTokens: 15,
		};
		const native = { anthropic: { stop: "end_turn" } };
		const events = [
			{
				index: 0,
				providerMetadata: native,
				reason: {
					explanation: "finished",
					normalized: "stop",
					raw: "end_turn",
				},
				type: "step-finish",
				usage,
			},
			{
				providerMetadata: native,
				reason: {
					explanation: "finished",
					normalized: "stop",
					raw: "end_turn",
				},
				type: "finish",
				usage,
			},
		];
		const log: Log = [];
		installRuntime(() => fakeTarget("a", log, events));
		const dispatch = model("grant-row", {});
		const request = fakeCanonical({ [DISPATCH_HEADER]: "token" });

		const emitted = await hostEvents(dispatch.api, request);
		const stepFinish = emitted.find(
			(entry) => (entry as { type?: string }).type === "step-finish",
		) as Record<string, unknown>;
		const finish = emitted.find(
			(entry) => (entry as { type?: string }).type === "finish",
		) as Record<string, unknown>;
		expect(stepFinish.reason).toBe("stop");
		expect(stepFinish.detail).toBe("finished");
		expect(stepFinish.raw).toBe("end_turn");
		expect(stepFinish.native).toEqual(native);
		expect(stepFinish).not.toHaveProperty("providerMetadata");
		expect(finish.reason).toBe("stop");
		expect(finish.raw).toBe("end_turn");
		expect(finish.native).toEqual(native);
		expect(finish).not.toHaveProperty("providerMetadata");
		expect(finish.usage).toMatchObject({
			cost: { source: "provider", usd: 0.01 },
			native: { anthropic: { cache: 1 } },
		});
		expect(finish.usage).not.toHaveProperty("providerMetadata");

		// The host decodes the finish event and persists its reason string in
		// Session.Message.Assistant.finish.
		const decodedFinish = await Effect.runPromise(
			Schema.decodeUnknownEffect(HostFinishEvent)(finish),
		);
		expect(decodedFinish.reason).toBe("stop");
		await Effect.runPromise(
			Schema.decodeUnknownEffect(HostAssistantFinish)({
				finish: finish.reason,
			}),
		);
	});
});

describe("Vercel per-model protocol through chain and routing", () => {
	test("selects messages, responses and chat through registerDispatch target resolution", async () => {
		const vercel = "@opencode/ai/providers/vercel-ai-gateway";
		const providerID = "vercel";
		const db = new Database(":memory:");
		migrate(db);
		saveAccount(db, providerID, "a", { key: "k", type: "api" });
		const record = (modelID: string) => ({
			enabled: true,
			limit: { context: 200_000, output: 4096 },
			modelID,
			name: modelID,
			package: vercel,
			providerID,
			settings: { baseURL: "https://ai-gateway.vercel.sh/v1" },
			type: "chat",
		});
		const ids = [
			"anthropic/claude-sonnet-4.5",
			"openai/gpt-5",
			"meta/muse-test",
		];
		saveChain(db, {
			familyKey: "grant-row",
			label: "Grant Row",
			package: vercel,
			targets: ids.map((modelID) => ({
				baseURL: "https://ai-gateway.vercel.sh/v1",
				modelID,
				package: vercel,
				providerID,
			})),
		});
		const ctx = {
			model: { list: async () => ({ data: ids.map(record) }) },
			provider: { list: async () => ({ data: [] }) },
		} as never;
		const registration = await registerDispatch({ ctx, db });
		try {
			invalidateCatalog();
			const catalog = await loadCatalog(ctx, db);
			const family = catalog.families.find(
				(entry) => entry.key === "grant-row",
			);
			expect(family).toBeDefined();

			const first = chooseRouteForRequest(db, family!);
			expect(first?.modelID).toBe("anthropic/claude-sonnet-4.5");
			const firstTried = new Set([
				targetTriedKey(first!.providerID, first!.modelID, first!.account.alias),
			]);
			const second = chooseRouteForRequest(db, family!, firstTried);
			expect(second?.modelID).toBe("openai/gpt-5");
			const secondTried = new Set([
				...firstTried,
				targetTriedKey(
					second!.providerID,
					second!.modelID,
					second!.account.alias,
				),
			]);
			const third = chooseRouteForRequest(db, family!, secondTried);
			expect(third?.modelID).toBe("meta/muse-test");

			const { LLMRequest } = await import("@opencode/ai/effect");
			const pkg = (await import(vercel)) as unknown as {
				model: (id: string, settings: Record<string, unknown>) => unknown;
			};
			const dispatch = model("grant-row", {});
			const bodyFor = async (route: NonNullable<typeof first>) => {
				const token = createDispatchToken({
					familyKey: "grant-row",
					route,
				});
				// The canonical host request carries a model only to satisfy the
				// request schema; registerDispatch builds the target model from the
				// route's own package through the real runtime.
				const placeholder = pkg.model(route.modelID, {
					apiKey: "k",
					baseURL: route.baseURL,
				});
				const request = new LLMRequest({
					messages: [],
					model: placeholder as never,
					system: [],
					tools: [],
				});
				const canonical = Object.assign(
					Object.create(Object.getPrototypeOf(request)),
					request,
					{ http: { headers: { [DISPATCH_HEADER]: token } } },
				) as never;
				return (await Effect.runPromise(
					dispatch.api.protocol.body.from(canonical),
				)) as Record<string, unknown>;
			};

			const messagesBody = await bodyFor(first!);
			const responsesBody = await bodyFor(second!);
			const chatBody = await bodyFor(third!);
			expect(messagesBody.messages).toBeDefined();
			expect(messagesBody.stream_options).toBeUndefined();
			expect(responsesBody.input).toBeDefined();
			expect(responsesBody.max_tokens).toBeUndefined();
			expect(chatBody.messages).toBeDefined();
			expect(chatBody.input).toBeUndefined();
			expect(chatBody.stream_options).toEqual({ include_usage: true });
		} finally {
			await registration.dispose();
		}
	});
});

describe("cross-protocol retry", () => {
	const events = [
		{ id: "t1", text: "hello", type: "text-delta" },
		{ reason: { normalized: "stop" }, type: "finish" },
	];

	function installRetrying(input: {
		first: DispatchTarget;
		next?: DispatchTarget;
		nextError?: boolean;
	}) {
		const calls = { failed: [] as unknown[], next: 0, served: [] as unknown[] };
		const runtime = {
			failed: (payload: unknown) => calls.failed.push(payload),
			next: async () => {
				calls.next += 1;
				if (input.nextError) throw new Error("next must not be called");
				return input.next;
			},
			prepare: async () => input.first,
			served: (payload: unknown) => calls.served.push(payload),
		};
		(globalThis as Record<symbol, unknown>)[DISPATCH_GLOBAL] = runtime;
		return calls;
	}

	async function run(api: ReturnType<typeof model>["api"], request: never) {
		const body = await Effect.runPromise(api.protocol.body.from(request));
		const prepared = await Effect.runPromise(
			api.transport.prepare({
				auth: undefined,
				body,
				encodeBody: (value: unknown) => JSON.stringify(value),
				endpoint: api.endpoint,
				middleware: () => {},
				request,
				webSocket: undefined,
			} as never),
		);
		const execution = await runExecute(
			api.transport.execute(prepared, request, { http: {} } as never, {}),
		);
		return execution.frames;
	}

	function failing(target: DispatchTarget, error: Error) {
		(
			target.model.route as unknown as { streamPrepared: () => unknown }
		).streamPrepared = () => Stream.fail(error as never);
	}

	function streaming(target: DispatchTarget, values: unknown[]) {
		(
			target.model.route as unknown as { streamPrepared: () => unknown }
		).streamPrepared = () => Stream.fromIterable(values as never[]);
	}

	test("failover crosses protocols and parks only the failed target", async () => {
		const log: Log = [];
		const first = fakeTarget("chat", log);
		const second = fakeTarget("messages", log);
		failing(first, new Error("chat failed"));
		streaming(second, events);
		const calls = installRetrying({ first, next: second });
		const request = fakeCanonical({ [DISPATCH_HEADER]: "token" });

		const collected = Array.from(
			await Effect.runPromise(
				Stream.runCollect(await run(model("grant-row", {}).api, request)),
			),
		);
		expect(collected).toEqual(events as never[]);
		expect(calls.next).toBe(1);
		expect(calls.failed).toHaveLength(1);
		expect(
			(calls.failed[0] as { target: DispatchTarget }).target.route.modelID,
		).toBe("chat");
		expect(calls.served).toHaveLength(1);
		expect(
			(calls.served[0] as { target: DispatchTarget }).target.route.modelID,
		).toBe("messages");
	});

	test("a finish followed by a late failure fails without retrying", async () => {
		const log: Log = [];
		const first = fakeTarget("chat", log);
		(
			first.model.route as unknown as { streamPrepared: () => unknown }
		).streamPrepared = () =>
			Stream.concat(
				Stream.make({
					reason: { normalized: "stop" },
					type: "finish",
				} as never),
				Stream.fail(new Error("late failure") as never),
			);
		const calls = installRetrying({
			first,
			next: fakeTarget("messages", log),
			nextError: true,
		});
		const request = fakeCanonical({ [DISPATCH_HEADER]: "token" });

		await expect(
			Effect.runPromise(
				Stream.runCollect(await run(model("grant-row", {}).api, request)),
			),
		).rejects.toThrow(/late failure/);
		expect(calls.next).toBe(0);
		expect(calls.failed).toHaveLength(0);
		expect(calls.served).toHaveLength(0);
	});

	test("no retry after content has streamed", async () => {
		const log: Log = [];
		const first = fakeTarget("chat", log);
		(
			first.model.route as unknown as { streamPrepared: () => unknown }
		).streamPrepared = () =>
			Stream.concat(
				Stream.make({ id: "t1", text: "partial", type: "text-delta" } as never),
				Stream.fail(new Error("after content") as never),
			);
		const calls = installRetrying({
			first,
			next: fakeTarget("messages", log),
			nextError: true,
		});
		const request = fakeCanonical({ [DISPATCH_HEADER]: "token" });

		await expect(
			Effect.runPromise(
				Stream.runCollect(await run(model("grant-row", {}).api, request)),
			),
		).rejects.toThrow(/after content/);
		expect(calls.next).toBe(0);
		// The dispatcher cannot retry after content; the HTTP response hook owns
		// parking the failed credential in that case.
		expect(calls.failed).toHaveLength(0);
	});

	test("a token with no next target surfaces the failure", async () => {
		const log: Log = [];
		const first = fakeTarget("chat", log);
		failing(first, new Error("nothing else"));
		const calls = installRetrying({ first });
		const request = fakeCanonical({ [DISPATCH_HEADER]: "token" });

		await expect(
			Effect.runPromise(
				Stream.runCollect(await run(model("grant-row", {}).api, request)),
			),
		).rejects.toThrow(/nothing else/);
		expect(calls.next).toBe(1);
		expect(calls.served).toHaveLength(0);
	});

	test("failover rewrites the request onto the next target model before body.from", async () => {
		// Anthropic-compatible body.from reads request.model.route; the
		// canonical 2.7.0 request carries the dispatch proxy model, which has no
		// target route. The next target's request must be rewritten first.
		const log: Log = [];
		const first = fakeTarget("chat", log);
		failing(first, new Error("chat failed"));
		const anthropic = (await import(
			"@opencode/ai/providers/anthropic-compatible"
		)) as unknown as {
			model: (
				id: string,
				settings: Record<string, unknown>,
			) => {
				route: Record<string, unknown>;
			};
		};
		const real = anthropic.model("claude-sonnet-4-5", {
			apiKey: "k",
			baseURL: "https://anthropic.invalid/v1",
		});
		let seenRequest: { model?: { route?: unknown } } | undefined;
		// Keep the real LanguageModel instance (2.2.5 LLMRequest validates
		// `instanceof LanguageModel`) while stubbing only the network stream.
		const adapted = Object.assign(
			Object.create(Object.getPrototypeOf(real)),
			real,
			{
				route: {
					...real.route,
					streamPrepared: (
						_prepared: unknown,
						request: { model?: { route?: unknown } },
					) => {
						seenRequest = request;
						return Stream.fromIterable(events as never[]);
					},
				},
			},
		);
		const dispatch = model("grant-row", {});
		const canonical = {
			...(fakeCanonical({ [DISPATCH_HEADER]: "token" }) as unknown as Record<
				string,
				unknown
			>),
			model: dispatch,
		} as never;
		const second = {
			...fakeTarget("messages", log),
			model: adapted,
			request: canonical,
		} as unknown as DispatchTarget;
		const calls = installRetrying({ first, next: second });

		const collected = Array.from(
			await Effect.runPromise(
				Stream.runCollect(await run(dispatch.api, canonical)),
			),
		);
		expect(collected).toEqual(events as never[]);
		expect(calls.next).toBe(1);
		expect(seenRequest?.model?.route).toBeDefined();
		expect((canonical as { model?: unknown }).model).toBe(dispatch);
	});
});

describe("proxy patching and compaction", () => {
	test("with keeps the dispatch behavior and compact delegates", async () => {
		const log: Log = [];
		const target = fakeTarget("a", log);
		installRuntime(() => target);
		const dispatch = model("grant-row", {});
		const patched = dispatch.api.with({ baseURL: "https://example.invalid" });

		expect(patched.baseURL).toBe("https://example.invalid");
		expect(patched.protocol).toBe(dispatch.api.protocol);
		expect(patched.transport).toBe(dispatch.api.transport);

		const request = fakeCanonical({ [DISPATCH_HEADER]: "token" });
		await Effect.runPromise(patched.protocol.body.from(request));
		expect(log.find((entry) => entry[0] === "body")?.[1]).toBe("a");

		// The target route owns the compaction operation; the proxy forwards to
		// the same target it just built for this request.
		await Effect.runPromise(
			(patched.compact as { endpoint: (value: unknown) => unknown }).endpoint(
				request,
			) as never,
		);
		expect(log.find((entry) => entry[0] === "compact")?.[1]).toBe("a");
	});
});
