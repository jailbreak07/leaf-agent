import { clearEmittedCompactHints } from '../pi-core/compact.ts';
import { assertWorktreeDestructionAuthorized } from '../worker-lifecycle-helpers.ts';
import {
  clearActiveTurn,
  closeDetachedWorkerProcess,
  finalizeClosedWorkerEntry,
  snapshotWorkerEntry,
  type CloseWorkerOptions,
  type CloseWorkerResult,
  type MutableWorkerEntry,
} from '../worker-lifecycle-state.ts';
import { pruneClosedWorkersForCore } from './hibernation.ts';
import {
  clearActorLeaseTracking,
  closeHandleTracked,
  detachHandle,
  ensureEntry,
  evictSessionForActor,
  isStaleTurnGuard,
  type WorkerLifecycleCore,
} from './session-handles.ts';

export async function evictExitedWorkerForCore(
  core: WorkerLifecycleCore,
  actorId: string,
  opts?: {
    readonly nowMs?: number;
    readonly closeTimeoutMs?: number;
    readonly turnId?: string;
    readonly leaseEpoch?: number | null;
  },
): Promise<boolean> {
  clearEmittedCompactHints(actorId);
  const entry = core.workers.get(actorId);
  if (!entry) {
    clearActorLeaseTracking(core, actorId);
    return false;
  }
  if (entry.state === 'closed') return false;
  if (isStaleTurnGuard(core, actorId, entry, opts)) return false;

  const capturedEnvelopeId = entry.sessionHandle?.processEnvelope?.id ?? entry.sessionHandle?.envelopeId ?? undefined;
  if (capturedEnvelopeId) core.closingEnvelopeIds.set(actorId, capturedEnvelopeId);
  const evictedHandle = await evictSessionForActor(core, actorId, {
    preserveSessionId: false,
    nowMs: opts?.nowMs,
    closeTimeoutMs: opts?.closeTimeoutMs,
    turnId: opts?.turnId,
    leaseEpoch: opts?.leaseEpoch,
  });
  try {
    if (core.teardownProcessEnvelope) {
      await Promise.resolve(core.teardownProcessEnvelope(actorId, null)).catch(() => {});
    }
  } finally {
    if (capturedEnvelopeId && core.closingEnvelopeIds.get(actorId) === capturedEnvelopeId) {
      core.closingEnvelopeIds.delete(actorId);
    }
  }

  const dropEntryIfQuiescent = () => {
    if (
      core.workers.get(actorId) === entry &&
      entry.state !== 'closed' &&
      !entry.activeTurn &&
      !entry.spontaneousTurnActive &&
      !entry.sessionHandle &&
      entry.pendingClosePromise === null &&
      (core.closingActorCounts.get(actorId) ?? 0) === 0
    ) {
      clearActiveTurn(entry);
      entry.backgroundTasks.clear();
      entry.lastDescendantPids = [];
      core.workers.delete(actorId);
      clearActorLeaseTracking(core, actorId);
    }
  };

  if (
    core.workers.get(actorId) === entry &&
    (entry.state as MutableWorkerEntry['state']) !== 'closed' &&
    !entry.activeTurn
  ) {
    clearActiveTurn(entry);
    entry.backgroundTasks.clear();
    entry.lastDescendantPids = [];
    clearActorLeaseTracking(core, actorId);
    if (entry.pendingClosePromise) {
      void entry.pendingClosePromise.finally(dropEntryIfQuiescent);
    } else {
      dropEntryIfQuiescent();
    }
  }
  return evictedHandle || true;
}

export async function shutdownWorkersForCore(core: WorkerLifecycleCore): Promise<void> {
  const closes: Array<Promise<unknown>> = [];
  for (const entry of core.workers.values()) {
    const { prev: handle, closePromise } = detachHandle(entry, true);
    closes.push(closeDetachedWorkerProcess(handle, closePromise, core.closeTimeoutMs, {
      actorId: entry.actorId,
      swallowEnvelopeStopError: true,
      handleCloseTracked: true,
    }));
    clearActiveTurn(entry);
    clearActorLeaseTracking(core, entry.actorId);
    if (entry.state !== 'closed') {
      entry.state = 'hibernated';
      entry.hibernatedAt = core.now();
    }
  }
  await Promise.allSettled(closes);
}

export async function closeWorkerExplicitForCore(
  core: WorkerLifecycleCore,
  actorId: string,
  opts: CloseWorkerOptions,
): Promise<CloseWorkerResult> {
  clearEmittedCompactHints(actorId);
  const ts = opts.nowMs ?? core.now();
  const entry = ensureEntry(core, actorId, { nowMs: ts });
  assertWorktreeDestructionAuthorized(entry.state, opts.reason);
  const capturedEnvelopeId = entry.sessionHandle?.processEnvelope?.id ?? entry.sessionHandle?.envelopeId ?? undefined;
  if (capturedEnvelopeId) core.closingEnvelopeIds.set(actorId, capturedEnvelopeId);
  core.closingActorCounts.set(actorId, (core.closingActorCounts.get(actorId) ?? 0) + 1);
  const { prev: handle, closePromise: priorClosePromise } = detachHandle(entry, false);
  clearActorLeaseTracking(core, actorId);
  finalizeClosedWorkerEntry(entry, opts.reason, ts);
  const closePromise = handle ? closeHandleTracked(entry, handle) : priorClosePromise;
  try {
    const processClosed = await closeDetachedWorkerProcess(handle, closePromise, core.closeTimeoutMs, {
      actorId,
      teardownProcessEnvelope: core.teardownProcessEnvelope,
      handleCloseTracked: true,
    });

    let worktreeArchived = false;
    const archiveHandler = opts.archiveAndRemoveWorktree ?? core.archiveAndRemoveWorktree;
    if (core.workers.get(actorId) === entry && archiveHandler && entry.worktreeRoot) {
      await archiveHandler({
        actorId, worktreeRoot: entry.worktreeRoot, worktreeBranch: entry.worktreeBranch, reason: opts.reason, softArchive: true,
      });
      worktreeArchived = true;
    }
    if (core.workers.get(actorId) === entry && !opts.skipOnWorkerClosed && core.onWorkerClosed) {
      await Promise.resolve(core.onWorkerClosed({ actorId, reason: opts.reason })).catch(() => {});
    }
    return { stage: 'stage4_explicit_close', closed: true, reason: opts.reason, processClosed, worktreeArchived, record: snapshotWorkerEntry(entry) };
  } finally {
    if (capturedEnvelopeId && core.closingEnvelopeIds.get(actorId) === capturedEnvelopeId) {
      core.closingEnvelopeIds.delete(actorId);
    }
    const nextCount = (core.closingActorCounts.get(actorId) ?? 1) - 1;
    if (nextCount <= 0) core.closingActorCounts.delete(actorId);
    else core.closingActorCounts.set(actorId, nextCount);
    pruneClosedWorkersForCore(core, ts, {
      excludeActorId: core.maxClosedWorkers > 0 ? actorId : undefined,
    });
  }
}
