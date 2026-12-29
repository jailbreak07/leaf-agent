// @vitest-environment jsdom
import type { WireActor } from "@/core/protocol/types.ts";
import { clearDraftAttachments } from "@/core/state/draft-attachments.ts";
import { clearDraft, draftKeyForIssue, draftKeyForThread, readDraft } from "@/core/state/drafts.ts";
import { undoScheduler } from "@/core/state/receipt-undo.ts";
import { LiveLaneStore } from "@/data/live-lane.ts";
import { SyncStore } from "@/data/sync-store.ts";
import { BranchConversation } from "@/features/chat/BranchConversation.tsx";
import { ChatPane } from "@/features/chat/ChatPane.tsx";
import { ToastHost } from "@/ui/feedback/Toast.tsx";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeBootstrap, makeIssue } from "../helpers/fixtures.ts";

function deferred<T>() {
	let resolve!: (value: T) => void;
	let reject!: (reason?: unknown) => void;
	const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
	return { promise, resolve, reject };
}

function jsonRes(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function setTextarea(container: HTMLElement, value: string): void {
	const el = container.querySelector<HTMLTextAreaElement>("textarea")!;
	act(() => {
		Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(el, value);
		el.dispatchEvent(new Event("input", { bubbles: true }));
	});
}

function typeAndSend(container: HTMLElement, text: string): void {
	setTextarea(container, text);
	act(() => container.querySelector<HTMLButtonElement>("[data-chat-send]")!.click());
}

async function flush(ms = 0): Promise<void> {
	await act(async () => {
		if (ms > 0) await vi.advanceTimersByTimeAsync(ms);
		for (let i = 0; i < 10; i++) await Promise.resolve();
	});
}

describe("per-thread FIFO serial send queue prevents out-of-order delivery under network jitter", () => {
	let container: HTMLDivElement;
	let root: Root;

	beforeEach(() => {
		localStorage.clear();
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(() => {
		for (const item of undoScheduler.getPending()) undoScheduler.cancel(item.id);
		act(() => root.unmount());
		container.remove();
		clearDraft(draftKeyForThread("main"));
		clearDraft(draftKeyForIssue("I5105"));
		clearDraft(draftKeyForIssue("I5106"));
		clearDraftAttachments(draftKeyForThread("main"));
		clearDraftAttachments(draftKeyForIssue("I5105"));
		clearDraftAttachments(draftKeyForIssue("I5106"));
		localStorage.clear();
		vi.restoreAllMocks();
		vi.useRealTimers();
	});

	it.each([null, "I5105"] as const)(
		"serializes consecutive sends in the same thread (%s) so msg 2 never overtakes slow msg 1",
		async (issueId) => {
			vi.useFakeTimers();
			const store = new SyncStore();
			const issue = issueId ? makeIssue({ id: issueId, title: "顺序回归" }) : null;
			store.hydrate(makeBootstrap({ openIssues: issue ? [issue] : [] }));

			const sayCalls: Array<{ url: string; text: string; cmid: string; signal?: AbortSignal;
				d: ReturnType<typeof deferred<Response>> }> = [];
			const inboxOrder: string[] = [];
			const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
				const url = String(input);
				if (url === "/api/say" || url === `/api/issues/${issueId}/say`) {
					const parsed = JSON.parse(String(init?.body ?? "{}")) as { text: string; clientMutationId: string };
					const d = deferred<Response>();
					sayCalls.push({ url, text: parsed.text, cmid: parsed.clientMutationId, signal: init?.signal ?? undefined, d });
					return d.promise;
				}
				return Promise.resolve(jsonRes({ ok: true, replies: [] }));
			}) as unknown as typeof fetch;

			act(() => root.render(<><ChatPane store={store} selectedIssue={issue} issueId={issueId}
				undoWindowMs={0} fetchImpl={fetchMock} /><ToastHost /></>));

			// User sends msg 1 ("请把表 B 选为最终版") which hits 1.6s network jitter.
			typeAndSend(container, "请把表 B 选为最终版");
			await flush(400);
			expect(sayCalls).toHaveLength(1);
			expect(sayCalls[0]!.text).toBe("请把表 B 选为最终版");

			// 0.4s later while msg 1 is still in flight, user smoothly types and sends correction msg 2.
			typeAndSend(container, "更正，取消刚才的选择，保留原版");
			await flush(100);

			// Critical invariant: msg 2 MUST stay queued locally until msg 1 settles!
			expect(sayCalls).toHaveLength(1);
			// Both optimistic bubbles are shown in exact FIFO send order.
			expect(store.getRecentMessages().map((m) => m.text)).toEqual([
				"请把表 B 选为最终版",
				"更正，取消刚才的选择，保留原版",
			]);

			// At 1.6s, msg 1 arrives and persists in Gateway inbox.
			inboxOrder.push(sayCalls[0]!.text);
			sayCalls[0]!.d.resolve(jsonRes({ ok: true, seq: 10, inboxSeq: 100 }));
			await flush();

			// NOW msg 2 is dispatched automatically in strict FIFO order.
			expect(sayCalls).toHaveLength(2);
			expect(sayCalls[1]!.text).toBe("更正，取消刚才的选择，保留原版");
			inboxOrder.push(sayCalls[1]!.text);
			sayCalls[1]!.d.resolve(jsonRes({ ok: true, seq: 11, inboxSeq: 101 }));
			await flush();

			expect(inboxOrder).toEqual(["请把表 B 选为最终版", "更正，取消刚才的选择，保留原版"]);
			expect(store.getRecentMessages().every((m) => !m.pending)).toBe(true);
		},
	);

	it("does not block sending on a different thread while one thread has an in-flight POST", async () => {
		const store = new SyncStore();
		const issueA = makeIssue({ id: "I5105", title: "线程 A" });
		const issueB = makeIssue({ id: "I5106", title: "线程 B" });
		store.hydrate(makeBootstrap({ openIssues: [issueA, issueB] }));

		const calls: Array<{ url: string; text: string; d: ReturnType<typeof deferred<Response>> }> = [];
		const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			if (url.endsWith("/say")) {
				const parsed = JSON.parse(String(init?.body ?? "{}")) as { text: string };
				const d = deferred<Response>();
				calls.push({ url, text: parsed.text, d });
				return d.promise;
			}
			return Promise.resolve(jsonRes({ ok: true, replies: [] }));
		}) as unknown as typeof fetch;

		act(() => root.render(<ChatPane store={store} selectedIssue={issueA} issueId="I5105" undoWindowMs={0}
			fetchImpl={fetchMock} />));
		typeAndSend(container, "A-1");
		typeAndSend(container, "A-2");
		await flush();
		expect(calls.map((c) => `${c.url}:${c.text}`)).toEqual(["/api/issues/I5105/say:A-1"]);

		// Switch to and send immediately -> must dispatch without waiting for .
		act(() => root.render(<ChatPane store={store} selectedIssue={issueB} issueId="I5106" undoWindowMs={0}
			fetchImpl={fetchMock} />));
		typeAndSend(container, "B-1");
		await flush();
		expect(calls.map((c) => `${c.url}:${c.text}`)).toEqual([
			"/api/issues/I5105/say:A-1",
			"/api/issues/I5106/say:B-1",
		]);

		// Completing A-1 advances A-2 in the background.
		calls[0]!.d.resolve(jsonRes({ ok: true, seq: 1, inboxSeq: 1 }));
		await flush();
		expect(calls.map((c) => `${c.url}:${c.text}`)).toEqual([
			"/api/issues/I5105/say:A-1",
			"/api/issues/I5106/say:B-1",
			"/api/issues/I5105/say:A-2",
		]);
		calls[1]!.d.resolve(jsonRes({ ok: true, seq: 2, inboxSeq: 2 }));
		calls[2]!.d.resolve(jsonRes({ ok: true, seq: 3, inboxSeq: 3 }));
		await flush();
	});

	it("slow-send retry retries head in place while keeping queued msg 2 strictly behind it", async () => {
		vi.useFakeTimers();
		const store = new SyncStore();
		store.hydrate(makeBootstrap());

		const calls: Array<{ text: string; cmid: string; signal: AbortSignal;
			d: ReturnType<typeof deferred<Response>> }> = [];
		const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
			if (String(input) === "/api/say") {
				const parsed = JSON.parse(String(init?.body ?? "{}")) as { text: string; clientMutationId: string };
				const d = deferred<Response>();
				calls.push({ text: parsed.text, cmid: parsed.clientMutationId, signal: init!.signal!, d });
				return d.promise;
			}
			return Promise.resolve(jsonRes({ ok: true }));
		}) as unknown as typeof fetch;

		act(() => root.render(<><ChatPane store={store} issueId={null} undoWindowMs={0}
			fetchImpl={fetchMock} /><ToastHost /></>));
		typeAndSend(container, "第一条慢网消息");
		await flush(4_000);
		typeAndSend(container, "第二条更正消息");
		await flush(6_100);

		// At >10s: only msg 1 was sent and triggered the slow-send banner.
		expect(calls).toHaveLength(1);
		expect(container.querySelector("[data-chat-slow-send]")).not.toBeNull();

		// Retry msg 1 in place -> same cmid, msg 2 still queued behind it!
		act(() => container.querySelector<HTMLButtonElement>("[data-chat-slow-retry]")!.click());
		await flush();
		expect(calls).toHaveLength(2);
		expect(calls[0]!.signal.aborted).toBe(true);
		expect(calls[1]!.text).toBe("第一条慢网消息");
		expect(calls[1]!.cmid).toBe(calls[0]!.cmid);

		// Once msg 1's retry succeeds, msg 2 dispatches next.
		calls[1]!.d.resolve(jsonRes({ ok: true, seq: 1, inboxSeq: 1 }));
		await flush();
		expect(calls).toHaveLength(3);
		expect(calls[2]!.text).toBe("第二条更正消息");
		calls[2]!.d.resolve(jsonRes({ ok: true, seq: 2, inboxSeq: 2 }));
		await flush();
	});

	it(
		"slow-send cancel aborts head and restores queued msg 2 in order without sending msg 2 out of " +
			"order; late echo strips only msg 1",
		async () => {
		vi.useFakeTimers();
		const store = new SyncStore();
		store.hydrate(makeBootstrap());

		const calls: Array<{ text: string; cmid: string; signal: AbortSignal;
			d: ReturnType<typeof deferred<Response>> }> = [];
		const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
			if (String(input) === "/api/say") {
				const parsed = JSON.parse(String(init?.body ?? "{}")) as { text: string; clientMutationId: string };
				const d = deferred<Response>();
				calls.push({ text: parsed.text, cmid: parsed.clientMutationId, signal: init!.signal!, d });
				return d.promise;
			}
			return Promise.resolve(jsonRes({ ok: true }));
		}) as unknown as typeof fetch;

		act(() => root.render(<><ChatPane store={store} issueId={null} undoWindowMs={0}
			fetchImpl={fetchMock} /><ToastHost /></>));
		typeAndSend(container, "请把表 B 选为最终版");
		typeAndSend(container, "更正，取消刚才的选择");
		await flush(10_100);

		expect(calls).toHaveLength(1);
		act(() => container.querySelector<HTMLButtonElement>("[data-chat-slow-cancel]")!.click());
		await flush();

		expect(calls).toHaveLength(1);
		expect(calls[0]!.signal.aborted).toBe(true);
		expect(store.getRecentMessages()).toHaveLength(0);
		expect(readDraft(draftKeyForThread("main"))).toBe("请把表 B 选为最终版\n更正，取消刚才的选择");

		// If msg 1 actually reached server and echoes late via SSE, ONLY msg 1 is stripped from draft.
		const cmid1 = calls[0]!.cmid;
		act(() => {
			store.applyAction({
				seq: 21, ts: Date.now(), entityType: "message", entityId: "inbox:5105", op: "upsert", clientMutationId: cmid1,
				payload: { id: "inbox:5105", threadId: "main", issueId: null, role: "user", senderName: "Owner",
					text: "请把表 B 选为最终版", createdAt: Date.now(), clientMutationId: cmid1 },
			} as Parameters<SyncStore["applyAction"]>[0]);
		});
		await flush();
		expect(readDraft(draftKeyForThread("main"))).toBe("更正，取消刚才的选择");
	});

	it(
		"head HTTP 504 retries with one mutation ID, then halts queued msg 2 after bounded exhaustion",
		async () => {
		vi.useFakeTimers();
		const store = new SyncStore();
		store.hydrate(makeBootstrap());

		const calls: Array<{ text: string; cmid: string; d: ReturnType<typeof deferred<Response>> }> = [];
		const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
			if (String(input) === "/api/say") {
				const parsed = JSON.parse(String(init?.body ?? "{}")) as { text: string; clientMutationId: string };
				const d = deferred<Response>();
				calls.push({ text: parsed.text, cmid: parsed.clientMutationId, d });
				return d.promise;
			}
			return Promise.resolve(jsonRes({ ok: true }));
		}) as unknown as typeof fetch;

		act(() => root.render(<><ChatPane store={store} issueId={null} undoWindowMs={0}
			fetchImpl={fetchMock} /><ToastHost /></>));
		typeAndSend(container, "先修改配置 A");
		typeAndSend(container, "再执行发布");
		await flush();
		expect(calls).toHaveLength(1);

		calls[0]!.d.resolve(jsonRes({ error: "gateway_timeout" }, 504));
		await flush();
		window.dispatchEvent(new Event("online"));
		await flush();
		expect(calls).toHaveLength(2);
		expect(calls[1]!.cmid).toBe(calls[0]!.cmid);
		calls[1]!.d.resolve(jsonRes({ error: "gateway_timeout" }, 504));
		await flush(2_500);
		expect(calls).toHaveLength(3);
		expect(calls[2]!.cmid).toBe(calls[0]!.cmid);
		calls[2]!.d.resolve(jsonRes({ error: "gateway_timeout" }, 504));
		await flush(5_000);
		expect(calls).toHaveLength(4);
		expect(calls[3]!.cmid).toBe(calls[0]!.cmid);
		calls[3]!.d.resolve(jsonRes({ error: "gateway_timeout" }, 504));
		await flush();

		// Msg 2 must NOT have been sent after msg 1 failed.
		expect(calls).toHaveLength(4);
		expect(store.getRecentMessages()).toHaveLength(0);
		expect(container.querySelector("textarea")!.value).toBe("先修改配置 A\n再执行发布");
		expect(container.querySelector("[data-composer-error]")?.textContent).toContain("排队消息");

		// Late authoritative echo for msg 1 removes ONLY msg 1 and clears the error banner.
		const cmid1 = calls[0]!.cmid;
		act(() => {
			store.applyAction({
				seq: 31, ts: Date.now(), entityType: "message", entityId: "inbox:5106", op: "upsert", clientMutationId: cmid1,
				payload: { id: "inbox:5106", threadId: "main", issueId: null, role: "user", senderName: "Owner",
					text: "先修改配置 A", createdAt: Date.now(), clientMutationId: cmid1 },
			} as Parameters<SyncStore["applyAction"]>[0]);
		});
		await flush();
		expect(container.querySelector("textarea")!.value).toBe("再执行发布");
		expect(container.querySelector("[data-composer-error]")).toBeNull();
	});

	it("retries a TypeError immediately after online and keeps the mutation ID", async () => {
		vi.useFakeTimers();
		const store = new SyncStore();
		store.hydrate(makeBootstrap());
		const calls: Array<{ cmid: string; d?: ReturnType<typeof deferred<Response>> }> = [];
		let attempt = 0;
		const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
			if (String(input) !== "/api/say") return Promise.resolve(jsonRes({ ok: true }));
			const parsed = JSON.parse(String(init?.body ?? "{}")) as { clientMutationId: string };
			if (attempt++ === 0) { calls.push({ cmid: parsed.clientMutationId }); return Promise.reject(new TypeError("Failed to fetch")); }
			const d = deferred<Response>(); calls.push({ cmid: parsed.clientMutationId, d }); return d.promise;
		}) as unknown as typeof fetch;
		act(() => root.render(<><ChatPane store={store} issueId={null} undoWindowMs={0}
			fetchImpl={fetchMock} /><ToastHost /></>));
		typeAndSend(container, "网络恢复后继续");
		await flush();
		expect(calls).toHaveLength(1);
		window.dispatchEvent(new Event("online"));
		await flush();
		expect(calls).toHaveLength(2);
		expect(calls[1]!.cmid).toBe(calls[0]!.cmid);
		calls[1]!.d!.resolve(jsonRes({ ok: true, seq: 1, inboxSeq: 1 }));
		await flush();
		expect(store.getRecentMessages().every((m) => !m.pending)).toBe(true);
	});

	it("does not retry a 4xx validation failure", async () => {
		vi.useFakeTimers();
		const store = new SyncStore();
		store.hydrate(makeBootstrap());
		const calls: Array<{ cmid: string; d: ReturnType<typeof deferred<Response>> }> = [];
		const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
			if (String(input) !== "/api/say") return Promise.resolve(jsonRes({ ok: true }));
			const parsed = JSON.parse(String(init?.body ?? "{}")) as { clientMutationId: string };
			const d = deferred<Response>(); calls.push({ cmid: parsed.clientMutationId, d }); return d.promise;
		}) as unknown as typeof fetch;
		act(() => root.render(<><ChatPane store={store} issueId={null} undoWindowMs={0}
			fetchImpl={fetchMock} /><ToastHost /></>));
		typeAndSend(container, "参数校验失败应恢复草稿");
		await flush();
		calls[0]!.d.resolve(jsonRes({ error: "Network request failed" }, 422));
		await flush();
		expect(container.querySelector("[data-chat-slow-send]")).toBeNull();
		expect(container.querySelector("textarea")!.value).toBe("参数校验失败应恢复草稿");
		await flush(10_000);
		expect(calls).toHaveLength(1);
		expect(container.querySelector("textarea")!.value).toBe("参数校验失败应恢复草稿");
	});

	it("preserves per-thread serialization across ChatPane unmount and remount", async () => {
		const store = new SyncStore();
		const issue = makeIssue({ id: "I5105", title: "重挂载保序" });
		store.hydrate(makeBootstrap({ openIssues: [issue] }));

		const calls: Array<{ text: string; d: ReturnType<typeof deferred<Response>> }> = [];
		const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
			if (String(input) === "/api/issues/I5105/say") {
				const parsed = JSON.parse(String(init?.body ?? "{}")) as { text: string };
				const d = deferred<Response>();
				calls.push({ text: parsed.text, d });
				return d.promise;
			}
			return Promise.resolve(jsonRes({ ok: true, replies: [] }));
		}) as unknown as typeof fetch;

		act(() => root.render(<ChatPane key="p1" store={store} selectedIssue={issue} issueId="I5105"
			undoWindowMs={0} fetchImpl={fetchMock} />));
		typeAndSend(container, "重挂载前指令");
		await flush();
		expect(calls).toHaveLength(1);

		// Unmount and remount ChatPane on the same issue while POST 1 is still pending.
		act(() => root.render(<div />));
		act(() => root.render(<ChatPane key="p2" store={store} selectedIssue={issue} issueId="I5105"
			undoWindowMs={0} fetchImpl={fetchMock} />));
		typeAndSend(container, "重挂载后更正");
		await flush();

		// Must still wait behind POST 1!
		expect(calls).toHaveLength(1);

		calls[0]!.d.resolve(jsonRes({ ok: true, seq: 1, inboxSeq: 1 }));
		await flush();
		expect(calls.map((c) => c.text)).toEqual(["重挂载前指令", "重挂载后更正"]);
		calls[1]!.d.resolve(jsonRes({ ok: true, seq: 2, inboxSeq: 2 }));
		await flush();
	});

	it("BranchConversation blocks concurrent same-thread POST across remount while allowing next draft editing",
		async () => {
		const actor: WireActor = { id: "worker-5105", name: "分支线程", kind: "worker", status: "idle", updatedAt: Date.now() };
		const store = new SyncStore();
		store.hydrate(makeBootstrap({ actors: [actor] }));
		const lane = new LiveLaneStore();

		const calls: Array<{ text: string; d: ReturnType<typeof deferred<Response>> }> = [];
		vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
			const url = String(input);
			if (url === "/api/say" && init?.method === "POST") {
				const parsed = JSON.parse(String(init.body)) as { text: string };
				const d = deferred<Response>();
				calls.push({ text: parsed.text, d });
				return d.promise;
			}
			return Promise.resolve(jsonRes({ rounds: [] }));
		});

		act(() => root.render(<BranchConversation key="b1" actor={actor} store={store} liveLane={lane} />));
		await flush();
		typeAndSend(container, "分支第一条");
		await flush();
		expect(calls).toHaveLength(1);

		// Remount BranchConversation while first POST is still in flight -> send button stays disabled, textarea stays
		// editable.
		act(() => root.render(<div />));
		act(() => root.render(<BranchConversation key="b2" actor={actor} store={store} liveLane={lane} />));
		setTextarea(container, "分支第二条草稿");
		const sendBtn = container.querySelector<HTMLButtonElement>("[data-chat-send]")!;
		expect(sendBtn.disabled).toBe(true);
		act(() => sendBtn.click());
		await flush();
		expect(calls).toHaveLength(1);
		expect(container.querySelector<HTMLTextAreaElement>("textarea")!.value).toBe("分支第二条草稿");

		// Once first POST completes, user can send the second draft cleanly.
		calls[0]!.d.resolve(jsonRes({ ok: true }));
		await flush();
		expect(container.querySelector<HTMLButtonElement>("[data-chat-send]")!.disabled).toBe(false);
		act(() => container.querySelector<HTMLButtonElement>("[data-chat-send]")!.click());
		await flush();
		expect(calls.map((c) => c.text)).toEqual(["分支第一条", "分支第二条草稿"]);
		calls[1]!.d.resolve(jsonRes({ ok: true }));
		await flush();
	});
});
