import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { setImmediate as yieldLoop } from 'node:timers/promises';
import { zstdCompress, zstdCompressSync } from 'node:zlib';
import {
  DEFAULT_CAS_STALE_TMP_GRACE_MS,
  hasLiveCasTmpWriter,
  redactSecrets,
} from '../../../platform/src/index.ts';
import {
  CAS_CODEC,
  EXPIRED_TOOL_PLACEHOLDER,
  getTraceBlobPath,
  readTrace,
  readTraceText,
  sweepLiveActorContextTelemetrySidecarsAsync,
  type ReadTraceResult,
  type TraceIndexRow,
} from '../../../store/src/index.ts';
import type { KernelDb } from './db.ts';
import type { GroupCommitTx } from './group-commit.ts';
import { casWriter, releaseHistoricalStepPins, sweepExpired, watchCasWrites, type CasWriteGuard } from './cas-gc-index.ts';
import { evictQuotaRows, planQuota, type QuotaFile } from './cas-gc-quota.ts';

export { SWEEP_EXPIRED_TRACE_INDEX_SQL } from './cas-gc-index.ts';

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

// Read a few shards concurrently, keeping only this window of directory entries
// alive on an ordinary sweep. Raw and staged files share the zstd directory.
async function* casShards(tracesDir: string) {
  let prefixes: fs.Dirent[];
  try {
    prefixes = await fs.promises.readdir(tracesDir, { withFileTypes: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw err;
  }
  const window = 8;
  for (let i = 0; i < prefixes.length; i += window) {
    const shards = await Promise.all(prefixes.slice(i, i + window).map(async prefix => {
      if (!prefix.isDirectory()) return;
      const dir = path.join(tracesDir, prefix.name);
      try {
        const files = await fs.promises.readdir(dir, { withFileTypes: true });
        return { dir, prefix: prefix.name, files };
      } catch {
        // A shard can disappear during the sweep.
      }
    }));
    for (const shard of shards) if (shard) yield shard;
  }
}

// Preserve filename order so one indexed seek per physical file can be
// batched into a single read transaction. A missing row is null, while a
// zero size needs a stat (raw codec or older metadata without a length).
function lookupSizes(db: KernelDb, excluded: Set<string>) {
  const sizes = db.raw.prepare(`SELECT json_group_array((
    SELECT CASE WHEN codec = 'zstd' THEN compressed_bytes ELSE 0 END
    FROM trace_index WHERE sha256 = f.value LIMIT 1
  )) AS sizes FROM json_each(?) f`);
  if (!excluded.size) {
    return (shas: string[]) => JSON.parse(String(sizes.get(JSON.stringify(shas))!.sizes)) as Array<number | null>;
  }
  // Only a TTL dry run needs to hide individual aliases without deleting them.
  const aliases = db.raw.prepare('SELECT id, codec, compressed_bytes FROM trace_index WHERE sha256 = ?');
  return (shas: string[]) => shas.map(sha => {
    for (const row of aliases.iterate(sha)) {
      if (!excluded.has(String(row.id))) return row.codec === CAS_CODEC ? Number(row.compressed_bytes) : 0;
    }
    return null;
  });
}

async function* blobPages(tracesDir: string, lookup: ReturnType<typeof lookupSizes>) {
  for await (const { dir, prefix, files } of casShards(tracesDir)) {
    for (let start = 0; start < files.length; start += 128) {
      if (start) await yieldLoop();
      const shas: string[] = [];
      const names: string[] = [];
      const partials: string[] = [];
      const end = Math.min(start + 128, files.length);
      for (let i = start; i < end; i++) {
        const file = files[i]!;
        if (!file.isFile()) continue;
        if (file.name.includes('.tmp.')) {
          partials.push(file.name);
          continue;
        }
        const sha = parseCasBlobSha256(prefix, file.name);
        if (sha) {
          shas.push(sha);
          names.push(file.name);
        }
      }
      yield { dir, shas, names, partials, sizes: lookup(shas) };
    }
  }
}

// An overestimate must never cause eviction. Confirm actual sizes and capture
// timestamps only under pressure, with bounded concurrent filesystem work.
async function measureQuotaFiles(
  tracesDir: string, lookup: ReturnType<typeof lookupSizes>, recent: Set<string>,
) {
  const groups = new Map<string, QuotaFile[]>();
  let bytes = 0;
  const pending: Promise<void>[] = [];
  async function measure(sha: string, fullPath: string) {
    const stat = await fs.promises.stat(fullPath).catch(() => undefined);
    if (!stat?.isFile()) return;
    bytes += stat.size;
    if (recent.has(sha)) return;
    const files = groups.get(sha) ?? [];
    files.push({ fullPath, size: stat.size, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs });
    groups.set(sha, files);
  }
  for await (const { dir, shas, names, sizes } of blobPages(tracesDir, lookup)) {
    for (let i = 0; i < shas.length; i++) {
      if (sizes[i] === null) continue;
      pending.push(measure(shas[i]!, path.join(dir, names[i]!)));
      if (pending.length >= ASYNC_GC_YIELD_BATCH) {
        await Promise.all(pending);
        pending.length = 0;
      }
    }
  }
  await Promise.all(pending);
  return { groups, bytes };
}

/**
 * Sweep expired trace rows, old unreferenced CAS files and abandoned partials.
 * Only the quota pass can reclaim context owned by retained messages.
 */
export async function runCasGcAsync(
  db: KernelDb,
  tracesDir: string,
  opts: CasGcOptions = {},
): Promise<CasGcStats> {
  const guard = opts.dryRun ? undefined : watchCasWrites(db);
  try {
    return await sweepCas(db, tracesDir, opts, guard);
  } finally {
    guard?.stop();
  }
}

async function sweepCas(
  db: KernelDb, tracesDir: string, opts: CasGcOptions, guard: CasWriteGuard | undefined,
): Promise<CasGcStats> {
  const now = opts.now ?? Date.now();
  const dryRun = opts.dryRun ?? false;
  const staleTmpGraceMs = opts.staleTmpGraceMs ?? DEFAULT_CAS_STALE_TMP_GRACE_MS;
  const graceMs = opts.unreferencedBlobGraceMs ?? DEFAULT_UNREFERENCED_BLOB_GRACE_MS;
  const maxBytes = resolveCasMaxBytes(opts);
  const batchLimit = Math.min(normalizeIndexBatchLimit(opts.indexBatchLimit), 128);
  const write = casWriter(db, opts.enqueueWrite, guard);
  if (guard) await releaseHistoricalStepPins(db, write, guard, batchLimit);
  const { swept, excluded } = await sweepExpired(db, write, guard, now, batchLimit);
  const stats: CasGcStats = {
    sweptIndexRows: swept, keptIndexRows: 0, sweptBlobFiles: 0, keptBlobFiles: 0,
    sweptTmpFiles: 0, freedBytes: 0, dryRun,
  };

  const recent = reconcileNodeUploadLedger(tracesDir, now, graceMs, dryRun);
  const lookup = lookupSizes(db, excluded);
  const live = db.raw.prepare(`SELECT 1 FROM trace_index WHERE sha256 = ?
    UNION ALL SELECT 1 FROM trace_context_refs WHERE sha256 = ? LIMIT 1`);

  // The last reference check and unlink must be in one event-loop turn.
  // A queued writer could otherwise acquire the file in the await gap.
  function unlink(sha: string, fullPath: string, planned?: QuotaFile) {
    guard?.checkVersion();
    try {
      const stat = fs.statSync(fullPath);
      if (!stat.isFile()) return;
      if (planned ? stat.ctimeMs !== planned.ctimeMs || stat.mtimeMs !== planned.mtimeMs
        : now - stat.mtimeMs < graceMs) return;
      if (live.get(sha, sha)) return;
      fs.unlinkSync(fullPath);
      stats.freedBytes += stat.size;
      stats.sweptBlobFiles++;
      stats.keptBlobFiles--;
    } catch {
      // A racing rename or an inaccessible file must not abort the sweep.
    }
  }

  let indexedBytes = 0;
  let otherBytes = 0;
  async function inspect(sha: string, fullPath: string, indexed: boolean) {
    const stat = await fs.promises.stat(fullPath).catch(() => undefined);
    if (!stat) return;
    if (indexed) {
      indexedBytes += stat.size;
    } else if (recent.has(sha) || now - stat.mtimeMs < graceMs) {
      otherBytes += stat.size;
    } else if (dryRun) {
      stats.freedBytes += stat.size;
      stats.sweptBlobFiles++;
      stats.keptBlobFiles--;
    } else {
      unlink(sha, fullPath);
    }
  }
  const pending: Promise<void>[] = [];
  for await (const { dir, shas, names, partials, sizes } of blobPages(tracesDir, lookup)) {
    for (const name of partials) {
      const fullPath = path.join(dir, name);
      try {
        const stat = await fs.promises.stat(fullPath);
        if (now - stat.mtimeMs >= staleTmpGraceMs && !hasLiveCasTmpWriter(name)) {
          if (!dryRun) await fs.promises.unlink(fullPath);
          stats.freedBytes += stat.size;
          stats.sweptTmpFiles++;
        }
      } catch {
        // Ignore races with writers.
      }
    }
    stats.keptBlobFiles += shas.length;
    for (let i = 0; i < shas.length; i++) {
      const size = sizes[i];
      if (size !== null) {
        if (!maxBytes) continue;
        // The index stores the length of the immutable compressed payload.
        // Charge once per physical file, regardless of the number of aliases.
        if (size > 0 && names[i]!.endsWith('.zst')) {
          indexedBytes += size;
          continue;
        }
      }
      pending.push(inspect(shas[i]!, path.join(dir, names[i]!), size !== null));
      if (pending.length >= ASYNC_GC_YIELD_BATCH) {
        await Promise.all(pending);
        pending.length = 0;
      }
    }
  }
  await Promise.all(pending);
  if (maxBytes > 0 && indexedBytes + otherBytes > maxBytes) {
    const { groups, bytes } = await measureQuotaFiles(tracesDir, lookup, recent);
    if (bytes + otherBytes > maxBytes && groups.size) {
      const excess = bytes + otherBytes - resolveCasTargetBytes(maxBytes, opts.targetBytes);
      const plan = await planQuota(db, groups, excluded, excess);
      if (guard) stats.sweptIndexRows += await evictQuotaRows(db, write, guard, batchLimit, plan);
      let attempted = 0;
      for (const group of plan.selected) {
        if (dryRun) {
          stats.sweptIndexRows += group.rowCount;
          stats.sweptBlobFiles += group.files.length;
          stats.keptBlobFiles -= group.files.length;
          stats.freedBytes += group.bytes;
          continue;
        }
        for (const file of group.files) {
          if (++attempted % ASYNC_GC_YIELD_BATCH === 0) await yieldLoop();
          unlink(group.sha256, file.fullPath, file);
        }
      }
    }
  }
  stats.keptIndexRows = Number(db.raw.prepare('SELECT count(*) AS n FROM trace_index').get()!.n)
    - (dryRun ? stats.sweptIndexRows : 0);
  reconcileNodeUploadLedger(tracesDir, now, graceMs, dryRun);
  await sweepLiveActorContextTelemetrySidecarsAsync(db.dbPath, { nowMs: now, dryRun }).catch(() => {});
  return stats;
}
