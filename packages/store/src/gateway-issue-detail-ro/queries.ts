import { queryActorPostCompactMetricsLight, resolveEffectiveActorContextMetrics } from '../actor-watermark.ts';
import { performance } from 'node:perf_hooks';
import type { StatementSync } from 'node:sqlite';
import { ownerInboxSqlPredicate } from '../../../platform/src/index.ts';
import { prepareInboxQuery, withPinnedDbSchema } from '../db.ts';
import type { DeliverablePathNormOptions, WorkFileResolveOptions } from '../deliverable-links.ts';
import {
  buildIssueHistory,
  isIssueReadyToRun,
  queryIssueRowByIdOrNum,
  type RoIssueListFilter,
} from '../gateway-issues-ro.ts';
import { IssueNotesIndex } from '../issue-notes-index.ts';
import { CLOSED_ISSUE_SQL, isClosedIssueStatus } from '../issue-status.ts';
import {
  buildOwnerIssueStateProjection,
  buildOwnerVisibleIssueRepliesWhere,
  loadIssueCloseEvents,
  queryIssueOwnerRequests,
  queryNextScheduledOwnerInboxDeliverAt,
  resolveCanonicalIssueResult,
} from '../owner-rail-ro.ts';
import { inboxReceiptSelect } from '../receipts-ro.ts';
import {
  mapRawIssueRow,
  mapRawSyncAction,
  mergeBlockedBy,
  type RawSyncActionRow,
} from '../record-helpers.ts';
import { FEED_INBOX_CONTENT_WHERE, type ReadOnlyStoreContext } from '../watermarks.ts';
import { listIssuesByIdsWithSnapshot, listIssuesPage } from './list-and-batch.ts';
import {
  buildIssueArtifactTabs,
  buildIssueFiles,
  createFileInspectCollector,
  loadAndMergeIssueReplies,
  resolveIssueReceiptsAndActors,
} from './replies-and-artifacts.ts';
import { IssueDetailRevisionCache } from './revision-cache.ts';
import {
  extractPendingReplyTurnIds,
  normalizeDetailOpts,
  type IssueDeliverableFileInspectSession,
  type IssueDeliverableFileInspector,
  type IssueDetailOptions,
  type RoIssueBatchFilter,
  type WireIssue,
  type WireIssueDetail,
  type WireIssueEvent,
  type WireIssueListResult,
} from './types.ts';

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
  private openIssueIdsCache: { dv: number; ids: Set<string> } | null = null;
  private readonly issueNotesIndex: IssueNotesIndex;
  private readonly revisionCache: IssueDetailRevisionCache;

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
    this.issueNotesIndex = new IssueNotesIndex(ctx);
    this.revisionCache = new IssueDetailRevisionCache({
      ctx,
      fileInspector,
      seenCol,
      stmtIssueById: this.stmtIssueById,
      stmtIssueByNum: this.stmtIssueByNum,
      stmtIssueBlocks: this.stmtIssueBlocks,
      issueNotesIndex: this.issueNotesIndex,
    });
  }

  private getOpenIssueIds(): ReadonlySet<string> {
    const dv = this.ctx.getDataVersion();
    if (this.openIssueIdsCache && this.openIssueIdsCache.dv === dv) return this.openIssueIdsCache.ids;
    const ids = new Set((this.stmtOpenIssueIds.all() as Array<{ id: string }>).map((r) => r.id));
    this.openIssueIdsCache = { dv, ids };
    return ids;
  }

  listIssues(filter: RoIssueListFilter = {}): WireIssueListResult {
    return listIssuesPage(this.ctx, () => this.getOpenIssueIds(), filter);
  }

  listIssuesByIds(filter: RoIssueBatchFilter): WireIssueListResult {
    return listIssuesByIdsWithSnapshot(this.ctx, () => this.getOpenIssueIds(), filter);
  }

  createFileInspectSession(opts: WorkFileResolveOptions): IssueDeliverableFileInspectSession | undefined {
    if (!opts.roots || opts.roots.length === 0) return undefined;
    return this.fileInspector?.createSession?.(opts);
  }

  getIssueById(idOrNum: string): WireIssue | null {
    const row = queryIssueRowByIdOrNum(this.stmtIssueById, this.stmtIssueByNum, idOrNum);
    return row ? (mapRawIssueRow(row) as WireIssue) : null;
  }

  getIssueDetailFreshnessToken(idOrNum: string, opts?: IssueDetailOptions): string {
    return this.revisionCache.getFreshnessToken(idOrNum, opts);
  }

  getCachedIssueDetailToken(issueId: string, opts?: IssueDetailOptions): string {
    return this.revisionCache.getCachedToken(issueId, opts);
  }

  private sessionData(id: string, lead?: string | null) {
    const db = this.ctx.db;
    const sessions = db.prepare(`SELECT a.id, a.model, b.role FROM actor_issue_sessions b JOIN actors a ON a.id=b.actor_id
      WHERE b.issue_id=? AND b.role IN ('lead','candidate') AND a.kind='worker'
        AND a.status IN ('idle','running','waiting') AND a.model IS b.bound_model AND a.work_dir IS b.bound_work_dir`).all(id);
    const sessionEvents = db.prepare(`SELECT epoch, at, kind, model FROM issue_session_events
      WHERE issue_id=? AND kind IN ('promotion','handoff','fallback') ORDER BY epoch`).all(id);
    if (!sessions.length && !sessionEvents.length) return {};
    const issueSessions = sessions.map(row => {
      let usedPct: number | undefined;
      if (lead && row.id === lead) {
        const metrics = resolveEffectiveActorContextMetrics(db, lead, queryActorPostCompactMetricsLight(db, lead));
        if (metrics.contextUtilizationPct != null) usedPct = Math.round(metrics.contextUtilizationPct);
      }
      return { ...row, usedPct };
    });
    return { sessionEvents, issueSessions };
  }

  getIssueDetail(idOrNum: string, opts?: IssueDetailOptions): WireIssueDetail | null {
    return withPinnedDbSchema(this.ctx.db, () => this.getIssueDetailInner(idOrNum, opts));
  }

  private getIssueDetailInner(idOrNum: string, opts?: IssueDetailOptions): WireIssueDetail | null {
    const timings = opts?.timings;
    const requestNorm = normalizeDetailOpts(opts);
    const requestInspector = this.revisionCache.resolveFileInspector(requestNorm.fileResolveOpts, opts?.inspectSession);
    const probeOpts =
      requestInspector && !opts?.inspectSession
        ? { ...opts, inspectSession: requestInspector }
        : opts;
    const probe = this.revisionCache.probeCachedDetail(idOrNum, probeOpts);
    if (probe.kind === 'missing') return null;
    if (probe.kind === 'hit') {
      if (timings) timings.cacheHit = 1;
      return structuredClone(probe.entry.detail);
    }
    const { rawRow, dv, nowMs, detailCacheKey, norm } = probe;
    const { repliesMode, beforeSeq, skipReplies, replyQueryLimit, fileResolveOpts } = norm;
    const activeInspector = requestInspector ?? this.revisionCache.resolveFileInspector(fileResolveOpts, opts?.inspectSession);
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
    if (timings) timings.historyMs = Number((performance.now() - t0).toFixed(2));

    const {
      rawReplies,
      replies,
      repliesTotal,
      hasMoreReplies,
      repliesTruncated,
      replyMeta,
      ownerReplies,
      bodyUpdatedAt,
      bodyTs,
      unsyncedReplyCandidates,
    } = loadAndMergeIssueReplies(
      this.ctx,
      {
        stmtIssueReplies: this.stmtIssueReplies,
        stmtIssueRepliesBefore: this.stmtIssueRepliesBefore,
        stmtIssueReplyCounts: this.stmtIssueReplyCounts,
        stmtIssueReplyMeta: this.stmtIssueReplyMeta,
      },
      issue,
      meta,
      rootId,
      nowMs,
      norm,
      timings,
    );

    const state: 'open' | 'closed' = isClosedIssueStatus(issue.status) ? 'closed' : 'open';
    const column = issue.column ?? (state === 'closed' ? 'done' : 'queued');
    const metaNote = typeof meta.note === 'string' && meta.note.trim() ? meta.note.trim() : `body:${issue.id}`;
    const normOpts: DeliverablePathNormOptions = { aliases: opts?.workPathAliases };

    const collector = createFileInspectCollector(fileResolveOpts, activeInspector);
    const { metaFiles, files } = buildIssueFiles(issue, meta, normOpts, collector, timings);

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

    const { artifactTabs, unsyncedReplyArtifacts } = buildIssueArtifactTabs(
      this.ctx,
      issue,
      meta,
      metaFiles,
      result,
      unsyncedReplyCandidates,
      normOpts,
      collector,
    );

    const { latestReceipt, unreadReceiptActorIds, readReceiptActorIds } = resolveIssueReceiptsAndActors(
      this.ctx,
      issue.id,
      state,
      meta,
      rawReplies,
      rootId,
    );

    const unreadInfo = this.ctx.queryUnreadInfoByIssue([issue.id]);
    const ownerProj = buildOwnerIssueStateProjection(
      issue,
      this.ctx.getOwnerIssueState(issue.id),
      unreadInfo.latestUnreadSeqs.get(issue.id),
      openRequests.length,
      unreadInfo.unseenDelayedIssues.has(issue.id),
    );
    // When a canonical close event exists with an empty summary, strip obsolete `meta.result`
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
    const sessionData = issue.lead_epoch === undefined || !this.ctx.aliasedIssueSelectCols.includes('lead_actor_id')
      ? {} : this.sessionData(issue.id, issue.lead_actor_id);
    const detail = {
      ...issueWithOwner, ...sessionData,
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
    const filesStatFp = this.revisionCache.computeFilesStatFingerprint(
      collector.fileInspectTargets,
      fileResolveOpts,
      activeInspector,
    );
    const revKey = this.revisionCache.computeIssueRevisionKey(
      rawRow,
      usesLinkedNotes,
      metaOnlyBlockedBy,
      unreadReceiptActorIds,
      readReceiptActorIds,
      { skipReplies, bodyTs, replyQueryLimit, beforeSeq },
    );
    const replyTurnIds = repliesMode === 'full' ? extractPendingReplyTurnIds(replies) : [];
    this.revisionCache.storeDetail(detailCacheKey, {
      dv,
      nextScheduledDeliverAt,
      revKey,
      filesStatFp,
      rawRow,
      usesLinkedNotes,
      metaOnlyBlockedBy,
      unreadReceiptActorIds,
      readReceiptActorIds,
      fileInspectTargets: collector.fileInspectTargets,
      bodyTs,
      replyTurnIds,
      detail,
    });
    return structuredClone(detail);
  }
}
