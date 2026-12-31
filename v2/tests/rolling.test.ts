import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
	existsSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { saveAccount } from "../core/accounts";
import { saveChain } from "../core/chains";
import * as contextStore from "../core/context";
import {
	readContextKeepTokens,
	requestBudget,
	setBuffer,
	setBufferEnforcement,
	setContextKeep,
	setContextMode,
	setLimit,
	setModelLimit,
} from "../core/context";
import type { ActiveContextMessage } from "../core/rolling";
import * as rollingCore from "../core/rolling";
import {
	estimateMessageTokens,
	estimateOverheadTokens,
	estimateRequestTokens,
	isNewAgentRequest,
	measuredRequestTokens,
	measureRequestTokens,
	normalizeActiveContext,
	rollMessages,
	trimMessages,
} from "../core/rolling";
import { migrate } from "../core/schema";
import { registerCompaction } from "../server/compaction";
import { invalidateCatalog } from "../server/connectors";
import type { SessionTarget } from "../server/hooks";
import { clearLog, readLog } from "../server/log";
import { invalidateRemoteModels } from "../server/remote-models";
import * as rollingServer from "../server/rolling";
import {
	createRollingHook,
	keptIDsForReplay,
	thresholdForTarget,
	weighTargets,
} from "../server/rolling";
import { noteSessionRow, sessionRows } from "../server/route-memory";
import {
	createToolArtifactStore,
	type ToolArtifactStore,
} from "../server/tool-artifacts";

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

	test("trims the oldest steps of one oversized turn under a hard ceiling", () => {
		// One agentic user turn holds several tool exchanges. No earlier user
		// boundary exists to cut at, so the oldest complete exchanges go while
		// the opening question and the newest exchange remain, paired.
		const messages = [
			message("user", 100, "u1"),
			message("assistant", 100, "a0"),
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
						result: { type: "text", value: big(500) },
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
						result: { type: "text", value: big(500) },
						type: "tool-result",
					},
				],
				id: "r2",
				role: "tool",
			},
		];

		// No whole-turn boundary fits the ceiling. The old inner-turn trim is
		// gone: a new request's newest turn is the new prompt, so this case now
		// waits for the server's cannot-fit emergency instead of splitting the
		// turn internally.
		expect(rollMessages(messages, 100, 620)).toBeUndefined();
		expect(trimMessages(messages, 100, 620)).toBeUndefined();
	});

	test("never splits a tool call from its result even under an impossible ceiling", () => {
		const messages = [
			message("user", 100, "u1"),
			message("assistant", 100, "a0"),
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
						result: { type: "text", value: big(500) },
						type: "tool-result",
					},
				],
				id: "r1",
				role: "tool",
			},
		];

		expect(rollMessages(messages, 100, 300)).toBeUndefined();
		expect(trimMessages(messages, 100, 300)).toBeUndefined();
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

		const fitted = rollMessages(messages, 1_500);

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

		const fitted = rollMessages(messages, 300);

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

		const fitted = rollMessages(messages, 500);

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

describe("the new-agent-request predicate", () => {
	const user = (content: unknown, id?: string) => ({
		content,
		id,
		role: "user",
	});
	const active = (id: string, type?: string) => [{ id, type }];

	test("a plain user request opens a turn", () => {
		expect(
			isNewAgentRequest(
				[user([{ text: "hello", type: "text" }], "u1")],
				active("u1", "user"),
			),
		).toBe(true);
		expect(
			isNewAgentRequest(
				[
					user(
						[
							{ text: "look", type: "text" },
							{ media: { mediaType: "image/png" }, type: "media" },
						],
						"u1",
					),
				],
				active("u1", "user"),
			),
		).toBe(true);
		// A real user message may also carry a tool result it is answering.
		expect(
			isNewAgentRequest(
				[
					user(
						[{ text: "and this", type: "text" }, { type: "tool-result" }],
						"u1",
					),
				],
				active("u1", "user"),
			),
		).toBe(true);
	});

	test("tool results, tool roles and assistant replies are continuations", () => {
		expect(isNewAgentRequest([user([{ type: "tool-result" }], "u1")])).toBe(
			false,
		);
		expect(isNewAgentRequest([user([{ type: "tool_result" }], "u1")])).toBe(
			false,
		);
		expect(
			isNewAgentRequest([
				{ content: [{ text: "x", type: "text" }], id: "t1", role: "tool" },
			]),
		).toBe(false);
		expect(
			isNewAgentRequest([
				{ content: [{ text: "x", type: "text" }], id: "a1", role: "assistant" },
			]),
		).toBe(false);
	});

	test("synthetic, control and unknown active types defer", () => {
		for (const type of [
			"synthetic",
			"skill",
			"shell",
			"system",
			"compaction",
		]) {
			expect(
				isNewAgentRequest(
					[user([{ text: "continue", type: "text" }], "u1")],
					active("u1", type),
				),
			).toBe(false);
		}
		// A matched entry whose type cannot be proved a real user also defers.
		expect(
			isNewAgentRequest(
				[user([{ text: "continue", type: "text" }], "u1")],
				[{ id: "u1" }],
			),
		).toBe(false);
	});

	test("shape fallback applies only when the active list lacks the id", () => {
		expect(
			isNewAgentRequest(
				[user([{ text: "new", type: "text" }], "u1")],
				active("other", "synthetic"),
			),
		).toBe(true);
		expect(
			isNewAgentRequest([user([{ text: "new", type: "text" }], "u1")]),
		).toBe(true);
	});

	test("empty messages and empty user content are not requests", () => {
		expect(isNewAgentRequest([])).toBe(false);
		expect(isNewAgentRequest([user([], "u1")])).toBe(false);
		expect(isNewAgentRequest([user("", "u1")])).toBe(false);
		expect(isNewAgentRequest([user("   ", "u1")])).toBe(false);
	});
});

describe("the rolling keep floor and the trim boundary", () => {
	test("a rolling cut that would fall below keep is cancelled", () => {
		const messages = [
			message("user", 200, "u1"),
			message("assistant", 100, "a1"),
			message("user", 20, "u2"),
			message("assistant", 10, "a2"),
			message("user", 10, "u3"),
		];

		expect(rollMessages(messages, 100)).toBeUndefined();
	});

	test("a below-keep cancel is not replaced by an unnecessary emergency", () => {
		const messages = [
			message("user", 200, "u1"),
			message("assistant", 100, "a1"),
			message("user", 20, "u2"),
			message("assistant", 10, "a2"),
			message("user", 10, "u3"),
		];

		// The whole conversation already fits the hard window: the floor cancel
		// must not become a tiny emergency suffix.
		expect(rollMessages(messages, 100, 1_000)).toBeUndefined();
	});

	test("the hard window keeps the oldest suffix that still fits", () => {
		const messages = [
			message("user", 300, "u1"),
			message("assistant", 300, "a1"),
			message("user", 120, "u2"),
			message("assistant", 30, "a2"),
			message("user", 10, "u3"),
			message("assistant", 10, "a3"),
			message("user", 10, "u4"),
		];

		const fitted = rollMessages(messages, 50, 100);

		expect(fitted?.messages.map((entry) => entry.id)).toEqual([
			"u3",
			"a3",
			"u4",
		]);
		expect(fitted?.keptTokens).toBe(30);
		expect(fitted?.dropped).toBe(4);
		expect(fitted?.emergency).toBe("hard-window");
	});

	test("an oversized single turn is left for cannot-fit, not trimmed inside", () => {
		const toolCall = (id: string, call: string) => ({
			content: [{ id: call, input: {}, name: "read", type: "tool-call" }],
			id,
			role: "assistant",
		});
		const toolResult = (id: string, call: string, tokens: number) => ({
			content: [
				{
					id: call,
					name: "read",
					result: { type: "text", value: big(tokens) },
					type: "tool-result",
				},
			],
			id,
			role: "tool",
		});
		const messages = [
			message("user", 100, "u1"),
			message("assistant", 10, "a0"),
			toolCall("c1", "t1"),
			toolResult("r1", "t1", 100),
			toolCall("c2", "t2"),
			toolResult("r2", "t2", 100),
		];

		expect(rollMessages(messages, 20, 150)).toBeUndefined();
		expect(trimMessages(messages, 20, 150)).toBeUndefined();
	});

	test("a normal rolling cut never returns less than keep", () => {
		const cases: Array<{
			keep: number;
			max?: number;
			messages: TestMessage[];
		}> = [
			{
				keep: 300,
				messages: [
					message("user", 500, "u1"),
					message("assistant", 100, "a1"),
					message("user", 100, "u2"),
					message("assistant", 100, "a2"),
					message("user", 100, "u3"),
				],
			},
			{
				keep: 300,
				messages: [
					message("user", 500, "u1"),
					message("assistant", 100, "a1"),
					message("user", 100, "u2"),
				],
			},
			{
				keep: 50,
				max: 400,
				messages: [
					message("user", 300, "u1"),
					message("assistant", 300, "a1"),
					message("user", 10, "u2"),
				],
			},
		];
		for (const entry of cases) {
			const fitted = rollMessages(entry.messages, entry.keep, entry.max);
			if (fitted && fitted.emergency === undefined) {
				expect(fitted.keptTokens).toBeGreaterThanOrEqual(entry.keep);
			}
		}
	});

	test("trim keeps a hard-window boundary or reports the cannot-fit suffix", () => {
		const boundary = trimMessages(
			[
				message("user", 300, "u1"),
				message("assistant", 300, "a1"),
				message("user", 10, "u2"),
			],
			100,
			400,
		);
		expect(boundary?.messages.map((entry) => entry.id)).toEqual(["u2"]);
		expect(boundary?.keptTokens).toBe(10);
		expect(boundary?.emergency).toBeUndefined();

		const stillOver = trimMessages(
			[
				message("user", 300, "u1"),
				message("assistant", 300, "a1"),
				message("user", 500, "u2"),
			],
			100,
			400,
		);
		expect(stillOver?.messages.map((entry) => entry.id)).toEqual(["u2"]);
		expect(stillOver?.keptTokens).toBe(500);
		expect(stillOver?.emergency).toBe("hard-window");

		expect(trimMessages([message("user", 150, "u1")], 10, 100)).toBeUndefined();
	});

	test("trim has no rolling floor", () => {
		const wide = [
			message("user", 80, "u1"),
			message("assistant", 80, "a1"),
			message("user", 80, "u2"),
			message("assistant", 80, "a2"),
			message("user", 80, "u3"),
			message("assistant", 80, "a3"),
		];
		const narrow = [
			message("user", 30, "u1"),
			message("assistant", 30, "a1"),
			message("user", 30, "u2"),
			message("assistant", 30, "a2"),
			message("user", 30, "u3"),
			message("assistant", 30, "a3"),
		];

		const wideTrim = trimMessages(wide, 400);
		expect(wideTrim?.messages.map((entry) => entry.id)).toEqual([
			"u2",
			"a2",
			"u3",
			"a3",
		]);
		expect(wideTrim?.keptTokens).toBe(320);
		// The rolling floor cancels the same below-keep cut.
		expect(rollMessages(wide, 400)).toBeUndefined();

		const narrowTrim = trimMessages(narrow, 121);
		expect(narrowTrim?.messages.map((entry) => entry.id)).toEqual([
			"u2",
			"a2",
			"u3",
			"a3",
		]);
		expect(narrowTrim?.keptTokens).toBe(120);

		const newest = trimMessages(
			[
				message("user", 110, "u1"),
				{ content: [], id: "a1", role: "assistant" },
				message("user", 110, "u3"),
			],
			200,
		);
		expect(newest?.messages.map((entry) => entry.id)).toEqual(["u3"]);
		expect(newest?.keptTokens).toBe(110);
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
	options?: { artifacts?: ToolArtifactStore },
) {
	const logs: string[] = [];
	const hook = createRollingHook({
		db,
		recordLog: (kind, text) => logs.push(`${kind}: ${text}`),
		resolve: () => targets,
		...(sessionContext ? { sessionContext } : {}),
		...(options?.artifacts ? { artifacts: options.artifacts } : {}),
	});
	return { hook, logs };
}

const artifactRoots: string[] = [];

function tempArtifactRoot() {
	const root = mkdtempSync(join(tmpdir(), "balancer-rolling-collapse-"));
	artifactRoots.push(root);
	return root;
}

function fileCount(dir: string): number {
	return readdirSync(dir, { withFileTypes: true }).reduce(
		(count, entry) =>
			count + (entry.isDirectory() ? fileCount(join(dir, entry.name)) : 1),
		0,
	);
}

function stubPaths(stub: string): { path: string; requestPath: string } {
	const resultPrefix = "saved this tool result to ";
	const requestMarker = " and its tool call request to ";
	const callMarker = " (call ";
	const start = stub.indexOf(resultPrefix) + resultPrefix.length;
	const middle = stub.indexOf(requestMarker);
	const end = stub.indexOf(callMarker);
	return {
		path: stub.slice(start, middle),
		requestPath: stub.slice(middle + requestMarker.length, end),
	};
}

afterEach(() => {
	for (const root of artifactRoots.splice(0)) {
		rmSync(root, { force: true, recursive: true });
	}
});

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
		const db = rollingDb("0.2", "0.03");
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
		const db = rollingDb("0.2", "0.03");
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
			sized("user", 100, "u0"),
			sized("assistant", 100, "a0"),
			sized("user", 50, "u1"),
			sized("assistant", 50, "a1"),
			sized("user", 80, "u2"),
			sized("assistant", 20, "a2"),
			sized("user", 50, "u3"),
		];

		expect(readContextKeepTokens(db, 350)).toBe(175);
		const event = contextEvent(messages);

		expect(await hook(event)).toBe(true);
		expect(event.messages.map((entry) => entry.id)).toEqual([
			"u1",
			"a1",
			"u2",
			"a2",
			"u3",
		]);
		expect(logs).toHaveLength(1);
		expect(logs[0]).toContain("keeping 250");
	});

	test("a continuing assistant step is deferred", async () => {
		const db = rollingDb("0.1", "0.05");
		const { hook, logs } = hookFor(db);
		const messages = [
			sized("user", 100, "u1"),
			sized("assistant", 100, "a1"),
			sized("user", 100, "u2"),
			sized("assistant", 100, "a2"),
		];
		const event = contextEvent(messages);

		expect(await hook(event)).toBe(false);
		expect(event.messages).toEqual(messages);
		expect(logs).toEqual([]);
	});

	test("a tool step inside one long agentic turn is deferred, not split", async () => {
		// One user question followed by tool exchanges: the last message is a
		// tool result, so this is a continuation of the active turn. It is sent
		// unchanged even over the target window; the next user prompt decides.
		const db = rollingDb("0.2", "0.1");
		const narrow: SessionTarget = { ...TARGET, context: 250 };
		const { hook, logs } = hookFor(db, [narrow]);
		const toolCall = (id: string, call: string) => ({
			content: [{ id: call, input: {}, name: "read", type: "tool-call" }],
			id,
			role: "assistant",
		});
		const toolResult = (id: string, call: string, tokens: number) => ({
			content: [
				{
					id: call,
					name: "read",
					result: { type: "text", value: big(tokens) },
					type: "tool-result",
				},
			],
			id,
			role: "tool",
		});
		const messages = [
			sized("user", 100, "u1"),
			sized("assistant", 10, "a0"),
			toolCall("c1", "t1"),
			toolResult("r1", "t1", 100),
			toolCall("c2", "t2"),
			toolResult("r2", "t2", 100),
		];
		const event = contextEvent(messages);

		expect(await hook(event)).toBe(false);
		expect(event.messages).toEqual(messages);
		expect(logs).toEqual([]);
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
			sized("user", 500, "u4"),
		];

		const together = contextEvent(messages);
		expect(await hookFor(db, [roomy, narrow]).hook(together)).toBe(true);
		expect(together.messages.map((entry) => entry.id)).toEqual([
			"u2",
			"a2",
			"u3",
			"a3",
			"u4",
		]);

		const alone = contextEvent(messages);
		expect(await hookFor(db, [roomy]).hook(alone)).toBe(false);
		expect(alone.messages).toHaveLength(7);
	});

	test("the published target window caps the limit instead of the declared 1M", () => {
		const db = rollingDb("80%", "20%");
		setBuffer(db, "0");
		setBufferEnforcement(db, "necessary");

		expect(thresholdForTarget(db, { ...TARGET, context: 327_680 })).toBe(
			327_680,
		);
		// A genuinely wider target still uses the 80% limit (800k of 1M).
		expect(thresholdForTarget(db, { ...TARGET, context: 1_048_576 })).toBe(
			800_000,
		);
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
			sized("user", 80, "u4"),
		];
		// 560 tokens over a 400-token limit: trim keeps everything that fits
		// (400), while rolling down to a 20-token keep keeps only the newest turn.
		const coreTrim = trimMessages(messages, 400);
		expect(coreTrim?.messages.map((entry) => entry.id)).toEqual([
			"u2",
			"a2",
			"u3",
			"a3",
			"u4",
		]);
		expect(coreTrim?.keptTokens).toBe(400);
		// The same cut is below a 450-token rolling keep, so rolling cancels it.
		expect(rollMessages(messages, 450)).toBeUndefined();

		const trim = trimDb("0.4");
		const trimHook = hookFor(trim);
		const trimEvent = contextEvent(messages);
		expect(await trimHook.hook(trimEvent)).toBe(true);
		expect(trimEvent.messages.map((entry) => entry.id)).toEqual([
			"u2",
			"a2",
			"u3",
			"a3",
			"u4",
		]);
		expect(trimHook.logs[0]).toContain("reached 560 of 400 tokens");
		expect(trimHook.logs[0]).toContain(
			"trim dropped 2 older messages, keeping 400",
		);

		const rolling = rollingDb("0.4", "0.05");
		const rollingHook = hookFor(rolling);
		const rollingEvent = contextEvent(messages);
		expect(await rollingHook.hook(rollingEvent)).toBe(true);
		expect(rollingEvent.messages.map((entry) => entry.id)).toEqual(["u4"]);
		expect(rollingHook.logs[0]).toContain("keeping 80");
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
			sized("user", 30, "u4"),
		];
		// The same turn-boundary cut is below the rolling keep, so trim's
		// floor-free entry keeps it while rolling cancels it.
		const coreTrim = trimMessages(messages.slice(0, 6), 121);
		expect(coreTrim?.messages.map((entry) => entry.id)).toEqual([
			"u2",
			"a2",
			"u3",
			"a3",
		]);
		expect(coreTrim?.keptTokens).toBe(120);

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
		expect(estimateRequestTokens(event)).toBe(389);

		expect(await hook(event)).toBe(true);
		expect(event.messages.map((entry) => entry.id)).toEqual([
			"u2",
			"a2",
			"u3",
			"a3",
			"u4",
		]);
		expect(logs[0]).toContain("reached 389 of 300 tokens");
		expect(logs[0]).toContain("trim dropped 2 older messages, keeping 150");
	});

	test("trim defers a tool step inside one long agentic turn", async () => {
		const db = trimDb("0.2");
		const narrow: SessionTarget = { ...TARGET, context: 250 };
		const { hook, logs } = hookFor(db, [narrow]);
		const toolCall = (id: string, call: string) => ({
			content: [{ id: call, input: {}, name: "read", type: "tool-call" }],
			id,
			role: "assistant",
		});
		const toolResult = (id: string, call: string, tokens: number) => ({
			content: [
				{
					id: call,
					name: "read",
					result: { type: "text", value: big(tokens) },
					type: "tool-result",
				},
			],
			id,
			role: "tool",
		});
		const messages = [
			sized("user", 100, "u1"),
			sized("assistant", 10, "a0"),
			toolCall("c1", "t1"),
			toolResult("r1", "t1", 100),
			toolCall("c2", "t2"),
			toolResult("r2", "t2", 100),
		];
		const event = contextEvent(messages);

		expect(await hook(event)).toBe(false);
		expect(event.messages).toEqual(messages);
		expect(logs).toEqual([]);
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

	test("trim keeps whole turns and tool calls; the hook defers a tool step", async () => {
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
		const coreTrim = trimMessages(messages, 200);
		expect(coreTrim?.messages.map((entry) => entry.id)).toEqual([
			"u2",
			"a2",
			"r1",
		]);
		expect(coreTrim?.messages[0]?.role).toBe("user");
		expect(coreTrim?.messages[2]?.role).toBe("tool");

		const original = messages.map((entry) => entry.id);
		const event = contextEvent(messages);

		expect(await hook(event)).toBe(false);
		expect(event.messages).toEqual(messages);
		expect(messages.map((entry) => entry.id)).toEqual(original);
		expect(messages).toHaveLength(5);
		expect(logs).toEqual([]);
	});

	test("trim keeps the crossing turn whole; the hook defers an assistant step", async () => {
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
		const coreTrim = trimMessages(messages, 150);
		expect(coreTrim?.messages.map((entry) => entry.id)).toEqual([
			"u2",
			"a2",
			"u3",
			"a3",
		]);
		expect(coreTrim?.keptTokens).toBe(200);

		const event = contextEvent(messages);

		expect(await hook(event)).toBe(false);
		expect(event.messages).toEqual(messages);
		expect(logs).toEqual([]);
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
		const coreTrim = trimMessages(messages, 200);
		expect(coreTrim?.messages.map((entry) => entry.id)).toEqual(["u3"]);
		expect(coreTrim?.keptTokens).toBe(110);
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

function agenticCall(id: string, call: string) {
	return {
		content: [{ id: call, input: {}, name: "read", type: "tool-call" }],
		id,
		role: "assistant",
	};
}

function agenticResult(id: string, call: string, tokens: number) {
	return {
		content: [
			{
				id: call,
				name: "read",
				result: { type: "text", value: big(tokens) },
				type: "tool-result",
			},
		],
		id,
		role: "tool",
	};
}

function mediaMessage(id: string, images: number) {
	return {
		content: Array.from({ length: images }, () => ({
			media: { mediaType: "image/png" },
			type: "media",
		})),
		id,
		role: "user",
	};
}

function measuredAssistant(
	id: string,
	tokens: Record<string, number>,
	providerID = "balancer",
): ActiveContextMessage {
	return {
		id,
		model: { providerID },
		tokens,
		type: "assistant",
	};
}

describe("rolling and trim request timing", () => {
	test("a tool continuation over the limit is deferred", async () => {
		const db = rollingDb();
		const { hook, logs } = hookFor(db);
		const messages = [
			sized("user", 100, "u1"),
			sized("assistant", 100, "a1"),
			sized("user", 100, "u2"),
			agenticCall("c1", "t1"),
			agenticResult("r1", "t1", 100),
		];
		const event = contextEvent(messages);

		expect(await hook(event)).toBe(false);
		expect(event.messages).toEqual(messages);
		expect(logs).toEqual([]);
	});

	test("an assistant continuation is deferred", async () => {
		const db = rollingDb();
		const { hook, logs } = hookFor(db);
		const messages = [sized("user", 100, "u1"), sized("assistant", 200, "a1")];
		const event = contextEvent(messages);

		expect(await hook(event)).toBe(false);
		expect(event.messages).toEqual(messages);
		expect(logs).toEqual([]);
	});

	test("a user message carrying only tool results is deferred", async () => {
		const db = rollingDb();
		const { hook, logs } = hookFor(db);
		const messages = [
			sized("user", 150, "u1"),
			sized("assistant", 150, "a1"),
			{
				content: [{ type: "tool-result" }],
				id: "tr",
				role: "user",
			},
		];
		const event = contextEvent(messages);

		expect(await hook(event)).toBe(false);
		expect(event.messages).toEqual(messages);
		expect(logs).toEqual([]);
	});

	test("a stale measured step cannot cut under keep", async () => {
		const db = rollingDb("0.2", "100");
		const measured = [measuredAssistant("a1", { input: 900 })];
		const { hook, logs } = hookFor(db, [TARGET], async () => measured);
		const messages = [
			sized("user", 40, "u1"),
			{ content: [], id: "a1", role: "assistant" },
			sized("user", 40, "u2"),
		];
		const event = contextEvent(messages);

		expect(await hook(event)).toBe(false);
		expect(event.messages).toEqual(messages);
		expect(logs).toEqual([]);
	});

	test("a tool continuation under the hard window defers when measured is over the threshold", async () => {
		const db = rollingDb();
		const { hook, logs } = hookFor(db);
		const messages = [
			sized("user", 100, "u1"),
			sized("assistant", 100, "a1"),
			sized("user", 100, "u2"),
			agenticCall("c1", "t1"),
			agenticResult("r1", "t1", 100),
		];
		const event = contextEvent(messages);

		expect(await hook(event)).toBe(false);
		expect(event.messages).toEqual(messages);
		expect(logs).toEqual([]);
	});

	test("a tool continuation over the hard window is deferred, not an emergency", async () => {
		const db = rollingDb("0.2", "0.1");
		const narrow: SessionTarget = { ...TARGET, context: 400 };
		const { hook, logs } = hookFor(db, [narrow]);
		const messages = [
			sized("user", 300, "u1"),
			sized("assistant", 300, "a1"),
			sized("user", 100, "u2"),
			agenticCall("c1", "t1"),
			agenticResult("r1", "t1", 100),
		];
		const event = contextEvent(messages);

		expect(await hook(event)).toBe(false);
		expect(event.messages).toEqual(messages);
		expect(logs).toEqual([]);
	});

	test("an assistant continuation over the hard window is deferred", async () => {
		const db = rollingDb("0.2", "0.1");
		const narrow: SessionTarget = { ...TARGET, context: 400 };
		const { hook, logs } = hookFor(db, [narrow]);
		const messages = [
			sized("user", 300, "u1"),
			sized("assistant", 300, "a1"),
			sized("user", 100, "u2"),
			sized("assistant", 100, "a2"),
		];
		const event = contextEvent(messages);

		expect(await hook(event)).toBe(false);
		expect(event.messages).toEqual(messages);
		expect(logs).toEqual([]);
	});

	test("a synthetic output-limit notice over the hard window is deferred", async () => {
		const db = rollingDb("0.2", "0.1");
		const narrow: SessionTarget = { ...TARGET, context: 400 };
		const active = [{ id: "u2", type: "synthetic" }];
		const { hook, logs } = hookFor(db, [narrow], async () => active);
		const messages = [
			sized("user", 300, "u1"),
			sized("assistant", 300, "a1"),
			sized("user", 100, "u2"),
		];
		const event = contextEvent(messages);

		expect(await hook(event)).toBe(false);
		expect(event.messages).toEqual(messages);
		expect(logs).toEqual([]);
	});

	test("skill, shell, system and unknown active types defer", async () => {
		const db = rollingDb("0.2", "0.1");
		const narrow: SessionTarget = { ...TARGET, context: 400 };
		const messages = [
			sized("user", 300, "u1"),
			sized("assistant", 300, "a1"),
			sized("user", 100, "u2"),
		];
		for (const active of [
			[{ id: "u2", type: "skill" }],
			[{ id: "u2", type: "shell" }],
			[{ id: "u2", type: "system" }],
			[{ id: "u2" }],
		]) {
			const { hook, logs } = hookFor(db, [narrow], async () => active);
			const event = contextEvent(messages);
			expect(await hook(event)).toBe(false);
			expect(event.messages).toEqual(messages);
			expect(logs).toEqual([]);
		}
	});

	test("a real user prompt over the hard window cuts and logs an emergency", async () => {
		const db = rollingDb("0.2", "0.1");
		const narrow: SessionTarget = { ...TARGET, context: 400 };
		const { hook, logs } = hookFor(db, [narrow]);
		const messages = [
			sized("user", 300, "u1"),
			sized("assistant", 300, "a1"),
			sized("user", 10, "u2"),
		];
		const event = contextEvent(messages);

		expect(await hook(event)).toBe(true);
		expect(event.messages.map((entry) => entry.id)).toEqual(["u2"]);
		expect(logs).toHaveLength(1);
		expect(logs[0]).toContain("emergency");
		expect(logs[0]).not.toContain("cannot fit");
	});

	test("an untrimmable new request over the hard window logs cannot-fit", async () => {
		const db = rollingDb("0.2", "0.1");
		const narrow: SessionTarget = { ...TARGET, context: 100 };
		const { hook, logs } = hookFor(db, [narrow]);
		const messages = [sized("user", 150, "u1")];
		const event = contextEvent(messages);

		expect(await hook(event)).toBe(false);
		expect(event.messages).toEqual(messages);
		expect(logs).toHaveLength(1);
		expect(logs[0]).toContain("emergency");
		expect(logs[0]).toContain("cannot fit");
	});

	test("a real user request under threshold and under the window does not cut", async () => {
		const db = rollingDb();
		const { hook, logs } = hookFor(db);
		const messages = [
			sized("user", 40, "u1"),
			sized("assistant", 40, "a1"),
			sized("user", 40, "u2"),
		];
		const event = contextEvent(messages);

		expect(await hook(event)).toBe(false);
		expect(event.messages).toEqual(messages);
		expect(logs).toEqual([]);
	});

	test("trim over-window boundary fit logs one emergency", async () => {
		const db = trimDb("0.1");
		const narrow: SessionTarget = { ...TARGET, context: 400 };
		const { hook, logs } = hookFor(db, [narrow]);
		const messages = [
			sized("user", 300, "u1"),
			sized("assistant", 300, "a1"),
			sized("user", 10, "u2"),
		];
		const event = contextEvent(messages);

		expect(await hook(event)).toBe(true);
		expect(event.messages.map((entry) => entry.id)).toEqual(["u2"]);
		expect(logs).toHaveLength(1);
		expect(logs[0]).toContain("emergency");
		expect(logs[0]).not.toContain("cannot fit");
	});

	test("trim over-window cannot-fit logs cannot-fit", async () => {
		const db = trimDb("0.1");
		const narrow: SessionTarget = { ...TARGET, context: 100 };
		const { hook, logs } = hookFor(db, [narrow]);
		const messages = [sized("user", 150, "u1")];
		const event = contextEvent(messages);

		expect(await hook(event)).toBe(false);
		expect(event.messages).toEqual(messages);
		expect(logs).toHaveLength(1);
		expect(logs[0]).toContain("cannot fit");
	});

	test("trim over-window with a non-positive message budget still logs cannot-fit", async () => {
		const db = trimDb("0.3");
		const narrow: SessionTarget = { ...TARGET, context: 400 };
		const { hook, logs } = hookFor(db, [narrow]);
		const messages = [sized("user", 150, "u1")];
		const event = {
			...contextEvent(messages),
			system: [{ text: big(350), type: "text" }],
		};

		expect(await hook(event)).toBe(false);
		expect(event.messages).toEqual(messages);
		expect(logs).toHaveLength(1);
		expect(logs[0]).toContain("cannot fit");
	});

	test("the 10-image measured class cuts whole turns, not image-only", async () => {
		// The live class: a prior measured prompt of 248,924, ten host-style
		// images charged 1,500 each (15,000, not the wire JSON/4 figure), so the
		// trigger total is 263,924. The cut keeps whole turns, at least 50k.
		const db = rollingDb("250k", "50k");
		const measured = [measuredAssistant("a1", { input: 248_924 })];
		const { hook, logs } = hookFor(db, [TARGET], async () => measured);
		const u2 = mediaMessage("u2", 10);
		const messages = [
			sized("user", 100_000, "u0"),
			sized("assistant", 100_000, "a0"),
			sized("user", 48_924, "u1"),
			sized("assistant", 1_000, "a1"),
			u2,
		];
		const event = contextEvent(messages);

		expect(estimateMessageTokens(u2)).toBe(15_000);
		expect(measuredRequestTokens(event, measured)).toBe(263_924);
		expect(await hook(event)).toBe(true);
		expect(event.messages.map((entry) => entry.id)).toEqual(["u1", "a1", "u2"]);
		expect(event.messages[0]?.role).toBe("user");
		expect(logs).toHaveLength(1);
		const kept = estimateRequestTokens({ messages: event.messages });
		expect(kept).toBe(64_924);
		expect(kept).toBeGreaterThanOrEqual(50_000);

		const trim = trimDb("250k");
		const trimHook = hookFor(trim, [TARGET], async () => measured);
		const trimEvent = contextEvent(messages);
		expect(await trimHook.hook(trimEvent)).toBe(true);
		expect(trimEvent.messages.map((entry) => entry.id)).toEqual([
			"u1",
			"a1",
			"u2",
		]);
		expect(trimEvent.messages[0]?.role).toBe("user");
		expect(trimHook.logs).toHaveLength(1);
	});

	test("a retry replays the first cut without a second log", async () => {
		const db = rollingDb("0.2", "0.1");
		const { hook, logs } = hookFor(db);
		const messages = [
			sized("user", 100, "u1"),
			sized("assistant", 100, "a1"),
			sized("user", 100, "u2"),
			sized("assistant", 100, "a2"),
			sized("user", 100, "u3"),
		];
		const first = contextEvent(messages);
		expect(await hook(first)).toBe(true);
		expect(logs).toHaveLength(1);
		const kept = first.messages.map((entry) => entry.id);

		const retry = contextEvent(messages.slice());
		expect(await hook(retry)).toBe(true);
		expect(retry.messages.map((entry) => entry.id)).toEqual(kept);
		expect(logs).toHaveLength(1);
	});

	test("a Compacted re-prepare with a changed head replays the first cut", async () => {
		const db = rollingDb("0.3", "60%");
		const { hook, logs } = hookFor(db);
		const messages = [
			sized("user", 120, "u1"),
			sized("assistant", 120, "a1"),
			sized("user", 120, "u2"),
			sized("assistant", 120, "a2"),
			sized("user", 120, "u3"),
		];
		const first = contextEvent(messages);
		expect(await hook(first)).toBe(true);
		expect(first.messages.map((entry) => entry.id)).toEqual(["u2", "a2", "u3"]);
		expect(logs).toHaveLength(1);

		// A summary replaces the head: the identity no longer matches, but the
		// same last genuine user id does, and every kept id is still present.
		const rebuilt = contextEvent([
			sized("assistant", 20, "s1"),
			sized("assistant", 120, "a1"),
			sized("user", 120, "u2"),
			sized("assistant", 120, "a2"),
			sized("user", 120, "u3"),
		]);
		expect(await hook(rebuilt)).toBe(true);
		expect(rebuilt.messages.map((entry) => entry.id)).toEqual([
			"u2",
			"a2",
			"u3",
		]);
		expect(logs).toHaveLength(1);
	});

	test("a Compacted re-prepare with a missing kept id defers", async () => {
		const db = rollingDb("0.3", "60%");
		const { hook, logs } = hookFor(db);
		const messages = [
			sized("user", 120, "u1"),
			sized("assistant", 120, "a1"),
			sized("user", 120, "u2"),
			sized("assistant", 120, "a2"),
			sized("user", 120, "u3"),
		];
		const first = contextEvent(messages);
		expect(await hook(first)).toBe(true);
		expect(logs).toHaveLength(1);

		// Same user turn, but u2/a2 are gone: there is no complete kept subset
		// to replay, and no index fallback may cut again.
		const rebuilt = contextEvent([
			sized("user", 200, "u0"),
			sized("assistant", 100, "a0"),
			sized("user", 120, "u3"),
		]);
		expect(await hook(rebuilt)).toBe(false);
		expect(rebuilt.messages.map((entry) => entry.id)).toEqual([
			"u0",
			"a0",
			"u3",
		]);
		expect(logs).toHaveLength(1);
	});

	test("a mixed-id cut is not replayable", () => {
		expect(
			keptIDsForReplay([
				{ content: [{ text: "x", type: "text" }], role: "user" },
				{ content: [{ text: "y", type: "text" }], id: "a1", role: "assistant" },
			]),
		).toBeUndefined();
		expect(
			keptIDsForReplay([
				{ content: [{ text: "x", type: "text" }], id: "u1", role: "user" },
				{ content: [{ text: "y", type: "text" }], id: "a1", role: "assistant" },
			]),
		).toEqual(["u1", "a1"]);
	});

	test("an id-less user cut defers a same-fingerprint changed-head retry", async () => {
		const db = rollingDb("0.2", "0.1");
		const { hook, logs } = hookFor(db);
		const prompt = {
			content: [{ text: big(100), type: "text" }],
			role: "user",
		};
		const messages = [
			sized("user", 100, "u1"),
			sized("assistant", 100, "a1"),
			prompt,
		];
		const first = contextEvent(messages);
		expect(await hook(first)).toBe(true);
		expect(first.messages).toEqual([prompt]);
		expect(logs).toHaveLength(1);

		const retry = contextEvent([
			sized("assistant", 50, "s1"),
			sized("assistant", 100, "a1"),
			{ ...prompt, content: prompt.content.slice() },
		]);
		expect(await hook(retry)).toBe(false);
		expect(retry.messages).toHaveLength(3);
		expect(logs).toHaveLength(1);
	});

	test("a retry after a cancel does not start a cut", async () => {
		const db = rollingDb("0.2", "0.1");
		const messages = [
			sized("user", 80, "u1"),
			{ content: [], id: "a1", role: "assistant" },
			sized("user", 70, "u2"),
		];
		let calls = 0;
		const measured = [measuredAssistant("a1", { input: 900 })];
		const { hook, logs } = hookFor(db, [TARGET], async () => {
			calls += 1;
			return calls === 1 ? undefined : measured;
		});

		const first = contextEvent(messages);
		expect(await hook(first)).toBe(false);
		expect(logs).toEqual([]);

		const retry = contextEvent(messages.map((entry) => ({ ...entry })));
		expect(await hook(retry)).toBe(false);
		expect(retry.messages).toHaveLength(3);
		expect(logs).toEqual([]);
	});

	test("a tool continuation first step is deferred", async () => {
		const db = rollingDb();
		const { hook, logs } = hookFor(db);
		const messages = [
			sized("user", 100, "u1"),
			sized("assistant", 100, "a1"),
			sized("user", 100, "u2"),
			agenticCall("c1", "t1"),
			agenticResult("r1", "t1", 100),
		];
		const event = contextEvent(messages);

		expect(await hook(event)).toBe(false);
		expect(event.messages).toEqual(messages);
		expect(logs).toEqual([]);
	});

	test("a new user id after a deferred tool step is a new request", async () => {
		const db = rollingDb();
		const { hook, logs } = hookFor(db);
		const messages = [
			sized("user", 100, "u1"),
			sized("assistant", 100, "a1"),
			sized("user", 100, "u2"),
			agenticCall("c1", "t1"),
			agenticResult("r1", "t1", 100),
		];
		const deferred = contextEvent(messages);
		expect(await hook(deferred)).toBe(false);
		expect(logs).toEqual([]);

		const next = contextEvent([...messages, sized("user", 100, "u3")]);
		expect(await hook(next)).toBe(true);
		expect(next.messages.map((entry) => entry.id)).toEqual(["u3"]);
		expect(logs).toHaveLength(1);
	});
});

describe("active-turn pruning with the mid-turn switch on", () => {
	test("active-turn trim off keeps deferring a tool continuation", async () => {
		const db = rollingDb();
		const { hook, logs } = hookFor(db);
		const sessionID = "ses_active_trim_off";
		const messages = [
			sized("user", 100, "u1"),
			sized("assistant", 100, "a1"),
			sized("user", 100, "u2"),
			agenticCall("c1", "t1"),
			agenticResult("r1", "t1", 100),
		];
		const snapshot = structuredClone(messages);
		const event = contextEvent(messages, sessionID);

		expect(await hook(event)).toBe(false);
		expect(event.messages).toEqual(snapshot);
		expect(logs).toEqual([]);
		const sessionDir = join(
			tmpdir(),
			"opencode-balancer",
			"tool-results",
			createHash("sha256").update(sessionID).digest("hex").slice(0, 32),
		);
		expect(existsSync(sessionDir)).toBe(false);
	});

	test("a tool continuation over the threshold drops older whole turns", async () => {
		const db = rollingDb();
		contextStore.setActiveTurnTrim(db, true);
		const { hook, logs } = hookFor(db);
		const older = [sized("user", 80, "u1"), sized("assistant", 80, "a1")];
		const prompt = sized("user", 20, "u3");
		const base = [...older, prompt];
		const first = contextEvent(base);
		expect(await hook(first)).toBe(false);
		expect(first.messages).toEqual(base);
		expect(logs).toEqual([]);

		const call = agenticCall("c1", "t1");
		const result = agenticResult("r1", "t1", 80);
		const messages = [...base, call, result];
		const event = contextEvent(messages);
		expect(await hook(event)).toBe(true);
		expect(event.messages.map((entry) => entry.id)).toEqual(["u3", "c1", "r1"]);
		expect(event.messages[1]).toBe(call);
		expect(event.messages[2]).toBe(result);
		const callParts = event.messages[1]?.content as {
			id?: string;
			type?: string;
		}[];
		const resultParts = event.messages[2]?.content as {
			id?: string;
			type?: string;
		}[];
		expect(callParts[0]?.type).toBe("tool-call");
		expect(callParts[0]?.id).toBe("t1");
		expect(resultParts[0]?.type).toBe("tool-result");
		expect(resultParts[0]?.id).toBe("t1");
		expect(logs).toHaveLength(1);
		expect(logs[0]).toContain("active turn reached 262 of 200");
		expect(logs[0]).toContain("dropped 2 older messages");
		expect(logs[0]).toContain("collapsed 0");
		expect(logs[0]).toContain("keeping 102");

		const next = contextEvent([...messages, sized("assistant", 10, "a4")]);
		expect(await hook(next)).toBe(true);
		expect(next.messages.map((entry) => entry.id)).toEqual([
			"u3",
			"c1",
			"r1",
			"a4",
		]);
		expect(logs).toHaveLength(1);
	});

	test("an assistant continuation over the threshold drops older whole turns", async () => {
		const db = trimDb("0.5");
		contextStore.setActiveTurnTrim(db, true);
		const { hook, logs } = hookFor(db);
		const older = [sized("user", 150, "u1"), sized("assistant", 150, "a1")];
		const prompt = sized("user", 100, "u2");
		const base = [...older, prompt];
		const first = contextEvent(base);
		expect(await hook(first)).toBe(false);
		expect(logs).toEqual([]);

		const assistant = sized("assistant", 150, "a2");
		const messages = [...base, assistant];
		const event = contextEvent(messages);
		expect(await hook(event)).toBe(true);
		expect(event.messages.map((entry) => entry.id)).toEqual(["u2", "a2"]);
		expect(logs).toHaveLength(1);
		expect(logs[0]).toContain("active turn reached 550 of 500");
		expect(logs[0]).toContain("trim dropped 2 older messages");
		expect(logs[0]).toContain("collapsed 0");
		expect(logs[0]).toContain("keeping 250");
	});

	test("an active turn over the hard window is left whole without collapse", async () => {
		const db = rollingDb("0.2", "0.1");
		contextStore.setActiveTurnTrim(db, true);
		const narrow: SessionTarget = { ...TARGET, context: 250 };
		const { hook, logs } = hookFor(db, [narrow]);
		const call = agenticCall("c1", "t1");
		const result = agenticResult("r1", "t1", 260);
		const messages = [
			sized("user", 80, "u1"),
			sized("assistant", 80, "a1"),
			sized("user", 40, "u2"),
			call,
			result,
		];
		const event = contextEvent(messages);

		expect(await hook(event)).toBe(true);
		expect(event.messages.map((entry) => entry.id)).toEqual(["u2", "c1", "r1"]);
		expect(event.messages[1]).toBe(call);
		expect(event.messages[2]).toBe(result);
		expect(logs).toHaveLength(1);
		expect(logs[0]).toContain("active turn");
		expect(logs[0]).toContain("cannot fit");

		const next = contextEvent([...messages, sized("assistant", 10, "a4")]);
		expect(await hook(next)).toBe(true);
		expect(next.messages.map((entry) => entry.id)).toEqual([
			"u2",
			"c1",
			"r1",
			"a4",
		]);
		expect(logs).toHaveLength(1);

		const noOlderDb = rollingDb("0.2", "0.1");
		contextStore.setActiveTurnTrim(noOlderDb, true);
		const noOlder = hookFor(noOlderDb, [narrow]);
		const noOlderMessages = [
			sized("user", 40, "u2"),
			agenticCall("c1", "t1"),
			agenticResult("r1", "t1", 260),
		];
		const noOlderSnapshot = structuredClone(noOlderMessages);
		const noOlderEvent = contextEvent(noOlderMessages, "s2");
		expect(await noOlder.hook(noOlderEvent)).toBe(false);
		expect(noOlderEvent.messages).toEqual(noOlderSnapshot);
		expect(noOlder.logs).toHaveLength(1);
		expect(noOlder.logs[0]).toContain("active turn");
		expect(noOlder.logs[0]).toContain("cannot fit");
	});

	test("a synthetic user-role notice does not split the active turn", async () => {
		const db = rollingDb("0.5", "0.2");
		contextStore.setActiveTurnTrim(db, true);
		const active = [hostUser("u2", big(100)), hostSynthetic("n1", "continue")];
		const { hook, logs } = hookFor(db, [TARGET], async () => active as never);
		const messages = [
			sized("user", 100, "u1"),
			sized("assistant", 100, "a1"),
			sized("user", 100, "u2"),
			agenticCall("c1", "t1"),
			agenticResult("r1", "t1", 100),
			sized("user", 10, "n1"),
			agenticCall("c2", "t2"),
			agenticResult("r2", "t2", 150),
		];
		const event = contextEvent(messages);

		expect(await hook(event)).toBe(true);
		expect(event.messages.map((entry) => entry.id)).toEqual([
			"u2",
			"c1",
			"r1",
			"n1",
			"c2",
			"r2",
		]);
		expect(logs).toHaveLength(1);
		expect(logs[0]).toContain("dropped 2 older messages");

		const next = contextEvent([...messages, sized("assistant", 10, "a4")]);
		expect(await hook(next)).toBe(true);
		expect(next.messages.map((entry) => entry.id)).toEqual([
			"u2",
			"c1",
			"r1",
			"n1",
			"c2",
			"r2",
			"a4",
		]);
		expect(logs).toHaveLength(1);
	});

	test("hard-window handling runs when measured context is low", async () => {
		const db = rollingDb("0.2", "0.1");
		contextStore.setActiveTurnTrim(db, true);
		const narrow: SessionTarget = { ...TARGET, context: 250 };
		const active = [
			hostUser("u2", big(40)),
			measuredAssistant("a3", { input: 10 }),
		];
		const { hook, logs } = hookFor(db, [narrow], async () => active as never);
		const messages = [
			sized("user", 40, "u2"),
			agenticCall("c1", "t1"),
			agenticResult("r1", "t1", 260),
			{ content: [], id: "a3", role: "assistant" },
		];
		const snapshot = structuredClone(messages);
		const event = contextEvent(messages);
		expect(measuredRequestTokens(event, active as never)).toBe(10);

		expect(await hook(event)).toBe(false);
		expect(event.messages).toEqual(snapshot);
		expect(logs).toHaveLength(1);
		expect(logs[0]).toContain("active turn");
		expect(logs[0]).toContain("cannot fit");
	});

	test("a no-change continuation does not freeze the next continuation", async () => {
		const db = trimDb("0.5");
		contextStore.setActiveTurnTrim(db, true);
		const { hook, logs } = hookFor(db);
		const older = [sized("user", 100, "u1"), sized("assistant", 100, "a1")];
		const prompt = sized("user", 100, "u2");
		const a2 = sized("assistant", 20, "a2");
		const step1Messages = [...older, prompt, a2];
		const snapshot = structuredClone(step1Messages);
		const step1 = contextEvent(step1Messages);
		expect(await hook(step1)).toBe(false);
		expect(step1.messages).toEqual(snapshot);
		expect(logs).toEqual([]);

		const call = agenticCall("c1", "t1");
		const result = agenticResult("r1", "t1", 200);
		const step2 = contextEvent([...step1Messages, call, result]);
		expect(await hook(step2)).toBe(true);
		expect(step2.messages.map((entry) => entry.id)).toEqual([
			"u2",
			"a2",
			"c1",
			"r1",
		]);
		expect(logs).toHaveLength(1);
		expect(logs[0]).toContain("trim dropped 2 older messages");
	});

	test("collapse saves the oldest active-turn tool results and keeps call/result pairing", async () => {
		const db = rollingDb("0.2", "0.05");
		contextStore.setActiveTurnTrim(db, true);
		contextStore.setToolResultCollapse(db, true);
		const root = tempArtifactRoot();
		const { hook, logs } = hookFor(db, [TARGET], undefined, {
			artifacts: createToolArtifactStore({ root }),
		});
		const call1 = agenticCall("c1", "t1");
		const original1 = agenticResult("r1", "t1", 150);
		const call2 = agenticCall("c2", "t2");
		const original2 = agenticResult("r2", "t2", 150);
		const call1Snapshot = structuredClone(call1);
		const call2Snapshot = structuredClone(call2);
		const messages = [
			sized("user", 40, "u1"),
			call1,
			original1,
			call2,
			original2,
		];
		const event = contextEvent(messages);

		expect(await hook(event)).toBe(true);
		expect(event.messages.map((entry) => entry.id)).toEqual([
			"u1",
			"c1",
			"r1",
			"c2",
			"r2",
		]);
		expect(event.messages[1]).toBe(call1);
		expect(event.messages[3]).toBe(call2);
		expect(event.messages[1]).toEqual(call1Snapshot);
		expect(event.messages[3]).toEqual(call2Snapshot);

		for (const [index, callID, messageID, original, request] of [
			[2, "t1", "r1", original1, call1],
			[4, "t2", "r2", original2, call2],
		] as const) {
			const collapsed = event.messages[index] as {
				content: {
					id: string;
					name: string;
					result: { type: string; value: unknown };
					type: string;
				}[];
				id: string;
				role: string;
			};
			expect(collapsed.id).toBe(messageID);
			expect(collapsed.role).toBe("tool");
			const part = collapsed.content[0];
			expect(part?.type).toBe("tool-result");
			expect(part?.id).toBe(callID);
			expect(part?.name).toBe("read");
			expect(part?.result.type).toBe("text");
			const stub = part?.result.value as string;
			expect(typeof stub).toBe("string");
			expect(stub).toContain(root);
			const paths = stubPaths(stub);
			const envelope = JSON.parse(readFileSync(paths.path, "utf8"));
			expect(envelope.message).toEqual(original);
			const requestEnvelope = JSON.parse(
				readFileSync(paths.requestPath, "utf8"),
			);
			expect(requestEnvelope.kind).toBe("request");
			expect(requestEnvelope.message).toEqual(request);
			expect(requestEnvelope.callID).toBe(callID);
		}
		expect(fileCount(root)).toBe(4);
		expect(
			estimateRequestTokens({
				messages: event.messages,
				system: event.system,
				tools: event.tools,
			}),
		).toBeLessThanOrEqual(300);
		expect(logs).toHaveLength(1);
		expect(logs[0]).toContain("collapsed 2");
		expect(logs[0]).toContain("200");
		expect(logs[0]).not.toContain(root);
	});

	test("host 2.7 shape: active-turn collapse follows the measured prompt", async () => {
		for (const mode of ["rolling", "trim"] as const) {
			const db = mode === "rolling" ? rollingDb("1", "20%") : trimDb("1");
			contextStore.setActiveTurnTrim(db, true);
			contextStore.setToolResultCollapse(db, true);
			const root = tempArtifactRoot();
			const system = [{ text: big(100), type: "text" }];
			const tools = {
				shell: { description: "inspect", input: { type: "object" } },
			};
			const messages = [
				{
					content: [{ text: big(200), type: "text" }],
					id: "u1",
					role: "user",
				},
				hostAssistantCall("a1", "call_1", 0),
				hostToolResult("call_1", 300),
				hostAssistantCall("a2", "call_2", 0),
				hostToolResult("call_2", 150),
			];
			const active = [
				hostUser("u1", big(200)),
				hostAssistant("a2", { input: 900 }),
			];
			const event = {
				...contextEvent(messages, `host27-collapse-${mode}`),
				system,
				tools,
			};
			const rawBefore = estimateRequestTokens(event);
			expect(rawBefore).toBeLessThan(1000);
			expect(measuredRequestTokens(event, active as never)).toBe(1050);
			const { hook, logs } = hookFor(
				db,
				[TARGET],
				async () => active as never,
				{
					artifacts: createToolArtifactStore({ root }),
				},
			);
			const before = estimateRequestTokens(event);

			expect(await hook(event)).toBe(true);
			expect(event.messages).toHaveLength(5);
			const first = event.messages[2] as {
				content: { result: { value: unknown } }[];
			};
			const second = event.messages[4] as {
				content: { result: { value: unknown } }[];
			};
			expect(first.content[0]?.result.value).not.toBe(big(300));
			expect(typeof first.content[0]?.result.value).toBe("string");
			expect(first.content[0]?.result.value).toContain(root);
			expect(second.content[0]?.result.value).toBe(big(150));
			const rawAfter = estimateRequestTokens(event);
			expect(rawAfter * 1050).toBeLessThanOrEqual(1000 * before);
			expect(logs).toHaveLength(1);
			expect(logs[0]).toContain("active turn reached 1050 of 1000");
			expect(logs[0]).toContain("collapsed 1");
		}
	});

	test("host 2.7 shape: active-turn collapse scales its target to the measured prompt", async () => {
		for (const mode of ["rolling", "trim"] as const) {
			const db = mode === "rolling" ? rollingDb("1", "20%") : trimDb("1");
			contextStore.setActiveTurnTrim(db, true);
			contextStore.setToolResultCollapse(db, true);
			const root = tempArtifactRoot();
			const system = [{ text: big(100), type: "text" }];
			const tools = {
				shell: { description: "inspect", input: { type: "object" } },
			};
			const messages = [
				{
					content: [{ text: big(200), type: "text" }],
					id: "u1",
					role: "user",
				},
				hostAssistantCall("a1", "call_1", 0),
				hostToolResult("call_1", 500),
				hostAssistantCall("a2", "call_2", 0),
				hostToolResult("call_2", 500),
			];
			const active = [
				hostUser("u1", big(200)),
				hostAssistant("a2", { input: 1490 }),
			];
			const event = {
				...contextEvent(messages, `host27-scale-${mode}`),
				system,
				tools,
			};
			const rawBefore = estimateRequestTokens(event);
			expect(measuredRequestTokens(event, active as never)).toBe(1990);
			const { hook, logs } = hookFor(
				db,
				[TARGET],
				async () => active as never,
				{
					artifacts: createToolArtifactStore({ root }),
				},
			);

			expect(await hook(event)).toBe(true);
			const first = event.messages[2] as {
				content: { result: { value: unknown } }[];
			};
			const second = event.messages[4] as {
				content: { result: { value: unknown } }[];
			};
			expect(typeof first.content[0]?.result.value).toBe("string");
			expect(first.content[0]?.result.value).toContain(root);
			expect(typeof second.content[0]?.result.value).toBe("string");
			expect(second.content[0]?.result.value).toContain(root);
			const rawAfter = estimateRequestTokens(event);
			expect(rawAfter * 1990).toBeLessThanOrEqual(1000 * rawBefore);
			expect(logs).toHaveLength(1);
			expect(logs[0]).toContain("collapsed 2");
		}
	});

	test("host 2.7 shape: replay top-up follows the measured prompt", async () => {
		for (const mode of ["rolling", "trim"] as const) {
			const db = mode === "rolling" ? rollingDb("1", "20%") : trimDb("1");
			contextStore.setActiveTurnTrim(db, true);
			contextStore.setToolResultCollapse(db, true);
			const root = tempArtifactRoot();
			const system = [{ text: big(100), type: "text" }];
			const tools = {
				shell: { description: "inspect", input: { type: "object" } },
			};
			const sessionID = `host27-replay-${mode}`;
			const active: unknown[] = [];
			const { hook, logs } = hookFor(
				db,
				[TARGET],
				async () => active as never,
				{ artifacts: createToolArtifactStore({ root }) },
			);
			const u1 = {
				content: [{ text: big(200), type: "text" }],
				id: "u1",
				role: "user",
			};
			const a1 = hostAssistantCall("a1", "call_1", 0);
			const r1 = hostToolResult("call_1", 500);
			active.push(
				hostUser("u1", big(200)),
				hostAssistant("a1", { input: 800 }),
			);
			const firstEvent = {
				...contextEvent([u1, a1, r1], sessionID),
				system,
				tools,
			};
			expect(measuredRequestTokens(firstEvent, active as never)).toBe(1300);
			expect(await hook(firstEvent)).toBe(true);
			const firstStub = (
				firstEvent.messages[2] as {
					content: { result: { value: unknown } }[];
				}
			).content[0]?.result.value;
			expect(typeof firstStub).toBe("string");
			expect(firstStub).toContain(root);

			const a2 = hostAssistantCall("a2", "call_2", 0);
			const r2 = hostToolResult("call_2", 500);
			active.splice(
				0,
				active.length,
				hostUser("u1", big(200)),
				hostAssistant("a2", { input: 900 }),
			);
			const secondEvent = {
				...contextEvent([u1, a1, r1, a2, r2], sessionID),
				system,
				tools,
			};
			expect(measuredRequestTokens(secondEvent, active as never)).toBe(1400);
			expect(await hook(secondEvent)).toBe(true);
			expect(
				(
					secondEvent.messages[2] as {
						content: { result: { value: unknown } }[];
					}
				).content[0]?.result.value,
			).toBe(firstStub);
			const secondResult = (
				secondEvent.messages[4] as {
					content: { result: { value: unknown } }[];
				}
			).content[0]?.result.value;
			expect(typeof secondResult).toBe("string");
			expect(secondResult).toContain(root);
			expect(logs).toHaveLength(2);
			expect(logs[1]).toContain("active turn replay reached");
			expect(logs[1]).toContain("collapsed 1");
			expect(fileCount(root)).toBe(4);
		}
	});

	test("trim mode cuts a new request when the measured prompt outweighs the raw estimate", async () => {
		const db = trimDb("1");
		const active = [
			{ ...hostAssistant("a1", { input: 900 }), content: [] },
			hostUser("u2", big(200)),
		];
		const messages = [
			sized("user", 300, "u1"),
			{ content: [], id: "a1", role: "assistant" },
			sized("user", 200, "u2"),
		];
		const event = contextEvent(messages);
		expect(estimateRequestTokens(event)).toBe(500);
		expect(measuredRequestTokens(event, active as never)).toBe(1100);
		const { hook, logs } = hookFor(db, [TARGET], async () => active as never);

		expect(await hook(event)).toBe(true);
		expect(event.messages.map((entry) => entry.id)).toEqual(["u2"]);
		expect(logs).toHaveLength(1);
		expect(logs[0]).toContain("trim dropped 2 older messages");
	});

	test("collapse leaves the result intact when the artifact write fails", async () => {
		const db = rollingDb("0.2", "0.05");
		contextStore.setActiveTurnTrim(db, true);
		contextStore.setToolResultCollapse(db, true);
		const parent = tempArtifactRoot();
		const blocked = join(parent, "blocked-root");
		writeFileSync(blocked, "occupied");
		const { hook, logs } = hookFor(db, [TARGET], undefined, {
			artifacts: createToolArtifactStore({ root: blocked }),
		});
		const messages = [
			sized("user", 40, "u1"),
			agenticCall("c1", "t1"),
			agenticResult("r1", "t1", 180),
		];
		const snapshot = structuredClone(messages);
		const event = contextEvent(messages);

		expect(await hook(event)).toBe(false);
		expect(event.messages).toEqual(snapshot);
		expect(logs).toHaveLength(1);
		expect(logs[0]).toContain("collapse failed");
		expect(readFileSync(blocked, "utf8")).toBe("occupied");
		expect(readdirSync(parent)).toEqual(["blocked-root"]);
	});

	test("a corrupt existing artifact leaves the result whole without a stub", async () => {
		const db = rollingDb("0.2", "0.05");
		contextStore.setActiveTurnTrim(db, true);
		contextStore.setToolResultCollapse(db, true);
		const root = tempArtifactRoot();
		const store = createToolArtifactStore({ root });
		const { hook, logs } = hookFor(db, [TARGET], undefined, {
			artifacts: store,
		});
		const result = agenticResult("r1", "t1", 180);
		const messages = [sized("user", 40, "u1"), agenticCall("c1", "t1"), result];
		const keys = rollingServer.replayKeysFor(messages);
		const key = keys[2];
		expect(typeof key).toBe("string");
		const seeded = await store.save({
			key: key as string,
			message: result,
			sessionID: "s1",
		});
		if ("error" in seeded) throw new Error(seeded.error);
		writeFileSync(seeded.path, "{garbage");
		const snapshot = structuredClone(messages);
		const event = contextEvent(messages);

		expect(await hook(event)).toBe(false);
		expect(event.messages).toEqual(snapshot);
		expect(JSON.stringify(event.messages)).not.toContain(
			"saved this tool result",
		);
		expect(logs).toHaveLength(1);
		expect(logs[0]).toContain("existing artifact is unreadable or invalid");
		expect(readFileSync(seeded.path, "utf8")).toBe("{garbage");
	});

	test("multi-part and unkeyable tool results are never collapsed or orphaned", async () => {
		const db = rollingDb("0.2", "0.05");
		contextStore.setActiveTurnTrim(db, true);
		contextStore.setToolResultCollapse(db, true);
		const root = tempArtifactRoot();
		const { hook, logs } = hookFor(db, [TARGET], undefined, {
			artifacts: createToolArtifactStore({ root }),
		});
		const call = agenticCall("c1", "t1");
		const multipart = {
			content: [
				{
					id: "t1",
					name: "read",
					result: { type: "text", value: big(150) },
					type: "tool-result",
				},
				{
					id: "t2",
					name: "read",
					result: { type: "text", value: big(150) },
					type: "tool-result",
				},
			],
			id: "rm",
			role: "tool",
		};
		const idless = {
			content: [
				{
					id: "t9",
					name: "read",
					result: { type: "text", value: big(150) },
					type: "tool-result",
				},
			],
			role: "tool",
		};
		const messages = [sized("user", 40, "u1"), call, multipart, idless];
		const snapshot = structuredClone(messages);
		const event = contextEvent(messages);

		expect(await hook(event)).toBe(false);
		expect(event.messages).toEqual(snapshot);
		expect(event.messages[1]).toBe(call);
		expect(event.messages[2]).toBe(multipart);
		expect(event.messages[3]).toBe(idless);
		const callPart = (event.messages[1]?.content as { id?: string }[])[0];
		const multipartPart = (event.messages[2]?.content as { id?: string }[])[0];
		expect(callPart?.id).toBe("t1");
		expect(multipartPart?.id).toBe("t1");
		expect(logs).toEqual([]);
		expect(fileCount(root)).toBe(0);
	});

	test("a result shorter than its artifact paths is never trimmed", async () => {
		const db = rollingDb("0.2", "0.05");
		contextStore.setActiveTurnTrim(db, true);
		contextStore.setToolResultCollapse(db, true);
		const root = tempArtifactRoot();
		const { hook, logs } = hookFor(db, [TARGET], undefined, {
			artifacts: createToolArtifactStore({ root }),
		});
		const call = agenticCall("c1", "t1");
		const tiny = agenticResult("r1", "t1", 5);
		const messages = [sized("user", 220, "u1"), call, tiny];
		const snapshot = structuredClone(messages);
		const event = contextEvent(messages);

		expect(await hook(event)).toBe(false);
		expect(event.messages).toEqual(snapshot);
		expect(JSON.stringify(event.messages)).not.toContain(
			"saved this tool result",
		);
		expect(fileCount(root)).toBe(0);
		expect(logs).toEqual([]);
	});

	test("collapse on with active-turn trim off is inert", async () => {
		const db = rollingDb("0.2", "0.05");
		contextStore.setToolResultCollapse(db, true);
		expect(contextStore.readActiveTurnTrim(db)).toBe(false);
		expect(contextStore.readToolResultCollapse(db)).toBe(false);
		const root = tempArtifactRoot();
		const { hook, logs } = hookFor(db, [TARGET], undefined, {
			artifacts: createToolArtifactStore({ root }),
		});
		const messages = [
			sized("user", 40, "u1"),
			agenticCall("c1", "t1"),
			agenticResult("r1", "t1", 180),
		];
		const snapshot = structuredClone(messages);
		const event = contextEvent(messages);

		expect(await hook(event)).toBe(false);
		expect(event.messages).toEqual(snapshot);
		expect(logs).toEqual([]);
		expect(fileCount(root)).toBe(0);
	});

	test("compact mode ignores both switches", async () => {
		const db = rollingDb("0.2", "0.05");
		setContextMode(db, "compact");
		contextStore.setActiveTurnTrim(db, true);
		contextStore.setToolResultCollapse(db, true);
		const root = tempArtifactRoot();
		const { hook, logs } = hookFor(db, [TARGET], undefined, {
			artifacts: createToolArtifactStore({ root }),
		});
		const messages = [
			sized("user", 40, "u1"),
			agenticCall("c1", "t1"),
			agenticResult("r1", "t1", 180),
		];
		const snapshot = structuredClone(messages);
		const event = contextEvent(messages);

		expect(await hook(event)).toBe(false);
		expect(event.messages).toEqual(snapshot);
		expect(logs).toEqual([]);
		expect(fileCount(root)).toBe(0);
	});

	test("a retried continuation reuses one artifact and one stub", async () => {
		const db = rollingDb("0.25", "0.05");
		contextStore.setActiveTurnTrim(db, true);
		contextStore.setToolResultCollapse(db, true);
		const root = tempArtifactRoot();
		const { hook, logs } = hookFor(db, [TARGET], undefined, {
			artifacts: createToolArtifactStore({ root }),
		});
		const messages = [
			sized("user", 40, "u1"),
			agenticCall("c1", "t1"),
			agenticResult("r1", "t1", 250),
		];
		const snapshot = structuredClone(messages);
		const first = contextEvent(messages);
		expect(await hook(first)).toBe(true);
		const firstParts = first.messages[2]?.content as {
			result: { value: unknown };
		}[];
		const firstStub = firstParts[0]?.result.value;
		expect(typeof firstStub).toBe("string");
		expect(fileCount(root)).toBe(2);
		expect(logs).toHaveLength(1);

		const retry = contextEvent(structuredClone(messages));
		expect(await hook(retry)).toBe(true);
		expect(retry.messages.map((entry) => entry.id)).toEqual(["u1", "c1", "r1"]);
		const retryParts = retry.messages[2]?.content as {
			result: { value: unknown };
		}[];
		expect(retryParts[0]?.result.value).toBe(firstStub);
		expect(fileCount(root)).toBe(2);
		expect(logs).toHaveLength(1);
		// Stored history was never mutated in place.
		expect(messages).toEqual(snapshot);
	});

	test("a later tool result collapses without rewriting an earlier artifact", async () => {
		const db = rollingDb("0.25", "0.05");
		contextStore.setActiveTurnTrim(db, true);
		contextStore.setToolResultCollapse(db, true);
		const root = tempArtifactRoot();
		const { hook, logs } = hookFor(db, [TARGET], undefined, {
			artifacts: createToolArtifactStore({ root }),
		});
		const call1 = agenticCall("c1", "t1");
		const result1 = agenticResult("r1", "t1", 250);
		const first = contextEvent([sized("user", 40, "u1"), call1, result1]);
		expect(await hook(first)).toBe(true);
		const firstStub = (
			first.messages[2]?.content as { result: { value: string } }[]
		)[0]?.result.value as string;
		const firstPath = stubPaths(firstStub).path;
		const firstRequestPath = stubPaths(firstStub).requestPath;
		const firstMtime = statSync(firstPath).mtimeMs;

		const call2 = agenticCall("c2", "t2");
		const result2 = agenticResult("r2", "t2", 300);
		const second = contextEvent([
			sized("user", 40, "u1"),
			call1,
			result1,
			call2,
			result2,
		]);
		expect(await hook(second)).toBe(true);
		expect(second.messages.map((entry) => entry.id)).toEqual([
			"u1",
			"c1",
			"r1",
			"c2",
			"r2",
		]);
		const replayedStub = (
			second.messages[2]?.content as { result: { value: string } }[]
		)[0]?.result.value;
		expect(replayedStub).toBe(firstStub);
		expect(statSync(firstPath).mtimeMs).toBe(firstMtime);
		expect(statSync(firstRequestPath).mtimeMs).toBeLessThanOrEqual(
			statSync(firstPath).mtimeMs,
		);
		const secondStub = (
			second.messages[4]?.content as { result: { value: string } }[]
		)[0]?.result.value as string;
		expect(secondStub).toContain(root);
		const secondPaths = stubPaths(secondStub);
		expect(secondPaths.path).not.toBe(firstPath);
		expect(secondPaths.requestPath).not.toBe(firstRequestPath);
		expect(fileCount(root)).toBe(4);
		expect(
			estimateRequestTokens({
				messages: second.messages,
				system: second.system,
				tools: second.tools,
			}),
		).toBeLessThanOrEqual(300);
		expect(logs).toHaveLength(2);
		expect(logs[1]).toContain("collapsed 1");
		expect(logs[1]).not.toContain(root);
	});

	test("a small appended result under target stays whole", async () => {
		const db = rollingDb("0.25", "0.05");
		contextStore.setActiveTurnTrim(db, true);
		contextStore.setToolResultCollapse(db, true);
		const root = tempArtifactRoot();
		const { hook, logs } = hookFor(db, [TARGET], undefined, {
			artifacts: createToolArtifactStore({ root }),
		});
		const call1 = agenticCall("c1", "t1");
		const result1 = agenticResult("r1", "t1", 250);
		const first = contextEvent([sized("user", 40, "u1"), call1, result1]);
		expect(await hook(first)).toBe(true);
		const firstStub = (
			first.messages[2]?.content as { result: { value: string } }[]
		)[0]?.result.value;
		expect(logs).toHaveLength(1);

		const call2 = agenticCall("c2", "t2");
		const small = agenticResult("r2", "t2", 20);
		const second = contextEvent([
			sized("user", 40, "u1"),
			call1,
			result1,
			call2,
			small,
		]);
		expect(await hook(second)).toBe(true);
		expect(second.messages.map((entry) => entry.id)).toEqual([
			"u1",
			"c1",
			"r1",
			"c2",
			"r2",
		]);
		expect(
			(second.messages[2]?.content as { result: { value: unknown } }[])[0]
				?.result.value,
		).toBe(firstStub);
		expect(second.messages[4]).toEqual(small);
		expect(fileCount(root)).toBe(2);
		expect(logs).toHaveLength(1);
	});

	test("turning collapse off mid-turn replays saved stubs and stops new ones", async () => {
		const db = rollingDb("0.25", "0.05");
		contextStore.setActiveTurnTrim(db, true);
		contextStore.setToolResultCollapse(db, true);
		const root = tempArtifactRoot();
		const { hook, logs } = hookFor(db, [TARGET], undefined, {
			artifacts: createToolArtifactStore({ root }),
		});
		const call1 = agenticCall("c1", "t1");
		const result1 = agenticResult("r1", "t1", 250);
		const first = contextEvent([sized("user", 40, "u1"), call1, result1]);
		expect(await hook(first)).toBe(true);
		const firstStub = (
			first.messages[2]?.content as { result: { value: string } }[]
		)[0]?.result.value;
		expect(fileCount(root)).toBe(2);
		expect(logs).toHaveLength(1);

		contextStore.setToolResultCollapse(db, false);
		expect(contextStore.readToolResultCollapse(db)).toBe(false);
		const call2 = agenticCall("c2", "t2");
		const huge = agenticResult("r2", "t2", 300);
		const second = contextEvent([
			sized("user", 40, "u1"),
			call1,
			result1,
			call2,
			huge,
		]);
		expect(await hook(second)).toBe(true);
		expect(
			(second.messages[2]?.content as { result: { value: unknown } }[])[0]
				?.result.value,
		).toBe(firstStub);
		expect(second.messages[4]).toEqual(huge);
		expect(fileCount(root)).toBe(2);
		expect(logs).toHaveLength(1);
	});

	test("a new user turn trims without writing artifacts even with both switches on", async () => {
		const db = rollingDb("0.25", "0.05");
		contextStore.setActiveTurnTrim(db, true);
		contextStore.setToolResultCollapse(db, true);
		const root = tempArtifactRoot();
		const { hook, logs } = hookFor(db, [TARGET], undefined, {
			artifacts: createToolArtifactStore({ root }),
		});
		const older = [sized("user", 100, "u1"), sized("assistant", 100, "a1")];
		const messages = [...older, sized("user", 80, "u2")];
		const event = contextEvent(messages);
		expect(await hook(event)).toBe(true);
		expect(event.messages.map((entry) => entry.id)).toEqual(["u2"]);
		expect(fileCount(root)).toBe(0);
		expect(logs).toHaveLength(1);
		expect(logs[0]).toContain("rolling dropped 2 older messages");
		expect(logs[0]).not.toContain("collapsed");

		// Same replay keys as the boundary cut with the switches off.
		const controlDb = rollingDb("0.25", "0.05");
		const control = hookFor(controlDb, [TARGET], undefined, {
			artifacts: createToolArtifactStore({ root: tempArtifactRoot() }),
		});
		const controlEvent = contextEvent(messages);
		expect(await control.hook(controlEvent)).toBe(true);
		expect(controlEvent.messages.map((entry) => entry.id)).toEqual(
			event.messages.map((entry) => entry.id),
		);
		expect(rollingServer.replayKeysFor(event.messages)).toEqual(
			rollingServer.replayKeysFor(controlEvent.messages),
		);
		expect(control.logs).toHaveLength(1);

		// Its continuation replays the boundary cut and still writes nothing.
		const continuation = contextEvent([
			...messages,
			sized("assistant", 10, "a2"),
		]);
		expect(await hook(continuation)).toBe(true);
		expect(continuation.messages.map((entry) => entry.id)).toEqual([
			"u2",
			"a2",
		]);
		expect(fileCount(root)).toBe(0);
		expect(logs).toHaveLength(1);
	});

	test("a boundary cut then an appended tool result top-up collapses over threshold", async () => {
		const db = rollingDb("0.25", "0.05");
		contextStore.setActiveTurnTrim(db, true);
		contextStore.setToolResultCollapse(db, true);
		const root = tempArtifactRoot();
		const { hook, logs } = hookFor(db, [TARGET], undefined, {
			artifacts: createToolArtifactStore({ root }),
		});
		const older = [sized("user", 100, "u1"), sized("assistant", 100, "a1")];
		const prompt = sized("user", 80, "u2");
		const boundary = contextEvent([...older, prompt]);
		expect(await hook(boundary)).toBe(true);
		expect(boundary.messages.map((entry) => entry.id)).toEqual(["u2"]);
		expect(fileCount(root)).toBe(0);
		expect(logs).toHaveLength(1);
		expect(logs[0]).toContain("rolling dropped 2 older messages");

		const call = agenticCall("c1", "t1");
		const result = agenticResult("r1", "t1", 300);
		const continuation = contextEvent([...older, prompt, call, result]);
		expect(await hook(continuation)).toBe(true);
		expect(continuation.messages.map((entry) => entry.id)).toEqual([
			"u2",
			"c1",
			"r1",
		]);
		const stub = (
			continuation.messages[2]?.content as { result: { value: string } }[]
		)[0]?.result.value as string;
		expect(stub).toContain(root);
		expect(fileCount(root)).toBe(2);
		expect(logs).toHaveLength(2);
		expect(logs[1]).toContain("collapsed 1");
		expect(logs[1]).not.toContain(root);
		expect(
			estimateRequestTokens({
				messages: continuation.messages,
				system: continuation.system,
				tools: continuation.tools,
			}),
		).toBeLessThanOrEqual(250);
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

const LIVE_PACKAGE = "@opencode/ai/providers/openai-compatible";

function catalogModel(
	providerID: string,
	context: number,
	modelID = "alpha-1",
) {
	return {
		enabled: true,
		limit: { context, output: 4_096 },
		modelID,
		name: "Alpha One",
		package: LIVE_PACKAGE,
		providerID,
		settings: { baseURL: `https://${providerID}.invalid/v1` },
		type: "chat",
	};
}

function savingAccount(db: Database, providerID: string) {
	saveAccount(db, providerID, "a", {
		key: `sk-${providerID}`,
		type: "api",
	});
}

describe("per-target limits", () => {
	const DEFAULT_PACKAGE = "@opencode/ai/providers/openai-compatible";
	const ANTHROPIC = "@opencode/ai/providers/anthropic-compatible";

	function readTargetModelLimitSpec(
		db: Database,
		familyKey: string,
		modelID?: string,
		pkg?: string,
	): unknown {
		const fn = (
			contextStore as typeof contextStore & {
				readTargetModelLimitSpec?: (
					db: Database,
					familyKey: string,
					modelID?: string,
					pkg?: string,
				) => unknown;
			}
		).readTargetModelLimitSpec;
		expect(fn).toBeDefined();
		return fn ? fn(db, familyKey, modelID, pkg) : undefined;
	}

	function limitDb() {
		const db = freshDb();
		setBuffer(db, "0");
		setBufferEnforcement(db, "necessary");
		return db;
	}

	test("thresholdForTarget uses each target's own model limit and row fallback", () => {
		const db = limitDb();
		setModelLimit(db, "alpha-1", "50%");
		const m1: SessionTarget = {
			context: 200_000,
			familyKey: "alpha-1",
			modelID: "alpha-1",
			package: DEFAULT_PACKAGE,
			providerID: "p1",
		};
		const m2: SessionTarget = {
			context: 1_000_000,
			familyKey: "alpha-1",
			modelID: "alpha-2",
			package: DEFAULT_PACKAGE,
			providerID: "p1",
		};

		expect(thresholdForTarget(db, m1)).toBe(100_000);
		expect(thresholdForTarget(db, m2)).toBe(500_000);

		setModelLimit(db, "alpha-2", "100k");
		expect(thresholdForTarget(db, m2)).toBe(100_000);
		expect(thresholdForTarget(db, m1)).toBe(100_000);

		setModelLimit(db, "alpha-2-anthropic", "80k");
		expect(thresholdForTarget(db, { ...m2, package: ANTHROPIC })).toBe(80_000);
		expect(thresholdForTarget(db, m2)).toBe(100_000);

		setLimit(db, "25%");
		setModelLimit(db, "alpha-1", "");
		setModelLimit(db, "alpha-2", "");
		setModelLimit(db, "alpha-2-anthropic", "");
		expect(thresholdForTarget(db, m2)).toBe(250_000);
		expect(thresholdForTarget(db, { ...m2, package: ANTHROPIC })).toBe(250_000);
		// The global share is measured against the declared 1M and clamped by
		// the target's own window (200k), with no stale model limit left.
		expect(thresholdForTarget(db, m1)).toBe(200_000);
	});

	test("readTargetModelLimitSpec and requestBudget use package-tag and free-spelling candidate keys", () => {
		const db = limitDb();
		setModelLimit(db, "chain-row", "50%");
		setModelLimit(db, "claude-x-anthropic", "100k");

		expect(
			readTargetModelLimitSpec(db, "chain-row", "claude-x", ANTHROPIC),
		).toEqual({ tokens: 100_000 });
		expect(
			requestBudget(db, "chain-row", 1_000_000, "claude-x", ANTHROPIC),
		).toBe(100_000);
		expect(
			thresholdForTarget(db, {
				context: 1_000_000,
				familyKey: "chain-row",
				modelID: "claude-x",
				package: ANTHROPIC,
				providerID: "p1",
			}),
		).toBe(100_000);
		expect(requestBudget(db, "chain-row", 1_000_000, "claude-x")).toBe(500_000);

		expect(
			readTargetModelLimitSpec(db, "chain-row", "claude-x-free", ANTHROPIC),
		).toEqual({ tokens: 100_000 });
		setModelLimit(db, "claude-x-free-anthropic", "80k");
		expect(
			readTargetModelLimitSpec(db, "chain-row", "claude-x-free", ANTHROPIC),
		).toEqual({ tokens: 80_000 });
		expect(
			requestBudget(db, "chain-row", 1_000_000, "claude-x-free", ANTHROPIC),
		).toBe(80_000);
		expect(
			readTargetModelLimitSpec(db, "chain-row", "claude-x", ANTHROPIC),
		).toEqual({ tokens: 100_000 });

		setModelLimit(db, "alpha-1", "120k");
		expect(readTargetModelLimitSpec(db, "chain-row", "alpha-1-free")).toEqual({
			tokens: 120_000,
		});
		expect(requestBudget(db, "chain-row", 1_000_000, "alpha-1-free")).toBe(
			120_000,
		);
		setModelLimit(db, "alpha-1-free", "90k");
		expect(readTargetModelLimitSpec(db, "chain-row", "alpha-1-free")).toEqual({
			tokens: 90_000,
		});
		expect(requestBudget(db, "chain-row", 1_000_000, "alpha-1-free")).toBe(
			90_000,
		);
		setModelLimit(db, "alpha-1", "");
		setModelLimit(db, "alpha-1-free", "");
		expect(readTargetModelLimitSpec(db, "chain-row", "alpha-1-free")).toEqual({
			percent: 50,
		});
		expect(requestBudget(db, "chain-row", 1_000_000, "alpha-1-free")).toBe(
			500_000,
		);

		expect(
			readTargetModelLimitSpec(db, "chain-row", "mystery", ANTHROPIC),
		).toEqual({ percent: 50 });
		setModelLimit(db, "gamma", "70k");
		expect(readTargetModelLimitSpec(db, "chain-row", "gamma")).toEqual({
			tokens: 70_000,
		});
		expect(requestBudget(db, "chain-row", 1_000_000, "gamma")).toBe(70_000);
		expect(
			readTargetModelLimitSpec(db, "chain-row", "gamma", ANTHROPIC),
		).toEqual({ tokens: 70_000 });
		expect(
			readTargetModelLimitSpec(db, "chain-row", "gamma-x", ANTHROPIC),
		).toEqual({ percent: 50 });
	});
});

describe("the context hook's live-family fallback", () => {
	/**
	 * Register the real compaction hook against a fake live catalogue. The
	 * watcher stream ends immediately; the context hook is the case under test.
	 */
	async function registered(
		db: Database,
		models: unknown[],
		active: readonly (ActiveContextMessage | Record<string, unknown>)[] = [],
	) {
		// Each case builds its catalogue from the models it declared: a remote
		// catalogue another test file warmed into the process-wide cache must not
		// override this case's declared windows.
		invalidateRemoteModels();
		invalidateCatalog();
		const hooks: Record<string, (event: Record<string, unknown>) => unknown> =
			{};
		let compacted = 0;
		const ctx = {
			event: {
				subscribe: async function* () {
					// The watcher has nothing to deliver in these cases.
				},
			},
			model: { list: async () => ({ data: models }) },
			provider: { list: async () => ({ data: [] }) },
			session: {
				compact: async () => {
					compacted += 1;
				},
				context: async () => active,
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
		const context = hooks.context;
		if (!context) throw new Error("context hook was not registered");
		return { compacted: () => compacted, hook: context };
	}

	function familyEvent(
		messages: ReturnType<typeof contextEvent>["messages"],
		familyKey = "alpha-1",
		sessionID = "s1",
	) {
		return {
			...contextEvent(messages, sessionID),
			model: { id: familyKey, providerID: "balancer" },
		};
	}

	test("the first request after idle prunes through the live family", async () => {
		const db = freshDb();
		setContextMode(db, "rolling");
		setLimit(db, "250k");
		setContextKeep(db, "20%");
		setBuffer(db, "0");
		setBufferEnforcement(db, "necessary");
		savingAccount(db, "p1");
		noteSessionRow(
			db,
			"idle",
			{
				context: 1_048_576,
				familyKey: "old-family",
				providerID: "old",
			},
			Date.now() - 6 * 60_000,
		);
		const active = [measuredAssistant("a1", { input: 1_221_642 })];
		const { hook } = await registered(
			db,
			[catalogModel("p1", 327_680)],
			active,
		);
		clearLog();
		const messages = [
			sized("user", 100_000, "u0"),
			{ content: [], id: "a1", role: "assistant" },
			sized("user", 100_000, "u1"),
		];
		const event = familyEvent(messages, "alpha-1", "idle");

		await hook(event);
		expect(event.messages.map((entry) => entry.id)).toEqual(["u1"]);
		expect(readLog()).toHaveLength(1);
		expect(readLog()[0]?.text).toContain("alpha-1");
		// No stale row was resurrected or extended.
		expect(sessionRows(db, "idle", Date.now(), 5 * 60_000)).toEqual([]);
	});

	test("the first request at startup with no stored row prunes", async () => {
		const db = freshDb();
		setContextMode(db, "rolling");
		setLimit(db, "250k");
		setContextKeep(db, "20%");
		setBuffer(db, "0");
		setBufferEnforcement(db, "necessary");
		savingAccount(db, "p1");
		const active = [measuredAssistant("a1", { input: 1_221_642 })];
		const { hook } = await registered(
			db,
			[catalogModel("p1", 327_680)],
			active,
		);
		clearLog();
		const messages = [
			sized("user", 100_000, "u0"),
			{ content: [], id: "a1", role: "assistant" },
			sized("user", 100_000, "u1"),
		];
		const event = familyEvent(messages, "alpha-1", "startup");

		await hook(event);
		expect(event.messages.map((entry) => entry.id)).toEqual(["u1"]);
		expect(readLog()).toHaveLength(1);
		expect(readLog()[0]?.text).toContain("alpha-1");
	});

	test("a model switch adds the current family beside the live old row", async () => {
		const db = freshDb();
		setContextMode(db, "rolling");
		setLimit(db, "150k");
		setModelLimit(db, "alpha-1", "50%");
		setContextKeep(db, "10%");
		setBuffer(db, "0");
		setBufferEnforcement(db, "necessary");
		savingAccount(db, "p1");
		noteSessionRow(db, "switch", {
			context: 1_000_000,
			familyKey: "old-family",
			providerID: "old",
		});
		const { hook } = await registered(db, [catalogModel("p1", 200_000)]);
		clearLog();
		const messages = [
			sized("user", 60_000, "u0"),
			{ content: [], id: "a0", role: "assistant" },
			sized("user", 60_000, "u1"),
		];
		const event = familyEvent(messages, "alpha-1", "switch");

		// The old row alone would cut at 150k and not trigger; alpha-1's 50% of
		// 200k (100k) is the tightest window and must trigger the cut.
		await hook(event);
		expect(event.messages.map((entry) => entry.id)).toEqual(["u1"]);
		expect(readLog()).toHaveLength(1);
		expect(readLog()[0]?.text).toContain("alpha-1");
	});

	test("an expired old row is not resurrected when the family is absent", async () => {
		const db = freshDb();
		setContextMode(db, "rolling");
		setLimit(db, "5k");
		setBufferEnforcement(db, "necessary");
		noteSessionRow(
			db,
			"gone",
			{
				context: 1_048_576,
				familyKey: "old-family",
				providerID: "old",
			},
			Date.now() - 6 * 60_000,
		);
		const { hook } = await registered(db, []);
		clearLog();
		const messages = [sized("user", 100, "u0"), sized("user", 100, "u1")];
		const event = familyEvent(messages, "missing-family", "gone");

		await hook(event);
		expect(event.messages).toEqual(messages);
		expect(readLog()).toEqual([]);
		expect(sessionRows(db, "gone", Date.now(), 5 * 60_000)).toEqual([]);
	});

	test("a live stored current family suppresses narrower catalog siblings", async () => {
		const db = freshDb();
		setContextMode(db, "rolling");
		setLimit(db, "250k");
		setContextKeep(db, "20%");
		setBuffer(db, "0");
		setBufferEnforcement(db, "necessary");
		savingAccount(db, "p1");
		savingAccount(db, "p2");
		noteSessionRow(db, "covered", {
			context: 1_000_000,
			familyKey: "alpha-1",
			providerID: "p1",
		});
		const { hook } = await registered(db, [
			catalogModel("p1", 1_000_000),
			catalogModel("p2", 200_000),
		]);
		clearLog();
		const messages = [
			sized("user", 110_000, "u0"),
			{ content: [], id: "a0", role: "assistant" },
			sized("user", 110_000, "u1"),
		];
		const event = familyEvent(messages, "alpha-1", "covered");

		// Stored p1 alone cuts at 250k; p2's 200k must not be added by the
		// fallback because the family is already covered.
		await hook(event);
		expect(event.messages).toEqual(messages);
		expect(readLog()).toEqual([]);
	});

	test("createRollingHook passes the current family to resolve", async () => {
		const db = rollingDb();
		const calls: Array<[string, string | undefined]> = [];
		const hook = createRollingHook({
			db,
			recordLog: () => {},
			resolve: (sessionID, familyKey) => {
				calls.push([sessionID, familyKey]);
				return [];
			},
		});
		const event = familyEvent([sized("user", 10, "u1")], "alpha-1");

		expect(await hook(event)).toBe(false);
		expect(calls).toEqual([["s1", "alpha-1"]]);
	});

	test("a session switching between p1/m1 and p1/m2 uses the tightest target", async () => {
		const db = rollingDb("50%", "20k");
		setBuffer(db, "0");
		setModelLimit(db, "alpha-1", "50%");
		const m1: SessionTarget = {
			context: 200_000,
			familyKey: "alpha-1",
			modelID: "alpha-1",
			providerID: "p1",
		};
		const m2: SessionTarget = {
			context: 1_000_000,
			familyKey: "alpha-1",
			modelID: "alpha-2",
			providerID: "p1",
		};

		expect(weighTargets(db, [m2, m1]).map((entry) => entry.threshold)).toEqual([
			100_000, 500_000,
		]);

		const messages = () => [
			sized("user", 70_000, "u1"),
			sized("assistant", 70_000, "a1"),
			sized("user", 70_000, "u2"),
		];
		const together = contextEvent(messages());
		expect(await hookFor(db, [m2, m1]).hook(together)).toBe(true);
		expect(together.messages.map((entry) => entry.id)).toEqual(["u2"]);

		const alone = contextEvent(messages());
		expect(await hookFor(db, [m2]).hook(alone)).toBe(false);
		expect(alone.messages).toHaveLength(3);

		savingAccount(db, "p1");
		saveChain(db, {
			familyKey: "alpha-1",
			label: "Alpha One",
			package: LIVE_PACKAGE,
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
		noteSessionRow(db, "switch-models", {
			context: 200_000,
			familyKey: "alpha-1",
			modelID: "alpha-1",
			package: LIVE_PACKAGE,
			providerID: "p1",
		});
		noteSessionRow(db, "switch-models", {
			context: 1_000_000,
			familyKey: "alpha-1",
			modelID: "alpha-2",
			package: LIVE_PACKAGE,
			providerID: "p1",
		});
		const { hook } = await registered(db, [
			catalogModel("p1", 200_000, "alpha-1"),
			catalogModel("p1", 1_000_000, "alpha-2"),
		]);
		clearLog();
		const both = familyEvent(messages(), "alpha-1", "switch-models");
		await hook(both);
		expect(both.messages.map((entry) => entry.id)).toEqual(["u2"]);
		expect(readLog()[0]?.text).toContain("alpha-1");

		const second = rollingDb("50%", "20k");
		setBuffer(second, "0");
		savingAccount(second, "p1");
		saveChain(second, {
			familyKey: "alpha-1",
			label: "Alpha One",
			package: LIVE_PACKAGE,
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
		noteSessionRow(second, "only-m2", {
			context: 1_000_000,
			familyKey: "alpha-1",
			modelID: "alpha-2",
			package: LIVE_PACKAGE,
			providerID: "p1",
		});
		const { hook: onlyM2 } = await registered(second, [
			catalogModel("p1", 1_000_000, "alpha-2"),
		]);
		const generous = familyEvent(messages(), "alpha-1", "only-m2");
		await onlyM2(generous);
		expect(generous.messages).toHaveLength(3);

		const third = rollingDb("50%", "20k");
		setBuffer(third, "0");
		savingAccount(third, "p1");
		saveChain(third, {
			familyKey: "alpha-1",
			label: "Alpha One",
			package: LIVE_PACKAGE,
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
		noteSessionRow(third, "only-m2", {
			context: 1_000_000,
			familyKey: "alpha-1",
			modelID: "alpha-2",
			package: LIVE_PACKAGE,
			providerID: "p1",
		});
		const { hook: narrowed } = await registered(third, [
			catalogModel("p1", 200_000, "alpha-2"),
		]);
		clearLog();
		const tightened = familyEvent(messages(), "alpha-1", "only-m2");
		await narrowed(tightened);
		expect(tightened.messages.map((entry) => entry.id)).toEqual(["u2"]);
		expect(readLog().some((entry) => entry.text.includes("200000"))).toBe(true);
	});

	test("registerCompaction refreshes paid and free same-provider targets by their own model keys and keeps unavailable recorded windows", async () => {
		const models = [
			catalogModel("p1", 1_000_000, "alpha-1"),
			catalogModel("p1", 180_000, "alpha-1-free"),
			catalogModel("p2", 100_000, "alpha-1"),
		];
		const chainTargets = [
			{
				baseURL: "https://p1.invalid/v1",
				modelID: "alpha-1",
				providerID: "p1",
			},
			{
				baseURL: "https://p1.invalid/v1",
				modelID: "alpha-1-free",
				providerID: "p1",
			},
			{
				baseURL: "https://p2.invalid/v1",
				modelID: "gone",
				providerID: "p2",
			},
		];
		const setup = async (
			sessionID: string,
			row: Parameters<typeof noteSessionRow>[2],
		) => {
			const db = rollingDb("250k", "20%");
			setBuffer(db, "0");
			savingAccount(db, "p1");
			savingAccount(db, "p2");
			saveChain(db, {
				familyKey: "alpha-1",
				label: "Alpha One",
				package: LIVE_PACKAGE,
				targets: chainTargets,
			});
			invalidateCatalog();
			noteSessionRow(db, sessionID, row);
			const { hook } = await registered(db, models);
			clearLog();
			return { db, hook };
		};
		const messages = () => [
			sized("user", 70_000, "u1"),
			sized("assistant", 70_000, "a1"),
			sized("user", 70_000, "u2"),
		];

		const free = await setup("free-session", {
			context: 500_000,
			familyKey: "alpha-1",
			free: true,
			modelID: "alpha-1-free",
			package: LIVE_PACKAGE,
			providerID: "p1",
		});
		const freeEvent = familyEvent(messages(), "alpha-1", "free-session");
		await free.hook(freeEvent);
		expect(freeEvent.messages.map((entry) => entry.id)).toEqual(["u2"]);
		expect(readLog().some((entry) => entry.text.includes("180000"))).toBe(true);

		const paid = await setup("paid-session", {
			context: 500_000,
			familyKey: "alpha-1",
			modelID: "alpha-1",
			package: LIVE_PACKAGE,
			providerID: "p1",
		});
		const paidEvent = familyEvent(messages(), "alpha-1", "paid-session");
		await paid.hook(paidEvent);
		expect(paidEvent.messages).toHaveLength(3);
		expect(readLog()).toEqual([]);

		const gone = await setup("gone-session", {
			context: 200_000,
			familyKey: "alpha-1",
			modelID: "gone",
			package: LIVE_PACKAGE,
			providerID: "p2",
		});
		const goneEvent = familyEvent(messages(), "alpha-1", "gone-session");
		await gone.hook(goneEvent);
		expect(goneEvent.messages.map((entry) => entry.id)).toEqual(["u2"]);
		expect(readLog().some((entry) => entry.text.includes("200000"))).toBe(true);
	});
});

/**
 * The real host shape of `ctx.session.context()`: user entries carry `text`
 * (no `role`/`content`), assistant entries carry a `ModelRef {id, providerID}`
 * and `tokens`. The wire `event.messages` still use `role`/`content`/`id`.
 */
function hostUser(id: string, text: string) {
	return {
		files: [],
		id,
		text,
		time: { created: 1 },
		type: "user" as const,
	};
}

function hostAssistant(
	id: string,
	tokens: Record<string, unknown> | undefined,
	providerID = "balancer",
) {
	return {
		agent: "build",
		content: [{ text: "done", type: "text" }],
		id,
		model: { id: "deepseek-v4.1-flash", providerID },
		time: { created: 2 },
		type: "assistant" as const,
		...(tokens === undefined ? {} : { tokens }),
	};
}

function hostSynthetic(id: string, text: string) {
	return {
		id,
		text,
		time: { created: 3 },
		type: "synthetic" as const,
	};
}

function hostCompaction(id: string) {
	return {
		id,
		reason: "auto" as const,
		status: "running" as const,
		summary: "prior summary",
		time: { created: 4 },
		type: "compaction" as const,
	};
}

function wireUser(id: string, tokens: number) {
	return sized("user", tokens, id);
}

function wireAssistant(id: string) {
	return { content: [{ text: "done", type: "text" }], id, role: "assistant" };
}

describe("rolling with the real host SessionMessageInfo[] shape", () => {
	test("measuredRequestTokens accepts host user text and ModelRef assistant", () => {
		const active = [
			hostUser("u1", "first question"),
			hostAssistant("a1", {
				cache: { read: 50, write: 10 },
				input: 80,
				output: 20,
				reasoning: 20,
			}),
			hostUser("u2", "next question"),
		];
		const event = {
			messages: [wireUser("u1", 120), wireAssistant("a1"), wireUser("u2", 30)],
			model: { id: "deepseek-v4.1-flash", providerID: "balancer" },
		};

		// 80 + 50 + 10 + 20 + 20 = 180 measured, plus u2's 30 estimated = 210.
		expect(measuredRequestTokens(event, active as never)).toBe(210);
		expect(measureRequestTokens(event, active as never)).toBe(210);
		// The normalizer maps the host shape onto the legacy one.
		const normalized = normalizeActiveContext(active);
		expect(normalized[0]).toMatchObject({ id: "u1", type: "user" });
		expect(normalized[1]).toMatchObject({ id: "a1", type: "assistant" });
		expect(measuredRequestTokens(event, normalized)).toBe(210);
	});

	test("the observed regression: 342,645 measured over a 327,680 window cuts at 250k with 20% keep", async () => {
		// SayGM's published window is 327,680; the limit is 250k with a 20% keep
		// (50k). The live session measured 342,645 tokens on its last assistant
		// step: over the window, so rolling must cut on the next user turn.
		const db = rollingDb("250k", "20%");
		const saygm: SessionTarget = {
			context: 327_680,
			familyKey: "deepseek-v4.1-flash",
			providerID: "saygm",
		};
		const active = [
			hostUser("u1", big(120_000)),
			hostAssistant("a1", {
				cache: { read: 60_000, write: 0 },
				input: 40_000,
				output: 10_000,
				reasoning: 10_000,
			}),
			hostUser("u2", big(120_000)),
			hostAssistant("a2", {
				cache: { read: 60_000, write: 211_000 },
				input: 71_645,
				output: 0,
				reasoning: 0,
			}),
			hostUser("u3", big(10)),
		];
		const { hook, logs } = hookFor(db, [saygm], async () => active as never);
		const messages = [
			wireUser("u1", 120_000),
			wireAssistant("a1"),
			wireUser("u2", 120_000),
			wireAssistant("a2"),
			wireUser("u3", 10),
		];
		const event = contextEvent(messages);
		const activeTyped = active as never;

		expect(measuredRequestTokens(event, activeTyped)).toBe(342_655);
		expect(await hook(event)).toBe(true);
		// The cut keeps whole turns; the newest turn (u3 alone, 10 tokens) is under
		// the 50k keep, so it snaps back to the crossing turn u2/a2/u3 (240,010).
		expect(event.messages.map((entry) => entry.id)).toEqual(["u2", "a2", "u3"]);
		expect(logs).toHaveLength(1);
		expect(logs[0]).toContain("reached 342655 of 250000");
		expect(logs[0]).toContain("rolling dropped 2 older messages");
	});

	test("the measured assistant must be present in event.messages by id and assistant role", () => {
		const active = [
			hostAssistant("a1", { input: 500_000 }),
			hostUser("u2", "next"),
		];
		// The id is absent from the request: no "latest assistant row" fallback.
		expect(
			measuredRequestTokens(
				{
					messages: [
						wireUser("u1", 10),
						wireAssistant("other"),
						wireUser("u2", 10),
					],
					model: { id: "deepseek-v4.1-flash", providerID: "balancer" },
				},
				active as never,
			),
		).toBeUndefined();
		// The id present, but as a user-role entry: not the measured assistant.
		expect(
			measuredRequestTokens(
				{
					messages: [
						wireUser("u1", 10),
						wireUser("a1", 10),
						wireUser("u2", 10),
					],
					model: { id: "deepseek-v4.1-flash", providerID: "balancer" },
				},
				active as never,
			),
		).toBeUndefined();
		// A host entry with providerID other than balancer must match the event's
		// provider exactly; the balancer relaxation is the only one.
		expect(
			measuredRequestTokens(
				{
					messages: [
						wireUser("u1", 10),
						wireAssistant("a1"),
						wireUser("u2", 10),
					],
					model: { id: "deepseek-v4.1-flash", providerID: "other" },
				},
				[
					hostAssistant("a1", { input: 500_000 }, "saygm"),
					hostUser("u2", "next"),
				] as never,
			),
		).toBeUndefined();
		// A real provider match still measures.
		expect(
			measuredRequestTokens(
				{
					messages: [
						wireUser("u1", 10),
						wireAssistant("a1"),
						wireUser("u2", 10),
					],
					model: { id: "deepseek-v4.1-flash", providerID: "saygm" },
				},
				[
					hostAssistant("a1", { input: 500_000 }, "saygm"),
					hostUser("u2", "next"),
				] as never,
			),
		).toBe(500_010);
	});

	test("an all-zero or missing-token assistant is not a measurement and does not cut", async () => {
		const db = rollingDb();
		const zero = hostAssistant("a1", {
			cache: { read: 0, write: 0 },
			input: 0,
			output: 0,
			reasoning: 0,
		});
		for (const tokens of [zero.tokens, undefined]) {
			const activeFor = [
				hostUser("u1", big(100)),
				hostAssistant("a1", tokens),
				hostUser("u2", big(100)),
			];
			// The measured value is undefined, so the fallback whole-request
			// estimate decides. Give the target a 500-token window and 250-token
			// limit: the wire content (2 x 224 = 448) is just under the window and
			// under no measured trigger, so the zero-token assistant cannot cause
			// a false cut even though its raw content looks close to the limit.
			const target: SessionTarget = { ...TARGET, context: 500 };
			const db2 = freshDb();
			setContextMode(db2, "rolling");
			setLimit(db2, "0.47");
			setBufferEnforcement(db2, "necessary");
			setContextKeep(db2, "0.1");
			const { hook, logs } = hookFor(
				db2,
				[target],
				async () => activeFor as never,
			);
			const event = contextEvent([
				wireUser("u1", 224),
				wireAssistant("a1"),
				wireUser("u2", 224),
			]);
			expect(measuredRequestTokens(event, activeFor as never)).toBeUndefined();
			expect(await hook(event)).toBe(false);
			expect(logs).toEqual([]);
			expect(event.messages.map((entry) => entry.id)).toEqual([
				"u1",
				"a1",
				"u2",
			]);
		}
	});

	test("a missing cache still counts input, output and reasoning", () => {
		const active = [
			hostAssistant("a1", { input: 100, output: 20, reasoning: 5 }),
		];
		expect(
			measuredRequestTokens(
				{
					messages: [wireAssistant("a1"), wireUser("u2", 10)],
					model: { id: "deepseek-v4.1-flash", providerID: "balancer" },
				},
				active as never,
			),
		).toBe(135);
	});

	test("synthetic, system and compaction host entries defer a new user message", async () => {
		const db = rollingDb();
		const narrow: SessionTarget = { ...TARGET, context: 400 };
		const messages = [
			sized("user", 300, "u1"),
			sized("assistant", 300, "a1"),
			sized("user", 100, "u2"),
		];
		const entries = [
			{
				id: "u2",
				text: "continue",
				time: { created: 1 },
				type: "synthetic" as const,
			},
			{
				id: "u2",
				text: "continue",
				time: { created: 1 },
				type: "system" as const,
			},
			{
				id: "u2",
				reason: "auto" as const,
				status: "running" as const,
				summary: "s",
				time: { created: 1 },
				type: "compaction" as const,
			},
		];
		for (const entry of entries) {
			const { hook, logs } = hookFor(
				db,
				[narrow],
				async () => [entry] as never,
			);
			const event = contextEvent(messages);
			expect(await hook(event)).toBe(false);
			expect(event.messages).toEqual(messages);
			expect(logs).toEqual([]);
		}
		// The same check for the core predicate directly: a host-shaped active
		// list whose matched entry is not a plain user defers.
		expect(isNewAgentRequest(messages, [entries[0]] as never)).toBe(false);
	});

	test("tool/assistant continuations and compaction re-prepares defer with host shape", async () => {
		const db = rollingDb();
		const active = [
			hostUser("u1", big(100)),
			hostAssistant("a1", { input: 500 }),
			hostUser("u2", big(100)),
		];
		const { hook, logs } = hookFor(db, [TARGET], async () => active as never);
		// Assistant continuation.
		const assistant = contextEvent([wireUser("u1", 100), wireAssistant("a1")]);
		expect(await hook(assistant)).toBe(false);
		// Tool continuation.
		const tool = contextEvent([
			wireUser("u1", 100),
			agenticCall("c1", "t1"),
			agenticResult("r1", "t1", 100),
		]);
		expect(await hook(tool)).toBe(false);
		// Synthetic last user entry defers even over the hard window.
		const narrow: SessionTarget = { ...TARGET, context: 400 };
		const over = hookFor(
			db,
			[narrow],
			async () =>
				[
					hostAssistant("a1", { input: 500 }),
					{
						id: "u2",
						text: "continue",
						time: { created: 1 },
						type: "synthetic" as const,
					},
				] as never,
		);
		const messages = [
			sized("user", 300, "u1"),
			sized("assistant", 300, "a1"),
			sized("user", 100, "u2"),
		];
		const event = contextEvent(messages);
		expect(await over.hook(event)).toBe(false);
		expect(event.messages).toEqual(messages);
		expect(over.logs).toEqual([]);
		expect(logs).toEqual([]);
	});

	test("a same-turn replay with host shape replays once and defers when a kept id is gone", async () => {
		// 250-token limit, 150-token keep ("0.15" = 150 tokens): the newest turn
		// alone (u3, 100) is under the keep, so the cut snaps back to the crossing
		// turn u2 and keeps u2/a2/u3.
		const db = rollingDb("0.25", "0.15");
		const messages = [
			sized("user", 100, "u1"),
			sized("assistant", 80, "a1"),
			sized("user", 100, "u2"),
			sized("assistant", 80, "a2"),
			sized("user", 100, "u3"),
		];
		const active = [
			hostUser("u1", big(100)),
			hostAssistant("a1", { input: 100 }),
			hostUser("u2", big(100)),
			hostAssistant("a2", { input: 180 }),
			hostUser("u3", big(100)),
		];
		const { hook, logs } = hookFor(db, [TARGET], async () => active as never);
		const first = contextEvent(messages);
		expect(await hook(first)).toBe(true);
		expect(logs).toHaveLength(1);
		const kept = first.messages.map((entry) => entry.id);
		expect(kept).toEqual(["u2", "a2", "u3"]);

		// Same user turn, same request: the first cut is replayed, no new log.
		// A second hook instance stands in for a host that calls the context hook
		// twice for the same user turn (the first cut is the state it replays).
		const { hook: replayHook, logs: replayLogs } = hookFor(
			db,
			[TARGET],
			async () => active as never,
		);
		const replay = contextEvent(messages.slice());
		expect(await replayHook(replay)).toBe(true);
		expect(replayLogs).toHaveLength(1);
		expect(replay.messages.map((entry) => entry.id)).toEqual(kept);
		expect(logs).toHaveLength(1);

		// Same user turn after a Compacted re-prepare: the head changed and the
		// original kept ids are gone. No complete kept subset exists, so it defers
		// rather than cutting again.
		const missing = contextEvent([
			sized("user", 60, "u0"),
			sized("assistant", 60, "a0"),
			sized("user", 100, "u3"),
		]);
		expect(await replayHook(missing)).toBe(false);
		expect(missing.messages.map((entry) => entry.id)).toEqual([
			"u0",
			"a0",
			"u3",
		]);
		expect(replayLogs).toHaveLength(1);
	});

	test("trim mode with host shape cuts at the threshold and at the hard window", async () => {
		const db = trimDb("0.2");
		const measured = [
			hostAssistant("a1", { input: 150 }),
			hostUser("u2", big(60)),
		];
		const { hook, logs } = hookFor(db, [TARGET], async () => measured as never);
		const messages = [
			sized("user", 150, "u1"),
			wireAssistant("a1"),
			sized("user", 60, "u2"),
		];
		const event = contextEvent(messages);
		// Measured 150 + 60 = 210 over the 200 limit; the u2 turn alone (60) fits
		// the budget with no keep floor, so the two older messages are dropped.
		expect(await hook(event)).toBe(true);
		expect(event.messages.map((entry) => entry.id)).toEqual(["u2"]);
		expect(logs[0]).toContain("trim dropped 2 older messages");

		// Hard-window emergency (trim mode has threshold 200 here): a 400-token
		// window means every whole turn under 400 fits the hard ceiling; the
		// prior exchange (300) plus the new u2 (120) is 420 over the window, so
		// the trim cut under the hard window keeps the newest fitting turn.
		const narrow: SessionTarget = { ...TARGET, context: 400 };
		const overActive = [
			hostAssistant("b1", { input: 500 }),
			hostUser("u2", big(120)),
		];
		const over = hookFor(db, [narrow], async () => overActive as never);
		const overMessages = [
			sized("user", 150, "u1"),
			sized("assistant", 150, "b1"),
			sized("user", 120, "u2"),
		];
		const overEvent = contextEvent(overMessages);
		expect(await over.hook(overEvent)).toBe(true);
		expect(overEvent.messages.map((entry) => entry.id)).toEqual(["u2"]);
		expect(over.logs[0]).toContain("emergency (hard window) trim dropped");
	});

	test("a throwing session.context falls back to the wire estimate and logs nothing", async () => {
		const db = rollingDb();
		const { hook, logs } = hookFor(db, [TARGET], async () => {
			throw new Error("context boom");
		});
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
		expect(logs[0]).toContain("reached 400 of 200");
	});

	test("a provider-switch assistant of another provider is not measured for balancer", () => {
		const active = [
			hostAssistant("a1", { input: 500_000 }, "balancer"),
			hostUser("u2", "next"),
		];
		// The step's model is the balancer stub with the real model id, the shape
		// the host reports for every routed row: it is accepted.
		const balancerStub = {
			messages: [wireAssistant("a1"), wireUser("u2", 10)],
			model: { id: "deepseek-v4.1-flash", providerID: "balancer" },
		};
		expect(measuredRequestTokens(balancerStub, active as never)).toBe(500_010);
		// A host fixture that names another provider is measured only when the
		// request itself names that provider.
		const hostOther = [
			hostAssistant("a1", { input: 500_000 }, "saygm"),
			hostUser("u2", "next"),
		];
		expect(
			measuredRequestTokens(balancerStub, hostOther as never),
		).toBeUndefined();
		expect(
			measuredRequestTokens(
				{
					messages: [wireAssistant("a1"), wireUser("u2", 10)],
					model: { id: "deepseek-v4.1-flash", providerID: "saygm" },
				},
				hostOther as never,
			),
		).toBe(500_010);
		// A non-balancer request with a different provider is not measured. The
		// host stub's ModelRef still carries the balancer providerID, so check a
		// direct provider's own ModelRef against a balancer request: it is not a
		// match either.
		// The host providerID is the only thing relaxed: a host entry naming
		// another provider is not measured for a different provider's request,
		// and a host entry naming a provider other than balancer is not measured
		// for a balancer request when the event names a different provider.
		const realProvider = [
			{
				agent: "build",
				content: [{ text: "done", type: "text" }],
				id: "a1",
				model: { id: "deepseek-v4.1-flash", providerID: "deepseek" },
				time: { created: 2 },
				tokens: { input: 500_000 },
				type: "assistant" as const,
			},
			hostUser("u2", "next"),
		];
		expect(
			measuredRequestTokens(
				{
					messages: [wireAssistant("a1"), wireUser("u2", 10)],
					model: { id: "deepseek-v4.1-flash", providerID: "saygm" },
				},
				realProvider as never,
			),
		).toBeUndefined();
		// The strict id gap: a host balancer stub whose id is not in the request
		// is not measured.
		expect(
			measuredRequestTokens(
				{
					messages: [wireAssistant("other"), wireUser("u2", 10)],
					model: { id: "deepseek-v4.1-flash", providerID: "balancer" },
				},
				realProvider as never,
			),
		).toBeUndefined();
	});
});

describe("same-turn rolling-cut replay", () => {
	const zeroTokens = {
		cache: { read: 0, write: 0 },
		input: 0,
		output: 0,
		reasoning: 0,
	};

	function baseMixture() {
		return [
			sized("user", 80, "u1"),
			sized("assistant", 80, "a1"),
			sized("user", 80, "u2"),
			sized("assistant", 80, "a2"),
			sized("user", 80, "u3"),
		];
	}

	test("the real host SessionMessageInfo[] multi-step loop replays a cut across tool, synthetic and new turns", async () => {
		const db = rollingDb("0.2", "0.1");
		const logs: string[] = [];
		let contextCalls = 0;
		let resolveCalls = 0;
		const active: unknown[] = [
			hostUser("u1", big(80)),
			hostAssistant("a1", zeroTokens),
			hostCompaction("comp0"),
			hostUser("u2", big(80)),
			hostAssistant("a2", zeroTokens),
			hostUser("u3", big(80)),
		];
		const hook = createRollingHook({
			db,
			recordLog: (kind, text) => logs.push(`${kind}: ${text}`),
			resolve: () => {
				resolveCalls += 1;
				return [TARGET];
			},
			sessionContext: async () => {
				contextCalls += 1;
				return active as never;
			},
		});
		const base = baseMixture();
		const opening = contextEvent(base);
		expect(await hook(opening)).toBe(true);
		expect(opening.messages.map((entry) => entry.id)).toEqual([
			"u2",
			"a2",
			"u3",
		]);
		expect(logs).toHaveLength(1);
		expect(contextCalls).toBe(1);
		expect(resolveCalls).toBe(1);

		const c1 = agenticCall("c1", "t1");
		const r1 = agenticResult("r1", "t1", 20);
		const withTool = [...base, c1, r1];
		const toolEvent = contextEvent(withTool);
		expect(await hook(toolEvent)).toBe(true);
		expect(toolEvent.messages.map((entry) => entry.id)).toEqual([
			"u2",
			"a2",
			"u3",
			"c1",
			"r1",
		]);
		expect(logs).toHaveLength(1);
		expect(contextCalls).toBe(1);
		expect(resolveCalls).toBe(1);

		const a3 = sized("assistant", 10, "a3");
		const withAssistant = [...withTool, a3];
		const assistantEvent = contextEvent(withAssistant);
		expect(await hook(assistantEvent)).toBe(true);
		expect(assistantEvent.messages.map((entry) => entry.id)).toEqual([
			"u2",
			"a2",
			"u3",
			"c1",
			"r1",
			"a3",
		]);
		expect(logs).toHaveLength(1);
		expect(contextCalls).toBe(1);
		expect(resolveCalls).toBe(1);

		active.push(hostSynthetic("n1", "continue"));
		const n1 = sized("user", 10, "n1");
		const withNotice = [...withAssistant, n1];
		const noticeEvent = contextEvent(withNotice);
		expect(await hook(noticeEvent)).toBe(true);
		expect(noticeEvent.messages.map((entry) => entry.id)).toEqual([
			"u2",
			"a2",
			"u3",
			"c1",
			"r1",
			"a3",
			"n1",
		]);
		expect(logs).toHaveLength(1);
		expect(contextCalls).toBe(2);
		expect(resolveCalls).toBe(1);

		const c2 = agenticCall("c2", "t2");
		const withFollow = [...withNotice, c2];
		const followEvent = contextEvent(withFollow);
		expect(await hook(followEvent)).toBe(true);
		expect(followEvent.messages.map((entry) => entry.id)).toEqual([
			"u2",
			"a2",
			"u3",
			"c1",
			"r1",
			"a3",
			"n1",
			"c2",
		]);
		expect(logs).toHaveLength(1);
		expect(contextCalls).toBe(2);
		expect(resolveCalls).toBe(1);

		active.push(hostUser("u4", big(10)));
		const u4 = sized("user", 10, "u4");
		const withNew = [...withFollow, u4];
		const newEvent = contextEvent(withNew);
		expect(await hook(newEvent)).toBe(true);
		expect(newEvent.messages.map((entry) => entry.id)).toEqual([
			"u3",
			"c1",
			"r1",
			"a3",
			"n1",
			"c2",
			"u4",
		]);
		expect(logs).toHaveLength(2);
		expect(logs[1]).toContain("rolling dropped");
		expect(contextCalls).toBe(3);
		expect(resolveCalls).toBe(2);
	});

	test("a user-role tool-result continuation replays the cut without sessionContext", async () => {
		const db = rollingDb("0.2", "0.1");
		const logs: string[] = [];
		let contextCalls = 0;
		const hook = createRollingHook({
			db,
			recordLog: (kind, text) => logs.push(`${kind}: ${text}`),
			resolve: () => [TARGET],
			sessionContext: async () => {
				contextCalls += 1;
				return [] as never;
			},
		});
		const base = baseMixture();
		const opening = contextEvent(base);
		expect(await hook(opening)).toBe(true);
		expect(opening.messages.map((entry) => entry.id)).toEqual([
			"u2",
			"a2",
			"u3",
		]);
		expect(contextCalls).toBe(1);
		expect(logs).toHaveLength(1);

		const toolResultUser = {
			content: [
				{
					id: "t1",
					name: "read",
					result: { type: "text", value: big(20) },
					type: "tool-result",
				},
			],
			id: "utr",
			role: "user",
		};
		const continuation = contextEvent([...base, toolResultUser]);
		expect(await hook(continuation)).toBe(true);
		expect(continuation.messages.map((entry) => entry.id)).toEqual([
			"u2",
			"a2",
			"u3",
			"utr",
		]);
		expect(contextCalls).toBe(1);
		expect(logs).toHaveLength(1);
	});

	test("a changed-head re-prepare with an appended tool call replays the kept slice and the call", async () => {
		const db = rollingDb("0.2", "0.1");
		const { hook, logs } = hookFor(db);
		const base = baseMixture();
		const first = contextEvent(base);
		expect(await hook(first)).toBe(true);
		expect(logs).toHaveLength(1);

		const call = agenticCall("c1", "t1");
		const rebuilt = contextEvent([
			sized("assistant", 20, "s1"),
			sized("assistant", 80, "a1"),
			sized("user", 80, "u2"),
			sized("assistant", 80, "a2"),
			sized("user", 80, "u3"),
			call,
		]);
		expect(await hook(rebuilt)).toBe(true);
		expect(rebuilt.messages.map((entry) => entry.id)).toEqual([
			"u2",
			"a2",
			"u3",
			"c1",
		]);
		expect(logs).toHaveLength(1);
	});

	test("missing, gapped, reordered and duplicate kept ids defer unchanged with no log", async () => {
		const db = rollingDb("0.2", "0.1");
		const { hook, logs } = hookFor(db);
		const first = contextEvent(baseMixture());
		expect(await hook(first)).toBe(true);
		expect(logs).toHaveLength(1);

		const tail = [agenticCall("c1", "t1"), agenticResult("r1", "t1", 10)];
		const cases: FixtureMessage[][] = [
			[
				sized("user", 80, "u1"),
				sized("assistant", 80, "a1"),
				sized("user", 80, "u2"),
				sized("user", 80, "u3"),
				...tail,
			],
			[
				sized("user", 80, "u1"),
				sized("assistant", 80, "a1"),
				sized("user", 80, "u2"),
				sized("assistant", 5, "x"),
				sized("assistant", 80, "a2"),
				sized("user", 80, "u3"),
				...tail,
			],
			[
				sized("user", 80, "u1"),
				sized("assistant", 80, "a1"),
				sized("assistant", 80, "a2"),
				sized("user", 80, "u2"),
				sized("user", 80, "u3"),
				...tail,
			],
			[
				sized("user", 80, "u1"),
				sized("assistant", 80, "a1"),
				sized("user", 80, "u2"),
				sized("assistant", 80, "a2"),
				sized("user", 80, "u3"),
				sized("assistant", 5, "u2"),
				...tail,
			],
		];
		for (const messages of cases) {
			const snapshot = messages.slice();
			const event = contextEvent(messages);
			expect(await hook(event)).toBe(false);
			expect(event.messages).toEqual(snapshot);
			expect(logs).toHaveLength(1);
		}
	});

	test("id-less and mixed-id cuts defer continuations unchanged with no new log", async () => {
		const idlessDb = rollingDb("0.2", "0.05");
		const idless = hookFor(idlessDb);
		const prompt = {
			content: [{ text: big(80), type: "text" }],
			role: "user",
		};
		const idlessMessages = [
			{ content: [{ text: big(80), type: "text" }], role: "user" },
			{ content: [{ text: big(80), type: "text" }], role: "assistant" },
			prompt,
		];
		const idlessFirst = contextEvent(idlessMessages);
		expect(await idless.hook(idlessFirst)).toBe(true);
		expect(idlessFirst.messages).toEqual([prompt]);
		expect(idless.logs).toHaveLength(1);
		const idlessContinuationMessages = [
			...idlessMessages,
			{ content: [{ text: "more", type: "text" }], role: "assistant" },
		];
		const idlessContinuation = contextEvent(idlessContinuationMessages);
		expect(await idless.hook(idlessContinuation)).toBe(false);
		expect(idlessContinuation.messages).toEqual(idlessContinuationMessages);
		expect(idless.logs).toHaveLength(1);

		const mixedDb = rollingDb("0.2", "0.1");
		const mixed = hookFor(mixedDb);
		const mixedMessages = [
			sized("user", 80, "u1"),
			sized("assistant", 80, "a1"),
			sized("user", 80, "u2"),
			{ content: [{ text: big(80), type: "text" }], role: "assistant" },
			sized("user", 80, "u3"),
		];
		const mixedFirst = contextEvent(mixedMessages);
		expect(await mixed.hook(mixedFirst)).toBe(true);
		expect(mixedFirst.messages.map((entry) => entry.id)).toEqual([
			"u2",
			undefined,
			"u3",
		]);
		expect(mixed.logs).toHaveLength(1);
		const mixedContinuationMessages = [
			...mixedMessages,
			agenticCall("c1", "t1"),
			agenticResult("r1", "t1", 10),
		];
		const mixedContinuation = contextEvent(mixedContinuationMessages);
		expect(await mixed.hook(mixedContinuation)).toBe(false);
		expect(mixedContinuation.messages).toEqual(mixedContinuationMessages);
		expect(mixed.logs).toHaveLength(1);
	});

	test("a new user prompt under threshold carries the prior cut instead of sending the full history", async () => {
		const db = rollingDb("0.2", "0.1");
		const logs: string[] = [];
		let contextCalls = 0;
		let measuredMode = false;
		const measured = [
			measuredAssistant("a2", { input: 10 }),
			hostUser("u4", big(10)),
		];
		const hook = createRollingHook({
			db,
			recordLog: (kind, text) => logs.push(`${kind}: ${text}`),
			resolve: () => [TARGET],
			sessionContext: async () => {
				contextCalls += 1;
				return (measuredMode ? measured : []) as never;
			},
		});
		const base = baseMixture();
		const first = contextEvent(base);
		expect(await hook(first)).toBe(true);
		expect(first.messages.map((entry) => entry.id)).toEqual(["u2", "a2", "u3"]);
		expect(logs).toHaveLength(1);
		expect(contextCalls).toBe(1);

		// The prior cut's measured prompt is low, while the host reloads all of
		// base plus u4. The cut must carry forward rather than re-expand to base.
		measuredMode = true;
		const newTurnMessages = [...base, sized("user", 10, "u4")];
		const newTurn = contextEvent(newTurnMessages);
		expect(await hook(newTurn)).toBe(true);
		expect(newTurn.messages.map((entry) => entry.id)).toEqual([
			"u2",
			"a2",
			"u3",
			"u4",
		]);
		expect(logs).toHaveLength(1);
		expect(contextCalls).toBe(2);

		const continuationMessages = [
			...newTurnMessages,
			agenticCall("c1", "t1"),
			agenticResult("r1", "t1", 10),
		];
		const continuation = contextEvent(continuationMessages);
		expect(await hook(continuation)).toBe(true);
		expect(continuation.messages.map((entry) => entry.id)).toEqual([
			"u2",
			"a2",
			"u3",
			"u4",
			"c1",
			"r1",
		]);
		expect(logs).toHaveLength(1);
		expect(contextCalls).toBe(2);
	});

	test("a replay over the hard window is sent whole with one cannot-fit log and resets on a new turn", async () => {
		const db = rollingDb("0.2", "0.1");
		const narrow: SessionTarget = { ...TARGET, context: 400 };
		const { hook, logs } = hookFor(db, [narrow]);
		const base = [
			sized("user", 300, "u1"),
			sized("assistant", 300, "a1"),
			sized("user", 10, "u2"),
		];
		const first = contextEvent(base);
		expect(await hook(first)).toBe(true);
		expect(first.messages.map((entry) => entry.id)).toEqual(["u2"]);
		expect(logs).toHaveLength(1);
		expect(logs[0]).toContain("emergency");

		const c1 = agenticCall("c1", "t1");
		const r1 = agenticResult("r1", "t1", 500);
		const withHuge = [...base, c1, r1];
		const continued = contextEvent(withHuge);
		expect(await hook(continued)).toBe(true);
		expect(continued.messages.map((entry) => entry.id)).toEqual([
			"u2",
			"c1",
			"r1",
		]);
		expect(continued.messages[1]).toBe(c1);
		expect(continued.messages[2]).toBe(r1);
		expect(logs).toHaveLength(2);
		expect(logs[1]).toContain("active turn replay is over the hard window");
		expect(logs[1]).toContain("cannot fit without splitting the active turn");
		expect(logs[1]).toContain("left whole");

		const a4 = sized("assistant", 10, "a4");
		const withMore = [...withHuge, a4];
		const more = contextEvent(withMore);
		expect(await hook(more)).toBe(true);
		expect(more.messages.map((entry) => entry.id)).toEqual([
			"u2",
			"c1",
			"r1",
			"a4",
		]);
		expect(logs).toHaveLength(2);

		const retry = contextEvent(withMore.slice());
		expect(await hook(retry)).toBe(true);
		expect(retry.messages.map((entry) => entry.id)).toEqual([
			"u2",
			"c1",
			"r1",
			"a4",
		]);
		expect(logs).toHaveLength(2);

		const u5 = sized("user", 10, "u5");
		const withNew = [...withMore, u5];
		const fresh = contextEvent(withNew);
		expect(await hook(fresh)).toBe(true);
		expect(fresh.messages.map((entry) => entry.id)).toEqual(["u5"]);
		expect(logs).toHaveLength(3);

		const c5 = agenticCall("c5", "t5");
		const r5 = agenticResult("r5", "t5", 500);
		const next = contextEvent([...withNew, c5, r5]);
		expect(await hook(next)).toBe(true);
		expect(next.messages.map((entry) => entry.id)).toEqual(["u5", "c5", "r5"]);
		expect(logs).toHaveLength(4);
		expect(logs[3]).toContain("active turn replay is over the hard window");
	});

	test("an unknown target window still replays and never logs overflow", async () => {
		const db = rollingDb("0.2", "0.1");
		const unknown: SessionTarget = {
			familyKey: "deepseek-v4.1-flash",
			providerID: "p1",
		};
		const { hook, logs } = hookFor(db, [unknown]);
		const base = baseMixture();
		const first = contextEvent(base);
		expect(await hook(first)).toBe(true);
		expect(first.messages.map((entry) => entry.id)).toEqual(["u2", "a2", "u3"]);
		expect(logs).toHaveLength(1);

		const c1 = agenticCall("c1", "t1");
		const r1 = agenticResult("r1", "t1", 5000);
		const continued = contextEvent([...base, c1, r1]);
		expect(await hook(continued)).toBe(true);
		expect(continued.messages.map((entry) => entry.id)).toEqual([
			"u2",
			"a2",
			"u3",
			"c1",
			"r1",
		]);
		expect(logs).toHaveLength(1);
	});

	test("trim mode replays the same cut boundary for a continuation", async () => {
		const db = trimDb("0.2");
		const { hook, logs } = hookFor(db);
		const base = baseMixture();
		const first = contextEvent(base);
		expect(await hook(first)).toBe(true);
		expect(first.messages.map((entry) => entry.id)).toEqual(["u2", "a2", "u3"]);
		expect(logs).toHaveLength(1);

		const c1 = agenticCall("c1", "t1");
		const r1 = agenticResult("r1", "t1", 20);
		const continued = contextEvent([...base, c1, r1]);
		expect(await hook(continued)).toBe(true);
		expect(continued.messages.map((entry) => entry.id)).toEqual([
			"u2",
			"a2",
			"u3",
			"c1",
			"r1",
		]);
		expect(logs).toHaveLength(1);
	});

	test("trim replay over the hard window is sent whole with one cannot-fit log", async () => {
		const db = trimDb("0.2");
		const narrow: SessionTarget = { ...TARGET, context: 400 };
		const { hook, logs } = hookFor(db, [narrow]);
		const base = baseMixture();
		const first = contextEvent(base);
		expect(await hook(first)).toBe(true);
		expect(first.messages.map((entry) => entry.id)).toEqual(["u2", "a2", "u3"]);
		expect(logs).toHaveLength(1);
		expect(logs[0]).toContain("trim dropped");

		const c1 = agenticCall("c1", "t1");
		const r1 = agenticResult("r1", "t1", 500);
		const withHuge = [...base, c1, r1];
		const continued = contextEvent(withHuge);
		expect(await hook(continued)).toBe(true);
		expect(continued.messages.map((entry) => entry.id)).toEqual([
			"u2",
			"a2",
			"u3",
			"c1",
			"r1",
		]);
		expect(logs).toHaveLength(2);
		expect(logs[1]).toContain("active turn replay is over the hard window");
		expect(logs[1]).toContain("cannot fit");
		expect(logs[1]).not.toContain("trim dropped");

		const retry = contextEvent(withHuge.slice());
		expect(await hook(retry)).toBe(true);
		expect(retry.messages.map((entry) => entry.id)).toEqual([
			"u2",
			"a2",
			"u3",
			"c1",
			"r1",
		]);
		expect(logs).toHaveLength(2);

		const more = contextEvent([...withHuge, sized("assistant", 10, "a4")]);
		expect(await hook(more)).toBe(true);
		expect(more.messages.map((entry) => entry.id)).toEqual([
			"u2",
			"a2",
			"u3",
			"c1",
			"r1",
			"a4",
		]);
		expect(logs).toHaveLength(2);
	});

	test("a hard-window cannot-fit turn retry and continuation defer with one log", async () => {
		const db = rollingDb("0.2", "0.1");
		const narrow: SessionTarget = { ...TARGET, context: 100 };
		const { hook, logs } = hookFor(db, [narrow]);
		const messages = [sized("user", 150, "u1")];
		const first = contextEvent(messages);
		expect(await hook(first)).toBe(false);
		expect(first.messages).toEqual(messages);
		expect(logs).toHaveLength(1);
		expect(logs[0]).toContain("cannot fit");

		const retry = contextEvent(messages.slice());
		expect(await hook(retry)).toBe(false);
		expect(retry.messages).toEqual(messages);
		expect(logs).toHaveLength(1);

		const continuationMessages = [...messages, sized("assistant", 10, "a1")];
		const continuation = contextEvent(continuationMessages);
		expect(await hook(continuation)).toBe(false);
		expect(continuation.messages).toEqual(continuationMessages);
		expect(logs).toHaveLength(1);
	});

	test("replay overflow compares the current request overhead against the cut-time window", async () => {
		const u3 = sized("user", 100, "u3");
		const makeCut = async () => {
			const db = rollingDb("0.3", "0.1");
			const narrow: SessionTarget = { ...TARGET, context: 400 };
			const { hook, logs } = hookFor(db, [narrow]);
			const opening = [
				sized("user", 100, "u1"),
				sized("assistant", 100, "a1"),
				sized("user", 100, "u2"),
				sized("assistant", 100, "a2"),
				u3,
			];
			const first = contextEvent(opening);
			expect(await hook(first)).toBe(true);
			expect(first.messages.map((entry) => entry.id)).toEqual(["u3"]);
			expect(logs).toHaveLength(1);
			return { hook, logs, opening };
		};
		const c1 = agenticCall("c1", "t1");
		const r1 = agenticResult("r1", "t1", 250);

		{
			const { hook, logs, opening } = await makeCut();
			const heavySystem = [{ text: big(60), type: "text" }];
			const heavyTools = {
				read: { description: "x".repeat(160), input: { type: "object" } },
			};
			const continuationMessages = [...opening, c1, r1];
			expect(
				estimateRequestTokens({
					messages: [u3, c1, r1],
					system: heavySystem,
					tools: heavyTools,
				}),
			).toBeGreaterThan(400);
			const continued = {
				...contextEvent(continuationMessages),
				system: heavySystem,
				tools: heavyTools,
			};
			expect(await hook(continued)).toBe(true);
			expect(continued.messages.map((entry) => entry.id)).toEqual([
				"u3",
				"c1",
				"r1",
			]);
			expect(logs).toHaveLength(2);
			expect(logs[1]).toContain("active turn replay is over the hard window");
			expect(logs[1]).toContain("cannot fit without splitting the active turn");

			const nextMessages = [
				...continuationMessages,
				sized("assistant", 10, "a4"),
			];
			const next = {
				...contextEvent(nextMessages),
				system: heavySystem,
				tools: heavyTools,
			};
			expect(await hook(next)).toBe(true);
			expect(next.messages.map((entry) => entry.id)).toEqual([
				"u3",
				"c1",
				"r1",
				"a4",
			]);
			expect(logs).toHaveLength(2);
		}

		{
			const { hook, logs, opening } = await makeCut();
			const lightSystem = [{ text: big(10), type: "text" }];
			const continuationMessages = [...opening, c1, r1];
			expect(
				estimateRequestTokens({
					messages: [u3, c1, r1],
					system: lightSystem,
					tools: {},
				}),
			).toBeLessThanOrEqual(400);
			const continued = {
				...contextEvent(continuationMessages),
				system: lightSystem,
				tools: {},
			};
			expect(await hook(continued)).toBe(true);
			expect(continued.messages.map((entry) => entry.id)).toEqual([
				"u3",
				"c1",
				"r1",
			]);
			expect(logs).toHaveLength(1);
		}
	});
});

function taggedMessage(role: string, tokens: number, id: string, tag: string) {
	const text = `${tag}${"x".repeat(tokens * 4 - tag.length)}`;
	return { content: [{ text, type: "text" }], id, role };
}

function idsOf(messages: readonly { id?: unknown }[] | undefined) {
	return (messages ?? []).map((entry) => entry.id);
}

describe("leading system/developer instruction preservation", () => {
	test("normal rolling and trim cuts keep system/developer at the top", () => {
		const system = sized("system", 100, "sys");
		const developer = sized("developer", 80, "dev");
		const messages = [
			system,
			developer,
			sized("user", 100, "u1"),
			sized("assistant", 100, "a1"),
			sized("user", 100, "u2"),
			sized("assistant", 100, "a2"),
			sized("user", 100, "u3"),
		];
		const original = messages.slice();

		for (const fitted of [
			rollMessages(messages, 350),
			trimMessages(messages, 350),
		]) {
			expect(idsOf(fitted?.messages)).toEqual(["sys", "dev", "u2", "a2", "u3"]);
			expect(fitted?.messages[0]).toBe(system);
			expect(fitted?.messages[1]).toBe(developer);
			expect(fitted?.dropped).toBe(2);
			expect(fitted?.keptTokens).toBe(480);
		}
		expect(messages).toEqual(original);
	});

	test("only the exact lower-case contiguous leading roles count as instructions", () => {
		const blockers: FixtureMessage[] = [
			sized("SYSTEM", 50, "blocker"),
			{ content: [{ text: big(50), type: "text" }], id: "blocker" },
			sized("tool", 50, "blocker"),
		];
		for (const [index, blocker] of blockers.entries()) {
			const messages = [
				blocker,
				sized(index % 2 === 0 ? "system" : "developer", 50, "follower"),
				sized("user", 100, "u1"),
				sized("assistant", 100, "a1"),
				sized("user", 100, "u2"),
				sized("assistant", 100, "a2"),
				sized("user", 100, "u3"),
			];
			for (const fitted of [
				rollMessages(messages, 200),
				trimMessages(messages, 200),
			]) {
				expect(idsOf(fitted?.messages)).toEqual(["u2", "a2", "u3"]);
				expect(fitted?.dropped).toBe(4);
			}
		}

		const droppedMid = [
			sized("system", 20, "sys"),
			sized("user", 100, "u1"),
			sized("assistant", 100, "a1"),
			sized("system", 50, "mid"),
			sized("user", 100, "u2"),
			sized("assistant", 100, "a2"),
			sized("user", 100, "u3"),
		];
		for (const fitted of [
			rollMessages(droppedMid, 250),
			trimMessages(droppedMid, 250),
		]) {
			expect(idsOf(fitted?.messages)).toEqual(["sys", "u2", "a2", "u3"]);
		}

		const keptMid = [
			sized("system", 20, "sys"),
			sized("user", 100, "u1"),
			sized("assistant", 100, "a1"),
			sized("user", 100, "u2"),
			sized("developer", 50, "mid"),
			sized("assistant", 100, "a2"),
			sized("user", 100, "u3"),
		];
		for (const fitted of [
			rollMessages(keptMid, 250),
			trimMessages(keptMid, 250),
		]) {
			expect(idsOf(fitted?.messages)).toEqual(["sys", "u2", "mid", "a2", "u3"]);
		}
	});

	test("isInstructionMessage recognizes only exact system/developer records", () => {
		const helper = (
			rollingCore as unknown as {
				isInstructionMessage?: (message: unknown) => boolean;
			}
		).isInstructionMessage;
		expect(typeof helper).toBe("function");
		if (!helper) return;
		expect(helper({ role: "system" })).toBe(true);
		expect(helper({ role: "developer" })).toBe(true);
		expect(helper({ role: "System" })).toBe(false);
		expect(helper({ role: "assistant" })).toBe(false);
		expect(helper({ content: [] })).toBe(false);
		expect(helper(null)).toBe(false);
		expect(helper([])).toBe(false);
	});

	test("instruction tokens count toward keep floors and trim budgets", () => {
		const system = sized("system", 100, "sys");
		const developer = sized("developer", 100, "dev");
		const messages = [
			system,
			developer,
			sized("user", 60, "u1"),
			sized("assistant", 60, "a1"),
			sized("user", 40, "u2"),
			sized("assistant", 30, "a2"),
			sized("user", 20, "u3"),
		];
		for (const threshold of [200, 150]) {
			const rolled = rollMessages(messages, threshold);
			expect(idsOf(rolled?.messages)).toEqual(["sys", "dev", "u3"]);
			expect(rolled?.messages[0]).toBe(system);
			expect(rolled?.messages[1]).toBe(developer);
			expect(rolled?.dropped).toBe(4);
			expect(rolled?.keptTokens).toBe(220);
			expect(rolled?.keptTokens).toBeGreaterThanOrEqual(threshold);

			const trimmed = trimMessages(messages, threshold);
			expect(idsOf(trimmed?.messages)).toEqual(["sys", "dev", "u3"]);
			expect(trimmed?.dropped).toBe(4);
			expect(trimmed?.keptTokens).toBe(220);
		}

		const single = [
			system,
			developer,
			sized("user", 40, "u1"),
			sized("assistant", 40, "a1"),
		];
		for (const threshold of [200, 150]) {
			expect(rollMessages(single, threshold)).toBeUndefined();
			expect(trimMessages(single, threshold)).toBeUndefined();
		}
	});

	test("hard-window candidates include instruction tokens", () => {
		const system = sized("system", 100, "sys");
		const developer = sized("developer", 50, "dev");
		const messages = [
			system,
			developer,
			sized("user", 100, "u1"),
			sized("assistant", 100, "a1"),
			sized("user", 60, "u2"),
			sized("assistant", 40, "a2"),
			sized("user", 20, "u3"),
		];

		for (const fitted of [
			rollMessages(messages, 250, 220),
			trimMessages(messages, 250, 220),
		]) {
			expect(idsOf(fitted?.messages)).toEqual(["sys", "dev", "u3"]);
			expect(fitted?.messages[0]).toBe(system);
			expect(fitted?.messages[1]).toBe(developer);
			expect(fitted?.dropped).toBe(4);
			expect(fitted?.keptTokens).toBe(170);
			expect(fitted?.emergency).toBe("hard-window");
		}
	});

	test("instructions alone over the hard window are preserved or left unchanged", () => {
		const system = sized("system", 150, "sys");
		const developer = sized("developer", 150, "dev");
		const one = [
			system,
			developer,
			sized("user", 10, "u1"),
			sized("assistant", 10, "a1"),
		];
		expect(rollMessages(one, 310, 200)).toBeUndefined();
		expect(trimMessages(one, 310, 200)).toBeUndefined();

		const more = [
			system,
			developer,
			sized("user", 10, "u1"),
			sized("assistant", 10, "a1"),
			sized("user", 10, "u2"),
			sized("assistant", 10, "a2"),
			sized("user", 10, "u3"),
		];
		for (const fitted of [
			rollMessages(more, 320, 200),
			trimMessages(more, 320, 200),
		]) {
			expect(idsOf(fitted?.messages)).toEqual(["sys", "dev", "u2", "a2", "u3"]);
			expect(fitted?.messages[0]).toBe(system);
			expect(fitted?.messages[1]).toBe(developer);
			expect(fitted?.dropped).toBe(2);
			expect(fitted?.keptTokens).toBe(330);
			expect(fitted?.emergency).toBe("hard-window");
		}
	});

	test("whole-list fit uses suffix[0] and no-turn instruction lists stay unchanged", () => {
		const prefix = [
			sized("system", 100, "sys"),
			sized("developer", 100, "dev"),
		];
		const fitting = [
			...prefix,
			sized("user", 100, "u1"),
			sized("assistant", 100, "a1"),
		];
		expect(rollMessages(fitting, 450)).toBeUndefined();
		expect(trimMessages(fitting, 450)).toBeUndefined();

		const floorCase = [
			sized("system", 100, "sys"),
			sized("user", 80, "u1"),
			sized("assistant", 70, "a1"),
			sized("user", 50, "u2"),
		];
		expect(rollMessages(floorCase, 250, 350)).toBeUndefined();

		const trimCase = [
			sized("system", 100, "sys"),
			sized("user", 80, "u1"),
			sized("assistant", 70, "a1"),
			sized("user", 50, "u2"),
		];
		const trimmed = trimMessages(trimCase, 250, 350);
		expect(idsOf(trimmed?.messages)).toEqual(["sys", "u2"]);
		expect(trimmed?.dropped).toBe(2);
		expect(trimmed?.keptTokens).toBe(150);
		expect(trimmed?.emergency).toBeUndefined();

		const instructionsOnly = [
			sized("system", 100, "sys"),
			sized("developer", 100, "dev"),
		];
		expect(rollMessages(instructionsOnly, 100)).toBeUndefined();
		expect(trimMessages(instructionsOnly, 100)).toBeUndefined();
	});
});

describe("instruction-prefixed cuts and replays in rolling and trim hooks", () => {
	const zeroTokens = {
		cache: { read: 0, write: 0 },
		input: 0,
		output: 0,
		reasoning: 0,
	};

	function prefixedBase() {
		return [
			taggedMessage("system", 30, "sys", "WIRE_SYSTEM_"),
			taggedMessage("developer", 30, "dev", "WIRE_DEV_"),
			sized("user", 80, "u1"),
			sized("assistant", 80, "a1"),
			sized("user", 80, "u2"),
			sized("assistant", 80, "a2"),
			sized("user", 80, "u3"),
		];
	}

	function plainBase() {
		return [
			sized("user", 80, "u1"),
			sized("assistant", 80, "a1"),
			sized("user", 80, "u2"),
			sized("assistant", 80, "a2"),
			sized("user", 80, "u3"),
		];
	}

	async function cutPrefixed(mode: "rolling" | "trim" = "rolling") {
		const db = mode === "rolling" ? rollingDb("0.2", "0.16") : trimDb("0.35");
		const logs: string[] = [];
		const calls = { context: 0, resolve: 0 };
		const active: unknown[] = [
			hostUser("u1", big(80)),
			hostAssistant("a1", zeroTokens),
			hostUser("u2", big(80)),
			hostAssistant("a2", zeroTokens),
			hostUser("u3", big(80)),
		];
		const hook = createRollingHook({
			db,
			recordLog: (kind, text) => logs.push(`${kind}: ${text}`),
			resolve: () => {
				calls.resolve += 1;
				return [TARGET];
			},
			sessionContext: async () => {
				calls.context += 1;
				return active as never;
			},
		});
		const base = prefixedBase();
		const opening = contextEvent(base);
		expect(await hook(opening)).toBe(true);
		expect(idsOf(opening.messages)).toEqual(["sys", "dev", "u2", "a2", "u3"]);
		expect(logs).toHaveLength(1);
		return { base, calls, hook, logs };
	}

	test("normal hook cuts preserve instructions and leave host system and tools untouched", async () => {
		const hostText = `HOST_SYSTEM_${"x".repeat(68)}`;
		const system = [{ text: hostText, type: "text" }];
		const tools = {
			look: { description: "inspect", input: { type: "object" } },
		};
		const messages = () => [
			taggedMessage("system", 30, "sys", "WIRE_SYSTEM_"),
			taggedMessage("developer", 30, "dev", "WIRE_DEV_"),
			sized("user", 80, "u1"),
			sized("assistant", 80, "a1"),
			sized("user", 80, "u2"),
			sized("assistant", 80, "a2"),
			sized("user", 80, "u3"),
		];
		const cases = [
			{ db: rollingDb("0.25", "0.16"), mode: "rolling", threshold: 250 },
			{ db: trimDb("0.377"), mode: "trim", threshold: 377 },
		];

		for (const entry of cases) {
			const input = messages();
			const event = { ...contextEvent(input), system, tools };
			expect(estimateOverheadTokens(event)).toBe(27);
			const { hook, logs } = hookFor(entry.db);

			expect(await hook(event)).toBe(true);
			expect(idsOf(event.messages)).toEqual(["sys", "dev", "u2", "a2", "u3"]);
			expect(event.messages[0]).toBe(input[0]);
			expect(event.messages[1]).toBe(input[1]);
			expect(event.system).toBe(system);
			expect(event.tools).toBe(tools);
			expect(event.system).toEqual([{ text: hostText, type: "text" }]);
			expect(event.tools).toEqual({
				look: { description: "inspect", input: { type: "object" } },
			});
			expect(
				event.messages.some((message) =>
					JSON.stringify(message).includes("HOST_SYSTEM_"),
				),
			).toBe(false);
			expect(hostText.includes("WIRE_SYSTEM_")).toBe(false);
			expect(estimateRequestTokens(event)).toBe(27 + 300);
			expect(logs).toHaveLength(1);
			expect(logs[0]).toContain(`reached 487 of ${entry.threshold} tokens`);
			expect(logs[0]).toContain(
				`${entry.mode} dropped 2 older messages, keeping 300`,
			);
		}
	});

	test("hard-window new requests keep instructions and log emergency/cannot-fit once", async () => {
		const emergencyCases = [
			{ db: rollingDb("0.3", "0.3"), mode: "rolling" },
			{ db: trimDb("0.4"), mode: "trim" },
		];
		for (const entry of emergencyCases) {
			const narrow: SessionTarget = { ...TARGET, context: 400 };
			const { hook, logs } = hookFor(entry.db, [narrow]);
			const input = [
				sized("system", 100, "sys"),
				sized("developer", 50, "dev"),
				sized("user", 200, "u1"),
				sized("assistant", 150, "a1"),
				sized("user", 60, "u2"),
			];
			const event = contextEvent(input);

			expect(await hook(event)).toBe(true);
			expect(idsOf(event.messages)).toEqual(["sys", "dev", "u2"]);
			expect(event.messages[0]).toBe(input[0]);
			expect(event.messages[1]).toBe(input[1]);
			expect(logs).toHaveLength(1);
			expect(logs[0]).toContain("emergency (hard window)");
			expect(logs[0]).not.toContain("cannot fit");
		}

		const cannotCases = [
			{ db: rollingDb("0.2", "0.05"), mode: "rolling" },
			{ db: trimDb("0.2"), mode: "trim" },
		];
		for (const entry of cannotCases) {
			const narrow: SessionTarget = { ...TARGET, context: 200 };
			const { hook, logs } = hookFor(entry.db, [narrow]);
			const input = [
				sized("system", 100, "sys"),
				sized("developer", 50, "dev"),
				sized("user", 100, "u1"),
			];
			const first = contextEvent(input);
			expect(await hook(first)).toBe(false);
			expect(first.messages).toBe(input);
			expect(first.messages).toEqual(input);
			expect(logs).toHaveLength(1);
			expect(logs[0]).toContain("cannot fit");

			const retry = contextEvent(input.slice());
			expect(await hook(retry)).toBe(false);
			expect(idsOf(retry.messages)).toEqual(["sys", "dev", "u1"]);
			expect(retry.messages[0]).toBe(input[0]);
			expect(retry.messages[1]).toBe(input[1]);
			expect(logs).toHaveLength(1);
		}
	});

	test("real-host multi-step replay from uncut history keeps instructions and recuts on a new turn", async () => {
		const cases = [
			{
				db: () => rollingDb("0.2", "0.16"),
				mode: "rolling",
				nextCut: true,
				nextDropped: 2,
				nextIds: ["sys", "dev", "u3", "c1", "r1", "a3", "u4"],
				nextKept: 182,
			},
			{
				db: () => trimDb("0.35"),
				mode: "trim",
				nextCut: false,
				nextDropped: 0,
				nextIds: ["sys", "dev", "u2", "a2", "u3", "c1", "r1", "a3", "u4"],
				nextKept: 342,
			},
		];
		for (const entry of cases) {
			const logs: string[] = [];
			let contextCalls = 0;
			let resolveCalls = 0;
			const active: unknown[] = [
				hostUser("u1", big(80)),
				hostAssistant("a1", zeroTokens),
				hostUser("u2", big(80)),
				hostAssistant("a2", zeroTokens),
				hostUser("u3", big(80)),
			];
			const hook = createRollingHook({
				db: entry.db(),
				recordLog: (kind, text) => logs.push(`${kind}: ${text}`),
				resolve: () => {
					resolveCalls += 1;
					return [TARGET];
				},
				sessionContext: async () => {
					contextCalls += 1;
					return active as never;
				},
			});
			const base = prefixedBase();
			const opening = contextEvent(base);
			expect(await hook(opening)).toBe(true);
			expect(idsOf(opening.messages)).toEqual(["sys", "dev", "u2", "a2", "u3"]);
			expect(logs).toHaveLength(1);
			expect(contextCalls).toBe(1);
			expect(resolveCalls).toBe(1);

			const c1 = agenticCall("c1", "t1");
			const r1 = agenticResult("r1", "t1", 20);
			const withTool = [...base, c1, r1];
			const toolEvent = contextEvent(withTool);
			expect(await hook(toolEvent)).toBe(true);
			expect(idsOf(toolEvent.messages)).toEqual([
				"sys",
				"dev",
				"u2",
				"a2",
				"u3",
				"c1",
				"r1",
			]);
			expect(toolEvent.messages[0]).toBe(base[0]);
			expect(toolEvent.messages[1]).toBe(base[1]);
			expect(logs).toHaveLength(1);
			expect(contextCalls).toBe(1);
			expect(resolveCalls).toBe(1);

			const a3 = sized("assistant", 10, "a3");
			const withAssistant = [...withTool, a3];
			const assistantEvent = contextEvent(withAssistant);
			expect(await hook(assistantEvent)).toBe(true);
			expect(idsOf(assistantEvent.messages)).toEqual([
				"sys",
				"dev",
				"u2",
				"a2",
				"u3",
				"c1",
				"r1",
				"a3",
			]);
			expect(logs).toHaveLength(1);
			expect(contextCalls).toBe(1);
			expect(resolveCalls).toBe(1);

			const checkpoint = {
				content: [{ provider: "p", text: "prior summary", type: "compaction" }],
				id: "cp0",
				role: "assistant",
			};
			const changedEvent = contextEvent([checkpoint, ...withAssistant]);
			expect(await hook(changedEvent)).toBe(true);
			expect(idsOf(changedEvent.messages)).toEqual([
				"sys",
				"dev",
				"u2",
				"a2",
				"u3",
				"c1",
				"r1",
				"a3",
			]);
			expect(changedEvent.messages[0]).toBe(base[0]);
			expect(changedEvent.messages[1]).toBe(base[1]);
			expect(logs).toHaveLength(1);
			expect(contextCalls).toBe(1);
			expect(resolveCalls).toBe(1);

			active.push(hostUser("u4", big(10)));
			const u4 = sized("user", 10, "u4");
			const newEvent = contextEvent([...withAssistant, u4]);
			expect(await hook(newEvent)).toBe(true);
			expect(idsOf(newEvent.messages)).toEqual(entry.nextIds);
			expect(newEvent.messages[0]).toBe(base[0]);
			expect(newEvent.messages[1]).toBe(base[1]);
			if (entry.nextCut) {
				expect(logs).toHaveLength(2);
				expect(logs[1]).toContain(
					`${entry.mode} dropped ${entry.nextDropped} older messages, keeping ${entry.nextKept}`,
				);
			} else {
				// The prior trim already fits the new turn without another cut.
				expect(logs).toHaveLength(1);
			}
			expect(contextCalls).toBe(2);
			expect(resolveCalls).toBe(2);
		}
	});

	test("split-segment replay defers invalid instruction or turn segments unchanged", async () => {
		const { hook, logs, base, calls } = await cutPrefixed();
		const [sys, dev, , , , ,] = base;
		const tail = [agenticCall("c1", "t1"), agenticResult("r1", "t1", 10)];
		const checkpoint = {
			content: [{ provider: "p", text: "inside summary", type: "compaction" }],
			id: "cp-inside",
			role: "assistant",
		};
		const continuation = () => [...base, ...tail];
		const cases: FixtureMessage[][] = [
			continuation().filter((entry) => entry.id !== "sys"),
			[...base, { ...sys }, ...tail],
			[sys, checkpoint, dev, ...base.slice(2), ...tail],
			[...base.slice(0, 5), checkpoint, ...base.slice(5), ...tail],
			[
				...base.map((entry) =>
					entry.id === "sys" ? { ...entry, role: "user" } : entry,
				),
				...tail,
			],
			[
				...base.map((entry) =>
					entry.id === "u2" ? { ...entry, role: "assistant" } : entry,
				),
				...tail,
			],
			[
				...base.map((entry) =>
					entry.id === "u2"
						? {
								...entry,
								content: [
									{
										id: "t9",
										name: "read",
										result: { type: "text", value: "x" },
										type: "tool-result",
									},
								],
							}
						: entry,
				),
				...tail,
			],
			[...base.slice(4), ...base.slice(0, 4), ...tail],
			[...base.slice(2), ...tail],
		];

		for (const messages of cases) {
			const snapshot = messages.slice();
			const event = contextEvent(messages);
			expect(await hook(event)).toBe(false);
			expect(event.messages).toBe(messages);
			expect(event.messages).toEqual(snapshot);
			expect(logs).toHaveLength(1);
			expect(calls.context).toBe(1);
			expect(calls.resolve).toBe(1);
		}
	});

	test("split-segment replay allows and ignores dropped-history insertions in the gap", async () => {
		const { hook, logs, base, calls } = await cutPrefixed();
		const [sys, dev, u1, a1, u2, a2, u3] = base;
		const gapCheckpoint = {
			content: [{ provider: "p", text: "gap summary", type: "compaction" }],
			id: "gap",
			role: "assistant",
		};
		const tail = [agenticCall("c1", "t1"), agenticResult("r1", "t1", 10)];
		const messages = [sys, dev, gapCheckpoint, u1, a1, u2, a2, u3, ...tail];
		const event = contextEvent(messages);

		expect(await hook(event)).toBe(true);
		expect(idsOf(event.messages)).toEqual([
			"sys",
			"dev",
			"u2",
			"a2",
			"u3",
			"c1",
			"r1",
		]);
		expect(event.messages[0]).toBe(sys);
		expect(event.messages[1]).toBe(dev);
		expect(
			event.messages.some(
				(entry) => entry.id === "gap" || entry.id === "u1" || entry.id === "a1",
			),
		).toBe(false);
		expect(logs).toHaveLength(1);
		expect(calls.context).toBe(1);
		expect(calls.resolve).toBe(1);
	});

	test("replay state splits instruction/turn IDs and id-less segments defer without partial replay", async () => {
		const base = prefixedBase();
		expect(keptIDsForReplay([base[0], base[1]])).toEqual(["sys", "dev"]);
		expect(keptIDsForReplay([])).toEqual([]);
		expect(keptIDsForReplay(base)).toEqual([
			"sys",
			"dev",
			"u1",
			"a1",
			"u2",
			"a2",
			"u3",
		]);

		const plain = plainBase();
		const plainHook = hookFor(rollingDb("0.2", "0.1"));
		const firstPlain = contextEvent(plain);
		expect(await plainHook.hook(firstPlain)).toBe(true);
		expect(idsOf(firstPlain.messages)).toEqual(["u2", "a2", "u3"]);
		const plainContinuation = contextEvent([
			...plain,
			agenticCall("c1", "t1"),
			agenticResult("r1", "t1", 10),
		]);
		expect(await plainHook.hook(plainContinuation)).toBe(true);
		expect(idsOf(plainContinuation.messages)).toEqual([
			"u2",
			"a2",
			"u3",
			"c1",
			"r1",
		]);
		expect(plainHook.logs).toHaveLength(1);

		const noIdSystem = { ...base[0], id: undefined };
		const idlessInstruction = hookFor(rollingDb("0.2", "0.16"));
		const idlessMessages = [noIdSystem, ...base.slice(1)];
		const firstInstruction = contextEvent(idlessMessages);
		expect(await idlessInstruction.hook(firstInstruction)).toBe(true);
		expect(idsOf(firstInstruction.messages)).toEqual([
			undefined,
			"dev",
			"u2",
			"a2",
			"u3",
		]);
		expect(firstInstruction.messages[0]).toBe(noIdSystem);
		expect(idlessInstruction.logs).toHaveLength(1);
		const instructionContinuationMessages = [
			...idlessMessages,
			agenticCall("c1", "t1"),
			agenticResult("r1", "t1", 10),
		];
		const instructionContinuation = contextEvent(
			instructionContinuationMessages,
		);
		expect(await idlessInstruction.hook(instructionContinuation)).toBe(false);
		expect(instructionContinuation.messages).toBe(
			instructionContinuationMessages,
		);
		expect(idlessInstruction.logs).toHaveLength(1);

		const noIdAssistant = {
			content: [{ text: big(80), type: "text" }],
			role: "assistant",
		};
		const mixedMessages = [
			...base.slice(0, 5),
			noIdAssistant,
			...base.slice(6),
		];
		const mixedHook = hookFor(rollingDb("0.2", "0.16"));
		const firstMixed = contextEvent(mixedMessages);
		expect(await mixedHook.hook(firstMixed)).toBe(true);
		expect(idsOf(firstMixed.messages)).toEqual([
			"sys",
			"dev",
			"u2",
			undefined,
			"u3",
		]);
		expect(firstMixed.messages[3]).toBe(noIdAssistant);
		expect(mixedHook.logs).toHaveLength(1);
		const mixedContinuationMessages = [
			...mixedMessages,
			agenticCall("c1", "t1"),
			agenticResult("r1", "t1", 10),
		];
		const mixedContinuation = contextEvent(mixedContinuationMessages);
		expect(await mixedHook.hook(mixedContinuation)).toBe(false);
		expect(mixedContinuation.messages).toBe(mixedContinuationMessages);
		expect(mixedHook.logs).toHaveLength(1);
	});

	test("replay overflow with instructions logs once and leaves host system untouched", async () => {
		const hostText = `HOST_SYSTEM_${"x".repeat(28)}`;
		const hostSystem = [{ text: hostText, type: "text" }];
		const cases = [
			{
				db: () => rollingDb("0.27", "0.16"),
				mode: "rolling",
			},
			{
				db: () => trimDb("0.42"),
				mode: "trim",
			},
		];
		for (const entry of cases) {
			const narrow: SessionTarget = { ...TARGET, context: 500 };
			const logs: string[] = [];
			let contextCalls = 0;
			let resolveCalls = 0;
			const hook = createRollingHook({
				db: entry.db(),
				recordLog: (kind, text) => logs.push(`${kind}: ${text}`),
				resolve: () => {
					resolveCalls += 1;
					return [narrow];
				},
				sessionContext: async () => {
					contextCalls += 1;
					return [] as never;
				},
			});
			const base = prefixedBase();
			const opening = { ...contextEvent(base), system: hostSystem };
			expect(await hook(opening)).toBe(true);
			expect(idsOf(opening.messages)).toEqual(["sys", "dev", "u2", "a2", "u3"]);
			expect(opening.system).toBe(hostSystem);
			expect(logs).toHaveLength(1);
			expect(logs[0]).toContain(
				`${entry.mode} dropped 2 older messages, keeping 300`,
			);
			expect(contextCalls).toBe(1);
			expect(resolveCalls).toBe(1);

			const c1 = agenticCall("c1", "t1");
			const r1 = agenticResult("r1", "t1", 300);
			const withHuge = [...base, c1, r1];
			const continued = { ...contextEvent(withHuge), system: hostSystem };
			expect(await hook(continued)).toBe(true);
			expect(idsOf(continued.messages)).toEqual([
				"sys",
				"dev",
				"u2",
				"a2",
				"u3",
				"c1",
				"r1",
			]);
			expect(continued.messages[0]).toBe(base[0]);
			expect(continued.messages[1]).toBe(base[1]);
			expect(continued.messages[5]).toBe(c1);
			expect(continued.messages[6]).toBe(r1);
			expect(continued.system).toBe(hostSystem);
			expect(hostSystem).toEqual([{ text: hostText, type: "text" }]);
			expect(logs).toHaveLength(2);
			expect(logs[1]).toContain("active turn replay is over the hard window");
			expect(logs[1]).toContain("612 of 500");
			expect(contextCalls).toBe(1);
			expect(resolveCalls).toBe(1);

			const retry = {
				...contextEvent(withHuge.slice()),
				system: hostSystem,
			};
			expect(await hook(retry)).toBe(true);
			expect(idsOf(retry.messages)).toEqual([
				"sys",
				"dev",
				"u2",
				"a2",
				"u3",
				"c1",
				"r1",
			]);
			expect(retry.system).toBe(hostSystem);
			expect(logs).toHaveLength(2);

			const withMore = [...withHuge, sized("assistant", 10, "a4")];
			const follow = { ...contextEvent(withMore), system: hostSystem };
			expect(await hook(follow)).toBe(true);
			expect(idsOf(follow.messages)).toEqual([
				"sys",
				"dev",
				"u2",
				"a2",
				"u3",
				"c1",
				"r1",
				"a4",
			]);
			expect(follow.system).toBe(hostSystem);
			expect(logs).toHaveLength(2);
			expect(contextCalls).toBe(1);
			expect(resolveCalls).toBe(1);
		}
	});

	test("active system/compaction entries defer and replay prior cuts with instructions", async () => {
		const activeWithType = (type: "user" | "system" | "compaction") => [
			hostUser("u1", big(80)),
			hostAssistant("a1", zeroTokens),
			hostUser("u2", big(80)),
			hostAssistant("a2", zeroTokens),
			{ ...hostUser("u3", big(80)), type },
		];
		for (const blockedType of ["system", "compaction"] as const) {
			const freshLogs: string[] = [];
			let freshContextCalls = 0;
			let freshResolveCalls = 0;
			const freshHook = createRollingHook({
				db: rollingDb("0.2", "0.16"),
				recordLog: (kind, text) => freshLogs.push(`${kind}: ${text}`),
				resolve: () => {
					freshResolveCalls += 1;
					return [TARGET];
				},
				sessionContext: async () => {
					freshContextCalls += 1;
					return activeWithType(blockedType) as never;
				},
			});
			const freshBase = prefixedBase();
			const freshEvent = contextEvent(freshBase);
			expect(await freshHook(freshEvent)).toBe(false);
			expect(freshEvent.messages).toBe(freshBase);
			expect(idsOf(freshEvent.messages)).toEqual([
				"sys",
				"dev",
				"u1",
				"a1",
				"u2",
				"a2",
				"u3",
			]);
			expect(freshLogs).toEqual([]);
			expect(freshContextCalls).toBe(1);
			expect(freshResolveCalls).toBe(0);

			const replayLogs: string[] = [];
			let replayContextCalls = 0;
			let replayResolveCalls = 0;
			let active: unknown[] = activeWithType("user");
			const replayHook = createRollingHook({
				db: rollingDb("0.2", "0.16"),
				recordLog: (kind, text) => replayLogs.push(`${kind}: ${text}`),
				resolve: () => {
					replayResolveCalls += 1;
					return [TARGET];
				},
				sessionContext: async () => {
					replayContextCalls += 1;
					return active as never;
				},
			});
			const replayBase = prefixedBase();
			const opening = contextEvent(replayBase);
			expect(await replayHook(opening)).toBe(true);
			expect(idsOf(opening.messages)).toEqual(["sys", "dev", "u2", "a2", "u3"]);
			expect(replayLogs).toHaveLength(1);
			expect(replayContextCalls).toBe(1);
			expect(replayResolveCalls).toBe(1);

			active = activeWithType(blockedType);
			const replay = contextEvent(replayBase.slice());
			expect(await replayHook(replay)).toBe(true);
			expect(idsOf(replay.messages)).toEqual(["sys", "dev", "u2", "a2", "u3"]);
			expect(replay.messages[0]).toBe(replayBase[0]);
			expect(replay.messages[1]).toBe(replayBase[1]);
			expect(replayLogs).toHaveLength(1);
			expect(replayContextCalls).toBe(2);
			expect(replayResolveCalls).toBe(1);
		}
	});

	test("a host compaction active entry alone never creates or promotes instructions", async () => {
		const activeLists: unknown[][] = [
			[hostCompaction("comp0")],
			[hostCompaction("comp0"), hostUser("u3", big(80))],
		];
		for (const active of activeLists) {
			const db = rollingDb("0.2", "0.1");
			const { hook, logs } = hookFor(db, [TARGET], async () => active as never);
			const messages = plainBase();
			const event = contextEvent(messages);

			expect(await hook(event)).toBe(true);
			expect(idsOf(event.messages)).toEqual(["u2", "a2", "u3"]);
			expect(
				event.messages.every(
					(entry) => entry.role === "user" || entry.role === "assistant",
				),
			).toBe(true);
			expect(JSON.stringify(event.messages)).not.toContain("prior summary");
			expect(JSON.stringify(event.messages)).not.toContain("comp0");
			expect(logs).toHaveLength(1);
		}
	});
});

function sha256Hex(value: string) {
	return createHash("sha256").update(value).digest("hex");
}

function idReplayKey(id: string) {
	return `id:${JSON.stringify(id)}`;
}

function toolReplayKey(anchor: string, callId: string) {
	return `tool:${sha256Hex(JSON.stringify(["tool", anchor, callId]))}`;
}

function systemReplayKey(previousKey: string, content: unknown) {
	const canonical = rollingServer.canonicalSystemJson(content);
	if (canonical === undefined) {
		throw new Error("test content must canonicalize");
	}
	return `sys:${sha256Hex(
		JSON.stringify(["system", previousKey, sha256Hex(canonical)]),
	)}`;
}

function hostAssistantCalls(
	id: string,
	callIds: readonly string[],
	textTokens: number,
) {
	return {
		content: [
			{ text: big(textTokens), type: "text" },
			...callIds.map((callId) => ({
				id: callId,
				input: {},
				name: "shell",
				type: "tool-call",
			})),
		],
		id,
		role: "assistant",
	};
}

function hostAssistantCall(id: string, callId: string, textTokens: number) {
	return hostAssistantCalls(id, [callId], textTokens);
}

function hostToolResult(callId: string, tokens: number, name = "shell") {
	return {
		content: [
			{
				id: callId,
				name,
				result: { type: "text", value: big(tokens) },
				type: "tool-result",
			},
		],
		role: "tool",
	};
}

function hostSystemNotice(text: string, extra: Record<string, unknown> = {}) {
	return { content: [{ text, type: "text" }], role: "system", ...extra };
}

function hostEffort(effort?: string, previous?: string) {
	return {
		content: [{ effort, previous, type: "effort" }],
		role: "system",
	};
}

function badSystemNotice(extra: unknown) {
	return {
		content: [{ extra, text: big(5), type: "text" }],
		role: "system",
	};
}

function cyclicObject(): Record<string, unknown> {
	const value: Record<string, unknown> = {};
	value.self = value;
	return value;
}

function orderedRecord(entries: readonly (readonly [string, unknown])[]) {
	return Object.fromEntries(entries) as Record<string, unknown>;
}

describe("live continuation replay with real-host id-less messages", () => {
	const zeroTokens = {
		cache: { read: 0, write: 0 },
		input: 0,
		output: 0,
		reasoning: 0,
	};

	function trackedHook(
		db: Database,
		active: unknown[],
		targets: SessionTarget[] = [TARGET],
	) {
		const logs: string[] = [];
		const calls = { context: 0, resolve: 0 };
		const hook = createRollingHook({
			db,
			recordLog: (kind, text) => logs.push(`${kind}: ${text}`),
			resolve: () => {
				calls.resolve += 1;
				return targets;
			},
			sessionContext: async () => {
				calls.context += 1;
				return active as never;
			},
		});
		return { calls, hook, logs };
	}

	function expectSameObjects(
		actual: readonly FixtureMessage[],
		expected: readonly FixtureMessage[],
	) {
		expect(actual).toHaveLength(expected.length);
		for (const [index, entry] of expected.entries()) {
			expect(actual[index]).toBe(entry);
		}
	}

	test("rolling and trim replay host id-less tool/system kept slices across tool, assistant, synthetic and new turns", async () => {
		for (const mode of ["rolling", "trim"] as const) {
			const db = mode === "rolling" ? rollingDb("0.2", "0.1") : trimDb("0.2");
			const active: unknown[] = [
				hostUser("u1", big(80)),
				hostAssistant("a1", zeroTokens),
				hostUser("u2", big(50)),
				hostAssistant("a2", zeroTokens),
				hostUser("u3", big(50)),
			];
			const { hook, logs, calls } = trackedHook(db, active);
			const u1 = sized("user", 80, "u1");
			const a1 = sized("assistant", 80, "a1");
			const u2 = sized("user", 50, "u2");
			const a2 = hostAssistantCall("a2", "call_2", 20);
			const notice = hostSystemNotice(big(5));
			const tool2 = hostToolResult("call_2", 20);
			const u3 = sized("user", 50, "u3");
			const kept: FixtureMessage[] = [u2, a2, notice, tool2, u3];
			const full: FixtureMessage[] = [u1, a1, ...kept];
			const opening = contextEvent(full.slice());
			expect(await hook(opening)).toBe(true);
			expectSameObjects(opening.messages, kept);
			expect(logs).toHaveLength(1);
			expect(calls).toEqual({ context: 1, resolve: 1 });

			const a3 = hostAssistantCall("a3", "call_3", 10);
			const r3 = hostToolResult("call_3", 20);
			full.push(a3, r3);
			const firstTool = contextEvent(full.slice());
			expect(await hook(firstTool)).toBe(true);
			expectSameObjects(firstTool.messages, [...kept, a3, r3]);
			expect(logs).toHaveLength(1);
			expect(calls).toEqual({ context: 1, resolve: 1 });

			const a4 = hostAssistantCall("a4", "call_4", 10);
			const r4 = hostToolResult("call_4", 20);
			full.push(a4, r4);
			const secondTool = contextEvent(full.slice());
			expect(await hook(secondTool)).toBe(true);
			expectSameObjects(secondTool.messages, [...kept, a3, r3, a4, r4]);
			expect(logs).toHaveLength(1);
			expect(calls).toEqual({ context: 1, resolve: 1 });

			active.push(hostSynthetic("n1", "continue"));
			const n1 = sized("user", 10, "n1");
			full.push(n1);
			const synthetic = contextEvent(full.slice());
			expect(await hook(synthetic)).toBe(true);
			expectSameObjects(synthetic.messages, [...kept, a3, r3, a4, r4, n1]);
			expect(logs).toHaveLength(1);
			expect(calls).toEqual({ context: 2, resolve: 1 });

			const a5 = hostAssistantCall("a5", "call_5", 10);
			const r5 = hostToolResult("call_5", 20);
			full.push(a5, r5);
			const afterSynthetic = contextEvent(full.slice());
			expect(await hook(afterSynthetic)).toBe(true);
			expectSameObjects(afterSynthetic.messages, [
				...kept,
				a3,
				r3,
				a4,
				r4,
				n1,
				a5,
				r5,
			]);
			expect(logs).toHaveLength(1);
			expect(calls).toEqual({ context: 2, resolve: 1 });

			active.push(hostUser("u4", big(250)));
			const u4 = sized("user", 250, "u4");
			full.push(u4);
			const newTurn = contextEvent(full.slice());
			expect(await hook(newTurn)).toBe(true);
			expectSameObjects(newTurn.messages, [u4]);
			expect(logs).toHaveLength(2);
			expect(logs[1]).toContain(
				mode === "rolling" ? "rolling dropped" : "trim dropped",
			);
			expect(calls).toEqual({ context: 3, resolve: 2 });

			const a6 = hostAssistantCall("a6", "call_6", 10);
			const r6 = hostToolResult("call_6", 10);
			full.push(a6, r6);
			const newContinuation = contextEvent(full.slice());
			expect(await hook(newContinuation)).toBe(true);
			expectSameObjects(newContinuation.messages, [u4, a6, r6]);
			expect(logs).toHaveLength(2);
			expect(calls).toEqual({ context: 3, resolve: 2 });
		}
	});

	test("parallel id-less tool results share the retained assistant anchor and mutations fail closed in rolling and trim", async () => {
		for (const mode of ["rolling", "trim"] as const) {
			const db = mode === "rolling" ? rollingDb("0.2", "0.1") : trimDb("0.2");
			const active: unknown[] = [
				hostUser("u1", big(80)),
				hostAssistant("a1", zeroTokens),
				hostUser("u2", big(50)),
				hostAssistant("a2", zeroTokens),
				hostUser("u3", big(50)),
			];
			const { hook, logs, calls } = trackedHook(db, active);
			const u1 = sized("user", 80, "u1");
			const a1 = hostAssistantCall("a1", "call_old", 80);
			const u2 = sized("user", 50, "u2");
			const a2 = hostAssistantCalls(
				"a2",
				["call_2a", "call_2b", "call_2c"],
				20,
			);
			const r2a = hostToolResult("call_2a", 10);
			const r2b = hostToolResult("call_2b", 10);
			const r2c = hostToolResult("call_2c", 10);
			const u3 = sized("user", 50, "u3");
			const openingHistory: FixtureMessage[] = [
				u1,
				a1,
				u2,
				a2,
				r2a,
				r2b,
				r2c,
				u3,
			];
			const kept: FixtureMessage[] = [u2, a2, r2a, r2b, r2c, u3];
			const opening = contextEvent(openingHistory.slice());
			expect(await hook(opening)).toBe(true);
			expectSameObjects(opening.messages, kept);
			expect(logs).toHaveLength(1);
			expect(calls).toEqual({ context: 1, resolve: 1 });

			const anchor = idReplayKey("a2");
			const expectedKeys = [
				idReplayKey("u2"),
				anchor,
				toolReplayKey(anchor, "call_2a"),
				toolReplayKey(anchor, "call_2b"),
				toolReplayKey(anchor, "call_2c"),
				idReplayKey("u3"),
			];
			const openingKeys = rollingServer.replayKeysFor(openingHistory);
			expect(openingKeys.slice(2)).toEqual(expectedKeys);
			expect(new Set(expectedKeys).size).toBe(expectedKeys.length);
			expect(rollingServer.keptKeysForReplay(kept)).toEqual(expectedKeys);

			const a3 = hostAssistantCall("a3", "call_3", 10);
			const r3 = hostToolResult("call_3", 20);
			const full: FixtureMessage[] = [...openingHistory, a3, r3];
			const continued = contextEvent(full.slice());
			expect(await hook(continued)).toBe(true);
			expectSameObjects(continued.messages, [...kept, a3, r3]);
			expect(logs).toHaveLength(1);
			expect(calls).toEqual({ context: 1, resolve: 1 });

			const wrongCall = hostToolResult("call_unknown", 10);
			const extraResult = hostToolResult("call_extra", 10);
			const olderAnchorResult = hostToolResult("call_old", 10);
			const mutations: FixtureMessage[][] = [
				[u1, a1, u2, a2, r2b, r2a, r2c, u3, a3, r3],
				[u1, a1, u2, a2, r2a, r2c, u3, a3, r3],
				[u1, a1, u2, a2, r2a, r2a, r2b, r2c, u3, a3, r3],
				[u1, a1, u2, a2, r2a, wrongCall, r2c, u3, a3, r3],
				[
					u1,
					a1,
					u2,
					a2,
					r2a,
					hostToolResult("call_3", 10),
					r2c,
					u3,
					sized("assistant", 5, "probe"),
				],
				[u1, a1, u2, a2, r2a, r2b, r2c, extraResult, u3, a3, r3],
				[u1, a1, u2, a2, r2a, r2b, r2c, olderAnchorResult, u3, a3, r3],
			];
			for (const mutation of mutations) {
				const snapshot = mutation.slice();
				const event = contextEvent(mutation);
				expect(await hook(event)).toBe(false);
				expect(event.messages).toBe(mutation);
				expect(event.messages).toEqual(snapshot);
				expect(logs).toHaveLength(1);
				expect(calls).toEqual({ context: 1, resolve: 1 });
			}
		}
	});

	test("system efforts and notices chain stably across metadata drift and reject structural changes in rolling and trim", async () => {
		for (const mode of ["rolling", "trim"] as const) {
			const db = mode === "rolling" ? rollingDb("0.2", "0.1") : trimDb("0.2");
			const active: unknown[] = [
				hostUser("u1", big(80)),
				hostAssistant("a1", zeroTokens),
				hostUser("u2", big(50)),
				hostAssistant("a2", zeroTokens),
				hostUser("u3", big(50)),
			];
			const { hook, logs, calls } = trackedHook(db, active);
			const u1 = sized("user", 80, "u1");
			const a1 = sized("assistant", 80, "a1");
			const u2 = sized("user", 50, "u2");
			const u3 = sized("user", 50, "u3");
			const effort1 = hostEffort("high", "low");
			const effort2 = hostEffort("high", undefined);
			const effort3 = hostEffort(undefined, undefined);
			const metaNotice = hostSystemNotice(big(7), {
				cache: { w: 4 },
				metadata: { x: 1 },
				native: { z: 3 },
				providerMetadata: { y: 2 },
			});
			const sameText = big(8);
			const noticeA = hostSystemNotice(sameText);
			const noticeB = hostSystemNotice(sameText);
			const kept: FixtureMessage[] = [
				u2,
				effort1,
				effort2,
				effort3,
				metaNotice,
				noticeA,
				noticeB,
				u3,
			];
			const openingHistory: FixtureMessage[] = [u1, a1, ...kept];
			const opening = contextEvent(openingHistory.slice());
			expect(await hook(opening)).toBe(true);
			expectSameObjects(opening.messages, kept);
			expect(logs).toHaveLength(1);
			expect(calls).toEqual({ context: 1, resolve: 1 });

			expect(rollingServer.canonicalSystemJson(effort2.content)).toBe(
				'[{"effort":"high","type":"effort"}]',
			);
			expect(rollingServer.canonicalSystemJson(effort3.content)).toBe(
				'[{"type":"effort"}]',
			);
			expect(
				rollingServer.canonicalSystemJson([{ effort: "high", type: "effort" }]),
			).toBe(rollingServer.canonicalSystemJson(effort2.content));
			expect(rollingServer.canonicalSystemJson([{ type: "effort" }])).toBe(
				rollingServer.canonicalSystemJson(effort3.content),
			);

			const expectedKeys = [idReplayKey("u2")];
			let previous = expectedKeys[0] ?? "";
			for (const message of [
				effort1,
				effort2,
				effort3,
				metaNotice,
				noticeA,
				noticeB,
			]) {
				previous = systemReplayKey(previous, message.content);
				expectedKeys.push(previous);
			}
			expectedKeys.push(idReplayKey("u3"));
			expect(expectedKeys[5]).toBe(
				systemReplayKey(expectedKeys[4] ?? "", noticeA.content),
			);
			expect(expectedKeys[6]).toBe(
				systemReplayKey(expectedKeys[5] ?? "", noticeB.content),
			);
			expect(expectedKeys[5]).not.toBe(expectedKeys[6]);
			expect(rollingServer.replayKeysFor(openingHistory).slice(2)).toEqual(
				expectedKeys,
			);
			expect(rollingServer.keptKeysForReplay(kept)).toEqual(expectedKeys);

			const cyclic = cyclicObject();
			const driftPart = (part: Record<string, unknown>) => ({
				...part,
				cache: cyclic,
				metadata: cyclic,
				native: cyclic,
				providerMetadata: cyclic,
			});
			const driftSystem = (content: unknown[]) => ({
				cache: cyclic,
				content: content.map((part) =>
					driftPart(part as Record<string, unknown>),
				),
				metadata: cyclic,
				native: cyclic,
				providerMetadata: cyclic,
				role: "system",
			});
			const driftEffort1 = driftSystem([
				orderedRecord([
					["previous", "low"],
					["effort", "high"],
					["type", "effort"],
				]),
			]);
			const driftEffort2 = driftSystem([
				orderedRecord([
					["previous", undefined],
					["type", "effort"],
					["effort", "high"],
				]),
			]);
			const driftEffort3 = driftSystem([
				orderedRecord([
					["previous", undefined],
					["effort", undefined],
					["type", "effort"],
				]),
			]);
			const driftMeta = driftSystem([{ text: big(7), type: "text" }]);
			const driftNoticeA = driftSystem([{ text: sameText, type: "text" }]);
			const driftNoticeB = driftSystem([{ text: sameText, type: "text" }]);
			const driftU2 = { ...u2, metadata: cyclic };
			const driftU3 = { ...u3, metadata: cyclic };
			const driftKept: FixtureMessage[] = [
				driftU2,
				driftEffort1,
				driftEffort2,
				driftEffort3,
				driftMeta,
				driftNoticeA,
				driftNoticeB,
				driftU3,
			];
			const driftHistory: FixtureMessage[] = [
				sized("user", 80, "u1"),
				sized("assistant", 80, "a1"),
				...driftKept,
			];
			const a3 = sized("assistant", 10, "a3");
			driftHistory.push(a3);
			expect(rollingServer.replayKeysFor(driftHistory).slice(2, 10)).toEqual(
				expectedKeys,
			);
			const drifted = contextEvent(driftHistory.slice());
			expect(await hook(drifted)).toBe(true);
			expectSameObjects(drifted.messages, [...driftKept, a3]);
			expect(logs).toHaveLength(1);
			expect(calls).toEqual({ context: 1, resolve: 1 });

			const extraNotice = hostSystemNotice(big(3));
			const mutations: FixtureMessage[][] = [
				[u1, a1, u2, effort1, effort2, effort3, metaNotice, noticeB, u3, a3],
				[u1, a1, u2, effort1, effort2, effort3, metaNotice, noticeA, u3, a3],
				[
					u1,
					a1,
					u2,
					effort1,
					effort2,
					effort3,
					metaNotice,
					noticeA,
					hostSystemNotice(big(9)),
					u3,
					a3,
				],
				[
					u1,
					a1,
					u2,
					effort1,
					effort2,
					effort3,
					metaNotice,
					noticeA,
					noticeB,
					extraNotice,
					u3,
					a3,
				],
				[
					u1,
					a1,
					u2,
					effort1,
					effort2,
					effort3,
					noticeA,
					metaNotice,
					noticeB,
					u3,
					a3,
				],
			];
			for (const mutation of mutations) {
				const snapshot = mutation.slice();
				const event = contextEvent(mutation);
				expect(await hook(event)).toBe(false);
				expect(event.messages).toBe(mutation);
				expect(event.messages).toEqual(snapshot);
				expect(logs).toHaveLength(1);
				expect(calls).toEqual({ context: 1, resolve: 1 });
			}
		}
	});

	test("circular and unsupported system content applies the cut but stores no partial replay state", async () => {
		const cyclic = cyclicObject();
		for (const badValue of [cyclic, 1n, Number.NaN]) {
			const db = rollingDb("0.2", "0.1");
			const active: unknown[] = [
				hostUser("u1", big(80)),
				hostAssistant("a1", zeroTokens),
				hostUser("u2", big(50)),
				hostAssistant("a2", zeroTokens),
				hostUser("u3", big(50)),
			];
			const { hook, logs, calls } = trackedHook(db, active);
			const u1 = sized("user", 80, "u1");
			const a1 = sized("assistant", 80, "a1");
			const u2 = sized("user", 50, "u2");
			const badNotice = badSystemNotice(badValue);
			const u3 = sized("user", 50, "u3");
			const history: FixtureMessage[] = [u1, a1, u2, badNotice, u3];
			const opening = contextEvent(history.slice());
			expect(await hook(opening)).toBe(true);
			expectSameObjects(opening.messages, [u2, badNotice, u3]);
			expect(logs).toHaveLength(1);
			expect(calls).toEqual({ context: 1, resolve: 1 });

			const continuationHistory = [...history, sized("assistant", 10, "a3")];
			const continuation = contextEvent(continuationHistory);
			expect(await hook(continuation)).toBe(false);
			expect(continuation.messages).toBe(continuationHistory);
			expect(logs).toHaveLength(1);
			expect(calls).toEqual({ context: 1, resolve: 1 });
		}
	});

	test("malformed id-less tool messages and duplicate derived tool keys fail closed", async () => {
		const u1 = sized("user", 80, "u1");
		const a1 = sized("assistant", 80, "a1");
		const u2 = sized("user", 50, "u2");
		const a2 = hostAssistantCall("a2", "call_2", 20);
		const goodTool = hostToolResult("call_2", 20);
		const u3 = sized("user", 50, "u3");
		const goodPart = goodTool.content[0];
		const malformedTools: FixtureMessage[] = [
			{
				content: [
					{
						name: "shell",
						result: { type: "text", value: big(20) },
						type: "tool-result",
					},
				],
				role: "tool",
			},
			{
				content: [{ ...goodPart, id: "" }],
				role: "tool",
			},
			{
				content: [goodPart, goodPart],
				role: "tool",
			},
			{
				content: [{ ...goodPart, id: "call_other" }],
				role: "tool",
			},
			{
				content: goodPart,
				role: "tool",
			},
		];
		const cases: FixtureMessage[][] = [
			...malformedTools.map((tool) => [u1, a1, u2, a2, tool, u3]),
			[u1, a1, u2, goodTool, u3],
			[u1, a1, u2, a2, goodTool, goodTool, u3],
		];
		for (const history of cases) {
			const active: unknown[] = [
				hostUser("u1", big(80)),
				hostAssistant("a1", zeroTokens),
				hostUser("u2", big(50)),
				hostAssistant("a2", zeroTokens),
				hostUser("u3", big(50)),
			];
			const { hook, logs, calls } = trackedHook(
				rollingDb("0.2", "0.1"),
				active,
			);
			const opening = contextEvent(history.slice());
			expect(await hook(opening)).toBe(true);
			expect(logs).toHaveLength(1);
			expect(calls).toEqual({ context: 1, resolve: 1 });

			const continuationHistory = [...history, sized("assistant", 10, "a3")];
			const continuation = contextEvent(continuationHistory);
			expect(await hook(continuation)).toBe(false);
			expect(continuation.messages).toBe(continuationHistory);
			expect(logs).toHaveLength(1);
			expect(calls).toEqual({ context: 1, resolve: 1 });
		}
	});

	test("changed head before the kept user id replays id-less kept messages and keys ignore dropped history", async () => {
		const db = rollingDb("0.2", "0.1");
		const active: unknown[] = [
			hostUser("u1", big(80)),
			hostAssistant("a1", zeroTokens),
			hostUser("u2", big(50)),
			hostAssistant("a2", zeroTokens),
			hostUser("u3", big(50)),
		];
		const { hook, logs, calls } = trackedHook(db, active);
		const u1 = sized("user", 80, "u1");
		const a1 = sized("assistant", 80, "a1");
		const u2 = sized("user", 50, "u2");
		const a2 = hostAssistantCall("a2", "call_2", 20);
		const notice = hostSystemNotice(big(5));
		const tool = hostToolResult("call_2", 20);
		const u3 = sized("user", 50, "u3");
		const history: FixtureMessage[] = [u1, a1, u2, a2, notice, tool, u3];
		const kept: FixtureMessage[] = [u2, a2, notice, tool, u3];
		const opening = contextEvent(history.slice());
		expect(await hook(opening)).toBe(true);
		expectSameObjects(opening.messages, kept);
		expect(logs).toHaveLength(1);
		expect(calls).toEqual({ context: 1, resolve: 1 });

		const a3 = hostAssistantCall("a3", "call_3", 10);
		const r3 = hostToolResult("call_3", 20);
		const summary = {
			content: [{ provider: "p", text: "prior summary", type: "compaction" }],
			id: "cp0",
			role: "assistant",
		};
		const changedHead = [summary, ...kept, a3, r3];
		const changedEvent = contextEvent(changedHead);
		expect(await hook(changedEvent)).toBe(true);
		expectSameObjects(changedEvent.messages, [...kept, a3, r3]);
		expect(logs).toHaveLength(1);
		expect(calls).toEqual({ context: 1, resolve: 1 });

		const keptWithTail = [...kept, a3, r3];
		const fullWithTail = [...history, a3, r3];
		const arbitraryHead = [
			badSystemNotice(cyclicObject()),
			sized("assistant", 5, "head"),
		];
		const headKeys = rollingServer.replayKeysFor([
			...arbitraryHead,
			...keptWithTail,
		]);
		const fullKeys = rollingServer.replayKeysFor(fullWithTail);
		const keptStart = history.indexOf(u2);
		expect(headKeys.slice(arbitraryHead.length)).toEqual(
			fullKeys.slice(keptStart),
		);
		expect(rollingServer.keptKeysForReplay(keptWithTail)).toEqual(
			fullKeys.slice(keptStart) as string[],
		);
	});

	test("instruction prefix plus id-less kept messages replays once with host system and tools untouched", async () => {
		for (const mode of ["rolling", "trim"] as const) {
			const db = mode === "rolling" ? rollingDb("0.2", "0.16") : trimDb("0.3");
			const active: unknown[] = [
				hostUser("u1", big(80)),
				hostAssistant("a1", zeroTokens),
				hostUser("u2", big(50)),
				hostAssistant("a2", zeroTokens),
				hostUser("u3", big(50)),
			];
			const { hook, logs, calls } = trackedHook(db, active);
			const sys = taggedMessage("system", 30, "sys", "WIRE_SYSTEM_");
			const dev = taggedMessage("developer", 30, "dev", "WIRE_DEV_");
			const u1 = sized("user", 80, "u1");
			const a1 = sized("assistant", 80, "a1");
			const u2 = sized("user", 50, "u2");
			const a2 = hostAssistantCall("a2", "call_2", 20);
			const notice = hostSystemNotice(big(5));
			const tool = hostToolResult("call_2", 20);
			const u3 = sized("user", 50, "u3");
			const kept: FixtureMessage[] = [u2, a2, notice, tool, u3];
			const full: FixtureMessage[] = [sys, dev, u1, a1, ...kept];
			const system = [{ text: "HOST_SYSTEM", type: "text" }];
			const tools = {
				look: { description: "inspect", input: { type: "object" } },
			};
			const opening = {
				...contextEvent(full.slice()),
				system,
				tools,
			};
			expect(await hook(opening)).toBe(true);
			expectSameObjects(opening.messages, [sys, dev, ...kept]);
			expect(opening.system).toBe(system);
			expect(opening.tools).toBe(tools);
			expect(system).toEqual([{ text: "HOST_SYSTEM", type: "text" }]);
			expect(logs).toHaveLength(1);
			expect(calls).toEqual({ context: 1, resolve: 1 });

			const suffix: FixtureMessage[] = [];
			const a3 = hostAssistantCall("a3", "call_3", 10);
			const r3 = hostToolResult("call_3", 20);
			suffix.push(a3, r3);
			full.push(a3, r3);
			const toolEvent = {
				...contextEvent(full.slice()),
				system,
				tools,
			};
			expect(await hook(toolEvent)).toBe(true);
			expectSameObjects(toolEvent.messages, [sys, dev, ...kept, ...suffix]);
			expect(toolEvent.system).toBe(system);
			expect(toolEvent.tools).toBe(tools);
			expect(logs).toHaveLength(1);
			expect(calls).toEqual({ context: 1, resolve: 1 });

			active.push(hostSynthetic("n1", "continue"));
			const n1 = sized("user", 10, "n1");
			suffix.push(n1);
			full.push(n1);
			const synthetic = {
				...contextEvent(full.slice()),
				system,
				tools,
			};
			expect(await hook(synthetic)).toBe(true);
			expectSameObjects(synthetic.messages, [sys, dev, ...kept, ...suffix]);
			expect(synthetic.system).toBe(system);
			expect(synthetic.tools).toBe(tools);
			expect(logs).toHaveLength(1);
			expect(calls).toEqual({ context: 2, resolve: 1 });

			const a4 = hostAssistantCall("a4", "call_4", 10);
			const r4 = hostToolResult("call_4", 20);
			suffix.push(a4, r4);
			full.push(a4, r4);
			const after = {
				...contextEvent(full.slice()),
				system,
				tools,
			};
			expect(await hook(after)).toBe(true);
			expectSameObjects(after.messages, [sys, dev, ...kept, ...suffix]);
			expect(after.system).toBe(system);
			expect(after.tools).toBe(tools);
			expect(logs).toHaveLength(1);
			expect(calls).toEqual({ context: 2, resolve: 1 });
		}
	});

	test("replay over the hard window with id-less messages sends whole once and resets on a new turn in rolling and trim", async () => {
		for (const mode of ["rolling", "trim"] as const) {
			const db = mode === "rolling" ? rollingDb("0.2", "0.1") : trimDb("0.2");
			const narrow: SessionTarget = { ...TARGET, context: 400 };
			const active: unknown[] = [
				hostUser("u1", big(300)),
				hostAssistant("a1", zeroTokens),
				hostUser("u2", big(10)),
				hostAssistant("a2", zeroTokens),
				hostUser("u3", big(10)),
			];
			const { hook, logs, calls } = trackedHook(db, active, [narrow]);
			const u1 = sized("user", 300, "u1");
			const a1 = sized("assistant", 300, "a1");
			const u2 = sized("user", 10, "u2");
			const a2 = hostAssistantCall("a2", "call_2", 5);
			const notice = hostSystemNotice(big(5));
			const tool = hostToolResult("call_2", 10);
			const u3 = sized("user", 10, "u3");
			const kept: FixtureMessage[] = [u2, a2, notice, tool, u3];
			const full: FixtureMessage[] = [u1, a1, ...kept];
			const opening = contextEvent(full.slice());
			expect(await hook(opening)).toBe(true);
			expectSameObjects(opening.messages, kept);
			expect(logs).toHaveLength(1);
			expect(logs[0]).toContain("emergency (hard window)");
			expect(calls).toEqual({ context: 1, resolve: 1 });

			const a3 = hostAssistantCall("a3", "call_3", 10);
			const r3 = hostToolResult("call_3", 500);
			full.push(a3, r3);
			const continued = contextEvent(full.slice());
			expect(await hook(continued)).toBe(true);
			expectSameObjects(continued.messages, [...kept, a3, r3]);
			expect(continued.messages.at(-2)).toBe(a3);
			expect(continued.messages.at(-1)).toBe(r3);
			expect(logs).toHaveLength(2);
			expect(logs[1]).toContain("active turn replay is over the hard window");
			expect(logs[1]).toContain("cannot fit without splitting the active turn");
			expect(calls).toEqual({ context: 1, resolve: 1 });

			const retry = contextEvent(full.slice());
			expect(await hook(retry)).toBe(true);
			expectSameObjects(retry.messages, [...kept, a3, r3]);
			expect(logs).toHaveLength(2);

			const a4 = sized("assistant", 10, "a4");
			full.push(a4);
			const more = contextEvent(full.slice());
			expect(await hook(more)).toBe(true);
			expectSameObjects(more.messages, [...kept, a3, r3, a4]);
			expect(logs).toHaveLength(2);

			active.push(hostUser("u4", big(150)));
			const u4 = sized("user", 150, "u4");
			full.push(u4);
			const newTurn = contextEvent(full.slice());
			expect(await hook(newTurn)).toBe(true);
			expectSameObjects(newTurn.messages, [u4]);
			expect(logs).toHaveLength(3);
			expect(logs[2]).toContain("emergency (hard window)");
			expect(calls).toEqual({ context: 2, resolve: 2 });

			const a5 = hostAssistantCall("a5", "call_5", 10);
			const r5 = hostToolResult("call_5", 500);
			full.push(a5, r5);
			const newContinuation = contextEvent(full.slice());
			expect(await hook(newContinuation)).toBe(true);
			expectSameObjects(newContinuation.messages, [u4, a5, r5]);
			expect(newContinuation.messages.at(-2)).toBe(a5);
			expect(newContinuation.messages.at(-1)).toBe(r5);
			expect(logs).toHaveLength(4);
			expect(logs[3]).toContain("active turn replay is over the hard window");
			expect(calls).toEqual({ context: 2, resolve: 2 });
		}
	});

	test("uncut id-less continuations with no prior cut stay unchanged over the hard window", async () => {
		for (const mode of ["rolling", "trim"] as const) {
			const db = mode === "rolling" ? rollingDb("0.2", "0.1") : trimDb("0.2");
			const narrow: SessionTarget = { ...TARGET, context: 200 };
			const { hook, logs, calls } = trackedHook(db, [], [narrow]);
			const u1 = sized("user", 300, "u1");
			const a1 = sized("assistant", 300, "a1");
			const a2 = hostAssistantCall("a2", "call_2", 10);
			const tool = hostToolResult("call_2", 300);
			const notice = hostSystemNotice(big(300));
			const histories: FixtureMessage[][] = [
				[u1, a1, a2, tool, notice],
				[
					u1,
					a1,
					a2,
					{
						content: [
							{
								id: "call_2",
								name: "shell",
								result: { type: "text", value: big(300) },
								type: "tool-result",
							},
						],
						role: "user",
					},
				],
				[u1, a1, a2, tool],
			];
			for (const history of histories) {
				const messages = history.slice();
				const snapshot = history.slice();
				const event = contextEvent(messages);
				expect(await hook(event)).toBe(false);
				expect(event.messages).toBe(messages);
				expect(event.messages).toEqual(snapshot);
				expect(logs).toEqual([]);
				expect(calls).toEqual({ context: 0, resolve: 0 });
			}
		}
	});

	test("canonicalSystemJson canonicalizes supported JSON and omits own undefined object properties", () => {
		const canonical = rollingServer.canonicalSystemJson;
		expect(canonical(null)).toBe("null");
		expect(canonical(true)).toBe("true");
		expect(canonical(false)).toBe("false");
		expect(canonical(12)).toBe("12");
		expect(canonical(-0)).toBe("0");
		expect(canonical("a\nb")).toBe('"a\\nb"');
		expect(
			canonical(
				orderedRecord([
					["b", 1],
					["a", 2],
				]),
			),
		).toBe('{"a":2,"b":1}');
		expect(canonical({ a: 2, b: 1 })).toBe('{"a":2,"b":1}');
		expect(canonical([3, 1, 2])).toBe("[3,1,2]");
		expect(canonical({ a: 1, b: undefined })).toBe('{"a":1}');
		expect(canonical({ a: undefined })).toBe("{}");
		expect(
			canonical([{ effort: "high", previous: undefined, type: "effort" }]),
		).toBe('[{"effort":"high","type":"effort"}]');
		expect(
			canonical([{ effort: undefined, previous: undefined, type: "effort" }]),
		).toBe('[{"type":"effort"}]');
		const shared = { x: 1 };
		expect(
			canonical(
				orderedRecord([
					["b", shared],
					["a", shared],
				]),
			),
		).toBe('{"a":{"x":1},"b":{"x":1}}');
		const cyclic = cyclicObject();
		const nullProto = Object.create(null) as Record<string, unknown>;
		nullProto.b = 2;
		nullProto.a = 1;
		expect(canonical(nullProto)).toBe('{"a":1,"b":2}');
		const withHidden: Record<PropertyKey, unknown> = {
			cache: cyclic,
			metadata: cyclic,
			native: cyclic,
			providerMetadata: cyclic,
			visible: 1,
		};
		Object.defineProperty(withHidden, "hidden", {
			enumerable: false,
			value: 2,
		});
		withHidden[Symbol("s")] = 3;
		expect(canonical(withHidden)).toBe('{"visible":1}');
		const nestedIgnored = {
			keep: 1,
			metadata: cyclic,
			nested: {
				cache: Symbol("x"),
				native: () => 1,
				providerMetadata: 1n,
				value: 2,
			},
		};
		expect(canonical(nestedIgnored)).toBe('{"keep":1,"nested":{"value":2}}');
		let getterCalled = false;
		const ignoredGetter = { keep: 1 };
		Object.defineProperty(ignoredGetter, "metadata", {
			enumerable: true,
			get: () => {
				getterCalled = true;
				return 1;
			},
		});
		expect(canonical(ignoredGetter)).toBe('{"keep":1}');
		expect(getterCalled).toBe(false);
	});

	test("canonicalSystemJson rejects cycles, non-JSON values, accessors and bounds without throwing", () => {
		const canonical = rollingServer.canonicalSystemJson;
		expect(canonical(cyclicObject())).toBeUndefined();
		const mutualA: Record<string, unknown> = {};
		const mutualB: Record<string, unknown> = {};
		mutualA.b = mutualB;
		mutualB.a = mutualA;
		expect(canonical(mutualA)).toBeUndefined();
		expect(canonical(undefined)).toBeUndefined();
		expect(canonical(1n)).toBeUndefined();
		expect(canonical(() => 1)).toBeUndefined();
		expect(canonical(Symbol("x"))).toBeUndefined();
		expect(canonical(Number.NaN)).toBeUndefined();
		expect(canonical(Number.POSITIVE_INFINITY)).toBeUndefined();
		expect(canonical(Number.NEGATIVE_INFINITY)).toBeUndefined();
		expect(canonical({ value: 1n })).toBeUndefined();
		expect(canonical({ value: () => 1 })).toBeUndefined();
		expect(canonical({ value: Symbol("x") })).toBeUndefined();
		expect(canonical({ value: Number.NaN })).toBeUndefined();
		expect(canonical(new Date())).toBeUndefined();
		expect(canonical(new Map())).toBeUndefined();
		expect(canonical(new Set())).toBeUndefined();
		expect(canonical(/x/)).toBeUndefined();
		expect(canonical(new Uint8Array([1]))).toBeUndefined();
		class Box {
			value = 1;
		}
		expect(canonical(new Box())).toBeUndefined();
		expect(
			canonical({
				get value() {
					return 1;
				},
			}),
		).toBeUndefined();
		const throwingGetter: Record<string, unknown> = {};
		Object.defineProperty(throwingGetter, "value", {
			enumerable: true,
			get() {
				throw new Error("boom");
			},
		});
		expect(canonical(throwingGetter)).toBeUndefined();
		const revoked = Proxy.revocable({}, {});
		revoked.revoke();
		expect(canonical(revoked.proxy)).toBeUndefined();
		const throwingProxy = new Proxy(
			{},
			{
				ownKeys() {
					throw new Error("proxy");
				},
			},
		);
		expect(canonical(throwingProxy)).toBeUndefined();

		const sparse: unknown[] = [1, 2, 3];
		delete sparse[1];
		expect(canonical(sparse)).toBeUndefined();
		expect(canonical([1, undefined, 3])).toBeUndefined();

		let deep: unknown = "leaf";
		for (let index = 0; index < 65; index += 1) deep = [deep];
		expect(canonical(deep)).toBeUndefined();
		let allowedDepth: unknown = "leaf";
		for (let index = 0; index < 64; index += 1) {
			allowedDepth = [allowedDepth];
		}
		expect(canonical(allowedDepth)).toBeDefined();

		expect(canonical(new Array<number>(10001).fill(0))).toBeUndefined();
		expect(canonical(new Array<number>(9999).fill(0))).toBeDefined();

		expect(canonical("x".repeat(1_000_001))).toBeUndefined();
		expect(canonical("x".repeat(999_999))).toBeUndefined();
		expect(canonical("x".repeat(999_998))?.length).toBe(1_000_000);
	});

	test("replayKeysFor and keptKeysForReplay derive stable namespaced keys and fail closed on unsupported shapes", () => {
		const replayKeysFor = rollingServer.replayKeysFor;
		const keptKeysForReplay = rollingServer.keptKeysForReplay;
		const assistant = hostAssistantCalls("a2", ["call_a", "call_b"], 5);
		const toolA = hostToolResult("call_a", 3);
		const toolB = hostToolResult("call_b", 3);
		const notice = hostSystemNotice("notice");
		const messages: FixtureMessage[] = [
			sized("user", 5, "u1"),
			assistant,
			notice,
			toolA,
			toolB,
			notice,
			sized("user", 5, "u2"),
		];
		const keys = replayKeysFor(messages);
		expect(keys).toEqual([
			idReplayKey("u1"),
			idReplayKey("a2"),
			systemReplayKey(idReplayKey("a2"), notice.content),
			toolReplayKey(idReplayKey("a2"), "call_a"),
			toolReplayKey(idReplayKey("a2"), "call_b"),
			systemReplayKey(
				toolReplayKey(idReplayKey("a2"), "call_b"),
				notice.content,
			),
			idReplayKey("u2"),
		]);
		expect(new Set(keys).size).toBe(keys.length);
		expect(keptKeysForReplay(messages)).toEqual(keys as string[]);
		expect(keptKeysForReplay([])).toEqual([]);

		const noticeDrift = {
			content: [
				{
					cache: cyclicObject(),
					metadata: cyclicObject(),
					native: cyclicObject(),
					providerMetadata: cyclicObject(),
					text: "notice",
					type: "text",
				},
			],
			metadata: cyclicObject(),
			role: "system",
		};
		expect(replayKeysFor([sized("user", 5, "u1"), noticeDrift])[1]).toBe(
			systemReplayKey(idReplayKey("u1"), notice.content),
		);

		const arrayA = {
			content: [
				{ text: "a", type: "text" },
				{ text: "b", type: "text" },
			],
			role: "system",
		};
		const arrayB = {
			content: [
				{ text: "b", type: "text" },
				{ text: "a", type: "text" },
			],
			role: "system",
		};
		expect(replayKeysFor([sized("user", 5, "u1"), arrayA])[1]).not.toBe(
			replayKeysFor([sized("user", 5, "u1"), arrayB])[1],
		);

		expect(
			keptKeysForReplay([
				sized("user", 5, "u1"),
				{ content: [undefined], role: "system" },
			]),
		).toBeUndefined();
		expect(
			keptKeysForReplay([sized("user", 5, "u1"), { role: "system" }]),
		).toBeUndefined();

		const sequence: FixtureMessage[] = [
			sized("user", 5, "u1"),
			hostSystemNotice("ok"),
			badSystemNotice(cyclicObject()),
			hostSystemNotice("after"),
			hostAssistantCall("a3", "call_3", 5),
			hostSystemNotice("recovered"),
		];
		const sequenceKeys = replayKeysFor(sequence);
		expect(sequenceKeys).toHaveLength(sequence.length);
		expect(sequenceKeys[0]).toBe(idReplayKey("u1"));
		expect(sequenceKeys[1]).toBe(
			systemReplayKey(idReplayKey("u1"), sequence[1]?.content),
		);
		expect(sequenceKeys[2]).toBeUndefined();
		expect(sequenceKeys[3]).toBeUndefined();
		expect(sequenceKeys[4]).toBe(idReplayKey("a3"));
		expect(sequenceKeys[5]).toBe(
			systemReplayKey(idReplayKey("a3"), sequence[5]?.content),
		);
		expect(keptKeysForReplay(sequence)).toBeUndefined();

		expect(
			keptKeysForReplay([
				{ content: [{ text: "hi", type: "text" }], role: "user" },
			]),
		).toBeUndefined();
		expect(
			keptKeysForReplay([
				{ content: [{ text: "hi", type: "text" }], role: "assistant" },
			]),
		).toBeUndefined();
		expect(
			keptKeysForReplay([
				{ content: [{ text: "hi", type: "text" }], role: "developer" },
			]),
		).toBeUndefined();
		expect(
			keptKeysForReplay([{ content: [], role: "unknown" }]),
		).toBeUndefined();
		expect(
			replayKeysFor([
				sized("user", 5, "u1"),
				{ content: [{ text: "ok", type: "text" }], role: "system" },
				{
					content: [{ text: "idless", type: "text" }],
					role: "user",
				},
				hostSystemNotice("after-idless"),
			]).slice(2),
		).toEqual([undefined, undefined]);

		const a2 = hostAssistantCall("a2", "call_2", 5);
		const toolBase = hostToolResult("call_2", 3);
		const toolContent = toolBase.content[0];
		const malformedTools = [
			{ content: [{ ...toolContent, id: "" }], role: "tool" },
			{
				content: [{ ...toolContent, id: undefined }],
				role: "tool",
			},
			{ content: [toolContent, toolContent], role: "tool" },
			{
				content: [{ ...toolContent, id: "call_other" }],
				role: "tool",
			},
			{ content: toolContent, role: "tool" },
		];
		for (const tool of malformedTools) {
			expect(
				keptKeysForReplay([sized("user", 5, "u1"), a2, tool]),
			).toBeUndefined();
		}
		expect(
			keptKeysForReplay([sized("user", 5, "u1"), toolBase]),
		).toBeUndefined();

		const duplicateKeys = replayKeysFor([
			sized("user", 5, "u1"),
			a2,
			toolBase,
			toolBase,
		]);
		expect(duplicateKeys[2]).toBe(duplicateKeys[3]);

		expect(keptIDsForReplay([sized("user", 5, "u1"), a2])).toEqual([
			"u1",
			"a2",
		]);
		expect(
			keptIDsForReplay([sized("user", 5, "u1"), toolBase]),
		).toBeUndefined();
	});
});
