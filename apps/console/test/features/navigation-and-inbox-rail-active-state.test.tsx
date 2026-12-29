// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "@/app/App.tsx";
import type { BootstrapResponse, WireIssueDetail, WireIssueSummary } from "@/core/protocol/types.ts";
import { coldCache } from "@/data/cold-cache.ts";
import { syncEngine } from "@/data/sync-engine.ts";
import { syncStore, SyncStore } from "@/data/sync-store.ts";
import { makeOwnerRail, railItemFromIssue, seedOwnerRail } from "../helpers/owner-rail.ts";
import { ChatPane } from "@/features/chat/ChatPane.tsx";
import { InboxRail, WorkbenchShell } from "@/features/workbench/index.ts";
import { viewMemory } from "@/ui/view-memory.ts";
import { flushLazy } from "../helpers/dom.ts";
import { makeBootstrap as makeBootstrapBase, makeIssue as makeIssueBase } from "../helpers/fixtures.ts";

const NOW = Date.UTC(2026, 11, 19, 12, 0, 0);

function makeIssue(id: string, overrides: Partial<WireIssueSummary> = {}): WireIssueSummary {
	return makeIssueBase({
		id,
		title: `工单 ${id}`,
		status: "doing",
		state: "doing",
		priority: 1,
		assigneeId: "agent1",
		ownerSignal: "notify",
		updatedAt: NOW - 5_000,
		...overrides,
	});
}

function makeBootstrap(overrides: Partial<BootstrapResponse> = {}): BootstrapResponse {
	return makeBootstrapBase({
		epoch: "ep-nav-inbox",
		seq: 30,
		serverTime: NOW,
		onboardingDone: true,
		actors: [
			{ id: "agent1", name: "Leaf Agent", kind: "root", status: "idle", updatedAt: NOW - 5_000 },
			{ id: "del-sim-worker1", name: "Worker Alpha", kind: "worker", status: "running", issueId: "I4311",
				updatedAt: NOW - 1_000 },
		],
		openIssues: [
			makeIssue("I4311", { title: "第一张测试工单", updatedAt: NOW - 1_000 }),
			makeIssue("I4315", { title: "第二张测试工单", updatedAt: NOW - 2_000 }),
			makeIssue("I4316", { title: "第三张测试工单", updatedAt: NOW - 3_000 }),
		],
		unreadCutoverAt: NOW - 60_000,
		...overrides,
	});
}

function makeIssueDetail(issue: WireIssueSummary): WireIssueDetail {
	return {
		...issue,
		body: `正文内容，引用自身 [[${issue.id}]]。`,
	};
}

function setViewportWidth(width: number): void {
	Object.defineProperty(window, "innerWidth", { value: width, configurable: true, writable: true });
}

function mockScrollMetrics(scrollEl: HTMLDivElement, getScrollHeight: () => number, clientHeight: number) {
	let top = 0;
	Object.defineProperty(scrollEl, "clientHeight", { configurable: true, get: () => clientHeight });
	Object.defineProperty(scrollEl, "scrollHeight", { configurable: true, get: getScrollHeight });
	Object.defineProperty(scrollEl, "scrollTop", {
		configurable: true,
		get: () => top,
		set: (v: number) => {
			const maxTop = Math.max(0, getScrollHeight() - clientHeight);
			top = Math.max(0, Math.min(maxTop, v));
		},
	});
	scrollEl.getBoundingClientRect = () =>
		({
			width: 320,
			height: clientHeight,
			top: 0,
			left: 0,
			right: 320,
			bottom: clientHeight,
			x: 0,
			y: 0,
			toJSON() {},
		}) as DOMRect;
}

describe("Console Navigation & InboxRail state-machine regressions", () => {
	let container: HTMLDivElement;
	let root: Root;

	beforeEach(() => {
		viewMemory.overviewIssueId = null;
		viewMemory.inboxTab = "pending";
		viewMemory.inboxQuery = "";
		viewMemory.mainChatSeenAt = 0;
		viewMemory.mainChatSeenSeq = 0;
		viewMemory.scroll.clear();
		localStorage.clear();
		window.history.replaceState(null, "", "/");
		setViewportWidth(1440);

		vi.spyOn(syncEngine, "start").mockImplementation(() => {});
		vi.spyOn(syncEngine, "stop").mockImplementation(() => {});
		vi.spyOn(syncEngine, "onAuthChange").mockImplementation(() => {});

		vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
			if (url.includes("/api/issues/owner-rail")) {
				return new Response(JSON.stringify(syncStore.getOwnerRail() ?? makeOwnerRail()), {
					status: 200,
					headers: { "content-type": "application/json" },
				});
			}
			const issueMatch = url.match(/\/api\/issues\/(I\d+)/);
			if (issueMatch) {
				const id = issueMatch[1]!;
				const found = syncStore.getIssueById(id) ?? makeIssue(id);
				return new Response(JSON.stringify(makeIssueDetail(found)), {
					status: 200,
					headers: { "content-type": "application/json" },
				});
			}
			if (url.includes("/api/artifacts")) {
				return new Response(JSON.stringify({ ok: true, items: [] }), {
					status: 200,
					headers: { "content-type": "application/json" },
				});
			}
			if (url.includes("/api/session")) {
				return new Response(JSON.stringify({ authRequired: false, authenticated: true }), {
					status: 200,
					headers: { "content-type": "application/json" },
				});
			}
			if (url.includes("/api/settings")) {
				return new Response(JSON.stringify({ settings: {}, fields: [] }), {
					status: 200,
					headers: { "content-type": "application/json" },
				});
			}
			if (url.includes("/api/actors/")) {
				return new Response(JSON.stringify({ ok: true, messages: [] }), {
					status: 200,
					headers: { "content-type": "application/json" },
				});
			}
			return new Response(JSON.stringify({ ok: true, issues: [], more: false }), {
				status: 200,
				headers: { "content-type": "application/json" },
			});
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
		viewMemory.scroll.clear();
		vi.restoreAllMocks();
	});

	it("(desktop): branch conversation /chat/:actorId neither highlights left-rail 「主对话」 nor clears main-chat unread",
		async () => {
		syncStore.hydrate(
			makeBootstrap({
				recentMessages: [
					{
						id: "m-main-15",
						seq: 15,
						threadId: "main",
						issueId: null,
						senderId: "agent1",
						senderName: "Leaf Agent",
						role: "assistant",
						text: "主对话未读消息 1",
						createdAt: NOW - 2_000,
						seenAt: null,
					},
				],
			}),
		);
		window.history.replaceState(null, "", "/chat/del-sim-worker1");

		act(() => {
			root.render(<App />);
		});
		await flushLazy(() => container.querySelector("[data-chat-page-shell]") !== null);

		const mainChatBtn = container.querySelector<HTMLButtonElement>("[data-inbox-main-chat]");
		expect(mainChatBtn).not.toBeNull();
		expect(mainChatBtn?.dataset.active).toBe("false");
		expect(mainChatBtn?.getAttribute("aria-current")).toBeNull();
		expect(container.querySelector("[data-inbox-main-unread]")?.getAttribute("data-inbox-main-unread")).toBe("1");
		expect(viewMemory.mainChatSeenSeq).toBe(0);
		expect(localStorage.getItem("leaf.mainChatSeen.v1")).toBeNull();

		// A second main-chat reply arriving while on branch chat increments unread without clearing it
		act(() => {
			syncStore.applyAction({
				seq: 31,
				op: "upsert",
				entityType: "message",
				entityId: "m-main-16",
				payload: {
					id: "m-main-16",
					seq: 16,
					threadId: "main",
					issueId: null,
					senderId: "agent1",
					senderName: "Leaf Agent",
					role: "assistant",
					text: "主对话未读消息 2",
					createdAt: NOW - 1_000,
					seenAt: null,
				},
			});
		});
		expect(container.querySelector("[data-inbox-main-unread]")?.getAttribute("data-inbox-main-unread")).toBe("2");
		expect(viewMemory.mainChatSeenSeq).toBe(0);

		// Explicitly clicking left-rail 「主对话」 switches to main chat, highlights it, and clears unread
		act(() => {
			mainChatBtn!.click();
		});
		await flushLazy(() => container.querySelector<HTMLElement>("[data-chat-pane]")?.dataset.chatContext === "main");
		expect(container.querySelector<HTMLElement>("[data-inbox-main-chat]")?.dataset.active).toBe("true");
		expect(container.querySelector("[data-inbox-main-unread]")).toBeNull();
		expect(viewMemory.mainChatSeenSeq).toBe(16);
	});

	it(
		"(mobile + narrow overlay): hidden ChatPane never clears main-chat unread on phone inbox or " +
			"collapsed 768-795px overlay",
		async () => {
		// 1. Mobile inbox (<768px) with full App + real ChatPane wired
		setViewportWidth(390);
		syncStore.hydrate(
			makeBootstrap({
				recentMessages: [
					{
						id: "m-mob-1",
						seq: 21,
						threadId: "main",
						issueId: null,
						senderId: "agent1",
						role: "assistant",
						text: "移动端主对话新消息",
						createdAt: NOW - 2_000,
						seenAt: null,
					},
				],
			}),
		);
		window.history.replaceState(null, "", "/");

		act(() => {
			root.render(<App />);
		});
		await flushLazy(() => container.querySelector("[data-inbox-main-chat]") !== null);

		expect(container.querySelector("[data-workbench-shell]")?.getAttribute("data-compact-pane")).toBe("inbox");
		expect(container.querySelector("[data-inbox-main-unread]")?.getAttribute("data-inbox-main-unread")).toBe("1");
		expect(viewMemory.mainChatSeenSeq).toBe(0);

		// New main-chat reply arriving while staying on mobile inbox keeps unread badge intact
		act(() => {
			syncStore.applyAction({
				seq: 32,
				op: "upsert",
				entityType: "message",
				entityId: "m-mob-2",
				payload: {
					id: "m-mob-2",
					seq: 22,
					threadId: "main",
					issueId: null,
					senderId: "agent1",
					role: "assistant",
					text: "第二条移动端未读回复",
					createdAt: NOW - 1_000,
					seenAt: null,
				},
			});
		});
		expect(container.querySelector("[data-inbox-main-unread]")?.getAttribute("data-inbox-main-unread")).toBe("2");
		expect(viewMemory.mainChatSeenSeq).toBe(0);

		// Opening 「主对话」 mounts visible ChatPane and clears unread
		act(() => {
			container.querySelector<HTMLButtonElement>("[data-inbox-main-chat]")!.click();
		});
		await flushLazy(() => container.querySelector("[data-chat-pane]") !== null);
		expect(container.querySelector("[data-inbox-main-unread]")).toBeNull();
		expect(viewMemory.mainChatSeenSeq).toBe(22);

		// 2. Narrow desktop overlay (780px): switching overlay to 「主对话」 then closing overlay stops background mark-read
		act(() => root.unmount());
		root = createRoot(container);
		const store = new SyncStore();
		const issue = makeIssue("I4311");
		store.hydrate(
			makeBootstrap({
				openIssues: [issue],
				recentMessages: [
					{
						id: "m-ov-1",
						seq: 25,
						threadId: "main",
						issueId: null,
						senderId: "agent1",
						role: "assistant",
						text: "已读旧消息",
						createdAt: NOW - 3_000,
						seenAt: null,
					},
				],
			}),
		);

		act(() => {
			root.render(
				<WorkbenchShell
					store={store}
					viewportWidth={780}
					selectedIssueId="I4311"
					issueDetailPanel={<div data-test-detail="" />}
					chatPanel={(ctx) => (
						<ChatPane
							store={store}
							selectedIssue={ctx.selectedIssue ?? null}
							issueId={ctx.selectedIssueId}
							dockedTabs
							onCollapseDock={ctx.onCollapseDock}
						/>
					)}
				/>,
			);
		});

		// Open overlay, switch to 「主对话」 tab (marks seq 25 read), then collapse overlay
		act(() => {
			container.querySelector<HTMLButtonElement>("[data-chat-overlay-toggle]")!.click();
		});
		act(() => {
			container.querySelector<HTMLButtonElement>('[data-chat-tab="main"]')!.click();
		});
		expect(viewMemory.mainChatSeenSeq).toBe(25);

		act(() => {
			container.querySelector<HTMLButtonElement>('button[aria-label="收起对话栏"]')!.click();
		});
		expect(container.querySelector('[data-pane="chat"]')?.getAttribute("data-chat-overlay-open")).toBe("false");

		// New main-chat reply arrives while overlay is closed -> must NOT be marked read silently
		act(() => {
			store.applyAction({
				seq: 33,
				op: "upsert",
				entityType: "message",
				entityId: "m-ov-2",
				payload: {
					id: "m-ov-2",
					seq: 26,
					threadId: "main",
					issueId: null,
					senderId: "agent1",
					role: "assistant",
					text: "浮层收起后新到达的主对话消息",
					createdAt: NOW - 500,
					seenAt: null,
				},
			});
		});
		expect(viewMemory.mainChatSeenSeq).toBe(25);
		expect(container.querySelector("[data-inbox-main-unread]")?.getAttribute("data-inbox-main-unread")).toBe("1");
	});

	it.each(["unread", "manual", "recent", "new"])("mobile routing preserves the %s entry choice after lazy loading",
		async (mode) => {
		setViewportWidth(390);
		const issue = makeIssue("I4311", { lastReadSeq: mode === "new" ? 0 : 10, latestUnreadSeq: mode === "new" ? 0 : 12 });
		const recentMessages = mode === "new" ? [] : [11, 12, 13].map(seq => ({
			id: "inbox:" + seq, threadId: "issue:I4311", issueId: issue.id, senderId: seq === 13 ? "user" : "agent1",
			role: seq === 13 ? "user" as const : "assistant" as const, createdAt: NOW - 500 + seq, text: "更新 " + seq,
		}));
		syncStore.hydrate(makeBootstrap({ openIssues: [issue], recentMessages }));
		const item = railItemFromIssue(issue, { lastReadSeq: mode === "new" ? 0 : mode === "unread"
			? 10 : 12, latestVisibleSeq: mode === "new" ? 0 : 12,
			manualUnread: mode === "manual", isUnread: mode !== "recent", attentionKind: mode === "recent" ? null : "unread" });
		seedOwnerRail(syncStore, mode === "recent" ? { recent: [item] } : { pending: [item] });
		act(() => root.render(<App />));
		const selector = '[data-inbox-item="I4311"]';
		await flushLazy(() => !!container.querySelector(selector));
		act(() => container.querySelector<HTMLButtonElement>(selector)!.click());
		await flushLazy(() => !!container.querySelector("[data-issue-body]"));
		expect(container.querySelector("[data-issue-body]")).not.toBeNull();
		const shell = container.querySelector("[data-workbench-shell]")!;
		expect(shell.getAttribute("data-compact-pane")).toBe(mode === "unread" ? "chat" : "main");
		if (mode === "unread") {
			await flushLazy(() => !!shell.querySelector("[data-pending-target]"));
			expect(shell.querySelector("[data-pending-target]")?.getAttribute("data-pending-target")).toBe("inbox:12");
			expect(shell.querySelector("[data-needs-reply]")).toBeNull();
			expect(shell.querySelector("[data-message-list] .overflow-y-auto")?.scrollTop).toBe(96);
		}
	});

	it(
		"stepping across issues preserves origin history alignment, and re-clicking the active issue " +
			"never self-overwrites origin or kicks user out of app",
		async () => {
		const boot = makeBootstrap();
		syncStore.hydrate(boot);
		seedOwnerRail(syncStore, {
			pending: boot.openIssues.map((i) => railItemFromIssue(i, { attentionKind: "needs_reply", openRequestCount: 1 })),
		});

		// Path A: open issue from /artifacts -> step with ] to next issues -> clicking 「返回交付物」 returns directly to /artifacts
		window.history.replaceState(null, "", "/artifacts");
		act(() => {
			root.render(<App />);
		});
		await flushLazy(() => container.querySelector("[data-artifacts-library-page]") !== null);

		act(() => {
			container.querySelector<HTMLButtonElement>('[data-inbox-item="I4311"]')!.click();
		});
		await flushLazy(() => container.querySelector('[data-issue-detail-pane="I4311"]') !== null);
		expect(window.location.pathname).toBe("/issue/I4311");
		expect(container.querySelector('button[aria-label="返回交付物"]')).not.toBeNull();

		// Re-clicking active preserves 「返回交付物」 instead of overwriting to 「返回上一张工单」
		act(() => {
			container.querySelector<HTMLButtonElement>('[data-inbox-item="I4311"]')!.click();
		});
		expect(container.querySelector('button[aria-label="返回交付物"]')).not.toBeNull();
		expect((window.history.state as { origin?: string } | null)?.origin).toBe("/artifacts");

		// Step forward via ] to and
		act(() => {
			window.dispatchEvent(new KeyboardEvent("keydown", { key: "]", bubbles: true }));
		});
		await flushLazy(() => container.querySelector('[data-issue-detail-pane="I4315"]') !== null);
		expect(window.location.pathname).toBe("/issue/I4315");
		expect(container.querySelector('button[aria-label="返回交付物"]')).not.toBeNull();

		act(() => {
			window.dispatchEvent(new KeyboardEvent("keydown", { key: "]", bubbles: true }));
		});
		await flushLazy(() => container.querySelector('[data-issue-detail-pane="I4316"]') !== null);
		expect(window.location.pathname).toBe("/issue/I4316");
		expect(container.querySelector('button[aria-label="返回交付物"]')).not.toBeNull();

		// Clicking header 「返回交付物」 returns directly to /artifacts (not /issue/)
		act(() => {
			container.querySelector<HTMLButtonElement>('button[aria-label="返回交付物"]')!.click();
		});
		await flushLazy(() => window.location.pathname === "/artifacts");
		expect(window.location.pathname).toBe("/artifacts");

		// Path B: direct entry to /issue/ with prior external history -> re-clicking (rail or body ref) never
		// overwrites origin or calls history.back
		act(() => root.unmount());
		root = createRoot(container);
		window.history.replaceState(null, "", "/external-site");
		window.history.pushState(null, "", "/issue/I4311");
		const historyBackSpy = vi.spyOn(window.history, "back");

		act(() => {
			root.render(<App />);
		});
		await flushLazy(() => container.querySelector('[data-issue-detail-pane="I4311"]') !== null);

		// Re-click same issue in left rail and self-reference in detail body
		act(() => {
			container.querySelector<HTMLButtonElement>('[data-inbox-item="I4311"]')!.click();
		});
		const selfRef = container.querySelector<HTMLElement>('[data-issue-detail-pane="I4311"] [data-ref="I4311"]');
		if (selfRef) {
			act(() => {
				selfRef.click();
			});
		}

		expect(window.history.state).toBeNull();
		expect(container.querySelector('button[aria-label="返回总览"]')).not.toBeNull();
		expect(container.querySelector('button[aria-label="返回上一张工单"]')).toBeNull();

		act(() => {
			container.querySelector<HTMLButtonElement>('button[aria-label="返回总览"]')!.click();
		});
		expect(historyBackSpy).not.toHaveBeenCalled();
		expect(window.location.pathname).toBe("/");
	});

	it("clicking mobile inbox 「主对话」 syncs URL to /chat so reload preserves main chat and browser Back returns to inbox",
		async () => {
		setViewportWidth(390);
		syncStore.hydrate(makeBootstrap());
		window.history.replaceState(null, "", "/");

		act(() => {
			root.render(<App />);
		});
		await flushLazy(() => container.querySelector("[data-inbox-main-chat]") !== null);

		expect(window.location.pathname).toBe("/");
		expect(container.querySelector("[data-workbench-shell]")?.getAttribute("data-compact-pane")).toBe("inbox");
		expect(container.querySelector("[data-mobile-nav]")).not.toBeNull();

		// Tap 「主对话」 at top of mobile inbox
		act(() => {
			container.querySelector<HTMLButtonElement>("[data-inbox-main-chat]")!.click();
		});
		await flushLazy(() => container.querySelector("[data-chat-pane]") !== null);

		expect(window.location.pathname).toBe("/chat");
		expect(container.querySelector("[data-workbench-shell]")?.getAttribute("data-compact-pane")).toBe("chat");
		expect(container.querySelector("[data-mobile-nav]")).not.toBeNull();
		expect(container.querySelector('[data-mobile-nav-tab="chat"]')?.getAttribute("aria-current")).toBe("page");

		// Simulating reload at /chat keeps user in main chat instead of dropping back to inbox
		act(() => root.unmount());
		root = createRoot(container);
		act(() => {
			root.render(<App />);
		});
		await flushLazy(() => container.querySelector("[data-chat-pane]") !== null);
		expect(window.location.pathname).toBe("/chat");
		expect(container.querySelector("[data-workbench-shell]")?.getAttribute("data-compact-pane")).toBe("chat");

		// Browser Back returns to "/" and restores mobile inbox + bottom nav
		act(() => {
			window.history.back();
		});
		await flushLazy(() => window.location.pathname === "/");
		expect(window.location.pathname).toBe("/");
		expect(container.querySelector("[data-workbench-shell]")?.getAttribute("data-compact-pane")).toBe("inbox");
		expect(container.querySelector("[data-mobile-nav]")).not.toBeNull();
	});

	it("switching InboxRail tabs resets scrollTop to 0 for uncached tabs while restoring cached scrollTop on return",
		() => {
		const ROW_H = 56;
		const VIEWPORT_H = 360;
		const pendingIssues = Array.from({ length: 24 }, (_, i) =>
			makeIssue(`I${String(100 + i)}`, {
				title: `待处理工单 ${i}`,
				ownerSignal: "notify",
				updatedAt: NOW - i * 1_000,
			}),
		);
		const doneIssues = Array.from({ length: 24 }, (_, i) =>
			makeIssue(`I${String(200 + i)}`, {
				title: `已完成工单 ${i}`,
				status: "done",
				state: "closed",
				ownerSignal: undefined,
				updatedAt: NOW - i * 1_000,
			}),
		);
		const flaggedIssues = Array.from({ length: 20 }, (_, i) =>
			makeIssue(`I${String(300 + i)}`, {
				title: `标记工单 ${i}`,
				flagged: true,
				ownerSignal: undefined,
				updatedAt: NOW - i * 1_000,
			}),
		);

		const store = new SyncStore();
		store.hydrate(
			makeBootstrap({
				openIssues: [...pendingIssues, ...flaggedIssues, ...doneIssues],
			}),
		);
		seedOwnerRail(store, {
			pending: pendingIssues.map((i) => railItemFromIssue(i, { attentionKind: "needs_reply", openRequestCount: 1 })),
			recent: flaggedIssues.map((i) => railItemFromIssue(i, { section: "recent", attentionKind: null,
				isUnread: false, starred: true })),
		});

		act(() => {
			root.render(<InboxRail selectedIssueId={null} onSelectIssue={() => {}} store={store} />);
		});

		const scrollEl = container.querySelector<HTMLDivElement>(".overflow-y-auto")!;
		let activeCount = pendingIssues.length + flaggedIssues.length + 1;
		mockScrollMetrics(scrollEl, () => activeCount * ROW_H, VIEWPORT_H);

		// Scroll pending tab down to 600px
		act(() => {
			scrollEl.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: 600 }));
			scrollEl.scrollTop = 600;
			scrollEl.dispatchEvent(new Event("scroll", { bubbles: true }));
		});
		expect(scrollEl.scrollTop).toBe(600);
		expect(viewMemory.scroll.get("inbox:pending")).toBe(600);

		// Switch to never-visited 「已完成」 tab -> scrollTop resets to 0 and top item is visible at 0px
		activeCount = doneIssues.length;
		act(() => {
			container.querySelector<HTMLButtonElement>('[data-inbox-tab="done"]')!.click();
		});
		expect(scrollEl.scrollTop).toBe(0);
		expect(viewMemory.scroll.get("inbox:done")).toBeUndefined();
		const firstDoneRow = container.querySelector<HTMLElement>('[data-row-key="I200"]');
		expect(firstDoneRow).not.toBeNull();
		expect(firstDoneRow?.style.top).toBe("0px");

		// Return to 「待处理」 -> cached scrollTop=600 is restored
		activeCount = pendingIssues.length + flaggedIssues.length + 1;
		act(() => {
			container.querySelector<HTMLButtonElement>('[data-inbox-tab="pending"]')!.click();
		});
		expect(scrollEl.scrollTop).toBe(600);

		// Switch to never-visited 「标记」 tab -> scrollTop resets to 0 and top flagged item is visible
		activeCount = flaggedIssues.length;
		act(() => {
			container.querySelector<HTMLButtonElement>('[data-inbox-tab="flag"]')!.click();
		});
		expect(scrollEl.scrollTop).toBe(0);
		const firstFlagRow = container.querySelector<HTMLElement>('[data-row-key="I300"]');
		expect(firstFlagRow).not.toBeNull();
		expect(firstFlagRow?.style.top).toBe("0px");
	});
});
