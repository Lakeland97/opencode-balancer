// Duration wording for the check-every field and its countdown, copied from
// v2/core/rebalance.ts.

const DEFAULT_REBALANCE_MS = 5 * 60 * 60_000;

function formatDuration(ms) {
	if (ms <= 0) return "never";
	if (ms % 60_000 !== 0) return `${Math.round(ms / 1_000)}s`;
	if (ms % 3_600_000 !== 0) return `${Math.round(ms / 60_000)}m`;
	if (ms % 86_400_000 !== 0) return `${Math.round(ms / 3_600_000)}h`;
	return `${Math.round(ms / 86_400_000)}d`;
}

function formatSpan(ms) {
	if (ms <= 0) return "never";
	const hours = Math.floor(ms / 3_600_000);
	const minutes = Math.round((ms % 3_600_000) / 60_000);
	const whole = minutes === 60 ? hours + 1 : hours;
	const rest = minutes === 60 ? 0 : minutes;
	if (whole === 0) return `${rest}m`;
	return rest === 0 ? `${whole}h` : `${whole}h ${rest}m`;
}

function formatRemaining(ms) {
	if (!Number.isFinite(ms) || ms <= 0) return "";
	if (ms < 60_000) return "<1m";
	return formatSpan(ms);
}

module.exports = { DEFAULT_REBALANCE_MS, formatDuration, formatRemaining };
