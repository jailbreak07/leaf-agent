import { isUtf8 } from 'node:buffer';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { collectDeliverableWorkspaceRoots, extractCleanHtmlText } from '../../../../store/src/index.ts';
import { isSensitiveFilePath, isRelativeDeliverablePath, resolveAuthorizedAbsoluteDeliverablePath, resolveRelativeDeliverablePath, redactSecrets, normalizeSearchIndexText } from '../../../../platform/src/index.ts';
import { DELIVERABLE_FTS_V3_BODY_MAX_BYTES, MAX_DELIVERABLE_VERSION_HASH_BYTES, DELIVERABLE_VERSION_HASH_HEAD_TAIL_PREFIX, DELIVERABLE_CONTENT_EXCERPT_MAX_CHARS, MAX_DELIVERABLE_HTML_READ_BYTES, MAX_DELIVERABLE_TEXT_READ_BYTES } from './constants.ts';
import { MESSAGES_META_FTS_EXCLUDED_KINDS } from '../schema.ts';

const VERSION_HASH_CHUNK_BYTES = 64 * 1024;
const PRE_IO_MAX_CONCURRENCY = 4;

const WINDOWS_DRIVE_PATH_RE = /^[A-Za-z]:[\\/]/;
const HOST_PREFIX_RE = /^[A-Za-z0-9._-]{2,}:(~[\\/]|\/)/;
const VIRTUAL_FS_PREFIX_RE = /^\/(?:proc|sys|dev)(?:\/|$)/;

const EXCLUDED_MESSAGE_KIND_SET = new Set<string>(MESSAGES_META_FTS_EXCLUDED_KINDS);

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

export function getSafeReadOpenFlags(): number {
  return (
    fs.constants.O_RDONLY |
    (typeof fs.constants.O_NONBLOCK === 'number' ? fs.constants.O_NONBLOCK : 0) |
    (typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0)
  );
}

export async function isOpenedFdSensitiveOrVirtualLinux(fd: number): Promise<boolean> {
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

export async function runWithBoundedConcurrency<T>(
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

export interface DeliverableDiskStat {
  realPath: string;
  mode: 'html' | 'text';
  mtimeMs: number;
  dev: number;
  ino: number;
}

export interface DeliverableDbRow {
  rowid: number;
  source_kind: string;
  source_id: string;
  file_n: number;
  file_path: string;
  file_name: string;
  from_actor: string;
  title: string | null;
}

export function toDeliverableIndexRow(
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

function finalizeExtractedDeliverableBody(
  raw: string,
  diskStat: DeliverableDiskStat,
): PreExtractedDeliverableBody {
  const cleanRaw =
    diskStat.mode === 'html'
      ? extractCleanHtmlText(raw)
      : raw.replace(/\r\n/g, '\n').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
  const maskedRaw = redactSecrets(cleanRaw);
  const cleanBody = truncateUtf8Bytes(maskedRaw, DELIVERABLE_FTS_V3_BODY_MAX_BYTES);
  const hash = crypto.createHash('sha256').update(cleanBody).digest('hex').slice(0, 16);
  const excerpt = cleanBody.slice(0, DELIVERABLE_CONTENT_EXCERPT_MAX_CHARS);
  return {
    normBody: normalizeSearchIndexText(cleanBody),
    mtimeMs: diskStat.mtimeMs,
    hash,
    excerpt,
  };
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
  return finalizeExtractedDeliverableBody(raw, diskStat);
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
  return finalizeExtractedDeliverableBody(raw, diskStat);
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

