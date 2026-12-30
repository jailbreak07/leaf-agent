import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  DELIVERABLE_ARTIFACT_BASE_CSS,
  DELIVERABLE_BASE_RULES,
  DELIVERABLE_FALLBACK_TOKENS,
  resolveLeafRuntimeRoot,
} from '../../../../platform/src/index.ts';
import type { DeliverableRawReadOptions } from './common.ts';

/** Re-exported from `@leaf/platform` single source of truth shared with Console `artifact-host-inject.ts`. */
export { DELIVERABLE_ARTIFACT_BASE_CSS, DELIVERABLE_BASE_RULES, DELIVERABLE_FALLBACK_TOKENS };

const ARTIFACT_BASE_CSS_CACHE_TAG = crypto.createHash('sha256').update(DELIVERABLE_ARTIFACT_BASE_CSS).digest('hex').slice(0, 12);

export const buildHtmlPageCacheKey = (realPath: string, version: number, cap: string, askedPath: string): string =>
  `${realPath}\0${version}\0${cap}\0${askedPath}\0${ARTIFACT_BASE_CSS_CACHE_TAG}`;

const ARTIFACT_BASE_ATTR = 'data-leaf-artifact-base';
const isHtmlAsciiSpace = (c: number): boolean => c === 32 || c === 9 || c === 10 || c === 12 || c === 13;
const isHtmlAsciiAlpha = (c: number): boolean => (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
const isHtmlTagNameEnd = (c: number): boolean => isHtmlAsciiSpace(c) || c === 47 || c === 62;

function skipHtmlRawText(html: string, from: number, tagName: string): number {
  const n = html.length;
  const tagLen = tagName.length;
  let pos = from;
  while (pos < n) {
    const idx = html.indexOf('</', pos);
    if (idx === -1) return n;
    const afterName = idx + 2 + tagLen;
    if (
      afterName <= n &&
      html.slice(idx + 2, afterName).toLowerCase() === tagName &&
      (afterName === n || isHtmlTagNameEnd(html.charCodeAt(afterName)))
    ) {
      const gt = html.indexOf('>', afterName);
      return gt === -1 ? n : gt + 1;
    }
    pos = idx + 2;
  }
  return n;
}

function scanHtmlInjectionTargets(html: string): { firstHeadEnd: number; firstBaseEnd: number; hasArtifactBase: boolean } {
  const n = html.length;
  let firstHeadEnd = -1;
  let firstBaseEnd = -1;
  let hasArtifactBase = false;
  let templateDepth = 0;
  let i = 0;

  while (i < n && !(firstHeadEnd !== -1 && firstBaseEnd !== -1 && hasArtifactBase)) {
    const lt = html.indexOf('<', i);
    if (lt === -1 || lt + 1 >= n) break;
    const next = html.charCodeAt(lt + 1);

    if (next === 33) {
      if (html.startsWith('<!--', lt)) {
        if (html.startsWith('<!-->', lt)) { i = lt + 5; continue; }
        if (html.startsWith('<!--->', lt)) { i = lt + 6; continue; }
        const endStd = html.indexOf('-->', lt + 4);
        const endBang = html.indexOf('--!>', lt + 4);
        if (endStd === -1 && endBang === -1) break;
        if (endBang !== -1 && (endStd === -1 || endBang < endStd)) {
          i = endBang + 4;
        } else {
          i = endStd + 3;
        }
        continue;
      }
      if (lt + 9 <= n && html.slice(lt, lt + 9).toUpperCase() === '<![CDATA[') {
        const end = html.indexOf(']]>', lt + 9);
        if (end === -1) break;
        i = end + 3;
        continue;
      }
      const end = html.indexOf('>', lt + 2);
      if (end === -1) break;
      i = end + 1;
      continue;
    }

    if (next === 63) {
      const end = html.indexOf('>', lt + 2);
      if (end === -1) break;
      i = end + 1;
      continue;
    }

    if (next === 47) {
      const end = html.indexOf('>', lt + 2);
      if (end === -1) break;
      if (templateDepth > 0 && lt + 2 < end && isHtmlAsciiAlpha(html.charCodeAt(lt + 2))) {
        let nameEnd = lt + 3;
        while (nameEnd < end && !isHtmlTagNameEnd(html.charCodeAt(nameEnd))) nameEnd += 1;
        if (nameEnd - (lt + 2) === 8 && html.slice(lt + 2, nameEnd).toLowerCase() === 'template') {
          templateDepth -= 1;
        }
      }
      i = end + 1;
      continue;
    }

    if (!isHtmlAsciiAlpha(next)) {
      i = lt + 1;
      continue;
    }

    let j = lt + 2;
    while (j < n && !isHtmlTagNameEnd(html.charCodeAt(j))) j += 1;
    const nameLen = j - (lt + 1);
    const tagName = nameLen <= 8 ? html.slice(lt + 1, j).toLowerCase() : '';

    let tagHasHrefAttr = false;
    let tagHasArtifactBase = false;
    let closed = false;
    while (j < n) {
      while (j < n && isHtmlAsciiSpace(html.charCodeAt(j))) j += 1;
      if (j >= n) break;
      const ch = html.charCodeAt(j);
      if (ch === 62) { j += 1; closed = true; break; }
      if (ch === 47) {
        if (j + 1 < n && html.charCodeAt(j + 1) === 62) { j += 2; closed = true; break; }
        j += 1;
        continue;
      }
      const attrStart = j;
      while (j < n) {
        const ac = html.charCodeAt(j);
        if (isHtmlAsciiSpace(ac) || ac === 61 || ac === 62 || ac === 47) break;
        j += 1;
      }
      if (j > attrStart) {
        const attrLen = j - attrStart;
        if (attrLen === ARTIFACT_BASE_ATTR.length && html.slice(attrStart, j).toLowerCase() === ARTIFACT_BASE_ATTR) {
          tagHasArtifactBase = true;
        } else if (tagName === 'base' && attrLen === 4 && html.slice(attrStart, j).toLowerCase() === 'href') {
          tagHasHrefAttr = true;
        }
      }
      while (j < n && isHtmlAsciiSpace(html.charCodeAt(j))) j += 1;
      if (j < n && html.charCodeAt(j) === 61) {
        j += 1;
        while (j < n && isHtmlAsciiSpace(html.charCodeAt(j))) j += 1;
        if (j < n) {
          const q = html.charCodeAt(j);
          if (q === 34 || q === 39) {
            const closeQ = html.indexOf(q === 34 ? '"' : "'", j + 1);
            if (closeQ === -1) { j = n; break; }
            j = closeQ + 1;
          } else {
            while (j < n && !isHtmlAsciiSpace(html.charCodeAt(j)) && html.charCodeAt(j) !== 62) j += 1;
          }
        }
      }
    }

    if (!closed) break;
    if (tagName === 'template') {
      templateDepth += 1;
    } else if (templateDepth === 0) {
      if (tagHasArtifactBase) hasArtifactBase = true;
      if (tagName === 'head' && firstHeadEnd === -1) firstHeadEnd = j;
      else if (tagName === 'base' && tagHasHrefAttr && firstBaseEnd === -1) firstBaseEnd = j;
    }

    i =
      tagName === 'script' || tagName === 'style' || tagName === 'textarea' || tagName === 'title'
        ? skipHtmlRawText(html, j, tagName)
        : j;
  }

  return { firstHeadEnd, firstBaseEnd, hasArtifactBase };
}

export function injectDeliverablePageBaseAndCss(rawHtml: string, baseHref: string): string {
  const baseTag = `<base href="${baseHref}">`;
  const baseStyleTag = `<style data-leaf-artifact-base>${DELIVERABLE_ARTIFACT_BASE_CSS}</style>`;
  const { firstHeadEnd, firstBaseEnd, hasArtifactBase } = scanHtmlInjectionTargets(rawHtml);
  if (firstBaseEnd === -1) {
    const injectBlock = hasArtifactBase ? baseTag : `${baseTag}\n${baseStyleTag}`;
    return firstHeadEnd !== -1
      ? `${rawHtml.slice(0, firstHeadEnd)}\n${injectBlock}${rawHtml.slice(firstHeadEnd)}`
      : `${injectBlock}\n${rawHtml}`;
  }
  if (!hasArtifactBase) {
    return `${rawHtml.slice(0, firstBaseEnd)}\n${baseStyleTag}${rawHtml.slice(firstBaseEnd)}`;
  }
  return rawHtml;
}

const DEFAULT_GATEWAY_ARTIFACT_LIBS_DIR = path.join(
  resolveLeafRuntimeRoot(import.meta.url, '../../../../..'),
  'packages',
  'gateway',
  'assets',
);
const BUNDLED_OFFLINE_ARTIFACT_LIBS: Readonly<Record<string, string>> = {
  '/artifact-libs/chart.umd.js': 'chart.umd.js',
};
const CLASSIC_JS_SCRIPT_TYPES = new Set([
  '',
  'text/javascript',
  'application/javascript',
  'text/ecmascript',
  'application/ecmascript',
  'application/x-javascript',
  'text/x-javascript',
]);

interface CachedBundledLib {
  content: string;
  sha256: string;
}
const bundledArtifactLibCache = new Map<string, CachedBundledLib | null>();

export function resolveBundledArtifactLibFile(
  libUrlPath: string,
  opts?: { assetDir?: string },
): string | null {
  const cleanPath = libUrlPath.trim().split(/[?#]/, 1)[0] ?? '';
  const assetName = BUNDLED_OFFLINE_ARTIFACT_LIBS[cleanPath];
  if (!assetName) return null;
  const assetDir = opts?.assetDir ? path.resolve(opts.assetDir) : DEFAULT_GATEWAY_ARTIFACT_LIBS_DIR;
  const candidate = path.join(assetDir, assetName);
  try {
    const st = fs.statSync(candidate);
    if (!st.isFile() || st.size <= 0) return null;
    return candidate;
  } catch {
    return null;
  }
}

function readCachedBundledArtifactLib(
  libUrlPath: string,
  opts?: { assetDir?: string },
): CachedBundledLib | null {
  const filePath = resolveBundledArtifactLibFile(libUrlPath, opts);
  if (!filePath) return null;
  if (bundledArtifactLibCache.has(filePath)) {
    return bundledArtifactLibCache.get(filePath) ?? null;
  }
  try {
    const content = fs.readFileSync(filePath, 'utf8');
    if (!content) {
      bundledArtifactLibCache.set(filePath, null);
      return null;
    }
    const sha256 = crypto.createHash('sha256').update(content, 'utf8').digest('hex');
    const entry: CachedBundledLib = { content, sha256 };
    bundledArtifactLibCache.set(filePath, entry);
    return entry;
  } catch {
    bundledArtifactLibCache.set(filePath, null);
    return null;
  }
}

function escapeInlineScriptContent(js: string): string {
  return js.replace(/<\/(script)/gi, '<\\/$1').replace(/<!--/g, '<\\!--');
}

function findLeadingDoctypeEnd(html: string): number {
  const m = /^\uFEFF?\s*<!doctype\b[^>]*>/i.exec(html);
  return m ? m[0].length : -1;
}

interface ParsedHtmlTagAttr {
  name: string;
  raw: string;
  value: string | null;
}

function parseStartTagAttributes(
  html: string,
  startPos: number,
): { end: number; closed: boolean; attrs: ParsedHtmlTagAttr[] } {
  const n = html.length;
  let j = startPos;
  let closed = false;
  const attrs: ParsedHtmlTagAttr[] = [];

  while (j < n) {
    while (j < n && isHtmlAsciiSpace(html.charCodeAt(j))) j += 1;
    if (j >= n) break;
    const ch = html.charCodeAt(j);
    if (ch === 62) { j += 1; closed = true; break; }
    if (ch === 47) {
      if (j + 1 < n && html.charCodeAt(j + 1) === 62) { j += 2; closed = true; break; }
      j += 1;
      continue;
    }
    const attrStart = j;
    while (j < n) {
      const ac = html.charCodeAt(j);
      if (isHtmlAsciiSpace(ac) || ac === 61 || ac === 62 || ac === 47) break;
      j += 1;
    }
    const nameEnd = j;
    const name = html.slice(attrStart, nameEnd).toLowerCase();
    let rawEnd = nameEnd;
    let value: string | null = null;

    while (j < n && isHtmlAsciiSpace(html.charCodeAt(j))) j += 1;
    if (j < n && html.charCodeAt(j) === 61) {
      j += 1;
      while (j < n && isHtmlAsciiSpace(html.charCodeAt(j))) j += 1;
      if (j < n) {
        const q = html.charCodeAt(j);
        if (q === 34 || q === 39) {
          const closeQ = html.indexOf(q === 34 ? '"' : "'", j + 1);
          if (closeQ === -1) { j = n; break; }
          value = html.slice(j + 1, closeQ);
          j = closeQ + 1;
          rawEnd = j;
        } else {
          const valStart = j;
          while (j < n && !isHtmlAsciiSpace(html.charCodeAt(j)) && html.charCodeAt(j) !== 62) j += 1;
          value = html.slice(valStart, j);
          rawEnd = j;
        }
      }
    }
    if (name) {
      attrs.push({ name, raw: html.slice(attrStart, rawEnd), value });
    }
  }
  return { end: j, closed, attrs };
}

function inlineBundledArtifactScripts(
  html: string,
  opts?: { chartJsContent?: string | null; assetDir?: string },
): string {
  const n = html.length;
  let templateDepth = 0;
  let i = 0;
  let out = '';
  let lastEmit = 0;

  while (i < n) {
    const lt = html.indexOf('<', i);
    if (lt === -1 || lt + 1 >= n) break;
    const next = html.charCodeAt(lt + 1);

    if (next === 33) {
      if (html.startsWith('<!--', lt)) {
        if (html.startsWith('<!-->', lt)) { i = lt + 5; continue; }
        if (html.startsWith('<!--->', lt)) { i = lt + 6; continue; }
        const endStd = html.indexOf('-->', lt + 4);
        const endBang = html.indexOf('--!>', lt + 4);
        if (endStd === -1 && endBang === -1) break;
        i = endBang !== -1 && (endStd === -1 || endBang < endStd) ? endBang + 4 : endStd + 3;
        continue;
      }
      if (lt + 9 <= n && html.slice(lt, lt + 9).toUpperCase() === '<![CDATA[') {
        const end = html.indexOf(']]>', lt + 9);
        if (end === -1) break;
        i = end + 3;
        continue;
      }
      const end = html.indexOf('>', lt + 2);
      if (end === -1) break;
      i = end + 1;
      continue;
    }

    if (next === 63) {
      const end = html.indexOf('>', lt + 2);
      if (end === -1) break;
      i = end + 1;
      continue;
    }

    if (next === 47) {
      const end = html.indexOf('>', lt + 2);
      if (end === -1) break;
      if (templateDepth > 0 && lt + 2 < end && isHtmlAsciiAlpha(html.charCodeAt(lt + 2))) {
        let nameEnd = lt + 3;
        while (nameEnd < end && !isHtmlTagNameEnd(html.charCodeAt(nameEnd))) nameEnd += 1;
        if (nameEnd - (lt + 2) === 8 && html.slice(lt + 2, nameEnd).toLowerCase() === 'template') {
          templateDepth -= 1;
        }
      }
      i = end + 1;
      continue;
    }

    if (!isHtmlAsciiAlpha(next)) {
      i = lt + 1;
      continue;
    }

    let j = lt + 2;
    while (j < n && !isHtmlTagNameEnd(html.charCodeAt(j))) j += 1;
    const nameLen = j - (lt + 1);
    const tagName = nameLen <= 8 ? html.slice(lt + 1, j).toLowerCase() : '';
    const parsed = parseStartTagAttributes(html, j);
    if (!parsed.closed) break;

    if (tagName === 'template') {
      templateDepth += 1;
      i = parsed.end;
      continue;
    }

    if (tagName === 'script') {
      const scriptEnd = skipHtmlRawText(html, parsed.end, 'script');
      if (templateDepth === 0 && scriptEnd > parsed.end) {
        const closeTagStart = html.lastIndexOf('</', scriptEnd - 1);
        const bodySlice = closeTagStart >= parsed.end ? html.slice(parsed.end, closeTagStart) : null;
        const srcAttr = parsed.attrs.find((a) => a.name === 'src');
        const typeAttr = parsed.attrs.find((a) => a.name === 'type');
        const cleanType = (typeAttr?.value ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
        const cleanSrc = srcAttr?.value?.trim().split(/[?#]/, 1)[0] ?? '';

        if (
          bodySlice !== null &&
          bodySlice.trim() === '' &&
          CLASSIC_JS_SCRIPT_TYPES.has(cleanType) &&
          cleanSrc in BUNDLED_OFFLINE_ARTIFACT_LIBS
        ) {
          const jsContent =
            opts?.chartJsContent !== undefined
              ? opts.chartJsContent
              : readCachedBundledArtifactLib(cleanSrc, opts)?.content ?? null;
          if (typeof jsContent === 'string' && jsContent.length > 0) {
            const preservedAttrs = parsed.attrs
              .filter((a) => a.name !== 'src' && a.name !== 'integrity' && a.name !== 'crossorigin' && a.name !== 'async' && a.name !== 'defer')
              .map((a) => a.raw);
            const attrSuffix = preservedAttrs.length > 0 ? ` ${preservedAttrs.join(' ')}` : '';
            out += html.slice(lastEmit, lt);
            out += `<script${attrSuffix} data-leaf-inlined-src="${cleanSrc}">\n${escapeInlineScriptContent(jsContent)}\n</script>`;
            lastEmit = scriptEnd;
          }
        }
      }
      i = scriptEnd;
      continue;
    }

    i =
      tagName === 'style' || tagName === 'textarea' || tagName === 'title'
        ? skipHtmlRawText(html, parsed.end, tagName)
        : parsed.end;
  }

  if (lastEmit === 0) return html;
  return out + html.slice(lastEmit);
}

/**
 * Produces a self-contained offline HTML export without mutating the source file on disk:
 * 1. Injects `DELIVERABLE_ARTIFACT_BASE_CSS` if `data-leaf-artifact-base` is not already present.
 * 2. Inlines local bundled libraries (e.g. `/artifact-libs/chart.umd.js`) when referenced by `<script src=...>`.
 */
export function buildOfflineDeliverableHtml(
  rawHtml: string,
  opts?: { chartJsContent?: string | null; assetDir?: string },
): string {
  let result = rawHtml;
  const { firstHeadEnd, firstBaseEnd, hasArtifactBase } = scanHtmlInjectionTargets(result);
  if (!hasArtifactBase) {
    const baseStyleTag = `<style data-leaf-artifact-base>${DELIVERABLE_ARTIFACT_BASE_CSS}</style>`;
    if (firstBaseEnd !== -1) {
      result = `${result.slice(0, firstBaseEnd)}\n${baseStyleTag}${result.slice(firstBaseEnd)}`;
    } else if (firstHeadEnd !== -1) {
      result = `${result.slice(0, firstHeadEnd)}\n${baseStyleTag}${result.slice(firstHeadEnd)}`;
    } else {
      const doctypeEnd = findLeadingDoctypeEnd(result);
      result = doctypeEnd !== -1
        ? `${result.slice(0, doctypeEnd)}\n${baseStyleTag}${result.slice(doctypeEnd)}`
        : `${baseStyleTag}\n${result}`;
    }
  }
  return inlineBundledArtifactScripts(result, opts);
}

export function buildOfflineHtmlRawCacheKey(realPath: string, opts?: DeliverableRawReadOptions): string {
  const chartTag =
    opts?.chartJsContent !== undefined
      ? opts.chartJsContent === null
        ? 'none'
        : crypto.createHash('sha256').update(opts.chartJsContent, 'utf8').digest('hex').slice(0, 12)
      : readCachedBundledArtifactLib('/artifact-libs/chart.umd.js', opts)?.sha256.slice(0, 12) ?? 'missing';
  return `${realPath}\0offline-html\0${ARTIFACT_BASE_CSS_CACHE_TAG}\0${chartTag}`;
}
