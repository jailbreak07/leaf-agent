// @vitest-environment jsdom
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createRef } from "react";
import type { LiveEvent, WireActor, WireMessage } from "@/core/protocol/types.ts";
import { readingSessions, readView } from "@/core/state/reading-memory.ts";
import { coldCache, ColdCache } from "@/data/cold-cache.ts";
import { LiveLaneStore } from "@/data/live-lane.ts";
import { BranchConversation } from "@/features/chat/BranchConversation.tsx";
import { computeStreamingReplyText } from "@/features/chat/chat-pane-helpers.ts";
import { ChatPane } from "@/features/chat/ChatPane.tsx";
import { MessageList } from "@/features/chat/MessageList.tsx";
import { flush, flushMicrotasks, flushUntil, setTextareaValue } from "../helpers/dom.ts";
import { jsonRes, makeBootstrap, makeIssue, makeStore } from "../helpers/fixtures.ts";
import { createDomHarness, type DomHarness } from "../helpers/render.ts";
import { ArtifactsLibraryPage } from "@/features/artifacts/ArtifactsLibraryPage.tsx";
import { AutopilotControl, AutopilotProvider } from "@/features/workbench/AutopilotControl.tsx";
import { ToastHost } from "@/ui/index.ts";
import { ContextualHint } from "@/ui/ContextualHint.tsx";
import { IssueDetailPane } from "@/features/issue/IssueDetailPane.tsx";
import { attachHistoricalTurnTraces, filterParsedTurnsByIssue, parseLiveTurns, type TurnTrace } from "@/core/state/turn-trace.ts";
import { normalizeIssueReplies } from "@/data/issue-replies.ts";
import { SyncStore } from "@/data/sync-store.ts";
import { createRoot, type Root } from "react-dom/client";

describe("Empty conversation send scroll and live reply signal", () => {
	let dom: DomHarness;

	const jump = () => dom.container.querySelector<HTMLButtonElement>("[data-jump-latest]");

	const actor: WireActor = { id: "worker4828", name: "成员", kind: "worker", status: "running", updatedAt: Date.now() };

	const reply: WireMessage = { id: "answer", threadId: "main", role: "assistant", text: "已经完成",
		createdAt: actor.updatedAt + 1 };

	beforeEach(() => {
		readingSessions.clear();
		localStorage.clear();
		dom = createDomHarness();
		vi.spyOn(globalThis, "fetch").mockImplementation(async () => jsonRes({ rounds: [], replies: [] }));
	});

	afterEach(() => {
		dom.unmount();
		coldCache.clear();
		vi.restoreAllMocks();
	});

	function readAboveTail() {
		const el = dom.container.querySelector<HTMLDivElement>(
			"[data-message-list] .overflow-y-auto, [data-branch-conversation] .scroll-stable")!;
		let top = 720, height = 1120;
		Object.defineProperties(el, {
			clientHeight: { value: 400 }, scrollHeight: { get: () => height },
			scrollTop: { get: () => top, set: (v: number) => { top = Math.min(height - 400, v); } },
		});
		const scroll = (offset: number) => act(() => {
			el.dispatchEvent(new WheelEvent("wheel", { bubbles: true }));
			el.scrollTop = offset;
			el.dispatchEvent(new Event("scroll"));
		});
		scroll(720);
		scroll(280);
		expect(jump()?.textContent).toBe("回到底部");
		return { el, scroll, grow: (px: number) => { height += px; } };
	}

	it.each(["main", "issue:I4828", "branch"])("returns to the tail at send time in %s before acknowledgement",
		async thread => {
		const issueId = thread === "issue:I4828" ? "I4828" : null;
		const store = makeStore({ recentMessages: [{ ...reply, threadId: thread, issueId, createdAt: 1000 }] });
		const lane = new LiveLaneStore();
		if (thread === "branch") {
			lane.push({ actorId: actor.id, turnId: "t1", kind: "tool_start", toolName: "bash", text: "npm test",
				ts: actor.updatedAt });
			lane.flushNow();
			dom.render(<BranchConversation actor={actor} store={store} liveLane={lane} />);
		} else dom.render(<ChatPane store={store} issueId={issueId} liveLane={lane} onSendMessage={async () => {}} />);
		await flush();
		if (thread === "branch") expect(dom.container.querySelector('[data-turn-trace-expanded="true"]')).not.toBeNull();
		const { el, grow } = readAboveTail();
		act(() => setTextareaValue(dom.container.querySelector("textarea")!, "进展如何？"));
		act(() => dom.container.querySelector<HTMLButtonElement>("[data-chat-send]")!.click());
		expect(dom.container.textContent).toContain("进展如何？");
		expect(el.scrollTop).toBe(720);
		expect(jump()).toBeNull();
		await flush();
		if (thread !== "branch") {
			expect(readView(thread)?.chat).toBe("bottom");
			grow(140);
			const payload = { ...reply, id: "next", threadId: thread, issueId, createdAt: Date.now() + 1 };
			act(() => store.applyAction({ seq: 11, op: "upsert", entityType: "message", entityId: payload.id,
				payload, ts: payload.createdAt }));
			expect(el.scrollTop).toBe(860);
			expect(jump()).toBeNull();
		}
	});

	it("keeps the jump button in place until click when an outside hint would expand the composer", async () => {
		const anchor = createRef<HTMLButtonElement>();
		dom.render(<>
			<button type="button" ref={anchor}>Workspace</button>
			<MessageList messages={[reply]} scrollKey="main" />
			<ContextualHint kind="workspace" title="Workspace" anchorRef={anchor} />
			<ContextualHint kind="discovery" />
		</>);
		await flush();
		const { el } = readAboveTail();
		const button = jump()!;
		const hint = () => document.querySelector<HTMLElement>("[data-contextual-hint]")?.dataset.contextualHint;
		expect(hint()).toBe("workspace");
		act(() => { button.dispatchEvent(new MouseEvent("mousedown", { bubbles: true })); });
		expect(hint()).toBe("workspace");
		act(() => button.click());
		expect(el.scrollTop).toBe(720);
		expect(jump()).toBeNull();
		expect(hint()).toBe("discovery");
	});

	it("does not write a reading position for an empty conversation on send", async () => {
		const store = makeStore();
		dom.render(<ChatPane store={store} messages={[]} onSendMessage={async () => {}} />);
		act(() => setTextareaValue(dom.container.querySelector("textarea")!, "开始"));
		act(() => dom.container.querySelector<HTMLButtonElement>("[data-chat-send]")!.click());
		await flush();
		expect(store.getRecentMessages()[0]?.text).toBe("开始");
		expect(readView("main")?.chat).toBeUndefined();
	});

	it("signals a live issue reply even when historical replies are still loading", () => {
		const store = makeStore();
		const key = "issue:I4828";
		const user: WireMessage = { ...reply, threadId: key, id: "question", role: "user", createdAt: 100 };
		const show = (messages: WireMessage[]) => dom.render(
			<MessageList store={store} activeIssueId="I4828" scrollKey={key} messages={messages}
				issueLatestUnreadSeq={12} loadingIssueReplies />,
		);
		show([user]);
		const { el } = readAboveTail();
		show([user, { ...reply, threadId: key, id: "inbox:12", role: "agent" }]);
		expect(jump()?.textContent).toContain("有新回复");
		expect(el.scrollTop).toBe(280);
	});

	it("coalesces a 100-update burst without moving the reader or measuring unchanged rows", () => {
		const store = makeStore();
		const frames: FrameRequestCallback[] = [];
		vi.spyOn(window, "requestAnimationFrame").mockImplementation(fn => frames.push(fn));
		const show = (i: number) => dom.render(<MessageList store={store} scrollKey="main" issueLatestUnreadSeq={i}
			messages={[{ ...reply, text: `revision-${i}` }]} />);
		show(0);
		expect(dom.container.textContent).toContain("revision-0");
		const { el } = readAboveTail();
		const row = el.querySelector<HTMLElement>("[data-row-key]")!;
		const measure = vi.spyOn(row, "getBoundingClientRect");
		const top = el.scrollTop;
		for (let i = 1; i <= 100; i++) show(i);
		expect(dom.container.textContent).toContain("revision-1");
		expect(dom.container.textContent).not.toContain("revision-100");
		act(() => { for (const frame of frames.splice(0)) frame(16); });
		expect(dom.container.textContent).toContain("revision-100");
		expect(el.scrollTop - top).toBe(0);
		expect(el.querySelector("[data-row-key]")).toBe(row);
		expect(measure).not.toHaveBeenCalled();
	});

	it("keeps the reading position and signals only new replies until click or manual return", async () => {
		const store = makeStore();
		const show = (messages: WireMessage[]) => dom.render(<MessageList store={store} scrollKey="main"
			messages={messages} />);
		const user: WireMessage = { ...reply, id: "question", role: "user", createdAt: 100 };
		show([user]);
		const { el, scroll } = readAboveTail();
		const rows = [{ ...reply, id: "older", createdAt: 10 }, user];
		show(rows);
		expect(jump()?.textContent).toBe("回到底部");
		scroll(280);
		const notices: WireMessage[] = [...rows, { ...reply, id: "notice", role: "system", createdAt: 200 },
			{ ...user, id: "echo", createdAt: 300 }];
		show(notices);
		expect(jump()?.textContent).toBe("回到底部");
		const button = jump()!;
		show([...notices, reply]);
		expect(el.scrollTop).toBe(280);
		expect(jump()).toBe(button);
		expect(button.className.split(" ")).toEqual(expect.arrayContaining(["h-8", "rounded-pill", "bg-sig"]));
		expect(button.querySelector("span")?.classList.contains("sr-only")).toBe(false);
		expect(button.getAttribute("aria-label")).not.toBe("回到底部");
		scroll(660); // 60px from the tail, inside the range where the current button should persist.
		expect(jump()?.textContent).toContain("有新回复");
		act(() => jump()!.click());
		expect(el.scrollTop).toBe(720);
		expect(jump()).toBeNull();
		scroll(280);
		show([...notices, reply, { ...reply, id: "same-ms" }]);
		await act(async () => { await new Promise(requestAnimationFrame); });
		expect(jump()?.textContent).toContain("有新回复");
		scroll(720);
		expect(jump()).toBeNull();
		scroll(280);
	});

	it.each(["t1", undefined])("signals the first branch reply after an expanded trace (tool turn ID %s)",
		async turnId => {
		const store = makeStore({ actors: [actor] }), lane = new LiveLaneStore();
		const event = { actorId: actor.id, turnId: "t1", ts: actor.updatedAt, toolName: "bash" };
		lane.push({ ...event, kind: "tool_start", text: "npm test" });
		lane.flushNow();
		dom.render(<BranchConversation actor={actor} store={store} liveLane={lane} />);
		await flush();
		expect(dom.container.querySelector('[data-turn-trace-expanded="true"]')).not.toBeNull();
		const { el } = readAboveTail();
		act(() => { lane.push({ ...event, kind: "tool_end", exitCode: 0 }); lane.flushNow(); });
		expect(jump()?.textContent).toBe("回到底部");
		vi.mocked(fetch).mockImplementation(async () => jsonRes({ rounds: [
			{ at: reply.createdAt, reply: { ref: reply.id, text: reply.text, from: actor.id } },
			{ at: actor.updatedAt, actions: [{ ref: "tool", turnId, gist: "运行测试" }] },
		] }));
		act(() => { lane.push({ ...event, kind: "status", text: "completed", ts: reply.createdAt }); lane.flushNow(); });
		await flushUntil(() => !!dom.container.querySelector("[data-branch-message]"));
		expect(dom.container.textContent).toContain(reply.text);
		expect(el.scrollTop).toBe(280);
		expect(jump()?.textContent).toContain("有新回复");
		act(() => jump()!.click());
		expect(el.scrollTop).toBe(720);
	});

	afterAll(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
		window.localStorage.clear();
		window.sessionStorage.clear();
		window.history.replaceState(null, "", "/");
		document.title = "";
	});
});

describe("Dual stop scope labels and idle coordinator composer", () => {
	let dom: DomHarness;

	beforeEach(() => { dom = createDomHarness(); });

	afterEach(() => { dom.unmount(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

	const now = Date.now() - 5_000;

	const issue = makeIssue({ id: "I101", title: "拍板方案", assigneeId: "agent1", state: "doing" });

	const rootIdle: WireActor = { id: "agent1", name: "Leaf Agent", kind: "root", status: "idle", updatedAt: now };

	const worker1: WireActor = { id: "w1", name: "del-worker-secret", kind: "worker", status: "running",
		issueId: issue.id, updatedAt: now };

	const worker2: WireActor = { ...worker1, id: "w2", name: "del-worker-two" };

	const stubContinuousAutopilot = () => {
		vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
			if (String(input) === "/api/autopilot") return Response.json({ ok: true, mode: "continuous",
				remainingMs: null, autopilotUntil: null });
			return Response.json({ ok: true });
		}));
	};

	it(
		"keeps idle coordinator composer clean, names both stop scopes explicitly, and stops issue workers via status strip",
		async () => {
		stubContinuousAutopilot();
		const store = makeStore({ actors: [rootIdle, worker1], openIssues: [issue] });
		const liveLane = new LiveLaneStore();
		const settled = vi.spyOn(liveLane, "settleActor");
		const sent: string[] = [];
		const stopCalls: unknown[] = [];
		const fetchImpl: typeof fetch = async (input, init) => {
			if (String(input).endsWith("/stop")) {
				stopCalls.push([String(input), JSON.parse(String(init?.body))]);
				return Response.json({ ok: true, agent: rootIdle.id, issueId: issue.id, workersOnly: true,
					stoppedCount: 1, stoppedActors: [worker1.id], workers: [{ agent: worker1.id, stopped: true }] });
			}
			return Response.json({});
		};
		dom.render(
			<AutopilotProvider store={store}>
				<ToastHost />
				<AutopilotControl />
				<ChatPane issueId={issue.id} store={store} liveLane={liveLane} messages={[]} dockedTabs fetchImpl={fetchImpl}
					onSendMessage={async (p) => { sent.push(p.body); }} undoWindowMs={0} />
			</AutopilotProvider>,
		);
		await flushMicrotasks();

		const autopilotStop = dom.container.querySelector<HTMLButtonElement>("[data-autopilot-stop]");
		expect(autopilotStop?.textContent?.trim()).toBe("停止推进");
		expect(dom.container.querySelector('[data-turn-trace="live"]')).toBeNull();
		expect(dom.container.textContent).not.toContain("正在处理中");
		expect(dom.container.querySelector("[data-chat-stop]")).toBeNull();

		const workerStrip = dom.container.querySelector("[data-issue-worker-status]");
		const workerStop = dom.container.querySelector<HTMLButtonElement>("[data-issue-worker-stop]");
		expect(workerStrip?.textContent).toContain("后台推进中 · 可随时补充");
		expect(workerStrip?.textContent).toContain("可随时补充");
		expect(workerStrip?.textContent).not.toContain(worker1.name);
		expect(workerStop?.textContent?.trim()).toBe("停止本单任务");

		// Every visible stop button on screen carries an explicit subject (never bare "停止").
		const bareStopButtons = Array.from(dom.container.querySelectorAll("button")).filter((b) =>
			b.textContent?.trim() === "停止");
		expect(bareStopButtons).toHaveLength(0);

		// Coordinator is idle: user can send a follow-up right away.
		act(() => setTextareaValue(dom.container.querySelector("textarea")!, "先按方案 A 推进"));
		await act(async () => dom.container.querySelector<HTMLButtonElement>("[data-chat-send]")!.click());
		expect(sent).toEqual(["先按方案 A 推进"]);

		// Stopping background workers kills only issue workers via /stop without touching autopilot.
		await act(async () => workerStop!.click());
		expect(stopCalls).toEqual([["/api/agents/agent1/stop", { reason: "owner_stop_worker",
			issueId: issue.id, workersOnly: true }]]);
		expect(settled).toHaveBeenCalledWith(worker1.id, "interrupted", issue.id);
		expect(dom.container.textContent).toContain("已停止本工单后台任务");
		expect(dom.container.querySelector("[data-issue-worker-status]")).toBeNull();
	});

	it("avoids duplicate bare Stop buttons on ArtifactsLibraryPage while root is idle and worker runs", async () => {
		stubContinuousAutopilot();
		const store = makeStore({ actors: [rootIdle, worker1, worker2], openIssues: [issue] });
		const fetchImpl: typeof fetch = async (input) => {
			const url = String(input);
			if (url.startsWith("/api/artifacts")) {
				return Response.json({ items: [{ id: "a1", path: "deliverables/I101/report.md", name: "report.md",
					label: "对比报告", kind: "md", issueId: issue.id, issueTitle: issue.title, issueStatus: "doing",
						projectId: null, updatedAt: now }] });
			}
			return new Response("# Report", { headers: { "content-type": "text/markdown" } });
		};
		dom.render(
			<AutopilotProvider store={store}>
				<AutopilotControl />
				<ArtifactsLibraryPage store={store} cache={new ColdCache()} fetchImpl={fetchImpl}
					selectedPath="deliverables/I101/report.md" selectedIssueId={issue.id}
					onOpenIssue={vi.fn()} />
			</AutopilotProvider>,
		);
		await flushMicrotasks();

		expect(dom.container.querySelector("[data-artifact-open-issue]")).toBeTruthy();
		expect(dom.container.querySelector("[data-autopilot-stop]")?.textContent?.trim()).toBe("停止推进");
		expect(dom.container.querySelector("textarea, [data-chat-stop], [data-issue-worker-stop]")).toBeNull();
		expect(Array.from(dom.container.querySelectorAll("button")).filter((b) => b.textContent?.trim() ===
			"停止")).toHaveLength(0);
	});

	it("labels the composer stop button as 停止回复 when coordinator is actively replying to the issue", async () => {
		stubContinuousAutopilot();
		const rootRunning: WireActor = { ...rootIdle, status: "running", issueId: issue.id };
		const store = makeStore({ actors: [rootRunning], openIssues: [issue] });
		const liveLane = new LiveLaneStore();
		liveLane.push({ actorId: rootRunning.id, turnId: "t1", kind: "tool_start", toolName: "read_file",
			ts: now, meta: { issueId: issue.id } });
		liveLane.flushNow();
		dom.render(
			<AutopilotProvider store={store}>
				<AutopilotControl />
				<ChatPane issueId={issue.id} store={store} liveLane={liveLane} messages={[]} />
			</AutopilotProvider>,
		);
		await flushMicrotasks();

		expect(dom.container.querySelector("[data-autopilot-stop]")?.textContent?.trim()).toBe("停止推进");
		expect(dom.container.querySelector("[data-chat-stop]")?.textContent?.trim()).toBe("停止回复");
		expect(dom.container.querySelector("[data-issue-worker-status]")).toBeNull();
	});

	it("isolates background worker strip across dock tabs and hides it on closed issues", () => {
		const closedIssue = makeIssue({ id: "I102", assigneeId: "agent1", state: "done" });
		const closedWorker: WireActor = { ...worker1, id: "w-closed", issueId: closedIssue.id };
		const store = makeStore({ actors: [rootIdle, worker1, closedWorker], openIssues: [issue, closedIssue] });
		dom.render(<ChatPane issueId={issue.id} store={store} messages={[]} dockedTabs />);
		expect(dom.container.querySelector("[data-issue-worker-status]")).not.toBeNull();

		act(() => dom.container.querySelector<HTMLButtonElement>('[data-chat-tab="main"]')!.click());
		expect(dom.container.querySelector("[data-issue-worker-status]")).toBeNull();

		dom.render(<ChatPane issueId={closedIssue.id} store={store} messages={[]} />);
		expect(dom.container.querySelector("[data-issue-worker-status]")).toBeNull();
	});

	afterAll(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
		window.localStorage.clear();
		window.sessionStorage.clear();
		window.history.replaceState(null, "", "/");
		document.title = "";
	});
});

describe("Scoped actor waiting time in reply window", () => {
	const now = Date.now();

	const issue = makeIssue({ id: "I5092", assigneeId: "agent1", state: "doing" });

	const root: WireActor = { id: "agent1", kind: "root", name: "Leaf Agent", status: "running",
		issueId: issue.id, statusLine: "正在处理中…", updatedAt: now - 376_000 };

	const ask: WireMessage = { id: "inbox:21", seq: 21, issueId: issue.id, threadId: "issue:I5092",
		senderId: "user", role: "user", createdAt: now - 30_000, text: "检查一下" };

	const post: WireMessage = { ...ask, id: "inbox:22", seq: 22, senderId: root.id, role: "assistant",
		createdAt: now - 15_000, text: "收到，已派发执行任务", meta: { turnId: "first" } };

	const followUp = { ...ask, id: "inbox:23", seq: 23, createdAt: now - 12_000, text: "还有一条" };

	let dom: DomHarness, lane: LiveLaneStore;

	const live = () => dom.container.querySelector('[data-turn-trace="live"]');

	function start(turnId: string, ts: number, meta: Record<string, unknown>) {
		act(() => {
			lane.push({ actorId: root.id, turnId, kind: "status", text: "running", ts, meta });
			lane.flushNow();
		});
	}

	beforeEach(() => {
		dom = createDomHarness();
		lane = new LiveLaneStore();
		vi.stubGlobal("fetch", vi.fn(async () => Response.json({})));
	});

	afterEach(() => { dom.unmount(); vi.useRealTimers(); vi.unstubAllGlobals(); });

	it.each([null, issue.id])("limits the live tail to unanswered input in %s, even during the same turn", (issueId) => {
		const store = makeStore({ actors: [root], openIssues: [issue] });
		const render = (...rows: WireMessage[]) => dom.render(<ChatPane store={store} liveLane={lane} issueId={issueId}
			messages={rows.map(m => issueId ? m : { ...m, issueId: null, threadId: "main" })} />);
		start("first", now - 25_000, issueId ? { issueId } : { mainInputSeq: 21 });
		render(ask);
		expect(live()).not.toBeNull();
		render(ask, post);
		expect(live()).toBeNull();
		render(ask, post, followUp);
		expect(live()).toBeNull();
		start("second", now - 11_000, issueId ? { issueId } : { mainInputSeq: 23 });
		expect(live()).not.toBeNull();
		render(ask, post, { ...followUp, receipt: { repliedAt: now } });
		expect(live()).toBeNull();
	});

	it("replaces the sent placeholder before the actor snapshot arrives, then closes on the synced reply", async () => {
		vi.useFakeTimers();
		const idle: WireActor = { ...root, issueId: null, status: "idle" };
		const store = makeStore({ actors: [idle], openIssues: [issue] });
		const fetchImpl = vi.fn(async (input: RequestInfo | URL) => String(input).endsWith(`/issues/${issue.id}/say`)
			? jsonRes({ to: root.id, inboxSeq: ask.seq }) : jsonRes({ replies: [] }));
		dom.render(<ChatPane store={store} issueId={issue.id} liveLane={lane} fetchImpl={fetchImpl} cache={new ColdCache()} />);
		act(() => setTextareaValue(dom.container.querySelector("textarea")!, ask.text));
		act(() => dom.container.querySelector<HTMLButtonElement>("[data-chat-send]")!.click());
		await flushMicrotasks();
		expect(store.getThreadMessages(ask.threadId!)[0]?.meta?.inboxSeq).toBe(ask.seq);
		act(() => vi.advanceTimersByTime(1_100));
		expect(live()?.textContent).toContain("等待回复");
		const meta = { issueId: null, issueIds: [issue.id] };
		start("first", Date.now(), meta);
		act(() => {
			lane.push({ actorId: root.id, turnId: "first", kind: "tool_start", toolName: "bash", ts: Date.now(), meta });
			lane.flushNow();
		});
		expect(live()?.getAttribute("data-turn-trace-steps-count")).toBe("1");
		expect(live()?.textContent).not.toContain("等待回复");
		act(() => store.applyAction({ seq: 51, op: "upsert", entityType: "message", entityId: post.id,
			payload: { ...post, createdAt: Date.now() + 1 } }));
		expect(live()).toBeNull();
	});

	it("projects shared progress only onto consumed questions and retires each issue on its own reply", () => {
		const other = makeIssue({ ...issue, id: "I" + 1 }), unrelated = makeIssue({ ...issue, id: "I" + 2 });
		const store = makeStore({ actors: [{ ...root, issueId: null }], openIssues: [issue, other, unrelated] });
		const render = (issueId: string | null, answered = false) => dom.render(<ChatPane store={store} liveLane={lane} issueId={issueId}
			messages={[{ ...ask, issueId, threadId: issueId ? `issue:${issueId}` : "main" }, ...(answered ? [post] : [])]} />);
		const meta = { issueIds: [issue.id, other.id], issueId: null };
		const frame = { actorId: root.id, turnId: "first", meta };
		start("first", now - 25_000, meta);
		render(issue.id);
		act(() => {
			lane.push({ ...frame, kind: "thinking", text: "Inspect the inputs", ts: now - 24_000 });
			lane.push({ ...frame, kind: "tool_start", toolName: "read_file", text: "index.ts", ts: now - 23_000 });
			lane.flushNow();
		});
		expect(live()?.textContent).not.toContain("等待回复");
		act(() => live()!.querySelector<HTMLButtonElement>("[data-turn-trace-toggle]")!.click());
		expect(live()?.querySelector("[data-turn-trace-thinking-body]")?.textContent).toBe("Inspect the inputs");
		expect(live()?.querySelector('[data-turn-trace-step="tool"]')).not.toBeNull();
		render(issue.id, true);
		act(() => {
			lane.push({ ...frame, kind: "tool_start", toolName: "bash", text: "npm test", ts: now });
			lane.flushNow();
		});
		expect(live()).toBeNull();
		expect(dom.container.querySelector("[data-chat-stop]")).toBeNull();
		render(other.id);
		expect(live()?.getAttribute("data-turn-trace-steps-count")).toBe("3");
		render(unrelated.id);
		expect(live()).toBeNull();
		expect(dom.container.querySelector("[data-chat-stop]")).toBeNull();
		render(null);
		expect(live()).toBeNull();
		act(() => lane.settleActor(root.id, "completed", unrelated.id));
		expect(lane.getOpenTurnId(root.id)).toBe("first");
		act(() => lane.settleActor(root.id, "completed", other.id));
		expect(lane.getOpenTurnId(root.id)).toBeUndefined();
		expect(filterParsedTurnsByIssue(parseLiveTurns(lane.getActorEvents(root.id)), null).completedTurns).toHaveLength(0);
		start("mixed", now - 10_000, { ...meta, mainInputSeq: ask.seq });
		expect(live()).not.toBeNull();
		render(other.id);
		expect(live()).not.toBeNull();
	});

	it("keeps earlier tools and per-destination reply tokens out of a newly joined issue", () => {
		const otherId = "I" + 1;
		const frame = { actorId: root.id, turnId: "joined" };
		const main = { mainInputSeq: 21, issueId: null };
		const joined = { ...main, issueIds: [otherId, issue.id] };
		const events: LiveEvent[] = [
			{ ...frame, kind: "tool_start", toolName: "bash", text: "earlier", ts: now - 90_000, meta: main },
			{ ...frame, kind: "status", text: "running", ts: now - 20_000, meta: joined },
			{ ...frame, kind: "thinking", text: "new work", ts: now - 19_000, meta: joined },
		];
		const parsed = parseLiveTurns(events);
		const scoped = filterParsedTurnsByIssue(parsed, issue.id).liveTurn!;
		expect(scoped.steps.map(step => step.text)).toEqual(["new work"]);
		expect(scoped.startedAt).toBe(now - 20_000);
		expect(filterParsedTurnsByIssue(parsed, null).liveTurn?.steps).toHaveLength(2);
		for (const issueId of [otherId, issue.id, null]) {
			events.push({ ...frame, kind: "token", text: issueId ?? "main", ts: now, meta: { ...joined, channel: "reply", issueId } });
		}
		for (const activeIssueId of [otherId, issue.id, null]) {
			expect(computeStreamingReplyText({ liveEvents: events, activeIssueId, targetActorPaused: false, targetActorRunning: true,
				resolvedIssue: null, visibleMessages: [{ ...ask, issueId: activeIssueId }], awaitingReplySince: null,
				scopedActorRunning: true, targetActorKind: "root" })).toBe(activeIssueId ?? "main");
		}
	});

	it("does not borrow a shared actor's status, elapsed time or stop button for an issue", () => {
		const worker: WireActor = { ...root, kind: "worker", id: "del-private", name: "del-private" };
		const store = makeStore({ actors: [root, worker], openIssues: [issue] });
		const render = (...messages: WireMessage[]) => dom.render(<ChatPane store={store} liveLane={lane}
			issueId={issue.id} messages={messages} />);
		render(ask, post);
		expect(live()).toBeNull();
		expect(dom.container.querySelector("[data-chat-stop]")).toBeNull();
		expect(dom.container.querySelector("[data-issue-worker-status]")?.textContent).toContain("后台推进中 · 可随时补充");
		expect(dom.container.textContent).not.toContain(worker.id);
		render(ask);
		expect(live()).toBeNull();
		start("elsewhere", now - 376_000, { issueId: "I999" });
		expect(live()).toBeNull();
		start("main", now - 376_000, { mainInputSeq: 21 });
		expect(live()).toBeNull();
	});

	it("shows local waiting time, never the age of the root's unrelated task", () => {
		const store = makeStore({ actors: [{ ...root, issueId: null }] });
		start("other", now - 376_000, { issueId: "I999" });
		dom.render(<ChatPane store={store} liveLane={lane} issueId={null} messages={[{ ...ask,
			threadId: "main", issueId: null, receipt: { deliveredAt: ask.createdAt } }]} />);
		expect(live()?.textContent).toContain("等待回复");
		expect(live()?.textContent).not.toContain("6m");
	});

	it("also closes the issue detail tail on a synced issue reply", async () => {
		const store = makeStore({ actors: [root], openIssues: [issue], recentMessages: [ask] });
		// Reconnect may retain tool boundaries without the initial running frame.
		lane.mergeTurnSnapshot([{ actorId: root.id, turnId: "first", kind: "tool_start", toolName: "bash",
			ts: now - 25_000, liveSeq: 7, meta: { issueId: null, issueIds: [issue.id] } }]);
		lane.flushNow();
		dom.render(<IssueDetailPane issueId={issue.id} variant="modal" store={store} liveLane={lane} cache={new ColdCache()}
			fetchImpl={async () => Response.json({ ...issue, body: "详情", replies: [] })} />);
		await flushMicrotasks();
		expect(live()).not.toBeNull();
		act(() => store.applyAction({ seq: 50, op: "upsert", entityType: "message", entityId: post.id, payload: post }));
		expect(live()).toBeNull();
	});

	afterAll(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
		window.localStorage.clear();
		window.sessionStorage.clear();
		window.history.replaceState(null, "", "/");
		document.title = "";
	});
});

describe("Stopped turn trace isolation from subsequent turns", () => {
	const T0 = Date.UTC(2026, 11, 22, 8, 0, 0);

	describe("stopped turn never steals next turn's fast (<2s) untagged reply", () => {
		let container: HTMLDivElement;
		let root: Root;

		beforeEach(() => {
			(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
			container = document.createElement("div");
			document.body.appendChild(container);
			root = createRoot(container);
		});

		afterEach(() => {
			act(() => root.unmount());
			container.remove();
		});

		it("keeps stopped round-1 read_file trace off round-2 reply completed in <2s (394ms/464ms) in MessageList", () => {
			const store = new SyncStore();
			const lane = new LiveLaneStore();
			store.hydrate(makeBootstrap({
				epoch: "ep-i5125",
				seq: 10,
				serverTime: T0 + 6_000,
				actors: [{ id: "root", name: "Leaf Agent", kind: "root", status: "idle", updatedAt: T0 + 5_600 }],
				openIssues: [{
					id: "I5125", title: "工单停止回复回归", state: "open", priority: 1, assigneeId: "root",
					updatedAt: T0 + 5_600, hasArtifacts: false, artifactCount: 0, sources: [],
				}],
			}));

			const u1: WireMessage = { id: "inbox:1", seq: 1, threadId: "issue:I5125", issueId: "I5125",
				role: "user", senderId: "user", text: "读一下 README.md", createdAt: T0 };
			const u2: WireMessage = { id: "inbox:2", seq: 2, threadId: "issue:I5125", issueId: "I5125",
				role: "user", senderId: "user", text: "不要读文件，直接回复 ok", createdAt: T0 + 5_000 };
			// Untagged reply arriving 394ms after turn-2 starts (within 2000ms CLOCK_SKEW_MS)
			const m2: WireMessage = { id: "inbox:3", seq: 3, threadId: "issue:I5125", issueId: "I5125",
				role: "assistant", senderId: "root", senderName: "Leaf Agent", text: "ok，直接回复。", createdAt: T0 + 5_494 };

			act(() => {
				// Turn 1: reads a file, then user clicks Stop -> stopped/interrupted
				lane.push({ actorId: "root", turnId: "turn-1", kind: "status", text: "running", ts: T0 + 100,
					meta: { issueId: "I5125" } });
				lane.push({ actorId: "root", turnId: "turn-1", kind: "tool_start", toolName: "read_file",
					text: "README.md", ts: T0 + 200, meta: { callId: "c1", issueId: "I5125" } });
				lane.push({ actorId: "root", turnId: "turn-1", kind: "tool_end", toolName: "read_file",
					exitCode: 0, ts: T0 + 500, meta: { callId: "c1", issueId: "I5125" } });
				lane.push({ actorId: "root", turnId: "turn-1", kind: "status", text: "stopped", ts: T0 + 800,
					meta: { issueId: "I5125" } });
				// Turn 2: no file read, direct post, completes in 464ms
				lane.push({ actorId: "root", turnId: "turn-2", kind: "status", text: "running", ts: T0 +
					5_100, meta: { issueId: "I5125" } });
				lane.push({ actorId: "root", turnId: "turn-2", kind: "tool_start", toolName: "run_command",
					text: "ctx post --to user --issue I5125 -m ok", ts: T0 + 5_200, meta: { callId: "c2", issueId: "I5125" } });
				lane.push({ actorId: "root", turnId: "turn-2", kind: "tool_end", toolName: "run_command",
					exitCode: 0, ts: T0 + 5_500, meta: { callId: "c2", issueId: "I5125" } });
				lane.push({ actorId: "root", turnId: "turn-2", kind: "status", text: "completed", ts: T0 +
					5_564, meta: { issueId: "I5125" } });
				lane.flushNow();
			});

			const parsed = parseLiveTurns(lane.getActorEvents("root"));
			const attached = attachHistoricalTurnTraces([u1, u2, m2], parsed.completedTurns, { activeIssueId: "I5125" });
			expect(attached.byMessageId.get(m2.id)?.turnId).toBe("turn-2");
			expect(attached.byMessageId.get(m2.id)?.status).toBe("completed");
			expect(attached.standaloneTraces.map((t) => t.turnId)).toEqual(["turn-1"]);

			act(() => {
				root.render(
					<MessageList
						messages={[u1, u2, m2]}
						activeIssueId="I5125"
						store={store}
						liveActorId="root"
						liveActorRunning={false}
						liveLane={lane}
					/>,
				);
			});

			const m2Row = container.querySelector<HTMLElement>('[data-message-id="inbox:3"]');
			expect(m2Row).not.toBeNull();
			const m2Trace = m2Row?.querySelector<HTMLElement>('[data-turn-trace="history"]');
			expect(m2Trace?.getAttribute("data-turn-trace-id")).toBe("turn:turn-2");
			expect(m2Row?.textContent).not.toContain("已停止");
			expect(m2Row?.textContent).not.toContain("README.md");

			// Turn 1 remains standalone chronologically before u2; turn 2 is NOT orphaned above m2
			const allTraces = [...container.querySelectorAll<HTMLElement>('[data-turn-trace="history"]')];
			expect(allTraces.map((el) => el.getAttribute("data-turn-trace-id"))).toEqual(["turn:turn-1", "turn:turn-2"]);
			expect(allTraces[0]?.closest("[data-message-id]")).toBeNull();
			expect(allTraces[1]?.closest('[data-message-id="inbox:3"]')).toBe(m2Row);
		});

		it(
			"never attaches stopped/interrupted/aborted/cancelled turns via time-window fallback even " +
				"when next turn has 0 steps",
			() => {
			for (const stopStatus of ["stopped", "interrupted", "aborted", "cancelled", "canceled", "killed"]) {
				const t1: TurnTrace = {
					id: "turn:t-stop", turnId: "t-stop", issueId: "I5125", live: false, status: stopStatus,
					startedAt: T0 + 100, updatedAt: T0 + 800,
					steps: [{ id: "s1", kind: "tool", toolName: "read_file", text: "read_file: secret.ts",
						status: "done", ts: T0 + 200, endTs: T0 + 500 }],
					latestSummary: "读取文件 · secret.ts", streamedTokens: "",
				};
				const u2: WireMessage = { id: "u2", threadId: "issue:I5125", issueId: "I5125", role: "user",
					text: "直接回答", createdAt: T0 + 1_000 };
				// Even within 500ms of stop and with 0-step turn-2 (no nextTurn in completedTurns)
				const m2: WireMessage = { id: "m2", threadId: "issue:I5125", issueId: "I5125", role: "assistant",
					text: "好的", createdAt: T0 + 1_300 };

				const attached = attachHistoricalTurnTraces([u2, m2], [t1], { activeIssueId: "I5125" });
				expect(attached.byMessageId.get("m2"), `status=${stopStatus}`).toBeUndefined();
				expect(attached.standaloneTraces.map((t) => t.turnId), `status=${stopStatus}`).toEqual(["t-stop"]);
			}
		});

		it("enforces strict next-turn, turn-end, live-turn, and user-message boundaries for non-stopped turns too", () => {
			const silentT1: TurnTrace = {
				id: "turn:t1", turnId: "t1", issueId: "I5125", live: false, status: "completed",
				startedAt: T0 + 100, updatedAt: T0 + 600,
				steps: [{ id: "s1", kind: "tool", toolName: "read_file", text: "read_file: a.ts", status: "done",
					ts: T0 + 200, endTs: T0 + 500 }],
				latestSummary: "读取文件 · a.ts", streamedTokens: "",
			};
			const fastT2: TurnTrace = {
				id: "turn:t2", turnId: "t2", issueId: "I5125", live: false, status: "completed",
				startedAt: T0 + 1_000, updatedAt: T0 + 1_400,
				steps: [{ id: "s2", kind: "tool", toolName: "run_command", text: "ctx post --to user -m hi",
					status: "done", ts: T0 + 1_100, endTs: T0 + 1_350 }],
				latestSummary: "发送回复", streamedTokens: "",
			};
			const m2: WireMessage = { id: "m2", threadId: "issue:I5125", issueId: "I5125", role: "assistant",
				text: "hi", createdAt: T0 + 1_300 };

			// 1. Silent completed T1 must not steal fast T2's reply (<2s after T2 start)
			const res1 = attachHistoricalTurnTraces([m2], [silentT1, fastT2], { activeIssueId: "I5125" });
			expect(res1.byMessageId.get("m2")?.turnId).toBe("t2");
			expect(res1.standaloneTraces.map((t) => t.turnId)).toEqual(["t1"]);

			// 2. While T2 is still live (not in completedTurns), nextTurnStartedAt prevents T1 from stealing m2
			const res2 = attachHistoricalTurnTraces([m2], [silentT1], { activeIssueId: "I5125", nextTurnStartedAt: T0 + 1_000 });
			expect(res2.byMessageId.get("m2")).toBeUndefined();
			expect(res2.standaloneTraces.map((t) => t.turnId)).toEqual(["t1"]);

			// 3. Intervening user message after T1 ended prevents T1 from stealing 0-step T2's reply even within 2s
			const u2: WireMessage = { id: "u2", threadId: "issue:I5125", issueId: "I5125", role: "user",
				text: "继续", createdAt: T0 + 900 };
			const res3 = attachHistoricalTurnTraces([u2, m2], [silentT1], { activeIssueId: "I5125" });
			expect(res3.byMessageId.get("m2")).toBeUndefined();
			expect(res3.standaloneTraces.map((t) => t.turnId)).toEqual(["t1"]);

			// 4. Far-future untagged reply (> turnEnd + CLOCK_SKEW_MS) is never stolen when nextTurn is absent
			const lateM: WireMessage = { id: "m-late", threadId: "issue:I5125", issueId: "I5125",
				role: "assistant", text: "later", createdAt: T0 + 10_000 };
			const res4 = attachHistoricalTurnTraces([lateM], [silentT1], { activeIssueId: "I5125" });
			expect(res4.byMessageId.get("m-late")).toBeUndefined();

			// 5. Exact turnId match still works even for an interrupted turn that actually delivered its own reply
			const stoppedWithExact: TurnTrace = { ...silentT1, status: "interrupted" };
			const exactMsg: WireMessage = { id: "m-exact", threadId: "issue:I5125", issueId: "I5125",
				role: "assistant", text: "已回复", createdAt: T0 + 550, meta: { turnId: "t1" } };
			const res5 = attachHistoricalTurnTraces([exactMsg], [stoppedWithExact], { activeIssueId: "I5125" });
			expect(res5.byMessageId.get("m-exact")?.turnId).toBe("t1");
		});

		it(
			"ignores stale terminal status from a previous stopped turnId in parseLiveTurns and extracts " +
				"payload.turnId in normalizeIssueReplies",
			() => {
			const events: LiveEvent[] = [
				{ actorId: "root", turnId: "turn-1", kind: "tool_start", toolName: "read_file", text: "a.ts",
					ts: T0 + 100, meta: { issueId: "I5125" } },
				{ actorId: "root", turnId: "turn-1", kind: "status", text: "interrupted", ts: T0 + 300,
					meta: { issueId: "I5125" } },
				{ actorId: "root", turnId: "turn-2", kind: "status", text: "running", ts: T0 + 1_000, meta: { issueId: "I5125" } },
				{ actorId: "root", turnId: "turn-2", kind: "thinking", text: "直接回答", ts: T0 + 1_100, meta: { issueId: "I5125" } },
				// Late terminal status from turn-1 must NOT kill turn-2!
				{ actorId: "root", turnId: "turn-1", kind: "status", text: "stopped", ts: T0 + 1_150, meta: { issueId: "I5125" } },
			];
			const parsed = parseLiveTurns(events);
			expect(parsed.completedTurns.map((t) => [t.turnId, t.status])).toEqual([["turn-1", "interrupted"]]);
			expect(parsed.liveTurn?.turnId).toBe("turn-2");
			expect(parsed.liveTurn?.status).toBe("running");

			const replies = normalizeIssueReplies([
				{ id: "42", seq: 42, sender_id: "root", target_actor_id: "user", kind: "report", ref_id: "I5125",
					created_at: T0 + 1_200, payload: { text: "ok", turnId: "turn-2" } },
			], "I5125");
			expect(replies[0]?.meta?.turnId).toBe("turn-2");
		});
	});

	afterAll(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
		window.localStorage.clear();
		window.sessionStorage.clear();
		window.history.replaceState(null, "", "/");
		document.title = "";
	});
});
