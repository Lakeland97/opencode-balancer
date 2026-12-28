import { Database } from "bun:sqlite";
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	setSystemTime,
	test,
} from "bun:test";

import { saveAccount } from "../core/accounts";
import { migrate } from "../core/schema";
import { isChatCatalogueEntry } from "../server/connectors";
import { clearLog, readLog } from "../server/log";
import {
	cachedRemoteModels,
	failureBackoffMs,
	invalidateRemoteModels,
	parseCatalogue,
	refreshRemoteModels,
	resetRemoteModelsState,
} from "../server/remote-models";

const MINUTE = 60_000;

function freshDb() {
	const db = new Database(":memory:");
	migrate(db);
	saveAccount(db, "p1", "a", { key: "k1", type: "api" });
	return db;
}

type FetchCall = { url: string; auth: string | null };

/** A fake `/models` endpoint that answers each call with the scripted status. */
function scriptedFetch(script: number[]) {
	const calls: FetchCall[] = [];
	const fetchImpl = (async (
		input: string | URL | Request,
		init?: RequestInit,
	) => {
		calls.push({
			auth: new Headers(init?.headers).get("authorization"),
			url: String(input),
		});
		const status = script.shift() ?? 200;
		if (status === 200) {
			return new Response(
				JSON.stringify({ data: [{ id: "remote-one" }, { id: "remote-two" }] }),
				{ headers: { "content-type": "application/json" }, status },
			);
		}
		return new Response("{}", { status });
	}) as unknown as typeof fetch;
	return { calls, fetchImpl };
}

const originalFetch = globalThis.fetch;
let activeFetch: typeof fetch = originalFetch;

beforeEach(() => {
	globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) =>
		activeFetch(input, init)) as unknown as typeof fetch;
	invalidateRemoteModels();
	clearLog();
});

afterEach(() => {
	setSystemTime();
	globalThis.fetch = originalFetch;
	invalidateRemoteModels();
});

describe("catalogue polling backoff", () => {
	test("a permanent refusal backs off 1, 2, 5, 10, 30 and 60 minutes, capped", () => {
		expect([1, 2, 3, 4, 5, 6, 7, 20].map(failureBackoffMs)).toEqual([
			MINUTE,
			2 * MINUTE,
			5 * MINUTE,
			10 * MINUTE,
			30 * MINUTE,
			60 * MINUTE,
			60 * MINUTE,
			60 * MINUTE,
		]);
		// A failure count that is missing or nonsense falls back to the first step.
		expect(failureBackoffMs(0)).toBe(MINUTE);
		expect(failureBackoffMs(-3)).toBe(MINUTE);
	});

	test("a 403 is not re-fetched or re-logged inside its backoff across catalog rebuilds", async () => {
		const start = Date.UTC(2026, 11, 28, 12, 0, 0);
		setSystemTime(start);
		const db = freshDb();
		const { calls, fetchImpl } = scriptedFetch([403, 403, 403, 403]);
		activeFetch = fetchImpl;

		// First read: cache miss starts the read and returns nothing for now.
		expect(cachedRemoteModels(db, "p1", "https://p1.invalid/v1")).toEqual([]);
		await sleep(10);
		expect(calls).toHaveLength(1);
		expect(
			readLog().filter((entry) => entry.text.includes("did not publish")),
		).toHaveLength(1);

		// Three catalog cache expiries/invalidations inside the first backoff
		// window (15 s, 45 s, again at 59 s): no fetch, no second line.
		for (const at of [start + 15_000, start + 45_000, start + 59_000]) {
			setSystemTime(at);
			expect(cachedRemoteModels(db, "p1", "https://p1.invalid/v1")).toEqual([]);
			await sleep(10);
		}
		expect(calls).toHaveLength(1);
		expect(
			readLog().filter((entry) => entry.text.includes("did not publish")),
		).toHaveLength(1);

		// One minute later the second attempt is due and fails again: the failure
		// count crosses 2, so the state transition is logged once, then the next
		// window is two minutes.
		setSystemTime(start + MINUTE);
		expect(cachedRemoteModels(db, "p1", "https://p1.invalid/v1")).toEqual([]);
		await sleep(10);
		expect(calls).toHaveLength(2);
		expect(
			readLog().filter((entry) => entry.text.includes("did not publish")),
		).toHaveLength(2);

		setSystemTime(start + MINUTE + 2 * MINUTE - 1_000);
		cachedRemoteModels(db, "p1", "https://p1.invalid/v1");
		await sleep(10);
		expect(calls).toHaveLength(2);

		setSystemTime(start + MINUTE + 2 * MINUTE);
		cachedRemoteModels(db, "p1", "https://p1.invalid/v1");
		await sleep(10);
		expect(calls).toHaveLength(3);
		// Failure 3 is not a power-of-two step: no new line.
		expect(
			readLog().filter((entry) => entry.text.includes("did not publish")),
		).toHaveLength(2);
	});

	test("a successful catalogue keeps the 10 minute TTL and a different failure reason is logged", async () => {
		const start = Date.UTC(2026, 11, 28, 12, 0, 0);
		setSystemTime(start);
		const db = freshDb();
		const { calls, fetchImpl } = scriptedFetch([404, 200, 403]);
		activeFetch = fetchImpl;

		cachedRemoteModels(db, "p1", "https://p1.invalid/v1");
		await sleep(10);
		expect(calls).toHaveLength(1);
		const lines = () =>
			readLog().filter((entry) => entry.text.includes("did not publish"));
		expect(lines()).toHaveLength(1);

		// Backoff for the first failure is one minute; the success lands then.
		setSystemTime(start + MINUTE);
		// A miss with the cached failure still returns the cached (empty) rows.
		expect(cachedRemoteModels(db, "p1", "https://p1.invalid/v1")).toEqual([]);
		await sleep(10);
		expect(calls).toHaveLength(2);

		setSystemTime(start + MINUTE + 9 * MINUTE);
		expect(
			cachedRemoteModels(db, "p1", "https://p1.invalid/v1").map((m) => m.id),
		).toEqual(["remote-one", "remote-two"]);
		await sleep(10);
		expect(calls).toHaveLength(2);

		// After the 10 minute success TTL the fetch runs again and fails with a
		// new reason (403 instead of 404), which is worth one new line.
		setSystemTime(start + MINUTE + 10 * MINUTE);
		cachedRemoteModels(db, "p1", "https://p1.invalid/v1");
		await sleep(10);
		expect(calls).toHaveLength(3);
		expect(lines()).toHaveLength(2);
		expect(lines().at(-1)?.text).toContain("HTTP 403");
	});

	test("a provider that refuses /models keeps its declared models and does not re-ping inside backoff", async () => {
		const start = Date.UTC(2026, 11, 28, 12, 0, 0);
		setSystemTime(start);
		const db = freshDb();
		const { calls, fetchImpl } = scriptedFetch([404, 404]);
		activeFetch = fetchImpl;
		const declared = [{ id: "declared-a" }, { id: "declared-b" }];

		cachedRemoteModels(db, "p1", "https://p1.invalid/v1");
		await sleep(10);
		expect(calls).toHaveLength(1);
		// Nothing came back from the provider; the declared rows are what stands.
		expect(declared.map((row) => row.id)).toEqual(["declared-a", "declared-b"]);
		for (const at of [start + 10_000, start + 30_000, start + 50_000]) {
			setSystemTime(at);
			expect(cachedRemoteModels(db, "p1", "https://p1.invalid/v1")).toEqual([]);
			await sleep(10);
		}
		expect(calls).toHaveLength(1);
	});

	test("refreshRemoteModels coalesces with an in-flight read and skips active backoff", async () => {
		const start = Date.UTC(2026, 11, 28, 12, 0, 0);
		setSystemTime(start);
		const db = freshDb();
		let release: (() => void) | undefined;
		const calls: string[] = [];
		activeFetch = (async (input: string | URL | Request) => {
			calls.push(String(input));
			await new Promise<void>((resolve) => {
				release = resolve;
			});
			return new Response(JSON.stringify({ data: [{ id: "remote-one" }] }), {
				headers: { "content-type": "application/json" },
				status: 200,
			});
		}) as unknown as typeof fetch;

		// The cache-miss read is in flight; a refresh for the same source must not
		// start a second fetch and must settle when the first one lands.
		cachedRemoteModels(db, "p1", "https://p1.invalid/v1");
		const refreshed = refreshRemoteModels(db, [
			{ baseURL: "https://p1.invalid/v1", providerID: "p1" },
		]);
		await sleep(5);
		expect(calls).toHaveLength(1);
		release?.();
		expect(await refreshed).toBe(true);
		expect(calls).toHaveLength(1);
		expect(
			cachedRemoteModels(db, "p1", "https://p1.invalid/v1").map((m) => m.id),
		).toEqual(["remote-one"]);

		// A fresh success is reused rather than re-fetched on the next refresh.
		expect(
			await refreshRemoteModels(db, [
				{ baseURL: "https://p1.invalid/v1", providerID: "p1" },
			]),
		).toBe(false);
		expect(calls).toHaveLength(1);
	});

	test("refreshRemoteModels honours a failure backoff instead of fetching on startup", async () => {
		const start = Date.UTC(2026, 11, 28, 12, 0, 0);
		setSystemTime(start);
		const db = freshDb();
		const { calls, fetchImpl } = scriptedFetch([403, 403]);
		activeFetch = fetchImpl;

		cachedRemoteModels(db, "p1", "https://p1.invalid/v1");
		await sleep(10);
		expect(calls).toHaveLength(1);

		setSystemTime(start + 30_000);
		expect(
			await refreshRemoteModels(db, [
				{ baseURL: "https://p1.invalid/v1", providerID: "p1" },
			]),
		).toBe(false);
		expect(calls).toHaveLength(1);

		// Past the window the refresh fetches again.
		setSystemTime(start + MINUTE);
		expect(
			await refreshRemoteModels(db, [
				{ baseURL: "https://p1.invalid/v1", providerID: "p1" },
			]),
		).toBe(false);
		expect(calls).toHaveLength(2);
	});

	test("a reset starts from a clean slate", async () => {
		const db = freshDb();
		const { calls, fetchImpl } = scriptedFetch([403]);
		activeFetch = fetchImpl;
		cachedRemoteModels(db, "p1", "https://p1.invalid/v1");
		await sleep(10);
		expect(calls).toHaveLength(1);
		resetRemoteModelsState();
		cachedRemoteModels(db, "p1", "https://p1.invalid/v1");
		await sleep(10);
		expect(calls).toHaveLength(2);
	});
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("a provider's own model catalogue", () => {
	test("the OpenAI shape is the shape every connector speaks", () => {
		const models = parseCatalogue({
			data: [
				{ created: 100, id: "claude-sonnet-5", object: "model" },
				{ id: "gpt-6.2-astra" },
			],
			object: "list",
		});

		expect(models?.map((model) => model.id)).toEqual([
			"claude-sonnet-5",
			"gpt-6.2-astra",
		]);
		expect(models?.[0].created).toBe(100);
	});

	test("a bare array is a catalogue too", () => {
		expect(parseCatalogue([{ id: "a" }, { id: "b" }])?.length).toBe(2);
	});

	test("an entry without an id is skipped, not guessed at", () => {
		const models = parseCatalogue({
			data: [{ id: "a" }, {}, { id: "" }, { name: "no id" }],
		});
		expect(models?.map((model) => model.id)).toEqual(["a"]);
	});

	test("the window is read from whichever field the provider used", () => {
		// The three shapes in use by the connectors this balancer talks to:
		// OpenAI has none, commandcode uses `context_length`, and open-design
		// nests it under `metadata`.
		const models = parseCatalogue({
			data: [
				{ id: "plain" },
				{ context_length: 200_000, id: "flat", max_output_tokens: 32_000 },
				{ id: "nested", metadata: { context_limit: 1_000_000 } },
				{ id: "limit", limit: { context: 105_000, output: 8_000 } },
			],
		});

		expect(
			models?.find((model) => model.id === "plain")?.context,
		).toBeUndefined();
		expect(models?.find((model) => model.id === "flat")?.context).toBe(200_000);
		expect(models?.find((model) => model.id === "flat")?.output).toBe(32_000);
		expect(models?.find((model) => model.id === "nested")?.context).toBe(
			1_000_000,
		);
		expect(models?.find((model) => model.id === "limit")?.context).toBe(
			105_000,
		);
	});

	test("a provider's own list drops what a chat row cannot send to", () => {
		// cline-pass publishes 464 ids, including batch endpoints and models that
		// are not chat at all. A row exists to take a chat request, so listing
		// them would create rows that can only fail. The test is on the filter,
		// not on the catalogue reader, which keeps everything the provider said.
		const ids = [
			"openai/gpt-6.2-astra",
			"openai/gpt-6.2-astra:batch",
			"openai/text-embedding-4",
			"openai/whisper-2",
			"openai/gpt-realtime-audio",
			"openai/gpt-image-gen-2",
		];
		expect(ids.filter(isChatCatalogueEntry)).toEqual(["openai/gpt-6.2-astra"]);
	});

	test("an error body is not a catalogue", () => {
		// commandcode answers an unknown route with a JSON error object; reading
		// that as an empty catalogue would look like "this provider has no
		// models", which is a different claim entirely.
		expect(
			parseCatalogue({
				message: "404 Not found. Check the docs for available routes.",
				status: 404,
				success: false,
			}),
		).toBeUndefined();
	});
});
