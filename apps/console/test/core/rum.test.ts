// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	consumeRumIssueSwitch,
	flushConsoleRumNow,
	initConsoleRum,
	markRumIssueSwitch,
	recordRumError,
	recordRumReconnectBanner,
	recordRumSseDisconnect,
	recordRumSseOpen,
	recordRumUx,
	setRumAuthState,
} from "../../src/core/telemetry/rum.ts";

describe("Console passive RUM collector", () => {
	let dispose: (() => void) | null = null;

	afterEach(() => {
		dispose?.();
		dispose = null;
		setRumAuthState(true);
		vi.restoreAllMocks();
	});

	it("collects SSE reconnects, redacted errors, and resource serverTiming, and flushes <4KB JSON silently", async () => {
		const posted: Array<{ url: string; body: Record<string, unknown> }> = [];
		vi.stubGlobal(
			"fetch",
			vi.fn(async (url: string, init?: RequestInit) => {
				posted.push({ url, body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown> });
				return new Response(null, { status: 204 });
			}),
		);
		vi.spyOn(performance, "getEntriesByType").mockImplementation((type: string) => {
			if (type === "resource") {
				return [
					{
						name: "http://127.0.0.1:3140/api/issues/I42?token=secret123",
						startTime: 100,
						duration: 42.5,
						serverTiming: [{ name: "total", duration: 6.25 }],
					},
					{
						name: "http://127.0.0.1:3140/api/telemetry/client",
						startTime: 110,
						duration: 5,
					},
				] as unknown as PerformanceEntryList;
			}
			return [] as unknown as PerformanceEntryList;
		});

		dispose = initConsoleRum({ resolveUrl: (p) => `http://127.0.0.1:3140${p}`, flushIntervalMs: 60_000 });
		recordRumSseDisconnect();
		recordRumSseOpen();
		recordRumError("window.error", new TypeError("secret user message token=xyz"), "http://localhost/assets/app.js?tok=1", 42);
		recordRumError("window.error", new TypeError("different message"), "http://localhost/assets/app.js?tok=2", 42);

		const ok = await flushConsoleRumNow(false);
		expect(ok).toBe(true);
		expect(posted).toHaveLength(1);
		expect(posted[0]!.url).toBe("http://127.0.0.1:3140/api/telemetry/client");

		const body = posted[0]!.body as Record<string, any>;
		expect(body.api).toEqual([{ route: "/api/issues/:id", clientMs: 42.5, serverTotalMs: 6.25 }]);
		expect(body.sse.disconnects).toBe(1);
		expect(body.sse.reconnectLatenciesMs).toHaveLength(1);
		expect(body.errors).toEqual([{ fingerprint: "window.error:TypeError@app.js:42", count: 2 }]);
		expect(JSON.stringify(body)).not.toContain("secret user message");
		expect(JSON.stringify(body)).not.toContain("secret123");
	});

	it("silently no-ops on network errors without throwing or logging console.error", async () => {
		const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("network down"); }));
		dispose = initConsoleRum({ flushIntervalMs: 60_000 });
		recordRumError("react.boundary", new RangeError("boom"));
		const ok = await flushConsoleRumNow(false);
		expect(ok).toBe(false);
		expect(errSpy).not.toHaveBeenCalled();
	});

	it("B1: never re-ingests 250 historical boot entries after 600 observer entries and stays idle on 2nd flush", async () => {
		const posted: Array<Record<string, any>> = [];
		vi.stubGlobal(
			"fetch",
			vi.fn(async (_url: string, init?: RequestInit) => {
				posted.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, any>);
				return new Response(null, { status: 204 });
			}),
		);

		let resourceObserverCb: ((list: PerformanceObserverEntryList) => void) | null = null;
		class MockPerformanceObserver {
			private readonly cb: (list: PerformanceObserverEntryList) => void;
			constructor(cb: (list: PerformanceObserverEntryList) => void) { this.cb = cb; }
			observe(opts: PerformanceObserverInit) { if (opts.type === "resource") resourceObserverCb = this.cb; }
			disconnect() {}
		}
		vi.stubGlobal("PerformanceObserver", MockPerformanceObserver);

		const bootEntries = Array.from({ length: 250 }, (_, i) => ({
			name: `http://127.0.0.1:3140/api/boot-route-${i}`,
			startTime: 10 + i,
			duration: 12,
			serverTiming: [{ name: "total", duration: 2 }],
		})) as unknown as PerformanceEntry[];
		vi.spyOn(performance, "getEntriesByType").mockImplementation((type: string) =>
			type === "resource" ? (bootEntries as unknown as PerformanceEntryList) : ([] as unknown as PerformanceEntryList),
		);

		dispose = initConsoleRum({ resolveUrl: (p) => `http://127.0.0.1:3140${p}`, flushIntervalMs: 60_000 });
		expect(await flushConsoleRumNow(false)).toBe(true);
		expect(posted).toHaveLength(1);

		expect(resourceObserverCb).not.toBeNull();
		for (let i = 0; i < 600; i += 1) {
			const obsEntry = {
				name: "http://127.0.0.1:3140/api/live-poll",
				startTime: 5000 + i,
				duration: 9,
				serverTiming: [{ name: "total", duration: 1 }],
			} as unknown as PerformanceEntry;
			resourceObserverCb!({ getEntries: () => [obsEntry] } as unknown as PerformanceObserverEntryList);
		}

		// 1st idle flush drains observer samples only (zero re-ingested boot-route-* entries)
		expect(await flushConsoleRumNow(false)).toBe(true);
		expect(posted).toHaveLength(2);
		const idle1Routes = (posted[1]!.api as Array<{ route: string }>).map((a) => a.route);
		expect(idle1Routes.length).toBeGreaterThan(0);
		expect(idle1Routes.every((r) => r === "/api/live-poll")).toBe(true);

		// 2nd idle flush sends NOTHING
		expect(await flushConsoleRumNow(false)).toBe(false);
		expect(posted).toHaveLength(2);

		// Even if resource buffer shrinks (e.g., clearResourceTimings) containing seen entry objects, WeakSet dedup skips them
		bootEntries.length = 10;
		expect(await flushConsoleRumNow(false)).toBe(false);
		expect(posted).toHaveLength(2);
	});

	it("retains a visible banner's cause across a flush and a later brief disconnect", async () => {
		const posted: Array<Record<string, any>> = [];
		vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => {
			posted.push(JSON.parse(String(init?.body)));
			return new Response(null, { status: 204 });
		}));
		dispose = initConsoleRum({ flushIntervalMs: 60_000 });
		recordRumSseDisconnect("firststream", "server_drain");
		recordRumSseDisconnect("nextstream", "transport");
		await flushConsoleRumNow();
		expect(posted[0]?.sse).toMatchObject({ disconnects: 1, last: { stream: "firststream", cause: "server_drain" } });
		recordRumReconnectBanner();
		recordRumSseOpen();
		recordRumSseDisconnect("laststream", "offline");
		recordRumSseOpen();
		await flushConsoleRumNow();
		expect(posted[1]?.sse).toMatchObject({
			disconnects: 1, visibleBanners: 1, lastBanner: { stream: "firststream", cause: "server_drain" },
			last: { stream: "laststream", cause: "offline" },
		});
		expect(posted[1]?.sse.reconnectLatenciesMs).toHaveLength(2);
	});

	it("caps long actor subroutes <=80 chars, normalizes notes/record, and clears SSE disconnect timer on logout", async () => {
		const posted: Array<Record<string, any>> = [];
		vi.stubGlobal(
			"fetch",
			vi.fn(async (_url: string, init?: RequestInit) => {
				posted.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, any>);
				return new Response(null, { status: 204 });
			}),
		);
		const longSub = "a".repeat(200);
		vi.spyOn(performance, "getEntriesByType").mockImplementation((type: string) => {
			if (type !== "resource") return [] as unknown as PerformanceEntryList;
			return [
				{ name: `http://127.0.0.1:3140/api/actors/del-1/${longSub}`, startTime: 1, duration: 10 },
				{ name: "http://127.0.0.1:3140/api/notes/note-secret-42/edit", startTime: 2, duration: 11 },
				{ name: "http://127.0.0.1:3140/api/record/private-rec", startTime: 3, duration: 12 },
			] as unknown as PerformanceEntryList;
		});

		dispose = initConsoleRum({ flushIntervalMs: 60_000 });
		recordRumSseDisconnect();
		setRumAuthState(false); // LoginGate idle must clear sseDisconnectedAt
		setRumAuthState(true);
		recordRumSseOpen();

		expect(await flushConsoleRumNow(false)).toBe(true);
		expect(posted).toHaveLength(1);
		const routes = (posted[0]!.api as Array<{ route: string }>).map((a) => a.route);
		expect(routes[0]!.length).toBeLessThanOrEqual(80);
		expect(routes[0]!.startsWith("/api/actors/:id/")).toBe(true);
		expect(routes[1]).toBe("/api/notes/:id");
		expect(routes[2]).toBe("/api/record/:name");
		expect(posted[0]!.sse).toEqual({ disconnects: 1 });
	});

	it("collects UX timings with size tiers, auto-flushes on batch cap, and never leaks issue IDs or retries on HTTP 400", async () => {
		const posted: Array<Record<string, any>> = [];
		let status = 204;
		vi.stubGlobal(
			"fetch",
			vi.fn(async (_url: string, init?: RequestInit) => {
				posted.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, any>);
				return new Response(null, { status });
			}),
		);
		dispose = initConsoleRum({ resolveUrl: (p) => `http://127.0.0.1:3140${p}`, flushIntervalMs: 60_000 });

		markRumIssueSwitch("ISSUE-PRIVATE-99");
		const switchMs = consumeRumIssueSwitch("ISSUE-PRIVATE-99");
		expect(switchMs).not.toBeNull();
		expect(consumeRumIssueSwitch("ISSUE-PRIVATE-99")).toBeNull();

		recordRumUx("artifact.open", 88.456, "html", 200_000);
		recordRumUx("issue.switch", switchMs ?? 12);
		recordRumUx("bootstrap", 145.2, "cold");

		expect(await flushConsoleRumNow(false)).toBe(true);
		expect(posted).toHaveLength(1);
		expect(posted[0]!.ux).toEqual([
			{ op: "artifact.open", ms: 88.46, kind: "html", size: "m" },
			{ op: "issue.switch", ms: expect.any(Number) },
			{ op: "bootstrap", ms: 145.2, kind: "cold" },
		]);
		expect(JSON.stringify(posted[0])).not.toContain("ISSUE-PRIVATE-99");

		// Auto-flush triggers once UX batch reaches threshold (12)
		for (let i = 0; i < 12; i += 1) recordRumUx("artifact.open", 10 + i, "md", 4096);
		await Promise.resolve();
		expect(posted).toHaveLength(2);
		expect(posted[1]!.ux).toHaveLength(12);
		expect(posted[1]!.ux[0].size).toBe("xs");

		// HTTP 400 drops batch cleanly without infinite restore loop
		status = 400;
		recordRumUx("issue.switch", 40);
		expect(await flushConsoleRumNow(false)).toBe(false);
		expect(await flushConsoleRumNow(false)).toBe(false);
	});
});
