// @vitest-environment jsdom
import type { BootstrapResponse, WireActor, WireIssueSummary, WireMessage } from "@/core/protocol/types.ts";
import { readDraftAttachments } from "@/core/state/draft-attachments.ts";
import { draftKeyForIssue, draftKeyForThread, readDraft } from "@/core/state/drafts.ts";
import { coldCache } from "@/data/cold-cache.ts";
import { LiveLaneStore } from "@/data/live-lane.ts";
import { SyncStore } from "@/data/sync-store.ts";
import { BranchConversation } from "@/features/chat/BranchConversation.tsx";
import { ChatPane, type ChatSendPayload } from "@/features/chat/ChatPane.tsx";
import { MessageList } from "@/features/chat/MessageList.tsx";
import { ConversationsPage } from "@/features/conversations/ConversationsPage.tsx";
import { SettingsPage } from "@/features/settings/SettingsPage.tsx";
import { InboxRail } from "@/features/workbench/InboxRail.tsx";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushMicrotasks } from "../helpers/dom.ts";
import { makeBootstrap as makeBootstrapBase, makeIssue as makeIssueBase } from "../helpers/fixtures.ts";

const NOW = Date.UTC(2026, 11, 19, 6, 30, 0);

function makeIssue(id: string, title: string, overrides: Partial<WireIssueSummary> = {}): WireIssueSummary {
	return makeIssueBase({
		id,
		title,
		state: "doing",
		priority: 1,
		updatedAt: NOW - 1_000,
		...overrides,
	});
}

function makeBootstrap(overrides: Partial<BootstrapResponse> = {}): BootstrapResponse {
	return makeBootstrapBase({
		epoch: "ep-i3846-i3849",
		seq: 20,
		serverTime: NOW,
		actors: [{ id: "agent1", name: "Leaf Agent", kind: "root", status: "idle", updatedAt: NOW }],
		...overrides,
	});
}

function setTextareaValue(el: HTMLTextAreaElement, value: string): void {
	Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(el, value);
	el.dispatchEvent(new Event("input", { bubbles: true }));
	el.dispatchEvent(new Event("change", { bubbles: true }));
}

function setInputValue(el: HTMLInputElement, value: string): void {
	Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(el, value);
	el.dispatchEvent(new Event("input", { bubbles: true }));
	el.dispatchEvent(new Event("change", { bubbles: true }));
}

describe("Console UX fixes", () => {
	let container: HTMLDivElement;
	let root: Root;

	beforeEach(() => {
		localStorage.clear();
		sessionStorage.clear();
		coldCache.clear();
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(() => {
		act(() => root.unmount());
		container.remove();
		vi.restoreAllMocks();
	});

	it("(1): InboxRail Settings opens /settings directly with zero popover, and SettingsPage exposes direct 资源监控 entry",
		async () => {
		const store = new SyncStore();
		store.hydrate(makeBootstrap());
		const onOpenSettings = vi.fn();
		const onOpenResources = vi.fn();

		// Desktop expanded rail
		act(() => {
			root.render(
				<InboxRail
					selectedIssueId={null}
					onSelectIssue={() => {}}
					onOpenSettings={onOpenSettings}
					store={store}
				/>,
			);
		});
		act(() => container.querySelector<HTMLButtonElement>("[data-rail-settings]")!.click());
		expect(onOpenSettings).toHaveBeenCalledTimes(1);
		expect(document.body.querySelector("[data-settings-popover]")).toBeNull();

		// Desktop collapsed rail
		act(() => {
			root.render(
				<InboxRail
					selectedIssueId={null}
					onSelectIssue={() => {}}
					onOpenSettings={onOpenSettings}
					collapsed
					store={store}
				/>,
			);
		});
		act(() => container.querySelector<HTMLButtonElement>("[data-rail-settings]")!.click());
		expect(onOpenSettings).toHaveBeenCalledTimes(2);
		expect(document.body.querySelector("[data-settings-popover]")).toBeNull();

		// Mobile root header (: Settings/Kanban/Artifacts live in MobileNavBar, not duplicated in mobile inbox header)
		act(() => {
			root.render(
				<InboxRail
					selectedIssueId={null}
					onSelectIssue={() => {}}
					onOpenKanban={() => {}}
					onOpenArtifacts={() => {}}
					onOpenSettings={onOpenSettings}
					onOpenSearch={() => {}}
					mobileRoot
					store={store}
				/>,
			);
		});
		expect(container.querySelector("[data-rail-search]")).not.toBeNull();
		expect(container.querySelector("[data-rail-artifacts], [data-rail-kanban], [data-rail-settings]")).toBeNull();
		expect(document.body.querySelector("[data-settings-popover]")).toBeNull();

		// SettingsPage top bar offers direct 资源监控 entry alongside appearance/font controls
		const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
			const url = String(input);
			if (url.includes("/api/monitor/spend")) {
				return new Response(JSON.stringify({ window: "24h", totalUsd: 0, pools: [], breakdown: [],
					destinations: [] }), { status: 200 });
			}
			return new Response(JSON.stringify({ ok: true, models: [], settings: {} }), { status: 200 });
		}) as unknown as typeof fetch;

		act(() => {
			root.render(<SettingsPage onOpenResources={onOpenResources} fetchImpl={fetchImpl} />);
		});
		const resourcesBtn = container.querySelector<HTMLButtonElement>("[data-open-resources]");
		expect(resourcesBtn).not.toBeNull();
		expect(resourcesBtn?.textContent).toContain("资源监控");
		expect(container.querySelector("[data-settings-appearance-section]")).not.toBeNull();
		act(() => resourcesBtn!.click());
		expect(onOpenResources).toHaveBeenCalledTimes(1);
	});

	it(
		"(2): ConversationsPage hides historical dead rows by default, labels every worker by issue/" +
			"model/status, and BranchConversation renders context card + expanded live steps",
		async () => {
		localStorage.setItem("leaf.chat.treeOpen", "true");
		const store = new SyncStore();
		const lane = new LiveLaneStore();

		const historicalWorkers: WireActor[] = Array.from({ length: 18 }, (_, i) => ({
			id: `agy:del-sim-hist${String(i).padStart(4, "0")}`,
			name: `agy:del-sim-hist${String(i).padStart(4, "0")}`,
			kind: "worker",
			status: "exited",
			parentId: "agent1",
			model: i % 2 === 0 ? "delegate:agy" : "delegate:codex",
			issueId: `I310${i}`,
			updatedAt: NOW - (i + 30) * 3_600_000,
		}));
		const runningWorker: WireActor = {
			id: "agy:del-sim-live",
			name: "agy:del-sim-live",
			kind: "worker",
			status: "running",
			parentId: "agent1",
			model: "delegate:agy",
			issueId: "I3849",
			workDir: "/tmp/example-workspace/worktrees/del-sim-live",
			statusLine: "正在重构对话列表与设置入口",
			meta: { branch: "leaf/del-sim-live" },
			updatedAt: NOW - 5_000,
		};
		const codexWorker: WireActor = {
			id: "del-model-live3846",
			name: "del-model-live3846",
			kind: "worker",
			status: "running",
			parentId: "agent1",
			model: "delegate:codex",
			issueId: "I3846",
			updatedAt: NOW - 10_000,
		};

		store.hydrate(
			makeBootstrap({
				actors: [
					{ id: "agent1", name: "Master", kind: "root", status: "idle", updatedAt: NOW - 2_000 },
					runningWorker,
					codexWorker,
					...historicalWorkers,
				],
				openIssues: [
					makeIssue("I3849", "Console 设置直达与对话页改造"),
					makeIssue("I3846", "主对话仅在用户发言待回复时显示 Thinking"),
				],
			}),
		);

		vi.spyOn(globalThis, "fetch").mockResolvedValue(
			new Response(JSON.stringify({ rounds: [] }), { status: 200, headers: { "content-type": "application/json" } }),
		);

		act(() => {
			lane.push({ actorId: runningWorker.id, turnId: "t-w1", kind: "status", text: "running", ts: NOW - 2_000 });
			lane.push({ actorId: runningWorker.id, turnId: "t-w1", kind: "tool_start", toolName: "read_file",
				text: "InboxRail.tsx", ts: NOW - 1_500 });
			lane.push({ actorId: runningWorker.id, turnId: "t-w1", kind: "tool_end", toolName: "read_file",
				text: "ok", ts: NOW - 1_000 });
			lane.flushNow();
		});

		const onOpenIssue = vi.fn();
		await act(async () => {
			root.render(
				<ConversationsPage
					actorId={runningWorker.id}
					store={store}
					onSelectActor={() => {}}
					onOpenIssue={onOpenIssue}
					renderConversation={(ctx) => (
						<BranchConversation
							actor={ctx.actor}
							issues={ctx.issues}
							onOpenIssue={ctx.onOpenIssue}
							headerLeading={ctx.headerLeading}
							headerTrailing={ctx.headerTrailing}
							store={store}
							liveLane={lane}
						/>
					)}
				/>,
			);
			await Promise.resolve();
			await Promise.resolve();
		});

		// The idle root and 18 exited workers remain available in 全部.
		const rows = [...container.querySelectorAll<HTMLButtonElement>("[data-actor-row]")];
		expect(rows.length).toBe(2);
		expect(container.querySelector("[data-branch-show-all]")).not.toBeNull();

		// Worker rows display linked issue title + engine label, NEVER bare "后台助手"
		const row3849 = container.querySelector<HTMLElement>(`[data-actor-row="${runningWorker.id}"]`)!;
		expect(row3849.textContent).not.toMatch(/I\d+/);
		expect(row3849.textContent).toContain("Console 设置直达与对话页改造");
		expect(row3849.textContent).toContain("Antigravity");
		expect(row3849.textContent).not.toContain("后台助手");

		const row3846 = container.querySelector<HTMLElement>(`[data-actor-row="${codexWorker.id}"]`)!;
		expect(row3846.textContent).not.toMatch(/I\d+/);
		expect(row3846.textContent).toContain("Codex");

		// Search finds historical workers by issue ID, and switching to 全部 shows all 21 actors
		const searchInput = container.querySelector<HTMLInputElement>("[data-branch-search]")!;
		act(() => setInputValue(searchInput, "I3109"));
		expect(container.querySelectorAll("[data-actor-row]")).toHaveLength(1);
		act(() => setInputValue(searchInput, ""));
		act(() => container.querySelector<HTMLButtonElement>('[data-branch-filter="all"]')!.click());
		expect(container.querySelectorAll("[data-actor-row]")).toHaveLength(21);

		// Inside BranchConversation: header + context card + clickable issue card + auto-expanded live steps
		expect(container.querySelector(`[data-branch-title="${runningWorker.id}"]`)?.textContent).toBe("Console 设置直达与对话页改造");
		const ctxCard = container.querySelector<HTMLElement>(`[data-branch-context-card="${runningWorker.id}"]`);
		expect(ctxCard).not.toBeNull();
		expect(ctxCard?.querySelector("[data-branch-task-summary]")?.textContent).toContain("正在重构对话列表与设置入口");
		expect(ctxCard?.querySelector("[data-branch-context-model]")?.textContent).toContain("Antigravity");
		expect(ctxCard?.querySelector("[data-branch-worktree]")?.textContent).toContain("leaf/del-sim-live");
		act(() => ctxCard!.querySelector<HTMLButtonElement>('[data-branch-issue-card="I3849"]')!.click());
		expect(onOpenIssue).toHaveBeenCalledWith("I3849", ["I3849"]);

		// Empty-message live worker auto-expands tool steps so user sees real progress immediately
		const liveTrace = container.querySelector<HTMLElement>('[data-turn-trace="live"]');
		expect(liveTrace).not.toBeNull();
		expect(liveTrace?.getAttribute("data-turn-trace-expanded")).toBe("true");
		expect(liveTrace?.querySelector("[data-turn-trace-steps]")?.textContent).toContain("InboxRail.tsx");
	});

	it(
		"main chat & InboxRail stay quiet during background orchestration, activate only on pending " +
			"Owner input / matching mainInputSeq, and keep published steps frozen during a progress report",
		() => {
		const store = new SyncStore();
		const lane = new LiveLaneStore();
		const baseOwner: WireMessage = {
			id: "inbox:41",
			seq: 1_000_000_041,
			threadId: "main",
			issueId: null,
			role: "user",
			senderId: "user",
			text: "查一下进度",
			createdAt: NOW - 10_000,
			receipt: { deliveredAt: NOW - 10_000, readAt: NOW - 9_000 },
		};
		const baseReply: WireMessage = {
			id: "inbox:42",
			seq: 1_000_000_042,
			threadId: "main",
			issueId: null,
			role: "assistant",
			senderId: "agent1",
			text: "已完成上一轮巡检。",
			createdAt: NOW - 8_000,
			meta: { turnId: "t-old" },
		};
		store.hydrate(
			makeBootstrap({
				actors: [{ id: "agent1", name: "Leaf Agent", kind: "root", status: "running", issueId: null, updatedAt: NOW }],
				recentMessages: [baseOwner, baseReply],
			}),
		);

		// 1) Pure background turn (worker report / timer, NO mainInputSeq) -> both MessageList & InboxRail stay
		// completely quiet!
		act(() => {
			lane.push({ actorId: "agent1", turnId: "t-bg", kind: "status", text: "running", ts: NOW - 2_000 });
			lane.push({ actorId: "agent1", turnId: "t-bg", kind: "tool_start", toolName: "bash",
				text: "ctx ps", ts: NOW - 1_500 });
			lane.flushNow();
			root.render(
				<div>
					<InboxRail selectedIssueId="I3846" onSelectIssue={() => {}} store={store} liveLane={lane} />
					<MessageList messages={store.getRecentMessages()} store={store} liveActorId="agent1"
						liveActorRunning liveLane={lane} />
				</div>,
			);
		});
		expect(container.querySelector("[data-inbox-main-running]")).toBeNull();
		expect(container.querySelector('[data-turn-trace="live"]')).toBeNull();

		// 2) Owner sends seq=43 (already drained) while turn has NO matching mainInputSeq -> STILL quiet!
		const drainedOwner: WireMessage = {
			id: "inbox:43",
			seq: 1_000_000_043,
			threadId: "main",
			issueId: null,
			role: "user",
			senderId: "user",
			text: "帮我合并 PR",
			createdAt: NOW - 1_000,
			receipt: { deliveredAt: NOW - 1_000, readAt: NOW - 900 },
		};
		act(() => {
			store.applyAction({ seq: 50, op: "upsert", entityType: "message", entityId: "inbox:43", payload: drainedOwner });
			root.render(
				<div>
					<InboxRail selectedIssueId="I3846" onSelectIssue={() => {}} store={store} liveLane={lane} />
					<MessageList messages={store.getRecentMessages()} store={store} liveActorId="agent1"
						liveActorRunning liveLane={lane} />
				</div>,
			);
		});
		expect(container.querySelector("[data-inbox-main-running]")).toBeNull();
		expect(container.querySelector('[data-turn-trace="live"]')).toBeNull();

		// 3) Active turn tagged with meta.mainInputSeq=43 (matches composite seq 1_000_000_043!) -> BOTH light up!
		act(() => {
			lane.push({ actorId: "agent1", turnId: "t-bg", kind: "status", text: "completed", ts: NOW - 600 });
			lane.push({ actorId: "agent1", turnId: "t-ans43", kind: "status", text: "running", ts: NOW -
				500, meta: { mainInputSeq: 43 } });
			lane.push({ actorId: "agent1", turnId: "t-ans43", kind: "tool_start", toolName: "bash",
				text: "git merge", ts: NOW - 400, meta: { mainInputSeq: 43 } });
			lane.flushNow();
			root.render(
				<div>
					<InboxRail selectedIssueId="I3846" onSelectIssue={() => {}} store={store} liveLane={lane} />
					<MessageList messages={store.getRecentMessages()} store={store} liveActorId="agent1"
						liveActorRunning liveLane={lane} />
				</div>,
			);
		});
		expect(container.querySelector("[data-inbox-main-running]")).not.toBeNull();
		expect(container.querySelector('[data-turn-trace="live"]')).not.toBeNull();

		// 4) A progress report freezes history while later steps stay live until settlement.
		const answer44: WireMessage = {
			id: "inbox:44",
			seq: 1_000_000_044,
			threadId: "main",
			issueId: null,
			role: "assistant",
			senderId: "agent1",
			text: "已开始合并，结果稍后同步。",
			createdAt: NOW - 200,
			meta: { turnId: "t-ans43", steps: [{ kind: "tool", toolName: "bash", detail: "git merge", ts: NOW - 400 }] },
		};
		act(() => {
			store.applyAction({ seq: 51, op: "upsert", entityType: "message", entityId: "inbox:44", payload: answer44 });
			lane.push({ actorId: "agent1", turnId: "t-ans43", kind: "tool_start", toolName: "bash",
				text: "bg-worker-orchestration-after-reply", ts: NOW, meta: { mainInputSeq: 43 } });
			lane.flushNow();
			root.render(
				<div>
					<InboxRail selectedIssueId="I3846" onSelectIssue={() => {}} store={store} liveLane={lane} />
					<MessageList messages={store.getRecentMessages()} store={store} liveActorId="agent1"
						liveActorRunning liveLane={lane} />
				</div>,
			);
		});
		expect(container.querySelector("[data-inbox-main-running]")).not.toBeNull();
		const tail = container.querySelector('[data-turn-trace="live"]');
		expect(tail).not.toBeNull();
		act(() => tail!.querySelector<HTMLButtonElement>("[data-turn-trace-toggle]")!.click());
		expect(tail?.textContent).toContain("bg-worker-orchestration-after-reply");
		expect(tail?.textContent).not.toContain("git merge");
		const repliedTrace = container.querySelector<HTMLElement>('[data-message-id="inbox:44"] [data-turn-trace="history"]');
		expect(repliedTrace).not.toBeNull();
		act(() => repliedTrace!.querySelector<HTMLButtonElement>("[data-turn-trace-toggle]")!.click());
		expect(repliedTrace?.textContent).toContain("git merge");
		expect(repliedTrace?.textContent).not.toContain("bg-worker-orchestration-after-reply");
		act(() => lane.settleActor("agent1", "completed"));
		expect(container.querySelector("[data-inbox-main-running]")).toBeNull();
		expect(container.querySelector('[data-turn-trace="live"]')).toBeNull();
	});

	it("edited branch drafts retire stale retries and survive a subsequent failure", async () => {
		const store = new SyncStore();
		const lane = new LiveLaneStore();
		const worker: WireActor = { id: "worker-1", name: "代码修复线", kind: "worker", status: "idle", updatedAt: NOW };
		store.hydrate(makeBootstrap({ actors: [worker] }));
		const draftKey = draftKeyForThread("actor:worker-1");

		let postAttempt = 0;
		const postedTexts: string[] = [];
		const fetchStatuses = [500, 200, 500, 500];
		vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
			const url = String(input);
			if (url.includes("/rounds")) return new Response(JSON.stringify({ rounds: [] }), { status: 200 });
			if (url === "/api/say") {
				const parsed = JSON.parse(String(init?.body ?? "{}")) as { text?: string };
				postedTexts.push(parsed.text ?? "");
				const code = fetchStatuses[postAttempt++] ?? 200;
				return new Response(JSON.stringify(code === 200 ? { ok: true } : { error: "server boom" }), { status: code });
			}
			return new Response(JSON.stringify({ ok: true }), { status: 200 });
		});

		act(() => root.render(<BranchConversation actor={worker} store={store} liveLane={lane} />));
		await flushMicrotasks();

		const textarea = container.querySelector<HTMLTextAreaElement>("textarea")!;
		// 1) First send fails (500) -> restores "按原计划继续"
		act(() => setTextareaValue(textarea, "按原计划继续"));
		act(() => container.querySelector<HTMLButtonElement>("[data-chat-send]")!.click());
		await flushMicrotasks();
		expect(textarea.value).toBe("按原计划继续");
		expect(readDraft(draftKey)).toBe("按原计划继续");
		expect(container.querySelector("[data-chat-error-retry]")).not.toBeNull();

		const editAndSend = async (edited: string) => {
			act(() => setTextareaValue(textarea, edited));
			expect(container.querySelector("[data-chat-error-retry]")).toBeNull();
			expect(textarea.value).toBe(edited);
			expect(readDraft(draftKey)).toBe(edited);
			act(() => container.querySelector<HTMLButtonElement>("[data-chat-send]")!.click());
			await flushMicrotasks();
		};
		await editAndSend("暂停，等我确认");
		expect(textarea.value).toBe("");
		await editAndSend("先跑方案 A");
		expect(container.querySelector("[data-chat-error-retry]")).not.toBeNull();
		await editAndSend("改成方案 B");
		expect(textarea.value).toBe("改成方案 B");
		expect(readDraft(draftKey)).toBe("改成方案 B");
		expect(postedTexts).toEqual(["按原计划继续", "暂停，等我确认", "先跑方案 A", "改成方案 B"]);
	});

	it("preserves uploading indicator across thread switch and blocks late upload from polluting next message after send",
		async () => {
		const issueA = makeIssue("I100", "附件上传工单");
		const issueB = makeIssue("I200", "其他工单");
		const store = new SyncStore();
		store.hydrate(makeBootstrap({ openIssues: [issueA, issueB] }));

		const uploadResolvers: Array<(res: Response) => void> = [];
		vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
			const url = String(input);
			if (url === "/api/files") {
				return new Promise<Response>((resolve) => {
					uploadResolvers.push(resolve);
				});
			}
			return Promise.resolve(new Response(JSON.stringify({ ok: true, replies: [] }), { status: 200 }));
		});

		const sentBodies: string[] = [];
		const onSendMessage = async (payload: ChatSendPayload) => {
			sentBodies.push(payload.body);
		};

		// Part A: Start upload on I100 -> switch I100 -> I200 -> I100 -> uploading indicator stays & blocks premature
		// send until ready
		act(() => root.render(<ChatPane store={store} selectedIssue={issueA} issueId="I100" undoWindowMs={0}
			onSendMessage={onSendMessage} />));
		const textarea = container.querySelector<HTMLTextAreaElement>("textarea")!;
		act(() => setTextareaValue(textarea, "检查附件"));

		const fileInput = container.querySelector<HTMLInputElement>("[data-chat-file-input]")!;
		Object.defineProperty(fileInput, "files", { value: [new File(["hello"], "a.txt", {
			type: "text/plain" })], configurable: true });
		act(() => fileInput.dispatchEvent(new Event("change", { bubbles: true })));
		expect(container.textContent).toContain("a.txt");
		expect(container.textContent).toContain("上传中");
		expect(container.querySelector<HTMLButtonElement>("[data-chat-send]")!.disabled).toBe(false);

		// Switch to I200: must not leak a.txt
		act(() => root.render(<ChatPane store={store} selectedIssue={issueB} issueId="I200" undoWindowMs={0}
			onSendMessage={onSendMessage} />));
		expect(container.querySelectorAll("[data-composer-attachment]")).toHaveLength(0);

		// Switching back while upload is still pending keeps a.txt visible & Send stays available
		act(() => root.render(<ChatPane store={store} selectedIssue={issueA} issueId="I100" undoWindowMs={0}
			onSendMessage={onSendMessage} />));
		expect(container.textContent).toContain("a.txt");
		expect(container.textContent).toContain("上传中");
		expect(container.querySelector<HTMLButtonElement>("[data-chat-send]")!.disabled).toBe(false);

		// Upload resolves -> Send enables and sends text + a.txt together
		uploadResolvers.shift()!(new Response(JSON.stringify({ id: "123", url: "/api/files/123",
			name: "a.txt" }), { status: 200 }));
		await flushMicrotasks();
		expect(container.querySelector<HTMLButtonElement>("[data-chat-send]")!.disabled).toBe(false);
		act(() => container.querySelector<HTMLButtonElement>("[data-chat-send]")!.click());
		await flushMicrotasks();
		expect(sentBodies[0]).toBe("检查附件\n\n[a.txt](/api/files/123)");

		// Part B: If an upload from an earlier mount/session is cancelled after remount and resolves LATE after I100
		// has already been sent, it MUST NOT pollute the next message
		const fileInput2 = container.querySelector<HTMLInputElement>("[data-chat-file-input]")!;
		Object.defineProperty(fileInput2, "files", { value: [new File(["late"], "late.txt", {
			type: "text/plain" })], configurable: true });
		act(() => fileInput2.dispatchEvent(new Event("change", { bubbles: true })));
		// Simulate remount (e.g. navigated away to /board and back to I100): in-flight late.txt remains visible and
		// Send stays available for queued delivery until user removes it
		act(() => {
			root.unmount();
			root = createRoot(container);
			root.render(<ChatPane store={store} selectedIssue={issueA} issueId="I100" undoWindowMs={0}
				onSendMessage={onSendMessage} />);
		});
		expect(container.textContent).toContain("late.txt");
		const textarea2 = container.querySelector<HTMLTextAreaElement>("textarea")!;
		act(() => setTextareaValue(textarea2, "先发一条纯文本"));
		expect(container.querySelector<HTMLButtonElement>("[data-chat-send]")!.disabled).toBe(false);
		act(() => container.querySelector<HTMLButtonElement>('button[aria-label="移除附件 late.txt"]')!.click());
		expect(container.querySelector<HTMLButtonElement>("[data-chat-send]")!.disabled).toBe(false);
		act(() => container.querySelector<HTMLButtonElement>("[data-chat-send]")!.click());
		await flushMicrotasks();
		expect(sentBodies[1]).toBe("先发一条纯文本");

		// Now late.txt resolves -> MUST be dropped (stale send generation) and NEVER appear in empty composer or next message
		uploadResolvers.shift()!(new Response(JSON.stringify({ id: "999", url: "/api/files/999",
			name: "late.txt" }), { status: 200 }));
		await flushMicrotasks();
		expect(readDraftAttachments(draftKeyForIssue("I100"))).toEqual([]);
		expect(container.querySelectorAll("[data-composer-attachment]")).toHaveLength(0);

		act(() => setTextareaValue(textarea2, "报告进度"));
		act(() => container.querySelector<HTMLButtonElement>("[data-chat-send]")!.click());
		await flushMicrotasks();
		expect(sentBodies[2]).toBe("报告进度");
	});
});
