import { mapProseOutsideCode } from "./ref-core.ts";
import { splitMarkdownBlocks, type FrozenBlock } from "./block-splitter.ts";
import { linkifyMarkdownMath } from "./math.ts";
import { extractRefs, linkifyMarkdownRefs, normalizeCjkEmphasis, rewriteLegacyAttachmentImages } from "./refs.ts";

export const CHUNK_PARSE_THRESHOLD_BYTES = 16 * 1024;
const MAX_STREAM_CACHE_ENTRIES = 256;
export const ASYNC_BLOCK_BATCH = 24;
export interface PreparedBlock extends FrozenBlock { source: string; }

const MARKDOWN_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const CONTROL_OR_BACKSLASH_RE = /[\\\x00-\x1f\x7f]/;

/** Allow web/mail links, hash anchors, same-origin paths, and safe relative paths without root-escaping traversal. */
export function isSafeMarkdownHref(rawHref: string): boolean {
	const href = rawHref.trim();
	if (!href || CONTROL_OR_BACKSLASH_RE.test(href)) return false;
	if (href.startsWith("#")) return true;
	if (href.startsWith("/")) return !href.startsWith("//") && !href.startsWith("/\\");
	if (MARKDOWN_SCHEME_RE.test(href)) {
		try {
			const parsed = new URL(href);
			return parsed.protocol === "http:" || parsed.protocol === "https:" || parsed.protocol === "mailto:";
		} catch { return false; }
	}
	const pathPart = href.split(/[?#]/, 1)[0] ?? "";
	if (!pathPart) return false;
	const firstSlash = pathPart.indexOf("/");
	const firstSeg = firstSlash >= 0 ? pathPart.slice(0, firstSlash) : pathPart;
	if (firstSeg.includes(":")) return false;
	let depth = 0;
	for (const rawSeg of pathPart.split("/")) {
		if (!rawSeg || rawSeg === ".") continue;
		let decoded: string;
		try { decoded = decodeURIComponent(rawSeg); } catch { return false; }
		if (!decoded || decoded.includes("/") || decoded.includes("\\") || CONTROL_OR_BACKSLASH_RE.test(decoded)) return false;
		if (decoded === ".") continue;
		if (decoded === "..") {
			depth--;
			if (depth < 0) return false;
		} else {
			depth++;
		}
	}
	return true;
}

/** Deterministic GitHub-style slug for Markdown heading anchors (Unicode-aware). */
export function slugifyMarkdownHeading(text: string): string {
	return text
		.trim()
		.toLowerCase()
		.replace(/[^\p{Letter}\p{Number}\s_-]+/gu, "")
		.replace(/\s+/g, "-")
		.replace(/^-+|-+$/g, "");
}

// Keep this line scanner deliberately small, while still accepting escaped
// brackets in labels such as `[a\\[b\\]c]: /target`. A plain `[^]]+` capture
// stops at the first escaped closing bracket and silently drops that link.
const LINK_DEFINITION_RE = /^\s{0,3}\[((?:\\.|[^\]\\\r\n])+)]\s*:\s*(\S+)(?:\s+["'(](.*)["')])?\s*$/;
const LINK_DEF_CANDIDATE_RE = /^[ \t]{0,3}\[(?!\^)[^\r\n]+\]\s*:/m;
const normalizeDefinitionId = (id: string): string => id
	.replace(/(?:^|\n)\s{0,3}>\s?/g, " ")
	.replace(/\\([\\[\]])/g, "$1")
	.trim().toLowerCase().replaceAll("ß", "ss").replace(/\s+/g, " ");

interface ScannedDefinition { id: string; raw: string; }

function scanLinkDefinitions(source: string): ScannedDefinition[] {
	const definitions = new Map<string, string>(), len = source.length;
	let fence: { char: string; len: number } | null = null;
	for (let lineStart = 0; lineStart < len;) {
		const nl = source.indexOf("\n", lineStart);
		const rawEnd = nl === -1 ? len : nl;
		const lineEnd = rawEnd > lineStart && source.charCodeAt(rawEnd - 1) === 13 ? rawEnd - 1 : rawEnd;
		let p = lineStart, spaces = 0;
		while (p < lineEnd && spaces < 3 && source.charCodeAt(p) === 32) { p++; spaces++; }
		if (fence) {
			if (p < lineEnd && source[p] === fence.char) {
				let runEnd = p;
				while (runEnd < lineEnd && source[runEnd] === fence.char) runEnd++;
				if (runEnd - p >= fence.len) {
					let blank = true;
					for (let k = runEnd; k < lineEnd; k++) {
						const c = source.charCodeAt(k);
						if (c !== 32 && c !== 9) { blank = false; break; }
					}
					if (blank) fence = null;
				}
			}
			lineStart = rawEnd + 1;
			continue;
		}
		if (p < lineEnd) {
			const code = source.charCodeAt(p);
			if (code === 96 || code === 126) {
				const ch = source[p]!;
				let runEnd = p;
				while (runEnd < lineEnd && source[runEnd] === ch) runEnd++;
				if (runEnd - p >= 3 && (code === 126 || (() => { const bt = source.indexOf("`", runEnd); return bt === -1 || bt >= lineEnd; })())) {
					fence = { char: ch, len: runEnd - p };
					lineStart = rawEnd + 1;
					continue;
				}
			}
		}
		// Fast pre-scan: only slice lines matching `^\s{0,3}\[[^\]]+\]:` (excluding GFM `[^...]:`).
		let q = p;
		while (q < lineEnd && q - lineStart < 3 && (source.charCodeAt(q) === 32 || source.charCodeAt(q) === 9)) q++;
		if (q < lineEnd && source.charCodeAt(q) === 91 && (q + 1 >= lineEnd || source.charCodeAt(q + 1) !== 94)) {
			const closeIdx = source.indexOf("]", q + 1);
			if (closeIdx !== -1 && closeIdx < lineEnd) {
				const colonIdx = source.indexOf(":", closeIdx + 1);
				if (colonIdx !== -1 && colonIdx < lineEnd) {
					const line = source.slice(lineStart, lineEnd);
					const match = LINK_DEFINITION_RE.exec(line);
					if (match) {
						const id = normalizeDefinitionId(match[1]!);
						if (!definitions.has(id)) definitions.set(id, line.trim() + "\n\n");
					}
				}
			}
		}
		lineStart = rawEnd + 1;
	}
	return Array.from(definitions, ([id, raw]) => ({ id, raw }));
}

function scanLinkReferenceIds(segment: string, definitions: ReadonlyMap<string, string>, used: Set<string>): void {
	const parseBracket = (start: number): { end: number; value: string } | null => {
		if (segment[start] !== "[") return null;
		let depth = 1, escaped = false;
		for (let i = start + 1; i < segment.length; i++) {
			const ch = segment[i]!;
			if (escaped) { escaped = false; continue; }
			if (ch === "\\") { escaped = true; continue; }
			if (ch === "[") depth++;
			else if (ch === "]" && --depth === 0) return { end: i, value: segment.slice(start + 1, i) };
		}
		return null;
	};
	for (let i = 0; i < segment.length; i++) {
		if (segment[i] !== "[" || (i > 0 && segment[i - 1] === "\\")) continue;
		const label = parseBracket(i);
		if (!label) continue;
		// Image references can be nested in the outer link label, for example
		// `[![map][pic]][target]`. Walk that label as prose too so the inner
		// image definition is injected into the same render block.
		if (label.value.includes("[")) scanLinkReferenceIds(label.value, definitions, used);
		const next = label.end + 1;
		if (segment[next] === "[") {
			const target = parseBracket(next);
			if (target) {
				const id = normalizeDefinitionId(target.value || label.value);
				if (definitions.has(id)) used.add(id);
				i = target.end;
			}
		} else if (segment[next] !== "(" && segment[next] !== ":") {
			const id = normalizeDefinitionId(label.value);
			if (definitions.has(id)) used.add(id);
		}
	}
}

// Scan only definition-bearing documents. This avoids a full AST parse on ordinary
// prose containing `]:` such as array slices and bracketed labels.
export function linkDefinitions(source: string, blocks: readonly Pick<FrozenBlock, "raw">[], tail = "") {
	if ((!tail && blocks.length <= 1) || !LINK_DEF_CANDIDATE_RE.test(source)) return [];
	const scanned = scanLinkDefinitions(source), first = new Map(scanned.map(({ id, raw }) => [id, raw] as const));
	if (!first.size) return [];
	const allBlocks = tail ? [...blocks, { raw: tail }] : blocks;
	return allBlocks.map(({ raw }) => {
		if (!raw.includes("[")) return "";
		const used = new Set<string>();
		const scan = (segment: string) => {
			if (!segment.includes("[")) return segment;
			// A multiline reference inside a blockquote carries `>` on each
			// continuation line. Remove that Markdown marker before flattening
			// whitespace so its label normalizes to the same id as the definition.
			const inlineSegment = segment.includes("\n")
				? segment.replace(/\r?\n\s{0,3}>\s?/g, " ").replace(/\r?\n\s*/g, " ")
				: segment;
			scanLinkReferenceIds(inlineSegment, first, used);
			return segment;
		};
		if (!raw.includes("`") && !raw.includes("~") && !raw.includes("    ") && !raw.includes("\t")) {
			scan(raw);
		} else {
			mapProseOutsideCode(raw, (chunk) => chunk.includes("["), scan);
		}
		return used.size ? Array.from(used, id => first.get(id)).join("") : "";
	});
}
export function prepareMarkdownBlock(raw: string): string {
	if (!raw.trim()) return "";
	// Markdown would collapse the leading pair of backslashes in UNC paths.
	if (raw.includes("\\\\")) raw = mapProseOutsideCode(raw, () => true, p => p.replace(/(?<!\\)\\\\(?=[^\\\s]+\\)/g, "$&$&"));
	return linkifyMarkdownMath(linkifyMarkdownRefs(rewriteLegacyAttachmentImages(normalizeCjkEmphasis(raw))));
}

export function prepareFrozenBlock({ id, index, raw }: FrozenBlock): PreparedBlock {
	return { id, index, raw, source: prepareMarkdownBlock(raw) };
}

export function prepareStreamingMarkdown(source: string, cache?: Map<string, PreparedBlock>, maxCacheEntries = MAX_STREAM_CACHE_ENTRIES) {
	const { frozen, activeTail } = splitMarkdownBlocks(source, true);
	const preparedFrozen = frozen.map((block) => {
		const cached = cache?.get(block.id);
		if (cached && cached.raw === block.raw) return cached;
		const item = prepareFrozenBlock(block);
		if (cache) {
			cache.delete(block.id);
			cache.set(block.id, item);
			while (cache.size && cache.size > maxCacheEntries) cache.delete(cache.keys().next().value!);
		}
		return item;
	});
	// The block splitter already keeps incomplete fences and inline tokens in
	// the active tail. ReactMarkdown safely renders that text as it arrives, so
	// avoid a second full Markdown parser/stringifier pass on every token batch.
	const repairedTail = activeTail;
	return { frozen: preparedFrozen, activeTailRaw: activeTail, activeTailSource: prepareMarkdownBlock(repairedTail) };
}

function yieldFrame(): Promise<void> {
	return new Promise((resolve) => {
		if (typeof requestAnimationFrame === "function") requestAnimationFrame(() => resolve());
		else setTimeout(resolve, 0);
	});
}

interface PrepareMarkdownAsyncOptions {
	frozen?: readonly FrozenBlock[]; startIndex?: number;
	onBatch?: (batch: PreparedBlock[]) => void; isCancelled?: () => boolean; skipRefs?: boolean;
}

/** Batch large documents across frames to avoid double-bundling the parser in a worker. */
export async function prepareMarkdownAsync(markdown: string, opts?: PrepareMarkdownAsyncOptions): Promise<{ blocks: PreparedBlock[]; refs: ReturnType<typeof extractRefs> }> {
	if (!opts?.frozen && markdown.length <= CHUNK_PARSE_THRESHOLD_BYTES) return { blocks: splitMarkdownBlocks(markdown, false).frozen.map(prepareFrozenBlock), refs: opts?.skipRefs ? [] : extractRefs(markdown) };
	const frozen = opts?.frozen ?? splitMarkdownBlocks(markdown, false).frozen;
	const start = Math.max(0, opts?.startIndex ?? 0);
	const blocks: PreparedBlock[] = [];
	for (let i = start; i < frozen.length; i += ASYNC_BLOCK_BATCH) {
		if (opts?.isCancelled?.()) break;
		if (i > 0) await yieldFrame();
		if (opts?.isCancelled?.()) break;
		const batch = frozen.slice(i, i + ASYNC_BLOCK_BATCH).map(prepareFrozenBlock);
		blocks.push(...batch);
		opts?.onBatch?.(batch);
	}
	return { blocks, refs: opts?.skipRefs ? [] : extractRefs(markdown) };
}
