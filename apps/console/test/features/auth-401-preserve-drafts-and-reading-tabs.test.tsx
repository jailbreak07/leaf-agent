// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "@/app/App.tsx";
import { injectArtifactDraft } from "@/app/artifact-draft.ts";
import type { BootstrapResponse, WireIssueDetail } from "@/core/protocol/types.ts";
import { appendDraftAttachments, readDraftAttachments, resetWorkspaceDrafts } from "@/core/state/draft-attachments.ts";
import { draftKeyForIssue, draftKeyForThread, readDraft, readDraftState, writeDraft } from "@/core/state/drafts.ts";
import { readView, resetReadingMemory, savePane, saveView } from "@/core/state/reading-memory.ts";
import { apiFetch } from "@/data/api.ts";
import { ColdCache, coldCache } from "@/data/cold-cache.ts";
import { LiveLaneStore } from "@/data/live-lane.ts";
import { SESSION_EXPIRED_REASON, SyncEngine, syncEngine } from "@/data/sync-engine.ts";
import { SyncStore, syncStore } from "@/data/sync-store.ts";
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
			// In-memory scrubbed secret must NEVER persist to localStorage and must be scrubbed from memory on 401
			writeDraft(secretKey, "sk-proj-" + "1234567890abcdefghijklmnop1234567890");
		});
		expect(readDraft(secretKey)).toContain("sk-proj-");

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

		// 2. Sensitive in-memory caches are cleared, while all 4 localStorage groups remain intact
		expect(syncStore.issues.size).toBe(0);
		expect(coldCache.size).toBe(0);
		expect(readDraft(secretKey)).toBe("");
		expect(localStorage.getItem(issueKey)).not.toBeNull();
		expect(localStorage.getItem(`leaf:draft-att:${issueKey}`)).toContain("latency-panel.png");
		expect(localStorage.getItem(mainKey)).toBe("主对话未发长草稿：下周发布节奏确认");
		expect(localStorage.getItem(`leaf:draft-att:${mainKey}`)).toContain("release-checklist.md");
		expect(localStorage.getItem("leaf.reading.v1")).toContain(REPORT_PATH);
		expect(readDraftState(issueKey).choices).toHaveLength(1);
		expect(readDraftState(issueKey).choices[0]?.itemId).toBe("opt-a");

		// 3. Re-login restores /issue/I1 composer text, HTML choice, attachment chip, open deliverable tab, and main chat draft
		await signInViaLoginGate();
		await flushLazy(() => container.querySelector("[data-artifacts-pane]") !== null && container.querySelector("textarea") !== null);

		expect(window.location.pathname).toBe("/issue/I1");
		expect(container.querySelector<HTMLElement>("[data-workbench-shell]")?.dataset.artifactsOpen).toBe("true");
		expect(container.querySelector("[data-workspace-header]")?.textContent).toContain("report.html");
		expect(container.querySelector<HTMLTextAreaElement>("textarea")?.value).toBe(expectedIssueDraft);
		expect(container.textContent).toContain("latency-panel.png");
		expect(readDraftState(issueKey).choices[0]?.itemId).toBe("opt-a");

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

		// Explicit user click on「退出登录」in /settings MUST wipe drafts, attachments, and reading memory clean
		const auth = { signedIn: true };
		installGatewayFetchMock(auth);
		window.history.replaceState(null, "", "/settings");

		act(() => root.render(<App />));
		await flushLazy(() => container.querySelector("[data-settings-page] [data-sign-out]") !== null);

		act(() => container.querySelector<HTMLButtonElement>("[data-sign-out]")!.click());
		await flushLazy(() => container.querySelector("[data-auth-reason]")?.textContent?.includes("已退出登录") === true);

		expect(localStorage.getItem(issueKey)).toBeNull();
		expect(localStorage.getItem(mainKey)).toBeNull();
		expect(localStorage.getItem(`leaf:draft-att:${issueKey}`)).toBeNull();
		expect(localStorage.getItem("leaf.reading.v1")).toBeNull();
		expect(readDraft(issueKey)).toBe("");
		expect(readDraft(mainKey)).toBe("");
		expect(readDraftAttachments(issueKey)).toEqual([]);
		expect(readView("issue:I1")).toBeUndefined();
	});
});
