import {
  isClosedIssueStatus,
  normalizeIssueId,
} from '../../../../store/src/index.ts';
import type { GroupCommitTx } from '../../store/group-commit.ts';
import { deleteInboxFtsInTx } from '../../store/search-index-writer.ts';
import { isTerminalActorStatus, normalizeReadUrgency } from '../../store/schema.ts';
import { nextPeriodicTime, tryParseJsonObj } from '../time-parser.ts';
import {
  buildCancelledInboxPayload,
  type InboxSchedule,
  type TimerRuntimeContext,
} from './types.ts';

export function isActorTerminal(ctx: TimerRuntimeContext, actorId: string): boolean {
  const actor = ctx.stmts.stmtActorStatus.get(actorId) as { status: string } | undefined;
  return Boolean(actor && isTerminalActorStatus(actor.status));
}

export function isRootOrProjectPeriodicTarget(
  ctx: TimerRuntimeContext,
  targetActorId: string,
  sched: InboxSchedule | undefined,
): boolean {
  if (sched?.kind !== 'periodic') return false;
  const target = ctx.stmts.stmtActorStatus.get(targetActorId) as { kind?: string } | undefined;
  return targetActorId === 'root' || target?.kind === 'root' || target?.kind === 'project';
}

export function isPeriodicSenderTerminal(
  ctx: TimerRuntimeContext,
  row: { sender_id: string; target_actor_id: string },
  sched: InboxSchedule | undefined,
): boolean {
  if (sched?.kind !== 'periodic') return false;
  const senderId = typeof row.sender_id === 'string' ? row.sender_id.trim() : '';
  if (!senderId || senderId === row.target_actor_id) return false;
  const sender = ctx.stmts.stmtActorStatus.get(senderId) as { status?: string } | undefined;
  if (!sender?.status || !isTerminalActorStatus(sender.status)) return false;
  // Preserve root/project periodic timers when a worker exits cleanly ('exited'),
  // while forcefully killed/closed senders still cancel their periodic timers.
  if (sender.status === 'exited' && isRootOrProjectPeriodicTarget(ctx, row.target_actor_id, sched)) {
    return false;
  }
  return true;
}

export function cancelPeriodicSenderTerminalAsync(
  ctx: TimerRuntimeContext,
  seq: number,
  targetActorId: string,
  parsed: Record<string, unknown> | null,
  now: number,
): void {
  if (ctx.state.closed) return;
  const cancelledPayload = buildCancelledInboxPayload(parsed, 'sender_terminal');
  void ctx.cb
    .enqueueWrite(() => {
      if (ctx.state.closed) return;
      const res = ctx.stmts.stmtCancelInboxRow.run(now, now, cancelledPayload, seq);
      if (Number(res.changes) === 0) {
        ctx.stmts.stmtUpdateInboxDeliverAndPayload.run(now, cancelledPayload, seq);
        ctx.stmts.stmtDrainInboxBySeq.run(now, seq);
      }
      deleteInboxFtsInTx(ctx.db.raw, seq);
    })
    .catch((err) => ctx.recordError('cancel_terminal_sender_periodic_inbox', err, { seq, targetActorId }));
}

export function cancelPeriodicTimersByTerminalSenderInTx(
  ctx: TimerRuntimeContext,
  senderId: string,
  exitStatus: string,
  now: number,
  tx: GroupCommitTx,
): void {
  const rows = ctx.stmts.stmtUndrainedInboxBySender.all(senderId, senderId) as Array<{
    seq: number;
    target_actor_id: string;
    payload: string;
  }>;
  const cancelledSeqs: number[] = [];
  for (const row of rows) {
    const parsed = tryParseJsonObj(row.payload);
    const sched = parsed?._schedule as InboxSchedule | undefined;
    if (sched?.kind !== 'periodic' || parsed?.cancelled === true || sched?.cancelled === true) {
      continue;
    }
    if (exitStatus === 'exited' && isRootOrProjectPeriodicTarget(ctx, row.target_actor_id, sched)) {
      continue;
    }
    const seq = Number(row.seq);
    const cancelledPayload = buildCancelledInboxPayload(parsed, 'sender_terminal');
    const res = ctx.stmts.stmtCancelInboxRow.run(now, now, cancelledPayload, seq);
    if (Number(res.changes) === 0) {
      ctx.stmts.stmtUpdateInboxDeliverAndPayload.run(now, cancelledPayload, seq);
      ctx.stmts.stmtDrainInboxBySeq.run(now, seq);
    }
    deleteInboxFtsInTx(ctx.db.raw, seq);
    cancelledSeqs.push(seq);
  }
  if (cancelledSeqs.length > 0) {
    tx.onCommit(() => {
      for (const seq of cancelledSeqs) {
        ctx.cancelInboxSeq(seq);
      }
    });
  }
}

export function isReferencedIssueClosed(
  ctx: TimerRuntimeContext,
  refId: string | null,
  allowDone = false,
): boolean {
  const rawRef = typeof refId === 'string' && refId.trim() ? refId.trim() : null;
  if (!rawRef) return false;
  const candidateRef = /^i\d+$/i.test(rawRef) ? rawRef.toUpperCase() : rawRef;
  const issueRow = ctx.stmts.stmtSelectIssueForDelivery.get(candidateRef) as { id: string; status: string } | undefined;
  if (!issueRow || !isClosedIssueStatus(issueRow.status)) return false;
  if (allowDone && issueRow.status === 'done') return false;
  return true;
}

export function deliveryIssueClosed(
  ctx: TimerRuntimeContext,
  row: { kind: string; ref_id: string | null; target_actor_id?: string },
  payload: Record<string, unknown> | null,
): boolean {
  const sched = payload?._schedule as InboxSchedule | undefined;
  const allowDone = Boolean(
    row.target_actor_id && isRootOrProjectPeriodicTarget(ctx, row.target_actor_id, sched),
  );
  if (isReferencedIssueClosed(ctx, row.ref_id, allowDone)) return true;
  if (row.kind.trim().toLowerCase() !== 'delegate' || !Array.isArray(payload?.issueIds)) return false;
  return payload.issueIds.some(raw => {
    const id = normalizeIssueId(raw);
    const issue = id && ctx.stmts.stmtSelectIssueForDelivery.get(id);
    return !issue || isClosedIssueStatus(String(issue.status));
  });
}

export function cancelClosedIssueInboxRowAsync(
  ctx: TimerRuntimeContext,
  seq: number,
  targetActorId: string,
  parsed: Record<string, unknown> | null,
  now: number,
): void {
  if (ctx.state.closed) return;
  const cancelledPayload = buildCancelledInboxPayload(parsed, 'issue_closed');
  void ctx.cb
    .enqueueWrite(() => {
      if (!ctx.state.closed) {
        const res = ctx.stmts.stmtCancelInboxRow.run(now, now, cancelledPayload, seq);
        if (Number(res.changes) > 0) deleteInboxFtsInTx(ctx.db.raw, seq);
      }
    })
    .catch((err) => ctx.recordError('cancel_closed_issue_inbox', err, { seq, targetActorId }));
}

export function drainTerminalInboxRowAsync(
  ctx: TimerRuntimeContext,
  seq: number,
  targetActorId: string,
  now: number,
): void {
  if (ctx.state.closed) return;
  void ctx.cb
    .enqueueWrite(() => { if (!ctx.state.closed) ctx.stmts.stmtDrainInboxBySeq.run(now, seq); })
    .catch((err) => ctx.recordError('drain_terminal_inbox', err, { seq, targetActorId }));
}

// Both immediate posts and timer firings own their occurrence in the current
// write transaction. Move the dedup key and persist the successor before any
// reader can consume the delivery. Only the new timer is armed on commit.
export function rearmPeriodicInboxInTx(
  ctx: TimerRuntimeContext,
  row: {
    seq: number; target_actor_id: string; sender_id: string; kind: string;
    ref_id: string | null; read_urgency: string; dedup_key: string | null;
  },
  payload: Record<string, unknown>,
  deliverAt: number,
  now: number,
  tx: GroupCommitTx,
  // A queued firing already checked both actors in this same transaction.
  stopped = deliveryIssueClosed(ctx, row, payload) || isActorTerminal(ctx, row.target_actor_id) ||
    isPeriodicSenderTerminal(ctx, row, payload._schedule as InboxSchedule),
): boolean {
  const sched = payload._schedule as InboxSchedule | undefined;
  if (sched?.kind !== 'periodic' || sched.rearmed || sched.cancelled || payload.cancelled === true) return false;
  const everyMs = typeof sched.everyMs === 'number' && Number.isFinite(sched.everyMs)
    ? Math.floor(sched.everyMs) : 0;
  const marked = JSON.stringify({ ...payload, _schedule: { ...sched, rearmed: true } });
  if (everyMs < ctx.state.minPeriodMs || stopped) {
    ctx.stmts.stmtMarkPeriodicInboxRearmed.run(deliverAt, marked, row.seq);
    return false;
  }
  if (row.dedup_key) {
    if (ctx.stmts.stmtHasNewerDedupRow.get(row.target_actor_id, row.dedup_key, row.sender_id, row.seq)) return false;
    ctx.stmts.stmtClearInboxDedupBySeq.run(row.seq);
  }
  const next = nextPeriodicTime(deliverAt, now, everyMs, sched.raw);
  // The original post was lease-checked. Later occurrences are scheduler
  // writes and must not claim the creating turn's now-expired identity.
  const nextPayload: Record<string, unknown> = { ...payload, _schedule: { ...sched, everyMs } };
  delete nextPayload.turnId;
  ctx.stmts.stmtMarkPeriodicInboxRearmed.run(deliverAt, marked, row.seq);
  ctx.cb.postInboxInTx({
    targetActorId: row.target_actor_id, senderId: row.sender_id, kind: row.kind,
    refId: row.ref_id, payload: nextPayload,
    readUrgency: normalizeReadUrgency(row.read_urgency), deliverAt: next, dedupKey: row.dedup_key,
  }, now, tx, 'timer');
  return true;
}
