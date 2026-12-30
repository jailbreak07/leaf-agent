import { DatabaseSync } from 'node:sqlite';
import { hasKernelMetaSentinel, hasTable, upsertKernelMeta } from '../schema.ts';
import { inboxFtsSourceText, messageMetaFtsSourceTexts } from '../../../../store/src/index.ts';
import { getStmts } from './statements.ts';
import { extractInboxIndexText, extractMessageMetaIndexText } from './text.ts';
import { indexInboxInTx, indexMessageMetaInTx } from './entities.ts';
import { runChunkInTx } from './utils.ts';
const LEGACY_INBOX_FTS_MAX_CHARS = 8192;
const LEGACY_MESSAGES_META_FTS_SUMMARY_MAX_CHARS = 4096;
const LEGACY_MESSAGES_META_FTS_CONTENT_MAX_CHARS = 8192;

export interface LongProseFtsBackfillCounts {
  inbox: number;
  messages: number;
}

/**
 * One-time surgical backfill for workspaces upgraded from the legacy 4K/8K prose FTS5
 * truncation ceilings to the 256K ceiling. Runs inside a single atomic transaction only
 * when `sentinelKey` is absent, re-indexing ONLY rows whose prose exceeded the legacy
 * limits and latching the sentinel so steady-state startups remain O(1) with zero writes.
 */
export function backfillLongProseFtsIfNeeded(
  db: DatabaseSync,
  sentinelKey: string,
): LongProseFtsBackfillCounts {
  const counts: LongProseFtsBackfillCounts = { inbox: 0, messages: 0 };
  if (
    !hasTable(db, 'kernel_meta') ||
    !hasTable(db, 'inbox') ||
    !hasTable(db, 'inbox_fts_v2') ||
    !hasTable(db, 'messages_meta') ||
    !hasTable(db, 'messages_meta_fts_v2')
  ) {
    return counts;
  }
  if (hasKernelMetaSentinel(db, sentinelKey)) {
    return counts;
  }

  runChunkInTx(db, () => {
    if (hasKernelMetaSentinel(db, sentinelKey)) return;

    for (const raw of db
      .prepare(
        `SELECT seq, sender_id, target_actor_id, ref_id, kind, payload, deliver_at, drained_at
         FROM inbox
         WHERE octet_length(payload) > ${LEGACY_INBOX_FTS_MAX_CHARS}
         ORDER BY seq ASC`,
      )
      .iterate()) {
      const r = raw as {
        seq: number;
        sender_id: string;
        target_actor_id: string;
        ref_id: string | null;
        kind: string;
        payload: string;
        deliver_at: number;
        drained_at: number | null;
      };
      if (r.drained_at !== null && Number(r.drained_at) < Number(r.deliver_at)) continue;
      if (inboxFtsSourceText(r.kind, r.payload).length <= LEGACY_INBOX_FTS_MAX_CHARS) continue;
      indexInboxInTx(db, {
        seq: Number(r.seq),
        senderId: r.sender_id,
        targetActorId: r.target_actor_id,
        refId: r.ref_id,
        kind: r.kind,
        payload: r.payload,
      });
      counts.inbox += 1;
    }

    for (const raw of db
      .prepare(
        `SELECT rowid, id, role, kind, actor_id, summary, meta
         FROM messages_meta
         WHERE role != 'tool'
           AND kind NOT IN ('tool', 'tool_result', 'tool_call', 'tool_output', 'command', 'note-files')
           AND (octet_length(summary) > ${LEGACY_MESSAGES_META_FTS_SUMMARY_MAX_CHARS}
                OR octet_length(meta) > ${LEGACY_MESSAGES_META_FTS_CONTENT_MAX_CHARS})
         ORDER BY rowid ASC`,
      )
      .iterate()) {
      const r = raw as {
        rowid: number;
        id: string;
        role: string;
        kind: string;
        actor_id: string;
        summary: string;
        meta: string;
      };
      const { summaryText, contentText } = messageMetaFtsSourceTexts(r.summary, r.meta);
      if (
        summaryText.length <= LEGACY_MESSAGES_META_FTS_SUMMARY_MAX_CHARS &&
        contentText.length <= LEGACY_MESSAGES_META_FTS_CONTENT_MAX_CHARS
      ) {
        continue;
      }
      indexMessageMetaInTx(db, {
        rowid: Number(r.rowid),
        id: r.id,
        role: r.role,
        kind: r.kind,
        actorId: r.actor_id,
        summary: r.summary,
        meta: r.meta,
      });
      counts.messages += 1;
    }

    const now = Date.now();
    upsertKernelMeta(
      db,
      sentinelKey,
      JSON.stringify({
        inboxReindexed: counts.inbox,
        messagesReindexed: counts.messages,
        completedAt: now,
      }),
      now,
    );
  });

  return counts;
}

export const CLI_HISTORY_REINDEX_WATERMARK_KEY = 'cli_history_fts_v2_watermark';
const CLI_HISTORY_REINDEX_SCHEMA_VERSION = 1;
const CLI_HISTORY_FTS_SENTINEL_KEY = 'fts5_lexical_v2_ready';
const CLI_HISTORY_ROWID_SUM_MOD = 1_000_000_007;

export interface ReindexCliHistoryOptions {
  /** Force a full single-transaction reindex of all `cli_history` rows (e.g. schema/FTS upgrade). */
  force?: boolean;
}

interface CliHistoryReindexWatermark {
  v: number;
  ftsSentinel: string | null;
  maxRowid: number;
  count: number;
  sumRowid: number;
  maxId: string | null;
  indexedRowid: number | null;
}

interface CliHistoryMessageRow {
  rowid: number;
  id: string;
  role: string;
  kind: string;
  actor_id: string;
  summary: string;
  meta: string;
}

function parseCliHistoryWatermark(raw: string | undefined): CliHistoryReindexWatermark | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const v = parsed.v;
    const maxRowid = parsed.maxRowid;
    const count = parsed.count;
    const sumRowid = parsed.sumRowid;
    const ftsSentinel = parsed.ftsSentinel;
    const maxId = parsed.maxId;
    const indexedRowid = parsed.indexedRowid;
    if (
      typeof v !== 'number' || !Number.isSafeInteger(v) ||
      typeof maxRowid !== 'number' || !Number.isSafeInteger(maxRowid) || maxRowid < 0 ||
      typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0 ||
      typeof sumRowid !== 'number' || !Number.isSafeInteger(sumRowid) || sumRowid < 0 ||
      (ftsSentinel !== null && typeof ftsSentinel !== 'string') ||
      (maxId !== null && typeof maxId !== 'string') ||
      (indexedRowid !== null && (typeof indexedRowid !== 'number' || !Number.isSafeInteger(indexedRowid) || indexedRowid <= 0))
    ) {
      return null;
    }
    return { v, ftsSentinel, maxRowid, count, sumRowid, maxId, indexedRowid };
  } catch {
    return null;
  }
}

function isCliHistoryFtsRowPresent(db: DatabaseSync, rowid: number | null): boolean {
  if (rowid === null) return true;
  if (!hasTable(db, 'messages_meta_fts_v2')) return false;
  try {
    return Boolean(
      db.prepare(`SELECT rowid FROM messages_meta_fts_v2 WHERE rowid = ?`).get(rowid),
    );
  } catch {
    return false;
  }
}

/**
 * Re-index imported CLI history rows through the canonical lexical contract
 * inside a single atomic SQLite transaction, guarded by a watermark + schema
 * version sentinel so steady-state startups skip in O(1) with zero writes,
 * newly imported rows index incrementally, and FTS/schema rebuilds still
 * reindex the full set.
 */
export function reindexCliHistoryInTx(
  db: DatabaseSync,
  opts?: ReindexCliHistoryOptions,
): number {
  if (!hasTable(db, 'messages_meta')) return 0;

  const hasKernelMeta = hasTable(db, 'kernel_meta');
  let ftsSentinel: string | null = null;
  let wm: CliHistoryReindexWatermark | null = null;
  if (hasKernelMeta) {
    const metaRows = db
      .prepare(`SELECT key, val FROM kernel_meta WHERE key IN (?, ?)`)
      .all(CLI_HISTORY_REINDEX_WATERMARK_KEY, CLI_HISTORY_FTS_SENTINEL_KEY) as Array<{
      key: string;
      val: string;
    }>;
    for (const r of metaRows) {
      if (r.key === CLI_HISTORY_FTS_SENTINEL_KEY) ftsSentinel = r.val;
      else if (r.key === CLI_HISTORY_REINDEX_WATERMARK_KEY) wm = parseCliHistoryWatermark(r.val);
    }
  }

  const readCliHistoryAggregate = () => {
    const agg = db
      .prepare(
        `SELECT
           COALESCE(MAX(rowid), 0) AS max_rowid,
           COUNT(*) AS cnt,
           COALESCE(SUM(rowid % ${CLI_HISTORY_ROWID_SUM_MOD}), 0) % ${CLI_HISTORY_ROWID_SUM_MOD} AS sum_rowid
         FROM messages_meta
         WHERE kind = 'cli_history'`,
      )
      .get() as { max_rowid: number; cnt: number; sum_rowid: number };
    return {
      maxRowid: Number(agg.max_rowid),
      count: Number(agg.cnt),
      sumRowid: Number(agg.sum_rowid),
    };
  };

  const persistWatermark = (next: CliHistoryReindexWatermark): void => {
    if (!hasKernelMeta) return;
    upsertKernelMeta(db, CLI_HISTORY_REINDEX_WATERMARK_KEY, JSON.stringify(next), Date.now());
  };

  const cur = readCliHistoryAggregate();
  const force = Boolean(opts?.force);

  if (cur.count === 0) {
    const alreadyZero =
      wm !== null &&
      wm.v === CLI_HISTORY_REINDEX_SCHEMA_VERSION &&
      wm.ftsSentinel === ftsSentinel &&
      wm.maxRowid === 0 &&
      wm.count === 0 &&
      wm.sumRowid === 0 &&
      wm.maxId === null &&
      wm.indexedRowid === null;
    if (!force && (wm === null || alreadyZero)) {
      return 0;
    }
    runChunkInTx(db, () => {
      persistWatermark({
        v: CLI_HISTORY_REINDEX_SCHEMA_VERSION,
        ftsSentinel,
        maxRowid: 0,
        count: 0,
        sumRowid: 0,
        maxId: null,
        indexedRowid: null,
      });
    });
    return 0;
  }

  const matchedWm =
    !force &&
    wm !== null &&
    wm.v === CLI_HISTORY_REINDEX_SCHEMA_VERSION &&
    wm.ftsSentinel === ftsSentinel
      ? wm
      : null;

  if (
    matchedWm !== null &&
    cur.maxRowid === matchedWm.maxRowid &&
    cur.count === matchedWm.count &&
    cur.sumRowid === matchedWm.sumRowid
  ) {
    const anchor = db
      .prepare(`SELECT id FROM messages_meta WHERE rowid = ?`)
      .get(cur.maxRowid) as { id?: string } | undefined;
    if (anchor?.id === matchedWm.maxId && isCliHistoryFtsRowPresent(db, matchedWm.indexedRowid)) {
      return 0;
    }
  }

  const incrementalWm =
    matchedWm !== null &&
    cur.maxRowid > matchedWm.maxRowid &&
    isCliHistoryFtsRowPresent(db, matchedWm.indexedRowid) &&
    (matchedWm.maxRowid === 0 ||
      (matchedWm.maxId !== null &&
        (
          db.prepare(`SELECT id FROM messages_meta WHERE rowid = ?`).get(matchedWm.maxRowid) as
            | { id?: string }
            | undefined
        )?.id === matchedWm.maxId))
      ? matchedWm
      : null;

  let indexedCount = 0;
  runChunkInTx(db, () => {
    const rows = (
      incrementalWm !== null
        ? db
            .prepare(
              `SELECT rowid, id, role, kind, actor_id, summary, meta
               FROM messages_meta
               WHERE kind = 'cli_history' AND rowid > ?
               ORDER BY rowid ASC`,
            )
            .all(incrementalWm.maxRowid)
        : db
            .prepare(
              `SELECT rowid, id, role, kind, actor_id, summary, meta
               FROM messages_meta
               WHERE kind = 'cli_history'
               ORDER BY rowid ASC`,
            )
            .all()
    ) as unknown as CliHistoryMessageRow[];

    let lastIndexedRowid: number | null = incrementalWm !== null ? incrementalWm.indexedRowid : null;
    for (const row of rows) {
      const rowid = Number(row.rowid);
      indexMessageMetaInTx(db, {
        rowid,
        id: row.id,
        role: row.role,
        kind: row.kind,
        actorId: row.actor_id,
        summary: row.summary,
        meta: row.meta,
      });
      if (extractMessageMetaIndexText(row.role, row.kind, row.summary, row.meta).indexable) {
        lastIndexedRowid = rowid;
      }
    }
    indexedCount = rows.length;

    const finalAgg = incrementalWm !== null
      ? readCliHistoryAggregate()
      : (() => {
          let sum = 0;
          let maxR = 0;
          for (const row of rows) {
            const r = Number(row.rowid);
            if (r > maxR) maxR = r;
            sum = (sum + (r % CLI_HISTORY_ROWID_SUM_MOD)) % CLI_HISTORY_ROWID_SUM_MOD;
          }
          return { maxRowid: maxR, count: rows.length, sumRowid: sum };
        })();
    const maxId =
      finalAgg.maxRowid > 0
        ? ((
            db.prepare(`SELECT id FROM messages_meta WHERE rowid = ?`).get(finalAgg.maxRowid) as
              | { id?: string }
              | undefined
          )?.id ?? null)
        : null;

    persistWatermark({
      v: CLI_HISTORY_REINDEX_SCHEMA_VERSION,
      ftsSentinel,
      maxRowid: finalAgg.maxRowid,
      count: finalAgg.count,
      sumRowid: finalAgg.sumRowid,
      maxId,
      indexedRowid: lastIndexedRowid,
    });
  });

  return indexedCount;
}

