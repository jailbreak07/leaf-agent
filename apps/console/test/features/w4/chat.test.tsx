// @vitest-environment jsdom
import type { BootstrapResponse, WireIssueSummary } from "@/core/protocol/types.ts";
import { undoScheduler } from "@/core/state/receipt-undo.ts";
import { LiveLaneStore } from "@/data/live-lane.ts";
import { SyncStore } from "@/data/sync-store.ts";
import { ChatPane, type ChatSendPayload } from "@/features/chat/ChatPane.tsx";
import { MessageList } from "@/features/chat/MessageList.tsx";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setTextareaValue } from "../../helpers/dom.ts";
import { makeBootstrap } from "../../helpers/fixtures.ts";

describe("W4 Chat: ChatPane & MessageList", () => {
	let container: HTMLDivElement;
	let root: Root;

	beforeEach(() => {
		(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
		window.localStorage.clear();
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(() => {
		for (const item of undoScheduler.getPending()) {
			undoScheduler.cancel(item.id);
		}
		vi.restoreAllMocks();
		vi.useRealTimers();
		act(() => {
			root.unmount();
		});
		container.remove();
	});

	it("switches context binding between main chat and #Ixxxx with zero-loss localStorage draft persistence across switches and reload", () => {
		const store = new SyncStore();

		// 1. Start in main chat
		act(() => {
			root.render(<ChatPane store={store} issueId={null} />);
		});
		expect(container.querySelector("[data-chat-pane]")?.getAttribute("data-always-open")).toBe("true");
		expect(container.querySelector("[data-chat-binding-label]")?.textContent).toBe("主对话");
		expect(container.textContent).not.toContain("Master");
		expect(container.querySelector("textarea")?.getAttribute("placeholder")).not.toContain("Master");
		expect(container.querySelector("[data-switch-main-chat]")).toBeNull();

		const textareaMain = container.querySelector("textarea") as HTMLTextAreaElement;
		act(() => {
			setTextareaValue(textareaMain, "主对话草稿 A");
		});
		expect(textareaMain.value).toBe("主对话草稿 A");

		// 2. Switch to first issue (no redundant 主对话 sub-tab in issue chat header)
		act(() => {
			root.render(
				<ChatPane
					store={store}
					issueId="I3501"
					issueTitle="蓝图评审"
				/>,
			);
		});
		expect(container.querySelector("[data-chat-binding-label]")?.textContent).toBe("当前工单");
		expect(container.querySelector("[data-switch-main-chat]")).toBeNull();
		expect(container.querySelector("[data-approve-shortcut]")).toBeNull();

		const textareaIssue1 = container.querySelector("textarea") as HTMLTextAreaElement;
		expect(textareaIssue1.value).toBe("");
		act(() => {
			setTextareaValue(textareaIssue1, "工单 I3501 回复草稿 B");
		});

		// 3. Switch to second issue
		act(() => {
			root.render(<ChatPane store={store} issueId="I3502" />);
		});
		expect(container.querySelector("[data-chat-binding-label]")?.textContent).toBe("当前工单");
		expect((container.querySelector("textarea") as HTMLTextAreaElement).value).toBe("");

		// 4. Switch back to first issue -> draft B intact
		act(() => {
			root.render(<ChatPane store={store} issueId="I3501" />);
		});
		expect((container.querySelector("textarea") as HTMLTextAreaElement).value).toBe("工单 I3501 回复草稿 B");

		// 5. Switch back to Main Chat (issueId=null) -> restores draft A
		act(() => {
			root.render(<ChatPane store={store} issueId={null} />);
		});
		expect((container.querySelector("textarea") as HTMLTextAreaElement).value).toBe("主对话草稿 A");

		// 6. Simulate hard refresh (unmount & remount) -> drafts persist in localStorage
		act(() => {
			root.unmount();
		});
		root = createRoot(container);
		act(() => {
			root.render(<ChatPane store={store} issueId="I3501" />);
		});
		expect((container.querySelector("textarea") as HTMLTextAreaElement).value).toBe("工单 I3501 回复草稿 B");
	});

	it("optimistically writes to SyncStore with clientMutationId and supports 3-second undo with 0 server writes", () => {
		vi.useFakeTimers();
		const store = new SyncStore();
		const onSendMessage = vi.fn<(payload: ChatSendPayload) => Promise<void>>(async () => {});

		act(() => {
			root.render(
				<ChatPane
					store={store}
					issueId="I3501"
					onSendMessage={onSendMessage}
					undoWindowMs={3000}
				/>,
			);
		});

		const textarea = container.querySelector("textarea") as HTMLTextAreaElement;
		act(() => {
			setTextareaValue(textarea, "请先跑完单测再合并");
		});

		// Trigger Cmd+Enter send
		act(() => {
			textarea.dispatchEvent(
				new KeyboardEvent("keydown", { key: "Enter", metaKey: true, bubbles: true }),
			);
		});

		// Optimistic RYOW write immediately present in SyncStore
		expect(store.getRecentMessages().length).toBe(1);
		expect(store.getRecentMessages()[0]?.text).toBe("请先跑完单测再合并");
		expect(store.getRecentMessages()[0]?.pending).toBe(true);
		expect(store.getRecentMessages()[0]?.clientMutationId).toBeTruthy();
		expect(textarea.value).toBe("");
		expect(container.querySelector("[data-undo-banner]")).not.toBeNull();
		expect(onSendMessage).not.toHaveBeenCalled();

		// Undo within 3s -> rolls back optimistic message, restores exact draft, 0 server writes
		act(() => {
			(container.querySelector("[data-undo-action]") as HTMLButtonElement).click();
		});
		expect(store.getRecentMessages().length).toBe(0);
		expect(textarea.value).toBe("请先跑完单测再合并");
		expect(container.querySelector("[data-undo-banner]")).toBeNull();

		act(() => {
			vi.advanceTimersByTime(5000);
		});
		expect(onSendMessage).not.toHaveBeenCalled();

		// Send again and let 3s window expire -> commits to server with clientMutationId
		act(() => {
			(container.querySelector("[data-chat-send]") as HTMLButtonElement).click();
		});
		expect(store.getRecentMessages().length).toBe(1);

		act(() => {
			vi.advanceTimersByTime(3000);
		});
		expect(onSendMessage).toHaveBeenCalledTimes(1);
		const sent = onSendMessage.mock.calls[0]?.[0];
		expect(sent?.body).toBe("请先跑完单测再合并");
		expect(sent?.issueId).toBe("I3501");
		expect(sent?.clientMutationId).toBeTruthy();
	});

	it("renders inline collapsible live turn trace and streaming tokens inside MessageList scrolling stream without steer or interrupt buttons", () => {
		const lane = new LiveLaneStore();

		act(() => {
			lane.push({
				actorId: "agent209",
				turnId: "turn-9",
				kind: "thinking",
				text: "正在分析测试失败原因",
				ts: 1796512600180,
			});
			lane.push({
				actorId: "agent209",
				turnId: "turn-9",
				kind: "tool_start",
				toolName: "bash",
				text: "npx vitest run",
				meta: { mainInputSeq: 9 },
				ts: 1796512600500,
			});
			lane.push({
				actorId: "agent209",
				turnId: "turn-9",
				kind: "token",
				text: "已定位问题并开始修复。",
				meta: { mainInputSeq: 9 },
				ts: 1796512600950,
			});
			lane.flushNow();
		});

		act(() => {
			root.render(
				<MessageList
					messages={[{ id: "inbox:9", seq: 9, threadId: "main", issueId: null, role: "user", text: "跑一下测试", createdAt: 1796512600000 }]}
					liveActorId="agent209"
					liveActorName="w4-worker"
					liveLane={lane}
				/>,
			);
		});

		// Legacy sticky live bar and steer/interrupt controls are completely gone
		expect(container.querySelector("[data-system1-live-bar]")).toBeNull();
		expect(container.querySelector("[data-live-activity-bar]")).toBeNull();
		expect(container.querySelector("[data-live-steer]")).toBeNull();
		expect(container.querySelector("[data-live-interrupt]")).toBeNull();
		expect(container.textContent).not.toContain("插话");
		expect(container.textContent).not.toContain("打断");

		// Live turn trace renders inside VirtualList items (stable row key, no bottomSlot jump), collapsed by default with shimmer
		const liveTrace = container.querySelector<HTMLElement>('[data-turn-trace="live"]');
		expect(liveTrace).not.toBeNull();
		expect(liveTrace?.getAttribute("data-turn-trace-expanded")).toBe("false");
		const summaryEl = liveTrace?.querySelector<HTMLElement>("[data-turn-trace-summary]");
		expect(summaryEl?.className).toContain("text-shimmer");
		expect(summaryEl?.textContent).toContain("运行命令 · npx vitest run");

		// Expand on click to reveal thinking & tool steps
		act(() => {
			liveTrace?.querySelector<HTMLButtonElement>("[data-turn-trace-toggle]")?.click();
		});
		expect(liveTrace?.getAttribute("data-turn-trace-expanded")).toBe("true");
		const stepsPanel = liveTrace?.querySelector<HTMLElement>("[data-turn-trace-steps]");
		expect(stepsPanel?.textContent).toContain("正在分析测试失败原因");
		expect(stepsPanel?.textContent).toContain("npx vitest run");

		// Internal `token` events must NOT render as a user-facing "正在回复" streaming preview body
		const streamPreview = container.querySelector("[data-streaming-preview]");
		expect(streamPreview).toBeNull();
		expect(container.textContent).not.toContain("已定位问题并开始修复");
	});

	it("hides retired SpendConfirm and approval bar on spend issues and never calls /api/approvals/:id/decide", async () => {
		vi.useFakeTimers();
		const now = Date.UTC(2026, 11, 6, 4, 0, 0);
		const store = new SyncStore();
		const spendIssue: WireIssueSummary = {
			id: "I3590",
			title: "采购生产 GPU 实例",
			state: "open",
			priority: 1,
			assigneeId: "agent1",
			updatedAt: now,
			hasArtifacts: false,
			artifactCount: 0,
			spendAmount: 299,
			approvalVersion: 5,
			sources: [],
		};
		const bootstrap: BootstrapResponse = {
			epoch: "e1",
			minSeq: 1,
			seq: 1,
			serverTime: now,
			build: "test",
			actors: [{ id: "agent1", name: "算力线", kind: "worker", status: "running", updatedAt: now }],
			openIssues: [spendIssue],
			issueDeps: [],
			recentMessages: [],
		};
		store.hydrate(bootstrap);

		const fetchSpy = vi.fn();
		vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
			if ((init?.method ?? "GET").toUpperCase() === "GET" && /^\/api\/issues\/[^/]+$/.test(String(input))) {
				return new Response(JSON.stringify({ ok: true, replies: [] }), { status: 200, headers: { "content-type": "application/json" } });
			}
			fetchSpy(input, init);
			return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } });
		});

		act(() => {
			root.render(
				<ChatPane
					store={store}
					selectedIssue={spendIssue}
					issueId="I3590"
					undoWindowMs={3000}
				/>,
			);
		});

		const textarea = container.querySelector("textarea") as HTMLTextAreaElement;
		act(() => {
			setTextareaValue(textarea, "预算已核对，同意执行");
		});

		expect(container.querySelector("[data-approve-shortcut]")).toBeNull();
		expect(container.querySelector("[data-approval-bar]")).toBeNull();
		expect(container.querySelector("[data-action-approve]")).toBeNull();
		expect(container.querySelector('dialog[data-dialog-kind="spend-confirm"]')).toBeNull();
		expect(fetchSpy).not.toHaveBeenCalled();
	});

	it("aligns ChatPane main send and issue reply with real Gateway endpoints and shows inline turn trace without steer/interrupt", async () => {
		vi.useFakeTimers();
		const store = new SyncStore();
		const lane = new LiveLaneStore();
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
			new Response(JSON.stringify({ ok: true }), {
				status: 200,
				headers: { "content-type": "application/json" },
			}),
		);

		// 1. Main chat -> POST /api/say { text }
		act(() => {
			root.render(<ChatPane store={store} issueId={null} undoWindowMs={1000} />);
		});
		act(() => {
			setTextareaValue(container.querySelector("textarea") as HTMLTextAreaElement, "主对话指令");
		});
		act(() => {
			(container.querySelector("[data-chat-send]") as HTMLButtonElement).click();
		});
		await act(async () => {
			vi.advanceTimersByTime(1000);
			await Promise.resolve();
		});

		// 2. Issue reply -> POST /api/issues/<id>/say { text }
		act(() => {
			root.render(
				<ChatPane
					store={store}
					issueId="I3501"
					liveActorId="agent9"
					liveLane={lane}
					undoWindowMs={1000}
				/>,
			);
		});
		act(() => {
			setTextareaValue(container.querySelector("textarea") as HTMLTextAreaElement, "工单回复");
		});
		act(() => {
			(container.querySelector("[data-chat-send]") as HTMLButtonElement).click();
		});
		await act(async () => {
			vi.advanceTimersByTime(1000);
			await Promise.resolve();
		});

		// 3. Inline live turn trace renders inside the scrolling stream without sticky bar or steer/interrupt buttons
		act(() => {
			lane.push({ actorId: "agent9", turnId: "t1", kind: "thinking", text: "执行中", meta: { issueId: "I3501" }, ts: Date.now() });
			lane.flushNow();
		});
		expect(container.querySelector("[data-live-activity-bar]")).toBeNull();
		expect(container.querySelector("[data-composer-shell] [data-turn-trace]")).toBeNull();
		const liveTrace = container.querySelector<HTMLElement>('[data-message-list] [data-turn-trace="live"]');
		expect(liveTrace).not.toBeNull();
		expect(liveTrace?.getAttribute("data-turn-trace-expanded")).toBe("false");
		act(() => {
			liveTrace?.querySelector<HTMLButtonElement>("[data-turn-trace-toggle]")?.click();
		});
		expect(liveTrace?.getAttribute("data-turn-trace-expanded")).toBe("true");
		expect(liveTrace?.querySelector("[data-turn-trace-steps]")?.textContent).toContain("执行中");
		expect(container.querySelector("[data-live-steer]")).toBeNull();
		expect(container.querySelector("[data-live-interrupt]")).toBeNull();

		const calls = fetchSpy.mock.calls
			.filter(([, init]) => (init?.method ?? "GET").toUpperCase() !== "GET")
			.map(([u, init]) => ({
				url: String(u),
				method: init?.method,
				body: JSON.parse(String(init?.body ?? "{}")),
			}));
		expect(calls).toEqual([
			{ url: "/api/say", method: "POST", body: { text: "主对话指令", clientMutationId: expect.any(String) } },
			{ url: "/api/issues/I3501/say", method: "POST", body: { text: "工单回复", clientMutationId: expect.any(String), seenRequestSeqs: [] } },
		]);
	});

	it("reconciles optimistic pending bubble via clientMutationId round-trip with zero duplicate bubbles", async () => {
		vi.useFakeTimers();
		const store = new SyncStore();
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
			new Response(JSON.stringify({ ok: true }), {
				status: 200,
				headers: { "content-type": "application/json" },
			}),
		);

		act(() => {
			root.render(<ChatPane store={store} issueId="I3501" undoWindowMs={500} />);
		});
		act(() => {
			setTextareaValue(container.querySelector("textarea") as HTMLTextAreaElement, "验证去重气泡");
		});
		act(() => {
			(container.querySelector("[data-chat-send]") as HTMLButtonElement).click();
		});

		// Optimistic bubble is pending before commit
		expect(store.getRecentMessages()).toHaveLength(1);
		expect(store.getRecentMessages()[0]?.pending).toBe(true);
		const mutId = store.getRecentMessages()[0]?.clientMutationId;
		expect(mutId).toBeTruthy();

		// Let undo window expire -> POST /api/issues/<id>/say includes clientMutationId
		await act(async () => {
			vi.advanceTimersByTime(500);
			await Promise.resolve();
		});
		expect(fetchSpy).toHaveBeenCalledTimes(1);
		const sentBody = JSON.parse(String(fetchSpy.mock.calls[0]?.[1]?.body ?? "{}")) as Record<string, unknown>;
		expect(sentBody.clientMutationId).toBe(mutId);

		// Simulate SSE SyncAction arriving with matching clientMutationId -> clears pending, zero duplicates
		act(() => {
			store.applyAction({
				seq: 42,
				ts: Date.now(),
				entityType: "message",
				entityId: "inbox:99",
				op: "upsert",
				clientMutationId: mutId,
				payload: {
					id: "inbox:99",
					threadId: "I3501",
					issueId: "I3501",
					senderId: "user",
					senderName: "Owner",
					role: "user",
					text: "验证去重气泡",
					createdAt: Date.now(),
					clientMutationId: mutId,
				},
			});
		});

		const msgs = store.getRecentMessages();
		expect(msgs).toHaveLength(1);
		expect(msgs[0]?.id).toBe("inbox:99");
		expect(msgs[0]?.pending).toBeUndefined();
		expect(msgs[0]?.text).toBe("验证去重气泡");
	});

	it("provides a single unified reply textarea in ChatPane and commits pending undo after unmount", async () => {
		vi.useFakeTimers();
		const now = Date.UTC(2026, 11, 6, 4, 0, 0);
		const store = new SyncStore();
		const issue: WireIssueSummary = {
			id: "I3591",
			title: "草稿同步与切单提交验证",
			state: "open",
			priority: 1,
			updatedAt: now,
			hasArtifacts: false,
			artifactCount: 0,
			sources: [],
		};
		const onSendMessage = vi.fn<(payload: ChatSendPayload) => Promise<void>>(async () => {});
		act(() => {
			root.render(
				<div>
					<ChatPane store={store} selectedIssue={issue} issueId="I3591" onSendMessage={onSendMessage} undoWindowMs={3000} />
				</div>,
			);
		});

		// Strictly ONE unified reply textarea on screen (no competing dock textarea).
		expect(container.querySelectorAll("textarea")).toHaveLength(1);
		expect(container.querySelector("[data-issue-draft]")).toBeNull();
		const chatTextarea = container.querySelector("[data-chat-pane] textarea") as HTMLTextAreaElement;
		expect(chatTextarea).not.toBeNull();

		act(() => {
			chatTextarea.focus();
		});
		expect(document.activeElement).toBe(chatTextarea);

		// Typing in ChatPane updates the shared issue draft.
		act(() => {
			setTextareaValue(chatTextarea, "共享草稿内容 A + B");
		});
		expect(chatTextarea.value).toBe("共享草稿内容 A + B");

		// Send from ChatPane, then immediately unmount before 3s undo window elapses.
		act(() => {
			(container.querySelector("[data-chat-send]") as HTMLButtonElement).click();
		});
		expect(onSendMessage).not.toHaveBeenCalled();

		act(() => {
			root.unmount();
		});
		root = createRoot(container);

		// Pending undo task must still commit on schedule after unmount (never silently dropped).
		await act(async () => {
			vi.advanceTimersByTime(3000);
			await Promise.resolve();
		});
		expect(onSendMessage).toHaveBeenCalledTimes(1);
		expect(onSendMessage.mock.calls[0]?.[0]?.body).toBe("共享草稿内容 A + B");
	});

	it("never mislabels system hooks or external alerts as Owner bubbles (SyncStore & direct messages prop)", () => {
		const now = Date.UTC(2026, 11, 9, 8, 0, 0);
		const store = new SyncStore();

		// 1. Hydrate SyncStore with an untagged backend hook message that arrived as role="user", senderName="Owner"
		const bootstrap: BootstrapResponse = makeBootstrap({
			epoch: "e-v6b",
			seq: 1,
			serverTime: now,
			actors: [],
			recentMessages: [
				{
					id: "msg-hook-untagged",
					threadId: "main",
					senderId: "user",
					senderName: "Owner",
					role: "user",
					text: "Hook serve-probe (serve-probe, warning): HTTP 503 on /healthz",
					createdAt: now,
				},
				{
					id: "msg-ext-meta",
					threadId: "main",
					senderId: "external:monitor",
					senderName: "Owner",
					role: "user",
					text: "CPU 持续高于 95%",
					createdAt: now + 1000,
					meta: { kind: "alert", severity: "error" },
				},
				{
					id: "msg-real-owner",
					threadId: "main",
					senderId: "user",
					senderName: "Owner",
					role: "user",
					text: "收到，帮我查一下 serve-probe 为什么报 503",
					createdAt: now + 2000,
				},
			],
		});
		store.hydrate(bootstrap);

		// SyncStore itself normalizes mislabeled hook/alert messages to system role without "Owner" senderName
		const storedHook = store.getRecentMessages().find((m) => m.id === "msg-hook-untagged");
		expect(storedHook?.role).toBe("system");
		expect(storedHook?.senderName).toBe("Hook · serve-probe");
		expect(storedHook?.senderName).not.toBe("Owner");

		const storedAlert = store.getRecentMessages().find((m) => m.id === "msg-ext-meta");
		expect(storedAlert?.role).toBe("system");
		expect(storedAlert?.senderName).not.toBe("Owner");

		// Live SSE action with mislabeled hook text also normalizes to system role without "Owner" senderName
		store.applyAction({
			seq: 2,
			ts: now + 3000,
			entityType: "message",
			entityId: "msg-hook-sse",
			op: "upsert",
			payload: {
				id: "msg-hook-sse",
				threadId: "main",
				senderId: "user",
				senderName: "Owner",
				role: "user",
				text: "Hook disk-watch (disk-watch, warning): /var 89%",
				createdAt: now + 3000,
			},
		});
		const storedSseHook = store.getRecentMessages().find((m) => m.id === "msg-hook-sse");
		expect(storedSseHook?.role).toBe("system");
		expect(storedSseHook?.senderName).toBe("Hook · disk-watch");
		expect(storedSseHook?.senderName).not.toBe("Owner");

		act(() => {
			root.render(<ChatPane store={store} issueId={null} />);
		});

		// P0-7: Consecutive system/hook notices fold into a collapsed NoticeGroup by default; expand to inspect rows
		const noticeGroupBtns = container.querySelectorAll<HTMLButtonElement>("[data-notice-group] > button");
		expect(noticeGroupBtns.length).toBeGreaterThan(0);
		act(() => {
			noticeGroupBtns.forEach((btn) => btn.click());
		});

		// Hook & alert messages render as muted system notice cards, never labeled Owner, never right-aligned as user bubble
		for (const id of ["msg-hook-untagged", "msg-ext-meta", "msg-hook-sse"]) {
			const el = container.querySelector<HTMLElement>(`[data-message-id="${id}"]`);
			expect(el).not.toBeNull();
			expect(el?.getAttribute("data-message-role")).toBe("system");
			expect(el?.getAttribute("data-message-align")).toBe("notice");
			expect(el?.hasAttribute("data-system-notice")).toBe(true);
			expect(el?.hasAttribute("data-user-bubble")).toBe(false);
			expect(el?.textContent).not.toContain("Owner");
		}

		const hookNotice = container.querySelector<HTMLElement>('[data-message-id="msg-hook-untagged"]');
		expect(hookNotice?.getAttribute("data-notice-tone")).toBe("warn");
		expect(hookNotice?.querySelector("[data-notice-label]")?.textContent).toBe("Hook · serve-probe");

		const alertNotice = container.querySelector<HTMLElement>('[data-message-id="msg-ext-meta"]');
		expect(alertNotice?.getAttribute("data-notice-tone")).toBe("danger");

		// Real Owner message remains a right-aligned user bubble
		const ownerBubble = container.querySelector<HTMLElement>('[data-message-id="msg-real-owner"]');
		expect(ownerBubble?.getAttribute("data-message-role")).toBe("user");
		expect(ownerBubble?.getAttribute("data-message-align")).toBe("end");
		expect(ownerBubble?.hasAttribute("data-user-bubble")).toBe(true);
		expect(ownerBubble?.hasAttribute("data-system-notice")).toBe(false);

		// 2. Also verify defensive classification when raw untagged messages are passed via messages prop directly
		const rawHookMessage = {
			id: "msg-prop-hook",
			threadId: "main",
			senderId: "user",
			senderName: "Owner",
			role: "user" as const,
			text: "Hook nightly-sync (nightly-sync, warning): retry 2/3",
			createdAt: now + 4000,
		};
		act(() => {
			root.render(<ChatPane store={store} issueId={null} messages={[rawHookMessage]} />);
		});
		const propGroupBtn = container.querySelector<HTMLButtonElement>("[data-notice-group] > button");
		expect(propGroupBtn).not.toBeNull();
		act(() => {
			propGroupBtn?.click();
		});
		const propHookEl = container.querySelector<HTMLElement>('[data-message-id="msg-prop-hook"]');
		expect(propHookEl?.getAttribute("data-message-role")).toBe("system");
		expect(propHookEl?.getAttribute("data-message-align")).toBe("notice");
		expect(propHookEl?.hasAttribute("data-system-notice")).toBe(true);
		expect(propHookEl?.textContent).not.toContain("Owner");
		expect(propHookEl?.querySelector("[data-notice-label]")?.textContent).toBe("Hook · nightly-sync");
	});

	it("aligns Owner bubbles to the right and Assistant/Agent bubbles to the left with distinct styling", () => {
		const now = Date.UTC(2026, 11, 9, 8, 15, 0);
		const store = new SyncStore();
		const messages = [
			{
				id: "m-owner-dir",
				threadId: "main",
				senderId: "user",
				senderName: "Owner",
				role: "user" as const,
				text: "请先跑完回归再发布",
				createdAt: now,
			},
			{
				id: "m-assistant-dir",
				threadId: "main",
				senderId: "root",
				senderName: "Leaf Root",
				role: "assistant" as const,
				text: "明白，已安排全量测试。",
				createdAt: now + 1000,
			},
			{
				id: "m-agent-dir",
				threadId: "main",
				senderId: "agent7",
				senderName: "ci-worker",
				role: "agent" as const,
				text: "构建和测试全部通过。",
				createdAt: now + 2000,
			},
		];

		act(() => {
			root.render(<ChatPane store={store} issueId={null} messages={messages} />);
		});

		const ownerEl = container.querySelector<HTMLElement>('[data-message-id="m-owner-dir"]');
		expect(ownerEl?.getAttribute("data-message-align")).toBe("end");
		expect(ownerEl?.hasAttribute("data-user-bubble")).toBe(true);
		expect(ownerEl?.className).toContain("items-end");
		// Owner turns render as a tinted right-aligned bubble; agent turns render as open prose with a name header (no letter avatar).
		expect(ownerEl?.querySelector(".bg-bubble")).not.toBeNull();
		expect(ownerEl?.querySelector("time")).not.toBeNull();

		const assistantEl = container.querySelector<HTMLElement>('[data-message-id="m-assistant-dir"]');
		expect(assistantEl?.getAttribute("data-message-align")).toBe("start");
		expect(assistantEl?.hasAttribute("data-agent-bubble")).toBe(true);
		expect(assistantEl?.className).toContain("items-start");
		expect(assistantEl?.querySelector(".bg-bubble")).toBeNull();
		const headerSpans = Array.from(assistantEl?.querySelectorAll("header span") ?? []);
		expect(headerSpans.some((el) => el.children.length === 0 && /^[A-Z]{2}$/.test(el.textContent ?? ""))).toBe(false);
		expect(assistantEl?.querySelector("header")?.textContent).not.toContain("LR");
		expect(assistantEl?.textContent).toContain("Leaf Root");
		expect(assistantEl?.querySelector("time")).not.toBeNull();

		const agentEl = container.querySelector<HTMLElement>('[data-message-id="m-agent-dir"]');
		expect(agentEl?.getAttribute("data-message-align")).toBe("start");
		expect(agentEl?.hasAttribute("data-agent-bubble")).toBe(true);
		expect(agentEl?.className).toContain("items-start");
		expect(agentEl?.textContent).toContain("ci-worker");
	});

	it("renders embedded issue references (![[I42]] / ![[I43]]) as clickable summary cards with SyncStore metadata", () => {
		const now = Date.UTC(2026, 11, 9, 8, 30, 0);
		const store = new SyncStore();
		const issue3309: WireIssueSummary = {
			id: "I3309",
			title: "主对话气泡对齐与 Hook 通知修复",
			state: "open",
			column: "doing",
			priority: 1,
			updatedAt: now,
			hasArtifacts: false,
			artifactCount: 0,
			meta: { stage: "doing" },
			sources: [],
		};
		const issue3493: WireIssueSummary = {
			id: "I3493",
			title: "嵌入式工单卡片与点击跳转对齐",
			state: "in_progress",
			column: "doing",
			priority: 2,
			updatedAt: now,
			hasArtifacts: false,
			artifactCount: 0,
			bodyPreview: "复用 SyncStore 实时工单摘要",
			sources: [],
		};
		store.hydrate(makeBootstrap({
			epoch: "e-embed",
			seq: 1,
			serverTime: now,
			actors: [],
			openIssues: [issue3309, issue3493],
		}));

		const onRefClick = vi.fn();
		const messages = [
			{
				id: "m-embeds-1",
				threadId: "main",
				senderId: "root",
				senderName: "Leaf Root",
				role: "assistant" as const,
				text: [
					"请先确认这个审批工单：",
					"![[I3309]]",
					"另外进度中的工单 ![[I3493]] 以及未加载工单 ![[I9999|归档工单]] 可直接点击查看，代码里的 `![[I3309]]` 不应渲染为卡片。",
				].join("\n"),
				createdAt: now,
			},
		];

		act(() => {
			root.render(
				<ChatPane store={store} issueId={null} messages={messages} onRefClick={onRefClick} />,
			);
		});

		// Standalone embed ![[I42]] -> rich clickable card with ID, title, pending/confirm state, and stage badge
		const card3309 = container.querySelector<HTMLButtonElement>('[data-issue-card="I3309"]');
		expect(card3309).not.toBeNull();
		expect(card3309?.getAttribute("data-ref")).toBe("I3309");
		expect(card3309?.getAttribute("data-ref-kind")).toBe("issue");
		expect(card3309?.getAttribute("data-ref-embed")).toBe("issue-card");
		expect(card3309?.textContent).not.toContain("#I3309");
		expect(card3309?.textContent).toContain("主对话气泡对齐与 Hook 通知修复");
		expect(card3309?.textContent).toContain("待继续");

		// Inline embed ![[I42]] -> clickable card with in_progress state and preview
		const card3493 = container.querySelector<HTMLButtonElement>('[data-issue-card="I3493"]');
		expect(card3493).not.toBeNull();
		expect(card3493?.textContent).not.toContain("#I3493");
		expect(card3493?.textContent).toContain("嵌入式工单卡片与点击跳转对齐");
		expect(card3493?.textContent).toContain("待继续");
		expect(card3493?.textContent).toContain("复用 SyncStore 实时工单摘要");

		// Unknown issue fallback ![[I99|归档工单]] -> still renders clickable card with alias
		const card9999 = container.querySelector<HTMLButtonElement>('[data-issue-card="I9999"]');
		expect(card9999).not.toBeNull();
		expect(card9999?.textContent).not.toContain("#I9999");
		expect(card9999?.textContent).toContain("归档工单");

		// Inline code `![[I42]]` must NOT produce a duplicate card (only 1 card for the embedded issue)
		expect(container.querySelectorAll('[data-issue-card="I3309"]')).toHaveLength(1);
		expect(container.querySelector("code")?.textContent).toBe("![[I3309]]");

		// Clicking cards triggers onRefClick with exact issue IDs
		act(() => {
			card3309?.click();
			card3493?.click();
			card9999?.click();
		});
		expect(onRefClick).toHaveBeenNthCalledWith(1, "I3309");
		expect(onRefClick).toHaveBeenNthCalledWith(2, "I3493");
		expect(onRefClick).toHaveBeenNthCalledWith(3, "I9999");
	});

	it("keeps Owner prose starting with 'Hook <name>' as a right-aligned user bubble while classifying parenthesized Hook metadata as a system notice", () => {
		const now = Date.UTC(2026, 11, 9, 9, 0, 0);
		const store = new SyncStore();
		store.hydrate(makeBootstrap({
			epoch: "e-hook-prose",
			seq: 1,
			serverTime: now,
			actors: [],
			recentMessages: [
				{
					id: "msg-owner-hook-prose",
					threadId: "main",
					senderId: "user",
					senderName: "Owner",
					role: "user",
					text: "Hook serve-probe 逻辑不对，请修一下",
					createdAt: now,
				},
				{
					id: "msg-real-hook-notice",
					threadId: "main",
					senderId: "user",
					senderName: "Owner",
					role: "user",
					text: "Hook serve-probe (serve-probe, warning): down",
					createdAt: now + 1000,
				},
			],
		}));

		const ownerMsg = store.getRecentMessages().find((m) => m.id === "msg-owner-hook-prose");
		expect(ownerMsg?.role).toBe("user");
		expect(ownerMsg?.senderName).toBe("Owner");

		const hookMsg = store.getRecentMessages().find((m) => m.id === "msg-real-hook-notice");
		expect(hookMsg?.role).toBe("system");
		expect(hookMsg?.senderName).toBe("Hook · serve-probe");

		act(() => {
			root.render(<ChatPane store={store} issueId={null} />);
		});

		const ownerEl = container.querySelector<HTMLElement>('[data-message-id="msg-owner-hook-prose"]');
		expect(ownerEl).not.toBeNull();
		expect(ownerEl?.getAttribute("data-message-role")).toBe("user");
		expect(ownerEl?.getAttribute("data-message-align")).toBe("end");
		expect(ownerEl?.hasAttribute("data-user-bubble")).toBe(true);
		expect(ownerEl?.hasAttribute("data-system-notice")).toBe(false);

		// Expand collapsed NoticeGroup (P0-7) to verify the underlying system notice metadata
		const noticeGroupBtn = container.querySelector<HTMLButtonElement>("[data-notice-group] > button");
		expect(noticeGroupBtn).not.toBeNull();
		act(() => {
			noticeGroupBtn?.click();
		});

		const hookEl = container.querySelector<HTMLElement>('[data-message-id="msg-real-hook-notice"]');
		expect(hookEl).not.toBeNull();
		expect(hookEl?.getAttribute("data-message-role")).toBe("system");
		expect(hookEl?.getAttribute("data-message-align")).toBe("notice");
		expect(hookEl?.hasAttribute("data-system-notice")).toBe(true);
		expect(hookEl?.hasAttribute("data-user-bubble")).toBe(false);
		expect(hookEl?.querySelector("[data-notice-label]")?.textContent).toBe("Hook · serve-probe");
	});

	it("classifies im:feishu:* inbound messages as Owner bubbles, shows the reply wait, and uploads image/file attachments", async () => {
		const now = Date.UTC(2026, 11, 9, 12, 30, 0);
		const store = new SyncStore();
		store.hydrate(makeBootstrap({
			epoch: "e-feishu-upload",
			seq: 20,
			serverTime: now,
			actors: [
				{ id: "root", name: "Master", kind: "root", status: "running", updatedAt: now },
			],
			recentMessages: [
				{
					id: "msg-feishu-owner",
					seq: 20,
					threadId: "main",
					role: "agent",
					senderId: "im:feishu:ou_abc123",
					senderName: "im:feishu:ou_abc123",
					text: "飞书发来的指令",
					createdAt: now - 5_000,
					receipt: { deliveredAt: now - 5_000 },
				},
			],
		}));

		const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
			const url = String(input);
			if (url === "/api/images") {
				return new Response(JSON.stringify({ ok: true, blob: "img123", url: "/api/images/img123" }), { status: 200 });
			}
			if (url === "/api/files") {
				return new Response(JSON.stringify({ ok: true, id: "file456", url: "/api/files/file456", name: "spec.pdf" }), { status: 200 });
			}
			return new Response(JSON.stringify({ ok: true }), { status: 200 });
		});
		const prevFetch = globalThis.fetch;
		globalThis.fetch = fetchMock as unknown as typeof fetch;

		const sentPayloads: ChatSendPayload[] = [];
		try {
			act(() => {
				root.render(
					<ChatPane
						store={store}
						issueId={null}
						undoWindowMs={5}
						onSendMessage={async (payload) => {
							sentPayloads.push(payload);
						}}
					/>,
				);
			});

			// 1. im:feishu:* renders as right-aligned Owner bubble
			const feishuEl = container.querySelector<HTMLElement>('[data-message-id="msg-feishu-owner"]');
			expect(feishuEl).not.toBeNull();
			expect(feishuEl?.getAttribute("data-message-role")).toBe("user");
			expect(feishuEl?.getAttribute("data-message-align")).toBe("end");

			// 2. Inline live TurnTraceBlock appears inside scrolling stream (not sticky above composer) while the delivered message is unread
			expect(container.querySelector("[data-live-activity-bar]")).toBeNull();
			expect(container.querySelector("[data-composer-shell] [data-turn-trace]")).toBeNull();
			const indicator = container.querySelector<HTMLElement>('[data-message-list] [data-turn-trace="live"]');
			expect(indicator).not.toBeNull();
			expect(indicator?.textContent).toContain("已发送，等待回复");
			expect(indicator?.textContent).not.toContain("Master");
			expect(container.textContent).not.toContain("Master");

			// 3. File upload via input appends markdown image + file link on send
			const fileInput = container.querySelector<HTMLInputElement>("[data-chat-file-input]");
			expect(fileInput).not.toBeNull();
			const imgFile = new File(["png"], "shot.png", { type: "image/png" });
			const pdfFile = new File(["pdf"], "spec.pdf", { type: "application/pdf" });
			Object.defineProperty(fileInput!, "files", { value: [imgFile, pdfFile], configurable: true });
			await act(async () => {
				fileInput!.dispatchEvent(new Event("change", { bubbles: true }));
				await Promise.resolve();
				await Promise.resolve();
			});

			expect(container.querySelectorAll("[data-composer-attachment]").length).toBe(2);
			const sendBtn = container.querySelector<HTMLButtonElement>("[data-chat-send]");
			expect(sendBtn?.disabled).toBe(false);

			await act(async () => {
				sendBtn!.click();
			});
			const sendDeadline = Date.now() + 2_000;
			while (sentPayloads.length === 0 && Date.now() < sendDeadline) {
				await act(async () => {
					await new Promise((r) => setTimeout(r, 15));
				});
			}

			expect(sentPayloads).toHaveLength(1);
			expect(sentPayloads[0]!.body).toContain("![shot.png](/api/images/img123)");
			expect(sentPayloads[0]!.body).toContain("[spec.pdf](/api/files/file456)");
		} finally {
			globalThis.fetch = prevFetch;
		}
	});

	it("does not offer older messages for four offset inbox sequences", () => {
		const store = new SyncStore();
		store.hydrate(makeBootstrap({ hasOlderMessages: false, recentMessages: Array.from({ length: 4 }, (_, i) => ({
			id: "inbox:" + i, seq: 1_000_000_002 + i, threadId: "main", role: "user" as const, text: "hello", createdAt: i,
		})) }));
		expect(store.getMessageHistoryState().hasMore).toBe(false);
	});

	it("centers /chat reading column & composer when centered=true and loads older messages via GET /api/feed?before=<minSeq>&limit=40 until more is falsy", async () => {
		const now = Date.UTC(2026, 11, 10, 9, 0, 0);
		const store = new SyncStore();
		store.hydrate(makeBootstrap({
			epoch: "ep-hist", hasOlderMessages: true,
			seq: 120,
			serverTime: now,
			actors: [{ id: "agent1", name: "Leaf Agent", kind: "root", status: "idle", updatedAt: now }],
			recentMessages: [
				{ id: "m-101", seq: 101, threadId: "main", role: "user", senderId: "user", senderName: "Owner", text: "最新提问", createdAt: now - 2000 },
				{ id: "m-102", seq: 102, threadId: "main", role: "assistant", senderId: "agent1", senderName: "Leaf Agent", text: "最新回复", createdAt: now - 1000 },
			],
		}));

		const fetchedUrls: string[] = [];
		const prevFetch = globalThis.fetch;
		globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
			const url = String(input);
			fetchedUrls.push(url);
			if (url === "/api/feed?before=101&limit=40&scope=main&includeSteps=0") {
				return new Response(
					JSON.stringify({
						feed: [
							{ seq: 80, kind: "user", from: "user", ref: "m-80", text: "更早消息 A", at: now - 20_000 },
							{ seq: 95, kind: "report", from: "agent1", ref: "m-95", text: "更早回复 B", at: now - 10_000 },
						],
						more: true,
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				);
			}
			if (url === "/api/feed?before=80&limit=40&scope=main&includeSteps=0") {
				return new Response(
					JSON.stringify({
						feed: [
							{ seq: 50, kind: "user", from: "user", ref: "m-50", text: "最早起点消息", at: now - 40_000 },
						],
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				);
			}
			return new Response(JSON.stringify({ feed: [] }), { status: 200, headers: { "content-type": "application/json" } });
		}) as unknown as typeof fetch;

		try {
			act(() => {
				root.render(<ChatPane store={store} issueId={null} centered />);
			});

			// Centered /chat width applied to reading column & composer shell
			expect(container.querySelector("[data-chat-pane]")?.getAttribute("data-chat-centered")).toBe("true");
			expect(container.querySelector("[data-composer-shell]")?.className).toContain("max-w-[768px]");
			expect(container.querySelector("[data-composer-shell]")?.className).toContain("mx-auto");

			// Page 1: click 「加载更早消息」 -> fetches before=101&limit=40 and merges older messages
			const loadBtn1 = container.querySelector<HTMLButtonElement>("[data-chat-load-older]");
			expect(loadBtn1).not.toBeNull();
			expect(loadBtn1?.textContent).toContain("加载更早消息");

			await act(async () => {
				loadBtn1!.click();
				await Promise.resolve();
				await Promise.resolve();
			});

			expect(fetchedUrls).toEqual(["/api/feed?before=101&limit=40&scope=main&includeSteps=0"]);
			expect(store.getRecentMessages().map((m) => m.id)).toEqual(["m-80", "m-95", "m-101", "m-102"]);
			expect(store.getMessageHistoryState().hasMore).toBe(true);
			expect(container.querySelector("[data-chat-load-older]")).not.toBeNull();

			// Page 2: fetches before=80&limit=40 -> more is falsy -> stops & removes button
			await act(async () => {
				container.querySelector<HTMLButtonElement>("[data-chat-load-older]")!.click();
				await Promise.resolve();
				await Promise.resolve();
			});

			expect(fetchedUrls).toEqual(["/api/feed?before=101&limit=40&scope=main&includeSteps=0", "/api/feed?before=80&limit=40&scope=main&includeSteps=0"]);
			expect(store.getRecentMessages().map((m) => m.id)).toEqual(["m-50", "m-80", "m-95", "m-101", "m-102"]);
			expect(store.getMessageHistoryState().hasMore).toBe(false);
			expect(container.querySelector("[data-chat-load-older]")).toBeNull();
		} finally {
			globalThis.fetch = prevFetch;
		}
	});

	it("issue reply 3s undo window sends 0 requests, suppresses inline live turn block, ticks live countdown, cancels cleanly on 撤回, and only activates inline shimmer block in stream after 3s commit until non-user reply arrives", async () => {
		vi.useFakeTimers();
		const baseNow = Date.UTC(2026, 11, 10, 10, 0, 0);
		vi.setSystemTime(baseNow);

		const store = new SyncStore();
		store.hydrate(makeBootstrap({
			epoch: "ep-w4b",
			seq: 1,
			serverTime: baseNow,
			actors: [{ id: "agent1", name: "Leaf Agent", kind: "root", status: "idle", updatedAt: baseNow }],
			openIssues: [
				{
					id: "I3620",
					title: "3 秒撤回与内联流光验证",
					state: "open",
					priority: 1,
					assigneeId: "agent1",
					updatedAt: baseNow,
					hasArtifacts: false,
					artifactCount: 0,
					sources: [],
				},
			],
		}));

		const onSendMessage = vi.fn<(payload: ChatSendPayload) => Promise<void>>(async () => {});

		act(() => {
			root.render(
				<ChatPane
					store={store}
					issueId="I3620"
					onSendMessage={onSendMessage}
					undoWindowMs={3000}
				/>,
			);
		});

		const textarea = container.querySelector("textarea") as HTMLTextAreaElement;
		act(() => {
			setTextareaValue(textarea, "先核对灰度指标");
		});
		act(() => {
			(container.querySelector("[data-chat-send]") as HTMLButtonElement).click();
		});

		// During 3s undo window: 0 backend requests, NO live turn block, restrained inline countdown (no bg-inverse / shadow-menu)
		expect(onSendMessage).toHaveBeenCalledTimes(0);
		expect(container.querySelector("[data-live-activity-bar]")).toBeNull();
		expect(container.querySelector('[data-turn-trace="live"]')).toBeNull();
		const banner = container.querySelector<HTMLElement>("[data-undo-banner]");
		expect(banner).not.toBeNull();
		expect(banner?.className).not.toContain("bg-inverse");
		expect(banner?.className).not.toContain("shadow-menu");
		expect(container.querySelector("[data-undo-countdown]")?.textContent).toBe("3s");

		// Live countdown ticks 3s -> 2s -> 1s while still sending 0 requests and hiding live turn block
		act(() => {
			vi.advanceTimersByTime(1000);
		});
		expect(container.querySelector("[data-undo-countdown]")?.textContent).toBe("2s");
		expect(container.querySelector('[data-turn-trace="live"]')).toBeNull();
		expect(onSendMessage).toHaveBeenCalledTimes(0);

		act(() => {
			vi.advanceTimersByTime(1000);
		});
		expect(container.querySelector("[data-undo-countdown]")?.textContent).toBe("1s");
		expect(container.querySelector('[data-turn-trace="live"]')).toBeNull();
		expect(onSendMessage).toHaveBeenCalledTimes(0);

		// Clicking 撤回 cancels cleanly, rolls back optimistic message, restores draft, and fires 0 requests even after timers advance
		act(() => {
			(container.querySelector("[data-undo-action]") as HTMLButtonElement).click();
		});
		expect(container.querySelector("[data-undo-banner]")).toBeNull();
		expect(container.querySelector('[data-turn-trace="live"]')).toBeNull();
		expect(textarea.value).toBe("先核对灰度指标");
		expect(store.getRecentMessages()).toHaveLength(0);

		await act(async () => {
			vi.advanceTimersByTime(5000);
			await Promise.resolve();
		});
		expect(onSendMessage).toHaveBeenCalledTimes(0);
		expect(container.querySelector('[data-turn-trace="live"]')).toBeNull();

		// Send again and advance past 3s -> commits exactly 1 request and activates inline shimmer block inside scrolling stream
		act(() => {
			(container.querySelector("[data-chat-send]") as HTMLButtonElement).click();
		});
		expect(container.querySelector('[data-turn-trace="live"]')).toBeNull();
		expect(onSendMessage).toHaveBeenCalledTimes(0);

		await act(async () => {
			vi.advanceTimersByTime(3000);
			await Promise.resolve();
		});
		expect(onSendMessage).toHaveBeenCalledTimes(1);
		expect(container.querySelector("[data-undo-banner]")).toBeNull();

		expect(container.querySelector("[data-live-activity-bar]")).toBeNull();
		expect(container.querySelector("[data-composer-shell] [data-turn-trace]")).toBeNull();
		act(() => {
			vi.advanceTimersByTime(1_100);
		});
		const liveTrace = container.querySelector<HTMLElement>('[data-message-list] [data-turn-trace="live"]');
		expect(liveTrace).not.toBeNull();
		expect(liveTrace?.className).not.toContain("bg-inverse");
		expect(liveTrace?.className).not.toContain("shadow-menu");
		const summaryEl = liveTrace?.querySelector<HTMLElement>("[data-turn-trace-summary]");
		expect(summaryEl?.className).toContain("text-shimmer");
		expect(summaryEl?.textContent).toContain("已发送，等待回复…");

		// Incoming non-user reply clears the inline live shimmer block cleanly
		act(() => {
			store.applyAction({
				seq: 2,
				ts: Date.now() + 1000,
				entityType: "message",
				entityId: "msg-agent-reply-3620",
				op: "upsert",
				payload: {
					id: "msg-agent-reply-3620",
					threadId: "issue:I3620",
					issueId: "I3620",
					senderId: "agent1",
					senderName: "Leaf Agent",
					role: "agent",
					text: "已核对完灰度指标，一切正常。",
					createdAt: Date.now() + 1000,
				},
			});
		});
		expect(container.querySelector('[data-turn-trace="live"]')).toBeNull();
	});

	it("main chat (!issueId) sends immediately without undo, shows only 「发送中…」 (no shimmer) while the POST is in flight, and restores the draft on request error", async () => {
		const baseNow = Date.UTC(2026, 11, 10, 10, 10, 0);
		const store = new SyncStore();
		store.hydrate(makeBootstrap({
			epoch: "ep-w4b-main",
			seq: 1,
			serverTime: baseNow,
			actors: [{ id: "agent1", name: "Leaf Agent", kind: "root", status: "idle", updatedAt: baseNow }],
		}));

		let rejectSend!: (err: Error) => void;
		const onSendMessage = vi.fn<(payload: ChatSendPayload) => Promise<void>>(
			() =>
				new Promise<void>((_resolve, reject) => {
					rejectSend = reject;
				}),
		);

		act(() => {
			root.render(
				<ChatPane
					store={store}
					issueId={null}
					onSendMessage={onSendMessage}
					undoWindowMs={3000}
				/>,
			);
		});

		const textarea = container.querySelector("textarea") as HTMLTextAreaElement;
		act(() => {
			setTextareaValue(textarea, "立即检查主对话状态");
		});
		act(() => {
			(container.querySelector("[data-chat-send]") as HTMLButtonElement).click();
		});

		// Main chat commits immediately without undo; while the POST is in flight only the bubble's
		// 「发送中…」 shows — the 「已发送，等待回复」 shimmer waits for 200 OK (no split sending/thinking state).
		expect(container.querySelector("[data-undo-banner]")).toBeNull();
		expect(onSendMessage).toHaveBeenCalledTimes(1);
		expect(container.querySelector("[data-live-activity-bar]")).toBeNull();
		expect(container.querySelector('[data-message-list] [data-turn-trace="live"]')).toBeNull();
		expect(container.textContent).toContain("发送中…");

		// Request error clears the shimmer block and restores the draft
		await act(async () => {
			rejectSend(new Error("网络断开"));
			await Promise.resolve();
		});
		expect(container.querySelector('[data-turn-trace="live"]')).toBeNull();
		expect(textarea.value).toBe("立即检查主对话状态");
	});

	it("keeps the original main turn through a follow-up after a long tool call", async () => {
		const store = new SyncStore(), lane = new LiveLaneStore(), now = Date.now();
		const owner = { id: "inbox:1", seq: 1, threadId: "main", role: "user" as const, text: "检查", senderId: "user", createdAt: now - 20000 };
		store.hydrate(makeBootstrap({ actors: [{ id: "root", kind: "root", name: "Leaf", status: "running", updatedAt: now }], recentMessages: [owner] }));
		const event = { actorId: "root", turnId: "work", toolName: "bash", meta: { mainInputSeq: 1 } };
		lane.push({ ...event, kind: "tool_start", text: "npm test", ts: now - 15000 });
		lane.flushNow();
		const send = vi.fn(async () => {});
		act(() => root.render(<ChatPane store={store} liveLane={lane} issueId={null} onSendMessage={send} />));
		const live = () => container.querySelector('[data-turn-trace="live"]');
		expect(live()).not.toBeNull();
		act(() => setTextareaValue(container.querySelector("textarea")!, "补充"));
		await act(async () => container.querySelector<HTMLButtonElement>("[data-chat-send]")!.click());
		expect(send).toHaveBeenCalledOnce();
		expect(lane.getLiveActors()).toEqual(["root"]);
		expect(live()).not.toBeNull();
		act(() => store.applyAction({ seq: 11, op: "upsert", entityType: "message", entityId: "inbox:2",
			payload: { ...owner, id: "inbox:2", seq: 2, text: "补充", createdAt: now, receipt: { readAt: now } } }));
		expect(live()).not.toBeNull();
		act(() => { lane.push({ ...event, kind: "tool_end", text: "done", ts: now }); lane.flushNow(); });
		expect(lane.getActiveTurnEvents().map(e => e.kind)).toEqual(["tool_start", "tool_end"]);
		expect(live()).not.toBeNull();
	});

	it("clears stale streaming preview when Owner sends a new message, when a newer user message exists, or when idle actor already delivered its reply", async () => {
		const t2159 = Date.UTC(2026, 11, 10, 21, 59, 0);
		const t2210 = Date.UTC(2026, 11, 10, 22, 10, 0);

		// 1. MessageList clears stale 21:59 streaming preview when a newer 22:10 user message exists
		const lane1 = new LiveLaneStore();
		act(() => {
			lane1.push({ actorId: "root", turnId: "old-2159", kind: "thinking", text: "旧思考", ts: t2159 });
			lane1.push({ actorId: "root", turnId: "old-2159", kind: "token", text: "21:59 残留流式内容", ts: t2159 + 500 });
			lane1.flushNow();
		});
		act(() => {
			root.render(
				<MessageList
					messages={[
						{
							id: "m-user-2210",
							threadId: "main",
							role: "user",
							senderId: "user",
							senderName: "你",
							text: "22:10 新问题",
							createdAt: t2210,
						},
					]}
					liveActorId="root"
					liveActorName="Leaf Agent"
					liveActorRunning={false}
					liveLane={lane1}
				/>,
			);
		});
		expect(container.querySelector("[data-streaming-preview]")).toBeNull();
		expect(container.textContent).not.toContain("21:59 残留流式内容");

		// 2. MessageList clears stale streaming preview when actor is idle and assistant reply already arrived
		act(() => {
			root.render(
				<MessageList
					messages={[
						{
							id: "m-asst-2159",
							threadId: "main",
							role: "assistant",
							senderId: "root",
							senderName: "Leaf Agent",
							text: "21:59 正式回复已送达",
							createdAt: t2159 + 1000,
						},
					]}
					liveActorId="root"
					liveActorName="Leaf Agent"
					liveActorRunning={false}
					liveLane={lane1}
				/>,
			);
		});
		expect(container.querySelector("[data-streaming-preview]")).toBeNull();
		expect(container.textContent).not.toContain("21:59 残留流式内容");

		// 3. ChatPane never leaks internal `token` events into streaming preview and settles stale live turn immediately on send
		const store = new SyncStore();
		store.hydrate(makeBootstrap({
			epoch: "ep-stale-send",
			seq: 1,
			serverTime: t2210,
			actors: [{ id: "root", name: "Leaf Agent", kind: "root", status: "idle", updatedAt: t2159 }],
			recentMessages: [{ id: "inbox:1", seq: 1, threadId: "main", issueId: null, role: "user", senderId: "user", text: "上一轮问题", createdAt: t2159 - 100 }],
		}));
		const lane2 = new LiveLaneStore();
		act(() => {
			lane2.push({ actorId: "root", turnId: "stale-turn", kind: "token", text: "上一轮未关闭的残留内容", ts: t2159, meta: { mainInputSeq: 1 } });
			lane2.flushNow();
		});
		const onSendMessage = vi.fn<(payload: ChatSendPayload) => Promise<void>>(async () => {});
		act(() => {
			root.render(<ChatPane store={store} liveLane={lane2} issueId={null} onSendMessage={onSendMessage} />);
		});
		expect(container.querySelector("[data-streaming-preview]")).toBeNull();
		expect(container.textContent).not.toContain("上一轮未关闭的残留内容");
		expect(container.querySelector('[data-turn-trace="live"]')).not.toBeNull();

		const textarea = container.querySelector("textarea") as HTMLTextAreaElement;
		act(() => {
			setTextareaValue(textarea, "发起新一轮对话");
		});
		act(() => {
			(container.querySelector("[data-chat-send]") as HTMLButtonElement).click();
		});
		expect(onSendMessage).toHaveBeenCalledTimes(1);
		expect(container.querySelector("[data-streaming-preview]")).toBeNull();
		expect(container.querySelector('[data-turn-trace="live"]')).toBeNull();
		expect(container.textContent).not.toContain("上一轮未关闭的残留内容");
	});

	it("cold-loads 50 messages at the bottom with 0 false onLoadOlderHistory calls, stays pinned through scrollHeight growth, and loads older history only on genuine user scroll to top", () => {
		const baseNow = Date.UTC(2026, 11, 10, 12, 0, 0);
		const onLoadOlderHistory = vi.fn();
		const makeMessages = (count: number) =>
			Array.from({ length: count }, (_, idx) => ({
				id: `msg-cold-${idx + 1}`,
				threadId: "main",
				role: idx % 2 === 0 ? ("user" as const) : ("assistant" as const),
				senderId: idx % 2 === 0 ? "user" : "root",
				senderName: idx % 2 === 0 ? "你" : "Leaf Agent",
				text: `冷启动消息 #${idx + 1}`,
				createdAt: baseNow + idx * 1000,
			}));

		// 1. Mount empty first (simulating pre-bootstrap state)
		act(() => {
			root.render(
				<MessageList
					messages={[]}
					scrollKey="chat:main"
					hasMoreHistory
					onLoadOlderHistory={onLoadOlderHistory}
				/>,
			);
		});

		const scrollEl = container.querySelector<HTMLDivElement>("[data-message-list] .overflow-y-auto");
		expect(scrollEl).not.toBeNull();
		let mockScrollHeight = 4800;
		const mockClientHeight = 600;
		let mockScrollTop = 0;
		Object.defineProperty(scrollEl!, "clientHeight", { configurable: true, get: () => mockClientHeight });
		Object.defineProperty(scrollEl!, "scrollHeight", { configurable: true, get: () => mockScrollHeight });
		Object.defineProperty(scrollEl!, "scrollTop", {
			configurable: true,
			get: () => mockScrollTop,
			set: (v: number) => {
				mockScrollTop = Math.max(0, Math.min(v, Math.max(0, mockScrollHeight - mockClientHeight)));
			},
		});

		// 2. Hydrate 0 -> 50 messages: synchronous useLayoutEffect pins to bottom, 0 false onLoadOlderHistory
		const messages50 = makeMessages(50);
		act(() => {
			root.render(
				<MessageList
					messages={messages50}
					scrollKey="chat:main"
					hasMoreHistory
					onLoadOlderHistory={onLoadOlderHistory}
				/>,
			);
		});

		expect(mockScrollHeight - mockScrollTop - mockClientHeight).toBeLessThanOrEqual(48);
		expect(container.querySelector("[data-jump-latest]")).toBeNull();
		expect(onLoadOlderHistory).not.toHaveBeenCalled();

		// 3. Simulate measured Markdown expansion (scrollHeight grows 4800 -> 9200 before async scroll event fires)
		mockScrollHeight = 9200;
		act(() => {
			scrollEl!.dispatchEvent(new Event("scroll", { bubbles: false }));
		});
		// Must stay pinned to bottom (re-pinned to 9200 - 600 = 8600), no jump-to-bottom button, 0 onLoadOlderHistory
		expect(mockScrollHeight - mockScrollTop - mockClientHeight).toBeLessThanOrEqual(48);
		expect(container.querySelector("[data-jump-latest]")).toBeNull();
		expect(onLoadOlderHistory).not.toHaveBeenCalled();

		// 4. Non-user scroll event clamping to 0 must NOT trigger onLoadOlderHistory
		mockScrollTop = 0;
		act(() => {
			scrollEl!.dispatchEvent(new Event("scroll", { bubbles: false }));
		});
		expect(mockScrollHeight - mockScrollTop - mockClientHeight).toBeLessThanOrEqual(48);
		expect(onLoadOlderHistory).not.toHaveBeenCalled();

		// 5. Genuine user wheel scroll upward detaches from bottom and shows jump-to-bottom button
		act(() => {
			scrollEl!.dispatchEvent(new WheelEvent("wheel", { deltaY: -400, bubbles: true }));
			mockScrollTop = 4000;
			scrollEl!.dispatchEvent(new Event("scroll", { bubbles: false }));
		});
		expect(container.querySelector("[data-jump-latest]")).not.toBeNull();
		expect(onLoadOlderHistory).not.toHaveBeenCalled();

		// 6. Genuine user wheel scroll to the top (<= 80px) triggers onLoadOlderHistory
		act(() => {
			scrollEl!.dispatchEvent(new WheelEvent("wheel", { deltaY: -4000, bubbles: true }));
			mockScrollTop = 40;
			scrollEl!.dispatchEvent(new Event("scroll", { bubbles: false }));
		});
		expect(onLoadOlderHistory).toHaveBeenCalledTimes(1);
	});

	it("renders inline receipts and keeps the composer usable after the bound issue closes", () => {
		const store = new SyncStore();
		const ts = new Date(2026, 11, 11, 0, 21, 0).getTime();
		vi.useFakeTimers({ now: ts });
		const openIssue: WireIssueSummary = {
			id: "I3503",
			title: "拍板对齐",
			status: "todo",
			state: "open",
			priority: 1,
			assigneeId: "user",
			updatedAt: ts,
			hasArtifacts: false,
			artifactCount: 0,
			sources: [],
		};
		store.hydrate({
			epoch: "ep-receipt",
			minSeq: 1,
			seq: 10,
			serverTime: ts,
			build: "leaf-vnext",
			actors: [{ id: "agent1", name: "Leaf Agent", kind: "root", status: "idle", updatedAt: ts }],
			openIssues: [openIssue],
			issueDeps: [],
			recentMessages: [
				{
					id: "inbox:80171",
					threadId: "I3503",
					issueId: "I3503",
					senderId: "user",
					senderName: "Owner",
					role: "user",
					text: "已拍板",
					createdAt: ts,
					receipt: {
						replyId: "inbox:80171",
						deliveredAt: ts,
						wokenAt: ts,
						readAt: ts,
						readerName: "Leaf Agent",
					},
				},
			],
		});

		act(() => {
			root.render(
				<ChatPane
					selectedIssue={openIssue}
					issueId="I3503"
					store={store}
					liveLane={new LiveLaneStore()}
				/>,
			);
		});

		// Inline receipt badge appears next to timestamp under user bubble
		const inlineReceipt = container.querySelector("[data-receipt-inline]");
		expect(inlineReceipt?.textContent).toBe("已读");
		expect(inlineReceipt?.getAttribute("title")).toBe("已读于 00:21");
		// Footer shows exactly one HH:MM (the sent time), no double timestamp
		const footer = inlineReceipt?.closest("footer");
		expect(footer?.textContent?.match(/\d{2}:\d{2}/g)?.length).toBe(1);
		// Retired machine approval bar is never rendered
		expect(container.querySelector("[data-approval-bar]")).toBeNull();

		// SSE closes I3503 while selectedIssue still refers to the open issue.
		act(() => {
			store.applyAction({
				seq: 11,
				ts: ts + 1000,
				entityType: "issue",
				entityId: "I3503",
				op: "upsert",
				payload: { ...openIssue, status: "done", state: "closed" },
			});
		});

		expect(container.querySelector("[data-approval-bar]")).toBeNull();
		const ta = container.querySelector("textarea");
		expect(ta?.getAttribute("placeholder")).not.toContain("可直接批准");
	});

	it("isolates issue_say replies strictly inside issue chat (no auto-mirror in Main Chat), keeps explicit [[Ixxxx]] links clickable, and resolves live responsible actor", () => {
		const ts = Date.UTC(2026, 11, 11, 2, 30, 0);
		const onRefClick = vi.fn();
		const store = new SyncStore();
		const issue3505: WireIssueSummary = {
			id: "I3505",
			title: "控制台三栏重构",
			status: "doing",
			state: "doing",
			priority: 1,
			assigneeId: "user",
			projectId: "proj-vnext",
			createdBy: "w-dead",
			meta: { previousAssignee: "w-dead" },
			updatedAt: ts,
			hasArtifacts: false,
			artifactCount: 0,
			sources: [],
		};
		store.hydrate(makeBootstrap({
			epoch: "ep-i3505-chat",
			serverTime: ts,
			build: "leaf-vnext",
			actors: [
				{ id: "agent1", name: "Leaf Agent", kind: "root", status: "idle", updatedAt: ts },
				{ id: "proj-vnext", name: "leaf-vnext", kind: "project", status: "running", updatedAt: ts },
				{ id: "w-dead", name: "DeadWorker", kind: "worker", status: "killed", updatedAt: ts - 10_000 },
			],
			openIssues: [issue3505],
			recentMessages: [
				{
					id: "msg-main-1",
					threadId: "main",
					issueId: null,
					senderId: "agent1",
					senderName: "Leaf Agent",
					role: "assistant",
					text: "主对话正常在线，可查看 [[I3505]] 进展",
					createdAt: ts - 5000,
				},
				{
					id: "msg-issue-1",
					threadId: "I3505",
					issueId: "I3505",
					senderId: "proj-vnext",
					senderName: "leaf-vnext",
					role: "agent",
					text: "已完成 I3505 控制面路由改造",
					createdAt: ts,
				},
			],
		}));

		act(() => {
			root.render(
				<ChatPane
					selectedIssue={issue3505}
					issueId="I3505"
					store={store}
					liveLane={new LiveLaneStore()}
					onRefClick={onRefClick}
				/>,
			);
		});

		// Starts in #I3505 对话, showing issue reply directly and connecting live trace to live fallback proj-vnext (skipping killed w-dead)
		expect(container.querySelector<HTMLElement>("[data-chat-pane]")?.dataset.chatContext).toBe("issue:I3505");
		expect(container.textContent).toContain("已完成 I3505 控制面路由改造");
		expect(container.textContent).toContain("leaf-vnext");
		expect(container.querySelector('[data-chat-mode="main"]')).toBeNull();
		expect(container.querySelector("[data-switch-main-chat]")).toBeNull();

		// Main Chat shows ONLY direct Main Chat messages (zero auto-mirrored issue_say disclosures), while [[I3505]] remains clickable
		act(() => {
			root.render(
				<ChatPane
					issueId={null}
					store={store}
					liveLane={new LiveLaneStore()}
					onRefClick={onRefClick}
				/>,
			);
		});
		expect(container.querySelector<HTMLElement>("[data-chat-pane]")?.dataset.chatContext).toBe("main");
		expect(container.textContent).toContain("主对话正常在线");
		expect(container.textContent).not.toContain("已完成 I3505 控制面路由改造");
		expect(container.querySelector("[data-issue-disclosure]")).toBeNull();
		const explicitRef = container.querySelector<HTMLElement>('[data-ref="I3505"]');
		expect(explicitRef).not.toBeNull();
		act(() => {
			explicitRef?.click();
		});
		expect(onRefClick).toHaveBeenCalledWith("I3505");
	});

	it("strictly isolates live turns and standalone traces between main chat and #I42/#on shared actor agent1", () => {
		const ts = Date.UTC(2026, 11, 11, 6, 30, 0);
		const store = new SyncStore();
		const lane = new LiveLaneStore();
		const issue3507: WireIssueSummary = {
			id: "I3507",
			title: "验证跨线程防串流",
			status: "open",
			state: "open",
			priority: 1,
			assigneeId: "agent1",
			createdBy: "agent1",
			hasArtifacts: false,
			artifactCount: 0,
			sources: [],
			createdAt: ts - 10_000,
			updatedAt: ts,
		};
		const issue3508: WireIssueSummary = {
			id: "I3508",
			title: "另一个工单",
			status: "open",
			state: "open",
			priority: 2,
			assigneeId: "agent1",
			createdBy: "agent1",
			hasArtifacts: false,
			artifactCount: 0,
			sources: [],
			createdAt: ts - 10_000,
			updatedAt: ts,
		};

		store.hydrate(makeBootstrap({
			epoch: "ep-scope-iso",
			serverTime: ts,
			actors: [
				{
					id: "agent1",
					name: "Leaf Agent",
					kind: "root",
					status: "running",
					statusLine: "主对话任务运行中",
					updatedAt: ts,
				} as BootstrapResponse["actors"][number],
			],
			openIssues: [issue3507, issue3508],
			recentMessages: [
				{
					id: "msg-main-user",
					threadId: "main",
					issueId: null,
					senderId: "user",
					role: "user",
					text: "主对话问题",
					createdAt: ts - 4000,
				},
				{
					id: "msg-i3507-user",
					threadId: "I3507",
					issueId: "I3507",
					senderId: "user",
					role: "user",
					text: "工单 I3507 提问",
					createdAt: ts - 3000,
				},
			],
		}));

		// Case 1: agent1 is running in MAIN CHAT (with a prior completed main-chat turn + active main-chat live turn)
		act(() => {
			store.applyAction({
				seq: 100,
				op: "upsert",
				entityType: "message",
				entityId: "inbox:100",
				payload: { id: "inbox:100", seq: 100, threadId: "main", issueId: null, role: "user", senderId: "user", text: "执行主对话检查", createdAt: ts - 600 },
			});
			lane.push({ actorId: "agent1", turnId: "main-done", kind: "thinking", text: "主对话历史思考", meta: { issueId: null }, ts: ts - 2000 });
			lane.push({ actorId: "agent1", turnId: "main-done", kind: "status", text: "completed", meta: { issueId: null }, ts: ts - 1500 });
			lane.push({ actorId: "agent1", turnId: "main-live", kind: "status", text: "running", meta: { issueId: null, mainInputSeq: 100 }, ts: ts - 500 });
			lane.push({ actorId: "agent1", turnId: "main-live", kind: "tool_start", toolName: "bash", text: "echo main-only", meta: { issueId: null, mainInputSeq: 100 }, ts: ts - 400 });
			lane.flushNow();
			root.render(<ChatPane selectedIssue={issue3507} issueId="I3507" store={store} liveLane={lane} />);
		});

		// #I3507 MUST show zero live turn, zero main-chat statusLine, and zero main-chat standalone traces
		expect(container.querySelector('[data-turn-trace="live"]')).toBeNull();
		expect(container.querySelector('[data-turn-trace="history"]')).toBeNull();
		expect(container.textContent).not.toContain("echo main-only");
		expect(container.textContent).not.toContain("主对话历史思考");
		expect(container.textContent).not.toContain("主对话任务运行中");

		// Switching to main chat shows the main-chat live turn & history trace normally
		act(() => {
			root.render(<ChatPane issueId={null} store={store} liveLane={lane} />);
		});
		expect(container.querySelector('[data-turn-trace="live"]')).not.toBeNull();
		expect(container.textContent).toContain("echo main-only");

		// Case 2: agent1 switches to running a turn scoped to #I3507
		act(() => {
			lane.push({ actorId: "agent1", turnId: "main-live", kind: "status", text: "completed", meta: { issueId: null }, ts: ts - 200 });
			lane.push({ actorId: "agent1", turnId: "i3507-live", kind: "status", text: "running", meta: { issueId: "I3507" }, ts: ts - 100 });
			lane.push({ actorId: "agent1", turnId: "i3507-live", kind: "tool_start", toolName: "bash", text: "echo issue-3507-only", meta: { issueId: "I3507" }, ts: ts - 50 });
			lane.flushNow();
		});

		// Main chat MUST NOT show #I3507 live steps or a blank running placeholder
		expect(container.querySelector('[data-turn-trace="live"]')).toBeNull();
		expect(container.textContent).not.toContain("echo issue-3507-only");

		// #I3507 shows its own live turn cleanly
		act(() => {
			root.render(<ChatPane selectedIssue={issue3507} issueId="I3507" store={store} liveLane={lane} />);
		});
		expect(container.querySelector('[data-turn-trace="live"]')).not.toBeNull();
		expect(container.textContent).toContain("echo issue-3507-only");
		expect(container.textContent).not.toContain("echo main-only");

		// #I3508 (also assigned to agent1) MUST show zero live turn from #I3507
		act(() => {
			root.render(<ChatPane selectedIssue={issue3508} issueId="I3508" store={store} liveLane={lane} />);
		});
		expect(container.querySelector('[data-turn-trace="live"]')).toBeNull();
		expect(container.textContent).not.toContain("echo issue-3507-only");

		// Case 3: Scoped settleActor("agent1", "completed", "I3508") must NOT close #I3507's active live turn
		act(() => {
			lane.settleActor("agent1", "completed", "I3508");
			root.render(<ChatPane selectedIssue={issue3507} issueId="I3507" store={store} liveLane={lane} />);
		});
		expect(container.querySelector('[data-turn-trace="live"]')).not.toBeNull();
		expect(container.textContent).toContain("echo issue-3507-only");
	});
});
