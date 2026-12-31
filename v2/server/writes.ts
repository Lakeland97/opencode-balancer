import type { Database } from "bun:sqlite";
import type { Context } from "@opencode/plugin/promise/plugin";
import {
	clearAccountPark,
	getAccount,
	moveAccount,
	orderedAccounts,
	setAccountEnabled,
	setAccountFreeOnly,
	useAccount,
} from "../core/accounts";
import {
	addTarget,
	adoptTarget,
	createChain,
	removeTarget,
	resetRow,
	rowByKey,
	shiftTarget,
	shiftTargetTo,
} from "./chain-actions";
import { invalidateCatalog, loadCatalog } from "./connectors";
import { forgetRoutingMemory } from "./hooks";
import { recordLog } from "./log";
import type { WriteResult } from "./settings";
import { clearUsePin, usePinFor, writeUsePin } from "./use-pin";

type Pair = { providerID: string; alias: string };
/** A `use` write's result, with whether the credential is now the pending pick. */
export type UseWriteResult = WriteResult & { pending: boolean };
/** A chain target is named by provider and model; a credential pair is not its key. */
type TargetRef = { providerID: string; modelID?: string };

/**
 * Account writes shared by the RPC handlers and the command parser. The side
 * effects are the point: a command that disables a credential has to drop the
 * same routing memory and write the same config line as the panel's switch.
 */
export function writeSetEnabled(
	db: Database,
	input: Pair & { enabled: boolean },
): WriteResult {
	const { providerID, alias, enabled } = input;
	setAccountEnabled(db, providerID, alias, enabled);
	forgetRoutingMemory(db);
	recordLog(
		"config",
		`${providerID}/${alias} ${enabled ? "enabled" : "disabled"}`,
	);
	return {
		message: `${providerID}/${alias} ${enabled ? "enabled" : "disabled"}.`,
		ok: true,
	};
}

export function writeSetFreeOnly(
	db: Database,
	input: Pair & { enabled: boolean },
): WriteResult {
	const { providerID, alias, enabled } = input;
	setAccountFreeOnly(db, providerID, alias, enabled);
	// Which models a credential may serve just changed, so a catalogue built
	// under the old rule is stale.
	invalidateCatalog();
	forgetRoutingMemory(db);
	recordLog(
		"config",
		`${providerID}/${alias} ${enabled ? "free models only" : "paid models too"}`,
	);
	return {
		message: `${providerID}/${alias} uses ${enabled ? "free models only" : "paid models too"}.`,
		ok: true,
	};
}

export function writeUse(db: Database, input: Pair): UseWriteResult {
	const { providerID, alias } = input;
	const account = getAccount(db, providerID, alias);
	if (!account) {
		return {
			message: `No credential ${providerID}/${alias}.`,
			ok: false,
			pending: false,
		};
	}
	// Activating the credential that already holds the live pin clears the pick:
	// `use` is a toggle, and only an exact provider and alias match counts.
	const pin = usePinFor(db);
	if (pin?.providerID === account.providerID && pin.alias === account.alias) {
		clearUsePin(db);
		recordLog(
			"config",
			`cleared pending pick ${account.providerID}/${account.alias}`,
		);
		return {
			message: `Cleared the pending pick for ${account.providerID}/${account.alias}.`,
			ok: true,
			pending: false,
		};
	}
	// Picking a credential is how its provider is told to serve with it: the row
	// moves ahead of that provider's other credentials, and the stored alias
	// names it. Routing reads the order, so the two agree.
	useAccount(db, providerID, alias);
	// It is also the retry a park was waiting for, so a parked credential becomes
	// eligible again and the next call actually goes there.
	clearAccountPark(db, account.providerID, account.alias);
	// Picking a switched-off credential is a statement that it should send: a
	// pick that leaves it disabled is a pick that quietly cannot happen.
	if (account.disabled) setAccountEnabled(db, providerID, account.alias, true);
	// The pick takes effect now, not after this session's next answer: the trail
	// and the pin are dropped so the next request derives its route from the
	// order the pick just changed. The window restarts by construction — the new
	// trail begins at the current time.
	forgetRoutingMemory(db);
	writeUsePin(db, providerID, account.alias);
	recordLog("config", `serving with ${providerID}/${account.alias}`);
	return {
		message: `Serving with ${providerID}/${account.alias}.`,
		ok: true,
		pending: true,
	};
}

/**
 * A pick, with authority over the row it names.
 *
 * A credential is picked per provider, and the provider may offer several
 * models. Every row that holds it heads there, and a row that does not hold it
 * gains it: the alternative is a pick the router cannot spend, which is exactly
 * what "I clicked use and nothing happened" was. Adoption records the provider
 * as a target of the row so the row's panel shows it too, whatever package that
 * provider's model speaks; only a provider that offers nothing like this model
 * is refused in words rather than stored and failed later.
 *
 * The pick itself is still one-shot and per provider; this only makes sure the
 * provider can answer for the rows that ask.
 */
export async function writeUseWithAuthority(
	ctx: Context,
	db: Database,
	input: Pair,
): Promise<UseWriteResult> {
	const use = writeUse(db, input);
	if (!use.ok || !use.pending) return use;
	const { providerID, alias } = input;
	// Routing reads the catalogue, and adopting writes a chain, so the list is
	// read again after each row gains a target.
	invalidateCatalog();
	let catalog: Awaited<ReturnType<typeof loadCatalog>>;
	try {
		catalog = await loadCatalog(ctx, db);
	} catch (error) {
		// A catalogue that will not build is the host's to report; the pick was
		// already written and must not be lost to it.
		recordLog(
			"error",
			`${providerID}/${alias} picked; rows not read: ${
				error instanceof Error ? error.message : String(error)
			}`,
		);
		return use;
	}
	const isRow = (family: {
		key: string;
		targets: readonly { providerID: string }[];
	}) =>
		family.key !== providerID &&
		family.targets.some((target) => target.providerID === providerID);
	const adopted = catalog.families.filter(isRow).map((family) => family.key);
	let refusal = "";
	for (const family of catalog.families) {
		if (isRow(family)) continue;
		const result = await adoptTarget(ctx, db, family, providerID);
		if (result.ok && result.adopted) adopted.push(family.key);
		else if (!result.ok) refusal ||= result.message;
	}
	if (adopted.length === 0) {
		// No row names this provider. No request can ever spend the pin written
		// by `writeUse`, so leaving it would keep the credential reading
		// `pending` forever; the authority step is where the rows are known, so
		// it clears the pick back out.
		const held = catalog.families.some((family) =>
			family.targets.some((target) => target.providerID === providerID),
		);
		if (!held) {
			clearUsePin(db);
			return {
				message: `${providerID}/${alias} cannot be pending: ${
					refusal || `${providerID} offers no model this balancer can send.`
				}`,
				ok: true,
				pending: false,
			};
		}
		return {
			...use,
			message: refusal
				? `${use.message} ${refusal}`
				: `${use.message} ${providerID} offers no model this balancer can send.`,
		};
	}
	recordLog("config", `${providerID}/${alias} heads ${adopted.length} rows`);
	return use;
}

export function writeMove(
	db: Database,
	input: Pair & { direction?: "up" | "down"; to?: number },
): WriteResult {
	const { providerID, alias, to, direction } = input;
	const all = orderedAccounts(db);
	const from = all.findIndex(
		(account) => account.providerID === providerID && account.alias === alias,
	);
	if (from === -1) {
		return {
			message: `No credential ${providerID}/${alias}.`,
			ok: false,
		};
	}
	// A drag names the slot it landed on; the step controls name a direction.
	if (typeof to === "number") {
		const delta = Math.max(0, Math.min(to, all.length - 1)) - from;
		if (delta === 0) {
			return {
				message: `${providerID}/${alias} is already there.`,
				ok: true,
			};
		}
		moveAccount(db, providerID, alias, delta);
	} else {
		const step = direction === "up" ? -1 : 1;
		const target = from + step;
		if (target < 0 || target >= all.length) {
			return {
				message: `${providerID}/${alias} cannot move further ${direction}.`,
				ok: false,
			};
		}
		moveAccount(db, providerID, alias, step);
	}
	forgetRoutingMemory(db);
	return {
		message:
			typeof to === "number"
				? `Moved ${providerID}/${alias}.`
				: `Moved ${providerID}/${alias} ${direction}.`,
		ok: true,
	};
}

/**
 * Chain writes shared by the panel and the command parser. A chain edit changes
 * which provider serves, so a successful one drops the routing memory exactly
 * as the panel's own call does.
 */
export async function writeChainAdd(
	ctx: Context,
	db: Database,
	input: TargetRef & { key: string; modelID: string },
): Promise<WriteResult> {
	const { key, providerID, modelID } = input;
	const family = await rowByKey(ctx, db, key);
	if (!family) return { message: `No row named ${key}.`, ok: false };
	const result = await addTarget(ctx, db, family, providerID, modelID);
	if (result.ok) forgetRoutingMemory(db);
	return result;
}

export async function writeChainCreate(
	ctx: Context,
	db: Database,
	input: TargetRef & { modelID: string },
): Promise<WriteResult & { key: string }> {
	const result = await createChain(ctx, db, input.providerID, input.modelID);
	if (result.ok) forgetRoutingMemory(db);
	// The caller needs the row's key to address it next; a refusal has none.
	return { ...result, key: result.key ?? "" };
}

export async function writeChainMove(
	ctx: Context,
	db: Database,
	input: TargetRef & { key: string; direction?: "up" | "down"; to?: number },
): Promise<WriteResult> {
	const { key, providerID, to, direction } = input;
	const modelID = input.modelID?.trim() || undefined;
	const family = await rowByKey(ctx, db, key);
	if (!family) return { message: `No row named ${key}.`, ok: false };
	// A drag names the slot it landed on; the step controls name a direction.
	const result =
		typeof to === "number"
			? shiftTargetTo(db, family, providerID, to, modelID)
			: shiftTarget(db, family, providerID, direction ?? "down", modelID);
	if (result.ok) forgetRoutingMemory(db);
	return result;
}

export async function writeChainRemove(
	ctx: Context,
	db: Database,
	input: TargetRef & { key: string },
): Promise<WriteResult> {
	const { key, providerID } = input;
	const modelID = input.modelID?.trim() || undefined;
	const family = await rowByKey(ctx, db, key);
	if (!family) return { message: `No row named ${key}.`, ok: false };
	const result = removeTarget(db, family, providerID, modelID);
	if (result.ok) forgetRoutingMemory(db);
	return result;
}

export async function writeChainReset(
	ctx: Context,
	db: Database,
	key: string,
): Promise<WriteResult> {
	const family = await rowByKey(ctx, db, key);
	if (!family) return { message: `No row named ${key}.`, ok: false };
	const existed = resetRow(db, family);
	if (existed) forgetRoutingMemory(db);
	return {
		message: existed
			? `${key} is back to automatic order.`
			: `${key} was already automatic.`,
		ok: true,
	};
}
