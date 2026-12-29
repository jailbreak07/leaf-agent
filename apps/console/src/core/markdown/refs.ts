import { parseBareDeliverablePath, scanBareDeliverableProse } from "./bare-deliverables.ts";
import { BARE_ISSUE_ID_RE, hasBareIssueCandidate, scanBareIssueProse } from "./bare-issues.ts";
import {
	INPUT_RE, RECORD_RE, REF_TOKEN_RE, classifyRef, formatRefLabel, isInternalFootnoteKind,
	isPlaceholderRef, mapProseOutsideCode, splitRefParts, standaloneContent, visitWikiRefs, type MarkdownRefKind,
} from "./ref-core.ts";
export {
	classifyRefKind, describeRefSource, extractBareDeliverablePaths, extractRefs, formatRefLabel, isInternalFootnoteKind,
	mapProseOutsideCode, normalizeEscapedNewlines, stripMarkdown, type MarkdownRefKind,
} from "./ref-core.ts";
export { normalizeCjkEmphasis } from "./cjk-emphasis.ts";

const SUPERSCRIPT_DIGITS = ["⁰", "¹", "²", "³", "⁴", "⁵", "⁶", "⁷", "⁸", "⁹"] as const;
export const formatSuperscriptOrdinal = (ordinal: number): string =>
	String(Math.max(1, Math.floor(ordinal))).split("").map((ch) => SUPERSCRIPT_DIGITS[Number(ch)] ?? ch).join("");

export function parseInlineCodeRef(codeText: string): { raw: string; target: string; kind: MarkdownRefKind; embed: boolean; alias?: string } | null {
	const trimmed = codeText.trim();
	if (!trimmed || trimmed.includes("\n")) return null;
	const deliverablePath = parseBareDeliverablePath(trimmed);
	if (deliverablePath) return { raw: deliverablePath, target: deliverablePath, kind: "file", embed: true };
	if (trimmed.length > 160) return null;
	const wrapped = /^(!?)\[\[([^\]]+)\]\]$/.exec(trimmed);
	if (wrapped) {
		const embed = wrapped[1] === "!", { rawTarget, alias } = splitRefParts(wrapped[2] ?? "");
		if (!rawTarget || isPlaceholderRef(rawTarget)) return null;
		const info = classifyRef(rawTarget);
		return isInternalFootnoteKind(info.kind) || (info.kind === "issue" && !embed) ? { raw: rawTarget, target: info.target, kind: info.kind, embed, ...(alias ? { alias } : {}) } : null;
	}
	if (isPlaceholderRef(trimmed)) return null;
	if (BARE_ISSUE_ID_RE.test(trimmed)) return { raw: trimmed, target: trimmed, kind: "issue", embed: false };
	if (INPUT_RE.test(trimmed) || RECORD_RE.test(trimmed)) {
		const info = classifyRef(trimmed);
		if (isInternalFootnoteKind(info.kind)) return { raw: trimmed, target: info.target, kind: info.kind, embed: false };
	}
	return null;
}

/** Extracts inline internal footnote targets (`record` / `input`) from a single top-level block. */
export function collectBlockFootnoteTargets(raw: string): string[] {
	if (!raw || (!raw.includes("[[") && !raw.includes("`"))) return [];
	if (parseBareLine(raw)?.embed) return [];
	const targets: string[] = [];
	mapProseOutsideCode(raw, (chunk) => chunk.includes("[[") || chunk.includes("`"),
		(seg) => visitWikiRefs(seg, ({ kind, target }) => {
			if (isInternalFootnoteKind(kind)) targets.push(target);
		}),
		(fullSpan, innerCode) => {
			const parsed = parseInlineCodeRef(innerCode);
			if (parsed && isInternalFootnoteKind(parsed.kind)) targets.push(parsed.target);
			return fullSpan;
		},
	);
	return targets;
}

interface BareLineMatch { embed: boolean; raw: string; kind: MarkdownRefKind; target: string; alias?: string; }
export function parseBareLine(line: string): BareLineMatch | null {
	const { content, hadBullet } = standaloneContent(line), embed = content.startsWith("![[");
	if (!embed && !content.startsWith("[[")) {
		const path = parseBareDeliverablePath(content);
		return path ? { embed: true, raw: path, kind: "file", target: path } : null;
	}
	if (content.length < 5 || !content.endsWith("]]")) return null;
	const inner = content.slice(embed ? 3 : 2, -2).trim(), { rawTarget, alias } = splitRefParts(inner);
	if (!rawTarget || inner.includes("]") || inner.includes("[") || isPlaceholderRef(rawTarget)) return null;
	const info = classifyRef(rawTarget);
	if (hadBullet && (!embed || info.kind !== "file")) return null;
	return { embed, raw: rawTarget, kind: info.kind, target: info.target, ...(alias ? { alias } : {}) };
}

export const LEAF_REF_HREF_PREFIX = "#leaf-ref:", LEAF_EMBED_HREF_PREFIX = "#leaf-embed:";
const escapeLinkLabel = (text: string): string => text.replace(/([\\[\]])/g, "\\$1");
const LEGACY_IMAGE_TOKEN_RE = /(?<!!)\[image:[ \t]*([^\[\]\r\n]+)\][ \t]*\(((?:[^()\r\n]|\([^()\r\n]*\))+)\)/g;
const LEGACY_ATTACHMENT_PATH_RE = /^(?:.+[/\\]|[/\\])?attachments[/\\]([^/\\\r\n]+)$/i;
const SAFE_LEGACY_IMAGE_FILE_RE = /^[\p{L}\p{N}\p{M}\p{So}._ ()-]+\.(?:png|jpe?g|webp|gif|bmp|avif)$/iu;

export function rewriteLegacyAttachmentImages(markdown: string): string {
	if (!markdown.includes("[image:")) return markdown;
	return mapProseOutsideCode(markdown, (line) => line.includes("[image:") && line.includes(")"), (seg) => {
		if (!seg.includes("[image:") || !seg.includes(")")) return seg;
		LEGACY_IMAGE_TOKEN_RE.lastIndex = 0;
		return seg.replace(LEGACY_IMAGE_TOKEN_RE, (full, rawName: string, rawPath: string) => {
			const file = LEGACY_ATTACHMENT_PATH_RE.exec(rawPath.trim())?.[1];
			if (!file) return full;
			let safeFile: string;
			try { safeFile = decodeURIComponent(file); } catch { return full; }
			if (!safeFile || safeFile.length > 200 || safeFile.startsWith(".") || safeFile.includes("..") || !SAFE_LEGACY_IMAGE_FILE_RE.test(safeFile)) return full;
			const encoded = encodeURIComponent(safeFile).replaceAll("(", "%28").replaceAll(")", "%29");
			return `![${escapeLinkLabel((rawName ?? "").trim() || safeFile)}](/api/attachments/${encoded})`;
		});
	});
}

const refLink = (prefix: string, target: string, label: string) => `[${escapeLinkLabel(label)}](${prefix}${encodeURIComponent(target)})`;
function linkifyProse(seg: string): string {
	const linked = seg.replace(REF_TOKEN_RE, (full, bang: string, inner: string) => {
		const { rawTarget, alias } = splitRefParts(inner);
		if (isPlaceholderRef(rawTarget)) return full;
		return refLink(bang ? LEAF_EMBED_HREF_PREFIX : LEAF_REF_HREF_PREFIX, classifyRef(rawTarget).target, formatRefLabel(rawTarget, alias));
	});
	return scanBareDeliverableProse(linked, path => refLink(LEAF_EMBED_HREF_PREFIX, path, formatRefLabel(path)));
}

export const normalizeAttachmentIssues = (text: string) => !text.includes("#I") ? text : mapProseOutsideCode(
	text, chunk => chunk.includes("#I"), s => s, undefined, chunk => scanBareIssueProse(chunk, id => `[[${id}]]`, "#"),
);

export function linkifyMarkdownRefs(markdown: string): string {
	const hasIssues = hasBareIssueCandidate(markdown);
	const hasRefs = (text: string) => text.includes("[[") || text.includes("deliverables/") || (hasIssues && hasBareIssueCandidate(text));
	if (!hasRefs(markdown)) return markdown;
	const linkIssues = (chunk: string) => scanBareIssueProse(chunk, id => refLink(LEAF_REF_HREF_PREFIX, id, id));
	return mapProseOutsideCode(markdown, hasRefs, linkifyProse, undefined, hasIssues ? linkIssues : undefined);
}
