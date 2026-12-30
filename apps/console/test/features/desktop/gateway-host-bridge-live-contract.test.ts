// @vitest-environment node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isCapabilityConfig, isNodeRuntimeStatus, isScanSnapshot } from "@leaf/platform/desktop-contracts/validate";
import { describe, expect, it, onTestFinished } from "vitest";
import { apiFetch } from "@/data/api.ts";
import { DESKTOP_UI_CONTRACT_VERSION, type OnboardingCompleteRequest } from "@/data/desktop/contracts.ts";
import { createGatewayHostBridge } from "@/data/desktop/gateway-host-bridge.ts";
import { createMockHostBridge } from "./helpers/mock-bridge.ts";
import { startRealGatewayHarness } from "./helpers/real-gateway.ts";

const cliId = "cli-codex";
const providerKeys = "/api/settings/provider-keys";

async function startDesktop({ withPool = false } = {}) {
	const gw = await startRealGatewayHarness({
		prefix: "leaf-bridge-",
		gatewayOptions: ({ dir }) => {
			const bin = path.join(dir, "bin");
			fs.mkdirSync(bin);
			const pools = path.join(dir, "slot-pools.json");
			if (withPool) {
				const slot = { id: "desktop-slot", seedHomeDir: path.join(dir, "seed-home"), enabled: true };
				fs.writeFileSync(pools, JSON.stringify({ pools: { codex: { slots: [slot] } } }));
			}
			return {
				providerKeysPath: path.join(dir, "provider-keys.json"),
				env: {
					...(withPool ? { LEAF_SLOT_POOLS_FILE: pools } : {}),
					PATH: bin, LEAF_SCAN_SKIP_SYSTEM_DIRS: "1", LEAF_SKIP_CLI_AUTH_PROBE: "1",
					// Keep discovery away from any model servers running on the developer's machine.
					OLLAMA_HOST: "http://127.0.0.1:1", LMSTUDIO_HOST: "http://127.0.0.1:1",
				},
			};
		},
	});
	onTestFinished(() => gw.cleanup());
	const live = createGatewayHostBridge({ apiBase: gw.baseUrl, eventSourceImpl: null });
	const mock = createMockHostBridge({ latencyMs: 0, window: { platform: "linux" } });
	// Settings and Autopilot use apiFetch directly in Console, outside the host bridge.
	const request = (route: string, method: "GET" | "POST" | "PUT" | "DELETE" = "GET", body?: unknown) =>
		apiFetch<Record<string, unknown>>(gw.baseUrl + route, { method, body });
	return { gw, live, mock, request };
}

describe("GatewayHostBridge over loopback", () => {
	it("reads cold-start, capability and node state, then mints a pairing code", async () => {
		const { gw, live, mock } = await startDesktop();
		for (const bridge of [live, mock]) {
			const onboarding = await bridge.getOnboardingStatus!();
			expect(onboarding).toMatchObject({
				configured: false, onboardingCompleted: false, workspaceDir: null,
				configuredRuntimeCount: 0, configuredModels: [], providerKind: null,
				providerBaseUrl: null, platform: expect.any(String),
			});
			if (bridge === live) {
				expect(onboarding).toMatchObject({
					suggestedWorkspaceDir: expect.any(String), workspaceValid: expect.any(Boolean), workspaceExists: expect.any(Boolean),
				});
			}
			const config = await bridge.getCapabilityConfig();
			expect(isCapabilityConfig(config)).toBe(true);
			expect(config).toMatchObject({ panic: { engaged: false }, desktopControl: { panicHotkey: expect.any(String) } });
			const status = await bridge.getNodeStatus();
			expect(isNodeRuntimeStatus(status)).toBe(true);
			expect(status).toMatchObject({ nodeId: config.nodeId, online: true, paused: false, activeTaskCount: expect.any(Number) });
			const paired = await bridge.listPairedNodes!();
			expect(paired).toMatchObject({
				nodes: [], network: { bindHost: "127.0.0.1", port: expect.any(Number), isLoopback: true, lanAddresses: expect.any(Array) },
			});
			const code = await bridge.createNodePairCode!({ deviceLabel: "contract-test", ttlMs: 60_000 });
			expect(code).toMatchObject({
				pairId: expect.stringMatching(/\S/), code: expect.stringMatching(/\S/),
				createdAt: expect.any(Number), expiresAt: expect.any(Number), deviceLabel: "contract-test",
			});
			expect(code.expiresAt - code.createdAt).toBe(60_000);
		}
		expect((await live.listPairedNodes!()).network?.port).toBe(gw.stack.port);
	});

	it("discovers a CLI on the isolated PATH and projects its local model through the real catalog endpoint", async () => {
		const { gw, live, mock } = await startDesktop();
		const windows = process.platform === "win32";
		const executable = path.join(gw.dir, "bin", windows ? "codex.cmd" : "codex");
		fs.writeFileSync(executable, windows ? "@exit /b 0\r\n" : "#!/bin/sh\nexit 0\n", { mode: 0o755 });
		fs.mkdirSync(path.join(gw.homeDir, ".codex"), { recursive: true });
		fs.writeFileSync(path.join(gw.homeDir, ".codex", "config.toml"), 'model = "local-contract-model"\n');
		const probe = { cliId, workspaceDir: gw.stack.workDir, catalogMode: "preview" } as const;
		for (const bridge of [live, mock]) {
			const scan = await bridge.scanLocalTools({ quick: true });
			expect(isScanSnapshot(scan)).toBe(true);
			expect(scan).toMatchObject({
				contractVersion: DESKTOP_UI_CONTRACT_VERSION, nodeName: expect.any(String),
				platform: expect.any(String), scannedAt: expect.any(String),
			});
			const cli = scan.codingClis.find(c => c.id === cliId);
			expect(cli).toMatchObject({
				name: expect.any(String), binaryPath: expect.any(String), readiness: expect.any(String),
				alreadyImported: false, configuredModel: expect.any(String), suggestedModels: expect.any(Array),
			});
			const catalog = await bridge.fetchCliModels!(probe);
			expect(catalog).toMatchObject({
				ok: true, cliId, source: expect.any(String), authState: expect.any(String),
				defaultModel: cli?.configuredModel, latencyMs: expect.any(Number), cached: expect.any(Boolean),
			});
			expect(catalog.models).toContainEqual(expect.objectContaining({
				id: cli?.configuredModel, isDefault: true, source: catalog.source,
			}));
			if (bridge === live) {
				expect(fs.realpathSync(cli!.binaryPath)).toBe(fs.realpathSync(executable));
				expect(catalog).toMatchObject({ preview: true, source: "local_config", defaultModel: "local-contract-model" });
			}
		}
	});

	it("commits a staged API credential, inspects the workspace and persists autopilot changes", async () => {
		const { gw, live, mock, request } = await startDesktop();
		const apiKey = "fixture-" + crypto.randomUUID();
		const workspaceDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "leaf-workspace-")));
		onTestFinished(() => fs.rmSync(workspaceDir, { recursive: true, force: true }));
		const options: OnboardingCompleteRequest = {
			mode: "custom_api", protocol: "openai", provider: "custom", workspaceDir,
			model: "contract-model", baseUrl: gw.baseUrl + "/v1", apiKey,
		};
		for (const bridge of [live, mock]) {
			const completed = await bridge.completeOnboarding!(options);
			expect(completed).toMatchObject({
				ok: true, status: {
					configured: true, onboardingCompleted: true, workspaceDir: options.workspaceDir, configuredRuntimeCount: 1,
					configuredModels: expect.arrayContaining([options.model]), providerBaseUrl: options.baseUrl,
					rootRuntime: "api", activeProviderKind: "custom", providerApiMode: "chat",
					providers: [expect.objectContaining({ provider: "custom", configured: true, baseUrl: options.baseUrl })],
				},
			});
			expect(JSON.stringify(completed)).not.toContain(apiKey);
		}
		const status = await live.getOnboardingStatus!();
		expect(status).toMatchObject({
			configured: true, onboardingCompleted: true, workspaceDir: options.workspaceDir, configuredRuntimeCount: 1,
			workspaceExists: true, workspaceValid: true, workspaceError: null,
		});
		const keys = await request(providerKeys);
		expect(keys.providers).toContainEqual(expect.objectContaining({
			provider: "custom", configured: true, apiMode: "chat", keyFingerprint: "****" + apiKey.slice(-4),
		}));
		expect(JSON.stringify([keys, status, await request("/api/settings")])).not.toContain(apiKey);
		expect(fs.readFileSync(gw.stack.settingsPath, "utf8")).not.toContain(apiKey);
		for (const [action, mode] of [["continuous", "continuous"], ["stop", "daily"]]) {
			expect(await request("/api/autopilot", "POST", { action })).toMatchObject({ ok: true, mode });
			expect(await request("/api/autopilot")).toMatchObject({ ok: true, mode });
		}
		expect(await request(providerKeys + "/custom", "DELETE")).toMatchObject({ ok: true, removed: true });
		expect((await request(providerKeys)).providers).toEqual([]);
		const cleared = await live.getOnboardingStatus!();
		expect(cleared.providers ?? []).toEqual([]);
		expect(cleared.providerBaseUrl).toBeNull();
	});

	it("creates, edits and removes one OpenAI-compatible profile without exposing keys or clearing its neighbor", async () => {
		const { gw, request } = await startDesktop();
		const apiKey = "fixture-" + crypto.randomUUID();
		const profile = {
			provider: "custom", apiMode: "chat", profileId: "desktop", baseUrl: gw.baseUrl + "/v1",
			model: "first-model", setAsRuntime: false,
		};
		const saved = await request(providerKeys, "POST", { ...profile, apiKey });
		expect(JSON.stringify(saved)).not.toContain(apiKey);
		const summary = { provider: "custom", profileId: "desktop", configured: true, keyFingerprint: "****" + apiKey.slice(-4) };
		expect((await request(providerKeys)).providers).toContainEqual(expect.objectContaining({ ...summary, model: "first-model" }));
		const neighbor = { ...profile, profileId: "other", baseUrl: gw.baseUrl + "/other/v1" };
		await request(providerKeys, "POST", { ...neighbor, apiKey: "other-" + crypto.randomUUID() });
		const updated = await request(providerKeys, "PUT", { ...profile, model: "second-model" });
		expect(JSON.stringify(updated)).not.toContain(apiKey);
		expect((await request(providerKeys)).providers).toContainEqual(expect.objectContaining({ ...summary, model: "second-model" }));
		const removed = await request(providerKeys + "/custom?profileId=desktop", "DELETE");
		expect(removed).toMatchObject({ ok: true, removed: true, profileId: "desktop" });
		expect((await request(providerKeys)).providers).toEqual([expect.objectContaining({ profileId: "other", configured: true })]);
	});

	it("reads runtime slots and round-trips per-CLI concurrency and UI preferences independently", async () => {
		const { request } = await startDesktop({ withPool: true });
		const pool = await request("/api/runtime-pools");
		expect(pool.slots).toContainEqual(expect.objectContaining({ cli: "codex", slotId: "desktop-slot" }));
		const cliMaxConcurrent = { [cliId]: 3, "cli-claude-code": 2 };
		const uiPrefs = { theme: "dark", hints: false };
		await request("/api/settings", "PUT", { settings: { cliMaxConcurrent } });
		await request("/api/settings", "PUT", { settings: { uiPrefs } });
		expect((await request("/api/settings")).settings).toMatchObject({ maxConcurrent: 5, cliMaxConcurrent, uiPrefs });
	});
});
