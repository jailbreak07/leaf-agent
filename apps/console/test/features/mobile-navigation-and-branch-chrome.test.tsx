// @vitest-environment jsdom
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { App } from "@/app/App.tsx";
import type { WireActor, WireIssueDetail } from "@/core/protocol/types.ts";
import { coldCache } from "@/data/cold-cache.ts";
import { syncEngine } from "@/data/sync-engine.ts";
import { syncStore } from "@/data/sync-store.ts";
import { flushLazy, flushUntil } from "../helpers/dom.ts";
import { jsonRes, makeBootstrap, makeIssue } from "../helpers/fixtures.ts";
import { makeOwnerRail, railItemFromIssue, seedOwnerRail } from "../helpers/owner-rail.ts";
import { loadConsoleCss, mediaStyleRules, mountStylesheet } from "../helpers/cssom.ts";

describe("Unified mobile navigation bar and branch back exit", () => {
	const NOW = Date.UTC(2026, 11, 21, 16, 30, 0);

	function jsonRes(body: unknown, status = 200): Response {
		return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
	}

	function setViewportWidth(w: number): void {
		Object.defineProperty(window, "innerWidth", { value: w, configurable: true, writable: true });
		Object.defineProperty(document.documentElement, "clientWidth", { value: w, configurable: true, writable: true });
	}

	describe("unified mobile 5-tab topbar/bottom-nav, branch chat back exit, and stable mobile issue segment bar", () => {
		let container: HTMLDivElement;
		let root: Root;
		const origInnerWidth = window.innerWidth;

		beforeEach(() => {
			window.history.replaceState(null, "", "/");
			setViewportWidth(390);
			if (typeof HTMLDialogElement !== "undefined") {
				HTMLDialogElement.prototype.showModal = vi.fn(function (this: HTMLDialogElement) {
					this.setAttribute("open", ""); });
				HTMLDialogElement.prototype.close = vi.fn(function (this: HTMLDialogElement) { this.removeAttribute("open"); });
			}
			localStorage.clear();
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
			setViewportWidth(origInnerWidth);
			localStorage.clear();
			window.history.replaceState(null, "", "/");
			vi.restoreAllMocks();
			vi.unstubAllGlobals();
		});

		function seedAppFixture() {
			const pendingIssue = makeIssue({ id: "I101", title: "待拍板工单", status: "doing", openRequestCount: 2,
				ownerSignal: "needs_decision" });
			const unreadIssue = makeIssue({ id: "I103", title: "普通未读工单", status: "doing", openRequestCount: 0,
				ownerSignal: "notify", latestUnreadSeq: 12, lastReadSeq: 0 });
			const worker: WireActor = { id: "worker-1", name: "布局巡检员", kind: "worker", status: "running",
				parentId: "root", issueId: "I101", updatedAt: NOW };
			const boot = makeBootstrap({
				epoch: "e-4857",
				onboardingDone: true,
				actors: [
					{ id: "root", name: "Leaf Agent", kind: "root", status: "idle", updatedAt: NOW },
					worker,
				],
				openIssues: [pendingIssue, unreadIssue],
				recentMessages: [{
					id: "inbox:40", seq: 40, threadId: "issue:I101", issueId: "I101",
					senderId: "root", role: "assistant", text: "请确认方案 A 还是 B？", createdAt: NOW,
				}],
			});
			const rail = makeOwnerRail({
				pending: [
					railItemFromIssue(pendingIssue, {
						attentionKind: "needs_reply", openRequestCount: 2,
						openRequests: [
							{ issueId: "I101", inboxSeq: 40, requestNum: 1, requestRef: "Q1", senderId: "root",
								summary: "确认方案 A/B", createdAt: NOW, resolvedAt: null, resolvedReason: null, resolvedBy: null,
									resolvedSourceSeq: null },
							{ issueId: "I101", inboxSeq: 41, requestNum: 2, requestRef: "Q2", senderId: "root",
								summary: "确认上线时间", createdAt: NOW + 1000, resolvedAt: null, resolvedReason: null,
									resolvedBy: null, resolvedSourceSeq: null },
						],
					}),
					railItemFromIssue(unreadIssue, { attentionKind: "unread", openRequestCount: 0, openRequests: [],
						isUnread: true, latestVisibleSeq: 12, lastReadSeq: 0 }),
				],
				recent: [],
			});
			vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
				const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
				if (url.includes("/api/autopilot")) return jsonRes({ ok: true, mode: "continuous",
					remainingMs: null, autopilotUntil: null });
				if (url.includes("/api/issues/owner-rail")) return jsonRes(rail);
				if (url.includes("/api/issues/I101")) return jsonRes({ ...pendingIssue, body: "# 方案说明",
					replies: boot.recentMessages } satisfies WireIssueDetail);
				if (url.includes("/api/issues/I103")) return jsonRes({ ...unreadIssue, body: "# 普通说明",
					replies: [] } satisfies WireIssueDetail);
				if (url.includes("/api/artifacts")) return jsonRes({ ok: true, items: [] });
				if (url.includes("/api/settings")) return jsonRes({ ok: true, settings: {}, fields: [], providers: [] });
				if (url.includes("/api/monitor/spend")) return jsonRes({ window: "24h", totalUsd: 0, pools: [],
					breakdown: [], destinations: [] });
				if (url.includes("/api/session")) return jsonRes({ authRequired: false, authenticated: true });
				if (url.includes("/api/branches/")) return jsonRes({ entries: [], truncated: false });
				if (url.includes("/api/onboarding/status")) return jsonRes({ configured: true, onboardingCompleted: true });
				if (url.includes("/api/nodes")) return jsonRes({ ok: true, nodes: [] });
				return jsonRes({ code: "NOT_FOUND", error: `Not found: ${url}` }, 404);
			}));
			syncStore.setAuthState({ authenticated: true, checked: true });
			syncStore.hydrate(boot);
			seedOwnerRail(syncStore, rail);
		}

		it(
			"keeps ONE unified mobile topbar and persistent MobileNavBar across all 5 primary tabs " +
				"without Settings back button or duplicate autopilot bars",
			async () => {
			seedAppFixture();
			act(() => root.render(<App />));
			await flushLazy(() => !!container.querySelector("[data-topbar]") && !!container.querySelector("[data-mobile-nav]"));

			const initialTopBar = container.querySelector<HTMLElement>("[data-topbar]")!;
			const assertUnifiedMobileChrome = (expectedTab: "overview" | "chat" | "board" | "artifacts" |
				 "settings", expectedPath: string) => {
				expect(window.location.pathname).toBe(expectedPath);
				const topbar = container.querySelector<HTMLElement>("[data-topbar]")!;
				expect(topbar).not.toBeNull();
				// Same single mounted unified TopBar across all 5 primary tabs
				expect(topbar).toBe(initialTopBar);
				// Brand "Leaf" is visible on mobile (not hidden via max-md:hidden)
				const brandText = [...topbar.querySelectorAll("span")].find((el) => el.textContent === "Leaf");
				expect(brandText).not.toBeUndefined();
				expect(brandText!.className).not.toContain("max-md:hidden");
				// Search remains global. Only main chat owns the global controls.
				expect(topbar.querySelector("[data-cmd-k]")?.className).toContain("max-md:order-last");
				const count = expectedTab === "chat" ? 1 : 0;
				expect(topbar.querySelectorAll("[data-autopilot]")).toHaveLength(count);
				expect(container.querySelectorAll("[data-autopilot]")).toHaveLength(count);
				expect(container.querySelectorAll("[data-collaboration-trigger]")).toHaveLength(count);
				// Theme toggle is exposed on mobile; retired desktop-only clutter buttons are absent
				expect(topbar.querySelector("[data-theme-toggle]")).not.toBeNull();
				expect(topbar.querySelector("[data-theme-toggle]")?.className).not.toContain("max-md:hidden");
				expect(topbar.querySelector("[data-open-resources]")).toBeNull();
				expect(topbar.querySelector("[data-open-settings]")).toBeNull();
				expect(topbar.querySelector("[data-open-setup]")).toBeNull();
				// Bottom MobileNavBar stays visible with the current primary tab highlighted
				expect(container.querySelector("[data-mobile-nav]")).not.toBeNull();
				expect(container.querySelector(`[data-mobile-nav-tab="${expectedTab}"]`)?.getAttribute(
					"aria-current")).toBe("page");
			};

			// 1. 收件箱 (/)
			assertUnifiedMobileChrome("overview", "/");
			expect(container.querySelector("[data-inbox-header]")).toBeNull();

			// 2. 主对话 (/chat) — bottom nav MUST remain visible and chat header stays single-row without back chevron
			act(() => { container.querySelector<HTMLButtonElement>('[data-mobile-nav-tab="chat"]')!.click(); });
			await flushLazy(() => !!container.querySelector("[data-chat-pane]"));
			assertUnifiedMobileChrome("chat", "/chat");
			const chatHeader = container.querySelector<HTMLElement>("[data-chat-context-bar]")!;
			expect(chatHeader.className).not.toContain("flex-wrap");
			expect(chatHeader.querySelector("[data-mobile-back]")).toBeNull();
			expect(chatHeader.querySelector("[data-autopilot]")).toBeNull();

			// 3. 看板 (/board)
			act(() => { container.querySelector<HTMLButtonElement>('[data-mobile-nav-tab="board"]')!.click(); });
			await flushLazy(() => !!container.querySelector("[data-board-page]"));
			assertUnifiedMobileChrome("board", "/board");

			// 4. 交付物 (/artifacts)
			act(() => { container.querySelector<HTMLButtonElement>('[data-mobile-nav-tab="artifacts"]')!.click(); });
			await flushLazy(() => window.location.pathname === "/artifacts");
			assertUnifiedMobileChrome("artifacts", "/artifacts");

			// 5. 设置 (/settings) — unified TopBar, NO ← 返回 back button on primary tab, NO blank 49px autopilot bar
			act(() => { container.querySelector<HTMLButtonElement>('[data-mobile-nav-tab="settings"]')!.click(); });
			await flushLazy(() => !!container.querySelector("[data-settings-page]"));
			assertUnifiedMobileChrome("settings", "/settings");
			expect(container.querySelector("[data-settings-back]")).toBeNull();
		});

		it(
			"renders an explicit back button in mobile branch conversation (/chat/:actorId) that returns " +
				"to main chat or previous origin",
			async () => {
			seedAppFixture();
			window.history.replaceState(null, "", "/chat/worker-1");
			act(() => root.render(<App />));
			await flushLazy(() => !!container.querySelector('[data-branch-conversation="worker-1"]'));

			const backBtn = container.querySelector<HTMLButtonElement>('[data-branch-conversation="worker-1"] [data-chat-back]');
			expect(backBtn).not.toBeNull();
			expect(container.querySelector("[data-autopilot], [data-collaboration-trigger]")).toBeNull();
			expect(container.querySelector('[data-branch-conversation="worker-1"] [data-chat-toggle-tree]')).not.toBeNull();

			act(() => { backBtn!.click(); });
			await flushLazy(() => window.location.pathname === "/chat" && !!container.querySelector("[data-chat-pane]"));
			expect(window.location.pathname).toBe("/chat");
			expect(container.querySelector("[data-mobile-nav]")).not.toBeNull();
			expect(container.querySelector('[data-mobile-nav-tab="chat"]')?.getAttribute("aria-current")).toBe("page");
		});

		it(
			"aligns mobile /issue/:id [详情 | 对话] segmented tabs identically across both modes with zero " +
				"49px top strip, symmetric padding, and preserved pending badge",
			async () => {
			seedAppFixture();
			window.history.replaceState(null, "", "/issue/I101");
			act(() => root.render(<App />));
			await flushLazy(() => !!container.querySelector('[data-chat-context-bar] [data-mobile-issue-tabs]'));

			// Pending issue lands in chat tab first
			expect(container.querySelector("[data-topbar]")).toBeNull();
			expect(container.querySelectorAll("[data-autopilot]")).toHaveLength(0);

			const readSegmentSignature = () => {
				const tabs = container.querySelector<HTMLElement>("[data-mobile-issue-tabs]")!;
				const header = tabs.closest<HTMLElement>("[data-issue-sticky-header], [data-chat-context-bar]")!;
				const detailTab = tabs.querySelector<HTMLButtonElement>('[data-mobile-issue-tab="detail"]')!;
				const chatTab = tabs.querySelector<HTMLButtonElement>('[data-mobile-issue-tab="chat"]')!;
				const badge = chatTab.querySelector<HTMLElement>("[data-mobile-chat-pending-badge]");
				return {
					headerHasGrid: header.className.includes("grid") && header.className.includes(
						"grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)]"),
					headerHasFixedH14: header.classList.contains("h-14") || header.classList.contains("grid-rows-[3.5rem_auto]"),
					headerWraps: header.className.includes("flex-wrap"),
					headerHasBack: Boolean(header.querySelector("[data-mobile-back]")),
					headerBackLabel: header.querySelector("[data-mobile-back]")?.getAttribute("aria-label") ?? null,
					headerHasIssueId: header.textContent?.includes("I101") ?? false,
					tabsCls: tabs.className,
					detailPad: detailTab.className.match(/\bpx-\S+/)?.[0] ?? "",
					chatPad: chatTab.className.match(/\bpx-\S+/)?.[0] ?? "",
					badgeText: badge?.textContent ?? null,
				};
			};

			const title = container.querySelector<HTMLElement>("[data-chat-issue-title]")!;
			expect(title.textContent).toBe("待拍板工单");
			expect(title.parentElement?.classList.contains("col-span-full")).toBe(true);
			expect(title.parentElement?.querySelector("[data-chat-issue-id]")?.classList.contains("shrink-0")).toBe(true);
			const chatSig = readSegmentSignature();
			expect(chatSig.headerHasGrid).toBe(true);
			expect(chatSig.headerHasFixedH14).toBe(true);
			expect(chatSig.headerWraps).toBe(false);
			expect(chatSig.headerHasBack).toBe(true);
			expect(chatSig.headerBackLabel).toBe("返回待处理");
			expect(chatSig.headerHasIssueId).toBe(true);
			expect(chatSig.detailPad).toBe("px-3");
			expect(chatSig.chatPad).toBe("px-3");
			expect(chatSig.badgeText).toBe("2");

			// Switch to 详情
			act(() => { container.querySelector<HTMLButtonElement>('[data-mobile-issue-tab="detail"]')!.click(); });
			await flushLazy(() => !!container.querySelector('[data-issue-sticky-header] [data-mobile-issue-tabs]'));
			expect(container.querySelector("[data-topbar]")).toBeNull();
			// Zero 49px autopilot strip above IssueHeaderBar
			expect(container.querySelectorAll("[data-autopilot]")).toHaveLength(0);

			const detailSig = readSegmentSignature();
			expect(detailSig).toEqual(chatSig);

			// Non-pending unread issue: unread dot uses absolute positioning so it does not change tab width
			window.history.replaceState(null, "", "/issue/I103");
			act(() => { window.dispatchEvent(new PopStateEvent("popstate", { state: {} })); });
			await flushLazy(() => !!container.querySelector('[data-issue-header-id="I103"]'));
			const unreadDot = container.querySelector<HTMLElement>("[data-mobile-chat-unread-dot]")!;
			expect(unreadDot).not.toBeNull();
			expect(unreadDot.className).toContain("absolute");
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

describe("Mobile branch header slimming and keyboard height", () => {
	const NOW = Date.UTC(2026, 11, 22, 7, 40, 0);

	function setViewport(w: number, h = 667): void {
		Object.defineProperty(window, "innerWidth", { value: w, configurable: true, writable: true });
		Object.defineProperty(window, "innerHeight", { value: h, configurable: true, writable: true });
		Object.defineProperty(document.documentElement, "clientWidth", { value: w, configurable: true, writable: true });
	}

	function installMockVisualViewport(initialHeight: number) {
		const listeners = new Map<string, Set<() => void>>();
		const vv = {
			height: initialHeight,
			scale: 1,
			offsetTop: 0,
			addEventListener(type: string, fn: () => void) {
				let set = listeners.get(type);
				if (!set) { set = new Set(); listeners.set(type, set); }
				set.add(fn);
			},
			removeEventListener(type: string, fn: () => void) {
				listeners.get(type)?.delete(fn);
			},
			emit(type: string) {
				for (const fn of listeners.get(type) ?? []) fn();
			},
		};
		Object.defineProperty(window, "visualViewport", { value: vv, configurable: true, writable: true });
		return vv;
	}

	describe("mobile branch conversation chrome slimming, collapsible context card, and soft-keyboard height protection",
		() => {
		let container: HTMLDivElement;
		let root: Root;
		const origInnerWidth = window.innerWidth;
		const origInnerHeight = window.innerHeight;
		const origVVDesc = Object.getOwnPropertyDescriptor(window, "visualViewport");
		const origRaf = globalThis.requestAnimationFrame;
		const origCancelRaf = globalThis.cancelAnimationFrame;

		beforeEach(() => {
			window.history.replaceState(null, "", "/chat/worker-1");
			setViewport(375, 667);
			globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => { cb(
				0); return 1; }) as typeof requestAnimationFrame;
			globalThis.cancelAnimationFrame = vi.fn();
			localStorage.clear();
			localStorage.setItem("leaf.onboarding.dismissed", "1");
			coldCache.clear();
			syncStore.reset();
			document.documentElement.style.removeProperty("--visible-height");
			delete document.documentElement.dataset.keyboardOpen;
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
			if (origVVDesc) Object.defineProperty(window, "visualViewport", origVVDesc);
			else delete (window as { visualViewport?: unknown }).visualViewport;
			globalThis.requestAnimationFrame = origRaf;
			globalThis.cancelAnimationFrame = origCancelRaf;
			document.documentElement.style.removeProperty("--visible-height");
			delete document.documentElement.dataset.keyboardOpen;
			localStorage.clear();
			coldCache.clear();
			window.history.replaceState(null, "", "/");
			vi.restoreAllMocks();
			vi.unstubAllGlobals();
		});

		function seedBranchFixture() {
			const issue = makeIssue({ id: "I5081", title: "移动端分支页固定壳层高度治理", status: "doing",
				assigneeId: "worker-1", updatedAt: NOW });
			const worker: WireActor = {
				id: "worker-1",
				name: "移动端高度修复",
				kind: "worker",
				status: "running",
				parentId: "root",
				issueId: "I5081",
				model: "delegate:agy/gemini-4-neon",
				meta: { branch: "leaf/del-sim-review", baseCommit: "656687098" },
				statusLine: "正在排查手机软键盘弹出时消息区高度",
				delegatedAt: NOW - 120_000,
				updatedAt: NOW,
			};
			const boot = makeBootstrap({
				epoch: "e-5081",
				onboardingDone: true,
				actors: [
					{ id: "root", name: "Leaf Agent", kind: "root", status: "idle", updatedAt: NOW },
					worker,
				],
				openIssues: [issue],
			});
			vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
				const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
				if (url.includes("/api/work-file")) return new Response("# Report", { status: 200, headers: {
					"content-type": "text/markdown" } });
				if (url.includes("/api/agents/worker-1/rounds")) {
					return jsonRes({
						agent: "worker-1",
						workerMessages: [
							{ ref: "inbox:1", from: "root", inboxKind: "delegate", at: NOW - 60_000, text: "请修复移动端分支页高度问题" },
						],
						rounds: [
							{ id: 1, at: NOW, reply: { ref: "bm-1", from: "worker-1", at: NOW,
								text: "已定位问题，详见 ![[deliverables/I5081/report.md]]" } },
						],
					});
				}
				if (url.includes("/api/settings")) return jsonRes({ ok: true, settings: {}, fields: [], providers: [] });
				return jsonRes({ ok: true });
			}));
			syncStore.setAuthState({ authenticated: true, checked: true });
			syncStore.hydrate(boot);
		}

		it(
			"omits duplicate mobile TopBar on /chat/:actorId, keeps header single-row, collapses context " +
				"card by default on mobile, and toggles cleanly while staying expanded on desktop",
			async () => {
			seedBranchFixture();
			act(() => root.render(<App />));
			await flushLazy(() => !!container.querySelector('[data-branch-conversation="worker-1"]'));

			// No duplicate 52px TopBar on mobile branch drill-down route
			expect(container.querySelector("[data-topbar]")).toBeNull();
			expect(container.querySelector("[data-topbar-placeholder]")).toBeNull();
			expect(container.querySelector("[data-mobile-nav]")).toBeNull();

			// Branch header stays single-row on mobile (<768px)
			const branchHeader = container.querySelector<HTMLElement>('[data-branch-conversation="worker-1"] > header')!;
			expect(branchHeader.className).toContain("max-md:flex-nowrap");
			expect(branchHeader.className).toContain("max-md:h-12");

			// Context card is collapsed by default on mobile to protect message viewport height
			expect(container.querySelector('[data-branch-context-card="worker-1"]')).toBeNull();
			const toggle = container.querySelector<HTMLButtonElement>("[data-branch-context-toggle]")!;
			expect(toggle).not.toBeNull();
			expect(toggle.getAttribute("aria-expanded")).toBe("false");

			// Expanding on tap reveals issue card, model, and worktree metadata; tapping again collapses
			act(() => { toggle.click(); });
			expect(toggle.getAttribute("aria-expanded")).toBe("true");
			const card = container.querySelector<HTMLElement>('[data-branch-context-card="worker-1"]')!;
			expect(card).not.toBeNull();
			expect(card.querySelector('[data-branch-issue-card="I5081"]')).not.toBeNull();
			expect(card.querySelector("[data-branch-worktree]")?.textContent).toContain("leaf/del-sim-review");

			act(() => { toggle.click(); });
			expect(toggle.getAttribute("aria-expanded")).toBe("false");
			expect(container.querySelector('[data-branch-context-card="worker-1"]')).toBeNull();

			// Desktop viewport (>=768px) keeps context card expanded by default and still collapsible
			act(() => root.unmount());
			root = createRoot(container);
			setViewport(1280, 900);
			act(() => root.render(<App />));
			await flushLazy(() => !!container.querySelector('[data-branch-conversation="worker-1"]'));

			const desktopToggle = container.querySelector<HTMLButtonElement>("[data-branch-context-toggle]")!;
			expect(desktopToggle.getAttribute("aria-expanded")).toBe("true");
			expect(container.querySelector('[data-branch-context-card="worker-1"]')).not.toBeNull();
			act(() => { desktopToggle.click(); });
			expect(desktopToggle.getAttribute("aria-expanded")).toBe("false");
			expect(container.querySelector('[data-branch-context-card="worker-1"]')).toBeNull();
		});

		it("avoids triple-stacked top bars when opening a deliverable preview inside mobile /chat/:actorId", async () => {
			seedBranchFixture();
			act(() => root.render(<App />));
			await flushUntil(() => !!container.querySelector('[data-ref="deliverables/I5081/report.md"]'));

			act(() => { container.querySelector<HTMLButtonElement>('[data-ref="deliverables/I5081/report.md"]')!.click(); });
			await flushUntil(() => !!container.querySelector("[data-chat-artifacts-pane]"));

			// Still zero TopBar above the branch-view switcher + ArtifactsPane header
			expect(container.querySelector("[data-topbar]")).toBeNull();
			const branchViewNav = container.querySelector<HTMLElement>("[data-chat-page-shell] > [data-branch-view]")!;
			expect(branchViewNav).not.toBeNull();
			expect(branchViewNav.hasAttribute("data-touch-compact")).toBe(true);
			expect(branchViewNav.dataset.branchView).toBe("artifact");
			expect(container.querySelector("[data-chat-artifacts-pane] textarea")).toBeNull();
			expect(container.querySelectorAll("[data-chat-composer-bar]")).toHaveLength(1);
		});

		it(
			"marks data-keyboard-open when soft keyboard shrinks visualViewport and ships CSS height " +
				"guards for keyboard/short viewports",
			async () => {
			const vv = installMockVisualViewport(667);
			seedBranchFixture();
			act(() => root.render(<App />));
			await flushLazy(() => !!container.querySelector('[data-branch-conversation="worker-1"]'));

			expect(document.documentElement.style.getPropertyValue("--visible-height")).toBe("");
			expect(document.documentElement.dataset.keyboardOpen).toBeUndefined();

			// Simulate soft keyboard shrinking visible height to 380px
			act(() => {
				vv.height = 380;
				vv.emit("resize");
			});
			expect(document.documentElement.style.getPropertyValue("--visible-height")).toBe("380px");
			expect(document.documentElement.dataset.keyboardOpen).toBe("true");

			// Pinch-zoom should NOT trigger keyboard mode
			act(() => {
				vv.scale = 1.5;
				vv.emit("resize");
			});
			expect(document.documentElement.style.getPropertyValue("--visible-height")).toBe("");
			expect(document.documentElement.dataset.keyboardOpen).toBeUndefined();

			// Restore scale=1 with keyboard still open -> re-activates; then dismiss keyboard -> clears
			act(() => {
				vv.scale = 1;
				vv.emit("resize");
			});
			expect(document.documentElement.dataset.keyboardOpen).toBe("true");

			act(() => {
				vv.height = 667;
				vv.emit("resize");
			});
			expect(document.documentElement.style.getPropertyValue("--visible-height")).toBe("");
			expect(document.documentElement.dataset.keyboardOpen).toBeUndefined();

			// Verify base.css protects message viewport in both visualViewport keyboard mode and short-height mobile
			// viewports via CSSOM
			const style = mountStylesheet(loadConsoleCss("base.css"));
			try {
				const mobileRules = mediaStyleRules(style, "max-width: 767.98px");
				const shortRules = mediaStyleRules(style, "max-height: 500px");
				expect(shortRules.length).toBeGreaterThan(0);
				expect(
					mobileRules.some(
						(r) =>
							r.selectorText.includes('data-keyboard-open="true"') &&
							r.selectorText.includes("[data-branch-context-card]") &&
							r.selectorText.includes("[data-mobile-nav]") &&
							r.style.getPropertyValue("display") === "none",
					),
				).toBe(true);
				expect(
					mobileRules.some(
						(r) =>
							r.selectorText.includes('data-keyboard-open="true"') &&
							r.selectorText.includes(".mobile-composer") &&
							r.style.getPropertyValue("max-height") === "min(100%, max(48%, 156px))",
					),
				).toBe(true);
				expect(
					mobileRules.some(
						(r) =>
							r.selectorText.includes('data-keyboard-open="true"') &&
							r.selectorText.includes(".mobile-composer textarea") &&
							r.style.getPropertyValue("min-block-size") === "min(100%, 36px)" &&
							r.style.getPropertyValue("max-block-size") === "min(100%, 72px)",
					),
				).toBe(true);
			} finally {
				style.remove();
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
