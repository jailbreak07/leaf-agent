import type { DatabaseSync } from 'node:sqlite';
import { inboxClaimPrioritySql, inboxDueSql, ownerInboxSqlPredicate } from '../../../../store/src/owner-inbox.ts';
import { emitUndrainedClaimReceiptSyncInTx, restoreInterruptedTakesInTx } from './inbox-takes-and-receipts.ts';
import { findPriorAttemptsBySeqInDb } from './retry-history.ts';
import { cachedStmt } from './statement-cache.ts';
import {
  CLAIM_COLUMNS,
  DEFAULT_TURN_ATTEMPT_INBOX_BATCH_LIMIT,
  DEFAULT_TURN_ATTEMPT_MAX_ATTEMPTS,
  STOP_ROUTING_COLUMNS,
  mapTurnAttemptRow,
  type ClaimTurnAttemptInput,
  type ClaimTurnAttemptResult,
  type ClaimedInputRoute,
  type TurnAttemptRecord,
  type TurnAttemptRow,
} from './types.ts';

/**
 * Persist an immutable `TurnAttempt` row + its claimed `turn_attempt_inbox` rows inside `turn.acquire`.
 * - Immutable on `attempt_id` conflict: returns the persisted claim unchanged without re-reading live inbox.
 * - Supersedes ANY prior still-running attempt for `actor_id` with `lease_epoch < input.leaseEpoch`.
 * - Propagates ALL SQLite errors so the enclosing transaction rolls back atomically.
 */
export function claimTurnAttemptInTx(
  raw: DatabaseSync,
  input: ClaimTurnAttemptInput,
): ClaimTurnAttemptResult {
  const existing = cachedStmt(
    raw,
    'claimExistingAttempt',
    `SELECT attempt_id, actor_id, turn_id, lease_epoch, attempt_num, max_attempts,
            status, owner_conn_id, had_progress, steps_completed,
            failure_reason, error_signature, consecutive_same_error, recovery_source, release_sha,
            started_at, settled_at, updated_at
     FROM turn_attempts
     WHERE actor_id = ? AND attempt_id = ?`,
  ).get(input.actorId, input.attemptId) as TurnAttemptRow | undefined;

  if (existing) {
    const persistedChildren = cachedStmt(
      raw,
      'claimExistingChildren',
      `SELECT inbox_seq, attempt_num
       FROM turn_attempt_inbox
       WHERE actor_id = ? AND attempt_id = ?
       ORDER BY inbox_seq ASC`,
    ).all(existing.actor_id, existing.attempt_id) as Array<{ inbox_seq: number; attempt_num: number }>;
    const claimedInboxSeqs = persistedChildren.map((r) => Number(r.inbox_seq));
    const seqPriorAttempts: Record<string, number> = {};
    for (const r of persistedChildren) {
      seqPriorAttempts[String(r.inbox_seq)] = Math.max(0, Number(r.attempt_num) - 1);
    }
    const { priorRetry } = findPriorAttemptsBySeqInDb(
      raw,
      existing.actor_id,
      claimedInboxSeqs,
      existing.attempt_id,
    );
    // Rebuild Stop routing only for the original claim, even if more input is now due.
    const routes = cachedStmt(
      raw,
      'claimExistingRoutes',
      `SELECT ${STOP_ROUTING_COLUMNS} FROM inbox
       WHERE target_actor_id = ? AND seq IN (SELECT value FROM json_each(?))
       ORDER BY seq ASC`,
    ).all(existing.actor_id, JSON.stringify(claimedInboxSeqs)) as ClaimedInputRoute[];
    return {
      routes,
      attemptId: existing.attempt_id,
      claimedInboxSeqs,
      attemptNum: Number(existing.attempt_num),
      maxAttempts: Number(existing.max_attempts),
      seqPriorAttempts,
      priorRetry,
    };
  }

  const maxBatch = Math.max(
    1,
    Math.min(256, Math.floor(input.maxInboxBatch ?? DEFAULT_TURN_ATTEMPT_INBOX_BATCH_LIMIT)),
  );
  const maxAttempts = Math.max(
    1,
    Math.floor(input.maxAttempts ?? DEFAULT_TURN_ATTEMPT_MAX_ATTEMPTS),
  );

  // Settle ANY prior still-running attempt for this actor from a strictly older leaseEpoch
  // (upholding idx_one_running_attempt_per_actor across reconnects and expired-lease takeovers).
  // Expired-lease takeovers mark prior attempts as 'interrupted' so retry/maxAttempts accounting
  // counts them identically to scheduleLeaseExpiryRecovery instead of resetting attempt counts.
  const priorRunning = cachedStmt(
    raw,
    'claimPriorRunning',
    `SELECT attempt_id FROM turn_attempts
     WHERE actor_id = ? AND status = 'running' AND lease_epoch < ?`,
  ).all(input.actorId, input.leaseEpoch) as Array<{ attempt_id: string }>;
  if (priorRunning.length > 0) {
    if (input.priorRunningStatus === 'interrupted') {
      const failureReason = input.priorFailureReason ?? 'turn_lease_expired_mid_turn';
      const recoverySource = input.priorRecoverySource ?? 'turn_lease_expired';
      const stmtInterruptTa = cachedStmt(
        raw,
        'claimInterruptTa',
        `UPDATE turn_attempts
         SET status = 'interrupted',
             failure_reason = COALESCE(failure_reason, ?),
             recovery_source = COALESCE(recovery_source, ?),
             settled_at = ?,
             updated_at = ?
         WHERE actor_id = ? AND attempt_id = ? AND status = 'running'`,
      );
      const stmtInterruptTai = cachedStmt(
        raw,
        'claimInterruptTai',
        `UPDATE turn_attempt_inbox
         SET status = 'interrupted',
             failure_reason = COALESCE(failure_reason, ?),
             updated_at = ?
         WHERE actor_id = ? AND attempt_id = ? AND status = 'running'`,
      );
      for (const r of priorRunning) {
        restoreInterruptedTakesInTx(raw, input.actorId, r.attempt_id);
        stmtInterruptTa.run(failureReason, recoverySource, input.now, input.now, input.actorId, r.attempt_id);
        stmtInterruptTai.run(failureReason, input.now, input.actorId, r.attempt_id);
        emitUndrainedClaimReceiptSyncInTx(raw, input.actorId, r.attempt_id, input.now);
      }
    } else {
      const stmtSuperTa = cachedStmt(
        raw,
        'claimSuperTa',
        `UPDATE turn_attempts SET status = 'superseded', settled_at = ?, updated_at = ?
         WHERE actor_id = ? AND attempt_id = ? AND status = 'running'`,
      );
      const stmtSuperTai = cachedStmt(
        raw,
        'claimSuperTai',
        `UPDATE turn_attempt_inbox SET status = 'superseded', updated_at = ?
         WHERE actor_id = ? AND attempt_id = ? AND status = 'running'`,
      );
      for (const r of priorRunning) {
        stmtSuperTa.run(input.now, input.now, input.actorId, r.attempt_id);
        stmtSuperTai.run(input.now, input.actorId, r.attempt_id);
        emitUndrainedClaimReceiptSyncInTx(raw, input.actorId, r.attempt_id, input.now);
      }
    }
  }

  // Distinguish explicitInboxSeqs === undefined (implicit due batch) vs explicitInboxSeqs === [] (empty claim).
  // Both modes enforce deliver_at <= now and the bounded maxBatch cap (1..256).
  // Query valid pending rows BEFORE capping at maxBatch so invalid/stale/future seqs cannot crowd out valid ones.
  // Rank across the entire eligible set (including explicit batches larger than
  // SQLite's bind limit), then restore chronological order for immutable replay.
  const explicit = input.explicitInboxSeqs?.filter((seq) => Number.isSafeInteger(seq) && seq > 0);
  const candidates = (explicit
    ? cachedStmt(
        raw,
        'claimSelectExplicitInbox',
        `SELECT ${CLAIM_COLUMNS} FROM inbox
         WHERE target_actor_id = ? AND drained_at IS NULL AND ${inboxDueSql()}
           AND seq IN (SELECT value FROM json_each(?))
         ORDER BY CASE
           WHEN ${ownerInboxSqlPredicate()} THEN 0
           WHEN read_urgency = 'interrupt' OR kind IN ('alert', 'engine_halt_alert') THEN 1
           WHEN read_urgency = 'now' THEN 2
           ELSE 3 END, seq ASC
         LIMIT ?`,
      ).all(input.actorId, input.now, JSON.stringify(explicit), maxBatch)
    : cachedStmt(
        raw,
        'claimSelectDueInbox',
        `SELECT ${CLAIM_COLUMNS} FROM inbox INDEXED BY idx_inbox_claim_priority
         WHERE target_actor_id = ? AND target_actor_id != 'user' AND drained_at IS NULL AND ${inboxDueSql()}
         ORDER BY ${inboxClaimPrioritySql()}, seq ASC
         LIMIT ?`,
      ).all(input.actorId, input.now, maxBatch)) as (ClaimedInputRoute & { task_cwd?: number })[];
  const first = candidates.find(row => row.main_chat) ?? candidates[0];
  const rows = first?.task_cwd ? [first] : candidates.filter(row => !row.task_cwd);
  for (const row of rows) delete row.task_cwd;
  rows.sort((a, b) => a.seq - b.seq);
  const claimedInboxSeqs = rows.map((row) => row.seq);

  const { priorBySeq, priorRetry } = findPriorAttemptsBySeqInDb(
    raw,
    input.actorId,
    claimedInboxSeqs,
    input.attemptId,
  );
  const seqPriorAttempts: Record<string, number> = {};
  let maxPrior = 0;
  for (const seq of claimedInboxSeqs) {
    const prior = priorBySeq.get(seq) ?? 0;
    seqPriorAttempts[String(seq)] = prior;
    if (prior > maxPrior) maxPrior = prior;
  }
  const attemptNum = maxPrior + 1;

  cachedStmt(
    raw,
    'claimInsertAttempt',
    `INSERT INTO turn_attempts (
       attempt_id, actor_id, turn_id, lease_epoch, attempt_num, max_attempts,
       status, owner_conn_id, had_progress, steps_completed,
       started_at, updated_at, release_sha, host_scope_json, remote_node_id, remote_receipt_epoch
     ) VALUES (?, ?, ?, ?, ?, ?, 'running', ?, 0, 0, ?, ?, ?, ?, ?, ?)`,
  ).run(
    input.attemptId,
    input.actorId,
    input.turnId,
    input.leaseEpoch,
    attemptNum,
    maxAttempts,
    input.ownerConnId,
    input.now,
    input.now,
    input.releaseSha?.trim() || null,
    input.hostScope ? JSON.stringify(input.hostScope) : null,
    input.remoteNodeId ?? null,
    input.remoteReceiptEpoch ?? null,
  );

  if (claimedInboxSeqs.length > 0) {
    const stmtInsInbox = cachedStmt(
      raw,
      'claimInsertInbox',
      `INSERT INTO turn_attempt_inbox (
         attempt_id, actor_id, inbox_seq, attempt_num, status, updated_at
       ) VALUES (?, ?, ?, ?, 'running', ?)`,
    );
    for (const seq of claimedInboxSeqs) {
      const nextForSeq = (priorBySeq.get(seq) ?? 0) + 1;
      stmtInsInbox.run(input.attemptId, input.actorId, seq, nextForSeq, input.now);
    }
  }

  return {
    attemptId: input.attemptId,
    claimedInboxSeqs,
    routes: rows,
    attemptNum,
    maxAttempts,
    seqPriorAttempts,
    priorRetry,
  };
}

export function getRunningTurnAttemptInDb(
  raw: DatabaseSync,
  actorId: string,
): TurnAttemptRecord | null {
  const row = cachedStmt(
    raw,
    'getRunningAttempt',
    `SELECT attempt_id, actor_id, turn_id, lease_epoch, attempt_num, max_attempts,
            status, owner_conn_id, had_progress, steps_completed,
            failure_reason, error_signature, consecutive_same_error, recovery_source, release_sha,
            started_at, settled_at, updated_at
     FROM turn_attempts
     WHERE actor_id = ? AND status = 'running'
     ORDER BY lease_epoch DESC, updated_at DESC
     LIMIT 1`,
  ).get(actorId) as TurnAttemptRow | undefined;
  if (!row) return null;
  const childRows = cachedStmt(
    raw,
    'getRunningChildren',
    `SELECT inbox_seq FROM turn_attempt_inbox
     WHERE actor_id = ? AND attempt_id = ?
     ORDER BY inbox_seq ASC`,
  ).all(row.actor_id, row.attempt_id) as Array<{ inbox_seq: number }>;
  return mapTurnAttemptRow(
    row,
    childRows.map((c) => Number(c.inbox_seq)),
  );
}
