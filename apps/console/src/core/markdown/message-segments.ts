import { parseBareLine } from "./refs.ts";

type MessageSegment = { kind: "markdown"; text: string } | { kind: "issue_embed"; issueId: string; alias?: string };
const INLINE_ISSUE_EMBED_RE = /!\[\[\s*(I\d+)(?:\s*\|\s*([^\]]+))?\s*\]\]/g;

/** Keep code spans in the Markdown slices, matching issue embeds only in intervening prose. */
function splitLineInlineIssueEmbeds(line: string): MessageSegment[] {
	const out: MessageSegment[] = [];
	let markdownStart = 0, start = 0;
	const pushMarkdown = (end: number) => { const text = line.slice(markdownStart, end); if (text.trim()) out.push({ kind: "markdown", text }); };
	const scan = (from: number, to: number) => {
		for (const match of line.slice(from, to).matchAll(INLINE_ISSUE_EMBED_RE)) {
			pushMarkdown(from + match.index);
			const alias = match[2]?.trim();
			out.push({ kind: "issue_embed", issueId: match[1]!, ...(alias && !/^\d+$/.test(alias) ? { alias } : {}) });
			markdownStart = from + match.index + match[0].length;
		}
	};
	for (let i = 0; i < line.length; i++) {
		if (line[i] !== "`") continue;
		let run = 1;
		while (line[i + run] === "`") run++;
		const close = line.indexOf("`".repeat(run), i + run);
		if (close < 0) continue;
		scan(start, i);
		start = close + run;
		i = start - 1;
	}
	scan(start, line.length);
	if (out.length) pushMarkdown(line.length);
	return out;
}

/** Splits a message body into Markdown and embedded issue card segments (`![[I42]]`), respecting code blocks/spans. */
export function splitMessageSegments(source: string): MessageSegment[] {
	if (!source.includes("![[")) return [{ kind: "markdown", text: source }];
	const segments: MessageSegment[] = [];
	let mdLines: string[] = [], fence = "";
	const flushMd = () => { const text = mdLines.join("\n"); if (text.trim()) segments.push({ kind: "markdown", text }); mdLines = []; };
	for (const line of source.split("\n")) {
		const trimmed = line.trimStart();
		if (fence) {
			if (trimmed.startsWith(fence) && !trimmed.slice(fence.length).replaceAll(fence[0]!, "").trim()) fence = "";
			mdLines.push(line); continue;
		}
		if ((fence = /^(`{3,}|~{3,})/.exec(trimmed)?.[0] ?? "")) { mdLines.push(line); continue; }
		const bare = parseBareLine(line);
		if (bare?.embed && bare.kind === "issue") {
			flushMd();
			segments.push({ kind: "issue_embed", issueId: bare.target, ...(bare.alias ? { alias: bare.alias } : {}) });
			continue;
		}
		const embeds = line.includes("![[") ? splitLineInlineIssueEmbeds(line) : [];
		if (embeds.length) { flushMd(); segments.push(...embeds); } else mdLines.push(line);
	}
	flushMd();
	return segments;
}
