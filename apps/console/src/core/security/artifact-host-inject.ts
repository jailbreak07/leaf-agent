/** Surgically prepend CSP, a trusted base, low-specificity styles and a legacy-compatible bridge
 * without building a full-document DOM tree. FrameHost still isolates srcDoc without allow-same-origin. */

import { DELIVERABLE_ARTIFACT_BASE_CSS } from "@leaf/platform/artifact-base-css";
import { BRIDGE_RUNTIME, extractHtmlPlainText } from "@leaf/platform/artifact-bridge";

interface InjectOptions { baseHref?: string; }
const HOST_MARKERS = new Set(["data-leaf-artifact-csp", "data-leaf-artifact-base", "data-leaf-artifact-layout", "data-leaf-artifact-bridge", "data-leaf-artifact-clipboard", "data-leaf-artifact-theme"]);
const VOID_TAGS = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr"]);
const RAW_TEXT_TAGS = new Set(["script", "style", "textarea", "title", "xmp", "iframe", "noembed", "noframes"]);
const HEAD_ONLY_TAGS = new Set(["base", "basefont", "bgsound", "link", "meta", "noframes", "noscript", "script", "style", "template", "title"]);
const DELIVERABLE_CAP_BASE_PATH_RE = /^\/api\/deliverables\/[^/]+\/\d+\/page\/[A-Za-z0-9._-]+\/$/;
const BASE_TAG_RE = /<base(?=[\s/>])/i;
const HOST_MARKER_ATTR_RE = /data-leaf-artifact-(?:csp|base|layout|bridge|clipboard|theme)(?=[\s=/>]|$)/i;
const hasMarkerOrBase = (html: string): boolean => BASE_TAG_RE.test(html) || HOST_MARKER_ATTR_RE.test(html);
const DOCTYPE_PREFIX = "<!doctype html>\n";

const escapeHtmlAttr = (v: string): string => v.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
function decodeHtmlEntities(v: string): string {
	if (!v.includes("&")) return v;
	return v.replace(/&(?:#x([0-9a-f]+)|#(\d+)|(amp|quot|apos|lt|gt));/gi, (m, hex, dec, named) => {
		if (hex) { const n = Number.parseInt(hex, 16); return Number.isFinite(n) && n >= 0 && n <= 0x10ffff ? String.fromCodePoint(n) : m; }
		if (dec) { const n = Number.parseInt(dec, 10); return Number.isFinite(n) && n >= 0 && n <= 0x10ffff ? String.fromCodePoint(n) : m; }
		switch (named.toLowerCase()) {
			case "amp": return "&";
			case "quot": return '"';
			case "apos": return "'";
			case "lt": return "<";
			case "gt": return ">";
			default: return m;
		}
	});
}

const isHtmlSpace = (c: number): boolean => c === 9 || c === 10 || c === 12 || c === 13 || c === 32;
const isTagNameEnd = (c: number): boolean => isHtmlSpace(c) || c === 47 || c === 62;

interface ParsedAttr { name: string; rawName: string; value: string; hasValue: boolean; }

// Use the same HTML tokenizer for finding '>' and reading attributes. Quotes
// delimit a value only immediately after '=' and optional HTML whitespace.
// In particular, quotes in names and unquoted values are literal characters.
function scanAttrs(html: string, start: number, attrs?: ParsedAttr[]): number {
	let i = start;
	while (i < html.length) {
		while (isHtmlSpace(html.charCodeAt(i)) || html.charCodeAt(i) === 47) i++;
		if (i >= html.length || html.charCodeAt(i) === 62) break;
		// An unexpected leading '=' starts a name, not a value.
		const nameStart = i++;
		while (i < html.length && !isTagNameEnd(html.charCodeAt(i)) && html.charCodeAt(i) !== 61) i++;
		const nameEnd = i;
		while (isHtmlSpace(html.charCodeAt(i))) i++;
		const hasValue = html.charCodeAt(i) === 61;
		let valueStart = i, valueEnd = i;
		if (hasValue) {
			i++;
			while (isHtmlSpace(html.charCodeAt(i))) i++;
			const quote = html.charCodeAt(i);
			if (quote === 34 || quote === 39) {
				valueStart = ++i;
				while (i < html.length && html.charCodeAt(i) !== quote) i++;
				valueEnd = i;
				if (i < html.length) i++;
			} else {
				valueStart = i;
				while (i < html.length && !isHtmlSpace(html.charCodeAt(i)) && html.charCodeAt(i) !== 62) i++;
				valueEnd = i;
			}
		}
		if (attrs) {
			const rawName = html.slice(nameStart, nameEnd);
			attrs.push({ name: rawName.toLowerCase(), rawName, value: html.slice(valueStart, valueEnd), hasValue });
		}
	}
	return i;
}

function parseTagAttrs(raw: string): ParsedAttr[] {
	const attrs: ParsedAttr[] = [];
	scanAttrs(raw, 0, attrs);
	return attrs;
}

function tagNameEnd(html: string, start: number): number {
	let i = start;
	while (i < html.length && !isTagNameEnd(html.charCodeAt(i))) i++;
	return i;
}

function readTagName(html: string, start: number): string {
	const ch = html.charCodeAt(start);
	if (!(ch >= 65 && ch <= 90) && !(ch >= 97 && ch <= 122)) return "";
	return html.slice(start, tagNameEnd(html, start));
}

// EOF is distinct from a real closing '>'. Never copy an incomplete start
// tag ahead of the CSP, where it could consume the injected markup.
function findTagEnd(html: string, ltPos: number): number {
	const start = html.charCodeAt(ltPos + 1) === 47 ? ltPos + 2 : ltPos + 1;
	return scanAttrs(html, tagNameEnd(html, start));
}

function skipComment(html: string, lt: number): number {
	if (html.startsWith("<!-->", lt)) return lt + 5;
	if (html.startsWith("<!--->", lt)) return lt + 6;
	const end = /--!?>/g;
	end.lastIndex = lt + 4;
	return end.test(html) ? end.lastIndex : html.length;
}

function applyHostThemeToHtmlTag(openTag: string): string {
	const { theme, skin } = globalThis.document?.documentElement.dataset ?? {};
	if (!theme && !skin) return openTag;
	const attrs = parseTagAttrs(openTag.slice(5, -1));
	const curTheme = attrs.find((a) => a.name === "data-theme"), curSkin = attrs.find((a) => a.name === "data-skin");
	// Only refresh themes seeded by this host. An explicit page theme survives
	// both the initial injection and a later read from the prefetch cache.
	const seeded = attrs.some(a => a.name === "data-leaf-host-theme");
	const themeEsc = theme && (!curTheme || seeded) ? escapeHtmlAttr(theme) : undefined, skinEsc = skin ? escapeHtmlAttr(skin) : undefined;
	if ((!themeEsc || (curTheme && decodeHtmlEntities(curTheme.value) === theme)) && (!skinEsc || (curSkin && decodeHtmlEntities(curSkin.value) === skin))) return openTag;
	const next: ParsedAttr[] = [];
	for (const a of attrs) {
		// Replacing a stray slash with whitespace would let a leading '='
		// attach to the previous name and open a quote across the policy.
		if (a.rawName.startsWith("=")) continue;
		if (themeEsc && (a.name === "data-theme" || a.name === "data-leaf-host-theme")) continue;
		if (skinEsc && a.name === "data-skin") continue;
		next.push({ ...a, value: a.hasValue ? escapeHtmlAttr(decodeHtmlEntities(a.value)) : "" });
	}
	if (themeEsc) for (const name of ["data-theme", "data-leaf-host-theme"]) next.push({ name, rawName: name, value: themeEsc, hasValue: true });
	if (skinEsc) next.push({ name: "data-skin", rawName: "data-skin", value: skinEsc, hasValue: true });
	return next.length ? `<html ${next.map((a) => (a.hasValue ? `${a.rawName}="${a.value}"` : a.rawName)).join(" ")}>` : "<html>";
}

// A prefetch can outlive the host theme. Surgically patch only the opening <html> tag, never parsing the body.
export function refreshArtifactTheme(srcDoc: string): string {
	if (!srcDoc.startsWith(`${DOCTYPE_PREFIX}<html`)) return srcDoc;
	const sep = srcDoc.charCodeAt(DOCTYPE_PREFIX.length + 5);
	if (!isTagNameEnd(sep)) return srcDoc;
	const end = findTagEnd(srcDoc, DOCTYPE_PREFIX.length);
	if (end === srcDoc.length) return srcDoc;
	const openTag = srcDoc.slice(DOCTYPE_PREFIX.length, end + 1);
	const nextTag = applyHostThemeToHtmlTag(openTag);
	return nextTag === openTag ? srcDoc : `${DOCTYPE_PREFIX}${nextTag}${srcDoc.slice(end + 1)}`;
}

function findRawTextCloseEnd(html: string, tag: string, from: number): number {
	let pos = from;
	while (pos < html.length) {
		const hit = html.indexOf("</", pos);
		if (hit < 0) return html.length;
		const after = hit + 2 + tag.length;
		if (isTagNameEnd(html.charCodeAt(after)) && html.slice(hit + 2, after).toLowerCase() === tag) return findTagEnd(html, hit) + 1;
		pos = hit + 2;
	}
	return html.length;
}

function findBalancedCloseEnd(html: string, tag: string, from: number): number {
	let pos = from, depth = 1;
	while (pos < html.length && depth > 0) {
		const lt = html.indexOf("<", pos);
		if (lt < 0) return html.length;
		if (html.startsWith("<!--", lt)) { pos = skipComment(html, lt); continue; }
		if (html.startsWith("</", lt)) {
			const name = readTagName(html, lt + 2).toLowerCase();
			const end = findTagEnd(html, lt) + 1;
			if (name === tag) { depth -= 1; if (depth === 0) return end; }
			pos = end; continue;
		}
		const name = readTagName(html, lt + 1).toLowerCase();
		const end = findTagEnd(html, lt) + 1;
		if (RAW_TEXT_TAGS.has(name)) { pos = findRawTextCloseEnd(html, name, end); continue; }
		if (name === tag && !html.slice(lt, end).endsWith("/>")) depth += 1;
		pos = end;
	}
	return pos;
}

function skipTrivia(html: string, start: number, skipDoctype: boolean): number {
	let pos = start;
	if (pos === 0 && html.charCodeAt(0) === 0xfeff) pos = 1;
	while (pos < html.length) {
		while (isHtmlSpace(html.charCodeAt(pos))) pos++;
		if (html.startsWith("<!--", pos)) { pos = skipComment(html, pos); continue; }
		if (html.startsWith("<?", pos) || (skipDoctype && html.slice(pos, pos + 9).toLowerCase() === "<!doctype")) {
			const end = html.indexOf(">", pos + 2);
			pos = end < 0 ? html.length : end + 1;
			continue;
		}
		break;
	}
	return pos;
}

function stripBaseAndMarkers(html: string): { cleaned: string; baseHrefs: string[] } {
	const baseHrefs: string[] = [];
	const chunks: string[] = [];
	let pos = 0, lastKeep = 0;
	while (pos < html.length) {
		const lt = html.indexOf("<", pos);
		if (lt < 0) break;
		if (html.startsWith("<!--", lt)) { pos = skipComment(html, lt); continue; }
		const nextCh = html.charCodeAt(lt + 1);
		if (nextCh === 33 || nextCh === 63) {
			const end = html.indexOf(">", lt + 2);
			if (end < 0) break;
			pos = end + 1;
			continue;
		}
		if (nextCh === 47) { pos = findTagEnd(html, lt) + 1; continue; }
		const rawTag = readTagName(html, lt + 1);
		if (!rawTag) { pos = lt + 1; continue; }
		const tag = rawTag.toLowerCase();
		const tagEnd = findTagEnd(html, lt);
		const rawAttrs = html.slice(lt + 1 + rawTag.length, tagEnd);
		if (tag === "base") {
			const hrefAttr = parseTagAttrs(rawAttrs).find((a) => a.name === "href");
			if (hrefAttr?.hasValue) baseHrefs.push(decodeHtmlEntities(hrefAttr.value).trim());
			chunks.push(html.slice(lastKeep, lt));
			lastKeep = pos = tagEnd + 1;
			continue;
		}
		if (HOST_MARKER_ATTR_RE.test(rawAttrs) && parseTagAttrs(rawAttrs).some((a) => HOST_MARKERS.has(a.name))) {
			chunks.push(html.slice(lastKeep, lt));
			const cutEnd = VOID_TAGS.has(tag) ? tagEnd + 1 : RAW_TEXT_TAGS.has(tag) ? findRawTextCloseEnd(html, tag, tagEnd + 1) : findBalancedCloseEnd(html, tag, tagEnd + 1);
			lastKeep = pos = cutEnd;
			continue;
		}
		pos = RAW_TEXT_TAGS.has(tag) ? findRawTextCloseEnd(html, tag, tagEnd + 1) : tagEnd + 1;
	}
	if (chunks.length === 0) return { cleaned: html, baseHrefs };
	chunks.push(html.slice(lastKeep));
	return { cleaned: chunks.join(""), baseHrefs };
}

function scanHeadRegion(html: string, start: number): { headClosePos: number; hasMetaCharset: boolean } {
	let pos = start, hasMetaCharset = false;
	while (pos < html.length) {
		const lt = html.indexOf("<", pos);
		if (lt < 0) return { headClosePos: html.length, hasMetaCharset };
		if (html.startsWith("<!--", lt)) { pos = skipComment(html, lt); continue; }
		if (html.startsWith("</", lt)) {
			const closeName = readTagName(html, lt + 2).toLowerCase();
			if (closeName === "head") return { headClosePos: lt, hasMetaCharset };
			pos = findTagEnd(html, lt) + 1;
			continue;
		}
		const rawTag = readTagName(html, lt + 1);
		if (!rawTag) { pos = lt + 1; continue; }
		const tag = rawTag.toLowerCase();
		if (!HEAD_ONLY_TAGS.has(tag)) return { headClosePos: lt, hasMetaCharset };
		const tagEnd = findTagEnd(html, lt);
		if (tag === "meta" && !hasMetaCharset) {
			const rawAttrs = html.slice(lt + 1 + rawTag.length, tagEnd);
			if (/\bcharset\b/i.test(rawAttrs) && parseTagAttrs(rawAttrs).some((a) => a.name === "charset")) hasMetaCharset = true;
		}
		pos = RAW_TEXT_TAGS.has(tag) ? findRawTextCloseEnd(html, tag, tagEnd + 1) : tagEnd + 1;
	}
	return { headClosePos: html.length, hasMetaCharset };
}

function httpUrlOf(value: string | undefined): URL | null {
	if (!value) return null;
	try { const u = new URL(value); return u.protocol === "http:" || u.protocol === "https:" ? u : null; }
	catch { return null; }
}

function resolveTrustedArtifactBase(baseHrefs: readonly string[], baseHref: string | undefined): URL | null {
	const hostBase = httpUrlOf(baseHref);
	if (!hostBase) return null;
	const idx = hostBase.pathname.indexOf("/api/deliverables/");
	const basePrefix = idx > 0 ? hostBase.pathname.slice(0, idx) : "";
	for (const raw of baseHrefs) {
		if (!raw || raw.startsWith("//") || raw.startsWith("/\\")) continue;
		try {
			let res: URL;
			if (raw.startsWith("/")) {
				if (DELIVERABLE_CAP_BASE_PATH_RE.test(raw)) res = new URL(`${basePrefix}${raw}`, hostBase.origin);
				else if (basePrefix && raw.startsWith(`${basePrefix}/`) && DELIVERABLE_CAP_BASE_PATH_RE.test(raw.slice(basePrefix.length))) res = new URL(raw, hostBase.origin);
				else continue;
			} else {
				res = new URL(raw);
			}
			const relPath = basePrefix ? (res.pathname.startsWith(`${basePrefix}/`) ? res.pathname.slice(basePrefix.length) : "") : res.pathname;
			if ((res.protocol === "http:" || res.protocol === "https:") && res.origin === hostBase.origin && !res.search && !res.hash && DELIVERABLE_CAP_BASE_PATH_RE.test(relPath)) return res;
		} catch { /* ignore malformed <base> */ }
	}
	return hostBase;
}

function serializeCspSource(url: string): string {
	return url.replace(/[\s;,']/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}`);
}

function extractDeliverableCapCspSources(base: URL | null): { capPrefix: string | null; artifactLibs: string[] } {
	if (!base) return { capPrefix: null, artifactLibs: [] };
	const idx = base.pathname.indexOf("/api/deliverables/");
	const basePrefix = idx > 0 ? base.pathname.slice(0, idx) : "";
	const relPath = idx >= 0 ? base.pathname.slice(idx) : base.pathname;
	const capPrefix = DELIVERABLE_CAP_BASE_PATH_RE.test(relPath)
		? serializeCspSource(`${base.origin}${base.pathname}`)
		: null;
	const artifactLibs = [serializeCspSource(`${base.origin}/artifact-libs/`)];
	if (basePrefix) artifactLibs.push(serializeCspSource(`${base.origin}${basePrefix}/artifact-libs/`));
	return { capPrefix, artifactLibs };
}

function buildArtifactCsp(base: URL | null): string {
	const { capPrefix, artifactLibs } = extractDeliverableCapCspSources(base);
	const cap = capPrefix ? ` ${capPrefix}` : "";
	const libs = artifactLibs.length ? ` ${artifactLibs.join(" ")}` : "";
	return [
		"default-src 'none'",
		`script-src 'unsafe-inline'${cap}${libs}`,
		`style-src 'unsafe-inline'${cap}`,
		`img-src${cap} data: blob:`,
		`font-src${cap} data:`,
		`media-src${cap} data: blob:`,
		"connect-src 'none'",
		"form-action 'none'",
		"frame-src 'none'",
		"object-src 'none'",
	].join("; ");
}

// A gallery may keep load pending long after its first visible text or image.
// Paint timing is optional. The host always falls back to the iframe load event.
const REPORT_FIRST_CONTENT = `if (window.PerformanceObserver && PerformanceObserver.supportedEntryTypes?.includes("paint")) {
  const observer = new PerformanceObserver(list => {
    if (!list.getEntriesByName("first-contentful-paint").length) return;
    observer.disconnect();
    parent.postMessage({ type: "leaf:frame-painted" }, "*");
  });
  observer.observe({ type: "paint", buffered: true });
  window.addEventListener("load", () => observer.disconnect(), { once: true });
}`;

// A sandboxed srcdoc can evaluate prefers-color-scheme against the OS even
// when its iframe has an explicit color-scheme. Let the browser parse author CSS
// and change only the media feature, retaining cascade order, layers, nested
// conditions and keyframes. Never edit style text or script/template contents.
const HOST_THEME_CSS = ':root[data-theme="dark"]{color-scheme:dark}:root[data-theme="light"]{color-scheme:light}';
const BRIDGE_COLOR_SCHEME = String.raw`(() => {
  const root = document.documentElement;
  const originals = new WeakMap();
  function syncRules(rules, theme) {
    for (const rule of rules) {
      if (rule instanceof CSSMediaRule) {
        const original = originals.get(rule) ?? rule.media.mediaText;
        if (original.includes("prefers-color-scheme")) {
          originals.set(rule, original);
          const query = theme === "dark" || theme === "light"
            ? original.replace(/\(\s*prefers-color-scheme\s*:\s*(dark|light)\s*\)/gi,
                (_, mode) => mode.toLowerCase() === theme ? "(min-width: 0px)" : "(max-width: -1px)")
            : original;
          if (rule.media.mediaText !== query) rule.media.mediaText = query;
        }
      }
      if (rule.cssRules) syncRules(rule.cssRules, theme);
    }
  }
  function syncStyle(style) {
    if (style.sheet && !style.hasAttribute("data-leaf-artifact-base") && /prefers-color-scheme/i.test(style.textContent)) {
      syncRules(style.sheet.cssRules, root.dataset.theme);
    }
  }
  function syncAll() { document.querySelectorAll("style").forEach(syncStyle); }
  // Process styles as the parser adds them, before paint, then only on theme changes.
  const parser = new MutationObserver(records => {
    for (const record of records) {
      if (record.target.localName === "style") syncStyle(record.target);
      else for (const node of record.addedNodes) if (node.localName === "style") syncStyle(node);
    }
  });
  parser.observe(root, { childList: true, subtree: true });
  document.addEventListener("DOMContentLoaded", () => { parser.disconnect(); syncAll(); }, { once: true });
  new MutationObserver(syncAll).observe(root, { attributes: true, attributeFilter: ["data-theme"] });
})();`;

function buildInjectedHeadPrefix(base: URL | null, hasMetaCharset: boolean): string {
	const csp = escapeHtmlAttr(buildArtifactCsp(base));
	return [
		`<meta http-equiv="Content-Security-Policy" content="${csp}" data-leaf-artifact-csp="1">`,
		...(base ? [`<base href="${escapeHtmlAttr(base.href)}">`] : []),
		`<style data-leaf-artifact-base="1">${DELIVERABLE_ARTIFACT_BASE_CSS}</style>`,
		`<script data-leaf-artifact-bridge="1">\n${BRIDGE_RUNTIME}\n${REPORT_FIRST_CONTENT}\n${BRIDGE_COLOR_SCHEME}\n</script>`,
		`<style data-leaf-artifact-theme="1">${HOST_THEME_CSS}</style>`,
		...(hasMetaCharset ? [] : [`<meta charset="utf-8">`]),
	].join("");
}

export function injectArtifactHostRuntime(rawHtml: string, opts: InjectOptions = {}): string | null {
	if (typeof DOMParser === "undefined") return null;
	const src = typeof rawHtml === "string" ? rawHtml : "";
	let pos = skipTrivia(src, 0, true);
	let htmlOpen = "<html>", hasHtmlTag = false;
	if (src.charCodeAt(pos) === 60 && readTagName(src, pos + 1).toLowerCase() === "html") {
		const end = findTagEnd(src, pos);
		if (end < src.length) {
			htmlOpen = src.slice(pos, end + 1);
			hasHtmlTag = true;
			pos = skipTrivia(src, end + 1, false);
		}
	}
	const themedHtmlOpen = applyHostThemeToHtmlTag(htmlOpen);
	const headTagEnd = src.charCodeAt(pos) === 60 && readTagName(src, pos + 1).toLowerCase() === "head"
		? findTagEnd(src, pos) : src.length;
	if (headTagEnd < src.length) {
		const headOpen = src.slice(pos, headTagEnd + 1);
		const afterHeadOpen = headTagEnd + 1;
		const { headClosePos, hasMetaCharset } = scanHeadRegion(src, afterHeadOpen);
		const headSlice = src.slice(afterHeadOpen, headClosePos);
		const tailSlice = src.slice(headClosePos);
		const tailHas = hasMarkerOrBase(tailSlice);
		let cleanedHead = headSlice, cleanedTail = tailSlice, baseHrefs: string[] = [];
		if (tailHas) {
			const res = stripBaseAndMarkers(src.slice(afterHeadOpen));
			cleanedHead = res.cleaned;
			cleanedTail = "";
			baseHrefs = res.baseHrefs;
		} else if (hasMarkerOrBase(headSlice)) {
			const res = stripBaseAndMarkers(headSlice);
			cleanedHead = res.cleaned;
			baseHrefs = res.baseHrefs;
		}
		const base = resolveTrustedArtifactBase(baseHrefs, opts.baseHref);
		const prefix = buildInjectedHeadPrefix(base, hasMetaCharset);
		const suffix = hasHtmlTag ? "" : "</html>";
		return `${DOCTYPE_PREFIX}${themedHtmlOpen}${headOpen}${prefix}${cleanedHead}${cleanedTail}${suffix}`;
	}
	const rest = src.slice(pos);
	const { cleaned, baseHrefs } = hasMarkerOrBase(rest) ? stripBaseAndMarkers(rest) : { cleaned: rest, baseHrefs: [] };
	const base = resolveTrustedArtifactBase(baseHrefs, opts.baseHref);
	const prefix = buildInjectedHeadPrefix(base, false);
	const bodyStart = skipTrivia(cleaned, 0, false);
	if (cleaned.charCodeAt(bodyStart) === 60 && readTagName(cleaned, bodyStart + 1).toLowerCase() === "body") {
		return `${DOCTYPE_PREFIX}${themedHtmlOpen}<head>${prefix}</head>${cleaned}${hasHtmlTag ? "" : "</html>"}`;
	}
	const trimmedBody = hasHtmlTag ? cleaned.replace(/<\/html\s*>\s*$/i, "") : cleaned;
	return `${DOCTYPE_PREFIX}${themedHtmlOpen}<head>${prefix}</head><body>${trimmedBody}</body></html>`;
}

export { extractHtmlPlainText };
