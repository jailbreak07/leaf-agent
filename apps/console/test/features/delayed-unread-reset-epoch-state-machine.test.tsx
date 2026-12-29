// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	ApiError,
	type BootstrapResponse,
	type WireIssueSummary,
	type WireMessage,
} from "@/core/protocol/types.ts";
import { hasIssueRedDot } from "@/core/state/issue-classify.ts";
import { ColdCache } from "@/data/cold-cache.ts";
import { markIssueRead } from "@/data/issue-approval.ts";
import { LiveLaneStore } from "@/data/live-lane.ts";
import { SyncEngine } from "@/data/sync-engine.ts";
import { SyncStore } from "@/data/sync-store.ts";
import { applyIssueOwnerStatePatch, mergeIssueUpsert } from "@/data/sync-store-normalizers.ts";
import { MessageList } from "@/features/chat/MessageList.tsx";
import { IssueDetailPane } from "@/features/issue/IssueDetailPane.tsx";
import { OfflineBanner } from "@/features/workbench/WorkbenchChrome.tsx";
import { FakeEventSource, jsonRes, makeBootstrap as makeBootstrapBase, makeIssue as makeIssueBase } from "../helpers/fixtures.ts";

const NOW = 1_770_000_000_000;

function makeIssue(id: string, overrides: Partial<WireIssueSummary> = {}): WireIssueSummary {
	return makeIssueBase({
		id,
		title: `Issue ${id}`,
		status: "todo",
		state: "todo",
		projectId: null,
		assigneeId: "agent1",
		parentId: null,
		updatedAt: NOW,
		bodyPreview: "",
		latestUnreadSeq: 0,
		lastReadSeq: 0,
		lastReadAt: 0,
		manualUnread: false,
		...overrides,
	});
}

function makeBootstrap(overrides: Partial<BootstrapResponse> = {}): BootstrapResponse {
	return makeBootstrapBase({
		epoch: "ep-1",
		serverTime: NOW,
		actors: [{ id: "root", name: "Leaf Root", kind: "root", status: "idle", updatedAt: NOW }],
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

	observe(el: Element): void {
		this.observed.add(el);
	}

	unobserve(el: Element): void {
		this.observed.delete(el);
	}

	disconnect(): void {
		this.observed.clear();
	}

	trigger(elements: Element[], isIntersecting: boolean): void {
		const entries = elements.map((target) => ({
			target,
			isIntersecting,
			intersectionRatio: isIntersecting ? 1 : 0,
		})) as IntersectionObserverEntry[];
		this.cb(entries, this as unknown as IntersectionObserver);
	}
}

describe("Console state-machine regressions", () => {
	let container: HTMLDivElement;
	let root: Root;
	const origIO = globalThis.IntersectionObserver;

	beforeEach(() => {
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
		MockIntersectionObserver.instances = [];
	});

	afterEach(() => {
		act(() => root.unmount());
		container.remove();
		globalThis.IntersectionObserver = origIO;
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	it("applyIssueOwnerStatePatch clears hasUnseenDelayed when lastReadAt is omitted, while keeping stale/pre-notify guards", async () => {
		const base = makeIssue("I4312", {
			notifyAt: 2_000,
			ownerSignal: "notify",
			latestUnreadSeq: 10,
			lastReadSeq: 15,
			lastReadAt: 1_200,
			hasUnseenDelayed: true,
		});

		// Optimistic ACK without lastReadAt (as sent by ChatPane / IssueHeaderBar) MUST clear hasUnseenDelayed
		const cleared = applyIssueOwnerStatePatch(base, { lastReadSeq: 10 });
		expect(cleared.hasUnseenDelayed).toBe(false);
		expect(cleared.lastReadSeq).toBe(15);
		expect(hasIssueRedDot(cleared)).toBe(false);

		// Pre-notify explicit lastReadAt still stays blocked
		const staleTs = applyIssueOwnerStatePatch(base, { lastReadSeq: 10, lastReadAt: 1_500 });
		expect(staleTs.hasUnseenDelayed).toBe(true);

		// Stale echo of cursor 15 when latestUnreadSeq=10 still stays blocked
		const staleSeq = applyIssueOwnerStatePatch(base, { lastReadSeq: 15 });
		expect(staleSeq.hasUnseenDelayed).toBe(true);

		// Explicit markIssueRead({ clearManualUnread: true }) without lastReadAt clears hasUnseenDelayed optimistically even before fetch resolves
		const store = new SyncStore();
		store.hydrate(makeBootstrap({ openIssues: [makeIssue("I4312B", { notifyAt: 2_000, lastReadSeq: 15, latestUnreadSeq: 0, hasUnseenDelayed: true })] }));
		let resolveRead!: (r: Response) => void;
		const p = markIssueRead(
			"I4312B",
			{ clearManualUnread: true },
			{ store, fetchImpl: () => new Promise<Response>((resolve) => { resolveRead = resolve; }) },
		);
		expect(store.getIssueById("I4312B")?.hasUnseenDelayed).toBe(false);
		expect(hasIssueRedDot(store.getIssueById("I4312B"))).toBe(false);
		resolveRead(jsonRes({ ok: true, issueId: "I4312B", lastReadSeq: 15, lastReadAt: 2_500, manualUnread: false, hasUnseenDelayed: false }));
		await p;
		expect(hasIssueRedDot(store.getIssueById("I4312B"))).toBe(false);
	});

	it("MessageList marks delayed unread messages with data-unread-seq and clears hasUnseenDelayed via viewport or bottom-read interaction", () => {
		vi.useFakeTimers();
		globalThis.IntersectionObserver = MockIntersectionObserver as unknown as typeof IntersectionObserver;

		const delayedIssue = makeIssue("I43121", {
			notifyAt: NOW,
			ownerSignal: "notify",
			latestUnreadSeq: 10,
			lastReadSeq: 15,
			lastReadAt: NOW - 1_000,
			hasUnseenDelayed: true,
		});
		const store = new SyncStore();
		store.hydrate(makeBootstrap({ openIssues: [delayedIssue] }));

		const delayedMsg: WireMessage = {
			id: "inbox:10",
			seq: 10,
			threadId: "issue:I43121",
			issueId: "I43121",
			senderId: "agent1",
			role: "agent",
			signal: "notify",
			text: "延迟到达的工单回复",
			createdAt: NOW,
			seenAt: null,
		};
		const advanced: number[] = [];

		// 1. Rendered delayed message emits data-unread-seq="10" and flushes on IntersectionObserver visibility
		act(() => {
			root.render(
				<MessageList
					messages={[delayedMsg]}
					activeIssueId="I43121"
					store={store}
					issueLastReadSeq={15}
					issueLatestUnreadSeq={10}
					onAdvanceReadSeq={(seq) => {
						advanced.push(seq);
						store.patchIssueOwnerStateOptimistic("I43121", { lastReadSeq: seq });
					}}
					readSettleMs={100}
				/>,
			);
		});

		const unreadEl = container.querySelector<HTMLElement>("[data-unread-seq='10']");
		expect(unreadEl).not.toBeNull();
		const io = MockIntersectionObserver.instances[MockIntersectionObserver.instances.length - 1]!;
		act(() => {
			io.trigger([unreadEl!], true);
			vi.advanceTimersByTime(150);
		});
		expect(advanced).toEqual([10]);
		expect(store.getIssueById("I43121")?.hasUnseenDelayed).toBe(false);
		expect(hasIssueRedDot(store.getIssueById("I43121"))).toBe(false);

		// 2. Unrendered delayed message (maxTimelineUnreadSeq === 0, latestUnreadSeq <= lastReadSeq) clears on explicit bottom interaction
		const hiddenDelayed = makeIssue("I43122", {
			notifyAt: NOW,
			ownerSignal: "notify",
			latestUnreadSeq: 10,
			lastReadSeq: 15,
			lastReadAt: NOW - 1_000,
			hasUnseenDelayed: true,
		});
		store.hydrate(makeBootstrap({ openIssues: [hiddenDelayed] }));
		const seenMsg: WireMessage = {
			id: "inbox:15",
			seq: 15,
			threadId: "issue:I43122",
			issueId: "I43122",
			senderId: "agent1",
			role: "agent",
			text: "最新已读消息",
			createdAt: NOW - 500,
			seenAt: NOW - 400,
		};
		const bottomAdvanced: number[] = [];
		act(() => {
			root.render(
				<MessageList
					messages={[seenMsg]}
					activeIssueId="I43122"
					store={store}
					issueLastReadSeq={15}
					issueLatestUnreadSeq={10}
					onAdvanceReadSeq={(seq) => {
						bottomAdvanced.push(seq);
						store.patchIssueOwnerStateOptimistic("I43122", { lastReadSeq: seq });
					}}
					readSettleMs={100}
				/>,
			);
		});

		const scroller = container.querySelector<HTMLDivElement>("[data-message-list] .overflow-y-auto")!;
		Object.defineProperty(scroller, "scrollHeight", { configurable: true, value: 300 });
		Object.defineProperty(scroller, "clientHeight", { configurable: true, value: 300 });
		scroller.scrollTop = 0;

		act(() => {
			scroller.dispatchEvent(new Event("pointerdown", { bubbles: true }));
			vi.advanceTimersByTime(150);
		});
		expect(bottomAdvanced).toEqual([10]);
		expect(store.getIssueById("I43122")?.hasUnseenDelayed).toBe(false);
		expect(hasIssueRedDot(store.getIssueById("I43122"))).toBe(false);
	});

	it("event: reset swaps atomically without blank flash and preserves in-flight optimistic messages for confirm & SSE dedupe", async () => {
		const store = new SyncStore();
		const lane = new LiveLaneStore();
		const cache = new ColdCache();
		const sources: FakeEventSource[] = [];
		let bootstrapCalls = 0;
		let resolveSecondBootstrap!: (val: BootstrapResponse) => void;

		const engine = new SyncEngine({
			store,
			live: lane,
			cache,
			fetchJson: async <T,>(path: string): Promise<T> => {
				if (path === "/api/bootstrap") {
					bootstrapCalls += 1;
					if (bootstrapCalls === 1) {
						return makeBootstrap({ epoch: "ep-1", seq: 10, openIssues: [makeIssue("I1", { title: "Epoch 1 Issue" })] }) as T;
					}
					return new Promise<BootstrapResponse>((resolve) => {
						resolveSecondBootstrap = resolve;
					}) as unknown as T;
				}
				throw new Error(`Unexpected path: ${path}`);
			},
			createEventSource: (url) => {
				const es = new FakeEventSource(url);
				sources.push(es);
				return es;
			},
		});

		engine.start();
		await vi.waitFor(() => expect(sources).toHaveLength(1));
		sources[0]!.onopen?.();

		// Add in-flight optimistic message before reset arrives
		store.addOptimisticMessage("cmid-inflight", {
			id: "opt:cmid-inflight",
			threadId: "main",
			issueId: null,
			role: "user",
			senderName: "你",
			text: "发送中的消息不能丢",
			createdAt: NOW + 100,
		});
		cache.set("issue:I1", { id: "I1" });

		// Trigger SSE event: reset while /api/bootstrap #2 is still pending
		sources[0]!.emit("reset", JSON.stringify({ epoch: "ep-2", minSeq: 1 }));
		await vi.waitFor(() => expect(bootstrapCalls).toBe(2));

		// During /api/bootstrap flight: ZERO blank flash, optimistic message & pendingMutations preserved, status is resetting
		expect(store.getConnectionStatus()).toBe("resetting");
		expect(store.issues.has("I1")).toBe(true);
		expect(store.messages.has("opt:cmid-inflight")).toBe(true);
		expect(store.getPendingMutationCount()).toBe(1);
		expect(cache.size).toBe(0);

		// Resolve /api/bootstrap #2 with ep-2 -> atomic swap replaces I1 with I2 while keeping in-flight optimistic message
		resolveSecondBootstrap(makeBootstrap({ epoch: "ep-2", seq: 20, openIssues: [makeIssue("I2", { title: "Epoch 2 Issue" })] }));
		await vi.waitFor(() => expect(sources).toHaveLength(2));
		expect(store.epoch).toBe("ep-2");
		expect(store.issues.has("I1")).toBe(false);
		expect(store.issues.has("I2")).toBe(true);
		expect(store.messages.has("opt:cmid-inflight")).toBe(true);
		expect(store.getPendingMutationCount()).toBe(1);

		// POST 200 OK confirmOptimistic and SSE echo still reconcile cleanly
		store.confirmOptimistic("cmid-inflight", 21);
		expect(store.messages.get("opt:cmid-inflight")?.pending).toBe(false);
		sources[1]!.emit(
			"sync",
			JSON.stringify({
				seq: 21,
				op: "upsert",
				entityType: "message",
				entityId: "inbox:21",
				clientMutationId: "cmid-inflight",
				payload: {
					id: "inbox:21",
					seq: 1_000_000_021,
					threadId: "main",
					issueId: null,
					role: "user",
					senderId: "user",
					senderName: "Owner",
					text: "发送中的消息不能丢",
					createdAt: NOW + 150,
					clientMutationId: "cmid-inflight",
				},
			}),
		);
		expect(store.messages.has("opt:cmid-inflight")).toBe(false);
		expect(store.messages.has("inbox:21")).toBe(true);
		expect(store.getPendingMutationCount()).toBe(0);

		engine.stop();
	});

	it("HTTP 410 / epoch swap retains snapshot on bootstrap failure (no blank screen) and retries bootstrap directly", async () => {
		const store = new SyncStore();
		const sources: FakeEventSource[] = [];
		let bootstrapCalls = 0;
		let syncCalls = 0;
		let failBootstrapOnce = true;

		const engine = new SyncEngine({
			store,
			live: new LiveLaneStore(),
			cache: new ColdCache(),
			baseBackoffMs: 20,
			maxBackoffMs: 40,
			fetchJson: async <T,>(path: string): Promise<T> => {
				if (path === "/api/bootstrap") {
					bootstrapCalls += 1;
					if (bootstrapCalls === 1) {
						return makeBootstrap({ epoch: "ep-1", seq: 10, openIssues: [makeIssue("I1")] }) as T;
					}
					if (failBootstrapOnce) {
						failBootstrapOnce = false;
						throw new Error("Network offline");
					}
					return makeBootstrap({ epoch: "ep-2", seq: 5, openIssues: [makeIssue("I2")] }) as T;
				}
				if (path.startsWith("/api/sync?")) {
					syncCalls += 1;
					throw new ApiError("Log truncated", { status: 410, code: "reset_required" });
				}
				throw new Error(`Unexpected path: ${path}`);
			},
			createEventSource: (url) => {
				const es = new FakeEventSource(url);
				sources.push(es);
				return es;
			},
		});

		engine.start();
		await vi.waitFor(() => expect(sources).toHaveLength(1));
		sources[0]!.onopen?.();

		// One pending optimistic message + one already-confirmed old-epoch placeholder
		store.addOptimisticMessage("cmid-pending", {
			id: "opt:cmid-pending",
			threadId: "main",
			issueId: null,
			role: "user",
			senderName: "你",
			text: "断网重连中仍保留",
			createdAt: NOW + 100,
		});
		store.addOptimisticMessage("cmid-old-confirmed", {
			id: "opt:cmid-old-confirmed",
			threadId: "main",
			issueId: null,
			role: "user",
			senderName: "你",
			text: "旧 epoch 已确认",
			createdAt: NOW + 50,
		});
		store.confirmOptimistic("cmid-old-confirmed", 500);

		// 410 triggers resetAndResync, and /api/bootstrap fails -> snapshot & optimistic message remain visible!
		const res = await engine.catchUpDelta();
		expect(res).toBe("reset");
		expect(syncCalls).toBe(1);
		expect(store.getConnectionStatus()).toBe("reconnecting");
		expect(store.issues.has("I1")).toBe(true);
		expect(store.messages.has("opt:cmid-pending")).toBe(true);

		// Automatic backoff retry calls /api/bootstrap directly (syncCalls stays 1) and atomically swaps to ep-2
		await vi.waitFor(() => expect(store.epoch).toBe("ep-2"));
		expect(syncCalls).toBe(1);
		expect(bootstrapCalls).toBe(3);
		expect(store.issues.has("I1")).toBe(false);
		expect(store.issues.has("I2")).toBe(true);
		expect(store.messages.has("opt:cmid-pending")).toBe(true);
		expect(store.messages.has("opt:cmid-old-confirmed")).toBe(false);

		engine.stop();
	});

	it("OfflineBanner stays visible during resetting state without flickering", () => {
		const store = new SyncStore();
		store.hydrate(makeBootstrap({ openIssues: [makeIssue("I1")] }));
		store.setConnectionStatus("resetting");

		act(() => {
			root.render(<OfflineBanner store={store} />);
		});

		const banner = container.querySelector<HTMLElement>("[data-offline-banner]");
		expect(banner).not.toBeNull();
		expect(banner?.getAttribute("data-connection-status")).toBe("resetting");
		expect(banner?.textContent).toContain("正在后台重连");
	});

	it("IssueDetailPane syncs cleared openRequestCount / ownerSignal and same-ms status & priority updates from live summary", async () => {
		const store = new SyncStore();
		const initial = makeIssue("I4324", {
			title: "状态同步工单",
			status: "todo",
			state: "todo",
			priority: 2,
			ownerSignal: "needs_decision",
			openRequestCount: 1,
			updatedAt: NOW,
		});
		store.hydrate(makeBootstrap({ openIssues: [initial] }));

		const fetchImpl = vi.fn(async () =>
			jsonRes({
				id: "I4324",
				title: "状态同步工单",
				status: "todo",
				state: "todo",
				priority: 2,
				ownerSignal: "needs_decision",
				openRequestCount: 1,
				updatedAt: NOW,
				body: "正文内容",
			}),
		) as unknown as typeof fetch;

		await act(async () => {
			root.render(<IssueDetailPane issueId="I4324" store={store} cache={new ColdCache()} fetchImpl={fetchImpl} />);
			await Promise.resolve();
			await Promise.resolve();
		});
		expect(container.querySelector("[data-issue-body]")?.textContent).toContain("正文内容");
		expect(container.querySelector("[data-issue-status-badge]")?.textContent).toBe("待拍板");
		expect(container.querySelector(".issue-meta")?.textContent).toContain("P2");

		// Live SSE updates summary within the EXACT SAME millisecond: status todo -> doing, priority 2 -> 1, openRequestCount -> 0 (omitted), ownerSignal cleared
		await act(async () => {
			store.applyAction({
				seq: 11,
				op: "upsert",
				entityType: "issue",
				entityId: "I4324",
				payload: makeIssue("I4324", {
					title: "状态同步工单",
					status: "doing",
					state: "doing",
					priority: 1,
					ownerSignal: undefined,
					openRequestCount: undefined,
					updatedAt: NOW,
				}),
			});
			await Promise.resolve();
		});

		expect(container.querySelector("[data-issue-status-badge]")?.textContent).toBe("待继续");
		expect(container.querySelector(".issue-meta")?.textContent).toContain("P1");
		expect(container.querySelector("[data-issue-status-badge]")?.textContent).not.toContain("待拍板");
	});

	it("mergeIssueUpsert preserves hasUnseenDelayed and high-water latestUnreadSeq across attribute updates, and clears on newer read or close", () => {
		const prev = makeIssue("I4324U", {
			status: "todo",
			state: "todo",
			notifyAt: 2_000,
			lastReadSeq: 15,
			lastReadAt: 1_000,
			latestUnreadSeq: 10,
			hasUnseenDelayed: true,
		});

		// Attribute-only upsert omitting hasUnseenDelayed & with lower/zero latestUnreadSeq MUST preserve red-dot state
		const afterAttr = mergeIssueUpsert(prev, makeIssue("I4324U", {
			status: "doing",
			state: "doing",
			notifyAt: 2_000,
			lastReadSeq: 15,
			lastReadAt: 1_000,
			latestUnreadSeq: 0,
		}));
		expect(afterAttr.hasUnseenDelayed).toBe(true);
		expect(afterAttr.latestUnreadSeq).toBe(10);
		expect(hasIssueRedDot(afterAttr)).toBe(true);

		// Cross-tab read upsert advancing lastReadAt >= notifyAt clears hasUnseenDelayed cleanly
		const afterRead = mergeIssueUpsert(afterAttr, makeIssue("I4324U", {
			status: "doing",
			state: "doing",
			notifyAt: 2_000,
			lastReadSeq: 15,
			lastReadAt: 2_500,
			latestUnreadSeq: 0,
		}));
		expect(afterRead.hasUnseenDelayed).toBeUndefined();
		expect(hasIssueRedDot(afterRead)).toBe(false);

		// Closing the issue never carries over hasUnseenDelayed
		const afterClose = mergeIssueUpsert(afterAttr, makeIssue("I4324U", {
			status: "done",
			state: "done",
		}));
		expect(afterClose.hasUnseenDelayed).toBeUndefined();
		expect(hasIssueRedDot(afterClose)).toBe(false);
	});
});
