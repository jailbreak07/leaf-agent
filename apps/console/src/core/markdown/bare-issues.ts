/** Linear scan of unprotected prose, including CJK and slash-joined issue IDs. Skip code and identifiers. */

import { mapUnprotectedProse } from "./bare-deliverables.ts";

export const BARE_ISSUE_ID_RE = /^I[1-9]\d{0,6}$/;
export const hasBareIssueCandidate = (text: string): boolean => /I[1-9]/.test(text);

function isLeftBlocked(text: string, idx: number): boolean {
	if (idx <= 0) return false;
	const ch = text[idx - 1]!;
	if (/[\w\\.\-@#$%]/.test(ch)) return true;
	if (ch === "~") return text[idx - 2] !== "~";
	return (ch === ":" || ch === "=") && idx >= 2 && /[\w.:/-]/.test(text[idx - 2]!);
}

function isRightBlocked(text: string, end: number): boolean {
	if (end >= text.length) return false;
	const ch = text[end]!, next = text[end + 1] ?? "";
	if (/[\w\\@]/.test(ch)) return true;
	if (ch === "-") return /[\w-]/.test(next);
	return (ch === "." || ch === ":") && /[\w/-]/.test(next);
}

function isPathTokenCharAt(text: string, pos: number): boolean {
	if (text[pos] !== ".") return /[\w/~-]/.test(text[pos]!);
	// A trailing sentence period isn't part of a path.
	return /[/.]/.test(text[pos - 1] ?? "") || /[\w/-]/.test(text[pos + 1] ?? "");
}

/** Matches a Markdown reference link definition at line start (`   [label]: ...`) and returns line end. */
function matchRefDefinitionLineEnd(text: string, start: number, limit: number): number {
	let p = start;
	while (p < limit && p < start + 3 && text[p] === " ") p++;
	if (p >= limit || text[p] !== "[") return -1;
	let end = p + 1;
	while (end < limit && !/[\n[\]]/.test(text[end]!)) end++;
	if (end >= limit || end === p + 1 || !text.startsWith("]:", end)) return -1;
	const nl = text.indexOf("\n", end + 2);
	return nl < 0 ? limit : Math.min(nl, limit);
}

/** Advances past a bare URL body starting at `pos` (after `://` or `mailto:`), respecting balanced parens. */
function advanceUrlBody(text: string, pos: number, limit: number): number {
	let depth = 0;
	for (; pos < limit; pos++) {
		const ch = text[pos]!;
		if (/[^!-~]|[<>"'`]/.test(ch)) break;
		if (ch === "(") depth++;
		if (ch === ")" && depth-- === 0) break;
	}
	return pos;
}

/** Scans a prose segment (outside code blocks & spans) in O(n) time for standalone bare issue IDs. */
export function scanBareIssueProse(prose: string, onMatch: (issueId: string) => string, prefix: "" | "#" = ""): string {
	if (!hasBareIssueCandidate(prose)) return prose;
	let cachedSlashStart = -1;
	let cachedSlashEnd = -1;
	let cachedSlashValid = false;

	const isPureSlashIssueList = (idStart: number, idEnd: number, chunkStart: number, chunkEnd: number): boolean => {
		if (idStart >= cachedSlashStart && idEnd <= cachedSlashEnd) return cachedSlashValid;
		let tokStart = idStart;
		while (tokStart > chunkStart && isPathTokenCharAt(prose, tokStart - 1)) tokStart -= 1;
		let tokEnd = idEnd;
		while (tokEnd < chunkEnd && isPathTokenCharAt(prose, tokEnd)) tokEnd += 1;
		const parts = prose.slice(tokStart, tokEnd).split("/");
		const valid = parts.length >= 2 && parts.every((seg) => BARE_ISSUE_ID_RE.test(seg))
			&& !isLeftBlocked(prose, tokStart) && !isRightBlocked(prose, tokEnd);
		cachedSlashStart = tokStart;
		cachedSlashEnd = tokEnd;
		cachedSlashValid = valid;
		return valid;
	};

	return mapUnprotectedProse(prose, (chunkStart, chunkEnd) => {
		let out = "";
		let i = chunkStart;
		let flushed = chunkStart;
		while (i < chunkEnd) {
			// Skip Markdown reference link definitions (`[label]: url`).
			if (i === 0 || prose[i - 1] === "\n") {
				const defEnd = matchRefDefinitionLineEnd(prose, i, chunkEnd);
				if (defEnd > i) { i = defEnd; continue; }
			}

			const ch = prose[i]!;
			if (ch === ":" && i > chunkStart && prose.startsWith("://", i) && /[a-zA-Z0-9+.-]/.test(prose[i - 1]!)) {
				i = advanceUrlBody(prose, i + 3, chunkEnd);
				continue;
			}
			if (/[wWmM]/.test(ch) && !/\w/.test(prose[i - 1] ?? "")) {
				const www = i + 4 < chunkEnd && prose.slice(i, i + 4).toLowerCase() === "www." && /\w/.test(prose[i + 4]!);
				if (www || prose.slice(i, i + 7).toLowerCase() === "mailto:") {
					i = advanceUrlBody(prose, i + (www ? 4 : 7), chunkEnd);
					continue;
				}
			}

			const idStart = i++, start = idStart - prefix.length;
			if (ch !== "I" || start < chunkStart || (prefix && prose[start] !== prefix)) continue;
			while (i < chunkEnd && /\d/.test(prose[i]!)) i++;
			if (i - idStart > 8 || !BARE_ISSUE_ID_RE.test(prose.slice(idStart, i))) continue;
			if (isLeftBlocked(prose, start) || isRightBlocked(prose, i)) continue;
			const slashJoined = prose[start - 1] === "/" || prose[i] === "/";
			if (slashJoined && !isPureSlashIssueList(start, i, chunkStart, chunkEnd)) continue;
			out += prose.slice(flushed, start) + onMatch(prose.slice(idStart, i));
			flushed = i;
		}
		return out + prose.slice(flushed, chunkEnd);
	});
}
