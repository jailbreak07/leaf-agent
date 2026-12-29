// @vitest-environment jsdom
import { act } from "react";
import { flushLazy } from "../helpers/dom.ts";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { coldCache, ColdCache } from "@/data/cold-cache.ts";
import { SyncStore } from "@/data/sync-store.ts";
import { IssueDetailPane } from "@/features/issue/IssueDetailPane.tsx";
import { openRefTarget } from "@/features/workbench/open-ref.ts";
import { WorkbenchShell } from "@/features/workbench/WorkbenchShell.tsx";
import { MarkdownView } from "@/ui/markdown/MarkdownView.tsx";

const flush = async (ticks = 6) => {
	for (let i = 0; i < ticks; i += 1) {
		await act(async () => {
			await Promise.resolve();
		});
	}
};

describe("attachment previews and 404 issue empty state", () => {
	let container: HTMLDivElement;
	let root: Root;

	beforeEach(() => {
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
		coldCache.clear();
	});

	afterEach(() => {
		act(() => {
			root.unmount();
		});
		container.remove();
		coldCache.clear();
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
	});

	async function preview(ext: string, response: Response) {
		vi.stubGlobal("fetch", vi.fn(async () => response));
		act(() => root.render(<MarkdownView source={`[report.${ext}](/api/files/report)`} />));
		await act(async () => { container.querySelector<HTMLButtonElement>("[data-upload-preview-trigger]")!.click(); });
		return document.querySelector<HTMLDialogElement>('[data-dialog-kind="attachment-preview"]')!;
	}

	it("allows local choices in a read-only HTML attachment after the theme handshake", async () => {
		const dialog = await preview("html", new Response("<button aria-pressed='false'>选项</button>"));
		await flushLazy(() => !!dialog.querySelector("iframe"));
		const frame = dialog.querySelector("iframe")!;
		const child = frame.contentWindow as Window & {
			Function: FunctionConstructor; MessageEvent: typeof MessageEvent;
			leafBridge: { isConnected(): boolean; setDraft(text: string): Promise<unknown> };
		};
		const doc = new DOMParser().parseFromString(frame.srcdoc, "text/html");
		const post = vi.spyOn(child.parent, "postMessage").mockImplementation(() => {});
		vi.spyOn(child, "postMessage").mockImplementation(data => {
			child.dispatchEvent(new child.MessageEvent("message", { source: child.parent, data }));
		});
		new child.Function(doc.querySelector("script[data-leaf-artifact-bridge]")!.textContent!)();
		act(() => frame.dispatchEvent(new Event("load")));
		expect(child.document.documentElement.dataset.leafEmbedded).toBe("1");
		expect(child.leafBridge.isConnected()).toBe(false);
		expect(dialog.textContent).toContain("只读");
		await expect(child.leafBridge.setDraft("选项")).resolves.toMatchObject({ ok: false });
		expect(post.mock.calls.map(([msg]) => msg.leaf)).not.toContain("reply");
	});

	it.each(["md", "log", "json", "csv", "html"])("rejects large .%s files before reading and keeps the download link",
		async ext => {
		const pull = vi.fn(), cancel = vi.fn();
		const stream = new ReadableStream({ pull, cancel }, { highWaterMark: 0 });
		const dialog = await preview(ext, new Response(stream, { headers: { "content-length": String(4 * 1024 * 1024) } }));
		expect(pull).not.toHaveBeenCalled();
		expect(cancel).toHaveBeenCalledOnce();
		expect(dialog.textContent).toContain("附件过大");
		expect(dialog.querySelector("[data-upload-preview-body], [data-preview-source-toggle]")).toBeNull();
		expect(dialog.querySelector("[data-preview-download]")?.getAttribute("href")).toBe("/api/files/report?download=1");
	});

	it.each(["md", "log"])("stops the .%s stream even with missing or understated Content-Length", async ext => {
		const cancel = vi.fn(), chunk = new Uint8Array(128 * 1024);
		const pull = vi.fn((controller: ReadableStreamDefaultController) => {
			if (pull.mock.calls.length > 18) controller.close();
			else controller.enqueue(chunk);
		});
		const response = new Response(new ReadableStream({ pull, cancel }, { highWaterMark: 0 }),
			ext === "md" ? undefined : { headers: { "content-length": "100" } });
		const dialog = await preview(ext, response);
		expect(dialog.textContent).toContain("附件过大");
		expect(pull).toHaveBeenCalledTimes(ext === "md" ? 2 : 17);
		expect(cancel).toHaveBeenCalledOnce();
		expect(dialog.querySelector("[data-upload-preview-body]")).toBeNull();
	});

	it("preserves the declared charset across split multibyte characters", async () => {
		const dialog = await preview("txt", new Response(new ReadableStream({
			start(controller) {
				controller.enqueue(new Uint8Array([0x2d]));
				controller.enqueue(new Uint8Array([0x4e]));
				controller.close();
			},
		}), { headers: { "content-type": "text/plain; charset=utf-16le" } }));
		expect(dialog.querySelector("pre")?.textContent).toBe("中");
	});

	it("opens an image lightbox with zoom toggle, original link, and download link when clicking a Markdown image", () => {
		act(() => {
			root.render(<MarkdownView source="![sample-image.png](/api/images/img-123)" />);
		});

		const trigger = container.querySelector<HTMLButtonElement>("[data-md-image-trigger]");
		expect(trigger).not.toBeNull();
		expect(document.querySelector('[data-dialog-kind="image-lightbox"]')).toBeNull();

		act(() => {
			trigger!.click();
		});

		const dialog = document.querySelector<HTMLDialogElement>('[data-dialog-kind="image-lightbox"]');
		expect(dialog).not.toBeNull();
		const img = dialog!.querySelector<HTMLImageElement>("[data-lightbox-img]");
		expect(img?.getAttribute("src")).toBe("/api/images/img-123");
		expect(img?.getAttribute("data-lightbox-scale")).toBe("fit");

		expect(img?.classList.contains("m-auto")).toBe(true);
		expect(img?.parentElement?.className).not.toMatch(/items-center|justify-center/);
		const originalLink = dialog!.querySelector<HTMLAnchorElement>("[data-lightbox-original]");
		expect(originalLink?.getAttribute("href")).toBe("/api/images/img-123");
		expect(originalLink?.getAttribute("target")).toBe("_blank");

		const downloadLink = dialog!.querySelector<HTMLAnchorElement>("[data-lightbox-download]");
		expect(downloadLink?.getAttribute("href")).toBe("/api/images/img-123?download=1");
		expect(downloadLink?.getAttribute("download")).toBe("sample-image.png");

		const zoomBtn = dialog!.querySelector<HTMLButtonElement>("[data-lightbox-zoom]");
		act(() => {
			zoomBtn!.click();
		});
		expect(img?.getAttribute("data-lightbox-scale")).toBe("actual");
		expect(img?.classList.contains("m-auto")).toBe(false);
		expect(img?.classList.contains("shrink-0")).toBe(true);
		expect(img?.style.transform).toBe("scale(1)");
		expect(img?.style.transformOrigin).toBe("left top");
		act(() => zoomBtn!.click());
		expect(img?.getAttribute("data-lightbox-scale")).toBe("fit");
		act(() => { img!.dispatchEvent(new MouseEvent("dblclick", { bubbles: true })); });
		expect(img?.getAttribute("data-lightbox-scale")).toBe("actual");
		act(() => { img!.dispatchEvent(new Event("error")); });
		expect(dialog!.querySelector("[data-lightbox-error]")?.classList.contains("m-auto")).toBe(true);
	});

	it("does not wrap images inside anchor links with a nested lightbox button", () => {
		act(() => {
			root.render(<MarkdownView source="[![badge](/api/images/badge.png)](https://example.com)" />);
		});
		expect(container.querySelector("[data-md-image-trigger]")).toBeNull();
		expect(container.querySelector('a[href="https://example.com"] img')).not.toBeNull();
	});

	it("previews uploaded .md and .html attachments in-page while keeping download links", async () => {
		const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
			const url = String(input);
			if (url === "/api/files/f-md-1") {
				return new Response("# 标题内容\n\n正文段落", { status: 200, headers: { "content-type": "text/markdown; charset=utf-8" } });
			}
			if (url === "/api/files/f-html-1") {
				return new Response("<!doctype html><html><body><h1>Demo</h1></body></html>", { status: 200,
					headers: { "content-type": "text/html; charset=utf-8" } });
			}
			return new Response("not found", { status: 404 });
		});
		vi.stubGlobal("fetch", fetchMock);

		act(() => {
			root.render(
				<MarkdownView
					source={[
						"[测试 报告 #1 _v2_.md](/api/files/f-md-1)",
						"[demo.html](/api/files/f-html-1)",
						"[archive.zip](/api/files/f-zip-1)",
					].join("\n\n")}
				/>,
			);
		});

		// Non-previewable file stays a normal anchor link
		expect(container.querySelector('[data-upload-href="/api/files/f-zip-1"]')).toBeNull();
		expect(container.querySelector('a[href="/api/files/f-zip-1"]')).not.toBeNull();

		// Preview .md file
		const mdTrigger = container.querySelector<HTMLButtonElement>('[data-upload-preview-trigger="md"]');
		expect(mdTrigger).not.toBeNull();
		const mdDownload = container.querySelector<HTMLAnchorElement>('[data-upload-attachment="md"] [data-upload-download]');
		expect(mdDownload?.getAttribute("href")).toBe("/api/files/f-md-1?download=1");

		act(() => {
			mdTrigger!.click();
		});
		await flush();

		const mdDialog = document.querySelector<HTMLDialogElement>('[data-dialog-kind="attachment-preview"]');
		expect(mdDialog).not.toBeNull();
		expect(mdDialog!.querySelector('[data-upload-preview-body="md"]')?.textContent).toContain("标题内容");
		expect(mdDialog!.querySelector('[data-preview-download]')?.getAttribute("href")).toBe("/api/files/f-md-1?download=1");

		// Toggle source view
		act(() => {
			mdDialog!.querySelector<HTMLButtonElement>("[data-preview-source-toggle]")!.click();
		});
		expect(mdDialog!.querySelector('[data-upload-preview-body="text"]')?.textContent).toContain("# 标题内容");

		// Close md preview and open html preview
		act(() => {
			mdDialog!.querySelector<HTMLButtonElement>('button[aria-label="关闭"]')!.click();
		});

		const htmlTrigger = container.querySelector<HTMLButtonElement>('[data-upload-preview-trigger="html"]');
		expect(htmlTrigger).not.toBeNull();
		act(() => {
			htmlTrigger!.click();
		});
		await flushLazy(() => !!document.querySelector('[data-upload-preview-body="html"] iframe'));

		const htmlDialog = document.querySelector<HTMLDialogElement>('[data-dialog-kind="attachment-preview"]');
		expect(htmlDialog).not.toBeNull();
		const iframe = htmlDialog!.querySelector<HTMLIFrameElement>('[data-upload-preview-body="html"] iframe');
		expect(iframe).not.toBeNull();
		expect(iframe?.getAttribute("sandbox")).toContain("allow-scripts");
		const doc = new DOMParser().parseFromString(iframe!.srcdoc, "text/html");
		const policy = doc.head.firstElementChild;
		expect(policy?.getAttribute("http-equiv")).toBe("Content-Security-Policy");
		expect(policy?.getAttribute("content")?.split("; ")).toEqual(expect.arrayContaining([
			"default-src 'none'", "connect-src 'none'", "script-src 'unsafe-inline'", "img-src data: blob:",
		]));
		const css = doc.querySelector("style[data-leaf-artifact-base]")?.textContent;
		expect(css).toContain("color-scheme:light dark");
		expect(css).toContain('[data-theme="dark"]');
		const bridge = doc.querySelector("script[data-leaf-artifact-bridge]")?.textContent;
		expect(bridge).toContain('leaf:"escape"');
		expect(bridge).toContain('leaf:"openLink"');
		expect(doc.body.textContent).toContain("Demo");
		act(() => htmlDialog!.querySelector<HTMLButtonElement>("[data-preview-source-toggle]")!.click());
		expect(htmlDialog!.querySelector("pre")?.textContent).toBe("<!doctype html><html><body><h1>Demo</h1></body></html>");
	});

	it("renders the full Feishu file download URL without an inline preview", () => {
		const href = "/api/attachments/" + encodeURIComponent("om_附件.html") + "?download=" + "a".repeat(64);
		act(() => root.render(<MarkdownView source={`[file: 附件.html](${href})`} />));
		const link = container.querySelector("a");
		expect(link?.getAttribute("href")).toBe(href);
		expect(link?.textContent).toBe("file: 附件.html");
		expect(container.querySelector("[data-upload-preview-trigger]")).toBeNull();
	});

	it.each([
		["#I4890", "I4890"],
		["[[I4891]]", "I4891"],
		["[[deliverables/I4890/report.html]]", "deliverables/I4890/report.html"],
		["![[deliverables/I4890/notes.md]]", "deliverables/I4890/notes.md"],
	])("opens %s from uploaded Markdown and dismisses the dialog", async (source, target) => {
		vi.stubGlobal("fetch", async () => new Response(source));
		const selectIssue = vi.fn(), openArtifacts = vi.fn();
		const onRefClick = (ref: string) => openRefTarget(ref, { selectIssue, openArtifacts });
		act(() => root.render(<MarkdownView source="[notes.md](/api/files/notes)" onRefClick={onRefClick} />));
		act(() => container.querySelector<HTMLButtonElement>("[data-upload-preview-trigger]")!.click());
		await flush();
		const ref = document.querySelector<HTMLElement>('[data-upload-preview-body="md"] [data-ref]');
		expect(ref?.dataset.ref).toBe(target);
		act(() => ref!.click());
		if (target.startsWith("I")) expect(selectIssue).toHaveBeenCalledExactlyOnceWith(target);
		else expect(openArtifacts).toHaveBeenCalledExactlyOnceWith([expect.objectContaining({ path: target })]);
		expect(document.querySelector('[data-dialog-kind="attachment-preview"]')).toBeNull();
	});

	it("keeps code, URL fragments and existing links intact when linking #I references in an attachment", async () => {
		const source = "见#I4890、`#I1`、[链接](https://example.org/#I2) 和 https://example.org/#I3\n\n```\n#I4\n```";
		vi.stubGlobal("fetch", async () => new Response(source));
		act(() => root.render(<MarkdownView source="[notes.md](/api/files/notes)" />));
		act(() => container.querySelector<HTMLButtonElement>("[data-upload-preview-trigger]")!.click());
		await flush();
		const body = document.querySelector('[data-upload-preview-body="md"]')!;
		expect(Array.from(body.querySelectorAll("[data-ref]"), el => el.getAttribute("data-ref"))).toEqual(["I4890"]);
		expect(body.querySelector('a[href="https://example.org/#I2"]')).not.toBeNull();
		expect(body.querySelector('a[href="https://example.org/#I3"]')).not.toBeNull();
		expect(body.querySelector("code")?.textContent).toBe("#I1");
		expect(body.querySelector("pre")?.textContent).toContain("#I4");
	});

	it("shows only the original source if the HTML runtime cannot be injected", async () => {
		const source = "<p>附件内容</p>";
		vi.stubGlobal("fetch", async () => new Response(source));
		vi.stubGlobal("DOMParser", undefined);
		act(() => root.render(<MarkdownView source="[demo.htm](/api/files/demo)" />));
		act(() => container.querySelector<HTMLButtonElement>("[data-upload-preview-trigger]")!.click());
		await flush();
		expect(document.querySelector("iframe")).toBeNull();
		expect(document.querySelector("[data-preview-source-toggle]")).toBeNull();
		expect(document.querySelector('[data-upload-preview-body="text"]')?.textContent).toBe(source);
	});

	it.each(["escape", "openRef"])("handles focused HTML attachment bridge %s without leaving the dialog open",
		async action => {
		vi.stubGlobal("fetch", async () => new Response("<p>[[I4890]]</p>"));
		vi.stubGlobal("navigator", { userActivation: { isActive: true } });
		const onRefClick = vi.fn();
		act(() => root.render(<MarkdownView source="[demo.html](/api/files/demo)" onRefClick={onRefClick} />));
		act(() => container.querySelector<HTMLButtonElement>("[data-upload-preview-trigger]")!.click());
		await flush();
		const iframe = document.querySelector("iframe")!;
		const source = { postMessage: vi.fn() };
		Object.defineProperty(iframe, "contentWindow", { value: source, configurable: true });
		act(() => iframe.dispatchEvent(new Event("load")));
		const { key, cap } = source.postMessage.mock.calls.find(([msg]) => msg.leaf === "challenge")![0];
		const send = () => act(() => {
			window.dispatchEvent(new MessageEvent("message", {
				source: source as unknown as Window, origin: "null", data: { leaf: action, key, cap, target: "I4890" },
			}));
		});
		send();
		expect(iframe.isConnected).toBe(true);
		expect(onRefClick).not.toHaveBeenCalled();
		iframe.focus();
		send();
		expect(document.querySelector('[data-dialog-kind="attachment-preview"]')).toBeNull();
		if (action === "openRef") expect(onRefClick).toHaveBeenCalledExactlyOnceWith("I4890");
		else expect(onRefClick).not.toHaveBeenCalled();
	});

	it("renders a Chinese empty state with back navigation instead of raw English 404 in IssueDetailPane", async () => {
		const store = new SyncStore();
		const cache = new ColdCache();
		const onClose = vi.fn();
		const fetchImpl = vi.fn(async () =>
			new Response(JSON.stringify({ ok: false, code: "NOT_FOUND", error: "Issue not found: I999999" }), {
				status: 404,
				headers: { "content-type": "application/json" },
			}),
		) as unknown as typeof fetch;

		act(() => {
			root.render(
				<IssueDetailPane
					issueId="I999999"
					backLabel="总览"
					onClose={onClose}
					store={store}
					cache={cache}
					fetchImpl={fetchImpl}
				/>,
			);
		});
		await flush();

		const emptyState = container.querySelector<HTMLElement>('[data-issue-not-found="I999999"]');
		expect(emptyState).not.toBeNull();
		expect(emptyState?.textContent).toContain("未找到工单 I999999");
		expect(emptyState?.textContent).toContain("该工单不存在或已被删除");
		expect(container.textContent).not.toContain("Issue not found");

		const backBtn = container.querySelector<HTMLButtonElement>("[data-issue-not-found-back]");
		expect(backBtn?.textContent).toContain("返回主对话");
		act(() => {
			backBtn!.click();
		});
		expect(onClose).toHaveBeenCalledTimes(1);
	});

	it(
		"hides the right-hand issue reply pane in WorkbenchShell when the selected issue returns 404 " +
			"(no duplicate error or disabled composer)",
		async () => {
		const store = new SyncStore();
		const onSelectMainChat = vi.fn();
		const fetchMock = vi.fn(async () =>
			new Response(JSON.stringify({ ok: false, code: "NOT_FOUND", error: "Issue not found: I999999" }), {
				status: 404,
				headers: { "content-type": "application/json" },
			}),
		);
		vi.stubGlobal("fetch", fetchMock);

		act(() => {
			root.render(
				<WorkbenchShell
					selectedIssueId="I999999"
					viewportWidth={1440}
					store={store}
					onSelectMainChat={onSelectMainChat}
					issueDetailPanel={<div data-mock-detail="">detail</div>}
					chatPanel={<div data-mock-chat-panel="">active chat</div>}
				/>,
			);
		});
		await flush();

		expect(container.querySelector("[data-mock-detail]")).not.toBeNull();
		expect(container.querySelector("[data-mock-chat-panel]")).toBeNull();
		expect(container.querySelector('[data-pane="chat"]')).toBeNull();
		expect(container.querySelector("[data-issue-chat-unavailable]")).toBeNull();
		expect(container.querySelector("textarea")).toBeNull();
	});
});
