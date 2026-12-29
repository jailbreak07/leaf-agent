import { detectCodeFenceOpen, isCodeFenceClose } from "./ref-core.ts";
import { indexCodeClosers } from "./bare-deliverables.ts";

const isUnicodeWs = (ch: string) => /^\s$/.test(ch);
const isUnicodePunct = (ch: string) => /^[\p{P}\p{S}]$/u.test(ch);

function lastCharOf(text: string): string {
	const last = text.at(-1) ?? "";
	return /[\uDC00-\uDFFF]/.test(last) && /[\uD800-\uDBFF]/.test(text.at(-2) ?? "") ? text.slice(-2) : last;
}

function normalizeBoldInLine(line: string): string {
	if (!line.includes("**")) return line;
	const closers = indexCodeClosers(line);
	const delims: number[] = [];
	for (let i = 0; i < line.length;) {
		const ch = line[i];
		if (ch === "\\") { i += 2; continue; }
		if (ch !== "`" && ch !== "*") { i++; continue; }
		let run = 1;
		while (line[i + run] === ch) run++;
		if (ch === "*" && run === 2) delims.push(i);
		i = (closers.get(i) ?? i) + run;
	}

	if (delims.length < 2) return line;

	let out = "";
	let cursor = 0;
	let d = 0;

	while (d + 1 < delims.length) {
		const openPos = delims[d]!;
		const closePos = delims[d + 1]!;
		const closeAfter = line[closePos + 2] ?? "";
		if (isUnicodeWs(line[openPos - 1] ?? "") && isUnicodeWs(line[openPos + 2]!) &&
			isUnicodeWs(line[closePos - 1]!) && closeAfter) {
			d += 1;
			continue;
		}

		const rawInner = line.slice(openPos + 2, closePos);
		const inner = rawInner.trim();
		if (!inner) {
			d += 2;
			continue;
		}

		out += line.slice(cursor, openPos);
		const prev = lastCharOf(out);
		const needPadBefore = prev && !isUnicodeWs(prev) &&
			(isUnicodeWs(rawInner[0]!) || (isUnicodePunct(String.fromCodePoint(inner.codePointAt(0)!)) && !isUnicodePunct(prev)));
		const needPadAfter = closeAfter && !isUnicodeWs(closeAfter) && !isUnicodePunct(closeAfter) &&
			(isUnicodeWs(rawInner.at(-1)!) || isUnicodePunct(lastCharOf(inner)));

		out += `${needPadBefore ? " " : ""}**${inner}**${needPadAfter ? " " : ""}`;
		cursor = closePos + 2;
		d += 2;
	}

	out += line.slice(cursor);
	return out;
}

/**
 * Normalizes CommonMark bold (`**...**`) around CJK/Unicode punctuation and leading/trailing
 * inner whitespace so `**（注）**说明`, `**「重点」**`, `**中文：**正文`, and `**文本 **`
 * parse cleanly as `<strong>` without raw HTML injection.
 * Strictly skips fenced code blocks and inline backtick code spans.
 */
export function normalizeCjkEmphasis(markdown: string): string {
	if (!markdown.includes("**")) return markdown;
	let fence: ReturnType<typeof detectCodeFenceOpen> = null;
	return markdown.split("\n").map(line => {
		if (fence) {
			if (isCodeFenceClose(line, fence.char, fence.len)) fence = null;
			return line;
		}
		fence = detectCodeFenceOpen(line);
		return fence ? line : normalizeBoldInLine(line);
	}).join("\n");
}
