// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WireArtifactTab, WireIssueSummary, WireMessage } from "@/core/protocol/types.ts";
import {
	classifyIssue,
	groupIssuesByColumn,
	hasIssueRedDot,
	normalizeInboxSeq,
	resolveInboxMessageSeq,
	resolveMessageSeq,
} from "@/core/state/issue-classify.ts";
import { makeOwnerRail, railItemFromIssue, seedOwnerRail } from "../helpers/owner-rail.ts";
import { summarizeMainChatUnread } from "@/data/issue-feeds.ts";
import { ColdCache } from "@/data/cold-cache.ts";
import { markIssueRead } from "@/data/issue-approval.ts";
import { mergeIssueMessages } from "@/data/issue-replies.ts";
import type { SyncStore } from "@/data/sync-store.ts";
import { ArtifactsPane } from "@/features/artifacts/ArtifactsPane.tsx";
import { ChatPane } from "@/features/chat/ChatPane.tsx";
import { SettingsPage } from "@/features/settings/SettingsPage.tsx";
import { InboxRail, WorkbenchShell } from "@/features/workbench/index.ts";
import { viewMemory, writeMainChatSeen } from "@/ui/view-memory.ts";
import { makeIssue as makeIssueBase, makeStore as makeStoreBase } from "../helpers/fixtures.ts";

const NOW = Date.UTC(2026, 11, 16, 4, 0, 0);

const CUTOVER = NOW - 60_000;

function makeIssue(overrides: Partial<WireIssueSummary>): WireIssueSummary {
	return makeIssueBase({
		id: "I3573",
		title: "Test issue",
		status: "todo",
		state: "todo",
		assigneeId: "worker-1",
		ownerSignal: "quiet",
		notifyAt: 0,
		latestUnreadSeq: 0,
		lastReadSeq: 0,
		lastReadAt: 0,
		manualUnread: false,
		tabSeenAt: {},
		updatedAt: NOW - 10_000,
		...overrides,
	});
}

function makeStore(
	openIssues: WireIssueSummary[],
	recentMessages: WireMessage[] = [],
	unreadCutoverAt = CUTOVER,
): SyncStore {
	return makeStoreBase({
		epoch: "ep-i3573",
		seq: 20,
		serverTime: NOW,
		actors: [
			{ id: "root", name: "Leaf Agent", kind: "root", status: "idle", updatedAt: NOW },
			{ id: "worker-1", name: "控制台工作线", kind: "worker", status: "idle", updatedAt: NOW },
		],
		openIssues,
		recentMessages,
		unreadCutoverAt,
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
	takeRecords(): IntersectionObserverEntry[] {
		return [];
	}
	trigger(elements: Element[], isIntersecting = true): void {
		const entries = elements.map(
			(target) =>
				({
					target,
					isIntersecting,
					intersectionRatio: isIntersecting ? 1 : 0,
				}) as IntersectionObserverEntry,
		);
		this.cb(entries, this as unknown as IntersectionObserver);
	}
}

describe("Dominant artifact reveal, quick rail filters, and composite viewport read", () => {
	let container: HTMLDivElement;

	let root: Root;

	const origIO = globalThis.IntersectionObserver;

	beforeEach(() => {
			viewMemory.inboxTab = "pending";
			viewMemory.inboxQuery = "";
			viewMemory.scroll.clear();
			localStorage.clear();
			MockIntersectionObserver.instances = [];
			container = document.createElement("div");
			document.body.appendChild(container);
			root = createRoot(container);
		});

	afterEach(() => {
			act(() => root.unmount());
			container.remove();
			globalThis.IntersectionObserver = origIO;
			vi.useRealTimers();
			vi.restoreAllMocks();
		});

	it(
		"NB2-NB3: tablet explicit artifact open activates the document and clears targetTab 新 badge; " +
			"SettingsPage removes obsolete inboxViewMode",
		async () => {
			const settingsFetch = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200,
				headers: { "content-type": "application/json" } }));
			act(() => {
				root.render(<SettingsPage fetchImpl={settingsFetch} />);
			});
			expect(container.querySelector("[data-inbox-view-option]")).toBeNull();

			// Tablet viewport (960px < 1200px) opening artifact tab reveals the artifact AND passes tabSeen
			const readBodies: Array<Record<string, unknown>> = [];
			const tabletFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
				const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
				if (url.endsWith("/read")) {
					const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
					readBodies.push(body);
					return new Response(JSON.stringify({ ok: true, issueId: "I740", tabSeenAt: body.tabSeen ??
						{} }), { status: 200, headers: { "content-type": "application/json" } });
				}
				if (url.includes("/api/work-file")) {
					return new Response("# Spec", { status: 200, headers: { "content-type": "text/markdown" } });
				}
				return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } });
			}) as unknown as typeof fetch;
			vi.stubGlobal("fetch", tabletFetch);

			const tab: WireArtifactTab = { id: "path:deliver/spec.md", kind: "md", label: "spec.md",
				path: "deliver/spec.md", updatedAt: NOW - 1000 };
			const issue = makeIssue({
				id: "I740", title: "平板预览工单", hasArtifacts: true, artifactCount: 1,
				artifactTabs: [tab], tabSeenAt: {},
			});
			const store = makeStore([issue], []);
			const tabletCache = new ColdCache();
			let openTabletTab: (() => void) | null = null;
			await act(async () => {
				root.render(
					<WorkbenchShell
						store={store}
						viewportWidth={960}
						defaultSelectedIssueId="I740"
						issueDetailPanel={(ctx) => {
							openTabletTab = () => ctx.openArtifactTab(tab);
							return <div />;
						}}
						artifactsPanel={(ctx) => ctx.paneState.mode !== "three_pane" ? (
							<div data-tablet-artifacts="">
								<ArtifactsPane
									issue={ctx.selectedIssue}
									issueId={ctx.selectedIssueId ?? undefined}
									tabs={ctx.artifactTabs}
									activeTabId={ctx.activeArtifactTab?.id ?? null}
									visible={ctx.artifactsOpen}
									store={store}
									cache={tabletCache}
									fetchImpl={tabletFetch}
								/>
							</div>
						) : null}
						chatPanel={<div />}
					/>,
				);
				await Promise.resolve();
			});
			await act(async () => {
				openTabletTab?.();
				await Promise.resolve();
				await Promise.resolve();
				await Promise.resolve();
				await Promise.resolve();
			});
			// At 960px tablet width (< split threshold), opening an artifact opens the tab cleanly and marks tabSeen
			expect(container.querySelector("[data-workbench-shell]")?.getAttribute("data-artifacts-open")).toBe("true");
			expect(container.querySelector("[data-tablet-artifacts]")).not.toBeNull();
			expect(readBodies.some((b) => (b.tabSeen as Record<string, number> | undefined)?.["deliver/spec.md"] ===
				NOW - 1000)).toBe(true);
			expect(store.getIssueById("I740")?.tabSeenAt?.["deliver/spec.md"]).toBe(NOW - 1000);
		});

	it("InboxRail Owner-relevant filtering + Feishu quick tabs (全部 / 未读 / 等你拍板) + direct URL internal issue viewing",
		() => {
			const internalTodo = makeIssue({ id: "I3515", title: "内部待办单", status: "todo", state: "todo",
				assigneeId: "worker-1", ownerSignal: "quiet" });
			const internalDoing = makeIssue({ id: "I3699", title: "内部进行中单", status: "doing", state: "doing",
				assigneeId: "worker-1", ownerSignal: "quiet" });
			const internalParked = makeIssue({ id: "I3519", title: "内部已搁置单", status: "todo", state: "todo",
				assigneeId: "worker-1", ownerSignal: "quiet", deferUntil: -1 });
			const decisionIssue = makeIssue({ id: "I3650", title: "等你拍板工单", status: "doing", state: "doing",
				priority: 1, assigneeId: "user", ownerSignal: "needs_decision", notifyAt: NOW - 1_000 });
			const unreadNotify = makeIssue({ id: "I3651", title: "未读进度通知", status: "doing", state: "doing",
				priority: 1, assigneeId: "worker-1", ownerSignal: "notify", notifyAt: NOW - 2_000,
					latestUnreadSeq: 30, lastReadSeq: 20 });
			const readHistory = makeIssue({ id: "I3652", title: "已读 Owner 历史单", status: "doing",
				state: "doing", priority: 2, assigneeId: "worker-1", ownerSignal: "quiet", lastReadSeq: 15,
					lastReadAt: NOW - 5_000 });

			const allIssues = [internalTodo, internalDoing, internalParked, decisionIssue, unreadNotify, readHistory];
			// Kanban Board still shows ALL internal issues (todo / doing / parked)
			const groupedBoard = groupIssuesByColumn(allIssues, (i) => classifyIssue(i));
			expect(groupedBoard.todo.map((i) => i.id)).toContain("I3515");
			expect(groupedBoard.doing.map((i) => i.id)).toContain("I3699");
			expect(groupedBoard.parked.map((i) => i.id)).toContain("I3519");

			const store = makeStore(allIssues);
			seedOwnerRail(store, {
				pending: [
					railItemFromIssue(decisionIssue, { attentionKind: "needs_reply", openRequestCount: 1, isUnread: false }),
					railItemFromIssue(unreadNotify, { attentionKind: "unread", isUnread: true }),
				],
				recent: [railItemFromIssue(readHistory, { section: "recent", attentionKind: null, isUnread: false })],
			});
			act(() => {
				root.render(
					<WorkbenchShell
						store={store}
						viewportWidth={1440}
						defaultSelectedIssueId="I3515"
						issueDetailPanel={(ctx) => <div data-direct-issue={ctx.selectedIssueId ?? ""} />}
						artifactsPanel={<div />}
						chatPanel={<div />}
					/>,
				);
			});

			// Direct URL /issue/ renders cleanly without crashing or polluting InboxRail!
			expect(container.querySelector("[data-direct-issue='I3515']")).not.toBeNull();
			const ids = () => [...container.querySelectorAll("[data-inbox-item]")].map((el) => el.getAttribute(
				"data-inbox-item"));
			expect(ids()).toEqual(["I3650", "I3651", "I3652"]);
			expect(container.querySelector("[data-inbox-item='I3515']")).toBeNull();
			expect(container.querySelector("[data-inbox-item='I3699']")).toBeNull();
			expect(container.querySelector("[data-inbox-item='I3519']")).toBeNull();

			// Header attentionCount = 2 ( needs_decision + unread)
			expect(container.querySelector("[data-inbox-count]")?.textContent).toBe("2");

			// Option B rail tabs: 待处理 / 标记 / 已完成
			const tabs = [...container.querySelectorAll<HTMLButtonElement>("[data-inbox-tab]")];
			expect(tabs.map((t) => t.getAttribute("data-inbox-tab"))).toEqual(["pending", "flag", "done"]);
			expect(tabs[0]?.getAttribute("aria-selected")).toBe("true");
			expect(tabs[0]?.textContent).toContain("2");

			// Switch to 标记 -> empty until an issue is flagged
			act(() => {
				tabs[1]?.click();
			});
			expect(ids()).toEqual([]);
			expect(viewMemory.inboxTab).toBe("flag");

			// Switch to 已完成 -> empty when all issues are open
			act(() => {
				tabs[2]?.click();
			});
			expect(ids()).toEqual([]);
			expect(viewMemory.inboxTab).toBe("done");

			// Switch back to 待处理 -> all 3 Owner-relevant issues restored (2 pending + 1 recent handled below divider)
			act(() => {
				tabs[0]?.click();
			});
			expect(ids()).toEqual(["I3650", "I3651", "I3652"]);
		});

	it(
		"Bug #4 cross-layer: feed-mappers composite seq (1_000_000_000 + rawSeq) -> ChatPane viewport " +
			"markIssueRead -> new reply restores unread state",
		async () => {
			vi.useFakeTimers();
			globalThis.IntersectionObserver = MockIntersectionObserver as unknown as typeof IntersectionObserver;

			const COMPOSITE_BASE = 1_000_000_000;
			const RAW_SEQ_1 = 85_113;
			const RAW_SEQ_2 = 85_189;
			const postedBodies: Array<Record<string, unknown>> = [];

			const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
				const url = String(input);
				if (url.includes("/api/issues/owner-rail")) {
					const cur = store.getIssueById("I3713") ?? issue;
					const unread = (cur.latestUnreadSeq ?? 0) > (cur.lastReadSeq ?? 0);
					const item = railItemFromIssue(cur, {
						attentionKind: unread ? "unread" : null,
						section: unread ? "pending" : "recent",
						isUnread: unread,
						latestVisibleSeq: cur.latestUnreadSeq ?? RAW_SEQ_1,
						lastReadSeq: cur.lastReadSeq ?? 0,
					});
					return new Response(JSON.stringify(makeOwnerRail(unread ? { pending: [item] } : { recent: [
						item] })), { status: 200, headers: { "content-type": "application/json" } });
				}
				if (!url.endsWith("/read")) {
					return new Response(JSON.stringify({ ok: true, replies: [] }), { status: 200, headers: {
						"content-type": "application/json" } });
				}
				const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
				postedBodies.push(body);
				return new Response(
					JSON.stringify({ ok: true, issueId: "I3713", lastReadSeq: body.lastReadSeq ?? 0,
						manualUnread: false, tabSeenAt: {} }),
					{ status: 200, headers: { "content-type": "application/json" } },
				);
			});

			const issue = makeIssue({
				id: "I3713",
				title: "巡检未读编号错位工单",
				ownerSignal: "notify",
				latestUnreadSeq: RAW_SEQ_1,
				lastReadSeq: 0,
			});
			// Message as hydrated by /api/bootstrap from feed-mappers (`seq = INBOX_SEQ_BASE + rawSeq`)
			const bootstrapMsg: WireMessage = {
				id: `inbox:${RAW_SEQ_1}`,
				seq: COMPOSITE_BASE + RAW_SEQ_1,
				threadId: "issue:I3713",
				issueId: "I3713",
				senderId: "worker-1",
				role: "agent",
				signal: "notify",
				text: "第一条回复（来自 bootstrap feed-mappers）",
				createdAt: NOW - 20_000,
				seenAt: null,
			};
			const detailReply: WireMessage = {
				id: String(RAW_SEQ_1),
				seq: RAW_SEQ_1,
				threadId: "issue:I3713",
				issueId: "I3713",
				senderId: "worker-1",
				role: "agent",
				signal: "notify",
				text: "第一条回复（来自 /api/issues/:id）",
				createdAt: NOW - 20_000,
				seenAt: null,
			};
			// resolveInboxMessageSeq normalizes composite seq, while resolveMessageSeq preserves hist vs inbox namespaces
			expect(normalizeInboxSeq(COMPOSITE_BASE + RAW_SEQ_1)).toBe(RAW_SEQ_1);
			expect(resolveInboxMessageSeq(bootstrapMsg)).toBe(RAW_SEQ_1);
			expect(resolveMessageSeq(bootstrapMsg)).toBe(COMPOSITE_BASE + RAW_SEQ_1);
			expect(mergeIssueMessages([detailReply], [bootstrapMsg])).toHaveLength(1);

			// P2-1 regression: hist rowid N and inbox seq N MUST NOT collide in mergeIssueMessages or suppress Main Chat unread
			const histSameNum: WireMessage = {
				id: `m-${RAW_SEQ_1}`,
				seq: RAW_SEQ_1,
				threadId: "issue:I3713",
				issueId: "I3713",
				senderId: "agent1",
				role: "assistant",
				text: "历史 messages_meta 行（rowid = 85113）",
				createdAt: NOW - 40_000,
				seenAt: NOW - 35_000,
			};
			expect(resolveInboxMessageSeq(histSameNum)).toBe(0);
			expect(mergeIssueMessages([histSameNum], [bootstrapMsg])).toHaveLength(2);

			const mainHist: WireMessage = {
				id: "m-24394",
				seq: 24394,
				threadId: "main",
				issueId: null,
				senderId: "agent1",
				role: "assistant",
				text: "旧历史主对话消息",
				createdAt: NOW - 60_000,
				seenAt: null,
			};
			const mainInbox1: WireMessage = {
				id: "inbox:50",
				seq: COMPOSITE_BASE + 50,
				threadId: "main",
				issueId: null,
				senderId: "agent1",
				role: "assistant",
				text: "新装库第一条 inbox 回复",
				createdAt: NOW - 10_000,
				seenAt: null,
			};
			const mainInbox2Sse: WireMessage = {
				id: "inbox:51",
				threadId: "main",
				issueId: null,
				senderId: "agent1",
				role: "assistant",
				text: "实时 SSE 新 inbox 回复（无 seq 字段）",
				createdAt: NOW - 5_000,
				seenAt: null,
			};
			const beforeSeen = summarizeMainChatUnread([mainHist, mainInbox1], 0, { at: 0, seq: 0 });
			expect(beforeSeen.latestSeq).toBe(COMPOSITE_BASE + 50);
			writeMainChatSeen(beforeSeen.latestAt, beforeSeen.latestSeq);
			expect(viewMemory.mainChatSeenSeq).toBe(COMPOSITE_BASE + 50);
			const afterNewInbox = summarizeMainChatUnread([mainHist, mainInbox1, mainInbox2Sse], 0, {
				at: viewMemory.mainChatSeenAt,
				seq: viewMemory.mainChatSeenSeq,
			});
			expect(afterNewInbox.unreadCount).toBe(1);
			expect(afterNewInbox.latestSeq).toBe(COMPOSITE_BASE + 51);

			const store = makeStore([issue], [bootstrapMsg]);
			seedOwnerRail(store, {
				pending: [railItemFromIssue(issue, { attentionKind: "unread", isUnread: true,
					latestVisibleSeq: RAW_SEQ_1, lastReadSeq: 0 })],
			});
			act(() => {
				root.render(
					<div>
						<InboxRail store={store} selectedIssueId="I3713" onSelectIssue={() => {}} />
						<ChatPane store={store} issueId="I3713" selectedIssue={issue} messages={[bootstrapMsg]} />
					</div>,
				);
			});

			// The active issue remains unread until viewport read settles
			expect(hasIssueRedDot(store.getIssueById("I3713"))).toBe(true);
			expect(container.querySelector("[data-inbox-item='I3713']")?.getAttribute("data-inbox-unread")).toBe("true");

			// MessageList data-unread-seq MUST emit raw RAW_SEQ_1 (NOT 1000085113)
			const unreadEl = container.querySelector<HTMLElement>(`[data-unread-seq='${RAW_SEQ_1}']`);
			expect(unreadEl).not.toBeNull();
			expect(container.querySelector(`[data-unread-seq='${COMPOSITE_BASE + RAW_SEQ_1}']`)).toBeNull();

			const io = MockIntersectionObserver.instances[MockIntersectionObserver.instances.length - 1]!;
			act(() => {
				io.trigger([unreadEl!], true);
				vi.advanceTimersByTime(650);
			});
			await act(async () => {
				await Promise.resolve();
			});

			// Console MUST POST raw lastReadSeq = 85113 (NOT 1000085113!), clearing unread
			expect(postedBodies).toEqual([{ lastReadSeq: RAW_SEQ_1 }]);
			expect(store.getIssueById("I3713")?.lastReadSeq).toBe(RAW_SEQ_1);
			expect(hasIssueRedDot(store.getIssueById("I3713"))).toBe(false);
			expect(container.querySelector("[data-inbox-item='I3713']")?.getAttribute("data-inbox-unread")).toBe("false");

			// Now a new agent reply arrives with raw seq 85189 -> SSE invalidates owner-rail -> refreshed rail restores
			// unread state!
			act(() => {
				store.applyAction({
					seq: 55,
					op: "upsert",
					entityType: "issue",
					entityId: "I3713",
					payload: { ...store.getIssueById("I3713")!, latestUnreadSeq: RAW_SEQ_2 },
				});
			});
			await act(async () => {
				vi.advanceTimersByTime(60);
				await Promise.resolve();
				await Promise.resolve();
			});

			// Unread MUST return immediately (85189 > 85113)!
			expect(hasIssueRedDot(store.getIssueById("I3713"))).toBe(true);
			expect(container.querySelector("[data-inbox-item='I3713']")?.getAttribute("data-inbox-unread")).toBe("true");

			// Direct markIssueRead call with a legacy composite seq also normalizes before POST
			await act(async () => {
				await markIssueRead("I3713", { lastReadSeq: COMPOSITE_BASE + RAW_SEQ_2 }, { store });
			});
			expect(postedBodies[1]).toEqual({ lastReadSeq: RAW_SEQ_2 });
			expect(store.getIssueById("I3713")?.lastReadSeq).toBe(RAW_SEQ_2);

			// Main chat seen watermark preserves composite feed seq namespace (> hist rowids)
			writeMainChatSeen(NOW, COMPOSITE_BASE + RAW_SEQ_2);
			expect(viewMemory.mainChatSeenSeq).toBe(COMPOSITE_BASE + RAW_SEQ_2);

			fetchSpy.mockRestore();
		});
});
