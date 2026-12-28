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
import { clearLog, readLog } from "../server/log";
import {
	type SyncTrigger,
	watchProviderChanges,
} from "../server/provider-watch";
import {
	cachedRemoteModels,
	invalidateRemoteModels,
} from "../server/remote-models";

type Wire = { push: (type: string) => void; close: () => void };

/**
 * An event stream the test drives one event at a time. It stays open until
 * `close`, so a watcher under test is waiting on real input rather than racing
 * an array that ends immediately.
 */
function channel(): { events: AsyncIterable<{ type: string }>; wire: Wire } {
	const queue: string[] = [];
	let wake: (() => void) | undefined;
	let closed = false;

	const events = (async function* () {
		while (true) {
			if (queue.length === 0) {
				if (closed) return;
				await new Promise<void>((resolve) => {
					wake = resolve;
				});
				continue;
			}
			const next = queue.shift();
			if (next !== undefined) yield { type: next };
		}
	})();

	return {
		events,
		wire: {
			close: () => {
				closed = true;
				wake?.();
			},
			push: (type) => {
				queue.push(type);
				wake?.();
				wake = undefined;
			},
		},
	};
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function harness() {
	const calls: SyncTrigger[] = [];
	const errors: unknown[] = [];
	const { events, wire } = channel();
	const done = watchProviderChanges(events, {
		cooldownMs: 60,
		debounceMs: 10,
		onError: (error) => errors.push(error),
		sync: async (trigger) => {
			calls.push(trigger);
		},
	});
	return { calls, done, errors, wire };
}

describe("watching provider changes", () => {
	test("a burst of provider events becomes one sync", async () => {
		const { calls, done, wire } = harness();
		wire.push("provider.updated");
		wire.push("provider.updated");
		wire.push("config.updated");
		await sleep(40);
		wire.close();
		await done;

		expect(calls).toEqual(["provider"]);
	});

	test("a credential change syncs at once, without waiting for the debounce", async () => {
		const { calls, done, wire } = harness();
		wire.push("credential.updated");
		wire.push("credential.switched");
		await sleep(5);
		wire.close();
		await done;

		expect(calls).toEqual(["credential", "credential"]);
	});

	test("the provider event our own reload emits is not followed", async () => {
		const { calls, done, wire } = harness();
		wire.push("provider.updated");
		await sleep(40);
		expect(calls).toEqual(["provider"]);

		// The echo arrives while the refresh it caused is still quiet.
		wire.push("provider.updated");
		wire.push("config.updated");
		await sleep(20);
		expect(calls).toEqual(["provider"]);

		// Once the cooldown has passed, a real change is followed again.
		await sleep(120);
		wire.push("provider.updated");
		await sleep(40);
		wire.close();
		await done;
		expect(calls).toEqual(["provider", "provider"]);
	});

	test("a failed sync does not stop the watcher", async () => {
		const errors: unknown[] = [];
		const calls: SyncTrigger[] = [];
		const { events, wire } = channel();
		const done = watchProviderChanges(events, {
			cooldownMs: 0,
			debounceMs: 5,
			onError: (error) => errors.push(error),
			sync: async (trigger) => {
				calls.push(trigger);
				if (calls.length === 1) throw new Error("sync failed");
			},
		});

		wire.push("provider.updated");
		await sleep(30);
		wire.push("provider.updated");
		await sleep(30);
		wire.close();
		await done;

		expect(errors).toHaveLength(1);
		expect(calls).toEqual(["provider", "provider"]);
	});
});

describe("provider events and a permanently refusing catalogue", () => {
	const originalFetch = globalThis.fetch;
	let activeFetch: typeof fetch = originalFetch;

	beforeEach(() => {
		// A catalogue read another test started in the background was begun before
		// this case; bumping the generation discards its settlement (so it cannot
		// write an unrelated failure line into this case's log), and the clear
		// starts the case from a fresh log.
		activeFetch = originalFetch;
		invalidateRemoteModels();
		clearLog();
	});

	afterEach(() => {
		setSystemTime();
		globalThis.fetch = originalFetch;
		invalidateRemoteModels();
		clearLog();
	});

	function streamFetch(status: number, calls: string[], delayMs = 0) {
		activeFetch = (async (input: string | URL | Request) => {
			calls.push(String(input));
			if (delayMs > 0) await sleep(delayMs);
			return new Response("{}", { status });
		}) as unknown as typeof fetch;
		globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) =>
			activeFetch(input, init)) as unknown as typeof fetch;
	}

	function freshDb() {
		const db = new Database(":memory:");
		migrate(db);
		saveAccount(db, "p1", "a", { key: "k1", type: "api" });
		return db;
	}

	const lines = () =>
		readLog().filter((entry) => entry.text.includes("did not publish"));

	test("a burst of provider.updated inside the backoff does not re-ping or re-log", async () => {
		const start = Date.UTC(2026, 11, 28, 12, 0, 0);
		setSystemTime(start);
		const db = freshDb();
		const calls: string[] = [];
		streamFetch(403, calls);
		// The catalog rebuild's remote read, which the provider watcher's sync
		// runs after invalidating the catalogue.
		const rebuildCatalog = () => {
			cachedRemoteModels(db, "p1", "https://p1.invalid/v1");
			await0();
			return sleep(10);
		};
		const { events, wire } = channel();
		const done = watchProviderChanges(events, {
			cooldownMs: 20,
			debounceMs: 5,
			sync: async () => {
				await rebuildCatalog();
			},
		});

		wire.push("provider.updated");
		await sleep(60);
		expect(calls).toHaveLength(1);
		expect(lines()).toHaveLength(1);

		// Echoes and fresh events over the next 50 s (cooldown 20 ms long since
		// passed, backoff still active): no second fetch and no second line.
		for (const offset of [10_000, 25_000, 50_000]) {
			setSystemTime(start + offset);
			wire.push("provider.updated");
			await sleep(60);
		}
		expect(calls).toHaveLength(1);
		expect(lines()).toHaveLength(1);

		// After the one minute backoff the next event fetches again once, and the
		// failure count crosses 2 so it is logged once.
		setSystemTime(start + 60_000);
		wire.push("provider.updated");
		await sleep(60);
		expect(calls).toHaveLength(2);
		expect(lines()).toHaveLength(2);
		wire.close();
		await done;
	});

	test("a forward-then-immediate config.updated echo is debounced into one sync", async () => {
		const start = Date.UTC(2026, 11, 28, 12, 0, 0);
		setSystemTime(start);
		const db = freshDb();
		const calls: string[] = [];
		streamFetch(404, calls);
		let syncs = 0;
		const { events, wire } = channel();
		const done = watchProviderChanges(events, {
			cooldownMs: 5,
			debounceMs: 20,
			sync: async () => {
				syncs += 1;
				cachedRemoteModels(db, "p1", "https://p1.invalid/v1");
			},
		});

		// The sync emits its echo immediately; inside the debounce window it joins
		// the pending provider event instead of scheduling a second sync.
		wire.push("provider.updated");
		await sleep(30);
		wire.push("config.updated");
		await sleep(30);
		expect(syncs).toBe(1);
		expect(calls).toHaveLength(1);
		expect(lines()).toHaveLength(1);
		wire.close();
		await done;
	});

	test("a provider.updated arriving during an in-flight catalogue read starts no second fetch", async () => {
		const start = Date.UTC(2026, 11, 28, 12, 0, 0);
		setSystemTime(start);
		const db = freshDb();
		const calls: string[] = [];
		streamFetch(403, calls, 80);
		let syncing = false;
		const { events, wire } = channel();
		const done = watchProviderChanges(events, {
			cooldownMs: 10,
			debounceMs: 5,
			sync: async () => {
				syncing = true;
				cachedRemoteModels(db, "p1", "https://p1.invalid/v1");
				// Keep the sync "in flight" while the next event arrives, as a slow
				// catalog rebuild does in production.
				await sleep(40);
				syncing = false;
			},
		});

		wire.push("provider.updated");
		await sleep(15);
		expect(syncing).toBe(true);
		// The event arrives while the first fetch is still pending and the
		// cooldown has already passed (10 ms < 15 ms): the running sync blocks
		// it anyway, and the shared in-flight read keeps it to one fetch.
		wire.push("provider.updated");
		await sleep(120);
		expect(calls).toHaveLength(1);
		expect(lines()).toHaveLength(1);
		wire.close();
		await done;
	});
});

/** Let the fire-and-forget cache-miss read settle without holding the test. */
function await0() {
	return sleep(0);
}
