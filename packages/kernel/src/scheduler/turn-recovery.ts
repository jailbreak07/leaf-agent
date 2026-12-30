import { inboxDueSql, soonInboxReadySql } from '../../../store/src/index.ts';
// Durable post-deploy / crash / disconnect turn recovery for @leaf/kernel:
// When a runner disconnects mid-turn or leaf-kernel restarts with actors still in 'running' state
// (or with an orphaned 'running' row in `turn_attempts`), settles ONLY the durably claimed
// `turn_attempt_inbox` seqs using the attempt's persisted `max_attempts`, writes the write-only
// `messages_meta` `turnRetry` audit marker, and drains + escalates once attempts are exhausted.
// Missing durable ownership = unknown ownership: legacy running actors without a durable running
// `turn_attempts` row are reset to 'idle' with ALL pending inbox messages preserved untouched.

import { RELEASE_CANARY_ACTOR_ID } from '../../../platform/src/index.ts';
import type { GroupCommitTx } from '../store/group-commit.ts';
import { isTerminalActorStatus } from '../store/schema.ts';
import { indexMessageMetaInTx } from '../store/search-index-writer.ts';
import type { KernelHandlerContext } from '../protocol/handlers/handler-context.ts';
import { execRecordReleaseTurnOutcome } from '../protocol/handlers/release-outcomes.ts';
import { execInboxPost } from '../protocol/handlers/context.ts';
import {
  emitUndrainedClaimReceiptSyncInTx,
  findPriorAttemptsBySeqInDb,
  getRunningTurnAttemptInDb,
  isShutdownInterruption,
  restoreInterruptedTakesInTx,
  type TurnAttemptStatus,
} from './turn-attempts.ts';

type RecoveryCompletionInboxRow = {
  seq: number;
  target_actor_id: string;
  kind: string;
  payload: string;
  deliver_at: number;
  created_at: number;
};

const NON_DELIVERY_COMPLETION_KINDS = new Set([
  'alarm',
  'idle_sweep',
  'wait.satisfied',
  'issue.read',
  'drain',
  'seen',
  'compact',
  'memory.changed',
  'settings.update',
  'delivery_hint',
]);

/**
 * A post-end write is a durable completion boundary only when it carries the
 * exact execution identity of the interrupted attempt.  In particular, a
 * previous turn's `end=true` report must never settle a later turn that happens
 * to be recovered in the same startup sweep.  `leaseEpoch` is stamped into the
 * payload by the capability proxy or direct inbox handler for this recovery
 * fence. Rows without that stamp are deliberately ignored because their turn
 * identity is insufficient when callers reuse a turn id across leases.
 */
function hasDurableCompletionPostForAttempt(
  ctx: KernelHandlerContext,
  actor: { id: string; kind: string; parent_id: string | null },
  attempt: { turnId: string; leaseEpoch: number },
  now: number,
): boolean {
  const rows = ctx.db.raw
    .prepare(
      `SELECT seq, target_actor_id, kind, payload, deliver_at, created_at
       FROM inbox
       WHERE sender_id = ?
         AND json_valid(payload)
         AND json_extract(payload, '$.turnId') = ?
         AND json_extract(payload, '$.leaseEpoch') = ?
         AND (json_extract(payload, '$.end') = 1
           OR json_extract(payload, '$.endTurn') = 1
           OR json_extract(payload, '$.ctxPostEnd') = 1)
         AND deliver_at <= ?`,
    )
    .all(actor.id, attempt.turnId, attempt.leaseEpoch, now) as RecoveryCompletionInboxRow[];
  if (rows.length === 0) return false;

  const rootRows = actor.kind === 'worker'
    ? ctx.db.raw
      .prepare(`SELECT id FROM actors WHERE kind = 'root' AND status NOT IN ('exited', 'killed', 'closed', 'held')`)
      .all() as Array<{ id: string }>
    : [];
  const rootIds = new Set(rootRows.map((r) => r.id));
  const parentId = actor.parent_id?.trim() || null;
  const parentIsRoot = parentId
    ? Boolean(ctx.db.raw
      .prepare(`SELECT 1 FROM actors WHERE id = ? AND kind = 'root' AND status NOT IN ('exited', 'killed', 'closed', 'held')`)
      .get(parentId))
    : false;

  return rows.some((row) => {
    let payload: Record<string, unknown>;
    try {
      const parsed = JSON.parse(row.payload) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
      payload = parsed as Record<string, unknown>;
    } catch {
      return false;
    }
    if (!row.kind.trim() || NON_DELIVERY_COMPLETION_KINDS.has(row.kind.trim().toLowerCase())) return false;
    const completionText = typeof payload.body === 'string' ? payload.body : payload.text;
    if (typeof completionText !== 'string' || completionText.trim().length === 0) return false;
    // A delayed or periodic post is not a completion of the current turn even
    // when its delivery has become due by the time recovery runs.
    if (
      (typeof payload.when === 'string' ? payload.when.trim().length > 0 : payload.when !== undefined && payload.when !== null) ||
      (payload._schedule !== undefined && payload._schedule !== null) ||
      row.deliver_at > row.created_at
    ) return false;
    if (payload.turnId !== attempt.turnId || Number(payload.leaseEpoch) !== attempt.leaseEpoch) return false;
    if (row.target_actor_id === actor.id) return false;
    if (actor.kind === 'worker' && parentId) {
      const targetsParent = row.target_actor_id === parentId ||
        (parentId === 'root' && (row.target_actor_id === 'root' || rootIds.has(row.target_actor_id))) ||
        (row.target_actor_id === 'root' && parentIsRoot);
      if (!targetsParent) return false;
    }
    // `kind` is intentionally not used as an attribution key. The lease fence,
    // sender, target, and completion marker above are the durable contract.
    return true;
  });
}

export type TurnRecoverySource = 'kernel_restart' | 'runner_disconnect' | 'runner_drain' | 'turn_lease_expired';

export interface InterruptedActorRecoveryInput {
  id: string;
  name?: string | null;
  kind?: string | null;
  parentId?: string | null;
}

export interface TurnRecoveryResult {
  resumedActorIds: string[];
  exhaustedActorIds: string[];
}

function selectUndrainedInboxRowsBySeqs(
  ctx: KernelHandlerContext,
  actorId: string,
  seqs: readonly number[],
): Array<{ seq: number; sender_id: string; kind: string; payload: string }> {
  const clean = [...new Set(seqs.filter((s) => Number.isInteger(s) && s > 0))];
  if (clean.length === 0) return [];
  const placeholders = clean.map(() => '?').join(', ');
  return ctx.db.raw
    .prepare(
      `SELECT seq, sender_id, kind, payload FROM inbox
       WHERE target_actor_id = ? AND drained_at IS NULL AND seq IN (${placeholders})
       ORDER BY seq ASC`,
    )
    .all(actorId, ...clean) as Array<{ seq: number; sender_id: string; kind: string; payload: string }>;
}

/**
 * Settle an existing durable `running` TurnAttempt row + its `turn_attempt_inbox` rows.
 * Enforces conditional `status = 'running'` transitions and propagates all SQLite errors
 * so the enclosing transaction rolls back atomically on failure.
 */
function settleRecoveredRunningAttemptInTx(
  ctx: KernelHandlerContext,
  opts: {
    actorId: string;
    attemptId: string;
    attemptStatusBySeq: ReadonlyMap<number, { attemptNum: number; status: TurnAttemptStatus }>;
    attemptStatus: TurnAttemptStatus;
    reason: string;
    recoverySource: TurnRecoverySource;
    now: number;
  },
): void {
  let maxAttemptNum = 1;
  for (const info of opts.attemptStatusBySeq.values()) {
    if (info.attemptNum > maxAttemptNum) maxAttemptNum = info.attemptNum;
  }
  const res = ctx.db.raw
    .prepare(
      `UPDATE turn_attempts
       SET status = ?,
           attempt_num = MAX(attempt_num, ?),
           failure_reason = ?,
           recovery_source = ?,
           settled_at = ?,
           updated_at = ?
       WHERE actor_id = ? AND attempt_id = ? AND status = 'running'`,
    )
    .run(
      opts.attemptStatus,
      maxAttemptNum,
      opts.reason,
      opts.recoverySource,
      opts.now,
      opts.now,
      opts.actorId,
      opts.attemptId,
    );
  if (Number(res.changes) === 0) return;

  const parentProgRow = ctx.db.raw
    .prepare(`SELECT had_progress FROM turn_attempts WHERE actor_id = ? AND attempt_id = ?`)
    .get(opts.actorId, opts.attemptId) as { had_progress: number } | undefined;
  const parentHadProgress = Number(parentProgRow?.had_progress ?? 0);

  if (opts.attemptStatusBySeq.size > 0) {
    const stmtUpdateSeq = ctx.db.raw.prepare(
      `UPDATE turn_attempt_inbox
       SET attempt_num = ?, status = ?,
           had_progress = CASE WHEN ? != 0 THEN 1 ELSE had_progress END,
           failure_reason = COALESCE(?, failure_reason), updated_at = ?
       WHERE actor_id = ? AND inbox_seq = ? AND attempt_id = ? AND status = 'running'`,
    );
    for (const [seq, info] of opts.attemptStatusBySeq.entries()) {
      stmtUpdateSeq.run(
        info.attemptNum,
        info.status,
        parentHadProgress,
        opts.reason,
        opts.now,
        opts.actorId,
        seq,
        opts.attemptId,
      );
    }
  }

  // Settle any remaining still-running seqs on that attempt (e.g., already drained before crash),
  // strictly preserving any already-'completed' child dispositions.
  ctx.db.raw
    .prepare(
      `UPDATE turn_attempt_inbox
       SET status = ?,
           had_progress = CASE WHEN ? != 0 THEN 1 ELSE had_progress END,
           failure_reason = COALESCE(?, failure_reason), updated_at = ?
       WHERE actor_id = ? AND attempt_id = ? AND status = 'running'`,
    )
    .run(opts.attemptStatus, parentHadProgress, opts.reason, opts.now, opts.actorId, opts.attemptId);
}

function resolveEscalationTarget(
  ctx: KernelHandlerContext,
  actor: { id: string; kind: string; parent_id: string | null },
): string {
  const parent = actor.parent_id?.trim();
  if (parent && parent !== actor.id) {
    const parentRow = ctx.db.raw
      .prepare(
        `SELECT id FROM actors WHERE id = ? AND status NOT IN ('exited', 'killed', 'closed', 'held')`,
      )
      .get(parent) as { id: string } | undefined;
    if (parentRow?.id) return parentRow.id;
  }
  if (actor.kind !== 'root') {
    const rootRow = ctx.db.raw
      .prepare(
        `SELECT id FROM actors WHERE kind = 'root' AND status NOT IN ('exited', 'killed', 'closed', 'held') ORDER BY updated_at DESC LIMIT 1`,
      )
      .get() as { id: string } | undefined;
    if (rootRow?.id && rootRow.id !== actor.id) return rootRow.id;
  }
  return 'user';
}

function isRetryExhaustedAlertRows(
  rows: ReadonlyArray<{ kind: string; payload: string }>,
): boolean {
  if (rows.length === 0) return false;
  return rows.every((r) => {
    if (r.kind !== 'alert') return false;
    try {
      const p = JSON.parse(r.payload) as { event?: unknown };
      return p?.event === 'turn.retry_exhausted';
    } catch {
      return false;
    }
  });
}

function buildInboxPreview(
  rows: ReadonlyArray<{ seq: number; sender_id: string; kind: string; payload: string }>,
): Array<{ seq: number; senderId: string; kind: string; preview: string }> {
  return rows.slice(0, 8).map((r) => {
    let text = r.payload;
    try {
      const p = JSON.parse(r.payload) as Record<string, unknown>;
      if (typeof p.goal === 'string') text = p.goal;
      else if (typeof p.text === 'string') text = p.text;
    } catch {
      // keep raw payload
    }
    return {
      seq: Number(r.seq),
      senderId: r.sender_id,
      kind: r.kind,
      preview: String(text).replace(/\s+/g, ' ').trim().slice(0, 200),
    };
  });
}

/**
 * Must be called inside a SQLite transaction (startup transaction or GroupCommitQueue batch).
 * Resets interrupted actors from 'running' -> 'idle', settles durable `turn_attempts` rows
 * using their persisted claim membership & `max_attempts`, and drains + escalates exhausted seqs.
 * Legacy running actors without a durable `running` `turn_attempts` row have unknown ownership:
 * they are reset to 'idle' with ALL pending inbox messages preserved untouched.
 */
export function recoverInterruptedActorsInTx(
  ctx: KernelHandlerContext,
  actors: readonly InterruptedActorRecoveryInput[],
  recoverySource: TurnRecoverySource,
  now: number,
  tx?: GroupCommitTx,
): TurnRecoveryResult {
  const resumedActorIds: string[] = [];
  const exhaustedActorIds: string[] = [];
  if (actors.length === 0) return { resumedActorIds, exhaustedActorIds };

  const soonCutoff = now - ctx.scheduler.getSoonWakeupMs();
  const reason = {
    kernel_restart: 'kernel_restart_mid_turn',
    runner_drain: 'runner_disconnected_during_drain',
    turn_lease_expired: 'turn_lease_expired_mid_turn',
    runner_disconnect: 'runner_disconnected_mid_turn',
  }[recoverySource];
  const restarting = isShutdownInterruption(reason);
  const failureKind = restarting ? 'cancelled'
    : recoverySource === 'turn_lease_expired' ? 'turn_lease_expired' : 'runtime_exited';
  const stmtActorMeta = ctx.db.raw.prepare(
    `SELECT id, name, kind, parent_id, status FROM actors WHERE id = ?`,
  );
  const stmtPendingInbox = ctx.db.raw.prepare(
    `SELECT seq, sender_id, kind, payload FROM inbox
     WHERE target_actor_id = ? AND drained_at IS NULL AND ${inboxDueSql()}
       AND read_urgency != 'next'
       AND ${soonInboxReadySql()}
     ORDER BY seq ASC
     LIMIT 64`,
  );

  for (const item of actors) {
    const actorRow = stmtActorMeta.get(item.id) as
      | { id: string; name: string; kind: string; parent_id: string | null; status: string }
      | undefined;
    if (!actorRow || actorRow.kind === 'command') continue;
    if (ctx.scheduler.getActiveTurn(actorRow.id)) continue;

    const runningAttempt = getRunningTurnAttemptInDb(ctx.db.raw, actorRow.id);

    // `ctx post --end` is committed independently of turn.release. If the
    // worker is killed in that window, keep its already-consumed claim drained
    // and settle every claimed child as completed. Both turnId and leaseEpoch
    // are required so a previous turn can never settle a newer attempt.
    const completedByPostEnd = Boolean(
      runningAttempt &&
      hasDurableCompletionPostForAttempt(ctx, actorRow, runningAttempt, now),
    );

    if (actorRow.status === 'running') {
      ctx.stmts.stmtUpdateActorStatus.run('idle', now, actorRow.id);
      ctx.db.appendSyncAction(
        'actor',
        actorRow.id,
        'upsert',
        {
          id: actorRow.id,
          status: 'idle',
          recoverySource,
          reason,
          ...(runningAttempt?.turnId ? { turnId: runningAttempt.turnId } : {}),
        },
        now,
      );
      if (tx) ctx.timers.onActorExited(actorRow.id, 'idle', now, tx);
    }

    // Stop settles the attempt before the runner releases the actor. A stale
    // actor status alone is not evidence of a crash or of the owning release.
    if (actorRow.status === 'running' && runningAttempt && !completedByPostEnd) {
      execRecordReleaseTurnOutcome(ctx, {
        releaseSha: runningAttempt.releaseSha?.trim() || 'unknown',
        turnId: runningAttempt.turnId,
        actorId: actorRow.id,
        actorKind: actorRow.kind,
        outcomeClass: restarting ? 'user_abort' : 'local_fault',
        failureKind,
        stepsCompleted: runningAttempt.stepsCompleted,
        replyExcerpt: reason,
        startedAt: runningAttempt.startedAt,
        settledAt: now,
      }, now);
    }

    // The tool result may never have reached the model. Restore these inputs
    // before the pending scan, including for actors awaiting explicit resume.
    const terminal = isTerminalActorStatus(actorRow.status);
    if (runningAttempt && !terminal && !completedByPostEnd) {
      const restored = restoreInterruptedTakesInTx(ctx.db.raw, actorRow.id, runningAttempt.attemptId);
      emitUndrainedClaimReceiptSyncInTx(ctx.db.raw, actorRow.id, runningAttempt.attemptId, now);
      if (restored && tx) {
        ctx.timers.reconcileSoonInTx(actorRow.id, now, tx);
      }
    }

    if (runningAttempt && completedByPostEnd) {
      const completedBySeq = new Map<number, { attemptNum: number; status: TurnAttemptStatus }>();
      for (const seq of runningAttempt.inboxSeqs) {
        completedBySeq.set(seq, { attemptNum: runningAttempt.attemptNum, status: 'completed' });
        ctx.stmts.stmtDrainInbox.run(now, seq);
      }
      settleRecoveredRunningAttemptInTx(ctx, {
        actorId: actorRow.id,
        attemptId: runningAttempt.attemptId,
        attemptStatusBySeq: completedBySeq,
        attemptStatus: 'completed',
        reason: 'ctx_post_end_recovered',
        recoverySource,
        now,
      });
      if (!terminal) {
        if (tx) ctx.timers.reconcileSoonInTx(actorRow.id, now, tx);
        tx?.onCommit(() => ctx.timers.recheckAfterRelease(actorRow.id));
        const duePending = stmtPendingInbox.all(actorRow.id, now, soonCutoff) as Array<{
          seq: number; sender_id: string; kind: string; payload: string;
        }>;
        if (duePending.length > 0) resumedActorIds.push(actorRow.id);
      }
      continue;
    }

    if (runningAttempt && actorRow.status !== 'running') {
      tx?.onCommit(() => ctx.timers.recheckAfterRelease(actorRow.id));
    }
    if (terminal || actorRow.status === 'held') {
      if (runningAttempt) {
        settleRecoveredRunningAttemptInTx(ctx, {
          actorId: actorRow.id,
          attemptId: runningAttempt.attemptId,
          attemptStatusBySeq: new Map(),
          attemptStatus: 'interrupted',
          reason,
          recoverySource,
          now,
        });
        emitUndrainedClaimReceiptSyncInTx(ctx.db.raw, actorRow.id, runningAttempt.attemptId, now);
      }
      continue;
    }

    type PendingRow = { seq: number; sender_id: string; kind: string; payload: string };

    if (!runningAttempt) {
      // Missing durable ownership = unknown ownership (Astra P0-2):
      // Scheduling state was reset to 'idle' above; preserve ALL pending inbox messages untouched
      // (NEVER attribute fresh live-inbox messages to an interrupted attempt or exhaust without
      // proven durable ownership). Wake the actor if it has due pending inbox work.
      const duePending = stmtPendingInbox.all(actorRow.id, now, soonCutoff) as PendingRow[];
      if (duePending.length > 0) {
        resumedActorIds.push(actorRow.id);
      }
      continue;
    }

    // Durable TurnAttempt path: ONLY recover/retry the exact immutable inboxSeqs claimed by this
    // crashed attempt, honoring the attempt's persisted maxAttempts (Astra P1-2).
    const effectiveMaxAttempts = Math.max(1, runningAttempt.maxAttempts);
    const exhaustedRows: PendingRow[] = [];
    const retryingByAttempt = new Map<number, PendingRow[]>();
    const freshRows: PendingRow[] = [];
    const attemptStatusBySeq = new Map<number, { attemptNum: number; status: TurnAttemptStatus }>();
    let maxExhaustedAttempt = effectiveMaxAttempts;

    const claimedRows = selectUndrainedInboxRowsBySeqs(ctx, actorRow.id, runningAttempt.inboxSeqs);
    const claimedSeqs = claimedRows.map((r) => Number(r.seq));
    const priorBySeq = findPriorAttemptsBySeqInDb(
      ctx.db.raw,
      actorRow.id,
      claimedSeqs,
      runningAttempt.attemptId,
    ).priorBySeq;

    for (const row of claimedRows) {
      const seq = Number(row.seq);
      const prior = priorBySeq.get(seq) ?? 0;
      const nextAttempt = prior + 1;
      if (!restarting && nextAttempt >= effectiveMaxAttempts) {
        exhaustedRows.push(row);
        attemptStatusBySeq.set(seq, { attemptNum: nextAttempt, status: 'exhausted' });
        if (nextAttempt > maxExhaustedAttempt) maxExhaustedAttempt = nextAttempt;
      } else {
        const group = retryingByAttempt.get(nextAttempt);
        if (group) group.push(row);
        else retryingByAttempt.set(nextAttempt, [row]);
        attemptStatusBySeq.set(seq, { attemptNum: nextAttempt, status: 'interrupted' });
      }
    }

    const settledStatus: TurnAttemptStatus =
      exhaustedRows.length > 0 && retryingByAttempt.size === 0 ? 'exhausted' : 'interrupted';
    settleRecoveredRunningAttemptInTx(ctx, {
      actorId: actorRow.id,
      attemptId: runningAttempt.attemptId,
      attemptStatusBySeq,
      attemptStatus: settledStatus,
      reason,
      recoverySource,
      now,
    });

    // Check whether any unclaimed due messages (e.g. newly arrived B) remain pending for this actor.
    const claimedSet = new Set(claimedSeqs);
    const duePending = stmtPendingInbox.all(actorRow.id, now, soonCutoff) as PendingRow[];
    for (const row of duePending) {
      if (!claimedSet.has(Number(row.seq))) {
        freshRows.push(row);
      }
    }
    if (claimedRows.length === 0 && freshRows.length === 0) continue;

    const insertRecoveryMessage = (
      rowsForRecord: readonly PendingRow[],
      attemptNum: number,
      isExhausted: boolean,
    ) => {
      const seqs = rowsForRecord.map((r) => Number(r.seq));
      const seqAttempts: Record<string, number> = {};
      for (const r of rowsForRecord) {
        const seq = Number(r.seq);
        seqAttempts[String(seq)] = (priorBySeq.get(seq) ?? 0) + 1;
      }
      const msgId = `msg:recovery:${actorRow.id}:${now}:${attemptNum}:${seqs[0]}`;
      const summary = `Turn interrupted (${reason}), attempt ${attemptNum}/${effectiveMaxAttempts} for inbox [${seqs.join(', ')}]`;
      const recoveryMeta = JSON.stringify({
        failed: !restarting,
        aborted: true,
        interrupted: true,
        attemptId: runningAttempt.attemptId,
        turnId: runningAttempt.turnId,
        leaseEpoch: runningAttempt.leaseEpoch,
        turnRetry: {
          attempt: attemptNum,
          maxAttempts: effectiveMaxAttempts,
          inboxSeqs: seqs,
          seqAttempts,
          reason,
          interrupted: true,
          exhausted: isExhausted,
          recoverySource,
          attemptId: runningAttempt.attemptId,
          leaseEpoch: runningAttempt.leaseEpoch,
          ts: now,
        },
      });
      ctx.stmts.stmtInsertMessage.run(
        msgId,
        actorRow.id,
        runningAttempt.turnId,
        'system',
        'turn_interrupted',
        summary,
        null,
        0,
        0,
        now,
        recoveryMeta,
      );
      indexMessageMetaInTx(ctx.db.raw, {
        id: msgId,
        role: 'system',
        kind: 'turn_interrupted',
        actorId: actorRow.id,
        summary,
        meta: recoveryMeta,
      });
    };

    for (const [attemptNum, groupRows] of [...retryingByAttempt.entries()].sort((a, b) => a[0] - b[0])) {
      insertRecoveryMessage(groupRows, attemptNum, false);
    }

    if (exhaustedRows.length > 0) {
      const exhaustedSeqs = exhaustedRows.map((r) => Number(r.seq));
      insertRecoveryMessage(exhaustedRows, maxExhaustedAttempt, true);
      for (const seq of exhaustedSeqs) {
        ctx.stmts.stmtDrainInbox.run(now, seq);
      }
      if (tx) ctx.timers.reconcileSoonInTx(actorRow.id, now, tx);
      if (!isRetryExhaustedAlertRows(exhaustedRows) && actorRow.id !== RELEASE_CANARY_ACTOR_ID) {
        const targetActorId = resolveEscalationTarget(ctx, actorRow);
        const preview = buildInboxPreview(exhaustedRows);
        const previewText = preview
          .map((p) => `#${p.seq} (${p.senderId}/${p.kind}): ${p.preview || '(empty)'}`)
          .join('; ');
        const actorLabel =
          actorRow.name && actorRow.name !== actorRow.id
            ? `${actorRow.name} (${actorRow.id})`
            : actorRow.id;
        execInboxPost(
          ctx,
          {
            targetActorId,
            senderId: actorRow.id,
            kind: 'alert',
            readUrgency: 'now',
            dedupKey: `turn_retry_exhausted:${actorRow.id}:${exhaustedSeqs.slice(0, 32).join(',')}`,
            payload: {
              event: 'turn.retry_exhausted',
              priority: 'high',
              actorId: actorRow.id,
              actorName: actorRow.name,
              parentId: actorRow.parent_id,
              reason,
              attempts: maxExhaustedAttempt,
              maxAttempts: effectiveMaxAttempts,
              inboxSeqs: exhaustedSeqs,
              inboxPreview: preview,
              recoverySource,
              ts: now,
              text: `ALERT: Turn retry exhausted for ${actorLabel} after ${maxExhaustedAttempt}/${effectiveMaxAttempts} attempts (reason: ${reason}). Affected inbox seq(s): [${exhaustedSeqs.join(', ')}]. Preview: ${previewText}`,
            },
          },
          now,
          tx,
        );
      }
      exhaustedActorIds.push(actorRow.id);
    }

    if (retryingByAttempt.size > 0 || freshRows.length > 0) {
      resumedActorIds.push(actorRow.id);
    }
  }

  return { resumedActorIds, exhaustedActorIds };
}
