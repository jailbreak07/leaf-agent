// @vitest-environment jsdom
import { App } from "@/app/App.tsx";
import type { BootstrapResponse, WireActor, WireIssueSummary } from "@/core/protocol/types.ts";
import { modKeyLabel, writeSendShortcut } from "@/core/state/platform.ts";
import { formatLocalTime } from "@/core/state/relative-time.ts";
import { coldCache, ColdCache } from "@/data/cold-cache.ts";
import { LiveLaneStore } from "@/data/live-lane.ts";
import { syncEngine } from "@/data/sync-engine.ts";
import { syncStore, SyncStore } from "@/data/sync-store.ts";
import { BranchConversation } from "@/features/chat/BranchConversation.tsx";
import { ConversationsPage } from "@/features/conversations/ConversationsPage.tsx";
import { IssueDetailPane } from "@/features/issue/IssueDetailPane.tsx";
import { KanbanBoard } from "@/features/monitor/KanbanBoard.tsx";
import { QuickDispatchModal } from "@/features/settings/QuickDispatchModal.tsx";
import { CollaborationDrawer } from "@/ui/feedback/CollaborationDrawer.tsx";
import { ToastHost } from "@/ui/feedback/Toast.tsx";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { jsonRes } from "../helpers/fixtures.ts";
import { flushLazy } from "../helpers/dom.ts";

async function flush(rounds = 6): Promise<void> {
	for (let i = 0; i < rounds; i += 1) {
		await act(async () => {
			await new Promise((r) => setTimeout(r, 10));
		});
	}
}

function setTextarea(el: HTMLTextAreaElement, value: string): void {
	Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(el, value);
	el.dispatchEvent(new Event("input", { bubbles: true }));
	el.dispatchEvent(new Event("change", { bubbles: true }));
}

function makeIssue(id: string, title: string, overrides: Partial<WireIssueSummary> = {}): WireIssueSummary {
	const now = Date.now();
	return {
		id, title, state: "doing", status: "doing", priority: 1, updatedAt: now - 5_000,
		hasArtifacts: false, artifactCount: 0, sources: [], ...overrides,
	};
}

function makeBootstrap(overrides: Partial<BootstrapResponse> = {}): BootstrapResponse {
	const now = Date.now();
	return {
		epoch: "ep-i3923", minSeq: 1, seq: 10, serverTime: now, build: "test",
		actors: [{ id: "agent1", name: "Master", kind: "root", status: "idle", updatedAt: now }],
		openIssues: [], issueDeps: [], recentMessages: [], unreadRepliesCount: 0,
		...overrides,
	};
}

describe("Quick Dispatch in official Console & actor delegatedAt time hints", () => {
	let container: HTMLDivElement;
	let root: Root;

	beforeEach(() => {
		localStorage.clear();
		window.history.replaceState(null, "", "/");
		Object.defineProperty(window, "innerWidth", { value: 1440, configurable: true, writable: true });
		if (typeof HTMLDialogElement !== "undefined") {
			HTMLDialogElement.prototype.showModal = vi.fn(function (this: HTMLDialogElement) { this.setAttribute("open", ""); });
			HTMLDialogElement.prototype.close = vi.fn(function (this: HTMLDialogElement) { this.removeAttribute("open"); });
		}
		delete (globalThis as Record<string, unknown>).__TAURI__;
		delete (globalThis as Record<string, unknown>).__LEAF_DESKTOP_BRIDGE__;
		Object.defineProperty(document, "hidden", { value: false, configurable: true });
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(() => {
		act(() => root.unmount());
		container.remove();
		delete (globalThis as Record<string, unknown>).__TAURI__;
		delete (globalThis as Record<string, unknown>).__LEAF_DESKTOP_BRIDGE__;
		Object.defineProperty(document, "hidden", { value: false, configurable: true });
		vi.restoreAllMocks();
	});

	it("official App consumes Tauri quick_dispatch_requested in visible window and dispatches to /api/say", async () => {
		// Desktop overlays share the same Tauri channel with Quick Dispatch.
		const listeners = new Set<(ev: { payload: unknown }) => void>();
		(globalThis as Record<string, unknown>).__TAURI__ = {
			event: {
				listen: vi.fn(async (channel: string, cb: (ev: { payload: unknown }) => void) => {
					if (channel === "leaf-desktop://event") listeners.add(cb);
					return () => { listeners.delete(cb); };
				}),
			},
		};
		vi.spyOn(syncEngine, "start").mockImplementation(() => {});
		vi.spyOn(syncEngine, "stop").mockImplementation(() => {});
		vi.spyOn(syncEngine, "onAuthChange").mockImplementation(() => {});
		const posted: Array<{ url: string; body: Record<string, unknown> }> = [];
		vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
			if (url.includes("/api/say")) {
				posted.push({ url, body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown> });
				return jsonRes({ ok: true, seq: 42, input: "inbox:99" });
			}
			return jsonRes({ ok: true, items: [] });
		});

		coldCache.clear();
		syncStore.reset();
		syncStore.hydrate(makeBootstrap());
		syncStore.setAuthState({ checked: true, authenticated: true });

		act(() => root.render(<App />));
		await flushLazy(() => listeners.size > 0);

		expect(listeners.size).toBeGreaterThan(0);
		expect(container.querySelector("[data-quick-dispatch]")).toBeNull();

		act(() => {
			for (const listener of listeners) listener({
				payload: { type: "quick_dispatch_requested", request: { origin: "menubar" } },
			});
		});
		await flushLazy(() => !!document.body.querySelector("[data-quick-dispatch-input]"));
		const input = document.body.querySelector<HTMLTextAreaElement>("[data-quick-dispatch-input]");
		expect(input).not.toBeNull();
		expect(document.activeElement).toBe(input);

		act(() => setTextarea(input!, "请汇总今天的三路调研进度"));
		expect(document.body.textContent).toContain("Enter 发送 · Shift+Enter 换行");
		expect(document.querySelector("[data-quick-dispatch-submit]")?.getAttribute("title")).toBe("派发（Enter）");
		const shiftNewline = new KeyboardEvent("keydown", { key: "Enter", shiftKey: true, bubbles: true, cancelable: true });
		act(() => { input!.dispatchEvent(shiftNewline); });
		expect(shiftNewline.defaultPrevented).toBe(false);
		expect(posted).toHaveLength(0);
		act(() => {
			input!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
		});
		await flush(3);

		expect(posted).toHaveLength(1);
		expect(posted[0]?.body.text).toBe("请汇总今天的三路调研进度");
		expect(document.body.querySelector("[data-quick-dispatch]")).toBeNull();
		expect(syncStore.getRecentMessages().some((m) => m.text === "请汇总今天的三路调研进度" && !m.pending)).toBe(true);
	});

	it("hidden window wake-up focuses QuickDispatch input once window becomes visible and focused", async () => {
		const listeners = new Map<string, (ev: { payload: unknown }) => void>();
		(globalThis as Record<string, unknown>).__TAURI__ = {
			event: {
				listen: vi.fn(async (channel: string, cb: (ev: { payload: unknown }) => void) => {
					listeners.set(channel, cb);
					return () => {};
				}),
			},
		};
		Object.defineProperty(document, "hidden", { value: true, configurable: true });
		const store = new SyncStore();
		store.hydrate(makeBootstrap());

		act(() => root.render(<QuickDispatchModal store={store} />));
		await flush(1);

		act(() => {
			listeners.get("leaf-desktop://event")?.({
				payload: { type: "quick_dispatch_requested", request: { origin: "menubar", prefill: "离线核实" } },
			});
		});

		const input = document.body.querySelector<HTMLTextAreaElement>("[data-quick-dispatch-input]");
		expect(input).not.toBeNull();
		expect(input?.value).toBe("离线核实");

		// Simulate focus lost while hidden, then Tauri win.show() + win.set_focus()
		act(() => input!.blur());
		expect(document.activeElement).not.toBe(input);

		Object.defineProperty(document, "hidden", { value: false, configurable: true });
		act(() => {
			document.dispatchEvent(new Event("visibilitychange"));
			window.dispatchEvent(new Event("focus"));
		});
		expect(document.activeElement).toBe(input);
	});

	it("keeps the selected issue through navigation and refreshes it on reopen", async () => {
		let emit: (ev: unknown) => void;
		(globalThis as Record<string, unknown>).__LEAF_DESKTOP_BRIDGE__ = {
			subscribe: (cb: typeof emit) => { emit = cb; },
		};
		const store = new SyncStore();
		const posts: string[] = [];
		const fetchImpl: typeof fetch = async (input, init) => {
			if (init?.method === "POST") posts.push(new URL(input instanceof Request ? input.url : input,
				location.href).pathname);
			return jsonRes({ ok: true, seq: 88 });
		};
		const renderIssue = (id: string) => act(() => root.render(<QuickDispatchModal activeIssueId={id}
			store={store} fetchImpl={fetchImpl} />));
		const open = () => act(() => emit({ type: "quick_dispatch_requested", request: { prefill: "approve I123" } }));
		const selected = () => document.querySelector('[data-quick-dispatch-target][aria-checked="true"]')
			?.getAttribute("data-quick-dispatch-target");

		renderIssue("I123");
		open();
		act(() => document.querySelector<HTMLButtonElement>('[data-quick-dispatch-target="issue:I123"]')!.click());
		expect(selected()).toBe("issue:I123");
		renderIssue("I124");
		expect(selected()).toBe("issue:I123");
		const input = document.querySelector<HTMLTextAreaElement>("[data-quick-dispatch-input]")!;
		expect(input.value).toBe("approve I123");
		await act(async () => { input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter",
			metaKey: true, bubbles: true })); });
		expect(posts).toEqual(["/api/issues/I123/say"]);
		expect(input.isConnected).toBe(false);
		open();
		expect(selected()).toBe("issue:I124");
	});

	it("supports direct bridge subscribe, target switching (issue & branch actor), IME/Esc guards, and error rollback",
		async () => {
		let emitBridge: ((ev: unknown) => void) | null = null;
		(globalThis as Record<string, unknown>).__LEAF_DESKTOP_BRIDGE__ = {
			subscribe: (cb: (ev: unknown) => void) => {
				emitBridge = cb;
				return () => { emitBridge = null; };
			},
		};
		const store = new SyncStore();
		store.hydrate(makeBootstrap({
			actors: [
				{ id: "agent1", name: "Master", kind: "root", status: "idle", updatedAt: Date.now() },
				{ id: "worker-a", name: "搜索调研 A", kind: "worker", status: "running", issueId: "I3823", updatedAt: Date.now() },
			],
			openIssues: [makeIssue("I3823", "并行调研需求变更")],
		}));
		const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
		let failNext = false;
		const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
			const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
			calls.push({ url, body });
			if (failNext) return jsonRes({ error: "服务暂不可用" }, 503);
			return jsonRes({ ok: true, seq: 88 });
		}) as unknown as typeof fetch;

		const triggerBtn = document.createElement("button");
		document.body.appendChild(triggerBtn);
		triggerBtn.focus();

		const onBeforeOpen = vi.fn();
		act(() => root.render(
			<>
				<QuickDispatchModal activeIssueId="I3823" activeActorId="worker-a" onBeforeOpen={onBeforeOpen}
					store={store} fetchImpl={fetchImpl} />
				<ToastHost />
			</>,
		));

		act(() => emitBridge?.({ type: "quick_dispatch_requested", request: { origin: "hotkey" } }));
		expect(onBeforeOpen).toHaveBeenCalledTimes(1);

		const input = document.body.querySelector<HTMLTextAreaElement>("[data-quick-dispatch-input]")!;
		expect(input).not.toBeNull();
		// Select issue target
		const issueTarget = document.body.querySelector<HTMLButtonElement>('[data-quick-dispatch-target="issue:I3823"]');
		expect(issueTarget).not.toBeNull();
		act(() => issueTarget!.click());

		act(() => setTextarea(input, "补充离线运行硬要求"));
		expect(document.body.textContent).toContain("Enter 发送 · Shift+Enter 换行");
		expect(document.querySelector("[data-quick-dispatch-submit]")?.getAttribute("title")).toBe("派发（Enter）");
		// IME composing Enter must NOT submit (compositionstart/end, isComposing: true, and WebKit/Safari keyCode === 229)
		act(() => {
			input.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
			input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
			input.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
		});
		expect(calls).toHaveLength(0);
		const composingEv = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
		Object.defineProperty(composingEv, "isComposing", { value: true });
		act(() => { input.dispatchEvent(composingEv); });
		expect(calls).toHaveLength(0);
		const webkitImeEv = new KeyboardEvent("keydown", { key: "Enter", keyCode: 229, bubbles: true, cancelable: true });
		Object.defineProperty(webkitImeEv, "isComposing", { value: false });
		act(() => { input.dispatchEvent(webkitImeEv); });
		expect(calls).toHaveLength(0);

		// Error keeps dialog open & text intact, rolls back optimistic message
		failNext = true;
		act(() => { input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })); });
		await flush(2);
		expect(calls).toHaveLength(1);
		expect(calls[0]?.url).toContain("/api/issues/I3823/say");
		expect(calls[0]?.body.seenRequestSeqs).toEqual([]);
		expect(document.body.querySelector("[data-quick-dispatch-error]")?.textContent).toContain("服务暂不可用");
		expect(input.value).toBe("补充离线运行硬要求");
		expect(store.getRecentMessages().some((m) => m.text === "补充离线运行硬要求")).toBe(false);

		// Switch to branch actor target and succeed
		failNext = false;
		const actorTarget = document.body.querySelector<HTMLButtonElement>('[data-quick-dispatch-target="actor:worker-a"]');
		expect(actorTarget).not.toBeNull();
		act(() => actorTarget!.click());
		// Shift+Enter must NOT submit
		act(() => { input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", shiftKey: true,
			bubbles: true, cancelable: true })); });
		expect(calls).toHaveLength(1);
		// Re-trigger without prefill while already open preserves typed text
		act(() => emitBridge?.({ type: "quick_dispatch_requested", request: { origin: "menubar" } }));
		expect(input.value).toBe("补充离线运行硬要求");
		act(() => { input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })); });
		await flush(2);

		expect(calls).toHaveLength(2);
		expect(calls[1]?.url).toContain("/api/say");
		expect(calls[1]?.body.to).toBe("worker-a");
		expect(document.body.querySelector("[data-quick-dispatch]")).toBeNull();
		expect(document.activeElement).toBe(triggerBtn);

		// Re-open with explicit mod-enter preference: plain Enter inserts newline, Ctrl+Enter submits, Escape restores focus
		act(() => writeSendShortcut("mod-enter"));
		act(() => emitBridge?.({ type: "quick_dispatch_requested", request: { origin: "hotkey", prefill: "组合键派发" } }));
		const reopened = document.body.querySelector<HTMLTextAreaElement>("[data-quick-dispatch-input]")!;
		expect(reopened.value).toBe("组合键派发");
		expect(document.body.textContent).toContain(`${modKeyLabel()}Enter 发送 · Enter 换行`);
		expect(document.querySelector("[data-quick-dispatch-submit]")?.getAttribute("title")).toBe(
			`派发（${modKeyLabel()}Enter）`);
		const plainNewline = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
		act(() => { reopened.dispatchEvent(plainNewline); });
		expect(plainNewline.defaultPrevented).toBe(false);
		expect(calls).toHaveLength(2);
		act(() => { reopened.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true,
			bubbles: true, cancelable: true })); });
		await flush(2);
		expect(calls).toHaveLength(3);
		expect(calls[2]?.body.text).toBe("组合键派发");
		expect(document.body.querySelector("[data-quick-dispatch]")).toBeNull();
		expect(document.activeElement).toBe(triggerBtn);

		// Re-open and close with Escape restores focus
		act(() => emitBridge?.({ type: "quick_dispatch_requested", request: { origin: "hotkey", prefill: "草稿" } }));
		const reopened2 = document.body.querySelector<HTMLTextAreaElement>("[data-quick-dispatch-input]")!;
		expect(reopened2.value).toBe("草稿");
		act(() => { reopened2.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true,
			cancelable: true })); });
		expect(document.body.querySelector("[data-quick-dispatch]")).toBeNull();
		expect(document.activeElement).toBe(triggerBtn);
		triggerBtn.remove();
	});

	it("SyncStore preserves delegatedAt across sync updates on same issue and drops/clears it on issue switch or null",
		() => {
		const store = new SyncStore();
		const delegatedTs = Date.UTC(2026, 11, 19, 6, 15, 0);
		store.hydrate(makeBootstrap({
			actors: [
				{ id: "w1", name: "调研 A", kind: "worker", status: "running", issueId: "I3823",
					delegatedAt: delegatedTs, updatedAt: delegatedTs + 1000 },
			],
		}));
		expect(store.actors.get("w1")?.delegatedAt).toBe(delegatedTs);

		// Partial upsert on same issue preserves delegatedAt
		store.applyAction({
			seq: 11, op: "upsert", entityType: "actor", entityId: "w1",
			payload: { id: "w1", name: "调研 A", kind: "worker", status: "running", issueId: "I3823",
				updatedAt: delegatedTs + 5000 },
		});
		expect(store.actors.get("w1")?.delegatedAt).toBe(delegatedTs);

		// Switching to another issue without delegatedAt must NOT carry over old delegatedAt
		store.applyAction({
			seq: 12, op: "upsert", entityType: "actor", entityId: "w1",
			payload: { id: "w1", name: "调研 A", kind: "worker", status: "running", issueId: "I9999",
				updatedAt: delegatedTs + 9000 },
		});
		expect(store.actors.get("w1")?.delegatedAt).toBeUndefined();

		// Explicit null clears delegatedAt
		store.applyAction({
			seq: 13, op: "upsert", entityType: "actor", entityId: "w1",
			payload: { id: "w1", name: "调研 A", kind: "worker", status: "idle", issueId: "I9999",
				delegatedAt: null, updatedAt: delegatedTs + 10_000 },
		});
		expect(store.actors.get("w1")?.delegatedAt).toBeNull();
	});

	it(
		"renders factual delegatedAt time hints in CollaborationDrawer, IssueDetailPane, " +
			"BranchConversation, ConversationsPage, and KanbanBoard without fabricating verification status",
		async () => {
		const now = Date.now();
		const startOfToday = new Date(now).setHours(0, 0, 0, 0);
		const delegatedTs = Math.max(startOfToday, now - 10 * 60_000);
		const expectedClock = formatLocalTime(delegatedTs, now);
		expect(expectedClock).toMatch(/^\d{2}:\d{2}$/);

		const workerWithDelegation: WireActor = {
			id: "w-research", name: "离线方案调研", kind: "worker", status: "running",
			issueId: "I3823", delegatedAt: delegatedTs, updatedAt: now - 30_000, model: "delegate:codex",
		};
		const workerWithoutDelegation: WireActor = {
			id: "w-dev", name: "无关开发任务", kind: "worker", status: "running",
			issueId: "I3900", delegatedAt: null, updatedAt: now - 20_000, model: "delegate:claude",
		};
		const issue3823 = makeIssue("I3823", "三方案离线调研", { assigneeId: "w-research", updatedAt: now - 10_000 });
		const issue3900 = makeIssue("I3900", "无关开发任务", { assigneeId: "w-dev", updatedAt: now - 10_000 });

		// 1. CollaborationDrawer
		act(() => root.render(
			<CollaborationDrawer
				open
				actors={[workerWithDelegation, workerWithoutDelegation]}
				issueTitles={new Map([["I3823", issue3823.title], ["I3900", issue3900.title]])}
				onClose={() => {}}
			/>,
		));
		const rowWith = container.querySelector('[data-collaborator-row="w-research"]');
		const rowWithout = container.querySelector('[data-collaborator-row="w-dev"]');
		expect(rowWith?.querySelector("[data-collaborator-delegated-at]")?.textContent).toBe(`委派于 ${expectedClock}`);
		expect(rowWithout?.querySelector("[data-collaborator-delegated-at]")).toBeNull();
		expect(container.textContent).not.toMatch(/已核实|未核实|已过期/);

		// 2. IssueDetailPane
		const store = new SyncStore();
		store.hydrate(makeBootstrap({
			actors: [
				{ id: "agent1", name: "Master", kind: "root", status: "idle", updatedAt: now },
				workerWithDelegation,
				workerWithoutDelegation,
			],
			openIssues: [issue3823, issue3900],
		}));
		const detailFetch = vi.fn(async () => jsonRes({ ...issue3823, body: "调研正文" })) as unknown as typeof fetch;
		act(() => root.render(<IssueDetailPane issueId="I3823" store={store} cache={new ColdCache()}
			liveLane={new LiveLaneStore()} fetchImpl={detailFetch} />));
		await flush(2);
		expect(container.querySelector("[data-issue-delegated-at]")?.textContent).toBe(`委派于 ${expectedClock}`);
		expect(container.textContent).not.toMatch(/已核实|未核实/);

		// 3. BranchConversation
		vi.spyOn(globalThis, "fetch").mockResolvedValue(jsonRes({ rounds: [] }));
		act(() => root.render(<BranchConversation actor={workerWithDelegation} issues={[issue3823]}
			store={store} liveLane={new LiveLaneStore()} />));
		expect(container.querySelector("[data-branch-delegated-at]")?.textContent).toBe(`委派于 ${expectedClock}`);

		// 4. ConversationsPage (tree open)
		localStorage.setItem("leaf.chat.treeOpen", "true");
		act(() => root.render(
			<ConversationsPage
				actorId="w-research"
				onSelectActor={() => {}}
				onOpenIssue={() => {}}
				renderConversation={() => <div />}
				store={store}
			/>,
		));
		expect(container.querySelector("[data-actor-row-delegated-at]")?.textContent).toContain(`委派于 ${expectedClock}`);

		// 5. KanbanBoard
		act(() => root.render(<KanbanBoard store={store} />));
		const workerBtn = container.querySelector('[data-kanban-worker="w-research"]');
		expect(workerBtn?.querySelector("[data-kanban-worker-delegated-at]")?.textContent).toContain(`委派于 ${expectedClock}`);
		const workerBtnNoDeleg = container.querySelector('[data-kanban-worker="w-dev"]');
		expect(workerBtnNoDeleg?.querySelector("[data-kanban-worker-delegated-at]")).toBeNull();
	});

	it.each(["main", "issue"] as const)(
		"QuickDispatch settles on SyncStore echo before late 504 (%s) without duplicate /say", async (kind) => {
		const store = new SyncStore();
		store.hydrate(makeBootstrap({ openIssues: [makeIssue("I3501", "回归测试工单")] }));
		const pending: Array<{ url: string; body: Record<string, unknown>; resolve: (r: Response) => void }> = [];
		const fetchImpl = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
			const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
			if (url.endsWith("/say")) {
				return new Promise<Response>((resolve) => { pending.push({ url, body, resolve }); });
			}
			return Promise.resolve(jsonRes({ ok: true }));
		}) as unknown as typeof fetch;

		act(() => root.render(
			<>
				<QuickDispatchModal
					listenHostEvents={false}
					externalRequest={{ seq: 1 }}
					activeIssueId="I3501"
					store={store}
					fetchImpl={fetchImpl}
				/>
				<ToastHost />
			</>,
		));
		await flush(1);

		act(() => document.querySelector<HTMLButtonElement>(`[data-quick-dispatch-target="${kind ===
			"issue" ? "issue:I3501" : "main"}"]`)!.click());
		const input = document.querySelector<HTMLTextAreaElement>("[data-quick-dispatch-input]")!;
		act(() => setTextarea(input, "只执行一次"));
		act(() => document.querySelector<HTMLButtonElement>("[data-quick-dispatch-submit]")!.click());
		await flush(1);

		expect(pending).toHaveLength(1);
		const cmid = String(pending[0]!.body.clientMutationId);
		const issueId = kind === "issue" ? "I3501" : null;
		expect(pending[0]!.url).toBe(kind === "issue" ? "/api/issues/I3501/say" : "/api/say");

		// SSE echo arrives before HTTP POST completes
		act(() => {
			store.applyAction({
				seq: 11,
				ts: Date.now(),
				entityType: "message",
				entityId: "inbox:777",
				op: "upsert",
				clientMutationId: cmid,
				payload: {
					id: "inbox:777",
					threadId: issueId ? `issue:${issueId}` : "main",
					issueId,
					role: "user",
					senderName: "Owner",
					text: "只执行一次",
					createdAt: Date.now(),
					clientMutationId: cmid,
				},
			} as Parameters<SyncStore["applyAction"]>[0]);
		});
		await flush(2);

		// Modal immediately converges as delivered and closes; no error or locked spinner
		expect(document.querySelector("[data-quick-dispatch]")).toBeNull();
		expect(document.body.textContent).toContain("已派发给");

		// Late 504 must NOT reopen error state, roll back message, or trigger another /say
		pending[0]!.resolve(new Response(null, { status: 504 }));
		await flush(2);

		expect(document.querySelector("[data-quick-dispatch]")).toBeNull();
		expect(document.querySelector("[data-quick-dispatch-error]")).toBeNull();
		expect(store.getRecentMessages().map((m) => m.id)).toEqual(["inbox:777"]);
		expect(pending).toHaveLength(1);
	});

	it.each(["main", "issue:I3501", "actor:worker-a"])("unlocks a hung dispatch to %s and deduplicates retries",
		async (target) => {
		vi.useFakeTimers();
		try {
			const store = new SyncStore();
			store.hydrate(makeBootstrap({
				actors: [{ id: "worker-a", name: "成员", kind: "worker", status: "running", updatedAt: Date.now() }],
				openIssues: [makeIssue("I3501", "测试")],
			}));
			const posts: RequestInit[] = [];
			let finish!: (res: Response) => void;
			const fetchImpl: typeof fetch = async (_, init) => {
				if (init?.method === "POST") {
					posts.push(init);
					if (posts.length === 1) return new Promise<Response>((resolve) => { finish = resolve; });
				}
				return jsonRes({ ok: true, seq: 12 });
			};
			act(() => root.render(<QuickDispatchModal listenHostEvents={false} externalRequest={{ seq: 1, prefill: " 核对清单 " }}
				activeIssueId="I3501" activeActorId="worker-a" store={store} fetchImpl={fetchImpl} />));
			const recipient = document.querySelector<HTMLButtonElement>('[data-quick-dispatch-target="' + target + '"]')!;
			const input = document.querySelector<HTMLTextAreaElement>("[data-quick-dispatch-input]")!;
			const submit = document.querySelector<HTMLButtonElement>("[data-quick-dispatch-submit]")!;
			act(() => recipient.click());
			act(() => submit.click());
			expect(submit.disabled).toBe(true);
			await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
			expect(posts[0]?.signal?.aborted).toBe(true);
			expect(document.querySelector("[data-quick-dispatch-error]")?.textContent).toContain("未确认送达");
			expect(input.disabled || recipient.disabled || submit.disabled).toBe(false);
			expect(input.value).toBe(" 核对清单 ");
			expect(recipient.getAttribute("aria-checked")).toBe("true");
			await act(async () => finish(jsonRes({ ok: true })));
			expect(document.querySelector("[data-quick-dispatch]")).not.toBeNull();
			const { clientMutationId } = JSON.parse(String(posts[0]?.body));
			expect(clientMutationId).toBeTruthy();
			if (target === "main") {
				act(() => store.hydrate(makeBootstrap({ recentMessages: [{
					id: "inbox:12", threadId: "main", role: "user", text: "核对清单", createdAt: Date.now(), clientMutationId,
				}] })));
			}
			await act(async () => submit.click());
			if (target === "main") expect(posts).toHaveLength(1);
			else expect(posts[1]?.body).toEqual(posts[0]?.body);
			expect(document.querySelector("[data-quick-dispatch]")).toBeNull();
		} finally { vi.useRealTimers(); }
	});

	it("#3: QuickDispatch locks target radios in-flight and reuses clientMutationId on unconfirmed 504 retry",
		async () => {
		const store = new SyncStore();
		store.hydrate(makeBootstrap({ openIssues: [makeIssue("I3501", "回归测试工单")] }));
		const pending: Array<{ url: string; body: Record<string, unknown>; resolve: (r: Response) => void }> = [];
		const fetchImpl = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
			const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
			return new Promise<Response>((resolve) => { pending.push({ url, body, resolve }); });
		}) as unknown as typeof fetch;

		act(() => root.render(
			<>
				<QuickDispatchModal
					listenHostEvents={false}
					externalRequest={{ seq: 1 }}
					activeIssueId="I3501"
					store={store}
					fetchImpl={fetchImpl}
				/>
				<ToastHost />
			</>,
		));
		await flush(1);

		act(() => document.querySelector<HTMLButtonElement>('[data-quick-dispatch-target="main"]')!.click());
		const input = document.querySelector<HTMLTextAreaElement>("[data-quick-dispatch-input]")!;
		act(() => setTextarea(input, "只执行一次"));
		act(() => document.querySelector<HTMLButtonElement>("[data-quick-dispatch-submit]")!.click());
		await flush(1);

		// While sending, target switches must be locked so clicking issue target cannot drift target mid-flight
		const mainBtn = document.querySelector<HTMLButtonElement>('[data-quick-dispatch-target="main"]')!;
		const issueBtn = document.querySelector<HTMLButtonElement>('[data-quick-dispatch-target="issue:I3501"]')!;
		expect(mainBtn.disabled).toBe(true);
		expect(issueBtn.disabled).toBe(true);
		act(() => issueBtn.click());
		expect(mainBtn.getAttribute("aria-checked")).toBe("true");
		expect(issueBtn.getAttribute("aria-checked")).toBe("false");

		// Unconfirmed 504 keeps draft & error on original target
		pending[0]!.resolve(new Response(null, { status: 504 }));
		await flush(2);
		expect(document.querySelector("[data-quick-dispatch-error]")).not.toBeNull();
		expect(input.value).toBe("只执行一次");
		expect(mainBtn.disabled).toBe(false);
		expect(mainBtn.getAttribute("aria-checked")).toBe("true");

		// Retrying the exact same draft + target reuses the original clientMutationId for backend dedup
		act(() => document.querySelector<HTMLButtonElement>("[data-quick-dispatch-submit]")!.click());
		await flush(1);
		expect(pending).toHaveLength(2);
		expect(pending[1]!.url).toBe("/api/say");
		expect(pending[1]!.body.clientMutationId).toBe(pending[0]!.body.clientMutationId);

		// Complete second attempt via hydrate resync echo
		const cmid = String(pending[0]!.body.clientMutationId);
		act(() => {
			store.hydrate(makeBootstrap({
				seq: 12,
				recentMessages: [{
					id: "inbox:778",
					threadId: "main",
					issueId: null,
					role: "user",
					senderName: "Owner",
					text: "只执行一次",
					createdAt: Date.now(),
					clientMutationId: cmid,
				}],
			}));
		});
		await flush(2);
		expect(document.querySelector("[data-quick-dispatch]")).toBeNull();
		pending[1]!.resolve(new Response(null, { status: 504 }));
		await flush(1);
		expect(document.querySelector("[data-quick-dispatch]")).toBeNull();
	});

	it("dragging text selection out of QuickDispatch textarea onto dialog backdrop keeps modal open and preserves draft",
		async () => {
		const store = new SyncStore();
		store.hydrate(makeBootstrap());
		act(() => root.render(
			<QuickDispatchModal listenHostEvents={false} externalRequest={{ seq: 1 }} store={store} />,
		));
		await flush(1);

		const dialog = document.querySelector<HTMLDialogElement>('dialog[data-dialog-kind="quick-dispatch"]')!;
		const input = document.querySelector<HTMLTextAreaElement>("[data-quick-dispatch-input]")!;
		expect(dialog).not.toBeNull();
		expect(input).not.toBeNull();

		const draft = "请帮我核查这两条告警日志，并整理修复方案";
		act(() => setTextarea(input, draft));

		// Simulate drag-select starting in textarea and releasing 1px outside dialog on backdrop
		act(() => {
			input.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 }));
			dialog.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, cancelable: true, button: 0 }));
			dialog.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
		});
		expect(document.querySelector("[data-quick-dispatch]")).not.toBeNull();
		expect(document.querySelector<HTMLTextAreaElement>("[data-quick-dispatch-input]")?.value).toBe(draft);

		// Genuine click starting and ending on the dialog backdrop still closes the modal
		act(() => {
			dialog.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 }));
			dialog.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, cancelable: true, button: 0 }));
			dialog.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
		});
		expect(document.querySelector("[data-quick-dispatch]")).toBeNull();
	});
});
