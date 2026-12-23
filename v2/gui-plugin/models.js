// Brand grouping from v2/core/models.ts, without the model-matching helpers the
// panel never calls.

function modelBrand(label) {
	// A path prefix names the vendor, not the brand: `deepseek/deepseek-…` is
	// DeepSeek's own model under DeepSeek's own namespace.
	const withoutVendor = label.trim().split("/").slice(1).join("/") || label;
	const first = withoutVendor.trim().split(/\s+/)[0] || withoutVendor;
	const head = first.split("-")[0] || first;
	const stripped = head.replace(/[\d.].*$/, "").replace(/[^A-Za-z]+$/, "");
	if (stripped.length >= 2) return stripped;
	return head.length > 0 ? head : first;
}

function groupByBrand(rows) {
	const groups = new Map();
	for (const row of rows) {
		const brand = modelBrand(row.label);
		const key = brand.toLowerCase();
		const group = groups.get(key) || { brand, rows: [] };
		if (!/[A-Z]/.test(group.brand) && /[A-Z]/.test(brand)) {
			group.brand = brand;
		}
		group.rows.push(row);
		groups.set(key, group);
	}

	const compare = (a, b) =>
		a.localeCompare(b, undefined, { sensitivity: "base" });

	const entered = [...groups.values()]
		.filter((group) => group.rows.length > 1)
		.sort((a, b) => compare(a.brand, b.brand))
		.map((group) => ({ brand: group.brand, rows: group.rows }));

	const singles = [...groups.values()]
		.filter((group) => group.rows.length === 1)
		.flatMap((group) => group.rows)
		.sort((a, b) => compare(a.label, b.label))
		.map((row) => ({ rows: [row] }));

	return [...entered, ...singles];
}

module.exports = { groupByBrand, modelBrand };
