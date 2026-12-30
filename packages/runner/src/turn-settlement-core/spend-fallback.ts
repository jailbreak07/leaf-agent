// Shared settlement primitives and zero-lost-spend fallback reconciliation for turn-settlement-core.

import type {
  BoundaryMessageInput,
  BoundaryRequest,
  BoundarySpendAccountingItem,
} from '../../../kernel/src/index.ts';
import {
  getBoundaryCommitInterruptedReason,
  type BoundaryClient,
  type BoundaryCommitReply,
} from '../boundary-client.ts';
import type { TurnFailureSettlementTracker } from '../harness-turn-types.ts';
import {
  commitSpendReconciliationWithLkgFallback,
  recordUnconfirmedSpendLedger,
  type UnconfirmedSpendLedgerTarget,
  type UnconfirmedSpendSessionWatermark,
} from '../unconfirmed-spend-ledger.ts';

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
