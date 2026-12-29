// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "@/app/App.tsx";
import { ApiError, type BootstrapResponse } from "@/core/protocol/types.ts";
import {
	appendDraftAttachments,
	readDraftAttachments,
	resetWorkspaceDrafts,
	RETRY_PREFIX,
} from "@/core/state/draft-attachments.ts";
import { draftKeyForIssue, draftKeyForThread, readDraft, writeDraft } from "@/core/state/drafts.ts";
import { readingSessions, readView, resetReadingMemory, savePane, saveView } from "@/core/state/reading-memory.ts";
import { undoScheduler } from "@/core/state/receipt-undo.ts";
import { viewMemory } from "@/ui/view-memory.ts";
import { ColdCache } from "@/data/cold-cache.ts";
import { LiveLaneStore } from "@/data/live-lane.ts";
import { syncEngine, SyncEngine } from "@/data/sync-engine.ts";
import { syncStore, SyncStore } from "@/data/sync-store.ts";
import { FakeEventSource, jsonRes, makeBootstrap as makeBootstrapBase, makeIssue } from "../helpers/fixtures.ts";
import { flush, flushLazy, setInputValue } from "../helpers/dom.ts";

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

function makeBootstrap(overrides: Partial<BootstrapResponse> = {}): BootstrapResponse {
	const now = Date.UTC(2026, 11, 22, 10, 0, 0);
	return makeBootstrapBase({
		epoch: "e-5137",
		dbEpoch: "db-5137",
		seq: 10,
		serverTime: now,
		actors: [{ id: "agent1", name: "Master", kind: "root", status: "idle", updatedAt: now }],
		openIssues: [makeIssue({ id: "I5137", title: "退出登录清理草稿与阅读记忆" })],
		...overrides,
	});
}

function seedPrivateSessionStorage() {
	const mainKey = draftKeyForThread("main");
	const issueKey = draftKeyForIssue("I5137");
	const secretKey = draftKeyForThread("actor:worker1");
	writeDraft(mainKey, "机密草稿：下季度预算与薪酬方案");
	writeDraft(issueKey, "仅限当前账号可见的工单回复草稿");
	writeDraft(secretKey, "sk-proj-" + "1234567890abcdefghijklmnop1234567890");
	appendDraftAttachments(mainKey, [
		{ id: "att-1", kind: "file", name: "board-compensation-2026.pdf", url: "/api/files/f-secret-1",
			mime: "application/pdf", size: 4096 },
	]);
	localStorage.setItem(`${RETRY_PREFIX}chat:${mainKey}`, JSON.stringify([
		{ snapshot: { draftKey: mainKey, draftText: "失败重试草稿", attachments: [], quote: null }, extra: {
			cmid: "cm-1" }, message: "发送失败" },
	]));
	localStorage.setItem(`leaf:upload:${encodeURIComponent(mainKey)}:up-1`, `${Date.now() + 60_000}\0private-upload.png`);
	localStorage.setItem("leaf.mainChatSeen.v1", JSON.stringify({ at: 12345, seq: 10, dbEpoch: "db-5137" }));
	viewMemory.overviewIssueId = "I5137";
	viewMemory.inboxQuery = "薪酬";
	localStorage.setItem("leaf.reading.v1", JSON.stringify([
		["issue:I5137", { body: 420, pane: { mode: "four_pane", active: "tab-1", tabs: [{ id: "tab-1",
			label: "plan.md", path: "deliverables/I5137/plan.md", kind: "md" }] } }],
	]));
	saveView("issue:I5137", { body: 420 });
	savePane("issue:I5137", { mode: "four_pane", tabs: ["tab-1"], active: "tab-1", railPinned: false }, [
		{ id: "tab-1", label: "plan.md", path: "deliverables/I5137/plan.md", kind: "md" },
	]);
	return { mainKey, issueKey, secretKey };
}

function expectPrivateStorageCleared(mainKey: string, issueKey: string, secretKey?: string) {
	expect(localStorage.getItem(mainKey)).toBeNull();
	expect(localStorage.getItem(issueKey)).toBeNull();
	expect(localStorage.getItem(`leaf:draft-att:${mainKey}`)).toBeNull();
	expect(localStorage.getItem(`${RETRY_PREFIX}chat:${mainKey}`)).toBeNull();
	expect(localStorage.getItem(`leaf:upload:${encodeURIComponent(mainKey)}:up-1`)).toBeNull();
	expect(localStorage.getItem("leaf.mainChatSeen.v1")).toBeNull();
	expect(localStorage.getItem("leaf.reading.v1")).toBeNull();
	expect(viewMemory.overviewIssueId).toBeNull();
	expect(viewMemory.inboxQuery).toBe("");
	expect(readDraft(mainKey)).toBe("");
	expect(readDraft(issueKey)).toBe("");
	if (secretKey) expect(readDraft(secretKey)).toBe("");
	expect(readDraftAttachments(mainKey)).toEqual([]);
	expect(readView("issue:I5137")).toBeUndefined();
	expect(readingSessions.size).toBe(0);
	expect(undoScheduler.getPending()).toHaveLength(0);
}

describe(
	"logout & auth-loss clear drafts, attachments and reading memory while preserving them on transient disconnects",
	() => {
	let container: HTMLDivElement;
	let root: Root;

	beforeEach(() => {
		resetWorkspaceDrafts(true);
		resetReadingMemory(true);
		localStorage.clear();
		sessionStorage.clear();
		syncStore.reset();
		syncStore.setAuthState({ checked: false, authenticated: false });
		window.history.replaceState(null, "", "/");
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(() => {
		act(() => root.unmount());
		container.remove();
		syncEngine.stop();
		resetWorkspaceDrafts(true);
		resetReadingMemory(true);
		localStorage.clear();
		sessionStorage.clear();
		vi.restoreAllMocks();
		vi.useRealTimers();
	});

	it(
		"explicit Sign Out in requireAuth mode wipes drafts, attachment metadata, retry/upload keys, " +
			"and reading memory so the next user gets a clean composer",
		async () => {
		vi.spyOn(syncEngine, "start").mockImplementation(() => {});
		vi.spyOn(syncEngine, "stop").mockImplementation(() => {});
		const { mainKey, issueKey, secretKey } = seedPrivateSessionStorage();
		expect(readDraft(secretKey)).toContain("sk-proj-");
		expect(localStorage.getItem(mainKey)).toContain("机密草稿");
		expect(localStorage.getItem(`leaf:draft-att:${mainKey}`)).toContain("board-compensation-2026.pdf");
		expect(localStorage.getItem("leaf.reading.v1")).toContain("I5137");

		let signedIn = true;
		vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
			const method = init?.method ?? "GET";
			if (url.endsWith("/api/session") && method === "GET") {
				return jsonRes({ signedIn, needSignIn: !signedIn, mode: "owner", role: "owner" });
			}
			if (url.endsWith("/api/session") && method === "DELETE") {
				signedIn = false;
				return jsonRes({ ok: true });
			}
			if (url.endsWith("/api/session") && method === "POST") {
				signedIn = true;
				return jsonRes({ ok: true, session: { signedIn: true, needSignIn: false, mode: "owner", role: "owner" } });
			}
			if (url.endsWith("/api/bootstrap")) return jsonRes(makeBootstrap());
			if (url.endsWith("/api/settings")) return jsonRes({ ok: true, models: [], settings: {}, fields: [] });
			return jsonRes({ ok: true, pools: [], breakdown: [], destinations: [], pending: [], recent: [] });
		});

		syncStore.hydrate(makeBootstrap());
		syncStore.setAuthState({ checked: true, authenticated: true });
		act(() => { root.render(<App />); });
		await flushLazy(() => container.querySelector("[data-rail-settings]") !== null);

		// Open Settings and click Sign Out
		act(() => { container.querySelector<HTMLButtonElement>("[data-rail-settings]")!.click(); });
		await flushLazy(() => container.querySelector("[data-settings-page] [data-sign-out]") !== null);
		const undoCommit = vi.fn();
		undoScheduler.enqueue(
			{ id: "undo-5137", draftKey: mainKey, draftText: "待撤回机密消息", label: "撤回", payload: null },
			{ windowMs: 200, commit: undoCommit },
		);
		expect(undoScheduler.getPending()).toHaveLength(1);
		act(() => { container.querySelector<HTMLButtonElement>("[data-sign-out]")!.click(); });
		await flushLazy(() => container.querySelector("[data-auth-reason]")?.textContent?.includes("已退出登录") === true);

		expectPrivateStorageCleared(mainKey, issueKey, secretKey);

		// Reading memory debounce flush, undo timer, or pagehide must NOT re-write cleared state or commit
		await new Promise((r) => setTimeout(r, 300));
		window.dispatchEvent(new Event("pagehide"));
		expect(localStorage.getItem("leaf.reading.v1")).toBeNull();
		expect(undoCommit).not.toHaveBeenCalled();

		// Next user signs in on the same shared browser -> composer is completely clean
		const passInput = container.querySelector<HTMLInputElement>('input[name="password"]')!;
		act(() => setInputValue(passInput, "next-user-passphrase"));
		const submitBtn = container.querySelector<HTMLButtonElement>('button[type="submit"]')!;
		act(() => { submitBtn.click(); });
		await flushLazy(() => container.querySelector("[data-workbench-shell]") !== null);

		// Navigate back to main chat composer and verify zero leaked text or attachment filename
		const mainChatBtn = container.querySelector<HTMLButtonElement>("[data-inbox-main-chat]")!;
		expect(mainChatBtn).not.toBeNull();
		act(() => { mainChatBtn.click(); });
		await flushLazy(() => container.querySelector("textarea") !== null);
		const composer = container.querySelector<HTMLTextAreaElement>("textarea")!;
		expect(composer.value).toBe("");
		expect(container.textContent).not.toContain("board-compensation-2026.pdf");
		expect(container.textContent).not.toContain("机密草稿");
	});

	it(
		"cross-tab BroadcastChannel logout and localStorage logout fallback clear drafts, attachments, " +
			"and pending reading memory",
		async () => {
		const bus = new FakeBroadcastBus();
		const sources: FakeEventSource[] = [];
		const makeEs = (url: string) => { const es = new FakeEventSource(url); sources.push(es); return es; };
		const makeFetch = () => async <T,>(path: string): Promise<T> => {
			if (path === "/api/bootstrap") return makeBootstrap() as unknown as T;
			return { epoch: "e-5137", seq: 10, actions: [], hasMore: false } as unknown as T;
		};

		const leaderStore = new SyncStore();
		const followerStore = new SyncStore();
		const leader = new SyncEngine({
			store: leaderStore, live: new LiveLaneStore(), cache: new ColdCache(),
			fetchJson: makeFetch(), createEventSource: makeEs, createChannel: bus.createChannel,
			channelName: "test-i5137-bc", leaderHeartbeatMs: 5000, leaderTimeoutMs: 15000,
		});
		const follower = new SyncEngine({
			store: followerStore, live: new LiveLaneStore(), cache: new ColdCache(),
			fetchJson: makeFetch(), createEventSource: makeEs, createChannel: bus.createChannel,
			channelName: "test-i5137-bc", leaderHeartbeatMs: 5000, leaderTimeoutMs: 15000,
		});

		const standaloneStore = new SyncStore();
		const standalone = new SyncEngine({
			store: standaloneStore, live: new LiveLaneStore(), cache: new ColdCache(),
			fetchJson: makeFetch(), createEventSource: makeEs, createChannel: () => null,
			channelName: "test-i5137-storage",
		});

		try {
			leader.start();
			await flush(8);
			sources[0]!.open();
			follower.start();
			await flush(8);

			const seeded1 = seedPrivateSessionStorage();
			// Follower logs out -> Leader receives BroadcastChannel logout and clears local state
			follower.onAuthChange(false, "已退出登录，请重新输入口令");
			await flush(6);
			expect(leaderStore.getAuthState().authenticated).toBe(false);
			expectPrivateStorageCleared(seeded1.mainKey, seeded1.issueKey);

			// Standalone tab receives cross-tab localStorage logout fallback
			standalone.start();
			await flush(8);
			sources[sources.length - 1]!.open();
			const seeded2 = seedPrivateSessionStorage();

			window.dispatchEvent(new StorageEvent("storage", {
				key: "test-i5137-storage:logout",
				newValue: JSON.stringify({ from: "other-tab", epoch: standaloneStore.epoch, reason: "已退出登录，请重新输入口令",
					ts: Date.now() }),
			}));
			await flush(6);
			expect(standaloneStore.getAuthState().authenticated).toBe(false);
			expectPrivateStorageCleared(seeded2.mainKey, seeded2.issueKey);
			// Pending reading debounce timer must have been cancelled
			await new Promise((r) => setTimeout(r, 300));
			expect(localStorage.getItem("leaf.reading.v1")).toBeNull();
		} finally {
			leader.stop();
			follower.stop();
			standalone.stop();
		}
	});

	it(
		"401 auth loss clears private drafts/attachments/reading memory, while offline, SSE error, 5xx," +
			" and 410 reset preserve them",
		async () => {
		const sources: FakeEventSource[] = [];
		let syncMode: "ok" | "503" | "410" | "401" = "ok";
		let bootstrapMode: "ok" | "500" = "ok";
		const store = new SyncStore();
		const engine = new SyncEngine({
			store, live: new LiveLaneStore(), cache: new ColdCache(),
			fetchJson: async <T,>(path: string): Promise<T> => {
				if (path === "/api/bootstrap") {
					if (bootstrapMode === "500") throw new ApiError("Internal Server Error", { status: 500, code: "http_500" });
					return makeBootstrap() as unknown as T;
				}
				if (path.startsWith("/api/sync?")) {
					if (syncMode === "503") throw new ApiError("Service Unavailable", { status: 503, code: "http_503" });
					if (syncMode === "410") throw new ApiError("Log truncated", { status: 410, code: "reset_required" });
					if (syncMode === "401") throw new ApiError("Sign in required", { status: 401, code: "signin" });
					return { epoch: "e-5137", seq: 10, actions: [], hasMore: false } as unknown as T;
				}
				return { pending: [], recent: [] } as unknown as T;
			},
			createEventSource: (url) => { const es = new FakeEventSource(url); sources.push(es); return es; },
			createChannel: () => null,
			baseBackoffMs: 20, maxBackoffMs: 40,
		});

		const { mainKey, issueKey } = seedPrivateSessionStorage();
		// Flush reading memory to localStorage so we verify persisted state survives transient failures
		await new Promise((r) => setTimeout(r, 300));
		expect(localStorage.getItem("leaf.reading.v1")).toContain("I5137");

		const expectPrivateStoragePreserved = () => {
			expect(localStorage.getItem(mainKey)).toBe("机密草稿：下季度预算与薪酬方案");
			expect(localStorage.getItem(issueKey)).toBe("仅限当前账号可见的工单回复草稿");
			expect(readDraft(mainKey)).toBe("机密草稿：下季度预算与薪酬方案");
			expect(readDraftAttachments(mainKey).map((a) => a.name)).toEqual(["board-compensation-2026.pdf"]);
			expect(localStorage.getItem("leaf.reading.v1")).toContain("I5137");
			expect(readView("issue:I5137")?.body).toBe(420);
		};

		try {
			engine.start();
			await flush(8);
			expect(sources).toHaveLength(1);
			sources[0]!.open();
			expect(store.getConnectionStatus()).toBe("open");
			expectPrivateStoragePreserved();

			// 1. Offline / online transient disconnect must preserve drafts & reading memory
			window.dispatchEvent(new Event("offline"));
			await flush(4);
			expectPrivateStoragePreserved();

			// 2. HTTP 503 during catchUpDelta must preserve drafts & reading memory
			syncMode = "503";
			expect(await engine.catchUpDelta()).toBe("error");
			expectPrivateStoragePreserved();

			// 3. SSE onerror + HTTP 500 on bootstrap retry must preserve drafts & reading memory
			bootstrapMode = "500";
			sources[sources.length - 1]!.onerror?.();
			await flush(4);
			expectPrivateStoragePreserved();

			// 4. HTTP 410 reset_required with same dbEpoch must preserve drafts & reading memory
			bootstrapMode = "ok";
			syncMode = "410";
			expect(await engine.catchUpDelta()).toBe("reset");
			await flush(8);
			sources[sources.length - 1]!.open();
			expect(store.getAuthState().authenticated).toBe(true);
			expectPrivateStoragePreserved();

			// 5. Passive mid-session HTTP 401 auth expiry preserves local drafts, attachments & reading memory across re-auth
			syncMode = "401";
			expect(await engine.catchUpDelta()).toBe("auth_required");
			await flush(4);
			expect(store.getAuthState()).toEqual({ checked: true, authenticated: false, reason: "会话已失效，请重新登录" });
			expect(store.getConnectionStatus()).toBe("auth_required");
			expectPrivateStoragePreserved();
		} finally {
			engine.stop();
		}
	});
});
