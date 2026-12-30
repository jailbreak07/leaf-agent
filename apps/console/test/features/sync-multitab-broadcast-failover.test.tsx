// @vitest-environment jsdom
import http from "node:http";
import type { AddressInfo } from "node:net";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BootstrapResponse, WireIssueSummary } from "@/core/protocol/types.ts";
import { type EventSourceLike, SyncEngine } from "@/data/sync-engine.ts";
import { SyncStore } from "@/data/sync-store.ts";
import { viewMemory } from "@/ui/view-memory.ts";
import {
	FakeEventSource,
	makeBootstrap as makeBootstrapBase,
	makeIssue as makeIssueBase,
} from "../helpers/fixtures.ts";

function makeIssue(id: string, title = `Issue ${id}`): WireIssueSummary {
	return makeIssueBase({
		id,
		title,
		state: "open",
		priority: 1,
		projectId: "proj-1",
		assigneeId: "agent1",
		updatedAt: 1_700_000_000_000,
		bodyPreview: title,
	});
}

function makeBootstrap(overrides: Partial<BootstrapResponse> = {}): BootstrapResponse {
	return makeBootstrapBase({
		epoch: "ep-i3753",
		serverTime: 1_700_000_000_000,
		actors: [
			{ id: "agent1", name: "Leaf Root", kind: "root", status: "idle", issueId: null, updatedAt: 1_700_000_000_000 },
		],
		...overrides,
	});
}

class FakeBroadcastBus {
	readonly sent: unknown[] = [];
	private readonly peers = new Set<{ closed: boolean; deliver: (data: unknown) => void }>();
	private readonly asyncMode: boolean;

	constructor(opts: { async?: boolean } = {}) {
		this.asyncMode = Boolean(opts.async);
	}

	createChannel = () => {
		const listeners = new Set<(ev: { data: unknown }) => void>();
		const peer = {
			closed: false,
			deliver: (data: unknown) => {
				if (peer.closed) return;
				for (const fn of listeners) fn({ data });
			},
		};
		this.peers.add(peer);
		return {
			postMessage: (msg: unknown) => {
				this.sent.push(msg);
				const cloned = structuredClone(msg);
				const targets = [...this.peers].filter((p) => p !== peer);
				if (this.asyncMode) {
					for (const p of targets) queueMicrotask(() => p.deliver(cloned));
				} else {
					for (const p of targets) p.deliver(cloned);
				}
			},
			addEventListener: (_type: "message", fn: (ev: { data: unknown }) => void) => {
				listeners.add(fn);
			},
			removeEventListener: (_type: "message", fn: (ev: { data: unknown }) => void) => {
				listeners.delete(fn);
			},
			close: () => {
				peer.closed = true;
				listeners.clear();
				this.peers.delete(peer);
			},
		};
	};
}

function setDocumentVisibility(state: "visible" | "hidden"): void {
	Object.defineProperty(document, "visibilityState", { configurable: true, value: state });
}

function setApiBaseMeta(content: string | null): void {
	document.querySelector('meta[name="leaf-api-base"]')?.remove();
	if (content !== null) {
		const meta = document.createElement("meta");
		meta.name = "leaf-api-base";
		meta.content = content;
		document.head.appendChild(meta);
	}
}

class LoopbackEventSource implements EventSourceLike {
	readonly url: string;
	readyState = 0;
	onopen: (() => void) | null = null;
	onerror: (() => void) | null = null;
	private closed = false;
	private request: http.ClientRequest | null = null;
	private response: http.IncomingMessage | null = null;
	private readonly listeners = new Map<string, Array<(ev: { data?: string }) => void>>();

	constructor(url: string) {
		this.url = url;
		this.request = http.get(url, (response) => {
			this.response = response;
			if ((response.statusCode ?? 500) >= 400) { this.readyState = 2; this.onerror?.(); return; }
			this.readyState = 1; this.onopen?.();
			response.setEncoding("utf8");
			let buffer = "", eventType = "message", data: string[] = [];
			const dispatch = () => {
				if (data.length > 0) {
					for (const listener of this.listeners.get(eventType) ?? []) listener({ data: data.join("\n") });
				}
				eventType = "message"; data = [];
			};
			response.on("data", (chunk: string) => {
				buffer += chunk;
				const lines = buffer.split("\n"); buffer = lines.pop() ?? "";
				for (const rawLine of lines) {
					const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
					if (!line) { dispatch(); continue; }
					if (line.startsWith("event:")) eventType = line.slice(6).trim();
					else if (line.startsWith("data:")) data.push(line.slice(5).trimStart());
				}
			});
			response.on("end", () => { if (!this.closed) { this.readyState = 2; this.onerror?.(); } });
			response.on("error", () => { if (!this.closed) { this.readyState = 2; this.onerror?.(); } });
		});
		this.request.on("error", () => { if (!this.closed) { this.readyState = 2; this.onerror?.(); } });
	}

	addEventListener(type: string, listener: (ev: { data?: string }) => void): void {
		const listeners = this.listeners.get(type) ?? [];
		listeners.push(listener); this.listeners.set(type, listeners);
	}

	close(): void {
		this.closed = true; this.readyState = 2;
		this.response?.destroy(); this.request?.destroy();
	}
}

async function startLoopbackSseServer() {
	const streams = new Set<http.ServerResponse>();
	const server = http.createServer((request, response) => {
		const url = new URL(request.url ?? "/", "http://127.0.0.1");
		if (request.method === "GET" && url.pathname === "/api/bootstrap") {
			response.writeHead(200, { "content-type": "application/json" });
			response.end(JSON.stringify(makeBootstrap({ seq: 10 })));
			return;
		}
		if (request.method === "GET" && url.pathname === "/api/sync") {
			response.writeHead(200, { "content-type": "application/json" });
			response.end(JSON.stringify({ epoch: "ep-i3753", minSeq: 1, seq: 10, hasMore: false, actions: [] }));
			return;
		}
		if (request.method === "GET" && url.pathname === "/api/sync/stream") {
			response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
			response.flushHeaders();
			streams.add(response); request.on("close", () => streams.delete(response));
			return;
		}
		response.writeHead(404); response.end();
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const port = (server.address() as AddressInfo).port;
	return {
		baseUrl: `http://127.0.0.1:${port}`,
		streams,
		broadcast(action: unknown) {
			for (const stream of streams) stream.write(`event: sync\ndata: ${JSON.stringify(action)}\n\n`);
		},
		close: async () => {
			for (const stream of streams) stream.destroy();
			await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
		},
	};
}

describe("Multi-tab BroadcastChannel failover and leader election recovery", () => {
	let container: HTMLDivElement;

	let root: Root;

	beforeEach(() => {
			container = document.createElement("div");
			document.body.appendChild(container);
			root = createRoot(container);
			localStorage.clear();
			viewMemory.mainChatSeenAt = 0;
			viewMemory.mainChatSeenSeq = 0;
			setDocumentVisibility("visible");
			Object.defineProperty(navigator, "onLine", { configurable: true, value: true });
		});

	afterEach(() => {
			setApiBaseMeta(null);
			vi.useRealTimers();
			vi.restoreAllMocks();
			act(() => {
				root.unmount();
			});
			container.remove();
		});

	it(
		"7. [P0]: 3-tab async BroadcastChannel failover (concurrent bye & simultaneous watchdog " +
			"timeout) converges to 1 unique leader with 0 mutual step-downs",
		async () => {
			// (a) Concurrent `bye` delivery over async BroadcastChannel
			const busA = new FakeBroadcastBus({ async: true });
			const sourcesA: FakeEventSource[] = [];
			const makeFetch = () => async <T,>(path: string): Promise<T> => {
				if (path === "/api/bootstrap") return makeBootstrap() as T;
				if (path.startsWith("/api/sync?")) return { epoch: "ep-i3753", minSeq: 1, seq: 10, hasMore: false,
					actions: [] } as T;
				throw new Error(`Unexpected path: ${path}`);
			};
			const makeEs = (list: FakeEventSource[]) => (url: string) => {
				const es = new FakeEventSource(url);
				list.push(es);
				return es;
			};

			const s1 = new SyncStore(), s2 = new SyncStore(), s3 = new SyncStore();
			const t1 = new SyncEngine({ store: s1, fetchJson: makeFetch(), createEventSource: makeEs(
				sourcesA), createChannel: busA.createChannel, leaderHeartbeatMs: 5_000, leaderTimeoutMs: 15_000 });
			const t2 = new SyncEngine({ store: s2, fetchJson: makeFetch(), createEventSource: makeEs(
				sourcesA), createChannel: busA.createChannel, leaderHeartbeatMs: 5_000, leaderTimeoutMs: 15_000 });
			const t3 = new SyncEngine({ store: s3, fetchJson: makeFetch(), createEventSource: makeEs(
				sourcesA), createChannel: busA.createChannel, leaderHeartbeatMs: 5_000, leaderTimeoutMs: 15_000 });

			t1.start();
			await vi.waitFor(() => expect(sourcesA).toHaveLength(1));
			sourcesA[0]!.onopen?.();
			t2.start();
			t3.start();
			await vi.waitFor(() => expect(s2.getConnectionStatus()).toBe("open"));
			await vi.waitFor(() => expect(s3.getConnectionStatus()).toBe("open"));
			await vi.waitFor(() => expect(sourcesA.filter((es) => !es.closed)).toEqual([sourcesA[0]]));

			// Leader stops -> async `bye` delivered to BOTH t2 and t3 before either receives the other's `leader` claim
			t1.stop();
			await vi.waitFor(() => expect(sourcesA.filter((es) => !es.closed)).toHaveLength(1));
			// Allow any trailing microtasks to settle and verify zero mutual step-down
			await new Promise((r) => setTimeout(r, 20));
			const openStreamsA = sourcesA.filter((es) => !es.closed);
			expect(openStreamsA).toHaveLength(1);
			openStreamsA[0]!.onopen?.();
			await vi.waitFor(() => expect(s2.getConnectionStatus()).toBe("open"));
			await vi.waitFor(() => expect(s3.getConnectionStatus()).toBe("open"));
			openStreamsA[0]!.emit("sync", JSON.stringify({ seq: 11, op: "upsert", entityType: "issue",
				entityId: "I11", payload: makeIssue("I11") }));
			await vi.waitFor(() => expect(s2.issues.has("I11") && s3.issues.has("I11")).toBe(true));
			t2.stop();
			t3.stop();

			// (b) Simultaneous follower leader-watchdog expiration over async BroadcastChannel
			vi.useFakeTimers();
			const busB = new FakeBroadcastBus({ async: true });
			const sourcesB: FakeEventSource[] = [];
			const silentLeaderCh = busB.createChannel();
			const sB1 = new SyncStore(), sB2 = new SyncStore();
			const f1 = new SyncEngine({ store: sB1, fetchJson: makeFetch(), createEventSource: makeEs(
				sourcesB), createChannel: busB.createChannel, leaderHeartbeatMs: 5_000, leaderTimeoutMs: 200 });
			const f2 = new SyncEngine({ store: sB2, fetchJson: makeFetch(), createEventSource: makeEs(
				sourcesB), createChannel: busB.createChannel, leaderHeartbeatMs: 5_000, leaderTimeoutMs: 200 });

			// Simulate an existing external leader replying to hello, then freezing silently
			silentLeaderCh.addEventListener("message", (ev) => {
				const msg = ev.data as { type?: string };
				if (msg.type === "hello") {
					silentLeaderCh.postMessage({ type: "leader", from: "ghost-leader", claim: "00000000000000:000000:ghost",
						status: "open", epoch: "ep-i3753", seq: 10, open: true });
				}
			});
			f1.start();
			f2.start();
			await vi.waitFor(() => expect(sB1.getConnectionStatus()).toBe("open"));
			await vi.waitFor(() => expect(sB2.getConnectionStatus()).toBe("open"));
			await vi.waitFor(() => expect(sourcesB.filter((es) => !es.closed)).toHaveLength(0));

			// Ghost leader stops heartbeating -> both followers time out together at 200ms
			silentLeaderCh.close();
			await vi.advanceTimersByTimeAsync(220);
			await vi.waitFor(() => expect(sourcesB.filter((es) => !es.closed)).toHaveLength(1));
			const winnerStream = sourcesB.find((es) => !es.closed)!;
			winnerStream.onopen?.();
			await vi.waitFor(() => expect(sB1.getConnectionStatus()).toBe("open"));
			await vi.waitFor(() => expect(sB2.getConnectionStatus()).toBe("open"));
			f1.stop();
			f2.stop();
		});

	it(
		"8. [P1]: in-flight resync interrupted by rapid offline->online or StrictMode " +
			"start->stop->start never hangs in reconnecting",
		async () => {
			setApiBaseMeta("https://gateway.example.com");
			const store = new SyncStore();
			const sources: FakeEventSource[] = [];
			let bootCalls = 0;
			const bootResolvers: Array<(b: BootstrapResponse) => void> = [];

			const engine = new SyncEngine({
				store,
				createChannel: () => null,
				fetchJson: async <T,>(path: string, signal?: AbortSignal): Promise<T> => {
					if (path === "/api/bootstrap") {
						bootCalls += 1;
						return new Promise<T>((resolve, reject) => {
							signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
							bootResolvers.push((b) => resolve(b as T));
						});
					}
					throw new Error(`Unexpected path: ${path}`);
				},
				createEventSource: (url) => { const es = new FakeEventSource(url); sources.push(es); return es; },
			});

			// (a) React StrictMode start -> stop -> start while first bootstrap is still pending
			engine.start();
			expect(bootCalls).toBe(1);
			engine.stop();
			engine.start();
			expect(bootCalls).toBe(2);

			// (b) Rapid offline -> online while second bootstrap is still pending
			window.dispatchEvent(new Event("offline"));
			expect(store.getConnectionStatus()).toBe("reconnecting");
			window.dispatchEvent(new Event("online"));
			await vi.waitFor(() => expect(bootCalls).toBe(3));

			// Resolving the 3rd bootstrap hydrates and opens SSE cleanly
			bootResolvers[2]!(makeBootstrap());
			await vi.waitFor(() => expect(sources).toHaveLength(1));
			sources[0]!.onopen?.();
			expect(store.getConnectionStatus()).toBe("open");
			engine.stop();
		});

	it(
		"9. [P1]: Follower resets leaderSeq across epoch change (0 infinite bootstrap loop) and " +
			"catches up frames arriving during bootstrap or concurrent catchUpDelta",
		async () => {
			const bus = new FakeBroadcastBus({ async: true });
			const leaderCh = bus.createChannel();
			const store = new SyncStore();
			let currentEpoch = "ep-1";
			let bootCount = 0;
			const syncSinceCalls: number[] = [];
			let releaseBoot!: () => void;
			let bootGate: Promise<void> | null = new Promise<void>((r) => { releaseBoot = r; });
			let releaseFirstSync!: () => void;
			const firstSyncGate = new Promise<void>((r) => { releaseFirstSync = r; });

			leaderCh.addEventListener("message", (ev) => {
				if ((ev.data as { type?: string }).type === "hello") {
					leaderCh.postMessage({ type: "leader", from: "ext-leader", claim: "00000000000000:000000:ext",
						status: "open", epoch: currentEpoch, seq: currentEpoch === "ep-1" ? 500 : 10, open: true });
				}
			});

			const follower = new SyncEngine({
				store,
				createChannel: bus.createChannel,
				createEventSource: () => { throw new Error("Follower must not open EventSource"); },
				fetchJson: async <T,>(path: string): Promise<T> => {
					if (path === "/api/bootstrap") {
						bootCount += 1;
						if (bootGate) { const g = bootGate; bootGate = null; await g; }
						return makeBootstrap({ epoch: currentEpoch, seq: currentEpoch === "ep-1" ? 500 : 10 }) as T;
					}
					if (path.startsWith("/api/sync?")) {
						const since = Number(new URL(path, "http://x").searchParams.get("since"));
						syncSinceCalls.push(since);
						if (currentEpoch === "ep-1" && since === 500) {
							await firstSyncGate;
							return {
								epoch: "ep-1", minSeq: 1, seq: 502, hasMore: false,
								actions: [
									{ seq: 501, op: "upsert", entityType: "issue", entityId: "I501", payload: makeIssue("I501") },
									{ seq: 502, op: "upsert", entityType: "issue", entityId: "I502", payload: makeIssue("I502") },
								],
							} as T;
						}
						if (currentEpoch === "ep-1" && since === 502) {
							return {
								epoch: "ep-1", minSeq: 1, seq: 504, hasMore: false,
								actions: [
									{ seq: 503, op: "upsert", entityType: "issue", entityId: "I503", payload: makeIssue("I503") },
									{ seq: 504, op: "upsert", entityType: "issue", entityId: "I504", payload: makeIssue("I504") },
								],
							} as T;
						}
						return { epoch: currentEpoch, minSeq: 1, seq: store.appliedSeq, hasMore: false, actions: [] } as T;
					}
					throw new Error(`Unexpected path: ${path}`);
				},
			});

			// (a) Sync frames arrive while follower bootstrap is still in-flight (seq 501..502)
			follower.start();
			await vi.waitFor(() => expect(bootCount).toBe(1));
			leaderCh.postMessage({ type: "sync", from: "ext-leader", epoch: "ep-1", action: { seq: 501,
				op: "upsert", entityType: "issue", entityId: "I501", payload: makeIssue("I501") } });
			leaderCh.postMessage({ type: "sync", from: "ext-leader", epoch: "ep-1", action: { seq: 502,
				op: "upsert", entityType: "issue", entityId: "I502", payload: makeIssue("I502") } });
			await new Promise((r) => setTimeout(r, 10));
			releaseBoot();

			// Follower catches up since=500 -> while in-flight, seq 503..504 arrive -> loop catches up since=502 too!
			await vi.waitFor(() => expect(syncSinceCalls).toEqual([500]));
			leaderCh.postMessage({
				type: "sync_batch", from: "ext-leader", epoch: "ep-1",
				actions: [
					{ seq: 503, op: "upsert", entityType: "issue", entityId: "I503", payload: makeIssue("I503") },
					{ seq: 504, op: "upsert", entityType: "issue", entityId: "I504", payload: makeIssue("I504") },
				],
			});
			await new Promise((r) => setTimeout(r, 10));
			releaseFirstSync();
			await vi.waitFor(() => expect(store.appliedSeq).toBe(504));
			expect(syncSinceCalls).toEqual([500, 502]);
			expect(["I501", "I502", "I503", "I504"].every((id) => store.issues.has(id))).toBe(true);

			// (b) Leader resets to new epoch ep-2 with lower seq=10 -> follower resets leaderSeq (0 loop!)
			currentEpoch = "ep-2";
			const syncCallsBeforeReset = syncSinceCalls.length;
			leaderCh.postMessage({ type: "leader", from: "ext-leader", claim: "00000000000000:000000:ext",
				status: "open", epoch: "ep-2", seq: 10, open: true });
			await vi.waitFor(() => expect(store.epoch).toBe("ep-2"));
			await new Promise((r) => setTimeout(r, 20));
			expect(bootCount).toBe(2);
			expect(store.appliedSeq).toBe(10);
			expect(syncSinceCalls.length).toBe(syncCallsBeforeReset);

			follower.stop();
			leaderCh.close();
		});

	it("10. [P1]: overlapping online + visibilitychange wakeups never double-open EventSource or double-increment backoff",
		async () => {
			setApiBaseMeta("https://gateway.example.com");
			vi.useFakeTimers();
			const store = new SyncStore();
			const sources: FakeEventSource[] = [];
			let failSync = false;
			let syncCalls = 0;
			let releaseSync!: () => void;
			let syncGate: Promise<void> | null = null;

			const engine = new SyncEngine({
				store,
				createChannel: () => null,
				baseBackoffMs: 100,
				maxBackoffMs: 1_000,
				heartbeatTimeoutMs: 60_000,
				fetchJson: async <T,>(path: string): Promise<T> => {
					if (path === "/api/bootstrap") return makeBootstrap() as T;
					if (path.startsWith("/api/sync?")) {
						syncCalls += 1;
						if (syncGate) { const g = syncGate; syncGate = null; await g; }
						if (failSync) throw new Error("transient failure");
						return { epoch: "ep-i3753", minSeq: 1, seq: 10, hasMore: false, actions: [] } as T;
					}
					throw new Error(`Unexpected path: ${path}`);
				},
				createEventSource: (url) => { const es = new FakeEventSource(url); sources.push(es); return es; },
			});

			engine.start();
			await vi.waitFor(() => expect(sources).toHaveLength(1));
			sources[0]!.onopen?.();

			// (a) Overlapping online + visibilitychange while catchUpDelta() is in-flight -> opens EXACTLY 1 new EventSource
			window.dispatchEvent(new Event("offline"));
			syncGate = new Promise<void>((r) => { releaseSync = r; });
			window.dispatchEvent(new Event("online"));
			document.dispatchEvent(new Event("visibilitychange"));
			expect(syncCalls).toBe(1);
			releaseSync();
			await vi.waitFor(() => expect(sources).toHaveLength(2));
			await vi.advanceTimersByTimeAsync(10);
			expect(sources).toHaveLength(2);
			expect(sources[1]!.closed).toBe(false);
			sources[1]!.onopen?.();

			// (b) Overlapping online + visibilitychange when catchUpDelta() errors -> schedules reconnect ONCE (attempt=0
			// -> 100ms, NOT 200ms)
			failSync = true;
			window.dispatchEvent(new Event("offline"));
			syncGate = new Promise<void>((r) => { releaseSync = r; });
			window.dispatchEvent(new Event("online"));
			document.dispatchEvent(new Event("visibilitychange"));
			releaseSync();
			await vi.advanceTimersByTimeAsync(0);
			expect(syncCalls).toBe(2);

			// Reconnect must fire at 100ms (attempt 0 -> 100ms), proving attempt was NOT double-incremented to 200ms
			failSync = false;
			await vi.advanceTimersByTimeAsync(110);
			await vi.waitFor(() => expect(sources).toHaveLength(3));
			expect(syncCalls).toBe(3);
			engine.stop();
		});

	it(
		"11. [P1]: frozen/silent old leader (smaller claim) never suppresses a live new leader (larger " +
			"claim) on follower switch, leader conflict, or wake probe",
		async () => {
			vi.useFakeTimers();
			const bus = new FakeBroadcastBus();
			const oldLeaderCh = bus.createChannel();
			const newLeaderCh = bus.createChannel();
			const followerStore = new SyncStore();

			oldLeaderCh.addEventListener("message", (ev) => {
				if ((ev.data as { type?: string }).type === "hello") {
					oldLeaderCh.postMessage({ type: "leader", from: "old-leader", claim: "00000000000000:000000:old",
						status: "open", epoch: "ep-i3753", seq: 10, open: true });
				}
			});

			const follower = new SyncEngine({
				store: followerStore,
				createChannel: bus.createChannel,
				createEventSource: () => { throw new Error("Follower must not open EventSource"); },
				leaderHeartbeatMs: 500,
				leaderTimeoutMs: 5_000,
				heartbeatTimeoutMs: 10_000,
				fetchJson: async <T,>(path: string): Promise<T> => {
					if (path === "/api/bootstrap") return makeBootstrap() as T;
					if (path.startsWith("/api/sync?")) return { epoch: "ep-i3753", minSeq: 1, seq: followerStore.appliedSeq,
						hasMore: false, actions: [] } as T;
					throw new Error(`Unexpected path: ${path}`);
				},
			});

			follower.start();
			await vi.waitFor(() => expect(followerStore.getConnectionStatus()).toBe("open"));

			// (a) Old leader goes silent >= 2 * leaderHeartbeatMs (1000ms) -> new live leader with LARGER claim takes
			// over immediately
			oldLeaderCh.close();
			await vi.advanceTimersByTimeAsync(1_050);
			newLeaderCh.postMessage({ type: "leader", from: "new-leader", claim: "99999999999999:999999:new",
				status: "open", epoch: "ep-i3753", seq: 10, open: true });
			newLeaderCh.postMessage({ type: "sync", from: "new-leader", epoch: "ep-i3753", action: {
				seq: 11, op: "upsert", entityType: "issue", entityId: "I11", payload: makeIssue("I11") } });
			expect(followerStore.issues.has("I11")).toBe(true);

			// (b) Follower wake (`online`) clears stale leaderOpen so a live third leader replying to `hello` is adopted
			// even with larger claim
			const thirdLeaderCh = bus.createChannel();
			thirdLeaderCh.addEventListener("message", (ev) => {
				if ((ev.data as { type?: string }).type === "hello") {
					thirdLeaderCh.postMessage({ type: "leader", from: "third-leader", claim: "99999999999999:999999:zzz",
						status: "open", epoch: "ep-i3753", seq: 11, open: true });
				}
			});
			newLeaderCh.close();
			window.dispatchEvent(new Event("online"));
			thirdLeaderCh.postMessage({ type: "sync", from: "third-leader", epoch: "ep-i3753", action: {
				seq: 12, op: "upsert", entityType: "issue", entityId: "I12", payload: makeIssue("I12") } });
			expect(followerStore.issues.has("I12")).toBe(true);
			follower.stop();
			thirdLeaderCh.close();

			// (c) Stale frozen old leader itself (stream silent >= heartbeatTimeoutMs) steps down to a live new leader
			// with larger claim
			const staleBus = new FakeBroadcastBus();
			const healthyCh = staleBus.createChannel();
			const staleStore = new SyncStore();
			const staleSources: FakeEventSource[] = [];
			const staleLeader = new SyncEngine({
				store: staleStore,
				createChannel: staleBus.createChannel,
				heartbeatTimeoutMs: 500,
				leaderHeartbeatMs: 10_000,
				leaderTimeoutMs: 10_000,
				fetchJson: async <T,>(path: string): Promise<T> => {
					if (path === "/api/bootstrap") return makeBootstrap() as T;
					throw new Error(`Unexpected path: ${path}`);
				},
				createEventSource: (url) => { const es = new FakeEventSource(url); staleSources.push(es); return es; },
			});
			staleLeader.start();
			await vi.waitFor(() => expect(staleSources).toHaveLength(1));
			staleSources[0]!.onopen?.();
			expect(staleStore.getConnectionStatus()).toBe("open");

			// Simulate frozen tab: system clock jumps past heartbeatTimeoutMs before watchdog fires
			const origNow = Date.now;
			vi.spyOn(Date, "now").mockReturnValue(origNow() + 1_000);
			healthyCh.postMessage({ type: "leader", from: "healthy-new", claim: "99999999999999:999999:healthy",
				status: "open", epoch: "ep-i3753", seq: 10, open: true });
			expect(staleSources[0]!.closed).toBe(true);
			healthyCh.postMessage({ type: "sync", from: "healthy-new", epoch: "ep-i3753", action: { seq: 11,
				op: "upsert", entityType: "issue", entityId: "I11", payload: makeIssue("I11") } });
			expect(staleStore.issues.has("I11")).toBe(true);
			staleLeader.stop();
			healthyCh.close();
		});

	it(
		"12. [P1]: unbootstrapped follower keeps reconnectTimer on reconnecting leader and immediately " +
			"resyncs on open leader",
		async () => {
			vi.useFakeTimers();

			// (a) Initial bootstrap fails -> leader announces "reconnecting" -> follower keeps reconnectTimer and retries
			// on schedule
			const busA = new FakeBroadcastBus();
			const leaderA = busA.createChannel();
			const storeA = new SyncStore();
			let bootCallsA = 0;
			const followerA = new SyncEngine({
				store: storeA,
				createChannel: busA.createChannel,
				createEventSource: () => { throw new Error("Follower must not open EventSource"); },
				baseBackoffMs: 200,
				maxBackoffMs: 1_000,
				fetchJson: async <T,>(path: string): Promise<T> => {
					if (path === "/api/bootstrap") {
						bootCallsA += 1;
						if (bootCallsA === 1) throw new Error("transient boot error");
						return makeBootstrap() as T;
					}
					throw new Error(`Unexpected path: ${path}`);
				},
			});
			followerA.start();
			await vi.waitFor(() => expect(bootCallsA).toBe(1));
			expect(storeA.epoch).toBe("");
			expect(storeA.getConnectionStatus()).toBe("reconnecting");

			// Leader announces "reconnecting" -> MUST NOT cancel followerA's pending reconnectTimer
			leaderA.postMessage({ type: "leader", from: "lead-a", claim: "00000000000000:000000:a",
				status: "reconnecting", epoch: "ep-i3753", seq: 10, open: false });
			expect(bootCallsA).toBe(1);
			await vi.advanceTimersByTimeAsync(220);
			await vi.waitFor(() => expect(bootCallsA).toBe(2));
			expect(storeA.epoch).toBe("ep-i3753");
			followerA.stop();
			leaderA.close();

			// (b) Initial bootstrap fails (10s backoff) -> healthy leader announces "open" -> follower immediately
			// resyncs without waiting 10s
			const busB = new FakeBroadcastBus();
			const leaderB = busB.createChannel();
			const storeB = new SyncStore();
			let bootCallsB = 0;
			const followerB = new SyncEngine({
				store: storeB,
				createChannel: busB.createChannel,
				createEventSource: () => { throw new Error("Follower must not open EventSource"); },
				baseBackoffMs: 10_000,
				maxBackoffMs: 30_000,
				fetchJson: async <T,>(path: string): Promise<T> => {
					if (path === "/api/bootstrap") {
						bootCallsB += 1;
						if (bootCallsB === 1) throw new Error("transient boot error");
						return makeBootstrap() as T;
					}
					throw new Error(`Unexpected path: ${path}`);
				},
			});
			followerB.start();
			await vi.waitFor(() => expect(bootCallsB).toBe(1));
			expect(storeB.epoch).toBe("");

			leaderB.postMessage({ type: "leader", from: "lead-b", claim: "00000000000000:000000:b",
				status: "open", epoch: "ep-i3753", seq: 10, open: true });
			await vi.waitFor(() => expect(bootCallsB).toBe(2));
			await vi.waitFor(() => expect(storeB.getConnectionStatus()).toBe("open"));
			expect(storeB.epoch).toBe("ep-i3753");
			followerB.stop();
			leaderB.close();
		});

	it("13. [P0]: a 40s blackholed leader yields on foreground wake without a fake open broadcast", async () => {
		const bus = new FakeBroadcastBus();
		const sources: FakeEventSource[] = [];
		const makeFetch = () => async <T,>(path: string): Promise<T> => {
			if (path === "/api/bootstrap") return makeBootstrap({ seq: 10 }) as T;
			if (path.startsWith("/api/sync?")) return {
				epoch: "ep-i3753", minSeq: 1, seq: 10, hasMore: false, actions: [],
			} as T;
			throw new Error(`Unexpected path: ${path}`);
		};
		const makeEs = (url: string) => { const source = new FakeEventSource(url); sources.push(source); return source; };
		const leaderStore = new SyncStore();
		const followerStore = new SyncStore();
		const leader = new SyncEngine({
			store: leaderStore, fetchJson: makeFetch(), createEventSource: makeEs, createChannel: bus.createChannel,
			channelName: "test-wake-failover", heartbeatTimeoutMs: 35_000, leaderHeartbeatMs: 60_000, leaderTimeoutMs: 15_000,
		});
		const follower = new SyncEngine({
			store: followerStore, fetchJson: makeFetch(), createEventSource: makeEs, createChannel: bus.createChannel,
			channelName: "test-wake-failover", heartbeatTimeoutMs: 35_000, leaderHeartbeatMs: 60_000, leaderTimeoutMs: 15_000,
		});
		const now = Date.now();
		try {
			leader.start();
			await vi.waitFor(() => expect(sources).toHaveLength(1));
			sources[0]!.onopen?.();
			follower.start();
			await vi.waitFor(() => expect(followerStore.getConnectionStatus()).toBe("open"));

			// The connection is blackholed while the background tab's watchdog is
			// throttled. The foreground wake observes the real 40s silence.
			sources[0]!.close();
			const clock = vi.spyOn(Date, "now").mockReturnValue(now + 40_000);
			const sentAtWake = bus.sent.length;
			setDocumentVisibility("hidden");
			setDocumentVisibility("visible");
			document.dispatchEvent(new Event("visibilitychange"));
			await vi.waitFor(() => expect(sources).toHaveLength(2));
			expect(sources[0]!.closed).toBe(true);
			const wakeFrames = bus.sent.slice(sentAtWake) as Array<{ type?: string; from?: string; status?: string; open?: boolean }>;
			expect(wakeFrames.some((frame) => frame.type === "leader" && frame.from && frame.open === true)).toBe(false);
			expect(leaderStore.getConnectionStatus()).toBe("reconnecting");
			expect(followerStore.getConnectionStatus()).toBe("reconnecting");

			sources[1]!.onopen?.();
			await vi.waitFor(() => expect(followerStore.getConnectionStatus()).toBe("open"));
			sources[1]!.emit("sync", JSON.stringify({
				seq: 11, op: "upsert", entityType: "issue", entityId: "I11", payload: makeIssue("I11"),
			}));
			await vi.waitFor(() => expect(followerStore.issues.has("I11")).toBe(true));
			expect(leaderStore.issues.has("I11")).toBe(true);
			clock.mockRestore();
		} finally {
			leader.stop();
			follower.stop();
		}
	});

	it("14. [P0]: real loopback SSE survives a blackholed leader and delivers wake catch-up within 500ms", async () => {
		const server = await startLoopbackSseServer();
		const bus = new FakeBroadcastBus();
		const sources: LoopbackEventSource[] = [];
		const fetchJson = async <T,>(path: string, signal?: AbortSignal): Promise<T> => new Promise<T>((resolve, reject) => {
			const request = http.get(`${server.baseUrl}${path}`, (response) => {
				let body = "";
				response.setEncoding("utf8");
				response.on("data", (chunk: string) => { body += chunk; });
				response.on("end", () => {
					if ((response.statusCode ?? 500) >= 400) reject(new Error(`HTTP ${response.statusCode}`));
					else resolve(JSON.parse(body) as T);
				});
				response.on("error", reject);
			});
			const onAbort = () => request.destroy();
			if (signal?.aborted) { onAbort(); return; }
			signal?.addEventListener("abort", onAbort, { once: true });
			request.on("error", reject);
			request.on("close", () => signal?.removeEventListener("abort", onAbort));
		});
		const makeEngine = (store: SyncStore) => new SyncEngine({
			store, fetchJson, createChannel: bus.createChannel, channelName: "test-loopback-failover",
			heartbeatTimeoutMs: 35_000, leaderHeartbeatMs: 60_000, leaderTimeoutMs: 15_000,
			createEventSource: (url) => {
				const source = new LoopbackEventSource(`${server.baseUrl}${url}`);
				sources.push(source); return source;
			},
		});
		const leaderStore = new SyncStore(), followerStore = new SyncStore();
		const leader = makeEngine(leaderStore), follower = makeEngine(followerStore);
		const originalNow = Date.now;
		try {
			// Keep the simulated background tab from handling the foreground tab's
			// visibility event. A real browser has one visibility lifecycle per tab.
			const nativeAddEventListener = document.addEventListener.bind(document);
			const addEventListenerSpy = vi.spyOn(document, "addEventListener").mockImplementation((type, listener, options) => {
				if (type === "visibilitychange") return;
				nativeAddEventListener(type, listener, options);
			});
			leader.start();
			addEventListenerSpy.mockRestore();
			await vi.waitFor(() => expect(server.streams.size).toBe(1));
			await vi.waitFor(() => expect(leaderStore.getConnectionStatus()).toBe("open"));
			follower.start();
			await vi.waitFor(() => expect(followerStore.getConnectionStatus()).toBe("open"));
			expect(server.streams.size).toBe(1);
			const initialLeaderId = (bus.sent.find((frame) => {
				const candidate = frame as { type?: string; open?: boolean };
				return candidate.type === "leader" && candidate.open === true;
			}) as { from?: string } | undefined)?.from;
			expect(initialLeaderId).toBeTruthy();

			// Leave the first TCP stream connected but silent, like a blackholed
			// background EventSource while the browser sleeps for 40 seconds.
			vi.spyOn(Date, "now").mockReturnValue(originalNow() + 40_000);
			const wakeStart = performance.now();
			const sentAtWake = bus.sent.length;
			document.dispatchEvent(new Event("visibilitychange"));
			await vi.waitFor(() => expect(sources).toHaveLength(2));
			const framesBeforeReplacementOpen = bus.sent.slice(sentAtWake) as Array<{ type?: string; from?: string; open?: boolean }>;
			expect(framesBeforeReplacementOpen.some((frame) => frame.type === "leader" && frame.from === initialLeaderId && frame.open === true)).toBe(false);
			await vi.waitFor(() => expect(followerStore.getConnectionStatus()).toBe("open"));
			expect(sources[0]!.readyState).toBe(2);
			expect(server.streams.size).toBe(1);

			server.broadcast({ seq: 11, op: "upsert", entityType: "issue", entityId: "I11", payload: makeIssue("I11") });
			await vi.waitFor(() => expect(followerStore.issues.has("I11")).toBe(true));
			expect(performance.now() - wakeStart).toBeLessThan(500);
		} finally {
			leader.stop(); follower.stop();
			vi.restoreAllMocks();
			await server.close();
		}
	});
});
