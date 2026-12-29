// @vitest-environment jsdom
import "./setup.ts";
import { describe, expect, it, vi } from "vitest";
import { HostBridgeError } from "@/data/desktop/contracts.ts";
import { createGatewayHostBridge } from "@/data/desktop/gateway-host-bridge.ts";
import { buildOnboardingSettingsPatch, persistCustomApiCredential } from "@/data/desktop/gateway-onboarding-client.ts";
import { jsonRes } from "./helpers/http.ts";

describe("Desktop Standalone D1: Onboarding runtime parity, custom API credential persistence", () => {
	it("writes both rootRuntime and projectRuntime when importing local coding CLIs", () => {
		const cases: ReadonlyArray<readonly [string, string]> = [
			["cli-claude-code", "claude-cli"],
			["cli-codex", "codex-cli"],
			["cli-antigravity", "agy-cli"],
			["cli-opencode", "opencode"],
		];
		for (const [cliId, expectedRuntime] of cases) {
			const patch = buildOnboardingSettingsPatch({
				workspaceDir: "/Users/alice/workspace",
				mode: "local_tools",
				imports: {
					codingCliIds: [cliId],
					modelRuntimeIds: [],
				},
			});
			expect(patch.providerKind).toBe("local_cli");
			expect(patch.rootRuntime).toBe(expectedRuntime);
			expect(patch.projectRuntime).toBe(expectedRuntime);
		}
	});

	it("persists custom API key via POST /api/settings/provider-keys (never /api/settings) with D2 payload, validates response, and degrades gracefully on 404/501", async () => {
		const secretKey = "sk-proj-" + "never-in-settings-123456789";
		const calls: Array<{ url: string; method: string; body: string }> = [];

		const okFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			const method = init?.method ?? "GET";
			const body = String(init?.body ?? "");
			calls.push({ url, method, body });
			if (url.endsWith("/api/settings/provider-keys") && method === "POST") {
				return jsonRes({ ok: true }, 200);
			}
			if (url.endsWith("/api/settings") && method === "PUT") {
				return jsonRes({ ok: true, models: ["gpt-4.1"], settings: { onboardingCompleted: true } });
			}
			return jsonRes({ ok: true, nodes: [] });
		}) as unknown as typeof fetch;

		const bridge = createGatewayHostBridge({ fetchImpl: okFetch, eventSourceImpl: null });
		await bridge.completeOnboarding!({
			workspaceDir: "/Users/alice/workspace",
			mode: "custom_api",
			protocol: "openai",
			baseUrl: "https://api.openai.com/v1",
			model: "gpt-4.1",
			apiKey: secretKey,
		});

		const credCall = calls.find((c) => c.url.endsWith("/api/settings/provider-keys"));
		expect(credCall?.method).toBe("POST");
		const parsedCred = JSON.parse(credCall!.body) as Record<string, unknown>;
		expect(parsedCred).toMatchObject({
			provider: "openai",
			protocol: "openai",
			baseUrl: "https://api.openai.com/v1",
			apiKey: secretKey,
			model: "gpt-4.1",
			setAsRuntime: false,
		});
		expect(parsedCred.apiMode).toBeUndefined();
		const settingsPut = calls.find((c) => c.url.endsWith("/api/settings") && c.method === "PUT");
		expect(settingsPut).toBeDefined();
		expect(settingsPut!.body).not.toContain(secretKey);

		// Non-official custom host maps to provider: 'custom' + apiMode
		calls.length = 0;
		await bridge.completeOnboarding!({
			workspaceDir: "/Users/alice/workspace",
			mode: "custom_api",
			protocol: "anthropic",
			baseUrl: "https://proxy.acme.dev/v1",
			model: "claude-sonnet-4-5",
			apiKey: secretKey,
		});
		const customCredCall = calls.find((c) => c.url.endsWith("/api/settings/provider-keys"));
		expect(customCredCall?.method).toBe("POST");
		expect(JSON.parse(customCredCall!.body)).toMatchObject({
			provider: "custom",
			protocol: "anthropic",
			apiMode: "anthropic",
			baseUrl: "https://proxy.acme.dev/v1",
			apiKey: secretKey,
			model: "claude-sonnet-4-5",
			setAsRuntime: false,
		});

		calls.length = 0;
		await bridge.completeOnboarding!({
			workspaceDir: "/Users/alice/workspace",
			mode: "custom_api",
			protocol: "openai",
			baseUrl: "https://proxy.acme.dev/v1",
			apiKey: secretKey,
		});
		const customOpenAiCall = calls.find((c) => c.url.endsWith("/api/settings/provider-keys"));
		expect(JSON.parse(customOpenAiCall!.body)).toMatchObject({
			provider: "custom",
			protocol: "openai",
			apiMode: "chat",
			setAsRuntime: false,
		});

		// 404/501 -> fails closed (P1-04/P1-11: never silently complete when credential endpoint is unavailable)
		await expect(
			persistCustomApiCredential(
				{
					workspaceDir: "/Users/alice/workspace",
					mode: "custom_api",
					protocol: "openai",
					baseUrl: "https://api.openai.com/v1",
					apiKey: secretKey,
				},
				{
					fetchImpl: vi.fn(async () => jsonRes({ error: "not_found" }, 404)) as unknown as typeof fetch,
					urlFor: (p) => p,
				},
			),
		).rejects.toThrow("服务连接暂时异常，请确认本地服务正在运行后重试");

		// 500 -> fails closed and redacts secret key from error message
		await expect(
			persistCustomApiCredential(
				{
					workspaceDir: "/Users/alice/workspace",
					mode: "custom_api",
					protocol: "openai",
					baseUrl: "https://api.openai.com/v1",
					apiKey: secretKey,
				},
				{
					fetchImpl: vi.fn(async () => jsonRes({ error: `vault write failed for ${secretKey}` }, 500)) as unknown as typeof fetch,
					urlFor: (p) => p,
				},
			),
		).rejects.toSatisfy((err: unknown) => {
			return err instanceof HostBridgeError && err.code === "unavailable" && !err.message.includes(secretKey);
		});
	});

});
