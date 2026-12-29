// @vitest-environment jsdom
import { App } from "@/app/App.tsx";
import type { WireActor } from "@/core/protocol/types.ts";
import { resetActiveRuntimeCacheForTest } from "@/data/active-runtime.ts";
import { ColdCache } from "@/data/cold-cache.ts";
import { syncEngine } from "@/data/sync-engine.ts";
import { syncStore } from "@/data/sync-store.ts";
import { ResourcesPane } from "@/features/monitor/ResourcesPane.tsx";
import { SettingsPage } from "@/features/settings/SettingsPage.tsx";
import { InboxRail } from "@/features/workbench/InboxRail.tsx";
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushMicrotasks, flushUntil } from "../helpers/dom.ts";
import { jsonRes, makeBootstrap, makeIssue, makeStore } from "../helpers/fixtures.ts";
import { makeOwnerRail } from "../helpers/owner-rail.ts";
import { createDomHarness, type DomHarness } from "../helpers/render.ts";

const m = <T extends number | string>(value: T | null, unit = "") => ({
	value, unit, source: "probe", window: "instant", limit: null,
});

function setViewportWidth(width: number) {
	Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: width });
	Object.defineProperty(document.documentElement, "clientWidth", { configurable: true, writable: true, value: width });
	window.dispatchEvent(new Event("resize"));
}

function makeResourcesPayload(items: Array<{ id: string; name: string; status: string }>) {
	return {
		sampledAt: 1_765_000_000_000,
		verdict: { level: "ok" as const, label: "正常" as const, culprit: null },
		blocks: {
			host: {
				hostname: "dev-host-01", cpuCores: 8,
				cpuLoad1m: m(0.4, "load"), cpuPct: m(12.5, "%"),
				ramUsedGb: { ...m(4.2, "GB"), limit: 16 }, ramPct: m(26.3, "%"),
				diskUsedGb: m(50, "GB"), diskPct: m(25, "%"),
				diskDailyNetGrowthGb: m(0.1, "GB/day"), diskEstDaysRemaining: m(90, "days"),
				stateDbMb: m(8, "MB"),
			},
			services: { totalRssMb: m(200, "MB"), totalCpuPct: m(5, "%"), totalPids: m(3, "pids"), items: [] },
			ci: { mainSha: m("abc1234", "sha"), mainCommitAgeMin: m(3, "min"), openWorktrees: m(1,
				"worktrees"), mergesPerHour: m(1, "merges/hr"), queueDepth: m(0, "items") },
			eventLoop: { gatewayP95Ms: m(4, "ms"), gatewayMaxMs: m(8, "ms"), gatewayStallCount: m(0,
				"stalls"), kernelP95Ms: m(3, "ms"), kernelMaxMs: m(6, "ms"), kernelStallCount: m(0, "stalls") },
			projects: {
				activeWorkers: m(items.length, "workers"),
				runningWorkers: m(items.filter((i) => i.status === "running").length, "workers"),
				items: items.map((item) => ({
					...item,
					kind: "worker",
					runningDurationSec: m(42, "s"),
					tokensPerMin: m(null),
					rssMb: m(null),
					cpuPct: m(null),
				})),
			},
		},
	};
}

describe("Settings back & TOC expand, ResourcesPane origin/counts/links, InboxRail tab header count", () => {
	let dom: DomHarness;
	const origInnerWidth = window.innerWidth;
	const origFetch = globalThis.fetch;

	beforeEach(() => {
		dom = createDomHarness();
		localStorage.clear();
		window.history.replaceState({}, "", "/");
		setViewportWidth(1440);
	});

	afterEach(() => {
		dom.unmount();
		setViewportWidth(origInnerWidth);
		globalThis.fetch = origFetch;
		localStorage.clear();
		syncStore.reset();
		resetActiveRuntimeCacheForTest();
		window.history.replaceState({}, "", "/");
		vi.restoreAllMocks();
	});

	it("renders a working back button on desktop SettingsPage and returns to the previous issue", async () => {
		vi.spyOn(syncEngine, "start").mockImplementation(() => {});
		vi.spyOn(syncEngine, "stop").mockImplementation(() => {});
		vi.spyOn(syncEngine, "onAuthChange").mockImplementation(() => {});
		const issue = makeIssue({ id: "I5075", title: "测试工单返回设置" });
		syncStore.setAuthState({ authenticated: true, checked: true });
		syncStore.hydrate(makeBootstrap({ onboardingDone: true, openIssues: [issue] }));
		globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
			const url = String(input);
			if (url.includes("/api/issues/I5075")) return jsonRes({ issue, comments: [], openRequests: [], artifacts: [] });
			if (url.includes("/api/issues/owner-rail")) return jsonRes(makeOwnerRail({}));
			if (url.includes("/api/settings")) return jsonRes({ ok: true, settings: { rootRuntime: "api",
				projectRuntime: "api" }, models: [] });
			if (url.includes("/api/monitor/spend")) return jsonRes({ window: "24h", totalUsd: 0, pools: [],
				breakdown: [], destinations: [] });
			return jsonRes({ ok: true });
		}) as unknown as typeof fetch;

		window.history.replaceState({}, "", "/issue/I5075");
		dom.render(<App />);
		await flushUntil(() => dom.container.querySelector("[data-rail-settings]") !== null);

		act(() => { dom.container.querySelector<HTMLButtonElement>("[data-rail-settings]")!.click(); });
		await flushUntil(() => dom.container.querySelector("[data-settings-page]") !== null);
		expect(window.location.pathname).toBe("/settings");

		const backBtn = dom.container.querySelector<HTMLButtonElement>("[data-settings-back]");
		expect(backBtn).not.toBeNull();

		act(() => { backBtn!.click(); });
		await flushUntil(() => window.location.pathname === "/issue/I5075");
		expect(window.location.pathname).toBe("/issue/I5075");
	});

	it("expands the collapsed #settings-sec-memory <details> and loads notes when clicking the Settings TOC capsule",
		async () => {
		const noteCalls: string[] = [];
		const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
			const url = String(input);
			if (url.includes("/api/notes")) {
				noteCalls.push(url);
				return jsonRes({ notes: [{ id: "note1", text: "记住默认中文回复" }] });
			}
			if (url.endsWith("/api/settings")) return jsonRes({ ok: true, settings: { rootRuntime: "api",
				projectRuntime: "api" }, models: [] });
			if (url.endsWith("/api/onboarding/status")) return jsonRes({ ok: true, workspaceDir: "/tmp/ws" });
			if (url.includes("/api/monitor/spend")) return jsonRes({ window: "24h", totalUsd: 0, pools: [],
				breakdown: [], destinations: [] });
			return jsonRes({ ok: true });
		}) as unknown as typeof fetch;

		dom.render(<SettingsPage showDesktopCapabilities={false} fetchImpl={fetchImpl} spendCache={new ColdCache()} />);
		await flushUntil(() => dom.container.querySelector("[data-settings-toc]") !== null);

		const memorySection = document.getElementById("settings-sec-memory") as HTMLElement;
		const memoryDetails = document.getElementById("settings-sec-memory-card") as HTMLDetailsElement;
		expect(memorySection).not.toBeNull();
		expect(memoryDetails).not.toBeNull();
		expect(memoryDetails.open).toBe(false);
		const scrollSpy = vi.fn();
		memorySection.scrollIntoView = scrollSpy;

		const memoryTocLink = dom.container.querySelector<HTMLAnchorElement>(
			'[data-settings-toc-item="settings-sec-memory"]')!;
		expect(memoryTocLink.textContent?.trim()).toBe("记忆与并发");

		act(() => { memoryTocLink.click(); });
		expect(memoryDetails.open).toBe(true);
		expect(scrollSpy).toHaveBeenCalledWith({ behavior: "smooth", block: "start" });
		await flushUntil(() => dom.container.textContent?.includes("记住默认中文回复") ?? false);
		expect(noteCalls.length).toBeGreaterThanOrEqual(1);
	});

	it("reflects real navigation origin in ResourcesPane back button instead of hardcoding 返回设置", async () => {
		vi.spyOn(syncEngine, "start").mockImplementation(() => {});
		vi.spyOn(syncEngine, "stop").mockImplementation(() => {});
		vi.spyOn(syncEngine, "onAuthChange").mockImplementation(() => {});
		syncStore.setAuthState({ authenticated: true, checked: true });
		syncStore.hydrate(makeBootstrap({ onboardingDone: true }));
		globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
			const url = String(input);
			if (url.includes("/api/resources")) return jsonRes(makeResourcesPayload([]));
			if (url.includes("/api/issues/owner-rail")) return jsonRes(makeOwnerRail({}));
			if (url.includes("/api/settings")) return jsonRes({ ok: true, settings: {}, models: [] });
			if (url.includes("/api/monitor/spend")) return jsonRes({ window: "24h", totalUsd: 0, pools: [],
				breakdown: [], destinations: [] });
			return jsonRes({ ok: true });
		}) as unknown as typeof fetch;

		// 1. Direct visit to /resources (no origin) should NOT say "返回设置" and should return to "/"
		window.history.replaceState({}, "", "/resources");
		dom.render(<App />);
		await flushUntil(() => dom.container.querySelector("[data-resources-pane]") !== null);
		const directBack = dom.container.querySelector<HTMLButtonElement>("[data-resources-pane] header button")!;
		expect(directBack.textContent?.trim()).toBe("返回");
		expect(directBack.textContent).not.toContain("设置");
		act(() => { directBack.click(); });
		await flushUntil(() => window.location.pathname === "/");
		expect(window.location.pathname).toBe("/");

		// 2. Open /resources from /board via CommandPalette -> button says "返回看板" and returns to /board
		act(() => { dom.container.querySelector<HTMLButtonElement>("[data-rail-kanban]")!.click(); });
		await flushUntil(() => window.location.pathname === "/board");
		act(() => { dom.container.querySelector<HTMLButtonElement>("[data-rail-search]")!.click(); });
		await flushUntil(() => document.querySelector('[data-command-item="route:resources"]') !== null);
		act(() => { document.querySelector<HTMLElement>('[data-command-item="route:resources"]')!.click(); });
		await flushUntil(() => dom.container.querySelector("[data-resources-pane]") !== null);

		const boardBack = dom.container.querySelector<HTMLButtonElement>("[data-resources-pane] header button")!;
		expect(boardBack.textContent?.trim()).toBe("返回看板");
		act(() => { boardBack.click(); });
		await flushUntil(() => window.location.pathname === "/board");
		expect(window.location.pathname).toBe("/board");

		// 3. Open /resources from /settings -> button says "返回设置" and returns to /settings
		act(() => { dom.container.querySelector<HTMLButtonElement>("[data-rail-settings]")!.click(); });
		await flushUntil(() => dom.container.querySelector("[data-settings-page] [data-open-resources]") !== null);
		act(() => { dom.container.querySelector<HTMLButtonElement>("[data-settings-page] [data-open-resources]")!.click(); });
		await flushUntil(() => dom.container.querySelector("[data-resources-pane]") !== null);
		const settingsBack = dom.container.querySelector<HTMLButtonElement>("[data-resources-pane] header button")!;
		expect(settingsBack.textContent?.trim()).toBe("返回设置");
		act(() => { settingsBack.click(); });
		await flushUntil(() => window.location.pathname === "/settings");
		expect(window.location.pathname).toBe("/settings");
	});

	it("aligns ResourcesPane active badge with waiting/running tasks and makes issue IDs and worker titles clickable",
		async () => {
		const waitingActor: WireActor = {
			id: "w-wait-1", name: "巡检助手", kind: "worker", status: "waiting", issueId: "I5043", updatedAt: Date.now(),
		};
		const runningActor: WireActor = {
			id: "w-run-1", name: "构建助手", kind: "worker", status: "running", issueId: "I5075", updatedAt: Date.now(),
		};
		const store = makeStore({
			actors: [waitingActor, runningActor],
			openIssues: [
				makeIssue({ id: "I5043", title: "界面走查" }),
				makeIssue({ id: "I5075", title: "修复资源监控" }),
			],
		});
		const onOpenIssue = vi.fn();
		const onSelectActor = vi.fn();

		// Case A: only waiting worker (0 running) -> badge must NOT contradict with "0 路运行中"
		const fetchWaitingOnly = vi.fn(async () => jsonRes(makeResourcesPayload(
			[{ id: "w-wait-1", name: "巡检助手", status: "waiting" }],
		))) as unknown as typeof fetch;

		dom.render(<ResourcesPane store={store} fetchImpl={fetchWaitingOnly} onOpenIssue={onOpenIssue}
			onSelectActor={onSelectActor} />);
		await flushMicrotasks();

		const projHeader = dom.container.querySelector('[data-resources-block="projects"] header')!;
		expect(projHeader.textContent).not.toContain("0 路运行中");
		expect(projHeader.textContent).toContain("1 路等待中");
		expect(dom.container.querySelector('[data-resources-block="managedServices"]')).toBeNull();

		// The worker title remains the single contextual action. The outer issue ID
		// is intentionally omitted from the compact row.
		expect(dom.container.querySelector('[data-resource-worker-issue]')).toBeNull();

		const titleBtn = dom.container.querySelector<HTMLButtonElement>('button[data-resource-worker-title]');
		expect(titleBtn).not.toBeNull();
		act(() => { titleBtn!.click(); });
		expect(onSelectActor).toHaveBeenCalledWith("w-wait-1");

		// Case B: both running & waiting workers -> badge reflects both
		const fetchMixed = vi.fn(async () => jsonRes(makeResourcesPayload([
			{ id: "w-run-1", name: "构建助手", status: "running" },
			{ id: "w-wait-1", name: "巡检助手", status: "waiting" },
		]))) as unknown as typeof fetch;
		dom.render(<ResourcesPane store={store} fetchImpl={fetchMixed} onOpenIssue={onOpenIssue}
			onSelectActor={onSelectActor} />);
		await flushMicrotasks();
		expect(dom.container.querySelector('[data-resources-block="projects"] header')?.textContent)
			.toContain("1 路运行中 · 1 路等待中");
	});

	it("keeps the InboxRail count in the selected tab and create action outside the tablist", async () => {
		const flaggedOpen = makeIssue({ id: "I101", title: "标记工单 A", flagged: true });
		const done1 = makeIssue({ id: "I201", title: "已完成 A", state: "done", status: "done", flagged: true });
		const done2 = makeIssue({ id: "I202", title: "已完成 B", state: "done", status: "done" });
		const done3 = makeIssue({ id: "I203", title: "已完成 C", state: "done", status: "done" });
		const store = makeStore({ openIssues: [flaggedOpen, done1, done2, done3] });
		const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
			const url = String(input);
			if (url.includes("/api/issues/owner-rail")) return jsonRes(makeOwnerRail({ pending: [] }));
			return jsonRes({ items: [done1, done2, done3] });
		}) as unknown as typeof fetch;

		const onCreate = vi.fn();
		dom.render(<InboxRail selectedIssueId={null} onSelectIssue={() => {}} onCreateIssue={onCreate} store={store} fetchImpl={fetchImpl} />);
		await flushMicrotasks();

		const row = dom.container.querySelector("[data-inbox-filter-row]")!;
		const tabs = row.querySelector('[role="tablist"]')!;
		const create = row.querySelector<HTMLButtonElement>("[data-inbox-create]")!;
		expect(tabs.contains(create)).toBe(false);
		act(() => { create.click(); });
		expect(onCreate).toHaveBeenCalledOnce();

		const checkCount = (label: string, count: string) => {
			const active = tabs.querySelector('[role="tab"][aria-selected="true"]')!;
			expect(active.textContent).toContain(label);
			expect(active.querySelector("[data-inbox-count]")?.textContent).toBe(count);
			expect(dom.container.querySelectorAll("[data-inbox-count]")).toHaveLength(1);
		};
		checkCount("待处理", "0");
		for (const [id, label, count] of [["flag", "标记", "2"], ["done", "已完成", "3"], ["pending", "待处理", "0"]] as const) {
			act(() => { tabs.querySelector<HTMLButtonElement>(`[data-inbox-tab="${id}"]`)!.click(); });
			await flushMicrotasks();
			checkCount(label, count);
		}
	});
});
