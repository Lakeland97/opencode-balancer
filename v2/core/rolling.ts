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
 * What a request costs before its conversation is counted: the system prompt,
 * and every tool's name, description and schema.
 */
export function estimateOverheadTokens(input: RollingRequest): number {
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
	return total;
}

/**
 * What a request costs before it is sent: the system prompt, every tool's
 * name, description and schema, and the conversation itself.
 */
export function estimateRequestTokens(input: RollingRequest): number {
	let total = estimateOverheadTokens(input);
	for (const message of input.messages ?? []) {
		total += estimateMessageTokens(message);
	}
	return total;
}

export type RollingMessage = {
	id?: unknown;
	role?: unknown;
	content?: unknown;
};

/** One active session message as OpenCode reports it after the last compaction. */
export type ActiveContextMessage = {
	error?: unknown;
	id?: unknown;
	model?: { providerID?: unknown };
	tokens?: unknown;
	type?: unknown;
};

function tokenPart(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) && value > 0
		? value
		: 0;
}

/**
 * The context a completed assistant step actually filled, the way OpenCode
 * measures it: prompt tokens, cached prompt tokens, and the output and
 * reasoning it generated. That is the same sum the host uses when deciding
 * whether a conversation has reached its compaction trigger.
 */
export function measuredPromptTokens(tokens: unknown): number | undefined {
	if (!isRecord(tokens)) return undefined;
	const cache = isRecord(tokens.cache) ? tokens.cache : undefined;
	const prompt =
		tokenPart(tokens.input) + tokenPart(cache?.read) + tokenPart(cache?.write);
	if (prompt <= 0) return undefined;
	return prompt + tokenPart(tokens.output) + tokenPart(tokens.reasoning);
}

/**
 * OpenCode's own context size for a request: the last completed assistant
 * step's measured prompt, plus the host-style estimate of only the messages
 * added after that step. The measured prompt already reflects what was really
 * on the wire, so stale stored content no longer being sent is not counted.
 *
 * Undefined when no usable measured step exists (or its message is not in the
 * request); callers then fall back to estimating the whole request.
 */
export function measuredRequestTokens(
	event: {
		model?: { providerID?: unknown };
		messages?: readonly RollingMessage[];
	},
	active: readonly ActiveContextMessage[] | undefined,
): number | undefined {
	if (!active || active.length === 0) return undefined;
	const providerID = event.model?.providerID;
	let measured: ActiveContextMessage | undefined;
	let prompt = 0;
	for (let index = active.length - 1; index >= 0; index -= 1) {
		const message = active[index];
		if (!isRecord(message)) continue;
		if (message.type !== "assistant" || message.error !== undefined) continue;
		const model = isRecord(message.model) ? message.model : undefined;
		if (providerID !== undefined && model?.providerID !== providerID) {
			continue;
		}
		const value = measuredPromptTokens(message.tokens);
		if (value === undefined) continue;
		measured = message;
		prompt = value;
		break;
	}
	if (!measured || typeof measured.id !== "string" || measured.id === "") {
		return undefined;
	}
	const messages = event.messages ?? [];
	let at = -1;
	for (let index = messages.length - 1; index >= 0; index -= 1) {
		const message = messages[index];
		if (message?.id === measured.id && message.role === "assistant") {
			at = index;
			break;
		}
	}
	if (at < 0) return undefined;
	let estimate = 0;
	for (let index = at + 1; index < messages.length; index += 1) {
		estimate += estimateMessageTokens(messages[index]);
	}
	return prompt + estimate;
}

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
 * suffix stays within the keep. That raw cut is then snapped back to the user
 * message that opened the turn it landed in, so a kept suffix never opens with
 * an assistant reply or a tool result whose call was dropped, and a turn that
 * crosses the keep is kept whole rather than discarding the previous exchange.
 * When that crossing turn is the very first turn there is nothing before it to
 * drop, so the cut moves forward to the next user turn instead. When the cut
 * falls inside the newest turn there is no later boundary to snap to, so that
 * turn is kept whole even if it alone exceeds the keep: there is nothing to
 * answer without it, and its tool calls and results cannot be split.
 */
export function rollMessages<T extends RollingMessage>(
	messages: readonly T[],
	keepTokens: number,
): RollingFitted<T> | undefined {
	if (!Number.isFinite(keepTokens) || keepTokens <= 0) return undefined;
	if (!Array.isArray(messages) || messages.length < 2) return undefined;

	const sizes = messages.map((message) => estimateMessageTokens(message));
	const suffix = new Array<number>(messages.length + 1).fill(0);
	for (let index = messages.length - 1; index >= 0; index -= 1) {
		suffix[index] = (suffix[index + 1] ?? 0) + (sizes[index] ?? 0);
	}
	// The whole conversation already fits the keep; nothing needs to go.
	if ((suffix[0] ?? 0) <= keepTokens) return undefined;

	const turns: number[] = [];
	for (let index = 0; index < messages.length; index += 1) {
		if (turnStart(messages[index])) turns.push(index);
	}
	if (turns.length === 0) return undefined;

	// The newest turn whose suffix reaches the keep is the turn crossing the
	// boundary. Keeping it whole keeps the previous exchange instead of dropping
	// everything between the newest user message and the raw token cut.
	let cut = -1;
	for (let turn = turns.length - 1; turn >= 0; turn -= 1) {
		const start = turns[turn] ?? 0;
		if ((suffix[start] ?? 0) >= keepTokens) {
			cut = start;
			break;
		}
	}
	// Leading non-turn messages alone filled the keep; the first user turn is
	// the only safe place to open the kept suffix.
	if (cut === -1) cut = turns[0] ?? -1;
	// The crossing turn is the head of the conversation: keeping it whole would
	// drop nothing, so move forward to a later turn the window can actually trim.
	if (cut <= 0) {
		cut = turns.find((start) => start > 0) ?? -1;
	}
	// No user turn at all, or the only turn starts at the head: there is
	// nothing this window can safely drop.
	if (cut <= 0) return undefined;

	const keptTokens = suffix[cut] ?? 0;
	return {
		dropped: cut,
		keptTokens,
		messages: messages.slice(cut),
	};
}
