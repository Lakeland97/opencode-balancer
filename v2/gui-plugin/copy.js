// The panel's English copy, shared by the old GUI, the TUI and command output.
// Kept inside the GUI plugin folder because relative requires must stay inside
// the folder the host loads.
const copy = Object.freeze({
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
});

function t(key) {
	return copy[key] !== undefined ? copy[key] : key;
}

/** Any value as one of the four modes, defaulting to dynamic consensus. */
function normalizeUnknownWindowMode(mode) {
	return mode === "largest" || mode === "smallest" || mode === "manual"
		? mode
		: "auto";
}

/** The label for a stored mode; anything unknown reads as dynamic consensus. */
function unknownWindowModeLabel(mode) {
	if (mode === "largest") return copy.unknownWindowLargest;
	if (mode === "smallest") return copy.unknownWindowSmallest;
	if (mode === "manual") return copy.unknownWindowManual;
	return copy.unknownWindowAuto;
}

/** The four picker options, shared by the GUI and TUI. */
function unknownWindowModeOptions() {
	return [
		{ label: copy.unknownWindowAuto, value: "auto" },
		{ label: copy.unknownWindowLargest, value: "largest" },
		{ label: copy.unknownWindowSmallest, value: "smallest" },
		{ label: copy.unknownWindowManual, value: "manual" },
	];
}

module.exports = {
	copy,
	normalizeUnknownWindowMode,
	t,
	unknownWindowModeLabel,
	unknownWindowModeOptions,
};
