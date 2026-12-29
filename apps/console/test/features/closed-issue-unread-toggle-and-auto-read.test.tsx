// @vitest-environment jsdom
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OwnerRailProjection, WireActor, WireIssueSummary, WireMessage } from "@/core/protocol/types.ts";
import { classifyIssue, hasIssueRedDot } from "@/core/state/issue-classify.ts";
import { ColdCache } from "@/data/cold-cache.ts";
import { LiveLaneStore } from "@/data/live-lane.ts";
import { resetOwnerRailRuntime } from "@/data/owner-rail.ts";
import { SyncStore } from "@/data/sync-store.ts";
import { ChatPane } from "@/features/chat/ChatPane.tsx";
import { IssueHeaderBar } from "@/features/issue/IssueHeaderBar.tsx";
import { WorkbenchShell } from "@/features/workbench/WorkbenchShell.tsx";
import { flush, flushUntil } from "../helpers/dom.ts";
import { jsonRes, makeBootstrap, makeIssue, makeStore } from "../helpers/fixtures.ts";
import { railItemFromIssue, seedOwnerRail } from "../helpers/owner-rail.ts";
import { createDomHarness, type DomHarness } from "../helpers/render.ts";

const NOW = Date.UTC(2026, 11, 25, 8, 0, 0);

class ImmediateIntersectionObserver {
	static instances: ImmediateIntersectionObserver[] = [];
	readonly observed = new Set<Element>();
	private readonly cb: IntersectionObserverCallback;
	constructor(cb: IntersectionObserverCallback) {
		this.cb = cb;
		ImmediateIntersectionObserver.instances.push(this);
	}
	observe(el: Element) {
		this.observed.add(el);
		this.cb([{ target: el, isIntersecting: true, intersectionRatio: 1 } as IntersectionObserverEntry],
			this as unknown as IntersectionObserver);
	}
	unobserve(el: Element) {
		this.observed.delete(el);
	}
	disconnect() {
		this.observed.clear();
	}
	takeRecords() {
		return [];
	}
}

function setVisible(visible: boolean) {
	Object.defineProperty(document, "hidden", { value: !visible, configurable: true });
	Object.defineProperty(document, "visibilityState", { value: visible ? "visible" : "hidden", configurable: true });
}

describe("closed-issue unread preservation, auto-read on view, manual toggle, and live dep.remove unblocking", () => {
	let dom: DomHarness;

	beforeEach(() => {
		localStorage.clear();
		setVisible(true);
		ImmediateIntersectionObserver.instances = [];
		dom = createDomHarness();
	});

	afterEach(() => {
		dom.unmount();
		vi.useRealTimers();
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
		localStorage.clear();
	});

	it("IssueHeaderBar always allows toggling manual unread/read on closed issues and syncs OwnerRail pending <-> recent",
		async () => {
		const closedDone = makeIssue({
			id: "I5295",
			title: "已完结交付报告",
			status: "done",
			state: "done",
			priority: 1,
			assigneeId: "agent1",
			ownerSignal: "quiet",
			lastReadSeq: 42,
			latestUnreadSeq: 0,
			manualUnread: false,
			updatedAt: NOW - 1_000,
		});
		const store = makeStore({
			actors: [{ id: "agent1", kind: "root", name: "Leaf", status: "idle", updatedAt: NOW }],
			openIssues: [],
		});
		store.upsertIssue(closedDone);
		resetOwnerRailRuntime(store);

		let serverManualUnread = false;
		const getRail = (): OwnerRailProjection => ({
			pending: serverManualUnread
				? [railItemFromIssue(closedDone, { section: "pending", attentionKind: "unread", isUnread: true,
					manualUnread: true, latestVisibleSeq: 42, lastReadSeq: 42 })]
				: [],
			recent: serverManualUnread
				? []
				: [railItemFromIssue(closedDone, { section: "recent", attentionKind: null, isUnread: false,
					manualUnread: false, latestVisibleSeq: 42, lastReadSeq: 42 })],
			counts: {
				pending: serverManualUnread ? 1 : 0,
				pendingNeedsReply: 0,
				pendingUnread: serverManualUnread ? 1 : 0,
				recent: serverManualUnread ? 0 : 1,
				unread: serverManualUnread ? 1 : 0,
				totalExposed: 1,
			},
		});
		seedOwnerRail(store, getRail());

		const calls: Array<{ method: string; path: string; body: unknown }> = [];
		const fetchImpl: typeof fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = new URL(String(input), "http://localhost");
			const method = (init?.method ?? "GET").toUpperCase();
			const body = typeof init?.body === "string" && init.body ? JSON.parse(init.body) : undefined;
			calls.push({ method, path: url.pathname, body });
			if (url.pathname === "/api/issues/I5295/unread" && method === "POST") {
				serverManualUnread = true;
				return jsonRes({ ok: true, seq: 101, issueId: "I5295", lastReadSeq: 42, lastReadAt: NOW,
					manualUnread: true, ownerSignal: "quiet", latestUnreadSeq: 0 });
			}
			if (url.pathname === "/api/issues/I5295/read" && method === "POST") {
				serverManualUnread = false;
				return jsonRes({ ok: true, seq: 102, issueId: "I5295", lastReadSeq: 42, lastReadAt: NOW +
					100, manualUnread: false, ownerSignal: "quiet", latestUnreadSeq: 0 });
			}
			if (url.pathname === "/api/issues/owner-rail") {
				return jsonRes(getRail());
			}
			return jsonRes({});
		});

		dom.render(
			<IssueHeaderBar
				issueId="I5295"
				isModal={false}
				backLabel="返回"
				stateMeta={classifyIssue(closedDone)}
				effectiveIssue={closedDone}
				store={store}
				fetchImpl={fetchImpl}
			/>,
		);

		// Open menu on read closed issue -> must show "标为未读"
		const trigger = dom.container.querySelector<HTMLButtonElement>("[data-issue-more-trigger]");
		expect(trigger).not.toBeNull();
		await act(async () => {
			trigger!.click();
		});
		const markUnreadBtn = dom.container.querySelector<HTMLButtonElement>("[data-action-mark-unread]");
		expect(markUnreadBtn).not.toBeNull();
		expect(markUnreadBtn?.textContent).toContain("标为未读");

		await act(async () => {
			markUnreadBtn!.click();
		});
		await flush();

		expect(calls.some((c) => c.method === "POST" && c.path === "/api/issues/I5295/unread")).toBe(true);
		expect(store.getOwnerRailItemById("I5295")).toMatchObject({
			section: "pending",
			attentionKind: "unread",
			isUnread: true,
			manualUnread: true,
		});
		expect(hasIssueRedDot(store.getIssueById("I5295"))).toBe(true);

		// Open menu again while unread -> must show "标为已读" and sink back to recent when clicked
		await act(async () => {
			dom.container.querySelector<HTMLButtonElement>("[data-issue-more-trigger]")!.click();
		});
		const markReadBtn = dom.container.querySelector<HTMLButtonElement>("[data-action-clear-unread]");
		expect(markReadBtn).not.toBeNull();
		expect(markReadBtn?.textContent).toContain("标为已读");

		await act(async () => {
			markReadBtn!.click();
		});
		await flush();

		expect(calls.some((c) => c.method === "POST" && c.path === "/api/issues/I5295/read")).toBe(true);
		expect(store.getOwnerRailItemById("I5295")).toMatchObject({
			section: "recent",
			attentionKind: null,
			isUnread: false,
			manualUnread: false,
		});
		expect(hasIssueRedDot(store.getIssueById("I5295"))).toBe(false);
	});

	it(
		"opening an unread closed issue in ChatPane observes the unread delivery and auto-calls " +
			"markIssueRead to sink it to recent",
		async () => {
		vi.stubGlobal("IntersectionObserver", ImmediateIntersectionObserver);

		const issueId = "I5240";
		const deliverySeq = 88;
		const closedUnreadIssue: WireIssueSummary = makeIssue({
			id: issueId,
			title: "顺手关单保待看复盘交付",
			status: "done",
			state: "done",
			priority: 1,
			assigneeId: "agent1",
			ownerSignal: "quiet",
			lastReadSeq: 0,
			latestUnreadSeq: deliverySeq,
			manualUnread: false,
			updatedAt: NOW - 500,
		});
		const deliveryMsg: WireMessage = {
			id: `inbox:${deliverySeq}`,
			seq: deliverySeq,
			issueId,
			threadId: `issue:${issueId}`,
			senderId: "agent1",
			senderName: "Leaf",
			role: "assistant",
			signal: "notify",
			text: "已完成根因复盘并顺手结单，请审阅交付报告。",
			createdAt: NOW - 600,
			seenAt: null,
		};
		const closeEventMsg: WireMessage = {
			id: `inbox:${deliverySeq + 1}`,
			seq: deliverySeq + 1,
			issueId,
			threadId: `issue:${issueId}`,
			senderId: "agent1",
			senderName: "Leaf",
			role: "system",
			kind: "issue.closed",
			signal: "notify",
			text: "",
			createdAt: NOW - 500,
			seenAt: null,
			meta: { status: "done" },
		};
		const rootActor: WireActor = { id: "agent1", kind: "root", name: "Leaf", status: "idle", updatedAt: NOW };
		// Deliberately keep closedUnreadIssue OUT of openIssues initially (realistic bootstrap where closed issues are
		// only in owner-rail!)
		const store = makeStore({
			actors: [rootActor],
			openIssues: [],
			recentMessages: [deliveryMsg, closeEventMsg],
		});
		resetOwnerRailRuntime(store);

		let isRead = false;
		const buildRail = (): OwnerRailProjection => ({
			pending: isRead
				? []
				: [railItemFromIssue(closedUnreadIssue, { section: "pending", attentionKind: "unread",
					isUnread: true, latestVisibleSeq: deliverySeq, lastReadSeq: 0 })],
			recent: isRead
				? [railItemFromIssue(closedUnreadIssue, { section: "recent", attentionKind: null, isUnread: false,
					latestVisibleSeq: deliverySeq, lastReadSeq: deliverySeq })]
				: [],
			counts: {
				pending: isRead ? 0 : 1,
				pendingNeedsReply: 0,
				pendingUnread: isRead ? 0 : 1,
				recent: isRead ? 1 : 0,
				unread: isRead ? 0 : 1,
				totalExposed: 1,
			},
		});
		seedOwnerRail(store, buildRail());

		const readCalls: Array<Record<string, unknown>> = [];
		const fetchImpl: typeof fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = new URL(String(input), "http://localhost");
			const method = (init?.method ?? "GET").toUpperCase();
			if (url.pathname === `/api/issues/${issueId}/read` && method === "POST") {
				const parsed = typeof init?.body === "string" && init.body ? (JSON.parse(
					init.body) as Record<string, unknown>) : {};
				readCalls.push(parsed);
				isRead = true;
				return jsonRes({
					ok: true,
					seq: 205,
					issueId,
					lastReadSeq: deliverySeq,
					lastReadAt: NOW,
					manualUnread: false,
					ownerSignal: "quiet",
					latestUnreadSeq: 0,
				});
			}
			if (url.pathname === "/api/issues/owner-rail") {
				return jsonRes(buildRail());
			}
			if (url.pathname === `/api/issues/${issueId}`) {
				return jsonRes({ issue: { ...closedUnreadIssue, body: "复盘报告" }, replies: [deliveryMsg,
					closeEventMsg], history: [] });
			}
			if (url.pathname === "/api/runtime/active") {
				return jsonRes({ configured: true, runtimeMode: "api" });
			}
			return jsonRes({});
		});
		vi.stubGlobal("fetch", fetchImpl);

		dom.render(
			<WorkbenchShell
				store={store}
				viewportWidth={1440}
				activeNav="overview"
				selectedIssueId={issueId}
				onSelectIssue={() => undefined}
				issueDetailPanel={() => null}
				chatPanel={(ctx) => (
					<ChatPane
						pendingVisit={ctx.pendingVisit}
						selectedIssue={ctx.selectedIssue ?? null}
						issueId={ctx.selectedIssueId}
						store={store}
						liveLane={new LiveLaneStore()}
						cache={new ColdCache()}
						fetchImpl={fetchImpl}
						dockedTabs
					/>
				)}
			/>,
		);

		// Wait for MessageList readSettleMs timer to flush POST /api/issues//read
		await flushUntil(() => readCalls.length > 0, 60, 20);

		expect(readCalls[0]).toMatchObject({ lastReadSeq: deliverySeq });
		await flushUntil(() => store.getOwnerRailItemById(issueId)?.section === "recent", 40, 15);
		expect(store.getOwnerRailItemById(issueId)).toMatchObject({
			section: "recent",
			attentionKind: null,
			isUnread: false,
			lastReadSeq: deliverySeq,
		});
		// Once read, unread attributes clear cleanly and no duplicate read calls fire
		expect(dom.container.querySelector("[data-unread-seq]")).toBeNull();
	});

	it(
		"incremental issueDep delete/upsert clears stale blockedBy snapshots while preserving " +
			"remaining multi-deps and meta.blockedBy",
		() => {
		const withBlockedBy = (issue: WireIssueSummary, blockedBy: readonly string[]): WireIssueSummary =>
			({ ...issue, blockedBy }) as WireIssueSummary;
		const readBlockedBy = (issue: WireIssueSummary | undefined) =>
			(issue as (WireIssueSummary & { blockedBy?: readonly string[] }) | undefined)?.blockedBy;

		const store = new SyncStore();
		const b1 = makeIssue({ id: "I5315", title: "前置 1", status: "todo", state: "todo", updatedAt: NOW });
		const b2 = makeIssue({ id: "I5318", title: "前置 2", status: "todo", state: "todo", updatedAt: NOW });
		const singleBlocked = withBlockedBy(
			makeIssue({ id: "I5316", title: "单前置工单", status: "todo", state: "todo", updatedAt: NOW }),
			["I5315"],
		);
		const multiBlocked = withBlockedBy(
			makeIssue({ id: "I5317", title: "双前置工单", status: "todo", state: "todo", updatedAt: NOW }),
			["I5315", "I5318"],
		);
		const metaBlocked = withBlockedBy(
			makeIssue({ id: "I5319", title: "含 meta.blockedBy 来源工单", status: "todo", state: "todo", meta: {
				blockedBy: ["I5315"] }, updatedAt: NOW }),
			["I5315"],
		);

		store.hydrate(
			makeBootstrap({
				epoch: "ep-i5463",
				dbEpoch: "db-i5463",
				seq: 10,
				serverTime: NOW,
				actors: [{ id: "agent1", kind: "root", name: "Leaf", status: "idle", updatedAt: NOW }],
				openIssues: [b1, b2, singleBlocked, multiBlocked, metaBlocked],
				issueDeps: [
					{ id: "I5315->I5316", blockerId: "I5315", blockedId: "I5316", kind: "blocks", createdAt: NOW },
					{ id: "I5315->I5317", blockerId: "I5315", blockedId: "I5317", kind: "blocks", createdAt: NOW },
					{ id: "I5318->I5317", blockerId: "I5318", blockedId: "I5317", kind: "blocks", createdAt: NOW },
					{ id: "I5315->I5319", blockerId: "I5315", blockedId: "I5319", kind: "blocks", createdAt: NOW },
				],
			}),
		);

		expect(store.getIssueClassifier()(store.getIssueById("I5316")!).column).toBe("blocked");
		expect(store.getIssueClassifier()(store.getIssueById("I5317")!).column).toBe("blocked");
		expect(store.getIssueClassifier()(store.getIssueById("I5319")!).column).toBe("blocked");

		// 1. Remove ->->, and -> without re-hydrating
		store.applyBatch([
			{ seq: 11, entityType: "issueDep", entityId: "I5315->I5316", op: "delete", ts: NOW + 1 },
			{ seq: 12, entityType: "issueDep", entityId: "I5315->I5317", op: "delete", ts: NOW + 2 },
			{ seq: 13, entityType: "issueDep", entityId: "I5315->I5319", op: "delete", ts: NOW + 3 },
		]);

		// Single-dep issue immediately flips blocked -> todo and clears stale summary blockedBy
		expect(readBlockedBy(store.getIssueById("I5316"))).toEqual([]);
		expect(store.getIssueClassifier()(store.getIssueById("I5316")!).column).toBe("todo");

		// Multi-dep issue keeps remaining blocker and stays blocked
		expect(readBlockedBy(store.getIssueById("I5317"))).toEqual(["I5318"]);
		expect(store.getIssueClassifier()(store.getIssueById("I5317")!)).toMatchObject({
			column: "blocked",
			blockers: ["I5318"],
		});

		// meta.blockedBy source remains effective even after table dep is removed
		expect(readBlockedBy(store.getIssueById("I5319"))).toEqual(["I5315"]);
		expect(store.getIssueClassifier()(store.getIssueById("I5319")!)).toMatchObject({
			column: "blocked",
			blockers: ["I5315"],
		});

		// 2. Removing the second blocker -> immediately flips to todo
		store.applyBatch([
			{ seq: 14, entityType: "issueDep", entityId: "I5318->I5317", op: "delete", ts: NOW + 4 },
		]);
		expect(readBlockedBy(store.getIssueById("I5317"))).toEqual([]);
		expect(store.getIssueClassifier()(store.getIssueById("I5317")!).column).toBe("todo");

		// 3. Re-adding a dependency via incremental upsert updates summary blockedBy and flips back to blocked
		store.applyBatch([
			{
				seq: 15,
				entityType: "issueDep",
				entityId: "I5318->I5316",
				op: "upsert",
				payload: { id: "I5318->I5316", blockerId: "I5318", blockedId: "I5316", kind: "blocks", createdAt: NOW + 5 },
				ts: NOW + 5,
			},
		]);
		expect(readBlockedBy(store.getIssueById("I5316"))).toEqual(["I5318"]);
		expect(store.getIssueClassifier()(store.getIssueById("I5316")!)).toMatchObject({
			column: "blocked",
			blockers: ["I5318"],
		});
	});
});
