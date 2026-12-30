import {
  isValidConditionSchedule,
  tryParseJsonObj,
  type ParsedConditionSchedule,
} from '../time-parser.ts';
import type { WakeupReason } from '../turn-scheduler.ts';
import { armConditionalInboxTimer } from './conditional-timers.ts';
import { deliverDueInboxRow } from './inbox-delivery.ts';
import {
  cancelClosedIssueInboxRowAsync,
  cancelPeriodicSenderTerminalAsync,
  deliveryIssueClosed,
  drainTerminalInboxRowAsync,
  isActorTerminal,
  isPeriodicSenderTerminal,
} from './periodic-and-terminal-guards.ts';
import { isInboxRowAlreadyDelivered } from './scheduled-sync-delivery.ts';
import { cancelSoonWakeup, reconcileSoonInTx } from './soon-wakeup-controller.ts';
import {
  MAX_CANCELLED_INBOX_SEQS,
  MAX_TIMEOUT_MS,
  type InboxSchedule,
  type TimerRuntimeContext,
} from './types.ts';

export function removeInboxDedupEntry(
  ctx: TimerRuntimeContext,
  targetActorId: string,
  dedupKey: string | null,
  seq: number,
): void {
  if (!dedupKey) return;
  const mapKey = `${targetActorId}\0${dedupKey}`;
  const set = ctx.inboxDedupSeq.get(mapKey);
  if (!set) return;
  set.delete(seq);
  if (set.size === 0) ctx.inboxDedupSeq.delete(mapKey);
}

export function trackInFlightInbox(ctx: TimerRuntimeContext, seq: number): () => void {
  ctx.inFlightInboxSeqs.set(seq, (ctx.inFlightInboxSeqs.get(seq) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const next = (ctx.inFlightInboxSeqs.get(seq) ?? 1) - 1;
    if (next <= 0) {
      ctx.inFlightInboxSeqs.delete(seq);
      ctx.cancelledInboxSeqs.delete(seq);
    } else {
      ctx.inFlightInboxSeqs.set(seq, next);
    }
  };
}

export function markInboxSeqCancelled(ctx: TimerRuntimeContext, seq: number): void {
  if (!ctx.inFlightInboxSeqs.has(seq)) {
    ctx.cancelledInboxSeqs.delete(seq);
    return;
  }
  ctx.cancelledInboxSeqs.delete(seq);
  ctx.cancelledInboxSeqs.add(seq);
  while (ctx.cancelledInboxSeqs.size > MAX_CANCELLED_INBOX_SEQS) {
    const oldest = ctx.cancelledInboxSeqs.values().next().value;
    if (oldest === undefined) break;
    ctx.cancelledInboxSeqs.delete(oldest);
  }
}

export function clearInMemoryInboxTimers(ctx: TimerRuntimeContext): void {
  for (const entry of ctx.inboxTimers.values()) clearTimeout(entry.timer);
  ctx.inboxTimers.clear();
  ctx.inboxDedupSeq.clear();
  ctx.cancelledInboxSeqs.clear();
  ctx.inFlightInboxSeqs.clear();
  for (const s of ctx.soonTimers.values()) clearTimeout(s.timer);
  ctx.soonTimers.clear();
  for (const c of ctx.conditionalTimers.values()) clearTimeout(c.timer);
  ctx.conditionalTimers.clear();
}

export function onActorTerminal(ctx: TimerRuntimeContext, actorId: string): void {
  cancelSoonWakeup(ctx, actorId);
  const now = Date.now();
  for (const [seq, entry] of [...ctx.inboxTimers.entries()]) {
    if (entry.targetActorId === actorId) {
      clearTimeout(entry.timer);
      ctx.inboxTimers.delete(seq);
      removeInboxDedupEntry(ctx, actorId, entry.dedupKey, seq);
      drainTerminalInboxRowAsync(ctx, seq, actorId, now);
    }
  }
  const actorDedupPrefix = `${actorId}\0`;
  for (const [mapKey, set] of [...ctx.inboxDedupSeq.entries()]) {
    if (!mapKey.startsWith(actorDedupPrefix)) continue;
    for (const seq of [...set]) {
      if (!ctx.conditionalTimers.has(seq) && !ctx.inboxTimers.has(seq)) {
        set.delete(seq);
      }
    }
    if (set.size === 0) ctx.inboxDedupSeq.delete(mapKey);
  }
  for (const entry of [...ctx.conditionalTimers.values()]) {
    if (
      entry.targetActorId === actorId ||
      entry.condition.clauses.some((c) => c.kind === 'agent_idle' && c.actorId === actorId)
    ) {
      clearTimeout(entry.timer);
      entry.checkNow();
    }
  }
}

export function cancelInboxSeq(ctx: TimerRuntimeContext, seq: number): void {
  const prevTimer = ctx.inboxTimers.get(seq);
  if (prevTimer) { clearTimeout(prevTimer.timer); ctx.inboxTimers.delete(seq); }
  const prevCond = ctx.conditionalTimers.get(seq);
  if (prevCond) { clearTimeout(prevCond.timer); ctx.conditionalTimers.delete(seq); }
  for (const [k, set] of ctx.inboxDedupSeq.entries()) {
    set.delete(seq);
    if (set.size === 0) ctx.inboxDedupSeq.delete(k);
  }
  markInboxSeqCancelled(ctx, seq);
}

export function cancelInboxDedup(
  ctx: TimerRuntimeContext,
  targetActorId: string,
  dedupKey: string,
  onlySeqs?: readonly number[],
): void {
  if (onlySeqs !== undefined) {
    for (const s of onlySeqs) {
      cancelInboxSeq(ctx, s);
    }
    return;
  }
  const mapKey = `${targetActorId}\0${dedupKey}`;
  const prevSeqs = ctx.inboxDedupSeq.get(mapKey);
  if (!prevSeqs || prevSeqs.size === 0) return;
  const toCancel = [...prevSeqs];
  ctx.inboxDedupSeq.delete(mapKey);
  for (const prevSeq of toCancel) {
    const prevTimer = ctx.inboxTimers.get(prevSeq);
    if (prevTimer) { clearTimeout(prevTimer.timer); ctx.inboxTimers.delete(prevSeq); }
    const prevCond = ctx.conditionalTimers.get(prevSeq);
    if (prevCond) { clearTimeout(prevCond.timer); ctx.conditionalTimers.delete(prevSeq); }
    markInboxSeqCancelled(ctx, prevSeq);
  }
}

export function armInboxTimerInternal(
  ctx: TimerRuntimeContext,
  seq: number,
  targetActorId: string,
  deliverAt: number,
  refId: string | null,
  dedupKey: string | null,
  reason: WakeupReason,
  delayOverride?: number,
): void {
  if (ctx.state.closed) return;
  ctx.cancelledInboxSeqs.delete(seq);
  if (delayOverride === undefined && isActorTerminal(ctx, targetActorId)) {
    drainTerminalInboxRowAsync(ctx, seq, targetActorId, Date.now());
    return;
  }

  const existing = ctx.inboxTimers.get(seq);
  if (existing) {
    clearTimeout(existing.timer);
    ctx.inboxTimers.delete(seq);
    if (existing.dedupKey && (existing.targetActorId !== targetActorId || existing.dedupKey !== dedupKey)) {
      removeInboxDedupEntry(ctx, existing.targetActorId, existing.dedupKey, seq);
    }
  }
  if (dedupKey) {
    const mapKey = `${targetActorId}\0${dedupKey}`;
    let set = ctx.inboxDedupSeq.get(mapKey);
    if (!set) {
      set = new Set<number>();
      ctx.inboxDedupSeq.set(mapKey, set);
    }
    set.add(seq);
  }

  const now = Date.now();
  const rawDelay = delayOverride !== undefined ? delayOverride : deliverAt - now;
  const delay = Number.isFinite(rawDelay) ? Math.min(Math.max(0, rawDelay), MAX_TIMEOUT_MS) : ctx.state.errorRetryMs;

  const timer = setTimeout(() => {
    const cur = ctx.inboxTimers.get(seq);
    if (cur?.timer === timer) ctx.inboxTimers.delete(seq);
    if (ctx.state.closed) return;
    if (ctx.cancelledInboxSeqs.has(seq)) {
      ctx.cancelledInboxSeqs.delete(seq);
      return;
    }

    const fireNow = Date.now();
    if (fireNow < deliverAt) {
      armInboxTimerInternal(ctx, seq, targetActorId, deliverAt, refId, dedupKey, reason);
      return;
    }

    if (dedupKey) {
      const mapKey = `${targetActorId}\0${dedupKey}`;
      const set = ctx.inboxDedupSeq.get(mapKey);
      if (set) {
        set.delete(seq);
        if (set.size === 0) ctx.inboxDedupSeq.delete(mapKey);
      }
    }
    try {
      const row = ctx.stmts.stmtInboxBySeq.get(seq) as {
        seq: number; target_actor_id: string; sender_id: string; kind: string;
        ref_id: string | null; payload: string; read_urgency: string;
        dedup_key: string | null; drained_at: number | null;
        console_seen_at?: number | null; delivered_at?: number | null;
        deliver_at: number; created_at?: number;
      } | undefined;
      if (!row || (row.drained_at !== null && Number(row.drained_at) < deliverAt)) return;
      if (Number(row.deliver_at) !== deliverAt) return;
      const parsedRow = tryParseJsonObj(row.payload);
      const rowSched = parsedRow?._schedule as InboxSchedule | undefined;
      if (parsedRow?.cancelled === true || rowSched?.cancelled === true) return;
      if (isActorTerminal(ctx, row.target_actor_id)) {
        drainTerminalInboxRowAsync(ctx, seq, row.target_actor_id, fireNow);
        return;
      }
      if (isPeriodicSenderTerminal(ctx, row, rowSched)) {
        cancelPeriodicSenderTerminalAsync(ctx, seq, row.target_actor_id, parsedRow, fireNow);
        return;
      }
      deliverDueInboxRow(ctx, row, deliverAt, fireNow, reason);
    } catch (err) {
      ctx.recordError('inbox_timer', err, { seq, targetActorId });
      if (!ctx.state.closed && !ctx.cancelledInboxSeqs.has(seq)) {
        armInboxTimerInternal(ctx, seq, targetActorId, deliverAt, refId, dedupKey, reason, ctx.state.errorRetryMs);
      }
    }
  }, delay);

  timer.unref();
  ctx.inboxTimers.set(seq, { timer, targetActorId, dedupKey });
}

export function hydrateInboxTimers(ctx: TimerRuntimeContext, now: number): void {
  const targets = ctx.soon.pendingTargets();
  if (targets.length) {
    const hooks: Array<() => void> = [];
    ctx.db.inTransaction(() => {
      for (const actorId of targets) reconcileSoonInTx(ctx, actorId, now, { onCommit: hook => hooks.push(hook) });
    });
    for (const hook of hooks) hook();
  }
  const rows = ctx.stmts.stmtUndrainedInbox.all() as Array<{
    seq: number; target_actor_id: string; sender_id: string; kind: string;
    ref_id: string | null; payload: string; read_urgency: string;
    deliver_at: number; dedup_key: string | null; console_seen_at: number | null;
    delivered_at: number | null; created_at: number;
  }>;

  for (const row of rows) {
    const seq = Number(row.seq);
    const deliverAt = Number(row.deliver_at);
    if (isActorTerminal(ctx, row.target_actor_id)) {
      drainTerminalInboxRowAsync(ctx, seq, row.target_actor_id, now);
      continue;
    }
    const parsed = tryParseJsonObj(row.payload);
    const sched = parsed?._schedule as { kind?: string; condition?: ParsedConditionSchedule; rearmed?: boolean; cancelled?: boolean } | undefined;
    if (parsed?.cancelled === true || sched?.cancelled === true) {
      continue;
    }
    if (isPeriodicSenderTerminal(ctx, row, sched)) {
      cancelPeriodicSenderTerminalAsync(ctx, seq, row.target_actor_id, parsed, now);
      continue;
    }
    const alreadyDelivered = isInboxRowAlreadyDelivered(ctx, row, deliverAt, parsed, sched);
    if (sched?.kind === 'conditional' && sched.condition && deliverAt > now) {
      if (alreadyDelivered) {
        continue;
      }
      if (deliveryIssueClosed(ctx, row, parsed)) {
        cancelClosedIssueInboxRowAsync(ctx, seq, row.target_actor_id, parsed, now);
        continue;
      }
      if (isValidConditionSchedule(sched.condition, now)) {
        armConditionalInboxTimer(ctx, seq, row.target_actor_id, sched.condition, row.ref_id, row.dedup_key);
      }
      continue;
    }
    if (deliverAt <= now) {
      deliverDueInboxRow(ctx, row, deliverAt, now, 'timer');
    } else if (!alreadyDelivered) {
      if (deliveryIssueClosed(ctx, row, parsed)) {
        cancelClosedIssueInboxRowAsync(ctx, seq, row.target_actor_id, parsed, now);
        continue;
      }
      armInboxTimerInternal(ctx, seq, row.target_actor_id, deliverAt, row.ref_id, row.dedup_key, 'timer');
    }
  }
}
