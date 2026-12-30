// Unified local execution engine & shared attempt-recovery shell for @leaf/runner:
// - Single direct `@leaf/harness` engine for `native` (including lightweight `HarnessDriver`
//   adapter for injected `AgyCliProcessExecutor`) and `delegate-direct` modes.
// - Shared session-recovery state machine, zero-loss discarded usage accounting, and worker lifecycle settlement.

import { activatesTurnContextOnPrompt, createTurnContextTracker } from '../../harness/src/index.ts';
import type { HarnessAttemptContextGuard } from './harness-context-guard.ts';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { deriveKernelAndDbPaths, monitorSilentTools, resolveTrustedPreconfiguredProxySocket } from '../../execd/src/index.ts';
import {
  AgyStreamJsonDriver, oarUploadImages, classifyFailure, createHarnessSession, isDeterministicConfigRefusal, isManagedNonConfigFailureKind, ModelConfirmationError,
  localAgyHomeIsolation, normalizeToolInput, withAgyProfileArgs, prepareSeededHome, resolveEphemeralHomeRoot, resolvePersistentDelegateHomeRoot,
  resolvePersistentHomePath, subtractUsageSnapshots, UnsupportedOptionError, validContextWindow,
  type ClassifiedFailure, type ControlOutcome, type HarnessCapabilities, type HarnessDriver,
  type HarnessDriverRegistry, type HarnessFailureKind, type HarnessOpenOptions, type HarnessSandboxMode, type HarnessSession,
  type HarnessSessionSpi, type HomeIsolationOptions, type NormalizedToolInput, type QueueInput, type RawRecord, type RawSubscribeOptions,
  type ResolvedPromptInput, type RuntimeEventBody, type RuntimePermissionMode,
} from '../../harness/src/index.ts';
import {
  allowsLocalAmbientCliEnv, createDeliverablesTurnTracker, ensureRootDeliverablesDirSync, isLocalCliProviderEnvKey,
  parseCanonicalCliDriverName, parseCliPrefixFromModel, readRuntimeStateSnapshotSync,
} from '../../platform/src/index.ts';
import { INTERNAL_WORKLOG_META } from './boundary-client.ts';
import {
  resolveCredentialSyncPaths,
  resolveSlotCredentialLockBase,
  snapshotSlotCredentialFiles,
  syncSlotCredentialsToActorHome,
  withSlotCredentialLock,
  writebackSlotCredentialsFromActorHome,
  writebackSlotCredentialsLocked,
  type CredentialFileSnapshot,
} from './credential-lock.ts';
import { inboxImageUrls, prewarmInboxVideoKeyframes } from './inbox-attachments.ts';
import { defaultAgyCliExecutor } from './harness-agy-executor.ts';
import {
  isOneShotNativeActor, isSensitiveHostDaemonEnvKey, isTurnAlreadyActiveFailure, parseRootTokenExpiresAtMs, prepareAgyChildEnv,
} from './harness-child-env.ts';
import { CTX_POST_END_CUTOFF_REASON } from './harness-context-guard.ts';
import { executeDelegateMode } from './harness-delegate-executor.ts';
import {
  createRunnerHarnessRegistry, resolveHeadlessOpenSecurity, resolveNativeHarnessTarget,
  type NativeHarnessTarget, type StructuredTurnFailure, type TurnExecutionOutcome as BaseTurnExecutionOutcome,
} from './harness-native-registry.ts';
import {
  BoundedRawRecordBuffer,
  DEFAULT_MAX_RETAINED_ENTRIES,
  DEFAULT_RETAINED_BYTES,
} from './harness-retention.ts';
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
} from './harness-turn-helpers.ts';
import type { AgyCliTurnParams, DelegateTurnParams } from './harness-turn-runner.ts';
import { hasExplicitContextTokensInNativeFrame } from './harness-usage-and-fatal.ts';
import { discoveryProjectRoots, isDiscoveryRequest } from './discovery.ts';
import { findOwningCoordinatorWorkDir, selectedRootWorkspace } from './issue-deliverables.ts';
import { applyWorkerEnvHygiene, resolveActorReadOnlyRoots } from './host-turn-env.ts';
import { removeWorkerTmpDir } from './host-turn-runtime-env.ts';
import { resolveLocalRuntimeSlotId, type LocalRuntimeConfig } from './local-runtime-env.ts';
import type { StreamEvent } from './pi-core/provider.ts';
import { classifySlotFailure } from './provider-error-classifier.ts';
import { startRunnerCtxProxy, type StartedRunnerCtxProxy } from './runner-ctx-proxy.ts';
import { readPersistedSessionWatermark } from './session-watermark.ts';
import {
  detectDeterministicConfigRejection,
  isIntentionalPreemptionInterruptReason,
  isUserStopInterruptReason,
} from './turn-retry-policy.ts';
import type { PromptTruncationInfo, TurnTimingTracker } from './turn-telemetry.ts';
import type { ActiveToolKeyTracker, StepBoundaryInterruptController, TurnWatchdogHandle } from './turn-watchdog.ts';
import { errorMessage, getErrnoCode } from './runner-primitives.ts';
import { isCumulativeSessionUsage } from './usage-accounting.ts';
import {
  computePersistentChildEnvFingerprint,
  DEFAULT_DETACHED_CLOSE_TIMEOUT_MS, waitForCloseBounded, type PersistentCliSessionHandle,
  type PersistentWorkerLifecycleManager, type WorkerLifecycleState,
} from './worker-lifecycle.ts';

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
    return { lifecycleSettled: true, lifecycleState: endRes.record.state, activeBackgroundTasks: endRes.liveness.activeBackgroundTasks, retainedSessionHandle, retainedProcessExited };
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

export interface ResolvedNativeDriverInvocation {
  readonly driver: HarnessDriver;
  readonly driverModel: string | undefined;
}

/**
 * Handshake-only CLI switches. ACP runtimes receive their own protocol argv and
 * must not inherit stream-json flags. In particular, agy rejects
 * `--disable-slash-commands` after the `acp` subcommand with a usage error.
 */
export function resolveHandshakeExtraArgs(driverId: string, isHandshake: boolean | undefined): readonly string[] | undefined {
  return isHandshake && (driverId === 'agy-stream-json' || driverId === 'agy-cli-executor')
    ? ['--disable-slash-commands']
    : undefined;
}

/** Single authoritative native driver + effective model resolver shared by turn-runner and executeNativeMode. */
export function resolveNativeDriverInvocation(ctx: {
  harnessRegistry?: HarnessDriverRegistry; harnessDriverId?: string; driverId?: string;
  effectiveRawCli: string; resolvedModelRaw: string; actorModel?: string | null; cliModel?: string; env: NodeJS.ProcessEnv;
}): ResolvedNativeDriverInvocation {
  const registry = ctx.harnessRegistry ?? createRunnerHarnessRegistry(ctx.env);
  const lowerResolved = ctx.resolvedModelRaw.trim().toLowerCase();
  const rawActor = (ctx.actorModel ?? '').trim().toLowerCase();
  const isMockSentinel = lowerResolved === 'mock' || lowerResolved.startsWith('mock/');
  const isExplicitMock = isMockSentinel && (rawActor === 'mock' || rawActor.startsWith('mock/'));
  const explicitId = ctx.harnessDriverId ?? ctx.driverId;
  const prefix = parseCliPrefixFromModel(ctx.resolvedModelRaw);
  const fallbackCliId = !explicitId && !isExplicitMock && !prefix
    ? parseCanonicalCliDriverName(ctx.effectiveRawCli) ?? undefined
    : undefined;
  const driver = registry.require({ driverId: explicitId ?? fallbackCliId, model: ctx.resolvedModelRaw, env: ctx.env });
  const driverModel = (prefix && !prefix.strippedModel) || (isMockSentinel && driver.id !== 'mock')
    ? undefined
    : driver.normalizeModel
      ? (nonEmpty(driver.normalizeModel(ctx.resolvedModelRaw)) ?? undefined)
      : ctx.cliModel;
  return { driver, driverModel };
}

const LEGACY_EXECUTOR_CAPABILITIES: HarnessCapabilities = {
  transport: 'stdio', supportsResume: true, supportsFork: false, supportsSteer: 'none',
  supportsInteractiveApprovals: false, supportsUserQuestions: false, supportsArtifacts: false,
  supportsLiveModelSwitch: false, supportsLiveEffortSwitch: false, supportsLivePermissionSwitch: false,
  supportsNativeSandbox: false, supportsPersistentSession: false, supportsPostEndEarlyCutoff: true, attribution: 'attributed',
  queue: { durable: false }, refusedOptions: {}, resumeSemantics: { systemPrompt: 'immediate', model: 'immediate', cwdEnforced: false },
};

/** Lightweight HarnessDriver adapter wrapping a backwards-compatible `AgyCliProcessExecutor` for unified HarnessSession execution. */
export function createAgyCliExecutorDriver(opts: {
  executor: AgyCliProcessExecutor;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  maxRetainedBytes?: number;
  maxRetainedEntries?: number;
}): HarnessDriver {
  const bin = nonEmpty(opts.env.LEAF_AGY_BIN) ?? nonEmpty(opts.env.LEAF_DELEGATE_AGY_BIN) ?? AGY_CLI_SPEC.defaultBin;
  return {
    id: 'agy-cli-executor', transport: 'stdio', continuationKey: 'agy',
    probe: async () => ({ driverId: 'agy-cli-executor', transport: 'stdio', available: true, bin }),
    capabilities: () => LEGACY_EXECUTOR_CAPABILITIES,
    async open(openOpts: HarnessOpenOptions): Promise<HarnessSessionSpi> {
      const rootSessionId = `agy-exec-${randomUUID().slice(0, 8)}`;
      let externalSessionId: string | null = openOpts.sessionId ?? null;
      let seq = 0;
      let disposed = false;
      const retained = new BoundedRawRecordBuffer({
        maxBytes: opts.maxRetainedBytes ?? DEFAULT_RETAINED_BYTES,
        maxEntries: opts.maxRetainedEntries ?? DEFAULT_MAX_RETAINED_ENTRIES,
      });
      const observers = new Set<(rec: RawRecord) => void>();
      let turnAc: AbortController | null = null;
      const emit = (rec: RawRecord) => {
        if (disposed) return;
        retained.push(rec);
        for (const obs of [...observers]) try { obs(rec); } catch {}
      };
      const emitFrame = (frameType: string, native: unknown, events: readonly RuntimeEventBody[], ts?: number) => {
        emit({ seq: ++seq, sessionId: rootSessionId, agentPath: [], receivedAt: ts ?? Date.now(), kind: 'frame', frameType, native, events });
      };
      const emitExit = (requestId: string, exitCode: number | null, signal: NodeJS.Signals | null) => {
        emit({ seq: ++seq, sessionId: rootSessionId, agentPath: [], receivedAt: Date.now(), kind: 'response', requestId, body: { status: 'exited', exitCode, signal } });
      };
      return {
        driverId: 'agy-cli-executor', rootSessionId, capabilities: LEGACY_EXECUTOR_CAPABILITIES,
        get externalSessionId() { return externalSessionId; },
        setInteractionHandler() {},
        records: () => retained.records(),
        subscribeRaw(observer: (rec: RawRecord) => void, subOpts?: RawSubscribeOptions) {
          if (disposed) return () => {};
          const highWater = seq;
          observers.add(observer);
          if (subOpts?.afterSeq !== undefined && !Number.isNaN(subOpts.afterSeq)) {
            const gap = subOpts.onGap ? retained.checkReplayGap(subOpts.afterSeq, highWater) : null;
            if (gap && subOpts.onGap) try { subOpts.onGap(gap); } catch {}
            for (const r of retained.sliceAfter(subOpts.afterSeq, highWater)) {
              if (!observers.has(observer)) break;
              try { observer(r); } catch {}
            }
          }
          return () => { observers.delete(observer); };
        },
        queue: async (q: QueueInput): Promise<ControlOutcome> => ({ ok: false, code: 'unsupported', message: 'Queue unsupported', requestId: q.inputId }),
        abort: async () => { turnAc?.abort('stop'); return { ok: true, requestId: randomUUID() }; },
        dispose: async () => {
          if (disposed) return;
          disposed = true;
          const ac = turnAc;
          turnAc = null;
          ac?.abort('close');
          observers.clear();
          retained.clear();
        },
        async prompt(input: ResolvedPromptInput): Promise<ControlOutcome> {
          if (disposed) return { ok: false, code: 'unreachable', message: 'Session is disposed', requestId: input.inputId };
          const ac = new AbortController();
          turnAc = ac;
          const onAbort = () => { if (!ac.signal.aborted) ac.abort(input.signal?.reason); };
          if (input.signal?.aborted) onAbort(); else input.signal?.addEventListener('abort', onAbort, { once: true });
          const args = withAgyProfileArgs(buildAgyCliArgs({
            prompt: input.text,
            ...(openOpts.sessionId ? { resumeSessionId: openOpts.sessionId } : {}),
            ...(openOpts.model ? { model: openOpts.model } : {}),
            ...(openOpts.effort ? { effort: openOpts.effort } : {}),
            ...(openOpts.extraArgs ? { extraArgs: openOpts.extraArgs } : {}),
          }), openOpts.agyProfileDir);
          let resultText: string | undefined;
          let sawTextDelta = false;
          let hasAssistantPart = false;
          const assistantBuf = createBoundedTextBuffer(resolveTurnTextMaxBytes(openOpts.env));
          void (async () => {
            try {
              const out = await opts.executor({
                bin, args, stdin: formatAgyStreamJsonInput(input.text), cwd: openOpts.cwd, env: openOpts.env ?? {},
                signal: ac.signal, timeoutMs: opts.timeoutMs,
                onRawActivity: () => emitFrame('agy-legacy/activity', null, []),
                onEvent(ev) {
                  if (ev.type === 'session') {
                    externalSessionId = ev.sessionId;
                    emitFrame('agy/init', ev, [{ type: 'session_opened', externalSessionId: ev.sessionId, resumed: Boolean(openOpts.sessionId) }], ev.ts);
                  } else if (ev.type === 'thinking') emitFrame('agy/thinking', ev, [{ type: 'thinking_delta', text: ev.text }], ev.ts);
                  else if (ev.type === 'text_delta') { sawTextDelta = true; emitFrame('agy/text', ev, [{ type: 'text_delta', text: ev.text, provisional: false }], ev.ts); }
                  else if (ev.type === 'assistant_text') {
                    if (hasAssistantPart) assistantBuf.push('\n');
                    assistantBuf.push(ev.text);
                    hasAssistantPart = true;
                    emitFrame('agy-legacy/assistant_text', { text: ev.text }, [], ev.ts);
                  }
                  else if (ev.type === 'tool_start') emitFrame('agy/tool_start', ev, [{ type: 'tool_started', callId: ev.callId ?? '', toolName: ev.toolName, input: { raw: ev.input } }], ev.ts);
                  else if (ev.type === 'tool_end') emitFrame('agy/tool_end', ev, [{ type: 'tool_ended', callId: ev.callId ?? '', toolName: ev.toolName ?? 'tool', output: { raw: ev.output, isError: Boolean(ev.isError) } }], ev.ts);
                  else if (ev.type === 'usage') {
                    const isRes = ev.scope === 'result';
                    const nativeCtx = ev.usage.contextTokens !== undefined ? { contextTokens: ev.usage.contextTokens } : null;
                    // agy stream-json result frames report cumulative session totals across resumed turns,
                    // even when parsed via generic parseAgyStreamLine (which defaults result scope to 'turn_total').
                    const uk = isRes ? 'cumulative_session' : ev.usage.usageKind;
                    const usage = isRes && ev.usage.usageKind !== 'cumulative_session'
                      ? { ...ev.usage, usageKind: 'cumulative_session' as const }
                      : ev.usage;
                    emitFrame(isRes ? 'agy/result' : 'agy/step', nativeCtx, [{ type: 'usage_updated', usage, ...(uk !== undefined ? { usageKind: uk } : {}), ...(usage.contextTokens !== undefined ? { contextTokens: usage.contextTokens } : {}) }], ev.ts);
                  } else if (ev.type === 'result') {
                    if (ev.sessionId) { externalSessionId = ev.sessionId; emitFrame('agy/init', ev, [{ type: 'session_opened', externalSessionId: ev.sessionId, resumed: Boolean(openOpts.sessionId) }], ev.ts); }
                    if (ev.usage) {
                      const nativeCtx = ev.usage.contextTokens !== undefined ? { contextTokens: ev.usage.contextTokens } : null;
                      const uk = ev.usage.usageKind ?? 'cumulative_session';
                      const usage = ev.usage.usageKind === undefined ? { ...ev.usage, usageKind: uk } : ev.usage;
                      emitFrame('agy/result', nativeCtx, [{ type: 'usage_updated', usage, usageKind: uk, ...(usage.contextTokens !== undefined ? { contextTokens: usage.contextTokens } : {}) }], ev.ts);
                    }
                    if ((ev.text ?? ev.result) !== undefined) resultText = ev.text ?? ev.result;
                  } else if (ev.type === 'error' || ev.type === 'account_fatal') {
                    const isFatal = ev.type === 'account_fatal';
                    const kind = isFatal
                      ? 'account_fatal'
                      : ev.statusCode === 401
                        ? 'auth'
                        : ev.statusCode === 429
                          ? 'rate_limited'
                          : 'unknown';
                    emitFrame('agy-legacy/error', {
                      failure: {
                        kind, message: ev.message,
                        ...(isFatal ? { code: ev.code ?? (ev.statusCode === 403 ? 'HTTP_403' : 'ACCOUNT_FATAL_403') } : ev.code ? { code: ev.code } : {}),
                        ...(ev.statusCode !== undefined ? { httpStatus: ev.statusCode } : {}), retryable: kind === 'rate_limited',
                      } satisfies ClassifiedFailure,
                    }, [], ev.ts);
                  }
                },
              });
              if (out.stderr) emitFrame('agy/stderr', null, [{ type: 'stderr_chunk', text: out.stderr }]);
              if (out.rawUnstructuredStdout?.trim()) {
                emitFrame('agy-legacy/error', { failure: { kind: 'unknown', message: out.rawUnstructuredStdout.trim(), retryable: false } satisfies ClassifiedFailure }, []);
              }
              const finalText = resultText ?? (!sawTextDelta && hasAssistantPart ? assistantBuf.toString() : undefined);
              const isTimedOut = Boolean(out.timedOut);
              const outcome: 'completed' | 'cancelled' | 'failed' = isTimedOut || out.aborted ? 'cancelled' : out.exitCode === 0 ? 'completed' : 'failed';
              emitFrame('stream-json/turn_ended', { exitCode: out.exitCode, inputId: input.inputId, ...(isTimedOut ? { timedOut: true } : {}), ...(out.durationMs !== undefined ? { durationMs: out.durationMs } : {}) }, [{ type: 'turn_ended', outcome, ...(finalText !== undefined ? { finalText } : {}) }]);
              emitExit(input.inputId, out.exitCode, out.signal ?? null);
            } catch (err) {
              emitFrame('stream-json/turn_ended', { exitCode: 1, inputId: input.inputId }, [{ type: 'turn_ended', outcome: 'failed', failure: { kind: 'unknown', message: errorMessage(err), retryable: false } }]);
              emitExit(input.inputId, 1, null);
            } finally {
              input.signal?.removeEventListener('abort', onAbort);
              assistantBuf.clear();
              if (turnAc === ac) turnAc = null;
            }
          })();
          return { ok: true, requestId: input.inputId };
        },
      };
    },
  };
}

export type DirectHarnessAttemptConfig = (
  | { readonly mode: 'native'; readonly params: AgyCliTurnParams }
  | { readonly mode: 'delegate-direct'; readonly params: DelegateTurnParams }
) & {
  readonly driver: HarnessDriver; readonly rawCli: string;
  readonly model?: string; readonly effort?: AgyEffortLevel; readonly subagents?: boolean; readonly extraArgs?: readonly string[];
  readonly cwd: string; readonly worktreeRoot: string; readonly env: NodeJS.ProcessEnv; readonly childEnv: NodeJS.ProcessEnv;
  readonly kernelSockPath: string; readonly forceStripKernelSocket: boolean; readonly requireProxyWhenKernelSock: boolean;
  readonly homeIsolation?: HomeIsolationOptions;
  readonly agyProfileDir?: string;
  readonly additionalWritableDirs?: readonly string[];
  readonly acquirePersistentWarmLease?: () => Promise<(() => Promise<void>) | null>;
  readonly security: { readonly sandboxMode: HarnessSandboxMode; readonly permissionMode: RuntimePermissionMode };
  readonly retainedSandboxMode?: HarnessSandboxMode; readonly retainedDriverId: string; readonly retainedContinuationKey: string;
  readonly hasRootToken: boolean; readonly rootTokenExpiresAtMs: number | null; readonly compactBoundary?: string; readonly compactSeq?: number;
  readonly localRuntime: LocalRuntimeConfig | null;
  readonly reauthEpoch?: number | null;
  readonly workerLifecycle?: PersistentWorkerLifecycleManager; readonly reusableWarmHandle: PersistentCliSessionHandle | null;
  readonly resumeSid: string | null; readonly attemptPrompt: string; readonly startedAt?: number; readonly timeoutMs?: number;
  readonly isHandshake?: boolean; readonly isOneShot?: boolean; readonly allowCooperativeInterruptRetention?: boolean; readonly enableDeliverablesTracker?: boolean;
  readonly watchdog: TurnWatchdogHandle; readonly stepInterrupt?: StepBoundaryInterruptController;
  readonly watchdogTimedOutReason: () => string | null; readonly timingTracker?: TurnTimingTracker;
  readonly onToolStart?: (toolName: string, callId: string | undefined, detail: string | undefined, ts?: number, summary?: string) => void;
  readonly onToolUpdate?: (callId: string | undefined, input: NormalizedToolInput | undefined, ts?: number, progress?: string) => void;
  readonly onToolEnd?: (rawName: string | undefined, callId: string | undefined, excerpt: string | undefined, isError: boolean, ts?: number, exitCode?: number) => void;
  readonly onEmitStream?: (ev: StreamEvent) => void; readonly onBumpStreamEvents?: () => void; readonly onThinkingText?: (text: string, ts?: number) => void;
  readonly onDelegateEvent?: (ev: unknown) => void; readonly onStepContextTokens?: HarnessAttemptContextGuard['onStepContextTokens'];
  readonly onLiveContextTokens?: (contextTokens: number, contextWindowTokens?: number) => void;
  readonly onNativeCompaction?: (event: { id?: string }) => void;
  readonly onSessionId?: (sessionId: string | null) => void; readonly onHandshakeAbortSetter?: (fn: (() => void) | null) => void;
  readonly onUnreturnedUsage?: (usage: DelegateUsage | undefined, ownerSid: string | null) => void;
  readonly verifyPreDispatch?: PreDispatchVerifier;
}

export interface DirectHarnessAttemptResult {
  readonly nativeCompaction?: TurnExecutionOutcome['nativeCompaction'];
  readonly exitCode: number | null; readonly exitSignal: NodeJS.Signals | null; readonly aborted: boolean; readonly timedOut: boolean;
  readonly durationMs: number; readonly error?: string; readonly openErrorCode?: string; readonly promptRejectCode?: string;
  readonly preDispatchAbortReason?: PreDispatchAbortReason;
  readonly usedWarmHandle: boolean; readonly capturedSessionId: string | null; readonly usage?: DelegateUsage;
  readonly sawStepUsage: boolean; readonly lastStepContextTokens: number;
  readonly contextWindowTokens?: number;
  readonly promptDispatched: boolean; readonly sawSubstantiveTurnOutput: boolean;
  readonly accountFatal: (DelegateAccountFatalInfo & { reason: string }) | null;
  readonly structuredFailure: StructuredTurnFailure | null;
  readonly primaryText: string; readonly errorMessages: readonly string[]; readonly stderr: string;
  readonly evLog: readonly Record<string, unknown>[];
  readonly retainedSessionHandle: PersistentCliSessionHandle | null; readonly retainedProcessExited: boolean;
}

const attemptToolInputBackfillBySignal = new WeakMap<
  AbortSignal,
  (callId: string | undefined, input: unknown) => void
>();

export function registerAttemptToolInputBackfill(
  signal: AbortSignal,
  backfill: (callId: string | undefined, input: unknown) => void,
): void {
  attemptToolInputBackfillBySignal.set(signal, backfill);
}

function isPlaceholderToolDetail(detail: string | undefined): boolean {
  if (!detail) return true;
  const trimmed = detail.trim();
  return trimmed.length === 0 || trimmed === '{}' || trimmed === '[]';
}

export function backfillStepCollectorToolInput(
  stepCollector: TurnStepCollector,
  toolNameByCallId: ReadonlyMap<string, string> | undefined,
  callId: string | undefined,
  input: unknown,
): boolean {
  if (input === undefined || input === null) return false;
  const steps = stepCollector.getSteps();
  let target: (typeof steps)[number] | undefined;
  if (callId) {
    for (let i = steps.length - 1; i >= 0; i -= 1) {
      const s = steps[i]!;
      if (s.kind === 'tool' && s.callId === callId) {
        target = s;
        break;
      }
    }
  } else {
    for (let i = steps.length - 1; i >= 0; i -= 1) {
      const s = steps[i]!;
      if (s.kind === 'tool' && s.status === 'running' && !s.callId) {
        target = s;
        break;
      }
    }
  }
  if (!target || target.kind !== 'tool') return false;
  const toolName =
    (target.toolName && target.toolName !== 'tool' ? target.toolName : undefined) ??
    (callId ? toolNameByCallId?.get(callId) : undefined) ??
    target.toolName ??
    'tool';
  const normalized: NormalizedToolInput | undefined =
    typeof input === 'object' && !Array.isArray(input) && 'raw' in (input as Record<string, unknown>)
      ? (input as NormalizedToolInput)
      : normalizeToolInput(input, toolName);
  if (!normalized) return false;
  const nextDetail = formatAgyToolInputDetail(toolName, normalized);
  const nextSummary = nonEmpty(resolveAgyToolInputSummary(toolName, normalized)) ?? undefined;
  let updated = false;
  if (nextDetail && !isPlaceholderToolDetail(nextDetail) && target.detail !== nextDetail) {
    target.detail = nextDetail;
    updated = true;
  }
  if (nextSummary && target.summary !== nextSummary) {
    target.summary = nextSummary;
    updated = true;
  }
  return updated;
}

export function structuredFailurePriority(
  failure: Pick<StructuredTurnFailure, 'kind' | 'httpStatus' | 'code' | 'nonRetryable' | 'invalidRequest' | 'configRefused' | 'retryAfterMs' | 'resetsAtMs'>,
): number {
  if (failure.kind === 'account_fatal') return 40;
  if (failure.kind === 'rate_limited' || failure.kind === 'quota' || failure.httpStatus === 429) return 30;
  if (failure.kind === 'auth' || failure.httpStatus === 401) return 20;
  if (
    failure.kind === 'model_unavailable' ||
    failure.configRefused === true ||
    (!isManagedNonConfigFailureKind(failure.kind) && (failure.nonRetryable === true || failure.invalidRequest === true))
  ) return 15;
  if (failure.httpStatus !== undefined) return 10;
  if (failure.code || failure.retryAfterMs !== undefined || failure.resetsAtMs !== undefined) return 5;
  if (failure.kind !== 'unknown' && failure.kind !== 'runtime_exited') return 3;
  return 0;
}

/**
 * Normalizes a `@leaf/harness` `ClassifiedFailure` (from direct driver frames or `execd` RPC)
 * into runner's `StructuredTurnFailure`, preserving 429 cooldown timing (`retryAfterMs` / `resetsAtMs`)
 * and deterministic config-refusal short-circuit flags (`configRefused` / `invalidRequest` / `nonRetryable`).
 */
export function toStructuredTurnFailure(
  failure: ClassifiedFailure | StructuredTurnFailure,
  nowMs = Date.now(),
): StructuredTurnFailure | null {
  const detConfig = detectDeterministicConfigRejection({ structuredFailure: failure });
  const hasConfigRefused = 'configRefused' in failure && failure.configRefused === true;
  const hasInvalidRequest = 'invalidRequest' in failure && failure.invalidRequest === true;
  const hasNonRetryable = 'nonRetryable' in failure && failure.nonRetryable === true;
  const managedDomainKind = isManagedNonConfigFailureKind(failure.kind);
  const isDeterministicInvalid = Boolean(
    detConfig ||
      failure.kind === 'model_unavailable' ||
      hasConfigRefused ||
      (!managedDomainKind &&
        (hasInvalidRequest ||
          hasNonRetryable ||
          (failure.httpStatus === 400 && 'retryable' in failure && failure.retryable === false))),
  );
  const rawRetryAfterMs =
    typeof failure.retryAfterMs === 'number' && Number.isFinite(failure.retryAfterMs)
      ? failure.retryAfterMs
      : undefined;
  const rawResetsAtMs =
    typeof failure.resetsAtMs === 'number' && Number.isFinite(failure.resetsAtMs)
      ? failure.resetsAtMs
      : undefined;
  const retryAfterMs =
    rawRetryAfterMs !== undefined
      ? rawRetryAfterMs
      : rawResetsAtMs !== undefined
        ? Math.max(0, rawResetsAtMs - nowMs)
        : undefined;
  const candidate: StructuredTurnFailure = {
    kind: failure.kind,
    message: failure.message,
    ...(failure.httpStatus !== undefined ? { httpStatus: failure.httpStatus } : {}),
    ...(failure.code ? { code: failure.code } : detConfig?.code ? { code: detConfig.code } : {}),
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    ...(rawResetsAtMs !== undefined ? { resetsAtMs: rawResetsAtMs } : {}),
    ...(failure.credential ? { credential: failure.credential } : {}),
    ...(hasConfigRefused ? { configRefused: true } : {}),
    ...('refusedOption' in failure && failure.refusedOption ? { refusedOption: failure.refusedOption } : {}),
    ...(isDeterministicInvalid ? { nonRetryable: true, invalidRequest: true } : {}),
  };
  return structuredFailurePriority(candidate) > 0 ? candidate : null;
}

/**
 * Classifies structured open/runtime errors (UnsupportedOptionError, ModelConfirmationError,
 * model_unavailable, effort refusal, invalid_request_error, etc.) so runner preserves actionable
 * failure metadata and short-circuits deterministic config rejections on attempt 1.
 */
export function classifyStructuredTurnFailureFromError(
  err: unknown,
  fallbackMessage?: string,
  stderrTail?: string,
  explicitCode?: string,
): StructuredTurnFailure | null {
  if (err instanceof UnsupportedOptionError) {
    return {
      kind: 'unknown',
      code: `unsupported_option:${err.option}`,
      message: err.message,
      nonRetryable: true,
      invalidRequest: true,
    };
  }
  if (err instanceof ModelConfirmationError) {
    return {
      kind: 'model_unavailable',
      code: 'model_confirmation_failed',
      message: err.message,
      nonRetryable: true,
      invalidRequest: true,
    };
  }
  const errObj =
    err && typeof err === 'object'
      ? (err as { httpStatus?: unknown; status?: unknown; statusCode?: unknown; code?: unknown })
      : null;
  const rawHttp = errObj?.httpStatus ?? errObj?.status ?? errObj?.statusCode;
  const httpStatus = typeof rawHttp === 'number' && Number.isInteger(rawHttp) ? rawHttp : undefined;
  const msg = (fallbackMessage ?? (err instanceof Error ? err.message : String(err ?? ''))).trim();
  const code = explicitCode ?? (typeof errObj?.code === 'string' && errObj.code.trim() ? errObj.code.trim() : undefined);
  const classified = classifyFailure(
    err instanceof Error
      ? err
      : {
          message: [msg, stderrTail].filter(Boolean).join('\n'),
          ...(httpStatus !== undefined ? { httpStatus } : {}),
          ...(code ? { code } : {}),
        },
  );
  const detConfig = detectDeterministicConfigRejection({
    structuredFailure: classified,
    diagText: msg,
    stderr: stderrTail,
  });
  if (detConfig) {
    const isModelErr =
      classified.kind === 'model_unavailable' ||
      detConfig.code === 'model_unavailable' ||
      detConfig.code === 'model_confirmation_failed';
    return {
      kind: isModelErr ? 'model_unavailable' : classified.kind,
      code: detConfig.code,
      message: msg || classified.message || detConfig.detail,
      ...(classified.httpStatus !== undefined
        ? { httpStatus: classified.httpStatus }
        : httpStatus !== undefined
          ? { httpStatus }
          : {}),
      nonRetryable: true,
      invalidRequest: true,
    };
  }
  if (
    classified.kind === 'account_fatal' ||
    classified.kind === 'rate_limited' ||
    classified.kind === 'quota' ||
    classified.kind === 'auth' ||
    classified.kind === 'billing' ||
    classified.kind === 'overloaded' ||
    classified.kind === 'context_length' ||
    classified.kind === 'model_unavailable'
  ) {
    return {
      kind: classified.kind,
      message: msg || classified.message,
      ...(classified.httpStatus !== undefined
        ? { httpStatus: classified.httpStatus }
        : httpStatus !== undefined
          ? { httpStatus }
          : {}),
      ...(classified.code ? { code: classified.code } : code ? { code } : {}),
      ...(classified.retryAfterMs !== undefined ? { retryAfterMs: classified.retryAfterMs } : {}),
      ...(classified.resetsAtMs !== undefined ? { resetsAtMs: classified.resetsAtMs } : {}),
      ...(classified.credential ? { credential: classified.credential } : {}),
      ...(classified.kind === 'model_unavailable' ? { nonRetryable: true, invalidRequest: true } : {}),
    };
  }
  return null;
}

/** Single unified direct `@leaf/harness` attempt engine shared by `executeNativeMode` and `runDirectHarnessDelegateAttempt`. */
export async function runDirectHarnessAttempt(cfg: DirectHarnessAttemptConfig): Promise<DirectHarnessAttemptResult> {
  const {
    mode, driver, rawCli, cwd, worktreeRoot, env, childEnv, kernelSockPath,
    forceStripKernelSocket, requireProxyWhenKernelSock, security, localRuntime,
    params, workerLifecycle, watchdog, watchdogTimedOutReason, timingTracker,
  } = cfg;
  const startedAt = cfg.startedAt ?? Date.now();
  const isDelegateDirect = mode === 'delegate-direct';
  const isNonRootActor = (params.actor.kind ?? '').trim().toLowerCase() !== 'root';
  const effectiveForceStripKernelSocket = forceStripKernelSocket || isNonRootActor;
  const effectiveRequireProxyWhenKernelSock = requireProxyWhenKernelSock || isNonRootActor;
  const hasPerTurnLease = Boolean(params.turnId && params.leaseEpoch !== undefined);

  // A session opened with temporary mounts must not be reused across turns.
  const projects = discoveryProjectRoots(params);
  const discoveryTurn = projects.length > 0 || (params.actor.kind === 'root' && params.peekedInbox?.some(isDiscoveryRequest));
  let activeWarmHandle = cfg.reusableWarmHandle;
  let disposeSession: HarnessSession | null = null;
  let preTurnUsage: DelegateUsage | null = null;
  let updateTurnEnvFn: ((e: NodeJS.ProcessEnv) => void) | undefined;
  let warmLeaseProxy: StartedRunnerCtxProxy | null = null;
  let activeDirectProxySock: string | null = null;
  let updateTurnLeaseProxyFn: ((lease: { turnId: string; leaseEpoch?: number } | null) => boolean) | undefined;
  let unsub: (() => void) | null = null;
  let onTurnAbort: (() => void) | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let abortGraceTimer: NodeJS.Timeout | undefined;
  let forcedDisposal: Promise<void> | undefined;
  const activity = monitorSilentTools(
    () => disposeSession?.pid ?? null, sample => watchdog.onToolActivity?.(sample),
    security.sandboxMode === 'read_only' && process.platform === 'linux', watchdog.stalledToolTimeoutMs,
  );
  let shouldRetainSession = false;
  let retainedSessionHandle: PersistentCliSessionHandle | null = null;
  let retainedProcessExited = false;

  const textMaxBytes = resolveTurnTextMaxBytes(env);
  const errorMessages: string[] = [];
  const pushErrorMessage = (msg: string): void => {
    const clamped = msg.length > 16_384 ? `${msg.slice(0, 16_384)}...[truncated]` : msg;
    if (errorMessages.length >= DEFAULT_TURN_ERROR_MESSAGES_MAX) errorMessages.shift();
    errorMessages.push(clamped);
  };
  const deltaBuf = createBoundedTextBuffer(textMaxBytes);
  const stderrBuf = createBoundedStderrBuffer(resolveTurnStderrMaxBytes(env));
  const evLogBuf = createBoundedEventLog(resolveTurnEventLogLimits(env));
  const currentSegmentBuf = createBoundedTextBuffer(textMaxBytes);
  let lastNonEmptySegment = '';
  let sawToolBoundary = false;
  let resultText: string | undefined;
  let resultTextFromSyntheticEnd = false;
  let capturedSessionId: string | null = cfg.resumeSid ?? null;
  let sawTurnUsage = false;
  let sawRootUsage = false;
  let sawSubagentUsage = false;
  let sawToolCall = false;
  let turnTotalUsageCount = 0;
  let sawStepUsage = false;
  let lastStepContextTokens = 0;
  let turnContextTokens: number | undefined;
  let observedContextWindow: number | undefined;
  let nativeCompaction: TurnExecutionOutcome['nativeCompaction'];
  let lastUsageKind: DelegateUsage['usageKind'];
  let observedBillingMode: DelegateUsage['billingMode'];
  let lastAuthoritativeCtx: number | undefined;
  let rejectedContext = false;
  let accountFatal: (DelegateAccountFatalInfo & { reason: string }) | null = null;
  let structuredFailure: StructuredTurnFailure | null = null;

  const recordStructuredFailure = (failure: ClassifiedFailure): void => {
    const candidate = toStructuredTurnFailure(failure);
    if (!candidate) return;
    if (structuredFailure && structuredFailurePriority(candidate) < structuredFailurePriority(structuredFailure)) return;
    structuredFailure = candidate;
  };

  const resolveTurnUsageDelta = () => {
    if (!disposeSession) return null;
    const { root, withChildren } = disposeSession.usage().value;
    const effKind = lastUsageKind ?? root.usageKind;
    const skipDelta = effKind !== 'step' && isCumulativeSessionUsage({
      usage: { ...withChildren, ...(effKind !== undefined ? { usageKind: effKind } : {}) }, rawCli, targetContinuationKey: driver.continuationKey,
    });
    const base = skipDelta
      ? withChildren
      : subtractUsageSnapshots(withChildren, preTurnUsage, { ...(turnContextTokens !== undefined ? { contextTokens: turnContextTokens } : {}), preserveUnchangedContext: !activeWarmHandle });
    return { base, effKind, skipDelta };
  };

  const makeResult = (over: Partial<DirectHarnessAttemptResult>): DirectHarnessAttemptResult => ({
    exitCode: 0, exitSignal: null, aborted: false, timedOut: false, durationMs: Date.now() - startedAt,
    usedWarmHandle: false, capturedSessionId, sawStepUsage: false, lastStepContextTokens: 0,
    ...(observedContextWindow !== undefined ? { contextWindowTokens: observedContextWindow } : {}),
    ...(nativeCompaction ? { nativeCompaction } : {}),
    promptDispatched: false, sawSubstantiveTurnOutput: false,
    accountFatal, structuredFailure, primaryText: '', errorMessages, stderr: stderrBuf.toString(), evLog: evLogBuf.toArray(),
    retainedSessionHandle: null, retainedProcessExited: false, ...over,
  });

  const recordHarnessFailure = (failure: ClassifiedFailure, synthesizedFromExit: boolean): void => {
    recordStructuredFailure(failure);
    if (
      failure.kind === 'account_fatal' && !accountFatal &&
      (isDelegateDirect || !synthesizedFromExit || detectStderrAccountFatalNarrow(failure.message, { errorRules: localRuntime?.errorRules, env }) !== null)
    ) {
      const errorCode = failure.code ?? (failure.httpStatus === 403 ? 'HTTP_403' : 'ACCOUNT_FATAL_403');
      accountFatal = { reason: failure.message, errorCode, ...(failure.httpStatus !== undefined ? { httpStatus: failure.httpStatus } : {}) };
      if (isDelegateDirect) evLogBuf.push({ type: 'account_fatal', reason: failure.message, errorCode, ...(failure.httpStatus !== undefined ? { httpStatus: failure.httpStatus } : {}) });
      return;
    }
    pushErrorMessage(failure.message);
    if (isDelegateDirect) {
      evLogBuf.push({ type: 'error', message: failure.message, ...(failure.code ? { code: failure.code } : {}), ...(failure.httpStatus !== undefined ? { httpStatus: failure.httpStatus } : {}) });
      if (failure.message) stderrBuf.push(failure.message);
    } else if (!accountFatal && (localRuntime?.errorRules?.length || env.LEAF_PROVIDER_ERROR_RULES_JSON)) {
      const c = classifySlotFailure({ text: failure.message, httpStatus: failure.httpStatus, errorCode: failure.code, rules: localRuntime?.errorRules, env });
      if (c.outcome === 'account_fatal') {
        accountFatal = { reason: failure.message, errorCode: c.errorCode ?? failure.code ?? 'ACCOUNT_FATAL_403', ...(c.httpStatus !== undefined ? { httpStatus: c.httpStatus } : {}) };
      }
    }
  };

  const persistent = security.sandboxMode === 'read_only' ? undefined : selectedRootWorkspace(params.actor, params.store, env, true);
  const reports = persistent ? ensureRootDeliverablesDirSync(persistent, { hostHomeDir: env.HOME ?? env.USERPROFILE }) : null;
  const explicitDeliverablesDirs =
    security.sandboxMode === 'read_only'
      ? []
      : [
          ...new Set([
            ...(cfg.additionalWritableDirs ?? []).map((dir) => path.resolve(dir)),
            ...(childEnv.LEAF_DELIVERABLES_DIR?.trim() ? [path.resolve(childEnv.LEAF_DELIVERABLES_DIR.trim())] : []),
          ]),
        ];
  const baseDeliverablesRoots = persistent
    ? (reports ? [reports] : [])
    : [path.basename(path.resolve(cwd)) === 'deliverables' ? path.resolve(cwd) : path.join(cwd, 'deliverables')];
  const writableDeliverablesRoots = [
    ...baseDeliverablesRoots,
    ...explicitDeliverablesDirs.filter((dir) => !baseDeliverablesRoots.includes(dir)),
  ];
  const deliverablesTracker = cfg.enableDeliverablesTracker
    ? createDeliverablesTurnTracker({
        cwd, allowedRoot: persistent ?? cwd,
        ...(explicitDeliverablesDirs.length > 0 ? { extraAllowedRoots: explicitDeliverablesDirs } : {}),
        writableDeliverablesRoots,
        readOnly: security.sandboxMode === 'read_only',
      })
    : null;

  const evictAbandonedWarm = (abandoned: PersistentCliSessionHandle) =>
    evictAndCloseWarmHandle(workerLifecycle, params.actor.id, abandoned, {
      preserveSessionId: true, turnId: params.turnId, leaseEpoch: params.leaseEpoch, clearProxyLease: true, closeIfNotEvictedOnly: true,
    });

  const flushDelegateSegment = () => {
    sawToolBoundary = true;
    if (currentSegmentBuf.totalBytes > 0) {
      if (currentSegmentBuf.hasNonEmptyText) lastNonEmptySegment = currentSegmentBuf.toString();
      currentSegmentBuf.clear();
    }
  };

  const currentEnvFingerprint = computePersistentChildEnvFingerprint(childEnv);

  try {
    // 1. Warm handle lease proxy + per-turn env refresh (unconditionally refresh proxy FIRST).
    if (activeWarmHandle) {
      const envChangedOnStaticProcess =
        !activeWarmHandle.supportsPerTurnEnv &&
        Boolean(activeWarmHandle.envFingerprint) &&
        activeWarmHandle.envFingerprint !== currentEnvFingerprint;
      if (discoveryTurn || cfg.homeIsolation?.mode === 'ephemeral' || envChangedOnStaticProcess) {
        const abandoned = activeWarmHandle;
        activeWarmHandle = null;
        await evictAbandonedWarm(abandoned);
      }
    }
    if (activeWarmHandle) {
      const candidateEnvFn = activeWarmHandle.updateTurnEnv;
      const candidateProxyFn = activeWarmHandle.updateTurnLeaseProxy;
      const hasEnv = typeof candidateEnvFn === 'function';
      const hasProxy = typeof candidateProxyFn === 'function';
      let proxyOk = true;
      if (hasProxy) {
        try {
          proxyOk = candidateProxyFn(hasPerTurnLease ? { turnId: params.turnId, ...(params.leaseEpoch !== undefined ? { leaseEpoch: params.leaseEpoch } : {}) } : null) === true;
        } catch { proxyOk = false; }
      }
      const warmHasProxy = Boolean(activeWarmHandle.supportsPerTurnLeaseProxy || activeWarmHandle.leaseProxySocketPath || hasProxy);
      if (
        (hasPerTurnLease && ((!hasEnv && !hasProxy) || (hasProxy && !proxyOk))) ||
        (effectiveRequireProxyWhenKernelSock && Boolean(kernelSockPath) && (!warmHasProxy || (hasProxy && !proxyOk)))
      ) {
        const abandoned = activeWarmHandle;
        activeWarmHandle = null;
        await evictAbandonedWarm(abandoned);
      } else {
        updateTurnEnvFn = candidateEnvFn;
        updateTurnLeaseProxyFn = candidateProxyFn;
        try {
          const warmProxyActive = effectiveForceStripKernelSocket || warmHasProxy;
          updateTurnEnvFn?.(sanitizeProxyTurnEnv(childEnv, activeWarmHandle.leaseProxySocketPath, warmProxyActive));
        } catch {
          try { updateTurnLeaseProxyFn?.(null); } catch {}
          const abandoned = activeWarmHandle;
          activeWarmHandle = null; updateTurnEnvFn = undefined; updateTurnLeaseProxyFn = undefined;
          await evictAbandonedWarm(abandoned);
        }
      }
    }

    // 2. Cold session open (with RunnerCtxProxy wiring per mode policy).
    let session: HarnessSession;
    let whenTurnExited: (() => Promise<void>) | undefined;
    if (activeWarmHandle) {
      session = activeWarmHandle.session as HarnessSession;
    } else {
      const rawPrePopulatedProxySock = childEnv.LEAF_CTX_PROXY_SOCK?.trim() || null;
      const prePopulatedProxySock = rawPrePopulatedProxySock
        ? resolveTrustedPreconfiguredProxySocket(rawPrePopulatedProxySock, {
            expectedDir: env.LEAF_CTX_PROXY_DIR?.trim() || undefined,
            forbiddenPaths: [kernelSockPath, env.LEAF_KERNEL_SOCK?.trim() || ''].filter(Boolean),
            env,
          })
        : null;
      const sanitizedChildEnv =
        rawPrePopulatedProxySock && !prePopulatedProxySock
          ? (() => {
              const next = { ...childEnv };
              delete next.LEAF_CTX_PROXY_SOCK;
              return next;
            })()
          : childEnv;
      let openEnv = effectiveForceStripKernelSocket || prePopulatedProxySock
        ? sanitizeProxyTurnEnv(sanitizedChildEnv, prePopulatedProxySock, effectiveForceStripKernelSocket || Boolean(prePopulatedProxySock))
        : sanitizedChildEnv;
      const shouldStartProxy = effectiveRequireProxyWhenKernelSock
        ? Boolean(kernelSockPath)
        : Boolean(workerLifecycle && hasPerTurnLease && kernelSockPath && !prePopulatedProxySock);

      if (shouldStartProxy) {
        try {
          const startedProxy = await startRunnerCtxProxy({
            kernelSockPath, actorId: params.actor.id, actorKind: params.actor.kind ?? null,
            parentId: params.actor.parentId ?? null, projectId: params.actor.projectId ?? null,
            baseRuntimeEnv: sanitizedChildEnv as Record<string, string>,
            executionLease: hasPerTurnLease ? { turnId: params.turnId, ...(params.leaseEpoch !== undefined ? { leaseEpoch: params.leaseEpoch } : {}) } : null,
            env,
          });
          const proxySock = startedProxy.proxySocketPath ?? startedProxy.runtimeEnv.LEAF_CTX_PROXY_SOCK ?? null;
          if (effectiveRequireProxyWhenKernelSock && !proxySock) {
            await startedProxy.close().catch(() => {});
            throw new Error('RunnerCtxProxy started without a socket path');
          }
          if (proxySock) activeDirectProxySock = proxySock;
          if (startedProxy.proxy) {
            warmLeaseProxy = startedProxy;
            updateTurnLeaseProxyFn = (lease) => { if (!startedProxy.proxy) return false; startedProxy.proxy.setExecutionLease(lease); return true; };
          }
          if (proxySock || startedProxy.proxy) openEnv = sanitizeProxyTurnEnv({ ...sanitizedChildEnv, ...startedProxy.runtimeEnv }, proxySock, true);
        } catch (proxyErr) {
          await warmLeaseProxy?.close().catch(() => {});
          warmLeaseProxy = null; activeDirectProxySock = null; updateTurnLeaseProxyFn = undefined;
          if (effectiveRequireProxyWhenKernelSock) {
            const prefix = mode === 'native' ? 'native_ctx_proxy_failed' : 'delegate_ctx_proxy_failed';
            const msg = `${prefix}: ${errorMessage(proxyErr)}`;
            return makeResult({ exitCode: 1, error: msg, errorMessages: [msg], stderr: msg, evLog: [{ type: 'error', message: msg }] });
          }
        }
      }

      const preOpenCheck = cfg.verifyPreDispatch?.();
      if (preOpenCheck && !preOpenCheck.ok) {
        await warmLeaseProxy?.close().catch(() => {});
        warmLeaseProxy = null; activeDirectProxySock = null; updateTurnLeaseProxyFn = undefined;
        return makeResult({
          exitCode: null, aborted: true, error: preOpenCheck.reason, preDispatchAbortReason: preOpenCheck.reason,
          promptDispatched: false, sawSubstantiveTurnOutput: false,
        });
      }

      let spi: Awaited<ReturnType<typeof driver.open>>;
      const openAc = new AbortController();
      const forwardOpenAbort = () => { if (!openAc.signal.aborted) openAc.abort(params.turnAbort.signal.reason); };
      if (params.turnAbort.signal.aborted) forwardOpenAbort();
      else params.turnAbort.signal.addEventListener('abort', forwardOpenAbort, { once: true });
      try {
        const readOnlyRoots = resolveActorReadOnlyRoots({
          dbPath: params.dbPath ?? params.store.dbPath,
          actorKind: params.actor.kind,
          actorWorkDir: cfg.worktreeRoot,
          coordinatorWorkDir: findOwningCoordinatorWorkDir(params.actor, params.store, env),
          skillsDirs: params.skillsDirs,
          env,
        });
        readOnlyRoots.push(...projects);
        const openAdditionalWritableDirs =
          security.sandboxMode === 'read_only'
            ? []
            : [...new Set([...(reports ? [reports] : []), ...(cfg.additionalWritableDirs ?? [])])];
        spi = await driver.open({
          cwd, env: openEnv as Record<string, string>,
          ...(cfg.model ? { model: cfg.model } : {}), ...(cfg.effort ? { effort: cfg.effort } : {}),
          ...(cfg.subagents !== undefined ? { subagents: cfg.subagents } : {}),
          ...(cfg.resumeSid ? { sessionId: cfg.resumeSid } : {}),
          ...(cfg.extraArgs?.length ? { extraArgs: cfg.extraArgs } : {}),
          ...(cfg.homeIsolation ? { homeIsolation: cfg.homeIsolation } : {}),
          ...(cfg.agyProfileDir ? { agyProfileDir: cfg.agyProfileDir } : {}),
          ...(openAdditionalWritableDirs.length > 0 ? { additionalWritableDirs: openAdditionalWritableDirs } : {}),
          ...(readOnlyRoots.length > 0 ? { additionalReadOnlyDirs: readOnlyRoots } : {}),
          sandboxMode: security.sandboxMode, permissionMode: security.permissionMode, signal: openAc.signal,
        });
        const postOpenCheck = cfg.verifyPreDispatch?.();
        if (postOpenCheck && !postOpenCheck.ok) {
          await spi.dispose().catch(() => {});
          await warmLeaseProxy?.close().catch(() => {});
          warmLeaseProxy = null; activeDirectProxySock = null; updateTurnLeaseProxyFn = undefined;
          return makeResult({
            exitCode: null, aborted: true, error: postOpenCheck.reason, preDispatchAbortReason: postOpenCheck.reason,
            promptDispatched: false, sawSubstantiveTurnOutput: false,
          });
        }
      } catch (openErr) {
        await warmLeaseProxy?.close().catch(() => {});
        warmLeaseProxy = null; updateTurnLeaseProxyFn = undefined;
        const errObj = openErr && typeof openErr === 'object' ? (openErr as { rpcCode?: unknown; stderrTail?: unknown; code?: unknown; reason?: unknown; timedOut?: unknown }) : null;
        const rawMsg = errorMessage(openErr);
        const errMsg = !isDelegateDirect && typeof errObj?.rpcCode === 'number' && !rawMsg.includes(String(errObj.rpcCode)) ? `${rawMsg} (${errObj.rpcCode})` : rawMsg;
        const stderrTail = typeof errObj?.stderrTail === 'string' ? errObj.stderrTail : (isDelegateDirect ? errMsg : '');
        const openErrorCode = typeof errObj?.code === 'string' ? errObj.code : undefined;
        const openErrorReason = typeof errObj?.reason === 'string' ? errObj.reason : undefined;
        const isTimedOut = !isDelegateDirect && Boolean(watchdogTimedOutReason() || errObj?.timedOut === true);
        const isAborted = (params.turnAbort.signal.aborted || (openErr instanceof Error && openErr.name === 'AbortError')) && !isTimedOut;
        const unresumableOpenError =
          !isAborted &&
          !isTimedOut &&
          Boolean(cfg.resumeSid) &&
          isResumeSessionNotFoundFailure({
            exitCode: 1,
            code: openErrorCode,
            reason: openErrorReason,
            error: errMsg,
            stderr: stderrTail,
          });
        const openStructuredFailure =
          !isAborted && !isTimedOut && !unresumableOpenError
            ? classifyStructuredTurnFailureFromError(openErr, errMsg, stderrTail, openErrorCode)
            : null;
        if (errMsg) errorMessages.push(errMsg);
        if (stderrTail) stderrBuf.push(stderrTail);
        return makeResult({
          exitCode: isAborted ? null : 1, aborted: isAborted, timedOut: isTimedOut, error: errMsg,
          ...(unresumableOpenError ? { capturedSessionId: null } : {}),
          ...(openErrorCode ? { openErrorCode } : {}),
          ...(openStructuredFailure ? { structuredFailure: openStructuredFailure } : {}),
          evLog: [{ type: 'error', message: errMsg, ...(openErrorCode ? { code: openErrorCode } : {}), ...(openErrorReason ? { reason: openErrorReason } : {}) }],
        });
      } finally {
        params.turnAbort.signal.removeEventListener('abort', forwardOpenAbort);
      }
      const spiSupportsPerTurnEnv =
        'supportsPerTurnEnv' in spi ? (spi as { supportsPerTurnEnv?: unknown }).supportsPerTurnEnv !== false : true;
      if (
        spiSupportsPerTurnEnv &&
        'setTurnEnv' in spi &&
        typeof (spi as { setTurnEnv?: unknown }).setTurnEnv === 'function'
      ) {
        const rawSetTurnEnv = (spi as { setTurnEnv: (e: NodeJS.ProcessEnv) => void }).setTurnEnv.bind(spi);
        const ownedProxySock = activeDirectProxySock ?? (warmLeaseProxy?.proxy ? (warmLeaseProxy.proxySocketPath ?? warmLeaseProxy.runtimeEnv.LEAF_CTX_PROXY_SOCK ?? null) : prePopulatedProxySock);
        updateTurnEnvFn = (nextEnv) => rawSetTurnEnv(sanitizeProxyTurnEnv(nextEnv, ownedProxySock, effectiveForceStripKernelSocket || Boolean(ownedProxySock)));
      }
      whenTurnExited = spi.whenTurnExited?.bind(spi);
      session = createHarnessSession(spi, { cwd, ...(localRuntime ? { slotId: localRuntime.id } : {}) });
    }

    const trackContext = createTurnContextTracker(params.turnId, {
      allowImplicitClaudeTurn: driver.continuationKey === 'claude',
    });
    const activateContextOnPrompt = activatesTurnContextOnPrompt(session.driverId);
    // HarnessSessionKernel keeps the SPI-provided root ID separately. Legacy
    // test drivers may omit it and emit their own synthetic session IDs, so only
    // enforce the immutable root match when the SPI supplied one explicitly.
    const explicitRootSessionId = (session as unknown as { readonly spiRootSessionId?: string }).spiRootSessionId;
    disposeSession = session;
    if (session.externalSessionId) { capturedSessionId = session.externalSessionId; cfg.onSessionId?.(session.externalSessionId); }
    const deferSpawnReadyUntilTurnReady = Boolean(
      session.capabilities?.spawnsLazilyOnPrompt || (!activeWarmHandle && session.capabilities?.spawnsPerTurn),
    );
    let sawDeferredSpawnReady = !deferSpawnReadyUntilTurnReady;
    let deferredSpawnFallbackAtMs: number | null = null;
    if (!deferSpawnReadyUntilTurnReady) {
      timingTracker?.markSpawnReady();
    }

    // 3. Race-free subscribeRaw BEFORE inspecting session.status().
    const requireTurnStartedOnWarm = Boolean(activeWarmHandle && (activeWarmHandle.emitsTurnStarted || activeWarmHandle.supportsPerTurnEnv));
    let awaitingSpontaneousEnd = false, sawExplicitTurnStart = false, sawOurTurnStart = !requireTurnStartedOnWarm, promptDispatched = false, sawSubstantiveTurnOutput = false;
    preTurnUsage = activeWarmHandle ? session.usage().value.withChildren : null;
    let lastSeenSeq = 0, exitCode: number | null = 0, exitSignal: NodeJS.Signals | null = null;
    let aborted = false, timedOut = false, exited = false, turnEndedNormal = false;
    let sawTurnEnd = false;
    let reportedDurationMs: number | undefined;
    let resolveDone!: () => void; const done = new Promise<void>((r) => { resolveDone = r; });
    let resolveExited!: () => void; const exitedPromise = new Promise<void>((r) => { resolveExited = r; });

    unsub = session.subscribeRaw((rec) => {
      if (rec.seq > lastSeenSeq) lastSeenSeq = rec.seq;
      const isRootAgent =
        (!explicitRootSessionId || rec.sessionId === session.rootSessionId) &&
        (!Array.isArray(rec.agentPath) || rec.agentPath.length === 0);
      if (rec.kind === 'response' && rec.body.status === 'exited') {
        if (!isRootAgent) { watchdog.onActivity({ nonFrame: true }); return; }
        watchdog.onRuntimeEvent?.('process_exited');
        exited = true;
        if (rec.body.signal) exitSignal = rec.body.signal;
        if (rec.body.failure) recordHarnessFailure(rec.body.failure, false);
        if (!aborted && rec.body.exitCode !== null && exitCode === 0) exitCode = rec.body.exitCode;
        if (!turnEndedNormal && !aborted) {
          if (params.turnAbort.signal.aborted && !timedOut && !watchdogTimedOutReason()) { aborted = true; exitCode = null; }
          else {
            exitCode = (rec.body.exitCode !== null && rec.body.exitCode !== 0) ? rec.body.exitCode : 1;
            if (!rec.body.failure && rec.body.signal) {
              const sigMsg = `process exited with signal ${rec.body.signal}`;
              pushErrorMessage(sigMsg);
              if (isDelegateDirect) { stderrBuf.push(sigMsg); evLogBuf.push({ type: 'error', message: sigMsg }); }
            }
          }
        }
        resolveExited(); resolveDone(); return;
      }
      const isProgressFrame =
        !isRootAgent ||
        (rec.kind === 'frame' &&
          (rec.frameType === 'agy-legacy/assistant_text' ||
            rec.events.some(
              (ev) =>
                ev.type === 'thinking_delta' ||
                (ev.type === 'text_delta' && !ev.provisional) ||
                ev.type === 'tool_started' ||
                ev.type === 'tool_updated' ||
                ev.type === 'tool_ended' ||
                ev.type === 'artifact_produced' ||
                ev.type === 'usage_updated',
            )));
      watchdog.onActivity({ setupOnly: !isProgressFrame, nonFrame: rec.kind !== 'frame' });
      if (rec.kind !== 'frame') return;
      workerLifecycle?.observeEvent(params.actor.id, rec);
      if (!isRootAgent) {
        if (promptDispatched && sawOurTurnStart && rec.events.some(ev => ev.type === 'usage_updated')) {
          sawTurnUsage = true;
          sawSubagentUsage = true;
        }
        return;
      }

      // Side-channel frames emitted strictly by `createAgyCliExecutorDriver` (distinct from real `agy/error` frames).
      if (rec.frameType === 'agy-legacy/assistant_text' && rec.native && typeof rec.native === 'object') {
        const text = (rec.native as { text?: unknown }).text;
        if (typeof text === 'string') {
          if (promptDispatched && sawOurTurnStart && text.trim().length > 0) sawSubstantiveTurnOutput = true;
          timingTracker?.markFirstStreamEvent(rec.receivedAt);
          cfg.onEmitStream?.({ type: 'text_delta', text });
        }
        return;
      }
      if (rec.frameType === 'agy-legacy/error' && rec.native && typeof rec.native === 'object') {
        const failure = (rec.native as { failure?: ClassifiedFailure }).failure;
        if (failure) recordHarnessFailure(failure, false);
        return;
      }

      const frameNative = rec.native && typeof rec.native === 'object'
        ? (rec.native as {
            exitCode?: number | null; postResultExit?: boolean; inputId?: string; timedOut?: boolean; durationMs?: number;
            spawnedAtMs?: number; readyAtMs?: number; acceptedAtMs?: number; measured?: boolean;
          })
        : null;
      const isPostResultExitFrame = rec.frameType === 'stream-json/turn_ended' && frameNative?.postResultExit === true;
      const frameInputId = typeof frameNative?.inputId === 'string' ? frameNative.inputId : undefined;
      const isMismatchedTurnEndFrame = Boolean(frameInputId !== undefined && frameInputId !== params.turnId);
      if (deferSpawnReadyUntilTurnReady && !isMismatchedTurnEndFrame) {
        if (rec.frameType === 'stream-json/turn_started' && typeof frameNative?.spawnedAtMs === 'number' && Number.isFinite(frameNative.spawnedAtMs)) {
          deferredSpawnFallbackAtMs = frameNative.spawnedAtMs;
        } else if (rec.frameType === 'stream-json/session_ready') {
          const readyAtMs = typeof frameNative?.readyAtMs === 'number' && Number.isFinite(frameNative.readyAtMs) ? frameNative.readyAtMs : rec.receivedAt;
          const measured = frameNative?.measured !== false;
          if (!sawDeferredSpawnReady) {
            sawDeferredSpawnReady = true;
            timingTracker?.markSpawnReady(readyAtMs, { measured });
            timingTracker?.markPromptDispatched(readyAtMs, { force: true });
          }
          return;
        } else if (rec.frameType === 'stream-json/prompt_accepted') {
          const acceptedAtMs = typeof frameNative?.acceptedAtMs === 'number' && Number.isFinite(frameNative.acceptedAtMs) ? frameNative.acceptedAtMs : rec.receivedAt;
          if (!sawDeferredSpawnReady) {
            sawDeferredSpawnReady = true;
            timingTracker?.markSpawnReady(acceptedAtMs, { measured: true });
          }
          timingTracker?.markPromptDispatched(acceptedAtMs, { force: true });
          return;
        }
      }
      let rejectedStaleTurnEnd = false;
      for (const ev of rec.events) {
        const context = trackContext(rec, ev);
        if (ev.type === 'turn_ended' && context.mismatched) {
          // A delayed completion from an older native turn must not settle the
          // current attempt or trigger the synthetic stream-json exit path.
          rejectedStaleTurnEnd = true;
          continue;
        }
        if (ev.type === 'turn_ended' && context.stale && context.active && sawTurnEnd) {
          rejectedStaleTurnEnd = true;
          continue;
        }
        if (ev.type === 'turn_started') {
          if (ev.inputId === params.turnId || (ev.inputId === undefined && promptDispatched && !awaitingSpontaneousEnd && !sawOurTurnStart)) {
            awaitingSpontaneousEnd = false;
            if (ev.inputId === params.turnId) sawExplicitTurnStart = true;
            if (!sawOurTurnStart) preTurnUsage = session.usage().value.withChildren;
            sawOurTurnStart = true;
          }
          else if (!sawOurTurnStart) awaitingSpontaneousEnd = true;
          continue;
        }
        const evInputId = ev.type === 'turn_ended' && 'inputId' in ev && typeof (ev as { inputId?: unknown }).inputId === 'string'
          ? (ev as { inputId: string }).inputId : frameInputId;
        const isMismatchedTurnEnd = Boolean(evInputId !== undefined && evInputId !== params.turnId);
        if (!sawOurTurnStart) {
          if (ev.type === 'turn_ended') {
            if (awaitingSpontaneousEnd) {
              awaitingSpontaneousEnd = false;
              if (!requireTurnStartedOnWarm && promptDispatched) {
                preTurnUsage = session.usage().value.withChildren;
                sawOurTurnStart = true;
              }
              // This terminal belongs to the spontaneous turn that was already
              // active when the prompt was queued. The queued prompt gets a
              // fresh context lifecycle even when ACP emits no turn_started.
              trackContext.activate();
              continue;
            }
            if (!promptDispatched || isPostResultExitFrame || isMismatchedTurnEnd) continue;
          } else continue;
        }
        if ((ev.type === 'turn_ended' || ev.type === 'compaction_updated') && isMismatchedTurnEnd) continue;
        if ((ev.type === 'compaction_updated' || ev.type === 'usage_updated') &&
            (!promptDispatched || context.stale || sawTurnEnd || isMismatchedTurnEnd)) {
          if (ev.type === 'usage_updated') {
            rejectedContext = true;
            if (promptDispatched && !isMismatchedTurnEnd && !context.mismatched) sawTurnUsage = true;
          }
          continue;
        }
        if (!isDelegateDirect) {
          params.trace?.cliEvent(ev, rec.receivedAt);
          watchdog.onRuntimeEvent?.(ev.type);
        }

        if (isDelegateDirect) {
          const delegateEv = { ...ev, seq: rec.seq, receivedAt: rec.receivedAt, sessionId: rec.sessionId, agentPath: rec.agentPath };
          cfg.onDelegateEvent?.(delegateEv);
          if (ev.type !== 'stderr_chunk') {
            evLogBuf.push(delegateEv as unknown as Record<string, unknown>);
          }
        }

        if (ev.type === 'session_opened') {
          capturedSessionId = ev.externalSessionId; cfg.onSessionId?.(ev.externalSessionId);
          // Prefer Claude's own init frame when host credentials were filtered before spawn.
          if (driver.continuationKey === 'claude') {
            const source = (rec.native as { apiKeySource?: unknown } | null)?.apiKeySource;
            if (source === 'none') observedBillingMode = 'subscription_estimated';
            if (source === 'ANTHROPIC_API_KEY') observedBillingMode = 'billed';
          }
        } else if (ev.type === 'thinking_delta') {
          if (promptDispatched && ev.text.trim().length > 0) sawSubstantiveTurnOutput = true;
          if (!isDelegateDirect) {
            timingTracker?.markFirstStreamEvent(rec.receivedAt);
            if (ev.text) { params.live.emitDelta('thinking', ev.text); cfg.onThinkingText?.(ev.text, rec.receivedAt); cfg.onEmitStream?.({ type: 'thinking_delta', text: ev.text }); }
            else { params.live.emit({ kind: 'status', text: 'running' }); cfg.onBumpStreamEvents?.(); }
          }
        } else if (ev.type === 'text_delta' && !ev.provisional) {
          if (promptDispatched && ev.text.trim().length > 0) sawSubstantiveTurnOutput = true;
          deltaBuf.push(ev.text);
          if (isDelegateDirect) currentSegmentBuf.push(ev.text);
          else { timingTracker?.markFirstStreamEvent(rec.receivedAt); params.live.emitDelta('token', ev.text, INTERNAL_WORKLOG_META); cfg.onEmitStream?.({ type: 'text_delta', text: ev.text }); }
        } else if (ev.type === 'tool_started') {
          if (promptDispatched) { sawSubstantiveTurnOutput = true; sawToolCall = true; }
          activity.start(ev.callId, ev.toolName, ev.input);
          deliverablesTracker?.onToolStarted(ev);
          if (isDelegateDirect) flushDelegateSegment();
          else {
            cfg.onToolStart?.(ev.toolName, ev.callId, formatAgyToolInputDetail(ev.toolName, ev.input), rec.receivedAt, resolveAgyToolInputSummary(ev.toolName, ev.input));
          }
        } else if (ev.type === 'tool_updated') {
          activity.update(ev.callId);
          deliverablesTracker?.onToolUpdated(ev);
          if (isDelegateDirect) {
            if (ev.input !== undefined) {
              attemptToolInputBackfillBySignal.get(params.turnAbort.signal)?.(ev.callId, ev.input);
            }
          } else {
            if (cfg.onToolUpdate) {
              cfg.onToolUpdate(ev.callId, ev.input, rec.receivedAt, ev.progress);
            } else {
              if (ev.progress) {
                params.live.emitDelta('tool_stdout', ev.progress, { ...(ev.callId ? { callId: ev.callId } : {}) });
              }
              params.live.emit({
                kind: 'status', text: 'running',
                meta: {
                  callId: ev.callId,
                  toolUpdated: true,
                  ...(ev.progress ? { progress: ev.progress } : {}),
                },
              });
            }
            cfg.onBumpStreamEvents?.();
          }
        } else if (ev.type === 'tool_ended') {
          if (promptDispatched) { sawSubstantiveTurnOutput = true; sawToolCall = true; }
          activity.end(ev.callId);
          deliverablesTracker?.onToolEnded(ev);
          if (isDelegateDirect) flushDelegateSegment();
          else {
            const outputExitCode = typeof ev.output?.exitCode === 'number' && Number.isFinite(ev.output.exitCode)
              ? ev.output.exitCode : (ev.output?.isError ? 1 : 0);
            cfg.onToolEnd?.(ev.toolName, ev.callId, formatAgyToolOutputDetail(ev.output), Boolean(ev.output?.isError), rec.receivedAt, outputExitCode);
          }
        } else if (ev.type === 'compaction_updated' && !isDelegateDirect) {
          const completion = completedNativeCompaction(ev);
          if (completion) { nativeCompaction = completion; cfg.onNativeCompaction?.(completion); }
          forwardDelegateEventToLive({ ...ev, ts: rec.receivedAt }, params.live);
        } else if (ev.type === 'usage_updated') {
          sawTurnUsage = true;
          sawRootUsage = true;
          const nativeBillingMode =
            rec.native && typeof rec.native === 'object'
              ? (rec.native as { billingMode?: unknown }).billingMode
              : undefined;
          if (nativeBillingMode === 'local_free') {
            if (observedBillingMode !== 'billed') observedBillingMode = 'local_free';
          } else if (nativeBillingMode === 'billed') {
            observedBillingMode = 'billed';
          } else if (nativeBillingMode === 'subscription_estimated' && observedBillingMode === undefined) {
            observedBillingMode = 'subscription_estimated';
          }
          const usageKind = ev.usageKind ?? ev.usage.usageKind;
          lastUsageKind = usageKind;
          // The folded session snapshot also contains rejected readings. Never
          // fall back to it after seeing stale data or a synthesized Codex total.
          const explicitNativeCtx = hasExplicitContextTokensInNativeFrame(rec.native);
          if (ev.stale || (rec.frameType === 'codex/turn.completed' && usageKind === 'turn_total' && !explicitNativeCtx)) {
            rejectedContext = true;
            continue;
          }
          if (
            usageKind === 'turn_total' &&
            (ev.usage.inputTokens > 0 ||
              ev.usage.outputTokens > 0 ||
              (ev.usage.cacheReadTokens ?? 0) > 0 ||
              (ev.usage.cacheWriteTokens ?? 0) > 0)
          ) {
            turnTotalUsageCount += 1;
          }
          observedContextWindow = validContextWindow(ev.contextWindow) ?? observedContextWindow;
          const rawAuthCtx = ev.contextTokens ?? ev.usage.contextTokens;
          const authCtx = typeof rawAuthCtx === 'number' && Number.isFinite(rawAuthCtx) && rawAuthCtx > 0 ? Math.floor(rawAuthCtx) : undefined;
          lastAuthoritativeCtx = authCtx;
          const rawRoot = session.usage().value.root;
          const skipDelta = usageKind !== 'step' && isCumulativeSessionUsage({
            usage: { ...rawRoot, ...(usageKind !== undefined ? { usageKind } : {}) }, rawCli, targetContinuationKey: driver.continuationKey,
          });
          const isResultFrame = rec.frameType === 'agy/result' || rec.frameType === 'claude/result';
          const isAuthEventCtx = typeof ev.contextTokens === 'number' && Number.isFinite(ev.contextTokens) && ev.contextTokens > 0 && !isResultFrame;
          let liveStepCtx: number | undefined;
          if ((usageKind === 'step' || usageKind === undefined) && !isResultFrame) {
            const ctxTok =
              authCtx ??
              (ev.usage.inputTokensIncludesCache === true
                ? Math.max(ev.usage.inputTokens, (ev.usage.cacheReadTokens ?? 0) + (ev.usage.cacheWriteTokens ?? 0))
                : ev.usage.inputTokens + (ev.usage.cacheReadTokens ?? 0) + (ev.usage.cacheWriteTokens ?? 0));
            if (Number.isFinite(ctxTok) && ctxTok > 0) {
              lastStepContextTokens = turnContextTokens = liveStepCtx = Math.floor(ctxTok);
              sawStepUsage = true;
              if (promptDispatched) sawSubstantiveTurnOutput = true;
            }
          } else if (usageKind === 'turn_total' && !sawStepUsage && (!skipDelta || explicitNativeCtx || isAuthEventCtx) && authCtx !== undefined) {
            lastStepContextTokens = turnContextTokens = authCtx;
            if (!isResultFrame) {
              liveStepCtx = authCtx;
              const isContextOnlyUpdate =
                isAuthEventCtx &&
                ev.usage.inputTokens === 0 &&
                ev.usage.outputTokens === 0 &&
                (ev.usage.cacheReadTokens ?? 0) === 0 &&
                (ev.usage.cacheWriteTokens ?? 0) === 0;
              if (isContextOnlyUpdate) sawStepUsage = true;
            }
          } else if (!sawStepUsage && (!skipDelta || explicitNativeCtx || isAuthEventCtx) && authCtx !== undefined) {
            turnContextTokens = authCtx;
            if (!isResultFrame) liveStepCtx = authCtx;
          } else if (!isResultFrame && isAuthEventCtx && authCtx !== undefined) {
            lastStepContextTokens = turnContextTokens = liveStepCtx = authCtx;
          }
          if (liveStepCtx !== undefined && liveStepCtx > 0) {
            if (authCtx !== undefined) {
              cfg.onStepContextTokens?.(liveStepCtx, context.messageId, observedContextWindow,
                rec.events.some(e => e.type === 'turn_ended') ? undefined : session.steer?.bind(session));
            } else {
              cfg.onLiveContextTokens?.(liveStepCtx, observedContextWindow);
            }
          } else if (isResultFrame && turnContextTokens !== undefined && turnContextTokens > 0) {
            cfg.onLiveContextTokens?.(turnContextTokens, observedContextWindow);
          }
        } else if (ev.type === 'stderr_chunk') {
          stderrBuf.push(ev.text);
        } else if (ev.type === 'turn_ended') {
          sawTurnEnd = true;
          if (ev.finalText !== undefined) {
            if (Buffer.byteLength(ev.finalText, 'utf8') > textMaxBytes) {
              const clamped = createBoundedTextBuffer(textMaxBytes);
              clamped.push(ev.finalText);
              resultText = clamped.toString();
            } else {
              resultText = ev.finalText;
            }
            resultTextFromSyntheticEnd = rec.frameType === 'stream-json/turn_ended';
            if (promptDispatched && ev.finalText.trim().length > 0) sawSubstantiveTurnOutput = true;
          }
          if (ev.outcome === 'completed') turnEndedNormal = true;
          else if (ev.outcome === 'cancelled') {
            const localAbort = params.turnAbort.signal.aborted || timedOut || Boolean(watchdogTimedOutReason());
            if (!localAbort && ev.failure) {
              if (exitCode === 0) exitCode = 1;
              if (isDelegateDirect) { recordStructuredFailure(ev.failure); stderrBuf.push(ev.failure.message); }
              else recordHarnessFailure(ev.failure, rec.frameType === 'stream-json/turn_ended');
            } else if (timedOut || watchdogTimedOutReason()) {
              if (exitCode === 0) exitCode = 1;
            } else { aborted = true; exitCode = null; }
          } else if (ev.outcome === 'failed') {
            if (exitCode === 0 || isDelegateDirect) exitCode = 1;
            if (ev.failure) {
              if (isDelegateDirect) { recordStructuredFailure(ev.failure); if (ev.failure.message) stderrBuf.push(ev.failure.message); }
              else recordHarnessFailure(ev.failure, rec.frameType === 'stream-json/turn_ended');
            }
          }
          resolveDone();
        }
      }
      if (rec.frameType === 'stream-json/turn_ended' && !isMismatchedTurnEndFrame && !rejectedStaleTurnEnd &&
          (sawOurTurnStart || (promptDispatched && !awaitingSpontaneousEnd && !isPostResultExitFrame)) && frameNative) {
        exited = true; resolveExited();
        if (frameNative.timedOut === true) timedOut = true;
        if (typeof frameNative.durationMs === 'number') reportedDurationMs = frameNative.durationMs;
        if (!aborted && frameNative.exitCode !== undefined) exitCode = frameNative.exitCode;
      }
    });

    const statusAfterSub = session.status();
    if (statusAfterSub.seq > lastSeenSeq) lastSeenSeq = statusAfterSub.seq;
    preTurnUsage = activeWarmHandle ? session.usage().value.withChildren : null;
    if (statusAfterSub.value.state === 'exited') {
      exited = true; if (!turnEndedNormal && !aborted) exitCode = 1; resolveExited(); resolveDone();
    } else if (activeWarmHandle && statusAfterSub.value.state === 'running') {
      awaitingSpontaneousEnd = true; sawOurTurnStart = false;
    }

    // A pending Codex turn/start has no native turn ID. Even abort() may
    // hang or return no_active_turn. Bound both dispatch and the terminal frame.
    const forced = Promise.withResolvers<null>();
    const requestStop = () => {
      if (abortGraceTimer) return;
      clearTimeout(timer);
      timedOut = timedOut || Boolean(watchdogTimedOutReason());
      abortGraceTimer = setTimeout(() => {
        aborted = !timedOut;
        exitCode = timedOut ? 1 : null;
        forced.resolve(null);
        resolveDone();
        forcedDisposal = session.dispose().catch(() => {});
      }, 1_000);
      void session.abort('stop').catch(() => {});
    };
    onTurnAbort = requestStop;
    cfg.onHandshakeAbortSetter?.(onTurnAbort);
    params.turnAbort.signal.addEventListener('abort', onTurnAbort, { once: true });
    if (cfg.timeoutMs && cfg.timeoutMs > 0) {
      timer = setTimeout(() => { timedOut = true; requestStop(); }, cfg.timeoutMs);
      timer.unref();
    }

    let promptRejectCode: string | undefined;
    const rejectPrompt = (code: string | undefined, message: string | undefined, failure?: ClassifiedFailure) => {
      promptRejectCode = code;
      promptDispatched = false;
      sawSubstantiveTurnOutput = false;
      if (code === 'cancelled' && !timedOut && !watchdogTimedOutReason()) { aborted = true; exitCode = null; }
      else {
        exitCode = 1;
        const alreadyRecorded = Boolean(failure && structuredFailure?.kind === failure.kind && structuredFailure?.message === failure.message);
        if (failure) {
          if (isDelegateDirect) {
            recordStructuredFailure(failure);
          } else if (!alreadyRecorded) {
            recordHarnessFailure(failure, false);
          }
        }
        const errMsg = message ?? failure?.message ?? 'prompt rejected';
        if (!alreadyRecorded) {
          if (!failure || isDelegateDirect) pushErrorMessage(errMsg);
          if (isDelegateDirect) {
            stderrBuf.push(errMsg);
            evLogBuf.push({
              type: 'error',
              message: errMsg,
              ...(failure?.code ? { code: failure.code } : {}),
              ...(failure?.httpStatus !== undefined ? { httpStatus: failure.httpStatus } : {}),
            });
          }
        }
      }
      resolveDone();
    };

    await prewarmInboxVideoKeyframes(params.peekedInbox, params.actor, childEnv.LEAF_UPLOADS_DIR);
    const imageUrls = inboxImageUrls(params.peekedInbox, params.actor, childEnv.LEAF_UPLOADS_DIR, childEnv.LEAF_ATTACHMENTS_DIR);
    using uploads = await oarUploadImages(session.driverId, imageUrls, childEnv, cwd, undefined, params.turnAbort.signal);
    if (params.turnAbort.signal.aborted || timedOut) {
      const isTimedOut = Boolean(watchdogTimedOutReason()) || timedOut;
      aborted = !isTimedOut; timedOut = isTimedOut; exitCode = isTimedOut ? 1 : null;
      const exitedNow = exited || session.status().value.state === 'exited';
      retainedProcessExited = exitedNow;
      if (!forcedDisposal && !isTimedOut && activeWarmHandle && workerLifecycle && !cfg.isHandshake && !cfg.isOneShot &&
          session.capabilities.supportsPersistentSession && !exitedNow) {
        workerLifecycle.attachSessionHandle(params.actor.id, activeWarmHandle, { afterSeq: lastSeenSeq, turnId: params.turnId, leaseEpoch: params.leaseEpoch });
        shouldRetainSession = !activeWarmHandle.isExited();
        retainedSessionHandle = shouldRetainSession ? activeWarmHandle : null;
        retainedProcessExited = !shouldRetainSession;
      }
      return makeResult({ exitCode, exitSignal, aborted, timedOut, error: errorMessages.join('\n') || undefined, usedWarmHandle: Boolean(activeWarmHandle), capturedSessionId: session.externalSessionId ?? capturedSessionId, retainedSessionHandle, retainedProcessExited });
    }

    const prePromptCheck = cfg.verifyPreDispatch?.();
    if (prePromptCheck && !prePromptCheck.ok) {
      return makeResult({
        exitCode: null, aborted: true, error: prePromptCheck.reason, preDispatchAbortReason: prePromptCheck.reason,
        usedWarmHandle: Boolean(activeWarmHandle), capturedSessionId: null,
        promptDispatched: false, sawSubstantiveTurnOutput: false,
        retainedSessionHandle: null, retainedProcessExited: false,
      });
    }

    if (!deferSpawnReadyUntilTurnReady) {
      timingTracker?.markPromptDispatched();
    } else {
      deferredSpawnFallbackAtMs = Date.now();
    }
    const useAfterTurnDelivery = Boolean(activeWarmHandle && !exited && (awaitingSpontaneousEnd || session.status().value.state === 'running'));
    if (useAfterTurnDelivery && !awaitingSpontaneousEnd) { awaitingSpontaneousEnd = true; sawOurTurnStart = false; }
    if (!useAfterTurnDelivery && !awaitingSpontaneousEnd && !requireTurnStartedOnWarm) {
      preTurnUsage = session.usage().value.withChildren;
      sawOurTurnStart = true;
    }
    if (activateContextOnPrompt) trackContext.activate();
    promptDispatched = true;
    if (!exited) {
      watchdog.onRuntimeEvent?.('prompt_pending', session.driverId);
      const promptInput = {
        inputId: params.turnId, signal: params.turnAbort.signal, ...uploads.prompt(cfg.attemptPrompt),
      };
      const recordDispatch = () => params.trace?.cli(
        promptInput.text, cfg.model ?? params.actor.model ?? cfg.rawCli, cfg.resumeSid ? 'resume' : 'main',
        { artifacts: promptInput.artifacts, effort: cfg.effort },
      );
      recordDispatch();
      if (useAfterTurnDelivery) {
        const dRes = await Promise.race([session.deliver({ ...promptInput, when: 'after_turn' }), forced.promise]);
        if (dRes?.landed === 'rejected') {
          const dFailure = 'failure' in dRes ? (dRes as { failure?: ClassifiedFailure }).failure : undefined;
          rejectPrompt(dRes.code, dRes.message, dFailure);
        }
      } else {
        let pRes = await Promise.race([session.prompt(promptInput), forced.promise]);
        if (!isDelegateDirect && activeWarmHandle && pRes && !pRes.ok && isTurnAlreadyActiveFailure({ code: pRes.code, text: pRes.message }) && !timedOut && !params.turnAbort.signal.aborted && !exited && session.status().value.state !== 'exited') {
          await new Promise<void>((r) => { const t = setTimeout(r, 120); t.unref?.(); });
          const preRetryPromptCheck = cfg.verifyPreDispatch?.();
          if (preRetryPromptCheck && !preRetryPromptCheck.ok) {
            return makeResult({
              exitCode: null, aborted: true, error: preRetryPromptCheck.reason, preDispatchAbortReason: preRetryPromptCheck.reason,
              usedWarmHandle: Boolean(activeWarmHandle), capturedSessionId: null,
              promptDispatched: false, sawSubstantiveTurnOutput: false,
              retainedSessionHandle: null, retainedProcessExited: false,
            });
          }
          if (!timedOut && !params.turnAbort.signal.aborted && !exited && session.status().value.state !== 'exited') {
            recordDispatch();
            pRes = await Promise.race([session.prompt(promptInput), forced.promise]);
          }
        }
        if (pRes && !pRes.ok) rejectPrompt(pRes.code, pRes.message, pRes.failure);
      }
      if (!forcedDisposal) watchdog.onRuntimeEvent?.('prompt_settled');
    }
    await done;
    clearTimeout(abortGraceTimer);
    clearTimeout(timer);
    params.turnAbort.signal.removeEventListener('abort', onTurnAbort);
    if (!sawDeferredSpawnReady) {
      sawDeferredSpawnReady = true;
      const fallbackTs = deferredSpawnFallbackAtMs ?? Date.now();
      timingTracker?.markSpawnReady(fallbackTs, { measured: false });
      timingTracker?.markPromptDispatched(fallbackTs, { force: true });
    }

    const persistent = Boolean(session.capabilities.supportsPersistentSession);
    // A result frame may precede the final process status (including a late failure).
    // Per-turn stream drivers keep the SPI open, so join their child directly.
    if (sawTurnEnd && !persistent && !forcedDisposal && !timedOut && !exited && !watchdogTimedOutReason()) {
      const pending = whenTurnExited ? Promise.race([exitedPromise, whenTurnExited()]) : exitedPromise;
      await waitForCloseBounded(pending, 750);
    }

    capturedSessionId = session.externalSessionId ?? capturedSessionId;
    const exitedNow = exited || session.status().value.state === 'exited';
    retainedProcessExited = exitedNow;

    // 4. Only a completed turn or a cooperative stop can leave a reusable session.
    const canRetainWarmSession = persistent && !forcedDisposal && cfg.homeIsolation?.mode !== 'ephemeral' &&
      !discoveryTurn && Boolean(workerLifecycle) && !cfg.isHandshake && !cfg.isOneShot && !exitedNow;
    const isPostEndCutoffAbort =
      typeof params.turnAbort.signal.reason === 'string' &&
      params.turnAbort.signal.reason.trim() === CTX_POST_END_CUTOFF_REASON;
    const intReason = canRetainWarmSession && cfg.allowCooperativeInterruptRetention
      ? (cfg.stepInterrupt?.wasTriggered() ? cfg.stepInterrupt.getReason()?.trim() : undefined) || params.getInterrupted?.()?.reason?.trim() || (typeof params.turnAbort.signal.reason === 'string' ? params.turnAbort.signal.reason.trim() : '')
      : '';
    const isCooperativeStage2Interrupt =
      canRetainWarmSession && Boolean(cfg.allowCooperativeInterruptRetention) && aborted && !timedOut && !watchdogTimedOutReason() &&
      !accountFatal && exitCode === null && errorMessages.length === 0 && session.status().value.state === 'idle' &&
      (isUserStopInterruptReason(intReason) || isIntentionalPreemptionInterruptReason(intReason) || isPostEndCutoffAbort);
    const turnHealthyForWarmRetention =
      canRetainWarmSession && !timedOut && !watchdogTimedOutReason() && !accountFatal &&
      ((exitCode === 0 && !aborted && (!params.turnAbort.signal.aborted || isPostEndCutoffAbort) && turnEndedNormal) || isCooperativeStage2Interrupt);

    if (workerLifecycle && turnHealthyForWarmRetention) {
      const ownedLeaseProxy = warmLeaseProxy;
      let releaseWarmLease: (() => Promise<void>) | null = null;
      let exitLeaseUnsub: (() => void) | null = null;
      let warmLeaseReleasePromise: Promise<void> | null = null;
      const releaseWarmLeaseOnce = (): Promise<void> => {
        if (exitLeaseUnsub) { const fn = exitLeaseUnsub; exitLeaseUnsub = null; try { fn(); } catch {} }
        if (!warmLeaseReleasePromise) {
          const fn = releaseWarmLease; releaseWarmLease = null;
          warmLeaseReleasePromise = fn ? fn().catch(() => {}) : Promise.resolve();
        }
        return warmLeaseReleasePromise;
      };
      let warmLeaseOk = true;
      if (!activeWarmHandle && cfg.acquirePersistentWarmLease) {
        try { releaseWarmLease = await cfg.acquirePersistentWarmLease(); } catch { releaseWarmLease = null; }
        if (!releaseWarmLease) warmLeaseOk = false;
      }
      // Re-check process liveness AFTER awaiting acquirePersistentWarmLease().
      // If the child exited during the async lease window, abort retention, release the lease,
      // and let outer `finally` close `warmLeaseProxy` and dispose `disposeSession`.
      const exitedAfterWarmLease = exited || session.status().value.state === 'exited';
      if (exitedAfterWarmLease) {
        retainedProcessExited = true;
        warmLeaseOk = false;
        await releaseWarmLeaseOnce();
      }
      if (warmLeaseOk) {
        let closeProcessPromise: Promise<void> | null = null;
        const closeProcessOnce = (): Promise<void> => {
          if (!closeProcessPromise) {
            closeProcessPromise = (async () => {
              try {
                await ownedLeaseProxy?.close().catch(() => {});
                await session.dispose().catch(() => {});
              } finally {
                await releaseWarmLeaseOnce();
              }
            })();
          }
          return closeProcessPromise;
        };
        if (!activeWarmHandle) {
          exitLeaseUnsub = session.subscribeRaw((rec) => {
            if (rec.kind === 'response' && rec.body.status === 'exited' && (!Array.isArray(rec.agentPath) || rec.agentPath.length === 0)) {
              void closeProcessOnce();
            }
          }, { afterSeq: lastSeenSeq });
        }
        retainedSessionHandle = activeWarmHandle ?? ({
          driverId: cfg.retainedDriverId, continuationKey: cfg.retainedContinuationKey, runtimeId: localRuntime?.id ?? null,
          worktreeRoot, model: cfg.model ?? null, effort: cfg.effort ?? null, subagents: cfg.subagents ?? null,
          sandboxMode: cfg.retainedSandboxMode ?? security.sandboxMode, permissionMode: security.permissionMode,
          envFingerprint: currentEnvFingerprint,
          reauthEpoch: cfg.reauthEpoch ?? null,
          compactBoundary: cfg.compactBoundary ?? null, compactSeq: cfg.compactSeq ?? null,
          hasRootToken: cfg.hasRootToken, rootTokenExpiresAtMs: cfg.rootTokenExpiresAtMs,
          supportsPerTurnEnv: Boolean(updateTurnEnvFn), supportsPerTurnLeaseProxy: Boolean(ownedLeaseProxy?.proxy),
          leaseProxySocketPath: activeDirectProxySock ?? (ownedLeaseProxy?.proxy ? (ownedLeaseProxy.proxySocketPath ?? ownedLeaseProxy.runtimeEnv.LEAF_CTX_PROXY_SOCK ?? null) : null),
          emitsTurnStarted: sawExplicitTurnStart || Boolean(updateTurnEnvFn),
          ...(updateTurnEnvFn ? { updateTurnEnv: updateTurnEnvFn } : {}),
          ...(updateTurnLeaseProxyFn ? { updateTurnLeaseProxy: updateTurnLeaseProxyFn } : {}),
          get pid() { return session.pid ?? null; },
          get externalSessionId() { return session.externalSessionId ?? capturedSessionId; },
          session,
          isExited: () => exited || session.status().value.state === 'exited',
          getActiveBackgroundTasks: () => session.status().value.activeBackgroundTasks,
          subscribeRaw: (observer, subOpts) => session.subscribeRaw((rec) => observer(rec), subOpts),
          abortTurn: async (reason = 'stop') => { await session.abort(reason); },
          stopTask: async (taskId: string) => (await session.stopTask(taskId)).ok,
          closeProcess: closeProcessOnce,
        } as PersistentCliSessionHandle);
        try {
          workerLifecycle.attachSessionHandle(params.actor.id, retainedSessionHandle, { afterSeq: lastSeenSeq, turnId: params.turnId, leaseEpoch: params.leaseEpoch });
          shouldRetainSession = !exited && session.status().value.state !== 'exited';
          if (!shouldRetainSession) {
            retainedProcessExited = true;
            retainedSessionHandle = null;
          }
        } finally {
          if (!shouldRetainSession && !activeWarmHandle) await releaseWarmLeaseOnce();
        }
      }
    }

    // 5. Unified final usage & primary text computation.
    const computeFinalUsage = (): DelegateUsage | undefined => {
      if (!disposeSession || (!sawTurnUsage && !(isDelegateDirect && !activeWarmHandle))) return undefined;
      const delta = resolveTurnUsageDelta();
      if (!delta) return undefined;
      const { base, effKind, skipDelta } = delta;
      const rawRootCtx = !rejectedContext && !skipDelta && typeof base.contextTokens === 'number' && Number.isFinite(base.contextTokens) && base.contextTokens > 0 ? Math.floor(base.contextTokens) : undefined;
      const warmSubagentRootCtx =
        !rejectedContext &&
        !sawRootUsage &&
        sawSubagentUsage &&
        activeWarmHandle &&
        typeof preTurnUsage?.contextTokens === 'number' &&
        Number.isFinite(preTurnUsage.contextTokens) &&
        preTurnUsage.contextTokens > 0
          ? Math.floor(preTurnUsage.contextTokens)
          : undefined;
      const singleStepTurnTotalCtx =
        !rejectedContext &&
        !skipDelta &&
        effKind === 'turn_total' &&
        !sawToolCall &&
        !sawSubagentUsage &&
        turnTotalUsageCount <= 1 &&
        base.inputTokens > 0
          ? Math.floor(
              base.inputTokensIncludesCache === true
                ? Math.max(base.inputTokens, (base.cacheReadTokens ?? 0) + (base.cacheWriteTokens ?? 0))
                : base.inputTokens + (base.cacheReadTokens ?? 0) + (base.cacheWriteTokens ?? 0),
            )
          : undefined;
      const resolvedCtx =
        turnContextTokens ??
        (!skipDelta ? lastAuthoritativeCtx : undefined) ??
        rawRootCtx ??
        warmSubagentRootCtx ??
        singleStepTurnTotalCtx;
      return {
        inputTokens: base.inputTokens, outputTokens: base.outputTokens,
        ...(base.thinkingTokens ? { thinkingTokens: base.thinkingTokens } : {}),
        ...(base.cacheReadTokens ? { cacheReadTokens: base.cacheReadTokens } : {}),
        ...(base.cacheWriteTokens ? { cacheWriteTokens: base.cacheWriteTokens } : {}),
        ...(base.totalTokens ? { totalTokens: base.totalTokens } : {}),
        ...(resolvedCtx !== undefined && resolvedCtx > 0 ? { contextTokens: resolvedCtx } : {}),
        ...(typeof base.inputTokensIncludesCache === 'boolean'
          ? { inputTokensIncludesCache: base.inputTokensIncludesCache }
          : {}),
        ...(effKind !== undefined ? { usageKind: effKind } : {}),
        ...(base.costCents !== undefined ? { costCents: base.costCents } : {}),
        ...(observedBillingMode !== undefined ? { billingMode: observedBillingMode } : {}),
      };
    };
    const usage = computeFinalUsage();

    const primaryText = isDelegateDirect
      ? (() => {
          const trailing = currentSegmentBuf.toString();
          const segText = sawToolBoundary ? (trailing.trim().length > 0 ? trailing : lastNonEmptySegment || deltaBuf.toString()) : deltaBuf.toString();
          return resultText !== undefined && !(resultTextFromSyntheticEnd && sawToolBoundary && segText.trim().length > 0) ? resultText : segText || resultText || '';
        })()
      : (nonEmpty(resultText) ?? nonEmpty(deltaBuf.toString()) ?? '');

    // A warm snapshot may still describe the previous turn. A stale frame can also
    // seed a window that the fold carries into later frames with no window of their own.
    if (observedContextWindow === undefined && !activeWarmHandle && !rejectedContext) {
      const snapshot = session.contextUsage?.().value;
      if (!snapshot?.stale) observedContextWindow = validContextWindow(snapshot?.window);
    }

    return makeResult({
      exitCode, exitSignal, aborted, timedOut, durationMs: reportedDurationMs ?? (Date.now() - startedAt),
      error: errorMessages.join('\n') || undefined, ...(promptRejectCode ? { promptRejectCode } : {}),
      usedWarmHandle: Boolean(activeWarmHandle), capturedSessionId, usage, sawStepUsage,
      lastStepContextTokens: isDelegateDirect ? (turnContextTokens ?? 0) : lastStepContextTokens,
      ...(observedContextWindow !== undefined ? { contextWindowTokens: observedContextWindow } : {}),
      promptDispatched, sawSubstantiveTurnOutput,
      primaryText, retainedSessionHandle, retainedProcessExited,
    });
  } catch (err) {
    if (sawTurnUsage && disposeSession) {
      const delta = resolveTurnUsageDelta();
      if (delta) {
        cfg.onUnreturnedUsage?.({ ...delta.base, ...(delta.effKind !== undefined ? { usageKind: delta.effKind } : {}) }, disposeSession.externalSessionId ?? capturedSessionId);
      }
    }
    throw err;
  } finally {
    activity.dispose();
    clearTimeout(abortGraceTimer);
    cfg.onHandshakeAbortSetter?.(null);
    if (onTurnAbort) params.turnAbort.signal.removeEventListener('abort', onTurnAbort);
    if (timer) clearTimeout(timer);
    if (unsub) try { unsub(); } catch {}
    // Exception-safe lease clear between turns so idle/retained handles hold no active lease.
    try { updateTurnLeaseProxyFn?.(null); } catch {}
    if (updateTurnEnvFn) {
      try {
        const activeProxySock = activeWarmHandle?.leaseProxySocketPath ?? activeDirectProxySock ?? (warmLeaseProxy?.proxy ? (warmLeaseProxy.proxySocketPath ?? warmLeaseProxy.runtimeEnv.LEAF_CTX_PROXY_SOCK ?? null) : null);
        const proxyActive = effectiveForceStripKernelSocket || Boolean(activeProxySock || activeWarmHandle?.supportsPerTurnLeaseProxy || warmLeaseProxy?.proxy || updateTurnLeaseProxyFn);
        const idleEnv = sanitizeProxyTurnEnv(childEnv, activeProxySock, proxyActive);
        delete idleEnv.LEAF_TURN_ID; delete idleEnv.LEAF_LEASE_EPOCH;
        updateTurnEnvFn(idleEnv);
      } catch {}
    }
    if (!shouldRetainSession || !disposeSession?.capabilities.supportsPersistentSession ||
        disposeSession.status().value.state === 'exited') {
      if (activeWarmHandle) await evictAbandonedWarm(activeWarmHandle);
      else {
        await warmLeaseProxy?.close().catch(() => {});
        if (forcedDisposal) await waitForCloseBounded(forcedDisposal);
        else await disposeSession?.dispose().catch(() => {});
      }
    }
    await deliverablesTracker?.flush();
  }
}

export interface DirectDelegateAttemptInput {
  readonly params: DelegateTurnParams; readonly rawCli: string;
  readonly delegateModel?: string; readonly effort?: AgyEffortLevel; readonly subagents?: boolean;
  readonly effectiveSandboxMode?: HarnessSandboxMode; readonly strictIsolationPolicy?: boolean;
  readonly additionalWritableDirs?: readonly string[];
  readonly workerLifecycle?: PersistentWorkerLifecycleManager; readonly reusableWarmHandle: PersistentCliSessionHandle | null;
  readonly wtInfo: { worktreeRoot: string; delegateCwd: string; writeScope?: string[] };
  readonly env: NodeJS.ProcessEnv; readonly runtimeEnv: NodeJS.ProcessEnv; readonly localRuntime: LocalRuntimeConfig | null;
  readonly reauthEpoch?: number | null;
  readonly timeoutMs?: number; readonly seedHomeDir?: string; readonly ephemeralHome?: boolean; readonly upstreamProxyUrl?: string;
  readonly compactBoundary?: string; readonly compactSeq?: number; readonly hasRootToken: boolean; readonly rootTokenExpiresAtMs: number | null;
  readonly resumeSid: string | null; readonly attemptPrompt: string; readonly attemptStartedAt: number;
  readonly watchdog: TurnWatchdogHandle; readonly stepInterrupt?: StepBoundaryInterruptController; readonly watchdogTimedOutReason: () => string | null; readonly timingTracker?: TurnTimingTracker;
  readonly registry: { resolve(id: string): HarnessDriver | undefined };
  readonly resolveSecurity: (drv: HarnessDriver) => { readonly sandboxMode: HarnessSandboxMode; readonly permissionMode: RuntimePermissionMode };
  readonly onDelegateEvent: (ev: unknown) => void; readonly onStepContextTokens?: HarnessAttemptContextGuard['onStepContextTokens'];
  readonly onLiveContextTokens?: (contextTokens: number, contextWindowTokens?: number) => void; readonly onSessionId?: (sessionId: string | null) => void;
  readonly onNativeCompaction?: (event: { id?: string }) => void;
  readonly onUnreturnedUsage?: (usage: DelegateUsage | undefined, ownerSid: string | null) => void;
  readonly verifyPreDispatch?: PreDispatchVerifier;
}

export interface DirectDelegateAttemptOutcome {
  readonly result: DelegateExecutionResult;
  readonly retainedSessionHandle: PersistentCliSessionHandle | null;
  readonly retainedProcessExited: boolean;
  readonly sawStepUsage: boolean;
  readonly lastStepContextTokens: number;
  readonly contextWindowTokens?: number;
  readonly promptDispatched: boolean;
  readonly sawSubstantiveTurnOutput: boolean;
  readonly lastPromptRejectCode?: string;
  readonly structuredFailure?: StructuredTurnFailure | null;
  readonly preDispatchAbortReason?: PreDispatchAbortReason;
}

/** Unsandboxed direct `@leaf/harness` delegate attempt parameterized onto `runDirectHarnessAttempt`. */
export async function runDirectHarnessDelegateAttempt(input: DirectDelegateAttemptInput): Promise<DirectDelegateAttemptOutcome> {
  const { params, rawCli, wtInfo, env, runtimeEnv, localRuntime, seedHomeDir, ephemeralHome, upstreamProxyUrl } = input;
  const drvLookup =
    (rawCli === 'agy' || rawCli === 'agy-cli') &&
    (env.LEAF_HARNESS_DRIVER?.trim().toLowerCase() === 'agy-stream-json' ||
      runtimeEnv.LEAF_HARNESS_DRIVER?.trim().toLowerCase() === 'agy-stream-json')
      ? 'agy-stream-json'
      : rawCli;
  const drv = input.registry.resolve(drvLookup) ?? new AgyStreamJsonDriver({ id: rawCli, bin: rawCli, defaultEnv: {} });
  const preserveLocalAmbient = allowsLocalAmbientCliEnv(env, {
    sandboxed: input.strictIsolationPolicy === true || input.effectiveSandboxMode === 'read_only',
    isolated: Boolean(seedHomeDir || ephemeralHome),
  });
  const sanitizedHostEnv: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) continue;
    if (
      isSensitiveHostDaemonEnvKey(k, { preserveAmbientProviderKeys: preserveLocalAmbient }) ||
      (!preserveLocalAmbient && isLocalCliProviderEnvKey(k))
    ) {
      continue;
    }
    sanitizedHostEnv[k] = v;
  }
  const localEnv = applyWorkerEnvHygiene(
    { ...sanitizedHostEnv, ...runtimeEnv },
    { actorId: params.actor.id, baseTmpDir: env.LEAF_WORKER_TMP_ROOT, preserveAmbientProviderKeys: preserveLocalAmbient },
  );
  const kernelSockPath = localEnv.LEAF_KERNEL_SOCK?.trim() || params.client.socketPath?.trim() || env.LEAF_KERNEL_SOCK?.trim() || '';
  const rawPreProxy = localEnv.LEAF_CTX_PROXY_SOCK?.trim() || '';
  if (rawPreProxy) {
    const trusted = resolveTrustedPreconfiguredProxySocket(rawPreProxy, {
      expectedDir: env.LEAF_CTX_PROXY_DIR?.trim() || undefined,
      forbiddenPaths: [kernelSockPath, env.LEAF_KERNEL_SOCK?.trim() || ''].filter(Boolean),
      env,
    });
    if (trusted) localEnv.LEAF_CTX_PROXY_SOCK = trusted; else delete localEnv.LEAF_CTX_PROXY_SOCK;
  }
  delete localEnv.LEAF_KERNEL_SOCK;
  delete localEnv.LEAF_KERNEL_AUTH_TOKEN;
  delete localEnv.LEAF_ROOT_TOKEN_SECRET;

  const trimmedActorId = params.actor.id.trim();
  // The user's profile must never enter the recursive seed or slot writeback paths.
  const isAgy = parseCanonicalCliDriverName(rawCli) === 'agy';
  let homeIsolation: HomeIsolationOptions | undefined;
  if (isAgy && !seedHomeDir) {
    homeIsolation = localAgyHomeIsolation({
      env, dbPath: params.dbPath ?? params.store.dbPath, actorId: trimmedActorId,
      runtimeId: localRuntime?.id, ephemeral: ephemeralHome, sandboxed: input.strictIsolationPolicy,
    });
  } else if (ephemeralHome === true || seedHomeDir) {
    const shared = {
      actorId: trimmedActorId, seedHomeDir, seedSkipFilePatterns: [/^last_conversations\.json$/i],
      ...(isAgy ? { applyAgyIsolationConfig: true } : {}),
    };
    homeIsolation = ephemeralHome === true || !trimmedActorId
      ? { ...shared, mode: 'ephemeral', ephemeralRootDir: resolveEphemeralHomeRoot(env, { avoidDevShm: rawCli === 'codex' }), slotId: localRuntime?.id }
      : { ...shared, mode: 'persistent', persistentRootDir: resolvePersistentDelegateHomeRoot(env), slotId: localRuntime ? `${rawCli}-${localRuntime.id}` : rawCli, refreshSeedCredentials: true, trackActiveLease: true };
  }
  if (homeIsolation && !(homeIsolation.agyLoginDir && homeIsolation.agyHostEnv)) {
    if (!runtimeEnv.CODEX_HOME) delete localEnv.CODEX_HOME;
    if (!runtimeEnv.CLAUDE_CONFIG_DIR) delete localEnv.CLAUDE_CONFIG_DIR;
    if (!runtimeEnv.KIMI_CODE_HOME) delete localEnv.KIMI_CODE_HOME;
    if (!runtimeEnv.PI_CODING_AGENT_DIR) delete localEnv.PI_CODING_AGENT_DIR;
    if (!runtimeEnv.OAR_PI_AGENT_DIR) delete localEnv.OAR_PI_AGENT_DIR;
    if (!runtimeEnv.OPENCODE_CONFIG_DIR) delete localEnv.OPENCODE_CONFIG_DIR;
  }
  if (upstreamProxyUrl) {
    localEnv.HTTP_PROXY = localEnv.HTTPS_PROXY = localEnv.ALL_PROXY = localEnv.http_proxy = localEnv.https_proxy = localEnv.all_proxy = upstreamProxyUrl;
    localEnv.NO_PROXY = localEnv.no_proxy = '127.0.0.1,localhost';
  }

  const isReadOnlyScope = Array.isArray(wtInfo.writeScope) && wtInfo.writeScope.length === 0;
  const rawSec = input.resolveSecurity(drv);
  const delegateSecurity = isReadOnlyScope && rawSec.sandboxMode !== 'read_only'
    ? { sandboxMode: 'read_only' as const, permissionMode: rawSec.permissionMode === 'full_access' ? ('auto' as const) : rawSec.permissionMode }
    : rawSec;

  const persistentActorHomeDir =
    homeIsolation?.mode === 'persistent'
      ? resolvePersistentHomePath({
          persistentRootDir: homeIsolation.persistentRootDir,
          slotId: homeIsolation.slotId,
          actorId: homeIsolation.actorId,
        }).homeDir
      : null;
  const credSlotId = localRuntime?.id ?? null;
  const lockSlotId = credSlotId ?? rawCli;
  const onWriteback = async () => {
    if (credSlotId && input.workerLifecycle) {
      await input.workerLifecycle
        .hibernateIdleSlotSessions(credSlotId, { excludeActorId: params.actor.id, cliFamily: rawCli })
        .catch(() => {});
    }
  };
  if (seedHomeDir && homeIsolation?.mode === 'ephemeral') {
    homeIsolation = {
      ...homeIsolation,
      ephemeralCredentials: {
        dbPath: resolveSlotCredentialLockBase({ dbPath: params.store.dbPath, env, seedHomeDir }),
        slotId: lockSlotId,
        credentialSyncPaths: resolveCredentialSyncPaths(localRuntime?.credentialSyncPaths, env, rawCli),
        onWriteback,
      },
    };
  }
  let delegatePreTurnActorSnaps: Map<string, CredentialFileSnapshot> | undefined;
  let delegatePreTurnSeedSnaps: Map<string, CredentialFileSnapshot> | undefined;
  let preSyncedUnderLock = false;
  if (seedHomeDir && persistentActorHomeDir && homeIsolation?.mode === 'persistent') {
    const lockBase = resolveSlotCredentialLockBase({
      dbPath: params.store.dbPath,
      env,
      seedHomeDir,
    });
    await withSlotCredentialLock(lockBase, lockSlotId, async () => {
      const credOpts = {
        credentialSyncPaths: localRuntime?.credentialSyncPaths,
        agentType: rawCli,
        env,
      };
      let seedIsDir = false;
      try {
        seedIsDir = fs.statSync(seedHomeDir).isDirectory();
      } catch (err) {
        const code = getErrnoCode(err);
        if (code !== 'ENOENT' && code !== 'ENOTDIR') throw err;
      }
      try {
        if (seedIsDir && fs.existsSync(persistentActorHomeDir)) {
          writebackSlotCredentialsFromActorHome(persistentActorHomeDir, seedHomeDir, { ...credOpts, requireNewerTimestamp: true });
        }
      } catch {
        // Best-effort pre-seed writeback
      }
      // Perform persistent home seeding & seed->actor credential refresh INSIDE
      // `withSlotCredentialLock` BEFORE sampling pre-turn baseline snapshots, and align mtime via
      // `syncSlotCredentialsToActorHome` (including on warm-handle reuse, which skips `driver.open`).
      if (seedIsDir) {
        if (!input.reusableWarmHandle || !fs.existsSync(persistentActorHomeDir)) {
          const seeded = await prepareSeededHome({
            ...homeIsolation,
            refreshSeedCredentials: true,
            trackActiveLease: false,
            baseEnv: localEnv,
          });
          await seeded.cleanup().catch(() => {});
        }
        syncSlotCredentialsToActorHome(seedHomeDir, persistentActorHomeDir, credOpts);
        preSyncedUnderLock = true;
      }
      delegatePreTurnSeedSnaps = snapshotSlotCredentialFiles(seedHomeDir, credOpts);
      delegatePreTurnActorSnaps = fs.existsSync(persistentActorHomeDir)
        ? snapshotSlotCredentialFiles(persistentActorHomeDir, credOpts)
        : new Map(delegatePreTurnSeedSnaps);
    });
  }

  // Once seed->actor sync has completed under `withSlotCredentialLock`, omit `seedHomeDir` from
  // `driver.open`'s `homeIsolation` so `driver.open` acquires the persistent lease without
  // re-reading `seedHomeDir` outside the lock or clobbering aligned credential mtimes.
  const effectiveHomeIsolation: HomeIsolationOptions | undefined =
    preSyncedUnderLock && homeIsolation?.mode === 'persistent'
      ? {
          mode: 'persistent',
          persistentRootDir: homeIsolation.persistentRootDir,
          slotId: homeIsolation.slotId,
          actorId: homeIsolation.actorId,
          refreshSeedCredentials: false,
          applyAgyIsolationConfig: homeIsolation.applyAgyIsolationConfig,
          trackActiveLease: homeIsolation.trackActiveLease,
        }
      : homeIsolation;

  let out: DirectHarnessAttemptResult;
  try {
    out = await runDirectHarnessAttempt({
      mode: 'delegate-direct', driver: drv, rawCli, model: input.delegateModel, effort: input.effort,
      subagents: input.subagents, cwd: wtInfo.delegateCwd, worktreeRoot: wtInfo.worktreeRoot,
      env, childEnv: localEnv, kernelSockPath, forceStripKernelSocket: true, requireProxyWhenKernelSock: true,
      homeIsolation: effectiveHomeIsolation, security: delegateSecurity,
      ...(input.additionalWritableDirs?.length ? { additionalWritableDirs: input.additionalWritableDirs } : {}),
      retainedSandboxMode: (isReadOnlyScope ? 'read_only' : input.effectiveSandboxMode) ?? delegateSecurity.sandboxMode,
      retainedDriverId: rawCli, retainedContinuationKey: rawCli,
      hasRootToken: Boolean(localEnv.LEAF_ROOT_TOKEN) || input.hasRootToken,
      rootTokenExpiresAtMs: parseRootTokenExpiresAtMs(localEnv.LEAF_ROOT_TOKEN) ?? input.rootTokenExpiresAtMs,
      compactBoundary: input.compactBoundary, compactSeq: input.compactSeq, localRuntime, reauthEpoch: input.reauthEpoch ?? null, params,
      workerLifecycle: input.workerLifecycle, reusableWarmHandle: input.reusableWarmHandle, resumeSid: input.resumeSid,
      attemptPrompt: input.attemptPrompt, startedAt: input.attemptStartedAt, timeoutMs: input.timeoutMs,
      allowCooperativeInterruptRetention: true, enableDeliverablesTracker: true,
      watchdog: input.watchdog, stepInterrupt: input.stepInterrupt,
      watchdogTimedOutReason: input.watchdogTimedOutReason, timingTracker: input.timingTracker,
      onDelegateEvent: input.onDelegateEvent, onStepContextTokens: input.onStepContextTokens,
      onLiveContextTokens: input.onLiveContextTokens, onSessionId: input.onSessionId,
      onNativeCompaction: input.onNativeCompaction,
      onUnreturnedUsage: input.onUnreturnedUsage,
      verifyPreDispatch: input.verifyPreDispatch,
    });
  } finally {
    if (seedHomeDir && persistentActorHomeDir) {
      const wb = await writebackSlotCredentialsLocked({
        dbPath: params.store.dbPath,
        slotId: lockSlotId,
        actorHomeDir: persistentActorHomeDir,
        seedHomeDir,
        credentialSyncPaths: localRuntime?.credentialSyncPaths,
        agentType: rawCli,
        env,
        baselineActorSnapshots: delegatePreTurnActorSnaps,
        baselineSeedSnapshots: delegatePreTurnSeedSnaps,
      }).catch(() => null);
      if (wb?.writtenFiles.length) await onWriteback();
    }
  }

  if (out.retainedProcessExited || !out.retainedSessionHandle) {
    removeWorkerTmpDir(params.actor.id, { baseTmpDir: env.LEAF_WORKER_TMP_ROOT, env });
  }

  return {
    result: {
      exitCode: out.exitCode, ...(out.exitSignal ? { signal: out.exitSignal } : {}), aborted: out.aborted,
      ...(out.timedOut ? { timedOut: true } : {}), text: out.primaryText,
      ...(out.error && !out.primaryText && out.exitCode !== 0 && !out.evLog.some((e) => e.type === 'turn_ended') ? { error: out.error } : {}),
      ...(out.preDispatchAbortReason ? { preDispatchAbortReason: out.preDispatchAbortReason } : {}),
      stderr: out.stderr, externalSessionId: out.capturedSessionId,
      ...(out.accountFatal ? { accountFatal: out.accountFatal } : {}), ...(out.usage ? { usage: out.usage } : {}),
      events: out.evLog, durationMs: out.durationMs,
    },
    retainedSessionHandle: out.retainedSessionHandle, retainedProcessExited: out.retainedProcessExited,
    sawStepUsage: out.sawStepUsage, lastStepContextTokens: out.lastStepContextTokens,
    ...(out.contextWindowTokens !== undefined ? { contextWindowTokens: out.contextWindowTokens } : {}),
    promptDispatched: out.promptDispatched, sawSubstantiveTurnOutput: out.sawSubstantiveTurnOutput,
    ...(out.promptRejectCode ? { lastPromptRejectCode: out.promptRejectCode } : {}),
    ...(out.exitCode !== 0 && out.structuredFailure ? { structuredFailure: out.structuredFailure } : {}),
    ...(out.preDispatchAbortReason ? { preDispatchAbortReason: out.preDispatchAbortReason } : {}),
  };
}

/**
 * Reads the persisted monotonic `reauthEpoch` for a configured runtime or the CLI's host default
 * (zero-write, zero-lock read) so `beginTurn` recycles stale warm handles after Gateway re-login.
 */
export function resolveSlotReauthEpoch(
  dbPath: string | null | undefined,
  env: NodeJS.ProcessEnv,
  runtimeId: string | null | undefined,
  cliFamily?: string,
): number | null {
  const cli = parseCanonicalCliDriverName(cliFamily);
  const targetId = runtimeId?.trim() || (cli && resolveLocalRuntimeSlotId(cli));
  if (!targetId) return null;
  const explicitState = env.LEAF_RUNTIME_STATE_PATH?.trim() || null;
  const explicitDataDir = env.LEAF_DATA_DIR?.trim() || null;
  const dataDir = explicitDataDir || (typeof dbPath === 'string' && dbPath.trim() ? path.dirname(path.resolve(dbPath.trim())) : null);
  if (!explicitState && !dataDir) return null;
  const snap = readRuntimeStateSnapshotSync({ dataDir, runtimeStatePath: explicitState });
  return snap.reauthEpochs.get(targetId) ?? null;
}

export async function executeNativeMode(ctx: {
  params: AgyCliTurnParams; rawCli?: string; engine?: string; driverId?: string;
  resolvedDriverInvocation?: ResolvedNativeDriverInvocation; isHandshake?: boolean; sandboxMode?: HarnessSandboxMode;
  subagents?: boolean; strictIsolationPolicy?: boolean; workerLifecycle?: PersistentWorkerLifecycleManager;
  forceFreshSession?: boolean; compactBoundary?: string; compactSeq?: number; cwd: string; env: NodeJS.ProcessEnv;
  localRuntime: LocalRuntimeConfig | null; cliModel?: string; effort?: AgyEffortLevel; resolvedModelRaw: string;
  resumeSessionId?: string | null; prompt: string; buildFreshNativePrompt: (switchedRuntime: boolean) => string;
  timeoutMs: number; watchdog: TurnWatchdogHandle; stepInterrupt: StepBoundaryInterruptController;
  toolKeys: ActiveToolKeyTracker; stepCollector: TurnStepCollector; toolNameByCallId: Map<string, string>;
  watchdogTimedOutReason: () => string | null; timingTracker?: TurnTimingTracker;
  onTruncation?: (info: PromptTruncationInfo) => void; onStepContextTokens?: HarnessAttemptContextGuard['onStepContextTokens'];
  onLiveContextTokens?: (contextTokens: number, contextWindowTokens?: number) => void;
  onNativeCompaction?: (event: { id?: string }) => void;
  onSessionId?: (sessionId: string | null) => void; discardedAttemptUsages?: DiscardedAttemptUsage[];
  verifyPreDispatch?: PreDispatchVerifier;
}): Promise<TurnExecutionOutcome> {
  const { params, cwd, env, localRuntime, cliModel, effort, resolvedModelRaw, resumeSessionId, prompt, timeoutMs, watchdog, stepInterrupt, toolKeys, stepCollector, toolNameByCallId } = ctx;
  const stepCheckpoint = captureStepCollectorCheckpoint(stepCollector);
  const preAttemptSentMaxSeq = typeof params.store?.inbox?.sentSince === 'function'
    ? params.store.inbox.sentSince(params.actor.id, Date.now()).reduce((maxSeq, m) => (typeof m.seq === 'number' && m.seq > maxSeq ? m.seq : maxSeq), 0)
    : 0;
  const effectiveRawCli = ctx.rawCli?.trim().toLowerCase() || 'agy';
  const preparedChildEnv = await prepareAgyChildEnv({
    baseEnv: env, actor: params.actor, client: params.client, store: params.store, tracesDir: params.tracesDir,
    cwd, turnId: params.turnId, leaseEpoch: params.leaseEpoch, runtime: localRuntime, dbPath: params.dbPath,
    engine: effectiveRawCli, trackActiveLease: true, ephemeralOneShot: true,
    sandboxed: ctx.strictIsolationPolicy || ctx.sandboxMode === 'read_only',
  });
  let retainedSessionHandle: PersistentCliSessionHandle | null = null;
  let retainedProcessExited = false;
  try {
    const preserveNativeAmbient = allowsLocalAmbientCliEnv(env, {
      sandboxed: ctx.strictIsolationPolicy === true || ctx.sandboxMode === 'read_only',
      isolated: Boolean(localRuntime?.seedHomeDir),
    });
    const childEnv = applyWorkerEnvHygiene(preparedChildEnv.env, {
      actorId: params.actor.id,
      baseTmpDir: env.LEAF_WORKER_TMP_ROOT,
      allowMintedRootToken: Boolean(preparedChildEnv.env.LEAF_ROOT_TOKEN),
      preserveAmbientProviderKeys: preserveNativeAmbient,
    });
    const isInjectedExecutor = Boolean(params.executor);
    const { driver, driverModel } = isInjectedExecutor
      ? { driver: createAgyCliExecutorDriver({ executor: params.executor!, env, timeoutMs }), driverModel: cliModel }
      : (ctx.resolvedDriverInvocation ?? resolveNativeDriverInvocation({
          harnessRegistry: params.harnessRegistry, harnessDriverId: params.harnessDriverId, driverId: ctx.driverId,
          effectiveRawCli, resolvedModelRaw, actorModel: params.actor.model, cliModel, env,
        }));
    const openSecurity = resolveHeadlessOpenSecurity(driver, { sandboxMode: ctx.sandboxMode, env, strictIsolationPolicy: ctx.strictIsolationPolicy });
    const hasRootToken = Boolean(childEnv.LEAF_ROOT_TOKEN);
    const rootTokenExpiresAtMs = parseRootTokenExpiresAtMs(childEnv.LEAF_ROOT_TOKEN);
    const activeLifecycle = isInjectedExecutor ? undefined : ctx.workerLifecycle;
    const makePreDispatchAbortOutcome = (reason: PreDispatchAbortReason): TurnExecutionOutcome => ({
      exitCode: null, timedOut: false, aborted: true, durationMs: 0,
      primaryText: '', diagText: reason, stderr: '', capturedSessionId: null,
      lastStepContextTokens: 0, sawStepUsage: false, accountFatal: null, endedByCtxPost: false,
      streamEventsCount: 0, toolCallsCount: 0, promptDispatched: false, sawSubstantiveTurnOutput: false,
      preDispatchAbortReason: reason,
    });
    const preBeginCheck = ctx.verifyPreDispatch?.();
    if (preBeginCheck && !preBeginCheck.ok) {
      return makePreDispatchAbortOutcome(preBeginCheck.reason);
    }
    const slotReauthEpoch = resolveSlotReauthEpoch(params.dbPath ?? params.store.dbPath, env, localRuntime?.id, effectiveRawCli);
    const preTurnWatermarkRes = readPersistedSessionWatermark(params.store, params.actor.id, {
      beforeLeaseEpochExclusive: params.leaseEpoch ?? null,
      requirePersistedDb: Boolean(activeLifecycle),
    });
    const preTurnPersistedWatermark = preTurnWatermarkRes.status === 'unverifiable' ? null : preTurnWatermarkRes.watermark;
    const beginInfo = activeLifecycle?.beginTurn(params.actor.id, {
      turnId: params.turnId, leaseEpoch: params.leaseEpoch ?? null, requiresPerTurnLeaseEnv: Boolean(params.turnId && params.leaseEpoch !== undefined),
      driverId: driver.id, continuationKey: driver.continuationKey, runtimeId: localRuntime?.id ?? null, worktreeRoot: cwd,
      resumeSessionId, compactBoundary: ctx.compactBoundary ?? null, compactSeq: ctx.compactSeq ?? null, hasRootToken,
      model: driverModel ?? null, effort: effort ?? null, subagents: ctx.subagents ?? null,
      sandboxMode: openSecurity.sandboxMode, permissionMode: openSecurity.permissionMode,
      envFingerprint: computePersistentChildEnvFingerprint(childEnv),
      reauthEpoch: slotReauthEpoch,
      persistedSessionWatermark: preTurnPersistedWatermark,
      persistedSessionWatermarkStatus: preTurnWatermarkRes.status,
      forceFreshSession: ctx.forceFreshSession,
    });

    const discardedAttemptUsages: DiscardedAttemptUsage[] = ctx.discardedAttemptUsages ?? [];
    let streamEventsCount = 0, toolCallsCount = 0, toolCallDuringHandshake = false, lifecycleSettled = false;
    let handshakeErrorMessages: string[] = [];
    let abortHandshakeTool: (() => void) | null = null;
    let capturedSessionId: string | null = resumeSessionId ?? null;
    const pendingAttempt: { current: { usage: DelegateUsage | undefined; ownerSid: string | null } | null } = { current: null };

    const emitStream = (ev: StreamEvent) => { streamEventsCount += 1; if (params.onEvent) try { params.onEvent(ev); } catch {} };
    const onToolStart = (toolName: string, callId: string | undefined, detail: string | undefined, ts?: number, summary?: string) => {
      toolCallsCount += 1;
      if (ctx.isHandshake) {
        toolCallDuringHandshake = true;
        handshakeErrorMessages.push(`tool_call_during_handshake: unexpected tool "${toolName}" during release handshake`);
        abortHandshakeTool?.();
        if (!params.turnAbort.signal.aborted) params.turnAbort.abort('tool_call_during_handshake');
        return;
      }
      const k = toolKeys.start(toolName, callId); watchdog.onToolStart(k, toolName, detail); stepInterrupt.onToolStart(k); ctx.timingTracker?.onToolStart(k, ts);
      if (callId) toolNameByCallId.set(callId, toolName);
      const cleanSummary = nonEmpty(summary) ?? undefined;
      stepCollector.onToolStart(toolName, detail, callId, ts, cleanSummary);
      const meta: Record<string, unknown> = { ...(callId ? { callId } : {}), ...(cleanSummary ? { summary: cleanSummary } : {}) };
      params.live.emit({ kind: 'tool_start', toolName, ...(detail ? { text: detail } : {}), ...(Object.keys(meta).length > 0 ? { meta } : {}) });
      streamEventsCount += 1;
    };
    const onToolUpdate = (callId: string | undefined, input: NormalizedToolInput | undefined, _ts?: number, progress?: string) => {
      const resolvedName = callId ? toolNameByCallId.get(callId) : undefined;
      if (input !== undefined) {
        backfillStepCollectorToolInput(stepCollector, toolNameByCallId, callId, input);
      }
      const detail = input !== undefined ? formatAgyToolInputDetail(resolvedName ?? 'tool', input) : undefined;
      const summary = input !== undefined ? resolveAgyToolInputSummary(resolvedName ?? 'tool', input) : undefined;
      if (progress) {
        params.live.emitDelta('tool_stdout', progress, {
          ...(callId ? { callId } : {}),
          ...(resolvedName ? { toolName: resolvedName } : {}),
        });
      }
      params.live.emit({
        kind: 'status',
        text: 'running',
        ...(resolvedName ? { toolName: resolvedName } : {}),
        meta: {
          ...(callId ? { callId } : {}),
          toolUpdated: true,
          ...(detail ? { detail } : {}),
          ...(summary ? { summary } : {}),
          ...(progress ? { progress } : {}),
        },
      });
    };
    const onToolEnd = (rawName: string | undefined, callId: string | undefined, excerpt: string | undefined, isError: boolean, ts?: number, exitCode?: number) => {
      const toolName = (rawName && rawName !== 'tool' ? rawName : undefined) ?? (callId ? toolNameByCallId.get(callId) : undefined) ?? rawName ?? 'tool';
      const k = toolKeys.end(toolName, callId);
      if (k) { watchdog.onToolEnd(k); ctx.timingTracker?.onToolEnd(k, ts); } else { toolCallsCount += 1; ctx.timingTracker?.onToolEnd(undefined, ts); }
      const effectiveExitCode = typeof exitCode === 'number' && Number.isFinite(exitCode) ? exitCode : (isError ? 1 : 0);
      stepCollector.onToolEnd(toolName, excerpt, isError, callId, ts, effectiveExitCode);
      params.live.emit({ kind: 'tool_end', toolName, ...(excerpt ? { text: excerpt } : {}), exitCode: effectiveExitCode, meta: { ...(callId ? { callId } : {}), isError } });
      streamEventsCount += 1;
      stepInterrupt.onToolEnd(k ?? `unmatched:${toolName}:${callId ?? ''}`);
    };

    try {
      if (beginInfo?.detachedClosePromise) {
        await waitForCloseBounded(beginInfo.detachedClosePromise, activeLifecycle?.closeTimeoutMs ?? DEFAULT_DETACHED_CLOSE_TIMEOUT_MS, params.turnAbort.signal);
      }
      const postCloseCheck = ctx.verifyPreDispatch?.();
      if (postCloseCheck && !postCloseCheck.ok) {
        return makePreDispatchAbortOutcome(postCloseCheck.reason);
      }
      const effectiveResumeSessionId = resolveEffectiveResumeSessionId({ forceFreshSession: ctx.forceFreshSession, resumeSessionId, beginInfo });
      capturedSessionId = effectiveResumeSessionId;
      ctx.onSessionId?.(effectiveResumeSessionId);
      const initialAttemptPrompt = effectiveResumeSessionId === null && !ctx.isHandshake && (Boolean(resumeSessionId) || !prompt.includes('<leaf-system-context>'))
        ? ctx.buildFreshNativePrompt(false) : prompt;
      const isRootActor = (params.actor.kind ?? '').trim().toLowerCase() === 'root';
      const requireWorkerProxy = !isRootActor;
      const hasPerTurnLease = Boolean(params.turnId && params.leaseEpoch !== undefined);
      const kernelSockPath =
        childEnv.LEAF_KERNEL_SOCK?.trim() ||
        params.client.socketPath?.trim() ||
        env.LEAF_KERNEL_SOCK?.trim() ||
        (requireWorkerProxy ? (deriveKernelAndDbPaths({ ...env, ...childEnv }, cwd).upstreamKernelSock ?? '') : '');
      const acquirePersistentWarmLease = preparedChildEnv.homeMode === 'persistent' && preparedChildEnv.acquireAdditionalLease ? preparedChildEnv.acquireAdditionalLease : undefined;

      const recovery = await runAttemptWithSessionRecovery<DirectHarnessAttemptResult>({
        env, actorId: params.actor.id, turnId: params.turnId, leaseEpoch: params.leaseEpoch, workerLifecycle: activeLifecycle,
        turnAbortSignal: params.turnAbort.signal, watchdogTimedOutReason: ctx.watchdogTimedOutReason,
        effectiveResumeSessionId, initialAttemptPrompt, allowRecovery: !isInjectedExecutor, allowSilentMismatchCheck: !ctx.isHandshake,
        verifyPreDispatch: ctx.verifyPreDispatch,
        isPreDispatchAborted: (r) => r.preDispatchAbortReason,
        runAttempt: async (resumeSid, attemptPrompt, allowWarmReuse) => {
          const reusableWarmHandle =
            allowWarmReuse && beginInfo?.reusedWarmSession && beginInfo.sessionHandle?.session &&
            (!hasPerTurnLease || typeof beginInfo.sessionHandle.updateTurnEnv === 'function' || typeof beginInfo.sessionHandle.updateTurnLeaseProxy === 'function')
              ? beginInfo.sessionHandle : null;
          const out = await runDirectHarnessAttempt({
            mode: 'native', driver, rawCli: effectiveRawCli, model: driverModel, effort, subagents: ctx.subagents,
            agyProfileDir: preparedChildEnv.agyProfileDir,
            extraArgs: resolveHandshakeExtraArgs(driver.id, ctx.isHandshake),
            cwd, worktreeRoot: cwd, env, childEnv, kernelSockPath,
            forceStripKernelSocket: requireWorkerProxy,
            requireProxyWhenKernelSock: requireWorkerProxy,
            acquirePersistentWarmLease, security: openSecurity, retainedDriverId: driver.id, retainedContinuationKey: driver.continuationKey,
            hasRootToken, rootTokenExpiresAtMs, compactBoundary: ctx.compactBoundary, compactSeq: ctx.compactSeq, localRuntime, reauthEpoch: slotReauthEpoch, params,
            workerLifecycle: activeLifecycle, reusableWarmHandle, resumeSid, attemptPrompt, timeoutMs, isHandshake: ctx.isHandshake,
            isOneShot: isOneShotNativeActor(params.actor), allowCooperativeInterruptRetention: true, enableDeliverablesTracker: !isInjectedExecutor,
            watchdog, stepInterrupt, watchdogTimedOutReason: ctx.watchdogTimedOutReason, timingTracker: ctx.timingTracker,
            onToolStart, onToolUpdate, onToolEnd, onEmitStream: emitStream, onBumpStreamEvents: () => { streamEventsCount += 1; },
            onThinkingText: (text, ts) => stepCollector.onThinking(text, ts), onStepContextTokens: ctx.onStepContextTokens,
            onLiveContextTokens: ctx.onLiveContextTokens,
            onNativeCompaction: ctx.onNativeCompaction,
            onSessionId: ctx.onSessionId, onHandshakeAbortSetter: (fn) => { abortHandshakeTool = fn; },
            onUnreturnedUsage: (u, sid) => { pendingAttempt.current = { usage: u, ownerSid: sid }; },
            verifyPreDispatch: ctx.verifyPreDispatch,
          });
          retainedSessionHandle = out.retainedSessionHandle; retainedProcessExited = out.retainedProcessExited; capturedSessionId = out.capturedSessionId;
          return out;
        },
        getRetainedHandle: () => retainedSessionHandle,
        clearRetainedHandle: (ex) => { retainedSessionHandle = null; retainedProcessExited = ex; },
        getCapturedSessionId: (r) => r.capturedSessionId,
        getFailureSignals: (r) => ({ exitCode: r.exitCode, aborted: r.aborted, timedOut: r.timedOut, hasAccountFatal: Boolean(r.accountFatal), code: r.openErrorCode, text: nonEmpty(r.primaryText) ?? (r.error || r.errorMessages.join('\n')), error: r.error, stderr: r.stderr }),
        shouldRetryWarmBusy: (r) => Boolean(r.usedWarmHandle && toolCallsCount === 0 && getStepCollectorStepsSince(stepCollector, stepCheckpoint).length === 0 && !r.primaryText && !params.turnAbort.signal.aborted && !ctx.watchdogTimedOutReason() && !r.aborted && !r.timedOut && !r.accountFatal && r.exitCode !== 0 && isTurnAlreadyActiveFailure({ code: r.promptRejectCode, text: r.error || r.errorMessages.join('\n'), stderr: r.stderr })),
        hasSideEffects: (_r, startedAt) => toolCallsCount > 0 || getStepCollectorStepsSince(stepCollector, stepCheckpoint).some((s) => s.kind === 'tool') || (typeof params.store?.inbox?.sentSince === 'function' ? params.store.inbox.sentSince(params.actor.id, startedAt).some((m) => typeof m.seq !== 'number' || m.seq > preAttemptSentMaxSeq) : false),
        onDiscardAttempt: (r, ownerSid) => { recordDiscardedUsageIfBillable(discardedAttemptUsages, r.usage, ownerSid); pendingAttempt.current = null; },
        onResetAttempt: () => { if (typeof params.live?.resetStream === 'function') params.live.resetStream(); resetStepCollector(stepCollector, stepCheckpoint); toolNameByCallId.clear(); handshakeErrorMessages = []; streamEventsCount = 0; toolCallsCount = 0; watchdog.resetSetup?.(); ctx.timingTracker?.resetAttempt(); },
        buildFreshPrompt: () => ctx.buildFreshNativePrompt(false),
        onSessionId: ctx.onSessionId,
        onAttemptResult: (r, ownerSid) => { pendingAttempt.current = { usage: r.usage, ownerSid }; },
      });

      const finalRes = recovery.result;
      const preDispatchReason = recovery.preDispatchAbortReason ?? finalRes.preDispatchAbortReason;
      if (preDispatchReason) {
        return makePreDispatchAbortOutcome(preDispatchReason);
      }
      capturedSessionId = recovery.capturedSessionId;
      let accountFatal = finalRes.accountFatal;
      if (!accountFatal && !finalRes.aborted && finalRes.exitCode !== 0 && finalRes.stderr) {
        accountFatal = detectStderrAccountFatalNarrow(finalRes.stderr, { errorRules: localRuntime?.errorRules, env });
      }
      const settled = await settleWorkerLifecycleEnd({
        workerLifecycle: activeLifecycle, actorId: params.actor.id, turnId: params.turnId, leaseEpoch: params.leaseEpoch,
        capturedSessionId, retainedSessionHandle, retainedProcessExited, persistedSessionWatermark: preTurnPersistedWatermark,
        accountFatal, aborted: finalRes.aborted,
        turnAbortSignal: params.turnAbort.signal, timedOut: finalRes.timedOut,
        watchdogTimedOutReason: ctx.watchdogTimedOutReason, getInterruptedReason: () => params.getInterrupted().reason,
      });
      lifecycleSettled = settled.lifecycleSettled; retainedSessionHandle = settled.retainedSessionHandle; retainedProcessExited = settled.retainedProcessExited;
      pendingAttempt.current = null;

      return {
        exitCode: toolCallDuringHandshake ? 1 : finalRes.exitCode,
        timedOut: finalRes.timedOut, aborted: toolCallDuringHandshake ? false : finalRes.aborted, durationMs: finalRes.durationMs,
        primaryText: finalRes.primaryText,
        diagText: [...handshakeErrorMessages, ...finalRes.errorMessages, ...(finalRes.stderr.trim() ? [finalRes.stderr.trim()] : [])].join('\n').trim(),
        stderr: finalRes.stderr, capturedSessionId, usageOwnerSessionId: recovery.usageOwnerSessionId,
        ...(recovery.resumeSessionMismatched ? { resumeSessionMismatched: true } : {}),
        ...(recovery.recoveredToFreshSession ? { recoveredToFreshSession: true } : {}),
        usage: finalRes.usage, ...(discardedAttemptUsages.length > 0 ? { discardedAttemptUsages } : {}),
        lastStepContextTokens: finalRes.lastStepContextTokens, sawStepUsage: finalRes.sawStepUsage, accountFatal,
        ...(finalRes.contextWindowTokens !== undefined ? { contextWindowTokens: finalRes.contextWindowTokens } : {}),
        ...(finalRes.nativeCompaction ? { nativeCompaction: finalRes.nativeCompaction } : {}),
        ...(finalRes.exitCode !== 0 && finalRes.structuredFailure ? { structuredFailure: finalRes.structuredFailure } : {}),
        endedByCtxPost: false, streamEventsCount, toolCallsCount,
        promptDispatched: finalRes.promptDispatched,
        sawSubstantiveTurnOutput: finalRes.sawSubstantiveTurnOutput,
        ...(toolCallDuringHandshake ? { toolCallDuringHandshake: true } : {}), driverId: driver.id,
        ...(finalRes.promptRejectCode ? { promptRejectCode: finalRes.promptRejectCode } : {}),
        ...(settled.lifecycleState ? { lifecycleState: settled.lifecycleState } : {}),
        ...(settled.activeBackgroundTasks !== undefined ? { activeBackgroundTasks: settled.activeBackgroundTasks } : {}),
      };
    } catch (err) {
      if (pendingAttempt.current) { recordDiscardedUsageIfBillable(discardedAttemptUsages, pendingAttempt.current.usage, pendingAttempt.current.ownerSid); pendingAttempt.current = null; }
      attachDiscardedAttemptUsagesToError(err, discardedAttemptUsages);
      throw err;
    } finally {
      if (activeLifecycle && !lifecycleSettled) {
        lifecycleSettled = true;
        await activeLifecycle.onTurnEnd(params.actor.id, { turnId: params.turnId, leaseEpoch: params.leaseEpoch, sessionId: capturedSessionId, sessionHandle: retainedSessionHandle, processExited: retainedProcessExited, persistedSessionWatermark: preTurnPersistedWatermark }).catch(() => {});
      }
    }
  } finally {
    if (localRuntime?.seedHomeDir && preparedChildEnv.homeDir) {
      const wb = await writebackSlotCredentialsLocked({
        dbPath: params.dbPath ?? params.store.dbPath,
        slotId: localRuntime.id,
        actorHomeDir: preparedChildEnv.homeDir,
        seedHomeDir: localRuntime.seedHomeDir,
        credentialSyncPaths: localRuntime.credentialSyncPaths,
        agentType: effectiveRawCli,
        env,
        baselineActorSnapshots: preparedChildEnv.credentialSnapshots?.actor,
        baselineSeedSnapshots: preparedChildEnv.credentialSnapshots?.seed,
      }).catch(() => null);
      if (wb && wb.writtenFiles.length > 0 && ctx.workerLifecycle) {
        await ctx.workerLifecycle
          .hibernateIdleSlotSessions(localRuntime.id, { excludeActorId: params.actor.id, cliFamily: effectiveRawCli })
          .catch(() => {});
      }
    }
    await preparedChildEnv.cleanup().catch(() => {});
    // The child environment owns a per-actor temporary directory in inline
    // mode. Remove it once the turn has fully drained. Warm retained sessions
    // keep their directory until their lifecycle manager reports exit.
    if (retainedProcessExited || !retainedSessionHandle) {
      removeWorkerTmpDir(params.actor.id, { baseTmpDir: env.LEAF_WORKER_TMP_ROOT, env });
    }
  }
}
