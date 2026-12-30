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
import type { DirectHarnessAttemptConfig, DirectHarnessAttemptResult } from '../harness-turn-executors/direct-support.ts';

export {
  createBoundedEventLog, createBoundedStderrBuffer, createBoundedTextBuffer, createRunnerHarnessRegistry,
  defaultAgyCliExecutor, DEFAULT_TURN_EVENT_LOG_MAX_BYTES, DEFAULT_TURN_EVENT_LOG_MAX_ENTRIES,
  DEFAULT_TURN_STDERR_MAX_BYTES, DEFAULT_TURN_TEXT_MAX_BYTES,
  executeDelegateMode, resolveHeadlessOpenSecurity, resolveNativeHarnessTarget, resolveTurnEventLogLimits,
  resolveTurnStderrMaxBytes, resolveTurnTextMaxBytes,
  type BoundedEventLog, type BoundedStderrBuffer, type BoundedTurnTextAccumulator,
  type NativeHarnessTarget, type StructuredTurnFailure,
};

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
  readonly watchdog: TurnWatchdogHandle;
  readonly stepInterrupt?: StepBoundaryInterruptController;
  readonly watchdogTimedOutReason: () => string | null;
  readonly timingTracker?: TurnTimingTracker;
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
      : {
        ...shared,
        mode: 'persistent',
        persistentRootDir: resolvePersistentDelegateHomeRoot(env),
        slotId: localRuntime ? `${rawCli}-${localRuntime.id}` : rawCli,
        refreshSeedCredentials: true,
        trackActiveLease: true,
      };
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
