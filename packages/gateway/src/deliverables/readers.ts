import { isUtf8 } from 'node:buffer';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { markdownPage } from './markdown.ts';
import { decodeFileText, isBinaryBuffer, utf16Bom } from './text.ts';
import {
  DELIVERABLE_ARTIFACT_BASE_CSS,
  DELIVERABLE_BASE_RULES,
  DELIVERABLE_FALLBACK_TOKENS,
  UploadSecurityError,
  directDeliverableCandidate,
  isForbiddenUploadRootPath,
  isRelativeDeliverablePath,
  isSensitiveFilePath,
  openVerifiedRegularFile,
  readFileSafelyForUpload,
  type CompressedPayload,
  resolveLeafRuntimeRoot,
  validateSafeUploadPath,
} from '../../../platform/src/index.ts';
import { stripDeliverableHostPrefix } from '../../../store/src/index.ts';
import { checkForbiddenWorkspacePath } from '../config.ts';
import {
  addRemappedCandidates, basenameCrossPlatform, canonicalizeDeliverablePath, checkDeliverablePageAssetPath, checkSecretRelativePath, computeDeliverableCap, inferAssetMime,
  inferFileFormat, isActiveDeliverableMime, isBinaryDownloadFilename, isWithinRoot, maskSecretText, rebaseWorkFileHome, resolveSafeWorkFilePath, verifyNoSymlinkPathUnderRoot,
} from './paths.ts';
import {
  DELIVERABLE_BINARY_STREAM_MAX_BYTES, DELIVERABLE_RAW_MAX_BYTES, MARKDOWN_EXTS, WORK_FILE_MAX_BYTES,
  type DeliverableBinaryStreamResult, type DeliverableCapOptions, type DeliverableFileMeta, type SafePathResult, type WireDirectoryEntry,
  type WireFileFormat, type WireFileView, type WireWorkFile, type WorkFileResolveOptions,
} from './types.ts';

type DeliverableReadErr = { ok: false; status: number; code: string; error: string };

function mapSafeDeliverableError(
  err: unknown,
  askedPath: string,
  opts?: { sizeError?: string; sizeStatus?: number; sizeCode?: string; notRegularError?: string; notFoundError?: string },
): DeliverableReadErr {
  if (err instanceof UploadSecurityError) {
    if (err.code === 'NOT_FOUND') return { ok: false, status: 404, code: 'not_found', error: opts?.notFoundError ?? `no file ${askedPath}` };
    if (err.code === 'FILE_TOO_LARGE') return { ok: false, status: opts?.sizeStatus ?? 400, code: opts?.sizeCode ?? 'refused', error: opts?.sizeError ?? `${askedPath} exceeds maximum size` };
    if (err.code === 'NOT_REGULAR_FILE') return { ok: false, status: 400, code: 'refused', error: opts?.notRegularError ?? `${askedPath} is not a regular file` };
    return { ok: false, status: 403, code: 'forbidden', error: err.message };
  }
  const code = (err as NodeJS.ErrnoException)?.code;
  return code === 'EACCES' || code === 'EPERM'
    ? { ok: false, status: 403, code: 'forbidden', error: 'Permission denied' }
    : { ok: false, status: 404, code: 'not_found', error: opts?.notFoundError ?? `no file ${askedPath}` };
}

function buildEffectiveAllowRoots(opts: WorkFileResolveOptions, matchedRoot: string): string[] {
  const roots = new Set<string>([matchedRoot, ...opts.roots]);
  if (opts.aliases) {
    for (const target of Object.values(opts.aliases)) {
      try {
        if (isWithinRoot(fs.realpathSync(target), matchedRoot)) roots.add(path.resolve(target));
      } catch { /* ignore */ }
    }
  }
  return [...roots];
}

const DIR_SKIP_NAMES = new Set(['.git', 'node_modules', '.DS_Store']);
type DirectoryPageOptions = { offset?: number; limit?: number };

function listDirectoryEntries(realDirPath: string, askedPath: string, opts: DirectoryPageOptions) {
  const basePath = askedPath.replace(/\/+$/, '');
  const offset = Math.max(0, opts.offset ?? 0);
  const limit = Math.min(500, Math.max(1, opts.limit ?? 200));
  let dirents: fs.Dirent[];
  try { dirents = fs.readdirSync(realDirPath, { withFileTypes: true }); } catch { dirents = []; }
  const visible = dirents.filter(d => (d.isDirectory() || d.isFile()) && !DIR_SKIP_NAMES.has(d.name) && !checkSecretRelativePath(d.name));
  visible.sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory())
    || a.name.localeCompare(b.name) || (a.name < b.name ? -1 : Number(a.name > b.name)));
  const entries = visible.slice(offset, offset + limit).map((d): WireDirectoryEntry => {
    const isDir = d.isDirectory();
    let size: number | undefined;
    if (!isDir) { try { size = fs.statSync(path.join(realDirPath, d.name)).size; } catch { /* ignore */ } }
    return { name: d.name, path: basePath ? `${basePath}/${d.name}` : d.name, kind: isDir ? 'directory' : 'file', ...(size !== undefined ? { size } : {}) };
  });
  return { entries, size: visible.length, total: visible.length, truncated: offset + entries.length < visible.length };
}

export function isStreamingMediaMime(mime: string): boolean {
  const base = mime.split(';')[0]?.trim().toLowerCase() ?? '';
  return base.startsWith('video/') || base.startsWith('audio/');
}

export function isStreamingDeliverableMime(mime: string): boolean {
  const base = mime.split(';')[0]?.trim().toLowerCase() ?? '';
  return isStreamingMediaMime(base) || base === 'application/pdf';
}

// Unmapped extensions (including logs, YAML, patches and TypeScript) default to octet-stream.
function isBinaryAsset(mime: string, filePath: string, source: Buffer | number): boolean {
  if (isBinaryDownloadFilename(filePath)) return true;
  if (mime === 'application/octet-stream') {
    if (/\.(?:log|ya?ml|[cm]?tsx?|patch|diff|jsonl|ndjson|toml|ini|conf|mdx)$/i.test(filePath)) return false;
    if (Buffer.isBuffer(source)) return isBinaryBuffer(source) || (!utf16Bom(source) && !isUtf8(source));
    const sample = Buffer.alloc(8192);
    const length = fs.readSync(source, sample, 0, sample.length, 0);
    const prefix = sample.subarray(0, length);
    if (isBinaryBuffer(prefix)) return true;
    if (utf16Bom(prefix)) return false;
    // Allow an incomplete UTF-8 character at the end of the stream sample.
    try {
      new TextDecoder('utf-8', { fatal: true }).decode(prefix, { stream: true });
      return false;
    } catch {
      return true;
    }
  }
  return mime === 'application/pdf' || (mime !== 'image/svg+xml' && /^(image|audio|video|font)\//.test(mime));
}

function maskAsset(buffer: Buffer, mime: string, filePath: string) {
  if (isBinaryAsset(mime, filePath, buffer)) return { buffer, mime };
  const ext = path.extname(filePath).toLowerCase();
  if (mime === 'application/octet-stream' && ext !== '.bin' && ext !== '.wasm') {
    mime = 'text/plain; charset=utf-8';
  }
  const { text, charset } = decodeFileText(buffer);
  const masked = maskSecretText(text);
  // Redaction emits UTF-8. Otherwise preserve the exact source bytes, including BOM.
  if (masked !== text) return { buffer: Buffer.from(masked), mime };
  if (charset !== 'utf-8') mime = mime.replace('; charset=utf-8', charset ? `; charset=${charset}` : '');
  return { buffer, mime };
}

export function readWorkFileView(
  askedPath: string,
  opts: WorkFileResolveOptions & DirectoryPageOptions & { checkOnly?: boolean },
): { ok: true; view: WireWorkFile } | DeliverableReadErr {
  const resolved = resolveSafeWorkFilePath(askedPath, opts);
  if (!resolved.ok) return resolved;

  const targetPath = resolved.candidatePath ?? resolved.realPath;
  const allowRoots = buildEffectiveAllowRoots(opts, resolved.root);
  let stat: fs.Stats;
  try { stat = fs.lstatSync(targetPath); } catch (err) { return mapSafeDeliverableError(err, askedPath); }
  if (stat.isDirectory()) {
    const ancestorCheck = verifyNoSymlinkPathUnderRoot(targetPath, resolved.root, opts);
    if (!ancestorCheck.ok) {
      if (ancestorCheck.reason === 'symlink') {
        return { ok: false, status: 403, code: 'forbidden', error: `SYMLINK_BLOCKED: Refusing symbolic link in path: ${askedPath}` };
      }
      if (ancestorCheck.reason === 'denied') {
        return { ok: false, status: 403, code: 'forbidden', error: 'Permission denied' };
      }
      return { ok: false, status: 404, code: 'not_found', error: `no file ${askedPath}` };
    }
    const page = opts.checkOnly ? { entries: [], size: 0 } : listDirectoryEntries(resolved.realPath, askedPath, opts);
    return { ok: true, view: { path: askedPath, name: resolved.name, kind: 'directory', text: '', ...page, hash: '', mtime: Math.floor(stat.mtimeMs) } };
  }

  let raw: Buffer;
  try {
    raw = readFileSafelyForUpload(targetPath, { allowRoots, maxBytes: WORK_FILE_MAX_BYTES, homeDir: opts.home }).buffer;
  } catch (err) {
    return mapSafeDeliverableError(err, askedPath, {
      sizeStatus: 413,
      sizeCode: stat.size > DELIVERABLE_RAW_MAX_BYTES ? 'TEXT_DOWNLOAD_TOO_LARGE' : 'PREVIEW_TOO_LARGE',
      sizeError: `${askedPath} exceeds maximum size (${WORK_FILE_MAX_BYTES} bytes)`,
    });
  }
  if (isBinaryBuffer(raw)) return { ok: false, status: 400, code: 'refused', error: `${askedPath} is a binary file` };

  const hash = crypto.createHash('sha256').update(raw).digest('hex');
  const kind: 'markdown' | 'text' = MARKDOWN_EXTS.has(path.extname(resolved.realPath).toLowerCase()) ? 'markdown' : 'text';
  const text = opts.checkOnly ? '' : maskSecretText(decodeFileText(raw).text);
  return { ok: true, view: { path: askedPath, name: resolved.name, kind, text, size: raw.length, hash, mtime: Math.floor(stat.mtimeMs) } };
}

export function readDeliverableFileView(
  askedPath: string,
  version: number,
  opts: WorkFileResolveOptions & DirectoryPageOptions & { capSecret: string; message?: string; from?: string; at?: number; versions?: number; origin?: { message: string; agent: string; project?: string } },
): { ok: true; view: WireFileView } | DeliverableReadErr {
  const resolved = resolveSafeWorkFilePath(askedPath, opts);
  if (!resolved.ok) return resolved;

  const targetPath = resolved.candidatePath ?? resolved.realPath;
  const allowRoots = buildEffectiveAllowRoots(opts, resolved.root);
  let stat: fs.Stats;
  try { stat = fs.lstatSync(targetPath); } catch (err) { return mapSafeDeliverableError(err, askedPath); }

  if (stat.isDirectory()) {
    const ancestorCheck = verifyNoSymlinkPathUnderRoot(targetPath, resolved.root, opts);
    if (!ancestorCheck.ok) {
      if (ancestorCheck.reason === 'symlink') {
        return { ok: false, status: 403, code: 'forbidden', error: `SYMLINK_BLOCKED: Refusing symbolic link in path: ${askedPath}` };
      }
      if (ancestorCheck.reason === 'denied') {
        return { ok: false, status: 403, code: 'forbidden', error: 'Permission denied' };
      }
      return { ok: false, status: 404, code: 'not_found', error: `no file ${askedPath}` };
    }
    const page = listDirectoryEntries(resolved.realPath, askedPath, opts);
    const message = opts.message ?? `deliverable:${resolved.name}`;
    const from = opts.from ?? 'root';
    return { ok: true, view: { n: 0, ref: askedPath, kind: 'link', role: 'result', path: askedPath, name: resolved.name, format: 'other', mime: 'inode/directory', target: canonicalizeDeliverablePath(askedPath, { aliases: opts.aliases }), ...page, message, from, at: opts.at ?? Math.floor(stat.mtimeMs), origin: opts.origin ?? { message, agent: from }, v: version, versions: Math.max(version, opts.versions ?? version) } };
  }

  const { format, mime } = inferFileFormat(resolved.realPath);
  let raw: Buffer | null = null;
  let text: string | undefined;
  let dataUrl: string | undefined;
  let preStat: fs.BigIntStats | null = null;
  let totalSize = 0;
  let hash = '';
  if (isStreamingDeliverableMime(inferAssetMime(resolved.realPath))) {
    const streamProbe = openDeliverableRawStream(askedPath, opts);
    if (!streamProbe.ok) return streamProbe;
    try { fs.closeSync(streamProbe.fd); } catch { /* ignore */ }
    totalSize = streamProbe.size;
    hash = crypto.createHash('sha256').update(streamProbe.etag).digest('hex');
  } else {
    try {
      const options = { allowRoots, maxBytes: DELIVERABLE_RAW_MAX_BYTES, homeDir: opts.home };
      const key = resolved.realPath;
      preStat = stat.size <= MAX_CACHED_FILE_VIEW_BYTES ? safeLstatBigInt(targetPath) : null;
      const cached = preStat && isCacheableRegularFileStat(preStat) && !isRacyStat(preStat)
        ? lruGet(deliverableFileViewCache, key) : undefined;
      let hit = false;
      if (cached && preStat && matchesStatFingerprint(cached.stat, preStat)) {
        // Revalidate the actual descriptor on hits too. Root, symlink,
        // hardlink and permission checks must apply to every caller.
        const opened = openVerifiedRegularFile(targetPath, options);
        try {
          const current = fs.fstatSync(opened.fd, { bigint: true });
          hit = opened.realPath === key && isCacheableRegularFileStat(current) && matchesStatFingerprint(cached.stat, current);
        } finally {
          fs.closeSync(opened.fd);
        }
      }
      if (cached && hit) {
        totalSize = Number(cached.stat.size);
        ({ hash, text, dataUrl } = cached);
      } else {
        deleteFileViewCacheEntry(key);
        const read = readFileSafelyForUpload(targetPath, options);
        if (read.realPath !== key) preStat = null;
        raw = read.buffer;
        totalSize = raw.length;
        hash = crypto.createHash('sha256').update(raw).digest('hex');
      }
    } catch (err) {
      if (
        err instanceof UploadSecurityError &&
        err.code === 'FILE_TOO_LARGE' &&
        !isActiveDeliverableMime(inferAssetMime(resolved.realPath), resolved.realPath)
      ) {
        const streamProbe = openDeliverableRawStream(askedPath, opts);
        if (!streamProbe.ok) return streamProbe;
        try { fs.closeSync(streamProbe.fd); } catch { /* ignore */ }
        totalSize = streamProbe.size;
        hash = crypto.createHash('sha256').update(streamProbe.etag).digest('hex');
      } else {
        return mapSafeDeliverableError(err, askedPath, {
          sizeStatus: 413,
          sizeCode: 'PAYLOAD_TOO_LARGE',
          sizeError: `${askedPath} exceeds maximum deliverable size`,
        });
      }
    }
  }
  const encodedPath = encodeURIComponent(askedPath);
  const rawUrl = `/api/deliverables/${encodedPath}/${version}/raw`;
  const pageUrl = format === 'html' ? `/api/deliverables/${encodedPath}/${version}/page` : undefined;
  if (raw !== null) {
    if (format === 'image') dataUrl = `data:${mime};base64,${maskAsset(raw, mime, resolved.realPath).buffer.toString('base64')}`;
    else if (format !== 'pdf' && raw.length <= WORK_FILE_MAX_BYTES && !isBinaryBuffer(raw)) text = maskSecretText(decodeFileText(raw).text);
    if (preStat) {
      const postStat = safeLstatBigInt(targetPath);
      if (isSettledStatPair(preStat, postStat, totalSize, BigInt(MAX_CACHED_FILE_VIEW_BYTES))) {
        cacheFileViewContent(resolved.realPath, postStat, hash, text, dataUrl);
      }
    }
  }
  const message = opts.message ?? `deliverable:${resolved.name}`;
  const from = opts.from ?? 'root';
  const target = canonicalizeDeliverablePath(askedPath, { aliases: opts.aliases });
  const origin = opts.origin ?? { message, agent: from };
  return {
    ok: true,
    view: {
      n: 0, ref: askedPath, kind: 'link', role: 'result', path: askedPath, name: resolved.name,
      format, mime, target, hash, size: totalSize, live: { hash, size: totalSize },
      deliverable: { path: target, v: version }, message, from, at: opts.at ?? Math.floor(stat.mtimeMs),
      origin, assets: { state: 'none', names: [] },
      ...(text !== undefined ? { text } : {}),
      ...(dataUrl !== undefined ? { dataUrl } : {}),
      ...(pageUrl !== undefined ? { page: pageUrl } : {}),
      raw: rawUrl, v: version, versions: Math.max(version, opts.versions ?? version), doc: `${askedPath}@v${version}`,
    },
  };
}

export const MAX_DELIVERABLE_STAT_CACHE = 256;
export const MAX_HTML_PAGE_CACHE_TOTAL_BYTES = 32 * 1024 * 1024;
export const MAX_HTML_VARIANTS_PER_FILE = 4;
const MAX_CACHED_HTML_PAGE_BYTES = 4 * 1024 * 1024;
const SYNC_HASH_MAX_BYTES = 1_048_576;
const DELIVERABLE_RAW_MAX_BYTES_BI = BigInt(DELIVERABLE_RAW_MAX_BYTES);
const DELIVERABLE_BINARY_STREAM_MAX_BYTES_BI = BigInt(DELIVERABLE_BINARY_STREAM_MAX_BYTES);
const RACY_STAT_WINDOW_NS = 50_000_000n;

/** Re-exported from `@leaf/platform` single source of truth shared with Console `artifact-host-inject.ts`. */
export { DELIVERABLE_ARTIFACT_BASE_CSS, DELIVERABLE_BASE_RULES, DELIVERABLE_FALLBACK_TOKENS };
const ARTIFACT_BASE_CSS_CACHE_TAG = crypto.createHash('sha256').update(DELIVERABLE_ARTIFACT_BASE_CSS).digest('hex').slice(0, 12);
const buildHtmlPageCacheKey = (realPath: string, version: number, cap: string, askedPath: string): string =>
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
  resolveLeafRuntimeRoot(import.meta.url, '../../../..'),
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

export interface DeliverableRawReadOptions extends WorkFileResolveOptions {
  /** When true, HTML deliverables are exported self-contained offline (base CSS + inlined `/artifact-libs/chart.umd.js`). */
  offlineHtmlExport?: boolean;
  /** Optional override for bundled `/artifact-libs/chart.umd.js` source (primarily for deterministic tests). */
  chartJsContent?: string | null;
  /** Optional override directory containing bundled gateway artifact assets. */
  assetDir?: string;
}

function buildOfflineHtmlRawCacheKey(realPath: string, opts?: DeliverableRawReadOptions): string {
  const chartTag =
    opts?.chartJsContent !== undefined
      ? opts.chartJsContent === null
        ? 'none'
        : crypto.createHash('sha256').update(opts.chartJsContent, 'utf8').digest('hex').slice(0, 12)
      : readCachedBundledArtifactLib('/artifact-libs/chart.umd.js', opts)?.sha256.slice(0, 12) ?? 'missing';
  return `${realPath}\0offline-html\0${ARTIFACT_BASE_CSS_CACHE_TAG}\0${chartTag}`;
}

export function formatDeliverableStatStrongEtag(st: fs.BigIntStats): string {
  const digest = crypto.createHash('sha256').update(`stat:${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`).digest('hex').slice(0, 32);
  return `"stat-${st.size.toString(16)}-${digest}"`;
}

export function formatDeliverableStatWeakEtag(st: fs.BigIntStats): string {
  return `W/${formatDeliverableStatStrongEtag(st)}`;
}

interface StatFingerprint { dev: bigint; ino: bigint; size: bigint; mtimeNs: bigint; ctimeNs: bigint }
interface DeliverableMetaCacheEntry { stat: StatFingerprint; format: WireFileFormat; mime: string; hash: string; title?: string }
interface RawMetadata {
  sha256: string;
  etag: string;
  mime: string;
  // Post-redaction lengths. null means compression failed to shrink the body.
  lengths: { identity: number; br?: number | null; gzip?: number | null };
}
interface DeliverableRawHashCacheEntry extends RawMetadata { stat: StatFingerprint }
interface DeliverableHtmlPageCacheEntry { realPath: string; stat: StatFingerprint; buffer: Buffer | null; sha256: string; etag: string }
// Keep only immutable, already masked content. Version, origin, URL, aliases
// and other request-specific fields are assembled afresh for each response.
interface DeliverableFileViewCacheEntry {
  stat: StatFingerprint;
  hash: string;
  text?: string;
  dataUrl?: string;
  bytes: number;
}

const deliverableMetaCache = new Map<string, DeliverableMetaCacheEntry>();
const deliverableRawHashCache = new Map<string, DeliverableRawHashCacheEntry>();
const deliverableHtmlPageCache = new Map<string, DeliverableHtmlPageCacheEntry>();
const deliverableFileViewCache = new Map<string, DeliverableFileViewCacheEntry>();
let htmlPageCacheTotalBytes = 0;
let deliverableFileViewCacheTotalBytes = 0;

const MAX_CACHED_FILE_VIEW_BYTES = 4 * 1024 * 1024;
const MAX_FILE_VIEW_CACHE_TOTAL_BYTES = 32 * 1024 * 1024;

function deleteFileViewCacheEntry(key: string): void {
  const previous = deliverableFileViewCache.get(key);
  if (!previous) return;
  deliverableFileViewCache.delete(key);
  deliverableFileViewCacheTotalBytes -= previous.bytes;
}

function cacheFileViewContent(key: string, stat: fs.BigIntStats, hash: string, text?: string, dataUrl?: string): void {
  // Account for UTF-16 strings, including the real path. Also bound the
  // number of entries so small and metadata-only files stay inexpensive.
  const payloadBytes = 2 * ((text?.length ?? 0) + (dataUrl?.length ?? 0));
  if (payloadBytes > MAX_CACHED_FILE_VIEW_BYTES) return;
  const bytes = payloadBytes + 2 * (key.length + hash.length);
  while (deliverableFileViewCache.size >= MAX_DELIVERABLE_STAT_CACHE ||
         deliverableFileViewCacheTotalBytes + bytes > MAX_FILE_VIEW_CACHE_TOTAL_BYTES) {
    const oldest = deliverableFileViewCache.keys().next().value;
    if (oldest === undefined) break;
    deleteFileViewCacheEntry(oldest);
  }
  deliverableFileViewCache.set(key, { stat: captureStatFingerprint(stat), hash, text, dataUrl, bytes });
  deliverableFileViewCacheTotalBytes += bytes;
}

const formatWeakSha256Etag = (sha256: string): string => `W/"sha256-${sha256}"`;
const captureStatFingerprint = (st: fs.BigIntStats): StatFingerprint => ({
  dev: st.dev, ino: st.ino, size: st.size, mtimeNs: st.mtimeNs, ctimeNs: st.ctimeNs,
});
const matchesStatFingerprint = (fp: StatFingerprint, st: fs.BigIntStats): boolean =>
  fp.dev === st.dev && fp.ino === st.ino && fp.size === st.size && fp.mtimeNs === st.mtimeNs && fp.ctimeNs === st.ctimeNs;
const isRacyStat = (st: fs.BigIntStats): boolean =>
  BigInt(Date.now()) * 1_000_000n - (st.mtimeNs > st.ctimeNs ? st.mtimeNs : st.ctimeNs) < RACY_STAT_WINDOW_NS;
const isCacheableRegularFileStat = (st: fs.BigIntStats, maxBytes = DELIVERABLE_RAW_MAX_BYTES_BI): boolean =>
  st.isFile() && !st.isSymbolicLink() && st.nlink === 1n && st.size <= maxBytes;
const safeLstatBigInt = (filePath: string): fs.BigIntStats | null => {
  try { return fs.lstatSync(filePath, { bigint: true }); } catch { return null; }
};
function isSettledStatPair(
  pre: fs.BigIntStats | null,
  post: fs.BigIntStats | null,
  expectedSize: number,
  maxBytes = DELIVERABLE_RAW_MAX_BYTES_BI,
): post is fs.BigIntStats {
  return (
    pre !== null && post !== null &&
    isCacheableRegularFileStat(pre, maxBytes) && isCacheableRegularFileStat(post, maxBytes) &&
    !isRacyStat(pre) && !isRacyStat(post) &&
    matchesStatFingerprint(captureStatFingerprint(pre), post) &&
    post.size === BigInt(expectedSize)
  );
}

function lruGet<V>(map: Map<string, V>, key: string): V | undefined {
  const value = map.get(key);
  if (value === undefined) return undefined;
  map.delete(key);
  map.set(key, value);
  return value;
}

function lruSet<V>(map: Map<string, V>, key: string, value: V, maxEntries: number): void {
  if (map.has(key)) map.delete(key);
  while (map.size >= maxEntries) {
    const oldestKey = map.keys().next().value;
    if (oldestKey === undefined) break;
    map.delete(oldestKey);
  }
  map.set(key, value);
}

function deleteHtmlPageCacheEntry(key: string): void {
  const prev = deliverableHtmlPageCache.get(key);
  if (!prev) return;
  deliverableHtmlPageCache.delete(key);
  if (prev.buffer) htmlPageCacheTotalBytes -= prev.buffer.byteLength;
}

function setHtmlPageCacheEntry(key: string, entry: DeliverableHtmlPageCacheEntry): void {
  deleteHtmlPageCacheEntry(key);
  const variantKeys: string[] = [];
  for (const [k, existing] of deliverableHtmlPageCache) {
    if (existing.realPath === entry.realPath) variantKeys.push(k);
  }
  while (variantKeys.length >= MAX_HTML_VARIANTS_PER_FILE) {
    const oldest = variantKeys.shift();
    if (oldest !== undefined) deleteHtmlPageCacheEntry(oldest);
  }
  while (deliverableHtmlPageCache.size >= MAX_DELIVERABLE_STAT_CACHE) {
    const oldestKey = deliverableHtmlPageCache.keys().next().value;
    if (oldestKey === undefined) break;
    deleteHtmlPageCacheEntry(oldestKey);
  }
  const addBytes = entry.buffer ? entry.buffer.byteLength : 0;
  if (addBytes > 0) {
    while (htmlPageCacheTotalBytes + addBytes > MAX_HTML_PAGE_CACHE_TOTAL_BYTES) {
      let evictKey: string | undefined;
      for (const [k, existing] of deliverableHtmlPageCache) {
        if (existing.buffer && existing.buffer.byteLength > 0) { evictKey = k; break; }
      }
      if (evictKey === undefined) break;
      deleteHtmlPageCacheEntry(evictKey);
    }
  }
  deliverableHtmlPageCache.set(key, entry);
  htmlPageCacheTotalBytes += addBytes;
}

export function getDeliverableHtmlPageCacheStats(realPath?: string): {
  entryCount: number; totalBytes: number; variantsForPath: number;
} {
  let variantsForPath = 0;
  if (realPath) {
    let target = realPath;
    try { target = fs.realpathSync(realPath); } catch { /* keep raw */ }
    for (const entry of deliverableHtmlPageCache.values()) {
      if (entry.realPath === target) variantsForPath += 1;
    }
  }
  return { entryCount: deliverableHtmlPageCache.size, totalBytes: htmlPageCacheTotalBytes, variantsForPath };
}

const DELIVERABLE_URL_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//;
const DELIVERABLE_WINDOWS_DRIVE_RE = /^[A-Za-z]:[\\/]/;
const DELIVERABLE_WINDOWS_UNC_OR_DEVICE_RE = /^(?:\\\\[^\\/]+\\[^\\/]+|\\\\[?.]\\)/;
const DELIVERABLE_CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

const isDeliverableWindowsPath = (p: string): boolean =>
  DELIVERABLE_WINDOWS_DRIVE_RE.test(p) || DELIVERABLE_WINDOWS_UNC_OR_DEVICE_RE.test(p);

function formatStatFingerprintFromBigInt(realPath: string, stat: fs.BigIntStats | null): string | null {
  if (!stat || !isCacheableRegularFileStat(stat)) return 'missing';
  if (isRacyStat(stat)) return null;
  return `${realPath}\0${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

function sameWorkFileResolveOptions(a: WorkFileResolveOptions, b: WorkFileResolveOptions): boolean {
  if (a === b) return true;
  if ((a.home ?? '') !== (b.home ?? '')) return false;
  if (a.roots.length !== b.roots.length) return false;
  for (let i = 0; i < a.roots.length; i += 1) {
    if (a.roots[i] !== b.roots[i]) return false;
  }
  const aAliases = a.aliases;
  const bAliases = b.aliases;
  if (aAliases === bAliases) return true;
  if (!aAliases || !bAliases) {
    const nonEmpty = aAliases ?? bAliases;
    return !nonEmpty || Object.keys(nonEmpty).length === 0;
  }
  const aKeys = Object.keys(aAliases);
  const bKeys = Object.keys(bAliases);
  if (aKeys.length !== bKeys.length) return false;
  for (const key of aKeys) {
    if (aAliases[key] !== bAliases[key]) return false;
  }
  return true;
}

export interface DeliverableInspectSession {
  getStatFingerprint(askedPath: string, opts: WorkFileResolveOptions): string | null;
  inspectMeta(askedPath: string, format: WireFileFormat, opts: WorkFileResolveOptions): DeliverableFileMeta | null;
}

/**
 * Ephemeral, single-request deliverable inspection session that memoizes canonical root/parent
 * `realpathSync`, sibling workspace `readdirSync`, and per-path resolution/stat fingerprints
 * strictly within the lifetime of ONE request (never shared across requests).
 */
export function createDeliverableInspectSession(baseOpts: WorkFileResolveOptions): DeliverableInspectSession {
  const homeDir = baseOpts.home ?? os.homedir();
  const absOptsRoots = baseOpts.roots.map((r) => path.resolve(r));
  const aliasEntries: Array<{ normPrefix: string; lowerPrefix: string; isWinPrefix: boolean; target: string }> = [];
  if (baseOpts.aliases) {
    for (const [prefix, target] of Object.entries(baseOpts.aliases)) {
      const normPrefix = prefix.replace(/\\/g, '/').replace(/\/+$/, '');
      if (!normPrefix) continue;
      aliasEntries.push({
        normPrefix,
        lowerPrefix: normPrefix.toLowerCase(),
        isWinPrefix: DELIVERABLE_WINDOWS_DRIVE_RE.test(normPrefix),
        target,
      });
    }
  }

  let realRootsResolved = false;
  let realRoots: string[] = [];
  const siblingDirNamesByRoot = new Map<string, string[]>();
  const parentDirRealpathCache = new Map<string, { real?: string; denied?: boolean }>();
  const lstatCache = new Map<string, { stat?: fs.BigIntStats; denied?: boolean }>();
  const candidateRealpathCache = new Map<string, { real?: string; denied?: boolean }>();
  const resolvedPathCache = new Map<string, { result: SafePathResult; realStat?: fs.BigIntStats }>();
  const fingerprintCache = new Map<string, string | null>();

  const realpathDirect = (p: string): { real?: string; denied?: boolean } => {
    const cached = candidateRealpathCache.get(p);
    if (cached !== undefined) return cached;
    let outcome: { real?: string; denied?: boolean };
    try {
      outcome = { real: fs.realpathSync(p) };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      outcome = code === 'EACCES' || code === 'EPERM' ? { denied: true } : {};
    }
    candidateRealpathCache.set(p, outcome);
    return outcome;
  };

  const getRealRoots = (): string[] => {
    if (realRootsResolved) return realRoots;
    realRootsResolved = true;
    const out: string[] = [];
    for (const rawRoot of baseOpts.roots) {
      const trimmed = rawRoot.trim();
      if (!trimmed || trimmed === '~' || trimmed === '~/' || trimmed === '~\\') continue;
      let expandedRoot = trimmed;
      if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
        const segs = trimmed.slice(2).split(/[\\/]+/).filter(Boolean);
        if (segs.length === 0 || segs.some((s) => s === '.' || s === '..')) continue;
        expandedRoot = path.join(homeDir, ...segs);
      }
      const absRoot = path.resolve(expandedRoot);
      if (checkForbiddenWorkspacePath(absRoot, { home: homeDir })) continue;
      const probed = realpathDirect(absRoot);
      if (
        probed.real &&
        !checkForbiddenWorkspacePath(probed.real, { home: homeDir }) &&
        !out.includes(probed.real)
      ) {
        out.push(probed.real);
      }
    }
    realRoots = out;
    return realRoots;
  };

  const getSiblingDeliverableDirs = (absRoot: string): string[] => {
    const cached = siblingDirNamesByRoot.get(absRoot);
    if (cached !== undefined) return cached;
    let names: string[];
    try {
      names = fs
        .readdirSync(absRoot, { withFileTypes: true })
        .filter(
          (entry) =>
            entry.isDirectory() &&
            Boolean(entry.name) &&
            !entry.name.startsWith('.') &&
            entry.name !== 'node_modules' &&
            entry.name !== 'Master',
        )
        .map((entry) => entry.name)
        .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
        .filter((dirName) => {
          try {
            return fs.existsSync(path.join(absRoot, dirName, 'deliverables'));
          } catch {
            return false;
          }
        });
    } catch {
      names = [];
    }
    siblingDirNamesByRoot.set(absRoot, names);
    return names;
  };

  const probeParentDir = (parentDir: string): { real?: string; denied?: boolean } => {
    const cached = parentDirRealpathCache.get(parentDir);
    if (cached !== undefined) return cached;
    const outcome = realpathDirect(parentDir);
    parentDirRealpathCache.set(parentDir, outcome);
    return outcome;
  };

  const probeLstat = (targetPath: string): { stat?: fs.BigIntStats; denied?: boolean } => {
    const cached = lstatCache.get(targetPath);
    if (cached !== undefined) return cached;
    let outcome: { stat?: fs.BigIntStats; denied?: boolean };
    try {
      outcome = { stat: fs.lstatSync(targetPath, { bigint: true }) };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      outcome = code === 'EACCES' || code === 'EPERM' ? { denied: true } : {};
    }
    lstatCache.set(targetPath, outcome);
    return outcome;
  };

  const probeCandidate = (
    candidate: string,
  ): { real?: string; denied?: boolean; candidateStat?: fs.BigIntStats; realStat?: fs.BigIntStats } => {
    const parentDir = path.dirname(candidate);
    const leaf = path.basename(candidate);
    if (parentDir === candidate || !leaf || leaf === '.' || leaf === '..') {
      return realpathDirect(candidate);
    }
    const parentProbe = probeParentDir(parentDir);
    if (parentProbe.denied) return { denied: true };
    if (!parentProbe.real) return {};

    const lstProbe = probeLstat(candidate);
    if (lstProbe.denied) return { denied: true };
    if (!lstProbe.stat) return {};

    if (lstProbe.stat.isSymbolicLink()) {
      const symReal = realpathDirect(candidate);
      if (symReal.denied) return { denied: true };
      if (!symReal.real) return {};
      return { real: symReal.real, candidateStat: lstProbe.stat };
    }

    if (process.platform === 'linux') {
      const realPath = path.join(parentProbe.real, leaf);
      return { real: realPath, candidateStat: lstProbe.stat, realStat: lstProbe.stat };
    }

    const directReal = realpathDirect(candidate);
    if (directReal.denied) return { denied: true };
    if (!directReal.real) return {};
    return { real: directReal.real, candidateStat: lstProbe.stat, realStat: lstProbe.stat };
  };

  const buildSessionCandidates = (
    asked: string,
  ): Array<{ path: string; workspace?: string; isSibling?: boolean }> => {
    const stripped = stripDeliverableHostPrefix(asked.trim());
    if (!stripped) return [];

    const strippedSlash = stripped.replace(/\\/g, '/');
    const out: Array<{ path: string; workspace?: string; isSibling?: boolean }> = [];
    const seenNonWorkspace = new Set<string>();
    const add = (p: string) => {
      const resolved = isDeliverableWindowsPath(p) ? path.win32.resolve(p) : path.resolve(p);
      if (!seenNonWorkspace.has(resolved)) {
        seenNonWorkspace.add(resolved);
        out.push({ path: resolved });
      }
    };

    for (const entry of aliasEntries) {
      const matches = entry.isWinPrefix
        ? strippedSlash.toLowerCase() === entry.lowerPrefix ||
          strippedSlash.toLowerCase().startsWith(`${entry.lowerPrefix}/`)
        : strippedSlash === entry.normPrefix || strippedSlash.startsWith(`${entry.normPrefix}/`);
      if (matches) {
        const tail = strippedSlash.slice(entry.normPrefix.length).replace(/^\/+/, '');
        add(isDeliverableWindowsPath(entry.target) ? path.win32.join(entry.target, tail) : path.join(entry.target, tail));
      }
    }

    if (stripped === '~' || stripped.startsWith('~/') || stripped.startsWith('~\\')) {
      const tail = stripped.slice(2);
      add(isDeliverableWindowsPath(homeDir) ? path.win32.join(homeDir, tail) : path.join(homeDir, tail));
    } else if (DELIVERABLE_WINDOWS_DRIVE_RE.test(stripped) || path.isAbsolute(stripped)) {
      add(stripped);
    } else if (isRelativeDeliverablePath(stripped)) {
      const relSlash = stripped.trim().replaceAll('\\', '/');
      for (const workspace of baseOpts.roots) {
        if (typeof workspace !== 'string') continue;
        const trimmedRoot = workspace.trim();
        if (!trimmedRoot || DELIVERABLE_CONTROL_CHAR_RE.test(trimmedRoot)) continue;
        const absRoot = path.resolve(trimmedRoot);
        const seenInWorkspace = new Set<string>();
        const addWorkspaceCandidate = (cand: string, isSibling = false) => {
          const resolved = path.resolve(cand);
          if (!seenInWorkspace.has(resolved)) {
            seenInWorkspace.add(resolved);
            out.push({ path: resolved, workspace, isSibling });
          }
        };
        addWorkspaceCandidate(directDeliverableCandidate(absRoot, relSlash));
        addWorkspaceCandidate(path.join(absRoot, 'Master', relSlash));
        for (const dirName of getSiblingDeliverableDirs(absRoot)) {
          addWorkspaceCandidate(path.join(absRoot, dirName, relSlash), true);
        }
      }
    }

    addRemappedCandidates(strippedSlash, baseOpts.roots, add);
    return out;
  };

  const resolvePathInSession = (askedPath: string): { result: SafePathResult; realStat?: fs.BigIntStats } => {
    const cached = resolvedPathCache.get(askedPath);
    if (cached !== undefined) return cached;

    const storeAndReturn = (entry: { result: SafePathResult; realStat?: fs.BigIntStats }) => {
      resolvedPathCache.set(askedPath, entry);
      return entry;
    };

    const asked = askedPath.trim();
    if (!asked) return storeAndReturn({ result: { ok: false, status: 400, code: 'BAD_REQUEST', error: 'path is required' } });
    if (asked.includes('\0')) return storeAndReturn({ result: { ok: false, status: 400, code: 'BAD_REQUEST', error: 'Invalid path' } });
    if (DELIVERABLE_URL_SCHEME_RE.test(asked)) {
      return storeAndReturn({ result: { ok: false, status: 400, code: 'BAD_REQUEST', error: 'URI schemes are not allowed' } });
    }

    const relative = stripDeliverableHostPrefix(asked).replaceAll('\\', '/');
    if (relative.startsWith('deliverables/')) {
      const secret = checkSecretRelativePath(relative);
      if (secret) return storeAndReturn({ result: { ok: false, status: 403, code: 'forbidden', error: `${asked} is ${secret}, not shown` } });
    }

    const roots = getRealRoots();
    if (roots.length === 0) {
      return storeAndReturn({ result: { ok: false, status: 403, code: 'forbidden', error: 'No readable working tree roots configured' } });
    }

    const candidates = buildSessionCandidates(asked);
    if (candidates.length === 0) {
      return storeAndReturn({ result: { ok: false, status: 400, code: 'BAD_REQUEST', error: 'path must be ~/..., deliverables/..., or absolute' } });
    }

    let sawDenied = false;
    let sawOutside = false;

    const checkCandidate = (
      candidate: string,
      isSibling: boolean,
    ): { result: SafePathResult; candidateStat?: fs.BigIntStats; realStat?: fs.BigIntStats } | undefined => {
      const probed = probeCandidate(candidate);
      if (probed.denied) {
        if (!isSibling) sawDenied = true;
        return;
      }
      if (!probed.real) return;

      const matchedRoot = roots.find((root) => isWithinRoot(probed.real!, root));
      if (!matchedRoot) { sawOutside = true; return; }

      if (isForbiddenUploadRootPath(probed.real)) {
        return { result: { ok: false, status: 403, code: 'forbidden', error: `${asked} is in a forbidden system path` } };
      }

      const sensitiveReal = isSensitiveFilePath(probed.real, { homeDir, workFileRoots: roots });
      if (sensitiveReal.blocked) {
        return { result: { ok: false, status: 403, code: 'forbidden', error: `${asked} is ${sensitiveReal.reason ?? 'a sensitive file'}, not shown` } };
      }

      const secretReal = checkSecretRelativePath(path.relative(matchedRoot, probed.real));
      if (secretReal) return { result: { ok: false, status: 403, code: 'forbidden', error: `${asked} is ${secretReal}, not shown` } };

      for (const absRoot of absOptsRoots) {
        if (isWithinRoot(candidate, absRoot)) {
          const secretNamed = checkSecretRelativePath(path.relative(absRoot, candidate));
          if (secretNamed) return { result: { ok: false, status: 403, code: 'forbidden', error: `${asked} is ${secretNamed}, not shown` } };
        }
      }

      const candidatePath = rebaseWorkFileHome(candidate, matchedRoot, homeDir, realpathDirect);
      return {
        result: { ok: true, realPath: probed.real, root: matchedRoot, name: basenameCrossPlatform(probed.real), candidatePath },
        candidateStat: probed.candidateStat,
        realStat: probed.realStat,
      };
    };

    let fallback: { result: SafePathResult; realStat?: fs.BigIntStats } | undefined;
    let newest: { result: SafePathResult; realStat?: fs.BigIntStats; mtimeNs: bigint; path: string } | undefined;
    const matched = new Set<string>();
    for (const { path: candidate, workspace, isSibling } of candidates) {
      if (!workspace && (sawDenied || sawOutside)) break;
      if (workspace && matched.has(workspace)) continue;
      const checked = checkCandidate(candidate, isSibling === true);
      if (!checked) continue;
      if (!workspace || roots.length === 1) {
        return storeAndReturn(newest ? { result: newest.result, realStat: newest.realStat } : fallback ?? { result: checked.result, realStat: checked.realStat });
      }
      fallback ??= { result: checked.result, realStat: checked.realStat };
      if (!checked.result.ok) continue;
      const stat = checked.candidateStat ?? probeLstat(candidate).stat;
      if (!stat || !stat.isFile() || stat.nlink !== 1n) continue;
      matched.add(workspace);
      if (!newest || stat.mtimeNs > newest.mtimeNs || (stat.mtimeNs === newest.mtimeNs && candidate < newest.path)) {
        newest = { result: checked.result, realStat: checked.realStat, mtimeNs: stat.mtimeNs, path: candidate };
      }
    }
    if (newest) return storeAndReturn({ result: newest.result, realStat: newest.realStat });
    if (fallback) return storeAndReturn(fallback);

    if (sawDenied) return storeAndReturn({ result: { ok: false, status: 403, code: 'forbidden', error: `${asked} is not readable by the service (permission denied)` } });
    if (sawOutside) return storeAndReturn({ result: { ok: false, status: 403, code: 'forbidden', error: `${asked} is outside the working tree` } });
    return storeAndReturn({ result: { ok: false, status: 404, code: 'not_found', error: `no file ${asked}` } });
  };

  return {
    getStatFingerprint(askedPath: string, opts: WorkFileResolveOptions): string | null {
      if (!sameWorkFileResolveOptions(baseOpts, opts)) {
        return getDeliverableStatFingerprint(askedPath, opts);
      }
      if (!opts.roots || opts.roots.length === 0) return 'missing';
      if (fingerprintCache.has(askedPath)) return fingerprintCache.get(askedPath) ?? null;
      const { result: resolved } = resolvePathInSession(askedPath);
      if (!resolved.ok) {
        fingerprintCache.set(askedPath, 'missing');
        return 'missing';
      }
      const targetPath = resolved.candidatePath ?? resolved.realPath;
      const linkCheck = verifyNoSymlinkPathUnderRoot(targetPath, resolved.root, opts, {
        lstat: probeLstat,
        realpath: realpathDirect,
      });
      if (!linkCheck.ok) {
        fingerprintCache.set(askedPath, 'missing');
        return 'missing';
      }
      const fp = formatStatFingerprintFromBigInt(resolved.realPath, linkCheck.leafStat);
      fingerprintCache.set(askedPath, fp);
      return fp;
    },

    inspectMeta(askedPath: string, format: WireFileFormat, opts: WorkFileResolveOptions): DeliverableFileMeta | null {
      if (!sameWorkFileResolveOptions(baseOpts, opts)) {
        return inspectDeliverableMeta(askedPath, format, opts);
      }
      if (!opts.roots || opts.roots.length === 0) return null;
      const { result: resolved } = resolvePathInSession(askedPath);
      if (!resolved.ok) {
        fingerprintCache.set(askedPath, 'missing');
        return null;
      }
      const targetPath = resolved.candidatePath ?? resolved.realPath;
      const linkCheck = verifyNoSymlinkPathUnderRoot(targetPath, resolved.root, opts, {
        lstat: probeLstat,
        realpath: realpathDirect,
      });
      if (!linkCheck.ok) {
        fingerprintCache.set(askedPath, 'missing');
        return null;
      }
      const { meta, statForFingerprint, missing } = inspectResolvedDeliverableMeta(
        resolved.realPath,
        targetPath,
        format,
        linkCheck.leafStat,
      );
      fingerprintCache.set(
        askedPath,
        missing ? 'missing' : formatStatFingerprintFromBigInt(resolved.realPath, statForFingerprint),
      );
      return meta;
    },
  };
}

/**
 * Returns a stable stat fingerprint string for settled regular files, `'missing'` when
 * the file is absent/unresolvable, or `null` when the file's mtime/ctime is still within
 * the 50ms racy-stat window (forcing callers to bypass cache and re-read from disk).
 */
export function getDeliverableStatFingerprint(
  askedPath: string,
  opts: WorkFileResolveOptions,
): string | null {
  if (!opts.roots || opts.roots.length === 0) return 'missing';
  const resolved = resolveSafeWorkFilePath(askedPath, opts);
  if (!resolved.ok) return 'missing';
  const targetPath = resolved.candidatePath ?? resolved.realPath;
  const linkCheck = verifyNoSymlinkPathUnderRoot(targetPath, resolved.root, opts);
  if (!linkCheck.ok) return 'missing';
  return formatStatFingerprintFromBigInt(resolved.realPath, linkCheck.leafStat);
}

function extractDocumentTitle(buffer: Buffer, format: WireFileFormat): string | undefined {
  if (format === 'md') {
    let text = decodeFileText(buffer, 8192).text;
    const fmMatch = /^---\r?\n[\s\S]*?\r?\n---\r?\n/.exec(text);
    if (fmMatch) text = text.slice(fmMatch[0].length);
    const h1 = /^#\s+(.+?)\s*#*$/m.exec(text);
    if (!h1) return undefined;
    const cleaned = h1[1].replace(/\[([^\]]+)\]\([^)]+\)/g, '$1').replace(/[`*_~]/g, '').replace(/\s+/g, ' ').trim();
    return !cleaned ? undefined : cleaned.length > 140 ? `${cleaned.slice(0, 139)}…` : cleaned;
  }
  if (format === 'html') {
    const text = decodeFileText(buffer, 16384).text;
    const m = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(text);
    if (!m) return undefined;
    const cleaned = m[1]
      .replace(/&amp;/gi, '&').replace(/&lt;/gi, '<').replace(/&gt;/gi, '>').replace(/&quot;/gi, '"')
      .replace(/&#39;|&apos;/gi, "'").replace(/&nbsp;/gi, ' ').replace(/\s+/g, ' ').trim();
    return !cleaned ? undefined : cleaned.length > 140 ? `${cleaned.slice(0, 139)}…` : cleaned;
  }
  return undefined;
}

function readBoundedRegularNoFollow(
  targetPath: string,
  preStat: fs.BigIntStats,
  maxBytes: bigint,
): { buffer: Buffer; fdStat: fs.BigIntStats } | null {
  const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
  let fd: number;
  try {
    fd = fs.openSync(targetPath, openFlags);
  } catch {
    return null;
  }
  try {
    const fdStat = fs.fstatSync(fd, { bigint: true });
    if (
      !isCacheableRegularFileStat(fdStat, maxBytes) ||
      fdStat.dev !== preStat.dev ||
      fdStat.ino !== preStat.ino
    ) {
      return null;
    }
    const buffer = fs.readFileSync(fd);
    if (BigInt(buffer.byteLength) > maxBytes) return null;
    return { buffer, fdStat };
  } catch {
    return null;
  } finally {
    try { fs.closeSync(fd); } catch { /* ignore */ }
  }
}

function inspectResolvedDeliverableMeta(
  realPath: string,
  targetPath: string,
  format: WireFileFormat,
  preStat: fs.BigIntStats | null,
): { meta: DeliverableFileMeta | null; statForFingerprint: fs.BigIntStats | null; missing?: boolean } {
  const maxMetaBytes =
    format === 'video' || format === 'pdf'
      ? DELIVERABLE_BINARY_STREAM_MAX_BYTES_BI
      : DELIVERABLE_RAW_MAX_BYTES_BI;
  if (!preStat || !isCacheableRegularFileStat(preStat, maxMetaBytes)) {
    deliverableMetaCache.delete(realPath);
    return { meta: null, statForFingerprint: preStat, missing: true };
  }

  if (isRacyStat(preStat)) {
    deliverableMetaCache.delete(realPath);
  } else {
    const cached = lruGet(deliverableMetaCache, realPath);
    if (cached && cached.format === format && matchesStatFingerprint(cached.stat, preStat)) {
      const mtimeMs = Math.floor(Number(cached.stat.mtimeNs / 1_000_000n));
      return {
        meta: {
          hash: cached.hash,
          size: Number(cached.stat.size),
          liveHash: cached.hash,
          mtimeMs,
          mime: cached.mime,
          ...(cached.title ? { title: cached.title } : {}),
        },
        statForFingerprint: preStat,
      };
    }
  }

  const mime = inferFileFormat(realPath).mime;
  const preSize = Number(preStat.size);
  let hash: string;
  let title: string | undefined;
  let actualSize = preSize;
  let verifiedDev = preStat.dev;
  let verifiedIno = preStat.ino;
  if (preSize > SYNC_HASH_MAX_BYTES || format === 'video' || isStreamingDeliverableMime(mime)) {
    hash = crypto.createHash('sha256').update(`stat:${realPath}:${preStat.dev}:${preStat.ino}:${preStat.size}:${preStat.mtimeNs}:${preStat.ctimeNs}`).digest('hex');
  } else {
    const opened = readBoundedRegularNoFollow(targetPath, preStat, maxMetaBytes);
    if (!opened) {
      deliverableMetaCache.delete(realPath);
      return { meta: null, statForFingerprint: null, missing: true };
    }
    const { buffer: buf, fdStat } = opened;
    verifiedDev = fdStat.dev;
    verifiedIno = fdStat.ino;
    actualSize = buf.byteLength;
    hash = crypto.createHash('sha256').update(buf).digest('hex');
    title = extractDocumentTitle(buf, format);
  }

  // Always take a fresh post-read lstat on candidatePath to detect symlink/hardlink swaps or concurrent overwrites.
  const postStat = safeLstatBigInt(targetPath);
  if (
    !postStat ||
    !isCacheableRegularFileStat(postStat, maxMetaBytes) ||
    postStat.dev !== verifiedDev ||
    postStat.ino !== verifiedIno
  ) {
    deliverableMetaCache.delete(realPath);
    return { meta: null, statForFingerprint: null, missing: true };
  }
  if (isSettledStatPair(preStat, postStat, actualSize, maxMetaBytes)) {
    lruSet(deliverableMetaCache, realPath, { stat: captureStatFingerprint(postStat), format, mime, hash, title }, MAX_DELIVERABLE_STAT_CACHE);
  } else {
    deliverableMetaCache.delete(realPath);
  }

  const mtimeMs = Math.floor(Number(postStat.mtimeNs / 1_000_000n));
  return {
    meta: { hash, size: actualSize, liveHash: hash, mtimeMs, mime, ...(title ? { title } : {}) },
    statForFingerprint: postStat,
  };
}

/**
 * Fast stat-fingerprinted LRU metadata inspector for deliverables.
 * Keyed by canonical realPath and validated against bigint `(dev, ino, size, mtimeNs, ctimeNs)`
 * with a 50ms racy-timestamp guard and pre/post-read stat matching so rapid same-tick
 * same-size overwrites never serve stale metadata.
 */
export function inspectDeliverableMeta(
  askedPath: string,
  format: WireFileFormat,
  opts: WorkFileResolveOptions,
): DeliverableFileMeta | null {
  if (!opts.roots || opts.roots.length === 0) return null;
  const resolved = resolveSafeWorkFilePath(askedPath, opts);
  if (!resolved.ok) return null;
  const targetPath = resolved.candidatePath ?? resolved.realPath;
  const linkCheck = verifyNoSymlinkPathUnderRoot(targetPath, resolved.root, opts);
  if (!linkCheck.ok) return null;
  return inspectResolvedDeliverableMeta(resolved.realPath, targetPath, format, linkCheck.leafStat).meta;
}

function getOrCacheRawSha256(
  realPath: string,
  buffer: Buffer,
  sourceSize: number,
  mime: string,
  preStat: fs.BigIntStats | null,
  cacheKey = realPath,
): RawMetadata {
  const postStat = safeLstatBigInt(realPath);
  const stable = isSettledStatPair(preStat, postStat, sourceSize);
  if (stable) {
    const cached = lruGet(deliverableRawHashCache, cacheKey);
    if (cached && matchesStatFingerprint(cached.stat, postStat)) return cached;
  }
  const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');
  const meta = { sha256, etag: formatWeakSha256Etag(sha256), mime, lengths: { identity: buffer.length } };
  if (stable) {
    lruSet(deliverableRawHashCache, cacheKey, { stat: captureStatFingerprint(postStat), ...meta }, MAX_DELIVERABLE_STAT_CACHE);
  } else {
    deliverableRawHashCache.delete(cacheKey);
  }
  return meta;
}

export function probeDeliverableRawEtag(
  askedPath: string,
  opts: DeliverableRawReadOptions,
): { etag: string; sha256: string; mime: string; name: string } | null {
  const resolved = resolveSafeWorkFilePath(askedPath, opts);
  if (!resolved.ok) return null;
  const cacheKey = rawCacheKey(resolved.realPath, opts);
  const targetPath = resolved.candidatePath ?? resolved.realPath;
  const linkCheck = verifyNoSymlinkPathUnderRoot(targetPath, resolved.root, opts);
  const stat = linkCheck.ok ? linkCheck.leafStat : null;
  if (!stat || !isCacheableRegularFileStat(stat) || isRacyStat(stat)) {
    deliverableRawHashCache.delete(cacheKey);
    return null;
  }
  const cached = lruGet(deliverableRawHashCache, cacheKey);
  if (!cached || !matchesStatFingerprint(cached.stat, stat)) return null;
  return { etag: cached.etag, sha256: cached.sha256, mime: cached.mime, name: resolved.name };
}

function rawRepresentation(realPath: string, source: Buffer, opts: DeliverableRawReadOptions) {
  const masked = maskAsset(source, inferAssetMime(realPath), realPath);
  if (!opts.offlineHtmlExport || inferFileFormat(realPath).format !== 'html') return masked;
  const html = buildOfflineDeliverableHtml(decodeFileText(masked.buffer).text, {
    chartJsContent: opts.chartJsContent,
    assetDir: opts.assetDir,
  });
  return { buffer: Buffer.from(html, 'utf8'), mime: 'text/html; charset=utf-8' };
}

function rawReadError(err: unknown, askedPath: string, cacheKey: string): DeliverableReadErr {
  deliverableRawHashCache.delete(cacheKey);
  return mapSafeDeliverableError(err, askedPath, {
    sizeStatus: 413, sizeCode: 'PAYLOAD_TOO_LARGE', sizeError: 'Deliverable cannot be served raw', notRegularError: 'Deliverable cannot be served raw',
  });
}

export function readDeliverableRawBytes(
  askedPath: string,
  opts: DeliverableRawReadOptions,
): { ok: true; buffer: Buffer; sourceSize: number; mime: string; name: string; sha256: string; etag: string } | DeliverableReadErr {
  const resolved = resolveSafeWorkFilePath(askedPath, opts);
  if (!resolved.ok) return resolved;
  const cacheKey = rawCacheKey(resolved.realPath, opts);
  const targetPath = resolved.candidatePath ?? resolved.realPath;
  const allowRoots = buildEffectiveAllowRoots(opts, resolved.root);
  const preStat = safeLstatBigInt(targetPath);
  try {
    const safe = readFileSafelyForUpload(targetPath, { allowRoots, maxBytes: DELIVERABLE_RAW_MAX_BYTES, homeDir: opts.home });
    const { buffer, mime } = rawRepresentation(safe.realPath, safe.buffer, opts);
    const { sha256, etag } = getOrCacheRawSha256(safe.realPath, buffer, safe.buffer.length, mime, preStat, cacheKey);
    return { ok: true, buffer, sourceSize: safe.buffer.length, mime, name: resolved.name, sha256, etag };
  } catch (err) {
    return rawReadError(err, askedPath, cacheKey);
  }
}

function rawCacheKey(realPath: string, opts: DeliverableRawReadOptions): string {
  return opts.offlineHtmlExport && inferFileFormat(realPath).format === 'html'
    ? buildOfflineHtmlRawCacheKey(realPath, opts) : realPath;
}

const pendingRawReads = new Map<string, Promise<{ meta: RawMetadata; payload: CompressedPayload }>>();

// Masking, charset detection and offline exports need the complete bounded
// representation. Only concurrent readers share the body, never the fd.
async function readRawPayload(
  fd: number, stat: fs.BigIntStats, realPath: string, cacheKey: string, opts: DeliverableRawReadOptions,
) {
  const source = Buffer.allocUnsafe(Number(stat.size));
  for (let offset = 0; offset < source.length;) {
    const bytesRead = await new Promise<number>((resolve, reject) => {
      fs.read(fd, source, offset, Math.min(source.length - offset, 256 * 1024), offset,
        (err, n) => err ? reject(err) : resolve(n));
    });
    if (!bytesRead) throw new Error('Deliverable truncated during read');
    offset += bytesRead;
  }
  const post = fs.fstatSync(fd, { bigint: true });
  if (!isCacheableRegularFileStat(post) || !matchesStatFingerprint(stat, post)) {
    throw new UploadSecurityError('PATH_DENIED', 'Deliverable changed during read');
  }
  const { buffer, mime } = rawRepresentation(realPath, source, opts);
  const meta = getOrCacheRawSha256(realPath, buffer, source.length, mime, stat, cacheKey);
  return { meta, payload: { raw: buffer, etag: meta.etag } };
}

export async function readDeliverableRawResponse(
  askedPath: string,
  opts: DeliverableRawReadOptions,
  headersSuffice: (meta: RawMetadata) => boolean,
): Promise<{ ok: true; name: string; meta: RawMetadata; payload: CompressedPayload | null } | DeliverableReadErr> {
  const resolved = resolveSafeWorkFilePath(askedPath, opts);
  if (!resolved.ok) return resolved;
  const cacheKey = rawCacheKey(resolved.realPath, opts);
  let fd: number | undefined;
  try {
    const opened = openVerifiedRegularFile(resolved.candidatePath ?? resolved.realPath, {
      allowRoots: buildEffectiveAllowRoots(opts, resolved.root), maxBytes: DELIVERABLE_RAW_MAX_BYTES, homeDir: opts.home,
    });
    fd = opened.fd;
    const stat = fs.fstatSync(fd, { bigint: true });
    if (opened.realPath !== resolved.realPath || !isCacheableRegularFileStat(stat)) {
      throw new UploadSecurityError('PATH_DENIED', 'Deliverable changed during open');
    }
    // Concurrent requests for a new file can wait on the same verified read.
    // Never reuse completed metadata until timestamps have settled.
    const key = `${cacheKey}\0${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
    if (!isRacyStat(stat)) {
      const cached = lruGet(deliverableRawHashCache, cacheKey);
      if (cached && matchesStatFingerprint(cached.stat, stat) && headersSuffice(cached)) {
        return { ok: true, name: resolved.name, meta: cached, payload: null };
      }
    }
    const pending = pendingRawReads.get(key);
    if (pending) {
      fs.closeSync(fd);
      fd = undefined;
      return { ok: true, name: resolved.name, ...await pending };
    }
    const read = readRawPayload(fd, stat, opened.realPath, cacheKey, opts);
    pendingRawReads.set(key, read);
    try {
      return { ok: true, name: resolved.name, ...await read };
    } finally {
      pendingRawReads.delete(key);
    }
  } catch (err) {
    return rawReadError(err, askedPath, cacheKey);
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function openSafeDeliverableBinaryStream(
  targetPath: string,
  allowRoots: readonly string[],
  askedLabel: string,
  opts: WorkFileResolveOptions,
  errOpts?: { sizeError?: string; notRegularError?: string; notFoundError?: string },
): DeliverableBinaryStreamResult {
  let realPath: string;
  try {
    realPath = validateSafeUploadPath(targetPath, { allowRoots, homeDir: opts.home });
  } catch (err) {
    return mapSafeDeliverableError(err, askedLabel, { ...errOpts, sizeStatus: 413, sizeCode: 'PAYLOAD_TOO_LARGE' });
  }

  const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
  let fd: number;
  try {
    fd = fs.openSync(targetPath, openFlags);
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ELOOP' || code === 'EMLINK') return { ok: false, status: 403, code: 'forbidden', error: `SYMLINK_BLOCKED: Refusing symbolic link: ${askedLabel}` };
    if (code === 'ENXIO' || code === 'EISDIR') return { ok: false, status: 400, code: 'refused', error: errOpts?.notRegularError ?? `${askedLabel} is not a regular file` };
    if (code === 'ENOENT' || code === 'ENOTDIR') return { ok: false, status: 404, code: 'not_found', error: errOpts?.notFoundError ?? `no file ${askedLabel}` };
    return { ok: false, status: 403, code: 'forbidden', error: `Failed to open deliverable file safely (${code ?? 'EIO'})` };
  }

  let keepOpen = false;
  try {
    const st = fs.fstatSync(fd, { bigint: true });
    if (!st.isFile()) return { ok: false, status: 400, code: 'refused', error: errOpts?.notRegularError ?? `${askedLabel} is not a regular file` };
    if (st.nlink > 1n) return { ok: false, status: 403, code: 'forbidden', error: `HARDLINK_BLOCKED: Refusing hardlinked deliverable: ${askedLabel}` };

    let postLstat: fs.BigIntStats;
    try { postLstat = fs.lstatSync(targetPath, { bigint: true }); } catch {
      return { ok: false, status: 403, code: 'forbidden', error: `Deliverable disappeared while opening: ${askedLabel}` };
    }
    if (postLstat.isSymbolicLink() || !postLstat.isFile() || postLstat.nlink !== 1n || postLstat.dev !== st.dev || postLstat.ino !== st.ino) {
      return { ok: false, status: 403, code: 'forbidden', error: `Deliverable target changed while opening: ${askedLabel}` };
    }

    if (process.platform === 'linux') {
      let fdReal: string | null = null;
      try { fdReal = fs.readlinkSync(`/proc/self/fd/${fd}`); } catch { /* /proc unavailable */ }
      if (fdReal !== null) {
        if (!fdReal || fdReal.endsWith(' (deleted)') || fdReal !== realPath) {
          return { ok: false, status: 403, code: 'forbidden', error: `Opened file descriptor diverged from resolved target: ${askedLabel}` };
        }
        const fdCheck = isSensitiveFilePath(fdReal, { homeDir: opts.home, workFileRoots: allowRoots });
        if (fdCheck.blocked) return { ok: false, status: 403, code: 'forbidden', error: `Sensitive file descriptor target blocked (${fdCheck.reason ?? 'policy'})` };
      }
    }

    const mime = inferAssetMime(realPath);
    if (isActiveDeliverableMime(mime, realPath)) {
      return st.size > DELIVERABLE_RAW_MAX_BYTES_BI
        ? { ok: false, status: 413, code: 'PAYLOAD_TOO_LARGE', error: `Active deliverable MIME (${mime}) cannot be streamed above ${DELIVERABLE_RAW_MAX_BYTES} bytes` }
        : { ok: false, status: 415, code: 'UNSUPPORTED_MEDIA_TYPE', error: `Active deliverable MIME (${mime}) must not use binary download streaming` };
    }
    if (st.size > DELIVERABLE_BINARY_STREAM_MAX_BYTES_BI) {
      return { ok: false, status: 413, code: 'PAYLOAD_TOO_LARGE', error: errOpts?.sizeError ?? `Deliverable exceeds maximum streaming size (${DELIVERABLE_BINARY_STREAM_MAX_BYTES} bytes)` };
    }

    // Never fall back to unmasked streaming for text above the buffered read limit.
    if (!isBinaryAsset(mime, realPath, fd)) {
      return { ok: false, status: 413, code: 'PAYLOAD_TOO_LARGE', error: 'Text deliverable exceeds redaction limit' };
    }
    const etag = formatDeliverableStatStrongEtag(st);
    keepOpen = true;
    return { ok: true, fd, size: Number(st.size), mime, name: path.basename(realPath), etag, realPath };
  } finally {
    if (!keepOpen) { try { fs.closeSync(fd); } catch { /* Best-effort close */ } }
  }
}

export function openDeliverableRawStream(askedPath: string, opts: WorkFileResolveOptions): DeliverableBinaryStreamResult {
  const resolved = resolveSafeWorkFilePath(askedPath, opts);
  if (!resolved.ok) return resolved;
  return openSafeDeliverableBinaryStream(resolved.candidatePath ?? resolved.realPath, buildEffectiveAllowRoots(opts, resolved.root), askedPath, opts, {
    sizeError: `Deliverable exceeds maximum streaming size (${DELIVERABLE_BINARY_STREAM_MAX_BYTES} bytes)`,
    notRegularError: 'Deliverable cannot be served raw',
  });
}

export function openDeliverablePageAssetStream(askedPath: string, relAsset: string, opts: WorkFileResolveOptions): DeliverableBinaryStreamResult {
  const parentRes = resolveSafeWorkFilePath(askedPath, opts);
  if (!parentRes.ok) return parentRes;
  const baseDir = path.dirname(parentRes.realPath);
  const pathCheck = checkDeliverablePageAssetPath(relAsset);
  if (!pathCheck.ok) return pathCheck;
  const candidate = path.resolve(baseDir, pathCheck.cleanedRel);
  if (!isWithinRoot(candidate, baseDir)) return { ok: false, status: 403, code: 'forbidden', error: 'Asset path escapes deliverable folder' };
  const res = openSafeDeliverableBinaryStream(candidate, [baseDir], relAsset, opts, {
    sizeError: `Deliverable asset exceeds maximum streaming size (${DELIVERABLE_BINARY_STREAM_MAX_BYTES} bytes)`,
    notRegularError: 'Invalid deliverable asset',
    notFoundError: 'Deliverable asset not found',
  });
  if (res.ok && !isWithinRoot(res.realPath, parentRes.root)) {
    try { fs.closeSync(res.fd); } catch { /* ignore */ }
    return { ok: false, status: 403, code: 'forbidden', error: 'Asset symlink escapes deliverable folder' };
  }
  return res;
}

export function probeDeliverableHtmlPageEtag(
  askedPath: string,
  version: number,
  capSecret: string,
  opts: WorkFileResolveOptions,
  capOpts?: DeliverableCapOptions,
): { etag: string; sha256: string; baseHref: string } | null {
  const resolved = resolveSafeWorkFilePath(askedPath, opts);
  if (!resolved.ok) return null;
  if (!['html', 'md'].includes(inferFileFormat(resolved.name).format)) return null;
  const cap = computeDeliverableCap(capSecret, askedPath, version, capOpts);
  const cacheKey = buildHtmlPageCacheKey(resolved.realPath, version, cap, askedPath);
  const targetPath = resolved.candidatePath ?? resolved.realPath;
  const linkCheck = verifyNoSymlinkPathUnderRoot(targetPath, resolved.root, opts);
  const stat = linkCheck.ok ? linkCheck.leafStat : null;
  if (!stat || !isCacheableRegularFileStat(stat) || isRacyStat(stat)) {
    deleteHtmlPageCacheEntry(cacheKey);
    return null;
  }
  const cached = lruGet(deliverableHtmlPageCache, cacheKey);
  if (!cached || !matchesStatFingerprint(cached.stat, stat)) return null;
  const baseHref = `/api/deliverables/${encodeURIComponent(askedPath)}/${version}/page/${cap}/`;
  return { etag: cached.etag, sha256: cached.sha256, baseHref };
}

function makeHtmlPageOk(
  buffer: Buffer,
  sha256: string,
  etag: string,
  baseHref: string,
): { ok: true; html: string; buffer: Buffer; sha256: string; etag: string; baseHref: string } {
  return {
    ok: true,
    buffer,
    sha256,
    etag,
    baseHref,
    get html() {
      return buffer.toString('utf8');
    },
  };
}

export function readDeliverableHtmlPage(
  askedPath: string,
  version: number,
  capSecret: string,
  opts: WorkFileResolveOptions,
  capOpts?: DeliverableCapOptions,
): { ok: true; html: string; buffer: Buffer; sha256: string; etag: string; baseHref: string } | { ok: false; status: number; code: string; error: string } {
  const resolved = resolveSafeWorkFilePath(askedPath, opts);
  if (!resolved.ok) return resolved;

  const targetPath = resolved.candidatePath ?? resolved.realPath;
  const preStat = safeLstatBigInt(targetPath);
  const cap = computeDeliverableCap(capSecret, askedPath, version, capOpts);
  const baseHref = `/api/deliverables/${encodeURIComponent(askedPath)}/${version}/page/${cap}/`;
  const cacheKey = buildHtmlPageCacheKey(resolved.realPath, version, cap, askedPath);
  const preCacheable = preStat !== null && isCacheableRegularFileStat(preStat);
  const preRacy = preStat === null || isRacyStat(preStat);

  if (preCacheable) {
    if (!['html', 'md'].includes(inferFileFormat(resolved.name).format)) {
      return {
        ok: false,
        status: 415,
        code: 'UNSUPPORTED_MEDIA_TYPE',
        error: `Deliverable /page endpoint only serves HTML or Markdown files, got ${resolved.name}`,
      };
    }
    if (preRacy) {
      deleteHtmlPageCacheEntry(cacheKey);
    } else {
      const cached = lruGet(deliverableHtmlPageCache, cacheKey);
      if (cached && cached.buffer !== null && matchesStatFingerprint(cached.stat, preStat)) {
        return makeHtmlPageOk(cached.buffer, cached.sha256, cached.etag, baseHref);
      }
    }
  } else {
    deleteHtmlPageCacheEntry(cacheKey);
  }

  const rawRes = readDeliverableRawBytes(askedPath, opts);
  if (!rawRes.ok) {
    deleteHtmlPageCacheEntry(cacheKey);
    return rawRes;
  }

  const format = inferFileFormat(rawRes.name).format;
  if (format !== 'html' && format !== 'md') {
    return {
      ok: false,
      status: 415,
      code: 'UNSUPPORTED_MEDIA_TYPE',
      error: `Deliverable /page endpoint only serves HTML or Markdown files, got ${rawRes.name}`,
    };
  }

  if (format === 'md' && rawRes.sourceSize > WORK_FILE_MAX_BYTES) {
    return { ok: false, status: 413, code: 'PAYLOAD_TOO_LARGE', error: 'Markdown preview exceeds work file limit' };
  }
  const source = decodeFileText(rawRes.buffer).text;
  const html = injectDeliverablePageBaseAndCss(format === 'md' ? markdownPage(source) : source, baseHref);
  const buffer = Buffer.from(html, 'utf8');
  const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');
  const etag = formatWeakSha256Etag(sha256);

  const postStat = safeLstatBigInt(targetPath);
  if (isSettledStatPair(preStat, postStat, rawRes.sourceSize)) {
    setHtmlPageCacheEntry(cacheKey, {
      realPath: resolved.realPath,
      stat: captureStatFingerprint(postStat),
      buffer: buffer.byteLength <= MAX_CACHED_HTML_PAGE_BYTES ? buffer : null,
      sha256,
      etag,
    });
  } else {
    deleteHtmlPageCacheEntry(cacheKey);
  }
  return makeHtmlPageOk(buffer, sha256, etag, baseHref);
}

export function probeDeliverablePageAssetEtag(
  askedPath: string,
  relAsset: string,
  opts: WorkFileResolveOptions,
): { etag: string; sha256: string; mime: string } | null {
  const parentRes = resolveSafeWorkFilePath(askedPath, opts);
  if (!parentRes.ok) return null;

  const baseDir = path.dirname(parentRes.realPath);
  const pathCheck = checkDeliverablePageAssetPath(relAsset);
  if (!pathCheck.ok) return null;

  const candidate = path.resolve(baseDir, pathCheck.cleanedRel);
  if (!isWithinRoot(candidate, baseDir)) return null;

  let realAsset: string;
  try {
    realAsset = fs.realpathSync(candidate);
  } catch {
    return null;
  }
  if (realAsset !== candidate || !isWithinRoot(realAsset, parentRes.root)) return null;
  if (checkSecretRelativePath(path.relative(parentRes.root, realAsset))) return null;

  const stat = safeLstatBigInt(realAsset);
  if (!stat || !isCacheableRegularFileStat(stat) || isRacyStat(stat)) {
    deliverableRawHashCache.delete(realAsset);
    return null;
  }
  const cached = lruGet(deliverableRawHashCache, realAsset);
  if (!cached || !matchesStatFingerprint(cached.stat, stat)) return null;
  return { etag: cached.etag, sha256: cached.sha256, mime: cached.mime };
}

export function readDeliverablePageAsset(
  askedPath: string,
  relAsset: string,
  opts: WorkFileResolveOptions,
  authenticatedDownload = false,
):
  | { ok: true; buffer: Buffer; mime: string; sha256: string; etag: string }
  | { ok: false; status: number; code: string; error: string } {
  const parentRes = resolveSafeWorkFilePath(askedPath, opts);
  if (!parentRes.ok) return parentRes;

  const baseDir = path.dirname(parentRes.realPath);
  const pathCheck = checkDeliverablePageAssetPath(relAsset, authenticatedDownload);
  if (!pathCheck.ok) return pathCheck;

  const candidate = path.resolve(baseDir, pathCheck.cleanedRel);
  if (!isWithinRoot(candidate, baseDir)) {
    return { ok: false, status: 403, code: 'forbidden', error: 'Asset path escapes deliverable folder' };
  }

  const preStat = safeLstatBigInt(candidate);
  try {
    const safe = readFileSafelyForUpload(candidate, { allowRoots: [baseDir], maxBytes: DELIVERABLE_RAW_MAX_BYTES, homeDir: opts.home });
    if (!isWithinRoot(safe.realPath, parentRes.root)) return { ok: false, status: 403, code: 'forbidden', error: 'Asset symlink escapes deliverable folder' };
    const { buffer, mime } = maskAsset(safe.buffer, inferAssetMime(safe.realPath), safe.realPath);
    const { sha256, etag } = getOrCacheRawSha256(safe.realPath, buffer, safe.buffer.length, mime, preStat);
    return { ok: true, buffer, mime, sha256, etag };
  } catch (err) {
    deliverableRawHashCache.delete(candidate);
    return mapSafeDeliverableError(err, relAsset, {
      sizeStatus: 413,
      sizeCode: 'PAYLOAD_TOO_LARGE',
      sizeError: 'Invalid deliverable asset',
      notRegularError: 'Invalid deliverable asset',
      notFoundError: 'Deliverable asset not found',
    });
  }
}
