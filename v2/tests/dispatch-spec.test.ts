import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";

import {
	DISPATCH_GLOBAL,
	DISPATCH_HEADER,
	DISPATCH_KIND_HEADER,
	DISPATCH_PACKAGE,
	DISPATCH_PROVIDER_ID,
} from "../server/dispatch-spec";

describe("dispatch contract", () => {
	test("the package URL points at the file beside the spec", () => {
		expect(DISPATCH_PACKAGE.startsWith("file://")).toBe(true);
		expect(DISPATCH_PACKAGE.endsWith("dispatch-provider.ts")).toBe(true);
		expect(existsSync(new URL(DISPATCH_PACKAGE))).toBe(true);
	});

	test("the internal identity is stable", () => {
		expect(DISPATCH_PROVIDER_ID).toBe("balancer");
		expect(DISPATCH_HEADER).toBe("x-balancer-dispatch");
		expect(DISPATCH_KIND_HEADER).toBe("x-balancer-kind");
		expect(DISPATCH_GLOBAL as symbol).toBe(
			Symbol.for("opencode-balancer.dispatch"),
		);
	});

	test("changed production files keep no wire allowlist", () => {
		const root = `${import.meta.dir}/../server`;
		for (const file of [
			"dispatch.ts",
			"dispatch-provider.ts",
			"dispatch-spec.ts",
		]) {
			const path = `${root}/${file}`;
			if (!existsSync(path)) continue;
			const source = readFileSync(path, "utf8");
			for (const banned of ["WIRE_FAMILIES", "sameWire", "wireFamilyOf"]) {
				expect(source).not.toContain(banned);
			}
		}
	});
});
