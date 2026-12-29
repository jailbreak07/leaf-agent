// @vitest-environment jsdom
import "./setup.ts";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { DESKTOP_UI_CONTRACT_VERSION } from "@/data/desktop/contracts.ts";
import {
	HOST_BRIDGE_COMMANDS,
	HOST_BRIDGE_EVENT_CHANNEL,
	createInvokeHostBridge,
	toHostBridgeError,
} from "@/data/desktop/invoke-bridge.ts";
import { tildePath } from "@/core/desktop-format.ts";
import { REDACTION_MARK, redactSecretLike } from "@/data/desktop/secrets.ts";
import { isCapabilityConfig } from "@/data/desktop/validate.ts";
import { createMockHostBridge } from "./helpers/mock-bridge.ts";

describe("desktop contract", () => {
	it("validates CapabilityConfig payloads and fails closed on malformed shapes", async () => {
		const base = await createMockHostBridge({ latencyMs: 0 }).getCapabilityConfig();
		expect(isCapabilityConfig(base)).toBe(true);
		expect(isCapabilityConfig(null)).toBe(false);
		expect(isCapabilityConfig({ ...base, nodeId: 123 })).toBe(false);
		expect(isCapabilityConfig({ ...base, paused: "yes" })).toBe(false);
	});

	it("keeps package.json and package-lock.json root versions in sync", () => {
		const uiRoot = resolve(import.meta.dirname, "../../..");
		const pkg = JSON.parse(readFileSync(resolve(uiRoot, "package.json"), "utf8")) as { version: string };
		const lock = JSON.parse(readFileSync(resolve(uiRoot, "../../package-lock.json"), "utf8")) as {
			version: string;
			packages: Record<string, { version?: string }>;
		};
		expect(pkg.version).toMatch(/^\d+\.\d+\.\d+/);

		expect(lock.packages["apps/console"]?.version).toBe(pkg.version);
	});
});

describe("secret hygiene", () => {
	it("redacts common credential shapes but leaves ordinary text alone", () => {
		const sk = `sk-${"a1".repeat(12)}`;
		const cases = [
			`postgresql://app:hunter2pass@127.0.0.1/app`,
			`--auth-token=abc123secret`,
			`--api-key abc123secret`,
			`OPENAI_API_KEY=${sk}`,
			`https://x.test/hook?token=abcdef123`,
			`Authorization: Bearer abcdefgh12345678`,
			`${'AKIA'}IOSFODNN7EXAMPLE`,
			sk,
		];
		for (const c of cases) {
			expect(redactSecretLike(c), c).toContain(REDACTION_MARK);
		}
		expect(redactSecretLike("npx -y @modelcontextprotocol/server-github")).toBe("npx -y @modelcontextprotocol/server-github");
		expect(redactSecretLike("/Users/example-user/Documents")).toBe("/Users/example-user/Documents");
		expect(redactSecretLike(redactSecretLike(cases[0]!))).toBe(redactSecretLike(cases[0]!));
	});
});

describe("mock host bridge", () => {
	it("is deterministic across instances", async () => {
		const a = await createMockHostBridge().scanLocalTools();
		const b = await createMockHostBridge().scanLocalTools();
		expect(a).toEqual(b);
		expect(a.contractVersion).toBe(DESKTOP_UI_CONTRACT_VERSION);
		expect(a.secretsUploaded).toBe(0);
		expect(a.scannedAt).toBe("2026-12-12T09:00:00.000Z");
	});

});

describe("invoke (Tauri / Gateway RPC) bridge adapter", () => {
	it("maps the sidecar RPCs to distinct commands registered by the Tauri host", async () => {
		const validConfig = await createMockHostBridge().getCapabilityConfig();
		const invoke = vi.fn(async (_cmd: string, _args?: Record<string, unknown>) => validConfig);
		const bridge = createInvokeHostBridge({ kind: "tauri", invoke });
		await bridge.panicStop({ source: "hotkey" });
		expect(invoke).toHaveBeenLastCalledWith(HOST_BRIDGE_COMMANDS.panicStop, { request: { source: "hotkey" } });
		const names = Object.values(HOST_BRIDGE_COMMANDS);
		expect(new Set(names).size).toBe(names.length);
		const rust = readFileSync(resolve(import.meta.dirname, "../../../../desktop/src-tauri/src/lib.rs"), "utf8");
		const handlers = rust.match(/tauri::generate_handler!\[([\s\S]*?)\]/)?.[1];
		for (const name of names) expect(handlers).toContain(name);
	});

	it("invokes the native workspace picker only through Tauri and accepts cancellation", async () => {
		const invoke = vi.fn(async () => null);
		const native = createInvokeHostBridge({ kind: "tauri", invoke });
		await expect(native.pickWorkspaceDirectory!()).resolves.toBeNull();
		expect(invoke).toHaveBeenCalledWith("leaf_desktop_pick_workspace_directory", undefined);
		expect(createInvokeHostBridge({ kind: "gateway", invoke }).pickWorkspaceDirectory).toBeUndefined();
	});

	it("forwards scanLocalTools({ quick }) while preserving undefined args when omitted or signal-only", async () => {
		const validScan = await createMockHostBridge().scanLocalTools();
		const invoke = vi.fn(async (_cmd: string, _args?: Record<string, unknown>) => validScan);
		const bridge = createInvokeHostBridge({ kind: "tauri", invoke });

		await bridge.scanLocalTools({ quick: true });
		expect(invoke).toHaveBeenLastCalledWith(HOST_BRIDGE_COMMANDS.scanLocalTools, { opts: { quick: true } });

		await bridge.scanLocalTools({ quick: false });
		expect(invoke).toHaveBeenLastCalledWith(HOST_BRIDGE_COMMANDS.scanLocalTools, { opts: { quick: false } });

		await bridge.scanLocalTools();
		expect(invoke).toHaveBeenLastCalledWith(HOST_BRIDGE_COMMANDS.scanLocalTools, undefined);

		const ac = new AbortController();
		await bridge.scanLocalTools({ signal: ac.signal });
		expect(invoke).toHaveBeenLastCalledWith(HOST_BRIDGE_COMMANDS.scanLocalTools, undefined);

		await bridge.scanLocalTools({ quick: true, signal: ac.signal });
		expect(invoke).toHaveBeenLastCalledWith(HOST_BRIDGE_COMMANDS.scanLocalTools, { opts: { quick: true } });
	});

	it("normalises host errors and fans events from the channel", async () => {
		const bridge = createInvokeHostBridge({
			kind: "gateway",
			invoke: async () => {
				throw { code: "fail_closed", message: "invalid payload" };
			},
			listen: (channel, handler) => {
				expect(channel).toBe(HOST_BRIDGE_EVENT_CHANNEL);
				handler({ type: "quick_dispatch_requested", request: { origin: "hotkey" } });
				handler("garbage");
				return () => undefined;
			},
		});
		await expect(bridge.getNodeStatus()).rejects.toMatchObject({ code: "fail_closed", message: "invalid payload" });
		const seen: string[] = [];
		const off = bridge.subscribe((e) => seen.push(e.type));
		off();
		expect(seen).toEqual(["quick_dispatch_requested"]);
		expect(toHostBridgeError("boom").code).toBe("unavailable");
	});
});

describe("formatters", () => {
	it("shortens paths under the home directory", () => {
		expect(tildePath("/Users/ada/code/x")).toBe("~/code/x");
	});
});
