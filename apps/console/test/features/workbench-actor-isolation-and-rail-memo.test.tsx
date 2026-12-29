// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BootstrapResponse, WireActor, WireIssueSummary, WireMessage } from "@/core/protocol/types.ts";
import { hasIssueRedDot } from "@/core/state/issue-classify.ts";
import { coldCache } from "@/data/cold-cache.ts";
import { toggleIssueFlag } from "@/data/issue-approval.ts";
import { SyncStore } from "@/data/sync-store.ts";
import { ChatPane } from "@/features/chat/ChatPane.tsx";
import { MessageList } from "@/features/chat/MessageList.tsx";
import { InboxRail, WorkbenchShell } from "@/features/workbench/index.ts";
import { viewMemory } from "@/ui/view-memory.ts";
import { makeBootstrap as makeBootstrapBase, makeIssue as makeIssueBase } from "../helpers/fixtures.ts";

const NOW = Date.UTC(2026, 11, 17, 2, 0, 0);
const CUTOVER = NOW - 60_000;

function makeIssue(overrides: Partial<WireIssueSummary>): WireIssueSummary {
	return makeIssueBase({
		id: "I3703",
		title: "Test issue",
		status: "doing",
		state: "doing",
		priority: 1,
		assigneeId: "user",
		ownerSignal: "notify",
		notifyAt: NOW - 2_000,
		latestUnreadSeq: 0,
		lastReadSeq: 0,
		lastReadAt: 0,
		manualUnread: false,
		updatedAt: NOW - 2_000,
		...overrides,
	});
}

function makeBootstrap(overrides: Partial<BootstrapResponse> = {}): BootstrapResponse {
	return makeBootstrapBase({
		epoch: "ep-d13",
		seq: 100,
		serverTime: NOW,
		actors: [
			{ id: "agent1", name: "Leaf Agent", kind: "root", status: "idle", updatedAt: NOW - 5_000 },
			{ id: "w-1", name: "前端实装", kind: "worker", status: "running", issueId: "I3703", updatedAt: NOW - 1_000 },
			{ id: "w-other", name: "后台巡检", kind: "worker", status: "idle", issueId: "I999", updatedAt: NOW - 3_000 },
		],
		openIssues: [makeIssue({})],
		unreadCutoverAt: CUTOVER,
		...overrides,
	});
}

class MockIntersectionObserver {
	static instances: MockIntersectionObserver[] = [];
	readonly observed = new Set<Element>();
	private readonly cb: IntersectionObserverCallback;

	constructor(cb: IntersectionObserverCallback) {
		this.cb = cb;
		MockIntersectionObserver.instances.push(this);
	}
	observe(el: Element): void { this.observed.add(el); }
	unobserve(el: Element): void { this.observed.delete(el); }
	disconnect(): void { this.observed.clear(); }
	takeRecords(): IntersectionObserverEntry[] { return []; }
	trigger(elements: Element[], isIntersecting = true): void {
		const entries = elements.map((target) => ({
			target,
			isIntersecting,
			intersectionRatio: isIntersecting ? 1 : 0,
		}) as IntersectionObserverEntry);
		this.cb(entries, this as unknown as IntersectionObserver);
	}
}

function setDocumentVisibility(state: DocumentVisibilityState): void {
	Object.defineProperty(document, "visibilityState", {
		configurable: true,
		get: () => state,
	});
}

describe("D13 Regressions: WorkbenchShell actor isolation, InboxRail memoization, and MessageList unread visibility",
	() => {
	let container: HTMLDivElement;
	let root: Root;
	const origIO = globalThis.IntersectionObserver;

	beforeEach(() => {
		viewMemory.overviewIssueId = null;
		viewMemory.inboxTab = "pending";
		viewMemory.scroll.clear();
		localStorage.clear();
		setDocumentVisibility("visible");
		MockIntersectionObserver.instances = [];
		Object.defineProperty(window, "innerWidth", { value: 1440, configurable: true, writable: true });
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(() => {
		setDocumentVisibility("visible");
		globalThis.IntersectionObserver = origIO;
		vi.useRealTimers();
		vi.restoreAllMocks();
		act(() => root.unmount());
		container.remove();
	});

	it(
		"1. WorkbenchShell does not re-render shell subtree on actor telemetry/status ticks while leaf " +
			"trigger & drawer stay reactive",
		async () => {
		const store = new SyncStore();
		store.hydrate(makeBootstrap({}));

		let detailSlotRenders = 0;
		let chatSlotRenders = 0;

		act(() => {
			root.render(
				<WorkbenchShell
					viewportWidth={1440}
					selectedIssueId="I3703"
					store={store}
					issueDetailPanel={(ctx) => {
						detailSlotRenders += 1;
						return (
							<div data-test-detail="">
								{ctx.collaborationTrigger}
							</div>
						);
					}}
					chatPanel={() => {
						chatSlotRenders += 1;
						return <div data-test-chat="" />;
					}}
				/>,
			);
		});

		const initialDetailRenders = detailSlotRenders;
		const initialChatRenders = chatSlotRenders;
		expect(container.querySelector("[data-collaboration-trigger]")?.getAttribute("data-presence")).toBe("running");

		// Fire repeated actor telemetry ticks and status changes across workers & root
		let seq = 101;
		for (let i = 0; i < 6; i++) {
			act(() => {
				store.applyAction({
					seq: seq++,
					op: "upsert",
					entityType: "actor",
					entityId: "w-1",
					payload: {
						id: "w-1",
						name: "前端实装",
						kind: "worker",
						status: "running",
						issueId: "I3703",
						updatedAt: NOW + i * 1_000,
						meta: { statusLine: `step ${i}` },
					} as WireActor,
				});
			});
		}

		// Transition w-1 from running -> waiting -> leaf trigger updates, shell slots MUST NOT re-render!
		vi.useFakeTimers();
		act(() => {
			store.applyAction({
				seq: seq++,
				op: "upsert",
				entityType: "actor",
				entityId: "w-1",
				payload: {
					id: "w-1",
					name: "前端实装",
					kind: "worker",
					status: "waiting",
					issueId: "I3703",
					updatedAt: NOW + 10_000,
				},
			});
		});
		act(() => vi.advanceTimersByTime(250));

		expect(detailSlotRenders).toBe(initialDetailRenders);
		expect(chatSlotRenders).toBe(initialChatRenders);
		expect(container.querySelector("[data-collaboration-trigger]")?.getAttribute("data-presence")).toBe("waiting");

		// Opening the drawer shows live collaborators and stays subscribed only while open
		await act(async () => {
			container.querySelector<HTMLButtonElement>("[data-collaboration-trigger]")!.click();
			await import("@/features/workbench/WorkbenchCollaborationDrawer.tsx");
		});
		expect(container.querySelector("[data-collaboration-drawer]")).not.toBeNull();
		expect(container.querySelector('[data-collaborator-row="w-1"]')?.textContent).toContain("等待确认");

		// Actor update while drawer is open reflects in drawer without re-rendering WorkbenchShell slots
		const detailRendersAfterOpen = detailSlotRenders;
		const chatRendersAfterOpen = chatSlotRenders;
		act(() => {
			store.applyAction({
				seq: seq++,
				op: "upsert",
				entityType: "actor",
				entityId: "w-1",
				payload: {
					id: "w-1",
					name: "前端实装",
					kind: "worker",
					status: "running",
					issueId: "I3703",
					updatedAt: NOW + 12_000,
				},
			});
		});
		expect(detailSlotRenders).toBe(detailRendersAfterOpen);
		expect(chatSlotRenders).toBe(chatRendersAfterOpen);
		expect(container.querySelector('[data-collaborator-row="w-1"]')?.textContent).toContain("运行中");
	});

	it(
		"2. SyncStore closedIssues slice stays reference-stable and InboxRail avoids O(N log N) " +
			"re-sorting on unrelated updates",
		() => {
		const openA = makeIssue({ id: "I1", title: "Open P1", priority: 1, ownerSignal: "needs_decision",
			updatedAt: NOW - 5_000 });
		const openB = makeIssue({ id: "I2", title: "Open P0", priority: 0, ownerSignal: "notify",
			latestUnreadSeq: 5, lastReadSeq: 2, updatedAt: NOW - 4_000 });
		const closedA = makeIssue({ id: "I3", title: "Closed old", status: "done", state: "done",
			notifyAt: 0, updatedAt: NOW - 20_000 });
		const closedB = makeIssue({ id: "I4", title: "Closed new", status: "done", state: "done",
			notifyAt: 0, updatedAt: NOW - 1_000 });

		const store = new SyncStore();
		store.hydrate(makeBootstrap({ openIssues: [openA, openB, closedA, closedB] }));

		const initialClosed = store.getClosedIssues();
		expect(initialClosed.map((i) => i.id)).toEqual(["I4", "I3"]);

		act(() => {
			root.render(<InboxRail selectedIssueId={null} onSelectIssue={() => {}} store={store} />);
		});

		const sortSpy = vi.spyOn(Array.prototype, "sort");

		// Unrelated actor telemetry ticks & root actor heartbeats (status unchanged)
		let seq = 101;
		for (let i = 0; i < 5; i++) {
			act(() => {
				store.applyAction({
					seq: seq++,
					op: "upsert",
					entityType: "actor",
					entityId: "agent1",
					payload: { id: "agent1", name: "Leaf Agent", kind: "root", status: "idle", updatedAt: NOW + i * 1_000 },
				});
			});
		}

		// Internal wait update
		act(() => {
			store.applyAction({
				seq: seq++,
				op: "delete",
				entityType: "message",
				entityId: "internal:wait:wait-1",
			});
		});

		// closedIssues snapshot reference is strictly stable across unrelated updates
		expect(store.getClosedIssues()).toBe(initialClosed);

		// Open-issue-only update preserves closedIssues reference
		act(() => {
			store.applyAction({
				seq: seq++,
				op: "upsert",
				entityType: "issue",
				entityId: "I1",
				payload: { ...openA, updatedAt: NOW + 20_000 },
			});
		});
		expect(store.getClosedIssues()).toBe(initialClosed);

		// Now reset sort spy and fire 5 actor telemetry ticks -> InboxRail must not sort at all
		sortSpy.mockClear();
		for (let i = 0; i < 5; i++) {
			act(() => {
				store.applyAction({
					seq: seq++,
					op: "upsert",
					entityType: "actor",
					entityId: "w-1",
					payload: { id: "w-1", name: "前端实装", kind: "worker", status: "running", issueId: "I3703",
						updatedAt: NOW + 30_000 + i * 1_000 },
				});
			});
		}
		// Only SyncStore.recomputeCaches sorts actors (1 sort per actor upsert); InboxRail itself adds 0 issue sorts!
		expect(sortSpy).toHaveBeenCalledTimes(5);

		// Switching between pending and done tabs must NOT re-sort pendingIssues/recentIssues
		sortSpy.mockClear();
		act(() => {
			container.querySelector<HTMLButtonElement>('[data-inbox-tab="done"]')!.click();
		});
		expect(sortSpy).toHaveBeenCalledTimes(0);
		expect([...container.querySelectorAll("[data-inbox-item]")].map((el) => el.getAttribute(
			"data-inbox-item"))).toEqual(["I4", "I3"]);

		act(() => {
			container.querySelector<HTMLButtonElement>('[data-inbox-tab="pending"]')!.click();
		});
		expect(sortSpy).toHaveBeenCalledTimes(0);

		// background root running without pending Owner message stays quiet; once Owner sends an undrained message,
		// mainRunning lights up
		expect(container.querySelector("[data-inbox-main-running]")).toBeNull();
		act(() => {
			store.applyAction({
				seq: seq++,
				op: "upsert",
				entityType: "actor",
				entityId: "agent1",
				payload: { id: "agent1", name: "Leaf Agent", kind: "root", status: "running", issueId: null,
					updatedAt: NOW + 40_000 },
			});
		});
		expect(container.querySelector("[data-inbox-main-running]")).toBeNull();
		act(() => {
			store.applyAction({
				seq: seq++,
				op: "upsert",
				entityType: "message",
				entityId: "inbox:500",
				payload: { id: "inbox:500", seq: 500, threadId: "main", issueId: null, senderId: "user",
					role: "user", text: "帮我检查状态", createdAt: NOW + 40_500, receipt: { deliveredAt: NOW + 40_500 } },
			});
		});
		expect(container.querySelector("[data-inbox-main-running]")).not.toBeNull();
	});

	it("3. MessageList never passively wipes unread replies 250ms after mount/switch or while document is hidden", () => {
		vi.useFakeTimers();
		globalThis.IntersectionObserver = MockIntersectionObserver as unknown as typeof IntersectionObserver;

		const advanced: number[] = [];
		const unreadMsgs: WireMessage[] = [
			{ id: "inbox:10", seq: 10, threadId: "issue:I800", issueId: "I800", senderId: "w-1", role: "agent",
				text: "旧已读 10", createdAt: NOW - 20_000, seenAt: NOW - 15_000 },
			{ id: "inbox:11", seq: 11, threadId: "issue:I800", issueId: "I800", senderId: "w-1", role: "agent",
				text: "未读 11", createdAt: NOW - 10_000, seenAt: null },
			{ id: "inbox:12", seq: 12, threadId: "issue:I800", issueId: "I800", senderId: "w-1", role: "agent",
				text: "未读 12", createdAt: NOW - 5_000, seenAt: null },
		];

		// A. Background tab (document.visibilityState === 'hidden'): IO intersection MUST NOT mark read
		setDocumentVisibility("hidden");
		act(() => {
			root.render(
				<MessageList
					messages={unreadMsgs}
					activeIssueId="I800"
					issueLastReadSeq={10}
					issueLatestUnreadSeq={12}
					unreadCutoverAt={CUTOVER}
					onAdvanceReadSeq={(seq) => advanced.push(seq)}
				/>,
			);
		});
		const row11 = container.querySelector<HTMLElement>("[data-unread-seq='11']")!;
		const row12 = container.querySelector<HTMLElement>("[data-unread-seq='12']")!;
		const io = MockIntersectionObserver.instances[MockIntersectionObserver.instances.length - 1]!;
		act(() => {
			io.trigger([row11, row12], true);
			vi.advanceTimersByTime(1_000);
		});
		expect(advanced).toEqual([]);

		// B. User returns to tab (visibilitychange -> 'visible'): intersecting unread rows now settle & flush
		act(() => {
			setDocumentVisibility("visible");
			document.dispatchEvent(new Event("visibilitychange"));
			vi.advanceTimersByTime(300);
		});
		expect(advanced).toEqual([12]);

		// C. Tab becomes hidden mid-settle (100ms < 250ms): pending timer is cancelled and does not fire in background
		advanced.length = 0;
		act(() => {
			root.render(
				<MessageList
					messages={unreadMsgs}
					activeIssueId="I801"
					issueLastReadSeq={10}
					issueLatestUnreadSeq={12}
					unreadCutoverAt={CUTOVER}
					onAdvanceReadSeq={(seq) => advanced.push(seq)}
				/>,
			);
		});
		const io2 = MockIntersectionObserver.instances[MockIntersectionObserver.instances.length - 1]!;
		const row11b = container.querySelector<HTMLElement>("[data-unread-seq='11']")!;
		act(() => {
			io2.trigger([row11b], true);
			vi.advanceTimersByTime(100);
			setDocumentVisibility("hidden");
			document.dispatchEvent(new Event("visibilitychange"));
			vi.advanceTimersByTime(500);
		});
		expect(advanced).toEqual([]);

		// Returning to visible resumes and flushes seq 11
		act(() => {
			setDocumentVisibility("visible");
			document.dispatchEvent(new Event("visibilitychange"));
			vi.advanceTimersByTime(300);
		});
		expect(advanced).toEqual([11]);
	});

	it(
		"4. MessageList preserves unread replies on old/capped issues until visible + explicitly " +
			"interacted/scrolled to bottom",
		() => {
		vi.useFakeTimers();
		globalThis.IntersectionObserver = MockIntersectionObserver as unknown as typeof IntersectionObserver;

		const readBodies: Array<Record<string, unknown>> = [];
		vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
			if (!String(input).endsWith("/read")) {
				return new Response(JSON.stringify({ ok: true, replies: [] }), { status: 200, headers: {
					"content-type": "application/json" } });
			}
			const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
			readBodies.push(body);
			return new Response(JSON.stringify({ ok: true, ...body, manualUnread: false }), {
				status: 200,
				headers: { "content-type": "application/json" },
			});
		});

		const cappedIssue = makeIssue({
			id: "I810",
			title: "老工单未读回复",
			ownerSignal: "notify",
			latestUnreadSeq: 99,
			lastReadSeq: 10,
		});
		const store = new SyncStore();
		store.hydrate(
			makeBootstrap({
				openIssues: [cappedIssue],
				recentMessages: [
					{ id: "inbox:10", seq: 10, threadId: "issue:I810", issueId: "I810", senderId: "w-1",
						role: "agent", text: "旧已读消息", createdAt: NOW - 20_000, seenAt: NOW - 15_000 },
				],
			}),
		);

		act(() => {
			root.render(<ChatPane selectedIssue={cappedIssue} issueId="I810" store={store} />);
		});

		// Passive wait after mount MUST NOT wipe unread replies
		act(() => {
			vi.advanceTimersByTime(2_000);
		});
		expect(readBodies).toEqual([]);
		expect(store.getIssueById("I810")?.lastReadSeq).toBe(10);
		expect(hasIssueRedDot(store.getIssueById("I810"))).toBe(true);

		// Simulate scrollable thread NOT at bottom: user interacts at top -> STILL must not mark read
		const listRoot = container.querySelector<HTMLElement>("[data-message-list]")!;
		const scroller = container.querySelector<HTMLDivElement>("[data-message-list] .overflow-y-auto")!;
		Object.defineProperty(scroller, "scrollHeight", { configurable: true, value: 1000 });
		Object.defineProperty(scroller, "clientHeight", { configurable: true, value: 400 });
		scroller.scrollTop = 0;

		act(() => {
			listRoot.dispatchEvent(new Event("wheel", { bubbles: true }));
			vi.advanceTimersByTime(500);
		});
		expect(readBodies).toEqual([]);
		expect(store.getIssueById("I810")?.lastReadSeq).toBe(10);

		// User scrolls to bottom while document is hidden -> STILL must not mark read
		setDocumentVisibility("hidden");
		scroller.scrollTop = 580;
		act(() => {
			scroller.dispatchEvent(new Event("scroll"));
			vi.advanceTimersByTime(500);
		});
		expect(readBodies).toEqual([]);
		expect(store.getIssueById("I810")?.lastReadSeq).toBe(10);

		// Document becomes visible at bottom after explicit user interaction -> now reconciles lastReadSeq: 99
		act(() => {
			setDocumentVisibility("visible");
			document.dispatchEvent(new Event("visibilitychange"));
			vi.advanceTimersByTime(300);
		});
		expect(readBodies).toEqual([{ lastReadSeq: 99 }]);
		expect(store.getIssueById("I810")?.lastReadSeq).toBe(99);
		expect(hasIssueRedDot(store.getIssueById("I810"))).toBe(false);
	});

	it(
		"6. P1-1: InboxRail 「已完成」 & 「标记」 lazily load historical done issues, merge/dedupe with live " +
			"closes, and survive hydrate/reconnect",
		async () => {
		coldCache.clear();
		localStorage.clear();
		const seenUrls: string[] = [];
		vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
			const url = String(input);
			seenUrls.push(url);
			if (url.startsWith("/api/issues?state=closed")) {
				return new Response(
					JSON.stringify({
						issues: [
							{ id: "I901", title: "历史已完工单", state: "done", status: "done", priority: 1, updatedAt: NOW - 5_000 },
							{ id: "I902", title: "旧版标题", state: "done", status: "done", priority: 2, updatedAt: NOW - 10_000 },
						],
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				);
			}
			return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } });
		});

		const store = new SyncStore();
		store.hydrate(makeBootstrap({ openIssues: [makeIssue({ id: "I800", title: "进行中工单" })] }));

		act(() => {
			root.render(<InboxRail selectedIssueId="I800" onSelectIssue={() => {}} store={store} />);
		});
		// On default 「待处理」 tab, must NOT fetch historical closed issues on boot
		expect(seenUrls.filter((u) => u.includes("state=closed"))).toHaveLength(0);

		// Switch to 「已完成」 -> fetches /api/issues?state=closed&sort=updated&limit=30 and shows historical closed items
		await act(async () => {
			container.querySelector<HTMLButtonElement>('[data-inbox-tab="done"]')?.click();
			await Promise.resolve();
			await Promise.resolve();
		});
		expect(seenUrls.some((u) => u.startsWith("/api/issues?state=closed&sort=updated&limit=30"))).toBe(true);
		expect(container.querySelector('[data-inbox-item="I901"]')).not.toBeNull();
		expect(container.querySelector('[data-inbox-item="I902"]')).not.toBeNull();

		// Live close overrides duplicate remote I902 with fresher title & adds live I903
		act(() => {
			store.applyBatch([
				{ seq: 101, ts: NOW, entityType: "issue", entityId: "I902", op: "upsert", payload: makeIssue(
					{ id: "I902", title: "实时更新标题", state: "done", status: "done", updatedAt: NOW - 1_000 }) },
				{ seq: 102, ts: NOW, entityType: "issue", entityId: "I903", op: "upsert", payload: makeIssue(
					{ id: "I903", title: "刚刚关闭", state: "done", status: "done", updatedAt: NOW }) },
			]);
		});
		expect(container.querySelectorAll('[data-inbox-item="I902"]')).toHaveLength(1);
		expect(container.querySelector('[data-inbox-title="I902"]')?.textContent).toBe("实时更新标题");
		expect(container.querySelector('[data-inbox-item="I903"]')).not.toBeNull();

		// Simulate SSE reconnect re-hydrate (bootstrap only has openIssues) -> 「已完成」 remains populated
		coldCache.clear();
		await act(async () => {
			store.hydrate(makeBootstrap({ seq: 120, openIssues: [makeIssue({ id: "I800", title: "进行中工单" })] }));
			await Promise.resolve();
			await Promise.resolve();
		});
		expect(container.querySelector('[data-inbox-item="I901"]')).not.toBeNull();

		// Flag historical closed I901 locally and switch to 「标记」 -> historical closed flagged issue is visible
		await act(async () => {
			await toggleIssueFlag("I901", true, { store });
			container.querySelector<HTMLButtonElement>('[data-inbox-tab="flag"]')?.click();
			await Promise.resolve();
			await Promise.resolve();
		});
		expect(container.querySelector('[data-inbox-item="I901"]')).not.toBeNull();
		coldCache.clear();
		localStorage.clear();
	});

	it(
		"7. P1-2 : toggleIssueFlag persists starred via POST /api/issues/:id/read, syncs across " +
			"hydrate/SSE, and unstar overrides stale localStorage",
		async () => {
		localStorage.clear();
		const requests: Array<{ url: string; method: string; body: Record<string, unknown> }> = [];
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
			const url = String(input);
			const method = init?.method ?? "GET";
			const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
			requests.push({ url, method, body });
			return new Response(JSON.stringify({ ok: true, seq: 100 + requests.length, starred: body.starred === true }), {
				status: 200,
				headers: { "content-type": "application/json" },
			});
		});
		const store = new SyncStore();
		const open = makeIssue({ id: "I950", title: "需要标星的工单" });
		store.hydrate(makeBootstrap({ openIssues: [open] }));

		await toggleIssueFlag("I950", true, { store });
		expect(fetchSpy).toHaveBeenCalledTimes(1);
		expect(requests[0]).toEqual({ url: "/api/issues/I950/read", method: "POST", body: { starred: true } });
		expect(store.getIssueById("I950")?.flagged).toBe(true);

		// Cross-device hydrate with empty localStorage still picks up server `starred: true`
		localStorage.clear();
		const freshStore = new SyncStore();
		freshStore.hydrate(makeBootstrap({ seq: 70, openIssues: [{ ...makeIssue({ id: "I950",
			title: "刷新后工单" }), starred: true } as WireIssueSummary] }));
		expect(freshStore.getIssueById("I950")?.flagged).toBe(true);

		// SSE upsert with server `starred: false` overrides stale localStorage entry
		localStorage.setItem("leaf.pref.flaggedIssues", JSON.stringify(["I950"]));
		freshStore.applyBatch([
			{ seq: 101, ts: NOW, entityType: "issue", entityId: "I950", op: "upsert", payload: { ...makeIssue(
				{ id: "I950", title: "SSE 取消星标", updatedAt: NOW + 500 }), starred: false } as WireIssueSummary },
		]);
		expect(freshStore.getIssueById("I950")?.flagged).toBe(false);

		// Unflag posts `{ starred: false }` and clears store + localStorage
		await toggleIssueFlag("I950", false, { store: freshStore });
		expect(requests.at(-1)).toEqual({ url: "/api/issues/I950/read", method: "POST", body: { starred: false } });
		expect(freshStore.getIssueById("I950")?.flagged).toBe(false);
		expect(localStorage.getItem("leaf.pref.flaggedIssues")).toBeNull();

		const afterUnflagStore = new SyncStore();
		afterUnflagStore.hydrate(makeBootstrap({ seq: 80, openIssues: [{ ...makeIssue({ id: "I950",
			title: "取消标记后刷新" }), starred: false } as WireIssueSummary] }));
		expect(afterUnflagStore.getIssueById("I950")?.flagged).toBe(false);
	});

	it("8. Main chat seen cursor syncs across ChatPane & InboxRail and stays gated by document.visibilityState", () => {
		localStorage.clear();
		viewMemory.mainChatSeenAt = 0;
		viewMemory.mainChatSeenSeq = 0;

		const store = new SyncStore();
		const issue = makeIssue({ id: "I960", title: "当前打开工单" });
		const mainMsg: WireMessage = {
			id: "inbox:96",
			seq: 96,
			threadId: "main",
			issueId: null,
			senderId: "agent1",
			senderName: "Leaf Agent",
			role: "assistant",
			text: "主对话最新回复",
			createdAt: NOW - 1_000,
		};
		store.hydrate(makeBootstrap({ openIssues: [issue], recentMessages: [mainMsg] }));

		// Background tab: mounting ChatPane on 主对话 (docked main view) MUST NOT mark main chat read
		setDocumentVisibility("hidden");
		act(() => {
			root.render(
				<div>
					<InboxRail selectedIssueId="I960" onSelectIssue={() => {}} store={store} />
					<ChatPane selectedIssue={null} issueId={null} store={store} />
				</div>,
			);
		});
		expect(container.querySelector("[data-inbox-main-unread]")).not.toBeNull();
		expect(localStorage.getItem("leaf.mainChatSeen.v1")).toBeNull();

		// Tab becomes visible -> ChatPane advances mainChatSeen and InboxRail immediately clears its 主对话 red dot
		act(() => {
			setDocumentVisibility("visible");
			document.dispatchEvent(new Event("visibilitychange"));
		});
		expect(container.querySelector("[data-inbox-main-unread]")).toBeNull();
		expect(localStorage.getItem("leaf.mainChatSeen.v1")).toContain('"seq":96');
	});
});
