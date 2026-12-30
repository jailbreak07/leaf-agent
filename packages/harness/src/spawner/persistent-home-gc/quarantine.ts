// Shared persistent-home GC quarantine primitives, activity/byte measurement, and orphan cleanup.

import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { rmWithRetry } from '../../../../platform/src/index.ts';
import {
  cleanupActorLeaseDir,
  hasLiveActiveLease,
  isStrictlyInsideRoot,
  withPersistentHomeRootLock,
} from '../persistent-home-leases.ts';

export const GC_QUARANTINE_PREFIX = '.gc-trash-';
const ORPHAN_QUARANTINE_MIN_AGE_MS = 60_000;
const inFlightQuarantines = new Set<string>();

export function makeQuarantinePath(realRoot: string): string {
  return path.join(realRoot, `${GC_QUARANTINE_PREFIX}${process.pid}-${crypto.randomBytes(8).toString('hex')}`);
}

export function markQuarantineInFlight(quarantinePath: string): void {
  inFlightQuarantines.add(quarantinePath);
}

export async function removeQuarantinedPath(
  quarantinePath: string,
  rmImpl?: (target: string, rmOpts?: fs.RmOptions) => Promise<void>,
): Promise<void> {
  const doRm = rmImpl ?? rmWithRetry;
  try {
    await doRm(quarantinePath, { recursive: true, force: true });
  } finally {
    inFlightQuarantines.delete(quarantinePath);
  }
}

const ACTIVITY_IGNORED_DIRS = new Set([
  '.cache',
  '.npm',
  'cache',
  'caches',
  'tmp',
  'temp',
  'crash',
  'crashes',
  'containers',
  '.leaf-active-leases',
  '.local',
]);

export async function getNewestShallowMtimeMs(dirPath: string): Promise<number> {
  const walk = async (current: string, relPrefix: string): Promise<number> => {
    let newest = 0;
    try {
      newest = (await fsp.lstat(current)).mtimeMs;
    } catch {
      return 0;
    }
    let entries: fs.Dirent[];
    try {
      entries = await fsp.readdir(current, { withFileTypes: true });
    } catch {
      return newest;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink() || entry.name === '.gitconfig' || entry.name === '.leaf-home-generation') continue;
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      if (rel === '.codex/plugins' || ACTIVITY_IGNORED_DIRS.has(entry.name.toLowerCase())) continue;
      try {
        const full = path.join(current, entry.name);
        const st = await fsp.lstat(full);
        if (st.mtimeMs > newest) newest = st.mtimeMs;
        if (st.isDirectory()) {
          const nested = await walk(full, rel);
          if (nested > newest) newest = nested;
        }
      } catch {
        // Ignore transient entries.
      }
    }
    return newest;
  };
  const newest = await walk(dirPath, '');
  return newest || Date.now();
}

export async function measureDirectoryBytes(dirPath: string, seenInodes: Set<string>): Promise<number> {
  let total = 0;
  let entries: fs.Dirent[];
  try {
    entries = await fsp.readdir(dirPath, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const full = path.join(dirPath, entry.name);
    try {
      const st = await fsp.lstat(full);
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        total += await measureDirectoryBytes(full, seenInodes);
      } else if (st.isFile()) {
        // Shared static plugin files are hard-linked into each home. Count their bytes once so
        // the budget reflects actual disk consumption rather than N directory references.
        const inodeKey = `${st.dev ?? ''}:${st.ino ?? ''}`;
        if (!seenInodes.has(inodeKey)) {
          seenInodes.add(inodeKey);
          total += st.size;
        }
      }
    } catch {
      // Ignore concurrent cache churn. The final quarantine fence re-checks the home.
    }
  }
  return total;
}

function buildActivePathSet(dirs: ReadonlySet<string> | readonly string[] | undefined): Set<string> {
  const out = new Set<string>();
  if (!dirs) return out;
  for (const p of dirs) {
    if (!p) continue;
    const resolved = path.resolve(p);
    out.add(resolved);
    try {
      out.add(fs.realpathSync(resolved));
    } catch {
      const parent = path.dirname(resolved);
      try {
        out.add(path.join(fs.realpathSync(parent), path.basename(resolved)));
      } catch {
        // Parent absent too.
      }
    }
  }
  return out;
}

function isPathOrDescendantInSet(
  candidatePath: string,
  realCandidatePath: string,
  activeSet: ReadonlySet<string>,
): boolean {
  if (activeSet.size === 0) return false;
  if (activeSet.has(candidatePath) || activeSet.has(realCandidatePath)) return true;
  const candPrefix = candidatePath.endsWith(path.sep) ? candidatePath : `${candidatePath}${path.sep}`;
  const realPrefix = realCandidatePath.endsWith(path.sep) ? realCandidatePath : `${realCandidatePath}${path.sep}`;
  for (const active of activeSet) {
    if (active.startsWith(candPrefix) || active.startsWith(realPrefix)) {
      return true;
    }
  }
  return false;
}

export function createActivePathChecker(
  activeHomeDirs: ReadonlySet<string> | readonly string[] | undefined,
  getActiveHomeDirs: (() => ReadonlySet<string> | readonly string[]) | undefined,
): (candidatePath: string, realCandidatePath: string) => boolean {
  const staticActiveSet = buildActivePathSet(activeHomeDirs);
  return (candidatePath: string, realCandidatePath: string): boolean => {
    if (isPathOrDescendantInSet(candidatePath, realCandidatePath, staticActiveSet)) return true;
    if (getActiveHomeDirs) {
      const dynamicSet = buildActivePathSet(getActiveHomeDirs());
      if (isPathOrDescendantInSet(candidatePath, realCandidatePath, dynamicSet)) return true;
    }
    return false;
  };
}

export function logGcError(
  log: ((entry: Record<string, unknown>) => void) | undefined,
  event: string,
  fields: Record<string, unknown>,
  err: unknown,
  warnText?: string,
): void {
  const detail = err instanceof Error ? err.message : String(err);
  const code = (err as NodeJS.ErrnoException | null)?.code;
  if (log) {
    log({ event, ts: Date.now(), ...fields, ...(code ? { code } : {}), error: detail });
  } else if (warnText) {
    console.warn(`${warnText}: ${detail}`);
  }
}

export async function openOwnedGcRoot(
  root: string,
  myUid: number | null,
): Promise<{ realRoot: string; topEntries: fs.Dirent[] } | null> {
  try {
    const rootStat = await fsp.lstat(root);
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return null;
    if (myUid !== null && rootStat.uid !== myUid) return null;
    const realRoot = await fsp.realpath(root);
    const topEntries = await fsp.readdir(realRoot, { withFileTypes: true });
    return { realRoot, topEntries };
  } catch {
    return null;
  }
}

export async function quarantineAndEvictHomeDir(params: {
  realRoot: string; actorDir: string; slotDir: string | null; slotSeg: string | null; actorSeg: string;
  myUid: number | null; nowMs: number; leaseTtlMs: number; maxLeaseAgeMs: number; checkRecentTtlMs?: number;
  isActiveNow: (candidatePath: string, realCandidatePath: string) => boolean;
  doRename: (src: string, dst: string) => Promise<void>;
  log: ((entry: Record<string, unknown>) => void) | undefined;
  renameFailEvent: string; renameFailFields?: Record<string, unknown>; renameFailWarnPrefix?: string;
}): Promise<{ outcome: 'evicted' | 'active' | 'recent' | 'skip' | 'error'; quarantinePath: string | null; evictedRealPath: string | null }> {
  let quarantinePath: string | null = null;
  let evictedRealPath: string | null = null;
  const outcome = await withPersistentHomeRootLock(params.realRoot, async () => {
    let st: fs.Stats;
    try { st = await fsp.lstat(params.actorDir); } catch { return 'skip' as const; }
    if (st.isSymbolicLink() || !st.isDirectory() || (params.myUid !== null && st.uid !== params.myUid)) return 'skip' as const;
    const realActorDir = await fsp.realpath(params.actorDir);
    if (!isStrictlyInsideRoot(realActorDir, params.realRoot)) return 'skip' as const;
    if (
      params.isActiveNow(params.actorDir, realActorDir) ||
      (await hasLiveActiveLease(params.realRoot, params.slotSeg, params.actorSeg, params.nowMs, params.leaseTtlMs, params.maxLeaseAgeMs))
    ) {
      return 'active' as const;
    }
    if (params.checkRecentTtlMs !== undefined && params.nowMs - (await getNewestShallowMtimeMs(realActorDir)) < params.checkRecentTtlMs) {
      return 'recent' as const;
    }
    const candidateQuarantine = makeQuarantinePath(params.realRoot);
    try {
      await params.doRename(realActorDir, candidateQuarantine);
      quarantinePath = candidateQuarantine;
      evictedRealPath = realActorDir;
      markQuarantineInFlight(candidateQuarantine);
    } catch (err) {
      // Fail closed: never fall back to in-place recursive deletion when atomic quarantine
      // rename fails (e.g. EXDEV/EBUSY/EACCES/concurrent process); skip and log instead.
      logGcError(
        params.log, params.renameFailEvent,
        { ...(params.renameFailFields ?? {}), path: realActorDir, quarantinePath: candidateQuarantine },
        err,
        params.renameFailWarnPrefix ? `${params.renameFailWarnPrefix}: ${realActorDir} -> ${candidateQuarantine}` : undefined,
      );
      return 'error' as const;
    }
    await cleanupActorLeaseDir(params.realRoot, params.slotSeg, params.actorSeg, params.myUid);
    if (params.slotDir && !params.isActiveNow(params.slotDir, params.slotDir)) {
      await fsp.rmdir(params.slotDir).catch(() => {});
    }
    return 'evicted' as const;
  });
  return { outcome, quarantinePath, evictedRealPath };
}

export interface CleanupOrphanQuarantinesOptions {
  readonly log?: (entry: Record<string, unknown>) => void;
  readonly rmImpl?: (target: string, rmOpts?: fs.RmOptions) => Promise<void>;
}

export interface CleanupOrphanQuarantinesReport {
  readonly removed: number;
  readonly errors: number;
}

export async function cleanupOrphanQuarantines(
  realRoot: string,
  myUid: number | null,
  nowMs: number,
  topEntries?: readonly fs.Dirent[],
  opts?: CleanupOrphanQuarantinesOptions,
): Promise<CleanupOrphanQuarantinesReport> {
  let entries = topEntries;
  if (!entries) {
    try {
      entries = await fsp.readdir(realRoot, { withFileTypes: true });
    } catch {
      return { removed: 0, errors: 0 };
    }
  }
  const doRm = opts?.rmImpl ?? rmWithRetry;
  let removed = 0;
  let errors = 0;
  for (const top of entries) {
    if (!top.name.startsWith(GC_QUARANTINE_PREFIX) || top.isSymbolicLink() || !top.isDirectory()) continue;
    const full = path.join(realRoot, top.name);
    if (inFlightQuarantines.has(full)) continue;
    try {
      const st = await fsp.lstat(full);
      if (st.isSymbolicLink() || !st.isDirectory()) continue;
      if (myUid !== null && st.uid !== myUid) continue;
      const realQ = await fsp.realpath(full);
      if (!isStrictlyInsideRoot(realQ, realRoot)) continue;
      if (nowMs - Math.max(st.mtimeMs, st.ctimeMs) < ORPHAN_QUARANTINE_MIN_AGE_MS) continue;
      await doRm(realQ, { recursive: true, force: true });
      removed += 1;
    } catch (err) {
      if ((err as NodeJS.ErrnoException | null)?.code === 'ENOENT') continue;
      errors += 1;
      logGcError(
        opts?.log,
        'harness.persistent_home_gc.orphan_quarantine_remove_failed',
        { path: full },
        err,
        `[persistent-home-gc] orphan quarantine removal failed: ${full}`,
      );
    }
  }
  return { removed, errors };
}
