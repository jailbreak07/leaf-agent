// @vitest-environment jsdom
import "./setup.ts";
import { fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ColdStartOnboardingWizard } from "@/features/settings/onboarding/ColdStartOnboardingWizard.tsx";
import { probeOnboardingStatusLight } from "@/features/settings/onboarding-status.ts";
import { createGatewayHostBridge } from "@/data/desktop/gateway-host-bridge.ts";
import { createMockHostBridge } from "./helpers/mock-bridge.ts";
import type { ExtendedOnboardingStatus } from "@/data/desktop/gateway-live-mappers.ts";

function createBridge(status?: ExtendedOnboardingStatus) {
	const base = createMockHostBridge();
	return {
		...base,
		scanLocalTools: vi.fn(async () => ({
			...(await base.scanLocalTools()),
			codingClis: [],
			localModels: [],
			warnings: [],
		})),
		getOnboardingStatus: vi.fn(async (): Promise<ExtendedOnboardingStatus> =>
			status ?? {
				configured: false,
				onboardingCompleted: false,
				configuredRuntimeCount: 0,
				configuredModels: [],
				workspaceDir: null,
				providerKind: null,
				providerBaseUrl: null,
				platform: "linux",
			},
		),
	};
}

describe("ColdStartOnboardingWizard echoes active API configuration on reopen", () => {
	it.each(["custom", "anthropic"])("reuses the saved %s relay key for discovery and launch only at the original origin", async (provider) => {
		const baseUrl = "https://my-relay.example/v1";
		const model = "claude-opus-4-1";
		const probes: Record<string, unknown>[] = [];
		const staged: Record<string, unknown>[] = [];
		const writes: Record<string, unknown>[] = [];
		const bridge = createGatewayHostBridge({
			eventSourceImpl: null,
			fetchImpl: async (input, init) => {
				const path = new URL(String(input), "http://localhost").pathname;
				const body = JSON.parse(String(init?.body ?? "{}"));
				if (path === "/api/onboarding/status") return Response.json({
					onboardingCompleted: true, rootRuntime: "api", defaultModel: model, workspaceDir: "/tmp/relay-ws",
					providerKind: "anthropic", activeProviderKind: provider, providerBaseUrl: baseUrl,
					providers: [{ provider, apiMode: "anthropic", keyFingerprint: "redacted", baseUrl }],
				});
				if (path === "/api/onboarding/verify-provider") {
					probes.push(body);
					return Response.json({ ok: true, gatewayOk: true, providerOk: true, models: [model] });
				}
				if (path === "/api/settings/provider-keys") {
					staged.push(body);
					return Response.json({ ok: true, stagingId: "stage-5171" });
				}
				if (path === "/api/settings" && init?.method === "PUT") writes.push(body.settings);
				return Response.json({ ok: true, settings: body.settings ?? {}, nodes: [], codingClis: [] });
			},
		});
		const onComplete = vi.fn();
		const view = render(<ColdStartOnboardingWizard bridge={bridge} initialStatus={bridge.getOnboardingStatus!()} embeddedInDialog onComplete={onComplete} />);
		const key = await view.findByPlaceholderText("已保存密钥，留空保持不变");
		const url = view.container.querySelector("[data-baseurl-input]")!;
		const launch = view.getByRole("button", { name: "验证并进入主对话" });
		const test = view.getByRole("button", { name: "测试并拉取模型" });
		expect(key).toHaveValue("");
		expect(launch).toBeEnabled();
		fireEvent.change(url, { target: { value: "https://my-relay.example:444/v1" } });
		expect(key).toBeRequired();
		expect(launch).toBeDisabled();
		fireEvent.click(test);
		expect(probes).toHaveLength(0);
		expect(view.getByText("请先填写 API Key")).toBeInTheDocument();
		fireEvent.change(url, { target: { value: "https://my-relay.example/other" } });
		expect(key).not.toBeRequired();
		fireEvent.click(test);
		await view.findByText(/获取到 1 个可用模型/);
		fireEvent.click(launch);
		await waitFor(() => expect(onComplete).toHaveBeenCalledOnce());
		expect(probes).toHaveLength(2);
		for (const probe of probes) {
			expect(probe).toMatchObject({ providerKind: "anthropic", provider, baseUrl: "https://my-relay.example/other" });
			expect(probe).not.toHaveProperty("apiKey");
		}
		expect(staged).toHaveLength(1);
		expect(staged[0]).toMatchObject({ provider, protocol: "anthropic", stage: true });
		if (provider === "custom") expect(staged[0]?.apiMode).toBe("anthropic");
		expect(staged[0]).not.toHaveProperty("apiKey");
		expect(writes[0]).toMatchObject({ providerKeyStagingId: "stage-5171", activeProviderKind: provider, rootRuntime: "api" });
	});

	it("hydrates custom relay URL, custom model input, and workspace from initialStatus", async () => {
		const status: ExtendedOnboardingStatus = {
			configured: true,
			onboardingCompleted: true,
			rootRuntime: "api",
			configuredRuntimeCount: 1,
			configuredModels: ["qwen3-coder-custom"],
			workspaceDir: "/tmp/custom-ws",
			providerKind: "custom",
			providerBaseUrl: "https://my-relay.example/v1",
			platform: "linux",
		};
		const { container } = render(<ColdStartOnboardingWizard bridge={createBridge(status)} initialStatus={status} />);

		await waitFor(() => {
			expect(container.querySelector<HTMLInputElement>("[data-baseurl-input]")?.value).toBe("https://my-relay.example/v1");
		});
		expect(container.querySelector<HTMLInputElement>("[data-model-input]")?.value).toBe("qwen3-coder-custom");
		expect(container.querySelector<HTMLInputElement>("[data-workspace-input]")?.value).toBe("/tmp/custom-ws");
		expect(container.querySelector("[data-apikey-input]")).toBeRequired();
	});

	it("hydrates Anthropic preset and protocol for official Anthropic or anthropic-mode custom relay", async () => {
		const status: ExtendedOnboardingStatus = {
			configured: true,
			onboardingCompleted: true,
			rootRuntime: "api",
			configuredRuntimeCount: 1,
			configuredModels: ["claude-opus-5-6"],
			workspaceDir: "/tmp/anth-ws",
			providerKind: "anthropic",
			providerBaseUrl: null,
			platform: "linux",
		};
		const { container } = render(<ColdStartOnboardingWizard bridge={createBridge(status)} initialStatus={status} />);

		await waitFor(() => {
			expect(container.querySelector<HTMLInputElement>("[data-baseurl-input]")?.value).toBe("https://api.anthropic.com");
		});
		expect(container.querySelector('[data-api-preset="anthropic"]')?.getAttribute("data-selected")).toBe("true");
		expect(container.querySelector<HTMLSelectElement>('[data-model-select="custom_api"]')?.value).toBe("claude-opus-5-6");
	});

	it("supports async initialStatus Promise and never overwrites user edits after interaction", async () => {
		let resolveStatus!: (v: ExtendedOnboardingStatus) => void;
		const statusPromise = new Promise<ExtendedOnboardingStatus>((r) => {
			resolveStatus = r;
		});
		const { container } = render(<ColdStartOnboardingWizard bridge={createBridge()} initialStatus={statusPromise} />);

		// User switches to custom_api and starts typing before async status resolves
		fireEvent.click(container.querySelector('[role="tab"]:last-of-type')!);
		const urlInput = container.querySelector<HTMLInputElement>("[data-baseurl-input]")!;
		fireEvent.change(urlInput, { target: { value: "https://typed-by-user.example/v1" } });

		resolveStatus({
			configured: true,
			onboardingCompleted: true,
			rootRuntime: "api",
			configuredRuntimeCount: 1,
			configuredModels: ["deepseek-chat"],
			workspaceDir: "/tmp/late-ws",
			providerKind: "custom",
			providerBaseUrl: "https://api.deepseek.com/v1",
			platform: "linux",
		});

		await waitFor(() => {
			expect(container.querySelector<HTMLInputElement>("[data-workspace-input]")?.value).toBe("/tmp/late-ws");
		});
		// User's manually typed URL must NOT be clobbered
		expect(container.querySelector<HTMLInputElement>("[data-baseurl-input]")?.value).toBe("https://typed-by-user.example/v1");
	});

	afterEach(() => {
		vi.unstubAllGlobals();
	});

	it.each([
		["openai", "https://api.openai.com/v1", "gpt-6.2-sol"],
		["anthropic", "https://api.anthropic.com", "claude-sonnet-5-6"],
		["gemini", "https://generativelanguage.googleapis.com/v1beta/openai", "gemini-3.8-flash"],
	] as const)(
		"recognizes saved %s provider-keys.json credential via probeOnboardingStatusLight on first auto-open",
		async (provider, expectedBaseUrl, defaultModel) => {
			const fetchImpl: typeof fetch = async (input) => {
				const pathname = new URL(String(input), "http://localhost").pathname;
				if (pathname === "/api/onboarding/status") {
					return Response.json({
						ok: true,
						configured: false,
						onboardingCompleted: false,
						configuredRuntimeCount: 0,
						configuredModels: [],
						rootRuntime: "api",
						providerKind: provider,
						activeProviderKind: null,
						providerBaseUrl: null,
						defaultModel,
						workspaceDir: null,
						suggestedWorkspaceDir: "/tmp/setup-ws",
						workspaceExists: true,
						platform: "linux",
						providers: [
							{ provider, configured: true, source: "provider-keys.json", keyFingerprint: "redacted" },
						],
					});
				}
				return Response.json({ ok: true, settings: {}, nodes: [], codingClis: [], localModels: [] });
			};
			vi.stubGlobal("fetch", fetchImpl);
			const light = await probeOnboardingStatusLight();
			expect(light?.providers).toEqual([{ provider, configured: true }]);
			const bridge = createGatewayHostBridge({ fetchImpl, eventSourceImpl: null });
			const view = render(
				<ColdStartOnboardingWizard bridge={bridge} initialStatus={light!} embeddedInDialog />,
			);
			const key = await view.findByPlaceholderText("已保存密钥，留空保持不变");
			expect(key).not.toBeRequired();
			expect(view.container.querySelector<HTMLInputElement>("[data-baseurl-input]")?.value).toBe(expectedBaseUrl);
			expect(view.getByRole("button", { name: "验证并进入主对话" })).toBeEnabled();
		},
	);

	it("enables local non-managed env credentials at matching origin, blocks cross-origin and managedRuntime env inheritance, and backfills partial initialStatus", async () => {
		const verifyBodies: Array<Record<string, unknown>> = [];
		const providerKeyBodies: Array<Record<string, unknown>> = [];
		const envOnlyFetch: typeof fetch = async (input, init) => {
			const pathname = new URL(String(input), "http://localhost").pathname;
			if (pathname === "/api/onboarding/status") {
				return Response.json({
					ok: true,
					configured: false,
					onboardingCompleted: false,
					configuredRuntimeCount: 0,
					configuredModels: [],
					rootRuntime: "api",
					providerKind: "openai",
					providerBaseUrl: null,
					suggestedWorkspaceDir: "/tmp/env-ws",
					workspaceExists: true,
					platform: "linux",
					providers: [{ provider: "openai", configured: true, source: "env", apiKeyEnv: "OPENAI_API_KEY", keyFingerprint: "redacted" }],
				});
			}
			if (pathname === "/api/onboarding/verify-provider") {
				verifyBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
				return Response.json({
					ok: true,
					latencyMs: 12,
					gatewayOk: true,
					providerOk: true,
					endpointChecked: "https://api.openai.com/v1/chat/completions",
					verifiedBaseUrl: "https://api.openai.com/v1",
					models: ["gpt-6.2-sol"],
					workspaceExists: true,
					workspaceValid: true,
					detail: "ok",
				});
			}
			if (pathname === "/api/settings/provider-keys") {
				providerKeyBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
				return Response.json({ ok: true, staged: true, stagingId: "stg-env-1", provider: "openai" });
			}
			if (pathname === "/api/settings" && init?.method === "PUT") {
				return Response.json({
					ok: true,
					settings: {
						onboardingCompleted: true,
						rootRuntime: "api",
						providerKind: "openai",
						providerBaseUrl: "https://api.openai.com/v1",
						"model.root": "gpt-6.2-sol",
						workspaceDir: "/tmp/env-ws",
					},
				});
			}
			return Response.json({ ok: true, settings: {}, nodes: [], codingClis: [], localModels: [] });
		};
		vi.stubGlobal("fetch", envOnlyFetch);
		const envLight = await probeOnboardingStatusLight();
		expect(envLight?.providers).toEqual([{ provider: "openai", configured: true, source: "env", apiKeyEnv: "OPENAI_API_KEY" }]);
		const envBridge = createGatewayHostBridge({ fetchImpl: envOnlyFetch, eventSourceImpl: null });
		const onComplete = vi.fn();
		const envView = render(<ColdStartOnboardingWizard bridge={envBridge} initialStatus={envLight!} onComplete={onComplete} embeddedInDialog />);
		const keyInput = envView.container.querySelector<HTMLInputElement>("[data-apikey-input]")!;
		expect(keyInput).not.toBeRequired();
		expect(keyInput.placeholder).toContain("OPENAI_API_KEY");
		expect(envView.getByRole("button", { name: "验证并进入主对话" })).toBeEnabled();

		// Changing to a cross-origin relay must NOT inherit the official env key.
		const baseUrlInput = envView.container.querySelector<HTMLInputElement>("[data-baseurl-input]")!;
		fireEvent.change(baseUrlInput, { target: { value: "https://relay.example.com/v1" } });
		expect(keyInput).toBeRequired();
		expect(envView.getByRole("button", { name: "验证并进入主对话" })).toBeDisabled();

		// Restoring the matching official origin re-enables launch and forwards apiKeyEnv + verifyInference.
		fireEvent.change(baseUrlInput, { target: { value: "https://api.openai.com/v1" } });
		expect(keyInput).not.toBeRequired();
		fireEvent.click(envView.getByRole("button", { name: "验证并进入主对话" }));
		await waitFor(() => expect(onComplete).toHaveBeenCalledTimes(1));
		expect(verifyBodies[0]?.apiKeyEnv).toBe("OPENAI_API_KEY");
		expect(verifyBodies[0]?.apiKey).toBeUndefined();
		expect(verifyBodies[0]?.verifyInference).toBe(true);
		expect(providerKeyBodies[0]?.apiKeyEnv).toBe("OPENAI_API_KEY");
		expect(providerKeyBodies[0]?.apiKey).toBeUndefined();
		envView.unmount();

		// Managed multi-tenant mode must NEVER inherit host env credentials.
		const managedFetch: typeof fetch = async (input) => {
			const pathname = new URL(String(input), "http://localhost").pathname;
			if (pathname === "/api/onboarding/status") {
				return Response.json({
					ok: true,
					managedRuntime: true,
					configured: false,
					onboardingCompleted: false,
					configuredRuntimeCount: 0,
					configuredModels: [],
					rootRuntime: "api",
					providerKind: "openai",
					providerBaseUrl: null,
					suggestedWorkspaceDir: "/tmp/managed-ws",
					workspaceExists: true,
					platform: "linux",
					providers: [{ provider: "openai", configured: true, source: "env", apiKeyEnv: "OPENAI_API_KEY", keyFingerprint: "redacted" }],
				});
			}
			return Response.json({ ok: true, settings: {}, nodes: [], codingClis: [], localModels: [] });
		};
		vi.stubGlobal("fetch", managedFetch);
		const managedLight = await probeOnboardingStatusLight();
		expect(managedLight?.providers).toBeUndefined();

		const partialStatus: ExtendedOnboardingStatus = {
			configured: false,
			onboardingCompleted: false,
			configuredRuntimeCount: 0,
			configuredModels: [],
			rootRuntime: "api",
			providerKind: "openai",
			providerBaseUrl: null,
			workspaceDir: null,
			suggestedWorkspaceDir: "/tmp/backfill-ws",
			workspaceExists: true,
			platform: "linux",
		};
		const fullStatus: ExtendedOnboardingStatus = {
			...partialStatus,
			providers: [{ provider: "openai", configured: true }],
		};
		const backfillView = render(
			<ColdStartOnboardingWizard bridge={createBridge(fullStatus)} initialStatus={partialStatus} embeddedInDialog />,
		);
		const key = await backfillView.findByPlaceholderText("已保存密钥，留空保持不变");
		expect(key).not.toBeRequired();
		expect(backfillView.getByRole("button", { name: "验证并进入主对话" })).toBeEnabled();
	});

	it("blocks wizard completion on 403 model_access_denied and surfaces discovered models for switching", async () => {
		const completeOnboarding = vi.fn();
		const status: ExtendedOnboardingStatus = {
			configured: false,
			onboardingCompleted: false,
			configuredRuntimeCount: 0,
			configuredModels: ["demo-chat"],
			rootRuntime: "api",
			providerKind: "custom",
			providerBaseUrl: "http://127.0.0.1:18080/v1",
			workspaceDir: null,
			suggestedWorkspaceDir: "/tmp/ws-403",
			workspaceExists: true,
			platform: "linux",
		};
		const bridge = {
			...createBridge(status),
			verifyConnectivity: vi.fn(async (req) => {
				expect(req.verifyInference).toBe(true);
				return {
					ok: false,
					latencyMs: 14,
					gatewayOk: true,
					providerOk: false,
					statusCode: 403,
					endpointChecked: "http://127.0.0.1:18080/v1/chat/completions",
					models: ["demo-chat", "alt-chat"],
					workspaceExists: true,
					workspaceValid: true,
					detail: "当前密钥无权调用所选模型：密钥已通过连接校验，但服务商拒绝了该模型的对话请求（HTTP 403，权限不足或未开通对应额度）。请切换其他可用模型，或检查服务商后台的模型权限。",
				};
			}),
			completeOnboarding,
		};
		const view = render(<ColdStartOnboardingWizard bridge={bridge} initialStatus={status} embeddedInDialog />);
		fireEvent.click(view.getByRole("button", { name: "验证并进入主对话" }));
		await waitFor(() => {
			expect(view.container.textContent).toContain("当前密钥无权调用所选模型");
		});
		expect(completeOnboarding).not.toHaveBeenCalled();
	});
});
