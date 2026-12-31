// Browser-safe host and opaque-frame helpers shared across Console, Gateway, and BRIDGE_RUNTIME.

export const ARTIFACT_QUOTE_LIMIT = 16_000;
// The standalone host inlines this function after minification. Pass the
// limit explicitly so its serialized body has no module-local references.
export function formatArtifactQuote(sourceLabel: string, excerpt: string, limit: number): string {
  const cleanSource = sourceLabel.trim() || "交付物";
  let cleanExcerpt = excerpt.trim();
  if (cleanExcerpt.length > limit) cleanExcerpt = `${cleanExcerpt.slice(0, limit).replace(/[\uD800-\uDBFF]$/, "")}…（选区过长，后续内容已截断）`;
  return `关于交付物「${cleanSource}」中的这段内容：\n> ${cleanExcerpt.replace(/\r?\n/g, "\n> ")}\n`;
}

// Also inlined into the standalone host via toString(). Keep this function
// self-contained. Only the host supplies the endpoint and the issue scope.
export async function forwardPageState(
  url: string | null, message: Record<string, unknown>, credentials: "same-origin" | "include" | "omit" = "same-origin",
) {
  const { leaf, reqId, state, expectedRevision } = message;
  const write = leaf === "page-state:set";
  if ((!write && leaf !== "page-state:get") || typeof reqId !== "string" || !/^[\w:-]{1,128}$/.test(reqId)) return;
  const reply = { leaf: leaf + "-result", reqId };
  const failure = { ...reply, ok: false, ...(!write && { state: null, revision: 0 }) };
  if (!url) return failure;
  try {
    let body: string | undefined;
    if (write) {
      if (!state || typeof state !== "object" || Array.isArray(state)) return failure;
      if (expectedRevision !== undefined && (typeof expectedRevision !== "number" || !Number.isSafeInteger(expectedRevision)
        || expectedRevision < 0 || expectedRevision >= Number.MAX_SAFE_INTEGER)) return failure;
      const json = JSON.stringify(state);
      if (json[0] !== "{" || new TextEncoder().encode(json).length > 32 * 1024) return failure;
      // Gateway accepts the next revision and rejects stale writes with 409.
      body = JSON.stringify({ state, revision: expectedRevision === undefined ? undefined : expectedRevision + 1 });
    }
    const response = await fetch(url, {
      method: write ? "PUT" : "GET", body, credentials, redirect: "error", cache: "no-store",
      headers: write ? { "Content-Type": "application/json" } : {},
    });
    const data = await response.json();
    if (write && response.status === 409) {
      return { ...reply, ok: false, conflict: true, revision: data.currentRevision, state: data.state };
    }
    if (!response.ok || data?.ok !== true) return failure;
    return { ...reply, ok: true, state: data.state ?? null, revision: data.revision ?? 0 };
  } catch { return failure; }
}

// Also inlined in the opaque HTML frame. Preserve the DOM, selection and focus
// when a hit spans inline markup or wraps inside a long paragraph.
export function revealArtifactMatch(root: HTMLElement, text: string) {
  const fold = (s: string) => s.toLowerCase().replace(/\s+/g, "");
  const query = fold(text);
  if (!query) return;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const nodes: { node: Text; start: number }[] = [];
  let body = "";
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    if (!n.parentElement || n.parentElement.closest("script,style,template,noscript,textarea,[hidden],[aria-hidden=true]")) continue;
    const node = n as Text, part = fold(node.data);
    if (!part) continue;
    nodes.push({ node, start: body.length });
    body += part;
  }
  const point = (index: number, end: boolean): [Text, number] => {
    const { node, start } = nodes.findLast(n => n.start <= index)!;
    let pos = start, offset = 0;
    for (const ch of node.data) {
      pos += fold(ch).length;
      if (pos > index) return [node, offset + (end ? ch.length : 0)];
      offset += ch.length;
    }
    return [node, offset];
  };
  for (let i = body.indexOf(query); i >= 0; i = body.indexOf(query, i + query.length)) {
    const range = document.createRange();
    range.setStart(...point(i, false));
    range.setEnd(...point(i + query.length - 1, true));
    if (!range.getClientRects().length) continue;
    const first = range.startContainer.parentElement!;
    first.scrollIntoView({ block: "center", inline: "nearest" });
    const scroller = root === document.body ? document.scrollingElement : root;
    if (scroller) {
      const rect = range.getClientRects()[0]!;
      const top = scroller === document.scrollingElement ? 0 : scroller.getBoundingClientRect().top;
      scroller.scrollTop += rect.top - top - (scroller.clientHeight - rect.height) / 2;
    }
    if (typeof Highlight !== "undefined" && CSS.highlights) {
      const hit = new Highlight(range);
      const style = document.createElement("style");
      style.textContent = "::highlight(leaf-hit){background:#ffd657a8;color:#312602}";
      document.head.append(style);
      CSS.highlights.set("leaf-hit", hit);
      setTimeout(() => {
        if (CSS.highlights.get("leaf-hit") === hit) CSS.highlights.delete("leaf-hit");
        style.remove();
      }, 4500);
    } else {
      const selection = window.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
      setTimeout(() => { if (selection?.rangeCount && selection.getRangeAt(0) === range) selection.removeAllRanges(); }, 4500);
    }
    return;
  }
}

// Shared with the opaque frame via toString(). Capture and restore positions
// in the same rendered text, excluding source markup, gutters and popup controls.
export function indexAnnotationText(root: HTMLElement) {
  const nodes: { node: Text; start: number; line?: number }[] = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let text = "";
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    const parent = n.parentElement;
    if (!n.nodeValue || parent?.closest("script,style,template,noscript,textarea,[hidden],[aria-hidden=true],.select-none,[data-leaf-sel-quote],[data-leaf-sel-annotation]")) continue;
    const lineElement = parent?.closest<HTMLElement>("[data-diff-line]");
    const line = Number(lineElement?.dataset.newLine || lineElement?.dataset.oldLine || parent?.closest<HTMLElement>("[data-line-index]")?.dataset.lineIndex) || undefined;
    if (line && text && nodes.at(-1)?.line !== line) text += "\n";
    nodes.push({ node: n as Text, start: text.length, line });
    text += n.nodeValue;
  }

  const contextAt = (start: number, end: number) => ({
    beforeText: text.slice(Math.max(0, start - 80), start).replace(/\s+/g, " ").trim(),
    afterText: text.slice(end, end + 80).replace(/\s+/g, " ").trim(),
  });
  function context(range: Range) {
    const first = nodes.find(n => range.intersectsNode(n.node)), last = nodes.findLast(n => range.intersectsNode(n.node));
    if (!first || !last) return;
    const start = first.start + (range.startContainer === first.node ? range.startOffset : 0);
    const end = last.start + (range.endContainer === last.node ? range.endOffset : last.node.length);
    const selected = text.slice(start, end);
    return { ...contextAt(end - selected.trimStart().length, start + selected.trimEnd().length), lineStart: first.line, lineEnd: last.line };
  }

  function find({ quote, beforeText, afterText, lineStart }: { quote: string; beforeText?: string; afterText?: string; lineStart?: number }) {
    const line = lineStart ? nodes.find(n => n.line === lineStart) : undefined;
    if (!quote || (lineStart && !line)) return;
    const stop = line ? line.start + line.node.length : text.length;
    // Prefer both sides, but allow one side of the passage to change.
    let best = -1, bestScore = -1;
    for (let at = text.indexOf(quote, line?.start ?? 0); at >= 0 && at < stop; at = text.indexOf(quote, at + 1)) {
      if (!beforeText && !afterText) { best = at; break; }
      const around = contextAt(at, at + quote.length);
      const score = Number(beforeText ? around.beforeText.endsWith(beforeText) : !around.beforeText)
        + Number(afterText ? around.afterText.startsWith(afterText) : !around.afterText);
      if (score > bestScore) { bestScore = score; best = at; }
      if (score === 2) break;
    }
    if (best < 0) return;
    const end = best + quote.length;
    const first = nodes.findLast(n => n.start <= best), last = nodes.findLast(n => n.start < end);
    if (!first || !last) return;
    const range = document.createRange();
    range.setStart(first.node, best - first.start);
    range.setEnd(last.node, end - last.start);
    return range;
  }
  return { context, find };
}

const HTML_SKIP_TAGS = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "HEAD", "IFRAME", "OBJECT", "EMBED", "CANVAS"]);
const HTML_PARA_TAGS = new Set(["H1", "H2", "H3", "H4", "H5", "H6", "P", "BLOCKQUOTE", "PRE", "TABLE", "UL", "OL", "DL", "SECTION", "ARTICLE", "HEADER", "FOOTER", "MAIN", "ASIDE", "NAV", "FIGURE", "DETAILS", "HR"]);
const HTML_LINE_TAGS = new Set(["DIV", "LI", "TR", "DT", "DD", "FIGCAPTION", "SUMMARY", "CAPTION", "ADDRESS", "FORM", "FIELDSET"]);
const DISPLAY_NONE_RE = /(?:^|;)\s*display\s*:\s*none\b/i;

export function extractHtmlPlainText(rawHtml: string): string {
	if (!rawHtml) return "";
	if (typeof DOMParser === "undefined") {
		return rawHtml.replace(/<(script|style|noscript|template)\b[\s\S]*?<\/\1>/gi, "").replace(/<br\s*\/?>/gi, "\n").replace(/<\/(?:p|div|h[1-6]|li|tr|blockquote|pre|section|article|header|footer)>/gi, "\n").replace(/<[^>]+>/g, " ").replace(/ +\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
	}
	const doc = new DOMParser().parseFromString(rawHtml, "text/html");
	let out = "", rowCell = false;
	const pushBreak = (n: number) => {
		if (!out) return;
		const trailing = /\n+$/.exec(out)?.[0].length ?? 0;
		if (trailing < n) out += "\n".repeat(n - trailing);
	};
	const pushText = (val: string, inPre: boolean) => {
		if (!val) return;
		if (inPre) { out += val.replace(/\r\n?/g, "\n"); return; }
		let collapsed = val.replace(/[ \t\r\n\f\u00a0]+/g, " ");
		if (!out || /[ \t\n]$/.test(out)) collapsed = collapsed.replace(/^ /, "");
		if (collapsed) out += collapsed;
	};
	const walk = (node: Node, inPre: boolean) => {
		if (node.nodeType === 3) { pushText(node.nodeValue ?? "", inPre); return; }
		if (node.nodeType !== 1) return;
		const el = node as Element, tag = el.tagName.toUpperCase();
		if (HTML_SKIP_TAGS.has(tag) || el.hasAttribute("hidden") || el.hasAttribute("data-leaf-sel-quote") || DISPLAY_NONE_RE.test(el.getAttribute("style") ?? "")) return;
		if (tag === "BR") { out += "\n"; return; }
		if (tag === "HR") { pushBreak(2); return; }
		if (tag === "TEXTAREA") { pushText((el as HTMLTextAreaElement).value ?? el.textContent ?? "", true); return; }
		if (tag === "SELECT") { pushText(Array.from((el as HTMLSelectElement).options).filter((o) => o.selected).map((o) => (o.textContent ?? "").trim()).filter(Boolean).join(", "), false); return; }
		if (tag === "INPUT") {
			const it = ((el as HTMLInputElement).type || el.getAttribute("type") || "text").toLowerCase();
			if (it !== "hidden" && it !== "password") pushText(it === "checkbox" || it === "radio" ? ((el as HTMLInputElement).checked ? "[x] " : "[ ] ") : ((el as HTMLInputElement).value ?? ""), false);
			return;
		}
		if (tag === "SVG") {
			for (const label of el.querySelectorAll("text,foreignObject")) { pushBreak(1); walk(label, false); pushBreak(1); }
			return;
		}
		if (tag === "TABLE") {
			const lines: string[] = [];
			let hasText = false;
			const visible = (node: Element) => !node.hasAttribute("hidden") && !DISPLAY_NONE_RE.test(node.getAttribute("style") ?? "");
			for (const row of Array.from((el as HTMLTableElement).rows)) {
				if (!visible(row) || !visible(row.parentElement!)) continue;
				const cells = Array.from(row.cells).filter(visible);
				if (!cells.length) continue;
				const values = cells.map(cell => {
					const saved = out;
					out = "";
					for (const child of cell.childNodes) walk(child, false);
					const value = out.trim().replace(/\s+/g, " ").replace(/\|/g, "\\|");
					out = saved;
					return value;
				});
				if (values.some(Boolean)) hasText = true;
				lines.push("| " + values.join(" | ") + " |");
				if (lines.length === 1 && cells.some(cell => cell.tagName === "TH")) lines.push("| " + cells.map(() => "---").join(" | ") + " |");
			}
			if (hasText) { pushBreak(2); out += lines.join("\n"); pushBreak(2); }
			return;
		}
		if (tag === "TR") { const prev = rowCell; rowCell = false; pushBreak(1); for (let c = el.firstChild; c; c = c.nextSibling) walk(c, inPre); pushBreak(1); rowCell = prev; return; }
		if (tag === "TD" || tag === "TH") { if (rowCell) out += "\t"; rowCell = true; for (let c = el.firstChild; c; c = c.nextSibling) walk(c, inPre); return; }
		if (tag === "DETAILS" && !el.hasAttribute("open")) { pushBreak(2); const s = Array.from(el.children).find((c) => c.tagName.toUpperCase() === "SUMMARY"); if (s) walk(s, inPre); pushBreak(2); return; }
		const isPara = HTML_PARA_TAGS.has(tag), isLine = HTML_LINE_TAGS.has(tag);
		if (isPara) pushBreak(2); else if (isLine) pushBreak(1);
		for (let c = el.firstChild; c; c = c.nextSibling) walk(c, inPre || tag === "PRE");
		if (isPara) pushBreak(2); else if (isLine) pushBreak(1);
	};
	if (doc.body) walk(doc.body, false);
	const bodyText = out.replace(/ +\t/g, "\t").replace(/ +\n/g, "\n").replace(/\n{3,}/g, "\n\n").replace(/^[ \n]+|[ \n]+$/g, "");
	return bodyText.trim() ? bodyText : (doc.title ?? "").trim();
}
