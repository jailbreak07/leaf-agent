import { canonicalizeDirectoryPath } from '../harness-child-env.ts';
import {
  evaluateWorkerLiveness,
  type ProcessEnvelopeProbeResult,
  type WorkerLivenessEvaluation,
} from '../worker-lifecycle-helpers.ts';
import {
  clearActiveTurn,
  evaluateHandleCompatibility,
  isEntryCompatibleForSession,
  normOptStr,
  recomputeWorkerIdleState,
  snapshotWorkerEntry,
  type BeginTurnOptions,
  type BeginTurnResult,
  type EndTurnOptions,
  type EndTurnResult,
  type InterruptTurnOptions,
  type InterruptTurnResult,
} from '../worker-lifecycle-state.ts';
import { enforceWorkerSlotWarmCaps, hibernateWorkerIfEligible } from './hibernation.ts';
import {
  attachHandle,
  closeHandleTracked,
  detachHandle,
  ensureEntry,
  getIdleHibernationMsForEntry,
  getMaxWarmSessionsForEntry,
  isClosed,
  isExistingDirectory,
  isHibernated,
  isStaleTurnGuard,
  resolveEntryCliFamily,
  resolveEntrySlotId,
  type WorkerLifecycleCore,
} from './session-handles.ts';

export function beginWorkerTurn(
  core: WorkerLifecycleCore,
  actorId: string,
  opts: BeginTurnOptions,
): BeginTurnResult {
  const ts = opts.nowMs ?? core.now();
  const entry = ensureEntry(core, actorId, { nowMs: ts });
  if (entry.state === 'closed') {
    throw new Error(`Cannot begin turn for closed worker "${actorId}" (reason=${entry.closeReason})`);
  }
  const resumedFromHibernation = entry.state === 'hibernated';
  let effectiveWorktreeRoot = normOptStr(opts.worktreeRoot) ?? entry.worktreeRoot;
  let effectiveWorktreeBranch =
    opts.worktreeBranch !== undefined ? normOptStr(opts.worktreeBranch) : entry.worktreeBranch;
  let worktreeRebound = false;

  const fallbackWorkDir = normOptStr(opts.fallbackWorkDir);
  const shouldCheckMissingWorktree = Boolean(
    effectiveWorktreeRoot &&
      (opts.verifyWorktreeExists === true || fallbackWorkDir !== null || core.resolveMissingWorktree),
  );
  if (shouldCheckMissingWorktree && effectiveWorktreeRoot && !isExistingDirectory(effectiveWorktreeRoot)) {
    const resolved = core.resolveMissingWorktree?.({
      actorId,
      missingWorktreeRoot: effectiveWorktreeRoot,
      worktreeBranch: effectiveWorktreeBranch,
      fallbackWorkDir,
    });
    if (resolved?.worktreeRoot) {
      const canonResolved = canonicalizeDirectoryPath(resolved.worktreeRoot);
      effectiveWorktreeRoot = canonResolved;
      effectiveWorktreeBranch =
        resolved.worktreeBranch !== undefined ? normOptStr(resolved.worktreeBranch) : null;
      worktreeRebound = true;
    } else if (fallbackWorkDir && isExistingDirectory(fallbackWorkDir)) {
      effectiveWorktreeRoot = canonicalizeDirectoryPath(fallbackWorkDir);
      effectiveWorktreeBranch = null;
      worktreeRebound = true;
    }
  }

  const effectiveOpts: BeginTurnOptions = {
    ...opts,
    ...(effectiveWorktreeRoot !== null ? { worktreeRoot: effectiveWorktreeRoot } : {}),
    ...(effectiveWorktreeBranch !== null ? { worktreeBranch: effectiveWorktreeBranch } : {}),
  };

  const liveHandle = entry.sessionHandle && !entry.sessionHandle.isExited() ? entry.sessionHandle : null;
  if (liveHandle?.externalSessionId && !entry.sessionId) {
    entry.sessionId = normOptStr(liveHandle.externalSessionId);
  }
  let compat = liveHandle
    ? evaluateHandleCompatibility(
        liveHandle,
        entry.sessionId,
        effectiveOpts,
        ts,
        core.rootTokenRefreshMarginMs,
        entry.persistedSessionWatermark,
      )
    : 'incompatible';
  const slotInvalidated = core.pendingSlotHibernations.delete(entry);
  if (liveHandle && compat === 'compatible') {
    if (slotInvalidated || worktreeRebound || (opts.verifyWorktreeExists === true && !isExistingDirectory(liveHandle.worktreeRoot))) {
      compat = 'rescope_preserve_session';
    }
  }
  const reqSid = normOptStr(effectiveOpts.resumeSessionId);
  const entrySid = normOptStr(entry.sessionId);
  const isAuthoritativeSessionSwitch = Boolean(
    effectiveOpts.forceFreshSession !== true &&
    reqSid !== null &&
    reqSid !== entrySid,
  );
  const isCompatible = Boolean(liveHandle && compat === 'compatible');
  const entrySessionCompatible = isAuthoritativeSessionSwitch || isEntryCompatibleForSession(entry, effectiveOpts);
  let detachedClosePromise: Promise<void> | null = entry.pendingClosePromise;
  let clearedForIncompatibility = false;
  if (!isCompatible) {
    detachedClosePromise = detachHandle(entry, true).closePromise;
    if (compat === 'session_switched' || (!liveHandle && isAuthoritativeSessionSwitch)) {
      entry.sessionId = reqSid;
    } else if (
      (compat !== 'root_token_refresh' &&
        compat !== 'rescope_preserve_session' &&
        compat !== 'session_watermark_stale' &&
        liveHandle) ||
      !entrySessionCompatible
    ) {
      entry.sessionId = null;
      clearedForIncompatibility = true;
    }
  }
  if (opts.forceFreshSession === true || opts.resumeSessionId === null) {
    entry.sessionId = null;
    clearedForIncompatibility = true;
  }
  if (effectiveWorktreeRoot !== null) entry.worktreeRoot = effectiveWorktreeRoot;
  if (worktreeRebound || opts.worktreeBranch !== undefined) entry.worktreeBranch = effectiveWorktreeBranch;
  if (opts.driverId !== undefined) entry.driverId = opts.driverId;
  if (opts.continuationKey !== undefined) entry.continuationKey = opts.continuationKey;
  if (opts.runtimeId !== undefined) entry.runtimeId = opts.runtimeId;
  if (opts.model !== undefined) entry.model = normOptStr(opts.model);
  if (opts.compactBoundary !== undefined) entry.compactBoundary = normOptStr(opts.compactBoundary);
  if (typeof opts.compactSeq === 'number' && Number.isFinite(opts.compactSeq)) {
    entry.compactSeq = Math.floor(opts.compactSeq);
  } else if (opts.compactSeq === null) {
    entry.compactSeq = null;
  }
  const normalizedResumeSid = normOptStr(opts.resumeSessionId);
  if (!clearedForIncompatibility && normalizedResumeSid && !entry.sessionId) {
    entry.sessionId = normalizedResumeSid;
  }

  entry.turnSeq += 1;
  entry.activeTurn = true;
  entry.spontaneousTurnActive = false;
  entry.activeTurnId = opts.turnId;
  core.lastTurnIdByActor.set(actorId, opts.turnId);
  const normalizedEpoch =
    typeof opts.leaseEpoch === 'number' && Number.isFinite(opts.leaseEpoch) ? Math.floor(opts.leaseEpoch) : null;
  core.activeLeaseEpochByActor.set(actorId, normalizedEpoch);
  if (normalizedEpoch !== null) core.lastLeaseEpochByActor.set(actorId, normalizedEpoch);
  else core.lastLeaseEpochByActor.delete(actorId);
  entry.state = 'active_turn';
  entry.lastTurnStartedAt = ts;
  entry.idleSinceAt = null;
  entry.updatedAt = ts;

  const effectiveResumeSessionId = clearedForIncompatibility
    ? null
    : (normOptStr(entry.sessionId) ?? normalizedResumeSid ?? null);
  const resumedContextSession = isCompatible || Boolean(effectiveResumeSessionId);

  return {
    record: snapshotWorkerEntry(entry),
    reusedWarmSession: isCompatible,
    reusedLiveProcess: isCompatible,
    resumedContextSession,
    resumedFromHibernation,
    sessionHandle: isCompatible ? liveHandle : null,
    resumeSessionId: effectiveResumeSessionId,
    worktreeRoot: entry.worktreeRoot,
    detachedClosePromise,
    recycledReason: liveHandle ? (compat === 'compatible' ? null : compat) : (worktreeRebound ? 'rescope_preserve_session' : null),
    ...(worktreeRebound ? { worktreeRebound: true } : {}),
  };
}

export async function endWorkerTurn(
  core: WorkerLifecycleCore,
  actorId: string,
  opts: EndTurnOptions & { readonly leaseEpoch?: number | null } = {},
): Promise<EndTurnResult> {
  const ts = opts.nowMs ?? core.now();
  const entry = ensureEntry(core, actorId, { nowMs: ts });
  const entryIdleMs = getIdleHibernationMsForEntry(core, entry);
  if (entry.state === 'closed') {
    const snap = snapshotWorkerEntry(entry);
    return { stage: 'stage1_turn_end', record: snap, liveness: evaluateWorkerLiveness(snap, ts, entryIdleMs), sessionRetained: false, worktreePreserved: true };
  }
  if (isStaleTurnGuard(core, actorId, entry, opts)) {
    if (opts.sessionHandle && opts.sessionHandle !== entry.sessionHandle) {
      closeHandleTracked(entry, opts.sessionHandle);
    }
    const snap = snapshotWorkerEntry(entry);
    return { stage: 'stage1_turn_end', record: snap, liveness: evaluateWorkerLiveness(snap, ts, entryIdleMs), sessionRetained: snap.hasLiveProcess, worktreePreserved: true };
  }
  if (opts.sessionHandle !== undefined) {
    if (opts.processExited) {
      const { prev } = detachHandle(entry, true);
      if (opts.sessionHandle && opts.sessionHandle !== prev) {
        closeHandleTracked(entry, opts.sessionHandle);
      }
    } else {
      attachHandle(core, entry, opts.sessionHandle, opts.afterSeq);
    }
  } else if (opts.processExited || entry.sessionHandle?.isExited()) {
    detachHandle(entry, true);
  }
  if (opts.sessionId) entry.sessionId = opts.sessionId;
  else if (entry.sessionHandle?.externalSessionId) entry.sessionId = entry.sessionHandle.externalSessionId;
  if (opts.persistedSessionWatermark !== undefined && entry.sessionHandle && !entry.sessionHandle.isExited()) {
    entry.persistedSessionWatermark = normOptStr(opts.persistedSessionWatermark);
  }

  clearActiveTurn(entry);
  core.activeLeaseEpochByActor.delete(actorId);
  entry.lastTurnEndedAt = ts;
  entry.updatedAt = ts;
  recomputeWorkerIdleState(entry, ts);

  const turnSeqBeforeProbe = entry.turnSeq;
  const handleBeforeProbe = entry.sessionHandle;
  let probeResult: ProcessEnvelopeProbeResult | null = null;
  const hibernateAfterTurn = handleBeforeProbe && entry.state === 'idle_warm' && core.pendingSlotHibernations.has(entry);
  if (hibernateAfterTurn) {
    await hibernateWorkerIfEligible(core, actorId, ts);
  } else if (core.processEnvelopeProbe) {
    probeResult = await core.processEnvelopeProbe(actorId, handleBeforeProbe?.pid ?? null);
  }
  if (hibernateAfterTurn || probeResult) {
    // Re-check lifecycle invariants after async probe to prevent stale PIDs / idle transitions
    // from corrupting a concurrently started turn, closed worker, hibernated worker, or swapped handle.
    if (
      isClosed(entry) ||
      entry.state === 'hibernated' ||
      entry.activeTurn ||
      entry.spontaneousTurnActive ||
      entry.turnSeq !== turnSeqBeforeProbe ||
      entry.sessionHandle !== handleBeforeProbe ||
      isStaleTurnGuard(core, actorId, entry, opts)
    ) {
      const snap = snapshotWorkerEntry(entry);
      return {
        stage: 'stage1_turn_end',
        record: snap,
        liveness: evaluateWorkerLiveness(snap, ts, getIdleHibernationMsForEntry(core, entry)),
        sessionRetained: snap.hasLiveProcess,
        worktreePreserved: true,
      };
    }
    if (probeResult) entry.lastDescendantPids = [...probeResult.activeDescendantPids];
    recomputeWorkerIdleState(entry, ts);
  }
  if (entry.sessionHandle && !entry.sessionHandle.isExited() && getMaxWarmSessionsForEntry(core, entry) !== null) {
    await enforceWorkerSlotWarmCaps(core, {
      runtimeId: resolveEntrySlotId(entry),
      cliFamily: resolveEntryCliFamily(entry),
      excludeActorId: actorId,
      nowMs: ts,
    });
  }
  const snap = snapshotWorkerEntry(entry);
  const liveness = evaluateWorkerLiveness(snap, ts, getIdleHibernationMsForEntry(core, entry), probeResult);
  return { stage: 'stage1_turn_end', record: snap, liveness, sessionRetained: snap.hasLiveProcess, worktreePreserved: true };
}

export function recordCommittedSessionWatermarkForActor(
  core: WorkerLifecycleCore,
  actorId: string,
  opts: {
    readonly turnId?: string;
    readonly leaseEpoch?: number | null;
    readonly watermark: string | null;
  },
): boolean {
  const entry = core.workers.get(actorId);
  if (!entry || entry.state === 'closed' || entry.activeTurn) return false;
  if (isStaleTurnGuard(core, actorId, entry, opts)) return false;
  if (!entry.sessionHandle || entry.sessionHandle.isExited()) return false;
  entry.persistedSessionWatermark = normOptStr(opts.watermark);
  return true;
}

export function advanceIdleEmptyReleaseWatermarkForActor(
  core: WorkerLifecycleCore,
  actorId: string,
  opts: {
    readonly expectedPreviousWatermark: string;
    readonly nextWatermark: string;
  },
): boolean {
  const entry = core.workers.get(actorId);
  if (!entry || entry.state === 'closed' || entry.activeTurn) return false;
  if (!entry.sessionHandle || entry.sessionHandle.isExited()) return false;
  const expectedPrev = normOptStr(opts.expectedPreviousWatermark);
  const nextWm = normOptStr(opts.nextWatermark);
  if (!expectedPrev || !nextWm) return false;
  const currentWm = normOptStr(entry.persistedSessionWatermark) ?? normOptStr(entry.sessionHandle.persistedSessionWatermark);
  if (currentWm !== expectedPrev) return false;
  entry.persistedSessionWatermark = nextWm;
  return true;
}

export async function interruptWorkerTurn(
  core: WorkerLifecycleCore,
  actorId: string,
  opts: InterruptTurnOptions & { readonly turnId?: string; readonly leaseEpoch?: number | null } = {},
): Promise<InterruptTurnResult> {
  const ts = opts.nowMs ?? core.now();
  const entry = ensureEntry(core, actorId, { nowMs: ts });
  if (entry.state === 'closed' || isStaleTurnGuard(core, actorId, entry, opts)) {
    return {
      stage: 'stage2_turn_interrupt',
      scope: opts.taskId ? 'background_task' : 'active_turn',
      ...(opts.taskId ? { taskId: opts.taskId } : {}),
      aborted: false,
      sessionPreserved: true,
      worktreePreserved: true,
      record: snapshotWorkerEntry(entry),
    };
  }
  if (opts.taskId) {
    const stopped = opts.stopTask
      ? Boolean(await opts.stopTask(opts.taskId))
      : entry.sessionHandle?.stopTask
        ? Boolean(await entry.sessionHandle.stopTask(opts.taskId))
        : entry.backgroundTasks.has(opts.taskId);
    if (isClosed(entry) || isStaleTurnGuard(core, actorId, entry, opts)) {
      return {
        stage: 'stage2_turn_interrupt', scope: 'background_task', taskId: opts.taskId,
        aborted: false, sessionPreserved: true, worktreePreserved: true, record: snapshotWorkerEntry(entry),
      };
    }
    if (stopped) entry.backgroundTasks.delete(opts.taskId);
    entry.updatedAt = ts;
    recomputeWorkerIdleState(entry, ts);
    return {
      stage: 'stage2_turn_interrupt', scope: 'background_task', taskId: opts.taskId,
      aborted: stopped, sessionPreserved: true, worktreePreserved: true, record: snapshotWorkerEntry(entry),
    };
  }
  const turnSeqBeforeAwait = entry.turnSeq;
  let aborted = false;
  if (opts.abortActiveTurn) {
    await opts.abortActiveTurn();
    aborted = true;
  } else if (entry.sessionHandle && !entry.sessionHandle.isExited()) {
    await entry.sessionHandle.abortTurn('stop');
    aborted = true;
  }
  else if (entry.activeTurn) aborted = true;

  // Re-verify turn/lease ownership and worker state after async abort so an expired/superseded
  // turn's interrupt completion cannot clear a newer turn's activeTurn / lease epoch / eviction protection.
  if (
    isClosed(entry) ||
    entry.state === 'hibernated' ||
    isStaleTurnGuard(core, actorId, entry, opts) ||
    entry.turnSeq !== turnSeqBeforeAwait
  ) {
    return {
      stage: 'stage2_turn_interrupt',
      scope: 'active_turn',
      aborted,
      sessionPreserved: true,
      worktreePreserved: true,
      record: snapshotWorkerEntry(entry),
    };
  }

  clearActiveTurn(entry);
  core.activeLeaseEpochByActor.delete(actorId);
  entry.lastTurnEndedAt = ts;
  entry.updatedAt = ts;
  recomputeWorkerIdleState(entry, ts);
  return { stage: 'stage2_turn_interrupt', scope: 'active_turn', aborted, sessionPreserved: true, worktreePreserved: true, record: snapshotWorkerEntry(entry) };
}

export async function evaluateWorkerEntryLiveness(
  core: WorkerLifecycleCore,
  actorId: string,
  nowMs?: number,
): Promise<WorkerLivenessEvaluation | null> {
  const entry = core.workers.get(actorId);
  if (!entry) return null;
  const ts = nowMs ?? core.now();
  const entryIdleMs = getIdleHibernationMsForEntry(core, entry);
  let probeResult: ProcessEnvelopeProbeResult | null = null;
  if (core.processEnvelopeProbe && entry.state !== 'closed' && entry.state !== 'hibernated') {
    const turnSeqBeforeProbe = entry.turnSeq;
    const handleBeforeProbe = entry.sessionHandle;
    probeResult = await core.processEnvelopeProbe(actorId, handleBeforeProbe?.pid ?? null);
    if (
      isClosed(entry) ||
      isHibernated(entry) ||
      entry.turnSeq !== turnSeqBeforeProbe ||
      entry.sessionHandle !== handleBeforeProbe
    ) {
      return evaluateWorkerLiveness(snapshotWorkerEntry(entry), ts, entryIdleMs);
    }
    entry.lastDescendantPids = [...probeResult.activeDescendantPids];
    recomputeWorkerIdleState(entry, ts);
  }
  return evaluateWorkerLiveness(snapshotWorkerEntry(entry), ts, entryIdleMs, probeResult);
}
