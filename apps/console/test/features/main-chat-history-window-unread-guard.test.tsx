// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "@/app/App.tsx";
import type { BootstrapResponse, WireIssueSummary, WireMessage } from "@/core/protocol/types.ts";
import { draftKeyForThread, writeDraftQuote } from "@/core/state/drafts.ts";
import { readingSessions, readView, saveView } from "@/core/state/reading-memory.ts";
import { coldCache } from "@/data/cold-cache.ts";
import { syncEngine } from "@/data/sync-engine.ts";
import { syncStore } from "@/data/sync-store.ts";
import { viewMemory } from "@/ui/view-memory.ts";
import { flushLazy } from "../helpers/dom.ts";
import { makeBootstrap as makeBootstrapBase, makeIssue as makeIssueBase } from "../helpers/fixtures.ts";
import { makeOwnerRail, railItemFromIssue, seedOwnerRail } from "../helpers/owner-rail.ts";

const NOW = Date.UTC(2026, 11, 22, 8, 0, 0);
const EPOCH = "ep-i5109";

function setViewportWidth(width: number): void {
	Object.defineProperty(window, "innerWidth", { value: width, configurable: true, writable: true });
}

function setInputValue(input: HTMLInputElement, value: string): void {
	Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
	input.dispatchEvent(new Event("input", { bubbles: true }));
}

function makeIssue(id: string): WireIssueSummary {
	return makeIssueBase({
		id,
		title: `工单 ${id}`,
		status: "doing",
		state: "doing",
		priority: 1,
		assigneeId: "agent1",
		ownerSignal: "notify",
		updatedAt: NOW - 5_000,
	});
}

function makeMainMsg(n: number, text: string, role: "user" | "assistant" = "assistant", at = NOW -
	5_000 + n): WireMessage {
	return {
		id: `inbox:${n}`,
		seq: 1_000_000_000 + n,
		threadId: "main",
		issueId: null,
		senderId: role === "user" ? "user" : "agent1",
		senderName: role === "user" ? "你" : "Leaf Agent",
		role,
		text,
		createdAt: at,
		seenAt: null,
	};
}

function makeBootstrap(recentMessages: WireMessage[], openIssues: WireIssueSummary[] = [makeIssue(
	"I5109")]): BootstrapResponse {
	return makeBootstrapBase({
		epoch: EPOCH,
		dbEpoch: EPOCH,
		seq: 320,
		serverTime: NOW,
		onboardingDone: true,
		actors: [{ id: "agent1", name: "Leaf Agent", kind: "root", status: "idle", updatedAt: NOW - 1_000 }],
		openIssues,
		recentMessages,
		unreadCutoverAt: NOW - 60_000,
	});
}

const HISTORY_FEED = [
	{ ref: "inbox:11", seq: 1_000_000_011, kind: "report", from: "agent1", to: "user", at: NOW -
		3_600_000, text: "R-003 远古历史交接记录正文" },
	{ ref: "inbox:12", seq: 1_000_000_012, kind: "report", from: "agent1", to: "user", at: NOW -
		3_599_000, text: "R-003 后续历史补充" },
];

async function openHistoryViaCmdK(container: HTMLElement): Promise<void> {
	act(() => {
		window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", metaKey: true, bubbles: true }));
	});
	await flushLazy(() => document.querySelector("[data-command-palette] input") !== null);
	act(() => setInputValue(document.querySelector<HTMLInputElement>("[data-command-palette] input")!, "R-003"));
	await flushLazy(() => document.querySelector('[data-command-item="inbox:inbox:11"]') !== null);
	act(() => document.querySelector<HTMLElement>('[data-command-item="inbox:inbox:11"]')!.click());
	await flushLazy(() => container.textContent?.includes("正在查看历史消息") === true && container.querySelector(
		'[data-message-id="inbox:11"]') !== null);
}

describe("Main chat history window must not mark new or existing unread main-chat messages as read", () => {
	let container: HTMLDivElement;
	let root: Root;

	beforeEach(() => {
		viewMemory.overviewIssueId = null;
		viewMemory.inboxTab = "pending";
		viewMemory.inboxQuery = "";
		viewMemory.mainChatSeenAt = 0;
		viewMemory.mainChatSeenSeq = 0;
		viewMemory.scroll.clear();
		readingSessions.clear();
		localStorage.clear();
		window.history.replaceState(null, "", "/");
		setViewportWidth(1280);

		vi.spyOn(syncEngine, "start").mockImplementation(() => {});
		vi.spyOn(syncEngine, "stop").mockImplementation(() => {});
		vi.spyOn(syncEngine, "onAuthChange").mockImplementation(() => {});

		vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
			const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href
				: input.url, location.href);
			if (url.pathname === "/api/search" && url.searchParams.get("view") === "console") {
				return Response.json({
					hits: [{ id: "inbox:11", feed_seq: 1_000_000_011, kind: "inbox", sender_id: "agent1",
						target_actor_id: "user", title: "R-003 远古历史", snippet: "R-003 远古历史交接记录正文" }],
				});
			}
			if (url.pathname === "/api/feed" && url.searchParams.get("scope") === "main") {
				const before = url.searchParams.get("before");
				const after = url.searchParams.get("after");
				const feed = HISTORY_FEED.filter((item) => (before ? item.seq < Number(before) : after
					? item.seq > Number(after) : true));
				return Response.json({ feed });
			}
			if (url.pathname === "/api/issues/owner-rail") {
				return Response.json(syncStore.getOwnerRail() ?? makeOwnerRail());
			}
			const issueMatch = url.pathname.match(/^\/api\/issues\/(I\d+)$/);
			if (issueMatch) {
				const found = syncStore.getIssueById(issueMatch[1]!) ?? makeIssue(issueMatch[1]!);
				return Response.json({ ...found, body: "工单详情正文" });
			}
			if (url.pathname === "/api/session") return Response.json({ authRequired: false, authenticated: true });
			if (url.pathname === "/api/settings") return Response.json({ settings: {}, fields: [], models: [] });
			if (url.pathname === "/api/issues/owner-rail") return Response.json({ items: [] });
			if (url.pathname === "/api/onboarding/status") return Response.json({ configured: true, onboardingCompleted: true });
			return Response.json({ code: "NOT_FOUND", error: `Not found: ${url.pathname}` }, { status: 404 });
		});

		coldCache.clear();
		syncStore.reset();
		syncStore.setAuthState({ checked: true, authenticated: true });

		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(() => {
		act(() => root.unmount());
		container.remove();
		readingSessions.clear();
		viewMemory.scroll.clear();
		vi.restoreAllMocks();
	});

	it("discards the old history window before a reused sequence can be deleted in the new workspace", async () => {
		syncStore.hydrate(makeBootstrap([makeMainMsg(315, "最近消息")]));
		act(() => root.render(<App />));
		await flushLazy(() => container.querySelector('[data-message-id="inbox:315"]') !== null);
		await openHistoryViaCmdK(container);
		const oldButton = container.querySelector<HTMLButtonElement>(
			'[data-message-id="inbox:11"] button[aria-label="删除消息"]')!;
		expect(oldButton).not.toBeNull();

		act(() => syncStore.hydrate({ ...makeBootstrap([makeMainMsg(11, "重置后的新消息")]), dbEpoch: "new" }));
		vi.spyOn(window, "confirm").mockReturnValue(true);
		await act(async () => oldButton.click());
		expect(vi.mocked(fetch).mock.calls.filter(([, init]) => init?.method === "DELETE")).toEqual([]);
		expect(container.textContent).not.toContain("远古历史交接记录正文");
		expect(container.querySelector('[data-message-id="inbox:11"]')?.textContent).toContain("重置后的新消息");
	});

	it(
		"1) desktop Cmd+K history window: new main-chat reply keeps mainChatSeen unchanged, preserves " +
			"left/right unread badges across issue switch & reload, and clears after returning to latest",
		async () => {
		const issue = makeIssue("I5109");
		syncStore.hydrate(makeBootstrap([
			makeMainMsg(315, "本月能否按上次的结论继续？H814", "user", NOW - 4_000),
			makeMainMsg(316, "收到，正在核查 3 月库存。", "assistant", NOW - 3_000),
		], [issue]));
		seedOwnerRail(syncStore, { pending: [railItemFromIssue(issue, { attentionKind: "needs_reply",
			openRequestCount: 1 })] });

		act(() => root.render(<App />));
		await flushLazy(() => container.querySelector('[data-message-id="inbox:316"]') !== null);
		expect(viewMemory.mainChatSeenSeq).toBe(1_000_000_316);
		expect(container.querySelector("[data-inbox-main-unread]")).toBeNull();

		await openHistoryViaCmdK(container);

		// New main-chat reply arrives while user is stopped in 「正在查看历史消息」
		act(() => {
			syncStore.applyAction({
				seq: 321,
				op: "upsert",
				entityType: "message",
				entityId: "inbox:317",
				payload: makeMainMsg(317, "紧急提醒 H814：3 月库存含作废票，必须暂停。", "assistant", NOW - 1_000),
			});
		});

		expect(container.querySelector("[data-message-list]")?.textContent).not.toContain("紧急提醒 H814");
		expect(viewMemory.mainChatSeenSeq).toBe(1_000_000_316);
		expect(localStorage.getItem("leaf.mainChatSeen.v1")).toContain('"seq":1000000316');
		expect(container.querySelector<HTMLElement>("[data-inbox-main-chat]")?.dataset.active).toBe("true");
		expect(container.querySelector("[data-inbox-main-unread]")?.getAttribute("data-inbox-main-unread")).toBe("1");

		// Switch directly from history window to issue -> left rail & right dock tab keep unread indicator
		act(() => container.querySelector<HTMLButtonElement>('[data-inbox-item="I5109"]')!.click());
		await flushLazy(() => container.querySelector('[data-issue-detail-pane="I5109"]') !== null &&
			container.querySelector('[data-chat-tab="main"]') !== null);
		expect(viewMemory.mainChatSeenSeq).toBe(1_000_000_316);
		expect(container.querySelector("[data-inbox-main-unread]")?.getAttribute("data-inbox-main-unread")).toBe("1");
		expect(container.querySelector('[data-chat-tab="main"] [aria-label="主对话未读"]')).not.toBeNull();

		// Simulate page reload on /issue/ (clear in-memory viewMemory, keep localStorage)
		act(() => root.unmount());
		viewMemory.mainChatSeenAt = 0;
		viewMemory.mainChatSeenSeq = 0;
		root = createRoot(container);
		act(() => root.render(<App />));
		await flushLazy(() => container.querySelector('[data-issue-detail-pane="I5109"]') !== null &&
			container.querySelector('[data-chat-tab="main"]') !== null);
		expect(container.querySelector("[data-inbox-main-unread]")?.getAttribute("data-inbox-main-unread")).toBe("1");
		expect(container.querySelector('[data-chat-tab="main"] [aria-label="主对话未读"]')).not.toBeNull();

		// Navigate back to latest main chat -> unread clears and watermark advances to 1000000317
		act(() => container.querySelector<HTMLButtonElement>("[data-inbox-main-chat]")!.click());
		await flushLazy(() => container.querySelector('[data-message-id="inbox:317"]') !== null);
		expect(viewMemory.mainChatSeenSeq).toBe(1_000_000_317);
		expect(localStorage.getItem("leaf.mainChatSeen.v1")).toContain('"seq":1000000317');
		expect(container.querySelector("[data-inbox-main-unread]")).toBeNull();
	}, 20_000);

	it(
		"2) desktop issue view with 5 existing unread main-chat messages: Cmd+K jumping straight to " +
			"old history preserves all 5 unread until clicking 「回到最新消息」",
		async () => {
		const issue = makeIssue("I5109");
		localStorage.setItem("leaf.mainChatSeen.v1", JSON.stringify({ at: NOW - 10_000, seq: 1_000_000_310,
			dbEpoch: EPOCH }));
		window.history.replaceState(null, "", "/issue/I5109");
		syncStore.hydrate(makeBootstrap([
			makeMainMsg(310, "旧的已读消息", "assistant", NOW - 10_000),
			makeMainMsg(311, "未读回复 1", "assistant", NOW - 5_000),
			makeMainMsg(312, "未读回复 2", "assistant", NOW - 4_000),
			makeMainMsg(313, "未读回复 3", "assistant", NOW - 3_000),
			makeMainMsg(314, "未读回复 4", "assistant", NOW - 2_000),
			makeMainMsg(315, "未读回复 5", "assistant", NOW - 1_000),
		], [issue]));
		saveView("main", { chat: { id: "inbox:310", offset: 12, top: 120 } });

		act(() => root.render(<App />));
		await flushLazy(() => container.querySelector('[data-issue-detail-pane="I5109"]') !== null);
		expect(container.querySelector("[data-inbox-main-unread]")?.getAttribute("data-inbox-main-unread")).toBe("5");

		await openHistoryViaCmdK(container);
		expect(viewMemory.mainChatSeenSeq).toBe(1_000_000_310);
		expect(localStorage.getItem("leaf.mainChatSeen.v1")).toContain('"seq":1000000310');
		expect(container.querySelector("[data-inbox-main-unread]")?.getAttribute("data-inbox-main-unread")).toBe("5");

		const returnBtn = Array.from(container.querySelectorAll("button")).find((b) => b.textContent === "回到最新消息")!;
		expect(returnBtn).toBeDefined();
		act(() => returnBtn.click());
		await flushLazy(() => !container.textContent?.includes("正在查看历史消息") && container.querySelector(
			'[data-message-id="inbox:315"]') !== null);
		expect(readView("main")?.chat).toBe("bottom");
		expect(viewMemory.mainChatSeenSeq).toBe(1_000_000_315);
		expect(localStorage.getItem("leaf.mainChatSeen.v1")).toContain('"seq":1000000315');
		expect(container.querySelector("[data-inbox-main-unread]")).toBeNull();
	}, 20_000);

	it(
		"3) mobile (390px) Cmd+K history window: new reply does not advance mainChatSeen or pop ghost " +
			"pending hint, and 「回到最新消息」 marks read",
		async () => {
		setViewportWidth(390);
		window.history.replaceState(null, "", "/chat");
		const issue = makeIssue("I5109");
		syncStore.hydrate(makeBootstrap([makeMainMsg(316, "移动端最新已读消息", "assistant", NOW - 3_000)], [issue]));
		seedOwnerRail(syncStore, { pending: [railItemFromIssue(issue, { attentionKind: "needs_reply",
			openRequestCount: 1 })] });

		act(() => root.render(<App />));
		await flushLazy(() => container.querySelector('[data-message-id="inbox:316"]') !== null);
		expect(viewMemory.mainChatSeenSeq).toBe(1_000_000_316);

		await openHistoryViaCmdK(container);
		act(() => {
			syncStore.applyAction({
				seq: 322,
				op: "upsert",
				entityType: "message",
				entityId: "inbox:317",
				payload: makeMainMsg(317, "移动端新到达重要回复", "assistant", NOW - 1_000),
			});
		});

		expect(viewMemory.mainChatSeenSeq).toBe(1_000_000_316);
		expect(localStorage.getItem("leaf.mainChatSeen.v1")).toContain('"seq":1000000316');
		expect(document.querySelector('[data-contextual-hint="pending"]')).toBeNull();

		const returnBtn = Array.from(container.querySelectorAll("button")).find((b) => b.textContent === "回到最新消息")!;
		act(() => returnBtn.click());
		await flushLazy(() => !container.textContent?.includes("正在查看历史消息") && container.querySelector(
			'[data-message-id="inbox:317"]') !== null);
		expect(viewMemory.mainChatSeenSeq).toBe(1_000_000_317);
	}, 20_000);

	it("4) quote-jump history window (quoteAnchor): new reply keeps unread intact until exiting via left-rail 「主对话」",
		async () => {
		writeDraftQuote(draftKeyForThread("main"), {
			scopeKey: draftKeyForThread("main"),
			sourceMessageId: "inbox:11",
			sourceSeq: 1_000_000_011,
			authorLabel: "Leaf Agent",
			excerpt: "R-003 远古历史交接记录正文",
		});
		syncStore.hydrate(makeBootstrap([makeMainMsg(316, "近期主对话消息", "assistant", NOW - 3_000)]));

		act(() => root.render(<App />));
		await flushLazy(() => container.querySelector('[data-quote-jump="inbox:11"]') !== null);
		expect(viewMemory.mainChatSeenSeq).toBe(1_000_000_316);

		act(() => container.querySelector<HTMLButtonElement>('[data-quote-jump="inbox:11"]')!.click());
		await flushLazy(() => container.textContent?.includes("正在查看历史消息") === true && container.querySelector(
			'[data-message-id="inbox:11"]') !== null);

		act(() => {
			syncStore.applyAction({
				seq: 323,
				op: "upsert",
				entityType: "message",
				entityId: "inbox:317",
				payload: makeMainMsg(317, "引用跳转历史窗期间到达的新回复", "assistant", NOW - 1_000),
			});
		});

		expect(viewMemory.mainChatSeenSeq).toBe(1_000_000_316);
		expect(container.querySelector("[data-inbox-main-unread]")?.getAttribute("data-inbox-main-unread")).toBe("1");

		// Clicking left-rail 「主对话」 exits quote-jump history window and marks latest reply read
		act(() => container.querySelector<HTMLButtonElement>("[data-inbox-main-chat]")!.click());
		await flushLazy(() => !container.textContent?.includes("正在查看历史消息") && container.querySelector(
			'[data-message-id="inbox:317"]') !== null);
		expect(viewMemory.mainChatSeenSeq).toBe(1_000_000_317);
		expect(container.querySelector("[data-inbox-main-unread]")).toBeNull();
	}, 20_000);
});
