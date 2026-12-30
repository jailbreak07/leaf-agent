/**
 * Single-writer SQLite FTS5 lexical index updater for Kernel transactions.
 *
 * Maintains the 3 `content='', contentless_delete=1` FTS5 v2 tables (`issues_fts_v2`,
 * `inbox_fts_v2`, `messages_meta_fts_v2`) and `deliverables_fts_v3`
 * inside the exact same SQLite write transaction as their base tables — with ZERO
 * JS UDFs inside SQLite triggers (pure-SQL `AFTER DELETE` triggers handle GC/deletes).
 */

import { isUtf8 } from 'node:buffer';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import {
  buildLexicalFtsQueryPlan,
  extractDeterministicGraphRefs,
  extractIssueTemporalInterval,
  extractNoteTemporalInterval,
  isMeaningfulCodeSymbol,
  isRelativeDeliverablePath,
  isSensitiveFilePath,
  isTrustedOwnerSenderId,
  isValidDeliverableGraphPath,
  normalizeSearchIndexText,
  redactSecrets,
  resolveAuthorizedAbsoluteDeliverablePath,
  resolveRelativeDeliverablePath,
  type SearchGraphEntityKind,
} from '../../../platform/src/index.ts';
import {
  collectDeliverableWorkspaceRoots,
  extractCleanHtmlText,
  inboxFtsSourceText,
  messageMetaFtsSourceTexts,
  parseJsonObject,
} from '../../../store/src/index.ts';
import {
  FTS5_LEXICAL_V2_DDL,
  hasKernelMetaSentinel,
  hasTable,
  INBOX_FTS_MAX_CHARS,
  MESSAGES_META_FTS_CONTENT_MAX_CHARS,
  MESSAGES_META_FTS_EXCLUDED_KINDS,
  MESSAGES_META_FTS_SUMMARY_MAX_CHARS,
  tryPrepareStmt as tryPrepare,
  upsertKernelMeta,
} from './schema.ts';

export const DELIVERABLE_FTS_V3_BODY_MAX_BYTES = 256 * 1024;
const MAX_DELIVERABLE_HTML_READ_BYTES = 1024 * 1024;
const MAX_DELIVERABLE_TEXT_READ_BYTES = 256 * 1024;
export const MAX_DELIVERABLE_VERSION_HASH_BYTES = 32 * 1024 * 1024;
export const DELIVERABLE_VERSION_HASH_HEAD_TAIL_PREFIX = 'ht1:';
const DELIVERABLE_VERSION_HASH_TAIL_BYTES = 1024 * 1024;
const VERSION_HASH_CHUNK_BYTES = 64 * 1024;
const PRE_IO_MAX_CONCURRENCY = 4;
const DELIVERABLE_CONTENT_EXCERPT_MAX_CHARS = 1024;
const WINDOWS_DRIVE_PATH_RE = /^[A-Za-z]:[\\/]/;
const HOST_PREFIX_RE = /^[A-Za-z0-9._-]{2,}:(~[\\/]|\/)/;
const VIRTUAL_FS_PREFIX_RE = /^\/(?:proc|sys|dev)(?:\/|$)/;

const EXCLUDED_MESSAGE_KIND_SET = new Set<string>(MESSAGES_META_FTS_EXCLUDED_KINDS);

function runChunkInTx(raw: DatabaseSync, fn: () => void): void {
  if (raw.isTransaction) {
    fn();
    return;
  }
  raw.exec('BEGIN IMMEDIATE');
  try {
    fn();
    raw.exec('COMMIT');
  } catch (err) {
    try { raw.exec('ROLLBACK'); } catch { /* preserve original error */ }
    throw err;
  }
}

function trimTruncatedUtf8Length(buf: Buffer, length: number): number {
  let end = length;
  while (end > 0 && (buf[end - 1]! & 0xc0) === 0x80) end -= 1;
  if (end > 0) {
    const lead = buf[end - 1]!;
    const seqLen =
      (lead & 0x80) === 0 ? 1 : (lead & 0xe0) === 0xc0 ? 2 : (lead & 0xf0) === 0xe0 ? 3 : 4;
    if (end - 1 + seqLen > length) {
      end -= 1;
    } else {
      end = end - 1 + seqLen;
    }
  }
  return end;
}

export function truncateUtf8Bytes(text: string, maxBytes: number): string {
  if (!text || maxBytes <= 0) return '';
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  const buf = Buffer.from(text, 'utf8').subarray(0, maxBytes);
  const end = trimTruncatedUtf8Length(buf, buf.length);
  return buf.subarray(0, end).toString('utf8');
}

function getDeliverableIndexMode(filePath: string): 'html' | 'text' | null {
  const base = filePath.replace(/[\\/]+$/, '').split(/[\\/]/).pop() ?? filePath;
  const ext = path.posix.extname(base).toLowerCase();
  if (ext === '.html' || ext === '.htm') return 'html';
  if (/^\.(md|markdown|txt|log|json|jsonl|ndjson|csv|tsv|ya?ml|xml|svg)$/.test(ext)) return 'text';
  return null;
}

function decodeDeliverableText(bytes: Buffer): string | null {
  if (bytes.includes(0) || !isUtf8(bytes) || bytes.subarray(0, 5).equals(Buffer.from('%PDF-'))) return null;
  return bytes.toString('utf8');
}

export function readBoundedUtf8File(
  realPath: string,
  maxBytes: number,
  expectedIdentity?: { dev: number | bigint; ino: number | bigint },
): string | null {
  let fd: number;
  try {
    const openFlags =
      fs.constants.O_RDONLY |
      (typeof fs.constants.O_NONBLOCK === 'number' ? fs.constants.O_NONBLOCK : 0) |
      (typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0);
    fd = fs.openSync(realPath, openFlags);
  } catch {
    return null;
  }
  try {
    const fst = fs.fstatSync(fd);
    if (!fst.isFile()) return null;
    if (
      expectedIdentity !== undefined &&
      (fst.dev !== expectedIdentity.dev || fst.ino !== expectedIdentity.ino)
    ) {
      return null;
    }
    if (process.platform === 'linux') {
      try {
        const fdTarget = fs.readlinkSync(`/proc/self/fd/${fd}`);
        const cleanTarget = fdTarget.endsWith(' (deleted)')
          ? fdTarget.slice(0, -' (deleted)'.length)
          : fdTarget;
        if (
          isSensitiveFilePath(fdTarget).blocked ||
          isSensitiveFilePath(cleanTarget).blocked ||
          VIRTUAL_FS_PREFIX_RE.test(cleanTarget)
        ) {
          return null;
        }
      } catch {
        // /proc/self/fd may be unavailable in restricted containers; dev/ino + fstat still protect
      }
    }
    const buf = Buffer.allocUnsafe(maxBytes);
    let offset = 0;
    while (offset < maxBytes) {
      const n = fs.readSync(fd, buf, offset, maxBytes - offset, null);
      if (n <= 0) break;
      offset += n;
    }
    if (offset === 0) return '';
    let end = offset;
    if (offset === maxBytes) {
      end = trimTruncatedUtf8Length(buf, offset);
    }
    return decodeDeliverableText(buf.subarray(0, end));
  } catch {
    return null;
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // ignore close error
    }
  }
}

function getSafeReadOpenFlags(): number {
  return (
    fs.constants.O_RDONLY |
    (typeof fs.constants.O_NONBLOCK === 'number' ? fs.constants.O_NONBLOCK : 0) |
    (typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0)
  );
}

async function isOpenedFdSensitiveOrVirtualLinux(fd: number): Promise<boolean> {
  if (process.platform !== 'linux') return false;
  try {
    const fdTarget = await fs.promises.readlink(`/proc/self/fd/${fd}`);
    const cleanTarget = fdTarget.endsWith(' (deleted)')
      ? fdTarget.slice(0, -' (deleted)'.length)
      : fdTarget;
    return (
      isSensitiveFilePath(fdTarget).blocked ||
      isSensitiveFilePath(cleanTarget).blocked ||
      VIRTUAL_FS_PREFIX_RE.test(cleanTarget)
    );
  } catch {
    // /proc/self/fd may be unavailable in restricted containers; dev/ino + fstat still protect
    return false;
  }
}

export async function readBoundedUtf8FileAsync(
  realPath: string,
  maxBytes: number,
  expectedIdentity?: { dev: number | bigint; ino: number | bigint },
): Promise<string | null> {
  let fh: fs.promises.FileHandle;
  try {
    fh = await fs.promises.open(realPath, getSafeReadOpenFlags());
  } catch {
    return null;
  }
  try {
    const fst = await fh.stat();
    if (!fst.isFile()) return null;
    if (
      expectedIdentity !== undefined &&
      (fst.dev !== expectedIdentity.dev || fst.ino !== expectedIdentity.ino)
    ) {
      return null;
    }
    if (await isOpenedFdSensitiveOrVirtualLinux(fh.fd)) {
      return null;
    }
    const allocLen = Math.min(maxBytes, Math.max(0, fst.size));
    if (allocLen === 0) return '';
    const buf = Buffer.allocUnsafe(allocLen);
    let offset = 0;
    while (offset < allocLen) {
      const toRead = Math.min(VERSION_HASH_CHUNK_BYTES, allocLen - offset);
      const { bytesRead } = await fh.read(buf, offset, toRead, null);
      if (bytesRead <= 0) break;
      offset += bytesRead;
    }
    if (offset === 0) return '';
    let end = offset;
    if (offset === maxBytes) {
      end = trimTruncatedUtf8Length(buf, offset);
    }
    return decodeDeliverableText(buf.subarray(0, end));
  } catch {
    return null;
  } finally {
    try {
      await fh.close();
    } catch {
      // ignore close error
    }
  }
}

async function runWithBoundedConcurrency<T>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return;
  let nextIdx = 0;
  const workerCount = Math.min(items.length, Math.max(1, concurrency));
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (true) {
        const idx = nextIdx++;
        if (idx >= items.length) return;
        await worker(items[idx]!);
      }
    }),
  );
}

export interface PreExtractDeliverableOptions {
  readonly workspaceRoots?: readonly string[];
  readonly db?: DatabaseSync | null;
  readonly env?: NodeJS.ProcessEnv;
}

export function isHashableDeliverablePath(filePath: string): boolean {
  if (!filePath) return false;
  const isWinDrive = WINDOWS_DRIVE_PATH_RE.test(filePath);
  if (!isWinDrive && HOST_PREFIX_RE.test(filePath)) return false;
  if (!isWinDrive && !path.isAbsolute(filePath) && !isRelativeDeliverablePath(filePath)) return false;
  if (isSensitiveFilePath(filePath, { resolveSymlinks: false }).blocked || VIRTUAL_FS_PREFIX_RE.test(filePath)) return false;
  return true;
}

export function isIndexableDeliverablePath(filePath: string): boolean {
  if (!isHashableDeliverablePath(filePath)) return false;
  return getDeliverableIndexMode(filePath) !== null;
}

interface DeliverableDiskStat {
  realPath: string;
  mode: 'html' | 'text';
  mtimeMs: number;
  dev: number;
  ino: number;
}

interface DeliverableDbRow {
  rowid: number;
  source_kind: string;
  source_id: string;
  file_n: number;
  file_path: string;
  file_name: string;
  from_actor: string;
  title: string | null;
}

function toDeliverableIndexRow(
  r: DeliverableDbRow,
  preExtractedBody?: PreExtractedDeliverableBody | null,
) {
  return {
    rowid: Number(r.rowid),
    sourceKind: r.source_kind,
    sourceId: r.source_id,
    fileN: Number(r.file_n),
    filePath: r.file_path,
    fileName: r.file_name,
    fromActor: r.from_actor,
    title: r.title ?? '',
    ...(preExtractedBody !== undefined ? { preExtractedBody } : {}),
  };
}

export function statIndexableDeliverableFile(
  filePath: string,
  opts?: PreExtractDeliverableOptions,
): DeliverableDiskStat | null {
  if (!isIndexableDeliverablePath(filePath)) return null;
  try {
    const roots =
      opts?.workspaceRoots !== undefined
        ? opts.workspaceRoots
        : collectDeliverableWorkspaceRoots(opts?.db, { env: opts?.env });
    let realPath: string;
    if (isRelativeDeliverablePath(filePath)) {
      const resolved = resolveRelativeDeliverablePath(filePath, { roots });
      if (!resolved) return null;
      realPath = resolved.realPath;
    } else {
      const resolvedAbs = resolveAuthorizedAbsoluteDeliverablePath(filePath, roots);
      if (!resolvedAbs) return null;
      realPath = resolvedAbs;
    }
    const realMode = getDeliverableIndexMode(realPath);
    if (!realMode) return null;
    const st = fs.lstatSync(realPath);
    if (!st.isFile()) return null;
    return { realPath, mode: realMode, mtimeMs: Math.trunc(st.mtimeMs), dev: st.dev, ino: st.ino };
  } catch {
    return null;
  }
}

export function extractDeliverableBodyFromDisk(
  diskStat: DeliverableDiskStat,
): PreExtractedDeliverableBody | null {
  const maxReadBytes =
    diskStat.mode === 'html' ? MAX_DELIVERABLE_HTML_READ_BYTES : MAX_DELIVERABLE_TEXT_READ_BYTES;
  const raw = readBoundedUtf8File(diskStat.realPath, maxReadBytes, {
    dev: diskStat.dev,
    ino: diskStat.ino,
  });
  if (raw === null) return null;
  const cleanRaw =
    diskStat.mode === 'html'
      ? extractCleanHtmlText(raw)
      : raw.replace(/\r\n/g, '\n').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
  const cleanBody = truncateUtf8Bytes(cleanRaw, DELIVERABLE_FTS_V3_BODY_MAX_BYTES);
  const hash = crypto.createHash('sha256').update(cleanBody).digest('hex').slice(0, 16);
  const excerpt = cleanBody.slice(0, DELIVERABLE_CONTENT_EXCERPT_MAX_CHARS);
  return {
    normBody: normalizeSearchIndexText(cleanBody),
    mtimeMs: diskStat.mtimeMs,
    hash,
    excerpt,
  };
}

export interface PreExtractedDeliverableBody {
  /** Pre-normalized via `normalizeSearchIndexText(cleanBody)` for direct FTS5 v3 writes. */
  normBody: string;
  mtimeMs: number;
  hash: string;
  excerpt: string;
}

/**
 * Performs bounded on-disk stat, read, HTML/text extraction, and CJK normalization
 * WITHOUT touching SQLite. Callers can deduplicate by `filePath` and execute all
 * filesystem I/O outside `BEGIN IMMEDIATE` before calling `indexDeliverableInTx`.
 */
export function preExtractDeliverableBodyFromDisk(
  filePath: string,
  opts?: PreExtractDeliverableOptions,
): PreExtractedDeliverableBody | null {
  const diskStat = statIndexableDeliverableFile(filePath, opts);
  return diskStat ? extractDeliverableBodyFromDisk(diskStat) : null;
}

/**
 * Deduplicates `filePaths` and extracts all indexable local deliverable bodies
 * strictly OUTSIDE SQLite `BEGIN IMMEDIATE` so write transactions perform zero
 * filesystem I/O or HTML parsing.
 */
export function preExtractDeliverableBodiesForPaths(
  filePaths: Iterable<string>,
  opts?: PreExtractDeliverableOptions,
): Map<string, PreExtractedDeliverableBody | null> {
  const out = new Map<string, PreExtractedDeliverableBody | null>();
  let cachedRoots: readonly string[] | undefined = opts?.workspaceRoots;
  for (const fp of filePaths) {
    if (!fp || out.has(fp)) continue;
    if (!isIndexableDeliverablePath(fp)) {
      out.set(fp, null);
      continue;
    }
    if (cachedRoots === undefined) {
      cachedRoots = collectDeliverableWorkspaceRoots(opts?.db, { env: opts?.env });
    }
    out.set(
      fp,
      preExtractDeliverableBodyFromDisk(
        fp,
        cachedRoots !== undefined ? { workspaceRoots: cachedRoots, env: opts?.env } : opts,
      ),
    );
  }
  return out;
}

export async function statIndexableDeliverableFileAsync(
  filePath: string,
  opts?: PreExtractDeliverableOptions,
): Promise<DeliverableDiskStat | null> {
  if (!isIndexableDeliverablePath(filePath)) return null;
  try {
    const roots =
      opts?.workspaceRoots !== undefined
        ? opts.workspaceRoots
        : collectDeliverableWorkspaceRoots(opts?.db, { env: opts?.env });
    let realPath: string;
    if (isRelativeDeliverablePath(filePath)) {
      const resolved = resolveRelativeDeliverablePath(filePath, { roots });
      if (!resolved) return null;
      realPath = resolved.realPath;
    } else {
      const resolvedAbs = resolveAuthorizedAbsoluteDeliverablePath(filePath, roots);
      if (!resolvedAbs) return null;
      realPath = resolvedAbs;
    }
    const realMode = getDeliverableIndexMode(realPath);
    if (!realMode) return null;
    const st = await fs.promises.lstat(realPath);
    if (!st.isFile()) return null;
    return { realPath, mode: realMode, mtimeMs: Math.trunc(st.mtimeMs), dev: st.dev, ino: st.ino };
  } catch {
    return null;
  }
}

export async function extractDeliverableBodyFromDiskAsync(
  diskStat: DeliverableDiskStat,
): Promise<PreExtractedDeliverableBody | null> {
  const maxReadBytes =
    diskStat.mode === 'html' ? MAX_DELIVERABLE_HTML_READ_BYTES : MAX_DELIVERABLE_TEXT_READ_BYTES;
  const raw = await readBoundedUtf8FileAsync(diskStat.realPath, maxReadBytes, {
    dev: diskStat.dev,
    ino: diskStat.ino,
  });
  if (raw === null) return null;
  const cleanRaw =
    diskStat.mode === 'html'
      ? extractCleanHtmlText(raw)
      : raw.replace(/\r\n/g, '\n').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
  const cleanBody = truncateUtf8Bytes(cleanRaw, DELIVERABLE_FTS_V3_BODY_MAX_BYTES);
  const hash = crypto.createHash('sha256').update(cleanBody).digest('hex').slice(0, 16);
  const excerpt = cleanBody.slice(0, DELIVERABLE_CONTENT_EXCERPT_MAX_CHARS);
  return {
    normBody: normalizeSearchIndexText(cleanBody),
    mtimeMs: diskStat.mtimeMs,
    hash,
    excerpt,
  };
}

export async function preExtractDeliverableBodyFromDiskAsync(
  filePath: string,
  opts?: PreExtractDeliverableOptions,
): Promise<PreExtractedDeliverableBody | null> {
  const diskStat = await statIndexableDeliverableFileAsync(filePath, opts);
  return diskStat ? extractDeliverableBodyFromDiskAsync(diskStat) : null;
}

/**
 * Async companion to `preExtractDeliverableBodiesForPaths`: deduplicates `filePaths`,
 * resolves workspace roots synchronously once, and performs chunked async file reads
 * with bounded concurrency strictly OUTSIDE SQLite `BEGIN IMMEDIATE`.
 */
export async function preExtractDeliverableBodiesForPathsAsync(
  filePaths: Iterable<string>,
  opts?: PreExtractDeliverableOptions,
): Promise<Map<string, PreExtractedDeliverableBody | null>> {
  const out = new Map<string, PreExtractedDeliverableBody | null>();
  const indexable: string[] = [];
  for (const fp of filePaths) {
    if (!fp || out.has(fp)) continue;
    if (!isIndexableDeliverablePath(fp)) {
      out.set(fp, null);
      continue;
    }
    out.set(fp, null);
    indexable.push(fp);
  }
  if (indexable.length === 0) return out;
  const cachedRoots =
    opts?.workspaceRoots !== undefined
      ? opts.workspaceRoots
      : collectDeliverableWorkspaceRoots(opts?.db, { env: opts?.env });
  const resolvedOpts: PreExtractDeliverableOptions = {
    workspaceRoots: cachedRoots,
    env: opts?.env,
  };
  await runWithBoundedConcurrency(indexable, PRE_IO_MAX_CONCURRENCY, async (fp) => {
    out.set(fp, await preExtractDeliverableBodyFromDiskAsync(fp, resolvedOpts));
  });
  return out;
}

export interface OversizedDeliverableHashMigration {
  readonly current: string;
  readonly legacyHeadOnly: string;
}

interface BoundedDeliverableHashResult {
  readonly current: string;
  readonly legacyHeadOnly: string | null;
}

function hashBoundedLocalFileSha256Detailed(
  realPath: string,
  expected: { dev: number; ino: number },
): BoundedDeliverableHashResult | null {
  let fd: number | null = null;
  try {
    fd = fs.openSync(realPath, 'r');
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return null;
    if (st.dev !== expected.dev || st.ino !== expected.ino) return null;
    const hasher = crypto.createHash('sha256');
    const buf = Buffer.allocUnsafe(Math.min(VERSION_HASH_CHUNK_BYTES, Math.max(1, st.size)));
    const readRange = (startOffset: number, byteCount: number): void => {
      let offset = startOffset;
      let remaining = byteCount;
      while (remaining > 0) {
        const toRead = Math.min(buf.length, remaining);
        const bytesRead = fs.readSync(fd!, buf, 0, toRead, offset);
        if (bytesRead <= 0) break;
        hasher.update(buf.subarray(0, bytesRead));
        offset += bytesRead;
        remaining -= bytesRead;
      }
    };
    const headBytes = Math.min(st.size, MAX_DELIVERABLE_VERSION_HASH_BYTES);
    readRange(0, headBytes);
    if (st.size > MAX_DELIVERABLE_VERSION_HASH_BYTES) {
      const headOnlyDigest = hasher.copy().digest('hex');
      const tailStart = Math.max(headBytes, st.size - DELIVERABLE_VERSION_HASH_TAIL_BYTES);
      const tailBytes = st.size - tailStart;
      if (tailBytes > 0) {
        hasher.update(`\0tail:${tailStart}:${st.size}\0`);
        readRange(tailStart, tailBytes);
      }
      const headTailDigest = hasher.digest('hex');
      return {
        current: `${DELIVERABLE_VERSION_HASH_HEAD_TAIL_PREFIX}${headTailDigest}`,
        legacyHeadOnly: `${headOnlyDigest}:${st.size}`,
      };
    }
    return {
      current: hasher.digest('hex'),
      legacyHeadOnly: null,
    };
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close error
      }
    }
  }
}

export interface PreHashDeliverableOptions extends PreExtractDeliverableOptions {
  /** When set, skips reading/hashing files whose byte size on disk is `<= minSizeExclusiveBytes`. */
  readonly minSizeExclusiveBytes?: number;
}

function preHashDeliverableFileDetailedFromDisk(
  filePath: string,
  opts?: PreHashDeliverableOptions,
): BoundedDeliverableHashResult | null {
  if (!isHashableDeliverablePath(filePath)) return null;
  try {
    const roots =
      opts?.workspaceRoots !== undefined
        ? opts.workspaceRoots
        : collectDeliverableWorkspaceRoots(opts?.db, { env: opts?.env });
    let realPath: string;
    if (isRelativeDeliverablePath(filePath)) {
      const resolved = resolveRelativeDeliverablePath(filePath, { roots });
      if (!resolved) return null;
      realPath = resolved.realPath;
    } else {
      const resolvedAbs = resolveAuthorizedAbsoluteDeliverablePath(filePath, roots);
      if (!resolvedAbs) return null;
      realPath = resolvedAbs;
    }
    const st = fs.lstatSync(realPath);
    if (!st.isFile()) return null;
    if (opts?.minSizeExclusiveBytes !== undefined && st.size <= opts.minSizeExclusiveBytes) {
      return null;
    }
    return hashBoundedLocalFileSha256Detailed(realPath, { dev: st.dev, ino: st.ino });
  } catch {
    return null;
  }
}

/**
 * Computes a bounded raw-file SHA-256 content hash for ANY authorized local deliverable
 * (HTML, Markdown, PDF, images, binary, etc.) strictly OUTSIDE SQLite `BEGIN IMMEDIATE`.
 */
export function preHashDeliverableFileFromDisk(
  filePath: string,
  opts?: PreHashDeliverableOptions,
): string | null {
  return preHashDeliverableFileDetailedFromDisk(filePath, opts)?.current ?? null;
}

/**
 * Computes both the current `ht1:<sha256>` head+tail digest and legacy head-only digests for
 * authorized local files strictly larger than `32 MiB`, enabling lossless one-time migration
 * without swallowing genuine pre-restart edits.
 */
export function preHashOversizedDeliverableMigrationForPaths(
  filePaths: Iterable<string>,
  opts?: PreExtractDeliverableOptions,
): Map<string, OversizedDeliverableHashMigration | null> {
  const out = new Map<string, OversizedDeliverableHashMigration | null>();
  let cachedRoots: readonly string[] | undefined = opts?.workspaceRoots;
  for (const fp of filePaths) {
    if (!fp || out.has(fp)) continue;
    if (!isHashableDeliverablePath(fp)) {
      out.set(fp, null);
      continue;
    }
    if (cachedRoots === undefined) {
      cachedRoots = collectDeliverableWorkspaceRoots(opts?.db, { env: opts?.env });
    }
    const res = preHashDeliverableFileDetailedFromDisk(fp, {
      workspaceRoots: cachedRoots,
      env: opts?.env,
      minSizeExclusiveBytes: MAX_DELIVERABLE_VERSION_HASH_BYTES,
    });
    out.set(
      fp,
      res && res.legacyHeadOnly !== null
        ? {
            current: res.current,
            legacyHeadOnly: res.legacyHeadOnly,
          }
        : null,
    );
  }
  return out;
}

/**
 * Deduplicates `filePaths` and computes raw-file SHA-256 hashes for all authorized local
 * deliverable formats strictly OUTSIDE SQLite `BEGIN IMMEDIATE`.
 */
export function preHashDeliverableFilesForPaths(
  filePaths: Iterable<string>,
  opts?: PreHashDeliverableOptions,
): Map<string, string | null> {
  const out = new Map<string, string | null>();
  let cachedRoots: readonly string[] | undefined = opts?.workspaceRoots;
  for (const fp of filePaths) {
    if (!fp || out.has(fp)) continue;
    if (!isHashableDeliverablePath(fp)) {
      out.set(fp, null);
      continue;
    }
    if (cachedRoots === undefined) {
      cachedRoots = collectDeliverableWorkspaceRoots(opts?.db, { env: opts?.env });
    }
    out.set(
      fp,
      preHashDeliverableFileFromDisk(
        fp,
        cachedRoots !== undefined
          ? {
              workspaceRoots: cachedRoots,
              env: opts?.env,
              ...(opts?.minSizeExclusiveBytes !== undefined
                ? { minSizeExclusiveBytes: opts.minSizeExclusiveBytes }
                : {}),
            }
          : opts,
      ),
    );
  }
  return out;
}

async function hashBoundedLocalFileSha256DetailedAsync(
  realPath: string,
  expected: { dev: number; ino: number; size: number; mtimeMs: number },
): Promise<BoundedDeliverableHashResult | null> {
  let fh: fs.promises.FileHandle | null = null;
  try {
    fh = await fs.promises.open(realPath, getSafeReadOpenFlags());
    const st = await fh.stat();
    if (!st.isFile()) return null;
    if (
      st.dev !== expected.dev ||
      st.ino !== expected.ino ||
      st.size !== expected.size ||
      st.mtimeMs !== expected.mtimeMs
    ) {
      return null;
    }
    if (await isOpenedFdSensitiveOrVirtualLinux(fh.fd)) {
      return null;
    }
    const hasher = crypto.createHash('sha256');
    const buf = Buffer.allocUnsafe(Math.min(VERSION_HASH_CHUNK_BYTES, Math.max(1, st.size)));
    const readRange = async (startOffset: number, byteCount: number): Promise<boolean> => {
      let offset = startOffset;
      let remaining = byteCount;
      while (remaining > 0) {
        const toRead = Math.min(buf.length, remaining);
        const { bytesRead } = await fh!.read(buf, 0, toRead, offset);
        if (bytesRead <= 0) return false;
        hasher.update(buf.subarray(0, bytesRead));
        offset += bytesRead;
        remaining -= bytesRead;
      }
      return true;
    };
    const headBytes = Math.min(st.size, MAX_DELIVERABLE_VERSION_HASH_BYTES);
    if (headBytes > 0 && !(await readRange(0, headBytes))) {
      return null;
    }
    let result: BoundedDeliverableHashResult;
    if (st.size > MAX_DELIVERABLE_VERSION_HASH_BYTES) {
      const headOnlyDigest = hasher.copy().digest('hex');
      const tailStart = Math.max(headBytes, st.size - DELIVERABLE_VERSION_HASH_TAIL_BYTES);
      const tailBytes = st.size - tailStart;
      if (tailBytes > 0) {
        hasher.update(`\0tail:${tailStart}:${st.size}\0`);
        if (!(await readRange(tailStart, tailBytes))) {
          return null;
        }
      }
      const headTailDigest = hasher.digest('hex');
      result = {
        current: `${DELIVERABLE_VERSION_HASH_HEAD_TAIL_PREFIX}${headTailDigest}`,
        legacyHeadOnly: `${headOnlyDigest}:${st.size}`,
      };
    } else {
      result = {
        current: hasher.digest('hex'),
        legacyHeadOnly: null,
      };
    }
    // TOCTOU safety: verify file identity, size, and mtime did not mutate mid-read.
    const stAfter = await fh.stat();
    if (
      !stAfter.isFile() ||
      stAfter.dev !== st.dev ||
      stAfter.ino !== st.ino ||
      stAfter.size !== st.size ||
      stAfter.mtimeMs !== st.mtimeMs
    ) {
      return null;
    }
    return result;
  } catch {
    return null;
  } finally {
    if (fh !== null) {
      try {
        await fh.close();
      } catch {
        // ignore close error
      }
    }
  }
}

async function preHashDeliverableFileDetailedFromDiskAsync(
  filePath: string,
  opts?: PreHashDeliverableOptions,
): Promise<BoundedDeliverableHashResult | null> {
  if (!isHashableDeliverablePath(filePath)) return null;
  try {
    const roots =
      opts?.workspaceRoots !== undefined
        ? opts.workspaceRoots
        : collectDeliverableWorkspaceRoots(opts?.db, { env: opts?.env });
    let realPath: string;
    if (isRelativeDeliverablePath(filePath)) {
      const resolved = resolveRelativeDeliverablePath(filePath, { roots });
      if (!resolved) return null;
      realPath = resolved.realPath;
    } else {
      const resolvedAbs = resolveAuthorizedAbsoluteDeliverablePath(filePath, roots);
      if (!resolvedAbs) return null;
      realPath = resolvedAbs;
    }
    // Retry at most once if a concurrent writer changed size/mtime between lstat and post-read fstat.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const st = await fs.promises.lstat(realPath);
      if (!st.isFile()) return null;
      if (opts?.minSizeExclusiveBytes !== undefined && st.size <= opts.minSizeExclusiveBytes) {
        return null;
      }
      const hashed = await hashBoundedLocalFileSha256DetailedAsync(realPath, {
        dev: st.dev,
        ino: st.ino,
        size: st.size,
        mtimeMs: st.mtimeMs,
      });
      if (hashed !== null) return hashed;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Async companion to `preHashDeliverableFileFromDisk`: computes a bounded raw-file SHA-256
 * digest via chunked async I/O (`O_NOFOLLOW`, regular-file verification, `dev`/`ino`/`size`/`mtimeMs`
 * TOCTOU verification, 32 MiB head + 1 MiB tail cap) strictly OUTSIDE SQLite `BEGIN IMMEDIATE`.
 */
export async function preHashDeliverableFileFromDiskAsync(
  filePath: string,
  opts?: PreHashDeliverableOptions,
): Promise<string | null> {
  return (await preHashDeliverableFileDetailedFromDiskAsync(filePath, opts))?.current ?? null;
}

/**
 * Async companion to `preHashDeliverableFilesForPaths`: deduplicates `filePaths`, resolves
 * workspace roots synchronously once, and hashes authorized local deliverables with bounded
 * concurrency strictly OUTSIDE SQLite `BEGIN IMMEDIATE`.
 */
export async function preHashDeliverableFilesForPathsAsync(
  filePaths: Iterable<string>,
  opts?: PreHashDeliverableOptions,
): Promise<Map<string, string | null>> {
  const out = new Map<string, string | null>();
  const hashable: string[] = [];
  for (const fp of filePaths) {
    if (!fp || out.has(fp)) continue;
    if (!isHashableDeliverablePath(fp)) {
      out.set(fp, null);
      continue;
    }
    out.set(fp, null);
    hashable.push(fp);
  }
  if (hashable.length === 0) return out;
  const cachedRoots =
    opts?.workspaceRoots !== undefined
      ? opts.workspaceRoots
      : collectDeliverableWorkspaceRoots(opts?.db, { env: opts?.env });
  const resolvedOpts: PreHashDeliverableOptions = {
    workspaceRoots: cachedRoots,
    env: opts?.env,
    ...(opts?.minSizeExclusiveBytes !== undefined
      ? { minSizeExclusiveBytes: opts.minSizeExclusiveBytes }
      : {}),
  };
  await runWithBoundedConcurrency(hashable, PRE_IO_MAX_CONCURRENCY, async (fp) => {
    out.set(fp, await preHashDeliverableFileFromDiskAsync(fp, resolvedOpts));
  });
  return out;
}

// Called after publication (also on journal replay). Never resolve arbitrary
// historical paths from the imported index. Preserve excerpts for absent files.
export function reindexRestoredReports(db: DatabaseSync, root: string, paths: string[]): void {
  const stmts = getStmts(db);
  const pending = db.prepare('UPDATE deliverables SET content_mtime = NULL WHERE rowid = ?');
  const batch: DeliverableIndexInput[] = [];
  const flush = () => {
    runChunkInTx(db, () => {
      for (const row of batch) indexDeliverableInTx(db, row);
    });
    batch.length = 0;
  };
  for (const file of paths) {
    const canonical = stmts.selCanonicalDeliverableRowid.get(file);
    if (!canonical) continue;
    const row = stmts.selDeliverableRowByRowid?.get(canonical.rowid) as unknown as DeliverableDbRow | undefined;
    if (!row) continue;
    const body = preExtractDeliverableBodyFromDisk(file, { workspaceRoots: [root] });
    if (body) batch.push(toDeliverableIndexRow(row, body));
    else pending.run(row.rowid); // Allow the normal startup backfill to retry a failed read.
    if (batch.length >= 100) flush();
  }
  if (batch.length) flush();
}

type CachedSearchIndexStatements = ReturnType<typeof prepareSearchIndexStatements>;

interface PendingDeliverableBodyState {
  readonly committed: Map<number, boolean>;
  readonly txStack: Array<Map<number, boolean>>;
  readonly unscopedTx: Map<number, boolean>;
}

const stmtCache = new WeakMap<DatabaseSync, CachedSearchIndexStatements>();
const pendingDeliverableBodyState = new WeakMap<DatabaseSync, PendingDeliverableBodyState>();
let ftsShadowVacuumRepairHandler: ((dbFilePath: string) => void) | null = null;
const healingFtsDbs = new WeakSet<DatabaseSync>();

export function registerFtsShadowVacuumRepairHandler(handler: (dbFilePath: string) => void): void {
  ftsShadowVacuumRepairHandler = handler;
}

export function resetSearchIndexStmtCache(db: DatabaseSync): void {
  stmtCache.delete(db);
}

const DERIVED_FTS_TABLES = [
  'issues_fts_v2',
  'inbox_fts_v2',
  'messages_meta_fts_v2',
  'deliverables_fts_v3',
] as const;

const DERIVED_FTS_TRIGGERS = [
  'trg_issues_fts_v2_ad',
  'trg_inbox_fts_v2_ad',
  'trg_messages_meta_fts_v2_ad',
  'trg_deliverables_fts_v3_ad',
] as const;

const CORE_AUTHORITATIVE_TABLES = [
  'actors',
  'issues',
  'inbox',
  'messages_meta',
  'deliverables',
  'kernel_meta',
] as const;

export function isSqliteFtsCorruptCandidate(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { errcode?: unknown; code?: unknown; errstr?: unknown; message?: unknown };
  if (typeof e.errcode === 'number' && Number.isInteger(e.errcode) && e.errcode > 0) {
    return (e.errcode & 0xff) === 11;
  }
  if (typeof e.code === 'string' && /^SQLITE_CORRUPT(?:_|$)/i.test(e.code)) return true;
  const msg = typeof e.errstr === 'string' ? e.errstr : typeof e.message === 'string' ? e.message : '';
  return /\bSQLITE_CORRUPT(?:_VTAB)?\b|database disk image is malformed|fts5: corrupt/i.test(msg);
}

function isDerivedFtsTableOrShadow(name: string): boolean {
  return DERIVED_FTS_TABLES.some((fts) => name === fts || name.startsWith(`${fts}_`));
}

/**
 * Verifies that ONLY derived contentless FTS5 virtual tables are corrupted while all
 * authoritative base tables pass `PRAGMA quick_check(table)`, then drops, recreates,
 * and rebuilds the 4 FTS5 virtual tables in-place. Returns `false` fail-closed if no
 * FTS5 corruption is detected or if any base table is corrupt.
 */
export function tryHealCorruptDerivedFts(db: DatabaseSync): boolean {
  if (healingFtsDbs.has(db)) return false;
  healingFtsDbs.add(db);
  try {
    let corruptFtsDetected = false;
    for (const ftsTbl of DERIVED_FTS_TABLES) {
      if (!hasTable(db, ftsTbl)) continue;
      try {
        db.exec(`INSERT INTO ${ftsTbl}(${ftsTbl}) VALUES('integrity-check');`);
        if (hasTable(db, `${ftsTbl}_data`)) {
          const rows = db.prepare(`PRAGMA quick_check("${ftsTbl}_data")`).all() as Array<{ quick_check?: string }>;
          if (rows.length !== 1 || rows[0]?.quick_check !== 'ok') {
            corruptFtsDetected = true;
          }
        }
      } catch {
        corruptFtsDetected = true;
      }
    }
    if (!corruptFtsDetected) return false;

    // Fail-closed: ensure every authoritative base table B-tree is healthy before healing derived FTS5.
    const baseTables = new Set<string>();
    for (const core of CORE_AUTHORITATIVE_TABLES) {
      if (hasTable(db, core)) baseTables.add(core);
    }
    try {
      const masterRows = db
        .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`)
        .all() as Array<{ name?: unknown }>;
      for (const r of masterRows) {
        if (typeof r.name === 'string' && !isDerivedFtsTableOrShadow(r.name)) {
          baseTables.add(r.name);
        }
      }
    } catch {
      return false;
    }

    for (const tbl of baseTables) {
      try {
        const escaped = tbl.replaceAll('"', '""');
        const checkRows = db.prepare(`PRAGMA quick_check("${escaped}")`).all() as Array<{ quick_check?: string }>;
        if (checkRows.length !== 1 || checkRows[0]?.quick_check !== 'ok') {
          return false;
        }
      } catch {
        return false;
      }
    }

    resetSearchIndexStmtCache(db);
    for (const trg of DERIVED_FTS_TRIGGERS) {
      db.exec(`DROP TRIGGER IF EXISTS ${trg};`);
    }

    try {
      for (const ftsTbl of DERIVED_FTS_TABLES) {
        db.exec(`DROP TABLE IF EXISTS ${ftsTbl};`);
      }
    } catch (dropErr) {
      if (db.isTransaction || !ftsShadowVacuumRepairHandler) {
        return false;
      }
      const loc = db.location?.();
      if (!loc || loc === ':memory:' || !isSqliteFtsCorruptCandidate(dropErr)) {
        return false;
      }
      ftsShadowVacuumRepairHandler(loc);
    }

    db.exec(FTS5_LEXICAL_V2_DDL);
    resetSearchIndexStmtCache(db);

    if (db.isTransaction) {
      rebuildAllSearchIndexesInTx(db, { skipGraphRebuild: true });
    } else {
      db.exec('BEGIN IMMEDIATE');
      try {
        rebuildAllSearchIndexesInTx(db, { skipGraphRebuild: true });
        db.exec('COMMIT');
      } catch (rebuildErr) {
        try { db.exec('ROLLBACK'); } catch { /* ignore */ }
        throw rebuildErr;
      }
      try {
        flushPendingDeliverableBodies(db);
      } catch {
        // Non-fatal: pending rowids stay queued for retry
      }
    }
    return true;
  } catch {
    return false;
  } finally {
    healingFtsDbs.delete(db);
  }
}

function withFtsWriteSelfHeal<T>(db: DatabaseSync, fn: () => T): T {
  try {
    return fn();
  } catch (err) {
    if (isSqliteFtsCorruptCandidate(err) && tryHealCorruptDerivedFts(db)) {
      return fn();
    }
    throw err;
  }
}

function getPendingState(db: DatabaseSync): PendingDeliverableBodyState {
  let state = pendingDeliverableBodyState.get(db);
  if (!state) {
    state = {
      committed: new Map<number, boolean>(),
      txStack: [],
      unscopedTx: new Map<number, boolean>(),
    };
    pendingDeliverableBodyState.set(db, state);
  }
  return state;
}

function addPendingRowid(target: Map<number, boolean>, rowid: number, forceRefresh: boolean): void {
  target.set(rowid, forceRefresh || Boolean(target.get(rowid)));
}

function enqueuePendingDeliverableBodyRowid(
  db: DatabaseSync,
  rowid: number,
  forceRefresh = false,
): void {
  const state = getPendingState(db);
  if (state.txStack.length > 0) {
    addPendingRowid(state.txStack[state.txStack.length - 1]!, rowid, forceRefresh);
  } else if (db.isTransaction) {
    addPendingRowid(state.unscopedTx, rowid, forceRefresh);
  } else {
    addPendingRowid(state.committed, rowid, forceRefresh);
  }
}

function requeuePendingDeliverableBodyRowids(
  db: DatabaseSync,
  rowids: readonly number[],
  forceRefreshed?: ReadonlySet<number>,
): void {
  if (rowids.length === 0) return;
  const state = getPendingState(db);
  for (const rowid of rowids) {
    addPendingRowid(state.committed, rowid, Boolean(forceRefreshed?.has(rowid)));
  }
}

/**
 * Opens an isolated transaction-scoped bucket for deliverable `rowid`s enqueued during the
 * active SQLite transaction so a ROLLBACK discards ONLY this transaction's rowids without
 * wiping previously committed rowids waiting for retry.
 */
export function beginPendingDeliverableBodyTx(db: DatabaseSync): void {
  getPendingState(db).txStack.push(new Map<number, boolean>());
}

/**
 * Promotes deliverable `rowid`s enqueued during the active transaction scope into the committed queue.
 */
export function commitPendingDeliverableBodyTx(db: DatabaseSync): void {
  const state = pendingDeliverableBodyState.get(db);
  if (!state) return;
  const top = state.txStack.pop();
  if (state.txStack.length > 0) {
    if (top) {
      const parent = state.txStack[state.txStack.length - 1]!;
      for (const [rowid, force] of top) addPendingRowid(parent, rowid, force);
    }
    return;
  }
  if (top) {
    for (const [rowid, force] of top) addPendingRowid(state.committed, rowid, force);
  }
  for (const [rowid, force] of state.unscopedTx) addPendingRowid(state.committed, rowid, force);
  state.unscopedTx.clear();
}

/**
 * Discards ONLY deliverable `rowid`s (and their `forceRefresh` flags) enqueued during the
 * rolled-back transaction scope, preserving previously committed `rowid`s awaiting retry.
 */
export function rollbackPendingDeliverableBodyTx(db: DatabaseSync): void {
  const state = pendingDeliverableBodyState.get(db);
  if (!state) return;
  if (state.txStack.length > 0) {
    state.txStack.pop();
  } else {
    state.unscopedTx.clear();
  }
}

/**
 * Returns the number of deliverable `rowid`s currently queued for post-commit FTS v3 body extraction.
 */
export function getPendingDeliverableBodyCount(db: DatabaseSync): number {
  const state = pendingDeliverableBodyState.get(db);
  if (!state) return 0;
  if (state.txStack.length === 0 && state.unscopedTx.size === 0) {
    return state.committed.size;
  }
  const union = new Set<number>(state.committed.keys());
  for (const rowid of state.unscopedTx.keys()) union.add(rowid);
  for (const frame of state.txStack) {
    for (const rowid of frame.keys()) union.add(rowid);
  }
  return union.size;
}

const DELIVERABLE_ISSUE_PATH_RE = /deliverables[\\/](I\d+)[\\/]/gi;
const DELIVERABLE_WIKILINK_RE = /!?\[\[([^\]|\r\n]+?)(?:\|[^\]\r\n]*)?\]\]/g;

function computeDeliverableFtsMetaSig(
  normTitle: string,
  normRefOrPath: string,
  normSourceId: string,
): string {
  return crypto
    .createHash('sha256')
    .update(`${normTitle}\0${normRefOrPath}\0${normSourceId}`)
    .digest('hex')
    .slice(0, 16);
}

function isDeliverableFtsMetaStale(
  stmts: CachedSearchIndexStatements,
  rowid: number,
  rawTitle: string,
  normTitle: string,
  metaSig: string,
): boolean {
  const stored = stmts.selDeliverableFtsMeta?.get(rowid) as { meta_sig?: string } | undefined;
  if (stored?.meta_sig !== undefined) {
    return stored.meta_sig !== metaSig;
  }
  // Legacy pre-upgrade row without deliverables_fts_meta: probe contentless FTS5 `title` column.
  if (normTitle.length > 0 && stmts.selDeliverableFtsV3TitleMatch) {
    const titlePlan = buildLexicalFtsQueryPlan(rawTitle, { fixed: true });
    if (titlePlan.exactQuery) {
      try {
        const hit = stmts.selDeliverableFtsV3TitleMatch.get(rowid, `title : (${titlePlan.exactQuery})`);
        return !hit;
      } catch {
        return false;
      }
    }
  }
  return false;
}

/**
 * Pure-SQL (zero disk I/O) tx-safe helper that enqueues existing active canonical deliverables
 * referenced by an internal worker/coordinator inbox message (`refId`, `deliverables/Ixxxx/...`,
 * or `[[path]]`) for post-commit `mtime`-checked FTS5 refresh via `flushPendingDeliverableBodies`.
 */
export function enqueueExistingDeliverablesRefreshInTx(
  db: DatabaseSync,
  params: { issueId?: string | null; text?: string | null },
): number {
  const issueIds = new Set<string>();
  const ref = params.issueId?.trim();
  if (ref && /^I\d+$/i.test(ref)) {
    issueIds.add(`I${ref.slice(1)}`);
  }
  const text = params.text ?? '';
  if (text) {
    DELIVERABLE_ISSUE_PATH_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = DELIVERABLE_ISSUE_PATH_RE.exec(text)) !== null) {
      issueIds.add(`I${m[1]!.slice(1)}`);
      if (issueIds.size >= 10) break;
    }
  }
  const linkPaths = new Set<string>();
  if (text && text.includes('[[')) {
    DELIVERABLE_WIKILINK_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = DELIVERABLE_WIKILINK_RE.exec(text)) !== null) {
      const p = m[1]!.trim();
      if (p) {
        linkPaths.add(p);
        if (linkPaths.size >= 20) break;
      }
    }
  }
  if (issueIds.size === 0 && linkPaths.size === 0) return 0;

  const stmts = getStmts(db);
  if (!stmts.selActiveDeliverablesByIssue || !stmts.selActiveDeliverableByPath) return 0;

  const enqueued = new Set<number>();
  const enqueuePath = (filePath: string) => {
    if (!isIndexableDeliverablePath(filePath)) return;
    const canonicalRowid = Number(
      (stmts.selCanonicalDeliverableRowid.get(filePath) as { rowid?: number | null } | undefined)?.rowid ?? 0,
    );
    if (canonicalRowid > 0 && !enqueued.has(canonicalRowid)) {
      enqueued.add(canonicalRowid);
      enqueuePendingDeliverableBodyRowid(db, canonicalRowid, false);
    }
  };

  for (const id of issueIds) {
    const rows = stmts.selActiveDeliverablesByIssue.all(id) as Array<{ file_path: string }>;
    for (const r of rows) enqueuePath(r.file_path);
  }
  for (const p of linkPaths) {
    const row = stmts.selActiveDeliverableByPath.get(p) as { file_path?: string } | undefined;
    if (row?.file_path) enqueuePath(row.file_path);
  }
  return enqueued.size;
}

/**
 * Drains queued deliverable `rowid`s recorded during write transactions, performs ALL
 * filesystem stat/read/HTML extraction strictly OUTSIDE `BEGIN IMMEDIATE` (deduplicated
 * by unique `file_path`), and commits the pure-memory `deliverables` metadata and
 * `deliverables_fts_v3` updates in a fast `<1ms` transaction.
 *
 * If querying `deliverables` or committing the FTS update throws, all un-flushed `rowids`
 * are re-enqueued back into `pendingDeliverableBodyRowids` (merged with any newly queued IDs)
 * before rethrowing so queued bodies are never lost.
 */
export function flushPendingDeliverableBodies(
  db: DatabaseSync,
  opts?: {
    extractBody?: (filePath: string) => PreExtractedDeliverableBody | null;
  },
): number {
  if (db.isTransaction) return 0;
  const state = pendingDeliverableBodyState.get(db);
  if (!state) return 0;
  if (state.unscopedTx.size > 0) {
    for (const [rowid, force] of state.unscopedTx) addPendingRowid(state.committed, rowid, force);
    state.unscopedTx.clear();
  }
  if (state.committed.size === 0) return 0;
  const rowids: number[] = [];
  const batchForceRefresh = new Set<number>();
  for (const [rid, force] of state.committed) {
    rowids.push(rid);
    if (force) batchForceRefresh.add(rid);
  }
  state.committed.clear();

  try {
    const stmts = getStmts(db);
    if (!stmts.delDeliverableFtsV3 || !stmts.insDeliverableFtsV3) return 0;

    interface PendingDelivRow {
      rowid: number;
      source_kind: string;
      source_id: string;
      file_n: number;
      file_path: string;
      file_name: string;
      from_actor: string;
      title: string;
      content_mtime: number | null;
      content_excerpt: string | null;
    }

    const rows: PendingDelivRow[] = [];
    const CHUNK_SIZE = 400;
    for (let i = 0; i < rowids.length; i += CHUNK_SIZE) {
      const chunk = rowids.slice(i, i + CHUNK_SIZE);
      const placeholders = chunk.map(() => '?').join(', ');
      const fetched = db
        .prepare(
          `SELECT rowid, source_kind, source_id, file_n, file_path, file_name, from_actor, title, content_mtime, content_excerpt
           FROM deliverables
           WHERE rowid IN (${placeholders})`,
        )
        .all(...chunk) as unknown as PendingDelivRow[];
      rows.push(...fetched);
    }
    if (rows.length === 0) return 0;

    const existingV3BodyByRowid = new Map<number, string>();
    if (!stmts.isContentlessV3 && stmts.selDeliverableFtsV3Body) {
      for (const r of rows) {
        const rid = Number(r.rowid);
        const v3Row = stmts.selDeliverableFtsV3Body.get(rid) as { body?: string } | undefined;
        if (v3Row !== undefined) {
          existingV3BodyByRowid.set(rid, v3Row.body ?? '');
        }
      }
    }

    const rowsByPath = new Map<string, PendingDelivRow[]>();
    for (const r of rows) {
      let list = rowsByPath.get(r.file_path);
      if (!list) {
        list = [];
        rowsByPath.set(r.file_path, list);
      }
      list.push(r);
    }

    const isRowFresh = (r: PendingDelivRow, targetMtimeMs: number): boolean => {
      const rid = Number(r.rowid);
      if (batchForceRefresh.has(rid)) return false;
      const cachedMtime =
        r.content_mtime !== null && r.content_mtime !== undefined ? Number(r.content_mtime) : null;
      if (cachedMtime === null || cachedMtime !== targetMtimeMs) return false;
      if (stmts.isContentlessV3) {
        return true;
      }
      const v3Body = existingV3BodyByRowid.get(rid);
      if (v3Body === undefined) return false;
      return v3Body.length > 0 || r.content_excerpt === '';
    };

    const rowsToUpdate: Array<{ row: PendingDelivRow; preExtracted: PreExtractedDeliverableBody | null }> = [];
    const customExtract = opts?.extractBody;
    let cachedWorkspaceRoots: string[] | undefined;

    const enqueueStaleMetadataRowsWhenFileMissing = (targetRows: readonly PendingDelivRow[]) => {
      for (const r of targetRows) {
        const rid = Number(r.rowid);
        const refOrPath = [r.file_name, r.file_path, r.from_actor].filter(Boolean).join(' ');
        const normTitle = normalizeSearchIndexText(r.title ?? '');
        const normRefOrPath = normalizeSearchIndexText(refOrPath);
        const normSourceId = normalizeSearchIndexText(r.source_id ?? '');
        const metaSig = computeDeliverableFtsMetaSig(normTitle, normRefOrPath, normSourceId);
        if (isDeliverableFtsMetaStale(stmts, rid, r.title ?? '', normTitle, metaSig)) {
          rowsToUpdate.push({ row: r, preExtracted: null });
        }
      }
    };

    for (const [filePath, group] of rowsByPath) {
      const canonicalRowid = Number(
        (stmts.selCanonicalDeliverableRowid.get(filePath) as { rowid?: number | null } | undefined)?.rowid ?? 0,
      );
      let canonicalInGroup = group.find((r) => Number(r.rowid) === canonicalRowid);
      if (!canonicalInGroup && canonicalRowid > 0) {
        canonicalInGroup = stmts.selDeliverableRowByRowid?.get(canonicalRowid) as PendingDelivRow | undefined;
      }
      const targetRows = canonicalInGroup ? [canonicalInGroup] : group;

      if (customExtract) {
        const preExtracted = customExtract(filePath);
        if (!preExtracted) {
          enqueueStaleMetadataRowsWhenFileMissing(targetRows);
          continue;
        }
        for (const r of targetRows) {
          if (isRowFresh(r, preExtracted.mtimeMs)) continue;
          rowsToUpdate.push({ row: r, preExtracted });
        }
        continue;
      }

      if (cachedWorkspaceRoots === undefined) {
        cachedWorkspaceRoots = collectDeliverableWorkspaceRoots(db);
      }
      const diskStat = statIndexableDeliverableFile(
        filePath,
        cachedWorkspaceRoots !== undefined ? { workspaceRoots: cachedWorkspaceRoots } : { db },
      );
      if (!diskStat) {
        enqueueStaleMetadataRowsWhenFileMissing(targetRows);
        continue;
      }

      const needyRows = targetRows.filter((r) => !isRowFresh(r, diskStat.mtimeMs));
      if (needyRows.length === 0) continue;

      const preExtracted = extractDeliverableBodyFromDisk(diskStat);
      if (!preExtracted) {
        enqueueStaleMetadataRowsWhenFileMissing(needyRows);
        continue;
      }
      for (const r of needyRows) {
        rowsToUpdate.push({ row: r, preExtracted });
      }
    }

    if (rowsToUpdate.length === 0) return 0;

    runChunkInTx(db, () => {
      for (const { row, preExtracted } of rowsToUpdate) {
        indexDeliverableInTx(db, toDeliverableIndexRow(row, preExtracted));
      }
    });
    return rowsToUpdate.length;
  } catch (err) {
    requeuePendingDeliverableBodyRowids(db, rowids, batchForceRefresh);
    throw err;
  }
}

function prepareDeliverableV3Statements(db: DatabaseSync) {
  const v3Tbl = db
    .prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'deliverables_fts_v3' LIMIT 1`)
    .get() as { sql?: string } | undefined;
  const isContentlessV3 =
    typeof v3Tbl?.sql === 'string' && /content\s*=\s*['"]['"]/i.test(v3Tbl.sql);
  return {
    isContentlessV3,
    selDeliverableRowByRowid: tryPrepare(
      db,
      `SELECT rowid, source_kind, source_id, file_n, file_path, file_name, from_actor, title, content_mtime, content_hash, content_excerpt
       FROM deliverables WHERE rowid = ?`,
    ),
    delDeliverableFtsV3: tryPrepare(db, `DELETE FROM deliverables_fts_v3 WHERE rowid = ?`),
    insDeliverableFtsV3: tryPrepare(
      db,
      `INSERT INTO deliverables_fts_v3 (rowid, title, ref_or_path, issue_id, body) VALUES (?, ?, ?, ?, ?)`,
    ),
    selDeliverableFtsV3Exists: tryPrepare(db, `SELECT 1 AS ok FROM deliverables_fts_v3 WHERE rowid = ? LIMIT 1`),
    selDeliverableFtsV3TitleMatch: tryPrepare(
      db,
      `SELECT 1 AS ok FROM deliverables_fts_v3 WHERE rowid = ? AND deliverables_fts_v3 MATCH ? LIMIT 1`,
    ),
    selDeliverableFtsMeta: tryPrepare(db, `SELECT meta_sig FROM deliverables_fts_meta WHERE rowid = ? LIMIT 1`),
    upsertDeliverableFtsMeta: tryPrepare(
      db,
      `INSERT INTO deliverables_fts_meta (rowid, meta_sig) VALUES (?, ?)
       ON CONFLICT(rowid) DO UPDATE SET meta_sig = excluded.meta_sig`,
    ),
    selActiveDeliverablesByIssue: tryPrepare(
      db,
      `SELECT file_path FROM deliverables WHERE source_kind = 'issue' AND source_id = ? AND removed_from_source = 0`,
    ),
    selActiveDeliverableByPath: tryPrepare(
      db,
      `SELECT file_path FROM deliverables WHERE file_path = ? AND removed_from_source = 0 LIMIT 1`,
    ),
    selDeliverableFtsV3Body: isContentlessV3
      ? null
      : tryPrepare(db, `SELECT body FROM deliverables_fts_v3 WHERE rowid = ?`),
    selDeliverableContentMeta: tryPrepare(
      db,
      `SELECT content_mtime, content_hash, content_excerpt FROM deliverables WHERE rowid = ?`,
    ),
    updDeliverableContentMeta: tryPrepare(
      db,
      `UPDATE deliverables SET content_mtime = ?, content_hash = ?, content_excerpt = ? WHERE rowid = ?`,
    ),
    updDeliverableHashAndExcerpt: tryPrepare(
      db,
      `UPDATE deliverables SET content_hash = ?, content_excerpt = ? WHERE rowid = ?`,
    ),
    updDeliverableSiblingsHashAndExcerpt: tryPrepare(
      db,
      `UPDATE deliverables SET content_hash = ?, content_excerpt = ? WHERE file_path = ? AND rowid != ?`,
    ),
  };
}

function prepareSearchGraphStatements(db: DatabaseSync) {
  return {
    selIssueGraphMeta: tryPrepare(
      db,
      `SELECT parent_id, status, created_at, updated_at, meta FROM issues WHERE rowid = ?`,
    ),
    selInboxGraphMeta: tryPrepare(
      db,
      `SELECT created_at FROM inbox WHERE seq = ?`,
    ),
    selMessageGraphMeta: tryPrepare(
      db,
      `SELECT created_at FROM messages_meta WHERE rowid = ?`,
    ),
    selDeliverableGraphMeta: tryPrepare(
      db,
      `SELECT at, removed_from_source, content_excerpt FROM deliverables WHERE rowid = ?`,
    ),
    selExistingSrcEdgeValidAt: tryPrepare(
      db,
      `SELECT dst_kind, dst_id, edge_type, valid_at FROM search_edges WHERE src_kind = ? AND src_id = ?`,
    ),
    delEdgesForSrc: tryPrepare(
      db,
      `DELETE FROM search_edges WHERE src_kind = ? AND src_id = ? AND edge_type != 'supersedes'`,
    ),
    delSupersedesEdgesForDst: tryPrepare(
      db,
      `DELETE FROM search_edges WHERE dst_kind = ? AND dst_id = ? AND edge_type = 'supersedes'`,
    ),
    delIssueNonDepEdges: tryPrepare(
      db,
      `DELETE FROM search_edges WHERE src_kind = 'issue' AND src_id = ? AND edge_type NOT IN ('blocked_by', 'supersedes')`,
    ),
    delDeliverableContentEdges: tryPrepare(
      db,
      `DELETE FROM search_edges WHERE src_kind = 'deliverable' AND src_id = ? AND edge_type != 'deliverable_of'`,
    ),
    upsertSearchEdge: tryPrepare(
      db,
      `INSERT INTO search_edges (
         src_kind, src_id, dst_kind, dst_id, edge_type, weight, valid_at, invalid_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(src_kind, src_id, dst_kind, dst_id, edge_type) DO UPDATE SET
         weight = MAX(search_edges.weight, excluded.weight),
         valid_at = excluded.valid_at,
         invalid_at = excluded.invalid_at,
         updated_at = excluded.updated_at`,
    ),
    upsertSearchTemporal: tryPrepare(
      db,
      `INSERT INTO search_temporal (
         entity_kind, entity_id, valid_at, invalid_at, updated_at
       ) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(entity_kind, entity_id) DO UPDATE SET
         valid_at = excluded.valid_at,
         invalid_at = excluded.invalid_at,
         updated_at = excluded.updated_at`,
    ),
  };
}

function getStmts(db: DatabaseSync): CachedSearchIndexStatements {
  const cached = stmtCache.get(db);
  if (cached) {
    if (!cached.insDeliverableFtsV3 || !cached.updDeliverableContentMeta) {
      Object.assign(cached, prepareDeliverableV3Statements(db));
    }
    if (!cached.upsertSearchEdge || !cached.upsertSearchTemporal) {
      Object.assign(cached, prepareSearchGraphStatements(db));
    }
    if (!cached.selIssueCloseSummaries) {
      cached.selIssueCloseSummaries = tryPrepare(
        db,
        `SELECT summary FROM issue_close_events WHERE issue_id = ? AND summary != '' ORDER BY created_at ASC, id ASC`,
      );
    }
    return cached;
  }
  const statements = prepareSearchIndexStatements(db);
  stmtCache.set(db, statements);
  return statements;
}

function prepareSearchIndexStatements(db: DatabaseSync) {
  const v3 = prepareDeliverableV3Statements(db);
  const g = prepareSearchGraphStatements(db);
  return {
    selIssueRowid: db.prepare(`SELECT rowid FROM issues WHERE id = ?`),
    selIssueById: db.prepare(`SELECT rowid, id, title, body FROM issues WHERE id = ?`),
    delIssueFts: db.prepare(`DELETE FROM issues_fts_v2 WHERE rowid = ?`),
    insIssueFts: db.prepare(
      `INSERT INTO issues_fts_v2 (rowid, id, title, body) VALUES (?, ?, ?, ?)`,
    ),
    selIssueCloseSummaries: tryPrepare(
      db,
      `SELECT summary FROM issue_close_events WHERE issue_id = ? AND summary != '' ORDER BY created_at ASC, id ASC`,
    ),

    delInboxFts: db.prepare(`DELETE FROM inbox_fts_v2 WHERE rowid = ?`),
    insInboxFts: db.prepare(
      `INSERT INTO inbox_fts_v2 (rowid, sender_id, target_actor_id, ref_id, kind, text) VALUES (?, ?, ?, ?, ?, ?)`,
    ),

    selMessageRowid: db.prepare(`SELECT rowid FROM messages_meta WHERE id = ?`),
    delMessageFts: db.prepare(`DELETE FROM messages_meta_fts_v2 WHERE rowid = ?`),
    insMessageFts: db.prepare(
      `INSERT INTO messages_meta_fts_v2 (rowid, id, kind, actor_id, text) VALUES (?, ?, ?, ?, ?)`,
    ),

    selDeliverableRowid: db.prepare(
      `SELECT rowid FROM deliverables WHERE source_kind = ? AND source_id = ? AND file_n = ? AND file_path = ?`,
    ),
    selCanonicalDeliverableRowid:
      tryPrepare(
        db,
        `SELECT rowid FROM deliverables WHERE file_path = ? ORDER BY removed_from_source ASC, rowid ASC LIMIT 1`,
      ) ?? db.prepare(`SELECT MIN(rowid) AS rowid FROM deliverables WHERE file_path = ?`),
    ...v3,
    ...g,
  };
}

function parseJsonObj(raw: string | Record<string, unknown> | null | undefined): Record<string, unknown> {
  if (!raw) return {};
  if (typeof raw === 'object') return Array.isArray(raw) ? {} : raw;
  return parseJsonObject(raw);
}

/**
 * Extracts indexable text from an `inbox.payload` JSON string or object.
 * Skips carbon-copy (`cc: 1` / `cc: true`) duplicates and excluded system noise kinds.
 */
export function extractInboxIndexText(
  kind: string,
  payload: string | Record<string, unknown> | null | undefined,
): { indexable: boolean; text: string } {
  const text = inboxFtsSourceText(kind, payload);
  return { indexable: text.length > 0, text: text.slice(0, INBOX_FTS_MAX_CHARS) };
}

/**
 * Extracts combined indexable text for `messages_meta` (summary + `meta.content` / `meta.text`,
 * bounded at `MESSAGES_META_FTS_SUMMARY_MAX_CHARS` / `MESSAGES_META_FTS_CONTENT_MAX_CHARS`),
 * excluding tool/command/note-files rows.
 */
export function extractMessageMetaIndexText(
  role: string,
  kind: string,
  summary: string | null | undefined,
  meta: string | Record<string, unknown> | null | undefined,
): { indexable: boolean; text: string } {
  if (role === 'tool' || EXCLUDED_MESSAGE_KIND_SET.has(kind)) {
    return { indexable: false, text: '' };
  }
  const { topicText, summaryText, contentText } = messageMetaFtsSourceTexts(summary, meta);
  const topicPart = topicText.slice(0, 512).trim();
  const sumPart = summaryText.slice(0, MESSAGES_META_FTS_SUMMARY_MAX_CHARS).trim();
  const contentPart = contentText.slice(0, MESSAGES_META_FTS_CONTENT_MAX_CHARS).trim();

  let combined = '';
  if (sumPart && contentPart) {
    if (contentPart.startsWith(sumPart)) {
      combined = contentPart;
    } else if (sumPart.startsWith(contentPart)) {
      combined = sumPart;
    } else {
      combined = `${sumPart}\n${contentPart}`;
    }
  } else {
    combined = contentPart || sumPart;
  }
  if (topicPart && combined !== topicPart && !combined.startsWith(topicPart)) {
    combined = combined ? `${topicPart}\n${combined}` : topicPart;
  }

  return {
    indexable: combined.length > 0,
    text: combined,
  };
}

const ISSUE_ID_TOKEN_RE = /^I\d+$/i;
const NOTE_ID_TOKEN_RE = /^note\d+$/i;

function normalizeIssueRefId(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!ISSUE_ID_TOKEN_RE.test(trimmed)) return null;
  return `I${trimmed.slice(1)}`;
}

function normalizeNoteRefId(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!NOTE_ID_TOKEN_RE.test(trimmed)) return null;
  return `note${trimmed.slice(4)}`;
}

function loadExistingSrcEdgeValidAt(
  stmts: CachedSearchIndexStatements,
  srcKind: SearchGraphEntityKind,
  srcId: string,
): Map<string, number> {
  const map = new Map<string, number>();
  if (!stmts.selExistingSrcEdgeValidAt) return map;
  const rows = stmts.selExistingSrcEdgeValidAt.all(srcKind, srcId) as Array<{
    dst_kind: string;
    dst_id: string;
    edge_type: string;
    valid_at: number;
  }>;
  for (const r of rows) {
    map.set(`${r.edge_type}:${r.dst_kind}:${r.dst_id}`, Number(r.valid_at ?? 0));
  }
  return map;
}

function loadIssueCloseSummaryText(stmts: CachedSearchIndexStatements, issueId: string): string {
  if (!stmts.selIssueCloseSummaries || !issueId) return '';
  try {
    const rows = stmts.selIssueCloseSummaries.all(issueId) as Array<{ summary?: string | null }>;
    if (rows.length === 0) return '';
    const seen = new Set<string>();
    const parts: string[] = [];
    for (const r of rows) {
      const s = typeof r.summary === 'string' ? r.summary.trim() : '';
      if (!s || seen.has(s)) continue;
      seen.add(s);
      parts.push(s);
    }
    return parts.join('\n');
  } catch {
    return '';
  }
}

function loadAllIssueCloseSummariesMap(db: DatabaseSync): Map<string, string> {
  const byIssue = new Map<string, string[]>();
  try {
    for (const raw of db
      .prepare(
        `SELECT issue_id, summary FROM issue_close_events WHERE summary != '' ORDER BY created_at ASC, id ASC`,
      )
      .iterate()) {
      const r = raw as { issue_id: string; summary: string };
      const s = typeof r.summary === 'string' ? r.summary.trim() : '';
      if (!r.issue_id || !s) continue;
      let list = byIssue.get(r.issue_id);
      if (!list) {
        list = [];
        byIssue.set(r.issue_id, list);
      }
      if (!list.includes(s)) list.push(s);
    }
  } catch {
    return new Map();
  }
  const out = new Map<string, string>();
  for (const [id, parts] of byIssue) {
    out.set(id, parts.join('\n'));
  }
  return out;
}

function combineIssueBodyWithCloseSummary(body: string, closeSummary: string): string {
  if (!closeSummary) return body;
  return body ? `${body}\n${closeSummary}` : closeSummary;
}

function isGraphIndexableInboxRow(kind: string, senderId: string): boolean {
  const normKind = (kind ?? '').trim().toLowerCase();
  if (normKind === 'issue_say') return true;
  if (normKind === 'user_message' && isTrustedOwnerSenderId(senderId)) return true;
  return false;
}

function syncInboxGraphInTx(
  stmts: CachedSearchIndexStatements,
  rowid: number,
  row: InboxIndexInput,
  text: string,
): void {
  if (!stmts.upsertSearchEdge || !stmts.delEdgesForSrc) return;
  const srcId = `inbox:${rowid}`;
  stmts.delEdgesForSrc.run('inbox', srcId);
  if (!text || !isGraphIndexableInboxRow(row.kind, row.senderId)) return;

  const metaRow = stmts.selInboxGraphMeta?.get(rowid) as { created_at: number } | undefined;
  const createdAt = Number(metaRow?.created_at ?? 0);
  const now = createdAt > 0 ? createdAt : Date.now();
  const ownerBoost = isTrustedOwnerSenderId(row.senderId) ? 0.05 : 0;

  const refIssueId = normalizeIssueRefId(row.refId);
  if (refIssueId) {
    stmts.upsertSearchEdge.run(
      'inbox',
      srcId,
      'issue',
      refIssueId,
      'mentions_issue',
      0.95 + ownerBoost,
      createdAt,
      null,
      now,
    );
  }

  const refs = extractDeterministicGraphRefs(text, {
    selfKind: 'inbox',
    selfId: srcId,
  });
  for (const ref of refs) {
    stmts.upsertSearchEdge.run(
      'inbox',
      srcId,
      ref.dstKind,
      ref.dstId,
      ref.edgeType,
      ref.weight + ownerBoost,
      createdAt,
      null,
      now,
    );
  }
}

function syncIssueGraphAndTemporalInTx(
  stmts: CachedSearchIndexStatements,
  rowid: number,
  row: IssueIndexInput,
  preserveCreationValidAt = false,
  preloadedCloseSummary?: string,
): void {
  if (!stmts.upsertSearchEdge || !stmts.upsertSearchTemporal || !stmts.delIssueNonDepEdges) return;
  const metaRow = stmts.selIssueGraphMeta?.get(rowid) as
    | {
        parent_id: string | null;
        status: string;
        created_at: number;
        updated_at: number;
        meta: string;
      }
    | undefined;
  const createdAt = Number(metaRow?.created_at ?? 0);
  const updatedAt = Number(metaRow?.updated_at ?? createdAt);
  const status = metaRow?.status ?? 'todo';
  const metaObj = parseJsonObj(metaRow?.meta);
  const interval = extractIssueTemporalInterval(createdAt, updatedAt, status, metaObj);
  const now = updatedAt > 0 ? updatedAt : Date.now();

  stmts.upsertSearchTemporal.run(
    'issue',
    row.id,
    interval.validAt,
    interval.invalidAt,
    now,
  );

  const prevValidAt = preserveCreationValidAt
    ? null
    : loadExistingSrcEdgeValidAt(stmts, 'issue', row.id);
  const resolveEdgeValidAt = (edgeType: string, dstKind: string, dstId: string): number => {
    if (preserveCreationValidAt) return interval.validAt;
    const prev = prevValidAt?.get(`${edgeType}:${dstKind}:${dstId}`);
    return prev !== undefined ? prev : now;
  };

  stmts.delIssueNonDepEdges.run(row.id);

  const parentId = normalizeIssueRefId(metaRow?.parent_id);
  if (parentId && parentId !== row.id) {
    stmts.upsertSearchEdge.run(
      'issue',
      row.id,
      'issue',
      parentId,
      'child_of',
      1.35,
      resolveEdgeValidAt('child_of', 'issue', parentId),
      interval.invalidAt,
      now,
    );
  }

  const metaNoteId = normalizeNoteRefId(metaObj.note);
  if (metaNoteId) {
    stmts.upsertSearchEdge.run(
      'issue',
      row.id,
      'note',
      metaNoteId,
      'mentions_note',
      1.05,
      resolveEdgeValidAt('mentions_note', 'note', metaNoteId),
      interval.invalidAt,
      now,
    );
  }

  const closeSummary =
    preloadedCloseSummary !== undefined
      ? preloadedCloseSummary
      : loadIssueCloseSummaryText(stmts, row.id);
  const graphText = [row.title ?? '', row.body ?? '', closeSummary].filter(Boolean).join('\n');
  const refs = extractDeterministicGraphRefs(graphText, {
    selfKind: 'issue',
    selfId: row.id,
  });
  for (const ref of refs) {
    stmts.upsertSearchEdge.run(
      'issue',
      row.id,
      ref.dstKind,
      ref.dstId,
      ref.edgeType,
      ref.weight,
      resolveEdgeValidAt(ref.edgeType, ref.dstKind, ref.dstId),
      interval.invalidAt,
      now,
    );
  }
}

/**
 * Synchronizes `search_temporal` and `search_edges` for an existing issue without re-writing
 * its FTS5 posting list (used when status, parent_id, or meta changes while title/body are unchanged).
 */
export function syncIssueGraphAndTemporalByIdInTx(db: DatabaseSync, row: IssueIndexInput): void {
  const stmts = getStmts(db);
  const rowid =
    row.rowid ??
    Number((stmts.selIssueRowid.get(row.id) as { rowid?: number } | undefined)?.rowid ?? 0);
  if (!rowid) return;
  syncIssueGraphAndTemporalInTx(stmts, rowid, row, false);
}

function syncNoteGraphAndTemporalInTx(
  stmts: CachedSearchIndexStatements,
  rowid: number,
  row: MessageMetaIndexInput,
  text: string,
): void {
  if (row.kind !== 'note' && row.kind !== 'compact') return;
  if (!stmts.upsertSearchEdge || !stmts.upsertSearchTemporal || !stmts.delEdgesForSrc) return;
  const metaRow = stmts.selMessageGraphMeta?.get(rowid) as { created_at: number } | undefined;
  const createdAt = Number(metaRow?.created_at ?? 0);
  const metaObj = parseJsonObj(row.meta);
  const interval = extractNoteTemporalInterval(createdAt, metaObj);
  const now = interval.invalidAt ?? (createdAt > 0 ? createdAt : Date.now());

  const canonicalSupersededBy = interval.supersededBy
    ? normalizeIssueRefId(interval.supersededBy) ??
      normalizeNoteRefId(interval.supersededBy) ??
      interval.supersededBy
    : null;

  stmts.upsertSearchTemporal.run(
    'note',
    row.id,
    interval.validAt,
    interval.invalidAt,
    now,
  );
  stmts.delEdgesForSrc.run('note', row.id);
  stmts.delSupersedesEdgesForDst?.run('note', row.id);

  // Explicit metadata links: meta.issue, meta.about, meta.sources, meta.supersededBy
  const addMetaTarget = (raw: unknown, weight: number) => {
    const issueId = normalizeIssueRefId(raw);
    if (issueId) {
      stmts.upsertSearchEdge!.run(
        'note',
        row.id,
        'issue',
        issueId,
        'mentions_issue',
        weight,
        interval.validAt,
        interval.invalidAt,
        now,
      );
      return;
    }
    const noteId = normalizeNoteRefId(raw);
    if (noteId && noteId !== row.id) {
      stmts.upsertSearchEdge!.run(
        'note',
        row.id,
        'note',
        noteId,
        'mentions_note',
        weight,
        interval.validAt,
        interval.invalidAt,
        now,
      );
    }
  };
  addMetaTarget(metaObj.issue, 1.15);
  addMetaTarget(metaObj.about, 1.1);
  if (Array.isArray(metaObj.sources)) {
    for (const src of metaObj.sources.slice(0, 16)) {
      addMetaTarget(src, 1.0);
    }
  }
  // Supersession edge direction: `new -> old` (`new` supersedes `old`)
  if (canonicalSupersededBy && canonicalSupersededBy !== row.id) {
    const targetKind: SearchGraphEntityKind = ISSUE_ID_TOKEN_RE.test(canonicalSupersededBy)
      ? 'issue'
      : 'note';
    stmts.upsertSearchEdge.run(
      targetKind,
      canonicalSupersededBy,
      'note',
      row.id,
      'supersedes',
      1.2,
      interval.invalidAt ?? now,
      null,
      now,
    );
  }

  const refs = extractDeterministicGraphRefs(text, { selfKind: 'note', selfId: row.id });
  for (const ref of refs) {
    stmts.upsertSearchEdge.run(
      'note',
      row.id,
      ref.dstKind,
      ref.dstId,
      ref.edgeType,
      ref.weight,
      interval.validAt,
      interval.invalidAt,
      now,
    );
  }
}

function syncDeliverableGraphAndTemporalInTx(
  stmts: CachedSearchIndexStatements,
  rowid: number,
  row: DeliverableIndexInput,
): boolean {
  if (!stmts.upsertSearchEdge || !stmts.upsertSearchTemporal) return false;
  if (!isValidDeliverableGraphPath(row.filePath)) return false;
  const metaRow = stmts.selDeliverableGraphMeta?.get(rowid) as
    | { at: number; removed_from_source: number; content_excerpt: string | null }
    | undefined;
  const at = Number(metaRow?.at ?? 0);
  let removed = Number(metaRow?.removed_from_source ?? 0) === 1;
  if (removed) {
    const canonicalRowid = Number(
      (stmts.selCanonicalDeliverableRowid.get(row.filePath) as { rowid?: number | null } | undefined)?.rowid ??
        rowid,
    );
    if (canonicalRowid !== rowid) {
      const canonicalMeta = stmts.selDeliverableGraphMeta?.get(canonicalRowid) as
        | { removed_from_source?: number }
        | undefined;
      if (Number(canonicalMeta?.removed_from_source ?? 0) === 0) {
        removed = false;
      }
    }
  }
  const invalidAt = removed && at > 0 ? at : null;
  const now = at > 0 ? at : Date.now();

  stmts.upsertSearchTemporal.run('deliverable', row.filePath, at, invalidAt, now);

  const issueId = normalizeIssueRefId(row.sourceId);
  if (issueId && (row.sourceKind === 'issue' || ISSUE_ID_TOKEN_RE.test(row.sourceId))) {
    stmts.upsertSearchEdge.run(
      'deliverable',
      row.filePath,
      'issue',
      issueId,
      'deliverable_of',
      1.15,
      at,
      invalidAt,
      now,
    );
  }

  const snippetText = [
    row.title ?? '',
    row.filePath ?? '',
    row.preExtractedBody?.excerpt ?? metaRow?.content_excerpt ?? '',
  ]
    .filter(Boolean)
    .join('\n');
  if (snippetText) {
    stmts.delDeliverableContentEdges?.run(row.filePath);
    const refs = extractDeterministicGraphRefs(snippetText, {
      selfKind: 'deliverable',
      selfId: row.filePath,
    });
    for (const ref of refs) {
      stmts.upsertSearchEdge.run(
        'deliverable',
        row.filePath,
        ref.dstKind,
        ref.dstId,
        ref.edgeType,
        ref.weight,
        at,
        invalidAt,
        now,
      );
    }
  }
  return true;
}

export interface IssueIndexInput {
  rowid?: number;
  id: string;
  title: string;
  body: string;
}

export function indexIssueInTx(db: DatabaseSync, row: IssueIndexInput): void {
  withFtsWriteSelfHeal(db, () => {
    const stmts = getStmts(db);
    const rowid =
      row.rowid ??
      Number((stmts.selIssueRowid.get(row.id) as { rowid?: number } | undefined)?.rowid ?? 0);
    if (!rowid) return;
    const closeSummary = loadIssueCloseSummaryText(stmts, row.id);
    stmts.delIssueFts.run(rowid);
    stmts.insIssueFts.run(
      rowid,
      normalizeSearchIndexText(row.id),
      normalizeSearchIndexText(row.title ?? ''),
      normalizeSearchIndexText(combineIssueBodyWithCloseSummary(row.body ?? '', closeSummary)),
    );
    syncIssueGraphAndTemporalInTx(stmts, rowid, row, false, closeSummary);
  });
}

/**
 * Re-indexes an existing issue row (including its latest `issue_close_events.summary`
 * into both `issues_fts_v2` and `search_edges`) inside the active transaction.
 */
export function indexIssueByIdInTx(db: DatabaseSync, issueId: string): boolean {
  const stmts = getStmts(db);
  const row = stmts.selIssueById.get(issueId) as
    | { rowid: number; id: string; title: string; body: string }
    | undefined;
  if (!row) return false;
  indexIssueInTx(db, {
    rowid: Number(row.rowid),
    id: row.id,
    title: row.title ?? '',
    body: row.body ?? '',
  });
  return true;
}

export interface InboxIndexInput {
  seq: number;
  senderId: string;
  targetActorId: string;
  refId: string | null;
  kind: string;
  payload: string | Record<string, unknown>;
  /** When true (newly inserted row), non-indexable rows (e.g. cc/excluded) skip FTS DELETE. */
  isNew?: boolean;
}

export function deleteInboxFtsInTx(db: DatabaseSync, seq: number): void {
  const rowid = Number(seq);
  if (!rowid) return;
  withFtsWriteSelfHeal(db, () => {
    const stmts = getStmts(db);
    stmts.delInboxFts.run(rowid);
    stmts.delEdgesForSrc?.run('inbox', `inbox:${rowid}`);
  });
}

export function indexInboxInTx(db: DatabaseSync, row: InboxIndexInput): void {
  const rowid = Number(row.seq);
  if (!rowid) return;
  const { indexable, text } = extractInboxIndexText(row.kind, row.payload);
  if (!indexable && row.isNew) return;
  withFtsWriteSelfHeal(db, () => {
    const stmts = getStmts(db);
    stmts.delInboxFts.run(rowid);
    if (!indexable) {
      stmts.delEdgesForSrc?.run('inbox', `inbox:${rowid}`);
      return;
    }
    stmts.insInboxFts.run(
      rowid,
      normalizeSearchIndexText(row.senderId ?? ''),
      normalizeSearchIndexText(row.targetActorId ?? ''),
      normalizeSearchIndexText(row.refId ?? ''),
      normalizeSearchIndexText(row.kind ?? ''),
      normalizeSearchIndexText(text),
    );
    syncInboxGraphInTx(stmts, rowid, row, text);
  });
}

export interface MessageMetaIndexInput {
  rowid?: number;
  id: string;
  role: string;
  kind: string;
  actorId: string;
  summary: string;
  meta: string | Record<string, unknown>;
  /** When true (newly inserted row), non-indexable rows (e.g. tool/command) skip SELECT+DELETE. */
  isNew?: boolean;
}

export function indexMessageMetaInTx(db: DatabaseSync, row: MessageMetaIndexInput): void {
  const { indexable, text } = extractMessageMetaIndexText(row.role, row.kind, row.summary, row.meta);
  if (!indexable && row.isNew) {
    return;
  }
  withFtsWriteSelfHeal(db, () => {
    const stmts = getStmts(db);
    const rowid =
      row.rowid ??
      Number((stmts.selMessageRowid.get(row.id) as { rowid?: number } | undefined)?.rowid ?? 0);
    if (!rowid) return;
    stmts.delMessageFts.run(rowid);
    if (!indexable) return;
    const safeText = redactSecrets(text);
    stmts.insMessageFts.run(
      rowid,
      normalizeSearchIndexText(row.id ?? ''),
      normalizeSearchIndexText(row.kind ?? ''),
      normalizeSearchIndexText(row.actorId ?? ''),
      normalizeSearchIndexText(safeText),
    );
    syncNoteGraphAndTemporalInTx(stmts, rowid, row, safeText);
  });
}

const LEGACY_INBOX_FTS_MAX_CHARS = 8192;
const LEGACY_MESSAGES_META_FTS_SUMMARY_MAX_CHARS = 4096;
const LEGACY_MESSAGES_META_FTS_CONTENT_MAX_CHARS = 8192;

export interface LongProseFtsBackfillCounts {
  inbox: number;
  messages: number;
}

/**
 * One-time surgical backfill for workspaces upgraded from the legacy 4K/8K prose FTS5
 * truncation ceilings to the 256K ceiling. Runs inside a single atomic transaction only
 * when `sentinelKey` is absent, re-indexing ONLY rows whose prose exceeded the legacy
 * limits and latching the sentinel so steady-state startups remain O(1) with zero writes.
 */
export function backfillLongProseFtsIfNeeded(
  db: DatabaseSync,
  sentinelKey: string,
): LongProseFtsBackfillCounts {
  const counts: LongProseFtsBackfillCounts = { inbox: 0, messages: 0 };
  if (
    !hasTable(db, 'kernel_meta') ||
    !hasTable(db, 'inbox') ||
    !hasTable(db, 'inbox_fts_v2') ||
    !hasTable(db, 'messages_meta') ||
    !hasTable(db, 'messages_meta_fts_v2')
  ) {
    return counts;
  }
  if (hasKernelMetaSentinel(db, sentinelKey)) {
    return counts;
  }

  runChunkInTx(db, () => {
    if (hasKernelMetaSentinel(db, sentinelKey)) return;

    for (const raw of db
      .prepare(
        `SELECT seq, sender_id, target_actor_id, ref_id, kind, payload, deliver_at, drained_at
         FROM inbox
         WHERE octet_length(payload) > ${LEGACY_INBOX_FTS_MAX_CHARS}
         ORDER BY seq ASC`,
      )
      .iterate()) {
      const r = raw as {
        seq: number;
        sender_id: string;
        target_actor_id: string;
        ref_id: string | null;
        kind: string;
        payload: string;
        deliver_at: number;
        drained_at: number | null;
      };
      if (r.drained_at !== null && Number(r.drained_at) < Number(r.deliver_at)) continue;
      if (inboxFtsSourceText(r.kind, r.payload).length <= LEGACY_INBOX_FTS_MAX_CHARS) continue;
      indexInboxInTx(db, {
        seq: Number(r.seq),
        senderId: r.sender_id,
        targetActorId: r.target_actor_id,
        refId: r.ref_id,
        kind: r.kind,
        payload: r.payload,
      });
      counts.inbox += 1;
    }

    for (const raw of db
      .prepare(
        `SELECT rowid, id, role, kind, actor_id, summary, meta
         FROM messages_meta
         WHERE role != 'tool'
           AND kind NOT IN ('tool', 'tool_result', 'tool_call', 'tool_output', 'command', 'note-files')
           AND (octet_length(summary) > ${LEGACY_MESSAGES_META_FTS_SUMMARY_MAX_CHARS}
                OR octet_length(meta) > ${LEGACY_MESSAGES_META_FTS_CONTENT_MAX_CHARS})
         ORDER BY rowid ASC`,
      )
      .iterate()) {
      const r = raw as {
        rowid: number;
        id: string;
        role: string;
        kind: string;
        actor_id: string;
        summary: string;
        meta: string;
      };
      const { summaryText, contentText } = messageMetaFtsSourceTexts(r.summary, r.meta);
      if (
        summaryText.length <= LEGACY_MESSAGES_META_FTS_SUMMARY_MAX_CHARS &&
        contentText.length <= LEGACY_MESSAGES_META_FTS_CONTENT_MAX_CHARS
      ) {
        continue;
      }
      indexMessageMetaInTx(db, {
        rowid: Number(r.rowid),
        id: r.id,
        role: r.role,
        kind: r.kind,
        actorId: r.actor_id,
        summary: r.summary,
        meta: r.meta,
      });
      counts.messages += 1;
    }

    const now = Date.now();
    upsertKernelMeta(
      db,
      sentinelKey,
      JSON.stringify({
        inboxReindexed: counts.inbox,
        messagesReindexed: counts.messages,
        completedAt: now,
      }),
      now,
    );
  });

  return counts;
}

export const CLI_HISTORY_REINDEX_WATERMARK_KEY = 'cli_history_fts_v2_watermark';
const CLI_HISTORY_REINDEX_SCHEMA_VERSION = 1;
const CLI_HISTORY_FTS_SENTINEL_KEY = 'fts5_lexical_v2_ready';
const CLI_HISTORY_ROWID_SUM_MOD = 1_000_000_007;

export interface ReindexCliHistoryOptions {
  /** Force a full single-transaction reindex of all `cli_history` rows (e.g. schema/FTS upgrade). */
  force?: boolean;
}

interface CliHistoryReindexWatermark {
  v: number;
  ftsSentinel: string | null;
  maxRowid: number;
  count: number;
  sumRowid: number;
  maxId: string | null;
  indexedRowid: number | null;
}

interface CliHistoryMessageRow {
  rowid: number;
  id: string;
  role: string;
  kind: string;
  actor_id: string;
  summary: string;
  meta: string;
}

function parseCliHistoryWatermark(raw: string | undefined): CliHistoryReindexWatermark | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const v = parsed.v;
    const maxRowid = parsed.maxRowid;
    const count = parsed.count;
    const sumRowid = parsed.sumRowid;
    const ftsSentinel = parsed.ftsSentinel;
    const maxId = parsed.maxId;
    const indexedRowid = parsed.indexedRowid;
    if (
      typeof v !== 'number' || !Number.isSafeInteger(v) ||
      typeof maxRowid !== 'number' || !Number.isSafeInteger(maxRowid) || maxRowid < 0 ||
      typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0 ||
      typeof sumRowid !== 'number' || !Number.isSafeInteger(sumRowid) || sumRowid < 0 ||
      (ftsSentinel !== null && typeof ftsSentinel !== 'string') ||
      (maxId !== null && typeof maxId !== 'string') ||
      (indexedRowid !== null && (typeof indexedRowid !== 'number' || !Number.isSafeInteger(indexedRowid) || indexedRowid <= 0))
    ) {
      return null;
    }
    return { v, ftsSentinel, maxRowid, count, sumRowid, maxId, indexedRowid };
  } catch {
    return null;
  }
}

function isCliHistoryFtsRowPresent(db: DatabaseSync, rowid: number | null): boolean {
  if (rowid === null) return true;
  if (!hasTable(db, 'messages_meta_fts_v2')) return false;
  try {
    return Boolean(
      db.prepare(`SELECT rowid FROM messages_meta_fts_v2 WHERE rowid = ?`).get(rowid),
    );
  } catch {
    return false;
  }
}

/**
 * Re-index imported CLI history rows through the canonical lexical contract
 * inside a single atomic SQLite transaction, guarded by a watermark + schema
 * version sentinel so steady-state startups skip in O(1) with zero writes,
 * newly imported rows index incrementally, and FTS/schema rebuilds still
 * reindex the full set.
 */
export function reindexCliHistoryInTx(
  db: DatabaseSync,
  opts?: ReindexCliHistoryOptions,
): number {
  if (!hasTable(db, 'messages_meta')) return 0;

  const hasKernelMeta = hasTable(db, 'kernel_meta');
  let ftsSentinel: string | null = null;
  let wm: CliHistoryReindexWatermark | null = null;
  if (hasKernelMeta) {
    const metaRows = db
      .prepare(`SELECT key, val FROM kernel_meta WHERE key IN (?, ?)`)
      .all(CLI_HISTORY_REINDEX_WATERMARK_KEY, CLI_HISTORY_FTS_SENTINEL_KEY) as Array<{
      key: string;
      val: string;
    }>;
    for (const r of metaRows) {
      if (r.key === CLI_HISTORY_FTS_SENTINEL_KEY) ftsSentinel = r.val;
      else if (r.key === CLI_HISTORY_REINDEX_WATERMARK_KEY) wm = parseCliHistoryWatermark(r.val);
    }
  }

  const readCliHistoryAggregate = () => {
    const agg = db
      .prepare(
        `SELECT
           COALESCE(MAX(rowid), 0) AS max_rowid,
           COUNT(*) AS cnt,
           COALESCE(SUM(rowid % ${CLI_HISTORY_ROWID_SUM_MOD}), 0) % ${CLI_HISTORY_ROWID_SUM_MOD} AS sum_rowid
         FROM messages_meta
         WHERE kind = 'cli_history'`,
      )
      .get() as { max_rowid: number; cnt: number; sum_rowid: number };
    return {
      maxRowid: Number(agg.max_rowid),
      count: Number(agg.cnt),
      sumRowid: Number(agg.sum_rowid),
    };
  };

  const persistWatermark = (next: CliHistoryReindexWatermark): void => {
    if (!hasKernelMeta) return;
    upsertKernelMeta(db, CLI_HISTORY_REINDEX_WATERMARK_KEY, JSON.stringify(next), Date.now());
  };

  const cur = readCliHistoryAggregate();
  const force = Boolean(opts?.force);

  if (cur.count === 0) {
    const alreadyZero =
      wm !== null &&
      wm.v === CLI_HISTORY_REINDEX_SCHEMA_VERSION &&
      wm.ftsSentinel === ftsSentinel &&
      wm.maxRowid === 0 &&
      wm.count === 0 &&
      wm.sumRowid === 0 &&
      wm.maxId === null &&
      wm.indexedRowid === null;
    if (!force && (wm === null || alreadyZero)) {
      return 0;
    }
    runChunkInTx(db, () => {
      persistWatermark({
        v: CLI_HISTORY_REINDEX_SCHEMA_VERSION,
        ftsSentinel,
        maxRowid: 0,
        count: 0,
        sumRowid: 0,
        maxId: null,
        indexedRowid: null,
      });
    });
    return 0;
  }

  const matchedWm =
    !force &&
    wm !== null &&
    wm.v === CLI_HISTORY_REINDEX_SCHEMA_VERSION &&
    wm.ftsSentinel === ftsSentinel
      ? wm
      : null;

  if (
    matchedWm !== null &&
    cur.maxRowid === matchedWm.maxRowid &&
    cur.count === matchedWm.count &&
    cur.sumRowid === matchedWm.sumRowid
  ) {
    const anchor = db
      .prepare(`SELECT id FROM messages_meta WHERE rowid = ?`)
      .get(cur.maxRowid) as { id?: string } | undefined;
    if (anchor?.id === matchedWm.maxId && isCliHistoryFtsRowPresent(db, matchedWm.indexedRowid)) {
      return 0;
    }
  }

  const incrementalWm =
    matchedWm !== null &&
    cur.maxRowid > matchedWm.maxRowid &&
    isCliHistoryFtsRowPresent(db, matchedWm.indexedRowid) &&
    (matchedWm.maxRowid === 0 ||
      (matchedWm.maxId !== null &&
        (
          db.prepare(`SELECT id FROM messages_meta WHERE rowid = ?`).get(matchedWm.maxRowid) as
            | { id?: string }
            | undefined
        )?.id === matchedWm.maxId))
      ? matchedWm
      : null;

  let indexedCount = 0;
  runChunkInTx(db, () => {
    const rows = (
      incrementalWm !== null
        ? db
            .prepare(
              `SELECT rowid, id, role, kind, actor_id, summary, meta
               FROM messages_meta
               WHERE kind = 'cli_history' AND rowid > ?
               ORDER BY rowid ASC`,
            )
            .all(incrementalWm.maxRowid)
        : db
            .prepare(
              `SELECT rowid, id, role, kind, actor_id, summary, meta
               FROM messages_meta
               WHERE kind = 'cli_history'
               ORDER BY rowid ASC`,
            )
            .all()
    ) as unknown as CliHistoryMessageRow[];

    let lastIndexedRowid: number | null = incrementalWm !== null ? incrementalWm.indexedRowid : null;
    for (const row of rows) {
      const rowid = Number(row.rowid);
      indexMessageMetaInTx(db, {
        rowid,
        id: row.id,
        role: row.role,
        kind: row.kind,
        actorId: row.actor_id,
        summary: row.summary,
        meta: row.meta,
      });
      if (extractMessageMetaIndexText(row.role, row.kind, row.summary, row.meta).indexable) {
        lastIndexedRowid = rowid;
      }
    }
    indexedCount = rows.length;

    const finalAgg = incrementalWm !== null
      ? readCliHistoryAggregate()
      : (() => {
          let sum = 0;
          let maxR = 0;
          for (const row of rows) {
            const r = Number(row.rowid);
            if (r > maxR) maxR = r;
            sum = (sum + (r % CLI_HISTORY_ROWID_SUM_MOD)) % CLI_HISTORY_ROWID_SUM_MOD;
          }
          return { maxRowid: maxR, count: rows.length, sumRowid: sum };
        })();
    const maxId =
      finalAgg.maxRowid > 0
        ? ((
            db.prepare(`SELECT id FROM messages_meta WHERE rowid = ?`).get(finalAgg.maxRowid) as
              | { id?: string }
              | undefined
          )?.id ?? null)
        : null;

    persistWatermark({
      v: CLI_HISTORY_REINDEX_SCHEMA_VERSION,
      ftsSentinel,
      maxRowid: finalAgg.maxRowid,
      count: finalAgg.count,
      sumRowid: finalAgg.sumRowid,
      maxId,
      indexedRowid: lastIndexedRowid,
    });
  });

  return indexedCount;
}

export interface DeliverableIndexInput {
  rowid?: number;
  sourceKind: string;
  sourceId: string;
  fileN: number;
  filePath: string;
  fileName: string;
  fromActor: string;
  title: string;
  /**
   * Optional pre-extracted body from `preExtractDeliverableBodyFromDisk`.
   * When provided (including explicit `null` when file is absent/non-indexable),
   * `indexDeliverableInTx` performs ZERO filesystem I/O inside the SQLite write transaction.
   */
  preExtractedBody?: PreExtractedDeliverableBody | null;
}

export function indexDeliverableInTx(db: DatabaseSync, row: DeliverableIndexInput): void {
  withFtsWriteSelfHeal(db, () => indexDeliverableInTxInner(db, row));
}

function indexDeliverableInTxInner(db: DatabaseSync, row: DeliverableIndexInput): void {
  const stmts = getStmts(db);
  const rowid =
    row.rowid ??
    Number(
      (
        stmts.selDeliverableRowid.get(
          row.sourceKind,
          row.sourceId,
          row.fileN,
          row.filePath,
        ) as { rowid?: number } | undefined
      )?.rowid ?? 0,
    );
  if (!rowid) return;
  syncDeliverableGraphAndTemporalInTx(stmts, rowid, row);
  const refOrPath = [row.fileName, row.filePath, row.fromActor].filter(Boolean).join(' ');
  const normTitle = normalizeSearchIndexText(row.title ?? '');
  const normRefOrPath = normalizeSearchIndexText(refOrPath);
  const normSourceId = normalizeSearchIndexText(row.sourceId ?? '');
  const metaSig = computeDeliverableFtsMetaSig(normTitle, normRefOrPath, normSourceId);

  if (stmts.delDeliverableFtsV3 && stmts.insDeliverableFtsV3) {
    const canonicalRowid = Number(
      (stmts.selCanonicalDeliverableRowid.get(row.filePath) as { rowid?: number | null } | undefined)?.rowid ??
        rowid,
    );
    const isCanonical = canonicalRowid === rowid;

    // Path-deduplication: only the canonical MIN(rowid) for each file_path indexes
    // the bounded 256 KiB body into deliverables_fts_v3. Duplicate-path rows index metadata
    // only (body='') to eliminate 2.86x duplicate FTS5 postings while remaining searchable by
    // title, ref_or_path, and issue_id.
    if (!isCanonical) {
      stmts.delDeliverableFtsV3.run(rowid);
      stmts.insDeliverableFtsV3.run(rowid, normTitle, normRefOrPath, normSourceId, '');
      stmts.upsertDeliverableFtsMeta?.run(rowid, metaSig);

      const canonicalRow = stmts.selDeliverableRowByRowid?.get(canonicalRowid) as
        | {
            rowid: number;
            source_kind: string;
            source_id: string;
            file_n: number;
            file_path: string;
            file_name: string;
            from_actor: string;
            title: string;
            content_mtime: number | null;
            content_hash: string | null;
            content_excerpt: string | null;
          }
        | undefined;

      if (row.preExtractedBody !== undefined) {
        if (row.preExtractedBody !== null) {
          stmts.updDeliverableHashAndExcerpt?.run(
            row.preExtractedBody.hash,
            row.preExtractedBody.excerpt,
            rowid,
          );
          if (
            canonicalRow &&
            (canonicalRow.content_mtime === null ||
              Number(canonicalRow.content_mtime) !== row.preExtractedBody.mtimeMs)
          ) {
            indexDeliverableInTx(db, {
              rowid: Number(canonicalRow.rowid),
              sourceKind: canonicalRow.source_kind,
              sourceId: canonicalRow.source_id,
              fileN: Number(canonicalRow.file_n),
              filePath: canonicalRow.file_path,
              fileName: canonicalRow.file_name,
              fromActor: canonicalRow.from_actor,
              title: canonicalRow.title ?? '',
              preExtractedBody: row.preExtractedBody,
            });
          }
        }
      } else if (db.isTransaction) {
        if (canonicalRow) {
          if (canonicalRow.content_hash !== null || canonicalRow.content_excerpt !== null) {
            stmts.updDeliverableHashAndExcerpt?.run(
              canonicalRow.content_hash,
              canonicalRow.content_excerpt,
              rowid,
            );
          }
          if (canonicalRow.content_mtime === null && isIndexableDeliverablePath(row.filePath)) {
            enqueuePendingDeliverableBodyRowid(db, canonicalRowid, false);
          }
        }
      } else if (canonicalRow) {
        const diskStat = statIndexableDeliverableFile(row.filePath, { db });
        if (
          diskStat &&
          (canonicalRow.content_mtime === null || Number(canonicalRow.content_mtime) !== diskStat.mtimeMs)
        ) {
          const preExtracted = extractDeliverableBodyFromDisk(diskStat);
          if (preExtracted) {
            indexDeliverableInTx(db, toDeliverableIndexRow(canonicalRow, preExtracted));
            stmts.updDeliverableHashAndExcerpt?.run(preExtracted.hash, preExtracted.excerpt, rowid);
          }
        } else if (canonicalRow.content_hash !== null || canonicalRow.content_excerpt !== null) {
          stmts.updDeliverableHashAndExcerpt?.run(
            canonicalRow.content_hash,
            canonicalRow.content_excerpt,
            rowid,
          );
        }
      }
      return;
    }

    type DeliverableContentMetaRow = {
      content_mtime?: number | null;
      content_hash?: string | null;
      content_excerpt?: string | null;
    };

    const hasExistingContentlessBody = (existingMeta: DeliverableContentMetaRow | undefined): boolean => {
      if (!stmts.isContentlessV3) return false;
      if (existingMeta?.content_mtime === null || existingMeta?.content_mtime === undefined) return false;
      const hasIndexedBodyFact =
        Number(existingMeta.content_mtime) > 0 ||
        existingMeta.content_hash !== null ||
        (typeof existingMeta.content_excerpt === 'string' && existingMeta.content_excerpt.length > 0);
      if (!hasIndexedBodyFact) return false;
      return Boolean(stmts.selDeliverableFtsV3Exists?.get(rowid));
    };

    // Returns preserved body string, or null when existing contentless FTS5 postings must be left untouched.
    const resolvePreservedBody = (
      existingMeta: DeliverableContentMetaRow | undefined,
      existingV3: { body?: string } | undefined,
    ): string | null => {
      if (!stmts.isContentlessV3) {
        return existingV3 !== undefined &&
          typeof existingV3.body === 'string' &&
          existingV3.body.length > 0 &&
          existingMeta?.content_mtime !== null &&
          existingMeta?.content_mtime !== undefined
          ? existingV3.body
          : '';
      }
      if (hasExistingContentlessBody(existingMeta)) {
        // Preserve existing 32 KiB contentless FTS5 postings when metadata is unchanged;
        // when title/ref/source metadata changed while the file is missing on disk, refresh
        // the FTS row with updated metadata + preserved content_excerpt to eliminate ghost titles.
        if (!isDeliverableFtsMetaStale(stmts, rowid, row.title ?? '', normTitle, metaSig)) {
          return null;
        }
        return typeof existingMeta?.content_excerpt === 'string' && existingMeta.content_excerpt.length > 0
          ? normalizeSearchIndexText(existingMeta.content_excerpt)
          : '';
      }
      if (
        existingMeta?.content_mtime !== null &&
        existingMeta?.content_mtime !== undefined &&
        typeof existingMeta.content_excerpt === 'string' &&
        existingMeta.content_excerpt.length > 0
      ) {
        return normalizeSearchIndexText(existingMeta.content_excerpt);
      }
      return '';
    };

    let normBody = '';
    if (row.preExtractedBody !== undefined) {
      if (row.preExtractedBody !== null) {
        normBody = row.preExtractedBody.normBody;
        stmts.updDeliverableContentMeta?.run(
          row.preExtractedBody.mtimeMs,
          row.preExtractedBody.hash,
          row.preExtractedBody.excerpt,
          rowid,
        );
        stmts.updDeliverableSiblingsHashAndExcerpt?.run(
          row.preExtractedBody.hash,
          row.preExtractedBody.excerpt,
          row.filePath,
          rowid,
        );
      } else {
        const existingMeta = stmts.selDeliverableContentMeta?.get(rowid) as
          | DeliverableContentMetaRow
          | undefined;
        const existingV3 = !stmts.isContentlessV3
          ? (stmts.selDeliverableFtsV3Body?.get(rowid) as { body?: string } | undefined)
          : undefined;
        const preserved = resolvePreservedBody(existingMeta, existingV3);
        if (preserved === null) return;
        normBody = preserved;
      }
    } else if (db.isTransaction) {
      // Enforce ZERO synchronous filesystem I/O inside BEGIN IMMEDIATE: preserve any existing
      // body in memory and enqueue this canonical rowid for post-commit extraction via flushPendingDeliverableBodies.
      if (!stmts.isContentlessV3) {
        const existingV3 = stmts.selDeliverableFtsV3Body?.get(rowid) as { body?: string } | undefined;
        normBody = existingV3?.body ?? '';
      } else {
        const existingMeta = stmts.selDeliverableContentMeta?.get(rowid) as
          | DeliverableContentMetaRow
          | undefined;
        if (hasExistingContentlessBody(existingMeta)) {
          // Preserve existing 32 KiB contentless FTS5 postings during the tx; post-commit flush will
          // refresh title+body only if the file still exists on disk.
          enqueuePendingDeliverableBodyRowid(db, rowid, true);
          return;
        }
        if (typeof existingMeta?.content_excerpt === 'string' && existingMeta.content_excerpt.length > 0) {
          normBody = normalizeSearchIndexText(existingMeta.content_excerpt);
        }
      }
      enqueuePendingDeliverableBodyRowid(db, rowid, stmts.isContentlessV3);
    } else {
      const existingV3 = !stmts.isContentlessV3
        ? (stmts.selDeliverableFtsV3Body?.get(rowid) as { body?: string } | undefined)
        : undefined;
      const existingMeta = stmts.selDeliverableContentMeta?.get(rowid) as
        | DeliverableContentMetaRow
        | undefined;
      const diskStat = statIndexableDeliverableFile(row.filePath, { db });
      if (diskStat) {
        const cachedMtime =
          existingMeta?.content_mtime !== null && existingMeta?.content_mtime !== undefined
            ? Number(existingMeta.content_mtime)
            : null;
        if (
          !stmts.isContentlessV3 &&
          existingV3 !== undefined &&
          cachedMtime !== null &&
          cachedMtime === diskStat.mtimeMs
        ) {
          normBody = existingV3.body ?? '';
        } else {
          const preExtracted = extractDeliverableBodyFromDisk(diskStat);
          if (preExtracted) {
            normBody = preExtracted.normBody;
            stmts.updDeliverableContentMeta?.run(
              preExtracted.mtimeMs,
              preExtracted.hash,
              preExtracted.excerpt,
              rowid,
            );
            stmts.updDeliverableSiblingsHashAndExcerpt?.run(
              preExtracted.hash,
              preExtracted.excerpt,
              row.filePath,
              rowid,
            );
          }
        }
      } else {
        const preserved = resolvePreservedBody(existingMeta, existingV3);
        if (preserved === null) return;
        normBody = preserved;
      }
    }

    stmts.delDeliverableFtsV3.run(rowid);
    stmts.insDeliverableFtsV3.run(rowid, normTitle, normRefOrPath, normSourceId, normBody);
    stmts.upsertDeliverableFtsMeta?.run(rowid, metaSig);
  }
}

export interface RebuildSearchIndexCounts {
  issues: number;
  inbox: number;
  messages: number;
  deliverables: number;
}

export interface RebuildSearchIndexOptions {
  /**
   * When true, preserves existing entries in contentless `deliverables_fts_v3` (never running
   * `delete-all` that would wipe historical 32 KiB bodies of deleted/moved files), pruning only
   * orphan rowids and indexing only `deliverables` rows missing from `deliverables_fts_v3`.
   */
  preserveDeliverablesV3?: boolean;
  /**
   * When true, rebuilds only the 4 lexical FTS5 virtual tables without rebuilding `search_edges` / `search_temporal`.
   */
  skipGraphRebuild?: boolean;
}

/**
 * Rebuilds all 4 `*_fts_v2` tables and `deliverables_fts_v3` from their base tables inside the
 * caller's active transaction. Clears each FTS table first so rebuilds are strictly idempotent
 * (unless `opts.preserveDeliverablesV3` is set to protect existing contentless `deliverables_fts_v3`
 * history during lexical V2 migrations).
 */
export function rebuildAllSearchIndexesInTx(
  db: DatabaseSync,
  opts?: RebuildSearchIndexOptions,
): RebuildSearchIndexCounts {
  const stmts = getStmts(db);
  const preserveDeliverablesV3 = Boolean(opts?.preserveDeliverablesV3);
  const counts: RebuildSearchIndexCounts = {
    issues: 0,
    inbox: 0,
    messages: 0,
    deliverables: 0,
  };

  db.exec(`
    INSERT INTO issues_fts_v2(issues_fts_v2) VALUES('delete-all');
    INSERT INTO inbox_fts_v2(inbox_fts_v2) VALUES('delete-all');
    INSERT INTO messages_meta_fts_v2(messages_meta_fts_v2) VALUES('delete-all');
  `);
  if (stmts.insDeliverableFtsV3) {
    if (preserveDeliverablesV3) {
      db.exec(`DELETE FROM deliverables_fts_v3 WHERE rowid NOT IN (SELECT rowid FROM deliverables);`);
      if (hasTable(db, 'deliverables_fts_meta')) {
        db.exec(`DELETE FROM deliverables_fts_meta WHERE rowid NOT IN (SELECT rowid FROM deliverables);`);
      }
    } else {
      db.exec(`INSERT INTO deliverables_fts_v3(deliverables_fts_v3) VALUES('delete-all');`);
      if (hasTable(db, 'deliverables_fts_meta')) {
        db.exec(`DELETE FROM deliverables_fts_meta;`);
      }
    }
  }

  const closeSummaryByIssue = loadAllIssueCloseSummariesMap(db);
  for (const raw of db.prepare(`SELECT rowid, id, title, body FROM issues`).iterate()) {
    const r = raw as { rowid: number; id: string; title: string; body: string };
    const closeSummary = closeSummaryByIssue.get(r.id) ?? '';
    stmts.insIssueFts.run(
      Number(r.rowid),
      normalizeSearchIndexText(r.id),
      normalizeSearchIndexText(r.title ?? ''),
      normalizeSearchIndexText(combineIssueBodyWithCloseSummary(r.body ?? '', closeSummary)),
    );
    counts.issues += 1;
  }

  for (const raw of db
    .prepare(`SELECT seq, sender_id, target_actor_id, ref_id, kind, payload, deliver_at, drained_at FROM inbox`)
    .iterate()) {
    const r = raw as {
      seq: number;
      sender_id: string;
      target_actor_id: string;
      ref_id: string | null;
      kind: string;
      payload: string;
      deliver_at: number;
      drained_at: number | null;
    };
    if (r.drained_at !== null && Number(r.drained_at) < Number(r.deliver_at)) continue;
    const { indexable, text } = extractInboxIndexText(r.kind, r.payload);
    if (!indexable) continue;
    stmts.insInboxFts.run(
      Number(r.seq),
      normalizeSearchIndexText(r.sender_id ?? ''),
      normalizeSearchIndexText(r.target_actor_id ?? ''),
      normalizeSearchIndexText(r.ref_id ?? ''),
      normalizeSearchIndexText(r.kind ?? ''),
      normalizeSearchIndexText(text),
    );
    counts.inbox += 1;
  }

  for (const raw of db
    .prepare(
      `SELECT rowid, id, role, kind, actor_id, summary, meta
       FROM messages_meta
       WHERE role != 'tool'
         AND kind NOT IN ('tool', 'tool_result', 'tool_call', 'tool_output', 'command', 'note-files')`,
    )
    .iterate()) {
    const r = raw as {
      rowid: number;
      id: string;
      role: string;
      kind: string;
      actor_id: string;
      summary: string;
      meta: string;
    };
    const { indexable, text } = extractMessageMetaIndexText(r.role, r.kind, r.summary, r.meta);
    if (!indexable) continue;
    stmts.insMessageFts.run(
      Number(r.rowid),
      normalizeSearchIndexText(r.id ?? ''),
      normalizeSearchIndexText(r.kind ?? ''),
      normalizeSearchIndexText(r.actor_id ?? ''),
      normalizeSearchIndexText(text),
    );
    counts.messages += 1;
  }

  const inTx = db.isTransaction;
  const preExtractedByPath = new Map<string, PreExtractedDeliverableBody | null>();
  const rebuildWorkspaceRoots =
    stmts.insDeliverableFtsV3 && !inTx ? collectDeliverableWorkspaceRoots(db) : undefined;
  const deliverablesQuery =
    preserveDeliverablesV3 && stmts.insDeliverableFtsV3
      ? `SELECT d.rowid, d.source_kind, d.source_id, d.file_n, d.file_path, d.file_name, d.from_actor, d.title
         FROM deliverables d
         LEFT JOIN deliverables_fts_v3 v3 ON v3.rowid = d.rowid
         WHERE v3.rowid IS NULL
         ORDER BY d.rowid ASC`
      : `SELECT rowid, source_kind, source_id, file_n, file_path, file_name, from_actor, title FROM deliverables ORDER BY rowid ASC`;
  for (const raw of db.prepare(deliverablesQuery).iterate()) {
    const r = raw as {
      rowid: number;
      source_kind: string;
      source_id: string;
      file_n: number;
      file_path: string;
      file_name: string;
      from_actor: string;
      title: string;
    };
    let preExtractedBody: PreExtractedDeliverableBody | null | undefined;
    if (stmts.insDeliverableFtsV3 && !inTx) {
      if (!preExtractedByPath.has(r.file_path)) {
        preExtractedByPath.set(
          r.file_path,
          preExtractDeliverableBodyFromDisk(r.file_path, { workspaceRoots: rebuildWorkspaceRoots }),
        );
      }
      preExtractedBody = preExtractedByPath.get(r.file_path) ?? null;
    }
    indexDeliverableInTx(db, toDeliverableIndexRow(r, preExtractedBody));
    counts.deliverables += 1;
  }

  if (!opts?.skipGraphRebuild) {
    rebuildSearchGraphInTx(db);
  }
  return counts;
}

const SEARCH_GRAPH_TABLES = ['search_edges', 'search_temporal'] as const;
const SEARCH_GRAPH_TRIGGERS = [
  'trg_issues_search_graph_ad',
  'trg_issues_search_graph_au',
  'trg_issue_deps_search_graph_ai',
  'trg_issue_deps_search_graph_ad',
  'trg_messages_meta_search_graph_ad',
  'trg_messages_meta_note_search_graph_au',
  'trg_deliverables_search_graph_ad',
  'trg_inbox_search_graph_ad',
] as const;



export interface RebuildSearchGraphCounts {
  issues: number;
  deps: number;
  notes: number;
  deliverables: number;
}

/**
 * Rebuilds the deterministic entity association graph (`search_edges`) and
 * valid-time table (`search_temporal`) from authoritative base tables
 * inside the caller's active transaction.
 */
export function rebuildSearchGraphInTx(db: DatabaseSync): RebuildSearchGraphCounts {
  const stmts = getStmts(db);
  const counts: RebuildSearchGraphCounts = {
    issues: 0,
    deps: 0,
    notes: 0,
    deliverables: 0,
  };
  if (!stmts.upsertSearchEdge || !stmts.upsertSearchTemporal) return counts;

  db.exec(`
    DELETE FROM search_edges;
    DELETE FROM search_temporal;
  `);

  const closeSummaryByIssue = loadAllIssueCloseSummariesMap(db);
  for (const raw of db.prepare(`SELECT rowid, id, title, body FROM issues`).iterate()) {
    const r = raw as { rowid: number; id: string; title: string; body: string };
    syncIssueGraphAndTemporalInTx(
      stmts,
      Number(r.rowid),
      {
        rowid: Number(r.rowid),
        id: r.id,
        title: r.title ?? '',
        body: r.body ?? '',
      },
      true,
      closeSummaryByIssue.get(r.id) ?? '',
    );
    counts.issues += 1;
  }

  for (const raw of db
    .prepare(`SELECT issue_id, blocked_by_id, created_at FROM issue_deps`)
    .iterate()) {
    const r = raw as { issue_id: string; blocked_by_id: string; created_at: number };
    const ts = Number(r.created_at ?? 0);
    stmts.upsertSearchEdge.run(
      'issue',
      r.issue_id,
      'issue',
      r.blocked_by_id,
      'blocked_by',
      1.2,
      ts,
      null,
      ts,
    );
    counts.deps += 1;
  }

  for (const raw of db
    .prepare(
      `SELECT rowid, id, role, kind, actor_id, summary, meta
       FROM messages_meta
       WHERE kind IN ('note', 'compact')`,
    )
    .iterate()) {
    const r = raw as {
      rowid: number;
      id: string;
      role: string;
      kind: string;
      actor_id: string;
      summary: string;
      meta: string;
    };
    const { indexable, text } = extractMessageMetaIndexText(r.role, r.kind, r.summary, r.meta);
    if (!indexable) continue;
    syncNoteGraphAndTemporalInTx(
      stmts,
      Number(r.rowid),
      {
        rowid: Number(r.rowid),
        id: r.id,
        role: r.role,
        kind: r.kind,
        actorId: r.actor_id,
        summary: r.summary,
        meta: r.meta,
      },
      text,
    );
    counts.notes += 1;
  }

  for (const raw of db
    .prepare(
      `SELECT rowid, source_kind, source_id, file_n, file_path, file_name, from_actor, title
       FROM deliverables
       ORDER BY rowid ASC`,
    )
    .iterate()) {
    const r = raw as {
      rowid: number;
      source_kind: string;
      source_id: string;
      file_n: number;
      file_path: string;
      file_name: string;
      from_actor: string;
      title: string;
    };
    if (syncDeliverableGraphAndTemporalInTx(stmts, Number(r.rowid), toDeliverableIndexRow(r))) {
      counts.deliverables += 1;
    }
  }

  for (const raw of db
    .prepare(
      `SELECT seq, sender_id, target_actor_id, ref_id, kind, payload, deliver_at, drained_at
       FROM inbox
       WHERE LOWER(kind) IN ('issue_say', 'user_message')`,
    )
    .iterate()) {
    const r = raw as {
      seq: number;
      sender_id: string;
      target_actor_id: string;
      ref_id: string | null;
      kind: string;
      payload: string;
      deliver_at: number;
      drained_at: number | null;
    };
    if (r.drained_at !== null && Number(r.drained_at) < Number(r.deliver_at)) continue;
    if (!isGraphIndexableInboxRow(r.kind, r.sender_id)) continue;
    const { indexable, text } = extractInboxIndexText(r.kind, r.payload);
    if (!indexable || !text) continue;
    syncInboxGraphInTx(
      stmts,
      Number(r.seq),
      {
        seq: Number(r.seq),
        senderId: r.sender_id,
        targetActorId: r.target_actor_id,
        refId: r.ref_id,
        kind: r.kind,
        payload: r.payload,
      },
      text,
    );
  }

  return counts;
}
