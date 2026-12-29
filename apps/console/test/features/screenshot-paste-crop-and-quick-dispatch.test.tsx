// @vitest-environment jsdom
import { clearDraftAttachments, readDraftAttachments } from "@/core/state/draft-attachments.ts";
import { writeDraftState } from "@/core/state/drafts.ts";
import { resolveLocalBlobUrl } from "@/core/state/local-blob-cache.ts";
import { writeSendShortcut } from "@/core/state/platform.ts";
import { SyncStore } from "@/data/sync-store.ts";
import { ChatComposer } from "@/features/chat/ChatComposer.tsx";
import { createRetryQueues, useComposerSession } from "@/features/chat/chat-helpers.ts";
import { KanbanBoard } from "@/features/monitor/KanbanBoard.tsx";
import { CommandPalette } from "@/features/settings/CommandPalette.tsx";
import { QuickDispatchModal } from "@/features/settings/QuickDispatchModal.tsx";
import { SettingsPage } from "@/features/settings/SettingsPage.tsx";
import { ToastHost } from "@/ui/feedback/Toast.tsx";
import { act, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeBootstrap, makeIssue } from "../helpers/fixtures.ts";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const flush = async (ticks = 4) => {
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

describe(
	"Super Input (Part 2): screenshot paste everywhere, inline canvas crop, pure Cmd/Ctrl+K search & opt-in global hotkey",
	() => {
	let container: HTMLDivElement;
	let root: Root;

	beforeEach(() => {
		localStorage.clear();
		writeSendShortcut("enter");
		window.history.replaceState({}, "", "/");
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(() => {
		act(() => root.unmount());
		container.remove();
		delete (globalThis as Record<string, unknown>).__LEAF_DESKTOP_BRIDGE__;
		delete (globalThis as Record<string, unknown>).__TAURI__;
		vi.restoreAllMocks();
	});

	it(
		"P1-3 & P1-5: QuickDispatchModal defaults to current issue > actor > main, preserves draft/" +
			"attachments on Esc, and uploads pasted screenshots",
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
				{ id: "worker-1", name: "前端排障", kind: "worker", status: "running", issueId: "I5199", updatedAt: Date.now() },
			],
			openIssues: [makeIssue({ id: "I5199", title: "Super Input 交互减负" })],
		}));

		let resolveUpload!: (res: Response) => void;
		const calls: Array<{ url: string; method: string; body: unknown }> = [];
		const fetchImpl = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
			const method = init?.method ?? "GET";
			if (url.endsWith("/api/images")) {
				calls.push({ url, method, body: init?.body });
				return new Promise<Response>((r) => { resolveUpload = r; });
			}
			const parsed = init?.body && typeof init.body === "string" ? JSON.parse(init.body) : init?.body;
			calls.push({ url, method, body: parsed });
			return Promise.resolve(jsonRes({ ok: true, seq: 101 }));
		}) as unknown as typeof fetch;

		// 1. Default target aligns with activeIssueId ("issue:") on first open
		act(() => root.render(
			<>
				<QuickDispatchModal activeIssueId="I5199" activeActorId="worker-1" store={store} fetchImpl={fetchImpl} />
				<ToastHost />
			</>,
		));
		act(() => emitBridge?.({ type: "quick_dispatch_requested", request: { origin: "hotkey" } }));
		await flush(2);

		const selectedTarget = () => document.querySelector('[data-quick-dispatch-target][aria-checked="true"]')
			?.getAttribute("data-quick-dispatch-target");
		expect(selectedTarget()).toBe("issue:I5199");

		// 2. Paste screenshot into QuickDispatchModal -> blocks submit until upload finishes
		const input = document.querySelector<HTMLTextAreaElement>("[data-quick-dispatch-input]")!;
		const submitBtn = document.querySelector<HTMLButtonElement>("[data-quick-dispatch-submit]")!;
		act(() => setFieldValue(input, "请看报错截图"));
		const png = new File([new Uint8Array([137, 80, 78, 71])], "bug-shot.png", { type: "image/png" });
		act(() => {
			const ev = dispatchPasteFiles(input, [png]);
			expect(ev.defaultPrevented).toBe(true);
		});
		expect(document.querySelectorAll("[data-quick-dispatch-attachment]")).toHaveLength(1);
		expect(submitBtn.disabled).toBe(true);

		await act(async () => resolveUpload(jsonRes({ url: "/api/images/img-5199" })));
		await flush(2);
		expect(submitBtn.disabled).toBe(false);

		// 3. Accidental Escape closes modal WITHOUT wiping unsent draft or pasted attachment!
		act(() => { input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
		expect(document.querySelector("[data-quick-dispatch]")).toBeNull();

		// Reopen without prefill -> draft text & attachment are intact!
		act(() => emitBridge?.({ type: "quick_dispatch_requested", request: { origin: "hotkey" } }));
		await flush(2);
		const reopenedInput = document.querySelector<HTMLTextAreaElement>("[data-quick-dispatch-input]")!;
		expect(reopenedInput.value).toBe("请看报错截图");
		expect(document.querySelectorAll("[data-quick-dispatch-attachment]")).toHaveLength(1);
		expect(selectedTarget()).toBe("issue:I5199");

		// 4. Submit sends both markdown image reference and structured images array to /api/issues//say
		act(() => document.querySelector<HTMLButtonElement>("[data-quick-dispatch-submit]")!.click());
		await flush(3);
		expect(document.querySelector("[data-quick-dispatch]")).toBeNull();
		const sayCall = calls.find((c) => c.url.includes("/api/issues/I5199/say"));
		expect(sayCall).toBeDefined();
		expect(sayCall?.body).toMatchObject({
			images: ["/api/images/img-5199"],
			text: "请看报错截图\n\n![bug-shot.png](/api/images/img-5199)",
		});

		// 5. Reopen after successful delivery -> draft & attachments are now clean, and when activeIssueId is null it
		// defaults to activeActorId
		act(() => root.render(<QuickDispatchModal activeIssueId={null} activeActorId="worker-1"
			store={store} fetchImpl={fetchImpl} />));
		act(() => emitBridge?.({ type: "quick_dispatch_requested", request: { origin: "hotkey" } }));
		await flush(2);
		expect(document.querySelector<HTMLTextAreaElement>("[data-quick-dispatch-input]")?.value).toBe("");
		expect(document.querySelectorAll("[data-quick-dispatch-attachment]")).toHaveLength(0);
		expect(selectedTarget()).toBe("actor:worker-1");
	});

	it("P1-3: KanbanBoard New Issue description supports Cmd/Ctrl+V pasting screenshots at cursor position", async () => {
		const store = new SyncStore();
		store.hydrate(makeBootstrap({
			actors: [{ id: "agent1", name: "Master", kind: "root", status: "idle", updatedAt: Date.now() }],
		}));
		let resolveImg!: (r: Response) => void;
		const createdBodies: Array<Record<string, unknown>> = [];
		const fetchImpl = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
			if (url.endsWith("/api/images")) return new Promise<Response>((r) => { resolveImg = r; });
			if (url.endsWith("/api/issues") && init?.method === "POST") {
				createdBodies.push(JSON.parse(String(init.body)));
				return Promise.resolve(jsonRes({ issue: makeIssue({ id: "I6001", title: "粘图建单" }) }));
			}
			return Promise.resolve(jsonRes({ issues: [] }));
		}) as unknown as typeof fetch;

		act(() => root.render(<KanbanBoard store={store} fetchImpl={fetchImpl} />));
		await flush(2);

		act(() => container.querySelector<HTMLButtonElement>("[data-kanban-new-issue]")!.click());
		await flush(1);

		const titleInput = document.querySelector<HTMLInputElement>("[data-create-issue-title]")!;
		const bodyInput = document.querySelector<HTMLTextAreaElement>("[data-create-issue-body]")!;
		const saveBtn = document.querySelector<HTMLButtonElement>("[data-create-issue-save]")!;

		act(() => {
			setFieldValue(titleInput, "粘图建单");
			setFieldValue(bodyInput, "前缀 后缀");
			bodyInput.setSelectionRange(3, 3);
		});

		const shot = new File([new Uint8Array([1, 2, 3])], "panel.png", { type: "image/png" });
		act(() => { dispatchPasteFiles(bodyInput, [shot]); });
		expect(document.querySelector("[data-create-issue-uploading]")).not.toBeNull();
		expect(saveBtn.disabled).toBe(true);

		await act(async () => resolveImg(jsonRes({ url: "/api/images/kanban-shot" })));
		await flush(2);

		expect(document.querySelector("[data-create-issue-uploading]")).toBeNull();
		expect(bodyInput.value).toBe("前缀 \n![panel.png](/api/images/kanban-shot)\n后缀");
		expect(saveBtn.disabled).toBe(false);

		act(() => saveBtn.click());
		await flush(3);
		expect(createdBodies).toHaveLength(1);
		expect(createdBodies[0]?.body).toBe("前缀 \n![panel.png](/api/images/kanban-shot)\n后缀");
	});

	it(
		"P1-3: ChatComposer lazy-loads zero-dependency canvas ImageCropDialog on thumbnail click and " +
			"replaces the attachment in-place",
		async () => {
		const draftKey = "leaf.draft.crop-test";
		writeDraftState(draftKey, { text: "", choices: [], quote: null });
		clearDraftAttachments(draftKey);

		const origCreateObjectURL = URL.createObjectURL;
		const origRevokeObjectURL = URL.revokeObjectURL;
		let blobSeq = 0;
		URL.createObjectURL = vi.fn(() => `blob:http://localhost/mock-${++blobSeq}`);
		URL.revokeObjectURL = vi.fn();

		const origImage = globalThis.Image;
		class MockImage {
			naturalWidth = 400;
			naturalHeight = 300;
			width = 400;
			height = 300;
			crossOrigin = "";
			onload: (() => void) | null = null;
			onerror: (() => void) | null = null;
			private _src = "";
			get src() { return this._src; }
			set src(v: string) {
				this._src = v;
				queueMicrotask(() => this.onload?.());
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
		vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation((cb) => {
			cb(new Blob([new Uint8Array([9, 8, 7])], { type: "image/png" }));
		});

		let uploadCount = 0;
		vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
			if (url.includes("/api/images")) {
				uploadCount += 1;
				return jsonRes({ url: `/api/images/uploaded-${uploadCount}` });
			}
			return jsonRes({ ok: true });
		});

		const testStore = new SyncStore();
		const getQueue = createRetryQueues<{ cmid: string }>("crop-test", () => null);
		function Harness() {
			const textareaRef = useRef<HTMLTextAreaElement>(null);
			const ctrl = useComposerSession(draftKey, textareaRef, getQueue(testStore));
			return <ChatComposer {...ctrl.composerProps} issueTag={null} onSend={() => {}} />;
		}

		try {
			act(() => root.render(<Harness />));
			const textarea = container.querySelector<HTMLTextAreaElement>("textarea")!;
			const file1 = new File([new Uint8Array([1, 2])], "full-screen.png", { type: "image/png" });
			const file2 = new File([new Uint8Array([3, 4])], "notes.txt", { type: "text/plain" });

			// Upload 1 image + 1 file
			await act(async () => { dispatchPasteFiles(textarea, [file1]); });
			await flush(4);
			// Add second attachment to verify slot order preservation
			const origFetch = globalThis.fetch;
			(globalThis.fetch as ReturnType<typeof vi.fn>).mockImplementationOnce(async () => jsonRes({
				url: "/api/files/f-2", name: "notes.txt" }));
			await act(async () => { dispatchPasteFiles(textarea, [file2]); });
			await flush(4);
			void origFetch;

			const before = readDraftAttachments(draftKey);
			expect(before).toHaveLength(2);
			const firstId = before[0]!.id;
			expect(before[0]!.url).toBe("/api/images/uploaded-1");

			// Click image thumbnail to lazy-load ImageCropDialog
			const cropTrigger = container.querySelector<HTMLElement>(`[data-composer-crop="${firstId}"]`)!;
			expect(cropTrigger).not.toBeNull();
			await act(async () => { cropTrigger.click(); });
			await vi.waitFor(() => {
				expect(document.querySelector<HTMLCanvasElement>("[data-crop-canvas]")).not.toBeNull();
			}, { timeout: 5000 });

			const canvas = document.querySelector<HTMLCanvasElement>("[data-crop-canvas]")!;
			vi.spyOn(canvas, "getBoundingClientRect").mockReturnValue({
				left: 0, top: 0, width: 200, height: 150, right: 200, bottom: 150, x: 0, y: 0, toJSON: () => ({}),
			});

			const confirmBtn = document.querySelector<HTMLButtonElement>("[data-crop-confirm]")!;
			expect(confirmBtn.disabled).toBe(true);

			// Drag crop rectangle (20, 30) -> (120, 105) = 50% width x 50% height (200x150 natural crop)
			act(() => {
				canvas.dispatchEvent(new PointerEvent("pointerdown", { clientX: 20, clientY: 30, button: 0,
					pointerId: 1, bubbles: true }));
				canvas.dispatchEvent(new PointerEvent("pointermove", { clientX: 120, clientY: 105, pointerId: 1, bubbles: true }));
				canvas.dispatchEvent(new PointerEvent("pointerup", { clientX: 120, clientY: 105, pointerId: 1, bubbles: true }));
			});
			expect(confirmBtn.disabled).toBe(false);

			// Confirm crop -> uploads cropped PNG and replaces slot 0 in-place while keeping slot 1 intact!
			await act(async () => { confirmBtn.click(); });
			await vi.waitFor(() => {
				expect(document.querySelector("[data-image-crop-dialog]")).toBeNull();
			}, { timeout: 5000 });
			const after = readDraftAttachments(draftKey);
			expect(after).toHaveLength(2);
			expect(after[0]!.id).toBe(firstId);
			expect(after[0]!.url).toBe("/api/images/uploaded-2");
			expect(after[0]!.name).toBe("full-screen-crop.png");
			expect(after[1]!.url).toBe("/api/files/f-2");
			expect(resolveLocalBlobUrl("/api/images/uploaded-2")).toMatch(/^blob:/);
		} finally {
			globalThis.Image = origImage;
			URL.createObjectURL = origCreateObjectURL;
			URL.revokeObjectURL = origRevokeObjectURL;
		}
	});

	it("P1-5: CommandPalette keeps global search free of Quick Dispatch", async () => {
		const store = new SyncStore();
		store.hydrate(makeBootstrap({
			actors: [{ id: "agent1", name: "Master", kind: "root", status: "idle", updatedAt: Date.now() }],
			openIssues: [makeIssue({ id: "I5199", title: "Super Input 交互减负" })],
		}));
		const posts: Array<{ url: string; body: Record<string, unknown> }> = [];
		const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
			if (init?.method === "POST") posts.push({ url, body: JSON.parse(String(init.body ?? "{}")) });
			return jsonRes({ hits: [], items: [], seq: 55 });
		}) as unknown as typeof fetch;
		vi.spyOn(globalThis, "fetch").mockImplementation(fetchImpl);

		// Simulate user currently viewing issue
		window.history.replaceState({}, "", "/issue/I5199");
		const onClose = vi.fn();
		act(() => root.render(
			<>
				<CommandPalette open onClose={onClose} store={store} fetchImpl={fetchImpl} />
				<QuickDispatchModal activeIssueId="I5199" store={store} fetchImpl={fetchImpl} />
				<ToastHost />
			</>,
		));
		await flush(2);

		// Empty queries and explicit dispatch searches both stay in search.
		expect(document.querySelector('[data-command-item="action:quick-dispatch"]')).toBeNull();

		// 2. Arbitrary text never exposes a direct-dispatch footer or sends on Enter.
		const input = document.querySelector<HTMLInputElement>('input[role="combobox"]')!;
		act(() => setFieldValue(input, "> 帮我补个边界单测"));
		expect(document.querySelector("[data-command-direct-dispatch]")).toBeNull();
		expect(document.querySelector("[data-command-dispatch-bar]")).toBeNull();
		await act(async () => {
			input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
		});
		await flush(2);
		expect(posts).toHaveLength(0);
		expect(onClose).not.toHaveBeenCalled();

		act(() => setFieldValue(input, "quick dispatch"));
		await flush(2);
		expect(document.querySelector('[data-command-item="action:quick-dispatch"]')).toBeNull();
		expect(document.querySelector("[data-quick-dispatch-input]")).toBeNull();
	});

	it(
		"P1-5: SettingsPage renders opt-in desktop global quick-dispatch hotkey (Cmd/Ctrl+Alt+Space, " +
			"default off) and persists via native bridge",
		async () => {
		let savedEnabled = false;
		const saveCapabilityConfig = vi.fn(async (patch: { desktopControl?: { quickDispatchHotkeyEnabled?: boolean } }) => {
			if (typeof patch.desktopControl?.quickDispatchHotkeyEnabled === "boolean") {
				savedEnabled = patch.desktopControl.quickDispatchHotkeyEnabled;
			}
			return {
				desktopControl: {
					mouseTakeoverThresholdPx: 80,
					panicHotkey: "Ctrl+Shift+Escape",
					quickDispatchHotkeyEnabled: savedEnabled,
				},
			};
		});
		(globalThis as Record<string, unknown>).__LEAF_DESKTOP_BRIDGE__ = {
			scanLocalTools: vi.fn(),
			getCapabilityConfig: vi.fn(async () => ({
				desktopControl: {
					mouseTakeoverThresholdPx: 80,
					panicHotkey: "Ctrl+Shift+Escape",
					quickDispatchHotkeyEnabled: savedEnabled,
				},
			})),
			saveCapabilityConfig,
			subscribe: () => () => {},
		};
		const fetchImpl = vi.fn(async () => jsonRes({ ok: true, models: [], settings: {},
			credentials: [] })) as unknown as typeof fetch;

		act(() => root.render(<SettingsPage fetchImpl={fetchImpl} />));
		await flush(4);

		const row = container.querySelector("[data-quick-dispatch-hotkey-row]");
		expect(row).not.toBeNull();
		expect(row?.textContent).toMatch(/Space 全局快速派发/);
		expect(row?.textContent).not.toContain("Shift+L");

		const toggle = container.querySelector<HTMLButtonElement>('[data-pref-switch="quickDispatchHotkey"]')!;
		expect(toggle.getAttribute("aria-checked")).toBe("false");

		await act(async () => { toggle.click(); });
		await flush(3);
		expect(saveCapabilityConfig).toHaveBeenCalledWith({
			desktopControl: { quickDispatchHotkeyEnabled: true },
		});
		expect(toggle.getAttribute("aria-checked")).toBe("true");
	});
});
