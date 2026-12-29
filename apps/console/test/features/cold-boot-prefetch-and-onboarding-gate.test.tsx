// @vitest-environment jsdom
import { App } from "@/app/App.tsx";
import type { BootstrapResponse, WireIssueDetail, WireIssueSummary } from "@/core/protocol/types.ts";
import { htmlDocCacheKey, prefetchArtifactHtmlDoc } from "@/data/artifact-html-cache.ts";
import { resetActiveRuntimeCacheForTest } from "@/data/active-runtime.ts";
import { flushLazy } from "../helpers/dom.ts";
import { coldCache, ColdCache } from "@/data/cold-cache.ts";
import { issueDetailCacheKey, prefetchIssueDetail } from "@/data/issue-feeds.ts";
import { syncEngine } from "@/data/sync-engine.ts";
import { syncStore, SyncStore } from "@/data/sync-store.ts";
import { seedOwnerRail } from "../helpers/owner-rail.ts";
import { ArtifactViewer } from "@/features/artifacts/ArtifactViewer.tsx";
import { IssueDetailPane } from "@/features/issue/IssueDetailPane.tsx";
import { WorkbenchShell } from "@/features/workbench/index.ts";
import { MarkdownView } from "@/ui/markdown/MarkdownView.tsx";
import { VirtualList } from "@/ui/markdown/VirtualList.tsx";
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

describe("Cold-boot lazy images, initial VirtualList window, and parallel HTML prefetch", () => {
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

	it("Fix 1a: MarkdownImg sets loading='lazy' and decoding='async'", () => {
			act(() => {
				root.render(<MarkdownView source={"![chart](/api/attachments/om_img1.jpg)"} />);
			});
			const img = container.querySelector("img");
			expect(img).not.toBeNull();
			expect(img?.getAttribute("loading")).toBe("lazy");
			expect(img?.getAttribute("decoding")).toBe("async");
			expect(img?.getAttribute("src")).toBe("/api/attachments/om_img1.jpg");
		});

	it("Fix 1b: VirtualList stickToBottom never renders oldest rows 0..13 on initial mount or 0->50 hydration", () => {
			const renderedIndicesMount: number[] = [];
			const items = Array.from({ length: 50 }, (_, i) => `msg-${i}`);

			act(() => {
				root.render(
					<VirtualList
						items={items}
						getKey={(it) => it}
						renderItem={(it, idx) => {
							renderedIndicesMount.push(idx);
							return <div data-row={idx}>{it}</div>;
						}}
						estimateSize={72}
						overscan={4}
						initialViewportHeight={600}
						stickToBottom
						scrollKey="chat:mount"
					/>,
				);
			});
			expect(renderedIndicesMount.length).toBeGreaterThan(0);
			expect(Math.min(...renderedIndicesMount)).toBeGreaterThan(13);
			expect(renderedIndicesMount).toContain(49);

			// Also verify 0 -> 50 items hydration (bootstrap arrival after empty initial mount)
			const renderedIndicesHydrate: number[] = [];
			act(() => {
				root.render(
					<VirtualList
						items={[]}
						getKey={(it) => it}
						renderItem={(it, idx) => {
							renderedIndicesHydrate.push(idx);
							return <div data-row={idx}>{it}</div>;
						}}
						estimateSize={72}
						overscan={4}
						initialViewportHeight={600}
						stickToBottom
						scrollKey="chat:hydrate"
					/>,
				);
			});
			expect(renderedIndicesHydrate).toEqual([]);

			act(() => {
				root.render(
					<VirtualList
						items={items}
						getKey={(it) => it}
						renderItem={(it, idx) => {
							renderedIndicesHydrate.push(idx);
							return <div data-row={idx}>{it}</div>;
						}}
						estimateSize={72}
						overscan={4}
						initialViewportHeight={600}
						stickToBottom
						scrollKey="chat:hydrate"
					/>,
				);
			});
			expect(renderedIndicesHydrate.length).toBeGreaterThan(0);
			expect(Math.min(...renderedIndicesHydrate)).toBeGreaterThan(13);
			expect(renderedIndicesHydrate).toContain(49);
		});

	it(
		"shares one full issue request across the workbench, bootstrap arrival and modal replies",
		async () => {
			const store = new SyncStore();
			seedOwnerRail(store, {});
			const cache = coldCache;
			const summary = makeIssue({ id: "I3696", title: "冷启动优化", updatedAt: 1_765_000_000_000 });
			const urls: string[] = [];
			let resolveFirst!: (res: Response) => void;

			const path = `/api/issues/${summary.id}`;
			const full: WireIssueDetail = {
				...summary,
				body: "极速冷启动正文",
				replies: [{ id: "r1", threadId: `issue:${summary.id}`, issueId: summary.id, role: "agent", text: "完整回复内容",
					createdAt: summary.updatedAt }],
			};
			const fetchImpl = vi.fn((input: RequestInfo | URL) => {
				urls.push(String(input));
				if (urls.length === 1) return new Promise<Response>((resolve) => { resolveFirst = resolve; });
				return Promise.resolve(jsonRes(full));
			}) as unknown as typeof fetch;
			vi.stubGlobal("fetch", fetchImpl);

			// Mount WorkbenchShell + 3-pane IssueDetailPane BEFORE bootstrap arrives (summary = undefined)
			act(() => {
				root.render(
					<WorkbenchShell
						store={store}
						selectedIssueId="I3696"
						viewportWidth={1440}
						issueDetailPanel={(ctx) => (
							<IssueDetailPane issueId={ctx.selectedIssueId!} store={store} cache={cache} fetchImpl={fetchImpl} />
						)}
						chatPanel={<div />}
					/>,
				);
			});

			// Both panes share the same full detail request.
			expect(urls).toEqual([path]);

			// Bootstrap arrives WHILE the single GET is still in flight -> must NOT abort or fire a 2nd GET!
			act(() => {
				store.hydrate(makeBootstrap({ openIssues: [summary] }), store.getOwnerRail());
			});
			expect(urls).toEqual([path]);

			// Resolve the single GET -> renders body, still 0 duplicate GETs!
			await act(async () => {
				resolveFirst(jsonRes(full));
				await Promise.resolve();
				await Promise.resolve();
			});
			expect(urls).toEqual([path]);
			expect(container.querySelector("[data-issue-body]")?.textContent).toContain("极速冷启动正文");
			expect(cache.peek(issueDetailCacheKey(summary.id, true))).toBeDefined();
			expect(cache.peek(issueDetailCacheKey(summary.id, false))).toBeUndefined();

			expect(container.querySelector("[data-issue-replies]")).toBeNull();

			// The modal can render replies directly from the shared response.
			await act(async () => {
				root.render(<IssueDetailPane issueId="I3696" variant="modal" store={store} cache={cache} fetchImpl={fetchImpl} />);
				await Promise.resolve();
				await Promise.resolve();
			});
			expect(urls).toEqual([path]);
			expect(container.querySelector("[data-issue-replies]")?.textContent).toContain("完整回复内容");
		});

	it(
		"Fix 2b: unversioned prefetchIssueDetail dedupes with versioned IssueDetailPane and skips " +
			"post-bootstrap refetch when fresh",
		async () => {
			const cache = new ColdCache();
			const store = new SyncStore();
			const summary = makeIssue({ id: "I3697", title: "去重验证", updatedAt: 1_765_000_001_000 });
			const urls: string[] = [];
			let resolvePrefetch!: (res: Response) => void;
			const fetchImpl = vi.fn((input: RequestInfo | URL) => {
				urls.push(String(input));
				return new Promise<Response>((resolve) => {
					resolvePrefetch = resolve;
				});
			}) as unknown as typeof fetch;

			prefetchIssueDetail(summary.id, { cache, fetchImpl, includeReplies: true });
			expect(urls).toEqual([`/api/issues/${summary.id}`]);

			store.hydrate(makeBootstrap({ openIssues: [summary] }));
			act(() => {
				root.render(<IssueDetailPane issueId="I3697" store={store} cache={cache} fetchImpl={fetchImpl} />);
			});
			// Joined the in-flight unversioned prefetch instead of firing a 2nd GET!
			expect(urls).toEqual([`/api/issues/${summary.id}`]);

			await act(async () => {
				resolvePrefetch(jsonRes({ ...summary, body: "共享首包正文" }));
				await Promise.resolve();
				await Promise.resolve();
			});
			expect(urls).toEqual([`/api/issues/${summary.id}`]);
			expect(container.querySelector("[data-issue-body]")?.textContent).toContain("共享首包正文");
		});

	it("Fix 2c: IssueDetailPane defers neighbor prefetch until active issue + active HTML deliverable finish loading",
		async () => {
			vi.useFakeTimers();
			const cache = new ColdCache();
			const store = new SyncStore();
			const active = makeIssue({
				id: "I2",
				hasArtifacts: true,
				artifactCount: 1,
				artifactTabs: [{ id: "t-html", kind: "html", label: "deck.html", path: "deliver/deck.html" }],
			});
			store.hydrate(makeBootstrap({ openIssues: [makeIssue({ id: "I1" }), active, makeIssue({ id: "I3" })] }));

			const urls: string[] = [];
			let resolveActive!: (res: Response) => void;
			let resolveHtml!: (res: Response) => void;
			const fetchImpl = vi.fn((input: RequestInfo | URL) => {
				const url = String(input);
				urls.push(url);
				if (url.includes("/api/issues/I2")) {
					return new Promise<Response>((resolve) => { resolveActive = resolve; });
				}
				if (url.includes("/api/deliverables/")) {
					return new Promise<Response>((resolve) => { resolveHtml = resolve; });
				}
				return Promise.resolve(jsonRes({ id: "neighbor", body: "ok" }));
			}) as unknown as typeof fetch;

			// Kick off active HTML deliverable fetch first so it's in flight
			prefetchArtifactHtmlDoc("/api/deliverables/deliver%2Fdeck.html/1/page", { cache, fetchImpl });

			act(() => {
				root.render(<IssueDetailPane issueId="I2" issueOrder={["I1", "I2", "I3"]} store={store}
					cache={cache} fetchImpl={fetchImpl} />);
			});

			// While active issue is still loading -> 0 neighbor prefetches even after timers advance
			await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
			expect(urls.some((u) => u.includes("/api/issues/I1") || u.includes("/api/issues/I3"))).toBe(false);

			// Finish active issue while HTML deliverable is STILL in flight -> still 0 neighbor prefetches
			await act(async () => {
				resolveActive(jsonRes({ ...active, body: "主工单正文" }));
				await Promise.resolve();
				await Promise.resolve();
				await vi.advanceTimersByTimeAsync(1000);
			});
			expect(urls.some((u) => u.includes("/api/issues/I1") || u.includes("/api/issues/I3"))).toBe(false);

			// Finish HTML deliverable -> neighbor prefetches fire after idle delay
			await act(async () => {
				resolveHtml(new Response("<!doctype html><html><body>hi</body></html>", { status: 200,
					headers: { "content-type": "text/html" } }));
				await Promise.resolve();
				await Promise.resolve();
				await Promise.resolve();
				await vi.advanceTimersByTimeAsync(400);
			});
			expect(urls).toContain("/api/issues/I1");
			expect(urls).toContain("/api/issues/I3");
		});

	it("first setup waits for the local runtime boundary before scanning, using one settings request", async () => {
			vi.spyOn(syncEngine, "start").mockImplementation(() => {});
			vi.spyOn(syncEngine, "stop").mockImplementation(() => {});
			vi.spyOn(syncEngine, "onAuthChange").mockImplementation(() => {});
			const paths: string[] = [];
			let resolveSettings!: (response: Response) => void;
			const settings = new Promise<Response>((resolve) => { resolveSettings = resolve; });
			vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
				const path = new URL(String(input), window.location.href).pathname;
				paths.push(path);
				if (path === "/api/settings") return settings;
				if (path === "/api/onboarding/status") return jsonRes({ configured: false, suggestedWorkspaceDir: "/tmp/first" });
				return jsonRes({ ok: true, nodes: [] });
			});
			syncStore.reset();
			syncStore.hydrate(makeBootstrap({ onboardingDone: false }));
			syncStore.setAuthState({ checked: true, authenticated: true });
			act(() => { root.render(<App />); });
			await act(async () => { await vi.dynamicImportSettled(); });
			expect(paths).not.toContain("/api/onboarding/local-tools");
			expect(paths).not.toContain("/api/onboarding/cli-history");
			await act(async () => { resolveSettings(jsonRes({ settings: {} })); });
			await flushLazy(() => paths.includes("/api/onboarding/cli-history"));
			expect(paths).toContain("/api/onboarding/local-tools");
			expect(document.querySelector<HTMLInputElement>("[data-desktop-onboarding-modal] [data-workspace-input]")
				?.value).toBe("/tmp/first");
			for (const path of ["/api/settings", "/api/onboarding/status", "/api/onboarding/cli-history"]) {
				expect(paths.filter((p) => p === path)).toHaveLength(1);
			}
		});

	it.each([true, false])("gates settings history scans until the runtime is known (managed=%s)", async (managedRuntime) => {
		const { SettingsPage } = await import("@/features/settings/SettingsPage.tsx");
		resetActiveRuntimeCacheForTest();
		const history = "/api/onboarding/cli-history";
		const calls: string[] = [];
		let resolveSettings!: (response: Response) => void;
		const settings = new Promise<Response>(resolve => { resolveSettings = resolve; });
		vi.spyOn(globalThis, "fetch").mockImplementation(async input => {
			const path = new URL(String(input), location.href).pathname;
			calls.push(path);
			if (path === "/api/settings") return settings.then(res => res.clone());
			return jsonRes({ settings: {}, nodes: [], projects: [] });
		});
		try {
			await act(async () => root.render(<SettingsPage />));
			expect(calls).not.toContain(history);
			await act(async () => resolveSettings(jsonRes({ settings: {}, managedRuntime })));
			expect(!!container.querySelector("[data-settings-managed-runtime]")).toBe(managedRuntime);
			expect(calls.filter(path => path === history)).toHaveLength(managedRuntime ? 0 : 1);
			expect(!!container.querySelector("[data-cli-history-import]")).toBe(!managedRuntime);
			if (!managedRuntime) {
				const card = container.querySelector<HTMLElement>("[data-settings-cli-history-card]");
				expect(card).not.toBeNull();
				expect(card?.className).toContain("border-card-edge");
				expect(card?.className).toContain("bg-sheet");
				expect(card?.className).toContain("px-5");
				expect(card?.contains(container.querySelector("[data-cli-history-import]"))).toBe(true);
			}
		} finally {
			resetActiveRuntimeCacheForTest();
		}
	});

	it(
		"Fix 3: App skips desktop onboarding probe and /api/nodes on fresh browser cold boot when " +
			"bootstrap.onboardingDone === true (while hydrating runtime summary via /api/settings)",
		async () => {
			vi.spyOn(syncEngine, "start").mockImplementation(() => {});
			vi.spyOn(syncEngine, "stop").mockImplementation(() => {});
			vi.spyOn(syncEngine, "onAuthChange").mockImplementation(() => {});
			const fetchedUrls: string[] = [];
			vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
				fetchedUrls.push(String(input));
				return jsonRes({ ok: true });
			});

			syncStore.reset();
			syncStore.hydrate(makeBootstrap({ onboardingDone: true }));
			syncStore.setAuthState({ checked: true, authenticated: true });

			act(() => { root.render(<App />); });
			await flush(5, 15);

			expect(localStorage.getItem("leaf.onboarding.dismissed")).toBe("1");
			// browser mode fetches /api/settings once to hydrate active runtime/model badge on first paint
			expect(fetchedUrls.filter((u) => u.includes("/api/settings"))).toHaveLength(1);
			expect(fetchedUrls.some((u) => u.includes("/api/nodes"))).toBe(false);
			expect(container.querySelector("[data-onboarding-wizard]")).toBeNull();
		});

	it.each([[1440, false], [390, false], [390, true]] as const)(
		"Fix 4: WorkbenchShell prefetches first HTML deliverable in parallel and ArtifactViewer reuses " +
			"cached srcDoc with 0 duplicate GETs (width %i, saveData %s)",
		async (width, saveData) => {
			vi.stubGlobal("navigator", { ...navigator, connection: { saveData } });
			const store = new SyncStore();
			const issue = makeIssue({
				id: "I3698",
				hasArtifacts: true,
				artifactCount: 1,
				artifactTabs: [{ id: "h1", kind: "html", label: "report.html", path: "deliver/report.html", updatedAt: 123 }],
			});
			store.hydrate(makeBootstrap({ openIssues: [issue] }));

			const htmlUrl = "/api/deliverables/deliver%2Freport.html/1/page";
			const htmlCalls: string[] = [];
			const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
				const url = String(input);
				if (url === htmlUrl) {
					htmlCalls.push(url);
					return new Response("<!doctype html><html><body><h1>并行预取成功</h1></body></html>", {
						status: 200,
						headers: { "content-type": "text/html; charset=utf-8" },
					});
				}
				return jsonRes({ ...issue, body: "正文" });
			}) as unknown as typeof fetch;
			vi.stubGlobal("fetch", fetchImpl);

			// WorkbenchShell mounts WITHOUT mounting ArtifactsPane yet (simulating core-panes still loading)
			act(() => {
				root.render(
					<WorkbenchShell
						store={store}
						selectedIssueId="I3698"
						viewportWidth={width}
						issueDetailPanel={<div />}
						artifactsPanel={<div />}
						chatPanel={<div />}
					/>,
				);
			});
			await flush(6, 15);

			if (saveData) { expect(htmlCalls).toEqual([]); return; }
			expect(htmlCalls).toEqual([htmlUrl]);
			const cachedDoc = coldCache.peek<string>(htmlDocCacheKey(htmlUrl));
			expect(cachedDoc).toContain("并行预取成功");
			expect(cachedDoc).toContain('data-leaf-artifact-bridge="1"');

			// Now ArtifactViewer mounts later with the same ColdCache -> 0 extra GETs, immediate srcDoc!
			act(() => {
				root.render(
					<ArtifactViewer
						tab={{ id: "h1", kind: "html", label: "report.html", path: "deliver/report.html", updatedAt: 123 }}
						issueId="I3698"
						cache={coldCache}
						fetchImpl={fetchImpl}
					/>,
				);
			});
			expect(htmlCalls).toEqual([htmlUrl]);
			expect(container.querySelector("iframe")?.getAttribute("srcdoc")).toContain("并行预取成功");
		});
});
