// @vitest-environment jsdom
import { act, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { stripMarkdown } from "@/core/markdown/refs.ts";
import type { BootstrapResponse, WireIssueSummary, WireMessage } from "@/core/protocol/types.ts";
import { draftKeyForThread, readDraft, writeDraftQuote } from "@/core/state/drafts.ts";
import { appendDraftAttachments } from "@/core/state/draft-attachments.ts";
import { readSendShortcut, writeSendShortcut } from "@/core/state/platform.ts";
import { isActorRunningInThreadScope } from "@/core/state/turn-trace.ts";
import { publishActiveRuntimeConfig, resetActiveRuntimeCacheForTest } from "@/data/active-runtime.ts";
import { summarizeMainChatUnread } from "@/data/issue-feeds.ts";
import { LiveLaneStore } from "@/data/live-lane.ts";
import { SyncStore } from "@/data/sync-store.ts";
import { ChatHeaderBar } from "@/features/chat/ChatHeaderBar.tsx";
import { ChatPane, type ChatSendPayload } from "@/features/chat/ChatPane.tsx";
import { MessageList } from "@/features/chat/MessageList.tsx";
import { buildTimeline } from "@/features/chat/timeline.ts";
import { SettingsPage } from "@/features/settings/SettingsPage.tsx";
import { WorkbenchShell } from "@/features/workbench/WorkbenchShell.tsx";
import { setHintsEnabled } from "@/ui/ContextualHint.tsx";
import { dismissToast, showToast } from "@/ui/feedback/Toast.tsx";
import { InboxRail } from "@/features/workbench/InboxRail.tsx";
import { findStyleRule, loadConsoleCss, mountStylesheet, topLevelStyleRules } from "../helpers/cssom.ts";
import { flushLazy, flushMicrotasks, setFieldValue, setTextareaValue } from "../helpers/dom.ts";
import { jsonRes, makeBootstrap as makeBootstrapBase, makeIssue as makeIssueBase } from "../helpers/fixtures.ts";
import { makeOwnerRailItem, seedOwnerRail } from "../helpers/owner-rail.ts";
import { createDomHarness, type DomHarness } from "../helpers/render.ts";

const BASE_TS = Date.UTC(2026, 11, 19, 3, 55, 0);

const makeIssue = (id: string, title: string, overrides: Partial<WireIssueSummary> = {}): WireIssueSummary =>
	makeIssueBase({ id, title, state: "open", status: "doing", priority: 1, assigneeId: "user", updatedAt: BASE_TS, ...overrides });

const makeBootstrap = (overrides: Partial<BootstrapResponse> = {}): BootstrapResponse =>
	makeBootstrapBase({
		epoch: "ep-chat",
		serverTime: BASE_TS,
		actors: [{ id: "agent1", name: "Master", kind: "root", status: "running", issueId: null, updatedAt: BASE_TS }],
		openIssues: [makeIssue("I3769", "多 Agent 并发压测"), makeIssue("I3770", "另一个正在执行的工单")],
		...overrides,
	});

const makeMessages = (count: number): WireMessage[] =>
	Array.from({ length: count }, (_, idx) => ({
		id: `m-${idx + 1}`,
		threadId: "main",
		role: idx % 2 === 0 ? "user" : "assistant",
		senderId: idx % 2 === 0 ? "owner" : "agent1",
		senderName: idx % 2 === 0 ? "你" : "Leaf Agent",
		text: idx % 2 === 0 ? `问题 ${idx + 1}` : `### 纠偏事实 ${idx + 1}\n\n- 本地仓库 origin 指向 Forgejo\n- 滞后提交分析`,
		createdAt: BASE_TS + idx * 1_000,
	}));

const makeMainStore = (recentMessages: WireMessage[] = []): SyncStore => {
	const store = new SyncStore();
	store.hydrate(
		makeBootstrapBase({
			epoch: "ep-main-chat",
			serverTime: BASE_TS,
			actors: [{ id: "agent1", name: "Master", kind: "root", status: "idle", updatedAt: BASE_TS }],
			recentMessages,
			onboardingDone: true,
		}),
	);
	return store;
};

describe("Chat Pane, Main Chat & Composer Contracts", () => {
	let dom: DomHarness;
	let styleEl: HTMLStyleElement | null = null;

	beforeEach(() => {
		localStorage.clear();
		resetActiveRuntimeCacheForTest();
		dom = createDomHarness();
	});

	afterEach(() => {
		dom.unmount();
		styleEl?.remove();
		styleEl = null;
		localStorage.clear();
		resetActiveRuntimeCacheForTest();
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
	});

	it("ignores stale anchor pages and jumps to an already loaded message without reading the feed again", async () => {
		const store = makeMainStore(makeMessages(40)), close = vi.fn();
		let resolve!: (res: Response) => void;
		const pending = new Promise<Response>(done => { resolve = done; });
		const requests: AbortSignal[] = [];
		const fetchImpl: typeof fetch = async (url, init) => {
			if (!String(url).includes("/api/feed?")) return Response.json({});
			expect(new URL(String(url), "http://localhost").searchParams.get("includeSteps")).toBe("0");
			requests.push(init!.signal!);
			return pending;
		};
		dom.render(<ChatPane store={store} mainSearch={{ id: "inbox:4", seq: 1000000004, close }} fetchImpl={fetchImpl} />);
		await vi.waitFor(() => expect(requests).toHaveLength(2));
		dom.render(<ChatPane store={store} mainSearch={{ id: "m-1", seq: 1, close }} fetchImpl={fetchImpl} />);
		expect(requests.every(signal => signal.aborted)).toBe(true);
		expect(requests).toHaveLength(2);
		expect(close).toHaveBeenCalledOnce();
		resolve(Response.json({ feed: [{ ref: "inbox:4", seq: 1000000004, kind: "user", text: "过期请求" }] }));
		await flushMicrotasks();
		expect(dom.container.querySelector('[data-quote-highlighted="true"]')?.getAttribute("data-message-id")).toBe("m-1");
		expect(dom.container.textContent).not.toContain("过期请求");
	});

	it("tabs directly to the composer and appends a single next page at the lower history edge", async () => {
		const store = makeMainStore([]), requests: string[] = [];
		const feed = (n: number) => ({ ref: `inbox:${n}`, seq: 1000000000 + n, kind: "user", from: "user", at: BASE_TS + n, text: `row ${n}` });
		const fetchImpl: typeof fetch = async url => {
			const params = new URL(String(url), location.href).searchParams;
			if (params.has("before")) return Response.json({ feed: [feed(17)] });
			const after = params.get("after");
			if (!after) return Response.json({});
			requests.push(after);
			return Response.json(after === "1000000017"
				? { feed: [feed(38)], at: 1000000038, more: true }
				: { feed: [feed(38), feed(39), feed(40)] });
		};
		dom.render(<ChatPane store={store} mainSearch={{ id: "inbox:17", seq: 1000000017, close: vi.fn() }} fetchImpl={fetchImpl} />);
		await vi.waitFor(() => expect(dom.container.textContent).toContain("row 38"));
		const back = [...dom.container.querySelectorAll("button")].find(b => b.textContent === "回到最新消息")!;
		act(() => { back.focus(); back.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", cancelable: true, bubbles: true })); });
		expect(document.activeElement).toBe(dom.container.querySelector("textarea"));
		const scroll = dom.container.querySelector("[data-message-list] .overflow-y-auto")!;
		await act(async () => {
			for (let i = 0; i < 3; i++) scroll.dispatchEvent(new WheelEvent("wheel", { deltaY: 100, bubbles: true }));
			await flushMicrotasks();
		});
		expect(requests).toEqual(["1000000017", "1000000038"]);
		expect(dom.container.querySelectorAll('[data-message-id="inbox:38"]')).toHaveLength(1);
		expect(dom.container.textContent).toContain("row 40");
		expect(store.getThreadMessages("main")).toHaveLength(0);
	});

	it("removes deleted messages from the history window immediately, clears dangling quote, and shows return-to-latest empty state", async () => {
		const store = makeMainStore([
			{ id: "inbox:40", seq: 1000000040, threadId: "main", role: "user", senderId: "user", senderName: "你", text: "最新用户消息", createdAt: BASE_TS + 40_000 },
		]);
		const close = vi.fn();
		const deletedPaths: string[] = [];
		const fetchImpl: typeof fetch = async (url) => {
			const u = String(url);
			if (u.includes("/api/feed?") && u.includes("before=1000000002")) {
				return Response.json({
					feed: [
						{ ref: "inbox:1", seq: 1000000001, kind: "user", from: "user", at: BASE_TS + 1_000, text: "历史第一条问题" },
					],
				});
			}
			if (u.includes("/api/feed?") && u.includes("after=1000000001")) {
				return Response.json({
					feed: [
						{ ref: "inbox:2", seq: 1000000002, kind: "report", from: "agent1", at: BASE_TS + 2_000, text: "历史第一条回复" },
					],
				});
			}
			return Response.json({});
		};
		vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
			if (init?.method === "DELETE") {
				deletedPaths.push(String(url));
				return Response.json({ ok: true });
			}
			return Response.json({});
		});

		dom.render(<ChatPane store={store} mainSearch={{ id: "inbox:1", seq: 1000000001, close }} fetchImpl={fetchImpl} />);
		await flushMicrotasks();

		expect(dom.container.textContent).toContain("正在查看历史消息");
		const row1 = dom.container.querySelector('[data-message-id="inbox:1"]')!;
		const row2 = dom.container.querySelector('[data-message-id="inbox:2"]')!;
		expect(row1).not.toBeNull();
		expect(row2).not.toBeNull();

		// Quote inbox:1 before deleting it; deleting must remove both the bubble and the dangling quote strip.
		act(() => row1.querySelector<HTMLButtonElement>("[data-message-quote]")!.click());
		expect(dom.container.querySelector('[data-quote-jump="inbox:1"]')).not.toBeNull();

		await act(async () => {
			row1.querySelector<HTMLButtonElement>('button[aria-label="删除消息"]')!.click();
		});
		await act(async () => document.querySelector<HTMLButtonElement>("[data-confirm-popover] button:last-child")!.click());
		await flushMicrotasks();

		expect(deletedPaths.some(p => p.includes("/api/inbox/1?confirm=true"))).toBe(true);
		expect(dom.container.querySelector('[data-message-id="inbox:1"]')).toBeNull();
		expect(dom.container.textContent).not.toContain("历史第一条问题");
		expect(dom.container.querySelector('[data-quote-jump="inbox:1"]')).toBeNull();
		expect(dom.container.querySelector('[data-message-id="inbox:2"]')).not.toBeNull();

		// Delete the remaining message in the history window -> shows empty state with return-to-latest CTA.
		await act(async () => {
			dom.container.querySelector<HTMLButtonElement>('[data-message-id="inbox:2"] button[aria-label="删除消息"]')!.click();
		});
		await act(async () => document.querySelector<HTMLButtonElement>("[data-confirm-popover] button:last-child")!.click());
		await flushMicrotasks();

		expect(dom.container.querySelector('[data-message-id="inbox:2"]')).toBeNull();
		expect(dom.container.textContent).toContain("当前历史窗口暂无消息");
		const returnBtn = dom.container.querySelector<HTMLButtonElement>("[data-history-return-latest]");
		expect(returnBtn).not.toBeNull();
		act(() => returnBtn!.click());
		expect(close).toHaveBeenCalledOnce();
	});

	it("jumps back into a historical window and highlights the quoted message after returning to latest or reloading", async () => {
		const latestMessages: WireMessage[] = [
			{ id: "inbox:40", seq: 1000000040, threadId: "main", role: "user", senderId: "user", senderName: "你", text: "近期用户消息", createdAt: BASE_TS + 40_000 },
			{ id: "inbox:41", seq: 1000000041, threadId: "main", role: "assistant", senderId: "agent1", senderName: "Master", text: "近期助手回复", createdAt: BASE_TS + 41_000 },
		];
		const feedCalls: string[] = [];
		const fetchImpl: typeof fetch = async (url) => {
			const u = String(url);
			if (u.includes("/api/feed?")) {
				feedCalls.push(u);
				if (u.includes("before=1000000002")) {
					return Response.json({
						feed: [
							{ ref: "inbox:1", seq: 1000000001, kind: "user", from: "user", at: BASE_TS + 1_000, text: "远古首轮消息" },
						],
					});
				}
				if (u.includes("after=1000000001")) {
					return Response.json({
						feed: [
							{ ref: "inbox:2", seq: 1000000002, kind: "report", from: "agent1", at: BASE_TS + 2_000, text: "远古首轮回复" },
						],
					});
				}
				if (u.includes("before=8")) {
					return Response.json({
						feed: [
							{ ref: "msg-hist-7", seq: 7, kind: "report", from: "agent1", at: BASE_TS + 700, text: "历史非 inbox 消息" },
						],
					});
				}
				return Response.json({ feed: [] });
			}
			return Response.json({});
		};

		function Harness({ store, initial }: { store: SyncStore; initial?: { id: string; seq: number } }) {
			const [anchor, setAnchor] = useState(initial);
			return (
				<ChatPane
					store={store}
					mainSearch={anchor ? { ...anchor, close: () => setAnchor(undefined) } : undefined}
					fetchImpl={fetchImpl}
				/>
			);
		}

		// 1. Open historical window via search -> quote inbox:1 -> return to latest -> click quote strip.
		const store1 = makeMainStore(latestMessages);
		dom.render(<Harness store={store1} initial={{ id: "inbox:1", seq: 1000000001 }} />);
		await flushMicrotasks();

		const histRow = dom.container.querySelector('[data-message-id="inbox:1"]')!;
		expect(histRow).not.toBeNull();
		act(() => histRow.querySelector<HTMLButtonElement>("[data-message-quote]")!.click());
		expect(dom.container.querySelector('[data-quote-jump="inbox:1"]')).not.toBeNull();

		const backBtn = [...dom.container.querySelectorAll("button")].find(b => b.textContent === "回到最新消息")!;
		act(() => backBtn.click());
		expect(dom.container.textContent).not.toContain("正在查看历史消息");
		expect(dom.container.querySelector('[data-message-id="inbox:40"]')).not.toBeNull();
		expect(dom.container.querySelector('[data-message-id="inbox:1"]')).toBeNull();

		feedCalls.length = 0;
		act(() => dom.container.querySelector<HTMLButtonElement>('[data-quote-jump="inbox:1"]')!.click());
		await flushMicrotasks();

		expect(feedCalls.some(u => u.includes("before=1000000002"))).toBe(true);
		expect(dom.container.textContent).toContain("正在查看历史消息");
		expect(dom.container.querySelector('[data-message-id="inbox:1"]')?.getAttribute("data-quote-highlighted")).toBe("true");

		// 2. Simulate full page reload (remount with fresh store, keeping localStorage draft quote).
		dom.unmount();
		dom = createDomHarness();
		feedCalls.length = 0;
		dom.render(<ChatPane store={makeMainStore(latestMessages)} fetchImpl={fetchImpl} />);
		expect(dom.container.querySelector('[data-quote-jump="inbox:1"]')).not.toBeNull();

		act(() => dom.container.querySelector<HTMLButtonElement>('[data-quote-jump="inbox:1"]')!.click());
		await flushMicrotasks();

		expect(feedCalls.some(u => u.includes("before=1000000002"))).toBe(true);
		expect(dom.container.textContent).toContain("正在查看历史消息");
		expect(dom.container.querySelector('[data-message-id="inbox:1"]')?.getAttribute("data-quote-highlighted")).toBe("true");

		// 3. Non-inbox messages_meta history row preserves sourceSeq across reload.
		dom.unmount();
		dom = createDomHarness();
		localStorage.clear();
		dom.render(<Harness store={makeMainStore(latestMessages)} initial={{ id: "msg-hist-7", seq: 7 }} />);
		await flushMicrotasks();
		act(() => dom.container.querySelector<HTMLButtonElement>('[data-message-id="msg-hist-7"] [data-message-quote]')!.click());
		dom.unmount();
		dom = createDomHarness();
		feedCalls.length = 0;
		dom.render(<ChatPane store={makeMainStore(latestMessages)} fetchImpl={fetchImpl} />);
		act(() => dom.container.querySelector<HTMLButtonElement>('[data-quote-jump="msg-hist-7"]')!.click());
		await flushMicrotasks();
		expect(feedCalls.some(u => u.includes("before=8"))).toBe(true);
		expect(dom.container.querySelector('[data-message-id="msg-hist-7"]')?.getAttribute("data-quote-highlighted")).toBe("true");

		// 4. Legacy persisted inbox quote without sourceSeq still resolves seq and opens history window.
		dom.unmount();
		dom = createDomHarness();
		localStorage.clear();
		writeDraftQuote(draftKeyForThread("main"), { scopeKey: draftKeyForThread("main"), sourceMessageId: "inbox:1", authorLabel: "你", excerpt: "远古首轮消息" });
		feedCalls.length = 0;
		dom.render(<ChatPane store={makeMainStore(latestMessages)} fetchImpl={fetchImpl} />);
		act(() => dom.container.querySelector<HTMLButtonElement>('[data-quote-jump="inbox:1"]')!.click());
		await flushMicrotasks();
		expect(feedCalls.some(u => u.includes("before=1000000002"))).toBe(true);
		expect(dom.container.querySelector('[data-message-id="inbox:1"]')?.getAttribute("data-quote-highlighted")).toBe("true");

		// 5. Clicking a quote for a recent message while viewing a distant history window returns to latest and highlights it without refetching.
		act(() => { writeDraftQuote(draftKeyForThread("main"), { scopeKey: draftKeyForThread("main"), sourceMessageId: "inbox:41", sourceSeq: 1000000041, authorLabel: "Master", excerpt: "近期助手回复" }); });
		feedCalls.length = 0;
		act(() => dom.container.querySelector<HTMLButtonElement>('[data-quote-jump="inbox:41"]')!.click());
		await flushMicrotasks();
		expect(feedCalls).toHaveLength(0);
		expect(dom.container.textContent).not.toContain("正在查看历史消息");
		expect(dom.container.querySelector('[data-message-id="inbox:41"]')?.getAttribute("data-quote-highlighted")).toBe("true");

		// 6. Clicking a quote whose target was deleted on server exits loading cleanly without sticking in history mode.
		act(() => { writeDraftQuote(draftKeyForThread("main"), { scopeKey: draftKeyForThread("main"), sourceMessageId: "inbox:99", sourceSeq: 1000000099, authorLabel: "你", excerpt: "已删远古消息" }); });
		act(() => dom.container.querySelector<HTMLButtonElement>('[data-quote-jump="inbox:99"]')!.click());
		await flushMicrotasks();
		expect(dom.container.textContent).not.toContain("正在定位历史消息");
		expect(dom.container.textContent).not.toContain("正在查看历史消息");
		expect(dom.container.querySelector('[data-message-id="inbox:40"]')).not.toBeNull();
		// Drain the warning toast triggered by missing historical target so it does not leak into later ContextualHint tests.
		const probeId = showToast({ message: "probe" });
		const maxSeq = Number(probeId.replace("toast-", "")) || 0;
		for (let i = 1; i <= maxSeq; i++) dismissToast(`toast-${i}`);
	});

	describe("Docked layout & CSSOM contracts", () => {
		it("gives assistant, user, and system rows symmetric px-5 horizontal inset and 1.5em list marker indentation", () => {
			const store = new SyncStore();
			const messages: WireMessage[] = [
				...makeMessages(2),
				{ id: "m-sys-1", threadId: "main", role: "system", kind: "system", senderId: "system", senderName: "系统", text: "状态同步完成", createdAt: BASE_TS + 5_000 },
			];

			dom.render(<MessageList messages={messages} store={store} foldNotices={false} hasMoreHistory onLoadOlderHistory={() => {}} />);

			expect(dom.container.querySelector<HTMLElement>("[data-agent-bubble]")?.className).toContain("px-5");
			expect(dom.container.querySelector<HTMLElement>("[data-user-bubble]")?.className).toContain("px-5");
			expect(dom.container.querySelector<HTMLElement>("[data-system-notice]")?.className).toContain("px-5");
			expect(dom.container.querySelector<HTMLElement>("[data-chat-load-older-wrap]")?.className).toContain("px-5");

			styleEl = mountStylesheet(loadConsoleCss("base.css"));
			const listRule = findStyleRule(topLevelStyleRules(styleEl), ".prose ul, .prose ol");
			expect(listRule?.style.paddingLeft).toBe("1.5em");
		});

		it("floats a centered jump button without resizing the scroller or flickering near either threshold", () => {
			const store = new SyncStore();
			const messages = makeMessages(40);
			const mockScrollHeight = 4800;
			const mockClientHeight = 600;
			let mockScrollTop = 0;

			dom.render(<MessageList messages={[]} store={store} scrollKey="chat:jump" centered />);

			const scrollEl = dom.container.querySelector<HTMLDivElement>(".overflow-y-auto")!;
			expect(scrollEl).not.toBeNull();
			Object.defineProperty(scrollEl, "scrollHeight", { configurable: true, get: () => mockScrollHeight });
			Object.defineProperty(scrollEl, "clientHeight", { configurable: true, get: () => mockClientHeight });
			Object.defineProperty(scrollEl, "scrollTop", {
				configurable: true,
				get: () => mockScrollTop,
				set: (v: number) => {
					mockScrollTop = Math.max(0, Math.min(v, Math.max(0, mockScrollHeight - mockClientHeight)));
				},
			});
			const scrollToSpy = vi.fn(({ top }: { top?: number }) => {
				if (typeof top === "number") mockScrollTop = Math.min(top, mockScrollHeight - mockClientHeight);
			});
			scrollEl.scrollTo = scrollToSpy as unknown as HTMLDivElement["scrollTo"];

			dom.render(<MessageList messages={messages} store={store} scrollKey="chat:jump" centered />);
			const jump = () => dom.container.querySelector<HTMLButtonElement>("[data-jump-latest]");
			const moveTo = (distance: number) => act(() => {
				const top = mockScrollHeight - mockClientHeight - distance;
				scrollEl.dispatchEvent(new WheelEvent("wheel", { deltaY: top - mockScrollTop, bubbles: true }));
				scrollEl.scrollTop = top;
				scrollEl.dispatchEvent(new Event("scroll"));
			});
			expect(jump()).toBeNull();
			for (const distance of [1, 37, 48, 49, 139, 140]) {
				moveTo(distance);
				expect(jump()).toBeNull();
			}
			moveTo(141);

			const jumpBar = dom.container.querySelector<HTMLElement>("[data-jump-latest-bar]");
			const jumpBtn = jump()!;
			expect(jumpBar?.parentElement).toBe(scrollEl.parentElement);
			expect(jumpBar?.previousElementSibling).toBe(scrollEl);
			const barTokens = jumpBar?.className.split(" ") ?? [];
			expect(barTokens).toEqual(expect.arrayContaining(["w-full", "shrink-0", "justify-center"]));
			expect(barTokens).not.toContain("absolute");
			expect(jumpBtn.parentElement).toBe(jumpBar);
			expect(jumpBtn.className.split(" ")).toEqual(expect.arrayContaining(["size-8", "rounded-full"]));
			expect(jumpBtn.className).not.toContain("animate-rise");
			expect(jumpBtn.getAttribute("aria-label")).toBe("回到底部");
			expect(jumpBtn.title).toBe("回到底部");
			expect(jumpBtn.querySelector(".sr-only")?.textContent).toBe("回到底部");
			expect(jumpBtn.querySelector("svg")?.getAttribute("aria-hidden")).toBe("true");

			for (const distance of [140, 139, 141, 49, 37]) {
				moveTo(distance);
				expect(jump()).toBe(jumpBtn);
			}
			moveTo(36);
			expect(jump()).toBeNull();
			moveTo(37);
			expect(jump()).toBeNull();
			moveTo(400);

			scrollToSpy.mockClear();
			act(() => jump()!.click());
			expect(scrollToSpy).toHaveBeenCalledTimes(1);
			expect(mockScrollTop).toBe(mockScrollHeight - mockClientHeight);
			expect(dom.container.querySelector("[data-jump-latest]")).toBeNull();
		});

		it("allows docked ChatHeaderBar tabs and runtime badge to shrink and ellipsize without hard clipping in narrow panes", () => {
			dom.render(
				<ChatHeaderBar
					minimalHeader
					hasContextIssue
					activeDockTab="issue"
					onDockTabChange={vi.fn()}
					issueTag="#I3769"
					issueTitle="多 Agent 高频并发"
					title="主对话"
					onCollapseDock={vi.fn()}
					onOpenSettings={vi.fn()}
					activeRuntime={{
						runtimeMode: "agy-cli",
						runtimeLabel: "Antigravity CLI",
						modelLabel: "gemini-3-pro-high",
						displayLabel: "Antigravity CLI · gemini-3-pro-high",
						isLocalCli: true,
					}}
				/>,
			);

			const header = dom.container.querySelector<HTMLElement>("[data-chat-dock-tabs]");
			const tablist = header?.querySelector<HTMLElement>('[role="tablist"]');
			const badge = header?.querySelector<HTMLButtonElement>("[data-active-runtime-badge]");
			const rightGroup = badge?.parentElement;
			const collapseBtn = header?.querySelector<HTMLButtonElement>('button[aria-label="收起对话栏"]');

			expect(header?.className).toContain("overflow-hidden");
			expect(tablist?.className).toContain("shrink-0");
			expect(rightGroup?.className).toContain("min-w-0");
			expect(rightGroup?.className).toContain("flex-1");
			expect(rightGroup?.className).not.toContain("shrink-0");
			expect(badge?.className).toContain("min-w-0");
			expect(badge?.className).toContain("overflow-hidden");
			expect(badge?.className).toContain("max-w-[min(168px,100%)]");
			expect(badge?.textContent).toBe("gemini-3-pro-high");
			expect(badge?.title).toContain("Antigravity CLI · gemini-3-pro-high");
			expect(badge?.querySelector("span")?.className).toContain("truncate");
			expect(collapseBtn?.className).toContain("shrink-0");

			styleEl = mountStylesheet(loadConsoleCss("base.css"));
			const rules = topLevelStyleRules(styleEl);
			const tabsRule = findStyleRule(rules, ".chat-tabs");
			const tabRule = findStyleRule(rules, ".chat-tab");
			expect(tabsRule?.style.gridTemplateColumns).not.toContain("96px");
			expect(tabsRule?.style.gridTemplateColumns).toMatch(/minmax\(0(?:px)?,\s*1fr\)/);
			expect(tabRule?.style.getPropertyValue("min-inline-size")).toMatch(/^0(?:px)?$/);
			expect(tabRule?.style.getPropertyValue("padding-inline") || tabRule?.style.paddingInlineStart).toBeTruthy();
		});

		it("keeps standard desktop ChatHeaderBar strictly 56px single-row nowrap for 360px narrow panes without losing accessible controls", () => {
			const onOpenSettings = vi.fn();
			const onCollapseDock = vi.fn();
			const onTrailing = vi.fn();
			dom.render(
				<ChatHeaderBar
					minimalHeader
					issueTag={null}
					issueTitle=""
					title="主对话"
					onCollapseDock={onCollapseDock}
					onOpenSettings={onOpenSettings}
					headerTrailing={<button type="button" data-trailing-ctrl="" aria-label="主动推进" onClick={onTrailing}>主动推进</button>}
					activeRuntime={{
						runtimeMode: "claude-cli",
						runtimeLabel: "Claude Code",
						modelLabel: "claude-sonnet-4-5",
						displayLabel: "Claude Code · claude-sonnet-4-5",
						isLocalCli: true,
					}}
				/>,
			);

			const header = dom.container.querySelector<HTMLElement>("[data-chat-context-bar]")!;
			const leftGroup = header.querySelector<HTMLElement>("[data-chat-binding-label]")!.parentElement!;
			const badge = header.querySelector<HTMLButtonElement>("[data-active-runtime-badge]")!;
			const collapseBtn = header.querySelector<HTMLButtonElement>("[data-chat-collapse]")!;
			const trailingGroup = collapseBtn.parentElement!;

			expect(header.className).toContain("h-14");
			expect(header.className).toContain("flex-nowrap");
			expect(header.className).toContain("min-w-0");
			expect(header.className).toContain("overflow-hidden");
			expect(header.className).not.toContain("flex-wrap");
			expect(header.className).not.toContain("min-h-14");
			expect(leftGroup.className).toContain("min-w-0");
			expect(leftGroup.className).toContain("flex-1");
			expect(trailingGroup.className).toContain("flex-nowrap");
			expect(trailingGroup.className).toContain("shrink-0");
			expect(trailingGroup.className).not.toContain("flex-wrap");
			expect(badge.className).toContain("min-w-0");
			expect(badge.className).toContain("shrink");
			expect(badge.className).toContain("overflow-hidden");
			expect(badge.textContent).toBe("claude-sonnet-4-5");
			expect(badge.getAttribute("title")).toContain("Claude Code · claude-sonnet-4-5");
			expect(badge.getAttribute("aria-label")).toContain("Claude Code · claude-sonnet-4-5");
			expect(collapseBtn.getAttribute("aria-label")).toBe("收起对话栏");

			act(() => {
				header.querySelector<HTMLButtonElement>("[data-trailing-ctrl]")!.click();
				collapseBtn.click();
			});
			expect(onTrailing).toHaveBeenCalledTimes(1);
			expect(onCollapseDock).toHaveBeenCalledTimes(1);

			// Unconfigured setup badge also stays shrinkable and accessible
			const onOpenSetup = vi.fn();
			dom.render(
				<ChatHeaderBar
					minimalHeader
					issueTag={null}
					issueTitle=""
					title="主对话"
					onCollapseDock={onCollapseDock}
					onOpenSetup={onOpenSetup}
				/>,
			);
			const setupBadge = dom.container.querySelector<HTMLButtonElement>("[data-active-runtime-badge]")!;
			expect(setupBadge.className).toContain("min-w-0");
			expect(setupBadge.className).toContain("shrink");
			expect(setupBadge.className).toContain("overflow-hidden");
			expect(setupBadge.getAttribute("aria-label")).toBe("未配置，立即配置模型或本地工具");
			act(() => setupBadge.click());
			expect(onOpenSetup).toHaveBeenCalledTimes(1);

			// base.css generalizes narrow-pane collaboration count & active autopilot stop compacting
			const baseCss = loadConsoleCss("base.css");
			expect(baseCss).toContain("[data-chat-context-bar] [data-collaboration-count]");
			expect(baseCss).toContain('[data-chat-context-bar]:not([data-chat-dock-tabs]) [data-autopilot]:not([data-autopilot="daily"]) [data-autopilot-stop]');
		});

		it("keeps 360px narrow-pane bottom status strips and composer footer compact with truncation titles and zero overflow", () => {
			const issue = makeIssue("I100", "窄栏底栏验证", { assigneeId: "root", status: "doing" });
			const store = new SyncStore();
			store.hydrate(makeBootstrap({
				openIssues: [issue],
				actors: [
					{ id: "root", kind: "root", name: "Master", status: "idle", updatedAt: BASE_TS },
					{ id: "w-narrow", kind: "worker", name: "worker-1", status: "running", issueId: issue.id, updatedAt: BASE_TS },
				],
			}));

			// 1. Worker status strip + narrow composer shortcut footer (with unconfigured sendLabel)
			dom.render(<ChatPane store={store} issueId={issue.id} messages={[]} onOpenSetup={() => {}} />);
			const workerStrip = dom.container.querySelector<HTMLElement>("[data-issue-worker-status]")!;
			expect(workerStrip.className).toContain("min-w-0");
			expect(workerStrip.className).toContain("h-7");
			expect(workerStrip.textContent).toContain("后台推进中 · 可随时补充");
			expect(workerStrip.querySelector<HTMLElement>("span[title]")?.getAttribute("title")).toBe("后台推进中 · 可随时补充");
			expect(workerStrip.querySelector<HTMLButtonElement>("[data-issue-worker-stop]")?.className).toContain("shrink-0");

			const shortcutBtn = dom.container.querySelector<HTMLButtonElement>("[data-send-shortcut-hint]")!;
			expect(shortcutBtn.className).toContain("min-w-0");
			expect(shortcutBtn.className).toContain("truncate");
			expect(shortcutBtn.querySelector("span")?.className).toContain("@max-[420px]:hidden");
			expect(shortcutBtn.querySelector("span")?.textContent).toContain("Shift+Enter");
			expect(dom.container.querySelector<HTMLButtonElement>("[data-chat-send]")?.className).toContain("shrink-0");
			expect(dom.container.querySelector<HTMLElement>("[data-chat-pane]")!.scrollWidth).toBeLessThanOrEqual(
				dom.container.querySelector<HTMLElement>("[data-chat-pane]")!.clientWidth,
			);

			// 2. Offline / auth-required status strip keeps min-w-0 truncation + full title tooltip
			act(() => store.setConnectionStatus("offline"));
			dom.render(<ChatPane store={store} issueId={issue.id} messages={[]} inlineOffline />);
			const offlineStrip = dom.container.querySelector<HTMLElement>("[data-chat-offline-banner]")!;
			expect(offlineStrip.className).toContain("min-w-0");
			expect(offlineStrip.className).toContain("w-full");
			expect(offlineStrip.querySelector<HTMLElement>("[title]")?.getAttribute("title")).toBe("连接已断开，消息暂时无法送达");
			expect(offlineStrip.querySelector<HTMLButtonElement>("[data-chat-reconnect]")?.className).toContain("shrink-0");
		});
	});

	describe("ChatHeaderBar onCollapseDock wiring & ChatPane scoped stop isolation", () => {
		it("renders compact shrink-0 expand and collapse icon buttons in docked ChatHeaderBar and fires callbacks", () => {
			const onCollapseDock = vi.fn();
			const onExpand = vi.fn();
			const onDockTabChange = vi.fn();

			dom.render(
				<ChatHeaderBar
					minimalHeader
					hasContextIssue
					activeDockTab="issue"
					onDockTabChange={onDockTabChange}
					issueTag="#I3769"
					issueTitle="多 Agent 并发压测"
					title="主对话"
					onExpand={onExpand}
					onCollapseDock={onCollapseDock}
					onOpenSettings={() => {}}
					activeRuntime={{
						runtimeMode: "agy-cli",
						runtimeLabel: "Antigravity CLI",
						modelLabel: "gemini-3-pro-high",
						displayLabel: "Antigravity CLI · gemini-3-pro-high",
						isLocalCli: true,
					}}
				/>,
			);

			const header = dom.container.querySelector<HTMLElement>("[data-chat-dock-tabs]");
			const tablist = header?.querySelector<HTMLElement>('[role="tablist"]');
			const badge = header?.querySelector<HTMLButtonElement>("[data-active-runtime-badge]");
			const expandBtn = header?.querySelector<HTMLButtonElement>("[data-chat-expand]");
			const collapseBtn = header?.querySelector<HTMLButtonElement>("[data-chat-collapse]");

			expect(expandBtn?.className).toContain("shrink-0");
			expect(expandBtn?.getAttribute("aria-label")).toBe("全屏展开对话");
			expect(expandBtn?.getAttribute("aria-pressed")).toBe("false");
			expect(collapseBtn?.className).toContain("shrink-0");
			expect(collapseBtn?.getAttribute("aria-label")).toBe("收起对话栏");
			expect(tablist?.className).toContain("shrink-0");
			expect(badge?.className).toContain("min-w-0");
			expect(badge?.className).toContain("shrink");

			act(() => expandBtn!.click());
			expect(onExpand).toHaveBeenCalledTimes(1);
			act(() => collapseBtn!.click());
			expect(onCollapseDock).toHaveBeenCalledTimes(1);

			dom.render(
				<ChatHeaderBar
					minimalHeader
					hasContextIssue
					activeDockTab="issue"
					onDockTabChange={onDockTabChange}
					issueTag="#I3769"
					issueTitle="多 Agent 并发压测"
					title="主对话"
					onExpand={onExpand}
					expanded
					onCollapseDock={onCollapseDock}
				/>,
			);
			const expandedHeader = dom.container.querySelector<HTMLElement>("[data-chat-expanded-header]");
			expect(expandedHeader).not.toBeNull();
			expect(expandedHeader?.querySelector("[data-chat-full-issue-id]")?.textContent).toBe("I3769");
			expect(expandedHeader?.querySelector("[data-chat-full-title]")?.textContent).toBe("多 Agent 并发压测");
			expect(expandedHeader?.querySelector("[data-chat-expand]")?.getAttribute("aria-label")).toBe("还原分栏");
			expect(expandedHeader?.querySelector("[data-chat-expand]")?.getAttribute("aria-pressed")).toBe("true");

			dom.render(
				<ChatHeaderBar
					minimalHeader
					hasContextIssue
					activeDockTab="issue"
					onDockTabChange={onDockTabChange}
					issueTag="#I3769"
					issueTitle="多 Agent 并发压测"
					title="主对话"
				/>,
			);
			expect(dom.container.querySelector("[data-chat-expand]")).toBeNull();
			expect(dom.container.querySelector("[data-chat-collapse]")).toBeNull();
		});

		it("wires onExpand and onCollapseDock through ChatPane in standard desktop header and omits them in mobile full-screen mode", () => {
			const store = new SyncStore();
			store.hydrate(makeBootstrap());
			const onCollapseDock = vi.fn();
			const onExpand = vi.fn();

			dom.render(<ChatPane store={store} issueId="I1" issueTitle="Issue" messages={[]} onExpand={onExpand} onCollapseDock={onCollapseDock} />);
			const desktopExpandBtn = dom.container.querySelector<HTMLButtonElement>("[data-chat-expand]");
			const desktopCollapseBtn = dom.container.querySelector<HTMLButtonElement>("[data-chat-collapse]");
			expect(desktopExpandBtn).not.toBeNull();
			expect(desktopExpandBtn?.className).toContain("shrink-0");
			expect(desktopCollapseBtn).not.toBeNull();
			expect(desktopCollapseBtn?.className).toContain("shrink-0");
			act(() => desktopExpandBtn!.click());
			expect(onExpand).toHaveBeenCalledTimes(1);
			act(() => desktopCollapseBtn!.click());
			expect(onCollapseDock).toHaveBeenCalledTimes(1);

			dom.render(
				<ChatPane store={store} issueId="I1" issueTitle="Issue" messages={[]} dockedTabs mobileMode onMobileSegmentChange={() => {}} onExpand={onExpand} onCollapseDock={onCollapseDock} />,
			);
			expect(dom.container.querySelector("[data-chat-expand]")).toBeNull();
			expect(dom.container.querySelector("[data-chat-collapse]")).toBeNull();
		});

		it("isActorRunningInThreadScope strictly isolates main chat and issue threads", () => {
			const issueTurnEvents = [
				{ actorId: "agent1", turnId: "t-i3770", kind: "status" as const, text: "running", meta: { issueId: "I3770" }, ts: BASE_TS },
				{ actorId: "agent1", turnId: "t-i3770", kind: "thinking" as const, text: "Working on I3770", meta: { issueId: "I3770" }, ts: BASE_TS + 100 },
			];
			const mainTurnEvents = [
				{ actorId: "agent1", turnId: "t-main", kind: "status" as const, text: "running", ts: BASE_TS },
				{ actorId: "agent1", turnId: "t-main", kind: "thinking" as const, text: "Working on main", ts: BASE_TS + 100 },
			];

			expect(isActorRunningInThreadScope({ events: issueTurnEvents, activeIssueId: "I3770", actorRunning: false })).toBe(false);
			expect(isActorRunningInThreadScope({ events: [], activeIssueId: null, actorRunning: true, actorIssueId: null })).toBe(true);
			expect(isActorRunningInThreadScope({ events: [], activeIssueId: "I3769", actorRunning: true, actorIssueId: null })).toBe(false);
			expect(isActorRunningInThreadScope({ events: issueTurnEvents, activeIssueId: "I3770", actorRunning: true, actorIssueId: null })).toBe(true);
			expect(isActorRunningInThreadScope({ events: issueTurnEvents, activeIssueId: "I3769", actorRunning: true, actorIssueId: null })).toBe(false);
			expect(isActorRunningInThreadScope({ events: issueTurnEvents, activeIssueId: null, actorRunning: true, actorIssueId: null })).toBe(false);
			expect(isActorRunningInThreadScope({ events: mainTurnEvents, activeIssueId: null, actorRunning: true, actorIssueId: null })).toBe(true);
			expect(isActorRunningInThreadScope({ events: mainTurnEvents, activeIssueId: "I3769", actorRunning: true, actorIssueId: null })).toBe(false);
			expect(isActorRunningInThreadScope({ events: [], activeIssueId: "I3769", actorRunning: true, actorIssueId: "I3769" })).toBe(true);
			expect(isActorRunningInThreadScope({ events: [], activeIssueId: "I3770", actorRunning: true, actorIssueId: "I3769" })).toBe(false);
			expect(isActorRunningInThreadScope({ events: [], activeIssueId: null, actorRunning: true, actorIssueId: "I3769" })).toBe(false);
			expect(isActorRunningInThreadScope({ events: issueTurnEvents, activeIssueId: "I3769", actorRunning: true, actorIssueId: "I3769" })).toBe(false);
		});

		it("hides the red Stop button on unrelated issues and main chat when shared actor runs another issue", async () => {
			const store = new SyncStore();
			store.hydrate(makeBootstrap());
			const liveLane = new LiveLaneStore();
			const interruptUrls: string[] = [];
			const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
				const url = String(input);
				if (url.includes("/interrupt")) {
					interruptUrls.push(url);
					return jsonRes({ ok: true, data: { interrupted: true } });
				}
				return jsonRes({ ok: true });
			}) as unknown as typeof fetch;

			act(() => {
				liveLane.push({ actorId: "agent1", turnId: "t-3770", kind: "status", text: "running", meta: { issueId: "I3770" }, ts: BASE_TS });
				liveLane.push({ actorId: "agent1", turnId: "t-3770", kind: "thinking", text: "处理 I3770", meta: { issueId: "I3770" }, ts: BASE_TS + 50 });
				liveLane.flushNow();
			});

			dom.render(<ChatPane store={store} liveLane={liveLane} fetchImpl={fetchImpl} issueId="I3769" messages={[]} dockedTabs />);
			expect(dom.container.querySelector("[data-chat-stop]")).toBeNull();

			act(() => dom.container.querySelector<HTMLButtonElement>('[data-chat-tab="main"]')!.click());
			expect(dom.container.querySelector("[data-chat-stop]")).toBeNull();

			dom.render(<ChatPane store={store} liveLane={liveLane} fetchImpl={fetchImpl} issueId="I3770" messages={[]} dockedTabs />);
			const stopBtn = dom.container.querySelector<HTMLButtonElement>("[data-chat-stop]");
			expect(stopBtn).not.toBeNull();
			await act(async () => stopBtn!.click());
			await flushMicrotasks();
			expect(interruptUrls).toEqual(["/api/agents/agent1/interrupt"]);
		});

		it("hides Stop button on issue thread when root actor is running main chat, and shows it on main tab", () => {
			const store = new SyncStore();
			store.hydrate(makeBootstrap());
			const liveLane = new LiveLaneStore();

			act(() => {
				liveLane.push({ actorId: "agent1", turnId: "t-main", kind: "status", text: "running", ts: BASE_TS });
				liveLane.push({ actorId: "agent1", turnId: "t-main", kind: "thinking", text: "处理主对话", ts: BASE_TS + 50 });
				liveLane.flushNow();
			});

			dom.render(<ChatPane store={store} liveLane={liveLane} issueId="I3769" messages={[]} dockedTabs />);
			expect(dom.container.querySelector("[data-chat-stop]")).toBeNull();

			act(() => dom.container.querySelector<HTMLButtonElement>('[data-chat-tab="main"]')!.click());
			expect(dom.container.querySelector("[data-chat-stop]")).not.toBeNull();
		});

		it("shows Stop button for a dedicated running issue worker on its own issue only", () => {
			const store = new SyncStore();
			store.hydrate(
				makeBootstrap({
					actors: [
						{ id: "agent1", name: "Master", kind: "root", status: "idle", issueId: null, updatedAt: BASE_TS },
						{ id: "worker-1", name: "Worker 1", kind: "worker", status: "running", issueId: "I3769", updatedAt: BASE_TS },
					],
					openIssues: [makeIssue("I3769", "工单 A", { assigneeId: "worker-1" }), makeIssue("I3770", "工单 B", { assigneeId: "worker-1" })],
				}),
			);
			const liveLane = new LiveLaneStore();

			dom.render(<ChatPane store={store} liveLane={liveLane} issueId="I3769" messages={[]} />);
			expect(dom.container.querySelector("[data-chat-stop]")).not.toBeNull();

			dom.render(<ChatPane store={store} liveLane={liveLane} issueId="I3770" messages={[]} />);
			expect(dom.container.querySelector("[data-chat-stop]")).toBeNull();
		});

		it("cancelling an in-flight local send on one issue never calls /interrupt on agent1 running another issue", async () => {
			const store = new SyncStore();
			store.hydrate(makeBootstrap());
			const liveLane = new LiveLaneStore();
			const interruptCalls: string[] = [];

			act(() => {
				liveLane.push({ actorId: "agent1", turnId: "t-3770", kind: "status", text: "running", meta: { issueId: "I3770" }, ts: BASE_TS });
				liveLane.flushNow();
			});

			const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
				const url = String(input);
				if (url.includes("/interrupt")) interruptCalls.push(url);
				return jsonRes({ ok: true, data: { interrupted: true } });
			}) as unknown as typeof fetch;

			dom.render(<ChatPane store={store} liveLane={liveLane} fetchImpl={fetchImpl} onSendMessage={vi.fn(() => new Promise<void>(() => {}))} issueId="I3769" messages={[]} />);
			expect(dom.container.querySelector("[data-chat-stop]")).toBeNull();

			const textarea = dom.container.querySelector<HTMLTextAreaElement>("textarea")!;
			act(() => setTextareaValue(textarea, "I3769 追问内容"));
			act(() => dom.container.querySelector<HTMLButtonElement>("[data-chat-send]")!.click());
			const stopBtn = dom.container.querySelector<HTMLButtonElement>("[data-chat-stop]");
			expect(stopBtn).not.toBeNull();

			await act(async () => stopBtn!.click());
			await flushMicrotasks();

			expect(interruptCalls).toHaveLength(0);
			expect(textarea.value).toBe("I3769 追问内容");
			expect(dom.container.querySelector("[data-chat-stop]")).toBeNull();
		});
	});

	describe("Main-chat preview, explicit cards & orphan trace suppression", () => {
		it("strips bold/italic, inline code, headings, links, wiki refs, embedded artifacts, blockquotes, and list markers cleanly", () => {
			expect(stripMarkdown("**短录屏 + 边点边语音吐槽**")).toBe("短录屏 + 边点边语音吐槽");
			expect(stripMarkdown("### **主对话总结**\n> - [x] 查看 `[[I3738]]` 与 [设计文档](https://example.com/doc)")).toBe("主对话总结 查看 I3738 与 设计文档");
			expect(stripMarkdown("1. __加粗__、*斜体*、_下划线_、***三重***、~~删除线~~ 与 `npm test`")).toBe("加粗、斜体、下划线、三重、删除线 与 npm test");
			expect(stripMarkdown("交付物已更新 ![[/tmp/example-workspace/deliver/report.html]] 和 [[I3738|主对话清理]]")).toBe("交付物已更新 report.html 和 主对话清理");
			expect(stripMarkdown("![界面截图](/api/images/1) 与 ![](/api/images/2)")).toBe("界面截图 与 [图片]");
			expect(stripMarkdown("保留 snake_case_var 和 2 * 3 * 4")).toBe("保留 snake_case_var 和 2 * 3 * 4");
			expect(stripMarkdown("```ts\nconst x = 1;\n```")).toBe("const x = 1;");
			expect(stripMarkdown("```foo```")).toBe("foo");
			expect(stripMarkdown("```a``` and ```b```")).toBe("a and b");
		});

		it("runs in linear time on 20k repeated unclosed Markdown tokens (no ReDoS)", () => {
			const pathological = [
				"**a".repeat(20_000),
				" **a".repeat(20_000),
				"__a".repeat(20_000),
				" __a".repeat(20_000),
				"[[a".repeat(20_000),
				"![a](".repeat(20_000),
				"[a".repeat(20_000),
				"```a".repeat(20_000),
				"```".repeat(20_000),
				" *a ".repeat(20_000),
				" _a_b".repeat(20_000),
				"~~a".repeat(20_000),
				"[^a".repeat(20_000),
				`…${"a/".repeat(10_000)}b`,
				`${"- ".repeat(20_000)}x`,
			];
			const start = performance.now();
			for (const input of pathological) stripMarkdown(input);
			expect(performance.now() - start).toBeLessThan(500);
		});

		it("tracks unread counts and latest timestamp without leaking a chat preview into InboxRail", () => {
			const messages: WireMessage[] = [
				{
					id: "m-md-1",
					threadId: "main",
					role: "assistant",
					senderId: "agent1",
					senderName: "Master",
					text: "## **短录屏 + 边点边语音吐槽**\n> 详情见 [[I3738]] 和 [说明](https://example.com)",
					createdAt: BASE_TS - 1_000,
				},
			];
			const summary = summarizeMainChatUnread(messages, 0, { at: 0, seq: 0 });
			expect(summary.unreadCount).toBe(1);
			expect(summary.latestAt).toBe(BASE_TS - 1_000);

			const store = makeMainStore(messages);
			dom.render(<InboxRail selectedIssueId={null} onSelectIssue={() => {}} store={store} />);
			const mainBtn = dom.container.querySelector<HTMLElement>("[data-inbox-main-chat]");
			expect(mainBtn?.textContent).toContain("主对话");
			expect(mainBtn?.textContent).not.toMatch(/短录屏|详情见|\*\*|##|\[\[/);
		});

		it("never auto-injects CompletionCards when issues close in SyncStore, while preserving explicit ![[Ixxxx]] EmbeddedIssueCard", () => {
			const messages: WireMessage[] = [
				{ id: "u-1", threadId: "main", role: "user", senderId: "user", text: "请处理 [[I3738]]", createdAt: BASE_TS - 5_000 },
				{ id: "a-1", threadId: "main", role: "assistant", senderId: "agent1", text: "已完成，详情见工单：\n\n![[I3738]]", createdAt: BASE_TS - 3_000 },
			];

			expect(buildTimeline(messages).every((i) => i.kind === "message")).toBe(true);

			const store = makeMainStore(messages);
			store.applyBatch([
				{ seq: 11, op: "upsert", entityType: "issue", entityId: "I3733", payload: makeIssueBase({ id: "I3733", title: "无关已已完成", status: "done", state: "done", updatedAt: BASE_TS - 2_000 }) },
				{ seq: 12, op: "upsert", entityType: "issue", entityId: "I3738", payload: makeIssueBase({ id: "I3738", title: "主对话显式嵌入工单", status: "done", state: "done", priority: 1, updatedAt: BASE_TS - 1_500 }) },
			]);

			dom.render(<ChatPane store={store} liveLane={new LiveLaneStore()} issueId={null} />);
			expect(dom.container.querySelector("[data-completion-card]")).toBeNull();
			const embeddedCard = dom.container.querySelector('[data-issue-card="I3738"]');
			expect(embeddedCard).not.toBeNull();
			expect(embeddedCard?.textContent).toContain("主对话显式嵌入工单");
		});

		it("hides historical zero-reply stopped traces when not awaiting reply, while preserving live, active-handoff, error, reply-attached, and issue-scoped traces", () => {
			const store = makeMainStore();
			const lane = new LiveLaneStore();
			const stoppedStatuses = ["stopped", "aborted", "cancelled", "canceled", "interrupted"];
			let offset = 60_000;
			for (const status of stoppedStatuses) {
				const tid = `t-hist-${status}`;
				lane.push({ actorId: "agent1", turnId: tid, kind: "tool_start", toolName: "bash", text: "drain step 1", ts: BASE_TS - offset });
				lane.push({ actorId: "agent1", turnId: tid, kind: "tool_end", toolName: "bash", ts: BASE_TS - offset + 200 });
				lane.push({ actorId: "agent1", turnId: tid, kind: "tool_start", toolName: "bash", text: "drain step 2", ts: BASE_TS - offset + 300 });
				lane.push({ actorId: "agent1", turnId: tid, kind: "tool_end", toolName: "bash", ts: BASE_TS - offset + 500 });
				lane.push({ actorId: "agent1", turnId: tid, kind: "status", text: status, ts: BASE_TS - offset + 600 });
				offset -= 2_000;
			}
			lane.push({ actorId: "agent1", turnId: "t-err", kind: "tool_start", toolName: "bash", text: "boom", ts: BASE_TS - 40_000 });
			lane.push({ actorId: "agent1", turnId: "t-err", kind: "status", text: "error", ts: BASE_TS - 39_500 });
			lane.push({ actorId: "agent1", turnId: "t-fail", kind: "tool_start", toolName: "bash", text: "fail", ts: BASE_TS - 38_000 });
			lane.push({ actorId: "agent1", turnId: "t-fail", kind: "status", text: "failed", ts: BASE_TS - 37_500 });
			lane.push({ actorId: "agent1", turnId: "t-replied-stop", kind: "tool_start", toolName: "bash", text: "check", ts: BASE_TS - 30_000 });
			lane.push({ actorId: "agent1", turnId: "t-replied-stop", kind: "tool_end", toolName: "bash", ts: BASE_TS - 29_500 });
			lane.push({ actorId: "agent1", turnId: "t-replied-stop", kind: "status", text: "stopped", ts: BASE_TS - 29_000 });
			lane.push({ actorId: "agent1", turnId: "t-active-stop", kind: "tool_start", toolName: "bash", text: "owner cmd", ts: BASE_TS - 1_500 });
			lane.push({ actorId: "agent1", turnId: "t-active-stop", kind: "tool_end", toolName: "bash", ts: BASE_TS - 1_200 });
			lane.push({ actorId: "agent1", turnId: "t-active-stop", kind: "status", text: "stopped", ts: BASE_TS - 1_000 });
			lane.push({ actorId: "agent1", turnId: "t-issue-stop", kind: "tool_start", toolName: "bash", text: "issue cmd", ts: BASE_TS - 20_000, meta: { issueId: "I3738" } });
			lane.push({ actorId: "agent1", turnId: "t-issue-stop", kind: "tool_end", toolName: "bash", ts: BASE_TS - 19_500, meta: { issueId: "I3738" } });
			lane.push({ actorId: "agent1", turnId: "t-issue-stop", kind: "status", text: "stopped", ts: BASE_TS - 19_000, meta: { issueId: "I3738" } });
			lane.flushNow();

			const mainMessages: WireMessage[] = [
				{ id: "a-replied", threadId: "main", role: "assistant", senderId: "agent1", text: "已部分完成并停止。", createdAt: BASE_TS - 28_500, meta: { turnId: "t-replied-stop" } },
			];

			dom.render(<MessageList messages={mainMessages} activeIssueId={null} store={store} liveActorId="agent1" liveActorRunning={false} awaitingReplySince={null} liveLane={lane} />);
			for (const status of stoppedStatuses) {
				expect(dom.container.querySelector(`[data-turn-trace-id="turn:t-hist-${status}"]`)).toBeNull();
			}
			expect(dom.container.querySelector('[data-turn-trace-id="turn:t-active-stop"]')).toBeNull();
			expect(dom.container.querySelector('[data-turn-trace-id="turn:t-err"]')).not.toBeNull();
			expect(dom.container.querySelector('[data-turn-trace-id="turn:t-fail"]')).not.toBeNull();
			expect(dom.container.querySelector('[data-message-id="a-replied"] [data-turn-trace="history"]')).not.toBeNull();

			const pendingOwnerMessages: WireMessage[] = [
				...mainMessages,
				{ id: "inbox:10", seq: 10, threadId: "main", role: "user", senderId: "user", text: "继续", createdAt: BASE_TS - 2_500 },
			];
			dom.render(<MessageList messages={pendingOwnerMessages} activeIssueId={null} store={store} liveActorId="agent1" liveActorRunning={false} awaitingReplySince={BASE_TS - 2_000} liveLane={lane} />);
			expect(dom.container.querySelector('[data-turn-trace-id="turn:t-active-stop"]')).not.toBeNull();
			for (const status of stoppedStatuses) {
				expect(dom.container.querySelector(`[data-turn-trace-id="turn:t-hist-${status}"]`)).toBeNull();
			}

			act(() => {
				lane.push({ actorId: "agent1", turnId: "t-live", kind: "status", text: "running", ts: BASE_TS, meta: { mainInputSeq: 10 } });
				lane.push({ actorId: "agent1", turnId: "t-live", kind: "tool_start", toolName: "bash", text: "working", ts: BASE_TS + 100, meta: { mainInputSeq: 10 } });
				lane.flushNow();
			});
			dom.render(<MessageList messages={pendingOwnerMessages} activeIssueId={null} store={store} liveActorId="agent1" liveActorRunning={true} awaitingReplySince={null} liveLane={lane} />);
			expect(dom.container.querySelector('[data-turn-trace="live"]')).not.toBeNull();

			dom.render(<MessageList messages={[]} activeIssueId="I3738" store={store} liveActorId="agent1" liveActorRunning={false} awaitingReplySince={null} liveLane={lane} />);
			expect(dom.container.querySelector('[data-turn-trace-id="turn:t-issue-stop"]')).not.toBeNull();
		});
	});

	describe("Contextual hints & send shortcut preference", () => {
		const hint = () => document.querySelector<HTMLElement>("[data-contextual-hint]");
		it("keeps the complete first question until setup succeeds, then sends once", async () => {
			const store = makeMainStore(), setup = vi.fn(), send = vi.fn(async () => {}), key = draftKeyForThread();
			const text = "请逐条检查这份报告。\n".repeat(30).trim();
			writeDraftQuote(key, { scopeKey: key, sourceMessageId: "q", authorLabel: "我", excerpt: "上文" });
			appendDraftAttachments(key, [{ id: "doc", kind: "file", name: "report.md", url: "/api/files/doc" }]);
			dom.render(<ChatPane store={store} onOpenSetup={setup} onSendMessage={send} />);
			const input = dom.container.querySelector("textarea")!;
			act(() => setFieldValue(input, text));
			act(() => { input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true })); });
			await flushMicrotasks();
			expect(send).not.toHaveBeenCalled();
			expect(store.getRecentMessages()).toHaveLength(0);
			expect(readDraft(key)).toBe(text);
			expect(input.value).toBe(text);
			expect(dom.container.querySelector("[data-quote-strip]")).not.toBeNull();
			expect(dom.container.querySelector("[data-composer-attachment]")).not.toBeNull();
			expect(dom.container.querySelector("[data-chat-send]")?.textContent).toBe("配置并发送");
			expect(setup).toHaveBeenCalledOnce();
			await act(async () => setup.mock.calls[0]![0]());
			expect(send).toHaveBeenCalledOnce();
			expect(send).toHaveBeenCalledWith(expect.objectContaining({ body: "> 我\n> 上文\n\n" + text + "\n\n[report.md](/api/files/doc)" }));
			expect(input.value).toBe("");
		});

		it.each(["edit", "new quote", "new attachment", "other thread", "unmount"])("setup cannot send a stale draft after %s", async change => {
			const store = makeMainStore(), setup = vi.fn(), send = vi.fn(async () => {}), key = draftKeyForThread();
			dom.render(<ChatPane store={store} onOpenSetup={setup} onSendMessage={send} />);
			const input = dom.container.querySelector("textarea")!;
			act(() => setFieldValue(input, "初稿"));
			act(() => dom.container.querySelector<HTMLButtonElement>("[data-chat-send]")!.click());
			expect(send).not.toHaveBeenCalled();
			if (change === "edit") act(() => setFieldValue(input, "新草稿"));
			else if (change === "new quote") act(() => { writeDraftQuote(key, { scopeKey: key, sourceMessageId: "q", authorLabel: "我", excerpt: "新引用" }); });
			else if (change === "new attachment") act(() => { appendDraftAttachments(key, [{ id: "doc", kind: "file", name: "new.md", url: "/api/files/doc" }]); });
			else dom.render(change === "unmount" ? null : <ChatPane store={store} issueId="I3775" messages={[]} />);
			await act(async () => setup.mock.calls[0]![0]());
			expect(send).not.toHaveBeenCalled();
			expect(readDraft(key)).toBe(change === "edit" ? "新草稿" : "初稿");
		});

		it.each(["default", "codex-cli/gpt-5"])("preserves the issue target and honors an explicit worker runtime (%s)", async model => {
			const store = new SyncStore(), setup = vi.fn(), send = vi.fn(async () => {});
			store.hydrate(makeBootstrap({
				actors: [{ id: "worker", name: "Worker", kind: "worker", status: "idle", model, updatedAt: BASE_TS }],
				openIssues: [makeIssue("I5115", "回复", { assigneeId: "worker" })], onboardingDone: false,
			}));
			dom.render(<ChatPane store={store} issueId="I5115" messages={[]} onOpenSetup={setup} onSendMessage={send} undoWindowMs={0} />);
			act(() => setFieldValue(dom.container.querySelector("textarea")!, "沿用本工单"));
			await act(async () => dom.container.querySelector<HTMLButtonElement>("[data-chat-send]")!.click());
			if (model === "default") {
				expect(send).not.toHaveBeenCalled();
				await act(async () => setup.mock.calls[0]![0]());
			} else expect(setup).not.toHaveBeenCalled();
			expect(send).toHaveBeenCalledOnce();
			expect(send).toHaveBeenCalledWith(expect.objectContaining({ body: "沿用本工单", threadId: "issue:I5115", issueId: "I5115" }));
		});

		it("removes the discovery prompt when workspace issues arrive without marking a scan done", () => {
			const store = makeMainStore();
			dom.render(<ChatPane store={store} onOpenDiscovery={vi.fn()} />);
			expect(hint()?.dataset.contextualHint).toBe("discovery");
			act(() => store.hydrate(makeBootstrap()));
			expect(hint()).toBeNull();
			expect(localStorage.getItem("leaf.hint.scanned.v1")).toBeNull();
		});

		it("keeps the scan action through a greeting and hides it after a conversation or an explicit dismissal", async () => {
			const store = makeMainStore(), open = vi.fn(), onSendMessage = vi.fn(async () => {});
			const chat = <ChatPane store={store} centered onOpenDiscovery={open} onSendMessage={onSendMessage} />;
			dom.render(chat);
			expect(dom.container.querySelector("[data-first-run-intro], [data-starter-card]")).toBeNull();
			expect(hint()?.textContent).toContain("先扫描电脑里的现有项目，让我接管近期工作并列出可推进事项。");
			const ta = dom.container.querySelector("textarea")!;
			act(() => setFieldValue(ta, "hello"));
			act(() => dom.container.querySelector<HTMLButtonElement>("[data-chat-send]")!.click());
			await flushMicrotasks();
			expect(onSendMessage).toHaveBeenCalledWith(expect.objectContaining({ body: "hello" }));
			expect(hint()?.textContent).toContain("盘点现有项目");
			expect(open).not.toHaveBeenCalled();
			act(() => dom.container.querySelector<HTMLButtonElement>("[data-open-discovery]")!.click());
			expect(open).toHaveBeenCalledOnce();
			expect(hint()).not.toBeNull();
			dom.render(<ChatPane store={store} messages={makeMessages(2)} onOpenDiscovery={open} />);
			expect(hint()).toBeNull();
			dom.render(<ChatPane store={store} messages={makeMessages(1)} onOpenDiscovery={open} />);
			expect(hint()).not.toBeNull();
			act(() => hint()!.querySelector<HTMLButtonElement>('[aria-label="关闭提示"]')!.click());
			expect(hint()).toBeNull();
			dom.render(<ChatPane key="reload" store={store} onOpenDiscovery={open} />);
			expect(hint()).toBeNull();
		});

		it("only offers discovery in configured local main chat and yields to offline and secret warnings", () => {
			const store = makeMainStore(), open = vi.fn();
			dom.render(<ChatPane store={store} onOpenSetup={vi.fn()} onOpenDiscovery={open} />);
			expect(dom.container.querySelector("[data-empty-open-setup]")).not.toBeNull();
			expect(hint()).toBeNull();
			dom.render(<ChatPane store={store} issueId="I3775" onOpenDiscovery={open} messages={[]} />);
			expect(hint()).toBeNull();
			dom.render(<ChatPane store={store} />);
			expect(hint()).toBeNull();
			dom.render(<ChatPane store={store} onOpenDiscovery={open} />);
			act(() => store.setConnectionStatus("offline"));
			expect(hint()).toBeNull();
			act(() => store.setConnectionStatus("open"));
			expect(hint()).not.toBeNull();
			act(() => setFieldValue(dom.container.querySelector("textarea")!, "sk-" + "abcdefg12345".repeat(4)));
			expect(dom.container.querySelector("[data-secret-warning]")).not.toBeNull();
			expect(hint()).toBeNull();
			act(() => setFieldValue(dom.container.querySelector("textarea")!, ""));
			expect(hint()?.dataset.contextualHint).toBe("discovery");
		});

		it("only highlights a running child, not the running root, and remembers closing it until reset", () => {
			const store = new SyncStore(), base = makeBootstrap();
			store.hydrate(base);
			const render = (key: string) => dom.render(<WorkbenchShell key={key} viewportWidth={1440} store={store} standaloneMainChatPanel={ctx => ctx.collaborationTrigger} />);
			render("start");
			const trigger = () => dom.container.querySelector<HTMLButtonElement>("[data-collaboration-trigger]")!;
			expect(trigger().title).toContain("后台助手");
			expect(hint()).toBeNull();
			act(() => store.hydrate({ ...base, actors: [...base.actors, { id: "w", name: "W", kind: "worker", status: "running", updatedAt: BASE_TS }] }));
			expect(hint()?.textContent).toContain("后台助手正在并行处理点击图标可查看各后台助手的任务进展，或随时停止单路任务。");
			expect(trigger().hasAttribute("data-spotlight")).toBe(true);
			act(() => hint()!.querySelector("button")!.click());
			render("reload");
			expect(hint()).toBeNull();
			act(() => setHintsEnabled("reset"));
			expect(hint()?.dataset.contextualHint).toBe("workers");
			act(() => trigger().click());
			expect(hint()).toBeNull();
		});

		it("points to the board only for a linked main-chat todo and an empty pending queue", () => {
			const store = new SyncStore(), open = vi.fn();
			const render = (text: string, busy = false) => {
				const report = { ...makeMessages(2)[1]!, text };
				act(() => {
					store.hydrate(makeBootstrap({ openIssues: [makeIssue("I1", "scan"), makeIssue("I2", "candidate", { status: "todo" })], recentMessages: [report] }));
					seedOwnerRail(store, busy ? { pending: [makeOwnerRailItem({ id: "I3", attentionKind: "unread" })] } : {});
				});
				dom.render(<InboxRail key={text + busy} store={store} selectedIssueId={null} onSelectIssue={vi.fn()} onOpenKanban={open} />);
			};
			render("[[I1]] and `[[I2]]`");
			expect(hint()).toBeNull();
			expect(dom.container.textContent).not.toContain("正在后台推进");
			act(() => store.applyAction({ seq: store.appliedSeq + 1, entityType: "actor", op: "upsert", entityId: "w",
				payload: { id: "w", kind: "worker", name: "W", status: "running", issueId: "I1", updatedAt: BASE_TS } }));
			expect(dom.container.textContent).toContain("有 1 张工单正在后台推进 → 去看板");
			render("[[I2]]", true);
			expect(hint()).toBeNull();
			render("[[I2|候选]]");
			expect(hint()?.textContent).toContain("新待办已收入「看板」未确认事项默认留在「待办」，打开「看板」即可查看或调整优先级。");
			const target = dom.container.querySelector<HTMLButtonElement>("[data-rail-kanban][data-spotlight]")!;
			act(() => target.click());
			expect(open).toHaveBeenCalledOnce();
			render("[[I2]]");
			expect(hint()).toBeNull();
		});

		it("prioritizes the first decision over discovery, with warnings taking precedence", () => {
			const store = makeMainStore(), select = vi.fn();
			seedOwnerRail(store);
			const rail = <InboxRail store={store} selectedIssueId={null} onSelectIssue={vi.fn()} onSelectPending={select} />;
			const chat = <ChatPane store={store} onOpenDiscovery={vi.fn()} />;
			dom.render(<>{rail}{chat}</>);
			expect(dom.container.textContent).toContain("暂无待处理工单需你拍板或查阅进展的工单会汇总于此。");
			const pending = ["I12", "I13"].map(id => makeOwnerRailItem({ id, attentionKind: "needs_reply" }));
			act(() => { seedOwnerRail(store, { pending }); });
			expect(document.querySelectorAll("[data-contextual-hint]")).toHaveLength(1);
			expect(dom.container.querySelector("[data-inbox-item=I12][data-spotlight]")).not.toBeNull();
		expect(hint()?.textContent).toContain("有工单等你拍板点开标记「等你拍板」的工单查看进展，回复决定后助手会继续推进。");
			act(() => store.setConnectionStatus("offline"));
			expect(hint()).toBeNull();
			act(() => store.setConnectionStatus("open"));
			expect(hint()?.dataset.contextualHint).toBe("pending");
			act(() => dom.container.querySelector<HTMLButtonElement>('[data-inbox-item="I13"]')!.click());
			expect(select).toHaveBeenCalledWith(expect.objectContaining({ id: "I13" }), ["I12", "I13"]);
			expect(hint()).toBeNull();
			dom.render(rail);
			expect(hint()).toBeNull();
		});

		it("keeps the hosted quota notice without host log or model controls", () => {
			localStorage.setItem("leaf.hint.workspace.v1", "1");
			const store = makeMainStore();
			act(() => publishActiveRuntimeConfig({ managedRuntime: true, configured: true }));
			const failed = { ...makeMessages(1)[0]!, receipt: { failed: true, error: "[partner-quota]" } };
			dom.render(<ChatPane store={store} messages={[failed]} onOpenSettings={vi.fn()} />);
			expect(hint()?.textContent).toContain("当前时段共享额度已用满");
			expect(hint()?.textContent).not.toMatch(/导出日志|检查密钥|切换模型/);
		});

		it("offers troubleshooting on a failed receipt and keeps discovery hidden after the reply", async () => {
			localStorage.setItem("leaf.hint.workspace.v1", "1");
			const store = makeMainStore(), settings = vi.fn(), load = vi.fn(() => jsonRes({ text: "diagnostics" }));
			const fetchImpl: typeof fetch = async url => String(url).endsWith("/api/diagnostics/export") ? load() : jsonRes({ settings: { "model.root": "gpt-5" } });
			vi.stubGlobal("URL", class extends URL { static createObjectURL = () => "blob:diagnostics"; });
			const save = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
			const failed = { ...makeMessages(1)[0]!, receipt: { failed: true } };
			const render = (messages: WireMessage[]) => dom.render(<ChatPane store={store} messages={messages} onOpenSettings={settings} onOpenDiscovery={vi.fn()} fetchImpl={fetchImpl} />);
			const action = (name: string) => [...hint()!.querySelectorAll("button")].find(b => b.textContent === name)!;
			render([failed]);
			await flushMicrotasks();
			expect(dom.container.querySelector('[data-receipt-stage="failed"]')?.textContent).toBe("处理失败");
			expect(hint()?.dataset.contextualHint).toBe("failure");
			expect(hint()?.closest("[data-composer-shell]")).not.toBeNull();
			expect(dom.container.querySelector("[data-active-runtime-badge] .lucide-chevron-down")).not.toBeNull();
			expect(load).not.toHaveBeenCalled();
			await act(async () => action("导出日志").click());
			expect(load).toHaveBeenCalledOnce();
			expect(save.mock.contexts[0]).toMatchObject({ href: "blob:diagnostics" });
			render([failed, makeMessages(2)[1]!]);
			expect(hint()).toBeNull();
			render([failed]);
			act(() => action("切换模型").click());
			expect(settings).toHaveBeenCalledOnce();
			expect(hint()?.dataset.contextualHint).toBe("discovery");
		});

		it("keeps focus when WebKit dispatches Escape immediately after cancelling composition", () => {
			dom.render(<ChatPane store={new SyncStore()} />);
			const ta = dom.container.querySelector("textarea")!;
			const onKey = vi.fn();
			window.addEventListener("keydown", onKey);
			try {
				act(() => {
					ta.focus();
					ta.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
					ta.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
					ta.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
				});
				expect(document.activeElement).toBe(ta);
				expect(onKey).not.toHaveBeenCalled();
				act(() => {
					ta.dispatchEvent(new KeyboardEvent("keyup", { key: "Escape", bubbles: true }));
					ta.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
				});
				expect(document.activeElement).not.toBe(ta);
			} finally {
				window.removeEventListener("keydown", onKey);
			}
		});

		it("defaults to Enter send (including unset/invalid localStorage), guards IME & Shift+Enter, and persists switching to mod-enter in SettingsPage", async () => {
			expect(localStorage.getItem("leaf.pref.sendShortcut")).toBeNull();
			expect(readSendShortcut()).toBe("enter");
			localStorage.setItem("leaf.pref.sendShortcut", "invalid-legacy-mode");
			expect(readSendShortcut()).toBe("enter");
			localStorage.removeItem("leaf.pref.sendShortcut");

			const store = new SyncStore();
			const onSendMessage = vi.fn<(payload: ChatSendPayload) => Promise<void>>(async () => {});
			const fetchImpl = vi.fn(async () => jsonRes({ settings: {} })) as unknown as typeof fetch;

			dom.render(
				<>
					<SettingsPage fetchImpl={fetchImpl} />
					<ChatPane store={store} onSendMessage={onSendMessage} />
				</>,
			);

			const enterOpt = dom.container.querySelector<HTMLButtonElement>('[data-send-shortcut-option="enter"]')!;
			const modOpt = dom.container.querySelector<HTMLButtonElement>('[data-send-shortcut-option="mod-enter"]')!;
			expect(readSendShortcut()).toBe("enter");
			expect(enterOpt.getAttribute("aria-pressed")).toBe("true");
			expect(modOpt.getAttribute("aria-pressed")).toBe("false");
			const hint = dom.container.querySelector('[data-send-shortcut-hint="enter"]');
			expect(hint?.textContent).toContain("Enter");
			expect(hint?.textContent).toContain("Shift+Enter");
			expect(dom.container.querySelector("[data-chat-send]")?.getAttribute("title")).toBe("发送（Enter）");

			const ta = dom.container.querySelector("textarea")!;
			act(() => setFieldValue(ta, "测试默认 Enter 发送"));

			const shiftEnter = new KeyboardEvent("keydown", { key: "Enter", shiftKey: true, bubbles: true, cancelable: true });
			const altEnter = new KeyboardEvent("keydown", { key: "Enter", altKey: true, bubbles: true, cancelable: true });
			act(() => {
				ta.dispatchEvent(shiftEnter);
				ta.dispatchEvent(altEnter);
			});
			expect(shiftEnter.defaultPrevented).toBe(false);
			expect(altEnter.defaultPrevented).toBe(false);
			expect(onSendMessage).not.toHaveBeenCalled();

			act(() => {
				ta.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
				ta.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
				ta.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
			});
			expect(onSendMessage).not.toHaveBeenCalled();

			act(() => ta.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", isComposing: true, bubbles: true })));
			expect(onSendMessage).not.toHaveBeenCalled();

			const key229Ev = new KeyboardEvent("keydown", { key: "Enter", bubbles: true });
			Object.defineProperty(key229Ev, "keyCode", { value: 229 });
			act(() => ta.dispatchEvent(key229Ev));
			expect(onSendMessage).not.toHaveBeenCalled();
			await new Promise(resolve => setTimeout(resolve, 0));

			const plainEnter = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
			act(() => ta.dispatchEvent(plainEnter));
			expect(plainEnter.defaultPrevented).toBe(true);
			expect(onSendMessage).toHaveBeenCalledTimes(1);
			expect(onSendMessage.mock.calls[0]![0]!.body).toBe("测试默认 Enter 发送");
			await flushMicrotasks();

			act(() => modOpt.click());
			expect(localStorage.getItem("leaf.pref.sendShortcut")).toBe("mod-enter");
			expect(readSendShortcut()).toBe("mod-enter");
			expect(modOpt.getAttribute("aria-pressed")).toBe("true");
			expect(enterOpt.getAttribute("aria-pressed")).toBe("false");
			expect(dom.container.querySelector('[data-send-shortcut-hint="mod-enter"]')).not.toBeNull();

			act(() => setFieldValue(ta, "回到组合键发送"));
			const modModeNewline = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
			act(() => ta.dispatchEvent(modModeNewline));
			expect(modModeNewline.defaultPrevented).toBe(false);
			expect(onSendMessage).toHaveBeenCalledTimes(1);

			act(() => ta.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true })));
			expect(onSendMessage).toHaveBeenCalledTimes(2);
			expect(onSendMessage.mock.calls[1]![0]!.body).toBe("回到组合键发送");

			act(() => enterOpt.click());
			await flushMicrotasks();
			expect(localStorage.getItem("leaf.pref.sendShortcut")).toBe("enter");
			expect(readSendShortcut()).toBe("enter");
			expect(dom.container.querySelector('[data-send-shortcut-hint="enter"]')).not.toBeNull();
		});

		it("syncs send shortcut preference across tabs via storage event and falls back to enter when cleared", () => {
			dom.render(<ChatPane store={new SyncStore()} />);
			expect(dom.container.querySelector('[data-send-shortcut-hint="enter"]')).not.toBeNull();

			act(() => {
				localStorage.setItem("leaf.pref.sendShortcut", "mod-enter");
				window.dispatchEvent(new StorageEvent("storage", { key: "leaf.pref.sendShortcut", newValue: "mod-enter" }));
			});
			expect(dom.container.querySelector('[data-send-shortcut-hint="mod-enter"]')).not.toBeNull();

			act(() => {
				localStorage.removeItem("leaf.pref.sendShortcut");
				window.dispatchEvent(new StorageEvent("storage", { key: "leaf.pref.sendShortcut", newValue: null }));
			});
			expect(dom.container.querySelector('[data-send-shortcut-hint="enter"]')).not.toBeNull();

			act(() => writeSendShortcut("mod-enter"));
			expect(dom.container.querySelector('[data-send-shortcut-hint="mod-enter"]')).not.toBeNull();
		});

		it("toggles the send key in place without changing the draft, and resets only hints", async () => {
			const store = makeMainStore(), open = vi.fn();
			dom.render(<><ChatPane store={store} onOpenDiscovery={open} /><SettingsPage fetchImpl={async () => jsonRes({ settings: {} })} /></>);
			const toggle = dom.container.querySelector<HTMLButtonElement>('[role="switch"][aria-label="新手场景提示"]')!;
			const shortcut = dom.container.querySelector<HTMLButtonElement>("button[data-send-shortcut-hint]")!;
			const ta = dom.container.querySelector("textarea")!;
			act(() => setFieldValue(ta, "这是草稿"));
			act(() => shortcut.click());
			expect(readSendShortcut()).toBe("mod-enter");
			expect(shortcut.dataset.sendShortcutHint).toBe("mod-enter");
			expect(dom.container.querySelector('[data-send-shortcut-option="mod-enter"]')?.getAttribute("aria-pressed")).toBe("true");
			act(() => toggle.click());
			expect(toggle.getAttribute("aria-checked")).toBe("false");
			expect(hint()).toBeNull();
			act(() => toggle.click());
			act(() => hint()!.querySelector<HTMLButtonElement>('[aria-label="关闭提示"]')!.click());
			expect(hint()).toBeNull();
			const reset = [...dom.container.querySelectorAll("button")].find(b => b.textContent === "重新显示")!;
			act(() => reset.click());
			expect(hint()).not.toBeNull();
			expect(readSendShortcut()).toBe("mod-enter");
			act(() => shortcut.click());
			expect(readSendShortcut()).toBe("enter");
			expect(ta.value).toBe("这是草稿");
			await flushMicrotasks();
		});

		it("renders the lazy ManagedRuntimeWelcome hero on empty hosted main chat without starter buttons", async () => {
			const store = new SyncStore();
			store.hydrate(makeBootstrapBase({ dbEpoch: "epoch-welcome", onboardingDone: true }));
			act(() => publishActiveRuntimeConfig({ managedRuntime: true, configured: true, rootRuntime: "api", projectRuntime: "api" }));
			dom.render(<ChatPane store={store} messages={[]} />);
			await flushLazy(() => Boolean(dom.container.querySelector("[data-managed-runtime-welcome]")));

			const welcome = dom.container.querySelector<HTMLElement>("[data-managed-runtime-welcome]");
			expect(welcome).not.toBeNull();
			expect(welcome?.textContent).toContain("有什么活，直接一股脑交代进来");
			expect(welcome?.textContent).toContain("像平时聊天一样交代任务，后台会自动组队、跨模型共享记忆并持续推进。");
			expect(welcome?.textContent).toContain("连着发，并行干");
			expect(welcome?.textContent).toContain("记忆互通，自动挑模型");
			expect(welcome?.textContent).toContain("关掉网页接着跑");
			expect(welcome?.querySelectorAll("button")).toHaveLength(1);
			expect(welcome?.querySelector("[data-managed-tour-replay]")).not.toBeNull();
			expect(document.querySelector("[data-managed-onboarding-tour]")).not.toBeNull();
			expect(dom.container.querySelector("[data-message-list-empty]")).toBeNull();

			// Once messages exist, the hosted welcome hero gives way to the timeline
			dom.render(<ChatPane store={store} messages={makeMessages(2)} />);
			await flushMicrotasks();
			expect(dom.container.querySelector("[data-managed-runtime-welcome]")).toBeNull();
			expect(document.querySelector("[data-managed-onboarding-tour]")).toBeNull();
			act(() => { store.reset(); });
		});
	});
});
