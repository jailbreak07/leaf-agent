// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { LiveLaneStore } from "@/data/live-lane.ts";
import { SyncEngine } from "@/data/sync-engine.ts";
import { SyncStore } from "@/data/sync-store.ts";
import { FakeEventSource, makeBootstrap } from "../helpers/fixtures.ts";

const ownerRail = { pending: [], recent: [], counts: { pending: 0, pendingNeedsReply: 0, pendingUnread: 0, recent: 0, unread: 0, totalExposed: 0 } };

describe("SyncEngine bootstrap recovery", () => {
	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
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
