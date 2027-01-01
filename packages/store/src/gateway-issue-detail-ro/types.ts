import type { DeliverableFileMeta, WireFileFormat, WireKeptFile, WorkFileResolveOptions } from '../deliverable-links.ts';
import type { RawInboxReplyRow, RoFeedItem, RoReplyItem } from '../feed-mappers.ts';
import type { RoActorRuntimeState } from '../gateway-actor-runtime-ro.ts';
import type { RoFeedDelta, RoFeedHistoryPage } from '../gateway-feed-ro.ts';
import type { ProjectedIssueListItem, RoIssueEvent, RoIssueListFilter } from '../gateway-issues-ro.ts';
import type { RoTimerView } from '../gateway-overview-ro.ts';
import type { RoNoteView } from '../gateway-record-ro.ts';
import type { OwnerSignal } from '../issue-status.ts';
import type { DecodedSyncAction, RawIssueProjectionRow } from '../record-helpers.ts';
import type { RoActorRow } from '../watermarks.ts';

export type WireActorRuntimeState = RoActorRuntimeState;
export type WireActor = RoActorRow;
export type WireIssueEvent = RoIssueEvent;
export type WireSyncAction = DecodedSyncAction;
export type WireFeedItem = RoFeedItem<WireKeptFile>;
export type WireFeedHistoryPage = RoFeedHistoryPage<WireKeptFile>;
export type WireNote = RoNoteView;
export type WireTimer = RoTimerView;

export interface WireIssue {
  id: string;
  num: number;
  title: string;
  body: string;
  status: string;
  priority: number;
  assignee_id: string | null;
  lead_actor_id?: string | null;
  lead_epoch?: number;
  parent_id: string | null;
  assignee: string | null;
  parent: string | null;
  created_by?: string;
  createdBy?: string;
  participants?: string[];
  defer_until?: number | null;
  deferUntil?: number | null;
  owner_exposed_at?: number | null;
  ownerExposedAt?: number | null;
  owner_signal?: OwnerSignal;
  ownerSignal?: OwnerSignal;
  notify_at?: number;
  notifyAt?: number;
  latestUnreadSeq?: number;
  lastReadSeq?: number;
  lastReadAt?: number;
  manualUnread?: boolean;
  tabSeenAt?: Record<string, number>;
  created_at: number;
  updated_at: number;
  meta: Record<string, unknown>;
  /** Always empty array for console wire compatibility; never persisted. */
  sources: string[];
  stage?: string | null;
  blockedBy?: string[];
  dependsOn?: string[];
  blocks?: string[];
  handle?: string;
  no?: number;
  state?: 'open' | 'closed';
  open?: boolean;
  column?: 'doing' | 'queued' | 'done';
  createdAt?: number;
  updatedAt?: number;
  stateAt?: number;
}

export type WireFeedDelta = Omit<RoFeedDelta<WireKeptFile>, 'issues'> & { issues: WireIssue[] };

export interface WireReply extends RoReplyItem {
  console_seen_at?: number | null;
  seenAt?: number | null;
}

export interface WireIssueDetail extends WireIssue {
  issue: WireIssue;
  body: string;
  bodyUpdatedAt: number | null;
  latestCloseAt: number | null;
  children: string[];
  stage?: string | null;
  blockedBy: string[];
  dependsOn?: string[];
  blocks: string[];
  history: WireIssueEvent[];
  replies: Array<Record<string, unknown>>;
  repliesTotal: number;
  hasMoreReplies: boolean;
  repliesTruncated?: boolean;
  ownerReplies: number;
  ready: boolean;
  unlocks: number;
  notes: unknown[];
  files?: Array<{ hash?: string; size?: number; fileMtime?: number; live?: { hash: string; size?: number; mtime?: number } }>;
  artifactTabs: Array<{ producedByActorId?: string; id?: string; label: string; kind?: string; path?: string; updatedAt?: number; fileMtime?: number }>;
  unsyncedReplyArtifacts: Array<{
    id: string;
    label: string;
    kind: string;
    path: string;
    replyId: string;
    replyAt: number;
    updatedAt?: number;
    fileMtime?: number;
  }>;
  createdAt: number;
  bodies: Array<{ note: string; text: string; at: number; by: string; sources: unknown[]; files?: unknown[] }>;
  replyMeta?: Array<{ id: string; createdAt: number; role?: string; kind?: string }>;
  latestReceipt?: Record<string, unknown> | null;
  progress?: Record<string, unknown>;
}

export interface WireIssueListResult {
  at: number;
  counts: { open: number; closed: number };
  issues: ProjectedIssueListItem[];
  more: boolean;
  next: string | null;
  cursor: string | null;
  total: number;
}

export type RawInboxRow = RawInboxReplyRow & { console_seen_at?: number | null };

export const MAX_BATCH_ISSUE_SUMMARY_IDS = 100;

export interface RoIssueBatchFilter {
  ids: readonly string[];
  state?: RoIssueListFilter['state'];
  status?: string;
  sort?: 'priority' | 'updated';
  q?: string;
  assignee?: string;
  parent?: string;
  /** When true, selects and returns full `body` on summary items (default false). */
  includeBody?: boolean;
}

export interface IssueDeliverableFileInspectSession {
  getStatFingerprint(askedPath: string, opts: WorkFileResolveOptions): string | null;
  inspectMeta(askedPath: string, format: WireFileFormat, opts: WorkFileResolveOptions): DeliverableFileMeta | null;
}

export interface IssueDeliverableFileInspector {
  getStatFingerprint(askedPath: string, opts: WorkFileResolveOptions): string | null;
  inspectMeta(askedPath: string, format: WireFileFormat, opts: WorkFileResolveOptions): DeliverableFileMeta | null;
  createSession?(opts: WorkFileResolveOptions): IssueDeliverableFileInspectSession;
}

export interface IssueDetailOptions {
  workFileRoots?: readonly string[];
  workPathAliases?: Readonly<Record<string, string>>;
  timings?: Record<string, number>;
  repliesMode?: 'full' | 'summary' | 'none';
  repliesLimit?: number;
  beforeSeq?: number;
  inspectSession?: IssueDeliverableFileInspectSession;
}

export const MAX_DETAIL_CACHE_ENTRIES = 64;

export interface DetailFileInspectTarget {
  target: string;
  rawPath: string;
}

export interface DetailCacheEntry {
  revGen: number;
  telemetryToken: string;
  dv: number;
  nextScheduledDeliverAt: number | null;
  revKey: string;
  filesStatFp: string | null;
  rawRow: RawIssueProjectionRow;
  usesLinkedNotes: boolean;
  metaOnlyBlockedBy: string[];
  unreadReceiptActorIds: string[];
  readReceiptActorIds: string[];
  fileInspectTargets: DetailFileInspectTarget[];
  bodyTs: number;
  replyTurnIds: string[];
  detail: WireIssueDetail;
}

export interface NormalizedDetailOpts {
  rootsKey: string;
  aliasesKey: string;
  repliesMode: 'full' | 'summary' | 'none';
  repliesLimit: number | undefined;
  beforeSeq: number | undefined;
  skipReplies: boolean;
  replyFetchWindow: number;
  replyQueryLimit: number;
  fileResolveOpts: WorkFileResolveOptions | undefined;
}

function serializeAliasesKey(aliases?: Readonly<Record<string, string>>): string {
  if (!aliases) return '';
  const keys = Object.keys(aliases);
  if (keys.length === 0) return '';
  keys.sort();
  return JSON.stringify(keys.map((k) => [k, aliases[k] ?? '']));
}

export function normalizeDetailOpts(opts?: IssueDetailOptions): NormalizedDetailOpts {
  const rootsKey = opts?.workFileRoots?.length ? opts.workFileRoots.join('|') : '';
  const aliasesKey = serializeAliasesKey(opts?.workPathAliases);
  const repliesMode = opts?.repliesMode ?? 'full';
  const repliesLimit = typeof opts?.repliesLimit === 'number' && Number.isFinite(opts.repliesLimit)
    ? Math.max(0, Math.floor(opts.repliesLimit))
    : undefined;
  const beforeSeq = typeof opts?.beforeSeq === 'number' && Number.isFinite(opts.beforeSeq) && opts.beforeSeq > 0
    ? Math.floor(opts.beforeSeq)
    : undefined;
  const skipReplies = repliesMode === 'none' || repliesLimit === 0;
  const replyFetchWindow = beforeSeq !== undefined
    ? Math.max(1, Math.min(repliesLimit ?? 100, 500))
    : Math.max(repliesLimit ?? 100, 100);
  const fileResolveOpts: WorkFileResolveOptions | undefined =
    opts?.workFileRoots && opts.workFileRoots.length > 0
      ? { roots: opts.workFileRoots, aliases: opts.workPathAliases }
      : undefined;
  return {
    rootsKey,
    aliasesKey,
    repliesMode,
    repliesLimit,
    beforeSeq,
    skipReplies,
    replyFetchWindow,
    replyQueryLimit: replyFetchWindow + 1,
    fileResolveOpts,
  };
}

export function buildDetailCacheKey(issueId: string, norm: NormalizedDetailOpts): string {
  return `${issueId}\0${norm.rootsKey}\0${norm.aliasesKey}\0${norm.repliesMode}\0${norm.repliesLimit ?? ''}\0${norm.beforeSeq ?? ''}`;
}

export function extractPendingReplyTurnIds(replies: readonly Record<string, unknown>[]): string[] {
  const seen = new Set<string>();
  for (const item of replies) {
    if (
      item.kind === 'report' &&
      !item.steps &&
      typeof item.turnId === 'string' &&
      item.turnId
    ) {
      seen.add(item.turnId);
    }
  }
  return seen.size > 0 ? [...seen].sort() : [];
}

export function sameRawIssueRow(a: RawIssueProjectionRow, b: RawIssueProjectionRow): boolean {
  return (
    a.id === b.id && a.num === b.num && a.created_at === b.created_at && a.updated_at === b.updated_at &&
    a.status === b.status && a.priority === b.priority &&
    a.assignee_id === b.assignee_id && a.lead_actor_id === b.lead_actor_id && a.lead_epoch === b.lead_epoch && a.parent_id === b.parent_id &&
    (a.created_by ?? '') === (b.created_by ?? '') && (a.participants ?? '') === (b.participants ?? '') &&
    (a.defer_until ?? null) === (b.defer_until ?? null) &&
    a.owner_exposed_at === b.owner_exposed_at &&
    (a.owner_signal ?? null) === (b.owner_signal ?? null) && (a.notify_at ?? 0) === (b.notify_at ?? 0) &&
    a.title === b.title && a.body === b.body && a.meta === b.meta
  );
}
