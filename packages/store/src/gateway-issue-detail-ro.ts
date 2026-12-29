import crypto from 'node:crypto';
import { performance } from 'node:perf_hooks';
import type { StatementSync } from 'node:sqlite';
import {
  buildLexicalFtsQuery,
  escapeLikePattern,
  ownerInboxSqlPredicate,
} from '../../platform/src/index.ts';
import { hasTable, prepareInboxQuery, sqlPlaceholders, withPinnedDbSchema } from './db.ts';
import {
  canonicalizeDeliverablePath,
  extractFileLinksFromText,
  extractFilesFromNoteMeta,
  issueArtifactFileHints,
  mapFormatToArtifactKind,
  type DeliverableFileMeta,
  type DeliverablePathNormOptions,
  type WireFileFormat,
  type WireKeptFile,
  type WorkFileResolveOptions,
} from './deliverable-links.ts';
import { stripCodeFromMarkdown } from './deliverables-projection.ts';
import {
  mapInboxReplyRow,
  type RawInboxReplyRow,
  type RoFeedItem,
  type RoReplyItem,
} from './feed-mappers.ts';
import type { RoActorRuntimeState } from './gateway-actor-runtime-ro.ts';
import type { RoFeedDelta, RoFeedHistoryPage } from './gateway-feed-ro.ts';
import {
  batchLoadIssueDeps,
  buildIssueHistory,
  isIssueReadyToRun,
  projectIssueListItem,
  queryIssueListPage,
  queryIssueRowByIdOrNum,
  type ProjectedIssueListItem,
  type RoIssueEvent,
  type RoIssueListFilter,
} from './gateway-issues-ro.ts';
import type { RoTimerView } from './gateway-overview-ro.ts';
import type { RoNoteView } from './gateway-record-ro.ts';
import { HANDLED_INBOX_WHERE, HANDLED_ISSUE_WHERE } from './inbox-hot-paths.ts';
import { issueListStatusFilter } from './issue-list-status.ts';
import { IssueNotesIndex } from './issue-notes-index.ts';
import { CLOSED_ISSUE_SQL, isClosedIssueStatus, type OwnerSignal } from './issue-status.ts';
import {
  batchLoadIssueDeliverableUpdatedAt,
  batchLoadOpenOwnerRequests,
  buildOwnerIssueStateProjection,
  buildOwnerVisibleIssueRepliesWhere,
  loadIssueCloseEvents,
  queryIssueOwnerRequests,
  queryNextScheduledOwnerInboxDeliverAt,
  resolveCanonicalIssueResult,
  resolveDeliverableTabUpdatedAt,
} from './owner-rail-ro.ts';
import { fetchActorReceiptMap, inboxReceiptSelect, isUserInboxSender, queryLatestIssueReceipts } from './receipts-ro.ts';
import {
  mapRawIssueRow,
  mapRawSyncAction,
  mergeBlockedBy,
  type DecodedSyncAction,
  type RawIssueProjectionRow,
  type RawSyncActionRow,
} from './record-helpers.ts';
import { FEED_INBOX_CONTENT_WHERE, type ReadOnlyStoreContext, type RoActorRow } from './watermarks.ts';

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
  artifactTabs: Array<{ id?: string; label: string; kind?: string; path?: string; updatedAt?: number; fileMtime?: number }>;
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

function slimReplyPayload(reply: Record<string, unknown>): Record<string, unknown> {
  const rawPayload = reply.payload;
  if (!rawPayload || typeof rawPayload !== 'object' || Array.isArray(rawPayload) || typeof reply.text !== 'string' || !reply.text) {
    return reply;
  }
  const rec = rawPayload as Record<string, unknown>;
  const replyText = reply.text;
  if (rec.text !== replyText && rec.body !== replyText && rec.message !== replyText) return reply;
  const slimPayload: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(rec)) {
    if ((k === 'text' || k === 'body' || k === 'message') && v === replyText) continue;
    slimPayload[k] = v;
  }
  return { ...reply, payload: slimPayload };
}

function summarizeReply(reply: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of [
    'id', 'seq', 'kind', 'role', 'sender_id', 'senderId', 'senderName',
    'target_actor_id', 'created_at', 'createdAt', 'at', 'ref', 'from', 'to', 'about', 'receipt', 'seenAt', 'signal',
  ] as const) {
    if (reply[key] !== undefined) out[key] = reply[key];
  }
  return out;
}

function extractReplyTextFromPayload(rawPayload: string | null | undefined): string {
  if (!rawPayload || !rawPayload.includes('![[')) return '';
  try {
    const parsed = JSON.parse(rawPayload);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return '';
    const rec = parsed as Record<string, unknown>;
    const candidate = rec.text ?? rec.body ?? rec.message;
    return typeof candidate === 'string' ? candidate : '';
  } catch {
    return '';
  }
}

const MAX_DETAIL_CACHE_ENTRIES = 64;

interface DetailFileInspectTarget {
  target: string;
  rawPath: string;
}

interface DetailCacheEntry {
  revGen: number;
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

interface NormalizedDetailOpts {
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

function normalizeDetailOpts(opts?: IssueDetailOptions): NormalizedDetailOpts {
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

function buildDetailCacheKey(issueId: string, norm: NormalizedDetailOpts): string {
  return `${issueId}\0${norm.rootsKey}\0${norm.aliasesKey}\0${norm.repliesMode}\0${norm.repliesLimit ?? ''}\0${norm.beforeSeq ?? ''}`;
}

function extractPendingReplyTurnIds(replies: readonly Record<string, unknown>[]): string[] {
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

function sameRawIssueRow(a: RawIssueProjectionRow, b: RawIssueProjectionRow): boolean {
  return (
    a.id === b.id && a.num === b.num && a.created_at === b.created_at && a.updated_at === b.updated_at &&
    a.status === b.status && a.priority === b.priority &&
    a.assignee_id === b.assignee_id && a.parent_id === b.parent_id &&
    (a.created_by ?? '') === (b.created_by ?? '') && (a.participants ?? '') === (b.participants ?? '') &&
    (a.defer_until ?? null) === (b.defer_until ?? null) &&
    a.owner_exposed_at === b.owner_exposed_at &&
    (a.owner_signal ?? null) === (b.owner_signal ?? null) && (a.notify_at ?? 0) === (b.notify_at ?? 0) &&
    a.title === b.title && a.body === b.body && a.meta === b.meta
  );
}

export class IssuesReadOnlyQueries {
  private readonly ctx: ReadOnlyStoreContext;
  private readonly fileInspector: IssueDeliverableFileInspector | undefined;

  private readonly stmtIssueById: StatementSync;
  private readonly stmtIssueByNum: StatementSync;
  private readonly stmtIssueChildren: StatementSync;
  private readonly stmtIssueBlockedBy: StatementSync;
  private readonly stmtIssueBlocks: StatementSync;
  private readonly stmtIssueHistory: StatementSync;
  private readonly stmtIssueReplies: StatementSync;
  private readonly stmtIssueRepliesBefore: StatementSync;
  private readonly stmtIssueReplyCounts: StatementSync;
  private readonly stmtIssueReplyMeta: StatementSync;
  private readonly stmtOpenIssueIds: StatementSync;
  private readonly stmtRevChildren: StatementSync;
  private readonly stmtRevBlockedBy: StatementSync;
  private readonly stmtBlockerStatus: StatementSync;
  private readonly stmtRevSync: StatementSync;
  private readonly stmtRevInboxAgg: StatementSync;
  private readonly stmtRevInboxLatest: StatementSync;
  private readonly stmtRevInboxPostBodyMeta: StatementSync;
  private readonly stmtRevInboxPage: StatementSync;
  private readonly stmtRevInboxPageBefore: StatementSync;
  private readonly stmtRevOwnerRequests: StatementSync | null;
  private readonly stmtRevCloseEvents: StatementSync | null;
  private readonly stmtRevDeliverableMaxAt: StatementSync | null;
  private readonly stmtRevActor: StatementSync;
  private readonly hasNoteIndexes: boolean;
  private readonly stmtRevNotesIssueCount: StatementSync | null;
  private readonly stmtRevNotesAboutCount: StatementSync | null;
  private readonly stmtRevNotesRows: StatementSync | null;
  private openIssueIdsCache: { dv: number; ids: Set<string> } | null = null;
  private readonly issueNotesIndex: IssueNotesIndex;
  private readonly detailCache = new Map<string, DetailCacheEntry>();
  private detailGenSeq = 0;
  private missTokenSeq = 0;

  constructor(ctx: ReadOnlyStoreContext, fileInspector?: IssueDeliverableFileInspector) {
    this.ctx = ctx;
    this.fileInspector = fileInspector;
    const issueCols = ctx.aliasedIssueSelectCols;
    this.stmtIssueById = ctx.db.prepare(`SELECT ${issueCols} FROM issues i WHERE i.id = ?`);
    this.stmtIssueByNum = ctx.db.prepare(`SELECT ${issueCols} FROM issues i WHERE i.num = ?`);
    this.stmtIssueChildren = ctx.db.prepare(`SELECT id FROM issues WHERE parent_id = ? ORDER BY priority ASC, num ASC`);
    this.stmtIssueBlockedBy = ctx.db.prepare(`SELECT blocked_by_id FROM issue_deps WHERE issue_id = ? ORDER BY created_at ASC`);
    this.stmtIssueBlocks = ctx.db.prepare(`SELECT issue_id FROM issue_deps WHERE blocked_by_id = ? ORDER BY created_at ASC`);
    this.stmtIssueHistory = ctx.db.prepare(
      `SELECT seq, ts, entity_type, entity_id, op, payload FROM sync_actions
       WHERE entity_type = 'issue' AND entity_id = ? AND op NOT IN ('touch', 'event')
         AND NOT (op IN ('upsert', 'update') AND json_valid(payload) AND json_type(payload) = 'object'
           AND (COALESCE(json_extract(payload, '$.touchOnly'), 0) = 1
             OR NOT EXISTS (SELECT 1 FROM json_each(payload) WHERE key NOT IN ('id', 'updatedAt', 'updated_at', 'by', 'actor_id', 'touchOnly'))))
       ORDER BY seq DESC LIMIT 50`,
    );
    const issueRepliesWhere = `${buildOwnerVisibleIssueRepliesWhere({ includeDeliverAtGate: true })} AND ${FEED_INBOX_CONTENT_WHERE}`;
    const seenCol = ctx.resolveConsoleSeenCol();
    this.stmtIssueReplies = prepareInboxQuery(
      ctx.db,
      `SELECT seq, target_actor_id, sender_id, kind, ref_id, payload, read_urgency, drained_at, ${inboxReceiptSelect(ctx.db)}, ${seenCol} AS console_seen_at, created_at
       FROM inbox INDEXED BY idx_inbox_ref_id_feed WHERE ${issueRepliesWhere} ORDER BY seq DESC LIMIT ?`,
    );
    this.stmtIssueRepliesBefore = prepareInboxQuery(
      ctx.db,
      `SELECT seq, target_actor_id, sender_id, kind, ref_id, payload, read_urgency, drained_at, ${inboxReceiptSelect(ctx.db)}, ${seenCol} AS console_seen_at, created_at
       FROM inbox INDEXED BY idx_inbox_ref_id_feed WHERE ${issueRepliesWhere} AND seq < ? ORDER BY seq DESC LIMIT ?`,
    );
    this.stmtIssueReplyCounts = prepareInboxQuery(
      ctx.db,
      `SELECT COUNT(*) AS total,
              COALESCE(SUM(CASE WHEN ${ownerInboxSqlPredicate()} THEN 1 ELSE 0 END), 0) AS owner_total
       FROM inbox INDEXED BY idx_inbox_ref_id_feed WHERE ${issueRepliesWhere}`,
    );
    this.stmtIssueReplyMeta = prepareInboxQuery(
      ctx.db,
      `SELECT seq, target_actor_id, sender_id, kind, created_at, payload
       FROM inbox INDEXED BY idx_inbox_ref_id_feed WHERE ${issueRepliesWhere} AND created_at > ? ORDER BY seq ASC LIMIT 500`,
    );
    this.stmtOpenIssueIds = ctx.db.prepare(`SELECT id FROM issues WHERE status NOT IN ${CLOSED_ISSUE_SQL}`);
    this.stmtRevChildren = ctx.db.prepare(`SELECT id, updated_at FROM issues WHERE parent_id = ? ORDER BY priority ASC, num ASC`);
    this.stmtRevBlockedBy = ctx.db.prepare(
      `SELECT d.blocked_by_id, i.status AS blocker_status FROM issue_deps d LEFT JOIN issues i ON i.id = d.blocked_by_id
       WHERE d.issue_id = ? ORDER BY d.created_at ASC`,
    );
    this.stmtBlockerStatus = ctx.db.prepare(`SELECT status FROM issues WHERE id = ?`);
    this.stmtRevSync = ctx.db.prepare(
      `SELECT COUNT(*) AS cnt, COALESCE(MAX(seq), 0) AS max_seq FROM sync_actions WHERE entity_type = 'issue' AND entity_id = ?`,
    );
    const feedInboxScope = `ref_id IS NOT NULL AND ref_id = ? AND ${FEED_INBOX_CONTENT_WHERE}`;
    this.stmtRevInboxAgg = this.prepareRevInboxAgg(seenCol);
    this.stmtRevInboxLatest = prepareInboxQuery(
      ctx.db,
      `SELECT seq, target_actor_id, sender_id, kind, deliver_at, drained_at, ${inboxReceiptSelect(ctx.db)}
       FROM inbox INDEXED BY idx_inbox_ref_id_feed WHERE ${feedInboxScope} ORDER BY seq DESC LIMIT 1`,
    );
    this.stmtRevInboxPostBodyMeta = prepareInboxQuery(
      ctx.db,
      `SELECT seq, target_actor_id, sender_id, kind, created_at,
              CASE WHEN instr(COALESCE(payload, ''), '![[') > 0 THEN payload ELSE '' END AS embed_payload
       FROM inbox INDEXED BY idx_inbox_ref_id_feed WHERE ${feedInboxScope} AND created_at > ? ORDER BY seq ASC LIMIT 500`,
    );
    this.stmtRevInboxPage = this.prepareRevInboxPage(seenCol, false);
    this.stmtRevInboxPageBefore = this.prepareRevInboxPage(seenCol, true);
    let revReqStmt: StatementSync | null = null;
    if (hasTable(ctx.db, 'owner_requests')) {
      try {
        revReqStmt = ctx.db.prepare(
          `SELECT COUNT(*) AS cnt,
                  COALESCE(MAX(r.request_num), 0) AS max_num,
                  COALESCE(SUM(CASE WHEN r.resolved_at IS NULL THEN 1 ELSE 0 END), 0) AS open_cnt,
                  COALESCE(SUM(COALESCE(r.resolved_at, 0) % 1000000007), 0) % 1000000007 AS sum_res,
                  COALESCE(SUM(LENGTH(COALESCE(r.summary, ''))), 0) AS sum_len,
                  COALESCE(SUM(COALESCE(ib.deliver_at, 0) % 1000000007), 0) % 1000000007 AS sum_del,
                  COALESCE(SUM(COALESCE(ib.drained_at, 0) % 1000000007), 0) % 1000000007 AS sum_dr
           FROM owner_requests r
           LEFT JOIN inbox ib ON ib.seq = r.inbox_seq
           WHERE r.issue_id = ?`,
        );
      } catch {
        revReqStmt = null;
      }
    }
    this.stmtRevOwnerRequests = revReqStmt;
    let revCloseStmt: StatementSync | null = null;
    if (hasTable(ctx.db, 'issue_close_events')) {
      try {
        revCloseStmt = ctx.db.prepare(
          `SELECT COUNT(*) AS cnt, COALESCE(MAX(id), 0) AS max_id, COALESCE(MAX(created_at), 0) AS max_at,
                  COALESCE(SUM(LENGTH(COALESCE(summary, ''))), 0) AS sum_len
           FROM issue_close_events WHERE issue_id = ?`,
        );
      } catch {
        revCloseStmt = null;
      }
    }
    this.stmtRevCloseEvents = revCloseStmt;
    let revDelivStmt: StatementSync | null = null;
    try {
      revDelivStmt = ctx.db.prepare(`SELECT COALESCE(MAX(at), 0) AS max_at, COUNT(*) AS cnt FROM deliverables WHERE source_kind = 'issue' AND source_id = ? AND removed_from_source = 0`);
    } catch {
      try { revDelivStmt = ctx.db.prepare(`SELECT COALESCE(MAX(at), 0) AS max_at, COUNT(*) AS cnt FROM deliverables WHERE source_kind = 'issue' AND source_id = ?`); } catch { revDelivStmt = null; }
    }
    this.stmtRevDeliverableMaxAt = revDelivStmt;
    this.stmtRevActor = ctx.db.prepare(`SELECT id, name, status, updated_at FROM actors WHERE id = ?`);
    const idxRows = ctx.db.prepare(`PRAGMA index_list(messages_meta)`).all() as Array<{ name: string }>;
    const idxNames = new Set(idxRows.map((r) => r.name));
    this.hasNoteIndexes = idxNames.has('idx_messages_note_issue') && idxNames.has('idx_messages_note_about');
    this.stmtRevNotesIssueCount = this.hasNoteIndexes
      ? ctx.db.prepare(`SELECT COUNT(*) AS cnt FROM messages_meta WHERE kind = 'note' AND json_extract(meta, '$.issue') IS NOT NULL AND json_extract(meta, '$.issue') = ?`)
      : null;
    this.stmtRevNotesAboutCount = this.hasNoteIndexes
      ? ctx.db.prepare(`SELECT COUNT(*) AS cnt FROM messages_meta WHERE kind = 'note' AND json_extract(meta, '$.about') IS NOT NULL AND json_extract(meta, '$.about') = ?`)
      : null;
    this.stmtRevNotesRows = this.hasNoteIndexes
      ? ctx.db.prepare(
          `SELECT id, actor_id, created_at, summary, meta FROM messages_meta
            WHERE kind = 'note' AND json_extract(meta, '$.issue') IS NOT NULL AND json_extract(meta, '$.issue') = ?
           UNION
           SELECT id, actor_id, created_at, summary, meta FROM messages_meta
            WHERE kind = 'note' AND json_extract(meta, '$.about') IS NOT NULL AND json_extract(meta, '$.about') = ?
           ORDER BY created_at ASC, id ASC LIMIT 100`,
        )
      : null;
    this.issueNotesIndex = new IssueNotesIndex(ctx);
  }

  private prepareRevInboxAgg(col: 'console_seen_at' | 'drained_at'): StatementSync {
    return prepareInboxQuery(
      this.ctx.db,
      `SELECT COUNT(*) AS cnt,
              COALESCE(MAX(seq), 0) AS max_seq,
              COALESCE(SUM(CASE WHEN ${ownerInboxSqlPredicate()} THEN 1 ELSE 0 END), 0) AS owner_cnt,
              COALESCE(SUM(CASE WHEN target_actor_id = 'user' THEN 1 ELSE 0 END), 0) AS user_cnt,
              COALESCE(SUM(CASE WHEN drained_at IS NOT NULL THEN 1 ELSE 0 END), 0) AS drained_cnt,
              COALESCE(SUM(CASE WHEN ${col} IS NOT NULL THEN 1 ELSE 0 END), 0) AS seen_cnt,
              COALESCE(SUM(COALESCE(deliver_at, 0) % 1000000007), 0) % 1000000007 AS sum_del,
              COALESCE(SUM(COALESCE(drained_at, 0) % 1000000007), 0) % 1000000007 AS sum_dr,
              COALESCE(SUM(COALESCE(${col}, 0) % 1000000007), 0) % 1000000007 AS sum_seen,
              COALESCE(SUM(COALESCE(created_at, 0) % 1000000007), 0) % 1000000007 AS sum_cr
       FROM inbox INDEXED BY idx_inbox_ref_id_feed
       WHERE ref_id IS NOT NULL AND ref_id = ? AND ${FEED_INBOX_CONTENT_WHERE}`,
    );
  }

  private prepareRevInboxPage(col: 'console_seen_at' | 'drained_at', withBefore: boolean): StatementSync {
    return prepareInboxQuery(
      this.ctx.db,
      `SELECT seq, target_actor_id, sender_id, kind, deliver_at, drained_at,
              ${inboxReceiptSelect(this.ctx.db)}, ${col} AS console_seen_at, created_at, payload
       FROM inbox INDEXED BY idx_inbox_ref_id_feed
       WHERE ref_id IS NOT NULL AND ref_id = ? AND ${FEED_INBOX_CONTENT_WHERE}${withBefore ? ' AND seq < ?' : ''}
       ORDER BY seq DESC LIMIT ?`,
    );
  }

  private getOpenIssueIds(): ReadonlySet<string> {
    const dv = this.ctx.getDataVersion();
    if (this.openIssueIdsCache && this.openIssueIdsCache.dv === dv) return this.openIssueIdsCache.ids;
    const ids = new Set((this.stmtOpenIssueIds.all() as Array<{ id: string }>).map((r) => r.id));
    this.openIssueIdsCache = { dv, ids };
    return ids;
  }

  private projectIssueListRows(
    rows: readonly RawIssueProjectionRow[],
    includeBody: boolean,
  ): ProjectedIssueListItem[] {
    if (rows.length === 0) return [];
    const rootId = this.ctx.getRootActorId();
    const openIssueIds = this.getOpenIssueIds();
    const pageIds = rows.map((r) => r.id);
    const { blockedByMap, blocksMap } = batchLoadIssueDeps(this.ctx.db, pageIds);
    const ownerStates = this.ctx.batchLoadOwnerIssueState(pageIds);
    const { latestUnreadSeqs, unseenDelayedIssues } = this.ctx.queryUnreadInfoByIssue(pageIds);
    const openReqsByIssue = batchLoadOpenOwnerRequests(this.ctx.db, pageIds);
    return rows.map((row) => {
      const item = projectIssueListItem(row, rootId, openIssueIds, blockedByMap, blocksMap, { includeBody });
      const openReqCount = openReqsByIssue.get(row.id)?.length ?? 0;
      return {
        ...item,
        ...buildOwnerIssueStateProjection(
          item,
          ownerStates.get(row.id),
          latestUnreadSeqs.get(row.id),
          openReqCount,
          unseenDelayedIssues.has(row.id),
        ),
      };
    });
  }

  listIssues(filter: RoIssueListFilter = {}): WireIssueListResult {
    const includeBody = filter.includeBody === true;
    const page = queryIssueListPage(this.ctx, filter);
    const issues = this.projectIssueListRows(page.rows, includeBody);
    const next = page.more ? String(page.offset + page.limit) : null;
    return { at: page.at, counts: page.counts, issues, more: page.more, next, cursor: next, total: page.total };
  }

  listIssuesByIds(filter: RoIssueBatchFilter): WireIssueListResult {
    const run = (): WireIssueListResult => this.listIssuesByIdsInSnapshot(filter);
    if (this.ctx.db.isTransaction) return run();
    this.ctx.db.exec('BEGIN');
    try {
      const result = run();
      this.ctx.db.exec('COMMIT');
      return result;
    } catch (err) {
      if (this.ctx.db.isTransaction) this.ctx.db.exec('ROLLBACK');
      throw err;
    }
  }

  private listIssuesByIdsInSnapshot(filter: RoIssueBatchFilter): WireIssueListResult {
    const requestedIds: string[] = [];
    const seenIds = new Set<string>();
    for (const raw of filter.ids) {
      if (typeof raw !== 'string') continue;
      const trimmed = raw.trim();
      if (!trimmed || seenIds.has(trimmed)) continue;
      seenIds.add(trimmed);
      requestedIds.push(trimmed);
      if (requestedIds.length >= MAX_BATCH_ISSUE_SUMMARY_IDS) break;
    }

    const stateCounts = this.ctx.stmtCountIssuesByState.get() as {
      open_cnt: number;
      closed_cnt: number;
      total_cnt: number;
    };
    const counts = {
      open: Number(stateCounts.open_cnt),
      closed: Number(stateCounts.closed_cnt),
    };
    const at = this.ctx.getLatestSyncSeq();
    if (requestedIds.length === 0) {
      return { at, counts, issues: [], more: false, next: null, cursor: null, total: 0 };
    }

    const stateFilter = (filter.status ?? filter.state ?? 'all').trim().toLowerCase();
    const where: string[] = [];
    const params: (string | number)[] = [];

    if (stateFilter === 'handled') {
      where.push(`NOT (i.status NOT IN ${CLOSED_ISSUE_SQL} AND EXISTS (SELECT 1 FROM owner_requests r WHERE r.issue_id=i.id AND r.resolved_at IS NULL))`);
      where.push(`i.id IN (
        SELECT id FROM issues WHERE ${HANDLED_ISSUE_WHERE}
        UNION ALL
        SELECT ib.ref_id FROM inbox ib WHERE ib.ref_id IS NOT NULL AND ${HANDLED_INBOX_WHERE}
      )`);
    } else {
      const status = issueListStatusFilter(stateFilter, { onUnknown: 'empty' });
      if (status.sql === '1 = 0') {
        return { at, counts, issues: [], more: false, next: null, cursor: null, total: 0 };
      }
      if (status.sql) where.push(status.sql);
      params.push(...status.params);
    }

    if (filter.assignee) {
      where.push(`i.assignee_id = ?`);
      params.push(filter.assignee);
    }
    if (filter.parent) {
      where.push(`i.parent_id = ?`);
      params.push(filter.parent);
    }

    const includeBody = filter.includeBody === true;
    const selectCols = includeBody ? this.ctx.aliasedIssueSelectCols : this.ctx.aliasedIssueListSelectCols;
    const q = filter.q?.trim() ?? '';

    const runBatchQuery = (
      idColumn: 'i.id' | 'i.num',
      idValues: readonly (string | number)[],
    ): RawIssueProjectionRow[] => {
      if (idValues.length === 0) return [];
      const idPredicate = `${idColumn} IN (${sqlPlaceholders(idValues.length)})`;
      if (q) {
        const lexicalFts = buildLexicalFtsQuery(q);
        if (lexicalFts && hasTable(this.ctx.db, 'issues_fts_v2')) {
          try {
            const ftsWhere = [idPredicate, ...where, 'issues_fts_v2 MATCH ?'];
            return this.ctx.db
              .prepare(
                `SELECT ${selectCols}
                 FROM issues_fts_v2 f JOIN issues i ON i.rowid = f.rowid
                 WHERE ${ftsWhere.join(' AND ')}`,
              )
              .all(...idValues, ...params, lexicalFts) as unknown as RawIssueProjectionRow[];
          } catch {
            // Fall through to LIKE matching when FTS query cannot execute
          }
        }
        const likeWhere = [idPredicate, ...where];
        const likeParams: (string | number)[] = [...idValues, ...params];
        const tokens = [...new Set(q.split(/\s+/).filter(Boolean))].slice(0, 24);
        for (const tok of tokens) {
          const pat = escapeLikePattern(tok);
          likeWhere.push(`(i.id LIKE ? ESCAPE '\\' OR i.title LIKE ? ESCAPE '\\' OR i.body LIKE ? ESCAPE '\\')`);
          likeParams.push(pat, pat, pat);
        }
        return this.ctx.db
          .prepare(`SELECT ${selectCols} FROM issues i WHERE ${likeWhere.join(' AND ')}`)
          .all(...likeParams) as unknown as RawIssueProjectionRow[];
      }
      const allWhere = [idPredicate, ...where];
      return this.ctx.db
        .prepare(`SELECT ${selectCols} FROM issues i WHERE ${allWhere.join(' AND ')}`)
        .all(...idValues, ...params) as unknown as RawIssueProjectionRow[];
    };

    const byIdRows = runBatchQuery('i.id', requestedIds);
    const matchedById = new Set(byIdRows.map((row) => row.id));
    let rows: RawIssueProjectionRow[] = byIdRows;

    if (matchedById.size < requestedIds.length) {
      const fallbackNums: number[] = [];
      const seenNums = new Set<number>();
      for (const token of requestedIds) {
        if (matchedById.has(token)) continue;
        const m = /^I?(\d+)$/i.exec(token);
        if (!m) continue;
        const num = Number.parseInt(m[1]!, 10);
        if (Number.isSafeInteger(num) && num > 0 && !seenNums.has(num)) {
          seenNums.add(num);
          fallbackNums.push(num);
        }
      }
      if (fallbackNums.length > 0) {
        const numRows = runBatchQuery('i.num', fallbackNums);
        if (numRows.length > 0) {
          rows = [...byIdRows];
          for (const row of numRows) {
            if (!matchedById.has(row.id)) {
              matchedById.add(row.id);
              rows.push(row);
            }
          }
        }
      }
    }

    if (rows.length > 1) {
      if (filter.sort === 'updated') {
        rows.sort((a, b) => Number(b.updated_at) - Number(a.updated_at) || Number(b.num) - Number(a.num));
      } else if (filter.sort === 'priority') {
        rows.sort(
          (a, b) =>
            Number(a.priority) - Number(b.priority) ||
            Number(b.updated_at) - Number(a.updated_at) ||
            Number(b.num) - Number(a.num),
        );
      } else {
        const orderById = new Map<string, number>();
        const orderByNum = new Map<number, number>();
        requestedIds.forEach((token, idx) => {
          if (!orderById.has(token)) orderById.set(token, idx);
          const m = /^I?(\d+)$/i.exec(token);
          if (m) {
            const num = Number.parseInt(m[1]!, 10);
            if (Number.isSafeInteger(num) && num > 0 && !orderByNum.has(num)) {
              orderByNum.set(num, idx);
            }
          }
        });
        const rankOf = (row: RawIssueProjectionRow): number => {
          const byId = orderById.get(row.id);
          if (byId !== undefined) return byId;
          const byNum = orderByNum.get(Number(row.num));
          return byNum !== undefined ? byNum : Number.MAX_SAFE_INTEGER;
        };
        rows.sort((a, b) => rankOf(a) - rankOf(b));
      }
    }

    const issues = this.projectIssueListRows(rows, includeBody);
    return { at, counts, issues, more: false, next: null, cursor: null, total: issues.length };
  }

  createFileInspectSession(opts: WorkFileResolveOptions): IssueDeliverableFileInspectSession | undefined {
    if (!opts.roots || opts.roots.length === 0) return undefined;
    return this.fileInspector?.createSession?.(opts);
  }

  getIssueById(idOrNum: string): WireIssue | null {
    const row = queryIssueRowByIdOrNum(this.stmtIssueById, this.stmtIssueByNum, idOrNum);
    return row ? (mapRawIssueRow(row) as WireIssue) : null;
  }

  private evictIssueDetailByIdOrNum(idOrNum: string): void {
    if (this.detailCache.size === 0) return;
    const trimmed = idOrNum.trim();
    const numMatch = /^I?(\d+)$/i.exec(trimmed);
    const numVal = numMatch ? Number.parseInt(numMatch[1]!, 10) : NaN;
    for (const [key, entry] of this.detailCache) {
      if (entry.rawRow.id === trimmed || (!Number.isNaN(numVal) && entry.rawRow.num === numVal)) this.detailCache.delete(key);
    }
  }

  private touchDetailCache(key: string, entry: DetailCacheEntry): void {
    this.detailCache.delete(key);
    while (this.detailCache.size >= MAX_DETAIL_CACHE_ENTRIES) {
      const oldest = this.detailCache.keys().next().value;
      if (oldest === undefined) break;
      this.detailCache.delete(oldest);
    }
    this.detailCache.set(key, entry);
  }

  private resolveFileInspector(
    fileResolveOpts?: WorkFileResolveOptions,
    session?: IssueDeliverableFileInspectSession,
  ): IssueDeliverableFileInspectSession | IssueDeliverableFileInspector | undefined {
    if (!fileResolveOpts || !this.fileInspector) return undefined;
    if (session) return session;
    return this.fileInspector.createSession ? this.fileInspector.createSession(fileResolveOpts) : this.fileInspector;
  }

  private computeFilesStatFingerprint(
    targets: readonly DetailFileInspectTarget[],
    fileResolveOpts?: WorkFileResolveOptions,
    inspector?: IssueDeliverableFileInspectSession | IssueDeliverableFileInspector,
  ): string | null {
    const activeInspector = inspector ?? this.resolveFileInspector(fileResolveOpts);
    if (!fileResolveOpts || !activeInspector || targets.length === 0) return '';
    const parts: string[] = [];
    for (const item of targets) {
      let cur = activeInspector.getStatFingerprint(item.target, fileResolveOpts);
      if (cur === null) return null;
      if (cur === 'missing' && item.rawPath !== item.target) {
        cur = activeInspector.getStatFingerprint(item.rawPath, fileResolveOpts);
        if (cur === null) return null;
      }
      parts.push(cur);
    }
    return JSON.stringify(parts);
  }

  private computeTurnStepsRevision(turnIds: readonly string[]): string {
    if (turnIds.length === 0) return '0';
    try {
      const ph = turnIds.map(() => '?').join(', ');
      const row = this.ctx.db
        .prepare(
          `SELECT COUNT(*) AS cnt, COALESCE(MAX(rowid), 0) AS max_rowid, COALESCE(SUM(LENGTH(COALESCE(meta, ''))), 0) AS sum_len
           FROM messages_meta
           WHERE turn_id IS NOT NULL AND turn_id IN (${ph})
             AND +kind IN ('assistant', 'delegate', 'tool')`,
        )
        .get(...turnIds) as { cnt?: number; max_rowid?: number; sum_len?: number } | undefined;
      return `${Number(row?.cnt ?? 0)}:${Number(row?.max_rowid ?? 0)}:${Number(row?.sum_len ?? 0)}`;
    } catch {
      return '0';
    }
  }

  private computeIssueRevisionKey(
    rawRow: RawIssueProjectionRow,
    usesLinkedNotes: boolean,
    metaOnlyBlockedBy: readonly string[],
    unreadReceiptActorIds: readonly string[],
    readReceiptActorIds: readonly string[],
    inboxOpts: { skipReplies: boolean; bodyTs: number; replyQueryLimit: number; beforeSeq?: number },
  ): string {
    const issueId = rawRow.id;
    const rootId = this.ctx.getRootActorId();
    const childRows = this.stmtRevChildren.all(issueId) as Array<{ id: string; updated_at: number }>;
    const depRows = this.stmtRevBlockedBy.all(issueId) as Array<{ blocked_by_id: string; blocker_status: string | null }>;
    const metaBlocked = metaOnlyBlockedBy.map((depId) => {
      const st = this.stmtBlockerStatus.get(depId) as { status?: string } | undefined;
      return [depId, st?.status ?? null];
    });
    const blockRows = this.stmtIssueBlocks.all(issueId) as Array<{ issue_id: string }>;
    const syncRow = this.stmtRevSync.get(issueId) as { cnt: number; max_seq: number } | undefined;

    const agg = this.stmtRevInboxAgg.get(issueId) as
      | {
          cnt?: number;
          max_seq?: number;
          owner_cnt?: number;
          user_cnt?: number;
          drained_cnt?: number;
          seen_cnt?: number;
          sum_del?: number;
          sum_dr?: number;
          sum_seen?: number;
          sum_cr?: number;
        }
      | undefined;
    const ownerVisibleCnt = Number(agg?.cnt ?? 0);
    let inboxDigest: unknown = '0';
    if (ownerVisibleCnt > 0) {
      const aggTuple = [
        ownerVisibleCnt,
        Number(agg?.max_seq ?? 0),
        Number(agg?.owner_cnt ?? 0),
        Number(agg?.user_cnt ?? 0),
        Number(agg?.drained_cnt ?? 0),
        Number(agg?.seen_cnt ?? 0),
        Number(agg?.sum_del ?? 0),
        Number(agg?.sum_dr ?? 0),
        Number(agg?.sum_seen ?? 0),
        Number(agg?.sum_cr ?? 0),
      ];
      const latestRow = this.stmtRevInboxLatest.get(issueId) as
        | {
            seq: number;
            target_actor_id: string;
            sender_id: string;
            kind: string;
            deliver_at: number;
            drained_at: number | null;
            claimed_at?: number | null;
            processing_failed?: number;
          }
        | undefined;
      const latestTuple = latestRow
        ? [
            latestRow.seq,
            latestRow.target_actor_id,
            latestRow.sender_id,
            latestRow.kind,
            latestRow.deliver_at,
            latestRow.drained_at,
            latestRow.claimed_at,
            Number(latestRow.processing_failed ?? 0),
          ]
        : null;
      if (inboxOpts.skipReplies) {
        let postBodySig: unknown = '0';
        if (inboxOpts.bodyTs > 0) {
          const postRows = this.stmtRevInboxPostBodyMeta.all(issueId, inboxOpts.bodyTs) as Array<{
            seq: number;
            target_actor_id: string;
            sender_id: string;
            kind: string;
            created_at: number;
            embed_payload: string;
          }>;
          if (postRows.length > 0) {
            const hasEmbeds = postRows.some((r) => r.embed_payload.length > 0);
            if (!hasEmbeds) {
              postBodySig = postRows.map((r) => [r.seq, r.target_actor_id, r.sender_id, r.kind, r.created_at]);
            } else {
              const h = crypto.createHash('sha256');
              for (const r of postRows) {
                h.update(JSON.stringify([r.seq, r.target_actor_id, r.sender_id, r.kind, r.created_at, r.embed_payload]));
                h.update('\0');
              }
              postBodySig = `${postRows.length}:${h.digest('hex')}`;
            }
          }
        }
        inboxDigest = ['n', aggTuple, latestTuple, postBodySig];
      } else {
        const pageRows = (
          inboxOpts.beforeSeq !== undefined
            ? this.stmtRevInboxPageBefore.all(issueId, inboxOpts.beforeSeq, inboxOpts.replyQueryLimit)
            : this.stmtRevInboxPage.all(issueId, inboxOpts.replyQueryLimit)
        ) as Array<{
          seq: number;
          target_actor_id: string;
          sender_id: string;
          kind: string;
          deliver_at: number;
          drained_at: number | null;
          claimed_at?: number | null;
          processing_failed?: number;
          console_seen_at: number | null;
          created_at: number;
          payload: string;
        }>;
        let pageDigest = '0';
        if (pageRows.length > 0) {
          const h = crypto.createHash('sha256');
          for (const r of pageRows) {
            h.update(
              JSON.stringify([
                r.seq,
                r.target_actor_id,
                r.sender_id,
                r.kind,
                r.deliver_at,
                r.drained_at,
                r.claimed_at,
                Number(r.processing_failed ?? 0),
                r.console_seen_at,
                r.created_at,
                r.payload,
              ]),
            );
            h.update('\0');
          }
          pageDigest = `${pageRows.length}:${h.digest('hex')}`;
        }
        inboxDigest = ['p', aggTuple, latestTuple, pageDigest];
      }
    }

    const reqRow = this.stmtRevOwnerRequests?.get(issueId) as
      | { cnt?: number; max_num?: number; open_cnt?: number; sum_res?: number; sum_len?: number; sum_del?: number; sum_dr?: number }
      | undefined;
    const reqSig = reqRow
      ? [
          Number(reqRow.cnt ?? 0),
          Number(reqRow.max_num ?? 0),
          Number(reqRow.open_cnt ?? 0),
          Number(reqRow.sum_res ?? 0),
          Number(reqRow.sum_len ?? 0),
          Number(reqRow.sum_del ?? 0),
          Number(reqRow.sum_dr ?? 0),
        ]
      : null;
    const closeRow = this.stmtRevCloseEvents?.get(issueId) as
      | { cnt?: number; max_id?: number; max_at?: number; sum_len?: number }
      | undefined;
    const closeSig = closeRow
      ? [Number(closeRow.cnt ?? 0), Number(closeRow.max_id ?? 0), Number(closeRow.max_at ?? 0), Number(closeRow.sum_len ?? 0)]
      : null;
    const unreadInfo = this.ctx.queryUnreadInfoByIssue([issueId]);
    const unreadSig = [unreadInfo.latestUnreadSeqs.get(issueId) ?? 0, unreadInfo.unseenDelayedIssues.has(issueId) ? 1 : 0];

    const actors: Array<unknown[]> = [];
    for (const actorId of unreadReceiptActorIds) {
      const a = this.stmtRevActor.get(actorId) as { name?: string; status?: string; updated_at?: number } | undefined;
      actors.push(['u', actorId, a?.name ?? null, a?.status ?? null, Number(a?.updated_at ?? 0)]);
    }
    for (const actorId of readReceiptActorIds) {
      const a = this.stmtRevActor.get(actorId) as { name?: string } | undefined;
      actors.push(['r', actorId, a?.name ?? null]);
    }

    let notesDigest = 'm';
    if (usesLinkedNotes) {
      if (this.hasNoteIndexes && this.stmtRevNotesIssueCount && this.stmtRevNotesAboutCount && this.stmtRevNotesRows) {
        const c1 = Number((this.stmtRevNotesIssueCount.get(issueId) as { cnt?: number } | undefined)?.cnt ?? 0);
        const c2 = Number((this.stmtRevNotesAboutCount.get(issueId) as { cnt?: number } | undefined)?.cnt ?? 0);
        if (c1 + c2 === 0) {
          notesDigest = '0';
        } else {
          const noteRows = this.stmtRevNotesRows.all(issueId, issueId) as Array<{
            id: string; actor_id: string; created_at: number; summary: string; meta: string;
          }>;
          const h = crypto.createHash('sha256');
          for (const n of noteRows) {
            h.update(JSON.stringify([n.id, n.actor_id, n.created_at, n.summary, n.meta]));
            h.update('\0');
          }
          notesDigest = `${c1}:${c2}:${noteRows.length}:${h.digest('hex')}`;
        }
      } else {
        const linked = this.issueNotesIndex.getNotesForIssue(issueId, 100);
        if (linked.length === 0) {
          notesDigest = 'f:0';
        } else {
          const h = crypto.createHash('sha256');
          for (const n of linked) {
            h.update(JSON.stringify([n.note, n.by, n.at, n.text]));
            h.update('\0');
          }
          notesDigest = `f:${linked.length}:${h.digest('hex')}`;
        }
      }
    }

    const ownerStateRev = this.ctx.getOwnerIssueState(issueId);
    const delivRev = this.stmtRevDeliverableMaxAt?.get(issueId) as { max_at?: number; cnt?: number } | undefined;
    return JSON.stringify([
      rootId, rawRow.created_at, rawRow.updated_at,
      childRows.map((r) => [r.id, r.updated_at]), depRows.map((r) => [r.blocked_by_id, r.blocker_status ?? null]),
      metaBlocked, blockRows.map((r) => r.issue_id), [Number(syncRow?.cnt ?? 0), Number(syncRow?.max_seq ?? 0)],
      inboxDigest, reqSig, closeSig, unreadSig, actors, notesDigest,
      ownerStateRev ? [ownerStateRev.lastReadSeq, ownerStateRev.lastReadAt, ownerStateRev.manualUnread ? 1 : 0, ownerStateRev.tabSeen, ownerStateRev.updatedAt] : null,
      this.ctx.getUnreadCutoverAt(), [Number(delivRev?.max_at ?? 0), Number(delivRev?.cnt ?? 0)],
    ]);
  }

  private probeCachedDetail(
    idOrNum: string,
    opts?: IssueDetailOptions,
  ):
    | { kind: 'missing' }
    | { kind: 'hit'; entry: DetailCacheEntry; norm: NormalizedDetailOpts }
    | { kind: 'miss'; rawRow: RawIssueProjectionRow; dv: number; nowMs: number; detailCacheKey: string; norm: NormalizedDetailOpts } {
    const timings = opts?.timings;
    const t0 = timings ? performance.now() : 0;
    const rawRow = queryIssueRowByIdOrNum(this.stmtIssueById, this.stmtIssueByNum, idOrNum);
    if (timings) timings.issueByIdMs = Number((performance.now() - t0).toFixed(2));
    if (!rawRow) {
      this.evictIssueDetailByIdOrNum(idOrNum);
      return { kind: 'missing' };
    }

    const dv = this.ctx.getDataVersion();
    const norm = normalizeDetailOpts(opts);
    const nowMs = Date.now();
    const detailCacheKey = buildDetailCacheKey(rawRow.id, norm);
    const cachedDetail = this.detailCache.get(detailCacheKey);
    const scheduleNotElapsed =
      cachedDetail !== undefined &&
      (cachedDetail.nextScheduledDeliverAt === null || nowMs < cachedDetail.nextScheduledDeliverAt);
    if (cachedDetail && scheduleNotElapsed && sameRawIssueRow(cachedDetail.rawRow, rawRow)) {
      const inspector = this.resolveFileInspector(norm.fileResolveOpts, opts?.inspectSession);
      const filesStatFp = this.computeFilesStatFingerprint(cachedDetail.fileInspectTargets, norm.fileResolveOpts, inspector);
      if (filesStatFp !== null && cachedDetail.filesStatFp !== null && filesStatFp === cachedDetail.filesStatFp) {
        if (cachedDetail.dv === dv) {
          this.touchDetailCache(detailCacheKey, cachedDetail);
          return { kind: 'hit', entry: cachedDetail, norm };
        }
        const revKey = this.computeIssueRevisionKey(
          rawRow,
          cachedDetail.usesLinkedNotes,
          cachedDetail.metaOnlyBlockedBy,
          cachedDetail.unreadReceiptActorIds,
          cachedDetail.readReceiptActorIds,
          {
            skipReplies: norm.skipReplies,
            bodyTs: cachedDetail.bodyTs,
            replyQueryLimit: norm.replyQueryLimit,
            beforeSeq: norm.beforeSeq,
          },
        );
        if (revKey === cachedDetail.revKey) {
          cachedDetail.dv = dv;
          this.touchDetailCache(detailCacheKey, cachedDetail);
          return { kind: 'hit', entry: cachedDetail, norm };
        }
      }
    }
    return { kind: 'miss', rawRow, dv, nowMs, detailCacheKey, norm };
  }

  private formatHttpFreshnessToken(entry: DetailCacheEntry, repliesMode: 'full' | 'summary' | 'none'): string {
    const turnStepsSig = repliesMode === 'full' ? this.computeTurnStepsRevision(entry.replyTurnIds) : '';
    return `v:${entry.revGen}:${turnStepsSig}`;
  }

  getIssueDetailFreshnessToken(idOrNum: string, opts?: IssueDetailOptions): string {
    const probe = this.probeCachedDetail(idOrNum, opts);
    if (probe.kind === 'hit') {
      return this.formatHttpFreshnessToken(probe.entry, probe.norm.repliesMode);
    }
    return `miss:${++this.missTokenSeq}`;
  }

  getCachedIssueDetailToken(issueId: string, opts?: IssueDetailOptions): string {
    const norm = normalizeDetailOpts(opts);
    const entry = this.detailCache.get(buildDetailCacheKey(issueId, norm));
    if (!entry) return `miss:${++this.missTokenSeq}`;
    return this.formatHttpFreshnessToken(entry, norm.repliesMode);
  }

  getIssueDetail(idOrNum: string, opts?: IssueDetailOptions): WireIssueDetail | null {
    return withPinnedDbSchema(this.ctx.db, () => this.getIssueDetailInner(idOrNum, opts));
  }

  private getIssueDetailInner(idOrNum: string, opts?: IssueDetailOptions): WireIssueDetail | null {
    const timings = opts?.timings;
    const requestNorm = normalizeDetailOpts(opts);
    const requestInspector = this.resolveFileInspector(requestNorm.fileResolveOpts, opts?.inspectSession);
    const probeOpts =
      requestInspector && !opts?.inspectSession
        ? { ...opts, inspectSession: requestInspector }
        : opts;
    const probe = this.probeCachedDetail(idOrNum, probeOpts);
    if (probe.kind === 'missing') return null;
    if (probe.kind === 'hit') {
      if (timings) timings.cacheHit = 1;
      return structuredClone(probe.entry.detail);
    }
    const { rawRow, dv, nowMs, detailCacheKey, norm } = probe;
    const { repliesMode, repliesLimit, beforeSeq, skipReplies, replyFetchWindow, replyQueryLimit, fileResolveOpts } = norm;
    const activeInspector = requestInspector ?? this.resolveFileInspector(fileResolveOpts, opts?.inspectSession);
    let t0 = 0;

    const issue = mapRawIssueRow(rawRow) as WireIssue;
    const meta = issue.meta ?? {};
    const rootId = this.ctx.getRootActorId();
    if (timings) t0 = performance.now();
    const children = (this.stmtIssueChildren.all(issue.id) as unknown as Array<{ id: string }>).map((r) => r.id);
    const depBlockedBy = (this.stmtIssueBlockedBy.all(issue.id) as unknown as Array<{ blocked_by_id: string }>).map((r) => r.blocked_by_id);
    const depBlockedBySet = new Set(depBlockedBy);
    const blockedBy = mergeBlockedBy(depBlockedBy, Array.isArray(meta.blockedBy) ? meta.blockedBy : undefined);
    const metaOnlyBlockedBy = blockedBy.filter((depId) => !depBlockedBySet.has(depId));
    const blocks = (this.stmtIssueBlocks.all(issue.id) as unknown as Array<{ issue_id: string }>).map((r) => r.issue_id);
    if (timings) { timings.depsMs = Number((performance.now() - t0).toFixed(2)); t0 = performance.now(); }

    const rawSyncHistory = (this.stmtIssueHistory.all(issue.id) as unknown as RawSyncActionRow[]).map(mapRawSyncAction).reverse();
    if (timings) { timings.historyMs = Number((performance.now() - t0).toFixed(2)); t0 = performance.now(); }

    const replyCountsRow = this.stmtIssueReplyCounts.get(issue.id, nowMs) as
      | { total?: number; owner_total?: number }
      | undefined;
    const liveRepliesTotal = Number(replyCountsRow?.total ?? 0);
    const liveOwnerReplies = Number(replyCountsRow?.owner_total ?? 0);

    let hasMoreLiveReplies = false, rawReplies: RawInboxRow[] = [], liveReplies: Array<RoReplyItem & { seenAt?: number | null }> = [];
    if (!skipReplies) {
      const rawRepliesDesc = (
        beforeSeq !== undefined
          ? this.stmtIssueRepliesBefore.all(issue.id, nowMs, beforeSeq, replyQueryLimit)
          : this.stmtIssueReplies.all(issue.id, nowMs, replyQueryLimit)
      ) as unknown as RawInboxRow[];
      hasMoreLiveReplies = rawRepliesDesc.length > replyFetchWindow;
      rawReplies = (hasMoreLiveReplies ? rawRepliesDesc.slice(0, replyFetchWindow) : rawRepliesDesc).reverse();
      const replyActorIds = rawReplies.map((r) => (r.target_actor_id === 'root' ? rootId : r.target_actor_id));
      const replyActorMap = fetchActorReceiptMap(this.ctx.db, replyActorIds);
      liveReplies = rawReplies.map((r) => ({
        ...mapInboxReplyRow(r, rootId, replyActorMap),
        seenAt: r.console_seen_at !== null && r.console_seen_at !== undefined ? Number(r.console_seen_at) : null,
      }));
    }
    if (timings) timings.repliesMs = Number((performance.now() - t0).toFixed(2));

    const metaReplies = Array.isArray(meta.replies) ? meta.replies : [];
    const seenReplyKeys = new Set<string>();
    const allReplies: Array<Record<string, unknown>> = [];
    let metaUniqueCount = 0;
    const seenMetaKeys = new Set<string>();
    for (const r of metaReplies) {
      if (r && typeof r === 'object' && !Array.isArray(r)) {
        const rec = r as Record<string, unknown>;
        const k = String(rec.id ?? rec.ref ?? rec.seq ?? `${rec.at ?? ''}:${rec.text ?? ''}`).replace(/^inbox:/, '');
        if (!seenMetaKeys.has(k)) {
          seenMetaKeys.add(k);
          metaUniqueCount += 1;
        }
        if (beforeSeq !== undefined) {
          const rawSeq = typeof rec.seq === 'number' && Number.isFinite(rec.seq) ? Math.floor(rec.seq) : null;
          if (rawSeq !== null ? rawSeq >= beforeSeq : hasMoreLiveReplies) continue;
        }
        if (!seenReplyKeys.has(k)) { seenReplyKeys.add(k); allReplies.push(slimReplyPayload(rec)); }
      }
    }
    let liveOverlappingMeta = 0;
    for (const r of liveReplies) {
      const k = String(r.id ?? r.ref ?? r.seq).replace(/^inbox:/, '');
      if (seenMetaKeys.has(k)) liveOverlappingMeta += 1;
      if (!seenReplyKeys.has(k)) {
        seenReplyKeys.add(k);
        allReplies.push(slimReplyPayload(r as unknown as Record<string, unknown>));
      }
    }
    const omittedLiveReplies = Math.max(0, liveRepliesTotal - liveReplies.length);
    const repliesTotal = beforeSeq !== undefined
      ? liveRepliesTotal + Math.max(0, metaUniqueCount - liveOverlappingMeta)
      : allReplies.length + omittedLiveReplies;
    const bodyUpdatedAt =
      typeof meta.bodyUpdatedAt === 'number' && Number.isFinite(meta.bodyUpdatedAt) && meta.bodyUpdatedAt > 0
        ? Math.trunc(meta.bodyUpdatedAt)
        : null;
    const bodyTs = bodyUpdatedAt ?? (Number(issue.updated_at) || 0);
    const issueClosedKinds = new Set(['issue.closed', 'issue_close', 'issue.close']);
    const systemMetaKinds = new Set([
      'system',
      'hook',
      'external',
      'alert',
      'engine_halt_alert',
      'system_alert',
      'status',
    ]);
    const iterPostBodyMetaReplies = (
      visit: (entry: { rec: Record<string, unknown>; ts: number; rawRole: string; rawKind: string }) => void,
    ): void => {
      if (bodyTs <= 0) return;
      for (const r of metaReplies) {
        if (!r || typeof r !== 'object' || Array.isArray(r)) continue;
        const rec = r as Record<string, unknown>;
        const ts = Number(rec.createdAt ?? rec.at ?? rec.created_at) || 0;
        const rawKind = typeof rec.kind === 'string' ? rec.kind.trim().toLowerCase() : '';
        const rawRole = typeof rec.role === 'string' ? rec.role.trim().toLowerCase() : '';
        if (rawRole === 'system' || rawKind === 'system' || issueClosedKinds.has(rawKind) || ts <= bodyTs) continue;
        visit({ rec, ts, rawRole, rawKind });
      }
    };

    const unsyncedReplyCandidates: Array<{ id: string; createdAt: number; text: string }> = [];
    iterPostBodyMetaReplies(({ rec, ts }) => {
      const text = typeof rec.text === 'string' ? rec.text : typeof rec.body === 'string' ? rec.body : typeof rec.message === 'string' ? rec.message : '';
      if (!text.includes('![[')) return;
      const k = String(rec.id ?? rec.ref ?? rec.seq ?? `${ts}:${text}`).replace(/^inbox:/, '');
      unsyncedReplyCandidates.push({ id: k, createdAt: ts, text });
    });

    let replies: Array<Record<string, unknown>>;
    let repliesTruncated = false;
    let hasMoreReplies = false;
    let replyMeta: Array<{ id: string; createdAt: number; role?: string; kind?: string }> | undefined;
    if (repliesMode === 'none' || repliesLimit === 0) {
      replies = [];
      repliesTruncated = repliesTotal > 0;
      hasMoreReplies = repliesTotal > 0;
      if (bodyTs > 0) {
        const seenMeta = new Set<string>();
        const metaItems: Array<{ id: string; createdAt: number; role?: string; kind?: string }> = [];
        iterPostBodyMetaReplies(({ rec, ts, rawRole, rawKind }) => {
          const k = String(rec.id ?? rec.ref ?? rec.seq ?? `${ts}:${rec.text ?? ''}`).replace(/^inbox:/, '');
          if (!seenMeta.has(k)) {
            seenMeta.add(k);
            metaItems.push({
              id: k,
              createdAt: ts,
              ...(rawRole ? { role: rawRole } : {}),
              ...(rawKind ? { kind: rawKind } : {}),
            });
          }
        });
        const liveMetaRows = this.stmtIssueReplyMeta.all(issue.id, nowMs, bodyTs) as unknown as Array<{ seq: number; target_actor_id: string; sender_id: string; kind: string; created_at: number; payload?: string | null }>;
        for (const row of liveMetaRows) {
          const rawKind = (row.kind ?? '').trim().toLowerCase();
          if (issueClosedKinds.has(rawKind) || rawKind === 'system') continue;
          const isOwner = isUserInboxSender(row.kind, row.sender_id);
          const isSysKind = systemMetaKinds.has(rawKind);
          const effKind = isOwner ? 'user' : isSysKind ? rawKind : row.target_actor_id === 'user' ? 'report' : (rawKind || 'report');
          const effRole = isOwner ? 'user' : isSysKind ? 'system' : 'agent';
          const k = String(row.seq);
          if (!seenMeta.has(k)) {
            seenMeta.add(k);
            metaItems.push({ id: k, createdAt: Number(row.created_at), role: effRole, kind: effKind });
          }
          if (!isSysKind) {
            const text = extractReplyTextFromPayload(row.payload);
            if (text) unsyncedReplyCandidates.push({ id: k, createdAt: Number(row.created_at), text });
          }
        }
        if (metaItems.length > 0) replyMeta = metaItems;
      }
    } else {
      if (bodyTs > 0) {
        for (const row of rawReplies) {
          const ts = Number(row.created_at) || 0;
          if (ts <= bodyTs) continue;
          const rawKind = (row.kind ?? '').trim().toLowerCase();
          if (issueClosedKinds.has(rawKind) || systemMetaKinds.has(rawKind)) continue;
          const text = extractReplyTextFromPayload(row.payload);
          if (text) unsyncedReplyCandidates.push({ id: String(row.seq), createdAt: ts, text });
        }
      }
      if (repliesMode === 'summary') {
        const summarySource = repliesLimit !== undefined && allReplies.length > repliesLimit ? allReplies.slice(-repliesLimit)
          : hasMoreLiveReplies && allReplies.length > replyFetchWindow ? allReplies.slice(-replyFetchWindow) : allReplies;
        replies = summarySource.map(summarizeReply);
        hasMoreReplies = hasMoreLiveReplies || summarySource.length < allReplies.length;
        repliesTruncated = repliesTotal > 0;
      } else if (repliesLimit !== undefined && allReplies.length > repliesLimit) {
        replies = allReplies.slice(-repliesLimit);
        hasMoreReplies = true;
        repliesTruncated = true;
      } else if (hasMoreLiveReplies && allReplies.length > replyFetchWindow) {
        replies = allReplies.slice(-replyFetchWindow);
        hasMoreReplies = true;
        repliesTruncated = true;
      } else {
        replies = allReplies;
        hasMoreReplies = hasMoreLiveReplies || (beforeSeq === undefined && omittedLiveReplies > 0);
        repliesTruncated = hasMoreReplies;
      }
    }

    const baseOwnerReplies = typeof meta.ownerReplies === 'number' && Number.isFinite(meta.ownerReplies)
      ? meta.ownerReplies : Array.isArray(meta.ownerReplies) ? meta.ownerReplies.length : 0;
    const ownerReplies = baseOwnerReplies + liveOwnerReplies;

    const state: 'open' | 'closed' = isClosedIssueStatus(issue.status) ? 'closed' : 'open';
    const column = issue.column ?? (state === 'closed' ? 'done' : 'queued');
    const metaNote = typeof meta.note === 'string' && meta.note.trim() ? meta.note.trim() : `body:${issue.id}`;
    const normOpts: DeliverablePathNormOptions = { aliases: opts?.workPathAliases };

    if (timings) t0 = performance.now();
    const metaFiles = extractFilesFromNoteMeta(meta, normOpts);
    const rawFileCandidates = [
      ...metaFiles,
      ...extractFileLinksFromText(issue.body, normOpts),
    ];
    const seenTargets = new Set<string>();
    const fileInspectTargets: DetailFileInspectTarget[] = [];
    const seenInspectTargets = new Set<string>();
    const inspectedByTarget = new Map<string, DeliverableFileMeta | null>();
    const inspectTarget = (target: string, rawPath: string, format: WireFileFormat): DeliverableFileMeta | null => {
      if (!seenInspectTargets.has(target)) {
        seenInspectTargets.add(target);
        fileInspectTargets.push({ target, rawPath });
      }
      if (inspectedByTarget.has(target)) return inspectedByTarget.get(target) ?? null;
      let inspected: DeliverableFileMeta | null = null;
      if (fileResolveOpts && activeInspector) {
        inspected =
          activeInspector.inspectMeta(target, format, fileResolveOpts) ??
          (rawPath !== target ? activeInspector.inspectMeta(rawPath, format, fileResolveOpts) : null);
      }
      inspectedByTarget.set(target, inspected);
      return inspected;
    };
    const files = rawFileCandidates
      .filter((file) => {
        const target = file.deliverable?.path ?? canonicalizeDeliverablePath(file.path, normOpts);
        if (!target || seenTargets.has(target)) return false;
        seenTargets.add(target);
        return true;
      })
      .map((file, idx) => {
        const target = file.deliverable?.path ?? canonicalizeDeliverablePath(file.path, normOpts);
        const inspected = inspectTarget(target, file.path, file.format);
        return {
          ...file,
          n: file.n || idx + 1,
          target,
          deliverable: { path: target, v: file.deliverable?.v ?? 1 },
          ...(inspected
            ? {
                hash: inspected.hash,
                size: inspected.size,
                ...(inspected.mtimeMs !== undefined ? { fileMtime: inspected.mtimeMs } : {}),
                live: {
                  hash: inspected.liveHash,
                  size: inspected.size,
                  ...(inspected.mtimeMs !== undefined ? { mtime: inspected.mtimeMs } : {}),
                },
              }
            : {}),
        };
      });
    if (timings) timings.filesMs = Number((performance.now() - t0).toFixed(2));

    const createdBy = issue.createdBy ?? rootId;
    const explicitMetaUpdatedBy = typeof meta.updatedBy === 'string' && meta.updatedBy.trim() ? meta.updatedBy.trim() : null;
    const fallbackUpdatedBy = explicitMetaUpdatedBy ?? rootId;
    const stateAt = typeof meta.stateAt === 'number' && Number.isFinite(meta.stateAt) ? meta.stateAt : issue.updated_at;
    const defaultStage =
      typeof meta.stage === 'string' && meta.stage.trim()
        ? meta.stage.trim()
        : state === 'closed'
          ? 'done'
          : 'todo';
    const closeEvents = loadIssueCloseEvents(this.ctx.db, issue.id);
    const latestCloseEvent = closeEvents[0] ?? null;
    const history = buildIssueHistory(issue, meta, rawSyncHistory, {
      rootId, metaNote, createdBy, updatedBy: fallbackUpdatedBy, defaultStage, blockedBy, closeEvents,
    }) as WireIssueEvent[];
    const lastHistoryBy = history.length > 0 ? history[history.length - 1]?.by : undefined;
    const updatedBy =
      explicitMetaUpdatedBy ??
      (typeof lastHistoryBy === 'string' && lastHistoryBy.trim() ? lastHistoryBy.trim() : null) ??
      rootId;

    const titles =
      Array.isArray(meta.titles) && meta.titles.length > 0
        ? (meta.titles.filter((t): t is string => typeof t === 'string') as string[])
        : [issue.title];
    const postponeCount = typeof meta.postponeCount === 'number' && Number.isFinite(meta.postponeCount) ? meta.postponeCount : 0;
    let notes: unknown[] = Array.isArray(meta.notes) ? [...meta.notes] : [];
    const usesLinkedNotes = notes.length === 0;
    if (usesLinkedNotes) {
      if (timings) t0 = performance.now();
      const linkedNotes = this.issueNotesIndex.getNotesForIssue(issue.id, 100);
      if (timings) timings.notesMs = Number((performance.now() - t0).toFixed(2));
      if (linkedNotes.length > 0) notes = linkedNotes;
    }
    const quotes = meta.quotes && typeof meta.quotes === 'object' && !Array.isArray(meta.quotes)
      ? (meta.quotes as Record<string, unknown>) : {};
    const lastClosedEv = [...history].reverse().find((ev) => ev.type === 'closed');
    const latestCloseAt =
      latestCloseEvent && typeof latestCloseEvent.createdAt === 'number' && Number.isFinite(latestCloseEvent.createdAt)
        ? latestCloseEvent.createdAt
        : null;
    const closedBy =
      latestCloseEvent?.closedBy
        ? latestCloseEvent.closedBy
        : meta.closedBy !== undefined && meta.closedBy !== null
          ? meta.closedBy
          : state === 'closed' ? (lastClosedEv?.by ?? updatedBy) : undefined;
    const reason =
      meta.reason ?? meta.closeReason ??
      (state === 'closed'
        ? (typeof lastClosedEv?.reason === 'string' ? lastClosedEv.reason : issue.status === 'cancelled' ? 'not_planned' : undefined)
        : undefined);
    const canonicalResult = resolveCanonicalIssueResult(latestCloseEvent, meta);
    const result =
      latestCloseEvent !== null
        ? (canonicalResult ?? undefined)
        : canonicalResult !== null
          ? canonicalResult
          : state === 'closed' && lastClosedEv?.result !== undefined
            ? lastClosedEv.result
            : undefined;
    const openRequests = queryIssueOwnerRequests(this.ctx.db, issue.id, { openOnly: true, nowMs });
    const ready = isIssueReadyToRun(this.ctx.db, state, blockedBy);
    const rawProgress = meta.progress && typeof meta.progress === 'object' && !Array.isArray(meta.progress)
      ? (meta.progress as Record<string, unknown>) : undefined;
    const progress = rawProgress
      ? { ...rawProgress, sources: Array.isArray(rawProgress.sources) ? rawProgress.sources : [], by: typeof rawProgress.by === 'string' ? rawProgress.by : '' }
      : undefined;

    const resultText = typeof result === 'string' ? result : '';
    const combinedEmbedSource = resultText ? `${issue.body ?? ''}\n${resultText}` : (issue.body ?? '');
    const fileHints = Array.isArray(meta.files) ? issueArtifactFileHints(meta.files) : undefined;
    const explicitEmbedCandidates = [
      ...metaFiles,
      ...(combinedEmbedSource.includes('![[')
        ? extractFileLinksFromText(stripCodeFromMarkdown(combinedEmbedSource), normOpts).filter((f) => f.kind === 'embed')
        : []),
    ];
    const unreadCutoverAt = this.ctx.getUnreadCutoverAt();
    const deliverableAtMap = batchLoadIssueDeliverableUpdatedAt(this.ctx.db, [issue.id], (rawPath) =>
      canonicalizeDeliverablePath(rawPath, normOpts),
    ).get(issue.id);
    const seenTabPaths = new Set<string>();
    const artifactTabs: Array<{ id: string; label: string; kind: string; path: string; updatedAt?: number; fileMtime?: number }> = [];
    for (const file of explicitEmbedCandidates) {
      const target = file.deliverable?.path ?? canonicalizeDeliverablePath(file.path, normOpts);
      if (!target || seenTabPaths.has(target)) continue;
      seenTabPaths.add(target);
      const updatedAt = resolveDeliverableTabUpdatedAt(deliverableAtMap, target, unreadCutoverAt);
      const inspected = inspectTarget(target, file.path, file.format);
      artifactTabs.push({
        id: `path:${target}`, label: file.name || target.split('/').pop() || target,
        kind: mapFormatToArtifactKind(fileHints?.get(file.path)?.format || file.format, file.path),
        path: target,
        ...(updatedAt !== undefined ? { updatedAt } : {}),
        ...(inspected?.mtimeMs !== undefined ? { fileMtime: inspected.mtimeMs } : {}),
      });
    }

    const unsyncedReplyArtifactMap = new Map<
      string,
      { id: string; label: string; kind: string; path: string; replyId: string; replyAt: number; updatedAt?: number; fileMtime?: number }
    >();
    for (const candidate of unsyncedReplyCandidates) {
      const replyFiles = extractFileLinksFromText(stripCodeFromMarkdown(candidate.text), normOpts).filter((f) => f.kind === 'embed');
      for (const file of replyFiles) {
        const target = file.deliverable?.path ?? canonicalizeDeliverablePath(file.path, normOpts);
        if (!target || seenTabPaths.has(target)) continue;
        const existing = unsyncedReplyArtifactMap.get(target);
        if (existing) {
          if (candidate.createdAt >= existing.replyAt) {
            existing.replyId = candidate.id;
            existing.replyAt = candidate.createdAt;
          }
          continue;
        }
        const updatedAt = resolveDeliverableTabUpdatedAt(deliverableAtMap, target, unreadCutoverAt);
        const inspected = inspectTarget(target, file.path, file.format);
        unsyncedReplyArtifactMap.set(target, {
          id: `path:${target}`,
          label: file.name || target.split('/').pop() || target,
          kind: mapFormatToArtifactKind(file.format, file.path),
          path: target,
          replyId: candidate.id,
          replyAt: candidate.createdAt,
          ...(updatedAt !== undefined ? { updatedAt } : {}),
          ...(inspected?.mtimeMs !== undefined ? { fileMtime: inspected.mtimeMs } : {}),
        });
      }
    }
    const unsyncedReplyArtifacts = Array.from(unsyncedReplyArtifactMap.values());

    const metaReceipt =
      meta.latestReceipt && typeof meta.latestReceipt === 'object' && !Array.isArray(meta.latestReceipt)
        ? (meta.latestReceipt as Record<string, unknown>) : null;
    const liveIdx = state === 'open' ? queryLatestIssueReceipts(this.ctx.db, [issue.id], rootId) : null;
    const latestReceipt = state !== 'open'
      ? null
      : liveIdx?.hasLiveInbox.has(issue.id)
        ? ((liveIdx.receipts.get(issue.id) as Record<string, unknown> | undefined) ?? null)
        : metaReceipt;

    const unreadActorSet = new Set<string>();
    const readActorSet = new Set<string>();
    for (const r of rawReplies) {
      if (!isUserInboxSender(r.kind, r.sender_id)) continue;
      const targetId = r.target_actor_id === 'root' ? rootId : r.target_actor_id;
      if (!targetId) continue;
      if (r.drained_at == null || Number(r.drained_at) <= 0) unreadActorSet.add(targetId);
      else readActorSet.add(targetId);
    }
    if (liveIdx?.hasLiveInbox.has(issue.id) && latestReceipt && typeof latestReceipt.readerId === 'string' && latestReceipt.readerId) {
      if (latestReceipt.readAt == null) unreadActorSet.add(latestReceipt.readerId);
      else readActorSet.add(latestReceipt.readerId);
    }
    for (const id of unreadActorSet) readActorSet.delete(id);
    const unreadReceiptActorIds = [...unreadActorSet].sort();
    const readReceiptActorIds = [...readActorSet].sort();

    const unreadInfo = this.ctx.queryUnreadInfoByIssue([issue.id]);
    const ownerProj = buildOwnerIssueStateProjection(
      issue,
      this.ctx.getOwnerIssueState(issue.id),
      unreadInfo.latestUnreadSeqs.get(issue.id),
      openRequests.length,
      unreadInfo.unseenDelayedIssues.has(issue.id),
    );
    // F16: When a canonical close event exists with an empty summary, strip obsolete `meta.result`
    // on the projected detail so downstream normalizers never resurrect an outdated close summary.
    const projectedIssueMeta =
      latestCloseEvent !== null && canonicalResult === null && Object.prototype.hasOwnProperty.call(meta, 'result')
        ? (() => {
            const copy = { ...meta };
            delete copy.result;
            return copy;
          })()
        : meta;
    const issueWithOwner: WireIssue = { ...issue, meta: projectedIssueMeta, ...ownerProj };
    const detail = {
      ...issueWithOwner,
      latestReceipt,
      handle: issue.id, no: issue.num, note: metaNote,
      ...(files.length > 0 ? { files } : {}),
      hasArtifacts: artifactTabs.length > 0, artifactCount: artifactTabs.length, artifactTabs,
      unsyncedReplyArtifacts,
      bodyUpdatedAt,
      latestCloseAt,
      state, column, assignee: issue.assignee_id ?? rootId,
      sources: [], versions: 1, titles, postponeCount,
      ...(meta.mark !== undefined && meta.mark !== null ? { mark: meta.mark } : {}),
      ...(meta.due !== undefined && meta.due !== null ? { due: meta.due } : {}),
      ...(meta.wakeAt !== undefined && meta.wakeAt !== null ? { wakeAt: meta.wakeAt } : {}),
      ...(meta.revisitAt !== undefined && meta.revisitAt !== null ? { revisitAt: meta.revisitAt } : {}),
      ...(closedBy !== undefined ? { closedBy } : {}),
      ...(reason !== undefined ? { reason } : {}),
      ...(result !== undefined ? { result } : {}),
      ...(latestCloseEvent ? { latestCloseEvent } : {}),
      openRequests,
      ...(meta.movedAt !== undefined && meta.movedAt !== null ? { movedAt: meta.movedAt } : {}),
      ...(meta.movedBy !== undefined && meta.movedBy !== null ? { movedBy: meta.movedBy } : {}),
      ...(meta.movedWhy !== undefined && meta.movedWhy !== null ? { movedWhy: meta.movedWhy } : {}),
      ...(progress ? { progress } : {}),
      notes, quotes, ownerReplies, changes: Array.isArray(meta.changes) ? meta.changes : [],
      unlocks: blocks.length, ready,
      createdBy, createdAt: issue.created_at, updatedBy, updatedAt: issue.updated_at, stateAt,
      ...(typeof meta.stateSeq === 'number' ? { stateSeq: meta.stateSeq } : {}),
      ...(typeof meta.need === 'string' ? { need: meta.need } : {}),
      ...(typeof meta.minutes === 'number' ? { minutes: meta.minutes } : {}),
      ...(typeof meta.stage === 'string' && meta.stage.trim() ? { stage: meta.stage.trim() } : { stage: null }),
      ...(meta.priorityFloor ? { priorityFloor: meta.priorityFloor } : {}),
      bodies: [{ note: metaNote, text: issue.body, at: issue.updated_at, by: updatedBy, sources: [], ...(files.length > 0 ? { files } : {}) }],
      issue: issueWithOwner, body: issue.body, children, blockedBy, dependsOn: blockedBy, blocks, history, replies,
      repliesTotal, hasMoreReplies, ...(replyMeta ? { replyMeta } : {}), ...(repliesTruncated ? { repliesTruncated: true } : {}),
    };

    const nextScheduledDeliverAt = queryNextScheduledOwnerInboxDeliverAt(this.ctx.db, nowMs, issue.id);
    const filesStatFp = this.computeFilesStatFingerprint(fileInspectTargets, fileResolveOpts, activeInspector);
    const revKey = this.computeIssueRevisionKey(
      rawRow,
      usesLinkedNotes,
      metaOnlyBlockedBy,
      unreadReceiptActorIds,
      readReceiptActorIds,
      { skipReplies, bodyTs, replyQueryLimit, beforeSeq },
    );
    const replyTurnIds = repliesMode === 'full' ? extractPendingReplyTurnIds(replies) : [];
    const revGen = ++this.detailGenSeq;
    this.touchDetailCache(detailCacheKey, {
      revGen, dv, nextScheduledDeliverAt, revKey, filesStatFp, rawRow, usesLinkedNotes, metaOnlyBlockedBy,
      unreadReceiptActorIds, readReceiptActorIds, fileInspectTargets, bodyTs, replyTurnIds, detail,
    });
    return structuredClone(detail);
  }
}
