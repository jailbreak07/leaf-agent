// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "@/app/App.tsx";
import { resetActiveRuntimeCacheForTest } from "@/data/active-runtime.ts";
import { syncEngine } from "@/data/sync-engine.ts";
import { syncStore } from "@/data/sync-store.ts";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function setViewportWidth(width: number) {
	Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: width });
	Object.defineProperty(document.documentElement, "clientWidth", { configurable: true, writable: true, value: width });
	window.dispatchEvent(new Event("resize"));
}

function makeBootstrap(): Parameters<typeof syncStore.hydrate>[0] {
	return {
		epoch: "e1",
		seq: 1,
		minSeq: 0,
		serverTime: Date.now(),
		build: "test",
		unreadRepliesCount: 0,
		unreadCutoverAt: 0,
		onboardingDone: true,
		actors: [{ id: "agent1", name: "Master", kind: "root", status: "idle", updatedAt: Date.now() }],
		openIssues: [],
		issueDeps: [],
		recentMessages: [],
	};
}

function jsonRes(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

async function waitFor<T>(fn: () => T | null | undefined, timeoutMs = 3000): Promise<T> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		await act(async () => { await new Promise((r) => setTimeout(r, 15)); });
		const val = fn();
		if (val) return val;
	}
	throw new Error("Timed out waiting for condition");
}

function setNativeInputValue(input: HTMLInputElement, value: string) {
	const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
	setter?.call(input, value);
	input.dispatchEvent(new Event("input", { bubbles: true }));
}

describe("Settings unsaved leave guard and 390px mobile nav unification", () => {
	let container: HTMLDivElement;
	let root: Root;
	const origInnerWidth = window.innerWidth;
	const origFetch = globalThis.fetch;

	beforeEach(() => {
		vi.spyOn(syncEngine, "start").mockImplementation(() => {});
		vi.spyOn(syncEngine, "stop").mockImplementation(() => {});
		vi.spyOn(syncEngine, "onAuthChange").mockImplementation(() => {});
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
		localStorage.clear();
		window.history.replaceState({}, "", "/");
		setViewportWidth(1440);
	});

	afterEach(() => {
		act(() => { root.unmount(); });
		container.remove();
		setViewportWidth(origInnerWidth);
		globalThis.fetch = origFetch;
		localStorage.clear();
		resetActiveRuntimeCacheForTest();
		window.history.replaceState({}, "", "/");
		vi.restoreAllMocks();
	});

	it("prompts before leaving /settings with unsaved changes, guards beforeunload, and clears guard after save",
		async () => {
		setViewportWidth(1440);
		window.history.replaceState({}, "", "/settings");
		syncStore.setAuthState({ authenticated: true, checked: true });
		syncStore.hydrate(makeBootstrap());

		let savedWorkspace = "/tmp/original-ws";
		globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			if (url.includes("/api/session")) return jsonRes({ authRequired: false, authenticated: true });
			if (url.includes("/api/settings") && init?.method === "PUT") {
				const parsed = JSON.parse(String(init.body ?? "{}")) as { settings?: { workspaceDir?: string } };
				if (parsed.settings?.workspaceDir) savedWorkspace = parsed.settings.workspaceDir;
				return jsonRes({ ok: true, settings: { workspaceDir: savedWorkspace, rootRuntime: "api",
					projectRuntime: "api", reasoningEffort: "medium", compactAtTokens: 300000 } });
			}
			if (url.includes("/api/settings")) {
				return jsonRes({ ok: true, settings: { workspaceDir: savedWorkspace, rootRuntime: "api",
					projectRuntime: "api", reasoningEffort: "medium", compactAtTokens: 300000 } });
			}
			if (url.includes("/api/monitor/spend")) return jsonRes({ window: "24h", totalUsd: 0, pools: [],
				breakdown: [], destinations: [] });
			if (url.includes("/api/onboarding/status")) return jsonRes({ configured: true, onboardingCompleted: true,
				workspaceDir: "/tmp/ws" });
			if (url.includes("/api/onboarding/local-tools")) return jsonRes({ ok: true, codingClis: [],
				mcpServers: [], modelRuntimes: [], gitRepos: [], browserProfiles: [] });
			if (url.includes("/api/nodes")) return jsonRes({ ok: true, nodes: [] });
			if (url.includes("/api/issues/owner-rail")) return jsonRes({ items: [] });
			return jsonRes({ code: "NOT_FOUND", error: `Not found: ${url}` }, 404);
		}) as unknown as typeof fetch;

		const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(false);

		act(() => { root.render(<App />); });
		const wsInput = await waitFor(() => container.querySelector<HTMLInputElement>('[data-setting-input="workspaceDir"]'));
		await waitFor(() => (!wsInput.disabled ? wsInput : null));

		// Make settings dirty
		act(() => { setNativeInputValue(wsInput, "/tmp/r55-unsaved-workspace"); });
		await waitFor(() => container.querySelector('[data-settings-dirty="true"]'));

		// beforeunload is prevented while dirty
		const beforeUnload = new Event("beforeunload", { cancelable: true });
		window.dispatchEvent(beforeUnload);
		expect(beforeUnload.defaultPrevented).toBe(true);

		// Clicking sidebar Kanban while dirty opens in-app confirmation (never native window.confirm); cancelling
		// keeps user on /settings with unsaved draft
		const kanbanBtn = container.querySelector<HTMLButtonElement>("[data-rail-kanban]");
		expect(kanbanBtn).not.toBeNull();
		act(() => { kanbanBtn!.click(); });
		await waitFor(() => container.querySelector("[data-settings-leave-dialog]"));
		expect(confirmSpy).not.toHaveBeenCalled();
		act(() => { container.querySelector<HTMLButtonElement>("[data-settings-leave-cancel]")!.click(); });
		expect(container.querySelector("[data-settings-leave-dialog]")).toBeNull();
		expect(window.location.pathname).toBe("/settings");
		expect(container.querySelector<HTMLInputElement>('[data-setting-input="workspaceDir"]')?.value)
			.toBe("/tmp/r55-unsaved-workspace");

		// Saving clears dirty state and removes guards
		const saveBtn = container.querySelector<HTMLButtonElement>("[data-settings-save]");
		expect(saveBtn?.disabled).toBe(false);
		act(() => { saveBtn!.click(); });
		await waitFor(() => container.querySelector('[data-settings-saved]'));

		const cleanUnload = new Event("beforeunload", { cancelable: true });
		window.dispatchEvent(cleanUnload);
		expect(cleanUnload.defaultPrevented).toBe(false);

		// Leaving after save does not prompt
		confirmSpy.mockClear();
		act(() => { container.querySelector<HTMLButtonElement>("[data-rail-kanban]")!.click(); });
		await waitFor(() => (window.location.pathname === "/board" ? true : null));
		expect(confirmSpy).not.toHaveBeenCalled();
		expect(window.location.pathname).toBe("/board");
	});

	it("allows leaving /settings when user confirms discarding unsaved changes", async () => {
		setViewportWidth(1440);
		window.history.replaceState({}, "", "/settings");
		syncStore.setAuthState({ authenticated: true, checked: true });
		syncStore.hydrate(makeBootstrap());

		globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			if (url.includes("/api/settings")) return jsonRes({ ok: true, settings: { workspaceDir: "/tmp/ws",
				rootRuntime: "api", projectRuntime: "api", reasoningEffort: "medium", compactAtTokens: 300000 } });
			if (url.includes("/api/monitor/spend")) return jsonRes({ window: "24h", totalUsd: 0, pools: [],
				breakdown: [], destinations: [] });
			if (url.includes("/api/onboarding/status")) return jsonRes({ configured: true, onboardingCompleted: true,
				workspaceDir: "/tmp/ws" });
			if (url.includes("/api/onboarding/local-tools")) return jsonRes({ ok: true, codingClis: [],
				mcpServers: [], modelRuntimes: [], gitRepos: [], browserProfiles: [] });
			if (url.includes("/api/nodes")) return jsonRes({ ok: true, nodes: [] });
			if (url.includes("/api/issues/owner-rail")) return jsonRes({ items: [] });
			return jsonRes({ code: "NOT_FOUND", error: `Not found: ${url}` }, 404);
		}) as unknown as typeof fetch;

		const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(true);

		act(() => { root.render(<App />); });
		const wsInput = await waitFor(() => container.querySelector<HTMLInputElement>('[data-setting-input="workspaceDir"]'));
		await waitFor(() => (!wsInput.disabled ? wsInput : null));

		act(() => { setNativeInputValue(wsInput, "/tmp/discard-me"); });
		await waitFor(() => container.querySelector('[data-settings-dirty="true"]'));

		act(() => { container.querySelector<HTMLButtonElement>("[data-rail-kanban]")!.click(); });
		await waitFor(() => container.querySelector("[data-settings-leave-dialog]"));
		expect(confirmSpy).not.toHaveBeenCalled();
		act(() => { container.querySelector<HTMLButtonElement>("[data-settings-leave-confirm]")!.click(); });
		await waitFor(() => (window.location.pathname === "/board" ? true : null));
		expect(confirmSpy).not.toHaveBeenCalled();
		expect(window.location.pathname).toBe("/board");
	});

	it("deduplicates 390px mobile inbox header vs bottom nav, places Settings in bottom nav, and names 资源监控 consistently",
		async () => {
		setViewportWidth(390);
		window.history.replaceState({}, "", "/");
		syncStore.setAuthState({ authenticated: true, checked: true });
		syncStore.hydrate(makeBootstrap());

		globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			if (url.includes("/api/session")) return jsonRes({ authRequired: false, authenticated: true });
			if (url.includes("/api/settings")) return jsonRes({ ok: true, settings: {} });
			if (url.includes("/api/monitor/spend")) return jsonRes({ window: "24h", totalUsd: 0, pools: [],
				breakdown: [], destinations: [] });
			if (url.includes("/api/onboarding/status")) return jsonRes({ configured: true, onboardingCompleted: true,
				workspaceDir: "/tmp/ws" });
			if (url.includes("/api/onboarding/local-tools")) return jsonRes({ ok: true, codingClis: [],
				mcpServers: [], modelRuntimes: [], gitRepos: [], browserProfiles: [] });
			if (url.includes("/api/nodes")) return jsonRes({ ok: true, nodes: [] });
			if (url.includes("/api/issues/owner-rail")) return jsonRes({ items: [] });
			return jsonRes({ code: "NOT_FOUND", error: `Not found: ${url}` }, 404);
		}) as unknown as typeof fetch;

		act(() => { root.render(<App />); });
		const topbar = await waitFor(() => container.querySelector("[data-topbar]"));

		// 390px Inbox shares unified TopBar with Search (no duplicate InboxRail header or desktop-only icon clutter)
		expect(container.querySelector("[data-inbox-header]")).toBeNull();
		expect(topbar.querySelector("[data-cmd-k]")).not.toBeNull();
		expect(topbar.querySelector("[data-rail-kanban], [data-rail-artifacts], [data-rail-settings]")).toBeNull();

		// Bottom MobileNavBar has 待处理 / 主对话 / 看板 / 交付物 / 设置 (no abbreviated 资源)
		const navTabs = [...container.querySelectorAll<HTMLButtonElement>("[data-mobile-nav-tab]")].map((el) => ({
			id: el.getAttribute("data-mobile-nav-tab"),
			label: el.textContent?.trim(),
		}));
		expect(navTabs).toEqual([
			{ id: "overview", label: "待处理" },
			{ id: "chat", label: "主对话" },
			{ id: "board", label: "看板" },
			{ id: "artifacts", label: "交付物" },
			{ id: "settings", label: "设置" },
		]);

		// Navigate to Board on 390px: TopBar omits retired desktop-only Settings/Resources clutter and exposes theme toggle
		act(() => { container.querySelector<HTMLButtonElement>('[data-mobile-nav-tab="board"]')?.click(); });
		await waitFor(() => window.location.pathname === "/board" ? container.querySelector("[data-topbar]") : null);
		expect(window.location.pathname).toBe("/board");
		expect(container.querySelector("[data-topbar] [data-open-resources]")).toBeNull();
		expect(container.querySelector("[data-topbar] [data-open-settings]")).toBeNull();
		expect(container.querySelector("[data-topbar] [data-theme-toggle]")).not.toBeNull();

		// Navigate to Settings via bottom nav: Settings tab is active and header exposes 资源监控
		act(() => { container.querySelector<HTMLButtonElement>('[data-mobile-nav-tab="settings"]')?.click(); });
		const settingsResources = await waitFor(() => container.querySelector("[data-settings-page] [data-open-resources]"));
		expect(window.location.pathname).toBe("/settings");
		expect(container.querySelector('[data-mobile-nav-tab="settings"]')?.getAttribute("aria-current")).toBe("page");
		expect(settingsResources.textContent).toContain("资源监控");
	});

	it(
		"refreshes main chat model badge immediately when another tab saves a new default model via " +
			"BroadcastChannel or storage event",
		async () => {
		setViewportWidth(1440);
		window.history.replaceState({}, "", "/");
		syncStore.setAuthState({ authenticated: true, checked: true });
		syncStore.hydrate(makeBootstrap());

		const origBC = globalThis.BroadcastChannel;
		const channels = new Map<string, Set<MockBC>>();
		class MockBC {
			readonly name: string;
			private listeners = new Set<(ev: MessageEvent) => void>();
			constructor(name: string) {
				this.name = name;
				let set = channels.get(name);
				if (!set) { set = new Set(); channels.set(name, set); }
				set.add(this);
			}
			addEventListener(type: string, fn: (ev: MessageEvent) => void) { if (type === "message") this.listeners.add(fn); }
			removeEventListener(type: string, fn: (ev: MessageEvent) => void) { if (type ===
				"message") this.listeners.delete(fn); }
			postMessage(data: unknown) {
				for (const peer of channels.get(this.name) ?? []) {
					if (peer === this) continue;
					for (const fn of peer.listeners) fn({ data } as MessageEvent);
				}
			}
			close() { channels.get(this.name)?.delete(this); this.listeners.clear(); }
		}
		(globalThis as unknown as { BroadcastChannel: unknown }).BroadcastChannel = MockBC;

		let activeModel = "gpt-4o";
		let settingsGetCount = 0;
		globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			if (url.includes("/api/session")) return jsonRes({ authRequired: false, authenticated: true });
			if (url.includes("/api/settings")) {
				settingsGetCount += 1;
				return jsonRes({ ok: true, settings: { rootRuntime: "api", projectRuntime: "api", "model.root": activeModel } });
			}
			if (url.includes("/api/monitor/spend")) return jsonRes({ window: "24h", totalUsd: 0, pools: [],
				breakdown: [], destinations: [] });
			if (url.includes("/api/onboarding/status")) return jsonRes({ configured: true, onboardingCompleted: true,
				workspaceDir: "/tmp/ws" });
			if (url.includes("/api/onboarding/local-tools")) return jsonRes({ ok: true, codingClis: [],
				mcpServers: [], modelRuntimes: [], gitRepos: [], browserProfiles: [] });
			if (url.includes("/api/nodes")) return jsonRes({ ok: true, nodes: [] });
			if (url.includes("/api/issues/owner-rail")) return jsonRes({ items: [] });
			return jsonRes({ code: "NOT_FOUND", error: `Not found: ${url}` }, 404);
		}) as unknown as typeof fetch;

		try {
			act(() => { root.render(<App />); });
			await waitFor(() => (container.textContent?.includes("gpt-4o") ? true : null));
			const initialGets = settingsGetCount;

			// 1. Tab B switches model to gpt-4.1 and broadcasts via BroadcastChannel + storage with same token (deduped
			// to 1 GET)
			activeModel = "gpt-4.1";
			const token1 = "t1:abc";
			act(() => {
				const sender = new MockBC("leaf:settings-updated");
				sender.postMessage({ type: "settings-updated", token: token1 });
				sender.close();
				window.dispatchEvent(new StorageEvent("storage", { key: "leaf.settings.updated", newValue: token1 }));
			});
			await waitFor(() => (container.textContent?.includes("gpt-4.1") ? true : null));
			expect(settingsGetCount).toBe(initialGets + 1);

			// 2. Tab B switches model back to gpt-4o via storage event fallback alone
			activeModel = "gpt-4o";
			act(() => {
				window.dispatchEvent(new StorageEvent("storage", { key: "leaf.settings.updated", newValue: "t2:def" }));
			});
			await waitFor(() => (container.textContent?.includes("gpt-4o") ? true : null));
			expect(settingsGetCount).toBe(initialGets + 2);
		} finally {
			(globalThis as unknown as { BroadcastChannel: unknown }).BroadcastChannel = origBC;
		}
	});
});
