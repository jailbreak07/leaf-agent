// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BootstrapResponse } from "@/core/protocol/types.ts";
import { releaseUpload, reserveUpload } from "@/core/state/draft-uploads.ts";
import { isLoopbackApiTarget } from "@/core/state/utils.ts";
import { SyncEngine } from "@/data/sync-engine.ts";
import { SyncStore } from "@/data/sync-store.ts";
import { ATTACHMENT_UPLOAD_TIMEOUT_MS } from "@/data/upload-attachment.ts";
import { ChatPane } from "@/features/chat/ChatPane.tsx";
import { FakeEventSource, makeBootstrap as makeBootstrapBase } from "../helpers/fixtures.ts";

function makeBootstrap(overrides: Partial<BootstrapResponse> = {}): BootstrapResponse {
	return makeBootstrapBase({
		epoch: "ep-r53",
		serverTime: 1_700_000_000_000,
		actors: [
			{ id: "agent1", name: "Leaf Root", kind: "root", status: "idle", issueId: null, updatedAt: 1_700_000_000_000 },
		],
		...overrides,
	});
}

function setApiBaseMeta(content: string | null): void {
	document.querySelector('meta[name="leaf-api-base"]')?.remove();
	if (content !== null) {
		const meta = document.createElement("meta");
		meta.name = "leaf-api-base";
		meta.content = content;
		document.head.appendChild(meta);
	}
}

function setTextareaValue(el: HTMLTextAreaElement, value: string): void {
	Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(el, value);
	el.dispatchEvent(new Event("input", { bubbles: true }));
}

async function flushMicrotasks(rounds = 6): Promise<void> {
	for (let i = 0; i < rounds; i += 1) {
		await act(async () => {
			await Promise.resolve();
		});
	}
}

describe("loopback offline/wake exemption and attachment upload timeout/abort", () => {
	let container: HTMLDivElement;
	let root: Root;
	const originalLocation = window.location;

	function mockLocation(urlStr: string): void {
		const u = new URL(urlStr);
		Object.defineProperty(window, "location", {
			configurable: true,
			value: {
				href: u.href, origin: u.origin, protocol: u.protocol, host: u.host, hostname: u.hostname,
				port: u.port, pathname: u.pathname, search: u.search, hash: u.hash,
				assign: vi.fn(), replace: vi.fn(), reload: vi.fn(), toString: () => u.href,
			},
		});
	}

	beforeEach(() => {
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
		localStorage.clear();
		setApiBaseMeta(null);
		Object.defineProperty(navigator, "onLine", { configurable: true, value: true });
	});

	afterEach(() => {
		setApiBaseMeta(null);
		Object.defineProperty(window, "location", { configurable: true, value: originalLocation });
		Object.defineProperty(navigator, "onLine", { configurable: true, value: true });
		vi.useRealTimers();
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
		act(() => {
			root.unmount();
		});
		container.remove();
	});

	it("identifies loopback vs remote API targets across same-origin and decoupled leaf-api-base", () => {
		mockLocation("http://127.0.0.1:17820/");
		expect(isLoopbackApiTarget()).toBe(true);

		mockLocation("http://localhost:3140/");
		expect(isLoopbackApiTarget()).toBe(true);

		mockLocation("http://[::1]:3140/");
		expect(isLoopbackApiTarget()).toBe(true);

		mockLocation("https://console.example.com/");
		expect(isLoopbackApiTarget()).toBe(false);

		// Decoupled loopback API base overrides remote/non-http page origin
		setApiBaseMeta("http://127.0.0.1:17820");
		expect(isLoopbackApiTarget()).toBe(true);

		// Decoupled remote API base overrides localhost page origin
		mockLocation("http://localhost:5173/");
		setApiBaseMeta("https://gateway.example.com");
		expect(isLoopbackApiTarget()).toBe(false);
	});

	it(
		"exempts loopback SyncEngine from browser offline teardown and honors leaf-desktop-wake even " +
			"when navigator.onLine is false",
		async () => {
		vi.useFakeTimers();
		mockLocation("http://127.0.0.1:17820/");
		const off = vi.fn();
		const listen = vi.fn(async (_name: string, _wake: () => void) => off);
		vi.stubGlobal("__TAURI__", { core: { invoke: vi.fn() }, event: { listen } });

		const store = new SyncStore();
		const sources: FakeEventSource[] = [];
		let syncCalls = 0;

		const engine = new SyncEngine({
			store,
			createChannel: () => null,
			fetchJson: async <T,>(path: string): Promise<T> => {
				if (path === "/api/bootstrap") return makeBootstrap() as T;
				if (path.startsWith("/api/sync?")) {
					syncCalls += 1;
					return { epoch: "ep-r53", minSeq: 1, seq: 10, hasMore: false, actions: [] } as T;
				}
				throw new Error(`Unexpected path: ${path}`);
			},
			createEventSource: (url) => {
				const es = new FakeEventSource(url);
				sources.push(es);
				return es;
			},
		});

		engine.start();
		await vi.advanceTimersByTimeAsync(0);
		expect(sources).toHaveLength(1);
		sources[0]!.onopen?.();
		expect(store.getConnectionStatus()).toBe("open");

		// Airplane mode / Wi-Fi drop fires offline and sets navigator.onLine = false:
		// healthy loopback SSE must stay open and untouched.
		Object.defineProperty(navigator, "onLine", { configurable: true, value: false });
		window.dispatchEvent(new Event("offline"));
		expect(sources[0]!.closed).toBe(false);
		expect(store.getConnectionStatus()).toBe("open");

		// Sleep/wake fires leaf-desktop-wake before Wi-Fi reconnects (navigator.onLine === false):
		// loopback SyncEngine must NOT swallow the wake signal.
		expect(listen).toHaveBeenCalledWith("leaf-desktop-wake", expect.any(Function));
		listen.mock.calls[0]![1]();
		expect(sources[0]!.closed).toBe(true);
		await vi.advanceTimersByTimeAsync(0);
		expect(syncCalls).toBe(1);
		expect(sources).toHaveLength(2);
		sources[1]!.onopen?.();
		expect(store.getConnectionStatus()).toBe("open");

		engine.stop();
	});

	it("still suppresses leaf-desktop-wake when navigator.onLine is false for non-loopback remote gateways", async () => {
		vi.useFakeTimers();
		setApiBaseMeta("https://gateway.example.com");
		const off = vi.fn();
		const listen = vi.fn(async (_name: string, _wake: () => void) => off);
		vi.stubGlobal("__TAURI__", { core: { invoke: vi.fn() }, event: { listen } });

		const store = new SyncStore();
		const sources: FakeEventSource[] = [];
		let syncCalls = 0;

		const engine = new SyncEngine({
			store,
			createChannel: () => null,
			fetchJson: async <T,>(path: string): Promise<T> => {
				if (path === "/api/bootstrap") return makeBootstrap() as T;
				if (path.startsWith("/api/sync?")) {
					syncCalls += 1;
					return { epoch: "ep-r53", minSeq: 1, seq: 10, hasMore: false, actions: [] } as T;
				}
				throw new Error(`Unexpected path: ${path}`);
			},
			createEventSource: (url) => {
				const es = new FakeEventSource(url);
				sources.push(es);
				return es;
			},
		});

		engine.start();
		await vi.advanceTimersByTimeAsync(0);
		expect(sources).toHaveLength(1);
		sources[0]!.onopen?.();

		Object.defineProperty(navigator, "onLine", { configurable: true, value: false });
		listen.mock.calls[0]![1]();
		await vi.advanceTimersByTimeAsync(0);
		expect(sources[0]!.closed).toBe(false);
		expect(syncCalls).toBe(0);
		expect(sources).toHaveLength(1);

		engine.stop();
	});

	it("aborts in-flight attachment upload immediately on user removal, advances the queue, and unlocks Send",
		async () => {
		const store = new SyncStore();
		store.hydrate(makeBootstrap());

		const uploads: Array<{ name: string; signal: AbortSignal | undefined; resolve: (res: Response) => void }> = [];
		const sentBodies: string[] = [];
		vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
			const url = String(input);
			if (url === "/api/files") {
				const headers = init?.headers as Record<string, string> | undefined;
				const name = decodeURIComponent(headers?.["X-File-Name"] ?? headers?.["x-file-name"] ?? "");
				return new Promise<Response>((resolve, reject) => {
					const signal = init?.signal ?? undefined;
					signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
					uploads.push({ name, signal, resolve });
				});
			}
			if (url === "/api/say") {
				const parsed = JSON.parse(String(init?.body ?? "{}")) as { text?: string };
				sentBodies.push(parsed.text ?? "");
				return Promise.resolve(new Response(JSON.stringify({ ok: true, seq: 11 }), { status: 200 }));
			}
			return Promise.resolve(new Response(JSON.stringify({ ok: true, replies: [] }), { status: 200 }));
		});

		act(() => root.render(<ChatPane store={store} undoWindowMs={0} />));
		const textarea = container.querySelector<HTMLTextAreaElement>("textarea")!;
		act(() => setTextareaValue(textarea, "请看附件"));

		const fileInput = container.querySelector<HTMLInputElement>("[data-chat-file-input]")!;
		Object.defineProperty(fileInput, "files", {
			value: [
				new File(["stalled"], "stalled.txt", { type: "text/plain" }),
				new File(["ok"], "next.txt", { type: "text/plain" }),
			],
			configurable: true,
		});
		act(() => fileInput.dispatchEvent(new Event("change", { bubbles: true })));

		expect(uploads).toHaveLength(1);
		expect(uploads[0]!.name).toBe("stalled.txt");
		expect(uploads[0]!.signal?.aborted).toBe(false);
		expect(container.querySelector<HTMLButtonElement>("[data-chat-send]")!.disabled).toBe(false);

		// User removes the stalled in-flight attachment -> must abort request immediately and start next.txt
		const removeStalled = container.querySelector<HTMLButtonElement>('button[aria-label="移除附件 stalled.txt"]')!;
		act(() => removeStalled.click());
		expect(uploads[0]!.signal?.aborted).toBe(true);

		await flushMicrotasks();
		expect(uploads).toHaveLength(2);
		expect(uploads[1]!.name).toBe("next.txt");
		expect(container.querySelector("[data-composer-error]")).toBeNull();
		expect(container.querySelector<HTMLButtonElement>("[data-chat-send]")!.disabled).toBe(false);

		// next.txt finishes -> Send unlocks and sends only next.txt
		uploads[1]!.resolve(new Response(JSON.stringify({ id: "f-next", url: "/api/files/f-next",
			name: "next.txt" }), { status: 200 }));
		await flushMicrotasks();
		const sendBtn = container.querySelector<HTMLButtonElement>("[data-chat-send]")!;
		expect(sendBtn.disabled).toBe(false);
		act(() => sendBtn.click());
		await flushMicrotasks();
		expect(sentBodies).toEqual(["请看附件\n\n[next.txt](/api/files/f-next)"]);
	});

	it("times out stalled attachment upload, aborts fetch, clears uploading state, and unlocks Send", async () => {
		vi.useFakeTimers();
		const store = new SyncStore();
		store.hydrate(makeBootstrap());

		const signals: Array<AbortSignal | undefined> = [];
		vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
			const url = String(input);
			if (url === "/api/files" || url === "/api/images") {
				signals.push(init?.signal ?? undefined);
				// Never resolves on its own (simulates weak network / sleep-interrupted TCP stall)
				return new Promise<Response>(() => {});
			}
			return Promise.resolve(new Response(JSON.stringify({ ok: true, replies: [] }), { status: 200 }));
		});

		act(() => root.render(<ChatPane store={store} undoWindowMs={0} />));
		const textarea = container.querySelector<HTMLTextAreaElement>("textarea")!;
		act(() => setTextareaValue(textarea, "正文仍在"));

		const fileInput = container.querySelector<HTMLInputElement>("[data-chat-file-input]")!;
		Object.defineProperty(fileInput, "files", {
			value: [new File(["slow"], "slow.bin", { type: "application/octet-stream" })],
			configurable: true,
		});
		act(() => fileInput.dispatchEvent(new Event("change", { bubbles: true })));

		expect(signals).toHaveLength(1);
		expect(signals[0]?.aborted).toBe(false);
		expect(container.querySelector<HTMLButtonElement>("[data-chat-send]")!.disabled).toBe(false);

		// Advance past ATTACHMENT_UPLOAD_TIMEOUT_MS -> aborts request, shows timeout error, blocks Send until
		// dismissed/retried
		await act(async () => {
			await vi.advanceTimersByTimeAsync(ATTACHMENT_UPLOAD_TIMEOUT_MS + 10);
		});

		expect(signals[0]?.aborted).toBe(true);
		expect(container.querySelector("[data-composer-error]")?.textContent).toContain("文件上传超时");
		expect(container.querySelectorAll("[data-composer-attachment]")).toHaveLength(0);
		expect(container.querySelector<HTMLButtonElement>("[data-chat-send]")!.disabled).toBe(true);
		act(() => container.querySelector<HTMLButtonElement>('[aria-label="移除此重试记录"]')!.click());
		expect(container.querySelector<HTMLButtonElement>("[data-chat-send]")!.disabled).toBe(false);

		// Also verify image upload timeout copy
		Object.defineProperty(fileInput, "files", {
			value: [new File([new Uint8Array([1, 2, 3])], "shot.png", { type: "image/png" })],
			configurable: true,
		});
		act(() => fileInput.dispatchEvent(new Event("change", { bubbles: true })));
		expect(signals).toHaveLength(2);
		await act(async () => {
			await vi.advanceTimersByTimeAsync(ATTACHMENT_UPLOAD_TIMEOUT_MS + 10);
		});
		expect(signals[1]?.aborted).toBe(true);
		expect(container.querySelector("[data-composer-error]")?.textContent).toContain("图片上传超时");
		expect(container.querySelector<HTMLButtonElement>("[data-chat-send]")!.disabled).toBe(true);
		act(() => container.querySelector<HTMLButtonElement>('[aria-label="移除此重试记录"]')!.click());
		expect(container.querySelector<HTMLButtonElement>("[data-chat-send]")!.disabled).toBe(false);
	});

	it("aborts reserved upload controllers on releaseUpload and non-persisted pagehide", () => {
		const ctrlA = reserveUpload("draft:a", "u-a", "a.txt");
		const ctrlB = reserveUpload("draft:b", "u-b", "b.txt");
		expect(ctrlA).not.toBeNull();
		expect(ctrlB).not.toBeNull();
		expect(ctrlA!.signal.aborted).toBe(false);
		expect(ctrlB!.signal.aborted).toBe(false);

		releaseUpload("draft:a", "u-a");
		expect(ctrlA!.signal.aborted).toBe(true);
		expect(ctrlB!.signal.aborted).toBe(false);

		const pagehide = new Event("pagehide") as Event & { persisted: boolean };
		Object.defineProperty(pagehide, "persisted", { value: false });
		window.dispatchEvent(pagehide);
		expect(ctrlB!.signal.aborted).toBe(true);
	});
});
