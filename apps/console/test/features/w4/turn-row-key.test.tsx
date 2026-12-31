// @vitest-environment jsdom
import type { WireMessage } from "@/core/protocol/types.ts";
import { parseLiveTurns, resolveTurnRowKey, type TurnTrace } from "@/core/state/turn-trace.ts";
import { LiveLaneStore } from "@/data/live-lane.ts";
import { SyncStore } from "@/data/sync-store.ts";
import { MessageList } from "@/features/chat/MessageList.tsx";
import { buildTimeline } from "@/features/chat/timeline.ts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

describe("Console chat list row key unification (turn:${turnId})", () => {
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
	});

	it("keys turn-grouped timeline rows as turn:${turnId} with clean fallback and no collisions", () => {
		const t0 = 1_700_000_000_000;
		expect(resolveTurnRowKey("t-1", "fallback")).toBe("turn:t-1");
		expect(resolveTurnRowKey("  t-2  ", "fallback")).toBe("turn:t-2");
		expect(resolveTurnRowKey("turn:runner-2:1537133-7d85c549:s254:1798682402457", "fallback")).toBe("turn:runner-2:1537133-7d85c549:s254:1798682402457");
		expect(resolveTurnRowKey("turn:turn:runner-2:1537133-7d85c549:s254:1798682402457", "fallback")).toBe("turn:runner-2:1537133-7d85c549:s254:1798682402457");
		expect(resolveTurnRowKey("", "fallback")).toBe("fallback");
		expect(resolveTurnRowKey(undefined, "fallback")).toBe("fallback");

		const standaloneWithTurn: TurnTrace = {
			id: "turn:t-standalone",
			turnId: "t-standalone",
			issueId: null,
			live: false,
			status: "completed",
			startedAt: t0 + 100,
			updatedAt: t0 + 200,
			steps: [{ id: "s1", kind: "thinking", text: "思考", status: "done", ts: t0 + 100 }],
			latestSummary: "思考: 思考",
			streamedTokens: "",
		};
		const standaloneNoTurn: TurnTrace = {
			id: "live:2:1700000000600",
			issueId: null,
			live: false,
			status: "completed",
			startedAt: t0 + 600,
			updatedAt: t0 + 650,
			steps: [{ id: "s2", kind: "thinking", text: "无 turnId", status: "done", ts: t0 + 600 }],
			latestSummary: "思考: 无 turnId",
			streamedTokens: "",
		};

		const attachedTrace: TurnTrace = {
			id: "turn:t-attached",
			turnId: "t-attached",
			issueId: null,
			live: false,
			status: "completed",
			startedAt: t0 + 500,
			updatedAt: t0 + 600,
			steps: [{ id: "s3", kind: "thinking", text: "按时间关联", status: "done", ts: t0 + 500 }],
			latestSummary: "思考: 按时间关联",
			streamedTokens: "",
		};

		const messages: WireMessage[] = [
			{ id: "u-1", threadId: "main", role: "user", text: "你好", createdAt: t0, meta: { turnId: "t-reply" } },
			{ id: "m-1", threadId: "main", role: "assistant", text: "第一条", createdAt: t0 + 50, meta: { turnId: "t-reply" } },
			{ id: "m-1-dup", threadId: "main", role: "assistant", text: "同 turn 第二条", createdAt: t0 + 60, meta: { turn_id: "t-reply" } },
			{ id: "m-attached", threadId: "main", role: "assistant", text: "无 meta turnId", createdAt: t0 + 550 },
			{ id: "m-plain", threadId: "main", role: "assistant", text: "普通消息", createdAt: t0 + 700 },
		];

		const items = buildTimeline(
			messages,
			true,
			[standaloneWithTurn, standaloneNoTurn],
			new Map([["m-attached", attachedTrace]]),
		);

		const keysById = new Map<string, string>();
		for (const item of items) {
			if (item.kind === "message") keysById.set(item.msg.id, item.key);
			else if (item.kind === "trace") keysById.set(item.trace.id, item.key);
		}

		expect(keysById.get("u-1")).toBe("u-1");
		expect(keysById.get("m-1")).toBe("turn:t-reply");
		expect(keysById.get("m-1-dup")).toBe("m-1-dup");
		expect(keysById.get("m-attached")).toBe("turn:t-attached");
		expect(keysById.get("m-plain")).toBe("m-plain");
		expect(keysById.get("turn:t-standalone")).toBe("turn:t-standalone");
		expect(keysById.get("live:2:1700000000600")).toBe("trace:live:2:1700000000600");

		// All keys strictly unique
		expect(new Set(items.map((i) => i.key)).size).toBe(items.length);

		// parseLiveTurns also assigns turn:${turnId} consistently
		const parsed = parseLiveTurns([
			{ actorId: "root", turnId: "t-live-1", kind: "thinking", text: "step", ts: t0 },
		]);
		expect(parsed.liveTurn?.id).toBe("turn:t-live-1");
	});

	it("preserves stable turn:${turnId} row key, DOM node identity, and trace state across live -> committed transitions", () => {
		const now = Date.UTC(2026, 11, 11, 10, 0, 0);
		const store = new SyncStore();
		const lane = new LiveLaneStore();

		// 1. Live streaming turn (turn-99) answering Owner's seq=99 message
		const ownerMsg: WireMessage = { id: "inbox:99", seq: 99, threadId: "main", issueId: null, role: "user", senderId: "user", text: "验证行键稳定性", createdAt: now - 100 };
		act(() => {
			lane.push({ actorId: "root", turnId: "turn-99", kind: "status", text: "running", ts: now, meta: { mainInputSeq: 99 } });
			lane.push({ actorId: "root", turnId: "turn-99", kind: "thinking", text: "正在验证行键稳定性", ts: now + 100, meta: { mainInputSeq: 99 } });
			lane.push({ actorId: "root", turnId: "turn-99", kind: "token", text: "流式回复中…", ts: now + 200, meta: { mainInputSeq: 99 } });
			lane.flushNow();
		});

		act(() => {
			root.render(
				<MessageList
					messages={[ownerMsg]}
					store={store}
					liveActorId="root"
					liveActorRunning={true}
					awaitingReplySince={now}
					liveLane={lane}
				/>,
			);
		});

		const liveRow = container.querySelector<HTMLElement>('[data-row-key="turn:turn-99"]');
		const liveTail = container.querySelector<HTMLElement>("[data-live-stream-tail]");
		expect(liveTail?.getAttribute("data-row-key")).toBe("turn:turn-99");
		const liveTrace = container.querySelector<HTMLElement>('[data-turn-trace="live"]');
		expect(liveTrace?.getAttribute("data-turn-trace-id")).toBe("turn:turn-99");

		// Expand live trace while streaming
		act(() => {
			liveTrace?.querySelector<HTMLButtonElement>("[data-turn-trace-toggle]")?.click();
		});
		expect(liveTrace?.getAttribute("data-turn-trace-expanded")).toBe("true");

		// 2. Turn finishes in liveLane before committed message arrives (inter-channel gap while awaitingReplySince is active)
		act(() => {
			lane.push({ actorId: "root", turnId: "turn-99", kind: "status", text: "completed", ts: now + 300 });
			lane.flushNow();
		});
		act(() => {
			root.render(
				<MessageList
					messages={[ownerMsg]}
					store={store}
					liveActorId="root"
					liveActorRunning={false}
					awaitingReplySince={now}
					liveLane={lane}
				/>,
			);
		});

		const rowBeforeCommit = container.querySelector<HTMLElement>('[data-row-key="turn:turn-99"]');
		expect(rowBeforeCommit).not.toBeNull();
		expect(rowBeforeCommit).toBe(liveRow);
		const standaloneTraceEl = rowBeforeCommit?.querySelector<HTMLElement>('[data-turn-trace="history"]');
		expect(standaloneTraceEl?.getAttribute("data-turn-trace-id")).toBe("turn:turn-99");
		expect(standaloneTraceEl?.getAttribute("data-turn-trace-expanded")).toBe("true");

		// 3. Committed message with meta.turnId="turn-99" lands -> row key, DOM wrapper & expanded state stay identical!
		const committedMsg: WireMessage = {
			id: "msg-committed-99",
			threadId: "main",
			role: "assistant",
			senderId: "root",
			senderName: "Leaf Agent",
			text: "最终已提交回复。",
			createdAt: now + 350,
			meta: { turnId: "turn-99" },
		};
		act(() => {
			root.render(
				<MessageList
					messages={[committedMsg]}
					store={store}
					liveActorId="root"
					liveActorRunning={false}
					awaitingReplySince={null}
					liveLane={lane}
				/>,
			);
		});

		const rowAfterCommit = container.querySelector<HTMLElement>('[data-row-key="turn:turn-99"]');
		expect(rowAfterCommit).toBe(rowBeforeCommit);
		expect(rowAfterCommit?.querySelector('[data-message-id="msg-committed-99"]')).not.toBeNull();
		const committedTraceEl = rowAfterCommit?.querySelector<HTMLElement>('[data-turn-trace="history"]');
		expect(committedTraceEl?.getAttribute("data-turn-trace-id")).toBe("turn:turn-99");
		expect(committedTraceEl?.getAttribute("data-turn-trace-expanded")).toBe("true");

		// 4. Optimistic streaming message -> committed message with same turnId never remounts <article>
		const optimisticTurnMsg: WireMessage = {
			id: "opt:turn-100",
			threadId: "main",
			role: "assistant",
			senderId: "root",
			senderName: "Leaf Agent",
			text: "草稿流式内容",
			createdAt: now + 1000,
			pending: true,
			meta: { turnId: "turn-100" },
		};
		act(() => {
			root.render(
				<MessageList
					messages={[committedMsg, optimisticTurnMsg]}
					store={store}
					liveActorId="root"
					liveActorRunning={false}
					liveLane={lane}
				/>,
			);
		});

		const optRow = container.querySelector<HTMLElement>('[data-row-key="turn:turn-100"]');
		const articleBefore = optRow?.querySelector<HTMLElement>('article[data-message-id="opt:turn-100"]');
		expect(articleBefore).not.toBeNull();

		const committedTurnMsg: WireMessage = {
			...optimisticTurnMsg,
			id: "msg-committed-100",
			text: "已提交完整内容",
			pending: false,
		};
		act(() => {
			root.render(
				<MessageList
					messages={[committedMsg, committedTurnMsg]}
					store={store}
					liveActorId="root"
					liveActorRunning={false}
					liveLane={lane}
				/>,
			);
		});

		const committedRow = container.querySelector<HTMLElement>('[data-row-key="turn:turn-100"]');
		const articleAfter = committedRow?.querySelector<HTMLElement>('article[data-message-id="msg-committed-100"]');
		expect(committedRow).toBe(optRow);
		expect(articleAfter).toBe(articleBefore);
	});

	it("keeps distinct turnId traces separate and merges same-turnId replays with step deduplication", () => {
		const t0 = 1_700_000_000_000;
		const makeToolTrace = (turnId: string, stepId: string, toolText: string, startOffset: number, endOffset: number): TurnTrace => ({
			id: `turn:${turnId}`,
			turnId,
			issueId: null,
			live: false,
			status: "completed",
			startedAt: t0 + startOffset,
			updatedAt: t0 + endOffset,
			steps: [
				{
					id: stepId,
					kind: "tool",
					toolName: "bash",
					text: toolText,
					status: "done",
					ts: t0 + startOffset,
					endTs: t0 + endOffset,
				},
			],
			latestSummary: `执行工具: ${toolText}`,
			streamedTokens: "",
		});

		const t1 = makeToolTrace("bg-1", "step-1", "bash: ctx ps", 100, 150);
		const t1Replay = makeToolTrace("bg-1", "step-2", "bash: ctx issue list", 200, 260);
		const tDistinct = makeToolTrace("bg-2", "step-3", "bash: ctx post --to agent208", 300, 380);
		const tAfter = makeToolTrace("bg-4", "step-4", "bash: ctx status", 600, 640);

		const messages: WireMessage[] = [
			{ id: "m-before", threadId: "main", role: "user", text: "开始吧", createdAt: t0 },
			{ id: "m-after", threadId: "main", role: "assistant", text: "阶段汇报", createdAt: t0 + 500 },
		];

		const items = buildTimeline(messages, true, [t1, t1Replay, tDistinct, tAfter]);
		// Same turnId replays merge; distinct turnIds stay separate (no cross-turn merge).
		expect(items.map((item) => item.kind)).toEqual(["message", "trace", "trace", "message", "trace"]);

		const mergedItem = items[1]!;
		expect(mergedItem.kind).toBe("trace");
		if (mergedItem.kind !== "trace") throw new Error("expected trace item");
		expect(mergedItem.key).toBe("turn:bg-1");
		expect(mergedItem.at).toBe(t0 + 100);
		expect(mergedItem.trace.id).toBe("turn:bg-1");
		expect(mergedItem.trace.startedAt).toBe(t0 + 100);
		expect(mergedItem.trace.updatedAt).toBe(t0 + 260);
		expect(mergedItem.trace.steps.map((s) => s.text)).toEqual(["bash: ctx ps", "bash: ctx issue list"]);
		expect(t1.steps).toHaveLength(1);

		const distinctItem = items[2]!;
		expect(distinctItem.kind).toBe("trace");
		if (distinctItem.kind !== "trace") throw new Error("expected trace item");
		expect(distinctItem.key).toBe("turn:bg-2");

		// Trace separated by a visible message stays distinct
		const trailingItem = items[4]!;
		expect(trailingItem.kind).toBe("trace");
		if (trailingItem.kind !== "trace") throw new Error("expected trailing trace item");
		expect(trailingItem.key).toBe("turn:bg-4");
		expect(trailingItem.trace.steps).toHaveLength(1);
		expect(new Set(items.map((i) => i.key)).size).toBe(items.length);

		// Verify rendered MessageList suppresses orphan silent completed turns in Owner main chat
		// while keeping distinct issue-scoped turnId traces separate (no cross-turn 5s merge)
		const store = new SyncStore();
		const lane = new LiveLaneStore();
		act(() => {
			for (const [idx, toolText] of [
				"ctx ps",
				"ctx issue list",
				"ctx post --to agent208",
			].entries()) {
				const tid = `silent-${idx + 1}`;
				const ts = t0 + 100 * (idx + 1);
				lane.push({ actorId: "root", turnId: tid, kind: "tool_start", toolName: "bash", text: toolText, ts });
				lane.push({ actorId: "root", turnId: tid, kind: "tool_end", toolName: "bash", ts: ts + 40 });
				lane.push({ actorId: "root", turnId: tid, kind: "status", text: "completed", ts: ts + 50 });
			}
			lane.flushNow();
		});
		act(() => {
			root.render(
				<MessageList
					messages={[
						{ id: "m-before", threadId: "main", role: "user", text: "开始吧", createdAt: t0 },
						{ id: "m-after-user", threadId: "main", role: "user", text: "进展如何？", createdAt: t0 + 500 },
					]}
					store={store}
					liveActorId="root"
					liveActorRunning={false}
					liveLane={lane}
				/>,
			);
		});

		// Main chat suppresses completed silent background turns with zero visible assistant reply
		expect(container.querySelectorAll<HTMLElement>('[data-turn-trace="history"]')).toHaveLength(0);

		// Distinct turnIds scoped to an issue thread still render distinctly (no cross-turn merge)
		const issueLane = new LiveLaneStore();
		act(() => {
			for (const [idx, toolText] of ["ctx ps", "ctx issue list", "ctx status"].entries()) {
				const tid = `issue-silent-${idx + 1}`;
				const ts = t0 + 100 * (idx + 1);
				issueLane.push({ actorId: "root", turnId: tid, kind: "tool_start", toolName: "bash", text: toolText, meta: { issueId: "I901" }, ts });
				issueLane.push({ actorId: "root", turnId: tid, kind: "tool_end", toolName: "bash", meta: { issueId: "I901" }, ts: ts + 40 });
				issueLane.push({ actorId: "root", turnId: tid, kind: "status", text: "completed", meta: { issueId: "I901" }, ts: ts + 50 });
			}
			issueLane.flushNow();
		});
		act(() => {
			root.render(
				<MessageList
					activeIssueId="I901"
					messages={[
						{ id: "im-before", threadId: "issue:I901", issueId: "I901", role: "user", text: "开始吧", createdAt: t0 },
					]}
					store={store}
					liveActorId="root"
					liveActorRunning={false}
					liveLane={issueLane}
				/>,
			);
		});

		const historyTraces = container.querySelectorAll<HTMLElement>('[data-turn-trace="history"]');
		expect(historyTraces).toHaveLength(3);
		expect(historyTraces[0]?.getAttribute("data-turn-trace-steps-count")).toBe("1");
		expect(historyTraces[0]?.querySelector("[data-turn-trace-summary]")?.textContent).toContain("1 步");
	});
});
