// @vitest-environment jsdom
import { readDraftAttachments, resetWorkspaceDrafts } from "@/core/state/draft-attachments.ts";
import { draftKeyForIssue, draftKeyForThread, resetDraftMemory } from "@/core/state/drafts.ts";
import { extractClipboardUploadFiles, hasDraggedFiles, readPastedPng } from "@/data/upload-attachment.ts";
import { ChatComposer } from "@/features/chat/ChatComposer.tsx";
import { ChatPane } from "@/features/chat/ChatPane.tsx";
import { QuickDispatchModal } from "@/features/settings/QuickDispatchModal.tsx";
import { act, useRef, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { jsonRes, makeIssue, makeStore } from "../helpers/fixtures.ts";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const flush = async (ticks = 4) => {
	for (let i = 0; i < ticks; i += 1) {
		await act(async () => {
			await new Promise((r) => setTimeout(r, 0));
		});
	}
};

interface ClipboardSpec {
	files?: File[];
	items?: (File | null)[];
	plain?: string;
	html?: string;
}

function makeDataTransfer({ files = [], items = files, plain, html }: ClipboardSpec): DataTransfer {
	const types: string[] = [];
	if (plain !== undefined) types.push("text/plain");
	if (html !== undefined) types.push("text/html");
	if (files.length > 0) types.push("Files");
	return {
		files: files as unknown as FileList,
		items: items.map((f) => ({ kind: "file", type: f?.type, getAsFile: () => f })) as unknown as DataTransferItemList,
		types,
		dropEffect: "none",
		effectAllowed: "all",
		getData: (type: string) => (type === "text/plain" ? (plain ?? "") : type === "text/html" ? (html ?? "") : ""),
	} as unknown as DataTransfer;
}

function dispatchPaste(target: EventTarget, spec: ClipboardSpec): Event {
	const doc = (target as { ownerDocument?: Document }).ownerDocument ?? document;
	const EventCtor = doc.defaultView?.Event ?? Event;
	const ev = new EventCtor("paste", { bubbles: true, cancelable: true });
	Object.defineProperty(ev, "clipboardData", { value: makeDataTransfer(spec), configurable: true });
	target.dispatchEvent(ev);
	return ev;
}

function dispatchDrag(target: EventTarget, type: "dragenter" | "dragover" | "dragleave" | "drop", dt: DataTransfer): Event {
	const doc = (target as { ownerDocument?: Document }).ownerDocument ?? document;
	const EventCtor = doc.defaultView?.Event ?? Event;
	const ev = new EventCtor(type, { bubbles: true, cancelable: true });
	Object.defineProperty(ev, "dataTransfer", { value: dt, configurable: true });
	target.dispatchEvent(ev);
	return ev;
}

describe("Composer unfocused paste, pane-level drag-and-drop, and mixed clipboard handling", () => {
	let container: HTMLDivElement;
	let root: Root;

	beforeEach(() => {
		localStorage.clear();
		sessionStorage.clear();
		resetWorkspaceDrafts(true);
		resetDraftMemory();
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(() => {
		act(() => root.unmount());
		container.remove();
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
		localStorage.clear();
		sessionStorage.clear();
		resetWorkspaceDrafts(true);
		resetDraftMemory();
	});

	it("pastes item-only images once and never requests clipboard access for a synthetic empty paste", async () => {
		const upload = vi.fn(), read = vi.fn();
		vi.stubGlobal("navigator", { clipboard: { read } });
		const shot = new File(["png"], "shot.png", { type: "image/png" });
		const ref = { current: null as HTMLTextAreaElement | null };
		act(() => root.render(<ChatComposer textareaRef={ref} draft="" issueTag={null} error={null}
			onDraftChange={vi.fn()} onUploadFiles={upload} onSend={vi.fn()} />));
		act(() => {
			expect(dispatchPaste(ref.current!, { items: [null, shot] }).defaultPrevented).toBe(true);
			expect(dispatchPaste(ref.current!, {}).defaultPrevented).toBe(false);
		});
		expect(upload).toHaveBeenCalledExactlyOnceWith([shot]);
		expect(read).not.toHaveBeenCalled();
	});

	it("reads only PNGs from an async paste and tolerates denied clipboard access", async () => {
		const type = "image/png", blob = new Blob(["png"], { type });
		const read = vi.fn().mockResolvedValueOnce([{ types: ["text/plain"] }, { types: [type], getType: async () => blob }])
			.mockResolvedValueOnce([{ types: ["text/plain"] }]).mockRejectedValueOnce(new Error("denied"));
		vi.stubGlobal("navigator", { clipboard: { read } });
		const event = { isTrusted: true, clipboardData: makeDataTransfer({}), defaultPrevented: false, preventDefault: vi.fn() };
		for (const ignored of [{ isTrusted: false }, { defaultPrevented: true }, { clipboardData: makeDataTransfer({ plain: "paste" }) }]) {
			expect(await readPastedPng({ ...event, ...ignored })).toBeUndefined();
		}
		expect(read).not.toHaveBeenCalled();
		expect(await readPastedPng(event)).toMatchObject({ type, size: blob.size, name: "image.png" });
		expect(await readPastedPng(event)).toBeUndefined();
		expect(await readPastedPng(event)).toBeUndefined();
	});

	it("accepts protected URI drags and drops local files without fetching arbitrary URLs in a browser", () => {
		const upload = vi.fn(), fetch = vi.fn();
		vi.stubGlobal("fetch", fetch);
		const ref = { current: null as HTMLTextAreaElement | null };
		act(() => root.render(<ChatComposer textareaRef={ref} draft="" issueTag={null} error={null}
			onDraftChange={vi.fn()} onUploadFiles={upload} onSend={vi.fn()} />));
		const dt = { ...makeDataTransfer({}), types: ["text/uri-list"], getData: () => "" };
		expect(hasDraggedFiles(dt)).toBe(true);
		dt.getData = () => "https://example.org/image.png";
		expect(hasDraggedFiles(dt)).toBe(false);
		dt.getData = () => "# comment\r\nfile:///example/a%20b.png\r\n";
		act(() => {
			expect(dispatchDrag(ref.current!, "dragover", dt).defaultPrevented).toBe(true);
			expect(dispatchDrag(ref.current!, "drop", dt).defaultPrevented).toBe(true);
		});
		expect(fetch).not.toHaveBeenCalled();
		expect(upload).not.toHaveBeenCalled();
	});

	it("captures unfocused Cmd/Ctrl+V screenshots and files into the active issue or main draft (including same-origin iframe focus) without hijacking other editable inputs", async () => {
		let uploadCount = 0;
		const fetchImpl: typeof fetch = vi.fn(async (input: RequestInfo | URL) => {
			const url = String(input);
			if (url.includes("/api/images")) {
				const n = ++uploadCount;
				return jsonRes({ ok: true, url: `/api/images/shot-${n}.png` });
			}
			if (url.includes("/api/files")) {
				const n = ++uploadCount;
				return jsonRes({ ok: true, url: `/api/files/doc-${n}.pdf`, name: `doc-${n}.pdf` });
			}
			if (url.includes("/replies")) return jsonRes({ messages: [], hasMore: false });
			return jsonRes({ ok: true });
		});
		vi.stubGlobal("fetch", fetchImpl);

		const issue = makeIssue({ id: "I1", title: "粘贴与拖拽体验修复" });
		const store = makeStore({ openIssues: [issue] });
		store.setConnectionStatus("open");

		function WorkbenchFixture({ showDynamicFrame = false, inertBg = false }: { showDynamicFrame?: boolean; inertBg?: boolean }) {
			const bgRef = useRef<HTMLTextAreaElement>(null);
			return (
				<div data-workbench-shell="">
					<aside data-pane="inbox">
						<input type="search" data-rail-filter="" aria-label="筛选工单" />
						<button type="button" data-inbox-item="I1">I1 · 粘贴与拖拽体验修复</button>
					</aside>
					<main data-pane="main">
						<div data-issue-detail-pane="I1">
							<p data-issue-body="">工单详情正文内容</p>
							<div contentEditable suppressContentEditableWarning data-inline-editable="">可编辑备注</div>
						</div>
						{inertBg && (
							<div inert aria-hidden="true">
								<ChatComposer
									textareaRef={bgRef}
									draft=""
									issueTag={null}
									error={null}
									onDraftChange={() => {}}
									onUploadFiles={vi.fn()}
									onSend={() => {}}
								/>
							</div>
						)}
					</main>
					<section data-pane="artifacts">
						<iframe title="deliverable-preview" data-preview-frame="static" />
						{showDynamicFrame && <iframe title="dynamic-deliverable" data-preview-frame="dynamic" tabIndex={-1} />}
					</section>
					<aside data-pane="chat">
						<ChatPane issueId="I1" selectedIssue={issue} dockedTabs store={store} fetchImpl={fetchImpl} />
					</aside>
				</div>
			);
		}

		act(() => root.render(<WorkbenchFixture inertBg />));
		await flush();

		const railBtn = container.querySelector<HTMLButtonElement>('[data-inbox-item="I1"]')!;
		const railInput = container.querySelector<HTMLInputElement>("[data-rail-filter]")!;
		const inlineEditable = container.querySelector<HTMLDivElement>("[data-inline-editable]")!;
		const getTextarea = () => container.querySelector<HTMLTextAreaElement>('[data-pane="chat"] textarea')!;

		// 1. Focus on left-rail issue button -> Cmd/Ctrl+V uploads screenshot to I1 draft and focuses composer textarea
		railBtn.focus();
		expect(document.activeElement).toBe(railBtn);
		const shot1 = new File(["png-1"], "from-rail.png", { type: "image/png" });
		let ev!: Event;
		act(() => {
			ev = dispatchPaste(railBtn, { files: [shot1] });
		});
		await flush();
		expect(ev.defaultPrevented).toBe(true);
		expect(document.activeElement).toBe(getTextarea());
		expect(readDraftAttachments(draftKeyForIssue("I1")).map((a) => a.name)).toEqual(["from-rail.png"]);

		// 2. Focus inside same-origin deliverable preview <iframe> (and dynamically added <iframe>) -> routes upload to I1 draft and focuses composer
		act(() => root.render(<WorkbenchFixture showDynamicFrame inertBg />));
		await flush();
		const dynFrame = container.querySelector<HTMLIFrameElement>('[data-preview-frame="dynamic"]')!;
		const frameDoc = dynFrame.contentDocument!;
		frameDoc.body.innerHTML = '<button type="button" id="card-btn">方案卡片</button><input type="text" id="frame-input" />';
		const frameBtn = frameDoc.getElementById("card-btn") as HTMLButtonElement;
		const frameInput = frameDoc.getElementById("frame-input") as HTMLInputElement;

		// Focusing inside an iframe sets activeElement to the iframe and blurs the outer window in browsers.
		dynFrame.focus();
		window.dispatchEvent(new Event("blur"));
		frameBtn.focus();
		const shot2 = new File(["png-2"], "from-iframe.png", { type: "image/png" });
		act(() => {
			ev = dispatchPaste(frameBtn, { files: [shot2] });
		});
		await flush();
		expect(ev.defaultPrevented).toBe(true);
		expect(document.activeElement).toBe(getTextarea());
		expect(readDraftAttachments(draftKeyForIssue("I1")).map((a) => a.name)).toEqual(["from-rail.png", "from-iframe.png"]);

		// 3. Editable input inside same-origin <iframe> or outer search <input> / [contenteditable] must NOT be hijacked
		frameInput.focus();
		act(() => {
			ev = dispatchPaste(frameInput, { files: [new File(["png-skip"], "skip-1.png", { type: "image/png" })] });
		});
		expect(ev.defaultPrevented).toBe(false);

		railInput.focus();
		act(() => {
			ev = dispatchPaste(railInput, { files: [new File(["png-skip"], "skip-2.png", { type: "image/png" })] });
		});
		expect(ev.defaultPrevented).toBe(false);

		Object.defineProperty(inlineEditable, "isContentEditable", { value: true, configurable: true });
		inlineEditable.focus();
		act(() => {
			ev = dispatchPaste(inlineEditable, { files: [new File(["png-skip"], "skip-3.png", { type: "image/png" })] });
		});
		expect(ev.defaultPrevented).toBe(false);
		expect(readDraftAttachments(draftKeyForIssue("I1"))).toHaveLength(2);

		// 4. Switch docked tab to Main Chat, blur focus back to document.body, and paste PDF -> uploads into main draft
		inlineEditable.blur();
		const mainTab = Array.from(container.querySelectorAll<HTMLButtonElement>('[data-pane="chat"] [role="tab"]')).find((b) => b.textContent?.includes("主对话"))!;
		act(() => mainTab.click());
		await flush();
		(document.activeElement as HTMLElement | null)?.blur?.();
		expect(document.activeElement).toBe(document.body);
		const pdf = new File(["%PDF-1.4"], "trace.pdf", { type: "application/pdf" });
		act(() => {
			ev = dispatchPaste(document.body, { files: [pdf], plain: "麻烦结合日志排查" });
		});
		await flush();
		expect(ev.defaultPrevented).toBe(true);
		expect(document.activeElement).toBe(getTextarea());
		expect(getTextarea().value).toBe("麻烦结合日志排查");
		expect(readDraftAttachments(draftKeyForThread("main")).map((a) => a.name)).toEqual(["doc-3.pdf"]);
		expect(readDraftAttachments(draftKeyForIssue("I1"))).toHaveLength(2);
	});

	it("delegates pane-level file drag-and-drop across IssueDetailPane, MessageList, and deliverable preview while blocking accidental browser navigation", async () => {
		const uploadedBatches: string[][] = [];
		function PaneDropFixture() {
			const taRef = useRef<HTMLTextAreaElement>(null);
			const [draft, setDraft] = useState("");
			return (
				<div data-workbench-shell="">
					<aside data-pane="inbox">
						<button type="button" data-inbox-item="I1">I1</button>
					</aside>
					<main data-pane="main">
						<div data-issue-detail-pane="I1">
							<p data-detail-paragraph="">把截图或 PDF 拖到这里</p>
						</div>
					</main>
					<section data-pane="artifacts">
						<iframe title="artifact-drop-frame" data-drop-frame="" />
					</section>
					<aside data-pane="chat" data-chat-pane="">
						<div data-message-scroll="">历史消息流区域</div>
						<ChatComposer
							textareaRef={taRef}
							draft={draft}
							issueTag="#I1"
							error={null}
							onDraftChange={setDraft}
							onUploadFiles={(files) => uploadedBatches.push(files.map((f) => f.name))}
							onSend={() => {}}
						/>
					</aside>
				</div>
			);
		}

		act(() => root.render(<PaneDropFixture />));
		await flush(2);

		const detailPane = container.querySelector<HTMLElement>('[data-issue-detail-pane="I1"]')!;
		const detailPara = container.querySelector<HTMLElement>("[data-detail-paragraph]")!;
		const msgScroll = container.querySelector<HTMLElement>("[data-message-scroll]")!;
		const inboxPane = container.querySelector<HTMLElement>('[data-pane="inbox"]')!;
		const dropFrame = container.querySelector<HTMLIFrameElement>("[data-drop-frame]")!;
		const composer = container.querySelector<HTMLElement>("[data-unified-composer]")!;
		const textarea = container.querySelector<HTMLTextAreaElement>("textarea")!;

		// 1. Drag over & drop on IssueDetailPane -> shows drop hint, prevents default, uploads file, focuses textarea
		const img = new File(["img"], "detail-drop.png", { type: "image/png" });
		const dt1 = makeDataTransfer({ files: [img] });
		let enterEv!: Event;
		let overEv!: Event;
		let dropEv!: Event;
		act(() => {
			enterEv = dispatchDrag(detailPane, "dragenter", dt1);
			dispatchDrag(detailPara, "dragenter", dt1);
			dispatchDrag(detailPane, "dragleave", dt1);
			overEv = dispatchDrag(detailPara, "dragover", dt1);
		});
		expect(enterEv.defaultPrevented).toBe(true);
		expect(overEv.defaultPrevented).toBe(true);
		expect(dt1.dropEffect).toBe("copy");
		expect(composer.hasAttribute("data-composer-dragging")).toBe(true);
		expect(container.querySelector("[data-composer-drop-hint]")?.textContent).toContain("25 MB");

		act(() => {
			dropEv = dispatchDrag(detailPara, "drop", dt1);
		});
		expect(dropEv.defaultPrevented).toBe(true);
		expect(composer.hasAttribute("data-composer-dragging")).toBe(false);
		expect(uploadedBatches).toEqual([["detail-drop.png"]]);
		expect(document.activeElement).toBe(textarea);

		// 2. Drag & drop on MessageList history area and same-origin deliverable <iframe>
		const pdf = new File(["pdf"], "history-trace.pdf", { type: "application/pdf" });
		const dt2 = makeDataTransfer({ files: [pdf] });
		act(() => {
			dispatchDrag(msgScroll, "dragenter", dt2);
			overEv = dispatchDrag(msgScroll, "dragover", dt2);
			dropEv = dispatchDrag(msgScroll, "drop", dt2);
		});
		expect(overEv.defaultPrevented).toBe(true);
		expect(dropEv.defaultPrevented).toBe(true);
		expect(uploadedBatches).toEqual([["detail-drop.png"], ["history-trace.pdf"]]);

		const frameFile = new File(["png"], "preview-drop.png", { type: "image/png" });
		const dt3 = makeDataTransfer({ files: [frameFile] });
		act(() => {
			overEv = dispatchDrag(dropFrame.contentDocument!.body, "dragover", dt3);
			dropEv = dispatchDrag(dropFrame.contentDocument!.body, "drop", dt3);
		});
		expect(overEv.defaultPrevented).toBe(true);
		expect(dropEv.defaultPrevented).toBe(true);
		expect(uploadedBatches).toEqual([["detail-drop.png"], ["history-trace.pdf"], ["preview-drop.png"]]);

		// 3. Accidental drop on left inbox rail still prevents browser file-open navigation without uploading into current draft
		const stray = new File(["png"], "stray-rail.png", { type: "image/png" });
		const dt4 = makeDataTransfer({ files: [stray] });
		act(() => {
			overEv = dispatchDrag(inboxPane, "dragover", dt4);
			dropEv = dispatchDrag(inboxPane, "drop", dt4);
		});
		expect(overEv.defaultPrevented).toBe(true);
		expect(dt4.dropEffect).toBe("none");
		expect(dropEv.defaultPrevented).toBe(true);
		expect(uploadedBatches).toHaveLength(3);
	});

	it("preserves both files/images and accompanying plain text at cursor in ChatComposer and QuickDispatchModal while filtering fake rich-text/spacer images", async () => {
		const realShot = new File(["real-png"], "error-shot.png", { type: "image/png" });
		const zeroByteShot = new File([], "empty.png", { type: "image/png" });

		// 1. Unit checks on extractClipboardUploadFiles
		expect(
			extractClipboardUploadFiles(
				makeDataTransfer({
					files: [realShot],
					plain: "线上报错上下文",
					html: '<div data-ace-line><img src="blob:https://docs.example/1" style="border-width: 0px; min-width: 0; max-width: 100%;" width="960" height="540" /></div><p>线上报错上下文</p>',
				}),
			),
		).toEqual([realShot]);

		expect(
			extractClipboardUploadFiles(
				makeDataTransfer({
					files: [realShot],
					plain: "纯表格单元格",
					html: "<table><tr><td>A1</td><td>B1</td></tr></table>",
				}),
			),
		).toEqual([]);

		expect(
			extractClipboardUploadFiles(
				makeDataTransfer({
					files: [realShot],
					plain: "带单像素追踪图的网页文字",
					html: '<p>带单像素追踪图的网页文字</p><img width="1" height="1" src="https://example.com/p.gif" />',
				}),
			),
		).toEqual([]);

		expect(
			extractClipboardUploadFiles(
				makeDataTransfer({
					files: [realShot],
					plain: "隐藏占位图文字",
					html: '<p>隐藏占位图文字</p><img style="width: 1px; height: 1px; display: none" src="https://example.com/s.png" />',
				}),
			),
		).toEqual([]);

		expect(extractClipboardUploadFiles(makeDataTransfer({ files: [zeroByteShot], plain: "文字", html: '<img src="a.png" />' }))).toEqual([]);

		// 2. ChatComposer cursor-accurate mixed paste: 1x image + text/html(<img ...>) + text/plain, and PDF/multi-image + text/plain
		const composerUploaded: string[][] = [];
		function ComposerHarness() {
			const ref = useRef<HTMLTextAreaElement>(null);
			const [draft, setDraft] = useState("请看 [] 确认");
			return (
				<ChatComposer
					textareaRef={ref}
					draft={draft}
					issueTag={null}
					error={null}
					onDraftChange={setDraft}
					onUploadFiles={(files) => composerUploaded.push(files.map((f) => f.name))}
					onSend={() => {}}
				/>
			);
		}

		act(() => root.render(<ComposerHarness />));
		const textarea = container.querySelector<HTMLTextAreaElement>("textarea")!;
		textarea.focus();
		textarea.setSelectionRange(4, 4); // inside []

		let ev!: Event;
		act(() => {
			ev = dispatchPaste(textarea, {
				files: [realShot],
				plain: "线上报错上下文",
				html: '<p>线上报错上下文</p><img src="https://cdn.example/error-shot.png" />',
			});
		});
		expect(ev.defaultPrevented).toBe(true);
		expect(composerUploaded).toEqual([["error-shot.png"]]);
		expect(textarea.value).toBe("请看 [线上报错上下文] 确认");
		expect(textarea.selectionStart).toBe(11);
		expect(textarea.selectionEnd).toBe(11);

		// PDF + accompanying text replaces current selection without swallowing text
		const pdf = new File(["%PDF"], "trace.pdf", { type: "application/pdf" });
		textarea.setSelectionRange(3, 12); // replace "[线上报错上下文]"
		act(() => {
			ev = dispatchPaste(textarea, {
				files: [pdf],
				plain: "附上 trace.pdf 麻烦重点看第 3 页",
			});
		});
		expect(ev.defaultPrevented).toBe(true);
		expect(composerUploaded).toEqual([["error-shot.png"], ["trace.pdf"]]);
		expect(textarea.value).toBe("请看 附上 trace.pdf 麻烦重点看第 3 页 确认");

		// 3. QuickDispatchModal mixed paste (multi-image + accompanying text at cursor & while target pill is focused)
		const qdUploads: string[] = [];
		const fetchImpl: typeof fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			const file = init?.body as File | undefined;
			if (url.includes("/api/images")) {
				const name = file?.name ?? "image.png";
				qdUploads.push(name);
				return jsonRes({ ok: true, url: `/api/images/${name}` });
			}
			if (url.includes("/api/files")) {
				const name = file?.name ?? "file.pdf";
				qdUploads.push(name);
				return jsonRes({ ok: true, url: `/api/files/${name}`, name });
			}
			return jsonRes({ ok: true });
		});
		const store = makeStore({ openIssues: [makeIssue({ id: "I1", title: "快速派发混合粘贴" })] });

		act(() => {
			root.render(<QuickDispatchModal activeIssueId="I1" store={store} fetchImpl={fetchImpl} listenHostEvents={false} externalRequest={{ seq: 1, prefill: "背景： — 请跟进" }} />);
		});
		await flush(2);

		const qdInput = document.querySelector<HTMLTextAreaElement>("[data-quick-dispatch-input]")!;
		qdInput.focus();
		qdInput.setSelectionRange(3, 3); // right after "背景："

		const imgA = new File(["a"], "before.png", { type: "image/png" });
		const imgB = new File(["b"], "after.png", { type: "image/png" });
		act(() => {
			ev = dispatchPaste(qdInput, {
				files: [imgA, imgB],
				plain: "图一改前、图二改后",
				html: '<img src="a.png" /><img src="b.png" /><p>图一改前、图二改后</p>',
			});
		});
		await flush(3);
		expect(ev.defaultPrevented).toBe(true);
		expect(qdUploads).toEqual(["before.png", "after.png"]);
		expect(qdInput.value).toBe("背景：图一改前、图二改后 — 请跟进");
		expect(qdInput.selectionStart).toBe(12);
		expect(qdInput.selectionEnd).toBe(12);

		// Focus a target pill inside QuickDispatchModal while a background ChatComposer is also mounted -> paste goes exclusively to QuickDispatchModal
		const bgSpy = vi.fn();
		function ModalOverWorkbench() {
			const bgRef = useRef<HTMLTextAreaElement>(null);
			return (
				<>
					<ChatComposer textareaRef={bgRef} draft="" issueTag={null} error={null} onDraftChange={() => {}} onUploadFiles={bgSpy} onSend={() => {}} />
					<QuickDispatchModal activeIssueId="I1" store={store} fetchImpl={fetchImpl} listenHostEvents={false} externalRequest={{ seq: 1, prefill: "背景：图一改前、图二改后 — 请跟进" }} />
				</>
			);
		}
		act(() => root.render(<ModalOverWorkbench />));
		await flush(2);
		const targetPill = document.querySelector<HTMLButtonElement>('[data-quick-dispatch-target="main"]')!;
		targetPill.focus();
		act(() => {
			ev = dispatchPaste(targetPill, { files: [new File(["c"], "pill-focus.png", { type: "image/png" })] });
		});
		await flush(3);
		expect(ev.defaultPrevented).toBe(true);
		expect(qdUploads).toContain("pill-focus.png");
		expect(bgSpy).not.toHaveBeenCalled();
	});
});
