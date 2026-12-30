// @vitest-environment jsdom
import type { BootstrapResponse, LiveEvent, WireActor, WireIssueSummary } from "@/core/protocol/types.ts";
import { ColdCache } from "@/data/cold-cache.ts";
import { LiveLaneStore } from "@/data/live-lane.ts";
import { SyncEngine } from "@/data/sync-engine.ts";
import { SyncStore } from "@/data/sync-store.ts";
import { makeOwnerRailItem, seedOwnerRail } from "../helpers/owner-rail.ts";
import { ArtifactsLibraryPage } from "@/features/artifacts/ArtifactsLibraryPage.tsx";
import { ChatHeaderBar } from "@/features/chat/ChatHeaderBar.tsx";
import { IssueDetailPane } from "@/features/issue/IssueDetailPane.tsx";
import { KanbanBoard } from "@/features/monitor/KanbanBoard.tsx";
import { ResourcesPane } from "@/features/monitor/ResourcesPane.tsx";
import { SpendQuotaView } from "@/features/settings/SpendQuotaView.tsx";
import { InboxRail } from "@/features/workbench/InboxRail.tsx";
import { MarkdownView } from "@/ui/markdown/MarkdownView.tsx";
import { viewMemory } from "@/ui/view-memory.ts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { findStyleRule, loadConsoleCss, mountStylesheet, topLevelStyleRules } from "../helpers/cssom.ts";
import { FakeEventSource, jsonRes } from "../helpers/fixtures.ts";
import { flushMicrotasks } from "../helpers/dom.ts";

const NOW = Date.UTC(2026, 11, 19, 7, 0, 0);

function makeIssue(id: string, title: string, overrides: Partial<WireIssueSummary> = {}): WireIssueSummary {
	return {
		id, title, state: "doing", status: "doing", priority: 1, updatedAt: NOW - 1_000,
		hasArtifacts: false, artifactCount: 0, sources: [], ...overrides,
	};
}

function makeBootstrap(overrides: Partial<BootstrapResponse> = {}): BootstrapResponse {
	return {
		epoch: "ep-i3851", minSeq: 1, seq: 10, serverTime: NOW, build: "test",
		actors: [{ id: "agent1", name: "Leaf Agent", kind: "root", status: "idle", updatedAt: NOW }],
		openIssues: [], issueDeps: [], recentMessages: [], unreadRepliesCount: 0,
		...overrides,
	};
}

function createMemoryBus() {
	const peers = new Set<(ev: { data: unknown }) => void>();
	return () => {
		const listeners = new Set<(ev: { data: unknown }) => void>();
		const dispatch = (ev: { data: unknown }) => { for (const fn of [...listeners]) fn(ev); };
		peers.add(dispatch);
		return {
			postMessage(message: unknown) {
				const cloned = structuredClone(message);
				for (const peer of [...peers]) if (peer !== dispatch) peer({ data: cloned });
			},
			addEventListener(_: "message", fn: (ev: { data: unknown }) => void) { listeners.add(fn); },
			removeEventListener(_: "message", fn: (ev: { data: unknown }) => void) { listeners.delete(fn); },
			close() { peers.delete(dispatch); listeners.clear(); },
		};
	};
}

describe("Console visual and SSE/live fixes", () => {
	let container: HTMLDivElement;
	let root: Root;

	beforeEach(() => {
		localStorage.clear();
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(() => {
		act(() => root.unmount());
		container.remove();
		vi.restoreAllMocks();
	});

	it("restores individual column offsets and renders the matching virtual window on return", () => {
		const store = new SyncStore();
		store.hydrate(makeBootstrap({ openIssues: Array.from({ length: 60 }, (_, i) => makeIssue(`card-${i}`, `Card ${i}`)) }));
		const board = <KanbanBoard store={store} />;
		const column = (id: string) => container.querySelector<HTMLElement>(`[data-kanban-column="${id}"] .overflow-y-auto`)!;
		// The first six cards are taller than the estimate. Losing the measured
		// prefix on remount moves the same card to a different viewport offset.
		vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
			const index = this.dataset.index;
			return new DOMRect(0, 0, 200, index === undefined ? 600 : Number(index) < 6 ? 132 : 112);
		});
		const rowTop = () => column("doing").querySelector<HTMLElement>('[data-index="12"]')!.style.top;
		try {
			act(() => root.render(board));
			const el = column("doing");
			Object.defineProperties(el, { clientHeight: { value: 600 }, scrollHeight: { value: 7200 } });
			act(() => { el.scrollTop = 1400; el.dispatchEvent(new Event("scroll")); });
			const top = rowTop();
			expect(top).toBe(`${6 * 132 + 6 * 112}px`);
			act(() => root.render(null));
			act(() => root.render(board));
			expect(column("doing").scrollTop).toBe(1400);
			expect(rowTop()).toBe(top);
			expect(column("todo").scrollTop).toBe(0);
		} finally {
			viewMemory.scroll.delete("kanban:doing");
		}
	});

	it(
		"KanbanBoard columns fit cleanly without clipping, cap max width, clamp card titles to 2 lines " +
			"with full title tooltip, and widen search box",
		() => {
		const store = new SyncStore();
		const longTitle = "超长标题工单卡片测试：验证看板页在 1440x900 视口下不会把整张卡片撑到六行拉乱扫描节奏";
		store.hydrate(makeBootstrap({ openIssues: [makeIssue("I1009", longTitle)] }));

		act(() => root.render(<KanbanBoard store={store} />));

		const cols = [...container.querySelectorAll<HTMLElement>("[data-kanban-column]")];
		expect(cols).toHaveLength(5);
		for (const col of cols) {
			const minWidth = Number(col.className.match(/min-w-\[(\d+)px\]/)?.[1]);
			expect(minWidth).toBeGreaterThanOrEqual(140);
			expect(minWidth * cols.length + 4 * 10 + 4).toBeLessThanOrEqual(968);
			expect(col.className).toContain("max-w-[360px]");
		}

		const empty = container.querySelector('[data-kanban-column="parked"] .border-dashed');
		expect(empty?.classList.contains("w-full")).toBe(true);
		expect(empty?.className).toContain("px-3");
		const card = container.querySelector<HTMLButtonElement>('[data-kanban-card="I1009"]')!;
		expect(card.title).toBe(longTitle);
		const cardTitle = card.querySelector("span");
		expect(cardTitle).not.toBeNull();
		expect(cardTitle?.className).toContain("line-clamp-2");
		expect(cardTitle?.textContent).toBe(longTitle);

		const searchWrapper = container.querySelector<HTMLElement>("[data-kanban-search]")?.parentElement;
		expect(searchWrapper?.className).toContain("w-64");
	});

	it(
		"IssueDetailPane shows status badge + assignee + relation context, and ChatHeaderBar keeps API " +
			"model name readable in docked mode",
		async () => {
		const store = new SyncStore();
		const actors: WireActor[] = [
			{ id: "agent1", name: "Leaf Agent", kind: "root", status: "idle", updatedAt: NOW },
			{ id: "worker-1", name: "性能专项线", kind: "worker", status: "running", updatedAt: NOW },
		];
		store.hydrate(makeBootstrap({
			actors,
			openIssues: [
				makeIssue("I1001", "进行中工单", { status: "doing", assigneeId: "worker-1" }),
				makeIssue("I1005", "下游阻塞目标", { status: "doing", assigneeId: "user", ownerSignal: "needs_decision" }),
			],
			issueDeps: [{ id: "dep-1", blockerId: "I1001", blockedId: "I1005", kind: "blocks" }],
		}));

		const fetchImpl = vi.fn(async () => jsonRes({ id: "I1001", title: "进行中工单", status: "doing",
			state: "doing", priority: 1, assigneeId: "worker-1", updatedAt: NOW, body: "正文" })) as unknown as typeof fetch;

		act(() => root.render(<IssueDetailPane issueId="I1001" store={store} cache={new ColdCache()}
			fetchImpl={fetchImpl} />));
		await flushMicrotasks();

		expect(container.querySelector("[data-issue-status-badge]")?.textContent).toBe("待继续");
		expect(container.querySelector("[data-issue-assignee]")?.textContent).toContain("性能专项线");

		const blockBtn = container.querySelector<HTMLButtonElement>('[data-relation-id="I1005"]');
		expect(blockBtn?.textContent).toContain("I1005");
		expect(blockBtn?.textContent).toContain("下游阻塞目标");
		expect(blockBtn?.textContent).toContain("待拍板");

		// Docked ChatHeaderBar strips redundant "API · " prefix in compact mode so model name is readable
		act(() => {
			root.render(
				<ChatHeaderBar
					minimalHeader
					hasContextIssue
					activeDockTab="issue"
					onDockTabChange={() => {}}
					issueTag="#I1001"
					issueTitle="进行中工单"
					title="主对话"
					onCollapseDock={() => {}}
					onOpenSettings={() => {}}
					activeRuntime={{ runtimeMode: "api", runtimeLabel: "API", modelLabel: "claude-opus-4-6",
						displayLabel: "API · claude-opus-4-6", isLocalCli: false }}
				/>,
			);
		});
		const badge = container.querySelector<HTMLButtonElement>("[data-active-runtime-badge]");
		expect(badge?.textContent).toBe("claude-opus-4-6");
		expect(badge?.getAttribute("title")).toContain("API · claude-opus-4-6");
	});

	it(
		"Collapsed InboxRail distinguishes issues by ID, MarkdownView uses direction-neutral preview " +
			"copy, and base.css suppresses double bullets on GFM task lists",
		() => {
		const store = new SyncStore();
		store.hydrate(makeBootstrap({
			openIssues: [
				makeIssue("I1001", "工单 A", { priority: 1, assigneeId: "user", ownerSignal: "needs_decision" }),
				makeIssue("I1003", "工单 B", { priority: 1, assigneeId: "user", ownerSignal: "needs_decision" }),
			],
		}));
		seedOwnerRail(store, {
			pending: [
				makeOwnerRailItem({ id: "I1001", title: "工单 A", priority: 1, attentionKind: "needs_reply", openRequestCount: 1 }),
				makeOwnerRailItem({ id: "I1003", title: "工单 B", priority: 1, attentionKind: "needs_reply", openRequestCount: 1 }),
			],
		});

		act(() => {
			root.render(
				<div>
					<InboxRail selectedIssueId={null} onSelectIssue={() => {}} collapsed store={store} />
					<MarkdownView source={"![[deliver/report.md]]\n\n- [x] SQLite WAL 校验通过\n- [ ] 待完成项"} onRefClick={() => {}} />
				</div>,
			);
		});

		expect(container.querySelectorAll('[data-inbox-strip-item]')).toHaveLength(2);
		expect(container.querySelector('[data-ref-action="open-pane"]')?.textContent).toBe("预览");
		expect(container.querySelector("ul.contains-task-list li.task-list-item input[type='checkbox']")).not.toBeNull();
		const styleEl = mountStylesheet(loadConsoleCss("base.css"));
		try {
			const rules = topLevelStyleRules(styleEl);
			expect(findStyleRule(rules, ".prose ul.contains-task-list")?.style.listStyle || findStyleRule(
				rules, ".prose ul.contains-task-list")?.style.listStyleType).toBe("none");
			expect(findStyleRule(rules, ".prose li.task-list-item")?.style.listStyle || findStyleRule(
				rules, ".prose li.task-list-item")?.style.listStyleType).toBe("none");
		} finally {
			styleEl.remove();
		}
	});

	it(
		"SpendQuotaView uses items-start (no 450px stretched void) and breaks down multi-collaborator " +
			"spend instead of collapsing to single Leaf Agent",
		async () => {
		const store = new SyncStore();
		store.hydrate(makeBootstrap({
			actors: [
				{ id: "agent1", name: "Master", kind: "root", status: "idle", spentCents: 600, updatedAt: NOW },
				{ id: "w1", name: "前端修复线", kind: "worker", status: "exited", spentCents: 900, updatedAt: NOW },
				{ id: "w2", name: "性能压测线", kind: "worker", status: "exited", spentCents: 500, updatedAt: NOW },
			],
		}));
		const fetchImpl = vi.fn(async () => jsonRes({
			window: "24h",
			totalUsd: 20,
			pools: [],
			byActor: store.getActors().map(({ id, spentCents }) => ({ actorId: id, billedCostCents: spentCents })),
			breakdown: [{ id: "root", label: "Master", amountUsd: 20, sharePct: 100 }],
			destinations: [
				{ id: "m1", name: "provider/claude-opus-4-6-long-deployment-20261220", amountUsd: 11, sharePct: 55, runs: 5 },
				{ id: "m2", name: "gpt-5", amountUsd: 9, sharePct: 45, runs: 4 },
			],
		})) as unknown as typeof fetch;

		act(() => root.render(<SpendQuotaView timeWindow="24h" cache={new ColdCache()} store={store}
			fetchImpl={fetchImpl} />));
		await flushMicrotasks();

		const grid = container.querySelector<HTMLElement>("[data-spend-grid]");
		expect(grid?.className).toContain("items-start");
		expect(grid?.className).toContain("auto-fit");
		expect(container.querySelector("[data-spend-billing-summary]")?.className).not.toContain("grid-cols-4");
		expect(container.querySelector("[data-billing-tile] .truncate")).toBeNull();
		expect(grid?.querySelector('[title="provider/claude-opus-4-6-long-deployment-20261220"]')
			?.className).toContain("overflow-wrap:anywhere");
		expect(grid?.className).not.toContain("items-stretch");
		expect(container.querySelector<HTMLElement>("[data-spend-breakdown]")?.className).not.toContain("h-full");

		const rows = [...container.querySelectorAll<HTMLElement>("[data-spend-breakdown-row]")];
		expect(rows).toHaveLength(3);
		expect(container.querySelector('[data-spend-breakdown]')?.textContent).toContain("前端修复线");
		expect(container.querySelector('[data-spend-breakdown]')?.textContent).toContain("性能压测线");
		expect(container.querySelector('[data-spend-breakdown]')?.textContent).toContain("3 位成员");
	});

	it(
		"ResourcesPane falls back to real service CPU when host /proc/stat delta is null, hides idle " +
			"workers from active list, and avoids empty dash spam",
		async () => {
		const m = <T extends number | string>(value: T | null, unit = "") => ({ value, unit, source: "probe",
			window: "instant", limit: null });
		const payload = {
			sampledAt: NOW,
			verdict: { level: "ok", label: "正常", culprit: null },
			blocks: {
				host: {
					hostname: "dev-box", cpuCores: 6, cpuLoad1m: m(1.2, "load"), cpuPct: m(null, "%"),
					ramUsedGb: m(5.5, "GB"), ramPct: m(34.1, "%"), diskUsedGb: m(40, "GB"), diskPct: m(26.8, "%"),
					diskDailyNetGrowthGb: m(0.1, "GB/day"), diskEstDaysRemaining: m(120, "days"), stateDbMb: m(12, "MB"),
				},
				services: { totalRssMb: m(220, "MB"), totalCpuPct: m(13.3, "%"), totalPids: m(4, "pids"), items: [] },
				ci: { mainSha: m("abc"), mainCommitAgeMin: m(5), openWorktrees: m(1), mergesPerHour: m(1), queueDepth: m(0) },
				eventLoop: { gatewayP95Ms: m(5), gatewayMaxMs: m(12), gatewayStallCount: m(0), kernelP95Ms: m(
					4), kernelMaxMs: m(9), kernelStallCount: m(0) },
				projects: {
					activeWorkers: m(3), runningWorkers: m(1),
					items: [
						{ id: "w-run", name: "实时运行线", status: "running", runningDurationSec: m(90, "s"), tokensPerMin: m(
							null), rssMb: m(null, "MB"), cpuPct: m(null, "%") },
						{ id: "w-held", name: "Held", status: "held", runningDurationSec: m(null), tokensPerMin: m(null), rssMb: m(null), cpuPct: m(null) },
						{ id: "w-idle", name: "已空闲成员", status: "idle", runningDurationSec: m(null, "s"), tokensPerMin: m(
							null), rssMb: m(null, "MB"), cpuPct: m(null, "%") },
					],
				},
			},
		};
		const fetchImpl = vi.fn(async () => jsonRes(payload)) as unknown as typeof fetch;

		const store = new SyncStore();
		store.hydrate(makeBootstrap({ actors: [{ id: "w-held", name: "Held", kind: "worker", status: "held", holdReason: "codex_cli_auth_required", updatedAt: NOW }] }));
		act(() => root.render(<ResourcesPane store={store} fetchImpl={fetchImpl} />));
		await flushMicrotasks();

		const hostText = container.querySelector('[data-resources-block="host"]')?.textContent ?? "";
		expect(hostText).toContain("13.3%");
		expect(hostText).toContain("1m 负载 1.2");

		const activeRow = container.querySelector('[data-resource-worker="w-run"]')?.textContent ?? "";
		expect(activeRow).toContain("实时运行线");
		expect(activeRow).toContain("已运行 1 分钟");
		expect(activeRow).not.toContain("内存 —");
		expect(activeRow).not.toContain("处理器 —");

		const idleDetails = container.querySelector<HTMLDetailsElement>("[data-resources-idle-workers]");
		expect(idleDetails).not.toBeNull();
		expect(idleDetails?.open).toBe(false);
		const held = container.querySelector('[data-resource-worker="w-held"]')!;
		expect(held.closest("details")).toBeNull();
		expect(held.textContent).toContain("已搁置");
		expect(held.textContent).toContain("登录状态已过期，需重新登录");
		expect(held.textContent).not.toContain("codex_cli_auth_required");
		expect(container.querySelector("[data-resources-active-badge]")?.textContent).toBe("1 路运行中");
		expect(idleDetails?.querySelector('[data-resource-worker="w-idle"]')).not.toBeNull();
	});

	it(
		"ArtifactsLibraryPage distinguishes 待回复 status, supports 待回复 filter, and omits duplicate issue " +
			"ID/title inside grouped issue cards",
		async () => {
		const store = new SyncStore();
		store.hydrate(makeBootstrap({
			openIssues: [
				makeIssue("I1003", "多工作区预览安全策略", { status: "doing", openRequestCount: 1, ownerSignal: "needs_decision" }),
				makeIssue("I1008", "架构体检报告", { status: "doing" }),
			],
		}));
		const items = [
			{ id: "a1", path: "/tmp/example-workspace/policy-options.md", name: "policy-options.md", label: "policy-options.md",
				kind: "md", issueId: "I1003", issueTitle: "多工作区预览安全策略", issueStatus: "doing", projectId: null,
					updatedAt: NOW - 1_000 },
			{ id: "a2", path: "/tmp/example-workspace/architecture-audit.md", name: "architecture-audit.md",
				label: "architecture-audit.md", kind: "md", issueId: "I1008", issueTitle: "架构体检报告",
					issueStatus: "doing", projectId: null, updatedAt: NOW - 2_000 },
		];
		const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
			if (String(input).startsWith("/api/artifacts")) return jsonRes({ ok: true, items });
			return new Response("# Doc", { status: 200 });
		}) as unknown as typeof fetch;

		act(() => root.render(<ArtifactsLibraryPage cache={new ColdCache()} store={store} fetchImpl={fetchImpl} />));
		await flushMicrotasks();

		const group1003 = container.querySelector('[data-artifacts-issue-group="I1003"]')!;
		expect(group1003.textContent).toContain("待拍板");
		// Grouped item button does NOT repeat issue ID & title
		const itemBtn = group1003.querySelector<HTMLButtonElement>('[data-artifact-library-item="/tmp/example-workspace/policy-options.md"]')!;
		expect(itemBtn.textContent).toContain("policy-options.md");
		expect(itemBtn.textContent).not.toContain("I1003");
		expect(itemBtn.textContent).not.toContain("多工作区预览安全策略");

		// Review scope filter isolates review items only
		act(() => container.querySelector<HTMLButtonElement>('[data-artifacts-scope="pending"]')!.click());
		expect(container.querySelectorAll("[data-artifact-library-item]")).toHaveLength(1);
		expect(container.querySelector('[data-artifact-library-item="/tmp/example-workspace/policy-options.md"]')).not.toBeNull();
	});

	it(
		"late-joining follower tab receives active-turn live snapshot via BroadcastChannel without " +
			"duplicating or dropping subsequent frames",
		async () => {
		const createChannel = createMemoryBus();
		const runningActor: WireActor = { id: "worker-live", name: "执行线", kind: "worker", status: "running", updatedAt: NOW };
		const sources: FakeEventSource[] = [];
		const makeFetch = () => async <T,>(url: string): Promise<T> => {
			if (url === "/api/bootstrap") return makeBootstrap({ actors: [runningActor] }) as T;
			return { epoch: "ep-i3851", minSeq: 1, seq: 10, hasMore: false, actions: [] } as T;
		};

		const store1 = new SyncStore(), live1 = new LiveLaneStore();
		const engine1 = new SyncEngine({
			store: store1, live: live1, cache: new ColdCache(),
			fetchJson: makeFetch(),
			createEventSource: (url) => { const s = new FakeEventSource(url); sources.push(s); return s; },
			createChannel,
		});
		engine1.start();
		await flushMicrotasks();
		expect(sources).toHaveLength(1);
		sources[0]!.onopen?.();

		// Leader receives completed turn (must NOT leak) and then open turn liveSeq=1 ("A")
		sources[0]!.emit("live", JSON.stringify({ actorId: "worker-live", turnId: "t-old", liveSeq: 1,
			kind: "thinking", text: "OLD", ts: NOW - 5_000 }));
		sources[0]!.emit("live", JSON.stringify({ actorId: "worker-live", turnId: "t-old", liveSeq: 2,
			kind: "status", text: "idle", ts: NOW - 4_000 }));
		sources[0]!.emit("live", JSON.stringify({ actorId: "worker-live", turnId: "t-cur", liveSeq: 1,
			kind: "thinking", text: "A", ts: NOW - 1_000 }));
		live1.flushNow();

		// Tab 2 joins mid-turn
		const store2 = new SyncStore(), live2 = new LiveLaneStore();
		const engine2 = new SyncEngine({
			store: store2, live: live2, cache: new ColdCache(),
			fetchJson: makeFetch(),
			createEventSource: (url) => { const s = new FakeEventSource(url); sources.push(s); return s; },
			createChannel,
		});
		engine2.start();
		await flushMicrotasks();

		// Still only 1 shared SSE connection, both tabs are open
		expect(sources).toHaveLength(1);
		expect(store1.getConnectionStatus()).toBe("open");
		expect(store2.getConnectionStatus()).toBe("open");

		// Subsequent frame liveSeq=2 ("B") arrives on leader SSE
		sources[0]!.emit("live", JSON.stringify({ actorId: "worker-live", turnId: "t-cur", liveSeq: 2,
			kind: "thinking", text: "B", ts: NOW }));
		live1.flushNow();
		await vi.waitFor(() => {
			live2.flushNow();
			expect(live2.getActorEvents("worker-live").map(e => e.text)).toEqual(["AB"]);
		});

		const current = live2.getActorEvents("worker-live")[0]!;
		expect(current).toMatchObject({ turnId: "t-cur", liveSeq: 2, meta: { liveSeqStart: 1 } });
		expect(live1.getActorEvents("worker-live").at(-1)).toEqual(current);

		engine2.stop();
		engine1.stop();
	});

	it(
		"LiveLaneStore bounds historical settled actor rings, excludes idle actors from getLiveActors, " +
			"and reactivates restarted actors",
		() => {
		const lane = new LiveLaneStore();
		for (let i = 0; i < 1000; i += 1) {
			const actorId = `actor-${i}`;
			for (let seq = 1; seq <= 10; seq += 1) {
				const ev: LiveEvent = { actorId, turnId: `t-${i}`, liveSeq: seq, kind: "thinking",
					text: `f-${seq}`, ts: NOW + i * 100 + seq };
				lane.push(ev);
			}
			lane.flushNow();
			expect(lane.getLiveActors()).toEqual([actorId]);
			lane.settleActor(actorId, "idle");
			expect(lane.getLiveActors()).toEqual([]);
		}

		expect(lane.getLiveActors()).toEqual([]);
		expect(lane.getTrackedActors()).toHaveLength(48);
		let totalEvents = 0;
		for (const id of lane.getTrackedActors()) totalEvents += lane.getActorEvents(id).length;
		expect(totalEvents).toBeLessThanOrEqual(48 * 12);

		// Restarting a settled actor restores it to getLiveActors()
		lane.push({ actorId: "actor-999", turnId: "t-restart", liveSeq: 1, kind: "thinking", text: "resumed",
			ts: NOW + 999_999 });
		lane.flushNow();
		expect(lane.getLiveActors()).toEqual(["actor-999"]);
	});
});
