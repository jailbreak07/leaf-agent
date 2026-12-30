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

import type { DirectHarnessAttemptResult } from '../harness-turn-executors/direct-support.ts';
import { runDirectHarnessAttempt } from '../harness-turn-executors.ts';
import {
  attachDiscardedAttemptUsagesToError,
  captureStepCollectorCheckpoint,
  getDiscardedAttemptUsagesFromError,
  getStepCollectorStepsSince,
  recordDiscardedUsageIfBillable,
  resetStepCollector,
  resolveEffectiveResumeSessionId,
  runAttemptWithSessionRecovery,
  sanitizeProxyTurnEnv,
  settleWorkerLifecycleEnd,
  evictAndCloseWarmHandle,
} from '../harness-turn-executors/recovery.ts';
import type {
  DiscardedAttemptUsage,
  PreDispatchVerifier,
  TurnExecutionOutcome,
  SessionRecoveryLoopOptions,
  SessionRecoveryLoopOutcome,
} from '../harness-turn-executors/recovery.ts';
import { createAgyCliExecutorDriver, resolveHandshakeExtraArgs, resolveNativeDriverInvocation } from '../harness-turn-executors/native-driver.ts';
import type { ResolvedNativeDriverInvocation } from '../harness-turn-executors/native-driver.ts';
import {
  backfillStepCollectorToolInput,
  classifyStructuredTurnFailureFromError,
  registerAttemptToolInputBackfill,
  structuredFailurePriority,
  toStructuredTurnFailure,
  attemptToolInputBackfillBySignal,
} from '../harness-turn-executors/direct-support.ts';
export {
  createBoundedEventLog, createBoundedStderrBuffer, createBoundedTextBuffer, createRunnerHarnessRegistry,
  defaultAgyCliExecutor, DEFAULT_TURN_EVENT_LOG_MAX_BYTES, DEFAULT_TURN_EVENT_LOG_MAX_ENTRIES,
  DEFAULT_TURN_STDERR_MAX_BYTES, DEFAULT_TURN_TEXT_MAX_BYTES,
  executeDelegateMode, resolveHeadlessOpenSecurity, resolveNativeHarnessTarget, resolveTurnEventLogLimits,
  resolveTurnStderrMaxBytes, resolveTurnTextMaxBytes,
  type BoundedEventLog, type BoundedStderrBuffer, type BoundedTurnTextAccumulator,
  type NativeHarnessTarget, type StructuredTurnFailure,
};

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
  const {
    params, cwd, env, localRuntime, cliModel, effort, resolvedModelRaw,
    resumeSessionId, prompt, timeoutMs, watchdog, stepInterrupt, toolKeys,
    stepCollector, toolNameByCallId,
  } = ctx;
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
      const acquirePersistentWarmLease = preparedChildEnv.homeMode === 'persistent' && preparedChildEnv.acquireAdditionalLease
        ? preparedChildEnv.acquireAdditionalLease
        : undefined;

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
        getFailureSignals: (r) => ({
          exitCode: r.exitCode,
          aborted: r.aborted,
          timedOut: r.timedOut,
          hasAccountFatal: Boolean(r.accountFatal),
          code: r.openErrorCode,
          text: nonEmpty(r.primaryText) ?? (r.error || r.errorMessages.join('\n')),
          error: r.error,
          stderr: r.stderr,
        }),
        shouldRetryWarmBusy: (r) => Boolean(
          r.usedWarmHandle && toolCallsCount === 0 &&
          getStepCollectorStepsSince(stepCollector, stepCheckpoint).length === 0 &&
          !r.primaryText && !params.turnAbort.signal.aborted &&
          !ctx.watchdogTimedOutReason() && !r.aborted && !r.timedOut &&
          !r.accountFatal && r.exitCode !== 0 && isTurnAlreadyActiveFailure({
            code: r.promptRejectCode,
            text: r.error || r.errorMessages.join('\n'),
            stderr: r.stderr,
          })
        ),
        hasSideEffects: (_r, startedAt) => toolCallsCount > 0 ||
          getStepCollectorStepsSince(stepCollector, stepCheckpoint).some((s) => s.kind === 'tool') ||
          (typeof params.store?.inbox?.sentSince === 'function'
            ? params.store.inbox.sentSince(params.actor.id, startedAt)
              .some((m) => typeof m.seq !== 'number' || m.seq > preAttemptSentMaxSeq)
            : false),
        onDiscardAttempt: (r, ownerSid) => { recordDiscardedUsageIfBillable(discardedAttemptUsages, r.usage, ownerSid); pendingAttempt.current = null; },
        onResetAttempt: () => {
          if (typeof params.live?.resetStream === 'function') params.live.resetStream();
          resetStepCollector(stepCollector, stepCheckpoint);
          toolNameByCallId.clear();
          handshakeErrorMessages = [];
          streamEventsCount = 0;
          toolCallsCount = 0;
          watchdog.resetSetup?.();
          ctx.timingTracker?.resetAttempt();
        },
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
      if (pendingAttempt.current) {
        recordDiscardedUsageIfBillable(
          discardedAttemptUsages,
          pendingAttempt.current.usage,
          pendingAttempt.current.ownerSid,
        );
        pendingAttempt.current = null;
      }
      attachDiscardedAttemptUsagesToError(err, discardedAttemptUsages);
      throw err;
    } finally {
      if (activeLifecycle && !lifecycleSettled) {
        lifecycleSettled = true;
        await activeLifecycle.onTurnEnd(params.actor.id, {
          turnId: params.turnId,
          leaseEpoch: params.leaseEpoch,
          sessionId: capturedSessionId,
          sessionHandle: retainedSessionHandle,
          processExited: retainedProcessExited,
          persistedSessionWatermark: preTurnPersistedWatermark,
        }).catch(() => {});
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

export {
  attachDiscardedAttemptUsagesToError,
  captureStepCollectorCheckpoint,
  getDiscardedAttemptUsagesFromError,
  getStepCollectorStepsSince,
  recordDiscardedUsageIfBillable,
  resetStepCollector,
  resolveEffectiveResumeSessionId,
  runAttemptWithSessionRecovery,
  sanitizeProxyTurnEnv,
  settleWorkerLifecycleEnd,
  evictAndCloseWarmHandle,
};
