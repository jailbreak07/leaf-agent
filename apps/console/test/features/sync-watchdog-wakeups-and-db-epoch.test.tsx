// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ASYNC_BLOCK_BATCH } from "@/core/markdown/index.ts";
import type { BootstrapResponse, LiveEvent, SyncResponse, WireIssueSummary } from "@/core/protocol/types.ts";
import { appendDraftAttachments, readDraftAttachments } from "@/core/state/draft-attachments.ts";
import { draftKeyForIssue, draftKeyForThread, readDraft, subscribeDraft, writeDraft } from "@/core/state/drafts.ts";
import { reserveUpload } from "@/core/state/draft-uploads.ts";
import { readView, saveView } from "@/core/state/reading-memory.ts";
import { LiveLaneStore } from "@/data/live-lane.ts";
import { SyncEngine } from "@/data/sync-engine.ts";
import { SyncStore } from "@/data/sync-store.ts";
import { InboxRail } from "@/features/workbench/InboxRail.tsx";
import { MarkdownView } from "@/ui/markdown/MarkdownView.tsx";
import { useMainChatSeen, viewMemory } from "@/ui/view-memory.ts";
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
	readonly sent = vi.fn();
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
				this.sent(msg);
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

describe("SSE heartbeat watchdog, lifecycle wakeups, and dbEpoch isolation", () => {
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

	it("1. SSE heartbeat watchdog: named event: ping keeps stream alive, silence past timeout closes & reconnects",
		async () => {
			vi.useFakeTimers();
			const store = new SyncStore();
			const sources: FakeEventSource[] = [];
			let syncCalls = 0;

			const engine = new SyncEngine({
				store,
				createChannel: () => null,
				baseBackoffMs: 20,
				maxBackoffMs: 200,
				heartbeatTimeoutMs: 100,
				fetchJson: async <T,>(path: string): Promise<T> => {
					if (path === "/api/bootstrap") return makeBootstrap() as T;
					if (path.startsWith("/api/sync?")) {
						syncCalls += 1;
						const res: SyncResponse = { epoch: "ep-i3753", minSeq: 1, seq: 11, hasMore: false, actions: [
							{ seq: 11, op: "upsert", entityType: "issue", entityId: "I11", payload: makeIssue("I11") }] };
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
			await vi.waitFor(() => expect(sources).toHaveLength(1));
			sources[0]!.onopen?.();
			expect(store.getConnectionStatus()).toBe("open");

			// Repeated `event: ping` before 100ms timeout keeps the original stream alive indefinitely
			for (let i = 0; i < 4; i++) {
				await vi.advanceTimersByTimeAsync(70);
				sources[0]!.emit("ping", JSON.stringify({ ts: Date.now() }));
			}
			expect(sources[0]!.closed).toBe(false);
			expect(sources).toHaveLength(1);
			expect(store.getConnectionStatus()).toBe("open");

			// Silence > 100ms -> watchdog fires, closes zombie stream, catches up delta, and opens stream #2
			await vi.advanceTimersByTimeAsync(110);
			expect(sources[0]!.closed).toBe(true);
			expect(store.getConnectionStatus()).toBe("reconnecting");

			await vi.advanceTimersByTimeAsync(30);
			await vi.waitFor(() => expect(sources).toHaveLength(2));
			sources[1]!.onopen?.();
			expect(syncCalls).toBe(1);
			expect(store.issues.has("I11")).toBe(true);
			expect(store.getConnectionStatus()).toBe("open");

			engine.stop();
		});

	it.each(["desktop", "injected", "browser"])("%s wake replaces a fresh SSE stream immediately", async (mode) => {
			vi.useFakeTimers();
			const off = vi.fn();
			const listen = vi.fn(async (_name: string, _wake: () => void) => off);
			if (mode === "injected") vi.stubGlobal("__LEAF_DESKTOP_BRIDGE__", { invoke: vi.fn(), listen });
			if (mode === "desktop") vi.stubGlobal("__TAURI__", { core: { invoke: vi.fn() }, event: { listen } });
			const sources: FakeEventSource[] = [];
			const engine = new SyncEngine({
				store: new SyncStore(),
				createChannel: () => null,
				fetchJson: async <T,>(path: string) => (path === "/api/bootstrap" ? makeBootstrap() :
					{ epoch: "ep-i3753", minSeq: 1, seq: 10, hasMore: false, actions: [] }) as T,
				createEventSource: (url) => {
					const source = new FakeEventSource(url);
					sources.push(source);
					return source;
				},
			});
			try {
				engine.start();
				await vi.advanceTimersByTimeAsync(0);
				expect(sources).toHaveLength(1);
				sources[0]!.onopen?.();
				if (mode !== "browser") {
					expect(listen).toHaveBeenCalledWith("leaf-desktop-wake", expect.any(Function));
					listen.mock.calls[0]![1]();
				} else {
					expect("__TAURI__" in window).toBe(false);
					window.dispatchEvent(new Event("online"));
				}
				expect(sources[0]!.closed).toBe(true);
				await vi.advanceTimersByTimeAsync(0);
				expect(sources).toHaveLength(2);
				expect(off).not.toHaveBeenCalled();
			} finally {
				engine.stop();
				vi.unstubAllGlobals();
			}
			await Promise.resolve();
			expect(off).toHaveBeenCalledTimes(mode !== "browser" ? 1 : 0);
		});

	it(
		"2. Lifecycle wakeups: offline clears green light, online/visibilitychange/pageshow(bfcache) " +
			"reset backoff and catch up immediately",
		async () => {
			setApiBaseMeta("https://gateway.example.com");
			vi.useFakeTimers();
			const store = new SyncStore();
			const sources: FakeEventSource[] = [];
			let syncCalls = 0;
			let failSync = false;

			const engine = new SyncEngine({
				store,
				createChannel: () => null,
				baseBackoffMs: 5_000,
				maxBackoffMs: 30_000,
				heartbeatTimeoutMs: 60_000,
				fetchJson: async <T,>(path: string): Promise<T> => {
					if (path === "/api/bootstrap") return makeBootstrap() as T;
					if (path.startsWith("/api/sync?")) {
						syncCalls += 1;
						if (failSync) throw new Error("network down");
						const nextSeq = store.appliedSeq + 1;
						return {
							epoch: "ep-i3753",
							minSeq: 1,
							seq: nextSeq,
							hasMore: false,
							actions: [{ seq: nextSeq, op: "upsert", entityType: "issue", entityId: `I${nextSeq}`,
								payload: makeIssue(`I${nextSeq}`) }],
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

			// (a) visibilitychange -> visible while open immediately runs catchUpDelta() without dropping SSE
			setDocumentVisibility("hidden");
			document.dispatchEvent(new Event("visibilitychange"));
			expect(syncCalls).toBe(0);
			setDocumentVisibility("visible");
			const invalidations = vi.spyOn(store, "invalidateOwnerRail");
			document.dispatchEvent(new Event("visibilitychange"));
			expect(invalidations).not.toHaveBeenCalled();
			await vi.waitFor(() => expect(syncCalls).toBe(1));
			expect(store.appliedSeq).toBe(11);
			expect(sources).toHaveLength(1);
			expect(sources[0]!.closed).toBe(false);

			// (b) offline closes stream and transitions to reconnecting (no fake green light)
			window.dispatchEvent(new Event("offline"));
			expect(sources[0]!.closed).toBe(true);
			expect(store.getConnectionStatus()).toBe("reconnecting");

			// (c) online immediately recovers without waiting for 5s-30s backoff
			window.dispatchEvent(new Event("online"));
			await vi.waitFor(() => expect(sources).toHaveLength(2));
			sources[1]!.onopen?.();
			expect(store.appliedSeq).toBe(12);
			expect(store.getConnectionStatus()).toBe("open");

			// (d) Stream drops into long backoff (5s+) -> visibilitychange cancels backoff immediately
			failSync = false;
			sources[1]!.onerror?.();
			expect(store.getConnectionStatus()).toBe("reconnecting");
			document.dispatchEvent(new Event("visibilitychange"));
			await vi.waitFor(() => expect(sources).toHaveLength(3));
			sources[2]!.onopen?.();
			expect(store.getConnectionStatus()).toBe("open");

			// (e) pageshow with persisted=true (bfcache restore) closes stale stream and reconnects immediately
			const bfEvent = new Event("pageshow") as Event & { persisted: boolean };
			Object.defineProperty(bfEvent, "persisted", { value: true });
			window.dispatchEvent(bfEvent);
			await vi.waitFor(() => expect(sources).toHaveLength(4));
			expect(sources[2]!.closed).toBe(true);
			sources[3]!.onopen?.();
			expect(store.getConnectionStatus()).toBe("open");

			engine.stop();
		});

	it(
		"3. BroadcastChannel multi-tab reuse: 3 tabs share 1 EventSource, fan out sync/live, failover " +
			"on leader close, and degrade cleanly when unsupported",
		async () => {
			const bus = new FakeBroadcastBus();
			const allSources: FakeEventSource[] = [];
			const makeFetch = () => async <T,>(path: string): Promise<T> => {
				if (path === "/api/bootstrap") return makeBootstrap() as T;
				if (path.startsWith("/api/sync?")) {
					return { epoch: "ep-i3753", minSeq: 1, seq: 11, hasMore: false, actions: [{ seq: 11,
						op: "upsert", entityType: "issue", entityId: "I11", payload: makeIssue("I11") }] } as T;
				}
				throw new Error(`Unexpected path: ${path}`);
			};
			const makeEs = (url: string) => {
				const es = new FakeEventSource(url);
				allSources.push(es);
				return es;
			};

			const store1 = new SyncStore(), live1 = new LiveLaneStore();
			const store2 = new SyncStore(), live2 = new LiveLaneStore();
			const store3 = new SyncStore(), live3 = new LiveLaneStore();

			const tab1 = new SyncEngine({ store: store1, live: live1, fetchJson: makeFetch(),
				createEventSource: makeEs, createChannel: bus.createChannel, leaderHeartbeatMs: 500, leaderTimeoutMs: 2_000 });
			const tab2 = new SyncEngine({ store: store2, live: live2, fetchJson: makeFetch(),
				createEventSource: makeEs, createChannel: bus.createChannel, leaderHeartbeatMs: 500, leaderTimeoutMs: 2_000 });
			const tab3 = new SyncEngine({ store: store3, live: live3, fetchJson: makeFetch(),
				createEventSource: makeEs, createChannel: bus.createChannel, leaderHeartbeatMs: 500, leaderTimeoutMs: 2_000 });

			// Tab 1 boots as leader and opens 1 EventSource
			tab1.start();
			await vi.waitFor(() => expect(allSources).toHaveLength(1));
			allSources[0]!.onopen?.();
			expect(store1.getConnectionStatus()).toBe("open");

			// Tabs 2 & 3 join -> MUST reuse Tab 1's single EventSource (0 new SSE connections)
			tab2.start();
			tab3.start();
			await vi.waitFor(() => expect(store2.getConnectionStatus()).toBe("open"));
			await vi.waitFor(() => expect(store3.getConnectionStatus()).toBe("open"));
			expect(allSources).toHaveLength(1);

			// Leader receives SSE sync + live -> followers receive both via BroadcastChannel
			allSources[0]!.emit("sync", JSON.stringify({ seq: 11, op: "upsert", entityType: "issue",
				entityId: "I11", payload: makeIssue("I11") }));
			vi.useFakeTimers();
			const emit = (text: string) => allSources[0]!.emit("live", JSON.stringify({
				actorId: "agent1", turnId: "t1", kind: "thinking", text, ts: 1_700_000_001_000,
			} satisfies LiveEvent));
			bus.sent.mockClear();
			emit("first"); emit("second");
			expect(bus.sent).not.toHaveBeenCalled();
			vi.advanceTimersToNextFrame();
			expect(bus.sent).toHaveBeenCalledTimes(1);
			const packet = bus.sent.mock.calls[0]![0];
			expect(packet.events.map((event: LiveEvent) => event.text)).toEqual(["first", "second"]);
			const peer = bus.createChannel();
			peer.postMessage({ ...packet, events: [{ ...packet.events[0], text: "third" }] });
			live2.flushNow();
			expect(live2.getActorEvents("agent1")).toHaveLength(0);
			vi.advanceTimersToNextFrame();
			live2.flushNow();
			live3.flushNow();
			expect(store1.issues.has("I11")).toBe(true);
			expect(store2.issues.has("I11")).toBe(true);
			expect(store3.issues.has("I11")).toBe(true);
			for (const live of [live2, live3]) expect(live.getActorEvents("agent1").map(event => event.text)).toEqual(["firstsecondthird"]);
			peer.close();
			emit("discard on stop");

			// Leader closes -> exactly 1 follower promotes to leader and holds the single active SSE stream
			tab1.stop();
			vi.advanceTimersByTime(150);
			expect(bus.sent.mock.calls.filter(([msg]) => msg.type === "live_batch")).toHaveLength(2);
			vi.useRealTimers();
			expect(allSources[0]!.closed).toBe(true);
			await vi.waitFor(() => expect(allSources.filter((s) => !s.closed)).toHaveLength(1));
			const activeStream = allSources.find((s) => !s.closed)!;
			activeStream.onopen?.();
			activeStream.emit("sync", JSON.stringify({ seq: 12, op: "upsert", entityType: "issue",
				entityId: "I12", payload: makeIssue("I12") }));
			expect(store2.issues.has("I12")).toBe(true);
			expect(store3.issues.has("I12")).toBe(true);

			tab2.stop();
			tab3.stop();

			// Graceful degradation when BroadcastChannel constructor throws
			const standaloneStore = new SyncStore();
			const standaloneSources: FakeEventSource[] = [];
			const standalone = new SyncEngine({
				store: standaloneStore,
				fetchJson: makeFetch(),
				createEventSource: (url) => { const es = new FakeEventSource(url); standaloneSources.push(es); return es; },
				createChannel: () => { throw new Error("BroadcastChannel blocked"); },
			});
			standalone.start();
			await vi.waitFor(() => expect(standaloneSources).toHaveLength(1));
			standaloneSources[0]!.onopen?.();
			expect(standaloneStore.getConnectionStatus()).toBe("open");
			standalone.stop();
		});

	it("negotiates batch delivery, commits once per tab and recovers internal seq gaps", async () => {
			const bus = new FakeBroadcastBus(), sources: FakeEventSource[] = [], since: string[] = [];
			const stores = [new SyncStore(), new SyncStore()];
			const action = (seq: number) => ({ seq, op: "upsert", entityType: "issue", entityId: `I${seq}`,
				payload: makeIssue(`I${seq}`) });
			const tabs = stores.map(store => new SyncEngine({
				store, live: new LiveLaneStore(), createChannel: bus.createChannel,
				createEventSource: url => { const source = new FakeEventSource(url); sources.push(source); return source; },
				fetchJson: async <T,>(path: string): Promise<T> => {
					if (path === "/api/bootstrap") return makeBootstrap() as T;
					if (!path.startsWith("/api/sync?")) throw new Error(path);
					since.push(new URL(path, "http://localhost").searchParams.get("since")!);
					return { epoch: "ep-i3753", minSeq: 1, seq: 513, hasMore: false, actions: [511, 512, 513].map(action) } as T;
				},
			}));
			try {
				tabs[0]!.start();
				await vi.waitFor(() => expect(sources).toHaveLength(1));
				const source = sources[0]!;
				expect(new URL(source.url, "http://localhost").searchParams.get("batch")).toBe("1");
				source.open();
				tabs[1]!.start();
				await vi.waitFor(() => expect(stores[1]!.getConnectionStatus()).toBe("open"));
				expect(sources).toHaveLength(1);
				const notifications = stores.map(store => { const fn = vi.fn(); store.subscribe(fn); return fn; });
				const burst = JSON.stringify(Array.from({ length: 500 }, (_, i) => action(i + 11)));
				source.emit("sync_batch", burst);
				source.emit("sync_batch", burst);
				for (const store of stores) {
					expect(store.appliedSeq).toBe(510);
					expect(store.issues.size).toBe(500);
				}
				for (const notify of notifications) expect(notify).toHaveBeenCalledOnce();
				expect(since).toEqual([]);
				source.emit("sync_batch", JSON.stringify([action(511), action(513)]));
				expect(stores.map(store => store.appliedSeq)).toEqual([510, 510]);
				await vi.waitFor(() => expect(stores.map(store => store.appliedSeq)).toEqual([513, 513]));
				expect(since).toEqual(["510", "510"]);
				for (const store of stores) expect(store.issues.has("I512")).toBe(true);
			} finally { for (const tab of tabs.reverse()) tab.stop(); }
		});

	it("drops persisted and pending reading, draft and attachment state only when dbEpoch changes", async () => {
			const store = new SyncStore(), key = draftKeyForIssue("I1"), main = draftKeyForThread();
			let dbEpoch = "old";
			const engine = new SyncEngine({
				store, live: new LiveLaneStore(), createChannel: () => null, createEventSource: url => new FakeEventSource(url),
				fetchJson: async <T,>() => makeBootstrap({ dbEpoch, openIssues: [makeIssue("I1")] }) as T,
			});
			const changed = vi.fn(), unsub = subscribeDraft(main, changed);
			try {
				writeDraft(main, "keep until reset");
				engine.start();
				await engine.resync();
				localStorage.setItem("leaf.theme", "dark");
				localStorage.setItem(draftKeyForIssue("I2"), "unmounted");
				saveView("issue:I1", { body: 88 });
				window.dispatchEvent(new Event("pagehide"));
				saveView("main", { body: 99 });
				writeDraft(key, "old I1");
				appendDraftAttachments(key, [{ id: "a", kind: "file", name: "old.txt", url: "/api/files/a" }]);
				const upload = reserveUpload(main, "sending", "old.txt");
				engine.workspaceChanged(dbEpoch);
				await engine.resync();
				expect(readDraft(main)).toBe("keep until reset");
				expect(readView("issue:I1")?.body).toBe(88);
				dbEpoch = "new";
				engine.workspaceChanged(dbEpoch);
				await engine.resync();
				expect(store.dbEpoch).toBe("new");
				expect(readDraft(main)).toBe("");
				expect(changed).toHaveBeenLastCalledWith("");
				expect(readDraft(key)).toBe("");
				expect(readDraft(draftKeyForIssue("I2"))).toBe("");
				expect(readDraftAttachments(key)).toEqual([]);
				expect(upload.signal.aborted).toBe(true);
				expect(readView("issue:I1")).toBeUndefined();
				expect(readView("main")).toBeUndefined();
				window.dispatchEvent(new Event("pagehide"));
				expect(localStorage.getItem("leaf.reading.v1")).toBeNull();
				expect(localStorage.getItem("leaf.theme")).toBe("dark");
				expect(Object.keys(localStorage).filter(k => k.startsWith("leaf:draft") || k.startsWith(
					"leaf:upload:"))).toEqual([]);
			} finally { unsub(); engine.stop(); }
		});

	it("a late tab joining the new DB preserves drafts already created there", () => {
			const first = new SyncStore(), late = new SyncStore();
			const main = draftKeyForThread(), old = makeBootstrap({ dbEpoch: "old" }), next = makeBootstrap({ dbEpoch: "next" });
			first.hydrate(old);
			late.hydrate(old);
			writeDraft(main, "old draft");
			first.hydrate(next);
			expect(readDraft(main)).toBe("");
			writeDraft(main, "new draft");
			late.hydrate(next);
			expect(readDraft(main)).toBe("new draft");
			new SyncStore().hydrate(next);
			expect(readDraft(main)).toBe("new draft");
			new SyncStore().hydrate(makeBootstrap({ dbEpoch: "third" }));
			expect(readDraft(main)).toBe("");
		});

	it("shares a live db_epoch reset and a follower-initiated restore without reusing an old bootstrap", async () => {
			const bus = new FakeBroadcastBus(), sources: FakeEventSource[] = [], stores = [new SyncStore(), new SyncStore()];
			let dbEpoch = "old", bootstraps = 0;
			const tabs = stores.map(store => new SyncEngine({
				store, live: new LiveLaneStore(), createChannel: bus.createChannel,
				createEventSource: url => { const es = new FakeEventSource(url); sources.push(es); return es; },
				fetchJson: async <T,>(path: string) => {
					if (path !== "/api/bootstrap") throw new Error(path);
					bootstraps++;
					return makeBootstrap({ dbEpoch, seq: dbEpoch === "old" ? 900 : 1 }) as T;
				},
			}));
			try {
				tabs[0]!.start();
				await vi.waitFor(() => expect(sources).toHaveLength(1));
				sources[0]!.open();
				tabs[1]!.start();
				await vi.waitFor(() => expect(stores[1]!.getConnectionStatus()).toBe("open"));
				dbEpoch = "empty";
				sources[0]!.emit("db_epoch", JSON.stringify({ dbEpoch }));
				expect(sources[0]!.closed).toBe(true);
				await vi.waitFor(() => expect(stores.map(s => s.dbEpoch)).toEqual(["empty", "empty"]));
				expect(sources).toHaveLength(2);
				sources[1]!.open();
				const obsolete = tabs[1]!.resync();
				dbEpoch = "restored";
				tabs[1]!.workspaceChanged(dbEpoch);
				tabs[0]!.workspaceChanged(dbEpoch);
				await obsolete;
				await vi.waitFor(() => expect(stores.map(s => s.dbEpoch)).toEqual(["restored", "restored"]));
				expect(bootstraps).toBe(7);
				expect(sources).toHaveLength(3);
				expect(sources[2]!.url).toContain("dbEpoch=restored");
				sources[2]!.open();
				sources[2]!.emit("sync", JSON.stringify({ seq: 2, op: "upsert", entityType: "issue",
					entityId: "I1", payload: makeIssue("I1") }));
				expect(stores.map(s => s.appliedSeq)).toEqual([2, 2]);
			} finally { for (const tab of tabs.reverse()) tab.stop(); }
		});

	it("isolates main chat read progress across resets, legacy storage and late storage events", () => {
			const store = new SyncStore(), key = "leaf.mainChatSeen.v1";
			const snapshot = (dbEpoch: string, seq: number) => makeBootstrap({ dbEpoch, seq, recentMessages: [{
				id: "inbox:1", seq, threadId: "main", role: "assistant", text: dbEpoch, senderId: "agent1",
					createdAt: 1_700_000_000_000 + seq,
			}] });
			localStorage.setItem(key, JSON.stringify({ at: 1_900_000_000_000, seq: 999 }));
			store.hydrate(snapshot("old", 99));
			const rail = (selectedIssueId: string | null) => act(() => root.render(<InboxRail store={store}
				selectedIssueId={selectedIssueId} onSelectIssue={() => {}} />));
			const unread = () => container.querySelector("[data-inbox-main-unread]");
			rail("I1");
			expect(unread()).not.toBeNull();
			rail(null);
			const old = localStorage.getItem(key);
			expect(JSON.parse(old!)).toMatchObject({ dbEpoch: "old", seq: 99 });
			rail("I1");
			act(() => store.hydrate(snapshot("new", 1)));
			act(() => window.dispatchEvent(new StorageEvent("storage", { key, newValue: old })));
			expect(unread()).not.toBeNull();
			rail(null);
			expect(JSON.parse(localStorage.getItem(key)!)).toMatchObject({ dbEpoch: "new", seq: 1 });
			rail("I1");
			expect(unread()).toBeNull();
		});

	it("4. view-memory syncs mainChatSeen watermark across tabs via window storage event", () => {
			function Probe() {
				const seen = useMainChatSeen();
				return <div data-seen={`${seen.at}:${seen.seq}`} />;
			}
			act(() => {
				root.render(<Probe />);
			});
			expect(container.querySelector("[data-seen]")?.getAttribute("data-seen")).toBe("0:0");

			// Unrelated key is ignored
			act(() => {
				window.dispatchEvent(new StorageEvent("storage", { key: "other.key", newValue: JSON.stringify(
					{ at: 999, seq: 999 }) }));
			});
			expect(container.querySelector("[data-seen]")?.getAttribute("data-seen")).toBe("0:0");

			// Cross-tab update for leaf.mainChatSeen.v1 updates subscribers immediately
			act(() => {
				window.dispatchEvent(new StorageEvent("storage", { key: "leaf.mainChatSeen.v1",
					newValue: JSON.stringify({ at: 1_700_000_050_000, seq: 42 }) }));
			});
			expect(container.querySelector("[data-seen]")?.getAttribute("data-seen")).toBe("1700000050000:42");
		});

	it(
		"5. MarkdownView renders >16KB documents progressively without synchronous full render or " +
			"busting memo on initial blocks",
		async () => {
			const blockCount = ASYNC_BLOCK_BATCH * 2 + 12; // 60 blocks, > 16KB
			const largeDoc = Array.from(
				{ length: blockCount },
				(_, i) => `Paragraph ${i + 1}: ${"long deliverable report content ".repeat(12)}`,
			).join("\n\n");
			expect(largeDoc.length).toBeGreaterThan(16 * 1024);

			// Control rAF deterministically so we can inspect Frame 1 before async batches append
			const rafQueue: FrameRequestCallback[] = [];
			vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb: FrameRequestCallback) => {
				rafQueue.push(cb);
				return rafQueue.length;
			});

			act(() => {
				root.render(<MarkdownView source={largeDoc} />);
			});

			// Frame 1 MUST only mount the initial batch (24 blocks), NOT all 60 synchronously
			const initialParagraphs = [...container.querySelectorAll("p")];
			expect(initialParagraphs).toHaveLength(ASYNC_BLOCK_BATCH);
			expect(initialParagraphs[0]?.textContent).toContain("Paragraph 1:");
			expect(container.querySelector("[data-markdown-progressive]")).not.toBeNull();

			// Observe mutations on the first rendered block to prove memo(FrozenBlockView) is NEVER busted
			const firstBlockHost = initialParagraphs[0]!.parentElement!;
			let firstBlockMutations = 0;
			const observer = new MutationObserver(() => {
				firstBlockMutations += 1;
			});
			observer.observe(firstBlockHost, { childList: true, subtree: true, characterData: true, attributes: true });

			// Flush progressive rAF frames until all 60 blocks are rendered
			for (let step = 0; step < 10 && rafQueue.length > 0; step++) {
				await act(async () => {
					const pending = rafQueue.splice(0, rafQueue.length);
					for (const cb of pending) cb(performance.now());
					await Promise.resolve();
				});
			}
			observer.disconnect();

			const finalParagraphs = [...container.querySelectorAll("p")];
			expect(finalParagraphs).toHaveLength(blockCount);
			expect(finalParagraphs[blockCount - 1]?.textContent).toContain(`Paragraph ${blockCount}:`);
			expect(container.querySelector("[data-markdown-progressive]")).toBeNull();
			// Exact same DOM nodes + zero mutations on Frame 1 blocks -> ZERO double rendering!
			expect(finalParagraphs[0]).toBe(initialParagraphs[0]);
			expect(firstBlockMutations).toBe(0);
		});

	it("6. InboxRail does NOT light up main-chat running dot when root actor is running an issue turn in liveLane", () => {
			const store = new SyncStore();
			const lane = new LiveLaneStore();
			const NOW = 1_700_000_010_000;
			store.hydrate(
				makeBootstrap({
					actors: [
						{ id: "agent1", name: "Leaf Root", kind: "root", status: "running", issueId: null, updatedAt: NOW },
					],
					openIssues: [makeIssue("I3753", "Console sync fix")],
				}),
			);

			// Root is running an active turn scoped to issue (root.issueId in DB is still null!)
			lane.push({ actorId: "agent1", turnId: "t-issue", kind: "status", text: "running", ts: NOW,
				meta: { issueId: "I3753" } });
			lane.push({ actorId: "agent1", turnId: "t-issue", kind: "thinking", text: "处理工单中", ts: NOW +
				100, meta: { issueId: "I3753" } });
			lane.flushNow();

			act(() => {
				root.render(
					<InboxRail
						selectedIssueId="I3753"
						onSelectIssue={() => {}}
						onSelectMainChat={() => {}}
						store={store}
						liveLane={lane}
					/>,
				);
			});

			// Main chat row MUST NOT show running green dot or "正在处理…" while root works on
			expect(container.querySelector("[data-inbox-main-running]")).toBeNull();
			expect(container.querySelector("[data-inbox-main-chat]")?.textContent).not.toContain("正在处理…");

			// Even right after the issue turn ends (within 5s window before actor row flips idle), still no false dot
			act(() => {
				lane.push({ actorId: "agent1", turnId: "t-issue", kind: "status", text: "completed", ts: NOW +
					500, meta: { issueId: "I3753" } });
				lane.flushNow();
			});
			expect(container.querySelector("[data-inbox-main-running]")).toBeNull();

			// When root actually starts a main-chat turn answering Owner's message (issueId = null, matching
			// mainInputSeq), green dot & "正在处理…" DO appear
			act(() => {
				store.applyAction({
					seq: 11,
					op: "upsert",
					entityType: "message",
					entityId: "inbox:11",
					payload: { id: "inbox:11", seq: 11, threadId: "main", issueId: null, senderId: "user",
						role: "user", text: "检查进度", createdAt: NOW + 900 },
				});
				lane.push({ actorId: "agent1", turnId: "t-main", kind: "status", text: "running", ts: NOW +
					1_000, meta: { issueId: null, mainInputSeq: 11 } });
				lane.flushNow();
			});
			expect(container.querySelector("[data-inbox-main-running]")).not.toBeNull();
			expect(container.querySelector("[data-inbox-main-chat]")?.textContent).toContain("正在处理…");
		});
});
