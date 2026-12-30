// Post-execution settlement, retry/escalation handling, trace/message persistence,
// and atomic boundary.commit (delegated to turn-settlement-core.ts) for harness-turn-runner.ts.

import { isOwnerInboxMessage, RELEASE_CANARY_ACTOR_ID } from '../../platform/src/index.ts';
import { isBillingFailure } from '../../harness/src/contracts/failure.ts';
import {
  isProviderCircuitBreakerReason,
  isShutdownInterruption,
  type BoundaryMessageInput,
  type BoundaryQuarantineInput,
  type BoundaryRequest,
  type BoundarySpendAccountingItem,
  type BoundaryTraceInput,
  type BoundaryViewEntryInput,
  type InboxPostInput,
} from '../../kernel/src/index.ts';
import {
  composeAssistantOutboundSummary,
  MAX_PERSISTED_ASSISTANT_SUMMARY_BYTES,
  sanitizePersistedAssistantSummary,
} from './harness-session-continuity.ts';
import type { TurnExecutionOutcome } from './harness-turn-executors.ts';
import {
  findLatestCompactId,
  isPreCompactSessionId,
  type ActorRuntimeMode,
  type createTurnStepCollector,
  type findPriorAgySession,
  type normalizeExecutor,
  type PersistedTurnStep,
} from './harness-turn-helpers.ts';
import { extractInboxPayloadText, type PendingInboxPersistEntry } from './harness-turn-goal.ts';
import type {
  AgyCliTurnParams,
  DelegateTurnParams,
  HarnessTurnSummary,
} from './harness-turn-types.ts';
import {
  settleHarnessTurnHealth,
  type PersistedWorldSnapshotMeta,
  type TurnInjectedWorldResult,
} from './harness-turn-settlement.ts';
import {
  isQuotaOrRateLimitFailure,
  type LocalRuntimeConfig,
} from './local-runtime-env.ts';
import {
  clearLiveActorContextTelemetry,
  markLiveActorContextTelemetrySettled,
} from './live-context-telemetry.ts';
import { ownerReplyProgress } from './owner-reply-progress.ts';
import { compactHintMetadata, pendingCompactHintSteer } from './pi-core/compact.ts';
import {
  detectSlotAuthExpiredFailure,
  isNetworkOrProxyAuthFailure,
  reconcileKernelAccountFatal,
  type ClassifiedSlotFailure,
} from './provider-error-classifier.ts';
import { clearAllCooldownSpinState } from './rate-limit-spin-guard.ts';
import type { createTurnOutcomeRecorder } from './release-turn-outcome.ts';
import type { RuntimeLease } from './runtime-registry.ts';
import type { ActorContextSnapshot, InboxRecord } from './store-ro.ts';
import { writeTraceBlobAtomic } from './tools/executor-bridge.ts';
import type { StepBoundaryInterruptController, TurnTimeoutSnapshot } from './turn-watchdog.ts';
import {
  detectDeterministicConfigRejection,
  computeTurnRetryBackoffMs,
  evaluateZeroDeliveryGuard,
  formatRetryAlertDetail,
  isHardStopFatalReason,
  isImmediateCtxPostEndInboxRecord,
  isIntentionalPreemptionInterruptReason,
  isNonRetryableInterruptReason,
  isPassiveCcInboxMessage,
  isUserStopInterruptReason,
  NON_RETRYABLE_ACTOR_STATUSES,
  shellTimeoutRecoveryReason,
  unansweredOwnerThreads,
  type resolveTurnRetryPolicy,
  type TurnRetryRecord,
} from './turn-retry-policy.ts';
import {
  buildUsageWatermarkMessages,
  commitBoundaryWithConflictRecovery,
  computeTurnRetryAndDrainDisposition,
  markUnconfirmedFailureSettlement,
  TERMINAL_ACTOR_STATUSES,
  verifyAllCompactsSincePreBoundaryAreSelf,
} from './turn-settlement-core.ts';
import {
  buildHarnessTurnAssistantPayload,
  type createTurnTimingTracker,
  type PromptTruncationInfo,
} from './turn-telemetry.ts';
import {
  findPriorSessionCumulativeUsage,
  reconcileUsageAndCost,
  resolveAccountingTarget,
  type SessionCumulativeUsage,
} from './usage-accounting.ts';
import type { UnconfirmedSpendSessionWatermark } from './unconfirmed-spend-ledger.ts';

export const WORKER_COMPACT_AUTO_CONTINUE_KIND = 'compact_continue';
export const DEFAULT_WORKER_COMPACT_AUTO_CONTINUE_MAX = 3;
export const DEFAULT_WORKER_COMPACT_ZERO_PROGRESS_MAX = 2;

function resolveNonNegativeIntEnv(raw: string | undefined, fallback: number): number {
  if (!raw || !raw.trim()) return fallback;
  const n = Number.parseInt(raw.trim(), 10);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

function resolvePositiveIntEnv(raw: string | undefined, fallback: number): number {
  if (!raw || !raw.trim()) return fallback;
  const n = Number.parseInt(raw.trim(), 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

// Keep usageOwnerSessionId and billing watermarks for accounting, without
// making an interrupted or compacted session eligible for resume.
function clearSessionContinuity(meta: Record<string, unknown>): void {
  delete meta.agySessionId; delete meta.externalSessionId; delete meta.conversationId;
  delete meta.sessionCompactBoundary; delete meta.sessionCompactSeq; delete meta.worldSnapshot;
  delete meta.preemptedUnaddressedSeqs; delete meta.preemptedHasOwnerInput;
}

function isCompactToolStep(step: PersistedTurnStep): boolean {
  if (step.kind !== 'tool') return false;
  const hay = `${step.toolName ?? ''}\n${step.summary ?? ''}\n${step.detail ?? ''}`;
  return /\bctx\s+compact\b/i.test(hay);
}

export interface FinalizeHarnessTurnInput {
  params: AgyCliTurnParams | DelegateTurnParams;
  isDelegate: boolean;
  isHandshake: boolean;
  env: NodeJS.ProcessEnv;
  rawCli: string;
  engine: string;
  effectiveNativeRuntimeMode: ActorRuntimeMode;
  resolvedModel?: string;
  modelFamily?: string;
  targetContinuationKey: string;
  turnIssueId: string | null;
  compactBoundary: string;
  compactSeq?: number;
  priorNative: ReturnType<typeof findPriorAgySession>;
  pendingInboxPersist: PendingInboxPersistEntry[];
  pendingDrainSeqs: number[];
  nextViewPos: number;
  actorSyncSeq: number;
  preTurnSnapshot?: ActorContextSnapshot;
  localRuntime: LocalRuntimeConfig | null;
  runtimeLease: RuntimeLease | null;
  delegateExec: ReturnType<typeof normalizeExecutor>;
  reservationId: string;
  retryPolicy: ReturnType<typeof resolveTurnRetryPolicy>;
  priorRetry?: TurnRetryRecord | null;
  currentAttempt: number;
  seqPriorAttempts?: Record<string, number>;
  runtimeChanged: boolean;
  resumeSessionId: string | null;
  priorPreemptedUnaddressedSeqs?: readonly number[];
  priorPreemptedHasOwnerInput?: boolean;
  preTurnResumeSessionId?: string | null;
  preTurnSessionCumulative?: SessionCumulativeUsage | null;
  injectedWorldState?: TurnInjectedWorldResult | null;
  turnStartedAt: number;
  /** Workspace generation frozen by runHarnessTurn before execution began. */
  dbEpoch?: string;
  preTurnSentMaxSeq?: number;
  cleanPostEndCutoff?: boolean;
  timingTracker: ReturnType<typeof createTurnTimingTracker>;
  stepCollector: ReturnType<typeof createTurnStepCollector>;
  stepInterrupt: StepBoundaryInterruptController;
  watchdogTimedOutReason: string | null;
  timeoutSnapshot?: TurnTimeoutSnapshot;
  execOutcome: TurnExecutionOutcome;
  lastSegmentToolCallsCount?: number;
  failoverAuthClassified?: ClassifiedSlotFailure;
  failoverAuthProbation?: boolean;
  hostEnvErrorCode?: string;
  failoverUnavailableReason?: 'all_cooldown' | 'all_at_capacity' | 'all_model_unavailable';
  failoverRetryAfterMs?: number;
  failoverAuthHasHealthySlot?: boolean;
  failoverAlerts?: readonly InboxPostInput[];
  promptTruncations: PromptTruncationInfo[];
  drainedInboxSeqs: number[];
  spilledTraceIds: string[];
  committedSeq: number;
  recordOutcome: ReturnType<typeof createTurnOutcomeRecorder>;
  makeResult: (status: HarnessTurnSummary['status'], extra?: Partial<HarnessTurnSummary>) => HarnessTurnSummary;
  onCommitted: (nextBatchSeq: number) => void;
  onRetainReservationForUnconfirmedSpend?: () => void;
}

export async function finalizeHarnessTurnExecution(
  input: FinalizeHarnessTurnInput,
): Promise<HarnessTurnSummary> {
  const {
    params, isDelegate, isHandshake, env, rawCli, engine, effectiveNativeRuntimeMode,
    resolvedModel, targetContinuationKey, turnIssueId, compactBoundary, compactSeq,
    priorNative, pendingInboxPersist, pendingDrainSeqs, localRuntime, runtimeLease,
    delegateExec, reservationId, retryPolicy, priorRetry, currentAttempt, runtimeChanged,
    resumeSessionId, turnStartedAt, timingTracker, stepCollector, stepInterrupt,
    watchdogTimedOutReason, promptTruncations, drainedInboxSeqs,
    spilledTraceIds, committedSeq, recordOutcome, makeResult, onCommitted,
  } = input;
  const { actor, peekedInbox, store, client, tracesDir, sessionId, turnId, getInterrupted } = params;
  let nextViewPos = input.nextViewPos;
  let actorSyncSeq = input.actorSyncSeq;

  let { execOutcome } = input;
  const toolCallDuringHandshake = Boolean(isHandshake && execOutcome.toolCallDuringHandshake);
  const timedOut = Boolean(execOutcome.timedOut || watchdogTimedOutReason);
  const persistedStepsCount = stepCollector.getSteps().length;
  const effectiveToolCallsCount = Math.max(
    execOutcome.toolCallsCount ?? 0,
    stepCollector.getSteps().filter((s) => s.kind === 'tool').length,
  );
  const accountFatal = toolCallDuringHandshake
    ? null
    : reconcileKernelAccountFatal({
        existing: execOutcome.accountFatal,
        exitCode: execOutcome.exitCode,
        timedOut,
        text: execOutcome.diagText,
        stderr: execOutcome.stderr,
        ...(execOutcome.structuredFailure?.httpStatus !== undefined ? { httpStatus: execOutcome.structuredFailure.httpStatus } : {}),
        ...(execOutcome.structuredFailure?.code ? { errorCode: execOutcome.structuredFailure.code } : {}),
        ...(localRuntime?.errorRules && localRuntime.errorRules.length > 0 ? { rules: localRuntime.errorRules } : {}),
        env,
      });
  const { interrupted: rawInt, reason: rawIntReason } = getInterrupted();
  const sentSinceTurnStart = store.inbox.sentSince(actor.id, turnStartedAt).filter((m) => {
    if (input.preTurnSentMaxSeq !== undefined && m.seq <= input.preTurnSentMaxSeq) return false;
    const msgTurnId =
      typeof m.payload.turnId === 'string' && m.payload.turnId.trim()
        ? m.payload.turnId.trim()
        : null;
    if (msgTurnId && msgTurnId !== turnId) return false;
    return true;
  });
  const isRootActorId = (id: string): boolean => store.actors?.get?.(id)?.kind === 'root';
  const endedByCtxPost = Boolean(
    execOutcome.endedByCtxPost ||
      sentSinceTurnStart.some((m) =>
        isImmediateCtxPostEndInboxRecord(m, {
          senderActorId: actor.id,
          senderKind: actor.kind,
          parentId: actor.parentId,
          isRootActorId,
        }),
      ),
  );

  // Never rewrite watchdog/executor `timedOut` or spontaneous missing-result-frame
  // abnormal exits to `exitCode: 0`. Only an intentional Runner post-end step-boundary cutoff
  // (`input.cleanPostEndCutoff === true` and `!timedOut`) may normalize a post-cutoff silent exit.
  const silentExit = execOutcome.structuredFailure?.code === 'missing_result_frame' ||
    (execOutcome.exitCode === null && !execOutcome.diagText && !execOutcome.stderr && !execOutcome.structuredFailure);
  const completedAfterPost =
    Boolean(input.cleanPostEndCutoff) &&
    actor.kind === 'worker' && !isHandshake && endedByCtxPost && !timedOut && silentExit &&
    !accountFatal && !rawInt && !stepInterrupt.wasTriggered();
  if (completedAfterPost) {
    execOutcome = {
      ...execOutcome, exitCode: 0, aborted: false, timedOut: false,
      diagText: '', stderr: '', structuredFailure: undefined,
    };
  }
  const effectiveTimedOut = timedOut;
  const suppressLatePreemptAfterPostEnd = Boolean(
    input.cleanPostEndCutoff &&
      !effectiveTimedOut &&
      !accountFatal &&
      !execOutcome.aborted &&
      execOutcome.exitCode === 0,
  );
  const effectiveInterrupted = Boolean(
    !toolCallDuringHandshake &&
      !suppressLatePreemptAfterPostEnd &&
      (rawInt || stepInterrupt.wasTriggered() || execOutcome.aborted) &&
      !effectiveTimedOut &&
      !accountFatal,
  );
  const interruptReason = stepInterrupt.wasTriggered() ? stepInterrupt.getReason() : rawIntReason;
  const label = isDelegate ? `delegate:${rawCli}` : effectiveNativeRuntimeMode;
  const effectiveDurationMs = execOutcome.durationMs || (Date.now() - turnStartedAt);
  const replyText = execOutcome.primaryText || execOutcome.diagText ||
    (effectiveTimedOut
      ? `${label} timed out (${watchdogTimedOutReason ?? 'timeout'}) after ${Math.max(1, Math.round(effectiveDurationMs / 1000))}s`
      : execOutcome.exitCode === 0
        ? `${label} completed`
        : `${label} exited with code ${execOutcome.exitCode ?? 1}`);
  const isFailoverAllCooldown = input.failoverUnavailableReason === 'all_cooldown';
  const isFailoverAtCapacity = input.failoverUnavailableReason === 'all_at_capacity';
  const isFailoverAllModelUnavailable = input.failoverUnavailableReason === 'all_model_unavailable';
  const failureDiagnosticText =
    execOutcome.diagText && execOutcome.diagText !== replyText
      ? `${replyText}\n${execOutcome.diagText}`
      : replyText;
  const isQuotaOrRateLimit =
    isFailoverAllCooldown ||
    (!isFailoverAtCapacity &&
      !isFailoverAllModelUnavailable &&
      !toolCallDuringHandshake &&
      !accountFatal &&
      !effectiveInterrupted &&
      !effectiveTimedOut &&
      execOutcome.exitCode !== 0 &&
      isQuotaOrRateLimitFailure(failureDiagnosticText, execOutcome.stderr, {
        rules: localRuntime?.errorRules,
        env,
        httpStatus: execOutcome.structuredFailure?.httpStatus,
        errorCode: execOutcome.structuredFailure?.code,
        failureKind: execOutcome.structuredFailure?.kind,
      }));
  const isBilling = Boolean(
    !toolCallDuringHandshake &&
    !accountFatal &&
    !effectiveInterrupted &&
    !effectiveTimedOut &&
    !isFailoverAtCapacity &&
    !isFailoverAllModelUnavailable &&
    (isBillingFailure(execOutcome.structuredFailure) || isBillingFailure(`${failureDiagnosticText}\n${execOutcome.stderr}`)),
  );
  const slotAuthToolCallsCount = input.lastSegmentToolCallsCount ?? effectiveToolCallsCount;
  const isHostEnvPreflightFailure = Boolean(input.hostEnvErrorCode);
  const isAuthProbationFailure = Boolean(input.failoverAuthProbation);
  // Classify only a rejection seen on the host's upstream connection. A Pi
  // child error by itself is not evidence of rejected provider credentials.
  const apiStatus = params.controlledPi?.upstreamStatus;
  const apiRejection = !effectiveInterrupted && !effectiveTimedOut && !accountFatal && !isQuotaOrRateLimit &&
    !isBilling && execOutcome.exitCode !== 0 && !toolCallDuringHandshake
    ? apiStatus === 401 ? 'auth_error' : apiStatus === 403 ? 'model_access_denied' : apiStatus === 404 ? 'model_404' : undefined
    : undefined;
  const slotAuthExpired =
    !apiRejection &&
    !isHostEnvPreflightFailure &&
    !isAuthProbationFailure &&
    !isFailoverAllCooldown &&
    !isFailoverAtCapacity &&
    !isFailoverAllModelUnavailable &&
    !toolCallDuringHandshake &&
    !accountFatal &&
    !effectiveInterrupted &&
    !effectiveTimedOut &&
    !isQuotaOrRateLimit
      ? (input.failoverAuthClassified ??
          (slotAuthToolCallsCount === 0 && !execOutcome.endedByCtxPost
            ? detectSlotAuthExpiredFailure({
                exitCode: execOutcome.exitCode,
                timedOut: effectiveTimedOut,
                aborted: effectiveInterrupted,
                diagText: execOutcome.diagText,
                stderr: execOutcome.stderr,
                httpStatus: execOutcome.structuredFailure?.httpStatus,
                errorCode: execOutcome.structuredFailure?.code,
                failureKind: execOutcome.structuredFailure?.kind,
                toolCallsCount: slotAuthToolCallsCount,
                endedByCtxPost: execOutcome.endedByCtxPost,
                rules: localRuntime?.errorRules,
                env,
              })
            : null))
      : null;
  const isSlotAuthExpired = Boolean(slotAuthExpired);

  const postTurnSnapshot =
    typeof store.readActorContextSnapshot === 'function'
      ? store.readActorContextSnapshot(actor.id)
      : null;
  let postTurnCompactId = postTurnSnapshot?.compactBoundaryId ?? findLatestCompactId(store, actor.id);
  const observedCompactChanged = Boolean(
    (input.preTurnSnapshot &&
      postTurnSnapshot &&
      postTurnSnapshot.contextGeneration !== input.preTurnSnapshot.contextGeneration) ||
      (postTurnCompactId !== 'genesis' && postTurnCompactId !== compactBoundary),
  );
  let selfCompactedInTurn =
    observedCompactChanged &&
    verifyAllCompactsSincePreBoundaryAreSelf({
      store,
      actorId: actor.id,
      preBoundaryCompactId: compactBoundary,
      preContextGeneration: input.preTurnSnapshot?.contextGeneration,
      targetCompactId: postTurnCompactId,
      observedGeneration: postTurnSnapshot?.contextGeneration,
      turnId,
      leaseEpoch: params.leaseEpoch,
    });
  let compactedInTurn = selfCompactedInTurn;
  if (observedCompactChanged && params.workerLifecycle) {
    await params.workerLifecycle.evictSession(actor.id, { turnId, leaseEpoch: params.leaseEpoch }).catch(() => {});
  }
  let sessionIdExplicitlyCleared = Boolean(observedCompactChanged || execOutcome.resumeSessionMismatched);
  let persistedSessionId = sessionIdExplicitlyCleared ? null : execOutcome.capturedSessionId;
  if (!sessionIdExplicitlyCleared && persistedSessionId && postTurnCompactId !== 'genesis' && isPreCompactSessionId(store, actor.id, persistedSessionId, postTurnCompactId)) {
    persistedSessionId = null;
    sessionIdExplicitlyCleared = true;
    if (params.workerLifecycle) await params.workerLifecycle.evictSession(actor.id, { turnId, leaseEpoch: params.leaseEpoch }).catch(() => {});
  }

  const healthSettlement = await settleHarnessTurnHealth({
    accountFatal,
    isQuotaOrRateLimit,
    isBillingFailure: isBilling,
    isFailoverAllCooldown,
    isFailoverAllModelUnavailable,
    modelUnavailable: execOutcome.structuredFailure?.kind === 'model_unavailable' ? execOutcome.structuredFailure : null,
    slotAuthExpired,
    rawCli,
    modelFamily: input.modelFamily ?? runtimeLease?.modelFamily,
    resolvedModel,
    turnIssueId,
    isHandshake,
    failoverAlerts: input.failoverAlerts,
    failoverRetryAfterMs: input.failoverRetryAfterMs,
    failoverAuthHasHealthySlot: input.failoverAuthHasHealthySlot,
    runtimeLease, localRuntime, store, client, actor, engine, replyText, diagText: execOutcome.diagText, stderr: execOutcome.stderr,
    structuredFailure: execOutcome.structuredFailure, env,
    onEngineHaltAlert: params.onEngineHaltAlert, delegateExec,
    fallbackRetryAfterMs: computeTurnRetryBackoffMs(currentAttempt, retryPolicy.backoffMs),
    ...(params.runtimeRegistry ? { nowMs: params.runtimeRegistry.nowMs() } : {}),
  });
  const outboundInbox: InboxPostInput[] = [...healthSettlement.outboundInbox];
  let turnRetryAfterMs =
    healthSettlement.turnRetryAfterMs ??
    (isAuthProbationFailure ? input.failoverRetryAfterMs : undefined);
  const hasAuthFailoverSlot = Boolean(isSlotAuthExpired && healthSettlement.hasHealthyAuthFailoverSlot);
  const isSlotAuthFailover = isSlotAuthExpired && hasAuthFailoverSlot;
  const nativeReasonPrefix = `${rawCli}_cli`;
  const deterministicConfigRejection =
    !toolCallDuringHandshake &&
    !accountFatal &&
    !isHostEnvPreflightFailure &&
    !isQuotaOrRateLimit &&
    !isFailoverAtCapacity &&
    !isFailoverAllModelUnavailable &&
    !isAuthProbationFailure &&
    !isSlotAuthExpired &&
    !effectiveInterrupted &&
    !effectiveTimedOut &&
    execOutcome.exitCode !== 0
      ? detectDeterministicConfigRejection({
          structuredFailure: execOutcome.structuredFailure,
          diagText: execOutcome.diagText,
          stderr: execOutcome.stderr,
        })
      : null;
  const reason = toolCallDuringHandshake ? 'tool_call_during_handshake'
    : accountFatal ? `account_fatal:${accountFatal.errorCode ?? 'ACCOUNT_FATAL_403'}:${accountFatal.reason}`
    : apiRejection ? apiRejection
    : isHostEnvPreflightFailure ? `host_env_error:${input.hostEnvErrorCode}`
    : isBilling ? `billing_required:${rawCli}`
    : isQuotaOrRateLimit ? (isDelegate ? `delegate_rate_limited_429:${rawCli}` : `${nativeReasonPrefix}_rate_limited_429`)
    : isFailoverAllModelUnavailable ? `model_unavailable:all_model_unavailable:${rawCli}`
    : isFailoverAtCapacity ? 'runtime_at_capacity'
    : isAuthProbationFailure ? (isDelegate ? `delegate_auth_probation:${rawCli}` : `${nativeReasonPrefix}_auth_probation`)
    : isSlotAuthExpired ? (isDelegate ? `delegate_auth_required:${rawCli}` : `${nativeReasonPrefix}_auth_required`)
    : effectiveInterrupted ? (interruptReason ?? (isDelegate ? 'delegate_aborted' : `${nativeReasonPrefix}_aborted`))
    : effectiveTimedOut ? (watchdogTimedOutReason ?? (isDelegate ? `delegate_timeout:${rawCli}` : `${nativeReasonPrefix}_timeout`))
    : execOutcome.structuredFailure?.kind === 'context_length' && execOutcome.exitCode !== 0 ? 'context_length'
    : deterministicConfigRejection?.code === 'cli_not_found' || deterministicConfigRejection?.code === 'cli_auth_required'
      ? `${deterministicConfigRejection.code}:${rawCli}`
    : deterministicConfigRejection ? deterministicConfigRejection.reason
    : execOutcome.exitCode !== 0 ? `${isDelegate ? 'delegate' : nativeReasonPrefix}_exit_code:${execOutcome.exitCode ?? 'null'}` : undefined;

  const isFailedExit = !accountFatal && !effectiveInterrupted && (effectiveTimedOut || execOutcome.exitCode !== 0);
  const turnSucceeded = !(effectiveInterrupted || effectiveTimedOut || isFailedExit || accountFatal);
  const isInboxInterruptPreempt = Boolean(effectiveInterrupted && isIntentionalPreemptionInterruptReason(interruptReason));
  const isNonRetryableStop = Boolean(
    effectiveInterrupted &&
      isNonRetryableInterruptReason(interruptReason) &&
      !isUserStopInterruptReason(interruptReason) &&
      !isInboxInterruptPreempt,
  );
  const isEngineHaltedInterrupt = Boolean(effectiveInterrupted && isHardStopFatalReason(interruptReason));
  const hadTurnProgress = effectiveToolCallsCount > 0 || persistedStepsCount > 0;
  const observedProgressSteps = hadTurnProgress
    ? Math.max(1, persistedStepsCount, effectiveToolCallsCount)
    : 0;

  // Ingest-proof 3-state settlement for intentional preemption (`user_input_interrupt` / `inbox_interrupt`):
  // - State A (Confirmed Ingested): persistedSessionId !== null AND substantive post-`sawOurTurnStart` output
  //   (`sawStepUsage || toolCalls > 0 || persistedSteps > 0 || primaryText`) -> drain inbox + persist `messages_meta`
  //   + stamp `preemptedUnaddressedSeqs` for a 1-line `<sys kind="preempt_resume" />` on the next `--resume` turn.
  // - State B (Confirmed Not Ingested) / State C (Ambiguous Grey-Zone): conservative `preserveInbox = true` (zero loss).
  const liveActorBeforeDisp = store.actors.get(actor.id);
  const isLiveTerminalBeforeDisp = TERMINAL_ACTOR_STATUSES.has(liveActorBeforeDisp ? liveActorBeforeDisp.status : 'killed');
  const effectiveInterruptedPersistedSessionId =
    persistedSessionId ??
    (!compactedInTurn &&
    !observedCompactChanged &&
    !sessionIdExplicitlyCleared &&
    effectiveInterrupted &&
    !isLiveTerminalBeforeDisp &&
    !runtimeChanged &&
    resumeSessionId &&
    !(postTurnCompactId !== 'genesis' && isPreCompactSessionId(store, actor.id, resumeSessionId, postTurnCompactId))
      ? resumeSessionId
      : null);
  const hasSubstantiveOutput =
    execOutcome.sawStepUsage ||
    effectiveToolCallsCount > 0 ||
    persistedStepsCount > 0 ||
    execOutcome.primaryText.trim().length > 0;
  const postTurnStartOutputProven =
    execOutcome.promptDispatched !== false &&
    (execOutcome.sawSubstantiveTurnOutput !== undefined
      ? execOutcome.sawSubstantiveTurnOutput
      : true);
  const confirmedIngested = Boolean(
    effectiveInterruptedPersistedSessionId !== null &&
      !execOutcome.promptRejectCode &&
      hasSubstantiveOutput &&
      postTurnStartOutputProven,
  );
  const isConfirmedIngestedPreempt = Boolean(
    isInboxInterruptPreempt && confirmedIngested && !isHandshake,
  );

  const recoveryReason = reason === input.timeoutSnapshot?.reason ? shellTimeoutRecoveryReason(input.timeoutSnapshot) : undefined;
  const isTransientAuthNetworkFailure = Boolean(
    execOutcome.structuredFailure &&
      (execOutcome.structuredFailure.kind === 'auth' ||
        /^(?:auth_required|cli_auth_required|unauthenticated)(?:$|:)/i.test(
          execOutcome.structuredFailure.code?.trim() ?? '',
        )) &&
      isNetworkOrProxyAuthFailure({
        text: [execOutcome.structuredFailure.message, execOutcome.diagText].filter(Boolean).join('\n'),
        stderr: execOutcome.stderr,
        httpStatus: execOutcome.structuredFailure.httpStatus,
        errorCode: execOutcome.structuredFailure.code,
      }),
  );
  const effectiveStructuredFailure =
    isTransientAuthNetworkFailure && execOutcome.structuredFailure
      ? {
          ...execOutcome.structuredFailure,
          kind: 'provider' as const,
          ...(/^(?:auth_required|cli_auth_required|unauthenticated)(?:$|:)/i.test(
            execOutcome.structuredFailure.code?.trim() ?? '',
          )
            ? { code: undefined }
            : {}),
          nonRetryable: undefined,
          invalidRequest: undefined,
        }
      : (execOutcome.structuredFailure ?? null);
  // A rejected permission scope can be classified as auth even when login
  // succeeded. Replaying the same request after login cannot fix a bad scope.
  const rejectedScope = execOutcome.structuredFailure?.httpStatus === 400 &&
    execOutcome.structuredFailure.code?.toUpperCase() === 'PERMISSION_DENIED';
  const disposition = computeTurnRetryAndDrainDisposition({
    recoveryReason,
    store,
    actor,
    peekedInbox,
    pendingDrainSeqs,
    retryPolicy,
    priorRetry: priorRetry ?? null,
    currentAttempt,
    seqPriorAttempts: input.seqPriorAttempts,
    recoverySource: 'harness_turn',
    isHandshake,
    toolCallDuringHandshake,
    accountFatal,
    isQuotaOrRateLimit,
    isSlotAuthExpired,
    apiRejection,
    loginRequiredCli: !params.controlledPi && (isSlotAuthExpired || deterministicConfigRejection?.code === 'cli_auth_required') &&
      !rejectedScope && !effectiveToolCallsCount && !endedByCtxPost && !sentSinceTurnStart.length ? rawCli : undefined,
    billingCli: rawCli,
    hasAuthFailoverSlot,
    isFailoverAtCapacity,
    effectiveInterrupted,
    interruptReason,
    confirmedIngestedPreempt: isConfirmedIngestedPreempt,
    aborted: execOutcome.aborted,
    effectiveTimedOut,
    exitCode: execOutcome.exitCode,
    turnSucceeded,
    reason,
    fallbackReason: replyText.slice(0, 240),
    detail: isSlotAuthExpired && !hasAuthFailoverSlot ? (reason ?? replyText.slice(0, 240)) : (execOutcome.diagText || execOutcome.stderr || replyText),
    alertDetail: recoveryReason ?? (execOutcome.diagText?.trim() ? execOutcome.diagText : execOutcome.stderr || null),
    hadProgress: hadTurnProgress,
    observedProgressSteps,
    // The daemon opens the request circuit after this commit. Keep the
    // original batch available to actor.resume once the request is repaired.
    isNonRetryableStop: isNonRetryableStop ||
      (apiStatus === 400 && deterministicConfigRejection?.code === 'invalid_config_option'),
    isEngineHaltedInterrupt,
    nonRetryableConfigError: Boolean(deterministicConfigRejection) || isFailoverAllModelUnavailable,
    structuredFailure: effectiveStructuredFailure,
  });
  const {
    loginHold, isLiveHeld, isLiveTerminal, retryableFailure, retryExhausted, willRetry,
    retryCircuitBreakerTripped, turnRetryMeta, billingHold,
  } = disposition;
  const drainedConfirmedIngestedPreempt = Boolean(
    isConfirmedIngestedPreempt && !disposition.preserveInbox && !willRetry,
  );
  if (isSlotAuthExpired && !hasAuthFailoverSlot) {
    turnRetryAfterMs = undefined;
  } else if (disposition.retryAfterMs !== undefined) {
    turnRetryAfterMs = disposition.retryAfterMs;
  }
  if (loginHold) outboundInbox.push(loginHold.alert);
  if (billingHold) outboundInbox.push(billingHold.alert);
  outboundInbox.push(...disposition.retryExhaustedAlerts);
  if (
    !compactedInTurn &&
    !observedCompactChanged &&
    !sessionIdExplicitlyCleared &&
    !persistedSessionId &&
    (retryableFailure || effectiveInterrupted) &&
    !isLiveTerminal &&
    !runtimeChanged &&
    resumeSessionId &&
    !(postTurnCompactId !== 'genesis' && isPreCompactSessionId(store, actor.id, resumeSessionId, postTurnCompactId))
  ) {
    persistedSessionId = resumeSessionId;
  }

  const harnessSteps = stepCollector.getSteps();
  const harnessToolErrorCount = harnessSteps.filter((s) => s.kind === 'tool' && s.status === 'error').length;
  const isWorkerCompactRotation =
    actor.kind === 'worker' && (compactedInTurn || observedCompactChanged) && !endedByCtxPost;
  // The preempted rows are already drained. Recover their original threads only for
  // reply accounting, never for re-injection or another drain.
  const priorPreemptedSeqs = input.priorPreemptedUnaddressedSeqs ?? [];
  const priorOwnerInputs = !compactedInTurn && !observedCompactChanged && input.priorPreemptedHasOwnerInput
    ? store.inbox.getBySeqs(actor.id, priorPreemptedSeqs, { includeDrained: true })
        .filter(m => !isPassiveCcInboxMessage(m) && isOwnerInboxMessage(m))
    : [];
  const ownerProgress = ownerReplyProgress({
    store, actor, turnId, leaseEpoch: params.leaseEpoch, startedAt: turnStartedAt,
    inputs: [...priorOwnerInputs, ...peekedInbox], retrySeqs: priorRetry?.inboxSeqs,
    sent: sentSinceTurnStart,
  });
  const zeroDeliveryDecision =
    !isWorkerCompactRotation &&
    !accountFatal && !isQuotaOrRateLimit && !isSlotAuthExpired && !isFailoverAtCapacity &&
    !effectiveInterrupted && !effectiveTimedOut && !retryableFailure && !toolCallDuringHandshake && execOutcome.exitCode === 0
      ? evaluateZeroDeliveryGuard({
          actor, turnId, peekedInbox, ownerProgress, pendingDrainSeqs, sentDuringTurn: ownerProgress?.sent ?? sentSinceTurnStart,
          pendingOutboundInbox: outboundInbox, replyText, syntheticFallbackText: `${label} completed`,
          toolErrorCount: harnessToolErrorCount, toolSteps: harnessSteps, isDelegate,
          isHandshake, endedByPost: endedByCtxPost, issueId: turnIssueId,
        })
      : { triggered: false as const };
  const zeroDeliveryOutbounds: InboxPostInput[] = [];
  if (zeroDeliveryDecision.triggered) {
    if (zeroDeliveryDecision.alerts?.length) {
      zeroDeliveryOutbounds.push(...zeroDeliveryDecision.alerts);
      outboundInbox.push(...zeroDeliveryDecision.alerts);
    }
    if (zeroDeliveryDecision.deliveryHint) {
      zeroDeliveryOutbounds.push(zeroDeliveryDecision.deliveryHint);
      outboundInbox.push(zeroDeliveryDecision.deliveryHint);
    }
  }
  const sentToParent = Boolean(
    actor.parentId &&
      sentSinceTurnStart.some(
        (m) =>
          m.targetActorId === actor.parentId &&
          m.kind !== 'alarm' && m.kind !== 'idle_sweep' && m.kind !== 'wait.satisfied' && m.kind !== 'issue.read',
      ),
  );
  let delegateParentFallbackOutbound: InboxPostInput | null = null;
  if (
    isDelegate &&
    !isWorkerCompactRotation &&
    !accountFatal &&
    !isQuotaOrRateLimit &&
    !isSlotAuthExpired &&
    !isFailoverAtCapacity &&
    !effectiveInterrupted &&
    !retryableFailure &&
    actor.parentId &&
    !endedByCtxPost
  ) {
    if (!sentToParent && !zeroDeliveryDecision.triggered) {
      delegateParentFallbackOutbound = {
        targetActorId: actor.parentId, senderId: actor.id, kind: 'message', readUrgency: 'now',
        payload: { text: replyText, delegate: rawCli, exitCode: execOutcome.exitCode },
      };
      outboundInbox.push(delegateParentFallbackOutbound);
    }
  }

  interface WorkerCompactHandoffEvaluation {
    outbound: InboxPostInput | null;
    autoContinueCount?: number;
    blocked: boolean;
    blockReason?: 'max_auto_continue_limit' | 'zero_progress_limit';
  }
  const evaluateWorkerCompactHandoff = (
    targetCompactId: string,
    sentInTurn: readonly InboxRecord[],
    endedByPostNow: boolean,
    sentToParentNow: boolean,
    liveBlockedNow: boolean,
  ): WorkerCompactHandoffEvaluation => {
    const eligible = Boolean(
      actor.kind === 'worker' &&
        !endedByPostNow &&
        turnSucceeded &&
        !isHandshake &&
        !willRetry &&
        !isInboxInterruptPreempt &&
        !liveBlockedNow &&
        targetCompactId !== 'genesis',
    );
    if (!eligible) return { outbound: null, blocked: false };
    const nowMs = Date.now();
    const alreadySelfWoke = sentInTurn.some(
      (m) =>
        m.targetActorId === actor.id &&
        m.kind !== 'alarm' &&
        m.kind !== 'idle_sweep' &&
        m.kind !== 'wait.satisfied' &&
        m.kind !== 'issue.read' &&
        !(typeof m.deliverAt === 'number' && m.deliverAt > nowMs),
    );
    if (alreadySelfWoke) return { outbound: null, blocked: false };

    const maxAutoContinue = resolveNonNegativeIntEnv(
      env.LEAF_WORKER_COMPACT_AUTO_CONTINUE_MAX,
      DEFAULT_WORKER_COMPACT_AUTO_CONTINUE_MAX,
    );
    const zeroProgressMax = resolvePositiveIntEnv(
      env.LEAF_WORKER_COMPACT_ZERO_PROGRESS_MAX,
      DEFAULT_WORKER_COMPACT_ZERO_PROGRESS_MAX,
    );
    const hasNonAutoContinueInbox = peekedInbox.some((m) => m.kind !== WORKER_COMPACT_AUTO_CONTINUE_KIND);
    let priorAutoContinueCount = 0;
    let priorZeroProgressCount = 0;
    if (!hasNonAutoContinueInbox) {
      for (const m of peekedInbox) {
        if (m.kind !== WORKER_COMPACT_AUTO_CONTINUE_KIND) continue;
        const rawCount = m.payload.consecutiveAutoContinueCount;
        if (typeof rawCount === 'number' && Number.isFinite(rawCount) && rawCount > priorAutoContinueCount) {
          priorAutoContinueCount = Math.floor(rawCount);
        }
        const rawZero = m.payload.consecutiveZeroProgressCount;
        if (typeof rawZero === 'number' && Number.isFinite(rawZero) && rawZero > priorZeroProgressCount) {
          priorZeroProgressCount = Math.floor(rawZero);
        }
      }
    }
    const toolSteps = harnessSteps.filter((s) => s.kind === 'tool');
    const nonCompactToolSteps = toolSteps.filter((s) => !isCompactToolStep(s));
    const hadNonCompactProgress =
      nonCompactToolSteps.length > 0 || (toolSteps.length === 0 && effectiveToolCallsCount > 1);
    const nextZeroProgressCount =
      priorAutoContinueCount > 0 ? (hadNonCompactProgress ? 0 : priorZeroProgressCount + 1) : 0;
    const hitMaxAutoContinue = maxAutoContinue <= 0 || priorAutoContinueCount >= maxAutoContinue;
    const hitZeroProgressLimit = nextZeroProgressCount >= zeroProgressMax;

    if (hitMaxAutoContinue || hitZeroProgressLimit) {
      const blockReason: 'max_auto_continue_limit' | 'zero_progress_limit' = hitZeroProgressLimit
        ? 'zero_progress_limit'
        : 'max_auto_continue_limit';
      const limitAlert: InboxPostInput | null =
        actor.parentId && !sentToParentNow
          ? {
              targetActorId: actor.parentId,
              senderId: actor.id,
              kind: 'message',
              readUrgency: 'now',
              ...(turnIssueId ? { refId: turnIssueId } : {}),
              dedupKey: `compact_continue_limit:${actor.id}:${targetCompactId}`,
              payload: {
                event: 'worker.compact_auto_continue_limit',
                reason: 'worker_compact_auto_continue_limit',
                blockReason,
                compactBoundaryId: targetCompactId,
                consecutiveAutoContinueCount: priorAutoContinueCount,
                maxConsecutiveAutoContinue: maxAutoContinue,
                consecutiveZeroProgressCount: nextZeroProgressCount,
                maxConsecutiveZeroProgress: zeroProgressMax,
                ...(isDelegate ? { delegate: rawCli } : {}),
                ...(turnIssueId ? { issueId: turnIssueId } : {}),
                text: `Worker ${actor.id} compacted (${targetCompactId}) and hit the bounded auto-continue circuit breaker (${hitZeroProgressLimit ? `zero_progress=${nextZeroProgressCount}/${zeroProgressMax}` : `auto_continue=${priorAutoContinueCount}/${maxAutoContinue}`}); paused for coordinator review.`,
              },
            }
          : null;
      return { outbound: limitAlert, blocked: true, blockReason };
    }

    const nextAutoContinueCount = priorAutoContinueCount + 1;
    return {
      autoContinueCount: nextAutoContinueCount,
      blocked: false,
      outbound: {
        targetActorId: actor.id,
        senderId: 'system',
        kind: WORKER_COMPACT_AUTO_CONTINUE_KIND,
        readUrgency: 'now',
        ...(turnIssueId ? { refId: turnIssueId } : {}),
        dedupKey: `compact_continue:${actor.id}:${targetCompactId}`,
        payload: {
          event: 'worker.compact_continue',
          compactBoundaryId: targetCompactId,
          consecutiveAutoContinueCount: nextAutoContinueCount,
          maxConsecutiveAutoContinue: maxAutoContinue,
          consecutiveZeroProgressCount: nextZeroProgressCount,
          maxConsecutiveZeroProgress: zeroProgressMax,
          ...(turnIssueId ? { issueId: turnIssueId } : {}),
          text: `Session rotated cleanly after ctx compact (${targetCompactId}; auto-continue ${nextAutoContinueCount}/${maxAutoContinue}). Continue the unfinished task from <compact-handoff> without repeating completed side effects, and report to parent via \`ctx post --to parent --end\` once finished.`,
        },
      },
    };
  };

  let workerCompactAutoContinueOutbound: InboxPostInput | null = null;
  let workerCompactAutoContinueCount: number | undefined;
  let workerCompactAutoContinueBlocked = false;
  let workerCompactAutoContinueBlockReason: 'max_auto_continue_limit' | 'zero_progress_limit' | undefined;
  if (selfCompactedInTurn) {
    const handoff = evaluateWorkerCompactHandoff(
      postTurnCompactId,
      sentSinceTurnStart,
      endedByCtxPost,
      sentToParent,
      isLiveTerminal || isLiveHeld,
    );
    workerCompactAutoContinueCount = handoff.autoContinueCount;
    workerCompactAutoContinueBlocked = handoff.blocked;
    workerCompactAutoContinueBlockReason = handoff.blockReason;
    if (handoff.outbound) {
      workerCompactAutoContinueOutbound = handoff.outbound;
      outboundInbox.push(handoff.outbound);
    }
  }

  // 5. Usage/cost accounting, watermarks, messages_meta, view_entries, traces
  const runningWatermarks = new Map<string, SessionCumulativeUsage>();
  const lookupPriorWatermark = (sid: string | null | undefined): SessionCumulativeUsage | null => {
    if (!sid) return null;
    const inTurn = runningWatermarks.get(sid);
    if (inTurn) return inTurn;
    if (input.preTurnSessionCumulative && input.preTurnResumeSessionId && sid === input.preTurnResumeSessionId) {
      return input.preTurnSessionCumulative;
    }
    return findPriorSessionCumulativeUsage(store, actor.id, sid, {
      scanAcrossInTurnCompacts: observedCompactChanged,
      stopAtCompactId: compactBoundary,
    });
  };
  const billingCli = execOutcome.driverId === 'mock' ? 'mock' : rawCli;
  const { model: billingModel } = resolveAccountingTarget(billingCli, resolvedModel ?? actor.model ?? rawCli);
  const baseAccountingId = `acct:${sessionId}:${turnId}:e${params.leaseEpoch ?? 0}:${isDelegate ? 'delegate' : 'harness'}`;
  const discardedSpendItems: BoundarySpendAccountingItem[] = [];
  for (const da of execOutcome.discardedAttemptUsages ?? []) {
    const rec = reconcileUsageAndCost({
      rawUsage: da.usage,
      ownerSessionId: da.usageOwnerSessionId ?? null,
      rawCli: billingCli, model: billingModel, targetContinuationKey, env,
      turnSucceeded: true, sawStepUsage: false, lookupPriorWatermark, runningWatermarks,
    });
    if (rec.costCents > 0) {
      discardedSpendItems.push({
        accountingId: `${baseAccountingId}:a${da.attemptIndex}`,
        kind: 'discarded_stale',
        costCents: rec.costCents,
        inputTokens: rec.usage.inputTokens ?? 0,
        outputTokens: rec.usage.outputTokens ?? 0,
      });
    }
  }
  const rawUsage = execOutcome.usage;
  // Strictly separate usage-owning session identity from future-resume eligibility.
  const usageOwnerSessionId =
    execOutcome.usageOwnerSessionId !== undefined && execOutcome.usageOwnerSessionId !== null
      ? execOutcome.usageOwnerSessionId
      : execOutcome.resumeSessionMismatched
        ? null
        : (execOutcome.capturedSessionId ?? resumeSessionId);
  const watermarkSessionId = usageOwnerSessionId;
  const mainRec = rawUsage
    ? reconcileUsageAndCost({
        rawUsage, ownerSessionId: watermarkSessionId, rawCli: billingCli, driverId: execOutcome.driverId, model: billingModel, targetContinuationKey, env,
        turnSucceeded, sawStepUsage: execOutcome.sawStepUsage, lookupPriorWatermark, runningWatermarks,
      })
    : null;
  const usage = params.controlledPi && mainRec && execOutcome.sawStepUsage
    ? { ...mainRec.usage, contextTokens: execOutcome.lastStepContextTokens }
    : mainRec?.usage;
  const computedWatermark = mainRec?.computedWatermark;
  const costCents = params.controlledPi?.items.reduce((sum, item) => sum + item.costCents, 0) ?? mainRec?.costCents ?? 0;
  const sessionCumulativeUsage = watermarkSessionId && computedWatermark ? computedWatermark : undefined;
  // Reuse the upstream checkpoints verbatim so CLI estimates cannot bill them twice.
  const allSpendItems: BoundarySpendAccountingItem[] = params.controlledPi?.items ?? [
    ...discardedSpendItems,
    ...(costCents > 0
      ? [{
          accountingId: baseAccountingId,
          kind: 'main' as const,
          costCents,
          inputTokens: usage?.inputTokens ?? 0,
          outputTokens: usage?.outputTokens ?? 0,
        }]
      : []),
  ];
  const totalTurnCostCents = allSpendItems.reduce((sum, item) => sum + item.costCents, 0);

  const primaryWatermark: UnconfirmedSpendSessionWatermark | null =
    watermarkSessionId && computedWatermark ? { sessionId: watermarkSessionId, usage: computedWatermark } : null;
  const extraWatermarks: UnconfirmedSpendSessionWatermark[] = [];
  for (const [sid, wm] of runningWatermarks.entries()) {
    if (primaryWatermark && sid === primaryWatermark.sessionId) continue;
    extraWatermarks.push({ sessionId: sid, usage: wm });
  }
  const orderedWatermarks: UnconfirmedSpendSessionWatermark[] = [
    ...(primaryWatermark ? [primaryWatermark] : []),
    ...extraWatermarks,
  ];
  const allWatermarkMessages = buildUsageWatermarkMessages({
    sessionId,
    turnId,
    leaseEpoch: params.leaseEpoch,
    watermarks: orderedWatermarks,
  });

  const stepMessages: BoundaryMessageInput[] = [];
  let pendingSteer: { messageId: string; inputId: string; accepted: Promise<boolean> } | undefined;
  const stepViewEntries: BoundaryViewEntryInput[] = [];
  const traces: BoundaryTraceInput[] = [];

  const terminalWorkerLog = actor.kind === 'worker' && isLiveTerminal && (usage !== undefined || endedByCtxPost || hadTurnProgress);
  // CLI retries and cooling pools without a request stay quiet. Keep the raw
  // upstream attempts when the controlled Pi proxy exhausts its slots.
  const retainAttempt = !isQuotaOrRateLimit || Boolean(params.controlledPi && params.trace?.requests.length);
  if (terminalWorkerLog || (!loginHold && !billingHold && retainAttempt && !isSlotAuthFailover && !isFailoverAtCapacity)) {
    if (compactedInTurn) actorSyncSeq = store.actorLatestSyncSeq(actor.id);
    if (!willRetry && (!isInboxInterruptPreempt || drainedConfirmedIngestedPreempt)) {
      for (const u of pendingInboxPersist) {
        stepMessages.push({
          id: u.id, role: 'user', kind: 'user', summary: u.text, tokenCount: u.tokenCount,
          meta: {
            ...(u.discovery ? { discovery: u.discovery } : {}),
            ...(u.stopDiscoveryId ? { stopDiscoveryId: u.stopDiscoveryId } : {}),
            inboxSeq: u.seq, senderId: u.senderId, inboxKind: u.inboxKind,
            ...(u.refId ? { refId: u.refId } : {}),
            ...(u.originalText !== undefined && u.originalText !== u.text ? { inboxOriginalText: u.originalText } : {}),
            ...u.payloadMeta,
            inboxCreatedAt: u.createdAt, inboxDeliverAt: u.deliverAt,
            ...(drainedConfirmedIngestedPreempt ? { preemptedBeforeReply: true } : {}),
            ...(selfCompactedInTurn ? { compactedInTurn: true, compactBoundaryId: postTurnCompactId } : {}),
          },
        });
        if (!compactedInTurn) stepViewEntries.push({ entryId: u.id, entryKind: 'user', position: nextViewPos++, active: true, tokenCount: u.tokenCount });
      }
      // ctx inbox --take already drained these inputs into the CLI tool result.
      // Link them to the answer without injecting them into the next view again.
      if (actor.kind === 'worker' && params.leaseEpoch !== undefined) {
        const taken = store.inbox.takenDuringTurn(actor.id, turnId, params.leaseEpoch, turnStartedAt);
        for (const item of peekedInbox) taken.delete(item.seq);
        for (const item of store.inbox.getBySeqs(actor.id, [...taken.keys()], { includeDrained: true })) {
          if (!isOwnerInboxMessage(item) || isPassiveCcInboxMessage(item) || item.refId ||
              item.payload.issueId || item.payload.about) continue;
          const summary = extractInboxPayloadText(item.payload);
          stepMessages.push({
            id: `inbox:${actor.id}:${item.seq}`, role: 'user', kind: 'user', summary,
            tokenCount: Math.ceil(Buffer.byteLength(summary, 'utf8') / 4),
            meta: { inboxSeq: item.seq, senderId: item.senderId, inboxKind: item.kind, midTurnInjected: true },
          });
        }
      }
    }
    const baseAssistantId = `msg:${sessionId}:${isDelegate ? 'delegate1' : 'a1'}`;
    const existingAssistant = store.messages.get(baseAssistantId);
    const harnessScopeSuffix =
      existingAssistant && existingAssistant.turnId !== turnId ? `t${turnId}:e${params.leaseEpoch ?? 0}` : '';
    const outboundSummary = !isHandshake
      ? composeAssistantOutboundSummary({
          actorId: actor.id,
          primaryText: execOutcome.primaryText || (turnSucceeded ? '' : replyText),
          fallbackReplyText: replyText,
          syntheticFallbackText: `${label} completed`,
          outboundDeliveries: sentSinceTurnStart,
          maxBytes: MAX_PERSISTED_ASSISTANT_SUMMARY_BYTES,
        })
      : {
          summary: sanitizePersistedAssistantSummary(replyText, MAX_PERSISTED_ASSISTANT_SUMMARY_BYTES),
          includedOutbound: false,
          includedCount: 0,
          omittedCount: 0,
        };
    const traceSourceText =
      outboundSummary.includedOutbound &&
      Buffer.byteLength(replyText, 'utf8') <= MAX_PERSISTED_ASSISTANT_SUMMARY_BYTES
        ? outboundSummary.summary
        : replyText;
    let traceId: string | null = null;
    if (isDelegate ? traceSourceText.length > 0 : traceSourceText.length > 4096) {
      const blob = writeTraceBlobAtomic(tracesDir, traceSourceText);
      traceId = harnessScopeSuffix
        ? `${isDelegate ? 'delegate' : 'agycli'}-${sessionId}-${harnessScopeSuffix}-1`
        : `${isDelegate ? 'delegate' : 'agycli'}-${sessionId}-1`;
      traces.push({ id: traceId, sha256: blob.sha256, bytes: blob.bytes, compressedBytes: blob.compressedBytes, codec: blob.codec, expiresAt: null, pinned: false });
      spilledTraceIds.push(traceId);
    }
    const assistantId = harnessScopeSuffix
      ? `msg:${sessionId}:${harnessScopeSuffix}:${isDelegate ? 'delegate1' : 'a1'}`
      : baseAssistantId;
    const world = input.injectedWorldState;
    let worldSnapshotMeta: PersistedWorldSnapshotMeta | undefined;
    if (!isHandshake && !compactedInTurn && !observedCompactChanged && persistedSessionId && world) {
      const missingBaselineForSession = (!world.injected || (world.frame?.age ?? 0) > 0) &&
        world.expectedSessionId !== null && persistedSessionId !== world.expectedSessionId;
      // The pre-compaction digest is unusable. Keep the refresh pending until accepted.
      const uncertain = missingBaselineForSession || world.nativeCompaction?.pending || (!turnSucceeded && world.injected &&
        (isInboxInterruptPreempt ? !confirmedIngested : execOutcome.streamEventsCount === 0));
      worldSnapshotMeta = {
        boundary: world.boundary, sessionId: persistedSessionId,
        ...(world.nativeCompaction ? { nativeCompaction: world.nativeCompaction } : {}),
        ...(uncertain
          ? { digest: null, uncertain: true, ...(!missingBaselineForSession && world.hadNonEmpty ? { hadNonEmpty: true } : {}) }
          : { digest: world.digest, frame: world.frame, ...(world.pins ? { pins: world.pins } : {}) }),
      };
    }
    const { tokenCount, meta: assistantMeta } = buildHarnessTurnAssistantPayload({
      isDelegate, rawCli, engine, effectiveNativeRuntimeMode, driverId: execOutcome.driverId,
      targetContinuationKey, turnId, exitCode: execOutcome.exitCode, effectiveDurationMs, turnIssueId,
      effectiveTimedOut, effectiveInterrupted, interruptReason, watchdogTimedOutReason, reason,
      replyText, stderr: execOutcome.stderr, streamEventsCount: execOutcome.streamEventsCount,
      toolCallDuringHandshake, isQuotaOrRateLimit, isSlotAuthExpired, promptRejectCode: execOutcome.promptRejectCode,
      persistedSteps: stepCollector.getSteps(), toolCallsCount: execOutcome.toolCallsCount,
      compactedInTurn, postTurnCompactId, compactBoundary, compactSeq, persistedSessionId, sessionCumulativeUsage,
      runtimeId: localRuntime?.id, isFailedExit, accountFatal, turnRetryMeta: apiRejection ? undefined : turnRetryMeta, endedByCtxPost,
      usage, rawUsage, sawStepUsage: execOutcome.sawStepUsage, lastStepContextTokens: execOutcome.lastStepContextTokens,
      ...(execOutcome.contextWindowTokens !== undefined ? { contextWindowTokens: execOutcome.contextWindowTokens } : {}),
      billingMode: mainRec?.billingMode, subscriptionEstimatedCents: mainRec?.subscriptionEstimatedCents,
      resumeSessionId, priorCumulativeInputTokens: priorNative?.lastCumulativeInputTokens,
      deltaAlreadyApplied: mainRec?.deltaApplied ?? false, timingTracker, promptTruncations,
      worldSnapshot: worldSnapshotMeta,
    });
    assistantMeta.workDir = actor.workDir || null;
    if (input.timeoutSnapshot) assistantMeta.timeoutSnapshot = input.timeoutSnapshot;
    if (deterministicConfigRejection) {
      assistantMeta.nonRetryable = true;
      assistantMeta.configRejectionCode = deterministicConfigRejection.code;
    }
    if (execOutcome.resumeSessionMismatched && !persistedSessionId) {
      assistantMeta.sessionInvalidated = true;
    }
    if (usageOwnerSessionId) {
      assistantMeta.usageOwnerSessionId = usageOwnerSessionId;
      if (!assistantMeta.sessionCumulativeUsage && computedWatermark) {
        assistantMeta.sessionCumulativeUsage = computedWatermark;
      }
    }
    if (willRetry && ownerProgress?.hasOwnerInput) assistantMeta.ownerReplyState = ownerProgress.state;
    if (zeroDeliveryDecision.triggered) {
      assistantMeta.zeroDeliveryGuard = true;
      if (zeroDeliveryDecision.reason) assistantMeta.zeroDeliveryReason = zeroDeliveryDecision.reason;
      if (harnessToolErrorCount > 0) assistantMeta.toolErrorCount = harnessToolErrorCount;
      if (zeroDeliveryDecision.failedWriteback) assistantMeta.failedWriteback = zeroDeliveryDecision.failedWriteback;
    }
    if (workerCompactAutoContinueCount !== undefined) {
      assistantMeta.workerCompactAutoContinue = true;
      assistantMeta.workerCompactAutoContinueCount = workerCompactAutoContinueCount;
    }
    if (workerCompactAutoContinueBlocked) {
      assistantMeta.workerCompactAutoContinueBlocked = true;
      if (workerCompactAutoContinueBlockReason) {
        assistantMeta.workerCompactAutoContinueBlockReason = workerCompactAutoContinueBlockReason;
      }
    }
    if (!compactedInTurn && !observedCompactChanged && (drainedConfirmedIngestedPreempt || !turnSucceeded)) {
      const drained = new Set(drainedConfirmedIngestedPreempt ? disposition.effectiveDrainInboxSeqs : []);
      // A manual take drains independently of the original claim.
      for (const seq of ownerProgress?.state.pending ?? []) {
        if (!pendingDrainSeqs.includes(seq)) drained.add(seq);
      }
      const inputs = [...priorOwnerInputs, ...peekedInbox.filter(m =>
        drained.has(m.seq) && !isPassiveCcInboxMessage(m) && isOwnerInboxMessage(m))];
      const missing = ownerProgress?.missing ?? unansweredOwnerThreads(inputs, sentSinceTurnStart);
      const ownerSeqs = new Set(inputs.map(m => m.seq));
      const pending = new Set([...missing.values()].flat().map(m => m.seq));
      const merged = [...new Set([...priorPreemptedSeqs, ...drained])].filter(seq => !ownerSeqs.has(seq) || pending.has(seq));
      if (merged.length) {
        // Keep the bounded resume notice, retaining at least one seq per unanswered
        // conversation even if a burst of background messages would evict it.
        const keep = new Set(merged.slice(-32));
        for (const rows of missing.values()) {
          const last = rows.findLast(row => drained.has(row.seq) || priorPreemptedSeqs.includes(row.seq));
          if (last) keep.add(last.seq);
        }
        assistantMeta.preemptedUnaddressedSeqs = merged.filter(seq => keep.has(seq));
        if (merged.some(seq => pending.has(seq))) assistantMeta.preemptedHasOwnerInput = true;
      } else if (priorPreemptedSeqs.length) {
        // An interrupted retry can deliver the last reply without saving a session id.
        // Explicitly clear the carry-over so scanning older sessions cannot revive it.
        assistantMeta.preemptedUnaddressedSeqs = [];
      }
    }
    if (outboundSummary.includedOutbound) {
      assistantMeta.outboundSummaryIncluded = true;
    }
    const scopeKey = `${params.dbPath ?? store.dbPath ?? ''}::${actor.id}`;
    const steer = pendingCompactHintSteer(scopeKey, compactBoundary);
    if (steer) pendingSteer = { messageId: assistantId, ...steer };
    stepMessages.push({
      id: assistantId, role: 'assistant', kind: isDelegate ? 'delegate' : 'assistant',
      summary: outboundSummary.summary, traceId, tokenCount, costCents,
      meta: {
        ...assistantMeta, model: billingModel,
        ...compactHintMetadata(scopeKey, compactBoundary),
      },
    });
    if (!compactedInTurn && !willRetry && !isInboxInterruptPreempt) {
      stepViewEntries.push({ entryId: assistantId, entryKind: 'assistant', position: nextViewPos++, active: true, tokenCount, traceId });
    }
    // Persist extra running watermarks (primary watermark already lives on assistantMeta).
    stepMessages.push(...(primaryWatermark ? allWatermarkMessages.slice(1) : allWatermarkMessages));
  } else if (totalTurnCostCents > 0) {
    // Preserve cumulative billing watermarks on 429 / slot-auth whenever billable spend is recorded.
    stepMessages.push(...allWatermarkMessages);
  }

  if (params.trace?.requests.length && retainAttempt) {
    for (const outbound of outboundInbox) params.trace.observeOutbound(outbound);
    let assistant = stepMessages.find(m => m.role === 'assistant' && m.kind !== 'usage_watermark');
    if (!assistant) {
      assistant = { id: `msg:${params.turnId}:trace`, role: 'assistant', kind: 'error', meta: { failed: true } };
      stepMessages.push(assistant);
    }
    await params.trace.attach(assistant);
  }

  const nextBatchSeq = committedSeq + 1;
  const effectiveExpectedContextGeneration = toolCallDuringHandshake
    ? undefined
    : selfCompactedInTurn
      ? postTurnSnapshot?.contextGeneration
      : input.preTurnSnapshot?.contextGeneration;
  const effectiveExpectedViewWatermark =
    !toolCallDuringHandshake && !selfCompactedInTurn && stepViewEntries.length > 0
      ? input.preTurnSnapshot?.viewWatermarkPos
      : undefined;
  const isRunnerShutdownInterrupt = effectiveInterrupted && isShutdownInterruption(reason);
  const atomicQuarantineBackoffMs =
    !isHandshake &&
    actor.id !== RELEASE_CANARY_ACTOR_ID &&
    !isFailoverAtCapacity &&
    !isLiveHeld &&
    !isLiveTerminal &&
    !retryExhausted &&
    !isInboxInterruptPreempt &&
    !isRunnerShutdownInterrupt &&
    typeof turnRetryAfterMs === 'number' &&
    Number.isFinite(turnRetryAfterMs) &&
    turnRetryAfterMs > 0
      ? Math.floor(turnRetryAfterMs)
      : undefined;
  const atomicQuarantineReason = reason ?? (effectiveInterrupted ? 'interrupted' : 'turn_retry_backoff');
  const atomicQuarantine: BoundaryQuarantineInput | undefined =
    atomicQuarantineBackoffMs !== undefined
      ? {
          reason: atomicQuarantineReason,
          fatal: false,
          backoffMs: atomicQuarantineBackoffMs,
          countTowardsGlobalCb:
            !effectiveInterrupted &&
            !isQuotaOrRateLimit &&
            !isSlotAuthFailover &&
            isProviderCircuitBreakerReason(atomicQuarantineReason),
        }
      : undefined;
  const commitPayload: BoundaryRequest = {
    actorId: actor.id,
    turnId,
    ...(params.leaseEpoch !== undefined ? { leaseEpoch: params.leaseEpoch } : {}),
    idempotencyKey: `batch:${sessionId}:${nextBatchSeq}`,
    expectedSyncSeq: actorSyncSeq,
    ...(effectiveExpectedContextGeneration !== undefined
      ? { expectedContextGeneration: effectiveExpectedContextGeneration }
      : {}),
    ...(effectiveExpectedViewWatermark !== undefined
      ? { expectedViewWatermark: effectiveExpectedViewWatermark }
      : {}),
    reservationId,
    actualCostCents: totalTurnCostCents,
    ...(allSpendItems.length > 0 ? { spendItems: allSpendItems } : {}),
    actorStatus: 'idle',
    turnAttemptSettlement: disposition.turnAttemptSettlement,
    ...(stepMessages.length > 0 ? { messages: stepMessages } : {}),
    ...(!toolCallDuringHandshake && stepViewEntries.length > 0 ? { viewEntries: stepViewEntries } : {}),
    traces: traces.length > 0 ? traces : undefined,
    drainInboxSeqs: disposition.effectiveDrainInboxSeqs,
    outboundInbox: !toolCallDuringHandshake && outboundInbox.length > 0 ? outboundInbox : undefined,
    quarantine: disposition.apiHold ?? billingHold?.quarantine ?? loginHold?.quarantine ?? atomicQuarantine,
  };

  const fallbackIdempotencyKey =
    allSpendItems.length === 1
      ? `acct-fallback:${allSpendItems[0]!.accountingId}`
      : `acct-fallback:${baseAccountingId}:n${allSpendItems.length}`;
  const dbPath =
    ('dbPath' in params && typeof params.dbPath === 'string' && params.dbPath.trim() ? params.dbPath : undefined) ??
    (typeof store?.dbPath === 'string' && store.dbPath.trim() ? store.dbPath : undefined);
  let compactConflictAborted = false;

  const commitRes = await commitBoundaryWithConflictRecovery({
    client,
    store,
    actorId: actor.id,
    payload: commitPayload,
    buildTerminalAudit: actor.kind === 'worker' ? () => {
      const assistant = stepMessages.find(m => m.role === 'assistant');
      if (!assistant) return null;
      const meta = { ...assistant.meta };
      clearSessionContinuity(meta);
      delete meta.turnRetry;
      meta.aborted = true;
      meta.errorCode ??= 'user_abort';
      return {
        stepsCompleted: observedProgressSteps,
        messages: [{ ...assistant, meta }, ...stepMessages.filter(m => m.kind === 'usage_watermark')],
      };
    } : undefined,
    abortOnActorStatuses: retryExhausted ? NON_RETRYABLE_ACTOR_STATUSES : TERMINAL_ACTOR_STATUSES,
    compactContext: toolCallDuringHandshake
      ? undefined
      : {
          preBoundaryCompactId: compactBoundary,
          observedCompactId: postTurnCompactId,
          preContextGeneration: input.preTurnSnapshot?.contextGeneration,
          alreadySelfCompacted: selfCompactedInTurn,
          turnId,
          leaseEpoch: params.leaseEpoch,
          detectBoundaryDrift: true,
          allowSelfCompactReverify: true,
        },
    onContextGenerationConflict: async ({ latestCompactId, selfCompacted }) => {
      postTurnCompactId = latestCompactId;
      persistedSessionId = null;
      selfCompactedInTurn = selfCompacted;
      compactedInTurn = selfCompacted;
      compactConflictAborted = !selfCompacted;
      if (params.workerLifecycle) {
        await params.workerLifecycle.evictSession(actor.id, { turnId, leaseEpoch: params.leaseEpoch }).catch(() => {});
      }
      let conflictHandoff: WorkerCompactHandoffEvaluation | null = null;
      let strippedZeroDeliveryOnConflict = false;
      if (selfCompacted && actor.kind === 'worker') {
        const sentNow = store.inbox.sentSince(actor.id, turnStartedAt).filter((m) => {
          if (input.preTurnSentMaxSeq !== undefined && m.seq <= input.preTurnSentMaxSeq) return false;
          const msgTurnId =
            typeof m.payload.turnId === 'string' && m.payload.turnId.trim()
              ? m.payload.turnId.trim()
              : null;
          if (msgTurnId && msgTurnId !== turnId) return false;
          return true;
        });
        const endedByCtxPostNow = Boolean(
          endedByCtxPost ||
            sentNow.some((m) =>
              isImmediateCtxPostEndInboxRecord(m, {
                senderActorId: actor.id,
                senderKind: actor.kind,
                parentId: actor.parentId,
                isRootActorId,
              }),
            ),
        );
        const sentToParentNow = Boolean(
          sentToParent ||
            (actor.parentId &&
              sentNow.some(
                (m) =>
                  m.targetActorId === actor.parentId &&
                  m.kind !== 'alarm' &&
                  m.kind !== 'idle_sweep' &&
                  m.kind !== 'wait.satisfied' &&
                  m.kind !== 'issue.read',
              )),
        );
        const freshActorStatus = store.actors.get(actor.id)?.status;
        const liveBlockedNow = Boolean(
          !freshActorStatus ||
            freshActorStatus === 'held' ||
            TERMINAL_ACTOR_STATUSES.has(freshActorStatus),
        );
        conflictHandoff = evaluateWorkerCompactHandoff(
          latestCompactId,
          sentNow,
          endedByCtxPostNow,
          sentToParentNow,
          liveBlockedNow,
        );
        workerCompactAutoContinueCount = conflictHandoff.autoContinueCount;
        workerCompactAutoContinueBlocked = conflictHandoff.blocked;
        workerCompactAutoContinueBlockReason = conflictHandoff.blockReason;

        const stripZeroDelivery = !endedByCtxPostNow && zeroDeliveryOutbounds.length > 0;
        const zeroDeliverySet = stripZeroDelivery ? new Set(zeroDeliveryOutbounds) : null;
        if (stripZeroDelivery) strippedZeroDeliveryOnConflict = true;
        const nextOutbound = (commitPayload.outboundInbox ?? []).filter(
          (m) =>
            m !== delegateParentFallbackOutbound &&
            m !== workerCompactAutoContinueOutbound &&
            !(zeroDeliverySet?.has(m)),
        );
        if (conflictHandoff.outbound) {
          workerCompactAutoContinueOutbound = conflictHandoff.outbound;
          nextOutbound.push(conflictHandoff.outbound);
        } else {
          workerCompactAutoContinueOutbound = null;
        }
        commitPayload.outboundInbox = nextOutbound.length > 0 ? nextOutbound : undefined;
      }
      for (const m of stepMessages) {
        if (m.role === 'assistant' && m.meta) {
          clearSessionContinuity(m.meta);
          m.meta.compactBoundaryId = postTurnCompactId;
          if (selfCompacted) {
            m.meta.compactedInTurn = true;
            if (strippedZeroDeliveryOnConflict) {
              delete m.meta.zeroDeliveryGuard;
              delete m.meta.zeroDeliveryReason;
            }
            if (conflictHandoff) {
              if (conflictHandoff.autoContinueCount !== undefined) {
                m.meta.workerCompactAutoContinue = true;
                m.meta.workerCompactAutoContinueCount = conflictHandoff.autoContinueCount;
                delete m.meta.workerCompactAutoContinueBlocked;
                delete m.meta.workerCompactAutoContinueBlockReason;
              } else if (conflictHandoff.blocked) {
                delete m.meta.workerCompactAutoContinue;
                delete m.meta.workerCompactAutoContinueCount;
                m.meta.workerCompactAutoContinueBlocked = true;
                if (conflictHandoff.blockReason) {
                  m.meta.workerCompactAutoContinueBlockReason = conflictHandoff.blockReason;
                } else {
                  delete m.meta.workerCompactAutoContinueBlockReason;
                }
              } else {
                delete m.meta.workerCompactAutoContinue;
                delete m.meta.workerCompactAutoContinueCount;
                delete m.meta.workerCompactAutoContinueBlocked;
                delete m.meta.workerCompactAutoContinueBlockReason;
              }
            }
          } else {
            delete m.meta.compactedInTurn;
            delete m.meta.workerCompactAutoContinue;
            delete m.meta.workerCompactAutoContinueCount;
            delete m.meta.workerCompactAutoContinueBlocked;
            delete m.meta.workerCompactAutoContinueBlockReason;
            m.meta.compactConflict = true;
          }
        } else if (m.role === 'user') {
          if (!m.meta) m.meta = {};
          m.meta.compactBoundaryId = postTurnCompactId;
          if (selfCompacted) {
            m.meta.compactedInTurn = true;
          } else {
            delete m.meta.compactedInTurn;
            m.meta.compactConflict = true;
          }
        }
      }
      return {
        mode: 'preserve_messages',
        continueInLoop: false,
        hadProgress: hadTurnProgress,
        stepsCompleted: observedProgressSteps,
      };
    },
    spendFallback: {
      source: 'harness',
      actorId: actor.id,
      sessionId,
      turnId,
      ...(params.leaseEpoch !== undefined ? { leaseEpoch: params.leaseEpoch } : {}),
      ...(input.dbEpoch ? { dbEpoch: input.dbEpoch } : {}),
      reservationId,
      idempotencyKey: fallbackIdempotencyKey,
      totalCostCents: totalTurnCostCents,
      spendItems: allSpendItems,
      watermarkMessages: allWatermarkMessages,
      sessionWatermarks: orderedWatermarks,
      primaryWatermark,
      ledgerTarget: { dbPath, socketPath: client.socketPath, env: params.env, ...(input.dbEpoch ? { dbEpoch: input.dbEpoch } : {}) },
      onCommitted: () => onCommitted(nextBatchSeq),
      onRetainReservation: input.onRetainReservationForUnconfirmedSpend,
    },
  });

  const settleFailedCommitTelemetry = (): void => {
    if (observedCompactChanged || compactedInTurn) {
      clearLiveActorContextTelemetry({ actorId: actor.id, dbPath, turnId, env });
    } else {
      markLiveActorContextTelemetrySettled({ actorId: actor.id, dbPath, turnId, env });
    }
    healthSettlement.rollbackRateLimitSpinAlert?.();
  };

  if (commitRes.outcome === 'interrupted') {
    settleFailedCommitTelemetry();
    const fb = commitRes.spendFallback;
    if (fb && !fb.confirmed && !fb.ledgerPersisted) {
      markUnconfirmedFailureSettlement(params.failureSettlement, {
        error: fb.error ?? commitRes.error,
        reason: fb.failureReasonTag ?? undefined,
        outcome: 'failed',
      });
    }
    if (params.workerLifecycle) {
      if (
        !commitRes.actorStateConflict &&
        commitRes.reason !== 'turn_not_owned' &&
        commitRes.reason !== 'attempt_already_settled'
      ) {
        await params.workerLifecycle
          .closeWorker(actor.id, { reason: commitRes.reason === 'actor_killed' ? 'actor_cancelled' : 'actor_closed' })
          .catch(() => {});
      } else if (
        commitRes.actorStateConflict &&
        (!commitRes.freshActorStatus || commitRes.freshActorStatus === 'killed' || commitRes.freshActorStatus === 'closed')
      ) {
        await params.workerLifecycle
          .closeWorker(actor.id, { reason: commitRes.freshActorStatus === 'killed' ? 'actor_cancelled' : 'actor_closed' })
          .catch(() => {});
      }
    }
    if (commitRes.auditCommitted) {
      onCommitted(nextBatchSeq);
      return makeResult('interrupted', { reason: commitRes.reason, stepsCompleted: observedProgressSteps, usage });
    }
    return makeResult('interrupted', { reason: commitRes.reason });
  }
  if (commitRes.outcome === 'repeated_context_conflict') {
    settleFailedCommitTelemetry();
    const fb = commitRes.spendFallback;
    if (!fb || fb.confirmed) {
      return makeResult('interrupted', { reason: 'context_compacted_conflict' });
    }
    markUnconfirmedFailureSettlement(params.failureSettlement, {
      error: fb.error ?? commitRes.error,
      reason: fb.failureReasonTag ?? undefined,
      outcome: !fb.ledgerPersisted ? 'failed' : (effectiveInterrupted || compactConflictAborted ? 'interrupted' : 'failed'),
    });
    throw commitRes.error;
  }
  if (commitRes.outcome === 'failed') {
    settleFailedCommitTelemetry();
    const fb = commitRes.spendFallback;
    if (fb && !fb.confirmed) {
      markUnconfirmedFailureSettlement(params.failureSettlement, {
        error: fb.error ?? commitRes.error,
        reason: fb.failureReasonTag ?? undefined,
        outcome: !fb.ledgerPersisted ? 'failed' : (effectiveInterrupted || compactConflictAborted ? 'interrupted' : 'failed'),
      });
    } else {
      markUnconfirmedFailureSettlement(params.failureSettlement, {
        error: commitRes.error,
        reason: reason ?? (compactConflictAborted ? 'context_generation_changed' : undefined),
        outcome: effectiveInterrupted || compactConflictAborted ? 'interrupted' : 'failed',
      });
    }
    throw commitRes.error;
  }

  onCommitted(nextBatchSeq);
  if (pendingSteer && !compactedInTurn && !observedCompactChanged && !commitRes.compactConflictAborted) {
    // Register only after commit so an ACK during the write cannot race the
    // insertion of its message. No extra RPC for rejected or ordinary steers.
    const { messageId, inputId, accepted } = pendingSteer;
    void accepted.then(ok => ok ? client.confirmCompactHint(actor.id, messageId, inputId) : undefined)
      .catch(() => { /* The live reservation still suppresses a duplicate on this runner. */ });
  }
  clearLiveActorContextTelemetry({ actorId: actor.id, dbPath, turnId, env });
  const drainedSeqs = commitRes.compactConflictAborted ? undefined : disposition.effectiveDrainInboxSeqs;
  if (drainedSeqs && drainedSeqs.length > 0) {
    drainedInboxSeqs.push(...drainedSeqs);
  }
  if (commitRes.compactConflictAborted) {
    return makeResult('interrupted', { reason: 'context_compacted_conflict' });
  }
  const status: HarnessTurnSummary['status'] =
    isFailoverAtCapacity
      ? 'busy'
      : toolCallDuringHandshake || accountFatal
        ? 'failed'
        : effectiveInterrupted
          ? 'interrupted'
          : effectiveTimedOut || execOutcome.exitCode !== 0
            ? 'failed'
            : 'completed';
  if (status === 'completed') {
    clearAllCooldownSpinState({ store, actorId: actor.id });
    if (runtimeLease && !runtimeLease.settled) {
      runtimeLease.settle({ kind: 'success' });
    }
  }

  const effectiveStepsCompleted =
    status === 'completed'
      ? Math.max(1, observedProgressSteps)
      : observedProgressSteps;
  const effectiveStreamEventsForClassification = hadTurnProgress
    ? Math.max(execOutcome.streamEventsCount ?? 0, effectiveStepsCompleted)
    : execOutcome.streamEventsCount;

  if (!isFailoverAtCapacity) {
    await recordOutcome(
      {
        status,
        exitCode: execOutcome.exitCode,
        failed: status === 'failed',
        timedOut: effectiveTimedOut,
        aborted: effectiveInterrupted,
        isActorTerminatedOrHeld: isLiveHeld || isLiveTerminal,
        isQuotaOrRateLimit,
        accountFatal: Boolean(accountFatal),
        toolCallDuringHandshake,
        httpStatus: accountFatal?.httpStatus ?? slotAuthExpired?.httpStatus ?? apiStatus,
        ...(apiRejection === 'auth_error' ? { failureKind: 'auth', credential: 'rejected' } : {}),
        errorCode: accountFatal?.errorCode ?? slotAuthExpired?.errorCode,
        reason,
        errorMessage: isFailoverAllCooldown ? undefined : (execOutcome.diagText || undefined),
        stderr: isFailoverAllCooldown ? undefined : execOutcome.stderr,
        stepsCompleted: effectiveStepsCompleted,
        streamEventsCount: effectiveStreamEventsForClassification,
      },
      {
        stepsCompleted: effectiveStepsCompleted,
        toolCallsCount: effectiveToolCallsCount,
        streamEventsCount: execOutcome.streamEventsCount,
        replyExcerpt: replyText,
      },
    );
  }

  // Preserve the machine-readable reason for retry and circuit-breaker decisions.
  const failureDetail = status === 'failed' && execOutcome.exitCode !== 0
    ? formatRetryAlertDetail(execOutcome.stderr?.trim() || execOutcome.diagText, reason, 320)
    : undefined;
  return makeResult(status, {
    ...(disposition.apiHold ? { apiConfigHeld: true } : {}),
    ...(apiRejection && retryExhausted ? { retryAttempt: currentAttempt, retryMaxAttempts: retryPolicy.maxAttempts, retryExhausted } : {}),
    ...(loginHold ? { cliAuthHeld: loginHold.quarantine.reason } : {}),
    ...(billingHold ? { billingHeld: billingHold.quarantine.reason } : {}),
    ...(failureDetail ? { failureDetail } : {}),
    ...(reason ? { reason } : {}),
    ...(turnRetryAfterMs !== undefined ? { retryAfterMs: turnRetryAfterMs } : {}),
    ...(atomicQuarantine
      ? {
          quarantinedAtCommit: true,
          quarantinedBackoffMs: atomicQuarantine.backoffMs,
          ...(commitRes.reply.providerCircuitOpen ? { providerCircuitOpenAtCommit: true } : {}),
        }
      : {}),
    ...(turnRetryMeta
      ? {
          retryAttempt: currentAttempt,
          retryMaxAttempts: turnRetryMeta.maxAttempts,
          retryExhausted,
          ...(retryCircuitBreakerTripped ? { retryCircuitBreakerTripped: true } : {}),
        }
      : {}),
    stepsCompleted: effectiveStepsCompleted, finalReplyText: replyText,
    ...(persistedSessionId ? { externalSessionId: persistedSessionId } : {}),
    ...(usage ? { usage } : {}),
    ...(spilledTraceIds.length > 0 ? { spilledTraceIds } : {}),
    ...(execOutcome.streamEventsCount > 0 ? { streamEventsCount: execOutcome.streamEventsCount } : {}),
  });
}
