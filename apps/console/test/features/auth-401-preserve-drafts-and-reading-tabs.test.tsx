// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "@/app/App.tsx";
import { injectArtifactDraft } from "@/app/artifact-draft.ts";
import type { BootstrapResponse, WireIssueDetail } from "@/core/protocol/types.ts";
import { appendDraftAttachments, readDraftAttachments, resetWorkspaceDrafts, RETRY_PREFIX } from "@/core/state/draft-attachments.ts";
import { draftKeyForIssue, draftKeyForThread, readDraft, readDraftState, writeDraft } from "@/core/state/drafts.ts";
import { readView, resetReadingMemory, savePane, saveView } from "@/core/state/reading-memory.ts";
import { apiFetch } from "@/data/api.ts";
import { ColdCache, coldCache } from "@/data/cold-cache.ts";
import { LiveLaneStore } from "@/data/live-lane.ts";
import { SESSION_EXPIRED_REASON, SyncEngine, syncEngine } from "@/data/sync-engine.ts";
import { SyncStore, syncStore } from "@/data/sync-store.ts";
import { PRECOMPRESS_MAX_BYTES } from "@/data/upload-attachment.ts";
import { flush, flushLazy, flushUntil, setInputValue, setTextareaValue } from "../helpers/dom.ts";
import { FakeEventSource, jsonRes, makeBootstrap as makeBootstrapBase, makeIssue } from "../helpers/fixtures.ts";
import { makeOwnerRail, railItemFromIssue } from "../helpers/owner-rail.ts";

class FakeBroadcastBus {
	private readonly peers = new Set<{ closed: boolean; deliver: (data: unknown) => void }>();

	createChannel = () => {
		const listeners = new Set<(ev: { data: unknown }) => void>();
		const peer = {
			closed: false,
			deliver: (data: unknown) => {
				if (peer.closed) return;
				for (const fn of listeners) fn({ data });
			},
		};
		this.peers.add(peer);
		return {
			postMessage: (msg: unknown) => {
				const cloned = structuredClone(msg);
				for (const p of [...this.peers]) {
					if (p !== peer) p.deliver(cloned);
				}
			},
			addEventListener: (_type: "message", fn: (ev: { data: unknown }) => void) => { listeners.add(fn); },
			removeEventListener: (_type: "message", fn: (ev: { data: unknown }) => void) => { listeners.delete(fn); },
			close: () => { peer.closed = true; listeners.clear(); this.peers.delete(peer); },
		};
	};
}

const REPORT_PATH = "deliverables/I1/report.html";
const EXPIRY_BANNER_COPY = "会话已过期，重新登录后可继续（草稿与已打开的报告已保留）";
const GENERIC_AUTH_COPY = "当前工作区已开启访问认证，请先登录后继续";

function buildWorkspaceBootstrap(overrides: Partial<BootstrapResponse> = {}): BootstrapResponse {
	const now = Date.UTC(2026, 11, 25, 10, 0, 0);
	return makeBootstrapBase({
		epoch: "ep-auth-401",
		dbEpoch: "db-auth-401",
		seq: 12,
		serverTime: now,
		onboardingDone: true,
		actors: [{ id: "agent1", name: "Master", kind: "root", status: "idle", updatedAt: now }],
		openIssues: [
			makeIssue({
				id: "I1",
				title: "接口回归评估报告",
				state: "in_progress",
				status: "doing",
				priority: 1,
				assigneeId: "agent1",
				ownerSignal: "notify",
				updatedAt: now - 2_000,
				hasArtifacts: true,
				artifactCount: 1,
				artifactTabs: [{ id: "tab-report", kind: "html", label: "report.html", path: REPORT_PATH }],
			}),
			makeIssue({
				id: "I2",
				title: "数据库索引巡检",
				state: "todo",
				status: "todo",
				priority: 2,
				assigneeId: "agent1",
				updatedAt: now - 4_000,
			}),
		],
		...overrides,
	});
}

function buildIssueDetail(): WireIssueDetail {
	const issue = buildWorkspaceBootstrap().openIssues[0]!;
	return {
		...issue,
		body: `# 接口回归评估报告\n\n请审阅评估结论。\n\n![[${REPORT_PATH}]]`,
	};
}

describe("Passive 401 session expiry preserves drafts, attachments, reading tabs, and expiry notice", () => {
	let container: HTMLDivElement;
	let root: Root;

	beforeEach(() => {
		(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
		Object.defineProperty(window, "innerWidth", { value: 1440, configurable: true, writable: true });
		syncEngine.stop();
		coldCache.clear();
		resetWorkspaceDrafts(true);
		resetReadingMemory(true);
		localStorage.clear();
		sessionStorage.clear();
		syncStore.reset();
		syncStore.setAuthState({ checked: false, authenticated: false });
		window.history.replaceState(null, "", "/");

		vi.stubGlobal(
			"EventSource",
			class extends FakeEventSource {
				constructor(url: string) {
					super(url);
					queueMicrotask(() => this.open());
				}
			},
		);

		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(() => {
		act(() => root.unmount());
		container.remove();
		syncEngine.stop();
		coldCache.clear();
		resetWorkspaceDrafts(true);
		resetReadingMemory(true);
		localStorage.clear();
		sessionStorage.clear();
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
	});

	function installGatewayFetchMock(state: { signedIn: boolean; sayCalls?: Array<{ url: string; body: unknown }> }) {
		return vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
			const method = init?.method ?? "GET";

			if (url.endsWith("/api/session") && method === "GET") {
				return jsonRes({
					signedIn: state.signedIn,
					needSignIn: !state.signedIn,
					mode: state.signedIn ? "owner" : "anonymous",
					role: state.signedIn ? "owner" : "anonymous",
				});
			}
			if (url.endsWith("/api/session") && method === "POST") {
				state.signedIn = true;
				return jsonRes({ ok: true, session: { signedIn: true, needSignIn: false, mode: "owner", role: "owner" } });
			}
			if (url.endsWith("/api/session") && method === "DELETE") {
				state.signedIn = false;
				return jsonRes({ ok: true });
			}

			if (!state.signedIn) {
				return jsonRes({ ok: false, code: "signin", error: "请先登录后继续" }, 401);
			}

			if (url.includes("/api/bootstrap")) return jsonRes(buildWorkspaceBootstrap());
			if (url.includes("/api/sync?")) return jsonRes({ epoch: "ep-auth-401", dbEpoch: "db-auth-401", seq: 12, actions: [], hasMore: false });
			if (url.includes("/api/issues/owner-rail")) {
				const boot = buildWorkspaceBootstrap();
				return jsonRes(makeOwnerRail({ pending: boot.openIssues.map((i) => railItemFromIssue(i, { attentionKind: "needs_reply", openRequestCount: 1 })) }));
			}
			if (url.includes("/api/issues/I1/say") && method === "POST") {
				state.sayCalls?.push({ url, body: init?.body ? JSON.parse(String(init.body)) : null });
				return jsonRes({ ok: true, seq: 13, inboxSeq: 101 });
			}
			if (url.includes("/api/issues/I1")) return jsonRes(buildIssueDetail());
			if (url.includes("/api/deliverables/") && url.includes("/page")) {
				return new Response("<!doctype html><html><body><h1>评估报告</h1></body></html>", {
					status: 200,
					headers: { "content-type": "text/html; charset=utf-8" },
				});
			}
			if (url.includes("/api/settings")) return jsonRes({ ok: true, models: [], settings: {}, fields: [], providers: [] });
			if (url.includes("/api/monitor/spend")) return jsonRes({ window: "24h", totalUsd: 0, pools: [], breakdown: [], destinations: [] });
			return jsonRes({ ok: true });
		});
	}

	async function signInViaLoginGate(passphrase = "workspace-passphrase") {
		const input = container.querySelector<HTMLInputElement>('input[name="password"]');
		expect(input).not.toBeNull();
		act(() => setInputValue(input!, passphrase));
		act(() => container.querySelector<HTMLButtonElement>('button[type="submit"]')!.click());
		await flushLazy(() => container.querySelector("[data-workbench-shell]") !== null);
	}

	it("Scenario 1: passive 401 on wake/resync preserves all drafts, HTML choices, attachments, and open deliverable tabs, keeps expiry banner across follow-up resets, and restores full context on re-login", async () => {
		const auth = { signedIn: true };
		installGatewayFetchMock(auth);
		window.history.replaceState(null, "", "/issue/I1");

		const issueKey = draftKeyForIssue("I1");
		const mainKey = draftKeyForThread("main");
		const secretKey = draftKeyForThread("actor:ephemeral");

		act(() => root.render(<App />));
		await flushLazy(() => container.querySelector("[data-issue-title]") !== null && container.querySelector("textarea") !== null);

		// Open HTML deliverable preview tab (within 250ms debounce window before flush timer fires)
		const openPaneBtn = container.querySelector<HTMLButtonElement>(`[data-ref-embed-card="${REPORT_PATH}"] [data-ref-action="open-pane"]`);
		expect(openPaneBtn).not.toBeNull();
		act(() => openPaneBtn!.click());
		await flushLazy(() => container.querySelector("[data-artifacts-pane]") !== null);
		expect(container.querySelector<HTMLElement>("[data-workbench-shell]")?.dataset.artifactsOpen).toBe("true");

		// Inject HTML deliverable choice (#opt-a) + user reply text + uploaded PNG attachment on I1, plus unsent main chat draft & attachment
		act(() => {
			injectArtifactDraft(
				{ draftId: "d-opt-a", createdAt: Date.now(), frameId: "artifact-viewer", sourceId: REPORT_PATH, mode: "toggle", group: "plan", itemId: "opt-a", text: "[已选方案 A] 采用灰度双写迁移" },
				issueKey,
			);
		});
		const textarea = container.querySelector<HTMLTextAreaElement>("textarea")!;
		act(() => setTextareaValue(textarea, `${textarea.value}\n补充：请在低峰窗口执行并保留回滚开关`));
		const expectedIssueDraft = textarea.value;
		act(() => {
			appendDraftAttachments(issueKey, [
				{ id: "att-png-1", kind: "image", name: "latency-panel.png", url: "/api/images/img-latency-1", mime: "image/png", size: 2048 },
			]);
			writeDraft(mainKey, "主对话未发长草稿：下周发布节奏确认");
			appendDraftAttachments(mainKey, [
				{ id: "att-main-1", kind: "file", name: "release-checklist.md", url: "/api/files/f-checklist-1", mime: "text/markdown", size: 512 },
			]);
			// In-memory scrubbed secret must NEVER persist to localStorage, while staying alive in memory across passive 401
			const tokenDraft = `DEBUG_ENV=${["sk", "proj", "1234567890abcdefghijklmnop1234567890"].join("-")}\n请核对报错日志上下文`;
			writeDraft(secretKey, tokenDraft);
		});
		expect(readDraft(secretKey)).toContain("请核对报错日志上下文");
		expect(localStorage.getItem(secretKey)).toBeNull();

		// Cookie expires -> wake/resync and concurrent API requests hit 401 with generic "请先登录后继续"
		auth.signedIn = false;
		await act(async () => {
			await syncEngine.resync();
			await apiFetch("/api/settings").catch(() => undefined);
		});
		await flushUntil(() => container.querySelector("[data-auth-reason]") !== null);

		// 1. LoginGate shows clear session-expired notice, NOT generic first-time login copy
		const reasonText = container.querySelector("[data-auth-reason]")?.textContent ?? "";
		expect(reasonText).toBe(EXPIRY_BANNER_COPY);
		expect(reasonText).not.toContain(GENERIC_AUTH_COPY);

		// 2. Sync caches clear, secret draft stays memory-only (never written to localStorage), and all 4 localStorage groups remain intact
		expect(syncStore.issues.size).toBe(0);
		expect(coldCache.size).toBe(0);
		expect(localStorage.getItem(secretKey)).toBeNull();
		expect(readDraft(secretKey)).toContain("请核对报错日志上下文");
		expect(localStorage.getItem(issueKey)).not.toBeNull();
		expect(localStorage.getItem(`leaf:draft-att:${issueKey}`)).toContain("latency-panel.png");
		expect(localStorage.getItem(mainKey)).toBe("主对话未发长草稿：下周发布节奏确认");
		expect(localStorage.getItem(`leaf:draft-att:${mainKey}`)).toContain("release-checklist.md");
		expect(localStorage.getItem("leaf.reading.v1")).toContain(REPORT_PATH);
		expect(readDraftState(issueKey).choices).toHaveLength(1);
		expect(readDraftState(issueKey).choices[0]?.itemId).toBe("opt-a");

		// 3. Re-login restores /issue/I1 composer text, HTML choice, attachment chip, open deliverable tab, main chat draft, and memory-scrubbed secret draft
		await signInViaLoginGate();
		await flushLazy(() => container.querySelector("[data-artifacts-pane]") !== null && container.querySelector("textarea") !== null);

		expect(window.location.pathname).toBe("/issue/I1");
		expect(container.querySelector<HTMLElement>("[data-workbench-shell]")?.dataset.artifactsOpen).toBe("true");
		expect(container.querySelector("[data-workspace-header]")?.textContent).toContain("report.html");
		expect(container.querySelector<HTMLTextAreaElement>("textarea")?.value).toBe(expectedIssueDraft);
		expect(container.textContent).toContain("latency-panel.png");
		expect(readDraftState(issueKey).choices[0]?.itemId).toBe("opt-a");
		expect(localStorage.getItem(secretKey)).toBeNull();
		expect(readDraft(secretKey)).toContain("请核对报错日志上下文");

		// Switch to main chat and verify main chat draft + attachment survived unscathed
		act(() => container.querySelector<HTMLButtonElement>("[data-inbox-main-chat]")!.click());
		await flushLazy(() => container.querySelector('[data-chat-pane][data-chat-context="main"] textarea') !== null);
		expect(container.querySelector<HTMLTextAreaElement>("textarea")?.value).toBe("主对话未发长草稿：下周发布节奏确认");
		expect(container.textContent).toContain("release-checklist.md");
	});

	it("Scenario 2: hitting 401 on Send restores the active message & attachments to localStorage without wiping unrelated threads or deliverable tabs", async () => {
		const sayCalls: Array<{ url: string; body: unknown }> = [];
		const auth = { signedIn: true, sayCalls };
		installGatewayFetchMock(auth);
		window.history.replaceState(null, "", "/issue/I1");

		const issue1Key = draftKeyForIssue("I1");
		const issue2Key = draftKeyForIssue("I2");
		const mainKey = draftKeyForThread("main");

		act(() => root.render(<App />));
		await flushLazy(() => container.querySelector("[data-issue-title]") !== null && container.querySelector("textarea") !== null);

		// Open deliverable tab on I1 and seed drafts + attachments across I1, I2, and main chat
		act(() => {
			container.querySelector<HTMLButtonElement>(`[data-ref-embed-card="${REPORT_PATH}"] [data-ref-action="open-pane"]`)!.click();
		});
		await flushLazy(() => container.querySelector("[data-artifacts-pane]") !== null);

		act(() => {
			setTextareaValue(container.querySelector<HTMLTextAreaElement>("textarea")!, "点击发送时刚好过期的工单回复");
			appendDraftAttachments(issue1Key, [
				{ id: "att-send-1", kind: "image", name: "trace-flamegraph.png", url: "/api/images/img-flame-1", mime: "image/png", size: 4096 },
			]);
			writeDraft(mainKey, "主对话里还没写完的另一段草稿");
			appendDraftAttachments(mainKey, [
				{ id: "att-other-main", kind: "file", name: "architecture.pdf", url: "/api/files/f-arch-1", mime: "application/pdf", size: 8192 },
			]);
			writeDraft(issue2Key, "工单 I2 里暂存的排查结论");
		});
		await flush(4);

		// Expire cookie right before clicking Send on I1
		auth.signedIn = false;
		await act(async () => {
			container.querySelector<HTMLButtonElement>("[data-chat-send]")!.click();
		});
		await flushUntil(() => container.querySelector("[data-auth-reason]") !== null);

		expect(container.querySelector("[data-auth-reason]")?.textContent).toBe(EXPIRY_BANNER_COPY);
		// Active composer's text AND attachments are persisted back in localStorage (survives even a reload before sign-in)
		expect(readDraft(issue1Key)).toBe("点击发送时刚好过期的工单回复");
		expect(readDraftAttachments(issue1Key).map((a) => a.name)).toEqual(["trace-flamegraph.png"]);
		expect(localStorage.getItem(issue1Key)).toContain("点击发送时刚好过期的工单回复");
		expect(localStorage.getItem(`leaf:draft-att:${issue1Key}`)).toContain("trace-flamegraph.png");
		// Unrelated threads & reading tabs are 100% untouched
		expect(readDraft(mainKey)).toBe("主对话里还没写完的另一段草稿");
		expect(readDraftAttachments(mainKey).map((a) => a.name)).toEqual(["architecture.pdf"]);
		expect(readDraft(issue2Key)).toBe("工单 I2 里暂存的排查结论");
		expect(localStorage.getItem("leaf.reading.v1")).toContain(REPORT_PATH);

		// Sign back in -> I1 composer still has the unsent message & attachment ready to send, and 4-pane report tab is open
		await signInViaLoginGate();
		await flushLazy(() => container.querySelector("[data-artifacts-pane]") !== null && container.querySelector("textarea") !== null);
		expect(container.querySelector<HTMLTextAreaElement>("textarea")?.value).toBe("点击发送时刚好过期的工单回复");
		expect(container.textContent).toContain("trace-flamegraph.png");
		expect(container.querySelector<HTMLElement>("[data-workbench-shell]")?.dataset.artifactsOpen).toBe("true");

		await act(async () => {
			container.querySelector<HTMLButtonElement>("[data-chat-send]")!.click();
		});
		await flushUntil(() => sayCalls.length === 1);
		expect(sayCalls[0]?.body).toMatchObject({
			text: expect.stringContaining("点击发送时刚好过期的工单回复"),
			images: ["/api/images/img-flame-1"],
		});
		expect(readDraft(mainKey)).toBe("主对话里还没写完的另一段草稿");
		expect(readDraft(issue2Key)).toBe("工单 I2 里暂存的排查结论");
	});

	it("Scenario 3: overnight cold-open tab hitting initial 401 preserves pre-existing localStorage drafts, attachments, and reading tabs and shows expiry notice", async () => {
		const auth = { signedIn: false };
		installGatewayFetchMock(auth);
		window.history.replaceState(null, "", "/issue/I1");

		// 3a. Clean first-time browser with empty localStorage still displays generic auth-enabled prompt
		act(() => root.render(<App />));
		await flushUntil(() => container.querySelector("[data-auth-reason]") !== null);
		expect(container.querySelector("[data-auth-reason]")?.textContent).toBe(GENERIC_AUTH_COPY);

		act(() => root.unmount());
		syncEngine.stop();
		syncStore.reset();
		syncStore.setAuthState({ checked: false, authenticated: false });

		// 3b. Overnight cold-open with pre-existing localStorage drafts, attachments, and reading tabs
		const issueKey = draftKeyForIssue("I1");
		const mainKey = draftKeyForThread("main");
		localStorage.setItem("leaf.workspace.dbEpoch", "db-auth-401");
		writeDraft(issueKey, "隔夜未发完的工单评审草稿");
		writeDraft(mainKey, "隔夜未发完的主对话草稿");
		appendDraftAttachments(issueKey, [
			{ id: "att-overnight-1", kind: "image", name: "overnight-screenshot.png", url: "/api/images/img-overnight-1", mime: "image/png", size: 1024 },
		]);
		localStorage.setItem(
			"leaf.reading.v1",
			JSON.stringify([
				["issue:I1", { body: 320, pane: { mode: "four_pane", active: "tab-report", tabs: [{ id: "tab-report", kind: "html", label: "report.html", path: REPORT_PATH }] } }],
			]),
		);

		root = createRoot(container);
		act(() => root.render(<App />));
		await flushUntil(() => container.querySelector("[data-auth-reason]") !== null);

		// LoginGate immediately shows session-expired notice and leaves all pre-existing localStorage untouched
		expect(container.querySelector("[data-auth-reason]")?.textContent).toBe(EXPIRY_BANNER_COPY);
		expect(localStorage.getItem(issueKey)).toBe("隔夜未发完的工单评审草稿");
		expect(localStorage.getItem(mainKey)).toBe("隔夜未发完的主对话草稿");
		expect(localStorage.getItem(`leaf:draft-att:${issueKey}`)).toContain("overnight-screenshot.png");
		expect(localStorage.getItem("leaf.reading.v1")).toContain(REPORT_PATH);

		// Sign in and verify cold-opened /issue/I1 restores draft, attachment, and deliverable reading tab
		await signInViaLoginGate();
		await flushLazy(() => container.querySelector("[data-artifacts-pane]") !== null && container.querySelector("textarea") !== null);
		expect(container.querySelector<HTMLTextAreaElement>("textarea")?.value).toBe("隔夜未发完的工单评审草稿");
		expect(container.textContent).toContain("overnight-screenshot.png");
		expect(container.querySelector<HTMLElement>("[data-workbench-shell]")?.dataset.artifactsOpen).toBe("true");
		expect(readDraft(mainKey)).toBe("隔夜未发完的主对话草稿");
	});

	it("Scenario 4: cross-tab passive 401 broadcast preserves drafts & reading tabs across all tabs, whereas explicit Sign Out wipes them clean", async () => {
		const bus = new FakeBroadcastBus();
		const sources: FakeEventSource[] = [];
		let syncShould401 = false;

		const makeFetch = () => async <T,>(path: string): Promise<T> => {
			if (path === "/api/bootstrap") return buildWorkspaceBootstrap() as unknown as T;
			if (path.startsWith("/api/sync?") && syncShould401) {
				return apiFetch<T>(path, {
					fetchImpl: async () => jsonRes({ ok: false, code: "signin", error: "请先登录后继续" }, 401),
				});
			}
			return { epoch: "ep-auth-401", dbEpoch: "db-auth-401", seq: 12, actions: [], hasMore: false } as unknown as T;
		};

		const tab1Store = new SyncStore();
		const tab2Store = new SyncStore();
		const tab3Store = new SyncStore();
		const tab1 = new SyncEngine({
			store: tab1Store, live: new LiveLaneStore(), cache: new ColdCache(),
			fetchJson: makeFetch(),
			createEventSource: (url) => { const es = new FakeEventSource(url); sources.push(es); return es; },
			createChannel: bus.createChannel, channelName: "test-auth-401-bc",
		});
		const tab2 = new SyncEngine({
			store: tab2Store, live: new LiveLaneStore(), cache: new ColdCache(),
			fetchJson: makeFetch(),
			createEventSource: (url) => { const es = new FakeEventSource(url); sources.push(es); return es; },
			createChannel: bus.createChannel, channelName: "test-auth-401-bc",
		});
		const tab3 = new SyncEngine({
			store: tab3Store, live: new LiveLaneStore(), cache: new ColdCache(),
			fetchJson: makeFetch(),
			createEventSource: (url) => { const es = new FakeEventSource(url); sources.push(es); return es; },
			createChannel: () => null, channelName: "test-auth-401-bc",
		});

		const issueKey = draftKeyForIssue("I1");
		const mainKey = draftKeyForThread("main");

		try {
			tab1.start();
			await flush(8);
			sources[0]!.open();
			tab2.start();
			tab3.start();
			await flush(8);
			sources[sources.length - 1]!.open();

			// Tab 1 user writes drafts, uploads attachment, and opens deliverable tab
			writeDraft(issueKey, "标签页 1 正在对照报告撰写的长篇草稿");
			writeDraft(mainKey, "标签页 1 主对话待发草稿");
			appendDraftAttachments(issueKey, [
				{ id: "att-tab1", kind: "image", name: "tab1-proof.png", url: "/api/images/img-tab1", mime: "image/png", size: 1536 },
			]);
			saveView("issue:I1", { body: 480 });
			savePane("issue:I1", { mode: "four_pane", active: "tab-report" }, [
				{ id: "tab-report", kind: "html", label: "report.html", path: REPORT_PATH },
			]);

			// Tab 2 hits passive 401 -> broadcasts via BroadcastChannel (to Tab 1) & localStorage (to Tab 3)
			syncShould401 = true;
			expect(await tab2.catchUpDelta()).toBe("auth_required");
			const rawLogout = localStorage.getItem("test-auth-401-bc:logout");
			expect(rawLogout).not.toBeNull();
			window.dispatchEvent(new StorageEvent("storage", { key: "test-auth-401-bc:logout", newValue: rawLogout }));
			await flush(6);

			// All 3 tabs transitioned to unauthenticated with session-expired reason, and zero drafts/attachments/reading tabs were lost
			expect(tab1Store.getAuthState()).toEqual({ authenticated: false, checked: true, reason: SESSION_EXPIRED_REASON });
			expect(tab2Store.getAuthState()).toEqual({ authenticated: false, checked: true, reason: SESSION_EXPIRED_REASON });
			expect(tab3Store.getAuthState()).toEqual({ authenticated: false, checked: true, reason: SESSION_EXPIRED_REASON });
			expect(readDraft(issueKey)).toBe("标签页 1 正在对照报告撰写的长篇草稿");
			expect(readDraft(mainKey)).toBe("标签页 1 主对话待发草稿");
			expect(readDraftAttachments(issueKey).map((a) => a.name)).toEqual(["tab1-proof.png"]);
			expect(localStorage.getItem("leaf.reading.v1")).toContain(REPORT_PATH);
			expect(readView("issue:I1")?.pane?.active).toBe("tab-report");
		} finally {
			tab1.stop();
			tab2.stop();
			tab3.stop();
		}

		// Explicit user click on「退出登录」in /settings MUST wipe drafts (including memory-only secret drafts), attachments, and reading memory clean
		const secretKey = draftKeyForThread("actor:explicit-signout");
		writeDraft(secretKey, `API_TOKEN=${["sk", "proj", "99998888777766665555444433332222"].join("-")}`);
		expect(localStorage.getItem(secretKey)).toBeNull();
		expect(readDraft(secretKey)).toContain("API_TOKEN=");

		const auth = { signedIn: true };
		installGatewayFetchMock(auth);
		window.history.replaceState(null, "", "/settings");

		act(() => root.render(<App />));
		await flushLazy(() => container.querySelector("[data-settings-page] [data-sign-out]") !== null);

		act(() => container.querySelector<HTMLButtonElement>("[data-sign-out]")!.click());
		await flushLazy(() => container.querySelector("[data-auth-reason]")?.textContent?.includes("已退出登录") === true);

		expect(localStorage.getItem(issueKey)).toBeNull();
		expect(localStorage.getItem(mainKey)).toBeNull();
		expect(localStorage.getItem(secretKey)).toBeNull();
		expect(localStorage.getItem(`leaf:draft-att:${issueKey}`)).toBeNull();
		expect(localStorage.getItem("leaf.reading.v1")).toBeNull();
		expect(readDraft(issueKey)).toBe("");
		expect(readDraft(mainKey)).toBe("");
		expect(readDraft(secretKey)).toBe("");
		expect(readDraftAttachments(issueKey)).toEqual([]);
		expect(readView("issue:I1")).toBeUndefined();
	});

	it("Scenario 5: passive 401 during in-flight 600 KiB XHR upload preserves the upload for one-click retry after re-login without silent loss", async () => {
		const auth = { signedIn: true };
		const xhrRequests: Array<{
			url: string;
			body: File | null;
			headers: Record<string, string>;
			aborted: boolean;
			respond: (status: number, body: unknown, headers?: Record<string, string>) => void;
		}> = [];

		class FakeXMLHttpRequest {
			status = 0;
			responseText = "";
			withCredentials = false;
			upload: { onprogress: ((ev: { lengthComputable: boolean; loaded: number }) => void) | null } = { onprogress: null };
			onload: (() => void) | null = null;
			onerror: (() => void) | null = null;
			onabort: (() => void) | null = null;
			private url = "";
			private headers: Record<string, string> = {};
			private resHeaders: Record<string, string> = {};
			private entry?: typeof xhrRequests[number];

			open(_method: string, url: string) { this.url = url; }
			setRequestHeader(key: string, value: string) { this.headers[key.toLowerCase()] = value; }
			getResponseHeader(name: string) { return this.resHeaders[name.toLowerCase()] ?? null; }
			abort() {
				if (this.entry) this.entry.aborted = true;
				this.onabort?.();
			}
			send(body: File) {
				const entry = {
					url: this.url,
					body,
					headers: { ...this.headers },
					aborted: false,
					respond: (status: number, payload: unknown, headers: Record<string, string> = {}) => {
						this.status = status;
						this.resHeaders = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
						this.responseText = typeof payload === "string" ? payload : JSON.stringify(payload);
						this.onload?.();
					},
				};
				this.entry = entry;
				xhrRequests.push(entry);
			}
		}

		// Plain non-mock fetch wrapper so canUseProgressXhr() routes >=512 KiB uploads through XMLHttpRequest
		const gatewayFetch: typeof fetch = async (input, init) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
			const method = init?.method ?? "GET";
			if (url.endsWith("/api/session") && method === "GET") {
				return jsonRes({ signedIn: auth.signedIn, needSignIn: !auth.signedIn, mode: auth.signedIn ? "owner" : "anonymous", role: auth.signedIn ? "owner" : "anonymous" });
			}
			if (url.endsWith("/api/session") && method === "POST") {
				auth.signedIn = true;
				return jsonRes({ ok: true, session: { signedIn: true, needSignIn: false, mode: "owner", role: "owner" } });
			}
			if (!auth.signedIn) return jsonRes({ ok: false, code: "signin", error: "请先登录后继续" }, 401);
			if (url.includes("/api/bootstrap")) return jsonRes(buildWorkspaceBootstrap());
			if (url.includes("/api/sync?")) return jsonRes({ epoch: "ep-auth-401", dbEpoch: "db-auth-401", seq: 12, actions: [], hasMore: false });
			if (url.includes("/api/issues/owner-rail")) {
				const boot = buildWorkspaceBootstrap();
				return jsonRes(makeOwnerRail({ pending: boot.openIssues.map((i) => railItemFromIssue(i, { attentionKind: "needs_reply", openRequestCount: 1 })) }));
			}
			if (url.includes("/api/settings")) return jsonRes({ ok: true, models: [], settings: {}, fields: [], providers: [] });
			if (url.includes("/api/monitor/spend")) return jsonRes({ window: "24h", totalUsd: 0, pools: [], breakdown: [], destinations: [] });
			return jsonRes({ ok: true });
		};
		vi.stubGlobal("fetch", gatewayFetch);
		vi.stubGlobal("XMLHttpRequest", FakeXMLHttpRequest);

		const mainKey = draftKeyForThread("main");
		act(() => root.render(<App />));
		await flushLazy(() => container.querySelector("[data-chat-file-input]") !== null);

		const largeBytes = new Uint8Array(Math.max(600 * 1024, PRECOMPRESS_MAX_BYTES + 64 * 1024));
		const largeFile = new File([largeBytes], "bundle-600k.bin", { type: "application/octet-stream" });
		const fileInput = container.querySelector<HTMLInputElement>("[data-chat-file-input]")!;
		Object.defineProperty(fileInput, "files", { value: [largeFile], configurable: true });
		act(() => fileInput.dispatchEvent(new Event("change", { bubbles: true })));
		await flushUntil(() => xhrRequests.length === 1);
		expect(xhrRequests[0]!.url).toBe("/api/files");

		// Mid-upload passive 401 from /api/files XHR -> LoginGate appears and upload is persisted for retry (NOT silently dropped)
		auth.signedIn = false;
		act(() => {
			xhrRequests[0]!.respond(401, { ok: false, code: "signin", error: "请先登录后继续" });
		});
		await flushUntil(() => container.querySelector("[data-auth-reason]") !== null);
		expect(container.querySelector("[data-auth-reason]")?.textContent).toBe(EXPIRY_BANNER_COPY);
		const retryLsKey = `${RETRY_PREFIX}upload:chat:${mainKey}`;
		expect(localStorage.getItem(retryLsKey)).toContain("bundle-600k.bin");

		// Re-login -> composer restores retryable upload banner with one-click retry button and gates Send until resolved
		await signInViaLoginGate();
		await flushLazy(() => container.querySelector("[data-composer-error]") !== null);
		const errorRow = container.querySelector<HTMLElement>("[data-composer-error]")!;
		expect(errorRow.textContent).toContain("bundle-600k.bin");
		expect(container.querySelector<HTMLButtonElement>("[data-chat-send]")!.disabled).toBe(true);

		const retryBtn = errorRow.querySelector<HTMLButtonElement>("[data-chat-error-retry]")!;
		expect(retryBtn).not.toBeNull();
		act(() => retryBtn.click());
		await flushUntil(() => xhrRequests.length === 2);
		expect(xhrRequests[1]!.body?.name).toBe("bundle-600k.bin");
		expect(xhrRequests[1]!.body?.size).toBe(largeFile.size);

		// Also verify unrelated passive 401 while XHR #2 is STILL pending aborts XHR and preserves retry state
		auth.signedIn = false;
		await act(async () => {
			await syncEngine.resync();
		});
		await flushUntil(() => container.querySelector("[data-auth-reason]") !== null);
		expect(xhrRequests[1]!.aborted).toBe(true);
		expect(localStorage.getItem(retryLsKey)).toContain("bundle-600k.bin");

		// Sign back in via sibling-tab wake (/api/session now signed in) -> exits LoginGate automatically and retries XHR #3 to completion
		auth.signedIn = true;
		Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
		act(() => { document.dispatchEvent(new Event("visibilitychange")); });
		await flushLazy(() => container.querySelector("[data-composer-error]") !== null);
		const secondRetryBtn = container.querySelector<HTMLButtonElement>("[data-composer-error] [data-chat-error-retry]")!;
		expect(secondRetryBtn).not.toBeNull();
		act(() => secondRetryBtn.click());
		await flushUntil(() => xhrRequests.length === 3);

		act(() => {
			xhrRequests[2]!.respond(200, { id: "f-bundle-600k", url: "/api/files/f-bundle-600k", name: "bundle-600k.bin", size: largeFile.size });
		});
		await flushUntil(() => container.querySelector("[data-composer-error]") === null);
		expect(readDraftAttachments(mainKey).map((a) => a.name)).toEqual(["bundle-600k.bin"]);
		expect(localStorage.getItem(retryLsKey)).toBeNull();
		expect(container.querySelector<HTMLButtonElement>("[data-chat-send]")!.disabled).toBe(false);
	});

	it("Scenario 6: multi-tab 401 -> Tab A re-login automatically converges sibling tabs via BroadcastChannel, storage fallback, and throttled wake /api/session probe", async () => {
		const bus = new FakeBroadcastBus();
		const sources: FakeEventSource[] = [];
		let signedIn = true;
		let sessionProbeCalls = 0;

		const makeFetch = () => async <T,>(path: string): Promise<T> => {
			if (path === "/api/session") {
				sessionProbeCalls += 1;
				return { signedIn, needSignIn: !signedIn, mode: signedIn ? "owner" : "anonymous", role: signedIn ? "owner" : "anonymous" } as unknown as T;
			}
			if (!signedIn) {
				return apiFetch<T>(path, {
					fetchImpl: async () => jsonRes({ ok: false, code: "signin", error: "请先登录后继续" }, 401),
				});
			}
			if (path === "/api/bootstrap") return buildWorkspaceBootstrap() as unknown as T;
			return { epoch: "ep-auth-401", dbEpoch: "db-auth-401", seq: 12, actions: [], hasMore: false } as unknown as T;
		};

		const storeA = new SyncStore(), storeB = new SyncStore(), storeC = new SyncStore(), storeD = new SyncStore();
		const tabA = new SyncEngine({
			store: storeA, live: new LiveLaneStore(), cache: new ColdCache(),
			fetchJson: makeFetch(),
			createEventSource: (url) => { const es = new FakeEventSource(url); sources.push(es); return es; },
			createChannel: bus.createChannel, channelName: "test-multitab-relogin",
		});
		const tabB = new SyncEngine({
			store: storeB, live: new LiveLaneStore(), cache: new ColdCache(),
			fetchJson: makeFetch(),
			createEventSource: (url) => { const es = new FakeEventSource(url); sources.push(es); return es; },
			createChannel: bus.createChannel, channelName: "test-multitab-relogin",
		});
		const tabC = new SyncEngine({
			store: storeC, live: new LiveLaneStore(), cache: new ColdCache(),
			fetchJson: makeFetch(),
			createEventSource: (url) => { const es = new FakeEventSource(url); sources.push(es); return es; },
			createChannel: () => null, channelName: "test-multitab-relogin",
		});
		const tabD = new SyncEngine({
			store: storeD, live: new LiveLaneStore(), cache: new ColdCache(),
			fetchJson: makeFetch(),
			createEventSource: (url) => { const es = new FakeEventSource(url); sources.push(es); return es; },
			createChannel: () => null, channelName: "test-multitab-relogin-wake",
		});

		const origNow = Date.now;
		let fakeNow = origNow();
		vi.spyOn(Date, "now").mockImplementation(() => fakeNow);
		Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });

		try {
			tabA.start();
			await flush(8);
			sources[0]!.open();
			tabB.start();
			tabC.start();
			tabD.start();
			await flush(8);
			for (const s of sources) if (!s.closed) s.open();
			expect(storeA.getAuthState().authenticated).toBe(true);
			expect(storeB.getAuthState().authenticated).toBe(true);
			expect(storeC.getAuthState().authenticated).toBe(true);
			expect(storeD.getAuthState().authenticated).toBe(true);

			// 1. Session expires -> all tabs drop to auth_required
			signedIn = false;
			expect(await tabA.catchUpDelta()).toBe("auth_required");
			const rawLogout = localStorage.getItem("test-multitab-relogin:logout");
			expect(rawLogout).not.toBeNull();
			window.dispatchEvent(new StorageEvent("storage", { key: "test-multitab-relogin:logout", newValue: rawLogout }));
			expect(await tabD.catchUpDelta()).toBe("auth_required");
			await flush(6);

			expect(storeA.getAuthState()).toEqual({ authenticated: false, checked: true, reason: SESSION_EXPIRED_REASON });
			expect(storeB.getAuthState()).toEqual({ authenticated: false, checked: true, reason: SESSION_EXPIRED_REASON });
			expect(storeC.getAuthState()).toEqual({ authenticated: false, checked: true, reason: SESSION_EXPIRED_REASON });
			expect(storeD.getAuthState()).toEqual({ authenticated: false, checked: true, reason: SESSION_EXPIRED_REASON });

			// 2. Wake bursts before re-login probe /api/session ONCE (throttled) and stay unauthenticated
			sessionProbeCalls = 0;
			document.dispatchEvent(new Event("visibilitychange"));
			window.dispatchEvent(new Event("focus"));
			await flush(6);
			expect(sessionProbeCalls).toBe(4); // one throttled probe per unauthed tab, NOT 8
			expect(storeD.getAuthState().authenticated).toBe(false);

			// 3. Tab A logs back in -> Tab B converges via BroadcastChannel, Tab C via localStorage storage event
			signedIn = true;
			tabA.onAuthChange(true);
			const rawLogin = localStorage.getItem("test-multitab-relogin:login");
			expect(rawLogin).not.toBeNull();
			window.dispatchEvent(new StorageEvent("storage", { key: "test-multitab-relogin:login", newValue: rawLogin }));
			await flush(8);
			for (const s of sources) if (!s.closed) s.open();
			await flush(4);

			expect(storeA.getAuthState()).toEqual({ authenticated: true, checked: true });
			expect(storeB.getAuthState()).toEqual({ authenticated: true, checked: true });
			expect(storeC.getAuthState()).toEqual({ authenticated: true, checked: true });
			expect(storeA.getConnectionStatus()).toBe("open");
			expect(storeB.getConnectionStatus()).toBe("open");
			expect(storeC.getConnectionStatus()).toBe("open");

			// 4. Tab D (separate channel / missed broadcast) wakes after throttle window -> probes /api/session and recovers automatically
			expect(storeD.getAuthState().authenticated).toBe(false);
			fakeNow += 2_500;
			document.dispatchEvent(new Event("visibilitychange"));
			await flush(8);
			for (const s of sources) if (!s.closed) s.open();
			await flush(4);
			expect(storeD.getAuthState()).toEqual({ authenticated: true, checked: true });
			expect(storeD.getConnectionStatus()).toBe("open");
		} finally {
			tabA.stop();
			tabB.stop();
			tabC.stop();
			tabD.stop();
		}
	});

	it("Scenario 7: quota-fallback memory drafts survive passive 401 and are cleared on explicit logout", async () => {
		const fallbackKey = draftKeyForThread("quota-fallback");
		const origSetItem = Storage.prototype.setItem;
		const setItemSpy = vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, key: string, value: string) {
			if (key === fallbackKey) throw new DOMException("Quota exceeded", "QuotaExceededError");
			return origSetItem.call(this, key, value);
		});

		writeDraft(fallbackKey, "配额满时仅存于内存的长草稿");
		expect(localStorage.getItem(fallbackKey)).toBeNull();
		expect(readDraft(fallbackKey)).toBe("配额满时仅存于内存的长草稿");

		const store = new SyncStore();
		const engine = new SyncEngine({
			store, live: new LiveLaneStore(), cache: new ColdCache(),
			createChannel: () => null,
			createEventSource: (url) => new FakeEventSource(url),
			fetchJson: async <T,>(path: string) => (path === "/api/bootstrap" ? buildWorkspaceBootstrap() : { epoch: "ep-auth-401", seq: 12, actions: [], hasMore: false }) as unknown as T,
		});
		try {
			engine.start();
			await flush(6);
			// Passive 401 preserves memoryFallbackDrafts
			engine.onAuthChange(false, "请先登录后继续", { clearUserData: false });
			expect(readDraft(fallbackKey)).toBe("配额满时仅存于内存的长草稿");
			// Explicit sign-out wipes memoryFallbackDrafts
			engine.onAuthChange(false, "已退出登录，请重新输入口令", { clearUserData: true });
			expect(readDraft(fallbackKey)).toBe("");
		} finally {
			engine.stop();
			setItemSpy.mockRestore();
		}
	});
});
