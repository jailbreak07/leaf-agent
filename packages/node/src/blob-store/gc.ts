// Safe TTL + capacity (oldest-mtime-first) garbage collection for local CAS blobs.

import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_CAS_STALE_TMP_GRACE_MS, hasLiveCasTmpWriter } from '../../../platform/src/index.ts';
import {
  DEFAULT_CAS_BLOB_MAX_BYTES,
  DEFAULT_CAS_BLOB_MIN_AGE_MS,
  DEFAULT_CAS_BLOB_TTL_MS,
  SHA256_RE,
  type LocalCasGcOptions,
  type LocalCasGcStats,
} from './contract.ts';
import { MAX_TRACE_REF_BYTES, readFileNoFollowSync } from './storage-io.ts';

const SHARD_DIR_RE = /^[0-9a-f]{2}$/;
const PENDING_TURN_FILE_RE = /^[0-9a-f]{64}\.json$/;
const MAX_PENDING_TURN_JSON_BYTES = 4 * 1024 * 1024;

export interface LocalCasGcContext {
  readonly resolvedRoot: string;
  readonly inFlightTmpPaths: ReadonlySet<string>;
  readonly verified: Map<string, fs.BigIntStats>;
}

interface BlobCandidate {
  fullPath: string;
  sha256: string;
  size: number;
  mtimeMs: number;
  isProtected: boolean;
}

function emptyGcStats(dryRun: boolean): LocalCasGcStats {
  return {
    sweptBlobFiles: 0,
    sweptExpiredFiles: 0,
    sweptCapacityFiles: 0,
    sweptTmpFiles: 0,
    freedBytes: 0,
    keptBlobFiles: 0,
    keptBytes: 0,
    protectedBlobFiles: 0,
    dryRun,
  };
}

function collectProtectedSha256(resolvedRoot: string, extra?: ReadonlySet<string>): Set<string> {
  const protectedSet = new Set<string>();
  if (extra) {
    for (const sha of extra) {
      if (SHA256_RE.test(sha)) protectedSet.add(sha);
    }
  }

  // 1. Protect blobs referenced by pending completion recovery checkpoints (`<root>/pending-turns/<scope>/*.json`).
  const pendingRoot = path.toNamespacedPath(path.join(resolvedRoot, 'pending-turns'));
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
  const tracesRefDir = path.join(resolvedRoot, 'traces');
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
export function sweepLocalCasGc(ctx: LocalCasGcContext, opts: LocalCasGcOptions = {}): LocalCasGcStats {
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
    const rootStat = fs.lstatSync(ctx.resolvedRoot);
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return emptyGcStats(dryRun);
  } catch {
    return emptyGcStats(dryRun);
  }

  const protectedSha256 = collectProtectedSha256(ctx.resolvedRoot, opts.protectedSha256);

  const candidates: BlobCandidate[] = [];
  let rootEntries: fs.Dirent[];
  try {
    rootEntries = fs.readdirSync(ctx.resolvedRoot, { withFileTypes: true });
  } catch {
    rootEntries = [];
  }

  for (const shardEntry of rootEntries) {
    if (!shardEntry.isDirectory() || !SHARD_DIR_RE.test(shardEntry.name)) continue;
    const shardPath = path.join(ctx.resolvedRoot, shardEntry.name);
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
        if (ctx.inFlightTmpPaths.has(fullPath)) continue;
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
          ctx.verified.delete(cand.fullPath);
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
          ctx.verified.delete(cand.fullPath);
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
