// @vitest-environment jsdom
import type { BootstrapResponse, WireActor, WireMessage } from "@/core/protocol/types.ts";
import { appendDraftAttachments, resetWorkspaceDrafts } from "@/core/state/draft-attachments.ts";
import { draftKeyForIssue, draftKeyForThread, readDraftState } from "@/core/state/drafts.ts";
import { SyncStore } from "@/data/sync-store.ts";
import { ChatPane } from "@/features/chat/ChatPane.tsx";
import { BranchConversation } from "@/features/chat/BranchConversation.tsx";
import { ToastHost } from "@/ui/feedback/Toast.tsx";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
	window.localStorage.clear();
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

const LONG_TAIL = "尾段核对结论：不可丢失。";
const LONG_DRAFT = `${"这是一段用于验证慢网长文引用的真实业务正文。".repeat(128)}${LONG_TAIL}`; // > 2,700 chars
const NEW_SHORT_DRAFT = "这是后来补充的十五字新草稿啊";
const QUOTED_REPLY = "上一条助手回复：请确认是否按此方案上线。";

const okJson = (data: unknown = { ok: true }) =>
	new Response(JSON.stringify(data), { status: 200, headers: { "content-type": "application/json" } });

function createDeferredNetwork() {
	const pending: Array<{
		url: string;
		init?: RequestInit;
		resolve: (res: Response) => void;
		reject: (err: unknown) => void;
	}> = [];
	const spy = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
		const url = String(input);
		if ((init?.method ?? "GET").toUpperCase() === "GET") {
			if (/^\/api\/issues\/[^/]+$/.test(url)) return Promise.resolve(okJson({ ok: true, replies: [] }));
			if (url.includes("/rounds")) return Promise.resolve(okJson({ ok: true, rounds: [] }));
			return Promise.resolve(okJson({ ok: true }));
		}
		return new Promise<Response>((resolve, reject) => {
			pending.push({ url, init, resolve, reject });
		});
	});
	vi.spyOn(globalThis, "fetch").mockImplementation(spy as unknown as typeof fetch);
	return { spy, pending };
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

function clickBtn(selector: string, index = 0): void {
	const el = container.querySelectorAll<HTMLButtonElement>(selector)[index];
	expect(el, `missing button ${selector}[${index}]`).toBeTruthy();
	act(() => el!.click());
}

function seedAssistantMessage(store: SyncStore, issueId: string | null): void {
	store.applyAction({
		seq: 1,
		ts: Date.now(),
		entityType: "message",
		entityId: "inbox:1",
		op: "upsert",
		payload: {
			id: "inbox:1",
			threadId: issueId ? `issue:${issueId}` : "main",
			issueId,
			role: "assistant",
			senderName: "助手",
			text: QUOTED_REPLY,
			createdAt: Date.now() - 2000,
		},
	} as Parameters<SyncStore["applyAction"]>[0]);
}

function simulateFullPageReload(issueId: string | null, extraMessages: WireMessage[] = []): SyncStore {
	act(() => root.unmount());
	root = createRoot(container);
	const freshStore = new SyncStore();
	seedAssistantMessage(freshStore, issueId);
	if (extraMessages.length > 0) {
		freshStore.hydrate({
			epoch: "ep-1",
			dbEpoch: "db-1",
			minSeq: 1,
			seq: 10,
			serverTime: Date.now(),
			build: "test",
			actors: [],
			openIssues: [],
			issueDeps: [],
			recentMessages: extraMessages,
			unreadRepliesCount: 0,
		} as unknown as BootstrapResponse);
	}
	act(() => root.render(<><ChatPane store={freshStore} issueId={issueId} liveActorId="agent1" /><ToastHost /></>));
	return freshStore;
}

describe.each([null, "I5123"])("quoted long draft preservation on abort/stop/reload (%s)", (issueId) => {
	const key = issueId ? draftKeyForIssue(issueId) : draftKeyForThread();
	const expectedUrl = issueId ? `/api/issues/${issueId}/say` : "/api/say";

	function startSlowQuotedSend(withAttachment = false) {
		vi.useFakeTimers();
		const store = new SyncStore();
		const net = createDeferredNetwork();
		seedAssistantMessage(store, issueId);
		act(() => root.render(<><ChatPane store={store} issueId={issueId} liveActorId="agent1" /><ToastHost /></>));
		clickBtn("[data-message-quote]");
		if (withAttachment) {
			act(() => { appendDraftAttachments(key, [{ id: "spec-1", kind: "file", name: "spec.md",
				url: "/api/files/spec-1" }]); });
		}
		typeDraft(LONG_DRAFT);
		clickBtn("[data-chat-send]");
		expect(net.pending).toHaveLength(1);
		expect(net.pending[0]!.url).toBe(expectedUrl);
		const sentBody = JSON.parse(String(net.pending[0]!.init?.body ?? "{}")) as {
			text: string;
			clientMutationId: string;
			files?: string[];
		};
		expect(sentBody.text).toContain(QUOTED_REPLY);
		expect(sentBody.text).toContain(LONG_TAIL);
		// User starts typing a new short draft while the long quoted send is still in-flight
		typeDraft(NEW_SHORT_DRAFT);
		expect(readDraftState(key)).toEqual({ text: NEW_SHORT_DRAFT, choices: [], quote: null });
		return { store, net, sentBody };
	}

	it("preserves quoted long draft as a persisted separate retry entry when clicking slow-send cancel", async () => {
		const { store, net, sentBody } = startSlowQuotedSend(true);
		await flush(10_100);
		expect(container.querySelector("[data-chat-slow-cancel]")).not.toBeNull();

		clickBtn("[data-chat-slow-cancel]");
		await flush();

		expect(net.pending[0]!.init?.signal?.aborted).toBe(true);
		expect(store.getRecentMessages().filter((m) => m.role === "user")).toHaveLength(0);
		expect(readDraftState(key)).toEqual({ text: NEW_SHORT_DRAFT, choices: [], quote: null });
		expect(container.querySelector("textarea")!.value).toBe(NEW_SHORT_DRAFT);

		const row = container.querySelector("[data-composer-error]");
		expect(row).not.toBeNull();
		expect(row?.textContent).toContain(QUOTED_REPLY);
		expect(row?.textContent).toContain(LONG_TAIL);
		expect(container.querySelector("[data-chat-error-retry]")).not.toBeNull();

		// Full page reload must keep both the new draft and the separate retry card
		simulateFullPageReload(issueId);
		await flush();
		expect(readDraftState(key)).toEqual({ text: NEW_SHORT_DRAFT, choices: [], quote: null });
		expect(container.querySelector("textarea")!.value).toBe(NEW_SHORT_DRAFT);
		const reloadedRow = container.querySelector("[data-composer-error]");
		expect(reloadedRow).not.toBeNull();
		expect(reloadedRow?.textContent).toContain(QUOTED_REPLY);
		expect(reloadedRow?.textContent).toContain(LONG_TAIL);

		// Retrying after reload resends the exact original payload without touching the new draft
		clickBtn("[data-chat-error-retry]");
		await flush();
		const retryReq = net.pending[net.pending.length - 1]!;
		expect(retryReq.url).toBe(expectedUrl);
		expect(JSON.parse(String(retryReq.init?.body ?? "{}"))).toEqual(sentBody);
		retryReq.resolve(okJson());
		await flush();

		expect(container.querySelector("[data-composer-error]")).toBeNull();
		expect(readDraftState(key)).toEqual({ text: NEW_SHORT_DRAFT, choices: [], quote: null });

		// Reloading again after successful retry must not resurrect the card
		simulateFullPageReload(issueId);
		await flush();
		expect(container.querySelector("[data-composer-error]")).toBeNull();
	});

	it("preserves quoted long draft as a persisted separate retry entry when clicking stop-turn", async () => {
		const { store, net, sentBody } = startSlowQuotedSend();
		clickBtn("[data-chat-stop]");
		expect(net.pending[0]!.init?.signal?.aborted).toBe(true);
		const interruptReq = net.pending.find((p) => p.url.endsWith("/interrupt"));
		expect(interruptReq).toBeTruthy();
		interruptReq!.resolve(okJson({ ok: true, data: { reason: "no_active_turn" } }));
		await flush();

		expect(store.getRecentMessages().filter((m) => m.role === "user")).toHaveLength(0);
		expect(readDraftState(key)).toEqual({ text: NEW_SHORT_DRAFT, choices: [], quote: null });
		const row = container.querySelector("[data-composer-error]");
		expect(row).not.toBeNull();
		expect(row?.textContent).toContain(QUOTED_REPLY);
		expect(row?.textContent).toContain(LONG_TAIL);

		// Survives full page reload and retries cleanly
		simulateFullPageReload(issueId);
		await flush();
		expect(container.querySelector("[data-composer-error]")?.textContent).toContain(LONG_TAIL);
		clickBtn("[data-chat-error-retry]");
		await flush();
		const retryReq = net.pending[net.pending.length - 1]!;
		expect(JSON.parse(String(retryReq.init?.body ?? "{}"))).toEqual(sentBody);
		retryReq.resolve(okJson());
		await flush();
		expect(container.querySelector("[data-composer-error]")).toBeNull();
		expect(readDraftState(key)).toEqual({ text: NEW_SHORT_DRAFT, choices: [], quote: null });
	});

	it("preserves in-flight quoted long draft across direct page reload (beforeunload/pagehide) and deduplicates",
		async () => {
		const { net, sentBody } = startSlowQuotedSend(true);

		act(() => {
			window.dispatchEvent(new Event("beforeunload"));
			window.dispatchEvent(new Event("pagehide"));
		});

		simulateFullPageReload(issueId);
		await flush();

		expect(readDraftState(key)).toEqual({ text: NEW_SHORT_DRAFT, choices: [], quote: null });
		expect(container.querySelector("textarea")!.value).toBe(NEW_SHORT_DRAFT);
		const rows = container.querySelectorAll("[data-composer-error]");
		expect(rows).toHaveLength(1);
		expect(rows[0]?.textContent).toContain(QUOTED_REPLY);
		expect(rows[0]?.textContent).toContain(LONG_TAIL);

		clickBtn("[data-chat-error-retry]");
		await flush();
		const retryReq = net.pending[net.pending.length - 1]!;
		expect(JSON.parse(String(retryReq.init?.body ?? "{}"))).toEqual(sentBody);
		retryReq.resolve(okJson());
		await flush();
		expect(container.querySelector("[data-composer-error]")).toBeNull();
	});

	it("auto-clears persisted unload retry entry if bootstrap confirms the message actually reached the server",
		async () => {
		const { sentBody } = startSlowQuotedSend();
		act(() => { window.dispatchEvent(new Event("pagehide")); });
		expect(localStorage.getItem(`leaf:draft-retry:chat:${key}`)).toContain(sentBody.clientMutationId);

		simulateFullPageReload(issueId, [{
			id: "inbox:99",
			threadId: issueId ? `issue:${issueId}` : "main",
			issueId,
			role: "user",
			senderName: "你",
			text: sentBody.text,
			createdAt: Date.now(),
			clientMutationId: sentBody.clientMutationId,
		}]);
		await flush();

		expect(container.querySelector("[data-composer-error]")).toBeNull();
		expect(localStorage.getItem(`leaf:draft-retry:chat:${key}`)).toBeNull();
		expect(readDraftState(key)).toEqual({ text: NEW_SHORT_DRAFT, choices: [], quote: null });
	});

	it("persists separate retry card from network reset across full page reload and removes permanently on dismiss",
		async () => {
		const { net } = startSlowQuotedSend();
		for (const [i, delay] of [1_000, 2_500, 5_000, 0].entries()) {
			net.pending[i]!.reject(new TypeError("Failed to fetch"));
			await flush(delay);
		}

		expect(container.querySelector("[data-composer-error]")?.textContent).toContain(LONG_TAIL);

		simulateFullPageReload(issueId);
		await flush();
		expect(container.querySelector("[data-composer-error]")?.textContent).toContain(QUOTED_REPLY);
		expect(container.querySelector("[data-composer-error]")?.textContent).toContain(LONG_TAIL);

		clickBtn('[aria-label="移除此重试记录"]');
		await flush();
		expect(container.querySelector("[data-composer-error]")).toBeNull();

		simulateFullPageReload(issueId);
		await flush();
		expect(container.querySelector("[data-composer-error]")).toBeNull();
		expect(readDraftState(key)).toEqual({ text: NEW_SHORT_DRAFT, choices: [], quote: null });
	});
});

describe("workspace reset, secret hygiene, and BranchConversation persistence", () => {
	it("clears persisted separate retries on resetWorkspaceDrafts(true) and never persists detected secrets", async () => {
		vi.useFakeTimers();
		const store = new SyncStore();
		const net = createDeferredNetwork();
		seedAssistantMessage(store, null);
		act(() => root.render(<><ChatPane store={store} issueId={null} liveActorId="agent1" /><ToastHost /></>));

		// 1. Secret draft stays in-memory only, never written to localStorage
		clickBtn("[data-message-quote]");
		const secretText = "token sk-" + "1234567890abcdefghijklmnopqrstuvwx";
		typeDraft(secretText);
		clickBtn("[data-secret-bypass]");
		clickBtn("[data-chat-send]");
		typeDraft(NEW_SHORT_DRAFT);
		net.pending[0]!.resolve(new Response(null, { status: 500 }));
		await flush();
		expect(container.querySelector("[data-composer-error]")?.textContent).toContain("sk-123456");
		for (let i = 0; i < localStorage.length; i++) {
			const k = localStorage.key(i)!;
			expect(localStorage.getItem(k) ?? "").not.toContain("sk-123456");
		}

		// 2. Normal separate retry is cleared on workspace epoch reset
		act(() => root.unmount());
		root = createRoot(container);
		localStorage.clear();
		const store2 = new SyncStore();
		seedAssistantMessage(store2, null);
		act(() => root.render(<><ChatPane store={store2} issueId={null} liveActorId="agent1" /><ToastHost /></>));
		clickBtn("[data-message-quote]");
		typeDraft(LONG_DRAFT);
		clickBtn("[data-chat-send]");
		typeDraft(NEW_SHORT_DRAFT);
		net.pending[1]!.resolve(new Response(null, { status: 500 }));
		await flush();
		expect(container.querySelector("[data-composer-error]")).not.toBeNull();

		act(() => resetWorkspaceDrafts(true));
		await flush();
		expect(container.querySelector("[data-composer-error]")).toBeNull();
		simulateFullPageReload(null);
		await flush();
		expect(container.querySelector("[data-composer-error]")).toBeNull();
	});

	it("preserves BranchConversation separate retry on stop and page reload", async () => {
		vi.useFakeTimers();
		const actor: WireActor = { id: "worker-1", name: "协作分支", kind: "worker", status: "idle", updatedAt: Date.now() };
		const store = new SyncStore();
		const net = createDeferredNetwork();
		const key = draftKeyForThread("actor:worker-1");
		act(() => root.render(<><BranchConversation actor={actor} store={store} /><ToastHost /></>));
		await flush();

		// Pre-populate quote directly as if user quoted a branch message
		act(() => {
			localStorage.setItem(key, `\0leaf:draft:v1:${JSON.stringify({
				text: LONG_DRAFT,
				choices: [],
				quote: { scopeKey: key, sourceMessageId: "m-1", authorLabel: "协作分支", excerpt: QUOTED_REPLY },
			})}`);
			window.dispatchEvent(new StorageEvent("storage", { key, newValue: localStorage.getItem(key) }));
		});
		await flush();

		clickBtn("[data-chat-send]");
		expect(net.pending).toHaveLength(1);
		const sentBody = JSON.parse(String(net.pending[0]!.init?.body ?? "{}")) as { text: string;
			clientMutationId: string; to: string };
		expect(sentBody.to).toBe("worker-1");
		typeDraft(NEW_SHORT_DRAFT);

		clickBtn("[data-chat-stop]");
		const interruptReq = net.pending.find((p) => p.url.endsWith("/interrupt"));
		interruptReq?.resolve(okJson({ ok: true, data: { reason: "no_active_turn" } }));
		await flush();

		expect(container.querySelector("[data-composer-error]")?.textContent).toContain(LONG_TAIL);

		// Simulate reload of BranchConversation
		act(() => root.unmount());
		root = createRoot(container);
		act(() => root.render(<><BranchConversation actor={actor} store={new SyncStore()} /><ToastHost /></>));
		await flush();
		expect(container.querySelector("[data-composer-error]")?.textContent).toContain(LONG_TAIL);
		expect(container.querySelector("textarea")!.value).toBe(NEW_SHORT_DRAFT);
	});
});
