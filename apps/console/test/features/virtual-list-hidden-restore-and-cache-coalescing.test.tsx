// @vitest-environment jsdom
import { App } from "@/app/App.tsx";
import type { BootstrapResponse, WireIssueSummary } from "@/core/protocol/types.ts";
import {
	fetchArtifactHtmlDoc,
	htmlDocCacheKey,
	htmlProbeCacheKey,
	prefetchArtifactHtmlDoc,
} from "@/data/artifact-html-cache.ts";
import { coldCache, ColdCache } from "@/data/cold-cache.ts";
import { issueDetailCacheKey, prefetchIssueDetail } from "@/data/issue-feeds.ts";
import { syncEngine } from "@/data/sync-engine.ts";
import { syncStore, SyncStore } from "@/data/sync-store.ts";
import { IssueDetailPane } from "@/features/issue/IssueDetailPane.tsx";
import { VirtualList } from "@/ui/markdown/VirtualList.tsx";
import { viewMemory } from "@/ui/view-memory.ts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeBootstrap as makeBootstrapBase, makeIssue as makeIssueBase } from "../helpers/fixtures.ts";

function jsonRes(body: unknown, headers: Record<string, string> = {}): Response {
	return new Response(JSON.stringify(body), {
		status: 200,
		headers: { "content-type": "application/json", ...headers },
	});
}

function makeIssue(overrides: Partial<WireIssueSummary> & { id: string }): WireIssueSummary {
	return makeIssueBase({
		title: `工单 ${overrides.id}`,
		state: "in_progress",
		status: "in_progress",
		priority: 1,
		assigneeId: "agent1",
		updatedAt: 1_765_000_000_000,
		bodyPreview: "预览",
		...overrides,
	});
}

function makeBootstrap(overrides: Partial<BootstrapResponse> = {}): BootstrapResponse {
	const now = 1_765_000_000_000;
	return makeBootstrapBase({
		epoch: "ep-i3696",
		serverTime: now,
		actors: [{ id: "root", name: "Leaf Agent", kind: "root", status: "idle", updatedAt: now }],
		...overrides,
	});
}

async function flush(rounds = 6, ms = 10): Promise<void> {
	for (let i = 0; i < rounds; i++) {
		await act(async () => {
			await new Promise((r) => setTimeout(r, ms));
		});
	}
}

describe("Superseded HTML prefetch guards, hidden VirtualList offsets, and detail retry caps", () => {
	let container: HTMLDivElement;

	let root: Root;

	beforeEach(() => {
			localStorage.clear();
			coldCache.clear();
			window.history.replaceState(null, "", "/");
			container = document.createElement("div");
			document.body.appendChild(container);
			root = createRoot(container);
		});

	afterEach(() => {
			vi.useRealTimers();
			vi.restoreAllMocks();
			vi.unstubAllGlobals();
			act(() => root.unmount());
			container.remove();
		});

	it("The detail pane keeps live user/agent messages out of the body header", async () => {
			const cache = new ColdCache();
			const store = new SyncStore();
			const bodyAt = 1_765_000_000_000;
			const summary = makeIssue({ id: "I3701", updatedAt: bodyAt, bodyUpdatedAt: bodyAt });
			store.hydrate(makeBootstrap({
				openIssues: [summary],
				recentMessages: [
					{ id: "inbox:101", threadId: "issue:I3701", issueId: "I3701", role: "agent",
						text: "dup with replyMeta", createdAt: bodyAt + 1000 },
					{ id: "inbox:102", threadId: "issue:I3701", issueId: "I3701", role: "user", text: "live owner comment",
						createdAt: bodyAt + 2000 },
				],
			}));
			const fetchImpl = vi.fn(async () => jsonRes({
				...summary,
				body: "Spec body",
				replies: [],
				replyMeta: [{ id: "100", createdAt: bodyAt + 500 }, { id: "101", createdAt: bodyAt + 1000 }],
			})) as unknown as typeof fetch;

			await act(async () => {
				root.render(<IssueDetailPane issueId="I3701" store={store} cache={cache} fetchImpl={fetchImpl} />);
				await Promise.resolve();
				await Promise.resolve();
			});
			expect(container.querySelector("[data-issue-spec-drift]")).toBeNull();
		});

	it("expires injected HTML after eight minutes even when the version has not changed", async () => {
		const cache = new ColdCache();
		const url = "/api/deliverables/report.html/1/page", key = htmlDocCacheKey(url);
		const fetchImpl = vi.fn(async () => new Response("<p>report</p>", { headers: { "content-type": "text/html" } }));
		const now = vi.spyOn(Date, "now").mockReturnValue(0);
		await fetchArtifactHtmlDoc(url, { cache, fetchImpl, version: 1 });
		now.mockReturnValue(8 * 60_000 - 1);
		expect(cache.peek(key)).toContain("report");
		prefetchArtifactHtmlDoc(url, { cache, fetchImpl, version: 1 });
		expect(fetchImpl).toHaveBeenCalledTimes(1);
		now.mockReturnValue(8 * 60_000);
		expect(cache.getVersion(key)).toBeUndefined();
		expect(cache.peek(key)).toBeUndefined();
		expect(cache.byteSize).toBe(0);
		prefetchArtifactHtmlDoc(url, { cache, fetchImpl, version: 1 });
		expect(fetchImpl).toHaveBeenCalledTimes(2);
		now.mockRestore();
	});

	it(
		"Review B3 + NB3: superseded slow HTML prefetch never clobbers newer bypassInFlight reload, " +
			"and 404 prefetch negative-caches",
		async () => {
			const cache = new ColdCache();
			const htmlUrl = "/api/deliverables/deliver%2Frace.html/1/page";
			let resolveSlow!: (res: Response) => void;
			let callCount = 0;
			const fetchImpl = vi.fn(() => {
				callCount += 1;
				if (callCount === 1) {
					return new Promise<Response>((resolve) => { resolveSlow = resolve; });
				}
				return Promise.resolve(new Response("<!doctype html><html><body><h1>FRESH_V2</h1></body></html>", {
					status: 200,
					headers: { "content-type": "text/html" },
				}));
			}) as unknown as typeof fetch;

			const p1 = fetchArtifactHtmlDoc(htmlUrl, { cache, fetchImpl });
			const p2 = fetchArtifactHtmlDoc(htmlUrl, { cache, fetchImpl, bypassInFlight: true });
			const res2 = await p2;
			expect(res2.status).toBe("ready");
			expect(cache.peek<string>(htmlDocCacheKey(htmlUrl))).toContain("FRESH_V2");

			// Older slow flight resolves with stale HTML (or 500) -> MUST NOT clobber or invalidate FRESH_V2!
			resolveSlow(new Response("<!doctype html><html><body><h1>STALE_V1</h1></body></html>", {
				status: 200,
				headers: { "content-type": "text/html" },
			}));
			await p1;
			expect(cache.peek<string>(htmlDocCacheKey(htmlUrl))).toContain("FRESH_V2");
			expect(cache.peek<string>(htmlDocCacheKey(htmlUrl))).not.toContain("STALE_V1");

			// NB3: prefetchArtifactHtmlDoc negative-caches 404 so subsequent calls don't repeat 404 GET
			const missingUrl = "/api/deliverables/deliver%2Fmissing.html/1/page";
			const notFoundFetch = vi.fn(async () => new Response(JSON.stringify({ code: "NOT_FOUND" }),
				{ status: 404 })) as unknown as typeof fetch;
			prefetchArtifactHtmlDoc(missingUrl, { cache, fetchImpl: notFoundFetch, version: 123 });
			await flush(4, 10);
			expect(cache.peek(htmlProbeCacheKey(missingUrl))).toBe("not_found");
			prefetchArtifactHtmlDoc(missingUrl, { cache, fetchImpl: notFoundFetch, version: 123 });
			expect(notFoundFetch).toHaveBeenCalledTimes(1);
		});

	it(
		"Review B4: VirtualList in display:none (0x0) hidden container never resets to row 0 or " +
			"clobbers saved scrolled-up offset",
		() => {
			viewMemory.scroll.clear();
			const items = Array.from({ length: 50 }, (_, i) => `row-${i}`);
			const rendered: number[] = [];

			// 1. Pre-save a scrolled-up offset (500) and mount inside a hidden 0x0 container (scrollTop getter/setter
			// pinned to 0)
			viewMemory.scroll.set("chat:hidden", 500);
			act(() => {
				root.render(
					<VirtualList
						items={items}
						getKey={(it) => it}
						renderItem={(it, idx) => { rendered.push(idx); return <div>{it}</div>; }}
						estimateSize={72}
						overscan={2}
						initialViewportHeight={600}
						stickToBottom
						persistScroll
						scrollKey="chat:hidden"
					/>,
				);
			});
			// Saved scrolled-up offset 500 must stay intact (not clobbered to 0 or re-pinned to bottom 3600)
			expect(viewMemory.scroll.get("chat:hidden")).toBe(500);
			expect(rendered).not.toContain(49);
			expect(rendered).toContain(7);

			// 2. Unsaved stickToBottom list in a hidden 0x0 container where browser ignores scrollTop writes (stays 0)
			const renderedBottom: number[] = [];
			act(() => {
				root.render(
					<VirtualList
						items={items}
						getKey={(it) => it}
						renderItem={(it, idx) => { renderedBottom.push(idx); return <div>{it}</div>; }}
						estimateSize={72}
						overscan={2}
						initialViewportHeight={600}
						stickToBottom
						persistScroll
						scrollKey="chat:hidden-bottom"
					/>,
				);
			});
			expect(renderedBottom).toContain(49);
			expect(Math.min(...renderedBottom)).toBeGreaterThan(13);
			// Must not write 0 into viewMemory.scroll when hidden (scrollHeight=0, clientHeight=0)
			expect(viewMemory.scroll.has("chat:hidden-bottom")).toBe(false);
		});

	it(
		"Review B5: ColdCache never stamps a coalesced version onto an unversioned stale flight; " +
			"IssueDetailPane detects stale payload and refetches",
		async () => {
			const cache = new ColdCache();
			const store = new SyncStore();
			const staleSummary = makeIssue({ id: "I3705", title: "旧标题", updatedAt: 1000 });
			const freshSummary = makeIssue({ id: "I3705", title: "新标题", updatedAt: 2000 });

			let resolveSlow!: (res: Response) => void;
			let callCount = 0;
			const fetchImpl = vi.fn(() => {
				callCount += 1;
				if (callCount === 1) {
					return new Promise<Response>((resolve) => { resolveSlow = resolve; });
				}
				return Promise.resolve(jsonRes({ ...freshSummary, body: "最新正文 V2" }));
			}) as unknown as typeof fetch;

			// Unversioned prefetch starts first (will return stale updatedAt=1000)
			prefetchIssueDetail(freshSummary.id, { cache, fetchImpl, includeReplies: true });
			expect(callCount).toBe(1);

			// Store has newer summary (updatedAt=2000); IssueDetailPane coalesces onto in-flight GET #1
			store.hydrate(makeBootstrap({ openIssues: [freshSummary] }));
			act(() => {
				root.render(<IssueDetailPane issueId="I3705" store={store} cache={cache} fetchImpl={fetchImpl} />);
			});
			expect(callCount).toBe(1);

			// Flight #1 resolves with STALE payload (updatedAt=1000) -> must NOT be stamped with v2000, must refetch v2!
			await act(async () => {
				resolveSlow(jsonRes({ ...staleSummary, body: "旧正文 V1" }));
				await Promise.resolve();
				await Promise.resolve();
				await Promise.resolve();
				await Promise.resolve();
			});
			expect(callCount).toBe(2);
			expect(container.querySelector("[data-issue-body]")?.textContent).toContain("最新正文 V2");
			expect(cache.getVersion(issueDetailCacheKey(freshSummary.id, true))).toContain("2000|新标题");
		});

	it("App does not auto-dismiss onboarding from gateway onboardingDone inside a native desktop shell",
		async () => {
			vi.spyOn(syncEngine, "start").mockImplementation(() => {});
			vi.spyOn(syncEngine, "stop").mockImplementation(() => {});
			vi.spyOn(syncEngine, "onAuthChange").mockImplementation(() => {});
			const w = window as unknown as Record<string, unknown>;
			w.__LEAF_DESKTOP_BRIDGE__ = {
				getOnboardingStatus: vi.fn(async () => ({
					configured: false,
					onboardingCompleted: false,
					configuredRuntimeCount: 0,
					configuredModels: [],
					workspaceDir: null,
					providerKind: null,
					providerBaseUrl: null,
					platform: "darwin",
				})),
			};
			try {
				syncStore.reset();
				syncStore.hydrate(makeBootstrap({ onboardingDone: true }));
				syncStore.setAuthState({ checked: true, authenticated: true });
				act(() => { root.render(<App />); });
				await flush(5, 15);
				expect(localStorage.getItem("leaf.onboarding.dismissed")).toBeNull();
			} finally {
				delete w.__LEAF_DESKTOP_BRIDGE__;
			}
		});

	it(
		"Review B-1: VirtualList restores pending saved offset to DOM scrollTop on hidden (0x0) -> " +
			"visible transition without blank viewport",
		() => {
			viewMemory.scroll.clear();
			const roCallbacks: Array<() => void> = [];
			class MockRO {
				private cb: ResizeObserverCallback;
				constructor(cb: ResizeObserverCallback) { this.cb = cb; }
				observe() { roCallbacks.push(() => this.cb([], this as unknown as ResizeObserver)); }
				unobserve() {}
				disconnect() {}
			}
			vi.stubGlobal("ResizeObserver", MockRO);
			vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => { cb(16); return 1; });
			vi.stubGlobal("cancelAnimationFrame", () => {});

			const items = Array.from({ length: 50 }, (_, i) => `msg-${i}`);
			viewMemory.scroll.set("chat:hide-show", 1200);

			let isVisible = false;
			let realScrollTop = 0;
			const rendered: number[] = [];

			act(() => {
				root.render(
					<VirtualList
						items={items}
						getKey={(it) => it}
						renderItem={(it, idx) => { rendered.push(idx); return <div data-row={idx}>{it}</div>; }}
						estimateSize={72}
						overscan={2}
						initialViewportHeight={600}
						stickToBottom
						persistScroll
						scrollKey="chat:hide-show"
					/>,
				);
			});

			const scrollEl = container.querySelector<HTMLDivElement>(".overflow-y-auto")!;
			// Simulate real browser display:none behavior: scrollTop reads/clamps to 0 while hidden, writable once visible
			Object.defineProperty(scrollEl, "scrollHeight", { configurable: true, get: () => (isVisible ? 3600 : 0) });
			Object.defineProperty(scrollEl, "clientHeight", { configurable: true, get: () => (isVisible ? 600 : 0) });
			Object.defineProperty(scrollEl, "scrollTop", {
				configurable: true,
				get: () => (isVisible ? realScrollTop : 0),
				set: (v: number) => { if (isVisible) realScrollTop = Math.max(0, Math.min(3000, v)); },
			});
			scrollEl.getBoundingClientRect = () =>
				(isVisible ? { width: 320, height: 600, top: 0, left: 0, right: 320, bottom: 600, x: 0, y: 0,
					toJSON() {} } : { width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0, x: 0, y: 0, toJSON() {} }) as DOMRect;

			// Re-trigger restore effect while hidden (e.g. switching back to a hidden tab with saved=1200)
			act(() => {
				root.render(
					<VirtualList
						items={items}
						getKey={(it) => it}
						renderItem={(it, idx) => { rendered.push(idx); return <div data-row={idx}>{it}</div>; }}
						estimateSize={72}
						overscan={2}
						initialViewportHeight={600}
						stickToBottom
						persistScroll
						scrollKey="chat:other"
					/>,
				);
			});
			act(() => {
				root.render(
					<VirtualList
						items={items}
						getKey={(it) => it}
						renderItem={(it, idx) => { rendered.push(idx); return <div data-row={idx}>{it}</div>; }}
						estimateSize={72}
						overscan={2}
						initialViewportHeight={600}
						stickToBottom
						persistScroll
						scrollKey="chat:hide-show"
					/>,
				);
			});
			// While hidden, DOM scrollTop remained 0 (clamped by browser), saved position is intact
			expect(realScrollTop).toBe(0);
			expect(viewMemory.scroll.get("chat:hide-show")).toBe(1200);

			// Transition hidden -> visible: ResizeObserver fires emit() -> DOM scrollTop syncs to 1200 and visible rows
			// render at 1200px!
			isVisible = true;
			act(() => {
				for (const cb of roCallbacks) cb();
			});
			expect(scrollEl.scrollTop).toBe(1200);
			const mountedRows = [...container.querySelectorAll<HTMLElement>("[data-index]")].map((el) =>
				Number(el.dataset.index));
			expect(mountedRows).toContain(17); // 17 * 72 = 1224px (inside visible 1200..1800px viewport)
		});

	it(
		"Review NB-1/NB-2/NB-3: caps stale detail retries at 1, prevents sync-throw flight leak, and " +
			"guards 404 prefetch against 'ok' probe",
		async () => {
			// NB-1: persistently stale server payload caps retry at 1 (2 total calls, never infinite loop)
			const cache = new ColdCache();
			const store = new SyncStore();
			const summary = makeIssue({ id: "I3710", updatedAt: 5000 });
			store.hydrate(makeBootstrap({ openIssues: [summary] }));
			let calls = 0;
			const staleFetch = vi.fn(async () => {
				calls += 1;
				return jsonRes({ ...summary, updatedAt: 1000, body: `stale-${calls}` });
			}) as unknown as typeof fetch;

			await act(async () => {
				root.render(<IssueDetailPane issueId="I3710" store={store} cache={cache} fetchImpl={staleFetch} />);
				for (let i = 0; i < 6; i++) await Promise.resolve();
			});
			expect(calls).toBe(2);
			expect(container.querySelector("[data-issue-body]")?.textContent).toContain("stale-2");

			// NB-2: synchronous throw in custom fetchImpl does not leak a flight entry
			const url = "/api/deliverables/deliver%2Fsync-throw.html/1/page";
			let shouldThrow = true;
			const flakyFetch = vi.fn((_u: RequestInfo | URL) => {
				if (shouldThrow) throw new Error("sync boom");
				return Promise.resolve(new Response("<!doctype html><html><body>OK</body></html>", { status: 200,
					headers: { "content-type": "text/html" } }));
			}) as unknown as typeof fetch;
			const r1 = await fetchArtifactHtmlDoc(url, { cache, fetchImpl: flakyFetch });
			expect(r1.status).toBe("error");
			shouldThrow = false;
			const r2 = await fetchArtifactHtmlDoc(url, { cache, fetchImpl: flakyFetch });
			expect(r2.status).toBe("ready");

			// NB-3: slow 404 prefetch cannot clobber an existing 'ok' probe
			const okUrl = "/api/deliverables/deliver%2Flarge.html/1/page";
			let resolve404!: (r: Response) => void;
			const slow404Fetch = vi.fn(() => new Promise<Response>((r) => { resolve404 = r; })) as unknown as typeof fetch;
			prefetchArtifactHtmlDoc(okUrl, { cache, fetchImpl: slow404Fetch });
			cache.set(htmlProbeCacheKey(okUrl), "ok");
			resolve404(new Response(JSON.stringify({ code: "NOT_FOUND" }), { status: 404 }));
			await flush(4, 10);
			expect(cache.peek(htmlProbeCacheKey(okUrl))).toBe("ok");
		});
});
