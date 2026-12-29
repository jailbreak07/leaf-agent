/** Scan prose and inline code linearly for deliverable paths. Protect links and reject URLs and traversal. */

const DELIVERABLE_MARKER = "/deliverables/";
const RELATIVE_DELIVERABLE_PREFIX = "deliverables/";
const DELIVERABLE_EXTS = [
	".tar.gz", ".tar.xz", ".tar.bz2", ".tar.zst",
	".markdown", ".md", ".html", ".htm", ".pdf", ".csv", ".tsv", ".json", ".txt",
	".png", ".jpg", ".jpeg", ".webp", ".gif", ".svg", ".bmp", ".avif",
	".docx", ".doc", ".xlsx", ".xls", ".pptx", ".ppt", ".odt", ".ods", ".odp", ".rtf", ".epub", ".key", ".numbers", ".pages",
	".tgz", ".zip", ".7z", ".rar", ".tar", ".gz", ".bz2", ".xz", ".zst",
] as const;
const HARD_DELIMITERS = new Set([
	'"', "'", "`", "<", ">", "(", ")", "[", "]", "{", "}", "|", ",", ";", "\\",
	"，", "。", "！", "？", "；", "：", "、", "（", "）", "【", "】", "《", "》", "「", "」", "『", "』", "“", "”", "‘", "’",
]);
const TRAILING_PUNCT = new Set([".", ",", ";", ":", "!", "?", "*", "_", "~"]);

const isHardDelimiter = (ch: string): boolean => ch.charCodeAt(0) <= 32 || HARD_DELIMITERS.has(ch);

function isCjkLetter(code: number): boolean {
	return (code >= 0x3040 && code <= 0x30ff) || (code >= 0x3400 && code <= 0x4dbf) || (code >= 0x4e00 && code <= 0x9fff) || (code >= 0xac00 && code <= 0xd7af);
}

function hasSupportedDeliverableExt(pathStr: string): boolean {
	const lower = pathStr.toLowerCase();
	const ext = DELIVERABLE_EXTS.find((suffix) => lower.endsWith(suffix));
	return !!ext && pathStr.length - ext.length > pathStr.lastIndexOf("/") + 1;
}

function isValidDeliverableCandidate(candidate: string): boolean {
	if (!candidate || candidate.length > 512) return false;
	if (candidate.includes("..") || candidate.includes("://")) return false;
	const isAbsOrHome = (candidate.startsWith("/") || candidate.startsWith("~/")) && candidate.includes(DELIVERABLE_MARKER);
	const isRelative = candidate.startsWith(RELATIVE_DELIVERABLE_PREFIX);
	if (!isAbsOrHome && !isRelative) return false;
	return hasSupportedDeliverableExt(candidate);
}

/** Validates a standalone bare deliverable path (used for inline code spans and standalone lines). */
export function parseBareDeliverablePath(raw: string): string | null {
	const trimmed = raw.trim();
	if (!isValidDeliverableCandidate(trimmed)) return null;
	for (const ch of trimmed) if (isHardDelimiter(ch)) return null;
	return trimmed;
}

/** A backslash escapes an opening tick, but is literal inside a code span.
 * Index exact closing runs once, even for many different unmatched lengths. */
export function indexCodeClosers(text: string): Map<number, number> {
	const closers = new Map<number, number>();
	const next = new Map<number, number>();
	for (let end = text.length; end > 0;) {
		if (text[end - 1] !== "`") { end--; continue; }
		let start = end - 1;
		while (text[start - 1] === "`") start--;
		let prefix = start;
		while (text[prefix - 1] === "\\") prefix--;
		const opener = start + ((start - prefix) % 2);
		const close = next.get(end - opener);
		if (close !== undefined) closers.set(opener, close);
		next.set(end - start, start);
		end = start;
	}
	return closers;
}

/** Returns the exclusive end of nonblank math. Failed searches skip exhausted
 * ranges to stay linear. Inline code takes precedence when still present. */
function matchMathEnd(text: string, start: number, exhausted: Map<string, number>, codeClosers: Map<number, number>): number | null {
	const marker = text.slice(start, start + 2);
	// A single dollar hugs its contents. Don't pair prices with the next price or formula.
	if (marker[0] === "$" && marker !== "$$") {
		if (text[start - 1] === "$" || /[\s，。；、：！？]/.test(text[start + 1] ?? "")) return null;
		for (let k = start + 1; k < text.length && text[k] !== "\n"; k++) {
			if (codeClosers.has(k)) return null;
			if (text[k] === "\\" && text[k + 1] !== "\n") { k++; continue; }
			if (text[k] !== "$") continue;
			if (/\s/.test(text[k - 1]!) || /[\d$]/.test(text[k + 1] ?? "")) return null;
			if (/^\d[\d.,]*(?:[，。；、：！？\u3400-\u9fff]|\s+[a-z]{2})/i.test(text.slice(start + 1, k))) return null;
			return k + 1;
		}
		return null;
	}
	if (marker !== "$$" && marker !== "\\[" && marker !== "\\(") return null;
	if (start < (exhausted.get(marker) ?? 0)) return null;
	const close = marker === "$$" ? "$$" : marker === "\\[" ? "\\]" : "\\)";
	let hasContent = false;
	for (let k = start + 2; ; k++) {
		if (text.startsWith(close, k)) return hasContent ? k + 2 : null;
		if (k === text.length || (marker === "\\(" && text[k] === "\n") || codeClosers.has(k)) {
			exhausted.set(marker, k);
			return null;
		}
		const code = text.charCodeAt(k);
		if (code > 32 && (code < 127 || !/\s/.test(text[k]!))) hasContent = true;
	}
}

export function mapUnprotectedProse(prose: string, transform: (start: number, end: number) => string): string {
	let out = "", cursor = 0;
	for (const [start, end] of findProtectedMarkdownSpans(prose)) {
		if (start > cursor) out += transform(cursor, start);
		out += prose.slice(start, end);
		cursor = end;
	}
	return cursor < prose.length ? out + transform(cursor, prose.length) : out;
}

/** Finds non-overlapping inline code, `[...](...)`, `[...][...]`, `[[...]]`, `![...]`, and `<...>` spans in O(n) time. */
export function findProtectedMarkdownSpans(text: string) {
	const spans: Array<[start: number, end: number, math: boolean]> = [];
	const bracketStack: number[] = [];
	const label = /\[(?:\\.|[^\\[\]\n])*\]/y;
	const closers = indexCodeClosers(text);
	const exhausted = new Map<string, number>();
	let noCloseParenUntil = -1, noCloseWikiUntil = -1, noCloseAngleUntil = -1;
	const pushSpan = (start: number, end: number, math = false) => {
		while (spans.length > 0 && spans[spans.length - 1]![0] >= start) spans.pop();
		spans.push([start, end, math]);
	};

	for (let i = 0; i < text.length; i += 1) {
		const ch = text[i];
		const mathEnd = matchMathEnd(text, i, exhausted, closers);
		if (mathEnd !== null) {
			pushSpan(i, mathEnd, true);
			i = mathEnd - 1;
			continue;
		}
		if (ch === "\\") { i++; continue; }
		if (ch === "`") {
			let run = 1;
			while (text[i + run] === "`") run++;
			const close = closers.get(i);
			if (close !== undefined) { pushSpan(i, close + run); i = close + run - 1; }
			else i += run - 1;
			continue;
		}
		if (ch === "<") {
			if (i < noCloseAngleUntil) continue;
			let k = i + 1;
			while (k < text.length && !/[<>\n \t]/.test(text[k]!)) k++;
			if (k > i + 1 && text[k] === ">") { pushSpan(i, k + 1); i = k; }
			else noCloseAngleUntil = k;
			continue;
		}
		if (ch === "[") {
			const openIdx = i > 0 && text[i - 1] === "!" ? i - 1 : i;
			if (i + 1 < text.length && text[i + 1] === "[" && i >= noCloseWikiUntil) {
				let k = i + 2;
				while (k + 1 < text.length && text[k] !== "\n" && text[k] !== "[" && !text.startsWith("]]", k)) k++;
				if (k > i + 2 && text.startsWith("]]", k)) { pushSpan(openIdx, k + 2); i = k + 1; continue; }
				noCloseWikiUntil = k;
			}
			bracketStack.push(openIdx);
			// Escaped brackets in reference labels are not display math.
			label.lastIndex = i;
			if (label.exec(text)?.[0].includes("\\[")) i = label.lastIndex - 2;
			continue;
		}
		if (ch === "]" && bracketStack.length > 0) {
			const openIdx = bracketStack.pop()!;
			const next = text[i + 1];
			let k = i + 2;
			if (next === "(" && i + 1 >= noCloseParenUntil) {
				let depth = 0;
				for (; k < text.length && text[k] !== "\n"; k++) {
					if (text[k] === "(") depth++;
					if (text[k] === ")" && depth-- === 0) break;
				}
				if (text[k] !== ")") { noCloseParenUntil = k; continue; }
			} else if (next === "[") {
				label.lastIndex = i + 1;
				if (!label.test(text)) continue;
				k = label.lastIndex - 1;
			} else continue;
			pushSpan(openIdx, k + 1);
			if (text[openIdx] !== "!") bracketStack.length = 0;
			i = k;
		}
	}
	return spans;
}

function parseBareDeliverableToken(rawToken: string): { lead: string; path: string; trail: string } | null {
	if (!rawToken.includes(RELATIVE_DELIVERABLE_PREFIX) || rawToken.includes("://")) return null;
	let start = 0;
	while (start < rawToken.length) {
		const ch = rawToken[start]!;
		if (ch === "*" || ch === "_") start += 1;
		else if (ch === "~" && rawToken[start + 1] === "~") start += 2;
		else break;
	}
	// Skip adjacent CJK prose. Candidate validation below still requires a path prefix.
	while (isCjkLetter(rawToken.charCodeAt(start))) start++;
	let end = rawToken.length;
	while (end > start && TRAILING_PUNCT.has(rawToken[end - 1]!)) end -= 1;
	const candidate = rawToken.slice(start, end);
	if (!isValidDeliverableCandidate(candidate)) return null;
	return { lead: rawToken.slice(0, start), path: candidate, trail: rawToken.slice(end) };
}

/** Scans a prose segment (outside code blocks & spans) in O(n) time for bare deliverable paths. */
export function scanBareDeliverableProse(prose: string, onMatch?: (pathStr: string) => string): string {
	if (!prose.includes(RELATIVE_DELIVERABLE_PREFIX)) return prose;
	if (!onMatch) return prose;
	return mapUnprotectedProse(prose, (chunkStart, chunkEnd) => {
		let out = "";
		let i = chunkStart, flushed = chunkStart;
		while (i < chunkEnd) {
			if (isHardDelimiter(prose[i]!)) { i += 1; continue; }
			const tokStart = i;
			while (i < chunkEnd && !isHardDelimiter(prose[i]!)) i += 1;
			const parsed = parseBareDeliverableToken(prose.slice(tokStart, i));
			if (parsed) {
				out += prose.slice(flushed, tokStart) + parsed.lead + onMatch(parsed.path) + parsed.trail;
				flushed = i;
			}
		}
		return out + prose.slice(flushed, chunkEnd);
	});
}
