import { isBillingFailure } from '../../../harness/src/contracts/failure.ts';
import type { InboxPostInput } from '../../../kernel/src/index.ts';
import type { TurnExecutionOutcome } from '../harness-turn-executors.ts';
import {
  findLatestCompactId,
  type ActorRuntimeMode,
  type createTurnStepCollector,
  type findPriorAgySession,
  type normalizeExecutor,
} from '../harness-turn-helpers.ts';
import type { PendingInboxPersistEntry } from '../harness-turn-goal.ts';
import type { AgyCliTurnParams, DelegateTurnParams, HarnessTurnSummary } from '../harness-turn-types.ts';
import type { TurnInjectedWorldResult } from '../harness-turn-settlement.ts';
import { isQuotaOrRateLimitFailure, type LocalRuntimeConfig } from '../local-runtime-env.ts';
import {
  detectSlotAuthExpiredFailure,
  reconcileKernelAccountFatal,
  type ClassifiedSlotFailure,
} from '../provider-error-classifier.ts';
import type { createTurnOutcomeRecorder } from '../release-turn-outcome.ts';
import type { RuntimeLease } from '../runtime-registry.ts';
import type { ActorContextSnapshot } from '../store-ro.ts';
import type { StepBoundaryInterruptController, TurnTimeoutSnapshot } from '../turn-watchdog.ts';
import {
  isImmediateCtxPostEndInboxRecord,
  type resolveTurnRetryPolicy,
  type TurnRetryRecord,
} from '../turn-retry-policy.ts';
import { verifyAllCompactsSincePreBoundaryAreSelf } from '../turn-settlement-core.ts';
import type { createTurnTimingTracker, PromptTruncationInfo } from '../turn-telemetry.ts';
import type { SessionCumulativeUsage } from '../usage-accounting.ts';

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

export const OUTPUT_TRUNCATED_REASON = 'output_truncated';
export const OUTPUT_TRUNCATED_DETAIL =
  'Model output truncated: reached max output tokens limit (stopReason=length)';

export type TurnClassification = ReturnType<typeof classifyTurn>;

export function classifyTurn(input: FinalizeHarnessTurnInput) {
  const {
    params, isDelegate, isHandshake, env, rawCli, effectiveNativeRuntimeMode, compactBoundary,
    localRuntime, turnStartedAt, stepCollector, stepInterrupt, watchdogTimedOutReason,
  } = input;
  const { actor, store, turnId, getInterrupted } = params;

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
        ...(execOutcome.structuredFailure?.httpStatus !== undefined
          ? { httpStatus: execOutcome.structuredFailure.httpStatus }
          : {}),
        ...(execOutcome.structuredFailure?.code ? { errorCode: execOutcome.structuredFailure.code } : {}),
        ...(localRuntime?.errorRules && localRuntime.errorRules.length > 0
          ? { rules: localRuntime.errorRules }
          : {}),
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
    (execOutcome.exitCode === null && !execOutcome.diagText &&
      !execOutcome.stderr && !execOutcome.structuredFailure);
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
  const label = params.controlledPi ? input.engine : isDelegate ? `delegate:${rawCli}` : effectiveNativeRuntimeMode;
  const effectiveDurationMs = execOutcome.durationMs || (Date.now() - turnStartedAt);
  const replyText = execOutcome.primaryText || execOutcome.diagText ||
    (effectiveTimedOut
      ? `${label} timed out (${watchdogTimedOutReason ?? 'timeout'}) after ` +
        `${Math.max(1, Math.round(effectiveDurationMs / 1000))}s`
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
  const apiStatus = params.controlledPi?.upstreamStatus;
  const isQuotaOrRateLimit =
    isFailoverAllCooldown ||
    (!isFailoverAtCapacity &&
      !isFailoverAllModelUnavailable &&
      !toolCallDuringHandshake &&
      !accountFatal &&
      !effectiveInterrupted &&
      !effectiveTimedOut &&
      execOutcome.exitCode !== 0 &&
      apiStatus !== 402 && (apiStatus === 429 || isQuotaOrRateLimitFailure(failureDiagnosticText, execOutcome.stderr, {
        rules: localRuntime?.errorRules,
        env,
        httpStatus: execOutcome.structuredFailure?.httpStatus,
        errorCode: execOutcome.structuredFailure?.code,
        failureKind: execOutcome.structuredFailure?.kind,
      })));
  const isBilling = Boolean(
    !toolCallDuringHandshake &&
    !accountFatal &&
    !effectiveInterrupted &&
    !effectiveTimedOut &&
    !isFailoverAtCapacity &&
    !isFailoverAllModelUnavailable &&
    ((apiStatus === 402 && execOutcome.exitCode !== 0) || isBillingFailure(execOutcome.structuredFailure) ||
      isBillingFailure(`${failureDiagnosticText}\n${execOutcome.stderr}`)),
  );
  const slotAuthToolCallsCount = input.lastSegmentToolCallsCount ?? effectiveToolCallsCount;
  const isHostEnvPreflightFailure = Boolean(input.hostEnvErrorCode);
  const isAuthProbationFailure = Boolean(input.failoverAuthProbation);
  // Classify only a rejection seen on the host's upstream connection. A Pi
  // child error by itself is not evidence of rejected provider credentials.
  const apiRejection = !effectiveInterrupted && !effectiveTimedOut && !accountFatal && !isQuotaOrRateLimit &&
    !isBilling && execOutcome.exitCode !== 0 && !toolCallDuringHandshake
    ? params.controlledPi?.urlRejection ?? (apiStatus === 401 ? 'auth_error'
      : apiStatus === 403 ? 'model_access_denied'
      : apiStatus === 404 ? 'model_404'
      : undefined)
    : undefined;
  const controlledStopReason = params.controlledPi?.result?.stopReason;
  const isOutputTruncated = Boolean(
    controlledStopReason === 'length' &&
      !toolCallDuringHandshake &&
      !accountFatal &&
      !effectiveInterrupted &&
      !effectiveTimedOut &&
      !isFailoverAllCooldown &&
      !isFailoverAtCapacity &&
      !isFailoverAllModelUnavailable &&
      !isQuotaOrRateLimit &&
      !isBilling &&
      !isHostEnvPreflightFailure &&
      !isAuthProbationFailure &&
      !apiRejection &&
      !endedByCtxPost,
  );
  const effectiveReplyText =
    !execOutcome.primaryText && !execOutcome.diagText && !effectiveTimedOut && isOutputTruncated
      ? OUTPUT_TRUNCATED_DETAIL
      : replyText;
  const slotAuthExpired =
    !apiRejection &&
    !isOutputTruncated &&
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
  const postTurnCompactId = postTurnSnapshot?.compactBoundaryId ?? findLatestCompactId(store, actor.id);
  const observedCompactChanged = Boolean(
    (input.preTurnSnapshot &&
      postTurnSnapshot &&
      postTurnSnapshot.contextGeneration !== input.preTurnSnapshot.contextGeneration) ||
      (postTurnCompactId !== 'genesis' && postTurnCompactId !== compactBoundary),
  );
  const selfCompactedInTurn =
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
  const compactedInTurn = selfCompactedInTurn;

  return {
    execOutcome, toolCallDuringHandshake, persistedStepsCount, effectiveToolCallsCount, accountFatal,
    sentSinceTurnStart, isRootActorId, endedByCtxPost, effectiveTimedOut, effectiveInterrupted,
    interruptReason, label, effectiveDurationMs, replyText: effectiveReplyText, isFailoverAllCooldown,
    isFailoverAtCapacity, isFailoverAllModelUnavailable, isQuotaOrRateLimit, isBilling,
    isHostEnvPreflightFailure, isAuthProbationFailure, apiStatus, apiRejection, controlledStopReason,
    isOutputTruncated, slotAuthExpired, isSlotAuthExpired, postTurnSnapshot, postTurnCompactId,
    observedCompactChanged, selfCompactedInTurn, compactedInTurn,
  } as const;
}
