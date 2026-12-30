// @vitest-environment jsdom
import { injectArtifactDraft } from "@/app/artifact-draft.ts";
import type { WireArtifactTab } from "@/core/protocol/types.ts";
import { injectArtifactHostRuntime } from "@/core/security/artifact-host-inject.ts";
import type { DraftRequest } from "@/core/security/frame-bridge.ts";
import { addDraftAnnotation, compileDraftAnnotations } from "@/core/state/artifact-annotations.ts";
import { injectComposerDraft } from "@/core/state/draft-injection.ts";
import { fireEvent } from "@testing-library/react";
import { clearDraft, draftKeyForIssue, flushDraftPersistence, readDraft, readDraftState, writeDraft } from "@/core/state/drafts.ts";
import { ColdCache } from "@/data/cold-cache.ts";
import { SyncStore } from "@/data/sync-store.ts";
import { formatArtifactQuote, resolveArtifactDownloadUrl, resolveArtifactRawUrl } from "@/features/artifacts/artifact-loader.ts";
import { ArtifactsLibraryPage } from "@/features/artifacts/ArtifactsLibraryPage.tsx";
import { ArtifactViewer } from "@/features/artifacts/ArtifactViewer.tsx";
import * as toast from "@/ui/feedback/Toast.tsx";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

async function flush(times = 6): Promise<void> {
	for (let i = 0; i < times; i++) {
		await act(async () => {
			await new Promise((r) => setTimeout(r, 15));
		});
	}
}

function selectNodeText(node: Node, start = 0, end?: number): void {
	const range = document.createRange();
	const textNode = node.nodeType === Node.TEXT_NODE ? node : node.firstChild!;
	const len = (textNode.textContent ?? "").length;
	range.getBoundingClientRect = () => new DOMRect(80, 120, 100, 20);
	range.setStart(textNode, start);
	range.setEnd(textNode, end ?? len);
	const sel = window.getSelection();
	sel?.removeAllRanges();
	sel?.addRange(range);
	document.dispatchEvent(new Event("selectionchange"));
}

describe("Deliverable selection quote, one-click copy, download/export, and library links", () => {
	let container: HTMLDivElement;
	let root: Root;

	beforeEach(() => {
		window.localStorage.clear();
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(() => {
		window.getSelection()?.removeAllRanges();
		act(() => root.unmount());
		container.remove();
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
	});

	it("saves in-memory records through Tauri without blob navigation", async () => {
		const invoke = vi.fn().mockResolvedValue(true);
		vi.stubGlobal("__TAURI_INTERNALS__", { invoke });
		const tab: WireArtifactTab = { id: "record:note1", kind: "record", recordId: "note1", label: "记录" };
		const text = "第一行\n第二行";
		const fetchImpl = async () => Response.json({ text });
		act(() => root.render(<ArtifactViewer tab={tab} cache={new ColdCache()} fetchImpl={fetchImpl} />));
		await flush();
		const downloadBtn = await vi.waitFor(() => {
			const btn = container.querySelector<HTMLButtonElement>("button[data-artifact-download]");
			expect(btn).not.toBeNull();
			return btn!;
		}, { timeout: 5_000 });
		await act(async () => downloadBtn.click());
		// Allow cold dynamic import("@/data/desktop/native-bridge-detect.ts") to settle under high concurrent CPU load
		await vi.waitFor(
			() => expect(invoke).toHaveBeenCalledWith("leaf_desktop_save_text_file", { name: "note1.txt", text }),
			{ timeout: 10_000 },
		);
	});

	it.each(["PREVIEW_TOO_LARGE", "TEXT_DOWNLOAD_TOO_LARGE"])("offers a usable recovery for %s", async (code) => {
		const tab: WireArtifactTab = { id: "big", kind: "md", label: "big.md", path: "deliverables/I4349/big.md" };
		const fetchImpl = async () => Response.json({ ok: false, code, error: "exceeds maximum size" }, { status: 413 });
		act(() => root.render(<ArtifactViewer tab={tab} cache={new ColdCache()} fetchImpl={fetchImpl} />));
		await flush();
		expect(container.textContent).toContain("2 MiB");
		expect(container.textContent).not.toContain("重试");
		const link = container.querySelector("a[data-artifact-download]");
		if (code === "PREVIEW_TOO_LARGE") {
			expect(link?.getAttribute("href")).toContain("/api/deliverables/deliverables%2FI4349%2Fbig.md/1/raw?download=1");
			expect(link?.getAttribute("download")).toBe("big.md");
		} else {
			expect(link).toBeNull();
			expect(container.textContent).toContain(tab.path);
		}
	});

	it("persists a Markdown annotation through reply edits and restores its highlight on reopen", async () => {
		const key = draftKeyForIssue("annotation-review");
		const highlights = new Map<string, Set<Range>>();
		vi.stubGlobal("CSS", { ...globalThis.CSS, highlights });
		vi.stubGlobal("Highlight", Set);
		const tab: WireArtifactTab = { id: "spec", kind: "md", label: "spec.md", path: "deliverables/spec.md" };
		const fetchImpl = async () => new Response("The sample report", { headers: { "content-type": "text/markdown" } });
		const renderViewer = async () => {
			await act(async () => root.render(<ArtifactViewer tab={tab} draftKey={key} cache={new ColdCache()}
				fetchImpl={fetchImpl} onHtmlDraft={req => injectArtifactDraft(req, key)} />));
			await act(async () => { await vi.dynamicImportSettled(); });
		};
		await renderViewer();
		act(() => selectNodeText(container.querySelector("[data-artifact-markdown] p")!, 4, 10));
		await act(async () => document.querySelector<HTMLButtonElement>("[data-artifact-annotation-selection]")!.click());
		const input = container.querySelector<HTMLTextAreaElement>("[data-artifact-annotation-rail] textarea")!;
		fireEvent.change(input, { target: { value: "Check the source" } });
		const batchActions = () => container.querySelectorAll("[data-artifact-annotation-rail] footer button");
		expect(batchActions()).toHaveLength(0);
		fireEvent.keyDown(input, { key: "Enter", ctrlKey: true });
		expect(batchActions()).toHaveLength(2);
		const queued = readDraftState(key).annotations;
		expect(queued).toMatchObject([{ sourceId: tab.path, quote: "sample", comment: "Check the source" }]);
		act(() => { writeDraft(key, "Updated reply"); });
		expect(flushDraftPersistence(key)).toBe(true);
		act(() => root.render(null));
		expect(highlights.size).toBe(0);
		expect(readDraftState(key)).toMatchObject({ text: "Updated reply", annotations: queued });
		await renderViewer();
		expect(container.querySelector("[data-annotation-id]")?.textContent).toContain("Check the source");
		expect(Array.from(highlights.get("leaf-annotation") ?? [], String)).toEqual(["sample"]);
		fireEvent.click(container.querySelector("[data-artifact-annotation-rail] header button")!);
		fireEvent.click(container.querySelector("[data-annotation-capsule]")!);
		expect(container.querySelector("[data-artifact-annotation-rail]")?.classList.contains("hidden")).toBe(false);
		fireEvent.click(container.querySelector("[data-artifact-annotation-rail] footer button:last-child")!);
		expect(readDraftState(key).annotations).toBeUndefined();
		expect(readDraft(key)).toBe("Updated reply");
		expect(highlights.size).toBe(0);
		act(() => { clearDraft(key); });
	});

	it.each([
		{ key: "Escape" },
		{ key: "Enter", ctrlKey: true },
		{ key: "Enter", metaKey: true },
	])("protects the annotation draft from composing and trailing WebKit $key events", async shortcut => {
		const { ArtifactAnnotationRail } = await import("@/ui/artifact/ArtifactAnnotationRail.tsx");
		const save = vi.fn(), cancel = vi.fn(), bubbled = vi.fn();
		const pending = { sourceId: "example.ts", title: "example.ts", kind: "diff", quote: "line" } as const;
		act(() => root.render(<div onKeyDown={bubbled}><ArtifactAnnotationRail annotations={[]} pending={pending}
			onSave={save} onCancel={cancel} /></div>));
		const input = container.querySelector("textarea")!;
		fireEvent.change(input, { target: { value: "修改建议" } });
		const now = vi.spyOn(Date, "now").mockReturnValue(1000);
		fireEvent.compositionStart(input);
		fireEvent.keyDown(input, { ...shortcut, isComposing: true, keyCode: 229 });
		fireEvent.compositionEnd(input);
		now.mockReturnValue(1005);
		fireEvent.keyDown(input, { ...shortcut, isComposing: false });
		expect(input.value).toBe("修改建议");
		expect(bubbled).not.toHaveBeenCalled();
		expect(cancel).not.toHaveBeenCalled();
		expect(save).not.toHaveBeenCalled();
		// Only the trailing key is consumed. An intentional repeat works immediately.
		fireEvent.keyDown(input, shortcut);
		if (shortcut.key === "Escape") expect(cancel).toHaveBeenCalledOnce();
		else expect(save).toHaveBeenCalledWith(expect.objectContaining({ comment: "修改建议" }));
	});

	it("follows preview width at a fixed viewport and keeps the editor through collapse and resize", async () => {
		const { ArtifactAnnotationRail } = await import("@/ui/artifact/ArtifactAnnotationRail.tsx");
		const item = { id: "a", sourceId: "docs/spec.md", title: "spec.md", kind: "text", quote: "term", comment: "Review" } as const;
		let width = 900, resize!: () => void;
		Object.defineProperty(container, "clientWidth", { get: () => width });
		vi.stubGlobal("ResizeObserver", class {
			constructor(callback: () => void) { resize = callback; }
			observe(target: HTMLElement) { expect(target).toBe(container); }
			disconnect() {}
		});
		const render = (pending = false) => act(() => root.render(<ArtifactAnnotationRail annotations={[item]}
			pending={pending ? item : null} onSave={vi.fn()} onCancel={vi.fn()} />));
		const capsule = () => container.querySelector<HTMLButtonElement>("[data-annotation-capsule]");
		render();
		expect(capsule()).toBeNull();
		act(() => { width = 424; resize(); });
		expect(capsule()?.className).toContain("absolute");
		expect(capsule()?.className).not.toContain("fixed");
		fireEvent.click(capsule()!);
		expect(capsule()).toBeNull();
		const row = container.querySelector('[data-annotation-id="a"]')!;
		const actionBtns = [...row.querySelectorAll("button")].slice(1);
		expect(actionBtns).toHaveLength(2);
		for (const btn of actionBtns) {
			expect(btn.className).not.toContain("invisible");
			expect(btn.className).toContain("focus-visible:ring-1");
		}
		fireEvent.click(container.querySelector("header button")!);
		expect(capsule()).toBeTruthy();
		render(true);
		expect(capsule()).toBeNull();
		const input = container.querySelector("textarea")!;
		fireEvent.change(input, { target: { value: "In progress" } });
		fireEvent.click(container.querySelector("header button")!);
		fireEvent.click(capsule()!);
		act(() => { width = 900; resize(); });
		expect(container.querySelector("textarea")?.value).toBe("In progress");
		expect(capsule()).toBeNull();
	});

	it("preserves an IME draft and uses the selected occurrence for the highlight, jump and reply", async () => {
		const key = draftKeyForIssue("repeated-quote");
		const highlights = new Map<string, Set<Range>>();
		vi.stubGlobal("CSS", { ...globalThis.CSS, highlights });
		vi.stubGlobal("Highlight", Set);
		const tab: WireArtifactTab = { id: "spec", kind: "md", label: "spec.md", path: "docs/spec.md" };
		const text = "First **term** in the introduction.\n\n" + "More content. ".repeat(10) + "\n\nLast **term**";
		await act(async () => root.render(<ArtifactViewer tab={tab} draftKey={key} cache={new ColdCache()}
			fetchImpl={async () => new Response(text)} onHtmlDraft={req => injectArtifactDraft(req, key)} />));
		await act(async () => { await vi.dynamicImportSettled(); });
		const last = container.querySelectorAll<HTMLElement>("[data-artifact-markdown] strong")[1]!;
		last.scrollIntoView = vi.fn();
		act(() => selectNodeText(last));
		fireEvent.click(document.querySelector("[data-artifact-annotation-selection]")!);
		const input = container.querySelector<HTMLTextAreaElement>("[data-artifact-annotation-rail] textarea")!;
		fireEvent.change(input, { target: { value: "Review this occurrence" } });
		fireEvent.keyDown(input, { key: "Escape", isComposing: true });
		fireEvent.keyDown(input, { key: "Escape", keyCode: 229 });
		fireEvent.keyDown(input, { key: "Enter", ctrlKey: true, isComposing: true });
		expect(container.querySelector("textarea")).toBe(input);
		expect(input.value).toBe("Review this occurrence");
		fireEvent.keyDown(input, { key: "Enter", ctrlKey: true });
		const [item] = readDraftState(key).annotations!;
		expect(item!.beforeText).toMatch(/Last$/);
		expect(item!.afterText).toBeUndefined();
		expect([...highlights.get("leaf-annotation")!][0]!.startContainer).toBe(last.firstChild);
		fireEvent.click(container.querySelector("[data-annotation-id]")!);
		expect(last.scrollIntoView).toHaveBeenCalledOnce();
		fireEvent.click(container.querySelector("[data-artifact-annotation-rail] footer button")!);
		expect(readDraft(key)).toContain("Last");
		expect(readDraft(key)).not.toContain("introduction");
		act(() => { clearDraft(key); });
	});

	it("routes only card selections and attributes each source independently of the active tab", async () => {
		const key = draftKeyForIssue("mixed-sources"), onRefClick = vi.fn();
		const html = { id: "report", sourceId: "/deliverables/report.html", title: "report.html", quote: "Report", kind: "text", comment: "Update" } as const;
		const diff = { id: "patch", sourceId: "src/name#2.ts", title: "name#2.ts", quote: "change", kind: "diff", lineStart: 42, comment: "Explain" } as const;
		expect(compileDraftAnnotations("spec.md", [html])).toMatch(/^关于「report.html」的 1 条批注：/);
		expect(compileDraftAnnotations("spec.md", [html, diff])).toMatch(/^关于本单的 2 条批注：[\s\S]*report\.html[\s\S]*src\/name#2\.ts L42/);
		const tab: WireArtifactTab = { id: "spec", kind: "md", label: "spec.md", path: "docs/spec.md" };
		addDraftAnnotation(key, html);
		addDraftAnnotation(key, diff);
		await act(async () => root.render(<ArtifactViewer tab={tab} draftKey={key} cache={new ColdCache()}
			fetchImpl={async () => new Response("Spec")} onRefClick={onRefClick} />));
		await act(async () => { await vi.dynamicImportSettled(); });
		const row = container.querySelector('[data-annotation-id="patch"]')!;
		expect(row.querySelector("span[title]")?.getAttribute("title")).toBe(diff.title);
		const [select, edit, remove] = row.querySelectorAll("button");
		fireEvent.click(edit!);
		expect(container.querySelector("textarea")?.value).toBe(diff.comment);
		fireEvent.keyDown(container.querySelector("textarea")!, { key: "Escape" });
		expect(onRefClick).not.toHaveBeenCalled();
		fireEvent.click(select!);
		expect(onRefClick).toHaveBeenCalledExactlyOnceWith("src/name%232.ts");
		fireEvent.click(remove!);
		expect(onRefClick).toHaveBeenCalledOnce();
		expect(readDraftState(key).annotations).toEqual([html]);
		fireEvent.click(container.querySelector('[data-annotation-id="report"]')!);
		expect(onRefClick).toHaveBeenLastCalledWith(html.sourceId);
		act(() => { clearDraft(key); });
	});

	it("quotes Chinese selection strictly inside Markdown viewer non-destructively into issue draft and clears on switch", async () => {
		const cache = new ColdCache();
		const issueKey = draftKeyForIssue("I3831");
		clearDraft(issueKey);
		writeDraft(issueKey, "先保留这段已有草稿");

		const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
			const url = String(input);
			if (url.includes("spec.md")) {
				return new Response("第一段：验证交付物划词批注回工单对话。", { status: 200, headers: { "content-type": "text/markdown" } });
			}
			return new Response("另一份文档正文内容。", { status: 200, headers: { "content-type": "text/markdown" } });
		}) as unknown as typeof fetch;

		const tabA: WireArtifactTab = { id: "t-a", kind: "md", label: "spec.md", path: "deliverables/I3831/spec.md" };
		const tabB: WireArtifactTab = { id: "t-b", kind: "md", label: "other.md", path: "deliverables/I3831/other.md" };

		const handleDraft = (req: DraftRequest) => injectArtifactDraft(req, issueKey);
		const showToast = vi.spyOn(toast, "showToast").mockReturnValue("");

		const outside = document.createElement("p");
		outside.textContent = "外部区域文本";
		document.body.appendChild(outside);

		try {
			act(() => root.render(<ArtifactViewer tab={tabA} issueId="I3831" cache={cache} fetchImpl={fetchImpl} onHtmlDraft={handleDraft} />));
			await flush();

			// Selection outside viewer must NOT show quote button
			act(() => selectNodeText(outside));
			expect(document.querySelector("[data-artifact-quote-selection]")).toBeNull();

			// Selection inside viewer enables quote button
			const mdParagraph = container.querySelector("[data-artifact-markdown] p")!;
			act(() => selectNodeText(mdParagraph, 4, 18));
			const quoteBtn = document.querySelector("[data-artifact-quote-selection]") as HTMLButtonElement | null;
			expect(quoteBtn).not.toBeNull();
			expect(quoteBtn?.textContent).toBe("引用追问");
			expect(quoteBtn?.closest("[data-artifact-actions]")).toBeNull();
			expect(quoteBtn?.parentElement?.classList.contains("fixed")).toBe(true);
			expect(quoteBtn?.parentElement?.querySelector("[data-artifact-annotation-selection]")).not.toBeNull();

			// Clicking appends source filename + quoted text without clobbering existing draft
			act(() => quoteBtn!.click());
			await flush();
			const draft = readDraft(issueKey);
			expect(draft).toContain("先保留这段已有草稿");
			expect(draft).toContain("spec.md");
			expect(draft).toContain("验证交付物划词批注回工单对话");

			// the same selection toggles only its own intact quote.
			const quoteAgain = async () => {
				act(() => selectNodeText(mdParagraph, 4, 18));
				await act(async () => document.querySelector<HTMLButtonElement>("[data-artifact-quote-selection]")!.click());
			};
			await quoteAgain();
			expect(readDraft(issueKey)).toBe("先保留这段已有草稿");
			expect(showToast).toHaveBeenLastCalledWith(expect.objectContaining({ message: expect.stringContaining("取消") }));
			await quoteAgain();
			const edited = draft.replace("验证交付物", "手动改写");
			writeDraft(issueKey, edited);
			await quoteAgain();
			expect(readDraft(issueKey)).toBe(edited);
			expect(showToast).toHaveBeenLastCalledWith(expect.objectContaining({ message: expect.stringContaining("保留") }));

			// Re-select then switch document -> selection clears
			act(() => selectNodeText(mdParagraph, 0, 6));
			expect(document.querySelector("[data-artifact-quote-selection]")).not.toBeNull();
			act(() => root.render(<ArtifactViewer tab={tabB} issueId="I3831" cache={cache} fetchImpl={fetchImpl} onHtmlDraft={handleDraft} />));
			await flush();
			expect(document.querySelector("[data-artifact-quote-selection]")).toBeNull();
		} finally {
			outside.remove();
		}
	});

	it.each([16_000, 16_005])("quotes a %i-unit decision with matching draft and toast", async (length) => {
		const showToast = vi.spyOn(toast, "showToast").mockReturnValue("");
		const decision = "决议：批准发布（已撤销）";
		const excerpt = "甲".repeat(length - decision.length) + decision;
		const tab: WireArtifactTab = { id: "spec", kind: "md", label: "spec.md", path: "deliverables/I3831/spec.md" };
		const key = draftKeyForIssue("I3831");
		clearDraft(key);
		act(() => root.render(<ArtifactViewer tab={tab} issueId="I3831" cache={new ColdCache()}
			fetchImpl={async () => new Response(excerpt, { headers: { "content-type": "text/markdown" } })}
			onHtmlDraft={(req) => {
				injectComposerDraft(key, req.text, req.mode, req.sourceId);
				return { ok: true, status: "appended" };
			}} />));
		await flush();
		act(() => selectNodeText(container.querySelector("[data-artifact-markdown] p")!));
		await act(async () => document.querySelector<HTMLButtonElement>("[data-artifact-quote-selection]")!.click());

		const body = length === 16_000 ? excerpt : excerpt.slice(0, 16_000) + "…（选区过长，后续内容已截断）";
		expect(readDraft(key)).toBe(`关于交付物「spec.md」中的这段内容：\n> ${body}\n`);
		expect(showToast).toHaveBeenCalledExactlyOnceWith(length === 16_000
			? { tone: "ok", message: "已加入工单草稿" }
			: { tone: "warn", message: expect.stringContaining("选区过长，引用已截断") });
	});

	it("keeps surrogate pairs intact at the quote limit", () => {
		const prefix = "甲".repeat(15_999);
		expect(formatArtifactQuote("spec.md", prefix + "😀后文")).toBe(
			`关于交付物「spec.md」中的这段内容：\n> ${prefix}…（选区过长，后续内容已截断）\n`,
		);
	});

	it("displays and copies distinct GBK payment decisions from a raw CSV", async () => {
		const writeText = vi.fn(async () => undefined);
		Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
		const tab: WireArtifactTab = { id: "payments", kind: "csv", label: "payments.csv", url: "/api/deliverables/payments.csv/1/raw" };
		const bytes = new Uint8Array([
			...new TextEncoder().encode("ID,Decision\nA,"), 0xb2, 0xbb, 0xd7, 0xbc, 0xb8, 0xb6, 0xbf, 0xee,
			...new TextEncoder().encode("\nB,"), 0xc5, 0xfa, 0xd7, 0xbc, 0xb8, 0xb6, 0xbf, 0xee,
		]);
		const fetchImpl = async () => new Response(bytes, { headers: { "content-type": "text/csv; charset=gb18030" } });
		act(() => root.render(<ArtifactViewer tab={tab} cache={new ColdCache()} fetchImpl={fetchImpl} />));
		await flush();
		expect(container.textContent).toContain("不准付款");
		expect(container.textContent).toContain("批准付款");
		act(() => container.querySelector<HTMLButtonElement>("[data-artifact-copy]")!.click());
		await flush();
		expect(writeText).toHaveBeenCalledWith("ID,Decision\nA,不准付款\nB,批准付款");
	});

	it("copies full un-truncated CSV (>500 rows) and raw HTML (never injected /page), and handles clipboard failure gracefully", async () => {
		const cache = new ColdCache();
		const writeText = vi.fn(async (_text: string) => undefined);
		Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });

		// CSV with 520 rows (> 500 preview cap)
		const csvRows = ["id,name", ...Array.from({ length: 520 }, (_, i) => `${i + 1},row-${i + 1}`)];
		const fullCsv = csvRows.join("\n");
		const rawHtml = "<!doctype html><html><body><h1>原始报告</h1></body></html>";
		const fetchedUrls: string[] = [];

		const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
			const url = String(input);
			fetchedUrls.push(url);
			if (url.includes("data.csv")) return new Response(fullCsv, { status: 200, headers: { "content-type": "text/csv" } });
			if (url.includes("/raw")) return new Response(rawHtml, { status: 200, headers: { "content-type": "text/html; charset=utf-8" } });
			if (url.includes("/page")) return new Response("<html><body><script>/* injected */</script><h1>页面</h1></body></html>", { status: 200, headers: { "content-type": "text/html" } });
			return new Response("not found", { status: 404 });
		}) as unknown as typeof fetch;

		const csvTab: WireArtifactTab = {
			id: "t-csv", kind: "csv", label: "data.csv",
			path: "deliverables/I3831/data.csv",
			url: "/api/deliverables/deliverables%2FI3831%2Fdata.csv/3/raw",
		};
		act(() => root.render(<ArtifactViewer tab={csvTab} cache={cache} fetchImpl={fetchImpl} />));
		await flush();

		// Download link preserves version :v=3 and appends ?download=1
		const dlLink = container.querySelector("[data-artifact-download]") as HTMLAnchorElement;
		expect(dlLink.getAttribute("href")).toBe("/api/deliverables/deliverables%2FI3831%2Fdata.csv/3/raw?download=1");
		expect(dlLink.getAttribute("download")).toBe("data.csv");

		// Copy CSV copies ALL 520 rows, not truncated 500 preview
		act(() => (container.querySelector("[data-artifact-copy]") as HTMLButtonElement).click());
		await flush();
		expect(writeText).toHaveBeenCalledWith(fullCsv);

		// HTML artifact copy fetches /raw (never injected /page)
		const htmlTab: WireArtifactTab = {
			id: "t-html", kind: "html", label: "report.html",
			path: "deliverables/I3831/report.html",
			url: "/api/deliverables/deliverables%2FI3831%2Freport.html/5/page",
		};
		act(() => root.render(<ArtifactViewer tab={htmlTab} cache={cache} fetchImpl={fetchImpl} />));
		await flush();

		const htmlDl = container.querySelector("[data-artifact-download]") as HTMLAnchorElement;
		expect(htmlDl.getAttribute("href")).toBe("/api/deliverables/deliverables%2FI3831%2Freport.html/5/raw?download=1");

		act(() => (container.querySelector("[data-artifact-copy]") as HTMLButtonElement).click());
		await flush();
		expect(fetchedUrls.some((u) => u.endsWith("/5/raw"))).toBe(true);
		expect(writeText).toHaveBeenLastCalledWith("原始报告");

		// Clipboard permission denied: download remains available and no crash
		writeText.mockRejectedValueOnce(new Error("NotAllowedError"));
		act(() => (container.querySelector("[data-artifact-copy]") as HTMLButtonElement).click());
		await flush();
		expect(container.querySelector("[data-artifact-download]")).not.toBeNull();
	});

	it("hides copy button for images and resolves raw/download URLs safely for deliverables and message files", async () => {
		const cache = new ColdCache();
		const fetchImpl = vi.fn(async () => new Response(null, { status: 200 })) as unknown as typeof fetch;
		const imgTab: WireArtifactTab = {
			id: "t-img", kind: "image", label: "chart.png",
			path: "deliverables/I3831/chart.png",
			url: "/api/deliverables/deliverables%2FI3831%2Fchart.png/2/raw",
		};
		act(() => root.render(<ArtifactViewer tab={imgTab} cache={cache} fetchImpl={fetchImpl} />));
		await flush();

		expect(container.querySelector("[data-artifact-copy]")).toBeNull();
		const dl = container.querySelector("[data-artifact-download]") as HTMLAnchorElement;
		expect(dl.getAttribute("href")).toBe("/api/deliverables/deliverables%2FI3831%2Fchart.png/2/raw?download=1");

		// URL helper checks
		expect(resolveArtifactRawUrl({ id: "1", kind: "html", label: "a.html", url: "/api/deliverables/a.html/4/page" })).toBe("/api/deliverables/a.html/4/raw");
		expect(resolveArtifactDownloadUrl({ id: "2", kind: "html", label: "a.html", url: "/api/files/f-123" })).toBe("/api/files/f-123");
		expect(formatArtifactQuote("report.md", "第一行\n第二行")).toBe("关于交付物「report.md」中的这段内容：\n> 第一行\n> 第二行\n");
	});

	it("offers the matching issue link only for issue-owned artifacts and has no reply field", async () => {
		const cache = new ColdCache();
		const store = new SyncStore();
		const items = [
			{ id: "a1", path: "deliverables/I100/doc1.md", name: "doc1.md", label: "doc1.md", kind: "md", issueId: "I100", issueTitle: "工单100", issueStatus: "doing", projectId: null, updatedAt: Date.now() },
			{ id: "a2", path: "deliverables/I200/doc2.md", name: "doc2.md", label: "doc2.md", kind: "md", issueId: "I200", issueTitle: "工单200", issueStatus: "doing", projectId: null, updatedAt: Date.now() },
			{ id: "a3", path: "deliverables/unowned.md", name: "unowned.md", label: "unowned.md", kind: "md", issueId: "", issueTitle: "", issueStatus: "", projectId: null, updatedAt: Date.now() },
		];
		const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
			const url = String(input);
			if (url.startsWith("/api/artifacts")) return new Response(JSON.stringify({ items }), { status: 200, headers: { "content-type": "application/json" } });
			return new Response("正文内容用于测试", { status: 200, headers: { "content-type": "text/markdown" } });
		}) as unknown as typeof fetch;

		const onDraft = vi.fn(() => ({ ok: true as const, status: "appended" as const }));
		act(() => {
			root.render(
				<ArtifactsLibraryPage
					cache={cache}
					store={store}
					fetchImpl={fetchImpl}
					onHtmlDraft={onDraft}
					onOpenIssue={vi.fn()} />
			);
		});
		await flush();

		expect(container.querySelector('[data-artifact-open-issue="I100"]')).not.toBeNull();
		expect(container.querySelector("textarea")).toBeNull();
		act(() => (container.querySelector('[data-artifact-library-item="deliverables/I200/doc2.md"]') as HTMLButtonElement).click());
		await flush();
		expect(container.querySelector('[data-artifact-open-issue="I200"]')).not.toBeNull();
		expect(container.querySelector('[data-artifact-open-issue="I100"]')).toBeNull();
		expect(container.querySelector("textarea")).toBeNull();
		act(() => (container.querySelector('[data-artifact-library-item="deliverables/unowned.md"]') as HTMLButtonElement).click());
		await flush();
		expect(container.querySelector("[data-artifact-open-issue]")).toBeNull();
		expect(container.querySelector("[data-artifact-copy]")).not.toBeNull();
		expect(container.querySelector("[data-artifact-download]")).not.toBeNull();
		const p = container.querySelector("[data-artifact-markdown] p")!;
		act(() => selectNodeText(p));
		expect(document.querySelector("[data-artifact-quote-selection]")).toBeNull();
	});

	it("injects sandboxed HTML selection quote runtime and binds parent filename + issueId via FrameHost bridge", async () => {
		const injected = injectArtifactHostRuntime("<!doctype html><html><body><p>HTML 选区文本</p></body></html>", {
			baseHref: "http://localhost:3000/api/deliverables/deliverables%2FI3831%2Fpage.html/1/page",
		});
		expect(injected).toContain("data-leaf-sel-quote");
		expect(injected).toContain("引用追问");

		// Verify FrameHost bridge honors quote: true with user gesture + focus and binds parent filename + issueId
		const cache = new ColdCache();
		const fetchImpl = vi.fn(async () => new Response("<!doctype html><html><body><p>HTML 报告</p></body></html>", {
			status: 200,
			headers: { "content-type": "text/html" },
		})) as unknown as typeof fetch;

		const received: DraftRequest[] = [];
		const htmlTab: WireArtifactTab = {
			id: "t-html-q", kind: "html", label: "weekly.html",
			path: "deliverables/I3831/weekly.html",
			url: "/api/deliverables/deliverables%2FI3831%2Fweekly.html/1/page",
		};
		act(() => {
			root.render(
				<ArtifactViewer
					tab={htmlTab}
					issueId="I3831"
					cache={cache}
					fetchImpl={fetchImpl}
					onHtmlDraft={(req) => { received.push(req); return { ok: true, status: "appended" }; }}
				/>,
			);
		});
		await flush();

		const iframe = container.querySelector("iframe") as HTMLIFrameElement;
		expect(iframe.getAttribute("sandbox")).toBe("allow-scripts allow-downloads");
		expect(iframe.getAttribute("referrerpolicy")).toBe("no-referrer");

		// Simulate challenge handshake on iframe load
		let challengeKey = "";
		let challengeCap = "";
		const postedToFrame: unknown[] = [];
		const fakeWin = {
			postMessage: vi.fn((msg: Record<string, unknown>) => {
				postedToFrame.push(msg);
				if (msg?.leaf === "challenge") {
					challengeKey = String(msg.key);
					challengeCap = String(msg.cap);
				}
			}),
		};
		Object.defineProperty(iframe, "contentWindow", { value: fakeWin, configurable: true });
		act(() => { iframe.dispatchEvent(new Event("load")); });
		expect(challengeKey.length).toBeGreaterThan(0);

		// Without userActivation, FrameHost MUST fail-closed and reject with no_user_gesture
		Object.defineProperty(document, "activeElement", { value: iframe, configurable: true });
		Object.defineProperty(navigator, "userActivation", { value: { isActive: false }, configurable: true });
		act(() => {
			window.dispatchEvent(new MessageEvent("message", {
				source: fakeWin as unknown as Window,
				origin: "null",
				data: { leaf: "draft", id: "q-denied", key: challengeKey, cap: challengeCap, text: "无手势尝试", mode: "append", quote: true },
			}));
		});
		await flush();
		expect(received).toHaveLength(0);
		expect(postedToFrame.some((m) => (m as { id?: string; error?: string }).id === "q-denied" && (m as { error?: string }).error === "no_user_gesture")).toBe(true);

		// With active user gesture + focused iframe, authenticated quote draft binds parent filename + issueId
		Object.defineProperty(navigator, "userActivation", { value: { isActive: true }, configurable: true });
		act(() => {
			window.dispatchEvent(new MessageEvent("message", {
				source: fakeWin as unknown as Window,
				origin: "null",
				data: { leaf: "draft", id: "q-1", key: challengeKey, cap: challengeCap, text: "来自沙箱 HTML 的关键结论", mode: "append", quote: true },
			}));
		});
		await flush();

		expect(received).toHaveLength(1);
		expect(received[0]?.issueId).toBe("I3831");
		expect(received[0]?.mode).toBe("append");
		expect(received[0]?.text).toContain("weekly.html");
		expect(received[0]?.text).toContain("> 来自沙箱 HTML 的关键结论");

		const key = draftKeyForIssue(received[0]!.issueId!);
		act(() => {
			addDraftAnnotation(key, { id: "other", title: "other.md", kind: "text", sourceId: "other.md", quote: "Other document", comment: "Private comment" });
			window.dispatchEvent(new MessageEvent("message", {
				source: fakeWin as unknown as Window, origin: "null",
				data: { leaf: "annotate", id: "ann", key: challengeKey, cap: challengeCap, text: "Report excerpt" },
			}));
		});
		const annotationInput = container.querySelector<HTMLTextAreaElement>("[data-artifact-annotation-rail] textarea")!;
		fireEvent.change(annotationInput, { target: { value: "Private comment" } });
		fireEvent.keyDown(annotationInput, { key: "Enter", ctrlKey: true });
		act(() => { writeDraft(key, "Private reply"); });
		const items = readDraftState(key).annotations!;
		expect(items).toHaveLength(2);
		expect(items[1]).toMatchObject({ sourceId: `/${htmlTab.path}`, comment: "Private comment", quote: "Report excerpt" });
		expect(postedToFrame).toContainEqual(expect.objectContaining({
			leaf: "annotationSync", items: [{ id: items[1]!.id, quote: "Report excerpt" }],
		}));
		expect(JSON.stringify(postedToFrame)).not.toMatch(/Other document|Private comment|Private reply/);
		fireEvent.click(container.querySelectorAll("[data-annotation-id]")[1]!);
		expect(postedToFrame).toContainEqual(expect.objectContaining({ leaf: "findText", text: "Report excerpt" }));
		act(() => { clearDraft(key); });
	});

	it("replaces an edited annotation in place on repeated pack while keeping user prefix/suffix and distinct annotations", async () => {
		const key = draftKeyForIssue("annotation-edit-reinject");
		clearDraft(key);
		writeDraft(key, "请按下面意见修改：");
		const tab: WireArtifactTab = { id: "schedule", kind: "md", label: "schedule.md", path: "deliverables/schedule.md" };
		const fetchImpl = async () => new Response("发布窗口定在周三上午，并同步更新变更日志。", { headers: { "content-type": "text/markdown" } });
		await act(async () => root.render(<ArtifactViewer tab={tab} draftKey={key} cache={new ColdCache()}
			fetchImpl={fetchImpl} onHtmlDraft={req => injectArtifactDraft(req, key)} />));
		await act(async () => { await vi.dynamicImportSettled(); });

		const paragraph = container.querySelector("[data-artifact-markdown] p")!;
		act(() => selectNodeText(paragraph, 0, 8));
		fireEvent.click(document.querySelector("[data-artifact-annotation-selection]")!);
		const input = container.querySelector<HTMLTextAreaElement>("[data-artifact-annotation-rail] textarea")!;
		fireEvent.change(input, { target: { value: "改为周一" } });
		fireEvent.keyDown(input, { key: "Enter", ctrlKey: true });

		const packButton = () => container.querySelector<HTMLButtonElement>("[data-artifact-annotation-rail] footer button")!;
		fireEvent.click(packButton());
		expect(readDraft(key)).toContain("请按下面意见修改：");
		expect(readDraft(key)).toContain("改为周一");

		// User appends a manual closing line after the injected annotation block.
		writeDraft(key, `${readDraft(key)}\n\n改完后请发我复核。`);

		// Edit the same annotation and click pack again: must replace in place with zero stale wording.
		const editButton = container.querySelectorAll<HTMLButtonElement>("[data-annotation-id] button")[1]!;
		fireEvent.click(editButton);
		const editInput = container.querySelector<HTMLTextAreaElement>("[data-artifact-annotation-rail] textarea")!;
		expect(editInput.value).toBe("改为周一");
		fireEvent.change(editInput, { target: { value: "改为周五" } });
		fireEvent.keyDown(editInput, { key: "Enter", ctrlKey: true });
		fireEvent.click(packButton());

		const updatedDraft = readDraft(key);
		expect(updatedDraft).toContain("请按下面意见修改：");
		expect(updatedDraft).toContain("改为周五");
		expect(updatedDraft).not.toContain("改为周一");
		expect(updatedDraft).toContain("改完后请发我复核。");
		expect(updatedDraft.indexOf("请按下面意见修改：")).toBeLessThan(updatedDraft.indexOf("改为周五"));
		expect(updatedDraft.indexOf("改为周五")).toBeLessThan(updatedDraft.indexOf("改完后请发我复核。"));

		// Clear rail, add a separate annotation, and pack: earlier packed block remains intact.
		fireEvent.click(container.querySelector<HTMLButtonElement>("[data-artifact-annotation-rail] footer button:last-child")!);
		act(() => selectNodeText(paragraph, 10, 18));
		fireEvent.click(document.querySelector("[data-artifact-annotation-selection]")!);
		const secondInput = container.querySelector<HTMLTextAreaElement>("[data-artifact-annotation-rail] textarea")!;
		fireEvent.change(secondInput, { target: { value: "补充回滚步骤" } });
		fireEvent.keyDown(secondInput, { key: "Enter", ctrlKey: true });
		fireEvent.click(packButton());

		const combinedDraft = readDraft(key);
		expect(combinedDraft).toContain("改为周五");
		expect(combinedDraft).toContain("改完后请发我复核。");
		expect(combinedDraft).toContain("补充回滚步骤");
		act(() => { clearDraft(key); });
	});
});
