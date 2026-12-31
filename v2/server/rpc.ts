import type { Database } from "bun:sqlite";
import type { Context } from "@opencode/plugin/promise/plugin";
import { copy } from "../copy";
import {
	listAccounts,
	mostRecentlyUsed,
	orderedAccounts,
	readLimitedReason,
	readLimitedUntil,
} from "../core/accounts";
import {
	readActiveTurnTrim,
	readBuffer,
	readBufferEnforcement,
	readContextKeep,
	readContextMode,
	readLimit,
	readToolResultCollapse,
	readUnknownWindowMode,
	readUnknownWindowSize,
} from "../core/context";
import { getBalancingEnabled } from "../core/priority";
import { getRebalanceAuto, readRebalance } from "../core/rebalance";
import { Balancer } from "../rpc";
import { listChainRows, routableModelsFor } from "./chain-actions";
import { writeCheckEvery, writeCheckEveryAuto } from "./check-every";
import { nextCheckAt } from "./hooks";
import { clearLog, readLog } from "./log";
import { servedEntries } from "./route-memory";
import {
	writeActiveTurnTrim,
	writeBalancing,
	writeBufferEnforcement,
	writeContextBuffer,
	writeContextKeep,
	writeContextLimit,
	writeContextMode,
	writeModelLimit,
	writeToolResultCollapse,
	writeUnknownWindowMode,
	writeUnknownWindowSize,
} from "./settings";
import { usePinFor } from "./use-pin";
import {
	writeChainAdd,
	writeChainCreate,
	writeChainMove,
	writeChainRemove,
	writeChainReset,
	writeMove,
	writeSetEnabled,
	writeSetFreeOnly,
	writeUseWithAuthority,
} from "./writes";

type Pair = { providerID: string; alias: string };

/**
 * Typed RPC surface so clients (a GUI part, the TUI, or any SDK client) can
 * manage accounts without parsing command output.
 */
export async function registerBalancerRpc({
	ctx,
	db,
}: {
	ctx: Context;
	db: Database;
}) {
	const registration = await ctx.rpc.register(Balancer, {
		chainAdd: async (input) => {
			const { key, providerID, modelID } = input as {
				key: string;
				providerID: string;
				modelID: string;
			};
			return writeChainAdd(ctx, db, { key, modelID, providerID });
		},

		chainCreate: async (input) => {
			const { providerID, modelID } = input as {
				providerID: string;
				modelID: string;
			};
			return writeChainCreate(ctx, db, { modelID, providerID });
		},

		chainModels: async (input) => {
			const { providerID } = input as {
				providerID: string;
				// Accepted for older clients; every package is listed now.
				package?: string;
			};
			// The declared host rows merged with the catalog's family routes for
			// this provider (remote/declared-only catalogue rows included), so a
			// provider with no `ctx.model.list()` row still offers its models.
			const candidates = await routableModelsFor(ctx, db, providerID);
			const seen = new Set<string>();
			const models: Array<{ modelID: string; name: string }> = [];
			for (const model of candidates) {
				if (seen.has(model.modelID)) continue;
				seen.add(model.modelID);
				models.push({ modelID: model.modelID, name: model.name });
			}
			return { models };
		},

		chainMove: async (input) => {
			const { key, providerID, modelID, to, direction } = input as {
				key: string;
				modelID?: string;
				providerID: string;
				direction?: "up" | "down";
				to?: number;
			};
			return writeChainMove(ctx, db, {
				direction,
				key,
				modelID,
				providerID,
				to,
			});
		},

		chainRemove: async (input) => {
			const { key, providerID, modelID } = input as {
				key: string;
				modelID?: string;
				providerID: string;
			};
			return writeChainRemove(ctx, db, { key, modelID, providerID });
		},

		chainReset: async (input) => {
			const { key } = input as { key: string };
			return writeChainReset(ctx, db, key);
		},

		chains: async () => ({
			rows: await listChainRows(ctx, db),
		}),

		clearLog: async () => {
			clearLog();
			return { message: "Cleared the log.", ok: true };
		},

		contextBuffer: async () => ({
			enforce: readBufferEnforcement(db),
			value: readBuffer(db) ?? "",
		}),

		contextLimit: async () => ({ value: readLimit(db) ?? "" }),

		// The context mode and the size the rolling window keeps, as typed; empty
		// means the built-in 15k. The keep is returned in every mode so turning
		// rolling on still says what it will keep; the panels hide it otherwise.
		contextMode: async () => ({
			activeTurnTrim: readActiveTurnTrim(db),
			keep: readContextKeep(db) ?? "",
			mode: readContextMode(db),
			toolResultCollapse: readToolResultCollapse(db),
		}),

		// Which rows are being served right now, and by what. Read from the same
		// notes the chain rows use, so the panel and this answer cannot disagree;
		// more than one row at once is normal when a model split across providers
		// after a limit.
		inUse: async () => {
			const rows = await listChainRows(ctx, db);
			const byKey = new Map(rows.map((row) => [row.key, row]));
			return {
				entries: servedEntries(db).map((entry) => ({
					agent: entry.agent ?? "",
					alias: entry.alias ?? "",
					applied: entry.applied ?? "",
					at: entry.at,
					familyKey: entry.familyKey,
					label: byKey.get(entry.familyKey)?.label ?? entry.familyKey,
					modelID: entry.modelID,
					providerID: entry.providerID,
					...(entry.sessionID ? { sessionID: entry.sessionID } : {}),
					variant: entry.variant ?? "",
					working: Boolean(entry.working),
				})),
			};
		},

		list: async (input) => {
			const { providerID } = (input ?? {}) as { providerID?: string };
			const accounts = providerID
				? listAccounts(db, providerID)
				: listAccounts(db);
			// Several credentials can be in use at once: each model row is served
			// by whichever target answered it, so two rows on two providers are
			// two credentials doing work. The global most-recent credential is
			// the fallback for a provider none of the row notes names.
			const used = mostRecentlyUsed(db);
			const serving = new Set(
				servedEntries(db).map(
					(entry) => `${entry.providerID}\u0000${entry.alias ?? ""}`,
				),
			);
			// The pick is shown from the click until a request is dispatched (and
			// consumes it), which is the immediate feedback the button promised.
			const pick = usePinFor(db);
			return {
				accounts: accounts.map((account) => {
					// A park is cleared by the next attempt, so any park at all
					// reads as limited: the account failed and has not been
					// tried since.
					const limited = account.rateLimitedUntil != null;
					return {
						// `active` is not "the provider's one pick": it means the
						// balancer can send to this credential at all — switched
						// on, and not sitting out a park. A provider with two
						// keys has two rows that say so, because that is the
						// question the panel is being asked.
						active: !account.disabled && !limited,
						alias: account.alias,
						disabled: account.disabled,
						failures: account.failures,
						inUse:
							!account.disabled &&
							(serving.has(`${account.providerID}\u0000${account.alias}`) ||
								(used?.providerID === account.providerID &&
									used.alias === account.alias)),
						lastUsedAt: account.lastUsedAt ?? 0,
						limited,
						limitedReason: limited
							? readLimitedReason(db, account.providerID, account.alias) ||
								// A park from before reasons were kept, or one the
								// host described with no words at all. Saying so is
								// better than a marker that explains nothing.
								copy.noReason
							: "",
						// When the provider said its own quota comes back, in
						// milliseconds, or 0 when it did not say. Evidence from the
						// endpoint, not this park's expiry: the marker is still
						// cleared by the next attempt rather than by this clock.
						limitedUntil: limited
							? (readLimitedUntil(db, account.providerID, account.alias) ?? 0)
							: 0,
						pending:
							!account.disabled &&
							pick?.providerID === account.providerID &&
							pick?.alias === account.alias,
						providerID: account.providerID,
					};
				}),
			};
		},

		log: async () => ({ entries: readLog() }),

		move: async (input) => {
			const { providerID, alias, to, direction } = input as {
				providerID: string;
				alias: string;
				direction?: "up" | "down";
				to?: number;
			};
			return writeMove(db, { alias, direction, providerID, to });
		},

		priority: async () => {
			// The panel's client cannot always reach the provider catalogue, and
			// a missing display name must not cost the whole list.
			const names = new Map<string, string>();
			try {
				const providers = await ctx.provider.list();
				for (const provider of providers.data) {
					names.set(provider.id, provider.name);
				}
			} catch {
				// Ids are the fallback.
			}
			// One entry per credential, in the balancer's order: the panel lists
			// these directly, and the credential — not the provider — is what the
			// order, the switches and the arrows act on.
			return {
				entries: orderedAccounts(db).map((account, position) => ({
					alias: account.alias,
					enabled: !account.disabled,
					freeOnly: account.freeOnly,
					name: names.get(account.providerID) ?? account.providerID,
					position,
					providerID: account.providerID,
				})),
			};
		},

		rebalance: async () => ({
			// Whether the periodic check of limited credentials runs at all, and
			// the interval it waits between checks. The interval is reported even
			// when the switch is off, so the field keeps showing what turning it
			// back on would restore.
			auto: getRebalanceAuto(db),
			// When the next check of limited credentials is due, in ms, or 0 when
			// nothing is counting down. The panel shows it as "(in 4h 12m)", which
			// is the question the field is actually asking.
			nextAt: nextCheckAt(db) ?? 0,
			// As typed, empty when it has never been set: the field's placeholder
			// then shows the built-in default rather than pretending it was typed.
			value: readRebalance(db) ?? "",
		}),

		setActiveTurnTrim: async (input) => {
			const { enabled } = input as { enabled: boolean };
			return writeActiveTurnTrim(db, enabled);
		},

		setBalancing: async (input) => {
			const { enabled } = input as { enabled: boolean };
			return writeBalancing(db, enabled);
		},

		setBufferEnforce: async (input) => {
			const { value } = input as { value: string };
			return writeBufferEnforcement(db, value);
		},

		setContextBuffer: async (input) => {
			const { value } = input as { value: string };
			return writeContextBuffer(db, value);
		},

		setContextKeep: async (input) => {
			const { value } = input as { value: string };
			return writeContextKeep(db, value);
		},

		setContextLimit: async (input) => {
			const { value } = input as { value: string };
			return writeContextLimit(db, value);
		},

		setContextMode: async (input) => {
			const { value } = input as { value: string };
			return writeContextMode(db, value);
		},

		setEnabled: async (input) => {
			const { providerID, alias, enabled } = input as {
				providerID: string;
				alias: string;
				enabled: boolean;
			};
			return writeSetEnabled(db, { alias, enabled, providerID });
		},

		setFreeOnly: async (input) => {
			const { providerID, alias, enabled } = input as {
				providerID: string;
				alias: string;
				enabled: boolean;
			};
			return writeSetFreeOnly(db, { alias, enabled, providerID });
		},

		setModelLimit: async (input) => {
			const { key, value } = input as { key: string; value: string };
			return writeModelLimit(db, key, value);
		},

		setRebalance: async (input) => {
			const { value } = input as { value: string };
			return writeCheckEvery(db, value);
		},

		setRebalanceAuto: async (input) => {
			const { enabled } = input as { enabled: boolean };
			return writeCheckEveryAuto(db, enabled);
		},

		setToolResultCollapse: async (input) => {
			const { enabled } = input as { enabled: boolean };
			return writeToolResultCollapse(db, enabled);
		},

		setUnknownWindowMode: async (input) => {
			const { mode } = input as { mode: string };
			return writeUnknownWindowMode(db, mode);
		},

		setUnknownWindowSize: async (input) => {
			const { value } = input as { value: string };
			return writeUnknownWindowSize(db, value);
		},

		status: async () => {
			const accounts = listAccounts(db);
			return {
				accounts: accounts.length,
				balancing: getBalancingEnabled(db),
				limited: accounts.filter((account) => account.rateLimitedUntil != null)
					.length,
				providers: new Set(accounts.map((account) => account.providerID)).size,
			};
		},

		unknownWindow: async () => ({
			mode: readUnknownWindowMode(db),
			value: readUnknownWindowSize(db) ?? "",
		}),

		use: async (input) => {
			const { providerID, alias } = input as Pair;
			return writeUseWithAuthority(ctx, db, { alias, providerID });
		},
	});

	return registration;
}
