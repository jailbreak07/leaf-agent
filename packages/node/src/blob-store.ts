// Content-Addressed (`sha256`) Local-First BlobStore aligned with `@leaf/kernel` CAS.
// Layout: `<root>/<aa>/<sha256>.zst` (zstd) or `<root>/<aa>/<sha256>` (raw) — zero sidecars.

import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { zstdCompress, zstdCompressSync, zstdDecompress, zstdDecompressSync } from 'node:zlib';
import { DEFAULT_CAS_STALE_TMP_GRACE_MS, hasLiveCasTmpWriter } from '../../platform/src/index.ts';

const zstdCompressAsync = promisify(zstdCompress);
const zstdDecompressAsync = promisify(zstdDecompress);
const ASYNC_IO_CHUNK_BYTES = 256 * 1024;
const ASYNC_HASH_YIELD_THRESHOLD_BYTES = 256 * 1024;
const ASYNC_HASH_CHUNK_BYTES = 1024 * 1024;

export type BlobCodec = 'raw' | 'zstd';
export const DEFAULT_MAX_DECOMPRESS_BYTES = 64 * 1024 * 1024;
export const DEFAULT_CAS_BLOB_TTL_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_CAS_BLOB_MAX_BYTES = 2 * 1024 * 1024 * 1024;
export const DEFAULT_CAS_BLOB_MIN_AGE_MS = 30 * 60 * 1000;
export { DEFAULT_CAS_STALE_TMP_GRACE_MS };
export const DEFAULT_CAS_PULL_MAX_RETRIES = 5;
export const DEFAULT_CAS_PULL_RETRY_BASE_DELAY_MS = 500;
export const DEFAULT_CAS_PULL_RETRY_MAX_DELAY_MS = 16_000;
export const DEFAULT_CAS_PULL_CONCURRENCY = 6;
export const DEFAULT_CAS_PUSH_CONCURRENCY = 6;

export interface LocalCasGcOptions {
  now?: number;
  /** Max blob age (ms) before TTL eviction (default 24h; <= 0 disables TTL eviction). */
  ttlMs?: number;
  /** Soft cap on total retained CAS blob bytes (default 2 GiB; <= 0 disables capacity eviction). */
  maxTotalBytes?: number;
  /** In-flight grace window (ms): blobs newer than this are never evicted (default 30 min). */
  minAgeMs?: number;
  /** Grace window (ms) before sweeping stale `.tmp.*` partial files (default 10 min). */
  staleTmpGraceMs?: number;
  /** Optional additional SHA-256 digests pinned by caller (never evicted). */
  protectedSha256?: ReadonlySet<string>;
  dryRun?: boolean;
}

export interface LocalCasGcStats {
  sweptBlobFiles: number;
  sweptExpiredFiles: number;
  sweptCapacityFiles: number;
  sweptTmpFiles: number;
  freedBytes: number;
  keptBlobFiles: number;
  keptBytes: number;
  protectedBlobFiles: number;
  dryRun: boolean;
}

export interface BlobMetadata {
  sha256: string; codec: BlobCodec; rawBytes: number; storedBytes: number; contentType?: string; createdAt: number;
}
export interface PutBlobOptions {
  codec?: BlobCodec; contentType?: string; syncDeliverable?: boolean; backgroundSync?: boolean; now?: number;
}
export interface PutBlobResult {
  sha256: string; localPath: string; codec: BlobCodec; rawBytes: number; storedBytes: number;
  deduplicated: boolean; remoteSynced: boolean;
}
export interface GetBlobResult {
  sha256: string; data: Buffer; localPath: string; codec: BlobCodec; source: 'local' | 'remote'; contentType?: string;
}
export interface StatBlobResult {
  sha256: string; localPath: string; codec: BlobCodec; storedBytes: number; rawBytes: number | null;
}
export interface HydrateBlobResult extends StatBlobResult {
  source: 'local' | 'remote';
  contentType?: string;
}
export interface RemotePullResult {
  data: Buffer; codec?: BlobCodec; contentType?: string;
}
export interface RemotePullToFileResult {
  bytes: number;
  codec: BlobCodec;
  contentType?: string;
}
export interface RemotePullOptions {
  signal?: AbortSignal; timeoutMs?: number; maxRetries?: number;
}
export interface RemotePullToFileOptions extends RemotePullOptions {
  compress?: boolean;
  maxBytes?: number;
}
export interface RemotePullManyOptions extends RemotePullOptions {
  concurrency?: number;
}
export interface RemotePushOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
}
export interface RemoteSyncOptions extends RemotePushOptions {
  skipHead?: boolean;
}
export interface RemoteSyncManyOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  concurrency?: number;
  contentType?: string;
}
export interface RemoteBlobSyncAdapter {
  readonly handlesPullRetry?: boolean;
  head?(sha256: string, opts?: RemotePullOptions): Promise<boolean>;
  probeMissing?(sha256s: readonly string[], opts?: RemotePullManyOptions): Promise<string[]>;
  push(sha256: string, data: Buffer, meta: BlobMetadata, opts?: RemotePushOptions): Promise<void>;
  pull(sha256: string, opts?: RemotePullOptions): Promise<RemotePullResult | null>;
  pullMany?(sha256s: readonly string[], opts?: RemotePullManyOptions): Promise<Map<string, RemotePullResult | null>>;
  pullToFile?(sha256: string, destPath: string, opts?: RemotePullToFileOptions): Promise<RemotePullToFileResult | null>;
}
export interface BlobStore {
  readTrace(traceId: string): string | null; writeTraceAtomic(traceId: string, content: string): string;
  put(content: string | Buffer, opts?: PutBlobOptions): Promise<PutBlobResult>;
  putSync(content: string | Buffer, opts?: PutBlobOptions): PutBlobResult;
  get(sha256: string, opts?: RemotePullOptions): Promise<GetBlobResult | null>; getSync(sha256: string): GetBlobResult | null;
  getMany?(sha256s: Iterable<string>, opts?: RemotePullManyOptions): Promise<Map<string, GetBlobResult | null>>;
  pullMany?(sha256s: Iterable<string>, opts?: RemotePullManyOptions): Promise<Map<string, GetBlobResult | null>>;
  hydrate?(sha256: string, opts?: RemotePullOptions): Promise<HydrateBlobResult | null>;
  hydrateMany?(sha256s: Iterable<string>, opts?: RemotePullManyOptions): Promise<Map<string, HydrateBlobResult | null>>;
  stat?(sha256: string): Promise<StatBlobResult | null>;
  statSync?(sha256: string): StatBlobResult | null;
  getText(sha256: string): Promise<string | null>; has(sha256: string): boolean;
  getLocalPath(sha256: string): string | null;
  syncToRemote(sha256: string, contentType?: string, opts?: RemoteSyncOptions): Promise<boolean>;
  syncManyToRemote?(sha256s: Iterable<string>, opts?: RemoteSyncManyOptions): Promise<boolean>;
}
export interface LocalCasBlobStoreOptions {
  rootDir: string; defaultCodec?: BlobCodec; maxDecompressBytes?: number;
  remoteSync?: RemoteBlobSyncAdapter; onBackgroundSyncError?: (sha256: string, error: unknown) => void;
  pullTimeoutMs?: number; pullMaxRetries?: number; pullRetryBaseDelayMs?: number;
  pullRetryMaxDelayMs?: number; pullConcurrency?: number;
}

export class BlobIntegrityError extends Error {
  readonly expectedSha256: string; readonly actualSha256: string;
  constructor(expected: string, actual: string) {
    super(`Blob integrity mismatch: expected ${expected}, got ${actual}`);
    this.name = 'BlobIntegrityError'; this.expectedSha256 = expected; this.actualSha256 = actual;
  }
}

export function isRetryableCasPullError(err: unknown, callerSignal?: AbortSignal): boolean {
  if (callerSignal?.aborted) return false;
  if (err instanceof BlobIntegrityError) return false;
  if (err && typeof err === 'object') {
    const code = (err as { code?: unknown }).code;
    if (code === 'ERR_BUFFER_TOO_LARGE' || code === 'Z_BUF_ERROR' || (typeof code === 'string' && code.startsWith('ZSTD_'))) {
      return false;
    }
    const status = (err as { status?: unknown }).status;
    if (typeof status === 'number') {
      return status >= 500 || status === 408 || status === 429;
    }
  }
  return true;
}

const getAbortReason = (signal?: AbortSignal): unknown =>
  signal?.reason ?? new DOMException('The operation was aborted.', 'AbortError');

const throwIfAborted = (signal?: AbortSignal): void => {
  if (signal?.aborted) throw getAbortReason(signal);
};

export function sleepWithAbort(delayMs: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(getAbortReason(signal));
  if (delayMs <= 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(getAbortReason(signal));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, delayMs);
    timer.unref?.();
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function dedupeValidSha256s(sha256s: Iterable<string>): string[] {
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const raw of sha256s) {
    const valid = assertSha256(raw);
    if (!seen.has(valid)) {
      seen.add(valid);
      unique.push(valid);
    }
  }
  return unique;
}

function isCorruptBlobError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException)?.code;
  return err instanceof BlobIntegrityError || Boolean(code?.startsWith('ZSTD_')) || code === 'Z_BUF_ERROR' || code === 'ERR_BUFFER_TOO_LARGE';
}

function emptyGcStats(dryRun: boolean): LocalCasGcStats {
  return {
    sweptBlobFiles: 0, sweptExpiredFiles: 0, sweptCapacityFiles: 0, sweptTmpFiles: 0,
    freedBytes: 0, keptBlobFiles: 0, keptBytes: 0, protectedBlobFiles: 0, dryRun,
  };
}

async function runConcurrentBatch<T>(
  items: readonly T[],
  concurrency: number,
  callerSignal: AbortSignal | undefined,
  runItem: (item: T, batchSignal: AbortSignal) => Promise<void>,
  onFirstError?: (err: unknown, item: T) => void,
): Promise<void> {
  const batchController = new AbortController();
  const onCallerAbort = () => batchController.abort(getAbortReason(callerSignal));
  callerSignal?.addEventListener('abort', onCallerAbort, { once: true });
  let cursor = 0;
  let firstError: unknown;
  let firstItem: T | undefined;
  let hasError = false;
  const worker = async (): Promise<void> => {
    while (!hasError && !batchController.signal.aborted) {
      const idx = cursor++;
      if (idx >= items.length) return;
      const item = items[idx]!;
      try {
        await runItem(item, batchController.signal);
      } catch (err) {
        if (!hasError) {
          hasError = true;
          firstError = err;
          firstItem = item;
          batchController.abort(err);
        }
        return;
      }
    }
  };
  try {
    await Promise.all(Array.from({ length: concurrency }, () => worker()));
    if (hasError) {
      onFirstError?.(firstError, firstItem!);
      throw firstError;
    }
    throwIfAborted(callerSignal);
  } finally {
    callerSignal?.removeEventListener('abort', onCallerAbort);
  }
}

function normalizeNonNegativeInt(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(0, Math.trunc(value));
}

function normalizePositiveInt(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(1, Math.trunc(value));
}

const SHA256_RE = /^[0-9a-f]{64}$/;
const SHARD_DIR_RE = /^[0-9a-f]{2}$/;
const PENDING_TURN_FILE_RE = /^[0-9a-f]{64}\.json$/;
const MAX_PENDING_TURN_JSON_BYTES = 4 * 1024 * 1024;
const WIN_RESERVED_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;
const O_NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;
const OPEN_WRITE_FLAGS = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | O_NOFOLLOW;
const OPEN_READ_FLAGS = fs.constants.O_RDONLY | O_NOFOLLOW;
const MAX_TRACE_REF_BYTES = 1024;

export const computeSha256 = (content: string | Buffer): string =>
  crypto.createHash('sha256').update(typeof content === 'string' ? Buffer.from(content, 'utf8') : content).digest('hex');

export async function computeSha256Async(content: string | Buffer): Promise<string> {
  const buf = typeof content === 'string' ? Buffer.from(content, 'utf8') : content;
  if (buf.byteLength <= ASYNC_HASH_YIELD_THRESHOLD_BYTES) {
    return crypto.createHash('sha256').update(buf).digest('hex');
  }
  const hasher = crypto.createHash('sha256');
  for (let offset = 0; offset < buf.byteLength; offset += ASYNC_HASH_CHUNK_BYTES) {
    hasher.update(buf.subarray(offset, Math.min(buf.byteLength, offset + ASYNC_HASH_CHUNK_BYTES)));
    if (offset + ASYNC_HASH_CHUNK_BYTES < buf.byteLength) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }
  return hasher.digest('hex');
}

const assertSha256 = (sha256: string): string => {
  if (typeof sha256 !== 'string' || !SHA256_RE.test(sha256)) throw new Error('Invalid sha256 digest');
  return sha256;
};

function assertNotSymlinkIfExists(p: string): void {
  try {
    const st = fs.lstatSync(p);
    if (st.isSymbolicLink()) throw new Error(`Refusing symlink in CAS path: ${path.basename(p)}`);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw err;
  }
}

function writeAllSync(fd: number, buf: Buffer): void {
  let offset = 0;
  while (offset < buf.byteLength) {
    const written = fs.writeSync(fd, buf, offset, buf.byteLength - offset);
    if (written <= 0) throw new Error('Short write to CAS temporary file');
    offset += written;
  }
}

function checkSize(size: number, limit: number): void {
  if (size > limit) {
    throw Object.assign(new Error(`CAS blob size ${size} exceeds maxDecompressBytes (${limit})`), {
      code: 'ERR_BUFFER_TOO_LARGE',
    });
  }
}

// Allow zstd framing and incompressible input overhead, including tiny payloads.
function storedLimit(codec: BlobCodec, limit: number): number {
  return codec === 'raw' ? limit : limit + Math.ceil(limit / 256) + 64;
}

function readBounded(fd: number, size: number, limit: number): Buffer {
  checkSize(size, limit);
  // Restrict the actual reads even if the file grows after fstat.
  const buf = Buffer.allocUnsafe(size);
  let offset = 0;
  while (offset < size) {
    const n = fs.readSync(fd, buf, offset, size - offset, null);
    if (!n) break;
    offset += n;
  }
  return buf.subarray(0, offset);
}

function readFileNoFollowSync(filePath: string, maxBytes: number): Buffer {
  let fd: number | null = null;
  try {
    try {
      fd = fs.openSync(filePath, OPEN_READ_FLAGS);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ELOOP') {
        const symErr = new Error(`Refusing symlink in CAS path: ${path.basename(filePath)}`) as NodeJS.ErrnoException;
        symErr.code = 'ELOOP';
        throw symErr;
      }
      throw err;
    }
    const st = fs.fstatSync(fd);
    if (!st.isFile()) {
      const err = new Error(`Refusing non-regular file in CAS path: ${path.basename(filePath)}`) as NodeJS.ErrnoException;
      err.code = 'ENOTREG';
      throw err;
    }
    return readBounded(fd, st.size, maxBytes);
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }
}

function writeAtomicSync(targetPath: string, data: Buffer | string, allowExisting = false): fs.BigIntStats | false {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  assertNotSymlinkIfExists(dir);
  assertNotSymlinkIfExists(targetPath);
  const tmpPath = `${targetPath}.tmp.${process.pid}.${crypto.randomBytes(6).toString('hex')}`;
  const buf = typeof data === 'string' ? Buffer.from(data, 'utf8') : data;
  let fd: number | null = null;
  try {
    fd = fs.openSync(tmpPath, OPEN_WRITE_FLAGS, 0o600);
    writeAllSync(fd, buf);
    if (allowExisting) {
      // Like dedup hits, distinguish this write from a same-tick overwrite
      // (which would otherwise have identical kernel mtime and ctime).
      const now = new Date();
      try { fs.futimesSync(fd, now, now); } catch { /* coarse timestamps bypass caching */ }
    }
    if (process.platform !== 'win32') {
      fs.fchmodSync(fd, 0o600);
    }
  } catch (err) {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
    try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
    throw err;
  }
  try {
    assertNotSymlinkIfExists(dir);
    assertNotSymlinkIfExists(targetPath);
    fs.renameSync(tmpPath, targetPath);
    // Record the published inode from our descriptor, never a replacement at the same path.
    return fs.fstatSync(fd, { bigint: true });
  } catch (err) {
    try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
    const code = (err as NodeJS.ErrnoException).code;
    if (allowExisting && (code === 'EEXIST' || code === 'EPERM')) return false;
    throw err;
  } finally {
    fs.closeSync(fd);
  }
}

async function assertNotSymlinkIfExistsAsync(p: string): Promise<void> {
  try {
    const st = await fsp.lstat(p);
    if (st.isSymbolicLink()) throw new Error(`Refusing symlink in CAS path: ${path.basename(p)}`);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw err;
  }
}

export async function writeAllToHandleAsync(
  fh: fsp.FileHandle,
  data: Buffer,
  opts?: { chunkBytes?: number; shortWriteError?: string },
): Promise<void> {
  const chunkBytes = opts?.chunkBytes ?? ASYNC_IO_CHUNK_BYTES;
  let offset = 0;
  while (offset < data.byteLength) {
    const chunkLen = Math.min(chunkBytes, data.byteLength - offset);
    const { bytesWritten } = await fh.write(data, offset, chunkLen);
    if (bytesWritten <= 0) {
      throw new Error(opts?.shortWriteError ?? 'Short write to temporary file');
    }
    offset += bytesWritten;
  }
}

async function readBoundedAsync(fh: fsp.FileHandle, size: number, limit: number): Promise<Buffer> {
  checkSize(size, limit);
  const buf = Buffer.allocUnsafe(size);
  let offset = 0;
  while (offset < size) {
    const chunkLen = Math.min(ASYNC_IO_CHUNK_BYTES, size - offset);
    const { bytesRead } = await fh.read(buf, offset, chunkLen, null);
    if (!bytesRead) break;
    offset += bytesRead;
  }
  return buf.subarray(0, offset);
}

async function readFileNoFollowAsync(filePath: string, maxBytes: number): Promise<Buffer> {
  let fh: fsp.FileHandle | null = null;
  try {
    try {
      fh = await fsp.open(filePath, OPEN_READ_FLAGS);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ELOOP') {
        const symErr = new Error(`Refusing symlink in CAS path: ${path.basename(filePath)}`) as NodeJS.ErrnoException;
        symErr.code = 'ELOOP';
        throw symErr;
      }
      throw err;
    }
    const st = await fh.stat();
    if (!st.isFile()) {
      const err = new Error(`Refusing non-regular file in CAS path: ${path.basename(filePath)}`) as NodeJS.ErrnoException;
      err.code = 'ENOTREG';
      throw err;
    }
    return await readBoundedAsync(fh, st.size, maxBytes);
  } finally {
    if (fh !== null) {
      await fh.close().catch(() => {});
    }
  }
}

async function writeAtomicAsync(targetPath: string, data: Buffer | string, allowExisting = false): Promise<fs.BigIntStats | false> {
  const dir = path.dirname(targetPath);
  await fsp.mkdir(dir, { recursive: true });
  await assertNotSymlinkIfExistsAsync(dir);
  await assertNotSymlinkIfExistsAsync(targetPath);
  const tmpPath = `${targetPath}.tmp.${process.pid}.${crypto.randomBytes(6).toString('hex')}`;
  const buf = typeof data === 'string' ? Buffer.from(data, 'utf8') : data;
  let fh: fsp.FileHandle | null = null;
  try {
    fh = await fsp.open(tmpPath, OPEN_WRITE_FLAGS, 0o600);
    await writeAllToHandleAsync(fh, buf, { shortWriteError: 'Short write to CAS temporary file' });
    if (allowExisting) {
      const now = new Date();
      await fh.utimes(now, now).catch(() => {});
    }
    if (process.platform !== 'win32') {
      await fh.chmod(0o600);
    }
  } catch (err) {
    if (fh !== null) {
      await fh.close().catch(() => {});
    }
    await fsp.unlink(tmpPath).catch(() => {});
    throw err;
  }
  try {
    await assertNotSymlinkIfExistsAsync(dir);
    await assertNotSymlinkIfExistsAsync(targetPath);
    await fsp.rename(tmpPath, targetPath);
    return await fh.stat({ bigint: true });
  } catch (err) {
    await fsp.unlink(tmpPath).catch(() => {});
    const code = (err as NodeJS.ErrnoException).code;
    if (allowExisting && (code === 'EEXIST' || code === 'EPERM')) return false;
    throw err;
  } finally {
    await fh.close().catch(() => {});
  }
}

export class LocalCasBlobStore implements BlobStore {
  readonly rootDir: string;
  private readonly resolvedRoot: string;
  private readonly defaultCodec: BlobCodec;
  private readonly maxDecompressBytes: number;
  private readonly cfg: LocalCasBlobStoreOptions;
  private readonly pullTimeoutMs?: number;
  private readonly pullMaxRetriesExplicit?: number;
  private readonly pullMaxRetries: number;
  private readonly pullRetryBaseDelayMs: number;
  private readonly pullRetryMaxDelayMs: number;
  private readonly pullConcurrency: number;
  private readonly inFlightTmpPaths = new Set<string>();

  // Only trust objects written or verified by this store. Cold or changed files
  // still need full validation so same-size corruption is healed on retransmit.
  private readonly verified = new Map<string, fs.BigIntStats>();

  private rememberVerified(file: string, stat: fs.BigIntStats): void {
    this.verified.delete(file);
    if (stat.mtimeNs === stat.ctimeNs) return;
    if (this.verified.size >= 4096) this.verified.delete(this.verified.keys().next().value!);
    this.verified.set(file, stat);
  }

  constructor(opts: LocalCasBlobStoreOptions | string) {
    const cfg = typeof opts === 'string' ? { rootDir: opts } : opts;
    if (typeof cfg.rootDir !== 'string' || !cfg.rootDir.trim()) throw new Error('LocalCasBlobStore requires rootDir');
    const maxBytes = cfg.maxDecompressBytes ?? DEFAULT_MAX_DECOMPRESS_BYTES;
    if (!Number.isInteger(maxBytes) || maxBytes < 1) throw new Error('maxDecompressBytes must be positive int');
    this.cfg = cfg; this.rootDir = cfg.rootDir; this.resolvedRoot = path.resolve(cfg.rootDir);
    this.defaultCodec = cfg.defaultCodec ?? 'raw'; this.maxDecompressBytes = maxBytes;
    this.pullTimeoutMs = cfg.pullTimeoutMs !== undefined && Number.isFinite(cfg.pullTimeoutMs)
      ? Math.max(10, Math.trunc(cfg.pullTimeoutMs))
      : undefined;
    this.pullMaxRetriesExplicit = cfg.pullMaxRetries !== undefined && Number.isFinite(cfg.pullMaxRetries)
      ? Math.max(0, Math.trunc(cfg.pullMaxRetries))
      : undefined;
    this.pullMaxRetries = this.pullMaxRetriesExplicit ?? DEFAULT_CAS_PULL_MAX_RETRIES;
    this.pullRetryBaseDelayMs = normalizeNonNegativeInt(cfg.pullRetryBaseDelayMs, DEFAULT_CAS_PULL_RETRY_BASE_DELAY_MS);
    this.pullRetryMaxDelayMs = normalizeNonNegativeInt(cfg.pullRetryMaxDelayMs, DEFAULT_CAS_PULL_RETRY_MAX_DELAY_MS);
    this.pullConcurrency = normalizePositiveInt(cfg.pullConcurrency, DEFAULT_CAS_PULL_CONCURRENCY);
  }

  /** Only a plain disk store can be reopened by a workspace packaging thread.
   * Keep injected stores and remote synchronization callbacks with their owner. */
  workspaceWorkerOptions(): Pick<LocalCasBlobStoreOptions, 'rootDir' | 'defaultCodec' | 'maxDecompressBytes'> | null {
    if (Object.getPrototypeOf(this) !== LocalCasBlobStore.prototype ||
        this.cfg.remoteSync || this.cfg.onBackgroundSyncError ||
        this.put !== LocalCasBlobStore.prototype.put || this.stat !== LocalCasBlobStore.prototype.stat ||
        this.touch !== LocalCasBlobStore.prototype.touch) return null;
    return { rootDir: this.resolvedRoot, defaultCodec: this.defaultCodec, maxDecompressBytes: this.maxDecompressBytes };
  }

  resolveBlobPath(sha256: string, codec: BlobCodec = this.defaultCodec): string {
    const valid = assertSha256(sha256);
    return path.join(this.resolvedRoot, valid.slice(0, 2), codec === 'zstd' ? `${valid}.zst` : valid);
  }

  private codecOrder(): readonly BlobCodec[] {
    return this.defaultCodec === 'zstd' ? ['zstd', 'raw'] : ['raw', 'zstd'];
  }

  private isVerifiedStatMatch(blobPath: string, st: fs.BigIntStats): boolean {
    const prior = this.verified.get(blobPath);
    return prior?.dev === st.dev && prior.ino === st.ino && prior.size === st.size &&
      prior.ctimeNs === st.ctimeNs && prior.mtimeNs === st.mtimeNs;
  }

  private findLocalBlob(sha256: string): { path: string; codec: BlobCodec } | null {
    const shardDir = path.join(this.resolvedRoot, sha256.slice(0, 2));
    try {
      const dst = fs.lstatSync(shardDir);
      if (dst.isSymbolicLink() || !dst.isDirectory()) return null;
    } catch { return null; }
    for (const codec of this.codecOrder()) {
      const p = this.resolveBlobPath(sha256, codec);
      try {
        const st = fs.lstatSync(p);
        if (!st.isSymbolicLink() && st.isFile()) return { path: p, codec };
      } catch { /* next */ }
    }
    return null;
  }

  private decodeBlob(storedBuf: Buffer, codec: BlobCodec, expectedSha256: string): Buffer {
    if (codec === 'raw') checkSize(storedBuf.byteLength, this.maxDecompressBytes);
    const raw = codec === 'zstd' ? zstdDecompressSync(storedBuf, { maxOutputLength: this.maxDecompressBytes }) : storedBuf;
    const actual = computeSha256(raw);
    if (actual !== expectedSha256) throw new BlobIntegrityError(expectedSha256, actual);
    return raw;
  }

  private async decodeBlobAsync(storedBuf: Buffer, codec: BlobCodec, expectedSha256: string): Promise<Buffer> {
    if (codec === 'raw') checkSize(storedBuf.byteLength, this.maxDecompressBytes);
    const raw = codec === 'zstd'
      ? await zstdDecompressAsync(storedBuf, { maxOutputLength: this.maxDecompressBytes })
      : storedBuf;
    const actual = await computeSha256Async(raw);
    if (actual !== expectedSha256) throw new BlobIntegrityError(expectedSha256, actual);
    return raw;
  }

  private resolveTraceRefPath(traceId: string): string {
    if (typeof traceId !== 'string' || !traceId.trim() || /[\0/\\:]/.test(traceId) ||
      traceId === '.' || traceId === '..' || traceId.includes('..') || WIN_RESERVED_RE.test(traceId)) {
      throw new Error(`Invalid traceId: ${traceId}`);
    }
    const dir = path.join(this.resolvedRoot, 'traces');
    const resolved = path.resolve(dir, `${traceId}.ref`);
    if (!resolved.startsWith(dir.endsWith(path.sep) ? dir : `${dir}${path.sep}`)) throw new Error(`Invalid traceId: ${traceId}`);
    return resolved;
  }

  has(sha256: string): boolean { return SHA256_RE.test(sha256) && this.findLocalBlob(sha256) !== null; }
  getLocalPath(sha256: string): string | null { return this.findLocalBlob(assertSha256(sha256))?.path ?? null; }

  statSync(sha256: string): StatBlobResult | null {
    const valid = assertSha256(sha256);
    const shardDir = path.join(this.resolvedRoot, valid.slice(0, 2));
    try {
      const dst = fs.lstatSync(shardDir);
      if (dst.isSymbolicLink() || !dst.isDirectory()) return null;
    } catch { return null; }
    const statOpenFlags = OPEN_READ_FLAGS | (fs.constants.O_NONBLOCK ?? 0);
    for (const codec of this.codecOrder()) {
      const p = this.resolveBlobPath(valid, codec);
      let fd: number | null = null;
      try {
        fd = fs.openSync(p, statOpenFlags);
        const st = fs.fstatSync(fd);
        if (!st.isFile()) continue;
        return { sha256: valid, localPath: p, codec, storedBytes: st.size, rawBytes: codec === 'raw' ? st.size : null };
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === 'ENOENT' || code === 'ELOOP' || code === 'ENOTDIR') continue;
        throw err;
      } finally {
        if (fd !== null) { try { fs.closeSync(fd); } catch { /* ignore */ } }
      }
    }
    return null;
  }

  async stat(sha256: string): Promise<StatBlobResult | null> {
    const valid = assertSha256(sha256);
    const shardDir = path.join(this.resolvedRoot, valid.slice(0, 2));
    try {
      const dst = await fsp.lstat(shardDir);
      if (dst.isSymbolicLink() || !dst.isDirectory()) return null;
    } catch { return null; }
    const statOpenFlags = OPEN_READ_FLAGS | (fs.constants.O_NONBLOCK ?? 0);
    for (const codec of this.codecOrder()) {
      const p = this.resolveBlobPath(valid, codec);
      let fh: fsp.FileHandle | null = null;
      try {
        fh = await fsp.open(p, statOpenFlags);
        const st = await fh.stat();
        if (!st.isFile()) continue;
        return { sha256: valid, localPath: p, codec, storedBytes: st.size, rawBytes: codec === 'raw' ? st.size : null };
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === 'ENOENT' || code === 'ELOOP' || code === 'ENOTDIR') continue;
        throw err;
      } finally {
        if (fh !== null) await fh.close().catch(() => {});
      }
    }
    return null;
  }

  putSync(content: string | Buffer, opts: PutBlobOptions = {}): PutBlobResult {
    const rawBuf = typeof content === 'string' ? Buffer.from(content, 'utf8') : content;
    checkSize(rawBuf.byteLength, this.maxDecompressBytes);
    const sha256 = computeSha256(rawBuf);
    const codec: BlobCodec = opts.codec ?? this.defaultCodec;
    const blobPath = this.resolveBlobPath(sha256, codec);
    const now = opts.now ?? Date.now();
    assertNotSymlinkIfExists(path.dirname(blobPath));
    let existingFd: number | null = null;
    try {
      existingFd = fs.openSync(blobPath, OPEN_READ_FLAGS);
      const st = fs.fstatSync(existingFd, { bigint: true });
      const size = Number(st.size);
      if (!st.isFile()) throw new Error(`Refusing non-regular file in CAS path: ${path.basename(blobPath)}`);
      const limit = storedLimit(codec, this.maxDecompressBytes);
      if (size <= limit && (codec !== 'raw' || size === rawBuf.byteLength)) {
        let valid = this.isVerifiedStatMatch(blobPath, st);
        if (!valid) {
          try {
            const stored = readBounded(existingFd, size, limit);
            valid = this.decodeBlob(stored, codec, sha256).byteLength === rawBuf.byteLength;
          } catch (err) {
            if (!isCorruptBlobError(err)) throw err;
            // Replace corrupt content atomically below.
          }
        }
        if (valid) {
          try { fs.futimesSync(existingFd, new Date(now), new Date(now)); } catch { /* ignore */ }
          this.rememberVerified(blobPath, fs.fstatSync(existingFd, { bigint: true }));
          return { sha256, localPath: blobPath, codec, rawBytes: rawBuf.byteLength, storedBytes: size, deduplicated: true, remoteSynced: false };
        }
      }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ELOOP') throw new Error(`Refusing symlink in CAS path: ${path.basename(blobPath)}`);
      if (code !== 'ENOENT') throw err;
    } finally {
      if (existingFd !== null) {
        try { fs.closeSync(existingFd); } catch { /* ignore */ }
      }
    }

    const storedBuf = codec === 'zstd' ? zstdCompressSync(rawBuf) : rawBuf;
    const won = writeAtomicSync(blobPath, storedBuf, true);
    if (!won) {
      const committed = readFileNoFollowSync(blobPath, storedLimit(codec, this.maxDecompressBytes));
      this.decodeBlob(committed, codec, sha256);
      return { sha256, localPath: blobPath, codec, rawBytes: rawBuf.byteLength, storedBytes: committed.byteLength, deduplicated: true, remoteSynced: false };
    }
    this.rememberVerified(blobPath, won);
    return { sha256, localPath: blobPath, codec, rawBytes: rawBuf.byteLength, storedBytes: storedBuf.byteLength, deduplicated: false, remoteSynced: false };
  }

  private async putLocalAsync(content: string | Buffer, opts: PutBlobOptions = {}): Promise<PutBlobResult> {
    const rawBuf = typeof content === 'string' ? Buffer.from(content, 'utf8') : content;
    checkSize(rawBuf.byteLength, this.maxDecompressBytes);
    const sha256 = await computeSha256Async(rawBuf);
    const codec: BlobCodec = opts.codec ?? this.defaultCodec;
    const blobPath = this.resolveBlobPath(sha256, codec);
    const now = opts.now ?? Date.now();
    await assertNotSymlinkIfExistsAsync(path.dirname(blobPath));
    let existingFh: fsp.FileHandle | null = null;
    try {
      existingFh = await fsp.open(blobPath, OPEN_READ_FLAGS);
      const st = await existingFh.stat({ bigint: true });
      const size = Number(st.size);
      if (!st.isFile()) throw new Error(`Refusing non-regular file in CAS path: ${path.basename(blobPath)}`);
      const limit = storedLimit(codec, this.maxDecompressBytes);
      if (size <= limit && (codec !== 'raw' || size === rawBuf.byteLength)) {
        let valid = this.isVerifiedStatMatch(blobPath, st);
        if (!valid) {
          try {
            const stored = await readBoundedAsync(existingFh, size, limit);
            valid = (await this.decodeBlobAsync(stored, codec, sha256)).byteLength === rawBuf.byteLength;
          } catch (err) {
            if (!isCorruptBlobError(err)) throw err;
            // Replace corrupt content atomically below.
          }
        }
        if (valid) {
          await existingFh.utimes(new Date(now), new Date(now)).catch(() => {});
          this.rememberVerified(blobPath, await existingFh.stat({ bigint: true }));
          return { sha256, localPath: blobPath, codec, rawBytes: rawBuf.byteLength, storedBytes: size, deduplicated: true, remoteSynced: false };
        }
      }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ELOOP') throw new Error(`Refusing symlink in CAS path: ${path.basename(blobPath)}`);
      if (code !== 'ENOENT') throw err;
    } finally {
      if (existingFh !== null) {
        await existingFh.close().catch(() => {});
      }
    }

    const storedBuf = codec === 'zstd' ? await zstdCompressAsync(rawBuf) : rawBuf;
    const won = await writeAtomicAsync(blobPath, storedBuf, true);
    if (!won) {
      const committed = await readFileNoFollowAsync(blobPath, storedLimit(codec, this.maxDecompressBytes));
      await this.decodeBlobAsync(committed, codec, sha256);
      return { sha256, localPath: blobPath, codec, rawBytes: rawBuf.byteLength, storedBytes: committed.byteLength, deduplicated: true, remoteSynced: false };
    }
    this.rememberVerified(blobPath, won);
    return { sha256, localPath: blobPath, codec, rawBytes: rawBuf.byteLength, storedBytes: storedBuf.byteLength, deduplicated: false, remoteSynced: false };
  }

  async put(content: string | Buffer, opts: PutBlobOptions = {}): Promise<PutBlobResult> {
    const res = await this.putLocalAsync(content, opts);
    if (opts.syncDeliverable && this.cfg.remoteSync) {
      if (opts.backgroundSync) this.syncToRemote(res.sha256, opts.contentType).catch((e) => this.cfg.onBackgroundSyncError?.(res.sha256, e));
      else res.remoteSynced = await this.syncToRemote(res.sha256, opts.contentType);
    }
    return res;
  }

  private async getLocalAsync(sha256: string): Promise<GetBlobResult | null> {
    const valid = assertSha256(sha256);
    const shardDir = path.join(this.resolvedRoot, valid.slice(0, 2));
    try {
      const dst = await fsp.lstat(shardDir);
      if (dst.isSymbolicLink() || !dst.isDirectory()) return null;
    } catch { return null; }
    for (const codec of this.codecOrder()) {
      const p = this.resolveBlobPath(valid, codec);
      try {
        const stored = await readFileNoFollowAsync(p, storedLimit(codec, this.maxDecompressBytes));
        return { sha256: valid, data: await this.decodeBlobAsync(stored, codec, valid), localPath: p, codec, source: 'local' };
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === 'ENOENT' || code === 'ELOOP' || code === 'ENOTREG') continue;
        throw err;
      }
    }
    return null;
  }

  getSync(sha256: string): GetBlobResult | null {
    const valid = assertSha256(sha256);
    const shardDir = path.join(this.resolvedRoot, valid.slice(0, 2));
    try {
      const dst = fs.lstatSync(shardDir);
      if (dst.isSymbolicLink() || !dst.isDirectory()) return null;
    } catch { return null; }
    for (const codec of this.codecOrder()) {
      const p = this.resolveBlobPath(valid, codec);
      try {
        const stored = readFileNoFollowSync(p, storedLimit(codec, this.maxDecompressBytes));
        return { sha256: valid, data: this.decodeBlob(stored, codec, valid), localPath: p, codec, source: 'local' };
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === 'ENOENT' || code === 'ELOOP' || code === 'ENOTREG') continue;
        throw err;
      }
    }
    return null;
  }

  private withDefaultPullOpts<T extends RemotePullOptions>(opts?: T): T {
    return {
      ...(opts ?? ({} as T)),
      ...(opts?.timeoutMs === undefined && this.pullTimeoutMs !== undefined ? { timeoutMs: this.pullTimeoutMs } : {}),
      ...(opts?.maxRetries === undefined && this.pullMaxRetriesExplicit !== undefined ? { maxRetries: this.pullMaxRetriesExplicit } : {}),
    };
  }

  private async runRemotePullWithRetry<T>(
    opts: RemotePullOptions | undefined,
    execAttempt: (attemptOpts: RemotePullOptions | undefined) => Promise<T>,
    onAttemptError?: () => Promise<void>,
  ): Promise<T> {
    const maxRetries = normalizeNonNegativeInt(opts?.maxRetries, this.pullMaxRetries);
    const timeoutMs = opts?.timeoutMs !== undefined && Number.isFinite(opts.timeoutMs)
      ? Math.max(10, Math.trunc(opts.timeoutMs))
      : this.pullTimeoutMs;
    const callerSignal = opts?.signal;
    for (let attempt = 0; ; attempt++) {
      throwIfAborted(callerSignal);
      let timer: ReturnType<typeof setTimeout> | undefined;
      let onCallerAbort: (() => void) | undefined;
      let timedOut = false;
      try {
        if (timeoutMs === undefined) return await execAttempt(opts);
        const attemptController = new AbortController();
        onCallerAbort = () => attemptController.abort(getAbortReason(callerSignal));
        callerSignal?.addEventListener('abort', onCallerAbort, { once: true });
        return await new Promise<T>((resolve, reject) => {
          timer = setTimeout(() => {
            timedOut = true;
            const timeoutErr = new Error(`Remote CAS pull timed out after ${timeoutMs}ms`);
            attemptController.abort(timeoutErr);
            reject(timeoutErr);
          }, timeoutMs);
          timer.unref?.();
          execAttempt({ ...opts, timeoutMs, signal: attemptController.signal }).then(resolve, reject);
        });
      } catch (err) {
        if (onAttemptError) await onAttemptError();
        if (attempt >= maxRetries || (!timedOut && !isRetryableCasPullError(err, callerSignal))) {
          throw err;
        }
        const delayMs = Math.min(this.pullRetryMaxDelayMs, this.pullRetryBaseDelayMs * 2 ** attempt);
        await sleepWithAbort(delayMs, callerSignal);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
        if (onCallerAbort) callerSignal?.removeEventListener('abort', onCallerAbort);
      }
    }
  }

  private pullRemoteBlob(
    remoteSync: RemoteBlobSyncAdapter,
    sha256: string,
    opts?: RemotePullOptions,
  ): Promise<RemotePullResult | null> {
    return remoteSync.handlesPullRetry
      ? remoteSync.pull(sha256, this.withDefaultPullOpts(opts))
      : this.runRemotePullWithRetry(opts, (attemptOpts) => remoteSync.pull(sha256, attemptOpts));
  }

  private async persistRemoteBlobAsync(sha256: string, remote: RemotePullResult): Promise<GetBlobResult & { storedBytes: number }> {
    const rawBuf = await this.decodeBlobAsync(remote.data, remote.codec ?? 'raw', sha256);
    const written = await this.putLocalAsync(rawBuf, { codec: this.defaultCodec });
    return {
      sha256, data: rawBuf, localPath: written.localPath, codec: written.codec, storedBytes: written.storedBytes, source: 'remote',
      ...(remote.contentType !== undefined ? { contentType: remote.contentType } : {}),
    };
  }

  async get(sha256: string, opts?: RemotePullOptions): Promise<GetBlobResult | null> {
    const valid = assertSha256(sha256);
    const local = await this.getLocalAsync(valid);
    if (local !== null) return local;
    const remoteSync = this.cfg.remoteSync;
    if (!remoteSync) return null;
    throwIfAborted(opts?.signal);
    const remote = await this.pullRemoteBlob(remoteSync, valid, opts);
    if (!remote) return null;
    const { storedBytes: _storedBytes, ...result } = await this.persistRemoteBlobAsync(valid, remote);
    return result;
  }

  async getMany(sha256s: Iterable<string>, opts?: RemotePullManyOptions): Promise<Map<string, GetBlobResult | null>> {
    const unique = dedupeValidSha256s(sha256s);
    const results = new Map<string, GetBlobResult | null>();
    if (unique.length === 0) return results;
    throwIfAborted(opts?.signal);

    const missing: string[] = [];
    for (const sha of unique) {
      const local = await this.getLocalAsync(sha);
      if (local !== null) results.set(sha, local);
      else missing.push(sha);
    }
    if (missing.length === 0) return results;

    const remoteSync = this.cfg.remoteSync;
    if (!remoteSync) {
      for (const sha of missing) results.set(sha, null);
      return results;
    }

    const concurrency = Math.min(missing.length, normalizePositiveInt(opts?.concurrency, this.pullConcurrency));
    if (typeof remoteSync.pullMany === 'function') {
      const pulled = await remoteSync.pullMany(missing, { ...this.withDefaultPullOpts(opts), concurrency });
      for (const sha of missing) {
        const remote = pulled.get(sha) ?? null;
        pulled.delete(sha);
        if (!remote) {
          results.set(sha, null);
        } else {
          const { storedBytes: _storedBytes, ...entry } = await this.persistRemoteBlobAsync(sha, remote);
          results.set(sha, entry);
        }
      }
      return results;
    }

    await runConcurrentBatch(missing, concurrency, opts?.signal, async (sha, signal) => {
      results.set(sha, await this.get(sha, { ...opts, signal }));
    });
    return results;
  }

  async pullMany(sha256s: Iterable<string>, opts?: RemotePullManyOptions): Promise<Map<string, GetBlobResult | null>> {
    return this.getMany(sha256s, opts);
  }

  /**
   * Hydrate a single blob to local CAS on disk and return only its path & metadata (no payload Buffer retained).
   * Streams directly to disk when the configured `RemoteBlobSyncAdapter` supports `pullToFile`.
   */
  async hydrate(sha256: string, opts?: RemotePullOptions): Promise<HydrateBlobResult | null> {
    const valid = assertSha256(sha256);
    const localStat = await this.stat(valid);
    if (localStat !== null) {
      return { ...localStat, source: 'local' };
    }
    const remoteSync = this.cfg.remoteSync;
    if (!remoteSync) return null;
    throwIfAborted(opts?.signal);

    if (typeof remoteSync.pullToFile === 'function') {
      const codec: BlobCodec = this.defaultCodec;
      const blobPath = this.resolveBlobPath(valid, codec);
      const dir = path.dirname(blobPath);
      await fsp.mkdir(dir, { recursive: true });
      await assertNotSymlinkIfExistsAsync(dir);
      await assertNotSymlinkIfExistsAsync(blobPath);
      const tmpPath = `${blobPath}.tmp.${process.pid}.${crypto.randomBytes(6).toString('hex')}`;
      const pullOpts: RemotePullToFileOptions = {
        ...this.withDefaultPullOpts(opts),
        compress: codec === 'zstd',
        maxBytes: this.maxDecompressBytes,
      };
      let pulled: RemotePullToFileResult | null = null;
      let fh: fsp.FileHandle | null = null;
      let published = false;
      this.inFlightTmpPaths.add(tmpPath);
      try {
        pulled = remoteSync.handlesPullRetry
          ? await remoteSync.pullToFile(valid, tmpPath, pullOpts)
          : await this.runRemotePullWithRetry(
              pullOpts,
              (attemptOpts) => remoteSync.pullToFile!(valid, tmpPath, { ...pullOpts, ...attemptOpts }),
              () => fsp.unlink(tmpPath).catch(() => {}),
            );
        if (!pulled) return null;
        checkSize(pulled.bytes, this.maxDecompressBytes);

        fh = await fsp.open(tmpPath, OPEN_READ_FLAGS);
        const now = new Date();
        await fh.utimes(now, now).catch(() => {});
        if (process.platform !== 'win32') {
          await fh.chmod(0o600);
        }
        await assertNotSymlinkIfExistsAsync(dir);
        await assertNotSymlinkIfExistsAsync(blobPath);
        await fsp.rename(tmpPath, blobPath);
        published = true;
        const st = await fh.stat({ bigint: true });
        this.rememberVerified(blobPath, st);
        return {
          sha256: valid,
          localPath: blobPath,
          codec,
          storedBytes: Number(st.size),
          rawBytes: pulled.bytes,
          source: 'remote',
          ...(pulled.contentType !== undefined ? { contentType: pulled.contentType } : {}),
        };
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (pulled && (code === 'EEXIST' || code === 'EPERM')) {
          const existing = await this.stat(valid);
          if (existing) {
            return {
              ...existing,
              rawBytes: pulled.bytes,
              source: 'remote',
              ...(pulled.contentType !== undefined ? { contentType: pulled.contentType } : {}),
            };
          }
        }
        throw err;
      } finally {
        if (fh !== null) await fh.close().catch(() => {});
        if (!published) await fsp.unlink(tmpPath).catch(() => {});
        this.inFlightTmpPaths.delete(tmpPath);
      }
    }

    const remote = await this.pullRemoteBlob(remoteSync, valid, opts);
    if (!remote) return null;
    const persisted = await this.persistRemoteBlobAsync(valid, remote);
    return {
      sha256: valid,
      localPath: persisted.localPath,
      codec: persisted.codec,
      storedBytes: persisted.storedBytes,
      rawBytes: persisted.data.byteLength,
      source: 'remote',
      ...(remote.contentType !== undefined ? { contentType: remote.contentType } : {}),
    };
  }

  /**
   * Hydrate a batch of blobs directly to local CAS on disk with bounded concurrency,
   * returning only path & metadata (zero batch Buffer residency in V8 heap).
   */
  async hydrateMany(sha256s: Iterable<string>, opts?: RemotePullManyOptions): Promise<Map<string, HydrateBlobResult | null>> {
    const unique = dedupeValidSha256s(sha256s);
    const results = new Map<string, HydrateBlobResult | null>();
    if (unique.length === 0) return results;
    throwIfAborted(opts?.signal);

    const missing: string[] = [];
    for (const sha of unique) {
      const localStat = await this.stat(sha);
      if (localStat !== null) results.set(sha, { ...localStat, source: 'local' });
      else missing.push(sha);
    }
    if (missing.length === 0) return results;

    const remoteSync = this.cfg.remoteSync;
    if (!remoteSync) {
      for (const sha of missing) results.set(sha, null);
      return results;
    }

    const concurrency = Math.min(missing.length, normalizePositiveInt(opts?.concurrency, this.pullConcurrency));
    await runConcurrentBatch(missing, concurrency, opts?.signal, async (sha, signal) => {
      results.set(sha, await this.hydrate(sha, { ...opts, signal }));
    });
    return results;
  }

  async getText(sha256: string): Promise<string | null> { return (await this.get(sha256))?.data.toString('utf8') ?? null; }

  async probeMissingRemote(sha256s: Iterable<string>, opts?: RemotePullManyOptions): Promise<string[]> {
    const unique = dedupeValidSha256s(sha256s);
    if (unique.length === 0) return [];
    throwIfAborted(opts?.signal);
    const remoteSync = this.cfg.remoteSync;
    if (!remoteSync) return unique;
    if (typeof remoteSync.probeMissing === 'function') {
      return await remoteSync.probeMissing(unique, opts);
    }
    if (typeof remoteSync.head !== 'function') {
      return unique;
    }
    const concurrency = Math.min(unique.length, normalizePositiveInt(opts?.concurrency, DEFAULT_CAS_PUSH_CONCURRENCY));
    const missingSet = new Set<string>();
    await runConcurrentBatch(unique, concurrency, opts?.signal, async (sha, signal) => {
      try {
        const exists = await remoteSync.head!(sha, {
          ...(opts?.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
          ...(opts?.maxRetries !== undefined ? { maxRetries: opts.maxRetries } : {}),
          signal,
        });
        if (!exists) missingSet.add(sha);
      } catch (err) {
        const status = (err as { status?: number } | null)?.status;
        if (status === 405 || status === 501) {
          missingSet.add(sha);
          return;
        }
        throw err;
      }
    });
    return unique.filter((sha) => missingSet.has(sha));
  }

  async syncToRemote(sha256: string, contentType?: string, opts?: RemoteSyncOptions): Promise<boolean> {
    const valid = assertSha256(sha256);
    const remoteSync = this.cfg.remoteSync;
    if (!remoteSync) return false;
    throwIfAborted(opts?.signal);
    const localStat = await this.stat(valid);
    if (!localStat) throw new Error(`Cannot sync missing local blob ${valid}`);
    throwIfAborted(opts?.signal);
    if (!opts?.skipHead && typeof remoteSync.head === 'function') {
      try {
        const exists = await remoteSync.head(valid, {
          ...(opts?.signal ? { signal: opts.signal } : {}),
          ...(opts?.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
        });
        if (exists) return true;
      } catch (err) {
        const status = (err as { status?: number } | null)?.status;
        if (status !== 405 && status !== 501) throw err;
      }
    }
    throwIfAborted(opts?.signal);
    const local = await this.getLocalAsync(valid);
    if (!local) throw new Error(`Cannot sync missing local blob ${valid}`);
    throwIfAborted(opts?.signal);
    const meta: BlobMetadata = {
      sha256: valid,
      codec: 'raw',
      rawBytes: local.data.byteLength,
      storedBytes: local.data.byteLength,
      createdAt: Date.now(),
      ...(contentType !== undefined ? { contentType } : {}),
    };
    const pushOpts: RemotePushOptions | undefined =
      opts?.signal !== undefined || opts?.timeoutMs !== undefined
        ? {
            ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
            ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
          }
        : undefined;
    if (pushOpts !== undefined) {
      await remoteSync.push(valid, local.data, meta, pushOpts);
    } else {
      await remoteSync.push(valid, local.data, meta);
    }
    return true;
  }

  async syncManyToRemote(sha256s: Iterable<string>, opts?: RemoteSyncManyOptions): Promise<boolean> {
    if (!this.cfg.remoteSync) return false;
    const unique = dedupeValidSha256s(sha256s);
    if (unique.length === 0) return true;
    const callerSignal = opts?.signal;
    throwIfAborted(callerSignal);
    for (const sha of unique) {
      throwIfAborted(callerSignal);
      if (!(await this.stat(sha))) throw new Error(`Cannot sync missing local blob ${sha}`);
    }
    let missing: string[];
    let skipHead = true;
    try {
      missing = await this.probeMissingRemote(unique, {
        ...(callerSignal ? { signal: callerSignal } : {}),
        ...(opts?.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
        ...(opts?.concurrency !== undefined ? { concurrency: opts.concurrency } : {}),
      });
    } catch (probeErr) {
      if (callerSignal?.aborted) {
        throw callerSignal.reason ?? probeErr;
      }
      // If batch/HEAD probing is blocked by an intermediate proxy or transient error,
      // fall back to direct PUTs so a probe-only failure never drops completed turn artifacts.
      const status = (probeErr as { status?: number } | null)?.status;
      missing = unique;
      skipHead = status === 401 || status === 403 || status === 405 || status === 501;
    }
    if (missing.length === 0) return true;
    throwIfAborted(callerSignal);

    const concurrency = Math.min(missing.length, normalizePositiveInt(opts?.concurrency, DEFAULT_CAS_PUSH_CONCURRENCY));
    await runConcurrentBatch(
      missing,
      concurrency,
      callerSignal,
      async (sha, signal) => {
        await this.syncToRemote(sha, opts?.contentType, {
          skipHead,
          signal,
          ...(opts?.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
        });
      },
      (firstError, firstSha) => {
        if (
          !callerSignal?.aborted &&
          firstError instanceof Error &&
          Object.isExtensible(firstError) &&
          firstSha &&
          !(firstError as { sha256?: string }).sha256
        ) {
          Object.assign(firstError, { sha256: firstSha });
        }
      },
    );
    return true;
  }

  /** Atomically stores UTF-8 trace text in local CAS (`<root>/<aa>/<sha256>[.zst]`) and updates `<root>/traces/<traceId>.ref`. */
  writeTraceAtomic(traceId: string, content: string): string {
    const refPath = this.resolveTraceRefPath(traceId);
    const written = this.putSync(content);
    writeAtomicSync(refPath, written.sha256, false);
    return written.localPath;
  }

  /** Reads UTF-8 trace text directly from local CAS without any remote hairpin. */
  readTrace(traceId: string): string | null {
    const refPath = this.resolveTraceRefPath(traceId);
    assertNotSymlinkIfExists(path.dirname(refPath));
    let sha256: string | null = null;
    try {
      sha256 = readFileNoFollowSync(refPath, MAX_TRACE_REF_BYTES).toString('utf8').trim();
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      if (SHA256_RE.test(traceId)) sha256 = traceId;
    }
    return sha256 && SHA256_RE.test(sha256) ? (this.getSync(sha256)?.data.toString('utf8') ?? null) : null;
  }

  /**
   * Best-effort mtime refresh for a cached local blob so active reuse updates LRU order
   * and keeps the blob inside `sweepGc`'s in-flight grace window.
   */
  touch(sha256: string, now: number = Date.now()): boolean {
    const valid = assertSha256(sha256);
    const found = this.findLocalBlob(valid);
    if (!found) return false;
    const tsMs = Number.isFinite(now) && now > 0 ? now : Date.now();
    const d = new Date(tsMs);
    let fd: number | null = null;
    try {
      fd = fs.openSync(found.path, OPEN_READ_FLAGS);
      const st = fs.fstatSync(fd);
      if (!st.isFile()) return false;
      try {
        fs.futimesSync(fd, d, d);
      } catch {
        if (process.platform !== 'win32') return false;
        const lst = fs.lstatSync(found.path);
        if (lst.isSymbolicLink() || !lst.isFile()) return false;
        fs.utimesSync(found.path, d, d);
      }
      if (this.verified.has(found.path)) {
        this.rememberVerified(found.path, fs.fstatSync(fd, { bigint: true }));
      }
      return true;
    } catch {
      return false;
    } finally {
      if (fd !== null) {
        try { fs.closeSync(fd); } catch { /* ignore */ }
      }
    }
  }

  private collectProtectedSha256(extra?: ReadonlySet<string>): Set<string> {
    const protectedSet = new Set<string>();
    if (extra) {
      for (const sha of extra) {
        if (SHA256_RE.test(sha)) protectedSet.add(sha);
      }
    }

    // 1. Protect blobs referenced by pending completion recovery checkpoints (`<root>/pending-turns/<scope>/*.json`).
    const pendingRoot = path.toNamespacedPath(path.join(this.resolvedRoot, 'pending-turns'));
    try {
      const st = fs.lstatSync(pendingRoot);
      if (!st.isSymbolicLink() && st.isDirectory()) {
        for (const scopeEntry of fs.readdirSync(pendingRoot, { withFileTypes: true })) {
          if (!scopeEntry.isDirectory()) continue;
          const scopeDir = path.join(pendingRoot, scopeEntry.name);
          let files: fs.Dirent[];
          try { files = fs.readdirSync(scopeDir, { withFileTypes: true }); } catch { continue; }
          for (const file of files) {
            if (!file.isFile() || !PENDING_TURN_FILE_RE.test(file.name)) continue;
            try {
              const raw = readFileNoFollowSync(path.join(scopeDir, file.name), MAX_PENDING_TURN_JSON_BYTES).toString('utf8');
              const parsed = JSON.parse(raw) as { encoded?: unknown; uploads?: unknown };
              if (Array.isArray(parsed?.uploads)) {
                for (const sha of parsed.uploads) {
                  if (typeof sha === 'string' && SHA256_RE.test(sha)) protectedSet.add(sha);
                }
              }
              if (typeof parsed?.encoded === 'string') {
                try {
                  const frame = JSON.parse(parsed.encoded) as { outputSha256?: unknown };
                  if (typeof frame?.outputSha256 === 'string' && SHA256_RE.test(frame.outputSha256)) {
                    protectedSet.add(frame.outputSha256);
                  }
                } catch { /* ignore malformed encoded frame */ }
              }
            } catch { /* ignore unreadable/corrupt pending token */ }
          }
        }
      }
    } catch { /* pending-turns dir absent or unreadable */ }

    // 2. Protect blobs referenced by local trace refs (`<root>/traces/*.ref`).
    const tracesRefDir = path.join(this.resolvedRoot, 'traces');
    try {
      const st = fs.lstatSync(tracesRefDir);
      if (!st.isSymbolicLink() && st.isDirectory()) {
        for (const file of fs.readdirSync(tracesRefDir, { withFileTypes: true })) {
          if (!file.isFile() || !file.name.endsWith('.ref')) continue;
          try {
            const sha = readFileNoFollowSync(path.join(tracesRefDir, file.name), MAX_TRACE_REF_BYTES).toString('utf8').trim();
            if (SHA256_RE.test(sha)) protectedSet.add(sha);
          } catch { /* ignore unreadable ref */ }
        }
      }
    } catch { /* traces ref dir absent or unreadable */ }

    return protectedSet;
  }

  /**
   * Safe TTL + capacity (oldest-mtime-first) GC for local CAS blobs (`<root>/<aa>/<sha256>[.zst]`).
   *
   * Safety guarantees:
   * - Never follows symlinks (root, shard dirs, pending-turns, traces, or blob files).
   * - Never deletes blobs referenced by `pending-turns/` completion recovery checkpoints,
   *   `traces/*.ref`, or `opts.protectedSha256`.
   * - Never deletes blobs newer than `minAgeMs` (default 30 min) so in-flight turns are safe.
   * - Sweeps stale `.tmp.*` partial write files older than `staleTmpGraceMs` (default 10 min).
   * - Re-checks `lstatSync` right before unlinking to avoid racing with concurrent `putSync`/`touch`.
   */
  sweepGc(opts: LocalCasGcOptions = {}): LocalCasGcStats {
    const now = opts.now ?? Date.now();
    const dryRun = opts.dryRun ?? false;
    const ttlMs = opts.ttlMs === undefined ? DEFAULT_CAS_BLOB_TTL_MS : opts.ttlMs;
    const maxTotalBytes = opts.maxTotalBytes === undefined ? DEFAULT_CAS_BLOB_MAX_BYTES : opts.maxTotalBytes;
    const minAgeMs = Math.max(0, opts.minAgeMs ?? DEFAULT_CAS_BLOB_MIN_AGE_MS);
    const staleTmpGraceMs = Math.max(0, opts.staleTmpGraceMs ?? DEFAULT_CAS_STALE_TMP_GRACE_MS);
    const ttlEnabled = Number.isFinite(ttlMs) && ttlMs > 0;
    const capacityEnabled = Number.isFinite(maxTotalBytes) && maxTotalBytes > 0;

    let sweptBlobFiles = 0;
    let sweptExpiredFiles = 0;
    let sweptCapacityFiles = 0;
    let sweptTmpFiles = 0;
    let freedBytes = 0;

    try {
      const rootStat = fs.lstatSync(this.resolvedRoot);
      if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return emptyGcStats(dryRun);
    } catch {
      return emptyGcStats(dryRun);
    }

    const protectedSha256 = this.collectProtectedSha256(opts.protectedSha256);

    interface BlobCandidate {
      fullPath: string;
      sha256: string;
      size: number;
      mtimeMs: number;
      isProtected: boolean;
    }

    const candidates: BlobCandidate[] = [];
    let rootEntries: fs.Dirent[];
    try {
      rootEntries = fs.readdirSync(this.resolvedRoot, { withFileTypes: true });
    } catch {
      rootEntries = [];
    }

    for (const shardEntry of rootEntries) {
      if (!shardEntry.isDirectory() || !SHARD_DIR_RE.test(shardEntry.name)) continue;
      const shardPath = path.join(this.resolvedRoot, shardEntry.name);
      let files: fs.Dirent[];
      try {
        const shardStat = fs.lstatSync(shardPath);
        if (shardStat.isSymbolicLink() || !shardStat.isDirectory()) continue;
        files = fs.readdirSync(shardPath, { withFileTypes: true });
      } catch {
        continue;
      }

      for (const file of files) {
        if (!file.isFile()) continue;
        const fullPath = path.join(shardPath, file.name);
        let st: fs.Stats;
        try {
          st = fs.lstatSync(fullPath);
          if (st.isSymbolicLink() || !st.isFile()) continue;
        } catch {
          continue;
        }

        if (file.name.includes('.tmp.')) {
          if (this.inFlightTmpPaths.has(fullPath)) continue;
          if (now - st.mtimeMs >= staleTmpGraceMs && !hasLiveCasTmpWriter(file.name)) {
            if (!dryRun) {
              try { fs.unlinkSync(fullPath); } catch { continue; }
            }
            sweptTmpFiles += 1;
            freedBytes += st.size;
          }
          continue;
        }

        const shaCandidate = file.name.endsWith('.zst') ? file.name.slice(0, -4) : file.name;
        if (!SHA256_RE.test(shaCandidate) || !shaCandidate.startsWith(shardEntry.name)) continue;

        const isProtected = protectedSha256.has(shaCandidate) || (now - st.mtimeMs < minAgeMs);
        candidates.push({
          fullPath,
          sha256: shaCandidate,
          size: st.size,
          mtimeMs: st.mtimeMs,
          isProtected,
        });
      }
    }

    // Phase 1: TTL eviction for unprotected blobs older than ttlMs.
    const survivors: BlobCandidate[] = [];
    for (const cand of candidates) {
      if (!cand.isProtected && ttlEnabled && now - cand.mtimeMs >= ttlMs) {
        if (!dryRun) {
          try {
            const fresh = fs.lstatSync(cand.fullPath);
            if (fresh.isSymbolicLink() || !fresh.isFile()) continue;
            if (now - fresh.mtimeMs < minAgeMs || now - fresh.mtimeMs < ttlMs) {
              survivors.push({
                ...cand,
                size: fresh.size,
                mtimeMs: fresh.mtimeMs,
                isProtected: now - fresh.mtimeMs < minAgeMs,
              });
              continue;
            }
            fs.unlinkSync(cand.fullPath);
            this.verified.delete(cand.fullPath);
            sweptExpiredFiles += 1;
            sweptBlobFiles += 1;
            freedBytes += fresh.size;
          } catch {
            // Ignore races
          }
        } else {
          sweptExpiredFiles += 1;
          sweptBlobFiles += 1;
          freedBytes += cand.size;
        }
      } else {
        survivors.push(cand);
      }
    }

    // Phase 2: Capacity eviction (oldest mtime first) on remaining unprotected blobs.
    let keptBytes = 0;
    for (const s of survivors) keptBytes += s.size;
    const evicted = new Set<string>();

    if (capacityEnabled && keptBytes > maxTotalBytes) {
      const evictable = survivors
        .filter((s) => !s.isProtected)
        .sort((a, b) => a.mtimeMs - b.mtimeMs || a.fullPath.localeCompare(b.fullPath));

      for (const cand of evictable) {
        if (keptBytes <= maxTotalBytes) break;
        if (!dryRun) {
          try {
            const fresh = fs.lstatSync(cand.fullPath);
            if (fresh.isSymbolicLink() || !fresh.isFile()) {
              evicted.add(cand.fullPath);
              keptBytes = Math.max(0, keptBytes - cand.size);
              continue;
            }
            if (now - fresh.mtimeMs < minAgeMs) {
              cand.isProtected = true;
              continue;
            }
            fs.unlinkSync(cand.fullPath);
            this.verified.delete(cand.fullPath);
            evicted.add(cand.fullPath);
            keptBytes = Math.max(0, keptBytes - fresh.size);
            sweptCapacityFiles += 1;
            sweptBlobFiles += 1;
            freedBytes += fresh.size;
          } catch {
            // Ignore races
          }
        } else {
          evicted.add(cand.fullPath);
          keptBytes = Math.max(0, keptBytes - cand.size);
          sweptCapacityFiles += 1;
          sweptBlobFiles += 1;
          freedBytes += cand.size;
        }
      }
    }

    let keptBlobFiles = 0;
    let protectedBlobFiles = 0;
    for (const s of survivors) {
      if (evicted.has(s.fullPath)) continue;
      keptBlobFiles += 1;
      if (s.isProtected) protectedBlobFiles += 1;
    }

    return {
      sweptBlobFiles,
      sweptExpiredFiles,
      sweptCapacityFiles,
      sweptTmpFiles,
      freedBytes,
      keptBlobFiles,
      keptBytes,
      protectedBlobFiles,
      dryRun,
    };
  }
}
