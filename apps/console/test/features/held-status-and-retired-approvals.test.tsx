// @vitest-environment jsdom
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BootstrapResponse, WireActor, WireIssueSummary, WireMessage } from "@/core/protocol/types.ts";
import { buildTurnPresentation, formatTurnHeader } from "@/core/state/turn-presentation.ts";
import { selectChatLiveState } from "@/data/issue-feeds.ts";
import { LiveLaneStore } from "@/data/live-lane.ts";
import { SyncStore } from "@/data/sync-store.ts";
import { ChatPane } from "@/features/chat/ChatPane.tsx";
import { InboxRail } from "@/features/workbench/InboxRail.tsx";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import {
	jsonRes,
	makeBootstrap,
	makeBootstrap as makeBootstrapBase,
	makeIssue as makeIssueBase,
} from "../helpers/fixtures.ts";
import { ColdCache } from "@/data/cold-cache.ts";
import { useDesktopAlerts } from "@/data/desktop-notify.ts";
import { KanbanBoard } from "@/features/monitor/KanbanBoard.tsx";
import { ResourcesPane } from "@/features/monitor/ResourcesPane.tsx";
import { InboxRail as InboxRail_s2, TopBar } from "@/features/workbench/index.ts";
import { ToastHost } from "@/ui/feedback/Toast.tsx";
import { viewMemory } from "@/ui/view-memory.ts";
import { flushMicrotasks } from "../helpers/dom.ts";

describe("Held and auth-required pause status consistency", () => {
	const NOW = 1_766_174_400_000;

	function makeRootActor(overrides: Partial<WireActor> = {}): WireActor {
		return {
			id: "agent1",
			name: "Leaf Agent",
			kind: "root",
			status: "idle",
			issueId: null,
			updatedAt: NOW,
			...overrides,
		};
	}

	function makeUndrainedOwnerMessage(seq = 101): WireMessage {
		return {
			id: `inbox:${seq}`,
			seq,
			threadId: "main",
			issueId: null,
			role: "user",
			senderId: "user",
			senderName: "Owner",
			text: "并行对比甲乙两店的满减活动，做成周报交付。",
			createdAt: NOW - 120_000,
			receipt: {
				deliveredAt: NOW - 120_000,
				wokenAt: NOW - 119_500,
				readAt: null,
				repliedAt: null,
			},
		};
	}

	function hydrateStore(actors: WireActor[], messages: WireMessage[]): SyncStore {
		const store = new SyncStore();
		store.hydrate(makeBootstrap({
			epoch: "ep-i4349",
			seq: 20,
			serverTime: NOW,
			actors,
			recentMessages: messages,
		}));
		return store;
	}

	describe("held / auth_required pause never contradicts with 正在处理… or 正在思考…", () => {
		let container: HTMLDivElement;
		let root: Root;

		beforeEach(() => {
			localStorage.clear();
			container = document.createElement("div");
			document.body.appendChild(container);
			root = createRoot(container);
		});

		afterEach(() => {
			vi.useRealTimers();
			act(() => root.unmount());
			container.remove();
		});

		it(
			"keeps sidebar, main chat body, and status strip consistent when held by auth_required with " +
				"undrained message, and restores thinking state after resume",
			() => {
			vi.useFakeTimers();
			vi.setSystemTime(NOW);
			const onOpenSettings = vi.fn();
			const lane = new LiveLaneStore();
			const store = hydrateStore(
				[
					makeRootActor({
						status: "held",
						holdReason: "auth_required:codex",
						statusLine: "auth_required:codex: CLI 'codex' requires login",
						runtimeState: {
							kind: "held",
							reason: "auth_required:codex: CLI 'codex' requires login",
							updatedAt: NOW - 100_000,
						},
					}),
				],
				[makeUndrainedOwnerMessage(101)],
			);

			act(() => {
				root.render(
					<div>
						<InboxRail selectedIssueId={null} onSelectIssue={() => {}} store={store} liveLane={lane} />
						<ChatPane store={store} liveLane={lane} issueId={null} onOpenSettings={onOpenSettings} />
					</div>,
				);
			});

			const mainRow = () => container.querySelector<HTMLElement>("[data-inbox-main-chat]");
			const chatPane = () => container.querySelector<HTMLElement>("[data-chat-pane]");
			const strip = () => container.querySelector<HTMLElement>("[data-chat-runtime-status]");

			// 1. Sidebar: no running green dot, no "正在处理…", clear auth-required pause state
			expect(container.querySelector("[data-inbox-main-running]")).toBeNull();
			expect(container.querySelector('[data-inbox-main-paused="auth_required"]')).not.toBeNull();
			expect(mainRow()?.textContent).not.toContain("正在处理…");
			expect(mainRow()?.textContent).toContain("需要登录，已暂停");

			// 2. Main chat body: no live thinking block or "正在思考…"
			expect(chatPane()?.querySelector('[data-turn-trace="live"]')).toBeNull();
			expect(chatPane()?.textContent).not.toContain("正在思考");

			// 3. Bottom runtime strip: clear Chinese auth-required pause copy + login action, no raw English auth_required
			expect(strip()?.getAttribute("data-chat-runtime-status")).toBe("held");
			expect(strip()?.textContent).toContain("当前命令行工具登录已过期，重新登录后将自动继续刚才的对话。");
			expect(strip()?.textContent).not.toContain("auth_required:codex");
			const inlineReauth = strip()?.querySelector<HTMLButtonElement>("[data-chat-inline-reauth]");
			expect(inlineReauth?.disabled).toBe(false);
			expect(inlineReauth?.textContent).toBe("重新登录");
			const switchToolBtn = strip()?.querySelector<HTMLButtonElement>("[data-runtime-open-settings]");
			expect(switchToolBtn?.textContent).toBe("更换工具");
			act(() => { switchToolBtn?.click(); });
			expect(onOpenSettings).toHaveBeenCalledOnce();

			// 4. After login & resume -> actor returns to running: sidebar & main chat restore active progress, strip clears
			act(() => {
				store.applyAction({
					seq: 21,
					op: "upsert",
					entityType: "actor",
					entityId: "agent1",
					payload: makeRootActor({
						status: "running",
						holdReason: null,
						statusLine: null,
						runtimeState: null,
						updatedAt: NOW,
					}),
				});
				vi.advanceTimersByTime(1_500);
			});

			expect(container.querySelector("[data-inbox-main-paused]")).toBeNull();
			expect(container.querySelector("[data-inbox-main-running]")).not.toBeNull();
			expect(mainRow()?.textContent).toContain("正在处理…");
			expect(chatPane()?.querySelector('[data-turn-trace="live"]')).not.toBeNull();
			expect(chatPane()?.textContent).toContain("已发送，等待回复…");
			expect(strip()).toBeNull();
		});

		it("immediately clears active thinking/processing state when root transitions from running to held or paused", () => {
			vi.useFakeTimers();
			vi.setSystemTime(NOW);
			const lane = new LiveLaneStore();
			const store = hydrateStore(
				[makeRootActor({ status: "running", updatedAt: NOW - 3_000 })],
				[makeUndrainedOwnerMessage(202)],
			);

			act(() => {
				lane.push({ actorId: "agent1", turnId: "t-202", kind: "status", text: "running", ts: NOW -
					2_500, meta: { mainInputSeq: 202 } });
				lane.flushNow();
				root.render(
					<div>
						<InboxRail selectedIssueId={null} onSelectIssue={() => {}} store={store} liveLane={lane} />
						<ChatPane store={store} liveLane={lane} issueId={null} />
					</div>,
				);
				vi.advanceTimersByTime(1_500);
			});

			expect(container.querySelector("[data-inbox-main-running]")).not.toBeNull();
			expect(container.querySelector("[data-chat-pane]")?.textContent).toContain("正在思考…");

			// Transition to manual held pause
			act(() => {
				store.applyAction({
					seq: 22,
					op: "upsert",
					entityType: "actor",
					entityId: "agent1",
					payload: makeRootActor({
						status: "held",
						holdReason: "手动暂停",
						runtimeState: { kind: "held", reason: "手动暂停", updatedAt: NOW + 2_000 },
						updatedAt: NOW + 2_000,
					}),
				});
			});

			expect(container.querySelector("[data-inbox-main-running]")).toBeNull();
			expect(container.querySelector('[data-inbox-main-paused="held"]')).not.toBeNull();
			expect(container.querySelector("[data-inbox-main-chat]")?.textContent).toContain("会话已暂停");
			expect(container.querySelector("[data-inbox-main-chat]")?.textContent).not.toContain("正在处理…");
			expect(container.querySelector('[data-chat-pane] [data-turn-trace="live"]')).toBeNull();
			expect(container.querySelector("[data-chat-pane]")?.textContent).not.toContain("正在思考");
			expect(container.querySelector("[data-chat-runtime-status]")?.getAttribute("data-chat-runtime-status")).toBe("held");
			expect(container.querySelector("[data-chat-runtime-status]")?.textContent).toContain("会话已暂停");

			// Also verify status === "paused" behaves identically
			act(() => {
				store.applyAction({
					seq: 23,
					op: "upsert",
					entityType: "actor",
					entityId: "agent1",
					payload: makeRootActor({
						status: "paused",
						holdReason: null,
						runtimeState: null,
						updatedAt: NOW + 3_000,
					}),
				});
			});

			expect(container.querySelector("[data-inbox-main-running]")).toBeNull();
			expect(container.querySelector('[data-inbox-main-paused="held"]')).not.toBeNull();
			expect(container.querySelector('[data-chat-pane] [data-turn-trace="live"]')).toBeNull();
			expect(container.querySelector("[data-chat-runtime-status]")?.getAttribute("data-chat-runtime-status")).toBe("held");
		});

		it(
			"pure state helpers: selectChatLiveState and turn-presentation treat held/paused as paused, never running/thinking",
			() => {
			const msg = makeUndrainedOwnerMessage(303);
			const pausedLive = selectChatLiveState({
				messages: [msg],
				liveTurn: null,
				actorRunning: false,
				actorPaused: true,
			});
			expect(pausedLive.active).toBe(false);
			expect(pausedLive.sidebarActive).toBe(false);
			expect(pausedLive.liveTurn).toBeNull();

			const resumedLive = selectChatLiveState({
				messages: [msg],
				liveTurn: null,
				actorRunning: true,
				actorPaused: false,
			});
			expect(resumedLive.active).toBe(true);
			expect(resumedLive.sidebarActive).toBe(true);

			for (const status of ["held", "paused"]) {
				const presentation = buildTurnPresentation({
					rowKey: `turn:${status}`,
					scopeKey: "main",
					live: true,
					trace: {
						id: `turn:${status}`,
						issueId: null,
						live: true,
						status,
						startedAt: NOW - 5_000,
						updatedAt: NOW,
						steps: [],
						latestSummary: null,
						streamedTokens: "",
					},
				});
				expect(presentation.phase).toBe("paused");
				const header = formatTurnHeader(presentation, NOW + 15_000);
				expect(header).toEqual({ silent: false, text: "会话已暂停", clockLabel: null, tone: "warn" });
			}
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

describe("Retired approval endpoint and control removal", () => {
	const NOW = Date.UTC(2026, 11, 19, 13, 0, 0);

	function makeIssue(id: string, overrides: Partial<WireIssueSummary> = {}): WireIssueSummary {
		return makeIssueBase({
			id,
			title: `工单 ${id}`,
			status: "doing",
			state: "doing",
			priority: 1,
			assigneeId: "agent1",
			updatedAt: NOW,
			...overrides,
		});
	}

	function makeBootstrap(overrides: Partial<BootstrapResponse> = {}): BootstrapResponse {
		return makeBootstrapBase({
			epoch: "ep-i4215",
			serverTime: NOW,
			actors: [{ id: "agent1", name: "Leaf", kind: "root", status: "idle", updatedAt: NOW }],
			...overrides,
		});
	}

	function createDragTransfer(): (type: string) => Event {
		const store = new Map<string, string>();
		const dt = {
			get types() { return [...store.keys()]; },
			effectAllowed: "move",
			dropEffect: "move",
			setData: (k: string, v: string) => store.set(k, v),
			getData: (k: string) => store.get(k) ?? "",
		};
		return (type: string) => {
			const ev = new Event(type, { bubbles: true, cancelable: true });
			Object.defineProperty(ev, "dataTransfer", { value: dt });
			return ev;
		};
	}

	function AlertsProbe({ store }: { store: SyncStore }) {
		useDesktopAlerts({ store });
		return null;
	}

	describe("retired /api/approvals/:id/decide paths removed from Console", () => {
		let container: HTMLDivElement;
		let root: Root;
		const origTitle = document.title;

		beforeEach(() => {
			viewMemory.inboxTab = "pending";
			viewMemory.inboxQuery = "";
			viewMemory.scroll.clear();
			localStorage.clear();
			document.title = "Leaf Agent";
			container = document.createElement("div");
			document.body.appendChild(container);
			root = createRoot(container);
		});

		afterEach(() => {
			act(() => root.unmount());
			container.remove();
			vi.restoreAllMocks();
			document.title = origTitle;
		});

		it(
			"renders zero dead approval controls, zero inflated counts, and zero /api/approvals calls " +
				"across ChatPane, InboxRail, TopBar, and title badge",
			async () => {
			const issue = makeIssue("I4215", { title: "测试工单", status: "doing", state: "doing", ownerSignal: "quiet" });
			const store = new SyncStore();
			store.hydrate(
				makeBootstrap({
					openIssues: [issue],
				}),
			);

			const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
				const url = String(input);
				if (url.includes("/api/approvals/")) {
					return jsonRes({ error: "RETIRED" }, 410);
				}
				return jsonRes({ ok: true, replies: [] });
			});

			act(() => {
				root.render(
					<div>
						<AlertsProbe store={store} />
						<TopBar theme="light" store={store} />
						<InboxRail_s2 selectedIssueId="I4215" onSelectIssue={() => {}} store={store} />
						<InboxRail_s2 selectedIssueId="I4215" onSelectIssue={() => {}} collapsed store={store} />
						<ChatPane issueId="I4215" selectedIssue={issue} store={store} liveLane={new LiveLaneStore()}
							cache={new ColdCache()} />
					</div>,
				);
			});
			await flushMicrotasks();

			expect(document.title).toBe("Leaf Agent");
			expect(container.querySelector("[data-todo-count]")).toBeNull();
			expect(container.querySelector("[data-inbox-count]")?.textContent).toBe("0");
			expect(container.querySelector("[data-inbox-approvals]")).toBeNull();
			expect(container.querySelector("[data-inbox-approvals-trigger]")).toBeNull();
			expect(container.querySelector("[data-standalone-approval]")).toBeNull();
			expect(container.querySelector("[data-approval-bar]")).toBeNull();
			expect(container.querySelector("[data-action-approve]")).toBeNull();
			expect(container.querySelector("[data-action-reject]")).toBeNull();
			expect(container.querySelector('dialog[data-dialog-kind="spend-confirm"]')).toBeNull();
			expect(fetchSpy.mock.calls.some(([url]) => String(url).includes("/api/approvals/"))).toBe(false);
		});

		it("unblocks KanbanBoard drag-drop and menu closure without calling /api/approvals/:id/decide", async () => {
			const issueA = makeIssue("I4215", { title: "拖拽关闭测试单", status: "doing", state: "doing" });
			const issueB = makeIssue("I4216", { title: "菜单关闭测试单", status: "todo", state: "todo" });
			const store = new SyncStore();
			store.hydrate(
				makeBootstrap({
					openIssues: [issueA, issueB],
				}),
			);

			const calls: Array<{ url: string; method: string }> = [];
			let seq = 20;
			const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
				const url = String(input);
				const method = init?.method ?? "GET";
				calls.push({ url, method });
				if (url.endsWith("/close") && method === "POST") {
					const id = decodeURIComponent(url.split("/")[3]!);
					const cur = store.getIssueById(id)!;
					seq += 1;
					return jsonRes({ ok: true, seq, issue: { ...cur, status: "done", state: "done", updatedAt: NOW + seq } });
				}
				return jsonRes({ issues: [] });
			}) as unknown as typeof fetch;

			act(() => {
				root.render(
					<>
						<KanbanBoard store={store} fetchImpl={fetchImpl} />
						<ToastHost />
					</>,
				);
			});
			await flushMicrotasks();

			const closedCol = container.querySelector<HTMLElement>('[data-kanban-column="closed"]')!;

			// 1) Drag-drop to closed succeeds immediately
			act(() => {
				const dragEv = createDragTransfer();
				container.querySelector<HTMLElement>('[data-kanban-card-shell="I4215"]')!.dispatchEvent(dragEv("dragstart"));
				closedCol.dispatchEvent(dragEv("drop"));
			});
			await flushMicrotasks();

			expect(closedCol.querySelector('[data-kanban-card="I4215"]')).not.toBeNull();
			expect(container.textContent).not.toContain("该工单有待审批操作");

			// 2) Move menu to closed succeeds immediately
			act(() => container.querySelector<HTMLButtonElement>('[data-kanban-move-trigger="I4216"]')!.click());
			act(() => container.querySelector<HTMLButtonElement>(
				'[data-kanban-move-menu="I4216"] [data-kanban-move-to="closed"]')!.click());
			await flushMicrotasks();

			expect(closedCol.querySelector('[data-kanban-card="I4216"]')).not.toBeNull();
			expect(calls.filter((c) => c.url.endsWith("/close") && c.method === "POST").map((c) => c.url)).toEqual([
				"/api/issues/I4215/close",
				"/api/issues/I4216/close",
			]);
			expect(calls.some((c) => c.url.includes("/api/approvals/"))).toBe(false);
		});

		it("renders ResourcesPane diagnostics safely with the Gateway CI metrics", async () => {
			const m = <T extends number | string>(value: T, unit: string) => ({ value, unit, source: "probe",
				window: "instant", limit: null });
			const fetchImpl = vi.fn(async () =>
				jsonRes({
					sampledAt: NOW,
					verdict: { level: "ok", label: "正常", culprit: null },
					blocks: {
						host: {
							hostname: "leaf-test",
							cpuCores: 4,
							cpuLoad1m: m(0.5, "load"),
							cpuPct: m(10, "%"),
							ramUsedGb: m(4, "GB"),
							ramPct: m(25, "%"),
							diskUsedGb: m(20, "GB"),
							diskPct: m(10, "%"),
							diskDailyNetGrowthGb: m(0.1, "GB/day"),
							diskEstDaysRemaining: m(300, "days"),
							stateDbMb: m(12, "MB"),
						},
						services: { totalRssMb: m(128, "MB"), totalCpuPct: m(2, "%"), totalPids: m(2, "pids"), items: [] },
						ci: {
							mainSha: m("abc1234", "sha"),
							mainCommitAgeMin: m(5, "min"),
							openWorktrees: m(1, "worktrees"),
							mergesPerHour: m(1, "merges/hr"),
							queueDepth: m(3, "items"),
						},
						eventLoop: {
							gatewayP95Ms: m(5, "ms"),
							gatewayMaxMs: m(10, "ms"),
							gatewayStallCount: m(0, "stalls"),
							kernelP95Ms: m(4, "ms"),
							kernelMaxMs: m(9, "ms"),
							kernelStallCount: m(0, "stalls"),
						},
						projects: { activeWorkers: m(0, "workers"), runningWorkers: m(0, "workers"), items: [] },
					},
				}),
			) as unknown as typeof fetch;

			act(() => {
				root.render(<ResourcesPane fetchImpl={fetchImpl} />);
			});
			await flushMicrotasks();

			const diagDetails = container.querySelector<HTMLDetailsElement>("[data-resources-diagnostics]")!;
			act(() => {
				diagDetails.open = true;
				diagDetails.dispatchEvent(new Event("toggle"));
			});

			const ciBlock = container.querySelector('[data-resources-block="ci"]')?.textContent ?? "";
			expect(ciBlock).toContain("队列深度");
			expect(ciBlock).toContain("3");
			expect(ciBlock).not.toContain("待审批");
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
