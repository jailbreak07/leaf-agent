// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createColdRecordPreviewLoader } from "@/app/ref-resolvers.ts";
import { isSafeMarkdownHref } from "@/core/markdown/index.ts";
import { ColdCache } from "@/data/cold-cache.ts";
import { openRefTarget } from "@/features/workbench/open-ref.ts";
import { MarkdownView } from "@/ui/markdown/MarkdownView.tsx";

describe("MarkdownView UI security & ref wiring", () => {
	let container: HTMLDivElement;
	let root: Root;

	beforeEach(() => {
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(() => {
		act(() => {
			root.unmount();
		});
		container.remove();
	});

	it.each([false, true])("renders single-dollar math without consuming currency, links, code or refs (streaming %s)", streaming => {
		const source = [
			"费用 $0.00，$10-$20，公式$x_i^2$和$2 + 2$，$\\frac{I5080}{2}$，I5081。",
			"\\$literal\\$、`$code$`、[链接](/docs/$slug$)、$ open $、$broken\nline$",
			"费用$0.15，公式$y$，$$z$$",
			"```js\n'$code$'\n```",
		].join("\n\n");
		act(() => root.render(<MarkdownView source={source} streaming={streaming} />));
		expect([...container.querySelectorAll('[data-math="inline"] math')].map(m => m.getAttribute("aria-label")))
			.toEqual(["x_i^2", "2 + 2", "\\frac{I5080}{2}", "y"]);
		expect(container.querySelector('[data-math="display"]')?.textContent).toBe("z");
		expect(container.textContent).toContain("费用 $0.00，$10-$20");
		expect(container.textContent).toContain("$literal$");
		expect(container.querySelector('a[href="/docs/$slug$"]')).not.toBeNull();
		expect(container.querySelector('[data-ref="I5081"]')).not.toBeNull();
	});

	it("renders Mermaid flowcharts and sequences as isolated SVG images and falls back to source", async () => {
		const blocks = ["graph TD; A[启动] --> B; B-->C[完成]", "sequenceDiagram\n A->>B: Hello", "invalid diagram"];
		const source = blocks.map(code => "```mermaid\n" + code + "\n```").join("\n\n");
		await act(async () => root.render(<MarkdownView source={source} />));
		await act(async () => vi.dynamicImportSettled());
		const images = [...container.querySelectorAll<HTMLImageElement>('img[src^="data:image/svg+xml"]')];
		expect(images).toHaveLength(2);
		expect(decodeURIComponent(images[0]!.src)).toContain("启动");
		expect(decodeURIComponent(images[0]!.src)).toContain("完成");
		expect(decodeURIComponent(images[0]!.src)).not.toContain("@import");
		expect(decodeURIComponent(images[1]!.src)).toContain("Hello");
		expect(container.querySelectorAll("pre")).toHaveLength(1);
		expect(container.querySelector("pre code")?.textContent?.trim()).toBe("invalid diagram");
		const writeText = vi.fn().mockResolvedValue(undefined);
		vi.stubGlobal("navigator", { clipboard: { writeText } });
		try {
			await act(async () => container.querySelector("button")!.click());
			expect(writeText).toHaveBeenCalledWith(blocks[0]);
		} finally { vi.unstubAllGlobals(); }
	});

	it("keeps Mermaid preview modal and consumes Escape before the underlying drawer", async () => {
		await act(async () => root.render(<MarkdownView source={"```mermaid\ngraph TD; A --> B\n```"} />));
		await act(async () => vi.dynamicImportSettled());
		const trigger = container.querySelector<HTMLButtonElement>('button[aria-label="Mermaid 图表"]')!;
		trigger.focus();
		act(() => trigger.click());
		const dialog = document.querySelector<HTMLDialogElement>('dialog[open][aria-label="架构图预览"]')!;
		expect(dialog.classList.contains("leaf-dialog")).toBe(true);
		expect(dialog.querySelector("img")?.src).toBe(trigger.querySelector("img")?.src);
		const close = dialog.querySelector<HTMLButtonElement>('button[aria-label="关闭预览"]')!;
		expect(document.activeElement).toBe(close);
		const drawer = vi.fn();
		window.addEventListener("keydown", drawer);
		try {
			const escape = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
			act(() => { close.dispatchEvent(escape); });
			expect(escape.defaultPrevented).toBe(true);
			expect(drawer).not.toHaveBeenCalled();
			expect(dialog.isConnected).toBe(false);
			expect(document.activeElement).toBe(trigger);
		} finally { window.removeEventListener("keydown", drawer); }
		act(() => trigger.click());
		act(() => document.querySelector<HTMLButtonElement>('[data-mermaid-lightbox] [aria-label="关闭预览"]')!.click());
		expect(document.querySelector("[data-mermaid-lightbox]")).toBeNull();
	});

	it.each(["small", "streaming", "large"])("keeps GFM footnotes and backlinks together across paragraphs (%s)", mode => {
		const filler = mode === "large" ? ("x".repeat(600) + "\r\n\r\n").repeat(32) : "";
		const source = "First[^1] and [link][url].\r\n\r\n" + filler +
			"Second[^two] and again[^1].\r\n\r\n[^two]: compact\r\n\r\n" +
			"[^1]: words with spaces\r\n    **continued**\r\n\r\n    second paragraph\r\n\r\n[url]: /docs";
		act(() => root.render(<MarkdownView source={source} streaming={mode === "streaming"} />));
		expect(container.textContent).not.toContain("[^");
		expect(container.querySelector('a[href="/docs"]')).not.toBeNull();
		expect(container.querySelectorAll("section[data-footnotes]")).toHaveLength(1);
		const notes = container.querySelectorAll("section[data-footnotes] li");
		expect(notes).toHaveLength(2);
		expect(notes[0]?.textContent).toContain("words with spaces");
		expect(notes[0]?.querySelector("strong")?.textContent).toBe("continued");
		expect(notes[0]?.querySelectorAll("p")[1]?.textContent).toContain("second paragraph");
		expect(notes[1]?.textContent).toContain("compact");
		const refs = [...container.querySelectorAll<HTMLAnchorElement>("a[data-footnote-ref]")];
		expect(refs.map(a => a.textContent)).toEqual(["1", "2", "1"]);
		expect(refs.map(a => a.hash)).toEqual([0, 1, 0].map(i => "#" + notes[i]!.id));
		const back = [...container.querySelectorAll<HTMLAnchorElement>("a[data-footnote-backref]")];
		expect(back.map(a => a.hash).sort()).toEqual(refs.map(a => "#" + a.id).sort());
		const ids = [...container.querySelectorAll("[id]")].map(el => el.id);
		expect(new Set(ids).size).toBe(ids.length);
	});

	it("scopes repeated footnote labels to their own views and preserves standalone deliverable cards", () => {
		const source = "See[^1].\n\n![[deliver/chart.html]]\n\n[^1]: sample text";
		act(() => root.render(<><MarkdownView source={source} /><MarkdownView source={source} /></>));
		expect(container.querySelectorAll("[data-ref-embed-card]")).toHaveLength(2);
		const ids = [...container.querySelectorAll("[id]")].map(el => el.id);
		expect(new Set(ids).size).toBe(ids.length);
		for (const a of container.querySelectorAll<HTMLAnchorElement>("a[data-footnote-ref]")) {
			const view = a.closest(".prose")!;
			expect(view.contains(document.getElementById(a.hash.slice(1)))).toBe(true);
			expect(view.contains(document.getElementById(a.getAttribute("aria-describedby")!))).toBe(true);
		}
	});

	it("resolves a footnote definition inside a blockquote", () => {
		act(() => root.render(<MarkdownView source={"See[^a].\n\n> [^a]: a quoted note"} />));
		expect(container.querySelector("section[data-footnotes]")?.textContent).toContain("a quoted note");
	});

	it("copies just the fenced code with whitespace intact and reports clipboard failures", async () => {
		const writeText = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("blocked"));
		vi.stubGlobal("navigator", { clipboard: { writeText } });
		try {
			const code = "  echo '[[I123]]'  \n\techo ok";
			act(() => root.render(<MarkdownView source={["解释与 `行内`", "", "```bash", code, "```", "", "```", "第二段", "```"].join("\n")} />));
			const buttons = [...container.querySelectorAll("button")];
			expect(buttons.map(b => b.getAttribute("aria-label"))).toEqual(["复制代码", "复制代码"]);
			expect(buttons.map(b => b.textContent)).toEqual(["复制代码", ""]);
			expect(container.textContent).toContain("bash");
			await act(async () => buttons[0]!.click());
			expect(writeText).toHaveBeenCalledWith(code);
			expect(buttons[0]!.textContent).toBe("已复制");
			await act(async () => buttons[1]!.click());
			expect(writeText).toHaveBeenLastCalledWith("第二段");
			expect(buttons[1]!.getAttribute("aria-label")).toBe("复制失败");
		} finally { vi.unstubAllGlobals(); }
	});

	it.each(["PNG", "jpg", "jpeg", "webp", "gif", "svg"])("opens a bare %s deliverable from its card", (ext) => {
		const path = `deliverables/I4606/chart.${ext}`, onRefClick = vi.fn();
		act(() => root.render(<MarkdownView source={path} onRefClick={onRefClick} />));
		act(() => container.querySelector<HTMLButtonElement>('[data-ref-embed="card"]')!.click());
		expect(onRefClick).toHaveBeenCalledWith(path);
	});

	it("keeps long file references inline with identifiable suffixes, full names, and a separate standalone card", () => {
		const names = ["windows.html", "linux.html"].map(end => "desktop-client-release-compatibility-migration-" + end);
		const paths = names.map(name => "deliverables/I4668/" + name);
		const [first, second] = paths.map(path => `![[${path}]]`);
		const onRefClick = vi.fn();
		act(() => root.render(<MarkdownView source={`请参考 ${first}、${second}，再核对签名。\n\n${first}`} onRefClick={onRefClick} />));
		const links = container.querySelectorAll<HTMLAnchorElement>('p a[data-ref-chip="file"]');
		expect(links).toHaveLength(2);
		for (const [i, link] of links.entries()) {
			expect(link.title).toContain(names[i]);
			expect(link.textContent).toBe(names[i]);
			expect(link.querySelector(".truncate")?.textContent).toMatch(/^desktop/);
			expect(link.lastChild?.textContent).toContain(i ? "linux.html" : "windows.html");
			expect(link.nextSibling?.textContent).toMatch(i ? /^，/ : /^、/);
			act(() => link.click());
			expect(onRefClick).toHaveBeenLastCalledWith(paths[i]);
		}
		expect(container.querySelectorAll("[data-ref-embed-card]")).toHaveLength(1);
		expect(container.querySelector('[data-ref-embed-card] [data-ref-action="open-pane"]')?.getAttribute("data-ref-target")).toBe(paths[0]);
	});

	it("never mounts raw HTML XSS elements or executable javascript: links in DOM", () => {
		const payload = [
			'<img src=x onerror=alert(1)>',
			'<svg onload=alert(1)></svg>',
			'<iframe srcdoc="<script>alert(1)</script>"></iframe>',
			"[click](javascript:alert(1))",
			"[proto](//evil.com/x)",
			"[valid](https://example.com)",
		].join("\n\n");

		expect(isSafeMarkdownHref("/\\evil.com/x")).toBe(false);
		expect(isSafeMarkdownHref("//evil.com/x")).toBe(false);

		act(() => {
			root.render(<MarkdownView source={payload} />);
		});

		expect(container.querySelector("img")).toBeNull();
		expect(container.querySelector("svg")).toBeNull();
		expect(container.querySelector("iframe")).toBeNull();
		expect(container.querySelector("script")).toBeNull();

		const links = [...container.querySelectorAll("a")];
		expect(links).toHaveLength(1);
		expect(links[0]?.getAttribute("href")).toBe("https://example.com");
		expect(links[0]?.getAttribute("target")).toBe("_blank");
		expect(links[0]?.getAttribute("rel")).toBe("noopener noreferrer");
	});

	it("renders [[I123]], [[note...]], inline embeds, and standalone embed cards cleanly without raw double brackets", () => {
		const onRefClick = vi.fn();
		const source = [
			"请看 [[I3501]]、[[note3081775]]、[[message2964816]] 与内联 ![[input2292324]] 进展。",
			"![[/tmp/example-workspace/deliver/report.html]]",
		].join("\n\n");

		act(() => {
			root.render(<MarkdownView source={source} onRefClick={onRefClick} />);
		});

		expect(container.textContent).not.toContain("[[");
		expect(container.textContent).not.toContain("]]");

		const issueLink = container.querySelector<HTMLAnchorElement>('[data-ref="I3501"]');
		const noteLink = container.querySelector<HTMLAnchorElement>('[data-ref="note3081775"]');
		const msgLink = container.querySelector<HTMLAnchorElement>('[data-ref="message2964816"]');
		const inputEmbed = container.querySelector<HTMLAnchorElement>('[data-ref="input2292324"]');
		const fileEmbedCard = container.querySelector<HTMLButtonElement>('[data-ref="/tmp/example-workspace/deliver/report.html"][data-ref-embed="card"]');

		expect(issueLink?.textContent).toBe("I3501");
		expect(noteLink?.textContent).toBe("¹");
		expect(noteLink?.getAttribute("data-ref-footnote")).toBe("1");
		expect(msgLink?.textContent).toBe("²");
		expect(msgLink?.getAttribute("data-ref-footnote")).toBe("2");
		expect(inputEmbed?.textContent).toBe("³");
		expect(inputEmbed?.getAttribute("data-ref-footnote")).toBe("3");
		expect(fileEmbedCard?.textContent).toContain("report.html");
		expect(container.textContent).not.toContain("note3081775");
		expect(container.textContent).not.toContain("message2964816");
		expect(container.textContent).not.toContain("input2292324");

		act(() => {
			issueLink?.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
			noteLink?.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
			fileEmbedCard?.click();
		});
		expect(onRefClick).toHaveBeenNthCalledWith(1, "I3501");
		expect(onRefClick).toHaveBeenNthCalledWith(2, "note3081775");
		expect(onRefClick).toHaveBeenNthCalledWith(3, "/tmp/example-workspace/deliver/report.html");
	});

	it("handles malformed percent-encoding in #leaf-ref links without throwing URIError", () => {
		const onRefClick = vi.fn();
		expect(() => {
			act(() => {
				root.render(<MarkdownView source="[bad](#leaf-ref:%E0%A4%A)" onRefClick={onRefClick} />);
			});
		}).not.toThrow();

		const link = container.querySelector<HTMLAnchorElement>("[data-ref]");
		expect(link).not.toBeNull();
		const target = link?.getAttribute("data-ref");
		expect(target).toBeTruthy();
		act(() => {
			link?.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
		});
		expect(onRefClick).toHaveBeenCalledWith(target);
	});

	it("renders bold spans, CJK punctuation boundaries, and inner-whitespace bold as <strong> while preserving code verbatim", () => {
		const source = [
			"干净版双轨回测（24 题日常决策 + 14 份长会话交接压缩）已跑完，**不是上线审批**，请你花约 5 分钟看完下方报告并拍板 **4 个方向取舍**（回「全按推荐」或按编号指定调整即可）。",
			"**不是上线审批，请你花约 5 分钟看完下方报告并拍板 **",
			"说明**「重点」**与**（括号）**后接中文，以及**一句话结果**：结论。",
			"行内代码 `**保留原样 **` 不应被改写。",
			"```ts",
			"const keep = '**代码块保留原样 **';",
			"```",
		].join("\n\n");

		act(() => {
			root.render(<MarkdownView source={source} />);
		});

		const strongTexts = [...container.querySelectorAll("strong")].map((el) => el.textContent);
		expect(strongTexts).toContain("不是上线审批");
		expect(strongTexts).toContain("4 个方向取舍");
		expect(strongTexts).toContain("不是上线审批，请你花约 5 分钟看完下方报告并拍板");
		expect(strongTexts).toContain("「重点」");
		expect(strongTexts).toContain("（括号）");
		expect(strongTexts).toContain("一句话结果");

		const inlineCode = [...container.querySelectorAll("p code")].map((el) => el.textContent);
		expect(inlineCode).toContain("**保留原样 **");
		const preCode = container.querySelector("pre code")?.textContent ?? "";
		expect(preCode).toContain("**代码块保留原样 **");

		const clone = container.cloneNode(true) as HTMLDivElement;
		for (const el of clone.querySelectorAll("code, pre")) {
			el.remove();
		}
		expect(clone.textContent).not.toContain("**");
	});

	it("renders dual action buttons ('预览' + '新标签页打开') on embedded file cards and inline file embeds", () => {
		const onRefClick = vi.fn();
		const source = [
			"请查看内联文件 ![[docs/notes.md]] 详情。",
			"![[/tmp/example-workspace/deliver/report.html]]",
			"![[docs/spec.md]]",
			"![[note3081775]]",
		].join("\n\n");

		act(() => {
			root.render(<MarkdownView source={source} onRefClick={onRefClick} />);
		});

		// Standalone HTML embed card -> 在中栏打开 + 新标签页打开 (/page)
		const htmlCard = container.querySelector('[data-ref-embed-card="/tmp/example-workspace/deliver/report.html"]')!;
		expect(htmlCard).not.toBeNull();
		const htmlOpenPane = htmlCard.querySelector<HTMLButtonElement>('[data-ref-action="open-pane"]')!;
		const htmlOpenTab = htmlCard.querySelector<HTMLAnchorElement>('[data-ref-action="open-tab"]')!;
		expect(htmlOpenPane.textContent).toContain("预览");
		expect(htmlOpenPane.textContent).not.toContain("右侧预览");
		expect(htmlOpenTab.textContent).toContain("新标签页打开");
		expect(htmlOpenTab.getAttribute("target")).toBe("_blank");
		expect(htmlOpenTab.getAttribute("rel")).toBe("noopener noreferrer");
		expect(htmlOpenTab.getAttribute("href")).toBe("/api/deliverables/%2Ftmp%2Fexample-workspace%2Fdeliver%2Freport.html/1/page?standalone=1");

		// Standalone MD embed card -> 在中栏打开 + 新标签页打开 (/page)
		const mdCard = container.querySelector('[data-ref-embed-card="docs/spec.md"]')!;
		const mdOpenTab = mdCard.querySelector<HTMLAnchorElement>('[data-ref-action="open-tab"]')!;
		expect(mdOpenTab.getAttribute("href")).toBe("/api/deliverables/docs%2Fspec.md/1/page?standalone=1");
		expect(mdOpenTab.hasAttribute("download")).toBe(false);

		// Standalone record embed card -> 在中栏打开 only (no new-tab file URL)
		const recCard = container.querySelector('[data-ref-embed-card="note3081775"]')!;
		const recOpenPane = recCard.querySelector<HTMLButtonElement>('[data-ref-action="open-pane"]')!;
		expect(recOpenPane.textContent).toContain("预览");
		expect(recOpenPane.textContent).not.toContain("右侧预览");
		expect(recCard.querySelector('[data-ref-action="open-tab"]')).toBeNull();

		// Inline file embed -> clean clickable chip without redundant open-tab icon suffix
		const inlineChip = container.querySelector<HTMLAnchorElement>(
			'a[data-ref="docs/notes.md"][data-ref-chip="file"]',
		);
		expect(inlineChip).not.toBeNull();
		expect(inlineChip?.textContent).toContain("notes.md");
		expect(container.querySelector('[data-ref-action="open-tab"][data-ref-target="docs/notes.md"]')).toBeNull();

		act(() => {
			htmlOpenPane.click();
			recOpenPane.click();
			inlineChip!.click();
		});
		expect(onRefClick).toHaveBeenNthCalledWith(1, "/tmp/example-workspace/deliver/report.html");
		expect(onRefClick).toHaveBeenNthCalledWith(2, "note3081775");
		expect(onRefClick).toHaveBeenNthCalledWith(3, "docs/notes.md");
	});

	it("renders inline /raw open-tab links without download attribute for .ts/.patch/.csv embed cards", () => {
		act(() => {
			root.render(
				<MarkdownView
					source={[
						"![[deliverables/I5067/app.ts]]",
						"![[deliverables/I5067/fix.patch]]",
						"![[deliverables/I5067/report.csv]]",
					].join("\n\n")}
				/>,
			);
		});
		for (const target of ["deliverables/I5067/app.ts", "deliverables/I5067/fix.patch", "deliverables/I5067/report.csv"]) {
			const openTab = container.querySelector<HTMLAnchorElement>(`[data-ref-embed-card="${target}"] [data-ref-action="open-tab"]`)!;
			expect(openTab).not.toBeNull();
			expect(openTab.getAttribute("href")).toBe(`/api/deliverables/${encodeURIComponent(target)}/1/raw`);
			expect(openTab.getAttribute("target")).toBe("_blank");
			expect(openTab.getAttribute("rel")).toBe("noopener noreferrer");
			expect(openTab.hasAttribute("download")).toBe(false);
		}
	});

	it("renders backticked & raw internal IDs as superscript footnotes with lazy ColdCache popover and compact issue links", async () => {
		const onRefClick = vi.fn();
		const cache = new ColdCache();
		const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
			const url = String(input);
			if (url.endsWith("/api/record/message3049539")) {
				return new Response(
					JSON.stringify({
						name: "message3049539",
						kind: "message",
						title: "网关压测结论",
						text: "62MB 真实库冷启动耗时 18ms，所有五项检查通过。",
						at: Date.now() - 120_000,
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				);
			}
			return new Response(JSON.stringify({ error: "not found" }), {
				status: 404,
				headers: { "content-type": "application/json" },
			});
		}) as unknown as typeof fetch;

		const loadRecordPreview = createColdRecordPreviewLoader(
			new Proxy(cache, {
				get(target, prop, receiver) {
					if (prop === "fetchJson") {
						return (key: string, path: string, opts?: Record<string, unknown>) =>
							target.fetchJson(key, path, { ...opts, fetchImpl });
					}
					return Reflect.get(target, prop, receiver);
				},
			}),
		);

		const source = [
			"核心进展见 `[[message3049539]]`、`[[input2594962]]`、[[round12]]、[[ev34]]、[[inbox:56]] 与 `note2883663`，关联工单 [[I3366]]。",
			"重复引用 [[message3049539]] 应复用编号，普通行内代码 `npm test` 保持原样。",
			"```ts",
			"const keepRaw = '[[message9999999]]';",
			"```",
		].join("\n\n");

		act(() => {
			root.render(
				<MarkdownView
					source={source}
					onRefClick={onRefClick}
					loadRecordPreview={loadRecordPreview}
					resolveIssueTitle={(id) => (id === "I3366" ? "Wave 3 视觉与设置收口" : undefined)}
				/>,
			);
		});

		// Zero ugly inline code pills for internal IDs; only `npm test` and fenced code remain in <code>.
		const inlineCodes = [...container.querySelectorAll("p code")].map((el) => el.textContent);
		expect(inlineCodes).toEqual(["npm test"]);
		expect(container.querySelector("pre code")?.textContent).toContain("[[message9999999]]");

		// Footnote ordinals ¹..⁶, deduplicated for repeated message3049539.
		const msgFootnotes = [...container.querySelectorAll<HTMLAnchorElement>('[data-ref="message3049539"]')];
		expect(msgFootnotes).toHaveLength(2);
		expect(msgFootnotes[0]?.textContent).toBe("¹");
		expect(msgFootnotes[1]?.textContent).toBe("¹");
		expect(container.querySelector('[data-ref="input2594962"]')?.textContent).toBe("²");
		expect(container.querySelector('[data-ref="round12"]')?.textContent).toBe("³");
		expect(container.querySelector('[data-ref="ev34"]')?.textContent).toBe("⁴");
		expect(container.querySelector('[data-ref="inbox:56"]')?.textContent).toBe("⁵");
		expect(container.querySelector('[data-ref="note2883663"]')?.textContent).toBe("⁶");

		// The resolved title stays available without widening the link.
		const issueLink = container.querySelector<HTMLAnchorElement>('[data-ref="I3366"]');
		expect(issueLink?.textContent).toBe("I3366");
		expect(issueLink?.title).toBe("I3366 · Wave 3 视觉与设置收口");

		// Lazy fetch: ZERO network calls before hover/focus.
		expect(fetchImpl).toHaveBeenCalledTimes(0);

		// Focusing footnote ¹ triggers lazy ColdCache /api/record/message3049539 fetch and opens popover.
		await act(async () => {
			msgFootnotes[0]!.focus();
			await Promise.resolve();
			await Promise.resolve();
		});
		expect(fetchImpl).toHaveBeenCalledTimes(1);
		const popover = document.querySelector<HTMLElement>('[data-footnote-popover="message3049539"]');
		expect(popover).not.toBeNull();
		expect(popover?.textContent).toContain("消息");
		expect(popover?.textContent).toContain("网关压测结论");
		expect(popover?.textContent).toContain("62MB 真实库冷启动耗时 18ms");

		// Focusing a 404 ref degrades gracefully without throwing or leaking raw IDs.
		const inputFootnote = container.querySelector<HTMLAnchorElement>('[data-ref="input2594962"]')!;
		await act(async () => {
			inputFootnote.focus();
			await Promise.resolve();
			await Promise.resolve();
		});
		const fallbackPopover = document.querySelector<HTMLElement>('[data-footnote-popover="input2594962"]');
		expect(fallbackPopover?.textContent).toContain("输入引用");
		expect(fallbackPopover?.textContent).toContain("暂不可预览");
		expect(fallbackPopover?.textContent).not.toContain("input2594962");

		// Clicking footnote invokes onRefClick with target id.
		act(() => {
			msgFootnotes[0]!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
			issueLink!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
		});
		expect(onRefClick).toHaveBeenNthCalledWith(1, "message3049539");
		expect(onRefClick).toHaveBeenNthCalledWith(2, "I3366");
	});

	it("assigns strictly unique incrementing footnote ordinals (¹ ²) to multi-line paragraph embeds and reuses ordinals for duplicate refs", () => {
		const i1076Body = [
			"排期：放在「收拾干净」那批工作之后。",
			"Owner 原话：\n![[input956210]]\n![[input956457]]",
			"补充再次引用 [[input956210]] 以及新记录 [[message10001]]。",
		].join("\n\n");

		act(() => {
			root.render(<MarkdownView source={i1076Body} />);
		});

		const ref1 = [...container.querySelectorAll<HTMLAnchorElement>('[data-ref="input956210"]')];
		const ref2 = container.querySelector<HTMLAnchorElement>('[data-ref="input956457"]');
		const ref3 = container.querySelector<HTMLAnchorElement>('[data-ref="message10001"]');

		expect(ref1).toHaveLength(2);
		expect(ref1[0]?.textContent).toBe("¹");
		expect(ref1[0]?.getAttribute("data-ref-footnote")).toBe("1");
		expect(ref1[1]?.textContent).toBe("¹");
		expect(ref2?.textContent).toBe("²");
		expect(ref2?.getAttribute("data-ref-footnote")).toBe("2");
		expect(ref3?.textContent).toBe("³");
		expect(ref3?.getAttribute("data-ref-footnote")).toBe("3");
	});

	it.each([
		"文件在 C:\\Program Files\\nodejs\\node.exe", "C:\\new\\notes.md", "\\\\server\\new\\notes.md", "src\\nodejs\\node.exe",
	])("preserves Windows path %s through finalization", (source) => {
		for (const streaming of [true, false]) {
			act(() => root.render(<MarkdownView source={source} streaming={streaming} />));
			expect(container.textContent).toBe(source);
		}
	});

	it("resolves late link definitions across frozen blocks and filters unsafe URLs", () => {
		const prefix = "[验收报告][report]\n\n";
		act(() => root.render(<MarkdownView source={prefix} streaming />));
		for (const streaming of [true, false]) {
			const source = prefix + "[report]: https://example.org";
			act(() => root.render(<MarkdownView source={source} streaming={streaming} />));
			expect(container.querySelector('a[href="https://example.org"]')?.textContent).toBe("验收报告");
			act(() => root.render(<MarkdownView source={prefix + "[report]: javascript:alert(1)"} streaming={streaming} />));
			expect(container.querySelector("a[href]")).toBeNull();
		}
	});

	it("keeps fenced definitions local to code and preserves legacy prose line breaks", () => {
		const source = "[report]\n\n```md\n[report]: https://example.org\n```";
		act(() => root.render(<MarkdownView source={source} />));
		expect(container.querySelector("a")).toBeNull();
		expect(container.querySelector("code")?.textContent).toContain("[report]: https://example.org");
		act(() => root.render(<MarkdownView source={"first\\nsecond\\nthird"} />));
		expect(container.textContent).toBe("first\nsecond\nthird");
	});

	it.each([true, false])("resolves normalized references and images across blocks, streaming=%s", (streaming) => {
		const source = [
			"> [full][STRASSE\n> plan]",
			"[Straße\tPLAN][] and [strasse plan]",
			"~~~md\n[STRASSE plan]: https://example.org/fake\n[only-in-code]: /fake\n~~~",
			"[only-in-code] [bad] [network]",
			'[  Straße \t plan ]: https://example.org/first "original"\n[STRASSE PLAN]: /second',
			"[bad]: javascript:alert(1)\n[BAD]: /fallback\n[network]: //example.org",
			"[a\\[b\\]c]: /escaped\n[pic]: /image.png",
			"[![map][pic]][a\\[b\\]c] and \\[x+1\\]",
		].join("\n\n").replaceAll("\n", "\r\n");
		act(() => root.render(<MarkdownView source={source} streaming={streaming} />));
		const links = [...container.querySelectorAll("a")];
		expect(links.map(a => a.getAttribute("href"))).toEqual([...Array(3).fill("https://example.org/first"), "/escaped"]);
		expect(links[0]?.title).toBe("original");
		expect(links[3]?.querySelector("img")?.getAttribute("src")).toBe("/image.png");
		expect(container.querySelector("[data-math]")?.getAttribute("data-math-source")).toBe("x+1");
		expect(container.textContent).toContain("[only-in-code] bad network");
		if (streaming) expect(links[3]?.closest("[data-markdown-active]")).not.toBeNull();
	});

	it("normalizes legacy literal escaped \\n\\n / \\n sequences into real Markdown paragraphs while keeping fenced code blocks intact", () => {
		const legacySingleLine =
			"来源：Owner 在 I3430 拍板放行。\\n\\n本轮聚焦：\\n1. 热区因果细节\\n2. 冷热分层\\n\\n行内保留 `tr '\\n' '；'` 原样。";

		act(() => {
			root.render(<MarkdownView source={legacySingleLine} />);
		});

		expect(container.textContent).not.toContain("\\n\\n");
		const listItems = [...container.querySelectorAll("ol li")].map((li) => li.textContent?.trim());
		expect(listItems).toEqual(["热区因果细节", "冷热分层"]);
		expect(container.querySelector("p code")?.textContent).toBe("tr '\\n' '；'");

		// Multi-line document with fenced code block containing \n\n must not corrupt the code block.
		const withFence = [
			"段落一\\n\\n段落二",
			"```js",
			'const s = "a\\n\\nb";',
			"```",
		].join("\n\n");

		act(() => {
			root.render(<MarkdownView source={withFence} />);
		});

		const paragraphs = [...container.querySelectorAll("p")].map((p) => p.textContent?.trim());
		expect(paragraphs).toEqual(["段落一", "段落二"]);
		expect(container.querySelector("pre code")?.textContent).toContain('const s = "a\\n\\nb";');
	});
	it("artifact card CTA is ultra-weak — '预览' when closed, muted '预览中' when open", () => {
		const onRefClick = vi.fn();
		const source = ["![[/tmp/example-workspace/deliver/report.html]]", "![[docs/spec.md]]", "![[I3502]]"].join("\n\n");

		act(() => {
			root.render(<MarkdownView source={source} onRefClick={onRefClick} activeArtifactTarget="/tmp/example-workspace/deliver/report.html" />);
		});

		const openCard = container.querySelector('[data-ref-embed-card="/tmp/example-workspace/deliver/report.html"]')!;
		const openBtn = openCard.querySelector<HTMLButtonElement>('[data-ref-action="open-pane"]')!;
		expect(openBtn.textContent).toBe("预览中");
		expect(openBtn.querySelector('svg[aria-hidden="true"]')).not.toBeNull();
		expect(openBtn.getAttribute("data-ref-open-state")).toBe("open");
		expect(openBtn.getAttribute("aria-current")).toBe("true");
		for (const cls of ["bg-selected", "text-muted"]) expect(openBtn.className).toContain(cls);
		expect(openBtn.className).not.toMatch(/\bbg-sig\b|\btext-sig-ink\b|\bborder-sig\b/);

		const closedCard = container.querySelector('[data-ref-embed-card="docs/spec.md"]')!;
		const closedBtn = closedCard.querySelector<HTMLButtonElement>('[data-ref-action="open-pane"]')!;
		expect(closedBtn.textContent).toBe("预览");
		expect(closedBtn.getAttribute("data-ref-open-state")).toBe("closed");
		expect(closedBtn.hasAttribute("aria-current")).toBe(false);
		for (const cls of ["text-ink-2", "hover:bg-hover", "hover:text-ink"]) {
			expect(closedBtn.className).toContain(cls);
		}
		expect(closedBtn.className).not.toMatch(/\bbg-sig\b|\btext-sig-ink\b|\bborder-sig\b/);
		expect(container.textContent).not.toContain("在中栏打开");

		// Issue embeds never get an open-pane CTA.
		expect(container.querySelector('[data-ref-embed-card="I3502"] [data-ref-action="open-pane"]')).toBeNull();

		// Both states stay clickable (re-focus the already open tab / open the other one).
		act(() => {
			openBtn.click();
			closedBtn.click();
		});
		expect(onRefClick).toHaveBeenNthCalledWith(1, "/tmp/example-workspace/deliver/report.html");
		expect(onRefClick).toHaveBeenNthCalledWith(2, "docs/spec.md");

		// Switching the preview tab re-renders memoized blocks with the new open state.
		act(() => {
			root.render(<MarkdownView source={source} onRefClick={onRefClick} activeArtifactTarget="docs/spec.md" />);
		});
		expect(openCard.querySelector('[data-ref-action="open-pane"]')?.textContent).toBe("预览");
		expect(closedCard.querySelector('[data-ref-action="open-pane"]')?.textContent).toBe("预览中");

		// No active target (e.g. three-pane without artifacts) -> every card shows the closed weak CTA.
		act(() => {
			root.render(<MarkdownView source={source} onRefClick={onRefClick} activeArtifactTarget={null} />);
		});
		expect([...container.querySelectorAll('[data-ref-action="open-pane"]')].map((el) => el.textContent)).toEqual([
			"预览",
			"预览",
		]);
	});
	it("matches the open preview tab via canonical artifact paths (/tmp/example-workspace/... vs mac:~/LeafAgent/...)", () => {
		const source = ["![[/workspace/LeafAgent/deliver/report.html]]", "![[./docs/spec.md]]"].join("\n\n");
		act(() => {
			root.render(<MarkdownView source={source} activeArtifactTarget="mac:~/LeafAgent/deliver/report.html" />);
		});
		const card = container.querySelector('[data-ref-embed-card="/workspace/LeafAgent/deliver/report.html"]')!;
		expect(card.querySelector('[data-ref-action="open-pane"]')?.textContent).toBe("预览中");
		act(() => {
			root.render(<MarkdownView source={source} activeArtifactTarget="docs/spec.md" />);
		});
		expect(card.querySelector('[data-ref-action="open-pane"]')?.textContent).toBe("预览");
		const spec = container.querySelector('[data-ref-embed-card="./docs/spec.md"], [data-ref-embed-card="docs/spec.md"]')!;
		expect(spec.querySelector('[data-ref-action="open-pane"]')?.textContent).toBe("预览中");
	});

	it("keeps backticked issue labels inside file links as plain code", () => {
		act(() => {
			root.render(<MarkdownView source="[`I3515`](#leaf-ref:docs/spec.md)" />);
		});
		expect(container.querySelector('a[data-ref="docs/spec.md"] code')?.textContent).toBe("I3515");
		expect(container.querySelector("a a")).toBeNull();
	});

	it("keeps adjacent issue IDs compact and preserves authored aliases", () => {
		const source = "（[[I4176]]、[[I4489]]、[[I4609]]、[[I4358]] 等）见 [[I4176|验收记录]]。";
		const resolveIssueTitle = (id: string) => `第 ${id} 号工单的完整标题应当保留在悬停提示中`;
		const onRefClick = vi.fn();
		act(() => root.render(<MarkdownView source={source} resolveIssueTitle={resolveIssueTitle} onRefClick={onRefClick} />));

		expect(container.textContent).toBe("（I4176、I4489、I4609、I4358 等）见 I4176验收记录。");
		const links = [...container.querySelectorAll<HTMLAnchorElement>('a[data-ref-kind="issue"]')];
		expect(links).toHaveLength(5);
		for (const link of links.slice(0, 4)) {
			const id = link.dataset.ref!;
			expect(link.textContent).toBe(id);
			expect(link.title).toBe(`${id} · ${resolveIssueTitle(id)}`);
			expect(link.getAttribute("aria-label")).toBe(link.title);
		}
		expect(links[4]!.title).toBe("I4176 · 验收记录");
		act(() => links[1]!.click());
		expect(onRefClick).toHaveBeenCalledWith("I4489");
	});

	it("renders backticked `I42` and bare prose issue IDs identically to [[I42]], opens issue on click, and guards code/paths/URLs/links/identifiers", () => {
		const selectIssue = vi.fn();
		const openArtifacts = vi.fn();
		const onRefClick = vi.fn((refTarget: string) => {
			openRefTarget(refTarget, { selectIssue, openArtifacts });
		});
		const titles: Record<string, string> = {
			I3515: "工单引用点击体验修复",
			I3471: "上下文检索优化",
			I3713: "控制台交互打磨",
		};
		const source = [
			"反引号工单号 `I3515` 与显式 [[I3515]] 样式一致，裸工单号在 I3471 里、并列 I3515 + I3713 以及斜杠 I3471/I3713 均可点击。",
			"外链内反引号不嵌套锚点：[`I3515`](https://example.com/issues/I3515) 与 [I3515 文档](https://example.com/doc)。",
			"不误伤：https://example.com/issues/I3515 与 deliverables/I3515/a.md、deliverables/I3515/data.json、AI3515、I3515a、foo_I3515、`git checkout I3515`。",
			"```ts",
			"const id = 'I3515';",
			"```",
		].join("\n\n");

		act(() => {
			root.render(
				<MarkdownView
					source={source}
					onRefClick={onRefClick}
					resolveIssueTitle={(id) => titles[id]}
				/>,
			);
		});

		// Backticked `I42`, explicit [[I42]], and bare all render identical IssueRefLink pills
		const i3515Links = [...container.querySelectorAll<HTMLAnchorElement>('a[data-ref="I3515"][data-ref-kind="issue"]')];
		expect(i3515Links).toHaveLength(3);
		const firstClass = i3515Links[0]!.className;
		for (const link of i3515Links) {
			expect(link.className).toBe(firstClass);
			expect(link.className).toContain("cursor-pointer");
			expect(link.textContent).toBe("I3515");
			expect(link.title).toBe("I3515 · 工单引用点击体验修复");
		}

		// Bare paired & slash-joined issue refs
		const i3471Links = [...container.querySelectorAll<HTMLAnchorElement>('a[data-ref="I3471"][data-ref-kind="issue"]')];
		const i3713Links = [...container.querySelectorAll<HTMLAnchorElement>('a[data-ref="I3713"][data-ref-kind="issue"]')];
		expect(i3471Links).toHaveLength(2);
		expect(i3713Links).toHaveLength(2);

		// Inline code command and link-wrapped `I42` remain <code>; zero nested <a> tags anywhere!
		expect(container.querySelector("a a")).toBeNull();
		const externalLink = container.querySelector<HTMLAnchorElement>('a[href="https://example.com/issues/I3515"]');
		expect(externalLink).not.toBeNull();
		expect(externalLink?.querySelector("code")?.textContent).toBe("I3515");
		const inlineCodes = [...container.querySelectorAll("p code")].map((el) => el.textContent);
		expect(inlineCodes).toEqual(["I3515", "git checkout I3515"]);
		expect(container.querySelector("pre code")?.textContent).toContain("const id = 'I3515';");

		// Deliverable paths stay file chips (not issue refs), and identifiers stay plain text
		expect(container.querySelector('a[data-ref="deliverables/I3515/a.md"][data-ref-chip="file"]')).not.toBeNull();
		expect(container.querySelector('a[data-ref="deliverables/I3515/data.json"][data-ref-chip="file"]')).not.toBeNull();
		expect(container.textContent).toContain("AI3515");
		expect(container.textContent).toContain("I3515a");
		expect(container.textContent).toContain("foo_I3515");

		// Clicking backticked, bare, and slash-joined issue refs opens the corresponding issues via openRefTarget
		act(() => {
			i3515Links[0]!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
			i3471Links[0]!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
			i3713Links[1]!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
		});
		expect(onRefClick).toHaveBeenNthCalledWith(1, "I3515");
		expect(onRefClick).toHaveBeenNthCalledWith(2, "I3471");
		expect(onRefClick).toHaveBeenNthCalledWith(3, "I3713");
		expect(selectIssue).toHaveBeenNthCalledWith(1, "I3515");
		expect(selectIssue).toHaveBeenNthCalledWith(2, "I3471");
		expect(selectIssue).toHaveBeenNthCalledWith(3, "I3713");
		expect(openArtifacts).not.toHaveBeenCalled();
	});

	it("Markdown edge-case regressions: code-over-math, empty math delimiters, nested link stack, www boundary, and indented code after blocks in real DOM", () => {
		const onRefClick = vi.fn();
		const source = [
			"Use $$ for PID, run `echo $$` then fix I3515 and run `git show I3516`",
			"Use \\( for group, run `echo \\)` then fix I3517 and run `git show I3518`",
			"Use \\[ for test, run `echo \\]` then fix I3519 and run `git show I3520`",
			"$$$$ I3521 $$",
			"$$ $$ I3522 $$",
			"See [outer [inner](https://a.com) and I3523](https://b.com)",
			"See awww.(I3524) and www.example.com/?I3525",
			"# Heading I3526\n    const codeAfterHeading = I3527;",
			"---\n    const codeAfterHr = I3528;",
			">     const codeInQuote = I3529;",
		].join("\n\n");

		act(() => {
			root.render(<MarkdownView source={source} onRefClick={onRefClick} />);
		});

		// BLOCK-1: prose issues clickable, inline code verbatim (zero literal #leaf-ref leakage)
		for (const id of ["I3515", "I3517", "I3519", "I3523", "I3524", "I3526"]) {
			const link = container.querySelector<HTMLAnchorElement>(`a[data-ref="${id}"][data-ref-kind="issue"]`);
			expect(link, `expected clickable issue link for ${id}`).not.toBeNull();
		}
		const inlineCodes = [...container.querySelectorAll("p code")].map((el) => el.textContent);
		expect(inlineCodes).toEqual(["echo $$", "git show I3516", "echo \\)", "git show I3518", "echo \\]", "git show I3520"]);
		expect(container.textContent).not.toContain("#leaf-ref:");

		// BLOCK-2: math renders cleanly without injected Markdown links
		const mathSources = [...container.querySelectorAll<HTMLElement>("[data-math-source]")].map((el) => el.getAttribute("data-math-source"));
		expect(mathSources).toEqual(["$ I3521", "I3522"]);
		expect(container.querySelector('[data-ref="I3521"]')).toBeNull();
		expect(container.querySelector('[data-ref="I3522"]')).toBeNull();

		// Medium-1: inner link intact, no nested <a>, outer prose I3523 clickable
		expect(container.querySelector('a[href="https://a.com"]')?.textContent).toBe("inner");
		expect(container.querySelector("a a")).toBeNull();

		// Low-Med-3: www.example.com/?I3525 unlinked, indented code after heading/HR/blockquote stays verbatim in <pre><code>
		expect(container.querySelector('[data-ref="I3525"]')).toBeNull();
		const preCodes = [...container.querySelectorAll("pre code")].map((el) => el.textContent?.trim());
		expect(preCodes).toEqual([
			"const codeAfterHeading = I3527;",
			"const codeAfterHr = I3528;",
			"const codeInQuote = I3529;",
		]);
		for (const id of ["I3527", "I3528", "I3529"]) {
			expect(container.querySelector(`[data-ref="${id}"]`)).toBeNull();
		}

		// Click verification on BLOCK-1 & Medium-1 recovered issue links
		act(() => {
			container.querySelector<HTMLAnchorElement>('a[data-ref="I3515"]')!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
			container.querySelector<HTMLAnchorElement>('a[data-ref="I3523"]')!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
		});
		expect(onRefClick).toHaveBeenNthCalledWith(1, "I3515");
		expect(onRefClick).toHaveBeenNthCalledWith(2, "I3523");
	});

	it("renders cli-history-* and inbox:* refs with human-friendly source labels and clickable provenance previews", async () => {
		const cache = new ColdCache();
		const onRefClick = vi.fn();
		const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
			const url = String(input);
			if (url.includes("/api/record/cli-history-claude01")) {
				return new Response(
					JSON.stringify({
						name: "cli-history-claude01",
						kind: "cli_history",
						from: "claude",
						text: "保留限流器退避策略",
						refs: { source: "claude", projectPath: "/work/gateway" },
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				);
			}
			if (url.includes("/api/record/cli-history-codex02")) {
				return new Response(
					JSON.stringify({
						name: "cli-history-codex02",
						kind: "cli_history",
						from: "codex",
						text: "清理过期缓存任务",
						refs: { source: "codex", projectPath: "/work/worker" },
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				);
			}
			if (url.includes("/api/record/cli-history-unknown03")) {
				return new Response(
					JSON.stringify({
						name: "cli-history-unknown03",
						kind: "cli_history",
						text: "旧会话记录",
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				);
			}
			if (url.includes("/api/record/inbox%3Aagent1%3A42")) {
				return new Response(
					JSON.stringify({
						name: "inbox:agent1:42",
						kind: "inbox",
						text: "请优先补齐单测",
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				);
			}
			return new Response(JSON.stringify({ error: "not found" }), { status: 404 });
		}) as unknown as typeof fetch;

		const loadRecordPreview = createColdRecordPreviewLoader(
			new Proxy(cache, {
				get(target, prop, receiver) {
					if (prop === "fetchJson") {
						return (key: string, path: string, opts?: Record<string, unknown>) =>
							target.fetchJson(key, path, { ...opts, fetchImpl });
					}
					return Reflect.get(target, prop, receiver);
				},
			}),
		);

		const source = "沿用上次约定 [[inbox:agent1:42]]，并参考 [[cli-history-claude01]]、`cli-history-codex02` 与 [[cli-history-unknown03]]。";
		act(() => {
			root.render(<MarkdownView source={source} onRefClick={onRefClick} loadRecordPreview={loadRecordPreview} />);
		});

		const inboxLink = container.querySelector<HTMLAnchorElement>('[data-ref="inbox:agent1:42"]')!;
		const claudeLink = container.querySelector<HTMLAnchorElement>('[data-ref="cli-history-claude01"]')!;
		const codexLink = container.querySelector<HTMLAnchorElement>('[data-ref="cli-history-codex02"]')!;
		const unknownLink = container.querySelector<HTMLAnchorElement>('[data-ref="cli-history-unknown03"]')!;
		expect(inboxLink).not.toBeNull();
		expect(claudeLink).not.toBeNull();
		expect(codexLink).not.toBeNull();
		expect(unknownLink).not.toBeNull();
		expect(container.textContent).toContain("你的原话 #42");
		expect(container.textContent).not.toContain("收件记录");

		for (const [link, id, expectedLabel] of [
			[inboxLink, "inbox:agent1:42", "你的原话"],
			[claudeLink, "cli-history-claude01", "Claude Code 历史"],
			[codexLink, "cli-history-codex02", "Codex 历史"],
			[unknownLink, "cli-history-unknown03", "本地历史会话"],
		] as const) {
			await act(async () => {
				link.focus();
				await Promise.resolve();
				await Promise.resolve();
			});
			const popover = document.querySelector<HTMLElement>(`[data-footnote-popover="${id}"]`);
			expect(popover?.textContent).toContain(expectedLabel);
		}

		act(() => {
			claudeLink.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
			codexLink.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
		});
		expect(onRefClick).toHaveBeenNthCalledWith(1, "cli-history-claude01");
		expect(onRefClick).toHaveBeenNthCalledWith(2, "cli-history-codex02");
	});
});
