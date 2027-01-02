// @vitest-environment jsdom
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ColdCache } from "@/data/cold-cache.ts";
import { SettingsPage } from "@/features/settings/SettingsPage.tsx";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { jsonRes } from "../helpers/fixtures.ts";
import { flushUntil, setInputValue } from "../helpers/dom.ts";
import {
	formatActiveRuntimeDisplay,
	normalizeRuntimeMode,
	resetActiveRuntimeCacheForTest,
	RUNTIME_MODE_OPTIONS,
} from "@/data/active-runtime.ts";
import { ReceiptBadge } from "@/ui/feedback/ReceiptBadge.tsx";
import { ProviderKeysSection } from "@/features/settings/ProviderKeysSection.tsx";

describe("GatewayHostBridge reuse across desktop scans", () => {
	describe("SettingsPage preserves GatewayHostBridge across desktop capability sub-tab switches", () => {
		let container: HTMLDivElement;
		let root: Root;
		let originalEventSource: typeof EventSource | undefined;

		beforeEach(() => {
			(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
			delete (window as unknown as { __TAURI__?: unknown }).__TAURI__;
			delete (window as unknown as { __LEAF_DESKTOP_HOST__?: unknown }).__LEAF_DESKTOP_HOST__;
			originalEventSource = globalThis.EventSource;
			localStorage.clear();
			container = document.createElement("div");
			document.body.appendChild(container);
			root = createRoot(container);
		});

		afterEach(() => {
			act(() => {
				root.unmount();
			});
			container.remove();
			if (originalEventSource === undefined) {
				delete (globalThis as { EventSource?: typeof EventSource }).EventSource;
			} else {
				globalThis.EventSource = originalEventSource;
			}
			vi.restoreAllMocks();
		});

		it("auto-scans local CLIs without misplaced recent-operations tab or secondary SSE stream", async () => {
			let bootstrapCalls = 0;
			const createdEs: Array<{ url: string; closed: boolean }> = [];

			class TrackingEventSource {
				url: string;
				closed = false;
				onerror: ((ev: Event) => void) | null = null;
				constructor(url: string) {
					this.url = url;
					createdEs.push(this);
				}
				addEventListener() {}
				close() {
					this.closed = true;
				}
			}
			globalThis.EventSource = TrackingEventSource as unknown as typeof EventSource;

			const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
				const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
				if (url.endsWith("/api/bootstrap")) {
					bootstrapCalls += 1;
					return jsonRes({ seq: 10, epoch: "ep-settings" });
				}
				if (url.endsWith("/api/settings")) {
					return jsonRes({ ok: true, settings: {}, models: ["gpt-5.4"] });
				}
				if (url.endsWith("/api/onboarding/status")) {
					return jsonRes({ workspaceDir: "/Users/example-user/LeafAgent" });
				}
				if (url.endsWith("/api/nodes")) {
					return jsonRes({
						ok: true,
						nodes: [
							{
								nodeId: "node-mac-1",
								deviceLabel: "Local Mac",
								connected: true,
								runtimes: ["codex"],
								capabilities: ["cli:codex", "mcp:github"],
							},
						],
					});
				}
				if (url.includes("/api/monitor/spend")) {
					return jsonRes({ window: "24h", totalUsd: 0, pools: [], breakdown: [], destinations: [] });
				}
				if (url.includes("/api/onboarding/status")) return jsonRes({ workspaceDir: "/tmp/ws" });
				if (url.includes("/api/settings/provider-keys")) return jsonRes({ ok: true, providers: [] });
				if (url.includes("/api/onboarding/local-tools")) return jsonRes({ ok: true, codingClis: [],
					mcpServers: [], modelRuntimes: [], gitRepos: [], browserProfiles: [] });
				return jsonRes({ code: "NOT_FOUND", error: `Not found: ${url}` }, 404);
			}) as unknown as typeof fetch;

			act(() => {
				root.render(<SettingsPage fetchImpl={fetchImpl} spendCache={new ColdCache()} />);
			});
			await flushUntil(() => container.querySelector("[data-settings-toggle-capabilities]") !== null);

			// Drawer closed initially -> no bootstrap or SSE yet
			expect(bootstrapCalls).toBe(0);
			expect(createdEs.length).toBe(0);

			act(() => {
				container.querySelector<HTMLButtonElement>("[data-settings-toggle-capabilities]")!.click();
			});
			await flushUntil(() => container.querySelector("[data-settings-capabilities-drawer]") !== null);
			const drawer = container.querySelector("[data-settings-capabilities-drawer]")!;
			expect(drawer.querySelectorAll('[role="tab"]')).toHaveLength(0);
			expect(drawer.textContent).not.toContain("最近操作");
			expect(drawer.querySelector(".ldk-ladder, [data-per-task-privilege]")).toBeNull();

			await flushUntil(() => (container.textContent ?? "").includes("重新扫描"));

			expect(drawer.textContent).not.toMatch(/MCP|github|代码仓库|浏览器资料|新任务默认扩展权限|重新授权|急停/);
			expect(vi.mocked(fetchImpl).mock.calls.some(([url]) => String(url).endsWith("/api/approvals"))).toBe(false);
			expect(bootstrapCalls).toBe(0);
			expect(createdEs.length).toBe(0);

			// Collapse drawer cleanly
			act(() => {
				container.querySelector<HTMLButtonElement>("[data-settings-toggle-capabilities]")!.click();
			});
			await flushUntil(() => container.querySelector("[data-settings-capabilities-drawer]") === null);
			expect(createdEs.length).toBe(0);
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

describe("Kimi Code and Pi CLI runtime modes", () => {
	describe("Console settings & runtime display for Kimi Code and Pi CLI", () => {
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

		it("normalizes and formats kimi & pi runtime modes and prefixes", () => {
			expect(RUNTIME_MODE_OPTIONS.some((o) => o.id === "kimi")).toBe(true);
			expect(RUNTIME_MODE_OPTIONS.some((o) => o.id === "pi")).toBe(true);
			expect(normalizeRuntimeMode("kimi")).toBe("kimi");
			expect(normalizeRuntimeMode("kimi-cli")).toBe("kimi");
			expect(normalizeRuntimeMode("oar-kimi")).toBe("kimi");
			expect(normalizeRuntimeMode("pi")).toBe("pi");
			expect(normalizeRuntimeMode("pi-rpc")).toBe("pi");
			expect(normalizeRuntimeMode("oar-pi")).toBe("pi");

			const kimiDisplay = formatActiveRuntimeDisplay({ runtimeMode: "kimi", model: "kimi/kimi-k2" });
			expect(kimiDisplay.isLocalCli).toBe(true);
			expect(kimiDisplay.runtimeLabel).toBe("Kimi Code");
			expect(kimiDisplay.modelLabel).toBe("kimi-k2");

			const piDisplay = formatActiveRuntimeDisplay({ runtimeMode: "pi", model: "pi/anthropic/claude-sonnet-4-5" });
			expect(piDisplay.isLocalCli).toBe(true);
			expect(piDisplay.runtimeLabel).toBe("Pi CLI");
			expect(piDisplay.modelLabel).toBe("anthropic/claude-sonnet-4-5");
		});

		it("shows local readiness and warns before saving unavailable engines", async () => {
			const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
				const url = String(input);
				if (url.includes("/api/onboarding/local-tools")) return jsonRes({ ok: true, codingClis: [
					{ id: "cli-codex", readiness: "ready" }, { id: "cli-kimi", readiness: "needs_sign_in" },
				] });
				if (url.includes("/api/settings")) return jsonRes({ settings: { rootRuntime: "codex-cli",
					projectRuntime: "api" } });
				return jsonRes({ ok: true });
			});
			await act(async () => root.render(<SettingsPage fetchImpl={fetchImpl} />));
			const option = (id: string) => container.querySelector<HTMLButtonElement>(
				`[data-runtime-option="rootRuntime:${id}"]`)!;
			await flushUntil(() => option("codex-cli")?.textContent?.includes("已就绪") === true);
			expect(option("claude-cli").textContent).toContain("未安装");
			expect(option("kimi").textContent).toContain("需登录");
			await act(async () => option("claude-cli").click());
			expect(container.textContent).toContain("安装并登录");
			await act(async () => option("kimi").click());
			expect(container.textContent).toContain("需登录，请先");
		});

		it("shows a failed receipt instead of a read check", async () => {
			await act(async () => root.render(<ReceiptBadge variant="inline" receipt={{ failed: true, deliveredAt: 1 }} />));
			expect(container.textContent).toBe("处理失败");
		});

		it("renders SettingsPage with kimi & pi runtimes without throwing", async () => {
			const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
				const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
				if (url.includes("/api/settings")) {
					return jsonRes({
						settings: {
							rootRuntime: "kimi",
							projectRuntime: "pi",
							"model.root": "kimi/kimi-k2",
							"model.project": "pi/anthropic/claude-sonnet-4-5",
						},
						fields: [],
					});
				}
				if (url.includes("/api/onboarding/cli-models")) {
					return jsonRes({
						ok: true,
						cliId: "cli-kimi",
						source: "curated",
						authState: "authenticated",
						defaultModel: "kimi-k2",
						models: [{ id: "kimi-k2", label: "Kimi K2", source: "live", isDefault: true }],
						cached: false,
						latencyMs: 5,
					});
				}
				if (url.includes("/api/settings/provider-keys")) {
					return jsonRes({ ok: true, providers: [] });
				}
				if (url.includes("/api/monitor/spend")) return jsonRes({ window: "24h", totalUsd: 0, pools: [],
					breakdown: [], destinations: [] });
				if (url.includes("/api/onboarding/status")) return jsonRes({ workspaceDir: "/tmp/ws" });
				if (url.includes("/api/nodes")) return jsonRes({ ok: true, nodes: [] });
				return jsonRes({ code: "NOT_FOUND", error: `Not found: ${url}` }, 404);
			});
			vi.stubGlobal("fetch", fetchMock);

			await act(async () => {
				root.render(<SettingsPage />);
			});
			await flushUntil(() => (container.textContent ?? "").includes("Kimi Code"));

			expect(container.textContent ?? "").toContain("Kimi Code");
			expect(container.textContent ?? "").toContain("Pi CLI");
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

describe("Worker model reset on project runtime switch", () => {
	describe("SettingsPage clears workerModel when switching projectRuntime", () => {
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

		it("resets workerModel when switching projectRuntime and submits cleared worker without dual-writing model.project",
			async () => {
			let savedSettings: Record<string, unknown> | null = null;
			const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
				const url = String(input);
				const method = (init?.method ?? "GET").toUpperCase();
				if (url.includes("/api/settings") && method === "GET") {
					return jsonRes({
						settings: {
							rootRuntime: "codex-cli",
							projectRuntime: "codex-cli",
							worker: "gpt-5.3-codex",
						},
					});
				}
				if (url.includes("/api/settings") && method === "PUT") {
					const body = JSON.parse(String(init?.body ?? "{}")) as { settings?: Record<string, unknown> };
					savedSettings = body.settings ?? null;
					return jsonRes({ ok: true, settings: savedSettings });
				}
				if (url.includes("/api/onboarding/local-tools")) {
					return jsonRes({
						ok: true,
						codingClis: [
							{ id: "cli-codex", readiness: "ready" },
							{ id: "cli-claude-code", readiness: "ready" },
						],
					});
				}
				if (url.includes("/api/onboarding/cli-models")) {
					return jsonRes({ ok: true, models: [] });
				}
				return jsonRes({ ok: true });
			});

			await act(async () => root.render(<SettingsPage fetchImpl={fetchImpl} />));
			const workerSelect = () => container.querySelector<HTMLSelectElement>('[data-setting-select="worker"]');
			await flushUntil(() => workerSelect()?.value === "gpt-5.3-codex");

			expect(container.querySelector('[data-setting-select="model.project"]')).toBeNull();
			expect(workerSelect()?.value).toBe("gpt-5.3-codex");

			const claudeProjectBtn = container.querySelector<HTMLButtonElement>(
				'[data-runtime-option="projectRuntime:claude-cli"]');
			expect(claudeProjectBtn).not.toBeNull();
			await act(async () => {
				claudeProjectBtn!.click();
			});

			expect(workerSelect()?.value).toBe("");

			const saveBtn = container.querySelector<HTMLButtonElement>("[data-settings-save]");
			expect(saveBtn).not.toBeNull();
			await act(async () => {
				saveBtn!.click();
			});
			await flushUntil(() => savedSettings !== null);

			expect(savedSettings).toEqual({
				projectRuntime: "claude-cli",
				worker: "",
			});
		});

		it(
			"falls back to model.worker when worker is absent, ignores retired model.project, and saves only worker",
			async () => {
			const savedPatches: Record<string, unknown>[] = [];
			let serverSettings: Record<string, unknown> = {
				rootRuntime: "api",
				projectRuntime: "api",
				"model.root": "gpt-5.4",
				"model.worker": "gpt-5.4-pro",
			};
			const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
				const url = String(input);
				const method = (init?.method ?? "GET").toUpperCase();
				if (url.includes("/api/settings") && method === "GET") {
					return jsonRes({ ok: true, models: ["gpt-5.4", "gpt-5.4-pro", "gpt-5.4-mini"], settings: { ...serverSettings } });
				}
				if (url.includes("/api/settings") && method === "PUT") {
					const body = JSON.parse(String(init?.body ?? "{}")) as { settings?: Record<string, unknown> };
					const patch = body.settings ?? {};
					savedPatches.push(patch);
					serverSettings = { ...serverSettings, ...patch };
					return jsonRes({ ok: true, models: ["gpt-5.4", "gpt-5.4-pro", "gpt-5.4-mini"], settings: { ...serverSettings } });
				}
				return jsonRes({ ok: true, models: ["gpt-5.4", "gpt-5.4-pro", "gpt-5.4-mini"] });
			});

			await act(async () => root.render(<SettingsPage fetchImpl={fetchImpl} />));
			const workerSelect = () => container.querySelector<HTMLSelectElement>('[data-setting-select="worker"]');
			await flushUntil(() => workerSelect()?.value === "gpt-5.4-pro");

			// Removed shadowed model.project dropdown; model.worker hydrates worker select
			expect(container.querySelector('[data-setting-select="model.project"]')).toBeNull();
			expect(workerSelect()?.value).toBe("gpt-5.4-pro");
			expect(container.textContent).toContain("后台与子任务模型");
			expect(container.textContent).not.toContain("单次子任务模型");

			// Saving a new sub-task model writes ONLY settings.worker (never dual-writes model.project)
			const selectSetter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set;
			await act(async () => {
				selectSetter?.call(workerSelect()!, "gpt-5.4-mini");
				workerSelect()!.dispatchEvent(new Event("change", { bubbles: true }));
			});
			await act(async () => {
				container.querySelector<HTMLButtonElement>("[data-settings-save]")!.click();
			});
			await flushUntil(() => savedPatches.length === 1);

			expect(savedPatches[0]).toEqual({ worker: "gpt-5.4-mini" });
			expect(savedPatches[0]).not.toHaveProperty("model.project");
			expect(workerSelect()?.value).toBe("gpt-5.4-mini");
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

describe("Vendor presets and keyless local LAN probing", () => {
	describe("Settings ProviderKeysSection vendor presets, in-page test/fetch models, and keyless LAN save", () => {
		let container: HTMLDivElement;
		let root: Root;

		beforeEach(() => {
			container = document.createElement("div");
			document.body.appendChild(container);
			root = createRoot(container);
		});

		afterEach(() => {
			act(() => root.unmount());
			container.remove();
			vi.restoreAllMocks();
		});

		it("renders all 7 vendor/local presets, probes keyless LAN Ollama in-page, and saves without API Key", async () => {
			const calls: Array<{ url: string; method: string; body?: Record<string, unknown> }> = [];
			const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
				const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
				const method = (init?.method ?? "GET").toUpperCase();
				const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
				calls.push({ url, method, body });
				if (url.endsWith("/api/settings/provider-keys") && method === "GET") {
					return jsonRes({ ok: true, providers: [] });
				}
				if (url.endsWith("/api/onboarding/verify-provider") && method === "POST") {
					return jsonRes({
						ok: true,
						latencyMs: 18,
						models: ["qwen3:14b", "deepseek-r1:14b"],
						verifiedBaseUrl: "http://192.168.1.50:11434/v1",
						detail: "已连通",
					});
				}
				if (url.endsWith("/api/settings/provider-keys") && method === "POST") {
					return jsonRes({
						ok: true,
						credential: { provider: "custom", configured: true, source: "provider-keys.json",
							baseUrl: "http://192.168.1.50:11434/v1", apiMode: "chat" },
						providers: [{ provider: "custom", configured: true, source: "provider-keys.json",
							baseUrl: "http://192.168.1.50:11434/v1", apiMode: "chat" }],
					});
				}
				return jsonRes({ ok: true });
			}) as unknown as typeof fetch;

			await act(async () => {
				root.render(<ProviderKeysSection cardCls="card" fetchImpl={fetchImpl} defaultExpanded />);
			});
			await flushUntil(() => container.querySelector("[data-provider-presets]") !== null);

			const presetIds = [...container.querySelectorAll<HTMLButtonElement>("[data-provider-preset]")]
				.map((b) => b.dataset.providerPreset);
			expect(presetIds).toEqual(["deepseek", "dashscope", "zhipu", "moonshot", "volcengine", "ollama", "lmstudio"]);

			// Clicking DeepSeek fills its base URL and shows curated models
			act(() => container.querySelector<HTMLButtonElement>('[data-provider-preset="deepseek"]')!.click());
			expect(container.querySelector<HTMLInputElement>('[data-provider-key-input="baseUrl"]')!.value)
				.toBe("https://api.deepseek.com/v1");
			expect(container.querySelector('[data-provider-key-model-option="deepseek-flash"]')).not.toBeNull();

			// Clicking Ollama preset + changing URL to LAN IP without API Key -> test & fetch models -> save
			act(() => container.querySelector<HTMLButtonElement>('[data-provider-preset="ollama"]')!.click());
			const urlInput = container.querySelector<HTMLInputElement>('[data-provider-key-input="baseUrl"]')!;
			act(() => setInputValue(urlInput, "http://192.168.1.50:11434/v1"));

			act(() => container.querySelector<HTMLButtonElement>("[data-provider-key-test]")!.click());
			await flushUntil(() => container.querySelector('[data-provider-key-test-status="ok"]') !== null);
			expect(container.querySelector('[data-provider-key-test-status="ok"]')?.textContent).toContain("获取到 2 个可用模型");
			expect(container.querySelector<HTMLInputElement>('[data-provider-key-input="model"]')!.value).toBe("qwen3:14b");

			const verifyCall = calls.find((c) => c.url.endsWith("/api/onboarding/verify-provider"));
			expect(verifyCall?.body).toMatchObject({ provider: "custom", providerKind: "ollama",
				baseUrl: "http://192.168.1.50:11434/v1" });
			expect(verifyCall?.body?.apiKey).toBeUndefined();

			act(() => container.querySelector<HTMLButtonElement>('[data-provider-key-model-option="deepseek-r1:14b"]')!.click());
			expect(container.querySelector<HTMLInputElement>('[data-provider-key-input="model"]')!.value)
				.toBe("deepseek-r1:14b");

			act(() => container.querySelector<HTMLButtonElement>("[data-provider-key-save]")!.click());
			await flushUntil(() => container.querySelector("[data-provider-key-saved]") !== null);

			const saveCall = calls.find((c) => c.url.endsWith("/api/settings/provider-keys") && c.method === "POST");
			expect(saveCall?.body).toMatchObject({
				provider: "custom",
				baseUrl: "http://192.168.1.50:11434/v1",
				model: "deepseek-r1:14b",
				setAsRuntime: true,
			});
			expect(saveCall?.body?.apiKey).toBeUndefined();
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
