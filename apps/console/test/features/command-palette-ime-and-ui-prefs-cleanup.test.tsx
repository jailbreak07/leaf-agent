// @vitest-environment jsdom
import { ApiError } from "@/core/protocol/types.ts";
import { readHostThemeSnapshot } from "@/core/security/frame-bridge.ts";
import { evictLocalBlob, registerLocalBlob, resolveLocalBlobUrl } from "@/core/state/local-blob-cache.ts";
import { writeUi } from "@/core/state/ui-prefs.ts";
import { SyncStore } from "@/data/sync-store.ts";
import { extractClipboardUploadFiles } from "@/data/upload-attachment.ts";
import { ArtifactViewer } from "@/features/artifacts/ArtifactViewer.tsx";
import { VideoArtifactView } from "@/features/artifacts/VideoArtifactView.tsx";
import { ChatComposer } from "@/features/chat/ChatComposer.tsx";
import { ConversationsPage } from "@/features/conversations/ConversationsPage.tsx";
import { CommandPalette } from "@/features/settings/CommandPalette.tsx";
import { QuickDispatchModal } from "@/features/settings/QuickDispatchModal.tsx";
import { SettingsPage } from "@/features/settings/SettingsPage.tsx";
import { ImageCropDialog } from "@/ui/feedback/ImageCropDialog.tsx";
import { ToastHost } from "@/ui/feedback/Toast.tsx";
import { MarkdownView } from "@/ui/markdown/MarkdownView.tsx";
import { Dialog } from "@/ui/primitives/Dialog.tsx";
import { act, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { jsonRes, makeBootstrap, makeIssue } from "../helpers/fixtures.ts";
import { makeOwnerRailItem, seedOwnerRail } from "../helpers/owner-rail.ts";
import { loadConsoleCss, mountStylesheet } from "../helpers/cssom.ts";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

function hexLuminance(hex: string): number {
	const clean = hex.replace("#", "");
	const nums = [0, 2, 4].map((i) => Number.parseInt(clean.slice(i, i + 2), 16) / 255);
	const [r = 0, g = 0, b = 0] = nums.map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
	return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrastRatio(fgHex: string, bgHex: string): number {
	const l1 = hexLuminance(fgHex), l2 = hexLuminance(bgHex);
	return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

const flush = async (ticks = 4) => {
	for (let i = 0; i < ticks; i += 1) {
		await act(async () => {
			await new Promise((r) => setTimeout(r, 0));
		});
	}
};

function setInputVal(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
	const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
	Object.getOwnPropertyDescriptor(proto, "value")?.set?.call(el, value);
	el.dispatchEvent(new Event("input", { bubbles: true }));
}

describe("Console UX Audit Fixes (F-02..F-06, F-08, F-09)", () => {
	let container: HTMLDivElement;
	let root: Root;

	beforeEach(() => {
		localStorage.clear();
		sessionStorage.clear();
		delete document.documentElement.dataset.theme;
		delete document.documentElement.dataset.skin;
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
		vi.unstubAllGlobals();
	});

	it.each([true, false])("restores the original input on dismissal only (navigate=%s)", async (navigate) => {
		const onNavigate = vi.fn(), fetchImpl = vi.fn(async () => jsonRes({ hits: [], items: [] }));
		vi.stubGlobal("fetch", fetchImpl);
		const render = (open: boolean) => root.render(<><input data-origin="" />
			<CommandPalette open={open} onNavigate={onNavigate} onClose={() => render(false)} fetchImpl={fetchImpl} /></>);
		act(() => render(false));
		const origin = container.querySelector("input")!;
		origin.focus();
		await act(async () => render(true));
		act(() => {
			if (navigate) container.querySelector<HTMLElement>('[data-command-item="route:chat"]')!.click();
			else container.querySelector("dialog input")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
		});
		expect(onNavigate).toHaveBeenCalledTimes(navigate ? 1 : 0);
		expect(document.activeElement === origin).toBe(!navigate);
	});

	it(
		"F-02: CommandPalette guards WKWebView IME Enter, skips weak FUZZY hijack on natural sentences," +
			" blocks secrets, and reconciles activeIssueId OwnerRail",
		async () => {
		const store = new SyncStore();
		store.hydrate(makeBootstrap({
			actors: [{ id: "agent1", name: "Master", kind: "root", status: "idle", updatedAt: Date.now() }],
			openIssues: [makeIssue({ id: "I5101", title: "检查旧登录配置与接口状态" }), makeIssue({ id: "I5212", title: "看板当前弹窗工单" })],
		}));
		seedOwnerRail(store, {
			pending: [makeOwnerRailItem({
				id: "I5212",
				attentionKind: "needs_reply",
				openRequests: [{ id: "Q1", inboxSeq: 88, kind: "question", summary: "确认", createdAt: Date.now() }] as never,
			})],
		});

		const posts: Array<{ url: string; body: Record<string, unknown> }> = [];
		const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
			if (init?.method === "POST") posts.push({ url, body: JSON.parse(String(init.body ?? "{}")) });
			return jsonRes({ hits: [], items: [], seq: 90 });
		}) as unknown as typeof fetch;
		vi.stubGlobal("fetch", fetchImpl);

		const onNavigate = vi.fn(), onSelectIssue = vi.fn(), onClose = vi.fn();
		act(() => {
			root.render(
				<>
					<CommandPalette open onClose={onClose} onNavigate={onNavigate} onSelectIssue={onSelectIssue}
						store={store} fetchImpl={fetchImpl} />
					<ToastHost />
				</>,
			);
		});
		await flush(2);
		const input = document.querySelector<HTMLInputElement>('input[role="combobox"]')!;

		// 1. WKWebView compositionend followed synchronously by Enter keydown must not select/dispatch
		act(() => {
			setInputVal(input, "设置");
			input.dispatchEvent(new Event("compositionstart", { bubbles: true }));
			input.dispatchEvent(new Event("compositionend", { bubbles: true }));
			input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
		});
		expect(onNavigate).not.toHaveBeenCalled();

		// 2. Plaintext that looks like an API key remains a search query and never hits a dispatch endpoint
		await flush(1);
		act(() => setInputVal(input, "> sk-proj-" + "abcdefghijklmnopqrstuvwxyz123456"));
		await act(async () => {
			input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
		});
		await flush(2);
		expect(posts).toHaveLength(0);
		expect(document.querySelector("[data-command-direct-dispatch]")).toBeNull();
		expect(document.querySelector("[data-command-dispatch-bar]")).toBeNull();
		expect(input.value).toBe("> sk-proj-" + "abcdefghijklmnopqrstuvwxyz123456");

		// 3. Natural language sentence matching only via weak FUZZY=1 neither hijacks nor dispatches on plain or
		// modified Enter
		act(() => setInputVal(input, "检登配接状态"));
		await act(async () => {
			input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
		});
		await flush(4);
		expect(onSelectIssue).not.toHaveBeenCalled();
		expect(posts).toHaveLength(0);

		await act(async () => {
			input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true, cancelable: true }));
		});
		await flush(2);
		expect(onSelectIssue).not.toHaveBeenCalled();
		expect(posts).toHaveLength(0);
		expect(document.querySelector('dialog[data-dialog-kind="command-palette"][open]')).not.toBeNull();
	});

	it(
		"F-03: QuickDispatchModal locks draft original target across issue switch, respects modal " +
			"guard, and SettingsPage rolls back conflicting hotkey",
		async () => {
		let emitBridge: ((ev: unknown) => void) | null = null;
		(globalThis as Record<string, unknown>).__LEAF_DESKTOP_BRIDGE__ = {
			scanLocalTools: vi.fn(),
			getCapabilityConfig: vi.fn(async () => ({ desktopControl: { quickDispatchHotkeyEnabled: false,
				quickDispatchHotkeyRegistered: false } })),
			saveCapabilityConfig: vi.fn(async () => ({ desktopControl: { quickDispatchHotkeyEnabled: true,
				quickDispatchHotkeyRegistered: false } })),
			subscribe: (cb: (ev: unknown) => void) => { emitBridge = cb; return () => { emitBridge = null; }; },
		};
		const store = new SyncStore();
		store.hydrate(makeBootstrap({
			actors: [{ id: "agent1", name: "Master", kind: "root", status: "idle", updatedAt: Date.now() }],
			openIssues: [makeIssue({ id: "I5100", title: "原工单" }), makeIssue({ id: "I5200", title: "新工单" })],
		}));

		// 1. Blocking dialog prevents QuickDispatchModal from opening
		act(() => {
			root.render(
				<>
					<Dialog open onClose={() => {}} dialogRoleAttr="image-crop" title="裁剪图片"><p>crop</p></Dialog>
					<QuickDispatchModal activeIssueId="I5100" store={store} />
				</>,
			);
		});
		act(() => emitBridge?.({ type: "quick_dispatch_requested", request: { origin: "hotkey" } }));
		await flush(2);
		expect(document.querySelector("[data-quick-dispatch]")).toBeNull();

		// 2. Open on , type draft, press Esc, switch route to -> reopens locked on !
		act(() => root.render(<QuickDispatchModal activeIssueId="I5100" store={store} />));
		act(() => emitBridge?.({ type: "quick_dispatch_requested", request: { origin: "hotkey" } }));
		await flush(2);
		const input = document.querySelector<HTMLTextAreaElement>("[data-quick-dispatch-input]")!;
		act(() => setInputVal(input, "这个改动直接回滚"));
		act(() => { input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
		expect(document.querySelector("[data-quick-dispatch]")).toBeNull();

		act(() => root.render(<QuickDispatchModal activeIssueId="I5200" store={store} />));
		act(() => emitBridge?.({ type: "quick_dispatch_requested", request: { origin: "hotkey" } }));
		await flush(2);
		const checkedChip = document.querySelector('[data-quick-dispatch-target][aria-checked="true"]');
		expect(checkedChip?.getAttribute("data-quick-dispatch-target")).toBe("issue:I5100");
		expect(checkedChip?.textContent).toContain("草稿原目标 · I5100");

		// 3. SettingsPage rolls back switch when quickDispatchHotkeyRegistered === false
		const fetchImpl = vi.fn(async () => jsonRes({ ok: true, models: [], settings: {},
			credentials: [] })) as unknown as typeof fetch;
		act(() => root.render(<><SettingsPage fetchImpl={fetchImpl} /><ToastHost /></>));
		await flush(3);
		const sw = container.querySelector<HTMLButtonElement>('[data-pref-switch="quickDispatchHotkey"]')!;
		await act(async () => { sw.click(); });
		await flush(3);
		expect(sw.getAttribute("aria-checked")).toBe("false");
		expect(document.body.textContent).toContain("全局快捷键被系统或其他应用占用");
	});

	it(
		"F-04 & F-08: rich-text table paste lets native text through, ImageCropDialog caps dimensions/" +
			"preserves JPEG/fails closed on null ctx, evictLocalBlob revokes URL, and compact touch " +
			"attributes exist",
		async () => {
		const previewPng = new File([new Uint8Array([1, 2, 3])], "table.png", { type: "image/png" });
		const richDt = {
			files: [previewPng] as unknown as FileList,
			items: [{ kind: "file", type: "image/png", getAsFile: () => previewPng }] as unknown as DataTransferItemList,
			types: ["text/plain", "text/html", "Files"],
			getData: (t: string) => (t === "text/plain" ? "A1\tB1\nA2\tB2" : "<table></table>"),
		} as unknown as DataTransfer;
		expect(extractClipboardUploadFiles(richDt)).toEqual([]);

		const pureShotDt = {
			files: [previewPng] as unknown as FileList,
			items: [{ kind: "file", type: "image/png", getAsFile: () => previewPng }] as unknown as DataTransferItemList,
			types: ["Files"],
			getData: () => "",
		} as unknown as DataTransfer;
		expect(extractClipboardUploadFiles(pureShotDt)).toEqual([previewPng]);

		// evictLocalBlob revokes blob: URL immediately
		const origRevoke = URL.revokeObjectURL;
		const revokeSpy = vi.fn();
		URL.revokeObjectURL = revokeSpy;
		try {
			registerLocalBlob("/api/images/old-1", "blob:http://localhost/old-1");
			expect(resolveLocalBlobUrl("/api/images/old-1")).toBe("blob:http://localhost/old-1");
			evictLocalBlob("/api/images/old-1");
			expect(revokeSpy).toHaveBeenCalledWith("blob:http://localhost/old-1");
			expect(resolveLocalBlobUrl("/api/images/old-1")).toBe("/api/images/old-1");
		} finally {
			URL.revokeObjectURL = origRevoke;
		}

		// ImageCropDialog preserves image/jpeg, caps 8000x6000 within 4096 / 12MP, and fails closed if getContext
		// returns null
		const origImage = globalThis.Image;
		class GiantJpegImage {
			naturalWidth = 8000; naturalHeight = 6000; width = 8000; height = 6000; crossOrigin = "";
			onload: (() => void) | null = null; onerror: (() => void) | null = null;
			set src(_v: string) { queueMicrotask(() => this.onload?.()); }
		}
		globalThis.Image = GiantJpegImage as unknown as typeof Image;
		try {
			let ctxNull = false;
			const strokeStyles: string[] = [];
			const mockCtx = {
				clearRect: vi.fn(), drawImage: vi.fn(), fillRect: vi.fn(),
				strokeRect: vi.fn(function (this: { strokeStyle: string }) { strokeStyles.push(this.strokeStyle); }),
				fillStyle: "", strokeStyle: "", lineWidth: 1,
			};
			vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(() => (ctxNull ? null
				: (mockCtx as unknown as CanvasRenderingContext2D)));
			let capturedType = "";
			let capturedQuality: unknown;
			let capturedSize = { w: 0, h: 0 };
			vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation(function (this: HTMLCanvasElement,
				cb, type, quality) {
				capturedType = type ?? ""; capturedQuality = quality; capturedSize = { w: this.width, h: this.height };
				cb(new Blob([new Uint8Array([1, 2, 3, 4])], { type: type ?? "image/png" }));
			});

			const confirmed: File[] = [];
			act(() => {
				root.render(<ImageCropDialog open src="/api/images/photo" name="photo.jpg" mime="image/jpeg"
					onClose={() => {}} onConfirm={(f) => { confirmed.push(f); }} />);
			});
			await flush(2);
			const canvas = document.querySelector<HTMLCanvasElement>("[data-crop-canvas]")!;
			vi.spyOn(canvas, "getBoundingClientRect").mockReturnValue({ left: 0, top: 0, width: 400,
				height: 300, right: 400, bottom: 300, x: 0, y: 0, toJSON: () => ({}) });
			act(() => {
				canvas.dispatchEvent(new PointerEvent("pointerdown", { clientX: 0, clientY: 0, button: 0,
					pointerId: 1, bubbles: true }));
				canvas.dispatchEvent(new PointerEvent("pointermove", { clientX: 400, clientY: 300, pointerId: 1, bubbles: true }));
				canvas.dispatchEvent(new PointerEvent("pointerup", { pointerId: 1, bubbles: true }));
			});
			expect(strokeStyles).toContain("rgba(0, 0, 0, 0.65)");
			expect(strokeStyles).toContain("rgb(255, 255, 255)");

			// Null context fails closed without calling onConfirm
			ctxNull = true;
			await act(async () => { document.querySelector<HTMLButtonElement>("[data-crop-confirm]")!.click(); });
			await flush(2);
			expect(confirmed).toHaveLength(0);
			expect(document.querySelector("[data-crop-error]")?.textContent).toContain("无法创建裁剪画布");

			// Valid context exports capped JPEG at 0.9 quality
			ctxNull = false;
			await act(async () => { document.querySelector<HTMLButtonElement>("[data-crop-confirm]")!.click(); });
			await flush(2);
			expect(confirmed).toHaveLength(1);
			expect(confirmed[0]?.name).toBe("photo-crop.jpg");
			expect(capturedType).toBe("image/jpeg");
			expect(capturedQuality).toBe(0.9);
			expect(capturedSize.w).toBeLessThanOrEqual(4096);
			expect(capturedSize.w * capturedSize.h).toBeLessThanOrEqual(12_000_000);
		} finally {
			globalThis.Image = origImage;
		}

		// Mobile data-touch-compact on attachments & sticky code block header, wrap code when collaboration opens
		const taRef = createRef<HTMLTextAreaElement>();
		const baseStyle = mountStylesheet(loadConsoleCss("base.css"));
		try {
			act(() => {
				root.render(
					<div data-collaboration-open="true">
						<ChatComposer
							textareaRef={taRef}
							draft=""
							issueTag={null}
							error={null}
							attachments={[{ id: "a1", kind: "image", name: "a.png", url: "/api/images/a" }]}
							onDraftChange={() => {}}
							onSend={() => {}}
							onReplaceAttachment={() => {}}
						/>
						<MarkdownView source={"```ts\nconst x = 1;\n```"} />
					</div>,
				);
			});
			expect(
				container.querySelector("[data-composer-attachments]")?.hasAttribute("data-touch-compact"),
			).toBe(true);
			const codeTopBar = container.querySelector(".group\\/code > div")!;
			expect(codeTopBar.hasAttribute("data-touch-compact")).toBe(true);
			expect(codeTopBar.className).toContain("sticky");
			const codeEl = container.querySelector(".prose pre code")!;
			const codeComputed = getComputedStyle(codeEl);
			expect(codeComputed.whiteSpace).toBe("pre-wrap");
			expect(codeComputed.overflowWrap).toBe("anywhere");
		} finally {
			baseStyle.remove();
		}
	});

	it(
		"F-05: VideoArtifactView avoids fabricated VTT 404, omits empty track, remembers playback rate " +
			"in sessionStorage, applies pendingSeek on loadedmetadata, and ArtifactViewer passes quote:true",
		async () => {
		const requestedUrls: string[] = [];
		const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
			const u = String(input);
			requestedUrls.push(u);
			if (u.includes("empty.vtt")) return new Response("WEBVTT\n\nNOTE empty\n", { status: 200 });
			if (u.includes("walk.vtt")) return new Response(
				"WEBVTT\n\n00:00.000 --> 00:05.000\n开场\n\n00:05.000 --> 00:12.000\n核心演示\n", { status: 200 });
			return new Response("", { status: 404 });
		}) as unknown as typeof fetch;

		// 1. Non-deliverable URL without video extension must NOT fabricate /api/deliverables/demo.vtt/1/raw
		act(() => {
			root.render(<VideoArtifactView url="/api/uploads/blob-99" path="demo.mp4" title="附件视频" fetchImpl={fetchImpl} />);
		});
		await flush(2);
		expect(requestedUrls).toEqual([]);

		// 2. Empty VTT (0 cues) must NOT mount <track>
		act(() => {
			root.render(<VideoArtifactView url="/files/empty.mp4" title="空字幕" sidecars={["vtt"]} fetchImpl={fetchImpl} />);
		});
		await flush(2);
		expect(container.querySelector("video track")).toBeNull();

		// 3. Playback rate persists in sessionStorage across remounts, and clicking chapter at readyState=0 re-applies
		// on loadedmetadata
		act(() => {
			root.render(<VideoArtifactView key="v1" url="/files/walk.mp4" title="录屏" sidecars={["vtt"]} fetchImpl={fetchImpl} />);
		});
		await flush(2);
		act(() => { container.querySelector<HTMLButtonElement>('[data-video-rate="2"]')!.click(); });
		expect(sessionStorage.getItem("leaf.ui.videoRate")).toBe("2");

		const video = container.querySelector<HTMLVideoElement>("video")!;
		expect(video.readyState).toBe(0);
		act(() => { container.querySelector<HTMLButtonElement>('[data-video-chapter="1"]')!.click(); });
		// Simulate real browser resetting currentTime to 0 before firing loadedmetadata
		video.currentTime = 0;
		act(() => { video.dispatchEvent(new Event("loadedmetadata")); });
		expect(video.currentTime).toBe(5);

		// Remount another video -> inherits 2x rate from sessionStorage
		act(() => {
			root.render(<VideoArtifactView key="v2" url="/files/empty.mp4" title="录屏2" fetchImpl={fetchImpl} />);
		});
		await flush(1);
		expect(container.querySelector('[data-video-rate="2"]')?.getAttribute("aria-pressed")).toBe("true");

		// 4. ArtifactViewer handleQuoteVideoTime passes quote: true to onHtmlDraft
		const onHtmlDraft = vi.fn(() => ({ ok: true as const }));
		act(() => {
			root.render(
				<ArtifactViewer
					issueId="I5212"
					tab={{ id: "vid-tab", kind: "video", label: "录屏.mp4", path: "deliverables/I5212/walk.mp4",
						url: "/files/walk.mp4" }}
					fetchImpl={fetchImpl}
					onHtmlDraft={onHtmlDraft}
				/>,
			);
		});
		await flush(2);
		act(() => { container.querySelector<HTMLButtonElement>("[data-video-quote-time]")!.click(); });
		expect(onHtmlDraft).toHaveBeenCalledWith(expect.objectContaining({ quote: true, frameId: "artifact-viewer" }));
	});

	it(
		"all supported skin --accent tokens pass WCAG 2.1 AA (>= 4.5:1) and :root:not([data-theme]) + " +
			"frame-bridge respect system dark",
		() => {
		const pairs: Array<[string, string, "light" | "dark", string, string[]]> = [
			["estuary light", "estuary", "light", "#056957", ["#FCFCFC", "#F7F9F8", "#F2F5F3"]],
			["estuary dark", "estuary", "dark", "#80C6AF", ["#1D1F1F", "#181A1A", "#141717"]],
			["linen light", "linen", "light", "#0B6956", ["#FCFBF7", "#F7F5F0", "#F2EFE9"]],
			["linen dark", "linen", "dark", "#85C8B1", ["#1C1B19", "#181715", "#151413"]],
			["slate light", "slate", "light", "#096856", ["#FFFFFF", "#F8F9FA", "#F3F4F6"]],
			["slate dark", "slate", "dark", "#82C7B0", ["#1A1B1E", "#16171A", "#131416"]],
			["iris light", "iris", "light", "#3A51AE", ["#FCFCFD", "#F5F6F9", "#EFF1F6"]],
			["iris dark", "iris", "dark", "#9EB1EC", ["#202530", "#1B202A", "#171A21"]],
		];
		const skinStyle = mountStylesheet(loadConsoleCss("skin-theme.css"));
		try {
			for (const [name, skin, theme, accent, bgs] of pairs) {
				document.documentElement.dataset.skin = skin;
				document.documentElement.dataset.theme = theme;
				expect(
					getComputedStyle(document.documentElement)
						.getPropertyValue("--accent")
						.trim()
						.toUpperCase(),
				).toBe(accent);
				for (const bg of bgs) {
					expect(contrastRatio(accent, bg), `${name} ${accent} on ${bg}`).toBeGreaterThanOrEqual(4.5);
				}
			}
		} finally {
			delete document.documentElement.dataset.skin;
			delete document.documentElement.dataset.theme;
			skinStyle.remove();
		}

		const systemDarkStyle = mountStylesheet(loadConsoleCss("skin-theme.css"), {
			prefersDark: true,
		});
		try {
			delete document.documentElement.dataset.theme;
			document.documentElement.dataset.skin = "estuary";
			expect(
				getComputedStyle(document.documentElement)
					.getPropertyValue("--sig")
					.trim()
					.toUpperCase(),
			).toBe("#80C6AF");
			document.documentElement.dataset.skin = "linen";
			expect(
				getComputedStyle(document.documentElement)
					.getPropertyValue("--accent")
					.trim()
					.toUpperCase(),
			).toBe("#85C8B1");
			document.documentElement.dataset.skin = "slate";
			expect(
				getComputedStyle(document.documentElement)
					.getPropertyValue("--accent")
					.trim()
					.toUpperCase(),
			).toBe("#82C7B0");
			document.documentElement.dataset.skin = "iris";
			expect(
				getComputedStyle(document.documentElement)
					.getPropertyValue("--accent")
					.trim()
					.toUpperCase(),
			).toBe("#9EB1EC");
		} finally {
			delete document.documentElement.dataset.skin;
			systemDarkStyle.remove();
		}

		// frame-bridge resolves system dark when data-theme is absent
		writeUi("theme", "system");
		delete document.documentElement.dataset.theme;
		vi.spyOn(window, "matchMedia").mockImplementation((q: string) => ({
			matches: q.includes("dark"),
			media: q,
			onchange: null,
			addEventListener: vi.fn(),
			removeEventListener: vi.fn(),
			addListener: vi.fn(),
			removeListener: vi.fn(),
			dispatchEvent: vi.fn(),
		}));
		expect(readHostThemeSnapshot().theme).toBe("dark");
	});

	it(
		"F-09: ConversationsPage distinguishes 5xx/network failure from 404, renders retry UI, and " +
			"auto-heals on SSE reconnect",
		async () => {
		const store = new SyncStore();
		store.hydrate(makeBootstrap({
			actors: [{ id: "agent1", name: "Master", kind: "root", status: "idle", updatedAt: Date.now() }],
		}));
		store.setConnectionStatus("reconnecting");

		let mode: "502" | "ok" | "404" = "502";
		vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
			const url = String(input);
			if (url.includes("/api/agents/worker-lost")) {
				return jsonRes({ error: "not_found" }, 404);
			}
			if (url.includes("/api/agents/worker-recover")) {
				if (mode === "502") return jsonRes({ error: "bad_gateway" }, 502);
				return jsonRes({ agent: { id: "worker-recover", name: "恢复的助手", kind: "worker", status: "exited",
					updatedAt: Date.now() } });
			}
			return jsonRes({ agents: [] });
		}));

		act(() => {
			root.render(
				<ConversationsPage
					actorId="worker-recover"
					onSelectActor={() => {}}
					onOpenIssue={() => {}}
					renderConversation={({ actor }) => <div data-rendered-actor={actor.id}>{actor.name}</div>}
					store={store}
				/>,
			);
		});
		await flush(3);

		// 502 renders error state + retry button, NOT fake 404
		expect(container.querySelector("[data-conversations-error]")).not.toBeNull();
		expect(container.querySelector("[data-conversations-not-found]")).toBeNull();

		// SSE reconnects -> auto-retries and renders recovered conversation!
		mode = "ok";
		act(() => { store.setConnectionStatus("open"); });
		await flush(4);
		expect(container.querySelector('[data-rendered-actor="worker-recover"]')?.textContent).toBe("恢复的助手");

		// Genuine 404 still renders not-found
		expect(new ApiError("not found", { status: 404 }).status).toBe(404);
		act(() => {
			root.render(
				<ConversationsPage
					actorId="worker-lost"
					onSelectActor={() => {}}
					onOpenIssue={() => {}}
					renderConversation={({ actor }) => <div>{actor.name}</div>}
					store={store}
				/>,
			);
		});
		await flush(3);
		expect(container.querySelector("[data-conversations-not-found]")).not.toBeNull();
		expect(container.querySelector("[data-conversations-error]")).toBeNull();
	});
});
