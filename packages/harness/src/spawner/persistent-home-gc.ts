// Persistent per-actor delegate home bounded TTL garbage collection and quarantine sweep.

import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { renameWithRetry, rmWithRetry } from '../../../platform/src/index.ts';
import {
  cleanupActorLeaseDir,
  bestEffortRealpathSync,
  DEFAULT_MAX_LEASE_AGE_MS,
  hasLiveActiveLease,
  isStrictlyInsideRoot,
  PERSISTENT_HOME_MARKER_DIRS,
  resolvePersistentDelegateHomeRoot,
  resolvePersistentDelegateHomeMaxBytes,
  resolvePersistentDelegateHomeTtlMs,
  sanitizePersistentHomeSegment,
  withPersistentHomeRootLock,
} from './persistent-home-leases.ts';

export * from './persistent-home-leases.ts';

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

export interface SweepStalePersistentHomesOptions {
  readonly roots?: readonly string[];
  readonly ttlMs?: number;
  /** Optional total byte budget. Cold homes are evicted oldest-first when this is exceeded. */
  readonly maxBytes?: number;
  readonly maxLeaseAgeMs?: number;
  readonly nowMs?: number;
  readonly activeHomeDirs?: ReadonlySet<string> | readonly string[];
  readonly getActiveHomeDirs?: () => ReadonlySet<string> | readonly string[];
  readonly maxEntries?: number;
  readonly dryRun?: boolean;
  readonly log?: (entry: Record<string, unknown>) => void;
  /** Optional rename implementation override (primarily for testing quarantine rename failures). */
  readonly renameImpl?: (src: string, dst: string) => Promise<void>;
  /** Optional recursive remove implementation override (primarily for testing quarantine removal failures). */
  readonly rmImpl?: (target: string, rmOpts?: fs.RmOptions) => Promise<void>;
}

export interface SweepStalePersistentHomesReport {
  readonly scanned: number;
  readonly removed: number;
  readonly skippedActive: number;
  readonly skippedRecent: number;
  readonly errors: number;
  readonly reclaimedPaths: readonly string[];
  readonly totalBytes?: number;
  readonly reclaimedBytes?: number;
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

async function getNewestShallowMtimeMs(dirPath: string): Promise<number> {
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

async function measureDirectoryBytes(dirPath: string, seenInodes: Set<string>): Promise<number> {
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

function createActivePathChecker(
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

function logGcError(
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

async function openOwnedGcRoot(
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

async function quarantineAndEvictHomeDir(params: {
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

/**
 * Bounded TTL eviction for stale unused persistent per-actor delegate homes.
 * Enforces strict 2-level `<root>/<slotSeg>/<actorSeg>` classification, checks out-of-HOME
 * daemon-owned leases under `<root>/.leases/...`, verifies strict root containment + UID ownership,
 * and serializes final TOCTOU re-verification + atomic quarantine under the per-root lock.
 */
export async function sweepStalePersistentHomes(
  opts: SweepStalePersistentHomesOptions = {},
): Promise<SweepStalePersistentHomesReport> {
  const ttlMs = Math.max(0, opts.ttlMs ?? resolvePersistentDelegateHomeTtlMs());
  const maxBytes = Math.max(1, opts.maxBytes ?? resolvePersistentDelegateHomeMaxBytes());
  const maxLeaseAgeMs = Math.max(1_000, opts.maxLeaseAgeMs ?? DEFAULT_MAX_LEASE_AGE_MS);
  const nowMs = opts.nowMs ?? Date.now();
  const maxEntries = Math.max(1, opts.maxEntries ?? 4096);
  const dryRun = Boolean(opts.dryRun);
  const myUid = typeof process.getuid === 'function' ? process.getuid() : null;
  const isActiveNow = createActivePathChecker(opts.activeHomeDirs, opts.getActiveHomeDirs);

  const roots = [...new Set((opts.roots ?? [resolvePersistentDelegateHomeRoot()]).map((r) => bestEffortRealpathSync(r)))];
  let scanned = 0, removed = 0, skippedActive = 0, skippedRecent = 0, errors = 0;
  const reclaimedPaths: string[] = [];
  let totalBytes = 0;
  let reclaimedBytes = 0;

  for (const root of roots) {
    if (scanned >= maxEntries) break;
    const openedRoot = await openOwnedGcRoot(root, myUid);
    if (!openedRoot) continue;
    const { realRoot, topEntries } = openedRoot;

    const candidates: Array<{
      actorDir: string;
      slotDir: string | null;
      slotSeg: string | null;
      actorSeg: string;
    }> = [];

    for (const top of topEntries) {
      if (top.isSymbolicLink() || !top.isDirectory() || top.name.startsWith('.')) continue;
      const topPath = path.join(realRoot, top.name);
      let children: fs.Dirent[];
      try {
        children = await fsp.readdir(topPath, { withFileTypes: true });
      } catch {
        continue;
      }
      const subDirs = children.filter((c) => !c.isSymbolicLink() && c.isDirectory() && !c.name.startsWith('.'));
      const hasExplicitHomeMarker = children.some(
        (c) => !c.isSymbolicLink() && c.isDirectory() && PERSISTENT_HOME_MARKER_DIRS.has(c.name),
      );
      if (subDirs.length > 0) {
        for (const child of subDirs) {
          candidates.push({
            actorDir: path.join(topPath, child.name),
            slotDir: topPath,
            slotSeg: top.name,
            actorSeg: child.name,
          });
        }
      } else if (children.length === 0) {
        try {
          const st = await fsp.lstat(topPath);
          if (
            !st.isSymbolicLink() &&
            st.isDirectory() &&
            (myUid === null || st.uid === myUid) &&
            nowMs - st.mtimeMs >= ttlMs &&
            !isActiveNow(topPath, topPath)
          ) {
            if (!dryRun) {
              await withPersistentHomeRootLock(realRoot, async () => {
                if (!isActiveNow(topPath, topPath)) {
                  await fsp.rmdir(topPath).catch(() => {});
                }
              });
            }
          }
        } catch {
          // Ignore concurrent changes.
        }
      } else if (hasExplicitHomeMarker) {
        candidates.push({ actorDir: topPath, slotDir: null, slotSeg: null, actorSeg: top.name });
      }
    }

    type CandidateState = (typeof candidates)[number] & {
      realActorDir: string;
      bytes: number;
      newestMtimeMs: number;
      active: boolean;
      leased: boolean;
      evictByAge: boolean;
      evictByBudget: boolean;
    };
    const states: CandidateState[] = [];
    const seenInodes = new Set<string>();
    for (const candidate of candidates) {
      if (scanned >= maxEntries) break;
      scanned += 1;
      try {
        const st = await fsp.lstat(candidate.actorDir);
        if (st.isSymbolicLink() || !st.isDirectory()) continue;
        if (myUid !== null && st.uid !== myUid) continue;
        const realActorDir = await fsp.realpath(candidate.actorDir);
        if (!isStrictlyInsideRoot(realActorDir, realRoot)) continue;
        const bytes = await measureDirectoryBytes(realActorDir, seenInodes);
        totalBytes += bytes;
        const active = isActiveNow(candidate.actorDir, realActorDir);
        const leased = active
          ? true
          : await hasLiveActiveLease(realRoot, candidate.slotSeg, candidate.actorSeg, nowMs, ttlMs, maxLeaseAgeMs);
        if (active || leased) {
          skippedActive += 1;
          states.push({ ...candidate, realActorDir, bytes, newestMtimeMs: Number.POSITIVE_INFINITY, active, leased, evictByAge: false, evictByBudget: false });
          continue;
        }
        const newestMtimeMs = await getNewestShallowMtimeMs(realActorDir);
        states.push({
          ...candidate,
          realActorDir,
          bytes,
          newestMtimeMs,
          active,
          leased,
          evictByAge: nowMs - newestMtimeMs >= ttlMs,
          evictByBudget: false,
        });
      } catch (err) {
        errors += 1;
        logGcError(
          opts.log,
          'harness.persistent_home_gc.quarantine_remove_failed',
          { path: candidate.actorDir },
          err,
          `[persistent-home-gc] persistent home inspection failed: ${candidate.actorDir}`,
        );
      }
    }

    // Safety-age candidates are always evictable. If the byte budget is exceeded, evict the
    // oldest cold homes first while retaining active leases and homes currently in memory.
    let projectedBytes = totalBytes;
    for (const state of states) {
      if (!state.active && !state.leased && state.evictByAge) projectedBytes -= state.bytes;
    }
    const budgetCandidates = states
      .filter((state) => !state.active && !state.leased && !state.evictByAge)
      .sort((a, b) => a.newestMtimeMs - b.newestMtimeMs);
    for (const state of budgetCandidates) {
      if (projectedBytes <= maxBytes) break;
      state.evictByBudget = true;
      projectedBytes -= state.bytes;
    }

    for (const state of states) {
      if (state.active || state.leased) continue;
      const selected = state.evictByAge || state.evictByBudget;
      if (!selected) {
        skippedRecent += 1;
        continue;
      }
      if (dryRun) {
        removed += 1;
        reclaimedBytes += state.bytes;
        reclaimedPaths.push(state.realActorDir);
        continue;
      }
      try {
        const { outcome, quarantinePath } = await quarantineAndEvictHomeDir({
          realRoot,
          actorDir: state.actorDir,
          slotDir: state.slotDir,
          slotSeg: state.slotSeg,
          actorSeg: state.actorSeg,
          myUid,
          nowMs,
          leaseTtlMs: ttlMs,
          maxLeaseAgeMs,
          checkRecentTtlMs: state.evictByBudget ? undefined : ttlMs,
          isActiveNow,
          doRename: opts.renameImpl ?? renameWithRetry,
          log: opts.log,
          renameFailEvent: 'harness.persistent_home_gc.quarantine_rename_failed',
          renameFailWarnPrefix: '[persistent-home-gc] quarantine rename failed (fail-closed, skipping deletion)',
        });
        if (outcome === 'active') {
          skippedActive += 1;
          continue;
        }
        if (outcome === 'recent') {
          skippedRecent += 1;
          continue;
        }
        if (outcome === 'error') {
          errors += 1;
          continue;
        }
        if (outcome !== 'evicted') continue;
        if (quarantinePath) await removeQuarantinedPath(quarantinePath, opts.rmImpl);
        removed += 1;
        reclaimedBytes += state.bytes;
        reclaimedPaths.push(state.realActorDir);
      } catch (err) {
        errors += 1;
        logGcError(
          opts.log,
          'harness.persistent_home_gc.quarantine_remove_failed',
          { path: state.actorDir },
          err,
          `[persistent-home-gc] persistent home removal failed: ${state.actorDir}`,
        );
      }
    }

    if (!dryRun) {
      const orphanReport = await cleanupOrphanQuarantines(realRoot, myUid, nowMs, topEntries, {
        log: opts.log,
        rmImpl: opts.rmImpl,
      });
      errors += orphanReport.errors;
    }
  }
  return { scanned, removed, skippedActive, skippedRecent, errors, reclaimedPaths, totalBytes, reclaimedBytes };
}

export interface EvictActorPersistentHomesOptions {
  readonly actorId: string;
  readonly roots?: readonly string[];
  readonly activeHomeDirs?: ReadonlySet<string> | readonly string[];
  readonly getActiveHomeDirs?: () => ReadonlySet<string> | readonly string[];
  readonly maxLeaseAgeMs?: number;
  readonly nowMs?: number;
  readonly log?: (entry: Record<string, unknown>) => void;
  /** Optional rename implementation override (for testing quarantine rename failures). */
  readonly renameImpl?: (src: string, dst: string) => Promise<void>;
}

export interface EvictActorPersistentHomesReport {
  readonly matched: number;
  readonly removed: number;
  readonly skippedActive: number;
  readonly errors: number;
  readonly reclaimedPaths: readonly string[];
}

/**
 * Immediately evicts persistent home directory(s) for a specific terminated (`killed` / `closed`) actor
 * across all slots under the persistent delegate home root(s), guarded by active-home checks,
 * out-of-HOME live-lease verification, cross-process root locking, and fail-closed atomic quarantine.
 */
export async function evictActorPersistentHomes(
  opts: EvictActorPersistentHomesOptions,
): Promise<EvictActorPersistentHomesReport> {
  const trimmedActorId = opts.actorId.trim();
  if (!trimmedActorId) {
    return { matched: 0, removed: 0, skippedActive: 0, errors: 0, reclaimedPaths: [] };
  }
  const actorSeg = sanitizePersistentHomeSegment(trimmedActorId, 'actor');
  const nowMs = opts.nowMs ?? Date.now();
  const maxLeaseAgeMs = Math.max(1_000, opts.maxLeaseAgeMs ?? DEFAULT_MAX_LEASE_AGE_MS);
  const myUid = typeof process.getuid === 'function' ? process.getuid() : null;
  const isActiveNow = createActivePathChecker(opts.activeHomeDirs, opts.getActiveHomeDirs);

  const roots = [...new Set((opts.roots ?? [resolvePersistentDelegateHomeRoot()]).map((r) => bestEffortRealpathSync(r)))];
  let matched = 0, removed = 0, skippedActive = 0, errors = 0;
  const reclaimedPaths: string[] = [];
  const doRename = opts.renameImpl ?? renameWithRetry;

  for (const root of roots) {
    const openedRoot = await openOwnedGcRoot(root, myUid);
    if (!openedRoot) continue;
    const { realRoot, topEntries } = openedRoot;

    const targets: Array<{ actorDir: string; slotDir: string | null; slotSeg: string | null }> = [];
    for (const top of topEntries) {
      if (top.isSymbolicLink() || !top.isDirectory() || top.name.startsWith('.')) continue;
      const topPath = path.join(realRoot, top.name);
      if (top.name === actorSeg) {
        try {
          const children = await fsp.readdir(topPath, { withFileTypes: true });
          const hasExplicitHomeMarker = children.some(
            (c) => !c.isSymbolicLink() && c.isDirectory() && PERSISTENT_HOME_MARKER_DIRS.has(c.name),
          );
          let childHasHomeMarker = false;
          for (const c of children) {
            if (c.isSymbolicLink() || !c.isDirectory() || c.name.startsWith('.')) continue;
            try {
              const grandChildren = await fsp.readdir(path.join(topPath, c.name), { withFileTypes: true });
              if (grandChildren.some((g) => !g.isSymbolicLink() && g.isDirectory() && PERSISTENT_HOME_MARKER_DIRS.has(g.name))) {
                childHasHomeMarker = true;
                break;
              }
            } catch {
              // Ignore unreadable grandchild
            }
          }
          if (hasExplicitHomeMarker && !childHasHomeMarker) {
            targets.push({ actorDir: topPath, slotDir: null, slotSeg: null });
          }
        } catch {
          // Ignore unreadable top-level dir.
        }
        continue;
      }
      const candidate = path.join(topPath, actorSeg);
      try {
        const st = await fsp.lstat(candidate);
        if (!st.isSymbolicLink() && st.isDirectory()) {
          targets.push({ actorDir: candidate, slotDir: topPath, slotSeg: top.name });
        }
      } catch {
        // Actor has no home under this slot.
      }
    }

    for (const { actorDir, slotDir, slotSeg } of targets) {
      matched += 1;
      try {
        const { outcome, quarantinePath, evictedRealPath } = await quarantineAndEvictHomeDir({
          realRoot, actorDir, slotDir, slotSeg, actorSeg, myUid, nowMs,
          leaseTtlMs: 60_000, maxLeaseAgeMs, isActiveNow, doRename, log: opts.log,
          renameFailEvent: 'harness.persistent_home_gc.terminal_evict_rename_failed',
          renameFailFields: { actorId: trimmedActorId },
        });

        if (outcome === 'active') {
          skippedActive += 1;
          continue;
        }
        if (outcome === 'error') {
          errors += 1;
          continue;
        }
        if (outcome !== 'evicted') continue;

        if (quarantinePath) {
          await removeQuarantinedPath(quarantinePath);
        }
        removed += 1;
        if (evictedRealPath) reclaimedPaths.push(evictedRealPath);
      } catch (err) {
        errors += 1;
        logGcError(
          opts.log,
          'harness.persistent_home_gc.terminal_evict_remove_failed',
          { actorId: trimmedActorId, path: actorDir },
          err,
          `[persistent-home-gc] terminal home eviction failed (${trimmedActorId}): ${actorDir}`,
        );
      }
    }
  }

  return { matched, removed, skippedActive, errors, reclaimedPaths };
}
