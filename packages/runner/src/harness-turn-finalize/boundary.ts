import { RELEASE_CANARY_ACTOR_ID } from '../../../platform/src/index.ts';
import { isProviderCircuitBreakerReason } from '../../../kernel/src/scheduler/engine-health/fault-domains.ts';
import { isShutdownInterruption } from '../../../kernel/src/scheduler/turn-attempts/types.ts';
import type { BoundaryQuarantineInput, BoundaryRequest } from '../../../kernel/src/client.ts';
import { isImmediateCtxPostEndInboxRecord, NON_RETRYABLE_ACTOR_STATUSES } from '../turn-retry-policy.ts';
import { commitBoundaryWithConflictRecovery, TERMINAL_ACTOR_STATUSES } from '../turn-settlement-core.ts';
import type { FinalizeHarnessTurnInput, TurnClassification } from './classification.ts';
import type { RetryDecision } from './disposition.ts';
import type { TurnDelivery, WorkerCompactHandoffEvaluation } from './delivery.ts';
import type { TurnRecords } from './persistence.ts';

// Keep usageOwnerSessionId and billing watermarks for accounting, without
// making an interrupted or compacted session eligible for resume.
function clearSessionContinuity(meta: Record<string, unknown>): void {
  delete meta.agySessionId;
  delete meta.externalSessionId;
  delete meta.conversationId;
  delete meta.sessionCompactBoundary;
  delete meta.sessionCompactSeq;
  delete meta.worldSnapshot;
  delete meta.preemptedUnaddressedSeqs;
  delete meta.preemptedHasOwnerInput;
}

export function commitTurnBoundary(
  input: FinalizeHarnessTurnInput,
  outcome: TurnClassification,
  decision: RetryDecision,
  delivery: TurnDelivery,
  records: TurnRecords,
) {
  const {
    params, isHandshake, compactBoundary, reservationId, turnStartedAt, committedSeq, onCommitted,
  } = input;
  const { actor, store, client, sessionId, turnId } = params;
  const {
    toolCallDuringHandshake, isRootActorId, endedByCtxPost, effectiveInterrupted,
    isFailoverAtCapacity, isQuotaOrRateLimit, postTurnSnapshot, postTurnCompactId,
    selfCompactedInTurn, compactedInTurn,
  } = outcome;
  const {
    outboundInbox, turnRetryAfterMs, isSlotAuthFailover, reason, isInboxInterruptPreempt,
    hadTurnProgress, observedProgressSteps, disposition, persistedSessionId,
  } = decision;
  const { loginHold, isLiveHeld, isLiveTerminal, retryExhausted, billingHold } = disposition;
  const {
    zeroDeliveryOutbounds, sentToParent, delegateParentFallbackOutbound, evaluateWorkerCompactHandoff,
  } = delivery;
  const {
    baseAccountingId, allSpendItems, totalTurnCostCents, primaryWatermark, orderedWatermarks,
    allWatermarkMessages, stepMessages, stepViewEntries, traces, actorSyncSeq,
  } = records;

  let workerCompactAutoContinueOutbound = delivery.workerCompactAutoContinueOutbound;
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
    readReplyGuard: delivery.readReplyGuard,
    outboundInbox: !toolCallDuringHandshake && outboundInbox.length > 0 ? outboundInbox : undefined,
    quarantine: disposition.apiHold ?? billingHold?.quarantine ?? loginHold?.quarantine ?? atomicQuarantine,
  };

  const fallbackIdempotencyKey =
    allSpendItems.length === 1
      ? `acct-fallback:${allSpendItems[0]!.accountingId}`
      : `acct-fallback:${baseAccountingId}:n${allSpendItems.length}`;
  const dbPath =
    ('dbPath' in params && typeof params.dbPath === 'string' && params.dbPath.trim()
      ? params.dbPath
      : undefined) ??
    (typeof store?.dbPath === 'string' && store.dbPath.trim() ? store.dbPath : undefined);
  // The conflict callback can invalidate the session while the commit is in flight.
  const state = { compactedInTurn, persistedSessionId, compactConflictAborted: false };

  const commit = commitBoundaryWithConflictRecovery({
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
      state.persistedSessionId = null;
      if (commitPayload.readReplyGuard) {
        if (delivery.readReplyTo) commitPayload.outboundInbox = undefined;
        delete commitPayload.readReplyGuard;
        for (const { meta } of stepMessages) {
          if (!meta) continue;
          delete meta.pendingReadReply;
          if (meta.readReplyTo) delete meta.rootPlainTextFallback;
          delete meta.readReplyTo;
        }
      }
      state.compactedInTurn = selfCompacted;
      state.compactConflictAborted = !selfCompacted;
      if (params.workerLifecycle) {
        await params.workerLifecycle
          .evictSession(actor.id, { turnId, leaseEpoch: params.leaseEpoch })
          .catch(() => {});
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
          m.meta.compactBoundaryId = latestCompactId;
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
          m.meta.compactBoundaryId = latestCompactId;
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
      ledgerTarget: {
        dbPath, socketPath: client.socketPath, env: params.env,
        ...(input.dbEpoch ? { dbEpoch: input.dbEpoch } : {}),
      },
      onCommitted: () => onCommitted(nextBatchSeq),
      onRetainReservation: input.onRetainReservationForUnconfirmedSpend,
    },
  });

  return { commit, state, dbPath, nextBatchSeq, atomicQuarantine };
}
