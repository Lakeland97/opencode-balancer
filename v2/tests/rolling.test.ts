import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";

import {
	setBufferEnforcement,
	setContextKeep,
	setContextMode,
	setLimit,
} from "../core/context";
import {
	estimateMessageTokens,
	estimateRequestTokens,
	rollMessages,
} from "../core/rolling";
import { migrate } from "../core/schema";
import { registerCompaction } from "../server/compaction";
import { invalidateCatalog } from "../server/connectors";
import type { SessionTarget } from "../server/hooks";
import { readLog } from "../server/log";
import { createRollingHook, weighTargets } from "../server/rolling";
import { noteSessionRow } from "../server/route-memory";

/** A string that measures exactly `tokens` under the host's four-chars rule. */
function big(tokens: number) {
	return "x".repeat(tokens * 4);
}

type TestMessage = {
	content?: unknown[];
	id?: string;
	role?: string;
};

function message(
	role: string,
	tokens: number,
	id: string,
): TestMessage & { content: unknown[] } {
	return {
		content: [{ text: big(tokens), type: "text" }],
		id,
		role,
	};
}

describe("the host's token estimate", () => {
	test("text measures four characters to a token, rounded", () => {
		expect(estimateMessageTokens(message("user", 100, "m"))).toBe(100);
		// The host rounds at the half, like Math.round: 6 characters is 2, not 1.
		expect(
			estimateMessageTokens({
				content: [{ text: "abcdef", type: "text" }],
				role: "user",
			}),
		).toBe(2);
		expect(
			estimateMessageTokens({
				content: [{ text: "", type: "text" }],
				role: "user",
			}),
		).toBe(0);
	});

	test("reasoning, tool calls and tool results count the way the host counts them", () => {
		// text "abcd" = 1, reasoning "abcdefgh" = 2, and the call's name plus its
		// JSON input "read{}" is 6 characters, rounded to 2.
		expect(
			estimateMessageTokens({
				content: [
					{ text: "abcd", type: "text" },
					{ text: "abcdefgh", type: "reasoning" },
					{ id: "c1", input: {}, name: "read", type: "tool-call" },
				],
				role: "assistant",
			}),
		).toBe(5);

		// A call with no input of its own measures its name alone: "read" = 4.
		expect(
			estimateMessageTokens({
				content: [{ id: "c2", name: "read", type: "tool-call" }],
				role: "assistant",
			}),
		).toBe(1);

		// A content result sums its text parts and charges a fixed figure per
		// file: an image is 1500 and a PDF 2000, whatever its bytes weigh.
		expect(
			estimateMessageTokens({
				content: [
					{
						id: "t1",
						name: "read",
						result: {
							type: "content",
							value: [
								{ text: "abcdefgh", type: "text" },
								{
									mime: "image/png",
									name: "shot.png",
									type: "file",
									uri: "file:///shot.png",
								},
							],
						},
						type: "tool-result",
					},
				],
				role: "tool",
			}),
		).toBe(1_502);
		expect(
			estimateMessageTokens({
				content: [
					{
						id: "t2",
						name: "read",
						result: {
							type: "content",
							value: [
								{
									mime: "application/pdf",
									type: "file",
									uri: "file:///doc.pdf",
								},
								{
									mime: "text/plain",
									type: "file",
									uri: "file:///note.txt",
								},
							],
						},
						type: "tool-result",
					},
				],
				role: "tool",
			}),
		).toBe(2_000);

		// Other result kinds measure their value the same way: a string is read
		// directly and anything else is its JSON.
		expect(
			estimateMessageTokens({
				content: [
					{
						id: "t3",
						name: "read",
						result: { type: "text", value: "abcdefgh" },
						type: "tool-result",
					},
				],
				role: "tool",
			}),
		).toBe(2);
		expect(
			estimateMessageTokens({
				content: [
					{
						id: "t4",
						name: "read",
						result: { type: "json", value: { a: 1 } },
						type: "tool-result",
					},
				],
				role: "tool",
			}),
		).toBe(2);
	});

	test("images and PDFs are charged a fixed figure, and other media nothing", () => {
		expect(
			estimateMessageTokens({
				content: [{ media: { mediaType: "image/png" }, type: "media" }],
				role: "user",
			}),
		).toBe(1_500);
		expect(
			estimateMessageTokens({
				content: [{ media: { mediaType: "application/pdf" }, type: "media" }],
				role: "user",
			}),
		).toBe(2_000);
		expect(
			estimateMessageTokens({
				content: [{ media: { mediaType: "text/plain" }, type: "media" }],
				role: "user",
			}),
		).toBe(0);
		// An asset whose type is only recorded on its source is still charged.
		expect(
			estimateMessageTokens({
				content: [
					{
						media: { source: { mediaType: "image/jpeg" } },
						type: "media",
					},
				],
				role: "user",
			}),
		).toBe(1_500);
	});

	test("compaction checkpoints count their text and effort changes count nothing", () => {
		expect(
			estimateMessageTokens({
				content: [
					{ provider: "p", text: "abcd", type: "compaction" },
					{ type: "effort" },
				],
				role: "assistant",
			}),
		).toBe(1);
		expect(
			estimateMessageTokens({
				content: [{ provider: "p", text: null, type: "compaction" }],
				role: "assistant",
			}),
		).toBe(0);
	});

	test("a request adds the system prompt and tools to its messages", () => {
		// System: 400 characters = 100. One tool: "read" + "read a file" +
		// '{"type":"object"}' = 32 characters = 8. Two messages of 100 = 200.
		const total = estimateRequestTokens({
			messages: [message("user", 100, "u"), message("assistant", 100, "a")],
			system: [{ text: big(100), type: "text" }],
			tools: {
				read: { description: "read a file", input: { type: "object" } },
			},
		});
		expect(total).toBe(308);
	});

	test("a request with no tools or system measures its messages alone", () => {
		expect(
			estimateRequestTokens({ messages: [message("user", 100, "u")] }),
		).toBe(100);
		expect(estimateRequestTokens({ messages: [] })).toBe(0);
	});
});

describe("cutting the conversation to a rolling window", () => {
	test("keeps the newest whole turns from a user boundary", () => {
		const messages = [
			message("user", 1_000, "u1"),
			message("assistant", 1_000, "a1"),
			message("user", 1_000, "u2"),
			message("assistant", 1_000, "a2"),
		];

		const fitted = rollMessages(messages, 2_000);

		expect(fitted?.dropped).toBe(2);
		expect(fitted?.keptTokens).toBe(2_000);
		// The kept messages are the originals, not copies: the host is given the
		// very objects it passed in.
		expect(fitted?.messages).toEqual([messages[2], messages[3]]);
		expect(fitted?.messages[0]).toBe(messages[2]);
	});

	test("snaps forward to the next user message when the cut lands mid-turn", () => {
		// Walking back from the newest message, the last two (a2 and u3) fit in
		// the keep but u2 would push it over. The cut lands inside u2's turn, on
		// a2, so it moves forward to u3 and keeps that turn alone.
		const messages = [
			message("user", 1_000, "u1"),
			message("assistant", 1_000, "a1"),
			message("user", 1_000, "u2"),
			message("assistant", 1_000, "a2"),
			message("user", 1_000, "u3"),
		];

		const fitted = rollMessages(messages, 2_500);

		expect(fitted?.dropped).toBe(4);
		expect(fitted?.messages).toEqual([messages[4]]);
		expect(fitted?.keptTokens).toBe(1_000);
	});

	test("keeps the newest turn whole when it alone overflows the keep", () => {
		// The newest turn is a user question, a tool call and a 5000-token
		// result. Dropping the call or its result would leave the pair broken,
		// and cutting the question away would leave nothing to answer.
		const messages = [
			message("user", 1_000, "u1"),
			message("assistant", 1_000, "a1"),
			message("user", 1_000, "u2"),
			{
				content: [
					{ id: "t1", input: { path: "big" }, name: "read", type: "tool-call" },
				],
				id: "a2",
				role: "assistant",
			},
			{
				content: [
					{
						id: "t1",
						name: "read",
						result: { type: "text", value: big(5_000) },
						type: "tool-result",
					},
				],
				id: "r1",
				role: "tool",
			},
		];

		const fitted = rollMessages(messages, 1_500);

		expect(fitted?.dropped).toBe(2);
		expect(fitted?.messages.map((entry) => entry.id)).toEqual([
			"u2",
			"a2",
			"r1",
		]);
		expect(fitted?.messages[0]?.role).toBe("user");
		expect(fitted?.messages[2]?.role).toBe("tool");
		expect(fitted?.keptTokens).toBe(1_000 + 5 + 5_000);
	});

	test("never opens on a tool result or an assistant reply", () => {
		// The fitting suffix starts at the newest assistant reply, but a turn
		// begins at its user message, so the whole newest turn is kept.
		const messages = [
			message("user", 1_000, "u1"),
			message("assistant", 100, "a1"),
			message("tool", 100, "t1"),
			message("assistant", 100, "a2"),
			message("user", 1_000, "u2"),
			message("assistant", 1_000, "a3"),
			message("tool", 1_000, "t2"),
		];

		const fitted = rollMessages(messages, 2_200);

		expect(fitted?.dropped).toBe(4);
		expect(fitted?.messages.map((entry) => entry.id)).toEqual([
			"u2",
			"a3",
			"t2",
		]);
		expect(fitted?.messages[0]?.role).toBe("user");
	});

	test("a user message that carries only tool results is not a turn boundary", () => {
		const messages: TestMessage[] = [
			message("user", 1_000, "u1"),
			message("assistant", 1_000, "a1"),
			{
				content: [
					{
						id: "t9",
						name: "read",
						result: { type: "text", value: big(500) },
						type: "tool-result",
					},
				],
				id: "tr",
				role: "user",
			},
			message("assistant", 500, "a2"),
			message("user", 500, "u3"),
		];

		const fitted = rollMessages(messages, 1_500);

		// The suffix starting at the tool-result carrier fits, but it answers a
		// call that would be gone; the cut moves on to the next real user turn.
		expect(fitted?.dropped).toBe(4);
		expect(fitted?.messages.map((entry) => entry.id)).toEqual(["u3"]);
	});

	test("leaves a conversation that already fits the keep alone", () => {
		const messages = [
			message("user", 500, "u1"),
			message("assistant", 500, "a1"),
		];
		expect(rollMessages(messages, 2_000)).toBeUndefined();
	});

	test("leaves a conversation with no user boundary alone", () => {
		const messages = [
			message("assistant", 1_000, "a1"),
			message("tool", 1_000, "t1"),
			message("assistant", 1_000, "a2"),
		];
		expect(rollMessages(messages, 1_500)).toBeUndefined();
	});

	test("a keep of zero or less is not a window", () => {
		const messages = [
			message("user", 1_000, "u1"),
			message("assistant", 1_000, "a1"),
		];
		expect(rollMessages(messages, 0)).toBeUndefined();
		expect(rollMessages(messages, -5)).toBeUndefined();
		expect(rollMessages(messages, Number.NaN)).toBeUndefined();
	});
});

function freshDb() {
	const db = new Database(":memory:");
	migrate(db);
	return db;
}

const TARGET: SessionTarget = {
	context: 1_000_000,
	familyKey: "deepseek-v4.1-flash",
	providerID: "p1",
};

/**
 * A database set up for small rolling cases: a 200-token limit with no reserve
 * (the limit already sits under the window) and a 100-token keep, so a handful
 * of literal messages crosses both.
 */
function rollingDb(limit = "0.2", keep = "0.1") {
	const db = freshDb();
	setContextMode(db, "rolling");
	setLimit(db, limit);
	setBufferEnforcement(db, "necessary");
	setContextKeep(db, keep);
	return db;
}

function hookFor(db: Database, targets: SessionTarget[] = [TARGET]) {
	const logs: string[] = [];
	const hook = createRollingHook({
		db,
		recordLog: (kind, text) => logs.push(`${kind}: ${text}`),
		resolve: () => targets,
	});
	return { hook, logs };
}

type FixtureMessage = { content?: unknown; id?: string; role?: string };

function sized(role: string, tokens: number, id: string): FixtureMessage {
	return { content: [{ text: big(tokens), type: "text" }], id, role };
}

function contextEvent(messages: FixtureMessage[], sessionID = "s1") {
	return {
		messages,
		model: { id: "deepseek-v4.1-flash", providerID: "balancer" },
		sessionID,
		system: [],
		tools: {},
	};
}

describe("the rolling context hook", () => {
	test("leaves an over-limit request untouched in compact mode", async () => {
		const db = freshDb();
		setLimit(db, "0.2");
		setBufferEnforcement(db, "necessary");
		setContextKeep(db, "0.1");
		const { hook, logs } = hookFor(db);
		const messages = [
			sized("user", 80, "u1"),
			sized("assistant", 80, "a1"),
			sized("user", 80, "u2"),
			sized("assistant", 80, "a2"),
			sized("user", 80, "u3"),
		];
		const event = contextEvent(messages);

		expect(await hook(event)).toBe(false);
		expect(event.messages).toEqual(messages);
		expect(logs).toEqual([]);
	});

	test("leaves a request under the limit untouched in rolling mode", async () => {
		const db = rollingDb();
		const { hook, logs } = hookFor(db);
		const messages = [sized("user", 50, "u1"), sized("assistant", 50, "a1")];
		const event = contextEvent(messages);

		expect(await hook(event)).toBe(false);
		expect(event.messages).toEqual(messages);
		expect(logs).toEqual([]);
	});

	test("drops the head to the last kept tokens at a user boundary", async () => {
		const db = rollingDb();
		const { hook, logs } = hookFor(db);
		const messages = [
			sized("user", 80, "u1"),
			sized("assistant", 80, "a1"),
			sized("user", 80, "u2"),
			sized("assistant", 80, "a2"),
			sized("user", 80, "u3"),
		];
		const event = contextEvent(messages);

		expect(await hook(event)).toBe(true);
		expect(event.messages.map((entry) => entry.id)).toEqual(["u3"]);
		expect(logs).toHaveLength(1);
		expect(logs[0]).toContain("compact:");
		expect(logs[0]).toContain("rolling dropped 4 older messages");
		expect(logs[0]).toContain("keeping 80");
	});

	test("keeps the newest turn whole when it alone overflows the keep", async () => {
		const db = rollingDb("0.1", "0.05");
		const { hook } = hookFor(db);
		const messages = [
			sized("user", 100, "u1"),
			sized("assistant", 100, "a1"),
			sized("user", 100, "u2"),
			sized("assistant", 100, "a2"),
		];
		const event = contextEvent(messages);

		expect(await hook(event)).toBe(true);
		expect(event.messages.map((entry) => entry.id)).toEqual(["u2", "a2"]);
	});

	test("weighs the smallest threshold across every row the session has run", async () => {
		// 20% of 1M asks for 200k on the 1M row, but the 100k row is clamped to
		// its own window and keeps its 20k reserve: 80k decides.
		const db = freshDb();
		setContextMode(db, "rolling");
		setLimit(db, "20%");
		setBufferEnforcement(db, "necessary");
		setContextKeep(db, "2");
		const roomy: SessionTarget = { ...TARGET, providerID: "p1" };
		const narrow: SessionTarget = {
			...TARGET,
			context: 100_000,
			providerID: "p2",
		};

		expect(
			weighTargets(db, [roomy, narrow]).map((entry) => entry.threshold),
		).toEqual([80_000, 200_000]);

		// 81k tokens: under the 1M row's 200k limit, over the 100k row's 80k.
		const messages = [
			sized("user", 20_000, "u1"),
			sized("assistant", 20_000, "a1"),
			sized("user", 20_000, "u2"),
			sized("assistant", 20_000, "a2"),
			sized("user", 500, "u3"),
			sized("assistant", 500, "a3"),
		];

		const together = contextEvent(messages);
		expect(await hookFor(db, [roomy, narrow]).hook(together)).toBe(true);
		expect(together.messages.map((entry) => entry.id)).toEqual(["u3", "a3"]);

		const alone = contextEvent(messages);
		expect(await hookFor(db, [roomy]).hook(alone)).toBe(false);
		expect(alone.messages).toHaveLength(6);
	});

	test("leaves a request over the limit only by system and tools alone", async () => {
		// The messages fit the keep, so there is nothing to drop; the system
		// prompt is not the conversation and is never cut.
		const db = rollingDb();
		const { hook } = hookFor(db);
		const messages = [sized("user", 50, "u1"), sized("assistant", 50, "a1")];
		const event = {
			...contextEvent(messages),
			system: [{ text: big(200), type: "text" }],
		};

		expect(await hook(event)).toBe(false);
		expect(event.messages).toEqual(messages);
	});

	test("does nothing when the messages already fit the keep", async () => {
		// Over the 200-token limit at 300 tokens, but the keep is 1000 so the
		// whole conversation fits it: rolling trims nothing.
		const db = rollingDb("0.2", "1");
		const { hook } = hookFor(db);
		const messages = [
			sized("user", 100, "u1"),
			sized("assistant", 100, "a1"),
			sized("user", 100, "u2"),
		];
		const event = contextEvent(messages);

		expect(await hook(event)).toBe(false);
		expect(event.messages).toEqual(messages);
	});

	test("leaves a request on another provider alone even in rolling mode", async () => {
		// A session the balancer routed earlier may now be asking a direct
		// provider; the recorded rows still resolve, but this request is not the
		// balancer's to cut, and the host compacts its own providers.
		const db = rollingDb();
		const { hook, logs } = hookFor(db);
		const messages = [
			sized("user", 80, "u1"),
			sized("assistant", 80, "a1"),
			sized("user", 80, "u2"),
			sized("assistant", 80, "a2"),
			sized("user", 80, "u3"),
		];
		const event = {
			...contextEvent(messages),
			model: { id: "claude-direct", providerID: "anthropic" },
		};

		expect(await hook(event)).toBe(false);
		expect(event.messages).toEqual(messages);
		expect(logs).toEqual([]);
	});

	test("leaves a session the balancer never routed alone", async () => {
		const db = rollingDb();
		const { hook } = hookFor(db, []);
		const messages = [
			sized("user", 100, "u1"),
			sized("assistant", 100, "a1"),
			sized("user", 100, "u2"),
		];
		const event = contextEvent(messages);

		expect(await hook(event)).toBe(false);
		expect(event.messages).toEqual(messages);
	});
});

describe("the registered context hook", () => {
	test("registerCompaction installs a context hook that rolls a routed session", async () => {
		const db = rollingDb();
		noteSessionRow(db, "s1", {
			context: 1_000_000,
			familyKey: "deepseek-v4.1-flash",
			providerID: "p1",
		});
		invalidateCatalog();
		const hooks: Record<string, (event: Record<string, unknown>) => unknown> =
			{};
		let compacted = 0;
		const ctx = {
			event: {
				subscribe: async function* () {
					// The watcher's stream ends immediately; this case is about
					// the hook the plugin installs beside it.
				},
			},
			model: { list: async () => ({ data: [] }) },
			provider: { list: async () => ({ data: [] }) },
			session: {
				compact: async () => {
					compacted += 1;
				},
				hook: async (
					name: string,
					callback: (event: Record<string, unknown>) => unknown,
				) => {
					hooks[name] = callback;
					return { dispose: async () => {} };
				},
			},
		} as never;

		await registerCompaction({ ctx, db });

		expect(typeof hooks.context).toBe("function");
		const messages = [
			sized("user", 80, "u1"),
			sized("assistant", 80, "a1"),
			sized("user", 80, "u2"),
			sized("assistant", 80, "a2"),
			sized("user", 80, "u3"),
		];
		const event = contextEvent(messages);
		await hooks.context(event);

		expect(event.messages).toHaveLength(1);
		expect(readLog().some((entry) => entry.text.includes("rolling"))).toBe(
			true,
		);
		expect(compacted).toBe(0);
	});
});
