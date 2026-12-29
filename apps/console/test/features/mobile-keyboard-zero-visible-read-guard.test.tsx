// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "@/app/App.tsx";
import type { WireMessage } from "@/core/protocol/types.ts";
import { coldCache } from "@/data/cold-cache.ts";
import { syncEngine } from "@/data/sync-engine.ts";
import { syncStore, SyncStore } from "@/data/sync-store.ts";
import { ChatPane } from "@/features/chat/ChatPane.tsx";
import { useMainChatReadTracking } from "@/features/chat/use-main-chat-read.ts";
import { InboxRail } from "@/features/workbench/index.ts";
import { viewMemory } from "@/ui/view-memory.ts";
import { flushLazy } from "../helpers/dom.ts";
import { jsonRes, makeBootstrap } from "../helpers/fixtures.ts";
import { loadConsoleCss, mediaStyleRules, mountStylesheet } from "../helpers/cssom.ts";

const NOW = Date.UTC(2026, 11, 22, 8, 20, 0);

function setViewport(w: number, h: number): void {
	Object.defineProperty(window, "innerWidth", { value: w, configurable: true, writable: true });
	Object.defineProperty(window, "innerHeight", { value: h, configurable: true, writable: true });
	Object.defineProperty(document.documentElement, "clientWidth", { value: w, configurable: true, writable: true });
	Object.defineProperty(document.documentElement, "clientHeight", { value: h, configurable: true, writable: true });
}

function makeRect(top: number, height: number, width = 390, left = 0): DOMRect {
	return {
		x: left,
		y: top,
		top,
		left,
		width,
		height,
		right: left + width,
		bottom: top + height,
		toJSON: () => ({}),
	} as DOMRect;
}

function mockElementRect(el: HTMLElement, getRect: () => DOMRect): void {
	Object.defineProperty(el, "getBoundingClientRect", { configurable: true, value: getRect });
	Object.defineProperty(el, "clientHeight", { configurable: true, get: () => Math.max(0, Math.round(
		getRect().height)) });
	Object.defineProperty(el, "clientWidth", { configurable: true, get: () => Math.max(0, Math.round(getRect().width)) });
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

describe("mobile soft-keyboard 0px visible main-chat reply must not silently mark read", () => {
	let container: HTMLDivElement;
	let root: Root;
	const origInnerWidth = window.innerWidth;
	const origInnerHeight = window.innerHeight;
	const origClientWidth = Object.getOwnPropertyDescriptor(document.documentElement, "clientWidth");
	const origClientHeight = Object.getOwnPropertyDescriptor(document.documentElement, "clientHeight");
	const origVVDesc = Object.getOwnPropertyDescriptor(window, "visualViewport");
	const origRaf = globalThis.requestAnimationFrame;
	const origCancelRaf = globalThis.cancelAnimationFrame;

	beforeEach(() => {
		window.history.replaceState(null, "", "/chat");
		setViewport(390, 844);
		globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => { cb(
			0); return 1; }) as typeof requestAnimationFrame;
		globalThis.cancelAnimationFrame = vi.fn();
		localStorage.clear();
		localStorage.setItem("leaf.onboarding.dismissed", "1");
		viewMemory.mainChatSeenAt = 0;
		viewMemory.mainChatSeenSeq = 0;
		viewMemory.scroll.clear();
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
		vi.stubGlobal("fetch", vi.fn(async () => jsonRes({ ok: true })));
	});

	afterEach(() => {
		act(() => root.unmount());
		container.remove();
		setViewport(origInnerWidth, origInnerHeight);
		if (origClientWidth) Object.defineProperty(document.documentElement, "clientWidth", origClientWidth);
		if (origClientHeight) Object.defineProperty(document.documentElement, "clientHeight", origClientHeight);
		if (origVVDesc) Object.defineProperty(window, "visualViewport", origVVDesc);
		else delete (window as { visualViewport?: unknown }).visualViewport;
		globalThis.requestAnimationFrame = origRaf;
		globalThis.cancelAnimationFrame = origCancelRaf;
		document.documentElement.style.removeProperty("--visible-height");
		delete document.documentElement.dataset.keyboardOpen;
		localStorage.clear();
		viewMemory.mainChatSeenAt = 0;
		viewMemory.mainChatSeenSeq = 0;
		coldCache.clear();
		window.history.replaceState(null, "", "/");
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
	});

	it.each([true, false])("ignores stream mutations and batches new rows and scrolls (IntersectionObserver=%s)", async (withObserver) => {
		const scroller = document.createElement("div"), answer = document.createElement("div"), row = document.createElement("article");
		row.dataset.messageId = "reply";
		answer.dataset.turnAnswer = "";
		row.append(answer);
		scroller.append(row);
		document.body.append(scroller);
		const unread = new Map<string, WireMessage>([["reply", { id: "reply", threadId: "main", role: "assistant", text: "answer", createdAt: NOW, seq: 8 }]]);
		function Harness() {
			useMainChatReadTracking({ mainScrollEl: scroller, pageVisible: true, unreadMainById: unread, mainSeen: { at: 0, seq: 0, dbEpoch: String(withObserver) } });
			return null;
		}
		const frames: FrameRequestCallback[] = [], observe = vi.fn();
		let report!: IntersectionObserverCallback;
		vi.stubGlobal("IntersectionObserver", withObserver ? class {
			constructor(cb: IntersectionObserverCallback) { report = cb; }
			observe = observe;
			disconnect() {}
		} : undefined);
		globalThis.requestAnimationFrame = cb => frames.push(cb);
		const bounds = vi.spyOn(scroller, "getBoundingClientRect").mockReturnValue(makeRect(0, 100));
		const body = vi.spyOn(answer, "getBoundingClientRect").mockReturnValue(makeRect(150, 80));
		try {
			act(() => root.render(<Harness />));
			bounds.mockClear(); body.mockClear(); observe.mockClear();
			for (let i = 0; i < 8; i++) {
				answer.replaceChildren(document.createTextNode(String(i)), document.createElement("span"));
				await Promise.resolve();
			}
			expect(frames).toHaveLength(0);
			for (let i = 0; i < 3; i++) {
				const next = document.createElement("article");
				next.dataset.messageId = String(i);
				scroller.append(next);
				scroller.dispatchEvent(new Event("scroll"));
				await Promise.resolve();
			}
			expect(bounds).not.toHaveBeenCalled();
			expect(body).not.toHaveBeenCalled();
			expect(frames).toHaveLength(1);
			body.mockReturnValue(makeRect(20, 80));
			frames.shift()!(0);
			if (withObserver) {
				expect(observe).toHaveBeenCalledExactlyOnceWith(answer);
				const intersect = (height: number) => report([{ target: answer, isIntersecting: true, intersectionRect: makeRect(20, height),
					boundingClientRect: makeRect(20, 80), rootBounds: makeRect(0, 100), intersectionRatio: height / 80, time: 0 }], {} as IntersectionObserver);
				intersect(6);
				expect(viewMemory.mainChatSeenSeq).toBe(0);
				intersect(80);
				expect(bounds).not.toHaveBeenCalled();
				expect(body).not.toHaveBeenCalled();
			} else expect(body).toHaveBeenCalledOnce();
			expect(viewMemory.mainChatSeenSeq).toBe(8);
		} finally { scroller.remove(); }
	});

	it(
		"1. does not advance leaf.mainChatSeen.v1 when soft keyboard compresses message viewport so " +
			"new reply body has 0px visible, preserves inbox unread, and marks read once visible",
		async () => {
		const vv = installMockVisualViewport(844);
		const msg1: WireMessage = {
			id: "m-10",
			seq: 10,
			threadId: "main",
			issueId: null,
			senderId: "agent1",
			senderName: "Leaf Agent",
			role: "assistant",
			text: "第一条历史回复",
			createdAt: NOW - 60_000,
			seenAt: null,
		};
		syncStore.setAuthState({ authenticated: true, checked: true });
		syncStore.hydrate(
			makeBootstrap({
				dbEpoch: "e-5112",
				epoch: "e-5112",
				seq: 10,
				onboardingDone: true,
				actors: [{ id: "agent1", name: "Leaf Agent", kind: "root", status: "idle", updatedAt: NOW }],
				recentMessages: [msg1],
			}),
		);

		act(() => root.render(<App />));
		await flushLazy(() => !!container.querySelector('[data-message-id="m-10"]'));

		// Baseline: m-10 is initially visible on full 390x844 mobile viewport -> seen seq is 10
		expect(viewMemory.mainChatSeenSeq).toBe(10);
		expect(localStorage.getItem("leaf.mainChatSeen.v1")).toContain('"seq":10');

		const scroller = container.querySelector<HTMLElement>("[data-message-list] .overflow-y-auto")!;
		expect(scroller).not.toBeNull();

		// Simulate soft keyboard shrinking visualViewport to 390x420 and compressing message list to 34px
		let scrollerRect = makeRect(140, 34, 390);
		mockElementRect(scroller, () => scrollerRect);
		Object.defineProperty(scroller, "scrollHeight", { configurable: true, get: () => 480 });

		act(() => {
			vv.height = 420;
			vv.emit("resize");
		});
		expect(document.documentElement.dataset.keyboardOpen).toBe("true");

		// Deliver new assistant reply m-11 whose outer article starts at y=140 (header inside 34px),
		// but whose actual reply body [data-turn-answer] starts at y=178 (0px visible inside 140..174!)
		let replyBodyRect = makeRect(178, 72, 350, 20);
		let replyArticleRect = makeRect(140, 118, 390, 0);
		const origProtoRect = HTMLElement.prototype.getBoundingClientRect;
		const rectSpy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
			function (this: HTMLElement) {
			if (this === scroller) return scrollerRect;
			if (this.dataset?.messageId === "m-11") return replyArticleRect;
			if (this.hasAttribute("data-turn-answer") && this.closest('[data-message-id="m-11"]')) return replyBodyRect;
			return origProtoRect.call(this);
		});

		act(() => {
			syncStore.applyAction({
				seq: 11,
				op: "upsert",
				entityType: "message",
				entityId: "m-11",
				payload: {
					id: "m-11",
					seq: 11,
					threadId: "main",
					issueId: null,
					senderId: "agent1",
					senderName: "Leaf Agent",
					role: "assistant",
					text: "关键结论：请先回滚发布开关",
					createdAt: NOW,
					seenAt: null,
				},
			});
		});

		// CRITICAL: m-11 body has 0px visible height -> MUST NOT advance leaf.mainChatSeen.v1!
		expect(viewMemory.mainChatSeenSeq).toBe(10);
		expect(localStorage.getItem("leaf.mainChatSeen.v1")).toContain('"seq":10');
		expect(localStorage.getItem("leaf.mainChatSeen.v1")).not.toContain('"seq":11');

		// Even with a tiny 6px sliver peeking into a 34px viewport (< 16px readable line), still MUST NOT mark read
		replyBodyRect = makeRect(168, 72, 350, 20);
		act(() => {
			scroller.dispatchEvent(new Event("scroll"));
		});
		expect(viewMemory.mainChatSeenSeq).toBe(10);

		// Switching back to inbox list MUST still show 1 unread badge for 主对话
		act(() => {
			container.querySelector<HTMLButtonElement>('[data-mobile-nav-tab="overview"]')!.click();
		});
		expect(container.querySelector('[data-inbox-main-unread]')?.getAttribute("data-inbox-main-unread")).toBe("1");

		// Return to main chat while viewport is still squashed (0px height) -> still MUST NOT mark read
		scrollerRect = makeRect(200, 0, 390);
		replyBodyRect = makeRect(204, 72, 350, 20);
		act(() => {
			container.querySelector<HTMLButtonElement>("[data-inbox-main-chat]")!.click();
		});
		await flushLazy(() => !!container.querySelector('[data-message-id="m-11"]'));
		expect(viewMemory.mainChatSeenSeq).toBe(10);

		// Dismiss soft keyboard -> viewport expands to 390x844 and m-11 body enters visible scroll area
		const activeScroller = container.querySelector<HTMLElement>("[data-message-list] .overflow-y-auto")!;
		scrollerRect = makeRect(96, 540, 390);
		replyArticleRect = makeRect(440, 118, 390, 0);
		replyBodyRect = makeRect(478, 72, 350, 20);
		mockElementRect(activeScroller, () => scrollerRect);
		Object.defineProperty(activeScroller, "scrollHeight", { configurable: true, get: () => 560 });
		rectSpy.mockImplementation(function (this: HTMLElement) {
			if (this === activeScroller) return scrollerRect;
			if (this.dataset?.messageId === "m-11") return replyArticleRect;
			if (this.hasAttribute("data-turn-answer") && this.closest('[data-message-id="m-11"]')) return replyBodyRect;
			return origProtoRect.call(this);
		});

		act(() => {
			vv.height = 844;
			vv.emit("resize");
		});

		// Now m-11 body is genuinely visible -> advances mainChatSeen to seq 11 and clears inbox unread!
		expect(viewMemory.mainChatSeenSeq).toBe(11);
		expect(localStorage.getItem("leaf.mainChatSeen.v1")).toContain('"seq":11');
		act(() => {
			container.querySelector<HTMLButtonElement>('[data-mobile-nav-tab="overview"]')!.click();
		});
		expect(container.querySelector("[data-inbox-main-unread]")).toBeNull();
	});

	it("2. advances mainChatSeen incrementally only for unread replies whose body actually enters the scroll viewport",
		() => {
		const store = new SyncStore();
		const m20: WireMessage = {
			id: "m-20",
			seq: 20,
			threadId: "main",
			issueId: null,
			senderId: "agent1",
			senderName: "Leaf Agent",
			role: "assistant",
			text: "第一条新回复",
			createdAt: NOW - 2_000,
			seenAt: null,
		};
		const m21: WireMessage = {
			id: "m-21",
			seq: 21,
			threadId: "main",
			issueId: null,
			senderId: "agent1",
			senderName: "Leaf Agent",
			role: "assistant",
			text: "第二条新回复（仍在折叠区下方）",
			createdAt: NOW - 1_000,
			seenAt: null,
		};
		store.hydrate(
			makeBootstrap({
				dbEpoch: "e-5112-inc",
				epoch: "e-5112-inc",
				seq: 21,
				actors: [{ id: "agent1", name: "Leaf Agent", kind: "root", status: "idle", updatedAt: NOW }],
				recentMessages: [m20, m21],
			}),
		);

		let scrollerRect = makeRect(44, 240, 390);
		let m20BodyRect = makeRect(160, 64, 350, 20);
		let m21BodyRect = makeRect(320, 64, 350, 20); // below 44+240=284
		const origProtoRect = HTMLElement.prototype.getBoundingClientRect;
		vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
			if (this.classList?.contains("overflow-y-auto") && this.closest("[data-message-list]")) return scrollerRect;
			if (this.hasAttribute("data-turn-answer") && this.closest('[data-message-id="m-20"]')) return m20BodyRect;
			if (this.hasAttribute("data-turn-answer") && this.closest('[data-message-id="m-21"]')) return m21BodyRect;
			if (this.dataset?.messageId === "m-20") return makeRect(m20BodyRect.top - 36, 100, 390);
			if (this.dataset?.messageId === "m-21") return makeRect(m21BodyRect.top - 36, 100, 390);
			return origProtoRect.call(this);
		});

		act(() => {
			root.render(
				<div>
					<InboxRail selectedIssueId={null} mainChatVisible onSelectIssue={() => {}} store={store} />
					<ChatPane selectedIssue={null} issueId={null} store={store} />
				</div>,
			);
		});

		// Only m-20 is visible -> watermark stops at seq 20, m-21 remains unread in InboxRail!
		expect(viewMemory.mainChatSeenSeq).toBe(20);
		expect(container.querySelector('[data-inbox-main-unread]')?.getAttribute("data-inbox-main-unread")).toBe("1");

		// Scrolling m-21 into the viewport marks seq 21 read and clears the unread badge
		m21BodyRect = makeRect(190, 64, 350, 20);
		const scroller = container.querySelector<HTMLElement>("[data-message-list] .overflow-y-auto")!;
		act(() => {
			scroller.dispatchEvent(new Event("scroll"));
		});
		expect(viewMemory.mainChatSeenSeq).toBe(21);
		expect(container.querySelector("[data-inbox-main-unread]")).toBeNull();
	});

	it(
		"3. caps ChatComposer textarea height under soft keyboard / short viewport and enforces mobile " +
			"main-chat minimum message height in base.css",
		() => {
		const vv = installMockVisualViewport(844);
		const store = new SyncStore();
		store.hydrate(
			makeBootstrap({
				dbEpoch: "e-5112-css",
				epoch: "e-5112-css",
				actors: [{ id: "agent1", name: "Leaf Agent", kind: "root", status: "idle", updatedAt: NOW }],
				recentMessages: [],
			}),
		);

		act(() => {
			root.render(<ChatPane selectedIssue={null} issueId={null} store={store} mobileMode />);
		});

		const textarea = container.querySelector<HTMLTextAreaElement>("textarea")!;
		Object.defineProperty(textarea, "clientWidth", { configurable: true, value: 340 });
		Object.defineProperty(textarea, "scrollHeight", { configurable: true, value: 160 });

		// Simulate soft keyboard opening to 390x420 while multi-line draft is present
		act(() => {
			vv.height = 420;
			vv.emit("resize");
			const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
			setter.call(textarea, "第一行草稿\n第二行草稿\n第三行草稿\n第四行草稿\n第五行草稿");
			textarea.dispatchEvent(new Event("input", { bubbles: true }));
		});
		// Textarea inline height must be capped at 72px (not 134px) when soft keyboard is open
		expect(Number.parseInt(textarea.style.height || "0", 10)).toBeLessThanOrEqual(72);

		// Verify base.css protects mobile main-chat message viewport height under keyboard & short viewport via CSSOM
		const style = mountStylesheet(loadConsoleCss("base.css"));
		try {
			const mobileRules = mediaStyleRules(style, "max-width: 767.98px");
			expect(
				mobileRules.some(
					(r) =>
						r.selectorText.includes('[data-compact-pane="chat"]') &&
						r.selectorText.includes("[data-topbar]") &&
						r.style.getPropertyValue("display") === "none",
				),
			).toBe(true);
			expect(
				mobileRules.some((r) =>
					r.selectorText.includes('[data-contextual-hint="discovery"]'),
				),
			).toBe(true);
			expect(
				mobileRules.some((r) => r.selectorText.includes("[data-message-list]")),
			).toBe(true);
			expect(
				mobileRules.some((r) =>
					r.selectorText.includes("[data-composer-attachments]"),
				),
			).toBe(true);
		} finally {
			style.remove();
		}
	});
});
