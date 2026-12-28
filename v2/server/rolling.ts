import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import {
	effectiveThreshold,
	formatTokens,
	readBufferEnforcement,
	readBufferSpec,
	readCompactPromptTokens,
	readContextKeepTokens,
	readContextMode,
	readLimitSpec,
	readTargetModelLimitSpec,
} from "../core/context";
import type { ActiveContextLike, RollingMessage } from "../core/rolling";
import {
	estimateOverheadTokens,
	estimateRequestTokens,
	isInstructionMessage,
	isNewAgentRequest,
	measuredRequestTokens,
	normalizeActiveContext,
	requestIdentity,
	rollMessages,
	trimMessages,
} from "../core/rolling";
import { BALANCER_PROVIDER_ID } from "./connectors";
import type { SessionTarget } from "./hooks";

/** The threshold a target's shares put its conversation at. */
export function thresholdForTarget(
	db: Database,
	target: SessionTarget,
): number {
	return effectiveThreshold({
		buffer: readBufferSpec(db),
		bufferEnforcement: readBufferEnforcement(db),
		globalLimit: readLimitSpec(db),
		modelLimit: readTargetModelLimitSpec(
			db,
			target.familyKey,
			target.modelID,
			target.package,
		),
		// The measured summary-instruction size, so a reserve the user made tiny
		// still leaves the request that compacts this conversation somewhere to go.
		promptTokens: readCompactPromptTokens(db),
		realContext: target.context,
	});
}

/** A row the session has run, and the threshold its shares put it at. */
export type WeighedTarget = { target: SessionTarget; threshold: number };

/**
 * Every model the session has run, weighed, smallest first: a conversation that
 * moves between models has to fit all of them, so the tightest window is the
 * one that decides. Taking the newest instead let a wide model's window govern
 * a narrow model's request.
 */
export function weighTargets(
	db: Database,
	targets: readonly SessionTarget[],
): WeighedTarget[] {
	return targets
		.map((target) => ({ target, threshold: thresholdForTarget(db, target) }))
		.filter((entry) => entry.threshold > 0)
		.sort((left, right) => left.threshold - right.threshold);
}

/** The event a primary model request hands the context hook. */
export type RollingContextEvent<M extends RollingMessage = RollingMessage> = {
	sessionID: string;
	/**
	 * Which provider the request is for; only the balancer's rows are ours.
	 * `id` is the balancer family key, used to fall back to the live catalog
	 * when stored/in-memory session targets are stale or empty.
	 */
	model: { id?: unknown; providerID?: unknown };
	system?: readonly unknown[];
	tools?: Readonly<Record<string, unknown>>;
	messages: M[];
};

/**
 * Raw replay IDs for the leading instruction prefix: its messages' top-level
 * ids, but only when every message has a non-empty string id. A mixed-id or
 * id-less instruction prefix is not replayable (returns undefined) so a later
 * invocation never filters to a partial subset. The kept-turn segment uses
 * `keptKeysForReplay` instead, which also keys real-host id-less tool/system
 * messages.
 */
export function keptIDsForReplay(
	messages: readonly RollingMessage[],
): string[] | undefined {
	const ids: string[] = [];
	for (const message of messages) {
		const id = message?.id;
		if (typeof id !== "string" || id === "") return undefined;
		ids.push(id);
	}
	return ids;
}

const SYSTEM_IGNORED_KEYS = new Set([
	"metadata",
	"providerMetadata",
	"native",
	"cache",
]);
const CANONICAL_MAX_DEPTH = 64;
const CANONICAL_MAX_VISITED = 10_000;
const CANONICAL_MAX_OUTPUT = 1_000_000;

function sha256Hex(value: string): string {
	return createHash("sha256").update(value).digest("hex");
}

function idReplayKey(id: string): string {
	return `id:${JSON.stringify(id)}`;
}

function toolReplayKey(anchor: string, callId: string): string {
	return `tool:${sha256Hex(JSON.stringify(["tool", anchor, callId]))}`;
}

function systemReplayKey(previousKey: string, contentDigest: string): string {
	return `sys:${sha256Hex(
		JSON.stringify(["system", previousKey, contentDigest]),
	)}`;
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	try {
		if (!isObjectRecord(value)) return false;
		const proto = Object.getPrototypeOf(value);
		return proto === Object.prototype || proto === null;
	} catch {
		return false;
	}
}

type CanonicalState = { length: number; nodes: number; parts: string[] };

function appendCanonical(state: CanonicalState, text: string): boolean {
	const length = state.length + text.length;
	if (length > CANONICAL_MAX_OUTPUT) return false;
	state.length = length;
	state.parts.push(text);
	return true;
}

function canonicalValue(
	value: unknown,
	depth: number,
	state: CanonicalState,
	active: Set<object>,
): boolean {
	if (depth > CANONICAL_MAX_DEPTH) return false;
	state.nodes += 1;
	if (state.nodes > CANONICAL_MAX_VISITED) return false;
	if (value === null) return appendCanonical(state, "null");
	switch (typeof value) {
		case "boolean":
			return appendCanonical(state, value ? "true" : "false");
		case "string": {
			if (value.length > CANONICAL_MAX_OUTPUT) return false;
			const json = JSON.stringify(value);
			return json !== undefined && appendCanonical(state, json);
		}
		case "number": {
			if (!Number.isFinite(value)) return false;
			const json = JSON.stringify(value);
			return json !== undefined && appendCanonical(state, json);
		}
		case "object":
			break;
		default:
			return false;
	}
	if (Array.isArray(value)) {
		if (active.has(value)) return false;
		active.add(value);
		try {
			if (!appendCanonical(state, "[")) return false;
			for (let index = 0; index < value.length; index += 1) {
				if (index > 0 && !appendCanonical(state, ",")) return false;
				const descriptor = Object.getOwnPropertyDescriptor(value, index);
				if (!descriptor || !("value" in descriptor)) return false;
				if (descriptor.value === undefined) return false;
				if (!canonicalValue(descriptor.value, depth + 1, state, active)) {
					return false;
				}
			}
			return appendCanonical(state, "]");
		} finally {
			active.delete(value);
		}
	}
	if (!isPlainRecord(value)) return false;
	if (active.has(value)) return false;
	active.add(value);
	try {
		if (!appendCanonical(state, "{")) return false;
		const keys = Object.keys(value).sort();
		let first = true;
		for (const key of keys) {
			if (SYSTEM_IGNORED_KEYS.has(key)) continue;
			const descriptor = Object.getOwnPropertyDescriptor(value, key);
			if (!descriptor || !("value" in descriptor)) return false;
			if (descriptor.value === undefined) continue;
			if (!first && !appendCanonical(state, ",")) return false;
			first = false;
			const keyJson = JSON.stringify(key);
			if (keyJson === undefined) return false;
			if (!appendCanonical(state, keyJson) || !appendCanonical(state, ":")) {
				return false;
			}
			if (!canonicalValue(descriptor.value, depth + 1, state, active)) {
				return false;
			}
		}
		return appendCanonical(state, "}");
	} finally {
		active.delete(value);
	}
}

/**
 * Compact, deterministic JSON for id-less system/effort content, or undefined
 * when the value is not supported. Plain objects omit own undefined-valued data
 * properties (JSON semantics), ignore volatile metadata/providerMetadata/native/
 * cache keys without reading them, and reject cycles, non-JSON values, non-plain
 * objects, accessors, sparse/undefined array entries, depth > 64, more than
 * 10,000 visited values or output longer than 1,000,000 code units. Never throws.
 */
export function canonicalSystemJson(content: unknown): string | undefined {
	try {
		const state: CanonicalState = { length: 0, nodes: 0, parts: [] };
		if (!canonicalValue(content, 0, state, new Set<object>())) {
			return undefined;
		}
		return state.parts.join("");
	} catch {
		return undefined;
	}
}

/**
 * Replay keys for every message in order: top-level non-empty string ids stay
 * authoritative (`id:`), real-host id-less tool results (`role:"tool"`, one
 * plain `tool-result` part) key off the nearest preceding assistant id and
 * matching tool-call id (`tool:`), and id-less system notices/efforts key off a
 * chained canonical content digest plus the previous key (`sys:`). Unknown,
 * malformed or unkeyable id-less shapes yield undefined at their position and
 * clear the chain; no index fallback.
 */
export function replayKeysFor(
	messages: readonly RollingMessage[],
): (string | undefined)[] {
	const keys: (string | undefined)[] = [];
	let previousKey: string | undefined;
	let anchor: string | undefined;
	let anchorRole: string | undefined;
	let anchorToolCallIds = new Set<string>();
	const clear = () => {
		previousKey = undefined;
		anchor = undefined;
		anchorRole = undefined;
		anchorToolCallIds = new Set<string>();
	};
	for (const message of messages) {
		let key: string | undefined;
		try {
			const id = message?.id;
			const role = message?.role;
			const content = message?.content;
			if (typeof id === "string" && id !== "") {
				key = idReplayKey(id);
				previousKey = key;
				anchor = key;
				anchorRole = typeof role === "string" ? role : undefined;
				anchorToolCallIds = new Set<string>();
				if (role === "assistant" && Array.isArray(content)) {
					for (const part of content) {
						if (
							isObjectRecord(part) &&
							part.type === "tool-call" &&
							typeof part.id === "string" &&
							part.id !== ""
						) {
							anchorToolCallIds.add(part.id);
						}
					}
				}
			} else if (role === "tool") {
				const part =
					Array.isArray(content) && content.length === 1
						? content[0]
						: undefined;
				if (
					isPlainRecord(part) &&
					part.type === "tool-result" &&
					typeof part.id === "string" &&
					part.id !== "" &&
					anchor !== undefined &&
					anchorRole === "assistant" &&
					anchorToolCallIds.has(part.id)
				) {
					key = toolReplayKey(anchor, part.id);
					previousKey = key;
				}
			} else if (role === "system") {
				if (previousKey !== undefined) {
					const canonical = canonicalSystemJson(content);
					if (canonical !== undefined) {
						key = systemReplayKey(previousKey, sha256Hex(canonical));
						previousKey = key;
					}
				}
			}
		} catch {
			key = undefined;
		}
		if (key === undefined) clear();
		keys.push(key);
	}
	return keys;
}

/**
 * Ordered replay keys for a kept-turn segment, or undefined when any message
 * has no key. An empty input yields an empty array; callers require a non-empty
 * kept turn before storing replay state.
 */
export function keptKeysForReplay(
	messages: readonly RollingMessage[],
): string[] | undefined {
	const keys = replayKeysFor(messages);
	const out: string[] = [];
	for (const key of keys) {
		if (key === undefined) return undefined;
		out.push(key);
	}
	return out;
}

/** A stable digest of an id-less user prompt's content. */
function fingerprint(content: unknown): string {
	const text =
		typeof content === "string" ? content : (JSON.stringify(content) ?? "");
	let hash = 2166136261;
	for (let index = 0; index < text.length; index += 1) {
		hash ^= text.charCodeAt(index);
		hash = Math.imul(hash, 16777619);
	}
	return `${text.length.toString(16)}-${(hash >>> 0).toString(16)}`;
}

/** `id:<message id>` for an id-bearing prompt, else `fp:<content digest>`. */
function turnTokenFor(message: RollingMessage): string {
	return typeof message.id === "string" && message.id !== ""
		? `id:${message.id}`
		: `fp:${fingerprint(message.content)}`;
}

/** Mirrors core `turnStart`: a user message that is not only tool results. */
function isUserTurnStart(message: RollingMessage | undefined): boolean {
	if (message?.role !== "user") return false;
	const content = message.content;
	if (
		Array.isArray(content) &&
		content.length > 0 &&
		content.every((part) => {
			const type =
				typeof part === "object" && part !== null && !Array.isArray(part)
					? (part as { type?: unknown }).type
					: undefined;
			return type === "tool-result" || type === "tool_result";
		})
	) {
		return false;
	}
	return true;
}

type TurnState = {
	key?: string;
	turnToken?: string;
	cutToken?: string;
	/** Leading system/developer instruction ids; `[]` when none were present. */
	instructionIDs?: string[];
	/** Derived/raw replay keys for the kept turn only; never the instruction prefix. */
	keptKeys?: string[];
	cutHardWindow?: number;
	cutFamilyKey?: string;
	overflowLogged?: boolean;
};

/** One hook's bounded memory of the last accepted turn per session. */
const MAX_SESSION_STATES = 256;

/**
 * The rolling and trim windows enforced on the way out.
 *
 * In `rolling` and `trim` modes the watcher never asks the host to compact;
 * instead this hook owns every normal cut on the `context` hook, which runs for
 * each primary request before it is sent. A cut happens only when a genuinely
 * new user/agent request starts. Every cut preserves the exact leading
 * `system`/`developer` message prefix at the top of the kept list, counted in
 * its message totals; host `event.system` stays separate and untouched. The
 * cut boundary is recorded per session as two ordered segments — the leading
 * raw-id instruction prefix (possibly empty) and the kept-turn segment keyed by
 * top-level ids or stable derived keys — and replayed for every same-turn
 * continuation — tool/assistant steps, user-role tool results, synthetic/control
 * notices, retries, duplicate invocations and `Compacted` re-prepares — as
 * instructions plus kept-turn slice plus every message appended after it, when
 * each segment is unique, present, contiguous, still has its instruction roles,
 * the kept turn opens on a user turn and the instruction segment precedes it.
 * Top-level ids stay authoritative. Real host id-less local tool results
 * (`role:"tool"`, one `tool-result` part) are keyed by the nearest preceding
 * assistant message id plus the matching tool-call id, with parallel results
 * retaining that assistant anchor. Id-less session system notices/efforts
 * (`role:"system"`) are keyed by a chained canonical content digest plus the
 * previous key, ignoring volatile metadata/providerMetadata/native/cache fields
 * and omitting own undefined-valued plain-object properties like JSON;
 * consecutive identical notices therefore chain to distinct keys.
 * Canonicalization fails closed on circular/unsupported content, accessors,
 * sparse/undefined arrays and depth/node/output bounds. Unknown or id-less
 * user/assistant/developer/instruction/malformed messages, or a cut with an
 * id-less instruction or unkeyable kept message, still apply with instructions
 * preserved but store no partial replay state. The gap between the segments is
 * dropped history and is ignored; insertions inside either segment defer.
 * Missing, gapped, reordered, duplicate, wrong-role, changed or unkeyable cuts
 * defer unchanged with no re-cut or log. A continuation with no prior cut stays
 * unchanged, even over the target window. The shape
 * predicate checks the last message and the host's active-message type; a
 * per-session turn token (`id:` or an id-less `fp:` fingerprint) catches a retry
 * or `Compacted` re-prepare of the same user turn even when the head/length
 * changed. A genuine new turn clears the prior state and cuts normally.
 *
 * In `rolling` mode a cut keeps only the newest whole turns that reach the
 * configured keep, and a normal cut is cancelled if it would keep less than
 * that keep floor. In `trim` mode the budget is the threshold less system/tool
 * overhead and there is no keep floor: a turn-boundary cut may keep less than
 * the budget. The source of truth for the trigger is OpenCode's measured prompt
 * plus the host-style estimate of messages added after it; the wire JSON/4
 * estimate never decides a rolling/trim primary cut.
 *
 * If a new request is already over the target's hard window, the cut keeps the
 * oldest whole-turn suffix that fits. When no boundary fits, the hook logs one
 * `emergency (hard window)` cannot-fit line, applies the ordinary whole-turn cut
 * (`normal`) if one exists, and otherwise leaves the request unchanged. A
 * replayed continuation is never trimmed or split inside the active turn: if
 * the full request with its current system/tools overhead exceeds the cut-time
 * hard window, the replay is sent whole with one cannot-fit log per turn.
 */
export function createRollingHook(input: {
	db: Database;
	resolve: (
		sessionID: string,
		familyKey?: string,
	) => SessionTarget[] | Promise<SessionTarget[]>;
	/**
	 * OpenCode's active context for a session, used for its provider-measured
	 * token count and active-message types. The host returns
	 * `SessionMessageInfo[]` (user `text`, assistant `ModelRef` + `tokens`);
	 * legacy `ActiveContextMessage[]` fixtures are accepted too and normalized
	 * by the core adapter. Absent in tests and old hosts, where the request is
	 * counted and a user-shaped prompt uses the shape fallback.
	 */
	sessionContext?: (
		sessionID: string,
	) => Promise<readonly ActiveContextLike[] | undefined>;
	recordLog: (kind: "compact" | "error", text: string) => void;
}) {
	const states = new Map<string, TurnState>();
	const remember = (sessionID: string, state: TurnState) => {
		if (!states.has(sessionID) && states.size >= MAX_SESSION_STATES) {
			const oldest = states.keys().next().value;
			if (oldest !== undefined) states.delete(oldest);
		}
		states.set(sessionID, state);
	};
	const replayCut = <M extends RollingMessage>(
		event: RollingContextEvent<M>,
		state: TurnState,
		turnToken: string | undefined,
	): boolean => {
		const keptKeys = state.keptKeys;
		const instructionIDs = state.instructionIDs;
		if (!instructionIDs || !keptKeys || keptKeys.length === 0) return false;
		if (state.cutToken === undefined || state.cutToken !== turnToken) {
			return false;
		}
		const seenInstruction = new Set<string>();
		for (const id of instructionIDs) {
			if (seenInstruction.has(id)) return false;
			seenInstruction.add(id);
		}
		const seenKept = new Set<string>();
		for (const key of keptKeys) {
			if (seenKept.has(key)) return false;
			seenKept.add(key);
		}
		for (const id of instructionIDs) {
			if (seenKept.has(idReplayKey(id))) return false;
		}
		const positionsFor = (ids: readonly string[]): number[] | undefined => {
			const positions: number[] = [];
			for (const id of ids) {
				let found = -1;
				let matches = 0;
				for (let index = 0; index < event.messages.length; index += 1) {
					if (event.messages[index]?.id === id) {
						found = index;
						matches += 1;
					}
				}
				if (matches !== 1) return undefined;
				positions.push(found);
			}
			for (let index = 1; index < positions.length; index += 1) {
				if (positions[index] !== (positions[index - 1] ?? -1) + 1) {
					return undefined;
				}
			}
			return positions;
		};
		const keyPositions = new Map<string, number[]>();
		const eventKeys = replayKeysFor(event.messages);
		for (let index = 0; index < eventKeys.length; index += 1) {
			const key = eventKeys[index];
			if (key === undefined) continue;
			const positions = keyPositions.get(key);
			if (positions) positions.push(index);
			else keyPositions.set(key, [index]);
		}
		const positionsForKeys = (
			keys: readonly string[],
		): number[] | undefined => {
			const positions: number[] = [];
			for (const key of keys) {
				const matches = keyPositions.get(key) ?? [];
				if (matches.length !== 1) return undefined;
				positions.push(matches[0] ?? -1);
			}
			for (let index = 1; index < positions.length; index += 1) {
				if (positions[index] !== (positions[index - 1] ?? -1) + 1) {
					return undefined;
				}
			}
			return positions;
		};
		const instructionPositions = positionsFor(instructionIDs);
		if (instructionPositions === undefined) return false;
		const turnPositions = positionsForKeys(keptKeys);
		if (turnPositions === undefined) return false;
		for (const position of instructionPositions) {
			if (!isInstructionMessage(event.messages[position])) return false;
		}
		const firstInstructionPos = instructionPositions[0] ?? -1;
		const lastInstructionPos =
			instructionPositions[instructionPositions.length - 1] ?? -1;
		const firstTurnPos = turnPositions[0] ?? -1;
		const lastTurnPos = turnPositions[turnPositions.length - 1] ?? -1;
		if (firstTurnPos < 0 || lastTurnPos < firstTurnPos) return false;
		if (instructionIDs.length > 0 && lastInstructionPos >= firstTurnPos) {
			return false;
		}
		const instructionMessages =
			instructionIDs.length > 0
				? event.messages.slice(firstInstructionPos, lastInstructionPos + 1)
				: [];
		const keptTurn = event.messages.slice(firstTurnPos, lastTurnPos + 1);
		if (!isUserTurnStart(keptTurn[0])) return false;
		const suffix = event.messages.slice(lastTurnPos + 1);
		const replayed = [...instructionMessages, ...keptTurn, ...suffix];
		event.messages = replayed;
		if (state.cutHardWindow !== undefined && !state.overflowLogged) {
			const full = estimateRequestTokens({
				messages: replayed,
				system: event.system,
				tools: event.tools,
			});
			if (full > state.cutHardWindow) {
				state.overflowLogged = true;
				remember(event.sessionID, state);
				input.recordLog(
					"compact",
					`${state.cutFamilyKey ?? ""}: active turn replay is over the hard window (${formatTokens(full)} of ${formatTokens(state.cutHardWindow)} tokens); cannot fit without splitting the active turn; left whole`,
				);
			}
		}
		return true;
	};
	return async <M extends RollingMessage>(
		event: RollingContextEvent<M>,
	): Promise<boolean> => {
		const mode = readContextMode(input.db);
		if (mode !== "rolling" && mode !== "trim") return false;
		// The host fires this hook for every primary request, whoever answers.
		// Only a model the balancer declared is the balancer's to cut; a direct
		// provider's conversation is left for the host to compact.
		if (event.model.providerID !== BALANCER_PROVIDER_ID) return false;
		if (event.messages.length === 0) return false;

		const shapeNew = isNewAgentRequest(event.messages);
		if (!shapeNew) {
			// Tool/assistant/user-role tool-result continuation: no sessionContext,
			// target lookup or log; replay a prior intact cut or defer unchanged.
			const prior = states.get(event.sessionID);
			if (prior && replayCut(event, prior, prior.turnToken)) return true;
			return false;
		}

		let raw: readonly ActiveContextLike[] | undefined;
		if (input.sessionContext) {
			try {
				raw = await input.sessionContext(event.sessionID);
			} catch {
				// The session lookup is an optimization, not a requirement: if it
				// fails, count the request rather than breaking the turn.
				raw = undefined;
			}
		}
		// Fold the host's SessionMessageInfo[] (or a legacy fixture) onto the
		// active-message shape the type checks and measured-prompt lookup read.
		const active = normalizeActiveContext(raw);
		// A user-role text carrying a synthetic/control active type (or a matched
		// entry with no usable type) is not a genuine new request.
		if (!isNewAgentRequest(event.messages, active)) {
			const prior = states.get(event.sessionID);
			if (prior && replayCut(event, prior, prior.turnToken)) return true;
			return false;
		}

		const last = event.messages.at(-1);
		if (!last) return false;
		const turnToken = turnTokenFor(last);
		const key = requestIdentity(event.messages);
		const prior = states.get(event.sessionID);
		const hasCut =
			prior?.instructionIDs !== undefined && (prior?.keptKeys?.length ?? 0) > 0;
		const sameTurn =
			prior?.turnToken !== undefined && prior.turnToken === turnToken;
		const exactDuplicate = key !== undefined && prior?.key === key;
		if (sameTurn || exactDuplicate) {
			if (
				prior &&
				hasCut &&
				(!sameTurn || prior.cutToken === turnToken) &&
				replayCut(event, prior, turnToken)
			) {
				return true;
			}
			// Same user turn: never re-decide, cut again, or log. A missing kept
			// key, a missing segment or a prior cut with unkeyable messages defers.
			return false;
		}
		// A new turn starts here; clear any previous turn's cut and overflow flag.
		const current: TurnState = { key, turnToken };
		remember(event.sessionID, current);

		const targets = await input.resolve(
			event.sessionID,
			typeof event.model.id === "string" ? event.model.id : undefined,
		);
		if (targets.length === 0) return false;
		const tightest = weighTargets(input.db, targets)[0];
		if (!tightest) return false;

		const overhead = estimateOverheadTokens(event);
		const messageBudget = tightest.threshold - overhead;
		// The hard ceiling is the target's own window less overhead, not the lower
		// compaction threshold. Message tokens are compared against it; the whole
		// request estimate already includes overhead.
		const windowBudget =
			tightest.target.context !== undefined &&
			Number.isFinite(tightest.target.context)
				? tightest.target.context - overhead
				: undefined;
		const hardCeiling =
			windowBudget !== undefined && windowBudget > 0 ? windowBudget : undefined;
		const actualMessages = estimateRequestTokens({ messages: event.messages });
		const estimate =
			measuredRequestTokens(event, active) ?? estimateRequestTokens(event);
		const keep =
			mode === "rolling"
				? readContextKeepTokens(input.db, tightest.threshold)
				: 0;
		const budget = messageBudget;
		const hasBudget = Number.isFinite(budget) && budget > 0;

		// The actual current request is under the keep: cancel silently, even if a
		// stale measured step says the threshold was crossed.
		if (mode === "rolling" && actualMessages <= keep) return false;

		const recordCut = (fitted: { messages: M[] }) => {
			current.cutToken = turnToken;
			let lead = 0;
			while (
				lead < fitted.messages.length &&
				isInstructionMessage(fitted.messages[lead])
			) {
				lead += 1;
			}
			const instructionIDs = keptIDsForReplay(fitted.messages.slice(0, lead));
			const keptKeys = keptKeysForReplay(fitted.messages.slice(lead));
			if (
				instructionIDs !== undefined &&
				keptKeys !== undefined &&
				keptKeys.length > 0
			) {
				current.instructionIDs = instructionIDs;
				current.keptKeys = keptKeys;
			} else {
				delete current.instructionIDs;
				delete current.keptKeys;
			}
			current.cutHardWindow =
				tightest.target.context !== undefined &&
				Number.isFinite(tightest.target.context) &&
				tightest.target.context > 0
					? tightest.target.context
					: undefined;
			current.cutFamilyKey = tightest.target.familyKey;
			current.overflowLogged = false;
			remember(event.sessionID, current);
		};
		const familyKey = tightest.target.familyKey;

		// Hard-window safety for a genuinely new request only.
		if (hardCeiling !== undefined && actualMessages > hardCeiling) {
			const fitted =
				mode === "rolling"
					? rollMessages(event.messages, keep, hardCeiling)
					: hasBudget
						? trimMessages(event.messages, budget, hardCeiling)
						: undefined;
			if (!fitted) {
				input.recordLog(
					"compact",
					`${familyKey}: emergency (hard window) cannot fit even the newest whole turn under ${formatTokens(hardCeiling)} tokens; left unchanged`,
				);
				return false;
			}
			event.messages = fitted.messages;
			if (fitted.keptTokens > hardCeiling) {
				input.recordLog(
					"compact",
					`${familyKey}: reached ${estimate} of ${tightest.threshold} tokens; emergency (hard window) cannot fit under ${formatTokens(hardCeiling)} tokens; ${mode} dropped ${fitted.dropped} older messages, keeping ${formatTokens(fitted.keptTokens)}`,
				);
			} else {
				input.recordLog(
					"compact",
					`${familyKey}: reached ${estimate} of ${tightest.threshold} tokens; emergency (hard window) ${mode} dropped ${fitted.dropped} older messages under ${formatTokens(hardCeiling)}, keeping ${formatTokens(fitted.keptTokens)}`,
				);
			}
			recordCut(fitted);
			return true;
		}

		// The measured prompt (or whole-request fallback) is the trigger source.
		if (estimate < tightest.threshold) return false;

		if (mode === "trim") {
			// No normal trim when overhead leaves no positive message budget; the
			// over-window case above already logged its cannot-fit emergency.
			if (!hasBudget) return false;
			const trimmed = trimMessages(event.messages, budget, hardCeiling);
			if (!trimmed) return false;
			event.messages = trimmed.messages;
			if (trimmed.emergency) {
				input.recordLog(
					"compact",
					`${familyKey}: reached ${estimate} of ${tightest.threshold} tokens; emergency (hard window) trim dropped ${trimmed.dropped} older messages, keeping ${formatTokens(trimmed.keptTokens)}`,
				);
			} else {
				input.recordLog(
					"compact",
					`${familyKey}: reached ${estimate} of ${tightest.threshold} tokens; trim dropped ${trimmed.dropped} older messages, keeping ${formatTokens(trimmed.keptTokens)}`,
				);
			}
			recordCut(trimmed);
			return true;
		}

		const fitted = rollMessages(event.messages, keep, hardCeiling);
		if (!fitted) return false;
		if (!fitted.emergency && fitted.keptTokens < keep) return false;
		event.messages = fitted.messages;
		if (fitted.emergency) {
			input.recordLog(
				"compact",
				`${familyKey}: reached ${estimate} of ${tightest.threshold} tokens; emergency (hard window) rolling dropped ${fitted.dropped} older messages, keeping ${formatTokens(fitted.keptTokens)}`,
			);
		} else {
			input.recordLog(
				"compact",
				`${familyKey}: reached ${estimate} of ${tightest.threshold} tokens; rolling dropped ${fitted.dropped} older messages, keeping ${formatTokens(fitted.keptTokens)}`,
			);
		}
		recordCut(fitted);
		return true;
	};
}
