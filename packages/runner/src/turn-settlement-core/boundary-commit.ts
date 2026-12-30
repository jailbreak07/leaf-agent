// Atomic boundary.commit execution with unified BoundaryStale conflict-class recovery,
// self-compact provenance verification, terminal audit preservation, and automatic spend fallback.

import type { BoundaryMessageInput, BoundaryRequest } from '../../../kernel/src/index.ts';
import {
  BoundaryStale,
  getBoundaryCommitInterruptedReason,
  type BoundaryClient,
  type BoundaryCommitReply,
} from '../boundary-client.ts';
import { findLatestCompactId } from '../runtime-settings.ts';
import type { ReadOnlyLocalStore } from '../store-ro.ts';
import {
  flushSpendReconciliationFallback,
  TERMINAL_ACTOR_STATUSES,
  type SpendReconciliationFallbackOptions,
  type SpendReconciliationFallbackResult,
} from './spend-fallback.ts';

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
