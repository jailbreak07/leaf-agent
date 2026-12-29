// @vitest-environment jsdom
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { App } from "@/app/App.tsx";
import type { BootstrapResponse, WireActor } from "@/core/protocol/types.ts";
import { formatAppLocation, HOME_LOCATION, originLabelFor, parseAppLocation } from "@/core/state/app-route.ts";
import { coldCache } from "@/data/cold-cache.ts";
import { syncEngine } from "@/data/sync-engine.ts";
import { syncStore, SyncStore } from "@/data/sync-store.ts";
import { CollaborationDrawer } from "@/ui/feedback/CollaborationDrawer.tsx";
import { flushLazy, flushUntil, setInputValue } from "../helpers/dom.ts";
import { jsonRes, makeBootstrap, makeBootstrap as makeBootstrapBase, makeIssue } from "../helpers/fixtures.ts";
import { makeOwnerRail, seedOwnerRail } from "../helpers/owner-rail.ts";
import { resetReadingMemory } from "@/core/state/reading-memory.ts";
import { BranchConversation } from "@/features/chat/BranchConversation.tsx";
import { ConversationsPage } from "@/features/conversations/ConversationsPage.tsx";

describe("Completed subagent history and /conversations routing", () => {
	describe("completed subagent history entry & /conversations route", () => {
		let container: HTMLDivElement;
		let root: Root;

		beforeEach(() => {
			localStorage.clear();
			localStorage.setItem("leaf.onboarding.dismissed", "1");
			window.history.replaceState(null, "", "/");
			Object.defineProperty(window, "innerWidth", { value: 1440, configurable: true, writable: true });
			if (typeof HTMLDialogElement !== "undefined") {
				HTMLDialogElement.prototype.showModal = vi.fn(function (this: HTMLDialogElement) {
					this.setAttribute("open", ""); });
				HTMLDialogElement.prototype.close = vi.fn(function (this: HTMLDialogElement) { this.removeAttribute("open"); });
			}
			vi.spyOn(syncEngine, "start").mockImplementation(() => {});
			vi.spyOn(syncEngine, "stop").mockImplementation(() => {});
			vi.spyOn(syncEngine, "onAuthChange").mockImplementation(() => {});
			coldCache.clear();
			syncStore.reset();
			container = document.createElement("div");
			document.body.appendChild(container);
			root = createRoot(container);
		});

		afterEach(() => {
			act(() => root.unmount());
			container.remove();
			window.history.replaceState(null, "", "/");
			vi.restoreAllMocks();
		});

		it("parses /conversations and /conversations/:actorId without redirecting to /", () => {
			expect(parseAppLocation("/conversations")).toEqual({
				location: { ...HOME_LOCATION, tab: "conversations" },
				canonical: null,
			});
			expect(parseAppLocation("/conversations/del-sim-r1")).toEqual({
				location: { ...HOME_LOCATION, tab: "conversations", actorId: "del-sim-r1" },
				canonical: null,
			});
			expect(parseAppLocation("/conversations?actor=del-sim-r1")).toEqual({
				location: { ...HOME_LOCATION, tab: "conversations", actorId: "del-sim-r1" },
				canonical: "/conversations/del-sim-r1",
			});
			expect(formatAppLocation({ ...HOME_LOCATION, tab: "conversations" })).toBe("/conversations");
			expect(formatAppLocation({ ...HOME_LOCATION, tab: "conversations", actorId: "del-sim-r1" }))
				.toBe("/conversations/del-sim-r1");
			expect(originLabelFor("/conversations")).toBe("后台助手");
		});

		it(
			"keeps recent idle/exited/closed workers inspectable in CollaborationDrawer without inflating " +
				"active count or shared-dir warnings",
			() => {
			const now = Date.now();
			const onSelectActor = vi.fn();
			const onOpenConversations = vi.fn();
			const onClose = vi.fn();
			const actors: WireActor[] = [
				{ id: "agent1", name: "Leaf Agent", kind: "root", status: "idle", updatedAt: now },
				{ id: "w-idle", name: "blind-audit-r1", kind: "worker", status: "idle", issueId: "I5117",
					workDir: "/repo", updatedAt: now - 5 * 60_000 },
				{ id: "w-exited", name: "blind-audit-r2", kind: "worker", status: "exited", issueId: "I5117",
					workDir: "/repo", updatedAt: now - 10 * 60_000 },
				{ id: "w-closed", name: "blind-audit-r3", kind: "worker", status: "closed", issueId: "I5117",
					workDir: "/repo", updatedAt: now - 15 * 60_000 },
				{ id: "w-stale", name: "ancient-worker", kind: "worker", status: "idle", issueId: "I5117",
					workDir: "/repo", updatedAt: now - 12 * 3_600_000 },
			];

			act(() => {
				root.render(
					<CollaborationDrawer
						open
						actors={actors}
						onClose={onClose}
						onSelectActor={onSelectActor}
						onOpenConversations={onOpenConversations}
					/>,
				);
			});

			expect(container.querySelector("header")?.textContent).not.toContain("路并行中");
			expect(container.querySelector("[data-collaboration-basis-note]")).toBeNull();
			expect(container.querySelectorAll("[data-collaborator-row]")).toHaveLength(0);
			const recentRows = [...container.querySelectorAll<HTMLElement>("[data-recent-collaborator-row]")]
				.map((el) => el.dataset.recentCollaboratorRow);
			expect(recentRows).toEqual(["w-idle", "w-exited", "w-closed"]);
			expect(container.querySelector('[data-recent-collaborator-row="w-stale"]')).toBeNull();

			act(() => container.querySelector<HTMLButtonElement>('[data-recent-collaborator-row="w-exited"] button')!.click());
			expect(onSelectActor).toHaveBeenCalledWith("w-exited");
			expect(onClose).toHaveBeenCalledTimes(1);

			act(() => container.querySelector<HTMLButtonElement>("[data-open-conversations]")!.click());
			expect(onOpenConversations).toHaveBeenCalledTimes(1);
		});

		it(
			"mounts /conversations directly without redirecting, lists finished workers from /api/agents, " +
				"and keeps trace open when a worker exits",
			async () => {
			const now = Date.now();
			const exitedWorker = {
				id: "del-sim-finished",
				name: "blind-audit-r1",
				kind: "worker",
				status: "exited",
				parent_id: "agent1",
				issue_id: "I5117",
				issueId: "I5117",
				model: "delegate:agy",
				work_dir: "/tmp/wt",
				updated_at: now - 3 * 60_000,
			};
			const runningWorker: WireActor = {
				id: "del-sim-live",
				name: "blind-audit-r2",
				kind: "worker",
				status: "running",
				parentId: "agent1",
				issueId: "I5117",
				model: "delegate:agy",
				updatedAt: now - 10_000,
			};

			vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
				const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
				if (url.includes("/api/issues/owner-rail")) {
					return new Response(JSON.stringify(makeOwnerRail({})), { status: 200, headers: {
						"content-type": "application/json" } });
				}
				if (url.includes("/api/agents/del-sim-finished/rounds") || url.includes("/api/agents/del-sim-live/rounds")) {
					return new Response(
						JSON.stringify({
							agent: url.includes("del-sim-finished") ? "del-sim-finished" : "del-sim-live",
							seq: 5,
							rev: "5",
							status: "idle",
							rounds: [{
								id: 1,
								at: now - 180_000,
								trigger: { messages: [{ ref: "in-1", from: "agent1", inboxKind: "delegate", text: "请核查历史轨迹",
									at: now - 180_000 }] },
								reply: { ref: "m-1", from: url.includes("del-sim-finished") ? "del-sim-finished"
									: "del-sim-live", text: "已完成第 1 轮核查并提交报告", at: now - 120_000 },
								actions: [{ ref: "t-1", kind: "tool", gist: "run_command: git status", ok: true, at: now - 150_000 }],
							}],
						}),
						{ status: 200, headers: { "content-type": "application/json" } },
					);
				}
				if (url.includes("/api/agents/del-sim-live")) {
					return new Response(
						JSON.stringify({ agent: { ...runningWorker, status: "exited", updated_at: now } }),
						{ status: 200, headers: { "content-type": "application/json" } },
					);
				}
				if (url.includes("/api/agents/del-sim-finished")) {
					return new Response(JSON.stringify({ agent: exitedWorker }), { status: 200, headers: {
						"content-type": "application/json" } });
				}
				if (url.includes("/api/agents")) {
					return new Response(
						JSON.stringify({ agents: [exitedWorker], total: 1, more: false, nextCursor: null }),
						{ status: 200, headers: { "content-type": "application/json" } },
					);
				}
				return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } });
			});

			const boot: BootstrapResponse = makeBootstrapBase({
				epoch: "ep-i5117",
				seq: 10,
				serverTime: now,
				actors: [
					{ id: "agent1", name: "Leaf Agent", kind: "root", status: "idle", updatedAt: now - 1_000 },
				],
			});
			syncStore.hydrate(boot);
			seedOwnerRail(syncStore, {});
			syncStore.setAuthState({ checked: true, authenticated: true });

			// 1. Direct visit to /conversations (without actorId) must NOT redirect to /
			window.history.replaceState(null, "", "/conversations");
			act(() => root.render(<App />));
			await flushLazy(() => !!container.querySelector('[data-actor-row="del-sim-finished"]'));
			expect(window.location.pathname).toBe("/conversations");
			expect(container.querySelector("[data-conversations-page]")?.getAttribute("data-chat-tree-open")).toBe("true");

			// 2. Clicking the exited worker opens its read-only BranchConversation trace
			await import("@/features/chat/BranchConversation.tsx");
			act(() => container.querySelector<HTMLButtonElement>('[data-actor-row="del-sim-finished"]')!.click());
			await flushLazy(() => container.textContent?.includes("已完成第 1 轮核查并提交报告") ?? false, 100);
			expect(window.location.pathname).toBe("/conversations/del-sim-finished");
			expect(container.textContent).toContain("此对话已结束，当前为只读模式");

			// 3. When a live worker exits and sync emits op="delete" , viewing /conversations/:id does NOT kick user back
			// to /chat
			act(() => {
				syncStore.applyAction({ seq: 11, op: "upsert", entityType: "actor", entityId: runningWorker.id,
					payload: runningWorker });
			});
			act(() => {
				window.history.pushState(null, "", "/conversations/del-sim-live");
				window.dispatchEvent(new PopStateEvent("popstate"));
			});
			await flushLazy(() => !!container.querySelector('[data-branch-title="del-sim-live"]'));
			act(() => {
				syncStore.applyAction({ seq: 12, op: "delete", entityType: "actor", entityId: runningWorker.id });
			});
			await flushLazy(() => window.location.pathname === "/conversations/del-sim-live" &&
				!!container.querySelector('[data-branch-title="del-sim-live"]'));
			expect(window.location.pathname).toBe("/conversations/del-sim-live");
			expect(container.querySelector("[data-conversations-page]")).not.toBeNull();
		});

		it(
			"provides entry points to recent completed workers and /conversations from Workbench " +
				"CollaborationDrawer and CommandPalette",
			async () => {
			const now = Date.now();
			const exitedWorker = {
				id: "del-sim-drawer-done",
				name: "audit-round-1",
				kind: "worker",
				status: "exited",
				parent_id: "agent1",
				issue_id: "I5117",
				issueId: "I5117",
				model: "delegate:agy",
				updated_at: now - 2 * 60_000,
			};
			vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
				const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
				if (url.includes("/api/issues/owner-rail")) {
					return new Response(JSON.stringify(makeOwnerRail({})), { status: 200, headers: {
						"content-type": "application/json" } });
				}
				if (url.includes("/api/agents")) {
					return new Response(JSON.stringify({ agents: [exitedWorker], total: 1, more: false, nextCursor: null }), {
						status: 200,
						headers: { "content-type": "application/json" },
					});
				}
				return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } });
			});

			syncStore.hydrate(makeBootstrapBase({
				epoch: "ep-i5117-entry",
				seq: 1,
				serverTime: now,
				actors: [
					{ id: "agent1", name: "Leaf Agent", kind: "root", status: "idle", updatedAt: now },
					{ id: "w-idle-now", name: "audit-round-2", kind: "worker", status: "idle", issueId: "I5117",
						updatedAt: now - 60_000 },
				],
			}));
			seedOwnerRail(syncStore, {});
			syncStore.setAuthState({ checked: true, authenticated: true });

			act(() => root.render(<App />));
			await flushLazy(() => !!container.querySelector("[data-collaboration-trigger]"));

			// Open CollaborationDrawer from main chat header
			act(() => container.querySelector<HTMLButtonElement>("[data-collaboration-trigger]")!.click());
			await flushLazy(() => !!container.querySelector('[data-recent-collaborator-row="del-sim-drawer-done"]'));
			expect(container.querySelector('[data-recent-collaborator-row="w-idle-now"]')).not.toBeNull();
			expect(container.querySelector('[data-recent-collaborator-row="del-sim-drawer-done"]')).not.toBeNull();

			// Click "查看全部后台对话" -> navigates to /conversations
			act(() => container.querySelector<HTMLButtonElement>("[data-open-conversations]")!.click());
			await flushLazy(() => window.location.pathname === "/conversations" && !!container.querySelector(
				"[data-conversations-page]"));
			expect(window.location.pathname).toBe("/conversations");

			// Navigate back home and verify Cmd+K includes "后台助手对话" -> /conversations
			act(() => container.querySelector<HTMLButtonElement>("[data-inbox-main-chat]")!.click());
			await flushLazy(() => window.location.pathname === "/");
			act(() => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", metaKey: true, bubbles: true })); });
			await flushLazy(() => !!document.querySelector('[data-command-item="route:conversations"]'));
			const routeItem = document.querySelector<HTMLElement>('[data-command-item="route:conversations"]');
			expect(routeItem?.textContent).toContain("后台助手对话");
			act(() => routeItem!.click());
			await flushLazy(() => window.location.pathname === "/conversations");
			expect(window.location.pathname).toBe("/conversations");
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

describe("Conversations split auto-collapse and mobile layout", () => {
	const NOW = Date.UTC(2026, 11, 22, 12, 0, 0);

	function setViewport(w: number, h = 800): void {
		Object.defineProperty(window, "innerWidth", { value: w, configurable: true, writable: true });
		Object.defineProperty(window, "innerHeight", { value: h, configurable: true, writable: true });
		Object.defineProperty(document.documentElement, "clientWidth", { value: w, configurable: true, writable: true });
	}

	describe("conversations desktop split auto-collapse (1024-1619px) & mobile list + rename reachability", () => {
		let container: HTMLDivElement;
		let root: Root;
		const origInnerWidth = window.innerWidth;
		const origInnerHeight = window.innerHeight;
		const origResizeObserver = globalThis.ResizeObserver;

		beforeEach(() => {
			setViewport(1280, 800);
			resetReadingMemory(false);
			localStorage.clear();
			localStorage.setItem("leaf.onboarding.dismissed", "1");
			coldCache.clear();
			syncStore.reset();
			container = document.createElement("div");
			document.body.appendChild(container);
			root = createRoot(container);
			vi.spyOn(syncEngine, "start").mockImplementation(() => {});
			vi.spyOn(syncEngine, "stop").mockImplementation(() => {});
			vi.spyOn(syncEngine, "onAuthChange").mockImplementation(() => {});
		});

		afterEach(() => {
			act(() => root.unmount());
			container.remove();
			setViewport(origInnerWidth, origInnerHeight);
			globalThis.ResizeObserver = origResizeObserver;
			localStorage.clear();
			coldCache.clear();
			window.history.replaceState(null, "", "/");
			vi.restoreAllMocks();
			vi.unstubAllGlobals();
		});

		function seedAppFixture(initialPath = "/conversations/worker-1") {
			const worker1: WireActor = {
				id: "worker-1",
				name: "桌面分栏修复助手",
				kind: "worker",
				status: "running",
				parentId: "root",
				issueId: "I5165",
				updatedAt: NOW - 1_000,
			};
			const worker2: WireActor = {
				id: "worker-2",
				name: "移动端核查助手",
				kind: "worker",
				status: "running",
				parentId: "root",
				issueId: "I5165",
				updatedAt: NOW - 2_000,
			};
			const patchCalls: Array<{ url: string; body: unknown }> = [];
			vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
				const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
				if (url.includes("/api/issues/owner-rail")) return jsonRes(makeOwnerRail({}));
				if (url.includes("/rounds")) {
					return jsonRes({
						agent: "worker-1",
						rounds: [{
							id: 1,
							at: NOW - 500,
							reply: {
								ref: "msg:art-1",
								from: "worker-1",
								at: NOW - 500,
								text: "已输出验收报告：![[deliverables/I5165/report.md]]",
							},
						}],
					});
				}
				if (url.includes("/api/deliverables/")) {
					return new Response("# I5165 验收报告\n\n桌面分栏与移动端修复验证。", {
						status: 200,
						headers: { "content-type": "text/markdown; charset=utf-8" },
					});
				}
				if (init?.method === "PATCH" && url.includes("/api/agents/")) {
					patchCalls.push({ url, body: init.body ? JSON.parse(String(init.body)) : null });
					return jsonRes({ ok: true });
				}
				if (url.includes("/api/agents")) {
					return jsonRes({ agents: [worker1, worker2], total: 2, more: false, nextCursor: null });
				}
				return jsonRes({ ok: true });
			});

			syncStore.hydrate(makeBootstrap({
				epoch: "ep-i5165",
				seq: 1,
				serverTime: NOW,
				actors: [
					{ id: "root", name: "Leaf Agent", kind: "root", status: "idle", updatedAt: NOW },
					worker1,
					worker2,
				],
				openIssues: [makeIssue({ id: "I5165", title: "对话分栏与移动端可达性", assigneeId: "worker-1" })],
			}));
			seedOwnerRail(syncStore, {});
			syncStore.setAuthState({ checked: true, authenticated: true });
			window.history.replaceState(null, "", initialPath);
			return { patchCalls };
		}

		it.each([1024, 1280, 1440, 1619])(
			"auto-collapses the expanded conversation tree at %dpx when opening an artifact split so " +
				"conversation + composer stay visible and tree remains reopenable on demand",
				async (width) => {
			setViewport(width, 800);
			localStorage.setItem("leaf.chat.treeOpen", "true");
			seedAppFixture("/conversations/worker-1");

			act(() => root.render(<App />));
			await flushUntil(() => !!container.querySelector('[data-ref="deliverables/I5165/report.md"]'));

			const page = container.querySelector<HTMLElement>("[data-conversations-page]")!;
			expect(page.getAttribute("data-chat-tree-open")).toBe("true");
			expect(container.querySelector("[data-branch-tree]")).not.toBeNull();

			// Open artifact split pane from the conversation stream
			act(() => { container.querySelector<HTMLButtonElement>('[data-ref="deliverables/I5165/report.md"]')!.click(); });
			await flushUntil(() => !!container.querySelector("[data-chat-artifacts-pane]"));

			// Tree must auto-collapse so conversation column is NOT hidden by @max-[604px]:hidden
			expect(page.getAttribute("data-chat-tree-open")).toBe("false");
			expect(container.querySelector("[data-branch-tree]")).toBeNull();
			const convCol = container.querySelector<HTMLElement>("[data-conversation-column]")!;
			expect(convCol.className).not.toContain("@max-[604px]:hidden");
			expect(convCol.querySelector('[data-branch-conversation="worker-1"]')).not.toBeNull();
			expect(convCol.querySelector("textarea")).not.toBeNull();
			// Auto-collapse must not overwrite the user's persisted tree preference
			expect(localStorage.getItem("leaf.chat.treeOpen")).toBe("true");

			// User can still reopen the list on demand and selecting a row collapses it back to the conversation
			const toggleBtn = container.querySelector<HTMLButtonElement>("[data-chat-toggle-tree]")!;
			act(() => { toggleBtn.click(); });
			expect(page.getAttribute("data-chat-tree-open")).toBe("true");
			expect(container.querySelector("[data-branch-tree]")).not.toBeNull();

			act(() => { container.querySelector<HTMLButtonElement>('[data-actor-row="worker-1"]')!.click(); });
			expect(page.getAttribute("data-chat-tree-open")).toBe("false");
			expect(convCol.className).not.toContain("@max-[604px]:hidden");
		});

		it(
			"keeps tree expanded at >= 1620px during artifact split, then auto-collapses via " +
				"ResizeObserver if container shrinks below 604px",
			() => {
			setViewport(1680, 900);
			localStorage.setItem("leaf.chat.treeOpen", "true");
			const store = new SyncStore();
			const worker: WireActor = { id: "worker-1", name: "宽屏助手", kind: "worker", status: "running",
				parentId: "root", updatedAt: NOW };
			store.hydrate(makeBootstrap({
				actors: [
					{ id: "root", name: "Leaf Agent", kind: "root", status: "idle", updatedAt: NOW },
					worker,
				],
			}));

			let measuredClientWidth = 700;
			const observers: Array<() => void> = [];
			globalThis.ResizeObserver = class MockResizeObserver {
				private cb: ResizeObserverCallback;
				constructor(cb: ResizeObserverCallback) {
					this.cb = cb;
					observers.push(() => this.cb([], this as unknown as ResizeObserver));
				}
				observe(target: Element) {
					Object.defineProperty(target, "clientWidth", { configurable: true, get: () => measuredClientWidth });
				}
				unobserve() {}
				disconnect() {}
			} as unknown as typeof ResizeObserver;

			act(() => {
				root.render(
					<ConversationsPage
						actorId="worker-1"
						artifactsOpen
						store={store}
						onSelectActor={() => {}}
						onOpenIssue={() => {}}
						renderConversation={(ctx) => <div data-test-conv={ctx.actor.id}>{ctx.headerLeading}</div>}
					/>,
				);
			});

			const page = container.querySelector<HTMLElement>("[data-conversations-page]")!;
			expect(page.getAttribute("data-chat-tree-open")).toBe("true");

			// Shrink split pane below 604px -> ResizeObserver triggers auto-collapse
			measuredClientWidth = 540;
			act(() => { for (const fire of observers) fire(); });
			expect(page.getAttribute("data-chat-tree-open")).toBe("false");
			expect(container.querySelector("[data-conversation-column]")?.className).not.toContain("@max-[604px]:hidden");
		});

		it(
			"keeps mobile (< 768px) /conversations/:actorId list toggle, list fallback on back, and " +
				"touch-accessible rename working",
			async () => {
			setViewport(390, 844);
			const { patchCalls } = seedAppFixture("/conversations/worker-1");

			act(() => root.render(<App />));
			await flushLazy(() => !!container.querySelector('[data-branch-conversation="worker-1"]'));

			// 1. Mobile rename trigger is NOT hidden by max-sm:hidden and performs PATCH rename
			const renameTrigger = container.querySelector<HTMLButtonElement>('[data-branch-rename-trigger="worker-1"]')!;
			expect(renameTrigger).not.toBeNull();
			expect(renameTrigger.className.split(/\s+/)).not.toContain("max-sm:hidden");

			act(() => { renameTrigger.click(); });
			const renameInput = container.querySelector<HTMLInputElement>("[data-branch-rename-input]")!;
			expect(renameInput).not.toBeNull();
			act(() => { setInputValue(renameInput, "移动端已改名"); });
			await act(async () => {
				renameInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
				await Promise.resolve();
				await Promise.resolve();
			});
			expect(patchCalls.some((c) => c.url.includes("/api/agents/worker-1") && (c.body as {
				name?: string })?.name === "移动端已改名")).toBe(true);
			expect(container.querySelector('[data-branch-title="worker-1"]')?.textContent).toBe("移动端已改名");

			// 2. Top-bar list toggle is visible on mobile (no max-md:hidden) and opens [data-branch-tree]
			const toggleBtn = container.querySelector<HTMLButtonElement>(
				'[data-branch-conversation="worker-1"] [data-chat-toggle-tree]')!;
			expect(toggleBtn).not.toBeNull();
			expect(toggleBtn.className.split(/\s+/)).not.toContain("max-md:hidden");
			act(() => { toggleBtn.click(); });
			expect(container.querySelector("[data-conversations-page]")?.getAttribute("data-chat-tree-open")).toBe("true");
			expect(container.querySelector("[data-branch-tree]")).not.toBeNull();
			expect(container.querySelector('[data-actor-row="worker-2"]')).not.toBeNull();

			// Close tree back to conversation, then click mobile back on direct /conversations/:id -> lands on /
			// conversations list (not /chat)
			act(() => { container.querySelector<HTMLButtonElement>('[data-branch-tree] [aria-label="收起对话列表"]')!.click(); });
			expect(container.querySelector("[data-conversations-page]")?.getAttribute("data-chat-tree-open")).toBe("false");

			const backBtn = container.querySelector<HTMLButtonElement>(
				'[data-branch-conversation="worker-1"] [data-chat-back]')!;
			act(() => { backBtn.click(); });
			await flushLazy(() => window.location.pathname === "/conversations");
			expect(window.location.pathname).toBe("/conversations");
			expect(container.querySelector("[data-conversations-page]")?.getAttribute("data-chat-tree-open")).toBe("true");
			expect(container.querySelector("[data-branch-tree]")).not.toBeNull();
		});

		it("exposes rename trigger without max-sm:hidden in standalone BranchConversation on mobile", () => {
			setViewport(390, 844);
			const store = new SyncStore();
			const worker: WireActor = { id: "worker-solo", name: "窄屏成员", kind: "worker", status: "idle", updatedAt: NOW };
			store.hydrate(makeBootstrap({ actors: [worker] }));
			vi.stubGlobal("fetch", vi.fn(async () => jsonRes({ entries: [], truncated: false })));

			act(() => {
				root.render(<BranchConversation actor={worker} onRenameActor={vi.fn(async () => {})} store={store} />);
			});

			const renameTrigger = container.querySelector<HTMLButtonElement>('[data-branch-rename-trigger="worker-solo"]')!;
			expect(renameTrigger).not.toBeNull();
			expect(renameTrigger.className.split(/\s+/)).not.toContain("max-sm:hidden");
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
