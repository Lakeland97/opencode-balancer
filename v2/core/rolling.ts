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
/** The provider id the host reports for a balancer-routed step's model ref. */
const BALANCER_PROVIDER_ID = "balancer";
/** What one image is charged, whatever its bytes weigh. */
const IMAGE_TOKENS = 1_500;
/** What one PDF is charged. */
const PDF_TOKENS = 2_000;
/** The exact message roles that make up the preserved leading prefix. */
const INSTRUCTION_ROLES = new Set(["system", "developer"]);

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Whether a wire message is a preserved leading system/developer instruction. */
export function isInstructionMessage(message: unknown): boolean {
	return (
		isRecord(message) &&
		typeof message.role === "string" &&
		INSTRUCTION_ROLES.has(message.role)
	);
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

/**
 * One entry of the host's `ctx.session.context()` answer (`SessionMessageInfo`):
 * a user turn carries `text` and no role/content; an assistant step carries a
 * `ModelRef {id, providerID}` and its measured `tokens`; synthetic, system and
 * compaction entries carry their own `type`. Only the fields the rolling check
 * reads are spelled here, so both the host type and a legacy test fixture can
 * be passed without a cast.
 */
export type ActiveContextLike =
	| ActiveContextMessage
	| {
			type?: unknown;
			id?: unknown;
			text?: unknown;
			error?: unknown;
			model?: { id?: unknown; providerID?: unknown };
			tokens?: unknown;
	  };

/**
 * Fold the host's `SessionMessageInfo[]` (or a legacy `ActiveContextMessage[]`)
 * onto the one shape the rolling checks read. The host's `type` is the source
 * of truth for synthetic/system/compaction exclusion, a user turn's `text`
 * stands in for a missing `content`, and an assistant step's `ModelRef` keeps
 * both its `providerID` and `id`. Anything already in the legacy shape passes
 * through unchanged, so existing callers stay valid.
 */
export function normalizeActiveContext(
	active: readonly ActiveContextLike[] | undefined,
): ActiveContextMessage[] {
	if (!active) return [];
	const out: ActiveContextMessage[] = [];
	for (const entry of active) {
		if (!isRecord(entry)) continue;
		const model = isRecord(entry.model) ? entry.model : undefined;
		out.push({
			...(entry as ActiveContextMessage),
			...(model ? { model: { ...model } } : {}),
		});
	}
	return out;
}

/**
 * Whether a `last` user message carries usable content. Host-shaped messages
 * put the prompt in `text` instead of `content`; either spelling counts, and a
 * content list of only tool results is still a continuation, not a new turn.
 */
function hasUserPromptContent(message: Record<string, unknown>): boolean {
	if (typeof message.text === "string" && message.content === undefined) {
		return message.text.trim().length > 0;
	}
	const content = message.content;
	if (typeof content === "string") return content.trim().length > 0;
	if (!Array.isArray(content) || content.length === 0) return false;
	return !content.every(
		(part) =>
			isRecord(part) &&
			(part.type === "tool-result" || part.type === "tool_result"),
	);
}

/**
 * Whether the last message opens a genuinely new agent/user request.
 *
 * The context hook runs for every primary request, including tool and assistant
 * continuations and the host's retry after a compaction re-prepare. Only a plain
 * user message starts a turn a prune may act on. A user message carrying only
 * tool results is a continuation in the Anthropic wire shape, and the host also
 * delivers synthetic/control notices (an output-limit continuation, a skill or
 * location notice) as user-role text: its active-message list still knows their
 * real type, so a matched entry must be `user` too. A matched entry whose type is
 * missing or unknown defers (the safe direction); only an id the host has not
 * persisted yet falls back to the message shape.
 */
export function isNewAgentRequest(
	messages: readonly RollingMessage[],
	active?: readonly ActiveContextLike[],
): boolean {
	const last = messages.at(-1);
	if (!isRecord(last) || last.role !== "user") return false;
	if (!hasUserPromptContent(last)) return false;
	if (active && typeof last.id === "string" && last.id !== "") {
		for (let index = active.length - 1; index >= 0; index -= 1) {
			const entry = active[index];
			if (!isRecord(entry) || entry.id !== last.id) continue;
			return entry.type === "user";
		}
	}
	return true;
}

/**
 * The exact request identity, a secondary duplicate check when a turn token is
 * unavailable. It is never sufficient after a `Compacted` re-prepare: the head
 * and length change while the same user prompt stays, so the turn token guard
 * is the primary same-turn check.
 */
export function requestIdentity(
	messages: readonly RollingMessage[],
): string | undefined {
	const first = messages[0];
	const last = messages.at(-1);
	if (!isRecord(first) || !isRecord(last)) return undefined;
	if (typeof first.id !== "string" || first.id === "") return undefined;
	if (typeof last.id !== "string" || last.id === "") return undefined;
	return `${messages.length}\u0000${first.id}\u0000${last.id}\u0000${String(last.role)}`;
}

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
		model?: { id?: unknown; providerID?: unknown };
		messages?: readonly RollingMessage[];
	},
	active: readonly ActiveContextLike[] | undefined,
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
		// The host records a balancer-routed step's model as the balancer stub
		// (`{id, providerID: "balancer"}`); the request carries the real
		// provider. Only that host providerID is relaxed — a host entry naming
		// any other provider, or a legacy fixture without `providerID`, must
		// still match the request's provider exactly.
		const matchesProvider =
			providerID === undefined ||
			model?.providerID === providerID ||
			model?.providerID === BALANCER_PROVIDER_ID;
		if (!matchesProvider) continue;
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

/**
 * Alias for `measuredRequestTokens` with the plan's adapter signature: both
 * callables accept the legacy `ActiveContextMessage[]` and the host's
 * `SessionMessageInfo[]`.
 */
export const measureRequestTokens = measuredRequestTokens;

export type RollingFitted<T> = {
	/** How many non-instruction conversation messages were removed from the head. */
	dropped: number;
	/** What the kept messages measure, including the instruction prefix. */
	keptTokens: number;
	/** The original message objects that remain, instructions first. */
	messages: T[];
	/** The cut was made to keep the request under its hard window. */
	emergency?: "hard-window";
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

function leadingInstructionCount(messages: readonly unknown[]): number {
	let lead = 0;
	while (lead < messages.length && isInstructionMessage(messages[lead])) {
		lead += 1;
	}
	return lead;
}

/**
 * The conversation cut back to whole turns, or undefined when it already fits
 * or no safe cut exists.
 *
 * The contiguous leading `system`/`developer` prefix is preserved at the top
 * of every cut and counted in `keptTokens`, the keep floor, the trim budget and
 * hard-window candidates. Both entry points walk from the newest message until
 * the suffix reaches the floor, then snap back to the user message that opened
 * that turn, so a kept suffix never opens with an assistant reply or a tool
 * result whose call was dropped. `rollMessages` is the rolling entry: its floor
 * is the configured keep, and a cut that would keep less than it is cancelled.
 * `trimMessages` is the trim entry: it has no keep floor and may keep less than
 * its budget at a turn boundary, because trim drops only the oldest turns
 * needed to reach the limit.
 *
 * `maxTokens` is the target's hard window less the system/tool overhead. When
 * the kept turns still exceed it, the cut uses whole-turn boundaries only: it
 * keeps the oldest suffix that fits, maximising recent context. The old
 * inner-turn trim is gone. A new request's newest turn is the new prompt, so
 * the only safe boundaries are between turns; when none fits, the result is
 * either the ordinary whole-turn cut (still over the window, flagged
 * `emergency`) or undefined for the caller's cannot-fit log.
 */
type KeptFloor = "keep" | "none";

function fitMessages<T extends RollingMessage>(
	messages: readonly T[],
	keepTokens: number,
	maxTokens: number | undefined,
	floor: KeptFloor,
): RollingFitted<T> | undefined {
	if (!Number.isFinite(keepTokens) || keepTokens <= 0) return undefined;
	if (!Array.isArray(messages) || messages.length < 2) return undefined;

	const sizes = messages.map((message) => estimateMessageTokens(message));
	const suffix = new Array<number>(messages.length + 1).fill(0);
	for (let index = messages.length - 1; index >= 0; index -= 1) {
		suffix[index] = (suffix[index + 1] ?? 0) + (sizes[index] ?? 0);
	}
	// The whole conversation already fits the floor; nothing needs to go.
	if ((suffix[0] ?? 0) <= keepTokens) return undefined;

	const lead = leadingInstructionCount(messages);
	let instructionTokens = 0;
	for (let index = 0; index < lead; index += 1) {
		instructionTokens += sizes[index] ?? 0;
	}
	// Only turn candidates at or after the preserved prefix use `total`.
	// Whole-list fit checks use `suffix[0]`, which already includes the prefix.
	const total = (start: number): number =>
		instructionTokens + (suffix[start] ?? 0);
	const keepFrom = (start: number): T[] => [
		...messages.slice(0, lead),
		...messages.slice(start),
	];

	const turns: number[] = [];
	for (let index = lead; index < messages.length; index += 1) {
		if (turnStart(messages[index])) turns.push(index);
	}
	if (turns.length === 0) return undefined;

	// The newest turn whose suffix reaches the floor is the turn crossing the
	// boundary. Keeping it whole keeps the previous exchange instead of dropping
	// everything between the newest user message and the raw token cut.
	let cut = -1;
	for (let turn = turns.length - 1; turn >= 0; turn -= 1) {
		const start = turns[turn] ?? 0;
		if (total(start) >= keepTokens) {
			cut = start;
			break;
		}
	}
	// Leading non-instruction messages alone filled the floor; the first user
	// turn is the only safe place to open the kept suffix.
	if (cut === -1) cut = turns[0] ?? -1;
	// The crossing turn is the head of the conversation: keeping it whole would
	// drop nothing. Rolling may move forward only to a later turn that still
	// keeps its floor; trim may open at any later turn, because it has none.
	if (cut <= lead) {
		cut =
			floor === "keep"
				? (turns.find((start) => start > lead && total(start) >= keepTokens) ??
					-1)
				: (turns.find((start) => start > lead) ?? -1);
	}
	let normal: RollingFitted<T> | undefined =
		cut > lead
			? {
					dropped: cut - lead,
					keptTokens: total(cut),
					messages: keepFrom(cut),
				}
			: undefined;
	if (
		floor === "keep" &&
		normal !== undefined &&
		normal.keptTokens < keepTokens
	) {
		normal = undefined;
	}

	if (
		maxTokens === undefined ||
		!Number.isFinite(maxTokens) ||
		maxTokens <= 0
	) {
		return normal;
	}
	// The whole conversation already fits the hard window: a floor cancel must
	// not be replaced by a tiny "emergency" suffix.
	if ((suffix[0] ?? 0) <= maxTokens) return normal;
	// A whole-turn cut that already fits the window needs no emergency flag.
	if (normal !== undefined && normal.keptTokens <= maxTokens) return normal;

	// Walk turns newest to oldest; earlier turns only add tokens, so the first
	// suffix over the window ends the search. The last fitting start is the
	// oldest turn boundary that still fits.
	let fittingStart = -1;
	for (let turn = turns.length - 1; turn >= 0; turn -= 1) {
		const start = turns[turn] ?? 0;
		if (total(start) > maxTokens) break;
		fittingStart = start;
	}
	if (fittingStart > lead) {
		return {
			dropped: fittingStart - lead,
			emergency: "hard-window",
			keptTokens: total(fittingStart),
			messages: keepFrom(fittingStart),
		};
	}
	// No whole-turn boundary fits. Return the ordinary cut (flagged so the
	// caller logs that it still exceeds the window) or nothing for cannot-fit.
	return normal !== undefined
		? { ...normal, emergency: "hard-window" }
		: undefined;
}

/** The rolling cut: whole turns, never a normal result below `keepTokens`. */
export function rollMessages<T extends RollingMessage>(
	messages: readonly T[],
	keepTokens: number,
	maxTokens?: number,
): RollingFitted<T> | undefined {
	return fitMessages(messages, keepTokens, maxTokens, "keep");
}

/**
 * The trim cut: whole turns to at/below the message budget, with no rolling
 * keep floor. It may keep less than the budget at a turn boundary.
 */
export function trimMessages<T extends RollingMessage>(
	messages: readonly T[],
	budgetTokens: number,
	maxTokens?: number,
): RollingFitted<T> | undefined {
	return fitMessages(messages, budgetTokens, maxTokens, "none");
}
