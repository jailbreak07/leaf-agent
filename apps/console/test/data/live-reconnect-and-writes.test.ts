// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { clearDraft, draftKeyForThread, readDraft, writeDraftState } from "../../src/core/state/drafts.ts";
import { readUi, writeUi } from "../../src/core/state/ui-prefs.ts";
import { parseLiveTurns } from "../../src/core/state/turn-trace.ts";
import { apiFetch } from "../../src/data/api.ts";
import { submitIssueAction } from "../../src/data/issue-approval.ts";
import { LiveLaneStore } from "../../src/data/live-lane.ts";
import { SyncEngine } from "../../src/data/sync-engine.ts";
import { SyncStore } from "../../src/data/sync-store.ts";
import { computeStreamingReplyText } from "../../src/features/chat/chat-pane-helpers.ts";
import { FakeEventSource, jsonRes, makeBootstrap, makeIssue, makeStore } from "../helpers/fixtures.ts";

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

const words = Array.from({ length: 600 }, (_, i) => `W${String(i + 1).padStart(3, "0")} `);
const token = (i: number) => ({
	actorId: "root", turnId: "answer", ts: 1000 + 16 * i, kind: "token" as const,
	text: words[i]!, liveSeq: i + 1, meta: { channel: "reply" },
});

it("renders every word across 600 deltas, overlapping reconnect snapshots and a late tab", () => {
	const lane = new LiveLaneStore(), follower = new LiveLaneStore();
	for (let i = 0; i < 300; i++) lane.push(token(i));
	const firstHalf = lane.getActiveTurnEvents();
	for (let i = 300; i < words.length; i++) lane.push(token(i));
	lane.flushNow();
	const events = lane.getActorEvents("root");
	expect(events).toHaveLength(1);
	expect(parseLiveTurns(events).liveTurn?.streamedTokens).toBe(words.join(""));
	expect(computeStreamingReplyText({
		liveEvents: events, targetActorRunning: true, targetActorPaused: false, targetActorKind: "root",
		scopedActorRunning: true, activeIssueId: null, awaitingReplySince: 950, visibleMessages: [], resolvedIssue: null,
	})).toBe(words.join(""));
	follower.mergeTurnSnapshot(firstHalf);
	follower.onStreamReconnect();
	follower.push(events[0]!);
	follower.push(token(0));
	follower.mergeTurnSnapshot(firstHalf);
	follower.push({ ...token(0), liveSeq: 601, meta: { channel: "worklog" }, text: "hidden" });
	follower.flushNow();
	expect(parseLiveTurns(follower.getActorEvents("root")).liveTurn?.streamedTokens).toBe(words.join(""));
});

it("coalesces thinking within a step and preserves the pause between paragraphs", () => {
	const lane = new LiveLaneStore();
	for (let i = 0; i < words.length; i++) lane.push({ ...token(i), kind: "thinking" });
	lane.push({ ...token(600), kind: "thinking", ts: 14_000, text: "Next" });
	lane.flushNow();
	const events = lane.getActorEvents("root");
	expect(events).toHaveLength(2);
	expect(parseLiveTurns(events).liveTurn?.steps[0]?.text).toBe(words.join("") + "\nNext");
});

const longWords = Array.from({ length: 700 }, (_, i) => String(i + 1).padStart(100, "."));
const range = (first: number, last: number) => ({
	...token(last - 1), text: longWords.slice(first - 1, last).join(""),
	meta: { channel: "reply", liveSeqStart: first },
});

it.each(["live_snapshot", "SSE replay"])("recovers a late tab's straddling range during %s", path => {
	const lane = new LiveLaneStore();
	// A legacy tab received the leader's queued burst before its snapshot.
	lane.push(range(601, 655));
	lane.push(range(656, 700));
	expect(lane.getActiveTurnEvents().map(e => [e.meta?.liveSeqStart, e.liveSeq])).toEqual([[601, 700]]);
	const snapshot = [range(1, 655), range(656, 700)];
	if (path === "live_snapshot") lane.mergeTurnSnapshot(snapshot);
	else {
		lane.onStreamReconnect();
		for (const item of snapshot) lane.push(item);
	}
	const text = () => lane.getActiveTurnEvents().map(e => e.text).join("");
	expect(text()).toHaveLength(70_000);
	expect(text()).toBe(longWords.join(""));
	lane.mergeTurnSnapshot(snapshot);
	expect(text()).toBe(longWords.join(""));
});

it("preserves gateway chunk boundaries when a tab begins mid-chunk", () => {
	const lane = new LiveLaneStore();
	for (const [first, last, start] of [[601, 655, 1], [656, 675, 656], [676, 700, 656]] as const) {
		const item = range(first, last);
		lane.push({ ...item, meta: { ...item.meta, liveChunkStart: start, liveTextEnd: last * 100 } });
	}
	expect(lane.getActiveTurnEvents().map(e => [e.meta?.liveSeqStart, e.liveSeq])).toEqual([[601, 655], [656, 700]]);
});

it.each(["push", "snapshot"])("prefers the exact replay suffix to an ambiguous repeated legacy overlap in %s", path => {
	const lane = new LiveLaneStore();
	const legacy = (first: number, last: number, size: number) => ({ ...range(first, last), text: "x".repeat(size) });
	lane.push(legacy(601, 700, 10_021));
	const replay = [legacy(1, 655, 65_500), legacy(656, 700, 4_500)];
	if (path === "push") for (const event of replay) lane.push(event);
	else lane.mergeTurnSnapshot(replay);
	expect(lane.getActiveTurnEvents().map(e => e.text?.length)).toEqual([65_500, 4_500]);
});

it.each(["push", "snapshot"])("trims either side of a partial overlap with variable length repeated deltas in %s", path => {
	const chunks = ["start", "🌱", "🌱🌱🌱", "🌱🌱", "🌱", "🌱🌱🌱🌱", "end"];
	const item = (first: number, last: number) => ({
		...range(first, last), text: chunks.slice(first - 1, last).join(""),
		meta: { channel: "reply", liveSeqStart: first, liveTextEnd: chunks.slice(0, last).join("").length },
	});
	for (const [a, b] of [[item(1, 4), item(3, 7)], [item(3, 7), item(1, 4)]] as const) {
		const lane = new LiveLaneStore();
		lane.push(a);
		if (path === "push") lane.push(b);
		else lane.mergeTurnSnapshot([b]);
		expect(lane.getActiveTurnEvents().map(e => e.text).join("")).toBe(chunks.join(""));
	}
});

function tab(channel: BroadcastChannel | null = null) {
	const store = new SyncStore(), live = new LiveLaneStore(), sources: FakeEventSource[] = [];
	const engine = new SyncEngine({
		store, live, createChannel: () => channel,
		fetchJson: async <T,>(path: string) => (path === "/api/bootstrap" ? makeBootstrap() : {
			epoch: "ep-test", seq: 11, minSeq: 1, hasMore: false,
			actions: [{ seq: 11, op: "delete", entityType: "message", entityId: "old" }],
		}) as T,
		createEventSource: url => { const es = new FakeEventSource(url); sources.push(es); return es; },
	});
	engine.start();
	return { engine, store, live, sources };
}

it("uses one heartbeat clock for live batches and recycles a stale stream after successful HTTP catchup", async () => {
	const interval = vi.spyOn(globalThis, "setInterval");
	const a = tab();
	try {
		await vi.waitFor(() => expect(a.sources).toHaveLength(1));
		const source = a.sources[0]!;
		expect(source.url).toContain("liveBatch=1");
		source.open();
		const heartbeatCount = () => interval.mock.calls.filter(([, ms]) => ms === 2_000).length;
		const timeout = vi.spyOn(globalThis, "setTimeout");
		expect(heartbeatCount()).toBe(1);
		for (let i = 0; i < 600; i += 20) source.emit("live_batch", JSON.stringify(words.slice(i, i + 20).map((_, j) => token(i + j))));
		a.live.flushNow();
		expect(a.live.getActorEvents("root")[0]?.text).toBe(words.join(""));
		expect(heartbeatCount()).toBe(1);
		expect(timeout.mock.calls.some(([, ms]) => ms === 37_500)).toBe(false);
		const now = Date.now();
		vi.spyOn(Date, "now").mockReturnValue(now + 6_000);
		vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
		document.dispatchEvent(new Event("visibilitychange"));
		await vi.waitFor(() => expect(a.sources).toHaveLength(2));
		expect(source.closed).toBe(true);
		expect(a.store.appliedSeq).toBe(11);
	} finally { a.engine.stop(); }
});

it("shares pending, confirmation and rollback in both directions and takes over from a frozen tab", async () => {
	const channels = new Set<BroadcastChannel>();
	let frozen = false;
	const channel = () => {
		const endpoint = Object.assign(new EventTarget(), {
			postMessage(data: unknown) {
				if (!frozen) for (const peer of channels) if (peer !== endpoint) peer.dispatchEvent(new MessageEvent("message", { data }));
			},
			close() { channels.delete(endpoint); },
		}) as BroadcastChannel;
		channels.add(endpoint);
		return endpoint;
	};
	const a = tab(channel());
	let b: ReturnType<typeof tab> | undefined;
	try {
		await vi.waitFor(() => expect(a.sources).toHaveLength(1));
		a.sources[0]!.open();
		const msg = { role: "user" as const, text: "pending", threadId: "main", createdAt: 1 };
		a.store.addOptimisticMessage("early", { ...msg, id: "opt:early" });
		const follower = b = tab(channel());
		await vi.waitFor(() => expect(follower.store.getConnectionStatus()).toBe("open"));
		expect(follower.sources).toHaveLength(0);
		expect(follower.store.getThreadMessages("main")[0]?.id).toBe("opt:early");
		a.store.rollbackOptimistic("early");
		follower.store.addOptimisticMessage("first", { ...msg, id: "opt:first" });
		expect(a.store.getThreadMessages("main")[0]?.pending).toBe(true);
		follower.store.rollbackOptimistic("first");
		expect(a.store.getThreadMessages("main")).toHaveLength(0);
		a.store.addOptimisticMessage("second", { ...msg, id: "opt:second" });
		a.store.confirmOptimistic("second", 11, 4);
		expect(follower.store.getThreadMessages("main")[0]).toMatchObject({ pending: false, meta: { inboxSeq: 4 } });
		frozen = true;
		const now = Date.now();
		vi.spyOn(Date, "now").mockReturnValue(now + 2_501);
		window.dispatchEvent(new Event("online"));
		await vi.waitFor(() => expect(follower.sources).toHaveLength(1));
	} finally { b?.engine.stop(); a.engine.stop(); }
});

it("leaves draft cleanup to the sending tab when the peer resyncs before the echo", () => {
	const local = makeStore(), peer = makeStore(), key = draftKeyForThread();
	const cmid = "from-sender", text = "in flight";
	const msg = { id: `opt:${cmid}`, threadId: "main", role: "user" as const, text, createdAt: 1 };
	const echo = { ...msg, id: "inbox:42", clientMutationId: cmid };
	try {
		writeDraftState(key, { text, choices: [], quote: null, pending: [{ cmid, text }] });
		local.addOptimisticMessage(cmid, msg);
		peer.addOptimisticMessage(cmid, msg, "sender");
		peer.hydrate(makeBootstrap({ seq: 11, recentMessages: [echo] }));
		expect(readDraft(key)).toBe(text);
		expect(peer.getThreadMessages("main").map(m => m.id)).toEqual([echo.id]);
		local.applyBatch([{ entityType: "message", entityId: echo.id, op: "upsert", seq: 11, payload: echo }]);
		expect(readDraft(key)).toBe("");
	} finally { clearDraft(key); }
});

it("bounds a stalled mutation, propagates caller cancellation and aborts remote writes on offline", async () => {
	vi.useFakeTimers();
	const fetchImpl = vi.fn<typeof fetch>(() => new Promise(() => {}));
	const post = (options: { signal?: AbortSignal; timeoutMs?: number } = {}) => apiFetch("https://example.invalid/api/say", { method: "POST", fetchImpl, ...options });
	const pending = expect(post()).rejects.toThrow("timed out after 30000ms");
	await vi.advanceTimersByTimeAsync(30_000);
	await pending;
	expect(fetchImpl.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
	const short = expect(post({ timeoutMs: 100 })).rejects.toThrow("timed out after 100ms");
	await vi.advanceTimersByTimeAsync(100);
	await short;
	const caller = new AbortController();
	const cancelled = post({ signal: caller.signal });
	caller.abort(new Error("caller"));
	await expect(cancelled).rejects.toThrow("caller");
	const offline = post({ timeoutMs: 100 });
	window.dispatchEvent(new Event("offline"));
	await expect(offline).rejects.toThrow("offline");
	expect(vi.getTimerCount()).toBe(0);
});

it("normalizes either idempotency key for close and reopen", async () => {
	const issue = makeIssue(), store = makeStore({ openIssues: [issue] });
	const fetchImpl = vi.fn<typeof fetch>(async () => jsonRes({ ok: true }));
	await submitIssueAction({ issueId: issue.id, kind: "close", body: "", clientMutationId: "close-key" }, undefined, { store, fetchImpl });
	await submitIssueAction({ issueId: issue.id, kind: "return", body: "", idempotencyKey: "open-key" }, undefined, { store, fetchImpl });
	const keys = fetchImpl.mock.calls.filter(([, init]) => init?.method === "POST").map(([, init]) => JSON.parse(String(init?.body)));
	expect(keys).toEqual(["close-key", "open-key"].map(key => ({ clientMutationId: key, idempotencyKey: key })));
});

it("keeps cached appearance local on an empty bootstrap and retries only offline edits on reconnect", async () => {
	localStorage.setItem("leaf.skin", "iris");
	const source = new FakeEventSource("/api/sync/stream");
	let receive!: (ev: { data: unknown }) => void;
	const engine = new SyncEngine({
		store: new SyncStore(),
		createChannel: () => ({ postMessage: vi.fn(), addEventListener: (_, fn) => { receive = fn; }, close() {} }),
		createEventSource: () => source,
		fetchJson: async <T>(path: string) => (path === "/api/bootstrap"
			? makeBootstrap({ uiPrefs: {}, uiPrefsUpdatedAt: 0 })
			: { epoch: "ep-test", minSeq: 1, seq: 10, actions: [], hasMore: false }) as T,
	});
	const fetch = vi.fn().mockRejectedValueOnce(new Error("offline"))
		.mockResolvedValue(jsonRes({ settings: { uiPrefs: { theme: "light" }, uiPrefsUpdatedAt: 1 } }));
	vi.stubGlobal("fetch", fetch);
	try {
		engine.start();
		await vi.waitFor(() => expect(source.onopen).toBeTruthy());
		receive({ data: { type: "ui_prefs", epoch: "ep-test", from: "peer", snapshot: { uiPrefs: {}, uiPrefsUpdatedAt: 0 } } });
		source.open();
		expect(readUi("skin")).toBe("iris");
		expect(fetch).not.toHaveBeenCalled();
		writeUi("theme", "light");
		expect(fetch).toHaveBeenCalledOnce();
		await new Promise(resolve => setTimeout(resolve, 0));
		source.open();
		expect(fetch).toHaveBeenCalledTimes(2);
		for (const [url, init] of fetch.mock.calls) {
			expect(url).toMatch(/\/api\/settings$/);
			expect(init.method).toBe("PUT");
			expect(JSON.parse(init.body)).toEqual({ settings: { uiPrefs: { theme: "light" } } });
		}
		await vi.waitFor(() => expect(readUi("skin")).toBe("estuary"));
	} finally { engine.stop(); vi.unstubAllGlobals(); localStorage.clear(); }
});
