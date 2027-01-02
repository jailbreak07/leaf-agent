// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BootstrapResponse, OwnerRailProjection, WireIssueSummary } from "@/core/protocol/types.ts";
import { hasOpenOwnerRequests } from "@/core/state/issue-classify.ts";
import { useDesktopAlerts } from "@/data/desktop-notify.ts";
import { markIssueRead, markIssueUnread } from "@/data/issue-approval.ts";
import { loadMoreOwnerRail, OWNER_RAIL_PATH, refreshOwnerRail, resetOwnerRailRuntime } from "@/data/owner-rail.ts";
import { type EventSourceLike, SyncEngine } from "@/data/sync-engine.ts";
import { SyncStore } from "@/data/sync-store.ts";
import { ChatPane } from "@/features/chat/ChatPane.tsx";
import { IssueHeaderBar } from "@/features/issue/IssueHeaderBar.tsx";
import { InboxRail } from "@/features/workbench/InboxRail.tsx";
import { TopBar } from "@/features/workbench/TopBar.tsx";
import { viewMemory } from "@/ui/view-memory.ts";
import { makeOwnerRail, makeOwnerRailItem, seedOwnerRail } from "../helpers/owner-rail.ts";
import { makeBootstrap as makeBootstrapBase, makeIssue as makeIssueBase } from "../helpers/fixtures.ts";

const NOW = Date.UTC(2026, 11, 19, 12, 0, 0);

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
		epoch: "ep-i4336",
		seq: 100,
		serverTime: NOW,
		actors: [
			{ id: "agent1", name: "Leaf Agent", kind: "root", status: "idle", updatedAt: NOW },
		],
		openIssues,
	});
}

describe("Console Owner Left-Rail single source of truth via GET /api/issues/owner-rail", () => {
	let container: HTMLDivElement;
	let root: Root;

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
		act(() => root.unmount());
		container.remove();
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	it(
		"consumes GET /api/issues/owner-rail on first load and enforces all 4 canonical rules without " +
			"frontend heuristic drift",
		async () => {
		// Bootstrap contains legacy-poisoned issues that old frontend heuristics would wrongly put in pending or
		// mis-timestamp:
		const legacyNoise = makeIssue({
			id: "I9001",
			title: "退役字段噪音（needs_decision+user）",
			status: "doing",
			state: "doing",
			column: "doing",
			assigneeId: "user",
			ownerSignal: "needs_decision",
			openRequestCount: 0,
			updatedAt: NOW - 1_000,
		});
		const zeroMsgExposed = makeIssue({
			id: "I9002",
			title: "AI 新建零消息未读单",
			status: "todo",
			state: "todo",
			latestUnreadSeq: 0,
			lastReadSeq: 0,
			lastReadAt: 0,
			updatedAt: NOW - 5_000,
		});
		const recentWithBumpedUpdatedAt = makeIssue({
			id: "I9003",
			title: "后台改标签但活动在两小时前",
			status: "doing",
			state: "doing",
			updatedAt: NOW - 5_000, // 5 seconds ago ("刚刚") — must NOT be used!
		});

		expect(hasOpenOwnerRequests(legacyNoise)).toBe(false);

		const canonicalRail: OwnerRailProjection = makeOwnerRail({
			pending: [
				makeOwnerRailItem({
					id: "I9004",
					title: "真实未关闭 owner_request",
					priority: 1,
					attentionKind: "needs_reply",
					openRequestCount: 2,
					isUnread: false,
					lastActivityAt: NOW - 60_000,
				}),
				makeOwnerRailItem({
					id: "I9002",
					title: "AI 新建零消息未读单",
					priority: 2,
					attentionKind: "unread",
					openRequestCount: 0,
					latestVisibleSeq: 0,
					lastReadSeq: 0,
					lastReadAt: 0,
					isUnread: true,
					lastActivityAt: NOW - 120_000,
				}),
			],
			recent: [
				makeOwnerRailItem({
					id: "I9003",
					title: "后台改标签但活动在两小时前",
					section: "recent",
					attentionKind: null,
					openRequestCount: 0,
					isUnread: false,
					updatedAt: NOW - 5_000,
					lastActivityAt: NOW - 2 * 3_600_000, // 2 hours ago
				}),
			],
		});

		const calls: Array<{ url: string; ifNoneMatch: string | null }> = [];
		const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			const headers = new Headers(init?.headers);
			calls.push({ url, ifNoneMatch: headers.get("if-none-match") });
			expect(url).toBe(OWNER_RAIL_PATH);
			return jsonRes(canonicalRail, 200, { etag: '"rail-v1"' });
		}) as unknown as typeof fetch;

		const store = new SyncStore();
		store.hydrate(makeBootstrap([legacyNoise, zeroMsgExposed, recentWithBumpedUpdatedAt]));

		await act(async () => {
			root.render(
				<div>
					<TopBar theme="light" store={store} />
					<InboxRail selectedIssueId="I9002" onSelectIssue={() => {}} store={store} fetchImpl={fetchImpl} />
					<IssueHeaderBar
						issueId="I9002"
						isModal={false}
						backLabel="收件箱"
						stateMeta={{ column: "todo", label: "待办", tone: "neutral", blockers: [] }}
						effectiveIssue={zeroMsgExposed}
						store={store}
						fetchImpl={fetchImpl}
					/>
				</div>,
			);
			await Promise.resolve();
			await Promise.resolve();
		});

		expect(calls).toHaveLength(1);

		// Rule 1 & Rule 3: retired legacy noise is completely excluded; exact backend order preserved.
		const itemIds = [...container.querySelectorAll("[data-inbox-item]")].map((el) => el.getAttribute("data-inbox-item"));
		expect(itemIds).toEqual(["I9004", "I9002", "I9003"]);
		expect(container.querySelector('[data-inbox-item="I9001"]')).toBeNull();
		expect(container.querySelector("[data-inbox-count]")?.textContent).toBe("2");
		expect(container.querySelector("[data-todo-count]")?.textContent).toBe("2");
		expect(container.querySelector('[data-inbox-item="I9004"]')?.textContent).toContain("等你拍板 · 2");

		// Rule 2: 0-message AI-created exposed issue keeps its unread state in rail AND 「标为已读」 in IssueHeaderBar
		expect(container.querySelector('[data-inbox-item="I9002"]')?.getAttribute("data-inbox-unread")).toBe("true");
		expect(container.querySelector('[data-inbox-unread-dot="I9002"]')).toBeNull();
		expect(container.querySelector('[data-inbox-item="I9002"]')?.getAttribute("data-inbox-zone")).toBe("pending");
		act(() => container.querySelector<HTMLButtonElement>("[data-issue-more-trigger]")!.click());
		expect(container.querySelector("[data-action-clear-unread]")?.textContent).toContain("标为已读");

		// Rule 4: renders relative time from lastActivityAt (2 小时前), NOT updatedAt (刚刚)
		const recentRow = container.querySelector('[data-inbox-item="I9003"]');
		expect(recentRow?.getAttribute("data-inbox-zone")).toBe("recent");
		expect(recentRow?.textContent).toContain("2 小时前");
		expect(recentRow?.textContent).not.toContain("刚刚");
	});

	it("refreshes within 250ms under continuous 40ms bursts and resumes trailing debounce", async () => {
		const store = new SyncStore();
		store.hydrate(makeBootstrap([]));
		store.setOwnerRail(makeOwnerRail({}));
		const fetchImpl = vi.fn(async () => jsonRes(makeOwnerRail({})));
		await act(async () => {
			root.render(<InboxRail selectedIssueId={null} onSelectIssue={() => {}} store={store} fetchImpl={fetchImpl} />);
		});
		act(() => {
			for (let i = 0; i < 7; i++) {
				if (i > 0) vi.advanceTimersByTime(40);
				store.invalidateOwnerRail();
			}
			vi.advanceTimersByTime(9);
		});
		expect(fetchImpl).not.toHaveBeenCalled();
		await act(async () => { await vi.advanceTimersByTimeAsync(1); });
		expect(fetchImpl).toHaveBeenCalledTimes(1);
		act(() => { store.invalidateOwnerRail(); vi.advanceTimersByTime(49); });
		expect(fetchImpl).toHaveBeenCalledTimes(1);
		await act(async () => { await vi.advanceTimersByTimeAsync(1); });
		expect(fetchImpl).toHaveBeenCalledTimes(2);
	});

	it("handles ETag/304 revalidation and SSE invalidation while ignoring internal:* SSE events", async () => {
		const railV1 = makeOwnerRail({
			pending: [makeOwnerRailItem({ id: "I9100", title: "待回复工单", attentionKind: "needs_reply",
				openRequestCount: 1, lastActivityAt: NOW - 10_000 })],
		});
		const railV2 = makeOwnerRail({
			pending: [
				makeOwnerRailItem({ id: "I9100", title: "待回复工单", attentionKind: "needs_reply", openRequestCount: 1,
					lastActivityAt: NOW - 10_000 }),
				makeOwnerRailItem({ id: "I9101", title: "SSE 新到达工单", attentionKind: "unread", isUnread: true,
					latestVisibleSeq: 42, lastActivityAt: NOW }),
			],
		});

		let phase = 1;
		const seenIfNoneMatch: Array<string | null> = [];
		const fetchImpl = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
			const inm = new Headers(init?.headers).get("if-none-match");
			seenIfNoneMatch.push(inm);
			if (phase === 1) return jsonRes(railV1, 200, { etag: '"etag-v1"' });
			if (phase === 2 && inm === '"etag-v1"') return new Response(null, { status: 304, headers: { etag: '"etag-v1"' } });
			return jsonRes(railV2, 200, { etag: '"etag-v2"' });
		}) as unknown as typeof fetch;

		const store = new SyncStore();
		store.hydrate(makeBootstrap([makeIssue({ id: "I9100" })]));

		await act(async () => {
			root.render(<InboxRail selectedIssueId={null} onSelectIssue={() => {}} store={store} fetchImpl={fetchImpl} />);
			await Promise.resolve();
			await Promise.resolve();
		});
		expect(seenIfNoneMatch).toEqual([null]);
		expect(container.querySelector("[data-inbox-count]")?.textContent).toBe("1");

		// Internal SSE action must NOT trigger owner-rail refresh
		act(() => {
			store.applyAction({ seq: 101, op: "upsert", entityType: "issue", entityId: "internal:heartbeat",
				payload: makeIssue({ id: "internal:heartbeat" }) });
			vi.advanceTimersByTime(100);
		});
		expect(seenIfNoneMatch).toHaveLength(1);

		// Non-internal SSE issue update triggers debounced refresh with If-None-Match -> 304 keeps exact reference
		phase = 2;
		const railBefore304 = store.getOwnerRail();
		act(() => {
			store.applyAction({ seq: 102, op: "upsert", entityType: "issue", entityId: "I9100",
				payload: makeIssue({ id: "I9100", updatedAt: NOW + 1_000 }) });
		});
		await act(async () => {
			vi.advanceTimersByTime(60);
			await Promise.resolve();
			await Promise.resolve();
		});
		expect(seenIfNoneMatch).toEqual([null, '"etag-v1"']);
		expect(store.getOwnerRail()).toBe(railBefore304);

		// Next SSE inbox message triggers refresh -> 200 OK updates rail smoothly
		phase = 3;
		act(() => {
			store.applyAction({
				seq: 103,
				op: "upsert",
				entityType: "message",
				entityId: "inbox:42",
				payload: { id: "inbox:42", seq: 42, threadId: "issue:I9101", issueId: "I9101", role: "agent",
					text: "新进展", createdAt: NOW },
			});
		});
		await act(async () => {
			vi.advanceTimersByTime(60);
			await Promise.resolve();
			await Promise.resolve();
		});
		expect(seenIfNoneMatch).toEqual([null, '"etag-v1"', '"etag-v1"']);
		expect(container.querySelector("[data-inbox-count]")?.textContent).toBe("2");
		expect(container.querySelector('[data-inbox-item="I9101"]')).not.toBeNull();
	});

	it.each(["done", "cancelled", "doing"] as const)("keeps an open %s FYI in place across read and refresh until selection changes", async status => {
		const store = new SyncStore();
		const issue = makeIssue({ id: "I2", state: status, status, latestUnreadSeq: 7 });
		const pending = ["I1", "I2", "I3"].map(id => makeOwnerRailItem({ id, status, isUnread: true, latestVisibleSeq: 7 }));
		const remaining = pending.filter(it => it.id !== issue.id);
		const recent = makeOwnerRailItem({ id: issue.id, status, isUnread: false, lastReadSeq: 7 });
		store.hydrate(makeBootstrap([issue]), makeOwnerRail({ pending }));
		const fetchImpl: typeof fetch = async url => jsonRes(String(url) === OWNER_RAIL_PATH
			? makeOwnerRail({ pending: remaining, recent: [recent] }) : { ok: true, lastReadSeq: 7 });
		const render = (id: string | null) => act(() => {
			root.render(<InboxRail selectedIssueId={id} onSelectIssue={() => {}} store={store} fetchImpl={fetchImpl} />);
		});
		const rows = () => [...container.querySelectorAll<HTMLElement>("[data-inbox-item]")];
		render(issue.id);
		const selected = rows()[1]!;
		act(() => selected.focus());
		await act(async () => { await markIssueRead(issue.id, { lastReadSeq: 7, clearManualUnread: false }, { store, fetchImpl }); });
		expect(store.getOwnerRail()?.counts.pending).toBe(2);
		expect(container.querySelector("[data-inbox-count]")?.textContent).toBe("2");
		expect(rows().map(row => row.dataset.inboxItem)).toEqual(["I1", "I2", "I3"]);
		expect(rows()[1]).toBe(selected);
		expect(selected.dataset.inboxUnread).toBe("false");
		expect(document.activeElement).toBe(selected);
		// An FYI without owner participation can also disappear from the server's recent window.
		act(() => { seedOwnerRail(store, { pending: remaining }); });
		expect(rows()[1]).toBe(selected);
		act(() => { selected.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })); });
		const next = rows()[2]!;
		expect(document.activeElement).toBe(next);
		const list = next.closest<HTMLElement>('[role="listbox"]')!;
		list.scrollTop = 120;
		vi.spyOn(next, "getBoundingClientRect").mockImplementation(() => new DOMRect(0, rows().indexOf(next) * 56, 240, 50));
		act(() => next.click());
		render("I3");
		expect(list.scrollTop).toBe(64);
		expect(rows().map(row => row.dataset.inboxItem)).toEqual(["I1", "I3"]);
		act(() => { seedOwnerRail(store, { pending: remaining, recent: [recent] }); });
		expect(rows().at(-1)?.dataset.inboxZone).toBe("recent");
		resetOwnerRailRuntime(store);
	});

	it("removes a recent closed issue on remote deletion even when bootstrap omitted it", async () => {
		const store = new SyncStore();
		const closed = makeOwnerRailItem({ id: "I4589", status: "done" });
		store.hydrate(makeBootstrap([]), makeOwnerRail({ recent: [closed] }));
		const fetchImpl = vi.fn(async () => jsonRes(makeOwnerRail()));
		await act(async () => {
			root.render(<InboxRail selectedIssueId={null} onSelectIssue={() => {}} store={store} fetchImpl={fetchImpl} />);
		});
		expect(container.querySelector('[data-inbox-item="I4589"]')).not.toBeNull();
		expect(fetchImpl).not.toHaveBeenCalled();

		await act(async () => {
			store.applyAction({ seq: 101, op: "delete", entityType: "issue", entityId: closed.id });
			await vi.advanceTimersByTimeAsync(100);
		});
		expect(fetchImpl).toHaveBeenCalledTimes(1);
		expect(store.getOwnerRailItemById(closed.id)).toBeUndefined();
		expect(container.querySelector('[data-inbox-item="I4589"]')).toBeNull();
	});

	it("keeps a pending request that never entered the visible timeline and restores it on failure", async () => {
		const issue = makeIssue({ id: "I42", status: "doing" }), store = new SyncStore();
		store.hydrate(makeBootstrap([issue]));
		const request = { issueId: issue.id, inboxSeq: 11, requestNum: 1, requestRef: "Q1", senderId: "agent1",
			summary: "confirm", createdAt: NOW, resolvedAt: null, resolvedReason: null, resolvedBy: null, resolvedSourceSeq: null };
		seedOwnerRail(store, { pending: [makeOwnerRailItem({ id: issue.id, openRequestCount: 1, openRequests: [request] })] });
		let reject!: (res: Response) => void;
		const fetchImpl = vi.fn(async (input: RequestInfo | URL) => String(input).endsWith("/say")
			? new Promise<Response>(resolve => { reject = resolve; }) : jsonRes({}, 503));
		act(() => root.render(<ChatPane store={store} issueId={issue.id} selectedIssue={issue}
			messages={[]} undoWindowMs={0} fetchImpl={fetchImpl} />));
		const textarea = container.querySelector("textarea")!;
		act(() => {
			Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(textarea, "ok");
			textarea.dispatchEvent(new Event("input", { bubbles: true }));
		});
		act(() => container.querySelector<HTMLButtonElement>("[data-chat-send]")!.click());
		expect(store.getOwnerRailItemById(issue.id)?.openRequestCount).toBe(1);
		act(() => { document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
		expect(fetchImpl.mock.calls.map(([url]) => String(url))).toEqual([expect.stringContaining("/say")]);
		for (const delay of [1_000, 2_500, 5_000, 0]) {
			expect(store.getOwnerRailItemById(issue.id)?.openRequestCount).toBe(1);
			await act(async () => { reject(jsonRes({ ok: false }, 503)); await vi.advanceTimersByTimeAsync(delay); });
		}
		expect(store.getOwnerRailItemById(issue.id)).toMatchObject({ attentionKind: "needs_reply", openRequests: [request] });
	});

	it("freezes open requests before undo and keeps new requests pending on POST confirmation", async () => {
		const issue = makeIssue({ id: "I4690" });
		const store = new SyncStore();
		store.hydrate(makeBootstrap([issue]));
		const q1 = { issueId: issue.id, inboxSeq: 11, requestNum: 1, requestRef: "Q1", senderId: "agent1",
			summary: "发内部群？", createdAt: NOW - 100, resolvedAt: null, resolvedReason: null, resolvedBy: null,
				resolvedSourceSeq: null };
		const q2 = { ...q1, inboxSeq: 12, requestNum: 2, requestRef: "Q2", summary: "公开发布？", createdAt: NOW + 10 };
		const item = makeOwnerRailItem({ id: issue.id, openRequestCount: 1, openRequests: [q1] });
		seedOwnerRail(store, { pending: [item] });
		const posts: unknown[] = [];
		let confirm!: (res: Response) => void;
		const fetchImpl: typeof fetch = async (input, init) => {
			if (String(input).endsWith("/I4690/say")) {
				posts.push(JSON.parse(String(init?.body)));
				return new Promise(resolve => { confirm = resolve; });
			}
			// No successful refetch to repair an incorrect optimistic update.
			return jsonRes({}, 503);
		};
		const visibleQ1 = { id: "inbox:11", seq: 11, threadId: `issue:${issue.id}`, issueId: issue.id, role: "assistant" as const,
			senderId: "agent1", text: "发内部群？", createdAt: NOW - 100 };
		act(() => root.render(<ChatPane store={store} issueId={issue.id} selectedIssue={issue}
			messages={[visibleQ1]} undoWindowMs={100} fetchImpl={fetchImpl} />));
		const textarea = container.querySelector("textarea")!;
		act(() => {
			Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(textarea, "可以发内部群");
			textarea.dispatchEvent(new Event("input", { bubbles: true }));
		});
		act(() => container.querySelector<HTMLButtonElement>("[data-chat-send]")!.click());
		expect(posts).toEqual([]);
		act(() => { seedOwnerRail(store, { pending: [{ ...item, openRequests: [q1, q2], openRequestCount: 2 }] }); });
		await act(async () => { await vi.advanceTimersByTimeAsync(100); });
		expect(posts).toEqual([expect.objectContaining({ text: "可以发内部群", seenRequestSeqs: [11] })]);
		await act(async () => { confirm(jsonRes({ ok: true, seq: 105 })); });
		expect(store.getOwnerRailItemById(issue.id)).toMatchObject({
			openRequests: [q2], openRequestCount: 1, latestOpenRequestAt: q2.createdAt, attentionKind: "needs_reply",
				section: "pending",
		});
		expect(store.getOwnerRail()?.counts.pendingNeedsReply).toBe(1);
	});

	it(
		"optimistically moves issues across pending/recent on mark read/unread and reply, and discards " +
			"stale in-flight GET responses",
		async () => {
		const issue = makeIssue({
			id: "I9200",
			title: "等待 Owner 回复",
			status: "doing",
			openRequestCount: 1,
			latestUnreadSeq: 15,
			lastReadSeq: 15,
		});
		const store = new SyncStore();
		store.hydrate(makeBootstrap([issue]));
		seedOwnerRail(store, {
			pending: [
				makeOwnerRailItem({
					id: "I9200",
					title: "等待 Owner 回复",
					attentionKind: "needs_reply",
					openRequestCount: 1,
					latestVisibleSeq: 15,
					lastReadSeq: 15,
					isUnread: false,
					lastActivityAt: NOW - 30_000,
				}),
			],
		});

		let resolveStaleGet!: (res: Response) => void;
		let railGetCount = 0;
		const postRepliedRail = makeOwnerRail({
			recent: [
				makeOwnerRailItem({
					id: "I9200",
					title: "等待 Owner 回复",
					section: "recent",
					attentionKind: null,
					openRequestCount: 0,
					latestVisibleSeq: 15,
					lastReadSeq: 15,
					isUnread: false,
					lastActivityAt: NOW,
				}),
			],
		});

		const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
			const url = String(input);
			if (url.endsWith("/api/issues/I9200/say")) {
				return jsonRes({ ok: true, seq: 105, inboxSeq: 16 });
			}
			if (url.endsWith("/api/issues/I9200/unread")) {
				return jsonRes({ ok: true, issueId: "I9200", manualUnread: true });
			}
			if (url.endsWith("/api/issues/I9200/read")) {
				return jsonRes({ ok: true, issueId: "I9200", manualUnread: false, lastReadSeq: 15 });
			}
			if (url === OWNER_RAIL_PATH) {
				railGetCount += 1;
				if (railGetCount === 1) {
					return new Promise<Response>((resolve) => { resolveStaleGet = resolve; });
				}
				return jsonRes(postRepliedRail, 200, { etag: '"rail-after-reply"' });
			}
			return jsonRes({ ok: true, replies: [] });
		}) as unknown as typeof fetch;

		act(() => {
			root.render(
				<div>
					<InboxRail selectedIssueId="I9200" onSelectIssue={() => {}} store={store} fetchImpl={fetchImpl} />
					<ChatPane store={store} issueId="I9200" selectedIssue={issue} messages={[]} undoWindowMs={0}
						fetchImpl={fetchImpl} />
				</div>,
			);
		});

		expect(container.querySelector('[data-inbox-item="I9200"]')?.getAttribute("data-inbox-zone")).toBe("pending");
		expect(container.querySelector("[data-inbox-count]")?.textContent).toBe("1");

		// Start an in-flight GET /api/issues/owner-rail BEFORE Owner replies
		let staleGetPromise: ReturnType<typeof refreshOwnerRail>;
		act(() => { staleGetPromise = refreshOwnerRail(store, { fetchImpl }); });
		expect(railGetCount).toBe(1);

		// Owner sends reply via ChatPane -> optimistically moves out of pending into recent immediately!
		const textarea = container.querySelector<HTMLTextAreaElement>("textarea")!;
		act(() => {
			const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
			setter.call(textarea, "确认执行方案 A");
			textarea.dispatchEvent(new Event("input", { bubbles: true }));
		});
		act(() => {
			container.querySelector<HTMLButtonElement>("[data-chat-send]")!.click();
		});
		await act(async () => {
			vi.advanceTimersByTime(10);
			await Promise.resolve();
			await Promise.resolve();
		});

		expect(container.querySelector('[data-inbox-item="I9200"]')?.getAttribute("data-inbox-zone")).toBe("recent");
		expect(container.querySelector("[data-inbox-count]")?.textContent).toBe("0");

		// Now the stale pre-reply GET resolves with old pending state -> mutationGen race guard MUST discard it and refetch!
		await act(async () => {
			resolveStaleGet(jsonRes(makeOwnerRail({
				pending: [makeOwnerRailItem({ id: "I9200", title: "等待 Owner 回复", attentionKind: "needs_reply",
					openRequestCount: 1 })],
			}), 200, { etag: '"stale-etag"' }));
			await staleGetPromise;
			await Promise.resolve();
			await Promise.resolve();
		});

		expect(railGetCount).toBe(2);
		expect(container.querySelector('[data-inbox-item="I9200"]')?.getAttribute("data-inbox-zone")).toBe("recent");
		expect(container.querySelector("[data-inbox-count]")?.textContent).toBe("0");

		// Mark unread moves back to pending immediately; mark read moves it back to recent immediately
		await act(async () => {
			await markIssueUnread("I9200", { store, fetchImpl: async () => jsonRes({ ok: true, issueId: "I9200",
				manualUnread: true }) });
		});
		expect(container.querySelector('[data-inbox-item="I9200"]')?.getAttribute("data-inbox-zone")).toBe("pending");
		expect(container.querySelector('[data-inbox-item="I9200"]')?.getAttribute("data-inbox-unread")).toBe("true");

		await act(async () => {
			await markIssueRead("I9200", { clearManualUnread: true, lastReadSeq: 15 }, { store,
				fetchImpl: async () => jsonRes({ ok: true, issueId: "I9200", manualUnread: false, lastReadSeq: 15 }) });
		});
		expect(container.querySelector('[data-inbox-item="I9200"]')?.getAttribute("data-inbox-zone")).toBe("recent");
		expect(container.querySelector('[data-inbox-item="I9200"]')?.getAttribute("data-inbox-unread")).toBe("false");

		resetOwnerRailRuntime(store);
	});

	it(
		"routes SyncEngine.resync through owner-rail.ts (no stale empty overwrite) and coalesces 3 " +
			"concurrent useOwnerRail mounts into 1 GET",
		async () => {
		const store = new SyncStore();
		const emptyRail = makeOwnerRail({});
		const railWithI5 = makeOwnerRail({
			pending: [makeOwnerRailItem({ id: "I5", title: "最新工单 I5", attentionKind: "needs_reply",
				openRequestCount: 1, lastActivityAt: NOW })],
		});

		let resolveSlowEmpty!: (v: unknown) => void;
		let resolveFreshI5!: (v: unknown) => void;
		let engineRailCalls = 0;
		const engine = new SyncEngine({
			store,
			fetchJson: async <T,>(path: string): Promise<T> => {
				if (path === "/api/bootstrap") return makeBootstrap([makeIssue({ id: "I5" })]) as T;
				if (path === OWNER_RAIL_PATH) {
					engineRailCalls += 1;
					if (engineRailCalls === 1) return new Promise<T>((r) => { resolveSlowEmpty = r as (v: unknown) => void; });
					return new Promise<T>((r) => { resolveFreshI5 = r as (v: unknown) => void; });
				}
				throw new Error(`Unexpected path: ${path}`);
			},
			createEventSource: () => ({ onopen: null, onerror: null, addEventListener: () => {},
				close: () => {} }) as unknown as EventSourceLike,
		});

		engine.start();
		await act(async () => {
			await Promise.resolve();
			await Promise.resolve();
			await Promise.resolve();
		});
		expect(engineRailCalls).toBe(1);
		expect(store.isOwnerRailStale()).toBe(true);

		// While SyncEngine's initial empty rail GET is in flight, an SSE event invalidates owner-rail
		store.invalidateOwnerRail();
		expect(store.isOwnerRailStale()).toBe(true);

		// Resolve the slow initial empty response -> applies monotonic initial snapshot (no starvation), stays stale,
		// and triggers follow-up fetch
		await act(async () => {
			resolveSlowEmpty(emptyRail);
			await Promise.resolve();
			await Promise.resolve();
			await Promise.resolve();
		});
		expect(store.getOwnerRail()?.pending).toEqual([]);
		expect(store.isOwnerRailStale()).toBe(true);
		expect(engineRailCalls).toBe(2);

		// Resolve the follow-up fresh GET returning I5
		await act(async () => {
			resolveFreshI5(railWithI5);
			await Promise.resolve();
			await Promise.resolve();
		});
		expect(store.getOwnerRail()?.pending.map((it) => it.id)).toEqual(["I5"]);
		expect(store.isOwnerRailStale()).toBe(false);

		// Also verify a slow empty GET cannot wipe a newer setOwnerRail(I5)
		let resolveStaleAfterSet!: (res: Response) => void;
		let raceCalls = 0;
		const raceFetch = vi.fn(async () => {
			raceCalls += 1;
			if (raceCalls === 1) return new Promise<Response>((r) => { resolveStaleAfterSet = r; });
			return jsonRes(railWithI5, 200);
		}) as unknown as typeof fetch;
		const slowPromise = refreshOwnerRail(store, { fetchImpl: raceFetch, bypassEtag: true });
		store.setOwnerRail(railWithI5);
		await act(async () => {
			resolveStaleAfterSet(jsonRes(emptyRail, 200));
			await slowPromise;
			await Promise.resolve();
			await Promise.resolve();
		});
		expect(store.getOwnerRail()?.pending.map((it) => it.id)).toEqual(["I5"]);
		engine.stop();
		resetOwnerRailRuntime(store);

		// Part B: 3 concurrent useOwnerRail consumers (InboxRail + TopBar + useDesktopAlerts) must issue strictly 1 GET
		const sharedStore = new SyncStore();
		sharedStore.hydrate(makeBootstrap([makeIssue({ id: "I5" })]));
		let resolveSharedGet!: (res: Response) => void;
		const sharedFetch = vi.fn(async (input: RequestInfo | URL) => {
			expect(String(input)).toBe(OWNER_RAIL_PATH);
			return new Promise<Response>((r) => { resolveSharedGet = r; });
		}) as unknown as typeof fetch;
		vi.stubGlobal("fetch", sharedFetch);

		function AlertsMount({ s }: { s: SyncStore }) {
			useDesktopAlerts({ store: s, enabled: true });
			return null;
		}
		await act(async () => {
			root.render(
				<div>
					<TopBar theme="light" store={sharedStore} />
					<InboxRail selectedIssueId={null} onSelectIssue={() => {}} store={sharedStore} />
					<AlertsMount s={sharedStore} />
				</div>,
			);
			await Promise.resolve();
		});
		expect(sharedFetch).toHaveBeenCalledTimes(1);

		await act(async () => {
			resolveSharedGet(jsonRes(railWithI5, 200, { etag: '"rail-shared-1"' }));
			await Promise.resolve();
			await Promise.resolve();
			await Promise.resolve();
		});
		// Zero redundant pendingRefetch after initial coalesced GET resolves
		expect(sharedFetch).toHaveBeenCalledTimes(1);
		expect(container.querySelector("[data-inbox-count]")?.textContent).toBe("1");
		expect(container.querySelector("[data-todo-count]")?.textContent).toBe("1");
		resetOwnerRailRuntime(sharedStore);
		vi.unstubAllGlobals();
	});

	it("loads pending rows beyond the first window and ignores a page from a previous workspace", async () => {
		const store = new SyncStore();
		const pending = Array.from({ length: 41 }, (_, i) => makeOwnerRailItem({ id: `I${i + 1}`, attentionKind: "unread" }));
		const full = makeOwnerRail({ pending, recent: [makeOwnerRailItem({ id: "I50" })] });
		store.setOwnerRail({ ...full, pending: full.pending.slice(0, 40), hasMoreRecent: true });
		const fetchImpl: typeof fetch = async url => {
			expect(String(url)).toContain("limitPending=80&limitRecent=0");
			return jsonRes({ ...full, recent: [] });
		};
		const next = await loadMoreOwnerRail(store, { section: "pending", fetchImpl });
		expect(next?.pending.at(-1)?.id).toBe("I41");
		expect(next?.recent).toEqual(full.recent);
		const late = loadMoreOwnerRail(store, { fetchImpl: async () => jsonRes(full) });
		store.hydrate(makeBootstrapBase({ epoch: "another" }), makeOwnerRail());
		await late;
		expect(store.getOwnerRail()?.pending).toEqual([]);
		expect(store.getOwnerRail()?.recent).toEqual([]);
	});

	it("pages bounded recent owner-rail windows and preserves server counts", async () => {
		const store = new SyncStore();
		const first = makeOwnerRail({ recent: [makeOwnerRailItem({ id: "I1", status: "done", ownerExposedAt: NOW - 2_000 })] });
		const initial: OwnerRailProjection = { ...first, hasMoreRecent: true };
		store.setOwnerRail(initial);
		const pageBase = makeOwnerRail({ recent: [makeOwnerRailItem({ id: "I2", status: "done", ownerExposedAt: NOW - 1_000 })] });
		const page: OwnerRailProjection = {
			...pageBase,
			counts: { ...pageBase.counts, recent: 2, totalExposed: 2 },
		};
		const fetchImpl = vi.fn(async (url: string | URL | Request) => {
			expect(String(url)).toContain(`${OWNER_RAIL_PATH}?limitPending=0&limitRecent=40&offsetRecent=1`);
			return jsonRes(page);
		}) as unknown as typeof fetch;

		const merged = await loadMoreOwnerRail(store, { fetchImpl });
		expect(merged?.recent.map((item) => item.id)).toEqual(["I1", "I2"]);
		expect(merged?.counts.recent).toBe(2);
		expect(merged?.hasMoreRecent).toBeUndefined();
		expect(store.getOwnerRail()?.recent.map((item) => item.id)).toEqual(["I1", "I2"]);
	});

	it(
		"rolls back optimistic markIssueUnread/markIssueRead on POST 500 and prevents stale ETag/304 " +
			"from ratifying unconfirmed state",
		async () => {
		const issue = makeIssue({ id: "I9300", title: "测试回滚工单", status: "doing", manualUnread: false,
			latestUnreadSeq: 5, lastReadSeq: 5 });
		const cleanRail = makeOwnerRail({
			recent: [makeOwnerRailItem({ id: "I9300", title: "测试回滚工单", section: "recent", attentionKind: null,
				isUnread: false, manualUnread: false, latestVisibleSeq: 5, lastReadSeq: 5, lastActivityAt: NOW - 10_000 })],
		});
		const store = new SyncStore();
		store.hydrate(makeBootstrap([issue]));

		const seenRailIfNoneMatch: Array<string | null> = [];
		let railPhase: "initial" | "force304" | "recovery" = "initial";
		let resolveUnreadPost!: (res: Response) => void;

		const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			if (url === OWNER_RAIL_PATH) {
				seenRailIfNoneMatch.push(new Headers(init?.headers).get("if-none-match"));
				if (railPhase === "initial") return jsonRes(cleanRail, 200, { etag: '"etag-clean"' });
				if (railPhase === "force304") return new Response(null, { status: 304, headers: { etag: '"etag-clean"' } });
				return jsonRes(cleanRail, 200, { etag: '"etag-clean-2"' });
			}
			if (url.endsWith("/api/issues/I9300/unread")) {
				return new Promise<Response>((r) => { resolveUnreadPost = r; });
			}
			if (url.endsWith("/api/issues/I9300/read")) {
				return jsonRes({ error: "db write failed" }, 500);
			}
			return jsonRes({ ok: true });
		}) as unknown as typeof fetch;

		// Initial sync populates ETag "etag-clean"
		await refreshOwnerRail(store, { fetchImpl });
		expect(store.getOwnerRail()?.counts.pending).toBe(0);
		expect(store.isOwnerRailStale()).toBe(false);
		expect(seenRailIfNoneMatch).toEqual([null]);

		// Start markIssueUnread -> optimistic state moves into pending while POST is in flight
		const unreadPromise = markIssueUnread("I9300", { store, fetchImpl });
		expect(store.getOwnerRail()?.counts.pending).toBe(1);
		expect(store.isOwnerRailOptimistic()).toBe(true);
		expect(store.isOwnerRailStale()).toBe(true);

		// A concurrent rail GET during unconfirmed optimistic state MUST NOT send stale ETag and MUST NOT let 304 mark synced
		railPhase = "force304";
		await refreshOwnerRail(store, { fetchImpl });
		expect(seenRailIfNoneMatch[1]).toBeNull();
		expect(store.isOwnerRailStale()).toBe(true);

		// POST /unread fails with 500 -> must reject, roll back optimistic pending immediately, and resync without stale ETag
		railPhase = "recovery";
		resolveUnreadPost(jsonRes({ error: "boom" }, 500));
		await expect(unreadPromise).rejects.toThrow();
		await act(async () => {
			await Promise.resolve();
			await Promise.resolve();
			await Promise.resolve();
		});

		expect(store.getOwnerRail()?.counts.pending).toBe(0);
		expect(store.getOwnerRail()?.recent.map((it) => it.id)).toEqual(["I9300"]);
		expect(store.getOwnerRailItemById("I9300")?.isUnread).toBe(false);
		expect(store.getIssueById("I9300")?.manualUnread).toBe(false);
		expect(store.isOwnerRailOptimistic()).toBe(false);
		expect(store.isOwnerRailStale()).toBe(false);
		expect(seenRailIfNoneMatch.at(-1)).toBeNull();

		// Also verify markIssueRead POST 500 rolls back pending unread item immediately
		const unreadIssue = makeIssue({ id: "I9300", title: "测试回滚工单", status: "doing", manualUnread: true,
			latestUnreadSeq: 5, lastReadSeq: 5 });
		const pendingRail = makeOwnerRail({
			pending: [makeOwnerRailItem({ id: "I9300", title: "测试回滚工单", section: "pending", attentionKind: "unread",
				isUnread: true, manualUnread: true, latestVisibleSeq: 5, lastReadSeq: 5, lastActivityAt: NOW })],
		});
		store.upsertIssue(unreadIssue);
		store.setOwnerRail(pendingRail);
		await expect(markIssueRead("I9300", { clearManualUnread: true, lastReadSeq: 5 }, {
			store,
			fetchImpl: vi.fn(async (input: RequestInfo | URL) => {
				if (String(input) === OWNER_RAIL_PATH) return jsonRes(pendingRail, 200);
				return jsonRes({ error: "read fail" }, 500);
			}) as unknown as typeof fetch,
		})).rejects.toThrow();
		expect(store.getOwnerRail()?.counts.pending).toBe(1);
		expect(store.getOwnerRailItemById("I9300")?.isUnread).toBe(true);
		expect(store.getIssueById("I9300")?.manualUnread).toBe(true);
		resetOwnerRailRuntime(store);
	});

	it(
		"has no bootstrap fallback split before owner-rail loads and suppresses false desktop " +
			"notifications on initial rail arrival",
		async () => {
		const notifications: Array<{ title: string; body?: string }> = [];
		class MockNotification {
			static permission: NotificationPermission = "granted";
			static requestPermission = vi.fn(async () => "granted" as NotificationPermission);
			onclick: (() => void) | null = null;
			close = vi.fn();
			constructor(title: string, options?: NotificationOptions) { notifications.push({ title, body: options?.body }); }
		}
		vi.stubGlobal("Notification", MockNotification);
		const origTitle = document.title;
		document.title = "Leaf Agent";
		Object.defineProperty(document, "hidden", { value: true, configurable: true });

		const store = new SyncStore();
		// Bootstrap already knows about pre-existing (openRequestCount: 1), but owner-rail has NOT arrived yet!
		store.hydrate(makeBootstrap([makeIssue({ id: "I9400", title: "历史待拍板工单", openRequestCount: 1 })]));

		let resolveInitialRail!: (res: Response) => void;
		const initialRail = makeOwnerRail({
			pending: [makeOwnerRailItem({ id: "I9400", title: "历史待拍板工单", attentionKind: "needs_reply",
				openRequestCount: 1, lastActivityAt: NOW - 60_000 })],
		});
		const nextRail = makeOwnerRail({
			pending: [
				makeOwnerRailItem({ id: "I9400", title: "历史待拍板工单", attentionKind: "needs_reply", openRequestCount: 1,
					lastActivityAt: NOW - 60_000 }),
				makeOwnerRailItem({ id: "I9401", title: "新到达待拍板工单", attentionKind: "needs_reply",
					openRequestCount: 1, lastActivityAt: NOW }),
			],
		});
		const fetchImpl = vi.fn(async () => new Promise<Response>((r) => { resolveInitialRail =
			r; })) as unknown as typeof fetch;
		vi.stubGlobal("fetch", fetchImpl);

		function AlertsMount({ s }: { s: SyncStore }) {
			useDesktopAlerts({ store: s, enabled: true });
			return null;
		}

		await act(async () => {
			root.render(
				<div>
					<TopBar theme="light" store={store} />
					<InboxRail selectedIssueId={null} onSelectIssue={() => {}} store={store} />
					<AlertsMount s={store} />
				</div>,
			);
			await Promise.resolve();
		});

		// Before first owner-rail arrives: InboxRail, TopBar, and document.title all consistently report 0 (no
		// fallback split)
		expect(container.querySelector("[data-inbox-count]")?.textContent).toBe("0");
		expect(container.querySelector("[data-todo-count]")).toBeNull();
		expect(document.title).toBe("Leaf Agent");
		expect(notifications).toHaveLength(0);

		// First owner-rail arrives while hidden with pre-existing -> updates all counts to 1, ZERO false notifications!
		await act(async () => {
			resolveInitialRail(jsonRes(initialRail, 200, { etag: '"rail-init-1"' }));
			await Promise.resolve();
			await Promise.resolve();
			await Promise.resolve();
		});
		expect(container.querySelector("[data-inbox-count]")?.textContent).toBe("1");
		expect(container.querySelector("[data-todo-count]")?.textContent).toBe("1");
		expect(document.title).toBe("(1) Leaf Agent");
		expect(notifications).toHaveLength(0);

		// A genuinely new needs_reply item arrives afterward while hidden -> DOES notify!
		await act(async () => {
			store.setOwnerRail(nextRail);
			await Promise.resolve();
		});
		expect(container.querySelector("[data-inbox-count]")?.textContent).toBe("2");
		expect(container.querySelector("[data-todo-count]")?.textContent).toBe("2");
		expect(document.title).toBe("(2) Leaf Agent");
		expect(notifications).toHaveLength(1);
		expect(notifications[0]!.title).toBe("需要你拍板 · I9401");

		document.title = origTitle;
		Object.defineProperty(document, "hidden", { value: false, configurable: true });
		resetOwnerRailRuntime(store);
		vi.unstubAllGlobals();
	});

	it("throttles burst owner-rail refreshes with 1s debounce and 4s cooldown while SSE is open", async () => {
		const store = new SyncStore();
		store.hydrate(makeBootstrap([]));
		store.setOwnerRail(makeOwnerRail({}));
		store.setConnectionStatus("open");
		const fetchImpl = vi.fn(async () => jsonRes(makeOwnerRail({})));

		await act(async () => {
			root.render(<InboxRail selectedIssueId={null} onSelectIssue={() => {}} store={store} fetchImpl={fetchImpl} />);
		});
		expect(fetchImpl).not.toHaveBeenCalled();

		// Emit a burst of 6 invalidations spaced 100ms apart -> should NOT fire at 250ms while SSE is open
		await act(async () => {
			for (let i = 0; i < 6; i += 1) {
				if (i > 0) await vi.advanceTimersByTimeAsync(100);
				store.invalidateOwnerRail();
			}
			await vi.advanceTimersByTimeAsync(999);
		});
		expect(fetchImpl).toHaveBeenCalledTimes(0);

		// At 1000ms after last invalidation, the coalesced single refresh fires
		await act(async () => {
			await vi.advanceTimersByTimeAsync(1);
		});
		expect(fetchImpl).toHaveBeenCalledTimes(1);

		// Immediate follow-up invalidation during the 4s cooldown window is delayed until cooldown elapses
		await act(async () => {
			store.invalidateOwnerRail();
			await vi.advanceTimersByTimeAsync(3999);
		});
		expect(fetchImpl).toHaveBeenCalledTimes(1);

		await act(async () => {
			await vi.advanceTimersByTimeAsync(1);
		});
		expect(fetchImpl).toHaveBeenCalledTimes(2);
		resetOwnerRailRuntime(store);
	});

	it("keeps a closed plain-text user-posted issue visible in recent during optimistic read and after server refresh", async () => {
		const closedPlainPending = makeOwnerRailItem({
			id: "I9500",
			num: 9500,
			title: "纯文字交付已完成工单",
			status: "done",
			section: "pending",
			attentionKind: "unread",
			isUnread: true,
			manualUnread: false,
			hasUnreadDeliverable: false,
			openRequestCount: 0,
			latestVisibleSeq: 42,
			lastReadSeq: 0,
			ownerExposedAt: NOW - 5_000,
			lastActivityAt: NOW - 4_000,
		});
		const closedPlainRecent = makeOwnerRailItem({
			...closedPlainPending,
			section: "recent",
			attentionKind: null,
			isUnread: false,
			lastReadSeq: 42,
			lastReadAt: NOW - 4_000,
		});
		const store = new SyncStore();
		store.hydrate(makeBootstrap([makeIssue({
			id: "I9500",
			title: "纯文字交付已完成工单",
			status: "done",
			state: "done",
			ownerExposedAt: NOW - 5_000,
			latestUnreadSeq: 42,
			lastReadSeq: 0,
		})]));
		store.setOwnerRail(makeOwnerRail({ pending: [closedPlainPending], recent: [] }));

		const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
			const url = String(input);
			if (url.endsWith("/api/issues/I9500/read")) {
				return jsonRes({ ok: true, lastReadSeq: 42, lastReadAt: NOW - 4_000, manualUnread: false, latestUnreadSeq: 0 });
			}
			if (url === OWNER_RAIL_PATH) {
				return jsonRes(makeOwnerRail({ pending: [], recent: [closedPlainRecent] }), 200, { etag: '"rail-plain-recent"' });
			}
			return jsonRes({ ok: true });
		}) as unknown as typeof fetch;

		// 1. While viewing the clicked pending item, bounded read moves it to recent optimistically while anchoring it in reading until navigation
		await act(async () => {
			root.render(<InboxRail selectedIssueId="I9500" onSelectIssue={() => {}} store={store} fetchImpl={fetchImpl} />);
		});
		expect(container.querySelector('[data-inbox-item="I9500"]')?.getAttribute("data-inbox-zone")).toBe("pending");

		await act(async () => {
			await markIssueRead("I9500", { lastReadSeq: 42, lastReadAt: NOW - 4_000, clearManualUnread: false }, { store, fetchImpl });
			await Promise.resolve();
			await Promise.resolve();
		});
		// Store immediately reflects recent without vanishing, while InboxRail anchors the active reading row without jumping
		expect(store.getOwnerRail()?.pending).toHaveLength(0);
		expect(store.getOwnerRail()?.recent.map((it) => it.id)).toEqual(["I9500"]);
		expect(container.querySelector('[data-inbox-item="I9500"]')?.getAttribute("data-inbox-zone")).toBe("reading");

		// 2. Navigating back to Main Chat clears reading anchor and immediately displays I9500 in 近期处理 (recent) without reload
		await act(async () => {
			root.render(<InboxRail selectedIssueId={null} onSelectIssue={() => {}} store={store} fetchImpl={fetchImpl} />);
		});
		const recentRow = container.querySelector('[data-inbox-item="I9500"]');
		expect(recentRow).not.toBeNull();
		expect(recentRow?.getAttribute("data-inbox-zone")).toBe("recent");
		expect(container.textContent).toContain("近期处理");
		resetOwnerRailRuntime(store);
	});
});
