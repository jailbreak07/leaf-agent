import type { TurnTrace } from './turn-trace.ts';
// Unified turn settlement state machine SSOT:
// Converges API runner-loop, API retry settlement, and Harness native/delegate finalization
// onto 3 cohesive, invariant-enforcing primitives:
//   1. `commitBoundaryWithConflictRecovery` — atomic boundary.commit + all 3 BoundaryStale
//      conflict classes (actor_state_changed, context_generation_changed, view_watermark_changed)
//      + repeated context conflict non-consuming 'released' parity + automatic spend fallback.
//   2. `flushSpendReconciliationFallback` — unified spendReconciliationOnly fallback (25ms retry,
//      LKG `messages: []` rollback resilience, durable unconfirmed-spend ledger persistence,
//      reservation retention when unconfirmed or ledger write fails).
//   3. `computeTurnRetryAndDrainDisposition` (+ thin `settleApiTurnRetryFailure`) — unified
//      retryability, per-seq circuit-breaker partition, mixed-batch partial drain, retry-exhausted
//      escalation alert, and turnAttemptSettlement calculation.

import { RELEASE_CANARY_ACTOR_ID } from '../../platform/src/turn-target.ts';
import type {
  BoundaryMessageInput, BoundaryQuarantineInput, BoundaryRequest, BoundarySpendAccountingItem,
  InboxPostInput, TurnAttemptSettlementInput,
} from '../../kernel/src/index.ts';
import {
  BoundaryStale, getBoundaryCommitInterruptedReason, groupOwnerThreads,
  type BoundaryClient, type BoundaryCommitReply,
} from './boundary-client.ts';
import { findLatestCompactId } from './runtime-settings.ts';
import { isBillingFailure } from '../../harness/src/contracts/failure.ts';
import type { TurnFailureSettlementTracker } from './harness-turn-types.ts';
import type { ActorRecord, InboxRecord, ReadOnlyLocalStore } from './store-ro.ts';
import {
  buildRetryExhaustedAlert, isHardStopFatalReason, isRetryExhaustedAlertBatch,
  isIntentionalPreemptionInterruptReason, isRetryableNon429Failure, isUserStopInterruptReason, NON_RETRYABLE_ACTOR_STATUSES, partitionSeqsByRetryDecision,
  isTerminalCliFailureReason, resolveEscalationTargetActorId,
  type PerSeqRetryPartition, type TurnRetryPolicy, type TurnRetryRecord,
} from './turn-retry-policy.ts';
import type { PromptTruncationInfo, TurnErrorCode, TurnTimingBreakdown } from './turn-telemetry.ts';
import {
  buildUsageWatermarkMessages, commitSpendReconciliationWithLkgFallback,
  recordUnconfirmedSpendLedger,
  type UnconfirmedSpendLedgerTarget, type UnconfirmedSpendSessionWatermark,
} from './unconfirmed-spend-ledger.ts';

export { buildUsageWatermarkMessages, commitSpendReconciliationWithLkgFallback };

export const TERMINAL_ACTOR_STATUSES: ReadonlySet<string> = new Set(['killed', 'closed', 'exited']);

export function hasAccountableUsage(item: BoundarySpendAccountingItem) {
  // Zero-priced API responses still carry token and cache usage.
  return item.costCents > 0 || item.apiUsage !== undefined;
}

export function formatSpendSummaryTag(
  totalCostCents: number,
  spendItems: readonly BoundarySpendAccountingItem[],
): string {
  return spendItems.length > 0 ? `${totalCostCents}c:${spendItems.map((i) => i.accountingId).join(',')}` : '0c';
}

export function markUnconfirmedFailureSettlement(
  tracker: TurnFailureSettlementTracker | undefined,
  opts: { readonly error?: unknown; readonly reason?: string; readonly fallbackReason?: string; readonly outcome: 'failed' | 'interrupted' },
): void {
  if (!tracker) return;
  const errMsg = opts.error instanceof Error ? opts.error.message : opts.error !== undefined ? String(opts.error) : '';
  tracker.unconfirmed = true;
  tracker.outcome = opts.outcome;
  tracker.reason = (opts.reason ?? opts.fallbackReason ?? (errMsg || 'boundary_commit_failed')).slice(0, 240);
}

/**
 * Authoritatively verifies that EVERY compact message committed after `preBoundaryCompactId`
 * up to `targetCompactId` carries this exact lease's `(turnId, leaseEpoch)` receipt, and that
 * the compact count matches any observed context-generation delta.
 */
export function verifyAllCompactsSincePreBoundaryAreSelf(opts: {
  readonly store: ReadOnlyLocalStore;
  readonly actorId: string;
  readonly preBoundaryCompactId: string;
  readonly preContextGeneration?: number;
  readonly targetCompactId: string;
  readonly observedGeneration?: number;
  readonly turnId: string;
  readonly leaseEpoch: number | undefined;
}): boolean {
  const { store, actorId, preBoundaryCompactId, preContextGeneration, targetCompactId, observedGeneration, turnId, leaseEpoch } = opts;
  if (!targetCompactId || targetCompactId === 'genesis' || leaseEpoch === undefined) return false;
  const msgs = store.messages.listByActor(actorId);
  const compacts: Array<{ id: string; turnId: string | null; meta?: Record<string, unknown> }> = [];
  let foundTarget = false;
  let foundPreBoundary = preBoundaryCompactId === 'genesis';
  for (let i = msgs.length - 1; i >= 0; i -= 1) {
    const msg = msgs[i];
    if (!msg || msg.kind !== 'compact') continue;
    if (preBoundaryCompactId !== 'genesis' && msg.id === preBoundaryCompactId) {
      foundPreBoundary = true;
      break;
    }
    compacts.push(msg);
    if (msg.id === targetCompactId) foundTarget = true;
  }
  if (!foundTarget || !foundPreBoundary || compacts.length === 0) return false;
  if (
    observedGeneration !== undefined &&
    preContextGeneration !== undefined &&
    observedGeneration > preContextGeneration &&
    compacts.length !== observedGeneration - preContextGeneration
  ) {
    return false;
  }
  return compacts.every(
    (c) => c.turnId === turnId && c.meta?.compactTurnId === turnId && Number(c.meta?.compactLeaseEpoch) === leaseEpoch,
  );
}

// ---------------------------------------------------------------------------
// Primitive 1: flushSpendReconciliationFallback
// ---------------------------------------------------------------------------

export interface SpendReconciliationFallbackOptions {
  readonly client: Pick<BoundaryClient, 'commitBoundary' | 'isConnected'> & { readonly socketPath?: string };
  readonly source: 'api' | 'harness';
  readonly actorId: string;
  readonly sessionId: string;
  readonly turnId: string;
  readonly leaseEpoch?: number;
  readonly reservationId: string;
  readonly idempotencyKey: string;
  readonly totalCostCents: number;
  readonly spendItems: readonly BoundarySpendAccountingItem[];
  readonly watermarkMessages?: readonly BoundaryMessageInput[];
  readonly sessionWatermarks?: readonly UnconfirmedSpendSessionWatermark[];
  readonly primaryWatermark?: UnconfirmedSpendSessionWatermark | null;
  readonly ledgerTarget: UnconfirmedSpendLedgerTarget;
  /** Workspace generation frozen when this turn started. */
  readonly dbEpoch?: string;
  readonly primaryError?: unknown;
  readonly retryDelayMs?: number;
  readonly onCommitted?: (reply: BoundaryCommitReply) => void;
  readonly onRetainReservation?: () => void;
}

export interface SpendReconciliationFallbackResult {
  readonly confirmed: boolean;
  readonly reply: BoundaryCommitReply | null;
  readonly ledgerPersisted: boolean;
  readonly retainReservation: boolean;
  readonly interruptedReason: string | null;
  readonly error: unknown;
  readonly spendSummaryTag: string;
  readonly failureReasonTag: string | null;
}

function withDbEpochMarker(idempotencyKey: string, dbEpoch?: string): string {
  const key = idempotencyKey.trim();
  const epoch = dbEpoch?.trim();
  if (!epoch) return key;
  const marker = ':epoch:';
  const markerAt = key.indexOf(marker);
  return markerAt >= 0
    ? `${key.slice(0, markerAt)}${marker}${epoch}`
    : `${key}${marker}${epoch}`;
}

/** Read the workspace epoch once from the already-open turn store. */
export function readWorkspaceDbEpoch(db: {
  prepare: (sql: string) => { get: () => unknown };
}): string | undefined {
  try {
    const row = db.prepare("SELECT val FROM kernel_meta WHERE key = 'db_epoch' LIMIT 1").get() as
      | { val?: unknown }
      | undefined;
    const epoch = typeof row?.val === 'string' ? row.val.trim() : '';
    return epoch || undefined;
  } catch {
    return undefined;
  }
}

/**
 * Zero-lost-spend fallback: commits `spendReconciliationOnly: true` (1x 25ms retry + LKG
 * `messages: []` watermark-stripping compatibility), persists durable unconfirmed-spend ledger
 * on failure, and retains `reservationId` whenever spend is unconfirmed or ledger write fails.
 */
export async function flushSpendReconciliationFallback(
  opts: SpendReconciliationFallbackOptions,
): Promise<SpendReconciliationFallbackResult> {
  const { client, actorId, turnId, totalCostCents, spendItems, retryDelayMs = 25 } = opts;
  const dbEpoch = opts.dbEpoch?.trim() || opts.ledgerTarget.dbEpoch?.trim() || undefined;
  const spendSummaryTag = formatSpendSummaryTag(totalCostCents, spendItems);
  if (spendItems.length === 0 || (totalCostCents <= 0 && !spendItems.some(hasAccountableUsage))) {
    return { confirmed: true, reply: null, ledgerPersisted: true, retainReservation: false, interruptedReason: null, error: null, spendSummaryTag: '0c', failureReasonTag: null };
  }

  const basePayload: BoundaryRequest = {
    actorId,
    turnId,
    ...(opts.leaseEpoch !== undefined ? { leaseEpoch: opts.leaseEpoch } : {}),
    idempotencyKey: withDbEpochMarker(opts.idempotencyKey, dbEpoch),
    spendReconciliationOnly: true,
    reservationId: opts.reservationId,
    actualCostCents: totalCostCents,
    spendItems: [...spendItems],
  };

  let fbErr: unknown = null;
  let stripWatermarks = false;
  for (let fbAttempt = 0; fbAttempt < 2; fbAttempt += 1) {
    try {
      const reply = await commitSpendReconciliationWithLkgFallback({
        client,
        payload: basePayload,
        watermarkMessages: stripWatermarks ? undefined : opts.watermarkMessages,
        forceEmptyMessages: stripWatermarks,
        onWatermarkStripped: () => { stripWatermarks = true; },
      });
      opts.onCommitted?.(reply);
      return { confirmed: true, reply, ledgerPersisted: true, retainReservation: false, interruptedReason: null, error: null, spendSummaryTag, failureReasonTag: null };
    } catch (err) {
      fbErr = err;
      if (getBoundaryCommitInterruptedReason(err)) break;
      if (fbAttempt === 0 && client.isConnected()) {
        await new Promise((r) => setTimeout(r, retryDelayMs));
      }
    }
  }

  const fbInt = getBoundaryCommitInterruptedReason(fbErr);
  const resolvedPrimaryWatermark =
    opts.primaryWatermark ?? (opts.sessionWatermarks?.length === 1 ? opts.sessionWatermarks[0]! : null);
  const ledgerTarget = dbEpoch
    ? { ...opts.ledgerTarget, dbEpoch }
    : opts.ledgerTarget;
  const ledgerRes = recordUnconfirmedSpendLedger(ledgerTarget, {
    source: opts.source,
    actorId,
    sessionId: opts.sessionId,
    turnId,
    ...(opts.leaseEpoch !== undefined ? { leaseEpoch: opts.leaseEpoch } : {}),
    ...(dbEpoch ? { dbEpoch } : {}),
    reservationId: opts.reservationId,
    totalCostCents,
    spendItems: [...spendItems],
    ...(resolvedPrimaryWatermark
      ? { usageOwnerSessionId: resolvedPrimaryWatermark.sessionId, sessionCumulativeUsage: resolvedPrimaryWatermark.usage }
      : {}),
    ...(opts.sessionWatermarks && opts.sessionWatermarks.length > 0 ? { sessionWatermarks: [...opts.sessionWatermarks] } : {}),
    error: fbErr instanceof Error ? fbErr.message : String(fbErr),
  });
  if (!ledgerRes.persisted) {
    console.error(
      `[leaf-runner] unconfirmed_spend_ledger_write_failed actor=${actorId} turn=${turnId} costCents=${totalCostCents} path=${ledgerRes.filePath} err=${ledgerRes.error ?? 'unknown'}`,
    );
  }
  const retainReservation = true;
  opts.onRetainReservation?.();
  const failureReasonTag = (
    !ledgerRes.persisted
      ? `spend_accounting_ledger_write_failed:${spendSummaryTag}`
      : (fbInt ?? `spend_accounting_unconfirmed:${spendSummaryTag}`)
  ).slice(0, 240);

  return {
    confirmed: false,
    reply: null,
    ledgerPersisted: ledgerRes.persisted,
    retainReservation,
    interruptedReason: fbInt,
    error: fbErr ?? opts.primaryError,
    spendSummaryTag,
    failureReasonTag,
  };
}

// ---------------------------------------------------------------------------
// Primitive 2: commitBoundaryWithConflictRecovery
// ---------------------------------------------------------------------------

export interface ContextGenerationConflictDisposition {
  readonly mode: 'accounting_only' | 'preserve_messages';
  readonly continueInLoop: boolean;
  readonly hadProgress?: boolean;
  readonly stepsCompleted?: number;
}

export interface ActorVersionConflictAdjustment {
  readonly expectedContextGeneration?: number;
  readonly clearViewEntries?: boolean;
}

export interface CommitBoundaryCompactContext {
  readonly preBoundaryCompactId: string;
  readonly observedCompactId: string;
  readonly preContextGeneration?: number;
  readonly alreadySelfCompacted: boolean;
  readonly turnId: string;
  readonly leaseEpoch?: number;
  readonly detectBoundaryDrift?: boolean;
  readonly allowSelfCompactReverify?: boolean;
}

export interface CommitBoundaryWithConflictRecoveryOptions {
  readonly client: Pick<BoundaryClient, 'commitBoundary' | 'isConnected'> & { readonly socketPath?: string };
  readonly store: ReadOnlyLocalStore;
  readonly actorId: string;
  readonly payload: BoundaryRequest;
  readonly abortOnActorStatuses?: ReadonlySet<string>;
  /** Opt in to recording a worker's final log under its still-active lease after termination. */
  readonly buildTerminalAudit?: () => { stepsCompleted: number; messages: BoundaryMessageInput[] } | null;
  readonly compactContext?: CommitBoundaryCompactContext;
  readonly onContextGenerationConflict?: (ctx: {
    readonly error: BoundaryStale;
    readonly latestCompactId: string;
    readonly selfCompacted: boolean;
  }) => Promise<ContextGenerationConflictDisposition> | ContextGenerationConflictDisposition;
  readonly onActorVersionConflict?: (ctx: {
    readonly error: BoundaryStale;
  }) => Promise<ActorVersionConflictAdjustment | void> | ActorVersionConflictAdjustment | void;
  readonly spendFallback?: Omit<SpendReconciliationFallbackOptions, 'client' | 'primaryError'>;
}

export type CommitBoundaryRecoveryResult =
  | {
      readonly outcome: 'committed';
      readonly reply: BoundaryCommitReply;
      readonly latestSyncSeq: number;
      readonly retried: boolean;
      readonly compactConflictAborted: boolean;
      readonly staleCompactRehydrateContinue: boolean;
      readonly selfCompactedOnRetry: boolean;
      readonly latestCompactId?: string;
      readonly viewWatermarkRebased: boolean;
      readonly rebasedNextViewPos?: number;
    }
  | {
      readonly outcome: 'interrupted';
      readonly reason: string;
      readonly actorStateConflict: boolean;
      readonly auditCommitted?: boolean;
      readonly freshActorStatus?: string | null;
      readonly error: unknown;
      readonly spendFallback?: SpendReconciliationFallbackResult;
    }
  | {
      readonly outcome: 'repeated_context_conflict';
      readonly reason: 'context_compacted_conflict';
      readonly error: BoundaryStale;
      readonly spendFallback?: SpendReconciliationFallbackResult;
    }
  | {
      readonly outcome: 'failed';
      readonly error: unknown;
      readonly spendFallback?: SpendReconciliationFallbackResult;
    };

/**
 * Executes `client.commitBoundary` with unified conflict-class recovery across all 3 `BoundaryStale`
 * classes (`actor_state_changed`, `context_generation_changed`, `view_watermark_changed`) plus
 * `actor_version_changed`, enforcing external-compact safety redlines (zero stale drain/outbound/
 * waits/viewEntries, `'released'` settlement, and 2x STALE non-consuming parity).
 */
export async function commitBoundaryWithConflictRecovery(
  opts: CommitBoundaryWithConflictRecoveryOptions,
): Promise<CommitBoundaryRecoveryResult> {
  const { client, store, actorId, payload, abortOnActorStatuses = TERMINAL_ACTOR_STATUSES, compactContext } = opts;
  const runSpendFallback = async (primaryError: unknown) =>
    opts.spendFallback ? await flushSpendReconciliationFallback({ ...opts.spendFallback, client, primaryError }) : undefined;

  const interrupted = async (error: unknown, reason: string, freshActorStatus?: string | null): Promise<CommitBoundaryRecoveryResult> => {
    const result = {
      outcome: 'interrupted' as const, reason, error, actorStateConflict: freshActorStatus !== undefined, freshActorStatus,
    };
    // actor.kill interrupts the runner but leaves it owning the turn until release.
    // Retry only the historical log and accounting, never status, delivery, views or
    // quarantine. This is a normal lease-fenced commit, even for zero-cost usage.
    const terminated = reason === 'actor_killed' || reason === 'actor_closed' || reason === 'actor_exited';
    const audit = terminated && payload.turnId && payload.leaseEpoch ? opts.buildTerminalAudit?.() : null;
    if (audit) {
      const { stepsCompleted, messages } = audit;
      try {
        await client.commitBoundary({
          actorId, turnId: payload.turnId, leaseEpoch: payload.leaseEpoch,
          idempotencyKey: payload.idempotencyKey ? `terminal:${payload.idempotencyKey}` : undefined,
          reservationId: payload.reservationId, actualCostCents: payload.actualCostCents, spendItems: payload.spendItems,
          messages, traces: payload.traces,
          turnAttemptSettlement: { status: 'released', hadProgress: stepsCompleted > 0, stepsCompleted, failureReason: reason },
        });
        return { ...result, auditCommitted: true };
      } catch (auditError) {
        // A lost lease cannot write history. Preserve the existing spend-only fallback.
        console.warn(`[leaf-runner] terminal audit failed actor=${actorId} turn=${payload.turnId}: ${String(auditError)}`);
      }
    }
    const fb = await runSpendFallback(error);
    return { ...result, ...(fb ? { spendFallback: fb } : {}) };
  };

  try {
    const reply = await client.commitBoundary(payload);
    return {
      outcome: 'committed', reply, latestSyncSeq: reply.seq, retried: false,
      compactConflictAborted: false, staleCompactRehydrateContinue: false,
      selfCompactedOnRetry: false, viewWatermarkRebased: false,
    };
  } catch (err) {
    const commitIntReason = getBoundaryCommitInterruptedReason(err);
    if (commitIntReason) return interrupted(err, commitIntReason);
    if (!(err instanceof BoundaryStale)) {
      const fb = await runSpendFallback(err);
      return { outcome: 'failed', error: err, ...(fb ? { spendFallback: fb } : {}) };
    }

    const freshActor = store.actors.get(actorId);
    if (err.conflictClass === 'actor_state_changed' || !freshActor || abortOnActorStatuses.has(freshActor.status)) {
      return interrupted(err, freshActor ? `actor_${freshActor.status}` : 'actor_missing', freshActor?.status ?? null);
    }

    const enforceContextConflict = Boolean(compactContext !== undefined || payload.expectedContextGeneration !== undefined);
    const latestCompactId = enforceContextConflict ? (err.latestCompactId ?? findLatestCompactId(store, actorId)) : undefined;
    const isContextGenConflict =
      enforceContextConflict &&
      (err.conflictClass === 'context_generation_changed' ||
        Boolean(
          compactContext?.detectBoundaryDrift &&
            latestCompactId &&
            latestCompactId !== 'genesis' &&
            ((!compactContext.alreadySelfCompacted && latestCompactId !== compactContext.preBoundaryCompactId) ||
              latestCompactId !== compactContext.observedCompactId),
        ));

    let compactConflictAborted = false;
    let staleCompactRehydrateContinue = false;
    let selfCompactedOnRetry = false;
    let viewWatermarkRebased = false;
    let rebasedNextViewPos: number | undefined;
    let retryPayload: BoundaryRequest;

    if (isContextGenConflict) {
      if (payload.viewEntries) payload.viewEntries.length = 0;
      selfCompactedOnRetry = Boolean(
        compactContext?.allowSelfCompactReverify &&
          latestCompactId &&
          verifyAllCompactsSincePreBoundaryAreSelf({
            store, actorId,
            preBoundaryCompactId: compactContext.preBoundaryCompactId,
            preContextGeneration: compactContext.preContextGeneration,
            targetCompactId: latestCompactId,
            observedGeneration: err.latestContextGeneration,
            turnId: compactContext.turnId,
            leaseEpoch: compactContext.leaseEpoch,
          }),
      );
      const disposition: ContextGenerationConflictDisposition = opts.onContextGenerationConflict
        ? await opts.onContextGenerationConflict({ error: err, latestCompactId: latestCompactId ?? 'genesis', selfCompacted: selfCompactedOnRetry })
        : { mode: 'preserve_messages', continueInLoop: false };
      const retryExpectedGen = err.latestContextGeneration ?? payload.expectedContextGeneration;
      if (selfCompactedOnRetry) {
        retryPayload = {
          ...payload,
          expectedSyncSeq: err.latestSyncSeq,
          ...(retryExpectedGen !== undefined ? { expectedContextGeneration: retryExpectedGen } : {}),
          viewEntries: undefined,
          expectedViewWatermark: undefined,
        };
      } else {
        const canContinue = Boolean(disposition.continueInLoop);
        compactConflictAborted = !canContinue;
        staleCompactRehydrateContinue = canContinue && disposition.mode === 'accounting_only';
        const baseConflictPayload: BoundaryRequest = {
          actorId: payload.actorId,
          ...(payload.turnId !== undefined ? { turnId: payload.turnId } : {}),
          ...(payload.leaseEpoch !== undefined ? { leaseEpoch: payload.leaseEpoch } : {}),
          idempotencyKey: payload.idempotencyKey,
          expectedSyncSeq: err.latestSyncSeq,
          ...(retryExpectedGen !== undefined ? { expectedContextGeneration: retryExpectedGen } : {}),
          ...(payload.reservationId !== undefined ? { reservationId: payload.reservationId } : {}),
          ...(payload.actualCostCents !== undefined ? { actualCostCents: payload.actualCostCents } : {}),
          ...(payload.spendItems !== undefined ? { spendItems: payload.spendItems } : {}),
          actorStatus: canContinue ? 'running' : 'idle',
          ...(canContinue
            ? {}
            : {
                turnAttemptSettlement: {
                  status: 'released',
                  hadProgress: disposition.hadProgress ?? false,
                  stepsCompleted: disposition.stepsCompleted ?? 0,
                  failureReason: 'context_generation_changed',
                },
              }),
        };
        retryPayload =
          disposition.mode === 'accounting_only'
            ? baseConflictPayload
            : {
                ...baseConflictPayload,
                ...(payload.messages && payload.messages.length > 0 ? { messages: payload.messages } : {}),
                viewEntries: undefined,
                ...(payload.traces && payload.traces.length > 0 ? { traces: payload.traces } : {}),
                drainInboxSeqs: undefined,
                outboundInbox: undefined,
                waits: undefined,
              };
      }
    } else if (err.conflictClass === 'view_watermark_changed' && payload.viewEntries && payload.viewEntries.length > 0) {
      viewWatermarkRebased = true;
      let rebasedPos = (err.latestViewWatermark ?? 0) + 1;
      for (const ve of payload.viewEntries) ve.position = rebasedPos++;
      rebasedNextViewPos = rebasedPos;
      retryPayload = { ...payload, viewEntries: payload.viewEntries, expectedSyncSeq: err.latestSyncSeq, expectedViewWatermark: err.latestViewWatermark };
    } else {
      const adj = opts.onActorVersionConflict ? await opts.onActorVersionConflict({ error: err }) : undefined;
      if (adj?.clearViewEntries && payload.viewEntries) payload.viewEntries.length = 0;
      const retryViewEntries = payload.viewEntries && payload.viewEntries.length > 0 && !adj?.clearViewEntries ? payload.viewEntries : undefined;
      const retryExpectedGen = adj?.expectedContextGeneration ?? payload.expectedContextGeneration;
      retryPayload = {
        ...payload,
        expectedSyncSeq: err.latestSyncSeq,
        ...(retryExpectedGen !== undefined ? { expectedContextGeneration: retryExpectedGen } : {}),
        viewEntries: retryViewEntries,
        expectedViewWatermark: retryViewEntries ? payload.expectedViewWatermark : undefined,
      };
    }

    try {
      const reply = await client.commitBoundary(retryPayload);
      return {
        outcome: 'committed', reply, latestSyncSeq: reply.seq, retried: true,
        compactConflictAborted, staleCompactRehydrateContinue, selfCompactedOnRetry,
        ...(latestCompactId !== undefined ? { latestCompactId } : {}),
        viewWatermarkRebased,
        ...(rebasedNextViewPos !== undefined ? { rebasedNextViewPos } : {}),
      };
    } catch (retryErr) {
      const retryIntReason = getBoundaryCommitInterruptedReason(retryErr);
      if (retryIntReason) return interrupted(retryErr, retryIntReason);
      if (opts.buildTerminalAudit && retryErr instanceof BoundaryStale && retryErr.conflictClass === 'actor_state_changed') {
        const status = store.actors.get(actorId)?.status;
        return interrupted(retryErr, status ? `actor_${status}` : 'actor_missing', status ?? null);
      }
      if (enforceContextConflict && retryErr instanceof BoundaryStale && retryErr.conflictClass === 'context_generation_changed') {
        const fb = await runSpendFallback(retryErr);
        return { outcome: 'repeated_context_conflict', reason: 'context_compacted_conflict', error: retryErr, ...(fb ? { spendFallback: fb } : {}) };
      }
      const fb = await runSpendFallback(retryErr);
      return { outcome: 'failed', error: retryErr, ...(fb ? { spendFallback: fb } : {}) };
    }
  }
}

// ---------------------------------------------------------------------------
// Primitive 3: computeTurnRetryAndDrainDisposition (+ settleApiTurnRetryFailure)
// ---------------------------------------------------------------------------

function buildLoginHold(actorId: string, cli: string, reason: string) {
  const holdReason = `auth_required:${cli}`;
  const alert: InboxPostInput = {
    targetActorId: 'user', senderId: 'system', kind: 'alert', readUrgency: 'now',
    dedupKey: `runner_auth_hold:${actorId}:${cli}`,
    payload: {
      event: 'runner.actor.auth_held', priority: 'high', severity: 'critical',
      actorId, actorKind: 'root', held: true, tag: 'auth_required', holdReason, cli, reason,
      text: `【登录状态已过期，任务已暂停】当前使用的 ${cli} 登录凭证已失效，请在「设置 → 模型与凭据」重新完成登录，恢复后即可继续对话。`,
    },
  };
  return { quarantine: { reason: holdReason, fatal: true, countTowardsGlobalCb: false }, alert };
}

function buildBillingHold(
  store: ReadOnlyLocalStore,
  actor: Pick<ActorRecord, 'id' | 'parentId' | 'kind'>,
  cli: string,
  reason: string,
) {
  const holdReason = `billing_required:${cli}`;
  const targetActorId = resolveEscalationTargetActorId(store, actor as ActorRecord);
  const text = `当前使用的 ${cli} 账户余额或账单额度不足（HTTP 402），任务已暂停以避免继续消耗重试次数。请补充余额或调整账单配置，然后在设置中恢复运行即可继续。`;
  const alert: InboxPostInput = {
    targetActorId,
    senderId: 'system',
    kind: 'alert',
    readUrgency: 'now',
    dedupKey: `runner_billing_hold:${actor.id}:${cli}`,
    payload: {
      event: 'runner.actor.billing_held',
      priority: 'high',
      severity: 'critical',
      actorId: actor.id,
      actorKind: actor.kind,
      held: true,
      tag: 'billing_required',
      holdReason,
      cli,
      reason: reason.slice(0, 320),
      text,
    },
  };
  return { quarantine: { reason: holdReason, fatal: true, countTowardsGlobalCb: false }, alert };
}

export interface TurnRetryAndDrainDispositionInput {
  readonly store: ReadOnlyLocalStore;
  readonly actor: ActorRecord;
  readonly peekedInbox: readonly InboxRecord[];
  readonly pendingDrainSeqs: readonly number[];
  readonly retryPolicy: TurnRetryPolicy;
  readonly priorRetry?: TurnRetryRecord | null;
  readonly currentAttempt: number;
  readonly seqPriorAttempts?: Readonly<Record<string, number>>;
  readonly recoverySource: 'harness_turn' | 'runner_loop';
  readonly isHandshake?: boolean;
  readonly toolCallDuringHandshake?: boolean;
  readonly accountFatal?: unknown;
  readonly isQuotaOrRateLimit: boolean;
  readonly isSlotAuthExpired?: boolean;
  /** Only set for CLI login failures before any tool execution or delivery. */
  readonly loginRequiredCli?: string;
  readonly apiRejection?: 'auth_error' | 'model_access_denied' | 'model_404';
  /** CLI family used to build an actionable billing hold. */
  readonly billingCli?: string;
  /** True only when a healthy failover slot exists in a runtime pool (safe to release without burning turn retries). */
  readonly hasAuthFailoverSlot?: boolean;
  readonly isFailoverAtCapacity?: boolean;
  readonly effectiveInterrupted: boolean;
  readonly interruptReason?: string | null;
  /**
   * True ONLY when an intentional preemption (`user_input_interrupt` / `inbox_interrupt`) has
   * positive ingest proof (`persistedSessionId !== null` + substantive post-turn-start output),
   * allowing the already-ingested batch to be drained and persisted instead of re-injected.
   */
  readonly confirmedIngestedPreempt?: boolean;
  readonly aborted?: boolean;
  readonly effectiveTimedOut: boolean;
  readonly exitCode: number | null;
  readonly turnSucceeded: boolean;
  readonly reason?: string | null;
  readonly fallbackReason?: string;
  readonly detail?: string | null;
  readonly recoveryReason?: string;
  readonly alertDetail?: string | null;
  readonly errorCode?: string | null;
  readonly hadProgress: boolean;
  readonly observedProgressSteps?: number;
  readonly isNonRetryableStop?: boolean;
  readonly isEngineHaltedInterrupt?: boolean;
  readonly nonRetryableConfigError?: boolean;
  readonly structuredFailure?: {
    readonly kind?: string;
    readonly code?: string;
    readonly message?: string;
    readonly httpStatus?: number;
    readonly nonRetryable?: boolean;
    readonly invalidRequest?: boolean;
    readonly configRefused?: boolean;
  } | null;
  readonly nowMs?: number;
}

export interface TurnRetryAndDrainDisposition {
  readonly liveActorStatus: string;
  readonly isLiveHeld: boolean;
  readonly isLiveTerminal: boolean;
  readonly isCleanSuccess: boolean;
  readonly retryableFailure: boolean;
  readonly retryPartition: PerSeqRetryPartition | null;
  readonly retryExhausted: boolean;
  readonly exhaustedSeqs: number[];
  readonly willRetry: boolean;
  readonly retryCircuitBreakerTripped: boolean;
  readonly retryAfterMs?: number;
  readonly turnRetryMeta?: TurnRetryRecord;
  /** Harness callers receive a single escalation. API turns may fail multiple Owner threads. */
  readonly retryExhaustedAlert?: InboxPostInput;
  readonly retryExhaustedAlerts: InboxPostInput[];
  readonly apiHold?: BoundaryQuarantineInput;
  readonly loginHold?: { quarantine: BoundaryQuarantineInput; alert: InboxPostInput };
  readonly billingHold?: { quarantine: BoundaryQuarantineInput; alert: InboxPostInput };
  readonly preserveInbox: boolean;
  readonly effectiveDrainInboxSeqs: number[] | undefined;
  readonly turnAttemptSettlement: TurnAttemptSettlementInput;
}

/**
 * Single authoritative calculation of turn retryability, per-seq circuit-breaker partition,
 * mixed-batch partial drain (`exhaustedSeqs` only while retrying remaining seqs), retry-exhausted
 * escalation alert, and `turnAttemptSettlement` shared across API and Harness.
 */
export function computeTurnRetryAndDrainDisposition(
  input: TurnRetryAndDrainDispositionInput,
): TurnRetryAndDrainDisposition {
  const isHandshake = Boolean(input.isHandshake);
  const toolCallDuringHandshake = Boolean(input.toolCallDuringHandshake);
  const isSlotAuthExpired = Boolean(input.isSlotAuthExpired);
  const isSlotAuthFailover = isSlotAuthExpired && Boolean(input.hasAuthFailoverSlot);
  const isFailoverAtCapacity = Boolean(input.isFailoverAtCapacity);
  const liveActor = input.store.actors.get(input.actor.id);
  const liveActorStatus = liveActor ? liveActor.status : 'killed';
  const isLiveHeld = liveActorStatus === 'held';
  const isLiveTerminal = TERMINAL_ACTOR_STATUSES.has(liveActorStatus);
  // A rejected API route cannot be repaired by a CLI login or retry.
  // Settle each owner thread exactly once. Keep a worker's assignment for
  // its parent to resume after the provider configuration has been repaired.
  if (input.apiRejection && !isLiveHeld && !isLiveTerminal) {
    const { actor, pendingDrainSeqs, apiRejection: code } = input;
    const drain = actor.kind === 'root' || isHandshake;
    const reason = code === 'model_404'
      ? '模型或聊天接口未找到（404），请检查设置中的 API 地址和模型名称'
      : code === 'model_access_denied'
        ? '当前密钥无权调用所选模型（403），请切换其他可用模型或检查服务商后台的模型权限'
        : 'API 认证失败（401），请检查设置中的密钥是否正确或已过期';
    const text = drain
      ? `${reason}。已停止重试，修正后请重新发送消息。`
      : `${actor.name || actor.id} 已暂停。${reason}。修正后请恢复该任务，无需重发。`;
    const targetActorId = resolveEscalationTargetActorId(input.store, actor);
    const failed = input.peekedInbox.filter(row => pendingDrainSeqs.includes(row.seq));
    const threads = groupOwnerThreads(drain ? failed : []);
    if (!threads.size) threads.set(null, failed);
    const alerts = isHandshake ? [] : Array.from(threads, ([issueId, rows]): InboxPostInput => {
      const seqs = rows.map(row => row.seq);
      return {
        targetActorId, senderId: actor.id, kind: 'alert', readUrgency: 'now',
        dedupKey: `api-config:${actor.id}:${code}:${seqs.slice(0, 32).join(',')}:${issueId ?? 'main'}`,
        ...(issueId ? { refId: issueId } : {}),
        payload: {
          event: drain ? 'turn.retry_exhausted' : 'runner.actor.fatal_held', priority: 'high',
          actorId: actor.id, actorKind: actor.kind, tag: code, reason, text,
          ...(drain ? { inboxSeqs: seqs, attempts: input.currentAttempt, maxAttempts: input.retryPolicy.maxAttempts }
            : { held: true, severity: 'critical' }),
          ...(issueId ? { issueId } : {}),
        },
      };
    });
    return {
      liveActorStatus, isLiveHeld, isLiveTerminal, isCleanSuccess: false, retryableFailure: false,
      retryPartition: null, retryExhausted: drain, exhaustedSeqs: drain ? [...pendingDrainSeqs] : [],
      willRetry: false, retryCircuitBreakerTripped: false, retryExhaustedAlerts: alerts,
      preserveInbox: !drain,
      ...(drain ? { effectiveDrainInboxSeqs: [...pendingDrainSeqs] }
        : { effectiveDrainInboxSeqs: undefined, apiHold: { fatal: true, reason, countTowardsGlobalCb: false } }),
      turnAttemptSettlement: { status: drain ? 'exhausted' : 'failed', failureReason: code },
    };
  }
  const billingFailure =
    !isHandshake &&
    !input.accountFatal &&
    !input.effectiveInterrupted &&
    !input.isQuotaOrRateLimit &&
    (isBillingFailure(input.structuredFailure) ||
      isBillingFailure(input.detail) ||
      isBillingFailure(input.reason) ||
      isBillingFailure(input.fallbackReason));

  const retryableFailure = billingFailure || toolCallDuringHandshake || isFailoverAtCapacity
    ? false
    : isRetryableNon429Failure({
        accountFatal: input.accountFatal ?? null,
        isQuotaOrRateLimit: input.isQuotaOrRateLimit,
        isSlotAuthExpired,
        hasAuthFailoverSlot: input.hasAuthFailoverSlot,
        toolCallDuringHandshake,
        effectiveInterrupted: input.effectiveInterrupted,
        interruptReason: input.interruptReason,
        reason: input.reason,
        effectiveTimedOut: input.effectiveTimedOut,
        exitCode: input.exitCode,
        actorStatus: liveActorStatus,
        nonRetryableConfigError: input.nonRetryableConfigError,
        structuredFailure: input.structuredFailure,
      });

  const effectiveReason = input.reason ?? input.fallbackReason ?? '';
  // Keep the turn-level failure code stable. Kernel acquire rebuilds retry
  // prompts from the per-inbox failure reason, not the assistant audit record.
  const recoveryReason = input.recoveryReason ?? effectiveReason;
  // Release the original batch and suspend the root in the SAME commit. No retry
  // timer or new inbox row: only resuming the actor can make this batch runnable.
  const cli = input.loginRequiredCli;
  const loginHold = cli && !isHandshake && !isSlotAuthFailover && !isLiveHeld && !isLiveTerminal &&
    input.actor.kind === 'root' && input.actor.id !== RELEASE_CANARY_ACTOR_ID &&
    groupOwnerThreads(input.peekedInbox.filter(m => input.pendingDrainSeqs.includes(m.seq))).size > 0
    ? buildLoginHold(input.actor.id, cli, effectiveReason)
    : undefined;
  const billingHold = !loginHold && billingFailure && !isSlotAuthFailover && !isFailoverAtCapacity &&
    !isLiveHeld && !isLiveTerminal && input.pendingDrainSeqs.length > 0
    ? buildBillingHold(
        input.store,
        input.actor,
        input.billingCli?.trim() || input.loginRequiredCli?.trim() || input.actor.model?.trim()?.split('/')[0] || '当前模型',
        effectiveReason || input.detail || 'billing_required',
      )
    : undefined;
  // Record terminal CLI failures with the same durable per-message disposition and escalation as exhaustion.
  const terminalCliFailure = !loginHold && !billingHold && !isSlotAuthFailover && !input.turnSucceeded && !input.effectiveInterrupted &&
    !input.accountFatal && !input.isQuotaOrRateLimit && !isFailoverAtCapacity &&
    (isSlotAuthExpired || isTerminalCliFailureReason(effectiveReason));
  const retryPolicy = terminalCliFailure ? { ...input.retryPolicy, maxAttempts: 1 } : input.retryPolicy;
  const retryPartition = retryableFailure || terminalCliFailure
    ? partitionSeqsByRetryDecision({
        pendingSeqs: input.pendingDrainSeqs,
        seqPriorAttempts: input.seqPriorAttempts,
        fallbackCurrentAttempt: input.currentAttempt,
        retryPolicy,
        priorRetry: input.priorRetry ?? null,
        reason: recoveryReason,
        detail: input.detail ?? effectiveReason,
        errorCode: input.errorCode,
        interrupted: input.effectiveInterrupted,
        timedOut: input.effectiveTimedOut,
        hadProgress: input.hadProgress,
      })
    : null;

  const retryExhausted = Boolean(retryPartition?.allExhausted);
  const exhaustedSeqs = retryPartition?.exhaustedSeqs ?? [];
  const willRetry = Boolean(retryPartition?.willRetryAny);
  const retryCircuitBreakerTripped = Boolean(retryPartition?.circuitBreakerTripped);
  const retryAfterMs = willRetry ? retryPartition?.retryAfterMs : undefined;

  const turnRetryMeta: TurnRetryRecord | undefined =
    retryPartition
      ? {
          attempt: input.currentAttempt,
          maxAttempts: retryPolicy.maxAttempts,
          inboxSeqs: [...input.pendingDrainSeqs],
          seqAttempts: retryPartition.seqAttempts,
          reason: recoveryReason.slice(0, 240),
          interrupted: input.effectiveInterrupted,
          exhausted: retryExhausted,
          ...(retryAfterMs !== undefined ? { backoffMs: retryAfterMs } : {}),
          recoverySource: input.recoverySource,
          errorSignature: retryPartition.errorSignature,
          consecutiveSameErrorCount: retryPartition.consecutiveSameErrorCount,
          hadProgress: retryPartition.hadProgress,
          nonTransient: !retryPartition.isTransient,
          ...(retryCircuitBreakerTripped ? { circuitBreakerTripped: true } : {}),
          ts: input.nowMs ?? Date.now(),
        }
      : undefined;

  const exhaustedSet = new Set(exhaustedSeqs);
  const exhaustedInbox = input.peekedInbox.filter((i) => exhaustedSet.has(i.seq));
  const alertInbox = exhaustedInbox.length > 0 ? exhaustedInbox : input.peekedInbox;
  const retryExhaustedAlerts: InboxPostInput[] = [];
  if (exhaustedSeqs.length > 0 && !isHandshake && input.actor.id !== RELEASE_CANARY_ACTOR_ID && !isRetryExhaustedAlertBatch(alertInbox)) {
    const threads = groupOwnerThreads(input.recoverySource === 'runner_loop' && input.actor.kind === 'root' ? alertInbox : []);
    if (!threads.size) threads.set(null, [...alertInbox]);
    const targetActorId = resolveEscalationTargetActorId(input.store, input.actor);
    for (const [issueId, peekedInbox] of threads) {
      retryExhaustedAlerts.push(buildRetryExhaustedAlert({
        actor: input.actor,
        targetActorId,
        reason: effectiveReason,
        detail: input.alertDetail !== undefined ? input.alertDetail : input.detail,
        attempts: retryPartition?.maxExhaustedAttempt ?? input.currentAttempt,
        maxAttempts: retryPolicy.maxAttempts,
        peekedInbox, issueId,
        ...(retryCircuitBreakerTripped && retryPartition
          ? { circuitBreakerTripped: true, consecutiveSameErrorCount: retryPartition.consecutiveSameErrorCount, errorSignature: retryPartition.errorSignature }
          : {}),
        ...(input.nowMs !== undefined ? { ts: input.nowMs } : {}),
      }));
    }
  }

  const isCleanSuccess =
    input.turnSucceeded && !toolCallDuringHandshake && !input.isQuotaOrRateLimit &&
    !isSlotAuthExpired && !isFailoverAtCapacity && !retryableFailure;
  const isUserStopInterrupt = Boolean(
    input.effectiveInterrupted && isUserStopInterruptReason(input.interruptReason ?? input.reason),
  );
  const preserveInbox = !isHandshake && Boolean(
    (input.effectiveInterrupted &&
      isIntentionalPreemptionInterruptReason(input.interruptReason ?? input.reason) &&
      !input.confirmedIngestedPreempt) ||
    loginHold || billingHold || input.accountFatal || input.isQuotaOrRateLimit || isSlotAuthFailover || isFailoverAtCapacity ||
      input.isEngineHaltedInterrupt || willRetry || (!isCleanSuccess && isLiveHeld) ||
      isLiveTerminal || (input.isNonRetryableStop && !isUserStopInterrupt),
  );
  const rawDrainSeqs = toolCallDuringHandshake
    ? input.pendingDrainSeqs
    : retryableFailure && exhaustedSeqs.length > 0 && willRetry
      ? exhaustedSeqs
      : preserveInbox
        ? []
        : input.pendingDrainSeqs;
  const effectiveDrainInboxSeqs = rawDrainSeqs.length > 0 ? [...rawDrainSeqs] : undefined;

  const turnAttemptSettlement: TurnAttemptSettlementInput = toolCallDuringHandshake
    ? { status: 'failed', hadProgress: false, stepsCompleted: 0, failureReason: 'tool_call_during_handshake' }
    : retryPartition
      ? {
          status: retryExhausted ? 'exhausted' : input.effectiveInterrupted ? 'interrupted' : 'failed',
          perSeqStatus: retryPartition.perSeqStatus,
          perSeqErrorMeta: retryPartition.perSeqErrorMeta,
          hadProgress: retryPartition.hadProgress,
          ...(input.observedProgressSteps !== undefined ? { stepsCompleted: input.observedProgressSteps } : {}),
          failureReason: effectiveReason.slice(0, 240),
          errorSignature: retryPartition.errorSignature,
          consecutiveSameErrorCount: retryPartition.consecutiveSameErrorCount,
          recoverySource: input.recoverySource,
        }
      : loginHold || billingHold || input.accountFatal || input.isQuotaOrRateLimit || isSlotAuthFailover || isFailoverAtCapacity ||
          input.effectiveInterrupted || (!isCleanSuccess && isLiveHeld)
        ? { status: 'released', hadProgress: input.hadProgress, stepsCompleted: 0, ...(input.reason ? { failureReason: input.reason.slice(0, 240) } : {}) }
        : input.turnSucceeded
          ? { status: 'completed', hadProgress: true, stepsCompleted: Math.max(1, input.observedProgressSteps ?? 0) }
          : { status: 'failed', hadProgress: input.hadProgress, stepsCompleted: input.observedProgressSteps ?? 0, ...(input.reason ? { failureReason: input.reason.slice(0, 240) } : {}) };

  return {
    liveActorStatus, isLiveHeld, isLiveTerminal, isCleanSuccess, retryableFailure,
    retryPartition, retryExhausted, exhaustedSeqs, willRetry, retryCircuitBreakerTripped,
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    ...(turnRetryMeta ? { turnRetryMeta } : {}),
    retryExhaustedAlerts,
    ...(retryExhaustedAlerts.length === 1 ? { retryExhaustedAlert: retryExhaustedAlerts[0] } : {}),
    ...(loginHold ? { loginHold } : {}),
    ...(billingHold ? { billingHold } : {}),
    preserveInbox, effectiveDrainInboxSeqs, turnAttemptSettlement,
  };
}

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
