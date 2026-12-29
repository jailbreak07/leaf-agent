import { parseBareDeliverablePath } from "./bare-deliverables.ts";
import { detectCodeFenceOpen, isBlankLine, isCodeFenceClose, isPlaceholderRef, mapProseOutsideCode, splitRefParts, standaloneContent } from "./ref-core.ts";

export interface FrozenBlock { id: string; index: number; raw: string; }
interface FootnoteDefinitionEntry { id: string; raw: string; }

function hashBlockText(text: string): number {
	let h = 2166136261;
	for (let i = 0; i < text.length; i++) {
		h ^= text.charCodeAt(i);
		h = Math.imul(h, 16777619);
	}
	return h >>> 0;
}

const NON_FILE_REF_RE = /^(?:I\d+|input\d+(?:#L\d+(?:-L?\d+)?)?|(?:(?:message|note|tool|agent|round|ev|event|trace)\d+|inbox:\d+|body:I\d+)(?:#L\d+(?:-L?\d+)?)?)$/i;

/** Standalone file embeds may have a bullet. Other embeds stay inline. */
function isStandaloneFileEmbedLine(line: string): boolean {
	if (!line.includes("![[") && !line.includes("deliverables/")) return false;
	const { content } = standaloneContent(line);
	if (content.length >= 6 && content.startsWith("![[") && content.endsWith("]]")) {
		const inner = content.slice(3, -2).trim();
		if (!inner || inner.includes("[") || inner.includes("]")) return false;
		const { rawTarget } = splitRefParts(inner);
		if (isPlaceholderRef(rawTarget) || NON_FILE_REF_RE.test(rawTarget)) return false;
		const [pathPart] = rawTarget.split(/[?#]/);
		return Boolean(pathPart && (pathPart.includes("/") || /\.[a-z0-9]{1,8}$/i.test(pathPart)));
	}

	return parseBareDeliverablePath(content) !== null;
}

const FOOTNOTE_DEFINITION_RE = /^\s{0,3}(?:(?:>\s*)+)?\[\^([^\]\r\n]+)\]:/;
const isFootnoteContinuation = (line: string): boolean => {
	if (isBlankLine(line) || /^(?: {4}|\t)/.test(line)) return true;
	if (!/^\s{0,3}>/.test(line)) return false;
	const content = line.replace(/^\s{0,3}(?:(?:>\s*)+)?/, "");
	return !FOOTNOTE_DEFINITION_RE.test(content);
};

/** Collect top-level GFM footnote definitions without constructing an AST. */
export function extractFootnoteDefinitionEntries(source: string): FootnoteDefinitionEntry[] {
	if (!source.includes("[^")) return [];
	const normalized = source.includes("\r") ? source.replace(/\r\n/g, "\n") : source;
	const lines = normalized.split("\n"), entries: FootnoteDefinitionEntry[] = [];
	let fence: { char: string; len: number } | null = null;
	for (let i = 0; i < lines.length;) {
		const line = lines[i]!;
		if (fence) {
			if (isCodeFenceClose(line, fence.char, fence.len)) fence = null;
			i++;
			continue;
		}
		fence = detectCodeFenceOpen(line);
		if (fence) { i++; continue; }
		const match = FOOTNOTE_DEFINITION_RE.exec(line);
		if (!match) { i++; continue; }
		const start = i++;
		// GFM permits indented continuation paragraphs. Blank lines belong to the
		// definition while the next unindented line starts a normal block.
		while (i < lines.length) {
			const next = lines[i]!;
			if (isFootnoteContinuation(next)) { i++; continue; }
			break;
		}
		entries.push({ id: match[1]!.trim().toLowerCase(), raw: lines.slice(start, i).join("\n").trim() });
	}
	return entries;
}

/** Extract GFM references while ignoring fenced/inline code and definition lines. */
export function extractFootnoteReferences(source: string): string[] {
	if (!source.includes("[^")) return [];
	const refs: string[] = [];
	mapProseOutsideCode(source, (chunk) => chunk.includes("[^"), (segment) => {
		for (const line of segment.split("\n")) {
			if (FOOTNOTE_DEFINITION_RE.test(line)) continue;
			for (const match of line.matchAll(/\[\^([^\]\r\n]+)\]/g)) refs.push(match[1]!.trim().toLowerCase());
		}
		return segment;
	});
	return refs;
}

/** Freeze closed blocks once. Finalization must match a non-streaming split with an empty active tail. */
export function splitMarkdownBlocks(source: string, streaming = false) {
	if (!source) return { frozen: [], activeTail: "" };
	const lines = source.split(/\r\n|\r|\n/g);
	const footnoteEntries = extractFootnoteDefinitionEntries(source);
	const footnoteLines = new Set<number>();
	if (footnoteEntries.length) {
		let fence: { char: string; len: number } | null = null;
		for (let i = 0; i < lines.length;) {
			const line = lines[i]!;
			if (fence) {
				if (isCodeFenceClose(line, fence.char, fence.len)) fence = null;
				i++;
				continue;
			}
			fence = detectCodeFenceOpen(line);
			if (fence) { i++; continue; }
			if (!FOOTNOTE_DEFINITION_RE.test(line)) { i++; continue; }
			footnoteLines.add(i++);
			while (i < lines.length && isFootnoteContinuation(lines[i]!)) footnoteLines.add(i++);
		}
	}
	const rawBlocks: string[] = [];
	let current: string[] = [];
	let fence: { char: string; len: number } | null = null;

	const flushCurrent = () => {
		if (current.length === 0) return;
		const text = current.join("\n");
		if (text.trim()) rawBlocks.push(text);
		current = [];
	};

	for (let i = 0; i < lines.length; i++) {
		const line = lines[i]!;
		if (footnoteLines.has(i)) {
			flushCurrent();
			continue;
		}

		if (fence) {
			current.push(line);
			if (isCodeFenceClose(line, fence.char, fence.len)) fence = null;
			continue;
		}

		if (isBlankLine(line)) {
			flushCurrent();
			continue;
		}

		fence = detectCodeFenceOpen(line);
		if (fence) flushCurrent();
		else if ((!streaming || i < lines.length - 1) && isStandaloneFileEmbedLine(line)) {
			flushCurrent();
			rawBlocks.push(line);
			continue;
		}

		current.push(line);
	}

	if (!streaming) flushCurrent();
	const activeTail = current.join("\n");
	const frozen = rawBlocks.map((raw, index) => ({ id: `b${index}-${hashBlockText(raw).toString(36)}`, index, raw }));
	const footnoteRaw = footnoteEntries.map((entry) => entry.raw).join("\n\n");
	if (footnoteRaw) frozen.push({ id: `footnotes-${hashBlockText(footnoteRaw).toString(36)}`, index: frozen.length, raw: footnoteRaw });
	return { frozen, activeTail };
}
