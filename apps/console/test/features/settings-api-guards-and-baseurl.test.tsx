// @vitest-environment jsdom
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { coldCache, ColdCache } from "@/data/cold-cache.ts";
import { resetActiveRuntimeCacheForTest } from "@/data/active-runtime.ts";
import { SettingsPage } from "@/features/settings/SettingsPage.tsx";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { flushUntil } from "../helpers/dom.ts";
import { jsonRes, makeBootstrap } from "../helpers/fixtures.ts";
import { App } from "@/app/App.tsx";
import { syncEngine } from "@/data/sync-engine.ts";
import { syncStore } from "@/data/sync-store.ts";
import type { ProviderCredentialSummary } from "@/features/settings/ProviderKeysSection.tsx";

describe("Unconfigured API and CLI save guards", () => {
	function setSelect(el: HTMLSelectElement, value: string): void {
		Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set?.call(el, value);
		el.dispatchEvent(new Event("change", { bubbles: true }));
	}

	function setInput(el: HTMLInputElement, value: string): void {
		Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(el, value);
		el.dispatchEvent(new Event("input", { bubbles: true }));
		el.dispatchEvent(new Event("change", { bubbles: true }));
	}

	describe("SettingsPage blocks API without credentials/model and blocks unauthenticated CLI in manage drawer", () => {
		let container: HTMLDivElement;
		let root: Root;

		beforeEach(() => {
			(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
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
			vi.restoreAllMocks();
		});

		it("blocks switching to API when credentials=[] and shows 未配置 + clear Chinese hint", async () => {
			const putPayloads: Array<Record<string, unknown>> = [];
			const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
				const url = String(input);
				const method = (init?.method ?? "GET").toUpperCase();
				if (url.endsWith("/api/settings") && method === "GET") {
					return jsonRes({
						ok: true,
						settings: {
							rootRuntime: "codex-cli",
							projectRuntime: "codex-cli",
							providerKind: "local_cli",
							activeProviderKind: "local_cli",
						},
						credentials: [],
						models: [],
						file: { rootModel: "" },
					});
				}
				if (url.endsWith("/api/settings") && method === "PUT") {
					const parsed = JSON.parse(String(init?.body ?? "{}")) as { settings?: Record<string, unknown> };
					putPayloads.push(parsed.settings ?? {});
					return jsonRes({ ok: true, settings: parsed.settings ?? {} });
				}
				if (url.includes("/api/onboarding/local-tools")) {
					return jsonRes({
						ok: true,
						platform: "linux",
						codingClis: [
							{ id: "cli-codex", name: "Codex CLI", binaryPath: "/usr/bin/codex", version: "0.98.0",
								readiness: "ready", credential: { kind: "oauth_session", locator: "codex", uploaded: false } },
							{ id: "cli-claude-code", name: "Claude Code", binaryPath: "/usr/bin/claude", version: "2.4.1",
								readiness: "needs_sign_in", credential: null },
						],
						localModels: [],
					});
				}
				if (url.includes("/api/onboarding/cli-models")) {
					const body = JSON.parse(String(init?.body ?? "{}")) as { cliId?: string };
					if (body.cliId === "cli-claude-code") {
						return jsonRes({ ok: true, cliId: "cli-claude-code", installationState: "available",
							authState: "unauthenticated", models: [] });
					}
					return jsonRes({ ok: true, cliId: body.cliId, installationState: "available",
						authState: "authenticated", models: [] });
				}
				if (url.endsWith("/api/nodes")) return jsonRes({ ok: true, nodes: [] });
				if (url.includes("/api/monitor/spend")) return jsonRes({ window: "24h", totalUsd: 0, pools: [],
					breakdown: [], destinations: [] });
				if (url.includes("/api/onboarding/status")) return jsonRes({ workspaceDir: "/tmp/ws" });
				if (url.includes("/api/nodes")) return jsonRes({ ok: true, nodes: [] });
				if (url.includes("/api/settings/provider-keys")) return jsonRes({ ok: true, providers: [] });
				return jsonRes({ code: "NOT_FOUND", error: `Not found: ${url}` }, 404);
			}) as unknown as typeof fetch;

			await act(async () => {
				root.render(<SettingsPage showDesktopCapabilities fetchImpl={fetchImpl} spendCache={new ColdCache()} />);
			});

			const rootApi = () => container.querySelector<HTMLButtonElement>('[data-runtime-option="rootRuntime:api"]')!;
			const saveBtn = () => container.querySelector<HTMLButtonElement>("[data-settings-save]")!;
			const form = () => container.querySelector<HTMLFormElement>("[data-settings-model-section] form")!;

			await flushUntil(() => container.querySelector('[data-runtime-option="rootRuntime:codex-cli"]')
				?.textContent?.includes("已就绪") === true);
			expect(rootApi().textContent?.trim()).toBe("API");
			expect(container.querySelector("[data-settings-api-optional-hint]")?.textContent).toBe("API 密钥未配置（当前使用本地 CLI）");

			// 1. Clicking API without credentials reveals 未配置, disables save and blocks form submit
			await act(async () => {
				rootApi().click();
			});
			expect(rootApi().textContent).toContain("未配置");
			expect(saveBtn().disabled).toBe(true);
			expect(container.textContent).toContain("API 未配置可用凭证");

			await act(async () => {
				form().dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
			});
			expect(putPayloads).toHaveLength(0);
			expect(container.querySelector("[data-settings-error]")?.textContent).toContain("API 未配置可用凭证");

			// 2. Expanding 本机编码 CLI -> 管理 auto-scans and blocks selecting needs_sign_in Claude Code
			await act(async () => {
				container.querySelector<HTMLButtonElement>("[data-settings-toggle-capabilities]")!.click();
			});
			await flushUntil(() => container.querySelector('[data-import-primary-cli="cli-claude-code"]') !== null);

			const claudeRadio = container.querySelector<HTMLButtonElement>('[data-import-primary-cli="cli-claude-code"]')!;
			expect(claudeRadio.disabled).toBe(true);
			expect(putPayloads).toHaveLength(0);
		});

		it(
			"blocks switching to custom API when credentials exist but no default/selected model is set, " +
				"and succeeds once a model is entered",
			async () => {
			const putPayloads: Array<Record<string, unknown>> = [];
			const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
				const url = String(input);
				const method = (init?.method ?? "GET").toUpperCase();
				if (url.endsWith("/api/settings") && method === "GET") {
					return jsonRes({
						ok: true,
						settings: {
							rootRuntime: "codex-cli",
							projectRuntime: "codex-cli",
							providerKind: "local_cli",
							activeProviderKind: "local_cli",
						},
						credentials: [
							{ provider: "custom", configured: true, source: "provider-keys.json", baseUrl: "https://proxy.example/v1" },
						],
						models: [],
						file: { rootModel: "" },
					});
				}
				if (url.endsWith("/api/settings") && method === "PUT") {
					const parsed = JSON.parse(String(init?.body ?? "{}")) as { settings?: Record<string, unknown> };
					putPayloads.push(parsed.settings ?? {});
					return jsonRes({
						ok: true,
						settings: {
							rootRuntime: "api",
							projectRuntime: "codex-cli",
							providerKind: "custom",
							activeProviderKind: "custom",
							...(parsed.settings ?? {}),
						},
						credentials: [
							{ provider: "custom", configured: true, source: "provider-keys.json", baseUrl: "https://proxy.example/v1" },
						],
						models: [],
						file: { rootModel: String(parsed.settings?.["model.root"] ?? "") },
					});
				}
				if (url.endsWith("/api/settings/provider-models")) return jsonRes({ ok: true, models: [] });
				if (url.includes("/api/onboarding/local-tools")) {
					return jsonRes({ ok: true, platform: "linux", codingClis: [{ id: "cli-codex", readiness: "ready" }],
						localModels: [] });
				}
				if (url.includes("/api/onboarding/cli-models")) {
					return jsonRes({ ok: true, cliId: "cli-codex", installationState: "available",
						authState: "authenticated", models: [] });
				}
				if (url.includes("/api/monitor/spend")) return jsonRes({ window: "24h", totalUsd: 0, pools: [],
					breakdown: [], destinations: [] });
				if (url.includes("/api/onboarding/status")) return jsonRes({ workspaceDir: "/tmp/ws" });
				if (url.includes("/api/nodes")) return jsonRes({ ok: true, nodes: [] });
				if (url.includes("/api/settings/provider-keys")) return jsonRes({ ok: true, providers: [] });
				return jsonRes({ code: "NOT_FOUND", error: `Not found: ${url}` }, 404);
			}) as unknown as typeof fetch;

			await act(async () => {
				root.render(<SettingsPage showDesktopCapabilities={false} fetchImpl={fetchImpl} spendCache={new ColdCache()} />);
			});

			const rootApi = () => container.querySelector<HTMLButtonElement>('[data-runtime-option="rootRuntime:api"]')!;
			const saveBtn = () => container.querySelector<HTMLButtonElement>("[data-settings-save]")!;
			await flushUntil(() => container.querySelector('[data-runtime-option="rootRuntime:codex-cli"]')
				?.textContent?.includes("已就绪") === true);

			// Switching to custom API without a model is blocked
			await act(async () => {
				rootApi().click();
			});
			expect(saveBtn().disabled).toBe(true);
			expect(container.textContent).toContain("API 尚未设置默认模型");

			// Entering a custom model unblocks save and sends custom provider + model cleanly
			act(() => {
				setSelect(container.querySelector<HTMLSelectElement>('[data-setting-select="model.root"]')!,
					"__leaf_custom_model__");
			});
			await flushUntil(() => container.querySelector<HTMLInputElement>('[data-setting-custom-model="model.root"]') !==
				null);
			act(() => {
				setInput(container.querySelector<HTMLInputElement>('[data-setting-custom-model="model.root"]')!, "qwen3-coder");
			});
			expect(saveBtn().disabled).toBe(false);

			await act(async () => {
				saveBtn().click();
			});
			await flushUntil(() => putPayloads.length === 1);
			expect(putPayloads[0]).toMatchObject({
				rootRuntime: "api",
				providerKind: "custom",
				activeProviderKind: "custom",
				"model.root": "qwen3-coder",
			});
		});
	});

	afterAll(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
		window.localStorage.clear();
		window.sessionStorage.clear();
		window.history.replaceState(null, "", "/");
		document.title = "";
	});
});

describe("Active API Base URL save and wizard reconfigure", () => {
	function setControlValue(el: HTMLInputElement | HTMLSelectElement, value: string): void {
		const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
		Object.getOwnPropertyDescriptor(proto, "value")?.set?.call(el, value);
		el.dispatchEvent(new Event("input", { bubbles: true }));
		el.dispatchEvent(new Event("change", { bubbles: true }));
	}

	describe("editing active API Base URL saves directly preserving model, and Reconfigure echoes active API config",
		() => {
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
			if (typeof HTMLDialogElement !== "undefined") {
				HTMLDialogElement.prototype.showModal = vi.fn(function (this: HTMLDialogElement) {
					this.setAttribute("open", "");
				});
				HTMLDialogElement.prototype.close = vi.fn(function (this: HTMLDialogElement) {
					this.removeAttribute("open");
				});
			}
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
			syncStore.reset();
			coldCache.clear();
			window.history.replaceState(null, "", "/");
			vi.restoreAllMocks();
		});

		it("allows saving Base URL changes on the active default API service directly while preserving the active model",
			async () => {
			let providers: ProviderCredentialSummary[] = [
				{
					provider: "custom",
					configured: true,
					source: "provider-keys.json",
					keyFingerprint: "sk-c...1111",
					baseUrl: "https://relay-a.example/v1",
				},
				{
					provider: "openai",
					configured: true,
					source: "provider-keys.json",
					keyFingerprint: "sk-o...2222",
					baseUrl: "https://oa-a.example/v1",
				},
			];
			let activeProviderKind: "custom" | "openai" = "custom";
			let rootModel = "deepseek-chat";
			const keyWrites: Record<string, unknown>[] = [];

			const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
				const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
				const method = (init?.method ?? "GET").toUpperCase();
				if (url.endsWith("/api/settings") && method === "GET") {
					return jsonRes({
						ok: true,
						settings: {
							rootRuntime: "api",
							projectRuntime: "api",
							activeProviderKind,
							providerKind: activeProviderKind,
							providerBaseUrl: providers.find((p) => p.provider === activeProviderKind)?.baseUrl,
							"model.root": rootModel,
							defaultModel: rootModel,
						},
						credentials: providers.map((p) => ({ ...p })),
						models: [rootModel],
						file: { rootModel },
					});
				}
				if (url.endsWith("/api/onboarding/status")) {
					return jsonRes({
						ok: true,
						onboardingCompleted: true,
						rootRuntime: "api",
						workspaceDir: "/tmp/ws",
						activeProviderKind,
						providerKind: activeProviderKind,
						providerBaseUrl: providers.find((p) => p.provider === activeProviderKind)?.baseUrl ?? null,
						defaultModel: rootModel,
					});
				}
				if (url.endsWith("/api/settings/provider-keys") && method === "GET") {
					return jsonRes({ ok: true, providers: providers.map((p) => ({ ...p })) });
				}
				if (url.endsWith("/api/settings/provider-keys") && (method === "POST" || method === "PUT")) {
					const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
					keyWrites.push(body);
					const target = body.provider as "custom" | "openai";
					const next: ProviderCredentialSummary = {
						provider: target,
						configured: true,
						source: "provider-keys.json",
						keyFingerprint: "sk-n...9999",
						...(typeof body.baseUrl === "string" && body.baseUrl ? { baseUrl: body.baseUrl } : {}),
					};
					providers = [...providers.filter((p) => p.provider !== target), next];
					if (body.setAsRuntime === true) {
						activeProviderKind = target;
						if (typeof body.model === "string" && body.model.trim()) {
							rootModel = body.model.trim();
						}
					}
					return jsonRes({ ok: true, credential: next, providers: providers.map((p) => ({ ...p })) });
				}
				if (url.endsWith("/api/settings/provider-models")) return jsonRes({ ok: true, models: [rootModel] });
				if (url.includes("/api/monitor/spend")) return jsonRes({ window: "24h", totalUsd: 0, pools: [],
					breakdown: [], destinations: [] });
				if (url.includes("/api/onboarding/status")) return jsonRes({ workspaceDir: "/tmp/ws" });
				if (url.includes("/api/nodes")) return jsonRes({ ok: true, nodes: [] });
				return jsonRes({ code: "NOT_FOUND", error: `Not found: ${url}` }, 404);
			}) as unknown as typeof fetch;

			act(() => {
				root.render(<SettingsPage showDesktopCapabilities={false} fetchImpl={fetchImpl} spendCache={new ColdCache()} />);
			});
			await flushUntil(() => container.querySelector('[data-provider-key-active="custom"]') !== null);

			// 1. Edit active default "custom" Base URL -> save button must remain enabled, no redundant "设为默认" checkbox
			// or clear-model warning
			act(() => container.querySelector<HTMLButtonElement>('[data-provider-key-edit="custom"]')!.click());
			const urlInput = container.querySelector<HTMLInputElement>('[data-provider-key-input="baseUrl"]')!;
			const keyInput = container.querySelector<HTMLInputElement>('[data-provider-key-input="apiKey"]')!;
			const saveBtn = container.querySelector<HTMLButtonElement>("[data-provider-key-save]")!;

			act(() => {
				setControlValue(urlInput, "https://relay-b.example/v1");
				setControlValue(keyInput, "sk-relay-b-secret-1234");
			});

			expect(saveBtn.textContent).toBe("保存并切换地址");
			expect(saveBtn.disabled).toBe(false);
			expect(container.querySelector('[role="alert"]')?.textContent).toContain("历史对话和图片");
			expect(container.querySelector('[role="alert"]')?.textContent).not.toContain("请勾选下方选项");
			expect(container.querySelector('[data-provider-key-input="setAsRuntime"]')).toBeNull();
			expect(container.textContent).not.toContain("会清除之前的默认模型");

			act(() => saveBtn.click());
			await flushUntil(() => container.querySelector("[data-provider-key-saved]") !== null);

			expect(keyWrites).toHaveLength(1);
			expect(keyWrites[0]).toMatchObject({
				provider: "custom",
				baseUrl: "https://relay-b.example/v1",
				apiKey: "sk-relay-b-secret-1234",
				setAsRuntime: true,
				model: "deepseek-chat",
			});

			// 2. Switching active custom URL to loopback Ollama must NOT force old cloud model
			act(() => container.querySelector<HTMLButtonElement>('[data-provider-key-edit="custom"]')!.click());
			act(() => {
				setControlValue(container.querySelector<HTMLInputElement>('[data-provider-key-input="baseUrl"]')!,
					"http://127.0.0.1:11434/v1");
			});
			expect(container.querySelector<HTMLButtonElement>("[data-provider-key-save]")!.disabled).toBe(false);
			act(() => container.querySelector<HTMLButtonElement>("[data-provider-key-save]")!.click());
			await flushUntil(() => keyWrites.length === 2);
			expect(keyWrites[1]).toMatchObject({
				provider: "custom",
				baseUrl: "http://127.0.0.1:11434/v1",
				setAsRuntime: true,
			});
			expect(keyWrites[1]?.model).toBeUndefined();
		});

		it(
			"reopening the wizard via SettingsPage '重新配置' in App echoes active custom API Base URL, " +
				"preset, model, and workspace",
			async () => {
			window.history.replaceState(null, "", "/settings");
			Object.defineProperty(window, "innerWidth", { value: 1440, configurable: true, writable: true });

			vi.spyOn(syncEngine, "start").mockImplementation(() => {});
			vi.spyOn(syncEngine, "stop").mockImplementation(() => {});
			vi.spyOn(syncEngine, "onAuthChange").mockImplementation(() => {});

			const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
				const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
				const pathname = new URL(url, window.location.origin).pathname;
				if (pathname === "/api/session") {
					return jsonRes({ ok: true, signedIn: true, mode: "local" });
				}
				if (pathname === "/api/settings") {
					return jsonRes({
						ok: true,
						settings: {
							onboardingCompleted: true,
							rootRuntime: "api",
							projectRuntime: "api",
							providerKind: "custom",
							activeProviderKind: "custom",
							providerBaseUrl: "https://api.deepseek.com/v1",
							"model.root": "deepseek-flash",
							defaultModel: "deepseek-flash",
							workspaceDir: "/tmp/i5072-ws",
						},
						credentials: [
							{
								provider: "custom",
								configured: true,
								source: "provider-keys.json",
								keyFingerprint: "sk-d...1234",
								baseUrl: "https://api.deepseek.com/v1",
							},
						],
						models: ["deepseek-flash"],
					});
				}
				if (pathname === "/api/onboarding/status") {
					return jsonRes({
						ok: true,
						onboardingCompleted: true,
						rootRuntime: "api",
						projectRuntime: "api",
						providerKind: "custom",
						activeProviderKind: "custom",
						providerBaseUrl: "https://api.deepseek.com/v1",
						defaultModel: "deepseek-flash",
						workspaceDir: "/tmp/i5072-ws",
						suggestedWorkspaceDir: "/tmp/i5072-ws",
						workspaceExists: true,
						workspaceValid: true,
						providers: [
							{
								provider: "custom",
								configured: true,
								source: "provider-keys.json",
								keyFingerprint: "sk-d...1234",
								baseUrl: "https://api.deepseek.com/v1",
							},
						],
					});
				}
				if (pathname === "/api/onboarding/local-tools") {
					return jsonRes({ ok: true, codingClis: [], localModels: [] });
				}
				if (pathname === "/api/settings/provider-keys") {
					return jsonRes({
						ok: true,
						providers: [
							{
								provider: "custom",
								configured: true,
								source: "provider-keys.json",
								keyFingerprint: "sk-d...1234",
								baseUrl: "https://api.deepseek.com/v1",
							},
						],
					});
				}
				if (pathname === "/api/settings/provider-models") {
					return jsonRes({ ok: true, models: ["deepseek-flash"] });
				}
				if (pathname === "/api/nodes") return jsonRes({ ok: true, nodes: [] });
				if (pathname === "/api/monitor/spend") return jsonRes({ window: "24h", totalUsd: 0, pools: [],
					breakdown: [], destinations: [] });
				if (pathname === "/api/issues/owner-rail") return jsonRes({ items: [] });
				return jsonRes({ code: "NOT_FOUND", error: `Not found: ${pathname}` }, 404);
			});

			syncStore.setAuthState({ authenticated: true, checked: true });
			syncStore.hydrate(makeBootstrap({ onboardingDone: true }));

			act(() => {
				root.render(<App />);
			});

			await flushUntil(() => container.querySelector<HTMLButtonElement>("[data-open-onboarding]") !== null);

			act(() => {
				container.querySelector<HTMLButtonElement>("[data-open-onboarding]")!.click();
			});

			await flushUntil(() => container.querySelector<HTMLInputElement>("[data-baseurl-input]") !== null);

			const baseUrlInput = container.querySelector<HTMLInputElement>("[data-baseurl-input]")!;
			expect(baseUrlInput.value).toBe("https://api.deepseek.com/v1");
			expect(container.querySelector('[data-api-preset="deepseek"]')?.getAttribute("data-selected")).toBe("true");
			expect(container.querySelector<HTMLSelectElement>('[data-model-select="custom_api"]')?.value).toBe("deepseek-flash");
			expect(container.querySelector<HTMLInputElement>("[data-workspace-input]")?.value).toBe("/tmp/i5072-ws");
			expect(fetchMock).toHaveBeenCalled();
		});
	});

	afterAll(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
		window.localStorage.clear();
		window.sessionStorage.clear();
		window.history.replaceState(null, "", "/");
		document.title = "";
	});
});
