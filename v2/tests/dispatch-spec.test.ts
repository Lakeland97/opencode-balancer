import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";

import {
	DISPATCH_GLOBAL,
	DISPATCH_HEADER,
	DISPATCH_KIND_HEADER,
	DISPATCH_PACKAGE,
	DISPATCH_PROVIDER_ID,
	targetTools,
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

	test("target tools drop freeform markers so compatible upstreams get a function schema", () => {
		class CanonicalTool {
			description: string;
			freeform?: unknown;
			inputSchema: Record<string, unknown>;
			name: string;
			type: string;
			constructor(input: Record<string, unknown>) {
				this.description = String(input.description ?? "");
				this.freeform = input.freeform;
				this.inputSchema = (input.inputSchema ?? {}) as Record<string, unknown>;
				this.name = String(input.name ?? "");
				this.type = String(input.type ?? "tool");
			}
		}
		const freeform = new CanonicalTool({
			description: "run code",
			freeform: { type: "text" },
			inputSchema: {
				properties: { code: { type: "string" } },
				required: ["code"],
				type: "object",
			},
			name: "execute",
			type: "tool",
		});
		const native = {
			freeform: { type: "text" },
			name: "native_custom",
			native: { api: "responses" },
			type: "tool",
		};
		const namespace = {
			name: "mcp",
			tools: [freeform],
			type: "namespace",
		};
		const tools = [freeform, native, namespace];
		const stripped = targetTools(tools) as unknown[];
		expect(stripped).not.toBe(tools);
		const execute = stripped[0] as CanonicalTool & {
			freeform?: unknown;
			name?: string;
			inputSchema?: unknown;
		};
		expect(execute).toBeInstanceOf(CanonicalTool);
		expect(execute.name).toBe("execute");
		expect(execute.inputSchema).toEqual(freeform.inputSchema);
		expect("freeform" in execute).toBe(false);
		expect(freeform.freeform).toEqual({ type: "text" });
		expect(stripped[1]).toBe(native);
		const nested = stripped[2] as { tools: CanonicalTool[] };
		expect(nested).not.toBe(namespace);
		expect(nested.tools[0]).toBeInstanceOf(CanonicalTool);
		expect("freeform" in (nested.tools[0] as CanonicalTool)).toBe(false);
		const nativeOnly = targetTools([native]) as unknown[];
		expect(nativeOnly[0]).toBe(native);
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
