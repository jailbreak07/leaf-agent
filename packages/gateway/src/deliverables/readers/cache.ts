import crypto from 'node:crypto';
import fs from 'node:fs';
import {
  DELIVERABLE_BINARY_STREAM_MAX_BYTES,
  DELIVERABLE_RAW_MAX_BYTES,
  type WireFileFormat,
} from '../types.ts';

export const MAX_DELIVERABLE_STAT_CACHE = 256;
export const MAX_HTML_PAGE_CACHE_TOTAL_BYTES = 32 * 1024 * 1024;
export const MAX_HTML_VARIANTS_PER_FILE = 4;
export const MAX_CACHED_HTML_PAGE_BYTES = 4 * 1024 * 1024;
export const SYNC_HASH_MAX_BYTES = 1_048_576;
export const DELIVERABLE_RAW_MAX_BYTES_BI = BigInt(DELIVERABLE_RAW_MAX_BYTES);
export const DELIVERABLE_BINARY_STREAM_MAX_BYTES_BI = BigInt(DELIVERABLE_BINARY_STREAM_MAX_BYTES);
const RACY_STAT_WINDOW_NS = 50_000_000n;

export const MAX_CACHED_FILE_VIEW_BYTES = 4 * 1024 * 1024;
const MAX_FILE_VIEW_CACHE_TOTAL_BYTES = 32 * 1024 * 1024;

export function formatDeliverableStatStrongEtag(st: fs.BigIntStats): string {
  const digest = crypto.createHash('sha256').update(`stat:${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`).digest('hex').slice(0, 32);
  return `"stat-${st.size.toString(16)}-${digest}"`;
}

export function formatDeliverableStatWeakEtag(st: fs.BigIntStats): string {
  return `W/${formatDeliverableStatStrongEtag(st)}`;
}

export interface StatFingerprint { dev: bigint; ino: bigint; size: bigint; mtimeNs: bigint; ctimeNs: bigint }

export interface DeliverableMetaCacheEntry { stat: StatFingerprint; format: WireFileFormat; mime: string; hash: string; title?: string }

export interface RawMetadata {
  sha256: string;
  etag: string;
  mime: string;
  // Post-redaction lengths. null means compression failed to shrink the body.
  lengths: { identity: number; br?: number | null; gzip?: number | null };
}

export interface DeliverableRawHashCacheEntry extends RawMetadata { stat: StatFingerprint }

export interface DeliverableHtmlPageCacheEntry { realPath: string; stat: StatFingerprint; buffer: Buffer | null; sha256: string; etag: string }

// Keep only immutable, already masked content. Version, origin, URL, aliases
// and other request-specific fields are assembled afresh for each response.
export interface DeliverableFileViewCacheEntry {
  stat: StatFingerprint;
  hash: string;
  text?: string;
  dataUrl?: string;
  bytes: number;
}

export const deliverableMetaCache = new Map<string, DeliverableMetaCacheEntry>();
export const deliverableRawHashCache = new Map<string, DeliverableRawHashCacheEntry>();
export const deliverableHtmlPageCache = new Map<string, DeliverableHtmlPageCacheEntry>();
export const deliverableFileViewCache = new Map<string, DeliverableFileViewCacheEntry>();

let htmlPageCacheTotalBytes = 0;
let deliverableFileViewCacheTotalBytes = 0;

export function deleteFileViewCacheEntry(key: string): void {
  const previous = deliverableFileViewCache.get(key);
  if (!previous) return;
  deliverableFileViewCache.delete(key);
  deliverableFileViewCacheTotalBytes -= previous.bytes;
}

export function cacheFileViewContent(key: string, stat: fs.BigIntStats, hash: string, text?: string, dataUrl?: string): void {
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

export const formatWeakSha256Etag = (sha256: string): string => `W/"sha256-${sha256}"`;

export const captureStatFingerprint = (st: fs.BigIntStats): StatFingerprint => ({
  dev: st.dev, ino: st.ino, size: st.size, mtimeNs: st.mtimeNs, ctimeNs: st.ctimeNs,
});

export const matchesStatFingerprint = (fp: StatFingerprint, st: fs.BigIntStats): boolean =>
  fp.dev === st.dev && fp.ino === st.ino && fp.size === st.size && fp.mtimeNs === st.mtimeNs && fp.ctimeNs === st.ctimeNs;

export const isRacyStat = (st: fs.BigIntStats): boolean =>
  BigInt(Date.now()) * 1_000_000n - (st.mtimeNs > st.ctimeNs ? st.mtimeNs : st.ctimeNs) < RACY_STAT_WINDOW_NS;

export const isCacheableRegularFileStat = (st: fs.BigIntStats, maxBytes = DELIVERABLE_RAW_MAX_BYTES_BI): boolean =>
  st.isFile() && !st.isSymbolicLink() && st.nlink === 1n && st.size <= maxBytes;

export const safeLstatBigInt = (filePath: string): fs.BigIntStats | null => {
  try { return fs.lstatSync(filePath, { bigint: true }); } catch { return null; }
};

export function isSettledStatPair(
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

export function formatStatFingerprintFromBigInt(realPath: string, stat: fs.BigIntStats | null): string | null {
  if (!stat || !isCacheableRegularFileStat(stat)) return 'missing';
  if (isRacyStat(stat)) return null;
  return `${realPath}\0${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

export function lruGet<V>(map: Map<string, V>, key: string): V | undefined {
  const value = map.get(key);
  if (value === undefined) return undefined;
  map.delete(key);
  map.set(key, value);
  return value;
}

export function lruSet<V>(map: Map<string, V>, key: string, value: V, maxEntries: number): void {
  if (map.has(key)) map.delete(key);
  while (map.size >= maxEntries) {
    const oldestKey = map.keys().next().value;
    if (oldestKey === undefined) break;
    map.delete(oldestKey);
  }
  map.set(key, value);
}

export function deleteHtmlPageCacheEntry(key: string): void {
  const prev = deliverableHtmlPageCache.get(key);
  if (!prev) return;
  deliverableHtmlPageCache.delete(key);
  if (prev.buffer) htmlPageCacheTotalBytes -= prev.buffer.byteLength;
}

export function setHtmlPageCacheEntry(key: string, entry: DeliverableHtmlPageCacheEntry): void {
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
