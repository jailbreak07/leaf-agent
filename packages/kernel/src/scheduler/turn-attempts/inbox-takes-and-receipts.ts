import type { DatabaseSync } from 'node:sqlite';
import { inboxDueSql, ownerInboxSqlPredicate } from '../../../../store/src/owner-inbox.ts';
import { cachedStmt } from './statement-cache.ts';

// Keep a receipt for new mail taken under this lease. The drain sync event
// may be pruned before recovery. Neither scheduled cancellations nor the
// immutable acquire batch should be replayed as fresh mail.
// NOT INDEXED keeps both inbox queries on seq (INTEGER PRIMARY KEY) instead
// of scanning the actor's entire history via a target_actor_id index.
export function recordInboxTakeInTx(
  raw: DatabaseSync, actorId: string, attemptId: string, drainedSeqs: readonly number[], now: number,
): void {
  cachedStmt(
    raw,
    'recordInboxTake',
    `INSERT INTO turn_attempt_takes (actor_id, attempt_id, inbox_seq)
     SELECT target_actor_id, ?, seq FROM inbox NOT INDEXED
     WHERE seq IN (SELECT value FROM json_each(?)) AND target_actor_id = ? AND ${inboxDueSql()}
       AND NOT EXISTS (
         SELECT 1 FROM turn_attempt_inbox
         WHERE actor_id = inbox.target_actor_id AND attempt_id = ? AND inbox_seq = inbox.seq
       )`,
  ).run(attemptId, JSON.stringify(drainedSeqs), actorId, now, attemptId);
}

// A normal release or a completed attempt leaves history consumed.
export function restoreInterruptedTakesInTx(raw: DatabaseSync, actorId: string, attemptId: string): boolean {
  return cachedStmt(
    raw,
    'restoreInterruptedTakes',
    `UPDATE inbox NOT INDEXED SET drained_at = NULL
     WHERE target_actor_id = ? AND seq IN (
       SELECT inbox_seq FROM turn_attempt_takes WHERE actor_id = ? AND attempt_id = ?
     )`,
  ).run(actorId, actorId, attemptId).changes > 0;
}

/**
 * Re-publish the receipt projection for claimed owner chat rows that are still
 * undrained after an attempt leaves the running state. The receipt is derived
 * from the durable attempt rows by read-only sync projections, so an SSE client
 * needs a fresh inbox upsert to clear a transient claimed `readAt` just like a
 * client that performs a fresh `/api/sync` read.
 *
 * This helper intentionally writes the sync row through `raw`. All callers are
 * already inside the surrounding Kernel transaction, while the scheduler layer
 * does not own the `KernelDb` watermark flags used by `appendSyncAction`.
 */
export function emitUndrainedClaimReceiptSyncInTx(
  raw: DatabaseSync,
  actorId: string,
  attemptId: string,
  now: number,
): number {
  const rows = cachedStmt(
    raw,
    'receiptSyncRows',
    `SELECT i.seq
     FROM inbox i
     INNER JOIN turn_attempt_inbox tai
       ON tai.actor_id = i.target_actor_id AND tai.inbox_seq = i.seq
     WHERE tai.actor_id = ?
       AND tai.attempt_id = ?
       AND i.drained_at IS NULL
       AND ${ownerInboxSqlPredicate('i')}
       AND i.kind IN ('user_message', 'user', 'issue_say')
       AND i.read_urgency != 'next'
     ORDER BY i.seq ASC`,
  ).all(actorId, attemptId) as Array<{ seq: number }>;
  if (rows.length === 0) return 0;

  const insert = cachedStmt(
    raw,
    'receiptSyncInsert',
    `INSERT INTO sync_actions (ts, entity_type, entity_id, op, payload)
     VALUES (?, 'inbox', ?, 'upsert', ?)`,
  );
  for (const row of rows) {
    const seq = Number(row.seq);
    if (!Number.isSafeInteger(seq) || seq <= 0) continue;
    insert.run(now, String(seq), JSON.stringify({ seq, receiptOnly: true }));
  }
  return rows.length;
}
