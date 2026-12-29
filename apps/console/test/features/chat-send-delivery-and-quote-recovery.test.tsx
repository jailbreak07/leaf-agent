// @vitest-environment jsdom
import type { BootstrapResponse } from "@/core/protocol/types.ts";
import { appendDraftAttachments, resetWorkspaceDrafts } from "@/core/state/draft-attachments.ts";
import { draftKeyForIssue, draftKeyForThread, readDraft, readDraftState } from "@/core/state/drafts.ts";
import { undoScheduler } from "@/core/state/receipt-undo.ts";
import { LiveLaneStore } from "@/data/live-lane.ts";
import { SyncStore } from "@/data/sync-store.ts";
import { ToastHost } from "@/ui/feedback/Toast.tsx";
import { ChatPane } from "@/features/chat/ChatPane.tsx";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

let container: HTMLDivElement;

let root: Root;

beforeEach(() => {
	window.localStorage.clear();
	container = document.createElement("div");
	document.body.appendChild(container);
	root = createRoot(container);
});

afterEach(() => {
	for (const item of undoScheduler.getPending()) undoScheduler.cancel(item.id);
	act(() => root.unmount());
	container.remove();
	vi.restoreAllMocks();
	vi.useRealTimers();
});

const ok = () => new Response(JSON.stringify({ ok: true }), { status: 200, headers: {
	"content-type": "application/json" } });

/** fetch mock whose POST responses stay in flight until the test resolves them. */
function deferredFetch() {
	const resolvers: Array<(r: Response) => void> = [];
	const spy = vi.fn();
	vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
		if ((init?.method ?? "GET").toUpperCase() === "GET" && /^\/api\/issues\/[^/]+$/.test(String(input))) {
			return Promise.resolve(new Response(JSON.stringify({ ok: true, replies: [] }), { status: 200,
				headers: { "content-type": "application/json" } }));
		}
		spy(input, init);
		return new Promise<Response>((resolve) => resolvers.push(resolve));
	});
	return { spy, resolve: (i = resolvers.length - 1, response = ok()) => resolvers[i]!(response) };
}

async function flush(ms = 0): Promise<void> {
	await act(async () => {
		await vi.advanceTimersByTimeAsync(ms);
		for (let i = 0; i < 10; i++) await Promise.resolve();
	});
}

function typeDraft(text: string): void {
	const textarea = container.querySelector("textarea") as HTMLTextAreaElement;
	act(() => {
		Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(textarea, text);
		textarea.dispatchEvent(new Event("input", { bubbles: true }));
	});
}

function typeAndSend(text: string): void {
	typeDraft(text);
	act(() => (container.querySelector("[data-chat-send]") as HTMLButtonElement).click());
}

const text = () => container.textContent ?? "";

const bodyOf = (spy: ReturnType<typeof deferredFetch>["spy"], i: number) =>
	JSON.parse(String(spy.mock.calls[i]?.[1]?.body ?? "{}")) as { clientMutationId?: string; text?: string };

function sseEcho(store: SyncStore, cmid: string, issueId: string | null, body: string): void {
	act(() => {
		store.applyAction({
			seq: 7,
			ts: Date.now(),
			entityType: "message",
			entityId: "inbox:777",
			op: "upsert",
			clientMutationId: cmid,
			payload: { id: "inbox:777", threadId: issueId ?? "main", issueId, role: "user", senderName: "Owner",
				text: body, createdAt: Date.now(), clientMutationId: cmid },
		} as Parameters<SyncStore["applyAction"]>[0]);
	});
}

describe.each([null, "I3501"])("delivery confirmation in %s", (issueId) => {
	function send() {
		vi.useFakeTimers();
		const store = new SyncStore();
		const network = deferredFetch(), lane = new LiveLaneStore();
		act(() => root.render(<><ChatPane store={store} issueId={issueId} liveLane={lane} liveActorId="agent1" /><ToastHost /></>));
		typeAndSend("执行一次");
		expect(network.spy.mock.calls[0]?.[0]).toBe(issueId ? "/api/issues/I3501/say" : "/api/say");
		return { store, lane, ...network, cmid: bodyOf(network.spy, 0).clientMutationId! };
	}

	it.each(["stop", "slow cancel", "504"])("echo wins before %s", async (branch) => {
		const { store, lane, spy, resolve, cmid } = send();
		await flush(branch === "slow cancel" ? 10_100 : 50);
		const cancel = container.querySelector<HTMLButtonElement>("[data-chat-slow-cancel]");
		if (branch === "slow cancel") expect(cancel).not.toBeNull();
		sseEcho(store, cmid, issueId, "执行一次");
		await flush();
		expect(container.querySelector("[data-chat-slow-send]")).toBeNull();
		// The delivery echo alone does not imply work. A live pickup must keep Stop available
		// past the grace window, even before the actor snapshot catches up.
		if (branch === "stop") act(() => {
			lane.push({ actorId: "agent1", kind: "status", text: "running", turnId: "picked-up", ts: Date.now(), meta: { issueId, mainInputSeq: 777 } });
			lane.flushNow();
		});
		await flush(10_100);
		if (branch === "stop") {
			act(() => container.querySelector<HTMLButtonElement>("[data-chat-stop]")!.click());
			expect(spy.mock.calls[1]?.[0]).toBe("/api/agents/agent1/interrupt");
			resolve(1, Response.json({ ok: true, data: { interrupted: true } }));
		} else if (branch === "slow cancel") {
			act(() => cancel!.click());
		} else {
			resolve(0, new Response(null, { status: 504 }));
		}
		await flush();
		expect(text()).not.toMatch(/发送中|已取消发送|发送失败|草稿已恢复/);
		expect(container.querySelector("[data-chat-error-retry], [data-chat-slow-send]")).toBeNull();
		expect(container.querySelector("textarea")!.value).toBe("");
		expect(store.getRecentMessages().map(m => m.id)).toEqual(["inbox:777"]);
		expect(spy.mock.calls.filter(([url]) => String(url).endsWith("/say"))).toHaveLength(1);
	});

	it("resync can replace the placeholder before the exact echo arrives", async () => {
		const { store, cmid, resolve } = send();
		const message = { id: "inbox:777", issueId, threadId: issueId ?? "main", role: "user",
			text: "执行一次", createdAt: Date.now() };
		const bootstrap = { epoch: "ep", seq: 1, actors: [], openIssues: [], issueDeps: [], unreadRepliesCount: 0 };
		act(() => store.hydrate({ ...bootstrap, recentMessages: [message] } as unknown as BootstrapResponse));
		expect(store.getPendingMutationCount()).toBe(0);
		await flush(10_100);
		expect(container.querySelector("[data-chat-slow-send]")).not.toBeNull();
		act(() => store.hydrate({ ...bootstrap, seq: 2, recentMessages: [{ ...message,
			clientMutationId: cmid }] } as unknown as BootstrapResponse));
		await flush();
		expect(container.querySelector("[data-chat-slow-send]")).toBeNull();
		resolve(0, new Response(null, { status: 504 }));
		await flush();
		expect(container.querySelector("textarea")!.value).toBe("");
	});

	it("unconfirmed slow cancel restores the draft and fences the in-flight send on the server", async () => {
		const { store, spy, cmid } = send();
		await flush(10_100);
		act(() => container.querySelector<HTMLButtonElement>("[data-chat-slow-cancel]")!.click());
		await flush();
		expect(container.querySelector("textarea")!.value).toBe("执行一次");
		expect(store.getRecentMessages()).toHaveLength(0);
		expect(spy).toHaveBeenCalledTimes(2);
		expect(spy.mock.calls[1]?.[0]).toBe("/api/agents/agent1/interrupt");
		expect(JSON.parse(String(spy.mock.calls[1]?.[1]?.body ?? "{}"))).toMatchObject({ clientMutationIds: [
			cmid], onlyInflight: true });
	});

	it.each(["cancel", "reset"])("does not resume after %s during backoff", async action => {
		const { spy, resolve } = send();
		resolve(0, new Response(null, { status: 502 }));
		await flush(500);
		expect(container.querySelector("[data-chat-slow-cancel]")).not.toBeNull();
		act(() => {
			if (action === "reset") resetWorkspaceDrafts(true);
			else container.querySelector<HTMLButtonElement>("[data-chat-slow-cancel]")!.click();
			window.dispatchEvent(new Event("online"));
		});
		await flush(10_000);
		expect(spy.mock.calls.filter(([url]) => String(url).endsWith("/say"))).toHaveLength(1);
		expect(container.querySelector("[data-chat-slow-send]")).toBeNull();
		expect(container.querySelector("textarea")!.value).toBe(action === "reset" ? "" : "执行一次");
	});

	it("stops retrying when an echo arrives during backoff", async () => {
		const { store, spy, resolve, cmid } = send();
		resolve(0, new Response(null, { status: 503 }));
		await flush(500);
		sseEcho(store, cmid, issueId, "执行一次");
		await flush();
		expect(container.querySelector("[data-chat-slow-send]")).toBeNull();
		window.dispatchEvent(new Event("online"));
		await flush(10_000);
		expect(spy.mock.calls.filter(([url]) => String(url).endsWith("/say"))).toHaveLength(1);
		expect(container.querySelector("textarea")!.value).toBe("");
	});

	it("unconfirmed 504 restores the draft only after retries and keeps the original ID on manual retry", async () => {
		const { spy, resolve, cmid } = send();
		await flush(10_100);
		for (const [i, delay] of [1_000, 2_500, 5_000].entries()) {
			resolve(i, new Response(null, { status: 504 }));
			await flush(delay - 1);
			expect(container.querySelector("[data-chat-slow-send]")).not.toBeNull();
			expect(container.querySelector("textarea")!.value).toBe("");
			expect(spy).toHaveBeenCalledTimes(i + 1);
			await flush(1);
			expect(bodyOf(spy, i + 1).clientMutationId).toBe(cmid);
		}
		resolve(3, new Response(null, { status: 504 }));
		await flush();
		expect(container.querySelector("textarea")!.value).toBe("执行一次");
		act(() => container.querySelector<HTMLButtonElement>("[data-chat-error-retry]")!.click());
		expect(bodyOf(spy, 4).clientMutationId).toBe(cmid);
		resolve(4);
		await flush();
	});
});

describe("restored draft retries", () => {
	const key = draftKeyForThread();
	const click = (selector: string) => act(() => container.querySelector<HTMLButtonElement>(selector)!.click());

	async function fail(kind?: "image" | "file") {
		vi.useFakeTimers();
		const store = new SyncStore(), network = deferredFetch();
		if (kind) appendDraftAttachments(key, [{ id: "a", kind, name: "plan", url: `/api/${kind}s/plan` }]);
		act(() => root.render(<ChatPane store={store} liveActorId="agent1" />));
		typeAndSend("按图执行");
		network.resolve(0, new Response(null, { status: 500 }));
		await flush();
		expect(container.querySelector("[data-chat-error-retry]")).not.toBeNull();
		return { store, ...network, sent: bodyOf(network.spy, 0) };
	}

	it.each(["image", "file"] as const)("removing a restored %s retires retry before the next edit", async (kind) => {
		const { spy, resolve, sent } = await fail(kind);
		expect(sent).toMatchObject({ [kind + "s"]: [`/api/${kind}s/plan`] });
		click("[data-composer-attachment] button");
		expect(container.querySelector("[data-composer-error]")).toBeNull();
		typeAndSend("不要执行");
		expect(spy).toHaveBeenCalledTimes(2);
		expect(bodyOf(spy, 1)).toEqual({ text: "不要执行", clientMutationId: expect.any(String) });
		expect(bodyOf(spy, 1).clientMutationId).not.toBe(sent.clientMutationId);
		resolve(1);
		await flush();
	});

	it("keeps the original mutation and attachments for an untouched retry", async () => {
		const { spy, resolve, sent } = await fail("image");
		click("[data-chat-error-retry]");
		expect(bodyOf(spy, 1)).toEqual(sent);
		expect(container.querySelector("[data-composer-attachment]")).toBeNull();
		resolve(1);
		await flush();
	});

	it.each(["queued", "delivered"])("retires retry when another tab sends the draft (storage event %s)",
		async (phase) => {
		const { spy, store } = await fail();
		localStorage.removeItem(key);
		if (phase === "delivered") {
			act(() => { window.dispatchEvent(new StorageEvent("storage", { key, newValue: null })); });
			sseEcho(store, "other-tab", null, "按图执行");
			await flush();
		} else {
			click("[data-chat-error-retry]");
		}
		expect(spy).toHaveBeenCalledTimes(1);
		expect(container.querySelector("[data-composer-error]")).toBeNull();
		expect(container.querySelector("textarea")!.value).toBe("");
	});

	it("rechecks shared attachments even before the storage event arrives", async () => {
		const { spy } = await fail("image");
		localStorage.removeItem(`leaf:draft-att:${key}`);
		click("[data-chat-error-retry]");
		expect(spy).toHaveBeenCalledTimes(1);
		expect(container.querySelector("[data-composer-attachment], [data-composer-error]")).toBeNull();
		expect(readDraft(key)).toBe("按图执行");
	});
});

describe.each([null, "I3501"])("quoted reply recovery in %s", (issueId) => {
	const key = issueId ? draftKeyForIssue(issueId) : draftKeyForThread();
	const first = "是否允许发布甲项目？", second = "是否允许发布乙项目？";
	const reply = "同意，执行。", next = "暂缓。";
	const quoted = (question: string, answer: string) => `> [助手](#message-inbox:${question === first ? 1 : 2})\n> ${question}\n\n${answer}`;
	const click = (selector: string, index = 0) => act(() => container.querySelectorAll<HTMLButtonElement>(
		selector)[index]!.click());

	function sendFirst(withQuote = true, withFile = false) {
		vi.useFakeTimers();
		const store = new SyncStore(), network = deferredFetch();
		for (const [index, text] of [first, second].entries()) {
			const id = `inbox:${index + 1}`;
			store.applyAction({
				seq: index + 1, ts: Date.now(), entityType: "message", entityId: id, op: "upsert",
				payload: { id, threadId: issueId ?? "main", issueId, role: "assistant", senderName: "助手",
					text, createdAt: Date.now() - 4000 + index * 2000 },
			} as Parameters<SyncStore["applyAction"]>[0]);
		}
		act(() => root.render(<ChatPane store={store} issueId={issueId} liveActorId="agent1" />));
		if (withQuote) click("[data-message-quote]");
		if (withFile) act(() => { appendDraftAttachments(key, [{ id: "plan", kind: "file", name: "plan",
			url: "/api/files/plan" }]); });
		typeAndSend(reply);
		const sent = bodyOf(network.spy, 0);
		expect(sent.text).toBe((withQuote ? quoted(first, reply) : reply) + (withFile ? "\n\n[plan](/api/files/plan)" : ""));
		return { store, ...network, sent };
	}

	it.each(["empty", "send", "retry", "echo", "plain"])("keeps the second reply separate on %s", async (mode) => {
		const { store, spy, resolve, sent } = sendFirst(mode !== "plain");
		click("[data-message-quote]", 1);
		if (mode === "send") typeDraft(next);
		const stored = localStorage.getItem(key);
		const checkSecond = () => {
			expect(container.querySelector("[data-quote-excerpt]")?.textContent).toBe(second);
			expect(container.querySelector("textarea")!.value).toBe(mode === "send" ? next : "");
			expect(localStorage.getItem(key)).toBe(stored);
			expect(readDraftState(key).quote?.sourceMessageId).toBe("inbox:2");
		};
		resolve(0, new Response(null, { status: 500 }));
		await flush();
		checkSecond();
		if (mode !== "plain") expect(container.querySelector("[data-composer-error]")?.textContent).toContain(first);
		if (mode === "send") {
			click("[data-chat-send]");
			expect(bodyOf(spy, 1).text).toBe(quoted(second, next));
			expect(bodyOf(spy, 1).clientMutationId).not.toBe(sent.clientMutationId);
			resolve(1);
			await flush();
			expect(localStorage.getItem(key)).toBeNull();
			// The ordinary send consumed only the second draft. The first can still be retried.
			click("[data-chat-error-retry]");
			expect(bodyOf(spy, 2)).toEqual(sent);
			resolve(2);
			await flush();
		} else if (mode === "retry") {
			click("[data-chat-error-retry]");
			expect(bodyOf(spy, 1)).toEqual(sent);
			resolve(1);
			await flush();
			checkSecond();
		} else if (mode === "echo") {
			sseEcho(store, sent.clientMutationId!, issueId, sent.text!);
			await flush();
			expect(container.querySelector("[data-chat-error-retry]")).toBeNull();
			checkSecond();
		} else {
			click("[data-chat-send]");
			expect(spy).toHaveBeenCalledTimes(1);
			checkSecond();
		}
	});

	it.each(["before", "after", "away"])("keeps both failures when switching quotes %s the failure", async (phase) => {
		const { store, spy, resolve, sent } = sendFirst(true, true);
		const render = (id: string | null) => act(() => root.render(<ChatPane store={store} issueId={id}
			liveActorId="agent1" />));
		const failures = () => [...container.querySelectorAll<HTMLElement>("[data-composer-error]")];
		const retry = (question: string) => act(() => failures().find(row => row.textContent?.includes(
			question))!.querySelector<HTMLButtonElement>("[data-chat-error-retry]")!.click());
		if (phase !== "after") click("[data-message-quote]", 1);
		if (phase === "away") act(() => root.render(null));
		resolve(0, new Response(null, { status: 500 }));
		await flush();
		if (phase === "away") render(issueId);
		if (phase === "after") click("[data-message-quote]", 1);
		expect(readDraftState(key)).toMatchObject({ text: "", quote: { sourceMessageId: "inbox:2" } });
		expect(container.querySelector("[data-composer-attachment]")).toBeNull();
		typeDraft(next);
		render("I4802");
		expect(failures()).toHaveLength(0);
		render(issueId);
		expect(failures()[0]?.textContent).toContain(first);
		expect(failures()[0]?.textContent).toContain(reply);
		click("[data-chat-send]");
		const sentSecond = bodyOf(spy, 1);
		expect(sentSecond.text).toBe(quoted(second, next));
		resolve(1, new Response(null, { status: 500 }));
		await flush();
		act(() => root.render(null));
		render(issueId);
		expect(failures()).toHaveLength(2);
		retry(first);
		expect(bodyOf(spy, 2)).toEqual(sent);
		resolve(2, new Response(null, { status: 500 }));
		await flush();
		expect(failures()).toHaveLength(2);
		expect(readDraftState(key)).toMatchObject({ text: next, quote: { sourceMessageId: "inbox:2" } });
		retry(second);
		expect(bodyOf(spy, 3)).toEqual(sentSecond);
		resolve(3);
		await flush();
		expect(failures()).toHaveLength(1);
		expect(localStorage.getItem(key)).toBeNull();
		retry(first);
		expect(bodyOf(spy, 4)).toEqual(sent);
		resolve(4);
		await flush();
		expect(failures()).toHaveLength(0);
	});

	it("removes only the delivered reply on a late echo while unmounted", async () => {
		const { store, resolve, sent } = sendFirst();
		click("[data-message-quote]", 1);
		resolve(0, new Response(null, { status: 500 }));
		await flush();
		typeAndSend(next);
		resolve(1, new Response(null, { status: 500 }));
		await flush();
		expect(container.querySelectorAll("[data-chat-error-retry]")).toHaveLength(2);
		act(() => root.render(null));
		sseEcho(store, sent.clientMutationId!, issueId, sent.text!);
		act(() => root.render(<ChatPane store={store} issueId={issueId} liveActorId="agent1" />));
		expect(container.querySelectorAll("[data-chat-error-retry]")).toHaveLength(1);
		expect(container.querySelector("[data-composer-error]")?.textContent).toContain(second);
		expect(readDraftState(key)).toMatchObject({ text: next, quote: { sourceMessageId: "inbox:2" } });
	});

	it("keeps two separate failures next to a third draft and removes only the dismissed one", async () => {
		const { spy, resolve, sent } = sendFirst();
		click("[data-message-quote]", 1);
		typeAndSend(next);
		typeDraft("第三条草稿");
		// Per-thread FIFO queue : msg 2 stays queued until msg 1 settles; head failure preserves both separate quoted replies.
		resolve(0, new Response(null, { status: 500 }));
		await flush();
		expect(container.querySelectorAll("[data-chat-error-retry]")).toHaveLength(2);
		click('[aria-label="移除此重试记录"]', 1);
		expect(container.querySelectorAll("[data-chat-error-retry]")).toHaveLength(1);
		expect(container.querySelector("[data-composer-error]")?.textContent).toContain(first);
		click("[data-chat-error-retry]");
		expect(bodyOf(spy, 1)).toEqual(sent);
		resolve(1);
		await flush();
		expect(readDraftState(key)).toMatchObject({ text: "第三条草稿", quote: null });
		expect(container.querySelector("[data-composer-error]")).toBeNull();
	});

	it("leaves an unquoted follow-up intact even when the quoted retry fails again", async () => {
		const { spy, resolve, sent } = sendFirst();
		typeDraft(next);
		for (const attempt of [0, 1]) {
			expect(bodyOf(spy, attempt)).toEqual(sent);
			resolve(attempt, new Response(null, { status: 500 }));
			await flush();
			expect(readDraftState(key)).toEqual({ text: next, choices: [], quote: null });
			if (attempt === 0) click("[data-chat-error-retry]");
		}
	});

	it("retires retry when the restored quote is removed", async () => {
		const { spy, resolve } = sendFirst();
		resolve(0, new Response(null, { status: 500 }));
		await flush();
		click("[data-quote-clear]");
		expect(container.querySelector("[data-composer-error]")).toBeNull();
		expect(readDraftState(key)).toMatchObject({ text: reply, quote: null });
		expect(spy).toHaveBeenCalledTimes(1);
	});

	it("does not clear another tab's new quote before its storage event arrives", async () => {
		const { store, resolve, sent } = sendFirst();
		resolve(0, new Response(null, { status: 500 }));
		await flush();
		const updated = localStorage.getItem(key)!.replace("inbox:1", "inbox:2").replace(first, second);
		localStorage.setItem(key, updated);
		expect(readDraftState(key).quote?.sourceMessageId).toBe("inbox:2");
		sseEcho(store, sent.clientMutationId!, issueId, sent.text!);
		await flush();
		expect(localStorage.getItem(key)).toBe(updated);
	});

	it.each(["send", "echo", "edit"])("restores an uncontested reply and respects later edits on %s", async (mode) => {
		const { store, spy, resolve, sent } = sendFirst();
		resolve(0, new Response(null, { status: 500 }));
		await flush();
		expect(readDraftState(key)).toMatchObject({ text: reply, quote: { sourceMessageId: "inbox:1" } });
		if (mode === "send") {
			click("[data-chat-send]");
			expect(bodyOf(spy, 1).text).toBe(sent.text);
			resolve(1);
		} else {
			if (mode === "edit") typeDraft(next);
			sseEcho(store, sent.clientMutationId!, issueId, sent.text!);
		}
		await flush();
		if (mode === "edit") expect(readDraftState(key)).toMatchObject({ text: next, quote: { sourceMessageId: "inbox:1" } });
		else expect(localStorage.getItem(key)).toBeNull();
	});
});

describe.each([null, "I3501"])("re-selecting another excerpt on the same message after failed send in %s",
	(issueId) => {
	const key = issueId ? draftKeyForIssue(issueId) : draftKeyForThread();
	const planA = "方案甲：按现有清单直接入账。";
	const planB = "方案乙：暂停入账，等复核通过。";
	const replyA = "同意，就按这条做。";
	const replyB = "请按我新引用的这一条处理";
	const quoted = (excerpt: string, answer: string) => `> [助手](#message-inbox:1)\n> ${excerpt}\n\n${answer}`;
	const click = (selector: string) => act(() => container.querySelector<HTMLButtonElement>(selector)!.click());

	function selectParagraph(needle: string): void {
		const article = container.querySelector('[data-message-id="inbox:1"]')!;
		const walker = document.createTreeWalker(article, NodeFilter.SHOW_TEXT);
		let target: Text | null = null;
		for (let node = walker.nextNode(); node; node = walker.nextNode()) {
			if (node.textContent?.includes(needle)) { target = node as Text; break; }
		}
		expect(target).not.toBeNull();
		const start = target!.textContent!.indexOf(needle);
		const range = document.createRange();
		range.setStart(target!, start);
		range.setEnd(target!, start + needle.length);
		const sel = window.getSelection()!;
		act(() => {
			sel.removeAllRanges();
			sel.addRange(range);
			document.dispatchEvent(new Event("selectionchange"));
		});
	}

	async function failPlanA(withFile = false) {
		vi.useFakeTimers();
		const store = new SyncStore(), network = deferredFetch();
		store.applyAction({
			seq: 1, ts: Date.now(), entityType: "message", entityId: "inbox:1", op: "upsert",
			payload: {
				id: "inbox:1", threadId: issueId ?? "main", issueId, role: "assistant", senderName: "助手",
				text: `${planA}\n\n${planB}\n\n请确认采用哪个方案。`, createdAt: Date.now() - 2000,
			},
		} as Parameters<SyncStore["applyAction"]>[0]);
		act(() => root.render(<ChatPane store={store} issueId={issueId} liveActorId="agent1" />));
		selectParagraph(planA);
		click("[data-quote-selection]");
		expect(container.querySelector("[data-quote-excerpt]")?.textContent).toBe(planA);
		if (withFile) act(() => { appendDraftAttachments(key, [{ id: "plan", kind: "file", name: "plan",
			url: "/api/files/plan" }]); });
		typeAndSend(replyA);
		const sentA = bodyOf(network.spy, 0);
		expect(sentA.text).toBe(quoted(planA, replyA) + (withFile ? "\n\n[plan](/api/files/plan)" : ""));
		network.resolve(0, new Response(null, { status: 500 }));
		await flush();
		expect(container.querySelector("[data-quote-excerpt]")?.textContent).toBe(planA);
		expect(container.querySelector("textarea")!.value).toBe(replyA);
		expect(container.querySelector("[data-chat-error-retry]")).not.toBeNull();
		return { store, ...network, sentA };
	}

	it("switches quote to another excerpt on the same message, detaches old failed retry, and sends the new excerpt",
		async () => {
		const { spy, resolve, sentA } = await failPlanA(true);
		selectParagraph(planB);
		click("[data-quote-selection]");

		expect(container.querySelector("[data-quote-excerpt]")?.textContent).toBe(planB);
		expect(container.querySelector("textarea")!.value).toBe("");
		expect(container.querySelector("[data-composer-attachment]")).toBeNull();
		expect(readDraftState(key)).toMatchObject({ text: "", quote: { sourceMessageId: "inbox:1", excerpt: planB } });
		const errorRow = container.querySelector("[data-composer-error]");
		expect(errorRow?.textContent).toContain(planA);
		expect(errorRow?.textContent).toContain(replyA);

		typeAndSend(replyB);
		const sentB = bodyOf(spy, 1);
		expect(sentB.text).toBe(quoted(planB, replyB));
		expect(sentB.clientMutationId).not.toBe(sentA.clientMutationId);
		resolve(1);
		await flush();
		expect(localStorage.getItem(key)).toBeNull();

		// The abandoned failed draft remains cleanly separated and still independently retryable.
		click("[data-chat-error-retry]");
		expect(bodyOf(spy, 2)).toEqual(sentA);
		resolve(2);
		await flush();
		expect(container.querySelector("[data-composer-error]")).toBeNull();
	});

	it("keeps the restored draft intact when re-quoting the exact same excerpt on the same message", async () => {
		const { spy } = await failPlanA();
		selectParagraph(planA);
		click("[data-quote-selection]");
		expect(container.querySelector("[data-quote-excerpt]")?.textContent).toBe(planA);
		expect(container.querySelector("textarea")!.value).toBe(replyA);
		expect(readDraftState(key)).toMatchObject({ text: replyA, quote: { sourceMessageId: "inbox:1", excerpt: planA } });
		expect(spy).toHaveBeenCalledTimes(1);
	});

	it("switches from a failed excerpt quote to whole-message quote on the same message", async () => {
		await failPlanA();
		act(() => { window.getSelection()?.removeAllRanges(); document.dispatchEvent(new Event("selectionchange")); });
		click("[data-message-quote]");
		expect(container.querySelector("[data-quote-excerpt]")?.textContent).toContain(planB);
		expect(container.querySelector("textarea")!.value).toBe("");
		expect(container.querySelector("[data-composer-error]")?.textContent).toContain(planA);
	});

	it("does not clear another tab's re-selected excerpt on the same message before its storage event arrives",
		async () => {
		const { store, sentA } = await failPlanA();
		const updated = localStorage.getItem(key)!.replace(planA, planB);
		localStorage.setItem(key, updated);
		expect(readDraftState(key).quote).toMatchObject({ sourceMessageId: "inbox:1", excerpt: planB });
		sseEcho(store, sentA.clientMutationId!, issueId, sentA.text!);
		await flush();
		expect(localStorage.getItem(key)).toBe(updated);
	});
});
