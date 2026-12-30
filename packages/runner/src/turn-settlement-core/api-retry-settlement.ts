// Thin API retry failure settlement wrapper built on the shared settlement primitives.

import type {
  BoundaryMessageInput,
  BoundaryQuarantineInput,
  BoundaryRequest,
} from '../../../kernel/src/index.ts';
import { RELEASE_CANARY_ACTOR_ID } from '../../../platform/src/index.ts';
import type { BoundaryClient } from '../boundary-client.ts';
import type { ActorRecord, InboxRecord, ReadOnlyLocalStore } from '../store-ro.ts';
import {
  isHardStopFatalReason,
  isIntentionalPreemptionInterruptReason,
  isUserStopInterruptReason,
  NON_RETRYABLE_ACTOR_STATUSES,
  type TurnRetryPolicy,
  type TurnRetryRecord,
} from '../turn-retry-policy.ts';
import type { PromptTruncationInfo, TurnErrorCode, TurnTimingBreakdown } from '../turn-telemetry.ts';
import type { TurnTrace } from '../turn-trace.ts';
import { commitBoundaryWithConflictRecovery } from './boundary-commit.ts';
import { computeTurnRetryAndDrainDisposition } from './retry-disposition.ts';

export type BuildApiStopHistory = (seqs: readonly number[]) => Required<Pick<BoundaryRequest,
  'messages' | 'viewEntries' | 'expectedContextGeneration' | 'expectedViewWatermark'>>;

/** Thin API retry failure settlement wrapper built on the shared settlement primitives. */
export async function settleApiTurnRetryFailure(params: {
  trace?: TurnTrace;
  actor: ActorRecord; peekedInbox: readonly InboxRecord[]; pendingDrainSeqs: readonly number[];
  store: ReadOnlyLocalStore; client: BoundaryClient; sessionId: string; turnId: string;
  leaseEpoch?: number; committedSeq: number; actorSyncSeq: number; currentAttempt: number;
  seqPriorAttempts?: Readonly<Record<string, number>>; retryPolicy: TurnRetryPolicy;
  priorRetry?: TurnRetryRecord | null; hadProgress?: boolean; detail?: string | null;
  accountFatal?: unknown; isAbort: boolean; reason: string; isQuotaOrRateLimit: boolean;
  issueId?: string | null; errorCode?: TurnErrorCode; timing?: TurnTimingBreakdown;
  promptTruncation?: PromptTruncationInfo;
  ownerReplyState?: { answered: number[]; pending: number[] };
  billingCli?: string;
  buildStopHistory?: BuildApiStopHistory;
}): Promise<{
  committed: boolean; committedSeq: number; drainedSeqs: number[]; retryAfterMs?: number;
  quarantinedAtCommit?: boolean; quarantinedBackoffMs?: number;
  retryAttempt?: number; retryMaxAttempts?: number; retryExhausted?: boolean; retryCircuitBreakerTripped?: boolean;
}> {
  if (
    params.pendingDrainSeqs.length === 0 ||
    params.accountFatal ||
    isHardStopFatalReason(params.reason) ||
    (!params.isAbort && /^(?:model_404|model_access_denied|auth_error|client_400_non_retryable):/i.test(params.reason.trim()))
  ) {
    return { committed: true, committedSeq: params.committedSeq, drainedSeqs: [] };
  }

  const disposition = computeTurnRetryAndDrainDisposition({
    store: params.store, actor: params.actor, peekedInbox: params.peekedInbox,
    pendingDrainSeqs: params.pendingDrainSeqs, retryPolicy: params.retryPolicy,
    priorRetry: params.priorRetry ?? null, currentAttempt: params.currentAttempt,
    seqPriorAttempts: params.seqPriorAttempts, recoverySource: 'runner_loop',
    accountFatal: params.accountFatal ?? null, isQuotaOrRateLimit: params.isQuotaOrRateLimit,
    effectiveInterrupted: params.isAbort, interruptReason: params.isAbort ? params.reason : undefined,
    effectiveTimedOut: false, exitCode: params.isAbort ? null : 1, turnSucceeded: false,
    reason: params.reason, detail: params.detail ?? params.reason, alertDetail: params.detail,
    errorCode: params.errorCode, hadProgress: Boolean(params.hadProgress),
    ...(params.billingCli ? { billingCli: params.billingCli } : {}),
  });
  const isUserStopDrain =
    params.isAbort &&
    isUserStopInterruptReason(params.reason) &&
    !disposition.preserveInbox &&
    Boolean(disposition.effectiveDrainInboxSeqs && disposition.effectiveDrainInboxSeqs.length > 0);
  if (!disposition.retryableFailure && !disposition.billingHold && !isUserStopDrain) {
    return { committed: true, committedSeq: params.committedSeq, drainedSeqs: [] };
  }

  const history = isUserStopDrain ? params.buildStopHistory?.(disposition.effectiveDrainInboxSeqs!) : undefined;
  const nextBatchSeq = params.committedSeq + 1;
  const isIntentionalPreempt = Boolean(
    params.isAbort && isIntentionalPreemptionInterruptReason(params.reason),
  );
  const atomicQuarantineBackoffMs =
    params.actor.id !== RELEASE_CANARY_ACTOR_ID &&
    !disposition.retryExhausted &&
    !disposition.isLiveHeld &&
    !disposition.isLiveTerminal &&
    !isIntentionalPreempt &&
    typeof disposition.retryAfterMs === 'number' &&
    Number.isFinite(disposition.retryAfterMs) &&
    disposition.retryAfterMs > 0
      ? Math.floor(disposition.retryAfterMs)
      : undefined;
  const atomicQuarantine: BoundaryQuarantineInput | undefined =
    atomicQuarantineBackoffMs !== undefined
      ? {
          reason: params.reason || (params.isAbort ? 'interrupted' : 'turn_retry_backoff'),
          fatal: false,
          backoffMs: atomicQuarantineBackoffMs,
          countTowardsGlobalCb: false,
        }
      : undefined;
  const outboundAlerts = [
    ...(disposition.billingHold ? [disposition.billingHold.alert] : []),
    ...disposition.retryExhaustedAlerts,
  ];
  const failure: BoundaryMessageInput = {
    id: isUserStopDrain
      ? `msg:${params.sessionId}:stop:${nextBatchSeq}`
      : `msg:${params.sessionId}:retry${params.currentAttempt}`,
    role: 'assistant',
    kind: params.isAbort ? 'turn_interrupted' : 'error',
    summary: params.reason.slice(0, 4096),
    tokenCount: 0,
    costCents: 0,
    meta: {
      turnId: params.turnId,
      ...(params.issueId ? { issueId: params.issueId } : {}),
      ...(isUserStopDrain ? {} : { failed: true }),
      aborted: params.isAbort,
      ...(params.errorCode ? { errorCode: params.errorCode } : {}),
      ...(params.timing ? { durationMs: params.timing.turnWallMs, timing: params.timing } : {}),
      ...(params.promptTruncation ? { promptTruncation: params.promptTruncation } : {}),
      ...(disposition.turnRetryMeta ? { turnRetry: disposition.turnRetryMeta } : {}),
      ...(params.ownerReplyState && disposition.willRetry ? { ownerReplyState: params.ownerReplyState } : {}),
    },
  };
  for (const outbound of outboundAlerts) params.trace?.observeOutbound(outbound);
  await params.trace?.attach(failure);
  const res = await commitBoundaryWithConflictRecovery({
    client: params.client,
    store: params.store,
    actorId: params.actor.id,
    abortOnActorStatuses: NON_RETRYABLE_ACTOR_STATUSES,
    payload: {
      actorId: params.actor.id,
      turnId: params.turnId,
      ...(params.leaseEpoch !== undefined ? { leaseEpoch: params.leaseEpoch } : {}),
      idempotencyKey: `batch:${params.sessionId}:${nextBatchSeq}`,
      expectedSyncSeq: params.actorSyncSeq,
      actorStatus: 'idle',
      turnAttemptSettlement: disposition.turnAttemptSettlement,
      ...history,
      messages: [...(history?.messages ?? []), failure],
      drainInboxSeqs: disposition.effectiveDrainInboxSeqs,
      outboundInbox: outboundAlerts.length > 0 ? outboundAlerts : undefined,
      ...(disposition.billingHold
        ? { quarantine: disposition.billingHold.quarantine }
        : atomicQuarantine
          ? { quarantine: atomicQuarantine }
          : {}),
    },
  });

  if (res.outcome === 'interrupted') {
    return { committed: true, committedSeq: params.committedSeq, drainedSeqs: [] };
  }
  const committed = res.outcome === 'committed';
  const drainedSeqs =
    committed && !res.compactConflictAborted && disposition.effectiveDrainInboxSeqs && disposition.effectiveDrainInboxSeqs.length > 0
      ? disposition.effectiveDrainInboxSeqs
      : [];
  return {
    committed,
    committedSeq: committed ? nextBatchSeq : params.committedSeq,
    drainedSeqs,
    ...(disposition.retryAfterMs !== undefined ? { retryAfterMs: disposition.retryAfterMs } : {}),
    ...(committed && atomicQuarantine
      ? { quarantinedAtCommit: true, quarantinedBackoffMs: atomicQuarantine.backoffMs }
      : {}),
    ...(disposition.retryableFailure
      ? {
          retryAttempt: params.currentAttempt,
          retryMaxAttempts: params.retryPolicy.maxAttempts,
          retryExhausted: disposition.retryExhausted,
          ...(disposition.retryCircuitBreakerTripped ? { retryCircuitBreakerTripped: true } : {}),
        }
      : {}),
  };
}
