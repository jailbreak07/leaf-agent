// @vitest-environment jsdom
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import type { WireActor, WireMessage } from "@/core/protocol/types.ts";
import { LiveLaneStore } from "@/data/live-lane.ts";
import { ChatPane } from "@/features/chat/ChatPane.tsx";
import { ToastHost } from "@/ui/index.ts";
import { flushMicrotasks, setTextareaValue } from "../helpers/dom.ts";
import { makeIssue, makeStore } from "../helpers/fixtures.ts";
import { createDomHarness, type DomHarness } from "../helpers/render.ts";

describe("Delegated issue worker status and scoped stop", () => {
	let dom: DomHarness;

	beforeEach(() => { dom = createDomHarness(); });

	afterEach(() => { dom.unmount(); vi.useRealTimers(); vi.restoreAllMocks(); });

	const issue = makeIssue({ id: "I4772", assigneeId: "agent1", state: "doing" });

	const updatedAt = Date.now() - 5_000;

	const root: WireActor = { id: "agent1", name: "Master", kind: "root", status: "idle", updatedAt };

	const worker: WireActor = { id: "w1", name: "private-worker-name", kind: "worker", status: "running",
		issueId: issue.id, updatedAt };

	const sibling: WireActor = { ...worker, id: "w2", issueId: "I4773" };

	const stop = () => dom.container.querySelector<HTMLButtonElement>("[data-chat-stop]");

	const workerStatus = () => dom.container.querySelector<HTMLElement>("[data-issue-worker-status]");

	const workerStop = () => dom.container.querySelector<HTMLButtonElement>("[data-issue-worker-stop]");

	const live = () => dom.container.querySelectorAll('[data-turn-trace="live"]');

	it("shows delegated worker status without blocking idle composer, isolates tabs and settles only confirmed workers",
		async () => {
		const store = makeStore({ actors: [root, sibling], openIssues: [issue] });
		const liveLane = new LiveLaneStore();
		const settled = vi.spyOn(liveLane, "settleActor");
		const requests: unknown[] = [];
		const fetchImpl: typeof fetch = async (input, init) => {
			if (!String(input).endsWith("/stop")) return Response.json({});
			requests.push([String(input), JSON.parse(String(init?.body))]);
			return Response.json({ ok: true, agent: root.id, issueId: issue.id, workersOnly: true,
				stoppedCount: 2, stoppedActors: ["w1", "w3"], workers: [
				{ agent: "w1", stopped: true, nodeCancelled: true }, { agent: "w3", stopped: true },
			] });
		};
		dom.render(<><ToastHost /><ChatPane issueId={issue.id} store={store} liveLane={liveLane}
			messages={[]} dockedTabs fetchImpl={fetchImpl} /></>);
		expect(stop()).toBeNull();
		expect(workerStop()).toBeNull();
		const update = (seq: number, actor: WireActor) => act(() => {
			store.applyAction({ seq, ts: Date.now(), entityType: "actor", entityId: actor.id, op: "upsert", payload: actor });
		});
		update(11, worker);
		update(12, { ...worker, id: "w3", issueId: undefined, issue_id: issue.id });
		expect(live()).toHaveLength(0);
		expect(stop()).toBeNull();
		expect(workerStatus()?.textContent).toContain("后台推进中 · 可随时补充");
		expect(dom.container.textContent).not.toContain(worker.name);
		act(() => dom.container.querySelector<HTMLButtonElement>('[data-chat-tab="main"]')!.click());
		expect(stop()).toBeNull();
		expect(workerStop()).toBeNull();
		expect(live()).toHaveLength(0);
		act(() => dom.container.querySelector<HTMLButtonElement>('[data-chat-tab="issue"]')!.click());
		await act(async () => workerStop()!.click());
		expect(requests).toEqual([["/api/agents/agent1/stop", { reason: "owner_stop_worker",
			issueId: issue.id, workersOnly: true }]]);
		expect(settled.mock.calls).toEqual([["w1", "interrupted", issue.id], ["w3", "interrupted", issue.id]]);
		expect(dom.container.textContent).toContain("已停止本工单后台任务");
		expect(workerStop()).toBeNull();
		expect(workerStatus()).toBeNull();
		update(13, { ...worker, status: "killed" });
		update(14, { ...worker, id: "w3", status: "killed" });
		expect(workerStop()).toBeNull();
		expect(workerStatus()).toBeNull();
		expect(live()).toHaveLength(0);
	});

	it("keeps unrelated coordinator steps and queue counts out of the issue and reports a partial stop", async () => {
		const store = makeStore({ actors: [{ ...root, status: "running", runtimeState: { kind: "queued",
			pendingInboxCount: 3, updatedAt } }, worker], openIssues: [issue] });
		const liveLane = new LiveLaneStore();
		liveLane.push({ actorId: root.id, turnId: "other", kind: "tool_start", toolName: "other_issue_tool",
			ts: updatedAt, meta: { issueId: sibling.issueId } });
		liveLane.flushNow();
		const fetchImpl: typeof fetch = async () => Response.json({ ok: true, agent: root.id,
			issueId: issue.id, workersOnly: true, stoppedCount: 0, stoppedActors: [], workers: [
			{ agent: worker.id, stopped: false, error: "socket_closed" },
		] });
		dom.render(<ChatPane issueId={issue.id} store={store} liveLane={liveLane} messages={[]} fetchImpl={fetchImpl} />);
		expect(dom.container.querySelector("[data-chat-runtime-status]")).toBeNull();
		expect(live()).toHaveLength(0);
		expect(stop()).toBeNull();
		expect(workerStatus()).not.toBeNull();
		await act(async () => workerStop()!.click());
		expect(dom.container.textContent).toContain("连接已断开");
		expect(liveLane.getLiveActors()).toContain(root.id);
	});

	it("shows delegated worker status and Stop in the issue chat", async () => {
		const store = makeStore({ actors: [root, worker], openIssues: [issue] });
		const fetchImpl: typeof fetch = async () => Response.json({ ...issue, body: "工作内容", replies: [] });
		dom.render(<ChatPane issueId={issue.id} store={store} messages={[]} fetchImpl={fetchImpl} />);
		await flushMicrotasks();
		expect(live()).toHaveLength(0);
		expect(stop()).toBeNull();
		expect(workerStatus()?.textContent).toContain("后台推进中 · 可随时补充");
		expect(workerStop()).not.toBeNull();
	});

	it("hands local waiting off to the worker strip after a mixed turn and clears it on completion", async () => {
		vi.useFakeTimers();
		const store = makeStore({ actors: [root], openIssues: [issue] });
		const liveLane = new LiveLaneStore();
		const send = vi.fn(async () => {});
		dom.render(<ChatPane issueId={issue.id} store={store} liveLane={liveLane} messages={[]}
			onSendMessage={send} undoWindowMs={0} />);
		act(() => setTextareaValue(dom.container.querySelector("textarea")!, "请继续"));
		await act(async () => dom.container.querySelector<HTMLButtonElement>("[data-chat-send]")!.click());
		expect(send).toHaveBeenCalledOnce();
		const update = (seq: number, actor: WireActor) => store.applyAction({ seq, ts: Date.now(),
			entityType: "actor", entityId: actor.id, op: "upsert", payload: actor });
		act(() => {
			update(11, { ...root, status: "running" });
			liveLane.push({ actorId: root.id, turnId: "mixed", kind: "tool_start", toolName: "unscoped", ts: Date.now() });
			liveLane.flushNow();
		});
		act(() => vi.advanceTimersByTime(11000));
		expect(live()[0]?.getAttribute("data-turn-trace-steps-count")).toBe("0");
		act(() => { update(12, worker); update(13, root); });
		act(() => vi.advanceTimersByTime(250));
		expect(live()).toHaveLength(0);
		expect(stop()).toBeNull();
		expect(workerStatus()?.textContent).toContain("后台推进中 · 可随时补充");
		expect(workerStop()).not.toBeNull();
		act(() => update(14, { ...worker, status: "idle" }));
		act(() => vi.advanceTimersByTime(250));
		expect(live()).toHaveLength(0);
		expect(workerStatus()).toBeNull();
		expect(workerStop()).toBeNull();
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

describe("Fast terminal settlement stop button clearing", () => {
	let dom: DomHarness;

	beforeEach(() => { dom = createDomHarness(); });

	afterEach(() => { dom.unmount(); vi.useRealTimers(); vi.restoreAllMocks(); });

	const T0 = 1_700_000_000_000;

	const rootIdle: WireActor = { id: "agent1", name: "Master", kind: "root", status: "idle", updatedAt: T0 };

	const stopBtn = () => dom.container.querySelector<HTMLButtonElement>("[data-chat-stop]");

	const sendBtn = () => dom.container.querySelector<HTMLButtonElement>("[data-chat-send]");

	async function submitChat(text: string) {
		act(() => setTextareaValue(dom.container.querySelector("textarea")!, text));
		await act(async () => {
			sendBtn()!.click();
			await flushMicrotasks();
		});
	}

	function makeSayFetch(responses: Array<{ seq: number; inboxSeq?: number; issueReplies?: WireMessage[] }>) {
		let idx = 0;
		const postedCmids: string[] = [];
		const fetchImpl: typeof fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			if (url.includes("/say")) {
				const body = init?.body ? JSON.parse(String(init.body)) as { clientMutationId?: string } : {};
				if (body.clientMutationId) postedCmids.push(body.clientMutationId);
				const res = responses[Math.min(idx++, responses.length - 1)]!;
				if (url.includes("/api/issues/")) {
					return Response.json({ ok: true, seq: res.seq, ...(res.inboxSeq !== undefined ? { input: {
						seq: res.inboxSeq, issueId: "I4848" } } : {}) });
				}
				return Response.json({ ok: true, seq: res.seq, ...(res.inboxSeq !== undefined ? {
					inboxSeq: res.inboxSeq, input: `inbox:${res.inboxSeq}` } : {}) });
			}
			if (url.includes("/api/issues/")) return Response.json({ id: "I4848", title: "测试工单",
				state: "doing", priority: 2, updatedAt: T0, body: "", replies: [] });
			return Response.json({ ok: true });
		}) as unknown as typeof fetch;
		return { fetchImpl, postedCmids };
	}

	describe("ChatPane clears stale Stop button on fast terminal settlement or failure", () => {
		it("clears Stop button immediately on fast turn.zero_delivery_guard while actor stays idle", async () => {
			vi.useFakeTimers();
			vi.setSystemTime(T0);
			const store = makeStore({ actors: [rootIdle] });
			const lane = new LiveLaneStore();
			const { fetchImpl, postedCmids } = makeSayFetch([{ seq: 11, inboxSeq: 1 }]);

			dom.render(<ChatPane store={store} liveLane={lane} issueId={null} fetchImpl={fetchImpl} />);
			await submitChat("你好");
			expect(stopBtn()).not.toBeNull();

			act(() => {
				store.applyBatch([
					{
						seq: 11, op: "upsert", entityType: "message", entityId: "inbox:1", clientMutationId: postedCmids[0],
						payload: {
							id: "inbox:1", threadId: "main", issueId: null, role: "user", senderId: "user", senderName: "Owner",
							text: "你好", createdAt: T0, clientMutationId: postedCmids[0],
							receipt: { replyId: "r-1", deliveredAt: T0, wokenAt: T0 + 10, readerId: "agent1", readerName: "Master" },
						},
					},
					{
						seq: 12, op: "upsert", entityType: "message", entityId: "inbox:2",
						payload: {
							id: "inbox:2", threadId: "main", issueId: null, role: "system", kind: "alert", senderId: "alert",
								senderName: "System",
							text: "本轮处理已结束，但回复未能正常发出。系统已自动收尾，无需额外操作。", createdAt: T0 + 50,
							meta: { kind: "alert", event: "turn.zero_delivery_guard" },
						},
					},
				]);
			});

			expect(stopBtn()).toBeNull();
			expect(sendBtn()).not.toBeNull();
		});

		it(
			"clears Stop button immediately on fast processing_failed receipt or turn.retry_exhausted, " +
				"and allows a fresh follow-up send in the same ms",
			async () => {
			vi.useFakeTimers();
			vi.setSystemTime(T0);
			const store = makeStore({ actors: [rootIdle] });
			const lane = new LiveLaneStore();
			const { fetchImpl, postedCmids } = makeSayFetch([{ seq: 11, inboxSeq: 1 }, { seq: 15, inboxSeq: 3 }]);

			dom.render(<ChatPane store={store} liveLane={lane} issueId={null} fetchImpl={fetchImpl} />);
			await submitChat("第一条消息");
			expect(stopBtn()).not.toBeNull();

			// User message receipt turns failed + retry_exhausted alert arrives (even with slight server clock lag)
			act(() => {
				store.applyBatch([
					{
						seq: 11, op: "upsert", entityType: "message", entityId: "inbox:1", clientMutationId: postedCmids[0],
						payload: {
							id: "inbox:1", threadId: "main", issueId: null, role: "user", senderId: "user", senderName: "Owner",
							text: "第一条消息", createdAt: T0 - 2_000, clientMutationId: postedCmids[0],
							receipt: { replyId: "r-1", deliveredAt: T0 - 2_000, failed: true, readerId: "agent1", readerName: "Master" },
						},
					},
					{
						seq: 12, op: "upsert", entityType: "message", entityId: "inbox:2",
						payload: {
							id: "inbox:2", threadId: "main", issueId: null, role: "system", kind: "alert", senderId: "alert",
								senderName: "System",
							text: "命令缺失，本轮处理失败", createdAt: T0 - 1_900,
							meta: { kind: "alert", event: "turn.retry_exhausted" },
						},
					},
				]);
			});

			expect(stopBtn()).toBeNull();
			expect(dom.container.textContent).toContain("处理失败");

			// Sending a fresh follow-up message in the SAME ms must still enter awaiting state (Stop visible)
			await submitChat("重试第二条");
			expect(stopBtn()).not.toBeNull();

			// Only failed receipt (no alert) on the second message also clears Stop immediately
			act(() => {
				store.applyAction({
					seq: 16, op: "upsert", entityType: "message", entityId: "inbox:3", clientMutationId: postedCmids[1],
					payload: {
						id: "inbox:3", threadId: "main", issueId: null, role: "user", senderId: "user", senderName: "Owner",
						text: "重试第二条", createdAt: T0, clientMutationId: postedCmids[1],
						receipt: { replyId: "r-2", deliveredAt: T0, failed: true, readerId: "agent1", readerName: "Master" },
					},
				});
			});
			expect(stopBtn()).toBeNull();
		});

		it("clears Stop button immediately on issue thread turn.zero_delivery_guard or terminal failure alert", async () => {
			vi.useFakeTimers();
			vi.setSystemTime(T0);
			const issue = makeIssue({ id: "I4848", title: "测试工单", state: "doing", assigneeId: "agent1" });
			const store = makeStore({ actors: [rootIdle], openIssues: [issue] });
			const lane = new LiveLaneStore();
			const { fetchImpl } = makeSayFetch([{ seq: 20, inboxSeq: 20 }]);

			dom.render(<ChatPane store={store} liveLane={lane} issueId="I4848" selectedIssue={issue}
				fetchImpl={fetchImpl} undoWindowMs={0} />);
			await submitChat("工单追问");
			expect(stopBtn()).not.toBeNull();

			act(() => {
				store.applyAction({
					seq: 21, op: "upsert", entityType: "message", entityId: "inbox:21",
					payload: {
						id: "inbox:21", threadId: "issue:I4848", issueId: "I4848", role: "system", kind: "alert",
							senderId: "alert", senderName: "System",
						text: "本轮处理已结束，但回复未能正常发出。", createdAt: T0 + 100,
						meta: { kind: "alert", event: "turn.zero_delivery_guard" },
					},
				});
			});
			expect(stopBtn()).toBeNull();
		});

		it("keeps Stop button visible during normal thinking, unrelated hook/cooldown notices, and interrupt-restart handoff",
			async () => {
			vi.useFakeTimers();
			vi.setSystemTime(T0);
			const store = makeStore({ actors: [rootIdle] });
			const lane = new LiveLaneStore();
			const { fetchImpl, postedCmids } = makeSayFetch([{ seq: 11, inboxSeq: 1 }]);

			dom.render(<ChatPane store={store} liveLane={lane} issueId={null} fetchImpl={fetchImpl} />);
			await submitChat("正常思考问题");
			expect(stopBtn()).not.toBeNull();

			// Echoed user message (delivered + woken, not read/failed) + unrelated hook + non-terminal cooldown alert
			act(() => {
				store.applyBatch([
					{
						seq: 11, op: "upsert", entityType: "message", entityId: "inbox:1", clientMutationId: postedCmids[0],
						payload: {
							id: "inbox:1", threadId: "main", issueId: null, role: "user", senderId: "user", senderName: "Owner",
							text: "正常思考问题", createdAt: T0, clientMutationId: postedCmids[0],
							receipt: { replyId: "r-1", deliveredAt: T0, wokenAt: T0 + 20, readerId: "agent1", readerName: "Master" },
						},
					},
					{
						seq: 12, op: "upsert", entityType: "message", entityId: "inbox:2",
						payload: {
							id: "inbox:2", threadId: "main", issueId: null, role: "system", kind: "hook", senderId: "hook",
								senderName: "Hook",
							text: "Hook post-check ok", createdAt: T0 + 50,
						},
					},
					{
						seq: 13, op: "upsert", entityType: "message", entityId: "inbox:3",
						payload: {
							id: "inbox:3", threadId: "main", issueId: null, role: "system", kind: "alert", senderId: "alert",
								senderName: "System",
							text: "WARN: Runtime cooldown", createdAt: T0 + 80,
							meta: { kind: "alert", event: "runner.rate_limit.all_slots_cooldown" },
						},
					},
				]);
			});

			expect(stopBtn()).not.toBeNull();

			// Once normal assistant reply arrives, Stop button clears
			act(() => {
				store.applyAction({
					seq: 14, op: "upsert", entityType: "message", entityId: "inbox:4",
					payload: {
						id: "inbox:4", threadId: "main", issueId: null, role: "assistant", senderId: "agent1", senderName: "Master",
						text: "这是正常回复", createdAt: T0 + 200,
					},
				});
			});
			expect(stopBtn()).toBeNull();
		});

		it("preserves Stop button across running -> idle interrupt-restart handoff even when SyncStore synthesizes readAt",
			async () => {
			vi.useFakeTimers();
			vi.setSystemTime(T0);
			const store = makeStore({ actors: [{ ...rootIdle, status: "running" }] });
			const lane = new LiveLaneStore();
			const { fetchImpl, postedCmids } = makeSayFetch([{ seq: 11, inboxSeq: 1 }]);

			dom.render(<ChatPane store={store} liveLane={lane} issueId={null} fetchImpl={fetchImpl} />);
			await submitChat("插话追问");
			expect(stopBtn()).not.toBeNull();

			act(() => {
				store.applyBatch([
					{
						seq: 11, op: "upsert", entityType: "message", entityId: "inbox:1", clientMutationId: postedCmids[0],
						payload: {
							id: "inbox:1", threadId: "main", issueId: null, role: "user", senderId: "user", senderName: "Owner",
							text: "插话追问", createdAt: T0, clientMutationId: postedCmids[0],
							receipt: { replyId: "r-1", deliveredAt: T0, wokenAt: T0 + 10, readerId: "agent1", readerName: "Master" },
						},
					},
					{ seq: 12, op: "upsert", entityType: "actor", entityId: "agent1", payload: { ...rootIdle,
						status: "idle", updatedAt: T0 + 100 } },
				]);
			});
			// SyncStore synthesized readAt on running->idle, but wasRunningAtSend && !sawRunningAfterIdle keeps handoff alive
			expect(store.messages.get("inbox:1")?.receipt?.readAt).toBeDefined();
			expect(stopBtn()).not.toBeNull();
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

describe("Between-turn issue worker stop via workersOnly", () => {
	let dom: DomHarness;

	beforeEach(() => { dom = createDomHarness(); });

	afterEach(() => { dom.unmount(); vi.restoreAllMocks(); });

	const now = Date.now() - 5_000;

	const issue = makeIssue({ id: "I5119", title: "停止后台任务按钮", assigneeId: "agent1", state: "doing" });

	const rootIdle: WireActor = { id: "agent1", name: "Master", kind: "root", status: "idle", updatedAt: now };

	const workerGap: WireActor = { id: "w-gap", name: "worker-between-turns", kind: "worker",
		status: "running", issueId: issue.id, updatedAt: now };

	const workerSecond: WireActor = { ...workerGap, id: "w-two", name: "worker-second" };

	const workerStatus = () => dom.container.querySelector<HTMLElement>("[data-issue-worker-status]");

	const workerStop = () => dom.container.querySelector<HTMLButtonElement>("[data-issue-worker-stop]");

	const chatStop = () => dom.container.querySelector<HTMLButtonElement>("[data-chat-stop]");

	it(
		"stops a running issue worker between turns via /stop workersOnly instead of /interrupt " +
			"no_active_turn and clears the green dot",
		async () => {
		const store = makeStore({ actors: [rootIdle, workerGap], openIssues: [issue] });
		const liveLane = new LiveLaneStore();
		const settled = vi.spyOn(liveLane, "settleActor");
		const calls: Array<[string, Record<string, unknown>]> = [];
		const fetchImpl: typeof fetch = async (input, init) => {
			const url = String(input);
			const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {};
			calls.push([url, body]);
			// Simulate real gateway /interrupt returning no_active_turn for a worker between turns (original bug)
			if (url.endsWith("/interrupt")) {
				return Response.json({
					ok: true,
					data: { interrupted: false, reason: "no_active_turn" },
					interruptedCount: 0,
					interruptedActors: [],
					descendantCount: 1,
					descendants: [{ agent: workerGap.id, interrupted: false, data: { interrupted: false, reason: "no_active_turn" } }],
				});
			}
			if (url.endsWith("/stop") && body.workersOnly === true) {
				return Response.json({
					ok: true,
					agent: rootIdle.id,
					issueId: issue.id,
					workersOnly: true,
					stoppedCount: 1,
					stoppedActors: [workerGap.id],
					workers: [{ agent: workerGap.id, stopped: true }],
				});
			}
			return Response.json({});
		};

		dom.render(<><ToastHost /><ChatPane issueId={issue.id} store={store} liveLane={liveLane}
			messages={[]} fetchImpl={fetchImpl} /></>);
		expect(workerStatus()?.textContent).toContain("后台推进中 · 可随时补充");
		expect(workerStop()?.textContent?.trim()).toBe("停止本单任务");

		await act(async () => workerStop()!.click());

		expect(calls).toEqual([["/api/agents/agent1/stop", { reason: "owner_stop_worker", issueId: issue.id,
			workersOnly: true }]]);
		expect(settled).toHaveBeenCalledWith(workerGap.id, "interrupted", issue.id);
		expect(dom.container.textContent).toContain("已停止本工单后台任务");
		expect(dom.container.textContent).not.toContain("当前没有运行中的后台任务");
		// Confirmed killed state is reflected immediately so the green dot disappears without waiting for delayed SSE.
		expect(workerStatus()).toBeNull();
		expect(workerStop()).toBeNull();
		expect(store.actors.get(workerGap.id)?.status).toBe("killed");
	});

	it("keeps root live turn intact while stopping only issue workers and reports partial worker stop failures",
		async () => {
		const rootRunning: WireActor = { ...rootIdle, status: "running", issueId: issue.id };
		const store = makeStore({ actors: [rootRunning, workerGap, workerSecond], openIssues: [issue] });
		const liveLane = new LiveLaneStore();
		liveLane.push({ actorId: rootRunning.id, turnId: "root-turn", kind: "tool_start", toolName: "read_file",
			ts: now, meta: { issueId: issue.id } });
		liveLane.flushNow();
		const fetchImpl: typeof fetch = async (input, init) => {
			const url = String(input);
			const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {};
			if (url.endsWith("/stop") && body.workersOnly === true) {
				return Response.json({
					ok: true,
					agent: rootRunning.id,
					issueId: issue.id,
					workersOnly: true,
					stoppedCount: 1,
					stoppedActors: [workerGap.id],
					workers: [
						{ agent: workerGap.id, stopped: true },
						{ agent: workerSecond.id, stopped: false, error: "socket_closed" },
					],
				});
			}
			return Response.json({});
		};

		dom.render(<><ToastHost /><ChatPane issueId={issue.id} store={store} liveLane={liveLane}
			messages={[]} fetchImpl={fetchImpl} /></>);
		expect(chatStop()).not.toBeNull();
		expect(workerStatus()?.textContent).toContain("后台推进中 · 可随时补充");

		await act(async () => workerStop()!.click());

		// Root turn remains alive; w-gap is killed and removed; w-two stays visible with error feedback.
		expect(liveLane.getLiveActors()).toContain(rootRunning.id);
		expect(chatStop()).not.toBeNull();
		expect(store.actors.get(workerGap.id)?.status).toBe("killed");
		expect(store.actors.get(workerSecond.id)?.status).toBe("running");
		expect(workerStatus()?.textContent).toContain("后台推进中 · 可随时补充");
		expect(workerStatus()?.textContent).not.toContain("2 位");
		expect(dom.container.textContent).toContain("连接已断开");
	});

	it("reports no running background workers only when server genuinely has 0 running issue workers", async () => {
		const store = makeStore({ actors: [rootIdle, workerGap], openIssues: [issue] });
		const fetchImpl: typeof fetch = async (input) => {
			if (String(input).endsWith("/stop")) {
				return Response.json({ ok: true, agent: rootIdle.id, issueId: issue.id, workersOnly: true,
					stoppedCount: 0, stoppedActors: [], workers: [] });
			}
			return Response.json({});
		};
		dom.render(<><ToastHost /><ChatPane issueId={issue.id} store={store} messages={[]} fetchImpl={fetchImpl} /></>);
		await act(async () => workerStop()!.click());
		expect(dom.container.textContent).toContain("当前没有运行中的后台任务");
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
