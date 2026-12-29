// @vitest-environment jsdom
import { App } from "@/app/App.tsx";
import type { BootstrapResponse } from "@/core/protocol/types.ts";
import { coldCache } from "@/data/cold-cache.ts";
import { syncEngine } from "@/data/sync-engine.ts";
import { syncStore } from "@/data/sync-store.ts";
import { ResourcesPane } from "@/features/monitor/ResourcesPane.tsx";
import { SettingsPage } from "@/features/settings/SettingsPage.tsx";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { jsonRes, makeBootstrap as makeBootstrapBase } from "../helpers/fixtures.ts";
import { flushLazy, flushUntil } from "../helpers/dom.ts";

function setInput(el: HTMLInputElement, value: string): void {
	const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
	setter?.call(el, value);
	el.dispatchEvent(new Event("input", { bubbles: true }));
	el.dispatchEvent(new Event("change", { bubbles: true }));
}

function makeBootstrap(): BootstrapResponse {
	const now = 1_765_000_000_000;
	return makeBootstrapBase({
		epoch: "ep-i3558",
		seq: 1,
		serverTime: now,
		actors: [{ id: "root", name: "Leaf Agent", kind: "root", status: "idle", updatedAt: now }],
	});
}

describe("Console live desktop wiring, Managed Services & 30s Cold-Start Onboarding", () => {
	let container: HTMLDivElement;
	let root: Root;

	beforeEach(() => {
		(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
		localStorage.clear();
		window.history.replaceState(null, "", "/");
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

	afterEach(() => {
		act(() => {
			root.unmount();
		});
		container.remove();
		vi.restoreAllMocks();
	});

	it.each(["CLI", "Ollama", "OpenAI"])(
		"opens cold-start onboarding, verifies %s with a Windows path and jumps to /chat", async (provider) => {
		vi.spyOn(syncEngine, "start").mockImplementation(() => {});
		vi.spyOn(syncEngine, "stop").mockImplementation(() => {});
		vi.spyOn(syncEngine, "onAuthChange").mockImplementation(() => {});
		const savedPayloads: Record<string, unknown>[] = [];
		let nodesCalls = 0;
		const discoveryCalls: string[] = [];
		let release!: () => void;
		const pending = new Promise<void>((resolve) => { release = resolve; });

		vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
			const method = init?.method ?? "GET";
			if (url.endsWith("/api/onboarding/discovery")) {
				discoveryCalls.push(method);
				return jsonRes(method === "GET" ? { receiver: provider, model: "test", sources: [{ id: "workspace",
					dir: "/demo" }] } : { empty: false });
			}
			if (url.endsWith("/api/settings") && method === "GET") {
				return jsonRes({ ok: true, models: [], settings: {} });
			}
			if (url.endsWith("/api/settings") && method === "PUT") {
				const parsed = JSON.parse(String(init?.body)) as { settings: Record<string, unknown> };
				savedPayloads.push(parsed.settings);
				return jsonRes({ ok: true, models: [], settings: parsed.settings });
			}
			if (url.endsWith("/api/nodes")) {
				nodesCalls += 1;
				return jsonRes({
					ok: true,
					nodes: [
						{
							nodeId: "node-win-local",
							deviceLabel: "Windows 本机",
							os: "win32",
							connected: true,
							// Initial cold-start probe has 0 configured runtimes; explicit scan discovers OAR runtimes
							runtimes: nodesCalls === 1 ? [] : ["claude", "codex", "agy", "opencode", "ollama:qwen3:8b"],
							capabilities: [],
						},
					],
				});
			}
			if (url.endsWith("/api/onboarding/cli-models")) {
				const parsed = JSON.parse(String(init?.body)) as { cliId: string; refresh?: boolean };
				if (parsed.refresh) await pending;
				return jsonRes({ ok: true, cliId: parsed.cliId, authState: "authenticated" });
			}
			if (url.endsWith("/api/onboarding/verify-provider")) {
				await pending;
				return jsonRes({ ok: true, models: [provider === "OpenAI" ? "gpt-4.1-mini" : "qwen3:8b"] });
			}
			if (url.endsWith("/healthz")) return jsonRes({ ok: true });
			return jsonRes({ ok: true, messages: [], hasMore: false });
		});

		coldCache.clear();
		syncStore.reset();
		syncStore.hydrate(makeBootstrap());
		syncStore.setAuthState({ checked: true, authenticated: true });
		(window as unknown as { __LEAF_DESKTOP_BRIDGE__?: unknown }).__LEAF_DESKTOP_BRIDGE__ = {};
		try {
		act(() => {
			root.render(<App />);
		});

		// Auto-detects 0 configured runtimes and opens the streamlined single-screen onboarding wizard
		await flushLazy(() => container.querySelector("[data-onboarding-wizard]") !== null);
		expect(container.querySelector("[data-onboarding-wizard]")).not.toBeNull();

		const advanced = container.querySelector<HTMLButtonElement>("[data-onboarding-advanced]")!;
		if (advanced.getAttribute("aria-expanded") === "false") act(() => advanced.click());
		// Enter Windows path C:\Users\Owner\workspace
		const wsInput = container.querySelector<HTMLInputElement>("[data-workspace-input]")!;
		act(() => {
			setInput(wsInput, "C:\\Users\\Owner\\workspace");
		});
		expect(container.querySelector("[data-workspace-normalized]")).not.toBeNull();

		// Auto-scan discovers local tools on the same screen
		await flushUntil(() => (container.textContent ?? "").includes("Antigravity"));
		expect(container.textContent).toContain("Claude Code");
		expect(container.textContent).toContain("OpenCode");
		expect(container.textContent).toContain("Ollama");

		if (provider === "OpenAI") {
			act(() => container.querySelector<HTMLButtonElement>('[data-mode-tab="custom_api"]')!.click());
			act(() => setInput(container.querySelector<HTMLInputElement>("[data-apikey-input]")!, "sk-test-1234567890"));
		} else if (provider === "Ollama") {
			act(() => container.querySelector<HTMLButtonElement>('[data-primary-engine-btn="rt-ollama"]')!.click());
		}

		// Single-action verify & jump straight into /chat
		expect(container.querySelector("[data-onboarding-verify]")?.textContent).toContain("验证并进入主对话");
		act(() => {
			container.querySelector<HTMLButtonElement>("[data-onboarding-verify]")!.click();
		});
		expect(wsInput.disabled).toBe(true);
		const rect = HTMLElement.prototype.getBoundingClientRect;
		vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function(this: HTMLElement) {
			return this.matches("[data-unified-composer], [data-inbox-tab], [data-rail-search], [data-mobile-nav-tab], [data-inbox-expand], [data-cmd-k]") ? new DOMRect(10, 30, 100, 40) : rect.call(this);
		});
		release();
		await flushUntil(() => window.location.pathname === "/chat");
		if (provider !== "CLI") {
			const model = provider === "OpenAI" ? "gpt-4.1-mini" : "qwen3:8b";
			expect(savedPayloads[0]).toMatchObject({ "model.root": model, defaultModel: model });
		}

		expect(window.location.pathname).toBe("/chat");
		await flushLazy(() => !!document.querySelector("[data-local-onboarding-tour]:not([hidden])"));
		for (const step of [1, 2, 3]) {
			const tour = document.querySelector<HTMLElement>("[data-local-onboarding-tour]:not([hidden])")!;
			expect(tour?.dataset.step).toBe(String(step));
			expect(container.querySelector("[data-chat-pane] [data-open-discovery]")).toBeNull();
			act(() => tour.querySelector<HTMLButtonElement>("button:last-child")!.click());
		}
		await flushUntil(() => !!container.querySelector("[data-chat-pane] [data-open-discovery]"));
		expect(container.querySelector("dialog[open]")).toBeNull();
		expect(discoveryCalls).toEqual([]);
		act(() => {
			container.querySelector<HTMLButtonElement>("[data-chat-pane] [data-open-discovery]")!.click();
		});
		await flushUntil(() => !!container.querySelector("dialog[open] input[type=checkbox]"));
		expect(container.querySelector("dialog[open]")?.textContent).toContain("盘点本机现有项目");
		expect(discoveryCalls).toEqual(["GET"]);
		const approve = provider === "CLI";
		const button = [...container.querySelectorAll("dialog button")].find(b => b.textContent ===
		(approve ? "开始盘点" : "不扫描，直接对话"));
		await act(async () => (button as HTMLButtonElement).click());
		await flushUntil(() => container.querySelector("dialog[open]") === null);
		expect(container.querySelector("dialog[open]")).toBeNull();
		expect(discoveryCalls).toEqual(["GET", "POST"]);
		expect(container.querySelector("[data-chat-pane] [data-open-discovery]")).toBeNull();
		expect(savedPayloads[0]).toMatchObject({
			workspaceDir: "C:\\Users\\Owner\\workspace",
			onboardingCompleted: true,
		});
		} finally {
			delete (window as unknown as { __LEAF_DESKTOP_BRIDGE__?: unknown }).__LEAF_DESKTOP_BRIDGE__;
		}
	});

	it("gates onboarding trigger in SettingsPage strictly on Desktop Host Bridge onOpenSetup (P1-3)", async () => {
		const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
			const url = String(input);
			if (url.endsWith("/api/settings")) {
				return jsonRes({ ok: true, models: ["agy/gemini-4-neon"], settings: { "model.root": "agy/gemini-4-neon" } });
			}
			return jsonRes({ window: "24h", totalUsd: 0, updatedAt: Date.now(), pools: [], breakdown: [], destinations: [] });
		}) as unknown as typeof fetch;

		// Web mode (no onOpenSetup): button and modal MUST NOT render
		act(() => {
			root.render(<SettingsPage fetchImpl={fetchImpl} />);
		});
		await flushUntil(() => container.querySelector("[data-settings-page]") !== null);
		expect(container.querySelector("[data-open-onboarding]")).toBeNull();
		expect(container.querySelector("[data-desktop-onboarding-modal]")).toBeNull();

		// Desktop Host Bridge mode (onOpenSetup provided): button renders and invokes callback
		const onOpenSetup = vi.fn();
		act(() => {
			root.render(<SettingsPage fetchImpl={fetchImpl} onOpenSetup={onOpenSetup} />);
		});
		await flushUntil(() => container.querySelector("[data-open-onboarding]") !== null);
		act(() => {
			container.querySelector<HTMLButtonElement>("[data-open-onboarding]")!.click();
		});
		expect(onOpenSetup).toHaveBeenCalledTimes(1);
		expect(container.querySelector("[data-desktop-onboarding-modal]")).toBeNull();
	});

	it("renders active background workers in ResourcesPane with one-click stop and omits ghost managedServices block",
		async () => {
		const stoppedIds: string[] = [];
		const m = (value: number | null, unit: string) => ({ value, unit, source: "probe", window: "instant",
			limit: null, status: value === null ? "unavailable" : "ok" });
		const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			if (url.endsWith("/api/resources")) {
				return jsonRes({
					sampledAt: 1_765_000_000_000,
					verdict: { level: "ok", label: "正常", culprit: null },
					blocks: {
						host: {
							hostname: "leaf-mac",
							cpuCores: 8,
							cpuLoad1m: m(1.2, "load"),
							cpuPct: m(15, "%"),
							ramUsedGb: m(8, "GB"),
							ramPct: m(50, "%"),
							diskUsedGb: m(100, "GB"),
							diskPct: m(40, "%"),
							diskDailyNetGrowthGb: m(0.1, "GB/day"),
							diskEstDaysRemaining: m(300, "days"),
							stateDbMb: m(12, "MB"),
						},
						services: { totalRssMb: m(200, "MB"), totalCpuPct: m(5, "%"), totalPids: m(3, "pids"), items: [] },
						ci: { mainSha: m(null, "sha"), mainCommitAgeMin: m(5, "min"), openWorktrees: m(1, "worktrees"),
							mergesPerHour: m(1, "merges/hr"), queueDepth: m(0, "items") },
						eventLoop: { gatewayP95Ms: m(5, "ms"), gatewayMaxMs: m(12, "ms"), gatewayStallCount: m(0,
							"stalls"), kernelP95Ms: m(4, "ms"), kernelMaxMs: m(9, "ms"), kernelStallCount: m(0, "stalls") },
						projects: {
							activeWorkers: m(2, "workers"),
							runningWorkers: m(2, "workers"),
							items: [
								{
									id: "w-turn-41",
									name: "文档生成轮次",
									kind: "worker",
									status: "running",
									runningDurationSec: m(900, "s"),
									tokensPerMin: m(null, "tok/min"),
									rssMb: m(88, "MB"),
									cpuPct: m(0.5, "%"),
								},
								{
									id: "w-turn-42",
									name: "临时代码修复轮次",
									kind: "worker",
									status: "running",
									runningDurationSec: m(25, "s"),
									tokensPerMin: m(260, "tok/min"),
									rssMb: m(64, "MB"),
									cpuPct: m(4.2, "%"),
								},
							],
						},
					},
				});
			}
			if (url.includes("/api/agents/w-turn-41/stop") && init?.method === "POST") {
				stoppedIds.push("w-turn-41");
				return jsonRes({ ok: true, agent: "w-turn-41" });
			}
			return jsonRes({ code: "NOT_FOUND", error: `Unexpected fetch: ${url}` }, 404);
		}) as unknown as typeof fetch;

		act(() => {
			root.render(<ResourcesPane fetchImpl={fetchImpl} />);
		});
		await flushUntil(() => container.querySelector('[data-resource-worker="w-turn-41"]') !== null);

		expect(container.querySelector('[data-resources-block="managedServices"]')).toBeNull();
		const workersCard = container.querySelector('[data-resources-block="projects"]')!;
		expect(workersCard.textContent).toContain("文档生成轮次");
		expect(workersCard.textContent).toContain("临时代码修复轮次");

		// One-click stop on running worker
		act(() => {
			container.querySelector<HTMLButtonElement>('[data-stop-worker="w-turn-41"]')!.click();
		});
		await flushUntil(() => container.querySelector('[data-stop-worker="w-turn-41"]') === null);
		expect(stoppedIds).toEqual(["w-turn-41"]);
		expect(workersCard.textContent).toContain("临时代码修复轮次");

		// ResourcesPane stays focused on monitoring; desktop host capabilities live solely in SettingsPage
		expect(container.querySelector("[data-toggle-desktop-host]")).toBeNull();
		expect(container.querySelector("[data-desktop-host-drawer]")).toBeNull();

		act(() => {
			root.render(<SettingsPage fetchImpl={fetchImpl} spendCache={coldCache} />);
		});
		await flushUntil(() => container.querySelector("[data-settings-toggle-capabilities]") !== null);
		act(() => {
			container.querySelector<HTMLButtonElement>("[data-settings-toggle-capabilities]")!.click();
		});
		await flushUntil(() => container.querySelector("[data-settings-capabilities-drawer] .ldk-wizard") !== null);
		expect(container.querySelector("[data-per-task-privilege]")).toBeNull();
		expect(container.textContent).not.toMatch(/本机工具与权限|每任务最小权限策略|新任务默认扩展权限|主用浏览器|接管桌面/);
	});

	it(
		"native desktop ignores stale auto-dismissal from old buggy build, falls back to Gateway " +
			"bridge on sidecar error, and honors explicit user dismissal",
		async () => {
		vi.spyOn(syncEngine, "start").mockImplementation(() => {});
		vi.spyOn(syncEngine, "stop").mockImplementation(() => {});
		vi.spyOn(syncEngine, "onAuthChange").mockImplementation(() => {});
		vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
			if (url.endsWith("/api/settings")) {
				// Live Gateway with static catalog models + fallback file.rootModel, still 100% unconfigured
				return jsonRes({
					ok: true,
					models: ["gpt-5.4"],
					credentials: [],
					file: { rootModel: "gpt-5.4" },
					settings: {},
				});
			}
			if (url.endsWith("/api/nodes")) return jsonRes({ ok: true, nodes: [] });
			return jsonRes({ ok: true, messages: [], hasMore: false });
		});

		// Simulate stale auto-dismissal left behind by old buggy .dmg + broken native sidecar IPC
		localStorage.setItem("leaf.onboarding.dismissed", "1");
		coldCache.clear();
		syncStore.reset();
		syncStore.hydrate(makeBootstrap());
		syncStore.setAuthState({ checked: true, authenticated: true });
		(window as unknown as { __TAURI__?: unknown }).__TAURI__ = {
			core: {
				invoke: vi.fn(async () => {
					throw new Error("sidecar unavailable");
				}),
			},
		};
		try {
			act(() => {
				root.render(<App />);
			});
			await flushLazy(() => container.querySelector("[data-onboarding-wizard]") !== null);
			expect(container.querySelector("[data-onboarding-wizard]")).not.toBeNull();
			expect(localStorage.getItem("leaf.onboarding.dismissed")).toBeNull();
			const modalBody = container.querySelector<HTMLElement>("[data-desktop-onboarding-modal]")?.parentElement;
			expect(modalBody?.className).toContain("grid-rows-[minmax(0,1fr)]");
			expect(modalBody?.className).not.toContain("overflow-hidden!");
			const scroll = modalBody?.querySelector(".ldk-onboard-scroll");
			expect(scroll?.querySelector("[data-workspace-input]")).toBeInstanceOf(HTMLInputElement);
			expect(scroll?.nextElementSibling?.querySelector("[data-onboarding-verify]")).toBeInstanceOf(HTMLButtonElement);

			// Explicit user dismiss sets leaf.onboarding.dismissed.user = "1"
			const dismissBtn = container.querySelector<HTMLButtonElement>(
				'[data-desktop-onboarding-modal] button[aria-label="稍后再配置"]');
			expect(dismissBtn).not.toBeNull();
			act(() => {
				dismissBtn!.click();
			});
			expect(localStorage.getItem("leaf.onboarding.dismissed.user")).toBe("1");
		} finally {
			delete (window as unknown as { __TAURI__?: unknown }).__TAURI__;
		}
	});
});
