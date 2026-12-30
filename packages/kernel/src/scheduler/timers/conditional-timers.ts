import { deleteInboxFtsInTx } from '../../store/search-index-writer.ts';
import {
  stepConditionCheck,
  tryParseJsonObj,
  type ParsedConditionSchedule,
} from '../time-parser.ts';
import { wakeTargetForInboxRow } from './inbox-delivery.ts';
import {
  cancelClosedIssueInboxRowAsync,
  deliveryIssueClosed,
  drainTerminalInboxRowAsync,
  isActorTerminal,
} from './periodic-and-terminal-guards.ts';
import {
  emitScheduledDeliverySyncInTx,
  isInboxRowAlreadyDelivered,
  resolveExposureIssueRefForRow,
} from './scheduled-sync-delivery.ts';
import { reconcileSoonInTx } from './soon-wakeup-controller.ts';
import {
  MAX_TIMEOUT_MS,
  buildCancelledInboxPayload,
  isNonRetryableTimerError,
  type InboxSchedule,
  type TimerRuntimeContext,
} from './types.ts';

export function armConditionalInboxTimer(
  ctx: TimerRuntimeContext,
  seq: number,
  targetActorId: string,
  condition: ParsedConditionSchedule,
  refId: string | null,
  dedupKey: string | null,
): void {
  if (ctx.state.closed) return;
  ctx.cancelledInboxSeqs.delete(seq);
  if (isActorTerminal(ctx, targetActorId)) {
    drainTerminalInboxRowAsync(ctx, seq, targetActorId, Date.now());
    return;
  }
  const prev = ctx.conditionalTimers.get(seq);
  if (prev) { clearTimeout(prev.timer); ctx.conditionalTimers.delete(seq); }
  const dedupMapKey = dedupKey ? `${targetActorId}\0${dedupKey}` : null;
  const trackDedup = () => {
    if (!dedupMapKey) return;
    let set = ctx.inboxDedupSeq.get(dedupMapKey);
    if (!set) {
      set = new Set<number>();
      ctx.inboxDedupSeq.set(dedupMapKey, set);
    }
    set.add(seq);
  };
  const clearDedup = () => {
    if (!dedupMapKey) return;
    const set = ctx.inboxDedupSeq.get(dedupMapKey);
    if (!set) return;
    set.delete(seq);
    if (set.size === 0) ctx.inboxDedupSeq.delete(dedupMapKey);
  };
  trackDedup();
  const runCheck = () => {
    if (ctx.state.closed) { ctx.conditionalTimers.delete(seq); return; }
    if (ctx.cancelledInboxSeqs.has(seq)) {
      ctx.cancelledInboxSeqs.delete(seq);
      ctx.conditionalTimers.delete(seq);
      clearDedup();
      return;
    }
    let row:
      | {
          seq: number; target_actor_id: string; sender_id: string; kind: string;
          ref_id: string | null; payload: string; read_urgency: string;
          drained_at: number | null; console_seen_at?: number | null;
          delivered_at?: number | null; deliver_at: number; created_at?: number;
        }
      | undefined;
    let fireNow: number;
    let step: ReturnType<typeof stepConditionCheck>;
    try {
      row = ctx.stmts.stmtInboxBySeq.get(seq) as typeof row;
      if (!row || row.drained_at !== null) { ctx.conditionalTimers.delete(seq); clearDedup(); return; }
      const parsedRow = tryParseJsonObj(row.payload);
      const rowSched = parsedRow?._schedule as InboxSchedule | undefined;
      if (
        parsedRow?.cancelled === true ||
        rowSched?.cancelled === true ||
        isInboxRowAlreadyDelivered(ctx, row, Number(row.deliver_at), parsedRow, rowSched)
      ) {
        ctx.conditionalTimers.delete(seq);
        clearDedup();
        return;
      }
      if (isActorTerminal(ctx, row.target_actor_id)) {
        ctx.conditionalTimers.delete(seq);
        clearDedup();
        drainTerminalInboxRowAsync(ctx, seq, row.target_actor_id, Date.now());
        return;
      }
      if (deliveryIssueClosed(ctx, row, parsedRow)) {
        ctx.conditionalTimers.delete(seq);
        clearDedup();
        cancelClosedIssueInboxRowAsync(ctx, seq, row.target_actor_id, parsedRow, Date.now());
        return;
      }

      fireNow = Date.now();
      const [load1, load5] = ctx.state.loadAvgProvider();
      step = stepConditionCheck(
        condition,
        {
          load1, load5,
          isActorIdle: (actorId) =>
            !ctx.scheduler.getActiveTurn(actorId) &&
            !ctx.scheduler.isActorRecovering(actorId) &&
            (ctx.stmts.stmtActorStatus.get(actorId) as { status: string } | undefined)?.status === 'idle',
          isActorTerminal: (actorId) => isActorTerminal(ctx, actorId),
        },
        state.satisfiedSince, fireNow,
      );
    } catch (err) {
      ctx.recordError('conditional_inbox_check', err, { seq, targetActorId });
      if (!ctx.state.closed && ctx.conditionalTimers.get(seq) === state) {
        scheduleTick(Math.min(ctx.state.conditionPollMs, ctx.state.errorRetryMs));
      }
      return;
    }

    state.satisfiedSince = step.satisfiedSince;
    if (!step.shouldFire) { scheduleTick(); return; }

    ctx.conditionalTimers.delete(seq);
    clearDedup();
    const parsedPayload = tryParseJsonObj(row.payload);
    const exposureIssueRef = resolveExposureIssueRefForRow(
      ctx,
      { ...row, ref_id: row.ref_id ?? refId },
      parsedPayload,
    );
    const releaseInFlight = ctx.trackInFlightInbox(seq);
    void ctx.cb
      .enqueueWrite((tx) => {
        if (ctx.state.closed || ctx.cancelledInboxSeqs.has(seq) || isActorTerminal(ctx, row.target_actor_id)) return false;
        const fresh = ctx.stmts.stmtInboxBySeq.get(seq) as
          | {
              payload: string;
              drained_at: number | null;
              console_seen_at: number | null;
              delivered_at: number | null;
              deliver_at: number;
            }
          | undefined;
        if (!fresh || fresh.drained_at !== null) return false;
        const freshParsed = tryParseJsonObj(fresh.payload);
        const freshSched = freshParsed?._schedule as InboxSchedule | undefined;
        if (
          freshParsed?.cancelled === true ||
          freshSched?.cancelled === true ||
          isInboxRowAlreadyDelivered(
            ctx,
            {
              ...row,
              drained_at: fresh.drained_at,
              console_seen_at: fresh.console_seen_at,
              delivered_at: fresh.delivered_at,
            },
            Number(fresh.deliver_at),
            freshParsed ?? parsedPayload,
            freshSched,
          )
        ) {
          return false;
        }
        if (deliveryIssueClosed(ctx, row, freshParsed ?? parsedPayload)) {
          const res = ctx.stmts.stmtCancelInboxRow.run(
            fireNow,
            fireNow,
            buildCancelledInboxPayload(freshParsed ?? parsedPayload, 'issue_closed'),
            seq,
          );
          if (Number(res.changes) > 0) deleteInboxFtsInTx(ctx.db.raw, seq);
          return false;
        }
        const deliveredPayload: Record<string, unknown> = {
          ...(freshParsed ?? parsedPayload),
          ...(step.terminatedActorId
            ? { timedOut: true, terminatedReason: 'watched_actor_terminal', terminatedActorId: step.terminatedActorId }
            : step.timedOut ? { timedOut: true } : { conditionSatisfiedAt: fireNow }),
        };
        const upd = ctx.stmts.stmtUpdateInboxDeliverAndPayload.run(fireNow, JSON.stringify(deliveredPayload), seq);
        if (Number(upd.changes) === 0) return false;
        if (row.read_urgency !== 'next' && !deliveredPayload.cc) {
          ctx.cb.onWorkerDelivery?.(row.target_actor_id, row.sender_id, row.kind, row.ref_id, deliveredPayload, fireNow, tx);
        }
        ctx.onInboxFromOwner(
          row.target_actor_id,
          row.sender_id,
          row.read_urgency,
          fireNow,
          tx,
          row.kind,
          deliveredPayload,
          seq,
        );
        // Latch `owner_exposed_at` on satisfied conditional fire path too (parity with deliverDueInboxRow).
        if (exposureIssueRef) {
          ctx.stmts.stmtLatchIssueOwnerExposed.run(fireNow, exposureIssueRef);
        }
        try {
          ctx.stmts.stmtAlignOwnerRequestCreatedAt.run(fireNow, seq);
        } catch {
          // ignore on minimal fixtures without owner_requests table
        }
        emitScheduledDeliverySyncInTx(
          ctx,
          {
            ...row,
            ref_id: row.ref_id ?? refId,
            drained_at: fresh.drained_at,
            console_seen_at: fresh.console_seen_at,
            delivered_at: fresh.delivered_at,
          },
          seq,
          fireNow,
          fireNow,
          deliveredPayload,
          exposureIssueRef,
          true,
        );
        ctx.stmts.stmtMarkInboxDelivered.run(fireNow, seq);
        if (row.read_urgency === 'soon') {
          reconcileSoonInTx(ctx, row.target_actor_id, fireNow, tx);
          return false;
        }
        return true;
      })
      .then((fired) => {
        if (fired && !ctx.state.closed && !ctx.cancelledInboxSeqs.has(seq)) {
          wakeTargetForInboxRow(ctx, { ...row, ref_id: row.ref_id ?? refId }, seq, fireNow, fireNow, 'timer');
        }
      })
      .catch((err) => {
        ctx.recordError('conditional_inbox_fire', err, { seq, targetActorId });
        if (
          !ctx.state.closed &&
          !ctx.cancelledInboxSeqs.has(seq) &&
          !ctx.conditionalTimers.has(seq) &&
          !isNonRetryableTimerError(err)
        ) {
          ctx.conditionalTimers.set(seq, state);
          trackDedup();
          scheduleTick(Math.min(ctx.state.conditionPollMs, ctx.state.errorRetryMs));
        }
      })
      .finally(releaseInFlight);
  };

  const state = { timer: setTimeout(() => {}, 0), satisfiedSince: null as number | null, targetActorId, condition, checkNow: runCheck };
  clearTimeout(state.timer);

  const scheduleTick = (delayMs: number = ctx.state.conditionPollMs) => {
    if (ctx.state.closed) return;
    const safeDelay = Number.isFinite(delayMs) ? Math.max(0, delayMs) : ctx.state.errorRetryMs;
    const targetAt = Date.now() + safeDelay;
    const armStep = () => {
      if (ctx.state.closed || ctx.conditionalTimers.get(seq) !== state) return;
      const remaining = targetAt - Date.now();
      const clamped = Math.min(Math.max(0, remaining), MAX_TIMEOUT_MS);
      state.timer = setTimeout(() => {
        if (ctx.state.closed || ctx.conditionalTimers.get(seq) !== state) return;
        if (Date.now() < targetAt) {
          armStep();
          return;
        }
        runCheck();
      }, clamped);
      state.timer.unref();
    };
    armStep();
  };
  ctx.conditionalTimers.set(seq, state);
  scheduleTick();
}
