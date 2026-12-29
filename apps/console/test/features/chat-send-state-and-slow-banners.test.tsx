// @vitest-environment jsdom
import type { BootstrapResponse, WireActor, WireIssueSummary } from "@/core/protocol/types.ts";
import { appendDraftAttachments, resetWorkspaceDrafts } from "@/core/state/draft-attachments.ts";
import { draftKeyForIssue, draftKeyForThread, readDraft } from "@/core/state/drafts.ts";
import { undoScheduler } from "@/core/state/receipt-undo.ts";
import { ColdCache } from "@/data/cold-cache.ts";
import { issueDetailCacheKey } from "@/data/issue-feeds.ts";
import { SyncStore } from "@/data/sync-store.ts";
import { ChatPane } from "@/features/chat/ChatPane.tsx";
import { KanbanBoard } from "@/features/monitor/KanbanBoard.tsx";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeBootstrap } from "../helpers/fixtures.ts";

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

function sseEcho(store: SyncStore, cmid: string, issueId: string | null, body: string, seq = 7): void {
	const id = `inbox:${770 + seq}`;
	act(() => {
		store.applyAction({
			seq,
			ts: Date.now(),
			entityType: "message",
			entityId: id,
			op: "upsert",
			clientMutationId: cmid,
			payload: { id, threadId: issueId ?? "main", issueId, role: "user", senderName: "Owner",
				text: body, createdAt: Date.now(), clientMutationId: cmid },
		} as Parameters<SyncStore["applyAction"]>[0]);
	});
}

function issue(id: string): WireIssueSummary {
	return { id, title: `工单 ${id}`, state: "doing", status: "doing", priority: 2, updatedAt: Date.now(),
		hasArtifacts: false, artifactCount: 0, sources: [] } as WireIssueSummary;
}

describe("B: single clean send state machine (no 「发送中」 + 「已发送，等待回复」 split)", () => {
	it("renders one quiet queued bar and sanitizes image/file markdown in its preview", async () => {
		vi.useFakeTimers();
		const store = new SyncStore();
		const now = Date.now();
		store.hydrate(makeBootstrap({ actors: [{ id: "root", name: "Leaf Agent", kind: "root", status: "running", updatedAt: now }] }));
		deferredFetch();
		act(() => root.render(<ChatPane store={store} issueId={null} />));
		typeAndSend("ok了 ![image.png](/api/images/0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef) [file.pdf](/api/files/0123456789abcdef)");
		await flush();
		const bars = container.querySelectorAll("[data-chat-pending-queue]");
		expect(bars).toHaveLength(1);
		expect(bars[0]?.textContent).toContain("[图片]");
		expect(bars[0]?.textContent).toContain("[附件]");
		expect(bars[0]?.textContent).not.toContain("/api/images/");
		expect(bars[0]?.textContent).not.toContain("/api/files/");
		expect(text()).not.toContain("已发送，等待回复");
		expect(text()).not.toContain("已排队，当前回合结束后处理");
	});

	it("removes the pending tray entry when its inbox receipt is woken", async () => {
		vi.useFakeTimers();
		const store = new SyncStore();
		store.hydrate(makeBootstrap({ seq: 0, actors: [{ id: "root", name: "Leaf Agent", kind: "root", status: "running", updatedAt: Date.now() }] }));
		const { spy } = deferredFetch();
		act(() => root.render(<ChatPane store={store} issueId={null} />));
		typeAndSend("后台继续处理");
		await flush();
		const id = bodyOf(spy, 0).clientMutationId!;
		sseEcho(store, id, null, "后台继续处理");
		await flush();
		expect(container.querySelector("[data-chat-pending-queue]")).not.toBeNull();
		act(() => store.applyAction({
			seq: 8, ts: Date.now(), entityType: "message", entityId: "inbox:777", op: "upsert", clientMutationId: id,
			payload: { id: "inbox:777", threadId: "main", issueId: null, role: "user", senderName: "Owner", text: "后台继续处理",
				createdAt: Date.now(), clientMutationId: id, receipt: { deliveredAt: Date.now() - 100, wokenAt: Date.now() } },
		} as Parameters<SyncStore["applyAction"]>[0]));
		await flush();
		expect(container.querySelector("[data-chat-pending-queue]")).toBeNull();
	});

	it.each(["recall", "jump", "consumed"] as const)("checks cancellation of a delivered queued message before %s", async action => {
		vi.useFakeTimers();
		const store = new SyncStore();
		store.hydrate(makeBootstrap({ seq: 0, actors: [{ id: "root", name: "Leaf Agent", kind: "root", status: "running", updatedAt: Date.now() }] }));
		const { spy, resolve } = deferredFetch();
		act(() => root.render(<ChatPane store={store} issueId={null} />));
		typeAndSend("follow-up");
		await flush();
		const id = bodyOf(spy, 0).clientMutationId!;
		expect(bodyOf(spy, 0)).toMatchObject({ noInterrupt: true });
		sseEcho(store, id, null, "follow-up");
		await flush();
		expect(store.findUserEcho(id)?.id).toBe("inbox:777");
		typeDraft("new draft");
		const control = container.querySelector<HTMLButtonElement>(action === "recall" ? "[data-chat-pending-recall]" : "[data-chat-pending-jump]")!;
		act(() => { control.click(); control.click(); });
		await flush();
		expect(spy).toHaveBeenCalledTimes(2);
		expect(spy.mock.calls[1]?.[0]).toBe("/api/agents/root/interrupt");
		expect(bodyOf(spy, 1)).toMatchObject({ clientMutationIds: [id], onlyInflight: true });
		expect(readDraft(draftKeyForThread("main"))).toBe("new draft");
		const data = action === "consumed" ? { reason: "no_active_turn" } : { reason: "cancelled", cancelled: 1, fenced: 1 };
		resolve(1, Response.json({ ok: true, data }));
		await flush();
		expect(container.querySelector("[data-chat-pending-queue]")).toBeNull();
		expect(Boolean(store.findUserEcho(id))).toBe(action === "consumed");
		expect(readDraft(draftKeyForThread("main"))).toBe(action === "recall" ? "follow-up\nnew draft" : "new draft");
		expect(spy).toHaveBeenCalledTimes(action === "jump" ? 3 : 2);
		if (action === "jump") {
			expect(bodyOf(spy, 2).clientMutationId).not.toBe(id);
			expect(bodyOf(spy, 2)).not.toHaveProperty("noInterrupt");
			expect(bodyOf(spy, 2).text).toBe("follow-up");
			resolve(2);
		}
		resolve(0);
		await flush();
	});

	it("recalling the newest queued bubble never drains its predecessor", async () => {
		vi.useFakeTimers();
		const store = new SyncStore();
		store.hydrate(makeBootstrap({ seq: 0, actors: [{ id: "root", name: "Leaf Agent", kind: "root", status: "running", updatedAt: Date.now() }] }));
		const { spy, resolve } = deferredFetch();
		act(() => root.render(<ChatPane store={store} issueId={null} />));
		typeAndSend("first");
		await flush();
		sseEcho(store, bodyOf(spy, 0).clientMutationId!, null, "first", 6);
		resolve(0, Response.json({ ok: true, inboxSeq: 776 }));
		await flush(5);
		typeAndSend("second");
		await flush();
		const id = bodyOf(spy, 1).clientMutationId!;
		sseEcho(store, id, null, "second");
		await flush();
		act(() => container.querySelectorAll<HTMLButtonElement>("[data-chat-pending-recall]").item(1).click());
		await flush();
		expect(bodyOf(spy, 2)).toMatchObject({ onlyInflight: true, clientMutationIds: [id] });
		expect(bodyOf(spy, 2)).not.toHaveProperty("throughInboxSeq");
		resolve(2, Response.json({ ok: true, data: { reason: "cancelled", cancelled: 1 } }));
		resolve(1);
		await flush();
		expect(spy).toHaveBeenCalledTimes(3);
		expect(container.querySelectorAll("[data-chat-pending-item]")).toHaveLength(1);
		expect(container.querySelector("[data-chat-pending-item]")?.textContent).toContain("first");
		expect(readDraft(draftKeyForThread("main"))).toBe("second");
	});

	it.each(["interrupted", "cancelled"] as const)("updates the delivered queue only when Stop drains it (%s)", async outcome => {
		vi.useFakeTimers();
		const store = new SyncStore();
		store.hydrate(makeBootstrap({ seq: 0, actors: [{ id: "root", name: "Leaf Agent", kind: "root", status: "running", updatedAt: Date.now() }] }));
		const { spy, resolve } = deferredFetch();
		act(() => root.render(<ChatPane store={store} issueId={null} />));
		typeAndSend("waiting");
		await flush();
		sseEcho(store, bodyOf(spy, 0).clientMutationId!, null, "waiting");
		resolve(0);
		await flush();
		act(() => container.querySelector<HTMLButtonElement>("[data-chat-stop]")!.click());
		await flush();
		expect(bodyOf(spy, 1)).toMatchObject({ throughInboxSeq: 777 });
		const data = outcome === "cancelled" ? { reason: outcome, cancelled: 1 } : { interrupted: true };
		resolve(1, Response.json({ ok: true, data }));
		await flush();
		expect(container.querySelectorAll("[data-chat-pending-item]")).toHaveLength(outcome === "cancelled" ? 0 : 1);
	});

	it("withdraws the cached issue reply even if it arrived before the live echo", async () => {
		vi.useFakeTimers();
		const store = new SyncStore(), cache = new ColdCache();
		const actor: WireActor = { id: "worker", name: "Worker", kind: "worker", status: "running", issueId: "I2", updatedAt: Date.now() };
		store.hydrate(makeBootstrap({ actors: [actor], openIssues: [{ ...issue("I2"), assigneeId: actor.id }] }));
		const { spy, resolve } = deferredFetch();
		act(() => root.render(<ChatPane store={store} cache={cache} issueId="I2" liveActorId={actor.id} />));
		await flush();
		typeAndSend("waiting");
		await flush();
		const clientMutationId = bodyOf(spy, 0).clientMutationId!;
		resolve(0, Response.json({ ok: true, inboxSeq: 42 }));
		await flush();
		act(() => cache.set(issueDetailCacheKey("I2", true), { replies: [{
			id: "inbox:42", seq: 42, sender_id: "user", text: "waiting", created_at: Date.now(), payload: { clientMutationId },
		}] }));
		await flush();
		expect(container.querySelector('[data-message-id="inbox:42"]')).toBeNull();
		act(() => container.querySelector<HTMLButtonElement>("[data-chat-pending-recall]")!.click());
		await flush();
		expect(spy.mock.calls[1]?.[0]).toBe("/api/agents/worker/interrupt");
		resolve(1, Response.json({ ok: true, data: { reason: "cancelled", cancelled: 1 } }));
		await flush();
		expect(container.querySelector('[data-message-id="inbox:42"]')).toBeNull();
		expect(readDraft(draftKeyForIssue("I2"))).toBe("waiting");
	});

	it("keeps queue actions across pane remounts without leaking into another thread or a reset workspace", async () => {
		vi.useFakeTimers();
		const store = new SyncStore();
		store.hydrate(makeBootstrap({ seq: 0, actors: [{ id: "root", name: "Leaf Agent", kind: "root", status: "running", updatedAt: Date.now() }] }));
		const { spy, resolve } = deferredFetch();
		act(() => root.render(<ChatPane store={store} issueId={null} />));
		typeAndSend("keep queued");
		await flush();
		sseEcho(store, bodyOf(spy, 0).clientMutationId!, null, "keep queued");
		await flush();
		act(() => root.render(<ChatPane key="dock" store={store} issueId="I2" messages={[]} />));
		expect(container.querySelector("[data-chat-pending-queue]")).toBeNull();
		act(() => root.render(<ChatPane key="main" store={store} issueId={null} />));
		const recall = container.querySelector<HTMLButtonElement>("[data-chat-pending-recall]")!;
		expect(container.querySelector("[data-chat-pending-queue]")?.textContent).toContain("keep queued");
		act(() => recall.click());
		await flush();
		act(() => resetWorkspaceDrafts(true));
		resolve(1, Response.json({ ok: true, data: { reason: "cancelled", cancelled: 1 } }));
		resolve(0);
		await flush();
		expect(container.querySelector("[data-chat-pending-queue]")).toBeNull();
		expect(readDraft(draftKeyForThread("main"))).toBe("");
	});

	it("moves a queued question into the conversation on claim, before the runner replies or commits", async () => {
		vi.useFakeTimers();
		const store = new SyncStore(), now = Date.now();
		store.hydrate(makeBootstrap({ seq: 0, actors: [{ id: "root", name: "Leaf Agent", kind: "root", status: "running", updatedAt: now }] }));
		const { spy, resolve } = deferredFetch();
		act(() => root.render(<ChatPane store={store} issueId={null} />));
		typeAndSend("next question");
		await flush();
		const clientMutationId = bodyOf(spy, 0).clientMutationId!;
		resolve(0, Response.json({ ok: true, inboxSeq: 9 }));
		await flush();
		const question = { id: "inbox:9", threadId: "main", role: "user" as const, text: "next question",
			clientMutationId, createdAt: now, receipt: { replyId: "inbox:9", deliveredAt: now, readerId: "root" } };
		const answer = { id: "inbox:10", threadId: "main", role: "assistant" as const, senderId: "root",
			text: "previous answer", createdAt: now + 10 };
		const upsert = (payload: typeof answer | typeof question) => act(() => {
			store.applyAction({ seq: store.appliedSeq + 1, entityType: "message", op: "upsert", entityId: payload.id, payload });
		});
		upsert(answer);
		await flush();
		expect(container.querySelector("[data-chat-pending-item]")?.textContent).toContain("next question");
		upsert(question);
		await flush();
		expect(container.querySelector('[data-message-id="inbox:9"]')).toBeNull();
		const claimed = { ...question, receipt: { ...question.receipt, readAt: now + 20 } };
		upsert(claimed);
		await flush();
		expect(container.querySelector("[data-chat-pending-queue]")).toBeNull();
		expect(container.querySelector('[data-message-id="inbox:9"]')?.textContent).toContain("next question");
		upsert({ ...answer, id: "inbox:11", text: "current answer", createdAt: now + 30 });
		await flush();
		expect(Array.from(container.querySelectorAll("[data-message-id]"), el => el.getAttribute("data-message-id")))
			.toEqual(["inbox:10", "inbox:9", "inbox:11"]);
	});

	it("expires only the queued input whose receipt was read, even with clock skew", async () => {
		vi.useFakeTimers();
		const store = new SyncStore();
		const now = Date.now();
		store.hydrate(makeBootstrap({ seq: 0, actors: [{ id: "root", name: "Leaf Agent", kind: "root", status: "running", updatedAt: now }] }));
		const { spy, resolve } = deferredFetch();
		act(() => root.render(<ChatPane store={store} issueId={null} />));
		typeAndSend("first");
		await flush();
		typeAndSend("second");
		const first = bodyOf(spy, 0).clientMutationId!;
		sseEcho(store, first, null, "first");
		await flush();
		expect(container.querySelectorAll("[data-chat-pending-item]")).toHaveLength(2);
		const message = store.findUserEcho(first)!;
		act(() => { store.applyAction({
			seq: 8, ts: now, entityType: "message", entityId: message.id, op: "upsert",
			payload: { ...message, createdAt: now - 3000, receipt: { deliveredAt: now - 3000, readAt: now } },
		}); });
		await flush();
		expect(container.querySelectorAll("[data-chat-pending-item]")).toHaveLength(1);
		expect(container.querySelector("[data-chat-pending-item]")?.textContent).toContain("second");
		resolve(0);
		resolve(1);
		await flush();
	});

	it("main /api/say: in-flight shows only 「发送中…」; >10s surfaces slow-network hint with cancel restoring the draft",
		async () => {
		vi.useFakeTimers();
		const store = new SyncStore();
		const { spy } = deferredFetch();
		act(() => root.render(<ChatPane store={store} issueId={null} />));
		typeAndSend("慢网消息");
		await flush();
		expect(spy).toHaveBeenCalledTimes(1);
		expect(String(spy.mock.calls[0]?.[0])).toBe("/api/say");
		expect(text()).toContain("发送中…");
		expect(text()).not.toContain("已发送，等待回复");
		expect(container.querySelector("[data-chat-slow-send]")).toBeNull();

		await flush(10_000);
		expect(text()).toContain("网络较慢，仍在发送");
		expect(text()).toContain("发送中…");
		expect(text()).not.toContain("已发送，等待回复");
		expect(container.querySelector("[data-chat-slow-retry]")).not.toBeNull();

		act(() => (container.querySelector("[data-chat-slow-cancel]") as HTMLButtonElement).click());
		await flush();
		expect(container.querySelector("[data-chat-slow-send]")).toBeNull();
		expect(store.getRecentMessages()).toHaveLength(0);
		expect(readDraft("leaf:draft:thread:main") || (container.querySelector("textarea") as HTMLTextAreaElement)
			.value).toBe("慢网消息");
		expect(text()).not.toContain("已发送，等待回复");
	});

	it(
		"main /api/say: retry re-POSTs with the same clientMutationId; 200 OK clears 「发送中…」 instantly, " +
			"starts 「已发送，等待回复」, SSE echo dedupes",
		async () => {
		vi.useFakeTimers();
		const store = new SyncStore();
		const { spy, resolve } = deferredFetch();
		act(() => root.render(<ChatPane store={store} issueId={null} />));
		typeAndSend("主对话指令");
		await flush(10_000);
		act(() => (container.querySelector("[data-chat-slow-retry]") as HTMLButtonElement).click());
		await flush();
		expect(spy).toHaveBeenCalledTimes(2);
		const cmid = bodyOf(spy, 0).clientMutationId!;
		expect(bodyOf(spy, 1).clientMutationId).toBe(cmid);
		expect(container.querySelector("[data-chat-slow-send]")).toBeNull();
		expect(text()).not.toContain("已发送，等待回复");

		resolve(1);
		await flush();
		// 200 OK, no SSE yet: bubble is delivered (not stuck) and the thinking indicator is live.
		expect(store.getRecentMessages()).toHaveLength(1);
		expect(store.getRecentMessages()[0]?.pending).toBe(false);
		expect(text()).not.toContain("发送中…");
		await flush(1_100);
		expect(text()).toContain("已发送，等待回复");
		await flush(10_000);
		expect(container.querySelector("[data-chat-slow-send]")).toBeNull();

		sseEcho(store, cmid, null, "主对话指令");
		const msgs = store.getRecentMessages();
		expect(msgs).toHaveLength(1);
		expect(msgs[0]?.id).toBe("inbox:777");
		expect(container.querySelectorAll("[data-message-pending='true']")).toHaveLength(0);
	});

	it("issue /api/issues/:id/say follows the exact same state machine", async () => {
		vi.useFakeTimers();
		const store = new SyncStore();
		const { spy, resolve } = deferredFetch();
		act(() => root.render(<ChatPane store={store} issueId="I3501" issueTitle="蓝图评审" undoWindowMs={500} />));
		typeAndSend("工单回复");
		await flush(500);
		expect(spy).toHaveBeenCalledTimes(1);
		expect(String(spy.mock.calls[0]?.[0])).toBe("/api/issues/I3501/say");
		expect(text()).toContain("发送中…");
		expect(text()).not.toContain("已发送，等待回复");

		await flush(10_000);
		expect(text()).toContain("网络较慢，仍在发送");
		expect(text()).not.toContain("已发送，等待回复");

		resolve();
		await flush();
		expect(container.querySelector("[data-chat-slow-send]")).toBeNull();
		expect(store.getRecentMessages()[0]?.pending).toBe(false);
		expect(text()).not.toContain("发送中…");
		await flush(1_100);
		expect(text()).toContain("已发送，等待回复");

		sseEcho(store, bodyOf(spy, 0).clientMutationId!, "I3501", "工单回复");
		expect(store.getRecentMessages()).toHaveLength(1);
		expect(store.getRecentMessages()[0]?.id).toBe("inbox:777");
	});

	it("cancel during a slow send never clobbers text typed meanwhile (both messages kept)", async () => {
		vi.useFakeTimers();
		const store = new SyncStore();
		deferredFetch();
		act(() => root.render(<ChatPane store={store} issueId={null} />));
		typeAndSend("msg 1");
		await flush(10_000);
		typeDraft("msg 2");
		act(() => (container.querySelector("[data-chat-slow-cancel]") as HTMLButtonElement).click());
		act(() => (container.querySelector("[data-chat-slow-cancel]") as HTMLButtonElement | null)?.click());
		await flush();
		expect(store.getRecentMessages()).toHaveLength(0);
		expect(readDraft("leaf:draft:thread:main")).toBe("msg 1\nmsg 2");
		expect((container.querySelector("textarea") as HTMLTextAreaElement).value).toBe("msg 1\nmsg 2");
	});

	it("slow-send banner is scoped to its own thread: switching threads hides it, switching back restores it",
		async () => {
		vi.useFakeTimers();
		const store = new SyncStore();
		const { spy } = deferredFetch();
		act(() => root.render(<ChatPane store={store} issueId="I3601" issueTitle="线程 A" undoWindowMs={500} />));
		typeAndSend("A 的消息");
		await flush(10_500);
		expect(container.querySelector("[data-chat-slow-send]")).not.toBeNull();

		act(() => root.render(<ChatPane store={store} issueId="I3602" issueTitle="线程 B" undoWindowMs={500} />));
		await flush();
		expect(container.querySelector("[data-chat-slow-send]")).toBeNull();
		expect(text()).not.toContain("网络较慢");

		act(() => root.render(<ChatPane store={store} issueId="I3601" issueTitle="线程 A" undoWindowMs={500} />));
		await flush();
		const retry = container.querySelector("[data-chat-slow-retry]") as HTMLButtonElement;
		act(() => {
			retry.click();
			retry.click(); // double-click is idempotent
		});
		await flush();
		expect(spy).toHaveBeenCalledTimes(2);
		expect(bodyOf(spy, 1).clientMutationId).toBe(bodyOf(spy, 0).clientMutationId);
	});
});

describe("slow-send banners keep accurate message previews without silent target swapping under serial FIFO queue",
	() => {
	it.each([null, "I5113"])("does not overwrite first slow-send bar when second message is queued behind it (%s)",
		async (issueId) => {
		vi.useFakeTimers();
		const store = new SyncStore();
		const { spy } = deferredFetch();
		act(() => root.render(<ChatPane store={store} issueId={issueId} issueTitle={issueId ? "慢网工单" : undefined} />));

		typeAndSend("旧指令甲");
		await flush(4_000);
		typeAndSend("更正指令乙");
		await flush();
		// B stays queued behind A so B never overtakes A or fires concurrently.
		expect(spy).toHaveBeenCalledTimes(1);

		// t=10s & t=14s: only A is in flight and its bar unambiguously previews A (never silently swapped to B).
		await flush(6_000);
		expect(container.querySelectorAll("[data-chat-slow-send]")).toHaveLength(1);
		expect(container.querySelector("[data-chat-slow-send]")?.textContent).toContain("旧指令甲");
		expect(container.querySelector("[data-chat-slow-send]")?.textContent).not.toContain("更正指令乙");

		await flush(4_000);
		const barsAt14s = Array.from(container.querySelectorAll<HTMLElement>("[data-chat-slow-send]"));
		expect(barsAt14s).toHaveLength(1);
		expect(barsAt14s[0]?.textContent).toContain("旧指令甲");
		expect(barsAt14s[0]?.textContent).not.toContain("更正指令乙");

		// Cancelling A aborts A, fences A on the server, and restores A + queued B in order without ever dispatching B.
		const cmidA = bodyOf(spy, 0).clientMutationId!;
		act(() => barsAt14s[0]!.querySelector<HTMLButtonElement>("[data-chat-slow-cancel]")!.click());
		await flush();
		expect(container.querySelectorAll("[data-chat-slow-send]")).toHaveLength(0);
		expect(spy.mock.calls.filter(([u]) => String(u).endsWith("/say"))).toHaveLength(1);
		expect(spy.mock.calls[1]?.[0]).toBe("/api/agents/root/interrupt");
		expect(JSON.parse(String(spy.mock.calls[1]?.[1]?.body ?? "{}"))).toMatchObject({ clientMutationIds: [
			cmidA], onlyInflight: true });
		expect(store.getRecentMessages()).toHaveLength(0);
		expect(readDraft(issueId ? draftKeyForIssue(issueId) : draftKeyForThread("main"))).toBe("旧指令甲\n更正指令乙");
	});

	it("retries slow head in place with attachment-only preview while keeping queued follow-up strictly behind it",
		async () => {
		vi.useFakeTimers();
		const store = new SyncStore();
		const { spy, resolve } = deferredFetch();
		act(() => root.render(<ChatPane store={store} issueId={null} />));

		act(() => appendDraftAttachments(draftKeyForThread("main"), [{ id: "att-1", kind: "file",
			name: "spec.pdf", url: "/api/files/spec" }]));
		act(() => (container.querySelector("[data-chat-send]") as HTMLButtonElement).click());
		await flush(4_000);
		typeAndSend("更正说明");
		await flush(10_000);

		const bars = Array.from(container.querySelectorAll<HTMLElement>("[data-chat-slow-send]"));
		expect(bars).toHaveLength(1);
		expect(bars[0]?.textContent).toContain("spec.pdf");
		const cmidA = bodyOf(spy, 0).clientMutationId!;

		// Retry A in place: re-POSTs cmidA, removes A's bar, keeps B queued behind A.
		act(() => bars[0]!.querySelector<HTMLButtonElement>("[data-chat-slow-retry]")!.click());
		await flush();
		expect(spy).toHaveBeenCalledTimes(2);
		expect(bodyOf(spy, 1).clientMutationId).toBe(cmidA);
		expect(container.querySelectorAll("[data-chat-slow-send]")).toHaveLength(0);

		// A's retry settles -> B automatically dispatches next and settles in FIFO order.
		resolve(1);
		await flush();
		expect(spy).toHaveBeenCalledTimes(3);
		const cmidB = bodyOf(spy, 2).clientMutationId!;
		expect(bodyOf(spy, 2).text).toBe("更正说明");
		resolve(2);
		await flush();
		expect(container.querySelectorAll("[data-chat-slow-send]")).toHaveLength(0);
		expect(store.getRecentMessages().map((m) => [m.clientMutationId, m.pending])).toEqual([
			[cmidA, false],
			[cmidB, false],
		]);
	});

	it("preserves slow-send previews across thread switches and clears only the active thread on stop", async () => {
		vi.useFakeTimers();
		const store = new SyncStore();
		const { spy, resolve } = deferredFetch();
		act(() => root.render(<ChatPane store={store} issueId="I5113" issueTitle="工单甲" liveActorId="agent1" />));
		typeAndSend("甲一");
		await flush(2_000);
		typeAndSend("甲二");
		await flush(10_000);
		expect(container.querySelectorAll("[data-chat-slow-send]")).toHaveLength(1);
		expect(container.querySelector("[data-chat-slow-send]")?.textContent).toContain("甲一");

		// Switch to another thread: bar is hidden; send a slow message in .
		act(() => root.render(<ChatPane store={store} issueId="I5114" issueTitle="工单乙" liveActorId="agent1" />));
		await flush();
		expect(container.querySelectorAll("[data-chat-slow-send]")).toHaveLength(0);
		typeAndSend("乙一");
		await flush(10_000);
		expect(container.querySelectorAll("[data-chat-slow-send]")).toHaveLength(1);
		expect(container.querySelector("[data-chat-slow-send]")?.textContent).toContain("乙一");

		// Switch back to : slow bar previewing 甲一 is restored.
		act(() => root.render(<ChatPane store={store} issueId="I5113" issueTitle="工单甲" liveActorId="agent1" />));
		await flush();
		expect(container.querySelectorAll("[data-chat-slow-send]")).toHaveLength(1);
		expect(container.querySelector("[data-chat-slow-send]")?.textContent).toContain("甲一");

		// Stop active thread : clears only 's slow bar and restores 甲一+甲二 in order; 's bar stays intact.
		act(() => container.querySelector<HTMLButtonElement>("[data-chat-stop]")!.click());
		resolve(spy.mock.calls.length - 1, Response.json({ ok: true, data: { reason: "cancelled", cancelled: 1 } }));
		await flush();
		expect(container.querySelectorAll("[data-chat-slow-send]")).toHaveLength(0);
		expect(readDraft(draftKeyForIssue("I5113"))).toBe("甲一\n甲二");

		act(() => root.render(<ChatPane store={store} issueId="I5114" issueTitle="工单乙" liveActorId="agent1" />));
		await flush();
		const otherBars = Array.from(container.querySelectorAll<HTMLElement>("[data-chat-slow-send]"));
		expect(otherBars).toHaveLength(1);
		expect(otherBars[0]?.textContent).toContain("乙一");
	});
});

describe("B: Kanban 进行中 cards show live Workers & slice names", () => {
	it("renders active slice names from the store's actors; no indicator when 0 running", async () => {
		vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ issues: [] }), { status: 200 })));
		const now = Date.now();
		const worker = (id: string, slice: string, status: WireActor["status"] = "running"): WireActor =>
			({ id, name: `Worker ${id}`, kind: "worker", status, issueId: "I50", updatedAt: now, meta: { slice } }) as WireActor;
		const store = new SyncStore();
		store.hydrate({
			epoch: "ep", minSeq: 1, seq: 1, serverTime: now, build: "test",
			actors: [worker("w1", "M1a"), worker("w2", "M1b"), worker("w3", "M3a"), { ...worker("w4", ""),
				meta: { slice: "  ", sliceName: "M2" } }, worker("w5", "M9", "exited")],
			openIssues: [issue("I50"), issue("I51")],
			issueDeps: [], recentMessages: [], unreadRepliesCount: 0,
		} as unknown as BootstrapResponse);
		await act(async () => {
			root.render(<KanbanBoard store={store} />);
			await new Promise((r) => setTimeout(r, 0));
		});
		const doing = container.querySelector("[data-kanban-column='doing']")!;
		const live = doing.querySelector("[data-kanban-card='I50']")!.parentElement!.querySelector<HTMLButtonElement>(
			"[data-kanban-worker]")!;
		expect(live.textContent).toBe("正在处理 · M1a / M1b / M3a / M2");
		expect(live.title).toContain("正在处理 · M1a / M1b / M3a / M2");
		expect(live.textContent).not.toContain("M9");
		const idle = doing.querySelector("[data-kanban-card='I51']")!.parentElement!;
		expect(idle.querySelector("[data-kanban-worker]")).toBeNull();
		expect(idle.textContent).not.toContain("正在处理");
		vi.unstubAllGlobals();
	});
});
