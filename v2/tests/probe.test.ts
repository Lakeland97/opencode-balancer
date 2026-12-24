import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Context } from "@opencode/plugin/promise/plugin";

import {
	getAccount,
	readLimitedReason,
	readLimitedUntil,
	saveAccount,
} from "../core/accounts";
import { migrate } from "../core/schema";
import { invalidateCatalog } from "../server/connectors";
import { scanLimitedCredentials } from "../server/probe";
import { invalidateRemoteModels } from "../server/remote-models";
import { markRateLimited } from "../server/request-state";
import { resetRouteMemory } from "../server/route-memory";

const OPENAI = "@opencode/ai/providers/openai-compatible";
const ANTHROPIC = "@opencode/ai/providers/anthropic-compatible";
const FAMILY = "deepseek-v4.1-flash";

const originalFetch = globalThis.fetch;

function freshDb() {
	const db = new Database(":memory:");
	migrate(db);
	return db;
}

function model(
	providerID: string,
	options: { baseURL?: string; package?: string } = {},
) {
	return {
		enabled: true,
		limit: { context: 200_000, output: 4096 },
		modelID: FAMILY,
		name: "DeepSeek V4.1 Flash",
		package: options.package ?? OPENAI,
		providerID,
		settings: {
			baseURL: options.baseURL ?? `https://${providerID}.invalid/v1`,
		},
		type: "chat",
	};
}

function ctxWith(models: ReturnType<typeof model>[]) {
	return {
		model: { list: async () => ({ data: models }) },
	} as unknown as Context;
}

function completion() {
	return new Response(
		JSON.stringify({
			choices: [{ message: { content: "pong", role: "assistant" } }],
		}),
		{ headers: { "content-type": "application/json" }, status: 200 },
	);
}

function anthropicCompletion() {
	return new Response(
		JSON.stringify({
			content: [{ text: "pong", type: "text" }],
			id: "msg_1",
			role: "assistant",
			type: "message",
		}),
		{ headers: { "content-type": "application/json" }, status: 200 },
	);
}

function stubFetch(answer: (request: Request) => Response | Promise<Response>) {
	const calls: Request[] = [];
	const fetchImpl = (async (input: Request | URL | string) => {
		const request = input instanceof Request ? input : new Request(input);
		calls.push(request.clone());
		return answer(request);
	}) as unknown as typeof fetch;
	return { calls, fetch: fetchImpl };
}

beforeEach(() => {
	resetRouteMemory();
	invalidateCatalog();
	invalidateRemoteModels();
	// Catalogue discovery runs in the background on the global fetch; keep it
	// off the real network while these cases inject the probe fetch.
	globalThis.fetch = (async () =>
		new Response("unavailable", { status: 404 })) as unknown as typeof fetch;
});

afterEach(() => {
	globalThis.fetch = originalFetch;
});

describe("checking limited credentials", () => {
	test("probes every limited credential once and skips healthy ones", async () => {
		const db = freshDb();
		saveAccount(db, "p1", "a", { key: "sk-1", type: "api" });
		saveAccount(db, "p1", "b", { key: "sk-healthy", type: "api" });
		saveAccount(db, "p2", "a", { key: "sk-2", type: "api" });
		markRateLimited(db, "p1", "a", 60_000, "HTTP 429 Too Many Requests");
		markRateLimited(db, "p2", "a", 60_000, "HTTP 429 Too Many Requests");
		const fetched = stubFetch(completion);
		const ctx = ctxWith([model("p1"), model("p2")]);

		const result = await scanLimitedCredentials({
			ctx,
			db,
			fetch: fetched.fetch,
		});

		// One request per limited credential, and none for the healthy one.
		expect(fetched.calls).toHaveLength(2);
		const auth = fetched.calls.map(
			(request) => request.headers.get("authorization") ?? "",
		);
		expect(auth.sort()).toEqual(["Bearer sk-1", "Bearer sk-2"]);
		expect(auth).not.toContain("Bearer sk-healthy");
		expect(fetched.calls.map((request) => request.url).sort()).toEqual([
			"https://p1.invalid/v1/chat/completions",
			"https://p2.invalid/v1/chat/completions",
		]);

		expect(result.probed).toBe(2);
		expect(result.cleared).toHaveLength(2);
		expect(result.cleared.map((entry) => entry.alias)).toEqual(["a", "a"]);
		expect(result.families).toContain(FAMILY);
		for (const request of fetched.calls) {
			const body = (await request.clone().json()) as {
				max_tokens: number;
				messages: { content: string; role: string }[];
				model: string;
				stream: boolean;
			};
			expect(body.model).toBe(FAMILY);
			expect(body.max_tokens).toBe(1);
			expect(body.stream).toBe(false);
			expect(body.messages).toEqual([{ content: "ping", role: "user" }]);
		}

		// The proper helper cleared the park and the extra park facts with it,
		// without claiming the credential served a real request.
		for (const [providerID, alias] of [
			["p1", "a"],
			["p2", "a"],
		] as const) {
			const account = getAccount(db, providerID, alias);
			expect(account?.rateLimitedUntil).toBeUndefined();
			expect(account?.lastUsedAt).toBeUndefined();
			expect(readLimitedReason(db, providerID, alias)).toBeUndefined();
			expect(readLimitedUntil(db, providerID, alias)).toBeUndefined();
		}
		const healthy = getAccount(db, "p1", "b");
		expect(healthy?.rateLimitedUntil).toBeUndefined();
	});

	test("only a valid completion clears the park", async () => {
		const db = freshDb();
		saveAccount(db, "p1", "server-error", { key: "sk-500", type: "api" });
		saveAccount(db, "p1", "unreadable", { key: "sk-html", type: "api" });
		saveAccount(db, "p1", "not-completion", { key: "sk-json", type: "api" });
		saveAccount(db, "p1", "refusal", { key: "sk-refused", type: "api" });
		saveAccount(db, "p1", "valid", { key: "sk-valid", type: "api" });
		for (const alias of [
			"server-error",
			"unreadable",
			"not-completion",
			"refusal",
			"valid",
		]) {
			markRateLimited(db, "p1", alias, 60_000, "HTTP 429 Too Many Requests");
		}
		const fetched = stubFetch((request) => {
			const key = request.headers.get("authorization");
			if (key === "Bearer sk-500") return new Response(null, { status: 500 });
			if (key === "Bearer sk-html")
				return new Response("<html>gateway</html>", { status: 200 });
			if (key === "Bearer sk-json")
				return new Response(JSON.stringify({ choices: "not-an-array" }), {
					headers: { "content-type": "application/json" },
					status: 200,
				});
			if (key === "Bearer sk-refused")
				return new Response(JSON.stringify({ error: { message: "denied" } }), {
					headers: { "content-type": "application/json" },
					status: 200,
				});
			return completion();
		});

		const result = await scanLimitedCredentials({
			ctx: ctxWith([model("p1")]),
			db,
			fetch: fetched.fetch,
		});

		expect(result.cleared).toEqual([{ alias: "valid", providerID: "p1" }]);
		expect(result.outcomes.filter((entry) => entry.ok === false)).toHaveLength(
			4,
		);
		for (const alias of [
			"server-error",
			"unreadable",
			"not-completion",
			"refusal",
		]) {
			expect(getAccount(db, "p1", alias)?.rateLimitedUntil).toBeDefined();
			expect(readLimitedReason(db, "p1", alias)).toBe(
				"HTTP 429 Too Many Requests",
			);
		}
		expect(getAccount(db, "p1", "valid")?.rateLimitedUntil).toBeUndefined();
	});

	test("a thrown request or a missing route does not abort the scan", async () => {
		const db = freshDb();
		saveAccount(db, "p1", "a", { key: "sk-throw", type: "api" });
		saveAccount(db, "p1", "b", { key: "sk-ok", type: "api" });
		saveAccount(db, "orphan", "a", { key: "sk-orphan", type: "api" });
		markRateLimited(db, "p1", "a", 60_000, "quota");
		markRateLimited(db, "p1", "b", 60_000, "quota");
		markRateLimited(db, "orphan", "a", 60_000, "quota");
		const fetched = stubFetch((request) => {
			if (request.headers.get("authorization") === "Bearer sk-throw") {
				throw new Error("connection reset");
			}
			return completion();
		});

		const result = await scanLimitedCredentials({
			ctx: ctxWith([model("p1")]),
			db,
			fetch: fetched.fetch,
		});

		expect(fetched.calls).toHaveLength(2);
		expect(result.probed).toBe(2);
		expect(result.skipped).toBe(1);
		expect(result.cleared).toEqual([{ alias: "b", providerID: "p1" }]);
		expect(getAccount(db, "p1", "a")?.rateLimitedUntil).toBeDefined();
		expect(getAccount(db, "p1", "b")?.rateLimitedUntil).toBeUndefined();
		expect(getAccount(db, "orphan", "a")?.rateLimitedUntil).toBeDefined();
		const failed = result.outcomes.find(
			(entry) => entry.providerID === "p1" && entry.alias === "a",
		);
		expect(failed?.ok).toBe(false);
		if (failed && !failed.ok) expect(failed.reason).toContain("connection");
	});

	test("an anthropic-compatible credential is probed on /messages", async () => {
		const db = freshDb();
		saveAccount(db, "p1", "a", { key: "sk-ant", type: "api" });
		markRateLimited(db, "p1", "a", 60_000, "HTTP 429 Too Many Requests");
		const fetched = stubFetch(anthropicCompletion);

		const result = await scanLimitedCredentials({
			ctx: ctxWith([model("p1", { package: ANTHROPIC })]),
			db,
			fetch: fetched.fetch,
		});

		expect(result.cleared).toEqual([{ alias: "a", providerID: "p1" }]);
		expect(fetched.calls).toHaveLength(1);
		const request = fetched.calls[0]!;
		expect(request.url).toBe("https://p1.invalid/v1/messages");
		expect(request.headers.get("x-api-key")).toBe("sk-ant");
		expect(request.headers.get("anthropic-version")).toBe("2023-06-01");
		const body = (await request.clone().json()) as {
			max_tokens: number;
			messages: { content: string; role: string }[];
			model: string;
		};
		expect(body).toEqual({
			max_tokens: 1,
			messages: [{ content: "ping", role: "user" }],
			model: FAMILY,
		});
	});

	test("no limited credential means no probe and no catalogue read", async () => {
		const db = freshDb();
		saveAccount(db, "p1", "a", { key: "sk-1", type: "api" });
		let listed = 0;
		const ctx = {
			model: {
				list: async () => {
					listed += 1;
					return { data: [model("p1")] };
				},
			},
		} as unknown as Context;
		const fetched = stubFetch(completion);

		const result = await scanLimitedCredentials({
			ctx,
			db,
			fetch: fetched.fetch,
		});

		expect(result).toEqual({
			cleared: [],
			families: [],
			outcomes: [],
			probed: 0,
			skipped: 0,
		});
		expect(fetched.calls).toHaveLength(0);
		expect(listed).toBe(0);
	});
});
