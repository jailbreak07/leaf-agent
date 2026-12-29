// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BootstrapResponse, SyncResponse, WireActor } from "@/core/protocol/types.ts";
import { apiFetch } from "@/data/api.ts";
import { coldCache } from "@/data/cold-cache.ts";
import { LiveLaneStore } from "@/data/live-lane.ts";
import { SyncEngine } from "@/data/sync-engine.ts";
import { SyncStore } from "@/data/sync-store.ts";
import { BranchConversation } from "@/features/chat/BranchConversation.tsx";
import { FakeEventSource, jsonRes } from "../helpers/fixtures.ts";
import { flushUntil } from "../helpers/dom.ts";

function makeBootstrap(epoch = "E", seq = 10, actors: WireActor[] = []): BootstrapResponse {
	return {
		epoch, minSeq: 1, seq, serverTime: 1_700_000_000_000, build: "vnext-test",
		actors, openIssues: [], issueDeps: [], recentMessages: [], unreadRepliesCount: 0,
	};
}

function makeStalledJsonResponse(): Response {
	const stream = new ReadableStream<Uint8Array>({
		start(controller) { controller.enqueue(new TextEncoder().encode("{")); },
	});
	return new Response(stream, { status: 200, headers: { "content-type": "application/json" } });
}

function setInputValue(el: HTMLTextAreaElement, value: string): void {
	const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
	setter?.call(el, value);
	el.dispatchEvent(new Event("input", { bubbles: true }));
}

describe("SyncEngine recovers when incremental sync or bootstrap stalls mid-body", () => {
	afterEach(() => { vi.restoreAllMocks(); });

	it(
		"aborts a stalled /api/sync ReadableStream automatically without refresh or online event, " +
			"catches up, and resumes live SSE",
		async () => {
		const store = new SyncStore();
		const sources: FakeEventSource[] = [];
		const syncSignals: Array<AbortSignal | undefined> = [];
		let syncCalls = 0;

		const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
			const url = String(input);
			if (url.endsWith("/api/bootstrap")) return jsonRes(makeBootstrap("E", 10));
			if (url.includes("/api/sync?")) {
				syncCalls += 1;
				syncSignals.push(init?.signal ?? undefined);
				if (syncCalls === 1) return makeStalledJsonResponse();
				const payload: SyncResponse = {
					epoch: "E", minSeq: 1, seq: 11, hasMore: false,
					actions: [{
						seq: 11, op: "upsert", entityType: "issue", entityId: "I11",
						payload: { id: "I11", title: "Recovered issue", state: "todo", priority: 2,
							updatedAt: 1_700_000_001_000, hasArtifacts: false, artifactCount: 0, sources: [] },
					}],
				};
				return jsonRes(payload);
			}
			throw new Error(`Unexpected url: ${url}`);
		}) as unknown as typeof fetch;

		const engine = new SyncEngine({
			store,
			createChannel: () => null,
			heartbeatTimeoutMs: 50,
			baseBackoffMs: 5,
			maxBackoffMs: 10,
			fetchJson: (path, signal) => apiFetch(path, { signal, fetchImpl }),
			createEventSource: (url) => { const es = new FakeEventSource(url); sources.push(es); return es; },
		});

		engine.start();
		await vi.waitFor(() => expect(sources).toHaveLength(1));
		sources[0]!.onopen?.();
		expect(store.getConnectionStatus()).toBe("open");
		expect(store.appliedSeq).toBe(10);

		// SSE drops -> first /api/sync stalls after "{" -> must time out, abort, retry, and reopen SSE without any
		// online event
		sources[0]!.onerror?.();
		await vi.waitFor(() => expect(sources).toHaveLength(2), { timeout: 2000 });
		expect(syncCalls).toBeGreaterThanOrEqual(2);
		expect(syncSignals[0]?.aborted).toBe(true);
		expect(store.appliedSeq).toBe(11);
		expect(store.issues.has("I11")).toBe(true);

		sources[1]!.onopen?.();
		expect(store.getConnectionStatus()).toBe("open");
		sources[1]!.emit("sync", JSON.stringify({
			seq: 12, op: "upsert", entityType: "issue", entityId: "I12",
			payload: { id: "I12", title: "Live after recovery", state: "todo", priority: 2,
				updatedAt: 1_700_000_002_000, hasArtifacts: false, artifactCount: 0, sources: [] },
		}));
		expect(store.appliedSeq).toBe(12);
		expect(store.issues.has("I12")).toBe(true);

		engine.stop();
	});

	it("aborts a stalled /api/sync immediately on window online wakeup even before request timeout expires", async () => {
		const store = new SyncStore();
		const sources: FakeEventSource[] = [];
		const syncSignals: Array<AbortSignal | undefined> = [];
		let syncCalls = 0;

		const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
			const url = String(input);
			if (url.endsWith("/api/bootstrap")) return jsonRes(makeBootstrap("E", 10));
			if (url.includes("/api/sync?")) {
				syncCalls += 1;
				syncSignals.push(init?.signal ?? undefined);
				if (syncCalls === 1) return makeStalledJsonResponse();
				return jsonRes({ epoch: "E", minSeq: 1, seq: 11, hasMore: false, actions: [] } satisfies SyncResponse);
			}
			throw new Error(`Unexpected url: ${url}`);
		}) as unknown as typeof fetch;

		const engine = new SyncEngine({
			store,
			createChannel: () => null,
			heartbeatTimeoutMs: 30_000,
			baseBackoffMs: 5,
			maxBackoffMs: 10,
			fetchJson: (path, signal) => apiFetch(path, { signal, fetchImpl }),
			createEventSource: (url) => { const es = new FakeEventSource(url); sources.push(es); return es; },
		});

		engine.start();
		await vi.waitFor(() => expect(sources).toHaveLength(1));
		sources[0]!.onopen?.();
		sources[0]!.onerror?.();

		await vi.waitFor(() => expect(syncCalls).toBe(1));
		expect(syncSignals[0]?.aborted).toBe(false);

		window.dispatchEvent(new Event("online"));
		await vi.waitFor(() => expect(sources).toHaveLength(2), { timeout: 1000 });
		expect(syncSignals[0]?.aborted).toBe(true);
		expect(syncCalls).toBe(2);
		expect(store.appliedSeq).toBe(11);
		sources[1]!.onopen?.();
		expect(store.getConnectionStatus()).toBe("open");

		engine.stop();
	});

	it("aborts a stalled /api/bootstrap response on timeout and retries to open SSE", async () => {
		const store = new SyncStore();
		const sources: FakeEventSource[] = [];
		const bootSignals: Array<AbortSignal | undefined> = [];
		let bootCalls = 0;

		const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
			const url = String(input);
			if (url.endsWith("/api/bootstrap")) {
				bootCalls += 1;
				bootSignals.push(init?.signal ?? undefined);
				return bootCalls === 1 ? makeStalledJsonResponse() : jsonRes(makeBootstrap("E", 10));
			}
			throw new Error(`Unexpected url: ${url}`);
		}) as unknown as typeof fetch;

		const engine = new SyncEngine({
			store,
			createChannel: () => null,
			heartbeatTimeoutMs: 50,
			baseBackoffMs: 5,
			maxBackoffMs: 10,
			fetchJson: (path, signal) => apiFetch(path, { signal, fetchImpl }),
			createEventSource: (url) => { const es = new FakeEventSource(url); sources.push(es); return es; },
		});

		engine.start();
		await vi.waitFor(() => expect(sources).toHaveLength(1), { timeout: 2000 });
		expect(bootCalls).toBe(2);
		expect(bootSignals[0]?.aborted).toBe(true);
		sources[0]!.onopen?.();
		expect(store.getConnectionStatus()).toBe("open");
		engine.stop();
	});
});

describe(
	"BranchConversation deduplicates scrubbed messages, prunes reconciled sends across window " +
		"slides, and preserves consecutive identical sends",
	() => {
	let container: HTMLDivElement;
	let root: Root;

	beforeEach(() => {
		coldCache.clear();
		localStorage.clear();
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(() => {
		act(() => { root.unmount(); });
		container.remove();
		coldCache.clear();
		localStorage.clear();
		vi.restoreAllMocks();
	});

	it("renders a single scrubbed message (no Master/Leaf Agent duplicate) when sending text containing standalone Master",
		async () => {
		const now = Date.now();
		const actor: WireActor = { id: "actor-a", name: "测试分支", kind: "project", status: "idle", updatedAt: now };
		const store = new SyncStore();
		store.hydrate(makeBootstrap("E", 1, [actor]));
		const lane = new LiveLaneStore();

		let postedText = "";
		let sendAt = now;
		let roundsPayload: unknown = { rounds: [] };

		vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
			const url = String(input);
			if (url.includes("/api/agents/actor-a/rounds")) return jsonRes(roundsPayload);
			if (url === "/api/say" && init?.method === "POST") {
				const body = JSON.parse(String(init.body)) as { text: string };
				postedText = body.text;
				sendAt = Date.now();
				roundsPayload = {
					rounds: [{ id: 1, at: sendAt, trigger: { messages: [{ ref: "m1", from: "user", at: sendAt,
						text: postedText }] }, actions: [] }],
				};
				return jsonRes({ ok: true });
			}
			return jsonRes({ ok: true });
		});

		act(() => root.render(<BranchConversation actor={actor} store={store} liveLane={lane} />));
		await flushUntil(() => !container.textContent?.includes("正在载入"));

		const textarea = container.querySelector<HTMLTextAreaElement>("textarea")!;
		act(() => setInputValue(textarea, "请联系 Master 确认"));
		act(() => container.querySelector<HTMLButtonElement>("[data-chat-send]")!.click());

		await flushUntil(() => container.querySelector('[data-branch-message="m1"]') !== null);

		const msgs = container.querySelectorAll("[data-branch-message]");
		expect(postedText).toBe("请联系 Master 确认");
		expect(msgs).toHaveLength(1);
		expect(msgs[0]?.getAttribute("data-branch-message")).toBe("m1");
		expect(msgs[0]?.textContent).toContain("请联系 Leaf Agent 确认");
		expect(container.textContent).not.toContain("Master");
	});

	it(
		"never resurrects confirmed messages after 80 newer tool steps push them out of the rounds " +
			"window (both post-reconcile and pre-echo)",
		async () => {
		const baseTs = Date.now();
		const actor: WireActor = { id: "actor-a", name: "测试分支", kind: "project", status: "idle", updatedAt: baseTs };
		const store = new SyncStore();
		store.hydrate(makeBootstrap("E", 1, [actor]));
		const lane = new LiveLaneStore();

		let roundsPayload: unknown = { rounds: [] };
		vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
			const url = String(input);
			if (url.includes("/api/agents/actor-a/rounds")) return jsonRes(roundsPayload);
			if (url === "/api/say" && init?.method === "POST") {
				const body = JSON.parse(String(init.body)) as { text: string };
				const at = Date.now();
				if (body.text === "历史唯一码") {
					roundsPayload = {
						rounds: [{ id: 1, at, trigger: { messages: [{ ref: "m1", from: "user", at, text: body.text }] }, actions: [] }],
					};
				} else {
					// Pre-echo eviction: 80 newer tool steps already fill the window before user msg is ever seen
					roundsPayload = {
						more: true,
						rounds: Array.from({ length: 80 }, (_, i) => ({
							id: 200 + i, at: at + 1_000 + i,
							trigger: { messages: [] },
							actions: [{ ref: `act-pre-${i}`, kind: "call", gist: `pre-step-${i}`, ok: true }],
						})),
					};
				}
				return jsonRes({ ok: true });
			}
			return jsonRes({ ok: true });
		});

		act(() => root.render(<BranchConversation actor={actor} store={store} liveLane={lane} />));
		await flushUntil(() => !container.textContent?.includes("正在载入"));

		// 1. Send "历史唯一码" -> reconciled with m1
		const textarea = container.querySelector<HTMLTextAreaElement>("textarea")!;
		act(() => setInputValue(textarea, "历史唯一码"));
		act(() => container.querySelector<HTMLButtonElement>("[data-chat-send]")!.click());
		await flushUntil(() => container.querySelector('[data-branch-message="m1"]') !== null);
		expect(container.querySelectorAll("[data-branch-message]")).toHaveLength(1);

		// 2. Heartbeats leave the stream alone. Invalidation returns newer steps without m1.
		const stepBase = Date.now() + 500;
		roundsPayload = {
			more: true,
			rounds: Array.from({ length: 80 }, (_, i) => ({
				id: 100 + i, at: stepBase + i,
				trigger: { messages: [] },
				actions: [{ ref: `act-${i}`, kind: "call", gist: `tool-step-${i}`, ok: true }],
			})),
		};
		const calls = vi.mocked(fetch).mock.calls.length;
		const updatedActor: WireActor = { ...actor, updatedAt: stepBase + 100 };
		act(() => root.render(<BranchConversation actor={updatedActor} store={store} liveLane={lane} />));
		expect(vi.mocked(fetch).mock.calls.length).toBe(calls);
		act(() => coldCache.invalidate(`rounds:${actor.id}`));
		await flushUntil(() => container.querySelector('[data-branch-steps="80"]') !== null);

		expect(container.querySelectorAll("[data-branch-message]")).toHaveLength(0);
		expect(container.textContent).not.toContain("历史唯一码");

		// 3. Pre-echo window eviction: send "瞬间翻页消息" while next rounds already returns 80 newer tool steps
		act(() => setInputValue(textarea, "瞬间翻页消息"));
		act(() => container.querySelector<HTMLButtonElement>("[data-chat-send]")!.click());
		await flushUntil(() => !container.textContent?.includes("瞬间翻页消息"));
		expect(container.querySelectorAll("[data-branch-message]")).toHaveLength(0);
		expect(container.querySelector('[data-branch-steps="80"]')).not.toBeNull();
	});

	it("keeps two consecutive identical messages distinct both sequentially and back-to-back before server echo",
		async () => {
		const baseTs = Date.now();
		const actor: WireActor = { id: "actor-a", name: "测试分支", kind: "project", status: "idle", updatedAt: baseTs };
		const store = new SyncStore();
		store.hydrate(makeBootstrap("E", 1, [actor]));
		const lane = new LiveLaneStore();

		let sayCount = 0;
		let roundsPayload: unknown = { rounds: [] };

		vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
			const url = String(input);
			if (url.includes("/api/agents/actor-a/rounds")) return jsonRes(roundsPayload);
			if (url === "/api/say" && init?.method === "POST") {
				sayCount += 1;
				const at = Date.now();
				if (sayCount === 1) {
					roundsPayload = {
						rounds: [{ id: 1, at, trigger: { messages: [{ ref: "m1", from: "user", at, text: "重复指令" }] }, actions: [] }],
					};
				}
				// On sayCount === 2, intentionally keep roundsPayload at [m1] first so optimistic #2 must NOT be swallowed by m1!
				return jsonRes({ ok: true });
			}
			return jsonRes({ ok: true });
		});

		act(() => root.render(<BranchConversation actor={actor} store={store} liveLane={lane} />));
		await flushUntil(() => !container.textContent?.includes("正在载入"));

		const textarea = container.querySelector<HTMLTextAreaElement>("textarea")!;
		const sendBtn = () => container.querySelector<HTMLButtonElement>("[data-chat-send]")!;

		// Send #1 -> lands as m1
		act(() => setInputValue(textarea, "重复指令"));
		act(() => sendBtn().click());
		await flushUntil(() => container.querySelector('[data-branch-message="m1"]') !== null && !sendBtn().disabled);
		expect(container.querySelectorAll("[data-branch-message]")).toHaveLength(1);

		// Send #2 (same text) while rounds still only contains [m1] -> MUST show 2 messages (m1 + optimistic #2)
		act(() => setInputValue(textarea, "重复指令"));
		act(() => sendBtn().click());
		await flushUntil(() => !sendBtn().disabled && container.querySelector('[data-message-pending="true"]') === null);
		expect(container.querySelectorAll("[data-branch-message]")).toHaveLength(2);

		// Now server returns [m1, m2] -> reconciles cleanly to [m1, m2] (still 2, zero duplicates)
		const at2 = Date.now();
		roundsPayload = {
			rounds: [
				{ id: 1, at: baseTs, trigger: { messages: [{ ref: "m1", from: "user", at: baseTs, text: "重复指令" }] }, actions: [] },
				{ id: 2, at: at2, trigger: { messages: [{ ref: "m2", from: "user", at: at2, text: "重复指令" }] }, actions: [] },
			],
		};
		act(() => coldCache.invalidate(`rounds:${actor.id}`));
		await flushUntil(() => container.querySelector('[data-branch-message="m2"]') !== null);

		const finalIds = [...container.querySelectorAll("[data-branch-message]")].map((el) =>
			el.getAttribute("data-branch-message"));
		expect(finalIds).toEqual(["m1", "m2"]);

		// Back-to-back sends before server echoes either -> first echo claims only #1, #2 remains visible until m4 arrives
		sayCount = 0;
		roundsPayload = { rounds: [] };
		act(() => coldCache.invalidate(`rounds:${actor.id}`));
		await flushUntil(() => container.querySelectorAll("[data-branch-message]").length === 0);

		vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
			const url = String(input);
			if (url.includes("/api/agents/actor-a/rounds")) return jsonRes(roundsPayload);
			if (url === "/api/say" && init?.method === "POST") return jsonRes({ ok: true });
			return jsonRes({ ok: true });
		});

		act(() => setInputValue(textarea, "连发指令"));
		act(() => sendBtn().click());
		await flushUntil(() => !sendBtn().disabled);
		act(() => setInputValue(textarea, "连发指令"));
		act(() => sendBtn().click());
		await flushUntil(() => !sendBtn().disabled && container.querySelector('[data-message-pending="true"]') === null);
		expect(container.querySelectorAll("[data-branch-message]")).toHaveLength(2);

		const at3 = Date.now();
		roundsPayload = {
			rounds: [{ id: 3, at: at3, trigger: { messages: [{ ref: "m3", from: "user", at: at3,
				text: "连发指令" }] }, actions: [] }],
		};
		act(() => coldCache.invalidate(`rounds:${actor.id}`));
		await flushUntil(() => container.querySelector('[data-branch-message="m3"]') !== null);
		expect(container.querySelectorAll("[data-branch-message]")).toHaveLength(2);

		const at4 = Date.now() + 1;
		roundsPayload = {
			rounds: [
				{ id: 3, at: at3, trigger: { messages: [{ ref: "m3", from: "user", at: at3, text: "连发指令" }] }, actions: [] },
				{ id: 4, at: at4, trigger: { messages: [{ ref: "m4", from: "user", at: at4, text: "连发指令" }] }, actions: [] },
			],
		};
		act(() => coldCache.invalidate(`rounds:${actor.id}`));
		await flushUntil(() => container.querySelector('[data-branch-message="m4"]') !== null);
		expect([...container.querySelectorAll("[data-branch-message]")].map((el) => el.getAttribute(
			"data-branch-message"))).toEqual(["m3", "m4"]);
	});
});
