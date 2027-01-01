// @vitest-environment jsdom
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LiveEvent, WireActor, WireIssueDetail, WireIssueSummary, WireMessage } from "@/core/protocol/types.ts";
import { hasIssueRedDot } from "@/core/state/issue-classify.ts";
import { buildTurnPresentation, formatTurnHeader } from "@/core/state/turn-presentation.ts";
import { extractMessageTurnTrace, parseLiveTurns, reconcileLiveTurns, type TurnTrace } from "@/core/state/turn-trace.ts";
import { formatProcessDuration } from "@/core/state/turn-presentation.ts";
import { formatToolTarget, humanizeToolName } from "@/core/state/turn-trace-format.ts";
import { ColdCache } from "@/data/cold-cache.ts";
import { normalizeIssueReplies } from "@/data/issue-replies.ts";
import { LiveLaneStore } from "@/data/live-lane.ts";
import { SyncStore } from "@/data/sync-store.ts";
import { applyIssueOwnerStatePatch } from "@/data/sync-store-normalizers.ts";
import { ArtifactsPane } from "@/features/artifacts/ArtifactsPane.tsx";
import { ChatPane } from "@/features/chat/ChatPane.tsx";
import { IssueDetailPane } from "@/features/issue/IssueDetailPane.tsx";
import { IssueRelationsPanel } from "@/features/issue/IssueRelationsPanel.tsx";
import { IssueRepliesSection } from "@/features/issue/IssueRepliesSection.tsx";
import { normalizeIssueDetail } from "@/features/issue/issue-detail-normalizer.ts";
import { InboxRail } from "@/features/workbench/InboxRail.tsx";
import { TurnTraceBlock } from "@/ui/feedback/TurnTraceBlock.tsx";
import { Badge } from "@/ui/index.ts";
import { allStyleRules, findStyleRule, loadConsoleCss, mountStylesheet, topLevelStyleRules } from "../helpers/cssom.ts";
import { flushMicrotasks, setTextareaValue } from "../helpers/dom.ts";
import { jsonRes, makeBootstrap as makeBootstrapBase, makeIssue as makeIssueBase, makeStore as makeStoreBase } from "../helpers/fixtures.ts";
import { createDomHarness, type DomHarness } from "../helpers/render.ts";

const T0 = 1_750_000_000_000;

const makeBootstrap = (actors: WireActor[], openIssues: WireIssueSummary[] = []) =>
	makeBootstrapBase({ epoch: "ep-issue-trace", serverTime: T0, build: "vnext-test", actors, openIssues });

describe("Issue Detail, Header Layout, Replies & Turn Trace Contracts", () => {
	let dom: DomHarness;
	let styleEl: HTMLStyleElement | null = null;

	beforeEach(() => {
		localStorage.clear();
		dom = createDomHarness();
	});

	afterEach(() => {
		dom.unmount();
		styleEl?.remove();
		styleEl = null;
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	it("shares 24 initial relation buttons across groups and expands in order", () => {
		const ids = Array.from({ length: 100 }, (_, i) => "I" + (i + 1));
		const onSelect = vi.fn();
		dom.render(<IssueRelationsPanel dependsOn={ids.slice(0, 10)} blocks={ids.slice(10, 20)}
			childrenIds={ids.slice(20)} onSelectIssue={onSelect} />);
		const rows = () => Array.from(dom.container.querySelectorAll<HTMLElement>("[data-relation-id]"));
		act(() => dom.container.querySelector<HTMLElement>("[data-issue-relations-toggle]")!.click());
		expect(rows().map(r => r.dataset.relationId)).toEqual(ids.slice(0, 24));
		const expand = dom.container.querySelector<HTMLButtonElement>("[data-issue-relations-expand]")!;
		expect(expand.textContent).toBe("展开其余 76 项");
		act(() => expand.click());
		expect(rows().map(r => r.dataset.relationId)).toEqual(ids);
		act(() => rows().at(-1)!.click());
		expect(onSelect).toHaveBeenCalledWith("I100");
	});

	it("mounts the latest 30 replies, exposing history on demand or for an older quote", () => {
		const replies = Array.from({ length: 100 }, (_, i): WireMessage => ({
			id: "reply-" + i, role: "user", threadId: "issue:I1", text: "reply " + i, createdAt: T0 + i,
		}));
		const render = (key: string, highlightedReplyId?: string) => dom.render(
			<IssueRepliesSection key={key} replies={replies} highlightedReplyId={highlightedReplyId}
				attachedTraces={{ byMessageId: new Map(), standaloneTraces: [] }}
				liveActorId={undefined} liveTurn={null} activeArtifactTarget={null} onRefClick={vi.fn()} />);
		const rows = () => dom.container.querySelectorAll<HTMLElement>("[data-issue-reply]");
		render("first");
		expect(rows()).toHaveLength(30);
		expect(rows()[0]!.dataset.issueReply).toBe("reply-70");
		const earlier = dom.container.querySelector<HTMLButtonElement>("[data-issue-replies-load-earlier]")!;
		expect(earlier.textContent).toBe("查看更早 70 条回复");
		act(() => earlier.click());
		expect(rows()).toHaveLength(100);
		render("next");
		expect(rows()).toHaveLength(30);
		render("next", "reply-3");
		expect(rows()[3]!.dataset.quoteHighlighted).toBe("true");
		render("next");
		expect(rows()).toHaveLength(100);
	});

	describe("Issue header & sibling pane non-overlap layout", () => {
		const makeHeaderStore = (openIssues: WireIssueSummary[]) =>
			makeStoreBase({
				epoch: "e-i3671",
				seq: 1,
				serverTime: T0,
				actors: [{ id: "agent1", name: "控制台工作线", kind: "worker", status: "running", updatedAt: T0 }],
				openIssues,
			});

		it("keeps priority badge and review stepper indivisible, visible, and inside wrappable min-w-0 groups", async () => {
			const issues: WireIssueSummary[] = [
				makeIssueBase({ id: "I3650", title: "前置工单 A", status: "doing", state: "open", priority: 2, assigneeId: "user", updatedAt: T0 - 2000 }),
				makeIssueBase({ id: "I3651", title: "前置工单 B", status: "doing", state: "open", priority: 0, assigneeId: "user", updatedAt: T0 - 1000 }),
				makeIssueBase({
					id: "I3652",
					title: "桌面端构建发布验收（四栏窄窗头部不重叠）",
					status: "doing",
					state: "open",
					priority: 1,
					assigneeId: "user",
					updatedAt: T0,
					hasArtifacts: true,
					artifactCount: 1,
					artifactTabs: [{ id: "tab-rel", kind: "html", label: "release.html", path: "deliver/release.html" }],
				}),
			];
			const store = makeHeaderStore(issues);
			const fetchImpl = vi.fn(async () => jsonRes({ ...issues[2], body: "验收说明" })) as unknown as typeof fetch;

			dom.render(
				<IssueDetailPane
					issueId="I3652"
					issueOrder={["I3650", "I3651", "I3652"]}
					onClose={() => {}}
					onSelectIssue={() => {}}
					onOpenArtifacts={() => {}}
					store={store}
					cache={new ColdCache()}
					fetchImpl={fetchImpl}
				/>,
			);
			await flushMicrotasks();

			expect(dom.container.querySelector(".issue-header-container")?.className).toContain("min-w-0");
			const stickyHeader = dom.container.querySelector("[data-issue-sticky-header]");
			expect(stickyHeader?.className).toContain("min-w-0");
			expect(stickyHeader?.className).toContain("h-14");
			expect(stickyHeader?.querySelector('[data-issue-header-id="I3652"]')?.textContent).toContain("I3652");
			expect(dom.container.querySelector(".issue-meta")?.textContent).toContain("P1");
		});

		it("keeps sibling pane headers (ArtifactsPane, ChatHeaderBar, InboxRail) and Badge protected with min-w-0 / shrink-0", async () => {
			const issue = makeIssueBase({
				id: "I3652",
				title: "四栏模式中心与右侧头部回归验证",
				status: "doing",
				state: "open",
				priority: 0,
				assigneeId: "user",
				updatedAt: T0,
				hasArtifacts: true,
				artifactCount: 1,
				artifactTabs: [{ id: "tab-rel", kind: "html", label: "release.html", path: "deliver/release.html" }],
			});
			const store = makeHeaderStore([issue]);

			dom.render(
				<div>
					<InboxRail selectedIssueId="I3652" onSelectIssue={() => {}} onOpenKanban={() => {}} onToggleCollapse={() => {}} store={store} />
					<ArtifactsPane issue={issue} issueId="I3652" tabs={issue.artifactTabs} onToggleDominant={() => {}} onClose={() => {}} store={store} cache={new ColdCache()} />
					<ChatPane store={store} selectedIssue={issue} issueId={issue.id} />
					<Badge data-test-badge="" tone="warn">进行中</Badge>
				</div>,
			);
			await flushMicrotasks();

			expect(dom.container.querySelector("[data-test-badge]")?.className).toContain("shrink-0");
			expect(dom.container.querySelector("[data-test-badge]")?.className).toContain("whitespace-nowrap");
			expect(dom.container.querySelector("[data-artifacts-pane] header")?.className).toContain("min-w-0");
			expect(dom.container.querySelector("[data-artifacts-pane] header")?.className).toContain("w-full");
			expect(dom.container.querySelector("[data-chat-context-bar]")?.className).toContain("min-w-0");
			expect(dom.container.querySelector("[data-chat-context-bar]")?.className).toContain("w-full");
			expect(dom.container.querySelector("[data-inbox-header]")?.className).toContain("sb-head");
		});

		it("declares container-type on .issue-header-container and v4 .issue-document geometry in base.css via CSSOM", () => {
			styleEl = mountStylesheet(loadConsoleCss("base.css"));
			const rules = topLevelStyleRules(styleEl);
			const headerContainer = findStyleRule(rules, ".issue-header-container");
			const issueDoc = findStyleRule(rules, ".issue-document");
			expect(headerContainer?.style.getPropertyValue("container-type")).toBe("inline-size");
			expect(issueDoc?.style.getPropertyValue("max-inline-size")).toBe("796px");
			expect(allStyleRules(styleEl).some((r) => r.selectorText.includes(".cq-label-xs"))).toBe(false);
		});
	});

	describe("Streamed token leak guard & turn-trace formatting", () => {
		it("never renders internal streamedTokens as a live reply body bubble inside IssueDetailPane", async () => {
			const store = new SyncStore();
			const lane = new LiveLaneStore();
			const issue = makeIssueBase({ id: "I3674", title: "杜绝内部旁白泄露到工单详情流式预览", state: "open", priority: 0, assigneeId: "root", updatedAt: T0 });
			store.hydrate(makeBootstrap([{ id: "root", name: "Leaf Agent", kind: "root", status: "running", updatedAt: T0 }], [issue]));

			act(() => {
				lane.push({ actorId: "root", turnId: "t-i3674", kind: "status", text: "running", meta: { issueId: "I3674" }, ts: T0 });
				lane.push({ actorId: "root", turnId: "t-i3674", kind: "thinking", text: "Let me inspect IssueDetailPane.tsx for any streamedTokens leak.", meta: { issueId: "I3674" }, ts: T0 + 100 });
				lane.push({ actorId: "root", turnId: "t-i3674", kind: "token", text: "Leaked untagged internal narration that must never render in IssueDetailPane.", meta: { issueId: "I3674" }, ts: T0 + 200 });
				lane.push({ actorId: "root", turnId: "t-i3674", kind: "token", text: "Tagged internal worklog narration.", meta: { issueId: "I3674", internal: true, channel: "worklog" }, ts: T0 + 250 });
				lane.flushNow();
			});

			const detail: WireIssueDetail = { ...issue, body: "验证 IssueDetailPane 不会把 streamedTokens 渲染为回复气泡。", replies: [{ id: "inbox:21", senderId: "user", role: "user", threadId: "issue:I3674", issueId: issue.id, text: "请检查", createdAt: T0 - 1000 }] };
			const fetchImpl = vi.fn(async () => jsonRes(detail)) as unknown as typeof fetch;

			dom.render(<IssueDetailPane issueId="I3674" variant="modal" store={store} liveLane={lane} cache={new ColdCache()} fetchImpl={fetchImpl} />);
			await flushMicrotasks();

			const liveTrace = dom.container.querySelector('[data-turn-trace="live"]');
			expect(liveTrace).not.toBeNull();
			expect(["正在思考…", "思考中…"]).toContain(liveTrace?.querySelector("[data-turn-trace-summary]")?.textContent);
			expect(dom.container.querySelector("[data-streaming-preview]")).toBeNull();
			expect(dom.container.textContent).not.toContain("正在回复");
			expect(dom.container.textContent).not.toContain("Leaked untagged internal narration");
			expect(dom.container.textContent).not.toContain("Tagged internal worklog narration");
			expect(dom.container.textContent).not.toContain("Let me inspect IssueDetailPane.tsx");
		});

		it("sets turn.latestSummary to '正在思考…' at the data source in parseLiveTurns instead of '思考: <raw>'", () => {
			const parsedThinking = parseLiveTurns([
				{ actorId: "root", turnId: "t-think", kind: "status", text: "running", ts: T0 },
				{ actorId: "root", turnId: "t-think", kind: "thinking", text: "First I should check packages/runner/src/boundary-client.ts\nThen check sync-and-sse.ts", ts: T0 + 100 },
			]);
			expect(parsedThinking.liveTurn?.latestSummary).toBe("正在思考…");
			expect(parsedThinking.liveTurn?.latestSummary).not.toContain("思考:");
			expect(parsedThinking.liveTurn?.latestSummary).not.toContain("sync-and-sse");

			const parsedToolThenThink = parseLiveTurns([
				{ actorId: "root", turnId: "t-mixed", kind: "thinking", text: "Secret chain of thought", ts: T0 },
				{ actorId: "root", turnId: "t-mixed", kind: "tool_start", toolName: "read_file", text: "packages/runner/src/boundary-client.ts", ts: T0 + 100 },
				{ actorId: "root", turnId: "t-mixed", kind: "tool_end", toolName: "read_file", exitCode: 0, ts: T0 + 200 },
				{ actorId: "root", turnId: "t-mixed", kind: "thinking", text: "Now verify gateway ring buffer behavior", ts: T0 + 300 },
			]);
			expect(parsedToolThenThink.liveTurn?.latestSummary).toBe("正在思考…");
			expect(parsedToolThenThink.liveTurn?.latestSummary).not.toContain("思考:");
			expect(parsedToolThenThink.liveTurn?.latestSummary).not.toContain("gateway ring buffer");
		});

		it("humanizes tool verbs, prioritizes step.summary > last-2 path > command head, and formats compact durations", () => {
			expect(humanizeToolName("run_command")).toBe("运行命令");
			expect(humanizeToolName("read_file")).toBe("读取文件");
			expect(humanizeToolName("edit_file")).toBe("编辑文件");
			expect(humanizeToolName("write_file")).toBe("编辑文件");
			expect(humanizeToolName("grep_search")).toBe("搜索");
			expect(humanizeToolName("search_web")).toBe("网页搜索");
			expect(humanizeToolName("invoke_subagent")).toBe("调用子代理");

			expect(
				formatToolTarget({ toolName: "run_command", summary: "Run unit test suite", detail: "NODE_PATH=/srv/foo node --test packages/runner/test/*.test.ts", text: "run_command: NODE_PATH=/srv/foo" }),
			).toBe("Run unit test suite");
			expect(
				formatToolTarget({ toolName: "read_file", detail: "/workspace/leaf-agent/apps/console/src/ui/feedback/TurnTraceBlock.tsx", text: "read_file: /workspace/leaf-agent/apps/console/src/ui/feedback/TurnTraceBlock.tsx" }),
			).toBe("feedback/TurnTraceBlock.tsx");

			expect(formatProcessDuration(0)).toBeNull();
			expect(formatProcessDuration(400)).toBe("0.4s");
			expect(formatProcessDuration(3_200)).toBe("3.2s");
			expect(formatProcessDuration(65_000)).toBe("1m 05s");
		});

		it("builds Level 0 history headings with total duration when available and falls back cleanly on legacy turns", () => {
			const timedTrace: TurnTrace = {
				id: "t-timed",
				issueId: null,
				live: false,
				status: "completed",
				startedAt: T0,
				updatedAt: T0 + 14_000,
				latestSummary: null,
				streamedTokens: "",
				steps: [
					{ id: "th1", kind: "thinking", text: "分析根因", status: "done", ts: T0, endTs: T0 + 4_000 },
					{ id: "tl1", kind: "tool", toolName: "bash", text: "bash: ls", status: "done", ts: T0 + 4_000, endTs: T0 + 8_000 },
					{ id: "tl2", kind: "tool", toolName: "read_file", text: "read_file: a.ts", status: "error", ts: T0 + 8_000, endTs: T0 + 14_000 },
				],
			};
			expect(formatTurnHeader(buildTurnPresentation({ rowKey: "t-timed", scopeKey: "main", trace: timedTrace, hasAnswer: true }), T0 + 20_000)).toMatchObject({
				text: "已工作 14s · 3 步",
				tone: "normal",
			});

			const toolOnlyTimed: TurnTrace = {
				...timedTrace,
				updatedAt: T0 + 12_000,
				steps: [{ id: "tl1", kind: "tool", toolName: "bash", text: "bash: ls", status: "done", ts: T0, endTs: T0 + 12_000 }],
			};
			expect(formatTurnHeader(buildTurnPresentation({ rowKey: "t-tool", scopeKey: "main", trace: toolOnlyTimed, hasAnswer: true }), T0 + 20_000).text).toBe("已工作 12s · 1 步");

			const legacyUntimed: TurnTrace = {
				...timedTrace,
				updatedAt: T0,
				steps: [
					{ id: "th1", kind: "thinking", text: "旧消息思考", status: "done", ts: T0 },
					{ id: "tl1", kind: "tool", toolName: "bash", text: "bash: ls", status: "done", ts: T0 },
				],
			};
			expect(formatTurnHeader(buildTurnPresentation({ rowKey: "t-legacy", scopeKey: "main", trace: legacyUntimed, hasAnswer: true }), T0 + 20_000).text).toBe("2 步");
		});

		it("parses meta.summary and meta.endTs in both live events and persisted WireMessage.meta.steps", () => {
			const liveEvents: LiveEvent[] = [
				{ actorId: "root", turnId: "t-sum", kind: "tool_start", toolName: "run_command", text: "git status --short --branch", meta: { callId: "c1", summary: "Git status check" }, ts: T0 },
				{ actorId: "root", turnId: "t-sum", kind: "tool_end", toolName: "run_command", text: "## main", exitCode: 0, meta: { callId: "c1" }, ts: T0 + 1_200 },
			];
			const parsed = parseLiveTurns(liveEvents);
			expect(parsed.liveTurn?.steps[0]?.summary).toBe("Git status check");
			expect(parsed.liveTurn?.steps[0]?.endTs).toBe(T0 + 1_200);
			expect(parsed.liveTurn?.latestSummary).toBe("运行命令 · Git status check");

			const msg: WireMessage = {
				id: "m-persisted-sum",
				threadId: "main",
				role: "assistant",
				senderId: "root",
				text: "done",
				createdAt: T0 + 5_000,
				meta: { steps: [{ kind: "tool", toolName: "run_command", summary: "Unit test execution", detail: "npx vitest run", output: "ok", ts: T0, endTs: T0 + 3_200 }] },
			};
			const trace = extractMessageTurnTrace(msg)!;
			expect(trace.steps[0]?.summary).toBe("Unit test execution");
			expect(trace.steps[0]?.endTs).toBe(T0 + 3_200);
			expect(trace.steps[0]?.detail).toBe("npx vitest run");
		});

		it("collapses long thinking prose with line-clamp-3 and 展开思考/收起 toggle, and renders step duration instead of HH:MM", () => {
			const longThought = Array.from({ length: 8 }, (_, i) => `思考第 ${i + 1} 行：检查根因与边界条件`).join("\n");
			const trace: TurnTrace = {
				id: "t-think-clamp",
				issueId: null,
				live: false,
				status: "completed",
				startedAt: T0,
				updatedAt: T0 + 4_500,
				latestSummary: "运行命令 · Git status check",
				streamedTokens: "",
				steps: [
					{ id: "th1", kind: "thinking", text: longThought, status: "done", ts: T0, endTs: T0 + 2_000 },
					{ id: "tl1", kind: "tool", toolName: "run_command", summary: "Git status check", detail: "git status", text: "run_command: git status", status: "done", ts: T0 + 2_000, endTs: T0 + 4_500 },
				],
			};

			dom.render(<TurnTraceBlock trace={trace} actorId="root" open onToggle={() => {}} />);

			const body = dom.container.querySelector<HTMLElement>("[data-turn-trace-thinking-body]")!;
			expect(body.className).toContain("line-clamp-3");
			const toggle = dom.container.querySelector<HTMLButtonElement>("[data-turn-trace-thinking-toggle]")!;
			expect(toggle.textContent).toBe("展开思考");

			act(() => toggle.click());
			expect(body.className).not.toContain("line-clamp-3");
			expect(toggle.textContent).toBe("收起");
			expect(dom.container.querySelector("[data-turn-trace-step-duration]")?.textContent).toBe("2.5s");
			expect(dom.container.querySelector("time")).toBeNull();
		});

		it("preserves awaitingReplySince past 45s and across running -> idle -> running interrupt-restart handoff", async () => {
			vi.useFakeTimers();
			vi.setSystemTime(T0);
			const store = new SyncStore();
			const lane = new LiveLaneStore();
			store.hydrate(makeBootstrap([{ id: "root", name: "Leaf Agent", kind: "root", status: "running", updatedAt: T0 }]));

			const onSendMessage = vi.fn(async () => {});
			dom.render(<ChatPane store={store} liveLane={lane} issueId={null} onSendMessage={onSendMessage} />);

			const textarea = dom.container.querySelector<HTMLTextAreaElement>("textarea")!;
			act(() => setTextareaValue(textarea, "请帮我查一下日志"));
			await act(async () => {
				dom.container.querySelector<HTMLButtonElement>("[data-chat-send]")!.click();
				await Promise.resolve();
				await Promise.resolve();
			});
			expect(onSendMessage).toHaveBeenCalledTimes(1);

			act(() => vi.advanceTimersByTime(1_050));
			expect(dom.container.querySelector('[data-turn-trace="live"]')).not.toBeNull();

			act(() => {
				vi.advanceTimersByTime(300);
				store.applyAction({ seq: 11, op: "upsert", entityType: "actor", entityId: "root", payload: { id: "root", name: "Leaf Agent", kind: "root", status: "idle", updatedAt: T0 + 1_350 } });
			});
			expect(dom.container.querySelector('[data-turn-trace="live"]')).not.toBeNull();

			act(() => {
				vi.advanceTimersByTime(300);
				store.applyAction({ seq: 12, op: "upsert", entityType: "actor", entityId: "root", payload: { id: "root", name: "Leaf Agent", kind: "root", status: "running", updatedAt: T0 + 1_650 } });
			});
			act(() => vi.advanceTimersByTime(60_000));
			expect(dom.container.querySelector('[data-turn-trace="live"]')).not.toBeNull();

			act(() => {
				store.applyAction({
					seq: 13,
					op: "upsert",
					entityType: "message",
					entityId: "reply-1",
					payload: { id: "reply-1", threadId: "main", issueId: null, role: "assistant", senderId: "root", senderName: "Leaf Agent", text: "已查完日志。", createdAt: T0 + 61_000 },
				});
				store.applyAction({ seq: 14, op: "upsert", entityType: "actor", entityId: "root", payload: { id: "root", name: "Leaf Agent", kind: "root", status: "idle", updatedAt: T0 + 61_000 } });
			});
			expect(dom.container.querySelector('[data-turn-trace="live"]')).toBeNull();
		});

		it("only shows a wait for a dedicated issue worker after a user message on its own issue", () => {
			const store = new SyncStore();
			const lane = new LiveLaneStore();
			const issueA = makeIssueBase({ id: "I3566", title: "Issue A", state: "doing", priority: 1, assigneeId: "w1", updatedAt: T0 });
			const issueB = makeIssueBase({ id: "I3567", title: "Issue B", state: "doing", priority: 1, assigneeId: "w1", updatedAt: T0 });
			store.hydrate(
				makeBootstrap(
					[{ id: "w1", name: "Worker One", kind: "worker", status: "running", issueId: "I3566", statusLine: "Running unit tests", updatedAt: T0 } as WireActor],
					[issueA, issueB],
				),
			);

			dom.render(<ChatPane selectedIssue={issueA} issueId="I3566" store={store} liveLane={lane} />);
			expect(dom.container.querySelector('[data-turn-trace="live"]')).toBeNull();
			const messages: WireMessage[] = [issueA, issueB].map(i => ({ id: i.id, senderId: "user", role: "user", threadId: "issue:" + i.id, issueId: i.id, text: "检查", createdAt: T0 }));
			dom.render(<ChatPane selectedIssue={issueA} issueId="I3566" messages={messages} store={store} liveLane={lane} />);
			const liveOnA = dom.container.querySelector('[data-turn-trace="live"]');
			expect(liveOnA).not.toBeNull();
			expect(liveOnA?.textContent).toContain("等待回复");

			dom.render(<ChatPane selectedIssue={issueB} issueId="I3567" messages={messages} store={store} liveLane={lane} />);
			expect(dom.container.querySelector('[data-turn-trace="live"]')).toBeNull();
		});
	});

	describe("Issue replies, delayed red-dot & close summary normalization", () => {
		it("hasIssueRedDot returns true for delayed unseen hole (hasUnseenDelayed) even when latestUnreadSeq <= lastReadSeq", () => {
			const issueWithDelayedHole = makeIssueBase({
				id: "I30",
				title: "Delayed hole issue",
				ownerSignal: "quiet",
				latestUnreadSeq: 3,
				lastReadSeq: 4,
				manualUnread: false,
				hasUnseenDelayed: true,
			});
			expect(hasIssueRedDot(issueWithDelayedHole)).toBe(true);
			expect(hasIssueRedDot({ ...issueWithDelayedHole, hasUnseenDelayed: false })).toBe(false);
		});

		it("normalizeIssueDetail does not restore obsolete meta.result when canonical close event has empty summary", () => {
			const normalized = normalizeIssueDetail(
				{
					id: "I80",
					title: "Reclosed empty",
					status: "done",
					state: "closed",
					priority: 2,
					updatedAt: T0,
					latestCloseEvent: { id: 2, issueId: "I80", status: "done", summary: "", closedBy: "root", inboxSeq: 12, createdAt: T0 },
					meta: { result: "Obsolete first close summary" },
				},
				"I80",
			);
			expect(normalized.result).toBeUndefined();
		});

		it("renders a clean status label for summary-less issue.closed replies", () => {
			const replies = normalizeIssueReplies(
				[{ id: "inbox:99", seq: 99, senderId: "root", senderName: "Coord", kind: "issue.closed", status: "cancelled", text: "", createdAt: T0 }],
				"I80",
			);
			expect(replies).toHaveLength(1);
			dom.render(
				<IssueRepliesSection
					replies={replies}
					attachedTraces={{ byMessageId: new Map(), standaloneTraces: [] }}
					liveActorId={undefined}
					liveTurn={null}
					activeArtifactTarget={null}
					onRefClick={vi.fn()}
				/>,
			);
			expect(dom.container.textContent).toContain("已取消");
		});

		it("applyIssueOwnerStatePatch preserves hasUnseenDelayed on stale lastReadSeq and clears only on explicit delayed ACK or newer seq", () => {
			const base = makeIssueBase({
				id: "I402",
				title: "Delayed hole stale patch",
				updatedAt: 2_000,
				notifyAt: 2_000,
				ownerSignal: "notify",
				latestUnreadSeq: 10,
				lastReadSeq: 11,
				lastReadAt: 1_200,
				manualUnread: false,
				hasUnseenDelayed: true,
			});

			const afterStale = applyIssueOwnerStatePatch(base, { lastReadSeq: 11 });
			expect(afterStale.hasUnseenDelayed).toBe(true);
			expect(hasIssueRedDot(afterStale)).toBe(true);

			const afterPreNotify = applyIssueOwnerStatePatch(base, { lastReadSeq: 10, lastReadAt: 1_500 });
			expect(afterPreNotify.hasUnseenDelayed).toBe(true);

			const afterExplicit = applyIssueOwnerStatePatch(base, { lastReadSeq: 10, lastReadAt: 2_100 });
			expect(afterExplicit.hasUnseenDelayed).toBe(false);
			expect(afterExplicit.lastReadSeq).toBe(11);
			expect(hasIssueRedDot(afterExplicit)).toBe(false);

			const afterNewer = applyIssueOwnerStatePatch(base, { lastReadSeq: 12, lastReadAt: 2_200 });
			expect(afterNewer.hasUnseenDelayed).toBe(false);
			expect(afterNewer.lastReadSeq).toBe(12);
		});

		it("live turn header reflects active action after an early step failure, only shows 执行失败 on terminal/unrecovered failure, and shortens space-containing file paths", () => {
			const macSkillBase = "/Applications/Leaf Agent.app/Contents/Resources/resources/runtime/skills";
			const liveRecoveredTrace: TurnTrace = {
				id: "t-i4971-live",
				turnId: "t-i4971-live",
				issueId: null,
				live: true,
				status: "running",
				startedAt: T0,
				updatedAt: T0 + 14_000,
				latestSummary: null,
				streamedTokens: "",
				steps: [
					{ id: "r1", kind: "tool", toolName: "read_file", text: `${macSkillBase}/discovery/SKILL.md`, status: "done", ts: T0 + 100, endTs: T0 + 200 },
					{ id: "r2", kind: "tool", toolName: "read_file", text: `${macSkillBase}/discovery/worker-guide.md`, status: "done", ts: T0 + 200, endTs: T0 + 300 },
					{ id: "r3", kind: "tool", toolName: "read_file", text: `${macSkillBase}/issue/SKILL.md`, status: "done", ts: T0 + 300, endTs: T0 + 400 },
					{ id: "r4", kind: "tool", toolName: "read_file", text: `${macSkillBase}/discovery/examples.md`, status: "error", output: "ENOENT", ts: T0 + 400, endTs: T0 + 500 },
					{ id: "c1", kind: "tool", toolName: "run_command", text: "ctx status --diag --summary", status: "done", ts: T0 + 1_000, endTs: T0 + 1_400 },
					{ id: "c2", kind: "tool", toolName: "run_command", text: "ctx issue create --title 'Discovery'", status: "running", ts: T0 + 12_000 },
				],
			};

			// 1. Paths with spaces shorten to last-2 segments and coalesce as 3 distinct files (not "读取 1 个文件 · 3 次")
			expect(formatToolTarget(liveRecoveredTrace.steps[0]!)).toBe("discovery/SKILL.md");
			const livePres = buildTurnPresentation({ rowKey: "turn:t-i4971-live", scopeKey: "main", trace: liveRecoveredTrace, live: true });
			expect(livePres.phase).toBe("running");
			expect(livePres.middle[0]).toMatchObject({ kind: "group", label: "读取 3 个文件" });

			// 2. While running after an early failed step, header shows current action + clock, NEVER "执行失败 · 读取文件"
			const liveHeader = formatTurnHeader(livePres, T0 + 15_000);
			expect(liveHeader.tone).toBe("live");
			expect(liveHeader.clockLabel).toBe("15s");
			expect(liveHeader.text).toContain("运行命令");
			expect(liveHeader.text).not.toContain("执行失败");

			// 3. Once completed after subsequent tool recovery, even standalone/worker traces without chat answer settle cleanly
			const completedTrace: TurnTrace = {
				...liveRecoveredTrace,
				live: false,
				status: "completed",
				steps: liveRecoveredTrace.steps.map((s) => (s.status === "running" ? { ...s, status: "done", endTs: T0 + 14_000 } : s)),
			};
			const settledStandalone = buildTurnPresentation({ rowKey: "turn:t-i4971-done", scopeKey: "main", trace: completedTrace, live: false, hasAnswer: false });
			expect(settledStandalone.phase).toBe("settled");
			expect(formatTurnHeader(settledStandalone, T0 + 20_000)).toMatchObject({
				text: "已工作 14s · 6 步",
				tone: "normal",
			});

			// 4. Unrecovered final tool failure (or explicit failed status) shows 执行失败 blaming the unrecovered tool
			const unrecoveredTrace: TurnTrace = {
				...completedTrace,
				steps: [...completedTrace.steps, { id: "c3", kind: "tool", toolName: "run_command", text: "false", status: "error", ts: T0 + 14_500, endTs: T0 + 15_000 }],
			};
			const failedPres = buildTurnPresentation({ rowKey: "turn:t-i4971-fail", scopeKey: "main", trace: unrecoveredTrace, live: false, hasAnswer: false });
			expect(failedPres.phase).toBe("failed");
			expect(formatTurnHeader(failedPres, T0 + 20_000)).toMatchObject({
				text: "执行失败 · 运行命令",
				tone: "danger",
			});
		});

		it("shows calm 3-minute quiet-wait copy without alarm, resets on new activity, and keeps settled multi-step traces folded to 1 line", () => {
			// 1. Quiet-wait threshold: < 180_000ms keeps active verb; >= 180_000ms shows exact calm live copy with clockLabel
			const quietTrace: TurnTrace = {
				id: "t-quiet",
				turnId: "t-quiet",
				issueId: null,
				live: true,
				status: "running",
				startedAt: T0,
				updatedAt: T0 + 5_000,
				latestSummary: null,
				streamedTokens: "",
				steps: [
					{ id: "q1", kind: "tool", toolName: "run_command", detail: "npm run test", text: "npm run test", status: "running", ts: T0 + 5_000 },
				],
			};
			const quietPres = buildTurnPresentation({ rowKey: "turn:t-quiet", scopeKey: "main", trace: quietTrace, live: true });
			expect(quietPres.lastActivityAt).toBe(T0 + 5_000);

			const before3m = formatTurnHeader(quietPres, T0 + 5_000 + 179_999);
			expect(before3m.tone).toBe("live");
			expect(before3m.text).toContain("运行命令");
			expect(before3m.text).not.toBe("思考时间较长，仍在处理中…");

			const at3m = formatTurnHeader(quietPres, T0 + 5_000 + 180_000);
			expect(at3m).toMatchObject({
				silent: false,
				text: "思考时间较长，仍在处理中…",
				tone: "live",
			});
			expect(at3m.clockLabel).toBe("3m 05s");

			// New step activity advances lastActivityAt and immediately restores live verb
			const resumedPres = buildTurnPresentation({
				rowKey: "turn:t-quiet",
				scopeKey: "main",
				live: true,
				trace: {
					...quietTrace,
					updatedAt: T0 + 190_000,
					steps: [
						{ ...quietTrace.steps[0]!, status: "done", endTs: T0 + 189_000 },
						{ id: "q2", kind: "tool", toolName: "read_file", detail: "src/app.ts", text: "src/app.ts", status: "running", ts: T0 + 190_000 },
					],
				},
			});
			const afterNewStep = formatTurnHeader(resumedPres, T0 + 195_000);
			expect(afterNewStep.tone).toBe("live");
			expect(afterNewStep.text).toContain("读取文件");
			expect(afterNewStep.text).not.toBe("思考时间较长，仍在处理中…");

			// 2. Settled 30-step turn with 2 intermediate failed steps stays calmly folded to 1 line with zero scary failure badge, full steps expandable
			const thirtySteps = Array.from({ length: 30 }, (_, idx) => ({
				id: `st-${idx}`,
				kind: "tool" as const,
				toolName: "run_command",
				detail: `cmd-${idx}`,
				output: idx === 3 || idx === 12 ? "exit 1 transient" : "ok",
				exitCode: idx === 3 || idx === 12 ? 1 : 0,
				text: `cmd-${idx}`,
				status: (idx === 3 || idx === 12 ? "error" : "done") as "error" | "done",
				ts: T0 + idx * 1_000,
				endTs: T0 + idx * 1_000 + 500,
			}));
			const settled30: TurnTrace = {
				id: "t-settled-30",
				turnId: "t-settled-30",
				issueId: null,
				live: false,
				status: "completed",
				startedAt: T0,
				updatedAt: T0 + 30_000,
				latestSummary: null,
				streamedTokens: "",
				steps: thirtySteps,
			};
			dom.render(<TurnTraceBlock trace={settled30} live={false} hasAnswer rowKey="turn:t-settled-30" actorId="agent1" />);
			const traceEl = dom.container.querySelector("[data-turn-trace]")!;
			expect(traceEl.getAttribute("data-turn-phase")).toBe("settled");
			expect(traceEl.getAttribute("data-turn-trace-expanded")).toBe("false");
			const summary = traceEl.querySelector("[data-turn-trace-summary]")?.textContent ?? "";
			expect(summary).toBe("已工作 30s · 30 步");
			expect(summary).not.toContain("失败");
			// Clicking expands all 30 steps for debugging
			act(() => traceEl.querySelector<HTMLButtonElement>("[data-turn-trace-toggle]")!.click());
			expect(traceEl.getAttribute("data-turn-trace-expanded")).toBe("true");
			expect(dom.container.querySelectorAll("[data-turn-trace-step-toggle]").length).toBe(30);

			// 3. Live TurnTraceBlock transitions cleanly at >= 3m with fake timers and resets on live update
			vi.useFakeTimers();
			try {
				const base = Date.UTC(2026, 11, 27, 4, 0, 0);
				vi.setSystemTime(base);
				const liveTrace: TurnTrace = {
					id: "t-live-3m",
					turnId: "t-live-3m",
					issueId: null,
					live: true,
					status: "running",
					startedAt: base,
					updatedAt: base,
					latestSummary: null,
					streamedTokens: "",
					steps: [{ id: "lt1", kind: "thinking", text: "深入分析中", status: "running", ts: base }],
					stepsRevision: 1,
				};
				dom.render(<TurnTraceBlock key="live-3m-fresh" trace={liveTrace} live rowKey="turn:t-live-3m" actorId="agent1" />);
				expect(dom.container.querySelector("[data-turn-trace-summary]")?.textContent).toBe("正在思考…");

				act(() => { vi.advanceTimersByTime(179_000); });
				expect(dom.container.querySelector("[data-turn-trace-summary]")?.textContent).toBe("正在思考…");

				act(() => { vi.advanceTimersByTime(1_000); });
				expect(dom.container.querySelector("[data-turn-trace-summary]")?.textContent).toBe("思考时间较长，仍在处理中…");
				expect(dom.container.querySelector("[data-turn-trace-time]")?.textContent).toBe("3m 00s");

				// New tool call resets quiet-wait back to active verb
				const updatedAt = base + 185_000;
				vi.setSystemTime(updatedAt);
				dom.render(
					<TurnTraceBlock
						key="live-3m-fresh"
						live
						rowKey="turn:t-live-3m"
						actorId="agent1"
						trace={{
							...liveTrace,
							updatedAt,
							stepsRevision: 2,
							steps: [
								...liveTrace.steps,
								{ id: "lt2", kind: "tool", toolName: "run_command", detail: "git status", text: "git status", status: "running", ts: updatedAt },
							],
						}}
					/>,
				);
				expect(dom.container.querySelector("[data-turn-trace-summary]")?.textContent).toContain("运行命令 · git status");
			} finally {
				vi.useRealTimers();
			}
		});

		it.each([false, true])("renders an untagged main turn across bootstrap with a read receipt: %s", (read) => {
			const now = Date.now();
			const rootActor: WireActor = { id: "agent1", name: "Leaf Agent", kind: "root", status: "running", updatedAt: now };
			const lane = new LiveLaneStore();
			const userMsg: WireMessage = {
				id: "inbox:901",
				seq: 1_000_000_901,
				threadId: "main",
				issueId: null,
				role: "user",
				senderId: "user",
				text: "帮我看一下线上状态",
				createdAt: now - 2_000,
				receipt: { deliveredAt: now - 1_500, readAt: read ? now - 1_150 : undefined },
			};
			const store = makeStoreBase({ actors: [rootActor], recentMessages: [userMsg] });
			act(() => {
				lane.push({ actorId: "agent1", turnId: "t-agy-live", kind: "status", text: "running", ts: now - 1_200 });
				lane.push({ actorId: "agent1", turnId: "t-agy-live", kind: "tool_start", toolName: "run_command", text: "git status", meta: { callId: "c-live-1", issueId: null }, ts: now - 1_000 });
				lane.push({ actorId: "agent1", turnId: "t-agy-live", kind: "tool_stdout", text: "On branch main\n", meta: { callId: "c-live-1", issueId: null }, ts: now - 500 });
				lane.flushNow();
			});
			dom.render(<>
				<InboxRail selectedIssueId={null} onSelectIssue={() => {}} store={store} liveLane={lane} />
				<ChatPane store={store} liveLane={lane} issueId={null} />
			</>);
			expect(dom.container.querySelector("[data-inbox-main-running]")).not.toBeNull();
			const liveTrace = dom.container.querySelector<HTMLElement>('[data-turn-trace="live"]');
			expect(liveTrace).not.toBeNull();
			expect(liveTrace?.getAttribute("data-turn-trace-expanded")).toBe("false");
			expect(liveTrace?.querySelector("[data-turn-trace-summary]")?.textContent).toContain("运行命令 · git status");
			act(() => liveTrace?.querySelector<HTMLButtonElement>("[data-turn-trace-toggle]")?.click());
			expect(liveTrace?.getAttribute("data-turn-trace-expanded")).toBe("true");
			expect(liveTrace?.querySelector("[data-turn-trace-steps]")?.textContent).toContain("git status");
		});

		it("clears issue waiting indicator when a mid-turn drained user message finishes on another scope without an issue reply", async () => {
			vi.useFakeTimers();
			try {
				vi.setSystemTime(T0);
				const store = new SyncStore();
				const lane = new LiveLaneStore();
				const issueTarget = makeIssueBase({ id: "I201", title: "Target issue", state: "doing", priority: 1, assigneeId: "root", updatedAt: T0 });
				const issueOther = makeIssueBase({ id: "I202", title: "Other issue", state: "doing", priority: 1, assigneeId: "root", updatedAt: T0 });
				store.hydrate(
					makeBootstrap(
						[{ id: "root", name: "Leaf Agent", kind: "root", status: "running", updatedAt: T0 }],
						[issueTarget, issueOther],
					),
				);
				act(() => {
					lane.push({ actorId: "root", turnId: "t-other", kind: "status", text: "running", ts: T0, meta: { issueId: "I202" } });
					lane.flushNow();
				});

				const onSendMessage = vi.fn(async () => {});
				dom.render(<ChatPane store={store} liveLane={lane} issueId="I201" selectedIssue={issueTarget} onSendMessage={onSendMessage} />);

				const textarea = dom.container.querySelector<HTMLTextAreaElement>("textarea")!;
				act(() => setTextareaValue(textarea, "请帮我确认工单状态"));
				await act(async () => {
					dom.container.querySelector<HTMLButtonElement>("[data-chat-send]")!.click();
					await Promise.resolve();
					await Promise.resolve();
				});

				// Server echoes the user message (delivered) while root is running on I202
				act(() => {
					vi.advanceTimersByTime(1_100);
					store.applyAction({
						seq: 20, op: "upsert", entityType: "message", entityId: "inbox:501",
						payload: {
							id: "inbox:501", seq: 1_000_000_501, threadId: "issue:I201", issueId: "I201",
							role: "user", senderId: "user", text: "请帮我确认工单状态", createdAt: T0,
							receipt: { replyId: "inbox:501", deliveredAt: T0, readerId: "root", readerName: "Leaf Agent" },
						},
					});
				});
				expect(dom.container.querySelector('[data-turn-trace="live"]')).not.toBeNull();

				// Root drains inbox:501 mid-turn (receipt.readAt arrives), replies in main chat instead of I201, and returns to idle
				act(() => {
					vi.advanceTimersByTime(2_000);
					store.applyBatch([
						{
							seq: 21, op: "upsert", entityType: "message", entityId: "inbox:501",
							payload: {
								id: "inbox:501", seq: 1_000_000_501, threadId: "issue:I201", issueId: "I201",
								role: "user", senderId: "user", text: "请帮我确认工单状态", createdAt: T0,
								receipt: { replyId: "inbox:501", deliveredAt: T0, wokenAt: T0, readAt: T0 + 3_000, readerId: "root", readerName: "Leaf Agent" },
							},
						},
						{
							seq: 22, op: "upsert", entityType: "message", entityId: "inbox:502",
							payload: {
								id: "inbox:502", seq: 1_000_000_502, threadId: "main", issueId: null,
								role: "assistant", senderId: "root", senderName: "Leaf Agent", text: "误发到主聊的回复", createdAt: T0 + 3_100,
							},
						},
						{
							seq: 23, op: "upsert", entityType: "actor", entityId: "root",
							payload: { id: "root", name: "Leaf Agent", kind: "root", status: "idle", updatedAt: T0 + 3_100 },
						},
					]);
				});

				// Once the bounded handoff window elapses with root still idle, the waiting trace MUST clear cleanly (never hang 4m+)
				act(() => vi.advanceTimersByTime(10_500));
				expect(dom.container.querySelector('[data-turn-trace="live"]')).toBeNull();

				// Even 5 minutes later when root starts an unrelated main-chat turn, I201 stays quiet (no fake "思考时间较长，仍在处理中…")
				act(() => {
					vi.advanceTimersByTime(300_000);
					store.applyAction({
						seq: 24, op: "upsert", entityType: "actor", entityId: "root",
						payload: { id: "root", name: "Leaf Agent", kind: "root", status: "running", updatedAt: T0 + 313_600 },
					});
				});
				expect(dom.container.querySelector('[data-turn-trace="live"]')).toBeNull();
				expect(dom.container.textContent).not.toContain("思考时间较长");
			} finally {
				vi.useRealTimers();
			}
		});

		it("treats an unclosed liveTurn as stale once the latest issue user message is drained and actor is idle", () => {
			const parsed = parseLiveTurns([
				{ actorId: "root", turnId: "t-stale-issue", kind: "status", text: "running", ts: T0, meta: { issueId: "I201", issueIds: ["I201"] } },
				{ actorId: "root", turnId: "t-stale-issue", kind: "thinking", text: "处理中", ts: T0 + 2_000, meta: { issueId: "I201", issueIds: ["I201"] } },
			]);
			expect(parsed.liveTurn).not.toBeNull();
			const reconciled = reconcileLiveTurns(parsed, {
				actorRunning: false,
				awaitingReplySince: null,
				latestUserMessageTs: T0 + 1_000,
				latestAssistantMessageTs: 0,
				latestUserReadAt: T0 + 1_500,
			});
			expect(reconciled.liveTurn).toBeNull();

			// While still running, the same drained turn remains active
			const stillRunning = reconcileLiveTurns(parsed, {
				actorRunning: true,
				awaitingReplySince: null,
				latestUserMessageTs: T0 + 1_000,
				latestAssistantMessageTs: 0,
				latestUserReadAt: T0 + 1_500,
			});
			expect(stillRunning.liveTurn).not.toBeNull();
		});
	});
});
