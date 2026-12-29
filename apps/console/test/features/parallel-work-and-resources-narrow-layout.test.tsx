// @vitest-environment jsdom
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { BootstrapResponse, WireActor } from "@/core/protocol/types.ts";
import { syncStore, SyncStore } from "@/data/sync-store.ts";
import { BranchConversation } from "@/features/chat/BranchConversation.tsx";
import { ChatPane } from "@/features/chat/ChatPane.tsx";
import { ChatRuntimeStatusStrip } from "@/features/chat/ChatRuntimeStatusStrip.tsx";
import { ResourcesPane } from "@/features/monitor/ResourcesPane.tsx";
import { CollaborationDrawer } from "@/ui/feedback/CollaborationDrawer.tsx";
import { flushMicrotasks } from "../helpers/dom.ts";
import {
	jsonRes,
	makeBootstrap,
	makeBootstrap as makeBootstrapBase,
	makeIssue,
	makeStore,
} from "../helpers/fixtures.ts";
import { App } from "@/app/App.tsx";
import { resetActiveRuntimeCacheForTest } from "@/data/active-runtime.ts";
import { syncEngine } from "@/data/sync-engine.ts";
import { InboxRail } from "@/features/workbench/InboxRail.tsx";
import { createDomHarness, type DomHarness } from "../helpers/render.ts";

describe("Parallel basis omission and background task lifecycle", () => {
	const NOW = 1_760_000_000_000;

	function makeBootstrap(actors: WireActor[]): BootstrapResponse {
		return makeBootstrapBase({
			epoch: "ep-i3822-i3824",
			serverTime: NOW,
			actors,
		});
	}

	const jsonRes = (body: unknown, status = 200) =>
		new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

	describe("Parallel version basis and local background task lifecycle clarity", () => {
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
		});

		it("ChatPane omits the workspace switcher, path and parallel-basis banner", async () => {
			const store = new SyncStore();
			store.hydrate(makeBootstrap([
				{
					id: "agent1",
					name: "Leaf Agent",
					kind: "root",
					status: "idle",
					workDir: "/workspace/demo-app",
					updatedAt: NOW,
					meta: { branch: "main", headSha: "a1b2c3d4e5f67890", dirty: true, uncommittedCount: 3 },
				},
			]));

			const fetchImpl = vi.fn<typeof fetch>(async () => jsonRes({ settings: {} }));
			act(() => {
				root.render(<ChatPane store={store} fetchImpl={fetchImpl} />);
			});
			await flushMicrotasks();

			expect(container.querySelector("header [data-workspace-trigger]")).toBeNull();
			expect(container.textContent).not.toContain("/workspace/demo-app");
			expect(container.querySelector("[data-workspace-basis-ref]")).toBeNull();
			expect(container.querySelector("[data-workspace-dirty-hint]")).toBeNull();
			expect(container.querySelector("[data-parallel-basis-toggle]")).toBeNull();
			expect(container.querySelector("[data-parallel-basis-panel]")).toBeNull();
		});

		it("CollaborationDrawer and BranchConversation explain committed snapshot basis without drawer bg-lifecycle hint",
			async () => {
			const worker: WireActor = {
				id: "del-sim-1234abcd",
				name: "调用方改造",
				kind: "worker",
				status: "running",
				issueId: "I3822",
				workDir: "/workspace/xwt/worker-a",
				updatedAt: NOW,
				meta: { worktreeBranch: "leaf/worker-a", baseBranch: "main", baseCommit: "deadbeef1234" },
			};

			act(() => {
				root.render(
					<CollaborationDrawer
						open
						actors={[worker]}
						issueTitles={new Map([["I3822", "并行开发版本依据"]])}
						onClose={() => {}}
					/>,
				);
			});

			expect(container.querySelector("[data-collaboration-basis-note]")?.textContent).toContain("已提交版本");
			expect(container.querySelector("[data-collaboration-basis-note]")?.textContent).toContain("看不到编辑器未提交改动");
			expect(container.querySelector("[data-collaborator-branch]")?.textContent).toContain("main @ deadbee");

			expect(container.querySelector("[data-collaboration-bg-lifecycle]")).toBeNull();

			// Now verify BranchConversation context card
			const store = new SyncStore();
			store.hydrate(makeBootstrap([
				{ id: "agent1", name: "Leaf Agent", kind: "root", status: "idle", updatedAt: NOW },
				worker,
			]));
			act(() => {
				root.render(<BranchConversation actor={worker} store={store} />);
			});
			await flushMicrotasks();

			expect(container.querySelector("[data-branch-worktree]")?.textContent).toContain("leaf/worker-a");
			expect(container.querySelector("[data-branch-basis-ref]")?.textContent).toContain("main @ deadbee");
			expect(container.querySelector("[data-branch-basis-hint]")?.textContent).toContain("不含编辑器未提交改动");
		});

		it("ChatRuntimeStatusStrip omits the leaving-computer guide when background collaboration is waiting", () => {
			const rootActor: WireActor = {
				id: "agent1",
				name: "Leaf Agent",
				kind: "root",
				status: "idle",
				issueId: "I3824",
				updatedAt: NOW,
				runtimeState: { kind: "waiting", waitingCount: 1, waitingActors: [{ id: "w1", name: "依赖升级",
					status: "running" }], updatedAt: NOW },
			};
			const worker: WireActor = { id: "w1", name: "依赖升级", kind: "worker", status: "running",
				issueId: "I3824", updatedAt: NOW };

			act(() => {
				root.render(
					<ChatRuntimeStatusStrip
						actor={rootActor}
						allActors={[rootActor, worker]}
						activeIssueId="I3824"
						messages={[]}
						awaitingReplySince={null}
					/>,
				);
			});

			expect(container.querySelector("[data-bg-lifecycle-toggle]")).toBeNull();
			expect(container.querySelector("[data-chat-runtime-status]")).toBeNull();
			expect(container.textContent).toBe("");
		});

		it("ResourcesPane shows concise background lifecycle summary when active workers exist", async () => {
			const store = new SyncStore();
			store.hydrate(makeBootstrap([
				{ id: "agent1", name: "Leaf Agent", kind: "root", status: "idle", updatedAt: NOW },
				{ id: "w1", name: "偶发失败排查", kind: "worker", status: "running", issueId: "I3824", updatedAt: NOW },
			]));
			const m = (value: number | string | null, unit = "") => ({ value, unit, source: "test", window: "1m", limit: null });
			const payload = {
				sampledAt: NOW,
				verdict: { level: "ok", label: "正常", culprit: null },
				blocks: {
					host: { hostname: "dev-mac", cpuCores: 8, cpuLoad1m: m(1.2), cpuPct: m(15, "%"), ramUsedGb: m(
						8, "GB"), ramPct: m(50, "%"), diskUsedGb: m(100, "GB"), diskPct: m(40, "%"), diskDailyNetGrowthGb: m(
							0.1, "GB"), diskEstDaysRemaining: m(300), stateDbMb: m(12, "MB") },
					services: { totalRssMb: m(120, "MB"), totalCpuPct: m(2, "%"), totalPids: m(3), items: [] },
					ci: { mainSha: m("abc1234", "sha"), mainCommitAgeMin: m(5, "min"), openWorktrees: m(1),
						mergesPerHour: m(0), queueDepth: m(0) },
					eventLoop: { gatewayP95Ms: m(2, "ms"), gatewayMaxMs: m(5, "ms"), gatewayStallCount: m(0),
						kernelP95Ms: m(2, "ms"), kernelMaxMs: m(4, "ms"), kernelStallCount: m(0) },
					projects: {
						activeWorkers: m(1),
						runningWorkers: m(1),
						items: [{ id: "w1", name: "偶发失败排查", kind: "worker", status: "running", runningDurationSec: m(
							90), tokensPerMin: m(100), rssMb: m(64, "MB"), cpuPct: m(5, "%") }],
					},
				},
			};
			const fetchImpl = vi.fn<typeof fetch>(async () => jsonRes(payload));

			act(() => {
				root.render(<ResourcesPane store={store} fetchImpl={fetchImpl} />);
			});
			await flushMicrotasks();

			const bgGuide = container.querySelector("[data-resources-bg-lifecycle]");
			expect(bgGuide).not.toBeNull();
			expect(bgGuide?.textContent).toContain("关窗口继续跑");
			expect(bgGuide?.textContent).toContain("退出应用会中止");
			expect(bgGuide?.textContent).toContain("合盖休眠暂停");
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

describe("ResourcesPane narrow viewport layout and stop controls", () => {
	const m = <T extends number | string>(value: T | null, unit = "") => ({
		value, unit, source: "probe", window: "instant", limit: null,
	});

	function setViewportWidth(width: number) {
		Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: width });
		Object.defineProperty(document.documentElement, "clientWidth", { configurable: true, writable: true, value: width });
		window.dispatchEvent(new Event("resize"));
	}

	function makeResourcesResponse() {
		return {
			sampledAt: 1_765_000_000_000,
			verdict: { level: "ok" as const, label: "正常" as const, culprit: null },
			blocks: {
				host: {
					hostname: "dev-host-01", cpuCores: 6,
					cpuLoad1m: m(0.24, "load"), cpuPct: m(56.1, "%"),
					ramUsedGb: { ...m(4.68, "GB"), limit: 23.47 }, ramPct: m(19.9, "%"),
					diskUsedGb: m(183.07, "GB"), diskPct: m(67.9, "%"),
					diskDailyNetGrowthGb: m(0.1, "GB/day"), diskEstDaysRemaining: m(null, "days"),
					stateDbMb: m(12, "MB"),
				},
				services: { totalRssMb: m(300, "MB"), totalCpuPct: m(56.1, "%"), totalPids: m(5, "pids"), items: [] },
				ci: { mainSha: m("abc1234", "sha"), mainCommitAgeMin: m(5, "min"), openWorktrees: m(2,
					"worktrees"), mergesPerHour: m(1, "merges/hr"), queueDepth: m(0, "items") },
				eventLoop: { gatewayP95Ms: m(4, "ms"), gatewayMaxMs: m(10, "ms"), gatewayStallCount: m(0,
					"stalls"), kernelP95Ms: m(3, "ms"), kernelMaxMs: m(8, "ms"), kernelStallCount: m(0, "stalls") },
				projects: {
					activeWorkers: m(1, "workers"), runningWorkers: m(1, "workers"),
					items: [
						{
							id: "del-antigravity-layout01", name: "Console 布局巡检员", kind: "worker",
							status: "running", runningDurationSec: m(13, "s"),
							tokensPerMin: m(null), rssMb: m(null), cpuPct: m(null),
						},
					],
				},
			},
		};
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

	describe("ResourcesPane narrow layout, restrained stop button, and /resources nav highlight", () => {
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
			resetActiveRuntimeCacheForTest();
			window.history.replaceState({}, "", "/");
			vi.restoreAllMocks();
		});

		it(
			"keeps worker title uncrushed on narrow viewports by stacking actions and moving model pill " +
				"off the primary title row",
			async () => {
			const actor: WireActor = {
				id: "del-antigravity-layout01",
				name: "Console 布局巡检员",
				kind: "worker",
				status: "running",
				issueId: "I101",
				updatedAt: Date.now(),
				meta: { runtimeKind: "antigravity", model: "gemini-4-neon", taskSummary: "正在核验 /board 与 /settings 视口层级" },
			};
			const store = makeStore({ actors: [actor], openIssues: [makeIssue({ id: "I101", title: "拍板：顶栏右上角" })] });
			const fetchImpl = vi.fn(async () => jsonRes(makeResourcesResponse())) as unknown as typeof fetch;

			dom.render(<ResourcesPane store={store} fetchImpl={fetchImpl} />);
			await flushMicrotasks();

			const row = dom.container.querySelector<HTMLElement>('[data-resource-worker="del-antigravity-layout01"]')!;
			expect(row).not.toBeNull();
			// Narrow viewport stacks info & actions vertically so duration/stop never collide with title/badge
			expect(row.className).toContain("flex-col");
			expect(row.className).toContain("sm:flex-row");

			const titleEl = row.querySelector<HTMLElement>("[data-resource-worker-title]")!;
			const modelEl = row.querySelector<HTMLElement>("[data-resource-worker-model]")!;
			const actionsEl = row.querySelector<HTMLElement>("[data-resource-worker-actions]")!;
			expect(titleEl).not.toBeNull();
			expect(titleEl.textContent).toBe("Console 布局巡检员");
			expect(titleEl.className).toContain("min-w-0");
			expect(titleEl.className).toContain("truncate");
			// Model pill must NOT sit as a shrink-0 sibling in the same horizontal flex row as title
			expect(modelEl).not.toBeNull();
			expect(modelEl.className).not.toContain("shrink-0");
			expect(modelEl.className).toContain("max-w-full");
			expect(modelEl.className).toContain("truncate");
			expect(titleEl.parentElement?.contains(modelEl)).toBe(false);
			expect(actionsEl).not.toBeNull();
			expect(actionsEl.textContent).toContain("已运行 13 秒");
		});

		it("renders restrained light-fill/outline stop buttons with hover warning red instead of solid variant='danger'",
			async () => {
			const stopped: string[] = [];
			const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
				const url = String(input);
				if (url.includes("/stop") && init?.method === "POST") {
					stopped.push(url);
					return jsonRes({ ok: true });
				}
				return jsonRes(makeResourcesResponse());
			}) as unknown as typeof fetch;

			dom.render(<ResourcesPane fetchImpl={fetchImpl} />);
			await flushMicrotasks();

			const workerStop = dom.container.querySelector<HTMLButtonElement>('[data-stop-worker="del-antigravity-layout01"]')!;
			expect(workerStop).not.toBeNull();
			expect(dom.container.querySelector('[data-resources-block="managedServices"]')).toBeNull();

			const tokens = workerStop.className.split(/\s+/);
			// No solid alarm-red fill at rest
			expect(tokens).not.toContain("bg-danger");
			expect(tokens).not.toContain("border-danger");
			// Restrained light surface + hairline outline at rest, warning red only on hover
			expect(tokens).toContain("bg-sheet");
			expect(tokens).toContain("border-input-edge");
			expect(tokens).toContain("text-ink-2");
			expect(tokens).toContain("hover:bg-danger-surface");
			expect(tokens).toContain("hover:border-danger-edge");
			expect(tokens).toContain("hover:text-danger-ink");

			await act(async () => { workerStop.click(); });
			await flushMicrotasks();
			expect(stopped).toEqual(["/api/agents/del-antigravity-layout01/stop"]);
		});

		it("keeps Settings unhighlighted in InboxRail while highlighting Settings in MobileNavBar when on /resources",
			async () => {
			const store = makeStore();

			// 1. Desktop InboxRail (expanded): activeNav="resources" must NOT highlight Settings
			dom.render(<InboxRail store={store} selectedIssueId={null} onSelectIssue={() => {}} activeNav="resources" />);
			const expandedSettings = dom.container.querySelector<HTMLButtonElement>("[data-rail-settings]")!;
			expect(expandedSettings.classList.contains("bg-selected")).toBe(false);
			expect(expandedSettings.getAttribute("aria-current")).toBeNull();

			// 2. Desktop InboxRail (collapsed): activeNav="resources" must NOT highlight Settings
			dom.render(<InboxRail store={store} selectedIssueId={null} onSelectIssue={() => {}}
				activeNav="resources" collapsed />);
			const collapsedSettings = dom.container.querySelector<HTMLButtonElement>("[data-rail-settings]")!;
			expect(collapsedSettings.classList.contains("bg-selected")).toBe(false);
			expect(collapsedSettings.getAttribute("aria-current")).toBeNull();

			// 3. Contrast: activeNav="settings" DOES highlight Settings
			dom.render(<InboxRail store={store} selectedIssueId={null} onSelectIssue={() => {}} activeNav="settings" />);
			const activeSettings = dom.container.querySelector<HTMLButtonElement>("[data-rail-settings]")!;
			expect(activeSettings.classList.contains("bg-selected")).toBe(true);
			expect(activeSettings.getAttribute("aria-current")).toBe("page");

			// 4. Full App on desktop /resources and mobile /resources
			vi.spyOn(syncEngine, "start").mockImplementation(() => {});
			vi.spyOn(syncEngine, "stop").mockImplementation(() => {});
			vi.spyOn(syncEngine, "onAuthChange").mockImplementation(() => {});
			syncStore.setAuthState({ authenticated: true, checked: true });
			syncStore.hydrate(makeBootstrap({ onboardingDone: true }));
			globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
				const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
				if (url.includes("/api/resources")) return jsonRes(makeResourcesResponse());
				return jsonRes({ ok: true, settings: {} });
			}) as unknown as typeof fetch;

			setViewportWidth(1440);
			window.history.replaceState({}, "", "/resources");
			dom.render(<App />);
			await waitFor(() => dom.container.querySelector("[data-resources-pane]"));
			const desktopRailSettings = dom.container.querySelector<HTMLButtonElement>("[data-rail-settings]")!;
			expect(desktopRailSettings.classList.contains("bg-selected")).toBe(false);
			expect(desktopRailSettings.getAttribute("aria-current")).toBeNull();

			// Mobile 390px /resources: MobileNavBar highlights 设置 as parent tab of /resources
			act(() => { setViewportWidth(390); });
			await waitFor(() => dom.container.querySelector("[data-mobile-nav]"));
			const mobileSettings = dom.container.querySelector<HTMLButtonElement>('[data-mobile-nav-tab="settings"]')!;
			expect(mobileSettings.getAttribute("aria-current")).toBe("page");
			expect(mobileSettings.className).toContain("text-ink");
			expect(dom.container.querySelector('[data-topbar] [data-open-resources]')).toBeNull();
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
