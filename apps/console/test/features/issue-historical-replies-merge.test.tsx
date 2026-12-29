// @vitest-environment jsdom
import { resetReadingMemory } from "@/core/state/reading-memory.ts";
import { makeOwnerRailItem, seedOwnerRail } from "../helpers/owner-rail.ts";
import type { BootstrapResponse, WireIssueSummary, WireMessage } from "@/core/protocol/types.ts";
import { coldCache, ColdCache } from "@/data/cold-cache.ts";
import { issueDetailCacheKey } from "@/data/issue-feeds.ts";
import { mergeIssueMessages, normalizeIssueReplies } from "@/data/issue-replies.ts";
import { SyncStore } from "@/data/sync-store.ts";
import { ChatPane } from "@/features/chat/ChatPane.tsx";
import { IssueDetailPane } from "@/features/issue/IssueDetailPane.tsx";
import { WorkbenchShell } from "@/features/workbench/index.ts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { jsonRes, makeBootstrap as makeBootstrapBase, makeIssue as makeIssueBase } from "../helpers/fixtures.ts";
import { flushMicrotasks } from "../helpers/dom.ts";

const CUTOVER = 1_765_000_000_000;
const BODY_AT = CUTOVER + 10_000;
const REPLY_1_AT = BODY_AT + 60_000;
const REPLY_2_AT = BODY_AT + 120_000;

class MockIntersectionObserver {
	static instances: MockIntersectionObserver[] = [];
	callback: IntersectionObserverCallback;
	constructor(cb: IntersectionObserverCallback) {
		this.callback = cb;
		MockIntersectionObserver.instances.push(this);
	}
	observe() {}
	unobserve() {}
	disconnect() {}
	trigger(targets: Element[], isIntersecting: boolean) {
		const entries = targets.map((target) => ({
			target,
			isIntersecting,
			intersectionRatio: isIntersecting ? 1 : 0,
		})) as unknown as IntersectionObserverEntry[];
		this.callback(entries, this as unknown as IntersectionObserver);
	}
}

function makeIssue(overrides: Partial<WireIssueSummary> & { id: string }): WireIssueSummary {
	return makeIssueBase({
		title: `工单 ${overrides.id}`,
		state: "doing",
		status: "doing",
		priority: 1,
		assigneeId: "agent_worker",
		updatedAt: BODY_AT,
		bodyUpdatedAt: BODY_AT,
		bodyPreview: "正文摘要",
		...overrides,
	});
}

function makeBootstrap(overrides: Partial<BootstrapResponse> = {}): BootstrapResponse {
	return makeBootstrapBase({
		epoch: "ep-i3713",
		seq: 100,
		serverTime: REPLY_2_AT + 10_000,
		unreadCutoverAt: CUTOVER,
		actors: [
			{ id: "root", name: "Leaf Agent", kind: "root", status: "idle", updatedAt: BODY_AT },
			{ id: "agent_worker", name: "后端专家", kind: "worker", status: "idle", updatedAt: BODY_AT },
		],
		...overrides,
	});
}

describe("regression: ChatPane loads historical issue detail.replies and merges with live storeMessages", () => {
	let container: HTMLDivElement;
	let root: Root;
	const origIO = globalThis.IntersectionObserver;

	beforeEach(() => {
		localStorage.clear();
		resetReadingMemory(true);
		coldCache.clear();
		MockIntersectionObserver.instances = [];
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(() => {
		globalThis.IntersectionObserver = origIO;
		vi.useRealTimers();
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
		act(() => root.unmount());
		container.remove();
	});

	it.each([390, 780, 1440])("pending entry at %i focuses the latest unread without decorating messages after a reply",
		async (width) => {
		const issue = makeIssue({ id: "I3726", lastReadSeq: 10, latestUnreadSeq: 12 });
		const store = new SyncStore();
		store.hydrate(makeBootstrap({ openIssues: [issue], recentMessages: [] }));
		const item = makeOwnerRailItem({
			id: issue.id, attentionKind: "needs_reply", lastReadSeq: 10, latestVisibleSeq: 12,
			openRequests: [{ issueId: issue.id, inboxSeq: 11, requestNum: 1, requestRef: "Q1", senderId: "root",
				summary: "确认版本？",
				createdAt: REPLY_1_AT, resolvedAt: null, resolvedReason: null, resolvedBy: null, resolvedSourceSeq: null }],
		});
		seedOwnerRail(store, { pending: [item] });
		const messages: WireMessage[] = ["确认版本？", "先暂停发布", "我的回复"].map((text, i) => ({
			id: "inbox:" + (11 + i), threadId: "issue:I3726", issueId: issue.id, text,
			senderId: i === 2 ? "user" : "root", role: i === 2 ? "user" : "assistant", createdAt: REPLY_1_AT + i,
		}));
		vi.stubGlobal("fetch", vi.fn(async () => jsonRes({ ...issue, replies: [] })));
		act(() => {
			root.render(<WorkbenchShell store={store} viewportWidth={width} issueDetailPanel={<div>正文</div>}
				chatPanel={ctx => <ChatPane store={store} messages={messages} pendingVisit={ctx.pendingVisit}
					issueId={ctx.selectedIssueId}
					mobileMode={ctx.isMobile} onMobileSegmentChange={ctx.setMobileSegment} dockedTabs />} />);
		});
		const clickIssue = () => {
			if (!container.querySelector('[data-inbox-item="I3726"]')) {
				expect(container.querySelectorAll("[data-inbox-strip-item]")).toHaveLength(0);
				act(() => container.querySelector<HTMLButtonElement>("[data-inbox-collapse-toggle]")!.click());
			}
			act(() => container.querySelector<HTMLButtonElement>('[data-inbox-item="I3726"]')!.click());
		};
		clickIssue();
		await flushMicrotasks();
		const shell = container.querySelector("[data-workbench-shell]")!;
		expect(shell.querySelector("[data-message-list]")?.getAttribute("data-pending-target")).toBe("inbox:12");
		expect(shell.querySelector('[data-message-id="inbox:11"]')?.textContent).toContain("确认版本？");
		expect(shell.querySelector("[data-needs-reply]")).toBeNull();
		expect(shell.textContent).not.toContain("待你回复");
		expect(shell.textContent).toContain("以下为新消息");
		if (width === 390) {
			expect(shell.getAttribute("data-compact-pane")).toBe("chat");
			act(() => shell.querySelector<HTMLButtonElement>('[data-mobile-issue-tab="detail"]')!.click());
			expect(shell.getAttribute("data-compact-pane")).toBe("main");
		}
		if (width === 780) expect(shell.querySelector('[data-chat-overlay-open="true"]')).not.toBeNull();
		act(() => seedOwnerRail(store, { pending: [{ ...item, lastReadSeq: 12, isUnread: false }] }));
		clickIssue();
		await flushMicrotasks();
		expect(shell.querySelector("[data-message-list]")?.getAttribute("data-pending-target")).toBe("inbox:11");
		expect(shell.textContent).not.toContain("待你回复");
		const missing = { ...item.openRequests[0]!, inboxSeq: 5, summary: "原问已不在窗口" };
		act(() => seedOwnerRail(store, { pending: [{ ...item, lastReadSeq: 12, isUnread: false,
			openRequests: [missing] }] }));
		clickIssue();
		await flushMicrotasks();
		expect(shell.textContent).toContain("原问已不在窗口");
		expect(shell.textContent).not.toContain("待你回复");
		expect(shell.querySelector("[data-needs-reply]")).toBeNull();
		expect(shell.querySelector("[data-pending-target]")).toBeNull();
		act(() => seedOwnerRail(store, { recent: [{ ...item, attentionKind: null, section: "recent",
			openRequestCount: 0, openRequests: [] }] }));
		clickIssue();
		expect(shell.getAttribute("data-compact-pane")).toBe("main");
		expect(shell.querySelector("[data-pending-target]")).toBeNull();
	});

	it(
		"renders historical detail.replies when storeMessages has slid out of window, preserving " +
			"images, attachments, sender names, and unread progression",
		async () => {
		vi.useFakeTimers();
		globalThis.IntersectionObserver = MockIntersectionObserver as unknown as typeof IntersectionObserver;

		const issue = makeIssue({
			id: "I3726",
			title: "中途上下文提醒 + 100% 熔断",
			ownerSignal: "notify",
			lastReadSeq: 84000,
			latestUnreadSeq: 84992,
		});
		// Global sliding window only contains messages from an unrelated issue ( replies slid out!)
		const unrelatedMsg: WireMessage = {
			id: "inbox:90001",
			seq: 90001,
			threadId: "issue:I9999",
			issueId: "I9999",
			senderId: "root",
			role: "assistant",
			text: "其他工单的新消息",
			createdAt: REPLY_2_AT + 5_000,
		};
		const store = new SyncStore();
		store.hydrate(makeBootstrap({ openIssues: [issue], recentMessages: [unrelatedMsg] }));

		const readCalls: Array<{ url: string; body: Record<string, unknown> }> = [];
		const detailReplies = [
			{
				id: "84827",
				ref: "inbox:84827",
				seq: 84827,
				sender_id: "agent_worker",
				from: "agent_worker",
				kind: "report",
				about: "I3726",
				text: "已完成 Bench 实测，附截图与报告：\n\n![压测截图](/api/attachments/bench.png)\n\n[详细报告.pdf](/api/attachments/report.pdf)",
				at: REPLY_1_AT,
				seenAt: null,
				signal: "notify",
			},
			{
				id: "84992",
				ref: "inbox:84992",
				seq: 84992,
				sender_id: "agent_worker",
				from: "agent_worker",
				kind: "report",
				about: "I3726",
				text: "第二条历史补充结论，已挂待拍板。",
				at: REPLY_2_AT,
				seenAt: null,
				signal: "notify",
			},
		];

		const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			if (url === "/api/issues/I3726") {
				return jsonRes({ ...issue, body: "工单正文", replies: detailReplies });
			}
			if (url.endsWith("/read")) {
				const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
				readCalls.push({ url, body });
				return jsonRes({ ok: true, issueId: "I3726", lastReadSeq: body.lastReadSeq, manualUnread: false });
			}
			return jsonRes({ ok: true });
		}) as unknown as typeof fetch;

		vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
			const url = String(input);
			if (url.endsWith("/read")) {
				const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
				readCalls.push({ url, body });
				return jsonRes({ ok: true, issueId: "I3726", lastReadSeq: body.lastReadSeq, manualUnread: false });
			}
			return fetchImpl(input, init);
		});

		const cache = new ColdCache();
		act(() => {
			root.render(<ChatPane store={store} selectedIssue={issue} issueId="I3726" cache={cache} fetchImpl={fetchImpl} />);
		});
		await flushMicrotasks();

		// Both historical replies rendered (never stuck on 暂无工单回复)
		const articles = [...container.querySelectorAll<HTMLElement>("article[data-message-id]")];
		expect(articles).toHaveLength(2);
		expect(container.textContent).not.toContain("暂无工单回复");
		expect(container.textContent).toContain("已完成 Bench 实测");
		expect(container.textContent).toContain("第二条历史补充结论");
		// Sender display name resolved from store.actors
		expect(articles[0]!.textContent).toContain("后端专家");
		// Image & attachment link rendered intact
		const img = container.querySelector<HTMLImageElement>('img[src="/api/attachments/bench.png"]');
		expect(img).not.toBeNull();
		const link = container.querySelector<HTMLAnchorElement>('a[href="/api/attachments/report.pdf"]');
		expect(link?.textContent).toContain("详细报告.pdf");
		// Unread divider + viewport unread progression work for historical replies
		expect(container.querySelector("[data-unread-divider]")?.textContent).toContain("以下为新消息");
		const unreadEl = container.querySelector<HTMLElement>('[data-unread-seq="84992"]');
		expect(unreadEl).not.toBeNull();
		const io = MockIntersectionObserver.instances[MockIntersectionObserver.instances.length - 1]!;
		act(() => {
			io.trigger([unreadEl!], true);
			vi.advanceTimersByTime(300);
		});
		expect(readCalls).toEqual([{ url: "/api/issues/I3726/read", body: { lastReadSeq: 84992 } }]);
		expect(store.getIssueById("I3726")?.lastReadSeq).toBe(84992);
	});

	it(
		"deduplicates overlapping detail.replies and storeMessages by seq/id and appends live SSE " +
			"messages stably without extra fetches",
		async () => {
		const issue = makeIssue({ id: "I3726", latestUnreadSeq: 84992, lastReadSeq: 84992 });
		// Store only holds the second reply (using inbox: prefix) while 84827 slid out of window
		const storeReply2: WireMessage = {
			id: "inbox:84992",
			seq: 84992,
			threadId: "issue:I3726",
			issueId: "I3726",
			senderId: "agent_worker",
			senderName: "后端专家",
			role: "agent",
			text: "第二条历史补充结论（实时窗口内）",
			createdAt: REPLY_2_AT,
		};
		const store = new SyncStore();
		store.hydrate(makeBootstrap({ openIssues: [issue], recentMessages: [storeReply2] }));

		const fetchImpl = vi.fn(async () =>
			jsonRes({
				...issue,
				body: "工单正文",
				replies: [
					{ id: "84827", ref: "inbox:84827", seq: 84827, sender_id: "agent_worker", kind: "report",
						about: "I3726", text: "第一条已滑出窗口的历史回复", at: REPLY_1_AT },
					{ id: "84992", ref: "inbox:84992", seq: 84992, sender_id: "agent_worker", kind: "report",
						about: "I3726", text: "第二条历史补充结论（旧文案）", at: REPLY_2_AT },
				],
			}),
		) as unknown as typeof fetch;

		const cache = new ColdCache();
		act(() => {
			root.render(<ChatPane store={store} selectedIssue={issue} issueId="I3726" cache={cache} fetchImpl={fetchImpl} />);
		});
		await flushMicrotasks();

		// Exactly 2 deduplicated bubbles in chronological order; live store copy wins for 84992
		let articles = [...container.querySelectorAll<HTMLElement>("article[data-message-id]")];
		expect(articles).toHaveLength(2);
		expect(articles[0]!.textContent).toContain("第一条已滑出窗口的历史回复");
		expect(articles[1]!.textContent).toContain("第二条历史补充结论（实时窗口内）");
		expect(fetchImpl).toHaveBeenCalledTimes(1);

		// Live SSE reply arrives -> appended in order, zero duplicate /api/issues/ refetch
		act(() => {
			store.applyAction({
				seq: 101,
				op: "upsert",
				entityType: "message",
				entityId: "inbox:85010",
				payload: {
					id: "inbox:85010",
					seq: 85010,
					threadId: "issue:I3726",
					issueId: "I3726",
					senderId: "agent_worker",
					senderName: "后端专家",
					role: "agent",
					signal: "notify",
					text: "第三条实时 SSE 回复",
					createdAt: REPLY_2_AT + 30_000,
				},
			});
		});
		await flushMicrotasks();

		articles = [...container.querySelectorAll<HTMLElement>("article[data-message-id]")];
		expect(articles).toHaveLength(3);
		expect(articles[2]!.textContent).toContain("第三条实时 SSE 回复");
		expect(fetchImpl).toHaveBeenCalledTimes(1);
	});

	it(
		"works consistently in desktop and mobile layouts without duplicate requests",
		async () => {
		const issue = makeIssue({ id: "I3726" });
		const store = new SyncStore();
		store.hydrate(makeBootstrap({ openIssues: [issue], recentMessages: [] }));

		const requestedUrls: string[] = [];
		const repliesPayload = [
			{ id: "84827", seq: 84827, sender_id: "agent_worker", kind: "report", about: "I3726",
				text: "历史回复一", at: REPLY_1_AT },
			{ id: "84992", seq: 84992, sender_id: "user", kind: "user", about: "I3726", text: "历史回复二", at: REPLY_2_AT },
		];
		const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
			const url = String(input);
			requestedUrls.push(url);
			if (url.includes("replies=none")) {
				return jsonRes({
					...issue,
					body: "工单正文",
					replies: [],
					replyMeta: repliesPayload.map((r) => ({ id: r.id, createdAt: r.at })),
				});
			}
			return jsonRes({ ...issue, body: "工单正文", replies: repliesPayload });
		}) as unknown as typeof fetch;
		vi.stubGlobal("fetch", fetchImpl);

		// 1. Desktop 3-pane: IssueDetailPane keeps the body clear AND docked ChatPane renders both replies
		act(() => {
			root.render(
				<WorkbenchShell
					store={store}
					selectedIssueId="I3726"
					viewportWidth={1440}
					issueDetailPanel={(ctx) => <IssueDetailPane issueId={ctx.selectedIssueId!} store={store}
						cache={coldCache} fetchImpl={fetchImpl} />}
					chatPanel={(ctx) => <ChatPane selectedIssue={ctx.selectedIssue ?? null} issueId={ctx.selectedIssueId}
						dockedTabs store={store} cache={coldCache} fetchImpl={fetchImpl} />}
				/>,
			);
		});
		await flushMicrotasks();

		expect(container.querySelector("[data-issue-spec-drift]")).toBeNull();
		const chatPane = container.querySelector("[data-chat-pane]")!;
		expect(chatPane.textContent).toContain("历史回复一");
		expect(chatPane.textContent).toContain("历史回复二");
		expect(requestedUrls.filter((u) => u === "/api/issues/I3726")).toHaveLength(1);

		// Switching dock tab 主对话 -> 当前工单 reuses ColdCache (0 duplicate GETs)
		act(() => container.querySelector<HTMLButtonElement>('[data-dock-chat-tab="main"]')?.click());
		act(() => container.querySelector<HTMLButtonElement>('[data-dock-chat-tab="issue"]')?.click());
		await flushMicrotasks();
		expect(requestedUrls.filter((u) => u === "/api/issues/I3726")).toHaveLength(1);
		expect(container.querySelector("[data-chat-pane]")?.textContent).toContain("历史回复一");

		// 2. Mobile viewport (<768px) also renders full replies with 0 duplicate GETs
		act(() => {
			root.render(
				<WorkbenchShell
					store={store}
					selectedIssueId="I3726"
					viewportWidth={375}
					compactPane="chat"
					issueDetailPanel={(ctx) => <IssueDetailPane issueId={ctx.selectedIssueId!} store={store}
						cache={coldCache} fetchImpl={fetchImpl} />}
					chatPanel={(ctx) => <ChatPane selectedIssue={ctx.selectedIssue ?? null} issueId={ctx.selectedIssueId}
						mobileMode store={store} cache={coldCache} fetchImpl={fetchImpl} />}
				/>,
			);
		});
		await flushMicrotasks();
		expect(container.querySelector("[data-chat-pane]")?.textContent).toContain("历史回复一");
		expect(container.querySelector("[data-chat-pane]")?.textContent).toContain("历史回复二");
		expect(requestedUrls.filter((u) => u === "/api/issues/I3726")).toHaveLength(1);
	});

	it("prevents race conditions and stale flashes when rapidly switching between issues", async () => {
		const issueA = makeIssue({ id: "I3726", title: "工单 A" });
		const issueB = makeIssue({ id: "I3727", title: "工单 B" });
		const issueC = makeIssue({ id: "I3728", title: "工单 C" });
		const store = new SyncStore();
		store.hydrate(makeBootstrap({ openIssues: [issueA, issueB, issueC], recentMessages: [] }));

		let resolveA!: (res: Response) => void;
		let resolveB!: (res: Response) => void;
		const fetchImpl = vi.fn((input: RequestInfo | URL) => {
			const url = String(input);
			if (url === "/api/issues/I3726") {
				return new Promise<Response>((resolve) => { resolveA = resolve; });
			}
			if (url === "/api/issues/I3727") {
				return new Promise<Response>((resolve) => { resolveB = resolve; });
			}
			return new Promise<Response>(() => {});
		}) as unknown as typeof fetch;

		const cache = new ColdCache();
		// Open (slow fetch in flight), then rapidly switch to
		act(() => {
			root.render(<ChatPane store={store} selectedIssue={issueA} issueId="I3726" cache={cache} fetchImpl={fetchImpl} />);
		});
		act(() => {
			root.render(<ChatPane store={store} selectedIssue={issueB} issueId="I3727" cache={cache} fetchImpl={fetchImpl} />);
		});

		// resolves first
		await act(async () => {
			resolveB(jsonRes({
				...issueB,
				replies: [{ id: "201", seq: 201, sender_id: "agent_worker", kind: "report", about: "I3727",
					text: "工单 B 专属历史回复", at: REPLY_1_AT }],
			}));
			await Promise.resolve();
			await Promise.resolve();
		});
		expect(container.textContent).toContain("工单 B 专属历史回复");

		// Stale fetch resolves late -> MUST NOT clobber !
		await act(async () => {
			resolveA(jsonRes({
				...issueA,
				replies: [{ id: "101", seq: 101, sender_id: "agent_worker", kind: "report", about: "I3726",
					text: "迟到的工单 A 历史回复", at: REPLY_1_AT }],
			}));
			await Promise.resolve();
			await Promise.resolve();
		});
		expect(container.textContent).toContain("工单 B 专属历史回复");
		expect(container.textContent).not.toContain("迟到的工单 A 历史回复");

		// Switch to uncached -> immediately clears messages (zero stale flash while loading!)
		act(() => {
			root.render(<ChatPane store={store} selectedIssue={issueC} issueId="I3728" cache={cache} fetchImpl={fetchImpl} />);
		});
		expect(container.textContent).not.toContain("工单 B 专属历史回复");
		expect(container.textContent).toContain("正在加载工单回复…");
	});

	it("P1-1: reads payload.clientMutationId and clears optimistic pending state when server reply arrives", async () => {
		const issue = makeIssue({ id: "I3726" });
		const store = new SyncStore();
		store.hydrate(makeBootstrap({ openIssues: [issue], recentMessages: [] }));
		store.addOptimisticMessage("cm-p1-1", {
			id: "opt:cm-p1-1",
			threadId: "issue:I3726",
			issueId: "I3726",
			role: "user",
			senderId: "user",
			senderName: "你",
			text: "收到，按方案 A 执行",
			createdAt: REPLY_1_AT,
			clientMutationId: "cm-p1-1",
			pending: true,
		});

		const serverReplyRaw = {
			id: "85005",
			ref: "inbox:85005",
			seq: 85005,
			sender_id: "user",
			kind: "user",
			about: "I3726",
			text: "收到，按方案 A 执行",
			payload: { text: "收到，按方案 A 执行", clientMutationId: "cm-p1-1" },
			at: REPLY_1_AT + 50,
		};
		const normalized = normalizeIssueReplies([serverReplyRaw], "I3726");
		expect(normalized).toHaveLength(1);
		expect(normalized[0]?.clientMutationId).toBe("cm-p1-1");

		const merged = mergeIssueMessages(normalized, store.getRecentMessages());
		expect(merged).toHaveLength(1);
		expect(merged[0]?.id).toBe("inbox:85005");
		expect(merged[0]?.seq).toBe(85005);
		expect(merged[0]?.pending).toBeUndefined();

		const fetchImpl = vi.fn(async () => jsonRes({ ...issue, replies: [serverReplyRaw] })) as unknown as typeof fetch;
		const cache = new ColdCache();
		act(() => {
			root.render(<ChatPane store={store} selectedIssue={issue} issueId="I3726" cache={cache} fetchImpl={fetchImpl} />);
		});
		await flushMicrotasks();

		const articles = [...container.querySelectorAll<HTMLElement>("article[data-message-id]")];
		expect(articles).toHaveLength(1);
		expect(articles[0]?.getAttribute("data-message-id")).toBe("inbox:85005");
		expect(articles[0]?.getAttribute("data-message-pending")).toBeNull();
		expect(container.textContent).not.toContain("发送中…");
	});

	it(
		"P1-2: returns loading=true on Render 1 for uncached or stale-cached issues so visitAnchorRef " +
			"preserves 以下为新消息 and first-unread scroll stop",
		async () => {
		const readMsg: WireMessage = {
			id: "inbox:84000",
			seq: 84000,
			threadId: "issue:I3726",
			issueId: "I3726",
			senderId: "user",
			role: "user",
			text: "之前的已读提问",
			createdAt: BODY_AT + 1_000,
		};
		const freshReplies = [
			{ id: "84827", ref: "inbox:84827", seq: 84827, sender_id: "agent_worker", kind: "report",
				about: "I3726", text: "第一条未读历史回复", at: REPLY_1_AT, seenAt: null, signal: "notify" },
			{ id: "84992", ref: "inbox:84992", seq: 84992, sender_id: "agent_worker", kind: "report",
				about: "I3726", text: "第二条未读历史回复", at: REPLY_2_AT, seenAt: null, signal: "notify" },
		];

		// Case A: uncached issue where store already has a non-unread message on Render 1
		const issueA = makeIssue({ id: "I3726", updatedAt: REPLY_2_AT, ownerSignal: "notify",
			lastReadSeq: 84000, latestUnreadSeq: 84992 });
		const storeA = new SyncStore();
		storeA.hydrate(makeBootstrap({ openIssues: [issueA], recentMessages: [readMsg] }));
		let resolveUncached!: (res: Response) => void;
		const fetchUncached = vi.fn(() => new Promise<Response>((resolve) => { resolveUncached =
			resolve; })) as unknown as typeof fetch;

		act(() => {
			root.render(<ChatPane store={storeA} selectedIssue={issueA} issueId="I3726" cache={new ColdCache()}
				fetchImpl={fetchUncached} />);
		});
		// Render 1 had only readMsg, but loading=true kept visitAnchorRef unlocked until fetch completes
		await act(async () => {
			resolveUncached(jsonRes({ ...issueA, replies: freshReplies }));
			await Promise.resolve();
			await Promise.resolve();
		});
		const dividerA = container.querySelector("[data-unread-divider]");
		const firstUnreadA = container.querySelector<HTMLElement>('[data-unread-seq="84827"]');
		expect(dividerA?.textContent).toContain("以下为新消息");
		expect(firstUnreadA).not.toBeNull();
		expect(dividerA?.nextElementSibling).toBe(firstUnreadA);
		expect(container.querySelector<HTMLDivElement>("[data-message-list] .overflow-y-auto")?.scrollTop).toBe(96);

		// Case B: stale-cached issue switched into while store already has a non-unread message
		const issueB = makeIssue({ id: "I3729", updatedAt: REPLY_2_AT, ownerSignal: "notify",
			lastReadSeq: 84000, latestUnreadSeq: 84992 });
		const readMsgB: WireMessage = { ...readMsg, id: "inbox:84000", threadId: "issue:I3729", issueId: "I3729" };
		const storeB = new SyncStore();
		storeB.hydrate(makeBootstrap({ openIssues: [issueB], recentMessages: [readMsgB] }));
		const staleCache = new ColdCache();
		staleCache.set(issueDetailCacheKey("I3729", true), { ...issueB, updatedAt: BODY_AT, replies: [] });

		let resolveStale!: (res: Response) => void;
		const fetchStale = vi.fn(() => new Promise<Response>((resolve) => { resolveStale =
			resolve; })) as unknown as typeof fetch;

		act(() => {
			root.render(<ChatPane store={storeB} selectedIssue={issueB} issueId="I3729" cache={staleCache}
				fetchImpl={fetchStale} />);
		});
		expect(fetchStale).toHaveBeenCalledTimes(1);
		await act(async () => {
			resolveStale(jsonRes({
				...issueB,
				replies: freshReplies.map((r) => ({ ...r, about: "I3729" })),
			}));
			await Promise.resolve();
			await Promise.resolve();
		});
		const dividerB = container.querySelector("[data-unread-divider]");
		const firstUnreadB = container.querySelector<HTMLElement>('[data-unread-seq="84827"]');
		expect(dividerB?.textContent).toContain("以下为新消息");
		expect(firstUnreadB).not.toBeNull();
		expect(dividerB?.nextElementSibling).toBe(firstUnreadB);
		expect(container.querySelector<HTMLDivElement>("[data-message-list] .overflow-y-auto")?.scrollTop).toBe(96);
	});
});
