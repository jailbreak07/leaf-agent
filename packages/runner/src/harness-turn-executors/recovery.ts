// Unified local execution engine & shared attempt-recovery shell for @leaf/runner:
// - Single direct `@leaf/harness` engine for `native` (including lightweight `HarnessDriver`
//   adapter for injected `AgyCliProcessExecutor`) and `delegate-direct` modes.
// - Shared session-recovery state machine, zero-loss discarded usage accounting, and worker lifecycle settlement.

import { activatesTurnContextOnPrompt, createTurnContextTracker } from '../../../harness/src/index.ts';
import type { HarnessAttemptContextGuard } from '../harness-context-guard.ts';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { deriveKernelAndDbPaths, monitorSilentTools, resolveTrustedPreconfiguredProxySocket } from '../../../execd/src/index.ts';
import {
  AgyStreamJsonDriver, oarUploadImages, classifyFailure, createHarnessSession, isDeterministicConfigRefusal, isManagedNonConfigFailureKind, ModelConfirmationError,
  localAgyHomeIsolation, normalizeToolInput, withAgyProfileArgs, prepareSeededHome, resolveEphemeralHomeRoot, resolvePersistentDelegateHomeRoot,
  resolvePersistentHomePath, subtractUsageSnapshots, UnsupportedOptionError, validContextWindow,
  type ClassifiedFailure, type ControlOutcome, type HarnessCapabilities, type HarnessDriver,
  type HarnessDriverRegistry, type HarnessFailureKind, type HarnessOpenOptions, type HarnessSandboxMode, type HarnessSession,
  type HarnessSessionSpi, type HomeIsolationOptions, type NormalizedToolInput, type QueueInput, type RawRecord, type RawSubscribeOptions,
  type ResolvedPromptInput, type RuntimeEventBody, type RuntimePermissionMode,
} from '../../../harness/src/index.ts';
import {
  allowsLocalAmbientCliEnv, createDeliverablesTurnTracker, ensureRootDeliverablesDirSync, isLocalCliProviderEnvKey,
  parseCanonicalCliDriverName, parseCliPrefixFromModel, readRuntimeStateSnapshotSync,
} from '../../../platform/src/index.ts';
import { INTERNAL_WORKLOG_META } from '../boundary-client.ts';
import {
  resolveCredentialSyncPaths,
  resolveSlotCredentialLockBase,
  snapshotSlotCredentialFiles,
  syncSlotCredentialsToActorHome,
  withSlotCredentialLock,
  writebackSlotCredentialsFromActorHome,
  writebackSlotCredentialsLocked,
  type CredentialFileSnapshot,
} from '../credential-lock.ts';
import { inboxImageUrls, prewarmInboxVideoKeyframes } from '../inbox-attachments.ts';
import { defaultAgyCliExecutor } from '../harness-agy-executor.ts';
import {
  isOneShotNativeActor, isSensitiveHostDaemonEnvKey, isTurnAlreadyActiveFailure, parseRootTokenExpiresAtMs, prepareAgyChildEnv,
} from '../harness-child-env.ts';
import { CTX_POST_END_CUTOFF_REASON } from '../harness-context-guard.ts';
import { executeDelegateMode } from '../harness-delegate-executor.ts';
import {
  createRunnerHarnessRegistry, resolveHeadlessOpenSecurity, resolveNativeHarnessTarget,
  type NativeHarnessTarget, type StructuredTurnFailure, type TurnExecutionOutcome as BaseTurnExecutionOutcome,
} from '../harness-native-registry.ts';
import {
  BoundedRawRecordBuffer,
  DEFAULT_MAX_RETAINED_ENTRIES,
  DEFAULT_RETAINED_BYTES,
} from '../harness-retention.ts';
import {
  AGY_CLI_SPEC, buildAgyCliArgs, completedNativeCompaction, createBoundedEventLog, createBoundedStderrBuffer,
  createBoundedTextBuffer, DEFAULT_TURN_ERROR_MESSAGES_MAX, DEFAULT_TURN_EVENT_LOG_MAX_BYTES,
  DEFAULT_TURN_EVENT_LOG_MAX_ENTRIES, DEFAULT_TURN_STDERR_MAX_BYTES, DEFAULT_TURN_TEXT_MAX_BYTES,
  detectStderrAccountFatalNarrow, formatAgyStreamJsonInput, formatAgyToolInputDetail,
  formatAgyToolOutputDetail, forwardDelegateEventToLive, isResumeSessionNotFoundFailure, isSessionInUseFailure, nonEmpty,
  resolveAgyToolInputSummary, resolveSessionInUseRetryDelayMs, resolveTurnEventLogLimits, resolveTurnStderrMaxBytes,
  resolveTurnTextMaxBytes, waitAbortableMs,
  type AgyCliProcessExecutor, type AgyEffortLevel, type BoundedEventLog, type BoundedStderrBuffer,
  type BoundedTurnTextAccumulator, type DelegateAccountFatalInfo,
  type DelegateExecutionResult, type DelegateUsage, type PersistedTurnStep, type PreDispatchAbortReason,
  type TurnStepCollector, type TurnStepCollectorCheckpoint,
} from '../harness-turn-helpers.ts';
import type { AgyCliTurnParams, DelegateTurnParams } from '../harness-turn-runner.ts';
import { hasExplicitContextTokensInNativeFrame } from '../harness-usage-and-fatal.ts';
import { discoveryProjectRoots, isDiscoveryRequest } from '../discovery.ts';
import { findOwningCoordinatorWorkDir, selectedRootWorkspace } from '../issue-deliverables.ts';
import { applyWorkerEnvHygiene, resolveActorReadOnlyRoots } from '../host-turn-env.ts';
import { removeWorkerTmpDir } from '../host-turn-runtime-env.ts';
import { resolveLocalRuntimeSlotId, type LocalRuntimeConfig } from '../local-runtime-env.ts';
import type { StreamEvent } from '../pi-core/provider.ts';
import { classifySlotFailure } from '../provider-error-classifier.ts';
import { startRunnerCtxProxy, type StartedRunnerCtxProxy } from '../runner-ctx-proxy.ts';
import { readPersistedSessionWatermark } from '../session-watermark.ts';
import {
  detectDeterministicConfigRejection,
  isIntentionalPreemptionInterruptReason,
  isUserStopInterruptReason,
} from '../turn-retry-policy.ts';
import type { PromptTruncationInfo, TurnTimingTracker } from '../turn-telemetry.ts';
import type { ActiveToolKeyTracker, StepBoundaryInterruptController, TurnWatchdogHandle } from '../turn-watchdog.ts';
import { errorMessage, getErrnoCode } from '../runner-primitives.ts';
import { isCumulativeSessionUsage } from '../usage-accounting.ts';
import {
  computePersistentChildEnvFingerprint,
  DEFAULT_DETACHED_CLOSE_TIMEOUT_MS, waitForCloseBounded, type PersistentCliSessionHandle,
  type PersistentWorkerLifecycleManager, type WorkerLifecycleState,
} from '../worker-lifecycle.ts';

export {
  createBoundedEventLog, createBoundedStderrBuffer, createBoundedTextBuffer, createRunnerHarnessRegistry,
  defaultAgyCliExecutor, DEFAULT_TURN_EVENT_LOG_MAX_BYTES, DEFAULT_TURN_EVENT_LOG_MAX_ENTRIES,
  DEFAULT_TURN_STDERR_MAX_BYTES, DEFAULT_TURN_TEXT_MAX_BYTES,
  executeDelegateMode, resolveHeadlessOpenSecurity, resolveNativeHarnessTarget, resolveTurnEventLogLimits,
  resolveTurnStderrMaxBytes, resolveTurnTextMaxBytes,
  type BoundedEventLog, type BoundedStderrBuffer, type BoundedTurnTextAccumulator,
  type NativeHarnessTarget, type StructuredTurnFailure,
};

export interface DiscardedAttemptUsage {
  readonly attemptIndex: number;
  readonly usage: DelegateUsage;
  readonly usageOwnerSessionId?: string | null;
}

export type { PreDispatchAbortReason };
export type PreDispatchVerifier = () =>
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: PreDispatchAbortReason };

export interface TurnExecutionOutcome extends BaseTurnExecutionOutcome {
  nativeCompaction?: ReturnType<typeof completedNativeCompaction>;
  discardedAttemptUsages?: readonly DiscardedAttemptUsage[];
  retainedDelegateSessionKey?: string;
  retainedDelegateRunId?: string;
  preDispatchAbortReason?: PreDispatchAbortReason;
}

export function attachDiscardedAttemptUsagesToError(err: unknown, usages: readonly DiscardedAttemptUsage[]): void {
  if (usages.length === 0 || !err || typeof err !== 'object') return;
  try { (err as { discardedAttemptUsages?: DiscardedAttemptUsage[] }).discardedAttemptUsages = [...usages]; } catch {}
}

export function getDiscardedAttemptUsagesFromError(err: unknown): readonly DiscardedAttemptUsage[] {
  if (!err || typeof err !== 'object') return [];
  const raw = (err as { discardedAttemptUsages?: unknown }).discardedAttemptUsages;
  return Array.isArray(raw) ? (raw as DiscardedAttemptUsage[]) : [];
}

export function recordDiscardedUsageIfBillable(
  discarded: DiscardedAttemptUsage[],
  usage: DelegateUsage | undefined,
  ownerSid: string | null,
): void {
  if (!usage) return;
  if ((usage.costCents ?? 0) > 0 || usage.inputTokens > 0 || usage.outputTokens > 0 || (usage.cacheReadTokens ?? 0) > 0 || (usage.cacheWriteTokens ?? 0) > 0) {
    discarded.push({ attemptIndex: discarded.length + 1, usage: { ...usage }, usageOwnerSessionId: ownerSid });
  }
}

export function sanitizeProxyTurnEnv(
  baseEnv: NodeJS.ProcessEnv,
  proxySocketPath: string | null | undefined,
  stripKernelSocket = Boolean(proxySocketPath),
): NodeJS.ProcessEnv {
  const next: NodeJS.ProcessEnv = { ...baseEnv };
  const effectiveProxySock = proxySocketPath?.trim() || next.LEAF_CTX_PROXY_SOCK?.trim() || null;
  if (effectiveProxySock) next.LEAF_CTX_PROXY_SOCK = effectiveProxySock;
  if (stripKernelSocket || effectiveProxySock) {
    delete next.LEAF_KERNEL_SOCK;
    delete next.LEAF_KERNEL_AUTH_TOKEN;
    delete next.LEAF_ROOT_TOKEN_SECRET;
  }
  return next;
}

export function captureStepCollectorCheckpoint(stepCollector: TurnStepCollector): TurnStepCollectorCheckpoint {
  if (typeof stepCollector.checkpoint === 'function') {
    return stepCollector.checkpoint();
  }
  return { stepCount: stepCollector.getSteps().length };
}

export function getStepCollectorStepsSince(
  stepCollector: TurnStepCollector,
  checkpoint: TurnStepCollectorCheckpoint,
): PersistedTurnStep[] {
  if (typeof stepCollector.getStepsSince === 'function') {
    return stepCollector.getStepsSince(checkpoint);
  }
  return stepCollector.getSteps().slice(Math.max(0, checkpoint.stepCount));
}

export function resetStepCollector(
  stepCollector: TurnStepCollector,
  checkpoint?: TurnStepCollectorCheckpoint,
): void {
  if (checkpoint && checkpoint.stepCount > 0) {
    if (typeof stepCollector.restore === 'function') {
      stepCollector.restore(checkpoint);
    } else {
      stepCollector.getSteps().length = Math.min(stepCollector.getSteps().length, checkpoint.stepCount);
    }
    return;
  }
  if ('reset' in stepCollector && typeof (stepCollector as { reset?: unknown }).reset === 'function') {
    (stepCollector as { reset: () => void }).reset();
  } else {
    stepCollector.getSteps().length = 0;
  }
}

export async function evictAndCloseWarmHandle(
  workerLifecycle: PersistentWorkerLifecycleManager | undefined,
  actorId: string,
  handle: PersistentCliSessionHandle | null,
  opts: { preserveSessionId?: boolean; turnId?: string; leaseEpoch?: number; clearProxyLease?: boolean; closeIfNotEvictedOnly?: boolean },
): Promise<void> {
  if (opts.clearProxyLease && handle) {
    try { handle.updateTurnLeaseProxy?.(null); } catch {}
  }
  const evicted = workerLifecycle
    ? await workerLifecycle.evictSession(actorId, {
        ...(opts.preserveSessionId ? { preserveSessionId: true } : {}),
        turnId: opts.turnId,
        leaseEpoch: opts.leaseEpoch,
      }).catch(() => false)
    : false;
  if (handle && !handle.isExited() && (!opts.closeIfNotEvictedOnly || !evicted)) {
    await waitForCloseBounded(
      Promise.resolve(handle.closeProcess()).catch(() => {}),
      workerLifecycle?.closeTimeoutMs ?? DEFAULT_DETACHED_CLOSE_TIMEOUT_MS,
    );
  }
}

export function resolveEffectiveResumeSessionId(opts: {
  forceFreshSession?: boolean;
  resumeSessionId?: string | null;
  beginInfo?: { resumeSessionId: string | null; recycledReason?: string | null } | null;
}): string | null {
  if (
    opts.forceFreshSession ||
    opts.resumeSessionId === null ||
    opts.beginInfo?.recycledReason === 'incompatible' ||
    opts.beginInfo?.recycledReason === 'fresh_session'
  ) return null;
  return opts.beginInfo ? opts.beginInfo.resumeSessionId : (opts.resumeSessionId ?? null);
}

export async function settleWorkerLifecycleEnd(opts: {
  workerLifecycle: PersistentWorkerLifecycleManager | undefined;
  actorId: string; turnId: string; leaseEpoch?: number;
  capturedSessionId: string | null;
  retainedSessionHandle: PersistentCliSessionHandle | null;
  retainedProcessExited: boolean;
  persistedSessionWatermark?: string | null;
  accountFatal: unknown; aborted: boolean; turnAbortSignal: AbortSignal; timedOut: boolean;
  watchdogTimedOutReason: () => string | null; getInterruptedReason: () => string | undefined;
}): Promise<{
  lifecycleSettled: boolean; lifecycleState?: WorkerLifecycleState; activeBackgroundTasks?: number;
  retainedSessionHandle: PersistentCliSessionHandle | null; retainedProcessExited: boolean;
}> {
  let { retainedSessionHandle, retainedProcessExited } = opts;
  if (!opts.workerLifecycle) return { lifecycleSettled: false, retainedSessionHandle, retainedProcessExited };
  if (opts.accountFatal && retainedSessionHandle && !retainedSessionHandle.isExited()) {
    await retainedSessionHandle.closeProcess();
    retainedSessionHandle = null;
    retainedProcessExited = true;
  }
  const finalizeEnd = async () => {
    const endRes = await opts.workerLifecycle!.onTurnEnd(opts.actorId, {
      turnId: opts.turnId, leaseEpoch: opts.leaseEpoch, sessionId: opts.capturedSessionId,
      sessionHandle: retainedSessionHandle, processExited: retainedProcessExited,
      ...(opts.persistedSessionWatermark !== undefined ? { persistedSessionWatermark: opts.persistedSessionWatermark } : {}),
    });
    return {
      lifecycleSettled: true,
      lifecycleState: endRes.record.state,
      activeBackgroundTasks: endRes.liveness.activeBackgroundTasks,
      retainedSessionHandle,
      retainedProcessExited,
    };
  };
  const isCleanPostEndCutoffAbort =
    typeof opts.turnAbortSignal.reason === 'string' &&
    opts.turnAbortSignal.reason.trim() === CTX_POST_END_CUTOFF_REASON;
  if (
    (opts.aborted || opts.turnAbortSignal.aborted) &&
    !isCleanPostEndCutoffAbort &&
    !opts.watchdogTimedOutReason() &&
    !opts.timedOut
  ) {
    const inter = await opts.workerLifecycle.interruptTurn(opts.actorId, {
      reason: opts.getInterruptedReason() ?? 'turn_abort', abortActiveTurn: () => {},
      turnId: opts.turnId, leaseEpoch: opts.leaseEpoch,
    });
    return retainedSessionHandle
      ? await finalizeEnd()
      : { lifecycleSettled: true, lifecycleState: inter.record.state, activeBackgroundTasks: inter.record.activeBackgroundTasks, retainedSessionHandle, retainedProcessExited };
  }
  return await finalizeEnd();
}

export interface SessionRecoveryLoopOptions<T> {
  readonly env: NodeJS.ProcessEnv; readonly actorId: string; readonly turnId: string; readonly leaseEpoch?: number;
  readonly workerLifecycle?: PersistentWorkerLifecycleManager;
  readonly turnAbortSignal: AbortSignal; readonly watchdogTimedOutReason: () => string | null;
  readonly effectiveResumeSessionId: string | null; readonly initialAttemptPrompt: string;
  readonly allowRecovery: boolean; readonly allowSilentMismatchCheck: boolean;
  readonly runAttempt: (resumeSid: string | null, attemptPrompt: string, allowWarmReuse: boolean) => Promise<T>;
  readonly getRetainedHandle: () => PersistentCliSessionHandle | null;
  readonly clearRetainedHandle: (processExited: boolean) => void;
  readonly getCapturedSessionId: (res: T) => string | null;
  readonly getFailureSignals: (res: T) => {
    readonly exitCode: number | null; readonly aborted: boolean; readonly timedOut: boolean;
    readonly hasAccountFatal: boolean; readonly code?: string; readonly text?: string;
    readonly error?: string; readonly stderr?: string; readonly rawForMatchers?: unknown;
  };
  readonly shouldRetryWarmBusy?: (res: T) => boolean;
  readonly hasSideEffects: (res: T, attempt1StartedAt: number) => boolean;
  readonly onDiscardAttempt: (res: T, ownerSid: string | null) => void;
  readonly onResetAttempt: (clearSessionId: boolean) => void;
  readonly buildFreshPrompt: () => string;
  readonly onSessionId?: (sessionId: string | null) => void;
  readonly onAttemptResult?: (res: T, ownerSid: string | null) => void;
  readonly verifyPreDispatch?: PreDispatchVerifier;
  readonly isPreDispatchAborted?: (res: T) => PreDispatchAbortReason | null | undefined;
}

export interface SessionRecoveryLoopOutcome<T> {
  readonly result: T; readonly capturedSessionId: string | null; readonly usageOwnerSessionId: string | null;
  readonly resumeSessionMismatched: boolean; readonly recoveredToFreshSession: boolean;
  readonly preDispatchAbortReason?: PreDispatchAbortReason;
}

/** Shared attempt-recovery state machine for native and delegate turns (warm-busy -> Stage 1 session_in_use -> Stage 2 fresh recovery). */
export async function runAttemptWithSessionRecovery<T>(opts: SessionRecoveryLoopOptions<T>): Promise<SessionRecoveryLoopOutcome<T>> {
  const attempt1StartedAt = Date.now();
  const execAttempt = async (sid: string | null, prompt: string, allowWarm: boolean): Promise<[T, string | null]> => {
    const r = await opts.runAttempt(sid, prompt, allowWarm);
    const nextSid = opts.getCapturedSessionId(r);
    opts.onAttemptResult?.(r, nextSid);
    return [r, nextSid];
  };
  const makePreDispatchAbortLoopOutcome = (r: T, reason: PreDispatchAbortReason): SessionRecoveryLoopOutcome<T> => ({
    result: r,
    capturedSessionId: null,
    usageOwnerSessionId: null,
    resumeSessionMismatched: false,
    recoveredToFreshSession: false,
    preDispatchAbortReason: reason,
  });
  let [res, curSid] = await execAttempt(opts.effectiveResumeSessionId, opts.initialAttemptPrompt, true);
  const attempt1AbortReason = opts.isPreDispatchAborted?.(res);
  if (attempt1AbortReason) return makePreDispatchAbortLoopOutcome(res, attempt1AbortReason);
  if (!opts.allowRecovery) {
    return { result: res, capturedSessionId: curSid, usageOwnerSessionId: curSid, resumeSessionMismatched: false, recoveredToFreshSession: false };
  }

  const evictPreservingSid = async () => {
    await evictAndCloseWarmHandle(opts.workerLifecycle, opts.actorId, opts.getRetainedHandle(), {
      preserveSessionId: true, turnId: opts.turnId, leaseEpoch: opts.leaseEpoch, closeIfNotEvictedOnly: true,
    });
    opts.clearRetainedHandle(false);
  };
  if (opts.shouldRetryWarmBusy?.(res) && !opts.hasSideEffects(res, attempt1StartedAt)) {
    const preWarmRetry = opts.verifyPreDispatch?.();
    if (preWarmRetry && !preWarmRetry.ok) return makePreDispatchAbortLoopOutcome(res, preWarmRetry.reason);
    await evictPreservingSid();
    const postEvictCheck = opts.verifyPreDispatch?.();
    if (postEvictCheck && !postEvictCheck.ok) return makePreDispatchAbortLoopOutcome(res, postEvictCheck.reason);
    opts.onDiscardAttempt(res, curSid);
    opts.onResetAttempt(false);
    [res, curSid] = await execAttempt(opts.effectiveResumeSessionId, opts.initialAttemptPrompt, false);
    const warmRetryAbortReason = opts.isPreDispatchAborted?.(res);
    if (warmRetryAbortReason) return makePreDispatchAbortLoopOutcome(res, warmRetryAbortReason);
  }

  const canRecoverFrom = (r: T): boolean => {
    if (opts.isPreDispatchAborted?.(r)) return false;
    const s = opts.getFailureSignals(r);
    return Boolean(opts.effectiveResumeSessionId && !opts.turnAbortSignal.aborted && !opts.watchdogTimedOutReason() && !s.aborted && !s.timedOut && !s.hasAccountFatal);
  };
  const matcherInput = (r: T) => {
    const s = opts.getFailureSignals(r);
    return (s.rawForMatchers as Parameters<typeof isSessionInUseFailure>[0]) ?? { exitCode: s.exitCode, code: s.code, text: s.text, error: s.error, stderr: s.stderr };
  };
  const matchesSessionInUse = (r: T) => canRecoverFrom(r) && isSessionInUseFailure(matcherInput(r));

  // On Codex multi-process session lock contention, pause briefly and retry the SAME sessionId once.
  if (matchesSessionInUse(res) && !opts.hasSideEffects(res, attempt1StartedAt)) {
    const preInUseCheck = opts.verifyPreDispatch?.();
    if (preInUseCheck && !preInUseCheck.ok) return makePreDispatchAbortLoopOutcome(res, preInUseCheck.reason);
    await evictPreservingSid();
    await waitAbortableMs(resolveSessionInUseRetryDelayMs(opts.env), opts.turnAbortSignal);
    const postWaitCheck = opts.verifyPreDispatch?.();
    if (postWaitCheck && !postWaitCheck.ok) return makePreDispatchAbortLoopOutcome(res, postWaitCheck.reason);
    if (!opts.turnAbortSignal.aborted && !opts.watchdogTimedOutReason()) {
      opts.onDiscardAttempt(res, curSid);
      opts.onResetAttempt(false);
      [res, curSid] = await execAttempt(opts.effectiveResumeSessionId, opts.initialAttemptPrompt, false);
      const inUseAbortReason = opts.isPreDispatchAborted?.(res);
      if (inUseAbortReason) return makePreDispatchAbortLoopOutcome(res, inUseAbortReason);
    }
  }

  const canRecoverResume = canRecoverFrom(res);
  const sessionInUseFallbackFresh = matchesSessionInUse(res) && opts.env.LEAF_SESSION_IN_USE_FALLBACK_FRESH?.trim() !== '0';
  const resumeNotFound = canRecoverResume && isResumeSessionNotFoundFailure(matcherInput(res));
  // A post-compaction resume also carries the system block. The requested SID determines continuity.
  const silentResumeMismatch = Boolean(
    canRecoverResume && opts.allowSilentMismatchCheck && !resumeNotFound && !sessionInUseFallbackFresh &&
    curSid && curSid !== opts.effectiveResumeSessionId,
  );

  let capturedSessionId = curSid;
  let usageOwnerSessionId = curSid;
  let resumeSessionMismatched = false;
  let recoveredToFreshSession = false;

  if (resumeNotFound || sessionInUseFallbackFresh || silentResumeMismatch) {
    const preFreshCheck = opts.verifyPreDispatch?.();
    if (preFreshCheck && !preFreshCheck.ok) return makePreDispatchAbortLoopOutcome(res, preFreshCheck.reason);
    const attemptHasSideEffects = opts.hasSideEffects(res, attempt1StartedAt);
    await evictAndCloseWarmHandle(opts.workerLifecycle, opts.actorId, opts.getRetainedHandle(), { turnId: opts.turnId, leaseEpoch: opts.leaseEpoch });
    opts.clearRetainedHandle(true);
    const originalOwnerSid = curSid;
    capturedSessionId = null;
    if (!attemptHasSideEffects) {
      const postEvictFreshCheck = opts.verifyPreDispatch?.();
      if (postEvictFreshCheck && !postEvictFreshCheck.ok) return makePreDispatchAbortLoopOutcome(res, postEvictFreshCheck.reason);
      opts.onDiscardAttempt(res, originalOwnerSid);
      opts.clearRetainedHandle(false);
      opts.onResetAttempt(true);
      opts.onSessionId?.(null);
      [res, capturedSessionId] = await execAttempt(null, opts.buildFreshPrompt(), false);
      const freshAbortReason = opts.isPreDispatchAborted?.(res);
      if (freshAbortReason) return makePreDispatchAbortLoopOutcome(res, freshAbortReason);
      recoveredToFreshSession = true;
      usageOwnerSessionId = capturedSessionId;
      if (!capturedSessionId) resumeSessionMismatched = true;
    } else {
      usageOwnerSessionId = originalOwnerSid;
      resumeSessionMismatched = true;
    }
  }
  return { result: res, capturedSessionId, usageOwnerSessionId, resumeSessionMismatched, recoveredToFreshSession };
}

