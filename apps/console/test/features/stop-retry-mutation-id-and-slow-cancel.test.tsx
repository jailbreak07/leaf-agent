// @vitest-environment jsdom
import type { BootstrapResponse, WireActor, WireMessage } from "@/core/protocol/types.ts";
import { resetWorkspaceDrafts } from "@/core/state/draft-attachments.ts";
import {
	draftKeyForIssue,
	draftKeyForThread,
	readDraftState,
	resetDraftMemory,
	writeDraftQuote,
} from "@/core/state/drafts.ts";
import { coldCache } from "@/data/cold-cache.ts";
import { LiveLaneStore } from "@/data/live-lane.ts";
import { SyncStore } from "@/data/sync-store.ts";
import { BranchConversation } from "@/features/chat/BranchConversation.tsx";
import { ChatPane } from "@/features/chat/ChatPane.tsx";
import { ToastHost } from "@/ui/feedback/Toast.tsx";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

let container: HTMLDivElement;
let root: Root;

interface PendingReq {
	url: string;
	method: string;
	body: Record<string, unknown>;
	signal?: AbortSignal | null;
	resolve: (res: Response) => void;
	reject: (err: unknown) => void;
}

const jsonRes = (data: unknown, status = 200) =>
	new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });

function createControlledNetwork(onRounds?: () => unknown) {
	const pending: PendingReq[] = [];
	const fetchImpl = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
		const url = String(input), method = (init?.method ?? "GET").toUpperCase();
		if (method === "GET") {
			if (/^\/api\/issues\/[^/]+$/.test(url)) return Promise.resolve(jsonRes({ ok: true, replies: [] }));
			if (url.includes("/rounds")) return Promise.resolve(jsonRes(onRounds ? onRounds() : { ok: true, rounds: [] }));
			return Promise.resolve(jsonRes({ ok: true, feed: [] }));
		}
		const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
		return new Promise<Response>((resolve, reject) => {
			pending.push({ url, method, body, signal: init?.signal, resolve, reject });
		});
	});
	vi.spyOn(globalThis, "fetch").mockImplementation(fetchImpl as unknown as typeof fetch);
	return { fetchImpl: fetchImpl as unknown as typeof fetch, spy: fetchImpl, pending };
}

async function flush(ms = 0): Promise<void> {
	await act(async () => {
		if (ms > 0) await vi.advanceTimersByTimeAsync(ms);
		for (let i = 0; i < 8; i++) await Promise.resolve();
	});
}

function typeDraft(text: string): void {
	const ta = container.querySelector<HTMLTextAreaElement>("textarea")!;
	expect(ta).toBeTruthy();
	act(() => {
		Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(ta, text);
		ta.dispatchEvent(new Event("input", { bubbles: true }));
	});
}

function click(selector: string, index = 0): void {
	const btn = container.querySelectorAll<HTMLButtonElement>(selector)[index];
	expect(btn, `Expected button ${selector}[${index}]`).toBeTruthy();
	act(() => btn!.click());
}

function makeBootstrap(issueId: string | null, extraMessages: WireMessage[] = []): BootstrapResponse {
	const now = Date.now();
	return {
		epoch: "ep-1",
		dbEpoch: "db-1",
		minSeq: 1,
		seq: 10,
		serverTime: now,
		build: "test",
		actors: [{ id: "agent1", name: "Master", kind: "root", status: "idle", updatedAt: now }],
		openIssues: issueId
			? [{ id: issueId, num: 5237, title: "停止与重试", state: "doing", status: "doing", priority: 1,
				updatedAt: now, hasArtifacts: false, artifactCount: 0, sources: [] } as BootstrapResponse["openIssues"][number]]
			: [],
		issueDeps: [],
		recentMessages: [
			{
				id: "inbox:1",
				seq: 1_000_000_001,
				threadId: issueId ? `issue:${issueId}` : "main",
				issueId,
				role: "assistant",
				senderName: "Master",
				text: "请确认下一步操作细节。",
				createdAt: now - 5_000,
			},
			...extraMessages,
		],
		unreadRepliesCount: 0,
	};
}

function pushMessageEcho(store: SyncStore, seq: number, inboxSeq: number, issueId: string | null,
	cmid: string, text: string): void {
	act(() => {
		store.applyAction({
			seq,
			ts: Date.now(),
			entityType: "message",
			entityId: `inbox:${inboxSeq}`,
			op: "upsert",
			clientMutationId: cmid,
			payload: {
				id: `inbox:${inboxSeq}`,
				seq: 1_000_000_000 + inboxSeq,
				threadId: issueId ? `issue:${issueId}` : "main",
				issueId,
				role: "user",
				senderId: "user",
				senderName: "你",
				text,
				createdAt: Date.now(),
				clientMutationId: cmid,
			},
		} as Parameters<SyncStore["applyAction"]>[0]);
	});
}

beforeEach(() => {
	window.localStorage.clear();
	coldCache.clear();
	resetWorkspaceDrafts(true);
	container = document.createElement("div");
	document.body.appendChild(container);
	root = createRoot(container);
});

afterEach(() => {
	act(() => root.unmount());
	container.remove();
	vi.restoreAllMocks();
	vi.useRealTimers();
});

describe.each([null, "I5237"])("stop + retry quoted message while preserving draft B (issueId=%s)", (issueId) => {
	const draftKey = issueId ? draftKeyForIssue(issueId) : draftKeyForThread("main");
	const sayPath = issueId ? `/api/issues/${issueId}/say` : "/api/say";

	it(
		"rotates clientMutationId after confirmed Stop (including across reload), preserves quote and " +
			"draft B, and sends once",
		async () => {
		vi.useFakeTimers();
		const net = createControlledNetwork();
		const store = new SyncStore();
		store.hydrate(makeBootstrap(issueId));
		const lane = new LiveLaneStore();

		act(() => root.render(<><ChatPane store={store} liveLane={lane} issueId={issueId} liveActorId="agent1"
			fetchImpl={net.fetchImpl} /><ToastHost /></>));
		await flush();

		// Quote assistant reply, send message A, then type draft B before receipt arrives
		click("[data-message-quote]");
		typeDraft("消息A：带引用的原始指令");
		click("[data-chat-send]");
		await flush();
		expect(net.pending[0]?.url).toBe(sayPath);
		const cmidA1 = String(net.pending[0]!.body.clientMutationId);
		const bodyA = String(net.pending[0]!.body.text);
		expect(bodyA).toContain("请确认下一步操作细节。");
		expect(bodyA).toContain("消息A：带引用的原始指令");

		typeDraft("草稿B：尚未发送的下一条想法");
		expect(readDraftState(draftKey).text).toBe("草稿B：尚未发送的下一条想法");

		// Click Stop; server confirms cancellation/fencing of cmidA1
		click("[data-chat-stop]");
		expect(net.pending[0]!.signal?.aborted).toBe(true);
		const stopReq = net.pending.find((r) => r.url === "/api/agents/agent1/interrupt")!;
		expect(stopReq.body).toMatchObject({ clientMutationIds: [cmidA1] });
		stopReq.resolve(jsonRes({ ok: true, data: { reason: "cancelled", cancelled: 1, fenced: 1 } }));
		await flush();

		// Simulate full page reload: cancelled flag + quote + draft B all persist
		act(() => root.unmount());
		resetDraftMemory();
		root = createRoot(container);
		const reloadedStore = new SyncStore();
		reloadedStore.hydrate(makeBootstrap(issueId));
		act(() => root.render(<><ChatPane store={reloadedStore} liveLane={new LiveLaneStore()}
			issueId={issueId} liveActorId="agent1" fetchImpl={net.fetchImpl} /><ToastHost /></>));
		await flush();

		expect(container.querySelector("textarea")!.value).toBe("草稿B：尚未发送的下一条想法");
		const retryCard = container.querySelector("[data-composer-error]");
		expect(retryCard?.textContent).toContain("消息A：带引用的原始指令");

		// Click Retry once -> rotates to fresh cmidA2 without touching draft B
		click("[data-chat-error-retry]");
		await flush();
		const sayReqs = net.pending.filter((r) => r.url === sayPath);
		expect(sayReqs).toHaveLength(2);
		const retryReq = sayReqs[1]!;
		const cmidA2 = String(retryReq.body.clientMutationId);
		expect(cmidA2).not.toBe(cmidA1);
		expect(retryReq.body.text).toBe(bodyA);

		retryReq.resolve(jsonRes({ ok: true, seq: 15, inboxSeq: 105 }));
		await flush();
		expect(container.querySelector("[data-composer-error]")).toBeNull();
		expect(readDraftState(draftKey).text).toBe("草稿B：尚未发送的下一条想法");
		expect(container.querySelector("textarea")!.value).toBe("草稿B：尚未发送的下一条想法");
	});

	it(
		"handles rapid continuous Stop -> Retry clicks while /interrupt is still in flight and late pre-cancel echo arrives",
		async () => {
		vi.useFakeTimers();
		const net = createControlledNetwork();
		const store = new SyncStore();
		store.hydrate(makeBootstrap(issueId));

		act(() => root.render(<><ChatPane store={store} issueId={issueId} liveActorId="agent1"
			fetchImpl={net.fetchImpl} /><ToastHost /></>));
		await flush();

		click("[data-message-quote]");
		typeDraft("连续点击消息A");
		click("[data-chat-send]");
		await flush();
		const cmidA1 = String(net.pending[0]!.body.clientMutationId);

		typeDraft("保留草稿B");

		// Click Stop (twice rapidly) and immediately click Retry BEFORE /interrupt resolves
		click("[data-chat-stop]");
		if (container.querySelector("[data-chat-stop]")) click("[data-chat-stop]");
		const interruptReqs = net.pending.filter((r) => r.url === "/api/agents/agent1/interrupt");
		expect(interruptReqs).toHaveLength(1);

		// Late pre-cancel SSE echo of cmidA1 arrives while /interrupt is in flight -> must NOT wipe retry card or draft B
		pushMessageEcho(store, 11, 88, issueId, cmidA1, String(net.pending[0]!.body.text));
		await flush();
		expect(container.querySelector("[data-chat-error-retry]")).not.toBeNull();

		// Immediately click Retry while /interrupt is still pending
		click("[data-chat-error-retry]");
		await flush();
		const sayReqs = net.pending.filter((r) => r.url === sayPath);
		expect(sayReqs).toHaveLength(2);
		const cmidA2 = String(sayReqs[1]!.body.clientMutationId);
		expect(cmidA2).not.toBe(cmidA1);

		// Now delayed /interrupt finishes -> cleans up stale cmidA1 echo and leaves cmidA2 + draft B intact
		interruptReqs[0]!.resolve(jsonRes({ ok: true, data: { reason: "cancelled", cancelled: 1, fenced: 1 } }));
		sayReqs[1]!.resolve(jsonRes({ ok: true, seq: 16, inboxSeq: 106 }));
		await flush();

		expect(store.getThreadMessages(issueId ? `issue:${issueId}` : "main").some((m) => m.clientMutationId ===
			cmidA1)).toBe(false);
		expect(store.getThreadMessages(issueId ? `issue:${issueId}` : "main").some((m) => m.clientMutationId ===
			cmidA2)).toBe(true);
		expect(container.querySelector("textarea")!.value).toBe("保留草稿B");
	});

	it(
		"auto-rotates once on 409 cancelled error after unconfirmed reload, while reusing original " +
			"cmid on pure lost-receipt 504",
		async () => {
		vi.useFakeTimers();
		const net = createControlledNetwork();
		const store = new SyncStore();
		store.hydrate(makeBootstrap(issueId));

		act(() => root.render(<><ChatPane store={store} issueId={issueId} liveActorId="agent1"
			fetchImpl={net.fetchImpl} /><ToastHost /></>));
		await flush();

		// 1. Pure lost receipt (504 without Stop): Retry MUST reuse the exact original cmid
		typeDraft("仅丢回执不重发");
		click("[data-chat-send]");
		await flush();
		const lostCmid = String(net.pending[0]!.body.clientMutationId);
		net.pending[0]!.resolve(jsonRes({ error: { message: "Gateway Timeout" } }, 504));
		await flush(1_000);
		expect(net.pending[1]!.body.clientMutationId).toBe(lostCmid);
		net.pending[1]!.resolve(jsonRes({ ok: true, seq: 12, inboxSeq: 90, deduplicated: true }));
		await flush();

		// 2. Stop sent, page reloads BEFORE /interrupt response arrives, server already fenced cmid -> 409 auto-rotates once
		click("[data-message-quote]");
		typeDraft("重开页面后命中409自动轮换");
		click("[data-chat-send]");
		await flush();
		const fencedSay = net.pending[net.pending.length - 1]!;
		const fencedCmid = String(fencedSay.body.clientMutationId);
		typeDraft("重开页面保留草稿B");
		click("[data-chat-stop]");

		// Reload before /interrupt resolves
		act(() => root.unmount());
		resetDraftMemory();
		root = createRoot(container);
		const store2 = new SyncStore();
		store2.hydrate(makeBootstrap(issueId));
		act(() => root.render(<><ChatPane store={store2} issueId={issueId} liveActorId="agent1"
			fetchImpl={net.fetchImpl} /><ToastHost /></>));
		await flush();

		click("[data-chat-error-retry]");
		await flush();
		const firstRetry = net.pending[net.pending.length - 1]!;
		expect(firstRetry.body.clientMutationId).toBe(fencedCmid);
		firstRetry.resolve(jsonRes({ error: { code: "CONFLICT", message: "Chat input was cancelled before delivery" } },
			409));
		await flush();

		const rotatedRetry = net.pending[net.pending.length - 1]!;
		expect(rotatedRetry.url).toBe(sayPath);
		expect(rotatedRetry.body.clientMutationId).not.toBe(fencedCmid);
		rotatedRetry.resolve(jsonRes({ ok: true, seq: 20, inboxSeq: 120 }));
		await flush();

		expect(container.querySelector("[data-composer-error]")).toBeNull();
		expect(container.querySelector("textarea")!.value).toBe("重开页面保留草稿B");
	});
});

describe("BranchConversation stop + retry rotation & 409 recovery", () => {
	it("rotates cancelled branch send on retry and recovers from 409 cancelled fence", async () => {
		vi.useFakeTimers();
		const net = createControlledNetwork();
		const store = new SyncStore();
		const worker: WireActor = { id: "w-branch", name: "Worker Branch", kind: "worker", status: "idle",
			updatedAt: Date.now() };
		store.hydrate({ ...makeBootstrap(null), actors: [worker] });

		const branchKey = draftKeyForThread("actor:w-branch");
		act(() => { writeDraftQuote(branchKey, { scopeKey: branchKey, sourceMessageId: "m-1",
			authorLabel: "Worker Branch", excerpt: "上一轮分支结论" }); });
		act(() => root.render(<><BranchConversation actor={worker} store={store} /><ToastHost /></>));
		await flush();

		typeDraft("分支消息A");
		click("[data-chat-send]");
		await flush();
		const say1 = net.pending.find((r) => r.url === "/api/say")!;
		const cmid1 = String(say1.body.clientMutationId);

		typeDraft("分支草稿B");
		click("[data-chat-stop]");
		const stopReq = net.pending.find((r) => r.url === "/api/agents/w-branch/interrupt")!;
		stopReq.resolve(jsonRes({ ok: true, data: { reason: "cancelled", cancelled: 1, fenced: 1 } }));
		await flush();

		click("[data-chat-error-retry]");
		await flush();
		const say2 = net.pending[net.pending.length - 1]!;
		expect(say2.body.clientMutationId).not.toBe(cmid1);
		say2.resolve(jsonRes({ ok: true, inboxSeq: 301 }));
		await flush();
		expect(container.querySelector("textarea")!.value).toBe("分支草稿B");

		// Also verify 409 cancelled recovery after unconfirmed reload in BranchConversation
		act(() => { writeDraftQuote(branchKey, { scopeKey: branchKey, sourceMessageId: "m-2",
			authorLabel: "Worker Branch", excerpt: "第二段引用" }); });
		await flush();
		typeDraft("分支409恢复A");
		click("[data-chat-send]");
		await flush();
		const say3 = net.pending[net.pending.length - 1]!;
		const cmid3 = String(say3.body.clientMutationId);
		typeDraft("分支409草稿B");
		click("[data-chat-stop]");
		act(() => root.unmount());
		resetDraftMemory();
		root = createRoot(container);
		const store2 = new SyncStore();
		store2.hydrate({ ...makeBootstrap(null), actors: [worker] });
		act(() => root.render(<><BranchConversation actor={worker} store={store2} /><ToastHost /></>));
		await flush();
		click("[data-chat-error-retry]");
		await flush();
		const retryFirst = net.pending[net.pending.length - 1]!;
		expect(retryFirst.body.clientMutationId).toBe(cmid3);
		retryFirst.resolve(jsonRes({ error: { code: "CONFLICT", message: "Chat input was cancelled before delivery" } },
			409));
		await flush();
		const retryRotated = net.pending[net.pending.length - 1]!;
		expect(retryRotated.body.clientMutationId).not.toBe(cmid3);
		retryRotated.resolve(jsonRes({ ok: true, inboxSeq: 302 }));
		await flush();
		expect(container.querySelector("textarea")!.value).toBe("分支409草稿B");
	});

	it(
		"suppresses late echo from Branch DOM on confirmed cancel (both pre- and post-confirm) and " +
			"reconciles on unconfirmed cancel",
		async () => {
		vi.useFakeTimers();
		let roundsPayload: unknown = { ok: true, rounds: [] };
		const net = createControlledNetwork(() => roundsPayload);
		const store = new SyncStore();
		const worker: WireActor = { id: "w-branch", name: "Worker Branch", kind: "worker", status: "idle",
			updatedAt: Date.now() };
		store.hydrate({ ...makeBootstrap(null), actors: [worker] });

		const branchKey = draftKeyForThread("actor:w-branch");
		act(() => { writeDraftQuote(branchKey, { scopeKey: branchKey, sourceMessageId: "m-1",
			authorLabel: "Worker Branch", excerpt: "分支前文" }); });
		act(() => root.render(<><BranchConversation actor={worker} store={store} /><ToastHost /></>));
		await flush();

		// 1. Pre-confirm late echo: cancel POST, inject while /interrupt is in flight, then confirm /interrupt &
		// refresh rounds
		typeDraft("取消前迟到消息88");
		click("[data-chat-send]");
		await flush();
		const say88 = net.pending[net.pending.length - 1]!;
		const cmid88 = String(say88.body.clientMutationId);
		const text88 = String(say88.body.text);
		typeDraft("分支保留草稿B");
		click("[data-chat-stop]");
		expect(say88.signal?.aborted).toBe(true);
		const stop88 = net.pending.find((r) => r.url === "/api/agents/w-branch/interrupt")!;

		pushMessageEcho(store, 11, 88, null, cmid88, text88);
		roundsPayload = { ok: true, rounds: [], directMessages: [{ ref: "inbox:88", from: "user",
			at: Date.now(), text: text88 }] };
		stop88.resolve(jsonRes({ ok: true, data: { reason: "cancelled", cancelled: 1, fenced: 1 } }));
		act(() => { coldCache.invalidate("rounds:w-branch"); });
		await flush();

		expect(store.deletedMessages.has("inbox:88")).toBe(true);
		expect(container.querySelector('[data-branch-message="inbox:88"]')).toBeNull();
		expect(container.querySelector("[data-chat-error-retry]")).not.toBeNull();
		expect(container.querySelector("textarea")!.value).toBe("分支保留草稿B");

		// Dismiss first retry card, then test 2. Post-confirm late echo: /interrupt confirms FIRST, then late echo +
		// rounds refresh arrive
		click('button[aria-label="移除此重试记录"]');
		act(() => { writeDraftQuote(branchKey, { scopeKey: branchKey, sourceMessageId: "m-2",
			authorLabel: "Worker Branch", excerpt: "第二条引用" }); });
		await flush();
		typeDraft("确认后迟到消息89");
		click("[data-chat-send]");
		await flush();
		const say89 = net.pending[net.pending.length - 1]!;
		const cmid89 = String(say89.body.clientMutationId);
		const text89 = String(say89.body.text);
		typeDraft("分支保留草稿C");
		click("[data-chat-stop]");
		const stop89 = net.pending[net.pending.length - 1]!;
		stop89.resolve(jsonRes({ ok: true, data: { reason: "cancelled", cancelled: 1, fenced: 1 } }));
		await flush();

		pushMessageEcho(store, 12, 89, null, cmid89, text89);
		roundsPayload = { ok: true, rounds: [{ id: 1, at: Date.now(), trigger: { messages: [{
			ref: "inbox:89", from: "user", at: Date.now(), text: text89 }] } }] };
		act(() => { coldCache.invalidate("rounds:w-branch"); });
		await flush();

		expect(store.deletedMessages.has("inbox:89")).toBe(true);
		expect(container.querySelector('[data-branch-message="inbox:89"]')).toBeNull();
		expect(container.querySelector("textarea")!.value).toBe("分支保留草稿C");

		// Retrying sends rotated cmid -> renders while and remain suppressed
		click("[data-chat-error-retry]");
		await flush();
		const retry90 = net.pending[net.pending.length - 1]!;
		expect(retry90.body.clientMutationId).not.toBe(cmid89);
		roundsPayload = {
			ok: true,
			rounds: [{ id: 1, at: Date.now(), trigger: { messages: [{ ref: "inbox:89", from: "user",
				at: Date.now(), text: text89 }, { ref: "inbox:90", from: "user", at: Date.now(), text: text89 }] } }],
		};
		retry90.resolve(jsonRes({ ok: true, inboxSeq: 90 }));
		await flush();
		expect(container.querySelector('[data-branch-message="inbox:89"]')).toBeNull();
		expect(container.querySelector('[data-branch-message="inbox:90"]')).not.toBeNull();
		expect(container.querySelector("textarea")!.value).toBe("分支保留草稿C");

		// 3. Unconfirmed cancel (no_active_turn because server already delivered ): late echo clears restored draft
		// and refreshes rounds
		typeDraft("未确认取消实际已送达91");
		click("[data-chat-send]");
		await flush();
		const say91 = net.pending[net.pending.length - 1]!;
		const cmid91 = String(say91.body.clientMutationId);
		click("[data-chat-stop]");
		const stop91 = net.pending[net.pending.length - 1]!;
		stop91.resolve(jsonRes({ ok: true, data: { reason: "no_active_turn" } }));
		await flush();
		expect(container.querySelector("textarea")!.value).toBe("未确认取消实际已送达91");

		roundsPayload = { ok: true, rounds: [], directMessages: [{ ref: "inbox:91", from: "user",
			at: Date.now(), text: "未确认取消实际已送达91" }] };
		pushMessageEcho(store, 13, 91, null, cmid91, "未确认取消实际已送达91");
		await flush();
		expect(container.querySelector("textarea")!.value).toBe("");
		expect(container.querySelector('[data-branch-message="inbox:91"]')).not.toBeNull();
	});
});

describe.each([null, "I5238"])(
	"delayed Stop bounds throughInboxSeq and preserves next message B, live turn, quote & draft (issueId=%s)",
		(issueId) => {
	const sayPath = issueId ? `/api/issues/${issueId}/say` : "/api/say";

	it(
		"bounds Stop with throughInboxSeq + observedTurnId, ignores stale turn-a interrupt on turn-b, " +
			"and survives Stop failure",
		async () => {
		vi.useFakeTimers();
		const net = createControlledNetwork();
		const store = new SyncStore();
		store.hydrate(makeBootstrap(issueId));
		const lane = new LiveLaneStore();

		act(() => root.render(<><ChatPane store={store} liveLane={lane} issueId={issueId} liveActorId="agent1"
			fetchImpl={net.fetchImpl} /><ToastHost /></>));
		await flush();

		// 1. Send message A -> receipt acknowledges inboxSeq = 210
		typeDraft("第一条消息A");
		click("[data-chat-send]");
		await flush();
		const reqA = net.pending[0]!;
		reqA.resolve(jsonRes({ ok: true, seq: 11, inboxSeq: 210 }));
		pushMessageEcho(store, 11, 210, issueId, String(reqA.body.clientMutationId), "第一条消息A");
		act(() => {
			lane.push({ actorId: "agent1", turnId: "turn-a", liveSeq: 1, kind: "status", text: "running",
				ts: Date.now(), ...(issueId ? { meta: { issueId } } : {}) });
			lane.flushNow();
		});
		await flush();

		// 2. Click Stop -> request captures throughInboxSeq: 210 and observedTurnId: "turn-a", but network delays it!
		click("[data-chat-stop]");
		const stopReq = net.pending.find((r) => r.url === "/api/agents/agent1/interrupt")!;
		expect(stopReq.body).toMatchObject({ throughInboxSeq: 210, observedTurnId: "turn-a" });

		// 3. Before Stop arrives, user sends quoted message B (inboxSeq = 211) and starts typing draft C + quote
		click("[data-message-quote]");
		typeDraft("第二条新消息B");
		click("[data-chat-send]");
		await flush();
		const reqB = net.pending.find((r) => r.url === sayPath && r !== reqA)!;
		const cmidB = String(reqB.body.clientMutationId);
		reqB.resolve(jsonRes({ ok: true, seq: 12, inboxSeq: 211 }));
		pushMessageEcho(store, 12, 211, issueId, cmidB, String(reqB.body.text));

		// Turn-a finishes/transitions and turn-b starts for B BEFORE Stop response returns
		act(() => {
			lane.push({ actorId: "agent1", turnId: "turn-a", liveSeq: 2, kind: "status", text: "completed",
				ts: Date.now(), ...(issueId ? { meta: { issueId } } : {}) });
			lane.push({ actorId: "agent1", turnId: "turn-b", liveSeq: 1, kind: "thinking", text: "正在处理消息B",
				ts: Date.now(), ...(issueId ? { meta: { issueId } } : {}) });
			lane.flushNow();
		});
		typeDraft("草稿C：继续补充");
		await flush();

		// 4. Stale live event for turn-a interrupt + delayed Stop HTTP response arrive AFTER turn-b is active
		act(() => {
			lane.push({ actorId: "agent1", turnId: "turn-a", liveSeq: 3, kind: "status", text: "interrupted",
				ts: Date.now(), meta: { controlOp: "actor.interrupt", ...(issueId ? { issueId } : {}) } });
			lane.flushNow();
		});
		stopReq.resolve(jsonRes({ ok: true, data: { interrupted: true, turnId: "turn-a" } }));
		await flush();

		// turn-b MUST remain active, message B remains in thread, and draft C remains intact!
		expect(lane.getOpenTurnId("agent1")).toBe("turn-b");
		expect(store.getThreadMessages(issueId ? `issue:${issueId}` : "main").some((m) => m.clientMutationId ===
			cmidB)).toBe(true);
		expect(container.querySelector("textarea")!.value).toBe("草稿C：继续补充");

		// 5. Multi-window + Stop failure (500): another window commits message D (inboxSeq = 212), Stop fails -> D and
		// draft C survive
		pushMessageEcho(store, 13, 212, issueId, "win2-d", "多窗口消息D");
		await flush();
		click("[data-chat-stop]");
		const stopFailReq = net.pending[net.pending.length - 1]!;
		expect(stopFailReq.body.throughInboxSeq).toBe(212);
		stopFailReq.resolve(jsonRes({ error: { code: "INTERNAL", message: "temporary stop failure" } }, 500));
		await flush();
		expect(store.getThreadMessages(issueId ? `issue:${issueId}` : "main").some((m) => m.clientMutationId ===
			"win2-d")).toBe(true);
		expect(container.querySelector("textarea")!.value).toBe("草稿C：继续补充");
	});
});

describe.each([null, "I5239"])(
	"10s slow-send cancel fences server inbox without interrupting active turns or overwriting next draft (issueId=%s)",
		(issueId) => {
	const sayPath = issueId ? `/api/issues/${issueId}/say` : "/api/say";

	it(
		"dispatches onlyInflight cancel on 10s slow-cancel, removes bubble & transient echo, keeps " +
			"active turn running, and preserves next draft",
		async () => {
		vi.useFakeTimers();
		const net = createControlledNetwork();
		const store = new SyncStore();
		const boot = makeBootstrap(issueId);
		store.hydrate({ ...boot, actors: boot.actors.map((a) => ({ ...a, status: "running" })) });
		const lane = new LiveLaneStore();
		act(() => {
			lane.push({ actorId: "agent1", turnId: "turn-other", liveSeq: 1, kind: "thinking", text: "其他活跃回合执行中",
				ts: Date.now(), ...(issueId ? { meta: { issueId } } : {}) });
			lane.flushNow();
		});

		act(() => root.render(<><ChatPane store={store} liveLane={lane} issueId={issueId} liveActorId="agent1"
			fetchImpl={net.fetchImpl} /><ToastHost /></>));
		await flush();

		// Send quoted slow message, then write next draft while receipt & SSE are delayed 10s
		click("[data-message-quote]");
		typeDraft("慢网10秒取消消息");
		click("[data-chat-send]");
		await flush();
		const slowReq = net.pending[0]!;
		expect(slowReq.url).toBe(sayPath);
		const slowCmid = String(slowReq.body.clientMutationId);

		typeDraft("下一条草稿不能被覆盖");
		await flush(10_100);

		const slowCancelBtn = container.querySelector<HTMLButtonElement>(`[data-chat-slow-cancel="${slowCmid}"]`);
		expect(slowCancelBtn).not.toBeNull();

		// Click Cancel on the slow-send bar
		act(() => slowCancelBtn!.click());
		expect(slowReq.signal?.aborted).toBe(true);

		// Optimistic bubble vanishes immediately and server receives onlyInflight cancel
		expect(store.getThreadMessages(issueId ? `issue:${issueId}` : "main").filter((m) => m.role ===
			"user")).toHaveLength(0);
		const cancelReq = net.pending.find((r) => r.url === "/api/agents/agent1/interrupt")!;
		expect(cancelReq.body).toEqual({
			text: "owner_stop",
			...(issueId ? { issueId } : {}),
			clientMutationIds: [slowCmid],
			onlyInflight: true,
		});

		// Late pre-cancel SSE echo arrives right before /interrupt confirms -> cleaned up upon confirmation without
		// touching next draft or turn-other
		pushMessageEcho(store, 14, 310, issueId, slowCmid, String(slowReq.body.text));
		cancelReq.resolve(jsonRes({ ok: true, data: { reason: "cancelled", cancelled: 1, fenced: 1 } }));
		await flush();

		expect(lane.getOpenTurnId("agent1")).toBe("turn-other");
		expect(store.getThreadMessages(issueId ? `issue:${issueId}` : "main").some((m) => m.clientMutationId ===
			slowCmid)).toBe(false);
		expect(container.querySelector("textarea")!.value).toBe("下一条草稿不能被覆盖");
		expect(container.querySelector("[data-chat-error-retry]")).not.toBeNull();

		// Retrying the cancelled slow message rotates cmid and executes once
		click("[data-chat-error-retry]");
		await flush();
		const retryReq = net.pending[net.pending.length - 1]!;
		expect(retryReq.url).toBe(sayPath);
		expect(retryReq.body.clientMutationId).not.toBe(slowCmid);
		retryReq.resolve(jsonRes({ ok: true, seq: 15, inboxSeq: 311 }));
		await flush();
		expect(container.querySelector("[data-composer-error]")).toBeNull();
		expect(container.querySelector("textarea")!.value).toBe("下一条草稿不能被覆盖");
	});
});
