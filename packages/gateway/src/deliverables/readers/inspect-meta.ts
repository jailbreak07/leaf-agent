import crypto from 'node:crypto';
import fs from 'node:fs';
import { inferFileFormat, resolveSafeWorkFilePath, verifyNoSymlinkPathUnderRoot } from '../paths.ts';
import { decodeFileText } from '../text.ts';
import { type DeliverableFileMeta, type WireFileFormat, type WorkFileResolveOptions } from '../types.ts';
import {
  DELIVERABLE_BINARY_STREAM_MAX_BYTES_BI,
  DELIVERABLE_RAW_MAX_BYTES_BI,
  MAX_DELIVERABLE_STAT_CACHE,
  SYNC_HASH_MAX_BYTES,
  captureStatFingerprint,
  deliverableMetaCache,
  formatStatFingerprintFromBigInt,
  isCacheableRegularFileStat,
  isRacyStat,
  isSettledStatPair,
  lruGet,
  lruSet,
  matchesStatFingerprint,
  safeLstatBigInt,
} from './cache.ts';
import { isStreamingDeliverableMime } from './common.ts';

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

export function inspectResolvedDeliverableMeta(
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
