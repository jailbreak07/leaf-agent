import type { DraftQuote } from "@leaf/platform/artifact-bridge";
import { DRAFT_PREFIX } from "./drafts.ts";
export type { DraftQuote };
const MAX_EXCERPT_CHARS = 240;

export function makeQuoteExcerpt(raw: string): string {
	const cleaned = raw.replace(/\r\n?/g, "\n").trim();
	if (cleaned.length <= MAX_EXCERPT_CHARS) return cleaned;
	return `${cleaned.slice(0, MAX_EXCERPT_CHARS - 1).trimEnd()}…`;
}

export type QuoteTarget = Pick<DraftQuote, "sourceMessageId" | "sourceScopeKey" | "sourceSeq">;
export function parseQuoteAnchor(href: string): QuoteTarget | null {
	const match = /^#message-([\w.:-]+)(?:@([1-9]\d*))?(?:\/(thread:main|thread:actor:[\w.:-]{1,64}|issue:I\d+))?$/.exec(href);
	if (!match) return null;
	return { sourceMessageId: match[1]!, ...(match[2] && { sourceSeq: Number(match[2]) }), ...(match[3] && { sourceScopeKey: DRAFT_PREFIX + match[3] }) };
}

export function quoteAnchor(quote: QuoteTarget, scopeKey: string): string {
	const { sourceScopeKey: origin, sourceMessageId: id, sourceSeq } = quote;
	const other = origin && origin !== scopeKey && origin.startsWith(DRAFT_PREFIX) ? "/" + origin.slice(DRAFT_PREFIX.length) : "";
	const inbox = /^(?:inbox:)?[1-9]\d*$/.test(id);
	if (!inbox && !sourceSeq && !(origin ?? scopeKey).startsWith(DRAFT_PREFIX + "thread:actor:")) return "";
	const href = "#message-" + id + (!inbox && sourceSeq ? "@" + sourceSeq : "") + other;
	return parseQuoteAnchor(href) ? href : "";
}

/** Keep the reference in the Markdown itself, including after a reload. */
export function formatQuoteBlock(quote: DraftQuote): string {
	const author = quote.authorLabel.trim() || "Agent";
	const lines = quote.excerpt.replace(/\r\n?/g, "\n").split("\n").map((line) => line.trimEnd())
		.filter((line, idx, arr) => line.length > 0 || (idx > 0 && idx < arr.length - 1));
	if (lines.length === 0) return "";
	const anchor = quoteAnchor(quote, quote.scopeKey);
	const header = anchor ? "[" + author.replace(/[[\]\\\r\n]/g, "_") + "](" + anchor + ")" : author;
	return ["> " + header, ...lines.map(l => l ? "> " + l : ">")].join("\n");
}

export function formatQuotedMessage(quote: DraftQuote | null | undefined, body: string): string {
	const text = body.trim(), block = quote && text && formatQuoteBlock(quote);
	return block ? block + "\n\n" + text : text;
}

/** Copy only user-facing model text. DOM chrome, tool output and thinking are excluded. */
export function extractCopyText(input: { text?: string | null; preface?: readonly string[] }): string {
	return [...(input.preface ?? []), input.text ?? ""].map(part => part.trim()).filter(Boolean).join("\n\n");
}

const PURE_ATTACHMENT_MD = /(?:!\[[^\]]*\]\([^)]+\)|\[[^\]]*\]\(\/api\/(?:files|images)\/[^)]+\))/g;

/** Returns true only when a message contains non-empty quotable prose (excludes empty / attachment-only messages). */
export function hasQuotableText(text: string | null | undefined): boolean {
	if (!text) return false;
	return text.replace(PURE_ATTACHMENT_MD, "").trim().length > 0;
}
