// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	ApiError,
	type BootstrapResponse,
	type SyncResponse,
	type WireActor,
	type WireIssueSummary,
	type WireMessage,
} from "../../src/core/protocol/types.ts";
import { parseLiveTurns } from "../../src/core/state/turn-trace.ts";
import { ColdCache } from "../../src/data/cold-cache.ts";
import { useRecentDoneIssues } from "../../src/data/issue-feeds.ts";
import { LiveLaneStore } from "../../src/data/live-lane.ts";
import { SyncEngine } from "../../src/data/sync-engine.ts";
import { SyncStore, useIssueById } from "../../src/data/sync-store.ts";
import {
	FakeEventSource,
	makeBootstrap as makeBootstrapBase,
	makeIssue as makeIssueBase,
} from "../helpers/fixtures.ts";

function makeIssue(id: string, overrides: Partial<WireIssueSummary> = {}): WireIssueSummary {
	return makeIssueBase({
		id,
		title: `Issue ${id}`,
		state: "todo",
		status: "todo",
		updatedAt: 1_700_000_000_000,
		...overrides,
	});
}

function makeActor(id: string, overrides: Partial<WireActor> = {}): WireActor {
	return {
		id,
		name: `Actor ${id}`,
		kind: "worker",
		status: "idle",
		updatedAt: 1_700_000_000_000,
		...overrides,
	};
}

function makeBootstrap(overrides: Partial<BootstrapResponse> = {}): BootstrapResponse {
	return makeBootstrapBase({
		epoch: "ep-1",
		serverTime: 1_700_000_000_000,
		build: "vnext-test",
		actors: [makeActor("root", { name: "Leaf Root", kind: "root" })],
		...overrides,
	});
}

describe("P0-2 & P2-3: SyncEngine SSE gap recovery, filtered-empty pages, and abort handling", () => {
	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	it("P0-2: re-runs catchUpDelta() when higher-seq SSE actions arrive while catch-up is in flight", async () => {
		const store = new SyncStore();
		const sources: FakeEventSource[] = [];
		const syncSinceCalls: number[] = [];
		let releaseFirstSync!: () => void;
		const firstSyncGate = new Promise<void>((r) => {
			releaseFirstSync = r;
		});

		const engine = new SyncEngine({
			store,
			fetchJson: async <T,>(path: string): Promise<T> => {
				if (path === "/api/bootstrap") {
					return makeBootstrap({ epoch: "ep-gap", seq: 10 }) as T;
				}
				if (path.startsWith("/api/sync?")) {
					const since = Number(new URL(path, "http://x").searchParams.get("since"));
					syncSinceCalls.push(since);
					if (since === 10) {
						await firstSyncGate;
						const res: SyncResponse = {
							epoch: "ep-gap",
							minSeq: 1,
							seq: 13,
							hasMore: false,
							actions: [
								{ seq: 11, op: "upsert", entityType: "issue", entityId: "I11", payload: makeIssue("I11") },
								{ seq: 12, op: "upsert", entityType: "issue", entityId: "I12", payload: makeIssue("I12") },
								{ seq: 13, op: "upsert", entityType: "issue", entityId: "I13", payload: makeIssue("I13") },
							],
						};
						return res as T;
					}
					if (since === 13) {
						const res: SyncResponse = {
							epoch: "ep-gap",
							minSeq: 1,
							seq: 15,
							hasMore: false,
							actions: [
								{ seq: 14, op: "upsert", entityType: "issue", entityId: "I14", payload: makeIssue("I14") },
								{ seq: 15, op: "upsert", entityType: "issue", entityId: "I15", payload: makeIssue("I15") },
							],
						};
						return res as T;
					}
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
		await vi.waitFor(() => expect(sources).toHaveLength(1));
		sources[0]!.onopen?.();

		// Trigger gap at seq 13
		sources[0]!.emit(
			"sync",
			JSON.stringify({ seq: 13, op: "upsert", entityType: "issue", entityId: "I13", payload: makeIssue("I13") }),
		);
		await vi.waitFor(() => expect(syncSinceCalls).toEqual([10]));

		// While catchUpDelta(since=10) is in flight, seq 14 & 15 arrive over SSE
		sources[0]!.emit(
			"sync_batch",
			JSON.stringify([
				{ seq: 14, op: "upsert", entityType: "issue", entityId: "I14", payload: makeIssue("I14") },
				{ seq: 15, op: "upsert", entityType: "issue", entityId: "I15", payload: makeIssue("I15") },
			]),
		);

		releaseFirstSync();
		await vi.waitFor(() => expect(store.appliedSeq).toBe(15));
		expect(syncSinceCalls).toEqual([10, 13]);
		expect(["I11", "I12", "I13", "I14", "I15"].every((id) => store.issues.has(id))).toBe(true);
		engine.stop();
	});

	it("P0-2: closes SSE stream and schedules reconnect when SSE-triggered catchUpDelta() returns error", async () => {
		const store = new SyncStore();
		const sources: FakeEventSource[] = [];
		let syncCalls = 0;

		const engine = new SyncEngine({
			store,
			baseBackoffMs: 5,
			maxBackoffMs: 20,
			fetchJson: async <T,>(path: string): Promise<T> => {
				if (path === "/api/bootstrap") {
					return makeBootstrap({ epoch: "ep-err", seq: 10 }) as T;
				}
				if (path.startsWith("/api/sync?")) {
					syncCalls += 1;
					if (syncCalls === 1) throw new Error("transient network error");
					return {
						epoch: "ep-err",
						minSeq: 1,
						seq: 12,
						hasMore: false,
						actions: [
							{ seq: 11, op: "upsert", entityType: "issue", entityId: "I11", payload: makeIssue("I11") },
							{ seq: 12, op: "upsert", entityType: "issue", entityId: "I12", payload: makeIssue("I12") },
						],
					} as T;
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
		await vi.waitFor(() => expect(sources).toHaveLength(1));
		sources[0]!.onopen?.();
		expect(store.getConnectionStatus()).toBe("open");

		// Emit gap frame -> catchUpDelta fails -> must close stream & transition out of "open"
		sources[0]!.emit(
			"sync",
			JSON.stringify({ seq: 12, op: "upsert", entityType: "issue", entityId: "I12", payload: makeIssue("I12") }),
		);

		await vi.waitFor(() => expect(sources[0]!.closed).toBe(true));
		// Reconnect timer fires, catches up to seq 12, and opens a fresh stream
		await vi.waitFor(() => expect(sources).toHaveLength(2));
		expect(store.appliedSeq).toBe(12);
		expect(store.issues.has("I11")).toBe(true);
		expect(store.issues.has("I12")).toBe(true);
		engine.stop();
	});

	it("P0-2: advances appliedSeq on filtered-empty /api/sync pages so pagination never stalls", async () => {
		const store = new SyncStore();
		const sinceCalls: number[] = [];

		const engine = new SyncEngine({
			store,
			fetchJson: async <T,>(path: string): Promise<T> => {
				if (path.startsWith("/api/sync?")) {
					const since = Number(new URL(path, "http://x").searchParams.get("since"));
					sinceCalls.push(since);
					if (since === 10) {
						// All actions in 11..510 were filtered out (e.g. canary)
						return { epoch: "ep-filter", minSeq: 1, seq: 510, hasMore: true, actions: [] } as T;
					}
					if (since === 510) {
						return {
							epoch: "ep-filter",
							minSeq: 1,
							seq: 512,
							hasMore: false,
							actions: [
								{ seq: 511, op: "upsert", entityType: "issue", entityId: "I511", payload: makeIssue("I511") },
								{ seq: 512, op: "upsert", entityType: "issue", entityId: "I512", payload: makeIssue("I512") },
							],
						} as T;
					}
				}
				throw new Error(`Unexpected path: ${path}`);
			},
		});

		store.hydrate(makeBootstrap({ epoch: "ep-filter", seq: 10 }));
		const res = await engine.catchUpDelta();
		expect(res).toBe("ok");
		expect(sinceCalls).toEqual([10, 510]);
		expect(store.appliedSeq).toBe(512);
		expect(store.issues.has("I511")).toBe(true);
		expect(store.issues.has("I512")).toBe(true);
	});

	it(
		"P2-3: catchUpDelta() returns aborted on AbortSignal, scheduleReconnect ignores aborted, and " +
			"openStream clears pending reconnect timer",
		async () => {
		vi.useFakeTimers();
		const store = new SyncStore();
		const sources: FakeEventSource[] = [];
		let syncAbortSeen = false;
		let syncCalls = 0;

		const engine = new SyncEngine({
			store,
			baseBackoffMs: 100,
			maxBackoffMs: 1000,
			fetchJson: async <T,>(path: string, signal?: AbortSignal): Promise<T> => {
				if (path === "/api/bootstrap") {
					return makeBootstrap({ epoch: "ep-abort", seq: 10 }) as T;
				}
				if (path.startsWith("/api/sync?")) {
					syncCalls += 1;
					return new Promise<T>((_resolve, reject) => {
						signal?.addEventListener(
							"abort",
							() => {
								syncAbortSeen = true;
								const err = new Error("Aborted");
								err.name = "AbortError";
								reject(err);
							},
							{ once: true },
						);
					});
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
		await vi.waitFor(() => expect(sources).toHaveLength(1));
		sources[0]!.onopen?.();

		// Trigger reconnect timer via stream error
		sources[0]!.onerror?.();
		expect(store.getConnectionStatus()).toBe("reconnecting");

		// Before reconnect timer fires, resync() opens a new stream -> openStream() clears old reconnect timer
		const resyncPromise = engine.resync();
		await resyncPromise;
		expect(sources).toHaveLength(2);
		sources[1]!.onopen?.();
		expect(store.getConnectionStatus()).toBe("open");

		// Advancing timers past original backoff must NOT trigger a stale /api/sync call
		await vi.advanceTimersByTimeAsync(500);
		expect(syncCalls).toBe(0);
		expect(sources).toHaveLength(2);

		// Now verify catchUpDelta() returns "aborted" when stop() aborts its controller
		const pendingCatchUp = engine.catchUpDelta();
		engine.stop();
		const catchUpResult = await pendingCatchUp;
		expect(syncAbortSeen).toBe(true);
		expect(catchUpResult).toBe("aborted");
		expect(store.getConnectionStatus()).toBe("idle");
	});
});

describe("P1-10: auth expiry & epoch reset clear ColdCache, reset stores, and preserve reason", () => {
	it(
		"clears ColdCache, resets SyncStore + LiveLane, preserves auth reason across follow-up " +
			"onAuthChange(false), and clears ColdCache on reset/410",
		async () => {
		const store = new SyncStore();
		const lane = new LiveLaneStore();
		const cache = new ColdCache();
		const sources: FakeEventSource[] = [];
		let bootstrapCount = 0;

		const engine = new SyncEngine({
			store,
			live: lane,
			cache,
			fetchJson: async <T,>(path: string): Promise<T> => {
				if (path === "/api/bootstrap") {
					bootstrapCount += 1;
					return makeBootstrap({
						epoch: `ep-${bootstrapCount}`,
						seq: bootstrapCount * 10,
						openIssues: [makeIssue(`I${bootstrapCount}`)],
					}) as T;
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
		await vi.waitFor(() => expect(sources).toHaveLength(1));
		sources[0]!.onopen?.();

		cache.set("issue:I1", { id: "I1", body: "cached-1" });
		lane.push({ actorId: "root", turnId: "t1", kind: "token", text: "live", ts: 1000 });
		lane.flushNow();
		expect(cache.size).toBe(1);
		expect(store.issues.has("I1")).toBe(true);
		expect(lane.getActorEvents("root")).toHaveLength(1);

		// 1. Auth expiry with reason -> clears cache, resets store & liveLane, preserves reason
		engine.onAuthChange(false, "Session expired");
		expect(cache.size).toBe(0);
		expect(store.issues.size).toBe(0);
		expect(store.appliedSeq).toBe(0);
		expect(lane.getActorEvents("root")).toHaveLength(0);
		expect(store.getAuthState()).toEqual({ authenticated: false, checked: true, reason: "Session expired" });

		// Follow-up App.tsx effect calling onAuthChange(false) without reason must NOT clobber reason
		engine.onAuthChange(false);
		expect(store.getAuthState()).toEqual({ authenticated: false, checked: true, reason: "Session expired" });

		// Re-authenticate -> fresh bootstrap
		engine.onAuthChange(true);
		await vi.waitFor(() => expect(sources).toHaveLength(2));
		expect(store.getAuthState()).toEqual({ authenticated: true, checked: true });

		// 2. event: reset clears ColdCache
		cache.set("issue:I2", { id: "I2", body: "cached-2" });
		expect(cache.size).toBe(1);
		sources[1]!.emit("reset", JSON.stringify({ epoch: "ep-3", minSeq: 20 }));
		expect(cache.size).toBe(0);
		await vi.waitFor(() => expect(sources).toHaveLength(3));

		// 3. HTTP 410 resetAndResync clears ColdCache
		cache.set("issue:I3", { id: "I3", body: "cached-3" });
		expect(cache.size).toBe(1);
		const res = await engine.catchUpDelta();
		expect(res).toBe("reset");
		expect(cache.size).toBe(0);

		engine.stop();
	});
});

describe("P0-3, P1-13, P2-1, P2-4: SyncStore entity notifications, hydrateGen, actor rollback, optimistic preservation",
	() => {
	let container: HTMLDivElement;
	let root: Root;

	beforeEach(() => {
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(() => {
		act(() => root.unmount());
		container.remove();
	});

	it("P0-3: notifies entityListeners on hydrate() and reset() so useIssueById updates on cold deep-link & resync",
		() => {
		const store = new SyncStore();
		const seen: Array<string | undefined> = [];

		function Probe() {
			const issue = useIssueById("I42", store);
			seen.push(issue?.title);
			return React.createElement("div", null, issue?.title ?? "missing");
		}

		act(() => root.render(React.createElement(Probe)));
		expect(container.textContent).toBe("missing");

		act(() => {
			store.hydrate(makeBootstrap({ openIssues: [makeIssue("I42", { title: "Deep-linked issue" })] }));
		});
		expect(container.textContent).toBe("Deep-linked issue");

		act(() => {
			store.reset();
		});
		expect(container.textContent).toBe("missing");
		expect(seen).toEqual([undefined, "Deep-linked issue", undefined]);
	});

	it("P1-13: loadOlderMessages() aborts stale writes across reset/re-hydrate even when epoch is unchanged", async () => {
		const store = new SyncStore();
		store.hydrate(
			makeBootstrap({
				epoch: "same-epoch",
				seq: 50, hasOlderMessages: true,
				recentMessages: [
					{ id: "m-50", seq: 50, threadId: "main", role: "user", text: "latest", createdAt: 5000 },
				],
			}),
		);

		let resolveFeed!: (res: Response) => void;
		const fetchImpl = vi.fn(
			() =>
				new Promise<Response>((resolve) => {
					resolveFeed = resolve;
				}),
		) as unknown as typeof fetch;

		const loadPromise = store.loadOlderMessages({ limit: 20, fetchImpl });

		// Reset & re-hydrate with the EXACT SAME epoch while /api/feed is in flight
		store.reset();
		store.hydrate(
			makeBootstrap({
				epoch: "same-epoch",
				seq: 60,
				recentMessages: [
					{ id: "m-60", seq: 60, threadId: "main", role: "assistant", text: "fresh", createdAt: 6000 },
				],
			}),
		);

		resolveFeed(
			new Response(
				JSON.stringify({
					feed: [{ kind: "user", seq: 10, at: 1000, text: "stale older", ref: "m-10", from: "user" }],
					more: true,
				}),
				{ status: 200, headers: { "content-type": "application/json" } },
			),
		);

		const result = await loadPromise;
		expect(result.added).toBe(0);
		expect(store.messages.has("m-10")).toBe(false);
		expect(store.messages.has("m-60")).toBe(true);
	});

	it(
		"P2-1: patchActorNameOptimistic rollback only reverts when name still matches optimistic value " +
			"and never resurrects deleted actors",
		() => {
		const store = new SyncStore();
		store.hydrate(
			makeBootstrap({
				seq: 10,
				actors: [
					makeActor("w1", { name: "Alpha", status: "idle" }),
					makeActor("w2", { name: "Beta", status: "idle" }),
					makeActor("w3", { name: "Gamma", status: "idle" }),
				],
			}),
		);

		// Case 1: Normal rollback preserves concurrent non-name SSE updates (status -> running)
		const rb1 = store.patchActorNameOptimistic("w1", "Alpha-New")!;
		expect(store.actors.get("w1")?.name).toBe("Alpha-New");
		store.applyAction({
			seq: 11,
			op: "upsert",
			entityType: "actor",
			entityId: "w1",
			payload: makeActor("w1", { name: "Alpha-New", status: "running", updatedAt: 2000 }),
		});
		rb1();
		expect(store.actors.get("w1")?.name).toBe("Alpha");
		expect(store.actors.get("w1")?.status).toBe("running");

		// Case 2: Concurrent SSE rename to different name is NOT clobbered by stale rollback
		const rb2 = store.patchActorNameOptimistic("w2", "Beta-New")!;
		store.applyAction({
			seq: 12,
			op: "upsert",
			entityType: "actor",
			entityId: "w2",
			payload: makeActor("w2", { name: "Beta-Server", status: "idle", updatedAt: 2001 }),
		});
		rb2();
		expect(store.actors.get("w2")?.name).toBe("Beta-Server");

		// Case 3: Deleted actor is NOT resurrected by rollback
		const rb3 = store.patchActorNameOptimistic("w3", "Gamma-New")!;
		store.applyAction({ seq: 13, op: "delete", entityType: "actor", entityId: "w3" });
		expect(store.actors.has("w3")).toBe(false);
		rb3();
		expect(store.actors.has("w3")).toBe(false);
	});

	it(
		"P2-4: hydrate() preserves still-pending optimistic messages unless clientMutationId is " +
			"already in bootstrap.recentMessages",
		() => {
		const store = new SyncStore();
		store.hydrate(makeBootstrap({ seq: 10 }));

		const pendingMsg: WireMessage = {
			id: "opt:cmid-undo",
			threadId: "main",
			role: "user",
			text: "Still inside 3s undo window",
			createdAt: 2000,
		};
		const alreadyPersistedMsg: WireMessage = {
			id: "opt:cmid-done",
			threadId: "main",
			role: "user",
			text: "Already reached server",
			createdAt: 2001,
		};
		store.addOptimisticMessage("cmid-undo", pendingMsg);
		store.addOptimisticMessage("cmid-done", alreadyPersistedMsg);
		expect(store.getPendingMutationCount()).toBe(2);

		// Re-hydrate: bootstrap contains cmid-done (with real id), does NOT contain cmid-undo
		store.hydrate(
			makeBootstrap({
				seq: 12,
				recentMessages: [
					{
						id: "inbox:99",
						seq: 12,
						threadId: "main",
						role: "user",
						text: "Already reached server",
						createdAt: 2001,
						clientMutationId: "cmid-done",
					},
				],
			}),
		);

		expect(store.messages.has("opt:cmid-undo")).toBe(true);
		expect(store.messages.has("opt:cmid-done")).toBe(false);
		expect(store.messages.has("inbox:99")).toBe(true);
		expect(store.getPendingMutationCount()).toBe(1);

		// Later SSE echo for cmid-undo still reconciles cleanly without duplicate
		store.applyAction({
			seq: 13,
			op: "upsert",
			entityType: "message",
			entityId: "inbox:100",
			clientMutationId: "cmid-undo",
			payload: {
				id: "inbox:100",
				seq: 13,
				threadId: "main",
				role: "user",
				text: "Still inside 3s undo window",
				createdAt: 2002,
				clientMutationId: "cmid-undo",
			},
		});
		expect(store.messages.has("opt:cmid-undo")).toBe(false);
		expect(store.messages.has("inbox:100")).toBe(true);
		expect(store.getPendingMutationCount()).toBe(0);
	});
});

describe("P1-12: ColdCache version/path/bypass-aware in-flight coalescing and no blind version adoption", () => {
	it("never coalesces in-flight requests when bypassCache, revalidate, version, or path differ", async () => {
		const cache = new ColdCache();
		const resolvers: Array<(res: Response) => void> = [];
		const fetchImpl = vi.fn(
			(_url: RequestInfo | URL) =>
				new Promise<Response>((resolve) => {
					resolvers.push(resolve);
				}),
		) as unknown as typeof fetch;

		const p1 = cache.fetchJson<{ rev: number }>("k1", "/api/items?a=1", { version: "v1", fetchImpl });
		// Identical { key, path, version } DOES coalesce
		const p1Same = cache.fetchJson<{ rev: number }>("k1", "/api/items?a=1", { version: "v1", fetchImpl });
		expect(fetchImpl).toHaveBeenCalledTimes(1);

		// Different version -> MUST NOT coalesce
		const p2 = cache.fetchJson<{ rev: number }>("k1", "/api/items?a=1", { version: "v2", fetchImpl });
		expect(fetchImpl).toHaveBeenCalledTimes(2);

		// Different path -> MUST NOT coalesce
		const p3 = cache.fetchJson<{ rev: number }>("k1", "/api/items?a=2", { version: "v2", fetchImpl });
		expect(fetchImpl).toHaveBeenCalledTimes(3);

		// bypassCache: true -> MUST NOT coalesce
		const p4 = cache.fetchJson<{ rev: number }>("k1", "/api/items?a=2", { version: "v2", bypassCache: true, fetchImpl });
		expect(fetchImpl).toHaveBeenCalledTimes(4);

		// revalidate: true -> MUST NOT coalesce
		const p5 = cache.fetchJson<{ rev: number }>("k1", "/api/items?a=2", { version: "v2", revalidate: true, fetchImpl });
		expect(fetchImpl).toHaveBeenCalledTimes(5);

		resolvers.forEach((resolve, idx) => {
			resolve(
				new Response(JSON.stringify({ rev: idx + 1 }), {
					status: 200,
					headers: { "content-type": "application/json" },
				}),
			);
		});

		await expect(p1).resolves.toEqual({ rev: 1 });
		await expect(p1Same).resolves.toEqual({ rev: 1 });
		await expect(p2).resolves.toEqual({ rev: 2 });
		await expect(p3).resolves.toEqual({ rev: 3 });
		await expect(p4).resolves.toEqual({ rev: 4 });
		await expect(p5).resolves.toEqual({ rev: 5 });
		// Only the latest flight (rev 5) is allowed to populate the cache
		expect(cache.peek<{ rev: number }>("k1")).toEqual({ rev: 5 });
	});

	it("refetches stale unversioned entry instead of blindly stamping caller version when server returns 200",
		async () => {
		const cache = new ColdCache();
		let calls = 0;
		const seenHeaders: Array<string | undefined> = [];
		const fetchImpl = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
			calls += 1;
			seenHeaders.push((init?.headers as Record<string, string> | undefined)?.["if-none-match"]);
			return new Response(JSON.stringify({ id: "I77", body: calls === 1 ? "stale-v1" : "fresh-v2" }), {
				status: 200,
				headers: { "content-type": "application/json", etag: calls === 1 ? '"e1"' : '"e2"' },
			});
		}) as unknown as typeof fetch;

		// Unversioned prefetch
		await cache.fetchJson("issue:I77", "/api/issues/I77", { fetchImpl });
		expect(calls).toBe(1);

		// Caller with version must NOT blindly reuse stale-v1 within 30s
		expect(cache.invalidateIfStale("issue:I77", "v2")).toBe(true);
		const fresh = await cache.fetchJson<{ id: string; body: string }>("issue:I77", "/api/issues/I77", {
			version: "v2",
			fetchImpl,
		});
		expect(calls).toBe(2);
		expect(seenHeaders).toEqual([undefined, '"e1"']);
		expect(fresh.body).toBe("fresh-v2");
	});
});

describe("P1-14: useRecentDoneIssues excludes reopened/cancelled live issues", () => {
	let container: HTMLDivElement;
	let root: Root;

	beforeEach(() => {
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(() => {
		act(() => root.unmount());
		container.remove();
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
	});

	it("removes archived done issues from useRecentDoneIssues when reopened or cancelled in SyncStore", async () => {
		const store = new SyncStore();
		const cache = new ColdCache();
		cache.set("board:done", {
			issues: [
				{ id: "I10", title: "Done then reopened", status: "done", state: "done", updatedAt: 5000 },
				{ id: "I11", title: "Done then cancelled", status: "done", state: "done", updatedAt: 4000 },
				{ id: "I12", title: "Still done", status: "done", state: "done", updatedAt: 3000 },
			],
		});
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => new Response(JSON.stringify({ issues: [] }), { status: 200 })),
		);

		let seen: readonly WireIssueSummary[] = [];
		function Probe() {
			seen = useRecentDoneIssues(store, cache, 30);
			return null;
		}

		act(() => root.render(React.createElement(Probe)));
		expect(seen.map((i) => i.id)).toEqual(["I10", "I11", "I12"]);

		// Reopen I10 and cancel I11 live in SyncStore
		act(() => {
			store.applyBatch([
				{ seq: 1, op: "upsert", entityType: "issue", entityId: "I10", payload: makeIssue("I10", {
					state: "todo", status: "todo", updatedAt: 6000 }) },
				{ seq: 2, op: "upsert", entityType: "issue", entityId: "I11", payload: makeIssue("I11", {
					state: "cancelled", status: "cancelled", updatedAt: 6001 }) },
			]);
		});

		expect(seen.map((i) => i.id)).toEqual(["I12"]);
	});
});

describe("P2-2: LiveLaneStore terminal status preservation", () => {
	it("P2-2: never splices openStart when incoming live event is an inactive terminal status", () => {
		const lane = new LiveLaneStore();
		lane.push({ actorId: "a1", turnId: "t1", liveSeq: 1, kind: "thinking", text: "Planning", ts: 1000 });
		lane.push({ actorId: "a1", turnId: "t1", liveSeq: 2, kind: "token", text: "Answer", ts: 1100 });
		// Terminal status arrives with liveSeq: 1 (e.g. after gateway activeLiveTurns eviction)
		lane.push({ actorId: "a1", turnId: "t1", liveSeq: 1, kind: "status", text: "idle", ts: 1200 });
		lane.flushNow();

		const events1 = lane.getActorEvents("a1");
		expect(events1.map((e) => e.kind)).toEqual(["thinking", "token", "status"]);
		const parsed = parseLiveTurns(events1);
		expect(parsed.liveTurn).toBeNull();
		expect(parsed.completedTurns).toHaveLength(1);
		expect(parsed.completedTurns[0]!.steps).toHaveLength(1);
		expect(parsed.completedTurns[0]!.steps[0]!.text).toBe("Planning");

		// Unsequenced reconnect + terminal status also preserves open turn events
		lane.push({ actorId: "a2", turnId: "t2", kind: "thinking", text: "Working", ts: 2000 });
		lane.push({ actorId: "a2", turnId: "t2", kind: "token", text: "Done", ts: 2100 });
		lane.onStreamReconnect();
		lane.push({ actorId: "a2", turnId: "t2", kind: "status", text: "completed", ts: 2200 });
		lane.flushNow();

		const events2 = lane.getActorEvents("a2");
		expect(events2.map((e) => e.kind)).toEqual(["thinking", "token", "status"]);
		const parsed2 = parseLiveTurns(events2);
		expect(parsed2.liveTurn).toBeNull();
		expect(parsed2.completedTurns).toHaveLength(1);
		expect(parsed2.completedTurns[0]!.steps[0]!.text).toBe("Working");
	});
});
