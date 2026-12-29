import {
  activeAutopilotRound, autopilotDirection, readAutopilotRound, readAutopilotUntil,
  AUTOPILOT_CONTINUOUS, AUTOPILOT_KEY, AUTOPILOT_ROUND_KEY, AUTOPILOT_WRAPUP,
} from '../../../../store/src/index.ts';
import type { KernelRequest } from '../types.ts';
import { closeAutopilotInTx, configureDiscoveryInTx } from '../../scheduler/autopilot.ts';
import type { GroupCommitTx } from '../../store/group-commit.ts';
import { upsertKernelMeta } from '../../store/schema.ts';
import { execInboxDrain, execInboxPost, settleCancelledInputs } from './context-inbox.ts';
import { makeInvalidArgument, type KernelHandlerContext } from './handler-context.ts';

function stopRoundInTx(ctx: KernelHandlerContext, round: number[], now: number, tx: GroupCommitTx) {
  const db = ctx.db.raw;
  const reason = 'autopilot_stop';
  const deliveries = db.prepare(`SELECT DISTINCT target_actor_id FROM inbox
    WHERE seq IN (SELECT value FROM json_each(?))`).all(JSON.stringify(round));
  const soonActors = new Set(
    db.prepare(`SELECT DISTINCT target_actor_id FROM inbox
      WHERE drained_at IS NULL AND read_urgency = 'soon'
        AND seq IN (SELECT value FROM json_each(?))`).all(JSON.stringify(round))
      .map(row => String(row.target_actor_id)),
  );
  if (soonActors.size) {
    tx.onCommit(() => {
      for (const actorId of soonActors) ctx.timers.syncSoonWakeup(actorId);
    });
  }
  for (const row of deliveries) {
    const actorId = String(row.target_actor_id);
    const current = ctx.scheduler.getActiveTurn(actorId);
    const selected = current?.claimedRoutes?.filter(r => round.includes(r.seq)).map(r => r.seq) ?? [];
    const active = selected.length ? current : undefined;
    const cancelled = db.prepare(`UPDATE inbox SET drained_at = ? WHERE target_actor_id = ?
      AND drained_at IS NULL AND seq IN (SELECT value FROM json_each(?)) RETURNING seq`)
      .all(now, actorId, JSON.stringify(round)).map(row => Number(row.seq));
    settleCancelledInputs(ctx, actorId, cancelled, selected, active, reason, now);
    if (!active) continue;
    // Same fencing as scoped chat Stop. The broadcast reaches node dispatchers,
    // the connection notification reaches local runners, both by exact turn.
    const { turnId, leaseEpoch, ownerConnId } = active;
    tx.onCommit(() => {
      ctx.broadcastLive?.({ actorId, turnId, kind: 'status', ts: now, text: 'interrupted',
        meta: { interrupt: true, controlOp: 'actor.interrupt', reason } });
      ctx.sendNotifyToConn(ownerConnId, { event: 'interrupt', actorId, turnId, leaseEpoch, reason,
        payload: { actorId, turnId, leaseEpoch, reason, cancelledInboxSeqs: selected } });
    });
  }
}

export function setAutopilotInTx(ctx: KernelHandlerContext, req: Extract<KernelRequest, { op: 'autopilot.set' }>,
  now: number, tx: GroupCommitTx) {
  const { autopilotUntil: until, once, allowDiscovery, discoveryOnly } = req;
  const db = ctx.db.raw;
  const previous = readAutopilotUntil(db, now);
  if (allowDiscovery !== undefined && typeof allowDiscovery !== 'boolean') {
    throw makeInvalidArgument('allowDiscovery must be a boolean');
  }
  if (discoveryOnly) {
    if (once || allowDiscovery === undefined) throw makeInvalidArgument('Expected a lease discovery setting');
    // A toggle must not renew an expired lease or change a different deadline.
    if (until !== null && until === previous) {
      const changed = configureDiscoveryInTx(db, now, previous, until, allowDiscovery);
      if (changed && allowDiscovery) tx.onCommit(() => ctx.timers.onAutopilotStarted());
    }
    return { autopilotUntil: previous };
  }
  if (until !== null && (!Number.isSafeInteger(until) || until <= now)) {
    throw makeInvalidArgument('autopilotUntil must be a future timestamp or null');
  }
  const mutationId = once?.clientMutationId?.trim();
  if (once) {
    if (until !== null) throw makeInvalidArgument('once requires a null deadline');
    const root = ctx.stmts.stmtSelectRootActor.get();
    const retry = mutationId && root
      ? ctx.stmts.stmtSelectInboxByDedupKey.get(root.id, 'cmid:autopilot:' + mutationId, 'harness') : undefined;
    const existing = Number(retry?.seq) || activeAutopilotRound(db);
    if (existing) return { autopilotUntil: previous, inboxSeq: existing };
  }
  const round = readAutopilotRound(db);
  if (round.length) {
    if (!once && until === null) stopRoundInTx(ctx, round, now, tx);
    // Upgrading to a lease preserves in-flight work, but withdraws a queued kickoff.
    else if (until !== null) execInboxDrain(ctx, [round[0]!], now);
    db.prepare('DELETE FROM kernel_meta WHERE key = ?').run(AUTOPILOT_ROUND_KEY);
  }
  // Withdraw only our own reminder. Defer timer cancellation until commit so a
  // rejected replacement leaves the previous deadline fully operational.
  const seqs = db.prepare(`SELECT seq FROM inbox WHERE sender_id = 'harness'
    AND dedup_key = ? AND drained_at IS NULL`).all(AUTOPILOT_WRAPUP).map(row => Number(row.seq));
  if (seqs.length) {
    execInboxDrain(ctx, seqs, now);
    tx.onCommit(() => { for (const seq of seqs) ctx.timers.cancelInboxSeq(seq); });
  }
  if (until === null) {
    closeAutopilotInTx(db, now);
    if (once) {
      const { inboxSeq } = execInboxPost(ctx, {
        targetActorId: 'root', senderId: 'harness', kind: 'autopilot_once', readUrgency: 'now',
        ...(mutationId ? { dedupKey: 'cmid:autopilot:' + mutationId } : {}),
        payload: { text: autopilotDirection('once') },
      }, now, tx);
      upsertKernelMeta(db, AUTOPILOT_ROUND_KEY, JSON.stringify([inboxSeq]), now);
      return { autopilotUntil: null, inboxSeq };
    }
  } else {
    // A replacement can beat the expired lease's timer callback.
    if (previous === null) closeAutopilotInTx(db, now);
    upsertKernelMeta(db, AUTOPILOT_KEY, String(until), now);
    const changed = configureDiscoveryInTx(db, now, previous, until, allowDiscovery ?? false);
    if (until !== AUTOPILOT_CONTINUOUS) {
      execInboxPost(ctx, {
        targetActorId: 'root', senderId: 'harness', kind: 'message', readUrgency: 'now',
        dedupKey: AUTOPILOT_WRAPUP, deliverAt: until,
        payload: { text: '主动推进时段已结束。请收拢在途结果，在主聊向用户简短总结本轮进展和待确认项，不再新派任务。' },
      }, now, tx);
    }
    // The sweeper deduplicates per root. Always re-run it for a changed lease so
    // another idle root is not suppressed by a nudge already queued for a sibling.
    if (previous !== until || (changed && allowDiscovery)) tx.onCommit(() => ctx.timers.onAutopilotStarted());
  }
  return { autopilotUntil: until };
}
