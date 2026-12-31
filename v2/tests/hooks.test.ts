import { Database } from "bun:sqlite";
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	setSystemTime,
	test,
} from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Context } from "@opencode/plugin/promise/plugin";
import { Effect } from "effect";

import {
	getAccount,
	orderedAccounts,
	readLimitedReason,
	readLimitedUntil,
	saveAccount,
	setAccountEnabled,
	setAccountFreeOnly,
	setActiveAccount,
} from "../core/accounts";
import { saveChain } from "../core/chains";
import {
	readCompactPromptTokens,
	requestBudget,
	setActiveTurnTrim,
	setBuffer,
	setBufferEnforcement,
	setContextKeep,
	setContextMode,
	setLimit,
	setModelLimit,
	setToolResultCollapse,
} from "../core/context";
import { listEvents } from "../core/events";
import { setBalancingEnabled } from "../core/priority";
import { setRebalance, setRebalanceAuto } from "../core/rebalance";
import { migrate } from "../core/schema";
import { now } from "../core/time";
import { invalidateCatalog } from "../server/connectors";
import { registerDispatch } from "../server/dispatch";
import { model as dispatchProviderModel } from "../server/dispatch-provider";
import {
	DISPATCH_GLOBAL,
	DISPATCH_HEADER,
	DISPATCH_KIND_HEADER,
	type DispatchRuntime,
	type DispatchTarget,
} from "../server/dispatch-spec";
import {
	balancerTargetsFor,
	forgetRoutingMemory,
	nextRebalanceAt,
	ontoTarget,
	registerHooks,
	wireTrimFor,
} from "../server/hooks";
import { clearLog, readLog } from "../server/log";
import { noteModelUnavailable } from "../server/model-availability";
import { setInternetProbe } from "../server/reachability";
import { markRateLimited } from "../server/request-state";
import { createRollingHook } from "../server/rolling";
import {
	noteServed,
	noteSessionTokens,
	servedEntries,
	servedFor,
	servedForSession,
} from "../server/route-memory";
import { registerBalancerRpc } from "../server/rpc";
import { createToolArtifactStore } from "../server/tool-artifacts";
import { usePinFor } from "../server/use-pin";
import { writeUse, writeUseWithAuthority } from "../server/writes";

const PROVIDER = "anthropic";
const MODEL = { id: "claude-test", providerID: PROVIDER };
const PACKAGE = "@opencode/ai/providers/openai-compatible";
const BALANCER = { id: "deepseek-v4.1-flash", providerID: "balancer" };

type HookCallback = (event: Record<string, unknown>) => unknown;

function freshDb() {
	const db = new Database(":memory:");
	migrate(db);
	return db;
}

const apiAuth = (key: string) => ({ key, type: "api" as const });

// Routing memory is the client's and outlives a case, so each test starts from
// an untouched order: one case's failover must not be the next one's start.
beforeEach(() => {
	forgetRoutingMemory();
	// Each case starts on the real probe's default; the offline cases replace it.
	setInternetProbe();
});

async function setup() {
	const db = freshDb();
	const registry: Record<string, HookCallback> = {};
	const ctx = {
		session: {
			hook: async (name: string, callback: HookCallback) => {
				registry[name] = callback;
				return { dispose: async () => {} };
			},
		},
	};

	await registerHooks({ ctx: ctx as unknown as Context, db });
	return { db, registry };
}

function requestEvent(sessionID: string, request: Request) {
	return {
		agent: "build",
		kind: "chat",
		model: MODEL,
		request,
		sessionID,
	};
}

function newRequest() {
	return new Request("https://api.example.test/v1/messages", {
		headers: { authorization: "Bearer native" },
		method: "POST",
	});
}

function retryEvent(sessionID: string, decision: Record<string, unknown>) {
	return {
		agent: "build",
		attempt: 1,
		decision,
		error: { status: 429 },
		model: MODEL,
		sessionID,
	};
}

describe("http.request hook", () => {
	test("injects the active account's api key into the authorization header", async () => {
		const { db, registry } = await setup();
		saveAccount(db, PROVIDER, "primary", apiAuth("sk-primary"));

		const event = requestEvent("request-active", newRequest());
		await registry["http.request"](event);

		expect(event.request.headers.get("authorization")).toBe(
			"Bearer sk-primary",
		);
	});

	test("injects the alternative account's key when the active account is rate limited", async () => {
		const { db, registry } = await setup();
		saveAccount(db, PROVIDER, "primary", apiAuth("sk-primary"));
		saveAccount(db, PROVIDER, "backup", apiAuth("sk-backup"));
		setActiveAccount(db, PROVIDER, "primary");
		markRateLimited(db, PROVIDER, "primary");

		const event = requestEvent("request-failover", newRequest());
		await registry["http.request"](event);

		expect(event.request.headers.get("authorization")).toBe("Bearer sk-backup");
	});

	test("a compaction request's instruction sets the reserve's floor", async () => {
		const { db, registry } = await setup();
		// Before anything is watched, the floor is the figure measured from the
		// host's own prompt.
		expect(readCompactPromptTokens(db)).toBe(1_000);

		const event = {
			...requestEvent(
				"compact-measure",
				new Request("https://api.example.test/v1/messages", {
					body: JSON.stringify({
						messages: [{ content: "x".repeat(8_000), role: "user" }],
					}),
					headers: { "content-type": "application/json" },
					method: "POST",
				}),
			),
			kind: "compaction",
		};
		await registry["http.request"](event);

		// This hook is the only place the figure is learned: the size of the
		// instruction the summary request carries, rounded to a thousand.
		expect(readCompactPromptTokens(db)).toBe(2_000);
	});

	test("an ordinary request is not measured", async () => {
		const { db, registry } = await setup();
		const request = new Request("https://api.example.test/v1/messages", {
			body: JSON.stringify({
				messages: [{ content: "x".repeat(8_000), role: "user" }],
			}),
			headers: { "content-type": "application/json" },
			method: "POST",
		});
		await registry["http.request"](requestEvent("not-a-compaction", request));

		expect(readCompactPromptTokens(db)).toBe(1_000);
	});
});

describe("http.response hook", () => {
	test("marks the tracked account rate limited on 429", async () => {
		const { db, registry } = await setup();
		saveAccount(db, PROVIDER, "primary", apiAuth("sk-primary"));

		const request = newRequest();
		const event = requestEvent("response-429", request);
		await registry["http.request"](event);

		const before = now();
		await registry["http.response"]({
			...event,
			response: new Response(null, { status: 429 }),
		});

		const account = getAccount(db, PROVIDER, "primary");
		expect(account?.rateLimitedUntil).toBeGreaterThan(before);
		expect(account?.failures).toBe(1);
	});

	test("a refusal that names its reset leaves the instant for the panel", async () => {
		const { db, registry } = await setup();
		saveAccount(db, PROVIDER, "primary", apiAuth("sk-primary"));
		setBalancingEnabled(db, true);

		const event = requestEvent("response-quota", newRequest());
		await registry["http.request"](event);
		const at = now();
		// The host's typed quota error carries the words; they are what the panel
		// turns into a time, and this is the hook where they first arrive.
		await registry.retry({
			...retryEvent("response-quota", { delay: 1_000, retry: false }),
			error: {
				message: "usage limit reached; resets in 12d 23h",
				retryAfterMs: 60_000,
			},
		});

		expect(readLimitedUntil(db, PROVIDER, "primary")).toBeGreaterThan(
			at + 12 * 24 * 60 * 60_000,
		);
		expect(readLimitedReason(db, PROVIDER, "primary")).toContain("12d");
	});

	test("leaves accounts untouched on 200", async () => {
		const { db, registry } = await setup();
		saveAccount(db, PROVIDER, "primary", apiAuth("sk-primary"));

		const event = requestEvent("response-200", newRequest());
		await registry["http.request"](event);
		await registry["http.response"]({
			...event,
			response: new Response(null, { status: 200 }),
		});

		const account = getAccount(db, PROVIDER, "primary");
		expect(account?.rateLimitedUntil).toBeUndefined();
		expect(account?.failures).toBe(0);
	});
});

describe("retry hook", () => {
	test("retries immediately on 429 when balancing is on and an alternative exists", async () => {
		const { db, registry } = await setup();
		saveAccount(db, PROVIDER, "primary", apiAuth("sk-primary"));
		saveAccount(db, PROVIDER, "backup", apiAuth("sk-backup"));
		setActiveAccount(db, PROVIDER, "primary");
		setBalancingEnabled(db, true);

		await registry["http.request"](
			requestEvent("retry-failover", newRequest()),
		);

		const event = retryEvent("retry-failover", { delay: 1_500, retry: false });
		await registry.retry(event);

		expect(event.decision).toEqual({ delay: 0, retry: true });
	});

	test("a billing refusal the host wrapped as a bad request still fails over", async () => {
		const { db, registry } = await setup();
		saveAccount(db, PROVIDER, "primary", apiAuth("sk-primary"));
		saveAccount(db, PROVIDER, "backup", apiAuth("sk-backup"));
		setActiveAccount(db, PROVIDER, "primary");
		setBalancingEnabled(db, true);

		await registry["http.request"](requestEvent("retry-billing", newRequest()));

		// The host has no specific mapping for this refusal, so it raises
		// `AI.Error.InvalidRequest` with a 400 and the provider's own words. The
		// wrapper used to be read as "the request's fault", which handed the spent
		// account's refusal to the session while a working one sat beside it.
		const event = {
			...retryEvent("retry-billing", { delay: 1_000, retry: false }),
			error: {
				message:
					"You have insufficient credits to make this request. Please purchase more credits to continue using the service.",
				name: "InvalidRequest",
				status: 400,
			},
		};
		await registry.retry(event);

		expect(event.decision).toEqual({ delay: 0, retry: true });
		expect(readLimitedReason(db, PROVIDER, "primary")).toContain(
			"insufficient credits",
		);
	});

	test("a failure the host does not put into words still says why", async () => {
		const { db, registry } = await setup();
		saveAccount(db, PROVIDER, "primary", apiAuth("sk-primary"));
		saveAccount(db, PROVIDER, "backup", apiAuth("sk-backup"));
		setActiveAccount(db, PROVIDER, "primary");
		setBalancingEnabled(db, true);

		await registry["http.request"](requestEvent("retry-silent", newRequest()));
		// The host raised a typed error with a status but no text of its own,
		// so the status is the only evidence the panel can be given.
		await registry.retry(retryEvent("retry-silent", {}));

		expect(readLimitedReason(db, PROVIDER, "primary")).toBe("HTTP 429");
	});

	test("leaves the decision unchanged when no alternative account exists", async () => {
		const { db, registry } = await setup();
		saveAccount(db, PROVIDER, "primary", apiAuth("sk-primary"));
		setBalancingEnabled(db, true);

		await registry["http.request"](
			requestEvent("retry-no-alternative", newRequest()),
		);

		const decision = { delay: 2_500, retry: false };
		const event = retryEvent("retry-no-alternative", decision);
		await registry.retry(event);

		expect(event.decision).toEqual({ delay: 2_500, retry: false });
	});

	test("a refusal nothing else can answer ends the host's retries", async () => {
		const { db, registry } = await setup();
		saveAccount(db, PROVIDER, "primary", apiAuth("sk-primary"));
		setBalancingEnabled(db, true);

		await registry["http.request"](requestEvent("retry-settled", newRequest()));

		// The host treats a 429 as worth retrying and will ask again every half
		// second or so. Nothing else can answer this row, so every one of those
		// asks costs a real refusal from the provider: a spent account produced
		// a hundred of them in a minute. The decision is settled here instead, so
		// the turn ends once with the provider's own words.
		const event = retryEvent("retry-settled", { delay: 500, retry: true });
		await registry.retry(event);

		expect(event.decision).toEqual({ delay: 500, retry: false });
	});
	test("leaves the decision unchanged when balancing is off", async () => {
		const { db, registry } = await setup();
		saveAccount(db, PROVIDER, "primary", apiAuth("sk-primary"));
		saveAccount(db, PROVIDER, "backup", apiAuth("sk-backup"));
		setActiveAccount(db, PROVIDER, "primary");
		setBalancingEnabled(db, false);

		await registry["http.request"](
			requestEvent("retry-balancing-off", newRequest()),
		);

		const decision = { delay: 3_000, retry: false };
		const event = retryEvent("retry-balancing-off", decision);
		await registry.retry(event);

		expect(event.decision).toEqual({ delay: 3_000, retry: false });
	});

	test("the host's attempt count is not what decides whether to fail over", async () => {
		const { db, registry } = await setup();
		saveAccount(db, PROVIDER, "primary", apiAuth("sk-primary"));
		saveAccount(db, PROVIDER, "backup", apiAuth("sk-backup"));
		setActiveAccount(db, PROVIDER, "primary");
		setBalancingEnabled(db, true);

		await registry["http.request"](
			requestEvent("retry-late-attempt", newRequest()),
		);

		// The host's counter climbs for the life of the session and the balancer
		// never resets it, so it must not be what turns failover off. What counts
		// is how many targets this session has tried since its last answer.
		const event = {
			...retryEvent("retry-late-attempt", { delay: 1_500, retry: false }),
			attempt: 99,
		};
		await registry.retry(event);

		expect(event.decision).toEqual({ delay: 0, retry: true });
	});

	test("a failure handed to the session is written down, with the branch that did it", async () => {
		const { db, registry } = await setup();
		// One account, so there is nowhere to move to and the failure is the
		// session's. That reason used to live only in the plugin's memory, which
		// a reload wipes; it is now in the store, where it outlives the run.
		saveAccount(db, PROVIDER, "primary", apiAuth("sk-primary"));
		setBalancingEnabled(db, true);

		await registry["http.request"](
			requestEvent("retry-recorded", newRequest()),
		);
		await registry.retry(retryEvent("retry-recorded", {}));

		const recorded = listEvents(db).find(
			(entry) => entry.type === "error_reached_session",
		);
		expect(recorded?.metadata.branch).toBe("no alternative");
		expect(recorded?.providerID).toBe(PROVIDER);
		expect(recorded?.alias).toBe("primary");
	});
});

describe("the session's target", () => {
	async function routedSetup() {
		const db = freshDb();
		const registry: Record<string, HookCallback> = {};
		const ctx = {
			model: {
				list: async () => ({
					data: [
						{
							enabled: true,
							limit: { context: 200_000, output: 4096 },
							modelID: "deepseek-v4.1-flash",
							name: "DeepSeek V4.1 Flash",
							package: PACKAGE,
							providerID: "p1",
							settings: { baseURL: "https://p1.invalid/v1" },
							type: "chat",
						},
					],
				}),
			},
			session: {
				hook: async (name: string, callback: HookCallback) => {
					registry[name] = callback;
					return { dispose: async () => {} };
				},
			},
		};
		saveAccount(db, "p1", "a", apiAuth("sk-1"));
		invalidateCatalog();
		await registerHooks({ ctx: ctx as unknown as Context, db });
		return { db, registry };
	}

	async function twoTargetsSetup() {
		const db = freshDb();
		const registry: Record<string, HookCallback> = {};
		const offered = (providerID: string, baseURL: string) => ({
			enabled: true,
			limit: { context: 1_000_000, output: 4096 },
			modelID: "deepseek-v4.1-flash",
			name: "DeepSeek V4.1 Flash",
			package: PACKAGE,
			providerID,
			settings: { baseURL },
			type: "chat",
		});
		const ctx = {
			model: {
				list: async () => ({
					data: [
						offered("p1", "https://p1.invalid/v1"),
						offered("p2", "https://p2.invalid/v1"),
					],
				}),
			},
			session: {
				hook: async (name: string, callback: HookCallback) => {
					registry[name] = callback;
					return { dispose: async () => {} };
				},
			},
		};
		saveAccount(db, "p1", "a", apiAuth("sk-1"));
		saveAccount(db, "p2", "a", apiAuth("sk-2"));
		invalidateCatalog();
		await registerHooks({ ctx: ctx as unknown as Context, db });
		return { db, registry };
	}

	async function threeTargetsSetup() {
		const db = freshDb();
		const registry: Record<string, HookCallback> = {};
		const offered = (providerID: string, baseURL: string) => ({
			enabled: true,
			limit: { context: 1_000_000, output: 4096 },
			modelID: "deepseek-v4.1-flash",
			name: "DeepSeek V4.1 Flash",
			package: PACKAGE,
			providerID,
			settings: { baseURL },
			type: "chat",
		});
		const ctx = {
			model: {
				list: async () => ({
					data: [
						offered("p1", "https://p1.invalid/v1"),
						offered("p2", "https://p2.invalid/v1"),
						offered("p3", "https://p3.invalid/v1"),
					],
				}),
			},
			session: {
				hook: async (name: string, callback: HookCallback) => {
					registry[name] = callback;
					return { dispose: async () => {} };
				},
			},
		};
		saveAccount(db, "p1", "a", apiAuth("sk-1"));
		saveAccount(db, "p2", "a", apiAuth("sk-2"));
		saveAccount(db, "p3", "a", apiAuth("sk-3"));
		invalidateCatalog();
		await registerHooks({ ctx: ctx as unknown as Context, db });
		return { db, registry };
	}

	test("a conversation larger than every window still sends somewhere", async () => {
		const { db, registry } = await routedSetup();
		// The only target publishes 200k and the conversation is past it. Every
		// rung that respects windows declines, and the request used to stay on
		// `balancer.invalid` — which does not resolve, so the host reported a
		// network error and re-sent four times. One attempt the provider can
		// refuse in its own words is strictly more useful than that.
		noteSessionTokens(db, "big-1", 900_000);
		const event = {
			agent: "build",
			headers: {} as Record<string, string>,
			kind: "chat",
			model: BALANCER,
			sessionID: "big-1",
		};
		await registry["model.request"](event);
		expect((event as { baseURL?: string }).baseURL).toBe(
			"https://p1.invalid/v1",
		);
	});

	test("a routed call records the row and the window it went through", async () => {
		const { db, registry } = await routedSetup();
		await registry["model.request"]({
			agent: "build",
			headers: {} as Record<string, string>,
			kind: "chat",
			model: BALANCER,
			sessionID: "routed-1",
		});

		// This is what the compaction watcher measures against: the row decides
		// which per-model share applies, and the window is the ceiling the share
		// is clamped by.
		expect(balancerTargetsFor(db, "routed-1")).toEqual([
			{
				context: 200_000,
				familyKey: "deepseek-v4.1-flash",
				modelID: "deepseek-v4.1-flash",
				package: PACKAGE,
				providerID: "p1",
			},
		]);
	});

	test("a pick heads the row while it can serve", async () => {
		const { db, registry } = await twoTargetsSetup();
		const send = async (sessionID: string) => {
			const event = {
				agent: "build",
				headers: {} as Record<string, string>,
				kind: "chat",
				model: BALANCER,
				sessionID,
			};
			await registry["model.request"](event);
			return (event as { baseURL?: string }).baseURL;
		};

		// No memory yet: the row starts where its order starts.
		expect(await send("pick-1")).toBe("https://p1.invalid/v1");

		// p1 answered last, so the sticky note now names p1. The pick says p2,
		// and it must outrank that note.
		expect(usePinFor(db)).toBeUndefined();
		writeUse(db, { alias: "a", providerID: "p2" });
		expect(await send("pick-2")).toBe("https://p2.invalid/v1");
		// The pick is row-global and consumed per session: pick-1 is a known
		// session of this row and has not made its request yet, so the pin stays
		// so pick-1 moves too. A repeated request from pick-2 still starts on p2.
		expect(usePinFor(db)?.providerID).toBe("p2");
		expect(await send("pick-2")).toBe("https://p2.invalid/v1");
		expect(await send("pick-3")).toBe("https://p2.invalid/v1");
		// pick-1's next request is the last known session's handover: the pin
		// clears and later requests follow the row's own memory.
		expect(await send("pick-1")).toBe("https://p2.invalid/v1");
		expect(usePinFor(db)).toBeUndefined();
		expect(await send("pick-1")).toBe("https://p2.invalid/v1");
	});

	test("the pick is one shot, and a refusal resumes at the true head", async () => {
		const { db, registry } = await threeTargetsSetup();
		const send = async (sessionID: string) => {
			const event = {
				agent: "build",
				headers: {} as Record<string, string>,
				kind: "chat",
				model: BALANCER,
				sessionID,
			};
			await registry["model.request"](event);
			return (event as { baseURL?: string }).baseURL;
		};
		const refuse = async (sessionID: string) => {
			await registry.retry({
				agent: "build",
				attempt: 1,
				decision: {},
				error: { message: "rate limited", status: 429 },
				model: BALANCER,
				sessionID,
			});
		};

		writeUse(db, { alias: "a", providerID: "p2" });
		// Starts on p2, not on the row's true head.
		expect(await send("wrap-1")).toBe("https://p2.invalid/v1");

		// p2 refuses. The pick was for that one request, so the failover walks
		// the row's own order from its true head.
		await refuse("wrap-1");
		expect(await send("wrap-2")).toBe("https://p1.invalid/v1");
	});

	test("a session that never routed here has nothing to compact", async () => {
		const { db } = await routedSetup();
		expect(balancerTargetsFor(db, "never-routed")).toEqual([]);
	});
});

describe("a pick made for one row", () => {
	/** Two rows, each with one provider; p1 and q1 are healthy. */
	async function twoRows() {
		const db = freshDb();
		const registry: Record<string, HookCallback> = {};
		const offered = (providerID: string, modelID: string) => ({
			enabled: true,
			limit: { context: 1_000_000, output: 4096 },
			modelID,
			name: modelID,
			package: PACKAGE,
			providerID,
			settings: { baseURL: `https://${providerID}.invalid/v1` },
			type: "chat",
		});
		const ctx = {
			model: {
				list: async () => ({
					data: [
						offered("p1", "alpha-1"),
						offered("p2", "alpha-1"),
						offered("q1", "beta-1"),
						// p2 also sells a model of its own, which is what an
						// adopted pick onto beta's row would use.
						offered("p2", "p2-extra-1"),
					],
				}),
			},
			session: {
				hook: async (name: string, callback: HookCallback) => {
					registry[name] = callback;
					return { dispose: async () => {} };
				},
			},
		};
		saveAccount(db, "p1", "a", apiAuth("sk-1"));
		saveAccount(db, "p2", "a", apiAuth("sk-2"));
		saveAccount(db, "q1", "a", apiAuth("sk-3"));
		invalidateCatalog();
		await registerHooks({ ctx: ctx as unknown as Context, db });
		return { db, registry };
	}

	test("a request on another row does not spend it", async () => {
		const { db, registry } = await twoRows();
		const send = async (modelID: string, sessionID: string) => {
			const event = {
				agent: "build",
				headers: {} as Record<string, string>,
				kind: "chat",
				model: { id: modelID, providerID: "balancer" },
				sessionID,
			};
			await registry["model.request"](event);
			return (event as { baseURL?: string }).baseURL;
		};

		// The pick names alpha's second provider. A conversation on beta goes out
		// first, which used to consume the pick for a model it was never about.
		writeUse(db, { alias: "a", providerID: "p2" });
		const url = await send("beta-1", "row-b");
		expect(url).toBe("https://q1.invalid/v1");
		expect(usePinFor(db)?.providerID).toBe("p2");

		// Alpha is still picked, so it starts on p2 rather than its head.
		expect(await send("alpha-1", "row-a")).toBe("https://p2.invalid/v1");
		// And that request is the one the pick was for.
		expect(usePinFor(db)).toBeUndefined();
	});

	test("a pick for a provider this row cannot start on is spent", async () => {
		const { db, registry } = await twoRows();
		const send = async (modelID: string, sessionID: string) => {
			const event = {
				agent: "build",
				headers: {} as Record<string, string>,
				kind: "chat",
				model: { id: modelID, providerID: "balancer" },
				sessionID,
			};
			await registry["model.request"](event);
			return (event as { baseURL?: string }).baseURL;
		};

		// A pick whose provider is switched off cannot serve the row it names, so
		// holding it would only leave a pending mark that never clears. The
		// request spends it and the row's own head answers.
		writeUse(db, { alias: "a", providerID: "p2" });
		setAccountEnabled(db, "p2", "a", false);
		expect(await send("alpha-1", "row-a")).toBe("https://p1.invalid/v1");
		expect(usePinFor(db)).toBeUndefined();
	});

	test("a pick whose credential was parked by a refusal is spent", async () => {
		const { db, registry } = await twoRows();
		const send = async (modelID: string, sessionID: string) => {
			const event = {
				agent: "build",
				headers: {} as Record<string, string>,
				kind: "chat",
				model: { id: modelID, providerID: "balancer" },
				sessionID,
			};
			await registry["model.request"](event);
			return (event as { baseURL?: string }).baseURL;
		};

		// A pick that an enabled, unparked credential cannot honour is held for
		// the request it was meant for. But once the provider has actually
		// refused — a spent balance, a revoked key — the pick has been answered,
		// and holding it leaves the row reading `pending` for days without moving.
		writeUse(db, { alias: "a", providerID: "p2" });
		markRateLimited(db, "p2", "a", 60_000, "insufficient credits");

		expect(await send("alpha-1", "row-a")).toBe("https://p1.invalid/v1");
		expect(usePinFor(db)).toBeUndefined();
	});
});

describe("a pick the active row cannot serve", () => {
	const offered = (
		providerID: string,
		modelID: string,
		context = 1_000_000,
	) => ({
		enabled: true,
		limit: { context, output: 4096 },
		modelID,
		name: modelID,
		package: PACKAGE,
		providerID,
		settings: { baseURL: `https://${providerID}.invalid/v1` },
		type: "chat",
	});

	async function setup(
		models: ReturnType<typeof offered>[],
		accounts: string[],
	) {
		const db = freshDb();
		const registry: Record<string, HookCallback> = {};
		const ctx = {
			model: { list: async () => ({ data: models }) },
			session: {
				hook: async (name: string, callback: HookCallback) => {
					registry[name] = callback;
					return { dispose: async () => {} };
				},
			},
		};
		for (const providerID of accounts) {
			saveAccount(db, providerID, "a", apiAuth(`sk-${providerID}`));
		}
		invalidateCatalog();
		await registerHooks({ ctx: ctx as unknown as Context, db });
		return { db, registry };
	}

	const request = (sessionID: string) => ({
		agent: "build",
		headers: {} as Record<string, string>,
		kind: "primary",
		model: { id: "alpha-1", providerID: "balancer" },
		sessionID,
	});

	test("a pick whose window cannot hold the conversation is discarded", async () => {
		const { db, registry } = await setup(
			[offered("p1", "alpha-1", 1_000_000), offered("p2", "alpha-1", 200_000)],
			["p1", "p2"],
		);
		writeUse(db, { alias: "a", providerID: "p2" });
		// The conversation is larger than p2 can hold, so routing walks past the
		// pick to p1. This request is the one the pick was waiting for; holding
		// the pin after it would leave p2 reading `pending` on every later turn
		// while no request could ever start there.
		noteSessionTokens(db, "window-pick", 250_000);

		const event = request("window-pick");
		await registry["model.request"](event);

		expect(event.headers.authorization).toBe("Bearer sk-p1");
		expect(usePinFor(db)).toBeUndefined();
	});

	test("rolling mode serves a 200k target for a measured 250k conversation that it will cut", async () => {
		const { db, registry } = await setup(
			[offered("p1", "alpha-1", 1_000_000), offered("p2", "alpha-1", 200_000)],
			["p1", "p2"],
		);
		setContextMode(db, "rolling");
		writeUse(db, { alias: "a", providerID: "p2" });
		noteSessionTokens(db, "rolling-pick", 250_000);

		const event = {
			...request("rolling-pick"),
			request: new Request("https://balancer.invalid/v1/messages", {
				body: JSON.stringify({ messages: [], model: "alpha-1" }),
				headers: { "content-type": "application/json" },
				method: "POST",
			}),
		};
		await registry["model.request"](event);
		expect(event.headers.authorization).toBe("Bearer sk-p2");
		expect(usePinFor(db)).toBeUndefined();

		// The HTTP hook must keep that route too: the measured size is still over
		// p2's window until the request is cut on the way out.
		await registry["http.request"](event);
		expect(event.request.url).toContain("https://p2.invalid/v1");
		expect(event.request.headers.get("authorization")).toBe("Bearer sk-p2");
	});

	test("rolling mode keeps an automatic row on its small-window head", async () => {
		const { db, registry } = await setup(
			[offered("p2", "alpha-1", 200_000), offered("p1", "alpha-1", 1_000_000)],
			["p2", "p1"],
		);
		setContextMode(db, "rolling");
		noteSessionTokens(db, "rolling-head", 250_000);

		const event = request("rolling-head");
		await registry["model.request"](event);

		expect(event.headers.authorization).toBe("Bearer sk-p2");
	});

	test("a pick whose target the row no longer offers is discarded", async () => {
		const { db, registry } = await setup(
			[offered("p1", "alpha-1")],
			["p1", "p2"],
		);
		// The stored row still names p2, but p2 no longer publishes the model, so
		// its target is `available: false`. The pick belongs to this row and the
		// row can never use it: it has to be discarded here rather than held
		// forever with `pending` set.
		saveChain(db, {
			familyKey: "alpha-1",
			label: "Alpha One",
			package: PACKAGE,
			targets: [
				{
					baseURL: "https://p1.invalid/v1",
					modelID: "alpha-1",
					providerID: "p1",
				},
				{
					baseURL: "https://p2.invalid/v1",
					modelID: "alpha-1",
					providerID: "p2",
				},
			],
		});
		invalidateCatalog();
		writeUse(db, { alias: "a", providerID: "p2" });

		const event = request("unavailable-target");
		await registry["model.request"](event);

		expect(event.headers.authorization).toBe("Bearer sk-p1");
		expect(usePinFor(db)).toBeUndefined();
	});

	test("a pick whose model the provider refused is discarded", async () => {
		const { db, registry } = await setup(
			[offered("p1", "alpha-1"), offered("p2", "alpha-1")],
			["p1", "p2"],
		);
		writeUse(db, { alias: "a", providerID: "p2" });
		// A refusal for this exact pair is a route condition the row cannot start
		// on. The request goes to p1 and settles the pick instead of restoring it.
		noteModelUnavailable(db, "p2", "alpha-1");

		const event = request("refused-model-pick");
		await registry["model.request"](event);

		expect(event.headers.authorization).toBe("Bearer sk-p1");
		expect(usePinFor(db)).toBeUndefined();
	});

	test("a pick blocked by free-only with no free spelling is discarded", async () => {
		const { db, registry } = await setup(
			[offered("p1", "alpha-1"), offered("p2", "alpha-1")],
			["p1", "p2"],
		);
		setAccountFreeOnly(db, "p2", "a", true);
		writeUse(db, { alias: "a", providerID: "p2" });
		clearLog();

		const event = request("free-only-pick");
		await registry["model.request"](event);

		expect(event.headers.authorization).toBe("Bearer sk-p1");
		expect(usePinFor(db)).toBeUndefined();
		expect(
			readLog().some((entry) => entry.text.includes("free models only")),
		).toBe(true);
	});

	test("a free-only pick serves the provider's free spelling instead of falling back", async () => {
		const { db, registry } = await setup(
			[
				offered("p1", "alpha-1"),
				offered("p2", "alpha-1"),
				offered("p2", "alpha-1-free"),
			],
			["p1", "p2"],
		);
		setAccountFreeOnly(db, "p2", "a", true);
		writeUse(db, { alias: "a", providerID: "p2" });

		const event = request("free-only-sibling");
		await registry["model.request"](event);

		expect(event.headers.authorization).toBe("Bearer sk-p2");
		expect(usePinFor(db)).toBeUndefined();
		// The recorded row remembers the spelling, so the compaction watcher
		// refreshes it from the free sibling's window rather than the paid one's.
		expect(balancerTargetsFor(db, "free-only-sibling")).toEqual([
			{
				context: 1_000_000,
				familyKey: "alpha-1",
				free: true,
				modelID: "alpha-1-free",
				package: PACKAGE,
				providerID: "p2",
			},
		]);
	});

	test("a pick for a row with no usable target is discarded, not left pending", async () => {
		const { db, registry } = await setup([offered("p2", "alpha-1")], ["p2"]);
		setAccountFreeOnly(db, "p2", "a", true);
		writeUse(db, { alias: "a", providerID: "p2" });

		// This row has nowhere to send at all. The pick still names a row that
		// can never start on it, so it is discarded instead of restored on the
		// next request forever.
		const event = request("unroutable-pick");
		await registry["model.request"](event);

		expect((event as { baseURL?: string }).baseURL).toBeUndefined();
		expect(usePinFor(db)).toBeUndefined();
	});

	test("use on a provider no row can hold discards the pick", async () => {
		const db = freshDb();
		saveAccount(db, "p1", "a", apiAuth("sk-1"));
		saveAccount(db, "p2", "a", apiAuth("sk-2"));
		invalidateCatalog();
		const ctx = {
			model: {
				list: async () => ({
					data: [offered("p1", "alpha-1")],
				}),
			},
			session: { hook: async () => ({ dispose: async () => {} }) },
		};

		// p2 offers nothing the catalogue can route. writeUse records the pick
		// before authority is known, so the authority step must drop it again;
		// otherwise no request on any row would ever clear this `pending`.
		const result = await writeUseWithAuthority(ctx as unknown as Context, db, {
			alias: "a",
			providerID: "p2",
		});

		expect(result.ok).toBe(true);
		expect(usePinFor(db)).toBeUndefined();
	});
});

describe("two models in one session", () => {
	/** Two models, each offered by providers of its own. */
	async function twoModels() {
		const db = freshDb();
		const registry: Record<string, HookCallback> = {};
		const offered = (providerID: string, modelID: string, context: number) => ({
			enabled: true,
			limit: { context, output: 4096 },
			modelID,
			name: modelID,
			package: PACKAGE,
			providerID,
			settings: { baseURL: `https://${providerID}.invalid/v1` },
			type: "chat",
		});
		const ctx = {
			model: {
				list: async () => ({
					data: [
						// `alpha` is offered by two providers, so its row has a real
						// choice in it. `beta` is offered by one, which is the case
						// that has no alternative to fall back to.
						offered("p1", "alpha-1", 200_000),
						offered("p2", "alpha-1", 200_000),
						offered("q", "beta-1", 100_000),
					],
				}),
			},
			rpc: {
				register: async (
					_definition: unknown,
					registered: Record<string, unknown>,
				) => ({
					...registered,
					events: { emit: async () => {} },
				}),
			},
			session: {
				hook: async (name: string, callback: HookCallback) => {
					registry[name] = callback;
					return { dispose: async () => {} };
				},
			},
		};
		saveAccount(db, "p1", "a", apiAuth("sk-1"));
		saveAccount(db, "p2", "a", apiAuth("sk-2"));
		saveAccount(db, "q", "a", apiAuth("sk-3"));
		setBalancingEnabled(db, true);
		invalidateCatalog();
		await registerHooks({ ctx: ctx as unknown as Context, db });
		return { db, registry };
	}

	const row = (sessionID: string, modelID: string) => ({
		agent: "build",
		headers: {} as Record<string, string>,
		kind: "primary",
		model: { id: modelID, providerID: "balancer" },
		sessionID,
	});

	/** Serve from the head of `alpha`, then fail it: `p1` is parked. */
	async function failOverAlpha(
		registry: Record<string, HookCallback>,
		sessionID: string,
	) {
		const event = row(sessionID, "alpha-1");
		await registry["model.request"](event);
		expect(event.headers.authorization).toBe("Bearer sk-1");
		await registry.retry({
			...retryEvent(sessionID, { delay: 1_000, retry: false }),
			model: { id: "alpha-1", providerID: "balancer" },
		});
	}

	test("a timeout worded as an abort moves to the next account", async () => {
		const { registry } = await twoModels();

		const first = row("timeout-abort", "alpha-1");
		await registry["model.request"](first);
		expect(first.headers.authorization).toBe("Bearer sk-1");

		// What a stream cut for taking too long can look like: the host says
		// "aborted", which used to be read as the user stopping the turn.
		const timeout = Object.assign(
			new Error("The operation was aborted due to timeout"),
			{ name: "TimeoutError" },
		);
		await registry.retry({
			...retryEvent("timeout-abort", { delay: 1_000, retry: false }),
			error: timeout,
			model: { id: "alpha-1", providerID: "balancer" },
		});

		const next = row("timeout-abort", "alpha-1");
		await registry["model.request"](next);
		expect(next.headers.authorization).toBe("Bearer sk-2");
	});

	test("a slow request keeps its account past the trail's freshness window", async () => {
		const start = Date.now();
		try {
			const { db, registry } = await twoModels();

			const first = { ...row("slow-bound", "alpha-1"), request: newRequest() };
			await registry["model.request"](first);
			await registry["http.request"](first);
			expect(first.request.headers.get("authorization")).toBe("Bearer sk-1");

			// The attempt is still running six minutes later. The account is
			// parked meanwhile, so only the route bound to this request can
			// keep its retry on `p1` instead of selecting a new account.
			markRateLimited(db, "p1", "a", 10 * 60_000);
			setSystemTime(start + 6 * 60_000);

			const retry = { ...row("slow-bound", "alpha-1"), request: newRequest() };
			await registry["http.request"](retry);
			expect(retry.request.headers.get("authorization")).toBe("Bearer sk-1");
		} finally {
			setSystemTime();
		}
	});

	test("each model keeps its own balance, so a switch does not reset one", async () => {
		const start = Date.now();
		const { registry } = await twoModels();
		await failOverAlpha(registry, "two-models");

		// Settled on `p2` while its own trail remembers `p1`.
		const second = row("two-models", "alpha-1");
		await registry["model.request"](second);
		expect(second.headers.authorization).toBe("Bearer sk-2");

		// The other model answers from its own provider. With one slot per
		// session this is what used to overwrite `alpha`'s pin, so the line after
		// it went back to `alpha`'s head for no reason.
		const other = row("two-models", "beta-1");
		await registry["model.request"](other);
		expect(other.headers.authorization).toBe("Bearer sk-3");

		// `p1`'s park has expired, so only the pin can explain staying on `p2`.
		// The pin is still inside its own freshness window.
		setSystemTime(start + 90_000);
		try {
			const back = row("two-models", "alpha-1");
			await registry["model.request"](back);
			expect(back.headers.authorization).toBe("Bearer sk-2");
		} finally {
			setSystemTime();
		}
	});

	test("a model whose only provider is parked is still tried", async () => {
		const { registry } = await twoModels();

		// `beta` is offered by `q` alone, and `q` fails: there is no alternative
		// in the row, so the session is told — that is the documented behaviour.
		const first = row("only-provider", "beta-1");
		await registry["model.request"](first);
		expect(first.headers.authorization).toBe("Bearer sk-3");
		await registry.retry({
			...retryEvent("only-provider", { delay: 1_000, retry: false }),
			model: { id: "beta-1", providerID: "balancer" },
		});

		// The next request must still reach `q`. The row holds only providers that
		// offer the model, so the park is protecting nothing here, and leaving the
		// call unrouted sends the session to the stub instead: a transport error
		// that says nothing about what happened.
		const again = row("only-provider", "beta-1");
		await registry["model.request"](again);
		expect(again.headers.authorization).toBe("Bearer sk-3");
	});

	test("an HTTP retry stays on the account its model request chose", async () => {
		const { registry } = await twoModels();

		const first = { ...row("http-retry", "alpha-1"), request: newRequest() };
		await registry["model.request"](first);
		await registry["http.request"](first);
		expect(first.request.headers.get("authorization")).toBe("Bearer sk-1");

		// The endpoint rejects the call, so `p1` is parked. The host's HTTP
		// stack retries the same model request; routing it again here is what
		// turns one failure into errors from two providers.
		await registry["http.response"]({
			...first,
			response: new Response(null, { status: 429 }),
		});
		const retry = { ...row("http-retry", "alpha-1"), request: newRequest() };
		await registry["http.request"](retry);

		expect(retry.request.headers.get("authorization")).toBe("Bearer sk-1");
	});

	test("an auxiliary call does not move the primary's failure to its own account", async () => {
		const { db, registry } = await twoModels();

		// The conversation is served by `p1`, which is then parked: a typed error
		// arrives later, and by then the host may have done housekeeping.
		const primary = { ...row("aux-race", "alpha-1"), request: newRequest() };
		await registry["model.request"](primary);
		await registry["http.request"](primary);
		expect(primary.headers.authorization).toBe("Bearer sk-1");
		markRateLimited(db, "p1", "a", 60_000, "insufficient balance");

		// While `p1` is parked, the host titles the session. An auxiliary call
		// must not rebalance the row: it stays on the credential the primary
		// attempt went to, so the failure below is still charged there.
		const title = { ...row("aux-race", "alpha-1"), kind: "title" };
		await registry["model.request"](title);
		expect(title.headers.authorization).toBe("Bearer sk-1");

		// The primary attempt's typed error arrives after the title routed.
		await registry.retry({
			...retryEvent("aux-race", { delay: 1_000, retry: false }),
			error: { message: "OpenCode Go monthly usage limit reached" },
			model: { id: "alpha-1", providerID: "balancer" },
		});

		expect(getAccount(db, "p2", "a")?.rateLimitedUntil).toBeUndefined();
		expect(readLimitedReason(db, "p1", "a")).toContain("monthly usage limit");
	});

	test("an auxiliary call does not decide where the conversation is cut", async () => {
		const { db, registry } = await twoModels();

		// The conversation is on `alpha`, whose connector holds 200k.
		await registry["model.request"](row("mixed-kinds", "alpha-1"));

		// The host titles the session with another model — a 100k one. Measuring
		// the conversation against that window would cut it four times too early.
		await registry["model.request"]({
			...row("mixed-kinds", "beta-1"),
			kind: "title",
		});

		expect(balancerTargetsFor(db, "mixed-kinds")).toEqual([
			{
				context: 200_000,
				familyKey: "alpha-1",
				modelID: "alpha-1",
				package: PACKAGE,
				providerID: "p1",
			},
		]);
	});

	test("a title call leaves the primary working marker untouched", async () => {
		const { db, registry } = await twoModels();
		const sessionID = "legacy-side-marker";
		const primary = { ...row(sessionID, "alpha-1"), request: newRequest() };
		await registry["model.request"](primary);
		const before = servedForSession(db, "alpha-1", sessionID);
		expect(before).toMatchObject({ providerID: "p1", working: true });

		const success = {
			...row(sessionID, "alpha-1"),
			kind: "title",
			request: newRequest(),
		};
		await registry["model.request"](success);
		await registry["http.request"](success);
		await registry["http.response"]({
			agent: "title",
			kind: "title",
			model: { id: "alpha-1", providerID: "balancer" },
			request: success.request,
			response: new Response("{}", {
				headers: { "content-type": "application/json" },
				status: 200,
			}),
			sessionID,
		});
		expect(servedForSession(db, "alpha-1", sessionID)).toMatchObject({
			at: before?.at,
			providerID: "p1",
			working: true,
		});

		const original = globalThis.fetch;
		globalThis.fetch = (async () =>
			new Response("{}", {
				status: 503,
				statusText: "Service Unavailable",
			})) as unknown as typeof fetch;
		try {
			const failure = {
				...row(sessionID, "alpha-1"),
				kind: "title",
				request: newRequest(),
			};
			await registry["model.request"](failure);
			await registry["http.request"](failure);
			await registry["http.response"]({
				agent: "title",
				kind: "title",
				model: { id: "alpha-1", providerID: "balancer" },
				request: failure.request,
				response: new Response("{}", {
					status: 503,
					statusText: "Service Unavailable",
				}),
				sessionID,
			});
		} finally {
			globalThis.fetch = original;
		}
		expect(servedForSession(db, "alpha-1", sessionID)).toMatchObject({
			at: before?.at,
			providerID: "p1",
			working: true,
		});
		expect(getAccount(db, "p1", "a")?.rateLimitedUntil).toBeDefined();
		expect(readLimitedReason(db, "p1", "a")).toContain("HTTP 503");
	});

	test("both models the conversation ran are on record, not just the last", async () => {
		const { db, registry } = await twoModels();
		await registry["model.request"](row("two-rows", "alpha-1"));
		await registry["model.request"](row("two-rows", "beta-1"));

		const rows = balancerTargetsFor(db, "two-rows");
		expect(rows.map((entry) => entry.familyKey).sort()).toEqual([
			"alpha-1",
			"beta-1",
		]);
	});
});

describe("a balance that has gone stale", () => {
	const FIVE_HOURS = 5 * 60 * 60_000;

	/** Two providers offering one model, so the order is a real choice. */
	async function twoProviders() {
		const db = freshDb();
		const registry: Record<string, HookCallback> = {};
		const offered = (providerID: string) => ({
			enabled: true,
			limit: { context: 200_000, output: 4096 },
			modelID: "deepseek-v4.1-flash",
			name: "DeepSeek V4.1 Flash",
			package: PACKAGE,
			providerID,
			settings: { baseURL: `https://${providerID}.invalid/v1` },
			type: "chat",
		});
		const ctx = {
			model: { list: async () => ({ data: [offered("p1"), offered("p2")] }) },
			rpc: {
				register: async (
					_definition: unknown,
					registered: Record<string, unknown>,
				) => ({
					...registered,
					events: { emit: async () => {} },
				}),
			},
			session: {
				hook: async (name: string, callback: HookCallback) => {
					registry[name] = callback;
					return { dispose: async () => {} };
				},
			},
		};
		saveAccount(db, "p1", "a", apiAuth("sk-1"));
		saveAccount(db, "p2", "a", apiAuth("sk-2"));
		setBalancingEnabled(db, true);
		invalidateCatalog();
		await registerHooks({ ctx: ctx as unknown as Context, db });
		return { ctx: ctx as unknown as Context, db, registry };
	}

	/** Serve from the head, then fail it: the trail now says "use p2". */
	async function failOverFromTheHead(
		registry: Record<string, HookCallback>,
		sessionID: string,
	) {
		const event = {
			agent: "build",
			headers: {} as Record<string, string>,
			kind: "chat",
			model: BALANCER,
			sessionID,
		};
		await registry["model.request"](event);
		expect(event.headers.authorization).toBe("Bearer sk-1");
		await registry.retry({
			...retryEvent(sessionID, { delay: 1_000, retry: false }),
			model: BALANCER,
		});
	}

	const request = (sessionID: string) => ({
		agent: "build",
		headers: {} as Record<string, string>,
		kind: "chat",
		model: BALANCER,
		sessionID,
	});

	const validCompletion = () =>
		new Response(
			JSON.stringify({
				choices: [{ message: { content: "pong", role: "assistant" } }],
			}),
			{ headers: { "content-type": "application/json" }, status: 200 },
		);

	/** Stub the probe fetch while catalogue reads still answer with 404. */
	function stubProbeFetch(
		answer: (
			request: Request,
		) => Response | Promise<Response> = validCompletion,
	) {
		const original = globalThis.fetch;
		const calls: Request[] = [];
		globalThis.fetch = (async (input: Request | URL | string) => {
			const request = input instanceof Request ? input : new Request(input);
			calls.push(request.clone());
			if (request.url.endsWith("/models")) {
				return new Response("no catalogue", { status: 404 });
			}
			return answer(request);
		}) as typeof fetch;
		return {
			completions: () =>
				calls.filter((entry) => !entry.url.endsWith("/models")),
			restore() {
				globalThis.fetch = original;
			},
		};
	}

	test("past the check interval limited credentials are probed and the head serves again", async () => {
		const start = Date.now();
		const { db, registry } = await twoProviders();
		await failOverFromTheHead(registry, "stale-window");
		expect(getAccount(db, "p1", "a")?.rateLimitedUntil).toBeDefined();

		// Five hours on, the check is due: p1 is still marked limited, so the
		// probe asks it with one tiny completion. A valid answer clears its park,
		// drops the trail and lets the head of the order serve again.
		setSystemTime(start + FIVE_HOURS + 60_000);
		const fetched = stubProbeFetch();
		try {
			const event = request("stale-window");
			await registry["model.request"](event);
			expect(event.headers.authorization).toBe("Bearer sk-1");
			const sent = fetched.completions();
			expect(sent).toHaveLength(1);
			expect(sent[0]?.url).toBe("https://p1.invalid/v1/chat/completions");
			expect(sent[0]?.headers.get("authorization")).toBe("Bearer sk-1");
			// Only the limited credential is probed; p2 is healthy.
			expect(getAccount(db, "p1", "a")?.rateLimitedUntil).toBeUndefined();
			expect(readLimitedReason(db, "p1", "a")).toBeUndefined();
		} finally {
			fetched.restore();
			setSystemTime();
		}
	});

	test("inside the window the row keeps the target it settled on", async () => {
		const start = Date.now();
		const { registry } = await twoProviders();
		await failOverFromTheHead(registry, "fresh-window");

		// p1's park has expired here too, so only the row's balance can explain p2
		// being chosen: the window has not elapsed, so the head is not checked.
		setSystemTime(start + FIVE_HOURS - 60_000);
		try {
			const event = request("fresh-window");
			await registry["model.request"](event);
			expect(event.headers.authorization).toBe("Bearer sk-2");
		} finally {
			setSystemTime();
		}
	});

	test("an active conversation still reaches the check, because traffic does not move the clock", async () => {
		const start = Date.now();
		const { db, registry } = await twoProviders();
		await failOverFromTheHead(registry, "busy-window");
		// The clock was seeded by the first route and is not the answer clock. The
		// seed is real time, a millisecond or two after `start` was read.
		const seeded = nextRebalanceAt(db, start);
		expect(seeded).toBeGreaterThanOrEqual(start + FIVE_HOURS);
		expect(seeded).toBeLessThan(start + FIVE_HOURS + 5_000);

		// Four hours of real traffic on the expensive target. The old idle timer
		// restamped the trail on every request, so this request itself is what
		// used to push the check out to nine hours.
		setSystemTime(start + 4 * 60 * 60_000);
		try {
			const busy = request("busy-window");
			await registry["model.request"](busy);
			expect(busy.headers.authorization).toBe("Bearer sk-2");
			// The same moment as before the request: traffic did not move it.
			expect(nextRebalanceAt(db)).toBe(seeded);
		} finally {
			setSystemTime();
		}

		// One hour and a minute after the seed, with the conversation still live,
		// the check fires, probes the limited p1 and returns the row to the head.
		setSystemTime(start + FIVE_HOURS + 60_000);
		const fetched = stubProbeFetch();
		try {
			const event = request("busy-window");
			await registry["model.request"](event);
			expect(event.headers.authorization).toBe("Bearer sk-1");
			expect(fetched.completions()).toHaveLength(1);
			expect(getAccount(db, "p1", "a")?.rateLimitedUntil).toBeUndefined();
		} finally {
			fetched.restore();
			setSystemTime();
		}
	});

	test("a check restarts the clock, so the next one is a full interval later", async () => {
		const start = Date.now();
		const { db, registry } = await twoProviders();
		await failOverFromTheHead(registry, "next-check");
		setSystemTime(start + FIVE_HOURS + 60_000);
		const fetched = stubProbeFetch();
		try {
			const event = request("next-check");
			await registry["model.request"](event);
			expect(event.headers.authorization).toBe("Bearer sk-1");
			expect(nextRebalanceAt(db)).toBe(start + 2 * FIVE_HOURS + 60_000);
		} finally {
			fetched.restore();
			setSystemTime();
		}
	});

	test("a failed check leaves the credential limited and the current target serving", async () => {
		const start = Date.now();
		const { db, registry } = await twoProviders();
		await failOverFromTheHead(registry, "check-fails");

		setSystemTime(start + FIVE_HOURS + 60_000);
		const fetched = stubProbeFetch(() => new Response(null, { status: 429 }));
		try {
			const event = request("check-fails");
			await registry["model.request"](event);
			// p1 was asked and refused, so its park stays and p2 keeps serving.
			expect(event.headers.authorization).toBe("Bearer sk-2");
			expect(getAccount(db, "p1", "a")?.rateLimitedUntil).toBeDefined();
			expect(readLimitedReason(db, "p1", "a")).toBe("HTTP 429");
			const sent = fetched.completions();
			expect(sent).toHaveLength(1);
			expect(sent[0]?.headers.get("authorization")).toBe("Bearer sk-1");
			// The clock still moves, so the refusal is not retried on every request.
			expect(nextRebalanceAt(db)).toBe(start + 2 * FIVE_HOURS + 60_000);
		} finally {
			fetched.restore();
			setSystemTime();
		}
	});

	test("healthy credentials are not probed when the check is due", async () => {
		const start = Date.now();
		const { db, registry } = await twoProviders();
		const first = request("all-healthy");
		await registry["model.request"](first);
		expect(first.headers.authorization).toBe("Bearer sk-1");

		setSystemTime(start + FIVE_HOURS + 60_000);
		const fetched = stubProbeFetch();
		try {
			const event = request("all-healthy");
			await registry["model.request"](event);
			expect(event.headers.authorization).toBe("Bearer sk-1");
			expect(fetched.completions()).toHaveLength(0);
			// The interval elapsed and the check ran, so the clock restarted.
			expect(nextRebalanceAt(db)).toBe(start + 2 * FIVE_HOURS + 60_000);
		} finally {
			fetched.restore();
			setSystemTime();
		}
	});

	test("a due check restarts routing from the head even when every credential is healthy", async () => {
		const start = Date.now();
		const { db, registry } = await twoProviders();

		// p1 heads the order, but a pick moves this row to healthy p2. Without a
		// periodic restart the served note renews on every answer and the row
		// stays on p2 forever, until p2 fails.
		const first = request("healthy-recheck");
		await registry["model.request"](first);
		expect(first.headers.authorization).toBe("Bearer sk-1");
		writeUse(db, { alias: "a", providerID: "p2" });
		const picked = request("healthy-recheck");
		await registry["model.request"](picked);
		expect(picked.headers.authorization).toBe("Bearer sk-2");

		setSystemTime(start + FIVE_HOURS + 60_000);
		const fetched = stubProbeFetch();
		try {
			const event = request("healthy-recheck");
			await registry["model.request"](event);
			// No credential is limited, so nothing is probed; the due check still
			// forgets the sticky note and lets the head of the order serve again.
			expect(fetched.completions()).toHaveLength(0);
			expect(event.headers.authorization).toBe("Bearer sk-1");
			expect(nextRebalanceAt(db)).toBe(start + 2 * FIVE_HOURS + 60_000);
		} finally {
			fetched.restore();
			setSystemTime();
		}
	});

	test("a change to the order starts every session over at once", async () => {
		const start = Date.now();
		const { registry } = await twoProviders();
		await failOverFromTheHead(registry, "order-change");

		// p1's park has expired here but the trail has not: without the reset this
		// session would answer on p2 for another hour. Dropping the trail and the
		// pin makes the next request derive its route from the order as it now
		// stands. The park itself is left alone — it is the provider's clock, not
		// our memory — which is why the head can serve again only once that
		// expires.
		setSystemTime(start + FIVE_HOURS - 60_000);
		try {
			forgetRoutingMemory();
			const event = request("order-change");
			await registry["model.request"](event);
			expect(event.headers.authorization).toBe("Bearer sk-1");
		} finally {
			setSystemTime();
		}
	});

	test("a window switched off keeps the trail however long the session waits", async () => {
		const start = Date.now();
		const { db, registry } = await twoProviders();
		// A length is set as well as the switch turned off, so this can only pass
		// if the switch is what gates the clock: the length alone would age the
		// trail out long before ten hours are up.
		setRebalance(db, "2h");
		setRebalanceAuto(db, false);
		await failOverFromTheHead(registry, "window-off");

		// Ten hours of traffic: past any quota window, and past the built-in
		// default twice over. Off means nothing but a change to the order moves
		// a row.
		setSystemTime(start + 10 * 60 * 60_000);
		try {
			const event = request("window-off");
			await registry["model.request"](event);
			expect(event.headers.authorization).toBe("Bearer sk-2");
		} finally {
			setSystemTime();
		}
	});

	test("a wider window holds the trail past the built-in default", async () => {
		const start = Date.now();
		const { db, registry } = await twoProviders();
		setRebalance(db, "10h");
		await failOverFromTheHead(registry, "wide-window");

		// Six hours: past the built-in five, inside the ten that were asked for.
		setSystemTime(start + 6 * 60 * 60_000);
		try {
			const event = request("wide-window");
			await registry["model.request"](event);
			expect(event.headers.authorization).toBe("Bearer sk-2");
		} finally {
			setSystemTime();
		}
	});

	test("a narrower window goes stale sooner than the built-in default", async () => {
		const start = Date.now();
		const { db, registry } = await twoProviders();
		setRebalance(db, "2h");
		await failOverFromTheHead(registry, "narrow-window");

		// Three hours: inside the built-in five, past the two that were asked for,
		// and p1's park expired long ago, so only the trail could explain p2.
		setSystemTime(start + 3 * 60 * 60_000);
		const fetched = stubProbeFetch();
		try {
			const event = request("narrow-window");
			await registry["model.request"](event);
			expect(event.headers.authorization).toBe("Bearer sk-1");
			expect(fetched.completions()).toHaveLength(1);
			expect(getAccount(db, "p1", "a")?.rateLimitedUntil).toBeUndefined();
		} finally {
			fetched.restore();
			setSystemTime();
		}
	});

	test("a failover moves every session on the row, because the balance is the client's", async () => {
		const { registry } = await twoProviders();
		await failOverFromTheHead(registry, "client-a");

		// A second conversation, never routed before this moment. Kept per
		// session, it would start at the head and spend the account the first
		// conversation just found exhausted; the client already knows better.
		const second = request("client-b");
		await registry["model.request"](second);
		expect(second.headers.authorization).toBe("Bearer sk-2");
	});

	test("a row's target after an answer is the target every session uses", async () => {
		const { registry } = await twoProviders();
		await failOverFromTheHead(registry, "answered-a");

		// The answer lands on p2. The row is understood to be served there now, so
		// a different conversation that has never asked is sent to the same target
		// rather than starting from the head and re-testing p1.
		const answered = { ...request("answered-a"), request: newRequest() };
		await registry["model.request"](answered);
		await registry["http.request"](answered);
		await registry["http.response"]({
			...answered,
			response: new Response(null, { status: 200 }),
		});

		const other = request("answered-b");
		await registry["model.request"](other);
		expect(other.headers.authorization).toBe("Bearer sk-2");
	});

	test("a pick serves on the very next request", async () => {
		const { ctx, db, registry } = await twoProviders();
		await failOverFromTheHead(registry, "picked");

		// The pick is the retry a park waits for: it clears p1's park, drops the
		// trail that named p2, and restarts the window from now. So the next
		// request goes to p1 with no clock movement at all — which is what makes
		// selecting a credential feel like it did something.
		const rpc = (await registerBalancerRpc({ ctx, db })) as unknown as Record<
			string,
			(input: unknown) => Promise<unknown>
		>;
		const picked = (await rpc.use({ alias: "a", providerID: "p1" })) as {
			ok: boolean;
		};
		expect(picked.ok).toBe(true);

		const event = request("picked");
		await registry["model.request"](event);
		expect(event.headers.authorization).toBe("Bearer sk-1");
	});

	test("a pick on a provider that is not first heads the walk, not the order", async () => {
		const { ctx, db, registry } = await twoProviders();

		// p1 holds the head of the order and p2 holds one credential of its own.
		// Picking p2 selects that credential inside p2; it must not drag p2 in
		// front of p1 in the stored order, because that would change which
		// provider serves every other model too. The pick is a head for this
		// row's walk, not a reordering of the panel.
		const rpc = (await registerBalancerRpc({ ctx, db })) as unknown as Record<
			string,
			(input: unknown) => Promise<unknown>
		>;
		const picked = (await rpc.use({ alias: "a", providerID: "p2" })) as {
			ok: boolean;
		};
		expect(picked.ok).toBe(true);
		expect(orderedAccounts(db).map((account) => account.providerID)).toEqual([
			"p1",
			"p2",
		]);

		// The walk starts on the pick. This is the promise the button makes.
		const event = request("picked-second");
		await registry["model.request"](event);
		expect(event.headers.authorization).toBe("Bearer sk-2");
	});

	test("a dropped connection with no internet is not charged", async () => {
		const { db, registry } = await twoProviders();
		setInternetProbe(async () => false);

		await registry["model.request"](request("offline-1"));
		const failed = {
			agent: "build",
			attempt: 1,
			decision: {},
			error: { message: "fetch failed", name: "TypeError" },
			model: BALANCER,
			sessionID: "offline-1",
		};
		await registry.retry(failed);

		// The endpoint was never reached, so the account keeps its health and
		// the host is asked to try again rather than the row being walked.
		expect(failed.decision).toEqual({ delay: 5_000, retry: true });
		expect(getAccount(db, "p1", "a")?.rateLimitedUntil).toBeUndefined();
	});

	test("a dropped connection with the internet up moves on, not parked", async () => {
		const { db, registry } = await twoProviders();
		setInternetProbe(async () => true);

		await registry["model.request"](request("offline-2"));
		const failed = {
			agent: "build",
			attempt: 1,
			decision: {},
			error: { message: "fetch failed", name: "TypeError" },
			model: BALANCER,
			sessionID: "offline-2",
		};
		await registry.retry(failed);

		// The uplink is fine, so the host really did not answer and the row
		// tries another target. Nothing was learned about the credential, so it
		// is not parked either.
		expect(failed.decision).toEqual({ delay: 0, retry: true });
		expect(getAccount(db, "p1", "a")?.rateLimitedUntil).toBeUndefined();
	});
});

describe("a refusal the session never sees", () => {
	/** Two providers offering one model, so a refusal has somewhere to go. */
	async function offered(context = 200_000) {
		const db = freshDb();
		const registry: Record<string, HookCallback> = {};
		const one = (providerID: string) => ({
			enabled: true,
			limit: { context, output: 4096 },
			modelID: "alpha-1",
			name: "Alpha One",
			package: PACKAGE,
			providerID,
			settings: { baseURL: `https://${providerID}.invalid/v1` },
			type: "chat",
		});
		const ctx = {
			model: { list: async () => ({ data: [one("p1"), one("p2")] }) },
			rpc: {
				register: async (
					_definition: unknown,
					registered: Record<string, unknown>,
				) => ({
					...registered,
					events: { emit: async () => {} },
				}),
			},
			session: {
				hook: async (name: string, callback: HookCallback) => {
					registry[name] = callback;
					return { dispose: async () => {} };
				},
			},
		};
		saveAccount(db, "p1", "a", apiAuth("sk-1"));
		saveAccount(db, "p2", "a", apiAuth("sk-2"));
		setBalancingEnabled(db, true);
		invalidateCatalog();
		await registerHooks({ ctx: ctx as unknown as Context, db });
		return { db, registry };
	}

	/** One provider with several models, or several providers, on chosen accounts. */
	async function repeated(
		models: {
			providerID: string;
			modelID: string;
			context: number;
			name?: string;
		}[],
		accounts: {
			providerID: string;
			alias: string;
			key: string;
			freeOnly?: boolean;
		}[],
	) {
		const db = freshDb();
		const registry: Record<string, HookCallback> = {};
		const data = models.map((entry) => ({
			enabled: true,
			limit: { context: entry.context, output: 4096 },
			modelID: entry.modelID,
			name: entry.name ?? entry.modelID,
			package: PACKAGE,
			providerID: entry.providerID,
			settings: { baseURL: `https://${entry.providerID}.invalid/v1` },
			type: "chat",
		}));
		const ctx = {
			model: { list: async () => ({ data }) },
			rpc: {
				register: async (
					_definition: unknown,
					registered: Record<string, unknown>,
				) => ({
					...registered,
					events: { emit: async () => {} },
				}),
			},
			session: {
				hook: async (name: string, callback: HookCallback) => {
					registry[name] = callback;
					return { dispose: async () => {} };
				},
			},
		};
		for (const account of accounts) {
			saveAccount(db, account.providerID, account.alias, apiAuth(account.key));
			if (account.freeOnly) {
				setAccountFreeOnly(db, account.providerID, account.alias, true);
			}
		}
		setBalancingEnabled(db, true);
		invalidateCatalog();
		await registerHooks({ ctx: ctx as unknown as Context, db });
		return { db, registry };
	}

	/** The stub every test below answers through, restored afterwards. */
	function stubFetch(
		answer: (request: Request) => Response | Promise<Response>,
	) {
		const original = globalThis.fetch;
		const calls: Request[] = [];
		globalThis.fetch = (async (input: Request | URL | string) => {
			const request = input instanceof Request ? input : new Request(input);
			calls.push(request.clone());
			return answer(request);
		}) as typeof fetch;
		return {
			calls,
			restore() {
				globalThis.fetch = original;
			},
		};
	}

	const answer = () =>
		new Response(JSON.stringify({ ok: true }), {
			headers: { "content-type": "application/json" },
			status: 200,
		});

	/**
	 * The request as the host hands it over: addressed to the row's own stub,
	 * because the model hook already set `baseURL` to the connector it chose.
	 */
	const call = (sessionID: string) => ({
		agent: "build",
		headers: {} as Record<string, string>,
		kind: "primary",
		model: { id: "alpha-1", providerID: "balancer" },
		request: new Request("https://balancer.invalid/v1/messages", {
			body: JSON.stringify({ messages: [], model: "alpha-1" }),
			headers: { "content-type": "application/json" },
			method: "POST",
		}),
		sessionID,
	});

	/** The same call carrying a body the test wrote. */
	const post = (sessionID: string, body: unknown, kind = "primary") => ({
		...call(sessionID),
		kind,
		request: new Request("https://balancer.invalid/v1/messages", {
			body: JSON.stringify(body),
			headers: { "content-type": "application/json" },
			method: "POST",
		}),
	});

	const sentMessages = async (request: Request) =>
		(
			(await request.clone().json()) as {
				messages: { content: unknown; role: string }[];
			}
		).messages;

	/** Route the call, then answer it with the status given. */
	async function refuse(
		registry: Record<string, HookCallback>,
		sessionID: string,
		status: number,
	) {
		const event = {
			...call(sessionID),
			response: undefined as Response | undefined,
		};
		await registry["model.request"](event);
		await registry["http.request"](event);
		// The response hook replaces this on the same object, which is how the
		// session is handed the answer it should see.
		event.response = new Response(null, { status });
		await registry["http.response"](event);
		return event as typeof event & { response: Response };
	}

	test("a spent account's refusal is answered by the next target instead", async () => {
		const { db, registry } = await offered();
		const fetched = stubFetch(answer);
		try {
			// `p1` is spent. Before this, the 429 was handed to the host, which
			// classified it as deterministic, put its words in the conversation and
			// stopped the turn — with `p2` sitting healthy behind it.
			const event = await refuse(registry, "inside-the-call", 429);

			expect(event.response.status).toBe(200);
			// The retry really went out, with the second credential and the second
			// provider's own URL: nothing about it is the first attempt's. The
			// catalogue probes each connector makes are not part of this call.
			// The catalogue probes each connector makes are not part of this call.
			const sent = fetched.calls.filter(
				(request) => !request.url.endsWith("/models"),
			);
			expect(sent).toHaveLength(1);
			expect(sent[0]?.headers.get("authorization")).toBe("Bearer sk-2");
			expect(sent[0]?.url).toBe("https://p2.invalid/v1/messages");
			// And the spent one is parked, so the next request does not try it again.
			expect(getAccount(db, "p1", "a")?.rateLimitedUntil).toBeDefined();
		} finally {
			fetched.restore();
		}
	});

	test("a conversation too large for the target is cut before it is sent", async () => {
		const { db, registry } = await offered();
		// A window far below the conversation, so the cut is large enough to be
		// obvious in the body. The session's measured size is what routing uses to
		// see that no target can hold it whole.
		setModelLimit(db, "alpha-1", "5k");
		noteSessionTokens(db, "too-large", 250_000);
		const long = (label: string) => label + "x".repeat(8_000);
		const event = {
			...call("too-large"),
			request: new Request("https://balancer.invalid/v1/messages", {
				body: JSON.stringify({
					messages: [
						{ content: "Be brief.", role: "system" },
						{ content: long("one"), role: "user" },
						{ content: long("two"), role: "assistant" },
						{ content: long("three"), role: "user" },
						{ content: long("four"), role: "assistant" },
						{ content: long("five"), role: "user" },
						{ content: long("six"), role: "assistant" },
					],
					model: "alpha-1",
				}),
				headers: { "content-type": "application/json" },
				method: "POST",
			}),
		};

		await registry["http.request"](event);

		const sent = (await event.request.clone().json()) as {
			messages: { content: string; role: string }[];
		};
		// The older turns are gone, the instructions and the newest turn remain,
		// and the cut is on a turn boundary rather than mid-conversation.
		expect(sent.messages.map((message) => message.role)).toEqual([
			"system",
			"user",
			"assistant",
		]);
		expect(sent.messages[1]?.content).toBe(long("five"));
		expect(sent.messages[2]?.content).toBe(long("six"));
	});

	test("rolling mode never wire-trims a primary request", async () => {
		const { db, registry } = await offered(1_000_000);
		setContextMode(db, "rolling");
		setModelLimit(db, "alpha-1", "5k");
		noteSessionTokens(db, "rolling-primary", 10_000);
		clearLog();
		const filler = (label: string) => label + "x".repeat(8_000);
		const messages = [
			{ content: filler("one"), role: "user" },
			{ content: filler("two"), role: "assistant" },
			{ content: filler("three"), role: "user" },
			{ content: filler("four"), role: "assistant" },
			{ content: filler("five"), role: "user" },
			{ content: filler("six"), role: "assistant" },
		];
		const event = post("rolling-primary", { messages, model: "alpha-1" });

		await registry["http.request"](event);

		expect(await sentMessages(event.request)).toEqual(messages);
		expect(readLog().some((entry) => entry.text.includes("dropped"))).toBe(
			false,
		);
	});

	test("a rolling primary over the wire estimate but under keep is not cut", async () => {
		const { db, registry } = await offered(1_000_000);
		setContextMode(db, "rolling");
		setLimit(db, "250k");
		setContextKeep(db, "50k");
		setBufferEnforcement(db, "necessary");
		noteSessionTokens(db, "under-keep", 40_000);
		clearLog();
		// The host charges ten images 1,500 each; the wire JSON counts their
		// bytes. A body big only in serialized pixels is under the keep.
		const media = Array.from({ length: 10 }, () => ({
			media: { data: "A".repeat(120_000), mediaType: "image/png" },
			type: "media",
		}));
		const messages = [
			{ content: "old question", role: "user" },
			{ content: "old answer", role: "assistant" },
			{ content: media, role: "user" },
		];
		const event = post("under-keep", { messages, model: "alpha-1" });

		await registry["http.request"](event);

		expect(await sentMessages(event.request)).toEqual(messages);
		expect(readLog().some((entry) => entry.text.includes("dropped"))).toBe(
			false,
		);
	});

	test("a rolling primary body over the target window is still not wire-trimmed", async () => {
		const { db, registry } = await offered(1_000);
		setContextMode(db, "rolling");
		setModelLimit(db, "alpha-1", "5k");
		noteSessionTokens(db, "over-window-primary", 1_000);
		clearLog();
		const filler = (label: string) => label + "x".repeat(8_000);
		const messages = [
			{ content: filler("one"), role: "user" },
			{ content: filler("two"), role: "assistant" },
			{ content: filler("three"), role: "user" },
			{ content: filler("four"), role: "assistant" },
		];
		const event = post("over-window-primary", {
			messages,
			model: "alpha-1",
		});

		await registry["http.request"](event);

		expect(await sentMessages(event.request)).toEqual(messages);
		expect(readLog().some((entry) => entry.text.includes("dropped"))).toBe(
			false,
		);
	});

	test("the live 238,530 to 35,804 class is not wire-trimmed", async () => {
		const { db, registry } = await offered(327_680);
		setContextMode(db, "rolling");
		setLimit(db, "250k");
		setContextKeep(db, "50k");
		setBufferEnforcement(db, "necessary");
		noteSessionTokens(db, "live-class", 238_530);
		clearLog();
		const long = (label: string) => label + "x".repeat(300_000);
		const messages = [
			{ content: long("one"), role: "user" },
			{ content: long("two"), role: "assistant" },
			{ content: long("three"), role: "user" },
			{ content: long("four"), role: "assistant" },
			{ content: long("five"), role: "user" },
			{ content: long("six"), role: "assistant" },
		];
		const event = post("live-class", { messages, model: "alpha-1" });

		await registry["http.request"](event);

		expect(await sentMessages(event.request)).toEqual(messages);
		expect(readLog().some((entry) => entry.text.includes("dropped"))).toBe(
			false,
		);
	});

	test("a 10-image primary is not wire-trimmed in rolling or trim", async () => {
		const image = () => ({
			media: { data: "A".repeat(120_000), mediaType: "image/png" },
			type: "media",
		});
		const messages = [
			{ content: "Be brief.", role: "system" },
			{ content: "one", role: "user" },
			{ content: "two", role: "assistant" },
			{ content: "three", role: "user" },
			{ content: "four", role: "assistant" },
			{
				content: Array.from({ length: 10 }, image),
				role: "user",
			},
		];
		for (const mode of ["rolling", "trim"] as const) {
			const { db, registry } = await offered(327_680);
			setContextMode(db, mode);
			setLimit(db, "250k");
			setContextKeep(db, "50k");
			setBufferEnforcement(db, "necessary");
			noteSessionTokens(db, `image-${mode}`, 248_924);
			clearLog();
			const event = post(`image-${mode}`, { messages, model: "alpha-1" });

			await registry["http.request"](event);

			const sent = await sentMessages(event.request);
			expect(sent).toHaveLength(6);
			expect(sent[5]?.content).toEqual(messages[5]?.content);
			expect(sent[5]?.role).toBe("user");
			expect(readLog().some((entry) => entry.text.includes("dropped"))).toBe(
				false,
			);
		}
	});

	test("rolling mode keeps wire trim only as a compaction emergency", async () => {
		const under = await offered(1_000_000);
		setContextMode(under.db, "rolling");
		setModelLimit(under.db, "alpha-1", "5k");
		clearLog();
		const filler = (label: string) => label + "x".repeat(8_000);
		const messages = [
			{ content: filler("one"), role: "user" },
			{ content: filler("two"), role: "assistant" },
			{ content: filler("three"), role: "user" },
			{ content: filler("four"), role: "assistant" },
			{ content: filler("five"), role: "user" },
			{ content: filler("six"), role: "assistant" },
		];
		// Over the 5k compaction threshold, under the 1M target window.
		const underEvent = post(
			"compaction-under",
			{ messages, model: "alpha-1" },
			"compaction",
		);
		await under.registry["http.request"](underEvent);
		expect(await sentMessages(underEvent.request)).toEqual(messages);
		expect(readLog().some((entry) => entry.text.includes("dropped"))).toBe(
			false,
		);

		const over = await offered(10_000);
		setContextMode(over.db, "rolling");
		setModelLimit(over.db, "alpha-1", "5k");
		clearLog();
		const overMessages = [
			{ content: filler("one"), role: "user" },
			{ content: filler("two"), role: "assistant" },
			{ content: filler("three"), role: "user" },
			{ content: filler("four"), role: "assistant" },
			{ content: filler("five"), role: "user" },
			{ content: filler("six"), role: "assistant" },
		];
		const overEvent = post(
			"compaction-over",
			{ messages: overMessages, model: "alpha-1" },
			"compaction",
		);
		await over.registry["http.request"](overEvent);
		const trimmed = await sentMessages(overEvent.request);
		expect(trimmed.length).toBeLessThan(overMessages.length);
		expect(readLog()).toHaveLength(1);
		expect(readLog()[0]?.text).toContain("emergency");
		expect(readLog()[0]?.text).toContain("10k window");
	});

	test("wireTrimFor names the one normal wire owner per mode", () => {
		const db = freshDb();
		const route = { context: 327_680 } as never;
		const trim = (kind: string, sessionID = "s1") => {
			setContextMode(db, "trim");
			return wireTrimFor({
				db,
				familyKey: "alpha-1",
				kind,
				route,
				sessionID,
			});
		};
		setContextMode(db, "rolling");
		expect(
			wireTrimFor({
				db,
				familyKey: "alpha-1",
				kind: "primary",
				route,
				sessionID: "s1",
			}),
		).toBeUndefined();
		expect(trim("compaction")).toEqual({
			budget: 327_680,
			reason: "window",
		});
		setContextMode(db, "compact");
		expect(
			wireTrimFor({
				db,
				familyKey: "alpha-1",
				kind: "primary",
				route,
				sessionID: "s1",
			}),
		).toEqual({
			budget: requestBudget(db, "alpha-1", 327_680),
			reason: "threshold",
		});
	});

	test("trim mode never wire-trims a primary request", async () => {
		const { db, registry } = await offered(1_000_000);
		setContextMode(db, "trim");
		setModelLimit(db, "alpha-1", "5k");
		noteSessionTokens(db, "trim-primary", 10_000);
		clearLog();
		const filler = (label: string) => label + "x".repeat(8_000);
		const messages = [
			{ content: filler("one"), role: "user" },
			{ content: filler("two"), role: "assistant" },
			{ content: filler("three"), role: "user" },
			{ content: filler("four"), role: "assistant" },
			{ content: filler("five"), role: "user" },
			{ content: filler("six"), role: "assistant" },
		];
		const event = post("trim-primary", { messages, model: "alpha-1" });

		await registry["http.request"](event);

		expect(await sentMessages(event.request)).toEqual(messages);
		expect(readLog().some((entry) => entry.text.includes("dropped"))).toBe(
			false,
		);
	});

	test("a compact failover retry still trims; a rolling retry never does", async () => {
		const compact = await offered();
		setModelLimit(compact.db, "alpha-1", "5k");
		clearLog();
		const compactFiller = (label: string) => label + "x".repeat(8_000);
		const compactMessages = [
			{ content: compactFiller("one"), role: "user" },
			{ content: compactFiller("two"), role: "assistant" },
			{ content: compactFiller("three"), role: "user" },
			{ content: compactFiller("four"), role: "assistant" },
			{ content: compactFiller("five"), role: "user" },
			{ content: compactFiller("six"), role: "assistant" },
		];
		const compactFetch = stubFetch(answer);
		try {
			const event = {
				...post("compact-retry", {
					messages: compactMessages,
					model: "alpha-1",
				}),
				response: undefined as Response | undefined,
			};
			await compact.registry["model.request"](event);
			await compact.registry["http.request"](event);
			event.response = new Response(null, { status: 429 });
			await compact.registry["http.response"](event);
			const sent = compactFetch.calls.find(
				(request) => !request.url.endsWith("/models"),
			);
			expect(sent).toBeDefined();
			const parsed = (await sent?.clone().json()) as {
				messages: unknown[];
			};
			expect(parsed.messages.length).toBeLessThan(compactMessages.length);
		} finally {
			compactFetch.restore();
		}

		const rolling = await offered(327_680);
		setContextMode(rolling.db, "rolling");
		setLimit(rolling.db, "250k");
		setContextKeep(rolling.db, "50k");
		setBufferEnforcement(rolling.db, "necessary");
		noteSessionTokens(rolling.db, "rolling-retry", 238_530);
		clearLog();
		const long = (label: string) => label + "x".repeat(300_000);
		const rollingMessages = [
			{ content: long("one"), role: "user" },
			{ content: long("two"), role: "assistant" },
			{ content: long("three"), role: "user" },
			{ content: long("four"), role: "assistant" },
			{ content: long("five"), role: "user" },
			{ content: long("six"), role: "assistant" },
		];
		const rollingFetch = stubFetch(answer);
		try {
			const event = {
				...post("rolling-retry", {
					messages: rollingMessages,
					model: "alpha-1",
				}),
				response: undefined as Response | undefined,
			};
			await rolling.registry["model.request"](event);
			await rolling.registry["http.request"](event);
			event.response = new Response(null, { status: 429 });
			await rolling.registry["http.response"](event);
			const sent = rollingFetch.calls.find(
				(request) => !request.url.endsWith("/models"),
			);
			expect(sent).toBeDefined();
			const parsed = (await sent?.clone().json()) as {
				messages: unknown[];
			};
			expect(parsed.messages).toEqual(rollingMessages);
			expect(readLog().some((entry) => entry.text.includes("dropped"))).toBe(
				false,
			);
		} finally {
			rollingFetch.restore();
		}
	});

	test("the retried body names the target's own model id", async () => {
		const { registry } = await offered();
		const fetched = stubFetch(answer);
		try {
			const body = JSON.stringify({ messages: [], model: "alpha-1" });
			const event = {
				...call("own-id"),
				request: new Request("https://balancer.invalid/v1/messages", {
					body,
					headers: { "content-type": "application/json" },
					method: "POST",
				}),
			};
			await registry["model.request"](event);
			await registry["http.request"](event);
			await registry["http.response"]({
				...event,
				response: new Response(null, { status: 429 }),
			});

			const sent = fetched.calls.find(
				(request) => !request.url.endsWith("/models"),
			);
			expect(sent).toBeDefined();
			const parsed = JSON.parse(await sent!.clone().text()) as {
				model: string;
			};
			// The id in the retried body comes from the target, not from the
			// request that failed.
			expect(parsed.model).toBe("alpha-1");
		} finally {
			fetched.restore();
		}
	});

	test("when every target refuses, the session sees a real refusal", async () => {
		const { registry } = await offered();
		const fetched = stubFetch(() => new Response(null, { status: 429 }));
		try {
			const event = await refuse(registry, "all-spent", 429);

			// Both providers were tried inside the call, and both were spent. There
			// is no honest answer left to give, so the session gets a provider's
			// own refusal rather than a turn that pretends it succeeded.
			expect(
				fetched.calls.filter((request) => !request.url.endsWith("/models")),
			).toHaveLength(1);
			expect(event.response.status).toBe(429);
		} finally {
			fetched.restore();
		}
	});

	test("a refusal another account would repeat is not retried", async () => {
		const { registry } = await offered();
		const fetched = stubFetch(answer);
		try {
			// 400 is the conversation's problem, not the account's: sending it to
			// another provider would only buy the same answer more slowly.
			const event = await refuse(registry, "bad-request", 400);

			expect(
				fetched.calls.filter((request) => !request.url.endsWith("/models")),
			).toHaveLength(0);
			expect(event.response.status).toBe(400);
		} finally {
			fetched.restore();
		}
	});

	test("a retry that finds nothing leaves the row where it was", async () => {
		const { db, registry } = await offered();
		const fetched = stubFetch(() => {
			throw new Error("connection reset");
		});
		try {
			// `p2` cannot be reached either, so the walk ends with no answer at
			// all. The session is about to read `p1`'s refusal, and the next
			// request must still be pointed at `p1` rather than at the target the
			// walk merely tried.
			const event = await refuse(registry, "unreachable", 429);
			expect(event.response.status).toBe(429);

			// The refusal is what parked `p1`: a transport failure on the retry
			// says nothing about either credential. `p2` is not parked, because a
			// connection that could not be made is not an answer about an account
			// — parking it on one dropped connection emptied the row.
			expect(getAccount(db, "p1", "a")?.rateLimitedUntil).toBeDefined();
			expect(getAccount(db, "p2", "a")?.rateLimitedUntil).toBeUndefined();

			// `p2` is not parked but it was already tried in this trail, so the
			// next request still goes back to `p1` — the credential that is
			// actually serving the row — rather than to the one that vanished.
			const next = call("unreachable");
			await registry["http.request"](next);
			expect(next.request.headers.get("authorization")).toBe("Bearer sk-1");
		} finally {
			fetched.restore();
		}
	});

	test("a retryable failure on p1/m1 fails over to p1/m2 with the same credential", async () => {
		const { db, registry } = await repeated(
			[
				{ context: 200_000, modelID: "alpha-1", providerID: "p1" },
				{ context: 1_000_000, modelID: "alpha-2", providerID: "p1" },
			],
			[{ alias: "a", key: "sk-1", providerID: "p1" }],
		);
		saveChain(db, {
			familyKey: "alpha-1",
			label: "Alpha One",
			package: PACKAGE,
			targets: [
				{
					baseURL: "https://p1.invalid/v1",
					modelID: "alpha-1",
					providerID: "p1",
				},
				{
					baseURL: "https://p1.invalid/v1",
					modelID: "alpha-2",
					providerID: "p1",
				},
			],
		});
		invalidateCatalog();
		const fetched = stubFetch(async (request) => {
			const body = (await request.clone().json()) as { model?: string };
			return new Response(JSON.stringify({ ok: true }), {
				headers: { "content-type": "application/json" },
				status: body.model === "alpha-1" ? 503 : 200,
			});
		});
		try {
			const event = {
				...call("repeat-failover"),
				response: undefined as Response | undefined,
			};
			await registry["model.request"](event);
			await registry["http.request"](event);
			event.response = await fetch(event.request);
			await registry["http.response"](event);

			expect(event.response?.status).toBe(200);
			const sent = fetched.calls.filter(
				(request) => !request.url.endsWith("/models"),
			);
			expect(sent).toHaveLength(2);
			const bodies = await Promise.all(
				sent.map(
					async (request) =>
						((await request.clone().json()) as { model?: string }).model,
				),
			);
			expect(bodies).toEqual(["alpha-1", "alpha-2"]);
			for (const request of sent) {
				expect(request.headers.get("authorization")).toBe("Bearer sk-1");
				expect(request.url).toBe("https://p1.invalid/v1/messages");
			}
			expect(getAccount(db, "p1", "a")?.rateLimitedUntil).toBeUndefined();
		} finally {
			fetched.restore();
		}
	});

	test("sticky memory keeps p1/m2 after failover", async () => {
		const { db, registry } = await repeated(
			[
				{ context: 200_000, modelID: "alpha-1", providerID: "p1" },
				{ context: 1_000_000, modelID: "alpha-2", providerID: "p1" },
			],
			[{ alias: "a", key: "sk-1", providerID: "p1" }],
		);
		saveChain(db, {
			familyKey: "alpha-1",
			label: "Alpha One",
			package: PACKAGE,
			targets: [
				{
					baseURL: "https://p1.invalid/v1",
					modelID: "alpha-1",
					providerID: "p1",
				},
				{
					baseURL: "https://p1.invalid/v1",
					modelID: "alpha-2",
					providerID: "p1",
				},
			],
		});
		invalidateCatalog();
		const fetched = stubFetch(async (request) => {
			const body = (await request.clone().json()) as { model?: string };
			return new Response(JSON.stringify({ ok: true }), {
				headers: { "content-type": "application/json" },
				status: body.model === "alpha-1" ? 503 : 200,
			});
		});
		try {
			const event = {
				...call("sticky-failover"),
				response: undefined as Response | undefined,
			};
			await registry["model.request"](event);
			await registry["http.request"](event);
			event.response = await fetch(event.request);
			await registry["http.response"](event);
			expect(event.response?.status).toBe(200);

			const nextBody = async (sessionID: string) => {
				const next = call(sessionID);
				await registry["model.request"](next);
				await registry["http.request"](next);
				return {
					event: next,
					model: ((await next.request.clone().json()) as { model?: string })
						.model,
				};
			};

			const same = await nextBody("sticky-failover");
			expect(same.model).toBe("alpha-2");
			expect((same.event as { baseURL?: string }).baseURL).toBe(
				"https://p1.invalid/v1",
			);
			expect(same.event.request.headers.get("authorization")).toBe(
				"Bearer sk-1",
			);

			const other = await nextBody("sticky-other-session");
			expect(other.model).toBe("alpha-2");
			expect((other.event as { baseURL?: string }).baseURL).toBe(
				"https://p1.invalid/v1",
			);
		} finally {
			fetched.restore();
		}
	});

	test("a use pick on a repeated provider starts at its first target and can fail over to its second", async () => {
		const { db, registry } = await repeated(
			[
				{ context: 200_000, modelID: "alpha-1", providerID: "p1" },
				{ context: 1_000_000, modelID: "alpha-2", providerID: "p1" },
			],
			[{ alias: "a", key: "sk-1", providerID: "p1" }],
		);
		saveChain(db, {
			familyKey: "alpha-1",
			label: "Alpha One",
			package: PACKAGE,
			targets: [
				{
					baseURL: "https://p1.invalid/v1",
					modelID: "alpha-1",
					providerID: "p1",
				},
				{
					baseURL: "https://p1.invalid/v1",
					modelID: "alpha-2",
					providerID: "p1",
				},
			],
		});
		invalidateCatalog();
		expect(writeUse(db, { alias: "a", providerID: "p1" }).ok).toBe(true);
		const fetched = stubFetch(async (request) => {
			const body = (await request.clone().json()) as { model?: string };
			return new Response(JSON.stringify({ ok: true }), {
				headers: { "content-type": "application/json" },
				status: body.model === "alpha-1" ? 503 : 200,
			});
		});
		try {
			const event = {
				...call("use-repeat"),
				response: undefined as Response | undefined,
			};
			await registry["model.request"](event);
			await registry["http.request"](event);
			const firstBody = (await event.request.clone().json()) as {
				model?: string;
			};
			expect(firstBody.model).toBe("alpha-1");
			event.response = await fetch(event.request);
			await registry["http.response"](event);
			expect(event.response?.status).toBe(200);

			const sent = fetched.calls.filter(
				(request) => !request.url.endsWith("/models"),
			);
			expect(sent).toHaveLength(2);
			const bodies = await Promise.all(
				sent.map(
					async (request) =>
						((await request.clone().json()) as { model?: string }).model,
				),
			);
			expect(bodies).toEqual(["alpha-1", "alpha-2"]);
			expect(
				sent.every(
					(request) => request.headers.get("authorization") === "Bearer sk-1",
				),
			).toBe(true);
			expect(
				sent.every(
					(request) => request.url === "https://p1.invalid/v1/messages",
				),
			).toBe(true);
			expect(usePinFor(db)).toBeUndefined();

			const next = call("use-repeat");
			await registry["model.request"](next);
			await registry["http.request"](next);
			const nextBody = (await next.request.clone().json()) as {
				model?: string;
			};
			expect(nextBody.model).toBe("alpha-2");
		} finally {
			fetched.restore();
		}
	});

	test("a free-only sticky pin matches the free spelling to its paid target", async () => {
		const { db, registry } = await repeated(
			[
				{ context: 1_000_000, modelID: "alpha-1", providerID: "p2" },
				{ context: 180_000, modelID: "alpha-1-free", providerID: "p2" },
				{ context: 1_000_000, modelID: "alpha-2", providerID: "p2" },
				{ context: 180_000, modelID: "alpha-2-free", providerID: "p2" },
			],
			[{ alias: "a", freeOnly: true, key: "sk-2", providerID: "p2" }],
		);
		saveChain(db, {
			familyKey: "alpha-1",
			label: "Alpha One",
			package: PACKAGE,
			targets: [
				{
					baseURL: "https://p2.invalid/v1",
					modelID: "alpha-1",
					providerID: "p2",
				},
				{
					baseURL: "https://p2.invalid/v1",
					modelID: "alpha-2",
					providerID: "p2",
				},
			],
		});
		invalidateCatalog();
		const fetched = stubFetch(async (request) => {
			const body = (await request.clone().json()) as { model?: string };
			return new Response(JSON.stringify({ ok: true }), {
				headers: { "content-type": "application/json" },
				status: body.model === "alpha-1-free" ? 503 : 200,
			});
		});
		try {
			const event = {
				...call("free-repeat"),
				response: undefined as Response | undefined,
			};
			await registry["model.request"](event);
			await registry["http.request"](event);
			const firstBody = (await event.request.clone().json()) as {
				model?: string;
			};
			expect(firstBody.model).toBe("alpha-1-free");
			event.response = await fetch(event.request);
			await registry["http.response"](event);
			expect(event.response?.status).toBe(200);

			const sent = fetched.calls.filter(
				(request) => !request.url.endsWith("/models"),
			);
			expect(sent).toHaveLength(2);
			const bodies = await Promise.all(
				sent.map(
					async (request) =>
						((await request.clone().json()) as { model?: string }).model,
				),
			);
			expect(bodies).toEqual(["alpha-1-free", "alpha-2-free"]);
			expect(
				sent.every(
					(request) => request.headers.get("authorization") === "Bearer sk-2",
				),
			).toBe(true);

			const nextBody = async (sessionID: string) => {
				const next = call(sessionID);
				await registry["model.request"](next);
				await registry["http.request"](next);
				return {
					event: next,
					model: ((await next.request.clone().json()) as { model?: string })
						.model,
				};
			};
			const same = await nextBody("free-repeat");
			expect(same.model).toBe("alpha-2-free");
			expect(same.event.request.headers.get("authorization")).toBe(
				"Bearer sk-2",
			);
			const other = await nextBody("free-other-session");
			expect(other.model).toBe("alpha-2-free");
			expect(other.event.request.headers.get("authorization")).toBe(
				"Bearer sk-2",
			);
		} finally {
			fetched.restore();
		}
	});

	test("routed and failed-over session records exact model and package targets", async () => {
		const single = await repeated(
			[{ context: 200_000, modelID: "alpha-1", providerID: "p1" }],
			[{ alias: "a", key: "sk-1", providerID: "p1" }],
		);
		const oneEvent = call("record-one");
		await single.registry["model.request"](oneEvent);
		const expectedOne = [
			{
				context: 200_000,
				familyKey: "alpha-1",
				modelID: "alpha-1",
				package: PACKAGE,
				providerID: "p1",
			},
		];
		expect(balancerTargetsFor(single.db, "record-one")).toEqual(expectedOne);

		const bothEvent = call("record-both");
		await single.registry["model.request"](bothEvent);
		await single.registry["http.request"](bothEvent);
		expect(balancerTargetsFor(single.db, "record-both")).toEqual(expectedOne);

		const fail = await repeated(
			[
				{ context: 200_000, modelID: "alpha-1", providerID: "p1" },
				{ context: 1_000_000, modelID: "alpha-2", providerID: "p1" },
			],
			[{ alias: "a", key: "sk-1", providerID: "p1" }],
		);
		saveChain(fail.db, {
			familyKey: "alpha-1",
			label: "Alpha One",
			package: PACKAGE,
			targets: [
				{
					baseURL: "https://p1.invalid/v1",
					modelID: "alpha-1",
					providerID: "p1",
				},
				{
					baseURL: "https://p1.invalid/v1",
					modelID: "alpha-2",
					providerID: "p1",
				},
			],
		});
		invalidateCatalog();
		const fetched = stubFetch(async (request) => {
			const body = (await request.clone().json()) as { model?: string };
			return new Response(JSON.stringify({ ok: true }), {
				headers: { "content-type": "application/json" },
				status: body.model === "alpha-1" ? 503 : 200,
			});
		});
		try {
			const event = {
				...call("fail-exact"),
				response: undefined as Response | undefined,
			};
			await fail.registry["model.request"](event);
			await fail.registry["http.request"](event);
			event.response = await fetch(event.request);
			await fail.registry["http.response"](event);
			expect(event.response?.status).toBe(200);

			expect(balancerTargetsFor(fail.db, "fail-exact")).toEqual([
				{
					context: 200_000,
					familyKey: "alpha-1",
					modelID: "alpha-1",
					package: PACKAGE,
					providerID: "p1",
				},
				{
					context: 1_000_000,
					familyKey: "alpha-1",
					modelID: "alpha-2",
					package: PACKAGE,
					providerID: "p1",
				},
			]);

			const next = call("next-exact");
			await fail.registry["model.request"](next);
			await fail.registry["http.request"](next);
			expect(balancerTargetsFor(fail.db, "next-exact")).toEqual([
				{
					context: 1_000_000,
					familyKey: "alpha-1",
					modelID: "alpha-2",
					package: PACKAGE,
					providerID: "p1",
				},
			]);
		} finally {
			fetched.restore();
		}

		const trimDb = freshDb();
		setBuffer(trimDb, "0");
		setBufferEnforcement(trimDb, "necessary");
		setContextMode(trimDb, "compact");
		setModelLimit(trimDb, "chain-row", "50%");
		setModelLimit(trimDb, "claude-x-anthropic", "100k");
		setModelLimit(trimDb, "alpha-1-free", "90k");
		expect(
			wireTrimFor({
				db: trimDb,
				familyKey: "chain-row",
				kind: "primary",
				route: {
					context: 1_000_000,
					modelID: "claude-x",
					package: "@opencode/ai/providers/anthropic-compatible",
				} as never,
				sessionID: "trim-exact",
			}),
		).toEqual({ budget: 100_000, reason: "threshold" });
		expect(
			wireTrimFor({
				db: trimDb,
				familyKey: "chain-row",
				kind: "primary",
				route: {
					context: 1_000_000,
					modelID: "alpha-1-free",
					package: PACKAGE,
				} as never,
				sessionID: "trim-free",
			}),
		).toEqual({ budget: 90_000, reason: "threshold" });
	});
});

describe("a request is always sent to the target's own host", () => {
	// The store recorded this exact failure: SayGM's key delivered to
	// `amr-link.open-design.ai`, which answered `[code=invalid_api_key] api key
	// not found` and the refusal was charged to SayGM. A request that names
	// neither the stub nor the base it was last sent to must still be moved.
	test("a request naming another connector is moved, path intact", () => {
		expect(
			ontoTarget({
				baseURL: "https://api.saygm.com/v1",
				replaceBase: "https://opencode.ai/inference/openai/v1",
				url: "https://amr-link.open-design.ai/v1/chat/completions",
			}),
		).toBe("https://api.saygm.com/v1/chat/completions");
	});

	test("a version path is not doubled", () => {
		expect(
			ontoTarget({
				baseURL: "https://api.saygm.com/v1",
				url: "https://api.saygm.com/v1/chat/completions?x=1",
			}),
		).toBe("https://api.saygm.com/v1/chat/completions?x=1");
	});

	test("the base it was last sent to decides the path", () => {
		expect(
			ontoTarget({
				baseURL: "https://api.cline.bot/api/v1",
				replaceBase: "https://api.saygm.com/v1",
				url: "https://api.saygm.com/v1/chat/completions",
			}),
		).toBe("https://api.cline.bot/api/v1/chat/completions");
	});

	test("a base the request does not name is never guessed from", () => {
		// The live shape: a walk whose binding had moved sent this request to
		// SayGM's host while it still carried Cline's path, and `/api/v1` came
		// along with it. The endpoint is what follows the version segment.
		expect(
			ontoTarget({
				baseURL: "https://api.saygm.com/v1",
				url: "https://api.cline.bot/api/v1/chat/completions",
			}),
		).toBe("https://api.saygm.com/v1/chat/completions");
	});

	test("a version path the connector already carries is not doubled", () => {
		// This is the shape that 404'd the live session: the stub's `/v1` plus
		// opencode's own `/inference/openai/v1` produced `/v1/v1/...`.
		expect(
			ontoTarget({
				baseURL: "https://opencode.ai/inference/openai/v1",
				url: "https://balancer.invalid/v1/chat/completions",
			}),
		).toBe("https://opencode.ai/inference/openai/v1/chat/completions");
		expect(
			ontoTarget({
				baseURL: "https://api.saygm.com/v1",
				url: "https://balancer.invalid/v1/chat/completions",
			}),
		).toBe("https://api.saygm.com/v1/chat/completions");
	});
});

describe("use toggle", () => {
	async function twoProviders() {
		const db = freshDb();
		const registry: Record<string, HookCallback> = {};
		const offered = (providerID: string) => ({
			enabled: true,
			limit: { context: 200_000, output: 4096 },
			modelID: "deepseek-v4.1-flash",
			name: "DeepSeek V4.1 Flash",
			package: PACKAGE,
			providerID,
			settings: { baseURL: `https://${providerID}.invalid/v1` },
			type: "chat",
		});
		const ctx = {
			model: { list: async () => ({ data: [offered("p1"), offered("p2")] }) },
			rpc: {
				register: async (
					_definition: unknown,
					registered: Record<string, unknown>,
				) => ({
					...registered,
					events: { emit: async () => {} },
				}),
			},
			session: {
				hook: async (name: string, callback: HookCallback) => {
					registry[name] = callback;
					return { dispose: async () => {} };
				},
			},
		};
		saveAccount(db, "p1", "a", apiAuth("sk-1"));
		saveAccount(db, "p2", "a", apiAuth("sk-2"));
		setBalancingEnabled(db, true);
		invalidateCatalog();
		await registerHooks({ ctx: ctx as unknown as Context, db });
		return { ctx: ctx as unknown as Context, db, registry };
	}

	const request = (sessionID: string) => ({
		agent: "build",
		headers: {} as Record<string, string>,
		kind: "chat",
		model: BALANCER,
		sessionID,
	});

	test("activating the same pending credential again returns the next request to the order", async () => {
		const { db, registry } = await twoProviders();
		writeUse(db, { alias: "a", providerID: "p2" });
		expect(usePinFor(db)).toMatchObject({ alias: "a", providerID: "p2" });
		writeUse(db, { alias: "a", providerID: "p2" });
		expect(usePinFor(db)).toBeUndefined();

		const event = request("use-toggle");
		await registry["model.request"](event);
		expect((event as { baseURL?: string }).baseURL).toBe(
			"https://p1.invalid/v1",
		);
		expect(event.headers.authorization).toBe("Bearer sk-1");
	});
});

describe("use pick across concurrent sessions and the active marker", () => {
	const offered = (providerID: string, modelID = "alpha-1") => ({
		enabled: true,
		limit: { context: 1_000_000, output: 4096 },
		modelID,
		name: modelID,
		package: PACKAGE,
		providerID,
		settings: { baseURL: `https://${providerID}.invalid/v1` },
		type: "chat",
	});

	async function setup() {
		const db = freshDb();
		const registry: Record<string, HookCallback> = {};
		const ctx = {
			model: {
				list: async () => ({
					data: [offered("p1"), offered("p2"), offered("p3")],
				}),
			},
			session: {
				hook: async (name: string, callback: HookCallback) => {
					registry[name] = callback;
					return { dispose: async () => {} };
				},
			},
		};
		saveAccount(db, "p1", "a", apiAuth("sk-1"));
		saveAccount(db, "p2", "a", apiAuth("sk-2"));
		saveAccount(db, "p3", "a", apiAuth("sk-3"));
		setBalancingEnabled(db, true);
		invalidateCatalog();
		await registerHooks({ ctx: ctx as unknown as Context, db });
		return { db, registry };
	}

	const send = async (
		registry: Record<string, HookCallback>,
		sessionID: string,
	) => {
		const event = {
			agent: "build",
			headers: {} as Record<string, string>,
			kind: "primary",
			model: { id: "alpha-1", providerID: "balancer" },
			sessionID,
		};
		await registry["model.request"](event);
		return (event as { baseURL?: string }).baseURL;
	};

	test("a pick moves every known session of the row and clears only after the last one", async () => {
		const { db, registry } = await setup();
		// A and B are both known conversations on this row.
		expect(await send(registry, "A")).toBe("https://p1.invalid/v1");
		expect(await send(registry, "B")).toBe("https://p1.invalid/v1");
		writeUse(db, { alias: "a", providerID: "p3" });

		expect(await send(registry, "A")).toBe("https://p3.invalid/v1");
		// B has not moved yet: the pin stays for it.
		expect(usePinFor(db)?.providerID).toBe("p3");
		// A asking again still starts on the picked target.
		expect(await send(registry, "A")).toBe("https://p3.invalid/v1");
		expect(usePinFor(db)?.providerID).toBe("p3");
		// B's next request consumes the last entry: the pin clears.
		expect(await send(registry, "B")).toBe("https://p3.invalid/v1");
		expect(usePinFor(db)).toBeUndefined();
	});

	test("the last of rapid picks wins and no session flips back and forth", async () => {
		const { db, registry } = await setup();
		expect(await send(registry, "A")).toBe("https://p1.invalid/v1");
		expect(await send(registry, "B")).toBe("https://p1.invalid/v1");

		writeUse(db, { alias: "a", providerID: "p3" });
		writeUse(db, { alias: "a", providerID: "p2" });
		writeUse(db, { alias: "a", providerID: "p3" });
		expect(usePinFor(db)?.providerID).toBe("p3");

		const settled = await Promise.all([
			send(registry, "A"),
			send(registry, "B"),
			send(registry, "A"),
			send(registry, "B"),
		]);
		expect(settled).toEqual([
			"https://p3.invalid/v1",
			"https://p3.invalid/v1",
			"https://p3.invalid/v1",
			"https://p3.invalid/v1",
		]);
		expect(usePinFor(db)).toBeUndefined();
		// Both sessions keep the picked target on later requests: no flip-flop.
		expect(await send(registry, "A")).toBe("https://p3.invalid/v1");
		expect(await send(registry, "B")).toBe("https://p3.invalid/v1");
	});

	test("a side call never consumes the pick", async () => {
		const { db, registry } = await setup();
		writeUse(db, { alias: "a", providerID: "p3" });
		const side = {
			agent: "title",
			headers: {} as Record<string, string>,
			kind: "title",
			model: { id: "alpha-1", providerID: "balancer" },
			sessionID: "side-only",
		};
		await registry["model.request"](side);
		expect(usePinFor(db)?.providerID).toBe("p3");
	});

	test("the bind-time marker reports the bound target while working and is cleared by answer and idle", async () => {
		const { db, registry } = await setup();
		const event = {
			agent: "build",
			headers: {} as Record<string, string>,
			kind: "primary",
			model: { id: "alpha-1", providerID: "balancer" },
			request: new Request("https://balancer.invalid/v1/messages", {
				body: JSON.stringify({ messages: [], model: "alpha-1" }),
				headers: { "content-type": "application/json" },
				method: "POST",
			}),
			sessionID: "marker-1",
		};
		await registry["model.request"](event);
		// The bind-time marker is the route the request was just sent to, and the
		// panel labels it working until something answers (last-bound semantics;
		// it is not necessarily the last route that answered).
		expect(servedFor(db, "alpha-1")).toMatchObject({
			providerID: "p1",
			working: true,
		});

		await registry["http.request"](event);
		expect(servedFor(db, "alpha-1")).toMatchObject({
			providerID: "p1",
			working: true,
		});

		// A non-retryable answer stamps the time and stops the working mark.
		await registry["http.response"]({
			agent: "build",
			kind: "primary",
			model: { id: "alpha-1", providerID: "balancer" },
			request: event.request,
			response: new Response("{}", { status: 200 }),
			sessionID: "marker-1",
		});
		expect(servedFor(db, "alpha-1")).toMatchObject({
			providerID: "p1",
			working: false,
		});

		// A new request marks working again, and a refusal that cannot fail
		// over idles the marker without moving its clock.
		const refused = {
			...event,
			request: new Request("https://balancer.invalid/v1/messages", {
				body: JSON.stringify({ messages: [], model: "alpha-1" }),
				headers: { "content-type": "application/json" },
				method: "POST",
			}),
			sessionID: "marker-1",
		};
		await registry["model.request"](refused);
		expect(servedFor(db, "alpha-1")?.working).toBe(true);
		await registry["http.request"](refused);
		await registry["http.response"]({
			agent: "build",
			kind: "primary",
			model: { id: "alpha-1", providerID: "balancer" },
			request: refused.request,
			response: new Response("{}", { status: 400 }),
			sessionID: "marker-1",
		});
		expect(servedFor(db, "alpha-1")?.working).toBe(false);
	});

	test("an aborted failover walk restores the prior marker and stops working", async () => {
		const { db, registry } = await setup();
		const original = globalThis.fetch;
		let calls = 0;
		// Every failover attempt is refused retryably, so the walk exhausts the
		// row and gives up (the aborted walk) with the original refusal.
		globalThis.fetch = (async () => {
			calls += 1;
			return new Response("{}", {
				status: 503,
				statusText: "Service Unavailable",
			});
		}) as unknown as typeof fetch;
		try {
			const first = {
				agent: "build",
				headers: {} as Record<string, string>,
				kind: "primary",
				model: { id: "alpha-1", providerID: "balancer" },
				request: new Request("https://balancer.invalid/v1/messages", {
					body: JSON.stringify({ messages: [], model: "alpha-1" }),
					headers: { "content-type": "application/json" },
					method: "POST",
				}),
				sessionID: "abort-1",
			};
			await registry["model.request"](first);
			await registry["http.request"](first);
			// The first target is bound: the marker names p1 while working.
			expect(servedFor(db, "alpha-1")).toMatchObject({
				providerID: "p1",
				working: true,
			});

			// Every other target refuses too: the walk tries them and gives up
			// with the last refusal, so the marker must return to the original
			// bound target (p1) and stop claiming to be working.
			const refuseEvent = {
				agent: "build",
				kind: "primary",
				model: { id: "alpha-1", providerID: "balancer" },
				request: first.request,
				response: new Response("{}", {
					status: 503,
					statusText: "Service Unavailable",
				}),
				sessionID: "abort-1",
			};
			await registry["http.response"](refuseEvent);
			expect(calls).toBeGreaterThan(0);
			// The event keeps the original refusal (the walk produced no answer).
			expect(refuseEvent.response.status).toBe(503);
			expect(servedFor(db, "alpha-1")).toMatchObject({
				providerID: "p1",
				working: false,
			});
		} finally {
			globalThis.fetch = original;
		}
	});

	test("concurrent same-row sessions mixing a failing provider do not leave a false working marker", async () => {
		const { db, registry } = await setup();
		// p1 refuses (retryable), p2 serves concurrent sessions. After both
		// sessions settle, no marker claims to be working.
		const original = globalThis.fetch;
		globalThis.fetch = (async (input: Request | URL | string) => {
			const request = input instanceof Request ? input : new Request(input);
			if (request.headers.get("authorization") === "Bearer sk-1") {
				return new Response("{}", {
					status: 503,
					statusText: "Service Unavailable",
				});
			}
			return new Response(JSON.stringify({ ok: true }), {
				headers: { "content-type": "application/json" },
				status: 200,
			});
		}) as unknown as typeof fetch;
		try {
			const make = (sessionID: string) => ({
				agent: "build",
				headers: {} as Record<string, string>,
				kind: "primary",
				model: { id: "alpha-1", providerID: "balancer" },
				request: new Request("https://balancer.invalid/v1/messages", {
					body: JSON.stringify({ messages: [], model: "alpha-1" }),
					headers: { "content-type": "application/json" },
					method: "POST",
				}),
				sessionID,
			});
			const a = make("conc-a");
			const b = make("conc-b");
			await registry["model.request"](a);
			await registry["model.request"](b);
			await registry["http.request"](a);
			await registry["http.request"](b);
			const refusal = {
				agent: "build",
				kind: "primary",
				model: { id: "alpha-1", providerID: "balancer" },
				request: a.request,
				response: new Response("{}", {
					status: 503,
					statusText: "Service Unavailable",
				}),
				sessionID: "conc-a",
			};
			await registry["http.response"](refusal);
			// a failed over to p2 and got a successful replacement.
			expect(refusal.response.status).toBe(200);
			await registry["http.response"]({
				agent: "build",
				kind: "primary",
				model: { id: "alpha-1", providerID: "balancer" },
				request: b.request,
				response: new Response(JSON.stringify({ ok: true }), {
					headers: { "content-type": "application/json" },
					status: 200,
				}),
				sessionID: "conc-b",
			});
			expect(servedFor(db, "alpha-1")?.working).toBe(false);
		} finally {
			globalThis.fetch = original;
		}
	});

	test("two sessions on the same row keep both providers in use", async () => {
		const { db, registry } = await setup();
		const make = (sessionID: string) => ({
			agent: "build",
			headers: {} as Record<string, string>,
			kind: "primary",
			model: { id: "alpha-1", providerID: "balancer" },
			request: new Request("https://balancer.invalid/v1/messages", {
				body: JSON.stringify({ messages: [], model: "alpha-1" }),
				headers: { "content-type": "application/json" },
				method: "POST",
			}),
			sessionID,
		});

		const first = make("multi-a");
		await registry["model.request"](first);
		expect((first as { baseURL?: string }).baseURL).toBe(
			"https://p1.invalid/v1",
		);
		// p1 is parked so the other conversation binds to p2 while the first
		// conversation's serving note stays on p1.
		markRateLimited(db, "p1", "a", 60_000, "busy");
		const second = make("multi-b");
		await registry["model.request"](second);
		expect((second as { baseURL?: string }).baseURL).toBe(
			"https://p2.invalid/v1",
		);

		let entries = servedEntries(db);
		expect(entries).toHaveLength(2);
		expect(
			entries.map((entry) => `${entry.sessionID}:${entry.providerID}`).sort(),
		).toEqual(["multi-a:p1", "multi-b:p2"]);
		expect(entries.every((entry) => entry.working === true)).toBe(true);

		await registry["http.response"]({
			agent: "build",
			kind: "primary",
			model: { id: "alpha-1", providerID: "balancer" },
			request: first.request,
			response: new Response("{}", { status: 200 }),
			sessionID: "multi-a",
		});

		entries = servedEntries(db);
		expect(entries).toHaveLength(2);
		expect(servedForSession(db, "alpha-1", "multi-a")).toMatchObject({
			providerID: "p1",
			working: false,
		});
		expect(servedForSession(db, "alpha-1", "multi-b")).toMatchObject({
			providerID: "p2",
			working: true,
		});
	});
});

describe("dispatch routing", () => {
	function dispatchRuntime() {
		return {
			failed: () => {},
			next: async () => undefined,
			prepare: async () => {
				throw new Error("not used");
			},
			served: () => {},
		};
	}

	async function dispatchSetup() {
		const db = freshDb();
		const registry: Record<string, HookCallback> = {};
		saveAccount(db, "p1", "a", apiAuth("sk-1"));
		const ctx = {
			model: {
				list: async () => ({
					data: [
						{
							enabled: true,
							limit: { context: 200_000, output: 4096 },
							modelID: "deepseek-v4.1-flash",
							name: "DeepSeek V4.1 Flash",
							package: PACKAGE,
							providerID: "p1",
							settings: { baseURL: "https://p1.invalid/v1" },
							type: "chat",
						},
					],
				}),
			},
			session: {
				hook: async (name: string, callback: HookCallback) => {
					registry[name] = callback;
					return { dispose: async () => {} };
				},
			},
		};
		(globalThis as Record<symbol, unknown>)[DISPATCH_GLOBAL] =
			dispatchRuntime();
		invalidateCatalog();
		await registerHooks({ ctx: ctx as unknown as Context, db });
		return { ctx, db, registry };
	}

	function targetRequest(headers: Record<string, string>) {
		return new Request("https://p1.invalid/v1/chat/completions", {
			body: JSON.stringify({ messages: [], model: "deepseek-v4.1-flash" }),
			headers,
			method: "POST",
		});
	}

	afterEach(() => {
		delete (globalThis as Record<symbol, unknown>)[DISPATCH_GLOBAL];
	});

	test("model.request adds a dispatch token and leaves baseURL alone", async () => {
		const { registry } = await dispatchSetup();
		const event = {
			agent: "build",
			baseURL: "https://balancer.invalid/v1",
			headers: {} as Record<string, string>,
			kind: "chat",
			model: BALANCER,
			sessionID: "dispatch-1",
		};
		await registry["model.request"](event);

		expect(event.baseURL).toBe("https://balancer.invalid/v1");
		expect(typeof event.headers[DISPATCH_HEADER]).toBe("string");
		expect(event.headers[DISPATCH_HEADER]?.length).toBeGreaterThan(0);
		expect(event.headers[DISPATCH_KIND_HEADER]).toBe("chat");
		// The target credential is not applied to the virtual request; the
		// dispatch provider signs the target it builds.
		expect(event.headers.authorization).toBeUndefined();
	});

	test("http.request skips retargeting and strips dispatch headers", async () => {
		const { registry } = await dispatchSetup();
		const event = {
			agent: "build",
			headers: {} as Record<string, string>,
			kind: "chat",
			model: BALANCER,
			sessionID: "dispatch-2",
		};
		await registry["model.request"](event);
		const token = event.headers[DISPATCH_HEADER];
		const request = targetRequest({
			[DISPATCH_HEADER]: token!,
			[DISPATCH_KIND_HEADER]: "chat",
			authorization: "Bearer target-key",
			"x-opencode-session-id": "sess",
		});
		const before = await request.clone().text();

		await registry["http.request"]({
			agent: "build",
			kind: "chat",
			model: BALANCER,
			request,
			sessionID: "dispatch-2",
		});

		expect(request.url).toBe("https://p1.invalid/v1/chat/completions");
		expect(await request.clone().text()).toBe(before);
		expect(request.headers.get(DISPATCH_HEADER)).toBeNull();
		expect(request.headers.get(DISPATCH_KIND_HEADER)).toBeNull();
		// The target's own credential is left intact.
		expect(request.headers.get("authorization")).toBe("Bearer target-key");
	});

	test("dispatch http.request applies compact-mode threshold trim", async () => {
		const { db, registry } = await dispatchSetup();
		setContextMode(db, "compact");
		setModelLimit(db, "deepseek-v4.1-flash", "5k");
		const modelRequest = {
			agent: "build",
			headers: {} as Record<string, string>,
			kind: "chat",
			model: BALANCER,
			sessionID: "dispatch-trim",
		};
		await registry["model.request"](modelRequest);
		const token = modelRequest.headers[DISPATCH_HEADER]!;
		const filler = (label: string) => label + "x".repeat(8_000);
		const messages = [
			{ content: filler("one"), role: "user" },
			{ content: filler("two"), role: "assistant" },
			{ content: filler("three"), role: "user" },
			{ content: filler("four"), role: "assistant" },
			{ content: filler("five"), role: "user" },
			{ content: filler("six"), role: "assistant" },
		];
		const hookEvent = {
			agent: "build",
			kind: "chat",
			model: BALANCER,
			request: new Request("https://p1.invalid/v1/chat/completions", {
				body: JSON.stringify({
					messages,
					model: "deepseek-v4.1-flash",
				}),
				headers: {
					[DISPATCH_HEADER]: token,
					[DISPATCH_KIND_HEADER]: "chat",
					authorization: "Bearer target-key",
					"content-type": "application/json",
				},
				method: "POST",
			}),
			sessionID: "dispatch-trim",
		};

		await registry["http.request"](hookEvent);

		const trimmed = hookEvent.request;
		expect(trimmed.url).toBe("https://p1.invalid/v1/chat/completions");
		expect(trimmed.headers.get(DISPATCH_HEADER)).toBeNull();
		expect(trimmed.headers.get(DISPATCH_KIND_HEADER)).toBeNull();
		expect(trimmed.headers.get("authorization")).toBe("Bearer target-key");
		const parsed = (await trimmed.clone().json()) as {
			messages: unknown[];
			model: string;
		};
		expect(parsed.model).toBe("deepseek-v4.1-flash");
		expect(parsed.messages.length).toBeGreaterThan(0);
		expect(parsed.messages.length).toBeLessThan(messages.length);
	});

	test("sticky selection prefers the last answered target across protocols", async () => {
		const db = freshDb();
		saveAccount(db, "p1", "a", apiAuth("sk-1"));
		saveAccount(db, "p2", "a", apiAuth("sk-2"));
		const registry: Record<string, HookCallback> = {};
		const ctx = {
			model: {
				list: async () => ({
					data: [
						{
							enabled: true,
							limit: { context: 200_000, output: 4096 },
							modelID: "deepseek-v4.1-flash",
							name: "DeepSeek V4.1 Flash",
							package: PACKAGE,
							providerID: "p1",
							settings: { baseURL: "https://p1.invalid/v1" },
							type: "chat",
						},
						{
							enabled: true,
							limit: { context: 200_000, output: 4096 },
							modelID: "deepseek-v4.1-flash",
							name: "DeepSeek V4.1 Flash",
							package: "@opencode/ai/providers/anthropic-compatible",
							providerID: "p2",
							settings: { baseURL: "https://p2.invalid/v1" },
							type: "chat",
						},
					],
				}),
			},
			session: {
				hook: async (name: string, callback: HookCallback) => {
					registry[name] = callback;
					return { dispose: async () => {} };
				},
			},
		};
		const dispatch = await registerDispatch({
			ctx: ctx as unknown as Context,
			db,
		});
		invalidateCatalog();
		await registerHooks({ ctx: ctx as unknown as Context, db });
		// p2 answered last, so the row starts there even though p1 comes first in
		// the order, and the token must name p2's protocol.
		noteServed(db, "deepseek-v4.1-flash", {
			alias: "a",
			modelID: "deepseek-v4.1-flash",
			providerID: "p2",
		});
		const event = {
			agent: "build",
			headers: {} as Record<string, string>,
			kind: "chat",
			model: BALANCER,
			sessionID: "sticky-dispatch",
		};
		await registry["model.request"](event);
		const token = event.headers[DISPATCH_HEADER]!;
		const runtime = (globalThis as Record<symbol, DispatchRuntime>)[
			DISPATCH_GLOBAL
		]!;
		const target = await runtime.prepare({
			request: targetRequest({}) as never,
			token,
		});
		expect(target.route.providerID).toBe("p2");
		expect(target.packageName).toBe(
			"@opencode/ai/providers/anthropic-compatible",
		);
		await dispatch.dispose();
	});

	test("an all-limited single target keeps its park and idle marker across retries", async () => {
		const { db, registry } = await dispatchSetup();
		markRateLimited(db, "p1", "a", 60_000, "HTTP 429 free limit exceeded");
		const parked = getAccount(db, "p1", "a")?.rateLimitedUntil;
		expect(parked).toBeDefined();
		const row = (sessionID: string) => ({
			agent: "build",
			headers: {} as Record<string, string>,
			kind: "chat",
			model: BALANCER,
			sessionID,
		});

		const first = row("dispatch-parked-1");
		await registry["model.request"](first);
		// Routing still sends a target rather than leaving the call at the stub,
		// but the parked credential must not look unlimited or working before an
		// answer arrives.
		expect(typeof first.headers[DISPATCH_HEADER]).toBe("string");
		expect(getAccount(db, "p1", "a")?.rateLimitedUntil).toBe(parked);
		expect(readLimitedReason(db, "p1", "a")).toBe(
			"HTTP 429 free limit exceeded",
		);
		expect(servedFor(db, "deepseek-v4.1-flash")).toBeUndefined();

		// The host re-enters model.request on the next retry: the marker must not
		// flip back to working/unlimited just because the parked target was tried.
		const second = row("dispatch-parked-2");
		await registry["model.request"](second);
		expect(getAccount(db, "p1", "a")?.rateLimitedUntil).toBe(parked);
		expect(readLimitedReason(db, "p1", "a")).toBe(
			"HTTP 429 free limit exceeded",
		);
		expect(servedFor(db, "deepseek-v4.1-flash")).toBeUndefined();
	});

	test("http.response parks a dispatch failure without replacing it", async () => {
		const { db, registry } = await dispatchSetup();
		const event = {
			agent: "build",
			headers: {} as Record<string, string>,
			kind: "chat",
			model: BALANCER,
			sessionID: "dispatch-3",
		};
		await registry["model.request"](event);
		const request = targetRequest({
			[DISPATCH_HEADER]: event.headers[DISPATCH_HEADER]!,
			[DISPATCH_KIND_HEADER]: "chat",
		});
		await registry["http.request"]({
			agent: "build",
			kind: "chat",
			model: BALANCER,
			request,
			sessionID: "dispatch-3",
		});
		const response = new Response("{}", {
			status: 429,
			statusText: "Too Many Requests",
		});
		const responseEvent = {
			agent: "build",
			kind: "chat",
			model: BALANCER,
			request,
			response,
			sessionID: "dispatch-3",
		};

		await registry["http.response"](responseEvent);

		expect(responseEvent.response).toBe(response);
		expect(responseEvent.response.status).toBe(429);
		expect(getAccount(db, "p1", "a")?.rateLimitedUntil).toBeDefined();
	});

	test("a title dispatch call leaves the primary working marker untouched", async () => {
		const { ctx, db, registry } = await dispatchSetup();
		const sessionID = "dispatch-side-marker";
		const primary = {
			agent: "build",
			headers: {} as Record<string, string>,
			kind: "chat",
			model: BALANCER,
			sessionID,
		};
		await registry["model.request"](primary);
		const before = servedForSession(db, "deepseek-v4.1-flash", sessionID);
		expect(before).toMatchObject({ providerID: "p1", working: true });

		const dispatch = await registerDispatch({
			ctx: ctx as unknown as Context,
			db,
		});
		try {
			const live = (globalThis as Record<symbol, DispatchRuntime>)[
				DISPATCH_GLOBAL
			]!;
			const target = {
				familyKey: "deepseek-v4.1-flash",
				route: {
					account: getAccount(db, "p1", "a"),
					available: true,
					baseURL: "https://p1.invalid/v1",
					modelID: "deepseek-v4.1-flash",
					package: PACKAGE,
					providerID: "p1",
				},
			} as unknown as DispatchTarget;

			const titleSuccess = {
				agent: "title",
				headers: {} as Record<string, string>,
				kind: "title",
				model: BALANCER,
				sessionID,
			};
			await registry["model.request"](titleSuccess);
			live.served({
				target,
				token: titleSuccess.headers[DISPATCH_HEADER]!,
			});
			expect(
				servedForSession(db, "deepseek-v4.1-flash", sessionID),
			).toMatchObject({
				at: before?.at,
				providerID: "p1",
				working: true,
			});

			const titleFailure = {
				agent: "title",
				headers: {} as Record<string, string>,
				kind: "title",
				model: BALANCER,
				sessionID,
			};
			await registry["model.request"](titleFailure);
			live.failed({
				error: { reason: { message: "limited", retryAfterMs: 5_000 } },
				target,
				token: titleFailure.headers[DISPATCH_HEADER]!,
			});
			expect(
				servedForSession(db, "deepseek-v4.1-flash", sessionID),
			).toMatchObject({
				at: before?.at,
				providerID: "p1",
				working: true,
			});
			expect(getAccount(db, "p1", "a")?.rateLimitedUntil).toBeDefined();
		} finally {
			await dispatch.dispose();
		}
	});
});

describe("a parked last-chance target", () => {
	async function setup() {
		const db = freshDb();
		const registry: Record<string, HookCallback> = {};
		const ctx = {
			model: {
				list: async () => ({
					data: [
						{
							enabled: true,
							limit: { context: 200_000, output: 4096 },
							modelID: "deepseek-v4.1-flash",
							name: "DeepSeek V4.1 Flash",
							package: PACKAGE,
							providerID: "p1",
							settings: { baseURL: "https://p1.invalid/v1" },
							type: "chat",
						},
					],
				}),
			},
			session: {
				hook: async (name: string, callback: HookCallback) => {
					registry[name] = callback;
					return { dispose: async () => {} };
				},
			},
		};
		saveAccount(db, "p1", "a", apiAuth("sk-1"));
		setBalancingEnabled(db, true);
		invalidateCatalog();
		await registerHooks({ ctx: ctx as unknown as Context, db });
		return { db, registry };
	}

	const row = (sessionID: string) => ({
		agent: "build",
		headers: {} as Record<string, string>,
		kind: "primary",
		model: { id: "deepseek-v4.1-flash", providerID: "balancer" },
		request: new Request("https://balancer.invalid/v1/chat/completions", {
			body: JSON.stringify({ messages: [], model: "deepseek-v4.1-flash" }),
			headers: { "content-type": "application/json" },
			method: "POST",
		}),
		sessionID,
	});

	test("a quota refusal stays limited and idle on retry, then clears on an answer", async () => {
		const { db, registry } = await setup();
		const first = row("parked-flip-1");
		await registry["model.request"](first);
		expect(servedFor(db, "deepseek-v4.1-flash")).toMatchObject({
			providerID: "p1",
			working: true,
		});
		await registry["http.request"](first);
		expect(first.request.headers.get("authorization")).toBe("Bearer sk-1");

		await registry["http.response"]({
			...first,
			response: new Response("free limit exceeded", {
				status: 429,
				statusText: "Too Many Requests",
			}),
		});
		const parked = getAccount(db, "p1", "a")?.rateLimitedUntil;
		expect(parked).toBeDefined();
		expect(readLimitedReason(db, "p1", "a")).toContain("HTTP 429");
		expect(servedFor(db, "deepseek-v4.1-flash")?.working).toBe(false);

		// Host re-enters model.request with the only target parked: last-chance
		// routing still reaches p1, but must not clear the park or claim working.
		const second = row("parked-flip-2");
		await registry["model.request"](second);
		expect(second.headers.authorization).toBe("Bearer sk-1");
		expect(getAccount(db, "p1", "a")?.rateLimitedUntil).toBe(parked);
		expect(readLimitedReason(db, "p1", "a")).toContain("HTTP 429");
		expect(servedFor(db, "deepseek-v4.1-flash")?.working).not.toBe(true);

		// The HTTP retry for that same parked binding keeps the park too.
		await registry["http.request"](second);
		expect(second.request.headers.get("authorization")).toBe("Bearer sk-1");
		expect(getAccount(db, "p1", "a")?.rateLimitedUntil).toBe(parked);
		expect(servedFor(db, "deepseek-v4.1-flash")?.working).not.toBe(true);

		// A successful answer is what marks the row served and clears the park.
		await registry["http.response"]({
			...second,
			response: new Response("{}", {
				headers: { "content-type": "application/json" },
				status: 200,
			}),
		});
		expect(getAccount(db, "p1", "a")?.rateLimitedUntil).toBeUndefined();
		expect(readLimitedReason(db, "p1", "a")).toBeUndefined();
		expect(servedFor(db, "deepseek-v4.1-flash")).toMatchObject({
			alias: "a",
			providerID: "p1",
			working: false,
		});
	});
});

describe("context across a protocol boundary", () => {
	function sized(role: string, tokens: number, id: string) {
		return {
			content: [{ text: "x".repeat(tokens * 4), type: "text" }],
			id,
			role,
		};
	}

	test("cross-protocol target receives the context-hook-trimmed request", async () => {
		const db = freshDb();
		setContextMode(db, "trim");
		setLimit(db, "0.4");
		setBufferEnforcement(db, "necessary");
		const hook = createRollingHook({
			db,
			recordLog: () => {},
			resolve: () => [
				{ context: 1_000, familyKey: "deepseek-v4.1-flash", providerID: "p1" },
			],
		});
		const original = [
			sized("user", 80, "u1"),
			sized("assistant", 80, "a1"),
			sized("user", 80, "u2"),
			sized("assistant", 80, "a2"),
			sized("user", 80, "u3"),
			sized("assistant", 80, "a3"),
			sized("user", 80, "u4"),
		];
		const contextEvent = {
			messages: original.map((message) => ({ ...message })),
			model: { id: "deepseek-v4.1-flash", providerID: "balancer" },
			sessionID: "cross-protocol",
			system: [],
			tools: {},
		};
		expect(await hook(contextEvent as never)).toBe(true);
		const trimmed = contextEvent.messages as typeof original;
		expect(trimmed.length).toBeLessThan(original.length);

		// The dispatch target speaks another package. Its body builder must see
		// exactly the canonical messages the context hook left behind.
		let seenMessages: unknown;
		const targetModel = {
			id: "deepseek-v4.1-flash",
			provider: "fake",
			route: {
				body: {
					from: (request: { messages?: unknown }) =>
						Effect.sync(() => {
							seenMessages = request.messages;
							return { messages: request.messages };
						}),
					schema: {},
				},
				prepareTransport: () => Effect.succeed({}),
				streamPrepared: () => Effect.succeed({}),
			},
		};
		const fakeRuntime = {
			failed: () => {},
			next: async () => undefined,
			prepare: async () => ({
				familyKey: "deepseek-v4.1-flash",
				model: targetModel,
				packageName: "@opencode/ai/providers/anthropic-compatible",
				request: contextEvent,
				route: {
					account: { alias: "a", providerID: "p1" },
					baseURL: "https://p1.invalid/v1",
					modelID: "deepseek-v4.1-flash",
					package: "@opencode/ai/providers/anthropic-compatible",
					providerID: "p1",
				},
			}),
			served: () => {},
		};
		(globalThis as Record<symbol, unknown>)[DISPATCH_GLOBAL] = fakeRuntime;
		const api = dispatchProviderModel("deepseek-v4.1-flash", {}).api;
		const canonical = {
			http: { headers: { [DISPATCH_HEADER]: "token" } },
			messages: trimmed,
			model: { id: "deepseek-v4.1-flash", providerID: "balancer" },
			system: [],
			tools: [],
		};
		const body = (await Effect.runPromise(
			api.protocol.body.from(canonical as never),
		)) as { messages: unknown };
		expect(seenMessages).toBe(trimmed);
		expect(body.messages).toBe(trimmed);
		delete (globalThis as Record<symbol, unknown>)[DISPATCH_GLOBAL];
	});

	test("cross-protocol target receives the collapsed tool result through dispatch", async () => {
		const db = freshDb();
		setContextMode(db, "rolling");
		setLimit(db, "0.2");
		setBufferEnforcement(db, "necessary");
		setContextKeep(db, "0.05");
		setActiveTurnTrim(db, true);
		setToolResultCollapse(db, true);
		const root = mkdtempSync(join(tmpdir(), "balancer-hooks-collapse-"));
		try {
			const hook = createRollingHook({
				artifacts: createToolArtifactStore({ root }),
				db,
				recordLog: () => {},
				resolve: () => [
					{
						context: 1_000_000,
						familyKey: "deepseek-v4.1-flash",
						providerID: "p1",
					},
				],
			});
			const big = (tokens: number) => "x".repeat(tokens * 4);
			const long = big(150);
			const original = [
				{
					content: [{ text: big(40), type: "text" }],
					id: "u1",
					role: "user",
				},
				{
					content: [{ id: "t1", input: {}, name: "read", type: "tool-call" }],
					id: "c1",
					role: "assistant",
				},
				{
					content: [
						{
							id: "t1",
							name: "read",
							result: { type: "text", value: long },
							type: "tool-result",
						},
					],
					id: "r1",
					role: "tool",
				},
				{
					content: [{ id: "t2", input: {}, name: "read", type: "tool-call" }],
					id: "c2",
					role: "assistant",
				},
				{
					content: [
						{
							id: "t2",
							name: "read",
							result: { type: "text", value: long },
							type: "tool-result",
						},
					],
					id: "r2",
					role: "tool",
				},
			];
			const contextEvent = {
				messages: original.map((message) => structuredClone(message)),
				model: { id: "deepseek-v4.1-flash", providerID: "balancer" },
				sessionID: "cross-protocol-collapse",
				system: [],
				tools: {},
			};
			expect(await hook(contextEvent as never)).toBe(true);
			const collapsed = contextEvent.messages as unknown as {
				content: { result: { type: string; value: unknown } }[];
				role: string;
			}[];
			const toolMessages = collapsed.filter(
				(message) => message.role === "tool",
			);
			expect(toolMessages).toHaveLength(2);
			for (const message of toolMessages) {
				const part = message.content[0];
				expect(part?.result.type).toBe("text");
				const stub = part?.result.value;
				expect(typeof stub).toBe("string");
				expect(stub).toContain(root);
				expect(stub).toContain(
					"[balancer] active-turn trim saved this tool result",
				);
			}
			expect(JSON.stringify(collapsed)).not.toContain(long);

			// The collapsed canonical messages reach a different package's body
			// builder unchanged through the dispatch provider.
			let seenMessages: unknown;
			const targetModel = {
				id: "deepseek-v4.1-flash",
				provider: "fake",
				route: {
					body: {
						from: (request: { messages?: unknown }) =>
							Effect.sync(() => {
								seenMessages = request.messages;
								return { messages: request.messages };
							}),
						schema: {},
					},
					prepareTransport: () => Effect.succeed({}),
					streamPrepared: () => Effect.succeed({}),
				},
			};
			const fakeRuntime = {
				failed: () => {},
				next: async () => undefined,
				prepare: async () => ({
					familyKey: "deepseek-v4.1-flash",
					model: targetModel,
					packageName: "@opencode/ai/providers/anthropic-compatible",
					request: contextEvent,
					route: {
						account: { alias: "a", providerID: "p1" },
						baseURL: "https://p1.invalid/v1",
						modelID: "deepseek-v4.1-flash",
						package: "@opencode/ai/providers/anthropic-compatible",
						providerID: "p1",
					},
				}),
				served: () => {},
			};
			(globalThis as Record<symbol, unknown>)[DISPATCH_GLOBAL] = fakeRuntime;
			try {
				const api = dispatchProviderModel("deepseek-v4.1-flash", {}).api;
				const canonical = {
					http: { headers: { [DISPATCH_HEADER]: "token" } },
					messages: collapsed,
					model: { id: "deepseek-v4.1-flash", providerID: "balancer" },
					system: [],
					tools: [],
				};
				const body = (await Effect.runPromise(
					api.protocol.body.from(canonical as never),
				)) as { messages: unknown };
				expect(seenMessages).toEqual(collapsed);
				expect(body.messages).toEqual(collapsed);
				expect(JSON.stringify(body)).not.toContain(long);
			} finally {
				delete (globalThis as Record<symbol, unknown>)[DISPATCH_GLOBAL];
			}
		} finally {
			rmSync(root, { force: true, recursive: true });
		}
	});
});
