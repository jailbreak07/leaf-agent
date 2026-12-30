// @vitest-environment jsdom
import { recordRumSseDisconnect, recordRumSseOpen, flushConsoleRumNow, initConsoleRum } from "@/core/telemetry/rum.ts";
import { fetchArtifactHtmlDoc, prefetchArtifactHtmlDoc } from "@/data/artifact-html-fetch.ts";
import { ColdCache } from "@/data/cold-cache.ts";
import { ArtifactsPane } from "@/features/artifacts/ArtifactsPane.tsx";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

describe("Console prefetch cancellation and RUM visibility timing", () => {
	afterEach(() => {
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
	});

	it("aborts idle prefetches when the ArtifactsPane switches issues", async () => {
		const host = document.createElement("div");
		document.body.appendChild(host);
		const root: Root = createRoot(host);
		const calls: Array<{ url: string; signal: AbortSignal }> = [];
		const fetchImpl = vi.fn((input: RequestInfo | URL, init?: RequestInit) => new Promise<Response>((resolve, reject) => {
			const signal = init?.signal as AbortSignal;
			calls.push({ url: String(input), signal });
			signal.addEventListener("abort", () => reject(new DOMException("The operation was aborted.", "AbortError")), { once: true });
			void resolve;
		})) as unknown as typeof fetch;
		const tabs = [
			{ id: "active", kind: "html" as const, label: "active.html", path: "deliver/active.html" },
			{ id: "stale", kind: "html" as const, label: "stale.html", path: "deliver/stale.html" },
		];
		try {
			act(() => {
				root.render(<ArtifactsPane issueId="old-issue" tabs={tabs} activeTabId="active" cache={new ColdCache()} fetchImpl={fetchImpl} />);
			});
			await new Promise((resolve) => setTimeout(resolve, 25));
			const staleCall = calls.find(({ url }) => url.includes("stale.html"));
			expect(staleCall).toBeDefined();
			act(() => {
				root.render(<ArtifactsPane issueId="new-issue" tabs={tabs} activeTabId="active" cache={new ColdCache()} fetchImpl={fetchImpl} />);
			});
			await new Promise((resolve) => setTimeout(resolve, 0));
			expect(staleCall?.signal.aborted).toBe(true);
		} finally {
			act(() => root.unmount());
			host.remove();
		}
	});

	it("aborts a stale HTML prefetch without cancelling a later demand waiter", async () => {
		const cache = new ColdCache();
		const url = "/api/deliverables/deliver%2Fstale.html/1/page";
		const fetchSignals: AbortSignal[] = [];
		const fetchImpl = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => new Promise<Response>((resolve, reject) => {
			const signal = init?.signal as AbortSignal;
			fetchSignals.push(signal);
			signal.addEventListener("abort", () => reject(new DOMException("The operation was aborted.", "AbortError")), { once: true });
			void resolve;
		})) as unknown as typeof fetch;
		const stale = new AbortController();
		const prefetch = prefetchArtifactHtmlDoc(url, { cache, fetchImpl, signal: stale.signal, version: "old" });
		await Promise.resolve();
		const demandCtrl = new AbortController();
		const demand = fetchArtifactHtmlDoc(url, { cache, fetchImpl, signal: demandCtrl.signal, version: "old" });
		expect(fetchSignals).toHaveLength(1);
		stale.abort();
		await prefetch;
		expect(fetchSignals[0]?.aborted).toBe(false);
		// The demand waiter keeps the shared request alive after the stale caller leaves.
		expect(fetchSignals[0]?.aborted).toBe(false);
		demandCtrl.abort();
		await expect(demand).rejects.toMatchObject({ name: "AbortError" });
	});

	it("excludes hidden-tab suspension from SSE reconnect latency", async () => {
		const posted: Array<Record<string, unknown>> = [];
		vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => {
			posted.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
			return new Response(null, { status: 204 });
		}));
		const dispose = initConsoleRum({ flushIntervalMs: 60_000 });
		const now = vi.spyOn(performance, "now");
		now.mockReturnValue(100);
		recordRumSseDisconnect("sync");
		vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
		document.dispatchEvent(new Event("visibilitychange"));
		now.mockReturnValue(10_000);
		vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
		document.dispatchEvent(new Event("visibilitychange"));
		now.mockReturnValue(10_250);
		recordRumSseOpen();
		expect(await flushConsoleRumNow(false)).toBe(true);
		const reconnects = posted.flatMap((batch) => ((batch.sse as { reconnectLatenciesMs?: number[] } | undefined)?.reconnectLatenciesMs ?? []));
		expect(reconnects).toContain(250);
		expect(reconnects).not.toContain(10150);
		dispose();
	});
});
