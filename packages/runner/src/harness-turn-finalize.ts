import { isPreCompactSessionId } from './harness-turn-helpers.ts';
import type { HarnessTurnSummary } from './harness-turn-types.ts';
import { clearLiveActorContextTelemetry, markLiveActorContextTelemetrySettled } from './live-context-telemetry.ts';
import { clearAllCooldownSpinState } from './rate-limit-spin-guard.ts';
import { formatRetryAlertDetail } from './turn-retry-policy.ts';
import { markUnconfirmedFailureSettlement } from './turn-settlement-core.ts';

import {
  classifyTurn,
  OUTPUT_TRUNCATED_DETAIL,
  OUTPUT_TRUNCATED_REASON,
  type FinalizeHarnessTurnInput,
} from './harness-turn-finalize/classification.ts';
import { resolveRetryDecision, settleHealth } from './harness-turn-finalize/disposition.ts';
import { planDelivery } from './harness-turn-finalize/delivery.ts';
import { prepareTurnRecords } from './harness-turn-finalize/persistence.ts';
import { commitTurnBoundary } from './harness-turn-finalize/boundary.ts';

export type { FinalizeHarnessTurnInput };
export {
  WORKER_COMPACT_AUTO_CONTINUE_KIND,
  DEFAULT_WORKER_COMPACT_AUTO_CONTINUE_MAX,
  DEFAULT_WORKER_COMPACT_ZERO_PROGRESS_MAX,
} from './harness-turn-finalize/delivery.ts';

export async function finalizeHarnessTurnExecution(
  input: FinalizeHarnessTurnInput,
): Promise<HarnessTurnSummary> {
  const {
    params, env, runtimeLease, retryPolicy, currentAttempt, drainedInboxSeqs, spilledTraceIds,
    recordOutcome, makeResult, onCommitted,
  } = input;
  const { actor, store, client, turnId } = params;
  const outcome = classifyTurn(input);
  const {
    execOutcome, toolCallDuringHandshake, effectiveToolCallsCount, accountFatal, effectiveTimedOut,
    effectiveInterrupted, replyText, isFailoverAllCooldown, isFailoverAtCapacity, isQuotaOrRateLimit,
    apiStatus, apiRejection, isOutputTruncated, slotAuthExpired, postTurnCompactId, observedCompactChanged,
  } = outcome;

  if ((observedCompactChanged || isOutputTruncated) && params.workerLifecycle) {
    await params.workerLifecycle.evictSession(actor.id, { turnId, leaseEpoch: params.leaseEpoch }).catch(() => {});
  }
  let sessionIdExplicitlyCleared = Boolean(
    observedCompactChanged || execOutcome.resumeSessionMismatched || isOutputTruncated,
  );
  let capturedSessionId = sessionIdExplicitlyCleared ? null : execOutcome.capturedSessionId;
  if (
    !sessionIdExplicitlyCleared &&
    capturedSessionId &&
    postTurnCompactId !== 'genesis' &&
    isPreCompactSessionId(store, actor.id, capturedSessionId, postTurnCompactId)
  ) {
    capturedSessionId = null;
    sessionIdExplicitlyCleared = true;
    if (params.workerLifecycle) {
      await params.workerLifecycle
        .evictSession(actor.id, { turnId, leaseEpoch: params.leaseEpoch })
        .catch(() => {});
    }
  }

  const healthSettlement = await settleHealth(input, outcome);
  const decision = resolveRetryDecision(
    input, outcome, healthSettlement, sessionIdExplicitlyCleared, capturedSessionId,
  );
  const delivery = planDelivery(input, outcome, decision);
  const records = prepareTurnRecords(input, outcome, decision, delivery);
  if (records.traceAttachment) await records.traceAttachment;

  const { commit, state, dbPath, nextBatchSeq, atomicQuarantine } =
    commitTurnBoundary(input, outcome, decision, delivery, records);
  const commitRes = await commit;
  const { compactedInTurn, compactConflictAborted, persistedSessionId } = state;
  const {
    turnRetryAfterMs, reason, hadTurnProgress, observedProgressSteps, disposition,
  } = decision;
  const {
    loginHold, isLiveHeld, isLiveTerminal, retryExhausted, retryCircuitBreakerTripped, turnRetryMeta,
    billingHold,
  } = disposition;
  const { usage, pendingSteer } = records;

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
          .closeWorker(actor.id, {
            reason: commitRes.reason === 'actor_killed' ? 'actor_cancelled' : 'actor_closed',
          })
          .catch(() => {});
      } else if (
        commitRes.actorStateConflict &&
        (!commitRes.freshActorStatus ||
          commitRes.freshActorStatus === 'killed' ||
          commitRes.freshActorStatus === 'closed')
      ) {
        await params.workerLifecycle
          .closeWorker(actor.id, {
            reason: commitRes.freshActorStatus === 'killed' ? 'actor_cancelled' : 'actor_closed',
          })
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
      outcome: fb.ledgerPersisted && (effectiveInterrupted || compactConflictAborted)
        ? 'interrupted'
        : 'failed',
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
        outcome: fb.ledgerPersisted && (effectiveInterrupted || compactConflictAborted)
          ? 'interrupted'
          : 'failed',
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
          : effectiveTimedOut || isOutputTruncated || execOutcome.exitCode !== 0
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
        ...(isOutputTruncated ? { failureKind: OUTPUT_TRUNCATED_REASON } : {}),
        errorCode: isOutputTruncated
          ? OUTPUT_TRUNCATED_REASON
          : (accountFatal?.errorCode ?? slotAuthExpired?.errorCode),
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
  const failureDetail = status === 'failed' && (execOutcome.exitCode !== 0 || isOutputTruncated)
    ? formatRetryAlertDetail(
        isOutputTruncated ? OUTPUT_TRUNCATED_DETAIL : (execOutcome.stderr?.trim() || execOutcome.diagText),
        reason,
        320,
      )
    : undefined;
  return makeResult(status, {
    ...(disposition.apiHold ? { apiConfigHeld: true } : {}),
    ...(apiRejection && retryExhausted
      ? { retryAttempt: currentAttempt, retryMaxAttempts: retryPolicy.maxAttempts, retryExhausted }
      : {}),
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
    stepsCompleted: effectiveStepsCompleted,
    ...(isOutputTruncated ? {} : { finalReplyText: replyText }),
    ...(persistedSessionId ? { externalSessionId: persistedSessionId } : {}),
    ...(usage ? { usage } : {}),
    ...(spilledTraceIds.length > 0 ? { spilledTraceIds } : {}),
    ...(execOutcome.streamEventsCount > 0 ? { streamEventsCount: execOutcome.streamEventsCount } : {}),
  });
}
