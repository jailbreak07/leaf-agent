import {
  isClosedIssueStatus,
  isTrustedOwnerSenderId,
  normalizeOwnerSignal,
  shouldExposeIssueForInboxMessage,
} from '../../../../store/src/index.ts';
import type { InboxSchedule, TimerRuntimeContext } from './types.ts';

export function isInboxRowAlreadyDelivered(
  ctx: TimerRuntimeContext,
  row: {
    seq: number;
    drained_at?: number | null;
    console_seen_at?: number | null;
    delivered_at?: number | null;
    created_at?: number;
  },
  deliverAt: number,
  parsed: Record<string, unknown> | null,
  sched = parsed?._schedule as InboxSchedule | undefined,
): boolean {
  if (row.delivered_at !== null && row.delivered_at !== undefined) {
    return true;
  }
  if (row.created_at !== undefined && deliverAt <= Number(row.created_at) && sched?.kind !== 'conditional') {
    return true;
  }
  if (
    row.console_seen_at !== null &&
    row.console_seen_at !== undefined &&
    Number(row.console_seen_at) >= deliverAt
  ) {
    return true;
  }
  if (sched?.kind === 'periodic' && sched.rearmed === true) {
    return true;
  }
  if (
    sched?.kind === 'conditional' &&
    (parsed?.conditionSatisfiedAt !== undefined || parsed?.timedOut === true)
  ) {
    return true;
  }
  const seq = Number(row.seq);
  if (ctx.stmts.stmtSelectOwnerRequestForInbox) {
    try {
      const reqRow = ctx.stmts.stmtSelectOwnerRequestForInbox.get(seq) as
        | { resolved_at: number | null; resolved_reason: string | null }
        | undefined;
      if (
        reqRow &&
        reqRow.resolved_at !== null &&
        reqRow.resolved_at !== undefined &&
        reqRow.resolved_reason !== 'issue_closed'
      ) {
        return true;
      }
    } catch {
      // ignore on minimal fixtures
    }
  }
  if (Boolean(ctx.stmts.stmtHasDeliveredInboxSyncAction.get(String(seq), deliverAt))) {
    return true;
  }
  return false;
}

export function shouldEmitScheduledSyncDelivery(
  row: { target_actor_id: string; sender_id: string; kind: string; created_at?: number },
  deliverAt: number,
  parsedPayload: Record<string, unknown> | null,
  forceDelayed = false,
): boolean {
  if (!forceDelayed && !(row.created_at !== undefined && deliverAt > Number(row.created_at))) {
    return false;
  }
  if (parsedPayload?.cc === true) return false;
  const kind = (row.kind || '').trim().toLowerCase();
  if (kind === 'alarm' || kind === 'idle_sweep' || kind === 'wait.satisfied' || kind === 'issue.read') {
    return false;
  }
  return row.target_actor_id === 'user' || isTrustedOwnerSenderId(row.sender_id);
}

/**
 * Emits fresh monotonic `sync_actions` rows when a future-scheduled (`deliver_at > created_at`)
 * or conditional Owner-facing message/ask becomes due, updating `issues.owner_signal`/`notify_at`
 * so already-synced `/api/sync` and SSE clients receive the newly delivered message, updated
 * issue state, and red-dot immediately without requiring a full `/api/bootstrap` reload.
 */
export function emitScheduledDeliverySyncInTx(
  ctx: TimerRuntimeContext,
  row: {
    target_actor_id: string;
    sender_id: string;
    kind: string;
    ref_id: string | null;
    created_at?: number;
    drained_at?: number | null;
    console_seen_at?: number | null;
    delivered_at?: number | null;
  },
  seq: number,
  deliverAt: number,
  fireNow: number,
  parsedPayload: Record<string, unknown> | null,
  exposureIssueRef: string | null,
  forceDelayed = false,
): void {
  if (!shouldEmitScheduledSyncDelivery(row, deliverAt, parsedPayload, forceDelayed)) {
    return;
  }
  // Check durable source-of-truth tables (`inbox.delivered_at`, `inbox.drained_at`,
  // `owner_requests` terminal state, `inbox.console_seen_at`) BEFORE falling back to prunable `sync_actions`,
  // so `RetentionGc.pruneSyncActionsInTx` + restart hydration NEVER resurrects delivered/answered asks.
  if (row.delivered_at !== null && row.delivered_at !== undefined) {
    return;
  }
  if (row.drained_at !== null && row.drained_at !== undefined) {
    ctx.stmts.stmtMarkInboxDelivered.run(Number(row.drained_at), seq);
    return;
  }

  let openRequestRef: string | null = null;
  if (ctx.stmts.stmtSelectOwnerRequestForInbox) {
    try {
      const reqRow = ctx.stmts.stmtSelectOwnerRequestForInbox.get(seq) as
        | { request_num: number; resolved_at: number | null; resolved_reason: string | null }
        | undefined;
      if (reqRow) {
        if (reqRow.resolved_at !== null && reqRow.resolved_at !== undefined) {
          ctx.stmts.stmtMarkInboxDelivered.run(Math.min(Number(reqRow.resolved_at), fireNow), seq);
          return;
        }
        if (Number.isFinite(Number(reqRow.request_num))) {
          openRequestRef = `Q${Number(reqRow.request_num)}`;
        }
      }
    } catch {
      // ignore on minimal fixtures
    }
  }

  if (
    row.console_seen_at !== null &&
    row.console_seen_at !== undefined &&
    Number(row.console_seen_at) >= deliverAt
  ) {
    ctx.stmts.stmtMarkInboxDelivered.run(Number(row.console_seen_at), seq);
    return;
  }

  let issueId = exposureIssueRef;
  if (!issueId && row.kind === 'issue_say' && typeof row.ref_id === 'string' && row.ref_id.trim()) {
    const rawRef = row.ref_id.trim();
    const cand = /^i\d+$/i.test(rawRef) ? rawRef.toUpperCase() : rawRef;
    issueId = (ctx.stmts.stmtSelectIssueIdExists.get(cand) as { id: string } | undefined)?.id ?? null;
  }

  if (
    openRequestRef === null &&
    issueId &&
    row.kind === 'issue_say' &&
    row.target_actor_id === 'user' &&
    Boolean(ctx.stmts.stmtHasOwnerReplyAtOrAfter.get(issueId, seq, deliverAt))
  ) {
    ctx.stmts.stmtMarkInboxDelivered.run(deliverAt, seq);
    return;
  }

  const alreadySynced = Boolean(ctx.stmts.stmtHasDeliveredInboxSyncAction.get(String(seq), deliverAt));
  if (alreadySynced) {
    ctx.stmts.stmtMarkInboxDelivered.run(deliverAt, seq);
    return;
  }

  // Latch durable delivery timestamp atomically with issue/sync updates so future restarts
  // never depend on `sync_actions` retention.
  ctx.stmts.stmtMarkInboxDelivered.run(fireNow, seq);

  const rawSignal = normalizeOwnerSignal(parsedPayload?.signal);
  const effectiveSignal =
    openRequestRef !== null || parsedPayload?.needsReply === true || rawSignal === 'needs_decision'
      ? 'needs_decision'
      : rawSignal;

  let nextOwnerSignal: string | null = null;
  let nextNotifyAt = 0;
  if (issueId && row.kind === 'issue_say' && row.target_actor_id === 'user') {
    const issueRow = ctx.stmts.stmtSelectIssueForDelivery.get(issueId) as
      | { id: string; status: string; owner_signal: string | null; notify_at: number }
      | undefined;
    if (issueRow && !isClosedIssueStatus(issueRow.status)) {
      const curSignal = normalizeOwnerSignal(issueRow.owner_signal);
      const curNotifyAt = Number(issueRow.notify_at ?? 0);
      nextOwnerSignal = curSignal;
      nextNotifyAt = curNotifyAt;
      if (effectiveSignal === 'needs_decision') {
        nextOwnerSignal = 'needs_decision';
        nextNotifyAt = Math.max(curNotifyAt, fireNow);
      } else if (effectiveSignal === 'notify') {
        nextOwnerSignal =
          curSignal === 'needs_decision'
            ? 'needs_decision'
            : 'notify';
        nextNotifyAt = Math.max(curNotifyAt, fireNow);
      }
      ctx.stmts.stmtUpdateIssueOnScheduledDelivery.run(fireNow, nextOwnerSignal, nextNotifyAt, issueId);
    }
  }

  ctx.db.appendSyncAction(
    'inbox',
    String(seq),
    'upsert',
    {
      seq,
      targetActorId: row.target_actor_id,
      senderId: row.sender_id,
      kind: row.kind,
      refId: issueId ?? row.ref_id,
      deliveredAt: fireNow,
      ...(effectiveSignal ? { signal: effectiveSignal } : {}),
      ...(typeof parsedPayload?.replyTo === 'string' && parsedPayload.replyTo
        ? { replyTo: parsedPayload.replyTo }
        : {}),
      ...(openRequestRef ? { needsReply: true, requestRef: openRequestRef } : {}),
    },
    fireNow,
  );

  if (issueId) {
    ctx.db.appendSyncAction(
      'issue',
      issueId,
      'event',
      {
        id: issueId,
        updatedAt: fireNow,
        touchOnly: true,
        deliveredInboxSeq: seq,
        ...(nextOwnerSignal ? { ownerSignal: nextOwnerSignal } : {}),
        ...(nextNotifyAt > 0 ? { notifyAt: nextNotifyAt } : {}),
      },
      fireNow,
    );
  }
}

export function resolveExposureIssueRefForRow(
  ctx: TimerRuntimeContext,
  row: { ref_id: string | null; kind: string; target_actor_id: string; sender_id: string },
  parsedPayload: Record<string, unknown> | null,
): string | null {
  const rawRef = typeof row.ref_id === 'string' && row.ref_id.trim() ? row.ref_id.trim() : null;
  const candidateRef = rawRef && /^i\d+$/i.test(rawRef) ? rawRef.toUpperCase() : rawRef;
  if (!candidateRef) return null;
  const issueRow = ctx.stmts.stmtSelectIssueForDelivery.get(candidateRef) as
    | { id: string; status: string }
    | undefined;
  if (!issueRow || isClosedIssueStatus(issueRow.status)) return null;
  const existingIssueRef = issueRow.id;
  return shouldExposeIssueForInboxMessage({
    refId: existingIssueRef,
    kind: row.kind,
    targetActorId: row.target_actor_id,
    senderId: row.sender_id,
    signal: typeof parsedPayload?.signal === 'string' ? parsedPayload.signal : null,
    cc: parsedPayload?.cc,
  })
    ? existingIssueRef
    : null;
}
