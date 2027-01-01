import crypto from 'node:crypto';
import { performance } from 'node:perf_hooks';
import type { StatementSync } from 'node:sqlite';
import { ownerInboxSqlPredicate } from '../../../platform/src/index.ts';
import { queryActorPostCompactMetricsLight, resolveEffectiveActorContextMetrics } from '../actor-watermark.ts';
import { RESUMABLE_ISSUE_SESSION_SQL } from '../issue-session-sql.ts';
import { getLiveActorContextTelemetryFreshnessToken } from '../live-context-telemetry.ts';
import { hasTable, prepareInboxQuery } from '../db.ts';
import type { WorkFileResolveOptions } from '../deliverable-links.ts';
import { queryIssueRowByIdOrNum } from '../gateway-issues-ro.ts';
import type { IssueNotesIndex } from '../issue-notes-index.ts';
import { inboxReceiptSelect } from '../receipts-ro.ts';
import type { RawIssueProjectionRow } from '../record-helpers.ts';
import { FEED_INBOX_CONTENT_WHERE, type ReadOnlyStoreContext } from '../watermarks.ts';
import {
  MAX_DETAIL_CACHE_ENTRIES,
  buildDetailCacheKey,
  normalizeDetailOpts,
  sameRawIssueRow,
  type DetailCacheEntry,
  type DetailFileInspectTarget,
  type IssueDeliverableFileInspectSession,
  type IssueDeliverableFileInspector,
  type IssueDetailOptions,
  type NormalizedDetailOpts,
} from './types.ts';

export interface RevisionCacheDeps {
  ctx: ReadOnlyStoreContext;
  fileInspector: IssueDeliverableFileInspector | undefined;
  seenCol: 'console_seen_at' | 'drained_at';
  stmtIssueById: StatementSync;
  stmtIssueByNum: StatementSync;
  stmtIssueBlocks: StatementSync;
  issueNotesIndex: IssueNotesIndex;
}

export type ProbeDetailResult =
  | { kind: 'missing' }
  | { kind: 'hit'; entry: DetailCacheEntry; norm: NormalizedDetailOpts }
  | {
      kind: 'miss';
      rawRow: RawIssueProjectionRow;
      dv: number;
      nowMs: number;
      detailCacheKey: string;
      norm: NormalizedDetailOpts;
    };

function hashJsonTuples<T>(rows: readonly T[], toTuple: (row: T) => unknown[]): string {
  const h = crypto.createHash('sha256');
  for (const row of rows) {
    h.update(JSON.stringify(toTuple(row)));
    h.update('\0');
  }
  return h.digest('hex');
}

export class IssueDetailRevisionCache {
  private readonly ctx: ReadOnlyStoreContext;
  private readonly fileInspector: IssueDeliverableFileInspector | undefined;
  private readonly stmtIssueById: StatementSync;
  private readonly stmtIssueByNum: StatementSync;
  private readonly stmtIssueBlocks: StatementSync;
  private readonly issueNotesIndex: IssueNotesIndex;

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
  private readonly stmtSessions: StatementSync | null;
  private readonly stmtSessionEvents: StatementSync | null;
  private readonly stmtRevActor: StatementSync;
  private readonly hasNoteIndexes: boolean;
  private readonly stmtRevNotesIssueCount: StatementSync | null;
  private readonly stmtRevNotesAboutCount: StatementSync | null;
  private readonly stmtRevNotesRows: StatementSync | null;

  private readonly detailCache = new Map<string, DetailCacheEntry>();
  private detailGenSeq = 0;
  private missTokenSeq = 0;

  constructor(deps: RevisionCacheDeps) {
    this.ctx = deps.ctx;
    this.fileInspector = deps.fileInspector;
    this.stmtIssueById = deps.stmtIssueById;
    this.stmtIssueByNum = deps.stmtIssueByNum;
    this.stmtIssueBlocks = deps.stmtIssueBlocks;
    this.issueNotesIndex = deps.issueNotesIndex;

    const { db } = deps.ctx;
    this.stmtRevChildren = db.prepare(`SELECT id, updated_at FROM issues WHERE parent_id = ? ORDER BY priority ASC, num ASC`);
    this.stmtRevBlockedBy = db.prepare(
      `SELECT d.blocked_by_id, i.status AS blocker_status FROM issue_deps d LEFT JOIN issues i ON i.id = d.blocked_by_id
       WHERE d.issue_id = ? ORDER BY d.created_at ASC`,
    );
    this.stmtBlockerStatus = db.prepare(`SELECT status FROM issues WHERE id = ?`);
    this.stmtRevSync = db.prepare(
      `SELECT COUNT(*) AS cnt, COALESCE(MAX(seq), 0) AS max_seq FROM sync_actions WHERE entity_type = 'issue' AND entity_id = ?`,
    );
    const feedInboxScope = `ref_id IS NOT NULL AND ref_id = ? AND ${FEED_INBOX_CONTENT_WHERE}`;
    this.stmtRevInboxAgg = this.prepareRevInboxAgg(deps.seenCol);
    this.stmtRevInboxLatest = prepareInboxQuery(
      db,
      `SELECT seq, target_actor_id, sender_id, kind, deliver_at, drained_at, ${inboxReceiptSelect(db)}
       FROM inbox INDEXED BY idx_inbox_ref_id_feed WHERE ${feedInboxScope} ORDER BY seq DESC LIMIT 1`,
    );
    this.stmtRevInboxPostBodyMeta = prepareInboxQuery(
      db,
      `SELECT seq, target_actor_id, sender_id, kind, created_at,
              CASE WHEN instr(COALESCE(payload, ''), '![[') > 0 THEN payload ELSE '' END AS embed_payload
       FROM inbox INDEXED BY idx_inbox_ref_id_feed WHERE ${feedInboxScope} AND created_at > ? ORDER BY seq ASC LIMIT 500`,
    );
    this.stmtRevInboxPage = this.prepareRevInboxPage(deps.seenCol, false);
    this.stmtRevInboxPageBefore = this.prepareRevInboxPage(deps.seenCol, true);

    let revReqStmt: StatementSync | null = null;
    if (hasTable(db, 'owner_requests')) {
      try {
        revReqStmt = db.prepare(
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
    if (hasTable(db, 'issue_close_events')) {
      try {
        revCloseStmt = db.prepare(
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
      revDelivStmt = db.prepare(`SELECT COALESCE(MAX(at), 0) AS max_at, COUNT(*) AS cnt FROM deliverables WHERE source_kind = 'issue' AND source_id = ? AND removed_from_source = 0`);
    } catch {
      try { revDelivStmt = db.prepare(`SELECT COALESCE(MAX(at), 0) AS max_at, COUNT(*) AS cnt FROM deliverables WHERE source_kind = 'issue' AND source_id = ?`); } catch { revDelivStmt = null; }
    }
    this.stmtRevDeliverableMaxAt = revDelivStmt;
    this.stmtSessions = hasTable(db, 'actor_issue_sessions') ? db.prepare(`
      SELECT b.*, a.kind, a.model, a.work_dir, a.status, a.context_generation,
        CASE WHEN b.role IN ('lead','candidate') AND a.kind='worker'
          AND a.model IS b.bound_model AND a.work_dir IS b.bound_work_dir
          AND NOT coalesce(json_extract(a.workspace_json,'$.detachedHead'), 0)
        THEN a.status IN ('idle','running','waiting') OR (${RESUMABLE_ISSUE_SESSION_SQL}) ELSE 0 END AS visible
      FROM actor_issue_sessions b LEFT JOIN actors a ON a.id=b.actor_id
      WHERE b.issue_id=? ORDER BY b.role,b.actor_id`) : null;
    this.stmtSessionEvents = hasTable(db, 'issue_session_events') ? db.prepare(
      'SELECT * FROM issue_session_events WHERE issue_id=? ORDER BY epoch',
    ) : null;
    this.stmtRevActor = db.prepare(`SELECT id, name, status, updated_at FROM actors WHERE id = ?`);

    const idxRows = db.prepare(`PRAGMA index_list(messages_meta)`).all() as Array<{ name: string }>;
    const idxNames = new Set(idxRows.map((r) => r.name));
    this.hasNoteIndexes = idxNames.has('idx_messages_note_issue') && idxNames.has('idx_messages_note_about');
    this.stmtRevNotesIssueCount = this.hasNoteIndexes
      ? db.prepare(`SELECT COUNT(*) AS cnt FROM messages_meta WHERE kind = 'note' AND json_extract(meta, '$.issue') IS NOT NULL AND json_extract(meta, '$.issue') = ?`)
      : null;
    this.stmtRevNotesAboutCount = this.hasNoteIndexes
      ? db.prepare(`SELECT COUNT(*) AS cnt FROM messages_meta WHERE kind = 'note' AND json_extract(meta, '$.about') IS NOT NULL AND json_extract(meta, '$.about') = ?`)
      : null;
    this.stmtRevNotesRows = this.hasNoteIndexes
      ? db.prepare(
          `SELECT id, actor_id, created_at, summary, meta FROM messages_meta
            WHERE kind = 'note' AND json_extract(meta, '$.issue') IS NOT NULL AND json_extract(meta, '$.issue') = ?
           UNION
           SELECT id, actor_id, created_at, summary, meta FROM messages_meta
            WHERE kind = 'note' AND json_extract(meta, '$.about') IS NOT NULL AND json_extract(meta, '$.about') = ?
           ORDER BY created_at ASC, id ASC LIMIT 100`,
        )
      : null;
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

  evictIssueDetailByIdOrNum(idOrNum: string): void {
    if (this.detailCache.size === 0) return;
    const trimmed = idOrNum.trim();
    const numMatch = /^I?(\d+)$/i.exec(trimmed);
    const numVal = numMatch ? Number.parseInt(numMatch[1]!, 10) : NaN;
    for (const [key, entry] of this.detailCache) {
      if (entry.rawRow.id === trimmed || (!Number.isNaN(numVal) && entry.rawRow.num === numVal)) {
        this.detailCache.delete(key);
      }
    }
  }

  touchDetailCache(key: string, entry: DetailCacheEntry): void {
    this.detailCache.delete(key);
    while (this.detailCache.size >= MAX_DETAIL_CACHE_ENTRIES) {
      const oldest = this.detailCache.keys().next().value;
      if (oldest === undefined) break;
      this.detailCache.delete(oldest);
    }
    this.detailCache.set(key, entry);
  }

  storeDetail(key: string, entry: Omit<DetailCacheEntry, 'revGen'>): void {
    const revGen = ++this.detailGenSeq;
    this.touchDetailCache(key, { revGen, ...entry });
  }

  resolveFileInspector(
    fileResolveOpts?: WorkFileResolveOptions,
    session?: IssueDeliverableFileInspectSession,
  ): IssueDeliverableFileInspectSession | IssueDeliverableFileInspector | undefined {
    if (!fileResolveOpts || !this.fileInspector) return undefined;
    if (session) return session;
    return this.fileInspector.createSession ? this.fileInspector.createSession(fileResolveOpts) : this.fileInspector;
  }

  computeFilesStatFingerprint(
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

  private telemetryToken(row: RawIssueProjectionRow): string {
    // Live turn telemetry may change without a SQLite commit.
    return row.lead_actor_id ? getLiveActorContextTelemetryFreshnessToken(this.ctx.dbPath) : '';
  }

  readSessionSnapshot(row: RawIssueProjectionRow) {
    const telemetryToken = this.telemetryToken(row);
    const bindings = this.stmtSessions?.all(row.id) ?? [];
    const events = this.stmtSessionEvents?.all(row.id) ?? [];
    if (!bindings.length && !events.length) return { data: {}, revision: '', telemetryToken };
    const lead = row.lead_actor_id;
    const metrics = lead && bindings.some(b => b.visible && b.actor_id === lead)
      ? resolveEffectiveActorContextMetrics(this.ctx.db, lead, queryActorPostCompactMetricsLight(this.ctx.db, lead)) : null;
    const issueSessions = bindings.filter(b => b.visible).map(b => ({
      id: b.actor_id, role: b.role, model: b.model,
      ...(b.actor_id === lead && metrics?.contextUtilizationPct != null
        ? { usedPct: Math.round(metrics.contextUtilizationPct) } : {}),
    }));
    const sessionEvents = events.filter(e => ['promotion','handoff','fallback'].includes(String(e.kind)))
      .map(({ epoch, at, kind, model }) => ({ epoch, at, kind, model }));
    return {
      data: issueSessions.length || sessionEvents.length ? { issueSessions, sessionEvents } : {},
      revision: JSON.stringify([bindings, events, metrics]),
      telemetryToken,
    };
  }

  computeIssueRevisionKey(
    rawRow: RawIssueProjectionRow,
    usesLinkedNotes: boolean,
    metaOnlyBlockedBy: readonly string[],
    unreadReceiptActorIds: readonly string[],
    readReceiptActorIds: readonly string[],
    inboxOpts: { skipReplies: boolean; bodyTs: number; replyQueryLimit: number; beforeSeq?: number },
    sessionRevision = this.readSessionSnapshot(rawRow).revision,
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
      | { cnt?: number; max_seq?: number; owner_cnt?: number; user_cnt?: number; drained_cnt?: number; seen_cnt?: number; sum_del?: number; sum_dr?: number; sum_seen?: number; sum_cr?: number }
      | undefined;
    const ownerVisibleCnt = Number(agg?.cnt ?? 0);
    let inboxDigest: unknown = '0';
    if (ownerVisibleCnt > 0) {
      const aggTuple = [
        ownerVisibleCnt, Number(agg?.max_seq ?? 0), Number(agg?.owner_cnt ?? 0), Number(agg?.user_cnt ?? 0),
        Number(agg?.drained_cnt ?? 0), Number(agg?.seen_cnt ?? 0), Number(agg?.sum_del ?? 0),
        Number(agg?.sum_dr ?? 0), Number(agg?.sum_seen ?? 0), Number(agg?.sum_cr ?? 0),
      ];
      const latestRow = this.stmtRevInboxLatest.get(issueId) as
        | { seq: number; target_actor_id: string; sender_id: string; kind: string; deliver_at: number; drained_at: number | null; claimed_at?: number | null; processing_failed?: number }
        | undefined;
      const latestTuple = latestRow
        ? [
            latestRow.seq, latestRow.target_actor_id, latestRow.sender_id, latestRow.kind,
            latestRow.deliver_at, latestRow.drained_at, latestRow.claimed_at, Number(latestRow.processing_failed ?? 0),
          ]
        : null;
      if (inboxOpts.skipReplies) {
        let postBodySig: unknown = '0';
        if (inboxOpts.bodyTs > 0) {
          const postRows = this.stmtRevInboxPostBodyMeta.all(issueId, inboxOpts.bodyTs) as Array<{
            seq: number; target_actor_id: string; sender_id: string; kind: string; created_at: number; embed_payload: string;
          }>;
          if (postRows.length > 0) {
            postBodySig = postRows.some((r) => r.embed_payload.length > 0)
              ? `${postRows.length}:${hashJsonTuples(postRows, (r) => [r.seq, r.target_actor_id, r.sender_id, r.kind, r.created_at, r.embed_payload])}`
              : postRows.map((r) => [r.seq, r.target_actor_id, r.sender_id, r.kind, r.created_at]);
          }
        }
        inboxDigest = ['n', aggTuple, latestTuple, postBodySig];
      } else {
        const pageRows = (
          inboxOpts.beforeSeq !== undefined
            ? this.stmtRevInboxPageBefore.all(issueId, inboxOpts.beforeSeq, inboxOpts.replyQueryLimit)
            : this.stmtRevInboxPage.all(issueId, inboxOpts.replyQueryLimit)
        ) as Array<{
          seq: number; target_actor_id: string; sender_id: string; kind: string; deliver_at: number;
          drained_at: number | null; claimed_at?: number | null; processing_failed?: number;
          console_seen_at: number | null; created_at: number; payload: string;
        }>;
        const pageDigest = pageRows.length > 0
          ? `${pageRows.length}:${hashJsonTuples(pageRows, (r) => [
              r.seq, r.target_actor_id, r.sender_id, r.kind, r.deliver_at, r.drained_at,
              r.claimed_at, Number(r.processing_failed ?? 0), r.console_seen_at, r.created_at, r.payload,
            ])}`
          : '0';
        inboxDigest = ['p', aggTuple, latestTuple, pageDigest];
      }
    }

    const reqRow = this.stmtRevOwnerRequests?.get(issueId) as
      | { cnt?: number; max_num?: number; open_cnt?: number; sum_res?: number; sum_len?: number; sum_del?: number; sum_dr?: number }
      | undefined;
    const reqSig = reqRow
      ? [
          Number(reqRow.cnt ?? 0), Number(reqRow.max_num ?? 0), Number(reqRow.open_cnt ?? 0),
          Number(reqRow.sum_res ?? 0), Number(reqRow.sum_len ?? 0), Number(reqRow.sum_del ?? 0), Number(reqRow.sum_dr ?? 0),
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
          notesDigest = `${c1}:${c2}:${noteRows.length}:${hashJsonTuples(noteRows, (n) => [n.id, n.actor_id, n.created_at, n.summary, n.meta])}`;
        }
      } else {
        const linked = this.issueNotesIndex.getNotesForIssue(issueId, 100);
        notesDigest = linked.length === 0
          ? 'f:0'
          : `f:${linked.length}:${hashJsonTuples(linked, (n) => [n.note, n.by, n.at, n.text])}`;
      }
    }

    const ownerStateRev = this.ctx.getOwnerIssueState(issueId);
    const delivRev = this.stmtRevDeliverableMaxAt?.get(issueId) as { max_at?: number; cnt?: number } | undefined;
    return JSON.stringify([
      rootId, rawRow.created_at, rawRow.updated_at,
      childRows.map((r) => [r.id, r.updated_at]), depRows.map((r) => [r.blocked_by_id, r.blocker_status ?? null]),
      metaBlocked, blockRows.map((r) => r.issue_id), [Number(syncRow?.cnt ?? 0), Number(syncRow?.max_seq ?? 0)],
      inboxDigest, reqSig, closeSig, unreadSig, actors, notesDigest, sessionRevision,
      ownerStateRev ? [ownerStateRev.lastReadSeq, ownerStateRev.lastReadAt, ownerStateRev.manualUnread ? 1 : 0, ownerStateRev.tabSeen, ownerStateRev.updatedAt] : null,
      this.ctx.getUnreadCutoverAt(), [Number(delivRev?.max_at ?? 0), Number(delivRev?.cnt ?? 0)],
    ]);
  }

  probeCachedDetail(idOrNum: string, opts?: IssueDetailOptions): ProbeDetailResult {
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
        const telemetryToken = this.telemetryToken(rawRow);
        if (cachedDetail.dv === dv && telemetryToken === cachedDetail.telemetryToken) {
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
          cachedDetail.telemetryToken = telemetryToken;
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

  getFreshnessToken(idOrNum: string, opts?: IssueDetailOptions): string {
    const probe = this.probeCachedDetail(idOrNum, opts);
    if (probe.kind === 'hit') {
      return this.formatHttpFreshnessToken(probe.entry, probe.norm.repliesMode);
    }
    return `miss:${++this.missTokenSeq}`;
  }

  getCachedToken(issueId: string, opts?: IssueDetailOptions): string {
    const norm = normalizeDetailOpts(opts);
    const entry = this.detailCache.get(buildDetailCacheKey(issueId, norm));
    if (!entry) return `miss:${++this.missTokenSeq}`;
    return this.formatHttpFreshnessToken(entry, norm.repliesMode);
  }
}
