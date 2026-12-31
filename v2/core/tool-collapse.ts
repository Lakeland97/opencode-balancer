import type { RollingMessage } from "./rolling";

/** A non-null object that is neither an array nor another container shape. */
function isObjectRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A plain object only; class instances and non-JSON containers are refused. */
function isPlainRecord(value: unknown): value is Record<string, unknown> {
	try {
		if (!isObjectRecord(value)) return false;
		const proto = Object.getPrototypeOf(value);
		return proto === Object.prototype || proto === null;
	} catch {
		return false;
	}
}

type ToolResultShape = {
	part: Record<string, unknown>;
	result: Record<string, unknown>;
	kind: "content" | "json" | "text";
};

/** Validate the only tool-result envelope shapes collapse and sizing accept. */
function toolResultShape(message: unknown): ToolResultShape | undefined {
	if (!isObjectRecord(message)) return undefined;
	if (message.role !== "tool") return undefined;
	const content = message.content;
	if (!Array.isArray(content) || content.length !== 1) return undefined;
	const part = content[0];
	if (!isPlainRecord(part)) return undefined;
	if (part.type !== "tool-result") return undefined;
	if (typeof part.id !== "string" || part.id === "") return undefined;
	const result = part.result;
	if (!isPlainRecord(result)) return undefined;
	const kind = result.type;
	if (kind !== "content" && kind !== "text" && kind !== "json") {
		return undefined;
	}
	return { kind, part, result };
}

/**
 * The compact stub left in a tool result once its payload has been saved. It
 * names both artifacts — the tool call that asked the question and the result
 * that answered it — plus enough metadata to recover both.
 */
export function toolResultStubText(input: {
	bytes: number;
	callID: string;
	path: string;
	requestPath: string;
	tokens: number;
}): string {
	return `[balancer] active-turn trim saved this tool result to ${input.path} and its tool call request to ${input.requestPath} (call ${input.callID}, ${input.tokens} tokens, ${input.bytes} bytes). Read both files before relying on this result.`;
}

/** Plain-text size of a collapsible tool result, used to refuse growing stubs. */
export function toolResultOutputLength(message: unknown): number | undefined {
	const shape = toolResultShape(message);
	if (!shape) return undefined;
	const value = shape.result.value;
	if (shape.kind === "text") {
		return typeof value === "string" ? value.length : 0;
	}
	if (shape.kind === "json") {
		try {
			return JSON.stringify(value)?.length ?? 0;
		} catch {
			return 0;
		}
	}
	if (!Array.isArray(value)) return 0;
	let total = 0;
	for (const entry of value) {
		if (!isPlainRecord(entry)) {
			const serialized = JSON.stringify(entry);
			total += serialized?.length ?? 0;
			continue;
		}
		if (typeof entry.text === "string") {
			total += entry.text.length;
			continue;
		}
		const serialized = JSON.stringify(entry);
		total += serialized?.length ?? 0;
	}
	return total;
}

/**
 * The nearest preceding assistant tool-call message that requested `callID`,
 * so a trimmed result can keep its question/arguments in a companion artifact.
 * Searches backwards from the result and accepts any message carrying a plain
 * `tool-call` part with the matching non-empty id; anything else is ignored.
 */
export function findToolCallRequest(
	messages: readonly (RollingMessage | undefined)[],
	resultIndex: number,
	callID: string,
): { message: RollingMessage; part: Record<string, unknown> } | undefined {
	if (callID === "") return undefined;
	const start = Math.min(resultIndex - 1, messages.length - 1);
	for (let index = start; index >= 0; index -= 1) {
		const message = messages[index];
		if (!isObjectRecord(message)) continue;
		const content = message.content;
		if (!Array.isArray(content)) continue;
		for (const part of content) {
			if (
				isPlainRecord(part) &&
				part.type === "tool-call" &&
				part.id === callID
			) {
				return { message, part };
			}
		}
	}
	return undefined;
}

/**
 * A copy of a tool-result message whose payload is replaced by `stub`, keeping
 * the message and part envelope (role, id, call id, name, type, result kind).
 * Only `role:"tool"` messages with one plain `tool-result` part, a non-empty
 * call id, and a plain `content`/`text`/`json` result are accepted; anything
 * else returns undefined so the caller leaves it whole. Never mutates input.
 */
export function collapseToolResult(
	message: unknown,
	stub: string,
): RollingMessage | undefined {
	const shape = toolResultShape(message);
	if (!shape) return undefined;
	const record = message as Record<string, unknown>;
	const value =
		shape.kind === "content" ? [{ text: stub, type: "text" }] : stub;
	return {
		...record,
		content: [
			{
				...shape.part,
				result: { ...shape.result, value },
			},
		],
	} as RollingMessage;
}
