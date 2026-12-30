import { expect, it } from "vitest";
import type { WireMessage } from "@/core/protocol/types.ts";
import type { TurnTrace } from "@/core/state/turn-trace.ts";
import { mergeIssueMessages } from "@/data/issue-replies.ts";
import { isQueuedMessageSettled } from "@/features/chat/chat-pane-helpers.ts";
import { buildTimeline } from "@/features/chat/timeline.ts";
import { makeStore } from "../helpers/fixtures.ts";

it.each([null, "I42"])("keeps queued inputs before their trace and reply, live and reloaded (issue %s)", issueId => {
	const threadId = issueId ?? "main", key = issueId ? `issue:${issueId}` : threadId;
	const store = makeStore();
	const question = (seq: number, createdAt: number, readAt?: number): WireMessage => ({
		id: `inbox:${seq}`, seq, threadId, issueId, text: `question ${seq}`, role: "user", createdAt,
		clientMutationId: String(seq), receipt: { replyId: `inbox:${seq}`, deliveredAt: createdAt, readerId: "root", readAt },
	});
	const reply = (seq: number, createdAt: number): WireMessage => ({
		id: `inbox:${seq}`, seq, threadId, issueId, text: `reply ${seq}`, role: "assistant", senderId: "root", createdAt,
	});
	const sync = (payload: WireMessage) => store.applyAction({
		seq: store.appliedSeq + 1, entityType: "message", entityId: payload.id, op: "upsert", payload,
	});
	const previous = reply(11, 200), current = reply(12, 250);
	sync(question(9, 150));
	sync(question(10, 160));
	sync(previous);
	expect(isQueuedMessageSettled(store.getThreadMessages(key), "9")).toBe(Boolean(issueId));
	const a = question(9, 150, 220), b = question(10, 160, 220);
	sync(b);
	expect(isQueuedMessageSettled(store.getThreadMessages(key), "9")).toBe(Boolean(issueId));
	sync(a);
	expect(isQueuedMessageSettled(store.getThreadMessages(key), "9")).toBe(true);
	const woken = question(10, 160);
	woken.receipt = { ...woken.receipt, wokenAt: 210, readAt: undefined };
	expect(isQueuedMessageSettled([woken], "10")).toBe(true);
	const trace: TurnTrace = { id: "second", turnId: "second", issueId, live: true, status: "running",
		startedAt: 220, updatedAt: 230, steps: [], latestSummary: null, streamedTokens: "" };
	const timeline = (messages: readonly WireMessage[]) => buildTimeline(messages, true, [trace])
		.map(item => item.kind === "message" ? item.msg.text : item.kind);
	// Only main chat moves the previous turn's reply ahead of its queued inputs.
	const expected = issueId ? ["question 9", "question 10", "reply 11", "trace"] : ["reply 11", "question 9", "question 10", "trace"];
	expect(timeline(store.getThreadMessages(key))).toEqual(expected);
	sync(current);
	sync(a);
	sync(b);
	expected.push("reply 12");
	expect(timeline(store.getThreadMessages(key))).toEqual(expected);
	const history = [a, b, previous, current];
	const cold = makeStore({ recentMessages: history }).getThreadMessages(key);
	expect(timeline(cold)).toEqual(expected);
	if (issueId) expect(timeline(mergeIssueMessages(history, [current]))).toEqual(expected);
	else {
		const paged = makeStore({ recentMessages: [previous, current] });
		paged.prependFeedMessages([a, b].map(m => ({
			kind: "user", ref: m.id, seq: m.seq!, text: m.text, at: m.createdAt, from: "user", to: "root", receipt: m.receipt,
		})));
		expect(timeline(paged.getThreadMessages(key))).toEqual(expected);
	}
});

it("keeps only explicitly answered main inputs above a mid-turn report", () => {
	const asked: WireMessage = { id: "inbox:7", threadId: "main", text: "asked", role: "user", createdAt: 100, receipt: { readAt: 300 } };
	const queued = { ...asked, id: "inbox:8", text: "queued", createdAt: 110 };
	const answer: WireMessage = { id: "inbox:9", threadId: "main", role: "assistant", text: "answer", createdAt: 200, meta: { replyTo: asked.id } };
	const store = makeStore({ recentMessages: [asked, queued, answer] });
	expect(store.getThreadMessages("main").map(m => m.id)).toEqual([asked.id, answer.id, queued.id]);
});

it("keeps a delayed receipt update from burying later main-chat input or the final reply", () => {
	const burst = Array.from({ length: 340 }, (_, index): WireMessage => ({
		id: `inbox:${index + 1}`, seq: index + 1, threadId: "main", role: "user", text: `BURST_MSG_${index + 1}`,
		createdAt: 1_000 + index, receipt: index < 64 ? { readAt: 5_000 + index } : { readAt: null },
	}));
	const finalReply: WireMessage = { id: "reply:340", threadId: "main", role: "assistant", text: "FINAL_REPLY_340", createdAt: 2_000 };
	const messages = makeStore({ recentMessages: [...burst, finalReply] }).getThreadMessages("main");
	expect(messages.at(-1)?.text).toBe("FINAL_REPLY_340");
	expect(messages.slice(-10).filter(message => message.role === "user").map(message => message.text)).toEqual(
		Array.from({ length: 9 }, (_, index) => `BURST_MSG_${index + 332}`),
	);
});

it("preserves the whole queue through a partial claim and converges with replay after rollback", () => {
	const burst = Array.from({ length: 340 }, (_, i): WireMessage => ({
		id: `inbox:${i + 1}`, seq: i + 1, threadId: "main", role: "user", text: String(i + 1), createdAt: i + 1,
		receipt: { replyId: `inbox:${i + 1}`, deliveredAt: i + 1 },
	}));
	const live = makeStore({ recentMessages: burst }), replay = makeStore({ recentMessages: burst });
	const upsert = (payload: WireMessage, seq: number) => ({
		seq, entityType: "message" as const, entityId: payload.id, op: "upsert" as const, payload,
	});
	const head = burst.slice(0, 64);
	const claim = head.map((m, i) => upsert({ ...m, receipt: { ...m.receipt, readAt: 341 } }, live.appliedSeq + i + 1));
	for (const action of claim) live.applyAction(action);
	expect(live.getThreadMessages().map(m => m.id)).toEqual(burst.map(m => m.id));
	expect(live.getThreadMessages().filter(m => m.receipt?.readAt === 341)).toHaveLength(head.length);

	const reply = upsert({ id: "answer", threadId: "main", role: "assistant", text: "FINAL_REPLY", createdAt: 342 }, live.appliedSeq + 1);
	live.applyAction(reply);
	const rollback = head.map((m, i) => upsert(m, live.appliedSeq + i + 1));
	for (const action of rollback) live.applyAction(action);
	// A tab replaying after release sees the current unread projection even for the claim events.
	replay.applyBatch([...claim.map((a, i) => ({ ...a, payload: head[i]! })), reply, ...rollback]);
	expect(replay.appliedSeq).toBe(live.appliedSeq);
	expect(live.getThreadMessages()).toEqual([...burst, reply.payload]);
	expect(replay.getThreadMessages()).toEqual(live.getThreadMessages());
});

it("reconciles a confirmed optimistic issue input by inbox sequence despite a missing mutation ID and clock skew", () => {
	const scope = { issueId: "example", threadId: "issue:example" }, store = makeStore();
	store.addOptimisticMessage("ask", { ...scope, id: "opt:ask", role: "user", text: "again", createdAt: 500_000 });
	store.confirmOptimistic("ask", 40, 21);
	const input: WireMessage = { ...scope, id: "inbox:21", role: "user", createdAt: 100, text: "again", receipt: { readAt: 300 } };
	const answer: WireMessage = { ...scope, id: "inbox:23", role: "assistant", createdAt: 200, text: "answer" };
	const earlier = { ...input, id: "inbox:19", createdAt: 90 };
	const thread = store.getThreadMessages(scope.threadId);
	expect(mergeIssueMessages([answer, earlier], thread).map(m => m.id)).toEqual([earlier.id, "opt:ask", answer.id]);
	const messages = mergeIssueMessages([answer, earlier, input], thread);
	expect(messages.map(m => m.id)).toEqual([earlier.id, input.id, answer.id]);
	expect(buildTimeline(messages).map(m => m.at)).toEqual([90, 100, 200]);
});
