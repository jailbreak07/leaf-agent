// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
	BootstrapResponse,
	OwnerRailProjection,
	WireActor,
	WireIssueSummary,
	WireOwnerRailItem,
} from "@/core/protocol/types.ts";
import { classifyIssue } from "@/core/state/issue-classify.ts";
import { coldCache } from "@/data/cold-cache.ts";
import { resetOwnerRailRuntime } from "@/data/owner-rail.ts";
import { SyncStore } from "@/data/sync-store.ts";
import { ConversationsPage } from "@/features/conversations/ConversationsPage.tsx";
import { IssueHeaderBar } from "@/features/issue/IssueHeaderBar.tsx";
import { KanbanBoard } from "@/features/monitor/KanbanBoard.tsx";
import { InboxRail } from "@/features/workbench/InboxRail.tsx";
import { viewMemory } from "@/ui/view-memory.ts";
import { makeBootstrap as makeBootstrapBase, makeIssue as makeIssueBase } from "../helpers/fixtures.ts";

const NOW = Date.UTC(2026, 11, 25, 10, 0, 0);

function makeIssue(overrides: Partial<WireIssueSummary> & { starred?: boolean } = {}): WireIssueSummary {
	return makeIssueBase({
		id: "I5452",
		title: "Starred state sync issue",
		status: "doing",
		state: "doing",
		priority: 1,
		assigneeId: "agent1",
		updatedAt: NOW - 1_000,
		notifyAt: NOW - 1_000,
		...overrides,
	});
}

function makeRailItem(overrides: Partial<WireOwnerRailItem> = {}): WireOwnerRailItem {
	return {
		id: "I5452",
		num: 5452,
		title: "Starred state sync issue",
		status: "doing",
		priority: 1,
		projectId: null,
		assigneeId: "agent1",
		deferUntil: null,
		createdBy: "user",
		createdAt: NOW - 10_000,
		updatedAt: NOW - 1_000,
		ownerExposedAt: NOW - 10_000,
		section: "recent",
		attentionKind: null,
		openRequestCount: 0,
		openRequests: [],
		latestOpenRequestAt: 0,
		latestVisibleSeq: 0,
		lastReadSeq: 0,
		lastReadAt: 0,
		manualUnread: false,
		starred: false,
		isUnread: false,
		lastActivityAt: NOW - 1_000,
		latestClose: null,
		result: null,
		...overrides,
	};
}

function makeRail(items: { pending?: WireOwnerRailItem[]; recent?: WireOwnerRailItem[] }): OwnerRailProjection {
	const pending = items.pending ?? [];
	const recent = items.recent ?? [];
	return {
		pending,
		recent,
		counts: {
			pending: pending.length,
			pendingNeedsReply: pending.filter((i) => i.attentionKind === "needs_reply").length,
			pendingUnread: pending.filter((i) => i.attentionKind === "unread").length,
			recent: recent.length,
			unread: [...pending, ...recent].filter((i) => i.isUnread).length,
			totalExposed: pending.length + recent.length,
		},
	};
}

function jsonResp(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json" },
	});
}

async function flushMicrotasks(turns = 4): Promise<void> {
	for (let i = 0; i < turns; i += 1) await Promise.resolve();
}

describe(
	"regressions: server-backed starred sync, cancelled archive/kanban visibility, and parked issues in ConversationsPage",
	() => {
	let container: HTMLDivElement;
	let root: Root;

	beforeEach(() => {
		localStorage.clear();
		coldCache.clear();
		viewMemory.inboxTab = "pending";
		viewMemory.overviewIssueId = null;
		viewMemory.scroll.clear();
		Object.defineProperty(window, "innerWidth", { value: 1440, configurable: true, writable: true });
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(() => {
		vi.restoreAllMocks();
		act(() => root.unmount());
		container.remove();
	});

	it(
		"persists star/unstar via POST /api/issues/:id/read, hydrates server starred:true on clean " +
			"device, unstars cleanly against stale localStorage, and rolls back on failure",
		async () => {
		// Stale localStorage has flagged from an older browser session, while server says is NOT starred and IS starred.
		localStorage.setItem("leaf.pref.flaggedIssues", JSON.stringify(["I5452"]));

		const store = new SyncStore();
		const issueA = makeIssue({ id: "I5452", title: "本地脏标记单", starred: false });
		const issueB = makeIssue({ id: "I6001", title: "跨设备服务端星标单", starred: true });
		store.hydrate(makeBootstrapBase({
			epoch: "ep-i5452-star",
			seq: 10,
			serverTime: NOW,
			openIssues: [issueA, issueB],
		} as Partial<BootstrapResponse>));
		store.setOwnerRail(makeRail({
			recent: [
				makeRailItem({ id: "I5452", num: 5452, title: "本地脏标记单", starred: false }),
				makeRailItem({ id: "I6001", num: 6001, title: "跨设备服务端星标单", starred: true }),
			],
		}));

		const starPosts: Array<{ url: string; body: Record<string, unknown> }> = [];
		let serverStarById: Record<string, boolean> = { I5452: false, I6001: true };
		let failNextPost = false;

		const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			if (init?.method === "POST" && /\/api\/issues\/([^/]+)\/read$/.test(url)) {
				const id = decodeURIComponent(/\/api\/issues\/([^/]+)\/read$/.exec(url)![1]!);
				const parsed = JSON.parse(String(init.body ?? "{}")) as { starred?: boolean };
				starPosts.push({ url, body: parsed });
				if (failNextPost) {
					failNextPost = false;
					return jsonResp({ error: "db busy" }, 503);
				}
				if (typeof parsed.starred === "boolean") serverStarById[id] = parsed.starred;
				return jsonResp({ ok: true, seq: 20, issueId: id, starred: serverStarById[id] });
			}
			if (url.includes("/api/issues/owner-rail")) {
				return jsonResp(makeRail({
					recent: [
						makeRailItem({ id: "I5452", num: 5452, title: "本地脏标记单", starred: serverStarById.I5452 }),
						makeRailItem({ id: "I6001", num: 6001, title: "跨设备服务端星标单", starred: serverStarById.I6001 }),
					],
				}));
			}
			if (url.includes("/api/issues?state=closed")) {
				return jsonResp({ issues: [] });
			}
			return jsonResp({});
		});
		vi.stubGlobal("fetch", fetchMock);

		// 1. Server starred:false overrides stale localStorage; server starred:true appears in 「标记」 tab immediately.
		expect(store.getIssueById("I5452")?.flagged).toBe(false);
		expect(store.getIssueById("I6001")?.flagged).toBe(true);

		await act(async () => {
			root.render(
				<div>
					<InboxRail selectedIssueId="I6001" onSelectIssue={() => {}} store={store}
						fetchImpl={fetchMock as unknown as typeof fetch} />
					<IssueHeaderBar
						issueId="I6001"
						isModal={false}
						backLabel="收件箱"
						stateMeta={classifyIssue(issueB)}
						effectiveIssue={store.getIssueById("I6001")}
						store={store}
						fetchImpl={fetchMock as unknown as typeof fetch}
					/>
				</div>,
			);
			await flushMicrotasks();
		});

		await act(async () => {
			container.querySelector<HTMLButtonElement>('[data-inbox-tab="flag"]')?.click();
			await flushMicrotasks();
		});
		expect(container.querySelector('[data-inbox-item="I6001"]')).not.toBeNull();
		expect(container.querySelector('[data-inbox-item="I5452"]')).toBeNull();

		// 2. Unstarring server-starred from IssueHeaderBar sends { starred: false } and removes it from 「标记」 tab.
		await act(async () => {
			container.querySelector<HTMLButtonElement>("[data-issue-more-trigger]")?.click();
			await flushMicrotasks();
		});
		expect(container.querySelector("[data-menu-flag]")?.textContent).toContain("取消标记");

		await act(async () => {
			container.querySelector<HTMLButtonElement>("[data-menu-flag]")?.click();
			await flushMicrotasks();
		});
		expect(starPosts).toEqual([{ url: "/api/issues/I6001/read", body: { starred: false } }]);
		expect(store.getIssueById("I6001")?.flagged).toBe(false);
		expect(store.getOwnerRailItemById("I6001")?.starred).toBe(false);
		expect(container.querySelector('[data-inbox-item="I6001"]')).toBeNull();

		// Re-open menu on to verify IssueHeaderBar reactively flipped to "标记".
		await act(async () => {
			container.querySelector<HTMLButtonElement>("[data-issue-more-trigger]")?.click();
			await flushMicrotasks();
		});
		expect(container.querySelector("[data-menu-flag]")?.textContent).toBe("标记");

		// 3. Starring failure rolls back store, ownerRail, and localStorage cleanly.
		failNextPost = true;
		await act(async () => {
			container.querySelector<HTMLButtonElement>("[data-menu-flag]")?.click();
			await flushMicrotasks();
		});
		expect(starPosts).toHaveLength(2);
		expect(starPosts[1]).toEqual({ url: "/api/issues/I6001/read", body: { starred: true } });
		expect(store.getIssueById("I6001")?.flagged).toBe(false);
		expect(store.getOwnerRailItemById("I6001")?.starred).toBe(false);
		expect(container.querySelector('[data-inbox-item="I6001"]')).toBeNull();

		resetOwnerRailRuntime(store);
	});

	it("shows cancelled issues with an 已取消 badge in InboxRail 已完成/标记 tabs and KanbanBoard 已完成（近期）", async () => {
		const store = new SyncStore();
		store.hydrate(makeBootstrapBase({ epoch: "ep-i5452-cancelled", seq: 30, serverTime: NOW, openIssues: [] }));
		store.setOwnerRail(makeRail({
			recent: [
				makeRailItem({ id: "I7002", num: 7002, title: "已取消且标星", status: "cancelled", starred: true,
					lastActivityAt: NOW - 500 }),
			],
		}));

		const requestedUrls: string[] = [];
		const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
			const url = String(input);
			requestedUrls.push(url);
			if (url.includes("/api/issues?state=closed")) {
				return jsonResp({
					issues: [
						{ id: "I7001", title: "正常完成工单", status: "done", state: "done", priority: 2, updatedAt: NOW -
							1_000, starred: false },
						{ id: "I7002", title: "已取消且标星", status: "cancelled", state: "cancelled", priority: 1,
							updatedAt: NOW - 500, starred: true },
					],
				});
			}
			if (url.includes("/api/issues/owner-rail")) {
				return jsonResp(makeRail({
					recent: [
						makeRailItem({ id: "I7002", num: 7002, title: "已取消且标星", status: "cancelled", starred: true,
							lastActivityAt: NOW - 500 }),
					],
				}));
			}
			return jsonResp({ issues: [] });
		});
		vi.stubGlobal("fetch", fetchMock);

		// 1. InboxRail 「已完成」 and 「标记」 tabs both include cancelled with "已取消" label.
		await act(async () => {
			root.render(<InboxRail selectedIssueId={null} onSelectIssue={() => {}} store={store}
				fetchImpl={fetchMock as unknown as typeof fetch} />);
			await flushMicrotasks();
		});
		await act(async () => {
			container.querySelector<HTMLButtonElement>('[data-inbox-tab="done"]')?.click();
			await flushMicrotasks();
		});
		expect(requestedUrls.some((u) => u.includes("/api/issues?state=closed&sort=updated&limit=30"))).toBe(true);
		expect(container.querySelector('[data-inbox-item="I7001"]')).not.toBeNull();
		expect(container.querySelector('[data-inbox-item="I7002"]')).not.toBeNull();
		expect(container.querySelector('[data-inbox-status="I7002"]')?.textContent).toBe("已取消");

		await act(async () => {
			container.querySelector<HTMLButtonElement>('[data-inbox-tab="flag"]')?.click();
			await flushMicrotasks();
		});
		expect(container.querySelector('[data-inbox-item="I7002"]')).not.toBeNull();
		expect(container.querySelector('[data-inbox-status="I7002"]')?.textContent).toBe("已取消");

		// 2. KanbanBoard 「已完成（近期）」 column includes cancelled with [data-kanban-cancelled] badge.
		await act(async () => {
			root.render(<KanbanBoard store={store} fetchImpl={fetchMock as unknown as typeof fetch} />);
			await flushMicrotasks();
		});
		const closedCol = container.querySelector('[data-kanban-column="closed"]');
		expect(closedCol).not.toBeNull();
		expect(closedCol?.querySelector('[data-kanban-card="I7001"]')).not.toBeNull();
		expect(closedCol?.querySelector('[data-kanban-card="I7002"]')).not.toBeNull();
		expect(closedCol?.querySelector('[data-kanban-cancelled="I7002"]')?.textContent).toBe("已取消");

		resetOwnerRailRuntime(store);
	});

	it("keeps parked linked issues visible in ConversationsPage for single-issue workers, multi-issue actors, and root",
		async () => {
		localStorage.setItem("leaf.chat.issuesOpen", "true");
		const store = new SyncStore();
		const actors: WireActor[] = [
			{ id: "agent1", name: "Master", kind: "root", status: "idle", updatedAt: NOW - 1_000 },
			{ id: "w-single", name: "单工单助手", kind: "worker", status: "idle", parentId: "agent1",
				issueId: "I8001", updatedAt: NOW - 2_000 },
			{ id: "w-multi", name: "多工单助手", kind: "worker", status: "running", parentId: "agent1",
				issueId: "I8002", updatedAt: NOW - 1_500 },
		];
		const openIssues: WireIssueSummary[] = [
			makeIssue({ id: "I8001", title: "仅搁置工单", status: "todo", state: "todo", assigneeId: "w-single",
				deferUntil: -1, updatedAt: NOW - 2_000 }),
			makeIssue({ id: "I8002", title: "进行中主工单", status: "doing", state: "doing", assigneeId: "w-multi",
				updatedAt: NOW - 1_500 }),
			makeIssue({ id: "I8003", title: "同助手搁置工单", status: "todo", state: "todo", assigneeId: "w-multi",
				deferUntil: -1, updatedAt: NOW - 1_800 }),
			makeIssue({ id: "I8004", title: "主控搁置工单", status: "todo", state: "todo", assigneeId: "agent1",
				deferUntil: -1, updatedAt: NOW - 1_200 }),
		];
		store.hydrate(makeBootstrapBase({ epoch: "ep-i5452-parked", seq: 40, serverTime: NOW, actors, openIssues }));

		const fetchMock = vi.fn(async () => jsonResp({ agents: actors }));
		vi.stubGlobal("fetch", fetchMock);

		// 1. Single parked issue worker: parked stays linked in conversation context.
		let singleSeenIds: string[] = [];
		await act(async () => {
			root.render(
				<ConversationsPage
					actorId="w-single"
					onSelectActor={() => {}}
					onOpenIssue={() => {}}
					store={store}
					renderConversation={(ctx) => {
						singleSeenIds = ctx.issues.map((i) => i.id);
						return <div data-conv-issues={singleSeenIds.join(",")} />;
					}}
				/>,
			);
			await flushMicrotasks();
		});
		expect(singleSeenIds).toEqual(["I8001"]);

		// 2. Multi-issue worker: BranchSummary shows BOTH doing and parked ("已搁置").
		await act(async () => {
			root.render(
				<ConversationsPage
					actorId="w-multi"
					onSelectActor={() => {}}
					onOpenIssue={() => {}}
					store={store}
					renderConversation={(ctx) => <div>{ctx.headerTrailing}</div>}
				/>,
			);
			await flushMicrotasks();
		});
		expect(container.querySelector('[data-linked-issue="I8002"]')).not.toBeNull();
		const parkedMultiEl = container.querySelector('[data-linked-issue="I8003"]');
		expect(parkedMultiEl).not.toBeNull();
		expect(parkedMultiEl?.textContent).toContain("已搁置");

		// 3. Root actor: parked assigned to root appears in BranchSummary.
		await act(async () => {
			root.render(
				<ConversationsPage
					actorId="agent1"
					onSelectActor={() => {}}
					onOpenIssue={() => {}}
					store={store}
					renderConversation={(ctx) => <div>{ctx.headerTrailing}</div>}
				/>,
			);
			await flushMicrotasks();
		});
		const parkedRootEl = container.querySelector('[data-linked-issue="I8004"]');
		expect(parkedRootEl).not.toBeNull();
		expect(parkedRootEl?.textContent).toContain("已搁置");
	});
});
