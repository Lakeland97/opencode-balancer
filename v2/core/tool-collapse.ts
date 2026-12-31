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

/**
 * The compact stub left in a tool result once its payload has been saved. It
 * names the absolute path and enough metadata to recover the result.
 */
export function toolResultStubText(input: {
	path: string;
	bytes: number;
	tokens: number;
	callID: string;
}): string {
	return `[balancer] active-turn trim saved this tool result to ${input.path} (call ${input.callID}, ${input.tokens} tokens, ${input.bytes} bytes). Read that file before relying on this result.`;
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
	const value = kind === "content" ? [{ text: stub, type: "text" }] : stub;
	return {
		...message,
		content: [
			{
				...part,
				result: { ...result, value },
			},
		],
	};
}
