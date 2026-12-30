import type { OwnerRequestRecord, OwnerRequestResolveReason } from '../../types.ts';

export type { OwnerRequestResolveReason };

export interface OwnerRequestRow {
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

export function makeNotFound(message: string): Error & { code: string } {
  const err = new Error(message) as Error & { code: string };
  err.code = 'NOT_FOUND';
  return err;
}

export function rowToOwnerRequest(row: OwnerRequestRow): OwnerRequestRecord {
  return {
    inboxSeq: Number(row.inbox_seq),
    issueId: row.issue_id,
    requestNum: Number(row.request_num),
    requestRef: `Q${Number(row.request_num)}`,
    senderId: row.sender_id,
    summary: row.summary ?? '',
    createdAt: Number(row.created_at),
    resolvedAt: row.resolved_at !== null && row.resolved_at !== undefined ? Number(row.resolved_at) : null,
    resolvedReason: (row.resolved_reason as OwnerRequestResolveReason | null) ?? null,
    resolvedBy: row.resolved_by ?? null,
    resolvedSourceSeq:
      row.resolved_source_seq !== null && row.resolved_source_seq !== undefined
        ? Number(row.resolved_source_seq)
        : null,
  };
}

export function normalizeIssueIdOpt(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return /^I\d+$/i.test(trimmed) ? trimmed.toUpperCase() : trimmed || null;
}

export const RESOLVE_OWNER_REQUEST_SQL = `UPDATE owner_requests
     SET resolved_at = ?,
         resolved_reason = ?,
         resolved_by = ?,
         resolved_source_seq = ?
     WHERE inbox_seq = ?
       AND resolved_at IS NULL`;
