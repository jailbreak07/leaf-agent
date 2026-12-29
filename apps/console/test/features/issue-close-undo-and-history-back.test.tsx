// @vitest-environment jsdom
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import http from "node:http";
import { transferableAbortController } from "node:util";
import type { AddressInfo } from "node:net";
import { act } from "react";
import { undoScheduler } from "@/core/state/receipt-undo.ts";
import { IssueHeaderBar } from "@/features/issue/IssueHeaderBar.tsx";
import { ToastHost } from "@/ui/index.ts";
import { flushLazy, flushUntil, setInputValue } from "../helpers/dom.ts";
import { jsonRes, makeBootstrap, makeIssue, makeStore } from "../helpers/fixtures.ts";
import { createDomHarness, type DomHarness } from "../helpers/render.ts";
import { App } from "@/app/App.tsx";
import { useAppRouter } from "@/app/use-app-router.ts";
import { HOME_LOCATION, registerRouteLeaveGuard } from "@/core/state/app-route.ts";
import { classifyIssue } from "@/core/state/issue-classify.ts";
import { resetActiveRuntimeCacheForTest } from "@/data/active-runtime.ts";
import { syncEngine } from "@/data/sync-engine.ts";
import { syncStore } from "@/data/sync-store.ts";

describe("Synchronous keepalive flush on pagehide during close undo", () => {
	interface CapturedFetchCall {
		url: string;
		method: string;
		keepalive: boolean | undefined;
		body: string;
	}

	interface RealIssueServer {
		baseUrl: string;
		closeHits: Array<{ issueId: string; body: string }>;
		getStatus: (issueId: string) => "doing" | "done";
		close: () => Promise<void>;
	}

	async function startRealIssueServer(initialStatuses: Record<string, "doing" | "done">): Promise<RealIssueServer> {
		const statuses = new Map<string, "doing" | "done">(Object.entries(initialStatuses));
		const closeHits: Array<{ issueId: string; body: string }> = [];
		const server = http.createServer((req, res) => {
			const url = new URL(req.url ?? "/", "http://127.0.0.1");
			const closeMatch = /^\/api\/issues\/([^/]+)\/close$/.exec(url.pathname);
			if (req.method === "POST" && closeMatch) {
				const issueId = decodeURIComponent(closeMatch[1]!);
				let raw = "";
				req.setEncoding("utf8");
				req.on("data", (chunk) => { raw += chunk; });
				req.on("end", () => {
					closeHits.push({ issueId, body: raw });
					statuses.set(issueId, "done");
					res.writeHead(200, { "content-type": "application/json" });
					res.end(JSON.stringify({ ok: true, seq: closeHits.length + 10 }));
				});
				return;
			}
			const getMatch = /^\/api\/issues\/([^/]+)$/.exec(url.pathname);
			if (req.method === "GET" && getMatch) {
				const issueId = decodeURIComponent(getMatch[1]!);
				res.writeHead(200, { "content-type": "application/json" });
				res.end(JSON.stringify({ issue: { id: issueId, status: statuses.get(issueId) ?? "doing" } }));
				return;
			}
			res.writeHead(404, { "content-type": "application/json" });
			res.end(JSON.stringify({ error: "not_found" }));
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		const port = (server.address() as AddressInfo).port;
		return {
			baseUrl: `http://127.0.0.1:${port}`,
			closeHits,
			getStatus: (issueId) => statuses.get(issueId) ?? "doing",
			close: () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
		};
	}

	function createRecordingRealFetch(baseUrl: string) {
		// Node fetch only accepts AbortSignals from its own realm, not jsdom.
		vi.stubGlobal("AbortController", transferableAbortController().constructor);
		const calls: CapturedFetchCall[] = [];
		const nativeFetch = globalThis.fetch.bind(globalThis);
		const fetchImpl: typeof fetch = (input, init) => {
			const rawUrl = String(input);
			const resolved = rawUrl.startsWith("http://") || rawUrl.startsWith("https://") ? rawUrl : `${baseUrl}${rawUrl}`;
			calls.push({
				url: rawUrl,
				method: (init?.method ?? "GET").toUpperCase(),
				keepalive: init?.keepalive,
				body: typeof init?.body === "string" ? init.body : "",
			});
			return nativeFetch(resolved, init);
		};
		return { calls, fetchImpl };
	}

	const DOING_META = { column: "doing" as const, label: "进行中", tone: "live" as const, blockers: [] };

	describe("closing issue during 3s undo window flushes synchronously with keepalive on reload/pagehide", () => {
		let dom: DomHarness;
		let server: RealIssueServer | null = null;

		beforeEach(() => {
			for (const item of undoScheduler.getPending()) undoScheduler.cancel(item.id);
			undoScheduler.discardAll();
			localStorage.clear();
			dom = createDomHarness();
		});

		afterEach(async () => {
			for (const item of undoScheduler.getPending()) undoScheduler.cancel(item.id);
			undoScheduler.discardAll();
			dom.unmount();
			vi.useRealTimers();
			vi.restoreAllMocks();
			vi.unstubAllGlobals();
			localStorage.clear();
			if (server) {
				await server.close();
				server = null;
			}
		});

		const clickCloseFromMenu = () => {
			act(() => { dom.container.querySelector<HTMLButtonElement>("[data-issue-more-trigger]")!.click(); });
			act(() => { dom.container.querySelector<HTMLButtonElement>("[data-action-close]")!.click(); });
		};

		const findUndoButton = () =>
			[...document.querySelectorAll<HTMLButtonElement>("[role='status'] button")].find((b) =>
				b.textContent?.includes("撤回"));

		it(
			"flushes POST /api/issues/:id/close immediately with keepalive: true over real HTTP on " +
				"beforeunload+pagehide within 3s without blocking confirm or duplicating",
			async () => {
			server = await startRealIssueServer({ I5356: "doing" });
			const { calls, fetchImpl } = createRecordingRealFetch(server.baseUrl);
			const issue = makeIssue({ id: "I5356", title: "测试工单", status: "doing", state: "doing" });
			const store = makeStore({ openIssues: [issue] });

			dom.render(
				<>
					<IssueHeaderBar issueId={issue.id} isModal={false} backLabel="收件箱" stateMeta={DOING_META}
						effectiveIssue={issue} undoWindowMs={3_000} store={store} fetchImpl={fetchImpl} />
					<ToastHost />
				</>,
			);

			clickCloseFromMenu();
			expect(document.body.textContent).toContain("即将标记完成");
			expect(findUndoButton()).toBeTruthy();
			expect(calls).toHaveLength(0);
			expect(server.getStatus("I5356")).toBe("doing");

			// Simulate page reload/close well inside the 3s undo window: beforeunload followed immediately by pagehide.
			const beforeUnload = new Event("beforeunload", { cancelable: true });
			act(() => {
				window.dispatchEvent(beforeUnload);
				window.dispatchEvent(new Event("pagehide"));
			});

			// Must NOT prompt a native confirmation dialog when keepalive fetch is available.
			expect(beforeUnload.defaultPrevented).toBe(false);
			// Must have initiated the keepalive POST synchronously during the unload event.
			expect(calls).toHaveLength(1);
			expect(calls[0]).toEqual({
				url: "/api/issues/I5356/close",
				method: "POST",
				keepalive: true,
				body: "{}",
			});

			await flushUntil(() => server!.closeHits.length === 1);
			const reloaded = await fetch(`${server.baseUrl}/api/issues/I5356`).then((r) => r.json()) as {
				issue: { status: string } };
			expect(reloaded.issue.status).toBe("done");
			expect(undoScheduler.getPending()).toHaveLength(0);

			// Extra pagehide must not trigger a duplicate close POST.
			act(() => { window.dispatchEvent(new Event("pagehide")); });
			await new Promise((r) => setTimeout(r, 30));
			expect(calls).toHaveLength(1);
			expect(server.closeHits).toHaveLength(1);
		});

		it("flushes immediately on pagehide-only unload (mobile/bfcache) with keepalive: true", async () => {
			server = await startRealIssueServer({ I5357: "doing" });
			const { calls, fetchImpl } = createRecordingRealFetch(server.baseUrl);
			const issue = makeIssue({ id: "I5357", title: "仅 pagehide 卸载", status: "doing", state: "doing" });
			const store = makeStore({ openIssues: [issue] });

			dom.render(
				<>
					<IssueHeaderBar issueId={issue.id} isModal={false} backLabel="收件箱" stateMeta={DOING_META}
						effectiveIssue={issue} undoWindowMs={3_000} store={store} fetchImpl={fetchImpl} />
					<ToastHost />
				</>,
			);

			clickCloseFromMenu();
			expect(calls).toHaveLength(0);

			act(() => { window.dispatchEvent(new Event("pagehide")); });
			expect(calls).toHaveLength(1);
			expect(calls[0]?.keepalive).toBe(true);
			expect(calls[0]?.url).toBe("/api/issues/I5357/close");

			await flushUntil(() => server!.closeHits.length === 1);
			expect(server.getStatus("I5357")).toBe("done");
		});

		it("sends zero close requests on beforeunload/pagehide and timer expiry after clicking 撤回", async () => {
			vi.useFakeTimers();
			const fetchSpy = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({ ok: true }),
				{ status: 200, headers: { "content-type": "application/json" } }));
			const issue = makeIssue({ id: "I5358", title: "撤回不提交", status: "doing", state: "doing" });
			const store = makeStore({ openIssues: [issue] });

			dom.render(
				<>
					<IssueHeaderBar issueId={issue.id} isModal={false} backLabel="收件箱" stateMeta={DOING_META}
						effectiveIssue={issue} undoWindowMs={3_000} store={store} fetchImpl={fetchSpy} />
					<ToastHost />
				</>,
			);

			clickCloseFromMenu();
			const undoBtn = findUndoButton();
			expect(undoBtn).toBeTruthy();

			act(() => { undoBtn!.click(); });
			expect(undoScheduler.getPending()).toHaveLength(0);

			act(() => {
				window.dispatchEvent(new Event("beforeunload", { cancelable: true }));
				window.dispatchEvent(new Event("pagehide"));
			});
			await act(async () => {
				vi.advanceTimersByTime(10_000);
				await Promise.resolve();
			});

			expect(fetchSpy).not.toHaveBeenCalled();
		});

		it("deduplicates across beforeunload + pagehide + expired 3s timer and survives IssueHeaderBar unmount", async () => {
			vi.useFakeTimers();
			const calls: CapturedFetchCall[] = [];
			const fetchSpy = vi.fn<typeof fetch>(async (input, init) => {
				calls.push({ url: String(input), method: (init?.method ?? "GET").toUpperCase(),
					keepalive: init?.keepalive, body: typeof init?.body === "string" ? init.body : "" });
				return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } });
			});
			const issue = makeIssue({ id: "I5359", title: "切页后卸载防重", status: "doing", state: "doing" });
			const store = makeStore({ openIssues: [issue] });

			dom.render(
				<>
					<IssueHeaderBar issueId={issue.id} isModal={false} backLabel="收件箱" stateMeta={DOING_META}
						effectiveIssue={issue} undoWindowMs={3_000} store={store} fetchImpl={fetchSpy} />
					<ToastHost />
				</>,
			);

			clickCloseFromMenu();
			// Switch away (unmount IssueHeaderBar) while the 3s undo window is still active.
			dom.render(<ToastHost />);

			act(() => {
				vi.advanceTimersByTime(400);
				window.dispatchEvent(new Event("beforeunload", { cancelable: true }));
				window.dispatchEvent(new Event("pagehide"));
			});
			await act(async () => {
				vi.advanceTimersByTime(10_000);
				await Promise.resolve();
			});

			expect(calls).toHaveLength(1);
			expect(calls[0]).toEqual({ url: "/api/issues/I5359/close", method: "POST", keepalive: true, body: "{}" });
		});

		it(
			"falls back to beforeunload leave guard when fetch keepalive is unavailable, then flushes " +
				"once on pagehide if user confirms leaving",
			async () => {
			const fetchSpy = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({ ok: true }),
				{ status: 200, headers: { "content-type": "application/json" } }));
			class RequestWithoutKeepalive {}
			vi.stubGlobal("Request", RequestWithoutKeepalive);

			const issue = makeIssue({ id: "I5360", title: "无 keepalive 兜底", status: "doing", state: "doing" });
			const store = makeStore({ openIssues: [issue] });
			dom.render(
				<>
					<IssueHeaderBar issueId={issue.id} isModal={false} backLabel="收件箱" stateMeta={DOING_META}
						effectiveIssue={issue} undoWindowMs={3_000} store={store} fetchImpl={fetchSpy} />
					<ToastHost />
				</>,
			);

			clickCloseFromMenu();
			const beforeUnload = new Event("beforeunload", { cancelable: true });
			act(() => { window.dispatchEvent(beforeUnload); });
			expect(beforeUnload.defaultPrevented).toBe(true);
			expect(fetchSpy).not.toHaveBeenCalled();

			// If the user confirms leaving anyway, pagehide still attempts a single best-effort flush.
			act(() => { window.dispatchEvent(new Event("pagehide")); });
			expect(fetchSpy).toHaveBeenCalledTimes(1);
		});
	});

	afterAll(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
		window.localStorage.clear();
		window.sessionStorage.clear();
		window.history.replaceState(null, "", "/");
		document.title = "";
	});
});

describe("Cancelled unload undo preservation and history back", () => {
	let dom: DomHarness;

	const click = (selector: string) => act(() => dom.container.querySelector<HTMLButtonElement>(selector)!.click());

	beforeEach(() => { dom = createDomHarness(); });

	afterEach(() => {
		dom.unmount();
		for (const entry of undoScheduler.getPending()) undoScheduler.cancel(entry.id);
		resetActiveRuntimeCacheForTest();
		localStorage.clear();
		window.history.replaceState(null, "", "/");
		vi.useRealTimers();
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
	});

	describe("pending issue close during a cancelled unload", () => {
		function scheduleClose() {
			vi.useFakeTimers();
			const issue = makeIssue({ id: "I5438", status: "doing" });
			const fetchImpl = vi.fn<typeof fetch>(async () => jsonRes({ ok: true }));
			dom.render(<>
				<IssueHeaderBar issueId={issue.id} isModal={false} backLabel="" effectiveIssue={issue} undoWindowMs={3_000}
					stateMeta={classifyIssue(issue)} store={makeStore({ openIssues: [issue] })} fetchImpl={fetchImpl} />
				<ToastHost />
			</>);
			click("[data-issue-more-trigger]");
			click("[data-action-close]");
			expect(undoScheduler.getPending()).toHaveLength(1);
			return fetchImpl;
		}

		it("keeps the original undo window and lets the user undo after staying", () => {
			window.addEventListener("beforeunload", e => e.preventDefault(), { once: true });
			const fetchImpl = scheduleClose();
			const [pending] = undoScheduler.getPending();
			const event = new Event("beforeunload", { cancelable: true });
			act(() => { window.dispatchEvent(event); });
			expect(event.defaultPrevented).toBe(true);
			expect(fetchImpl).not.toHaveBeenCalled();
			act(() => { vi.advanceTimersByTime(2_999); });
			expect(undoScheduler.getPending()[0]).toBe(pending);
			click("[data-toast-host] [role=status] button:not([aria-label])");
			expect(undoScheduler.getPending()).toHaveLength(0);
			act(() => { vi.advanceTimersByTime(1); window.dispatchEvent(new Event("pagehide")); });
			expect(fetchImpl).not.toHaveBeenCalled();
		});

		it("waits for pagehide even if a later listener prevents beforeunload, then starts one keepalive POST", async () => {
			const fetchImpl = scheduleClose();
			window.addEventListener("beforeunload", e => e.preventDefault(), { once: true });
			const event = new Event("beforeunload", { cancelable: true });
			act(() => { window.dispatchEvent(event); });
			expect(event.defaultPrevented).toBe(true);
			expect(fetchImpl).not.toHaveBeenCalled();
			expect(undoScheduler.getPending()).toHaveLength(1);
			act(() => { window.dispatchEvent(new Event("pagehide")); });
			expect(fetchImpl).toHaveBeenCalledWith("/api/issues/I5438/close", expect.objectContaining({
				method: "POST", keepalive: true }));
			expect(undoScheduler.getPending()).toHaveLength(0);
			await act(async () => { await vi.advanceTimersByTimeAsync(3_000); });
			expect(fetchImpl).toHaveBeenCalledTimes(1);
		});

		it("still submits on the original deadline if the user stays without undoing", async () => {
			const fetchImpl = scheduleClose();
			act(() => { vi.advanceTimersByTime(1_000); });
			window.addEventListener("beforeunload", e => e.preventDefault(), { once: true });
			act(() => { window.dispatchEvent(new Event("beforeunload", { cancelable: true })); });
			act(() => { vi.advanceTimersByTime(1_999); });
			expect(fetchImpl).not.toHaveBeenCalled();
			await act(async () => { await vi.advanceTimersByTimeAsync(1); });
			expect(fetchImpl).toHaveBeenCalledTimes(1);
			expect(undoScheduler.getPending()).toHaveLength(0);
		});
	});

	describe("unsaved settings and browser history", () => {
		it("keeps / → /board → /settings intact across Back, cancel, Back and discard", async () => {
			const board = { origin: "/", marker: "original board" };
			window.history.replaceState({}, "", "/");
			window.history.pushState(board, "", "/board");
			window.history.pushState({}, "", "/settings");
			expect(window.history.length).toBe(3);
			const push = vi.spyOn(window.history, "pushState");
			vi.spyOn(syncEngine, "start").mockImplementation(() => {});
			vi.spyOn(syncEngine, "stop").mockImplementation(() => {});
			vi.spyOn(syncEngine, "onAuthChange").mockImplementation(() => {});
			syncStore.setAuthState({ authenticated: true, checked: true });
			syncStore.hydrate(makeBootstrap({ onboardingDone: true }));
			vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
				const url = String(input);
				if (url.includes("/api/settings")) return jsonRes({ settings: { workspaceDir: "/tmp/ws",
					rootRuntime: "api", projectRuntime: "api" } });
				if (url.includes("/api/onboarding/status")) return jsonRes({ configured: true, onboardingCompleted: true });
				if (url.includes("/api/monitor/spend")) return jsonRes({ window: "24h", totalUsd: 0, pools: [],
					breakdown: [], destinations: [] });
				return jsonRes({ items: [], nodes: [] });
			});
			dom.render(<App />);
			const workspace = () => dom.container.querySelector<HTMLInputElement>('[data-setting-input="workspaceDir"]');
			await flushLazy(() => workspace()?.disabled === false, 15_000);
			expect(workspace()?.disabled).toBe(false);
			act(() => setInputValue(workspace()!, "/tmp/discard-me"));
			expect(dom.container.querySelector('[data-settings-dirty="true"]')).not.toBeNull();

			const backToDialog = async () => {
				window.history.back();
				await flushLazy(() => window.location.pathname === "/settings" && !!dom.container.querySelector(
					"[data-settings-leave-dialog]"));
				expect(window.location.pathname).toBe("/settings");
				expect(workspace()?.value).toBe("/tmp/discard-me");
			};
			await backToDialog();
			click("[data-settings-leave-cancel]");
			expect(workspace()?.value).toBe("/tmp/discard-me");
			await backToDialog();
			click("[data-settings-leave-confirm]");
			await flushLazy(() => !!dom.container.querySelector("[data-kanban-board]"), 5_000);
			expect(window.location.pathname).toBe("/board");
			expect(dom.container.querySelector("[data-kanban-board]")).not.toBeNull();
			expect(window.history.length).toBe(3);
			expect(window.history.state).toEqual(board);
			expect(push).not.toHaveBeenCalled();
			window.history.back();
			await flushLazy(() => window.location.pathname === "/" && !!dom.container.querySelector("[data-chat-pane]"), 5_000);
			expect(window.location.pathname).toBe("/");
			expect(dom.container.querySelector("[data-chat-pane]")).not.toBeNull();
		});

		it("restores and replays a forward traversal even if discard is confirmed before restoration completes", async () => {
			let router: ReturnType<typeof useAppRouter>;
			function Probe() { router = useAppRouter(); return <output>{router.location.tab}</output>; }
			dom.render(<Probe />);
			act(() => {
				router.navigate({ ...HOME_LOCATION, tab: "settings" });
				router.navigate({ ...HOME_LOCATION, tab: "board" });
				router.navigate({ ...HOME_LOCATION, tab: "artifacts" });
			});
			const length = window.history.length;
			window.history.go(-2);
			await flushLazy(() => router.location.tab === "settings");
			expect(window.location.pathname).toBe("/settings");
			const guard = vi.fn((_next, _current, proceed?: () => void) => { queueMicrotask(() => proceed!()); return false; });
			const unregister = registerRouteLeaveGuard(guard);
			try {
				window.history.go(2);
				await flushLazy(() => router.location.tab === "artifacts");
				expect(guard).toHaveBeenCalledTimes(1);
				expect(dom.container.textContent).toBe("artifacts");
				expect(window.location.pathname).toBe("/artifacts");
				expect(window.history.length).toBe(length);
			} finally {
				unregister();
				window.history.go(-3);
				await flushLazy(() => window.location.pathname === "/");
			}
		});

		it("restores the settings entry pushed by a desktop deep link before a cancelled Back", async () => {
			function Probe() {
				const { navigate, location } = useAppRouter();
				return <button onClick={() => navigate({ ...HOME_LOCATION, tab: "board" })}>{location.tab}</button>;
			}
			dom.render(<Probe />);
			click("button");
			act(() => {
				window.history.pushState(null, "", "/settings");
				window.dispatchEvent(new PopStateEvent("popstate"));
			});
			expect(dom.container.textContent).toBe("settings");
			const blocked = vi.fn(() => false);
			const unregister = registerRouteLeaveGuard(blocked);
			try {
				window.history.back();
				await flushLazy(() => blocked.mock.calls.length > 0 && window.location.pathname !== "/board");
				expect(blocked).toHaveBeenCalledTimes(1);
				expect(window.location.pathname).toBe("/settings");
				expect(dom.container.textContent).toBe("settings");
			} finally {
				unregister();
				window.history.go(-2);
				await flushLazy(() => window.location.pathname === "/");
			}
		});
	});

	afterAll(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
		window.localStorage.clear();
		window.sessionStorage.clear();
		window.history.replaceState(null, "", "/");
		document.title = "";
	});
});
