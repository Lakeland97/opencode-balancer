import { createHash, randomBytes } from "node:crypto";
import {
	chmod,
	lstat,
	mkdir,
	open,
	readdir,
	readFile,
	rename,
	rmdir,
	unlink,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { estimateMessageTokens, type RollingMessage } from "../core/rolling";

/** What a successful save returns: payload metadata and the recovery path. */
export type SavedToolResult = { bytes: number; path: string; tokens: number };

export type ToolArtifactKind = "request" | "result";

export type ToolArtifactInput = {
	/** The matching tool-call id, required to identify a request artifact. */
	callID?: string;
	key: string;
	kind?: ToolArtifactKind;
	message: RollingMessage;
	sessionID: string;
};

export type ToolArtifactStore = {
	/** Deterministic recovery path, available before deciding whether to save. */
	pathFor(input: ToolArtifactInput): string;
	save(input: ToolArtifactInput): Promise<SavedToolResult | { error: string }>;
};

const DEFAULT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_SWEEP_INTERVAL_MS = 10 * 60 * 1000;
const INVALID_EXISTING = "existing artifact is unreadable or invalid";

function sha256Hex(value: string): string {
	return createHash("sha256").update(value).digest("hex");
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorMessage(error: unknown): string {
	// Keep filesystem paths out of logs and messages; the code says what failed.
	if (
		typeof error === "object" &&
		error !== null &&
		"code" in error &&
		typeof (error as { code?: unknown }).code === "string"
	) {
		return `artifact store error (${(error as { code: string }).code})`;
	}
	return "artifact store error";
}

function payloadMetadata(message: unknown): { bytes: number; tokens: number } {
	const serialized = JSON.stringify(message) ?? "null";
	return {
		bytes: Buffer.byteLength(serialized),
		tokens: estimateMessageTokens(message),
	};
}

function envelopeFields(
	message: RollingMessage,
	kind: ToolArtifactKind,
	callID: string | undefined,
): {
	callID: string;
	messageID: string;
	tool: string;
} {
	const record = isObjectRecord(message) ? message : {};
	const messageID = typeof record.id === "string" ? record.id : "";
	const content = Array.isArray(record.content) ? record.content : [];
	let part: Record<string, unknown> = {};
	if (kind === "request") {
		part =
			content.find(
				(entry): entry is Record<string, unknown> =>
					isObjectRecord(entry) &&
					entry.type === "tool-call" &&
					typeof entry.id === "string" &&
					entry.id !== "" &&
					(callID === undefined || entry.id === callID),
			) ?? {};
	} else {
		part = isObjectRecord(content[0]) ? content[0] : {};
	}
	return {
		callID: typeof part.id === "string" ? part.id : "",
		messageID,
		tool: typeof part.name === "string" ? part.name : "",
	};
}

function artifactFileName(input: ToolArtifactInput): string {
	const serialized = JSON.stringify(input.message) ?? "null";
	const kind = input.kind ?? "result";
	if (kind === "request") {
		const digest = sha256Hex(
			`${input.key}\u0000${input.callID ?? ""}\u0000${sha256Hex(serialized)}`,
		).slice(0, 32);
		return `${digest}.request.json`;
	}
	return `${sha256Hex(`${input.key}\u0000${sha256Hex(serialized)}`).slice(0, 32)}.json`;
}

function sessionDirFor(root: string, sessionID: string): string {
	return join(root, sha256Hex(sessionID).slice(0, 32));
}

function validExistingEnvelope(
	raw: string,
	expected: {
		callID?: string;
		key: string;
		kind: ToolArtifactKind;
		messageID: string;
		sessionID: string;
	},
): { bytes: number; tokens: number } | undefined {
	let envelope: unknown;
	try {
		envelope = JSON.parse(raw);
	} catch {
		return undefined;
	}
	if (!isObjectRecord(envelope)) return undefined;
	if (envelope.version !== 1) return undefined;
	if (envelope.sessionID !== expected.sessionID) return undefined;
	if (envelope.key !== expected.key) return undefined;
	if (envelope.messageID !== expected.messageID) return undefined;
	if (expected.kind === "request") {
		if (envelope.kind !== "request") return undefined;
		if (expected.callID !== undefined && envelope.callID !== expected.callID) {
			return undefined;
		}
	} else if (envelope.kind !== undefined) {
		return undefined;
	}
	if (!isObjectRecord(envelope.message)) return undefined;
	let recomputed: { bytes: number; tokens: number };
	try {
		recomputed = payloadMetadata(envelope.message);
	} catch {
		return undefined;
	}
	if (
		typeof envelope.bytes !== "number" ||
		!Number.isFinite(envelope.bytes) ||
		envelope.bytes !== recomputed.bytes
	) {
		return undefined;
	}
	if (
		typeof envelope.estimatedTokens !== "number" ||
		!Number.isFinite(envelope.estimatedTokens) ||
		envelope.estimatedTokens !== recomputed.tokens
	) {
		return undefined;
	}
	return { bytes: recomputed.bytes, tokens: recomputed.tokens };
}

/**
 * Recoverable per-session tool-result artifacts under the OS temp directory.
 * Files are content-addressed, written atomically with owner-only modes, and
 * old files are swept lazily. Invalid existing files are never overwritten and
 * always report an error so a stub can never point at unrecoverable data.
 */
export function createToolArtifactStore(options?: {
	now?: () => number;
	retentionMs?: number;
	root?: string;
	sweepIntervalMs?: number;
}): ToolArtifactStore {
	const now = options?.now ?? Date.now;
	const retentionMs = options?.retentionMs ?? DEFAULT_RETENTION_MS;
	const sweepIntervalMs = options?.sweepIntervalMs ?? DEFAULT_SWEEP_INTERVAL_MS;
	const root =
		options?.root ?? join(tmpdir(), "opencode-balancer", "tool-results");
	let lastSweep: number | undefined;

	const sweep = async (current: number): Promise<void> => {
		const cutoff = current - retentionMs;
		const entries = await readdir(root, { withFileTypes: true }).catch(
			() => undefined,
		);
		if (!entries) return;
		for (const entry of entries) {
			// Never follow symlinks out of the root; only real directories are swept.
			if (!entry.isDirectory()) continue;
			const dirPath = join(root, entry.name);
			const files = await readdir(dirPath, { withFileTypes: true }).catch(
				() => undefined,
			);
			if (!files) continue;
			for (const file of files) {
				if (!file.isFile()) continue;
				const filePath = join(dirPath, file.name);
				try {
					const info = await lstat(filePath);
					if (info.isFile() && info.mtimeMs < cutoff) {
						await unlink(filePath);
					}
				} catch {
					// A concurrent removal or unreadable entry is ignored.
				}
			}
			try {
				const remaining = await readdir(dirPath);
				if (remaining.length === 0) await rmdir(dirPath);
			} catch {
				// A non-empty or concurrently changing directory stays.
			}
		}
	};

	const maybeSweep = async (current: number): Promise<void> => {
		if (lastSweep !== undefined && current - lastSweep < sweepIntervalMs) {
			return;
		}
		lastSweep = current;
		try {
			await sweep(current);
		} catch {
			// Retention is best effort; a sweep failure never fails a save.
		}
	};

	return {
		pathFor(input) {
			return join(
				sessionDirFor(root, input.sessionID),
				artifactFileName(input),
			);
		},
		async save(input) {
			const savedAt = now();
			await maybeSweep(savedAt);

			const kind = input.kind ?? "result";
			const sessionDir = sessionDirFor(root, input.sessionID);
			try {
				await mkdir(sessionDir, { mode: 0o700, recursive: true });
			} catch (error) {
				return { error: errorMessage(error) };
			}
			try {
				await chmod(sessionDir, 0o700);
			} catch {
				// Best effort on an existing directory; a failed chmod does not fail.
			}

			const { bytes, tokens } = payloadMetadata(input.message);
			const fileName = artifactFileName(input);
			const finalPath = join(sessionDir, fileName);
			const fields = envelopeFields(input.message, kind, input.callID);

			let existing: string | undefined;
			try {
				existing = await readFile(finalPath, "utf8");
			} catch (error) {
				if ((error as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") {
					return { error: errorMessage(error) };
				}
			}
			if (existing !== undefined) {
				const valid = validExistingEnvelope(existing, {
					callID:
						kind === "request" ? (input.callID ?? fields.callID) : undefined,
					key: input.key,
					kind,
					messageID: fields.messageID,
					sessionID: input.sessionID,
				});
				if (!valid) return { error: INVALID_EXISTING };
				return { bytes: valid.bytes, path: finalPath, tokens: valid.tokens };
			}

			const envelope = {
				bytes,
				callID: fields.callID,
				estimatedTokens: tokens,
				key: input.key,
				message: input.message,
				messageID: fields.messageID,
				savedAt,
				sessionID: input.sessionID,
				tool: fields.tool,
				version: 1,
				...(kind === "request" ? { kind: "request" } : {}),
			};
			const tempPath = join(
				sessionDir,
				`.${fileName}.tmp-${process.pid}-${randomBytes(8).toString("hex")}`,
			);
			let handle: Awaited<ReturnType<typeof open>> | undefined;
			try {
				handle = await open(tempPath, "wx", 0o600);
				await handle.writeFile(JSON.stringify(envelope, null, 2), "utf8");
				await handle.close();
				handle = undefined;
				await rename(tempPath, finalPath);
			} catch (error) {
				if (handle) {
					try {
						await handle.close();
					} catch {
						// Ignore a close failure on the failed write.
					}
				}
				try {
					await unlink(tempPath);
				} catch {
					// The temp file may not exist or already be renamed.
				}
				return { error: errorMessage(error) };
			}
			return { bytes, path: finalPath, tokens };
		},
	};
}
