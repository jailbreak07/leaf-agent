import fs from 'node:fs';
import path from 'node:path';
import { setImmediate as yieldLoop } from 'node:timers/promises';
import { DEFAULT_CAS_STALE_TMP_GRACE_MS, hasLiveCasTmpWriter } from '../../../../platform/src/index.ts';
import { sweepLiveActorContextTelemetrySidecarsAsync } from '../../../../store/src/index.ts';
import type { KernelDb } from '../db.ts';
import type { GroupCommitTx } from '../group-commit.ts';
import { casWriter, releaseHistoricalStepPins, sweepExpired, watchCasWrites, type CasWriteGuard } from '../cas-gc-index.ts';
import { evictQuotaRows, planQuota, type QuotaFile } from '../cas-gc-quota.ts';
import {
  ASYNC_GC_YIELD_BATCH,
  blobPages,
  lookupSizes,
  measureQuotaFiles,
  reconcileNodeUploadLedger,
} from './gc-files.ts';

// A turn may legitimately run for several hours before boundary.commit records
// the trace index row. Keep spilled tool output on disk for longer than the
// maximum remote/local turn timeout so periodic GC cannot erase an in-flight
// blob before it becomes referenced.
export const DEFAULT_UNREFERENCED_BLOB_GRACE_MS = 4 * 60 * 60_000;
export const DEFAULT_CAS_GC_INDEX_BATCH_LIMIT = 500;
/** Independent on-disk quota for diagnostic trace blobs (1 GiB by default). */
export const DEFAULT_CAS_MAX_BYTES = 1 * 1024 * 1024 * 1024;
export const DEFAULT_CAS_TARGET_WATERMARK_RATIO = 0.85;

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
