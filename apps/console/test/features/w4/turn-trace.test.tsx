// @vitest-environment jsdom
import type { BootstrapResponse, WireActor, WireIssueDetail, WireMessage } from "@/core/protocol/types.ts";
import { scanLiveTurn } from "@/core/state/live-turn.ts";
import { collectIssueArtifactTabs } from "@/core/state/issue-artifacts.ts";
import {
	attachHistoricalTurnTraces,
	extractMessageTurnTrace,
	filterParsedTurnsByIssue,
	getLatestLiveTurnIssueId,
	parseLiveTurns,
	reconcileLiveTurns,
} from "@/core/state/turn-trace.ts";
import { ColdCache } from "@/data/cold-cache.ts";
import { LiveLaneStore } from "@/data/live-lane.ts";
import { SyncStore } from "@/data/sync-store.ts";
import { BranchConversation } from "@/features/chat/BranchConversation.tsx";
import { ChatPane } from "@/features/chat/ChatPane.tsx";
import { IssueDetailPane } from "@/features/issue/IssueDetailPane.tsx";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeBootstrap } from "../../helpers/fixtures.ts";

describe("inline per-turn collapsible thinking/tool traces (no global bar, no sub-actor leak, no steer/interrupt)", () => {
	let container: HTMLDivElement;
	let root: Root;

	beforeEach(() => {
		(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(() => {
		act(() => {
			root.unmount();
		});
		container.remove();
		vi.restoreAllMocks();
	});

	it("keeps inbox turn metadata in sync without retaining tool output or streamed text", () => {
		const events = [
			{ actorId: "agent1", turnId: "old", liveSeq: 1, kind: "thinking", text: "old", ts: 1, meta: { issueId: "I1" } },
			{ actorId: "agent1", turnId: "new", liveSeq: 1, kind: "tool_start", toolName: "read", ts: 2 },
			{ actorId: "agent1", turnId: "new", liveSeq: 1, kind: "status", text: "idle", ts: 3 },
			{ actorId: "agent1", turnId: "new", kind: "tool_stdout", text: "output", ts: 4 },
			{ actorId: "agent1", turnId: "new", kind: "token", text: "reply", ts: 5, meta: { mainInputSeq: 42 } },
			{ actorId: "agent1", turnId: "hidden", kind: "token", text: "internal", ts: 6, meta: { internal: true } },
		] as const;
		const full = parseLiveTurns(events).liveTurn;
		expect(full).toMatchObject({ turnId: "new", issueId: null, mainInputSeq: 42, startedAt: 2, updatedAt: 5, steps: [{ output: "output" }], streamedTokens: "reply" });
		expect(scanLiveTurn(events)).toEqual({ ...full, stepsRevision: undefined, steps: [], latestSummary: null, streamedTokens: "" });
		expect(scanLiveTurn([...events, { actorId: "agent1", kind: "status", text: "idle", ts: 7 }])).toBeNull();
	});

	it("parses multi-turn live events, merges thinking deltas, pairs tool start/stdout/end, and extracts persisted message metadata", () => {
		const t0 = 1_700_000_000_000;
		const parsed = parseLiveTurns([
			{ actorId: "agent1", turnId: "t1", kind: "status", text: "running", ts: t0 },
			{ actorId: "agent1", turnId: "t1", kind: "thinking", text: "先检查", ts: t0 + 100 },
			{ actorId: "agent1", turnId: "t1", kind: "thinking", text: "路由配置", ts: t0 + 200 },
			{ actorId: "agent1", turnId: "t1", kind: "tool_start", toolName: "bash", text: "ls src", meta: { callId: "c1" }, ts: t0 + 300 },
			{ actorId: "agent1", turnId: "t1", kind: "tool_stdout", text: "app/\nui/", meta: { callId: "c1" }, ts: t0 + 400 },
			{ actorId: "agent1", turnId: "t1", kind: "tool_end", toolName: "bash", exitCode: 0, meta: { callId: "c1" }, ts: t0 + 500 },
			{ actorId: "agent1", turnId: "t1", kind: "status", text: "idle", ts: t0 + 600 },
			{ actorId: "agent1", turnId: "t2", kind: "status", text: "running", ts: t0 + 5000 },
			{ actorId: "agent1", turnId: "t2", kind: "thinking", text: "准备运行构建", ts: t0 + 5100 },
			{ actorId: "agent1", turnId: "t2", kind: "tool_start", toolName: "bash", text: "npm run build", meta: { callId: "c2" }, ts: t0 + 5200 },
		]);

		expect(parsed.completedTurns).toHaveLength(1);
		expect(parsed.completedTurns[0]!.turnId).toBe("t1");
		expect(parsed.completedTurns[0]!.live).toBe(false);
		expect(parsed.completedTurns[0]!.steps).toHaveLength(2);
		expect(parsed.completedTurns[0]!.steps[0]!.text).toBe("先检查路由配置");
		expect(parsed.completedTurns[0]!.steps[1]!.output).toContain("app/");
		expect(parsed.completedTurns[0]!.steps[1]!.status).toBe("done");

		expect(parsed.liveTurn).not.toBeNull();
		expect(parsed.liveTurn!.turnId).toBe("t2");
		expect(parsed.liveTurn!.live).toBe(true);
		expect(parsed.liveTurn!.latestSummary).toBe("运行命令 · npm run build");
		expect(parsed.liveTurn!.steps).toHaveLength(2);

		const msgWithMeta: WireMessage = {
			id: "m-hist",
			threadId: "main",
			role: "assistant",
			senderId: "agent1",
			text: "已完成检查。",
			createdAt: t0 + 700,
			meta: {
				thinking: "检查历史依赖图",
				toolCalls: [{ tool: "read_file", input: { path: "package.json" }, ok: true }],
			},
		};
		const metaTrace = extractMessageTurnTrace(msgWithMeta);
		expect(metaTrace).not.toBeNull();
		expect(metaTrace!.steps).toHaveLength(2);
		expect(metaTrace!.steps[0]!.kind).toBe("thinking");
		expect(metaTrace!.steps[1]!.kind).toBe("tool");
		expect(metaTrace!.steps[1]!.text).toContain("read_file: package.json");

		const attached = attachHistoricalTurnTraces([msgWithMeta], parsed.completedTurns);
		expect(attached.byMessageId.has("m-hist")).toBe(true);
		expect(attached.standaloneTraces).toHaveLength(0);
	});

	it("strictly scopes ChatPane to current actor: background running Projects/Workers (runningSubActors) NEVER leak into Master's chat", () => {
		const now = Date.UTC(2026, 11, 10, 12, 0, 0);
		const store = new SyncStore();
		const lane = new LiveLaneStore();
		const bootstrap: BootstrapResponse = makeBootstrap({
			epoch: "ep-isolation",
			serverTime: now,
			actors: [
				{ id: "root", name: "Leaf Agent", kind: "root", status: "idle", updatedAt: now },
				{ id: "proj-leaf", name: "leaf-vnext", kind: "project", status: "running", parentId: "root", updatedAt: now },
				{ id: "worker-9", name: "后台分析 Worker", kind: "worker", status: "running", parentId: "proj-leaf", projectId: "proj-leaf", updatedAt: now },
			],
			recentMessages: [
				{ id: "m1", threadId: "main", role: "user", senderId: "user", text: "主对话测试", createdAt: now - 5000 },
				{ id: "m2", threadId: "main", role: "assistant", senderId: "root", senderName: "Leaf Agent", text: "收到，已在空闲待命。", createdAt: now - 2000 },
			],
		});
		store.hydrate(bootstrap);

		act(() => {
			lane.push({ actorId: "proj-leaf", turnId: "bg-1", kind: "thinking", text: "正在重构 leaf-vnext", ts: now });
			lane.push({ actorId: "worker-9", turnId: "bg-2", kind: "tool_start", toolName: "bash", text: "npm test", ts: now + 100 });
			lane.flushNow();
		});

		act(() => {
			root.render(<ChatPane store={store} liveLane={lane} issueId={null} />);
		});

		// Zero sticky bar, zero live trace, zero sub-actor leak!
		expect(container.querySelector("[data-live-activity-bar]")).toBeNull();
		expect(container.querySelector("[data-system1-live-bar]")).toBeNull();
		expect(container.querySelector("[data-turn-trace]")).toBeNull();
		expect(container.textContent).not.toContain("leaf-vnext");
		expect(container.textContent).not.toContain("后台分析 Worker");
		expect(container.textContent).not.toContain("正在重构 leaf-vnext");
		expect(container.textContent).not.toContain("插话");
		expect(container.textContent).not.toContain("打断");
	});

	it("restores tool steps from feed without a live lane and keeps them through a seen update", () => {
		const store = new SyncStore(), lane = new LiveLaneStore(), now = Date.now();
		store.hydrate(makeBootstrap({ seq: 10, actors: [{ id: "root", name: "Leaf Agent", kind: "root", status: "idle", updatedAt: now }] }));
		const steps = ["read", "post"].map(toolName => ({ kind: "tool", toolName, status: "done", ts: now }));
		store.prependFeedMessages([{ seq: 2, ref: "inbox:2", kind: "report", from: "root", text: "checked", at: now, turnId: "done", durationMs: 2_000, steps }]);
		act(() => { root.render(<ChatPane store={store} liveLane={lane} issueId={null} />); });
		const trace = () => container.querySelector<HTMLElement>('[data-message-id="inbox:2"] [data-turn-trace="history"]');
		expect(trace()?.dataset.turnTraceStepsCount).toBe("2");
		const message = store.messages.get("inbox:2")!;
		expect(message.meta?.turnId).toBe("done");
		const update = (seq: number, turnId: string) => act(() => {
			store.applyAction({ seq, op: "upsert", entityType: "message", entityId: message.id, payload: { ...message, seenAt: now, meta: { turnId } } });
		});
		update(11, "done");
		expect(trace()?.textContent).toContain("已工作 2s · 2 步");
		act(() => { trace()?.querySelector<HTMLButtonElement>("[data-turn-trace-toggle]")?.click(); });
		expect(trace()?.querySelectorAll('[data-turn-trace-step="tool"]')).toHaveLength(2);
		update(12, "different");
		expect(trace()).toBeNull();
	});

	it("preserves per-turn historical thinking/tool traces (from both liveLane turn history and message.meta) alongside a live scrolling turn in ChatPane", () => {
		const now = Date.UTC(2026, 11, 10, 12, 10, 0);
		const store = new SyncStore();
		const lane = new LiveLaneStore();

		store.hydrate(makeBootstrap({
			epoch: "ep-history-recall",
			seq: 20,
			serverTime: now,
			actors: [
				{ id: "root", name: "Leaf Agent", kind: "root", status: "running", updatedAt: now + 5000 },
			],
			recentMessages: [
				{
					id: "m-persisted-user",
					threadId: "main",
					role: "user",
					senderId: "user",
					text: "查一下历史构建配置",
					createdAt: now - 20_000,
				},
				{
					id: "m-persisted-reply",
					threadId: "main",
					role: "assistant",
					senderId: "root",
					senderName: "Leaf Agent",
					text: "已核对 Vite 与 Vitest 配置。",
					createdAt: now - 15_000,
					meta: {
						thinking: "先阅读 vite.config.ts 与 vitest.config.ts",
						steps: [{ kind: "tool", toolName: "read_file", detail: "vite.config.ts", ok: true, ts: now - 16_000 }],
					},
				},
				{
					id: "m-turn1-user",
					threadId: "main",
					role: "user",
					senderId: "user",
					text: "跑一下 lint",
					createdAt: now - 5_000,
				},
				{
					id: "m-turn1-reply",
					threadId: "main",
					role: "assistant",
					senderId: "root",
					senderName: "Leaf Agent",
					text: "Lint 全部通过。",
					createdAt: now + 1_200,
					meta: { turnId: "turn-1" },
				},
				{
					id: "inbox:3",
					seq: 3,
					threadId: "main",
					role: "user",
					senderId: "user",
					text: "跑一下 check:arch",
					createdAt: now + 3_500,
				},
			],
		}));

		act(() => {
			// Turn 1 completed in liveLane
			lane.push({ actorId: "root", turnId: "turn-1", kind: "thinking", text: "准备执行 ESLint 校验", ts: now });
			lane.push({ actorId: "root", turnId: "turn-1", kind: "tool_start", toolName: "bash", text: "npm run lint", ts: now + 300 });
			lane.push({ actorId: "root", turnId: "turn-1", kind: "tool_end", toolName: "bash", exitCode: 0, ts: now + 900 });
			lane.push({ actorId: "root", turnId: "turn-1", kind: "status", text: "idle", ts: now + 1000 });
			// Turn 2 currently live in liveLane answering inbox:3
			lane.push({ actorId: "root", turnId: "turn-2", kind: "status", text: "running", ts: now + 4000, meta: { mainInputSeq: 3 } });
			lane.push({ actorId: "root", turnId: "turn-2", kind: "thinking", text: "正在检查架构门禁", ts: now + 4200, meta: { mainInputSeq: 3 } });
			lane.push({ actorId: "root", turnId: "turn-2", kind: "tool_start", toolName: "bash", text: "npm run check:arch", ts: now + 4500, meta: { mainInputSeq: 3 } });
			lane.flushNow();
		});

		act(() => {
			root.render(<ChatPane store={store} liveLane={lane} issueId={null} />);
		});

		// Zero sticky bar above composer, zero steer/interrupt
		expect(container.querySelector("[data-live-activity-bar]")).toBeNull();
		expect(container.querySelector("[data-composer-shell] [data-turn-trace]")).toBeNull();
		expect(container.querySelector("[data-live-steer]")).toBeNull();
		expect(container.querySelector("[data-live-interrupt]")).toBeNull();

		// 1. Historical turn from persisted message.meta is collapsed by default & expandable
		const persistedRow = container.querySelector<HTMLElement>('[data-message-id="m-persisted-reply"]');
		const persistedTrace = persistedRow?.querySelector<HTMLElement>('[data-turn-trace="history"]');
		expect(persistedTrace).not.toBeNull();
		expect(persistedTrace?.getAttribute("data-turn-trace-expanded")).toBe("false");
		expect(persistedTrace?.querySelector("[data-turn-trace-summary]")?.className).not.toContain("text-shimmer");
		act(() => {
			persistedTrace?.querySelector<HTMLButtonElement>("[data-turn-trace-toggle]")?.click();
		});
		expect(persistedTrace?.getAttribute("data-turn-trace-expanded")).toBe("true");
		expect(persistedTrace?.querySelector("[data-turn-trace-steps]")?.textContent).toContain("vite.config.ts");

		// 2. Historical turn from completed liveLane turn-1 is attached to m-turn1-reply, collapsed by default & expandable
		const turn1Row = container.querySelector<HTMLElement>('[data-message-id="m-turn1-reply"]');
		const turn1Trace = turn1Row?.querySelector<HTMLElement>('[data-turn-trace="history"]');
		expect(turn1Trace).not.toBeNull();
		expect(turn1Trace?.getAttribute("data-turn-trace-expanded")).toBe("false");
		act(() => {
			turn1Trace?.querySelector<HTMLButtonElement>("[data-turn-trace-toggle]")?.click();
		});
		expect(turn1Trace?.getAttribute("data-turn-trace-expanded")).toBe("true");
		expect(turn1Trace?.querySelector("[data-turn-trace-steps]")?.textContent).toContain("准备执行 ESLint 校验");
		expect(turn1Trace?.querySelector("[data-turn-trace-steps]")?.textContent).toContain("运行命令");
		expect(turn1Trace?.querySelector("[data-turn-trace-steps]")?.textContent).toContain("npm run lint");

		// 3. Live turn-2 renders inside VirtualList items with stable row key & expands on click
		const liveTrace = container.querySelector<HTMLElement>('[data-turn-trace="live"]');
		expect(liveTrace).not.toBeNull();
		expect(liveTrace?.getAttribute("data-turn-trace-expanded")).toBe("false");
		expect(liveTrace?.querySelector("[data-turn-trace-summary]")?.className).toContain("text-shimmer");
		expect(liveTrace?.querySelector("[data-turn-trace-summary]")?.textContent).toContain("运行命令 · npm run check:arch");
		act(() => {
			liveTrace?.querySelector<HTMLButtonElement>("[data-turn-trace-toggle]")?.click();
		});
		expect(liveTrace?.getAttribute("data-turn-trace-expanded")).toBe("true");
		expect(liveTrace?.querySelector("[data-turn-trace-steps]")?.textContent).toContain("正在检查架构门禁");
		expect(liveTrace?.querySelector("[data-turn-trace-steps]")?.textContent).toContain("npm run check:arch");
	});

	it("renders BranchConversation historical tool steps and live turn inline in scrolling stream without sticky bar or sibling actor leaks", async () => {
		const now = Date.UTC(2026, 11, 10, 12, 20, 0);
		const store = new SyncStore();
		const lane = new LiveLaneStore();
		const actorA: WireActor = { id: "proj-a", name: "前端重构", kind: "project", status: "idle", updatedAt: now };
		const actorB: WireActor = { id: "proj-b", name: "leaf-vnext", kind: "project", status: "running", updatedAt: now };

		store.hydrate(makeBootstrap({
			epoch: "ep-branch",
			seq: 5,
			serverTime: now,
			actors: [actorA, actorB],
		}));

		const requests: string[] = [];
		vi.spyOn(globalThis, "fetch").mockImplementation(async url => {
			if (String(url).includes("/api/turn-steps?")) {
				requests.push(String(url));
				return Response.json({ steps: [
					{ id: "ba-1", kind: "tool", toolName: "bash", detail: "git status", output: "clean" },
					{ id: "ba-2", kind: "tool", toolName: "read", detail: "other group" },
				] });
			}
			return Response.json({ rounds: [{
				id: 1, stepsRef: "round-a", at: now - 3000,
				trigger: { messages: [{ ref: "bm-1", from: "user", at: now - 3500, text: "检查分支状态" }] },
				actions: [{ ref: "ba-1", kind: "call", gist: "bash: git status", ok: true }],
			}] });
		});

		act(() => {
			// Sibling actor is running — must NEVER leak into actorA's BranchConversation!
			lane.push({ actorId: "proj-b", turnId: "tb-1", kind: "thinking", text: "leaf-vnext 后台任务", ts: now });
			lane.flushNow();
		});

		await act(async () => {
			root.render(<BranchConversation actor={actorA} store={store} liveLane={lane} />);
			await Promise.resolve();
			await Promise.resolve();
		});

		expect(container.querySelector("[data-live-activity-bar]")).toBeNull();
		expect(container.querySelector("[data-composer-shell] [data-turn-trace]")).toBeNull();
		expect(container.querySelector('[data-turn-trace="live"]')).toBeNull();
		expect(container.textContent).not.toContain("leaf-vnext 后台任务");

		// Historical round tool steps render as collapsed inline TurnTraceBlock
		const histTrace = container.querySelector<HTMLElement>('[data-branch-steps] [data-turn-trace="history"]');
		expect(histTrace).not.toBeNull();
		expect(histTrace?.getAttribute("data-turn-trace-expanded")).toBe("false");
		expect(requests).toHaveLength(0);
		await act(async () => histTrace!.querySelector<HTMLButtonElement>("[data-turn-trace-toggle]")!.click());
		expect(requests).toHaveLength(1);
		const params = new URL(requests[0]!, location.href).searchParams;
		expect(params.get("actor")).toBe(actorA.id);
		expect(params.get("ref")).toBe("round-a");
		expect(histTrace?.querySelector("[data-turn-trace-steps]")?.textContent).toContain("git status");
		expect(histTrace?.querySelectorAll("[data-turn-trace-step]")).toHaveLength(1);
		act(() => histTrace!.querySelector<HTMLButtonElement>("[data-turn-trace-step-toggle]")!.click());
		expect(histTrace?.querySelector("[data-turn-trace-output]")?.textContent).toBe("clean");

		// Now actorA itself starts a live turn -> renders inside VirtualList items with shimmer, no steer/interrupt
		act(() => {
			lane.push({ actorId: "proj-a", turnId: "ta-1", kind: "thinking", text: "正在对比改动", ts: now + 1000 });
			lane.flushNow();
		});
		const liveTrace = container.querySelector<HTMLElement>('[data-turn-trace="live"]');
		expect(liveTrace).not.toBeNull();
		expect(liveTrace?.querySelector("[data-turn-trace-summary]")?.className).toContain("text-shimmer");
		expect(liveTrace?.querySelector("[data-turn-trace-summary]")?.textContent).toBe("正在思考…");
		expect(liveTrace?.querySelector("[data-turn-trace-summary]")?.textContent).not.toContain("正在对比改动");
		act(() => {
			liveTrace?.querySelector<HTMLButtonElement>("[data-turn-trace-toggle]")?.click();
		});
		expect(liveTrace?.querySelector("[data-turn-trace-steps]")?.textContent).toContain("正在对比改动");
		expect(container.querySelector("[data-live-steer]")).toBeNull();
		expect(container.querySelector("[data-live-interrupt]")).toBeNull();
	});

	it("renders persisted historical turn traces inside IssueDetailPane replies and never leaks unrelated running actors", async () => {
		const now = Date.UTC(2026, 11, 10, 12, 30, 0);
		const store = new SyncStore();
		const lane = new LiveLaneStore();
		const cache = new ColdCache();

		store.hydrate(makeBootstrap({
			epoch: "ep-issue-hist",
			seq: 5,
			serverTime: now,
			actors: [
				{ id: "agent-issue", name: "验收线", kind: "worker", status: "idle", updatedAt: now },
				{ id: "bg-proj", name: "leaf-vnext", kind: "project", status: "running", updatedAt: now },
			],
			openIssues: [
				{
					id: "I9001",
					title: "历史思考折叠回放验证",
					state: "open",
					priority: 1,
					assigneeId: "agent-issue",
					updatedAt: now,
					hasArtifacts: false,
					artifactCount: 0,
					sources: [],
				},
			],
		}));

		act(() => {
			lane.push({ actorId: "bg-proj", turnId: "bg-t", kind: "thinking", text: "无关项目思考中", ts: now });
			lane.flushNow();
		});

		const detail: WireIssueDetail = {
			id: "I9001",
			title: "历史思考折叠回放验证",
			state: "open",
			priority: 1,
			assigneeId: "agent-issue",
			updatedAt: now,
			hasArtifacts: false,
			artifactCount: 0,
			sources: [],
			body: "验证工单回复的历史思考与工具折叠。",
			replies: [
				{
					id: "r-hist-1",
					threadId: "issue:I9001",
					issueId: "I9001",
					senderId: "agent-issue",
					senderName: "验收线",
					role: "agent",
					text: "已完成全部回归检查。",
					createdAt: now - 1000,
					meta: {
						thinking: "检查每个门禁输出",
						steps: [{ kind: "tool", toolName: "bash", detail: "npm run typecheck", ok: true, ts: now - 1500 }],
					},
				},
			],
		};

		const report = {
			id: "42", seq: 42, kind: "report", sender_id: "agent-issue", target_actor_id: "user", text: "checked", at: now,
			turnId: "api", durationMs: 2_000, steps: ["read", "post"].map(toolName => ({ kind: "tool", toolName, status: "done", ts: now })),
		};
		const fetchImpl: typeof fetch = vi.fn(async () =>
			new Response(JSON.stringify({ ...detail, replies: [...detail.replies!, report] }), { status: 200, headers: { "content-type": "application/json" } }),
		);

		await act(async () => {
			root.render(
				<IssueDetailPane
					issueId="I9001"
					variant="modal"
					store={store}
					liveLane={lane}
					cache={cache}
					fetchImpl={fetchImpl}
				/>,
			);
			await Promise.resolve();
			await Promise.resolve();
		});

		expect(container.querySelector("[data-live-activity-bar]")).toBeNull();
		expect(container.querySelector('[data-turn-trace="live"]')).toBeNull();
		expect(container.textContent).not.toContain("无关项目思考中");
		expect(container.textContent).not.toContain("leaf-vnext");

		const apiTrace = container.querySelector<HTMLElement>('[data-issue-reply="inbox:42"] [data-turn-trace="history"]');
		expect(apiTrace?.textContent).toContain("已工作 2s · 2 步");
		expect(apiTrace?.dataset.turnTraceId).toContain("api");
		const replyEl = container.querySelector<HTMLElement>('[data-issue-reply="r-hist-1"]');
		const histTrace = replyEl?.querySelector<HTMLElement>('[data-turn-trace="history"]');
		expect(histTrace).not.toBeNull();
		expect(histTrace?.getAttribute("data-turn-trace-expanded")).toBe("false");
		act(() => {
			histTrace?.querySelector<HTMLButtonElement>("[data-turn-trace-toggle]")?.click();
		});
		expect(histTrace?.getAttribute("data-turn-trace-expanded")).toBe("true");
		expect(histTrace?.querySelector("[data-turn-trace-steps]")?.textContent).toContain("检查每个门禁输出");
		expect(histTrace?.querySelector("[data-turn-trace-steps]")?.textContent).toContain("npm run typecheck");
	});

	it("finalizes interrupted/blocked turns, ignores internal/worklog tokens, and reconciles stale streaming buffers", () => {
		const t2159 = Date.UTC(2026, 11, 10, 21, 59, 0);
		const t2210 = Date.UTC(2026, 11, 10, 22, 10, 0);

		// 1. interrupted & blocked terminal statuses finalize liveTurn and wipe streamedTokens
		for (const termStatus of ["interrupted", "blocked", "aborted", "cancelled", "stopped", "timeout", "timed_out"]) {
			const res = parseLiveTurns([
				{ actorId: "root", turnId: `t-${termStatus}`, kind: "thinking", text: "准备执行", ts: t2159 },
				{ actorId: "root", turnId: `t-${termStatus}`, kind: "token", text: "半截回复", ts: t2159 + 100 },
				{ actorId: "root", turnId: `t-${termStatus}`, kind: "status", text: termStatus, ts: t2159 + 200 },
			]);
			expect(res.liveTurn).toBeNull();
			expect(res.completedTurns).toHaveLength(1);
			expect(res.completedTurns[0]!.status).toBe(termStatus);
			expect(res.completedTurns[0]!.streamedTokens).toBe("");
		}

		// 2. Defense-in-depth: ignore internal/worklog token events
		const filtered = parseLiveTurns([
			{ actorId: "root", turnId: "t-worklog", kind: "thinking", text: "思考步骤", ts: t2159 },
			{
				actorId: "root",
				turnId: "t-worklog",
				kind: "token",
				text: "已通过 ctx post --to user 回复 Owner",
				meta: { internal: true },
				ts: t2159 + 100,
			},
			{
				actorId: "root",
				turnId: "t-worklog",
				kind: "token",
				text: "内部工作日志",
				meta: { channel: "worklog" },
				ts: t2159 + 150,
			},
		]);
		expect(filtered.liveTurn).not.toBeNull();
		expect(filtered.liveTurn!.streamedTokens).toBe("");
		expect(filtered.liveTurn!.steps).toHaveLength(1);

		// 3. Stale 21:59 unclosed liveTurn cleared by reconcileLiveTurns
		const staleParsed = parseLiveTurns([
			{ actorId: "root", turnId: "t-2159", kind: "thinking", text: "旧轮次思考", ts: t2159 },
			{ actorId: "root", turnId: "t-2159", kind: "token", text: "21:59 的残留回复", ts: t2159 + 500 },
		]);
		expect(staleParsed.liveTurn?.streamedTokens).toBe("21:59 的残留回复");

		// 3a. Cleared on newer 22:10 awaitingReplySince
		const byAwait = reconcileLiveTurns(staleParsed, { awaitingReplySince: t2210 });
		expect(byAwait.liveTurn).toBeNull();
		expect(byAwait.completedTurns).toHaveLength(1);
		expect(byAwait.completedTurns[0]!.streamedTokens).toBe("");
		expect(byAwait.completedTurns[0]!.steps).toHaveLength(1);

		// 3b. Cleared on newer 22:10 user message
		const byNewUser = reconcileLiveTurns(staleParsed, { latestUserMessageTs: t2210 });
		expect(byNewUser.liveTurn).toBeNull();
		expect(byNewUser.completedTurns).toHaveLength(1);

		// 3c. Cleared when actor is idle and durable assistant reply already arrived
		const byIdleDelivered = reconcileLiveTurns(staleParsed, {
			actorRunning: false,
			latestAssistantMessageTs: t2159 + 1000,
		});
		expect(byIdleDelivered.liveTurn).toBeNull();
		expect(byIdleDelivered.completedTurns).toHaveLength(1);

		// 3d. Still kept when actor is actively running with no newer user turn
		const stillRunning = reconcileLiveTurns(staleParsed, {
			actorRunning: true,
			latestAssistantMessageTs: t2159 + 1000,
		});
		expect(stillRunning.liveTurn).not.toBeNull();
		expect(stillRunning.liveTurn!.streamedTokens).toBe("21:59 的残留回复");
	});

	it("ticks a 1s live elapsed stopwatch in TurnTraceBlock instead of staying frozen at 刚刚", () => {
		vi.useFakeTimers();
		const t0 = Date.UTC(2026, 11, 10, 15, 0, 0);
		vi.setSystemTime(t0);
		const store = new SyncStore();
		const lane = new LiveLaneStore();
		store.hydrate(makeBootstrap({
			epoch: "ep-stopwatch",
			seq: 5,
			serverTime: t0,
			actors: [{ id: "root", name: "Leaf Agent", kind: "root", status: "running", updatedAt: t0 }],
			recentMessages: [{ id: "inbox:1", seq: 1, threadId: "main", role: "user", senderId: "user", text: "跑个命令", createdAt: t0 - 1000 }],
		}));

		act(() => {
			lane.push({ actorId: "root", turnId: "t-sw", kind: "status", text: "running", ts: t0, meta: { mainInputSeq: 1 } });
			lane.push({ actorId: "root", turnId: "t-sw", kind: "tool_start", toolName: "run_command", text: "sleep 2 && ls", meta: { callId: "step:2", mainInputSeq: 1 }, ts: t0 + 100 });
			lane.flushNow();
			root.render(<ChatPane store={store} liveLane={lane} issueId={null} />);
		});

		const summaryEl = container.querySelector("[data-turn-trace-summary]");
		expect(summaryEl?.textContent).toContain("运行命令 · sleep 2 && ls");
		// 3-tier timer: <10s omits clock; >=10s displays elapsed clock and ticks every second
		expect(container.querySelector("[data-turn-trace-time]")).toBeNull();

		act(() => {
			vi.advanceTimersByTime(10_000);
		});
		expect(container.querySelector("[data-turn-trace-time]")?.textContent).toBe("10s");

		for (let tick = 0; tick < 5; tick += 1) {
			act(() => {
				vi.advanceTimersByTime(1_000);
			});
		}
		expect(container.querySelector("[data-turn-trace-time]")?.textContent).toBe("15s");

		vi.useRealTimers();
	});

	it("extracts issueId on TurnTrace and strictly isolates main-chat vs per-issue completed/live turns", () => {
		const t0 = Date.UTC(2026, 11, 11, 6, 0, 0);
		const parsed = parseLiveTurns([
			// Legacy untagged main-chat turn -> issueId: null
			{ actorId: "agent1", turnId: "t-main-legacy", kind: "thinking", text: "主对话旧回合", ts: t0 },
			{ actorId: "agent1", turnId: "t-main-legacy", kind: "status", text: "completed", ts: t0 + 100 },
			// Completed #I3507 turn -> issueId: "I3507"
			{ actorId: "agent1", turnId: "t-i3507-done", kind: "status", text: "running", meta: { issueId: "I3507" }, ts: t0 + 200 },
			{ actorId: "agent1", turnId: "t-i3507-done", kind: "tool_start", toolName: "bash", text: "check I3507", meta: { issueId: "I3507" }, ts: t0 + 250 },
			{ actorId: "agent1", turnId: "t-i3507-done", kind: "status", text: "completed", meta: { issueId: "I3507" }, ts: t0 + 300 },
			// Active live turn on #I3507
			{ actorId: "agent1", turnId: "t-i3507-live", kind: "status", text: "running", meta: { issueId: "I3507" }, ts: t0 + 400 },
			{ actorId: "agent1", turnId: "t-i3507-live", kind: "thinking", text: "正在分析 I3507", meta: { issueId: "I3507" }, ts: t0 + 450 },
		]);

		expect(parsed.completedTurns.map((t) => [t.turnId, t.issueId])).toEqual([
			["t-main-legacy", null],
			["t-i3507-done", "I3507"],
		]);
		expect(parsed.liveTurn?.turnId).toBe("t-i3507-live");
		expect(parsed.liveTurn?.issueId).toBe("I3507");

		const mainScoped = filterParsedTurnsByIssue(parsed, null);
		expect(mainScoped.completedTurns.map((t) => t.turnId)).toEqual(["t-main-legacy"]);
		expect(mainScoped.liveTurn).toBeNull();

		const i3507Scoped = filterParsedTurnsByIssue(parsed, "I3507");
		expect(i3507Scoped.completedTurns.map((t) => t.turnId)).toEqual(["t-i3507-done"]);
		expect(i3507Scoped.liveTurn?.turnId).toBe("t-i3507-live");

		const i3508Scoped = filterParsedTurnsByIssue(parsed, "I3508");
		expect(i3508Scoped.completedTurns).toHaveLength(0);
		expect(i3508Scoped.liveTurn).toBeNull();

		// Defense-in-depth inside attachHistoricalTurnTraces
		const attachedIssue = attachHistoricalTurnTraces([], parsed.completedTurns, { activeIssueId: "I3507" });
		expect(attachedIssue.standaloneTraces.map((t) => t.turnId)).toEqual(["t-i3507-done"]);
		const attachedMain = attachHistoricalTurnTraces([], parsed.completedTurns, { activeIssueId: null });
		expect(attachedMain.standaloneTraces.map((t) => t.turnId)).toEqual(["t-main-legacy"]);

		// settleActor must stop at turnId boundary (unclosed t1=I3507 followed by active t2=null)
		const lane = new LiveLaneStore();
		lane.push({ actorId: "agent1", turnId: "t1", kind: "thinking", text: "I3507 unclosed", meta: { issueId: "I3507" }, ts: t0 + 1000 });
		lane.push({ actorId: "agent1", turnId: "t2", kind: "thinking", text: "main active", meta: { issueId: null }, ts: t0 + 1100 });
		lane.flushNow();
		expect(getLatestLiveTurnIssueId(lane.getActorEvents("agent1"))).toBeNull();
		// Settling I3507 must NOT settle t2 (main chat)
		lane.settleActor("agent1", "completed", "I3507");
		expect(parseLiveTurns(lane.getActorEvents("agent1")).liveTurn?.turnId).toBe("t2");
		// Settling null DOES settle t2
		lane.settleActor("agent1", "completed", null);
		expect(parseLiveTurns(lane.getActorEvents("agent1")).liveTurn).toBeNull();

		// collectIssueArtifactTabs strips inline backticks and |alias, deduplicating with server artifactTabs
		const tabs = collectIssueArtifactTabs({
			id: "I3507",
			title: "Test",
			state: "open",
			priority: 1,
			updatedAt: t0,
			hasArtifacts: true,
			artifactCount: 1,
			sources: [],
			artifactTabs: [{ id: "I3507:f1", kind: "md", label: "report.md", path: "/ws/deliver/report.md" }],
			body: "See `![[/ws/deliver/code-example.md]]` and ![[/ws/deliver/report.md|中文报告]] and [[/ws/deliver/plain.md]]",
			replies: [],
			history: [],
		});
		expect(tabs).toHaveLength(1);
		expect(tabs[0]?.path).toBe("/ws/deliver/report.md");
	});
});
