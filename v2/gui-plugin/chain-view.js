// Row and group merging from v2/core/chain-view.ts, so a polled read keeps the
// objects that did not change instead of rebuilding every row.

function sameTarget(left, right) {
	return (
		left.providerID === right.providerID &&
		left.modelID === right.modelID &&
		left.name === right.name &&
		left.context === right.context &&
		left.resolved === right.resolved &&
		left.state === right.state
	);
}

function targetRowKey(chainKey, providerID, modelID) {
	return `${chainKey}:${providerID}:${modelID}`;
}

function targetRowLabel(target, expanded = false) {
	if (expanded) return target.resolved;
	const name = target.name || target.resolved;
	const inUse = String(target.state ?? "")
		.split(",")
		.some((part) => part.trim() === "in use");
	if (inUse && name !== target.resolved) {
		return `${name} (${target.resolved})`;
	}
	return name;
}

function matchingTarget(targets, providerID, modelID) {
	const providerTargets = targets.filter(
		(target) => target.providerID === providerID,
	);
	if (modelID) {
		return providerTargets.find(
			(target) => target.modelID === modelID || target.resolved === modelID,
		);
	}
	return providerTargets[0];
}

function sameChain(left, right) {
	return (
		left.key === right.key &&
		left.label === right.label &&
		left.package === right.package &&
		left.context === right.context &&
		left.limit === right.limit &&
		left.stored === right.stored &&
		left.targets.length === right.targets.length &&
		left.targets.every((target, index) => {
			const other = right.targets[index];
			return other !== undefined && sameTarget(target, other);
		})
	);
}

function mergeChainGroups(before, next) {
	const unchanged =
		before.length === next.length &&
		before.every((group, index) => {
			const other = next[index];
			return (
				other !== undefined &&
				group.brand === other.brand &&
				group.rows.length === other.rows.length &&
				group.rows.every((row, at) => row === other.rows[at])
			);
		});
	return unchanged ? before : next;
}

function mergeChainRows(rows, next) {
	const before = new Map(rows.map((row) => [row.key, row]));
	let unchanged = rows.length === next.length;
	const merged = next.map((row, index) => {
		const previous = before.get(row.key);
		if (previous !== undefined && sameChain(previous, row)) {
			if (rows[index] !== previous) unchanged = false;
			return previous;
		}
		unchanged = false;
		return row;
	});
	return unchanged ? rows : merged;
}

module.exports = {
	matchingTarget,
	mergeChainGroups,
	mergeChainRows,
	sameChain,
	targetRowKey,
	targetRowLabel,
};
