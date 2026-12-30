/** Keep reference extraction independent of the full Markdown renderer for the entry bundle. */

import { indexCodeClosers, scanBareDeliverableProse } from "./bare-deliverables.ts";

export type MarkdownRefKind = "issue" | "record" | "input" | "file" | "unknown";
interface MarkdownRef { raw: string; target: string; embed: boolean; kind: MarkdownRefKind; lines?: [number, number]; alias?: string; }

const ISSUE_RE = /^I\d+$/;
export const INPUT_RE = /^(input\d+)(?:#L(\d+)(?:-L?(\d+))?)?$/;
const CLI_HISTORY_RE = /^cli-history-[a-z0-9_-]+(?:#L\d+(?:-L?\d+)?)?$/i;
export const RECORD_RE = /^(?:(?:(?:message|note|tool|agent|round|ev|event|trace)\d+|inbox:(?:[a-z0-9._-]+:)?\d+|body:I\d+|cli-history-[a-z0-9_-]+)(?:#L\d+(?:-L?\d+)?)?|note:[a-z0-9._-]+|(?:note|mem)[-_][a-z0-9._-]+)$/i;
export const REF_TOKEN_RE = /(!?)\[\[([^\[\]]+)\]\]/g;
const PLACEHOLDER_REF_RE = /^[a-z]+[A-Z]$|[<>{}…]|\.\.\.|^(?:input|message|note|tool|agent|round|ev|event|trace)[A-Z]+$/i;
export const isPlaceholderRef = (name: string): boolean => { const t = name.trim(); return !t || PLACEHOLDER_REF_RE.test(t); };

const RECORD_PREFIX_LABEL: Record<string, string> = {
	note: "笔记", message: "消息", tool: "工具记录", agent: "代理", round: "对话轮次",
	ev: "事件记录", event: "事件记录", trace: "追踪记录", inbox: "你的原话", body: "工单正文", input: "输入引用",
};

export function describeCliHistorySource(source?: string | null): string {
	const normalized = source?.trim().toLowerCase();
	if (normalized === "claude" || normalized === "claude-code" || normalized === "claude code") return "Claude Code 历史";
	if (normalized === "codex") return "Codex 历史";
	return "本地历史会话";
}

export const isBlankLine = (line: string): boolean => !/[^ \t\r]/.test(line);

export function standaloneContent(line: string) {
	let start = 0, end = line.length;
	while (start < end && /[ \t]/.test(line[start]!)) start++;
	while (end > start && /[ \t\r]/.test(line[end - 1]!)) end--;
	const hadBullet = start + 1 < end && /[-*+]/.test(line[start]!) && /[ \t]/.test(line[start + 1]!);
	if (hadBullet) {
		start++;
		while (start < end && /[ \t]/.test(line[start]!)) start++;
	}
	return { content: line.slice(start, end), hadBullet };
}

function fenceRun(line: string, expected?: string) {
	const start = /^ {0,3}/.exec(line)![0].length;
	const char = expected ?? line[start];
	let end = start;
	if (expected !== undefined || char === "`" || char === "~") while (line[end] === char) end++;
	return { char, end, len: end - start };
}

export function detectCodeFenceOpen(line: string): { char: string; len: number } | null {
	const { char, len, end } = fenceRun(line);
	if (len < 3 || (char !== "`" && char !== "~") || (char === "`" && line.includes("`", end))) return null;
	return { char, len };
}

export function isCodeFenceClose(line: string, char: string, minLen: number): boolean {
	const run = fenceRun(line, char);
	return run.len >= minLen && isBlankLine(line.slice(run.end));
}

export function splitRefParts(rawInner: string): { rawTarget: string; alias?: string } {
	const pipeIdx = rawInner.indexOf("|");
	if (pipeIdx < 0) return { rawTarget: rawInner.trim() };
	const rawTarget = rawInner.slice(0, pipeIdx).trim(), rawAlias = rawInner.slice(pipeIdx + 1).trim();
	return { rawTarget, alias: rawAlias && !/^\d+$/.test(rawAlias) ? rawAlias : undefined };
}

export function classifyRef(rawTarget: string): { kind: MarkdownRefKind; target: string; lines?: [number, number] } {
	const { rawTarget: trimmed } = splitRefParts(rawTarget);
	if (ISSUE_RE.test(trimmed)) return { kind: "issue", target: trimmed };
	const input = INPUT_RE.exec(trimmed);
	if (input) return { kind: "input", target: input[1]!, lines: input[2] ? [Number(input[2]), Number(input[3] ?? input[2])] : undefined };
	if (RECORD_RE.test(trimmed)) return { kind: "record", target: trimmed };
	const [pathPart] = trimmed.split(/[?#]/);
	if (pathPart && (/[\\/]/.test(pathPart) || /\.[a-z0-9]{1,8}$/i.test(pathPart))) return { kind: "file", target: pathPart };
	return { kind: "unknown", target: trimmed };
}

export const classifyRefKind = (rawTarget: string): MarkdownRefKind => classifyRef(rawTarget).kind;
export const isInternalFootnoteKind = (kind: MarkdownRefKind): boolean => kind === "record" || kind === "input";

function mapInlineOutsideCodeSpans(text: string, onProse: (prose: string) => string, onCodeSpan?: (fullSpan: string, innerCode: string) => string): string {
	let out = "", i = 0, segStart = 0;
	const closers = indexCodeClosers(text);
	const flush = (end: number) => { if (end > segStart) out += onProse(text.slice(segStart, end)); };
	while (i < text.length) {
		if (text[i] === "\\") { i += 2; continue; }
		const close = closers.get(i);
		if (text[i] !== "`") { i++; continue; }
		const start = i;
		while (text[i] === "`") i++;
		if (close === undefined) continue;
		flush(start);
		const end = close + (i - start), fullSpan = text.slice(start, end);
		out += onCodeSpan ? onCodeSpan(fullSpan, text.slice(i, close)) : fullSpan;
		segStart = i = end;
	}
	flush(text.length);
	return out;
}

export function mapProseOutsideCode(markdown: string, chunkFilter: (chunk: string) => boolean, transformProse: (segment: string) => string, transformCodeSpan?: (fullSpan: string, innerCode: string) => string, transformChunk?: (chunk: string) => string): string {
	const lines = markdown.split("\n"), out: string[] = [], proseLines: string[] = [];
	let fenceChar = "", fenceLen = 0;
	const flushProseChunk = () => {
		if (proseLines.length === 0) return;
		const chunk = proseLines.join("\n");
		proseLines.length = 0;
		if (!chunkFilter(chunk)) { out.push(chunk); return; }
		const mapped = mapInlineOutsideCodeSpans(chunk, transformProse, transformCodeSpan);
		out.push(transformChunk ? transformChunk(mapped) : mapped);
	};
	for (const line of lines) {
		const trimmed = line.trimStart();
		if (fenceLen === 0) {
			const stripped = line.replace(/^(?: {0,3}> ?)+/, "");
			if (!proseLines.length && /^(?: {4}| {0,3}\t)/.test(stripped)) { out.push(line); continue; }
			const open = detectCodeFenceOpen(trimmed);
			if (open) { flushProseChunk(); fenceChar = open.char; fenceLen = open.len; out.push(line); continue; }
			if (stripped.trim() === "" || /^ {0,3}(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,}|=+)[ \t]*$/.test(stripped)) { flushProseChunk(); out.push(line); continue; }
			if (/^ {0,3}#{1,6}(?:[ \t]|$)/.test(stripped)) { flushProseChunk(); proseLines.push(line); flushProseChunk(); continue; }
			proseLines.push(line);
		} else {
			if (isCodeFenceClose(trimmed, fenceChar, fenceLen)) { fenceChar = ""; fenceLen = 0; }
			out.push(line);
		}
	}
	flushProseChunk();
	return out.join("\n");
}

function replaceEscapedNewlinesInRawProse(prose: string, convertSingle: boolean): string {
	if (!prose.includes("\\n")) return prose;
	// Consume whole paths so a later segment like \node.exe cannot become a newline.
	const absolute = /(?:(?<=\b[a-z]:)|\\(?=\\[^\s\\]+\\))(?:\\(?!n\\n)[\p{L}\d_.-]+(?: [\p{L}\d_.-]+)*)+/iuy;
	const relative = /\\(?:[\w.-]{2,}\\)?[\w-]+\.\w+/y;
	let out = "", j = 0;
	while (j < prose.length) {
		if (prose[j] === "\\") {
			absolute.lastIndex = relative.lastIndex = j;
			const path = absolute.exec(prose) ?? relative.exec(prose);
			if (path) { out += path[0]; j += path[0].length; continue; }
			let bs = 1;
			while (j + bs < prose.length && prose[j + bs] === "\\") bs++;
			if (bs % 2 === 1) {
				let k = j + bs - 1, nlCount = 0;
				while (k < prose.length) {
					if (prose.startsWith("\\r\\n", k)) { k += 4; nlCount += 1; }
					else if (prose.startsWith("\\n", k) && !/^\\n(?:eq?\b|abla\b|u\b|otin\b|atural\b|eg\b|ewline\b|oindent\b|i\b|mid\b|leq?\b|geq?\b|parallel\b|cong\b|sim\b|rightarrow\b|leftarrow\b|subset|supset|vdash|models|triangle)/.test(prose.slice(k, k + 14))) { k += 2; nlCount += 1; }
					else break;
				}
				if (nlCount > 0 && (convertSingle || nlCount >= 2)) { out += prose.slice(j, j + bs - 1) + "\n".repeat(nlCount); j = k; continue; }
			}
			out += prose.slice(j, j + bs); j += bs; continue;
		}
		out += prose[j++];
	}
	return out;
}

export function normalizeEscapedNewlines(text: string): string {
	if (!text || !text.includes("\\n")) return text;
	return !text.includes("\n")
		? mapInlineOutsideCodeSpans(text, (prose) => replaceEscapedNewlinesInRawProse(prose, true))
		: mapProseOutsideCode(text, (chunk) => chunk.includes("\\n"), (prose) => replaceEscapedNewlinesInRawProse(prose, false));
}

export function visitWikiRefs(prose: string, visit: (ref: MarkdownRef) => void): string {
	for (const match of prose.matchAll(REF_TOKEN_RE)) {
		const { rawTarget, alias } = splitRefParts(match[2]!);
		if (isPlaceholderRef(rawTarget)) continue;
		const { target, kind, lines } = classifyRef(rawTarget);
		visit({ raw: rawTarget, target, embed: match[1] === "!", kind, lines, ...(alias ? { alias } : {}) });
	}
	return prose;
}

export function describeRefSource(rawTarget: string, meta?: { kind?: string | null; source?: string | null }): string {
	const info = classifyRef(rawTarget);
	if (meta?.kind === "cli_history" || CLI_HISTORY_RE.test(info.target)) {
		return describeCliHistorySource(meta?.source);
	}
	if (info.kind === "issue") return "工单";
	if (info.kind === "file") return "文件";
	if (isInternalFootnoteKind(info.kind)) {
		const prefix = /^[a-z]+/i.exec(info.target)?.[0]?.toLowerCase();
		return (prefix && RECORD_PREFIX_LABEL[prefix]) || "关联记录";
	}
	if (meta?.kind) {
		const kindKey = meta.kind.trim().toLowerCase();
		if (RECORD_PREFIX_LABEL[kindKey]) return RECORD_PREFIX_LABEL[kindKey]!;
	}
	return "引用";
}

export function formatRefLabel(rawTarget: string, alias?: string): string {
	const parts = splitRefParts(rawTarget);
	const cleanAlias = (alias ?? parts.alias)?.trim();
	if (cleanAlias && !/^\d+$/.test(cleanAlias)) return cleanAlias;
	const info = classifyRef(parts.rawTarget);
	if (info.kind === "issue") return info.target;
	if (info.kind === "input") {
		const num = info.target.slice("input".length);
		const lineSuffix = info.lines ? (info.lines[0] === info.lines[1] ? ` L${info.lines[0]}` : ` L${info.lines[0]}-${info.lines[1]}`) : "";
		return `输入 #${num}${lineSuffix}`;
	}
	if (info.kind === "record") {
		const cliMatch = /^cli-history-[a-z0-9_-]+(?:#(L\d+(?:-L?\d+)?))?$/i.exec(info.target);
		if (cliMatch) return `${describeCliHistorySource()}${cliMatch[1] ? ` ${cliMatch[1]}` : ""}`;
		const colonMatch = /^(inbox|body):(?:[a-z0-9._-]+:)?([A-Za-z]?\d+)(?:#(L\d+(?:-L?\d+)?))?$/i.exec(info.target);
		if (colonMatch) return `${RECORD_PREFIX_LABEL[colonMatch[1]!.toLowerCase()] ?? colonMatch[1]!} #${colonMatch[2]!}${colonMatch[3] ? ` ${colonMatch[3]}` : ""}`;
		const m = /^(message|note|tool|agent|round|event|ev|trace)(\d+)(?:#(L\d+(?:-L?\d+)?))?$/i.exec(info.target);
		if (m) return `${RECORD_PREFIX_LABEL[m[1]!.toLowerCase()] ?? m[1]!} #${m[2]}${m[3] ? ` ${m[3]}` : ""}`;
		return info.target;
	}
	if (info.kind === "file") return info.target.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || info.target;
	return info.target;
}

/** Extracts all `[[ref]]` and `![[ref]]` tokens outside fenced code blocks and inline code spans. */
export function extractRefs(markdown: string): MarkdownRef[] {
	const refs: MarkdownRef[] = [];
	if (!markdown.includes("[[")) return refs;
	mapProseOutsideCode(markdown, (chunk) => chunk.includes("[["), (prose) => visitWikiRefs(prose, (ref) => refs.push(ref)));
	return refs;
}

export function extractBareDeliverablePaths(markdown: string): string[] {
	if (!markdown || !markdown.includes("deliverables/")) return [];
	const paths = new Set<string>();
	mapProseOutsideCode(markdown, (chunk) => chunk.includes("deliverables/"), (prose) =>
		scanBareDeliverableProse(prose, (path) => {
			paths.add(path);
			return path;
		}));
	return [...paths];
}

/** Strips Markdown & wiki-ref syntax into clean single-line plain text for previews and snippets. */
export function stripMarkdown(raw: string): string {
	if (!raw) return "";
	return normalizeEscapedNewlines(raw)
		.replace(/```[^\n`]*\n([\s\S]*?)```/g, " $1 ")
		.replace(/^[ \t]*`{3,}[^\n`]*$/gm, "")
		.replace(/(^|[^`])`+([^`\n]+)`+/g, "$1$2")
		.replace(/^…([^\[\]\n]+)\]\]/gm, (_, inner: string) => {
			const { rawTarget, alias } = splitRefParts(inner);
			if (alias) return `…${alias}`;
			const info = classifyRef(rawTarget);
			return isInternalFootnoteKind(info.kind) ? "…" : `…${formatRefLabel(rawTarget)}`;
		})
		.replace(/!?\[\[([^\[\]\n]+)\]\]/g, (_, inner: string) => {
			const { rawTarget, alias } = splitRefParts(inner);
			if (alias) return alias;
			const info = classifyRef(rawTarget);
			return isInternalFootnoteKind(info.kind) ? "" : formatRefLabel(rawTarget);
		})
		.replace(/!?\[\[([^\[\]\n]*)\]?(…)?$/g, (_, inner: string, ell?: string) => { const a = splitRefParts(inner).alias; return a ? `${a}${ell ?? ""}` : ""; })
		.replace(/^…([^\[\]\n|]+)\|([^\[\]\n]*)$/gm, (m, left: string, right: string) => {
			const l = left.trim(), r = right.trim().replace(/\]+(?=…?$)/, "");
			return /\.[a-z0-9]{1,8}$/i.test(l) && (/[\\/]/.test(l) || !/\s/.test(l)) ? (r ? `…${r}` : "…") : m;
		})
		.replace(/^[ \t]*\[\^[^\[\]\s]+\]:[ \t]*/gm, "")
		.replace(/\[\^[^\[\]\s]+\]/g, "")
		.replace(/!\[([^\[\]\n]*)\]\([^)\n(]*\)/g, (_, alt: string) => alt.trim() || "[图片]")
		.replace(/\[([^\[\]\n]*)\]\([^)\n(]*\)/g, "$1")
		.replace(/!?\[([^\[\]\n]*)\]\([^)\n(]*$/g, "$1")
		.replace(/(^|[^\w/-])(?:inbox:(?:[a-z0-9._-]+:\d*|\d+)|body:I\d+|cli-history-[a-z0-9_-]+|(?:message|note|tool|input|trace)\d{4,})(?:#L\d+(?:-L?\d+)?)?(?![\w-])/gi, "$1")
		.replace(/[，,、；;·]\s*([）)])/g, "$1")
		.replace(/([（(])\s*[，,、；;·]/g, "$1")
		.replace(/[（(]\s*[）)]/g, "")
		.replace(/^[ \t]{0,3}(?:>[ \t]?)+/gm, "")
		.replace(/^[ \t]{0,3}#{1,6}(?:[ \t]+|$)/gm, "")
		.replace(/^[ \t]*(?:[-*+]|\d+[.)])[ \t]+(?:\[[ xX]\][ \t]+)?/gm, "")
		.replace(/^[ \t]*([-*_])(?:[ \t]*\1){2,}[ \t]*$/gm, "")
		.replace(/\*\*((?:[^*\n]|\*(?!\*))+)\*\*/g, "$1")
		.replace(/(^|[^A-Za-z0-9])__((?:[^_\n]|_(?!_))+)__(?![A-Za-z0-9])/g, "$1$2")
		.replace(/~~((?:[^~\n]|~(?!~))+)~~/g, "$1")
		.replace(/(^|[^\w*])\*(\S|\S[^*\n]*?\S)\*(?!\*)/g, "$1$2")
		.replace(/(^|[^\w])_(\S|\S[^_\n]*?\S)_(?=[^\w]|$)/g, "$1$2")
		.replace(/`+|\*\*|~~/g, "")
		.replace(/(^|[\s（(「【])(?:__|\*)(?=[^\s*_])/g, "$1")
		.replace(/\s+/g, " ")
		.trim();
}
