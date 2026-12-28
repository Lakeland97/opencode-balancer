// The credential-row formatting helpers from v2/core/format.ts and the
// rollover wording they rely on. No database or host state is touched here.

const MONTHS = [
	"Jan",
	"Feb",
	"Mar",
	"Apr",
	"May",
	"Jun",
	"Jul",
	"Aug",
	"Sep",
	"Oct",
	"Nov",
	"Dec",
];

function formatRollover(at, reference) {
	const when = new Date(at);
	const today = new Date(reference);
	const hours = String(when.getHours()).padStart(2, "0");
	const minutes = String(when.getMinutes()).padStart(2, "0");
	const clock = `${hours}:${minutes}`;

	const sameDay =
		when.getFullYear() === today.getFullYear() &&
		when.getMonth() === today.getMonth() &&
		when.getDate() === today.getDate();
	if (sameDay) return clock;

	const date = `${MONTHS[when.getMonth()]} ${when.getDate()}`;
	if (when.getFullYear() === today.getFullYear()) return `${date} ${clock}`;
	return `${date} ${when.getFullYear()} ${clock}`;
}

function formatAgo(at, now) {
	if (!at) return "";
	const delta = Math.max(0, (now === undefined ? Date.now() : now) - at);
	if (delta < 45_000) return "just now";
	const minutes = Math.round(delta / 60_000);
	if (minutes < 60) return `${minutes}m ago`;
	const hours = Math.round(minutes / 60);
	if (hours < 24) return `${hours}h ago`;
	return `${Math.round(hours / 24)}d ago`;
}

function servingText(input) {
	return `${input.agent || "?"} · ${input.providerID}/${input.modelID}${
		input.applied ? ` (${input.applied})` : ""
	}`;
}

function servingEntry(serving, providerID, alias) {
	return (serving !== undefined ? serving : []).find(
		(row) => row.providerID === providerID && row.alias === alias,
	);
}

function credentialNote(input) {
	if (!input.limited) return undefined;
	const parts = [
		input.limitedUntil
			? `${input.resets} ${formatRollover(input.limitedUntil, input.now)}`
			: "",
		input.reason !== undefined ? input.reason : "",
	].filter((part) => part.length > 0);
	return parts.length > 0 ? parts.join(" · ") : undefined;
}

function credentialDetail(input) {
	const now = input.now === undefined ? Date.now() : input.now;
	const account = input.account;
	const note = credentialNote({
		limited: Boolean(account?.limited),
		limitedUntil:
			account?.limited && account.limitedUntil > 0
				? account.limitedUntil
				: undefined,
		now,
		reason: account ? account.limitedReason : undefined,
		resets: input.resets,
	});
	if (note) return note;
	const entry = servingEntry(input.serving, input.providerID, input.alias);
	if (!entry) return undefined;
	const line = servingText(entry);
	if (entry.working) return `${line} · working`;
	const ago = formatAgo(entry.at, now);
	return ago ? `${line} · ${ago}` : line;
}

function routeMarkers(input) {
	const markers = [];
	if (input.pending) markers.push("pending");
	else if (input.inUse) markers.push("inUse");
	else if (input.active) markers.push("active");
	if (input.limited) markers.push("limited");
	return markers;
}

function useAction(pending) {
	return pending
		? {
				help: "cancel the pending pick; the next request follows the order again",
				label: "cancel",
			}
		: {
				help: "serve this provider with this credential; picking a parked one clears its cooldown",
				label: "use",
			};
}

module.exports = {
	credentialDetail,
	formatAgo,
	formatRollover,
	routeMarkers,
	useAction,
};
