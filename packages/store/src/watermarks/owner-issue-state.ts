import type { DatabaseSync } from 'node:sqlite';
import { forEachChunk, safeParseJson, sqlPlaceholders } from '../db.ts';
import { normalizeInboxSeq } from './cursors.ts';

export interface OwnerIssueStateRecord {
  issueId: string;
  lastReadSeq: number;
  lastReadAt: number;
  manualUnread: boolean;
  starred: boolean;
  tabSeen: Record<string, number>;
  updatedAt: number;
}

interface RawOwnerIssueStateRow {
  issue_id: string;
  last_read_seq: number;
  last_read_at: number;
  manual_unread: number;
  starred?: number;
  tab_seen_json: string;
  updated_at: number;
}

const FORBIDDEN_TAB_SEEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const OWNER_STATE_CHUNK_SIZE = 500;

export function parseTabSeenJson(raw: string | null | undefined): Record<string, number> {
  if (!raw || raw === '{}') return {};
  const parsed = safeParseJson(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
    if (!k || FORBIDDEN_TAB_SEEN_KEYS.has(k)) continue;
    if (typeof v === 'number' && Number.isFinite(v) && v >= 0) {
      out[k] = Math.trunc(v);
    }
  }
  return out;
}

function mapOwnerIssueStateRow(row: RawOwnerIssueStateRow): OwnerIssueStateRecord {
  return {
    issueId: row.issue_id,
    lastReadSeq: normalizeInboxSeq(Number(row.last_read_seq ?? 0)),
    lastReadAt: Number(row.last_read_at ?? 0),
    manualUnread: Number(row.manual_unread ?? 0) === 1,
    starred: Number(row.starred ?? 0) === 1,
    tabSeen: parseTabSeenJson(row.tab_seen_json),
    updatedAt: Number(row.updated_at ?? 0),
  };
}

export function queryOwnerIssueStateBatch(
  db: DatabaseSync,
  hasStarredCol: boolean,
  issueIds?: readonly string[],
): Map<string, OwnerIssueStateRecord> {
  const out = new Map<string, OwnerIssueStateRecord>();
  const starCol = hasStarredCol ? 'starred' : '0 AS starred';
  const loadChunk = (chunk?: readonly string[]) => {
    const whereSql = chunk ? `WHERE issue_id IN (${sqlPlaceholders(chunk.length)})` : '';
    const rows = db
      .prepare(
        `SELECT issue_id, last_read_seq, last_read_at, manual_unread, ${starCol}, tab_seen_json, updated_at
         FROM owner_issue_state
         ${whereSql}`,
      )
      .all(...(chunk ?? [])) as unknown as RawOwnerIssueStateRow[];
    for (const r of rows) {
      out.set(r.issue_id, mapOwnerIssueStateRow(r));
    }
  };
  if (issueIds === undefined) loadChunk();
  else forEachChunk(issueIds, OWNER_STATE_CHUNK_SIZE, loadChunk);
  return out;
}

export function queryOwnerIssueStateById(
  db: DatabaseSync,
  hasStarredCol: boolean,
  issueId: string,
): OwnerIssueStateRecord | null {
  const starCol = hasStarredCol ? 'starred' : '0 AS starred';
  const row = db
    .prepare(
      `SELECT issue_id, last_read_seq, last_read_at, manual_unread, ${starCol}, tab_seen_json, updated_at
       FROM owner_issue_state
       WHERE issue_id = ? LIMIT 1`,
    )
    .get(issueId) as unknown as RawOwnerIssueStateRow | undefined;
  return row ? mapOwnerIssueStateRow(row) : null;
}
