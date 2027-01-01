// @vitest-environment jsdom
import type { LiveEvent } from "@/core/protocol/types.ts";
import * as presentation from "@/core/state/turn-presentation.ts";
import { attachHistoricalTurnTraces, extractMessageTurnTrace, MAX_OUTPUT_CHARS, parseLiveTurns } from "@/core/state/turn-trace.ts";
import { stringifyCompactArg } from "@/core/state/turn-trace-format.ts";
import { coldCache } from "@/data/cold-cache.ts";
import { normalizeIssueReplies } from "@/data/issue-replies.ts";
import { SyncStore } from "@/data/sync-store.ts";
import { MessageRow } from "@/features/chat/MessageRow.tsx";
import { preloadChatMarkdown } from "@/features/chat/ChatMarkdown.tsx";
import { LiveLaneStore } from "@/data/live-lane.ts";
import { IssueRepliesSection } from "@/features/issue/IssueRepliesSection.tsx";
import { TurnTraceBlock } from "@/ui/feedback/TurnTraceBlock.tsx";
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.useRealTimers(); });
const event = (kind: LiveEvent["kind"], ts: number, text: string): LiveEvent =>
	({ actorId: "root", turnId: "test", kind, ts, text, toolName: "bash", liveSeq: ts });

it("only reduces appended events after 120 steps and shares unchanged presentation across token frames and timer ticks", () => {
	let reads = 0;
	const events: LiveEvent[] = Array.from({ length: 120 }, (_, i) => ({
		...event("tool_start", i + 1, "npm test"), get text() { reads++; return "npm test"; },
	}));
	const initial = parseLiveTurns(events).liveTurn!;
	expect(initial.steps).toHaveLength(120);
	reads = 0;
	vi.useFakeTimers();
	const build = vi.spyOn(presentation, "buildTurnPresentation");
	const view = render(<TurnTraceBlock live trace={initial} />);
	const calls = build.mock.calls.length;
	for (let i = 121; i <= 150; i++) {
		events.push(event("token", i, "x"));
		const next = parseLiveTurns(events.slice()).liveTurn!;
		expect(next.stepsRevision).toBe(initial.stepsRevision);
		expect(next.steps).toBe(initial.steps);
		expect(next.streamedTokens.length).toBe(i - 120);
		view.rerender(<TurnTraceBlock live trace={next} />);
	}
	act(() => { vi.advanceTimersByTime(3000); });
	expect(build.mock.calls.length).toBe(calls);
	events.push(event("tool_stdout", 151, "result"));
	const stdout = parseLiveTurns(events).liveTurn!;
	expect(stdout.stepsRevision).toBeGreaterThan(initial.stepsRevision!);
	expect(stdout.steps.at(-1)?.output).toBe("result");
	expect(stdout.steps[0]).toBe(initial.steps[0]);
	expect(initial.steps.at(-1)?.output).toBeUndefined();
	expect(reads).toBe(0);
	events.push(event("token", 151, "duplicate"));
	expect(parseLiveTurns(events).liveTurn?.streamedTokens).toBe("x".repeat(30));
	events[12] = event("tool_start", 13, "other");
	expect(parseLiveTurns(events).liveTurn?.steps[12]?.detail).toBe("other");
});

it("replays a coalesced LiveLane tail exactly once and keeps previous snapshots immutable", () => {
	const lane = new LiveLaneStore();
	const append = (ev: LiveEvent) => {
		lane.push(ev);
		lane.flushNow();
		const frame = lane.getActorEvents("root");
		const parsed = parseLiveTurns(frame, { includeWorklogNarrations: true });
		expect(parsed).toEqual(parseLiveTurns(frame.map(e => ({ ...e })), { includeWorklogNarrations: true }));
		return parsed.liveTurn;
	};
	append(event("tool_start", 1, "cmd"));
	const prev = append(event("tool_stdout", 2, "a"));
	const coalesced = append(event("tool_stdout", 3, "b"));
	expect(coalesced?.steps[0]?.output).toBe("ab");
	expect(coalesced?.stepsRevision).toBeGreaterThan(prev!.stepsRevision!);
	expect(prev?.steps[0]?.output).toBe("a");
	append(event("thinking", 4, "first"));
	append(event("thinking", 5, "second"));
	append({ ...event("token", 6, "A"), meta: { channel: "worklog" } });
	append({ ...event("token", 7, "B"), meta: { channel: "worklog" } });
	append(event("token", 8, "one"));
	append(event("token", 9, "two"));
	append(event("tool_end", 10, ""));
	expect(append(event("status", 11, "idle"))).toBeNull();
});

it("keeps head, latest stdout and final diagnostics in a bounded buffer and previews the error tail", () => {
	const events = [event("tool_start", 1, "npm test"), event("tool_stdout", 2, "start\n" + "line\n".repeat(10000))];
	parseLiveTurns(events);
	events.push(event("tool_stdout", 3, "exception\n"), { ...event("tool_end", 4, "exit failure"), exitCode: 1 });
	const turn = parseLiveTurns(events).liveTurn!;
	const output = turn.steps[0]!.output!;
	expect(output.length).toBeLessThanOrEqual(MAX_OUTPUT_CHARS);
	expect(output.startsWith("start")).toBe(true);
	expect(output.split("… 已省略中间刷屏输出，保留末尾关键日志 …")).toHaveLength(2);
	expect(output.endsWith("exit failure")).toBe(true);
	const view = render(<TurnTraceBlock live trace={turn} />);
	// Running turns stay calmly folded on a single line even when an intermediate tool step fails.
	expect(view.container.querySelector("[data-turn-trace-output]")).toBeNull();
	act(() => { view.container.querySelector<HTMLButtonElement>("[data-turn-trace-toggle]")!.click(); });
	act(() => { view.container.querySelector<HTMLButtonElement>("[data-turn-trace-step-toggle]")!.click(); });
	const preview = view.container.querySelector("[data-turn-trace-output]")?.textContent;
	expect(preview).toContain("exception");
	expect(preview).toContain("exit failure");
	expect(preview).not.toContain("start");
});

it("extracts CLI targets, hides broken JSON and requires a test command before counting passed tests", () => {
	for (const key of ["DirectoryPath", "Path", "File", "Pattern", "CommandLine"]) expect(stringifyCompactArg({ [key]: "target" })).toBe("target");
	const trace = extractMessageTurnTrace({ id: "answer", role: "assistant", threadId: "main", senderId: "root", text: "", createdAt: 50, meta: {
		steps: [{ tool: "edit", detail: '{\n  "file": "cut' }, ...["cat report", "rg passed", "grep 4", "npm test"].map(command => ({ tool: "bash", detail: command, output: "4 tests passed" }))],
	} });
	const rows = presentation.buildTurnPresentation({ trace, rowKey: "row", scopeKey: "main" }).middle;
	expect(rows.map(r => r.kind === "step" && [r.label, r.target])).toEqual([
		["编辑文件", ""], ["运行命令", "cat report"], ["运行命令", "rg passed"], ["运行命令", "grep 4"], ["运行测试 · 4 项通过", ""],
	]);
});


it("keeps an open live trace and its step visible after it is attached to a refreshed reply", () => {
	const props = { liveActorId: "root", activeArtifactTarget: null, onRefClick: vi.fn() };
	const events = [event("tool_start", 1, "npm test"), event("tool_stdout", 2, "stdout")];
	const liveTurn = parseLiveTurns(events).liveTurn!;
	const view = render(<IssueRepliesSection {...props} replies={[]} liveTurn={liveTurn}
		attachedTraces={{ byMessageId: new Map(), standaloneTraces: [] }} />);
	const click = (selector: string) => act(() => view.container.querySelector<HTMLButtonElement>(selector)!.click());
	click("[data-turn-trace-toggle]");
	click("[data-turn-trace-step-toggle]");
	expect(view.container.querySelector("[data-turn-trace-output]")?.textContent).toBe("stdout");
	const trace = parseLiveTurns([...events, event("status", 3, "completed")]).completedTurns[0]!;
	const reply = { id: "answer", role: "assistant" as const, senderId: "root", threadId: "main", createdAt: 4, text: "done" };
	view.rerender(<IssueRepliesSection {...props} replies={[reply]} liveTurn={null}
		attachedTraces={{ byMessageId: new Map([[reply.id, trace]]), standaloneTraces: [] }} />);
	expect(view.container.querySelector("[data-issue-reply] [data-turn-trace-output]")?.textContent).toBe("stdout");
});

it("keeps the collapsed trace in main and issue rows, retrying and sharing one cached delivery", async () => {
	await preloadChatMarkdown();
	const store = new SyncStore();
	store.dbEpoch = "trace-db";
	const issueId = "I" + 57;
	const ref = "inbox:52";
	const meta = { turnId: "turn-52", durationMs: 5000, stepSummary: { ref, count: 1, failedCount: 0, firstTs: 1200, lastTs: 2400 } };
	const message = { id: ref, role: "assistant" as const, senderId: "root", threadId: "main", createdAt: 3000, text: "done", meta };
	const replies = normalizeIssueReplies([{ ref, ...meta, from: "root", kind: "report", text: "done", at: 3000 }], issueId);
	const load = vi.spyOn(globalThis, "fetch")
		.mockResolvedValueOnce(Response.json({}, { status: 503 }))
		.mockResolvedValueOnce(Response.json({ steps: [{ kind: "tool", toolName: "bash", detail: "echo ok", output: "ok", ts: 1200, endTs: 2400 }] }));
	const view = render(<MessageRow store={store} message={message} turnTrace={extractMessageTurnTrace(message)} />);
	const click = async (selector: string) => act(async () => view.container.querySelector<HTMLButtonElement>(selector)!.click());
	try {
		expect(view.container.querySelector("[data-turn-trace-summary]")?.textContent).toBe("已工作 5s · 1 步");
		expect(view.container.querySelector("[data-message-trace]")?.getAttribute("href")).toContain("turn=turn-52");
		expect(load).not.toHaveBeenCalled();
		await click("[data-turn-trace-toggle]");
		expect(view.container.textContent).toContain("加载失败");
		await click("[data-turn-trace-toggle]");
		await click("[data-turn-trace-toggle]");
		await click("[data-turn-trace-step-toggle]");
		expect(view.container.querySelector("[data-turn-trace-output]")?.textContent).toBe("ok");
		const url = new URL(String(load.mock.calls[1]![0]), location.href);
		expect(url.pathname).toBe("/api/turn-steps");
		expect(Object.fromEntries(url.searchParams)).toEqual({ ref, dbEpoch: store.dbEpoch });
		view.rerender(<IssueRepliesSection store={store} issueId={issueId} replies={replies} liveActorId="root" liveTurn={null}
			attachedTraces={attachHistoricalTurnTraces(replies, [])} activeArtifactTarget={null} onRefClick={vi.fn()} />);
		expect(view.container.querySelector("[data-turn-trace-summary]")?.textContent).toBe("已工作 5s · 1 步");
		expect(view.container.querySelector("a[href*='/traces?']")?.getAttribute("href")).toContain("turn=turn-52");
		await click("[data-turn-trace-toggle]");
		await click("[data-turn-trace-step-toggle]");
		expect(view.container.querySelector("[data-turn-trace-output]")?.textContent).toBe("ok");
		expect(load).toHaveBeenCalledTimes(2);
	} finally { coldCache.clear(); }
});
