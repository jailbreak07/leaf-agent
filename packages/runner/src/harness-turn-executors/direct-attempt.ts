// Unified local execution engine & shared attempt-recovery shell for @leaf/runner:
// - Single direct `@leaf/harness` engine for `native` (including lightweight `HarnessDriver`
//   adapter for injected `AgyCliProcessExecutor`) and `delegate-direct` modes.
// - Shared session-recovery state machine, zero-loss discarded usage accounting, and worker lifecycle settlement.

import { activatesTurnContextOnPrompt, createTurnContextTracker } from "../../../harness/src/index.ts";
import type { HarnessAttemptContextGuard } from "../harness-context-guard.ts";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  deriveKernelAndDbPaths,
  monitorSilentTools,
  resolveTrustedPreconfiguredProxySocket,
} from "../../../execd/src/index.ts";
import {
  AgyStreamJsonDriver,
  oarUploadImages,
  classifyFailure,
  createHarnessSession,
  isDeterministicConfigRefusal,
  isManagedNonConfigFailureKind,
  ModelConfirmationError,
  localAgyHomeIsolation,
  normalizeToolInput,
  withAgyProfileArgs,
  prepareSeededHome,
  resolveEphemeralHomeRoot,
  resolvePersistentDelegateHomeRoot,
  resolvePersistentHomePath,
  subtractUsageSnapshots,
  UnsupportedOptionError,
  validContextWindow,
  type ClassifiedFailure,
  type ControlOutcome,
  type HarnessCapabilities,
  type HarnessDriver,
  type HarnessDriverRegistry,
  type HarnessFailureKind,
  type HarnessOpenOptions,
  type HarnessSandboxMode,
  type HarnessSession,
  type HarnessSessionSpi,
  type HomeIsolationOptions,
  type NormalizedToolInput,
  type QueueInput,
  type RawRecord,
  type RawSubscribeOptions,
  type ResolvedPromptInput,
  type RuntimeEventBody,
  type RuntimePermissionMode,
} from "../../../harness/src/index.ts";
import {
  allowsLocalAmbientCliEnv,
  createDeliverablesTurnTracker,
  ensureRootDeliverablesDirSync,
  isLocalCliProviderEnvKey,
  parseCanonicalCliDriverName,
  parseCliPrefixFromModel,
  readRuntimeStateSnapshotSync,
} from "../../../platform/src/index.ts";
import { INTERNAL_WORKLOG_META } from "../boundary-client.ts";
import {
  resolveCredentialSyncPaths,
  resolveSlotCredentialLockBase,
  snapshotSlotCredentialFiles,
  syncSlotCredentialsToActorHome,
  withSlotCredentialLock,
  writebackSlotCredentialsFromActorHome,
  writebackSlotCredentialsLocked,
  type CredentialFileSnapshot,
} from "../credential-lock.ts";
import { inboxImageUrls, prewarmInboxVideoKeyframes } from "../inbox-attachments.ts";
import { defaultAgyCliExecutor } from "../harness-agy-executor.ts";
import {
  isOneShotNativeActor,
  isSensitiveHostDaemonEnvKey,
  isTurnAlreadyActiveFailure,
  parseRootTokenExpiresAtMs,
  prepareAgyChildEnv,
} from "../harness-child-env.ts";
import { CTX_POST_END_CUTOFF_REASON } from "../harness-context-guard.ts";
import { executeDelegateMode } from "../harness-delegate-executor.ts";
import {
  createRunnerHarnessRegistry,
  resolveHeadlessOpenSecurity,
  resolveNativeHarnessTarget,
  type NativeHarnessTarget,
  type StructuredTurnFailure,
  type TurnExecutionOutcome as BaseTurnExecutionOutcome,
} from "../harness-native-registry.ts";
import {
  BoundedRawRecordBuffer,
  DEFAULT_MAX_RETAINED_ENTRIES,
  DEFAULT_RETAINED_BYTES,
} from "../harness-retention.ts";
import {
  AGY_CLI_SPEC,
  buildAgyCliArgs,
  completedNativeCompaction,
  createBoundedEventLog,
  createBoundedStderrBuffer,
  createBoundedTextBuffer,
  DEFAULT_TURN_ERROR_MESSAGES_MAX,
  DEFAULT_TURN_EVENT_LOG_MAX_BYTES,
  DEFAULT_TURN_EVENT_LOG_MAX_ENTRIES,
  DEFAULT_TURN_STDERR_MAX_BYTES,
  DEFAULT_TURN_TEXT_MAX_BYTES,
  detectStderrAccountFatalNarrow,
  formatAgyStreamJsonInput,
  formatAgyToolInputDetail,
  formatAgyToolOutputDetail,
  forwardDelegateEventToLive,
  isResumeSessionNotFoundFailure,
  isSessionInUseFailure,
  nonEmpty,
  resolveAgyToolInputSummary,
  resolveSessionInUseRetryDelayMs,
  resolveTurnEventLogLimits,
  resolveTurnStderrMaxBytes,
  resolveTurnTextMaxBytes,
  waitAbortableMs,
  type AgyCliProcessExecutor,
  type AgyEffortLevel,
  type BoundedEventLog,
  type BoundedStderrBuffer,
  type BoundedTurnTextAccumulator,
  type DelegateAccountFatalInfo,
  type DelegateExecutionResult,
  type DelegateUsage,
  type PersistedTurnStep,
  type PreDispatchAbortReason,
  type TurnStepCollector,
  type TurnStepCollectorCheckpoint,
} from "../harness-turn-helpers.ts";
import type { AgyCliTurnParams, DelegateTurnParams } from "../harness-turn-runner.ts";
import { hasExplicitContextTokensInNativeFrame } from "../harness-usage-and-fatal.ts";
import { discoveryProjectRoots, isDiscoveryRequest } from "../discovery.ts";
import { findOwningCoordinatorWorkDir, selectedRootWorkspace } from "../issue-deliverables.ts";
import { applyWorkerEnvHygiene, resolveActorReadOnlyRoots } from "../host-turn-env.ts";
import { removeWorkerTmpDir } from "../host-turn-runtime-env.ts";
import { resolveLocalRuntimeSlotId, type LocalRuntimeConfig } from "../local-runtime-env.ts";
import type { StreamEvent } from "../pi-core/provider.ts";
import { classifySlotFailure } from "../provider-error-classifier.ts";
import { startRunnerCtxProxy, type StartedRunnerCtxProxy } from "../runner-ctx-proxy.ts";
import { readPersistedSessionWatermark } from "../session-watermark.ts";
import {
  detectDeterministicConfigRejection,
  isIntentionalPreemptionInterruptReason,
  isUserStopInterruptReason,
} from "../turn-retry-policy.ts";
import type { PromptTruncationInfo, TurnTimingTracker } from "../turn-telemetry.ts";
import type {
  ActiveToolKeyTracker,
  StepBoundaryInterruptController,
  TurnWatchdogHandle,
} from "../turn-watchdog.ts";
import { errorMessage, getErrnoCode } from "../runner-primitives.ts";
import { isCumulativeSessionUsage } from "../usage-accounting.ts";
import {
  computePersistentChildEnvFingerprint,
  DEFAULT_DETACHED_CLOSE_TIMEOUT_MS,
  waitForCloseBounded,
  type PersistentCliSessionHandle,
  type PersistentWorkerLifecycleManager,
  type WorkerLifecycleState,
} from "../worker-lifecycle.ts";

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
} from "./recovery.ts";
import type {
  DiscardedAttemptUsage,
  PreDispatchVerifier,
  TurnExecutionOutcome,
  SessionRecoveryLoopOptions,
  SessionRecoveryLoopOutcome,
} from "./recovery.ts";
import {
  createAgyCliExecutorDriver,
  resolveHandshakeExtraArgs,
  resolveNativeDriverInvocation,
} from "./native-driver.ts";
import type { ResolvedNativeDriverInvocation } from "./native-driver.ts";
import {
  backfillStepCollectorToolInput,
  classifyStructuredTurnFailureFromError,
  registerAttemptToolInputBackfill,
  structuredFailurePriority,
  toStructuredTurnFailure,
  attemptToolInputBackfillBySignal,
} from "./direct-support.ts";
import type { DirectHarnessAttemptConfig, DirectHarnessAttemptResult } from "./direct-support.ts";

export async function runDirectHarnessAttempt(
  cfg: DirectHarnessAttemptConfig,
): Promise<DirectHarnessAttemptResult> {
  const {
    mode,
    driver,
    rawCli,
    cwd,
    worktreeRoot,
    env,
    childEnv,
    kernelSockPath,
    forceStripKernelSocket,
    requireProxyWhenKernelSock,
    security,
    localRuntime,
    params,
    workerLifecycle,
    watchdog,
    watchdogTimedOutReason,
    timingTracker,
  } = cfg;
  const startedAt = cfg.startedAt ?? Date.now();
  const isDelegateDirect = mode === "delegate-direct";
  const isNonRootActor = (params.actor.kind ?? "").trim().toLowerCase() !== "root";
  const effectiveForceStripKernelSocket = forceStripKernelSocket || isNonRootActor;
  const effectiveRequireProxyWhenKernelSock = requireProxyWhenKernelSock || isNonRootActor;
  const hasPerTurnLease = Boolean(params.turnId && params.leaseEpoch !== undefined);

  // A session opened with temporary mounts must not be reused across turns.
  const projects = discoveryProjectRoots(params);
  const discoveryTurn =
    projects.length > 0 || (params.actor.kind === "root" && params.peekedInbox?.some(isDiscoveryRequest));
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
    () => disposeSession?.pid ?? null,
    (sample) => watchdog.onToolActivity?.(sample),
    security.sandboxMode === "read_only" && process.platform === "linux",
    watchdog.stalledToolTimeoutMs,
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
  let lastNonEmptySegment = "";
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
  let nativeCompaction: TurnExecutionOutcome["nativeCompaction"];
  let lastUsageKind: DelegateUsage["usageKind"];
  let observedBillingMode: DelegateUsage["billingMode"];
  let lastAuthoritativeCtx: number | undefined;
  let rejectedContext = false;
  let accountFatal: (DelegateAccountFatalInfo & { reason: string }) | null = null;
  let structuredFailure: StructuredTurnFailure | null = null;

  const recordStructuredFailure = (failure: ClassifiedFailure): void => {
    const candidate = toStructuredTurnFailure(failure);
    if (!candidate) return;
    if (structuredFailure && structuredFailurePriority(candidate) < structuredFailurePriority(structuredFailure))
      return;
    structuredFailure = candidate;
  };

  const resolveTurnUsageDelta = () => {
    if (!disposeSession) return null;
    const { root, withChildren } = disposeSession.usage().value;
    const effKind = lastUsageKind ?? root.usageKind;
    const skipDelta =
      effKind !== "step" &&
      isCumulativeSessionUsage({
        usage: { ...withChildren, ...(effKind !== undefined ? { usageKind: effKind } : {}) },
        rawCli,
        targetContinuationKey: driver.continuationKey,
      });
    const base = skipDelta
      ? withChildren
      : subtractUsageSnapshots(withChildren, preTurnUsage, {
          ...(turnContextTokens !== undefined ? { contextTokens: turnContextTokens } : {}),
          preserveUnchangedContext: !activeWarmHandle,
        });
    return { base, effKind, skipDelta };
  };

  const makeResult = (over: Partial<DirectHarnessAttemptResult>): DirectHarnessAttemptResult => ({
    exitCode: 0,
    exitSignal: null,
    aborted: false,
    timedOut: false,
    durationMs: Date.now() - startedAt,
    usedWarmHandle: false,
    capturedSessionId,
    sawStepUsage: false,
    lastStepContextTokens: 0,
    ...(observedContextWindow !== undefined ? { contextWindowTokens: observedContextWindow } : {}),
    ...(nativeCompaction ? { nativeCompaction } : {}),
    promptDispatched: false,
    sawSubstantiveTurnOutput: false,
    accountFatal,
    structuredFailure,
    primaryText: "",
    errorMessages,
    stderr: stderrBuf.toString(),
    evLog: evLogBuf.toArray(),
    retainedSessionHandle: null,
    retainedProcessExited: false,
    ...over,
  });

  const recordHarnessFailure = (failure: ClassifiedFailure, synthesizedFromExit: boolean): void => {
    recordStructuredFailure(failure);
    if (
      failure.kind === "account_fatal" &&
      !accountFatal &&
      (isDelegateDirect ||
        !synthesizedFromExit ||
        detectStderrAccountFatalNarrow(failure.message, { errorRules: localRuntime?.errorRules, env }) !== null)
    ) {
      const errorCode = failure.code ?? (failure.httpStatus === 403 ? "HTTP_403" : "ACCOUNT_FATAL_403");
      accountFatal = {
        reason: failure.message,
        errorCode,
        ...(failure.httpStatus !== undefined ? { httpStatus: failure.httpStatus } : {}),
      };
      if (isDelegateDirect)
        evLogBuf.push({
          type: "account_fatal",
          reason: failure.message,
          errorCode,
          ...(failure.httpStatus !== undefined ? { httpStatus: failure.httpStatus } : {}),
        });
      return;
    }
    pushErrorMessage(failure.message);
    if (isDelegateDirect) {
      evLogBuf.push({
        type: "error",
        message: failure.message,
        ...(failure.code ? { code: failure.code } : {}),
        ...(failure.httpStatus !== undefined ? { httpStatus: failure.httpStatus } : {}),
      });
      if (failure.message) stderrBuf.push(failure.message);
    } else if (!accountFatal && (localRuntime?.errorRules?.length || env.LEAF_PROVIDER_ERROR_RULES_JSON)) {
      const c = classifySlotFailure({
        text: failure.message,
        httpStatus: failure.httpStatus,
        errorCode: failure.code,
        rules: localRuntime?.errorRules,
        env,
      });
      if (c.outcome === "account_fatal") {
        accountFatal = {
          reason: failure.message,
          errorCode: c.errorCode ?? failure.code ?? "ACCOUNT_FATAL_403",
          ...(c.httpStatus !== undefined ? { httpStatus: c.httpStatus } : {}),
        };
      }
    }
  };

  const persistent =
    security.sandboxMode === "read_only"
      ? undefined
      : selectedRootWorkspace(params.actor, params.store, env, true);
  const reports = persistent
    ? ensureRootDeliverablesDirSync(persistent, { hostHomeDir: env.HOME ?? env.USERPROFILE })
    : null;
  const explicitDeliverablesDirs =
    security.sandboxMode === "read_only"
      ? []
      : [
          ...new Set([
            ...(cfg.additionalWritableDirs ?? []).map((dir) => path.resolve(dir)),
            ...(childEnv.LEAF_DELIVERABLES_DIR?.trim()
              ? [path.resolve(childEnv.LEAF_DELIVERABLES_DIR.trim())]
              : []),
          ]),
        ];
  const baseDeliverablesRoots = persistent
    ? reports
      ? [reports]
      : []
    : [path.basename(path.resolve(cwd)) === "deliverables" ? path.resolve(cwd) : path.join(cwd, "deliverables")];
  const writableDeliverablesRoots = [
    ...baseDeliverablesRoots,
    ...explicitDeliverablesDirs.filter((dir) => !baseDeliverablesRoots.includes(dir)),
  ];
  const deliverablesTracker = cfg.enableDeliverablesTracker
    ? createDeliverablesTurnTracker({
        cwd,
        allowedRoot: persistent ?? cwd,
        ...(explicitDeliverablesDirs.length > 0 ? { extraAllowedRoots: explicitDeliverablesDirs } : {}),
        writableDeliverablesRoots,
        readOnly: security.sandboxMode === "read_only",
      })
    : null;

  const evictAbandonedWarm = (abandoned: PersistentCliSessionHandle) =>
    evictAndCloseWarmHandle(workerLifecycle, params.actor.id, abandoned, {
      preserveSessionId: true,
      turnId: params.turnId,
      leaseEpoch: params.leaseEpoch,
      clearProxyLease: true,
      closeIfNotEvictedOnly: true,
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
      if (discoveryTurn || cfg.homeIsolation?.mode === "ephemeral" || envChangedOnStaticProcess) {
        const abandoned = activeWarmHandle;
        activeWarmHandle = null;
        await evictAbandonedWarm(abandoned);
      }
    }
    if (activeWarmHandle) {
      const candidateEnvFn = activeWarmHandle.updateTurnEnv;
      const candidateProxyFn = activeWarmHandle.updateTurnLeaseProxy;
      const hasEnv = typeof candidateEnvFn === "function";
      const hasProxy = typeof candidateProxyFn === "function";
      let proxyOk = true;
      if (hasProxy) {
        try {
          proxyOk =
            candidateProxyFn(
              hasPerTurnLease
                ? {
                    turnId: params.turnId,
                    ...(params.leaseEpoch !== undefined ? { leaseEpoch: params.leaseEpoch } : {}),
                  }
                : null,
            ) === true;
        } catch {
          proxyOk = false;
        }
      }
      const warmHasProxy = Boolean(
        activeWarmHandle.supportsPerTurnLeaseProxy || activeWarmHandle.leaseProxySocketPath || hasProxy,
      );
      if (
        (hasPerTurnLease && ((!hasEnv && !hasProxy) || (hasProxy && !proxyOk))) ||
        (effectiveRequireProxyWhenKernelSock &&
          Boolean(kernelSockPath) &&
          (!warmHasProxy || (hasProxy && !proxyOk)))
      ) {
        const abandoned = activeWarmHandle;
        activeWarmHandle = null;
        await evictAbandonedWarm(abandoned);
      } else {
        updateTurnEnvFn = candidateEnvFn;
        updateTurnLeaseProxyFn = candidateProxyFn;
        try {
          const warmProxyActive = effectiveForceStripKernelSocket || warmHasProxy;
          updateTurnEnvFn?.(
            sanitizeProxyTurnEnv(childEnv, activeWarmHandle.leaseProxySocketPath, warmProxyActive),
          );
        } catch {
          try {
            updateTurnLeaseProxyFn?.(null);
          } catch {}
          const abandoned = activeWarmHandle;
          activeWarmHandle = null;
          updateTurnEnvFn = undefined;
          updateTurnLeaseProxyFn = undefined;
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
            forbiddenPaths: [kernelSockPath, env.LEAF_KERNEL_SOCK?.trim() || ""].filter(Boolean),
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
      let openEnv =
        effectiveForceStripKernelSocket || prePopulatedProxySock
          ? sanitizeProxyTurnEnv(
              sanitizedChildEnv,
              prePopulatedProxySock,
              effectiveForceStripKernelSocket || Boolean(prePopulatedProxySock),
            )
          : sanitizedChildEnv;
      const shouldStartProxy = effectiveRequireProxyWhenKernelSock
        ? Boolean(kernelSockPath)
        : Boolean(workerLifecycle && hasPerTurnLease && kernelSockPath && !prePopulatedProxySock);

      if (shouldStartProxy) {
        try {
          const startedProxy = await startRunnerCtxProxy({
            kernelSockPath,
            actorId: params.actor.id,
            actorKind: params.actor.kind ?? null,
            parentId: params.actor.parentId ?? null,
            projectId: params.actor.projectId ?? null,
            baseRuntimeEnv: sanitizedChildEnv as Record<string, string>,
            executionLease: hasPerTurnLease
              ? {
                  turnId: params.turnId,
                  ...(params.leaseEpoch !== undefined ? { leaseEpoch: params.leaseEpoch } : {}),
                }
              : null,
            env,
          });
          const proxySock = startedProxy.proxySocketPath ?? startedProxy.runtimeEnv.LEAF_CTX_PROXY_SOCK ?? null;
          if (effectiveRequireProxyWhenKernelSock && !proxySock) {
            await startedProxy.close().catch(() => {});
            throw new Error("RunnerCtxProxy started without a socket path");
          }
          if (proxySock) activeDirectProxySock = proxySock;
          if (startedProxy.proxy) {
            warmLeaseProxy = startedProxy;
            updateTurnLeaseProxyFn = (lease) => {
              if (!startedProxy.proxy) return false;
              startedProxy.proxy.setExecutionLease(lease);
              return true;
            };
          }
          if (proxySock || startedProxy.proxy)
            openEnv = sanitizeProxyTurnEnv({ ...sanitizedChildEnv, ...startedProxy.runtimeEnv }, proxySock, true);
        } catch (proxyErr) {
          await warmLeaseProxy?.close().catch(() => {});
          warmLeaseProxy = null;
          activeDirectProxySock = null;
          updateTurnLeaseProxyFn = undefined;
          if (effectiveRequireProxyWhenKernelSock) {
            const prefix = mode === "native" ? "native_ctx_proxy_failed" : "delegate_ctx_proxy_failed";
            const msg = `${prefix}: ${errorMessage(proxyErr)}`;
            return makeResult({
              exitCode: 1,
              error: msg,
              errorMessages: [msg],
              stderr: msg,
              evLog: [{ type: "error", message: msg }],
            });
          }
        }
      }

      const preOpenCheck = cfg.verifyPreDispatch?.();
      if (preOpenCheck && !preOpenCheck.ok) {
        await warmLeaseProxy?.close().catch(() => {});
        warmLeaseProxy = null;
        activeDirectProxySock = null;
        updateTurnLeaseProxyFn = undefined;
        return makeResult({
          exitCode: null,
          aborted: true,
          error: preOpenCheck.reason,
          preDispatchAbortReason: preOpenCheck.reason,
          promptDispatched: false,
          sawSubstantiveTurnOutput: false,
        });
      }

      let spi: Awaited<ReturnType<typeof driver.open>>;
      const openAc = new AbortController();
      const forwardOpenAbort = () => {
        if (!openAc.signal.aborted) openAc.abort(params.turnAbort.signal.reason);
      };
      if (params.turnAbort.signal.aborted) forwardOpenAbort();
      else params.turnAbort.signal.addEventListener("abort", forwardOpenAbort, { once: true });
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
          security.sandboxMode === "read_only"
            ? []
            : [...new Set([...(reports ? [reports] : []), ...(cfg.additionalWritableDirs ?? [])])];
        spi = await driver.open({
          cwd,
          env: openEnv as Record<string, string>,
          ...(cfg.model ? { model: cfg.model } : {}),
          ...(cfg.effort ? { effort: cfg.effort } : {}),
          ...(cfg.subagents !== undefined ? { subagents: cfg.subagents } : {}),
          ...(cfg.resumeSid ? { sessionId: cfg.resumeSid } : {}),
          ...(cfg.extraArgs?.length ? { extraArgs: cfg.extraArgs } : {}),
          ...(cfg.homeIsolation ? { homeIsolation: cfg.homeIsolation } : {}),
          ...(cfg.agyProfileDir ? { agyProfileDir: cfg.agyProfileDir } : {}),
          ...(openAdditionalWritableDirs.length > 0 ? { additionalWritableDirs: openAdditionalWritableDirs } : {}),
          ...(readOnlyRoots.length > 0 ? { additionalReadOnlyDirs: readOnlyRoots } : {}),
          sandboxMode: security.sandboxMode,
          permissionMode: security.permissionMode,
          signal: openAc.signal,
        });
        const postOpenCheck = cfg.verifyPreDispatch?.();
        if (postOpenCheck && !postOpenCheck.ok) {
          await spi.dispose().catch(() => {});
          await warmLeaseProxy?.close().catch(() => {});
          warmLeaseProxy = null;
          activeDirectProxySock = null;
          updateTurnLeaseProxyFn = undefined;
          return makeResult({
            exitCode: null,
            aborted: true,
            error: postOpenCheck.reason,
            preDispatchAbortReason: postOpenCheck.reason,
            promptDispatched: false,
            sawSubstantiveTurnOutput: false,
          });
        }
      } catch (openErr) {
        await warmLeaseProxy?.close().catch(() => {});
        warmLeaseProxy = null;
        updateTurnLeaseProxyFn = undefined;
        const errObj =
          openErr && typeof openErr === "object"
            ? (openErr as {
                rpcCode?: unknown;
                stderrTail?: unknown;
                code?: unknown;
                reason?: unknown;
                timedOut?: unknown;
              })
            : null;
        const rawMsg = errorMessage(openErr);
        const errMsg =
          !isDelegateDirect && typeof errObj?.rpcCode === "number" && !rawMsg.includes(String(errObj.rpcCode))
            ? `${rawMsg} (${errObj.rpcCode})`
            : rawMsg;
        const stderrTail =
          typeof errObj?.stderrTail === "string" ? errObj.stderrTail : isDelegateDirect ? errMsg : "";
        const openErrorCode = typeof errObj?.code === "string" ? errObj.code : undefined;
        const openErrorReason = typeof errObj?.reason === "string" ? errObj.reason : undefined;
        const isTimedOut = !isDelegateDirect && Boolean(watchdogTimedOutReason() || errObj?.timedOut === true);
        const isAborted =
          (params.turnAbort.signal.aborted || (openErr instanceof Error && openErr.name === "AbortError")) &&
          !isTimedOut;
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
          exitCode: isAborted ? null : 1,
          aborted: isAborted,
          timedOut: isTimedOut,
          error: errMsg,
          ...(unresumableOpenError ? { capturedSessionId: null } : {}),
          ...(openErrorCode ? { openErrorCode } : {}),
          ...(openStructuredFailure ? { structuredFailure: openStructuredFailure } : {}),
          evLog: [
            {
              type: "error",
              message: errMsg,
              ...(openErrorCode ? { code: openErrorCode } : {}),
              ...(openErrorReason ? { reason: openErrorReason } : {}),
            },
          ],
        });
      } finally {
        params.turnAbort.signal.removeEventListener("abort", forwardOpenAbort);
      }
      const spiSupportsPerTurnEnv =
        "supportsPerTurnEnv" in spi
          ? (spi as { supportsPerTurnEnv?: unknown }).supportsPerTurnEnv !== false
          : true;
      if (
        spiSupportsPerTurnEnv &&
        "setTurnEnv" in spi &&
        typeof (spi as { setTurnEnv?: unknown }).setTurnEnv === "function"
      ) {
        const rawSetTurnEnv = (spi as { setTurnEnv: (e: NodeJS.ProcessEnv) => void }).setTurnEnv.bind(spi);
        const ownedProxySock =
          activeDirectProxySock ??
          (warmLeaseProxy?.proxy
            ? (warmLeaseProxy.proxySocketPath ?? warmLeaseProxy.runtimeEnv.LEAF_CTX_PROXY_SOCK ?? null)
            : prePopulatedProxySock);
        updateTurnEnvFn = (nextEnv) =>
          rawSetTurnEnv(
            sanitizeProxyTurnEnv(
              nextEnv,
              ownedProxySock,
              effectiveForceStripKernelSocket || Boolean(ownedProxySock),
            ),
          );
      }
      whenTurnExited = spi.whenTurnExited?.bind(spi);
      session = createHarnessSession(spi, { cwd, ...(localRuntime ? { slotId: localRuntime.id } : {}) });
    }

    const trackContext = createTurnContextTracker(params.turnId, {
      allowImplicitClaudeTurn: driver.continuationKey === "claude",
    });
    const activateContextOnPrompt = activatesTurnContextOnPrompt(session.driverId);
    // HarnessSessionKernel keeps the SPI-provided root ID separately. Legacy
    // test drivers may omit it and emit their own synthetic session IDs, so only
    // enforce the immutable root match when the SPI supplied one explicitly.
    const explicitRootSessionId = (session as unknown as { readonly spiRootSessionId?: string }).spiRootSessionId;
    disposeSession = session;
    if (session.externalSessionId) {
      capturedSessionId = session.externalSessionId;
      cfg.onSessionId?.(session.externalSessionId);
    }
    const deferSpawnReadyUntilTurnReady = Boolean(
      session.capabilities?.spawnsLazilyOnPrompt || (!activeWarmHandle && session.capabilities?.spawnsPerTurn),
    );
    let sawDeferredSpawnReady = !deferSpawnReadyUntilTurnReady;
    let deferredSpawnFallbackAtMs: number | null = null;
    if (!deferSpawnReadyUntilTurnReady) {
      timingTracker?.markSpawnReady();
    }

    // 3. Race-free subscribeRaw BEFORE inspecting session.status().
    const requireTurnStartedOnWarm = Boolean(
      activeWarmHandle && (activeWarmHandle.emitsTurnStarted || activeWarmHandle.supportsPerTurnEnv),
    );
    let awaitingSpontaneousEnd = false,
      sawExplicitTurnStart = false,
      sawOurTurnStart = !requireTurnStartedOnWarm,
      promptDispatched = false,
      sawSubstantiveTurnOutput = false;
    preTurnUsage = activeWarmHandle ? session.usage().value.withChildren : null;
    let lastSeenSeq = 0,
      exitCode: number | null = 0,
      exitSignal: NodeJS.Signals | null = null;
    let aborted = false,
      timedOut = false,
      exited = false,
      turnEndedNormal = false;
    let sawTurnEnd = false;
    let reportedDurationMs: number | undefined;
    let resolveDone!: () => void;
    const done = new Promise<void>((r) => {
      resolveDone = r;
    });
    let resolveExited!: () => void;
    const exitedPromise = new Promise<void>((r) => {
      resolveExited = r;
    });

    unsub = session.subscribeRaw((rec) => {
      if (rec.seq > lastSeenSeq) lastSeenSeq = rec.seq;
      const isRootAgent =
        (!explicitRootSessionId || rec.sessionId === session.rootSessionId) &&
        (!Array.isArray(rec.agentPath) || rec.agentPath.length === 0);
      if (rec.kind === "response" && rec.body.status === "exited") {
        if (!isRootAgent) {
          watchdog.onActivity({ nonFrame: true });
          return;
        }
        watchdog.onRuntimeEvent?.("process_exited");
        exited = true;
        if (rec.body.signal) exitSignal = rec.body.signal;
        if (rec.body.failure) recordHarnessFailure(rec.body.failure, false);
        if (!aborted && rec.body.exitCode !== null && exitCode === 0) exitCode = rec.body.exitCode;
        if (!turnEndedNormal && !aborted) {
          if (params.turnAbort.signal.aborted && !timedOut && !watchdogTimedOutReason()) {
            aborted = true;
            exitCode = null;
          } else {
            exitCode = rec.body.exitCode !== null && rec.body.exitCode !== 0 ? rec.body.exitCode : 1;
            if (!rec.body.failure && rec.body.signal) {
              const sigMsg = `process exited with signal ${rec.body.signal}`;
              pushErrorMessage(sigMsg);
              if (isDelegateDirect) {
                stderrBuf.push(sigMsg);
                evLogBuf.push({ type: "error", message: sigMsg });
              }
            }
          }
        }
        resolveExited();
        resolveDone();
        return;
      }
      const isProgressFrame =
        !isRootAgent ||
        (rec.kind === "frame" &&
          (rec.frameType === "agy-legacy/assistant_text" ||
            rec.events.some(
              (ev) =>
                ev.type === "thinking_delta" ||
                (ev.type === "text_delta" && !ev.provisional) ||
                ev.type === "tool_started" ||
                ev.type === "tool_updated" ||
                ev.type === "tool_ended" ||
                ev.type === "artifact_produced" ||
                ev.type === "usage_updated",
            )));
      watchdog.onActivity({ setupOnly: !isProgressFrame, nonFrame: rec.kind !== "frame" });
      if (rec.kind !== "frame") return;
      workerLifecycle?.observeEvent(params.actor.id, rec);
      if (!isRootAgent) {
        if (promptDispatched && sawOurTurnStart && rec.events.some((ev) => ev.type === "usage_updated")) {
          sawTurnUsage = true;
          sawSubagentUsage = true;
        }
        return;
      }

      // Side-channel frames emitted strictly by `createAgyCliExecutorDriver` (distinct from real `agy/error` frames).
      if (rec.frameType === "agy-legacy/assistant_text" && rec.native && typeof rec.native === "object") {
        const text = (rec.native as { text?: unknown }).text;
        if (typeof text === "string") {
          if (promptDispatched && sawOurTurnStart && text.trim().length > 0) sawSubstantiveTurnOutput = true;
          timingTracker?.markFirstStreamEvent(rec.receivedAt);
          cfg.onEmitStream?.({ type: "text_delta", text });
        }
        return;
      }
      if (rec.frameType === "agy-legacy/error" && rec.native && typeof rec.native === "object") {
        const failure = (rec.native as { failure?: ClassifiedFailure }).failure;
        if (failure) recordHarnessFailure(failure, false);
        return;
      }

      const frameNative =
        rec.native && typeof rec.native === "object"
          ? (rec.native as {
              exitCode?: number | null;
              postResultExit?: boolean;
              inputId?: string;
              timedOut?: boolean;
              durationMs?: number;
              spawnedAtMs?: number;
              readyAtMs?: number;
              acceptedAtMs?: number;
              measured?: boolean;
            })
          : null;
      const isPostResultExitFrame =
        rec.frameType === "stream-json/turn_ended" && frameNative?.postResultExit === true;
      const frameInputId = typeof frameNative?.inputId === "string" ? frameNative.inputId : undefined;
      const isMismatchedTurnEndFrame = Boolean(frameInputId !== undefined && frameInputId !== params.turnId);
      if (deferSpawnReadyUntilTurnReady && !isMismatchedTurnEndFrame) {
        if (
          rec.frameType === "stream-json/turn_started" &&
          typeof frameNative?.spawnedAtMs === "number" &&
          Number.isFinite(frameNative.spawnedAtMs)
        ) {
          deferredSpawnFallbackAtMs = frameNative.spawnedAtMs;
        } else if (rec.frameType === "stream-json/session_ready") {
          const readyAtMs =
            typeof frameNative?.readyAtMs === "number" && Number.isFinite(frameNative.readyAtMs)
              ? frameNative.readyAtMs
              : rec.receivedAt;
          const measured = frameNative?.measured !== false;
          if (!sawDeferredSpawnReady) {
            sawDeferredSpawnReady = true;
            timingTracker?.markSpawnReady(readyAtMs, { measured });
            timingTracker?.markPromptDispatched(readyAtMs, { force: true });
          }
          return;
        } else if (rec.frameType === "stream-json/prompt_accepted") {
          const acceptedAtMs =
            typeof frameNative?.acceptedAtMs === "number" && Number.isFinite(frameNative.acceptedAtMs)
              ? frameNative.acceptedAtMs
              : rec.receivedAt;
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
        if (ev.type === "turn_ended" && context.mismatched) {
          // A delayed completion from an older native turn must not settle the
          // current attempt or trigger the synthetic stream-json exit path.
          rejectedStaleTurnEnd = true;
          continue;
        }
        if (ev.type === "turn_ended" && context.stale && context.active && sawTurnEnd) {
          rejectedStaleTurnEnd = true;
          continue;
        }
        if (ev.type === "turn_started") {
          if (
            ev.inputId === params.turnId ||
            (ev.inputId === undefined && promptDispatched && !awaitingSpontaneousEnd && !sawOurTurnStart)
          ) {
            awaitingSpontaneousEnd = false;
            if (ev.inputId === params.turnId) sawExplicitTurnStart = true;
            if (!sawOurTurnStart) preTurnUsage = session.usage().value.withChildren;
            sawOurTurnStart = true;
          } else if (!sawOurTurnStart) awaitingSpontaneousEnd = true;
          continue;
        }
        const evInputId =
          ev.type === "turn_ended" && "inputId" in ev && typeof (ev as { inputId?: unknown }).inputId === "string"
            ? (ev as { inputId: string }).inputId
            : frameInputId;
        const isMismatchedTurnEnd = Boolean(evInputId !== undefined && evInputId !== params.turnId);
        if (!sawOurTurnStart) {
          if (ev.type === "turn_ended") {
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
        if ((ev.type === "turn_ended" || ev.type === "compaction_updated") && isMismatchedTurnEnd) continue;
        if (
          (ev.type === "compaction_updated" || ev.type === "usage_updated") &&
          (!promptDispatched || context.stale || sawTurnEnd || isMismatchedTurnEnd)
        ) {
          if (ev.type === "usage_updated") {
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
          const delegateEv = {
            ...ev,
            seq: rec.seq,
            receivedAt: rec.receivedAt,
            sessionId: rec.sessionId,
            agentPath: rec.agentPath,
          };
          cfg.onDelegateEvent?.(delegateEv);
          if (ev.type !== "stderr_chunk") {
            evLogBuf.push(delegateEv as unknown as Record<string, unknown>);
          }
        }

        if (ev.type === "session_opened") {
          capturedSessionId = ev.externalSessionId;
          cfg.onSessionId?.(ev.externalSessionId);
          // Prefer Claude's own init frame when host credentials were filtered before spawn.
          if (driver.continuationKey === "claude") {
            const source = (rec.native as { apiKeySource?: unknown } | null)?.apiKeySource;
            if (source === "none") observedBillingMode = "subscription_estimated";
            if (source === "ANTHROPIC_API_KEY") observedBillingMode = "billed";
          }
        } else if (ev.type === "thinking_delta") {
          if (promptDispatched && ev.text.trim().length > 0) sawSubstantiveTurnOutput = true;
          if (!isDelegateDirect) {
            timingTracker?.markFirstStreamEvent(rec.receivedAt);
            if (ev.text) {
              params.live.emitDelta("thinking", ev.text);
              cfg.onThinkingText?.(ev.text, rec.receivedAt);
              cfg.onEmitStream?.({ type: "thinking_delta", text: ev.text });
            } else {
              params.live.emit({ kind: "status", text: "running" });
              cfg.onBumpStreamEvents?.();
            }
          }
        } else if (ev.type === "text_delta" && !ev.provisional) {
          if (promptDispatched && ev.text.trim().length > 0) sawSubstantiveTurnOutput = true;
          deltaBuf.push(ev.text);
          if (isDelegateDirect) currentSegmentBuf.push(ev.text);
          else {
            timingTracker?.markFirstStreamEvent(rec.receivedAt);
            params.live.emitDelta("token", ev.text, INTERNAL_WORKLOG_META);
            cfg.onEmitStream?.({ type: "text_delta", text: ev.text });
          }
        } else if (ev.type === "tool_started") {
          if (promptDispatched) {
            sawSubstantiveTurnOutput = true;
            sawToolCall = true;
          }
          activity.start(ev.callId, ev.toolName, ev.input);
          deliverablesTracker?.onToolStarted(ev);
          if (isDelegateDirect) flushDelegateSegment();
          else {
            cfg.onToolStart?.(
              ev.toolName,
              ev.callId,
              formatAgyToolInputDetail(ev.toolName, ev.input),
              rec.receivedAt,
              resolveAgyToolInputSummary(ev.toolName, ev.input),
            );
          }
        } else if (ev.type === "tool_updated") {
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
                params.live.emitDelta("tool_stdout", ev.progress, { ...(ev.callId ? { callId: ev.callId } : {}) });
              }
              params.live.emit({
                kind: "status",
                text: "running",
                meta: {
                  callId: ev.callId,
                  toolUpdated: true,
                  ...(ev.progress ? { progress: ev.progress } : {}),
                },
              });
            }
            cfg.onBumpStreamEvents?.();
          }
        } else if (ev.type === "tool_ended") {
          if (promptDispatched) {
            sawSubstantiveTurnOutput = true;
            sawToolCall = true;
          }
          activity.end(ev.callId);
          deliverablesTracker?.onToolEnded(ev);
          if (isDelegateDirect) flushDelegateSegment();
          else {
            const outputExitCode =
              typeof ev.output?.exitCode === "number" && Number.isFinite(ev.output.exitCode)
                ? ev.output.exitCode
                : ev.output?.isError
                  ? 1
                  : 0;
            cfg.onToolEnd?.(
              ev.toolName,
              ev.callId,
              formatAgyToolOutputDetail(ev.output),
              Boolean(ev.output?.isError),
              rec.receivedAt,
              outputExitCode,
            );
          }
        } else if (ev.type === "compaction_updated" && !isDelegateDirect) {
          const completion = completedNativeCompaction(ev);
          if (completion) {
            nativeCompaction = completion;
            cfg.onNativeCompaction?.(completion);
          }
          forwardDelegateEventToLive({ ...ev, ts: rec.receivedAt }, params.live);
        } else if (ev.type === "usage_updated") {
          sawTurnUsage = true;
          sawRootUsage = true;
          const nativeBillingMode =
            rec.native && typeof rec.native === "object"
              ? (rec.native as { billingMode?: unknown }).billingMode
              : undefined;
          if (nativeBillingMode === "local_free") {
            if (observedBillingMode !== "billed") observedBillingMode = "local_free";
          } else if (nativeBillingMode === "billed") {
            observedBillingMode = "billed";
          } else if (nativeBillingMode === "subscription_estimated" && observedBillingMode === undefined) {
            observedBillingMode = "subscription_estimated";
          }
          const usageKind = ev.usageKind ?? ev.usage.usageKind;
          lastUsageKind = usageKind;
          // The folded session snapshot also contains rejected readings. Never
          // fall back to it after seeing stale data or a synthesized Codex total.
          const explicitNativeCtx = hasExplicitContextTokensInNativeFrame(rec.native);
          if (
            ev.stale ||
            (rec.frameType === "codex/turn.completed" && usageKind === "turn_total" && !explicitNativeCtx)
          ) {
            rejectedContext = true;
            continue;
          }
          if (
            usageKind === "turn_total" &&
            (ev.usage.inputTokens > 0 ||
              ev.usage.outputTokens > 0 ||
              (ev.usage.cacheReadTokens ?? 0) > 0 ||
              (ev.usage.cacheWriteTokens ?? 0) > 0)
          ) {
            turnTotalUsageCount += 1;
          }
          observedContextWindow = validContextWindow(ev.contextWindow) ?? observedContextWindow;
          const rawAuthCtx = ev.contextTokens ?? ev.usage.contextTokens;
          const authCtx =
            typeof rawAuthCtx === "number" && Number.isFinite(rawAuthCtx) && rawAuthCtx > 0
              ? Math.floor(rawAuthCtx)
              : undefined;
          lastAuthoritativeCtx = authCtx;
          const rawRoot = session.usage().value.root;
          const skipDelta =
            usageKind !== "step" &&
            isCumulativeSessionUsage({
              usage: { ...rawRoot, ...(usageKind !== undefined ? { usageKind } : {}) },
              rawCli,
              targetContinuationKey: driver.continuationKey,
            });
          const isResultFrame = rec.frameType === "agy/result" || rec.frameType === "claude/result";
          const isAuthEventCtx =
            typeof ev.contextTokens === "number" &&
            Number.isFinite(ev.contextTokens) &&
            ev.contextTokens > 0 &&
            !isResultFrame;
          let liveStepCtx: number | undefined;
          if ((usageKind === "step" || usageKind === undefined) && !isResultFrame) {
            const ctxTok =
              authCtx ??
              (ev.usage.inputTokensIncludesCache === true
                ? Math.max(
                    ev.usage.inputTokens,
                    (ev.usage.cacheReadTokens ?? 0) + (ev.usage.cacheWriteTokens ?? 0),
                  )
                : ev.usage.inputTokens + (ev.usage.cacheReadTokens ?? 0) + (ev.usage.cacheWriteTokens ?? 0));
            if (Number.isFinite(ctxTok) && ctxTok > 0) {
              lastStepContextTokens = turnContextTokens = liveStepCtx = Math.floor(ctxTok);
              sawStepUsage = true;
              if (promptDispatched) sawSubstantiveTurnOutput = true;
            }
          } else if (
            usageKind === "turn_total" &&
            !sawStepUsage &&
            (!skipDelta || explicitNativeCtx || isAuthEventCtx) &&
            authCtx !== undefined
          ) {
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
          } else if (
            !sawStepUsage &&
            (!skipDelta || explicitNativeCtx || isAuthEventCtx) &&
            authCtx !== undefined
          ) {
            turnContextTokens = authCtx;
            if (!isResultFrame) liveStepCtx = authCtx;
          } else if (!isResultFrame && isAuthEventCtx && authCtx !== undefined) {
            lastStepContextTokens = turnContextTokens = liveStepCtx = authCtx;
          }
          if (liveStepCtx !== undefined && liveStepCtx > 0) {
            if (authCtx !== undefined) {
              cfg.onStepContextTokens?.(
                liveStepCtx,
                context.messageId,
                observedContextWindow,
                rec.events.some((e) => e.type === "turn_ended") ? undefined : session.steer?.bind(session),
              );
            } else {
              cfg.onLiveContextTokens?.(liveStepCtx, observedContextWindow);
            }
          } else if (isResultFrame && turnContextTokens !== undefined && turnContextTokens > 0) {
            cfg.onLiveContextTokens?.(turnContextTokens, observedContextWindow);
          }
        } else if (ev.type === "stderr_chunk") {
          stderrBuf.push(ev.text);
        } else if (ev.type === "turn_ended") {
          sawTurnEnd = true;
          if (ev.finalText !== undefined) {
            if (Buffer.byteLength(ev.finalText, "utf8") > textMaxBytes) {
              const clamped = createBoundedTextBuffer(textMaxBytes);
              clamped.push(ev.finalText);
              resultText = clamped.toString();
            } else {
              resultText = ev.finalText;
            }
            resultTextFromSyntheticEnd = rec.frameType === "stream-json/turn_ended";
            if (promptDispatched && ev.finalText.trim().length > 0) sawSubstantiveTurnOutput = true;
          }
          if (ev.outcome === "completed") turnEndedNormal = true;
          else if (ev.outcome === "cancelled") {
            const localAbort = params.turnAbort.signal.aborted || timedOut || Boolean(watchdogTimedOutReason());
            if (!localAbort && ev.failure) {
              if (exitCode === 0) exitCode = 1;
              if (isDelegateDirect) {
                recordStructuredFailure(ev.failure);
                stderrBuf.push(ev.failure.message);
              } else recordHarnessFailure(ev.failure, rec.frameType === "stream-json/turn_ended");
            } else if (timedOut || watchdogTimedOutReason()) {
              if (exitCode === 0) exitCode = 1;
            } else {
              aborted = true;
              exitCode = null;
            }
          } else if (ev.outcome === "failed") {
            if (exitCode === 0 || isDelegateDirect) exitCode = 1;
            if (ev.failure) {
              if (isDelegateDirect) {
                recordStructuredFailure(ev.failure);
                if (ev.failure.message) stderrBuf.push(ev.failure.message);
              } else recordHarnessFailure(ev.failure, rec.frameType === "stream-json/turn_ended");
            }
          }
          resolveDone();
        }
      }
      if (
        rec.frameType === "stream-json/turn_ended" &&
        !isMismatchedTurnEndFrame &&
        !rejectedStaleTurnEnd &&
        (sawOurTurnStart || (promptDispatched && !awaitingSpontaneousEnd && !isPostResultExitFrame)) &&
        frameNative
      ) {
        exited = true;
        resolveExited();
        if (frameNative.timedOut === true) timedOut = true;
        if (typeof frameNative.durationMs === "number") reportedDurationMs = frameNative.durationMs;
        if (!aborted && frameNative.exitCode !== undefined) exitCode = frameNative.exitCode;
      }
    });

    const statusAfterSub = session.status();
    if (statusAfterSub.seq > lastSeenSeq) lastSeenSeq = statusAfterSub.seq;
    preTurnUsage = activeWarmHandle ? session.usage().value.withChildren : null;
    if (statusAfterSub.value.state === "exited") {
      exited = true;
      if (!turnEndedNormal && !aborted) exitCode = 1;
      resolveExited();
      resolveDone();
    } else if (activeWarmHandle && statusAfterSub.value.state === "running") {
      awaitingSpontaneousEnd = true;
      sawOurTurnStart = false;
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
      void session.abort("stop").catch(() => {});
    };
    onTurnAbort = requestStop;
    cfg.onHandshakeAbortSetter?.(onTurnAbort);
    params.turnAbort.signal.addEventListener("abort", onTurnAbort, { once: true });
    if (cfg.timeoutMs && cfg.timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        requestStop();
      }, cfg.timeoutMs);
      timer.unref();
    }

    let promptRejectCode: string | undefined;
    const rejectPrompt = (code: string | undefined, message: string | undefined, failure?: ClassifiedFailure) => {
      promptRejectCode = code;
      promptDispatched = false;
      sawSubstantiveTurnOutput = false;
      if (code === "cancelled" && !timedOut && !watchdogTimedOutReason()) {
        aborted = true;
        exitCode = null;
      } else {
        exitCode = 1;
        const alreadyRecorded = Boolean(
          failure && structuredFailure?.kind === failure.kind && structuredFailure?.message === failure.message,
        );
        if (failure) {
          if (isDelegateDirect) {
            recordStructuredFailure(failure);
          } else if (!alreadyRecorded) {
            recordHarnessFailure(failure, false);
          }
        }
        const errMsg = message ?? failure?.message ?? "prompt rejected";
        if (!alreadyRecorded) {
          if (!failure || isDelegateDirect) pushErrorMessage(errMsg);
          if (isDelegateDirect) {
            stderrBuf.push(errMsg);
            evLogBuf.push({
              type: "error",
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
    const imageUrls = inboxImageUrls(
      params.peekedInbox,
      params.actor,
      childEnv.LEAF_UPLOADS_DIR,
      childEnv.LEAF_ATTACHMENTS_DIR,
    );
    using uploads = await oarUploadImages(
      session.driverId,
      imageUrls,
      childEnv,
      cwd,
      undefined,
      params.turnAbort.signal,
    );
    if (params.turnAbort.signal.aborted || timedOut) {
      const isTimedOut = Boolean(watchdogTimedOutReason()) || timedOut;
      aborted = !isTimedOut;
      timedOut = isTimedOut;
      exitCode = isTimedOut ? 1 : null;
      const exitedNow = exited || session.status().value.state === "exited";
      retainedProcessExited = exitedNow;
      if (
        !forcedDisposal &&
        !isTimedOut &&
        activeWarmHandle &&
        workerLifecycle &&
        !cfg.isHandshake &&
        !cfg.isOneShot &&
        session.capabilities.supportsPersistentSession &&
        !exitedNow
      ) {
        workerLifecycle.attachSessionHandle(params.actor.id, activeWarmHandle, {
          afterSeq: lastSeenSeq,
          turnId: params.turnId,
          leaseEpoch: params.leaseEpoch,
        });
        shouldRetainSession = !activeWarmHandle.isExited();
        retainedSessionHandle = shouldRetainSession ? activeWarmHandle : null;
        retainedProcessExited = !shouldRetainSession;
      }
      return makeResult({
        exitCode,
        exitSignal,
        aborted,
        timedOut,
        error: errorMessages.join("\n") || undefined,
        usedWarmHandle: Boolean(activeWarmHandle),
        capturedSessionId: session.externalSessionId ?? capturedSessionId,
        retainedSessionHandle,
        retainedProcessExited,
      });
    }

    const prePromptCheck = cfg.verifyPreDispatch?.();
    if (prePromptCheck && !prePromptCheck.ok) {
      return makeResult({
        exitCode: null,
        aborted: true,
        error: prePromptCheck.reason,
        preDispatchAbortReason: prePromptCheck.reason,
        usedWarmHandle: Boolean(activeWarmHandle),
        capturedSessionId: null,
        promptDispatched: false,
        sawSubstantiveTurnOutput: false,
        retainedSessionHandle: null,
        retainedProcessExited: false,
      });
    }

    if (!deferSpawnReadyUntilTurnReady) {
      timingTracker?.markPromptDispatched();
    } else {
      deferredSpawnFallbackAtMs = Date.now();
    }
    const useAfterTurnDelivery = Boolean(
      activeWarmHandle && !exited && (awaitingSpontaneousEnd || session.status().value.state === "running"),
    );
    if (useAfterTurnDelivery && !awaitingSpontaneousEnd) {
      awaitingSpontaneousEnd = true;
      sawOurTurnStart = false;
    }
    if (!useAfterTurnDelivery && !awaitingSpontaneousEnd && !requireTurnStartedOnWarm) {
      preTurnUsage = session.usage().value.withChildren;
      sawOurTurnStart = true;
    }
    if (activateContextOnPrompt) trackContext.activate();
    promptDispatched = true;
    let tracedRequest: import("../../../store/src/index.ts").TraceRequest | undefined;
    if (!exited) {
      watchdog.onRuntimeEvent?.("prompt_pending", session.driverId);
      const promptInput = {
        inputId: params.turnId,
        signal: params.turnAbort.signal,
        ...uploads.prompt(cfg.attemptPrompt),
      };
      const recordDispatch = () => {
        tracedRequest = params.trace?.cli(
          promptInput.text,
          cfg.model ?? params.actor.model ?? cfg.rawCli,
          cfg.resumeSid ? "resume" : "main",
          { artifacts: promptInput.artifacts, effort: cfg.effort },
        );
      };
      recordDispatch();
      if (useAfterTurnDelivery) {
        const dRes = await Promise.race([session.deliver({ ...promptInput, when: "after_turn" }), forced.promise]);
        if (dRes?.landed === "rejected") {
          const dFailure = "failure" in dRes ? (dRes as { failure?: ClassifiedFailure }).failure : undefined;
          rejectPrompt(dRes.code, dRes.message, dFailure);
        }
      } else {
        let pRes = await Promise.race([session.prompt(promptInput), forced.promise]);
        if (
          !isDelegateDirect &&
          activeWarmHandle &&
          pRes &&
          !pRes.ok &&
          isTurnAlreadyActiveFailure({ code: pRes.code, text: pRes.message }) &&
          !timedOut &&
          !params.turnAbort.signal.aborted &&
          !exited &&
          session.status().value.state !== "exited"
        ) {
          await new Promise<void>((r) => {
            const t = setTimeout(r, 120);
            t.unref?.();
          });
          const preRetryPromptCheck = cfg.verifyPreDispatch?.();
          if (preRetryPromptCheck && !preRetryPromptCheck.ok) {
            return makeResult({
              exitCode: null,
              aborted: true,
              error: preRetryPromptCheck.reason,
              preDispatchAbortReason: preRetryPromptCheck.reason,
              usedWarmHandle: Boolean(activeWarmHandle),
              capturedSessionId: null,
              promptDispatched: false,
              sawSubstantiveTurnOutput: false,
              retainedSessionHandle: null,
              retainedProcessExited: false,
            });
          }
          if (
            !timedOut &&
            !params.turnAbort.signal.aborted &&
            !exited &&
            session.status().value.state !== "exited"
          ) {
            recordDispatch();
            pRes = await Promise.race([session.prompt(promptInput), forced.promise]);
          }
        }
        if (pRes && !pRes.ok) rejectPrompt(pRes.code, pRes.message, pRes.failure);
      }
      if (!forcedDisposal) watchdog.onRuntimeEvent?.("prompt_settled");
    }
    await done;
    clearTimeout(abortGraceTimer);
    clearTimeout(timer);
    params.turnAbort.signal.removeEventListener("abort", onTurnAbort);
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
    if (tracedRequest && capturedSessionId && session.readTranscript) {
      const transcript = await session.readTranscript(
        capturedSessionId, tracedRequest.historyAndTools.messages[0]!.content,
        params.trace?.transcriptCursor(params.store.db, cfg.resumeSid),
      ).catch(() => undefined);
      if (transcript) tracedRequest.harness = transcript;
    }
    const exitedNow = exited || session.status().value.state === "exited";
    retainedProcessExited = exitedNow;

    // 4. Only a completed turn or a cooperative stop can leave a reusable session.
    const canRetainWarmSession =
      persistent &&
      !forcedDisposal &&
      cfg.homeIsolation?.mode !== "ephemeral" &&
      !discoveryTurn &&
      Boolean(workerLifecycle) &&
      !cfg.isHandshake &&
      !cfg.isOneShot &&
      !exitedNow;
    const isPostEndCutoffAbort =
      typeof params.turnAbort.signal.reason === "string" &&
      params.turnAbort.signal.reason.trim() === CTX_POST_END_CUTOFF_REASON;
    const intReason =
      canRetainWarmSession && cfg.allowCooperativeInterruptRetention
        ? (cfg.stepInterrupt?.wasTriggered() ? cfg.stepInterrupt.getReason()?.trim() : undefined) ||
          params.getInterrupted?.()?.reason?.trim() ||
          (typeof params.turnAbort.signal.reason === "string" ? params.turnAbort.signal.reason.trim() : "")
        : "";
    const isCooperativeStage2Interrupt =
      canRetainWarmSession &&
      Boolean(cfg.allowCooperativeInterruptRetention) &&
      aborted &&
      !timedOut &&
      !watchdogTimedOutReason() &&
      !accountFatal &&
      exitCode === null &&
      errorMessages.length === 0 &&
      session.status().value.state === "idle" &&
      (isUserStopInterruptReason(intReason) ||
        isIntentionalPreemptionInterruptReason(intReason) ||
        isPostEndCutoffAbort);
    const turnHealthyForWarmRetention =
      canRetainWarmSession &&
      !timedOut &&
      !watchdogTimedOutReason() &&
      !accountFatal &&
      ((exitCode === 0 &&
        !aborted &&
        (!params.turnAbort.signal.aborted || isPostEndCutoffAbort) &&
        turnEndedNormal) ||
        isCooperativeStage2Interrupt);

    if (workerLifecycle && turnHealthyForWarmRetention) {
      const ownedLeaseProxy = warmLeaseProxy;
      let releaseWarmLease: (() => Promise<void>) | null = null;
      let exitLeaseUnsub: (() => void) | null = null;
      let warmLeaseReleasePromise: Promise<void> | null = null;
      const releaseWarmLeaseOnce = (): Promise<void> => {
        if (exitLeaseUnsub) {
          const fn = exitLeaseUnsub;
          exitLeaseUnsub = null;
          try {
            fn();
          } catch {}
        }
        if (!warmLeaseReleasePromise) {
          const fn = releaseWarmLease;
          releaseWarmLease = null;
          warmLeaseReleasePromise = fn ? fn().catch(() => {}) : Promise.resolve();
        }
        return warmLeaseReleasePromise;
      };
      let warmLeaseOk = true;
      if (!activeWarmHandle && cfg.acquirePersistentWarmLease) {
        try {
          releaseWarmLease = await cfg.acquirePersistentWarmLease();
        } catch {
          releaseWarmLease = null;
        }
        if (!releaseWarmLease) warmLeaseOk = false;
      }
      // Re-check process liveness AFTER awaiting acquirePersistentWarmLease().
      // If the child exited during the async lease window, abort retention, release the lease,
      // and let outer `finally` close `warmLeaseProxy` and dispose `disposeSession`.
      const exitedAfterWarmLease = exited || session.status().value.state === "exited";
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
          exitLeaseUnsub = session.subscribeRaw(
            (rec) => {
              if (
                rec.kind === "response" &&
                rec.body.status === "exited" &&
                (!Array.isArray(rec.agentPath) || rec.agentPath.length === 0)
              ) {
                void closeProcessOnce();
              }
            },
            { afterSeq: lastSeenSeq },
          );
        }
        retainedSessionHandle =
          activeWarmHandle ??
          ({
            driverId: cfg.retainedDriverId,
            continuationKey: cfg.retainedContinuationKey,
            runtimeId: localRuntime?.id ?? null,
            worktreeRoot,
            model: cfg.model ?? null,
            effort: cfg.effort ?? null,
            subagents: cfg.subagents ?? null,
            sandboxMode: cfg.retainedSandboxMode ?? security.sandboxMode,
            permissionMode: security.permissionMode,
            envFingerprint: currentEnvFingerprint,
            reauthEpoch: cfg.reauthEpoch ?? null,
            compactBoundary: cfg.compactBoundary ?? null,
            compactSeq: cfg.compactSeq ?? null,
            hasRootToken: cfg.hasRootToken,
            rootTokenExpiresAtMs: cfg.rootTokenExpiresAtMs,
            supportsPerTurnEnv: Boolean(updateTurnEnvFn),
            supportsPerTurnLeaseProxy: Boolean(ownedLeaseProxy?.proxy),
            leaseProxySocketPath:
              activeDirectProxySock ??
              (ownedLeaseProxy?.proxy
                ? (ownedLeaseProxy.proxySocketPath ?? ownedLeaseProxy.runtimeEnv.LEAF_CTX_PROXY_SOCK ?? null)
                : null),
            emitsTurnStarted: sawExplicitTurnStart || Boolean(updateTurnEnvFn),
            ...(updateTurnEnvFn ? { updateTurnEnv: updateTurnEnvFn } : {}),
            ...(updateTurnLeaseProxyFn ? { updateTurnLeaseProxy: updateTurnLeaseProxyFn } : {}),
            get pid() {
              return session.pid ?? null;
            },
            get externalSessionId() {
              return session.externalSessionId ?? capturedSessionId;
            },
            session,
            isExited: () => exited || session.status().value.state === "exited",
            getActiveBackgroundTasks: () => session.status().value.activeBackgroundTasks,
            subscribeRaw: (observer, subOpts) => session.subscribeRaw((rec) => observer(rec), subOpts),
            abortTurn: async (reason = "stop") => {
              await session.abort(reason);
            },
            stopTask: async (taskId: string) => (await session.stopTask(taskId)).ok,
            closeProcess: closeProcessOnce,
          } as PersistentCliSessionHandle);
        try {
          workerLifecycle.attachSessionHandle(params.actor.id, retainedSessionHandle, {
            afterSeq: lastSeenSeq,
            turnId: params.turnId,
            leaseEpoch: params.leaseEpoch,
          });
          shouldRetainSession = !exited && session.status().value.state !== "exited";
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
      const rawRootCtx =
        !rejectedContext &&
        !skipDelta &&
        typeof base.contextTokens === "number" &&
        Number.isFinite(base.contextTokens) &&
        base.contextTokens > 0
          ? Math.floor(base.contextTokens)
          : undefined;
      const warmSubagentRootCtx =
        !rejectedContext &&
        !sawRootUsage &&
        sawSubagentUsage &&
        activeWarmHandle &&
        typeof preTurnUsage?.contextTokens === "number" &&
        Number.isFinite(preTurnUsage.contextTokens) &&
        preTurnUsage.contextTokens > 0
          ? Math.floor(preTurnUsage.contextTokens)
          : undefined;
      const singleStepTurnTotalCtx =
        !rejectedContext &&
        !skipDelta &&
        effKind === "turn_total" &&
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
        inputTokens: base.inputTokens,
        outputTokens: base.outputTokens,
        ...(base.thinkingTokens ? { thinkingTokens: base.thinkingTokens } : {}),
        ...(base.cacheReadTokens ? { cacheReadTokens: base.cacheReadTokens } : {}),
        ...(base.cacheWriteTokens ? { cacheWriteTokens: base.cacheWriteTokens } : {}),
        ...(base.totalTokens ? { totalTokens: base.totalTokens } : {}),
        ...(resolvedCtx !== undefined && resolvedCtx > 0 ? { contextTokens: resolvedCtx } : {}),
        ...(typeof base.inputTokensIncludesCache === "boolean"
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
          const segText = sawToolBoundary
            ? trailing.trim().length > 0
              ? trailing
              : lastNonEmptySegment || deltaBuf.toString()
            : deltaBuf.toString();
          return resultText !== undefined &&
            !(resultTextFromSyntheticEnd && sawToolBoundary && segText.trim().length > 0)
            ? resultText
            : segText || resultText || "";
        })()
      : (nonEmpty(resultText) ?? nonEmpty(deltaBuf.toString()) ?? "");

    // A warm snapshot may still describe the previous turn. A stale frame can also
    // seed a window that the fold carries into later frames with no window of their own.
    if (observedContextWindow === undefined && !activeWarmHandle && !rejectedContext) {
      const snapshot = session.contextUsage?.().value;
      if (!snapshot?.stale) observedContextWindow = validContextWindow(snapshot?.window);
    }

    return makeResult({
      exitCode,
      exitSignal,
      aborted,
      timedOut,
      durationMs: reportedDurationMs ?? Date.now() - startedAt,
      error: errorMessages.join("\n") || undefined,
      ...(promptRejectCode ? { promptRejectCode } : {}),
      usedWarmHandle: Boolean(activeWarmHandle),
      capturedSessionId,
      usage,
      sawStepUsage,
      lastStepContextTokens: isDelegateDirect ? (turnContextTokens ?? 0) : lastStepContextTokens,
      ...(observedContextWindow !== undefined ? { contextWindowTokens: observedContextWindow } : {}),
      promptDispatched,
      sawSubstantiveTurnOutput,
      primaryText,
      retainedSessionHandle,
      retainedProcessExited,
    });
  } catch (err) {
    if (sawTurnUsage && disposeSession) {
      const delta = resolveTurnUsageDelta();
      if (delta) {
        cfg.onUnreturnedUsage?.(
          { ...delta.base, ...(delta.effKind !== undefined ? { usageKind: delta.effKind } : {}) },
          disposeSession.externalSessionId ?? capturedSessionId,
        );
      }
    }
    throw err;
  } finally {
    activity.dispose();
    clearTimeout(abortGraceTimer);
    cfg.onHandshakeAbortSetter?.(null);
    if (onTurnAbort) params.turnAbort.signal.removeEventListener("abort", onTurnAbort);
    if (timer) clearTimeout(timer);
    if (unsub)
      try {
        unsub();
      } catch {}
    // Exception-safe lease clear between turns so idle/retained handles hold no active lease.
    try {
      updateTurnLeaseProxyFn?.(null);
    } catch {}
    if (updateTurnEnvFn) {
      try {
        const activeProxySock =
          activeWarmHandle?.leaseProxySocketPath ??
          activeDirectProxySock ??
          (warmLeaseProxy?.proxy
            ? (warmLeaseProxy.proxySocketPath ?? warmLeaseProxy.runtimeEnv.LEAF_CTX_PROXY_SOCK ?? null)
            : null);
        const proxyActive =
          effectiveForceStripKernelSocket ||
          Boolean(
            activeProxySock ||
            activeWarmHandle?.supportsPerTurnLeaseProxy ||
            warmLeaseProxy?.proxy ||
            updateTurnLeaseProxyFn,
          );
        const idleEnv = sanitizeProxyTurnEnv(childEnv, activeProxySock, proxyActive);
        delete idleEnv.LEAF_TURN_ID;
        delete idleEnv.LEAF_LEASE_EPOCH;
        updateTurnEnvFn(idleEnv);
      } catch {}
    }
    if (
      !shouldRetainSession ||
      !disposeSession?.capabilities.supportsPersistentSession ||
      disposeSession.status().value.state === "exited"
    ) {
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
