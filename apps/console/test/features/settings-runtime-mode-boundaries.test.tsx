// @vitest-environment jsdom
import { App } from "@/app/App.tsx";
import type { BootstrapResponse } from "@/core/protocol/types.ts";
import { publishActiveRuntimeConfig, resetActiveRuntimeCacheForTest } from "@/data/active-runtime.ts";
import { ColdCache } from "@/data/cold-cache.ts";
import { syncEngine } from "@/data/sync-engine.ts";
import { syncStore } from "@/data/sync-store.ts";
import { SettingsPage } from "@/features/settings/SettingsPage.tsx";
import { SpendQuotaView } from "@/features/settings/SpendQuotaView.tsx";
import { WorkspaceBudget } from "@/features/settings/WorkspaceBudget.tsx";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flush, flushUntil } from "../helpers/dom.ts";
import { jsonRes } from "../helpers/fixtures.ts";

const BUDGET_PAYLOAD = {
	daily: { spentCents: 250, inFlightCents: 0, limitCents: 1000, percent: 25, warning: false, exceeded: false },
	monthly: { spentCents: 1200, inFlightCents: 0, limitCents: 5000, percent: 24, warning: false, exceeded: false },
};

function makeSettingsFetch(opts?: {
	managedRuntime?: boolean;
	rootRuntime?: string;
	projectRuntime?: string;
	codingClis?: Array<{ id: string; readiness: string }>;
	writes?: Array<{ method: string; url: string; body?: unknown }>;
}): typeof fetch {
	return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = String(input);
		const method = (init?.method ?? "GET").toUpperCase();
		if (method !== "GET") {
			opts?.writes?.push({ method, url, body: init?.body ? JSON.parse(String(init.body)) : undefined });
		}
		if (url.endsWith("/api/settings") && method === "GET") {
			return jsonRes({
				ok: true,
				...(opts?.managedRuntime ? { managedRuntime: true } : {}),
				settings: {
					rootRuntime: opts?.rootRuntime ?? "api",
					projectRuntime: opts?.projectRuntime ?? "api",
				},
				credentials: [],
				models: [],
			});
		}
		if (url.includes("/api/onboarding/local-tools")) {
			return jsonRes({ ok: true, codingClis: opts?.codingClis ?? [], localModels: [] });
		}
		if (url.includes("/api/onboarding/cli-history")) {
			return jsonRes({ ok: true, projects: [] });
		}
		if (url.includes("/api/monitor/spend")) {
			return jsonRes({
				ok: true,
				window: "24h",
				totalUsd: 2.5,
				pools: [],
				breakdown: [],
				destinations: [],
				budget: BUDGET_PAYLOAD,
			});
		}
		if (url.includes("/api/settings/provider-keys")) return jsonRes({ ok: true, providers: [] });
		if (url.includes("/api/settings/channels")) return jsonRes({ ok: true, channels: [] });
		if (url.includes("/api/runtime-pools")) return jsonRes({ ok: true, locality: "local", localNodeId: "local", slots: [] });
		if (url.includes("/api/session")) return jsonRes({ signedIn: true, needSignIn: false, mode: "passphrase", role: "owner" });
		return jsonRes({ ok: true });
	}) as unknown as typeof fetch;
}

function makeBootstrap(managedRuntime = false): BootstrapResponse {
	const now = Date.UTC(2026, 11, 30, 6, 0, 0);
	return {
		epoch: "e-boundaries",
		minSeq: 1,
		seq: 3,
		serverTime: now,
		build: "test",
		onboardingDone: true,
		...(managedRuntime ? {
			managedRuntime: true,
			managedQuota: { dailyUsedTokens: 300, dailyLimitTokens: 1000, hourlyUsedTokens: 30, hourlyLimitTokens: 100 },
		} : {}),
		actors: [{ id: "agent1", name: "主对话", kind: "root", status: "idle", updatedAt: now }],
		openIssues: [],
		issueDeps: [],
		recentMessages: [],
		unreadRepliesCount: 0,
	};
}

describe("Console runtime mode boundaries across desktop, local web, remote self-hosted, and managed modes", () => {
	let container: HTMLDivElement;
	let root: Root;
	const originalLocation = window.location;

	function mockLocation(urlStr: string): void {
		const u = new URL(urlStr);
		Object.defineProperty(window, "location", {
			configurable: true,
			value: {
				href: u.href, origin: u.origin, protocol: u.protocol, host: u.host, hostname: u.hostname,
				port: u.port, pathname: u.pathname, search: u.search, hash: u.hash,
				assign: vi.fn(), replace: vi.fn(), reload: vi.fn(), toString: () => u.href,
			},
		});
	}

	beforeEach(() => {
		(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
		localStorage.clear();
		sessionStorage.clear();
		resetActiveRuntimeCacheForTest();
		delete (window as unknown as Record<string, unknown>).__LEAF_DESKTOP_BRIDGE__;
		delete (window as unknown as Record<string, unknown>).__TAURI__;
		delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(async () => {
		await act(async () => { root.unmount(); });
		container.remove();
		Object.defineProperty(window, "location", { configurable: true, value: originalLocation });
		delete (window as unknown as Record<string, unknown>).__LEAF_DESKTOP_BRIDGE__;
		delete (window as unknown as Record<string, unknown>).__TAURI__;
		delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
		resetActiveRuntimeCacheForTest();
		vi.restoreAllMocks();
	});

	it.each([
		["native desktop host", "https://remote.invalid/settings", true],
		["local self-hosted web (127.0.0.1)", "http://127.0.0.1:17820/settings", false],
		["local self-hosted web (localhost)", "http://localhost:17820/settings", false],
	])("exposes full local capabilities, editable budgets, and complete TOC on %s", async (_label, urlStr, nativeDesktop) => {
		mockLocation(urlStr);
		if (nativeDesktop) {
			(window as unknown as Record<string, unknown>).__LEAF_DESKTOP_BRIDGE__ = {
				scanLocalTools: vi.fn(),
				getCapabilityConfig: vi.fn(),
				pickWorkspaceDirectory: vi.fn(),
			};
		}
		publishActiveRuntimeConfig({ loaded: true, managedRuntime: false, configured: true });
		const fetchImpl = makeSettingsFetch({ codingClis: [{ id: "cli-codex", readiness: "ready" }] });

		await act(async () => {
			root.render(
				<SettingsPage
					onOpenSetup={vi.fn()}
					onOpenDiscovery={vi.fn()}
					fetchImpl={fetchImpl}
					spendCache={new ColdCache()}
				/>,
			);
		});
		await flushUntil(() => container.querySelector('[data-runtime-option="rootRuntime:codex-cli"]')?.textContent?.includes("已就绪") === true);

		expect(container.querySelector('[data-runtime-option="rootRuntime:codex-cli"]')).not.toBeNull();
		expect(container.querySelector('[data-runtime-option="rootRuntime:claude-cli"]')).not.toBeNull();
		expect(container.querySelector('[data-runtime-option="rootRuntime:codex-cli"]')?.getAttribute("title")).toContain("本机");
		expect(container.querySelector('[data-settings-toc-item="settings-sec-nodes"]')).not.toBeNull();
		expect(container.querySelector("#settings-sec-nodes")).not.toBeNull();
		expect(container.querySelector("[data-settings-desktop-capabilities]")).not.toBeNull();
		expect(container.querySelector("[data-settings-node-pairing]")).not.toBeNull();
		expect(container.querySelector("[data-open-discovery]")).not.toBeNull();
		expect(container.querySelector("[data-open-onboarding]")).not.toBeNull();
		expect(container.querySelector("[data-settings-cli-history-card]")).not.toBeNull();
		expect(container.querySelector("#settings-diagnostics-heading")).not.toBeNull();
		expect(container.textContent).toContain("本地数据");
		expect(container.querySelector("#settings-sec-spend input")).not.toBeNull();
		expect(container.querySelector("#settings-sec-spend")?.textContent).toContain("保存预算");
	});

	it("hides unready local CLIs and local-only guidance on remote self-hosted browsers while keeping server-ready CLIs", async () => {
		mockLocation("https://leaf.example.com/settings");
		publishActiveRuntimeConfig({ loaded: true, managedRuntime: false, configured: true });
		const emptyFetch = makeSettingsFetch({ codingClis: [] });

		await act(async () => {
			root.render(
				<SettingsPage
					onOpenSetup={vi.fn()}
					onOpenDiscovery={vi.fn()}
					fetchImpl={emptyFetch}
					spendCache={new ColdCache()}
				/>,
			);
		});
		await flush();

		// Pure remote browser with no server-ready CLIs hides local CLI pills and local-only affordances
		expect(container.querySelector('[data-runtime-option="rootRuntime:api"]')).not.toBeNull();
		expect(container.querySelector('[data-runtime-option="rootRuntime:harness"]')).not.toBeNull();
		expect(container.querySelector('[data-runtime-option="rootRuntime:codex-cli"]')).toBeNull();
		expect(container.querySelector('[data-runtime-option="rootRuntime:claude-cli"]')).toBeNull();
		expect(container.querySelector('[data-runtime-option="projectRuntime:codex-cli"]')).toBeNull();
		expect(container.querySelector("[data-settings-desktop-capabilities]")).toBeNull();
		expect(container.querySelector("[data-open-discovery]")).toBeNull();
		expect(container.querySelector("[data-settings-cli-history-card]")).toBeNull();
		expect(container.querySelector("[data-settings-node-pairing]")).not.toBeNull();
		expect(container.querySelector("[data-open-onboarding]")).not.toBeNull();
		expect(container.querySelector("#settings-diagnostics-heading")).not.toBeNull();
		expect(container.querySelector("#settings-sec-spend input")).not.toBeNull();
		expect(container.textContent).not.toContain("或选择已就绪的本机工具");

		// When the remote Gateway has a ready CLI, expose only that server-ready CLI with server-oriented copy
		await act(async () => { root.unmount(); });
		root = createRoot(container);
		const readyFetch = makeSettingsFetch({
			rootRuntime: "codex-cli",
			projectRuntime: "api",
			codingClis: [
				{ id: "cli-codex", readiness: "ready" },
				{ id: "cli-kimi", readiness: "needs_sign_in" },
			],
		});
		await act(async () => {
			root.render(
				<SettingsPage
					onOpenSetup={vi.fn()}
					onOpenDiscovery={vi.fn()}
					fetchImpl={readyFetch}
					spendCache={new ColdCache()}
				/>,
			);
		});
		await flushUntil(() => container.querySelector('[data-runtime-option="rootRuntime:codex-cli"]')?.textContent?.includes("已就绪") === true);

		const codexOpt = container.querySelector<HTMLButtonElement>('[data-runtime-option="rootRuntime:codex-cli"]')!;
		expect(codexOpt).not.toBeNull();
		expect(codexOpt.getAttribute("title")).toContain("服务端");
		expect(codexOpt.getAttribute("title")).not.toContain("本机");
		expect(container.querySelector('[data-runtime-option="projectRuntime:codex-cli"]')).not.toBeNull();
		expect(container.querySelector('[data-runtime-option="rootRuntime:kimi"]')).toBeNull();
		expect(container.querySelector('[data-runtime-option="rootRuntime:claude-cli"]')).toBeNull();
		expect(container.querySelector("[data-settings-api-optional-hint]")?.textContent).toBe("API 密钥未配置（当前使用服务端 CLI）");
		expect(container.querySelector("[data-settings-desktop-capabilities]")).toBeNull();
	});

	it("suppresses local project discovery on remote browsers in App while keeping setup entry for self-hosted owners", async () => {
		mockLocation("https://leaf.example.com/");
		vi.spyOn(syncEngine, "start").mockImplementation(() => {});
		vi.spyOn(syncEngine, "stop").mockImplementation(() => {});
		vi.spyOn(syncEngine, "onAuthChange").mockImplementation(() => {});
		syncStore.reset();
		syncStore.hydrate(makeBootstrap(false));
		syncStore.setAuthState({ checked: true, authenticated: true });
		publishActiveRuntimeConfig({ loaded: true, managedRuntime: false, configured: true });
		vi.spyOn(globalThis, "fetch").mockImplementation(makeSettingsFetch());

		act(() => { root.render(<App />); });
		await flushUntil(() => container.querySelector("[data-chat-pane]") !== null);
		expect(container.querySelector("[data-open-discovery]")).toBeNull();
	});

	it("enforces managed runtime boundaries: filtered TOC, hidden host controls, backup label, and read-only budgets", async () => {
		mockLocation("https://hosted.example.com/settings");
		const writes: Array<{ method: string; url: string; body?: unknown }> = [];
		publishActiveRuntimeConfig({
			loaded: true,
			managedRuntime: true,
			configured: true,
			managedQuota: { dailyUsedTokens: 300, dailyLimitTokens: 1000, hourlyUsedTokens: 30, hourlyLimitTokens: 100 },
		});
		const fetchImpl = makeSettingsFetch({ managedRuntime: true, writes });

		await act(async () => {
			root.render(
				<SettingsPage
					showDesktopCapabilities
					onOpenSetup={vi.fn()}
					onOpenDiscovery={vi.fn()}
					fetchImpl={fetchImpl}
					spendCache={new ColdCache()}
				/>,
			);
		});
		await flushUntil(() => container.querySelector("[data-budget-readonly='true']") !== null);

		// TOC excludes nodes section and uses managed labels
		const tocIds = [...container.querySelectorAll<HTMLElement>("[data-settings-toc-item]")].map((el) => el.dataset.settingsTocItem);
		expect(tocIds).not.toContain("settings-sec-nodes");
		expect(container.querySelector('[data-settings-toc-item="settings-sec-model"]')?.textContent).toBe("托管模型与共享额度");
		expect(container.querySelector('[data-settings-toc-item="settings-sec-memory"]')?.textContent).toBe("记忆（置顶笔记）");

		// Host-only sections are hidden
		expect(container.querySelector("#settings-sec-nodes")).toBeNull();
		expect(container.querySelector("[data-settings-node-pairing]")).toBeNull();
		expect(container.querySelector("[data-settings-desktop-capabilities]")).toBeNull();
		expect(container.querySelector("#settings-diagnostics-heading")).toBeNull();
		expect(container.querySelector("[data-settings-cli-history-card]")).toBeNull();
		expect(container.querySelector("[data-open-discovery]")).toBeNull();
		expect(container.querySelector("[data-open-onboarding]")).toBeNull();

		// Backup section uses managed wording
		expect(container.textContent).toContain("工作区数据备份");
		expect(container.textContent).not.toContain("本地数据");

		// Spend section keeps read-only visibility without editable budget controls
		const spendSection = container.querySelector("#settings-sec-spend")!;
		expect(spendSection.querySelector("[data-spend-grid]")).not.toBeNull();
		expect(spendSection.querySelector("[data-budget-readonly='true']")).not.toBeNull();
		expect(spendSection.querySelectorAll("input")).toHaveLength(0);
		expect(spendSection.textContent).toContain("$10.00");
		expect(spendSection.textContent).toContain("$50.00");
		expect(spendSection.textContent).not.toContain("保存预算");
		expect(writes).toHaveLength(0);
	});

	it("renders SpendQuotaView and WorkspaceBudget strictly read-only in managed mode, including exceeded status", async () => {
		const onDirty = vi.fn();
		const onSaved = vi.fn();
		const fetchImpl = makeSettingsFetch({ managedRuntime: true });

		await act(async () => {
			root.render(
				<SpendQuotaView
					managedRuntime
					timeWindow="24h"
					cache={new ColdCache()}
					store={syncStore}
					fetchImpl={fetchImpl}
					onBudgetDirtyChange={onDirty}
				/>,
			);
		});
		await flushUntil(() => container.querySelector("[data-budget-readonly='true']") !== null);
		expect(container.querySelectorAll("input")).toHaveLength(0);
		expect(container.textContent).not.toContain("保存预算");
		expect(onDirty).not.toHaveBeenCalled();

		await act(async () => {
			root.render(
				<WorkspaceBudget
					readOnly
					budget={{
						daily: { spentCents: 1000, inFlightCents: 0, limitCents: 1000, percent: 100, warning: true, exceeded: true },
						monthly: { spentCents: 1000, inFlightCents: 0, limitCents: 5000, percent: 20, warning: false, exceeded: false },
					}}
					onSaved={onSaved}
					onDirtyChange={onDirty}
				/>,
			);
		});
		expect(container.querySelector("[data-budget-readonly='true']")).not.toBeNull();
		expect(container.querySelectorAll("input")).toHaveLength(0);
		expect(container.textContent).toContain("已暂停新的付费 API 调用，等待周期重置后恢复");
		expect(container.textContent).not.toMatch(/保存预算|提高或清除上限|留空保存可取消/);
		expect(onSaved).not.toHaveBeenCalled();
	});
});
