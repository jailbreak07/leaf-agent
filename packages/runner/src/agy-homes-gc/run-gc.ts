// Multi-runner-safe Pass 1 (one-shot home eviction) and Pass 2 (persistent-home artifact
// pruning) execution engine for `agy-homes` GC.

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import {
  cleanupActorLeaseDir,
  cleanupOrphanQuarantines,
  DEFAULT_MAX_LEASE_AGE_MS,
  hasLiveActiveLease,
  isStrictlyInsideRoot,
  makeQuarantinePath,
  markQuarantineInFlight,
  removeQuarantinedPath,
  withPersistentHomeRootLock,
} from '../../../harness/src/index.ts';
import { renameWithRetry } from '../../../platform/src/index.ts';
import {
  type ActorDbRow,
  computeDirSizeBytes,
  evaluateOneShotPrecheck,
  inspectPersistentHomeArtifacts,
  isOneShotHomeSegment,
  type PlannedConversationPrune,
  type PlannedSummariesPrune,
  quarantineArtifactsInsideLock,
  readConversationLineageReadOnly,
  recheckActorStateReadOnly,
  resolveSessionDisposition,
  type ScannedHomeDir,
} from '../agy-homes-gc-artifacts.ts';
import { getErrnoCode } from '../runner-primitives.ts';
import {
  type AgyHomesGcOptions,
  type AgyHomesGcReport,
  buildReport,
  createEmptyCounters,
  type GcCounters,
  pushKeepEntry,
  recordArtifactOutcome,
  type ResolvedGcInputs,
  resolveGcInputs,
} from './gc-inputs.ts';

async function prunePersistentHomeTarget(
  ctx: ResolvedGcInputs,
  opts: AgyHomesGcOptions,
  c: GcCounters,
  target: ScannedHomeDir,
  actor: ActorDbRow | undefined,
  doRename: (src: string, dst: string) => Promise<void>,
  resolveLockNow: () => number,
): Promise<void> {
  pushKeepEntry(c, target, actor, 'non_oneshot_name');
  if (!ctx.snapshot.sessionsAvailable || !actor || actor.status === 'running') return;
  if (await hasLiveActiveLease(ctx.realHomesDir, target.slotSeg, target.actorSeg, ctx.now, 60_000, DEFAULT_MAX_LEASE_AGE_MS)) {
    return;
  }
  const sessionSnap = ctx.snapshot.sessionsByActor.get(actor.id);
  if (!sessionSnap) return;
  let realActorHome: string;
  try {
    const st = await fsp.lstat(target.fullPath);
    if (st.isSymbolicLink() || !st.isDirectory() || (ctx.myUid !== null && st.uid !== ctx.myUid)) return;
    realActorHome = await fsp.realpath(target.fullPath);
    if (!isStrictlyInsideRoot(realActorHome, ctx.realHomesDir, target.depth)) return;
  } catch {
    return;
  }
  const plan = inspectPersistentHomeArtifacts({
    realActorHome,
    myUid: ctx.myUid,
    uid: opts.uid,
    sessionSnap,
    nowMs: ctx.now,
    inactiveConversationMinAgeMs: ctx.inactiveConversationMinAgeMs,
    summariesMaxBytes: ctx.summariesMaxBytes,
    pruneInactiveConversations: ctx.pruneInactiveConversations,
    pruneBloatedSummaries: ctx.pruneBloatedSummaries,
  });
  if (!plan.realCliDir || (plan.conversations.length === 0 && !plan.summaries)) return;
  if (!ctx.apply) {
    recordArtifactOutcome(c, target.dirName, actor.id, plan.conversations, plan.summaries, false);
    return;
  }

  const emptyLockRes = {
    deletedConvs: [] as PlannedConversationPrune[],
    deletedSummaries: null as PlannedSummariesPrune | null,
    quarantineDir: null as string | null,
  };
  const res = await withPersistentHomeRootLock(ctx.realHomesDir, async () => {
    const lockNow = resolveLockNow();
    if (await hasLiveActiveLease(ctx.realHomesDir, target.slotSeg, target.actorSeg, lockNow, 60_000, DEFAULT_MAX_LEASE_AGE_MS)) {
      return emptyLockRes;
    }
    const liveActorState = recheckActorStateReadOnly(
      ctx.dbPath,
      opts.uid,
      actor.id,
      lockNow,
      ctx.inactiveConversationMinAgeMs,
    );
    if (!liveActorState || liveActorState.status === 'running') {
      return emptyLockRes;
    }
    const liveLineage = readConversationLineageReadOnly(plan.realCliDir!, opts.uid);
    if (!liveLineage) {
      return emptyLockRes;
    }
    const liveDisposition = resolveSessionDisposition(liveActorState.sessionSnap, liveLineage);
    return quarantineArtifactsInsideLock({
      realHomesDir: ctx.realHomesDir,
      realCliDir: plan.realCliDir!,
      myUid: ctx.myUid,
      conversations: plan.conversations,
      summaries: plan.summaries,
      nowMs: lockNow,
      inactiveConversationMinAgeMs: ctx.inactiveConversationMinAgeMs,
      disposition: liveDisposition,
      doRename,
    });
  });
  if (res.quarantineDir) {
    await removeQuarantinedPath(res.quarantineDir);
  }
  recordArtifactOutcome(c, target.dirName, actor.id, res.deletedConvs, res.deletedSummaries, true);
}

async function reclaimOneShotHomeTarget(
  ctx: ResolvedGcInputs,
  opts: AgyHomesGcOptions,
  c: GcCounters,
  target: ScannedHomeDir,
  actor: ActorDbRow | undefined,
  doRename: (src: string, dst: string) => Promise<void>,
  resolveLockNow: () => number,
): Promise<void> {
  const keepReason = evaluateOneShotPrecheck(target, actor, ctx.snapshot, ctx.now, ctx.orphanMinAgeMs);
  if (keepReason) {
    pushKeepEntry(c, target, actor, keepReason);
    return;
  }
  if (await hasLiveActiveLease(ctx.realHomesDir, target.slotSeg, target.actorSeg, ctx.now, 60_000, DEFAULT_MAX_LEASE_AGE_MS)) {
    pushKeepEntry(c, target, actor, 'active_lease');
    return;
  }

  const bytes = computeDirSizeBytes(target.fullPath);
  const reason = actor ? `terminal_worker:${actor.status}` : 'orphan_reaped_oneshot_dir';
  if (ctx.apply) {
    let quarantinePath: string | null = null;
    const outcome = await withPersistentHomeRootLock(
      ctx.realHomesDir,
      async (): Promise<'evicted' | 'active_lease' | 'active_actor' | 'skip' | 'error'> => {
        const lockNow = resolveLockNow();
        if (target.depth === 2) {
          let pSt: fs.Stats;
          try {
            pSt = await fsp.lstat(path.dirname(target.fullPath));
          } catch (err) {
            return getErrnoCode(err) === 'ENOENT' ? 'skip' : 'error';
          }
          if (pSt.isSymbolicLink() || !pSt.isDirectory()) {
            throw new Error(`FAIL-CLOSED: refusing to delete under symlink slot dir: ${target.fullPath}`);
          }
        }
        let st: fs.Stats;
        try { st = await fsp.lstat(target.fullPath); } catch { return 'skip'; }
        if (st.isSymbolicLink() || !st.isDirectory()) {
          throw new Error(`FAIL-CLOSED: refusing to delete symlink or non-directory: ${target.fullPath}`);
        }
        if (ctx.myUid !== null && st.uid !== ctx.myUid) return 'skip';
        const realTarget = await fsp.realpath(target.fullPath);
        if (!isStrictlyInsideRoot(realTarget, ctx.realHomesDir, target.depth)) {
          throw new Error(`FAIL-CLOSED: refusing to delete path escaping homesDir: ${realTarget}`);
        }
        if (await hasLiveActiveLease(ctx.realHomesDir, target.slotSeg, target.actorSeg, lockNow, 60_000, DEFAULT_MAX_LEASE_AGE_MS)) {
          return 'active_lease';
        }
        const liveActorState = recheckActorStateReadOnly(
          ctx.dbPath,
          opts.uid,
          target.actorId,
          lockNow,
          ctx.inactiveConversationMinAgeMs,
        );
        if (!liveActorState) return 'active_actor';
        if (
          liveActorState.status !== null &&
          liveActorState.status !== 'closed' &&
          liveActorState.status !== 'exited' &&
          liveActorState.status !== 'killed'
        ) {
          return 'active_actor';
        }
        const cand = makeQuarantinePath(ctx.realHomesDir);
        try {
          await doRename(realTarget, cand);
          quarantinePath = cand;
          markQuarantineInFlight(cand);
        } catch {
          return 'error';
        }
        await cleanupActorLeaseDir(ctx.realHomesDir, target.slotSeg, target.actorSeg, ctx.myUid);
        if (target.depth === 2) {
          await fsp.rmdir(path.dirname(target.fullPath)).catch(() => {});
        }
        return 'evicted';
      },
    );
    if (outcome !== 'evicted') {
      pushKeepEntry(
        c,
        target,
        actor,
        outcome === 'active_lease'
          ? 'active_lease'
          : outcome === 'active_actor'
            ? 'active_or_non_terminal_status'
            : outcome === 'error'
              ? 'quarantine_rename_failed'
              : 'vanished_before_delete',
      );
      return;
    }
    if (quarantinePath) {
      await removeQuarantinedPath(quarantinePath);
    }
    c.deletedCount += 1;
    c.deletedBytes += bytes;
  }
  c.reclaimableCount += 1;
  c.reclaimableBytes += bytes;
  c.entries.push({
    dirName: target.dirName,
    actorId: target.actorId,
    fullPath: target.fullPath,
    actorStatus: actor?.status ?? null,
    actorKind: actor?.kind ?? null,
    bytes,
    action: 'delete',
    reason,
  });
}

/**
 * Multi-runner-safe async `agy-homes` GC using `withPersistentHomeRootLock`
 * (in-process FIFO + cross-process `withFileLock` on `<realHomesDir>/.persistent-home.lock`).
 */
export async function runAgyHomesGc(opts: AgyHomesGcOptions): Promise<AgyHomesGcReport> {
  const ctx = resolveGcInputs(opts);
  const doRename = opts.renameImpl ?? renameWithRetry;
  const resolveLockNow = (): number =>
    typeof opts.now === 'number' && Number.isFinite(opts.now) ? opts.now : Date.now();
  const c = createEmptyCounters();

  for (const target of ctx.targets) {
    const actor = ctx.snapshot.actorsById.get(target.actorId) ?? ctx.snapshot.actorsBySanitizedSeg.get(target.actorSeg);
    if (!isOneShotHomeSegment(target.actorSeg)) {
      await prunePersistentHomeTarget(ctx, opts, c, target, actor, doRename, resolveLockNow);
      continue;
    }
    await reclaimOneShotHomeTarget(ctx, opts, c, target, actor, doRename, resolveLockNow);
  }

  if (ctx.apply) {
    await cleanupOrphanQuarantines(ctx.realHomesDir, ctx.myUid, resolveLockNow());
  }

  return buildReport(ctx, c);
}
