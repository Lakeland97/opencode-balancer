/**
 * The panel's English copy, shared by the GUI, the TUI and command output.
 *
 * The GUI still calls `ctx.t(...)`; this object is its `en` table. The TUI has
 * no translator in its context, and commands are plain text, so both read the
 * same values directly. One source of words keeps the three surfaces from
 * drifting.
 */
export const copy = {
	active: "active",
	activeTurnTrim: "active-turn trim",
	addTarget: "add target",
	always: "always",
	apply: "apply",
	assumedFrom: "assumed from",
	at: "at",
	automatic: "automatic",
	balancing: "balancing",
	buffer: "buffer",
	builtIn: "built-in",
	cancel: "cancel",
	checkEvery: "check every",
	clear: "clear",
	collapse: "collapse all",
	compact: "compact",
	contextLimit: "context limit",
	contextMode: "context mode",
	custom: "custom",
	cut: "cut",
	defaultValue: "default",
	diagnostics: "diagnostics",
	enforce: "enforce",
	expand: "expand all",
	free: "free",
	globalShare: "global",
	inUse: "in use",
	keep: "keep",
	lastTried: "last tried",
	limit: "limit",
	limited: "limited",
	logEmpty: "nothing yet",
	manual: "manual",
	models: "models",
	moving: "moving",
	necessary: "when necessary",
	newChain: "new chain",
	noChains: "No chains.",
	noProviders: "no providers saved",
	noReason: "no reason was recorded for this park",
	notReadYet: "not read yet",
	off: "off",
	on: "on",
	open: "Open Balancer",
	openSession: "Open a session first.",
	pending: "pending",
	pickProvider: "pick a provider first",
	provider: "provider",
	providers: "providers",
	refresh: "refresh",
	reset: "reset",
	resets: "resets",
	rolling: "rolling",
	title: "Balancer",
	toolResultCollapse: "collapse tool results",
	trim: "trim to limit",
	unknownWindow: "unpublished window",
	unknownWindowAuto: "dynamic (auto)",
	unknownWindowLargest: "borrow largest published",
	unknownWindowManual: "custom",
	unknownWindowMode: "unpublished window",
	unknownWindowSize: "custom size",
	unknownWindowSmallest: "borrow smallest published",
	unset: "unset",
	use: "use",
	values: "values",
	version: "version",
} as const;

export type CopyKey = keyof typeof copy;

/** The four stored unknown-window modes, in the order the pickers show them. */
export type UnknownWindowModeValue = "auto" | "largest" | "smallest" | "manual";

/** Any value as one of the four modes, defaulting to dynamic consensus. */
export function normalizeUnknownWindowMode(
	mode: unknown,
): UnknownWindowModeValue {
	return mode === "largest" || mode === "smallest" || mode === "manual"
		? mode
		: "auto";
}

/** The label for a stored mode; anything unknown reads as dynamic consensus. */
export function unknownWindowModeLabel(mode: unknown): string {
	if (mode === "largest") return copy.unknownWindowLargest;
	if (mode === "smallest") return copy.unknownWindowSmallest;
	if (mode === "manual") return copy.unknownWindowManual;
	return copy.unknownWindowAuto;
}

/** The four picker options, shared by the GUI and TUI. */
export function unknownWindowModeOptions(): {
	label: string;
	value: UnknownWindowModeValue;
}[] {
	return [
		{ label: copy.unknownWindowAuto, value: "auto" },
		{ label: copy.unknownWindowLargest, value: "largest" },
		{ label: copy.unknownWindowSmallest, value: "smallest" },
		{ label: copy.unknownWindowManual, value: "manual" },
	];
}
