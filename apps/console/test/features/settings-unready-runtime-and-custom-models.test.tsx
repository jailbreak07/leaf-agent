// @vitest-environment jsdom
import { ColdCache } from "@/data/cold-cache.ts";
import { publishActiveRuntimeConfig, resetActiveRuntimeCacheForTest } from "@/data/active-runtime.ts";
import { SettingsPage } from "@/features/settings/SettingsPage.tsx";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushUntil } from "../helpers/dom.ts";
import { jsonRes } from "../helpers/fixtures.ts";

function setSelect(el: HTMLSelectElement, value: string): void {
	Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set?.call(el, value);
	el.dispatchEvent(new Event("change", { bubbles: true }));
}

describe("SettingsPage blocks saving unready CLI runtimes and isolates custom API model options", () => {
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

	it("keeps hosted quota and preferences when settings have no local provider credentials", async () => {
		publishActiveRuntimeConfig({
			managedRuntime: true,
			managedQuota: { dailyUsedTokens: 420, dailyLimitTokens: 900, hourlyUsedTokens: 42, hourlyLimitTokens: 90 },
		});
		const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
			if (String(input).endsWith("/api/settings")) return jsonRes({
				ok: true, settings: { rootRuntime: "api", projectRuntime: "codex-cli" }, credentials: [], models: [],
			});
			return jsonRes({
				ok: true,
				window: "24h",
				totalUsd: 1.25,
				pools: [],
				breakdown: [],
				destinations: [],
				budget: {
					daily: { spentCents: 125, limitCents: 500, percent: 25, warning: false, exceeded: false },
					monthly: { spentCents: 125, limitCents: 5000, percent: 2.5, warning: false, exceeded: false },
				},
			});
		});
		await act(async () => {
			root.render(<SettingsPage showDesktopCapabilities onOpenSetup={vi.fn()} onOpenDiscovery={vi.fn()}
				fetchImpl={fetchImpl} spendCache={new ColdCache()} />);
		});
		const card = container.querySelector("[data-settings-managed-runtime]");
		expect(card?.textContent).toContain("420 / 900");
		expect(card?.textContent).toContain("42 / 90");
		const spend = container.querySelector("#settings-sec-spend");
		expect(spend?.querySelector("[data-spend-grid]")).not.toBeNull();
		expect(spend?.querySelector("[data-budget-readonly='true']")).not.toBeNull();
		expect(spend?.querySelector("input")).toBeNull();
		expect(container.querySelector('#settings-sec-nodes, [data-settings-toc-item="settings-sec-nodes"], #settings-diagnostics-heading, [data-settings-cli-history-card]')).toBeNull();
		expect(container.querySelector('[data-settings-toc-item="settings-sec-model"]')?.textContent).toBe("托管模型与共享额度");
		expect(container.querySelector('[data-settings-toc-item="settings-sec-memory"]')?.textContent).toBe("记忆（置顶笔记）");
		expect(container.textContent).toContain("工作区数据备份");
		expect(container.textContent).not.toMatch(/本地数据|保存预算|诊断日志|多机节点|记忆与并发|未配置密钥|API 未配置可用凭证|去添加 API Key|本机编码 CLI/);
		for (const name of ["settings-model-section", "runtime-option", "settings-runtime-group", "settings-save",
			"settings-warning-provider-keys", "settings-provider-keys", "settings-runtime-pools", "settings-desktop-capabilities",
			"open-discovery", "open-onboarding"]) {
			expect(container.querySelector(`[data-${name}]`), name).toBeNull();
		}
		for (const name of ["theme-option", "font-size-option", "send-shortcut-option"]) {
			expect(container.querySelector(`[data-${name}]`), name).not.toBeNull();
		}
		expect(fetchImpl.mock.calls.map(([url]) => String(url)).join(" ")).not.toMatch(/local-tools|cli-models|provider-models|cli-history|api\/nodes|diagnostics/);
	});

	it(
		"disables save and blocks form submission when selecting uninstalled, unauthenticated, or " +
			"quota-exhausted CLI runtimes",
		async () => {
		const putPayloads: Array<Record<string, unknown>> = [];
		const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			const method = (init?.method ?? "GET").toUpperCase();
			if (url.endsWith("/api/settings") && method === "GET") {
				return jsonRes({
					ok: true,
					settings: { rootRuntime: "codex-cli", projectRuntime: "api", reasoningEffort: "medium" },
					models: [],
				});
			}
			if (url.endsWith("/api/settings") && method === "PUT") {
				const parsed = JSON.parse(String(init?.body ?? "{}")) as { settings?: Record<string, unknown> };
				putPayloads.push(parsed.settings ?? {});
				return jsonRes({
					ok: true,
					settings: { rootRuntime: "codex-cli", projectRuntime: "api", reasoningEffort: "medium",
						...(parsed.settings ?? {}) },
					models: [],
				});
			}
			if (url.includes("/api/onboarding/local-tools")) {
				return jsonRes({
					ok: true,
					codingClis: [
						{ id: "cli-codex", readiness: "ready" },
						{ id: "cli-kimi", readiness: "needs_sign_in" },
						{ id: "cli-antigravity", readiness: "unknown" },
						{ id: "cli-devin", readiness: "ready" },
					],
				});
			}
			if (url.includes("/api/onboarding/cli-models")) {
				const body = JSON.parse(String(init?.body ?? "{}")) as { cliId?: string };
				if (body.cliId === "cli-claude-code") {
					return jsonRes({ ok: true, cliId: "cli-claude-code", installationState: "not_found", models: [] });
				}
				if (body.cliId === "cli-kimi") {
					return jsonRes({ ok: true, cliId: "cli-kimi", installationState: "installed",
						authState: "unauthenticated", models: [] });
				}
				if (body.cliId === "cli-devin") {
					return jsonRes({
						ok: true,
						cliId: "cli-devin",
						installationState: "installed",
						authState: "authenticated",
						accountUsage: { rateLimited: true, windows: [] },
						models: [],
					});
				}
				if (body.cliId === "cli-antigravity") {
					return jsonRes({ ok: true, cliId: "cli-antigravity", authState: "unknown", models: [] });
				}
				return jsonRes({ ok: true, cliId: body.cliId, installationState: "installed",
					authState: "authenticated", models: [] });
			}
			if (url.includes("/api/monitor/spend")) {
				return jsonRes({ window: "24h", totalUsd: 0, pools: [], breakdown: [], destinations: [] });
			}
			if (url.includes("/api/onboarding/status")) return jsonRes({ workspaceDir: "/tmp/ws" });
			if (url.includes("/api/nodes")) return jsonRes({ ok: true, nodes: [] });
			if (url.includes("/api/settings/provider-keys")) return jsonRes({ ok: true, providers: [] });
			return jsonRes({ code: "NOT_FOUND", error: `Not found: ${url}` }, 404);
		}) as unknown as typeof fetch;

		await act(async () => {
			root.render(<SettingsPage showDesktopCapabilities fetchImpl={fetchImpl} spendCache={new ColdCache()} />);
		});
		const rootOpt = (id: string) => container.querySelector<HTMLButtonElement>(
			`[data-runtime-option="rootRuntime:${id}"]`)!;
		const projOpt = (id: string) => container.querySelector<HTMLButtonElement>(
			`[data-runtime-option="projectRuntime:${id}"]`)!;
		const saveBtn = () => container.querySelector<HTMLButtonElement>("[data-settings-save]")!;
		const form = () => container.querySelector<HTMLFormElement>("[data-settings-model-section] form")!;

		await flushUntil(() => rootOpt("codex-cli")?.textContent?.includes("已就绪") === true);

		// 1. Selecting uninstalled Claude Code disables save and blocks programmatic form submit
		await act(async () => {
			rootOpt("claude-cli").click();
		});
		expect(rootOpt("claude-cli").textContent).toContain("未安装");
		expect(saveBtn().disabled).toBe(true);
		expect(container.querySelector('[data-settings-save-blocked="true"]')?.textContent).toContain("尚未就绪");

		await act(async () => {
			form().dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
		});
		expect(putPayloads).toHaveLength(0);
		expect(container.querySelector("[data-settings-error]")?.textContent).toContain("未安装");

		// 2. Selecting unauthenticated Kimi CLI also disables save and blocks submit
		await act(async () => {
			rootOpt("kimi").click();
		});
		expect(rootOpt("kimi").textContent).toContain("需登录");
		expect(saveBtn().disabled).toBe(true);
		await act(async () => {
			form().dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
		});
		expect(putPayloads).toHaveLength(0);

		// 3. Selecting quota-exhausted CLI (via cli-models live probe) disables save
		await act(async () => {
			rootOpt("devin").click();
		});
		await flushUntil(() => rootOpt("devin").textContent?.includes("当前额度已用尽") === true);
		expect(saveBtn().disabled).toBe(true);

		// 4. Switching projectRuntime to uninstalled CLI also blocks save (even when rootRuntime is ready)
		await act(async () => {
			rootOpt("codex-cli").click();
			projOpt("claude-cli").click();
		});
		expect(saveBtn().disabled).toBe(true);
		await act(async () => {
			form().dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
		});
		expect(putPayloads).toHaveLength(0);

		// 5. Unknown readiness (待确认) remains allowed to save (preserves )
		await act(async () => {
			projOpt("api").click();
			rootOpt("agy-cli").click();
		});
		expect(rootOpt("agy-cli").textContent).toContain("待确认");
		expect(saveBtn().disabled).toBe(false);

		// 6. Switching to API (available) re-enables save and persists cleanly
		await act(async () => {
			rootOpt("api").click();
		});
		expect(saveBtn().disabled).toBe(false);
		expect(container.querySelector('[data-settings-save-blocked="true"]')).toBeNull();
		await act(async () => {
			saveBtn().click();
		});
		await flushUntil(() => putPayloads.length === 1);
		expect(putPayloads[0]).toMatchObject({ rootRuntime: "api" });
	});

	it(
		"does not inject unconfigured cross-vendor default presets in custom API mode and keeps only custom endpoint models",
		async () => {
		const putPayloads: Array<Record<string, unknown>> = [];
		const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			const method = (init?.method ?? "GET").toUpperCase();
			if (url.endsWith("/api/settings/provider-models")) return jsonRes({ ok: true, models: ["my-custom-v1"] });
			if (url.endsWith("/api/settings") && method === "GET") {
				return jsonRes({
					ok: true,
					models: [],
					file: { rootModel: "" },
					settings: {
						rootRuntime: "api",
						projectRuntime: "api",
						activeProviderKind: "custom",
						providerKind: "custom",
						"model.root": "my-custom-v1",
					},
					credentials: [
						{ provider: "custom", configured: true, source: "provider-keys.json", baseUrl: "http://127.0.0.1:18080/v1" },
					],
				});
			}
			if (url.endsWith("/api/settings") && method === "PUT") {
				const parsed = JSON.parse(String(init?.body ?? "{}")) as { settings?: Record<string, unknown> };
				putPayloads.push(parsed.settings ?? {});
				return jsonRes({
					ok: true,
					models: [],
					file: { rootModel: "my-custom-v1" },
					settings: {
						rootRuntime: "api",
						projectRuntime: "api",
						activeProviderKind: "custom",
						providerKind: "custom",
						"model.root": "my-custom-v1",
						...(parsed.settings ?? {}),
					},
				});
			}
			if (url.endsWith("/api/onboarding/status")) {
				return jsonRes({ ok: true, activeProviderKind: "custom", providerKind: "custom", defaultModel: "my-custom-v1" });
			}
			if (url.endsWith("/api/settings/provider-keys")) {
				return jsonRes({
					ok: true,
					providers: [{ provider: "custom", configured: true, source: "provider-keys.json",
						baseUrl: "http://127.0.0.1:18080/v1" }],
				});
			}
			if (url.includes("/api/monitor/spend")) {
				return jsonRes({ window: "24h", totalUsd: 0, pools: [], breakdown: [], destinations: [] });
			}
			if (url.includes("/api/onboarding/status")) return jsonRes({ workspaceDir: "/tmp/ws" });
			if (url.includes("/api/nodes")) return jsonRes({ ok: true, nodes: [] });
			if (url.includes("/api/settings/provider-keys")) return jsonRes({ ok: true, providers: [] });
			return jsonRes({ code: "NOT_FOUND", error: `Not found: ${url}` }, 404);
		}) as unknown as typeof fetch;

		await act(async () => {
			root.render(<SettingsPage showDesktopCapabilities={false} fetchImpl={fetchImpl} spendCache={new ColdCache()} />);
		});
		const rootSelect = () => container.querySelector<HTMLSelectElement>('[data-setting-select="model.root"]')!;
		const workerSelect = () => container.querySelector<HTMLSelectElement>('[data-setting-select="worker"]')!;
		await flushUntil(() => rootSelect()?.disabled === false && rootSelect().value === "my-custom-v1");

		expect(container.querySelector('[data-setting-select="model.project"]')).toBeNull();
		for (const sel of [rootSelect(), workerSelect()]) {
			const vals = [...sel.options].map((o) => o.value);
			expect(vals).toEqual(["", "my-custom-v1", "__leaf_custom_model__"]);
			expect(vals).not.toContain("gpt-4.1");
			expect(vals).not.toContain("claude-sonnet-4-5");
			expect(vals).not.toContain("gemini-2.5-flash");
		}
	});

	it("replaces stale provider models when switching default API provider from openai to custom", async () => {
		let activeProvider: "openai" | "custom" = "openai";
		const providers = [
			{ provider: "openai" as const, configured: true, source: "provider-keys.json" as const,
				keyFingerprint: "sk-o...1111" },
			{ provider: "custom" as const, configured: true, source: "provider-keys.json" as const,
				baseUrl: "http://127.0.0.1:18080/v1" },
		];
		const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			const method = (init?.method ?? "GET").toUpperCase();
			if (url.endsWith("/api/settings") && method === "GET") {
				return jsonRes({
					ok: true,
					models: activeProvider === "openai" ? ["gpt-4.1"] : ["qwen3-coder"],
					file: { rootModel: activeProvider === "openai" ? "gpt-4.1" : "qwen3-coder" },
					settings: {
						rootRuntime: "api",
						projectRuntime: "api",
						activeProviderKind: activeProvider,
						providerKind: activeProvider,
						"model.root": activeProvider === "openai" ? "gpt-4.1" : "qwen3-coder",
					},
					credentials: providers,
				});
			}
			if (url.endsWith("/api/settings") && method === "PUT") {
				const parsed = JSON.parse(String(init?.body ?? "{}")) as { settings?: Record<string, unknown> };
				if (parsed.settings?.activeProviderKind === "custom") activeProvider = "custom";
				return jsonRes({ ok: true, settings: parsed.settings ?? {} });
			}
			if (url.endsWith("/api/settings/provider-keys")) {
				return jsonRes({ ok: true, providers });
			}
			if (url.endsWith("/api/onboarding/status")) {
				return jsonRes({ ok: true, activeProviderKind: activeProvider, providerKind: activeProvider });
			}
			if (url.includes("/api/monitor/spend")) {
				return jsonRes({ window: "24h", totalUsd: 0, pools: [], breakdown: [], destinations: [] });
			}
			if (url.includes("/api/onboarding/status")) return jsonRes({ workspaceDir: "/tmp/ws" });
			if (url.includes("/api/nodes")) return jsonRes({ ok: true, nodes: [] });
			if (url.includes("/api/settings/provider-keys")) return jsonRes({ ok: true, providers: [] });
			return jsonRes({ code: "NOT_FOUND", error: `Not found: ${url}` }, 404);
		}) as unknown as typeof fetch;

		await act(async () => {
			root.render(<SettingsPage showDesktopCapabilities={false} fetchImpl={fetchImpl} spendCache={new ColdCache()} />);
		});
		const rootSelect = () => container.querySelector<HTMLSelectElement>('[data-setting-select="model.root"]')!;
		await flushUntil(() => container.querySelector('[data-provider-key-activate="custom"]') !== null);
		expect([...rootSelect().options].map((o) => o.value)).toContain("gpt-4.1");

		await act(async () => {
			container.querySelector<HTMLButtonElement>('[data-provider-key-activate="custom"]')!.click();
		});
		await flushUntil(() => rootSelect().value === "qwen3-coder");

		const nextVals = [...rootSelect().options].map((o) => o.value);
		expect(nextVals).toEqual(["", "qwen3-coder", "__leaf_custom_model__"]);
		expect(nextVals).not.toContain("gpt-4.1");
		expect(nextVals).not.toContain("claude-sonnet-4-5");
		expect(nextVals).not.toContain("gemini-2.5-flash");
	});

	it("allows selecting and saving configured custom models when models[] is returned by custom endpoint", async () => {
		const putPayloads: Array<Record<string, unknown>> = [];
		const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			const method = (init?.method ?? "GET").toUpperCase();
			if (url.endsWith("/api/settings/provider-models")) return jsonRes({ ok: true, models: [
				"qwen3-coder", "deepseek-r1"] });
			if (url.endsWith("/api/settings") && method === "GET") {
				return jsonRes({
					ok: true,
					models: ["stale-model"],
					settings: {
						rootRuntime: "api",
						projectRuntime: "api",
						activeProviderKind: "custom",
						providerKind: "custom",
						"model.root": "qwen3-coder",
					},
					credentials: [{ provider: "custom", configured: true, source: "provider-keys.json",
						baseUrl: "http://127.0.0.1:18080/v1" }],
				});
			}
			if (url.endsWith("/api/settings") && method === "PUT") {
				const parsed = JSON.parse(String(init?.body ?? "{}")) as { settings?: Record<string, unknown> };
				putPayloads.push(parsed.settings ?? {});
				return jsonRes({
					ok: true,
					models: ["stale-model"],
					settings: {
						rootRuntime: "api",
						projectRuntime: "api",
						activeProviderKind: "custom",
						providerKind: "custom",
						"model.root": "qwen3-coder",
						...(parsed.settings ?? {}),
					},
				});
			}
			if (url.includes("/api/monitor/spend")) {
				return jsonRes({ window: "24h", totalUsd: 0, pools: [], breakdown: [], destinations: [] });
			}
			if (url.includes("/api/onboarding/status")) return jsonRes({ workspaceDir: "/tmp/ws" });
			if (url.includes("/api/nodes")) return jsonRes({ ok: true, nodes: [] });
			if (url.includes("/api/settings/provider-keys")) return jsonRes({ ok: true, providers: [] });
			return jsonRes({ code: "NOT_FOUND", error: `Not found: ${url}` }, 404);
		}) as unknown as typeof fetch;

		await act(async () => {
			root.render(<SettingsPage showDesktopCapabilities={false} fetchImpl={fetchImpl} spendCache={new ColdCache()} />);
		});
		const rootSelect = () => container.querySelector<HTMLSelectElement>('[data-setting-select="model.root"]')!;
		await flushUntil(() => rootSelect()?.disabled === false && rootSelect().value === "qwen3-coder");

		const vals = [...rootSelect().options].map((o) => o.value);
		expect(vals).toEqual(["", "qwen3-coder", "deepseek-r1", "__leaf_custom_model__"]);

		act(() => {
			setSelect(rootSelect(), "deepseek-r1");
		});
		await act(async () => {
			container.querySelector<HTMLButtonElement>("[data-settings-save]")!.click();
		});
		await flushUntil(() => putPayloads.length === 1);
		expect(putPayloads[0]).toEqual({ "model.root": "deepseek-r1" });
	});
});
