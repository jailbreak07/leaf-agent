// @vitest-environment jsdom
import "./setup.ts";
import { transferableAbortController } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readSseEvents, startRealGatewayHarness } from "./helpers/real-gateway.ts";
import { deferred } from "./helpers/async.ts";
import type { HostBridgeEvent } from "@/data/desktop/contracts.ts";
import { DEFAULT_SSE_HEARTBEAT_TIMEOUT_MS, DEFAULT_SSE_WAKE_FOLLOWUP_DELAY_MS } from "@/data/desktop/gateway-events.ts";
import { createGatewayHostBridge } from "@/data/desktop/gateway-host-bridge.ts";
import { createMockEventSourceHarness, jsonRes } from "./helpers/http.ts";

describe("GatewayHostBridge bootstrapped SSE /api/sync/stream lifecycle & reconnect", () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	it("bootstraps since/epoch/dbEpoch via /api/bootstrap, refreshes config on settings_updated, and cleanly re-bootstraps on reset and db_epoch", async () => {
		let bootstrapCalls = 0;
		let settingsCalls = 0;
		const bootResponses = [
			{ seq: 100, epoch: "ep-aaa", dbEpoch: "db-111" },
			{ seq: 250, epoch: "ep-bbb", dbEpoch: "db-222" },
			{ seq: 300, epoch: "ep-ccc", dbEpoch: "db-333" },
		];

		const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
			const url = String(input);
			if (url.endsWith("/api/bootstrap")) {
				const payload = bootResponses[Math.min(bootstrapCalls, bootResponses.length - 1)]!;
				bootstrapCalls += 1;
				return jsonRes(payload);
			}
			if (url.endsWith("/api/settings")) {
				settingsCalls += 1;
				return jsonRes({ ok: true, settings: { "desktop.paused": settingsCalls >= 2 }, models: [] });
			}
			if (url.endsWith("/api/nodes")) {
				return jsonRes({ ok: true, nodes: [] });
			}
			return jsonRes({ ok: true });
		}) as unknown as typeof fetch;

		const { instances: createdEs, EventSourceImpl } = createMockEventSourceHarness();
		const bridge = createGatewayHostBridge({ fetchImpl, eventSourceImpl: EventSourceImpl });

		const events: HostBridgeEvent[] = [];
		const unsub = bridge.subscribe((ev) => events.push(ev));

		await vi.waitFor(() => {
			expect(createdEs.length).toBe(1);
		});
		expect(bootstrapCalls).toBe(1);
		expect(createdEs[0]?.url).toBe("/api/sync/stream?since=100&epoch=ep-aaa&dbEpoch=db-111");
		expect(createdEs[0]?.init).toEqual({ withCredentials: true });
		expect(createdEs[0]?.listeners.has("sync")).toBe(true);
		expect(createdEs[0]?.listeners.has("settings_updated")).toBe(true);
		expect(createdEs[0]?.listeners.has("db_epoch")).toBe(true);
		expect(createdEs[0]?.listeners.has("reset")).toBe(true);
		expect(createdEs[0]?.listeners.has("delta")).toBe(false);

		// Entity sync frames keep heartbeat alive without triggering spurious config reloads.
		createdEs[0]!.emit("sync");
		expect(settingsCalls).toBe(0);

		// settings_updated triggers a config refresh.
		createdEs[0]!.emit("settings_updated", JSON.stringify({ keys: ["desktop.paused"] }));
		await vi.waitFor(() => {
			expect(events.some((e) => e.type === "config")).toBe(true);
		});
		expect(settingsCalls).toBe(1);

		// Real 'reset' event immediately closes stale stream and re-bootstraps with fresh since/epoch/dbEpoch
		createdEs[0]!.emit("reset");
		expect(createdEs[0]?.closed).toBe(true);
		await vi.waitFor(() => {
			expect(createdEs.length).toBe(2);
		});
		expect(bootstrapCalls).toBe(2);
		expect(createdEs[1]?.url).toBe("/api/sync/stream?since=250&epoch=ep-bbb&dbEpoch=db-222");
		expect(createdEs[1]?.closed).toBe(false);

		// 'db_epoch' event also closes stale stream and re-bootstraps with the new dbEpoch.
		createdEs[1]!.emit("open");
		createdEs[1]!.emit("db_epoch", JSON.stringify({ dbEpoch: "db-333" }));
		expect(createdEs[1]?.closed).toBe(true);
		await vi.waitFor(() => {
			expect(createdEs.length).toBe(3);
		});
		expect(bootstrapCalls).toBe(3);
		expect(createdEs[2]?.url).toBe("/api/sync/stream?since=300&epoch=ep-ccc&dbEpoch=db-333");
		expect(createdEs[2]?.closed).toBe(false);

		unsub();
		expect(createdEs[2]?.closed).toBe(true);
	});

	it("aborts in-flight /api/bootstrap without leaking EventSource when unsubscribed before bootstrap resolves", async () => {
		let resolveBootstrap!: (res: Response) => void;
		const fetchImpl = vi.fn(
			() =>
				new Promise<Response>((resolve) => {
					resolveBootstrap = resolve;
				}),
		) as unknown as typeof fetch;

		const { instances: createdEs, EventSourceImpl } = createMockEventSourceHarness();
		const bridge = createGatewayHostBridge({ fetchImpl, eventSourceImpl: EventSourceImpl });

		const unsub = bridge.subscribe(() => {});
		unsub();
		resolveBootstrap(jsonRes({ seq: 5, epoch: "ep-late" }));
		await new Promise((r) => setTimeout(r, 20));
		expect(createdEs.length).toBe(0);
	});

	it("ignores sync and sync_batch entity frames and only refreshes config on settings_updated", async () => {
		let settingsCalls = 0;
		const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
			const url = String(input);
			if (url.endsWith("/api/bootstrap")) return jsonRes({ seq: 42, epoch: "ep-batch", dbEpoch: "db-batch" });
			if (url.endsWith("/api/settings")) {
				settingsCalls += 1;
				return jsonRes({ ok: true, settings: { "desktop.paused": true }, models: [] });
			}
			if (url.endsWith("/api/nodes")) return jsonRes({ ok: true, nodes: [] });
			return jsonRes({ ok: true });
		}) as unknown as typeof fetch;

		const { instances: createdEs, EventSourceImpl } = createMockEventSourceHarness();
		const bridge = createGatewayHostBridge({ fetchImpl, eventSourceImpl: EventSourceImpl });

		const events: HostBridgeEvent[] = [];
		const unsub = bridge.subscribe((ev) => events.push(ev));

		await vi.waitFor(() => {
			expect(createdEs.length).toBe(1);
		});
		expect(createdEs[0]!.listeners.has("sync_batch")).toBe(true);
		expect(createdEs[0]!.listeners.has("settings_updated")).toBe(true);

		createdEs[0]!.emit("sync", JSON.stringify({ entityType: "message" }));
		createdEs[0]!.emit("sync_batch", JSON.stringify([{ entityType: "issue" }, { entityType: "actor" }]));
		expect(settingsCalls).toBe(0);
		createdEs[0]!.emit("settings_updated", JSON.stringify({ keys: ["nodes"] }));
		await vi.waitFor(() => {
			expect(events.some((e) => e.type === "config")).toBe(true);
		});
		expect(settingsCalls).toBe(1);

		unsub();
		expect(createdEs[0]!.closed).toBe(true);
	});

	it("reconnects with exponential backoff on EventSource error and recovers after constructor throw", async () => {
		vi.useFakeTimers();
		let bootstrapCalls = 0;
		let settingsCalls = 0;
		const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
			const url = String(input);
			if (url.endsWith("/api/bootstrap")) {
				bootstrapCalls += 1;
				return jsonRes({ seq: bootstrapCalls * 10, epoch: `ep-${bootstrapCalls}` });
			}
			if (url.endsWith("/api/settings")) {
				settingsCalls += 1;
				return jsonRes({ ok: true, settings: {}, models: [] });
			}
			if (url.endsWith("/api/nodes")) return jsonRes({ ok: true, nodes: [] });
			return jsonRes({ ok: true });
		}) as unknown as typeof fetch;

		const { instances: createdEs, EventSourceImpl } = createMockEventSourceHarness({ throwOnCreateCount: 1 });
		const bridge = createGatewayHostBridge({ fetchImpl, eventSourceImpl: EventSourceImpl });

		const events: HostBridgeEvent[] = [];
		const unsub = bridge.subscribe((ev) => events.push(ev));

		// Attempt 1: /api/bootstrap succeeds, EventSource constructor throws -> schedules 500ms retry
		await vi.advanceTimersByTimeAsync(0);
		expect(bootstrapCalls).toBe(1);
		expect(createdEs.length).toBe(0);

		// Before 500ms, no retry yet
		await vi.advanceTimersByTimeAsync(499);
		expect(bootstrapCalls).toBe(1);

		// At 500ms, retries bootstrap and opens EventSource #1 (and refreshes config after error recovery)
		await vi.advanceTimersByTimeAsync(1);
		expect(bootstrapCalls).toBe(2);
		expect(createdEs.length).toBe(1);
		expect(createdEs[0]!.url).toBe("/api/sync/stream?since=20&epoch=ep-2");
		expect(settingsCalls).toBeGreaterThanOrEqual(1);

		// Simulate immediate onerror BEFORE open -> backoff continues exponentially (1000ms)
		// Also fire both onerror and error listener (matching browsers) to verify deduplication
		createdEs[0]!.onerror?.(new Event("error"));
		createdEs[0]!.emit("error");
		expect(createdEs[0]!.closed).toBe(true);

		await vi.advanceTimersByTimeAsync(999);
		expect(bootstrapCalls).toBe(2);
		await vi.advanceTimersByTimeAsync(1);
		expect(bootstrapCalls).toBe(3);
		expect(createdEs.length).toBe(2);
		expect(createdEs[1]!.url).toBe("/api/sync/stream?since=30&epoch=ep-3");

		// Once stream emits 'open' (alive), backoff resets back to 500ms on a subsequent error
		createdEs[1]!.emit("open");
		createdEs[1]!.emit("error");
		expect(createdEs[1]!.closed).toBe(true);

		await vi.advanceTimersByTimeAsync(500);
		expect(bootstrapCalls).toBe(4);
		expect(createdEs.length).toBe(3);
		expect(createdEs[2]!.url).toBe("/api/sync/stream?since=40&epoch=ep-4");

		// Unsubscribing while a reconnect timer is pending cancels cleanly without creating another EventSource
		createdEs[2]!.onerror?.(new Event("error"));
		unsub();
		await vi.advanceTimersByTimeAsync(20_000);
		expect(bootstrapCalls).toBe(4);
		expect(createdEs.length).toBe(3);
	});

	it("ignores Gateway message streams and batch replay, then refreshes once on settings_updated", async () => {
		const gw = await startRealGatewayHarness();
		// Node fetch rejects jsdom's AbortSignal.
		vi.stubGlobal("AbortController", transferableAbortController().constructor);
		gw.seedActor({ id: "root", kind: "root", name: "Master", status: "idle" });
		const { instances, EventSourceImpl } = createMockEventSourceHarness();
		const fetchImpl = vi.fn(gw.fetch);
		const bridge = createGatewayHostBridge({ apiBase: gw.baseUrl, fetchImpl, eventSourceImpl: EventSourceImpl });
		const events: HostBridgeEvent[] = [];
		const unsub = bridge.subscribe((ev) => events.push(ev));
		try {
			await vi.waitFor(() => expect(instances).toHaveLength(1));
			const es = instances[0]!;
			const reads = () => fetchImpl.mock.calls.map(([url]) => new URL(String(url)).pathname).filter(path => path !== "/api/bootstrap");
			for (let i = 0; i < 3; i++) {
				const res = await gw.fetch("/api/say", {
					method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "hello " + i }),
				});
				expect(res.status).toBe(200);
			}
			// Replay the same contiguous actions with and without Gateway batching.
			for (const batch of [false, true]) {
				const frames = await readSseEvents(es.url + (batch ? "&batch=1" : ""), {
					count: batch ? 1 : 3, predicate: frame => frame.event === (batch ? "sync_batch" : "sync"),
				});
				expect(frames).toHaveLength(batch ? 1 : 3);
				for (const { event, data } of frames) {
					expect(Array.isArray(data)).toBe(batch);
					expect(batch ? data : [data]).toEqual(expect.arrayContaining([expect.objectContaining({ entityType: "message" })]));
					es.emit(event, JSON.stringify(data));
				}
			}
			expect(reads()).toEqual([]);
			expect(events).toEqual([]);

			const connected = deferred<void>();
			const live = readSseEvents(es.url, {
				count: 1, onConnected: () => connected.resolve(), predicate: frame => frame.event === "settings_updated",
			});
			await Promise.race([connected.promise, live]);
			const res = await gw.fetch("/api/settings", {
				method: "PUT", headers: { "content-type": "application/json" },
				body: JSON.stringify({ settings: { "desktop.paused": true } }),
			});
			expect(res.status).toBe(200);
			const [frame] = await live;
			expect(frame?.data).toMatchObject({ keys: ["desktop.paused"] });
			es.emit(frame!.event, JSON.stringify(frame!.data));
			await vi.waitFor(() => expect(events).toHaveLength(1));
			expect(events[0]).toMatchObject({ type: "config", config: { paused: true } });
			expect(reads().sort()).toEqual(["/api/nodes", "/api/settings"]);
		} finally {
			unsub();
			vi.unstubAllGlobals();
			await gw.cleanup();
		}
	});

	it("trips 37.5s ping inactivity watchdog to recover silently half-open SSE streams after sleep", async () => {
		vi.useFakeTimers();
		expect(DEFAULT_SSE_HEARTBEAT_TIMEOUT_MS).toBe(37_500);
		let bootstrapCalls = 0;
		let settingsCalls = 0;
		const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
			const url = String(input);
			if (url.endsWith("/api/bootstrap")) {
				bootstrapCalls += 1;
				return jsonRes({ seq: bootstrapCalls * 100, epoch: `ep-wd-${bootstrapCalls}` });
			}
			if (url.endsWith("/api/settings")) {
				settingsCalls += 1;
				return jsonRes({ ok: true, settings: {}, models: [] });
			}
			if (url.endsWith("/api/nodes")) return jsonRes({ ok: true, nodes: [] });
			return jsonRes({ ok: true });
		}) as unknown as typeof fetch;

		const { instances: createdEs, EventSourceImpl } = createMockEventSourceHarness();
		const bridge = createGatewayHostBridge({ fetchImpl, eventSourceImpl: EventSourceImpl });
		const unsub = bridge.subscribe(() => {});

		await vi.advanceTimersByTimeAsync(0);
		expect(createdEs.length).toBe(1);
		createdEs[0]!.emit("open");

		// Periodic 15s pings keep resetting the 37.5s watchdog without reconnecting
		await vi.advanceTimersByTimeAsync(20_000);
		createdEs[0]!.emit("ping");
		await vi.advanceTimersByTimeAsync(20_000);
		createdEs[0]!.emit("ping");
		expect(createdEs.length).toBe(1);
		expect(createdEs[0]!.closed).toBe(false);

		// Simulate 37.5s of dead TCP silence (sleep/NAT drop with zero RST) -> watchdog closes & re-bootstraps
		await vi.advanceTimersByTimeAsync(37_499);
		expect(createdEs.length).toBe(1);
		await vi.advanceTimersByTimeAsync(1);
		expect(createdEs[0]!.closed).toBe(true);
		expect(bootstrapCalls).toBe(2);
		expect(createdEs.length).toBe(2);
		expect(createdEs[1]!.url).toBe("/api/sync/stream?since=200&epoch=ep-wd-2");
		expect(settingsCalls).toBeGreaterThanOrEqual(1);

		unsub();
		expect(createdEs[1]!.closed).toBe(true);
	});

	it("reconnects on visibilitychange/online wake and runs a 2s delayed follow-up probe when TUN/Tailscale keeps navigator.onLine true before Wi-Fi associates", async () => {
		vi.useFakeTimers();
		expect(DEFAULT_SSE_WAKE_FOLLOWUP_DELAY_MS).toBe(2_000);
		let networkReady = true;
		let bootstrapCalls = 0;
		let settingsCalls = 0;

		const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
			const url = String(input);
			if (!networkReady) {
				throw new Error("ENETUNREACH: Wi-Fi still associating behind Clash TUN");
			}
			if (url.endsWith("/api/bootstrap")) {
				bootstrapCalls += 1;
				return jsonRes({ seq: bootstrapCalls * 10, epoch: `ep-wake-${bootstrapCalls}` });
			}
			if (url.endsWith("/api/settings")) {
				settingsCalls += 1;
				return jsonRes({ ok: true, settings: {}, models: [] });
			}
			if (url.endsWith("/api/nodes")) return jsonRes({ ok: true, nodes: [] });
			return jsonRes({ ok: true });
		}) as unknown as typeof fetch;

		const origOnLine = Object.getOwnPropertyDescriptor(navigator, "onLine");
		const origVis = Object.getOwnPropertyDescriptor(document, "visibilityState");
		// Clash TUN / Tailscale utun keeps navigator.onLine === true continuously
		Object.defineProperty(navigator, "onLine", { configurable: true, get: () => true });
		Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "visible" });

		try {
			const { instances: createdEs, EventSourceImpl } = createMockEventSourceHarness();
			const bridge = createGatewayHostBridge({ fetchImpl, eventSourceImpl: EventSourceImpl });
			const unsub = bridge.subscribe(() => {});

			await vi.advanceTimersByTimeAsync(0);
			expect(createdEs.length).toBe(1);
			createdEs[0]!.emit("open");

			// Laptop wakes at t=0 while physical Wi-Fi is still disconnected (t=0..1800ms)
			networkReady = false;
			document.dispatchEvent(new Event("visibilitychange"));
			expect(createdEs[0]!.closed).toBe(true);

			// t=0 immediate reconnect + 500ms + 1000ms retries fail -> backoff timer sits at +2000ms (t=3500ms)
			await vi.advanceTimersByTimeAsync(1_800);
			expect(createdEs.length).toBe(1);

			// Physical Wi-Fi associates at t=1800ms (no 'online' event because navigator.onLine never left true!)
			networkReady = true;

			// At t=2000ms (+200ms), the 2s delayed wake follow-up probe preempts backoff and connects immediately
			await vi.advanceTimersByTimeAsync(200);
			expect(createdEs.length).toBe(2);
			expect(createdEs[1]!.closed).toBe(false);
			expect(settingsCalls).toBeGreaterThanOrEqual(1);
			createdEs[1]!.emit("open");

			// Window 'online' event also reconnects cleanly without tearing down again at +2s once healthy
			window.dispatchEvent(new Event("online"));
			await vi.advanceTimersByTimeAsync(0);
			expect(createdEs[1]!.closed).toBe(true);
			expect(createdEs.length).toBe(3);
			createdEs[2]!.emit("open");

			await vi.advanceTimersByTimeAsync(2_500);
			expect(createdEs.length).toBe(3);
			expect(createdEs[2]!.closed).toBe(false);

			unsub();
		} finally {
			if (origOnLine) Object.defineProperty(navigator, "onLine", origOnLine);
			if (origVis) Object.defineProperty(document, "visibilityState", origVis);
		}
	});
});
