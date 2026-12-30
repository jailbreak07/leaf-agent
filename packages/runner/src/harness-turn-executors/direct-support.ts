// Unified local execution engine & shared attempt-recovery shell for @leaf/runner:
// - Single direct `@leaf/harness` engine for `native` (including lightweight `HarnessDriver`
//   adapter for injected `AgyCliProcessExecutor`) and `delegate-direct` modes.
// - Shared session-recovery state machine, zero-loss discarded usage accounting, and worker lifecycle settlement.

import type { PreDispatchVerifier, TurnExecutionOutcome } from '../harness-turn-executors.ts';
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

export const attemptToolInputBackfillBySignal = new WeakMap<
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
