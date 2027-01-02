import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  UploadSecurityError,
  isSensitiveFilePath,
  openVerifiedRegularFile,
  readFileSafelyForUpload,
  validateSafeUploadPath,
  type CompressedPayload,
} from '../../../../platform/src/index.ts';
import {
  checkDeliverablePageAssetPath,
  checkSecretRelativePath,
  inferAssetMime,
  inferFileFormat,
  isActiveDeliverableMime,
  isWithinRoot,
  resolveSafeWorkFilePath,
  verifyNoSymlinkPathUnderRoot,
} from '../paths.ts';
import { decodeFileText } from '../text.ts';
import {
  DELIVERABLE_BINARY_STREAM_MAX_BYTES,
  DELIVERABLE_RAW_MAX_BYTES,
  type DeliverableBinaryStreamResult,
  type WorkFileResolveOptions,
} from '../types.ts';
import {
  DELIVERABLE_BINARY_STREAM_MAX_BYTES_BI,
  DELIVERABLE_RAW_MAX_BYTES_BI,
  MAX_DELIVERABLE_STAT_CACHE,
  captureStatFingerprint,
  deliverableRawHashCache,
  formatDeliverableStatStrongEtag,
  formatWeakSha256Etag,
  isCacheableRegularFileStat,
  isRacyStat,
  isSettledStatPair,
  lruGet,
  lruSet,
  matchesStatFingerprint,
  safeLstatBigInt,
  type RawMetadata,
} from './cache.ts';
import {
  buildEffectiveAllowRoots,
  isBinaryAsset,
  mapSafeDeliverableError,
  maskAsset,
  type DeliverableRawReadOptions,
  type DeliverableReadErr,
} from './common.ts';
import { buildOfflineDeliverableHtml, buildOfflineHtmlRawCacheKey } from './html-transform.ts';

export function getOrCacheRawSha256(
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

function rawCacheKey(realPath: string, opts: DeliverableRawReadOptions): string {
  return opts.offlineHtmlExport && inferFileFormat(realPath).format === 'html'
    ? buildOfflineHtmlRawCacheKey(realPath, opts) : realPath;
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
  if (checkSecretRelativePath(path.relative(parentRes.root, candidate))) {
    return { ok: false, status: 403, code: 'forbidden', error: 'Deliverable asset path is restricted' };
  }
  const res = openSafeDeliverableBinaryStream(candidate, [baseDir], relAsset, opts, {
    sizeError: `Deliverable asset exceeds maximum streaming size (${DELIVERABLE_BINARY_STREAM_MAX_BYTES} bytes)`,
    notRegularError: 'Invalid deliverable asset',
    notFoundError: 'Deliverable asset not found',
  });
  if (res.ok && !isWithinRoot(res.realPath, parentRes.root)) {
    try { fs.closeSync(res.fd); } catch { /* ignore */ }
    return { ok: false, status: 403, code: 'forbidden', error: 'Asset symlink escapes deliverable folder' };
  }
  if (res.ok && checkSecretRelativePath(path.relative(parentRes.root, res.realPath))) {
    try { fs.closeSync(res.fd); } catch { /* ignore */ }
    return { ok: false, status: 403, code: 'forbidden', error: 'Deliverable asset path is restricted' };
  }
  return res;
}
