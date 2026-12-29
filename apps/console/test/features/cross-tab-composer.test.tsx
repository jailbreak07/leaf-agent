// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { jsonRes, makeBootstrap } from "../helpers/fixtures.ts";
import { flushMicrotasks, setTextareaValue } from "../helpers/dom.ts";

const host = window;
const cleanup: (() => void)[] = [];

afterEach(async () => {
	for (const dispose of cleanup.splice(0).reverse()) dispose();
	if (vi.isFakeTimers()) vi.useRealTimers();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
	host.localStorage.clear();
	// Drain queued jsdom storage tasks on host before the next test mounts.
	await new Promise<void>((resolve) => setImmediate(resolve));
});

// Separate module graphs (including subscriptions and upload ownership), real
// same-origin jsdom Storage objects and queued storage events.
async function tabs() {
	const sent: string[] = [];
	const frame = host.document.createElement("iframe");
	host.document.body.append(frame);
	cleanup.push(() => frame.remove());
	async function mount(win: Window) {
		const { localStorage } = win;
		// Same-origin iframes normally share sessionStorage, unlike independent tabs.
		const sessionStorage = new Map<string, string>();
		const session = {
			getItem: (key: string) => sessionStorage.get(key) ?? null,
			setItem: (key: string, value: string) => sessionStorage.set(key, value),
			removeItem: (key: string) => sessionStorage.delete(key),
		};
		function activate() {
			vi.stubGlobal("window", win);
			vi.stubGlobal("localStorage", localStorage);
			vi.stubGlobal("sessionStorage", session);
		}
		function withWindow<T>(fn: () => T): T {
			const prevWindow = globalThis.window;
			const prevLocalStorage = globalThis.localStorage;
			const prevSessionStorage = globalThis.sessionStorage;
			activate();
			try { return fn(); }
			finally {
				vi.stubGlobal("window", prevWindow);
				vi.stubGlobal("localStorage", prevLocalStorage);
				vi.stubGlobal("sessionStorage", prevSessionStorage);
			}
		}
		// Scope window event handlers to their owning tab and clean up module-level
		// listeners on host so background storage events cannot hijack another tab's mount.
		const origAdd = win.addEventListener.bind(win);
		const origRemove = win.removeEventListener.bind(win);
		const wrapped = new Map<string, Map<EventListenerOrEventListenerObject, EventListener>>();
		const keyOf = (type: string, options?: boolean | AddEventListenerOptions | EventListenerOptions) =>
			`${type}\0${typeof options === "boolean" ? options : Boolean(options?.capture)}`;
		win.addEventListener = ((type: string, listener: EventListenerOrEventListenerObject | null, options?: boolean | AddEventListenerOptions) => {
			if (!listener) return;
			const k = keyOf(type, options);
			let byListener = wrapped.get(k);
			if (!byListener) wrapped.set(k, (byListener = new Map()));
			if (byListener.has(listener)) return;
			const once = typeof options === "object" && Boolean(options?.once);
			const fn: EventListener = function (this: unknown, ev: Event) {
				if (once) {
					byListener!.delete(listener);
					if (byListener!.size === 0) wrapped.delete(k);
				}
				return withWindow(() => typeof listener === "function" ? listener.call(this, ev) : listener.handleEvent(ev));
			};
			byListener.set(listener, fn);
			origAdd(type, fn, options);
		}) as typeof win.addEventListener;
		win.removeEventListener = ((type: string, listener: EventListenerOrEventListenerObject | null, options?: boolean | EventListenerOptions) => {
			if (!listener) return;
			const k = keyOf(type, options);
			const byListener = wrapped.get(k);
			const fn = byListener?.get(listener);
			if (fn) {
				byListener!.delete(listener);
				if (byListener!.size === 0) wrapped.delete(k);
				origRemove(type, fn, options);
				return;
			}
			origRemove(type, listener, options);
		}) as typeof win.removeEventListener;
		cleanup.push(() => {
			for (const [k, byListener] of wrapped) {
				const sep = k.lastIndexOf("\0");
				const type = k.slice(0, sep), capture = k.slice(sep + 1) === "true";
				for (const fn of byListener.values()) origRemove(type, fn, capture);
			}
			wrapped.clear();
			win.addEventListener = origAdd;
			win.removeEventListener = origRemove;
		});
		activate();
		vi.resetModules();
		const { ChatPane } = await import("@/features/chat/ChatPane.tsx");
		const { SyncStore } = await import("@/data/sync-store.ts");
		const { writeDraftQuote } = await import("@/core/state/draft-attachments.ts");
		const { draftKeyForThread, flushDraftPersistence } = await import("@/core/state/drafts.ts");
		const { cancelAllUploads } = await import("@/core/state/draft-uploads.ts");
		const { resetReadingMemory } = await import("@/core/state/reading-memory.ts");
		cleanup.push(() => { activate(); cancelAllUploads(); resetReadingMemory(false); });
		activate();
		const store = new SyncStore();
		store.hydrate(makeBootstrap());
		const node = win.document.createElement("div");
		win.document.body.append(node);
		const root = createRoot(node);
		cleanup.push(() => { activate(); act(() => root.unmount()); node.remove(); });
		act(() => root.render(<ChatPane store={store} issueId={null} messages={[]} dockedTabs undoWindowMs={0}
			onSendMessage={async ({ body }) => { sent.push(body); }} />));
		const input = node.querySelector("textarea")!;
		const send = node.querySelector<HTMLButtonElement>("[data-chat-send]")!;
		return {
			input, send, node, activate,
			flush() { activate(); act(() => { flushDraftPersistence(); }); },
			quote(project: string) {
				activate();
				const scopeKey = draftKeyForThread();
				act(() => { writeDraftQuote(scopeKey, { scopeKey, sourceMessageId: project, authorLabel: "Agent", excerpt: `发布${project}项目？` }); });
			},
			type(text: string) { activate(); act(() => setTextareaValue(input, text)); },
			click() { activate(); act(() => send.click()); },
		};
	}
	const a = await mount(host);
	const b = await mount(frame.contentWindow!);
	return { a, b, sent };
}

async function deliver() {
	// jsdom queues cross-window storage broadcasts via Document._queueATask (setImmediate).
	await act(async () => {
		await new Promise<void>((resolve) => setImmediate(resolve));
		await new Promise<void>((resolve) => setImmediate(resolve));
	});
}

it("queued January edit cannot overwrite February or stall Send", async () => {
	const { a, b, sent } = await tabs();
	a.type("分析一月");
	b.type("分析二月");
	b.flush();
	await deliver();
	expect([a.input.value, b.input.value]).toEqual(["分析二月", "分析二月"]);
	b.click();
	await flushMicrotasks();
	expect(sent).toEqual(["分析二月"]);
});

it("clicking before notification refreshes the stale pane and explains the blocked send", async () => {
	const { a, b, sent } = await tabs();
	b.type("分析一月");
	a.type("分析二月");
	a.flush();
	b.click();
	expect(sent).toEqual([]);
	expect(b.input.value).toBe("分析二月");
	expect(b.node.textContent).toContain("请确认正文、引用和附件");
	b.click();
	await flushMicrotasks();
	expect(sent).toEqual(["分析二月"]);
});

it.each([false, true])("remote upload keeps Send available for queued delivery and respects removal (cancel=%s)", async (cancel) => {
	const { a, b, sent } = await tabs();
	a.type("分析一月");
	b.activate();
	await deliver();
	expect(b.input.value).toBe("分析一月");
	let resolve!: (res: Response) => void;
	const upload = new Promise<Response>((done) => { resolve = done; });
	vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => String(url) === "/api/files" ? upload : jsonRes({}));
	a.activate();
	const picker = a.node.querySelector<HTMLInputElement>("[data-chat-file-input]")!;
	Object.defineProperty(picker, "files", { value: [new File(["1"], "jan.csv")] });
	act(() => { picker.dispatchEvent(new Event("change", { bubbles: true })); });
	if (!cancel) b.click();
	await deliver();
	expect(sent).toEqual([]);
	expect(b.node.textContent).toContain("jan.csv");
	expect(b.send.disabled).toBe(false);
	expect(b.node.textContent).toContain("其他页面上传中");
	if (cancel) {
		b.activate();
		act(() => b.node.querySelector<HTMLButtonElement>('[aria-label="移除附件 jan.csv"]')!.click());
		b.click();
		await flushMicrotasks();
		b.type("报告进度");
		await deliver();
		expect(a.node.textContent).not.toContain("jan.csv");
	}
	a.activate();
	resolve(jsonRes({ id: "jan", url: "/api/files/jan", name: "jan.csv" }));
	await flushMicrotasks();
	b.activate();
	await deliver();
	expect(b.send.disabled).toBe(false);
	if (cancel) {
		expect(b.node.textContent).not.toContain("jan.csv");
		b.click();
		await flushMicrotasks();
		expect(sent).toEqual(["分析一月", "报告进度"]);
		return;
	}
	expect(b.node.textContent).toContain("jan.csv");
	b.click();
	await flushMicrotasks();
	b.type("报告进度");
	b.click();
	await flushMicrotasks();
	expect(sent).toEqual(["分析一月\n\n[jan.csv](/api/files/jan)", "报告进度"]);
});

it("syncs the reply target with the body before sending from the other tab", async () => {
	const { a, b, sent } = await tabs();
	b.quote("乙");
	await deliver();
	a.quote("甲");
	a.type("同意，执行。");
	a.flush();
	await deliver();
	expect(b.input.value).toBe("同意，执行。");
	expect(b.node.querySelector("[data-quote-excerpt]")?.textContent).toBe("发布甲项目？");
	b.click();
	await flushMicrotasks();
	expect(sent).toEqual(["> Agent\n> 发布甲项目？\n\n同意，执行。"]);
	await deliver();
	expect(a.input.value).toBe("");
	expect(a.node.querySelector("[data-quote-strip]")).toBeNull();
});

it("blocks a queued quote-only change and refreshes the displayed target", async () => {
	const { a, b, sent } = await tabs();
	b.quote("乙");
	b.type("同意");
	b.flush();
	await deliver();
	a.quote("甲");
	a.flush();
	b.click();
	expect(sent).toEqual([]);
	expect(b.node.querySelector("[data-quote-excerpt]")?.textContent).toBe("发布甲项目？");
	b.click();
	await flushMicrotasks();
	expect(sent).toEqual(["> Agent\n> 发布甲项目？\n\n同意"]);
});

it("clears the old target when a plain draft arrives before the quote event", async () => {
	const { a, b, sent } = await tabs();
	b.quote("乙");
	a.type("无引用");
	a.flush();
	await deliver();
	expect(b.node.querySelector("[data-quote-strip]")).toBeNull();
	b.click();
	await flushMicrotasks();
	expect(sent).toEqual(["无引用"]);
});

it.each(["", "同意"])("restores the quote after reloading draft '%s'", async (text) => {
	vi.resetModules();
	const { draftKeyForThread, writeDraft, writeDraftQuote } = await import("@/core/state/drafts.ts");
	const scopeKey = draftKeyForThread();
	const quote = { scopeKey, sourceMessageId: "甲", authorLabel: "Agent", excerpt: "发布甲项目？" };
	writeDraftQuote(scopeKey, quote);
	writeDraft(scopeKey, text);
	window.dispatchEvent(new Event("pagehide"));
	vi.resetModules();
	const { readDraftState } = await import("@/core/state/drafts.ts");
	expect(readDraftState(scopeKey)).toEqual({ text, choices: [], quote });
});

it("a crashed tab's lease expires without a storage event and Send works on the open composer", async () => {
	vi.useFakeTimers();
	cleanup.push(() => vi.useRealTimers());
	const { draftKeyForThread } = await import("@/core/state/drafts.ts");
	const prefix = `leaf:upload:${encodeURIComponent(draftKeyForThread())}:`;
	host.localStorage.setItem(prefix + "legacy", "old.csv");
	host.localStorage.setItem(prefix + "expired", `${Date.now() - 1}\0gone.csv`);
	host.localStorage.setItem(prefix + "invalid", `Infinity\0bad.csv`);
	host.localStorage.setItem(prefix + "crashed", `${Date.now() + 2000}\0pending.csv`);
	const { a, sent } = await tabs();
	a.type("报告进度");
	expect(host.localStorage.getItem(prefix + "legacy")).toBeNull();
	expect(host.localStorage.getItem(prefix + "expired")).toBeNull();
	expect(host.localStorage.getItem(prefix + "invalid")).toBeNull();
	expect(a.node.textContent).toContain("pending.csv");
	expect(a.send.disabled).toBe(false);
	// The last renewal arrived before the crash, but the storage event was missed.
	host.localStorage.setItem(prefix + "crashed", `${Date.now() + 4000}\0pending.csv`);
	act(() => { vi.advanceTimersByTime(2000); });
	expect(a.send.disabled).toBe(false);
	act(() => { vi.advanceTimersByTime(2000); });
	expect(host.localStorage.getItem(prefix + "crashed")).toBeNull();
	expect(a.node.textContent).not.toContain("pending.csv");
	expect(a.send.disabled).toBe(false);
	a.click();
	await flushMicrotasks();
	expect(sent).toEqual(["报告进度"]);
});

it("a queued upload renews across multiple leases but never revives a removed key", async () => {
	vi.useFakeTimers();
	cleanup.push(() => vi.useRealTimers());
	const { reserveUpload, hasUpload, releaseUpload } = await import("@/core/state/draft-uploads.ts");
	const key = "draft", id = "queued", storageKey = "leaf:upload:draft:queued";
	const controller = reserveUpload(key, id, "清单.csv")!;
	cleanup.push(() => releaseUpload(key, id));
	const original = localStorage.getItem(storageKey);
	vi.advanceTimersByTime(300_000);
	expect(hasUpload(key, id)).toBe(true);
	expect(localStorage.getItem(storageKey)).not.toBe(original);
	expect(controller.signal.aborted).toBe(false);
	localStorage.removeItem(storageKey);
	vi.advanceTimersByTime(60_000);
	expect(controller.signal.aborted).toBe(true);
	expect(localStorage.getItem(storageKey)).toBeNull();
	expect(vi.getTimerCount()).toBe(0);
});

it("the composer can upload and send a file when storage is full", async () => {
	const { a, sent } = await tabs();
	a.activate();
	vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new DOMException("full", "QuotaExceededError"); });
	vi.spyOn(globalThis, "fetch").mockImplementation(async url => String(url) === "/api/files"
		? jsonRes({ id: "jan", url: "/api/files/jan", name: "jan.csv" }) : jsonRes({}));
	a.type("分析一月");
	const picker = a.node.querySelector<HTMLInputElement>("[data-chat-file-input]")!;
	Object.defineProperty(picker, "files", { value: [new File(["1"], "jan.csv")] });
	await act(async () => { picker.dispatchEvent(new Event("change", { bubbles: true })); });
	expect(a.node.textContent).toContain("jan.csv");
	a.click();
	await flushMicrotasks();
	expect(sent).toEqual(["分析一月\n\n[jan.csv](/api/files/jan)"]);
});

it.each([true, false])("failed lease writes survive heartbeats and recover (full at start=%s)", async fullAtStart => {
	vi.useFakeTimers();
	cleanup.push(() => vi.useRealTimers());
	const { reserveUpload, hasUpload, releaseUpload } = await import("@/core/state/draft-uploads.ts");
	const block = () => vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new DOMException("full", "QuotaExceededError"); });
	const initial = fullAtStart && block();
	const controller = reserveUpload("draft", "local", "清单.csv");
	cleanup.push(() => releaseUpload("draft", "local"));
	const blocked = initial || block();
	vi.advanceTimersByTime(180_000);
	expect(hasUpload("draft", "local")).toBe(true);
	expect(controller.signal.aborted).toBe(false);
	blocked.mockRestore();
	vi.advanceTimersByTime(30_000);
	expect(localStorage.getItem("leaf:upload:draft:local")).toContain("清单.csv");
	releaseUpload("draft", "local");
	expect(hasUpload("draft", "local")).toBe(false);
	expect(controller.signal.aborted).toBe(true);
	expect(vi.getTimerCount()).toBe(0);
});
