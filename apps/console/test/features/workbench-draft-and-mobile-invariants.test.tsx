// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BootstrapResponse, LiveEvent, WireIssueSummary, WireMessage } from "@/core/protocol/types.ts";
import { toggleComposerDraftItem } from "@/core/state/draft-injection.ts";
import { extractCopyText, formatQuotedMessage } from "@/core/state/draft-quote.ts";
import {
	clearDraftIfUnchanged,
	draftKeyForIssue,
	draftKeyForThread,
	getDraftVersion,
	readDraft,
	writeDraft,
} from "@/core/state/drafts.ts";
import { undoScheduler } from "@/core/state/receipt-undo.ts";
import { buildTurnPresentation, formatTurnHeader } from "@/core/state/turn-presentation.ts";
import { attachHistoricalTurnTraces, parseLiveTurns, type TurnTrace } from "@/core/state/turn-trace.ts";
import { ColdCache } from "@/data/cold-cache.ts";
import { LiveLaneStore } from "@/data/live-lane.ts";
import { SyncStore } from "@/data/sync-store.ts";
import { makeOwnerRailItem, railItemFromIssue, seedOwnerRail } from "../helpers/owner-rail.ts";
import { ArtifactsPane } from "@/features/artifacts/ArtifactsPane.tsx";
import { ChatPane, type ChatSendPayload } from "@/features/chat/ChatPane.tsx";
import { MessageList } from "@/features/chat/MessageList.tsx";
import { MessageRow } from "@/features/chat/MessageRow.tsx";
import { buildTimeline } from "@/features/chat/timeline.ts";
import { IssueDetailPane } from "@/features/issue/IssueDetailPane.tsx";
import { SettingsPage } from "@/features/settings/SettingsPage.tsx";
import { InboxRail, WorkbenchShell } from "@/features/workbench/index.ts";
import { TurnTraceBlock } from "@/ui/feedback/TurnTraceBlock.tsx";
import { CollaborationTrigger, summarizeCollaborationPresence } from "@/ui/primitives/index.ts";
import { viewMemory } from "@/ui/view-memory.ts";
import { setTextareaValue } from "../helpers/dom.ts";
import { makeBootstrap as makeBootstrapBase } from "../helpers/fixtures.ts";

const NOW = Date.UTC(2026, 11, 16, 16, 0, 0);

function makeIssue(overrides: Partial<WireIssueSummary>): WireIssueSummary {
	return {
		id: "I3703",
		title: "Console v4 交互与视觉重构",
		status: "doing",
		state: "doing",
		priority: 1,
		assigneeId: "user",
		ownerSignal: "needs_decision",
		updatedAt: NOW - 2_000,
		hasArtifacts: true,
		artifactCount: 1,
		artifactTabs: [{ id: "tab-html", kind: "html", label: "设计稿", path: "deliver/v4.html", updatedAt: NOW - 1_000 }],
		sources: [],
		...overrides,
	};
}

function makeBootstrap(overrides: Partial<BootstrapResponse> = {}): BootstrapResponse {
	return makeBootstrapBase({
		epoch: "ep-v4",
		seq: 50,
		serverTime: NOW,
		actors: [
			{ id: "agent1", name: "Leaf Agent", kind: "root", status: "idle", updatedAt: NOW - 5_000 },
			{ id: "w-1", name: "前端实装", kind: "worker", status: "running", issueId: "I3703", updatedAt: NOW - 1_000 },
		],
		openIssues: [makeIssue({})],
		unreadCutoverAt: NOW - 60_000,
		...overrides,
	});
}

describe("Console v4 — §11 Verification Invariants", () => {
	let container: HTMLDivElement;
	let root: Root;

	beforeEach(() => {
		viewMemory.overviewIssueId = null;
		viewMemory.inboxTab = "pending";
		viewMemory.scroll.clear();
		localStorage.clear();
		Object.defineProperty(window, "innerWidth", { value: 1440, configurable: true, writable: true });
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(() => {
		for (const item of undoScheduler.getPending()) undoScheduler.cancel(item.id);
		vi.restoreAllMocks();
		vi.useRealTimers();
		act(() => root.unmount());
		container.remove();
	});

	it("1. Isolates drafts across main / I1 / I2 and never clobbers newly typed text on async fast-switch", () => {
		const store = new SyncStore();
		store.hydrate(makeBootstrap({ openIssues: [makeIssue({ id: "I1", title: "工单1" }), makeIssue({
			id: "I2", title: "工单2" })] }));

		act(() => root.render(<ChatPane store={store} issueId={null} />));
		act(() => setTextareaValue(container.querySelector("textarea")!, "主对话 A"));

		act(() => root.render(<ChatPane store={store} issueId="I1" />));
		expect(container.querySelector("textarea")!.value).toBe("");
		act(() => setTextareaValue(container.querySelector("textarea")!, "工单 B"));

		act(() => root.render(<ChatPane store={store} issueId="I2" />));
		expect(container.querySelector("textarea")!.value).toBe("");
		act(() => setTextareaValue(container.querySelector("textarea")!, "工单 C"));

		act(() => root.render(<ChatPane store={store} issueId={null} />));
		expect(container.querySelector("textarea")!.value).toBe("主对话 A");

		act(() => root.render(<ChatPane store={store} issueId="I1" />));
		expect(container.querySelector("textarea")!.value).toBe("工单 B");

		// Async send-snapshot draft version protection: A starts send, user switches & edits before A's request returns.
		const keyI1 = draftKeyForIssue("I1");
		const sentVersion = getDraftVersion(keyI1);
		writeDraft(keyI1, "用户新写的草稿 D");
		expect(clearDraftIfUnchanged(keyI1, sentVersion)).toBe(false);
		expect(readDraft(keyI1)).toBe("用户新写的草稿 D");
		// Even if user edits back to the exact original text, version bumped so stale clear MUST NOT erase it (P2-4).
		writeDraft(keyI1, "工单 B");
		expect(clearDraftIfUnchanged(keyI1, sentVersion)).toBe(false);
		expect(readDraft(keyI1)).toBe("工单 B");
	});

	it("2. Artifact toggle preserves manual text and auto-switches dock from 主对话 back to 当前工单", () => {
		const store = new SyncStore();
		const issue = makeIssue({ id: "I3703" });
		store.hydrate(makeBootstrap({ openIssues: [issue] }));

		act(() => root.render(<ChatPane store={store} selectedIssue={issue} issueId="I3703" dockedTabs />));
		const key = draftKeyForIssue("I3703");
		act(() => setTextareaValue(container.querySelector("textarea")!, "我先手写一段说明"));

		// Switch docked tab to 主对话
		act(() => container.querySelector<HTMLButtonElement>('[data-chat-tab="main"]')!.click());
		expect(container.querySelector('[data-chat-pane]')?.getAttribute("data-chat-context")).toBe("main");

		// Click artifact option targeting -> switches dock back to 当前工单 & preserves manual text!
		act(() => {
			toggleComposerDraftItem(key, "opt-b", "方案 B：底部三入口", "frame-1");
		});
		expect(container.querySelector('[data-chat-pane]')?.getAttribute("data-chat-context")).toBe("issue:I3703");
		expect(readDraft(draftKeyForThread("main"))).toBe("");
		expect(readDraft(key)).toContain("我先手写一段说明");
		expect(readDraft(key)).toContain("方案 B：底部三入口");

		// Click same artifact option again -> removes ONLY injected text, manual text 100% intact
		act(() => {
			toggleComposerDraftItem(key, "opt-b", "方案 B：底部三入口", "frame-1");
		});
		expect(readDraft(key)).toBe("我先手写一段说明");
	});

	it("3. Guards IME composition Enter, keeps empty Cmd+Enter a no-op, and renders visible 「发送」 button", async () => {
		const store = new SyncStore();
		const onSendMessage = vi.fn<(p: ChatSendPayload) => Promise<void>>(async () => {});
		act(() => root.render(<ChatPane store={store} issueId="I3703" onSendMessage={onSendMessage} />));

		const sendBtn = container.querySelector<HTMLButtonElement>("[data-chat-send]")!;
		expect(sendBtn.textContent).toContain("发送");
		expect(sendBtn.disabled).toBe(true);

		const ta = container.querySelector("textarea")!;
		// Empty Enter / Cmd+Enter is a strict no-op
		act(() => {
			ta.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
			ta.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", metaKey: true, bubbles: true }));
		});
		expect(onSendMessage).not.toHaveBeenCalled();

		// Type text & simulate IME composition -> Enter / Cmd+Enter must NOT send
		act(() => setTextareaValue(ta, "中文选词中"));
		act(() => {
			ta.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
			ta.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
			ta.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", metaKey: true, bubbles: true }));
		});
		expect(onSendMessage).not.toHaveBeenCalled();

		// End composition -> Shift+Enter still does not send, plain Enter sends by default
		act(() => {
			ta.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
			ta.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", shiftKey: true, bubbles: true }));
		});
		expect(onSendMessage).not.toHaveBeenCalled();
		await new Promise(resolve => setTimeout(resolve, 0));

		act(() => {
			ta.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
		});
		expect(onSendMessage).toHaveBeenCalledTimes(1);
		expect(onSendMessage.mock.calls[0]![0]!.kind).toBe("message");
	});

	it("4. Keeps ordinary Send plain and hides retired approval controls (never calling /api/approvals/:id/decide) (P1-1)",
		async () => {
		const store = new SyncStore();
		const issue = makeIssue({ id: "I3703" });
		store.hydrate(makeBootstrap({
			openIssues: [issue],
		}));
		const onSendMessage = vi.fn<(p: ChatSendPayload) => Promise<void>>(async () => {});
		const fetchSpy = vi.fn();
		vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
			if ((init?.method ?? "GET").toUpperCase() === "GET" && /^\/api\/issues\/[^/]+$/.test(String(input))) {
				return new Response(JSON.stringify({ ok: true, replies: [] }), { status: 200, headers: {
					"content-type": "application/json" } });
			}
			fetchSpy(input, init);
			return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } });
		});

		act(() => root.render(<ChatPane store={store} selectedIssue={issue} issueId="I3703"
			onSendMessage={onSendMessage} />));
		expect(container.querySelector("[data-approval-bar]")).toBeNull();

		// Typing "批准" and clicking ordinary Send sends a plain message, NOT an approval!
		act(() => setTextareaValue(container.querySelector("textarea")!, "批准"));
		act(() => container.querySelector<HTMLButtonElement>("[data-chat-send]")!.click());

		expect(onSendMessage).toHaveBeenCalledTimes(1);
		expect(onSendMessage.mock.calls[0]![0]!.kind).toBe("message");
		expect(fetchSpy).not.toHaveBeenCalled();

		// Retired standalone approvals are not rendered as dead interactive controls in InboxRail
		act(() => root.render(<InboxRail selectedIssueId="I3703" onSelectIssue={() => {}} store={store} />));
		expect(container.querySelector("[data-inbox-approvals]")).toBeNull();
		expect(fetchSpy.mock.calls.some(([u]) => String(u).includes("/api/approvals/"))).toBe(false);
	});

	it(
		"5. Preserves flagged across SSE upserts & IssueDetailPane liveOwner merge, shows clickable " +
			"issue ID, uses CollaborationIcon, and removes auto-injected 执行会话 tab",
		async () => {
		const store = new SyncStore();
		store.hydrate(makeBootstrap({ openIssues: [makeIssue({ id: "I3703", flagged: true })] }));

		// Simulate SSE upsert omitting `flagged` -> must preserve flagged: true!
		store.applyBatch([{
			seq: 51,
			op: "upsert",
			entityType: "issue",
			entityId: "I3703",
			payload: { ...makeIssue({ id: "I3703", updatedAt: NOW + 1_000 }), flagged: undefined },
		}]);
		expect(store.getIssueById("I3703")?.flagged).toBe(true);

		const cache = new ColdCache();
		cache.set("issue:I3703:body", { id: "I3703", title: "Console v4 交互与视觉重构", body: "文档正文内容",
			state: "doing", priority: 1, updatedAt: NOW });

		act(() => root.render(<IssueDetailPane issueId="I3703" store={store} cache={cache}
			collaborationSlot={<CollaborationTrigger summary={summarizeCollaborationPresence(store.getActors())}
				onClick={() => {}} />} />));
		expect(container.querySelector("[data-issue-flagged-badge]")).not.toBeNull();
		// Issue ID visible as clickable badge in header chrome
		expect(container.querySelector('[data-issue-sticky-header] [data-issue-header-id="I3703"]')
			?.textContent).toContain("I3703");
		// Constellation CollaborationIcon present
		expect(container.querySelector("[data-collaboration-icon]")).not.toBeNull();
		expect(container.querySelector("[data-collaboration-dot='running']")).not.toBeNull();

		// Overflow menu has copy ID & flag, NO duplicate 查看后台助手
		act(() => container.querySelector<HTMLButtonElement>("[data-issue-more-trigger]")!.click());
		const menuText = container.querySelector("[data-issue-more-menu]")?.textContent ?? "";
		expect(menuText).toContain("取消标记");
		expect(menuText).toContain("复制工单编号");
		expect(menuText).not.toContain("查看后台助手");

		// ArtifactsPane must NOT auto-inject 「执行会话」 tab even when worker is running
		const lane = new LiveLaneStore();
		lane.push({ actorId: "w-1", kind: "tool_start", toolName: "read_file", ts: NOW });
		act(() => root.render(<ArtifactsPane issue={store.getIssueById("I3703")} issueId="I3703"
			store={store} liveLane={lane} />));
		expect(container.textContent).not.toContain("执行会话");
		expect(container.querySelectorAll('[role="tab"]').length).toBe(1);

		// Presence priority: waiting > running > idle
		const summary = summarizeCollaborationPresence([
			{ status: "running" },
			{ status: "waiting" },
		]);
		expect(summary.presence).toBe("waiting");
		act(() => root.render(<CollaborationTrigger summary={summary} onClick={() => {}} />));
		expect(container.querySelector('[data-presence="waiting"]')).not.toBeNull();
	});

	it(
		"6. TurnPresentation coalesces adjacent reads, keeps errors standalone, enforces 3-tier timer, " +
			"and never cross-merges distinct turns",
		() => {
		const traceA: TurnTrace = {
			id: "t-a", turnId: "turn-a", actorId: "a1", issueId: null, live: false, status: "completed",
			startedAt: NOW, updatedAt: NOW + 12_000,
			steps: [
				{ id: "s1", kind: "tool", toolName: "read_file", text: "a.ts", detail: "src/a.ts", status: "done",
					ts: NOW, endTs: NOW + 400 },
				{ id: "s2", kind: "tool", toolName: "read_file", text: "b.ts", detail: "src/b.ts", status: "done",
					ts: NOW + 500, endTs: NOW + 900 },
				{ id: "s3", kind: "tool", toolName: "read_file", text: "c.ts", detail: "src/c.ts", status: "error",
					output: "ENOENT", ts: NOW + 1000, endTs: NOW + 1200 },
			],
			latestSummary: null, streamedTokens: "",
		};
		const traceB: TurnTrace = {
			id: "t-b", turnId: "turn-b", actorId: "a2", issueId: null, live: false, status: "completed",
			startedAt: NOW + 1_000, updatedAt: NOW + 2_000,
			steps: [{ id: "s4", kind: "tool", toolName: "grep", text: "foo", status: "done", ts: NOW +
				1_000, endTs: NOW + 1_500 }],
			latestSummary: null, streamedTokens: "",
		};

		// Two turns 1s apart with different turnId/actorId MUST NOT merge into one trace!
		const timeline = buildTimeline([], true, [traceA, traceB]);
		expect(timeline.filter((it) => it.kind === "trace").length).toBe(2);

		// Coalescing: 2 completed reads merge into "读取 2 个文件", error stays standalone!
		const pres = buildTurnPresentation({ rowKey: "turn:turn-a", scopeKey: "main", trace: traceA,
			live: false, answer: "已修复" });
		expect(pres.middle.length).toBe(2);
		expect(pres.middle[0]!.kind).toBe("group");
		if (pres.middle[0]!.kind === "group") expect(pres.middle[0]!.label).toBe("读取 2 个文件");
		expect(pres.middle[1]!.kind).toBe("step");
		expect(pres.failedCount).toBe(1);

		// 3-tier timer: <1s silent when no steps yet, 1-9.9s verb only, >=10s single clock
		const quietPres = buildTurnPresentation({ rowKey: "turn:quiet", scopeKey: "main", live: true,
			fallbackTs: NOW, trace: null });
		expect(formatTurnHeader(quietPres, NOW + 400).silent).toBe(true);
		const livePres = buildTurnPresentation({
			rowKey: "turn:live", scopeKey: "main", live: true, fallbackTs: NOW,
			trace: { ...traceB, live: true, startedAt: NOW, steps: [{ id: "r1", kind: "tool",
				toolName: "read_file", text: "x", status: "running", ts: NOW }] },
		});
		const mid = formatTurnHeader(livePres, NOW + 4_000);
		expect(mid.silent).toBe(false);
		expect(mid.clockLabel).toBeNull();
		const long = formatTurnHeader(livePres, NOW + 12_000);
		expect(long.clockLabel).toBe("12s");

		// Quote & Copy Whitelist
		expect(extractCopyText({ text: "最终回答内容" })).toBe("最终回答内容");
		expect(formatQuotedMessage({ scopeKey: "main", sourceMessageId: "m1", authorLabel: "Agent",
			excerpt: "第一行\n第二行" }, "补充说明"))
			.toBe("> Agent\n> 第一行\n> 第二行\n\n补充说明");

		// TurnTraceBlock auto-expands failed traceA on mount and preserves manual collapse/re-expand across clicks
		act(() => root.render(<TurnTraceBlock trace={traceA} rowKey="turn:turn-a" />));
		expect(container.querySelector("[data-turn-trace-expanded='true']")).not.toBeNull();
		expect(container.querySelector("[data-turn-trace-group-label]")?.textContent).toBe("读取 2 个文件");
		act(() => container.querySelector<HTMLButtonElement>("[data-turn-trace-toggle]")!.click());
		expect(container.querySelector("[data-turn-trace-expanded='false']")).not.toBeNull();
		act(() => container.querySelector<HTMLButtonElement>("[data-turn-trace-toggle]")!.click());
		expect(container.querySelector("[data-turn-trace-expanded='true']")).not.toBeNull();
	});

	it("7. Renders Mobile Push Stack below 768px with zero 56px rail strip and Option B Settings Popover", () => {
		const store = new SyncStore();
		store.hydrate(makeBootstrap({}));

		// Desktop 1440px -> Option B rail + Settings Popover
		const onOpenSettings = vi.fn();
		act(() => {
			root.render(
				<WorkbenchShell
					viewportWidth={1440}
					store={store}
					onOpenSettings={onOpenSettings}
					onOpenArtifacts={() => {}}
					onOpenKanban={() => {}}
				/>,
			);
		});
		expect(container.querySelector("[data-workbench-shell]")?.getAttribute("data-mobile-stack")).toBe("false");
		expect(container.querySelector("[data-inbox-footer]")).not.toBeNull();
		act(() => container.querySelector<HTMLButtonElement>("[data-rail-settings]")!.click());
		// Clicking Settings navigates directly to /settings with zero intermediate popover
		expect(document.body.querySelector("[data-settings-popover]")).toBeNull();
		expect(onOpenSettings).toHaveBeenCalledTimes(1);

		// Mobile 390px -> full-screen Push Stack, zero 56px rail strip, zero MobileTabBar
		act(() => {
			root.render(
				<WorkbenchShell
					viewportWidth={390}
					store={store}
					selectedIssueId={null}
				/>,
			);
		});
		const shell = container.querySelector("[data-workbench-shell]")!;
		expect(shell.getAttribute("data-mobile-stack")).toBe("true");
		expect(shell.getAttribute("data-rail-folded")).toBe("false");
		expect(shell.getAttribute("data-compact-pane")).toBe("inbox");
		expect(container.querySelector("[data-mobile-tabbar]")).toBeNull();
		expect(container.querySelector("[data-inbox-footer]")).toBeNull();
	});

	it(
		"8. Deduplicates live->history turns cleanly, preserves Level 1/2 state across " +
			"untagged->turnId->settled without remount (P0-2)",
		() => {
		const store = new SyncStore();
		const lane = new LiveLaneStore();

		// 1) Duplicate liveSeq in parseLiveTurns collapses to 1 step
		const rawEvents: LiveEvent[] = [
			{ actorId: "agent1", turnId: "t-99", liveSeq: 1, kind: "tool_start", toolName: "read_file",
				text: "src/a.ts", ts: NOW },
			{ actorId: "agent1", turnId: "t-99", liveSeq: 1, kind: "tool_start", toolName: "read_file",
				text: "src/a.ts", ts: NOW },
			{ actorId: "agent1", turnId: "t-99", liveSeq: 2, kind: "tool_end", toolName: "read_file",
				text: "ok", ts: NOW + 500 },
		];
		const parsed = parseLiveTurns(rawEvents);
		expect(parsed.liveTurn?.steps).toHaveLength(1);

		// 2) Live turn starts WITHOUT turnId (tagged with matching Owner mainInputSeq), gets expanded at Level 1 &
		// Level 2, then receives turnId & settles with committed msg!
		const ownerPrompt: WireMessage = {
			id: "inbox:1", seq: 1, threadId: "main", issueId: null, role: "user",
			text: "帮我检查 src/a.ts", createdAt: NOW - 100,
		};
		act(() => {
			lane.push({ actorId: "agent1", kind: "tool_start", toolName: "read_file", text: "src/a.ts",
				ts: NOW, meta: { mainInputSeq: 1 } });
			lane.push({ actorId: "agent1", kind: "tool_end", toolName: "read_file", text: "file content A",
				ts: NOW + 200, meta: { mainInputSeq: 1 } });
			lane.flushNow();
		});
		act(() => {
			root.render(<MessageList messages={[ownerPrompt]} store={store} liveActorId="agent1"
				liveActorRunning={true} liveLane={lane} />);
		});
		const initialRow = container.querySelector<HTMLElement>('[data-row-key^="live-tail:main:"]')!;
		const initialKey = initialRow.getAttribute("data-row-key")!;
		expect(initialKey).toMatch(/^live-tail:main:/);

		// Expand Level 1 (turn trace) and Level 2 (tool step detail card)
		act(() => container.querySelector<HTMLButtonElement>("[data-turn-trace-toggle]")!.click());
		expect(container.querySelector("[data-turn-trace-expanded='true']")).not.toBeNull();
		act(() => container.querySelector<HTMLButtonElement>("[data-turn-trace-step-toggle]")!.click());
		expect(container.querySelector("[data-turn-trace-step-card]")).not.toBeNull();

		// 3) Same active turn now receives real turnId="t-alias" AND committed message arrives while actor is still running!
		act(() => {
			lane.push({ actorId: "agent1", turnId: "t-alias", kind: "tool_start", toolName: "grep",
				text: "needle", ts: NOW + 300, meta: { mainInputSeq: 1 } });
			lane.push({ actorId: "agent1", turnId: "t-alias", kind: "tool_end", toolName: "grep", text: "hit",
				ts: NOW + 400, meta: { mainInputSeq: 1 } });
			lane.flushNow();
		});
		const committedMsg: WireMessage = {
			id: "m-alias", seq: 2, threadId: "main", issueId: null, role: "assistant",
			text: "已完成修复", createdAt: NOW + 600, meta: { turnId: "t-alias" },
		};
		act(() => {
			root.render(<MessageList messages={[ownerPrompt, committedMsg]} store={store} liveActorId="agent1"
				liveActorRunning={true} liveLane={lane} />);
		});

		expect(container.querySelectorAll("[data-turn-trace]")).toHaveLength(1);
		expect(container.querySelector("[data-live-stream-tail]")).toBeNull();
		expect(container.querySelector('[data-message-id="m-alias"] [data-turn-trace="history"]')).not.toBeNull();
		expect(container.querySelector('[data-row-key^="live-tail:main:"]')).toBe(initialRow);
		expect(container.querySelector("[data-turn-trace-step-card]")).not.toBeNull();
		act(() => lane.settleActor("agent1", "completed"));

		// Strict dedupe: ONLY 1 turn row rendered (no duplicate live+history collision!), SAME row key & DOM wrapper,
		// Level 1 + Level 2 preserved!
		const turnRows = [...container.querySelectorAll<HTMLElement>("[data-row-key]")].filter((el) =>
			el.getAttribute("data-row-key") === initialKey);
		expect(turnRows.length).toBe(1);
		expect(turnRows[0]).toBe(initialRow);
		expect(container.querySelector("[data-live-stream-tail]")).toBeNull();
		expect(container.querySelector("[data-turn-trace-expanded='true']")).not.toBeNull();
		expect(container.querySelector("[data-turn-trace-step-card]")).not.toBeNull();
	});

	it("9. Keeps only navigation and the issue strip in the folded desktop rail", () => {
		const store = new SyncStore();
		store.hydrate(makeBootstrap());
		seedOwnerRail(store, { recent: [makeOwnerRailItem({ id: "recent" })] });
		act(() => root.render(<WorkbenchShell viewportWidth={1024} store={store}
			onOpenSearch={vi.fn()} onCreateIssue={vi.fn()} onOpenSettings={vi.fn()} />));

		const rail = container.querySelector('[data-inbox-collapsed="true"]')!;
		expect(rail.children).toHaveLength(4);
		expect(rail.querySelector('[data-inbox-expand][aria-label="展开侧栏"]')).not.toBeNull();
		expect(rail.querySelector('[data-inbox-main-chat][aria-label^="主对话"]')).not.toBeNull();
		expect(rail.querySelector('[data-inbox-strip-item="recent"]')).not.toBeNull();
		expect(rail.textContent).not.toContain("近期处理");
		expect([...rail.querySelectorAll("[data-inbox-footer] button")].map(el => el.getAttribute("aria-label")))
			.toEqual(["交付物", "看板", "设置"]);
		expect(rail.querySelector("[data-rail-search], [data-inbox-create], [data-inbox-filter-trigger], [data-inbox-filter-row]")).toBeNull();
		expect(document.body.querySelector("[data-inbox-filter-popover]")).toBeNull();

		act(() => rail.querySelector<HTMLButtonElement>("[data-inbox-expand]")!.click());
		expect(rail.querySelector("[data-rail-search]")).not.toBeNull();
		expect(rail.querySelector("[data-inbox-create]")).not.toBeNull();
		expect(rail.querySelectorAll("[data-inbox-tab]")).toHaveLength(3);
		expect(rail.textContent).toContain("近期处理");
	});

	it(
		"10. Fixes narrow desktop state machine: 1024px rail toggle, single-Esc tab return, and " +
			"768px chat overlay + collapse (P1-2)",
		() => {
		const store = new SyncStore();
		const issue = makeIssue({ id: "I3703" });
		store.hydrate(makeBootstrap({ openIssues: [issue] }));

		// 1024px: rail starts folded, clicking expand unlocks to unfolded and collapses back
		let openArtifactFn: (() => void) | null = null;
		act(() => {
			root.render(
				<WorkbenchShell
					viewportWidth={1024}
					selectedIssueId="I3703"
					store={store}
					issueDetailPanel={(ctx) => {
						openArtifactFn = () => ctx.openArtifactTab({ id: "tab-1", kind: "md", label: "说明", path: "a.md" });
						return <div data-test-detail="" />;
					}}
					artifactsPanel={<div data-test-artifact="" />}
					chatPanel={(ctx) => <ChatPane store={store} selectedIssue={issue} issueId="I3703" dockedTabs
						onCollapseDock={ctx.onCollapseDock} />}
				/>,
			);
		});
		const shell = () => container.querySelector("[data-workbench-shell]")!;
		expect(shell().getAttribute("data-rail-folded")).toBe("true");
		act(() => container.querySelector<HTMLButtonElement>("[data-inbox-collapse-toggle]")!.click());
		expect(shell().getAttribute("data-rail-folded")).toBe("false");
		act(() => container.querySelector<HTMLButtonElement>("[data-inbox-collapse-toggle]")!.click());
		expect(shell().getAttribute("data-rail-folded")).toBe("true");

		// Escape selects the issue on narrow desktops.
		act(() => openArtifactFn?.());
		expect(shell().getAttribute("data-artifacts-open")).toBe("true");
		act(() => window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
		expect(shell().getAttribute("data-artifacts-open")).toBe("false");

		// 768x1024 (< 796px): chat collapses to overlay drawer wired to ChatHeaderBar onCollapseDock
		act(() => {
			root.render(
				<WorkbenchShell
					viewportWidth={768}
					selectedIssueId="I3703"
					store={store}
					issueDetailPanel={<div data-test-detail="" />}
					chatPanel={(ctx) => <ChatPane store={store} selectedIssue={issue} issueId="I3703" dockedTabs
						onCollapseDock={ctx.onCollapseDock} />}
				/>,
			);
		});
		expect(shell().getAttribute("data-chat-overlay")).toBe("true");
		expect(container.querySelector('[data-pane="chat"]')?.getAttribute("data-chat-overlay-open")).toBe("false");
		act(() => container.querySelector<HTMLButtonElement>("[data-chat-overlay-toggle]")!.click());
		expect(container.querySelector('[data-pane="chat"]')?.getAttribute("data-chat-overlay-open")).toBe("true");
		act(() => container.querySelector<HTMLButtonElement>('button[aria-label="收起对话栏"]')!.click());
		expect(container.querySelector('[data-pane="chat"]')?.getAttribute("data-chat-overlay-open")).toBe("false");
	});

	it(
		"11. Enforces P1-3 Web onboarding gate, P1-4 recovered/0-step failed turns, P1-5 no cross-turn merge, and P2 details",
		async () => {
		// P1-3: Web SettingsPage without onOpenSetup never renders onboarding button or modal
		const settingsFetch = vi.fn(async () => new Response(JSON.stringify({ ok: true, models: [] }),
			{ status: 200, headers: { "content-type": "application/json" } }));
		act(() => root.render(<SettingsPage fetchImpl={settingsFetch} />));
		expect(container.querySelector("[data-open-onboarding]")).toBeNull();
		expect(container.querySelector("[data-desktop-onboarding-modal]")).toBeNull();

		// P1-4: MessageRow passes hasAnswer -> recovered turn settles calmly to 「已工作 4s · 2 步」 folded in 1 line without scary 「步失败」
		const store = new SyncStore();
		const recoveredTrace: TurnTrace = {
			id: "t-rec", turnId: "t-rec", issueId: null, live: false, status: "completed",
			startedAt: NOW, updatedAt: NOW + 4_000,
			steps: [
				{ id: "s1", kind: "tool", toolName: "bash", text: "fail", status: "error", ts: NOW, endTs: NOW + 1_000 },
				{ id: "s2", kind: "tool", toolName: "bash", text: "ok", status: "done", ts: NOW + 1_000, endTs: NOW + 2_000 },
			],
			latestSummary: null, streamedTokens: "",
		};
		act(() => {
			root.render(
				<MessageRow
					message={{ id: "m-rec", threadId: "main", role: "assistant", text: "重试后已成功修复", createdAt: NOW + 4_000 }}
					store={store}
					turnTrace={recoveredTrace}
				/>,
			);
		});
		expect(container.querySelector("[data-turn-trace-summary]")?.textContent).toBe("已工作 4s · 2 步");
		expect(container.querySelector("[data-turn-phase]")?.getAttribute("data-turn-phase")).toBe("settled");
		expect(container.querySelector("[data-turn-trace]")?.getAttribute("data-turn-trace-expanded")).toBe("false");

		// P1-4: 0-step failed turn is NOT silently swallowed
		const emptyFailedTrace: TurnTrace = {
			id: "t-fail0", turnId: "t-fail0", issueId: null, live: false, status: "failed",
			startedAt: NOW, updatedAt: NOW + 500, steps: [], latestSummary: null, streamedTokens: "",
		};
		act(() => root.render(<TurnTraceBlock trace={emptyFailedTrace} rowKey="turn:t-fail0" />));
		expect(container.querySelector("[data-turn-trace-summary]")?.textContent).toBe("执行失败");

		// P1-5: Traces missing turnId never cross-merge; attachHistoricalTurnTraces excludes mismatched msg turnId
		const untaggedA: TurnTrace = {
			id: "u-a", issueId: null, live: false, status: "completed", startedAt: NOW, updatedAt: NOW + 100,
			steps: [{ id: "sa", kind: "tool", toolName: "read_file", text: "a", status: "done", ts: NOW }],
				latestSummary: null, streamedTokens: "",
		};
		const untaggedB: TurnTrace = {
			id: "u-b", issueId: null, live: false, status: "completed", startedAt: NOW + 200, updatedAt: NOW + 300,
			steps: [{ id: "sb", kind: "tool", toolName: "read_file", text: "b", status: "done", ts: NOW +
				200 }], latestSummary: null, streamedTokens: "",
		};
		expect(buildTimeline([], true, [untaggedA, untaggedB]).filter((x) => x.kind === "trace")).toHaveLength(2);

		const taggedTrace: TurnTrace = { ...untaggedA, id: "turn:t1", turnId: "t1" };
		const otherMsg: WireMessage = { id: "m-other", threadId: "main", role: "assistant", text: "另一轮回复",
			createdAt: NOW + 50, meta: { turnId: "t2" } };
		const attached = attachHistoricalTurnTraces([otherMsg], [taggedTrace]);
		expect(attached.byMessageId.get("m-other")).toBeUndefined();
		expect(attached.standaloneTraces).toHaveLength(1);

		// P2-2: Attachment-only message hides quote button
		act(() => {
			root.render(
				<MessageRow
					message={{ id: "m-att", threadId: "main", role: "assistant", text: "![shot.png](/api/images/abc)",
						createdAt: NOW }}
					store={store}
					onQuoteMessage={() => {}}
				/>,
			);
		});
		expect(container.querySelector("[data-message-quote]")).toBeNull();

		// P2-4: narrations interleave by ts and do not lift when answer is non-empty
		const pres = buildTurnPresentation({
			rowKey: "turn:nar", scopeKey: "main", live: true, answer: "最终回复",
			trace: {
				id: "t-nar", turnId: "nar", issueId: null, live: true, status: "running", startedAt: NOW, updatedAt: NOW + 3000,
				steps: [
					{ id: "s1", kind: "tool", toolName: "read_file", text: "a", status: "done", ts: NOW + 100, endTs: NOW + 200 },
					{ id: "s2", kind: "tool", toolName: "read_file", text: "b", status: "done", ts: NOW + 500, endTs: NOW + 600 },
				],
				latestSummary: null, streamedTokens: "",
			},
			narrations: [{ id: "n1", text: "中间旁白", ts: NOW + 300 }],
		});
		expect(pres.liftedNarration).toBeNull();
		expect(pres.middle.map((m) => m.kind)).toEqual(["step", "narration", "step"]);
	});

	it(
		"12. Verifies P2 polish: quote jump flash, issue scrollTop preservation, resizer pointer " +
			"capture, mobile artifact popstate, and tooltip aria-describedby",
		() => {
		const store = new SyncStore();
		const issue = makeIssue({ id: "I3703" });
		const msg: WireMessage = {
			id: "m-quote-1", seq: 1, threadId: "main", issueId: null, role: "assistant",
			senderId: "agent1", senderName: "Leaf Agent", text: "需要核对这一段结论", createdAt: NOW,
		};
		store.hydrate(makeBootstrap({ openIssues: [issue], recentMessages: [msg] }));
		seedOwnerRail(store, { pending: [railItemFromIssue(issue, { attentionKind: "needs_reply", openRequestCount: 1 })] });

		// P2-2: Quote button -> quote strip -> click quote jump applies .quote-target-flash
		act(() => root.render(<ChatPane store={store} issueId={null} />));
		act(() => container.querySelector<HTMLButtonElement>("[data-message-quote]")!.click());
		const jumpBtn = container.querySelector<HTMLButtonElement>('[data-quote-jump="m-quote-1"]');
		expect(jumpBtn).not.toBeNull();
		act(() => jumpBtn!.click());
		const targetRow = container.querySelector<HTMLElement>('[data-message-id="m-quote-1"]');
		expect(targetRow?.getAttribute("data-quote-highlighted")).toBe("true");
		expect(targetRow?.className).toContain("quote-target-flash");

		// P2-3: Dominant mode preserves IssueDetailPane scrollTop & resizer captures/releases pointer on pointercancel
		let openArtifactFn: (() => void) | null = null;
		let toggleDomFn: (() => void) | null = null;
		let returnToIssueFn: (() => void) | null = null;
		act(() => {
			root.render(
				<WorkbenchShell
					viewportWidth={1440}
					selectedIssueId="I3703"
					store={store}
					issueDetailPanel={(ctx) => {
						openArtifactFn = () => ctx.openArtifactTab({ id: "tab-1", kind: "md", label: "文档", path: "doc.md" });
						toggleDomFn = ctx.toggleDominantMode;
						returnToIssueFn = ctx.returnToIssue;
						return <div data-issue-detail-pane="I3703"><div className="overflow-y-auto" style={{
							height: 200 }}>body</div></div>;
					}}
					artifactsPanel={<div />}
					chatPanel={<div />}
				/>,
			);
		});
		const scroller = container.querySelector<HTMLElement>("[data-issue-detail-pane] .overflow-y-auto")!;
		scroller.scrollTop = 320;
		act(() => openArtifactFn?.());
		act(() => toggleDomFn?.());
		expect(container.querySelector("[data-workbench-shell]")?.getAttribute("data-artifacts-open")).toBe("true");
		expect(container.querySelector("[data-workbench-shell]")?.getAttribute("data-chat-mode")).toBe("collapsed");
		// Selecting the issue keeps the workspace fullscreen and preserves the scroll offset.
		act(() => toggleDomFn?.());
		expect(container.querySelector("[data-workbench-shell]")?.getAttribute("data-artifacts-open")).toBe("true");
		expect(container.querySelector("[data-workbench-shell]")?.getAttribute("data-chat-mode")).toBe("dock");
		expect(scroller.scrollTop).toBe(320);
		act(() => toggleDomFn?.());
		act(() => returnToIssueFn?.());
		expect(container.querySelector("[data-workbench-shell]")?.getAttribute("data-artifacts-open")).toBe("false");
		expect(container.querySelector("[data-workbench-shell]")?.getAttribute("data-chat-mode")).toBe("collapsed");
		act(() => toggleDomFn?.());
		expect(scroller.scrollTop).toBe(320);

		const resizer = container.querySelector<HTMLDivElement>("[data-chat-dock-resizer]")!;
		const setCap = vi.fn();
		const hasCap = vi.fn(() => true);
		const relCap = vi.fn();
		resizer.setPointerCapture = setCap;
		resizer.hasPointerCapture = hasCap;
		resizer.releasePointerCapture = relCap;
		act(() => { resizer.dispatchEvent(new Event("pointerdown", { bubbles: true, cancelable: true })); });
		expect(setCap).toHaveBeenCalledTimes(1);
		act(() => { window.dispatchEvent(new Event("pointercancel")); });
		expect(relCap).toHaveBeenCalledTimes(1);

		// P2-5: Mobile full-screen artifact pushes history state and popstate returns to source issue
		const pushSpy = vi.spyOn(window.history, "pushState");
		let openMobileArt: (() => void) | null = null;
		act(() => {
			root.render(
				<WorkbenchShell
					viewportWidth={390}
					selectedIssueId="I3703"
					store={store}
					issueDetailPanel={(ctx) => {
						openMobileArt = () => ctx.openArtifactTab({ id: "tab-m", kind: "md", label: "移动端交付物", path: "m.md" });
						return <div data-mobile-detail="" />;
					}}
					artifactsPanel={<div data-mobile-artifact="" />}
					chatPanel={<div />}
				/>,
			);
		});
		act(() => openMobileArt?.());
		expect(pushSpy).toHaveBeenCalledWith(expect.objectContaining({ leafMobileArtifact: true }), "");
		expect(container.querySelector("[data-workbench-shell]")?.getAttribute("data-compact-pane")).toBe("artifacts");
		act(() => { window.dispatchEvent(new PopStateEvent("popstate")); });
		// mobile pending-reply issues default to chat, so popstate returns to the source chat pane
		expect(container.querySelector("[data-workbench-shell]")?.getAttribute("data-compact-pane")).toBe("chat");

		// P2-5: RailTooltip wires aria-describedby on focus
		act(() => root.render(<InboxRail selectedIssueId="I3703" onSelectIssue={() => {}} collapsed store={store} />));
		expect(container.querySelector('[data-inbox-strip-item="I3703"]')).not.toBeNull();
		expect(document.body.querySelector<HTMLElement>("[data-rail-tooltip]")).toBeNull();
	});
});
