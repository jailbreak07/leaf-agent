// @vitest-environment jsdom
import type { BootstrapResponse, WireArtifactTab, WireIssueSummary, WireMessage } from "@/core/protocol/types.ts";
import { HOME_LOCATION, parseAppLocation } from "@/core/state/app-route.ts";
import { isDeliverableTabNew } from "@/core/state/issue-artifacts.ts";
import { coldCache, ColdCache } from "@/data/cold-cache.ts";
import { LiveLaneStore } from "@/data/live-lane.ts";
import { SyncEngine } from "@/data/sync-engine.ts";
import { SyncStore } from "@/data/sync-store.ts";
import { makeOwnerRailItem, seedOwnerRail } from "../helpers/owner-rail.ts";
import { ArtifactsLibraryPage } from "@/features/artifacts/ArtifactsLibraryPage.tsx";
import { ArtifactsPane } from "@/features/artifacts/ArtifactsPane.tsx";
import { MessageList } from "@/features/chat/MessageList.tsx";
import { ResourcesPane } from "@/features/monitor/ResourcesPane.tsx";
import { CommandPalette } from "@/features/settings/CommandPalette.tsx";
import { SpendQuotaView } from "@/features/settings/SpendQuotaView.tsx";
import { InboxRail, WorkbenchShell } from "@/features/workbench/index.ts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeEventSource, jsonRes } from "../helpers/fixtures.ts";
import { flushMicrotasks, setInputValue } from "../helpers/dom.ts";

class FakeChannelHub {
	private peers = new Set<FakeBroadcastChannel>();
	create = (_name: string) => {
		const ch = new FakeBroadcastChannel(this);
		this.peers.add(ch);
		return ch;
	};
	broadcast(sender: FakeBroadcastChannel, data: unknown): void {
		for (const peer of [...this.peers]) {
			if (peer !== sender) peer.deliver(data);
		}
	}
	remove(ch: FakeBroadcastChannel): void { this.peers.delete(ch); }
}

class FakeBroadcastChannel {
	private listeners = new Set<(ev: { data: unknown }) => void>();
	constructor(private readonly hub: FakeChannelHub) {}
	postMessage(message: unknown): void { this.hub.broadcast(this, message); }
	addEventListener(_type: "message", listener: (ev: { data: unknown }) => void): void { this.listeners.add(listener); }
	removeEventListener(_type: "message", listener: (ev: { data: unknown }) => void): void {
		this.listeners.delete(listener); }
	deliver(data: unknown): void { for (const fn of [...this.listeners]) fn({ data }); }
	close(): void { this.listeners.clear(); this.hub.remove(this); }
}

function makeBootstrap(overrides: Partial<BootstrapResponse> = {}): BootstrapResponse {
	return {
		epoch: "ep-ux", minSeq: 1, seq: 10, serverTime: Date.now(), build: "test",
		actors: [{ id: "agent1", name: "Leaf Agent", kind: "root", status: "idle", updatedAt: Date.now() }],
		openIssues: [], issueDeps: [], recentMessages: [], unreadRepliesCount: 0,
		...overrides,
	};
}

function makeIssue(id: string, title: string, overrides: Partial<WireIssueSummary> = {}): WireIssueSummary {
	return { id, title, state: "open", status: "doing", priority: 1, updatedAt: Date.now(),
		hasArtifacts: false, artifactCount: 0, sources: [], ...overrides };
}

const metric = <T extends number | string>(value: T | null, unit: string) => ({ value, unit,
	source: "probe", window: "instant", limit: null });

function makeResourcesFixture(overrides?: {
	hostname?: string;
	verdict?: { level: "ok" | "busy" | "lagging"; label: "正常" | "偏忙" | "卡顿"; culprit: string | null };
	workers?: Array<{ id: string; name: string; status: string }>;
}) {
	return {
		sampledAt: Date.now(),
		verdict: overrides?.verdict ?? { level: "ok" as const, label: "正常" as const, culprit: null },
		blocks: {
			host: {
				hostname: overrides?.hostname ?? "host-1", cpuCores: 8,
				cpuLoad1m: metric(1.0, "load"), cpuPct: metric(20, "%"), ramUsedGb: metric(4, "GB"), ramPct: metric(25, "%"),
				diskUsedGb: metric(50, "GB"), diskPct: metric(25, "%"), diskDailyNetGrowthGb: metric(0.1, "GB/day"),
				diskEstDaysRemaining: metric(100, "days"), stateDbMb: metric(10, "MB"),
			},
			services: { totalRssMb: metric(100, "MB"), totalCpuPct: metric(5, "%"), totalPids: metric(2, "pids"), items: [] },
			ci: { mainSha: metric("abc1234", "sha"), mainCommitAgeMin: metric(5, "min"), openWorktrees: metric(
				1, "worktrees"), mergesPerHour: metric(1, "merges/hr"), queueDepth: metric(0, "items") },
			eventLoop: { gatewayP95Ms: metric(5, "ms"), gatewayMaxMs: metric(10, "ms"), gatewayStallCount: metric(
				0, "stalls"), kernelP95Ms: metric(4, "ms"), kernelMaxMs: metric(9, "ms"), kernelStallCount: metric(0, "stalls") },
			projects: {
				activeWorkers: metric((overrides?.workers ?? []).length, "workers"),
				runningWorkers: metric((overrides?.workers ?? []).filter((w) => w.status === "running").length, "workers"),
				items: (overrides?.workers ?? []).map((w) => ({
					id: w.id, name: w.name, kind: "worker", projectId: "p1", status: w.status,
					runningDurationSec: metric(60, "s"), tokensPerMin: metric(100, "tok/min"), rssMb: metric(
						128, "MB"), cpuPct: metric(10, "%"),
				})),
			},
		},
	};
}

describe("Console UX regressions", () => {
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
		act(() => { root.unmount(); });
		container.remove();
		coldCache.clear();
		vi.restoreAllMocks();
	});

	it(
		"follower resync takes over and restores live open state instead of reverting to leader's stale reconnecting status",
		async () => {
		const hub = new FakeChannelHub();
		const leaderStore = new SyncStore();
		const followerStore = new SyncStore();
		const leaderSources: FakeEventSource[] = [];
		const followerSources: FakeEventSource[] = [];

		const leader = new SyncEngine({
			store: leaderStore,
			live: new LiveLaneStore(),
			cache: new ColdCache(),
			baseBackoffMs: 60_000,
			maxBackoffMs: 60_000,
			heartbeatTimeoutMs: 60_000,
			leaderHeartbeatMs: 60_000,
			leaderTimeoutMs: 60_000,
			createChannel: hub.create,
			fetchJson: async <T,>() => makeBootstrap() as T,
			createEventSource: (url) => { const es = new FakeEventSource(url); leaderSources.push(es); return es; },
		});
		const follower = new SyncEngine({
			store: followerStore,
			live: new LiveLaneStore(),
			cache: new ColdCache(),
			baseBackoffMs: 60_000,
			maxBackoffMs: 60_000,
			heartbeatTimeoutMs: 60_000,
			leaderHeartbeatMs: 60_000,
			leaderTimeoutMs: 60_000,
			createChannel: hub.create,
			fetchJson: async <T,>() => makeBootstrap() as T,
			createEventSource: (url) => { const es = new FakeEventSource(url); followerSources.push(es); return es; },
		});

		leader.start();
		await vi.waitFor(() => expect(leaderSources.length).toBe(1));
		leaderSources[0]!.onopen?.();
		expect(leaderStore.getConnectionStatus()).toBe("open");

		follower.start();
		await vi.waitFor(() => expect(followerStore.getConnectionStatus()).toBe("open"));
		expect(followerSources.length).toBe(0);

		// When leader is healthy & open, follower.resync() keeps single SSE and stays open
		await follower.resync();
		expect(followerStore.getConnectionStatus()).toBe("open");
		expect(followerSources.length).toBe(0);

		// Simulate server outage on leader (60s backoff) -> both tabs become reconnecting
		leaderSources[0]!.onerror?.();
		expect(leaderStore.getConnectionStatus()).toBe("reconnecting");
		expect(followerStore.getConnectionStatus()).toBe("reconnecting");

		// Server recovers: user clicks 「立即重连」 on follower tab -> follower must NOT stay stuck in reconnecting
		await follower.resync();
		expect(followerSources.length).toBe(1);
		expect(followerStore.getConnectionStatus()).not.toBe("reconnecting");

		// New SSE stream opens on follower -> both tabs become open
		followerSources[0]!.onopen?.();
		expect(followerStore.getConnectionStatus()).toBe("open");
		expect(leaderStore.getConnectionStatus()).toBe("open");

		leader.stop();
		follower.stop();
	});

	it(
		"renders disconnect banner + reconnect action on desktop non-chat stages, collapsed chat dock, " +
			"and mobile home (plus mobile home search button)",
		() => {
		const store = new SyncStore();
		store.hydrate(makeBootstrap({ openIssues: [makeIssue("I1", "测试工单")] }));
		store.setConnectionStatus("reconnecting");

		// 1. Desktop non-chat stage (/board, /artifacts, /settings, /resources)
		act(() => {
			root.render(
				<WorkbenchShell
					viewportWidth={1440}
					activeNav="board"
					stageContent={<div data-mock-board="">Board</div>}
					store={store}
				/>,
			);
		});
		expect(container.querySelector("[data-offline-banner]")).not.toBeNull();
		expect(container.querySelector("[data-offline-reconnect]")?.textContent).toContain("立即重连");

		// 2. Desktop /issue/I1 when right chat dock is collapsed
		act(() => {
			root.render(
				<WorkbenchShell
					viewportWidth={1440}
					selectedIssueId="I1"
					issueDetailPanel={<div>Issue Detail</div>}
					chatPanel={(ctx) => (
						<button type="button" data-collapse-test="" onClick={ctx.onCollapseDock}>collapse</button>
					)}
					store={store}
				/>,
			);
		});
		const banner = container.querySelector("[data-offline-banner]");
		expect(banner?.nextElementSibling).toBe(container.querySelector("[data-workbench-shell]"));
		act(() => {
			container.querySelector<HTMLButtonElement>("[data-collapse-test]")?.click();
		});
		expect(container.querySelector("[data-offline-banner]")).not.toBeNull();
		expect(container.querySelector("[data-offline-banner]")).toBe(banner);
		expect(container.querySelector("[data-offline-reconnect]")).not.toBeNull();

		// 3. Mobile home (InboxRail mobileRoot): offline banner + direct search button
		const onOpenSearch = vi.fn();
		act(() => {
			store.setConnectionStatus("offline");
			root.render(
				<WorkbenchShell viewportWidth={390} compactPane="inbox" onOpenSearch={onOpenSearch} store={store} />,
			);
		});
		expect(container.querySelector("[data-offline-banner]")).not.toBeNull();
		expect(container.querySelector("[data-offline-reconnect]")?.textContent).toContain("立即重连");
		const mobileSearchBtn = container.querySelector<HTMLButtonElement>("[data-rail-search]");
		expect(mobileSearchBtn).not.toBeNull();
		act(() => { mobileSearchBtn!.click(); });
		expect(onOpenSearch).toHaveBeenCalledTimes(1);
	});

	it("shared minute clock refreshes relative time and day separators across time and visibilitychange", () => {
		vi.useFakeTimers();
		// Local 2026-12-19 23:59:30 so advancing 2 minutes crosses midnight into next day
		const base = new Date(2026, 11, 19, 23, 59, 30).getTime();
		vi.setSystemTime(base);

		const store = new SyncStore();
		store.hydrate(makeBootstrap({
			openIssues: [makeIssue("I4063", "时钟测试", { updatedAt: base - 10_000, ownerSignal: "notify",
				latestUnreadSeq: 2, lastReadSeq: 1 })],
		}));
		seedOwnerRail(store, {
			pending: [makeOwnerRailItem({ id: "I4063", title: "时钟测试", attentionKind: "unread", isUnread: true,
				latestVisibleSeq: 2, lastReadSeq: 1, lastActivityAt: base - 10_000 })],
		});
		const msg: WireMessage = {
			id: "m1", role: "assistant", text: "你好", createdAt: base - 10_000, threadId: "main",
		};

		act(() => {
			root.render(
				<div>
					<InboxRail selectedIssueId={null} onSelectIssue={() => {}} store={store} />
					<MessageList messages={[msg]} store={store} liveLane={new LiveLaneStore()} />
				</div>,
			);
		});
		expect(container.textContent).toContain("刚刚");
		expect(container.textContent).toContain("今天");

		// Advance 2 minutes across midnight -> relative time becomes "2 分钟前" and day divider becomes "昨天"
		act(() => { vi.advanceTimersByTime(120_000); });
		expect(container.textContent).toContain("2 分钟前");
		expect(container.textContent).toContain("昨天");

		// System clock jumps +3 minutes while tab returns visible -> visibilitychange immediately updates
		vi.setSystemTime(base + 5 * 60_000);
		act(() => { document.dispatchEvent(new Event("visibilitychange")); });
		expect(container.textContent).toContain("5 分钟前");
	});

	it("clears deliverable 「新」 badge on default auto-open, keyboard tab switch, and /artifacts URL direct open",
		async () => {
		const NOW = Date.UTC(2026, 11, 19, 10, 0, 0);
		const CUTOVER = NOW - 60_000;
		const readBodies: Array<Record<string, unknown>> = [];
		const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			if (url.includes("/read")) {
				const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
				readBodies.push(body);
				return jsonRes({ ok: true, tabSeenAt: body.tabSeen ?? {} });
			}
			if (url.includes("/api/artifacts")) {
				return jsonRes({
					items: [{
						id: "art-direct", path: "deliverables/I4063/direct.md", name: "direct.md", label: "direct.md",
						kind: "md", issueId: "I4063", issueTitle: "直达交付物", issueStatus: "doing", projectId: null, updatedAt: NOW - 1_000,
					}],
				});
			}
			return new Response("# Content", { status: 200, headers: { "content-type": "text/markdown" } });
		}) as unknown as typeof fetch;

		// 1. Default first tab auto-opened as new -> clears without any click
		const tabFirstNew: WireArtifactTab = { id: "t-first", kind: "md", label: "first.md",
			path: "deliverables/I4063/first.md", updatedAt: NOW - 2_000 };
		const tabSecondNew: WireArtifactTab = { id: "t-second", kind: "md", label: "second.md",
			path: "deliverables/I4063/second.md", updatedAt: NOW - 1_500 };
		const store = new SyncStore();
		const issue = makeIssue("I4063", "交付物角标测试", {
			hasArtifacts: true, artifactCount: 2, artifactTabs: [tabFirstNew, tabSecondNew], tabSeenAt: {},
		});
		store.hydrate(makeBootstrap({ openIssues: [issue], unreadCutoverAt: CUTOVER }));

		act(() => {
			root.render(<ArtifactsPane issue={issue} issueId="I4063" tabs={[tabFirstNew, tabSecondNew]}
				store={store} cache={new ColdCache()} fetchImpl={fetchImpl} />);
		});
		await flushMicrotasks();
		expect(readBodies).toEqual([{ tabSeen: { "deliverables/I4063/first.md": tabFirstNew.updatedAt } }]);
		expect(container.querySelector("[data-artifact-tab-new='t-first']")).toBeNull();
		expect(container.querySelector("[data-artifact-tab-new='t-second']")?.textContent?.trim()).toBe("新");

		// 2. Keyboard ArrowRight switch -> marks t-second seen and clears its 「新」 badge
		const tablist = container.querySelector<HTMLElement>('[role="tablist"]')!;
		act(() => {
			tablist.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
		});
		await flushMicrotasks();
		expect(readBodies).toHaveLength(2);
		expect(readBodies[1]).toEqual({ tabSeen: { "deliverables/I4063/second.md": tabSecondNew.updatedAt } });
		expect(container.querySelector("[data-artifact-tab-new='t-second']")).toBeNull();

		// 3. URL direct open via ArtifactsLibraryPage (/artifacts?path=...) -> marks direct.md seen in store
		const directTab: WireArtifactTab = { id: "art-direct", kind: "md", label: "direct.md",
			path: "deliverables/I4063/direct.md", updatedAt: NOW - 1_000 };
		expect(isDeliverableTabNew(directTab, store.getIssueById("I4063")?.tabSeenAt, CUTOVER)).toBe(true);
		act(() => {
			root.render(
				<ArtifactsLibraryPage
					selectedPath="deliverables/I4063/direct.md"
					store={store}
					cache={new ColdCache()}
					fetchImpl={fetchImpl}
				/>,
			);
		});
		await flushMicrotasks();
		expect(readBodies.some((b) => (b.tabSeen as Record<string, number> |
			 undefined)?.["deliverables/I4063/direct.md"] === NOW - 1_000)).toBe(true);
		expect(isDeliverableTabNew(directTab, store.getIssueById("I4063")?.tabSeenAt, CUTOVER)).toBe(false);
	});

	it("SpendQuotaView clears stale window data on switch/error and keeps manual refresh cache-bypass one-shot",
		async () => {
		const cache = new ColdCache();
		const store = new SyncStore();
		store.hydrate(makeBootstrap());

		let resolve30d: ((res: Response) => void) | null = null;
		let reject30d: ((err: Error) => void) | null = null;
		const callsByWin: Record<string, number> = { "24h": 0, "7d": 0, "30d": 0 };

		const fetchImpl = vi.fn((input: RequestInfo | URL) => {
			const url = String(input);
			const win = new URL(url, "http://localhost").searchParams.get("window") ?? "24h";
			callsByWin[win] = (callsByWin[win] ?? 0) + 1;
			if (win === "24h") {
				const total = callsByWin["24h"] === 1 ? 12.34 : 15.0;
				return Promise.resolve(jsonRes({ window: "24h", totalUsd: total, pools: [], breakdown: [], destinations: [] }));
			}
			if (win === "7d") {
				return Promise.resolve(jsonRes({ window: "7d", totalUsd: 88.5, pools: [], breakdown: [], destinations: [] }));
			}
			return new Promise<Response>((resolve, reject) => { resolve30d = resolve; reject30d = reject; });
		}) as unknown as typeof fetch;

		const renderWin = (win: "24h" | "7d" | "30d") => {
			act(() => { root.render(<SpendQuotaView timeWindow={win} cache={cache} store={store} fetchImpl={fetchImpl} />); });
		};

		// Load 24h -> $12.34
		renderWin("24h");
		await flushMicrotasks();
		expect(container.querySelector("[data-spend-total]")?.textContent).toBe("$12.34");
		expect(callsByWin["24h"]).toBe(1);

		// Switch to 30d while pending -> must NOT show 24h's $12.34 under 30d heading
		renderWin("30d");
		expect(container.textContent).toContain("近 30 天");
		expect(container.querySelector("[data-spend-total]")?.textContent).toBe("--");
		expect(container.textContent).not.toContain("$12.34");

		// 30d request fails -> still must NOT show $12.34
		reject30d!(new Error("500 spend backend error"));
		await flushMicrotasks();
		expect(container.querySelector('[role="alert"]')?.textContent).toContain("加载额度与花费失败");
		expect(container.querySelector("[data-spend-total]")?.textContent).toBe("--");
		expect(container.textContent).not.toContain("$12.34");
		void resolve30d;

		// Switch back to 24h (cache hit -> still 1 call), click manual refresh -> 2nd call ($15.00)
		renderWin("24h");
		await flushMicrotasks();
		expect(callsByWin["24h"]).toBe(1);
		expect(container.querySelector("[data-spend-total]")?.textContent).toBe("$12.34");

		act(() => { container.querySelector<HTMLButtonElement>("[data-monitor-refresh]")?.click(); });
		await flushMicrotasks();
		expect(callsByWin["24h"]).toBe(2);
		expect(container.querySelector("[data-spend-total]")?.textContent).toBe("$15.00");

		// Subsequent window switches MUST reuse cache (bypass was one-shot)
		renderWin("7d");
		await flushMicrotasks();
		expect(callsByWin["7d"]).toBe(1);
		expect(container.querySelector("[data-spend-total]")?.textContent).toBe("$88.50");

		renderWin("24h");
		await flushMicrotasks();
		expect(callsByWin["24h"]).toBe(2);
		expect(container.querySelector("[data-spend-total]")?.textContent).toBe("$15.00");

		renderWin("7d");
		await flushMicrotasks();
		expect(callsByWin["7d"]).toBe(1);
	});

	it(
		"ResourcesPane reconciles stoppedIds on refresh, tracks concurrent stoppingIds, and guards against stale poll races",
		async () => {
		const stopResolvers = new Map<string, () => void>();
		const resourceResolvers: Array<(res: Response) => void> = [];
		let phase = 0;

		const fetchImpl = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			if (url.includes("/stop") && init?.method === "POST") {
				const actorId = decodeURIComponent(url.split("/api/agents/")[1]!.split("/stop")[0]!);
				return new Promise<Response>((resolve) => {
					stopResolvers.set(actorId, () => resolve(jsonRes({ ok: true })));
				});
			}
			phase += 1;
			if (phase === 1) {
				return Promise.resolve(jsonRes(makeResourcesFixture({
					hostname: "host-init",
					workers: [{ id: "w-1", name: "Worker 1", status: "running" }, { id: "w-2", name: "Worker 2", status: "running" }],
				})));
			}
			// Manual refreshes #2, #3, #4 controlled manually
			return new Promise<Response>((resolve) => { resourceResolvers.push(resolve); });
		}) as unknown as typeof fetch;

		act(() => { root.render(<ResourcesPane fetchImpl={fetchImpl} />); });
		await flushMicrotasks();
		expect(container.querySelector('[data-stop-worker="w-1"]')).not.toBeNull();
		expect(container.querySelector('[data-stop-worker="w-2"]')).not.toBeNull();

		// 1. Concurrent stops on w-1 and w-2 stay independent
		act(() => {
			container.querySelector<HTMLButtonElement>('[data-stop-worker="w-1"]')?.click();
			container.querySelector<HTMLButtonElement>('[data-stop-worker="w-2"]')?.click();
		});
		expect(container.querySelector<HTMLButtonElement>('[data-stop-worker="w-1"]')?.disabled).toBe(true);
		expect(container.querySelector<HTMLButtonElement>('[data-stop-worker="w-2"]')?.disabled).toBe(true);

		// Resolve w-1 first -> w-2 MUST remain in stopping/disabled state
		stopResolvers.get("w-1")!();
		await flushMicrotasks();
		expect(container.querySelector('[data-stop-worker="w-1"]')).toBeNull();
		expect(container.querySelector<HTMLButtonElement>('[data-stop-worker="w-2"]')?.disabled).toBe(true);

		// Resolve w-2 -> stop button hidden optimistically
		stopResolvers.get("w-2")!();
		await flushMicrotasks();
		expect(container.querySelector('[data-stop-worker="w-2"]')).toBeNull();

		// 2. Fresh snapshot reports w-2 restarted as running -> reconciled & stoppable again!
		act(() => { container.querySelector<HTMLButtonElement>("[data-resources-refresh]")?.click(); });
		expect(resourceResolvers).toHaveLength(1);
		resourceResolvers[0]!(jsonRes(makeResourcesFixture({
			hostname: "host-restarted",
			workers: [{ id: "w-2", name: "Worker 2", status: "running" }],
		})));
		await flushMicrotasks();
		expect(container.querySelector('[data-stop-worker="w-2"]')).not.toBeNull();

		// 3. Slow poll #3 superseded by newer visibilitychange refresh #4 -> stale #3 must NOT overwrite #4
		act(() => { container.querySelector<HTMLButtonElement>("[data-resources-refresh]")?.click(); });
		act(() => { document.dispatchEvent(new Event("visibilitychange")); });
		expect(resourceResolvers).toHaveLength(3);

		// Newer #4 resolves first
		resourceResolvers[2]!(jsonRes(makeResourcesFixture({
			hostname: "host-fresh",
			verdict: { level: "ok", label: "正常", culprit: null },
		})));
		await flushMicrotasks();
		expect(container.textContent).toContain("host-fresh");

		// Older #3 resolves late -> ignored
		resourceResolvers[1]!(jsonRes(makeResourcesFixture({
			hostname: "host-stale",
			verdict: { level: "lagging", label: "卡顿", culprit: "stale poll" },
		})));
		await flushMicrotasks();
		expect(container.textContent).toContain("host-fresh");
		expect(container.textContent).not.toContain("host-stale");
	});

	it(
		"parseAppLocation splits embedded ?query in pathname so Cmd+K artifact selection navigates to /" +
			"artifacts instead of home",
		async () => {
		expect(parseAppLocation("/artifacts?path=deliverables%2FI4090%2Freport.md")).toEqual({
			location: { ...HOME_LOCATION, tab: "artifacts", artifactPath: "deliverables/I4090/report.md" },
			canonical: null,
		});
		expect(parseAppLocation("/chat/agent2?issue=I4090")).toEqual({
			location: { ...HOME_LOCATION, tab: "chat", actorId: "agent2", chatIssueId: "I4090" },
			canonical: null,
		});
		expect(parseAppLocation("/settings?window=7d")).toEqual({
			location: { ...HOME_LOCATION, tab: "settings", spendWindow: "7d" },
			canonical: null,
		});

		// End-to-end with CommandPalette -> App's onNavigate(path) => parseAppLocation(path).location
		const store = new SyncStore();
		store.hydrate(makeBootstrap());
		const navigated: ReturnType<typeof parseAppLocation>["location"][] = [];
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
			if (String(input).includes("/api/artifacts")) {
				return jsonRes({
					items: [{ id: "a1", path: "deliverables/I4090/spec.html", name: "spec.html", label: "Spec Report",
						kind: "html", issueId: "I4090", issueTitle: "Cmd+K 路由" }],
				});
			}
			return jsonRes({ ok: true, issues: [] });
		});

		act(() => {
			root.render(
				<CommandPalette
					open
					onClose={() => {}}
					onNavigate={(path) => navigated.push(parseAppLocation(path).location)}
					store={store}
				/>,
			);
		});
		await flushMicrotasks();

		act(() => setInputValue(document.querySelector<HTMLInputElement>('input[role="combobox"]')!, "spec.html"));
		const artOpt = document.body.querySelector<HTMLElement>('[data-command-item="artifact:a1"]');
		expect(artOpt).not.toBeNull();
		act(() => { artOpt!.click(); });
		expect(navigated).toEqual([{ ...HOME_LOCATION, tab: "artifacts", artifactPath: "deliverables/I4090/spec.html",
			artifactIssueId: "I4090" }]);
		fetchSpy.mockRestore();
	});
});
