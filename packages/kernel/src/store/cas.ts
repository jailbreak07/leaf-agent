import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { zstdCompress, zstdCompressSync } from 'node:zlib';
import {
  DEFAULT_CAS_STALE_TMP_GRACE_MS,
  hasLiveCasTmpWriter,
  redactSecrets,
  sweepLiveActorContextTelemetrySidecarsAsync,
} from '../../../platform/src/index.ts';
import {
  CAS_CODEC,
  EXPIRED_TOOL_PLACEHOLDER,
  getTraceBlobPath,
  readTrace,
  readTraceText,
  type ReadTraceResult,
  type TraceIndexRow,
} from '../../../store/src/index.ts';
import type { KernelDb } from './db.ts';
import type { GroupCommitTx } from './group-commit.ts';
import { DEFAULT_UNREFERENCED_TRACE_INDEX_RETENTION_MS, TRACE_INDEX_EXPIRY_SQL } from './schema.ts';

export {
  CAS_CODEC,
  EXPIRED_TOOL_PLACEHOLDER,
  getTraceBlobPath,
  readTrace,
  readTraceText,
  type ReadTraceResult,
  type TraceIndexRow,
};

const DAY_MS = 86_400_000;
// A turn may legitimately run for several hours before boundary.commit records
// the trace index row. Keep spilled tool output on disk for longer than the
// maximum remote/local turn timeout so periodic GC cannot erase an in-flight
// blob before it becomes referenced.
export const DEFAULT_UNREFERENCED_BLOB_GRACE_MS = 4 * 60 * 60_000;
export { DEFAULT_UNREFERENCED_TRACE_INDEX_RETENTION_MS } from './schema.ts';
export const DEFAULT_CAS_GC_INDEX_BATCH_LIMIT = 500;
/** Independent on-disk quota for diagnostic trace blobs (1 GiB by default). */
export const DEFAULT_CAS_MAX_BYTES = 1 * 1024 * 1024 * 1024;
export const DEFAULT_CAS_TARGET_WATERMARK_RATIO = 0.85;
const ASYNC_GC_YIELD_BATCH = 32;
const CAS_SHARD_DIR_RE = /^[0-9a-f]{2}$/;
const CAS_SHA256_RE = /^[0-9a-f]{64}$/;

/**
 * Parse a CAS blob filename inside `tracesDir/<prefixDirName>/` into its SHA-256 digest.
 * Covers Kernel `.zst` blobs as well as raw CAS blobs (`<sha256>` / `<sha256>.raw`)
 * written by Gateway remote-cas transfers.
 */
function parseCasBlobSha256(prefixDirName: string, fileName: string): string | null {
  if (fileName.endsWith('.zst')) {
    return fileName.slice(0, -4);
  }
  if (!CAS_SHARD_DIR_RE.test(prefixDirName)) return null;
  const candidate = fileName.endsWith('.raw') ? fileName.slice(0, -4) : fileName;
  if (CAS_SHA256_RE.test(candidate) && candidate.startsWith(prefixDirName)) {
    return candidate;
  }
  return null;
}

// Keep the active lookups separate so SQLite uses both partial indexes.
// Steps may be linked through their owning message rather than a trace ID.
function activeTraceSql(id: string): string {
  return `EXISTS (SELECT 1 FROM view_entries v WHERE v.active = 1 AND v.trace_id IS NOT NULL AND v.trace_id = ${id})
    OR EXISTS (SELECT 1 FROM view_entries v WHERE v.active = 1 AND v.entry_id = ${id})
    OR (${id} GLOB 'steps:*' AND EXISTS (
      SELECT 1 FROM view_entries v WHERE v.active = 1 AND v.entry_id = substr(${id}, 7)
    ))`;
}

// The age of a shared blob is not the age of its last consumer. Only the
// quota pass may release context references belonging to retained turns.
export const SWEEP_EXPIRED_TRACE_INDEX_SQL = `SELECT t.id
 FROM trace_index t
 WHERE t.pinned = 0 AND ${TRACE_INDEX_EXPIRY_SQL} <= ?
   AND NOT (${activeTraceSql('t.id')})
   AND NOT (t.id GLOB 'context:*' AND EXISTS (
     SELECT 1 FROM trace_context_refs r WHERE r.sha256 = t.sha256
   ))
 LIMIT ?`;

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

export interface CasGcOptions {
  now?: number;
  dryRun?: boolean;
  staleTmpGraceMs?: number;
  unreferencedBlobGraceMs?: number;
  /** Total on-disk byte quota for `tracesDir` (`LEAF_CAS_MAX_BYTES`, default 1 GiB; `0` disables). */
  maxBytes?: number;
  /** Target watermark after byte-budget eviction (defaults to 85% of `maxBytes`). */
  targetBytes?: number;
  /** Optional env map for reading `LEAF_CAS_MAX_BYTES` (defaults to `process.env`). */
  env?: NodeJS.ProcessEnv;
  /** Max `trace_index` rows deleted per write transaction batch (default 500). */
  indexBatchLimit?: number;
  /** Optional write serializer (e.g. `GroupCommitQueue.enqueue`) for `runCasGcAsync` delete batches. */
  enqueueWrite?: <T>(fn: (tx: GroupCommitTx) => T) => Promise<T>;
}

export interface CasGcStats {
  sweptIndexRows: number;
  sweptBlobFiles: number;
  sweptTmpFiles: number;
  freedBytes: number;
  keptIndexRows: number;
  keptBlobFiles: number;
  dryRun: boolean;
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
): Promise<WrittenTraceBlob> {
  const buf = typeof content === 'string' ? Buffer.from(redactSecrets(content), 'utf8') : content;
  const written = await writeBlobAtomicAsync(tracesDir, buf, now);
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
): Promise<{ sha256: string; compressedBytes: number; blobPath: string; deduplicated: boolean }> {
  const sha256 = crypto.createHash('sha256').update(contentBuf).digest('hex');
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

function normalizeIndexBatchLimit(raw: number | undefined): number {
  return typeof raw === 'number' && Number.isFinite(raw) && raw >= 1
    ? Math.floor(raw)
    : DEFAULT_CAS_GC_INDEX_BATCH_LIMIT;
}

function resolveCasMaxBytes(opts: CasGcOptions): number {
  if (opts.maxBytes !== undefined) {
    return Number.isFinite(opts.maxBytes) && opts.maxBytes > 0 ? Math.floor(opts.maxBytes) : 0;
  }
  const raw = (opts.env ?? process.env).LEAF_CAS_MAX_BYTES;
  if (raw !== undefined && raw.trim() !== '') {
    const parsed = Number(raw.trim());
    if (Number.isInteger(parsed) && parsed >= 0) return parsed;
  }
  return DEFAULT_CAS_MAX_BYTES;
}

function resolveCasTargetBytes(maxBytes: number, rawTargetBytes?: number): number {
  if (rawTargetBytes !== undefined && Number.isFinite(rawTargetBytes) && rawTargetBytes >= 0) {
    return Math.min(maxBytes, Math.floor(rawTargetBytes));
  }
  return Math.floor(maxBytes * DEFAULT_CAS_TARGET_WATERMARK_RATIO);
}

/** Release the implicit permanent pin left on historical diagnostic steps. */
function releaseHistoricalStepPins(db: KernelDb): number {
  const result = db.raw
    .prepare(
      `UPDATE trace_index
       SET pinned = 0,
           expires_at = COALESCE(expires_at, created_at + ?)
       WHERE id GLOB 'steps:*'
         AND pinned = 1
         AND NOT (${activeTraceSql('trace_index.id')})
         AND NOT EXISTS (
           SELECT 1 FROM messages_meta m
           WHERE m.trace_id = trace_index.id
             AND m.kind = 'note'
             AND json_valid(m.meta) = 1
             AND json_extract(m.meta, '$.systemPin') = 1
         )`,
    )
    .run(DEFAULT_UNREFERENCED_TRACE_INDEX_RETENTION_MS);
  return Number(result.changes ?? 0);
}

// Historical message bodies (including externalized delegate replies) are
// not diagnostic steps. A shared file inherits protection from every alias.
const PROTECTED_TRACE_SQL = `t.pinned = 1 OR ${activeTraceSql('t.id')}
    OR (t.id NOT GLOB 'steps:*' AND (
      EXISTS (SELECT 1 FROM messages_meta m WHERE m.trace_id = t.id AND m.kind != 'tool')
      OR EXISTS (SELECT 1 FROM messages_meta m WHERE m.id = t.id AND m.kind IN ('note', 'compact'))
    ))`;

const PROTECTED_TRACE_SHA256_SQL = `SELECT DISTINCT t.sha256 FROM trace_index t WHERE ${PROTECTED_TRACE_SQL}`;

const EVICT_UNPINNED_TRACE_BY_SHA256_SQL = `DELETE FROM trace_index
 WHERE sha256 = ?
   AND pinned = 0
   AND NOT EXISTS (SELECT 1 FROM trace_index t WHERE t.sha256 = trace_index.sha256 AND (${PROTECTED_TRACE_SQL}))
   AND NOT EXISTS (SELECT 1 FROM trace_context_refs r WHERE r.sha256 = trace_index.sha256)`;

// Recheck inside the serialized write. An active or explicitly pinned turn
// keeps all its references, including those shared with an older turn.
const RECLAIMABLE_CONTEXT_SQL = `NOT EXISTS (
    SELECT 1 FROM view_entries v WHERE v.active = 1 AND v.entry_id = m.id
  ) AND NOT EXISTS (
    SELECT 1 FROM view_entries v WHERE v.active = 1 AND v.trace_id IS NOT NULL AND v.trace_id = m.id
  ) AND NOT EXISTS (
    SELECT 1 FROM trace_context_refs r JOIN trace_index t ON t.id = 'context:' || r.sha256
    WHERE r.message_id = m.id AND (t.pinned = 1 OR ${activeTraceSql('t.id')})
  )`;

const MARK_EVICTED_CONTEXT_MESSAGE_SQL = `UPDATE messages_meta AS m
 SET meta = json_set(meta, '$.detailsReclaimed', 1)
 WHERE m.id = ? AND m.created_at = ? AND json_valid(m.meta) AND json_type(m.meta) = 'object'
   AND ${RECLAIMABLE_CONTEXT_SQL}`;

// trace_context_release removes the index row only after the last owner lets go.
const RELEASE_EVICTED_CONTEXT_REFS_SQL = 'DELETE FROM trace_context_refs WHERE message_id = ?';

interface TrackedKeptCasBlob {
  sha256: string;
  fullPath: string;
  size: number;
  mtimeMs: number;
  evictableByQuota: boolean;
}

type NodeUploadLedgerRecord = readonly [node: string, sha256: string, bytes: number];

function nodeUploadBlobPath(tracesDir: string, sha256: string): string | null {
  if (!CAS_SHA256_RE.test(sha256)) return null;
  const shard = path.join(tracesDir, sha256.slice(0, 2));
  for (const candidate of [sha256, `${sha256}.raw`, `${sha256}.zst`]) {
    const fullPath = path.join(shard, candidate);
    try {
      const stat = fs.statSync(fullPath);
      if (stat.isFile()) return fullPath;
    } catch {
      // Missing or racing upload. The ledger is reconciled after the sweep.
    }
  }
  // Gateway charges the ledger before atomically renaming an upload's
  // `<sha>.tmp.<pid>.<nonce>` into its final raw CAS path. Treat that staged
  // inode as live while GC runs so an in-flight commit is not pruned from the
  // ledger between `charge()` and `commit()`.
  try {
    const prefix = `${sha256}.tmp.`;
    for (const entry of fs.readdirSync(shard, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.startsWith(prefix)) return path.join(shard, entry.name);
    }
  } catch {
    // Missing or racing upload. The ledger is reconciled after the sweep.
  }
  return null;
}

function readNodeUploadLedger(tracesDir: string): NodeUploadLedgerRecord[] {
  const filename = path.join(tracesDir, '.node-uploads.jsonl');
  let data: string;
  try { data = fs.readFileSync(filename, 'utf8'); } catch { return []; }
  const records: NodeUploadLedgerRecord[] = [];
  for (const line of data.split('\n')) {
    if (!line.trim()) continue;
    try {
      const row = JSON.parse(line) as unknown;
      if (Array.isArray(row) && row.length === 3 && typeof row[0] === 'string' &&
          typeof row[1] === 'string' && CAS_SHA256_RE.test(row[1]) &&
          Number.isSafeInteger(row[2]) && row[2] >= 0) {
        records.push([row[0], row[1], row[2]]);
      }
    } catch {
      // NodeCasPolicy will repair malformed/torn records on its next open.
    }
  }
  return records;
}

/** Keep recent remote uploads alive and compact rows for blobs GC removed. */
function reconcileNodeUploadLedger(
  tracesDir: string,
  now: number,
  graceMs: number,
  dryRun: boolean,
): Set<string> {
  const records = readNodeUploadLedger(tracesDir);
  if (records.length === 0) return new Set();
  const keep: NodeUploadLedgerRecord[] = [];
  const recent = new Set<string>();
  for (const record of records) {
    const filePath = nodeUploadBlobPath(tracesDir, record[1]);
    if (!filePath) continue;
    keep.push(record);
    try {
      const stat = fs.statSync(filePath);
      if (now - stat.mtimeMs < graceMs) recent.add(record[1]);
    } catch {
      // Ignore races. A missing blob is omitted from the compacted ledger.
    }
  }
  if (!dryRun && keep.length !== records.length) {
    const filename = path.join(tracesDir, '.node-uploads.jsonl');
    const tmpPath = `${filename}.tmp.${process.pid}.${crypto.randomBytes(6).toString('hex')}`;
    try {
      fs.writeFileSync(tmpPath, keep.map((row) => JSON.stringify(row)).join('\n') + (keep.length ? '\n' : ''), { mode: 0o600 });
      fs.renameSync(tmpPath, filename);
    } catch {
      try { fs.unlinkSync(tmpPath); } catch {}
    }
  }
  return recent;
}

function collectLiveSha256OutsideWriteTx(
  db: KernelDb,
  excludedIds?: ReadonlySet<string> | null,
): { keptIndexRows: number; liveSha256: Set<string> } {
  let keptIndexRows = 0;
  const liveSha256 = new Set<string>();
  const stmt = db.raw.prepare(`SELECT id, sha256 FROM trace_index`);
  for (const row of stmt.iterate() as Iterable<{ id: string; sha256: string }>) {
    if (excludedIds && excludedIds.has(row.id)) continue;
    keptIndexRows += 1;
    liveSha256.add(row.sha256);
  }
  return { keptIndexRows, liveSha256 };
}

async function sweepTraceIndexRowsAsync(
  db: KernelDb,
  now: number,
  dryRun: boolean,
  batchLimit: number,
  enqueueWrite?: <T>(fn: (tx: GroupCommitTx) => T) => Promise<T>,
): Promise<{ sweptIndexRows: number; keptIndexRows: number; liveSha256: Set<string> }> {
  const selectExpiredStmt = db.raw.prepare(SWEEP_EXPIRED_TRACE_INDEX_SQL);

  if (dryRun) {
    const expiredCandidates = selectExpiredStmt.all(now, -1) as Array<{ id: string }>;
    const expiredIdSet = new Set(expiredCandidates.map((r) => r.id));
    const { keptIndexRows, liveSha256 } = collectLiveSha256OutsideWriteTx(db, expiredIdSet);
    return { sweptIndexRows: expiredCandidates.length, keptIndexRows, liveSha256 };
  }

  const delStmt = db.raw.prepare(`DELETE FROM trace_index WHERE id = ?`);
  let sweptIndexRows = 0;
  const runBatch = (): number => {
    const candidates = selectExpiredStmt.all(now, batchLimit) as Array<{ id: string }>;
    for (const row of candidates) {
      delStmt.run(row.id);
    }
    return candidates.length;
  };

  while (true) {
    const deletedInBatch = enqueueWrite
      ? await enqueueWrite(() => runBatch())
      : db.inTransaction(() => runBatch());
    sweptIndexRows += deletedInBatch;
    if (deletedInBatch < batchLimit) break;
    await yieldEventLoop();
  }

  const { keptIndexRows, liveSha256 } = collectLiveSha256OutsideWriteTx(db);
  return { sweptIndexRows, keptIndexRows, liveSha256 };
}

function yieldEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

/**
 * Async chunked Mark-and-Sweep GC for CAS traces.
 * Scans `tracesDir` via `fs.promises` and yields between directories and file batches
 * with `setImmediate` so disk I/O does not stall the Kernel event loop.
 *
 * Preserves:
 * 1. `trace_index` rows with `pinned = 1`
 * 2. `trace_index` rows within explicit or default retention
 * 3. `trace_index` rows referenced by any active `view_entries` (`active = 1`)
 *    via `view_entries.trace_id` or `view_entries.entry_id`
 * 4. Unreferenced `.zst` and raw CAS blobs newer than `unreferencedBlobGraceMs` (default 4 hours)
 *    so in-flight runner writes and remote-cas transfers are never deleted.
 *
 * Sweeps:
 * 1. Expired, unpinned, unreferenced `trace_index` rows
 * 2. Any `.zst` or raw CAS blob (`<aa>/<sha256>` / `<aa>/<sha256>.raw`) on disk whose
 *    `sha256` is no longer referenced by any surviving `trace_index` row and whose
 *    `mtimeMs` is at least `unreferencedBlobGraceMs` old
 * 3. Abandoned `.tmp.*` files older than `staleTmpGraceMs` (default 10 min) with no live writer
 */
export async function runCasGcAsync(
  db: KernelDb,
  tracesDir: string,
  opts: CasGcOptions = {},
): Promise<CasGcStats> {
  const now = opts.now ?? Date.now();
  const dryRun = opts.dryRun ?? false;
  const staleTmpGraceMs = opts.staleTmpGraceMs ?? DEFAULT_CAS_STALE_TMP_GRACE_MS;
  const unreferencedBlobGraceMs =
    opts.unreferencedBlobGraceMs ?? DEFAULT_UNREFERENCED_BLOB_GRACE_MS;

  if (!dryRun) {
    const release = () => releaseHistoricalStepPins(db);
    if (opts.enqueueWrite) await opts.enqueueWrite(release);
    else db.inTransaction(release);
  }
  const batchLimit = normalizeIndexBatchLimit(opts.indexBatchLimit);
  const maxBytes = resolveCasMaxBytes(opts);
  const initialSweep = await sweepTraceIndexRowsAsync(
    db,
    now,
    dryRun,
    batchLimit,
    opts.enqueueWrite,
  );
  let sweptIndexRows = initialSweep.sweptIndexRows;
  let keptIndexRows = initialSweep.keptIndexRows;
  const indexLiveSha256 = new Set(initialSweep.liveSha256);
  const liveSha256 = initialSweep.liveSha256;

  let sweptBlobFiles = 0;
  let sweptTmpFiles = 0;
  let freedBytes = 0;
  let keptBlobFiles = 0;
  let totalKeptBytes = 0;
  const keptBlobs: TrackedKeptCasBlob[] = [];

  const recentNodeUploadSha256 = reconcileNodeUploadLedger(
    tracesDir,
    now,
    unreferencedBlobGraceMs,
    dryRun,
  );
  for (const sha256 of recentNodeUploadSha256) liveSha256.add(sha256);

  let prefixEntries: fs.Dirent[];
  try {
    prefixEntries = await fs.promises.readdir(tracesDir, { withFileTypes: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      await sweepLiveActorContextTelemetrySidecarsAsync(db.dbPath, { nowMs: now, dryRun }).catch(() => {});
      return {
        sweptIndexRows,
        sweptBlobFiles,
        sweptTmpFiles,
        freedBytes,
        keptIndexRows,
        keptBlobFiles,
        dryRun,
      };
    }
    throw err;
  }

  const checkRefStmt = db.raw.prepare(`SELECT 1 FROM trace_index WHERE sha256 = ? LIMIT 1`);

  for (const prefixEntry of prefixEntries) {
    if (!prefixEntry.isDirectory()) continue;
    await yieldEventLoop();

    const prefixPath = path.join(tracesDir, prefixEntry.name);
    let files: fs.Dirent[];
    try {
      files = await fs.promises.readdir(prefixPath, { withFileTypes: true });
    } catch {
      continue;
    }

    let processedInDir = 0;
    for (const file of files) {
      if (!file.isFile()) continue;
      if (processedInDir > 0 && processedInDir % ASYNC_GC_YIELD_BATCH === 0) {
        await yieldEventLoop();
      }
      processedInDir += 1;

      const fullPath = path.join(prefixPath, file.name);

      if (file.name.includes('.tmp.')) {
        try {
          const stat = await fs.promises.stat(fullPath);
          if (now - stat.mtimeMs >= staleTmpGraceMs && !hasLiveCasTmpWriter(file.name)) {
            freedBytes += stat.size;
            sweptTmpFiles += 1;
            if (!dryRun) await fs.promises.unlink(fullPath);
          }
        } catch {
          // Ignore races
        }
        continue;
      }

      const sha256 = parseCasBlobSha256(prefixEntry.name, file.name);
      if (!sha256) continue;
      if (liveSha256.has(sha256)) {
        keptBlobFiles += 1;
        if (maxBytes > 0) {
          try {
            const stat = await fs.promises.stat(fullPath);
            totalKeptBytes += stat.size;
            keptBlobs.push({
              sha256,
              fullPath,
              size: stat.size,
              mtimeMs: stat.mtimeMs,
              evictableByQuota: indexLiveSha256.has(sha256) && !recentNodeUploadSha256.has(sha256),
            });
          } catch {
            // Ignore races
          }
        }
        continue;
      }

      try {
        const stat = await fs.promises.stat(fullPath);
        if (now - stat.mtimeMs < unreferencedBlobGraceMs) {
          keptBlobFiles += 1;
          if (maxBytes > 0) totalKeptBytes += stat.size;
          continue;
        }
        if (!dryRun) {
          if (checkRefStmt.get(sha256) !== undefined) {
            keptBlobFiles += 1;
            if (maxBytes > 0) totalKeptBytes += stat.size;
            continue;
          }
          const freshStat = fs.statSync(fullPath);
          if (
            now - freshStat.mtimeMs < unreferencedBlobGraceMs ||
            checkRefStmt.get(sha256) !== undefined
          ) {
            keptBlobFiles += 1;
            if (maxBytes > 0) totalKeptBytes += freshStat.size;
            continue;
          }
          fs.unlinkSync(fullPath);
          freedBytes += freshStat.size;
          sweptBlobFiles += 1;
        } else {
          freedBytes += stat.size;
          sweptBlobFiles += 1;
        }
      } catch {
        // Ignore races
      }
    }
  }

  if (maxBytes > 0 && totalKeptBytes > maxBytes && keptBlobs.length > 0) {
    const targetBytes = resolveCasTargetBytes(maxBytes, opts.targetBytes);
    const protectedSha256 = new Set<string>(recentNodeUploadSha256);
    for (const row of db.raw.prepare(PROTECTED_TRACE_SHA256_SQL).iterate() as Iterable<{ sha256: string }>) {
      protectedSha256.add(row.sha256);
    }

    const traceMetaBySha256 = new Map<string, { createdAt: number; rowCount: number }>();
    const unpinnedMetaStmt = db.raw.prepare(
      `SELECT sha256, MAX(created_at) AS latest_created_at, COUNT(*) AS row_count
       FROM trace_index
       WHERE pinned = 0
       GROUP BY sha256`,
    );
    for (const row of unpinnedMetaStmt.iterate() as Iterable<{
      sha256: string;
      latest_created_at: number | null;
      row_count: number;
    }>) {
      traceMetaBySha256.set(row.sha256, {
        createdAt: Number(row.latest_created_at ?? 0),
        rowCount: Number(row.row_count ?? 0),
      });
    }

    const groupsBySha = new Map<
      string,
      { sha256: string; files: TrackedKeptCasBlob[]; totalSize: number; sortTs: number; rowCount: number }
    >();
    for (const blob of keptBlobs) {
      if (!blob.evictableByQuota || protectedSha256.has(blob.sha256)) continue;
      const meta = traceMetaBySha256.get(blob.sha256);
      if (!meta || meta.rowCount <= 0) continue;
      let group = groupsBySha.get(blob.sha256);
      if (!group) {
        group = {
          sha256: blob.sha256,
          files: [],
          totalSize: 0,
          sortTs: meta.createdAt > 0 ? meta.createdAt : blob.mtimeMs,
          rowCount: meta.rowCount,
        };
        groupsBySha.set(blob.sha256, group);
      }
      group.files.push(blob);
      group.totalSize += blob.size;
    }

    // Charge each shared digest only to its last remaining owner. This keeps
    // the quota projection accurate and avoids reclaiming half a manifest.
    type Group = NonNullable<ReturnType<typeof groupsBySha.get>>;
    type Candidate = { id: string; sortTs: number; groups: Group[]; context: boolean };
    const turns = new Map<string, Candidate>();
    const remainingRefs = new Map<string, number>();
    const contextRows = db.raw.prepare(`
      SELECT r.message_id, r.sha256, m.created_at, (${RECLAIMABLE_CONTEXT_SQL}) AS eligible
      FROM trace_context_refs r JOIN messages_meta m ON m.id = r.message_id
    `);
    for (const row of contextRows.iterate()) {
      const sha = String(row.sha256);
      const group = groupsBySha.get(sha);
      if (!group) continue;
      remainingRefs.set(sha, (remainingRefs.get(sha) ?? 0) + 1);
      if (!row.eligible) continue;
      const id = String(row.message_id);
      let turn = turns.get(id);
      if (!turn) {
        turn = { id, sortTs: Number(row.created_at), groups: [], context: true };
        turns.set(id, turn);
      }
      turn.groups.push(group);
    }
    const candidates = [...turns.values()];
    for (const group of groupsBySha.values()) {
      if (remainingRefs.has(group.sha256)) continue;
      candidates.push({ id: group.sha256, sortTs: group.sortTs, groups: [group], context: false });
    }
    candidates.sort((a, b) => a.sortTs - b.sortTs || a.id.localeCompare(b.id));

    const selectedGroups: Group[] = [];
    const selectedTurns: Candidate[] = [];
    let projectedBytes = totalKeptBytes;
    for (const candidate of candidates) {
      if (projectedBytes <= targetBytes) break;
      if (candidate.context) selectedTurns.push(candidate);
      for (const group of candidate.groups) {
        if (candidate.context) {
          const remaining = remainingRefs.get(group.sha256)! - 1;
          remainingRefs.set(group.sha256, remaining);
          if (remaining > 0) continue;
        }
        selectedGroups.push(group);
        projectedBytes -= group.totalSize;
      }
    }

    if (selectedGroups.length > 0) {
      if (dryRun) {
        for (const group of selectedGroups) {
          sweptIndexRows += group.rowCount;
          keptIndexRows = Math.max(0, keptIndexRows - group.rowCount);
          sweptBlobFiles += group.files.length;
          keptBlobFiles = Math.max(0, keptBlobFiles - group.files.length);
          freedBytes += group.totalSize;
        }
      } else {
        const selected = new Set(selectedGroups.map(group => group.sha256));
        const markMessage = db.raw.prepare(MARK_EVICTED_CONTEXT_MESSAGE_SQL);
        const releaseRefs = db.raw.prepare(RELEASE_EVICTED_CONTEXT_REFS_SQL);
        const evictIndex = db.raw.prepare(EVICT_UNPINNED_TRACE_BY_SHA256_SQL);
        const countIndex = db.raw.prepare('SELECT count(*) AS n FROM trace_index WHERE sha256 = ?');
        // A turn whose entire content is still shared cannot save any space.
        // Leave it intact unless at least one of its blobs will be reclaimed.
        const releasing = selectedTurns.filter(turn => turn.groups.some(g => selected.has(g.sha256)));
        const runBatches = async <T>(items: T[], apply: (item: T) => number) => {
          for (let offset = 0; offset < items.length; offset += batchLimit) {
            const slice = items.slice(offset, offset + batchLimit);
            const run = () => slice.reduce((sum, item) => sum + apply(item), 0);
            const deleted = opts.enqueueWrite ? await opts.enqueueWrite(run) : db.inTransaction(run);
            sweptIndexRows += deleted;
            keptIndexRows = Math.max(0, keptIndexRows - deleted);
            if (offset + batchLimit < items.length) await yieldEventLoop();
          }
        };
        await runBatches(releasing, turn => {
          if (!markMessage.run(turn.id, turn.sortTs).changes) return 0;
          releaseRefs.run(turn.id);
          return 0;
        });
        await runBatches(selectedGroups, group => {
          // Include context rows deleted by the last-reference trigger.
          const remaining = Number(countIndex.get(group.sha256)?.n ?? 0);
          return Math.max(0, group.rowCount - remaining) + Number(evictIndex.run(group.sha256).changes);
        });

        let unlinkedCount = 0;
        for (const group of selectedGroups) {
          if (unlinkedCount > 0 && unlinkedCount % ASYNC_GC_YIELD_BATCH === 0) {
            await yieldEventLoop();
          }
          if (checkRefStmt.get(group.sha256) !== undefined) continue;
          for (const file of group.files) {
            try {
              if (checkRefStmt.get(group.sha256) !== undefined) break;
              const freshStat = fs.statSync(file.fullPath);
              if (checkRefStmt.get(group.sha256) !== undefined) break;
              fs.unlinkSync(file.fullPath);
              freedBytes += freshStat.size;
              sweptBlobFiles += 1;
              keptBlobFiles = Math.max(0, keptBlobFiles - 1);
              unlinkedCount += 1;
            } catch {
              // Ignore races
            }
          }
        }
      }
    }
  }

  reconcileNodeUploadLedger(tracesDir, now, unreferencedBlobGraceMs, dryRun);
  await sweepLiveActorContextTelemetrySidecarsAsync(db.dbPath, { nowMs: now, dryRun }).catch(() => {});

  return {
    sweptIndexRows,
    sweptBlobFiles,
    sweptTmpFiles,
    freedBytes,
    keptIndexRows,
    keptBlobFiles,
    dryRun,
  };
}
