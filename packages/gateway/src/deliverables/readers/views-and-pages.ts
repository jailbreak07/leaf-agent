import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  UploadSecurityError,
  openVerifiedRegularFile,
  readFileSafelyForUpload,
} from '../../../../platform/src/index.ts';
import { markdownPage } from '../markdown.ts';
import {
  canonicalizeDeliverablePath,
  checkDeliverablePageAssetPath,
  checkSecretRelativePath,
  computeDeliverableCap,
  inferAssetMime,
  inferFileFormat,
  isActiveDeliverableMime,
  isWithinRoot,
  maskSecretText,
  resolveSafeWorkFilePath,
  verifyNoSymlinkPathUnderRoot,
} from '../paths.ts';
import { decodeFileText, isBinaryBuffer } from '../text.ts';
import {
  DELIVERABLE_RAW_MAX_BYTES,
  MARKDOWN_EXTS,
  WORK_FILE_MAX_BYTES,
  type DeliverableCapOptions,
  type WireFileView,
  type WireWorkFile,
  type WorkFileResolveOptions,
} from '../types.ts';
import {
  MAX_CACHED_FILE_VIEW_BYTES,
  MAX_CACHED_HTML_PAGE_BYTES,
  cacheFileViewContent,
  captureStatFingerprint,
  deleteFileViewCacheEntry,
  deleteHtmlPageCacheEntry,
  deliverableFileViewCache,
  deliverableHtmlPageCache,
  deliverableRawHashCache,
  formatWeakSha256Etag,
  isCacheableRegularFileStat,
  isRacyStat,
  isSettledStatPair,
  lruGet,
  matchesStatFingerprint,
  safeLstatBigInt,
  setHtmlPageCacheEntry,
} from './cache.ts';
import {
  buildEffectiveAllowRoots,
  isStreamingDeliverableMime,
  listDirectoryEntries,
  mapSafeDeliverableError,
  maskAsset,
  type DeliverableReadErr,
  type DirectoryPageOptions,
} from './common.ts';
import { buildHtmlPageCacheKey, injectDeliverablePageBaseAndCss } from './html-transform.ts';
import { getOrCacheRawSha256, openDeliverableRawStream, readDeliverableRawBytes } from './raw-and-stream.ts';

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
  if (checkSecretRelativePath(path.relative(parentRes.root, candidate))) {
    return { ok: false, status: 403, code: 'forbidden', error: 'Deliverable asset path is restricted' };
  }

  const preStat = safeLstatBigInt(candidate);
  try {
    const safe = readFileSafelyForUpload(candidate, { allowRoots: [baseDir], maxBytes: DELIVERABLE_RAW_MAX_BYTES, homeDir: opts.home });
    if (!isWithinRoot(safe.realPath, parentRes.root)) return { ok: false, status: 403, code: 'forbidden', error: 'Asset symlink escapes deliverable folder' };
    if (checkSecretRelativePath(path.relative(parentRes.root, safe.realPath))) {
      return { ok: false, status: 403, code: 'forbidden', error: 'Deliverable asset path is restricted' };
    }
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
