import { AUTOPILOT_WRAPUP } from '../../../../store/src/index.ts';
import { deleteInboxFtsInTx } from '../../store/search-index-writer.ts';
import { closeAutopilotInTx } from '../autopilot.ts';
import { tryParseJsonObj } from '../time-parser.ts';
import type { WakeupReason } from '../turn-scheduler.ts';
import {
  cancelClosedIssueInboxRowAsync,
  cancelPeriodicSenderTerminalAsync,
  deliveryIssueClosed,
  drainTerminalInboxRowAsync,
  isActorTerminal,
  isPeriodicSenderTerminal,
  rearmPeriodicInboxInTx,
} from './periodic-and-terminal-guards.ts';
import {
  emitScheduledDeliverySyncInTx,
  isInboxRowAlreadyDelivered,
  resolveExposureIssueRefForRow,
  shouldEmitScheduledSyncDelivery,
} from './scheduled-sync-delivery.ts';
import { reconcileSoonInTx, syncSoonWakeup } from './soon-wakeup-controller.ts';
import {
  buildCancelledInboxPayload,
  isNonRetryableTimerError,
  type DueInboxRow,
  type InboxSchedule,
  type TimerRuntimeContext,
} from './types.ts';

export function wakeTargetForInboxRow(
  ctx: TimerRuntimeContext,
  row: { target_actor_id: string; ref_id: string | null; read_urgency: string; created_at?: number },
  seq: number,
  _deliverAt: number,
  fireNow: number,
  reason: WakeupReason,
): void {
  if (isActorTerminal(ctx, row.target_actor_id)) return;
  if (row.read_urgency === 'next') return;
  if (row.read_urgency === 'soon') {
    syncSoonWakeup(ctx, row.target_actor_id);
    return;
  }
  if (ctx.scheduler.notifyExternalWakeup(row.target_actor_id, {
    reason, refId: row.ref_id, inboxSeq: seq, now: fireNow,
  })) {
    ctx.state.totalTimerWakeups += 1;
  }
}

export function deliverDueInboxRow(
  ctx: TimerRuntimeContext,
  row: DueInboxRow,
  deliverAt: number,
  fireNow: number,
  reason: WakeupReason,
): void {
  const seq = Number(row.seq);
  if (ctx.cancelledInboxSeqs.has(seq)) {
    ctx.cancelledInboxSeqs.delete(seq);
    return;
  }
  if (isActorTerminal(ctx, row.target_actor_id)) {
    drainTerminalInboxRowAsync(ctx, seq, row.target_actor_id, fireNow);
    return;
  }
  const parsed = tryParseJsonObj(row.payload);
  const sched = parsed?._schedule as InboxSchedule | undefined;
  if (parsed?.cancelled === true || sched?.cancelled === true) {
    return;
  }
  if (isPeriodicSenderTerminal(ctx, row, sched)) {
    cancelPeriodicSenderTerminalAsync(ctx, seq, row.target_actor_id, parsed, fireNow);
    return;
  }
  const isFutureScheduledRow = row.created_at !== undefined && deliverAt > Number(row.created_at);
  const hasDeliveredAt = row.delivered_at !== null && row.delivered_at !== undefined;
  const alreadyDelivered = isInboxRowAlreadyDelivered(ctx, row, deliverAt, parsed, sched);
  const needsConditionalTimeout = Boolean(
    !alreadyDelivered &&
      sched?.kind === 'conditional' &&
      parsed?.timedOut !== true &&
      parsed?.conditionSatisfiedAt === undefined,
  );
  if (
    !alreadyDelivered &&
    (isFutureScheduledRow || needsConditionalTimeout) &&
    deliveryIssueClosed(ctx, row, parsed)
  ) {
    cancelClosedIssueInboxRowAsync(ctx, seq, row.target_actor_id, parsed, fireNow);
    return;
  }
  // defense-in-depth: never rearm periodic schedules below minPeriodMs (blocks legacy/direct-DB 1ms loops).
  const needsPeriodicRearm =
    sched?.kind === 'periodic' &&
    typeof sched.everyMs === 'number' &&
    Number.isFinite(sched.everyMs) &&
    sched.everyMs >= ctx.state.minPeriodMs &&
    !sched.rearmed && !sched.cancelled;
  // Hydration wakes actors for undrained mail, but delivery already
  // settled the waits that existed then. Replaying it can steal a new
  // wait and overwrite the original hint on an old completion report.
  const needsWaitNotify = !alreadyDelivered && ctx.waitTracker.hasMatchingInboxWait(
    row.target_actor_id, row.sender_id, row.read_urgency, row.kind, parsed ?? row.payload,
  );
  const existingIssueRef = resolveExposureIssueRefForRow(ctx, row, parsed);
  const needsExposureLatch = Boolean(
    !hasDeliveredAt &&
      existingIssueRef !== null &&
      (row.created_at === undefined || deliverAt >= Number(row.created_at)),
  );
  const needsScheduledSyncDelivery =
    !hasDeliveredAt && shouldEmitScheduledSyncDelivery(row, deliverAt, parsed);
  const needsDeliveredStamp = Boolean(!hasDeliveredAt && isFutureScheduledRow);
  if (
    needsPeriodicRearm ||
    needsConditionalTimeout ||
    needsWaitNotify ||
    needsExposureLatch ||
    needsScheduledSyncDelivery ||
    needsDeliveredStamp
  ) {
    const releaseInFlight = ctx.trackInFlightInbox(seq);
    void ctx.cb
      .enqueueWrite((tx) => {
        if (ctx.state.closed) return false;
        if (ctx.cancelledInboxSeqs.has(seq)) {
          return false;
        }
        if (isActorTerminal(ctx, row.target_actor_id)) {
          ctx.stmts.stmtDrainInboxBySeq.run(fireNow, seq);
          return false;
        }
        const fresh = ctx.stmts.stmtInboxBySeq.get(seq) as
          | {
              payload: string;
              drained_at: number | null;
              console_seen_at: number | null;
              delivered_at: number | null;
              deliver_at: number;
              dedup_key: string | null;
            }
          | undefined;
        if (!fresh || (fresh.drained_at !== null && Number(fresh.drained_at) < deliverAt)) {
          return false;
        }
        if (Number(fresh.deliver_at) !== deliverAt) {
          return false;
        }
        const freshParsed = tryParseJsonObj(fresh.payload);
        const freshSched = freshParsed?._schedule as InboxSchedule | undefined;
        if (freshParsed?.cancelled === true || freshSched?.cancelled === true) {
          return false;
        }
        if (isPeriodicSenderTerminal(ctx, row, freshSched ?? sched)) {
          const cancelledPayload = buildCancelledInboxPayload(freshParsed ?? parsed, 'sender_terminal');
          const res = ctx.stmts.stmtCancelInboxRow.run(fireNow, fireNow, cancelledPayload, seq);
          if (Number(res.changes) === 0) {
            ctx.stmts.stmtMarkPeriodicInboxRearmed.run(deliverAt, cancelledPayload, seq);
            ctx.stmts.stmtDrainInboxBySeq.run(fireNow, seq);
          }
          deleteInboxFtsInTx(ctx.db.raw, seq);
          return false;
        }
        const freshHasDeliveredAt = fresh.delivered_at !== null && fresh.delivered_at !== undefined;
        const freshAlreadyDelivered = isInboxRowAlreadyDelivered(
          ctx,
          {
            ...row,
            drained_at: fresh.drained_at,
            console_seen_at: fresh.console_seen_at,
            delivered_at: fresh.delivered_at,
          },
          deliverAt,
          freshParsed ?? parsed,
          freshSched ?? sched,
        );
        const issueClosedNow = deliveryIssueClosed(ctx, row, freshParsed ?? parsed);
        if (issueClosedNow && !freshAlreadyDelivered && (isFutureScheduledRow || needsConditionalTimeout)) {
          const res = ctx.stmts.stmtCancelInboxRow.run(
            fireNow,
            fireNow,
            buildCancelledInboxPayload(freshParsed ?? parsed, 'issue_closed'),
            seq,
          );
          if (Number(res.changes) > 0) deleteInboxFtsInTx(ctx.db.raw, seq);
          return false;
        }
        if (needsConditionalTimeout && !freshAlreadyDelivered) {
          if (fresh.drained_at !== null) return false;
          if (freshParsed && freshParsed.timedOut !== true && freshParsed.conditionSatisfiedAt === undefined) {
            freshParsed.timedOut = true;
            const upd = ctx.stmts.stmtUpdateInboxDeliverAndPayload.run(deliverAt, JSON.stringify(freshParsed), seq);
            if (Number(upd.changes) === 0) return false;
          }
        }
        if (needsPeriodicRearm) {
          if (freshSched?.rearmed) {
            return fresh.drained_at === null;
          }
          if (row.dedup_key && fresh.dedup_key !== row.dedup_key) return false;
          const payload = freshParsed ?? parsed;
          if (!payload || !rearmPeriodicInboxInTx(ctx, row, payload, deliverAt, fireNow, tx, issueClosedNow)) return false;
        } else if (fresh.drained_at !== null) {
          return false;
        }
        if (!issueClosedNow && !freshHasDeliveredAt && row.read_urgency !== 'next' && !(freshParsed ?? parsed)?.cc) {
          ctx.cb.onWorkerDelivery?.(row.target_actor_id, row.sender_id, row.kind, row.ref_id, freshParsed ?? parsed, fireNow, tx);
        }
        if (!freshAlreadyDelivered) {
          ctx.onInboxFromOwner(
            row.target_actor_id,
            row.sender_id,
            row.read_urgency,
            fireNow,
            tx,
            row.kind,
            freshParsed ?? parsed ?? fresh.payload,
            seq,
          );
        }
        if (issueClosedNow && freshAlreadyDelivered && !freshHasDeliveredAt) {
          ctx.stmts.stmtMarkInboxDelivered.run(deliverAt, seq);
        }
        if (!issueClosedNow && !freshHasDeliveredAt && needsExposureLatch && existingIssueRef) {
          ctx.stmts.stmtLatchIssueOwnerExposed.run(fireNow, existingIssueRef);
        }
        if (!issueClosedNow && !freshHasDeliveredAt && needsScheduledSyncDelivery) {
          emitScheduledDeliverySyncInTx(
            ctx,
            {
              ...row,
              drained_at: fresh.drained_at,
              console_seen_at: fresh.console_seen_at,
              delivered_at: fresh.delivered_at,
            },
            seq,
            deliverAt,
            fireNow,
            freshParsed ?? parsed,
            existingIssueRef,
          );
        } else if (!issueClosedNow && !freshHasDeliveredAt && (isFutureScheduledRow || needsConditionalTimeout)) {
          ctx.stmts.stmtMarkInboxDelivered.run(fireNow, seq);
        }
        if (row.sender_id === 'harness' && fresh.dedup_key === AUTOPILOT_WRAPUP && !freshHasDeliveredAt) {
          closeAutopilotInTx(ctx.db.raw, fireNow, deliverAt);
        }
        if (fresh.drained_at === null && row.read_urgency === 'soon') {
          reconcileSoonInTx(ctx, row.target_actor_id, fireNow, tx);
          return false;
        }
        return fresh.drained_at === null;
      })
      .then((shouldWake) => {
        if (shouldWake && !ctx.state.closed && !ctx.cancelledInboxSeqs.has(seq)) {
          wakeTargetForInboxRow(ctx, row, seq, deliverAt, fireNow, reason);
        }
      })
      .catch((err) => {
        const errSource = needsConditionalTimeout
          ? 'conditional_inbox_fire'
          : needsPeriodicRearm
            ? 'periodic_rearm'
            : 'deliver_inbox_wait';
        ctx.recordError(errSource, err, { seq, targetActorId: row.target_actor_id });
        if (!ctx.state.closed && !ctx.cancelledInboxSeqs.has(seq) && !isNonRetryableTimerError(err)) {
          ctx.armInboxTimerInternal(seq, row.target_actor_id, deliverAt, row.ref_id, row.dedup_key, reason, ctx.state.errorRetryMs);
        }
      })
      .finally(releaseInFlight);
    return;
  }
  const fresh = ctx.stmts.stmtInboxBySeq.get(seq) as { drained_at: number | null } | undefined;
  if (fresh && fresh.drained_at === null) {
    wakeTargetForInboxRow(ctx, row, seq, deliverAt, fireNow, reason);
  }
}
