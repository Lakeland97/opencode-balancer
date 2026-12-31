const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");
const {
	mergeChainGroups,
	mergeChainRows,
	matchingTarget,
	targetRowKey,
	targetRowLabel,
} = require("./chain-view.js");

// Copy and readout helpers live beside this file so relative requires stay
// inside the plugin folder.
const {
	normalizeUnknownWindowMode,
	t,
	unknownWindowModeLabel,
	unknownWindowModeOptions,
} = require("./copy.js");
const {
	MAX_PERCENT,
	bufferTokens,
	contextKeepTokens,
	cutFor,
	formatTokens,
	unknownWindowTokens,
} = require("./context.js");
const { credentialDetail, routeMarkers, useAction } = require("./format.js");
const { groupByBrand } = require("./models.js");
const {
	DEFAULT_REBALANCE_MS,
	formatDuration,
	formatRemaining,
} = require("./rebalance.js");

const BUILD = "1.0.0";
const PANEL_ID = "accounts";
const TAB_INSTANCE = "accounts";
const POLL_MS = 2000;
const RPC_ID = "balancer";
const TITLE = t("title");

/** A failure the RPC layer raised: not everything it throws is an Error. */
function describe(error) {
	if (error instanceof Error) return error.message;
	if (typeof error === "string") return error;
	try {
		return JSON.stringify(error);
	} catch {
		return String(error);
	}
}

/** Model pickers read alphabetically, by the name the picker shows. */
function sortByName(models) {
	return models.slice().sort((a, b) =>
		(a.name || "").localeCompare(b.name || "", undefined, {
			sensitivity: "base",
		}),
	);
}

/**
 * Whether two provider reads are the same list.
 *
 * The panel polls this list every couple of seconds so a credential imported or
 * rotated while it is open shows up without a click. Re-rendering an unchanged
 * list would restart every row on the poll, so the poll only writes when
 * something actually differs.
 */
function sameProviders(left, right) {
	if (left.length !== right.length) return false;
	return left.every((entry, index) => {
		const other = right[index];
		return (
			other !== undefined &&
			entry.alias === other.alias &&
			entry.enabled === other.enabled &&
			entry.freeOnly === other.freeOnly &&
			entry.name === other.name &&
			entry.position === other.position &&
			entry.providerID === other.providerID
		);
	});
}

module.exports = plugin.defineWindow((ctx) => {
	const I18n = ctx.GetService("I18n");
	const Layout = ctx.GetService("Layout");
	const Sessions = ctx.GetService("Sessions");
	const Server = ctx.GetService("Server");
	const Composer = ctx.GetService("Composer");

	const changed = ctx.CreateSignal();
	let disposed = false;

	const state = {
		accounts: [],
		activeTurnTrim: false,
		adding: "",
		addModels: [],
		addProvider: "",
		balancing: false,
		buffer: "",
		bufferEnforce: "always",
		chains: [],
		clock: Date.now(),
		collapsed: {},
		collapsedGroups: {},
		contextKeep: "",
		contextMode: "compact",
		createModels: [],
		createProvider: "",
		creating: false,
		diagOpen: false,
		firstRender: false,
		globalLimit: "",
		inUse: [],
		lastGroups: [],
		lastRefreshed: 0,
		logEntries: [],
		message: "",
		modelsOpen: false,
		openId: "",
		openNote: "",
		providers: [],
		rebalance: "",
		rebalanceAuto: true,
		rebalanceNextAt: 0,
		toolResultCollapse: false,
		unknownWindowMode: "auto",
		unknownWindowSize: "",
		visibleAt: 0,
		wasActive: false,
	};

	const editors = {
		buffer: ctx.CreateEditor(""),
		keep: ctx.CreateEditor(""),
		limit: ctx.CreateEditor(""),
		rebalance: ctx.CreateEditor(""),
		unknownSize: ctx.CreateEditor(""),
	};
	const limitEditors = new Map();
	let syncing = false;

	function fire() {
		if (!disposed) changed.Fire();
	}

	for (const editor of Object.values(editors)) {
		editor.Changed.Connect(() => {
			if (!syncing) fire();
		});
	}

	// A request to the balancer RPC. `Server.RpcAsync` wraps the input for the
	// `/api/rpc/<rpcId>/<method>` wire and returns the parsed response; the
	// method's own result is under `output`.
	function unwrap(res) {
		if (!res || typeof res !== "object") {
			throw new Error("The balancer did not answer.");
		}
		if (!res.ok) {
			const json = res.json;
			const message =
				res.error ||
				(json && (json.message || json.error)) ||
				res.text ||
				`Request failed (${res.status || 0})`;
			throw new Error(
				typeof message === "string" ? message : describe(message),
			);
		}
		const json = res.json;
		if (json && typeof json === "object") {
			if (json.output !== undefined) return json.output;
			if (json.data && json.data.output !== undefined) return json.data.output;
			return json;
		}
		if (typeof res.text === "string" && res.text !== "") {
			try {
				const parsed = JSON.parse(res.text);
				if (parsed && parsed.output !== undefined) return parsed.output;
				return parsed;
			} catch {
				// Fall through to undefined when the body is not JSON.
			}
		}
		return undefined;
	}

	async function call(method, input) {
		const res = await Server.RpcAsync(RPC_ID, method, input || {});
		return unwrap(res);
	}

	function setEditor(editor, value) {
		const next = value === undefined || value === null ? "" : String(value);
		if (editor.Text() !== next) editor.SetText(next);
	}

	function editorForLimit(chain) {
		let rec = limitEditors.get(chain.key);
		if (rec === undefined) {
			const editor = ctx.CreateEditor(chain.limit || "");
			rec = { dirty: false, editor, server: chain.limit || "" };
			editor.Changed.Connect(() => {
				if (!syncing) rec.dirty = true;
			});
			editor.Submitted.Connect(() => commitModelLimit(chain.key));
			editor.FocusChanged.Connect((focused) => {
				if (!focused) commitModelLimit(chain.key);
			});
			limitEditors.set(chain.key, rec);
		}
		return rec;
	}

	function syncEditorsFromState() {
		const previous = syncing;
		syncing = true;
		try {
			setEditor(editors.limit, state.globalLimit);
			setEditor(editors.buffer, state.buffer);
			setEditor(editors.keep, state.contextKeep);
			setEditor(editors.rebalance, state.rebalance);
			setEditor(editors.unknownSize, state.unknownWindowSize);
			for (const chain of state.chains) {
				const rec = editorForLimit(chain);
				rec.server = chain.limit || "";
				rec.dirty = false;
				setEditor(rec.editor, rec.server);
			}
		} finally {
			syncing = previous;
		}
	}

	// A poll that sees a limit changed elsewhere updates the field unless the
	// user has typed in it since the last read.
	function reconcileLimitEditors() {
		const previous = syncing;
		syncing = true;
		try {
			for (const chain of state.chains) {
				const rec = editorForLimit(chain);
				const server = chain.limit || "";
				if (server !== rec.server) {
					rec.server = server;
					if (!rec.dirty && !rec.editor.Focused()) {
						setEditor(rec.editor, server);
					}
				}
			}
		} finally {
			syncing = previous;
		}
	}

	function mergeChains(rows) {
		state.chains = mergeChainRows(state.chains, rows);
	}

	function visibleChains() {
		return state.chains
			.filter((chain) => chain.stored || chain.targets.length > 1)
			.sort((a, b) =>
				a.label.localeCompare(b.label, undefined, { sensitivity: "base" }),
			);
	}

	function groupedChains(visible) {
		state.lastGroups = mergeChainGroups(
			state.lastGroups,
			groupByBrand(visible),
		);
		return state.lastGroups;
	}

	function providerEntries() {
		return state.providers.map((entry) => ({
			account: state.accounts.find(
				(account) =>
					account.providerID === entry.providerID &&
					account.alias === entry.alias,
			),
			entry,
		}));
	}

	function addableProviders() {
		const seen = new Set();
		const providers = [];
		for (const entry of state.providers) {
			if (seen.has(entry.providerID)) continue;
			seen.add(entry.providerID);
			providers.push(entry);
		}
		return providers;
	}

	function currentRowContext(props) {
		let model = null;
		if (Composer && typeof Composer.Model === "function") {
			const live = Composer.Model();
			if (live) {
				model = { modelId: live.modelId, providerId: live.providerId };
			}
		}
		if (!model && props && props.sessionId) {
			const session = Sessions.Get(props.sessionId);
			if (session?.modelId && session.providerId === "balancer") {
				model = {
					modelId: session.modelId,
					providerId: session.providerId,
				};
			}
		}
		if (model?.providerId !== "balancer") return undefined;
		const row = state.chains.find((chain) => chain.key === model.modelId);
		if (!row) return undefined;
		const rowEntries = state.inUse.filter(
			(entry) => entry.familyKey === row.key,
		);
		const sessionId = props?.sessionId;
		const serving =
			(sessionId
				? rowEntries.find((entry) => entry.sessionID === sessionId)
				: undefined) ?? rowEntries[0];
		const target = serving
			? matchingTarget(row.targets, serving.providerID, serving.modelID)
			: undefined;
		if (target && target.context > 0) return target.context;
		return row.context > 0 ? row.context : undefined;
	}

	function formatAttempt(at) {
		if (!at) return "—";
		const date = new Date(at);
		const today = new Date();
		const sameDay =
			date.getFullYear() === today.getFullYear() &&
			date.getMonth() === today.getMonth() &&
			date.getDate() === today.getDate();
		return sameDay ? I18n.Date(at, "time") : I18n.Date(at, "dateTime");
	}

	function rowNote(entry, account) {
		return credentialDetail({
			account,
			alias: entry.alias,
			now: Date.now(),
			providerID: entry.providerID,
			resets: t("resets"),
			serving: state.inUse,
		});
	}

	async function refresh() {
		try {
			const [
				status,
				list,
				rows,
				order,
				settings,
				room,
				modeState,
				unknownState,
				rebalance,
				log,
				serving,
			] = await Promise.all([
				call("status", {}),
				call("list", {}),
				call("chains", {}),
				call("priority", {}),
				call("contextLimit", {}),
				call("contextBuffer", {}),
				call("contextMode", {}),
				call("unknownWindow", {}),
				call("rebalance", {}),
				call("log", {}),
				call("inUse", {}),
			]);
			state.balancing = Boolean(status?.balancing);
			state.accounts = [...(list?.accounts || [])];
			state.logEntries = [...(log?.entries || [])];
			mergeChains([...(rows?.rows || [])]);
			state.inUse = [...(serving?.entries || [])];
			state.providers = [...(order?.entries || [])];
			state.globalLimit = settings?.value || "";
			state.buffer = room?.value || "";
			state.bufferEnforce =
				room && room.enforce === "necessary" ? "necessary" : "always";
			const mode = modeState || {};
			state.contextMode =
				mode.mode === "rolling" || mode.mode === "trim" ? mode.mode : "compact";
			state.contextKeep = mode.keep || "";
			state.activeTurnTrim = Boolean(mode.activeTurnTrim);
			state.toolResultCollapse = Boolean(mode.toolResultCollapse);
			state.unknownWindowMode = normalizeUnknownWindowMode(unknownState?.mode);
			state.unknownWindowSize = unknownState?.value || "";
			state.rebalance = rebalance?.value || "";
			state.rebalanceAuto = Boolean(rebalance?.auto);
			state.rebalanceNextAt = Number(rebalance?.nextAt) || 0;
			state.lastRefreshed = Date.now();
			syncEditorsFromState();
			fire();
		} catch (error) {
			state.message = describe(error);
			fire();
		}
	}

	// "in use" is the account the router is pointed at right now, and the log
	// grows as requests move and fail over. A poll that fails leaves the last
	// good answer on screen.
	async function refreshInUse() {
		try {
			const [list, log, rows, order, serving, rebalance] = await Promise.all([
				call("list", {}),
				call("log", {}),
				call("chains", {}),
				call("priority", {}),
				call("inUse", {}),
				call("rebalance", {}),
			]);
			state.accounts = [...(list?.accounts || [])];
			state.logEntries = [...(log?.entries || [])];
			mergeChains([...(rows?.rows || [])]);
			state.inUse = [...(serving?.entries || [])];
			state.rebalanceNextAt = Number(rebalance?.nextAt) || 0;
			const entries = [...(order?.entries || [])];
			if (!sameProviders(state.providers, entries)) {
				state.providers = entries;
			}
			reconcileLimitEditors();
		} catch {
			// A poll that fails leaves the last good answer on screen.
		}
		fire();
	}

	async function run(action) {
		try {
			const reply = await action();
			state.message =
				reply && reply.ok === true ? "" : String(reply?.message || "");
			fire();
			await refresh();
			return reply;
		} catch (error) {
			state.message = describe(error);
			fire();
			return undefined;
		}
	}

	function commitLimit() {
		const value = editors.limit.Text();
		if (value === state.globalLimit) return;
		void run(() => call("setContextLimit", { value }));
	}

	function commitBuffer() {
		const value = editors.buffer.Text();
		if (value === state.buffer) return;
		void run(() => call("setContextBuffer", { value }));
	}

	function commitKeep() {
		const value = editors.keep.Text();
		if (value === state.contextKeep) return;
		void run(() => call("setContextKeep", { value }));
	}

	function commitRebalance() {
		const value = editors.rebalance.Text();
		if (value === state.rebalance) return;
		void run(() => call("setRebalance", { value }));
	}

	function commitUnknownSize() {
		const value = editors.unknownSize.Text();
		if (value === state.unknownWindowSize) return;
		void run(() => call("setUnknownWindowSize", { value }));
	}

	function commitModelLimit(key) {
		const rec = limitEditors.get(key);
		if (rec === undefined) return;
		const value = rec.editor.Text();
		const row = state.chains.find((chain) => chain.key === key);
		const stored = row ? row.limit || "" : rec.server;
		if (value === stored) {
			rec.dirty = false;
			return;
		}
		rec.dirty = false;
		void run(() => call("setModelLimit", { key, value }));
	}

	editors.limit.Submitted.Connect(commitLimit);
	editors.limit.FocusChanged.Connect((focused) => {
		if (!focused) commitLimit();
	});
	editors.buffer.Submitted.Connect(commitBuffer);
	editors.buffer.FocusChanged.Connect((focused) => {
		if (!focused) commitBuffer();
	});
	editors.keep.Submitted.Connect(commitKeep);
	editors.keep.FocusChanged.Connect((focused) => {
		if (!focused) commitKeep();
	});
	editors.rebalance.Submitted.Connect(commitRebalance);
	editors.rebalance.FocusChanged.Connect((focused) => {
		if (!focused) commitRebalance();
	});
	editors.unknownSize.Submitted.Connect(commitUnknownSize);
	editors.unknownSize.FocusChanged.Connect((focused) => {
		if (!focused) commitUnknownSize();
	});

	async function chooseProvider(providerID) {
		state.addProvider = providerID;
		state.addModels = [];
		fire();
		if (!providerID) return;
		try {
			// No package is sent: the list is the provider's routable models,
			// whatever protocol each one speaks.
			const reply = await call("chainModels", { providerID });
			state.addModels = sortByName(reply.models || []);
			fire();
		} catch (error) {
			state.message = describe(error);
			fire();
		}
	}

	async function chooseCreateProvider(providerID) {
		state.createProvider = providerID;
		state.createModels = [];
		fire();
		if (!providerID) return;
		try {
			const reply = await call("chainModels", { providerID });
			state.createModels = sortByName(reply.models || []);
			fire();
		} catch (error) {
			state.message = describe(error);
			fire();
		}
	}

	function startAdd(key) {
		state.message = "";
		state.adding = key;
		state.addProvider = "";
		state.addModels = [];
		fire();
	}

	function stopAdd() {
		state.adding = "";
		fire();
	}

	async function addTarget(chainKey, modelID) {
		if (!modelID) return;
		const reply = await run(() =>
			call("chainAdd", {
				key: chainKey,
				modelID,
				providerID: state.addProvider,
			}),
		);
		if (reply?.ok === true) {
			state.adding = "";
			state.message = "";
		}
		fire();
	}

	async function createChain(modelID) {
		if (!modelID) return;
		await run(() =>
			call("chainCreate", {
				modelID,
				providerID: state.createProvider,
			}),
		);
		cancelCreate();
	}

	function cancelCreate() {
		state.creating = false;
		state.createProvider = "";
		state.createModels = [];
		fire();
	}

	function toggleCreate() {
		if (state.creating) {
			cancelCreate();
			return;
		}
		state.creating = true;
		// The form lives inside the models section. Opening it without opening
		// the section reads as a click that did nothing.
		state.modelsOpen = true;
		fire();
	}

	function toggleModels() {
		const open = !state.modelsOpen;
		state.modelsOpen = open;
		if (!open) {
			state.creating = false;
			state.createProvider = "";
			state.createModels = [];
		}
		fire();
	}

	function isGroupCollapsed(name) {
		return state.collapsedGroups[name] !== false;
	}

	function toggleGroup(name) {
		state.collapsedGroups = {
			...state.collapsedGroups,
			[name]: !isGroupCollapsed(name),
		};
		fire();
	}

	function isCollapsed(key) {
		return state.collapsed[key] !== false;
	}

	function toggleCollapsed(key) {
		state.collapsed = { ...state.collapsed, [key]: !isCollapsed(key) };
		fire();
	}

	function allCollapsed() {
		return (
			!state.modelsOpen &&
			visibleChains().every((chain) => isCollapsed(chain.key))
		);
	}

	function toggleAll() {
		const collapse = !allCollapsed();
		const rows = {};
		for (const chain of visibleChains()) rows[chain.key] = collapse;
		const groups = {};
		for (const group of groupedChains(visibleChains())) {
			if (group.brand) groups[group.brand] = collapse;
		}
		state.collapsed = rows;
		state.collapsedGroups = groups;
		state.modelsOpen = !collapse;
		if (collapse) {
			state.creating = false;
			state.createProvider = "";
			state.createModels = [];
		}
		fire();
	}

	function toggleDiag() {
		state.diagOpen = !state.diagOpen;
		fire();
	}

	function toggleNote(key) {
		state.openNote = state.openNote === key ? "" : key;
		fire();
	}

	function toggleId(key) {
		state.openId = state.openId === key ? "" : key;
		fire();
	}

	function openPanel(sessionId) {
		let session = null;
		if (sessionId) session = Sessions.Get(sessionId);
		if (!session) session = Sessions.Routed();
		if (!session) {
			const list = Sessions.List();
			session = list && list.length > 0 ? list[0] : null;
		}
		if (!session) return;
		Layout.OpenPanel(PANEL_ID, {
			instance: TAB_INSTANCE,
			sessionId: session.id,
		});
	}

	// The panel refreshes while it is being drawn. The host calls render for the
	// selected tab on redraws; a timestamp set there lets the poll stop once the
	// panel is no longer visible, and the first render starts the first load.
	function noteRender(props) {
		const active = props.active !== false;
		if (active) state.visibleAt = Date.now();
		if (!state.firstRender) {
			state.firstRender = true;
			state.wasActive = active;
			void refresh();
			return;
		}
		if (active && state.wasActive === false) {
			void refresh();
		}
		state.wasActive = active;
	}

	let timer = setInterval(() => {
		if (disposed) return;
		state.clock = Date.now();
		if (state.clock - state.visibleAt < POLL_MS * 1.5) {
			void refreshInUse();
		}
	}, POLL_MS);

	ctx.Disposing.Connect(() => {
		disposed = true;
		if (timer !== null) {
			clearInterval(timer);
			timer = null;
		}
	});

	Sessions.RoutedChanged.Connect(() => fire());
	I18n.Changed.Connect(() => fire());
	Server.OnEvent("rpc.balancer.open").Connect(() => openPanel());

	function divider(key) {
		return ui.divider({
			color: "text-base",
			key,
			opacity: 0.15,
			w: "full",
		});
	}

	function field(key, editor, placeholder, help, width) {
		return ui.field({
			editor,
			help,
			key,
			placeholder,
			size: "small",
			w: width === undefined ? 64 : width,
		});
	}

	function stepper(input) {
		return ui.row(
			{
				align: "center",
				gap: 0,
				key: `stepper-${input.keyPrefix}`,
				shrink: true,
			},
			[
				ui.iconButton({
					disabled: input.index === 0,
					help: "move up one place",
					icon: "arrow-up",
					key: `up-${input.keyPrefix}`,
					label: "move up",
					onPress: () => input.move(input.index - 1),
					size: "small",
					variant: "ghost",
				}),
				ui.iconButton({
					disabled: input.index >= input.count - 1,
					help: "move down one place",
					icon: "arrow-down",
					key: `down-${input.keyPrefix}`,
					label: "move down",
					onPress: () => input.move(input.index + 1),
					size: "small",
					variant: "ghost",
				}),
			],
		);
	}

	function providerRow(item, index, count) {
		const entry = item.entry;
		const account = item.account;
		const providerKey = `${entry.providerID}/${entry.alias}`;
		const note = rowNote(entry, account);
		const action = useAction(Boolean(account?.pending));

		const nameParts = [
			ui.text(`${entry.name} / ${entry.alias}`, {
				color: "text-base",
				key: "name",
				size: 13,
				wrap: true,
			}),
		];
		if (account) {
			for (const marker of routeMarkers({
				active: account.active,
				inUse: account.inUse,
				limited: account.limited,
				pending: account.pending,
			})) {
				nameParts.push(
					ui.text(` · ${t(marker)}`, {
						color: marker === "limited" ? "status-warning" : "text-weak",
						help:
							marker === "limited"
								? account.limitedReason || undefined
								: undefined,
						key: `marker-${marker}`,
						size: 13,
					}),
				);
			}
		}

		const head = [
			ui.switch({
				checked: entry.enabled,
				help: "route to this credential; a disabled one is never chosen",
				key: `provider-enabled-${providerKey}`,
				label: "route to this credential",
				onChange: (event) => {
					const enabled = event.checked === true;
					void run(() =>
						call("setEnabled", {
							alias: entry.alias,
							enabled,
							providerID: entry.providerID,
						}),
					);
				},
			}),
			ui.row(
				{
					align: "center",
					gap: 0,
					grow: 1,
					key: "name-line",
					minW: 0,
					shrink: true,
					wrap: true,
				},
				nameParts,
			),
		];

		const control = [];
		if (note) {
			const open = state.openNote === providerKey;
			control.push(
				ui.box(
					{
						align: "start",
						cursor: "pointer",
						gap: 2,
						grow: 1,
						help: open
							? "hide the detail"
							: "show the whole line and when this credential was last tried",
						key: "note",
						minW: 0,
						onPress: () => toggleNote(providerKey),
						role: "button",
						shrink: true,
						w: open ? "full" : undefined,
					},
					[
						ui.text(`${open ? "▾" : "▸"} ${note}`, {
							color: "text-weak",
							key: "note-text",
							minW: 0,
							size: 12,
							truncate: !open,
							w: open ? "full" : undefined,
							wrap: open,
						}),
						open
							? ui.text(
									`${t("lastTried")} ${formatAttempt(account ? account.lastUsedAt : undefined)}`,
									{
										color: "text-weaker",
										key: "attempt",
										size: 11,
										wrap: true,
									},
								)
							: null,
					],
				),
			);
		} else {
			control.push(ui.spacer({ grow: 1, key: "note-spacer" }));
		}

		control.push(
			ui.row(
				{
					align: "center",
					gap: 6,
					key: "controls",
					wrap: true,
				},
				[
					ui.box({
						fill: "text-base",
						h: 16,
						key: "rule",
						opacity: 0.15,
						w: 1,
					}),
					ui.checkbox({
						checked: entry.freeOnly,
						help: "use only this credential's free models",
						key: `free-${providerKey}`,
						onChange: (event) => {
							const enabled = event.checked === true;
							void run(() =>
								call("setFreeOnly", {
									alias: entry.alias,
									enabled,
									providerID: entry.providerID,
								}),
							);
						},
						text: t("free"),
					}),
					ui.button({
						help: action.help,
						key: `use-${providerKey}`,
						onPress: () => {
							void run(() =>
								call("use", {
									alias: entry.alias,
									providerID: entry.providerID,
								}),
							);
						},
						size: "small",
						text: t(action.label),
						variant: "outline",
					}),
				],
			),
		);
		control.push(
			stepper({
				count,
				index,
				keyPrefix: `provider-${providerKey}`,
				move: (to) => {
					void run(() =>
						call("move", {
							alias: entry.alias,
							providerID: entry.providerID,
							to,
						}),
					);
				},
			}),
		);

		return ui.col(
			{
				gap: 2,
				key: `provider-${providerKey}`,
				w: "full",
			},
			[
				ui.row(
					{
						align: "center",
						gap: 4,
						key: "head",
						w: "full",
						wrap: true,
					},
					head,
				),
				ui.row(
					{
						align: "center",
						gap: 6,
						key: "control",
						w: "full",
						wrap: true,
					},
					control,
				),
			],
		);
	}

	function targetRow(chain, target, index, count) {
		const idKey = targetRowKey(chain.key, target.providerID, target.modelID);
		const open = state.openId === idKey;
		const shown = targetRowLabel(target, open);
		const pieces = [
			ui.text(`${index + 1}. ${target.providerID} · ${shown}`, {
				color: "text-base",
				key: "target-main",
				size: 13,
				wrap: true,
			}),
		];
		if (target.state !== "available") {
			pieces.push(
				ui.text(` · ${target.state}`, {
					color: "text-faint",
					key: "target-state",
					size: 13,
				}),
			);
		}
		if (
			target.contextSource === "assumed" ||
			target.contextSource === "manual" ||
			target.context === 0
		) {
			pieces.push(
				ui.text(
					target.contextSource === "assumed"
						? ` · ${formatTokens(target.context)} ${t("assumedFrom")} ${target.assumedFrom}`
						: target.contextSource === "manual"
							? ` · ${t("unknownWindowSize")} ${formatTokens(target.context)}`
							: ` · ${t("unknownWindow")}`,
					{
						color: "text-faint",
						key: "target-window",
						size: 13,
					},
				),
			);
		}
		return ui.row(
			{
				align: "center",
				gap: 6,
				key: `target-${idKey}`,
				w: "full",
				wrap: true,
			},
			[
				ui.box(
					{
						cursor: "pointer",
						grow: 1,
						help: open
							? "show the model's name"
							: "show the id this provider is sent",
						key: "label",
						minW: 0,
						onPress: () => toggleId(idKey),
						role: "button",
						shrink: true,
					},
					[
						ui.row(
							{
								align: "center",
								gap: 0,
								key: "pieces",
								w: "full",
								wrap: true,
							},
							pieces,
						),
					],
				),
				stepper({
					count,
					index,
					keyPrefix: `target-${idKey}`,
					move: (to) => {
						void run(() =>
							call("chainMove", {
								key: chain.key,
								modelID: target.modelID,
								providerID: target.providerID,
								to,
							}),
						);
					},
				}),
				ui.iconButton({
					help: "remove target",
					icon: "xmark-small",
					key: `remove-${idKey}`,
					label: "remove target",
					onPress: () => {
						void run(() =>
							call("chainRemove", {
								key: chain.key,
								modelID: target.modelID,
								providerID: target.providerID,
							}),
						);
					},
					size: "small",
					variant: "outline",
				}),
			],
		);
	}

	function addTargetRow(chain) {
		const addable = addableProviders(chain);
		if (addable.length === 0) {
			return ui.row(
				{
					align: "center",
					gap: 6,
					key: `add-${chain.key}`,
					w: "full",
					wrap: true,
				},
				[
					ui.text(t("noProviders"), {
						color: "text-faint",
						key: "none",
						size: 13,
					}),
					ui.button({
						key: "cancel",
						onPress: stopAdd,
						size: "small",
						text: t("cancel"),
						variant: "outline",
					}),
				],
			);
		}
		const providerOptions = [
			{ label: t("provider"), value: "" },
			...addable.map((entry) => ({
				label: entry.name,
				value: entry.providerID,
			})),
		];
		const models = state.addModels;
		const placeholder = state.addProvider
			? models.length > 0
				? "model"
				: "no models to add"
			: t("pickProvider");
		const modelOptions = [
			{ label: placeholder, value: "" },
			...models.map((model) => ({
				label: model.name,
				value: model.modelID,
			})),
		];
		return ui.row(
			{
				align: "center",
				gap: 6,
				key: `add-${chain.key}`,
				w: "full",
				wrap: true,
			},
			[
				ui.select({
					grow: 1,
					key: `add-provider-${chain.key}`,
					minW: 120,
					onChange: (event) => {
						void chooseProvider(event.value || "");
					},
					options: providerOptions,
					shrink: true,
					value: state.addProvider,
				}),
				ui.select({
					disabled: !state.addProvider,
					grow: 1,
					key: `add-model-${chain.key}`,
					minW: 120,
					onChange: (event) => {
						const modelID = event.value || "";
						if (modelID) void addTarget(chain.key, modelID);
					},
					options: modelOptions,
					shrink: true,
					value: "",
				}),
				ui.button({
					key: `add-cancel-${chain.key}`,
					onPress: stopAdd,
					size: "small",
					text: t("cancel"),
					variant: "outline",
				}),
			],
		);
	}

	function chainCard(chain) {
		const collapsed = isCollapsed(chain.key);
		const rec = editorForLimit(chain);
		const head = [
			ui.iconButton({
				help: collapsed ? "expand" : "collapse",
				icon: collapsed ? "chevron-right" : "chevron-down",
				key: `chain-toggle-${chain.key}`,
				label: collapsed ? "expand" : "collapse",
				onPress: () => toggleCollapsed(chain.key),
				size: "small",
				variant: "ghost",
			}),
			ui.box(
				{
					cursor: "pointer",
					grow: 1,
					help: collapsed ? "expand" : "collapse",
					hover: "surface-hover",
					key: `chain-label-${chain.key}`,
					minW: 0,
					onPress: () => toggleCollapsed(chain.key),
					px: 2,
					radius: 4,
					role: "button",
					shrink: true,
				},
				[
					ui.text(chain.label, {
						color: "text-base",
						key: "label",
						size: 13,
						wrap: true,
					}),
				],
			),
			ui.text(
				`${chain.targets.length} · ${chain.stored ? t("custom") : t("automatic")}`,
				{
					color: "text-faint",
					key: `chain-kind-${chain.key}`,
					size: 13,
				},
			),
			ui.text(t("limit"), {
				color: "text-weak",
				key: `chain-limit-label-${chain.key}`,
				size: 13,
			}),
			field(
				`limit-${chain.key}`,
				rec.editor,
				t("globalShare"),
				`this model's own limit: a size in thousands — 200 is two hundred thousand — or a share of its real window, 1% to ${MAX_PERCENT}%; empty follows the global limit`,
				72,
			),
			chain.stored
				? ui.button({
						key: `reset-${chain.key}`,
						onPress: () => {
							void run(() => call("chainReset", { key: chain.key }));
						},
						size: "small",
						text: t("reset"),
						variant: "outline",
					})
				: null,
		];
		const body = [
			ui.row(
				{
					align: "center",
					gap: 6,
					key: "chain-head",
					w: "full",
					wrap: true,
				},
				head,
			),
		];
		if (!collapsed) {
			const targetNodes = [];
			const targets = chain.targets;
			for (let index = 0; index < targets.length; index += 1) {
				targetNodes.push(
					targetRow(chain, targets[index], index, targets.length),
				);
			}
			if (state.adding === chain.key) {
				targetNodes.push(addTargetRow(chain));
			} else {
				const addable = addableProviders(chain);
				targetNodes.push(
					ui.row({ key: `add-row-${chain.key}` }, [
						ui.button({
							disabled: addable.length === 0,
							help: addable.length === 0 ? t("noProviders") : undefined,
							key: `add-target-${chain.key}`,
							onPress: () => startAdd(chain.key),
							size: "small",
							text: `+ ${t("addTarget")}`,
							variant: "outline",
						}),
					]),
				);
			}
			body.push(
				ui.col(
					{
						gap: 4,
						key: `targets-${chain.key}`,
						pl: 16,
						w: "full",
					},
					targetNodes,
				),
			);
		}
		return ui.col(
			{
				gap: 4,
				key: `chain-${chain.key}`,
				w: "full",
			},
			[
				divider(`chain-rule-${chain.key}`),
				ui.col(
					{
						gap: 4,
						key: `chain-body-${chain.key}`,
						w: "full",
					},
					body,
				),
			],
		);
	}

	function createRow() {
		const providerOptions = [
			{ label: "provider", value: "" },
			...state.providers.map((entry) => ({
				label: entry.name,
				value: entry.providerID,
			})),
		];
		const modelOptions = [
			{ label: "model", value: "" },
			...state.createModels.map((model) => ({
				label: model.name,
				value: model.modelID,
			})),
		];
		return ui.row(
			{
				align: "center",
				gap: 6,
				key: "create-chain",
				w: "full",
				wrap: true,
			},
			[
				ui.select({
					grow: 1,
					key: "create-provider",
					minW: 120,
					onChange: (event) => {
						void chooseCreateProvider(event.value || "");
					},
					options: providerOptions,
					shrink: true,
					value: state.createProvider,
				}),
				ui.select({
					grow: 1,
					key: "create-model",
					minW: 120,
					onChange: (event) => {
						const modelID = event.value || "";
						if (modelID) void createChain(modelID);
					},
					options: modelOptions,
					shrink: true,
					value: "",
				}),
			],
		);
	}

	function buildPanel(props) {
		const visible = visibleChains();
		const groups = groupedChains(visible);
		const entries = providerEntries();
		const context = currentRowContext(props);
		const limitText = editors.limit.Text();
		const bufferText = editors.buffer.Text();
		const keepText = editors.keep.Text();
		const cut = cutFor(limitText, bufferText, state.bufferEnforce, context);
		const stored = cutFor(
			state.globalLimit,
			state.buffer,
			state.bufferEnforce,
			context,
		);
		const children = [];

		children.push(
			ui.row(
				{
					align: "center",
					gap: 6,
					key: "header",
					w: "full",
					wrap: true,
				},
				[
					ui.text(TITLE, {
						color: "text-strong",
						key: "title",
						size: 13,
						weight: "semibold",
					}),
					ui.spacer({ grow: 1, key: "header-spacer" }),
					ui.checkbox({
						checked: state.balancing,
						help: "route each request across the providers automatically. Off leaves every request on the credential OpenCode itself picked, so the balancer only reports.",
						key: "balancing",
						onChange: (event) => {
							const enabled = event.checked === true;
							void run(() => call("setBalancing", { enabled }));
						},
						text: t("balancing"),
					}),
				],
			),
		);

		if (state.message) {
			children.push(
				ui.row({ key: "panel-message-row", w: "full", wrap: true }, [
					ui.text(state.message, {
						color: "text-strong",
						key: "panel-message",
						size: 13,
						wrap: true,
					}),
				]),
			);
		}

		const rebalanceRow = [
			ui.checkbox({
				checked: state.rebalanceAuto,
				help: "probe every credential marked limited on this interval with one tiny completion request. A valid reply clears limited and routing starts from that credential again; healthy credentials are never probed. Off means limited credentials are cleared only when routing next tries them or a change to the order resets the row.",
				key: "rebalance-auto",
				onChange: (event) => {
					const enabled = event.checked === true;
					void run(() => call("setRebalanceAuto", { enabled }));
				},
				text: t("checkEvery"),
			}),
			field(
				"rebalance-field",
				editors.rebalance,
				formatDuration(DEFAULT_REBALANCE_MS),
				"how often limited credentials are checked with one tiny completion request: 90m, 5h, 1d 2h; empty keeps the built-in 5h. 0 turns the switch off, and any length typed here turns it back on.",
			),
		];
		if (state.rebalanceNextAt > state.clock) {
			rebalanceRow.push(
				ui.text(
					`(in ${formatRemaining(state.rebalanceNextAt - state.clock)})`,
					{
						color: "text-weak",
						help: "how long until the next check of limited credentials, measured from the last check",
						key: "rebalance-note",
						size: 13,
					},
				),
			);
		}
		children.push(
			ui.row(
				{
					align: "center",
					gap: 6,
					key: "rebalance-row",
					w: "full",
					wrap: true,
				},
				rebalanceRow,
			),
		);

		children.push(divider("divider-limit"));

		const limitRow = [
			ui.text(t("contextLimit"), {
				color: "text-weak",
				help: "The limit the balancer acts on a conversation at — compacting it in compact mode, rolling it to the newest kept tokens in rolling mode, or dropping its oldest turns just enough in trim mode — and what that works out to after the buffer comes off: the number at the end of the line. A size in thousands — 200 is two hundred thousand — or a share of the 1M window every balancer model declares, like 20%. Empty keeps the built-in 20%. A model can override it with a limit of its own.",
				key: "context-limit-label",
				size: 13,
			}),
			field(
				"context-limit-field",
				editors.limit,
				"200",
				"a size in thousands — 200 is two hundred thousand — or a share of the 1M window every balancer model declares, like 20%; empty restores the default",
			),
			ui.text(t("buffer"), {
				color: "text-weak",
				help: "the room kept free below the cut. A size in thousands — 0.5 is five hundred, 0 keeps none — or a share of the window the cut lands in, like 5%: a 10% buffer on a 200k model keeps 20k free even when the limit above asks for more. Empty keeps the built-in rule: a tenth of that window, or 20k, whichever is larger; 0 is useful in rolling and trim modes where no summary request needs room.",
				key: "buffer-label",
				size: 13,
			}),
			field(
				"buffer-field",
				editors.buffer,
				"20",
				"the room kept free below the cut. A size in thousands — 0.5 is five hundred, 0 keeps none — or a share of the window the cut lands in, like 5%; empty restores the built-in rule, 0 sets no buffer",
			),
		];
		const room = bufferTokens(bufferText);
		if (room > 0) {
			limitRow.push(
				ui.text(formatTokens(room), {
					color: "text-faint",
					help: "what the buffer works out to",
					key: "buffer-tokens",
					size: 13,
				}),
			);
		}
		if (cut > 0) {
			limitRow.push(
				ui.row(
					{
						align: "center",
						gap: 4,
						key: "cut-readout",
					},
					[
						ui.text(t("at"), {
							color: "text-weak",
							help: "where the cut actually lands: what the model can hold — or the limit, whichever is smaller — less the buffer where the buffer is enforced. A share in the buffer above is a share of this number's window, not of a limit the model cannot reach; a row whose window is unknown is measured against the declared 1M.",
							key: "at-label",
							size: 13,
						}),
						ui.text(formatTokens(cut), {
							color: "text-faint",
							key: "at-tokens",
							size: 13,
						}),
					],
				),
			);
		}
		limitRow.push(
			ui.row(
				{
					align: "center",
					gap: 4,
					key: "enforce-group",
				},
				[
					ui.text(t("enforce"), {
						color: "text-weak",
						help: "when the buffer is enforced. `always` takes it off every cut; `when necessary` takes it only where the limit has reached what the model can hold, so a limit that already leaves room stands alone. A buffer of 0 keeps no room free; empty keeps the built-in tenth-of-the-window rule.",
						key: "enforce-label",
						size: 13,
					}),
					ui.select({
						help: "when the buffer is enforced: always takes it off every cut, when necessary only where the limit has reached what the model can hold",
						key: "enforce-select",
						onChange: (event) => {
							const value = event.value || "always";
							void run(() => call("setBufferEnforce", { value }));
						},
						options: [
							{ label: t("always"), value: "always" },
							{ label: t("necessary"), value: "necessary" },
						],
						value: state.bufferEnforce,
						w: 140,
					}),
				],
			),
		);
		children.push(
			ui.row(
				{
					align: "center",
					gap: 6,
					key: "context-limit-row",
					w: "full",
					wrap: true,
				},
				limitRow,
			),
		);

		const modeRow = [
			ui.text(t("contextMode"), {
				color: "text-weak",
				help: "what happens when a conversation reaches the limit above. compact asks the host to summarise it; rolling drops everything before the newest turns that fit the keep below on the way out; trim keeps the conversation at the limit and drops only its oldest turns, just enough to stay at the limit. Every mode leaves the stored history alone; rolling and trim roll forward again as the conversation grows.",
				key: "context-mode-label",
				size: 13,
			}),
			ui.select({
				help: "compact summarises at the limit; rolling keeps only the newest kept tokens; trim stays at the limit and drops only the oldest turns",
				key: "context-mode-select",
				onChange: (event) => {
					const value = event.value || "compact";
					void run(() => call("setContextMode", { value }));
				},
				options: [
					{ label: t("compact"), value: "compact" },
					{ label: t("rolling"), value: "rolling" },
					{ label: t("trim"), value: "trim" },
				],
				value: state.contextMode,
				w: 140,
			}),
		];
		// The rolling keep only applies in rolling mode; hiding it in compact and
		// trim keeps it from reading as an active setting. The stored value stays
		// in state so switching back to rolling shows it again.
		if (state.contextMode === "rolling") {
			modeRow.push(
				ui.text(t("keep"), {
					color: "text-weak",
					help: "how many tokens of the newest turns rolling keeps when it cuts: a size in thousands — 15 is fifteen thousand — or with a k suffix, or a share of the context limit above (50% of 350k is 175k). Empty keeps the built-in 15k.",
					key: "keep-label",
					size: 13,
				}),
				field(
					"keep-field",
					editors.keep,
					"15",
					"the rolling keep in thousands — 15 is fifteen thousand — or with a k suffix, or a share of the context limit; empty restores the default 15k",
				),
			);
			const kept = contextKeepTokens(keepText, cut);
			if (kept > 0) {
				modeRow.push(
					ui.text(formatTokens(kept), {
						color: "text-faint",
						help: "what the rolling keep works out to",
						key: "keep-tokens",
						size: 13,
					}),
				);
			}
		}
		children.push(
			ui.row(
				{
					align: "center",
					gap: 6,
					key: "context-mode-row",
					w: "full",
					wrap: true,
				},
				modeRow,
			),
		);
		children.push(
			ui.row(
				{
					align: "center",
					gap: 6,
					key: "active-turn-trim-row",
					w: "full",
					wrap: true,
				},
				[
					ui.checkbox({
						checked: state.activeTurnTrim,
						help: "let rolling and trim prune inside a tool or assistant turn instead of waiting for the next user prompt. With collapse tool results on, removed payloads are also saved to temp files and left as compact stubs; compact mode is unchanged.",
						key: "active-turn-trim",
						onChange: (event) => {
							const enabled = event.checked === true;
							void run(() => call("setActiveTurnTrim", { enabled }));
						},
						text: t("activeTurnTrim"),
					}),
				],
			),
		);
		if (state.activeTurnTrim) {
			children.push(
				ui.row(
					{
						align: "center",
						gap: 6,
						key: "tool-result-collapse-row",
						w: "full",
						wrap: true,
					},
					[
						ui.checkbox({
							checked: state.toolResultCollapse,
							help: "save each removed tool-result payload to a recoverable temp file and leave a compact stub naming its path in the request; needs active-turn trim",
							key: "tool-result-collapse",
							onChange: (event) => {
								const enabled = event.checked === true;
								void run(() => call("setToolResultCollapse", { enabled }));
							},
							text: t("toolResultCollapse"),
						}),
					],
				),
			);
		}

		const unknownRow = [
			ui.text(t("unknownWindowMode"), {
				color: "text-weak",
				help: "when a provider does not publish a context window for a model. Published or declared windows are always used as-is. Dynamic (auto) uses the published window most providers agree on (smallest on a tie); a model that overflowed on a borrowed window then uses the smallest published window. Borrow largest/smallest published uses that extreme from an identically named model on another provider; Custom applies the token size beside it to every model whose provider publishes no window. Free spellings never borrow automatically.",
				key: "unknown-window-label",
				size: 13,
			}),
			ui.select({
				help: "when a provider does not publish a context window for a model: dynamic (auto) takes the published window most providers agree on (smallest on a tie), borrow largest/smallest published takes that extreme from an identically named model on another provider, or custom uses one token size for every such model. Published windows are unaffected.",
				key: "unknown-window-mode",
				onChange: (event) => {
					const mode = normalizeUnknownWindowMode(event.value);
					if (mode === state.unknownWindowMode) return;
					void run(() => call("setUnknownWindowMode", { mode }));
				},
				options: unknownWindowModeOptions(),
				value: state.unknownWindowMode,
				w: 230,
			}),
		];
		// The custom size only applies in custom (manual) mode; hiding it in the
		// borrow modes keeps it from reading as an active setting. The stored value
		// survives the switch.
		if (state.unknownWindowMode === "manual") {
			const unknownSizeText = editors.unknownSize.Text();
			const unknownTokens = unknownWindowTokens(unknownSizeText);
			unknownRow.push(
				ui.text(t("unknownWindowSize"), {
					color: "text-weak",
					help: "the one token size applied to every model whose provider does not publish a window while the mode is Custom: a size in thousands — 200 is two hundred thousand — or with a k or m suffix. Empty leaves those windows unresolved. Published windows are unaffected.",
					key: "unknown-window-size-label",
					size: 13,
				}),
				field(
					"unknown-window-field",
					editors.unknownSize,
					"200",
					"the custom size for models whose provider does not publish a window: a token size in thousands — 200 is two hundred thousand — or with a k or m suffix; empty clears it. Shares are not accepted. Published windows are unaffected.",
					72,
				),
			);
			if (unknownTokens > 0) {
				unknownRow.push(
					ui.text(formatTokens(unknownTokens), {
						color: "text-faint",
						help: "what the custom size works out to",
						key: "unknown-window-tokens",
						size: 13,
					}),
				);
			}
		}
		children.push(
			ui.row(
				{
					align: "center",
					gap: 6,
					key: "unknown-window-row",
					w: "full",
					wrap: true,
				},
				unknownRow,
			),
		);

		children.push(divider("divider-providers"));
		children.push(
			ui.row(
				{
					align: "center",
					gap: 6,
					key: "providers-heading",
					w: "full",
					wrap: true,
				},
				[
					ui.text(t("providers"), {
						color: "text-strong",
						help: "one row per credential, in the order routing tries them. active = the balancer can send here; pending = you picked it for the next request; in use = it served the most recent request; limited = parked after a failure — hover a marker for the reason. Two credentials on one provider are two rows, and each is tried in turn.",
						key: "providers-title",
						size: 13,
						weight: "semibold",
					}),
				],
			),
		);
		for (let index = 0; index < entries.length; index += 1) {
			children.push(providerRow(entries[index], index, entries.length));
		}

		children.push(divider("divider-models"));
		const collapsedAll = allCollapsed();
		children.push(
			ui.row(
				{
					align: "center",
					gap: 6,
					key: "models-header",
					mt: 4,
					w: "full",
					wrap: true,
				},
				[
					ui.iconButton({
						help: state.modelsOpen ? t("collapse") : t("expand"),
						icon: state.modelsOpen ? "chevron-down" : "chevron-right",
						key: "models-toggle",
						label: state.modelsOpen ? t("collapse") : t("expand"),
						onPress: toggleModels,
						size: "small",
						variant: "ghost",
					}),
					ui.box(
						{
							cursor: "pointer",
							help: state.modelsOpen ? t("collapse") : t("expand"),
							hover: "surface-hover",
							key: "models-title",
							onPress: toggleModels,
							px: 2,
							radius: 4,
							role: "button",
						},
						[
							ui.text(t("models"), {
								color: "text-strong",
								key: "models-title-text",
								size: 13,
								weight: "semibold",
							}),
						],
					),
					ui.spacer({ grow: 1, key: "models-spacer" }),
					ui.button({
						help: state.creating
							? "discard this chain draft"
							: "start a new chain",
						key: "new-chain",
						onPress: toggleCreate,
						size: "small",
						text: state.creating ? t("cancel") : `+ ${t("newChain")}`,
						variant: "outline",
					}),
					ui.button({
						help: collapsedAll ? t("expand") : t("collapse"),
						key: "toggle-all",
						onPress: toggleAll,
						size: "small",
						text: collapsedAll ? t("expand") : t("collapse"),
						variant: "outline",
					}),
				],
			),
		);

		if (state.modelsOpen) {
			if (state.creating) children.push(createRow());
			for (const group of groups) {
				const groupKey =
					group.brand || (group.rows[0] ? group.rows[0].key : "single");
				const groupChildren = [];
				if (group.brand) {
					const collapsed = isGroupCollapsed(group.brand);
					groupChildren.push(
						ui.row(
							{
								align: "center",
								gap: 6,
								key: `group-head-${group.brand}`,
								mt: 4,
								w: "full",
								wrap: true,
							},
							[
								ui.iconButton({
									help: collapsed ? t("expand") : t("collapse"),
									icon: collapsed ? "chevron-right" : "chevron-down",
									key: `group-toggle-${group.brand}`,
									label: collapsed ? t("expand") : t("collapse"),
									onPress: () => toggleGroup(group.brand),
									size: "small",
									variant: "ghost",
								}),
								ui.box(
									{
										cursor: "pointer",
										help: collapsed ? t("expand") : t("collapse"),
										hover: "surface-hover",
										key: `group-title-${group.brand}`,
										onPress: () => toggleGroup(group.brand),
										px: 2,
										radius: 4,
										role: "button",
									},
									[
										ui.text(group.brand, {
											color: "text-strong",
											key: "text",
											size: 13,
											weight: "semibold",
										}),
									],
								),
								ui.text(String(group.rows.length), {
									color: "text-faint",
									key: `group-count-${group.brand}`,
									size: 13,
								}),
							],
						),
					);
				}
				if (!group.brand || !isGroupCollapsed(group.brand)) {
					const rowNodes = [];
					for (const chain of group.rows) {
						rowNodes.push(chainCard(chain));
					}
					groupChildren.push(
						ui.col(
							{
								gap: 4,
								key: `group-rows-${groupKey}`,
								pl: 16,
								w: "full",
							},
							rowNodes,
						),
					);
				}
				children.push(
					ui.col(
						{
							gap: 4,
							key: `group-${groupKey}`,
							pl: 16,
							w: "full",
						},
						groupChildren,
					),
				);
			}
		}

		children.push(divider("divider-diagnostics"));
		children.push(
			ui.row(
				{
					align: "center",
					gap: 6,
					key: "diag-head",
					w: "full",
					wrap: true,
				},
				[
					ui.button({
						key: "diag-toggle",
						onPress: toggleDiag,
						size: "small",
						text: `${state.diagOpen ? "▾" : "▸"} ${t("diagnostics")}`,
						variant: "outline",
					}),
					ui.text(String(state.logEntries.length), {
						color: "text-faint",
						key: "diag-count",
						size: 13,
					}),
					ui.spacer({ grow: 1, key: "diag-spacer" }),
					ui.button({
						help: "re-read every value on this panel from the balancer",
						key: "refresh",
						onPress: () => {
							void refresh();
						},
						size: "small",
						text: t("refresh"),
						variant: "outline",
					}),
				],
			),
		);

		if (state.diagOpen) {
			const diag = [divider("diag-rule")];
			const values = [
				ui.text(`build ${BUILD}`, {
					color: "text-weak",
					help: "the panel bundle in use; reload the window to pick up a newer build",
					key: "diag-build",
					mono: true,
					size: 11,
				}),
				ui.text(
					`${t("values")} ${state.lastRefreshed ? I18n.Date(state.lastRefreshed, "time") : t("notReadYet")}`,
					{
						color: "text-weak",
						help: "when every value here was last read in full; the credential list and the log also follow along every couple of seconds",
						key: "diag-values-line",
						mono: true,
						size: 11,
					},
				),
				ui.text(
					`${entries.length} credentials · ${visible.length} rows · ${state.logEntries.length} log lines`,
					{
						color: "text-weak",
						key: "diag-counts",
						mono: true,
						size: 11,
					},
				),
				ui.text(
					`context limit ${state.globalLimit || "default"} · ${formatTokens(stored)}`,
					{
						color: "text-weak",
						key: "diag-limit",
						mono: true,
						size: 11,
					},
				),
				ui.text(
					`${t("contextMode")} ${state.contextMode}${
						state.contextMode === "rolling"
							? ` · ${t("keep")} ${state.contextKeep || t("defaultValue")}`
							: ""
					}`,
					{
						color: "text-weak",
						key: "diag-context-mode",
						mono: true,
						size: 11,
					},
				),
				ui.text(
					`${t("unknownWindowMode")} ${unknownWindowModeLabel(
						state.unknownWindowMode,
					)}${
						state.unknownWindowMode === "manual" && state.unknownWindowSize
							? ` (${t("unknownWindowSize")} ${state.unknownWindowSize})`
							: ""
					}`,
					{
						color: "text-weak",
						key: "diag-unknown-window",
						mono: true,
						size: 11,
					},
				),
			];
			diag.push(
				ui.col(
					{
						gap: 2,
						key: "diag-values",
						opacity: 0.8,
						w: "full",
					},
					values,
				),
			);
			if (state.logEntries.length > 0) {
				diag.push(
					ui.row({ key: "clear-log-row" }, [
						ui.button({
							key: "clear-log",
							onPress: () => {
								void run(() => call("clearLog", {}));
							},
							size: "small",
							text: t("clear"),
							variant: "outline",
						}),
					]),
				);
			}
			diag.push(divider("diag-log-rule"));
			const logNodes = [];
			if (state.logEntries.length === 0) {
				logNodes.push(
					ui.text(t("logEmpty"), {
						color: "text-faint",
						key: "log-empty",
						mono: true,
						opacity: 0.5,
						size: 11,
					}),
				);
			} else {
				state.logEntries.forEach((entry, index) => {
					logNodes.push(
						ui.row(
							{
								align: "start",
								gap: 0,
								help: entry.kind,
								key: `log-${index}`,
								opacity: entry.kind === "route" ? 1 : 0.75,
								w: "full",
								wrap: true,
							},
							[
								ui.text(`${I18n.Date(entry.at, "time")} `, {
									color: "text-faint",
									key: "time",
									mono: true,
									size: 11,
								}),
								ui.text(entry.text, {
									color: "text-base",
									key: "text",
									mono: true,
									size: 11,
									wrap: true,
								}),
							],
						),
					);
				});
			}
			diag.push(
				ui.col(
					{
						gap: 0,
						key: "diag-log",
						maxH: 180,
						minH: 0,
						scrollY: true,
						w: "full",
					},
					logNodes,
				),
			);
			children.push(
				ui.col(
					{
						gap: 4,
						key: "diagnostics-body",
						pt: 4,
						w: "full",
					},
					diag,
				),
			);
		}

		return ui.col(
			{
				h: "full",
				key: "balancer-root",
				minH: 0,
				w: "full",
			},
			[
				ui.col(
					{
						gap: 8,
						grow: 1,
						key: "balancer-scroll",
						minH: 0,
						pad: 12,
						scrollY: true,
						w: "full",
					},
					children,
				),
			],
		);
	}

	function renderPanel(view, props) {
		noteRender(props);
		const version = [
			changed.Version(),
			state.clock,
			state.lastRefreshed,
			state.message || "",
			props.sessionId || "",
			props.active !== false ? 1 : 0,
			String(props.width || 0),
			props.placement || "",
			I18n.Locale ? I18n.Locale().id : "",
			editors.limit.Version(),
			editors.buffer.Version(),
			editors.keep.Version(),
			editors.rebalance.Version(),
			editors.unknownSize.Version(),
		].join(":");
		return view.Memo("balancer-panel", version, () => buildPanel(props));
	}

	ctx.AddPanel({
		fallback: true,
		icon: "sliders",
		id: PANEL_ID,
		list: () => [
			{
				fallback: true,
				icon: "sliders",
				instance: TAB_INSTANCE,
				pinned: true,
				title: TITLE,
			},
		],
		mobile: {
			icon: "sliders",
			kind: "menu",
			order: 40,
			title: TITLE,
		},
		render: (view, props) => renderPanel(view, props),
		title: TITLE,
	});

	ctx.AddTitlebarItem({
		id: "open",
		run: () => openPanel(),
		show: () => ({ icon: "sliders", label: TITLE, title: t("open") }),
	});

	ctx.AddMenuItem({
		icon: "sliders",
		id: "open",
		menu: "session.panel",
		order: 40,
		run: (sessionId) => openPanel(sessionId),
		title: TITLE,
	});

	ctx.AddCommand({
		featured: true,
		group: TITLE,
		id: "open",
		keywords: "balancer accounts providers failover panel",
		run: () => openPanel(),
		title: t("open"),
	});
});
