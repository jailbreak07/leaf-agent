// @vitest-environment jsdom
import { App } from "@/app/App.tsx";
import { injectArtifactDraft } from "@/app/artifact-draft.ts";
import { readDraftAttachments } from "@/core/state/draft-attachments.ts";
import { draftKeyForIssue, readDraft } from "@/core/state/drafts.ts";
import type { TurnTrace } from "@/core/state/turn-trace.ts";
import { readUi, writeUi } from "@/core/state/ui-prefs.ts";
import { coldCache, ColdCache } from "@/data/cold-cache.ts";
import { syncStore, SyncStore } from "@/data/sync-store.ts";
import { MediaHeader } from "@/features/artifacts/ArtifactRenderers.tsx";
import { ArtifactsLibraryPage } from "@/features/artifacts/ArtifactsLibraryPage.tsx";
import { ArtifactsPane } from "@/features/artifacts/ArtifactsPane.tsx";
import { ArtifactViewer } from "@/features/artifacts/ArtifactViewer.tsx";
import { VideoArtifactView } from "@/features/artifacts/VideoArtifactView.tsx";
import { ChatComposer } from "@/features/chat/ChatComposer.tsx";
import { ChatHeaderBar, type DockChatTab } from "@/features/chat/ChatHeaderBar.tsx";
import { ConversationsPage } from "@/features/conversations/ConversationsPage.tsx";
import { IssueCodeDiffPanel } from "@/features/issue/IssueCodeDiffPanel.tsx";
import { IssueDetailPane } from "@/features/issue/IssueDetailPane.tsx";
import { KanbanBoard } from "@/features/monitor/KanbanBoard.tsx";
import { CommandPalette } from "@/features/settings/CommandPalette.tsx";
import { QuickDispatchModal } from "@/features/settings/QuickDispatchModal.tsx";
import { SettingsPage } from "@/features/settings/SettingsPage.tsx";
import { InboxRail } from "@/features/workbench/InboxRail.tsx";
import { TopBar } from "@/features/workbench/TopBar.tsx";
import { WorkbenchShell, type WorkbenchPaneContext } from "@/features/workbench/WorkbenchShell.tsx";
import { ImageCropDialog } from "@/ui/feedback/ImageCropDialog.tsx";
import { dismissToast, showToast, showUndoToast, ToastHost } from "@/ui/feedback/Toast.tsx";
import { TurnTraceBlock } from "@/ui/feedback/TurnTraceBlock.tsx";
import { MobileIssueTabs } from "@/ui/primitives/Badge.tsx";
import { act, createRef, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadConsoleCss, mediaStyleRules, mountStylesheet, topLevelStyleRules } from "../helpers/cssom.ts";
import { jsonRes, makeBootstrap, makeIssue } from "../helpers/fixtures.ts";
import { railItemFromIssue, seedOwnerRail } from "../helpers/owner-rail.ts";
import { createDomHarness, type DomHarness } from "../helpers/render.ts";

const SKIN_CSS = loadConsoleCss("skin-theme.css");
const BASE_CSS = loadConsoleCss("base.css");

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

const flush = async (ticks = 5) => {
	for (let i = 0; i < ticks; i += 1) await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
};

function typeIntoTextarea(el: HTMLTextAreaElement, next: string, caret = next.length) {
	Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(el, next);
	el.setSelectionRange(caret, caret);
	el.dispatchEvent(new Event("input", { bubbles: true }));
}
function setInputValue(el: HTMLInputElement, next: string) {
	Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(el, next);
	el.dispatchEvent(new Event("input", { bubbles: true }));
}

describe("Console keyboard accessibility, focus traps, Super Input autocomplete/frame-capture & contrast (F-01..F-11)", () => {
	let dom: DomHarness;

	beforeEach(() => {
		dom = createDomHarness();
		window.localStorage.clear();
		window.sessionStorage.clear();
		coldCache.clear();
		syncStore.reset();
		syncStore.hydrate(makeBootstrap());
		Object.defineProperty(window, "innerWidth", { value: 1440, configurable: true, writable: true });
		Object.defineProperty(document.documentElement, "clientWidth", { value: 1440, configurable: true, writable: true });
		window.history.replaceState(null, "", "/");
	});

	afterEach(() => {
		dom.render(<ToastHost />);
		for (const btn of document.querySelectorAll<HTMLButtonElement>('[data-toast-host] button[aria-label="关闭提示"]')) {
			act(() => btn.click());
		}
		dom.unmount();
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
	});

	it("F-01: supports CJK spaceless #/[[/@ triggers, syncs caret on cursor move so Enter sends instead of hijacking, and wires ARIA combobox + scrollIntoView", () => {
		const issueA = makeIssue({ id: "I5176", title: "无障碍与键盘体验审计", updatedAt: 9_000 });
		const issueB = makeIssue({ id: "I5190", title: "流式视频预览", updatedAt: 5_000 });
		syncStore.hydrate(makeBootstrap({ openIssues: [issueA, issueB] }));
		coldCache.set("artifacts:human-embedded", {
			items: [{ path: "deliverables/I5176/console-a11y-audit.md", title: "无障碍审计报告", issueId: "I5176" }],
		});

		const onSend = vi.fn();
		function Harness() {
			const [draft, setDraft] = useState("");
			const ref = createRef<HTMLTextAreaElement>();
			return <ChatComposer textareaRef={ref} draft={draft} issueTag={null} error={null} onDraftChange={setDraft} onSend={onSend} />;
		}

		const scrollSpy = vi.fn();
		const origScroll = HTMLElement.prototype.scrollIntoView;
		HTMLElement.prototype.scrollIntoView = scrollSpy;
		try {
			dom.render(<Harness />);
			const ta = dom.container.querySelector<HTMLTextAreaElement>("textarea")!;
			// Closed state does not claim role="combobox" (keeps CommandPalette queries clean)
			expect(ta.getAttribute("role")).toBeNull();
			expect(ta.getAttribute("aria-autocomplete")).toBe("list");

			// Markdown headings and URL anchors must NOT open menu
			act(() => { typeIntoTextarea(ta, "## 二级标题"); });
			expect(dom.container.querySelector("[data-inline-ref-menu]")).toBeNull();
			act(() => { typeIntoTextarea(ta, "https://leaf.local/docs#section"); });
			expect(dom.container.querySelector("[data-inline-ref-menu]")).toBeNull();

			// Contiguous Chinese without whitespace triggers #, [[, and @
			act(() => { typeIntoTextarea(ta, "请核对#I51"); });
			const listbox = dom.container.querySelector<HTMLElement>('[role="listbox"][data-inline-ref-menu]');
			expect(listbox).not.toBeNull();
			expect(ta.getAttribute("role")).toBe("combobox");
			expect(ta.getAttribute("aria-expanded")).toBe("true");
			expect(ta.getAttribute("aria-controls")).toBe(listbox!.id);
			const opts = dom.container.querySelectorAll<HTMLButtonElement>('[role="option"]');
			expect(opts).toHaveLength(2);
			expect(ta.getAttribute("aria-activedescendant")).toBe(opts[0]!.id);

			// ArrowDown moves active option and scrolls it into view
			scrollSpy.mockClear();
			act(() => {
				ta.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
			});
			expect(ta.getAttribute("aria-activedescendant")).toBe(opts[1]!.id);
			expect(scrollSpy).toHaveBeenCalled();

			// Moving cursor back to start via ArrowLeft dismisses dangling menu so Enter sends the message
			act(() => {
				ta.focus();
				ta.setSelectionRange(1, 1);
				ta.dispatchEvent(new KeyboardEvent("keyup", { key: "ArrowLeft", bubbles: true }));
			});
			expect(dom.container.querySelector("[data-inline-ref-menu]")).toBeNull();
			expect(ta.getAttribute("role")).toBeNull();
			act(() => {
				ta.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
			});
			expect(onSend).toHaveBeenCalledTimes(1);
			expect(ta.value).toBe("请核对#I51");

			// Moving cursor back to the end of #I51 re-awakens the menu; CJK @ and [[ also trigger without spaces
			act(() => {
				ta.setSelectionRange(ta.value.length, ta.value.length);
				ta.dispatchEvent(new KeyboardEvent("keyup", { key: "End", bubbles: true }));
			});
			expect(dom.container.querySelector("[data-inline-ref-menu]")).not.toBeNull();

			act(() => { typeIntoTextarea(ta, "看下@无障碍"); });
			expect(dom.container.querySelector('[data-inline-ref-option="file"]')?.textContent).toContain("无障碍审计报告");
			act(() => { typeIntoTextarea(ta, "对照[[I519"); });
			expect(dom.container.querySelector('[data-inline-ref-option="issue"]')?.textContent).toContain("I5190");
		} finally {
			HTMLElement.prototype.scrollIntoView = origScroll;
		}
	});

	it("F-02: blocks [ / ] and Alt+ArrowUp/Down issue stepping when IssueDetailPane is hidden/inert, when <video> is focused, or when overlays are open", async () => {
		const i1 = makeIssue({ id: "I101", title: "第一单" });
		const i2 = makeIssue({ id: "I102", title: "第二单" });
		const i3 = makeIssue({ id: "I103", title: "第三单" });
		const store = new SyncStore();
		store.hydrate(makeBootstrap({ openIssues: [i1, i2, i3] }));
		const fetchImpl = vi.fn(async () => jsonRes({ issue: i2, replies: [], history: [] })) as unknown as typeof fetch;
		const onStep = vi.fn();

		dom.render(
			<div data-host-wrap="">
				<IssueDetailPane issueId="I102" backLabel="收件箱" issueOrder={["I101", "I102", "I103"]} onStepIssue={onStep} store={store} cache={new ColdCache()} fetchImpl={fetchImpl} />
				<video data-test-video="" tabIndex={0} />
			</div>,
		);
		await flush(3);

		// Visible pane steps normally
		act(() => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "[", bubbles: true, cancelable: true })); });
		expect(onStep).toHaveBeenLastCalledWith("I101");
		onStep.mockClear();

		// 1. aria-hidden ancestor (dominant preview or mobile non-main pane) blocks stepping
		const wrap = dom.container.querySelector<HTMLElement>("[data-host-wrap]")!;
		wrap.setAttribute("aria-hidden", "true");
		act(() => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "]", bubbles: true, cancelable: true })); });
		expect(onStep).not.toHaveBeenCalled();
		wrap.removeAttribute("aria-hidden");

		// 2. inert ancestor blocks stepping
		wrap.setAttribute("inert", "");
		act(() => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", altKey: true, bubbles: true, cancelable: true })); });
		expect(onStep).not.toHaveBeenCalled();
		wrap.removeAttribute("inert");

		// 3. focused <video> blocks [ / ] so media player shortcuts don't switch issues
		const video = dom.container.querySelector<HTMLVideoElement>("[data-test-video]")!;
		video.focus();
		act(() => { video.dispatchEvent(new KeyboardEvent("keydown", { key: "]", bubbles: true, cancelable: true })); });
		expect(onStep).not.toHaveBeenCalled();
		video.blur();

		// 4. open chat overlay or collaboration drawer blocks stepping
		const overlay = document.createElement("div");
		overlay.setAttribute("data-chat-overlay-open", "true");
		document.body.appendChild(overlay);
		try {
			act(() => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "[", bubbles: true, cancelable: true })); });
			expect(onStep).not.toHaveBeenCalled();
		} finally {
			overlay.remove();
		}
	});

	it("F-03 & F-06: applies inert to background panes, renders dominant ArtifactsPane at 768px, preserves QuickDispatch selection/focus, and moves focus on Settings TOC click", async () => {
		const issue = makeIssue({
			id: "I768",
			title: "平板分栏交付物批注",
			artifactTabs: [{ id: "t-md", kind: "md", label: "audit.md", path: "deliverables/I768/audit.md" }],
		});
		const store = new SyncStore();
		store.hydrate(makeBootstrap({
			actors: [{ id: "agent1", name: "Master", kind: "root", status: "idle", updatedAt: 1_000 }],
			openIssues: [issue],
		}));
		seedOwnerRail(store, { pending: [railItemFromIssue(issue)] });

		// The issue is hidden, while the workspace stays interactive until chat overlays it.
		let shellCtx = null as WorkbenchPaneContext | null;
		dom.render(
			<WorkbenchShell
				store={store}
				viewportWidth={768}
				selectedIssueId="I768"
				artifactsHasChrome
				issueDetailPanel={ctx => { shellCtx = ctx; return <div data-detail-stub="">详情</div>; }}
				artifactsPanel={(ctx) => {
					const dominant = ctx.paneState.mode === "dominant" || !ctx.canToggleDominant;
					return (
						<ArtifactsPane
							issue={ctx.selectedIssue}
							issueId={ctx.selectedIssueId ?? undefined}
							tabs={ctx.artifactTabs}
							activeTabId={ctx.activeArtifactTab?.id ?? null}
							isDominant={dominant}
							visible={ctx.artifactsOpen}
							draftKey={draftKeyForIssue("I768")}
							onHtmlDraft={(req) => injectArtifactDraft(req, draftKeyForIssue("I768"))}
							cache={new ColdCache()}
							fetchImpl={vi.fn(async () => new Response("# Report", { status: 200 })) as unknown as typeof fetch}
							store={store}
						/>
					);
				}}
				chatPanel={() => <div data-chat-stub="">对话</div>}
			/>,
		);
		act(() => {
			shellCtx?.openArtifacts(issue.artifactTabs!);
		});
		await flush(3);

		expect(shellCtx?.canToggleDominant).toBe(true);
		const artPane = dom.container.querySelector<HTMLElement>("[data-artifacts-pane]");
		expect(artPane?.getAttribute("data-dominant")).toBe("false");
		expect(dom.container.querySelector('[data-workspace-body="issue"]')?.hasAttribute("inert")).toBe(true);
		expect(dom.container.querySelector('[data-pane="main"]')?.hasAttribute("inert")).toBe(false);

		act(() => {
			injectArtifactDraft({
				frameId: "artifact-viewer",
				sourceId: "deliverables/I768/audit.md",
				draftId: "d-768",
				text: "核对第三节",
				mode: "append",
				quote: true,
				issueId: "I768",
				createdAt: Date.now(),
			}, draftKeyForIssue("I768"));
		});
		expect(artPane?.querySelector("textarea")).toBeNull();
		expect(dom.container.querySelector("[data-chat-stub]")).toBeTruthy();

		// F-03.2: QuickDispatchModal preserves caret selection & dialog button focus on window focus, and supports roving radiogroup arrows without yanking focus
		const preTrigger = document.createElement("button");
		preTrigger.textContent = "触发源";
		document.body.appendChild(preTrigger);
		preTrigger.focus();
		try {
			dom.render(
				<QuickDispatchModal
					store={store}
					activeIssueId="I768"
					listenHostEvents={false}
					externalRequest={{ seq: 1, prefill: "第一句 第二句" }}
				/>,
			);
			await flush(2);
			const qdInput = document.body.querySelector<HTMLTextAreaElement>("[data-quick-dispatch-input]")!;
			expect(document.activeElement).toBe(qdInput);
			qdInput.setSelectionRange(3, 3);
			act(() => { window.dispatchEvent(new Event("focus")); });
			expect(qdInput.selectionStart).toBe(3);

			// Focusing a radio button and firing window focus does NOT yank focus back to textarea
			const checkedRadio = document.body.querySelector<HTMLButtonElement>('[data-quick-dispatch-target][aria-checked="true"]')!;
			expect(checkedRadio.tabIndex).toBe(0);
			act(() => { checkedRadio.focus(); });
			act(() => { window.dispatchEvent(new Event("focus")); });
			expect(document.activeElement).toBe(checkedRadio);

			// ArrowRight switches target radio and keeps focus on the newly checked radio (does not jump into textarea)
			act(() => {
				checkedRadio.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }));
			});
			const nextChecked = document.body.querySelector<HTMLButtonElement>('[data-quick-dispatch-target][aria-checked="true"]')!;
			expect(nextChecked).not.toBe(checkedRadio);
			expect(document.activeElement).toBe(nextChecked);

			// Escape closes and restores focus to preTrigger
			act(() => {
				qdInput.focus();
				qdInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
			});
			expect(document.activeElement).toBe(preTrigger);
		} finally {
			preTrigger.remove();
		}

		// F-03.3: SettingsPage TOC click transfers focus to target section so sequential Tab continues inside that section
		dom.render(
			<SettingsPage
				fetchImpl={vi.fn(async () => jsonRes({ ok: true, settings: {}, models: [], credentials: [] })) as unknown as typeof fetch}
				spendCache={new ColdCache()}
			/>,
		);
		await flush(2);
		const tocLink = dom.container.querySelector<HTMLAnchorElement>('[data-settings-toc-item="settings-sec-appearance"]')!;
		act(() => { tocLink.click(); });
		const targetSec = dom.container.querySelector<HTMLElement>("#settings-sec-appearance")!;
		expect(targetSec.getAttribute("tabindex")).toBe("-1");
		expect(document.activeElement).toBe(targetSec);
	});

	it("F-04: enables full keyboard selection, arrow panning/resizing, and screen-reader percentage announcements in ImageCropDialog", async () => {
		class MockImage {
			naturalWidth = 800;
			naturalHeight = 600;
			width = 800;
			height = 600;
			crossOrigin = "";
			onload: (() => void) | null = null;
			onerror: (() => void) | null = null;
			set src(_v: string) {
				queueMicrotask(() => this.onload?.());
			}
		}
		vi.stubGlobal("Image", MockImage);
		const origGetCtx = HTMLCanvasElement.prototype.getContext;
		const origToBlob = HTMLCanvasElement.prototype.toBlob;
		HTMLCanvasElement.prototype.getContext = vi.fn(() => ({
			clearRect: vi.fn(),
			drawImage: vi.fn(),
			fillRect: vi.fn(),
			strokeRect: vi.fn(),
			fillStyle: "",
			strokeStyle: "",
			lineWidth: 1,
		})) as unknown as typeof HTMLCanvasElement.prototype.getContext;
		HTMLCanvasElement.prototype.toBlob = vi.fn((cb: BlobCallback, type?: string) => {
			cb(new Blob(["cropped"], { type: type || "image/png" }));
		});

		const confirmed: File[] = [];
		try {
			dom.render(
				<ImageCropDialog
					open
					src="/api/images/sample.png"
					name="sample.png"
					title="框选局部批注"
					confirmLabel="加入草稿"
					onClose={() => {}}
					onConfirm={(f) => { confirmed.push(f); }}
				/>,
			);
			await flush(3);

			const canvas = document.body.querySelector<HTMLCanvasElement>("[data-crop-canvas]")!;
			const confirmBtn = document.body.querySelector<HTMLButtonElement>("[data-crop-confirm]")!;
			expect(canvas.tabIndex).toBe(0);
			expect(canvas.getAttribute("role")).toBe("application");
			expect(confirmBtn.disabled).toBe(true);

			// Enter initializes default 20%/20%/60%/60% selection and enables confirm
			expect(document.activeElement).toBe(canvas);
			act(() => { canvas.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })); });
			expect(confirmBtn.disabled).toBe(false);
			expect(document.body.querySelector("[data-crop-live]")?.textContent).toContain("左 20% 顶 20% 宽 60% 高 60%");

			// ArrowRight pans +5%, Shift+ArrowDown resizes height +5%
			act(() => { canvas.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true })); });
			expect(document.body.querySelector("[data-crop-live]")?.textContent).toContain("左 25% 顶 20% 宽 60% 高 60%");
			act(() => { canvas.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", shiftKey: true, bubbles: true, cancelable: true })); });
			expect(document.body.querySelector("[data-crop-live]")?.textContent).toContain("左 25% 顶 20% 宽 60% 高 65%");

			await act(async () => { canvas.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })); });
			expect(confirmed).toHaveLength(1);
			expect(confirmed[0]!.name).toBe("sample-crop.png");
		} finally {
			HTMLCanvasElement.prototype.getContext = origGetCtx;
			HTMLCanvasElement.prototype.toBlob = origToBlob;
		}
	});

	it("F-05 & F-07: sets crossOrigin on cross-origin video with fallback, pauses on frame quote, keeps stable aria-label, warns on tainted canvas, and caps VTT chapters height", async () => {
		const manyCues = [
			"WEBVTT",
			"",
			...Array.from({ length: 12 }, (_, i) => {
				const s = String(i * 5).padStart(2, "0");
				const e = String(i * 5 + 4).padStart(2, "0");
				return `00:${s}.000 --> 00:${e}.000\n章节 ${i + 1}`;
			}),
		].join("\n\n");

		const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
			const u = String(input);
			if (u.includes(".vtt")) return new Response(manyCues, { status: 200 });
			if (u.includes(".mp4")) return new Response(new Uint8Array([0, 0, 0, 24]), { status: 200, headers: { "content-type": "video/mp4" } });
			return new Response("Not Found", { status: 404 });
		}) as unknown as typeof fetch;

		// 1. Cross-origin video sets crossOrigin="anonymous" and falls back cleanly on CORS error
		dom.render(
			<VideoArtifactView
				url="https://cdn.example.com/walkthrough.mp4"
				title="walkthrough.mp4"
				sidecars={["vtt"]}
				cache={new ColdCache()}
				fetchImpl={fetchImpl}
			/>,
		);
		await flush(3);
		let video = dom.container.querySelector<HTMLVideoElement>("[data-artifact-video-player]")!;
		expect(video.getAttribute("crossorigin")).toBe("anonymous");
		expect(dom.container.querySelector("[data-video-chapters]")?.className).toContain("max-h-28");
		expect(dom.container.querySelector("[data-video-chapters]")?.className).toContain("overflow-y-auto");

		// Simulate third-party server without CORS headers -> first error drops crossOrigin instead of showing broken state
		act(() => { video.dispatchEvent(new Event("error")); });
		video = dom.container.querySelector<HTMLVideoElement>("[data-artifact-video-player]")!;
		expect(video).not.toBeNull();
		expect(video.getAttribute("crossorigin")).toBeNull();

		// 2. Tainted canvas frame capture failure shows warn toast (NOT misleading green ok toast), pauses video, and keeps aria-label stable
		const origGetCtx = HTMLCanvasElement.prototype.getContext;
		const origToBlob = HTMLCanvasElement.prototype.toBlob;
		HTMLCanvasElement.prototype.getContext = vi.fn(() => ({ drawImage: vi.fn() })) as unknown as typeof HTMLCanvasElement.prototype.getContext;
		HTMLCanvasElement.prototype.toBlob = vi.fn(() => { throw new DOMException("Tainted canvas", "SecurityError"); });

		const draftKey = draftKeyForIssue("I5229");
		try {
			dom.render(
				<>
					<ArtifactViewer
						tab={{ id: "v-taint", kind: "video", label: "demo.mp4", path: "deliverables/I5229/demo.mp4" }}
						issueId="I5229"
						draftKey={draftKey}
						cache={new ColdCache()}
						fetchImpl={fetchImpl}
						onHtmlDraft={(req) => injectArtifactDraft(req, draftKey)}
					/>
					<ToastHost />
				</>,
			);
			await flush(3);
			const player = dom.container.querySelector<HTMLVideoElement>("[data-artifact-video-player]")!;
			const pauseSpy = vi.fn();
			Object.defineProperty(player, "paused", { configurable: true, get: () => false });
			Object.defineProperty(player, "pause", { configurable: true, value: pauseSpy });
			Object.defineProperty(player, "readyState", { configurable: true, get: () => 2 });
			Object.defineProperty(player, "videoWidth", { configurable: true, get: () => 1280 });
			Object.defineProperty(player, "videoHeight", { configurable: true, get: () => 720 });

			player.currentTime = 4;
			act(() => { player.dispatchEvent(new Event("timeupdate")); });
			const quoteBtn = dom.container.querySelector<HTMLButtonElement>("[data-video-quote-time]")!;
			const labelAt4 = quoteBtn.getAttribute("aria-label");
			player.currentTime = 9;
			act(() => { player.dispatchEvent(new Event("timeupdate")); });
			// Accessible name stays constant across 4Hz timeupdate ticks while visual time updates
			expect(quoteBtn.getAttribute("aria-label")).toBe(labelAt4);
			expect(quoteBtn.textContent).toContain("00:09");

			await act(async () => { quoteBtn.click(); });
			await flush(3);

			expect(pauseSpy).toHaveBeenCalledTimes(1);
			expect(readDraftAttachments(draftKey)).toHaveLength(0);
			expect(readDraft(draftKey)).not.toContain("处画面");
			const toastText = dom.container.querySelector("[data-toast-host]")?.textContent ?? "";
			expect(toastText).toContain("当前视频源不支持截取画面，已仅引用时间点");
			expect(toastText).not.toContain("已将批注引用加入工单草稿");
		} finally {
			HTMLCanvasElement.prototype.getContext = origGetCtx;
			HTMLCanvasElement.prototype.toBlob = origToBlob;
		}

		// MediaHeader wraps cleanly with basis-32 title
		dom.render(<MediaHeader title="super-long-walkthrough-recording.mp4"><span>controls</span></MediaHeader>);
		expect(dom.container.firstElementChild?.className).toContain("flex-wrap");
		expect(dom.container.querySelector("span")?.className).toContain("basis-32");
	});

	it("F-08 & F-09: enforces >=24px target classes, ARIA tablist/tabpanel ownership + roving arrow keys across all tablists, and virtualized listbox aria-setsize/posinset", async () => {
		// 1. ArtifactsPane tablist: close buttons excluded from tab order & a11y tree, Delete key closes tab, and tabpanel linked via aria-labelledby
		const closedIds: string[] = [];
		const selectedIds: string[] = [];
		dom.render(
			<ArtifactsPane
				tabs={[
					{ id: "tab-1", kind: "md", label: "one.md", path: "deliverables/I1/one.md" },
					{ id: "tab-2", kind: "md", label: "two.md", path: "deliverables/I1/two.md" },
				]}
				activeTabId="tab-1"
				onSelectTab={(id) => selectedIds.push(id)}
				onCloseTab={(id) => closedIds.push(id)}
				cache={new ColdCache()}
				fetchImpl={vi.fn(async () => new Response("# doc", { status: 200 })) as unknown as typeof fetch}
			/>,
		);
		const tab1 = dom.container.querySelector<HTMLButtonElement>('[data-tab-id="tab-1"]')!;
		const close1 = dom.container.querySelector<HTMLButtonElement>('[aria-label="关闭标签 one.md"]')!;
		const panel = dom.container.querySelector<HTMLElement>('[role="tabpanel"][data-artifacts-body]')!;
		expect(panel).not.toBeNull();
		expect(panel.getAttribute("aria-labelledby")).toBe(tab1.id);
		expect(close1.tabIndex).toBe(-1);
		expect(close1.getAttribute("aria-hidden")).toBe("true");
		expect(close1.className).toContain("size-6");

		act(() => { tab1.dispatchEvent(new KeyboardEvent("keydown", { key: "Delete", bubbles: true, cancelable: true })); });
		expect(closedIds).toEqual(["tab-1"]);

		// 2. InboxRail: roving tablist arrows + virtualized listbox aria-setsize / aria-posinset across 40 issues
		const fortyIssues = Array.from({ length: 40 }, (_, i) => makeIssue({ id: `I${800 + i}`, title: `工单 ${i + 1}`, updatedAt: 10_000 - i }));
		const railStore = new SyncStore();
		railStore.hydrate(makeBootstrap({ openIssues: fortyIssues }));
		seedOwnerRail(railStore, {
			pending: fortyIssues.map((iss) => railItemFromIssue(iss, { attentionKind: "needs_reply", openRequestCount: 1 })),
		});
		dom.render(<InboxRail selectedIssueId="I800" onSelectIssue={() => {}} store={railStore} />);
		const pendingFilter = dom.container.querySelector<HTMLButtonElement>('[data-inbox-tab="pending"]')!;
		const flagFilter = dom.container.querySelector<HTMLButtonElement>('[data-inbox-tab="flag"]')!;
		expect(pendingFilter.tabIndex).toBe(0);
		expect(flagFilter.tabIndex).toBe(-1);
		const firstOption = dom.container.querySelector<HTMLButtonElement>('[role="option"][data-inbox-item="I800"]')!;
		expect(firstOption.getAttribute("aria-setsize")).toBe("40");
		expect(firstOption.getAttribute("aria-posinset")).toBe("1");

		act(() => { pendingFilter.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true })); });
		expect(flagFilter.getAttribute("aria-selected")).toBe("true");
		expect(document.activeElement).toBe(flagFilter);

		// 3. ChatHeaderBar dock tablist + MobileIssueTabs roving arrow keys
		function DockTabsHarness() {
			const [tab, setTab] = useState<DockChatTab>("issue");
			return <ChatHeaderBar minimalHeader={false} hasContextIssue activeDockTab={tab} onDockTabChange={setTab} issueTag="#I800" issueTitle="工单" title="主对话" />;
		}
		dom.render(<DockTabsHarness />);
		const issueDockTab = dom.container.querySelector<HTMLButtonElement>('[data-chat-tab="issue"]')!;
		expect(issueDockTab.tabIndex).toBe(0);
		expect(dom.container.querySelector<HTMLButtonElement>('[data-chat-tab="main"]')!.tabIndex).toBe(-1);
		act(() => { issueDockTab.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true, cancelable: true })); });
		expect(dom.container.querySelector('[data-chat-tab="main"]')?.getAttribute("aria-selected")).toBe("true");

		const onSeg = vi.fn();
		dom.render(<MobileIssueTabs active="detail" onChange={onSeg} />);
		act(() => {
			dom.container.querySelector<HTMLButtonElement>('[data-mobile-issue-tab="detail"]')!
				.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }));
		});
		expect(onSeg).toHaveBeenCalledWith("chat");

		// 4. KanbanBoard clear-search (>=24px size-6), move-trigger (size-6), and mobile column tablist roving arrows
		dom.render(<KanbanBoard store={railStore} />);
		const kbSearch = dom.container.querySelector<HTMLInputElement>("[data-kanban-search]")!;
		act(() => { setInputValue(kbSearch, "I800"); });
		expect(dom.container.querySelector('[aria-label="清空看板筛选"]')?.className).toContain("size-6");
		expect(dom.container.querySelector('[data-kanban-move-trigger="I800"]')?.className).toContain("size-6");
		const todoColTab = dom.container.querySelector<HTMLButtonElement>('[data-kanban-jump="todo"]')!;
		act(() => { todoColTab.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true })); });
		expect(dom.container.querySelector('[data-kanban-jump="doing"]')?.getAttribute("aria-selected")).toBe("true");

		// 5. ArtifactsLibraryPage clear-search (size-6) & scope tablist roving arrows + ConversationsPage clear-search (size-6)
		const libCache = new ColdCache();
		libCache.set("artifacts:human-embedded", { items: [] });
		dom.render(<ArtifactsLibraryPage cache={libCache} store={railStore} fetchImpl={vi.fn(async () => jsonRes({ items: [] })) as unknown as typeof fetch} />);
		act(() => { setInputValue(dom.container.querySelector<HTMLInputElement>("[data-artifacts-search]")!, "audit"); });
		expect(dom.container.querySelector('[aria-label="清空搜索"]')?.className).toContain("size-6");
		act(() => {
			dom.container.querySelector<HTMLButtonElement>('[data-artifacts-scope="all"]')!
				.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }));
		});
		expect(dom.container.querySelector('[data-artifacts-scope="pending"]')?.getAttribute("aria-selected")).toBe("true");

		const convStore = new SyncStore();
		convStore.hydrate(makeBootstrap({
			actors: [
				{ id: "root", name: "Master", kind: "root", status: "idle", updatedAt: 1_000 },
				{ id: "w-1", name: "Worker 1", kind: "worker", status: "running", updatedAt: 2_000 },
			],
		}));
		dom.render(<ConversationsPage actorId={null} onSelectActor={() => {}} onOpenIssue={() => {}} store={convStore} renderConversation={() => <div />} />);
		act(() => { setInputValue(dom.container.querySelector<HTMLInputElement>("[data-branch-search]")!, "Worker"); });
		expect(dom.container.querySelector('[aria-label="清空搜索"]')?.className).toContain("size-6");

		// 6. IssueCodeDiffPanel multi-actor tablist supports ArrowRight roving focus
		const diffStore = new SyncStore();
		diffStore.hydrate(makeBootstrap({
			actors: [
				{ id: "w-a", name: "助手 A", kind: "worker", status: "running", issueId: "I800", updatedAt: 2_000 },
				{ id: "w-b", name: "助手 B", kind: "worker", status: "running", issueId: "I800", updatedAt: 3_000 },
			],
			openIssues: [fortyIssues[0]!],
		}));

		const diffFetch = vi.fn(async (input: RequestInfo | URL) => {
			if (String(input).includes("/diff") && !String(input).includes("review=")) {
				return jsonRes({
					reviews: [
						{ id: "rev-1", actorId: "w-a", branch: "leaf/w-a", base: "1111111", head: "2222222", target: "main", commits: 1, state: "active", dirty: false, partial: false, totals: { files: 1, added: 3, deleted: 1 }, tests: { state: "passed", head: "2222222", checks: [] }, conflict: { state: "clean", target: "main", targetHead: "1111111", head: "2222222" } },
						{ id: "rev-2", actorId: "w-b", branch: "leaf/w-b", base: "1111111", head: "3333333", target: "main", commits: 2, state: "active", dirty: false, partial: false, totals: { files: 2, added: 5, deleted: 0 }, tests: { state: "passed", head: "3333333", checks: [] }, conflict: { state: "clean", target: "main", targetHead: "1111111", head: "3333333" } },
					],
				});
			}
			return jsonRes({ files: [] });
		}) as unknown as typeof fetch;
		dom.render(<IssueCodeDiffPanel issueId="I800" actorsMap={diffStore.actors} fetchImpl={diffFetch} />);
		await flush(3);
		expect(dom.container.querySelector("[data-code-diff-quote]")?.className).toContain("h-6");
		const rev1Tab = dom.container.querySelector<HTMLButtonElement>('[data-code-diff-review="rev-1"]')!;
		expect(rev1Tab.tabIndex).toBe(0);
		act(() => { rev1Tab.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true })); });
		expect(dom.container.querySelector('[data-code-diff-review="rev-2"]')?.getAttribute("aria-selected")).toBe("true");
	});

	it("F-10: keeps ToastHost & TurnTraceBlock live regions persistently mounted, promotes danger/failed to role='alert', and pauses undo auto-dismiss while focused", () => {
		vi.useFakeTimers();
		try {
			dom.render(<ToastHost />);
			// Persistently mounted even when empty so first toast is announced by VoiceOver/NVDA
			const host = dom.container.querySelector<HTMLElement>("[data-toast-host]");
			expect(host).not.toBeNull();
			expect(host?.className).toContain("empty:hidden");

			let okId = "", errId = "";
			act(() => {
				okId = showToast({ message: "普通成功提示", tone: "ok", durationMs: 0 });
				errId = showToast({ message: "保存失败告警", tone: "danger", durationMs: 0 });
			});
			expect(dom.container.querySelector('[data-toast-host] [role="status"]')?.textContent).toContain("普通成功提示");
			expect(dom.container.querySelector('[data-toast-host] [role="alert"]')?.textContent).toContain("保存失败告警");
			act(() => { dismissToast(okId); dismissToast(errId); });

			// Undo toast defaults to 5000ms and pauses countdown while focused
			const onCommit = vi.fn();
			let undoId = "";
			act(() => { undoId = showUndoToast("已归档工单", () => {}, onCommit); });
			const undoBtn = dom.container.querySelector<HTMLButtonElement>('[data-toast-host] button:not([aria-label="关闭提示"])')!;
			act(() => { undoBtn.focus(); });
			act(() => { vi.advanceTimersByTime(6_000); });
			// Still mounted because keyboard focus is inside ToastHost!
			expect(onCommit).not.toHaveBeenCalled();
			expect(dom.container.querySelector("[data-toast-host]")?.textContent).toContain("已归档工单");

			act(() => { undoBtn.blur(); });
			act(() => { vi.advanceTimersByTime(5_500); });
			expect(onCommit).toHaveBeenCalledTimes(1);
			void undoId;
		} finally {
			vi.useRealTimers();
		}

		// TurnTraceBlock keeps sr-only live region mounted across running -> failed transition and switches to role="alert"
		const runningTrace: TurnTrace = {
			id: "tr-1",
			actorId: "agent1",
			issueId: null,
			live: true,
			startedAt: 1_000,
			updatedAt: 1_000,
			status: "running",
			latestSummary: null,
			streamedTokens: "",
			steps: [{ id: "s1", kind: "tool", text: "bash", toolName: "bash", status: "running", ts: 1_000 }],
		};
		dom.render(<TurnTraceBlock trace={runningTrace} live />);
		const liveSpan = dom.container.querySelector<HTMLElement>(".sr-only")!;
		expect(liveSpan).not.toBeNull();
		expect(liveSpan.getAttribute("role")).toBe("status");
		expect(liveSpan.textContent).toBe("");

		dom.render(<TurnTraceBlock trace={{ ...runningTrace, live: false, status: "failed", steps: [{ ...runningTrace.steps[0]!, status: "error", exitCode: 1 }] }} />);
		expect(dom.container.querySelector(".sr-only")?.getAttribute("role")).toBe("alert");
		expect(dom.container.querySelector(".sr-only")?.textContent).not.toBe("");
	});

	it("F-11: keeps Iris dark --accent contrast (>=4.5:1), adds prefers-contrast & forced-colors rules, exposes mobile TopBar theme toggle, and adds CommandPalette theme actions", async () => {
		const skinStyle = mountStylesheet(SKIN_CSS);
		const baseStyle = mountStylesheet(BASE_CSS);
		try {
			// 1. Iris dark --accent in both explicit dark and system dark
			const darkRules = topLevelStyleRules(skinStyle);
			const sysDarkRules = mediaStyleRules(skinStyle, "prefers-color-scheme:dark");
			const irisDark = darkRules.find((rule) => rule.selectorText.includes(':root[data-skin="iris"][data-theme="dark"]'))?.style.getPropertyValue("--accent").trim();
			const irisSysDark = sysDarkRules.find((rule) => rule.selectorText.includes(':root[data-skin="iris"]:not([data-theme])'))?.style.getPropertyValue("--accent").trim();
			expect(irisDark).toBe("#9EB1EC");
			expect(irisSysDark).toBe("#9EB1EC");
			expect(contrastRatio(irisDark!, "#202530")).toBeGreaterThanOrEqual(4.5);
			expect(contrastRatio("#171A21", irisDark!)).toBeGreaterThanOrEqual(4.5);
			// 2. High-contrast & Windows forced-colors rules
			expect(mediaStyleRules(skinStyle, "prefers-contrast:more").length).toBeGreaterThan(0);
			const forcedColorsRules = mediaStyleRules(baseStyle, "forced-colors:active");
			expect(forcedColorsRules.length).toBeGreaterThan(0);
			expect(forcedColorsRules.some((r) => /selecteditem/i.test(r.style.outline))).toBe(true);
		} finally {
			skinStyle.remove();
			baseStyle.remove();
		}

		// 3. Mobile TopBar exposes [data-theme-toggle] without max-md:hidden and drops retired desktop nav
		const onTheme = vi.fn();
		dom.render(<TopBar theme="light" onThemeChange={onTheme} />);
		const toggle = dom.container.querySelector<HTMLButtonElement>("[data-theme-toggle]")!;
		expect(toggle).not.toBeNull();
		expect(toggle.className).not.toContain("max-md:hidden");
		expect(dom.container.querySelector("[data-top-nav]")).toBeNull();
		act(() => { toggle.click(); });
		expect(onTheme).toHaveBeenCalledWith("dark");

		// 4. CommandPalette includes direct theme switching commands (浅色 / 深色 / 跟随系统)
		writeUi("theme", "light");
		dom.render(<CommandPalette open onClose={() => {}} query="深色" />);
		await flush(2);
		const darkItem = document.body.querySelector<HTMLElement>('[data-command-item="theme:dark"]');
		expect(darkItem).toBeDefined();
		act(() => { darkItem!.click(); });
		expect(readUi("theme")).toBe("dark");
		expect(document.documentElement.dataset.theme).toBe("dark");

		// 5. Full App integration at 768px verifies AppShell wires isDominant correctly
		Object.defineProperty(window, "innerWidth", { value: 768, configurable: true, writable: true });
		Object.defineProperty(document.documentElement, "clientWidth", { value: 768, configurable: true, writable: true });
		syncStore.setAuthState({ authenticated: true, checked: true });
		vi.stubGlobal("fetch", vi.fn(async () => jsonRes({ ok: true, items: [], settings: {}, models: [] })));
		dom.render(<App />);
		await flush(3);
		expect(dom.container.querySelector("[data-workbench-shell]")).not.toBeNull();

		// 6. Dismissing global search (Cmd+K) restores focus to original trigger instead of document.body
		const railBtn = dom.container.querySelector<HTMLButtonElement>("[data-inbox-main-chat], [data-pane='inbox'] button")!;
		expect(railBtn).not.toBeNull();
		act(() => { railBtn.focus(); });
		act(() => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", ctrlKey: true, metaKey: true, bubbles: true, cancelable: true })); });
		await flush(4);
		expect(document.body.querySelector('[data-command-item="action:quick-dispatch"]')).toBeNull();
		const search = document.body.querySelector<HTMLInputElement>("[data-command-palette] input")!;
		expect(document.activeElement).toBe(search);
		act(() => { search.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
		await flush(2);
		expect(document.activeElement).toBe(railBtn);
	});
});
