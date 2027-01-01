import type { DatabaseSync } from 'node:sqlite';
import { inboxUploadRefs } from '@leaf/platform/inbox-attachments';
import { hasTableColumn, parseJsonObject } from '../db.ts';
import { parseParticipants, resolveEffectiveOwnerSignal } from '../issue-status.ts';
import {
  batchLoadLatestCloseEvents,
  deliveredInboxSqlPredicate,
  queryIssueOwnerRequests,
  resolveCanonicalIssueResult,
} from '../owner-rail-ro.ts';

export interface IssueDetailReply {
  seq: number;
  from: string;
  to: string;
  kind: string;
  text: string;
  uploadRefs?: ReturnType<typeof inboxUploadRefs>;
  created_at: number;
}

export interface IssueDetailResult extends Record<string, unknown> {
  participants: string[];
  meta: Record<string, unknown>;
  blockers: Array<Record<string, unknown>>;
  dependents: Array<Record<string, unknown>>;
  children: Array<Record<string, unknown>>;
  replies: IssueDetailReply[];
  replies_total: number;
}

export function queryIssueDetail(
  db: DatabaseSync,
  id: string,
  commentsLimit = 10,
): IssueDetailResult | null {
  const hasSignalCols = hasTableColumn(db, 'issues', 'owner_signal') && hasTableColumn(db, 'issues', 'notify_at');
  const hasExposedCol = hasTableColumn(db, 'issues', 'owner_exposed_at');
  const baseDetailCols = hasSignalCols
    ? 'id, num, title, body, status, priority, assignee_id, parent_id, created_by, participants, defer_until, created_at, updated_at, meta, owner_signal, notify_at'
    : 'id, num, title, body, status, priority, assignee_id, parent_id, created_by, participants, defer_until, created_at, updated_at, meta';
  const detailCols = baseDetailCols + (hasExposedCol ? ', owner_exposed_at' : '') +
    (hasTableColumn(db, 'issues', 'lead_actor_id') ? ', lead_actor_id, lead_epoch' : '');
  const issue = db
    .prepare(
      `SELECT ${detailCols}
       FROM issues WHERE id = ?`,
    )
    .get(id) as Record<string, unknown> | undefined;
  if (!issue) return null;

  const blockers = db
    .prepare(
      `SELECT b.id, b.title, b.status FROM issue_deps d JOIN issues b ON b.id = d.blocked_by_id WHERE d.issue_id = ?`,
    )
    .all(id) as Array<Record<string, unknown>>;
  const dependents = db
    .prepare(
      `SELECT i.id, i.title, i.status FROM issue_deps d JOIN issues i ON i.id = d.issue_id WHERE d.blocked_by_id = ?`,
    )
    .all(id) as Array<Record<string, unknown>>;
  const children = db
    .prepare(`SELECT id, title, status, priority FROM issues WHERE parent_id = ? ORDER BY num ASC`)
    .all(id) as Array<Record<string, unknown>>;
  const nowMs = Date.now();
  const repliesWhereSql = `ref_id = ?
         AND kind IN ('issue_say', 'issue.approved', 'issue.rejected', 'issue.closed')
         AND (NOT json_valid(payload) OR COALESCE(json_extract(payload, '$.cc'), 0) != 1)
         AND ${deliveredInboxSqlPredicate('')}`;
  const replyRows = db
    .prepare(
      `SELECT seq, sender_id, target_actor_id, kind, payload, created_at,
              COUNT(*) OVER() AS _replies_total
       FROM inbox
       WHERE ${repliesWhereSql}
       ORDER BY seq DESC LIMIT ?`,
    )
    .all(id, nowMs, Math.max(0, commentsLimit))
    .reverse();
  const repliesTotal = replyRows.length > 0
    ? Number((replyRows[0] as { _replies_total?: number })._replies_total ?? 0)
    : commentsLimit > 0
      ? 0
      : Number(
          (db.prepare(`SELECT COUNT(*) AS cnt FROM inbox WHERE ${repliesWhereSql}`).get(id, nowMs) as { cnt?: number } | undefined)
            ?.cnt ?? 0,
        );
  const replies = replyRows.map((r) => {
    const row = r as {
      seq: number;
      sender_id: string;
      target_actor_id: string;
      kind: string;
      payload: string;
      created_at: number;
    };
    const p = parseJsonObject(row.payload);
    const uploadRefs = inboxUploadRefs(p);
    const text = String(p.text ?? p.summary ?? p.note ?? p.body ?? '');
    return {
      seq: row.seq,
      from: row.sender_id,
      to: row.target_actor_id,
      kind: row.kind,
      text,
      ...(Object.keys(uploadRefs).length ? { uploadRefs } : {}),
      created_at: row.created_at,
    };
  });

  const parsedMeta = parseJsonObject(typeof issue.meta === 'string' ? issue.meta : undefined);
  const latestClose = batchLoadLatestCloseEvents(db, [id]).get(id) ?? null;
  const projectedResult = resolveCanonicalIssueResult(latestClose, parsedMeta);
  const projectedMeta =
    latestClose !== null
      ? projectedResult !== null
        ? { ...parsedMeta, result: projectedResult }
        : (() => {
            const copy = { ...parsedMeta };
            delete copy.result;
            return copy;
          })()
      : parsedMeta;
  const openRequests = queryIssueOwnerRequests(db, id, { openOnly: true });
  return {
    ...issue,
    participants: parseParticipants(issue.participants),
    owner_signal: resolveEffectiveOwnerSignal({
      status: typeof issue.status === 'string' ? issue.status : null,
      owner_signal: typeof issue.owner_signal === 'string' ? issue.owner_signal : null,
      assignee_id: typeof issue.assignee_id === 'string' ? issue.assignee_id : null,
      meta: projectedMeta,
    }),
    notify_at: typeof issue.notify_at === 'number' && Number.isFinite(issue.notify_at) ? issue.notify_at : 0,
    owner_exposed_at:
      typeof issue.owner_exposed_at === 'number' && Number.isFinite(issue.owner_exposed_at)
        ? issue.owner_exposed_at
        : null,
    result: projectedResult,
    open_requests: openRequests,
    meta: projectedMeta,
    blockers,
    dependents,
    children,
    replies,
    replies_total: repliesTotal,
  };
}
