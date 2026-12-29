// @vitest-environment jsdom
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as platform from "@/core/state/platform.ts";
import { App } from "@/app/App.tsx";
import { type EventSourceLike, syncEngine, SyncEngine } from "@/data/sync-engine.ts";
import { syncStore, SyncStore } from "@/data/sync-store.ts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { FakeEventSource, jsonRes, makeBootstrap } from "../helpers/fixtures.ts";
import { ApiError } from "@/core/protocol/types.ts";
import { LiveLaneStore } from "@/data/live-lane.ts";
import { ChatPane } from "@/features/chat/ChatPane.tsx";
import { formatChatErrorMessage, isTransientConnectionError } from "@/features/chat/chat-helpers.ts";
import { OfflineBanner } from "@/features/workbench/WorkbenchChrome.tsx";
import { ToastHost } from "@/ui/feedback/Toast.tsx";
import { flush, flushLazy, flushUntil, setTextareaValue } from "../helpers/dom.ts";
import { readingSessions, savePane, saveView } from "@/core/state/reading-memory.ts";
import { registerLocalBlob, resolveLocalBlobUrl } from "@/core/state/local-blob-cache.ts";
import { getTitleStore } from "@/data/artifact-titles.ts";
import {
	clearCachedArtifactTitles,
	fetchArtifactHtmlDoc,
	recordCachedArtifactTitle,
} from "@/data/artifact-html-cache.ts";
import { coldCache, ColdCache } from "@/data/cold-cache.ts";
import { ArtifactViewer } from "@/features/artifacts/ArtifactViewer.tsx";
import { ChatRuntimeStatusStrip } from "@/features/chat/ChatRuntimeStatusStrip.tsx";
import { MessageList } from "@/features/chat/MessageList.tsx";
import { IssueHeaderBar } from "@/features/issue/IssueHeaderBar.tsx";
import { type WorkbenchPaneContext, WorkbenchShell } from "@/features/workbench/WorkbenchShell.tsx";

describe("Parallel bootstrap and owner-rail cold-start fetch", () => {
	function jsonRes(body: unknown, status = 200): Response {
		return new Response(JSON.stringify(body), {
			status,
			headers: { "content-type": "application/json" },
		});
	}

	async function flushUntil(predicate: () => boolean, maxRounds = 40): Promise<void> {
		for (let i = 0; i < maxRounds; i++) {
			if (predicate()) return;
			await act(async () => {
				await new Promise((r) => setTimeout(r, 15));
			});
		}
	}

	describe("console cold-start performance optimizations", () => {
		let container: HTMLDivElement;
		let root: Root;

		beforeEach(() => {
			localStorage.clear();
			window.history.replaceState(null, "", "/");
			container = document.createElement("div");
			document.body.appendChild(container);
			root = createRoot(container);
		});

		afterEach(() => {
			vi.restoreAllMocks();
			vi.unstubAllGlobals();
			act(() => root.unmount());
			container.remove();
		});

		it(
			"SyncEngine.resync launches /api/bootstrap and /api/issues/owner-rail in parallel without duplicate owner-rail GETs",
			async () => {
			const store = new SyncStore();
			const requestedPaths: string[] = [];
			let resolveBootstrap!: (val: unknown) => void;
			let resolveOwnerRail!: (val: unknown) => void;

			const engine = new SyncEngine({
				store,
				createChannel: () => null,
				createEventSource: (url) => new FakeEventSource(url),
				fetchJson: <T,>(path: string): Promise<T> => {
					requestedPaths.push(path);
					if (path === "/api/bootstrap") {
						return new Promise<unknown>((resolve) => { resolveBootstrap = resolve; }) as Promise<T>;
					}
					if (path === "/api/issues/owner-rail") {
						return new Promise<unknown>((resolve) => { resolveOwnerRail = resolve; }) as Promise<T>;
					}
					return Promise.reject(new Error(`Unexpected path: ${path}`));
				},
			});

			const resyncDone = engine.resync();
			// Both requests must be in-flight before /api/bootstrap resolves (1 RTT instead of 2 serial RTTs)
			expect(requestedPaths).toEqual(["/api/issues/owner-rail", "/api/bootstrap"]);

			resolveOwnerRail({
				pending: [],
				recent: [],
				counts: { pending: 0, pendingNeedsReply: 0, pendingUnread: 0, recent: 0, unread: 0, totalExposed: 0 },
			});
			resolveBootstrap(makeBootstrap({ epoch: "ep-parallel", seq: 1 }));
			await resyncDone;
			await new Promise((r) => setTimeout(r, 10));

			expect(store.getOwnerRail()).not.toBeNull();
			expect(requestedPaths.filter((p) => p === "/api/issues/owner-rail")).toHaveLength(1);
			engine.stop();
		});

		it.each([true, false])("probes the session early only on local hosts, then checks sign-out on /settings (local=%s)", async local => {
			vi.spyOn(platform, "isLocalHostAccess").mockReturnValue(local);
			vi.spyOn(syncEngine, "start").mockImplementation(() => {});
			vi.spyOn(syncEngine, "stop").mockImplementation(() => {});
			vi.spyOn(syncEngine, "onAuthChange").mockImplementation(() => {});
			const fetchedUrls: string[] = [];
			vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
				const url = String(input);
				fetchedUrls.push(url);
				if (url.endsWith("/api/session")) return jsonRes({ signedIn: true, needSignIn: false,
					mode: "owner", role: "owner" });
				if (url.endsWith("/api/settings")) return jsonRes({ ok: true, models: [], settings: {}, fields: [] });
				return jsonRes({ ok: true, pending: [], recent: [], counts: { pending: 0, pendingNeedsReply: 0,
					pendingUnread: 0, recent: 0, unread: 0, totalExposed: 0 } });
			});

			syncStore.reset();
			syncStore.hydrate(makeBootstrap({ onboardingDone: true }));
			syncStore.setAuthState({ checked: true, authenticated: true });

			act(() => { root.render(<App />); });
			await flushUntil(() => container.querySelector("[data-rail-settings]") !== null);

			const sessionRequests = () => fetchedUrls.filter(u => u.endsWith("/api/session"));
			expect(sessionRequests()).toHaveLength(local ? 1 : 0);

			// Navigating to /settings triggers /api/session once and exposes sign-out
			act(() => { container.querySelector<HTMLButtonElement>("[data-rail-settings]")!.click(); });
			await flushLazy(() => container.querySelector("[data-settings-page] footer [data-sign-out]") !== null);
			expect(container.querySelector("[data-settings-page] footer [data-sign-out]")).not.toBeNull();
			expect(sessionRequests()).toHaveLength(local ? 2 : 1);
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

describe("Offline vs auth-required banners and 503 say alerts", () => {
	function dismissAllToasts() {
		for (const btn of [...document.querySelectorAll<HTMLButtonElement>('[data-toast-host] button[aria-label="关闭提示"]')]) {
			act(() => btn.click());
		}
	}

	describe("WorkbenchChrome auth_required vs offline & /api/say 503 alert dedup/localization/recovery", () => {
		let container: HTMLDivElement;
		let root: Root;

		beforeEach(() => {
			(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
			localStorage.clear();
			sessionStorage.clear();
			container = document.createElement("div");
			document.body.appendChild(container);
			root = createRoot(container);
		});

		afterEach(() => {
			dismissAllToasts();
			act(() => root.unmount());
			container.remove();
			localStorage.clear();
			sessionStorage.clear();
			vi.restoreAllMocks();
		});

		it(
			"distinguishes auth_required from network offline in OfflineBanner and triggers re-authentication instead of resync",
			() => {
			const store = new SyncStore();
			store.hydrate(makeBootstrap());
			store.setAuthState({ authenticated: true, checked: true });
			const resyncSpy = vi.spyOn(syncEngine, "resync").mockResolvedValue(undefined);
			const onAuthSpy = vi.spyOn(syncEngine, "onAuthChange").mockImplementation(() => {});

			store.setConnectionStatus("auth_required");
			act(() => root.render(<OfflineBanner store={store} />));

			const banner = container.querySelector<HTMLElement>("[data-offline-banner]");
			expect(banner).not.toBeNull();
			expect(banner?.getAttribute("data-connection-status")).toBe("auth_required");
			expect(banner?.textContent).toContain("访问口令或会话已失效");
			expect(banner?.textContent).toContain("重新登录");
			expect(banner?.textContent).not.toContain("服务连接已断开");
			expect(banner?.textContent).not.toContain("立即重连");
			expect(container.querySelector("[data-offline-reconnect]")).toBeNull();

			const reauthBtn = container.querySelector<HTMLButtonElement>("[data-offline-reauth]");
			expect(reauthBtn).not.toBeNull();
			act(() => reauthBtn!.click());
			expect(resyncSpy).not.toHaveBeenCalled();
			expect(onAuthSpy).toHaveBeenCalledWith(false, expect.stringContaining("访问口令"));
			expect(store.getAuthState()).toMatchObject({ authenticated: false, checked: true });

			// Network offline still renders reconnect button and calls syncEngine.resync()
			act(() => store.setConnectionStatus("offline"));
			expect(container.querySelector("[data-offline-reauth]")).toBeNull();
			const reconnectBtn = container.querySelector<HTMLButtonElement>("[data-offline-reconnect]");
			expect(reconnectBtn?.textContent).toContain("立即重连");
			expect(container.textContent).toContain("服务连接已断开");
			act(() => reconnectBtn!.click());
			expect(resyncSpy).toHaveBeenCalledTimes(1);
		});

		it("distinguishes auth_required in ChatPane inlineOffline banner", () => {
			const store = new SyncStore();
			store.hydrate(makeBootstrap());
			store.setAuthState({ authenticated: true, checked: true });
			store.setConnectionStatus("auth_required");
			const resyncSpy = vi.spyOn(syncEngine, "resync").mockResolvedValue(undefined);
			const onAuthSpy = vi.spyOn(syncEngine, "onAuthChange").mockImplementation(() => {});

			act(() => root.render(<ChatPane store={store} liveLane={new LiveLaneStore()} inlineOffline />));
			const banner = container.querySelector<HTMLElement>("[data-chat-offline-banner]");
			expect(banner?.textContent).toContain("重新登录");
			expect(banner?.textContent).not.toContain("立即重连");
			expect(container.querySelector("[data-chat-reconnect]")).toBeNull();
			const reauthBtn = container.querySelector<HTMLButtonElement>("[data-chat-reauth]");
			expect(reauthBtn).not.toBeNull();
			act(() => reauthBtn!.click());
			expect(resyncSpy).not.toHaveBeenCalled();
			expect(onAuthSpy).toHaveBeenCalledWith(false, expect.stringContaining("访问口令"));
			expect(store.getAuthState().authenticated).toBe(false);
		});

		it(
			"localizes raw Kernel socket closed / 503 errors, renders a single role='alert' without " +
				"duplicate toast, and clears cleanly on reconnect or retry",
			async () => {
			const store = new SyncStore();
			store.hydrate(makeBootstrap({ actors: [{ id: "agent1", name: "Master", kind: "root",
				status: "idle", updatedAt: Date.now() }] }));
			store.setConnectionStatus("open");

			let mode: "503" | "502" | "403" | "200" = "503";
			const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
				if (String(input) === "/api/say" && init?.method === "POST") {
					if (mode === "503") return jsonRes({ ok: false, code: "KERNEL_UNAVAILABLE", error: "Kernel socket closed" }, 503);
					if (mode === "502") return jsonRes({ ok: false, code: "KERNEL_ERROR", error: "KernelClient socket closed" }, 502);
					if (mode === "403") return jsonRes({ ok: false, code: "FORBIDDEN", error: "无权发送消息" }, 403);
					return jsonRes({ ok: true, inboxSeq: 101, seq: 11 });
				}
				return jsonRes({ ok: true, settings: {}, models: [] });
			}) as unknown as typeof fetch;

			act(() => root.render(<><ChatPane store={store} liveLane={new LiveLaneStore()}
				fetchImpl={fetchImpl} /><ToastHost /></>));
			dismissAllToasts();

			const sendText = async (text: string) => {
				const textarea = container.querySelector<HTMLTextAreaElement>("textarea")!;
				act(() => setTextareaValue(textarea, text));
				await act(async () => container.querySelector<HTMLButtonElement>("[data-chat-send]")!.click());
			};

			const retryOnline = () => act(async () => { window.dispatchEvent(new Event("online")); });

			// 1. POST /api/say 503 with raw "Kernel socket closed" -> single localized role="alert", no duplicate toast,
			// draft preserved
			await sendText("验证 503 去重与中文提示");
			for (let i = 0; i < 3; i++) await retryOnline();
			await flushUntil(() => container.querySelector("[data-composer-error]") !== null);

			const alerts = container.querySelectorAll('[role="alert"]');
			expect(alerts).toHaveLength(1);
			expect(container.querySelector('[data-toast-host] [role="alert"]')).toBeNull();
			const errText = alerts[0]!.textContent ?? "";
			expect(errText).toContain("本地 Leaf 服务暂时不可用");
			expect(errText).not.toContain("Kernel socket closed");
			expect(container.querySelector<HTMLTextAreaElement>("textarea")!.value).toBe("验证 503 去重与中文提示");

			// 2. Network reconnect ("reconnecting" -> "open") auto-clears transient inline alert while keeping restored draft
			act(() => store.setConnectionStatus("reconnecting"));
			act(() => store.setConnectionStatus("open"));
			await flushUntil(() => container.querySelector('[role="alert"]') === null);
			expect(container.querySelector("[data-composer-error]")).toBeNull();
			expect(container.querySelector<HTMLTextAreaElement>("textarea")!.value).toBe("验证 503 去重与中文提示");

			// 3. 502 KernelClient socket closed -> retry recovers cleanly with 200
			mode = "502";
			await act(async () => container.querySelector<HTMLButtonElement>("[data-chat-send]")!.click());
			for (let i = 0; i < 3; i++) await retryOnline();
			await flushUntil(() => container.querySelector("[data-composer-error]") !== null);
			expect(container.querySelectorAll('[role="alert"]')).toHaveLength(1);
			expect(container.querySelector("[data-composer-error]")?.textContent).not.toContain("KernelClient");

			mode = "200";
			await act(async () => container.querySelector<HTMLButtonElement>("[data-chat-error-retry]")!.click());
			await flushUntil(() => container.querySelector("[data-composer-error]") === null &&
				container.querySelector<HTMLTextAreaElement>("textarea")!.value === "");
			expect(container.querySelectorAll('[role="alert"]')).toHaveLength(0);

			// 4. Non-transient 403 error does NOT auto-clear on reconnect
			mode = "403";
			await sendText("非断连报错");
			await flushUntil(() => container.querySelector("[data-composer-error]") !== null);
			expect(container.querySelector("[data-composer-error]")?.textContent).toContain("无权发送消息");
			act(() => store.setConnectionStatus("reconnecting"));
			act(() => store.setConnectionStatus("open"));
			expect(container.querySelector("[data-composer-error]")?.textContent).toContain("无权发送消息");
		});

		it("still shows a single localized toast when the user switches away before /api/say 503 fails", async () => {
			const store = new SyncStore();
			store.hydrate(makeBootstrap({ actors: [{ id: "agent1", name: "Master", kind: "root",
				status: "idle", updatedAt: Date.now() }] }));
			store.setConnectionStatus("open");

			let resolveSay!: (res: Response) => void;
			const fetchImpl = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
				if (String(input) === "/api/say" && init?.method === "POST") {
					return new Promise<Response>((resolve) => { resolveSay = resolve; });
				}
				return Promise.resolve(jsonRes({ ok: true, settings: {}, models: [] }));
			}) as unknown as typeof fetch;

			act(() => root.render(<><ChatPane store={store} liveLane={new LiveLaneStore()}
				fetchImpl={fetchImpl} /><ToastHost /></>));
			dismissAllToasts();

			act(() => setTextareaValue(container.querySelector<HTMLTextAreaElement>("textarea")!, "后台发送失败提示"));
			await act(async () => container.querySelector<HTMLButtonElement>("[data-chat-send]")!.click());

			// Switch composer away before /api/say rejects
			act(() => root.render(<ToastHost />));
			for (let i = 0; i < 4; i++) {
				if (i) await act(async () => { window.dispatchEvent(new Event("online")); });
				await act(async () => resolveSay(jsonRes({ ok: false, error: "Kernel socket closed" }, 503)));
			}
			await flushUntil(() => container.querySelector('[data-toast-host] [role="alert"]') !== null);

			const alerts = container.querySelectorAll('[role="alert"]');
			expect(alerts).toHaveLength(1);
			expect(alerts[0]!.textContent).toContain("本地 Leaf 服务暂时不可用");
			expect(alerts[0]!.textContent).not.toContain("Kernel socket closed");
		});

		it("classifies & localizes transient kernel/network errors while preserving Chinese and localizing non-transient errors",
			() => {
			const cases = [
				new ApiError("Kernel socket closed", { status: 503, code: "http_503" }),
				new ApiError("KernelClient socket closed", { status: 502, code: "KERNEL_ERROR" }),
				new ApiError("connect ENOENT /tmp/kernel.sock", { status: 502, code: "KERNEL_ERROR" }),
				new ApiError("Service Unavailable", { status: 503, code: "SERVICE_UNAVAILABLE" }),
			];
			for (const err of cases) {
				expect(isTransientConnectionError(err)).toBe(true);
				const msg = formatChatErrorMessage(err, "发送失败");
				expect(msg).toContain("本地 Leaf 服务暂时不可用");
				expect(msg).not.toMatch(/Kernel|ENOENT|Service Unavailable/i);
			}
			expect(isTransientConnectionError(new TypeError("Failed to fetch"))).toBe(true);
			expect(formatChatErrorMessage(new TypeError("Failed to fetch"), "发送失败")).toContain("无法连接到本地 Leaf 服务");
			expect(formatChatErrorMessage(new ApiError("服务维护中，请稍候", { status: 503, code: "SERVICE_UNAVAILABLE" }),
				"发送失败")).toBe("服务维护中，请稍候");
			expect(isTransientConnectionError(new ApiError("Forbidden", { status: 403, code: "FORBIDDEN" }))).toBe(false);
			expect(formatChatErrorMessage(new ApiError("Forbidden", { status: 403, code: "FORBIDDEN" }),
				"发送失败")).toBe("权限不足，当前会话无法执行该操作");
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

describe("Scroll anchor persistence and silent resync recovery", () => {
	let container: HTMLDivElement, root: Root;

	beforeEach(() => {
		readingSessions.clear();
		sessionStorage.clear();
		localStorage.removeItem("leaf.reading.v1");
		coldCache.clear();
		clearCachedArtifactTitles(coldCache);
		container = document.body.appendChild(document.createElement("div"));
		root = createRoot(container);
	});

	afterEach(() => {
		act(() => root.unmount());
		container.remove();
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
	});

	const makeMessages = (count: number, prefix = "msg") =>
		Array.from({ length: count }, (_, i) => ({
			id: `${prefix}${i}`, threadId: "issue:I200", role: "user" as const, text: `message ${i}`,
				senderId: "user", createdAt: 1000 + i,
		}));

	it("restores main and issue chat anchors across page reload and snaps to bottom when an anchor is evicted",
		async () => {
		// Persist a mid-list anchor for main and an issue into localStorage, then reload module.
		saveView("main", { chat: { id: "msg10", offset: 12, top: 960 } });
		savePane("main", { mode: "four_pane", active: "report" }, [{ id: "report", kind: "html",
			label: "Report", path: "report.html" }]);
		saveView("issue:I100", { chat: { id: "msg10", offset: 12, top: 960 } });
		window.dispatchEvent(new Event("pagehide"));
		vi.resetModules();
		const fresh = await import("@/core/state/reading-memory.ts");
		expect(fresh.readView("main")?.pane).toMatchObject({ mode: "four_pane", active: "report",
			tabs: [{ path: "report.html" }] });
		expect(fresh.readView("main")?.chat).toEqual({ id: "msg10", offset: 12, top: 960 });
		expect(fresh.readView("issue:I100")?.chat).toMatchObject({ id: "msg10", offset: 12, top: 960 });

		// Evicted anchor in MessageList (!loadingHistory) falls back to latest bottom instead of stale saved.top.
		saveView("issue:I200", { chat: { id: "evicted-msg", offset: 20, top: 1200 } });
		const rows = makeMessages(30, "recent");
		act(() => root.render(<MessageList scrollKey="issue:I200" activeIssueId="I200" messages={rows}
			loadingIssueReplies={false} />));
		const scroller = container.querySelector<HTMLElement>("[data-message-list] .overflow-y-auto")!;
		expect(scroller.scrollTop).toBeGreaterThan(2000);
		expect(container.querySelector("[data-jump-latest]")).toBeNull();
	});

	it(
		"keeps connection open and preserves recovery strip during silent resync after inline reauth, " +
			"and resets on thread switch",
		async () => {
		const store = new SyncStore();
		const blockedActor = { id: "root", kind: "root" as const, name: "Master", status: "error" as const,
			model: "codex", statusLine: "invalid_grant: codex token auth_expired", updatedAt: 1000 };
		const bootstrap = {
			epoch: "ep1", minSeq: 1, seq: 10, serverTime: 1000, build: "test",
			actors: [blockedActor],
			openIssues: [], issueDeps: [], recentMessages: [], unreadRepliesCount: 0,
		};
		store.hydrate(bootstrap);
		store.setConnectionStatus("open");

		let resolveBootstrap!: (v: typeof bootstrap) => void;
		const bootstrapPending = new Promise<typeof bootstrap>((r) => { resolveBootstrap = r; });
		const fakeEs = (): EventSourceLike => ({ addEventListener: () => {}, onopen: null, onerror: null, close: () => {} });
		const engine = new SyncEngine({
			store,
			createEventSource: fakeEs,
			createChannel: () => null,
			fetchJson: async (path) => (path === "/api/bootstrap" ? (await bootstrapPending) as never : ({} as never)),
		});
		const resyncPromise = engine.resync({ silent: true });
		expect(store.getConnectionStatus()).toBe("open");

		const json = (body: unknown) => new Response(JSON.stringify(body), { headers: {
			"content-type": "application/json" } });
		const poolFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input), method = (init?.method ?? "GET").toUpperCase();
			if (url.endsWith("/reauth") && method === "POST") return json({ ok: true, job: { jobId: "job-1",
				status: "running", message: "wait", reauthMode: "device_auth" } });
			if (url.includes("/reauth/job-1")) return json({ ok: true, job: { jobId: "job-1", status: "succeeded",
				message: "done", reauthMode: "device_auth" } });
			if (url.endsWith("/api/actors/root/resume") && method === "POST") return json({ ok: true,
				resumed: false, status: "idle" });
			return json({ ok: true, clientLocality: "local", slots: [{ nodeId: "n1", slotId: "codex-1",
				cli: "codex", status: "auth_required", quarantineReason: "invalid_grant", reauthMode: "device_auth",
					reauthSupported: true }] });
		}) as unknown as typeof fetch;
		act(() => root.render(<ChatPane store={store} issueId={null} fetchImpl={poolFetch} />));
		expect(container.querySelector("[data-chat-offline-banner]")).toBeNull();
		expect(container.querySelector("[data-chat-inline-reauth]")).not.toBeNull();

		await act(async () => { resolveBootstrap(bootstrap); await resyncPromise; });
		engine.stop();

		// Recovery feedback belongs to the originating thread.
		vi.useFakeTimers();
		act(() => root.render(<ChatRuntimeStatusStrip actor={blockedActor} allActors={[blockedActor]}
			activeIssueId="I100" messages={[]} awaitingReplySince={null} fetchImpl={poolFetch} />));
		await act(async () => { container.querySelector<HTMLButtonElement>("[data-chat-inline-reauth]")!
			.click(); await Promise.resolve(); await Promise.resolve(); });
		await act(async () => { await vi.dynamicImportSettled(); });
		await act(async () => { await vi.advanceTimersByTimeAsync(1300); });
		expect(container.querySelector("[data-chat-auth-recovered]")).not.toBeNull();

		act(() => root.render(<ChatRuntimeStatusStrip actor={blockedActor} allActors={[blockedActor]}
			activeIssueId="I200" messages={[]} awaitingReplySince={null} fetchImpl={poolFetch} />));
		expect(container.querySelector("[data-chat-auth-recovered]")).toBeNull();
		vi.useRealTimers();
	});

	it(
		"bumps background issue artifact refreshNonce on update, invalidates ColdCache on workspace " +
			"switch, and supports manual refresh",
		async () => {
		const store = new SyncStore();
		store.hydrate({
			epoch: "ep1", minSeq: 1, seq: 1, serverTime: 1000, build: "test",
			actors: [{ id: "root", kind: "root", name: "Master", status: "idle", workDir: "/ws-a", updatedAt: 1000 }],
			openIssues: [
				{ id: "I100", title: "Issue 100", state: "open", priority: 1, updatedAt: 1000, hasArtifacts: false,
					artifactCount: 0, sources: [] },
				{ id: "I200", title: "Issue 200", state: "open", priority: 1, updatedAt: 1000, hasArtifacts: false,
					artifactCount: 0, sources: [] },
			],
			issueDeps: [], recentMessages: [], unreadRepliesCount: 0,
		});
		vi.stubGlobal("fetch", undefined);
		let ctx!: WorkbenchPaneContext;
		const show = (id: string | null) => act(() => root.render(
			<WorkbenchShell viewportWidth={1440} store={store} selectedIssueId={id}
				issueDetailPanel={(view) => { ctx = view; return null; }} />,
		));
		show("I100");
		act(() => ctx.openArtifactTab({ id: "path:README.md", label: "README.md", path: "README.md", kind: "md" }));
		expect(ctx.activeArtifactTab?.refreshNonce).toBeUndefined();

		// Switch to I200 (no open artifact tabs), then deliver a file-update message to background I100.
		show("I200");
		expect(ctx.artifactsOpen).toBe(false);
		act(() => {
			store.applyAction({
				seq: 2, entityType: "message", entityId: "m-update", op: "upsert",
				payload: { id: "m-update", threadId: "issue:I100", role: "assistant", issueId: "I100",
					text: "已更新 [[README.md]]", senderId: "root", createdAt: 2000 },
			});
		});
		show("I100");
		expect(ctx.activeArtifactTab?.refreshNonce).toBe(1);

		// A synced workspace change invalidates artifacts from the previous directory.
		coldCache.set("artifact:text:/api/work-file?path=README.md", { text: "old-a" });
		recordCachedArtifactTitle("README.md", "# Old A", "md", coldCache);
		act(() => store.applyAction({
			seq: 3, entityType: "actor", entityId: "root", op: "upsert",
			payload: { ...store.actors.get("root")!, workDir: "/ws-b", updatedAt: 3000 },
		}));
		expect(coldCache.peek("artifact:text:/api/work-file?path=README.md")).toBeUndefined();

		// Manual refresh button revalidates and renders fresh content.
		let version = 1;
		const localCache = new ColdCache();
		const viewerFetch = vi.fn(async () => new Response(`content v${version++}`, { headers: {
			"content-type": "text/plain" } })) as unknown as typeof fetch;
		act(() => root.render(<ArtifactViewer issueId="I100" tab={{ id: "path:README.md", label: "README.md",
			path: "README.md", kind: "md" }} cache={localCache} fetchImpl={viewerFetch} />));
		await flush();
		expect(container.textContent).toContain("content v1");
		await act(async () => { container.querySelector<HTMLButtonElement>("[data-artifact-refresh]")!
			.click(); await flush(); });
		expect(container.textContent).toContain("content v2");
	});

	it("invalidates artifact flights, titles and blobs when the DB changes in place and reuses inbox IDs", async () => {
		const store = new SyncStore(), url = "/api/deliverables/report.html/1/page";
		const snapshot = makeBootstrap({ dbEpoch: "old", actors: [{ ...makeBootstrap().actors[0]!, workDir: "/same" }] });
		const msg = { id: "inbox:1", threadId: "main", role: "assistant" as const, text: "[[report.html]]",
			senderId: "root", createdAt: 100 };
		store.hydrate({ ...snapshot, recentMessages: [msg] });
		vi.stubGlobal("fetch", undefined);
		let ctx!: WorkbenchPaneContext;
		act(() => root.render(<WorkbenchShell viewportWidth={1440} store={store} artifactsPanel={
			view => { ctx = view; return null; }} />));
		act(() => ctx.openArtifactTab({ id: "report", label: "Report", path: "report.html", kind: "html" }));
		const revoke = vi.fn();
		vi.stubGlobal("URL", class extends URL { static revokeObjectURL = revoke; });
		registerLocalBlob("/image", "blob:old");
		recordCachedArtifactTitle("report.html", "<title>Old</title>", "html");
		expect(getTitleStore(coldCache).titles.size).toBeGreaterThan(0);
		coldCache.set("artifact:text:old", "old");
		let signal!: AbortSignal, resolve!: (res: Response) => void;
		const pending = fetchArtifactHtmlDoc(url, { fetchImpl: (_, opts) => new Promise(done => {
			signal = opts!.signal!; resolve = done; }) });
		act(() => store.hydrate({ ...snapshot, dbEpoch: "new", seq: 0 }));
		expect(signal.aborted).toBe(true);
		resolve(new Response("<title>late</title>", { headers: { "content-type": "text/html" } }));
		await expect(pending).rejects.toMatchObject({ name: "AbortError" });
		expect(coldCache.size).toBe(0);
		expect(getTitleStore(coldCache).titles.size).toBe(0);
		expect(resolveLocalBlobUrl("/image")).toBe("/image");
		expect(revoke).toHaveBeenCalledWith("blob:old");
		expect(ctx.activeArtifactTab).toBeNull();
		act(() => ctx.openArtifactTab({ id: "report", label: "Report", path: "report.html", kind: "html" }));
		act(() => store.applyAction({ seq: 1, op: "upsert", entityType: "message", entityId: msg.id, payload: msg }));
		expect(ctx.activeArtifactTab?.refreshNonce).toBe(1);
	});

	it("prevents mobile < 768px dominant preview hijack on re-entry and labels mobile back button from origin", () => {
		vi.stubGlobal("fetch", undefined);
		let ctx!: WorkbenchPaneContext;
		const show = (id: string | null, compactPane: "main" | "inbox" | "chat" | "artifacts") => act(() => root.render(
			<WorkbenchShell viewportWidth={390} selectedIssueId={id} compactPane={compactPane}
				artifactsPanel={(view) => { ctx = view; return null; }} />,
		));
		show("I100", "main");
		act(() => ctx.openArtifactTab({ id: "a", label: "a.md", path: "a.md", kind: "md" }));
		show("I200", "main");
		show("I100", "main");
		expect(container.querySelector("[data-workbench-shell]")?.getAttribute("data-compact-pane")).toBe("main");

		const onMobileBack = vi.fn();
		act(() => root.render(
			<IssueHeaderBar issueId="I100" isModal={false} backLabel="看板" stateMeta={{ label: "进行中",
				tone: "neutral", blockers: [] } as never}
				mobileMode onMobileBack={onMobileBack} store={syncStore} />,
		));
		const backBtn = container.querySelector<HTMLButtonElement>("[data-mobile-back]")!;
		expect(backBtn.getAttribute("aria-label")).toBe("返回看板");
		act(() => backBtn.click());
		expect(onMobileBack).toHaveBeenCalledTimes(1);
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
