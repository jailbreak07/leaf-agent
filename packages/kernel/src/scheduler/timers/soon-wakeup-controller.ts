import type { GroupCommitTx } from '../../store/group-commit.ts';
import type { SoonAlarm } from '../soon-batches.ts';
import { isActorTerminal } from './periodic-and-terminal-guards.ts';
import { MAX_TIMEOUT_MS, type TimerRuntimeContext } from './types.ts';

// Decide and mark the exact deliveries in the same transaction. Never
// publish an alarm or a wakeup from a rolled-back group-commit operation.
export function reconcileSoonInTx(
  ctx: TimerRuntimeContext,
  actorId: string,
  now: number,
  tx?: GroupCommitTx,
  alarm?: SoonAlarm,
): void {
  if (ctx.state.closed || actorId === 'user') return;
  const current = ctx.soonTimers.get(actorId);
  if (alarm && current !== alarm) return;
  if (isActorTerminal(ctx, actorId)) {
    ctx.soon.closeInTx(actorId);
    if (tx) tx.onCommit(() => cancelSoonWakeup(ctx, actorId));
    else cancelSoonWakeup(ctx, actorId);
    return;
  }
  const ready = ctx.soon.checkInTx(actorId, now, current, !!alarm);
  const committed = () => {
    if (ctx.state.closed) return;
    const delivery = ready ?? current?.retryWakeup;
    try {
      syncSoonWakeup(ctx, actorId, alarm);
      if (!delivery || !ctx.scheduler.hasPendingInbox(actorId, now)) return;
      const { seq: inboxSeq, ref_id: refId } = delivery;
      if (!alarm) {
        ctx.scheduler.notifyInboxEnqueued(actorId, { inboxSeq, refId, now, reason: 'inbox' });
      } else if (ctx.scheduler.notifyExternalWakeup(actorId, { inboxSeq, refId, now, reason: 'timer', requirePendingInbox: true })) {
        ctx.state.totalTimerWakeups += 1;
      }
    } catch (err) {
      // The transaction already committed. Retry notification against
      // the current queue without depending on the row still being unmarked.
      ctx.recordError('soon_wakeup', err, { actorId });
      const pending = ctx.soonTimers.get(actorId) ?? current;
      armSoonTimer(ctx, actorId, {
        epoch: null, fireAt: now, inboxSeq: delivery?.seq ?? 0, refId: delivery?.ref_id ?? null, ...pending,
        delay: ctx.state.errorRetryMs, retryWakeup: delivery,
      });
    }
  };
  if (tx) tx.onCommit(committed);
  else committed();
}

// A turn can settle at a boundary before its lease is released. Recheck
// after both events and let an already queued idle sweep carry its hint.
export function recheckAfterRelease(ctx: TimerRuntimeContext, actorId: string): void {
  if (ctx.state.closed || !ctx.scheduler.adaptiveSoon || !ctx.soonTimers.size) return;
  const parent = (ctx.stmts.stmtActorStatus.get(actorId) as { parent_id?: unknown } | undefined)?.parent_id;
  for (const target of [actorId, parent]) {
    if (typeof target !== 'string' || !ctx.soonTimers.get(target)?.budget || ctx.rechecking.has(target)) continue;
    ctx.rechecking.add(target);
    queueMicrotask(() => {
      ctx.rechecking.delete(target);
      if (!ctx.state.closed && ctx.soonTimers.get(target)?.budget) recheckSoon(ctx, target);
    });
  }
}

// Some platforms pause Node timers during suspend. A gap on the
// next request prompts a check against uptime, never a wall-clock flush.
export function checkSoonAfterClockChange(ctx: TimerRuntimeContext, monotonicNow: number): void {
  if (!ctx.soonTimers.size || !ctx.scheduler.adaptiveSoon) return;
  const offset = Date.now() - monotonicNow;
  if (Math.abs(offset - ctx.state.clockOffset) < 1000) return;
  ctx.state.clockOffset = offset;
  for (const [actorId, alarm] of ctx.soonTimers) {
    if (alarm.budget) recheckSoon(ctx, actorId, alarm);
  }
}

export function recheckSoon(ctx: TimerRuntimeContext, actorId: string, alarm?: SoonAlarm): void {
  void ctx.cb.enqueueWrite(tx => reconcileSoonInTx(ctx, actorId, Date.now(), tx, alarm)).catch(err => {
    ctx.recordError('soon_wakeup', err, { actorId });
    const current = ctx.soonTimers.get(actorId);
    if (!ctx.state.closed && current && (!alarm || current === alarm)) {
      armSoonTimer(ctx, actorId, { ...current, delay: ctx.state.errorRetryMs });
    }
  });
}

export function syncSoonWakeup(ctx: TimerRuntimeContext, actorId: string, fired?: SoonAlarm): void {
  if (ctx.state.closed) return;
  const existing = ctx.soonTimers.get(actorId);
  const next = ctx.soon.nextAlarm(actorId, Date.now(), existing);
  if (!next || isActorTerminal(ctx, actorId)) return cancelSoonWakeup(ctx, actorId);
  if (existing !== fired && existing?.epoch === next.epoch && existing.fireAt === next.fireAt &&
      existing.inboxSeq === next.inboxSeq && next.delay > 0) return;
  armSoonTimer(ctx, actorId, next);
}

export function armSoonTimer(ctx: TimerRuntimeContext, actorId: string, alarm: SoonAlarm): void {
  cancelSoonWakeup(ctx, actorId);
  const delay = Math.min(Math.max(0, Math.ceil(alarm.delay)), MAX_TIMEOUT_MS);
  const timer = setTimeout(() => {
    const current = ctx.soonTimers.get(actorId);
    if (ctx.state.closed || current?.timer !== timer) return;
    recheckSoon(ctx, actorId, current);
  }, delay);
  timer.unref();
  ctx.soonTimers.set(actorId, { ...alarm, timer });
}

export function cancelSoonWakeup(ctx: TimerRuntimeContext, targetActorId: string): void {
  const existing = ctx.soonTimers.get(targetActorId);
  if (existing) { clearTimeout(existing.timer); ctx.soonTimers.delete(targetActorId); }
}
