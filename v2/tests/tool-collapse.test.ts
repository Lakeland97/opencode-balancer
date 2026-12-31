import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
	existsSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { estimateMessageTokens } from "../core/rolling";
import {
	collapseToolResult,
	findToolCallRequest,
	toolResultOutputLength,
	toolResultStubText,
} from "../core/tool-collapse";
import {
	createToolArtifactStore,
	type SavedToolResult,
} from "../server/tool-artifacts";

const roots: string[] = [];

function tempRoot() {
	const root = mkdtempSync(join(tmpdir(), "balancer-tool-collapse-"));
	roots.push(root);
	return root;
}

afterEach(() => {
	for (const root of roots.splice(0)) {
		rmSync(root, { force: true, recursive: true });
	}
});

function sha256(value: string) {
	return createHash("sha256").update(value).digest("hex");
}

function big(tokens: number) {
	return "x".repeat(tokens * 4);
}

function toolMessage(
	result: unknown,
	options: { callID?: string; messageID?: string; name?: string } = {},
) {
	return {
		content: [
			{
				id: options.callID ?? "t1",
				name: options.name ?? "read",
				result,
				type: "tool-result",
			},
		],
		id: options.messageID ?? "r1",
		role: "tool",
	};
}

function contentResult(tokens = 20) {
	return {
		type: "content",
		value: [{ text: big(tokens), type: "text" }],
	};
}

describe("tool-result collapse helper", () => {
	test("the stub names the result and request paths, call, tokens and bytes", () => {
		expect(
			toolResultStubText({
				bytes: 4567,
				callID: "call-1",
				path: "/tmp/opencode-balancer/tool-results/s/r.json",
				requestPath: "/tmp/opencode-balancer/tool-results/s/q.request.json",
				tokens: 1234,
			}),
		).toBe(
			"[balancer] active-turn trim saved this tool result to /tmp/opencode-balancer/tool-results/s/r.json and its tool call request to /tmp/opencode-balancer/tool-results/s/q.request.json (call call-1, 1234 tokens, 4567 bytes). Read both files before relying on this result.",
		);
	});

	test("measures output size and finds the matching call request", () => {
		expect(toolResultOutputLength(toolMessage(contentResult(3)))).toBe(
			big(3).length,
		);
		expect(
			toolResultOutputLength(
				toolMessage({ type: "text", value: "short output" }),
			),
		).toBe("short output".length);
		expect(
			toolResultOutputLength(toolMessage({ type: "json", value: { a: 1 } })),
		).toBe(JSON.stringify({ a: 1 }).length);
		expect(
			toolResultOutputLength(toolMessage({ type: "file", value: "x" })),
		).toBeUndefined();

		const request = {
			content: [
				{
					id: "call_7",
					input: { args: ["--coverage"], command: "bun test" },
					name: "shell",
					type: "tool-call",
				},
			],
			id: "a1",
			role: "assistant",
		};
		const result = toolMessage(
			{ type: "text", value: "ok" },
			{ callID: "call_7" },
		);
		const messages = [request, result];
		expect(findToolCallRequest(messages, 1, "call_7")).toEqual({
			message: request,
			part: request.content[0],
		});
		expect(findToolCallRequest(messages, 1, "call_missing")).toBeUndefined();
		expect(findToolCallRequest(messages, 0, "call_7")).toBeUndefined();
	});

	test("a content result keeps its envelope and becomes one text stub", () => {
		const original = toolMessage({
			type: "content",
			value: [
				{ text: big(10), type: "text" },
				{ mime: "image/png", type: "file", uri: "file:///shot.png" },
			],
		});
		const snapshot = structuredClone(original);
		const collapsed = collapseToolResult(original, "STUB");

		expect(collapsed).toBeDefined();
		expect(original).toEqual(snapshot);
		expect(collapsed).not.toBe(original);
		expect(collapsed?.role).toBe("tool");
		expect(collapsed?.id).toBe("r1");
		const content = collapsed?.content as {
			id: string;
			name: string;
			result: { type: string; value: unknown };
			type: string;
		}[];
		expect(content).toHaveLength(1);
		expect(content[0]).toMatchObject({
			id: "t1",
			name: "read",
			type: "tool-result",
		});
		expect(content[0]?.result).toEqual({
			type: "content",
			value: [{ text: "STUB", type: "text" }],
		});
	});

	test("text and json results keep their result kind", () => {
		const textMessage = toolMessage({ type: "text", value: big(5) });
		const textSnapshot = structuredClone(textMessage);
		const collapsedText = collapseToolResult(textMessage, "STUB");
		expect(textMessage).toEqual(textSnapshot);
		expect(
			(collapsedText?.content as { result: unknown }[])[0]?.result,
		).toEqual({ type: "text", value: "STUB" });

		const jsonMessage = toolMessage({ type: "json", value: { a: 1 } });
		const jsonSnapshot = structuredClone(jsonMessage);
		const collapsedJson = collapseToolResult(jsonMessage, "STUB");
		expect(jsonMessage).toEqual(jsonSnapshot);
		expect(
			(collapsedJson?.content as { result: unknown }[])[0]?.result,
		).toEqual({ type: "json", value: "STUB" });
	});

	test("an unsupported result kind is refused", () => {
		for (const result of [
			{ type: "file", value: "/tmp/a" },
			{ type: "image", value: "abc" },
			{ value: "no type" },
		]) {
			const message = toolMessage(result);
			expect(collapseToolResult(message, "STUB")).toBeUndefined();
		}
	});

	test("a multi-part tool message is refused", () => {
		const multi = {
			content: [
				{
					id: "t1",
					name: "read",
					result: { type: "text", value: "a" },
					type: "tool-result",
				},
				{
					id: "t2",
					name: "read",
					result: { type: "text", value: "b" },
					type: "tool-result",
				},
			],
			id: "r1",
			role: "tool",
		};
		expect(collapseToolResult(multi, "STUB")).toBeUndefined();

		const missingId = {
			content: [
				{
					id: "",
					name: "read",
					result: { type: "text", value: "a" },
					type: "tool-result",
				},
			],
			id: "r1",
			role: "tool",
		};
		expect(collapseToolResult(missingId, "STUB")).toBeUndefined();
	});
});

describe("the tool-result artifact store", () => {
	test("the artifact contains the exact original message and metadata", async () => {
		const root = tempRoot();
		const savedAt = 1_767_225_600_000;
		const store = createToolArtifactStore({
			now: () => savedAt,
			root,
		});
		const message = toolMessage(contentResult(30), {
			callID: "call-9",
			messageID: "r9",
			name: "grep",
		});
		const result = await store.save({
			key: "id:r9",
			message,
			sessionID: "ses_example",
		});
		if ("error" in result) throw new Error(result.error);

		const sessionDir = join(root, sha256("ses_example").slice(0, 32));
		const fileName = `${sha256(`id:r9\u0000${sha256(JSON.stringify(message))}`).slice(0, 32)}.json`;
		expect(result.path).toBe(join(sessionDir, fileName));
		expect(result.bytes).toBe(Buffer.byteLength(JSON.stringify(message)));
		expect(result.tokens).toBe(estimateMessageTokens(message));
		expect(statSync(sessionDir).mode & 0o777).toBe(0o700);
		expect(statSync(result.path).mode & 0o777).toBe(0o600);

		const envelope = JSON.parse(readFileSync(result.path, "utf8"));
		expect(envelope).toEqual({
			bytes: result.bytes,
			callID: "call-9",
			estimatedTokens: result.tokens,
			key: "id:r9",
			message,
			messageID: "r9",
			savedAt,
			sessionID: "ses_example",
			tool: "grep",
			version: 1,
		});
	});

	test("a request artifact is a separate file from its response", async () => {
		const root = tempRoot();
		const store = createToolArtifactStore({ root });
		const request = {
			content: [
				{
					id: "call-9",
					input: { command: "bun test", flags: ["--coverage"] },
					name: "shell",
					type: "tool-call",
				},
			],
			id: "a9",
			role: "assistant",
		};
		const result = toolMessage(contentResult(30), {
			callID: "call-9",
			messageID: "r9",
			name: "shell",
		});
		const savedRequest = await store.save({
			callID: "call-9",
			key: "id:r9",
			kind: "request",
			message: request,
			sessionID: "ses_pair",
		});
		const savedResult = await store.save({
			key: "id:r9",
			message: result,
			sessionID: "ses_pair",
		});
		if ("error" in savedRequest || "error" in savedResult) {
			throw new Error("save failed");
		}
		expect(savedRequest.path).not.toBe(savedResult.path);
		expect(savedRequest.path.endsWith(".request.json")).toBe(true);
		expect(readdirSync(dirname(savedResult.path))).toHaveLength(2);
		const envelope = JSON.parse(readFileSync(savedRequest.path, "utf8"));
		expect(envelope.kind).toBe("request");
		expect(envelope.callID).toBe("call-9");
		expect(envelope.message).toEqual(request);
	});

	test("identical payloads resolve to one file", async () => {
		const root = tempRoot();
		const store = createToolArtifactStore({ root });
		const message = toolMessage(contentResult(20));
		const first = await store.save({
			key: "id:r1",
			message,
			sessionID: "ses_same",
		});
		const before = statSync((first as SavedToolResult).path);
		const second = await store.save({
			key: "id:r1",
			message,
			sessionID: "ses_same",
		});
		if ("error" in first || "error" in second) {
			throw new Error("save failed");
		}

		expect(second.path).toBe(first.path);
		expect(second.bytes).toBe(first.bytes);
		expect(second.tokens).toBe(first.tokens);
		expect(second.bytes).toBe(Buffer.byteLength(JSON.stringify(message)));
		expect(second.bytes).not.toBe(statSync(first.path).size);
		const after = statSync(first.path);
		expect(after.mtimeMs).toBe(before.mtimeMs);
		expect(readdirSync(dirname(first.path))).toEqual([
			first.path.split("/").at(-1) as string,
		]);
	});

	test("different call ids produce different files", async () => {
		const root = tempRoot();
		const store = createToolArtifactStore({ root });
		const first = await store.save({
			key: "id:r1",
			message: toolMessage(contentResult(20), {
				callID: "t1",
				messageID: "r1",
			}),
			sessionID: "ses_diff",
		});
		const second = await store.save({
			key: "id:r2",
			message: toolMessage(contentResult(20), {
				callID: "t2",
				messageID: "r2",
			}),
			sessionID: "ses_diff",
		});
		if ("error" in first || "error" in second) {
			throw new Error("save failed");
		}
		expect(first.path).not.toBe(second.path);
		expect(readdirSync(dirname(first.path))).toHaveLength(2);
	});

	test("the artifact write fails safely when the root cannot be a directory", async () => {
		const parent = tempRoot();
		const root = join(parent, "not-a-dir");
		writeFileSync(root, "occupied");
		const store = createToolArtifactStore({ root });
		const message = toolMessage(contentResult(10));
		const result = await store.save({
			key: "id:r1",
			message,
			sessionID: "ses_fail",
		});
		expect("error" in result).toBe(true);
		if ("error" in result) {
			expect(typeof result.error).toBe("string");
			expect(result.error.length).toBeGreaterThan(0);
			expect("path" in result).toBe(false);
			expect("tokens" in result).toBe(false);
		}
		expect(existsSync(join(root, "ses_fail"))).toBe(false);
		expect(readFileSync(root, "utf8")).toBe("occupied");
	});

	test("an unreadable existing artifact is an error", async () => {
		const root = tempRoot();
		const store = createToolArtifactStore({ root });
		const message = toolMessage(contentResult(10));
		const first = await store.save({
			key: "id:r1",
			message,
			sessionID: "ses_corrupt",
		});
		if ("error" in first) throw new Error(first.error);
		writeFileSync(first.path, "{not json");

		const result = await store.save({
			key: "id:r1",
			message,
			sessionID: "ses_corrupt",
		});
		expect("error" in result).toBe(true);
		if ("error" in result) {
			expect(result.error).toBe("existing artifact is unreadable or invalid");
			expect("path" in result).toBe(false);
			expect("tokens" in result).toBe(false);
			expect("bytes" in result).toBe(false);
		}
		expect(readFileSync(first.path, "utf8")).toBe("{not json");
	});

	test("the retention sweep removes old files and keeps current ones", async () => {
		const root = tempRoot();
		const base = 1_700_000_000_000;
		let current = base;
		const store = createToolArtifactStore({
			now: () => current,
			retentionMs: 60_000,
			root,
			sweepIntervalMs: 10_000,
		});
		const oldMessage = toolMessage(contentResult(10), {
			callID: "t1",
			messageID: "r1",
		});
		const oldSave = await store.save({
			key: "id:r1",
			message: oldMessage,
			sessionID: "ses_old",
		});
		if ("error" in oldSave) throw new Error(oldSave.error);
		const oldTime = new Date(base - 120_000);
		utimesSync(oldSave.path, oldTime, oldTime);

		current = base + 20_000;
		const newMessage = toolMessage(contentResult(10), {
			callID: "t2",
			messageID: "r2",
		});
		const newSave = await store.save({
			key: "id:r2",
			message: newMessage,
			sessionID: "ses_new",
		});
		if ("error" in newSave) throw new Error(newSave.error);

		expect(existsSync(oldSave.path)).toBe(false);
		expect(existsSync(dirname(oldSave.path))).toBe(false);
		expect(existsSync(newSave.path)).toBe(true);
	});
});
