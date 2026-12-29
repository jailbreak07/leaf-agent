// @vitest-environment jsdom
import { resetActiveRuntimeCacheForTest } from "@/data/active-runtime.ts";
import { ColdCache } from "@/data/cold-cache.ts";
import type { ProviderCredentialSummary } from "@/features/settings/ProviderKeysSection.tsx";
import { SettingsPage } from "@/features/settings/SettingsPage.tsx";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushUntil, setInputValue } from "../helpers/dom.ts";
import { jsonRes } from "../helpers/fixtures.ts";

describe("Settings custom API vendor presets coexistence, non-default model persistence, and cross-vendor hygiene", () => {
	let container: HTMLDivElement;
	let root: Root;

	beforeEach(() => {
		(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
		delete (window as unknown as Record<string, unknown>).__TAURI__;
		delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
		delete (window as unknown as Record<string, unknown>).__LEAF_DESKTOP_HOST__;
		delete (window as unknown as Record<string, unknown>).__LEAF_DESKTOP_BRIDGE__;
		localStorage.clear();
		resetActiveRuntimeCacheForTest();
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(async () => {
		await act(async () => {
			root.unmount();
		});
		container.remove();
		resetActiveRuntimeCacheForTest();
		vi.restoreAllMocks();
	});

	it("coexists across multiple custom API vendor presets with distinct vendor names, keeps model input and chips visible when setAsRuntime is false, and activates saved models cleanly", async () => {
		let activeProviderKind = "openai";
		let rootModel = "gpt-4o";
		let activeCustomProfileId: string | undefined;
		let providers: ProviderCredentialSummary[] = [
			{
				provider: "openai",
				configured: true,
				source: "provider-keys.json",
				keyFingerprint: "****1111",
			},
		];
		const keyWrites: Record<string, unknown>[] = [];
		const settingsWrites: Record<string, unknown>[] = [];

		const orderedProviders = (): ProviderCredentialSummary[] => {
			const nonCustom = providers.filter((p) => p.provider !== "custom").map((p) => ({ ...p }));
			const customList = providers
				.filter((p) => p.provider === "custom")
				.map((p) => ({ ...p, isDefaultProfile: p.profileId === activeCustomProfileId }));
			customList.sort((a, b) => Number(Boolean(b.isDefaultProfile)) - Number(Boolean(a.isDefaultProfile)));
			return [...nonCustom, ...customList];
		};

		const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
			const method = (init?.method ?? "GET").toUpperCase();

			if (url.endsWith("/api/settings") && method === "GET") {
				const activeCustom = orderedProviders().find((p) => p.provider === "custom" && p.isDefaultProfile);
				return jsonRes({
					ok: true,
					settings: {
						rootRuntime: "api",
						projectRuntime: "api",
						activeProviderKind,
						providerKind: activeProviderKind,
						...(activeProviderKind === "custom" && activeCustom?.baseUrl ? { providerBaseUrl: activeCustom.baseUrl } : {}),
						...(rootModel ? { "model.root": rootModel, defaultModel: rootModel } : {}),
					},
					credentials: orderedProviders(),
					models: rootModel ? [rootModel] : [],
					file: rootModel ? { rootModel } : {},
				});
			}
			if (url.endsWith("/api/settings") && method === "PUT") {
				const patch = (JSON.parse(String(init?.body ?? "{}")) as { settings?: Record<string, unknown> }).settings ?? {};
				settingsWrites.push(patch);
				if (typeof patch.activeProviderKind === "string") {
					activeProviderKind = patch.activeProviderKind;
				}
				if (activeProviderKind === "custom") {
					const targetId = typeof patch.customProfileId === "string" ? patch.customProfileId : activeCustomProfileId;
					if (targetId) activeCustomProfileId = targetId;
					const targetCred = providers.find((p) => p.provider === "custom" && p.profileId === activeCustomProfileId);
					rootModel = targetCred?.model ?? "";
				} else if (activeProviderKind === "openai") {
					rootModel = "gpt-4o";
				}
				return jsonRes({
					ok: true,
					settings: {
						rootRuntime: "api",
						projectRuntime: "api",
						activeProviderKind,
						providerKind: activeProviderKind,
						...(rootModel ? { "model.root": rootModel, defaultModel: rootModel } : {}),
					},
					credentials: orderedProviders(),
					models: rootModel ? [rootModel] : [],
					file: rootModel ? { rootModel } : {},
				});
			}
			if (url.endsWith("/api/onboarding/status")) {
				return jsonRes({
					ok: true,
					onboardingCompleted: true,
					workspaceDir: "/tmp/custom-presets-ws",
					activeProviderKind,
					providerKind: activeProviderKind,
					defaultModel: rootModel || null,
				});
			}
			if (url.endsWith("/api/settings/provider-keys") && method === "GET") {
				return jsonRes({ ok: true, providers: orderedProviders() });
			}
			if (url.endsWith("/api/onboarding/verify-provider") && method === "POST") {
				const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
				if (String(body.baseUrl).includes(":11434")) {
					return jsonRes({
						ok: true,
						latencyMs: 5,
						models: ["qwen2.5-coder:14b", "qwen3:8b"],
						verifiedBaseUrl: "http://127.0.0.1:11434/v1",
					});
				}
				return jsonRes({
					ok: true,
					latencyMs: 12,
					models: ["deepseek-chat", "deepseek-reasoner"],
					verifiedBaseUrl: String(body.baseUrl),
				});
			}
			if (url.endsWith("/api/settings/provider-keys") && (method === "POST" || method === "PUT")) {
				const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
				keyWrites.push(body);
				const provider = body.provider as ProviderCredentialSummary["provider"];
				const profileId = provider === "custom" ? String(body.profileId ?? "custom") : undefined;
				if (provider === "custom" && (body.setAsRuntime === true || !activeCustomProfileId)) {
					activeCustomProfileId = profileId;
				}
				const saved: ProviderCredentialSummary = {
					provider,
					...(profileId ? { profileId, isDefaultProfile: profileId === activeCustomProfileId } : {}),
					configured: true,
					source: "provider-keys.json",
					keyFingerprint: typeof body.apiKey === "string" ? `****${body.apiKey.slice(-4)}` : "****local",
					...(typeof body.baseUrl === "string" && body.baseUrl ? { baseUrl: body.baseUrl } : {}),
					...(typeof body.apiMode === "string" && body.apiMode ? { apiMode: body.apiMode as "chat" } : {}),
					...(typeof body.model === "string" && body.model ? { model: body.model } : {}),
				};
				providers = [
					...providers.filter((p) => !(p.provider === provider && (provider !== "custom" || p.profileId === profileId))),
					saved,
				];
				if (body.setAsRuntime === true) {
					activeProviderKind = provider;
					if (typeof body.model === "string" && body.model) rootModel = body.model;
				}
				return jsonRes({ ok: true, credential: saved, providers: orderedProviders() });
			}
			if (url.endsWith("/api/settings/provider-models")) {
				return jsonRes({ ok: true, models: rootModel ? [rootModel] : [] });
			}
			if (url.includes("/api/monitor/spend")) {
				return jsonRes({ window: "24h", totalUsd: 0, pools: [], breakdown: [], destinations: [] });
			}
			if (url.includes("/api/nodes")) return jsonRes({ ok: true, nodes: [] });
			return jsonRes({ code: "NOT_FOUND", error: `Not found: ${url}` }, 404);
		}) as unknown as typeof fetch;

		await act(async () => {
			root.render(<SettingsPage showDesktopCapabilities={false} fetchImpl={fetchImpl} spendCache={new ColdCache()} />);
		});
		await flushUntil(() => container.querySelector('[data-provider-key-row="openai"]') !== null);

		// 1. Add DeepSeek as non-default (setAsRuntime defaults to false because OpenAI is active)
		act(() => container.querySelector<HTMLButtonElement>('[data-provider-preset="deepseek"]')!.click());
		const runtimeCb = container.querySelector<HTMLInputElement>('[data-provider-key-input="setAsRuntime"]')!;
		expect(runtimeCb.checked).toBe(false);

		// Model input & preset candidate chips MUST remain visible even when setAsRuntime is false
		const modelInput = container.querySelector<HTMLInputElement>('[data-provider-key-input="model"]');
		expect(modelInput).not.toBeNull();
		expect(container.querySelector('[data-provider-key-model-option="deepseek-v4-pro"]')).not.toBeNull();

		act(() => {
			setInputValue(container.querySelector<HTMLInputElement>('[data-provider-key-input="apiKey"]')!, "sk-deepseek-secret-7788");
			container.querySelector<HTMLButtonElement>('[data-provider-key-model-option="deepseek-v4-pro"]')!.click();
		});
		act(() => container.querySelector<HTMLButtonElement>("[data-provider-key-save]")!.click());
		await flushUntil(() => container.querySelector('[data-provider-key-row="deepseek"]') !== null);

		expect(keyWrites[0]).toMatchObject({
			provider: "custom",
			profileId: "deepseek",
			baseUrl: "https://api.deepseek.com/v1",
			model: "deepseek-v4-pro",
			setAsRuntime: false,
		});

		// 2. Add Ollama Local as non-default, probe models, pick the 2nd chip (qwen3:8b), and verify DeepSeek is NOT overwritten
		act(() => container.querySelector<HTMLButtonElement>('[data-provider-preset="ollama"]')!.click());
		expect(container.querySelector<HTMLInputElement>('[data-provider-key-input="setAsRuntime"]')!.checked).toBe(false);

		act(() => container.querySelector<HTMLButtonElement>("[data-provider-key-test]")!.click());
		await flushUntil(() => container.querySelector('[data-provider-key-test-status="ok"]') !== null);

		// Both probed chips are visible while setAsRuntime is false; select the 2nd model explicitly
		const secondChip = container.querySelector<HTMLButtonElement>('[data-provider-key-model-option="qwen3:8b"]');
		expect(secondChip).not.toBeNull();
		act(() => secondChip!.click());
		expect(container.querySelector<HTMLInputElement>('[data-provider-key-input="model"]')!.value).toBe("qwen3:8b");

		act(() => container.querySelector<HTMLButtonElement>("[data-provider-key-save]")!.click());
		await flushUntil(() => container.querySelector('[data-provider-key-row="ollama"]') !== null);

		expect(keyWrites[1]).toMatchObject({
			provider: "custom",
			profileId: "ollama",
			baseUrl: "http://127.0.0.1:11434/v1",
			model: "qwen3:8b",
			setAsRuntime: false,
		});

		// OpenAI, DeepSeek, and Ollama Local all coexist with explicit vendor names
		expect(container.querySelector('[data-provider-key-row="openai"]')).not.toBeNull();
		expect(container.querySelector('[data-provider-key-label="deepseek"]')?.textContent).toBe("DeepSeek");
		expect(container.querySelector('[data-provider-key-label="ollama"]')?.textContent).toBe("Ollama 本地");
		expect(container.querySelector('[data-provider-key-model="deepseek"]')?.textContent).toContain("deepseek-v4-pro");
		expect(container.querySelector('[data-provider-key-model="ollama"]')?.textContent).toContain("qwen3:8b");

		// 3. Click "设为默认" on DeepSeek -> switches default model cleanly with zero missing-model alert
		act(() => container.querySelector<HTMLButtonElement>('[data-provider-key-activate="deepseek"]')!.click());
		await flushUntil(() => container.querySelector('[data-provider-key-active="deepseek"]') !== null);

		expect(settingsWrites[0]).toMatchObject({
			activeProviderKind: "custom",
			providerKind: "custom",
			customProfileId: "deepseek",
			rootRuntime: "api",
			projectRuntime: "api",
		});
		expect(container.querySelector('[data-provider-key-active="ollama"]')).toBeNull();
		expect(container.querySelector('[data-provider-key-activate="ollama"]')).not.toBeNull();
		expect(container.textContent).not.toContain("API 尚未设置默认模型");

		// 4. Click "设为默认" on Ollama -> promotes qwen3:8b cleanly with zero missing-model alert
		act(() => container.querySelector<HTMLButtonElement>('[data-provider-key-activate="ollama"]')!.click());
		await flushUntil(() => container.querySelector('[data-provider-key-active="ollama"]') !== null);

		expect(settingsWrites[1]).toMatchObject({
			activeProviderKind: "custom",
			providerKind: "custom",
			customProfileId: "ollama",
		});
		expect(container.querySelector('[data-provider-key-active="deepseek"]')).toBeNull();
		expect(container.textContent).not.toContain("API 尚未设置默认模型");
	});

	it("clears foreign preservedModel and requires a new API Key when switching vendor presets or editing across vendor origins", async () => {
		const keyWrites: Record<string, unknown>[] = [];
		let providers: ProviderCredentialSummary[] = [
			{
				provider: "custom",
				profileId: "deepseek",
				isDefaultProfile: true,
				configured: true,
				source: "provider-keys.json",
				keyFingerprint: "****1111",
				baseUrl: "https://api.deepseek.com/v1",
				apiMode: "chat",
				model: "deepseek-reasoner",
			},
		];

		const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
			const method = (init?.method ?? "GET").toUpperCase();
			if (url.endsWith("/api/settings") && method === "GET") {
				return jsonRes({
					ok: true,
					settings: {
						rootRuntime: "api",
						projectRuntime: "api",
						activeProviderKind: "custom",
						providerKind: "custom",
						providerBaseUrl: providers[0]?.baseUrl,
						"model.root": providers[0]?.model,
						defaultModel: providers[0]?.model,
					},
					credentials: providers.map((p) => ({ ...p })),
					models: providers[0]?.model ? [providers[0].model] : [],
					file: providers[0]?.model ? { rootModel: providers[0].model } : {},
				});
			}
			if (url.endsWith("/api/onboarding/status")) {
				return jsonRes({
					ok: true,
					onboardingCompleted: true,
					workspaceDir: "/tmp/cross-vendor-ws",
					activeProviderKind: "custom",
					providerKind: "custom",
					providerBaseUrl: providers[0]?.baseUrl,
					defaultModel: providers[0]?.model ?? null,
				});
			}
			if (url.endsWith("/api/settings/provider-keys") && method === "GET") {
				return jsonRes({ ok: true, providers: providers.map((p) => ({ ...p })) });
			}
			if (url.endsWith("/api/settings/provider-keys") && (method === "POST" || method === "PUT")) {
				const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
				keyWrites.push(body);
				const profileId = String(body.profileId ?? "custom");
				const saved: ProviderCredentialSummary = {
					provider: "custom",
					profileId,
					isDefaultProfile: body.setAsRuntime === true,
					configured: true,
					source: "provider-keys.json",
					keyFingerprint: "****9999",
					baseUrl: String(body.baseUrl ?? ""),
					apiMode: "chat",
					...(typeof body.model === "string" && body.model ? { model: body.model } : {}),
				};
				providers = [
					...(body.setAsRuntime === true
						? [saved, ...providers.filter((p) => p.profileId !== profileId).map((p) => ({ ...p, isDefaultProfile: false }))]
						: [...providers.filter((p) => p.profileId !== profileId), saved]),
				];
				return jsonRes({ ok: true, credential: saved, providers: providers.map((p) => ({ ...p })) });
			}
			if (url.endsWith("/api/settings/provider-models")) return jsonRes({ ok: true, models: ["deepseek-reasoner"] });
			if (url.includes("/api/monitor/spend")) return jsonRes({ window: "24h", totalUsd: 0, pools: [], breakdown: [], destinations: [] });
			if (url.includes("/api/nodes")) return jsonRes({ ok: true, nodes: [] });
			return jsonRes({ code: "NOT_FOUND", error: `Not found: ${url}` }, 404);
		}) as unknown as typeof fetch;

		await act(async () => {
			root.render(<SettingsPage showDesktopCapabilities={false} fetchImpl={fetchImpl} spendCache={new ColdCache()} />);
		});
		await flushUntil(() => container.querySelector('[data-provider-key-active="deepseek"]') !== null);

		// 1. Clicking Kimi preset while DeepSeek is active must NOT leak deepseek-reasoner or claim same-origin key inheritance
		act(() => container.querySelector<HTMLButtonElement>('[data-provider-preset="moonshot"]')!.click());

		const keyInput = container.querySelector<HTMLInputElement>('[data-provider-key-input="apiKey"]')!;
		const modelInput = container.querySelector<HTMLInputElement>('[data-provider-key-input="model"]')!;
		expect(modelInput.placeholder).not.toContain("deepseek-reasoner");
		expect(keyInput.closest("label")?.textContent).not.toContain("留空保留同源现有 Key");

		// Leaving API Key blank blocks submit locally with a clear API Key prompt
		act(() => container.querySelector<HTMLButtonElement>("[data-provider-key-save]")!.click());
		expect(container.querySelector("[data-provider-key-error]")?.textContent).toContain("API Key");
		expect(keyWrites).toHaveLength(0);

		// Filling Moonshot Key and leaving model blank never writes deepseek-reasoner into Moonshot and keeps DeepSeek intact
		act(() => setInputValue(keyInput, "sk-moonshot-secret-3344"));
		act(() => container.querySelector<HTMLButtonElement>("[data-provider-key-save]")!.click());
		await flushUntil(() => container.querySelector('[data-provider-key-row="moonshot"]') !== null);

		expect(keyWrites).toHaveLength(1);
		expect(keyWrites[0]?.profileId).toBe("moonshot");
		expect(keyWrites[0]?.baseUrl).toBe("https://api.moonshot.cn/v1");
		expect(keyWrites[0]?.model).toBeUndefined();
		expect(container.querySelector('[data-provider-key-row="deepseek"]')).not.toBeNull();
		expect(container.querySelector('[data-provider-key-label="moonshot"]')?.textContent).toBe("月之暗面 Kimi");

		// 2. Directly editing the active DeepSeek row to another vendor URL also clears preservedModel & demands a new API Key
		act(() => container.querySelector<HTMLButtonElement>('[data-provider-key-edit="deepseek"]')!.click());
		const editModelInput = container.querySelector<HTMLInputElement>('[data-provider-key-input="model"]')!;
		expect(editModelInput.placeholder).toContain("deepseek-reasoner");

		const urlInput = container.querySelector<HTMLInputElement>('[data-provider-key-input="baseUrl"]')!;
		act(() => setInputValue(urlInput, "https://open.bigmodel.cn/api/paas/v4"));

		expect(editModelInput.placeholder).not.toContain("deepseek-reasoner");
		expect(keyInput.closest("label")?.textContent).not.toContain("留空保留同源现有 Key");
		expect(keyInput.closest("label")?.textContent).toContain("更换地址需填写新服务商 Key");

		// Empty key on cross-origin edit is caught before hitting the server
		act(() => container.querySelector<HTMLButtonElement>("[data-provider-key-save]")!.click());
		expect(container.querySelector("[data-provider-key-error]")?.textContent).toContain("新服务商的 API Key");
		expect(keyWrites).toHaveLength(1);

		// Filling new vendor key with empty model sends clearModel: true instead of deepseek-reasoner
		act(() => setInputValue(keyInput, "sk-zhipu-secret-5566"));
		act(() => container.querySelector<HTMLButtonElement>("[data-provider-key-save]")!.click());
		await flushUntil(() => keyWrites.length === 2);

		expect(keyWrites[1]).toMatchObject({
			provider: "custom",
			profileId: "deepseek",
			baseUrl: "https://open.bigmodel.cn/api/paas/v4",
			apiKey: "sk-zhipu-secret-5566",
			clearModel: true,
			setAsRuntime: true,
		});
		expect(keyWrites[1]?.model).toBeUndefined();
	});
});
