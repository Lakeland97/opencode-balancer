import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";

import {
	setBufferEnforcement,
	setContextKeep,
	setContextMode,
	setLimit,
} from "../core/context";
import type { ActiveContextMessage } from "../core/rolling";
import {
	estimateMessageTokens,
	estimateOverheadTokens,
	estimateRequestTokens,
	rollMessages,
} from "../core/rolling";
import { migrate } from "../core/schema";
import { registerCompaction } from "../server/compaction";
import { invalidateCatalog } from "../server/connectors";
import type { SessionTarget } from "../server/hooks";
import { clearLog, readLog } from "../server/log";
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
		expect(
			estimateOverheadTokens({
				messages: [message("user", 100, "u"), message("assistant", 100, "a")],
				system: [{ text: big(100), type: "text" }],
				tools: {
					read: { description: "read a file", input: { type: "object" } },
				},
			}),
		).toBe(108);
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

	test("keeps the crossing turn whole rather than dropping the previous exchange", () => {
		// Walking back from the newest message, the last two (u3 and a2) fit in
		// the keep but u2 would push it over. The raw cut lands inside u2's turn;
		// snapping forward to u3 would discard the whole previous turn and leave
		// only the new question, so the crossing turn is kept whole.
		const messages = [
			message("user", 1_000, "u1"),
			message("assistant", 1_000, "a1"),
			message("user", 1_000, "u2"),
			message("assistant", 1_000, "a2"),
			message("user", 1_000, "u3"),
		];

		const fitted = rollMessages(messages, 2_500);

		expect(fitted?.dropped).toBe(2);
		expect(fitted?.messages.map((entry) => entry.id)).toEqual([
			"u2",
			"a2",
			"u3",
		]);
		expect(fitted?.keptTokens).toBe(3_000);
	});

	test("retains a large previous turn when a new user message follows it", () => {
		// A single assistant/tool turn can exceed the keep by itself; the next
		// user message must not collapse the request to just that question.
		const messages = [
			message("user", 1_000, "u1"),
			message("assistant", 1_000, "a1"),
			message("user", 1_000, "u2"),
			message("assistant", 9_000, "a2"),
			message("user", 1_000, "u3"),
		];

		const fitted = rollMessages(messages, 5_000);

		expect(fitted?.dropped).toBe(2);
		expect(fitted?.messages.map((entry) => entry.id)).toEqual([
			"u2",
			"a2",
			"u3",
		]);
		expect(fitted?.keptTokens).toBe(11_000);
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

	test("drops an oversized first turn when later turns exist", () => {
		// The crossing turn is the very first one, so keeping it whole would mean
		// dropping nothing; fall back to the next later user turn.
		const messages = [
			message("user", 5_000, "u1"),
			message("assistant", 100, "a1"),
			message("user", 100, "u2"),
			message("assistant", 100, "a2"),
			message("user", 100, "u3"),
		];

		const fitted = rollMessages(messages, 500);

		expect(fitted?.dropped).toBe(2);
		expect(fitted?.messages.map((entry) => entry.id)).toEqual([
			"u2",
			"a2",
			"u3",
		]);
		expect(fitted?.keptTokens).toBe(300);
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

/** The same small setup in trim mode: the limit is the whole message budget. */
function trimDb(limit = "0.2") {
	const db = freshDb();
	setContextMode(db, "trim");
	setLimit(db, limit);
	setBufferEnforcement(db, "necessary");
	return db;
}

function hookFor(
	db: Database,
	targets: SessionTarget[] = [TARGET],
	sessionContext?: (
		sessionID: string,
	) => Promise<readonly ActiveContextMessage[] | undefined>,
) {
	const logs: string[] = [];
	const hook = createRollingHook({
		db,
		recordLog: (kind, text) => logs.push(`${kind}: ${text}`),
		resolve: () => targets,
		...(sessionContext ? { sessionContext } : {}),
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

	test("uses OpenCode's measured prompt plus only the messages added since it", async () => {
		// The previous assistant step measured 180 tokens (including output and
		// reasoning), and one 30-token user message arrived after it. Counting the
		// event's own messages would see only 80 tokens, under the 200 limit.
		const db = rollingDb("0.2", "0.05");
		const measured = [
			{
				id: "a1",
				model: { id: "deepseek-v4.1-flash", providerID: "balancer" },
				tokens: {
					cache: { read: 50, write: 10 },
					input: 80,
					output: 20,
					reasoning: 20,
				},
				type: "assistant",
			},
		];
		const { hook, logs } = hookFor(db, [TARGET], async () => measured);
		const messages = [
			sized("user", 50, "u1"),
			{ content: [], id: "a1", role: "assistant" },
			sized("user", 30, "u3"),
		];
		const event = contextEvent(messages);

		expect(await hook(event)).toBe(true);
		expect(event.messages.map((entry) => entry.id)).toEqual(["u3"]);
		expect(logs).toHaveLength(1);
		expect(logs[0]).toContain("reached 210 of 200");
	});

	test("uses the newest measured assistant and ignores stale measurements", async () => {
		const db = rollingDb("0.2", "0.05");
		const measured = [
			{
				id: "old",
				model: { id: "deepseek-v4.1-flash", providerID: "balancer" },
				tokens: {
					cache: { read: 9_000, write: 0 },
					input: 0,
					output: 0,
					reasoning: 0,
				},
				type: "assistant",
			},
			{
				id: "a1",
				model: { id: "deepseek-v4.1-flash", providerID: "balancer" },
				tokens: {
					cache: { read: 50, write: 10 },
					input: 80,
					output: 20,
					reasoning: 20,
				},
				type: "assistant",
			},
		];
		const { hook, logs } = hookFor(db, [TARGET], async () => measured);
		const messages = [
			sized("user", 50, "u1"),
			{ content: [], id: "a1", role: "assistant" },
			sized("user", 30, "u3"),
		];
		const event = contextEvent(messages);

		expect(await hook(event)).toBe(true);
		expect(logs[0]).toContain("reached 210 of 200");
	});

	test("falls back to counting the request when OpenCode has no measured step", async () => {
		const db = rollingDb();
		const { hook, logs } = hookFor(db, [TARGET], async () => [
			{ id: "u1", text: "hello", type: "user" },
		]);
		const messages = [
			sized("user", 80, "u1"),
			sized("assistant", 80, "a1"),
			sized("user", 80, "u2"),
			sized("assistant", 80, "a2"),
			sized("user", 80, "u3"),
		];
		const event = contextEvent(messages);

		expect(await hook(event)).toBe(true);
		expect(event.messages.map((entry) => entry.id)).toEqual(["u2", "a2", "u3"]);
		expect(logs[0]).toContain("reached 400 of 200");
	});

	test("drops the head at the crossing turn rather than leaving only the newest question", async () => {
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
		expect(event.messages.map((entry) => entry.id)).toEqual(["u2", "a2", "u3"]);
		expect(logs).toHaveLength(1);
		expect(logs[0]).toContain("compact:");
		expect(logs[0]).toContain("rolling dropped 2 older messages");
		expect(logs[0]).toContain("keeping 240");
	});

	test("a share keep is measured against the effective context limit", async () => {
		// A 200-token limit with a 10% keep: the keep is 20 tokens of that limit,
		// not 10% of the target's 1000-token window (100) or 10% of the declared
		// 1M. With the window-derived keep, the prior exchange would fit and stay.
		const db = rollingDb("0.2", "10%");
		const narrow: SessionTarget = { ...TARGET, context: 1_000 };
		const { hook, logs } = hookFor(db, [narrow]);
		const messages = [
			sized("user", 80, "u1"),
			sized("assistant", 20, "a1"),
			sized("user", 80, "u2"),
			sized("assistant", 20, "a2"),
			sized("user", 80, "u3"),
		];
		const event = contextEvent(messages);

		expect(await hook(event)).toBe(true);
		expect(event.messages.map((entry) => entry.id)).toEqual(["u3"]);
		expect(logs).toHaveLength(1);
		expect(logs[0]).toContain("keeping 80");
	});

	test("a 50% keep uses the configured 350k limit, not the declared 1M window", async () => {
		// Limit 0.35k = 350 tokens; 50% keep = 175 tokens, not 50% of 1M.
		const db = rollingDb("0.35", "50%");
		const { hook, logs } = hookFor(db);
		const messages = [
			sized("user", 100, "u1"),
			sized("assistant", 100, "a1"),
			sized("user", 50, "u2"),
			sized("assistant", 50, "a2"),
			sized("user", 50, "u3"),
		];
		const event = contextEvent(messages);

		expect(await hook(event)).toBe(true);
		expect(event.messages.map((entry) => entry.id)).toEqual(["u2", "a2", "u3"]);
		expect(logs).toHaveLength(1);
		expect(logs[0]).toContain("keeping 150");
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
		expect(together.messages.map((entry) => entry.id)).toEqual([
			"u2",
			"a2",
			"u3",
			"a3",
		]);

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

describe("the trim context hook", () => {
	test("leaves a request under the limit untouched in trim mode", async () => {
		const db = trimDb();
		const { hook, logs } = hookFor(db);
		const messages = [sized("user", 50, "u1"), sized("assistant", 50, "a1")];
		const event = contextEvent(messages);

		expect(await hook(event)).toBe(false);
		expect(event.messages).toEqual(messages);
		expect(logs).toEqual([]);
	});

	test("trim keeps the full threshold instead of shrinking to the rolling keep", async () => {
		const messages = [
			sized("user", 80, "u1"),
			sized("assistant", 80, "a1"),
			sized("user", 80, "u2"),
			sized("assistant", 80, "a2"),
			sized("user", 80, "u3"),
			sized("assistant", 80, "a3"),
		];
		// 480 tokens over a 400-token limit: trim keeps everything that fits
		// (320), while rolling down to a 50-token keep keeps only the newest turn.
		const trim = trimDb("0.4");
		const trimHook = hookFor(trim);
		const trimEvent = contextEvent(messages);
		expect(await trimHook.hook(trimEvent)).toBe(true);
		expect(trimEvent.messages.map((entry) => entry.id)).toEqual([
			"u2",
			"a2",
			"u3",
			"a3",
		]);
		expect(trimHook.logs[0]).toContain("reached 480 of 400 tokens");
		expect(trimHook.logs[0]).toContain(
			"trim dropped 2 older messages, keeping 320",
		);

		const rolling = rollingDb("0.4", "0.05");
		const rollingHook = hookFor(rolling);
		const rollingEvent = contextEvent(messages);
		expect(await rollingHook.hook(rollingEvent)).toBe(true);
		expect(rollingEvent.messages.map((entry) => entry.id)).toEqual([
			"u3",
			"a3",
		]);
		expect(trimEvent.messages.length).toBeGreaterThan(
			rollingEvent.messages.length,
		);
	});

	test("trim subtracts system and tools overhead from the message budget", async () => {
		const db = trimDb("0.3");
		const { hook, logs } = hookFor(db);
		const messages = [
			sized("user", 30, "u1"),
			sized("assistant", 30, "a1"),
			sized("user", 30, "u2"),
			sized("assistant", 30, "a2"),
			sized("user", 30, "u3"),
			sized("assistant", 30, "a3"),
		];
		const event = {
			...contextEvent(messages),
			// System 150 plus one tool of 4 + 96 + 16 = 116 characters (29) = 179.
			system: [{ text: big(150), type: "text" }],
			tools: {
				read: {
					description: "x".repeat(96),
					input: { type: "object" },
				},
			},
		};
		expect(estimateOverheadTokens(event)).toBe(179);
		expect(estimateRequestTokens(event)).toBe(359);

		expect(await hook(event)).toBe(true);
		expect(event.messages.map((entry) => entry.id)).toEqual([
			"u2",
			"a2",
			"u3",
			"a3",
		]);
		expect(logs[0]).toContain("reached 359 of 300 tokens");
		expect(logs[0]).toContain("trim dropped 2 older messages, keeping 120");
	});

	test("leaves the request untouched when overhead leaves no message budget", async () => {
		const db = trimDb("0.1");
		const { hook, logs } = hookFor(db);
		const messages = [
			sized("user", 20, "u1"),
			sized("assistant", 20, "a1"),
			sized("user", 20, "u2"),
		];
		const event = {
			...contextEvent(messages),
			system: [{ text: big(100), type: "text" }],
		};

		expect(estimateOverheadTokens(event)).toBe(100);
		expect(await hook(event)).toBe(false);
		expect(event.messages).toEqual(messages);
		expect(logs).toEqual([]);
	});

	test("leaves a request with no safe cut untouched in trim mode", async () => {
		const db = trimDb();
		const { hook, logs } = hookFor(db);
		const messages = [sized("assistant", 150, "a1"), sized("tool", 150, "t1")];
		const event = contextEvent(messages);

		expect(await hook(event)).toBe(false);
		expect(event.messages).toEqual(messages);
		expect(logs).toEqual([]);
	});

	test("keeps whole turns, tool calls and the newest turn in trim mode", async () => {
		const db = trimDb();
		const { hook, logs } = hookFor(db);
		const messages = [
			sized("user", 100, "u1"),
			sized("assistant", 100, "a1"),
			sized("user", 50, "u2"),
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
						result: { type: "text", value: big(500) },
						type: "tool-result",
					},
				],
				id: "r1",
				role: "tool",
			},
		];
		const original = messages.map((entry) => entry.id);
		const event = contextEvent(messages);

		expect(await hook(event)).toBe(true);
		expect(event.messages.map((entry) => entry.id)).toEqual(["u2", "a2", "r1"]);
		expect(event.messages[0]?.role).toBe("user");
		expect(event.messages[2]?.role).toBe("tool");
		// The stored conversation is untouched; only the request on its way out
		// carries the cut.
		expect(messages.map((entry) => entry.id)).toEqual(original);
		expect(messages).toHaveLength(5);
		expect(logs[0]).toContain("trim dropped 2 older messages");
	});

	test("keeps the crossing turn whole instead of cutting it to fit exactly", async () => {
		const db = trimDb("0.15");
		const { hook, logs } = hookFor(db);
		const messages = [
			sized("user", 50, "u1"),
			sized("assistant", 50, "a1"),
			sized("user", 50, "u2"),
			sized("assistant", 50, "a2"),
			sized("user", 50, "u3"),
			sized("assistant", 50, "a3"),
		];
		const event = contextEvent(messages);

		expect(await hook(event)).toBe(true);
		expect(event.messages.map((entry) => entry.id)).toEqual([
			"u2",
			"a2",
			"u3",
			"a3",
		]);
		expect(logs[0]).toContain("trim dropped 2 older messages, keeping 200");
	});

	test("trim uses OpenCode's measured context trigger like rolling", async () => {
		const db = trimDb();
		const measured = [
			{
				id: "a1",
				model: { id: "deepseek-v4.1-flash", providerID: "balancer" },
				tokens: {
					cache: { read: 50, write: 10 },
					input: 80,
					output: 20,
					reasoning: 20,
				},
				type: "assistant",
			},
		];
		const { hook, logs } = hookFor(db, [TARGET], async () => measured);
		const messages = [
			sized("user", 110, "u1"),
			{ content: [], id: "a1", role: "assistant" },
			sized("user", 110, "u3"),
		];
		const event = contextEvent(messages);

		// Raw estimate is 220; the measured prompt is 180 + the 110 added since.
		expect(await hook(event)).toBe(true);
		expect(event.messages.map((entry) => entry.id)).toEqual(["u3"]);
		expect(logs[0]).toContain("reached 290 of 200 tokens");
	});

	test("trim trusts a measured prompt under the limit over the raw estimate", async () => {
		const db = trimDb();
		const measured = [
			{
				id: "a1",
				model: { id: "deepseek-v4.1-flash", providerID: "balancer" },
				tokens: { input: 50 },
				type: "assistant",
			},
		];
		const { hook, logs } = hookFor(db, [TARGET], async () => measured);
		const messages = [
			sized("user", 160, "u1"),
			{ content: [], id: "a1", role: "assistant" },
			sized("user", 60, "u3"),
		];
		const event = contextEvent(messages);

		// Raw estimate is 220 over the 200-token limit, but the measured prompt
		// is 50 + 60 = 110: the measured trigger is the one that decides.
		expect(await hook(event)).toBe(false);
		expect(event.messages).toEqual(messages);
		expect(logs).toEqual([]);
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

		expect(event.messages.map((entry) => entry.id)).toEqual(["u2", "a2", "u3"]);
		expect(readLog().some((entry) => entry.text.includes("rolling"))).toBe(
			true,
		);
		expect(compacted).toBe(0);
	});

	test("registerCompaction installs a context hook that trims without compacting", async () => {
		clearLog();
		const db = trimDb();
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

		expect(event.messages.map((entry) => entry.id)).toEqual(["u2", "a2", "u3"]);
		expect(readLog().some((entry) => entry.text.includes("trim"))).toBe(true);
		expect(readLog().some((entry) => entry.text.includes("rolling"))).toBe(
			false,
		);
		expect(compacted).toBe(0);
	});
});
