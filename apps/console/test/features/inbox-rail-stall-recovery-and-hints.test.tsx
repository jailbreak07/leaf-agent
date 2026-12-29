// @vitest-environment jsdom
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { BootstrapResponse, WireIssueSummary } from "@/core/protocol/types.ts";
import {
	applyOwnerRailReadOptimistic,
	OWNER_RAIL_PATH,
	OWNER_RAIL_TIMEOUT_MS,
	reconcileOwnerRailAfterReply,
	refreshOwnerRail,
	resetOwnerRailRuntime,
} from "@/data/owner-rail.ts";
import { SyncStore } from "@/data/sync-store.ts";
import { InboxRail } from "@/features/workbench/InboxRail.tsx";
import { viewMemory } from "@/ui/view-memory.ts";
import {
	makeBootstrap,
	makeBootstrap as makeBootstrapBase,
	makeIssue,
	makeIssue as makeIssueBase,
} from "../helpers/fixtures.ts";
import { makeOwnerRail, makeOwnerRailItem, seedOwnerRail } from "../helpers/owner-rail.ts";
import { InboxRail as InboxRail_s2, MobileNavBar } from "@/features/workbench/index.ts";
import { setHintsEnabled } from "@/ui/ContextualHint.tsx";
import { createDomHarness, type DomHarness } from "../helpers/render.ts";

describe("Owner-rail half-body timeout recovery and anti-starvation", () => {
	const NOW = Date.UTC(2026, 11, 21, 1, 0, 0);

	function jsonRes(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
		return new Response(JSON.stringify(body), {
			status,
			headers: { "content-type": "application/json", ...headers },
		});
	}

	function makeIssue(overrides: Partial<WireIssueSummary> & { id: string }): WireIssueSummary {
		return makeIssueBase({
			title: overrides.id,
			status: "doing",
			state: "doing",
			projectId: null,
			assigneeId: "agent1",
			updatedAt: NOW - 10_000,
			...overrides,
		});
	}

	function makeBootstrap(openIssues: WireIssueSummary[]): BootstrapResponse {
		return makeBootstrapBase({
			epoch: "ep-i4642",
			seq: 100,
			serverTime: NOW,
			actors: [{ id: "agent1", name: "Leaf Agent", kind: "root", status: "idle", updatedAt: NOW }],
			openIssues,
		});
	}

	function halfBodyResponse(): Response {
		const encoder = new TextEncoder();
		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(encoder.encode('{"pending":['));
			},
		});
		return new Response(stream, {
			status: 200,
			headers: { "content-type": "application/json" },
		});
	}

	describe("owner-rail half-body timeout recovery and anti-starvation under concurrent updates", () => {
		let container: HTMLDivElement;
		let root: Root;
		const stores: SyncStore[] = [];

		beforeEach(() => {
			vi.useFakeTimers();
			vi.setSystemTime(NOW);
			localStorage.clear();
			viewMemory.inboxTab = "pending";
			viewMemory.scroll.clear();
			container = document.createElement("div");
			document.body.appendChild(container);
			root = createRoot(container);
		});

		afterEach(() => {
			for (const s of stores.splice(0)) resetOwnerRailRuntime(s);
			act(() => root.unmount());
			container.remove();
			vi.useRealTimers();
			vi.restoreAllMocks();
		});

		it("aborts a stalled HTTP 200 half-body after timeout, frees inflight, and recovers on visibilitychange",
			async () => {
			const store = new SyncStore();
			stores.push(store);
			store.hydrate(makeBootstrap([makeIssue({ id: "I9641" })]));

			const recoveredRail = makeOwnerRail({
				pending: [
					makeOwnerRailItem({
						id: "I9641",
						title: "半包超时后恢复的工单",
						attentionKind: "needs_reply",
						openRequestCount: 1,
						lastActivityAt: NOW,
					}),
				],
			});

			let attempts = 0;
			let firstSignalAborted = false;
			const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
				expect(String(input)).toBe(OWNER_RAIL_PATH);
				attempts += 1;
				if (attempts === 1) {
					init?.signal?.addEventListener("abort", () => { firstSignalAborted = true; }, { once: true });
					return halfBodyResponse();
				}
				return jsonRes(recoveredRail, 200, { etag: '"rail-recovered"' });
			}) as unknown as typeof fetch;

			await act(async () => {
				root.render(<InboxRail selectedIssueId={null} onSelectIssue={() => {}} store={store} fetchImpl={fetchImpl} />);
				await Promise.resolve();
				await Promise.resolve();
			});

			expect(attempts).toBe(1);
			expect(container.querySelector('[data-inbox-item="I9641"]')).toBeNull();
			expect(firstSignalAborted).toBe(false);

			// Advance past OWNER_RAIL_TIMEOUT_MS -> half-body request must be aborted and inflight released
			await act(async () => {
				await vi.advanceTimersByTimeAsync(OWNER_RAIL_TIMEOUT_MS + 50);
			});
			expect(firstSignalAborted).toBe(true);
			expect(attempts).toBe(1);
			expect(store.isOwnerRailStale()).toBe(true);

			// Switching back to the tab triggers a fresh GET and recovers immediately
			Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });
			await act(async () => {
				document.dispatchEvent(new Event("visibilitychange"));
				await Promise.resolve();
				await Promise.resolve();
				await Promise.resolve();
			});

			expect(attempts).toBe(2);
			expect(store.getOwnerRail()?.pending.map((it) => it.id)).toEqual(["I9641"]);
			expect(container.querySelector('[data-inbox-item="I9641"]')).not.toBeNull();
			expect(container.querySelector("[data-inbox-count]")?.textContent).toBe("1");
			expect(store.isOwnerRailStale()).toBe(false);
		});

		it("auto-runs queued invalidation refetch right after a stalled half-body or hung fetch times out", async () => {
			const store = new SyncStore();
			stores.push(store);
			store.hydrate(makeBootstrap([makeIssue({ id: "I9642" })]));

			const freshRail = makeOwnerRail({
				pending: [
					makeOwnerRailItem({
						id: "I9642",
						title: "挂起期间失效后自动补拉恢复",
						attentionKind: "unread",
						isUnread: true,
						lastActivityAt: NOW,
					}),
				],
			});

			let attempts = 0;
			const fetchImpl = vi.fn(async () => {
				attempts += 1;
				if (attempts === 1) {
					// Simulate a fetch that never even resolves headers and ignores AbortSignal
					return new Promise<Response>(() => {});
				}
				return jsonRes(freshRail, 200, { etag: '"rail-after-hang"' });
			}) as unknown as typeof fetch;

			const firstReq = refreshOwnerRail(store, { fetchImpl, timeoutMs: 1_000 });
			expect(attempts).toBe(1);

			// While first request is hung, an SSE invalidation arrives and triggers refreshOwnerRail
			store.invalidateOwnerRail();
			void refreshOwnerRail(store, { fetchImpl, timeoutMs: 1_000 });
			expect(attempts).toBe(1);

			// Once timeout fires, inflight is cleared and queued pendingRefetch runs immediately
			await act(async () => {
				await vi.advanceTimersByTimeAsync(1_050);
				await firstReq;
				await Promise.resolve();
				await Promise.resolve();
			});

			expect(attempts).toBe(2);
			expect(store.getOwnerRail()?.pending.map((it) => it.id)).toEqual(["I9642"]);
			expect(store.isOwnerRailStale()).toBe(false);
		});

		it("applies monotonic snapshots instead of starving the pending list under continuous unrelated issue updates",
			async () => {
			const store = new SyncStore();
			stores.push(store);
			store.hydrate(makeBootstrap([makeIssue({ id: "I9643" })]));

			const railWave1 = makeOwnerRail({
				pending: [
					makeOwnerRailItem({
						id: "I9643",
						title: "持续并发更新下绝不饿死的工单 1",
						attentionKind: "needs_reply",
						openRequestCount: 1,
						lastActivityAt: NOW,
					}),
				],
			});
			const railWave2 = makeOwnerRail({
				pending: [
					makeOwnerRailItem({
						id: "I9643",
						title: "持续并发更新下绝不饿死的工单 1",
						attentionKind: "needs_reply",
						openRequestCount: 1,
						lastActivityAt: NOW,
					}),
					makeOwnerRailItem({
						id: "I9644",
						title: "持续并发更新下绝不饿死的工单 2",
						attentionKind: "unread",
						isUnread: true,
						lastActivityAt: NOW + 200,
					}),
				],
			});

			let railCalls = 0;
			const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
				expect(String(input)).toBe(OWNER_RAIL_PATH);
				const callNum = ++railCalls;
				const payload = callNum === 1 ? railWave1 : railWave2;
				return new Promise<Response>((resolve) => {
					setTimeout(() => resolve(jsonRes(payload, 200, { etag: `"wave-${callNum}"` })), 210);
				});
			}) as unknown as typeof fetch;

			await act(async () => {
				root.render(<InboxRail selectedIssueId={null} onSelectIssue={() => {}} store={store} fetchImpl={fetchImpl} />);
				await Promise.resolve();
			});
			expect(railCalls).toBe(1);

			// Continuous unrelated issue updates every 100ms while each GET takes 210ms
			let seq = 101;
			const spam = setInterval(() => {
				const n = seq++;
				store.applyAction({
					seq: n,
					op: "upsert",
					entityType: "issue",
					entityId: `I8${n}`,
					payload: makeIssue({ id: `I8${n}`, updatedAt: NOW + n }),
				});
			}, 100);

			// After 220ms: 2 unrelated updates have already incremented dirtySeq during GET #1,
			// yet GET #1 MUST still apply railWave1 so DOM renders instead of starving empty!
			await act(async () => {
				await vi.advanceTimersByTimeAsync(220);
			});
			expect(container.querySelector('[data-inbox-item="I9643"]')).not.toBeNull();
			expect(container.querySelector("[data-inbox-count]")?.textContent).toBe("1");
			expect(store.isOwnerRailStale()).toBe(true);
			expect(railCalls).toBe(2);

			// After another 220ms (total 440ms): unrelated updates are STILL firing every 100ms,
			// yet GET #2 MUST apply railWave2 so DOM updates to !
			await act(async () => {
				await vi.advanceTimersByTimeAsync(220);
			});
			expect(container.querySelector('[data-inbox-item="I9643"]')).not.toBeNull();
			expect(container.querySelector('[data-inbox-item="I9644"]')).not.toBeNull();
			expect(container.querySelector("[data-inbox-count]")?.textContent).toBe("2");
			expect(store.isOwnerRailStale()).toBe(true);
			expect(railCalls).toBe(3);

			// Stop background traffic -> final follow-up GET settles cleanly
			clearInterval(spam);
			await act(async () => {
				await vi.advanceTimersByTimeAsync(300);
			});
			expect(store.isOwnerRailStale()).toBe(false);
			expect(store.getOwnerRail()?.pending.map((it) => it.id)).toEqual(["I9643", "I9644"]);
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

describe("Inline pending onboarding hint and mobile status badges", () => {
	const NOW = Date.UTC(2026, 11, 25, 7, 0, 0);

	describe("Inline pending hint (zero row overlap), recent doing status label, and mobile tab bar parity", () => {
		let dom: DomHarness;

		beforeEach(() => {
			vi.spyOn(Date, "now").mockReturnValue(NOW);
			localStorage.clear();
			dom = createDomHarness();
		});

		afterEach(() => {
			dom.unmount();
			localStorage.clear();
			vi.restoreAllMocks();
		});

		it(
			"1. renders the pending onboarding hint inline above listbox in normal document flow without " +
				"overlapping 2nd pending item",
			() => {
			const store = new SyncStore();
			store.hydrate(makeBootstrap({ serverTime: NOW }));
			const i4 = makeOwnerRailItem({
				id: "I4",
				title: "Q1 定价调整方案拍板",
				status: "doing",
				attentionKind: "needs_reply",
				openRequestCount: 1,
				isUnread: true,
				latestVisibleSeq: 10,
				lastActivityAt: NOW - 60_000,
			});
			const i3 = makeOwnerRailItem({
				id: "I3",
				title: "Okta SAML 单点登录联调新进展",
				status: "doing",
				attentionKind: "unread",
				openRequestCount: 0,
				isUnread: true,
				latestVisibleSeq: 12,
				lastReadSeq: 8,
				lastActivityAt: NOW - 30_000,
			});
			seedOwnerRail(store, { pending: [i4, i3] });

			const onSelectIssue = vi.fn();
			const onSelectPending = vi.fn();

			dom.render(
				<InboxRail_s2
					selectedIssueId={null}
					onSelectIssue={onSelectIssue}
					onSelectPending={onSelectPending}
					store={store}
				/>,
			);

			const rail = dom.container.querySelector<HTMLElement>("[data-inbox-rail]")!;
			const listbox = rail.querySelector<HTMLElement>('[role="listbox"]')!;
			const hint = document.querySelector<HTMLElement>('[data-contextual-hint="pending"]');
			expect(hint).not.toBeNull();

			// Must live inline inside InboxRail, strictly before [role="listbox"], with zero floating fixed PortalPopover
			// (.spotlight)
			expect(rail.contains(hint)).toBe(true);
			expect(listbox.contains(hint)).toBe(false);
			expect(hint!.classList.contains("spotlight")).toBe(false);
			expect(hint!.style.position).not.toBe("fixed");
			expect(document.body.querySelector(".spotlight")).toBeNull();
			expect(Boolean(hint!.compareDocumentPosition(listbox) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);

			// First decision row keeps spotlight outline while 2nd pending row remains completely unobstructed and clickable
			const row1 = rail.querySelector<HTMLButtonElement>('[data-inbox-item="I4"]')!;
			const row2 = rail.querySelector<HTMLButtonElement>('[data-inbox-item="I3"]')!;
			expect(row1.dataset.spotlight).toBe("pending");
			expect(row2).not.toBeNull();

			act(() => { row2.click(); });
			expect(onSelectPending).toHaveBeenCalledWith(expect.objectContaining({ id: "I3" }), ["I4", "I3"]);
			// Clicking an unread non-decision item keeps the decision hint until the user dismisses or opens a needs_reply item
			expect(rail.querySelector('[data-contextual-hint="pending"]')).not.toBeNull();

			// Dismiss button removes the inline callout and spotlight cleanly
			act(() => {
				hint!.querySelector<HTMLButtonElement>('[aria-label="关闭提示"]')!.click();
			});
			expect(document.querySelector('[data-contextual-hint="pending"]')).toBeNull();
			expect(row1.hasAttribute("data-spotlight")).toBe(false);

			// Mobile inbox (mobileRoot=true, mainChatVisible=false) also renders inline without floating overlay
			act(() => { setHintsEnabled("reset"); });
			dom.render(
				<InboxRail_s2
					mobileRoot
					mainChatVisible={false}
					selectedIssueId={null}
					onSelectIssue={onSelectIssue}
					onSelectPending={onSelectPending}
					store={store}
				/>,
			);
			const mobileRail = dom.container.querySelector<HTMLElement>("[data-inbox-rail]")!;
			const mobileHint = mobileRail.querySelector<HTMLElement>('[data-contextual-hint="pending"]');
			expect(mobileHint).not.toBeNull();
			expect(mobileHint!.style.position).not.toBe("fixed");
			expect(Boolean(mobileHint!.compareDocumentPosition(mobileRail.querySelector('[role="listbox"]')!) &
				Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);
		});

		it(
			"2. renders 推进中 for issues with a running worker in 近期处理 alongside 已完成/已取消, respects " +
				"blockers/deferral, and omits default P2 clutter",
			() => {
			const store = new SyncStore();
			const activeDoing = makeIssue({ id: "I3", title: "后台持续推进任务", status: "doing", priority: 2 });
			const urgentDoing = makeIssue({ id: "I8", title: "紧急线上排障", status: "doing", priority: 0 });
			const highTodo = makeIssue({ id: "I9", title: "高优待拍板事项", status: "doing", priority: 1 });
			const lowRecent = makeIssue({ id: "I10", title: "低优归档事项", status: "done", priority: 3 });
			const deferredDoing = makeIssue({ id: "I6", title: "延期下周再看", status: "doing", deferUntil: NOW + 86_400_000 });
			const heldProjectDoing = makeIssue({ id: "I7", title: "搁置项目任务", status: "doing",
				projectId: "proj-held", projectHeld: true });

			store.hydrate(
				makeBootstrap({
					serverTime: NOW,
					actors: [{ id: "worker", name: "Worker", kind: "worker", status: "running", issueId: activeDoing.id, updatedAt: NOW }],
					openIssues: [activeDoing, urgentDoing, highTodo, deferredDoing, heldProjectDoing],
				}),
			);

			seedOwnerRail(store, {
				pending: [
					makeOwnerRailItem({ id: "I8", title: urgentDoing.title, status: "doing", priority: 0,
						attentionKind: "unread", isUnread: true, hasUnreadDeliverable: true, latestVisibleSeq: 5, lastActivityAt: NOW - 10_000 }),
					makeOwnerRailItem({ id: "I9", title: highTodo.title, status: "doing", priority: 1,
						attentionKind: "needs_reply", openRequestCount: 1, isUnread: false, lastActivityAt: NOW - 20_000 }),
				],
				recent: [
					makeOwnerRailItem({ id: "I2", title: "已取消的旧调研", status: "cancelled", priority: 2,
						section: "recent", attentionKind: null, isUnread: false, lastActivityAt: NOW - 30_000 }),
					makeOwnerRailItem({ id: "I3", title: activeDoing.title, status: "doing", priority: 2,
						section: "recent", attentionKind: null, isUnread: false, lastActivityAt: NOW - 40_000 }),
					makeOwnerRailItem({ id: "I5", title: "昨日已结账单核对", status: "done", priority: 2, section: "recent",
						attentionKind: null, isUnread: false, lastActivityAt: NOW - 50_000 }),
					makeOwnerRailItem({ id: "I10", title: lowRecent.title, status: "done", priority: 3,
						section: "recent", attentionKind: null, isUnread: false, lastActivityAt: NOW - 55_000 }),
					makeOwnerRailItem({ id: "I6", title: deferredDoing.title, status: "doing", deferUntil: NOW +
						86_400_000, priority: 2, section: "recent", attentionKind: null, isUnread: false, lastActivityAt: NOW - 60_000 }),
					makeOwnerRailItem({ id: "I7", title: heldProjectDoing.title, status: "doing", projectId: "proj-held",
						priority: 2, section: "recent", attentionKind: null, isUnread: false, lastActivityAt: NOW - 70_000 }),
				],
			});

			dom.render(<InboxRail_s2 selectedIssueId={null} onSelectIssue={() => {}} store={store} />);

			const i3Status = dom.container.querySelector<HTMLElement>('[data-inbox-status="I3"]');
			expect(i3Status?.textContent).toBe("推进中");
			expect(i3Status?.className).toContain("text-live-ink");
			expect(dom.container.querySelector('[data-inbox-unread-dot="I3"]')).toBeNull();

			expect(dom.container.querySelector('[data-inbox-status="I2"]')?.textContent).toBe("已取消");
			expect(dom.container.querySelector('[data-inbox-status="I5"]')?.textContent).toBe("已完成");

			// Pending items show the unread deliverable or decision instead of execution state
			expect(dom.container.querySelector('[data-inbox-status="I8"]')?.textContent).toBe("新交付待看");
			expect(dom.container.querySelector('[data-inbox-unread-dot="I8"]')).not.toBeNull();
			expect(dom.container.querySelector('[data-inbox-status="I9"]')?.textContent).toBe("等你拍板");

			// Deferred or held-project items never falsely render 进行中
			expect(dom.container.querySelector('[data-inbox-status="I6"]')?.textContent).toBe("已搁置");
			expect(dom.container.querySelector('[data-inbox-status="I7"]')).toBeNull();

			// Only urgent and high priority tags appear on rail cards
			expect(dom.container.querySelector('[data-inbox-priority="I3"]')).toBeNull();
			expect(dom.container.querySelector('[data-inbox-priority="I2"]')).toBeNull();
			expect(dom.container.querySelector('[data-inbox-priority="I5"]')).toBeNull();
			expect(dom.container.querySelector('[data-inbox-priority="I8"]')?.textContent).toBe("紧急");
			expect(dom.container.querySelector('[data-inbox-priority="I9"]')?.textContent).toBe("高优");
			expect(dom.container.querySelector('[data-inbox-priority="I10"]')).toBeNull();

			// The collapsed rail keeps the decision and the unread update.
			dom.render(<InboxRail_s2 collapsed selectedIssueId={null} onSelectIssue={() => {}} store={store} />);
			expect(dom.container.querySelector('[data-inbox-strip-item="I8"]')).not.toBeNull();
			expect(dom.container.querySelector('[data-inbox-strip-item="I9"]')).not.toBeNull();
			expect(document.body.querySelector("[data-rail-tooltip]")).toBeNull();
		});

		it(
			"3. aligns MobileNavBar label ('待处理') and badge count (counts.pending) with mobile InboxRail header and tab counts",
			() => {
			const store = new SyncStore();
			store.hydrate(makeBootstrap({ serverTime: NOW }));
			seedOwnerRail(store, {
				pending: [
					makeOwnerRailItem({
						id: "I4",
						title: "待拍板工单",
						status: "doing",
						attentionKind: "needs_reply",
						openRequestCount: 1,
						openRequests: [
							{
								issueId: "I4",
								inboxSeq: 101,
								requestNum: 1,
								requestRef: "Q1",
								senderId: "root",
								summary: "请确认",
								createdAt: NOW - 10_000,
								resolvedAt: null,
								resolvedReason: null,
								resolvedBy: null,
								resolvedSourceSeq: null,
							},
						],
						isUnread: false,
					}),
					makeOwnerRailItem({
						id: "I3",
						title: "未读新进展工单",
						status: "doing",
						attentionKind: "unread",
						openRequestCount: 0,
						isUnread: true,
						latestVisibleSeq: 20,
						lastReadSeq: 10,
					}),
				],
			});

			const onSelectTab = vi.fn();
			dom.render(
				<div>
					<InboxRail_s2 mobileRoot mainChatVisible={false} selectedIssueId={null} onSelectIssue={() => {}} store={store} />
					<MobileNavBar activeTab="overview" onSelectTab={onSelectTab} store={store} />
				</div>,
			);

			const overviewTab = dom.container.querySelector<HTMLButtonElement>('[data-mobile-nav-tab="overview"]')!;
			const tabLabel = overviewTab.querySelector("span.truncate");
			expect(tabLabel?.textContent).toBe("待处理");

			// Both MobileNavBar badge and InboxRail pending count show total pending = 2 (1 needs_reply + 1 unread)
			expect(dom.container.querySelector("[data-mobile-todo-count]")?.textContent).toBe("2");
			expect(dom.container.querySelector("[data-inbox-count]")?.textContent).toBe("2");

			// Reading I3 moves it to 近期处理 with no running worker.
			act(() => {
				store.patchOwnerRailOptimistic((rail) => applyOwnerRailReadOptimistic(rail, "I3", {
					lastReadSeq: 20, lastReadAt: NOW }));
			});
			expect(dom.container.querySelector("[data-mobile-todo-count]")?.textContent).toBe("1");
			expect(dom.container.querySelector("[data-inbox-count]")?.textContent).toBe("1");
			expect(dom.container.querySelector('[data-inbox-item="I3"]')?.getAttribute("data-inbox-zone")).toBe("recent");
			expect(dom.container.querySelector('[data-inbox-status="I3"]')?.textContent).toBe("待继续");

			// Answering I4 drops total pending to 0 and hides the mobile badge
			act(() => {
				reconcileOwnerRailAfterReply(store, "I4", { seenRequestSeqs: [101], replyAt: NOW });
			});
			expect(dom.container.querySelector("[data-mobile-todo-count]")).toBeNull();
			expect(dom.container.querySelector("[data-inbox-count]")?.textContent).toBe("0");

			// Pending unread-only item (0 needs_reply + 1 unread deliverable) still surfaces badge = 1 on MobileNavBar
			act(() => {
				seedOwnerRail(store, {
					pending: [
						makeOwnerRailItem({
							id: "I11",
							title: "顺手关单未读交付报告",
							status: "done",
							attentionKind: "unread",
							openRequestCount: 0,
							isUnread: true,
							latestVisibleSeq: 30,
							lastReadSeq: 0,
						}),
					],
				});
			});
			expect(dom.container.querySelector("[data-mobile-todo-count]")?.textContent).toBe("1");
			expect(dom.container.querySelector("[data-inbox-count]")?.textContent).toBe("1");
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
