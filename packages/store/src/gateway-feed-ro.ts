import fs from 'node:fs';
import path from 'node:path';
import type { StatementSync } from 'node:sqlite';
import { getTraceBlobPath, resolveMetaSteps, SHA256_HEX_RE } from './cas-ro.ts';
import { getTableIndexes, hasTable, prepareInboxQuery, SQL_TRIM_CHARS, sqlPlaceholders } from './db.ts';
import {
  mapHistoricalFeedRow,
  mapInboxFeedRow,
  mapInboxReplyRow,
  type RawHistFeedRow,
  type RawInboxFeedRow,
  type RawInboxReplyRow,
  type RoFeedItem,
  type RoReplyItem,
} from './feed-mappers.ts';
import { compactReportSteps } from './report-steps.ts';
import { queryNextScheduledOwnerInboxDeliverAt } from './owner-rail-ro.ts';
import { fetchActorReceiptMap, inboxReceiptSelect } from './receipts-ro.ts';
import { safeParseJsonOrEmpty, type DecodedIssueRecord } from './record-helpers.ts';
import {
  buildShadowedDelayedInboxSql,
  decodeFeedCursor,
  deliveredInboxNowSqlPredicate,
  encodeFeedInboxCursor,
  FEED_HIST_WHERE,
  FEED_INBOX_AT_WHERE,
  FEED_INBOX_SELECT,
  FEED_INBOX_WHERE,
  HIST_FEED_ROWS_SQL,
  INBOX_SEQ_BASE,
  prepareHistFeedQuery,
  type MessagesMetaWatermarkParts,
  type ReadOnlyStoreContext,
} from './watermarks.ts';

export const MAX_CACHED_CAS_STEPS = 256;
export type FeedScope = 'main';
interface FeedProjection { scope?: FeedScope; includeSteps?: boolean | 'summary' }

export interface RoFeedDelta<TFile = unknown> {
  at: number;
  feed: RoFeedItem<TFile>[];
  issues: DecodedIssueRecord[];
  quotes: Record<string, unknown>;
  more?: true;
}

export interface RoFeedHistoryPage<TFile = unknown> {
  feed: RoFeedItem<TFile>[];
  quotes: Record<string, unknown>;
  more?: true;
}
const MAIN_FEED_INBOX_WHERE = `(ref_id IS NULL AND (NOT json_valid(payload) OR NULLIF(TRIM(CAST(json_extract(payload, '$.about') AS TEXT)), '') IS NULL))`;
const MAIN_FEED_HIST_WHERE = `(NOT json_valid(meta) OR json_type(meta, '$.about') IS NOT 'text' OR TRIM(json_extract(meta, '$.about'), ${SQL_TRIM_CHARS}) = '')`;

function historicalFeedSql(
  direction: 'before' | 'after',
  includeSteps = true,
  scope?: FeedScope,
): string {
  // Legacy reports can also carry steps directly in the visible message.
  const meta = includeSteps ? 'meta' : "CASE WHEN kind = 'message' THEN json_remove(meta, '$.steps') ELSE meta END AS meta";
  const scopeWhere = scope === 'main' ? ` AND ${MAIN_FEED_HIST_WHERE}` : '';
  return `SELECT rowid, id, actor_id, kind, summary, cost_cents, created_at, ${meta}
       ${HIST_FEED_ROWS_SQL}${scopeWhere} AND rowid ${direction === 'before' ? '<' : '>'} ?
       ORDER BY rowid ${direction === 'before' ? 'DESC' : 'ASC'}
       LIMIT ?`;
}
export const HIST_FEED_BEFORE_SQL = historicalFeedSql('before');
export const HIST_FEED_AFTER_SQL = historicalFeedSql('after');
export const HIST_FEED_MAIN_BEFORE_SQL = historicalFeedSql('before', true, 'main');
export const HIST_FEED_MAIN_AFTER_SQL = historicalFeedSql('after', true, 'main');
// Keep the partial turn index and the original commit order, even on equal timestamps.
export function turnStepsSql(count: number): string {
  return `SELECT turn_id, actor_id, kind, id, created_at, meta FROM messages_meta
          WHERE turn_id IS NOT NULL AND turn_id IN (${sqlPlaceholders(count)})
            AND +kind IN ('assistant', 'delegate', 'tool') ORDER BY turn_id, rowid`;
}

interface CachedCasStepsEntry {
  readonly blobPath: string;
  readonly steps: readonly unknown[];
}

type TurnStepTarget = RoFeedItem | Record<string, unknown>;
interface TurnReportEntry {
  target: TurnStepTarget;
  surface: string;
}
interface TurnHistory {
  reports: Map<string, TurnReportEntry>;
  firstAt: number;
  lastAt: number;
  running?: boolean;
  steps?: readonly unknown[];
  detailsReclaimed?: boolean;
  tools: unknown[];
  durationMs?: number;
}

function reportSurfaceKey(item: { about?: unknown; ref_id?: unknown }): string {
  const refId = typeof item.ref_id === 'string' ? item.ref_id.trim() : '';
  if (refId) return `issue:${refId}`;
  const about = typeof item.about === 'string' ? item.about.trim() : '';
  if (about) return `issue:${about}`;
  return 'main';
}

function stepTime(step: unknown): number | undefined {
  if (!step || typeof step !== 'object') return;
  const item = step as Record<string, unknown>;
  const ts = item.ts ?? item.at ?? item.timestamp;
  return typeof ts === 'number' && Number.isFinite(ts) ? ts : undefined;
}

function partitionTurn(turn: TurnHistory, summary: boolean): void {
  const steps = turn.steps ?? turn.tools;
  if (!steps.length && turn.durationMs === undefined) {
    if (turn.detailsReclaimed) {
      for (const entry of turn.reports.values()) {
        (entry.target as Record<string, unknown>).detailsReclaimed = true;
      }
    }
    return;
  }
  const bySurface = new Map<string, TurnStepTarget[]>();
  let maxReportAt = -Infinity;
  for (const entry of turn.reports.values()) {
    const at = Number(entry.target.at);
    if (Number.isFinite(at) && at > maxReportAt) maxReportAt = at;
    let bucket = bySurface.get(entry.surface);
    if (!bucket) bySurface.set(entry.surface, (bucket = []));
    bucket.push(entry.target);
  }
  const end = turn.lastAt;
  const start = turn.durationMs === undefined ? turn.firstAt : end - turn.durationMs;
  for (const reports of bySurface.values()) {
    reports.sort((a, b) =>
      Number(a.at) - Number(b.at) || (Number(a.seq) % INBOX_SEQ_BASE) - (Number(b.seq) % INBOX_SEQ_BASE));
    let previous = -Infinity;
    for (const report of reports) {
      if (turn.detailsReclaimed) {
        (report as Record<string, unknown>).detailsReclaimed = true;
      }
      const surfaceLast = report === reports.at(-1);
      const at = Number(report.at);
      // Partition independently per surface (main chat vs per-issue thread) so
      // cross-surface deliveries never starve each other of pre-delivery steps,
      // while sequential reports on the same surface stay cleanly non-duplicated.
      const includeTail = !turn.running && surfaceLast && !(maxReportAt > at);
      // Keep commit order. Untimed legacy steps belong only to the surface's final report.
      let slice = steps.filter(step => {
        const ts = stepTime(step);
        return ts === undefined ? (!turn.running && surfaceLast) : ts > previous && (includeTail || ts <= at);
      });
      // API tool rows carry boundary-commit timestamps rather than mid-turn execution
      // timestamps; preserve post-previous tools on an earlier surface's final report.
      if (!slice.length && !turn.steps && !turn.running && surfaceLast) {
        slice = steps.filter(step => {
          const ts = stepTime(step);
          return ts === undefined || ts > previous;
        });
      }
      if (!report.steps && slice.length && report.ref) report.steps = summary ? slice : structuredClone(slice);
      if (report.durationMs === undefined && (reports.length > 1 || turn.running || turn.durationMs !== undefined)) {
        report.durationMs = Math.max(0, (includeTail ? end : at) - Math.max(start, previous));
      }
      previous = at;
    }
  }
}

export class FeedReadOnlyQueries<TFile = unknown> {
  private readonly ctx: ReadOnlyStoreContext;
  private readonly extractFiles?: (text: string) => TFile[];

  // Recent pages are mapped and enriched before the caller asks for their cursor.
  private readonly recentFeedTimes = new WeakMap<readonly RoFeedItem<TFile>[], number>();
  private readonly stmtFeedRecent: StatementSync;
  private readonly stmtFeedRecentMain: StatementSync;
  private readonly stmtFeedAfter: StatementSync;
  private readonly stmtFeedAfterMain: StatementSync;
  private readonly stmtFeedBefore: StatementSync;
  private readonly stmtFeedBeforeMain: StatementSync;
  private readonly stmtShadowedDelayedInbox: StatementSync;
  private readonly stmtHistFeedBefore: StatementSync;
  private readonly stmtHistFeedAfter: StatementSync;
  private readonly stmtHistBeforeNoSteps: StatementSync;
  private readonly stmtHistAfterNoSteps: StatementSync;
  private readonly stmtHistFeedBeforeMain: StatementSync;
  private readonly stmtHistFeedAfterMain: StatementSync;
  private readonly stmtHistBeforeMainNoSteps: StatementSync;
  private readonly stmtHistAfterMainNoSteps: StatementSync;
  private readonly stmtInboxRowBySeq: StatementSync;

  private readonly casStepsCache = new Map<string, CachedCasStepsEntry>();

  private recentFeedCacheDv = -1;
  private recentFeedCacheExpiresAt: number | null = null;
  private readonly recentFeedCache = new Map<string, { at: number; feed: RoFeedItem<TFile>[] }>();

  constructor(ctx: ReadOnlyStoreContext, extractFiles?: (text: string) => TFile[]) {
    this.ctx = ctx;
    this.extractFiles = extractFiles;

    const receiptSelect = inboxReceiptSelect(ctx.db);
    const inboxIndexes = getTableIndexes(ctx.db, 'inbox');
    const feedSource = ctx.hasInboxFeedIndex ? 'inbox INDEXED BY idx_inbox_feed' : 'inbox';
    const mainFeedSource = inboxIndexes.has('idx_inbox_feed_main')
      ? 'inbox INDEXED BY idx_inbox_feed_main'
      : feedSource;
    this.stmtFeedRecent = prepareInboxQuery(ctx.db,
      `SELECT ${FEED_INBOX_SELECT}, ${receiptSelect} FROM ${feedSource} WHERE ${FEED_INBOX_AT_WHERE} ORDER BY seq DESC LIMIT ?`,
    );
    this.stmtFeedRecentMain = prepareInboxQuery(ctx.db,
      `SELECT ${FEED_INBOX_SELECT}, ${receiptSelect} FROM ${mainFeedSource} WHERE ${MAIN_FEED_INBOX_WHERE} AND ${FEED_INBOX_AT_WHERE} ORDER BY seq DESC LIMIT ?`,
    );
    this.stmtFeedAfter = prepareInboxQuery(ctx.db,
      `SELECT ${FEED_INBOX_SELECT}, ${receiptSelect} FROM ${feedSource} WHERE seq > ? AND ${FEED_INBOX_AT_WHERE} ORDER BY seq ASC LIMIT ?`,
    );
    this.stmtFeedAfterMain = prepareInboxQuery(ctx.db,
      `SELECT ${FEED_INBOX_SELECT}, ${receiptSelect} FROM ${mainFeedSource} WHERE seq > ? AND ${MAIN_FEED_INBOX_WHERE} AND ${FEED_INBOX_AT_WHERE} ORDER BY seq ASC LIMIT ?`,
    );
    this.stmtFeedBefore = prepareInboxQuery(ctx.db,
      `SELECT ${FEED_INBOX_SELECT}, ${receiptSelect} FROM ${feedSource} WHERE seq < ? AND ${FEED_INBOX_WHERE} ORDER BY seq DESC LIMIT ?`,
    );
    this.stmtFeedBeforeMain = prepareInboxQuery(ctx.db,
      `SELECT ${FEED_INBOX_SELECT}, ${receiptSelect} FROM ${mainFeedSource} WHERE seq < ? AND ${MAIN_FEED_INBOX_WHERE} AND ${FEED_INBOX_WHERE} ORDER BY seq DESC LIMIT ?`,
    );
    this.stmtShadowedDelayedInbox = ctx.db.prepare(
      buildShadowedDelayedInboxSql({
        lockScheduledIndex: ctx.hasInboxScheduledIndex,
        lockDrainedIndex: ctx.hasInboxDrainedAtIndex,
      }),
    );
    this.stmtHistFeedBefore = prepareHistFeedQuery(ctx.db, HIST_FEED_BEFORE_SQL);
    this.stmtHistFeedAfter = prepareHistFeedQuery(ctx.db, HIST_FEED_AFTER_SQL);
    this.stmtHistBeforeNoSteps = prepareHistFeedQuery(ctx.db, historicalFeedSql('before', false));
    this.stmtHistAfterNoSteps = prepareHistFeedQuery(ctx.db, historicalFeedSql('after', false));
    this.stmtHistFeedBeforeMain = prepareHistFeedQuery(ctx.db, HIST_FEED_MAIN_BEFORE_SQL);
    this.stmtHistFeedAfterMain = prepareHistFeedQuery(ctx.db, HIST_FEED_MAIN_AFTER_SQL);
    this.stmtHistBeforeMainNoSteps = prepareHistFeedQuery(ctx.db, historicalFeedSql('before', false, 'main'));
    this.stmtHistAfterMainNoSteps = prepareHistFeedQuery(ctx.db, historicalFeedSql('after', false, 'main'));
    this.stmtInboxRowBySeq = ctx.db.prepare(
      `SELECT seq, target_actor_id, sender_id, kind, ref_id, payload, read_urgency, drained_at, created_at, ${receiptSelect}
       FROM inbox
       WHERE seq = ?
         AND ${deliveredInboxNowSqlPredicate('')}`,
    );
  }

  // Read exactly the requested projection from the sparse index. A cache keyed
  // only by messages_meta cannot track inbox deduplication or actor changes.
  private readHistory(
    direction: 'before' | 'after',
    cursor: number,
    count: number,
    rootId: string,
    opts?: FeedProjection,
  ): RoFeedItem<TFile>[] {
    const mainOnly = opts?.scope === 'main';
    const noSteps = opts?.includeSteps === false;
    const stmt = direction === 'before'
      ? (mainOnly
          ? (noSteps ? this.stmtHistBeforeMainNoSteps : this.stmtHistFeedBeforeMain)
          : (noSteps ? this.stmtHistBeforeNoSteps : this.stmtHistFeedBefore))
      : (mainOnly
          ? (noSteps ? this.stmtHistAfterMainNoSteps : this.stmtHistFeedAfterMain)
          : (noSteps ? this.stmtHistAfterNoSteps : this.stmtHistFeedAfter));
    const items: RoFeedItem<TFile>[] = [];
    let batchSize = Math.min(count, 2500);
    while (items.length < count) {
      const rows = stmt.all(cursor, batchSize) as unknown as RawHistFeedRow[];
      for (const row of rows) {
        const item = mapHistoricalFeedRow(row, rootId, this.extractFiles);
        if (!item || (opts?.scope === 'main' && item.about)) continue;
        items.push(item);
        if (items.length === count) return items;
      }
      if (rows.length < batchSize) break;
      // Advance by the last raw candidate even across unbounded runs of
      // JS-filtered noise or off-scope items.
      cursor = Number(rows[rows.length - 1]!.rowid);
      batchSize = Math.min(2500, Math.max(64, batchSize * 4));
    }
    return items;
  }

  readUnifiedRecentFeed(
    limit: number,
    rootId: string,
    // Keep the argument position for callers passing a projection.
    _precomputedMsgWm?: MessagesMetaWatermarkParts,
    opts?: FeedProjection,
  ): RoFeedItem<TFile>[] {
    const now = Date.now();
    const mainOnly = opts?.scope === 'main';
    const inboxRows = (mainOnly ? this.stmtFeedRecentMain : this.stmtFeedRecent).all(now, limit) as unknown as RawInboxFeedRow[];
    const inboxItems = inboxRows.reverse().map((row) => mapInboxFeedRow(row, rootId, this.extractFiles));
    const need = limit - inboxItems.length;
    const feed = need > 0
      ? this.readHistory('before', INBOX_SEQ_BASE, need, rootId, opts).reverse().concat(inboxItems)
      : inboxItems;
    this.recentFeedTimes.set(feed, now);
    return feed;
  }

  resolveFeedCursorAt(feed: readonly RoFeedItem<TFile>[]): number {
    if (feed.length === 0) return 0;
    const lastSeq = feed[feed.length - 1]!.seq;
    if (lastSeq > INBOX_SEQ_BASE) {
      return this.ctx.resolveInboxFeedCursor(lastSeq - INBOX_SEQ_BASE, undefined, this.recentFeedTimes.get(feed));
    }
    return lastSeq;
  }

  readFeedBefore(
    before: number,
    limit: number,
    rootId: string,
    opts?: FeedProjection,
  ): { feed: RoFeedItem<TFile>[]; more: boolean } {
    const collectedDesc: RoFeedItem<TFile>[] = [];
    let more = false;
    const mainOnly = opts?.scope === 'main';
    const decodedBefore = decodeFeedCursor(before);

    if (decodedBefore.kind === 'inbox' && decodedBefore.inboxSeq > 0) {
      const rows = (mainOnly ? this.stmtFeedBeforeMain : this.stmtFeedBefore).all(
        decodedBefore.inboxSeq,
        limit + 1,
      ) as unknown as RawInboxFeedRow[];
      more = rows.length > limit;
      if (more) rows.pop();
      for (const row of rows) collectedDesc.push(mapInboxFeedRow(row, rootId, this.extractFiles));
    }

    if (!more) {
      const cursor = decodedBefore.kind === 'inbox' ? INBOX_SEQ_BASE : decodedBefore.rowid;
      const history = this.readHistory('before', cursor, limit + 1 - collectedDesc.length, rootId, opts);
      if (history.length + collectedDesc.length > limit) {
        more = true;
        history.pop();
      }
      for (const item of history) collectedDesc.push(item);
    }

    const feed = collectedDesc.reverse();
    this.attachTurnStepsAndReceipts(feed, opts?.includeSteps);
    return { feed, more };
  }

  readFeedAfter(
    after: number,
    limit: number,
    rootId: string,
    opts?: FeedProjection,
  ): { feed: RoFeedItem<TFile>[]; more: boolean; at: number } {
    // A reply becoming due during mapping belongs to the next read, including in the delayed rank.
    const now = Date.now();
    const mainOnly = opts?.scope === 'main';
    const feedAfterStmt = mainOnly ? this.stmtFeedAfterMain : this.stmtFeedAfter;
    const decoded = decodeFeedCursor(after);
    const feed = decoded.kind === 'hist'
      ? this.readHistory('after', decoded.rowid, limit + 1, rootId, opts)
      : [];
    let more = false;
    let at = after;

    if (decoded.kind === 'hist') {
      more = feed.length > limit;
      if (more) feed.pop();

      if (feed.length > 0) {
        at = feed[feed.length - 1]!.seq;
      }

      if (!more && feed.length < limit) {
        const remaining = limit - feed.length;
        const rows = feedAfterStmt.all(0, now, remaining + 1) as unknown as RawInboxFeedRow[];
        const taken = rows.length > remaining ? rows.slice(0, remaining) : rows;
        if (rows.length > remaining) more = true;
        for (const row of taken) feed.push(mapInboxFeedRow(row, rootId, this.extractFiles));
        if (taken.length > 0) {
          const lastRawSeq = Number(taken[taken.length - 1]!.seq);
          at = this.ctx.resolveInboxFeedCursor(lastRawSeq, undefined, now);
        }
      } else if (!more && feed.length === limit) {
        const probe = feedAfterStmt.all(0, now, 1) as unknown as RawInboxFeedRow[];
        if (probe.length > 0) more = true;
      }
    } else {
      const oldMaxSeq = decoded.inboxSeq;
      const oldRank = decoded.delayedRank;
      let consumedDelayed = 0;

      if (oldMaxSeq > 0) {
        const baseAt = this.ctx.getInboxCursorBaseAt(oldMaxSeq);
        const delayedRows =
          baseAt < now
            ? (this.stmtShadowedDelayedInbox.all(
                oldMaxSeq,
                baseAt,
                now,
                limit + 1,
                oldRank,
              ) as unknown as RawInboxFeedRow[])
            : [];
        if (delayedRows.length > limit) {
          more = true;
          for (const row of delayedRows.slice(0, limit)) {
            const mapped = mapInboxFeedRow(row, rootId, this.extractFiles);
            if (!mainOnly || !mapped.about) feed.push(mapped);
          }
          consumedDelayed = limit;
        } else {
          for (const row of delayedRows) {
            const mapped = mapInboxFeedRow(row, rootId, this.extractFiles);
            if (!mainOnly || !mapped.about) feed.push(mapped);
          }
          consumedDelayed = delayedRows.length;
        }
      }

      if (!more && feed.length < limit) {
        const remaining = limit - feed.length;
        const rows = feedAfterStmt.all(oldMaxSeq, now, remaining + 1) as unknown as RawInboxFeedRow[];
        const taken = rows.length > remaining ? rows.slice(0, remaining) : rows;
        if (rows.length > remaining) more = true;
        for (const row of taken) feed.push(mapInboxFeedRow(row, rootId, this.extractFiles));
        if (taken.length > 0) {
          const newMaxSeq = Number(taken[taken.length - 1]!.seq);
          at = this.ctx.resolveInboxFeedCursor(newMaxSeq, undefined, now);
        } else if (consumedDelayed > 0) {
          at = encodeFeedInboxCursor(oldMaxSeq, oldRank + consumedDelayed);
        }
      } else {
        if (!more) {
          const probe = feedAfterStmt.all(oldMaxSeq, now, 1) as unknown as RawInboxFeedRow[];
          if (probe.length > 0) more = true;
        }
        if (consumedDelayed > 0) {
          at = encodeFeedInboxCursor(oldMaxSeq, oldRank + consumedDelayed);
        }
      }
    }

    this.attachTurnStepsAndReceipts(feed, opts?.includeSteps);
    return { feed, more, at };
  }

  getFeed(
    opts: { after?: number; before?: number; limit?: number; includeIssues?: boolean; includeSteps?: boolean | 'summary'; scope?: FeedScope } = {},
  ): RoFeedDelta<TFile> | RoFeedHistoryPage<TFile> {
    const rootId = this.ctx.getRootActorId();
    if (opts.before !== undefined && Number.isFinite(opts.before)) {
      const limit = Math.max(1, Math.min(opts.limit ?? 200, 500));
      const { feed, more } = this.readFeedBefore(Math.floor(opts.before), limit, rootId, opts);
      return {
        feed,
        quotes: {},
        ...(more ? { more: true as const } : {}),
      };
    }

    if (opts.after !== undefined && Number.isFinite(opts.after)) {
      const limit = Math.max(1, Math.min(opts.limit ?? 200, 500));
      const after = Math.max(0, Math.floor(opts.after));
      const { feed, more, at } = this.readFeedAfter(after, limit, rootId, opts);
      return {
        at,
        feed,
        issues: [],
        quotes: {},
        ...(more ? { more: true as const } : {}),
      };
    }

    const limit = Math.max(1, Math.min(opts.limit ?? 100, 400));
    const dv = this.ctx.getDataVersion();
    const nowMs = Date.now();
    const expiredBySchedule =
      this.recentFeedCacheExpiresAt !== null && nowMs >= this.recentFeedCacheExpiresAt;
    if (this.ctx.dbPath === ':memory:' || dv !== this.recentFeedCacheDv || expiredBySchedule) {
      this.recentFeedCache.clear();
      this.recentFeedCacheDv = dv;
      this.recentFeedCacheExpiresAt = queryNextScheduledOwnerInboxDeliverAt(
        this.ctx.db,
        Math.max(0, nowMs - 5),
      );
    }
    const recentCacheKey = `${limit}:${opts.scope ?? ''}:${opts.includeSteps ?? true}`;
    let cached = this.recentFeedCache.get(recentCacheKey);
    if (!cached) {
      const feed = this.readUnifiedRecentFeed(limit, rootId, undefined, opts);
      this.attachTurnStepsAndReceipts(feed, opts.includeSteps);
      cached = { at: this.resolveFeedCursorAt(feed), feed };
      if (this.recentFeedCache.size >= 8) this.recentFeedCache.clear();
      this.recentFeedCache.set(recentCacheKey, cached);
    }
    return { at: cached.at, feed: cached.feed, issues: [], quotes: {} };
  }

  private resolveCachedMetaSteps(meta: Record<string, unknown>): readonly unknown[] | undefined {
    if (Array.isArray(meta.steps) && meta.steps.length > 0) {
      return meta.steps;
    }
    const sha = typeof meta.stepsCasSha256 === 'string' ? meta.stepsCasSha256.trim() : '';
    const tracesDir = this.ctx.tracesDir;
    if (!sha || !tracesDir || !SHA256_HEX_RE.test(sha)) return undefined;

    const resolvedTracesDir = path.resolve(tracesDir);
    const casKey = `${resolvedTracesDir}:${sha}`;
    const cached = this.casStepsCache.get(casKey);
    if (cached !== undefined) {
      if (fs.existsSync(cached.blobPath)) {
        this.casStepsCache.delete(casKey);
        this.casStepsCache.set(casKey, cached);
        return cached.steps;
      }
      this.casStepsCache.delete(casKey);
      return undefined;
    }

    const resolved = resolveMetaSteps(meta, resolvedTracesDir);
    if (!resolved || resolved.length === 0) return undefined;
    while (this.casStepsCache.size >= MAX_CACHED_CAS_STEPS) {
      const oldestKey = this.casStepsCache.keys().next().value;
      if (oldestKey === undefined) break;
      this.casStepsCache.delete(oldestKey);
    }
    const entry: CachedCasStepsEntry = {
      blobPath: getTraceBlobPath(resolvedTracesDir, sha),
      steps: resolved,
    };
    this.casStepsCache.set(casKey, entry);
    return entry.steps;
  }

  attachTurnStepsAndReceipts(feed: RoFeedItem<TFile>[], includeSteps: boolean | 'summary' = true): void {
    const targetIds = new Set<string>();
    for (const item of feed) {
      if (item.kind === 'user' && item.to && item.receipt) targetIds.add(item.to);
    }
    if (targetIds.size > 0) {
      try {
        const actorMap = fetchActorReceiptMap(this.ctx.db, targetIds);
        for (const item of feed) {
          if (item.kind !== 'user' || !item.to || !item.receipt) continue;
          const actor = actorMap.get(item.to);
          if (!actor) continue;
          const r = item.receipt;
          const deliveredAt = Number(r.deliveredAt ?? item.at ?? 0);
          const actorUpdatedAt = Number(actor.updated_at ?? 0);
          const wokenAt = r.readAt
            ? r.wokenAt
            : actor.status === 'running' && actorUpdatedAt >= deliveredAt
              ? actorUpdatedAt
              : r.wokenAt;
          item.receipt = { ...r, readerId: item.to, readerName: actor.name || item.to, ...(wokenAt ? { wokenAt } : {}) };
        }
      } catch {
        // Optional enrichment
      }
    }
    if (includeSteps) this.attachTurnSteps(feed, includeSteps === 'summary');
  }

  /** Shared by feed and paged issue replies. Never infer a turn from timestamps. */
  attachTurnSteps(items: readonly TurnStepTarget[], summary = false): void {
    this.joinTurnSteps(items, summary);
    if (summary) for (const item of items) {
      if (item.kind === 'report' && typeof item.ref === 'string') compactReportSteps(item, item.ref);
    }
  }

  private joinTurnSteps(items: readonly TurnStepTarget[], summary: boolean): void {
    const turnIds = new Set<string>();
    const turns = new Map<string, TurnHistory>();
    for (const item of items) {
      if (item.kind !== 'report' || typeof item.turnId !== 'string' || !item.turnId || typeof item.from !== 'string') continue;
      turnIds.add(item.turnId);
      const key = `${item.from}\0${item.turnId}`;
      const at = Number(item.at);
      const turn = turns.get(key) ?? { reports: new Map(), tools: [], firstAt: at, lastAt: at };
      turn.firstAt = Math.min(turn.firstAt, at);
      turn.lastAt = Math.max(turn.lastAt, at);
      turn.reports.set(String(item.ref ?? item.seq ?? turn.reports.size), {
        target: item,
        surface: reportSurfaceKey(item),
      });
      turns.set(key, turn);
    }
    if (!turnIds.size) return;
    try {
      const rootId = this.ctx.getRootActorId();
      const rows = this.ctx.db.prepare(turnStepsSql(turnIds.size)).iterate(...turnIds) as Iterable<{
        turn_id: string; actor_id: string; kind: string; id: string; created_at: number; meta: string;
      }>;
      for (const row of rows) {
        const actor = row.actor_id === 'root' ? rootId : row.actor_id;
        const turn = turns.get(`${actor}\0${row.turn_id}`);
        if (!turn) continue;
        turn.firstAt = Math.min(turn.firstAt, row.created_at);
        turn.lastAt = Math.max(turn.lastAt, row.created_at);
        const meta = safeParseJsonOrEmpty(row.meta) as Record<string, unknown>;
        if (row.kind !== 'tool') {
          const resolvedSteps = this.resolveCachedMetaSteps(meta);
          if (resolvedSteps) {
            turn.steps = resolvedSteps;
          } else if (typeof meta.stepsCasSha256 === 'string' && meta.stepsCasSha256.trim()) {
            turn.detailsReclaimed = true;
          }
          if (typeof meta.durationMs === 'number' && meta.durationMs >= 0) turn.durationMs = meta.durationMs;
        } else if (typeof meta.tool === 'string' && meta.tool && meta.outcome !== 'not_run') {
          // API tools have their own rows. Project only the live tool metadata,
          // never the result summary, raw arguments or provider metadata.
          const failed = meta.isError === true || meta.outcome === 'error' || meta.outcome === 'unknown'
            || (typeof meta.exitCode === 'number' && meta.exitCode !== 0);
          turn.tools.push({
            id: row.id, kind: 'tool', toolName: meta.tool, ts: row.created_at, status: failed ? 'error' : 'done',
            ...(typeof meta.callId === 'string' ? { callId: meta.callId } : {}),
          });
        }
      }
      // A feed page or a sync batch may contain just one report of a turn.
      // Recover sibling boundaries via the sender/created_at index, without
      // scanning all inbox payloads or loading other reports' message bodies.
      const ranges: [string, string, number, number][] = [];
      const actors = new Set<string>();
      for (const turn of turns.values()) {
        const report = turn.reports.values().next().value!.target;
        for (const step of turn.steps ?? turn.tools) {
          const ts = stepTime(step);
          if (ts !== undefined) {
            turn.firstAt = Math.min(turn.firstAt, ts);
            turn.lastAt = Math.max(turn.lastAt, ts);
          }
        }
        const since = Math.min(turn.firstAt, turn.lastAt - (turn.durationMs ?? 0));
        const senders = report.from === rootId && rootId !== 'root' ? [rootId, 'root'] : [String(report.from)];
        for (const sender of senders) {
          actors.add(sender);
          ranges.push([sender, String(report.turnId), since, turn.lastAt]);
        }
      }
      const reports = this.ctx.db.prepare(`
        SELECT seq, sender_id, ref_id, created_at, json_extract(payload, '$.turnId') AS turn_id,
               json_extract(payload, '$.about') AS about,
               json_extract(payload, '$.steps') AS steps, json_extract(payload, '$.durationMs') AS duration
        FROM json_each(?) r CROSS JOIN inbox
        WHERE sender_id = json_extract(r.value, '$[0]')
          AND created_at BETWEEN json_extract(r.value, '$[2]') AND json_extract(r.value, '$[3]')
          AND target_actor_id = 'user' AND json_valid(payload)
          AND json_extract(payload, '$.turnId') = json_extract(r.value, '$[1]')
          AND ${FEED_INBOX_WHERE}`
      ).iterate(JSON.stringify(ranges));
      for (const row of reports) {
        const turn = turns.get(`${row.sender_id === 'root' ? rootId : row.sender_id}\0${row.turn_id}`)!;
        const ref = `inbox:${row.seq}`;
        const surface = reportSurfaceKey({ ref_id: row.ref_id, about: row.about });
        const entry = turn.reports.get(ref);
        if (!entry) {
          turn.reports.set(ref, { target: { at: row.created_at, seq: row.seq }, surface });
          continue;
        }
        if (entry.surface === 'main' && surface !== 'main') {
          entry.surface = surface;
        }
        const report = entry.target;
        const snapshot = typeof row.steps === 'string' ? safeParseJsonOrEmpty(row.steps) : null;
        if (Array.isArray(snapshot)) report.steps = snapshot;
        if (typeof row.duration === 'number' && row.duration >= 0) report.durationMs = row.duration;
      }
      if (hasTable(this.ctx.db, 'turn_attempts')) {
        // Only the newest lease can still be active. Seek once per distinct
        // actor via idx_turn_attempts_actor_lease, regardless of history size.
        const latest = this.ctx.db.prepare(`SELECT turn_id, status FROM turn_attempts WHERE actor_id = ?
          ORDER BY lease_epoch DESC, updated_at DESC, attempt_id DESC LIMIT 1`);
        for (const actor of actors) {
          const row = latest.get(actor);
          if (row?.status !== 'running') continue;
          const turn = turns.get(`${actor === 'root' ? rootId : actor}\0${row.turn_id}`);
          if (turn) turn.running = true;
        }
      }
      for (const turn of turns.values()) partitionTurn(turn, summary);
    } catch {
      // Optional enrichment; never fail feed reads
    }
  }

  /** Reapply the same delivery, visibility and sibling boundaries as the feed.
   * A caller-supplied turn ID or blob hash alone never authorizes a read. */
  getReportSteps(ref: string) {
    const root = this.ctx.getRootActorId();
    const inbox = /^inbox:([1-9]\d*)$/.exec(ref);
    let report: RoFeedItem | null;
    if (inbox) {
      const row = this.ctx.db.prepare(`SELECT ${FEED_INBOX_SELECT}, payload FROM inbox
        WHERE seq = ? AND target_actor_id = 'user' AND ${FEED_INBOX_WHERE}`).get(Number(inbox[1])) as
        unknown as (RawInboxFeedRow & { payload: string }) | undefined;
      if (!row) return null;
      report = mapInboxFeedRow(row, root);
      const payload = safeParseJsonOrEmpty(row.payload) as Record<string, unknown>;
      if (Array.isArray(payload.steps)) report.steps = payload.steps;
    } else {
      const row = this.ctx.db.prepare(`SELECT rowid, * FROM messages_meta WHERE id = ? AND kind = 'message'
        AND ${FEED_HIST_WHERE}`).get(ref) as unknown as RawHistFeedRow | undefined;
      if (!row) return null;
      report = mapHistoricalFeedRow(row, root, undefined, this.ctx.tracesDir);
    }
    if (report?.kind !== 'report') return null;
    this.attachTurnSteps([report]);
    return report;
  }

  getInboxRowBySeq(seq: number): RoReplyItem | null {
    const row = this.stmtInboxRowBySeq.get(seq) as unknown as RawInboxReplyRow | undefined;
    if (!row) return null;
    const rootId = this.ctx.getRootActorId();
    const target = row.target_actor_id === 'root' ? rootId : row.target_actor_id;
    return mapInboxReplyRow(row, rootId, fetchActorReceiptMap(this.ctx.db, [target]));
  }

  queryLatestUnreadSeqByIssue(issueIds?: readonly string[]): Map<string, number> {
    return this.ctx.queryLatestUnreadSeqByIssue(issueIds);
  }
}
