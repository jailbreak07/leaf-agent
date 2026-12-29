// @vitest-environment jsdom
import { lookupCropOrigin, lookupCropSourceFile, recordCropOrigin } from "@/core/state/crop-origin.ts";
import { clearDraftAttachments, readDraftAttachments, resetWorkspaceDrafts, subscribeDraftAttachments } from "@/core/state/draft-attachments.ts";
import { readDraft, resetDraftMemory, writeDraftState } from "@/core/state/drafts.ts";
import { registerLocalBlob, resolveLocalBlobUrl } from "@/core/state/local-blob-cache.ts";
import { writeSendShortcut } from "@/core/state/platform.ts";
import { SyncStore } from "@/data/sync-store.ts";
import { ChatComposer } from "@/features/chat/ChatComposer.tsx";
import { createRetryQueues, useComposerSession } from "@/features/chat/chat-helpers.ts";
import { QuickDispatchModal } from "@/features/settings/QuickDispatchModal.tsx";
import { ImageCropDialog } from "@/ui/feedback/ImageCropDialog.tsx";
import { ToastHost } from "@/ui/feedback/Toast.tsx";
import { act, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeBootstrap, makeIssue } from "../helpers/fixtures.ts";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const flush = async (ticks = 5) => {
	for (let i = 0; i < ticks; i += 1) {
		await act(async () => {
			await new Promise((r) => setTimeout(r, 0));
		});
	}
};

const jsonRes = (data: unknown, status = 200) =>
	new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });

function setFieldValue(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
	const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
	Object.getOwnPropertyDescriptor(proto, "value")?.set?.call(el, value);
	el.dispatchEvent(new Event("input", { bubbles: true }));
}

function dispatchPasteFiles(el: HTMLElement, files: File[]) {
	const ev = new Event("paste", { bubbles: true, cancelable: true });
	Object.defineProperty(ev, "clipboardData", {
		value: {
			files,
			items: files.map((f) => ({ kind: "file", type: f.type, getAsFile: () => f })),
			types: ["Files"],
		},
	});
	el.dispatchEvent(ev);
	return ev;
}

function dispatchDropFiles(el: HTMLElement, files: File[]) {
	const dt = {
		files,
		items: files.map((f) => ({ kind: "file", type: f.type, getAsFile: () => f })),
		types: ["Files"],
		dropEffect: "none",
	};
	for (const type of ["dragenter", "dragover", "drop"] as const) {
		const ev = new Event(type, { bubbles: true, cancelable: true });
		Object.defineProperty(ev, "dataTransfer", { value: dt });
		el.dispatchEvent(ev);
	}
}

function pickInputFiles(input: HTMLInputElement, files: File[]) {
	Object.defineProperty(input, "files", { value: files, configurable: true });
	input.dispatchEvent(new Event("change", { bubbles: true }));
}

function dragCropCanvas(canvas: HTMLCanvasElement, x1: number, y1: number, x2: number, y2: number) {
	vi.spyOn(canvas, "getBoundingClientRect").mockReturnValue({
		left: 0, top: 0, width: 200, height: 150, right: 200, bottom: 150, x: 0, y: 0, toJSON: () => ({}),
	});
	act(() => {
		canvas.dispatchEvent(new PointerEvent("pointerdown", { clientX: x1, clientY: y1, button: 0,
			pointerId: 1, bubbles: true }));
		canvas.dispatchEvent(new PointerEvent("pointermove", { clientX: x2, clientY: y2, pointerId: 1, bubbles: true }));
		canvas.dispatchEvent(new PointerEvent("pointerup", { clientX: x2, clientY: y2, pointerId: 1, bubbles: true }));
	});
}

function installImageAndCanvasMocks(opts?: { failUrls?: Set<string>; retina?: boolean }) {
	const origCreateObjectURL = URL.createObjectURL;
	const origRevokeObjectURL = URL.revokeObjectURL;
	const origImage = globalThis.Image;
	const loadedSrcs: string[] = [];
	const revokedBlobs: string[] = [];
	let blobSeq = 0;

	URL.createObjectURL = vi.fn(() => `blob:http://localhost/mock-${++blobSeq}`);
	URL.revokeObjectURL = vi.fn((u: string) => { revokedBlobs.push(u); });

	class MockImage {
		naturalWidth = opts?.retina ? 3840 : 400;
		naturalHeight = opts?.retina ? 2160 : 300;
		width = 400;
		height = 300;
		crossOrigin = "";
		onload: (() => void) | null = null;
		onerror: (() => void) | null = null;
		private _src = "";
		get src() { return this._src; }
		set src(v: string) {
			this._src = v;
			loadedSrcs.push(v);
			queueMicrotask(() => {
				if (opts?.failUrls?.has(v)) this.onerror?.();
				else this.onload?.();
			});
		}
	}
	globalThis.Image = MockImage as unknown as typeof Image;

	const mockCtx = {
		clearRect: vi.fn(),
		drawImage: vi.fn(),
		fillRect: vi.fn(),
		strokeRect: vi.fn(),
		fillStyle: "",
		strokeStyle: "",
		lineWidth: 1,
	};
	vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(mockCtx as unknown as CanvasRenderingContext2D);
	vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation((cb, type) => {
		cb(new Blob([new Uint8Array([9, 8, 7, 6])], { type: type || "image/png" }));
	});

	return {
		drawImage: mockCtx.drawImage, loadedSrcs,
		revokedBlobs,
		restore: () => {
			globalThis.Image = origImage;
			URL.createObjectURL = origCreateObjectURL;
			URL.revokeObjectURL = origRevokeObjectURL;
		},
	};
}

describe("QuickDispatch draft/retry durability & non-destructive image cropping", () => {
	let container: HTMLDivElement;
	let root: Root;

	beforeEach(() => {
		localStorage.clear();
		resetWorkspaceDrafts(true);
		resetDraftMemory();
		writeSendShortcut("enter");
		window.history.replaceState({}, "", "/");
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(() => {
		act(() => root.unmount());
		container.remove();
		resetWorkspaceDrafts(true);
		resetDraftMemory();
		localStorage.clear();
		delete (globalThis as Record<string, unknown>).__LEAF_DESKTOP_BRIDGE__;
		vi.restoreAllMocks();
	});

	it(
		"QuickDispatchModal retains failed pasted image with local preview, gates Submit, retries " +
			"inline, and supports file pick & drag-drop",
		async () => {
		const mocks = installImageAndCanvasMocks();
		try {
			const store = new SyncStore();
			store.hydrate(makeBootstrap({
				actors: [{ id: "agent1", name: "Master", kind: "root", status: "idle", updatedAt: Date.now() }],
				openIssues: [makeIssue({ id: "I5523", title: "附件防丢" })],
			}));

			let imageAttempts = 0;
			const dispatched: Array<{ url: string; body: Record<string, unknown> }> = [];
			const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
				const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
				if (url.endsWith("/api/images")) {
					imageAttempts += 1;
					if (imageAttempts === 1) return jsonRes({ error: "upload_unavailable" }, 500);
					return jsonRes({ url: `/api/images/qd-img-${imageAttempts}` });
				}
				if (url.endsWith("/api/files")) {
					const headers = init?.headers as Record<string, string> | undefined;
					const name = decodeURIComponent(headers?.["X-File-Name"] ?? headers?.["x-file-name"] ?? "note.txt");
					return jsonRes({ id: `f-${name}`, url: `/api/files/${name}`, name });
				}
				dispatched.push({ url, body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown> });
				return jsonRes({ ok: true, seq: 11 });
			}) as unknown as typeof fetch;

			act(() => root.render(
				<>
					<QuickDispatchModal activeIssueId="I5523" store={store} fetchImpl={fetchImpl} listenHostEvents={false}
						externalRequest={{ seq: 1 }} />
					<ToastHost />
				</>,
			));
			await flush();

			const input = document.querySelector<HTMLTextAreaElement>("[data-quick-dispatch-input]")!;
			const submitBtn = document.querySelector<HTMLButtonElement>("[data-quick-dispatch-submit]")!;
			act(() => setFieldValue(input, "请排查贴图失败场景"));

			// 1. Paste image -> HTTP 500 -> chip stays with failed status, local blob preview, inline retry button, and
			// gated Submit
			const shot = new File([new Uint8Array([137, 80, 78, 71])], "fail-shot.png", { type: "image/png" });
			act(() => { dispatchPasteFiles(input, [shot]); });
			await flush();

			const failedChip = document.querySelector<HTMLElement>('[data-quick-dispatch-attachment-status="failed"]');
			expect(failedChip).not.toBeNull();
			expect(failedChip?.textContent).toContain("fail-shot.png");
			const previewImg = failedChip?.querySelector<HTMLImageElement>("[data-quick-dispatch-attachment-preview]");
			expect(previewImg?.getAttribute("src")).toMatch(/^blob:/);
			const retryBtn = failedChip?.querySelector<HTMLButtonElement>("[data-quick-dispatch-retry-attachment]")!;
			expect(retryBtn.textContent).toContain("重试");
			expect(document.querySelector("[data-quick-dispatch-error]")?.textContent).toBeTruthy();

			// Submit button and Enter key are both blocked while failed attachment exists
			expect(submitBtn.disabled).toBe(true);
			act(() => { input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })); });
			await flush();
			expect(dispatched).toHaveLength(0);

			// 2. Click inline retry -> re-uploads same File -> succeeds & unlocks Submit
			act(() => retryBtn.click());
			await flush();
			expect(imageAttempts).toBe(2);
			expect(document.querySelector('[data-quick-dispatch-attachment-status="failed"]')).toBeNull();
			expect(document.querySelectorAll('[data-quick-dispatch-attachment-status="ready"]')).toHaveLength(1);
			expect(submitBtn.disabled).toBe(false);

			// 3. Also test file picker & drag-and-drop upload
			const fileInput = document.querySelector<HTMLInputElement>("[data-quick-dispatch-file-input]")!;
			expect(document.querySelector("[data-quick-dispatch-attach]")).not.toBeNull();
			act(() => pickInputFiles(fileInput, [new File(["hello"], "picked.txt", { type: "text/plain" })]));
			await flush();

			const dropZone = document.querySelector<HTMLDivElement>("[data-quick-dispatch]")!;
			act(() => dispatchDropFiles(dropZone, [new File(["drop"], "dropped.log", { type: "text/plain" })]));
			await flush();

			expect(document.querySelectorAll('[data-quick-dispatch-attachment-status="ready"]')).toHaveLength(3);

			// 4. Submit sends all 3 attachments and cleans localStorage
			act(() => submitBtn.click());
			await flush();
			expect(dispatched).toHaveLength(1);
			expect(dispatched[0]!.url).toContain("/api/issues/I5523/say");
			expect(dispatched[0]!.body).toMatchObject({
				images: ["/api/images/qd-img-2"],
				files: ["/api/files/picked.txt", "/api/files/dropped.log"],
			});
			expect(localStorage.getItem("leaf:draft:quick-dispatch")).toBeNull();
			expect(localStorage.getItem("leaf:draft-att:quick-dispatch")).toBeNull();
			expect(localStorage.getItem("leaf:draft-retry:quick-dispatch")).toBeNull();
		} finally {
			mocks.restore();
		}
	});

	it(
		"QuickDispatchModal persists text, target lock, uploaded/failed/interrupted attachments across " +
			"reload, scrubs secrets, and resets on logout",
		async () => {
		const mocks = installImageAndCanvasMocks();
		try {
			const issues = [
				makeIssue({ id: "I5523", title: "原始目标工单" }),
				makeIssue({ id: "I5599", title: "新切换工单" }),
			];
			let failImage = true;
			let neverResolveStarted = false;
			const dispatched: Array<{ url: string; body: Record<string, unknown> }> = [];
			const fetchImpl = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
				const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
				if (url.endsWith("/api/images")) {
					if (failImage) return Promise.resolve(jsonRes({ error: "img_500" }, 500));
					return Promise.resolve(jsonRes({ url: "/api/images/reselected-ok" }));
				}
				if (url.endsWith("/api/files")) {
					const headers = init?.headers as Record<string, string> | undefined;
					const name = decodeURIComponent(headers?.["X-File-Name"] ?? headers?.["x-file-name"] ?? "");
					if (name === "slow.bin") {
						neverResolveStarted = true;
						return new Promise<Response>((_res, rej) => {
							init?.signal?.addEventListener("abort", () => rej(new DOMException("Aborted", "AbortError")), { once: true });
						});
					}
					return Promise.resolve(jsonRes({ id: `f-${name}`, url: `/api/files/${name}`, name }));
				}
				dispatched.push({ url, body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown> });
				return Promise.resolve(jsonRes({ ok: true, seq: 21 }));
			}) as unknown as typeof fetch;

			const mountModal = (activeIssueId: string | null, seq: number) => {
				const store = new SyncStore();
				store.hydrate(makeBootstrap({
					actors: [{ id: "agent1", name: "Master", kind: "root", status: "idle", updatedAt: Date.now() }],
					openIssues: issues,
				}));
				act(() => root.render(
					<>
						<QuickDispatchModal activeIssueId={activeIssueId} store={store} fetchImpl={fetchImpl}
							listenHostEvents={false} externalRequest={{ seq }} />
						<ToastHost />
					</>,
				));
			};

			mountModal("I5523", 1);
			await flush();

			const input = document.querySelector<HTMLTextAreaElement>("[data-quick-dispatch-input]")!;
			act(() => setFieldValue(input, "刷新前未发出的派发说明"));
			const fileInput = document.querySelector<HTMLInputElement>("[data-quick-dispatch-file-input]")!;
			act(() => pickInputFiles(fileInput, [
				new File(["ok"], "ready.txt", { type: "text/plain" }),
				new File([new Uint8Array([1, 2, 3])], "broken.png", { type: "image/png" }),
				new File(["pending"], "slow.bin", { type: "application/octet-stream" }),
			]));
			await flush();
			expect(neverResolveStarted).toBe(true);

			// Simulate browser reload mid-upload
			act(() => {
				window.dispatchEvent(new Event("beforeunload"));
				window.dispatchEvent(new Event("pagehide"));
			});
			act(() => root.unmount());
			root = createRoot(container);

			// Reload into a DIFFERENT active issue -> draft must stay locked to original target
			mountModal("I5599", 2);
			await flush();

			const reloadedInput = document.querySelector<HTMLTextAreaElement>("[data-quick-dispatch-input]")!;
			expect(reloadedInput.value).toBe("刷新前未发出的派发说明");
			const selectedBtn = document.querySelector<HTMLButtonElement>('[data-quick-dispatch-target][aria-checked="true"]')!;
			expect(selectedBtn.getAttribute("data-quick-dispatch-target")).toBe("issue:I5523");
			expect(selectedBtn.textContent).toContain("草稿原目标 · I5523");

			expect(document.querySelectorAll('[data-quick-dispatch-attachment-status="ready"]')).toHaveLength(1);
			const failedChips = Array.from(document.querySelectorAll<HTMLElement>(
				'[data-quick-dispatch-attachment-status="failed"]'));
			expect(failedChips).toHaveLength(2);
			expect(failedChips.map((c) => c.textContent).join(" ")).toContain("broken.png");
			expect(failedChips.map((c) => c.textContent).join(" ")).toContain("slow.bin");
			for (const chip of failedChips) {
				expect(chip.querySelector("[data-quick-dispatch-retry-attachment]")?.textContent).toContain("重新选择");
			}

			// Submit stays blocked while failed/interrupted items exist
			const submitBtn = document.querySelector<HTMLButtonElement>("[data-quick-dispatch-submit]")!;
			expect(submitBtn.disabled).toBe(true);

			// Dismiss slow.bin and re-select broken.png -> unlocks Submit
			const slowChip = failedChips.find((c) => c.textContent?.includes("slow.bin"))!;
			act(() => slowChip.querySelector<HTMLButtonElement>("[data-quick-dispatch-remove-attachment]")!.click());
			await flush();
			expect(submitBtn.disabled).toBe(true);

			failImage = false;
			const brokenChip = document.querySelector<HTMLElement>('[data-quick-dispatch-attachment-status="failed"]')!;
			act(() => brokenChip.querySelector<HTMLButtonElement>("[data-quick-dispatch-retry-attachment]")!.click());
			const reloadedFileInput = document.querySelector<HTMLInputElement>("[data-quick-dispatch-file-input]")!;
			act(() => pickInputFiles(reloadedFileInput, [new File([new Uint8Array([4, 5, 6])], "fixed.png",
				{ type: "image/png" })]));
			await flush();

			expect(document.querySelectorAll('[data-quick-dispatch-attachment-status="failed"]')).toHaveLength(0);
			expect(document.querySelectorAll('[data-quick-dispatch-attachment-status="ready"]')).toHaveLength(2);
			expect(submitBtn.disabled).toBe(false);

			act(() => submitBtn.click());
			await flush();
			expect(dispatched).toHaveLength(1);
			expect(dispatched[0]!.url).toContain("/api/issues/I5523/say");
			expect(dispatched[0]!.body).toMatchObject({
				images: ["/api/images/reselected-ok"],
				files: ["/api/files/ready.txt"],
			});

			// Secret scrubbing & logout reset
			mountModal("I5523", 3);
			await flush();
			const secretInput = document.querySelector<HTMLTextAreaElement>("[data-quick-dispatch-input]")!;
			act(() => setFieldValue(secretInput, "token sk-proj-" + "1234567890abcdefghijklmnop"));
			await flush();
			expect(localStorage.getItem("leaf:draft:quick-dispatch")).toBeNull();
			expect(readDraft("leaf:draft:quick-dispatch")).toContain("sk-proj-");

			act(() => resetWorkspaceDrafts(true));
			await flush();
			expect(document.querySelector("[data-quick-dispatch]")).toBeNull();
			expect(localStorage.getItem("leaf:draft-retry:quick-dispatch")).toBeNull();
			// Reopening after logout reset initializes cleanly with empty draft
			mountModal("I5523", 4);
			await flush();
			expect(document.querySelector<HTMLTextAreaElement>("[data-quick-dispatch-input]")?.value).toBe("");
			expect(document.querySelectorAll("[data-quick-dispatch-attachment]")).toHaveLength(0);
		} finally {
			mocks.restore();
		}
	});

	it.each([true, false])("crops a 4K original, with the first upload pending at confirm = %s", async pending => {
		const mocks = installImageAndCanvasMocks({ retina: true });
		const draftKey = "leaf:draft:retina", store = new SyncStore();
		const getQueue = createRetryQueues<{ cmid: string }>("retina", () => null);
		const original = new File(["source"], "screen.png", { type: "image/png" });
		vi.stubGlobal("devicePixelRatio", 2);
		vi.stubGlobal("createImageBitmap", async (file: File) => ({
			width: file === original ? 3840 : 1920, height: file === original ? 2160 : 1080, close: vi.fn(),
		}));
		let finish!: (res: Response) => void;
		const first = new Promise<Response>(resolve => { finish = resolve; });
		const calls: RequestInit[] = [];
		vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
			calls.push(init!);
			return calls.length === 1 ? first : jsonRes({ url: "/api/images/cropped" });
		});
		const sent = vi.fn();
		function Harness() {
			const ctrl = useComposerSession(draftKey, useRef<HTMLTextAreaElement>(null), getQueue(store));
			return <ChatComposer {...ctrl.composerProps} issueTag={null} onSend={() => sent(readDraftAttachments(draftKey))} />;
		}
		try {
			act(() => root.render(<Harness />));
			await act(async () => { dispatchPasteFiles(container.querySelector("textarea")!, [original]); });
			await vi.waitFor(() => expect(calls).toHaveLength(1));
			expect((calls[0]!.body as File).type).toBe("image/webp");
			const thumbnail = container.querySelector<HTMLImageElement>("[data-composer-crop] img")!;
			const src = thumbnail.src;
			act(() => container.querySelector<HTMLButtonElement>("[data-chat-send]")!.click());
			await act(async () => container.querySelector<HTMLElement>("[data-composer-crop]")!.click());
			await vi.waitFor(() => expect(document.querySelector("[data-crop-canvas]")).not.toBeNull());
			const canvas = document.querySelector<HTMLCanvasElement>("[data-crop-canvas]")!;
			expect([canvas.width, canvas.height]).toEqual([1280, 720]);
			dragCropCanvas(canvas, 20, 30, 120, 105);
			dragCropCanvas(canvas, 70, 60, 90, 75);
			dragCropCanvas(canvas, 140, 120, 160, 135);
			expect(document.querySelector("[data-crop-live]")?.textContent).toContain("左 20% 顶 30% 宽 60% 高 60%");
			const complete = () => finish(jsonRes({ url: "/api/images/uncropped" }));
			if (!pending) {
				await act(async () => complete());
				await flush();
				expect(lookupCropSourceFile("/api/images/uncropped")).toBe(original);
				expect(container.querySelector("[data-composer-crop] img")).toBe(thumbnail);
				expect(thumbnail.src).toBe(src);
				expect(mocks.loadedSrcs).toEqual([src]);
				expect(sent).not.toHaveBeenCalled();
			}
			await act(async () => { canvas.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
			await vi.waitFor(() => expect(calls).toHaveLength(2));
			expect(calls[0]!.signal?.aborted).toBe(pending);
			expect((calls[1]!.body as File).type).toBe("image/png");
			expect(mocks.drawImage).toHaveBeenCalledWith(expect.anything(), 768, 648, 2304, 1296, 0, 0, 2304, 1296);
			if (pending) await act(async () => complete());
			await flush();
			const result = readDraftAttachments(draftKey);
			expect(result.map(a => a.url)).toEqual(["/api/images/cropped"]);
			expect(sent.mock.calls).toEqual([[result]]);
			const origin = lookupCropOrigin(result[0]!.url)!;
			expect(lookupCropSourceFile(origin.originalUrl)).toBe(original);
			expect(localStorage.getItem("leaf:draft-retry:crop-origin") ?? "").not.toContain("blob:");
		} finally { mocks.restore(); vi.unstubAllGlobals(); }
	});

	it(
		"ChatComposer + ImageCropDialog non-destructively preserves original image, re-crops from " +
			"original without suffix stacking, restores losslessly with zero upload, and persists lineage " +
			"across reload",
		async () => {
		const mocks = installImageAndCanvasMocks();
		const draftKey = "leaf:draft:i5523-crop";
		writeDraftState(draftKey, { text: "", choices: [], quote: null });
		clearDraftAttachments(draftKey);

		let uploadSeq = 0;
		const uploadedNames: string[] = [];
		vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
			if (url.includes("/api/images")) {
				uploadSeq += 1;
				const headers = init?.headers as Record<string, string> | undefined;
				uploadedNames.push(decodeURIComponent(headers?.["X-File-Name"] ?? headers?.["x-file-name"] ?? ""));
				return jsonRes({ url: `/api/images/img-${uploadSeq}.png` });
			}
			return jsonRes({ ok: true });
		});

		const store = new SyncStore();
		const getQueue = createRetryQueues<{ cmid: string }>("i5523-crop", () => null);
		function Harness() {
			const textareaRef = useRef<HTMLTextAreaElement>(null);
			const ctrl = useComposerSession(draftKey, textareaRef, getQueue(store));
			return <ChatComposer {...ctrl.composerProps} issueTag={null} onSend={() => {}} />;
		}

		try {
			act(() => root.render(<Harness />));
			const textarea = container.querySelector<HTMLTextAreaElement>("textarea")!;
			const origFile = new File([new Uint8Array([1, 2, 3, 4])], "dashboard.png", { type: "image/png" });

			await act(async () => { dispatchPasteFiles(textarea, [origFile]); });
			await flush();

			const initialAtts = readDraftAttachments(draftKey);
			expect(initialAtts).toHaveLength(1);
			const attId = initialAtts[0]!.id;
			expect(initialAtts[0]!.url).toBe("/api/images/img-1.png");
			const origBlobUrl = resolveLocalBlobUrl("/api/images/img-1.png");
			expect(origBlobUrl).toMatch(/^blob:/);

			// Crop #1
			await act(async () => { container.querySelector<HTMLElement>(`[data-composer-crop="${attId}"]`)!.click(); });
			await vi.waitFor(() => expect(document.querySelector("[data-crop-canvas]")).not.toBeNull(), { timeout: 5000 });
			expect(document.querySelector("[data-crop-restore-original]")).toBeNull();
			expect(document.querySelector("[data-crop-save-copy]")).not.toBeNull();

			const canvas1 = document.querySelector<HTMLCanvasElement>("[data-crop-canvas]")!;
			dragCropCanvas(canvas1, 20, 30, 120, 105);
			const updates: string[][] = [];
			const unsubscribe = subscribeDraftAttachments(draftKey, items => updates.push(items.map(item => item.url)));
			await act(async () => { document.querySelector<HTMLButtonElement>("[data-crop-confirm]")!.click(); });
			await vi.waitFor(() => expect(document.querySelector("[data-image-crop-dialog]")).toBeNull(), { timeout: 5000 });

			unsubscribe();
			expect(updates).toEqual([["/api/images/img-2.png"]]);
			const afterCrop1 = readDraftAttachments(draftKey);
			expect(afterCrop1[0]!.url).toBe("/api/images/img-2.png");
			expect(afterCrop1[0]!.name).toBe("dashboard-crop.png");
			// Original blob is still kept alive & lineage persisted in localStorage
			expect(resolveLocalBlobUrl("/api/images/img-1.png")).toBe(origBlobUrl);
			const persistedRaw = localStorage.getItem("leaf:draft-retry:crop-origin");
			expect(persistedRaw).toContain("/api/images/img-2.png");
			expect(persistedRaw).toContain("/api/images/img-1.png");

			// Crop #2: re-open on cropped attachment -> must load ORIGINAL image (origBlobUrl) with prior rect pre-populated
			const srcsBeforeReopen = mocks.loadedSrcs.length;
			await act(async () => { container.querySelector<HTMLElement>(`[data-composer-crop="${attId}"]`)!.click(); });
			await vi.waitFor(() => expect(document.querySelector("[data-crop-canvas]")).not.toBeNull(), { timeout: 5000 });
			expect(mocks.loadedSrcs[srcsBeforeReopen]).toBe(origBlobUrl);
			expect(document.querySelector("[data-crop-original-hint]")).not.toBeNull();
			expect(document.querySelector("[data-crop-restore-original]")).not.toBeNull();
			// Prior crop rect is pre-selected so confirm is immediately enabled
			expect(document.querySelector<HTMLButtonElement>("[data-crop-confirm]")!.disabled).toBe(false);
			expect(document.querySelector("[data-crop-live]")?.textContent).toContain("左 10% 顶 20% 宽 50% 高 50%");

			// Drag a wider rect and apply -> filename remains dashboard-crop.png (no -crop-crop stacking), intermediate
			// crop-1 cleaned
			const canvas2 = document.querySelector<HTMLCanvasElement>("[data-crop-canvas]")!;
			dragCropCanvas(canvas2, 0, 0, 160, 120);
			await act(async () => { document.querySelector<HTMLButtonElement>("[data-crop-confirm]")!.click(); });
			await vi.waitFor(() => expect(document.querySelector("[data-image-crop-dialog]")).toBeNull(), { timeout: 5000 });

			const afterCrop2 = readDraftAttachments(draftKey);
			expect(afterCrop2[0]!.url).toBe("/api/images/img-3.png");
			expect(afterCrop2[0]!.name).toBe("dashboard-crop.png");
			expect(lookupCropOrigin("/api/images/img-2.png")).toBeNull();
			expect(lookupCropOrigin("/api/images/img-3.png")?.originalUrl).toBe("/api/images/img-1.png");
			expect(uploadSeq).toBe(3);

			// Restore original -> lossless restore to /api/images/img-1.png with ZERO additional uploads
			await act(async () => { container.querySelector<HTMLElement>(`[data-composer-crop="${attId}"]`)!.click(); });
			await vi.waitFor(() => expect(document.querySelector("[data-crop-restore-original]")).not
				.toBeNull(), { timeout: 5000 });
			await act(async () => { document.querySelector<HTMLButtonElement>("[data-crop-restore-original]")!.click(); });
			await vi.waitFor(() => expect(document.querySelector("[data-image-crop-dialog]")).toBeNull(), { timeout: 5000 });

			expect(uploadSeq).toBe(3);
			const afterRestore = readDraftAttachments(draftKey);
			expect(afterRestore[0]!.url).toBe("/api/images/img-1.png");
			expect(afterRestore[0]!.name).toBe("dashboard.png");
			expect(lookupCropOrigin("/api/images/img-3.png")).toBeNull();

			// Verify cold reload hydration directly from localStorage for an unseen crop URL
			localStorage.setItem("leaf:draft-retry:crop-origin", JSON.stringify({
				"/api/images/reloaded-crop.webp": {
					originalUrl: "/api/images/reloaded-orig.png",
					originalName: "reloaded.png",
					originalMime: "image/png",
					cropRect: { x: 0.25, y: 0.25, w: 0.5, h: 0.5 },
				},
			}));
			const hydrated = lookupCropOrigin("/api/images/reloaded-crop.webp");
			expect(hydrated).toMatchObject({
				originalUrl: "/api/images/reloaded-orig.png",
				originalName: "reloaded.png",
				cropRect: { x: 0.25, y: 0.25, w: 0.5, h: 0.5 },
			});
		} finally {
			mocks.restore();
		}
	});

	it(
		"ChatComposer + ImageCropDialog '保留原图另存' keeps original intact, appends cropped copy, and " +
			"preserves shared original blob until last reference is removed",
		async () => {
		const mocks = installImageAndCanvasMocks();
		const draftKey = "leaf:draft:i5523-save-copy";
		writeDraftState(draftKey, { text: "", choices: [], quote: null });
		clearDraftAttachments(draftKey);

		let uploadSeq = 0;
		vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
			if (url.includes("/api/images")) {
				uploadSeq += 1;
				return jsonRes({ url: `/api/images/copy-${uploadSeq}.png` });
			}
			return jsonRes({ ok: true });
		});

		const store = new SyncStore();
		const getQueue = createRetryQueues<{ cmid: string }>("i5523-copy", () => null);
		function Harness() {
			const textareaRef = useRef<HTMLTextAreaElement>(null);
			const ctrl = useComposerSession(draftKey, textareaRef, getQueue(store));
			return <ChatComposer {...ctrl.composerProps} issueTag={null} onSend={() => {}} />;
		}

		try {
			act(() => root.render(<Harness />));
			const textarea = container.querySelector<HTMLTextAreaElement>("textarea")!;
			await act(async () => { dispatchPasteFiles(textarea, [new File([new Uint8Array([1, 2])],
				"diagram.png", { type: "image/png" })]); });
			await flush();

			const origAtt = readDraftAttachments(draftKey)[0]!;
			const origBlob = resolveLocalBlobUrl(origAtt.url);
			expect(origBlob).toMatch(/^blob:/);

			// Open crop dialog -> select region -> click 保留原图另存
			await act(async () => { container.querySelector<HTMLElement>(`[data-composer-crop="${origAtt.id}"]`)!.click(); });
			await vi.waitFor(() => expect(document.querySelector("[data-crop-canvas]")).not.toBeNull(), { timeout: 5000 });
			dragCropCanvas(document.querySelector<HTMLCanvasElement>("[data-crop-canvas]")!, 20, 15, 140, 105);
			await act(async () => { document.querySelector<HTMLButtonElement>("[data-crop-save-copy]")!.click(); });
			await vi.waitFor(() => expect(document.querySelector("[data-image-crop-dialog]")).toBeNull(), { timeout: 5000 });

			const both = readDraftAttachments(draftKey);
			expect(both).toHaveLength(2);
			expect(both[0]!.url).toBe("/api/images/copy-1.png");
			expect(both[0]!.name).toBe("diagram.png");
			expect(both[1]!.url).toBe("/api/images/copy-2.png");
			expect(both[1]!.name).toBe("diagram-crop.png");
			expect(lookupCropOrigin("/api/images/copy-2.png")?.originalUrl).toBe("/api/images/copy-1.png");

			// Remove original attachment -> original blob stays cached because copy-2 still references it as crop origin
			act(() => { container.querySelector<HTMLButtonElement>(`[aria-label="移除附件 diagram.png"]`)!.click(); });
			await flush();
			expect(readDraftAttachments(draftKey)).toHaveLength(1);
			expect(resolveLocalBlobUrl("/api/images/copy-1.png")).toBe(origBlob);

			// Remove the cropped copy -> now the last reference is gone and original blob is evicted
			act(() => { container.querySelector<HTMLButtonElement>(`[aria-label="移除附件 diagram-crop.png"]`)!.click(); });
			await flush();
			expect(readDraftAttachments(draftKey)).toHaveLength(0);
			expect(resolveLocalBlobUrl("/api/images/copy-1.png")).toBe("/api/images/copy-1.png");
		} finally {
			mocks.restore();
		}
	});

	it("QuickDispatchModal supports click-to-crop, lossless restore-original, and save-as-copy on pasted images",
		async () => {
		const mocks = installImageAndCanvasMocks();
		try {
			const store = new SyncStore();
			store.hydrate(makeBootstrap({
				actors: [{ id: "agent1", name: "Master", kind: "root", status: "idle", updatedAt: Date.now() }],
				openIssues: [makeIssue({ id: "I5523", title: "快速派发裁图" })],
			}));
			let imgSeq = 0;
			const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
				const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
				if (url.endsWith("/api/images")) {
					imgSeq += 1;
					return jsonRes({ url: `/api/images/qd-crop-${imgSeq}.png` });
				}
				return jsonRes({ ok: true, seq: 33 });
			}) as unknown as typeof fetch;

			act(() => root.render(
				<QuickDispatchModal activeIssueId="I5523" store={store} fetchImpl={fetchImpl} listenHostEvents={false}
					externalRequest={{ seq: 1 }} />,
			));
			await flush();

			const input = document.querySelector<HTMLTextAreaElement>("[data-quick-dispatch-input]")!;
			act(() => { dispatchPasteFiles(input, [new File([new Uint8Array([1, 2, 3])], "clip.png", {
				type: "image/png" })]); });
			await flush();

			// 1. Open crop dialog from QuickDispatch thumbnail & apply crop
			const cropBtn1 = document.querySelector<HTMLButtonElement>("[data-quick-dispatch-crop]")!;
			await act(async () => cropBtn1.click());
			await vi.waitFor(() => expect(document.querySelector("[data-crop-canvas]")).not.toBeNull(), { timeout: 5000 });
			dragCropCanvas(document.querySelector<HTMLCanvasElement>("[data-crop-canvas]")!, 20, 15, 120, 90);
			await act(async () => document.querySelector<HTMLButtonElement>("[data-crop-confirm]")!.click());
			await vi.waitFor(() => expect(document.querySelector("[data-image-crop-dialog]")).toBeNull(), { timeout: 5000 });

			expect(imgSeq).toBe(2);
			expect(document.querySelector("[data-quick-dispatch-attachments]")?.textContent).toContain("clip-crop.png");

			// 2. Re-open crop dialog -> click 恢复原图 -> zero extra upload, original clip.png restored
			await act(async () => document.querySelector<HTMLButtonElement>("[data-quick-dispatch-crop]")!.click());
			await vi.waitFor(() => expect(document.querySelector("[data-crop-restore-original]")).not
				.toBeNull(), { timeout: 5000 });
			await act(async () => document.querySelector<HTMLButtonElement>("[data-crop-restore-original]")!.click());
			await vi.waitFor(() => expect(document.querySelector("[data-image-crop-dialog]")).toBeNull(), { timeout: 5000 });

			expect(imgSeq).toBe(2);
			expect(document.querySelector("[data-quick-dispatch-attachments]")?.textContent).toContain("clip.png");
			expect(document.querySelector("[data-quick-dispatch-attachments]")?.textContent).not.toContain("clip-crop.png");

			// 3. Open crop dialog again -> click 保留原图另存 -> 2 attachments present (original + cropped copy)
			await act(async () => document.querySelector<HTMLButtonElement>("[data-quick-dispatch-crop]")!.click());
			await vi.waitFor(() => expect(document.querySelector("[data-crop-canvas]")).not.toBeNull(), { timeout: 5000 });
			dragCropCanvas(document.querySelector<HTMLCanvasElement>("[data-crop-canvas]")!, 40, 30, 160, 120);
			await act(async () => document.querySelector<HTMLButtonElement>("[data-crop-save-copy]")!.click());
			await vi.waitFor(() => expect(document.querySelector("[data-image-crop-dialog]")).toBeNull(), { timeout: 5000 });

			expect(imgSeq).toBe(3);
			expect(document.querySelectorAll("[data-quick-dispatch-attachment]")).toHaveLength(2);
			const text = document.querySelector("[data-quick-dispatch-attachments]")?.textContent ?? "";
			expect(text).toContain("clip.png");
			expect(text).toContain("clip-crop.png");
		} finally {
			mocks.restore();
		}
	});

	it("ImageCropDialog gracefully falls back to the current cropped image when the original image fails to load",
		async () => {
		const failUrls = new Set(["/api/images/gone-orig.png"]);
		const mocks = installImageAndCanvasMocks({ failUrls });
		try {
			registerLocalBlob("/api/images/still-here-crop.webp", "blob:http://localhost/fallback-crop");
			recordCropOrigin("/api/images/still-here-crop.webp", {
				originalUrl: "/api/images/gone-orig.png",
				originalName: "gone.png",
				originalMime: "image/png",
				cropRect: { x: 0.1, y: 0.1, w: 0.5, h: 0.5 },
			}, { localBlobUrl: "blob:http://localhost/fallback-crop" });

			const confirmed: File[] = [];
			await act(async () => {
				root.render(
					<ImageCropDialog
						open
						src="blob:http://localhost/fallback-crop"
						name="gone-crop.webp"
						mime="image/png"
						onClose={() => {}}
						onConfirm={(f) => { confirmed.push(f); }}
					/>,
				);
			});
			await flush();
			expect(document.querySelector("[data-crop-canvas]")).not.toBeNull();

			expect(mocks.loadedSrcs).toEqual(["/api/images/gone-orig.png", "blob:http://localhost/fallback-crop"]);
			expect(document.querySelector('[data-crop-original-hint="fallback"]')).not.toBeNull();
			expect(document.querySelector("[data-crop-restore-original]")).toBeNull();
			// In fallback mode the original cropRect is NOT erroneously applied to the already-cropped image
			expect(document.querySelector<HTMLButtonElement>("[data-crop-confirm]")!.disabled).toBe(true);

			dragCropCanvas(document.querySelector<HTMLCanvasElement>("[data-crop-canvas]")!, 10, 10, 110, 85);
			await act(async () => document.querySelector<HTMLButtonElement>("[data-crop-confirm]")!.click());
			await flush();
			expect(confirmed).toHaveLength(1);
			expect(confirmed[0]!.name).toBe("gone-crop-crop.webp");
		} finally {
			mocks.restore();
		}
	});
});
