// @vitest-environment jsdom
import type { BootstrapResponse, WireActor, WireIssueSummary } from "@/core/protocol/types.ts";
import {
	appendDraftAttachments,
	readDraftAttachments,
	readDraftQuote,
	writeDraftQuote,
} from "@/core/state/draft-attachments.ts";
import { draftKeyForIssue, draftKeyForThread, readDraft, resetDraftMemory, writeDraft } from "@/core/state/drafts.ts";
import { coldCache } from "@/data/cold-cache.ts";
import { LiveLaneStore } from "@/data/live-lane.ts";
import { SyncStore } from "@/data/sync-store.ts";
import { BranchConversation } from "@/features/chat/BranchConversation.tsx";
import { ChatPane, type ChatSendPayload } from "@/features/chat/ChatPane.tsx";
import { ToastHost } from "@/ui/feedback/Toast.tsx";
import { useSyncedDraft, useSyncedDraftAttachments } from "@/ui/feedback/draft-undo-hooks.ts";
import { act, useLayoutEffect } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	makeBootstrap as makeBootstrapBase,
	makeIssue as makeIssueBase,
	jsonRes as makeJsonResponse,
} from "../helpers/fixtures.ts";
import { flushMicrotasks, flushUntil } from "../helpers/dom.ts";

const NOW = Date.UTC(2026, 11, 19, 15, 30, 0);

function makeIssue(id: string, title: string, overrides: Partial<WireIssueSummary> = {}): WireIssueSummary {
	return makeIssueBase({
		id,
		title,
		state: "open",
		status: "doing",
		priority: 1,
		assigneeId: "agent1",
		updatedAt: NOW - 1_000,
		...overrides,
	});
}

function makeBootstrap(overrides: Partial<BootstrapResponse> = {}): BootstrapResponse {
	return makeBootstrapBase({
		epoch: "ep-i4313-i4323",
		serverTime: NOW,
		actors: [{ id: "agent1", name: "Master", kind: "root", status: "idle", updatedAt: NOW }],
		openIssues: [makeIssue("I100", "工单 A"), makeIssue("I200", "工单 B")],
		...overrides,
	});
}

function deferred<T>() {
	let resolve!: (value: T | PromiseLike<T>) => void;
	let reject!: (reason?: unknown) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

function setTextareaValue(el: HTMLTextAreaElement, value: string): void {
	Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(el, value);
	el.dispatchEvent(new Event("input", { bubbles: true }));
	el.dispatchEvent(new Event("change", { bubbles: true }));
}

describe("Console channel/composer state isolation", () => {
	let container: HTMLDivElement;
	let root: Root;

	beforeEach(() => {
		localStorage.clear();
		resetDraftMemory();
		sessionStorage.clear();
		coldCache.clear();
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

	it("tabs share uploaded attachments, edits, removals and send cleanup", async () => {
		const key = draftKeyForThread("main");
		const attKey = `leaf:draft-att:${key}`;
		const jan = { id: "jan", kind: "file" as const, name: "jan.csv", url: "/api/files/jan" };
		const feb = { ...jan, id: "feb", name: "feb.csv", url: "/api/files/feb" };
		const store = new SyncStore();
		store.hydrate(makeBootstrap());
		const sent: ChatSendPayload[] = [];
		act(() => root.render(<ChatPane store={store} issueId={null} messages={[]} dockedTabs undoWindowMs={0}
			onSendMessage={async (payload) => { sent.push(payload); }} />));
		const remote = (key: string, newValue: string | null) => {
			if (newValue === null) localStorage.removeItem(key);
			else localStorage.setItem(key, newValue);
			act(() => { window.dispatchEvent(new StorageEvent("storage", { key, newValue, storageArea: localStorage })); });
		};
		const names = () => Array.from(container.querySelectorAll("[data-composer-attachment]"), (
			el) => el.getAttribute("data-composer-attachment"));
		const send = () => act(() => container.querySelector<HTMLButtonElement>("[data-chat-send]")!.click());

		// A finishes uploading. B sees the same ready list and edits the shared draft.
		act(() => {
			writeDraft(key, "分析一月");
			appendDraftAttachments(key, [jan, { ...feb, uploading: true }, { ...feb, url: "blob:preview" }]);
		});
		expect(JSON.parse(localStorage.getItem(attKey)!)).toEqual([jan]);
		expect(sessionStorage.getItem(attKey)).toBeNull();
		remote(key, "分析二月");
		expect(container.querySelector("textarea")!.value).toBe("分析二月");
		expect(names()).toEqual(["jan"]);

		// B removes January and uploads February. A removes it and sees B's next upload.
		remote(attKey, null);
		expect(names()).toEqual([]);
		remote(attKey, JSON.stringify([feb]));
		expect(names()).toEqual(["feb"]);
		act(() => container.querySelector<HTMLButtonElement>('[aria-label="移除附件 feb.csv"]')!.click());
		expect(localStorage.getItem(attKey)).toBeNull();
		remote(attKey, JSON.stringify([feb]));
		send();
		await flushMicrotasks();
		expect(sent.map((p) => p.body)).toEqual(["分析二月\n\n[feb.csv](/api/files/feb)"]);
		expect(localStorage.getItem(attKey)).toBeNull();

		remote(attKey, JSON.stringify([jan]));
		remote(key, "分析一月");
		// B sends before A receives its storage events.
		localStorage.removeItem(attKey);
		send();
		expect(sent).toHaveLength(1);
		remote(attKey, null);
		remote(key, null);
		expect(names()).toEqual([]);
		expect(container.querySelector("textarea")!.value).toBe("");
	});

	it(
		"useSyncedChannel returns the new session draft, attachments, and quote synchronously on frame " +
			"1 (zero stale renders)",
		() => {
		const keyA = draftKeyForIssue("I100");
		const keyB = draftKeyForIssue("I200");
		const keyMain = draftKeyForThread("main");

		writeDraft(keyA, "I100 机密草稿");
		appendDraftAttachments(keyA, [{ id: "att-a", kind: "file", name: "a-secret.pdf", url: "/api/files/a1" }]);
		writeDraftQuote(keyA, { scopeKey: keyA, sourceMessageId: "m-a", authorLabel: "Agent A", excerpt: "来自 I100 的引用" });

		writeDraft(keyB, "I200 新草稿");
		appendDraftAttachments(keyB, [{ id: "att-b", kind: "file", name: "b-doc.txt", url: "/api/files/b1" }]);
		writeDraftQuote(keyB, { scopeKey: keyB, sourceMessageId: "m-b", authorLabel: "Agent B", excerpt: "来自 I200 的引用" });

		const observed: Array<{ k: string; draft: string; attIds: string[]; quoteId: string | null }> = [];
		let staleActionsFromA: {
			removeAttachment: (id: string) => void;
			clearAttachments: () => void;
			setQuote: (q: { scopeKey: string; sourceMessageId: string; authorLabel: string; excerpt: string }) => void;
			clearQuote: () => void;
		} | null = null;

		function Harness({ k }: { k: string }) {
			const { draft, quote, setQuote, clearQuote } = useSyncedDraft(k);
			const { attachments, removeAttachment, clearAttachments } = useSyncedDraftAttachments(k);
			observed.push({ k, draft, attIds: attachments.map((a) => a.id), quoteId: quote?.sourceMessageId ?? null });
			if (k === keyA) staleActionsFromA = { removeAttachment, clearAttachments, setQuote, clearQuote };
			return <div data-draft={draft} />;
		}

		act(() => root.render(<Harness k={keyA} />));
		act(() => root.render(<Harness k={keyB} />));
		act(() => root.render(<Harness k={keyMain} />));

		// Every single render pass for keyB and keyMain must match its own key — zero stale transition frame!
		const rendersForB = observed.filter((o) => o.k === keyB);
		expect(rendersForB.length).toBeGreaterThan(0);
		for (const r of rendersForB) {
			expect(r.draft).toBe("I200 新草稿");
			expect(r.attIds).toEqual(["att-b"]);
			expect(r.quoteId).toBe("m-b");
		}
		const rendersForMain = observed.filter((o) => o.k === keyMain);
		expect(rendersForMain.length).toBeGreaterThan(0);
		for (const r of rendersForMain) {
			expect(r.draft).toBe("");
			expect(r.attIds).toEqual([]);
			expect(r.quoteId).toBeNull();
		}

		// Returning to keyB and invoking stale mutators from keyA must never clobber keyB UI state
		act(() => root.render(<Harness k={keyB} />));
		act(() => {
			staleActionsFromA!.clearAttachments();
			staleActionsFromA!.clearQuote();
		});
		expect(observed[observed.length - 1]).toEqual({ k: keyB, draft: "I200 新草稿", attIds: ["att-b"], quoteId: "m-b" });
		expect(readDraftAttachments(keyB).map((a) => a.id)).toEqual(["att-b"]);
		expect(readDraftQuote(keyB)?.sourceMessageId).toBe("m-b");
	});

	it(
		"rapid send on the exact first transition frame of issue switch or dock tab switch never " +
			"cross-posts stale draft/quote/attachments",
		async () => {
		const store = new SyncStore();
		store.hydrate(makeBootstrap());
		const sent: ChatSendPayload[] = [];
		const onSendMessage = vi.fn(async (payload: ChatSendPayload) => {
			sent.push(payload);
		});

		const keyA = draftKeyForIssue("I100");
		const keyB = draftKeyForIssue("I200");
		const keyMain = draftKeyForThread("main");

		writeDraft(keyA, "I100 绝不能串发到 I200");
		appendDraftAttachments(keyA, [{ id: "att-a", kind: "file", name: "a.pdf", url: "/api/files/a" }]);
		writeDraftQuote(keyA, { scopeKey: keyA, sourceMessageId: "msg-a", authorLabel: "Agent A", excerpt: "I100 引用内容" });

		// 1) Switch I100 -> I200 (empty): inspect DOM & press Enter inside useLayoutEffect BEFORE passive useEffect flushes
		let frame1TextareaVal: string | null = null;
		let frame1AttachmentCount = -1;
		let frame1QuoteText: string | null = null;
		let triggerFirstFrameSend = false;

		function FirstFrameProbe({ issueId }: { issueId: string | null }) {
			useLayoutEffect(() => {
				if (!triggerFirstFrameSend) return;
				triggerFirstFrameSend = false;
				const textarea = container.querySelector<HTMLTextAreaElement>("textarea")!;
				frame1TextareaVal = textarea.value;
				frame1AttachmentCount = container.querySelectorAll("[data-composer-attachment]").length;
				frame1QuoteText = container.querySelector("[data-quote-excerpt]")?.textContent ?? null;
				// Rapid Enter on the transition frame (before passive useEffect flushes)
				textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
				container.querySelector<HTMLButtonElement>("[data-chat-send]")?.click();
			}, [issueId]);
			return (
				<ChatPane
					store={store}
					issueId={issueId}
					messages={[]}
					dockedTabs
					undoWindowMs={0}
					onSendMessage={onSendMessage}
				/>
			);
		}

		act(() => root.render(<FirstFrameProbe issueId="I100" />));
		expect(container.querySelector<HTMLTextAreaElement>("textarea")!.value).toBe("I100 绝不能串发到 I200");
		expect(container.querySelectorAll("[data-composer-attachment]")).toHaveLength(1);
		expect(container.querySelector("[data-quote-excerpt]")?.textContent).toBe("I100 引用内容");

		triggerFirstFrameSend = true;
		act(() => root.render(<FirstFrameProbe issueId="I200" />));
		await flushMicrotasks();

		expect(frame1TextareaVal).toBe("");
		expect(frame1AttachmentCount).toBe(0);
		expect(frame1QuoteText).toBeNull();
		expect(sent).toHaveLength(0);
		// I100 draft/attachments/quote must remain untouched
		expect(readDraft(keyA)).toBe("I100 绝不能串发到 I200");
		expect(readDraftAttachments(keyA).map((a) => a.id)).toEqual(["att-a"]);
		expect(readDraftQuote(keyA)?.sourceMessageId).toBe("msg-a");

		// 2) Switch I100 -> I200 when I200 has its own draft: rapid frame-1 send must deliver ONLY I200's content to I200
		writeDraft(keyB, "I200 正文");
		act(() => root.render(<FirstFrameProbe issueId="I100" />));
		triggerFirstFrameSend = true;
		act(() => root.render(<FirstFrameProbe issueId="I200" />));
		await flushMicrotasks();

		expect(frame1TextareaVal).toBe("I200 正文");
		expect(sent).toHaveLength(1);
		expect(sent[0]!.issueId).toBe("I200");
		expect(sent[0]!.body).toBe("I200 正文");
		expect(readDraft(keyA)).toBe("I100 绝不能串发到 I200");

		// 3) Docked tab switch 当前工单(I100) -> 主对话 via flushSync: frame 1 must immediately show 主对话 draft, never I100's
		writeDraft(keyMain, "主对话独立草稿");
		act(() => root.render(<FirstFrameProbe issueId="I100" />));
		act(() => {
			flushSync(() => {
				container.querySelector<HTMLButtonElement>('[data-chat-tab="main"]')!.click();
			});
			expect(container.querySelector<HTMLTextAreaElement>("textarea")!.value).toBe("主对话独立草稿");
			expect(container.querySelectorAll("[data-composer-attachment]")).toHaveLength(0);
			expect(container.querySelector("[data-quote-strip]")).toBeNull();
		});

		// 4) Switching I100 (while on 主对话 dock tab) -> I200 must switch back to I200's issue draft on frame 1 (no
		// main-tab flash)
		writeDraft(keyB, "切单后首帧即见 I200");
		triggerFirstFrameSend = true;
		act(() => root.render(<FirstFrameProbe issueId="I200" />));
		await flushMicrotasks();
		expect(frame1TextareaVal).toBe("切单后首帧即见 I200");
		expect(sent).toHaveLength(2);
		expect(sent[1]!.issueId).toBe("I200");
		expect(sent[1]!.body).toBe("切单后首帧即见 I200");
		expect(readDraft(keyMain)).toBe("主对话独立草稿");
	});

	it(
		"#1: isolates awaitingReplySince per channel across dock-tab & issue switches (including POST resolving while away)",
		async () => {
		vi.useFakeTimers();
		const store = new SyncStore();
		store.hydrate(makeBootstrap());
		const liveLane = new LiveLaneStore();

		const send1 = deferred<void>();
		const onSendMessage = vi.fn(async (_payload: ChatSendPayload) => send1.promise);

		act(() => {
			root.render(
				<ChatPane
					store={store}
					liveLane={liveLane}
					issueId="I100"
					dockedTabs
					undoWindowMs={0}
					onSendMessage={onSendMessage}
				/>,
			);
		});

		// Send on I100, then switch dock tab to 主对话 BEFORE POST returns 200 OK
		const textarea = container.querySelector<HTMLTextAreaElement>("textarea")!;
		act(() => setTextareaValue(textarea, "请帮我查下 I100"));
		act(() => container.querySelector<HTMLButtonElement>("[data-chat-send]")!.click());
		expect(onSendMessage).toHaveBeenCalledTimes(1);

		act(() => container.querySelector<HTMLButtonElement>('[data-chat-tab="main"]')!.click());
		expect(container.querySelector("[data-chat-stop]")).toBeNull();

		// POST for I100 resolves while user is viewing 主对话
		send1.resolve();
		await act(async () => {
			await vi.advanceTimersByTimeAsync(1_100);
			for (let i = 0; i < 6; i += 1) await Promise.resolve();
		});

		// 主对话 must NOT show I100's thinking or Stop button
		expect(container.querySelector("[data-chat-stop]")).toBeNull();
		expect(container.textContent).not.toContain("已发送，等待回复");

		// Switch dock tab back to 当前工单 (I100): BOTH 「已发送，等待回复…」 and 「停止」 MUST be present!
		act(() => container.querySelector<HTMLButtonElement>('[data-chat-tab="issue"]')!.click());
		expect(container.querySelector("[data-chat-stop]")).not.toBeNull();
		expect(container.textContent).toContain("已发送，等待回复");

		// Switch issue I100 -> I200 -> I100: I200 stays clean, I100 keeps thinking & Stop
		act(() => {
			root.render(
				<ChatPane
					store={store}
					liveLane={liveLane}
					issueId="I200"
					dockedTabs
					undoWindowMs={0}
					onSendMessage={onSendMessage}
				/>,
			);
		});
		expect(container.querySelector("[data-chat-stop]")).toBeNull();
		expect(container.textContent).not.toContain("已发送，等待回复");

		act(() => {
			root.render(
				<ChatPane
					store={store}
					liveLane={liveLane}
					issueId="I100"
					dockedTabs
					undoWindowMs={0}
					onSendMessage={onSendMessage}
				/>,
			);
		});
		expect(container.querySelector("[data-chat-stop]")).not.toBeNull();
		expect(container.textContent).toContain("已发送，等待回复");

		// While viewing I200, an assistant reply arrives for I100 via SSE -> clears I100 awaiting state in background
		act(() => {
			root.render(
				<ChatPane
					store={store}
					liveLane={liveLane}
					issueId="I200"
					dockedTabs
					undoWindowMs={0}
					onSendMessage={onSendMessage}
				/>,
			);
		});
		act(() => {
			store.applyAction({
				seq: 20,
				ts: Date.now() + 50,
				entityType: "message",
				entityId: "reply-i100",
				op: "upsert",
				payload: {
					id: "reply-i100",
					threadId: "issue:I100",
					issueId: "I100",
					role: "assistant",
					senderId: "agent1",
					senderName: "Master",
					text: "I100 已处理完成",
					createdAt: Date.now() + 50,
				},
			});
		});
		act(() => {
			root.render(
				<ChatPane
					store={store}
					liveLane={liveLane}
					issueId="I100"
					dockedTabs
					undoWindowMs={0}
					onSendMessage={onSendMessage}
				/>,
			);
		});
		expect(container.textContent).toContain("I100 已处理完成");
		expect(container.querySelector("[data-chat-stop]")).toBeNull();
		expect(container.textContent).not.toContain("已发送，等待回复");
	});

	it(
		"#1 (BranchConversation): preserves actorA awaiting state when switching actorA -> actorB -> " +
			"actorA before POST returns",
		async () => {
		const actorA: WireActor = { id: "worker-a", name: "分支 A", kind: "worker", status: "idle", updatedAt: NOW };
		const actorB: WireActor = { id: "worker-b", name: "分支 B", kind: "worker", status: "idle", updatedAt: NOW };
		const store = new SyncStore();
		store.hydrate(makeBootstrap({ actors: [actorA, actorB] }));
		const liveLane = new LiveLaneStore();

		const sayDeferred = deferred<Response>();
		vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
			if (String(input).includes("/api/say") && init?.method === "POST") return sayDeferred.promise;
			return Promise.resolve(makeJsonResponse({ rounds: [] }));
		});

		writeDraft(draftKeyForThread("actor:worker-a"), "执行任务 A");
		act(() => root.render(<BranchConversation actor={actorA} store={store} liveLane={liveLane} />));
		await flushMicrotasks();

		act(() => container.querySelector<HTMLButtonElement>("[data-chat-send]")!.click());
		// Switch to actorB before POST returns
		act(() => root.render(<BranchConversation actor={actorB} store={store} liveLane={liveLane} />));
		await flushMicrotasks();
		expect(container.querySelector("[data-chat-stop]")).toBeNull();

		// Resolve actorA POST while viewing actorB
		sayDeferred.resolve(makeJsonResponse({ ok: true }));
		await flushMicrotasks();
		expect(container.querySelector("[data-chat-stop]")).toBeNull();

		// Switch back to actorA: Stop button and live trace tail must be preserved
		act(() => root.render(<BranchConversation actor={actorA} store={store} liveLane={liveLane} />));
		await flushMicrotasks();
		expect(container.querySelector("[data-chat-stop]")).not.toBeNull();
		expect(container.querySelector("[data-live-stream-tail]")).not.toBeNull();
	});

	it(
		"#2: isolates stoppingTurn per channel so an earlier interrupt finally never unlocks another " +
			"channel's in-flight stop",
		async () => {
		const store = new SyncStore();
		store.hydrate(
			makeBootstrap({
				actors: [
					{ id: "agent1", name: "Master", kind: "root", status: "idle", updatedAt: NOW },
					{ id: "w1", name: "Worker 1", kind: "worker", status: "running", issueId: "I100", updatedAt: NOW },
					{ id: "w2", name: "Worker 2", kind: "worker", status: "running", issueId: "I200", updatedAt: NOW },
				],
				openIssues: [
					makeIssue("I100", "工单 A", { assigneeId: "w1" }),
					makeIssue("I200", "工单 B", { assigneeId: "w2" }),
				],
			}),
		);
		const liveLane = new LiveLaneStore();

		const interruptW1 = deferred<Response>();
		const interruptW2 = deferred<Response>();
		const interruptCalls: string[] = [];
		const scopes: unknown[] = [];
		const fetchImpl = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
			if (String(input).endsWith("/interrupt")) scopes.push(JSON.parse(String(init?.body)).issueId);
			const url = String(input);
			if (url.includes("/api/agents/w1/interrupt")) {
				interruptCalls.push("w1");
				return interruptW1.promise;
			}
			if (url.includes("/api/agents/w2/interrupt")) {
				interruptCalls.push("w2");
				return interruptW2.promise;
			}
			return Promise.resolve(makeJsonResponse({ ok: true, replies: [] }));
		}) as unknown as typeof fetch;

		// 1) Click Stop on I100 -> w1 interrupt is in flight; button disables as "停止中…"
		act(() => root.render(<ChatPane store={store} liveLane={liveLane} fetchImpl={fetchImpl}
			issueId="I100" messages={[]} />));
		const stopI100 = container.querySelector<HTMLButtonElement>("[data-chat-stop]")!;
		expect(stopI100.disabled).toBe(false);
		act(() => stopI100.click());
		expect(container.querySelector<HTMLButtonElement>("[data-chat-stop]")!.disabled).toBe(true);
		expect(container.querySelector<HTMLButtonElement>("[data-chat-stop]")!.textContent).toContain("停止中…");

		// 2) Switch to I200 -> I200 Stop button is enabled & independent
		act(() => root.render(<ChatPane store={store} liveLane={liveLane} fetchImpl={fetchImpl}
			issueId="I200" messages={[]} />));
		const stopI200 = container.querySelector<HTMLButtonElement>("[data-chat-stop]")!;
		expect(stopI200.disabled).toBe(false);
		expect(stopI200.textContent).toContain("停止");

		// 3) Switch back to I100 while w1 interrupt is still in flight -> I100 MUST still be locked ("停止中…") and
		// ignore repeat clicks
		act(() => root.render(<ChatPane store={store} liveLane={liveLane} fetchImpl={fetchImpl}
			issueId="I100" messages={[]} />));
		const stopI100Again = container.querySelector<HTMLButtonElement>("[data-chat-stop]")!;
		expect(stopI100Again.disabled).toBe(true);
		expect(stopI100Again.textContent).toContain("停止中…");
		act(() => stopI100Again.click());
		expect(interruptCalls).toEqual(["w1"]);

		// 4) Switch to I200 and click Stop -> both w1 and w2 interrupts are in flight
		act(() => root.render(<ChatPane store={store} liveLane={liveLane} fetchImpl={fetchImpl}
			issueId="I200" messages={[]} />));
		act(() => container.querySelector<HTMLButtonElement>("[data-chat-stop]")!.click());
		expect(container.querySelector<HTMLButtonElement>("[data-chat-stop]")!.disabled).toBe(true);
		expect(interruptCalls).toEqual(["w1", "w2"]);
		expect(scopes).toEqual(["I100", "I200"]);

		// 5) Resolve I100's interrupt FIRST while viewing I200 -> I200 MUST REMAIN locked ("停止中…")!
		interruptW1.resolve(makeJsonResponse({ ok: true, data: { interrupted: true } }));
		await flushMicrotasks();
		const stopI200Mid = container.querySelector<HTMLButtonElement>("[data-chat-stop]")!;
		expect(stopI200Mid.disabled).toBe(true);
		expect(stopI200Mid.textContent).toContain("停止中…");

		// 6) Resolve I200's interrupt -> now I200 unlocks cleanly
		interruptW2.resolve(makeJsonResponse({ ok: true, data: { interrupted: true } }));
		await flushMicrotasks();
		expect(container.querySelector<HTMLButtonElement>("[data-chat-stop]")!.disabled).toBe(false);
	});

	it(
		"#3: continues multi-file upload queue across ChatPane unmount/remount (board/artifacts/" +
			"settings switch) and toasts background errors",
		async () => {
		const store = new SyncStore();
		store.hydrate(makeBootstrap());

		const uploadQueue: Array<{ name: string; resolve: (res: Response) => void; reject: (err: unknown) => void }> = [];
		vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
			if (String(input) === "/api/files") {
				const headers = init?.headers as Record<string, string> | undefined;
				const name = decodeURIComponent(headers?.["X-File-Name"] ?? headers?.["x-file-name"] ?? "");
				const d = deferred<Response>();
				uploadQueue.push({ name, resolve: d.resolve, reject: d.reject });
				return d.promise;
			}
			return Promise.resolve(makeJsonResponse({ ok: true, replies: [] }));
		});

		function Shell({ showChat }: { showChat: boolean }) {
			return (
				<>
					<ToastHost />
					{showChat ? <ChatPane store={store} issueId="I100" messages={[]} undoWindowMs={0} /> : <div
						data-board-view="">看板</div>}
				</>
			);
		}

		act(() => root.render(<Shell showChat />));
		const fileInput = container.querySelector<HTMLInputElement>("[data-chat-file-input]")!;
		Object.defineProperty(fileInput, "files", {
			value: [
				new File(["1"], "u1.txt", { type: "text/plain" }),
				new File(["2"], "u2-fail.txt", { type: "text/plain" }),
				new File(["3"], "u3.txt", { type: "text/plain" }),
			],
			configurable: true,
		});
		act(() => fileInput.dispatchEvent(new Event("change", { bubbles: true })));

		expect(container.querySelectorAll("[data-composer-attachment]")).toHaveLength(3);
		expect(uploadQueue.map((u) => u.name)).toEqual(["u1.txt"]);

		// Navigate away to Board (unmounts ChatPane while u1.txt is still in flight)
		act(() => root.render(<Shell showChat={false} />));
		expect(container.querySelector("[data-board-view]")).not.toBeNull();
		expect(container.querySelector("[data-chat-pane]")).toBeNull();

		// u1.txt finishes while unmounted -> u2-fail.txt MUST automatically start uploading (NOT silently dropped!)
		uploadQueue.shift()!.resolve(makeJsonResponse({ id: "u1", url: "/api/files/u1", name: "u1.txt" }));
		await flushMicrotasks();
		expect(uploadQueue.map((u) => u.name)).toEqual(["u2-fail.txt"]);

		// u2-fail.txt fails with HTTP 500 while unmounted -> danger Toast appears AND u3.txt MUST start uploading!
		uploadQueue.shift()!.resolve(makeJsonResponse({ error: "boom" }, 500));
		await flushUntil(() => !!container.querySelector("[data-toast-host]")?.textContent?.includes("u2-fail.txt"));
		expect(container.querySelector("[data-toast-host]")?.textContent).toContain("u2-fail.txt");
		expect(uploadQueue.map((u) => u.name)).toEqual(["u3.txt"]);

		// Return from Board back to I100 while u3.txt is STILL in flight:
		// u1.txt is persisted and u3.txt MUST stay visible as uploading (keeping Send disabled) until u3.txt finishes!
		act(() => root.render(<Shell showChat />));
		expect(container.querySelectorAll("[data-composer-attachment]")).toHaveLength(2);
		expect(container.textContent).toContain("u1.txt");
		expect(container.textContent).toContain("u3.txt");
		expect(container.querySelector<HTMLButtonElement>("[data-chat-send]")!.disabled).toBe(true);

		// u3.txt finishes -> u1.txt & u3.txt are persisted on I100, u2-fail.txt stays retryable and blocks Send until
		// resolved
		uploadQueue.shift()!.resolve(makeJsonResponse({ id: "u3", url: "/api/files/u3", name: "u3.txt" }));
		await flushMicrotasks();
		expect(container.querySelectorAll("[data-composer-attachment]")).toHaveLength(2);
		expect(container.textContent).toContain("u3.txt");
		expect(container.querySelector("[data-composer-error]")?.textContent).toContain("u2-fail.txt");
		expect(container.querySelector<HTMLButtonElement>("[data-chat-send]")!.disabled).toBe(true);
		act(() => container.querySelector<HTMLButtonElement>('[aria-label="移除此重试记录"]')!.click());
		expect(container.querySelector<HTMLButtonElement>("[data-chat-send]")!.disabled).toBe(false);
		expect(readDraftAttachments(draftKeyForIssue("I100")).map((a) => a.name)).toEqual(["u1.txt", "u3.txt"]);
		expect(readDraftAttachments(draftKeyForIssue("I200"))).toEqual([]);
	});
});
