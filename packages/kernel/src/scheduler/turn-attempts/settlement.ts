import type { DatabaseSync } from 'node:sqlite';
import { chatStopScope } from '../../../../platform/src/owner-inbox.ts';
import { emitUndrainedClaimReceiptSyncInTx } from './inbox-takes-and-receipts.ts';
import { cachedStmt } from './statement-cache.ts';
import {
  assertAllowedSettlementStatus,
  isValidExecutionIdentity,
  type TurnAttemptSettlementInput,
  type TurnAttemptStatus,
} from './types.ts';

/**
 * Pre-side-effect terminal guard:
 * Asserts inside the active SQLite write transaction that the exact `(actorId, turnId, leaseEpoch)`
 * row exists in `turn_attempts` and is strictly in `status = 'running'`.
 * Rejects any post-terminal boundary/compact with a new idempotencyKey BEFORE spend, messages,
 * view entries, inbox drain, outbound, or waits can run.
 */
export function assertRunningTurnAttemptInTx(
  raw: DatabaseSync,
  actorId: string,
  turnId: string,
  leaseEpoch: number,
): { attemptId: string } {
  const row = cachedStmt(
    raw,
    'assertRunningAttempt',
    `SELECT attempt_id, status, failure_reason
     FROM turn_attempts
     WHERE actor_id = ? AND turn_id = ? AND lease_epoch = ?
     LIMIT 1`,
  ).get(actorId, turnId, leaseEpoch) as { attempt_id: string; status: TurnAttemptStatus; failure_reason: string | null } | undefined;
  if (!row) {
    const err = new Error(
      `Durable TurnAttempt missing for actor ${actorId} turn ${turnId} (epoch=${leaseEpoch})`,
    ) as Error & { code?: string; data?: unknown };
    err.code = 'TURN_NOT_OWNED';
    err.data = { actorId, turnId, leaseEpoch, reason: 'attempt_not_found' };
    throw err;
  }
  if (row.status !== 'running') {
    const err = new Error(
      `TurnAttempt ${row.attempt_id} for actor ${actorId} is already terminal (status=${row.status}); rejecting additional side effects`,
    ) as Error & { code?: string; data?: unknown };
    err.code = row.status === 'released' && chatStopScope(row.failure_reason)
      ? 'TURN_NOT_OWNED' : 'ATTEMPT_ALREADY_SETTLED';
    err.data = { actorId, turnId, leaseEpoch, attemptId: row.attempt_id, status: row.status };
    throw err;
  }
  return { attemptId: row.attempt_id };
}

/**
 * Advance or terminally settle a `running` TurnAttempt inside a boundary.commit transaction.
 * Enforces exact `(actorId, turnId, leaseEpoch)` identity and strict terminal state machine:
 * - Only `status = 'running'` attempts can transition.
 * - Already-'completed' child `turn_attempt_inbox` rows are NEVER overwritten by a later failure.
 * - Per-seq error metadata (`error_signature`, `consecutive_same_error`, `had_progress`, `failure_reason`)
 *   is stored independently per seq in `turn_attempt_inbox`.
 * - SQLite errors propagate so the entire boundary.commit transaction rolls back atomically.
 */
export function recordTurnAttemptBoundaryProgressInTx(
  raw: DatabaseSync,
  opts: {
    actorId: string;
    turnId: string;
    leaseEpoch: number;
    now: number;
    settlement?: TurnAttemptSettlementInput;
    drainedSeqs?: readonly number[];
    stepsIncrement?: number;
    hadProgress?: boolean;
    finalActorStatus?: string;
    hasFailureOutcome?: boolean;
  },
): void {
  const attemptRow = cachedStmt(
    raw,
    'progressSelectAttempt',
    `SELECT attempt_id, status, had_progress, steps_completed
     FROM turn_attempts
     WHERE actor_id = ? AND turn_id = ? AND lease_epoch = ?
     LIMIT 1`,
  ).get(opts.actorId, opts.turnId, opts.leaseEpoch) as
    | { attempt_id: string; status: TurnAttemptStatus; had_progress: number; steps_completed: number }
    | undefined;

  if (!attemptRow || attemptRow.status !== 'running') return;

  const nextHadProgress =
    Number(attemptRow.had_progress) !== 0 ||
    Boolean(opts.hadProgress) ||
    Boolean(opts.settlement?.hadProgress)
      ? 1
      : 0;
  const nextSteps =
    opts.settlement?.stepsCompleted !== undefined
      ? Math.max(Number(attemptRow.steps_completed ?? 0), Math.max(0, Math.floor(opts.settlement.stepsCompleted)))
      : Number(attemptRow.steps_completed ?? 0) + Math.max(0, Math.floor(opts.stepsIncrement ?? 0));

  if (opts.settlement) {
    assertAllowedSettlementStatus(opts.settlement.status, 'settlement.status');
    if (opts.settlement.perSeqStatus) {
      for (const [rawSeq, seqStatus] of Object.entries(opts.settlement.perSeqStatus)) {
        const seq = Number(rawSeq);
        if (!Number.isInteger(seq) || seq <= 0) continue;
        assertAllowedSettlementStatus(seqStatus, `settlement.perSeqStatus[${rawSeq}]`);
      }
    }
  }

  let nextStatus: TurnAttemptStatus | null = opts.settlement?.status ?? null;
  if (
    nextStatus === null &&
    !opts.hasFailureOutcome &&
    (opts.finalActorStatus === 'idle' || opts.finalActorStatus === 'closed') &&
    (opts.drainedSeqs?.length ?? 0) > 0
  ) {
    nextStatus = 'completed';
  }

  if (nextStatus !== null) {
    const res = cachedStmt(
      raw,
      'progressSettleAttempt',
      `UPDATE turn_attempts
       SET status = ?,
           had_progress = ?,
           steps_completed = ?,
           failure_reason = COALESCE(?, failure_reason),
           error_signature = COALESCE(?, error_signature),
           consecutive_same_error = CASE WHEN ? > 0 THEN ? ELSE consecutive_same_error END,
           recovery_source = COALESCE(?, recovery_source),
           settled_at = ?,
           updated_at = ?
       WHERE actor_id = ? AND attempt_id = ? AND status = 'running'`,
    ).run(
      nextStatus,
      nextHadProgress,
      nextSteps,
      opts.settlement?.failureReason ?? null,
      opts.settlement?.errorSignature ?? null,
      opts.settlement?.consecutiveSameErrorCount ?? 0,
      opts.settlement?.consecutiveSameErrorCount ?? 0,
      opts.settlement?.recoverySource ?? null,
      opts.now,
      opts.now,
      opts.actorId,
      attemptRow.attempt_id,
    );
    if (Number(res.changes) === 0) return;

    if (opts.settlement?.perSeqStatus) {
      const stmtPerSeq = cachedStmt(
        raw,
        'progressSettlePerSeq',
        `UPDATE turn_attempt_inbox
         SET status = ?,
             error_signature = COALESCE(?, error_signature),
             consecutive_same_error = ?,
             had_progress = ?,
             failure_reason = COALESCE(?, failure_reason),
             updated_at = ?
         WHERE actor_id = ? AND inbox_seq = ? AND attempt_id = ? AND status = 'running'`,
      );
      for (const [rawSeq, seqStatus] of Object.entries(opts.settlement.perSeqStatus)) {
        const seq = Number(rawSeq);
        if (!Number.isInteger(seq) || seq <= 0) continue;
        const seqMeta = opts.settlement.perSeqErrorMeta?.[rawSeq];
        const isSeqFail =
          seqStatus === 'failed' || seqStatus === 'interrupted' || seqStatus === 'exhausted';
        const seqErrSig = isSeqFail ? (seqMeta?.errorSignature ?? null) : null;
        const seqConsec = isSeqFail
          ? Math.max(0, Math.floor(seqMeta?.consecutiveSameErrorCount ?? 0))
          : 0;
        const seqProg =
          seqMeta?.hadProgress !== undefined
            ? seqMeta.hadProgress
              ? 1
              : 0
            : isSeqFail
              ? 0
              : nextHadProgress;
        const seqReason = isSeqFail ? (seqMeta?.failureReason ?? null) : null;
        stmtPerSeq.run(
          seqStatus,
          seqErrSig,
          seqConsec,
          seqProg,
          seqReason,
          opts.now,
          opts.actorId,
          seq,
          attemptRow.attempt_id,
        );
      }
    }

    // Only mark actually drained seqs as 'completed' (never blindly mark undrained claimed seqs 'completed').
    if (opts.drainedSeqs && opts.drainedSeqs.length > 0 && !opts.hasFailureOutcome) {
      const stmtDone = cachedStmt(
        raw,
        'progressMarkDrainedTerminal',
        `UPDATE turn_attempt_inbox
         SET status = 'completed',
             had_progress = CASE WHEN ? != 0 THEN 1 ELSE had_progress END,
             updated_at = ?
         WHERE actor_id = ? AND inbox_seq = ? AND attempt_id = ? AND status = 'running'`,
      );
      for (const seq of opts.drainedSeqs) {
        if (!Number.isInteger(seq) || seq <= 0) continue;
        stmtDone.run(nextHadProgress, opts.now, opts.actorId, seq, attemptRow.attempt_id);
      }
    }

    // Preserve any already-'completed' (or per-seq-settled) child dispositions by filtering status = 'running'.
    // Any still-running undrained seq on a 'completed' attempt transitions to 'released' (reclaimable, not 'completed').
    // When perSeqErrorMeta is present, do not bleed parent-level aggregate error metadata onto unlisted seqs.
    const remainingStatus: TurnAttemptStatus = nextStatus === 'completed' ? 'released' : nextStatus;
    const isRemainingFail =
      remainingStatus === 'failed' || remainingStatus === 'interrupted' || remainingStatus === 'exhausted';
    const hasPerSeqErrorMeta =
      opts.settlement?.perSeqErrorMeta !== undefined &&
      Object.keys(opts.settlement.perSeqErrorMeta).length > 0;
    const applyParentErrorMeta = isRemainingFail && !hasPerSeqErrorMeta;
    // Preserve the stop cause on each released delivery without assigning retry metadata.
    const userStopped = remainingStatus === 'released' && chatStopScope(opts.settlement?.failureReason) !== null;
    cachedStmt(
      raw,
      'progressSettleRemaining',
      `UPDATE turn_attempt_inbox
       SET status = ?,
           error_signature = COALESCE(?, error_signature),
           consecutive_same_error = CASE WHEN ? > 0 THEN ? ELSE consecutive_same_error END,
           had_progress = CASE WHEN ? != 0 THEN 1 ELSE had_progress END,
           failure_reason = COALESCE(?, failure_reason),
           updated_at = ?
       WHERE actor_id = ? AND attempt_id = ? AND status = 'running'`,
    ).run(
      remainingStatus,
      applyParentErrorMeta ? (opts.settlement?.errorSignature ?? null) : null,
      applyParentErrorMeta ? (opts.settlement?.consecutiveSameErrorCount ?? 0) : 0,
      applyParentErrorMeta ? (opts.settlement?.consecutiveSameErrorCount ?? 0) : 0,
      applyParentErrorMeta || !isRemainingFail ? nextHadProgress : 0,
      applyParentErrorMeta || userStopped ? (opts.settlement?.failureReason ?? null) : null,
      opts.now,
      opts.actorId,
      attemptRow.attempt_id,
    );
    emitUndrainedClaimReceiptSyncInTx(raw, opts.actorId, attemptRow.attempt_id, opts.now);
  } else {
    const res = cachedStmt(
      raw,
      'progressUpdateNonTerminal',
      `UPDATE turn_attempts
       SET had_progress = ?, steps_completed = ?, updated_at = ?
       WHERE actor_id = ? AND attempt_id = ? AND status = 'running'`,
    ).run(nextHadProgress, nextSteps, opts.now, opts.actorId, attemptRow.attempt_id);
    if (Number(res.changes) === 0) return;
    if (opts.drainedSeqs && opts.drainedSeqs.length > 0 && !opts.hasFailureOutcome) {
      const stmtDone = cachedStmt(
        raw,
        'progressMarkDrainedNonTerminal',
        `UPDATE turn_attempt_inbox SET status = 'completed', updated_at = ?
         WHERE actor_id = ? AND inbox_seq = ? AND attempt_id = ? AND status = 'running'`,
      );
      for (const seq of opts.drainedSeqs) {
        stmtDone.run(opts.now, opts.actorId, seq, attemptRow.attempt_id);
      }
    }
  }
}

export function settleRunningTurnAttemptOnReleaseInTx(
  raw: DatabaseSync,
  opts: {
    actorId: string;
    turnId?: string;
    leaseEpoch?: number;
    /** Explicit administrative sweep ONLY when caller has verified no active turn exists in scheduler. */
    administrativeNoActiveTurn?: boolean;
    now: number;
    status?: 'completed' | 'released' | 'failed' | 'interrupted';
    failureReason?: string;
  },
): number {
  const finalStatus = opts.status ?? 'released';
  let rows: Array<{ attempt_id: string; had_progress?: number | null }>;
  if (isValidExecutionIdentity(opts.turnId, opts.leaseEpoch)) {
    rows = cachedStmt(
      raw,
      'releaseSelectByIdentity',
      `SELECT attempt_id, had_progress FROM turn_attempts
       WHERE actor_id = ? AND turn_id = ? AND lease_epoch = ? AND status = 'running'`,
    ).all(opts.actorId, opts.turnId!, opts.leaseEpoch!) as Array<{ attempt_id: string; had_progress: number }>;
  } else if (opts.administrativeNoActiveTurn === true) {
    rows = cachedStmt(
      raw,
      'releaseSelectAllRunning',
      `SELECT attempt_id, had_progress FROM turn_attempts WHERE actor_id = ? AND status = 'running'`,
    ).all(opts.actorId) as Array<{ attempt_id: string; had_progress: number }>;
  } else {
    return 0;
  }
  if (rows.length === 0) return 0;
  const stmtTa = cachedStmt(
    raw,
    'releaseUpdateTa',
    `UPDATE turn_attempts
     SET status = ?,
         failure_reason = COALESCE(?, failure_reason),
         settled_at = ?,
         updated_at = ?
     WHERE actor_id = ? AND attempt_id = ? AND status = 'running'`,
  );
  const stmtTai = cachedStmt(
    raw,
    'releaseUpdateTai',
    `UPDATE turn_attempt_inbox
     SET status = ?,
         had_progress = CASE WHEN ? != 0 THEN 1 ELSE had_progress END,
         failure_reason = COALESCE(?, failure_reason),
         updated_at = ?
     WHERE actor_id = ? AND attempt_id = ? AND status = 'running'`,
  );
  const reason = opts.failureReason ?? null;
  let settled = 0;
  for (const r of rows) {
    const res = stmtTa.run(finalStatus, reason, opts.now, opts.now, opts.actorId, r.attempt_id);
    if (Number(res.changes) > 0) {
      stmtTai.run(finalStatus, Number(r.had_progress ?? 0), reason, opts.now, opts.actorId, r.attempt_id);
      emitUndrainedClaimReceiptSyncInTx(raw, opts.actorId, r.attempt_id, opts.now);
      settled += 1;
    }
  }
  return settled;
}
