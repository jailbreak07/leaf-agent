import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
	collectBlockFootnoteTargets,
	extractRefs,
	isSafeMarkdownHref,
	linkifyMarkdownRefs,
	normalizeCjkEmphasis,
	normalizeEscapedNewlines,
	parseBareLine,
	parseInlineCodeRef,
	prepareFrozenBlock,
	prepareMarkdownAsync,
	prepareMarkdownBlock,
	prepareStreamingMarkdown,
	splitMarkdownBlocks,
} from "../../src/core/markdown/index.ts";
import { rewriteLegacyAttachmentImages } from "../../src/core/markdown/refs.ts";
import type { PreparedBlock } from "../../src/core/markdown/index.ts";
import { MarkdownView } from "../../src/ui/markdown/MarkdownView.tsx";

function measureWarmMedianCpuMs<T>(fn: () => T, runs = 3): { result: T; medianMs: number } {
	let result = fn();
	const samples: number[] = [];
	const hasCpuUsage = typeof process !== "undefined" && typeof process.cpuUsage === "function";
	for (let i = 0; i < runs; i++) {
		if (hasCpuUsage) {
			const start = process.cpuUsage();
			result = fn();
			const diff = process.cpuUsage(start);
			samples.push((diff.user + diff.system) / 1000);
		} else {
			const t0 = performance.now();
			result = fn();
			samples.push(performance.now() - t0);
		}
	}
	samples.sort((a, b) => a - b);
	return { result, medianMs: samples[Math.floor(samples.length / 2)]! };
}

function buildCorpus(count: number): string[] {
	const docs: string[] = [];
	for (let i = 0; i < count; i++) {
		const parts: string[] = [
			`# Heading ${i} — **（重点）**测试文档`,
			`普通段落包含引用 [[I${100 + i}]] 与内联代码 \`[[I999]]\` 以及 **中文：**加粗正文。`,
			`- 列表项 A-${i}\n- 列表项 B-${i}\n- 列表项 C-${i}`,
		];
		if (i % 2 === 0) {
			parts.push(["```ts", `export const n${i} = ${i};`, `// [[I${i}]] inside fence`, "```"].join("\n"));
		}
		if (i % 3 === 0) {
			parts.push(["| Col A | Col B |", "| --- | --- |", `| val-${i} | ok |`].join("\n"));
		}
		if (i % 4 === 0) {
			parts.push(`> 引用块第 ${i} 条\n> 续行内容`);
		}
		parts.push(`![[/tmp/artifact-${i}.md]]\n\n结尾段落 ${i}。`);
		docs.push(parts.join("\n\n"));
	}
	return docs;
}

describe("Markdown core L1 tests", () => {
	it("preserves exact final prepared block parity across 100 streaming documents", () => {
		const corpus = buildCorpus(100);
		for (const doc of corpus) {
			const cache = new Map<string, PreparedBlock>();
			const stepSize = Math.max(1, Math.floor(doc.length / 24));

			let lastStreamCount = 0;
			for (let cursor = stepSize; cursor < doc.length; cursor += stepSize) {
				const partial = doc.slice(0, cursor);
				const streamed = prepareStreamingMarkdown(partial, cache);
				lastStreamCount = streamed.frozen.length + (streamed.activeTailSource ? 1 : 0);
			}

			const finalStreamed = prepareStreamingMarkdown(doc, cache);
			const fullPrepared = splitMarkdownBlocks(doc, false).frozen.map(prepareFrozenBlock);
			const streamedSources = [
				...finalStreamed.frozen.map((b) => b.source),
				...(finalStreamed.activeTailSource ? [finalStreamed.activeTailSource] : []),
			];
			const fullSources = fullPrepared.map((b) => b.source);
			expect(streamedSources.join("\n")).toBe(fullSources.join("\n"));
			expect(lastStreamCount).toBeGreaterThan(0);
		}
	});

	it("bounds streaming block cache capacity (prevents unbounded memory growth)", () => {
		const cache = new Map<string, PreparedBlock>();
		const doc = Array.from({ length: 40 }, (_, i) => `Paragraph block ${i}`).join("\n\n");
		prepareStreamingMarkdown(doc, cache, 10);
		expect(cache.size).toBeLessThanOrEqual(10);
	});

	it("parses 3,000-tab pathological BARE_LINE input in < 2ms (zero ReDoS)", () => {
		const evil = "\t".repeat(3000) + "![[/tmp/report.md]]" + "\t".repeat(3000);
		const evilNonMatch = "\t".repeat(3000) + "[[unclosed" + "\t".repeat(3000);

		for (let i = 0; i < 5; i++) {
			parseBareLine(evil);
			parseBareLine(evilNonMatch);
		}

		const runs = 20;
		const { result: [m1, m2], medianMs } = measureWarmMedianCpuMs(() => {
			let first = null;
			let second = null;
			for (let i = 0; i < runs; i++) {
				first = parseBareLine(evil);
				second = parseBareLine(evilNonMatch);
			}
			return [first, second] as const;
		});
		const avgMs = medianMs / runs;

		expect(m1).toEqual({
			embed: true,
			raw: "/tmp/report.md",
			kind: "file",
			target: "/tmp/report.md",
		});
		expect(m2).toBeNull();
		expect(avgMs).toBeLessThan(2);
	});

	it("extracts [[I123]] and ![[path]] refs while skipping code fences and inline code", () => {
		const md = [
			"Look at [[I123]] and ![[/tmp/example-workspace/report.html]] and ![[input42#L2-L9]].",
			"Ignore `[[I999]]` and placeholder [[inputN]].",
			"```",
			"[[I888]] ![[/ignored.md]]",
			"```",
		].join("\n");

		const refs = extractRefs(md);
		expect(refs).toEqual([
			{ raw: "I123", target: "I123", embed: false, kind: "issue", lines: undefined },
			{ raw: "/tmp/example-workspace/report.html", target: "/tmp/example-workspace/report.html", embed: true, kind: "file", lines: undefined },
			{ raw: "input42#L2-L9", target: "input42", embed: true, kind: "input", lines: [2, 9] },
		]);

		const linked = linkifyMarkdownRefs(md);
		expect(linked).toContain("[I123](#leaf-ref:I123)");
		expect(linked).toContain("[report.html](#leaf-embed:%2Ftmp%2Fexample-workspace%2Freport.html)");
		expect(linked).toContain("[输入 #42 L2-9](#leaf-embed:input42)");
		expect(linked).toContain("`[[I999]]`");
		expect(linked).not.toContain("#leaf-ref:I999");
		expect(linked).not.toContain("#leaf-ref:I888");
	});

	it("renders entity and file wiki-links without leaking raw double brackets outside code blocks", () => {
		const md = [
			"参考 [[note3081775]]、[[I3473]]、[[message2964816]]、[[tool3076050]] 与 [[/tmp/example-workspace/docs/plan.md|架构蓝图]]。",
			"内联嵌入 ![[input2292324]] 也应无原始方括号。",
			"代码块 `[[note999]]` 保持原样。",
		].join("\n\n");

		const linked = linkifyMarkdownRefs(md);
		expect(linked).toContain("[笔记 #3081775](#leaf-ref:note3081775)");
		expect(linked).toContain("[I3473](#leaf-ref:I3473)");
		expect(linked).toContain("[消息 #2964816](#leaf-ref:message2964816)");
		expect(linked).toContain("[工具记录 #3076050](#leaf-ref:tool3076050)");
		expect(linked).toContain("[架构蓝图](#leaf-ref:%2Ftmp%2Fexample-workspace%2Fdocs%2Fplan.md)");
		expect(linked).toContain("[输入 #2292324](#leaf-embed:input2292324)");
		expect(linked).toContain("`[[note999]]`");

		const html = renderToStaticMarkup(createElement(MarkdownView, { source: md }));
		expect(html).toContain('data-ref="note3081775"');
		expect(html).toContain('data-ref-footnote="1"');
		expect(html).toContain("¹");
		expect(html).toContain('data-ref="I3473"');
		expect(html).toContain('data-ref="message2964816"');
		expect(html).toContain('data-ref-footnote="2"');
		expect(html).toContain("²");
		expect(html).toContain('data-ref="tool3076050"');
		expect(html).toContain('data-ref-footnote="3"');
		expect(html).toContain("³");
		expect(html).toContain('data-ref="input2292324"');
		expect(html).toContain('data-ref-footnote="4"');
		expect(html).toContain("⁴");
		expect(html).toContain("架构蓝图");
		// Raw internal IDs must never appear as visible text outside data-* attributes.
		const plainText = html.replace(/<[^>]+>/g, "");
		expect(plainText).not.toContain("[[");
		expect(plainText).not.toContain("]]");
		expect(plainText).not.toContain("note3081775");
		expect(plainText).not.toContain("message2964816");
		expect(plainText).not.toContain("tool3076050");
		expect(plainText).not.toContain("input2292324");
	});

	it("normalizes CJK emphasis without raw HTML while keeping fenced code blocks and inline code intact", () => {
		const md = [
			"**（注）**说明与**中文：**正文",
			"内联代码 `**（不要改）**` 与 `** trailing **` 和 ``code ` **「不要改」**`` 保持原样。",
			"```",
			"**（不要改）**",
			"** trailing space **",
			"```",
			"~~~",
			"**（波浪围栏也不要改）**",
			"~~~",
		].join("\n");
		const out = normalizeCjkEmphasis(md);
		expect(out).not.toContain("<strong>");
		expect(out).toContain("**（注）** 说明与**中文：** 正文");
		expect(out).toContain("`**（不要改）**`");
		expect(out).toContain("`** trailing **`");
		expect(out).toContain("``code ` **「不要改」**``");
		expect(out).toContain("**（不要改）**");
		expect(out).toContain("** trailing space **");
		expect(out).toContain("**（波浪围栏也不要改）**");

		const html = renderToStaticMarkup(createElement(MarkdownView, { source: md }));
		expect(html).toContain("<strong>（注）</strong>");
		expect(html).toContain("<strong>中文：</strong>");
		expect(html).toContain("<code>**（不要改）**</code>");
		expect(html).toContain("<code>** trailing **</code>");
		const withoutCode = html.replace(/<pre[^>]*>[\s\S]*?<\/pre>/g, "").replace(/<code[^>]*>[\s\S]*?<\/code>/g, "");
		expect(withoutCode).not.toContain("**");
	});

	it("renders exact bold prose, trailing/leading inner spaces, and CJK punctuation boundaries with zero leaked **", () => {
		const i3309Excerpt = [
			"干净版双轨回测（24 题日常决策 + 14 份长会话交接压缩）已跑完，**不是上线审批**，请你花约 5 分钟看完下方报告并拍板 **4 个方向取舍**（回「全按推荐」或按编号指定调整即可）。",
			"**不是上线审批，请你花约 5 分钟看完下方报告并拍板 **",
			"** 前置空格加粗**与** 双侧空格 **以及中文**「重点」**说明、**（注）**说明、**不是权限问题。**是…、**一句话结果**：正文。",
			"1. **提示词共用 vs 按模型拆层**：推荐**先上上面 2 项系统硬拦截，剩余护栏共用一套主干提示词**（常驻约多 1–2k token）。",
			"4. **离线评测与灰度基建路线**：推荐按两步落地——**第 1 步**做只读版本归因；**第 2 步**补技能灰度。",
			"加粗包裹行内代码：**运行 `npm test` 检查**与公式 2 ** 3 + 4 ** 5。",
		].join("\n\n");

		const html = renderToStaticMarkup(createElement(MarkdownView, { source: i3309Excerpt }));
		expect(html).toContain("<strong>不是上线审批</strong>");
		expect(html).toContain("<strong>4 个方向取舍</strong>");
		expect(html).toContain("<strong>不是上线审批，请你花约 5 分钟看完下方报告并拍板</strong>");
		expect(html).toContain("<strong>前置空格加粗</strong>");
		expect(html).toContain("<strong>双侧空格</strong>");
		expect(html).toContain("<strong>「重点」</strong>");
		expect(html).toContain("<strong>（注）</strong>");
		expect(html).toContain("<strong>不是权限问题。</strong>");
		expect(html).toContain("<strong>一句话结果</strong>：");
		expect(html).toContain("<strong>提示词共用 vs 按模型拆层</strong>：");
		expect(html).toContain("<strong>第 1 步</strong>");
		expect(html).toContain("<strong>第 2 步</strong>");
		expect(html).toContain("<strong>运行 <code>npm test</code> 检查</strong>");
		// Isolated exponentiation operators should not be turned into <strong>
		expect(html).toContain("2 ** 3 + 4 ** 5");

		const withoutMathOrCode = html
			.replace(/2 \*\* 3 \+ 4 \*\* 5/g, "")
			.replace(/<pre[^>]*>[\s\S]*?<\/pre>/g, "")
			.replace(/<code[^>]*>[\s\S]*?<\/code>/g, "");
		expect(withoutMathOrCode).not.toContain("**");
	});

	it("splits blocks deterministically and prepareMarkdownAsync handles large docs on main thread", async () => {
		const md = "# Title\n\nParagraph 1\n\n```js\nconst a = 1;\n```\n\nTail";
		const split = splitMarkdownBlocks(md, true);
		expect(split.frozen).toHaveLength(3);
		expect(split.activeTail).toBe("Tail");

		const large = Array.from({ length: 600 }, (_, i) => `Section ${i}: content line for async chunking.`).join("\n\n");
		const parsed = await prepareMarkdownAsync(large);
		expect(parsed.blocks.length).toBeGreaterThan(500);
	});

	it("validates safe markdown hrefs and rejects dangerous protocols and protocol-relative URLs", () => {
		expect(isSafeMarkdownHref("https://example.com/docs")).toBe(true);
		expect(isSafeMarkdownHref("http://example.com")).toBe(true);
		expect(isSafeMarkdownHref("mailto:ops@example.com")).toBe(true);
		expect(isSafeMarkdownHref("/api/artifacts/1")).toBe(true);
		expect(isSafeMarkdownHref("#section-1")).toBe(true);

		expect(isSafeMarkdownHref("//evil.com/phish")).toBe(false);
		expect(isSafeMarkdownHref("javascript:alert(1)")).toBe(false);
		expect(isSafeMarkdownHref("JAVASCRIPT:alert(1)")).toBe(false);
		expect(isSafeMarkdownHref("data:text/html,<script>alert(1)</script>")).toBe(false);
		expect(isSafeMarkdownHref("vbscript:msgbox(1)")).toBe(false);
	});

	it("blocks real stored XSS attack vectors in MarkdownView (zero raw HTML / event handlers / javascript:)", () => {
		const attackPayload = [
			'<img src=x onerror=alert(1)>',
			'<svg onload=alert(1)><script>alert(2)</script></svg>',
			'<iframe srcdoc="<script>alert(1)</script>"></iframe>',
			'<object data="javascript:alert(1)"></object>',
			'<embed src="javascript:alert(1)">',
			"[click](javascript:alert(1))",
			"[proto-rel](//evil.com/steal)",
			"[data-uri](data:text/html,<script>alert(1)</script>)",
			"[safe-ext](https://example.com/ok)",
			"[safe-rel](/api/file/1)",
		].join("\n\n");

		const html = renderToStaticMarkup(createElement(MarkdownView, { source: attackPayload }));
		expect(html).not.toMatch(/<img\b/i);
		expect(html).not.toMatch(/<svg\b/i);
		expect(html).not.toMatch(/<iframe\b/i);
		expect(html).not.toMatch(/<script\b/i);
		expect(html).not.toMatch(/<object\b/i);
		expect(html).not.toMatch(/<embed\b/i);
		expect(html).not.toMatch(/<[a-z][^>]*\son[a-z]+\s*=/i);
		expect(html).not.toMatch(/href="javascript:/i);
		expect(html).not.toMatch(/href="\/\/evil\.com/i);
		expect(html).not.toMatch(/href="data:/i);
		expect(html).not.toContain('node="[object Object]"');

		expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;");
		expect(html).toContain('href="https://example.com/ok"');
		expect(html).toContain('target="_blank"');
		expect(html).toContain('rel="noopener noreferrer"');
		expect(html).toContain('href="/api/file/1"');
	});

	it("encodes Unicode legacy image paths once and rejects unsafe basenames", () => {
		const token = (file: string) => `[image: 设计图.png](/var/lib/leaf/attachments/${file})`;
		for (const file of ["shot.png", "om_1_设计图.png", "📷 (2).png"]) {
			const encoded = encodeURIComponent(file).replaceAll("(", "%28").replaceAll(")", "%29");
			const expected = `![设计图.png](/api/attachments/${encoded})`;
			expect(rewriteLegacyAttachmentImages(token(file))).toBe(expected);
			const html = renderToStaticMarkup(createElement(MarkdownView, { source: token(file) }));
			expect(html).toContain(`src="/api/attachments/${encoded}"`);
			expect(rewriteLegacyAttachmentImages(token(encoded))).toBe(expected);
		}
		for (const file of ["../图.png", "%2e%2e%2f图.png", "a%5Cb.png", "a%00.png", "a%0A.png", "%ZZ.png", "%E8.png"]) {
			expect(rewriteLegacyAttachmentImages(token(file))).toBe(token(file));
		}
	});

	it("follows CommonMark exact-length backtick scanning across refs, footnotes, escaped newlines, and bounded legacy image rewrites", () => {
		const unmatchedDouble = "Use `` or `[image: a.png] (/var/lib/leaf/attachments/a.png)` in docs";
		expect(rewriteLegacyAttachmentImages(unmatchedDouble)).toBe(unmatchedDouble);

		const unmatchedTriple = "Use ``` or `[image: a.png] (/var/lib/leaf/attachments/a.png)` in docs";
		expect(rewriteLegacyAttachmentImages(unmatchedTriple)).toBe(unmatchedTriple);

		const multiWrapSingle = "`` `[image: a.png] (/var/lib/leaf/attachments/a.png)` ``";
		expect(rewriteLegacyAttachmentImages(multiWrapSingle)).toBe(multiWrapSingle);

		const multiWithTripleInside = "``foo ``` [image: a.png] (/var/lib/leaf/attachments/a.png) bar``";
		expect(rewriteLegacyAttachmentImages(multiWithTripleInside)).toBe(multiWithTripleInside);

		const crossBracket = "[image: missing] — see [doc] (/var/lib/leaf/attachments/a.png)";
		expect(rewriteLegacyAttachmentImages(crossBracket)).toBe(crossBracket);

		const blankLineSeparated = "Unmatched ` on para 1\n\n`[image: a.png] (/var/lib/leaf/attachments/a.png)`";
		expect(rewriteLegacyAttachmentImages(blankLineSeparated)).toBe(blankLineSeparated);

		const refUnmatched = "Use `` or `[[I999]]` and real [[I123]]";
		expect(extractRefs(refUnmatched)).toEqual([
			{ raw: "I123", target: "I123", embed: false, kind: "issue", lines: undefined },
		]);
		expect(linkifyMarkdownRefs(refUnmatched)).toBe("Use `` or `[[I999]]` and real [I123](#leaf-ref:I123)");

		const footnoteUnmatched = "Use `` or `[[message123]]` and [[note456]]";
		const targets = splitMarkdownBlocks(footnoteUnmatched, false).frozen.flatMap((b) => collectBlockFootnoteTargets(b.raw));
		expect(targets).toEqual(["message123", "note456"]);

		const escapedUnmatched = "Use `` or `a\\n\\nb` then c\\n\\nd";
		expect(normalizeEscapedNewlines(escapedUnmatched)).toBe("Use `` or `a\\n\\nb` then c\n\nd");
	});

	it("parses pure backticked issue IDs in parseInlineCodeRef while rejecting commands, paths, and identifiers", () => {
		expect(parseInlineCodeRef("I3515")).toEqual({ raw: "I3515", target: "I3515", kind: "issue", embed: false });
		expect(parseInlineCodeRef(" I1 ")).toEqual({ raw: "I1", target: "I1", kind: "issue", embed: false });
		expect(parseInlineCodeRef("[[I3431]]")).toEqual({ raw: "I3431", target: "I3431", kind: "issue", embed: false });
		expect(parseInlineCodeRef("![[I3309]]")).toBeNull();
		expect(parseInlineCodeRef("deliverables/I3515/a.md")).toEqual({
			raw: "deliverables/I3515/a.md",
			target: "deliverables/I3515/a.md",
			kind: "file",
			embed: true,
		});

		for (const nonIssue of [
			"I0",
			"I01",
			"i3515",
			"AI3515",
			"I3515a",
			"foo_I3515",
			"I3515 + I3471",
			"git checkout I3515",
			"I3515.md",
			"I12345678",
		]) {
			expect(parseInlineCodeRef(nonIssue), `expected null for ${nonIssue}`).toBeNull();
		}
	});

	it("linkifies standalone bare issue IDs in prose (CJK, paired, slash-joined, formatted) without corrupting code, URLs, paths, links, math, or identifiers", () => {
		const md = [
			"单独出现：I3515",
			"并列出现：I3515 + I3471 与 I3718/I3736，中文语境在 I3515 里、详见I3515、I3471和（I3713）。",
			"英文与格式：See I3515. Also **I3471**, *I3713*, ~~I3727~~, [I3515] progress, I3515: done, I3515...",
			"| 工单 | 状态 |",
			"| --- | --- |",
			"| I3515 | done |",
			"已包裹不重复：[[I3515]]、[[I3515|自定义]]、![[I3515]]、[[body:I3515]]",
			"行内反引号保持原样供组件解析：`I3515` 与 `git checkout I3515`",
			"URL 保护：https://example.com/issues/I3515?ref=I3471#I123 与 (https://example.com/I3515) 与 mailto:I3515@example.com 与 <https://example.com/I3515>",
			"URL 紧接中文标点后恢复：见https://example.com/I3515，另见I3471。",
			"文件路径保护：deliverables/I3515/a.md、deliverables/I3515/data.json、/tmp/example-workspace/work/I3515/out.txt、./I3515/spec.ts、../I3515、apps/console/I3515.test.ts、I3515.md、C:\\work\\I3515\\a.txt、deliverables/I3515/I3471、I3515/I3471/a.md、I3515/说明.txt、中文/I3515",
			"Markdown 链接保护：[I3515 详情](https://example.com/I3515)、[I3515][r1]、![I3515](/api/attachments/I3515.png)、[`code` I3515](https://example.com)、[I3515 `code`](https://example.com)",
			"[I3515]: https://example.com/issues/I3515",
			"标识符与子串保护：AI3515、I3515a、foo_I3515、I3515_bar、foo-I3515、I3515-bar、I3515-1、i3515、body:I3515、issue:I3515、id=I3515、--issue=I3515、I3515@example.com、I0、I01、I12345678、#I3515、@I3515、\\I3515",
			"公式保护：$$I1 + I2 = I3$$ 与 \\(I10 + I20\\) 与 \\[I30\\]",
			"```ts",
			"const fenced = 'I3515 I3471';",
			"```",
			"~~~",
			"I3515 inside tilde fence",
			"~~~",
		].join("\n\n");

		const linked = linkifyMarkdownRefs(md);

		// Positive matches
		expect(linked).toContain("单独出现：[I3515](#leaf-ref:I3515)");
		expect(linked).toContain("并列出现：[I3515](#leaf-ref:I3515) + [I3471](#leaf-ref:I3471) 与 [I3718](#leaf-ref:I3718)/[I3736](#leaf-ref:I3736)，中文语境在 [I3515](#leaf-ref:I3515) 里、详见[I3515](#leaf-ref:I3515)、[I3471](#leaf-ref:I3471)和（[I3713](#leaf-ref:I3713)）。");
		expect(linked).toContain("See [I3515](#leaf-ref:I3515). Also **[I3471](#leaf-ref:I3471)**, *[I3713](#leaf-ref:I3713)*, ~~[I3727](#leaf-ref:I3727)~~, [[I3515](#leaf-ref:I3515)] progress, [I3515](#leaf-ref:I3515): done, [I3515](#leaf-ref:I3515)...");
		expect(linked).toContain("| [I3515](#leaf-ref:I3515) | done |");
		expect(linked).toContain("见https://example.com/I3515，另见[I3471](#leaf-ref:I3471)。");

		// Protected / non-conversion invariants
		expect(linked).toContain("已包裹不重复：[I3515](#leaf-ref:I3515)、[自定义](#leaf-ref:I3515)、[I3515](#leaf-embed:I3515)、[工单正文 #I3515](#leaf-ref:body%3AI3515)");
		expect(linked).toContain("`I3515` 与 `git checkout I3515`");
		expect(linked).toContain("URL 保护：https://example.com/issues/I3515?ref=I3471#I123 与 (https://example.com/I3515) 与 mailto:I3515@example.com 与 <https://example.com/I3515>");
		expect(linked).toContain("[a.md](#leaf-embed:deliverables%2FI3515%2Fa.md)、[data.json](#leaf-embed:deliverables%2FI3515%2Fdata.json)、/tmp/example-workspace/work/I3515/out.txt、./I3515/spec.ts、../I3515、apps/console/I3515.test.ts、I3515.md、C:\\work\\I3515\\a.txt、deliverables/I3515/I3471、I3515/I3471/a.md、I3515/说明.txt、中文/I3515");
		expect(linked).toContain("Markdown 链接保护：[I3515 详情](https://example.com/I3515)、[I3515][r1]、![I3515](/api/attachments/I3515.png)、[`code` I3515](https://example.com)、[I3515 `code`](https://example.com)");
		expect(linked).toContain("[I3515]: https://example.com/issues/I3515");
		expect(linked).toContain("标识符与子串保护：AI3515、I3515a、foo_I3515、I3515_bar、foo-I3515、I3515-bar、I3515-1、i3515、body:I3515、issue:I3515、id=I3515、--issue=I3515、I3515@example.com、I0、I01、I12345678、#I3515、@I3515、\\I3515");
		expect(linked).toContain("公式保护：$$I1 + I2 = I3$$ 与 \\(I10 + I20\\) 与 \\[I30\\]");
		expect(linked).toContain("const fenced = 'I3515 I3471';");
		expect(linked).toContain("I3515 inside tilde fence");
	});

	it("scans 30 KB pathological bare-issue inputs in linear time (< 50 ms, zero ReDoS)", () => {
		const inputs = [
			"I1/".repeat(10000),
			"\\(".repeat(10000) + "\n\\) I3515",
			"$$".repeat(10000) + " I3515",
			"` ".repeat(15000) + "I3515",
			"foo/I1/bar/I2/".repeat(2000),
		];
		for (const input of inputs) {
			const { result: out, medianMs } = measureWarmMedianCpuMs(() => linkifyMarkdownRefs(input));
			expect(medianMs).toBeLessThan(50);
			expect(typeof out).toBe("string");
		}
	});
});

it("protects whole formulas, escaped code and multi-line links before bare issue conversion", () => {
	for (const source of [
		"$$a + I1 + A[1][2] + I2 + b$$",
		"\\[a + I1 + M[i][j] + I2 + b\\]",
		"\\(a + I1 + f[0](t) + I2 + b\\)",
		"\\(I1 + `a + I2\\)",
		"Use \\` as a tick, run `git checkout I3515`",
		"[![badge](img) I3515](https://example.com)",
		"[![badge][img] I3515](https://example.com)",
		"[See I3515\ndetails](https://example.com)",
		"[foo \\] I3515](https://example.com)",
		"www.example.com/?I3515",
		"    const id = I3515;",
		"---\n    const id = I3515;",
		">     const id = I3515;",
		"> # Title\n    const id = I3515;",
		"> ---\n    const id = I3515;",
		">\n    const id = I3515;",
	]) expect(linkifyMarkdownRefs(source + "\n\nI2")).toBe(source + "\n\n[I2](#leaf-ref:I2)");
});

it("handles review BLOCK-1/BLOCK-2/Medium-1/Low-Med-3 edge cases (code-over-math, empty math, nested link stack, www boundary, indented code after blocks)", () => {
	// BLOCK-1: inline code spans strictly outrank prose math delimiters (never pair unclosed math with delimiters inside code)
	for (const [open, close] of [
		["$$", "$$"],
		["\\(", "\\)"],
		["\\[", "\\]"],
	] as const) {
		const src = `Use ${open} for PID, run \`echo ${close}\` then fix I3515 and run \`git show I3516\``;
		const expected = `Use ${open} for PID, run \`echo ${close}\` then fix [I3515](#leaf-ref:I3515) and run \`git show I3516\``;
		expect(linkifyMarkdownRefs(src)).toBe(expected);
		expect(prepareMarkdownBlock(src)).toBe(expected);
	}
	const afterCodeMath = "Use $$ for PID, run `echo $$` then $$I3514$$ and fix I3515";
	expect(linkifyMarkdownRefs(afterCodeMath)).toBe("Use $$ for PID, run `echo $$` then $$I3514$$ and fix [I3515](#leaf-ref:I3515)");
	expect(prepareMarkdownBlock(afterCodeMath)).toBe(
		"Use $$ for PID, run `echo $$` then [math](#leaf-math-display:I3514) and fix [I3515](#leaf-ref:I3515)",
	);

	// BLOCK-2: empty / whitespace-only math delimiters align with math.ts so real following math never receives injected ref links
	expect(linkifyMarkdownRefs("$$$$ I3515 $$")).toBe("$$$$ I3515 $$");
	expect(prepareMarkdownBlock("$$$$ I3515 $$")).toBe("$[math](#leaf-math-display:%24%20I3515)");
	expect(linkifyMarkdownRefs("$$ $$ I3515 $$")).toBe("$$ $$ I3515 $$");
	expect(prepareMarkdownBlock("$$ $$ I3515 $$")).toBe("$$ [math](#leaf-math-display:I3515)");
	expect(linkifyMarkdownRefs("\\(\\) I3515 and \\[ \\] I3516")).toBe("\\(\\) [I3515](#leaf-ref:I3515) and \\[ \\] [I3516](#leaf-ref:I3516)");

	// Medium-1: closing a link (non-image) clears enclosing bracketStack per CommonMark §6.3
	expect(linkifyMarkdownRefs("See [outer [inner](https://a.com) and I3515](https://b.com)")).toBe(
		"See [outer [inner](https://a.com) and [I3515](#leaf-ref:I3515)](https://b.com)",
	);
	expect(linkifyMarkdownRefs("See [outer [inner][r1] and I3515][r2]")).toBe(
		"See [outer [inner][r1] and [I3515](#leaf-ref:I3515)][r2]",
	);

	// Low-Med-3: www. left/right boundaries + indented code immediately after heading / blockquote
	expect(linkifyMarkdownRefs("See awww.(I3515) and www.(I3516)")).toBe(
		"See awww.([I3515](#leaf-ref:I3515)) and www.([I3516](#leaf-ref:I3516))",
	);
	expect(linkifyMarkdownRefs("# Title I3514\n    const id = I3515;")).toBe(
		"# Title [I3514](#leaf-ref:I3514)\n    const id = I3515;",
	);
	expect(linkifyMarkdownRefs("> quote I3514\n>\n>     const id = I3515;")).toBe(
		"> quote [I3514](#leaf-ref:I3514)\n>\n>     const id = I3515;",
	);
});

it("handles long runs of unmatched math delimiters across lines and links in linear time through prepareMarkdownBlock (Medium-2)", () => {
	for (const source of [
		"\\(\n".repeat(30000) + "[x](y)\\)\\] I1",
		"\\(".repeat(30000) + "[x](y)\\)\\] I1",
		"\\[".repeat(30000) + "[x](y)\\)\\] I1",
		"\\(".repeat(30000) + " I1",
		"\\[".repeat(30000) + " I1",
		"$".repeat(30000) + " I1",
	]) {
		const { result: prepared, medianMs } = measureWarmMedianCpuMs(() => prepareMarkdownBlock(source));
		expect(medianMs).toBeLessThan(150);
		expect(prepared.endsWith("[I1](#leaf-ref:I1)")).toBe(true);
	}
});
