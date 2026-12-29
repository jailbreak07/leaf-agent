// @vitest-environment jsdom
import "./setup.ts";
import { matchCustomApiPresetFromUrl } from "@/features/settings/onboarding/onboarding-model.ts";
import { render, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { ColdStartOnboardingWizard } from "@/features/settings/onboarding/ColdStartOnboardingWizard.tsx";
import { createGatewayHostBridge } from "@/data/desktop/gateway-host-bridge.ts";
import type { ExtendedOnboardingStatus } from "@/data/desktop/gateway-live-mappers.ts";
import { createMockHostBridge } from "./helpers/mock-bridge.ts";

function createBridge(status: ExtendedOnboardingStatus) {
	const base = createMockHostBridge();
	return {
		...base,
		scanLocalTools: vi.fn(async () => ({
			...(await base.scanLocalTools()),
			codingClis: [],
			localModels: [],
			warnings: [],
		})),
		getOnboardingStatus: vi.fn(async () => status),
	};
}

describe("ColdStartOnboardingWizard custom API loopback & protocol preset matching", () => {
	it("matches Ollama and LM Studio only on their canonical HTTP loopback ports and non-Anthropic paths", () => {
		expect(matchCustomApiPresetFromUrl("http://127.0.0.1:11434/v1")?.id).toBe("ollama");
		expect(matchCustomApiPresetFromUrl("http://localhost:11434/v1", "chat")?.id).toBe("ollama");
		expect(matchCustomApiPresetFromUrl("http://[::1]:11434")?.id).toBe("ollama");

		expect(matchCustomApiPresetFromUrl("http://127.0.0.1:1234/v1")?.id).toBe("lmstudio");
		expect(matchCustomApiPresetFromUrl("http://localhost:1234/v1", "chat")?.id).toBe("lmstudio");

		// Random loopback ports, HTTPS loopback proxies, custom proxy paths, and Anthropic mode must not match Ollama
		expect(matchCustomApiPresetFromUrl("http://127.0.0.1:43123/v1", "chat")).toBeNull();
		expect(matchCustomApiPresetFromUrl("http://127.0.0.1:43123/anthropic", "anthropic")).toBeNull();
		expect(matchCustomApiPresetFromUrl("http://127.0.0.1:11434/v1", "anthropic")).toBeNull();
		expect(matchCustomApiPresetFromUrl("http://127.0.0.1:11434/anthropic")).toBeNull();
		expect(matchCustomApiPresetFromUrl("https://127.0.0.1:11434/v1")).toBeNull();
		expect(matchCustomApiPresetFromUrl("http://127.0.0.1:11434/custom-gateway/v2")).toBeNull();

		// Cloud vendor presets continue to match on HTTPS default port
		expect(matchCustomApiPresetFromUrl("https://api.deepseek.com/v1")?.id).toBe("deepseek");
		expect(matchCustomApiPresetFromUrl("https://api.moonshot.cn/v1")?.id).toBe("moonshot");
		expect(matchCustomApiPresetFromUrl("https://api.anthropic.com", "anthropic")?.id).toBe("anthropic");
		expect(matchCustomApiPresetFromUrl("https://api.deepseek.com/anthropic", "anthropic")).toBeNull();
	});

	it("reopens a non-11434 loopback OpenAI-compatible proxy under generic OpenAI-compatible preset instead of Ollama", async () => {
		const status: ExtendedOnboardingStatus = {
			configured: true,
			onboardingCompleted: true,
			rootRuntime: "api",
			configuredRuntimeCount: 1,
			configuredModels: ["local-proxy-model"],
			workspaceDir: "/tmp/loopback-openai-ws",
			providerKind: "custom",
			activeProviderKind: "custom",
			providerApiMode: "chat",
			providerBaseUrl: "http://127.0.0.1:43123/v1",
			providers: [
				{
					provider: "custom",
					configured: true,
					baseUrl: "http://127.0.0.1:43123/v1",
				},
			],
			platform: "linux",
		};
		const { container } = render(
			<ColdStartOnboardingWizard bridge={createBridge(status)} initialStatus={status} embeddedInDialog />,
		);

		await waitFor(() => {
			expect(container.querySelector<HTMLInputElement>("[data-baseurl-input]")?.value).toBe(
				"http://127.0.0.1:43123/v1",
			);
		});
		expect(container.querySelector('[data-api-preset="ollama"]')?.getAttribute("data-selected")).toBe("false");
		expect(container.querySelector('[data-api-preset="openai"]')?.getAttribute("data-selected")).toBe("true");
		expect(container.querySelector<HTMLInputElement>("[data-baseurl-input]")?.placeholder).toBe(
			"https://api.openai.com/v1",
		);
		expect(container.querySelector<HTMLInputElement>("[data-model-input]")?.placeholder).not.toContain("qwen3:14b");
	});

	it("reopens a loopback Anthropic-compatible relay (including on port 11434) under Anthropic-compatible preset via live gateway bridge", async () => {
		for (const relayUrl of ["http://127.0.0.1:45123/anthropic", "http://127.0.0.1:11434/v1"]) {
			const bridge = createGatewayHostBridge({
				eventSourceImpl: null,
				fetchImpl: async (input) => {
					const path = new URL(String(input), "http://localhost").pathname;
					if (path === "/api/onboarding/status") {
						return Response.json({
							onboardingCompleted: true,
							rootRuntime: "api",
							defaultModel: "claude-sonnet-4-5",
							workspaceDir: "/tmp/loopback-anthropic-ws",
							providerKind: "custom",
							activeProviderKind: "custom",
							providerBaseUrl: relayUrl,
							providers: [
								{
									provider: "custom",
									configured: true,
									apiMode: "anthropic",
									keyFingerprint: "****1234",
									baseUrl: relayUrl,
								},
							],
						});
					}
					return Response.json({ ok: true, nodes: [], codingClis: [], localModels: [] });
				},
			});
			const { container, unmount } = render(
				<ColdStartOnboardingWizard
					bridge={bridge}
					initialStatus={bridge.getOnboardingStatus!()}
					embeddedInDialog
				/>,
			);

			await waitFor(() => {
				expect(container.querySelector<HTMLInputElement>("[data-baseurl-input]")?.value).toBe(relayUrl);
			});
			expect(container.querySelector('[data-api-preset="ollama"]')?.getAttribute("data-selected")).toBe("false");
			expect(container.querySelector('[data-api-preset="anthropic"]')?.getAttribute("data-selected")).toBe("true");
			expect(container.querySelector<HTMLInputElement>("[data-baseurl-input]")?.placeholder).toBe(
				"https://api.anthropic.com",
			);
			unmount();
		}
	});
});
