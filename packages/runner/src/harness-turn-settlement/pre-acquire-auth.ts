// Immediate turn settlement when pre-acquire detects every configured runtime slot requires login.

import type { BoundaryMessageInput, BoundaryRequest } from '../../../kernel/src/index.ts';
import { RELEASE_CANARY_ACTOR_ID } from '../../../platform/src/index.ts';
import type { BoundaryClient } from '../boundary-client.ts';
import type {
  ActorContextSnapshot,
  ActorRecord,
  InboxRecord,
  ReadOnlyLocalStore,
} from '../store-ro.ts';
import {
  NON_RETRYABLE_ACTOR_STATUSES,
  type TurnRetryPolicy,
  type TurnRetryRecord,
} from '../turn-retry-policy.ts';
import {
  commitBoundaryWithConflictRecovery,
  computeTurnRetryAndDrainDisposition,
  TERMINAL_ACTOR_STATUSES,
  type TurnRetryAndDrainDisposition,
} from '../turn-settlement-core.ts';

export type PreAcquireAllAuthRequiredResult =
  | {
      readonly outcome: 'committed';
      readonly nextBatchSeq: number;
      readonly compactConflictAborted: boolean;
      readonly drainedSeqs: number[];
      readonly reason: string;
      readonly disposition: TurnRetryAndDrainDisposition;
    }
  | { readonly outcome: 'interrupted'; readonly reason: string }
  | { readonly outcome: 'failed'; readonly reason: string; readonly error: unknown };

/** Settle and escalate immediately when every configured account requires login. */
export async function settlePreAcquireAllAuthRequiredTurn(opts: {
  actor: ActorRecord;
  peekedInbox: readonly InboxRecord[];
  store: ReadOnlyLocalStore;
  client: BoundaryClient;
  sessionId: string;
  turnId: string;
  leaseEpoch?: number;
  committedSeq: number;
  actorSyncSeq: number;
  preTurnSnapshot?: ActorContextSnapshot;
  compactBoundary: string;
  isDelegate: boolean;
  isHandshake: boolean;
  rawCli: string;
  engine: string;
  turnIssueId: string | null;
  retryPolicy: TurnRetryPolicy;
  priorRetry?: TurnRetryRecord | null;
  currentAttempt: number;
  seqPriorAttempts?: Readonly<Record<string, number>>;
  nowMs?: number;
}): Promise<PreAcquireAllAuthRequiredResult> {
  const {
    actor, peekedInbox, store, client, sessionId, turnId, leaseEpoch,
    committedSeq, actorSyncSeq, preTurnSnapshot, compactBoundary,
    isDelegate, isHandshake, rawCli, engine, turnIssueId,
    retryPolicy, priorRetry, currentAttempt, seqPriorAttempts,
    nowMs,
  } = opts;
  const reason = isDelegate ? `delegate_auth_required:${rawCli}` : `${rawCli}_cli_auth_required`;
  const alertDetail = `All configured runtime slots for '${rawCli}' are quarantined as auth_required; please re-authenticate '${rawCli}' and retry.`;
  const pendingDrainSeqs = peekedInbox.map((i) => i.seq);

  const disposition = computeTurnRetryAndDrainDisposition({
    store,
    actor,
    peekedInbox,
    pendingDrainSeqs,
    retryPolicy,
    priorRetry: priorRetry ?? null,
    currentAttempt,
    seqPriorAttempts,
    recoverySource: 'harness_turn',
    isHandshake,
    isQuotaOrRateLimit: false,
    isSlotAuthExpired: true,
    loginRequiredCli: rawCli,
    hasAuthFailoverSlot: false,
    effectiveInterrupted: false,
    effectiveTimedOut: false,
    exitCode: 1,
    turnSucceeded: false,
    reason,
    detail: reason,
    alertDetail,
    hadProgress: false,
    observedProgressSteps: 0,
    ...(nowMs !== undefined ? { nowMs } : {}),
  });

  const nextBatchSeq = committedSeq + 1;
  const stepMessages: BoundaryMessageInput[] = [
    {
      id: `msg:${sessionId}:auth_required:t${turnId}:e${leaseEpoch ?? 0}`,
      role: 'assistant',
      kind: isDelegate ? 'delegate' : 'error',
      summary: alertDetail.slice(0, 4096),
      tokenCount: 0,
      costCents: 0,
      meta: {
        turnId,
        ...(turnIssueId ? { issueId: turnIssueId } : {}),
        failed: true,
        errorCode: 'auth_error',
        reason,
        engine,
        rawCli,
        ...(disposition.turnRetryMeta ? { turnRetry: disposition.turnRetryMeta } : {}),
      },
    },
  ];
  const atomicQuarantineBackoffMs =
    actor.id !== RELEASE_CANARY_ACTOR_ID &&
    !disposition.retryExhausted &&
    !disposition.isLiveHeld &&
    !disposition.isLiveTerminal &&
    typeof disposition.retryAfterMs === 'number' &&
    Number.isFinite(disposition.retryAfterMs) &&
    disposition.retryAfterMs > 0
      ? Math.floor(disposition.retryAfterMs)
      : undefined;
  const commitPayload: BoundaryRequest = {
    actorId: actor.id,
    turnId,
    ...(leaseEpoch !== undefined ? { leaseEpoch } : {}),
    idempotencyKey: `batch:${sessionId}:${nextBatchSeq}`,
    expectedSyncSeq: actorSyncSeq,
    ...(preTurnSnapshot?.contextGeneration !== undefined
      ? { expectedContextGeneration: preTurnSnapshot.contextGeneration }
      : {}),
    actorStatus: 'idle',
    turnAttemptSettlement: disposition.turnAttemptSettlement,
    messages: stepMessages,
    drainInboxSeqs: disposition.effectiveDrainInboxSeqs,
    outboundInbox: disposition.loginHold ? [disposition.loginHold.alert] : disposition.retryExhaustedAlert ? [disposition.retryExhaustedAlert] : undefined,
    ...(disposition.loginHold ? { quarantine: disposition.loginHold.quarantine } : {}),
    ...(atomicQuarantineBackoffMs !== undefined
      ? {
          quarantine: {
            reason,
            fatal: false,
            backoffMs: atomicQuarantineBackoffMs,
            countTowardsGlobalCb: false,
          },
        }
      : {}),
  };

  const commitRes = await commitBoundaryWithConflictRecovery({
    client,
    store,
    actorId: actor.id,
    payload: commitPayload,
    abortOnActorStatuses: disposition.retryExhausted ? NON_RETRYABLE_ACTOR_STATUSES : TERMINAL_ACTOR_STATUSES,
    compactContext: {
      preBoundaryCompactId: compactBoundary,
      observedCompactId: compactBoundary,
      preContextGeneration: preTurnSnapshot?.contextGeneration,
      alreadySelfCompacted: false,
      turnId,
      leaseEpoch,
      detectBoundaryDrift: true,
      allowSelfCompactReverify: true,
    },
  });

  if (commitRes.outcome === 'interrupted') {
    return { outcome: 'interrupted', reason: commitRes.reason };
  }
  if (commitRes.outcome === 'repeated_context_conflict') {
    return { outcome: 'interrupted', reason: 'context_compacted_conflict' };
  }
  if (commitRes.outcome === 'failed') {
    return { outcome: 'failed', reason, error: commitRes.error };
  }

  const drainedSeqs = commitRes.compactConflictAborted ? [] : (disposition.effectiveDrainInboxSeqs ?? []);
  return {
    outcome: 'committed',
    nextBatchSeq,
    compactConflictAborted: commitRes.compactConflictAborted,
    drainedSeqs,
    reason,
    disposition,
  };
}
