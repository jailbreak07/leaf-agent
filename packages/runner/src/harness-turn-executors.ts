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

import { attachDiscardedAttemptUsagesToError, captureStepCollectorCheckpoint, getDiscardedAttemptUsagesFromError, getStepCollectorStepsSince, recordDiscardedUsageIfBillable, resetStepCollector, resolveEffectiveResumeSessionId, runAttemptWithSessionRecovery, sanitizeProxyTurnEnv, settleWorkerLifecycleEnd, evictAndCloseWarmHandle } from './harness-turn-executors/recovery.ts';
import type { DiscardedAttemptUsage, PreDispatchVerifier, TurnExecutionOutcome, SessionRecoveryLoopOptions, SessionRecoveryLoopOutcome } from './harness-turn-executors/recovery.ts';
import { createAgyCliExecutorDriver, resolveHandshakeExtraArgs, resolveNativeDriverInvocation } from './harness-turn-executors/native-driver.ts';
import type { ResolvedNativeDriverInvocation } from './harness-turn-executors/native-driver.ts';
import { backfillStepCollectorToolInput, classifyStructuredTurnFailureFromError, registerAttemptToolInputBackfill, structuredFailurePriority, toStructuredTurnFailure, attemptToolInputBackfillBySignal } from './harness-turn-executors/direct-support.ts';
import type { DirectHarnessAttemptConfig, DirectHarnessAttemptResult } from './harness-turn-executors/direct-support.ts';

export {
  createBoundedEventLog, createBoundedStderrBuffer, createBoundedTextBuffer, createRunnerHarnessRegistry,
  defaultAgyCliExecutor, DEFAULT_TURN_EVENT_LOG_MAX_BYTES, DEFAULT_TURN_EVENT_LOG_MAX_ENTRIES,
  DEFAULT_TURN_STDERR_MAX_BYTES, DEFAULT_TURN_TEXT_MAX_BYTES,
  executeDelegateMode, resolveHeadlessOpenSecurity, resolveNativeHarnessTarget, resolveTurnEventLogLimits,
  resolveTurnStderrMaxBytes, resolveTurnTextMaxBytes,
  type BoundedEventLog, type BoundedStderrBuffer, type BoundedTurnTextAccumulator,
  type NativeHarnessTarget, type StructuredTurnFailure,
};
import { runDirectHarnessDelegateAttempt } from './harness-turn-executors/delegate.ts';
import type { DirectDelegateAttemptInput, DirectDelegateAttemptOutcome } from './harness-turn-executors/delegate.ts';
import { executeNativeMode, resolveSlotReauthEpoch } from './harness-turn-executors/native-mode.ts';

import { runDirectHarnessAttempt } from './harness-turn-executors/direct-attempt.ts';
export { runDirectHarnessAttempt };
export { createAgyCliExecutorDriver, resolveHandshakeExtraArgs, resolveNativeDriverInvocation, backfillStepCollectorToolInput, classifyStructuredTurnFailureFromError, registerAttemptToolInputBackfill, structuredFailurePriority, toStructuredTurnFailure };

export { runDirectHarnessDelegateAttempt, executeNativeMode, resolveSlotReauthEpoch };
export type { DirectDelegateAttemptInput, DirectDelegateAttemptOutcome };

export { attachDiscardedAttemptUsagesToError, captureStepCollectorCheckpoint, getDiscardedAttemptUsagesFromError, getStepCollectorStepsSince, recordDiscardedUsageIfBillable, resetStepCollector, resolveEffectiveResumeSessionId, runAttemptWithSessionRecovery, sanitizeProxyTurnEnv, settleWorkerLifecycleEnd, evictAndCloseWarmHandle };
export type { DiscardedAttemptUsage, PreDispatchVerifier, TurnExecutionOutcome, PreDispatchAbortReason, SessionRecoveryLoopOptions, SessionRecoveryLoopOutcome, ResolvedNativeDriverInvocation, DirectHarnessAttemptConfig, DirectHarnessAttemptResult };
