// @vitest-environment jsdom
import "./setup.ts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import type { LeafDesktopHostBridge, OnboardingCompleteRequest, OnboardingStatus } from "@/data/desktop/contracts.ts";
import { ColdStartOnboardingWizard } from "@/features/settings/onboarding/ColdStartOnboardingWizard.tsx";
import { persistCustomApiCredential, runGatewayConnectivityCheck } from "@/data/desktop/gateway-onboarding-client.ts";
import { createMockHostBridge } from "./helpers/mock-bridge.ts";
import { makeScanSnapshot } from "./helpers/fixtures.ts";

afterEach(() => {
	cleanup();
});

function makeBridge(overrides: Partial<LeafDesktopHostBridge> = {}): LeafDesktopHostBridge {
	const base = createMockHostBridge();
	const emptyScan = makeScanSnapshot({
		platform: "macos",
		codingClis: [],
		localModels: [],
		warnings: [],
	});
	const status: OnboardingStatus = {
		configured: false,
		workspaceDir: "/Users/demo/LeafAgent",
		configuredRuntimeCount: 0,
		configuredModels: [],
		providerKind: null,
		providerBaseUrl: null,
		onboardingCompleted: false,
		platform: "macos",
	};
	return {
		...base,
		scanLocalTools: async () => emptyScan,
		getOnboardingStatus: async () => status,
		...overrides,
	};
}

describe("domestic model presets, verifiedBaseUrl sync, and saveOnProbeFailure escape hatch", () => {
	it("exposes domestic provider presets in Chinese and fills matching base URLs", async () => {
		const bridge = makeBridge({
			verifyConnectivity: vi.fn(async () => ({
				ok: true,
				latencyMs: 12,
				gatewayOk: true,
				endpointChecked: "https://api.deepseek.com/v1/models",
				detail: "ok",
			})),
		});
		const { container } = render(<ColdStartOnboardingWizard bridge={bridge} />);
		await waitFor(() => {
			expect(container.querySelector('[data-mode-tab="custom_api"]')).not.toBeNull();
		});
		fireEvent.click(container.querySelector('[data-mode-tab="custom_api"]')!);

		const expectedPresets = [
			["deepseek", "DeepSeek", "https://api.deepseek.com/v1"],
			["dashscope", "通义千问 / 百炼", "https://dashscope.aliyuncs.com/compatible-mode/v1"],
			["zhipu", "智谱 GLM", "https://open.bigmodel.cn/api/paas/v4"],
			["moonshot", "月之暗面 Kimi", "https://api.moonshot.cn/v1"],
			["volcengine", "火山方舟", "https://ark.cn-beijing.volces.com/api/v3"],
		] as const;

		for (const [id, label, expectedUrl] of expectedPresets) {
			const btn = container.querySelector(`[data-api-preset="${id}"]`) as HTMLButtonElement | null;
			expect(btn, `preset ${id} should render`).not.toBeNull();
			expect(btn?.textContent).toContain(label);
			fireEvent.click(btn!);
			const input = container.querySelector("[data-baseurl-input]") as HTMLInputElement;
			expect(input.value).toBe(expectedUrl);
		}
	});

	it("syncs verifiedBaseUrl returned by probe back into Base URL input and completeOnboarding payload", async () => {
		const completed: OnboardingCompleteRequest[] = [];
		const verifyConnectivity = vi.fn(async () => ({
			ok: true,
			latencyMs: 18,
			gatewayOk: true,
			endpointChecked: "https://api.deepseek.com/v1/models",
			verifiedBaseUrl: "https://api.deepseek.com/v1",
			models: ["deepseek-chat", "deepseek-reasoner"],
			detail: "已通过本地网关成功连通 OpenAI 兼容服务端点（检测到 2 个可用模型）",
		}));
		const bridge = makeBridge({
			verifyConnectivity,
			completeOnboarding: vi.fn(async (req: OnboardingCompleteRequest) => {
				completed.push(req);
				return {
					ok: true,
					status: {
						configured: true,
						workspaceDir: req.workspaceDir,
						configuredRuntimeCount: 1,
						configuredModels: req.model ? [req.model] : [],
						providerKind: "custom" as const,
						providerBaseUrl: req.baseUrl ?? null,
						onboardingCompleted: true,
						platform: "macos" as const,
					},
				};
			}),
		});

		const { container } = render(<ColdStartOnboardingWizard bridge={bridge} />);
		await waitFor(() => {
			expect(container.querySelector('[data-mode-tab="custom_api"]')).not.toBeNull();
		});
		fireEvent.click(container.querySelector('[data-mode-tab="custom_api"]')!);

		const baseUrlInput = container.querySelector("[data-baseurl-input]") as HTMLInputElement;
		const apiKeyInput = container.querySelector("[data-apikey-input]") as HTMLInputElement;
		fireEvent.change(baseUrlInput, { target: { value: "https://api.deepseek.com" } });
		fireEvent.change(apiKeyInput, { target: { value: "sk-deepseek-1234" } });

		// 1. Clicking "测试并拉取模型" syncs verifiedBaseUrl back to the form input
		fireEvent.click(container.querySelector("[data-test-provider-btn]")!);
		await waitFor(() => {
			expect(baseUrlInput.value).toBe("https://api.deepseek.com/v1");
		});

		// 2. Even if user changes back to bare root and clicks "开始使用", verifiedBaseUrl is synced & submitted
		fireEvent.change(baseUrlInput, { target: { value: "https://api.deepseek.com" } });
		fireEvent.click(container.querySelector("[data-onboarding-verify]")!);
		await waitFor(() => {
			expect(completed.length).toBe(1);
		});
		expect(baseUrlInput.value).toBe("https://api.deepseek.com/v1");
		expect(completed[0]!.baseUrl).toBe("https://api.deepseek.com/v1");
	});

	it("shows two-step escape hatch on non-auth probe failure (404) and submits saveOnProbeFailure: true", async () => {
		const completed: OnboardingCompleteRequest[] = [];
		const verifyConnectivity = vi.fn(async () => ({
			ok: false,
			latencyMs: 25,
			gatewayOk: true,
			statusCode: 404,
			endpointChecked: "https://no-models.cn.example/v1/models",
			detail: "模型端点路径不存在（HTTP 404，已探测 https://no-models.cn.example/v1/models），请检查 Base URL 是否包含正确版本路径",
		}));
		const bridge = makeBridge({
			verifyConnectivity,
			completeOnboarding: vi.fn(async (req: OnboardingCompleteRequest) => {
				completed.push(req);
				return {
					ok: true,
					status: {
						configured: true,
						workspaceDir: req.workspaceDir,
						configuredRuntimeCount: 1,
						configuredModels: req.model ? [req.model] : [],
						providerKind: "custom" as const,
						providerBaseUrl: req.baseUrl ?? null,
						onboardingCompleted: true,
						platform: "macos" as const,
					},
				};
			}),
		});

		const { container } = render(<ColdStartOnboardingWizard bridge={bridge} />);
		await waitFor(() => {
			expect(container.querySelector('[data-mode-tab="custom_api"]')).not.toBeNull();
		});
		fireEvent.click(container.querySelector('[data-mode-tab="custom_api"]')!);

		fireEvent.change(container.querySelector("[data-baseurl-input]")!, {
			target: { value: "https://no-models.cn.example/v1" },
		});
		fireEvent.change(container.querySelector("[data-apikey-input]")!, {
			target: { value: "sk-cn-valid-key" },
		});

		fireEvent.click(container.querySelector("[data-onboarding-verify]")!);
		await waitFor(() => {
			expect(container.querySelector("[data-skip-probe-save-trigger]")).not.toBeNull();
		});
		expect(verifyConnectivity).toHaveBeenCalledTimes(1);
		expect(completed.length).toBe(0);

		// Step 1 click asks for explicit confirmation without saving immediately
		fireEvent.click(container.querySelector("[data-skip-probe-save-trigger]")!);
		expect(container.querySelector("[data-skip-probe-save-confirm]")).not.toBeNull();
		expect(completed.length).toBe(0);

		// Step 2 confirm skips verifyConnectivity and passes saveOnProbeFailure: true
		fireEvent.click(container.querySelector("[data-skip-probe-save-confirm]")!);
		await waitFor(() => {
			expect(completed.length).toBe(1);
		});
		expect(verifyConnectivity).toHaveBeenCalledTimes(1);
		expect(completed[0]!.saveOnProbeFailure).toBe(true);
		expect(completed[0]!.baseUrl).toBe("https://no-models.cn.example/v1");
	});

	it("never renders escape hatch on 401/403 auth failure or invalid URL", async () => {
		for (const statusCode of [401, 403] as const) {
			cleanup();
			const bridge = makeBridge({
				verifyConnectivity: vi.fn(async () => ({
					ok: false,
					latencyMs: 15,
					gatewayOk: true,
					statusCode,
					endpointChecked: "https://api.deepseek.com/v1/models",
					detail: `模型服务鉴权失败（HTTP ${statusCode}），请检查 API Key 是否正确或已过期`,
				})),
			});

			const { container } = render(<ColdStartOnboardingWizard bridge={bridge} />);
			await waitFor(() => {
				expect(container.querySelector('[data-mode-tab="custom_api"]')).not.toBeNull();
			});
			fireEvent.click(container.querySelector('[data-mode-tab="custom_api"]')!);
			fireEvent.change(container.querySelector("[data-baseurl-input]")!, {
				target: { value: "https://api.deepseek.com/v1" },
			});
			fireEvent.change(container.querySelector("[data-apikey-input]")!, {
				target: { value: "sk-wrong-key" },
			});
			fireEvent.click(container.querySelector("[data-onboarding-verify]")!);

			await waitFor(() => {
				expect(container.textContent).toContain(`HTTP ${statusCode}`);
			});
			expect(container.querySelector("[data-skip-probe-save-trigger]")).toBeNull();
		}
	});

	it("gateway-onboarding-client forwards verifiedBaseUrl and saveOnProbeFailure", async () => {
		const verifyRes = await runGatewayConnectivityCheck(
			{
				workspaceDir: "/Users/demo/LeafAgent",
				mode: "custom_api",
				protocol: "openai",
				baseUrl: "https://api.deepseek.com",
				apiKey: "sk-1234",
			},
			{
				fetchImpl: async () =>
					Response.json({
						ok: true,
						latencyMs: 11,
						gatewayOk: true,
						providerOk: true,
						endpointChecked: "https://api.deepseek.com/v1/models",
						verifiedBaseUrl: "https://api.deepseek.com/v1",
						models: ["deepseek-chat"],
						detail: "ok",
					}),
				urlFor: (p) => `http://127.0.0.1:18789${p}`,
				connectivityTimeoutMs: 3000,
			},
		);
		expect(verifyRes.ok).toBe(true);
		expect(verifyRes.verifiedBaseUrl).toBe("https://api.deepseek.com/v1");

		const postedBodies: Record<string, unknown>[] = [];
		const saved = await persistCustomApiCredential(
			{
				workspaceDir: "/Users/demo/LeafAgent",
				mode: "custom_api",
				protocol: "openai",
				baseUrl: "https://no-models.cn.example/v1",
				model: "ep-demo-1",
				apiKey: "sk-escape-1234",
				saveOnProbeFailure: true,
			},
			{
				fetchImpl: async (_url, init) => {
					postedBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
					return Response.json({ ok: true, staged: true, stagingId: "stg_ui_1" });
				},
				urlFor: (p) => `http://127.0.0.1:18789${p}`,
			},
		);
		expect(saved.persisted).toBe(true);
		expect(postedBodies[0]?.saveOnProbeFailure).toBe(true);
	});
});
