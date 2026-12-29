// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { BootstrapResponse, WireIssueSummary } from "@/core/protocol/types.ts";
import { appendDraftAttachments, readDraftAttachments, resetWorkspaceDrafts } from "@/core/state/draft-attachments.ts";
import {
	draftKeyForIssue,
	draftKeyForThread,
	readDraft,
	readDraftState,
	resetDraftMemory,
} from "@/core/state/drafts.ts";
import { ColdCache } from "@/data/cold-cache.ts";
import { SyncStore } from "@/data/sync-store.ts";
import { ChatPane } from "@/features/chat/ChatPane.tsx";

let container: HTMLDivElement;
let root: Root;

type FetchSpy = ReturnType<typeof vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>>;

function setTextareaValue(el: HTMLTextAreaElement, value: string): void {
	const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
	setter.call(el, value);
	el.dispatchEvent(new Event("input", { bubbles: true }));
}

async function flush(ms = 0): Promise<void> {
	await act(async () => {
		if (ms > 0) await vi.advanceTimersByTimeAsync(ms);
		await Promise.resolve();
		await Promise.resolve();
	});
}

function makeBootstrap(overrides: Partial<BootstrapResponse> = {}): BootstrapResponse {
	return {
		epoch: "ep-1", dbEpoch: "db-1", minSeq: 1, seq: 10, serverTime: Date.now(), build: "test",
		actors: [{ id: "agent1", name: "Master", kind: "root", status: "idle", updatedAt: Date.now() }],
		openIssues: [{ id: "I5130", num: 5130, title: "重连刷新草稿去重", state: "doing", status: "doing",
			priority: 1, updatedAt: Date.now(), hasArtifacts: false, artifactCount: 0, sources: [] } as WireIssueSummary],
		issueDeps: [], recentMessages: [], unreadRepliesCount: 0,
		...overrides,
	};
}

function sayCalls(spy: FetchSpy) {
	return spy.mock.calls.filter(([u]) => String(u).includes("/say"));
}

function sayBodyOf(spy: FetchSpy, callIndex = 0): { clientMutationId?: string; text?: string;
	images?: string[]; files?: string[] } {
	return JSON.parse(String(sayCalls(spy)[callIndex]?.[1]?.body ?? "{}"));
}

function typeDraft(value: string): void {
	const ta = container.querySelector<HTMLTextAreaElement>("textarea")!;
	act(() => setTextareaValue(ta, value));
}

function pressEnterToSend(): void {
	const ta = container.querySelector<HTMLTextAreaElement>("textarea")!;
	act(() => {
		ta.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
	});
}

function simulateFullPageReload(): { store: SyncStore; cache: ColdCache } {
	act(() => root.render(null));
	// Wipe in-memory draft/attachment caches without touching localStorage, matching a full browser reload.
	resetDraftMemory();
	return { store: new SyncStore(), cache: new ColdCache() };
}

beforeEach(() => {
	vi.useFakeTimers();
	resetWorkspaceDrafts(true);
	localStorage.clear();
	container = document.createElement("div");
	document.body.appendChild(container);
	root = createRoot(container);
});

afterEach(() => {
	act(() => root.unmount());
	container.remove();
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

describe("full-page reload draft echo reconciliation and idempotent clientMutationId reuse", () => {
	it.each([
		{ issueId: null as string | null, hydrateBeforeMount: false },
		{ issueId: null as string | null, hydrateBeforeMount: true },
		{ issueId: "I5130" as string | null, hydrateBeforeMount: false },
		{ issueId: "I5130" as string | null, hydrateBeforeMount: true },
	])(
		"clears restored draft on reload when bootstrap already has committed message (issue=$issueId, " +
			"hydrateBeforeMount=$hydrateBeforeMount)",
		async ({ issueId, hydrateBeforeMount }) => {
		const key = issueId ? draftKeyForIssue(issueId) : draftKeyForThread("main");
		const store1 = new SyncStore();
		store1.hydrate(makeBootstrap());
		const fetch1: FetchSpy = vi.fn(async (input: RequestInfo | URL) => {
			if (String(input).includes("/say")) throw new TypeError("Failed to fetch");
			return Response.json({ issue: makeBootstrap().openIssues[0], replies: [] });
		});

		act(() => root.render(<ChatPane store={store1} issueId={issueId} liveActorId="agent1"
			cache={new ColdCache()} fetchImpl={fetch1} />));
		typeDraft("把变更发布到预发环境");
		pressEnterToSend();
		await flush(8_500);

		const cmid = sayBodyOf(fetch1, 0).clientMutationId!;
		expect(cmid).toBeTruthy();
		expect(readDraft(key)).toBe("把变更发布到预发环境");

		// Simulate full browser reload after network recovers; server already committed the message and replied.
		const { store: store2, cache: cache2 } = simulateFullPageReload();
		const fetch2: FetchSpy = vi.fn(async () => Response.json({ issue: makeBootstrap().openIssues[0], replies: [] }));
		const now = Date.now();
		const bootWithCommitted = makeBootstrap({
			seq: 20,
			recentMessages: [
				{
					id: "inbox:501", seq: 1_000_000_501, threadId: issueId ?? "main", issueId,
					role: "user", senderId: "user", senderName: "Owner", text: "把变更发布到预发环境",
					createdAt: now - 2000, clientMutationId: cmid, receipt: { deliveredAt: now - 2000, readAt: now - 1000 },
				},
				{
					id: "inbox:502", seq: 1_000_000_502, threadId: issueId ?? "main", issueId,
					role: "assistant", senderId: "agent1", senderName: "Master", text: "已发布完成。",
					createdAt: now - 500,
				},
			],
		});

		if (hydrateBeforeMount) {
			store2.hydrate(bootWithCommitted);
			act(() => root.render(<ChatPane store={store2} issueId={issueId} liveActorId="agent1"
				cache={cache2} fetchImpl={fetch2} />));
		} else {
			act(() => root.render(<ChatPane store={store2} issueId={issueId} liveActorId="agent1"
				cache={cache2} fetchImpl={fetch2} />));
			act(() => store2.hydrate(bootWithCommitted));
		}
		await flush();

		expect(readDraft(key)).toBe("");
		expect(localStorage.getItem(key)).toBeNull();
		expect(container.querySelector<HTMLTextAreaElement>("textarea")!.value).toBe("");

		// Pressing Enter on the reloaded page must NOT submit a duplicate message.
		pressEnterToSend();
		await flush();
		expect(sayCalls(fetch2)).toHaveLength(0);
	});

	it("clears restored issue draft on reload when committed message is loaded via GET /api/issues/:id history",
		async () => {
		const issueId = "I5130";
		const key = draftKeyForIssue(issueId);
		const store1 = new SyncStore();
		store1.hydrate(makeBootstrap());
		const fetch1: FetchSpy = vi.fn(async (input: RequestInfo | URL) => {
			if (String(input).includes("/say")) throw new TypeError("Failed to fetch");
			return Response.json({ issue: makeBootstrap().openIssues[0], replies: [] });
		});

		act(() => root.render(<ChatPane store={store1} issueId={issueId} liveActorId="agent1"
			cache={new ColdCache()} fetchImpl={fetch1} />));
		typeDraft("确认工单方案");
		pressEnterToSend();
		await flush(8_500);

		const cmid = sayBodyOf(fetch1, 0).clientMutationId!;
		expect(readDraft(key)).toBe("确认工单方案");

		// Reload where bootstrap.recentMessages no longer includes (pushed out of 50-item window)
		// so the committed user message arrives only via GET /api/issues/ replies.
		const { store: store2, cache: cache2 } = simulateFullPageReload();
		store2.hydrate(makeBootstrap({ seq: 80, recentMessages: [] }));
		const fetch2: FetchSpy = vi.fn(async (input: RequestInfo | URL) => {
			const url = String(input);
			if (url.includes("/api/issues/I5130") && !url.includes("/say")) {
				return Response.json({
					issue: makeBootstrap().openIssues[0],
					replies: [{
						id: "601", seq: 601, ref: "inbox:601", kind: "user", from: "user", to: "agent1",
						about: issueId, text: "确认工单方案", createdAt: Date.now() - 1000,
						payload: { issueId, clientMutationId: cmid },
					}],
				});
			}
			return Response.json({ ok: true, seq: 81 });
		});

		act(() => root.render(<ChatPane store={store2} issueId={issueId} liveActorId="agent1" cache={cache2}
			fetchImpl={fetch2} />));
		await flush();

		expect(readDraft(key)).toBe("");
		expect(localStorage.getItem(key)).toBeNull();
		expect(container.querySelector<HTMLTextAreaElement>("textarea")!.value).toBe("");
	});

	it("clears restored main draft when committed message is loaded via older feed history pagination", async () => {
		const key = draftKeyForThread("main");
		const store1 = new SyncStore();
		store1.hydrate(makeBootstrap());
		const fetch1: FetchSpy = vi.fn(async () => { throw new TypeError("Failed to fetch"); });

		act(() => root.render(<ChatPane store={store1} issueId={null} liveActorId="agent1" fetchImpl={fetch1} />));
		typeDraft("翻历史才看到的指令");
		pressEnterToSend();
		await flush(8_500);
		const cmid = sayBodyOf(fetch1, 0).clientMutationId!;

		const { store: store2 } = simulateFullPageReload();
		store2.hydrate(makeBootstrap({
			seq: 100, hasOlderMessages: true,
			recentMessages: [{ id: "inbox:900", seq: 1_000_000_900, threadId: "main", issueId: null,
				role: "assistant", text: "较新回复", createdAt: Date.now() }],
		}));
		const fetch2: FetchSpy = vi.fn(async () => Response.json({
			feed: [{
				kind: "user", at: Date.now() - 5000, text: "翻历史才看到的指令", ref: "inbox:500",
				from: "user", to: "agent1", seq: 1_000_000_500, clientMutationId: cmid,
			}],
			more: false,
		}));

		act(() => root.render(<ChatPane store={store2} issueId={null} liveActorId="agent1" fetchImpl={fetch2} />));
		expect(readDraft(key)).toBe("翻历史才看到的指令");

		await act(async () => {
			await store2.loadOlderMessages({ scope: "main", fetchImpl: fetch2 });
		});
		await flush();

		expect(readDraft(key)).toBe("");
		expect(container.querySelector<HTMLTextAreaElement>("textarea")!.value).toBe("");
	});

	it.each([null, "I5130"])("reuses the same clientMutationId when resending untouched draft after reload (issue=%s)",
		async (issueId) => {
		const key = issueId ? draftKeyForIssue(issueId) : draftKeyForThread("main");
		const store1 = new SyncStore();
		store1.hydrate(makeBootstrap());
		const fetch1: FetchSpy = vi.fn(async (input: RequestInfo | URL) => {
			if (String(input).includes("/say")) throw new TypeError("Failed to fetch");
			return Response.json({ issue: makeBootstrap().openIssues[0], replies: [] });
		});

		act(() => root.render(<ChatPane store={store1} issueId={issueId} liveActorId="agent1"
			cache={new ColdCache()} fetchImpl={fetch1} />));
		typeDraft("幂等重试指令");
		pressEnterToSend();
		await flush(8_500);

		const firstCmid = sayBodyOf(fetch1, 0).clientMutationId!;

		// Reload where server has NOT committed the message -> draft stays, Enter reuses firstCmid.
		const { store: store2, cache: cache2 } = simulateFullPageReload();
		store2.hydrate(makeBootstrap({ seq: 12, recentMessages: [] }));
		const fetch2: FetchSpy = vi.fn(async (input: RequestInfo | URL) => {
			if (String(input).includes("/say")) return Response.json({ ok: true, seq: 13, inboxSeq: 700,
				clientMutationId: firstCmid });
			return Response.json({ issue: makeBootstrap().openIssues[0], replies: [] });
		});

		act(() => root.render(<ChatPane store={store2} issueId={issueId} liveActorId="agent1" cache={cache2}
			fetchImpl={fetch2} />));
		await flush();
		expect(readDraft(key)).toBe("幂等重试指令");

		pressEnterToSend();
		await flush();

		const secondBody = sayBodyOf(fetch2, 0);
		expect(secondBody.text).toBe("幂等重试指令");
		expect(secondBody.clientMutationId).toBe(firstCmid);
		expect(readDraft(key)).toBe("");
	});

	it("generates a new clientMutationId and ignores old echo if user edits the restored draft after reload", async () => {
		const key = draftKeyForThread("main");
		const store1 = new SyncStore();
		store1.hydrate(makeBootstrap());
		const fetch1: FetchSpy = vi.fn(async () => { throw new TypeError("Failed to fetch"); });

		act(() => root.render(<ChatPane store={store1} issueId={null} liveActorId="agent1" fetchImpl={fetch1} />));
		typeDraft("原指令甲");
		pressEnterToSend();
		await flush(8_500);
		const oldCmid = sayBodyOf(fetch1, 0).clientMutationId!;

		const { store: store2 } = simulateFullPageReload();
		const fetch2: FetchSpy = vi.fn(async () => Response.json({ ok: true, seq: 15, inboxSeq: 701 }));
		act(() => root.render(<ChatPane store={store2} issueId={null} liveActorId="agent1" fetchImpl={fetch2} />));

		// User edits the restored draft BEFORE bootstrap arrives.
		typeDraft("改成了新指令乙");
		act(() => store2.hydrate(makeBootstrap({
			seq: 14,
			recentMessages: [{
				id: "inbox:505", seq: 1_000_000_505, threadId: "main", issueId: null,
				role: "user", senderId: "user", text: "原指令甲", createdAt: Date.now() - 1000, clientMutationId: oldCmid,
			}],
		})));
		await flush();

		expect(readDraft(key)).toBe("改成了新指令乙");
		pressEnterToSend();
		await flush();
		expect(sayBodyOf(fetch2, 0).text).toBe("改成了新指令乙");
		expect(sayBodyOf(fetch2, 0).clientMutationId).not.toBe(oldCmid);
	});

	it("clears both restored quote and restored attachments on reload echo", async () => {
		const key = draftKeyForThread("main");
		const store1 = new SyncStore();
		store1.hydrate(makeBootstrap({
			recentMessages: [{
				id: "inbox:10", seq: 1_000_000_010, threadId: "main", issueId: null,
				role: "assistant", senderId: "agent1", senderName: "Master", text: "是否继续发布？", createdAt: Date.now() - 5000,
			}],
		}));
		const fetch1: FetchSpy = vi.fn(async () => { throw new TypeError("Failed to fetch"); });

		act(() => root.render(<ChatPane store={store1} issueId={null} liveActorId="agent1" fetchImpl={fetch1} />));
		act(() => container.querySelector<HTMLButtonElement>("[data-message-quote]")!.click());
		act(() => appendDraftAttachments(key, [{ id: "att-1", kind: "image", name: "shot.png", url: "/api/images/shot" }]));
		typeDraft("同意继续");
		pressEnterToSend();
		await flush(8_500);

		const cmid1 = sayBodyOf(fetch1, 0).clientMutationId!;
		expect(readDraftState(key)).toMatchObject({ text: "同意继续", quote: { sourceMessageId: "inbox:10" } });
		expect(readDraftAttachments(key).map((a) => a.id)).toEqual(["att-1"]);

		const { store: store2 } = simulateFullPageReload();
		act(() => root.render(<ChatPane store={store2} issueId={null} liveActorId="agent1" />));
		act(() => store2.hydrate(makeBootstrap({
			seq: 25,
			recentMessages: [{
				id: "inbox:510", seq: 1_000_000_510, threadId: "main", issueId: null,
				role: "user", senderId: "user", text: "> Master\n> 是否继续发布？\n\n同意继续\n\n![shot.png](/api/images/shot)",
				createdAt: Date.now() - 1000, clientMutationId: cmid1,
			}],
		})));
		await flush();

		expect(readDraft(key)).toBe("");
		expect(readDraftState(key).quote).toBeNull();
		expect(readDraftAttachments(key)).toEqual([]);
	});

	it("handles attachment-only failed sends across reload (echo cleanup and idempotent resend)", async () => {
		const key = draftKeyForThread("main");
		const store1 = new SyncStore();
		store1.hydrate(makeBootstrap());
		const fetch1: FetchSpy = vi.fn(async () => { throw new TypeError("Failed to fetch"); });

		act(() => root.render(<ChatPane store={store1} issueId={null} liveActorId="agent1" fetchImpl={fetch1} />));
		act(() => appendDraftAttachments(key, [{ id: "att-only", kind: "file", name: "spec.pdf", url: "/api/files/spec" }]));
		act(() => container.querySelector<HTMLButtonElement>("[data-chat-send]")!.click());
		await flush(8_500);

		const cmid = sayBodyOf(fetch1, 0).clientMutationId!;
		expect(readDraftAttachments(key).map((a) => a.id)).toEqual(["att-only"]);

		// Reload without server echo -> resending untouched attachment reuses cmid.
		const { store: store2 } = simulateFullPageReload();
		store2.hydrate(makeBootstrap({ seq: 26, recentMessages: [] }));
		const fetch2: FetchSpy = vi.fn(async () => { throw new TypeError("Failed to fetch"); });
		act(() => root.render(<ChatPane store={store2} issueId={null} liveActorId="agent1" fetchImpl={fetch2} />));
		act(() => container.querySelector<HTMLButtonElement>("[data-chat-send]")!.click());
		await flush(8_500);
		expect(sayBodyOf(fetch2, 0).clientMutationId).toBe(cmid);

		// Reload WITH server echo -> attachment-only draft is cleaned automatically.
		const { store: store3 } = simulateFullPageReload();
		store3.hydrate(makeBootstrap({
			seq: 27,
			recentMessages: [{
				id: "inbox:515", seq: 1_000_000_515, threadId: "main", issueId: null,
				role: "user", senderId: "user", text: "[spec.pdf](/api/files/spec)", createdAt: Date.now() -
					500, clientMutationId: cmid,
			}],
		}));
		expect(readDraftAttachments(key)).toEqual([]);
		expect(localStorage.getItem(key)).toBeNull();
	});

	it("removes only the committed prepended segment after reload while keeping user follow-up draft intact", async () => {
		const key = draftKeyForThread("main");
		const store1 = new SyncStore();
		store1.hydrate(makeBootstrap());
		let rejectFirst!: (err: Error) => void;
		const fetch1: FetchSpy = vi.fn(async () => { throw new TypeError("Failed to fetch"); });
		fetch1.mockImplementationOnce(() => new Promise<Response>((_, reject) => { rejectFirst = reject; }));

		act(() => root.render(<ChatPane store={store1} issueId={null} liveActorId="agent1" fetchImpl={fetch1} />));
		typeDraft("第一句已入库");
		pressEnterToSend();
		// While first POST is in flight, user writes a second draft.
		typeDraft("第二句尚未发");
		rejectFirst(new TypeError("Failed to fetch"));
		await flush(8_500);

		const cmid1 = sayBodyOf(fetch1, 0).clientMutationId!;
		expect(readDraft(key)).toBe("第一句已入库\n第二句尚未发");

		const { store: store2 } = simulateFullPageReload();
		const fetch2: FetchSpy = vi.fn(async () => Response.json({ ok: true, seq: 31, inboxSeq: 800 }));
		act(() => root.render(<ChatPane store={store2} issueId={null} liveActorId="agent1" fetchImpl={fetch2} />));
		act(() => store2.hydrate(makeBootstrap({
			seq: 30,
			recentMessages: [{
				id: "inbox:520", seq: 1_000_000_520, threadId: "main", issueId: null,
				role: "user", senderId: "user", text: "第一句已入库", createdAt: Date.now() - 1000, clientMutationId: cmid1,
			}],
		})));
		await flush();

		expect(readDraft(key)).toBe("第二句尚未发");
		pressEnterToSend();
		await flush();
		expect(sayBodyOf(fetch2, 0).text).toBe("第二句尚未发");
		expect(sayBodyOf(fetch2, 0).clientMutationId).not.toBe(cmid1);
	});

	it("persists pending clientMutationId across reload when user cancels a slow send locally", async () => {
		const key = draftKeyForThread("main");
		const store1 = new SyncStore();
		store1.hydrate(makeBootstrap());
		const fetch1: FetchSpy = vi.fn(() => new Promise<Response>(() => {}));

		act(() => root.render(<ChatPane store={store1} issueId={null} liveActorId="agent1" fetchImpl={fetch1} />));
		typeDraft("慢网取消消息");
		pressEnterToSend();
		await flush(10_500);
		const cmid = sayBodyOf(fetch1, 0).clientMutationId!;

		act(() => container.querySelector<HTMLButtonElement>("[data-chat-slow-cancel]")!.click());
		await flush();
		expect(readDraft(key)).toBe("慢网取消消息");

		const { store: store2 } = simulateFullPageReload();
		store2.hydrate(makeBootstrap({
			seq: 35,
			recentMessages: [{
				id: "inbox:525", seq: 1_000_000_525, threadId: "main", issueId: null,
				role: "user", senderId: "user", text: "慢网取消消息", createdAt: Date.now() - 1000, clientMutationId: cmid,
			}],
		}));
		expect(readDraft(key)).toBe("");
		expect(localStorage.getItem(key)).toBeNull();
	});

	it("does not reuse a server-fenced clientMutationId after explicit stop and reload", async () => {
		const key = draftKeyForThread("main");
		const store1 = new SyncStore();
		store1.hydrate(makeBootstrap());
		const fetch1: FetchSpy = vi.fn((input: RequestInfo | URL) => {
			if (String(input).includes("/interrupt")) return Promise.resolve(Response.json({ ok: true,
				data: { reason: "cancelled", cancelled: 1, fenced: 1 } }));
			return new Promise<Response>(() => {});
		});

		act(() => root.render(<ChatPane store={store1} issueId={null} liveActorId="agent1" fetchImpl={fetch1} />));
		typeDraft("被主动取消的消息");
		pressEnterToSend();
		await flush();
		const fencedCmid = sayBodyOf(fetch1, 0).clientMutationId!;

		act(() => container.querySelector<HTMLButtonElement>("[data-chat-stop]")!.click());
		await flush();
		expect(readDraft(key)).toBe("被主动取消的消息");

		const { store: store2 } = simulateFullPageReload();
		store2.hydrate(makeBootstrap({ seq: 40, recentMessages: [] }));
		const fetch2: FetchSpy = vi.fn(async () => Response.json({ ok: true, seq: 41, inboxSeq: 900 }));
		act(() => root.render(<ChatPane store={store2} issueId={null} liveActorId="agent1" fetchImpl={fetch2} />));
		pressEnterToSend();
		await flush();

		expect(sayBodyOf(fetch2, 0).text).toBe("被主动取消的消息");
		expect(sayBodyOf(fetch2, 0).clientMutationId).not.toBe(fencedCmid);
	});
});
