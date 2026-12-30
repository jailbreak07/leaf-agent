import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { zstdCompress, zstdCompressSync } from 'node:zlib';
import { redactSecrets } from '../../../../platform/src/index.ts';
import { CAS_CODEC, getTraceBlobPath } from '../../../../store/src/index.ts';
import type { KernelDb } from '../db.ts';

const DAY_MS = 86_400_000;

export interface PutTraceOptions {
  retentionDays?: number;
  expiresAt?: number | null;
  pinned?: boolean;
  now?: number;
}

export interface PutTraceResult {
  id: string;
  sha256: string;
  bytes: number;
  compressedBytes: number;
  codec: typeof CAS_CODEC;
  blobPath: string;
  deduplicated: boolean;
  expiresAt: number | null;
  pinned: boolean;
}

export interface WrittenTraceBlob {
  sha256: string;
  bytes: number;
  compressedBytes: number;
  codec: typeof CAS_CODEC;
  blobPath: string;
  deduplicated: boolean;
}

const CAS_DIR_MODE = 0o700;
const CAS_BLOB_MODE = 0o600;
const ASYNC_ZSTD_COMPRESS_THRESHOLD_BYTES = 4 * 1024;
const ASYNC_ZSTD_MAX_CONCURRENCY = 4;

let activeAsyncZstdJobs = 0;
const pendingAsyncZstdWaiters: Array<() => void> = [];

async function acquireAsyncZstdSlot(): Promise<void> {
  if (activeAsyncZstdJobs < ASYNC_ZSTD_MAX_CONCURRENCY) {
    activeAsyncZstdJobs += 1;
    return;
  }
  await new Promise<void>((resolve) => {
    pendingAsyncZstdWaiters.push(resolve);
  });
  activeAsyncZstdJobs += 1;
}

function releaseAsyncZstdSlot(): void {
  activeAsyncZstdJobs = Math.max(0, activeAsyncZstdJobs - 1);
  const next = pendingAsyncZstdWaiters.shift();
  if (next) next();
}

/**
 * Compresses a payload with native zstd. Payloads at or above 4 KiB are offloaded
 * to the libuv threadpool via `zlib.zstdCompress` under a bounded concurrency limit
 * so large concurrent worker turns do not stall the Kernel event loop.
 */
export async function zstdCompressBoundedAsync(contentBuf: Buffer): Promise<Buffer> {
  if (contentBuf.byteLength < ASYNC_ZSTD_COMPRESS_THRESHOLD_BYTES) {
    return zstdCompressSync(contentBuf);
  }
  await acquireAsyncZstdSlot();
  try {
    return await new Promise<Buffer>((resolve, reject) => {
      zstdCompress(contentBuf, (err, compressed) => {
        if (err) reject(err);
        else resolve(compressed);
      });
    });
  } finally {
    releaseAsyncZstdSlot();
  }
}

function ensurePrivateDirPermissionsBestEffort(dirPath: string): void {
  if (process.platform === 'win32') return;
  try {
    const st = fs.lstatSync(dirPath);
    if (!st.isSymbolicLink() && st.isDirectory() && (st.mode & 0o077) !== 0) {
      fs.chmodSync(dirPath, CAS_DIR_MODE);
    }
  } catch {
    // Ignore read-only/non-owned directory chmod errors
  }
}

async function ensurePrivateDirPermissionsBestEffortAsync(dirPath: string): Promise<void> {
  if (process.platform === 'win32') return;
  try {
    const st = await fs.promises.lstat(dirPath);
    if (!st.isSymbolicLink() && st.isDirectory() && (st.mode & 0o077) !== 0) {
      await fs.promises.chmod(dirPath, CAS_DIR_MODE);
    }
  } catch {
    // Ignore read-only/non-owned directory chmod errors
  }
}

/**
 * Asynchronous companion to `writeTraceBlobAtomic`: redacts secrets, deduplicates on disk,
 * offloads zstd compression to the libuv threadpool with bounded concurrency, and writes
 * atomically via temp file + rename without blocking the Kernel event loop.
 */
export async function writeTraceBlobAtomicAsync(
  tracesDir: string,
  content: string | Buffer,
  now: number = Date.now(),
  knownSha256?: string,
): Promise<WrittenTraceBlob> {
  const buf = typeof content === 'string' ? Buffer.from(redactSecrets(content), 'utf8') : content;
  const written = await writeBlobAtomicAsync(
    tracesDir, buf, now, typeof content === 'string' ? undefined : knownSha256,
  );
  return {
    sha256: written.sha256,
    bytes: buf.byteLength,
    compressedBytes: written.compressedBytes,
    codec: CAS_CODEC,
    blobPath: written.blobPath,
    deduplicated: written.deduplicated,
  };
}

async function writeBlobAtomicAsync(
  tracesDir: string,
  contentBuf: Buffer,
  now: number = Date.now(),
  knownSha256?: string,
): Promise<{ sha256: string; compressedBytes: number; blobPath: string; deduplicated: boolean }> {
  // Callers that already hashed an immutable buffer can carry the digest
  // through. The default still computes it here for all existing callers.
  const sha256 = knownSha256 ?? crypto.createHash('sha256').update(contentBuf).digest('hex');
  const blobPath = getTraceBlobPath(tracesDir, sha256);

  try {
    const stat = await fs.promises.stat(blobPath);
    if (stat.isFile()) {
      if (process.platform !== 'win32' && (stat.mode & 0o077) !== 0) {
        try {
          await fs.promises.chmod(blobPath, CAS_BLOB_MODE);
        } catch {
          // Ignore read-only/non-owned file chmod errors
        }
      }
      const nowDate = new Date(now);
      try {
        await fs.promises.utimes(blobPath, nowDate, nowDate);
      } catch {
        // Ignore read-only/race errors when refreshing dedup blob mtime
      }
      return {
        sha256,
        compressedBytes: stat.size,
        blobPath,
        deduplicated: true,
      };
    }
  } catch {
    // Not yet on disk; proceed to write
  }

  const prefixDir = path.dirname(blobPath);
  await fs.promises.mkdir(tracesDir, { recursive: true, mode: CAS_DIR_MODE });
  await fs.promises.mkdir(prefixDir, { recursive: true, mode: CAS_DIR_MODE });
  await ensurePrivateDirPermissionsBestEffortAsync(tracesDir);
  await ensurePrivateDirPermissionsBestEffortAsync(prefixDir);

  const compressed = await zstdCompressBoundedAsync(contentBuf);
  const tmpPath = `${blobPath}.tmp.${process.pid}.${crypto.randomBytes(6).toString('hex')}`;
  try {
    await fs.promises.writeFile(tmpPath, compressed, { mode: CAS_BLOB_MODE });
    if (process.platform !== 'win32') {
      try {
        await fs.promises.chmod(tmpPath, CAS_BLOB_MODE);
      } catch {
        // Ignore if mocked or unsupported fs
      }
    }
    await fs.promises.rename(tmpPath, blobPath);
  } catch (err) {
    try {
      await fs.promises.unlink(tmpPath);
    } catch {
      // Ignore cleanup error
    }
    throw err;
  }

  return {
    sha256,
    compressedBytes: compressed.byteLength,
    blobPath,
    deduplicated: false,
  };
}

/**
 * Atomically write UTF-8/Buffer content to `traces/<sha256[0..2]>/<sha256>.zst`
 * using Node 24 native zstd (shared single source of truth across kernel, execd, and runner).
 * String content is always passed through `redactSecrets()` before hashing & compression so CAS
 * never persists unredacted credentials on disk.
 */
export function writeTraceBlobAtomic(
  tracesDir: string,
  content: string | Buffer,
  now: number = Date.now(),
): WrittenTraceBlob {
  const buf = typeof content === 'string' ? Buffer.from(redactSecrets(content), 'utf8') : content;
  const written = writeBlobAtomic(tracesDir, buf, now);
  return {
    sha256: written.sha256,
    bytes: buf.byteLength,
    compressedBytes: written.compressedBytes,
    codec: CAS_CODEC,
    blobPath: written.blobPath,
    deduplicated: written.deduplicated,
  };
}

function writeBlobAtomic(
  tracesDir: string,
  contentBuf: Buffer,
  now: number = Date.now(),
): { sha256: string; compressedBytes: number; blobPath: string; deduplicated: boolean } {
  const sha256 = crypto.createHash('sha256').update(contentBuf).digest('hex');
  const blobPath = getTraceBlobPath(tracesDir, sha256);

  try {
    const stat = fs.statSync(blobPath);
    if (stat.isFile()) {
      if (process.platform !== 'win32' && (stat.mode & 0o077) !== 0) {
        try {
          fs.chmodSync(blobPath, CAS_BLOB_MODE);
        } catch {
          // Ignore read-only/non-owned file chmod errors
        }
      }
      const nowDate = new Date(now);
      try {
        fs.utimesSync(blobPath, nowDate, nowDate);
      } catch {
        // Ignore read-only/race errors when refreshing dedup blob mtime
      }
      return {
        sha256,
        compressedBytes: stat.size,
        blobPath,
        deduplicated: true,
      };
    }
  } catch {
    // Not yet on disk; proceed to write
  }

  const prefixDir = path.dirname(blobPath);
  fs.mkdirSync(tracesDir, { recursive: true, mode: CAS_DIR_MODE });
  fs.mkdirSync(prefixDir, { recursive: true, mode: CAS_DIR_MODE });
  ensurePrivateDirPermissionsBestEffort(tracesDir);
  ensurePrivateDirPermissionsBestEffort(prefixDir);

  const compressed = zstdCompressSync(contentBuf);
  const tmpPath = `${blobPath}.tmp.${process.pid}.${crypto.randomBytes(6).toString('hex')}`;
  try {
    fs.writeFileSync(tmpPath, compressed, { mode: CAS_BLOB_MODE });
    if (process.platform !== 'win32') {
      try {
        fs.chmodSync(tmpPath, CAS_BLOB_MODE);
      } catch {
        // Ignore if mocked or unsupported fs
      }
    }
    fs.renameSync(tmpPath, blobPath);
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup error
    }
    throw err;
  }

  return {
    sha256,
    compressedBytes: compressed.byteLength,
    blobPath,
    deduplicated: false,
  };
}

/**
 * Write content to CAS (`traces/<prefix>/<sha256>.zst`) and upsert `trace_index`.
 */
export function putTrace(
  db: KernelDb | DatabaseSync,
  tracesDir: string,
  id: string,
  content: string | Buffer,
  opts: PutTraceOptions = {},
): PutTraceResult {
  const now = opts.now ?? Date.now();
  const pinned = opts.pinned ?? false;
  const contentBuf = typeof content === 'string' ? Buffer.from(redactSecrets(content), 'utf8') : content;

  const { sha256, compressedBytes, blobPath, deduplicated } = writeBlobAtomic(tracesDir, contentBuf, now);

  let expiresAt: number | null;
  if (opts.expiresAt !== undefined) {
    expiresAt = opts.expiresAt;
  } else if (pinned) {
    expiresAt = null;
  } else {
    const retentionDays = opts.retentionDays ?? 14;
    expiresAt = retentionDays > 0 ? now + retentionDays * DAY_MS : null;
  }

  const rawDb = 'raw' in db ? db.raw : db;
  rawDb
    .prepare(
      `INSERT INTO trace_index (id, sha256, bytes, compressed_bytes, codec, created_at, expires_at, pinned)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         sha256 = excluded.sha256,
         bytes = excluded.bytes,
         compressed_bytes = excluded.compressed_bytes,
         codec = excluded.codec,
         expires_at = excluded.expires_at,
         pinned = excluded.pinned`,
    )
    .run(id, sha256, contentBuf.byteLength, compressedBytes, CAS_CODEC, now, expiresAt, pinned ? 1 : 0);

  return {
    id,
    sha256,
    bytes: contentBuf.byteLength,
    compressedBytes,
    codec: CAS_CODEC,
    blobPath,
    deduplicated,
    expiresAt,
    pinned,
  };
}
