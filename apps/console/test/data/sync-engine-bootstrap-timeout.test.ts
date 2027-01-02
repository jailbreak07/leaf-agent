// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { LiveLaneStore } from "@/data/live-lane.ts";
import { SyncEngine } from "@/data/sync-engine.ts";
import { SyncStore } from "@/data/sync-store.ts";
import { FakeEventSource, jsonRes, makeBootstrap, makeIssue } from "../helpers/fixtures.ts";

const ownerRail = { pending: [], recent: [], counts: { pending: 0, pendingNeedsReply: 0, pendingUnread: 0, recent: 0, unread: 0, totalExposed: 0 } };

describe("SyncEngine bootstrap recovery", () => {
	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	it("hydrates a 100-issue window and backfills 250 issues without rewinding live changes or skipping deltas", async () => {
		vi.useFakeTimers();
		const store = new SyncStore();
		const issues = Array.from({ length: 250 }, (_, index) => makeIssue({ id: `I${index + 1}` }));
		const calls: string[] = [];
		let finish!: (response: Response) => void;
		const backfill = new Promise<Response>(resolve => { finish = resolve; });
		vi.spyOn(globalThis, "fetch").mockImplementation(async url => {
			const { pathname, search } = new URL(String(url), location.href);
			calls.push(pathname + search);
			if (pathname === "/api/issues/owner-rail") return jsonRes(ownerRail);
			if (search === "?limit=100") return jsonRes(makeBootstrap({ openIssues: issues.slice(0, 100), hasOlderIssues: true }));
			if (search === "?limit=5000") return backfill;
			throw new Error(pathname + search);
		});
		const engine = new SyncEngine({ store, live: new LiveLaneStore(), createChannel: () => null, createEventSource: url => new FakeEventSource(url) });
		try {
			await engine.resync();
			expect(store.issues.size).toBe(100);
			expect(calls.filter(path => path.startsWith("/api/bootstrap"))).toEqual(["/api/bootstrap?limit=100"]);
			await vi.advanceTimersByTimeAsync(100);
			expect(calls.at(-1)).toBe("/api/bootstrap?limit=5000");
			engine.handleSyncBatch([
				{ seq: 11, entityType: "issue", op: "upsert", entityId: "I2", payload: makeIssue({ id: "I2", title: "New title" }) },
				{ seq: 12, entityType: "issue", op: "upsert", entityId: "I230", payload: makeIssue({ id: "I230", flagged: true }) },
				{ seq: 13, entityType: "issue", op: "delete", entityId: "I251" },
				{ seq: 14, entityType: "issueDep", op: "delete", entityId: "I1->I180" },
			]);
			finish(jsonRes(makeBootstrap({
				seq: 20, openIssues: [...issues, makeIssue({ id: "I251" })],
				issueDeps: [{ id: "I1->I180", blockerId: "I1", blockedId: "I180" }, { id: "I2->I200", blockerId: "I2", blockedId: "I200" }],
			})));
			await vi.waitFor(() => expect(store.getOpenIssues()).toHaveLength(250));
			expect(store.issues.get("I2")?.title).toBe("New title");
			expect(store.issues.get("I230")?.flagged).toBe(true);
			expect(store.issues.has("I251")).toBe(false);
			expect([...store.issueDeps.keys()]).toEqual(["I2->I200"]);
			expect(store.appliedSeq).toBe(14);
			expect(engine.handleSyncBatch([{ seq: 15, entityType: "issue", op: "delete", entityId: "I200" }])).toBe(1);
			expect(store.issues.has("I200")).toBe(false);
		} finally { engine.stop(); }
	});

	it("times out a stalled cold bootstrap, exposes reconnecting, and retries automatically", async () => {
		vi.useFakeTimers();
		const store = new SyncStore();
		const calls: string[] = [];
		const sources: FakeEventSource[] = [];
		let bootstrapCalls = 0;
		let abortedBootstrapCalls = 0;
		const engine = new SyncEngine({
			store,
			live: new LiveLaneStore(),
			createChannel: () => null,
			createEventSource: (url) => { const source = new FakeEventSource(url); sources.push(source); return source; },
			fetchJson: <T,>(path: string, signal?: AbortSignal): Promise<T> => {
				calls.push(path);
				if (path === "/api/issues/owner-rail") return Promise.resolve(ownerRail as T);
				if (path !== "/api/bootstrap") return Promise.reject(new Error(`Unexpected path: ${path}`));
				bootstrapCalls += 1;
				if (bootstrapCalls < 3) return new Promise<T>((_, reject) => signal?.addEventListener("abort", () => { abortedBootstrapCalls += 1; reject(signal.reason); }));
				return Promise.resolve(makeBootstrap({ epoch: "retry-ok" }) as T);
			},
		});
		engine.start();
		await vi.advanceTimersByTimeAsync(8_000);
		expect(store.getConnectionStatus()).toBe("reconnecting");
		await vi.advanceTimersByTimeAsync(500);
		expect(calls.filter((path) => path === "/api/bootstrap")).toHaveLength(2);
		expect(store.getConnectionStatus()).toBe("reconnecting");
		await vi.advanceTimersByTimeAsync(1_500);
		expect(store.getConnectionStatus()).toBe("reconnecting");
		const third = engine.resync();
		await vi.waitFor(() => expect(calls.filter((path) => path === "/api/bootstrap")).toHaveLength(3));
		expect(store.getConnectionStatus()).toBe("reconnecting");
		await third;
		expect(store.getAuthState()).toMatchObject({ checked: true, authenticated: true });
		expect(abortedBootstrapCalls).toBe(2);
		expect(calls[3]).toBe("/api/bootstrap");
		sources.at(-1)?.open();
		expect(store.getConnectionStatus()).toBe("open");
		engine.stop();
	});

	it("manual resync aborts a hung bootstrap when reconnecting and uses a fresh request", async () => {
		const store = new SyncStore();
		let bootstrapCalls = 0;
		let firstAborted = false;
		const engine = new SyncEngine({
			store,
			live: new LiveLaneStore(),
			createChannel: () => null,
			createEventSource: (url) => new FakeEventSource(url),
			fetchJson: <T,>(path: string, signal?: AbortSignal): Promise<T> => {
				if (path === "/api/issues/owner-rail") return Promise.resolve(ownerRail as T);
				if (path !== "/api/bootstrap") return Promise.reject(new Error(`Unexpected path: ${path}`));
				bootstrapCalls += 1;
				if (bootstrapCalls === 1) return new Promise<T>((_, reject) => signal?.addEventListener("abort", () => { firstAborted = true; reject(signal.reason); }));
				return Promise.resolve(makeBootstrap({ epoch: "manual-ok" }) as T);
			},
		});
		engine.start();
		await vi.waitFor(() => expect(bootstrapCalls).toBe(1));
		store.setConnectionStatus("reconnecting");
		await engine.resync();
		expect(firstAborted).toBe(true);
		expect(bootstrapCalls).toBe(2);
		expect(store.getAuthState()).toMatchObject({ checked: true, authenticated: true });
		engine.stop();
	});
});
