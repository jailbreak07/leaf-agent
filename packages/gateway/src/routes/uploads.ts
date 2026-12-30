import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import type http from 'node:http';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { setImmediate } from 'node:timers/promises';
import { Worker } from 'node:worker_threads';
import {
  MAX_MODEL_IMAGE_BASE64_BYTES, MAX_UPLOADED_IMAGE_BYTES, SCREEN_IMAGE_SUFFIX, isPortableAttachmentName,
  isSafeLegacyAttachmentName, matchesIfNoneMatch, needsUploadNormalization, normalizeUploadImage,
  parseAttachmentDownloadUrl, renderScreenImage, sniffImageMagicMime,
} from '../../../platform/src/index.ts';
import { parseNonNegativeIntEnv, parsePositiveIntEnv, resolveClientIp, sendError, sendJson } from '../auth.ts';
import { formatDeliverableStatWeakEtag } from '../deliverables/readers.ts';
import type { GatewayRoStore } from '../ro-store.ts';
import { parseDeliverableByteRange } from './deliverables.ts';
import {
  assertOriginCsrfHeaders,
  buildContentDisposition,
  checkAuth,
  safeDecodeURIComponent,
  sanitizeContentDispositionFilename,
  type RouteRequest,
} from './context.ts';
import {
  lstatIfPresent, openUpload, readBoundedRegularFileNoFollow, readImageHeader, streamUpload, uploadError,
  verifyUploadHash, writeUploadPart, type OpenUpload, type ReadFailure,
} from './upload-io.ts';
import { DEFAULT_ACTIVE_GRACE_MS, withUploadQuota } from './upload-quota.ts';

export { atomicWriteFile } from '../atomic-write-sync.ts';
export { getUploadsUsedBytes } from './upload-quota.ts';

export const DEFAULT_UPLOAD_RATE_LIMIT_MAX = 60;
export const DEFAULT_UPLOAD_RATE_LIMIT_WINDOW_MS = 60_000;
export const DEFAULT_UPLOAD_QUOTA_BYTES = 1024 * 1024 * 1024; // 1 GiB
export const DEFAULT_UPLOAD_MAX_CONCURRENCY = 8;
export const DEFAULT_UPLOAD_MAX_INFLIGHT_BYTES = 128 * 1024 * 1024; // 128 MiB global in-flight heap budget
export const DEFAULT_UPLOAD_STREAM_IDLE_TIMEOUT_MS = 20_000;
export const DEFAULT_ATTACHMENT_TTL_MS = 30 * 86_400_000; // 30 days for unreferenced orphan attachments
export const DEFAULT_ATTACHMENT_GC_INTERVAL_MS = 30 * 60_000; // 30 minutes periodic sweep throttle
const DEFAULT_ATTACHMENT_GC_MAX_ORPHAN_CHECKS = 64;
const MAX_ATTACHMENT_GC_TRACKED_DIRS = 64;
const MAX_UPLOAD_RATE_LIMIT_KEYS = 4096;
const uploadHitsByStore = new WeakMap<GatewayRoStore, Map<string, number[]>>();
const lastAttachmentsGcAtByDir = new Map<string, number>();
const inFlightAttachmentsGcDirs = new Set<string>();

export interface ReclaimAttachmentsOptions {
  /**
   * Optional fail-closed reference verifier for non-temporary regular attachment files past `ttlMs`.
   * Return `true` if the file is still referenced by any issue, inbox row, message, or deliverable.
   * When omitted (or if the verifier throws), regular attachment files are strictly preserved and
   * only abandoned temporary staging files (`*.tmp`, `.tmp-*`, `*.part`) past `activeGraceMs` are reclaimed.
   */
  readonly isReferenced?: (fileName: string) => boolean | Promise<boolean>;
  readonly nowMs?: number;
  readonly activeGraceMs?: number;
  readonly ttlMs?: number;
  readonly maxOrphanChecks?: number;
}

export interface ReclaimAttachmentsResult {
  readonly scanned: number;
  readonly removedTempCount: number;
  readonly removedOrphanCount: number;
  readonly freedBytes: number;
  readonly skippedReferencedCount: number;
  readonly skippedWithoutVerifier: boolean;
}

function isAttachmentTempStagingName(base: string): boolean {
  return base.endsWith('.tmp') || base.endsWith('.part') || /^\.tmp[-._]/i.test(base);
}

/**
 * Safe periodic cleanup for `attachments/`:
 * 1. Reclaims abandoned temporary staging files (`*.tmp`, `.tmp-*`, `*.part`) past `activeGraceMs` (default 10m).
 * 2. Reclaims expired regular attachment files past `ttlMs` (default 30d) ONLY when an authoritative
 *    `isReferenced` verifier confirms zero references (fail-closed when omitted or throwing; never
 *    follows symlinks or deletes hard-linked `nlink > 1` files).
 */
export async function reclaimAttachmentsDir(
  attachmentsDir: string,
  opts: ReclaimAttachmentsOptions = {},
): Promise<ReclaimAttachmentsResult> {
  const nowMs = opts.nowMs ?? Date.now();
  const activeGraceMs = Math.max(0, opts.activeGraceMs ?? DEFAULT_ACTIVE_GRACE_MS);
  const ttlMs = Math.max(activeGraceMs, opts.ttlMs ?? DEFAULT_ATTACHMENT_TTL_MS);
  const maxOrphanChecks = Math.max(1, Math.trunc(opts.maxOrphanChecks ?? DEFAULT_ATTACHMENT_GC_MAX_ORPHAN_CHECKS));
  const activeCutoff = nowMs - activeGraceMs;
  const ttlCutoff = nowMs - ttlMs;
  let verifierUnavailable = typeof opts.isReferenced !== 'function';

  let entries: import('node:fs').Dirent[];
  try {
    const dirStat = await fsp.lstat(attachmentsDir);
    if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) {
      return {
        scanned: 0,
        removedTempCount: 0,
        removedOrphanCount: 0,
        freedBytes: 0,
        skippedReferencedCount: 0,
        skippedWithoutVerifier: verifierUnavailable,
      };
    }
    entries = await fsp.readdir(attachmentsDir, { withFileTypes: true });
  } catch {
    return {
      scanned: 0,
      removedTempCount: 0,
      removedOrphanCount: 0,
      freedBytes: 0,
      skippedReferencedCount: 0,
      skippedWithoutVerifier: verifierUnavailable,
    };
  }

  let scanned = 0;
  let removedTempCount = 0;
  let removedOrphanCount = 0;
  let freedBytes = 0;
  let skippedReferencedCount = 0;
  let orphanChecks = 0;

  for (const entry of entries) {
    if (entry.isSymbolicLink() || !entry.isFile()) continue;
    scanned += 1;
    const base = entry.name;
    const isTemp = isAttachmentTempStagingName(base);
    if (!isTemp && !isSafeLegacyAttachmentName(base)) continue;

    const fullPath = path.join(attachmentsDir, base);
    let stat: import('node:fs').Stats;
    try {
      stat = await fsp.lstat(fullPath);
    } catch {
      continue;
    }
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) continue;

    const lastActivityMs = Math.max(stat.mtimeMs, stat.atimeMs);
    if (isTemp) {
      if (activeGraceMs > 0 && lastActivityMs >= activeCutoff) continue;
      try {
        const fresh = await fsp.lstat(fullPath);
        if (
          !fresh.isFile() ||
          fresh.isSymbolicLink() ||
          fresh.nlink !== 1 ||
          fresh.dev !== stat.dev ||
          fresh.ino !== stat.ino ||
          fresh.ctimeMs !== stat.ctimeMs ||
          (activeGraceMs > 0 && Math.max(fresh.mtimeMs, fresh.atimeMs) >= activeCutoff)
        ) {
          continue;
        }
        await fsp.unlink(fullPath);
        removedTempCount += 1;
        freedBytes += stat.size;
      } catch {
        // ignore concurrent unlink or modification
      }
      continue;
    }

    if (lastActivityMs >= ttlCutoff) continue;
    if (verifierUnavailable || !opts.isReferenced) continue;
    if (orphanChecks >= maxOrphanChecks) continue;
    orphanChecks += 1;

    await setImmediate();
    let referenced = true;
    try {
      referenced = Boolean(await opts.isReferenced(base));
    } catch {
      // Fail closed on any verifier error: never delete active attachments.
      verifierUnavailable = true;
      continue;
    }
    if (referenced) {
      skippedReferencedCount += 1;
      continue;
    }

    try {
      const fresh = await fsp.lstat(fullPath);
      if (
        !fresh.isFile() ||
        fresh.isSymbolicLink() ||
        fresh.nlink !== 1 ||
        fresh.dev !== stat.dev ||
        fresh.ino !== stat.ino ||
        fresh.ctimeMs !== stat.ctimeMs ||
        Math.max(fresh.mtimeMs, fresh.atimeMs) >= ttlCutoff
      ) {
        continue;
      }
      await fsp.unlink(fullPath);
      removedOrphanCount += 1;
      freedBytes += stat.size;
    } catch {
      // ignore concurrent unlink or modification
    }
  }

  return {
    scanned,
    removedTempCount,
    removedOrphanCount,
    freedBytes,
    skippedReferencedCount,
    skippedWithoutVerifier: verifierUnavailable,
  };
}

export function scheduleAttachmentsCleanupIfDue(
  attachmentsDir: string | undefined,
  env?: NodeJS.ProcessEnv,
  nowMs = Date.now(),
  opts?: Pick<ReclaimAttachmentsOptions, 'isReferenced'>,
): boolean {
  if (!attachmentsDir) return false;
  const resolved = path.resolve(attachmentsDir);
  if (inFlightAttachmentsGcDirs.has(resolved)) return false;
  const intervalMs = parsePositiveIntEnv(env, 'LEAF_ATTACHMENT_GC_INTERVAL_MS', DEFAULT_ATTACHMENT_GC_INTERVAL_MS);
  const lastAt = lastAttachmentsGcAtByDir.get(resolved) ?? 0;
  if (lastAt > 0 && nowMs - lastAt < intervalMs) return false;

  if (lastAttachmentsGcAtByDir.size >= MAX_ATTACHMENT_GC_TRACKED_DIRS && !lastAttachmentsGcAtByDir.has(resolved)) {
    const oldest = lastAttachmentsGcAtByDir.keys().next().value;
    if (oldest !== undefined) lastAttachmentsGcAtByDir.delete(oldest);
  }
  lastAttachmentsGcAtByDir.set(resolved, nowMs);
  inFlightAttachmentsGcDirs.add(resolved);

  const ttlMs = parsePositiveIntEnv(env, 'LEAF_ATTACHMENT_TTL_MS', DEFAULT_ATTACHMENT_TTL_MS);
  const activeGraceMs = parseNonNegativeIntEnv(env, 'LEAF_UPLOAD_ACTIVE_GRACE_MS', DEFAULT_ACTIVE_GRACE_MS);
  void reclaimAttachmentsDir(resolved, {
    isReferenced: opts?.isReferenced,
    nowMs,
    ttlMs,
    activeGraceMs,
  })
    .catch(() => {})
    .finally(() => {
      inFlightAttachmentsGcDirs.delete(resolved);
    });
  return true;
}

export function resetAttachmentsCleanupCooldownForTests(): void {
  lastAttachmentsGcAtByDir.clear();
  inFlightAttachmentsGcDirs.clear();
}

let activeUploadCount = 0;
let activeUploadInflightBytes = 0;

interface UploadConcurrencyLease {
  tryReserveBytes(deltaBytes: number): boolean;
  release(): void;
}

function tryAcquireUploadLease(
  maxConcurrency: number,
  maxInflightBytes: number,
  initialDeclaredBytes = 0,
): UploadConcurrencyLease | null {
  if (activeUploadCount >= maxConcurrency) return null;
  if (
    initialDeclaredBytes > 0 &&
    activeUploadCount > 0 &&
    activeUploadInflightBytes + initialDeclaredBytes > maxInflightBytes
  ) {
    return null;
  }
  activeUploadCount += 1;
  let reservedBytes = 0;
  let released = false;
  return {
    tryReserveBytes(deltaBytes: number): boolean {
      if (released || deltaBytes <= 0) return !released;
      if (activeUploadCount > 1 && activeUploadInflightBytes + deltaBytes > maxInflightBytes) {
        return false;
      }
      reservedBytes += deltaBytes;
      activeUploadInflightBytes += deltaBytes;
      return true;
    },
    release(): void {
      if (released) return;
      released = true;
      activeUploadCount = Math.max(0, activeUploadCount - 1);
      activeUploadInflightBytes = Math.max(0, activeUploadInflightBytes - reservedBytes);
      reservedBytes = 0;
    },
  };
}

function checkAndRecordUploadRateLimit(
  store: GatewayRoStore,
  clientIp: string,
  env: NodeJS.ProcessEnv | undefined,
  nowMs = Date.now(),
): { allowed: true } | { allowed: false; retryAfterSec: number } {
  const maxUploads = parsePositiveIntEnv(env, 'LEAF_UPLOAD_RATE_LIMIT_MAX', DEFAULT_UPLOAD_RATE_LIMIT_MAX);
  const windowMs = parsePositiveIntEnv(env, 'LEAF_UPLOAD_RATE_LIMIT_WINDOW_MS', DEFAULT_UPLOAD_RATE_LIMIT_WINDOW_MS);
  let map = uploadHitsByStore.get(store);
  if (!map) {
    map = new Map();
    uploadHitsByStore.set(store, map);
  }
  const cutoff = nowMs - windowMs;
  const active = (map.get(clientIp) ?? []).filter((ts) => ts > cutoff);
  if (active.length >= maxUploads) {
    map.set(clientIp, active);
    const oldest = active[0]!;
    return { allowed: false, retryAfterSec: Math.max(1, Math.ceil((oldest + windowMs - nowMs) / 1000)) };
  }
  active.push(nowMs);
  map.delete(clientIp);
  if (map.size >= MAX_UPLOAD_RATE_LIMIT_KEYS) {
    const oldestKey = map.keys().next().value;
    if (oldestKey !== undefined) map.delete(oldestKey);
  }
  map.set(clientIp, active);
  return { allowed: true };
}

const SAFE_FILE_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;
const SAFE_IMAGE_BLOB_RE = /^[a-f0-9]{64}$/i;
const MAX_ATTACHMENT_IMAGE_BYTES = 15 * 1024 * 1024;
const MAX_ATTACHMENT_FILE_BYTES = 30 * 1024 * 1024;
const MAX_UPLOAD_META_BYTES = 16 * 1024;
const BMP_DIB_HEADER_SIZES = new Set([12, 16, 40, 52, 56, 64, 108, 124]);
const VALID_MIME_RE = /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/;
// Safe non-executable source, config, style, and patch text extensions.
// Active web/shell/executable extensions (.html/.svg/.js/.sh/.bash/.zsh/.php/.exe/etc.) remain .bin.
const SOURCE_TEXT_EXTS = new Set([
  '.ts', '.tsx', '.mts', '.cts', '.jsx', '.mjs', '.cjs',
  '.py', '.rs', '.go', '.java', '.kt', '.kts', '.rb', '.swift', '.cs', '.scala', '.dart', '.lua', '.r', '.zig',
  '.c', '.cc', '.cpp', '.cxx', '.h', '.hh', '.hpp', '.hxx', '.m', '.mm',
  '.css', '.scss', '.sass', '.less', '.vue', '.svelte',
  '.sql', '.graphql', '.gql', '.proto', '.prisma',
  '.yaml', '.yml', '.toml', '.ini', '.cfg', '.conf', '.properties', '.xml', '.jsonc', '.json5', '.jsonl', '.ndjson',
  '.patch', '.diff', '.log', '.mdx', '.rst', '.tex', '.tf', '.hcl', '.cmake', '.gradle', '.mk', '.example',
]);
const ZIP_OFFICE_EXTS = new Set(['.xlsx', '.docx', '.pptx', '.ods', '.odt', '.odp']);
const OFFICE_DOC_EXTS = new Set([...ZIP_OFFICE_EXTS, '.xls', '.doc', '.ppt', '.rtf', '.tsv']);
const MEDIA_DISK_EXTS = new Set(['.mp4', '.webm', '.mov', '.m4a', '.mp3', '.wav']);
const SAFE_DISK_EXTS = new Set([
  ...SOURCE_TEXT_EXTS,
  ...OFFICE_DOC_EXTS,
  ...MEDIA_DISK_EXTS,
  '.png', '.jpg', '.webp', '.gif', '.bmp', '.avif', '.pdf', '.txt', '.md', '.csv', '.json', '.zip',
]);
const MIME_TO_EXT: Readonly<Record<string, string>> = {
  'image/png': '.png', 'image/jpeg': '.jpg', 'image/jpg': '.jpg', 'image/webp': '.webp',
  'image/gif': '.gif', 'image/bmp': '.bmp', 'image/avif': '.avif', 'application/pdf': '.pdf',
  'text/plain': '.txt', 'text/markdown': '.md', 'text/csv': '.csv', 'text/tab-separated-values': '.tsv',
  'application/json': '.json', 'application/zip': '.zip',
  'video/mp4': '.mp4', 'video/webm': '.webm', 'video/quicktime': '.mov',
  'audio/mp4': '.m4a', 'audio/x-m4a': '.m4a', 'audio/mpeg': '.mp3', 'audio/mp3': '.mp3',
  'audio/wav': '.wav', 'audio/x-wav': '.wav', 'audio/wave': '.wav',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': '.xlsx',
  'application/vnd.ms-excel': '.xls',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx',
  'application/msword': '.doc',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': '.pptx',
  'application/vnd.ms-powerpoint': '.ppt',
  'application/vnd.oasis.opendocument.spreadsheet': '.ods',
  'application/vnd.oasis.opendocument.text': '.odt',
  'application/vnd.oasis.opendocument.presentation': '.odp',
  'application/rtf': '.rtf',
  'text/rtf': '.rtf',
};
const ZIP_CONTAINER_MIMES = new Set(['application/zip', 'application/x-zip-compressed']);
const GENERIC_BINARY_MIMES = new Set(['application/octet-stream', 'binary/octet-stream']);
const MEDIA_MAGIC_MIMES = new Set([
  'video/mp4', 'video/webm', 'video/quicktime',
  'audio/mp4', 'audio/x-m4a', 'audio/mpeg', 'audio/mp3', 'audio/wav', 'audio/x-wav', 'audio/wave',
]);
const ISO_BMFF_MP4_BRANDS = new Set([
  'isom', 'iso2', 'iso3', 'iso4', 'iso5', 'iso6', 'mp41', 'mp42', 'avc1', 'hvc1', 'hev1',
  'M4V ', 'f4v ', 'mmp4', 'msnv', 'dash', 'cmfc', '3gp4', '3gp5', '3gp6',
]);
const UPLOAD_MEDIA_INLINE_CSP =
  "sandbox; default-src 'none'; media-src 'self' blob:; img-src 'self' data:; style-src 'unsafe-inline'";
const UPLOAD_PDF_INLINE_CSP =
  "default-src 'none'; base-uri 'none'; form-action 'none'; object-src 'self'; frame-ancestors 'self'";
const MAGIC_REQUIRED_MIMES = new Set(['application/pdf', ...MEDIA_MAGIC_MIMES]);
const SAFE_INLINE_MIMES = new Set([
  'image/png', 'image/jpeg', 'image/jpg', 'image/webp', 'image/gif', 'image/bmp', 'image/avif',
  'application/pdf', 'text/plain',
  ...MEDIA_MAGIC_MIMES,
]);

interface StoredUploadMeta {
  id: string;
  name: string;
  mime: string;
  ext?: string;
  size: number;
  createdAt: number;
}

export function sniffAttachmentImageMime(buf: Buffer): string | null {
  // File uploads and existing attachments also support browser-only previews.
  const modelMime = sniffImageMagicMime(buf);
  if (modelMime) return modelMime;
  if (buf.length >= 12 && buf.subarray(4, 8).toString('ascii') === 'ftyp') {
    const major = buf.subarray(8, 12).toString('ascii');
    if (major === 'avif' || major === 'avis') return 'image/avif';
    const boxSize = Math.min(buf.readUInt32BE(0) || 32, buf.length, 64);
    for (let off = 16; off + 4 <= boxSize; off += 4) {
      const brand = buf.subarray(off, off + 4).toString('ascii');
      if (brand === 'avif' || brand === 'avis') return 'image/avif';
    }
  }
  if (buf.length >= 26 && buf[0] === 0x42 && buf[1] === 0x4d) {
    const fileSize = buf.readUInt32LE(2);
    const reserved1 = buf.readUInt16LE(6);
    const reserved2 = buf.readUInt16LE(8);
    const pixelOffset = buf.readUInt32LE(10);
    const dibHeaderSize = buf.readUInt32LE(14);
    const minDataOffset = 14 + dibHeaderSize;
    if (
      reserved1 === 0 &&
      reserved2 === 0 &&
      BMP_DIB_HEADER_SIZES.has(dibHeaderSize) &&
      fileSize >= minDataOffset &&
      pixelOffset >= minDataOffset &&
      pixelOffset <= fileSize
    ) {
      return 'image/bmp';
    }
  }
  return null;
}

export function sniffUploadMagicMime(buf: Buffer): string | null {
  const imageMime = sniffAttachmentImageMime(buf);
  if (imageMime) return imageMime;
  if (buf.length >= 4 && buf.subarray(0, 4).toString('ascii') === '%PDF') return 'application/pdf';
  if (buf.length >= 4 && buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) return 'video/webm';
  if (buf.length >= 12 && buf.subarray(4, 8).toString('ascii') === 'ftyp') {
    const major = buf.subarray(8, 12).toString('ascii');
    if (major === 'qt  ') return 'video/quicktime';
    if (major === 'M4A ' || major === 'M4B ') return 'audio/mp4';
    const boxSize = Math.min(buf.readUInt32BE(0) || 32, buf.length, 64);
    let hasQt = false;
    let hasM4a = false;
    let hasMp4 = ISO_BMFF_MP4_BRANDS.has(major);
    for (let off = 16; off + 4 <= boxSize; off += 4) {
      const brand = buf.subarray(off, off + 4).toString('ascii');
      if (brand === 'qt  ') hasQt = true;
      else if (brand === 'M4A ' || brand === 'M4B ') hasM4a = true;
      else if (ISO_BMFF_MP4_BRANDS.has(brand)) hasMp4 = true;
    }
    if (hasM4a) return 'audio/mp4';
    if (hasQt && !hasMp4) return 'video/quicktime';
    if (hasMp4) return 'video/mp4';
  }
  if (buf.length >= 8) {
    const atom = buf.subarray(4, 8).toString('ascii');
    if ((atom === 'moov' || atom === 'wide') && buf.readUInt32BE(0) >= 8) return 'video/quicktime';
  }
  if (buf.length >= 12 && buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WAVE') {
    return 'audio/wav';
  }
  if (
    (buf.length >= 3 && buf[0] === 0x49 && buf[1] === 0x44 && buf[2] === 0x33) ||
    (buf.length >= 2 && buf[0] === 0xff && (buf[1]! & 0xe0) === 0xe0 && (buf[1]! & 0x18) !== 0x08 && (buf[1]! & 0x06) !== 0x00)
  ) {
    return 'audio/mpeg';
  }
  return null;
}

export function resolveUploadExtension(mime: string, fileName: string | undefined, buf: Buffer, imageOnly = false): string {
  const magic = sniffUploadMagicMime(buf);
  const mimeKey = mime.split(';')[0]?.trim().toLowerCase() ?? '';
  const rawExt = fileName ? path.extname(fileName).toLowerCase() : '';
  if (!imageOnly && magic === 'video/mp4') {
    if (mimeKey === 'audio/mp4' || mimeKey === 'audio/x-m4a' || rawExt === '.m4a') return '.m4a';
    if (mimeKey === 'video/quicktime' && rawExt === '.mov') return '.mov';
  }
  if (magic && (!imageOnly || magic.startsWith('image/')) && Object.hasOwn(MIME_TO_EXT, magic)) return MIME_TO_EXT[magic]!;
  if (!imageOnly && !magic && (MEDIA_MAGIC_MIMES.has(mimeKey) || MEDIA_DISK_EXTS.has(rawExt))) return '.bin';
  if (!imageOnly && mimeKey === 'text/plain' && SOURCE_TEXT_EXTS.has(rawExt)) return rawExt;
  if (!imageOnly && ZIP_CONTAINER_MIMES.has(mimeKey) && ZIP_OFFICE_EXTS.has(rawExt)) return rawExt;
  if (Object.hasOwn(MIME_TO_EXT, mimeKey)) return MIME_TO_EXT[mimeKey]!;
  const normExt = rawExt === '.jpeg' ? '.jpg' : rawExt;
  return SAFE_DISK_EXTS.has(normExt) ? normExt : '.bin';
}

function normalizeMime(raw: unknown, fallback: string): string {
  if (typeof raw !== 'string') return fallback;
  const base = raw.split(';')[0]?.trim().toLowerCase() ?? '';
  return base && VALID_MIME_RE.test(base) ? base : fallback;
}

// Bound the number of large request bodies retained for optional encoding.
// Allow a short bounded wait so small multi-image paste bursts still persist
// `.screen-v2.webp` deterministically without stalling sustained floods.
const MAX_PENDING_UPLOAD_SCREENS = 4;
const UPLOAD_SCREEN_SLOT_WAIT_MS = 2_500;
let pendingScreens = 0;
const pendingScreenWaiters: Array<() => void> = [];

async function acquireUploadScreenSlot(maxWaitMs = UPLOAD_SCREEN_SLOT_WAIT_MS): Promise<boolean> {
  if (pendingScreens < MAX_PENDING_UPLOAD_SCREENS) {
    pendingScreens++;
    return true;
  }
  if (maxWaitMs <= 0) return false;
  return await new Promise<boolean>((resolve) => {
    let settled = false;
    const onSlot = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      pendingScreens++;
      resolve(true);
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      const idx = pendingScreenWaiters.indexOf(onSlot);
      if (idx >= 0) pendingScreenWaiters.splice(idx, 1);
      resolve(false);
    }, maxWaitMs);
    timer.unref?.();
    pendingScreenWaiters.push(onSlot);
  });
}

function releaseUploadScreenSlot(): void {
  pendingScreens = Math.max(0, pendingScreens - 1);
  if (pendingScreens < MAX_PENDING_UPLOAD_SCREENS) {
    const next = pendingScreenWaiters.shift();
    if (next) next();
  }
}

// Only decoders need contiguous bytes. Yield while assembling large images
// and share the storage with the worker instead of cloning it again.
async function imageBuffer(chunks: Buffer[], size: number): Promise<Buffer> {
  const data = Buffer.from(new SharedArrayBuffer(size));
  let offset = 0;
  let lastYield = 0;
  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i]!;
    chunk.copy(data, offset);
    chunks[i] = data.subarray(offset, offset + chunk.length);
    offset += chunk.length;
    if (offset - lastYield >= 512 * 1024) {
      await setImmediate();
      lastYield = offset;
    }
  }
  return data;
}

async function uploadScreen(data: Buffer, mime: string, id: string): Promise<Buffer | undefined> {
  if (mime !== 'image/png' && mime !== 'image/jpeg' && mime !== 'image/webp') return;
  if (!await acquireUploadScreenSlot()) return;
  try {
    const rendered = await renderScreenImage(data, mime, 'screen-v2', id);
    if (rendered?.mimeType === 'image/webp') return Buffer.from(rendered.data, 'base64');
  } finally {
    releaseUploadScreenSlot();
  }
}

const EXTREME_ASPECT_RATIO = 3;
const TALL_MAX_SHORT_EDGE = 1280;
const TALL_MAX_LONG_EDGE = 16_383; // WebP maximum single-axis dimension
const TALL_MAX_PIXELS = 16_000_000;
const TALL_MAX_WEBP_BYTES = 2 * 1024 * 1024; // Well within 3.75 MiB (5 MB base64) model budget

function skipGifSubBlocks(buf: Buffer, pos: number): number {
  let cursor = pos;
  while (cursor < buf.length) {
    const blockLen = buf[cursor++]!;
    if (blockLen === 0) return cursor;
    cursor += blockLen;
    if (cursor > buf.length) return -1;
  }
  return -1;
}

export function isValidMultiFrameGif(buf: Buffer): boolean {
  if (buf.length < 24) return false;
  const sig = buf.subarray(0, 6).toString('ascii');
  if (sig !== 'GIF87a' && sig !== 'GIF89a') return false;
  const width = buf.readUInt16LE(6);
  const height = buf.readUInt16LE(8);
  if (!width || !height || width > 32_768 || height > 32_768) return false;
  const packed = buf[10]!;
  let pos = 13;
  if ((packed & 0x80) !== 0) {
    pos += 3 * (1 << ((packed & 0x07) + 1));
    if (pos >= buf.length) return false;
  }
  let frames = 0;
  while (pos < buf.length) {
    const introducer = buf[pos++]!;
    if (introducer === 0x3b) return frames >= 2;
    if (introducer === 0x21) {
      if (pos >= buf.length) return false;
      pos += 1; // extension label
      pos = skipGifSubBlocks(buf, pos);
      if (pos < 0) return false;
      continue;
    }
    if (introducer === 0x2c) {
      if (pos + 9 > buf.length) return false;
      const imgW = buf.readUInt16LE(pos + 4);
      const imgH = buf.readUInt16LE(pos + 6);
      const imgPacked = buf[pos + 8]!;
      pos += 9;
      if ((imgPacked & 0x80) !== 0) {
        pos += 3 * (1 << ((imgPacked & 0x07) + 1));
        if (pos > buf.length) return false;
      }
      if (pos >= buf.length) return false;
      pos += 1; // LZW minimum code size
      pos = skipGifSubBlocks(buf, pos);
      if (pos < 0) return false;
      if (imgW > 0 && imgH > 0) frames += 1;
      continue;
    }
    return false;
  }
  return false;
}

function hasRotatedExifOrientation(raw: Buffer): boolean {
  const tiff = raw.length >= 14 && raw.toString('ascii', 0, 6) === 'Exif\0\0' ? raw.subarray(6) : raw;
  if (tiff.length < 8) return true;
  const b0 = tiff[0];
  const b1 = tiff[1];
  let le: boolean;
  if (b0 === 0x49 && b1 === 0x49) le = true;
  else if (b0 === 0x4d && b1 === 0x4d) le = false;
  else return true;
  const u16 = (off: number) => (le ? tiff.readUInt16LE(off) : tiff.readUInt16BE(off));
  const u32 = (off: number) => (le ? tiff.readUInt32LE(off) : tiff.readUInt32BE(off));
  if (u16(2) !== 0x002a) return true;
  const ifdOffset = u32(4);
  if (ifdOffset < 8 || ifdOffset + 2 > tiff.length) return true;
  const entryCount = u16(ifdOffset);
  if (ifdOffset + 2 + entryCount * 12 > tiff.length) return true;
  for (let i = 0; i < entryCount; i += 1) {
    const entryOffset = ifdOffset + 2 + i * 12;
    if (u16(entryOffset) !== 0x0112) continue;
    const type = u16(entryOffset + 2);
    const count = u32(entryOffset + 4);
    if (type !== 3 || count !== 1) return true;
    const orientation = u16(entryOffset + 8);
    return orientation !== 0 && orientation !== 1;
  }
  return false;
}

interface InspectedImageDimensions {
  width: number;
  height: number;
  format: string;
  rotated: boolean;
}

function inspectUploadImageDimensions(bytes: Buffer, mime: string | null): InspectedImageDimensions | null {
  if (mime === 'image/png') {
    if (bytes.length < 33) return null;
    const ihdrLen = bytes.readUInt32BE(8);
    if (ihdrLen < 13 || bytes.toString('ascii', 12, 16) !== 'IHDR' || 8 + 12 + ihdrLen > bytes.length) return null;
    const width = bytes.readUInt32BE(16);
    const height = bytes.readUInt32BE(20);
    let rotated = false;
    let offset = 8 + 12 + ihdrLen;
    while (offset + 12 <= bytes.length) {
      const chunkLen = bytes.readUInt32BE(offset);
      const chunkType = bytes.toString('ascii', offset + 4, offset + 8);
      const dataStart = offset + 8;
      const dataEnd = dataStart + chunkLen;
      const nextOffset = dataEnd + 4;
      if (nextOffset > bytes.length) return null;
      if (chunkType === 'acTL') return null; // Leave animated PNG alone
      if (chunkType === 'eXIf' && hasRotatedExifOrientation(bytes.subarray(dataStart, dataEnd))) rotated = true;
      if (chunkType === 'IEND') return width > 0 && height > 0 ? { width, height, format: 'PNG', rotated } : null;
      offset = nextOffset;
    }
    return null;
  }
  if (mime === 'image/jpeg') {
    let dims: [number, number] | null = null;
    let rotated = false;
    for (let i = 2; i + 1 < bytes.length && bytes[i] === 0xff;) {
      const marker = bytes[i + 1]!;
      if (marker === 0xff) { i += 1; continue; }
      if (marker === 0x00) return null;
      if (marker === 0xda || marker === 0xd9) {
        return dims && dims[0] > 0 && dims[1] > 0
          ? { width: dims[0], height: dims[1], format: 'JPEG', rotated }
          : null;
      }
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) { i += 2; continue; }
      if (i + 4 > bytes.length) return null;
      const segSize = bytes.readUInt16BE(i + 2);
      if (segSize < 2 || i + 2 + segSize > bytes.length) return null;
      if (marker === 0xe1 && segSize >= 6 && bytes.toString('ascii', i + 4, i + 8) === 'Exif') {
        if (segSize < 8 || bytes[i + 8] !== 0 || bytes[i + 9] !== 0 ||
            hasRotatedExifOrientation(bytes.subarray(i + 10, i + 2 + segSize))) {
          rotated = true;
        }
      } else if (!dims && (marker === 0xc0 || marker === 0xc1 || marker === 0xc2)) {
        if (segSize < 7) return null;
        dims = [bytes.readUInt16BE(i + 7), bytes.readUInt16BE(i + 5)];
      }
      i += 2 + segSize;
    }
    return null;
  }
  if (mime === 'image/webp') {
    if (bytes.length < 24) return null;
    const riffEnd = 8 + bytes.readUInt32LE(4);
    if (riffEnd < 20 || riffEnd > bytes.length) return null;
    const chunkType = bytes.toString('ascii', 12, 16);
    const chunkSize = bytes.readUInt32LE(16);
    const chunkEnd = 20 + chunkSize;
    if (chunkEnd > riffEnd) return null;
    if (chunkType === 'VP8 ') {
      if (chunkSize < 10 || chunkEnd < 30 || (bytes[20]! & 0x01) !== 0) return null;
      if (bytes[23] !== 0x9d || bytes[24] !== 0x01 || bytes[25] !== 0x2a) return null;
      const width = bytes.readUInt16LE(26) & 0x3fff;
      const height = bytes.readUInt16LE(28) & 0x3fff;
      return width > 0 && height > 0 ? { width, height, format: 'WEBP', rotated: false } : null;
    }
    if (chunkType === 'VP8L') {
      if (chunkSize < 5 || chunkEnd < 25 || bytes[20] !== 0x2f) return null;
      const bits = bytes.readUInt32LE(21);
      return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1, format: 'WEBP', rotated: false };
    }
    if (chunkType === 'VP8X') {
      if (chunkSize < 10 || chunkEnd < 30) return null;
      const flags = bytes[20]!;
      if ((flags & 0x02) !== 0) return null; // Leave animated WebP alone
      const width = (bytes[24]! | (bytes[25]! << 8) | (bytes[26]! << 16)) + 1;
      const height = (bytes[27]! | (bytes[28]! << 8) | (bytes[29]! << 16)) + 1;
      let rotated = false;
      let offset = chunkEnd + (chunkSize & 1);
      while (offset + 8 <= riffEnd) {
        const subType = bytes.toString('ascii', offset, offset + 4);
        const subLen = bytes.readUInt32LE(offset + 4);
        const subEnd = offset + 8 + subLen;
        if (subEnd > riffEnd) return null;
        if (subType === 'ANIM' || subType === 'ANMF') return null;
        if (subType === 'EXIF' && hasRotatedExifOrientation(bytes.subarray(offset + 8, subEnd))) rotated = true;
        offset = subEnd + (subLen & 1);
      }
      return { width, height, format: 'WEBP', rotated };
    }
    return null;
  }
  if (!mime && sniffAttachmentImageMime(bytes) === 'image/bmp' && bytes.length >= 26) {
    const dibHeaderSize = bytes.readUInt32LE(14);
    if (dibHeaderSize >= 40) {
      const width = bytes.readInt32LE(18);
      const height = Math.abs(bytes.readInt32LE(22));
      if (width > 0 && height > 0) return { width, height, format: 'BMP', rotated: false };
    }
  }
  return null;
}

const EXTREME_ASPECT_WEBP_WORKER_SOURCE = `
import { parentPort, workerData } from 'node:worker_threads';
import { readFileSync } from 'node:fs';
try {
  const { ImageMagick, initializeImageMagick, MagickFormat, MagickImageInfo, MagickReadSettings, ResourceLimits } =
    await import(workerData.magickModuleUrl);
  await initializeImageMagick(readFileSync(new URL(workerData.wasmUrl)));
  ResourceLimits.disk = 0n;
  ResourceLimits.memory = 512n * 1024n * 1024n;
  ResourceLimits.width = ResourceLimits.height = 32768n;
  const { bytes, format, maxShortEdge, maxLongEdge, maxPixels, maxBytes } = workerData;
  const input = new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const settings = new MagickReadSettings({ format, frameIndex: 0, frameCount: 1 });
  const info = new MagickImageInfo();
  info.read(input, settings);
  if (!info.width || !info.height || info.width * info.height > 50_000_000) {
    parentPort.postMessage(null);
  } else {
    const encoded = ImageMagick.read(input, settings, (image) => {
      image.autoOrient();
      image.strip();
      const origW = image.width;
      const origH = image.height;
      const shortEdge = Math.min(origW, origH);
      const longEdge = Math.max(origW, origH);
      let scale = Math.min(
        1,
        maxShortEdge / shortEdge,
        maxLongEdge / longEdge,
        Math.sqrt(maxPixels / (origW * origH)),
      );
      for (let step = 0; step < 6; step += 1, scale *= 0.85) {
        const targetW = Math.max(1, Math.min(maxLongEdge, Math.round(origW * scale)));
        const targetH = Math.max(1, Math.min(maxLongEdge, Math.round(origH * scale)));
        if (targetW < image.width || targetH < image.height) {
          image.resize(targetW, targetH);
        }
        for (const quality of [86, 74, 62]) {
          image.quality = quality;
          const out = image.write(MagickFormat.WebP, (data) =>
            data.length > 0 && data.length <= maxBytes ? Buffer.from(data) : null);
          if (out) return out;
        }
        if (Math.min(targetW, targetH) <= 256) break;
      }
      return null;
    });
    parentPort.postMessage(encoded);
  }
} catch {
  parentPort.postMessage(null);
}
`;

let tallImageConversion = Promise.resolve();

function encodeExtremeAspectWebp(bytes: Buffer, format: string): Promise<Buffer | null> {
  const run = async (): Promise<Buffer | null> => {
    const magickModuleUrl = import.meta.resolve('@imagemagick/magick-wasm');
    const wasmUrl = import.meta.resolve('@imagemagick/magick-wasm/magick.wasm');
    const worker = new Worker(EXTREME_ASPECT_WEBP_WORKER_SOURCE, {
      eval: true,
      execArgv: [],
      workerData: {
        bytes,
        format,
        magickModuleUrl,
        wasmUrl,
        maxShortEdge: TALL_MAX_SHORT_EDGE,
        maxLongEdge: TALL_MAX_LONG_EDGE,
        maxPixels: TALL_MAX_PIXELS,
        maxBytes: TALL_MAX_WEBP_BYTES,
      },
    });
    const watchdog = setTimeout(() => void worker.terminate(), 15_000);
    watchdog.unref?.();
    try {
      const result = await new Promise<Uint8Array | null>((resolve, reject) => {
        worker.once('message', resolve);
        worker.once('error', reject);
        worker.once('exit', (code) => reject(new Error(`Tall image worker exited with ${code}`)));
      });
      return result ? Buffer.from(result) : null;
    } catch {
      return null;
    } finally {
      clearTimeout(watchdog);
      await worker.terminate().catch(() => {});
    }
  };
  const next = tallImageConversion.then(run);
  tallImageConversion = next.then(() => {}, () => {});
  return next;
}

async function writeStoredUpload(
  { ctx, res }: RouteRequest, baseDir: string, meta: StoredUploadMeta & { ext: string }, data: Buffer[], writeOnce = false,
  screen?: Buffer,
): Promise<boolean> {
  const quotaBytes = parsePositiveIntEnv(ctx.env, 'LEAF_UPLOAD_QUOTA_BYTES', DEFAULT_UPLOAD_QUOTA_BYTES);
  const activeGraceMs = parseNonNegativeIntEnv(ctx.env, 'LEAF_UPLOAD_ACTIVE_GRACE_MS', DEFAULT_ACTIVE_GRACE_MS);
  const file = meta.id + meta.ext;
  const sidecar = meta.id + '.meta.json';
  const json = JSON.stringify(meta);
  const cost = async (name: string, size: number) => {
    if (!writeOnce) return size;
    const stat = await lstatIfPresent(path.join(baseDir, name));
    if (stat && !stat.isFile()) throw uploadError(403, 'FORBIDDEN', 'Invalid upload target');
    return stat?.nlink === 1 ? 0 : size;
  };
  const usedBytes = await withUploadQuota(ctx.config.uploadsDir, quotaBytes, meta.id, SAFE_DISK_EXTS,
    async () => {
      for (const dir of [ctx.config.uploadsDir, baseDir]) {
        const stat = await lstatIfPresent(dir);
        if (stat && !stat.isDirectory()) throw uploadError(403, 'FORBIDDEN', 'Refusing redirected upload directory');
      }
      return await cost(file, meta.size) + await cost(sidecar, Buffer.byteLength(json));
    },
    async (spareBytes) => {
      if (!await writeUploadPart(baseDir, file, data, writeOnce)) {
        const now = new Date();
        await fsp.lutimes(path.join(baseDir, file), now, now);
      }
      await writeUploadPart(baseDir, sidecar, json, writeOnce);
      if (screen && screen.length <= spareBytes) {
        try {
          if (await writeUploadPart(baseDir, meta.id + SCREEN_IMAGE_SUFFIX, screen, writeOnce)) return screen.length;
        } catch { /* Optional local rendition. Runner can still render from the original. */ }
      }
      return 0;
    },
    { activeGraceMs });
  if (usedBytes === null) return true;
  sendError(res, 507, 'UPLOAD_QUOTA_EXCEEDED',
    '附件存储空间不足，请缩小文件或稍后重试。空间不足时会自动按最久未使用顺序清理非活跃旧附件。',
    { usedBytes, quotaBytes });
  return false;
}

type StoredUpload = OpenUpload & { meta: StoredUploadMeta };

async function readStoredUpload(
  baseDir: string,
  id: string,
  maxBytes: number,
  notFound: { code: string; message: string },
): Promise<StoredUpload | ReadFailure> {
  const root = await lstatIfPresent(path.dirname(baseDir));
  if (root && !root.isDirectory()) return { ok: false, status: 403, code: 'FORBIDDEN', message: 'Invalid upload directory' };
  const metaRes = await readBoundedRegularFileNoFollow(baseDir, `${id}.meta.json`, MAX_UPLOAD_META_BYTES, {
    notFoundCode: notFound.code,
    notFoundMessage: notFound.message,
    label: 'Upload metadata',
  });
  if (!metaRes.ok) return metaRes;

  let parsed: unknown;
  try { parsed = JSON.parse(metaRes.data.toString('utf8')); } catch {
    return { ok: false, status: 404, code: notFound.code, message: notFound.message };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, status: 404, code: notFound.code, message: notFound.message };
  }
  const rawMeta = parsed as StoredUploadMeta;
  const exts = new Set<string>();
  if (typeof rawMeta.ext === 'string') {
    const mExt = rawMeta.ext.toLowerCase();
    if (SAFE_DISK_EXTS.has(mExt) || mExt === '.bin') exts.add(mExt);
  }
  const mimeKey = normalizeMime(rawMeta.mime, '');
  if (Object.hasOwn(MIME_TO_EXT, mimeKey)) exts.add(MIME_TO_EXT[mimeKey]!);
  if (typeof rawMeta.name === 'string') {
    const byName = path.extname(rawMeta.name).toLowerCase();
    const normName = byName === '.jpeg' ? '.jpg' : byName;
    if (SAFE_DISK_EXTS.has(normName)) exts.add(normName);
  }
  exts.add('.bin');
  for (const ext of exts) {
    const fileRes = await openUpload(baseDir, `${id}${ext}`, maxBytes, {
      notFoundCode: notFound.code,
      notFoundMessage: notFound.message,
      label: 'Upload',
    });
    if (fileRes.ok) {
      const now = new Date();
      await fileRes.handle.utimes(now, now).catch(() => {}); // read-only storage
      return { ...fileRes, meta: rawMeta };
    }
    if (fileRes.status === 403 || fileRes.status === 413) return fileRes;
  }
  return { ok: false, status: 404, code: notFound.code, message: notFound.message };
}

async function* sliceUploadChunks(stored: StoredUpload, res: http.ServerResponse, start: number, end: number) {
  const chunkSize = 64 * 1024;
  for (let pos = start; pos <= end; pos += chunkSize) {
    if (res.destroyed) return;
    const len = Math.min(chunkSize, end - pos + 1);
    const buf = Buffer.allocUnsafe(len);
    for (let off = 0; off < len;) {
      const { bytesRead } = await stored.handle.read(buf, off, len - off, pos + off);
      if (!bytesRead) throw new Error('Upload truncated during read');
      off += bytesRead;
    }
    yield buf;
  }
}

function formatStoredUploadStrongEtag(stored: StoredUpload): string {
  const digest = crypto
    .createHash('sha256')
    .update(`upload:${stored.stat.dev}:${stored.stat.ino}:${stored.size}:${stored.meta.id}:${stored.meta.createdAt}`)
    .digest('hex')
    .slice(0, 32);
  return `"stat-${stored.size.toString(16)}-${digest}"`;
}

async function sendStoredUpload(
  res: http.ServerResponse,
  stored: StoredUpload,
  opts: {
    req?: http.IncomingMessage;
    method?: string;
    defaultMime: string;
    cacheControl: string;
    fallbackName: string;
    alwaysDisposition: boolean;
    forceDownload?: boolean;
  },
): Promise<void> {
  try {
    if (res.destroyed) return;
    const normalizedMime = normalizeMime(stored.meta.mime, '');
    const canInline = SAFE_INLINE_MIMES.has(normalizedMime) && !opts.forceDownload;
    const isMedia = canInline && (normalizedMime.startsWith('video/') || normalizedMime.startsWith('audio/'));
    const isPdf = canInline && normalizedMime === 'application/pdf';
    const csp = isMedia ? UPLOAD_MEDIA_INLINE_CSP : isPdf ? UPLOAD_PDF_INLINE_CSP : 'sandbox';
    const cacheControl = isMedia || isPdf ? 'private, no-cache' : opts.cacheControl;
    const method = (opts.method ?? 'GET').toUpperCase();
    const contentType = canInline && normalizedMime.startsWith('text/')
      ? `${normalizedMime}; charset=utf-8`
      : normalizedMime || opts.defaultMime;
    const etag = formatStoredUploadStrongEtag(stored);
    const supportsRange = isMedia || isPdf || Boolean(opts.req?.headers.range);

    if (supportsRange && opts.req && matchesIfNoneMatch(opts.req.headers['if-none-match'], etag)) {
      res.writeHead(304, {
        ETag: etag,
        'Cache-Control': cacheControl,
        'Accept-Ranges': 'bytes',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': csp,
      });
      res.end();
      return;
    }

    const rangeRes = supportsRange
      ? parseDeliverableByteRange(opts.req?.headers.range, opts.req?.headers['if-range'], stored.size, etag)
      : ({ kind: 'full' } as const);
    if (rangeRes.kind === 'unsatisfiable') {
      res.writeHead(416, {
        'Content-Type': contentType,
        'Cache-Control': cacheControl,
        ETag: etag,
        'Accept-Ranges': 'bytes',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': csp,
        'Content-Range': `bytes */${stored.size}`,
        'Content-Length': 0,
      });
      res.end();
      return;
    }

    const isPartial = rangeRes.kind === 'partial';
    const start = isPartial ? rangeRes.start : 0;
    const end = isPartial ? rangeRes.end : stored.size - 1;
    const sliceLength = isPartial ? end - start + 1 : stored.size;
    const headers: Record<string, string | number> = {
      'Content-Type': contentType,
      'Cache-Control': cacheControl,
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': csp,
      'Content-Length': sliceLength,
      ...(supportsRange ? { 'Accept-Ranges': 'bytes', ETag: etag } : {}),
      ...(isPartial ? { 'Content-Range': `bytes ${start}-${end}/${stored.size}` } : {}),
    };
    if (opts.alwaysDisposition || !canInline) {
      const disposition = canInline ? 'inline' : 'attachment';
      headers['Content-Disposition'] = buildContentDisposition(disposition, stored.meta.name, opts.fallbackName);
    }
    res.writeHead(isPartial ? 206 : 200, headers);
    if (method === 'HEAD' || sliceLength === 0) {
      res.end();
      return;
    }
    try {
      if (isPartial) {
        await pipeline(sliceUploadChunks(stored, res, start, end), res);
      } else {
        await streamUpload(stored, res);
      }
    } catch {
      if (!res.destroyed && !res.writableEnded) res.destroy();
    }
  } finally {
    await stored.handle.close();
  }
}

function formatUploadLimit(maxBytes: number): string {
  if (maxBytes >= 1024 * 1024) {
    const mb = maxBytes / (1024 * 1024);
    return `${Number.isInteger(mb) ? mb : mb.toFixed(1)} MB`;
  }
  return `${Math.max(1, Math.round(maxBytes / 1024))} KB`;
}

// Retain bounded chunks under global concurrency + byte gates and per-stream idle timeout
// until quota admission. Slow senders never hold the root lock or exhaust V8 heap memory.
async function readUpload(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  maxBytes: number,
  image: boolean,
  idleTimeoutMs: number,
  lease: UploadConcurrencyLease,
): Promise<{ chunks: Buffer[]; size: number; header: Buffer; blob: string | undefined } | null> {
  const failWithError = (
    status: number,
    code: string,
    message: string,
    extra?: Record<string, unknown>,
    retryAfter?: string,
  ) => {
    req.pause();
    if (!res.headersSent && !res.writableEnded && !res.destroyed) {
      if (retryAfter) res.setHeader('Retry-After', retryAfter);
      res.setHeader('Connection', 'close');
      sendError(res, status, code, message, extra);
    }
    return null;
  };
  const tooLarge = () =>
    failWithError(
      413,
      'PAYLOAD_TOO_LARGE',
      `上传文件过大，单个附件最大支持 ${formatUploadLimit(maxBytes)}`,
      { maxBytes },
    );

  if (Number(req.headers['content-length']) > maxBytes) return tooLarge();
  if (req.destroyed || req.aborted) return null;

  return new Promise((resolve, reject) => {
    const hash = image ? crypto.createHash('sha256') : null;
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    let idleTimer: ReturnType<typeof setTimeout> | undefined;

    const clearIdle = () => {
      if (idleTimer !== undefined) {
        clearTimeout(idleTimer);
        idleTimer = undefined;
      }
    };

    const cleanup = () => {
      clearIdle();
      req.removeListener('data', onData);
      req.removeListener('end', onEnd);
      req.removeListener('error', onError);
      req.removeListener('aborted', onAbort);
      req.removeListener('close', onClose);
    };

    const armIdle = () => {
      clearIdle();
      idleTimer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        chunks.length = 0;
        failWithError(408, 'UPLOAD_TIMEOUT', '上传流读取超时，请检查网络连接后重试', { idleTimeoutMs });
        resolve(null);
      }, idleTimeoutMs);
      idleTimer.unref?.();
    };

    const onData = (chunk: Buffer) => {
      if (settled) return;
      if (chunk.byteLength > 0) armIdle();
      size += chunk.length;
      if (size > maxBytes) {
        settled = true;
        cleanup();
        chunks.length = 0;
        tooLarge();
        resolve(null);
        return;
      }
      if (!lease.tryReserveBytes(chunk.length)) {
        settled = true;
        cleanup();
        chunks.length = 0;
        failWithError(429, 'UPLOAD_CONCURRENCY_LIMIT', '并发上传请求过多，请稍后重试', undefined, '1');
        resolve(null);
        return;
      }
      hash?.update(chunk);
      chunks.push(chunk);
    };

    const onEnd = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({
        chunks,
        size,
        header: Buffer.concat(chunks, Math.min(64, size)),
        blob: hash?.digest('hex'),
      });
    };

    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      chunks.length = 0;
      resolve(null);
    };

    const onClose = () => {
      if (settled || req.complete) return;
      settled = true;
      cleanup();
      chunks.length = 0;
      resolve(null);
    };

    const onError = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      chunks.length = 0;
      reject(err);
    };

    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
    req.on('aborted', onAbort);
    req.on('close', onClose);
    armIdle();
  });
}

function acquireUploadAdmission(r: RouteRequest, maxBytes: number): UploadConcurrencyLease | null {
  const { ctx, req, res } = r;
  const contentLength = Number(req.headers['content-length']);
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    req.pause();
    res.setHeader('Connection', 'close');
    sendError(
      res,
      413,
      'PAYLOAD_TOO_LARGE',
      `上传文件过大，单个附件最大支持 ${formatUploadLimit(maxBytes)}`,
      { maxBytes },
    );
    return null;
  }
  const maxConcurrency = parsePositiveIntEnv(
    ctx.env,
    'LEAF_UPLOAD_MAX_CONCURRENCY',
    DEFAULT_UPLOAD_MAX_CONCURRENCY,
  );
  const maxInflightBytes = parsePositiveIntEnv(
    ctx.env,
    'LEAF_UPLOAD_MAX_INFLIGHT_BYTES',
    DEFAULT_UPLOAD_MAX_INFLIGHT_BYTES,
  );
  const declaredBytes = Number.isFinite(contentLength) && contentLength > 0 ? contentLength : 0;
  const lease = tryAcquireUploadLease(maxConcurrency, maxInflightBytes, declaredBytes);
  if (!lease) {
    req.pause();
    res.setHeader('Retry-After', '1');
    res.setHeader('Connection', 'close');
    sendError(res, 429, 'UPLOAD_CONCURRENCY_LIMIT', '并发上传请求过多，请稍后重试', {
      maxConcurrency,
    });
    return null;
  }
  return lease;
}

function admitUploadCreate(r: RouteRequest): boolean {
  const { ctx, req, res } = r;
  if (!checkAuth(ctx, req, res, 'user')) return false;
  assertOriginCsrfHeaders(req);
  const clientIp = resolveClientIp(req, ctx.config.trustProxy);
  const rateCheck = checkAndRecordUploadRateLimit(ctx.store, clientIp, ctx.env);
  if (!rateCheck.allowed) {
    res.setHeader('Retry-After', String(rateCheck.retryAfterSec));
    sendError(res, 429, 'RATE_LIMITED', 'Upload rate limit exceeded; please try again later', {
      retryAfterSec: rateCheck.retryAfterSec,
    });
    return false;
  }
  return true;
}

export async function handleUploads(r: RouteRequest): Promise<boolean> {
  const { ctx, req, res, method, url, pathname } = r;
  const filesDir = path.join(ctx.config.uploadsDir, 'files');
  const imagesDir = path.join(ctx.config.uploadsDir, 'images');

  if (method === 'POST' && pathname === '/api/files') {
    if (!admitUploadCreate(r)) return true;
    scheduleAttachmentsCleanupIfDue(ctx.config.attachmentsDir, ctx.env);
    const lease = acquireUploadAdmission(r, ctx.config.maxUploadBytes);
    if (!lease) return true;
    try {
      const idleTimeoutMs = parsePositiveIntEnv(
        ctx.env,
        'LEAF_UPLOAD_STREAM_IDLE_TIMEOUT_MS',
        DEFAULT_UPLOAD_STREAM_IDLE_TIMEOUT_MS,
      );
      const body = await readUpload(req, res, ctx.config.maxUploadBytes, false, idleTimeoutMs, lease);
      if (!body) return true;
      const { header } = body;
      const id = crypto.randomUUID();
      const rawNameHeader = typeof req.headers['x-file-name'] === 'string'
        ? safeDecodeURIComponent(req.headers['x-file-name'])
        : url.searchParams.get('name');
      const name = sanitizeContentDispositionFilename(rawNameHeader, 'upload');
      const rawFileType = typeof req.headers['x-file-type'] === 'string' ? req.headers['x-file-type'] : undefined;
      const rawContentType = typeof req.headers['content-type'] === 'string' ? req.headers['content-type'] : undefined;
      const rawMime = normalizeMime(rawFileType, normalizeMime(rawContentType, 'application/octet-stream'));
      const magicMime = sniffUploadMagicMime(header);
      const lowerName = name.toLowerCase();
      const refinedMagicMime =
        magicMime === 'video/mp4' && (rawMime === 'audio/mp4' || rawMime === 'audio/x-m4a' || lowerName.endsWith('.m4a'))
          ? 'audio/mp4'
          : magicMime === 'video/mp4' && rawMime === 'video/quicktime' && lowerName.endsWith('.mov')
            ? 'video/quicktime'
            : magicMime;
      const mime = refinedMagicMime && Object.hasOwn(MIME_TO_EXT, refinedMagicMime)
        ? refinedMagicMime
        : GENERIC_BINARY_MIMES.has(rawMime) || MAGIC_REQUIRED_MIMES.has(rawMime)
          ? 'application/octet-stream'
          : rawMime;
      const ext = resolveUploadExtension(mime, name, header);
      const meta = { id, name, mime, ext, size: body.size, createdAt: Date.now() };
      if (!await writeStoredUpload(r, filesDir, meta, body.chunks)) return true;
      sendJson(res, 200, { ok: true, id, url: `/api/files/${id}`, name, mime, size: body.size });
      return true;
    } finally {
      lease.release();
    }
  }

  const fileIdMatch = /^\/api\/files\/([^/]+)$/.exec(pathname);
  if (fileIdMatch && (method === 'GET' || method === 'HEAD')) {
    if (!checkAuth(ctx, req, res, 'read')) return true;
    const id = safeDecodeURIComponent(fileIdMatch[1]);
    if (!SAFE_FILE_ID_RE.test(id)) { sendError(res, 400, 'BAD_REQUEST', 'Invalid file id'); return true; }
    const stored = await readStoredUpload(filesDir, id, ctx.config.maxUploadBytes, {
      code: 'FILE_NOT_FOUND',
      message: 'Uploaded file not found',
    });
    if (!stored.ok) { sendError(res, stored.status, stored.code, stored.message); return true; }
    const dl = url.searchParams.get('download')?.trim().toLowerCase();
    await sendStoredUpload(res, stored, {
      req,
      method,
      defaultMime: 'application/octet-stream',
      cacheControl: 'no-store',
      fallbackName: 'download',
      alwaysDisposition: true,
      forceDownload: dl === '1' || dl === 'true',
    });
    return true;
  }

  if (method === 'POST' && pathname === '/api/images') {
    if (!admitUploadCreate(r)) return true;
    scheduleAttachmentsCleanupIfDue(ctx.config.attachmentsDir, ctx.env);
    const maxImageBytes = ctx.config.maxImageUploadBytes;
    const lease = acquireUploadAdmission(r, maxImageBytes);
    if (!lease) return true;
    try {
      const idleTimeoutMs = parsePositiveIntEnv(
        ctx.env,
        'LEAF_UPLOAD_STREAM_IDLE_TIMEOUT_MS',
        DEFAULT_UPLOAD_STREAM_IDLE_TIMEOUT_MS,
      );
      const body = await readUpload(req, res, maxImageBytes, true, idleTimeoutMs, lease);
      if (!body) return true;
      let mime = sniffImageMagicMime(body.header);
      let blob = body.blob!;
      let { chunks, size } = body;
      let screen: Buffer | undefined;
      const data = await imageBuffer(chunks, size);
      const maxPreservedBytes = Math.min(MAX_UPLOADED_IMAGE_BYTES, ctx.config.maxUploadBytes, maxImageBytes);
      const isAnimatedGif = mime === 'image/gif' && size <= maxPreservedBytes && isValidMultiFrameGif(data);
      const inspected = isAnimatedGif ? null : inspectUploadImageDimensions(data, mime);
      const isExtremeAspect = Boolean(
        inspected &&
        inspected.width > 0 &&
        inspected.height > 0 &&
        Math.max(inspected.width, inspected.height) / Math.min(inspected.width, inspected.height) > EXTREME_ASPECT_RATIO,
      );
      let hasScreen = false;
      if (isAnimatedGif) {
        // Preserve multi-frame animated GIFs within size limits without flattening animation.
      } else if (isExtremeAspect && inspected) {
        const shortEdge = Math.min(inspected.width, inspected.height);
        const longEdge = Math.max(inspected.width, inspected.height);
        const tallNativeOk =
          (mime === 'image/png' || mime === 'image/jpeg' || mime === 'image/webp') &&
          !inspected.rotated &&
          size <= maxPreservedBytes &&
          4 * Math.ceil(size / 3) <= MAX_MODEL_IMAGE_BASE64_BYTES &&
          shortEdge <= 1568 &&
          longEdge <= TALL_MAX_LONG_EDGE &&
          inspected.width * inspected.height <= TALL_MAX_PIXELS;
        if (tallNativeOk && mime) {
          const existing = await lstatIfPresent(path.join(imagesDir, blob + SCREEN_IMAGE_SUFFIX));
          hasScreen = Boolean(existing?.isFile() && existing.nlink === 1 && existing.size > 0);
          if (!hasScreen && size >= 96 * 1024 && await acquireUploadScreenSlot()) {
            try {
              const encoded = await encodeExtremeAspectWebp(data, inspected.format);
              if (encoded && encoded.length < data.length * 0.9) screen = encoded;
            } finally {
              releaseUploadScreenSlot();
            }
          }
        } else {
          const encoded = await encodeExtremeAspectWebp(data, inspected.format);
          if (!encoded) {
            sendError(res, 415, 'UNSUPPORTED_MEDIA_TYPE', '无法识别该图片内容，请换一张图片重试');
            return true;
          }
          if (encoded.length > maxImageBytes) {
            sendError(res, 413, 'PAYLOAD_TOO_LARGE', '文件超出服务端上限，请重试', { maxBytes: maxImageBytes });
            return true;
          }
          mime = 'image/webp';
          blob = crypto.createHash('sha256').update(encoded).digest('hex');
          chunks = [encoded];
          size = encoded.length;
        }
      } else {
        if (mime && size <= MAX_UPLOADED_IMAGE_BYTES) {
          const existing = await lstatIfPresent(path.join(imagesDir, blob + SCREEN_IMAGE_SUFFIX));
          hasScreen = Boolean(existing?.isFile() && existing.nlink === 1 && existing.size > 0);
          if (!hasScreen) screen = await uploadScreen(data, mime, blob);
        }
        // Preserve original native bytes where possible. Oversized originals,
        // alternate formats and large images skipped by the screen codec need
        // a model-safe primary blob, including when the screen cache is full.
        if (!mime || (!screen && !hasScreen && needsUploadNormalization(data, mime))) {
          const normalized = await normalizeUploadImage(data);
          if (!normalized) {
            sendError(res, 415, 'UNSUPPORTED_MEDIA_TYPE', '无法识别该图片内容，请换一张图片重试');
            return true;
          }
          const bytes = Buffer.from(normalized.data, 'base64');
          if (bytes.length > maxImageBytes) {
            sendError(res, 413, 'PAYLOAD_TOO_LARGE', '文件超出服务端上限，请重试', { maxBytes: maxImageBytes });
            return true;
          }
          mime = 'image/webp';
          blob = crypto.createHash('sha256').update(bytes).digest('hex');
          chunks = [bytes];
          size = bytes.length;
        }
      }
      if (!mime) {
        sendError(res, 415, 'UNSUPPORTED_MEDIA_TYPE', '无法识别该图片内容，请换一张图片重试');
        return true;
      }
      const ext = MIME_TO_EXT[mime]!;
      const meta = { id: blob, name: `${blob}${ext}`, mime, ext, size, createdAt: Date.now() };
      if (!await writeStoredUpload(r, imagesDir, meta, chunks, true, screen)) return true;
      sendJson(res, 200, { ok: true, blob, url: `/api/images/${blob}`, mime, size });
      return true;
    } finally {
      lease.release();
    }
  }

  const imageBlobMatch = /^\/api\/images\/([^/]+)$/.exec(pathname);
  if (imageBlobMatch && method === 'GET') {
    if (!checkAuth(ctx, req, res, 'read')) return true;
    const blob = safeDecodeURIComponent(imageBlobMatch[1]).toLowerCase();
    if (!SAFE_IMAGE_BLOB_RE.test(blob)) { sendError(res, 400, 'BAD_REQUEST', 'Invalid image blob id'); return true; }
    const stored = await readStoredUpload(imagesDir, blob, ctx.config.maxUploadBytes, {
      code: 'IMAGE_NOT_FOUND',
      message: 'Image blob not found',
    });
    if (!stored.ok) { sendError(res, stored.status, stored.code, stored.message); return true; }
    const dl = url.searchParams.get('download')?.trim().toLowerCase();
    await sendStoredUpload(res, stored, {
      defaultMime: 'image/png',
      cacheControl: 'private, max-age=86400, immutable',
      fallbackName: 'image',
      alwaysDisposition: false,
      forceDownload: dl === '1' || dl === 'true',
    });
    return true;
  }

  const attachmentMatch = /^\/api\/attachments\/([^/]+)$/.exec(pathname);
  if (attachmentMatch && (method === 'GET' || method === 'HEAD')) {
    if (!checkAuth(ctx, req, res, 'read')) return true;
    scheduleAttachmentsCleanupIfDue(ctx.config.attachmentsDir, ctx.env);
    const fileName = safeDecodeURIComponent(attachmentMatch[1]!);
    if (!isPortableAttachmentName(fileName)) {
      sendError(res, 400, 'BAD_REQUEST', 'Invalid attachment file name');
      return true;
    }
    const download = parseAttachmentDownloadUrl(pathname + url.search);
    if (url.searchParams.has('download') && !download) {
      sendError(res, 400, 'BAD_REQUEST', 'Invalid attachment download');
      return true;
    }
    const maxBytes = download ? MAX_ATTACHMENT_FILE_BYTES : MAX_ATTACHMENT_IMAGE_BYTES;
    const file = await openUpload(ctx.config.attachmentsDir, fileName, maxBytes, {
      notFoundCode: 'ATTACHMENT_NOT_FOUND', notFoundMessage: 'Attachment not found', label: 'Attachment', denySensitivePaths: !!download,
    });
    if (!file.ok) {
      sendError(res, file.status, file.code, file.message);
      return true;
    }
    try {
      if (res.destroyed) return true;
      // Verify the same bounded, no-follow handle that will be streamed. A
      // stale link must not download a different file with a reused name.
      if (download && !await verifyUploadHash(file, res, download.sha256, method === 'HEAD')) {
        if (!res.destroyed) sendError(res, 404, 'ATTACHMENT_NOT_FOUND', 'Attachment not found');
        return true;
      }
      const mime = download ? 'application/octet-stream' : sniffAttachmentImageMime(await readImageHeader(file));
      if (!mime) {
        sendError(res, 415, 'UNSUPPORTED_MEDIA_TYPE', 'Unsupported attachment media type');
        return true;
      }
      const headers = {
        ETag: formatDeliverableStatWeakEtag(file.stat),
        'Cache-Control': 'private, max-age=31536000, immutable',
        'Content-Security-Policy': "default-src 'none'",
        'X-Content-Type-Options': 'nosniff',
        ...(download ? { 'Content-Disposition': buildContentDisposition('attachment', fileName) } : {}),
      };
      if (matchesIfNoneMatch(req.headers['if-none-match'], headers.ETag)) {
        res.writeHead(304, headers);
        res.end();
      } else {
        res.writeHead(200, { ...headers, 'Content-Type': mime, 'Content-Length': file.size });
        if (method === 'HEAD') res.end();
        else await streamUpload(file, res);
      }
    } finally {
      await file.handle.close();
    }
    return true;
  }

  return false;
}
