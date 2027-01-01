import { ISSUE_DELIVERABLES_ID_RE } from '../../../../../platform/src/index.ts';
import {
  DIRECT_WORKER_TURNS_SQL,
  DISCOVERY_PROJECTS_KEY,
  deliveredInboxSqlPredicate,
  readDiscoveryProjects,
} from '../../../../../store/src/index.ts';
import { makePermissionDeniedError } from '../subtree-authz.ts';
import { makeCodedError } from '../handler-context.ts';
import {
  hasTable,
  purgeDeletedRequestMaxIssueInTx,
  recordDeletedIssueMax,
  recordDeletedRequestMaxInTx,
} from '../../../store/schema.ts';
import type { GroupCommitTx } from '../../../store/group-commit.ts';
import type { KernelDb } from '../../../store/db.ts';
import type { HistoryDeletion } from '../../types.ts';
import {
  PROTECTED_MESSAGE_SQL,
  SAFE_META_SQL,
  appendHistoryTombstone,
  removeInjectedTextInTx,
  removeMessageInTx,
  removeMessagesInTx,
  removeReplyInTx,
} from './delete-messages.ts';
import { sameWorkspace, stageDeliverables } from './staging.ts';

function removeInboxInTx(db: KernelDb, now: number, isIssueDelete: boolean, seq: number): boolean {
  const sql = db.raw;
  // Capture only the direct chat association before removing both pieces of
  // evidence. Without it the surviving answer looks like unpublished work.
  const direct = !isIssueDelete && sql.prepare(`SELECT actor_id, turn_id FROM (${DIRECT_WORKER_TURNS_SQL})
    WHERE seq=? AND id='inbox:'||actor_id||':'||seq`).get(seq);
  const inbox = isIssueDelete
    ? sql.prepare(`DELETE FROM inbox WHERE seq=? RETURNING target_actor_id,sender_id,created_at,
        CASE WHEN json_valid(payload) THEN coalesce(payload ->> '$.text',payload ->> '$.body') END AS body,
        CASE WHEN json_valid(payload) THEN payload ->> '$.turnId' END AS turn_id`).get(seq)
    : sql.prepare(`DELETE FROM inbox WHERE seq=? RETURNING target_actor_id,sender_id,ref_id,kind,created_at,
        CASE WHEN json_valid(payload) THEN coalesce(payload ->> '$.text',payload ->> '$.body') END AS body,
        CASE WHEN json_valid(payload) THEN payload ->> '$.turnId' END AS turn_id,
        CASE WHEN json_valid(payload) THEN coalesce(payload ->> '$.issueId',payload ->> '$.issue',payload ->> '$.about') END AS payload_issue_id,
        CASE WHEN json_valid(payload) THEN lower(trim(CAST(payload ->> '$.signal' AS TEXT))) END AS payload_signal,
        CASE WHEN json_valid(payload) THEN
          coalesce(json_extract(payload,'$.needsReply'),json_extract(payload,'$.needs_reply'),0) IN (1,'1','true')
        END AS payload_needs_reply,
        CASE WHEN json_valid(payload) THEN
          coalesce(json_extract(payload,'$.cc'),0) IN (1,'1','true')
        END AS payload_is_cc`).get(seq);
  if (!inbox) return false;
  if (inbox.sender_id === 'user' && readDiscoveryProjects(sql, String(inbox.target_actor_id))?.seq === seq) {
    sql.prepare('DELETE FROM kernel_meta WHERE key = ?').run(DISCOVERY_PROJECTS_KEY);
  }
  if (inbox.target_actor_id === 'user' && typeof inbox.body === 'string' && inbox.body.trim()) {
    removeReplyInTx(sql, now, inbox.sender_id as string, inbox.body, Number(inbox.created_at), inbox.turn_id as string | null);
  }
  // Both runner paths persist drained input under this deterministic ID.
  const mirror = 'inbox:' + inbox.target_actor_id + ':' + seq;
  const copy = sql.prepare(`SELECT meta FROM messages_meta WHERE id=? AND actor_id=?
    AND role='user' AND NOT ${PROTECTED_MESSAGE_SQL} AND json_extract(${SAFE_META_SQL},'$.inboxSeq')=?`).get(mirror, inbox.target_actor_id, seq);
  if (copy) {
    if (direct) {
      sql.prepare(`UPDATE messages_meta SET meta=json_insert(${SAFE_META_SQL}, '$.directReply', json('true'))
        WHERE actor_id=? AND turn_id=? AND role='assistant' AND kind IN ('assistant','delegate')`)
        .run(direct.actor_id, direct.turn_id);
    }
    if (JSON.parse(String(copy.meta)).midTurnInjected) removeInjectedTextInTx(sql, mirror);
    removeMessageInTx(sql, now, mirror);
  }
  sql.prepare('DELETE FROM turn_attempt_inbox WHERE inbox_seq=?').run(seq);
  const hasOwnerRequests = !isIssueDelete && hasTable(sql, 'owner_requests');
  const deletedReq = isIssueDelete
    ? (sql.prepare('DELETE FROM owner_requests WHERE inbox_seq=?').run(seq), undefined)
    : hasOwnerRequests
      ? (sql
          .prepare('DELETE FROM owner_requests WHERE inbox_seq=? RETURNING issue_id, request_num, resolved_at')
          .get(seq) as { issue_id: string; request_num: number; resolved_at: number | null } | undefined)
      : undefined;
  if (isIssueDelete || hasOwnerRequests) {
    sql.prepare('UPDATE owner_requests SET resolved_source_seq=NULL WHERE resolved_source_seq=?').run(seq);
  }
  sql.prepare('DELETE FROM issue_close_events WHERE inbox_seq=?').run(seq);
  sql.prepare('DELETE FROM deliverables WHERE message_id=?').run('inbox:' + seq);
  appendHistoryTombstone(db, 'inbox', String(seq));
  if (isIssueDelete) return true;

  const rawFallbackIssueId =
    typeof inbox.ref_id === 'string' && inbox.ref_id.trim()
      ? inbox.ref_id.trim()
      : typeof inbox.payload_issue_id === 'string' && inbox.payload_issue_id.trim()
        ? inbox.payload_issue_id.trim()
        : null;
  const normalizedFallbackIssueId =
    rawFallbackIssueId && /^i\d+$/i.test(rawFallbackIssueId)
      ? rawFallbackIssueId.toUpperCase()
      : rawFallbackIssueId;
  const affectedIssueId = deletedReq?.issue_id ?? normalizedFallbackIssueId;
  const wasLegacyDecisionInbox =
    !deletedReq &&
    inbox.target_actor_id === 'user' &&
    Number(inbox.payload_is_cc ?? 0) !== 1 &&
    (inbox.kind === 'issue.request' ||
      inbox.payload_signal === 'needs_decision' ||
      Number(inbox.payload_needs_reply ?? 0) === 1);

  if (affectedIssueId) {
    if (deletedReq) {
      recordDeletedRequestMaxInTx(sql, deletedReq.issue_id, Number(deletedReq.request_num), now);
    }
    const removedOpenDecision =
      (deletedReq !== undefined && (deletedReq.resolved_at === null || deletedReq.resolved_at === undefined)) ||
      wasLegacyDecisionInbox;
    let clearedSignal = false;
    if (removedOpenDecision) {
      const hasRemainingOpenReq =
        hasOwnerRequests &&
        Boolean(
          sql
            .prepare(
              `SELECT 1
               FROM owner_requests r
               LEFT JOIN inbox ib ON ib.seq = r.inbox_seq
               WHERE r.issue_id = ?
                 AND r.resolved_at IS NULL
                 AND (ib.seq IS NULL OR ${deliveredInboxSqlPredicate('ib')})
               LIMIT 1`,
            )
            .get(affectedIssueId, now),
        );
      const hasRemainingLegacyAsk =
        wasLegacyDecisionInbox &&
        Boolean(
          sql
            .prepare(
              `SELECT 1
               FROM inbox ib2
               WHERE ib2.ref_id = ?
                 AND ib2.target_actor_id = 'user'
                 AND ${deliveredInboxSqlPredicate('ib2')}
                 ${hasOwnerRequests ? 'AND NOT EXISTS (SELECT 1 FROM owner_requests r2 WHERE r2.inbox_seq = ib2.seq)' : ''}
                 AND (
                   ib2.kind = 'issue.request'
                   OR (
                     json_valid(ib2.payload)
                     AND COALESCE(json_extract(ib2.payload, '$.cc'), 0) NOT IN (1, '1', 'true')
                     AND (
                       LOWER(TRIM(CAST(json_extract(ib2.payload, '$.signal') AS TEXT))) = 'needs_decision'
                       OR COALESCE(json_extract(ib2.payload, '$.needsReply'), json_extract(ib2.payload, '$.needs_reply'), 0) IN (1, '1', 'true')
                     )
                   )
                 )
               LIMIT 1`,
            )
            .get(affectedIssueId, now),
        );
      if (!hasRemainingOpenReq && !hasRemainingLegacyAsk) {
        const upd = sql
          .prepare(
            `UPDATE issues
             SET owner_signal = 'quiet', updated_at = MAX(updated_at, ?)
             WHERE id = ?
               AND owner_signal = 'needs_decision'
               AND status NOT IN ('done', 'cancelled')`,
          )
          .run(now, affectedIssueId);
        clearedSignal = Number(upd.changes ?? 0) > 0;
      }
    }
    if (deletedReq || clearedSignal) {
      db.appendSyncAction(
        'issue',
        affectedIssueId,
        'event',
        {
          op: 'owner_requests_deleted',
          id: affectedIssueId,
          updatedAt: now,
          touchOnly: true,
          ...(clearedSignal ? { ownerSignal: 'quiet' } : {}),
        },
        now,
      );
    }
  }
  return true;
}

function deleteIssueHistoryInTx(
  db: KernelDb,
  tx: GroupCommitTx,
  now: number,
  key: string,
): boolean | (() => boolean) {
  const sql = db.raw;
  const issue = sql.prepare('SELECT num FROM issues WHERE id=?').get(key);
  if (!issue) return false;

  recordDeletedIssueMax(sql, Number(issue.num));
  purgeDeletedRequestMaxIssueInTx(sql, key, now);
  const inbox = sql.prepare(`SELECT seq FROM inbox WHERE ref_id=? OR
    (ref_id IS NULL AND CASE WHEN json_valid(payload) THEN
      coalesce(payload ->> '$.issueId',payload ->> '$.issue',payload ->> '$.about') END=?)`).all(key, key);
  for (const row of inbox) removeInboxInTx(db, now, true, Number(row.seq));
  const messages = sql.prepare(`SELECT m.id FROM message_issue_refs r
    JOIN messages_meta m ON m.id = r.message_id
    WHERE r.issue_id=? AND NOT ${PROTECTED_MESSAGE_SQL}`).all(key);
  removeMessagesInTx(sql, now, messages.map((row) => String(row.id)));

  sql.prepare("DELETE FROM deliverables WHERE source_kind='issue' AND source_id=?").run(key);
  const waits = sql.prepare("DELETE FROM actor_waits WHERE wait_kind='issue' AND target_id=? RETURNING id").all(key);
  for (const wait of waits) appendHistoryTombstone(db, 'wait', String(wait.id));
  for (const actor of sql.prepare('UPDATE actors SET issue_id=NULL WHERE issue_id=? RETURNING id').all(key)) {
    db.appendSyncAction('actor', String(actor.id), 'upsert', { issueId: null });
  }
  for (const child of sql.prepare('UPDATE issues SET parent_id=NULL WHERE parent_id=? RETURNING id').all(key)) {
    db.appendSyncAction('issue', String(child.id), 'upsert', { parentId: null });
  }
  const deps = sql.prepare(`DELETE FROM issue_deps WHERE issue_id=? OR blocked_by_id=?
    RETURNING issue_id,blocked_by_id`).all(key, key);
  for (const dep of deps) appendHistoryTombstone(db, 'issue_dep', dep.issue_id + ':' + dep.blocked_by_id);
  for (const table of ['actor_issues', 'issue_draft_authors', 'actor_issue_sessions', 'issue_session_events', 'owner_requests', 'issue_close_events', 'owner_issue_state', 'cancelled_chat_inputs']) {
    sql.prepare(`DELETE FROM ${table} WHERE issue_id=?`).run(key);
  }
  sql.prepare('DELETE FROM issues WHERE id=?').run(key);
  appendHistoryTombstone(db, 'issue', key);
  const purgeReports = stageDeliverables(db, tx, key);
  if (!purgeReports) return true;
  return () => {
    db.syncWal?.();
    purgeReports();
    return true;
  };
}

// Called inside the kernel write queue transaction. Base-table DELETE triggers
// maintain lexical FTS, graph and embedding indexes.
export function deleteHistory(
  db: KernelDb,
  input: HistoryDeletion,
  tx: GroupCommitTx,
  _vaultDir?: string | null,
): boolean | (() => boolean) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return false;
  const { kind, key } = input;
  if (input.confirm !== true || typeof input.workspace !== 'string' || !input.workspace.trim() ||
      !sameWorkspace(input.workspace, db.dbPath) || typeof key !== 'string' || !key.trim()) {
    return false;
  }
  const sql = db.raw;
  // A reset earlier in this write batch can reuse the key at the same path.
  if (input.dbEpoch !== undefined && input.dbEpoch !== sql.prepare("SELECT val FROM kernel_meta WHERE key='db_epoch'").get()?.val) {
    throw makeCodedError('DB_EPOCH_MISMATCH', 'Workspace changed. Reload before deleting history.');
  }
  const now = Date.now();
  if (kind === 'inbox') {
    return /^[1-9]\d*$/.test(key) && Number.isSafeInteger(Number(key)) && removeInboxInTx(db, now, false, Number(key));
  }
  if (kind === 'message') {
    if (sql.prepare(`SELECT 1 FROM messages_meta WHERE id=? AND ${PROTECTED_MESSAGE_SQL}`).get(key)) {
      throw makePermissionDeniedError('System messages, compact summaries and pinned notes are protected');
    }
    const source = sql.prepare(`SELECT i.seq FROM inbox i JOIN messages_meta m
      ON i.seq=json_extract(${SAFE_META_SQL},'$.inboxSeq') AND i.target_actor_id=m.actor_id
      WHERE m.id=? AND m.role='user' AND m.id='inbox:'||m.actor_id||':'||i.seq`).get(key);
    return source ? removeInboxInTx(db, now, false, Number(source.seq)) : removeMessageInTx(sql, now, key);
  }
  if (kind !== 'issue' || !ISSUE_DELIVERABLES_ID_RE.test(key)) return false;
  return deleteIssueHistoryInTx(db, tx, now, key);
}
