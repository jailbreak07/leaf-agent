// Terminal per-actor persistent delegate home eviction across slots.

import fsp from 'node:fs/promises';
import path from 'node:path';
import { renameWithRetry } from '../../../../platform/src/index.ts';
import {
  bestEffortRealpathSync,
  DEFAULT_MAX_LEASE_AGE_MS,
  PERSISTENT_HOME_MARKER_DIRS,
  resolvePersistentDelegateHomeRoot,
  sanitizePersistentHomeSegment,
} from '../persistent-home-leases.ts';
import {
  createActivePathChecker,
  logGcError,
  openOwnedGcRoot,
  quarantineAndEvictHomeDir,
  removeQuarantinedPath,
} from './quarantine.ts';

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
