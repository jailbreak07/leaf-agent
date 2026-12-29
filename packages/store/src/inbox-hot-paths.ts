import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { getTableIndexes, hasTableColumn, prepareInboxQuery } from './db.ts';
import { ownerInboxSqlPredicate } from './owner-inbox.ts';

// Shared with partial indexes. SQLite only proves implication for matching SQL terms.
export const HANDLED_INBOX_WHERE = `(
  ${ownerInboxSqlPredicate()}
  OR (LOWER(TRIM(COALESCE(kind, ''))) = 'issue.read'
      AND LOWER(TRIM(COALESCE(sender_id, ''))) IN ('user', 'owner'))
)`;
export const HANDLED_ISSUE_WHERE = `(
  (owner_exposed_at IS NOT NULL AND status IN ('done','cancelled'))
  OR (json_valid(meta) AND (
    json_extract(meta, '$.decidedBy') = 'user'
    OR json_extract(meta, '$.approval') IN ('approved', 'rejected')
  ))
)`;

// A read before deliver_at is a hole, not consumption. Never steal explicitly
// routed IM work or a scheduled delivery that the kernel has yet to commit.
export const CONSOLE_CONSUMED_WHERE = `
  target_actor_id = 'user' AND drained_at IS NULL AND console_seen_at >= deliver_at
  AND (deliver_at <= created_at OR delivered_at IS NOT NULL)
  AND CASE WHEN json_valid(payload) THEN
    NOT (COALESCE(json_extract(payload, '$._schedule.kind'), '') = 'periodic'
         AND COALESCE(json_extract(payload, '$._schedule.rearmed'), 0) != 1)
    AND NOT (delivered_at IS NULL AND COALESCE(json_extract(payload, '$._schedule.kind'), '') = 'conditional')
    AND COALESCE(json_extract(payload, '$.channel'), json_extract(payload, '$.conversationId'),
                 json_extract(payload, '$.chatId'), json_extract(payload, '$.chat_id')) IS NULL
    ELSE 1 END`;

const consoleConsumedStatements = new WeakMap<DatabaseSync, StatementSync>();

export function listConsoleConsumedSeqs(db: DatabaseSync, now: number, limit: number): number[] {
  let stmt = consoleConsumedStatements.get(db);
  if (!stmt) {
    // A gateway can start before an older kernel upgrades the database.
    if (!getTableIndexes(db, 'inbox').has('idx_inbox_console_consumed') || !hasTableColumn(db, 'inbox', 'delivered_at')) {
      return [];
    }
    stmt = prepareInboxQuery(db, `
      SELECT seq FROM inbox INDEXED BY idx_inbox_console_consumed
      WHERE ${CONSOLE_CONSUMED_WHERE} AND deliver_at <= ?
        AND NOT EXISTS (SELECT 1 FROM owner_requests r WHERE r.inbox_seq = inbox.seq AND r.resolved_at IS NULL)
      ORDER BY deliver_at, seq LIMIT ?
    `);
    consoleConsumedStatements.set(db, stmt);
  }
  return stmt.all(now, limit).map(row => Number(row.seq));
}
