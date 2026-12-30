import { resolveLocalRuntimeSlotId } from '../local-runtime-env.ts';
import { canonicalizeWorkerCliFamily, waitForCloseBounded } from '../worker-lifecycle-helpers.ts';
import {
  checkHibernationPreconditions,
  getLiveBackgroundTaskCount,
  makeHibernationResult,
  pruneClosedWorkerEntries,
  snapshotWorkerEntry,
  type HibernationResult,
  type IdleSweepReport,
  type MutableWorkerEntry,
} from '../worker-lifecycle-state.ts';
import {
  clearActorLeaseTracking,
  detachHandle,
  getIdleHibernationMsForEntry,
  getMaxWarmSessionsForEntry,
  resolveEntryCliFamily,
  resolveEntrySlotId,
  type WorkerLifecycleCore,
} from './session-handles.ts';

async function hibernateEntryGuarded(
  core: WorkerLifecycleCore,
  entry: MutableWorkerEntry,
  ts: number,
  opts: { readonly enforceIdleThreshold: boolean; readonly successReason: 'hibernated' | 'slot_warm_cap' },
): Promise<HibernationResult> {
  const initialBlock = checkHibernationPreconditions(entry);
  if (initialBlock) return initialBlock;

  const thresholdMs = getIdleHibernationMsForEntry(core, entry);
  const turnSeqBeforeHibernate = entry.turnSeq;
  const handleBeforeProbe = entry.sessionHandle;
  if (core.processEnvelopeProbe) {
    const probe = await core.processEnvelopeProbe(entry.actorId, handleBeforeProbe?.pid ?? null);
    const postProbeBlock = checkHibernationPreconditions(entry);
    if (postProbeBlock) return postProbeBlock;
    if (entry.sessionHandle !== handleBeforeProbe || entry.turnSeq !== turnSeqBeforeHibernate) {
      return makeHibernationResult(false, 'active_turn', snapshotWorkerEntry(entry));
    }
    entry.lastDescendantPids = [...probe.activeDescendantPids];
    if (probe.activeDescendantPids.length > 0) {
      entry.state = 'waiting_background';
      entry.idleSinceAt = null;
      return makeHibernationResult(false, 'active_descendants', snapshotWorkerEntry(entry));
    }
  }
  if (opts.enforceIdleThreshold) {
    const idleMs = entry.idleSinceAt !== null ? Math.max(0, ts - entry.idleSinceAt) : 0;
    if (idleMs < thresholdMs) {
      return makeHibernationResult(false, 'idle_threshold_not_reached', snapshotWorkerEntry(entry));
    }
  }

  const handle = entry.sessionHandle;
  if (handle?.externalSessionId && !entry.sessionId) entry.sessionId = handle.externalSessionId;
  core.pendingSlotHibernations.delete(entry);
  const { closePromise } = detachHandle(entry, true);
  if (closePromise) await waitForCloseBounded(closePromise, core.closeTimeoutMs);
  const postCloseBlock = checkHibernationPreconditions(entry);
  if (postCloseBlock) return postCloseBlock;
  if (entry.sessionHandle !== null || entry.turnSeq !== turnSeqBeforeHibernate) {
    return makeHibernationResult(false, 'active_turn', snapshotWorkerEntry(entry));
  }
  if (entry.lastDescendantPids.length > 0) {
    entry.state = 'waiting_background';
    entry.idleSinceAt = null;
    return makeHibernationResult(false, 'active_descendants', snapshotWorkerEntry(entry));
  }
  if (opts.enforceIdleThreshold) {
    const postCloseIdleMs = entry.idleSinceAt !== null ? Math.max(0, ts - entry.idleSinceAt) : 0;
    if (postCloseIdleMs < thresholdMs) {
      return makeHibernationResult(false, 'idle_threshold_not_reached', snapshotWorkerEntry(entry));
    }
  }
  entry.state = 'hibernated';
  entry.hibernatedAt = ts;
  entry.updatedAt = ts;
  return makeHibernationResult(true, opts.successReason, snapshotWorkerEntry(entry));
}

export async function hibernateWorkerIfEligible(
  core: WorkerLifecycleCore,
  actorId: string,
  nowMs?: number,
): Promise<HibernationResult> {
  const entry = core.workers.get(actorId);
  if (!entry) return makeHibernationResult(false, 'not_found', null, false);
  return hibernateEntryGuarded(core, entry, nowMs ?? core.now(), {
    enforceIdleThreshold: !core.pendingSlotHibernations.has(entry),
    successReason: 'hibernated',
  });
}

export async function enforceWorkerSlotWarmCaps(
  core: WorkerLifecycleCore,
  opts?: {
    readonly runtimeId?: string | null;
    readonly cliFamily?: string | null;
    readonly excludeActorId?: string;
    readonly nowMs?: number;
  },
): Promise<string[]> {
  const ts = opts?.nowMs ?? core.now();
  const filterCli = opts?.cliFamily ? canonicalizeWorkerCliFamily(opts.cliFamily, opts.cliFamily) : null;

  const buckets = new Map<string, { cap: number; entries: MutableWorkerEntry[] }>();
  for (const entry of core.workers.values()) {
    if (entry.state === 'closed' || !entry.sessionHandle || entry.sessionHandle.isExited()) continue;
    const cli = resolveEntryCliFamily(entry);
    const slot = resolveEntrySlotId(entry);
    if (opts?.runtimeId !== undefined && slot !== resolveLocalRuntimeSlotId(cli, opts.runtimeId)) continue;
    if (filterCli !== null && cli !== filterCli) continue;
    const cap = getMaxWarmSessionsForEntry(core, entry);
    if (cap === null) continue;
    const key = `${cli}::${slot}`;
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = { cap, entries: [] };
      buckets.set(key, bucket);
    }
    bucket.entries.push(entry);
  }

  const hibernated: string[] = [];
  for (const bucket of buckets.values()) {
    let excess = bucket.entries.length - bucket.cap;
    if (excess <= 0) continue;
    const candidates = bucket.entries
      .filter((e) =>
        e.state === 'idle_warm' &&
        !e.activeTurn &&
        !e.spontaneousTurnActive &&
        getLiveBackgroundTaskCount(e) === 0 &&
        e.lastDescendantPids.length === 0,
      )
      .sort((a, b) => {
        const aExcluded = opts?.excludeActorId && a.actorId === opts.excludeActorId ? 1 : 0;
        const bExcluded = opts?.excludeActorId && b.actorId === opts.excludeActorId ? 1 : 0;
        if (aExcluded !== bExcluded) return aExcluded - bExcluded;
        const aTime = a.idleSinceAt ?? a.lastTurnEndedAt ?? a.updatedAt;
        const bTime = b.idleSinceAt ?? b.lastTurnEndedAt ?? b.updatedAt;
        if (aTime !== bTime) return aTime - bTime;
        return a.actorId.localeCompare(b.actorId);
      });
    for (const candidate of candidates) {
      if (excess <= 0) break;
      if (!candidate.sessionHandle || candidate.sessionHandle.isExited()) continue;
      const res = await hibernateEntryGuarded(core, candidate, ts, {
        enforceIdleThreshold: false,
        successReason: 'slot_warm_cap',
      });
      if (res.hibernated) {
        hibernated.push(candidate.actorId);
        excess -= 1;
      }
    }
  }
  return hibernated;
}

export async function hibernateIdleSlotSessionsForCore(
  core: WorkerLifecycleCore,
  runtimeId: string,
  opts?: {
    readonly cliFamily?: string | null;
    readonly excludeActorId?: string;
    readonly nowMs?: number;
  },
): Promise<string[]> {
  const targetSlot = runtimeId.trim();
  if (!targetSlot) return [];
  const ts = opts?.nowMs ?? core.now();
  const filterCli = opts?.cliFamily ? canonicalizeWorkerCliFamily(opts.cliFamily, opts.cliFamily) : null;
  const pending: Promise<HibernationResult>[] = [];
  for (const entry of core.workers.values()) {
    if (opts?.excludeActorId && entry.actorId === opts.excludeActorId) continue;
    if (entry.state === 'closed' || entry.state === 'hibernated') continue;
    const cli = resolveEntryCliFamily(entry);
    if (filterCli !== null && cli !== filterCli) continue;
    const entryRuntimeId = entry.sessionHandle?.runtimeId ?? entry.runtimeId;
    if (resolveLocalRuntimeSlotId(cli, entryRuntimeId) !== targetSlot) continue;
    if (!entryRuntimeId?.trim()) core.pendingSlotHibernations.add(entry);
    if (entry.state !== 'idle_warm' || !entry.sessionHandle || entry.sessionHandle.isExited()) continue;
    pending.push(hibernateEntryGuarded(core, entry, ts, {
      enforceIdleThreshold: false,
      successReason: 'slot_warm_cap',
    }));
  }
  const results = await Promise.all(pending);
  return results.flatMap((res) => res.hibernated && res.record ? [res.record.actorId] : []);
}

export function pruneClosedWorkersForCore(
  core: WorkerLifecycleCore,
  nowMs?: number,
  opts?: { readonly excludeActorId?: string },
): string[] {
  const pruned = pruneClosedWorkerEntries(core.workers, nowMs ?? core.now(), {
    retentionMs: core.closedWorkerRetentionMs,
    maxClosedWorkers: core.maxClosedWorkers,
    protectedActorIds: core.closingActorCounts,
    excludeActorId: opts?.excludeActorId,
  });
  for (const actorId of pruned) {
    clearActorLeaseTracking(core, actorId);
  }
  return pruned;
}

export async function sweepIdleWorkersForCore(
  core: WorkerLifecycleCore,
  nowMs?: number,
): Promise<IdleSweepReport> {
  const ts = nowMs ?? core.now();
  const prunedClosed = pruneClosedWorkersForCore(core, ts);
  const hibernated: string[] = [], skippedWaitingBackground: string[] = [];
  const skippedActiveTurn: string[] = [], skippedNotExpired: string[] = [], skippedAlreadyHibernated: string[] = [];
  let checked = 0;
  for (const [actorId, entry] of [...core.workers.entries()]) {
    if (entry.state === 'closed') continue;
    checked += 1;
    const res = await hibernateWorkerIfEligible(core, actorId, ts);
    if (res.hibernated) hibernated.push(actorId);
    else if (res.reason === 'waiting_background' || res.reason === 'active_descendants') skippedWaitingBackground.push(actorId);
    else if (res.reason === 'active_turn') skippedActiveTurn.push(actorId);
    else if (res.reason === 'idle_threshold_not_reached') skippedNotExpired.push(actorId);
    else if (res.reason === 'already_hibernated') skippedAlreadyHibernated.push(actorId);
  }
  const hibernatedBySlotCap = await enforceWorkerSlotWarmCaps(core, { nowMs: ts });
  if (hibernatedBySlotCap.length > 0) {
    const capSet = new Set(hibernatedBySlotCap);
    for (const id of hibernatedBySlotCap) {
      if (!hibernated.includes(id)) hibernated.push(id);
    }
    for (let i = skippedNotExpired.length - 1; i >= 0; i -= 1) {
      if (capSet.has(skippedNotExpired[i]!)) skippedNotExpired.splice(i, 1);
    }
  }
  return {
    checked,
    hibernated,
    skippedWaitingBackground,
    skippedActiveTurn,
    skippedNotExpired,
    skippedAlreadyHibernated,
    ...(hibernatedBySlotCap.length > 0 ? { hibernatedBySlotCap } : {}),
    ...(prunedClosed.length > 0 ? { prunedClosed } : {}),
  };
}
