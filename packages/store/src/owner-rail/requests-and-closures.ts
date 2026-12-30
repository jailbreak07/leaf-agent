import type { DatabaseSync } from 'node:sqlite';
import { forEachChunk, hasTable, sqlPlaceholders } from '../db.ts';
import {
  isClosedIssueStatus,
  resolveEffectiveOwnerSignal,
  type OwnerSignalIssueInput,
} from '../issue-status.ts';
import { normalizeInboxSeq, type OwnerIssueStateRecord } from '../watermarks.ts';
import { deliveredInboxSqlPredicate } from './predicates.ts';
import {
  DELIVERABLE_CHUNK_SIZE,
  NO_CLOSED_UNREAD_FLAGS,
  parseClosedUnreadMetaFlags,
  type OwnerIssueStateProjection,
  type OwnerRailCloseSummary,
  type OwnerRailRequestSummary,
} from './types.ts';

export const OWNER_REQUEST_SELECT_COLS =
  'r.inbox_seq, r.issue_id, r.request_num, r.sender_id, r.summary, r.created_at, r.resolved_at, r.resolved_reason, r.resolved_by, r.resolved_source_seq';

export interface RawOwnerRequestRow {
  inbox_seq: number;
  issue_id: string;
  request_num: number;
  sender_id: string;
  summary: string;
  created_at: number;
  resolved_at: number | null;
  resolved_reason: string | null;
  resolved_by: string | null;
  resolved_source_seq: number | null;
}

export function mapRequestRow(row: RawOwnerRequestRow): OwnerRailRequestSummary {
  return {
    inboxSeq: Number(row.inbox_seq),
    issueId: row.issue_id,
    requestNum: Number(row.request_num),
    requestRef: `Q${Number(row.request_num)}`,
    senderId: row.sender_id,
    summary: row.summary ?? '',
    createdAt: Number(row.created_at),
    resolvedAt: row.resolved_at !== null && row.resolved_at !== undefined ? Number(row.resolved_at) : null,
    resolvedReason:
      (row.resolved_reason as 'answered' | 'obsolete' | 'issue_closed' | null) ?? null,
    resolvedBy: row.resolved_by ?? null,
    resolvedSourceSeq:
      row.resolved_source_seq !== null && row.resolved_source_seq !== undefined
        ? Number(row.resolved_source_seq)
        : null,
  };
}

export function queryIssueOwnerRequests(
  db: DatabaseSync,
  issueId?: string,
  opts: { openOnly?: boolean; nowMs?: number } = {},
): OwnerRailRequestSummary[] {
  if (!hasTable(db, 'owner_requests')) return [];
  const hasInbox = hasTable(db, 'inbox');
  const nowMs =
    typeof opts.nowMs === 'number' && Number.isFinite(opts.nowMs) ? Math.trunc(opts.nowMs) : Date.now();
  const where: string[] = [];
  const params: Array<string | number> = [];
  if (hasInbox) {
    where.push(`(ib.seq IS NULL OR ${deliveredInboxSqlPredicate('ib')})`);
    params.push(nowMs);
  }
  if (issueId) {
    where.push('r.issue_id = ?');
    params.push(issueId);
  }
  if (opts.openOnly) {
    where.push('r.resolved_at IS NULL');
  }
  const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
  const joinSql = hasInbox ? 'LEFT JOIN inbox ib ON ib.seq = r.inbox_seq' : '';
  const rows = db
    .prepare(
      `SELECT ${OWNER_REQUEST_SELECT_COLS}
       FROM owner_requests r
       ${joinSql}
       ${whereSql}
       ORDER BY r.created_at ASC, r.inbox_seq ASC`,
    )
    .all(...params) as unknown as RawOwnerRequestRow[];
  return rows.map(mapRequestRow);
}

export function loadIssueCloseEvents(
  db: DatabaseSync,
  issueId: string,
): OwnerRailCloseSummary[] {
  if (!issueId || !hasTable(db, 'issue_close_events')) return [];
  const rows = db
    .prepare(
      `SELECT id, issue_id, status, summary, closed_by, inbox_seq, created_at
       FROM issue_close_events
       WHERE issue_id = ?
       ORDER BY created_at DESC, id DESC`,
    )
    .all(issueId) as unknown as Array<{
    id: number;
    issue_id: string;
    status: string;
    summary: string;
    closed_by: string;
    inbox_seq: number | null;
    created_at: number;
  }>;
  return rows.map((r) => ({
    id: Number(r.id),
    issueId: r.issue_id,
    status: r.status === 'cancelled' ? 'cancelled' : 'done',
    summary: r.summary ?? '',
    closedBy: r.closed_by,
    inboxSeq: r.inbox_seq !== null && r.inbox_seq !== undefined ? Number(r.inbox_seq) : null,
    createdAt: Number(r.created_at),
  }));
}

export function batchLoadLatestCloseEvents(
  db: DatabaseSync,
  issueIds?: readonly string[],
): Map<string, OwnerRailCloseSummary> {
  const out = new Map<string, OwnerRailCloseSummary>();
  if (!hasTable(db, 'issue_close_events')) return out;
  if (issueIds && issueIds.length === 0) return out;

  const loadChunk = (chunk?: readonly string[]) => {
    const whereSql = chunk ? `WHERE issue_id IN (${sqlPlaceholders(chunk.length)})` : '';
    const rows = db
      .prepare(
        `SELECT id, issue_id, status, summary, closed_by, inbox_seq, created_at
         FROM issue_close_events
         ${whereSql}
         ORDER BY created_at DESC, id DESC`,
      )
      .all(...(chunk ?? [])) as unknown as Array<{
      id: number;
      issue_id: string;
      status: string;
      summary: string;
      closed_by: string;
      inbox_seq: number | null;
      created_at: number;
    }>;
    for (const r of rows) {
      if (out.has(r.issue_id)) continue;
      out.set(r.issue_id, {
        id: Number(r.id),
        issueId: r.issue_id,
        status: r.status === 'cancelled' ? 'cancelled' : 'done',
        summary: r.summary ?? '',
        closedBy: r.closed_by,
        inboxSeq: r.inbox_seq !== null && r.inbox_seq !== undefined ? Number(r.inbox_seq) : null,
        createdAt: Number(r.created_at),
      });
    }
  };

  if (!issueIds) loadChunk();
  else forEachChunk(issueIds, 500, loadChunk);
  return out;
}

export function batchLoadOpenOwnerRequests(
  db: DatabaseSync,
  issueIds?: readonly string[],
  nowMs: number = Date.now(),
): Map<string, OwnerRailRequestSummary[]> {
  const out = new Map<string, OwnerRailRequestSummary[]>();
  if (!hasTable(db, 'owner_requests')) return out;
  if (issueIds && issueIds.length === 0) return out;

  const hasInbox = hasTable(db, 'inbox');
  const joinSql = hasInbox ? 'LEFT JOIN inbox ib ON ib.seq = r.inbox_seq' : '';
  const inboxFilter = hasInbox ? `AND (ib.seq IS NULL OR ${deliveredInboxSqlPredicate('ib')})` : '';
  const loadChunk = (chunk?: readonly string[]) => {
    const issueFilter = chunk ? `AND r.issue_id IN (${sqlPlaceholders(chunk.length)})` : '';
    const sql = `SELECT ${OWNER_REQUEST_SELECT_COLS}
         FROM owner_requests r
         ${joinSql}
         WHERE r.resolved_at IS NULL
           ${inboxFilter}
           ${issueFilter}
         ORDER BY r.created_at DESC, r.inbox_seq DESC`;
    const params: Array<string | number> = hasInbox ? [nowMs, ...(chunk ?? [])] : [...(chunk ?? [])];
    const rows = db.prepare(sql).all(...params) as unknown as RawOwnerRequestRow[];
    for (const r of rows) {
      const mapped = mapRequestRow(r);
      const list = out.get(mapped.issueId) ?? [];
      list.push(mapped);
      out.set(mapped.issueId, list);
    }
  };

  if (!issueIds) loadChunk();
  else forEachChunk(issueIds, 500, loadChunk);
  return out;
}

export function batchLoadLatestCloseCreatedAt(
  db: DatabaseSync,
  issueIds: readonly string[],
): Map<string, number> {
  const out = new Map<string, number>();
  if (issueIds.length === 0 || !hasTable(db, 'issue_close_events')) return out;
  forEachChunk(issueIds, 500, (chunk) => {
    const rows = db
      .prepare(
        `SELECT issue_id, MAX(created_at) AS max_at
         FROM issue_close_events
         WHERE issue_id IN (${sqlPlaceholders(chunk.length)})
         GROUP BY issue_id`,
      )
      .all(...chunk) as unknown as Array<{ issue_id: string; max_at: number | null }>;
    for (const r of rows) {
      if (r.max_at !== null && r.max_at !== undefined) {
        out.set(r.issue_id, Number(r.max_at));
      }
    }
  });
  return out;
}

export function buildOwnerIssueStateProjection(
  issue: OwnerSignalIssueInput & {
    notify_at?: number | null;
    notifyAt?: number | null;
  },
  ownerState?: OwnerIssueStateRecord | null,
  latestUnreadSeq?: number,
  openRequestCount?: number,
  hasUnseenDelayed?: boolean,
): OwnerIssueStateProjection {
  const isClosed = issue.state === 'closed' || isClosedIssueStatus(issue.status);
  const rawNotifyAt = issue.notify_at ?? issue.notifyAt ?? 0;
  const notifyAt =
    typeof rawNotifyAt === 'number' && Number.isFinite(rawNotifyAt) && rawNotifyAt > 0
      ? Math.trunc(rawNotifyAt)
      : 0;
  let ownerSignal = resolveEffectiveOwnerSignal(issue);
  if (!isClosed && typeof openRequestCount === 'number') {
    if (openRequestCount > 0) {
      ownerSignal = 'needs_decision';
    } else if (
      ownerSignal === 'needs_decision' &&
      (ownerState?.lastReadAt ?? 0) > 0 &&
      (ownerState?.lastReadAt ?? 0) >= notifyAt
    ) {
      ownerSignal = 'quiet';
    }
  }
  const closedFlags = isClosed ? parseClosedUnreadMetaFlags(issue.meta) : NO_CLOSED_UNREAD_FLAGS;
  const allowUnreadDelivery = !isClosed || closedFlags.closedUnread;
  const unreadSeq =
    allowUnreadDelivery && typeof latestUnreadSeq === 'number' && Number.isFinite(latestUnreadSeq) && latestUnreadSeq > 0
      ? normalizeInboxSeq(latestUnreadSeq)
      : 0;
  const effectiveOpenRequestCount =
    !isClosed && typeof openRequestCount === 'number' && openRequestCount > 0 ? openRequestCount : 0;
  const effectiveHasUnseenDelayed = allowUnreadDelivery && Boolean(hasUnseenDelayed);
  const effectiveManualUnread = (!isClosed || closedFlags.closedManualUnread) && (ownerState?.manualUnread ?? false);

  return {
    owner_signal: ownerSignal,
    ownerSignal,
    notify_at: notifyAt,
    notifyAt,
    latestUnreadSeq: unreadSeq,
    lastReadSeq: normalizeInboxSeq(ownerState?.lastReadSeq ?? 0),
    lastReadAt: ownerState?.lastReadAt ?? 0,
    manualUnread: effectiveManualUnread,
    starred: ownerState?.starred ?? false,
    tabSeenAt: ownerState ? { ...ownerState.tabSeen } : {},
    ...(effectiveOpenRequestCount > 0 ? { openRequestCount: effectiveOpenRequestCount } : {}),
    ...(effectiveHasUnseenDelayed ? { hasUnseenDelayed: true } : {}),
  };
}

/**
 * Batch-loads latest `deliverables.at` per canonical path for a set of issues using
 * `idx_deliverables_source(source_kind, source_id)` with zero full-table scans.
 */
export function batchLoadIssueDeliverableUpdatedAt(
  db: DatabaseSync,
  issueIds: readonly string[],
  canonicalizePath?: (rawPath: string) => string,
): Map<string, Map<string, number>> {
  const out = new Map<string, Map<string, number>>();
  if (issueIds.length === 0) return out;

  forEachChunk(issueIds, DELIVERABLE_CHUNK_SIZE, (chunk) => {
    const ph = sqlPlaceholders(chunk.length);
    let rows: Array<{ source_id: string; file_path: string; max_at: number }>;
    try {
      rows = db
        .prepare(
          `SELECT source_id, file_path, MAX(at) AS max_at
           FROM deliverables
           WHERE source_kind = 'issue'
             AND source_id IN (${ph})
             AND removed_from_source = 0
           GROUP BY source_id, file_path`,
        )
        .all(...chunk) as unknown as Array<{ source_id: string; file_path: string; max_at: number }>;
    } catch {
      try {
        rows = db
          .prepare(
            `SELECT source_id, file_path, MAX(at) AS max_at
             FROM deliverables
             WHERE source_kind = 'issue'
               AND source_id IN (${ph})
             GROUP BY source_id, file_path`,
          )
          .all(...chunk) as unknown as Array<{ source_id: string; file_path: string; max_at: number }>;
      } catch {
        return;
      }
    }

    for (const r of rows) {
      const at = Number(r.max_at ?? 0);
      if (!Number.isFinite(at) || at <= 0) continue;
      let perIssue = out.get(r.source_id);
      if (!perIssue) {
        perIssue = new Map<string, number>();
        out.set(r.source_id, perIssue);
      }
      const canonical = canonicalizePath ? canonicalizePath(r.file_path) : r.file_path;
      if (canonical) {
        const prev = perIssue.get(canonical) ?? 0;
        if (at > prev) perIssue.set(canonical, at);
      }
      if (r.file_path && r.file_path !== canonical) {
        const prevRaw = perIssue.get(r.file_path) ?? 0;
        if (at > prevRaw) perIssue.set(r.file_path, at);
      }
    }
  });
  return out;
}

export function resolveDeliverableTabUpdatedAt(
  deliverableAtByPath: ReadonlyMap<string, number> | undefined,
  canonicalPath: string,
  unreadCutoverAt: number,
): number | undefined {
  if (!deliverableAtByPath || !canonicalPath) return undefined;
  const at = deliverableAtByPath.get(canonicalPath);
  if (typeof at !== 'number' || !Number.isFinite(at) || at <= 0) return undefined;
  if (unreadCutoverAt > 0 && at < unreadCutoverAt) return undefined;
  return Math.trunc(at);
}
