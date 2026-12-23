/**
 * The rolling window: what a conversation measures, and the newest whole turns
 * it keeps when it has outgrown its window.
 *
 * The figures mirror the host's own estimator (four characters to a token, a
 * fixed charge for images and PDFs, tool calls and schemas counted by their
 * JSON) so the balancer decides at the same point the host would. Only the
 * host's internal message shape is read here, not the wire form a connector
 * sends.
 */

/** Characters per token, the rough ratio the host's estimator assumes. */
const CHARS_PER_TOKEN = 4;
/** What one image is charged, whatever its bytes weigh. */
const IMAGE_TOKENS = 1_500;
/** What one PDF is charged. */
const PDF_TOKENS = 2_000;

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The host's rule: four characters to a token, rounded, never negative. */
function textTokens(text: unknown): number {
	return typeof text === "string"
		? Math.max(0, Math.round(text.length / CHARS_PER_TOKEN))
		: 0;
}

/** What a file of this media type is charged; anything else is free. */
function mimeTokens(mime: unknown): number {
	if (typeof mime !== "string") return 0;
	const lower = mime.toLowerCase();
	if (lower.startsWith("image/")) return IMAGE_TOKENS;
	if (lower === "application/pdf") return PDF_TOKENS;
	return 0;
}

/** A media part's type lives on the asset; older shapes kept it on the source. */
function mediaTypeOf(media: unknown): unknown {
	if (!isRecord(media)) return undefined;
	if (typeof media.mediaType === "string") return media.mediaType;
	const source = media.source;
	if (isRecord(source) && typeof source.mediaType === "string") {
		return source.mediaType;
	}
	return undefined;
}

/** The content entry a part costs, as the host counts it. */
function partTokens(part: unknown): number {
	if (!isRecord(part)) return 0;
	switch (part.type) {
		case "text":
		case "reasoning":
			return textTokens(part.text);
		case "compaction":
			return part.text == null ? 0 : textTokens(part.text);
		case "effort":
			return 0;
		case "media":
			return mimeTokens(mediaTypeOf(part.media));
		case "tool-call": {
			const input = JSON.stringify(part.input) ?? "";
			const name = typeof part.name === "string" ? part.name : "";
			return textTokens(`${name}${input}`);
		}
		case "tool-result": {
			const result = part.result;
			if (isRecord(result) && result.type === "content") {
				const value = result.value;
				if (!Array.isArray(value)) return 0;
				let sum = 0;
				for (const entry of value) {
					if (!isRecord(entry)) continue;
					sum +=
						entry.type === "text"
							? textTokens(entry.text)
							: mimeTokens(entry.mime);
				}
				return sum;
			}
			const value = isRecord(result) ? result.value : undefined;
			const text =
				typeof value === "string" ? value : (JSON.stringify(value) ?? "");
			return textTokens(text);
		}
		default:
			return 0;
	}
}

/** Roughly what one host message costs, over all of its content parts. */
export function estimateMessageTokens(message: unknown): number {
	if (!isRecord(message) || !Array.isArray(message.content)) return 0;
	let total = 0;
	for (const part of message.content) total += partTokens(part);
	return total;
}

/** A request as the context hook sees it: system parts, tools and messages. */
export type RollingRequest = {
	messages?: readonly unknown[];
	system?: readonly unknown[];
	tools?: Readonly<Record<string, unknown>>;
};

/**
 * What a request costs before it is sent: the system prompt, every tool's
 * name, description and schema, and the conversation itself.
 */
export function estimateRequestTokens(input: RollingRequest): number {
	let total = 0;
	for (const part of input.system ?? []) {
		if (isRecord(part)) total += textTokens(part.text);
	}
	for (const [name, raw] of Object.entries(input.tools ?? {})) {
		const tool = isRecord(raw) ? raw : undefined;
		const description =
			typeof tool?.description === "string" ? tool.description : "";
		const schema = JSON.stringify(tool?.input) ?? "";
		total += textTokens(`${name}${description}${schema}`);
	}
	for (const message of input.messages ?? []) {
		total += estimateMessageTokens(message);
	}
	return total;
}

export type RollingMessage = { role?: unknown; content?: unknown };

export type RollingFitted<T> = {
	/** How many messages were removed from the head. */
	dropped: number;
	/** What the kept suffix measures. */
	keptTokens: number;
	/** The original message objects that remain. */
	messages: T[];
};

/**
 * A message a turn can open on: a plain user message, never an assistant
 * reply, a tool result, or a user message carrying nothing but tool results
 * (Anthropic-style connectors send those as user turns, though their call
 * would be gone if the cut opened there).
 */
function turnStart(message: unknown): boolean {
	if (!isRecord(message) || message.role !== "user") return false;
	const content = message.content;
	if (
		Array.isArray(content) &&
		content.length > 0 &&
		content.every(
			(part) =>
				isRecord(part) &&
				(part.type === "tool-result" || part.type === "tool_result"),
		)
	) {
		return false;
	}
	return true;
}

/**
 * The conversation cut back to the newest whole turns that fit `keepTokens`,
 * or undefined when it already fits or no safe cut exists.
 *
 * The walk starts at the newest message and keeps adding older ones while the
 * suffix stays within the keep. That raw cut is then snapped forward to the
 * next user-message boundary, so a kept suffix never opens with an assistant
 * reply or a tool result whose call was dropped. When the cut falls inside the
 * newest turn there is no later boundary to snap to, so that turn is kept
 * whole even if it alone exceeds the keep: there is nothing to answer without
 * it, and its tool calls and results cannot be split.
 */
export function rollMessages<T extends RollingMessage>(
	messages: readonly T[],
	keepTokens: number,
): RollingFitted<T> | undefined {
	if (!Number.isFinite(keepTokens) || keepTokens <= 0) return undefined;
	if (!Array.isArray(messages) || messages.length < 2) return undefined;

	const sizes = messages.map((message) => estimateMessageTokens(message));
	let start = messages.length;
	let acc = 0;
	while (start > 0) {
		const next = acc + (sizes[start - 1] ?? 0);
		if (next > keepTokens) break;
		acc = next;
		start -= 1;
	}
	// The whole conversation already fits the keep; nothing needs to go.
	if (start === 0) return undefined;

	let cut = -1;
	for (let index = start; index < messages.length; index += 1) {
		if (turnStart(messages[index])) {
			cut = index;
			break;
		}
	}
	if (cut === -1) {
		for (let index = start - 1; index >= 0; index -= 1) {
			if (turnStart(messages[index])) {
				cut = index;
				break;
			}
		}
	}
	// No user turn at all, or the only turn starts at the head: there is
	// nothing this window can safely drop.
	if (cut <= 0) return undefined;

	let keptTokens = 0;
	for (let index = cut; index < messages.length; index += 1) {
		keptTokens += sizes[index] ?? 0;
	}
	return {
		dropped: cut,
		keptTokens,
		messages: messages.slice(cut),
	};
}
