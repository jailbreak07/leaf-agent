// @vitest-environment jsdom
import { recordRumSseDisconnect, recordRumSseOpen, flushConsoleRumNow, initConsoleRum } from "@/core/telemetry/rum.ts";
import { fetchArtifactHtmlDoc, prefetchArtifactHtmlDoc } from "@/data/artifact-html-fetch.ts";
import { coldCache, ColdCache } from "@/data/cold-cache.ts";
import { HoverPrefetchController, issueDetailCacheKey, issueDetailPath } from "@/data/issue-feeds.ts";
import { SyncStore } from "@/data/sync-store.ts";
import { ArtifactsPane } from "@/features/artifacts/ArtifactsPane.tsx";
import { InboxRail } from "@/features/workbench/InboxRail.tsx";
import { fireEvent } from "@testing-library/react";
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

	it("aborts InboxRail hover prefetches on leave/re-hover/click and caps concurrent hover prefetches to <= 1", async () => {
		vi.useFakeTimers();
		coldCache.clear();
		const host = document.createElement("div");
		document.body.appendChild(host);
		const root: Root = createRoot(host);
		const store = new SyncStore();
		const now = Date.now();
		const items = Array.from({ length: 6 }, (_, i) => ({
			id: `T${i + 1}`,
			num: i + 1,
			title: `Issue ${i + 1}`,
			status: "doing",
			priority: 2,
			projectId: null,
			assigneeId: null,
			deferUntil: null,
			createdBy: "agent1",
			createdAt: now - i * 1000,
			updatedAt: now - i * 1000,
			section: "pending" as const,
			openRequestCount: 0,
			openRequests: [],
			latestOpenRequestAt: 0,
			attentionKind: "unread" as const,
			isUnread: true,
			hasUnreadDeliverable: false,
			manualUnread: false,
			latestVisibleSeq: 1,
			lastReadSeq: 0,
			lastReadAt: 0,
			starred: false,
			ownerExposedAt: now - i * 1000,
			lastActivityAt: now - i * 1000,
			latestClose: null,
			result: null,
		}));
		const railCounts = {
			pending: items.length,
			pendingNeedsReply: 0,
			pendingUnread: items.length,
			recent: 0,
			unread: items.length,
			totalExposed: items.length,
		};
		store.setOwnerRail({
			pending: items,
			recent: [],
			counts: railCounts,
		});

		let activePrefetches = 0;
		let peakConcurrent = 0;
		const calls: Array<{ url: string; signal: AbortSignal }> = [];
		const fetchImpl = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			if (url.includes("/api/issues/owner-rail")) {
				return Promise.resolve(new Response(JSON.stringify({ pending: items, recent: [], counts: railCounts }), { status: 200, headers: { "content-type": "application/json" } }));
			}
			return new Promise<Response>((_resolve, reject) => {
				const signal = init?.signal as AbortSignal;
				calls.push({ url, signal });
				activePrefetches += 1;
				peakConcurrent = Math.max(peakConcurrent, activePrefetches);
				signal.addEventListener("abort", () => {
					activePrefetches = Math.max(0, activePrefetches - 1);
					reject(new DOMException("The operation was aborted.", "AbortError"));
				}, { once: true });
			});
		}) as unknown as typeof fetch;

		const selected: string[] = [];
		try {
			act(() => {
				root.render(
					<InboxRail
						store={store}
						selectedIssueId={null}
						onSelectIssue={(id) => selected.push(id)}
						fetchImpl={fetchImpl}
					/>,
				);
			});

			// Hover across 5 slow issues for 90ms each (even without pointerleave on the 5th before clicking the 6th)
			for (let i = 1; i <= 5; i += 1) {
				const btn = host.querySelector<HTMLButtonElement>(`[data-inbox-item="T${i}"]`)!;
				expect(btn).not.toBeNull();
				act(() => {
					fireEvent.pointerEnter(btn);
				});
				await act(async () => {
					await vi.advanceTimersByTimeAsync(90);
				});
				expect(peakConcurrent).toBeLessThanOrEqual(1);
				expect(activePrefetches).toBe(1);
				if (i < 5) {
					act(() => {
						fireEvent.pointerLeave(btn);
					});
					expect(activePrefetches).toBe(0);
				}
			}

			// 5th hover is still in flight; clicking the 6th item immediately aborts it before click navigation runs
			expect(calls).toHaveLength(5);
			expect(activePrefetches).toBe(1);
			const targetBtn = host.querySelector<HTMLButtonElement>('[data-inbox-item="T6"]')!;
			act(() => {
				fireEvent.pointerDown(targetBtn);
				targetBtn.click();
			});
			expect(activePrefetches).toBe(0);
			expect(calls.every((c) => c.signal.aborted)).toBe(true);
			expect(selected).toEqual(["T6"]);
		} finally {
			act(() => root.unmount());
			host.remove();
			coldCache.clear();
			vi.useRealTimers();
		}
	});

	it("hands off an in-flight hover prefetch to the clicked issue demand fetch without cancelling the demand waiter", async () => {
		vi.useFakeTimers();
		const cache = new ColdCache();
		const ctrl = new HoverPrefetchController();
		const signals: AbortSignal[] = [];
		let resolveResp!: (res: Response) => void;
		const fetchImpl = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => new Promise<Response>((resolve, reject) => {
			const signal = init?.signal as AbortSignal;
			signals.push(signal);
			resolveResp = resolve;
			signal.addEventListener("abort", () => reject(new DOMException("The operation was aborted.", "AbortError")), { once: true });
		})) as unknown as typeof fetch;

		try {
			ctrl.schedule("T1", { cache, fetchImpl, includeReplies: true, delayMs: 65 });
			await vi.advanceTimersByTimeAsync(70);
			expect(signals).toHaveLength(1);
			expect(signals[0]?.aborted).toBe(false);

			// Hovering T2 without cancelling T1 still aborts T1 immediately (<= 1 concurrent)
			ctrl.schedule("T2", { cache, fetchImpl, includeReplies: true, delayMs: 65 });
			expect(signals[0]?.aborted).toBe(true);
			await vi.advanceTimersByTimeAsync(70);
			expect(signals).toHaveLength(2);
			expect(signals[1]?.aborted).toBe(false);

			// Clicking T2 promotes T2 and lets IssueDetailPane join the existing flight
			ctrl.yieldToSelection("T2");
			const demandCtrl = new AbortController();
			const demand = cache.fetchJson<{ id: string }>(issueDetailCacheKey("T2", true), issueDetailPath("T2", true), {
				fetchImpl,
				signal: demandCtrl.signal,
			});
			expect(signals).toHaveLength(2);

			// Hover release timer fires, but the shared flight stays alive for the demand waiter
			await vi.advanceTimersByTimeAsync(10);
			expect(signals[1]?.aborted).toBe(false);

			resolveResp(new Response(JSON.stringify({ id: "T2" }), { status: 200, headers: { "content-type": "application/json" } }));
			await expect(demand).resolves.toEqual({ id: "T2" });
		} finally {
			ctrl.dispose();
			vi.useRealTimers();
		}
	});
});
