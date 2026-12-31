import type { InboxPostInput } from '../../../kernel/src/index.ts';
import { isPreCompactSessionId } from '../harness-turn-helpers.ts';
import { settleHarnessTurnHealth } from '../harness-turn-settlement.ts';
import { isNetworkOrProxyAuthFailure } from '../provider-error-classifier.ts';
import {
  DELIVERY_HINT_INBOX_KIND,
  detectDeterministicConfigRejection,
  computeTurnRetryBackoffMs,
  isHardStopFatalReason,
  isIntentionalPreemptionInterruptReason,
  isNonRetryableInterruptReason,
  isUserStopInterruptReason,
  shellTimeoutRecoveryReason,
} from '../turn-retry-policy.ts';
import { computeTurnRetryAndDrainDisposition, TERMINAL_ACTOR_STATUSES } from '../turn-settlement-core.ts';
import {
  OUTPUT_TRUNCATED_DETAIL,
  OUTPUT_TRUNCATED_REASON,
  type FinalizeHarnessTurnInput,
  type TurnClassification,
} from './classification.ts';

export type RetryDecision = ReturnType<typeof resolveRetryDecision>;

export function settleHealth(input: FinalizeHarnessTurnInput, outcome: TurnClassification) {
  const {
    params, isHandshake, env, rawCli, engine, resolvedModel, turnIssueId, localRuntime, runtimeLease,
    delegateExec, retryPolicy, currentAttempt,
  } = input;
  const { actor, store, client } = params;
  const {
    execOutcome, accountFatal, replyText, isFailoverAllCooldown, isFailoverAllModelUnavailable,
    isQuotaOrRateLimit, isBilling, slotAuthExpired,
  } = outcome;

  return settleHarnessTurnHealth({
    accountFatal,
    isQuotaOrRateLimit,
    isBillingFailure: isBilling,
    isFailoverAllCooldown,
    isFailoverAllModelUnavailable,
    modelUnavailable: execOutcome.structuredFailure?.kind === 'model_unavailable'
      ? execOutcome.structuredFailure
      : null,
    slotAuthExpired,
    rawCli: params.controlledPi ? engine : rawCli,
    modelFamily: input.modelFamily ?? runtimeLease?.modelFamily,
    resolvedModel,
    turnIssueId,
    isHandshake,
    failoverAlerts: input.failoverAlerts,
    failoverRetryAfterMs: input.failoverRetryAfterMs ?? params.controlledPi?.upstreamRetryAfterMs,
    failoverAuthHasHealthySlot: input.failoverAuthHasHealthySlot,
    runtimeLease, localRuntime, store, client, actor, engine, replyText,
    diagText: execOutcome.diagText, stderr: execOutcome.stderr,
    structuredFailure: execOutcome.structuredFailure, env,
    onEngineHaltAlert: params.onEngineHaltAlert, delegateExec,
    fallbackRetryAfterMs: computeTurnRetryBackoffMs(currentAttempt, retryPolicy.backoffMs),
    ...(params.runtimeRegistry ? { nowMs: params.runtimeRegistry.nowMs() } : {}),
  });
}

export function resolveRetryDecision(
  input: FinalizeHarnessTurnInput,
  outcome: TurnClassification,
  healthSettlement: Awaited<ReturnType<typeof settleHarnessTurnHealth>>,
  sessionIdExplicitlyCleared: boolean,
  capturedSessionId: string | null,
) {
  let persistedSessionId = capturedSessionId;
  const {
    params, isDelegate, isHandshake, rawCli, pendingDrainSeqs, retryPolicy, priorRetry,
    currentAttempt, runtimeChanged, resumeSessionId, watchdogTimedOutReason,
  } = input;
  const { actor, peekedInbox, store } = params;
  const {
    execOutcome, toolCallDuringHandshake, persistedStepsCount, effectiveToolCallsCount, accountFatal,
    sentSinceTurnStart, endedByCtxPost, effectiveTimedOut, effectiveInterrupted, interruptReason,
    replyText, isFailoverAtCapacity, isFailoverAllModelUnavailable, isQuotaOrRateLimit, isBilling,
    isHostEnvPreflightFailure, isAuthProbationFailure, apiStatus, apiRejection, isOutputTruncated,
    isSlotAuthExpired, postTurnCompactId, observedCompactChanged, compactedInTurn,
  } = outcome;

  const outboundInbox: InboxPostInput[] = [...healthSettlement.outboundInbox];
  let turnRetryAfterMs =
    healthSettlement.turnRetryAfterMs ??
    (isAuthProbationFailure ? input.failoverRetryAfterMs : undefined);
  const hasAuthFailoverSlot = Boolean(isSlotAuthExpired && healthSettlement.hasHealthyAuthFailoverSlot);
  const isSlotAuthFailover = isSlotAuthExpired && hasAuthFailoverSlot;
  const provider = params.controlledPi ? input.engine : rawCli;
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
    !isOutputTruncated &&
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
    : isBilling ? `billing_required:${provider}`
    : isQuotaOrRateLimit
      ? (isDelegate ? `delegate_rate_limited_429:${provider}` : `${nativeReasonPrefix}_rate_limited_429`)
    : isFailoverAllModelUnavailable ? `model_unavailable:all_model_unavailable:${rawCli}`
    : isFailoverAtCapacity ? 'runtime_at_capacity'
    : isAuthProbationFailure
      ? (isDelegate ? `delegate_auth_probation:${rawCli}` : `${nativeReasonPrefix}_auth_probation`)
    : isSlotAuthExpired ? (isDelegate ? `delegate_auth_required:${rawCli}` : `${nativeReasonPrefix}_auth_required`)
    : effectiveInterrupted
      ? (interruptReason ?? (isDelegate ? 'delegate_aborted' : `${nativeReasonPrefix}_aborted`))
    : effectiveTimedOut
      ? (watchdogTimedOutReason ?? (isDelegate ? `delegate_timeout:${rawCli}` : `${nativeReasonPrefix}_timeout`))
    : isOutputTruncated ? OUTPUT_TRUNCATED_REASON
    : execOutcome.structuredFailure?.kind === 'context_length' && execOutcome.exitCode !== 0 ? 'context_length'
    : deterministicConfigRejection?.code === 'cli_not_found' ||
      deterministicConfigRejection?.code === 'cli_auth_required'
      ? `${deterministicConfigRejection.code}:${rawCli}`
    : deterministicConfigRejection ? deterministicConfigRejection.reason
    : execOutcome.exitCode !== 0
      ? `${isDelegate ? 'delegate' : nativeReasonPrefix}_exit_code:${execOutcome.exitCode ?? 'null'}`
      : undefined;

  const isFailedExit =
    !accountFatal && !effectiveInterrupted && (effectiveTimedOut || isOutputTruncated || execOutcome.exitCode !== 0);
  const turnSucceeded = !(effectiveInterrupted || effectiveTimedOut || isFailedExit || accountFatal);
  const isInboxInterruptPreempt = Boolean(
    effectiveInterrupted && isIntentionalPreemptionInterruptReason(interruptReason),
  );
  const isNonRetryableStop = Boolean(
    effectiveInterrupted &&
      isNonRetryableInterruptReason(interruptReason) &&
      !isUserStopInterruptReason(interruptReason) &&
      !isInboxInterruptPreempt,
  );
  const isEngineHaltedInterrupt = Boolean(effectiveInterrupted && isHardStopFatalReason(interruptReason));
  const hadTurnProgress = isOutputTruncated
    ? effectiveToolCallsCount > 0
    : effectiveToolCallsCount > 0 || persistedStepsCount > 0;
  const observedProgressSteps = hadTurnProgress
    ? (isOutputTruncated ? effectiveToolCallsCount : Math.max(1, persistedStepsCount, effectiveToolCallsCount))
    : 0;

  // Only drain an intentional preemption when a resumable session and substantive output
  // prove ingestion. Record unanswered inputs for the next resume. Otherwise keep the inbox.
  const liveActorBeforeDisp = store.actors.get(actor.id);
  const isLiveTerminalBeforeDisp = TERMINAL_ACTOR_STATUSES.has(
    liveActorBeforeDisp ? liveActorBeforeDisp.status : 'killed',
  );
  const effectiveInterruptedPersistedSessionId =
    persistedSessionId ??
    (!compactedInTurn &&
      !observedCompactChanged &&
      !sessionIdExplicitlyCleared &&
      effectiveInterrupted &&
      !isLiveTerminalBeforeDisp &&
      !runtimeChanged &&
      resumeSessionId &&
      !(postTurnCompactId !== 'genesis' &&
        isPreCompactSessionId(store, actor.id, resumeSessionId, postTurnCompactId))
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

  const recoveryReason = reason === input.timeoutSnapshot?.reason
    ? shellTimeoutRecoveryReason(input.timeoutSnapshot)
    : undefined;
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
  // The read-only follow-up is valid on its first claim only. Retrying a
  // failed answer could only wake a turn that has already lost eligibility.
  const [hint] = peekedInbox;
  const singleReadReply = params.controlledPi && peekedInbox.length === 1 && hint?.senderId === 'system' &&
    hint.kind === DELIVERY_HINT_INBOX_KIND && hint.payload.plainTextReply === true;
  const disposition = computeTurnRetryAndDrainDisposition({
    recoveryReason,
    store,
    actor,
    peekedInbox,
    pendingDrainSeqs,
    retryPolicy: singleReadReply ? { ...retryPolicy, maxAttempts: 1 } : retryPolicy,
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
    loginRequiredCli:
      !params.controlledPi &&
      (isSlotAuthExpired || deterministicConfigRejection?.code === 'cli_auth_required') &&
      !rejectedScope && !effectiveToolCallsCount && !endedByCtxPost && !sentSinceTurnStart.length
        ? rawCli
        : undefined,
    billingCli: provider,
    hasAuthFailoverSlot,
    isFailoverAtCapacity,
    effectiveInterrupted,
    interruptReason,
    confirmedIngestedPreempt: isConfirmedIngestedPreempt,
    aborted: execOutcome.aborted,
    effectiveTimedOut,
    exitCode: isOutputTruncated ? (isHandshake ? 0 : 1) : execOutcome.exitCode,
    turnSucceeded,
    reason,
    fallbackReason: replyText.slice(0, 240),
    detail: isOutputTruncated
      ? OUTPUT_TRUNCATED_DETAIL
      : isSlotAuthExpired && !hasAuthFailoverSlot
        ? (reason ?? replyText.slice(0, 240))
        : (execOutcome.diagText || execOutcome.stderr || replyText),
    alertDetail: isOutputTruncated
      ? OUTPUT_TRUNCATED_DETAIL
      : (recoveryReason ??
          (execOutcome.diagText?.trim() ? execOutcome.diagText : execOutcome.stderr || null)),
    ...(isOutputTruncated ? { errorCode: OUTPUT_TRUNCATED_REASON } : {}),
    hadProgress: hadTurnProgress,
    observedProgressSteps,
    // The daemon opens the request circuit after this commit. Keep the
    // original batch available to actor.resume once the request is repaired.
    isNonRetryableStop: isNonRetryableStop ||
      (apiStatus === 400 && deterministicConfigRejection?.code === 'invalid_config_option'),
    isEngineHaltedInterrupt,
    nonRetryableConfigError: Boolean(deterministicConfigRejection) || isFailoverAllModelUnavailable,
    structuredFailure: isOutputTruncated ? null : effectiveStructuredFailure,
  });
  const { loginHold, billingHold, willRetry, retryableFailure, isLiveTerminal } = disposition;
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
    !(postTurnCompactId !== 'genesis' &&
      isPreCompactSessionId(store, actor.id, resumeSessionId, postTurnCompactId))
  ) {
    persistedSessionId = resumeSessionId;
  }

  return {
    outboundInbox, turnRetryAfterMs, isSlotAuthFailover, deterministicConfigRejection, reason,
    isFailedExit, turnSucceeded, isInboxInterruptPreempt, hadTurnProgress, observedProgressSteps,
    confirmedIngested, disposition, drainedConfirmedIngestedPreempt, persistedSessionId,
  };
}
