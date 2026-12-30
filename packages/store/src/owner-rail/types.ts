import { parseJsonObject } from '../db.ts';
import type { OwnerSignal, OwnerSignalIssueInput } from '../issue-status.ts';

export const DEFAULT_OWNER_RAIL_CLOSED_RECENT_LIMIT = 200;
export const DELIVERABLE_CHUNK_SIZE = 500;

export interface OwnerRailRequestSummary {
  inboxSeq: number;
  issueId: string;
  requestNum: number;
  requestRef: string;
  senderId: string;
  summary: string;
  createdAt: number;
  resolvedAt: number | null;
  resolvedReason: 'answered' | 'obsolete' | 'issue_closed' | null;
  resolvedBy: string | null;
  resolvedSourceSeq: number | null;
}

export interface OwnerRailCloseSummary {
  id: number;
  issueId: string;
  status: 'done' | 'cancelled';
  summary: string;
  closedBy: string;
  inboxSeq: number | null;
  createdAt: number;
}

export interface OwnerRailItem {
  id: string;
  num: number;
  title: string;
  status: string;
  priority: number;
  assigneeId: string | null;
  deferUntil: number | null;
  createdBy: string | null;
  createdAt: number;
  updatedAt: number;
  ownerExposedAt: number;
  section: 'pending' | 'recent';
  attentionKind: 'needs_reply' | 'unread' | null;
  openRequestCount: number;
  openRequests: OwnerRailRequestSummary[];
  latestOpenRequestAt: number;
  latestVisibleSeq: number;
  lastReadSeq: number;
  lastReadAt: number;
  manualUnread: boolean;
  starred: boolean;
  isUnread: boolean;
  hasUnreadDeliverable?: boolean;
  lastActivityAt: number;
  latestClose: OwnerRailCloseSummary | null;
  result: string | null;
}

export interface OwnerRailProjection {
  pending: OwnerRailItem[];
  recent: OwnerRailItem[];
  counts: {
    pending: number;
    pendingNeedsReply: number;
    pendingUnread: number;
    recent: number;
    unread: number;
    totalExposed: number;
  };
  hasMoreRecent?: boolean;
}

export interface OwnerRailQueryOptions {
  limitPending?: number;
  limitRecent?: number;
  limitClosedRecent?: number;
  offsetRecent?: number;
  includeAllClosed?: boolean;
  nowMs?: number;
}

export interface OwnerIssueStateProjection {
  owner_signal: OwnerSignal;
  ownerSignal: OwnerSignal;
  notify_at: number;
  notifyAt: number;
  latestUnreadSeq: number;
  lastReadSeq: number;
  lastReadAt: number;
  manualUnread: boolean;
  starred: boolean;
  tabSeenAt: Record<string, number>;
  openRequestCount?: number;
  hasUnseenDelayed?: boolean;
}

export interface CachedExposedIssueRow {
  id: string;
  num: number;
  title: string;
  status: string;
  priority: number;
  assignee_id: string | null;
  defer_until: number | null;
  created_by: string | null;
  created_at: number;
  updated_at: number;
  owner_exposed_at: number | null;
  had_request?: number;
  has_deliverable?: number;
  meta: string | null;
  parsedMeta?: Record<string, unknown> | null;
}

export interface ClosedUnreadMetaFlags {
  readonly closedUnread: boolean;
  readonly closedManualUnread: boolean;
}

export const NO_CLOSED_UNREAD_FLAGS: ClosedUnreadMetaFlags = Object.freeze({
  closedUnread: false,
  closedManualUnread: false,
});

export function parseClosedUnreadFlags(row: CachedExposedIssueRow): ClosedUnreadMetaFlags {
  if (
    !row.meta ||
    (!row.meta.includes('"closedUnread"') && !row.meta.includes('"closedManualUnread"'))
  ) {
    return NO_CLOSED_UNREAD_FLAGS;
  }
  const meta =
    row.parsedMeta !== undefined
      ? row.parsedMeta
      : (row.parsedMeta = parseJsonObject(row.meta));
  const closedUnread = meta?.closedUnread === true;
  const closedManualUnread = meta?.closedManualUnread === true;
  if (!closedUnread && !closedManualUnread) return NO_CLOSED_UNREAD_FLAGS;
  return { closedUnread, closedManualUnread };
}

export function parseClosedUnreadMetaFlags(rawMeta: OwnerSignalIssueInput['meta']): ClosedUnreadMetaFlags {
  if (!rawMeta) return NO_CLOSED_UNREAD_FLAGS;
  if (typeof rawMeta === 'string') {
    if (!rawMeta.includes('"closedUnread"') && !rawMeta.includes('"closedManualUnread"')) {
      return NO_CLOSED_UNREAD_FLAGS;
    }
    const parsed = parseJsonObject(rawMeta);
    const closedUnread = parsed?.closedUnread === true;
    const closedManualUnread = parsed?.closedManualUnread === true;
    return closedUnread || closedManualUnread ? { closedUnread, closedManualUnread } : NO_CLOSED_UNREAD_FLAGS;
  }
  if (typeof rawMeta === 'object' && !Array.isArray(rawMeta)) {
    const closedUnread = rawMeta.closedUnread === true;
    const closedManualUnread = rawMeta.closedManualUnread === true;
    return closedUnread || closedManualUnread ? { closedUnread, closedManualUnread } : NO_CLOSED_UNREAD_FLAGS;
  }
  return NO_CLOSED_UNREAD_FLAGS;
}
