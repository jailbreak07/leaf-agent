// Bounded TTL and byte-budget sweep for stale persistent per-actor delegate homes.

import type fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { renameWithRetry } from '../../../../platform/src/index.ts';
import {
  bestEffortRealpathSync,
  DEFAULT_MAX_LEASE_AGE_MS,
  hasLiveActiveLease,
  isStrictlyInsideRoot,
  PERSISTENT_HOME_MARKER_DIRS,
  resolvePersistentDelegateHomeMaxBytes,
  resolvePersistentDelegateHomeRoot,
  resolvePersistentDelegateHomeTtlMs,
  withPersistentHomeRootLock,
} from '../persistent-home-leases.ts';
import {
  cleanupOrphanQuarantines,
  createActivePathChecker,
  getNewestShallowMtimeMs,
  logGcError,
  measureDirectoryBytes,
  openOwnedGcRoot,
  quarantineAndEvictHomeDir,
  removeQuarantinedPath,
} from './quarantine.ts';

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
