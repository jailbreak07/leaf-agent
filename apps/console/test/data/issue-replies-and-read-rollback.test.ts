import { afterAll, describe, expect, it, vi } from "vitest";
import { normalizeIssueReplies } from "@/data/issue-replies.ts";
import type { WireMessage } from "@/core/protocol/types.ts";
import { hasIssueRedDot } from "@/core/state/issue-classify.ts";
import { markIssueRead, markIssueUnread } from "@/data/issue-approval.ts";
import { jsonRes, makeIssue, makeStore } from "../helpers/fixtures.ts";

describe("Issue replies internal actor filtering", () => {
	describe("defense-in-depth: normalizeIssueReplies drops leaked internal agent-to-agent rows", () => {
		const BASE_AT = 1_765_000_000_000;

		it("drops internal agent-to-worker, worker-to-agent, and delegate rows even when injected directly in raw JSON",
			() => {
			const rawReplies = [
				{
					id: "85681",
					seq: 85681,
					sender_id: "agent1",
					from: "agent1",
					to: "del-sim-review-1234abcd",
					target_actor_id: "del-sim-review-1234abcd",
					kind: "message",
					about: "I3727",
					text: "LEAKED internal prompt to worker",
					at: BASE_AT + 1000,
				},
				{
					id: "85682",
					seq: 85682,
					sender_id: "del-sim-review-1234abcd",
					target_actor_id: "agent1",
					kind: "issue_say",
					about: "I3727",
					text: "LEAKED worker report to agent1",
					at: BASE_AT + 2000,
				},
				{
					id: "85683",
					seq: 85683,
					senderId: "agent1",
					targetActorId: "del-sim-helper-1",
					kind: "delegate",
					about: "I3727",
					text: "LEAKED delegation payload",
					at: BASE_AT + 3000,
				},
				{
					id: "85684",
					seq: 85684,
					sender_id: "proj1",
					to: "del-sim-helper-2",
					kind: "message",
					about: "I3727",
					text: "LEAKED project to worker message",
					at: BASE_AT + 4000,
				},
			];

			expect(normalizeIssueReplies(rawReplies, "I3727")).toEqual([]);
		});

		it(
			"preserves Owner-authored replies, Owner-targeted replies, system events, and legacy rows " +
				"without explicit recipient",
			() => {
			const rawReplies = [
				{
					id: "101",
					seq: 101,
					sender_id: "user",
					to: "agent1",
					kind: "issue_say",
					about: "I3727",
					text: "Console Owner message",
					at: BASE_AT + 1000,
				},
				{
					id: "102",
					seq: 102,
					sender_id: "im:feishu:ou_owner_123",
					target_actor_id: "agent1",
					kind: "issue_say",
					about: "I3727",
					text: "Feishu IM Owner message",
					at: BASE_AT + 2000,
				},
				{
					id: "103",
					seq: 103,
					sender_id: "owner",
					targetActorId: "agent1",
					kind: "user_message",
					about: "I3727",
					text: "Owner alias message",
					at: BASE_AT + 3000,
				},
				{
					id: "104",
					seq: 104,
					sender_id: "agent1",
					to: "user",
					target_actor_id: "user",
					kind: "issue_say",
					about: "I3727",
					text: "Agent reply to user",
					at: BASE_AT + 4000,
				},
				{
					id: "105",
					seq: 105,
					sender_id: "system",
					to: "agent1",
					kind: "issue.closed",
					about: "I3727",
					text: "Issue closed system event",
					at: BASE_AT + 5000,
				},
				{
					id: "106",
					seq: 106,
					sender_id: "system",
					to: "agent1",
					kind: "alert",
					about: "I3727",
					text: "System alert event",
					at: BASE_AT + 6000,
				},
				{
					id: "107",
					seq: 107,
					sender_id: "agent_worker",
					kind: "report",
					about: "I3727",
					text: "Legacy reply without explicit recipient",
					at: BASE_AT + 7000,
				},
				// Mixed leaked row in the middle of valid replies
				{
					id: "108",
					seq: 108,
					sender_id: "agent1",
					to: "del-sim-secret-worker",
					kind: "message",
					about: "I3727",
					text: "MUST BE DROPPED",
					at: BASE_AT + 8000,
				},
			];

			const normalized = normalizeIssueReplies(rawReplies, "I3727");
			expect(normalized.map((m) => m.id)).toEqual(["inbox:101", "inbox:102", "inbox:103", "inbox:104",
				"inbox:105", "inbox:106", "inbox:107"]);
			expect(normalized.map((m) => m.role)).toEqual(["user", "user", "user", "assistant", "system", "system", "agent"]);
			expect(normalized.some((m) => m.text.includes("MUST BE DROPPED"))).toBe(false);
		});

		it("preserves summary-less issue.closed system events even when text is empty ( F18)", () => {
			const rawReplies = [
				{
					id: "201",
					seq: 201,
					sender_id: "user",
					to: "user",
					kind: "issue.closed",
					about: "I3727",
					text: "first",
					at: BASE_AT + 1000,
				},
				{
					id: "202",
					seq: 202,
					sender_id: "user",
					to: "user",
					kind: "issue.closed",
					about: "I3727",
					text: "",
					at: BASE_AT + 2000,
				},
			];

			const normalized = normalizeIssueReplies(rawReplies, "I3727");
			expect(normalized.length).toBe(2);
			expect(normalized.map((m) => [m.kind, m.text])).toEqual([
				["issue.closed", "first"],
				["issue.closed", ""],
			]);
		});
	});

	afterAll(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
	});
});

describe("Owner unread state rollback on failed read", () => {
	const fail = async () => { throw new Error("offline"); };

	it("restores unread state and only newly seen messages after a failed read across SSE updates", async () => {
		const issue = makeIssue({ id: "I4954", lastReadSeq: 1, lastReadAt: 10, latestUnreadSeq: 3,
			hasUnseenDelayed: true, manualUnread: true });
		const messages: WireMessage[] = [1, 2, 3].map(n => ({
			id: "inbox:" + n, issueId: issue.id, threadId: "issue:I4954", role: "assistant", text: "reply",
				createdAt: n, seenAt: n === 1 ? 10 : null,
		}));
		const store = makeStore({ openIssues: [issue], recentMessages: messages });
		const pending = markIssueRead(issue.id, { lastReadSeq: 3, lastReadAt: 30, clearManualUnread: true },
			{ store, fetchImpl: fail });
		expect(hasIssueRedDot(store.getIssueById(issue.id))).toBe(false);
		expect(store.messages.get("inbox:2")?.seenAt).toBe(30);
		store.applyBatch([
			{ seq: 11, entityType: "issue", entityId: issue.id, op: "upsert", payload: makeIssue({
				id: issue.id, title: "SSE", priority: 0, latestUnreadSeq: 4 }) },
			{ seq: 12, entityType: "message", entityId: "inbox:3", op: "upsert", payload: { ...messages[2]!,
				text: "changed", seenAt: 40 } },
		]);
		await expect(pending).rejects.toThrow("offline");
		expect(store.getIssueById(issue.id)).toMatchObject({ title: "SSE", priority: 0, latestUnreadSeq: 4,
			lastReadSeq: 1, lastReadAt: 10, manualUnread: true });
		expect(store.messages.get("inbox:1")?.seenAt).toBe(10);
		expect(store.messages.get("inbox:2")?.seenAt).toBeNull();
		expect(store.messages.get("inbox:3")).toMatchObject({ seenAt: 40, text: "changed" });
	});

	it("restores the dot for automatic reads and keeps an intervening manual flag", async () => {
		const issue = makeIssue({ id: "I4955", lastReadSeq: 3, latestUnreadSeq: 3, hasUnseenDelayed: true });
		const store = makeStore({ openIssues: [issue] });
		const pending = markIssueRead(issue.id, { lastReadSeq: 3, clearManualUnread: false }, { store, fetchImpl: fail });
		expect(hasIssueRedDot(store.getIssueById(issue.id))).toBe(false);
		store.patchIssueOwnerStateOptimistic(issue.id, { flagged: true });
		await expect(pending).rejects.toThrow("offline");
		expect(store.getIssueById(issue.id)).toMatchObject({ hasUnseenDelayed: true, flagged: true });
		expect(hasIssueRedDot(store.getIssueById(issue.id))).toBe(true);
	});

	it("rolls back tab-only edits independently of later tab timestamps even without a manual mutation epoch",
		async () => {
		const issue = makeIssue({ id: "I4956", tabSeenAt: { chat: 1 } });
		const store = makeStore({ openIssues: [issue] });
		const pending = markIssueRead(issue.id, { tabSeen: { chat: 2, plan: 3, files: 4 } }, { store, fetchImpl: fail });
		expect(store.getIssueById(issue.id)?.tabSeenAt).toEqual({ chat: 2, plan: 3, files: 4 });
		store.upsertIssue({ ...issue, tabSeenAt: { files: 5, timeline: 6 } });
		await expect(pending).rejects.toThrow("offline");
		expect(store.getIssueById(issue.id)?.tabSeenAt).toEqual({ chat: 1, files: 5, timeline: 6 });
	});

	it("undoes manual unread without overwriting newer issue data or superseding a later manual mutation", async () => {
		const issue = makeIssue({ id: "I4957", manualUnread: false });
		const store = makeStore({ openIssues: [issue] });
		const pending = markIssueUnread(issue.id, { store, fetchImpl: fail });
		expect(hasIssueRedDot(store.getIssueById(issue.id))).toBe(true);
		store.upsertIssue(makeIssue({ id: issue.id, title: "updated", lastReadSeq: 7, lastReadAt: 70 }));
		await expect(pending).rejects.toThrow("offline");
		expect(store.getIssueById(issue.id)).toMatchObject({ manualUnread: false, title: "updated",
			lastReadSeq: 7, lastReadAt: 70 });
		const first = markIssueUnread(issue.id, { store, fetchImpl: fail });
		const second = markIssueUnread(issue.id, { store, fetchImpl: async () => jsonRes({}) });
		await expect(first).rejects.toThrow("offline");
		await second;
		expect(store.getIssueById(issue.id)?.manualUnread).toBe(true);
	});

	afterAll(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
	});
});
