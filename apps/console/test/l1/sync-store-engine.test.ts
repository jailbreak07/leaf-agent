import { describe, expect, it, vi } from "vitest";
import { ApiError } from "../../src/core/protocol/types.ts";
import type { BootstrapResponse, LiveEvent, SyncAction, SyncResponse, WireIssueSummary, WireMessage } from "../../src/core/protocol/types.ts";
import { parseLiveTurns } from "../../src/core/state/turn-trace.ts";
import { setAuthRequiredHandler } from "../../src/data/api.ts";
import { COLD_CACHE_MAX_ENTRIES, ColdCache } from "../../src/data/cold-cache.ts";
import { LIVE_RING_CAPACITY, LiveLaneStore } from "../../src/data/live-lane.ts";
import { resolveSyncChannelName, SyncEngine } from "../../src/data/sync-engine.ts";
import { SyncStore } from "../../src/data/sync-store.ts";
import { FakeEventSource, makeBootstrap as makeBootstrapBase } from "../helpers/fixtures.ts";

function makeIssue(i: number, overrides: Partial<WireIssueSummary> = {}): WireIssueSummary {
	return {
		id: `I${i}`,
		title: `Issue title ${i} deployment check`,
		state: i % 5 === 0 ? "blocked" : i % 7 === 0 ? "in_progress" : "open",
		priority: i % 4,
		projectId: `proj-${i % 6}`,
		assigneeId: `agent-${i % 10}`,
		updatedAt: 1_700_000_000_000 + i * 1000,
		bodyPreview: `Preview text for issue ${i}`,
		hasArtifacts: i % 3 === 0,
		artifactCount: i % 3 === 0 ? 2 : 0,
		sources: [],
		...overrides,
	};
}

function makeBootstrap(epoch = "ep-1", seq = 10, issues: WireIssueSummary[] = []): BootstrapResponse {
	return makeBootstrapBase({
		epoch,
		seq,
		serverTime: 1_700_000_000_000,
		build: "vnext-test",
		actors: [
			{
				id: "agent1",
				name: "Leaf Root",
				kind: "root",
				status: "idle",
				updatedAt: 1_700_000_000_000,
			},
		],
		openIssues: issues,
	});
}

describe("SyncStore + SyncEngine L1 property & performance tests", () => {
	it("notifies each entity once per batch, after applying all changes", () => {
		const store = new SyncStore();
		const issue = makeIssue(1), other = makeIssue(2);
		const seen: string[] = [];
		store.subscribeEntity("issue", issue.id, () => seen.push(store.getIssueById(issue.id)!.title));
		const otherChanged = vi.fn();
		store.subscribeEntity("issue", other.id, otherChanged);
		const actions = Array.from({ length: 400 }, (_, i): SyncAction => ({
			seq: i + 1, entityType: "issue", entityId: issue.id, op: "upsert", payload: { ...issue, title: String(i) },
		}));
		expect(store.applyBatch([...actions, { seq: 401, entityType: "issue", entityId: other.id, op: "upsert", payload: other }])).toBe(401);
		expect(seen).toEqual(["399"]);
		expect(otherChanged).toHaveBeenCalledTimes(1);
		store.applyAction({ seq: 402, entityType: "issue", entityId: issue.id, op: "upsert", payload: issue });
		expect(seen).toEqual(["399", issue.title]);
	});

	it("handles 10,000 simulated out-of-order, duplicate seq, and delete actions idempotently", () => {
		const store = new SyncStore();
		store.hydrate(makeBootstrap("ep-1", 0));

		// Deterministic PRNG (Mulberry32)
		let seed = 0x12345678;
		const nextRand = () => {
			seed |= 0;
			seed = (seed + 0x6d2b79f5) | 0;
			let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
			t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
			return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
		};

		const TOTAL = 10_000;
		const canonical: SyncAction[] = [];
		const expectedIssues = new Map<string, WireIssueSummary>();

		for (let seq = 1; seq <= TOTAL; seq++) {
			const issueNum = Math.floor(nextRand() * 200) + 1;
			const id = `I${issueNum}`;
			if (nextRand() < 0.15) {
				canonical.push({ seq, op: "delete", entityType: "issue", entityId: id });
				expectedIssues.delete(id);
			} else {
				const payload = makeIssue(issueNum, { updatedAt: 1_700_000_000_000 + seq });
				canonical.push({ seq, op: "upsert", entityType: "issue", entityId: id, payload });
				expectedIssues.set(id, payload);
			}
		}

		// Deliver in shuffled batches of 25 with 20% duplicate replays from earlier seqs
		const chunkSize = 25;
		for (let offset = 0; offset < TOTAL; offset += chunkSize) {
			const slice = canonical.slice(offset, offset + chunkSize);
			// Add duplicates from previous chunk
			const dupes = offset > 0 ? canonical.slice(Math.max(0, offset - 5), offset) : [];
			const batch = [...slice, ...dupes];
			// Fisher-Yates shuffle within the batch
			for (let i = batch.length - 1; i > 0; i--) {
				const j = Math.floor(nextRand() * (i + 1));
				const tmp = batch[i]!;
				batch[i] = batch[j]!;
				batch[j] = tmp;
			}
			store.applyBatch(batch);
		}

		// Replaying old seqs one-by-one must be strictly no-op
		const beforeRef = store.getOpenIssues();
		expect(store.applyAction(canonical[0]!)).toBe(false);
		expect(store.applyAction(canonical[TOTAL - 1]!)).toBe(false);
		expect(store.getOpenIssues()).toBe(beforeRef);

		expect(store.appliedSeq).toBe(TOTAL);
		expect(store.issues.size).toBe(expectedIssues.size);
		for (const [id, expected] of expectedIssues) {
			expect(store.issues.get(id)).toEqual(expected);
		}
	});

	it("retains a reader's cold history beyond 800 messages until the reader returns to the tail", () => {
		const store = new SyncStore();
		store.hydrate(makeBootstrap());
		store.setMainHistoryViewing(true);
		store.prependFeedMessages(Array.from({ length: 810 }, (_, i) => ({
			seq: i + 1, ref: `inbox:${i + 1}`, kind: "user", from: "user", to: "root", text: "history", at: i + 1,
		})));
		const before = store.getThreadMessages("main");
		expect(before.length).toBeGreaterThan(800);
		store.applyAction({ seq: store.appliedSeq + 1, op: "upsert", entityType: "message", entityId: "latest",
			payload: { id: "latest", threadId: "main", text: "new", role: "user", createdAt: Date.now() } });
		expect(store.getThreadMessages("main")).toHaveLength(before.length + 1);
		expect(store.getThreadMessages("main")[0]?.id).toBe(before[0]?.id);
		store.setMainHistoryViewing(false);
		expect(store.getThreadMessages("main")).toHaveLength(800);
		expect(store.getMessageHistoryState().hasMore).toBe(true);
		expect(store.messages.has(before[0]!.id)).toBe(false);
	});

	it("scans only unresolved user receipts across hydration, history, sync and optimistic writes", () => {
		const store = new SyncStore();
		const user = (id: string): WireMessage => ({
			id, role: "user", threadId: "main", text: "request", createdAt: 1,
			receipt: { replyId: id, readerId: "root", deliveredAt: 1 },
		});
		const history = Array.from({ length: 10_000 }, (_, i) => ({ ...user(String(i)), receipt: { readAt: 2 } }));
		store.hydrate({ ...makeBootstrap(), recentMessages: [...history, user("pending"), user("removed"), user("replaced")] });
		store.prependFeedMessages([{ seq: 1, ref: "inbox:1", kind: "user", from: "user", to: "root", text: "old", at: 1, receipt: { readerId: "root" } }]);
		store.addOptimisticMessage("mutation", user("temp"));
		store.rollbackOptimistic("mutation");
		store.removeHistory("message", "removed");
		const readSettled = vi.fn(() => ({ readAt: 2 }));
		for (const m of history) Object.defineProperty(store.messages.get(m.id)!, "receipt", { get: readSettled });
		const actor = (seq: number, status: "idle" | "running"): SyncAction => ({
			seq, op: "upsert", entityType: "actor", entityId: "agent1",
			payload: { ...store.actors.get("agent1")!, status, updatedAt: seq },
		});
		store.applyBatch([
			{ seq: 11, op: "upsert", entityType: "message", entityId: "replaced", payload: { ...user("replaced"), receipt: { failed: true } } },
			{ seq: 12, op: "upsert", entityType: "message", entityId: "deleted", payload: user("deleted") },
			{ seq: 13, op: "delete", entityType: "message", entityId: "deleted" },
			actor(14, "running"), actor(15, "idle"),
			{ seq: 16, op: "upsert", entityType: "message", entityId: "new", payload: user("new") },
			{ seq: 17, op: "upsert", entityType: "message", entityId: "reply", payload: {
				id: "reply", threadId: "main", role: "assistant", senderId: "agent1", text: "answer", createdAt: 17,
			} },
		]);
		expect(readSettled).not.toHaveBeenCalled();
		for (const id of ["pending", "inbox:1"]) expect(store.messages.get(id)?.receipt).toMatchObject({ wokenAt: 14, readAt: 15 });
		expect(store.messages.get("new")?.receipt?.readAt).toBe(17);
		expect(store.messages.get("replaced")?.receipt).toEqual({ failed: true });
		for (const id of ["removed", "deleted", "temp"]) expect(store.messages.has(id)).toBe(false);
		expect(store.messages.unresolved.size).toBe(0);
		store.hydrate({ ...makeBootstrap(), recentMessages: [user("again")] });
		expect([...store.messages.unresolved.keys()]).toEqual(["again"]);
		store.reset();
		expect(store.messages.unresolved.size).toBe(0);
	});

	it("reconciles RYOW clientMutationId without duplicate messages or flash", () => {
		const store = new SyncStore();
		store.hydrate(makeBootstrap("ep-1", 10));

		const mutationId = "mut-abc-123";
		const optimistic: WireMessage = {
			id: "temp-1",
			threadId: "main",
			role: "user",
			text: "Hello from owner",
			createdAt: 1000,
		};
		store.addOptimisticMessage(mutationId, optimistic);
		expect(store.getPendingMutationCount()).toBe(1);
		expect(store.getRecentMessages().map((m) => m.id)).toEqual(["temp-1"]);
		expect(store.getRecentMessages()[0]?.pending).toBe(true);

		// Authoritative SyncAction arrives with real server id + same clientMutationId
		const applied = store.applyAction({
			seq: 11,
			op: "upsert",
			entityType: "message",
			entityId: "msg-901",
			clientMutationId: mutationId,
			payload: {
				id: "msg-901",
				threadId: "main",
				role: "user",
				text: "Hello from owner",
				createdAt: 1001,
				clientMutationId: mutationId,
				pending: false,
			},
		});

		expect(applied).toBe(true);
		expect(store.getPendingMutationCount()).toBe(0);
		expect(store.getRecentMessages().map((m) => m.id)).toEqual(["msg-901"]);
		expect(store.getRecentMessages()[0]?.pending).toBe(false);
	});

	it("tracks the first valid build for the tab across resets", () => {
		const store = new SyncStore();
		store.hydrate(makeBootstrapBase({ build: " " }));
		expect(store.initialBuild).toBeUndefined();
		store.hydrate(makeBootstrapBase({ build: " A " }));
		expect(store.initialBuild).toBe("A");
		expect(store.build).toBe("A");
		store.reset();
		expect(store.build).toBeUndefined();
		store.hydrate(makeBootstrapBase({ build: "B" }));
		expect(store.initialBuild).toBe("A");
		expect(store.build).toBe("B");
	});

	it("handles HTTP 410 Gone and SSE reset by atomically clearing and re-bootstrapping", async () => {
		const store = new SyncStore();
		const sources: FakeEventSource[] = [];
		let bootstrapCount = 0;

		const engine = new SyncEngine({
			store,
			fetchJson: async <T>(path: string): Promise<T> => {
				if (path === "/api/bootstrap") {
					bootstrapCount++;
					const epoch = bootstrapCount === 1 ? "ep-1" : "ep-2";
					const issue = makeIssue(bootstrapCount, { title: `Epoch ${epoch}` });
					return { ...makeBootstrap(epoch, bootstrapCount * 100, [issue]), build: bootstrapCount === 1 ? "0.1.3+5132d3b" : "0.1.4+7bb9fc5" } as T;
				}
				if (path.startsWith("/api/sync?")) {
					throw new ApiError("Log truncated", { status: 410, code: "reset_required" });
				}
				throw new Error(`Unexpected path: ${path}`);
			},
			createEventSource: (url) => {
				const es = new FakeEventSource(url);
				sources.push(es);
				return es;
			},
		});

		engine.start();
		await vi.waitFor(() => expect(sources.length).toBe(1));
		sources[0]!.onopen?.();
		expect(store.epoch).toBe("ep-1");
		expect(store.getConnectionStatus()).toBe("open");
		expect(store.issues.has("I1")).toBe(true);

		// Trigger 410 on catchUpDelta -> must clear old I1 and re-bootstrap ep-2 with I2
		const result = await engine.catchUpDelta();
		expect(result).toBe("reset");
		expect(store.epoch).toBe("ep-2");
		expect(store.issues.has("I1")).toBe(false);
		expect(store.issues.has("I2")).toBe(true);
		expect(sources.length).toBe(2);
		expect(store.initialBuild).toBe("0.1.3+5132d3b");
		expect(store.build).toBe("0.1.4+7bb9fc5");

		// Trigger SSE event: reset -> re-bootstraps again
		sources[1]!.emit("reset", JSON.stringify({ epoch: "ep-3", minSeq: 200 }));
		await vi.waitFor(() => expect(bootstrapCount).toBe(3));
		expect(store.appliedSeq).toBe(300);
		expect(store.initialBuild).toBe("0.1.3+5132d3b");
		expect(store.build).toBe("0.1.4+7bb9fc5");

		engine.stop();
	});

	it.each([3, 4])("replaces a reused I1 after reconnect to a different database at seq %i", async (seq) => {
		const store = new SyncStore(), sources: FakeEventSource[] = [], deltas: string[] = [];
		let restored = false;
		const engine = new SyncEngine({
			store, createChannel: () => null, baseBackoffMs: 1,
			fetchJson: async <T,>(path: string): Promise<T> => {
				if (path === "/api/bootstrap") {
					const issue = makeIssue(1, { title: restored ? "Switch production?" : "Publish preview?" });
					return { ...makeBootstrap("same-build", restored ? seq : 3, [issue]), dbEpoch: restored ? "new" : "old" } as T;
				}
				if (path.startsWith("/api/sync?")) {
					deltas.push(path);
					throw new ApiError("Database changed", { status: 410, code: "reset_required" });
				}
				throw new Error(`Unexpected path: ${path}`);
			},
			createEventSource: (url) => { const source = new FakeEventSource(url); sources.push(source); return source; },
		});
		try {
			engine.start();
			await vi.waitFor(() => expect(sources).toHaveLength(1));
			sources[0]!.open();
			expect(sources[0]!.url).toContain("/api/sync/stream?since=3&epoch=same-build&dbEpoch=old");
			expect(store.getOpenIssues()[0]?.title).toBe("Publish preview?");
			store.addOptimisticMessage("old-send", { id: "tmp", threadId: "main", role: "user", text: "Yes", createdAt: 1 });
			const oldEpoch = store.epoch;
			restored = true;
			// EventSource exposes a 410 handshake only as an error. Recovery
			// must repeat the fenced cursor on HTTP and then bootstrap.
			sources[0]!.onerror?.();
			await vi.waitFor(() => expect(sources).toHaveLength(2));
			expect(deltas).toEqual(["/api/sync?since=3&epoch=same-build&dbEpoch=old&limit=500"]);
			expect(sources[1]!.url).toContain(`/api/sync/stream?since=${seq}&epoch=same-build&dbEpoch=new`);
			sources[1]!.open();
			sources[1]!.emit("db_epoch", JSON.stringify({ dbEpoch: "new" }));
			expect(store.epoch).not.toBe(oldEpoch);
			expect(store.messages.has("tmp")).toBe(false);
			expect(store.getPendingMutationCount()).toBe(0);
			expect(store.getOpenIssues()[0]).toMatchObject({ id: "I1", title: "Switch production?" });
			expect(store.getConnectionStatus()).toBe("open");
		} finally { engine.stop(); }
	});

	it("rejects a foreign database in a successful delta or stream before applying its actions", async () => {
		const store = new SyncStore(), sources: FakeEventSource[] = [];
		let generation = 0;
		const engine = new SyncEngine({
			store, createChannel: () => null,
			fetchJson: async <T,>(path: string): Promise<T> => {
				if (path === "/api/bootstrap") return { ...makeBootstrap("same", 3), dbEpoch: String(++generation) } as T;
				if (path.startsWith("/api/sync?")) return { epoch: "same", dbEpoch: "foreign", seq: 4, actions: [], hasMore: false } as T;
				throw new Error(`Unexpected path: ${path}`);
			},
			createEventSource: (url) => { const source = new FakeEventSource(url); sources.push(source); return source; },
		});
		try {
			engine.start();
			await vi.waitFor(() => expect(sources).toHaveLength(1));
			expect(await engine.catchUpDelta()).toBe("reset");
			expect(store.dbEpoch).toBe("2");
			sources[1]!.emit("db_epoch", JSON.stringify({ dbEpoch: "foreign" }));
			sources[1]!.emit("sync", JSON.stringify({ seq: 4, op: "upsert", entityType: "issue", entityId: "I1", payload: makeIssue(1) }));
			expect(sources[1]!.closed).toBe(true);
			expect(store.issues.has("I1")).toBe(false);
			await vi.waitFor(() => expect(store.dbEpoch).toBe("3"));
		} finally { engine.stop(); }
	});

	it("filters 500 issues in < 0.5ms (benchmark average over 50 runs)", () => {
		const store = new SyncStore();
		const issues: WireIssueSummary[] = [];
		for (let i = 1; i <= 500; i++) {
			issues.push(makeIssue(i));
		}
		store.hydrate(makeBootstrap("ep-bench", 500, issues));

		// Warmup JIT
		for (let i = 0; i < 10; i++) {
			store.filterIssues({ projectId: "proj-3", hasArtifacts: true, query: "deployment" });
		}

		const runs = 50;
		const t0 = performance.now();
		let matched = 0;
		for (let i = 0; i < runs; i++) {
			matched = store.filterIssues({ projectId: "proj-3", hasArtifacts: true, query: "deployment" }).length;
		}
		const avgMs = (performance.now() - t0) / runs;

		expect(matched).toBeGreaterThan(0);
		expect(avgMs).toBeLessThan(0.5);
	});

	it("ColdCache deduplicates in-flight requests, supports AbortSignal, 64-entry LRU, and ETag 304", async () => {
		const cache = new ColdCache(COLD_CACHE_MAX_ENTRIES);
		let calls = 0;

		const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
			calls++;
			const inm = (init?.headers as Record<string, string>)?.["if-none-match"];
			if (inm === '"etag-v1"') {
				return new Response(null, { status: 304 });
			}
			await new Promise((r) => setTimeout(r, 15));
			return new Response(JSON.stringify({ id: "I1", body: "full body" }), {
				status: 200,
				headers: { "content-type": "application/json", etag: '"etag-v1"' },
			});
		}) as unknown as typeof fetch;

		// Two concurrent calls share 1 network request
		const [a, b] = await Promise.all([
			cache.fetchJson<{ id: string }>("issue:I1", "/api/issues/I1", { fetchImpl }),
			cache.fetchJson<{ id: string }>("issue:I1", "/api/issues/I1", { fetchImpl }),
		]);
		expect(calls).toBe(1);
		expect(a).toEqual(b);
		expect(cache.getEtag("issue:I1")).toBe('"etag-v1"');

		// Revalidate hits 304 and returns cached value
		const revalidated = await cache.fetchJson<{ id: string }>("issue:I1", "/api/issues/I1", {
			revalidate: true,
			fetchImpl,
		});
		expect(calls).toBe(2);
		expect(revalidated.id).toBe("I1");

		// Caller AbortSignal rejects immediately
		const ac = new AbortController();
		ac.abort();
		await expect(
			cache.fetchJson("issue:I2", "/api/issues/I2", { signal: ac.signal, fetchImpl }),
		).rejects.toThrow("Aborted");

		// 64-entry LRU eviction
		for (let i = 0; i < 80; i++) {
			cache.set(`k:${i}`, i);
		}
		expect(cache.size).toBe(64);
		expect(cache.peek("k:0")).toBeUndefined();
		expect(cache.peek("k:79")).toBe(79);
	});

	it("LiveLaneStore caps each actor ring buffer at 256 frames and preserves reference stability", () => {
		const lane = new LiveLaneStore();
		for (let i = 0; i < 300; i++) {
			const ev: LiveEvent = {
				actorId: "worker-1",
				turnId: "t1",
				kind: "token",
				text: `tok-${i}`, meta: { itemId: String(i) },
				ts: 1000 + i,
			};
			lane.push(ev);
		}
		lane.flushNow();

		const events = lane.getActorEvents("worker-1");
		expect(events.length).toBe(LIVE_RING_CAPACITY);
		expect(events[0]?.text).toBe("tok-44");
		expect(events[events.length - 1]?.text).toBe("tok-299");
		expect(lane.getLiveActors()).toEqual(["worker-1"]);
		// Same reference before next mutation
		expect(lane.getActorEvents("worker-1")).toBe(events);
	});

	it("retracts interrupted live deltas across snapshots without losing earlier tool steps", () => {
		const lane = new LiveLaneStore(), follower = new LiveLaneStore();
		const actorId = "worker";
		let seq = 0;
		const push = (kind: LiveEvent["kind"], text: string) =>
			lane.push({ actorId, turnId: "turn", liveSeq: ++seq, ts: seq, kind, text });
		push("thinking", "before tool");
		push("tool_start", "read");
		push("tool_end", "done");
		push("thinking", "partial thought");
		push("token", "partial answer");
		lane.flushNow();
		const stale = lane.getActiveTurnEvents();
		push("status", "stream_reset");
		push("thinking", "clean thought");
		push("token", "clean answer");
		follower.mergeTurnSnapshot(lane.getActiveTurnEvents());
		follower.mergeTurnSnapshot(stale);
		for (const store of [lane, follower]) {
			store.flushNow();
			expect(store.getActorEvents(actorId).map(ev => ev.text)).toEqual(["before tool", "read", "done", "clean thought", "clean answer"]);
			expect(parseLiveTurns(store.getActorEvents(actorId)).liveTurn?.streamedTokens).toBe("clean answer");
		}
	});

	it.each(["thinking", "token", "tool_stdout"] as const)("keeps tool history across a long %s stream, snapshots and settlement", (kind) => {
		const lane = new LiveLaneStore(), follower = new LiveLaneStore();
		const actorId = "worker-1", turnId = "long";
		let seq = 0;
		const push = (fields: Pick<LiveEvent, "kind" | "toolName" | "text" | "meta">) => {
			const ev = { actorId, turnId, liveSeq: ++seq, ts: 1000 + seq * 16, ...fields };
			lane.push(ev);
			return ev;
		};
		for (let i = 1; i <= 5; i++) {
			const tool = { toolName: "bash", meta: { callId: String(i), summary: "Run tests" } };
			push({ ...tool, kind: "tool_start", text: `npm test ${i}` });
			if (i < 5) push({ ...tool, kind: "tool_end", text: "ok" });
		}
		for (let i = 1; i <= 260; i++) push({ kind, text: `[${i}]` });
		lane.flushNow();
		const snapshot = lane.getActiveTurnEvents();
		const live = parseLiveTurns(lane.getActorEvents(actorId)).liveTurn;
		expect(live?.steps.slice(0, 4).map((s) => [s.callId, s.status])).toEqual(["1", "2", "3", "4"].map((id) => [id, "done"]));
		const command = { callId: "5", summary: "Run tests", detail: "npm test 5" };
		expect(live?.steps[4]).toMatchObject({ ...command, status: "running" });
		const tail = kind === "thinking" ? live?.steps.at(-1)?.text : kind === "token" ? live?.streamedTokens : live?.steps[4]?.output;
		expect(tail).toMatch(/\[259\]\[260\]$/);

		// A follower may receive newer deltas before the leader's snapshot.
		for (let i = 0; i < 12; i++) follower.push(push({ kind, text: "+" }));
		follower.mergeTurnSnapshot(snapshot);
		follower.mergeTurnSnapshot(snapshot);
		expect(follower.getActiveTurnEvents()).toEqual(lane.getActiveTurnEvents());
		expect(follower.getActiveTurnEvents().length).toBeLessThanOrEqual(LIVE_RING_CAPACITY);
		follower.push(push({ kind: "tool_end", toolName: "bash", meta: { callId: "5" }, text: "ok" }));
		follower.settleActor(actorId);
		const settled = parseLiveTurns(follower.getActorEvents(actorId));
		expect(settled.liveTurn).toBeNull();
		expect(settled.completedTurns[0]?.steps[4]).toMatchObject({ ...command, status: "done" });
	});

	it("expires older turns first and keeps control frames through mixed deltas and keepalives", () => {
		const lane = new LiveLaneStore(), actorId = "worker";
		lane.push({ actorId, turnId: "old", kind: "tool_start", ts: 1 });
		lane.settleActor(actorId);
		const turn = { actorId, turnId: "new" };
		lane.push({ ...turn, kind: "status", text: "reconnecting_execd", ts: 2 });
		lane.push({ ...turn, kind: "tool_start", text: "build", ts: 3 });
		for (let i = 0; i < LIVE_RING_CAPACITY; i++) {
			lane.push({ ...turn, kind: "status", text: "running", ts: i * 2 + 4 });
			lane.push({ ...turn, kind: i % 2 ? "tool_stdout" : "thinking", text: String(i), ts: i * 2 + 5 });
		}
		lane.flushNow();
		const events = lane.getActorEvents(actorId);
		expect(events).toHaveLength(LIVE_RING_CAPACITY);
		expect(events.every((ev) => ev.turnId === "new")).toBe(true);
		expect(events.slice(0, 2).map((ev) => ev.text)).toEqual(["reconnecting_execd", "build"]);
		expect(events.at(-1)?.text).toBe(String(LIVE_RING_CAPACITY - 1));
	});

	it("detects SSE seq gaps and triggers catchUpDelta() instead of skipping frames", async () => {
		const store = new SyncStore();
		const sources: FakeEventSource[] = [];
		const deltaCalls: string[] = [];

		const engine = new SyncEngine({
			store,
			fetchJson: async <T,>(path: string): Promise<T> => {
				if (path === "/api/bootstrap") {
					return makeBootstrap("ep-gap", 10, [makeIssue(1)]) as T;
				}
				if (path.startsWith("/api/sync?")) {
					deltaCalls.push(path);
					const res: SyncResponse = {
						epoch: "ep-gap",
						minSeq: 1,
						seq: 13,
						hasMore: false,
						actions: [
							{ seq: 11, op: "upsert", entityType: "issue", entityId: "I11", payload: makeIssue(11) },
							{ seq: 12, op: "upsert", entityType: "issue", entityId: "I12", payload: makeIssue(12) },
							{ seq: 13, op: "upsert", entityType: "issue", entityId: "I13", payload: makeIssue(13) },
						],
					};
					return res as T;
				}
				throw new Error(`Unexpected path: ${path}`);
			},
			createEventSource: (url) => {
				const es = new FakeEventSource(url);
				sources.push(es);
				return es;
			},
		});

		engine.start();
		await vi.waitFor(() => expect(sources.length).toBe(1));
		sources[0]!.onopen?.();
		expect(store.appliedSeq).toBe(10);

		// Emit out-of-sequence frame seq=13 (missing 11 and 12) -> must call catchUpDelta
		sources[0]!.emit(
			"sync",
			JSON.stringify({
				seq: 13,
				op: "upsert",
				entityType: "issue",
				entityId: "I13",
				payload: makeIssue(13),
			}),
		);

		await vi.waitFor(() => expect(deltaCalls.length).toBe(1));
		expect(store.appliedSeq).toBe(13);
		expect(store.issues.has("I11")).toBe(true);
		expect(store.issues.has("I12")).toBe(true);
		expect(store.issues.has("I13")).toBe(true);

		engine.stop();
	});

	it("ColdCache triggers authRequiredHandler on HTTP 401 and invalidates stale entries by version", async () => {
		const cache = new ColdCache(COLD_CACHE_MAX_ENTRIES);
		const onAuthRequired = vi.fn();
		setAuthRequiredHandler(onAuthRequired);

		try {
			const fetch401 = vi.fn(async () => {
				return new Response(JSON.stringify({ code: "signin", error: "Session expired" }), {
					status: 401,
					headers: { "content-type": "application/json" },
				});
			}) as unknown as typeof fetch;

			await expect(cache.fetchJson("issue:I401", "/api/issues/I401", { fetchImpl: fetch401 })).rejects.toThrow(
				"Session expired",
			);
			expect(onAuthRequired).toHaveBeenCalledTimes(1);
			expect(onAuthRequired).toHaveBeenCalledWith("Session expired");

			// Version-aware invalidation
			let versionCalls = 0;
			const fetchVersioned = vi.fn(async () => {
				versionCalls++;
				return new Response(JSON.stringify({ id: "I5", rev: versionCalls }), {
					status: 200,
					headers: { "content-type": "application/json" },
				});
			}) as unknown as typeof fetch;

			const v1 = await cache.fetchJson<{ rev: number }>("issue:I5", "/api/issues/I5", {
				version: 1000,
				fetchImpl: fetchVersioned,
			});
			expect(v1.rev).toBe(1);

			// Same version hits cache
			const v1Hit = await cache.fetchJson<{ rev: number }>("issue:I5", "/api/issues/I5", {
				version: 1000,
				fetchImpl: fetchVersioned,
			});
			expect(v1Hit.rev).toBe(1);
			expect(versionCalls).toBe(1);

			// Updated version invalidates and refetches
			const v2 = await cache.fetchJson<{ rev: number }>("issue:I5", "/api/issues/I5", {
				version: 2000,
				fetchImpl: fetchVersioned,
			});
			expect(v2.rev).toBe(2);
			expect(versionCalls).toBe(2);

			expect(cache.invalidateIfStale("issue:I5", 2000)).toBe(false);
			expect(cache.invalidateIfStale("issue:I5", 3000)).toBe(true);
			expect(cache.peek("issue:I5")).toBeUndefined();
		} finally {
			setAuthRequiredHandler(null);
		}
	});

	it("settles stale liveLane turns on actor idle sync, SSE reconnect catchUpDelta, and clears liveLane on event: reset", async () => {
		const store = new SyncStore();
		const lane = new LiveLaneStore();
		const sources: FakeEventSource[] = [];
		let bootstrapCount = 0;

		const engine = new SyncEngine({
			store,
			live: lane,
			fetchJson: async <T,>(path: string): Promise<T> => {
				if (path === "/api/bootstrap") {
					bootstrapCount += 1;
					const boot = makeBootstrap(`ep-live-${bootstrapCount}`, bootstrapCount * 10);
					boot.actors = [
						{
							id: "agent1",
							name: "Leaf Root",
							kind: "root",
							status: bootstrapCount === 1 ? "running" : "idle",
							updatedAt: 1_700_000_000_000 + bootstrapCount * 1000,
						},
					];
					return boot as T;
				}
				if (path.startsWith("/api/sync?")) {
					const res: SyncResponse = {
						epoch: "ep-live-1",
						minSeq: 1,
						seq: 11,
						hasMore: false,
						actions: [
							{
								seq: 11,
								op: "upsert",
								entityType: "actor",
								entityId: "agent1",
								payload: {
									id: "agent1",
									name: "Leaf Root",
									kind: "root",
									status: "idle",
									updatedAt: 1_700_000_005_000,
								},
							},
						],
					};
					return res as T;
				}
				throw new Error(`Unexpected path: ${path}`);
			},
			createEventSource: (url) => {
				const es = new FakeEventSource(url);
				sources.push(es);
				return es;
			},
		});

		engine.start();
		await vi.waitFor(() => expect(sources.length).toBe(1));
		sources[0]!.onopen?.();

		// 1. Live turn starts via SSE event: live, then actor transitions to idle via event: sync
		sources[0]!.emit(
			"live",
			JSON.stringify({ actorId: "agent1", turnId: "t1", kind: "thinking", text: "分析中", ts: 1_700_000_001_000 }),
		);
		sources[0]!.emit(
			"live",
			JSON.stringify({ actorId: "agent1", turnId: "t1", kind: "token", text: "旧流式内容", ts: 1_700_000_001_200 }),
		);
		lane.flushNow();
		expect(parseLiveTurns(lane.getActorEvents("agent1")).liveTurn?.streamedTokens).toBe("旧流式内容");

		sources[0]!.emit(
			"sync",
			JSON.stringify({
				seq: 11,
				op: "upsert",
				entityType: "actor",
				entityId: "agent1",
				payload: {
					id: "agent1",
					name: "Leaf Root",
					kind: "root",
					status: "idle",
					updatedAt: 1_700_000_002_000,
				},
			}),
		);
		const afterIdle = parseLiveTurns(lane.getActorEvents("agent1"));
		expect(afterIdle.liveTurn).toBeNull();
		expect(afterIdle.completedTurns).toHaveLength(1);
		expect(afterIdle.completedTurns[0]!.steps).toHaveLength(1);

		// 2. Unclosed turn left open across disconnect -> catchUpDelta reconnect settles it
		lane.push({ actorId: "agent1", turnId: "t2", kind: "thinking", text: "断线前思考", ts: 1_700_000_003_000 });
		lane.push({ actorId: "agent1", turnId: "t2", kind: "token", text: "断线前残留", ts: 1_700_000_003_200 });
		lane.flushNow();
		expect(parseLiveTurns(lane.getActorEvents("agent1")).liveTurn?.streamedTokens).toBe("断线前残留");

		const catchUpRes = await engine.catchUpDelta();
		expect(catchUpRes).toBe("ok");
		const afterReconnect = parseLiveTurns(lane.getActorEvents("agent1"));
		expect(afterReconnect.liveTurn).toBeNull();
		expect(afterReconnect.completedTurns).toHaveLength(2);

		// 3. event: reset atomically clears liveLane
		lane.push({ actorId: "agent1", turnId: "t3", kind: "token", text: "重置前残留", ts: 1_700_000_004_000 });
		lane.flushNow();
		expect(lane.getActorEvents("agent1").length).toBeGreaterThan(0);

		sources[0]!.emit("reset", JSON.stringify({ epoch: "ep-live-2", minSeq: 20 }));
		expect(lane.getActorEvents("agent1")).toHaveLength(0);
		await vi.waitFor(() => expect(bootstrapCount).toBe(2));

		engine.stop();
	});

	it("avoids duplicate cold-load /api/bootstrap when onAuthChange(true) runs after start(), while still resyncing on false -> true login transition", async () => {
		const store = new SyncStore();
		const sources: FakeEventSource[] = [];
		let bootstrapCount = 0;

		const engine = new SyncEngine({
			store,
			fetchJson: async <T,>(path: string): Promise<T> => {
				if (path === "/api/bootstrap") {
					bootstrapCount += 1;
					return makeBootstrap(`ep-auth-${bootstrapCount}`, bootstrapCount * 10, [makeIssue(bootstrapCount)]) as T;
				}
				throw new Error(`Unexpected path: ${path}`);
			},
			createEventSource: (url) => {
				const es = new FakeEventSource(url);
				sources.push(es);
				return es;
			},
		});

		// Simulate App.tsx mount: start() triggers initial bootstrap, then useEffect calls onAuthChange(true)
		engine.start();
		engine.onAuthChange(true);
		await vi.waitFor(() => expect(sources.length).toBe(1));
		sources[0]!.onopen?.();
		// Even after bootstrap resolves and sets authState={authenticated:true, checked:true}, onAuthChange(true) must be a no-op
		engine.onAuthChange(true);
		await new Promise((r) => setTimeout(r, 10));

		expect(bootstrapCount).toBe(1);
		expect(sources.length).toBe(1);
		expect(sources[0]!.closed).toBe(false);

		// Simulate 401 -> LoginGate sign-in (false -> true): MUST trigger a fresh bootstrap (and still only once)
		engine.onAuthChange(false);
		expect(sources[0]!.closed).toBe(true);
		expect(store.getConnectionStatus()).toBe("auth_required");

		engine.onAuthChange(true);
		engine.onAuthChange(true);
		await vi.waitFor(() => expect(bootstrapCount).toBe(2));
		await vi.waitFor(() => expect(sources.length).toBe(2));

		engine.stop();
	});

	it("applies all 10,000 actions at the page limit without a bootstrap", async () => {
		const store = new SyncStore(), issue = makeIssue(1);
		store.hydrate(makeBootstrap("catch-up", 10, [issue]));
		const calls: number[] = [];
		const engine = new SyncEngine({ store, fetchJson: async <T,>(path: string): Promise<T> => {
			const query = new URLSearchParams(path.split("?")[1]);
			const since = Number(query.get("since"));
			expect(query.get("limit")).toBe("500");
			calls.push(since);
			const actions = Array.from({ length: 500 }, (_, i) => ({
				seq: since + i + 1, entityType: "issue", entityId: issue.id, op: "upsert",
				payload: { ...issue, updatedAt: issue.updatedAt + since + i + 1 },
			}));
			return { epoch: "catch-up", seq: since + 500, minSeq: 1, hasMore: calls.length < 20, actions } as T;
		} });
		expect(await engine.catchUpDelta()).toBe("ok");
		expect(calls).toEqual(Array.from({ length: 20 }, (_, index) => 10 + index * 500));
		expect(store.appliedSeq).toBe(10010);
		expect(store.issues.get(issue.id)?.updatedAt).toBe(issue.updatedAt + 10010);
	});

	it("caps catchUpDelta() at 20 pages and resets to /api/bootstrap on large gaps or appliedSeq <= 0", async () => {
		const store = new SyncStore();
		const lane = new LiveLaneStore();
		const sources: FakeEventSource[] = [];
		let bootstrapCount = 0;
		let syncPageCalls = 0;

		const engine = new SyncEngine({
			store,
			live: lane,
			fetchJson: async <T,>(path: string): Promise<T> => {
				if (path === "/api/bootstrap") {
					bootstrapCount += 1;
					const seq = bootstrapCount === 1 ? 10 : 5000;
					return makeBootstrap("ep-cap", seq, [makeIssue(bootstrapCount)]) as T;
				}
				if (path.startsWith("/api/sync?")) {
					syncPageCalls += 1;
					const nextSeq = store.appliedSeq + 1;
					const res: SyncResponse = {
						epoch: "ep-cap",
						minSeq: 1,
						seq: nextSeq,
						hasMore: true,
						actions: [
							{
								seq: nextSeq,
								op: "upsert",
								entityType: "issue",
								entityId: `I-gap-${syncPageCalls}`,
								payload: makeIssue(100 + syncPageCalls),
							},
						],
					};
					return res as T;
				}
				throw new Error(`Unexpected path: ${path}`);
			},
			createEventSource: (url) => {
				const es = new FakeEventSource(url);
				sources.push(es);
				return es;
			},
		});

		// 1. If appliedSeq <= 0, catchUpDelta immediately resets & bootstraps with 0 /api/sync calls
		const zeroRes = await engine.catchUpDelta();
		expect(zeroRes).toBe("reset");
		expect(syncPageCalls).toBe(0);
		expect(bootstrapCount).toBe(1);
		expect(store.appliedSeq).toBe(10);

		// 2. If /api/sync keeps returning hasMore=true, stop after 20 pages and reset to /api/bootstrap
		lane.push({ actorId: "agent1", turnId: "t-cap", kind: "token", text: "stale", ts: 1_700_000_000_000 });
		lane.flushNow();

		const capRes = await engine.catchUpDelta();
		expect(capRes).toBe("reset");
		expect(syncPageCalls).toBe(20);
		expect(bootstrapCount).toBe(2);
		expect(store.appliedSeq).toBe(5000);
		expect(lane.getActorEvents("agent1")).toHaveLength(0);

		engine.stop();
	});

	it("deduplicates replayed live events across mid-turn SSE reconnect without duplicating steps or doubling tokens", async () => {
		const store = new SyncStore();
		const lane = new LiveLaneStore();
		const sources: FakeEventSource[] = [];

		const engine = new SyncEngine({
			store,
			live: lane,
			baseBackoffMs: 1,
			maxBackoffMs: 5,
			fetchJson: async <T,>(path: string): Promise<T> => {
				if (path === "/api/bootstrap") {
					const boot = makeBootstrap("ep-r2", 10);
					boot.actors = [
						{ id: "agent1", name: "Leaf Root", kind: "root", status: "running", updatedAt: 1_700_000_000_000 },
					];
					return boot as T;
				}
				if (path.startsWith("/api/sync?")) {
					return { epoch: "ep-r2", minSeq: 1, seq: 10, hasMore: false, actions: [] } as T;
				}
				throw new Error(`Unexpected path: ${path}`);
			},
			createEventSource: (url) => {
				const es = new FakeEventSource(url);
				sources.push(es);
				return es;
			},
		});

		engine.start();
		await vi.waitFor(() => expect(sources.length).toBe(1));
		sources[0]!.onopen?.();

		const sequencedFrames: LiveEvent[] = [
			{ actorId: "agent1", turnId: "t-r2", liveSeq: 1, kind: "thinking", text: "Checking build", ts: 1_700_000_001_000 },
			{ actorId: "agent1", turnId: "t-r2", liveSeq: 2, kind: "tool_start", toolName: "run_command", text: "npm test", meta: { callId: "c1" }, ts: 1_700_000_001_100 },
			{ actorId: "agent1", turnId: "t-r2", liveSeq: 3, kind: "tool_end", toolName: "run_command", text: "PASS", meta: { callId: "c1" }, ts: 1_700_000_001_200 },
			{ actorId: "agent1", turnId: "t-r2", liveSeq: 4, kind: "token", text: "Hello ", ts: 1_700_000_001_300 },
		];
		for (const frame of sequencedFrames) {
			sources[0]!.emit("live", JSON.stringify(frame));
		}
		lane.flushNow();

		// Track subscriber notifications to prove replayed frames cause zero churn
		let actorNotifies = 0;
		const unsub = lane.subscribeActor("agent1", () => {
			actorNotifies += 1;
		});

		// Simulate mid-turn SSE drop -> reconnect -> Gateway replays activeLiveSnapshot (liveSeq 1..4)
		sources[0]!.onerror?.();
		await vi.waitFor(() => expect(sources.length).toBe(2));
		sources[1]!.onopen?.();

		for (const frame of sequencedFrames) {
			sources[1]!.emit("live", JSON.stringify(frame));
		}
		lane.flushNow();
		expect(actorNotifies).toBe(0);

		// Followed by new live token("world")
		sources[1]!.emit(
			"live",
			JSON.stringify({ actorId: "agent1", turnId: "t-r2", liveSeq: 5, kind: "token", text: "world", ts: 1_700_000_001_400 }),
		);
		lane.flushNow();
		expect(actorNotifies).toBe(1);

		const parsedSequenced = parseLiveTurns(lane.getActorEvents("agent1"));
		expect(parsedSequenced.liveTurn).not.toBeNull();
		expect(parsedSequenced.liveTurn!.steps.filter((s) => s.kind === "tool")).toHaveLength(1);
		expect(parsedSequenced.liveTurn!.steps.filter((s) => s.kind === "thinking")).toHaveLength(1);
		expect(parsedSequenced.liveTurn!.streamedTokens).toBe("Hello world");

		// Server restart mid-turn: liveSeq restarts from 1 with new event for same turnId -> cleanly replaces open turn
		sources[1]!.emit(
			"live",
			JSON.stringify({ actorId: "agent1", turnId: "t-r2", liveSeq: 1, kind: "token", text: "Restarted ", ts: 1_700_000_005_000 }),
		);
		sources[1]!.emit(
			"live",
			JSON.stringify({ actorId: "agent1", turnId: "t-r2", liveSeq: 2, kind: "token", text: "stream", ts: 1_700_000_005_100 }),
		);
		lane.flushNow();
		const parsedRestarted = parseLiveTurns(lane.getActorEvents("agent1"));
		expect(parsedRestarted.liveTurn!.streamedTokens).toBe("Restarted stream");
		expect(parsedRestarted.liveTurn!.steps.filter((s) => s.kind === "tool")).toHaveLength(0);

		// Legacy/unsequenced server (no liveSeq): mid-turn SSE reconnect replays open turn cleanly without doubling
		sources[1]!.emit(
			"live",
			JSON.stringify({ actorId: "agent1", turnId: "t-r2", liveSeq: 3, kind: "status", text: "completed", ts: 1_700_000_005_200 }),
		);
		const legacyFrames: LiveEvent[] = [
			{ actorId: "agent1", turnId: "t-legacy", kind: "thinking", text: "Legacy check", ts: 1_700_000_006_000 },
			{ actorId: "agent1", turnId: "t-legacy", kind: "tool_start", toolName: "bash", text: "ls", meta: { callId: "c2" }, ts: 1_700_000_006_100 },
			{ actorId: "agent1", turnId: "t-legacy", kind: "tool_end", toolName: "bash", text: "ok", meta: { callId: "c2" }, ts: 1_700_000_006_200 },
			{ actorId: "agent1", turnId: "t-legacy", kind: "token", text: "Hello ", ts: 1_700_000_006_300 },
		];
		for (const frame of legacyFrames) {
			sources[1]!.emit("live", JSON.stringify(frame));
		}
		lane.flushNow();

		sources[1]!.onerror?.();
		await vi.waitFor(() => expect(sources.length).toBe(3));
		sources[2]!.onopen?.();
		for (const frame of legacyFrames) {
			sources[2]!.emit("live", JSON.stringify(frame));
		}
		sources[2]!.emit(
			"live",
			JSON.stringify({ actorId: "agent1", turnId: "t-legacy", kind: "token", text: "world", ts: 1_700_000_006_400 }),
		);
		lane.flushNow();

		const parsedLegacy = parseLiveTurns(lane.getActorEvents("agent1"));
		expect(parsedLegacy.liveTurn).not.toBeNull();
		expect(parsedLegacy.liveTurn!.steps.filter((s) => s.kind === "tool")).toHaveLength(1);
		expect(parsedLegacy.liveTurn!.streamedTokens).toBe("Hello world");

		unsub();
		engine.stop();
	});

	it("scopes BroadcastChannel by normalized leaf-api-base so multi-gateway tabs never hijack each other", async () => {
		const prevDocument = globalThis.document;
		let metaContent = "";
		Object.defineProperty(globalThis, "document", {
			configurable: true,
			value: {
				querySelector: (selector: string) =>
					selector === 'meta[name="leaf-api-base"]' ? { content: metaContent } : null,
			},
		});

		const buses = new Map<string, Set<{ listener: ((ev: { data: unknown }) => void) | null }>>();
		const openedChannelNames: string[] = [];
		const createChannel = (name: string) => {
			openedChannelNames.push(name);
			let peers = buses.get(name);
			if (!peers) { peers = new Set(); buses.set(name, peers); }
			const peer: { listener: ((ev: { data: unknown }) => void) | null } = { listener: null };
			peers.add(peer);
			return {
				postMessage(data: unknown) {
					for (const other of peers!) {
						if (other !== peer) other.listener?.({ data });
					}
				},
				addEventListener(_type: "message", fn: (ev: { data: unknown }) => void) { peer.listener = fn; },
				removeEventListener() { peer.listener = null; },
				close() { peers!.delete(peer); peer.listener = null; },
			};
		};

		try {
			metaContent = "/gw-a/";
			expect(resolveSyncChannelName()).toBe("leaf-console-sync-v1:/gw-a");
			const storeA = new SyncStore(), liveA = new LiveLaneStore(), sourcesA: FakeEventSource[] = [];
			const engineA = new SyncEngine({
				store: storeA,
				live: liveA,
				createChannel,
				fetchJson: async <T,>(path: string): Promise<T> => {
					if (path === "/api/bootstrap") return makeBootstrap("ep-gw-a", 10) as T;
					return { epoch: "ep-gw-a", minSeq: 1, seq: 10, hasMore: false, actions: [] } as T;
				},
				createEventSource: (url) => { const es = new FakeEventSource(url); sourcesA.push(es); return es; },
			});
			engineA.start();
			await vi.waitFor(() => expect(sourcesA).toHaveLength(1));
			sourcesA[0]!.onopen?.();

			metaContent = "/gw-b";
			expect(resolveSyncChannelName()).toBe("leaf-console-sync-v1:/gw-b");
			const storeB = new SyncStore(), liveB = new LiveLaneStore(), sourcesB: FakeEventSource[] = [];
			const engineB = new SyncEngine({
				store: storeB,
				live: liveB,
				createChannel,
				fetchJson: async <T,>(path: string): Promise<T> => {
					if (path === "/api/bootstrap") return makeBootstrap("ep-gw-b", 10) as T;
					return { epoch: "ep-gw-b", minSeq: 1, seq: 10, hasMore: false, actions: [] } as T;
				},
				createEventSource: (url) => { const es = new FakeEventSource(url); sourcesB.push(es); return es; },
			});
			engineB.start();
			await vi.waitFor(() => expect(sourcesB).toHaveLength(1));
			sourcesB[0]!.onopen?.();

			expect(openedChannelNames).toEqual(["leaf-console-sync-v1:/gw-a", "leaf-console-sync-v1:/gw-b"]);
			sourcesA[0]!.emit("live", JSON.stringify({ actorId: "agent1", turnId: "ta", liveSeq: 1, kind: "thinking", text: "A-only", ts: 1000 }));
			sourcesB[0]!.emit("live", JSON.stringify({ actorId: "agent1", turnId: "tb", liveSeq: 1, kind: "thinking", text: "B-only", ts: 1001 }));
			liveA.flushNow();
			liveB.flushNow();

			expect(liveA.getActorEvents("agent1").map((e) => e.text)).toEqual(["A-only"]);
			expect(liveB.getActorEvents("agent1").map((e) => e.text)).toEqual(["B-only"]);

			engineA.stop();
			engineB.stop();
		} finally {
			if (prevDocument === undefined) delete (globalThis as Record<string, unknown>).document;
			else Object.defineProperty(globalThis, "document", { configurable: true, value: prevDocument });
		}
	});

	it("ignores foreign-epoch leader events on a shared BroadcastChannel and opens independent SSE streams per epoch", async () => {
		const peers = new Set<{ listener: ((ev: { data: unknown }) => void) | null }>();
		const createChannel = () => {
			const peer: { listener: ((ev: { data: unknown }) => void) | null } = { listener: null };
			peers.add(peer);
			return {
				postMessage(data: unknown) {
					for (const other of peers) {
						if (other !== peer) other.listener?.({ data });
					}
				},
				addEventListener(_type: "message", fn: (ev: { data: unknown }) => void) { peer.listener = fn; },
				removeEventListener() { peer.listener = null; },
				close() { peers.delete(peer); peer.listener = null; },
			};
		};

		const storeA = new SyncStore(), liveA = new LiveLaneStore(), sourcesA: FakeEventSource[] = [];
		const engineA = new SyncEngine({
			store: storeA,
			live: liveA,
			channelName: "shared-cross-epoch-test",
			createChannel,
			fetchJson: async <T,>(path: string): Promise<T> => {
				if (path === "/api/bootstrap") return makeBootstrap("ep-A", 10) as T;
				return { epoch: "ep-A", minSeq: 1, seq: 10, hasMore: false, actions: [] } as T;
			},
			createEventSource: (url) => { const es = new FakeEventSource(url); sourcesA.push(es); return es; },
		});

		engineA.start();
		await vi.waitFor(() => expect(sourcesA).toHaveLength(1));
		sourcesA[0]!.onopen?.();
		sourcesA[0]!.emit("live", JSON.stringify({ actorId: "agent1", turnId: "ta", liveSeq: 1, kind: "thinking", text: "A-before", ts: 1000 }));
		liveA.flushNow();

		// Tab B joins on the SAME channel name, but its /api/bootstrap returns foreign epoch "ep-B"
		const storeB = new SyncStore(), liveB = new LiveLaneStore(), sourcesB: FakeEventSource[] = [];
		let bootCallsB = 0;
		const engineB = new SyncEngine({
			store: storeB,
			live: liveB,
			channelName: "shared-cross-epoch-test",
			createChannel,
			fetchJson: async <T,>(path: string): Promise<T> => {
				if (path === "/api/bootstrap") { bootCallsB += 1; return makeBootstrap("ep-B", 5) as T; }
				return { epoch: "ep-B", minSeq: 1, seq: 5, hasMore: false, actions: [] } as T;
			},
			createEventSource: (url) => { const es = new FakeEventSource(url); sourcesB.push(es); return es; },
		});

		engineB.start();
		await vi.waitFor(() => expect(sourcesB).toHaveLength(1));
		sourcesB[0]!.onopen?.();

		// Both leaders remain open on their own SSE streams with zero cross-contamination
		expect(sourcesA[0]!.closed).toBe(false);
		expect(sourcesB[0]!.closed).toBe(false);
		expect(bootCallsB).toBe(1);

		sourcesA[0]!.emit("live", JSON.stringify({ actorId: "agent1", turnId: "ta", liveSeq: 2, kind: "thinking", text: "A-after", ts: 1001 }));
		sourcesB[0]!.emit("live", JSON.stringify({ actorId: "agent1", turnId: "tb", liveSeq: 1, kind: "thinking", text: "B-text", ts: 1002 }));
		liveA.flushNow();
		liveB.flushNow();

		expect(liveA.getActorEvents("agent1").map((e) => e.text).join("")).toBe("A-beforeA-after");
		expect(liveB.getActorEvents("agent1").map((e) => e.text)).toEqual(["B-text"]);

		engineA.stop();
		engineB.stop();
	});

	it("triggers full snapshot resync on cursor regression (res.seq < prevSeq) and fans out reset to follower tabs", async () => {
		const peers = new Set<{ listener: ((ev: { data: unknown }) => void) | null }>();
		const createChannel = () => {
			const peer: { listener: ((ev: { data: unknown }) => void) | null } = { listener: null };
			peers.add(peer);
			return {
				postMessage(data: unknown) {
					for (const other of peers) {
						if (other !== peer) other.listener?.({ data });
					}
				},
				addEventListener(_type: "message", fn: (ev: { data: unknown }) => void) { peer.listener = fn; },
				removeEventListener() { peer.listener = null; },
				close() { peers.delete(peer); peer.listener = null; },
			};
		};

		let rolledBack = false;
		const makeFetch = () => async <T,>(path: string): Promise<T> => {
			if (path === "/api/bootstrap") {
				const boot = makeBootstrap("ep-same", rolledBack ? 10 : 100);
				boot.actors = [{ id: "agent1", name: "Leaf Root", kind: "root", status: rolledBack ? "idle" : "running", updatedAt: 1_700_000_000_000 }];
				return boot as T;
			}
			if (path.startsWith("/api/sync?")) {
				return { epoch: "ep-same", minSeq: 1, seq: rolledBack ? 10 : 100, hasMore: false, actions: [] } as T;
			}
			throw new Error(`Unexpected path: ${path}`);
		};

		const store1 = new SyncStore(), store2 = new SyncStore();
		const sources1: FakeEventSource[] = [];
		const leader = new SyncEngine({
			store: store1,
			channelName: "rollback-fanout-test",
			createChannel,
			fetchJson: makeFetch(),
			createEventSource: (url) => { const es = new FakeEventSource(url); sources1.push(es); return es; },
		});
		const follower = new SyncEngine({
			store: store2,
			channelName: "rollback-fanout-test",
			createChannel,
			fetchJson: makeFetch(),
			createEventSource: () => { throw new Error("Follower should not open SSE"); },
		});

		leader.start();
		await vi.waitFor(() => expect(sources1).toHaveLength(1));
		sources1[0]!.onopen?.();
		follower.start();
		await vi.waitFor(() => expect(store2.appliedSeq).toBe(100));
		expect(store1.actors.get("agent1")?.status).toBe("running");
		expect(store2.actors.get("agent1")?.status).toBe("running");

		// Simulate snapshot rollback: DB max seq regressed from 100 -> 10, actor is now idle
		rolledBack = true;
		const res = await leader.catchUpDelta();
		expect(res).toBe("reset");
		await vi.waitFor(() => expect(store1.appliedSeq).toBe(10));
		await vi.waitFor(() => expect(store2.appliedSeq).toBe(10));
		expect(store1.actors.get("agent1")?.status).toBe("idle");
		expect(store2.actors.get("agent1")?.status).toBe("idle");

		follower.stop();
		leader.stop();
	});

	it("marks consumed user receipts read on turn.zero_delivery_guard alerts without marking unrelated system notices read", () => {
		const store = new SyncStore();
		const t0 = 1_700_000_000_000;
		store.hydrate(
			makeBootstrap("ep-1", 10, [
				makeIssue(4616, {
					id: "I4616",
					state: "doing",
					latestReceipt: { replyId: "r-issue", deliveredAt: t0, wokenAt: t0 + 100, readerId: "agent1", readerName: "Leaf Agent" },
				}),
			]),
		);

		// 1. User sends a main-chat message and an issue-thread message
		store.applyBatch([
			{
				seq: 11,
				op: "upsert",
				entityType: "message",
				entityId: "inbox:1",
				payload: {
					id: "inbox:1",
					threadId: "main",
					issueId: null,
					senderId: "user",
					senderName: "Owner",
					role: "user",
					text: "你好",
					createdAt: t0,
					receipt: { replyId: "r-main", deliveredAt: t0, wokenAt: t0 + 100, readerId: "agent1", readerName: "Leaf Agent" },
				},
			},
			{
				seq: 12,
				op: "upsert",
				entityType: "message",
				entityId: "inbox:2",
				payload: {
					id: "inbox:2",
					threadId: "I4616",
					issueId: "I4616",
					senderId: "user",
					senderName: "Owner",
					role: "user",
					text: "跟进 I4616",
					createdAt: t0,
					receipt: { replyId: "r-issue", deliveredAt: t0, wokenAt: t0 + 100, readerId: "agent1", readerName: "Leaf Agent" },
				},
			},
		]);

		// 2. Unrelated system notice (e.g. cooldown / hook) must NOT mark user messages read
		store.applyAction({
			seq: 13,
			op: "upsert",
			entityType: "message",
			entityId: "inbox:3",
			payload: {
				id: "inbox:3",
				threadId: "main",
				issueId: null,
				senderId: "alert",
				senderName: "System",
				role: "system",
				kind: "alert",
				text: "WARN: Runtime cooldown",
				createdAt: t0 + 500,
				meta: { kind: "alert", event: "runner.rate_limit.all_slots_cooldown" },
			},
		});
		expect(store.messages.get("inbox:1")?.receipt?.readAt).toBeUndefined();

		// 3. turn.zero_delivery_guard alert arrives on main chat -> marks inbox:1 read without touching I4616 or unreadRepliesCount
		store.applyAction({
			seq: 14,
			op: "upsert",
			entityType: "message",
			entityId: "inbox:4",
			payload: {
				id: "inbox:4",
				threadId: "main",
				issueId: null,
				senderId: "alert",
				senderName: "System",
				role: "system",
				kind: "alert",
				text: "本轮处理已结束，但回复未能正常发出。",
				createdAt: t0 + 1_000,
				meta: { kind: "alert", event: "turn.zero_delivery_guard" },
			},
		});
		expect(store.messages.get("inbox:1")?.receipt?.readAt).toBe(t0 + 1_000);
		expect(store.messages.get("inbox:1")?.receipt?.wokenAt).toBe(t0 + 100);
		expect(store.messages.get("inbox:2")?.receipt?.readAt).toBeUndefined();

		// 4. turn.zero_delivery_guard on I4616 marks inbox:2 and updates issue latestReceipt
		store.applyAction({
			seq: 15,
			op: "upsert",
			entityType: "message",
			entityId: "inbox:5",
			payload: {
				id: "inbox:5",
				threadId: "I4616",
				issueId: "I4616",
				senderId: "alert",
				senderName: "System",
				role: "system",
				kind: "alert",
				text: "本轮处理已结束，但回复未能正常发出。",
				createdAt: t0 + 1_500,
				meta: { kind: "alert", event: "turn.zero_delivery_guard" },
			},
		});
		expect(store.messages.get("inbox:2")?.receipt?.readAt).toBe(t0 + 1_500);
		expect(store.getIssueById("I4616")?.latestReceipt?.readAt).toBe(t0 + 1_500);
	});

	it("marks woken user receipts read when actor settles cleanly from running to idle, while leaving unwoken or queued turns unread", () => {
		const store = new SyncStore();
		const t0 = 1_700_000_000_000;
		store.hydrate(makeBootstrap("ep-1", 10));

		// User message arrives while root is idle
		store.applyAction({
			seq: 11,
			op: "upsert",
			entityType: "message",
			entityId: "inbox:1",
			payload: {
				id: "inbox:1",
				threadId: "main",
				issueId: null,
				senderId: "user",
				senderName: "Owner",
				role: "user",
				text: "第一句",
				createdAt: t0,
				receipt: { replyId: "r1", deliveredAt: t0, readerId: "agent1", readerName: "Leaf Agent" },
			},
		});

		// Root transitions idle -> running -> sets wokenAt
		store.applyAction({
			seq: 12,
			op: "upsert",
			entityType: "actor",
			entityId: "agent1",
			payload: { id: "agent1", name: "Leaf Root", kind: "root", status: "running", updatedAt: t0 + 200, runtimeState: null },
		});
		expect(store.messages.get("inbox:1")?.receipt?.wokenAt).toBe(t0 + 200);
		expect(store.messages.get("inbox:1")?.receipt?.readAt).toBeUndefined();

		// A mid-turn steering message arrives after wake (no wokenAt)
		store.applyAction({
			seq: 13,
			op: "upsert",
			entityType: "message",
			entityId: "inbox:2",
			payload: {
				id: "inbox:2",
				threadId: "main",
				issueId: null,
				senderId: "user",
				senderName: "Owner",
				role: "user",
				text: "补充一句",
				createdAt: t0 + 400,
				receipt: { replyId: "r2", deliveredAt: t0 + 400, readerId: "agent1", readerName: "Leaf Agent" },
			},
		});

		// If actor transitions running -> idle WITH queued runtimeState, neither message is marked read
		store.applyAction({
			seq: 14,
			op: "upsert",
			entityType: "actor",
			entityId: "agent1",
			payload: {
				id: "agent1",
				name: "Leaf Root",
				kind: "root",
				status: "idle",
				updatedAt: t0 + 600,
				runtimeState: { kind: "queued", pendingInboxCount: 1, updatedAt: t0 + 600 },
			},
		});
		expect(store.messages.get("inbox:1")?.receipt?.readAt).toBeUndefined();
		expect(store.messages.get("inbox:2")?.receipt?.readAt).toBeUndefined();

		// Next turn wakes inbox:2 and then settles cleanly to idle (runtimeState: null) -> both woken messages become read
		store.applyAction({
			seq: 15,
			op: "upsert",
			entityType: "actor",
			entityId: "agent1",
			payload: { id: "agent1", name: "Leaf Root", kind: "root", status: "running", updatedAt: t0 + 800, runtimeState: null },
		});
		expect(store.messages.get("inbox:2")?.receipt?.wokenAt).toBe(t0 + 800);

		store.applyAction({
			seq: 16,
			op: "upsert",
			entityType: "actor",
			entityId: "agent1",
			payload: { id: "agent1", name: "Leaf Root", kind: "root", status: "idle", updatedAt: t0 + 1_200, runtimeState: null },
		});
		expect(store.messages.get("inbox:1")?.receipt?.readAt).toBe(t0 + 1_200);
		expect(store.messages.get("inbox:2")?.receipt?.readAt).toBe(t0 + 1_200);
	});

	it("normalizes lowercase issueId and threadId into the canonical uppercase issue bucket", () => {
		const store = new SyncStore();
		store.hydrate(makeBootstrap("ep-case", 10, [makeIssue(42)]));
		store.applyAction({
			seq: 11,
			op: "upsert",
			entityType: "message",
			entityId: "inbox:99",
			payload: {
				id: "inbox:99",
				seq: 1_000_000_099,
				threadId: "issue:i42",
				issueId: "i42",
				senderId: "agent1",
				senderName: "Assistant",
				role: "assistant",
				text: "Canonical bucket check",
				createdAt: 1_700_000_000_000,
			},
		});
		const items = store.getThreadMessages("issue:I42");
		expect(items).toHaveLength(1);
		expect(items[0]?.issueId).toBe("I42");
		expect(items[0]?.threadId).toBe("issue:I42");
	});

	it("retries gap catch-up once when joining a stale in-flight catchUpDelta for both SSE and follower tabs", async () => {
		const store = new SyncStore();
		const sources: FakeEventSource[] = [];
		let releaseStale!: () => void;
		const staleGate = new Promise<void>((r) => { releaseStale = r; });
		let syncCalls = 0;

		const engine = new SyncEngine({
			store,
			createChannel: () => null,
			createEventSource: (url) => {
				const es = new FakeEventSource(url);
				sources.push(es);
				return es;
			},
			fetchJson: async <T,>(path: string): Promise<T> => {
				if (path === "/api/bootstrap") {
					return makeBootstrap("ep-gap-join", 10, [makeIssue(7)]) as T;
				}
				if (path.startsWith("/api/sync?")) {
					syncCalls += 1;
					if (syncCalls === 1) {
						await staleGate;
						return { epoch: "ep-gap-join", seq: 10, minSeq: 1, hasMore: false, actions: [] } as T;
					}
					return {
						epoch: "ep-gap-join",
						seq: 12,
						minSeq: 1,
						hasMore: false,
						actions: [
							{
								seq: 11,
								op: "upsert",
								entityType: "message",
								entityId: "inbox:55",
								payload: {
									id: "inbox:55",
									seq: 1_000_000_055,
									threadId: "issue:I7",
									issueId: "I7",
									senderId: "agent1",
									senderName: "Assistant",
									role: "assistant",
									text: "Recovered after stale join",
									createdAt: 1_700_000_001_000,
								},
							},
							{
								seq: 12,
								op: "upsert",
								entityType: "issue",
								entityId: "I7",
								payload: { ...makeIssue(7), updatedAt: 1_700_000_001_000, latestUnreadSeq: 55 },
							},
						],
					} as T;
				}
				throw new Error(`Unexpected path: ${path}`);
			},
		});

		engine.start();
		await vi.waitFor(() => expect(sources.length).toBe(1));
		sources[0]!.onopen?.();

		// Start a stale catchUpDelta before seq=11,12 arrive
		const preflight = engine.catchUpDelta();
		// SSE gap (seq=12 > appliedSeq=10+1) joins preflight
		sources[0]!.emit("sync", JSON.stringify({
			seq: 12,
			op: "upsert",
			entityType: "issue",
			entityId: "I7",
			payload: { ...makeIssue(7), updatedAt: 1_700_000_001_000, latestUnreadSeq: 55 },
		}));
		releaseStale();
		await preflight;

		await vi.waitFor(() => expect(store.appliedSeq).toBe(12));
		expect(syncCalls).toBe(2);
		expect(sources).toHaveLength(1);
		expect(sources[0]!.closed).toBe(false);
		expect(store.getThreadMessages("issue:I7").map((m) => m.id)).toEqual(["inbox:55"]);
		engine.stop();
	});
});
