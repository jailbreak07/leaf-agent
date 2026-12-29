// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "@/app/App.tsx";
import type { BootstrapResponse, WireIssueSummary } from "@/core/protocol/types.ts";
import { resolveIssueSessionActors } from "@/core/state/issue-classify.ts";
import { LiveLaneStore } from "@/data/live-lane.ts";
import { syncEngine } from "@/data/sync-engine.ts";
import { syncStore, SyncStore } from "@/data/sync-store.ts";
import { ChatPane } from "@/features/chat/ChatPane.tsx";
import { InboxRail, TopBar, WorkbenchShell } from "@/features/workbench/index.ts";
import { viewMemory } from "@/ui/view-memory.ts";
import { flushLazy } from "../helpers/dom.ts";
import { makeBootstrap as makeBootstrapBase, makeIssue as makeIssueBase } from "../helpers/fixtures.ts";

const NOW = Date.UTC(2026, 11, 16, 7, 0, 0);

function makeIssue(overrides: Partial<WireIssueSummary>): WireIssueSummary {
	return makeIssueBase({
		id: "I3700",
		title: "执行会话测试工单",
		status: "doing",
		state: "doing",
		priority: 1,
		assigneeId: "agent1",
		ownerSignal: "notify",
		updatedAt: NOW - 2_000,
		...overrides,
	});
}

function makeBootstrap(overrides: Partial<BootstrapResponse> = {}): BootstrapResponse {
	return makeBootstrapBase({
		epoch: "ep-i3702",
		seq: 20,
		serverTime: NOW,
		actors: [
			{ id: "agent1", name: "Leaf Agent", kind: "root", status: "idle", updatedAt: NOW - 5_000 },
			{ id: "del-sim-3700", name: "Console UX Worker", kind: "worker", status: "running",
				issueId: "I3700", updatedAt: NOW - 1_000 },
		],
		openIssues: [makeIssue({})],
		unreadCutoverAt: NOW - 60_000,
		...overrides,
	});
}

describe("Main Chat isolation, Feishu left-rail pin, and 执行会话 redesign", () => {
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
		Object.defineProperty(window, "innerWidth", { value: 1440, configurable: true, writable: true });
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(() => {
		act(() => root.unmount());
		container.remove();
		vi.restoreAllMocks();
	});

	it(
		"1. Pins 「主对话」 at the top of InboxRail with active highlight, running & independent unread " +
			"indicators, removes TopBar 「对话」 tab, and keeps /chat route opening Overview with Main Chat " +
			"selected",
		async () => {
		const store = new SyncStore();
		store.hydrate(
			makeBootstrap({
				actors: [
					{ id: "agent1", name: "Leaf Agent", kind: "root", status: "running", updatedAt: NOW },
				],
				recentMessages: [
					{
						id: "m-main-unread",
						seq: 15,
						threadId: "main",
						issueId: null,
						senderId: "agent1",
						senderName: "Leaf Agent",
						role: "assistant",
						text: "主对话最新直接回复",
						createdAt: NOW - 1_000,
						seenAt: null,
					},
					{
						id: "m-issue-reply",
						seq: 16,
						threadId: "I3700",
						issueId: "I3700",
						senderId: "del-sim-3700",
						senderName: "Console UX Worker",
						role: "agent",
						text: "工单内回复绝不应增加主对话未读",
						createdAt: NOW - 500,
						seenAt: null,
					},
				],
			}),
		);

		const onSelectIssue = vi.fn();
		const onSelectMainChat = vi.fn();

		// When an issue is selected, pinned 「主对话」 sits above filter tabs/list with running + independent unread count
		// (1, not 2!)
		act(() => {
			root.render(
				<div>
					<TopBar theme="light" store={store} />
					<InboxRail
						selectedIssueId="I3700"
						onSelectIssue={onSelectIssue}
						onSelectMainChat={onSelectMainChat}
						store={store}
					/>
				</div>,
			);
		});

		// TopBar has NO desktop nav or 「对话」 tab
		expect(container.querySelector("[data-top-nav]")).toBeNull();
		expect(container.querySelector('[data-nav-tab="chat"]')).toBeNull();

		// Pinned 「主对话」 sits before the filter tablist in DOM order
		const mainBtn = container.querySelector<HTMLButtonElement>("[data-inbox-main-chat]");
		const filterTab = container.querySelector<HTMLElement>('[data-inbox-tab="pending"]');
		expect(mainBtn).not.toBeNull();
		expect(mainBtn?.textContent).toContain("主对话");
		expect(mainBtn?.dataset.active).toBe("false");
		expect(mainBtn!.compareDocumentPosition(filterTab!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
		// latest main message is assistant reply (no pending Owner message) -> NOT running, unread count = 1
		expect(container.querySelector("[data-inbox-main-running]")).toBeNull();
		// Independent unread count counts ONLY direct main chat message (1), ignoring issue_say reply
		expect(container.querySelector("[data-inbox-main-unread]")?.getAttribute("data-inbox-main-unread")).toBe("1");

		// Once Owner sends an undrained message in main chat, running indicator lights up
		act(() => {
			store.applyAction({
				seq: 100,
				op: "upsert",
				entityType: "message",
				entityId: "inbox:100",
				payload: {
					id: "inbox:100",
					seq: 100,
					threadId: "main",
					issueId: null,
					senderId: "user",
					role: "user",
					text: "再帮我查一下",
					createdAt: NOW,
					receipt: { deliveredAt: NOW },
				},
			});
		});
		expect(container.querySelector("[data-inbox-main-running]")).not.toBeNull();

		// Clicking 「主对话」 invokes onSelectMainChat
		act(() => {
			mainBtn!.click();
		});
		expect(onSelectMainChat).toHaveBeenCalledTimes(1);

		// When Main Chat is selected (selectedIssueId = null), active highlight is on and unread clears
		act(() => {
			root.render(
				<InboxRail
					selectedIssueId={null}
					onSelectIssue={onSelectIssue}
					onSelectMainChat={onSelectMainChat}
					store={store}
				/>,
			);
		});
		expect(container.querySelector<HTMLElement>("[data-inbox-main-chat]")?.dataset.active).toBe("true");
		expect(container.querySelector("[data-inbox-main-unread]")).toBeNull();

		// Deep link /chat opens Overview WorkbenchShell with 「主对话」 selected cleanly (bookmarks never break)
		vi.spyOn(syncEngine, "start").mockImplementation(() => {});
		vi.spyOn(syncEngine, "stop").mockImplementation(() => {});
		vi.spyOn(syncEngine, "onAuthChange").mockImplementation(() => {});
		syncStore.reset();
		syncStore.hydrate(makeBootstrap());
		syncStore.setAuthState({ checked: true, authenticated: true });
		window.history.replaceState(null, "", "/chat");

		act(() => {
			root.render(<App />);
		});
		await flushLazy(() => container.querySelector("[data-chat-pane]") !== null);

		expect(container.querySelector("[data-workbench-shell]")).not.toBeNull();
		expect(container.querySelector<HTMLElement>("[data-inbox-main-chat]")?.dataset.active).toBe("true");
		expect(container.querySelector<HTMLElement>("[data-chat-pane]")?.dataset.chatContext).toBe("main");
	});

	it(
		"2. Strictly isolates Main Chat from issue_say mirrors (including issueId + threadId=main), " +
			"removes issue right-pane 「主对话」 sub-tab, and keeps explicit [[I42]] links clickable",
		() => {
		const onRefClick = vi.fn();
		const store = new SyncStore();
		const issue = makeIssue({ id: "I3702", title: "主对话隔离与执行会话重设计" });
		store.hydrate(
			makeBootstrap({
				openIssues: [issue],
				recentMessages: [
					{
						id: "m-direct-user",
						threadId: "main",
						issueId: null,
						senderId: "user",
						role: "user",
						text: "帮我看一下 I3702 进度",
						createdAt: NOW - 4_000,
					},
					{
						id: "m-direct-agent",
						threadId: "main",
						issueId: null,
						senderId: "agent1",
						senderName: "Leaf Agent",
						role: "assistant",
						text: "好的，正在跟进 [[I3702]]，稍后同步。",
						createdAt: NOW - 3_000,
					},
					{
						id: "m-issue-say-1",
						threadId: "I3702",
						issueId: "I3702",
						senderId: "del-sim-3700",
						senderName: "Console UX Worker",
						role: "agent",
						text: "ISSUE_ONLY_SECRET_REPLY_1",
						createdAt: NOW - 2_000,
					},
					{
						id: "m-issue-say-main-thread",
						threadId: "main",
						issueId: "I3702",
						senderId: "del-sim-3700",
						senderName: "Console UX Worker",
						role: "agent",
						text: "ISSUE_ONLY_SECRET_REPLY_2",
						createdAt: NOW - 1_000,
					},
				],
			}),
		);

		// Main Chat: shows direct messages + clickable [], NEVER auto-mirrors issue_say replies
		act(() => {
			root.render(<ChatPane issueId={null} store={store} liveLane={new LiveLaneStore()} onRefClick={onRefClick} />);
		});
		expect(container.textContent).toContain("帮我看一下 I3702 进度");
		expect(container.textContent).toContain("正在跟进");
		expect(container.textContent).not.toContain("ISSUE_ONLY_SECRET_REPLY_1");
		expect(container.textContent).not.toContain("ISSUE_ONLY_SECRET_REPLY_2");
		expect(container.querySelector("[data-issue-disclosure]")).toBeNull();

		const link = container.querySelector<HTMLElement>('[data-ref="I3702"]');
		expect(link).not.toBeNull();
		act(() => link!.click());
		expect(onRefClick).toHaveBeenCalledWith("I3702");

		// Issue chat: shows its own issue_say replies and has ZERO redundant 「主对话」 sub-tab in header
		act(() => {
			root.render(<ChatPane selectedIssue={issue} issueId="I3702" store={store} liveLane={new LiveLaneStore()} />);
		});
		expect(container.querySelector("[data-chat-binding-label]")?.textContent).toBe("当前工单");
		expect(container.querySelector("[data-switch-main-chat]")).toBeNull();
		expect(container.querySelector('[data-chat-mode="main"]')).toBeNull();
		expect(container.textContent).toContain("ISSUE_ONLY_SECRET_REPLY_1");
		expect(container.textContent).toContain("ISSUE_ONLY_SECRET_REPLY_2");
		expect(container.textContent).not.toContain("帮我看一下 I3702 进度");
	});

	it(
		"3. Renders live worker session surfaces free of internal stream/frame jargon and prioritizes " +
			"dedicated bound workers in resolveIssueSessionActors",
		() => {
		// Multi-worker issue where assigneeId is agent1 (idle) while two workers execute
		const store = new SyncStore();
		const issue3700 = makeIssue({ id: "I3700", assigneeId: "agent1", hasArtifacts: false });
		store.hydrate(
			makeBootstrap({
				actors: [
					{ id: "agent1", name: "Leaf Agent", kind: "root", status: "idle", updatedAt: NOW - 10_000 },
					{ id: "del-sim-alpha", name: "Alpha Worker", kind: "worker", status: "running", issueId: "I3700",
						updatedAt: NOW - 500 },
					{ id: "del-sim-beta", name: "Beta Worker", kind: "worker", status: "idle", issueId: "I3700",
						updatedAt: NOW - 2_000 },
				],
				openIssues: [issue3700],
			}),
		);
		const lane = new LiveLaneStore();
		lane.push({
			seq: 1,
			ts: NOW - 200,
			type: "tool_start",
			actorId: "del-sim-alpha",
			issueId: "I3700",
			toolName: "bash",
			summary: "npm test",
		} as never);
		lane.flushNow();
		act(() => {
			root.render(
				<div>
					<TopBar store={store} theme="light" />
					<ChatPane selectedIssue={issue3700} issueId="I3700" store={store} liveLane={lane} />
				</div>,
			);
		});
		expect(container.textContent).not.toContain("实时透视");
		expect(container.textContent).not.toContain("帧");

		// Session actor resolver prioritizes dedicated bound workers over assigneeId=agent1
		const resolved = resolveIssueSessionActors(issue3700, store.actors);
		expect(resolved.map((a) => a.id)).toEqual(["del-sim-alpha", "del-sim-beta"]);
	});

	it(
		"4. Polish: persists Main Chat read watermark across reloads, handles same-ms higher seq, and " +
			"protects phone Inbox peek from premature mark-read",
		() => {
		const sameMs = NOW - 1_000;
		const store = new SyncStore();
		store.hydrate(
			makeBootstrap({
				actors: [
					{ id: "agent1", name: "Leaf Agent", kind: "root", status: "idle", updatedAt: NOW },
					{ id: "del-sim-idle", name: "Idle Worker", kind: "worker", status: "idle", issueId: "I3700",
						updatedAt: NOW - 500 },
				],
				recentMessages: [
					{ id: "m-15", seq: 15, threadId: "main", issueId: null, senderId: "agent1", role: "assistant",
						text: "第一条", createdAt: sameMs, seenAt: null },
				],
			}),
		);

		// View Main Chat -> saves watermark to localStorage
		act(() => {
			root.render(<InboxRail selectedIssueId={null} onSelectIssue={() => {}} store={store} />);
		});
		expect(container.querySelector("[data-inbox-main-unread]")).toBeNull();
		expect(localStorage.getItem("leaf.mainChatSeen.v1")).toContain('"seq":15');

		// Simulate reload onto /issue/ (clear in-memory viewMemory, keep localStorage): m-15 stays read!
		act(() => root.unmount());
		viewMemory.mainChatSeenAt = 0;
		viewMemory.mainChatSeenSeq = 0;
		root = createRoot(container);
		act(() => {
			root.render(<InboxRail selectedIssueId="I3700" onSelectIssue={() => {}} store={store} />);
		});
		expect(container.querySelector("[data-inbox-main-unread]")).toBeNull();

		// Same-millisecond message with higher seq=16 MUST be counted as unread!
		act(() => {
			store.applyAction({
				seq: 21,
				op: "upsert",
				entityType: "message",
				entityId: "m-16",
				payload: { id: "m-16", seq: 16, threadId: "main", issueId: null, senderId: "agent1",
					role: "assistant", text: "同毫秒新消息", createdAt: sameMs, seenAt: null },
			});
		});
		expect(container.querySelector("[data-inbox-main-unread]")?.getAttribute("data-inbox-main-unread")).toBe("1");

		// Phone viewport peeking at inbox with selectedIssueId=null MUST NOT mark m-16 read until chat pane is opened
		act(() => {
			root.render(<WorkbenchShell store={store} viewportWidth={390} compactPane="inbox" chatPanel={<div />} />);
		});
		expect(container.querySelector("[data-inbox-main-unread]")?.getAttribute("data-inbox-main-unread")).toBe("1");
		act(() => {
			root.render(<WorkbenchShell store={store} viewportWidth={390} compactPane="chat" chatPanel={<div />} />);
		});
		expect(container.querySelector("[data-inbox-main-unread]")).toBeNull();
	});
});
