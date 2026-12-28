// A copy of the readout arithmetic in v2/core/context.ts, without the database.
// The panel computes the same cut the server applies, so its numbers cannot
// drift from the decision the balancer actually makes.

const DECLARED_CONTEXT = 1_000_000;
const DEFAULT_PERCENT = 20;
const MAX_PERCENT = 99;
const MIN_COMPACT_BUFFER = 20_000;

function isValidPercent(percent, allowZero = false) {
	return (
		percent !== undefined &&
		Number.isFinite(percent) &&
		(allowZero ? percent >= 0 : percent > 0) &&
		percent <= MAX_PERCENT
	);
}

function parseSizeOrShare(value, subject, allowZero = false) {
	const trimmed = value.trim();
	if (trimmed === "") return { ok: true, size: undefined };

	const share = /^(\d+(?:\.\d+)?)%$/.exec(trimmed);
	if (share) {
		const percent = Number(share[1]);
		if (!isValidPercent(percent, allowZero)) {
			return {
				message: `"${value}" is not a share from ${allowZero ? 0 : 1}% to ${MAX_PERCENT}%.`,
				ok: false,
			};
		}
		return { ok: true, size: { percent } };
	}

	const tokens = /^(\d+(?:\.\d+)?)([km])?$/i.exec(trimmed);
	if (tokens) {
		const unit = tokens[2] ? tokens[2].toLowerCase() : "k";
		const scale = unit === "m" ? 1_000_000 : 1_000;
		const count = Math.round(Number(tokens[1]) * scale);
		if ((allowZero ? count >= 0 : count > 0) && count <= DECLARED_CONTEXT) {
			return { ok: true, size: { tokens: count } };
		}
	}

	return {
		message: `"${value}" is not a ${subject}: give a size in thousands, like 20 for 20k, or a share like 10%.`,
		ok: false,
	};
}

function parseBuffer(value) {
	return parseSizeOrShare(value, "buffer", true);
}

function parseLimit(value) {
	return parseSizeOrShare(value, "context limit");
}

function parseContextKeep(value) {
	return parseSizeOrShare(value, "rolling keep");
}

function parseUnknownWindow(value) {
	const trimmed = value.trim();
	if (trimmed === "") return { ok: true, size: undefined };
	const tokens = /^(\d+(?:\.\d+)?)([km])?$/i.exec(trimmed);
	if (tokens) {
		const unit = tokens[2] ? tokens[2].toLowerCase() : "k";
		const scale = unit === "m" ? 1_000_000 : 1_000;
		const count = Math.round(Number(tokens[1]) * scale);
		if (count > 0 && count <= DECLARED_CONTEXT) {
			return { ok: true, size: { tokens: count } };
		}
	}
	return {
		message: `"${value}" is not an unpublished window size: give a size in thousands, like 20 for 20k, or with a k or m suffix.`,
		ok: false,
	};
}

function unknownWindowTokens(value) {
	const parsed = parseUnknownWindow(value);
	return parsed.ok && parsed.size ? parsed.size.tokens : 0;
}

function measure(size, base) {
	return "tokens" in size
		? size.tokens
		: Math.round((base * size.percent) / 100);
}

function compactionReserve(input) {
	const requested =
		input.buffer === undefined
			? Math.max(Math.round(input.ceiling / 10), MIN_COMPACT_BUFFER)
			: measure(input.buffer, input.ceiling) <= 0
				? 0
				: Math.max(measure(input.buffer, input.ceiling), MIN_COMPACT_BUFFER);
	return Math.min(requested, Math.round(input.ceiling / 4));
}

function effectiveThreshold(input) {
	const real =
		typeof input.realContext === "number" && input.realContext > 0
			? input.realContext
			: undefined;

	const chosen =
		input.modelLimit !== undefined
			? measure(input.modelLimit, real !== undefined ? real : DECLARED_CONTEXT)
			: measure(
					input.globalLimit !== undefined
						? input.globalLimit
						: { percent: DEFAULT_PERCENT },
					DECLARED_CONTEXT,
				);

	const holds = real !== undefined ? real : DECLARED_CONTEXT;
	const ceiling = Math.min(chosen, holds);

	if (
		chosen < holds &&
		(input.bufferEnforcement !== undefined
			? input.bufferEnforcement
			: "always") === "necessary"
	) {
		return ceiling;
	}

	return ceiling - compactionReserve({ buffer: input.buffer, ceiling });
}

function cutFor(limitText, bufferText, enforcement, realContext) {
	const limit = parseLimit(limitText);
	if (!limit.ok) return 0;
	const room = parseBuffer(bufferText);
	return effectiveThreshold({
		buffer: room.ok ? room.size : undefined,
		bufferEnforcement: enforcement === "necessary" ? "necessary" : "always",
		globalLimit: limit.size,
		realContext,
	});
}

function formatTokens(value) {
	if (!Number.isFinite(value) || value <= 0) return "";
	if (value < 1_000) return String(Math.round(value));
	if (value >= 1_000_000) {
		const millions = value / 1_000_000;
		return `${Number.isInteger(millions) ? millions : millions.toFixed(1)}m`;
	}
	return `${Math.round(value / 1000)}k`;
}

function bufferTokens(value) {
	const parsed = parseBuffer(value);
	return parsed.ok && parsed.size && "tokens" in parsed.size
		? parsed.size.tokens
		: 0;
}

function contextKeepTokens(value, limitTokens) {
	const parsed = parseContextKeep(value);
	if (!parsed.ok || !parsed.size) return 0;
	if ("tokens" in parsed.size) return parsed.size.tokens;
	if (typeof limitTokens !== "number" || limitTokens <= 0) return 0;
	return measure(parsed.size, limitTokens);
}

module.exports = {
	bufferTokens,
	contextKeepTokens,
	cutFor,
	formatTokens,
	MAX_PERCENT,
	parseUnknownWindow,
	unknownWindowTokens,
};
