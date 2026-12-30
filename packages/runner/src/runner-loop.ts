// Independent OS child-process leaf-runner wired directly to real @leaf/kernel:
//   - ReadOnlyLocalStore (node:sqlite readOnly:true + local traces/ zstd CAS) -> 0 read IPC.
//   - BoundaryClient over Unix Domain Socket NDJSON -> turn lock, budget.reserve/release, atomic boundary.commit.
//   - pi-core invariant engines: freeze, calls, seal, embed, provider.

import { isMainModuleUrl, RELEASE_CANARY_ACTOR_ID } from '../../platform/src/index.ts';
import { BoundaryClient, LiveEventPublisher, resolveLiveTurnIssueId } from './boundary-client.ts';
import { discoveryDeadline } from './discovery.ts';
import type { TurnFailureSettlementTracker } from './harness-turn-types.ts';
import { resolveActorModel } from './prompt-builder.ts';
import type { TurnProgress, TurnSimulation } from './provider-turn.ts';
import { emitReleaseTurnOutcomeBestEffort } from './release-turn-outcome.ts';
import {
  checkPreAcquireAdmission,
  classifyRuntimePreAcquireGate,
  mapAcquireLockRejection,
  repairOpenBatchIfNeeded,
  resolveAcquireTurnOptions,
  resolveClaimedInboxBatch,
} from './runner-loop/admission.ts';
import {
  dispatchTurnExecution,
  formatTurnFailureReason,
  settleTurnExecutionFailure,
} from './runner-loop/execution.ts';
import {
  getSharedClientPendingReleaseCount,
  releaseAcquiredTurn,
  scheduleSharedClientTurnReleaseRetry,
} from './runner-loop/release.ts';
import { executeStandaloneRunnerCli } from './runner-loop/standalone-cli.ts';
import type { ChatStop, RunnerLoopConfig, RunnerToolExecutor, TurnOutcomeRef, TurnSummary } from './runner-loop/types.ts';
import { ReadOnlyLocalStore } from './store-ro.ts';
import { startTurnHeartbeat } from './turn-heartbeat.ts';
import { isTurnReleaseConfirmed } from './turn-release-reconciler.ts';
import { priorRetryFromKernelAcquire } from './turn-retry-policy.ts';
import { resolveEffectiveTurnIssueId } from './turn-telemetry.ts';

export {
  canAutoReplayExecdDisconnect,
  DEFAULT_EXECD_RECONNECT_BACKOFF_MS,
  ExecdDisconnectedError,
  isExecdDisconnectError,
  isExecdDisconnectMessage,
  isExecdDisconnectToolOutcome,
  isNotDispatchedExecdError,
  isNotDispatchedExecdOutcome,
} from './execd-disconnect.ts';
export {
  classifyRuntimePreAcquireGate,
  formatTurnFailureReason,
  getSharedClientPendingReleaseCount,
  isTurnReleaseConfirmed,
  resolveActorModel,
  scheduleSharedClientTurnReleaseRetry,
};
export type { RunnerLoopConfig, RunnerToolExecutor, TurnSummary };

export async function runTurnLoop(config: RunnerLoopConfig, simulate?: TurnSimulation): Promise<TurnSummary> {
  const env = config.env ?? process.env;
  const isHandshake = config.actorId === RELEASE_CANARY_ACTOR_ID;
  const turnWallStartedAt = Date.now();
  const turnId = config.turnId?.trim() || `turn:${config.sessionId}:${Date.now()}`;
  const reserveCents = config.reserveCents ?? 25;

  const ownsStore = config.existingStore === undefined;
  const ownsClient = config.existingClient === undefined;
  const store = config.existingStore ?? new ReadOnlyLocalStore({ dbPath: config.dbPath, tracesDir: config.tracesDir });
  const client = config.existingClient ?? new BoundaryClient(config.socketPath, { env });

  const readTraceBodies: Record<string, { text: string; expired: boolean }> = {};
  const drainedInboxSeqs: number[] = [];

  let sealedCalls = 0;
  const progress: TurnProgress = {
    interrupted: false, stepsCompleted: 0, committedSeq: config.initialBatchSeq ?? 0,
    totalToolCallsCount: 0, apiStreamEventsCount: 0, failurePhase: 'turn',
  };
  let resolvedActorKind = 'worker';
  const outcomeRef: TurnOutcomeRef = { lastStatus: 'failed', lastFailureReason: undefined };
  let turnAcquired = false, liveTurnStarted = false;
  let stopHeartbeat: (() => void) | undefined;
  let activeLeaseEpoch: number | undefined;
  const failureSettlement: TurnFailureSettlementTracker = {
    unconfirmed: false,
    outcome: 'failed',
  };
  const pendingEpochInterrupts = new Map<number, { reason: string; mode?: string; stop?: ChatStop }>();
  let stopped: ChatStop | undefined;
  const getStoppedApiHistory = () => {
    if (stopped?.issueId === undefined) return;
    const history = progress.buildStopHistory?.(stopped.seqs);
    if (history?.messages.length) {
      return { expectedContextGeneration: history.expectedContextGeneration, messages: history.messages };
    }
  };
  let unsubscribeNotify: (() => void) | undefined;
  const live = new LiveEventPublisher(client, config.actorId, turnId);
  let zeroCliTouchIdleExit = false;
  let enteredTurnExecution = false;

  const turnAbort = new AbortController();
  let discoveryTimer: NodeJS.Timeout | undefined;
  let stepBoundaryInterruptHandler: ((reason: string) => void) | null = null;
  let pendingStepBoundaryInterruptReason: string | null = null;
  const registerStepBoundaryInterrupt = (fn: (reason: string) => void) => {
    stepBoundaryInterruptHandler = fn;
    if (pendingStepBoundaryInterruptReason) {
      const r = pendingStepBoundaryInterruptReason;
      pendingStepBoundaryInterruptReason = null;
      fn(r);
    }
  };
  const onExternalAbort = () => {
    progress.interrupted = true;
    progress.interruptReason = typeof config.externalSignal?.reason === 'string' ? config.externalSignal.reason : 'turn_cancelled';
    if (!turnAbort.signal.aborted) turnAbort.abort(progress.interruptReason);
  };
  if (config.externalSignal?.aborted) onExternalAbort();
  else config.externalSignal?.addEventListener('abort', onExternalAbort, { once: true });

  const emitApiReleaseTurnOutcome = async (
    outcomeClass: Parameters<typeof emitReleaseTurnOutcomeBestEffort>[1]['outcomeClass'],
    failureKind?: string | null,
    replyExcerpt?: string | null,
  ): Promise<void> => {
    await emitReleaseTurnOutcomeBestEffort(client, {
      turnId, actorId: config.actorId, actorKind: resolvedActorKind, isHandshake,
      stepsCompleted: progress.stepsCompleted, toolCallsCount: progress.totalToolCallsCount, streamEventsCount: progress.apiStreamEventsCount,
      startedAt: turnWallStartedAt, env,
      outcomeClass,
      failureKind: failureKind ?? null,
      replyExcerpt: replyExcerpt ?? null,
      settledAt: Date.now(),
    });
  };

  const makeSummary = (status: TurnSummary['status'], extra: Partial<TurnSummary> = {}): TurnSummary => {
    outcomeRef.lastStatus = status;
    return {
      status, actorId: config.actorId, sessionId: config.sessionId, turnId, stepsCompleted: progress.stepsCompleted, drainedInboxSeqs,
      readTraceBodies, sealedCalls, storeStats: store.stats(), ipcSent: Object.fromEntries(client.sent), committedSeq: progress.committedSeq, ...extra,
    };
  };

  // Scoped stops are settled in the Kernel before notification. Report only
  // its exact selection, even if a late boundary was rejected as no longer owned.
  const withStop = (summary: TurnSummary): TurnSummary => {
    if (!stopped) return summary;
    outcomeRef.lastStatus = 'interrupted';
    if (stopped.issueId !== undefined) {
      // Flush pending tokens under the original scope before tagging the terminal event.
      live.flush();
      live.setIssueId(stopped.issueId);
      if (stopped.issueId !== null) live.setMainInputSeq(undefined);
    }
    return {
      ...summary, status: 'interrupted', reason: stopped.reason, drainedInboxSeqs: stopped.seqs,
      retryAfterMs: undefined, retryAttempt: undefined,
    };
  };
  try {
    if (turnAbort.signal.aborted) {
      return makeSummary('interrupted', { reason: progress.interruptReason ?? 'interrupted' });
    }
    if (ownsClient || !client.isConnected()) await client.connect();

    const applyInterrupt = (reason: string, mode?: string, stop?: ChatStop) => {
      if (stopped) return;
      stopped = stop;
      // A heartbeat on an already settled attempt would drop its lease before release.
      if (stop) stopHeartbeat?.();
      if (mode === 'step_boundary') {
        if (stepBoundaryInterruptHandler) stepBoundaryInterruptHandler(reason);
        else pendingStepBoundaryInterruptReason = reason;
        return;
      }
      progress.interrupted = true;
      progress.interruptReason = reason;
      if (!turnAbort.signal.aborted) turnAbort.abort(progress.interruptReason);
    };

    unsubscribeNotify = client.onNotify((notify) => {
      if (notify.event !== 'interrupt') return;
      const p = notify.payload as
        | { actorId?: string; turnId?: string; leaseEpoch?: number; reason?: string; mode?: string; cancelledInboxSeqs?: number[]; issueId?: string | null }
        | undefined;
      const notifyActorId = p?.actorId ?? (typeof notify.actorId === 'string' ? notify.actorId : undefined);
      if (notifyActorId && notifyActorId !== config.actorId) return;
      const notifyTurnId = p?.turnId ?? (typeof notify.turnId === 'string' ? notify.turnId : undefined);
      if (notifyTurnId && notifyTurnId !== turnId) return;
      const notifyLeaseEpoch =
        typeof p?.leaseEpoch === 'number' && Number.isFinite(p.leaseEpoch)
          ? p.leaseEpoch
          : typeof notify.leaseEpoch === 'number' && Number.isFinite(notify.leaseEpoch)
            ? notify.leaseEpoch
            : undefined;
      // Scoped stops carry the Kernel settlement reason at the top level.
      const reason = p?.cancelledInboxSeqs ? notify.reason ?? 'owner_stop' : p?.reason ?? notify.reason ?? 'interrupted';
      const mode = p?.mode ?? notify.mode;
      const stop = p?.cancelledInboxSeqs ? { reason, seqs: p.cancelledInboxSeqs, issueId: p.issueId } : undefined;
      if (notifyLeaseEpoch !== undefined) {
        if (activeLeaseEpoch === undefined) {
          const prev = pendingEpochInterrupts.get(notifyLeaseEpoch);
          // Immediate interrupts dominate step_boundary interrupts for the same leaseEpoch.
          if (!prev || (prev.mode === 'step_boundary' && mode !== 'step_boundary')) {
            pendingEpochInterrupts.set(notifyLeaseEpoch, { reason, mode, stop });
          }
          return;
        }
        if (notifyLeaseEpoch !== activeLeaseEpoch) return;
      }
      applyInterrupt(reason, mode, stop);
    });

    const rawExplicitInboxSeqs =
      config.inboxSeqs !== undefined
        ? config.inboxSeqs
        : config.resolveAcquireInboxSeqs?.(config.actorId, Date.now());
    const explicitAcquireInboxSeqs =
      rawExplicitInboxSeqs !== undefined
        ? [...new Set(rawExplicitInboxSeqs.filter((seq) => Number.isSafeInteger(seq) && seq > 0))].sort((a, b) => a - b)
        : undefined;
    if (explicitAcquireInboxSeqs !== undefined && explicitAcquireInboxSeqs.length === 0) {
      return makeSummary('idle', { reason: 'inbox_empty' });
    }

    const preAcquireBlock = await checkPreAcquireAdmission({
      config, store, env, turnId, explicitAcquireInboxSeqs, makeSummary,
    });
    if (preAcquireBlock) return preAcquireBlock;

    // 1. Single-actor single-active-turn mutex with monotonic leaseEpoch & durable TurnAttempt claim
    if (turnAbort.signal.aborted) {
      return makeSummary('interrupted', { reason: progress.interruptReason ?? 'interrupted' });
    }
    const acquireOpts = resolveAcquireTurnOptions(config, env, explicitAcquireInboxSeqs);
    progress.failurePhase = 'acquire';
    const lock = await client.acquireTurn(config.actorId, turnId, acquireOpts);
    progress.failurePhase = 'turn';
    if (!lock.ok) {
      const rej = mapAcquireLockRejection(lock, config.actorId);
      return makeSummary(rej.status, rej.extra);
    }
    turnAcquired = true;
    activeLeaseEpoch = typeof lock.leaseEpoch === 'number' ? lock.leaseEpoch : undefined;
    if (activeLeaseEpoch !== undefined) {
      stopHeartbeat = startTurnHeartbeat(client, lock, applyInterrupt);
    }
    if (pendingEpochInterrupts.size > 0) {
      const matched =
        activeLeaseEpoch !== undefined
          ? pendingEpochInterrupts.get(activeLeaseEpoch)
          : pendingEpochInterrupts.values().next().value;
      pendingEpochInterrupts.clear();
      if (matched) {
        applyInterrupt(matched.reason, matched.mode, matched.stop);
      }
    }

    // 2. Local read-only bootstrap: actor + inbox + view (0 cross-process read IPC)
    const actor = store.actors.get(config.actorId);
    if (!actor) return makeSummary('failed', { reason: `actor_not_found: ${config.actorId}` });
    resolvedActorKind = actor.kind;
    if (actor.status === 'killed' || actor.status === 'closed') {
      if (config.workerLifecycle?.get(config.actorId) &&
          !(actor.status === 'closed' && store.actors.isIdleArchive(actor.id))) {
        await config.workerLifecycle
          .closeWorker(config.actorId, { reason: actor.status === 'killed' ? 'actor_cancelled' : 'actor_closed' })
          .catch(() => {});
      }
      return makeSummary('interrupted', { reason: `actor_${actor.status}` });
    }

    config.workerLifecycle?.reconcileAcquiredWorker(config.actorId, actor.status);

    if (actor.detachedWorkspaceJson && lock.claimedInboxSeqs?.length !== 0) {
      if (activeLeaseEpoch === undefined) return makeSummary('interrupted', { reason: 'missing_lease_epoch' });
      // A process with the old cwd cannot be reused even at the same pathname.
      await config.workerLifecycle?.evictSession(actor.id, { preserveSessionId: true });
      const { restoreWorkerWorktree } = await import('./resumable-worktree.ts');
      const reason = await restoreWorkerWorktree({
        db: store.db, client, actorId: actor.id, turnId, leaseEpoch: activeLeaseEpoch,
        workspaceJson: actor.detachedWorkspaceJson, override: config.worktreePath, env,
      });
      if (reason) return makeSummary('interrupted', { reason });
    }

    // 3. Reentrant idempotent repair of any half-written tool batch from a prior crashed turn
    const repairResult = await repairOpenBatchIfNeeded(
      store, client, config.actorId, turnId, config.sessionId, activeLeaseEpoch,
    );
    if (repairResult.status === 'conflict') {
      return makeSummary('interrupted', { reason: repairResult.reason });
    }
    sealedCalls = repairResult.sealedCalls;

    // 4. Read exact Kernel-claimed inbox batch locally (zero IPC, nothing drained until atomic commit!)
    const inboxBatch = resolveClaimedInboxBatch({ config, store, lock, explicitAcquireInboxSeqs });
    if (!inboxBatch.ok) {
      zeroCliTouchIdleExit = true;
      return makeSummary('idle', { reason: inboxBatch.idleReason });
    }
    const peekedInbox = inboxBatch.peekedInbox;
    const deadline = discoveryDeadline(peekedInbox);
    if (deadline !== null && deadline > Date.now()) {
      discoveryTimer = setTimeout(() => applyInterrupt('discovery_deadline'), deadline - Date.now());
    }
    const kernelPriorRetry =
      lock.priorRetry !== undefined ? priorRetryFromKernelAcquire(lock.priorRetry) : undefined;
    const kernelAttemptNum =
      typeof lock.attemptNum === 'number' && Number.isFinite(lock.attemptNum) && lock.attemptNum >= 1
        ? Math.floor(lock.attemptNum)
        : undefined;
    // Kernel-frozen `lock.maxAttempts` is the SINGLE authority after acquire across
    // API Runner, Harness Runner, and crash recovery.
    const kernelMaxAttempts =
      typeof lock.maxAttempts === 'number' && Number.isFinite(lock.maxAttempts) && lock.maxAttempts >= 1
        ? Math.floor(lock.maxAttempts)
        : config.retryMaxAttempts;
    const kernelSeqPriorAttempts =
      lock.seqPriorAttempts && typeof lock.seqPriorAttempts === 'object'
        ? lock.seqPriorAttempts
        : undefined;
    const turnIssueId = resolveEffectiveTurnIssueId({ actor, peekedInbox });
    live.setIssueId(resolveLiveTurnIssueId({ actor, peekedInbox }));
    liveTurnStarted = true;

    const turnSummary = await dispatchTurnExecution({
      config, actor, peekedInbox, store, client, turnId, reserveCents, sealedCalls, readTraceBodies,
      activeLeaseEpoch, kernelAttemptNum, kernelSeqPriorAttempts, kernelPriorRetry, kernelMaxAttempts,
      failureSettlement, turnAbort, progress, live, registerStepBoundaryInterrupt, env,
      explicitAcquireInboxSeqs, turnIssueId, turnWallStartedAt, drainedInboxSeqs, isHandshake,
      makeSummary, emitApiReleaseTurnOutcome, simulate,
      onEnterExecution: () => { enteredTurnExecution = true; },
      outcomeRef,
    });
    return withStop(turnSummary);
  } catch (error) {
    const failureSummary = await settleTurnExecutionFailure({
      error, progress, turnAbort, turnAcquired, isHandshake, stopped,
      failureSettlement, outcomeRef, emitApiReleaseTurnOutcome, makeSummary,
    });
    return withStop(failureSummary);
  } finally {
    clearTimeout(discoveryTimer);
    stopHeartbeat?.();
    progress.apiStepInterrupt?.dispose();
    if (unsubscribeNotify) unsubscribeNotify();
    if (liveTurnStarted) {
      live.emit({ kind: 'status', text: outcomeRef.lastStatus, ...(outcomeRef.lastFailureReason ? { meta: { reason: outcomeRef.lastFailureReason } } : {}) });
    }
    config.externalSignal?.removeEventListener('abort', onExternalAbort);
    live.close();
    if (turnAcquired) {
      await releaseAcquiredTurn({
        config, store, client, ownsClient, turnId, activeLeaseEpoch, failureSettlement,
        stoppedApiHistory: getStoppedApiHistory(),
        zeroCliTouchIdleExit, enteredTurnExecution, sealedCalls,
      });
    }
    if (ownsClient) await client.close();
    if (ownsStore) store.close();
  }
}

export async function runStandaloneRunnerCli(run = runTurnLoop): Promise<never> {
  return executeStandaloneRunnerCli(run);
}

if (isMainModuleUrl(import.meta.url)) {
  void runStandaloneRunnerCli().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
