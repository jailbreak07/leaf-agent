import type { DatabaseSync, StatementSync } from 'node:sqlite';
import {
  isSanitizedDeliverableTarget,
  isSensitiveFilePath,
} from '../../../platform/src/index.ts';
import {
  ownerInboxSqlPredicate,
} from '../../../store/src/index.ts';
import {
  NON_HUMAN_INBOX_KINDS_SQL,
  baseName,
  collectHumanExposedIssueIds,
  extractInboxTextFromPayloadStr,
  extractIssueLinks,
  extractLinks,
  firstLine,
  guessFormat,
  isVirtualFsPath,
  preCheckLocalDeliverablePaths,
  safeJson,
  seedMissingDeliverableVersionHashes,
  stripHostPrefix,
  syncInboxDeliverablesInTx,
  syncIssueDeliverablesInTx,
  upsertDeliverableNonDestructiveInTx,
  type ExtractedLink,
} from './deliverables-sync.ts';
import {
  beginPendingDeliverableBodyTx,
  commitPendingDeliverableBodyTx,
  flushPendingDeliverableBodies,
  rollbackPendingDeliverableBodyTx,
} from './search-index-writer.ts';

export {
  extractEmbeddedIssueIds,
  isIssueHumanExposed,
  latchIssueFrontStageDeliverablesExposedInTx,
  preHashDeliverableFilesForTexts,
  stripCodeFromMarkdown,
  syncInboxDeliverablesDetailedInTx,
  syncInboxDeliverablesInTx,
  syncIssueDeliverablesDetailedInTx,
  syncIssueDeliverablesInTx,
} from './deliverables-sync.ts';

interface InboxPayloadRow {
  seq: number;
  sender_id: string;
  target_actor_id: string;
  kind: string;
  ref_id: string | null;
  payload: string;
  created_at?: number;
}

interface IssueBackfillRow {
  id: string;
  title: string;
  body: string;
  updated_at: number;
  meta: string;
}

function extractNoteMetaFiles(meta: Record<string, unknown>): ExtractedLink[] {
  const raw = meta.files;
  if (!Array.isArray(raw) || raw.length === 0) return [];
  const out: ExtractedLink[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const item = raw[i];
    const obj = item && typeof item === 'object' ? (item as Record<string, unknown>) : null;
    const p = typeof item === 'string' ? item.trim() : typeof obj?.path === 'string' ? obj.path.trim() : '';
    if (!p) continue;
    const cleaned = stripHostPrefix(p);
    if (
      isSensitiveFilePath(cleaned, { resolveSymlinks: false }).blocked ||
      isVirtualFsPath(cleaned) ||
      !isSanitizedDeliverableTarget(p, { requireAbsoluteOrTilde: false })
    ) {
      continue;
    }
    out.push({
      n: obj && typeof obj.n === 'number' ? obj.n : i,
      path: p,
      name: obj && typeof obj.name === 'string' && obj.name ? obj.name : baseName(p),
      format: obj && typeof obj.format === 'string' && obj.format ? obj.format : guessFormat(p),
      role: obj && typeof obj.role === 'string' && obj.role ? obj.role : 'link',
    });
  }
  return out;
}

interface BackfillWatermarkStmts {
  selBackfillMeta: StatementSync;
  upsertBackfillMeta: StatementSync;
  selMaxIssueTs: StatementSync;
  selMaxIssueSyncSeq: StatementSync;
  selMaxInboxSeq: StatementSync;
}

const backfillWatermarkStmtCache = new WeakMap<DatabaseSync, BackfillWatermarkStmts>();

function getBackfillWatermarkStmts(db: DatabaseSync): BackfillWatermarkStmts {
  let cached = backfillWatermarkStmtCache.get(db);
  if (!cached) {
    cached = {
      selBackfillMeta: db.prepare(`SELECT val FROM deliverables_meta WHERE key = 'backfill_v1'`),
      upsertBackfillMeta: db.prepare(`INSERT OR REPLACE INTO deliverables_meta (key, val) VALUES ('backfill_v1', ?)`),
      selMaxIssueTs: db.prepare(`SELECT COALESCE(MAX(updated_at), 0) AS m FROM issues`),
      selMaxIssueSyncSeq: db.prepare(`SELECT COALESCE(MAX(seq), 0) AS m FROM sync_actions WHERE entity_type = 'issue'`),
      selMaxInboxSeq: db.prepare(`SELECT COALESCE(MAX(seq), 0) AS m FROM inbox`),
    };
    backfillWatermarkStmtCache.set(db, cached);
  }
  return cached;
}

function queryMax(db: DatabaseSync, sql: string): number {
  return Number((db.prepare(sql).get() as { m: number }).m);
}

function withImmediateTx<T>(db: DatabaseSync, fn: () => T, onRollback?: () => void): T {
  if (db.isTransaction) {
    return fn();
  }
  db.exec('BEGIN IMMEDIATE');
  beginPendingDeliverableBodyTx(db);
  try {
    const result = fn();
    db.exec('COMMIT');
    commitPendingDeliverableBodyTx(db);
    return result;
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    rollbackPendingDeliverableBodyTx(db);
    onRollback?.();
    throw err;
  }
}

/**
 * Advances the persisted `backfill_v1` watermark inside the caller's active write
 * transaction after live Kernel runtime writes that already maintain `deliverables`
 * atomically. Leaves the watermark absent when `backfill_v1` has not been seeded or
 * was intentionally cleared (e.g. reset/full-backfill tests).
 */
export function advanceDeliverablesWatermarkInTx(
  db: DatabaseSync,
  scope: { issue?: boolean; inbox?: boolean },
): boolean {
  if (!scope.issue && !scope.inbox) return false;
  let stmts: BackfillWatermarkStmts;
  let doneRow: { val: string } | undefined;
  try {
    stmts = getBackfillWatermarkStmts(db);
    doneRow = stmts.selBackfillMeta.get() as { val: string } | undefined;
  } catch {
    return false;
  }
  if (!doneRow) return false;

  const wm = safeJson(doneRow.val);
  const prevIssueMaxTs = typeof wm.lastIssueMaxTs === 'number' ? wm.lastIssueMaxTs : 0;
  const prevIssueSyncSeq = typeof wm.lastIssueSyncSeq === 'number' ? wm.lastIssueSyncSeq : 0;
  const prevInboxSeq = typeof wm.lastInboxSeq === 'number' ? wm.lastInboxSeq : 0;

  let nextIssueMaxTs = prevIssueMaxTs;
  let nextIssueSyncSeq = prevIssueSyncSeq;
  let nextInboxSeq = prevInboxSeq;

  if (scope.issue) {
    const curIssueMaxTs = Number((stmts.selMaxIssueTs.get() as { m: number }).m);
    if (curIssueMaxTs > prevIssueMaxTs) {
      nextIssueMaxTs = curIssueMaxTs;
      const curIssueSyncSeq = Number((stmts.selMaxIssueSyncSeq.get() as { m: number }).m);
      if (curIssueSyncSeq > prevIssueSyncSeq) {
        nextIssueSyncSeq = curIssueSyncSeq;
      }
    }
  }
  if (scope.inbox) {
    const curMaxInboxSeq = Number((stmts.selMaxInboxSeq.get() as { m: number }).m);
    if (curMaxInboxSeq > prevInboxSeq) {
      nextInboxSeq = curMaxInboxSeq;
    }
  }

  if (nextIssueMaxTs === prevIssueMaxTs && nextInboxSeq === prevInboxSeq) {
    return false;
  }

  const updatedWm = JSON.stringify({
    ...wm,
    lastIssueMaxTs: nextIssueMaxTs,
    lastIssueSyncSeq: nextIssueSyncSeq,
    lastInboxSeq: nextInboxSeq,
  });
  stmts.upsertBackfillMeta.run(updatedWm);
  return true;
}

function flushBodiesBestEffort(db: DatabaseSync): void {
  try {
    flushPendingDeliverableBodies(db);
  } catch {
    // non-fatal: primary transaction is already committed; un-flushed rowids remain queued
  }
}

function readIssueAndInboxWatermarks(db: DatabaseSync): {
  issueMaxTs: number;
  issueSumTs: number;
  issueCount: number;
  issueSyncSeq: number;
  maxInboxSeq: number;
} {
  const issueWm = db
    .prepare(
      `SELECT COALESCE(MAX(updated_at), 0) AS max_ts, COALESCE(SUM(updated_at % 1000000007), 0) % 1000000007 AS sum_ts, COUNT(*) AS cnt FROM issues`,
    )
    .get() as { max_ts: number; sum_ts: number; cnt: number };
  return {
    issueMaxTs: Number(issueWm.max_ts),
    issueSumTs: Number(issueWm.sum_ts),
    issueCount: Number(issueWm.cnt),
    issueSyncSeq: queryMax(db, `SELECT COALESCE(MAX(seq), 0) AS m FROM sync_actions WHERE entity_type = 'issue'`),
    maxInboxSeq: queryMax(db, `SELECT COALESCE(MAX(seq), 0) AS m FROM inbox`),
  };
}

/**
 * Incremental catch-up for any issues/inbox rows written after `backfill_v1`.
 */
function catchUpDeliverablesIncremental(
  db: DatabaseSync,
  v1WatermarkRaw: string,
  env?: NodeJS.ProcessEnv,
): void {
  const wm = safeJson(v1WatermarkRaw);
  const lastIssueMaxTs = typeof wm.lastIssueMaxTs === 'number' ? wm.lastIssueMaxTs : 0;
  const lastInboxSeq = typeof wm.lastInboxSeq === 'number' ? wm.lastInboxSeq : 0;

  const wmStmts = getBackfillWatermarkStmts(db);
  const curIssueMaxTs = Number((wmStmts.selMaxIssueTs.get() as { m: number }).m);
  const curMaxInboxSeq = Number((wmStmts.selMaxInboxSeq.get() as { m: number }).m);
  if (curIssueMaxTs <= lastIssueMaxTs && curMaxInboxSeq <= lastInboxSeq) {
    return;
  }

  const storedRootId = typeof wm.rootId === 'string' && wm.rootId ? wm.rootId : 'root';
  const rootId =
    storedRootId !== 'root'
      ? storedRootId
      : ((db
          .prepare(`SELECT id FROM actors WHERE kind = 'root' ORDER BY updated_at DESC LIMIT 1`)
          .get() as { id: string } | undefined)?.id ?? 'root');

  const issues =
    curIssueMaxTs > lastIssueMaxTs
      ? (db
          .prepare(
            `SELECT id, title, body, updated_at, meta FROM issues
             WHERE updated_at > ? AND (instr(body, '[[') > 0 OR instr(meta, '[[') > 0)
             ORDER BY updated_at ASC`,
          )
          .all(lastIssueMaxTs) as unknown as IssueBackfillRow[])
      : [];

  const inboxRows =
    curMaxInboxSeq > lastInboxSeq
      ? (db
          .prepare(
            `SELECT seq, sender_id, target_actor_id, kind, ref_id, payload, created_at FROM inbox
             WHERE seq > ?
               AND (
                 (instr(payload, '[[') > 0 AND (
                   (target_actor_id = 'user' AND kind NOT IN (${NON_HUMAN_INBOX_KINDS_SQL}))
                   OR (kind = 'issue_say' AND ref_id IS NOT NULL)
                 ))
                 OR (kind = 'issue_say' AND ref_id IS NOT NULL AND (target_actor_id = 'user' OR ${ownerInboxSqlPredicate()}))
               )
             ORDER BY seq ASC`,
          )
          .all(lastInboxSeq) as unknown as InboxPayloadRow[])
      : [];

  if (issues.length === 0 && inboxRows.length === 0) {
    withImmediateTx(db, () => {
      const nextWm = readIssueAndInboxWatermarks(db);
      const updatedWm = JSON.stringify({
        ...wm,
        rootId,
        lastIssueMaxTs: Math.max(lastIssueMaxTs, nextWm.issueMaxTs),
        lastIssueSumTs: nextWm.issueSumTs,
        lastIssueCount: nextWm.issueCount,
        lastIssueSyncSeq: nextWm.issueSyncSeq,
        lastInboxSeq: Math.max(lastInboxSeq, nextWm.maxInboxSeq),
      });
      wmStmts.upsertBackfillMeta.run(updatedWm);
    });
    return;
  }

  // Probe local disk existence strictly OUTSIDE BEGIN IMMEDIATE so the SQLite write lock
  // never blocks on synchronous filesystem syscalls.
  const catchUpTexts: string[] = [];
  for (const r of issues) {
    if (r.body && r.body.includes('[[')) catchUpTexts.push(r.body);
    const meta = safeJson(r.meta);
    if (typeof meta.result === 'string' && meta.result.includes('[[')) catchUpTexts.push(meta.result);
  }
  for (const r of inboxRows) {
    const text = extractInboxTextFromPayloadStr(r.payload);
    if (text && text.includes('[[')) catchUpTexts.push(text);
  }
  const preCheckedLocalPaths = preCheckLocalDeliverablePaths(catchUpTexts, { env });
  const extractOpts = { preCheckedLocalPaths, env };

  withImmediateTx(
    db,
    () => {
      for (const r of issues) {
        syncIssueDeliverablesInTx(
          db,
          {
            id: r.id,
            title: r.title,
            body: r.body,
            updatedAt: Number(r.updated_at),
            meta: r.meta,
            rootId,
          },
          undefined,
          extractOpts,
        );
      }
      for (const r of inboxRows) {
        syncInboxDeliverablesInTx(
          db,
          {
            seq: Number(r.seq),
            senderId: r.sender_id,
            targetActorId: r.target_actor_id,
            kind: r.kind,
            refId: r.ref_id,
            text: extractInboxTextFromPayloadStr(r.payload),
            createdAt: Number(r.created_at),
            rootId,
          },
          undefined,
          extractOpts,
        );
      }
      const nextWm = readIssueAndInboxWatermarks(db);
      const updatedWm = JSON.stringify({
        ...wm,
        rootId,
        lastIssueMaxTs: Math.max(lastIssueMaxTs, nextWm.issueMaxTs),
        lastIssueSumTs: nextWm.issueSumTs,
        lastIssueCount: nextWm.issueCount,
        lastIssueSyncSeq: nextWm.issueSyncSeq,
        lastInboxSeq: Math.max(lastInboxSeq, nextWm.maxInboxSeq),
      });
      wmStmts.upsertBackfillMeta.run(updatedWm);
    },
  );
  flushBodiesBestEffort(db);
  seedMissingDeliverableVersionHashes(db, env);
}

/**
 * One-time streaming backfill of the normalized `deliverables` table on KernelDb open,
 * fast incremental catch-up for any issues/comments written while live indexing was absent,
 * and O(gap) self-healing for `human_exposed_at` + `deliverables_fts_v3`.
 */
export function backfillDeliverablesIfNeeded(
  db: DatabaseSync,
  opts?: { v3Verified?: boolean; env?: NodeJS.ProcessEnv },
): void {
  const wmStmts = getBackfillWatermarkStmts(db);
  const doneRow = wmStmts.selBackfillMeta.get() as { val: string } | undefined;
  if (doneRow) {
    catchUpDeliverablesIncremental(db, doneRow.val, opts?.env);
    return;
  }

  const hasAnyBackfillSource = Boolean(
    db.prepare(`SELECT 1 FROM issues LIMIT 1`).get() ||
      db.prepare(`SELECT 1 FROM messages_meta LIMIT 1`).get() ||
      db.prepare(`SELECT 1 FROM inbox LIMIT 1`).get(),
  );
  if (!hasAnyBackfillSource) {
    const rootRow = db
      .prepare(`SELECT id FROM actors WHERE kind = 'root' ORDER BY updated_at DESC LIMIT 1`)
      .get() as { id: string } | undefined;
    const watermark = JSON.stringify({
      rootId: rootRow?.id ?? 'root',
      lastMsgRowid: 0,
      lastMsgCount: 0,
      lastMsgSyncSeq: 0,
      lastInboxSeq: 0,
      lastMemWm: '0:0:0:0',
      lastIssueSyncSeq: 0,
      lastIssueMaxTs: 0,
      lastIssueSumTs: 0,
      lastIssueCount: 0,
    });
    withImmediateTx(db, () => {
      wmStmts.upsertBackfillMeta.run(watermark);
    });
    return;
  }

  const rootRow = db
    .prepare(`SELECT id FROM actors WHERE kind = 'root' ORDER BY updated_at DESC LIMIT 1`)
    .get() as { id: string } | undefined;
  const rootId = rootRow?.id ?? 'root';

  const msgWm = db
    .prepare(`SELECT COALESCE(MAX(rowid), 0) AS max_rowid, COUNT(*) AS cnt FROM messages_meta`)
    .get() as { max_rowid: number; cnt: number };
  const msgSyncSeq = queryMax(
    db,
    `SELECT COALESCE(MAX(seq), 0) AS m FROM sync_actions WHERE entity_type = 'message'`,
  );
  const curWm = readIssueAndInboxWatermarks(db);
  const memWmRow = db
    .prepare(
      `SELECT COALESCE(MAX(created_at), 0) AS max_ts, COALESCE(SUM(created_at % 1000000007), 0) % 1000000007 AS sum_ts, COUNT(*) AS cnt FROM messages_meta WHERE kind = 'note' AND json_extract(meta, '$.systemPin') = 1`,
    )
    .get() as { max_ts: number; sum_ts: number; cnt: number };
  const memWm = `${Number(memWmRow.max_ts)}:${Number(memWmRow.sum_ts)}:${Number(memWmRow.cnt)}:${msgSyncSeq}`;
  const exposedIssueIds = collectHumanExposedIssueIds(db);

  // Pre-probe local disk existence for candidate deliverable links strictly OUTSIDE
  // BEGIN IMMEDIATE so the backfill write transaction performs zero synchronous fs.existsSync calls.
  const preProbeTexts: string[] = [];
  for (const raw of db
    .prepare(
      `SELECT body, meta FROM issues WHERE (instr(body, '[[') > 0 OR instr(meta, '[[') > 0) AND updated_at >= 0`,
    )
    .iterate()) {
    const r = raw as { body: string; meta: string };
    if (r.body && r.body.includes('[[')) preProbeTexts.push(r.body);
    const meta = safeJson(r.meta);
    if (typeof meta.result === 'string' && meta.result.includes('[[')) preProbeTexts.push(meta.result);
  }
  for (const raw of db
    .prepare(
      `SELECT kind, summary, meta FROM messages_meta
       WHERE (
         (kind = 'message' AND (instr(summary, '[[') > 0 OR instr(meta, '[[') > 0)
           AND (json_extract(meta, '$.to') = 'user' OR json_extract(meta, '$.kind') = 'report'))
         OR (kind IN ('note', 'note-files')
           AND (instr(summary, '[[') > 0 OR instr(meta, '[[') > 0))
       ) AND created_at >= 0`,
    )
    .iterate()) {
    const r = raw as { kind: string; summary: string; meta: string };
    const isNote = r.kind === 'note' || r.kind === 'note-files';
    const meta = safeJson(r.meta);
    if (!isNote && meta.to !== 'user' && meta.kind !== 'report') continue;
    const rawText = typeof meta.content === 'string' && meta.content.length > 0 ? meta.content : r.summary;
    if (rawText && rawText.includes('[[')) preProbeTexts.push(rawText);
  }
  for (const raw of db
    .prepare(
      `SELECT payload FROM inbox
       WHERE target_actor_id = 'user'
         AND kind NOT IN (${NON_HUMAN_INBOX_KINDS_SQL})
         AND instr(payload, '[[') > 0`,
    )
    .iterate()) {
    const text = extractInboxTextFromPayloadStr((raw as { payload: string }).payload);
    if (text && text.includes('[[')) preProbeTexts.push(text);
  }
  const preCheckedLocalPaths = preCheckLocalDeliverablePaths(preProbeTexts, { env: opts?.env });
  const backfillExtractOpts = { preCheckedLocalPaths, env: opts?.env };

  withImmediateTx(
    db,
    () => {
      // 1. Issues with links (body + meta.result)
      const issueStmt = db.prepare(
        `SELECT id, title, body, updated_at, meta FROM issues WHERE (instr(body, '[[') > 0 OR instr(meta, '[[') > 0) AND updated_at >= 0 ORDER BY updated_at ASC`,
      );
      for (const raw of issueStmt.iterate()) {
        const r = raw as unknown as IssueBackfillRow;
        const meta = safeJson(r.meta);
        const files = extractIssueLinks(r.body, meta, backfillExtractOpts);
        if (files.length === 0) continue;
        const noteId = typeof meta.note === 'string' && meta.note.trim() ? meta.note.trim() : `body:${r.id}`;
        const isExposed = exposedIssueIds.has(r.id.toUpperCase());
        for (const file of files) {
          upsertDeliverableNonDestructiveInTx(db, {
            sourceKind: 'issue', sourceId: r.id, file, messageId: noteId,
            fromActor: rootId, at: Number(r.updated_at), fromFeed: 0,
            title: r.title ?? '', humanExposedAt: isExposed ? Number(r.updated_at) : null,
          });
        }
      }

      // 2. Historical messages_meta
      const msgStmt = db.prepare(
        `SELECT rowid, id, actor_id, kind, summary, created_at, meta FROM messages_meta
         WHERE (
           (kind = 'message' AND (instr(summary, '[[') > 0 OR instr(meta, '[[') > 0)
             AND (json_extract(meta, '$.to') = 'user' OR json_extract(meta, '$.kind') = 'report'))
           OR (kind IN ('note', 'note-files')
             AND (instr(summary, '[[') > 0 OR instr(meta, '[[') > 0 OR instr(meta, '"files"') > 0))
         ) AND created_at >= 0
         ORDER BY created_at ASC`,
      );
      for (const raw of msgStmt.iterate()) {
        const r = raw as { id: string; actor_id: string; kind: string; summary: string; created_at: number; meta: string };
        const isNote = r.kind === 'note' || r.kind === 'note-files';
        const meta = safeJson(r.meta);
        if (!isNote && meta.to !== 'user' && meta.kind !== 'report') continue;
        const rawText = typeof meta.content === 'string' && meta.content.length > 0 ? meta.content : r.summary;
        const metaFiles = isNote ? extractNoteMetaFiles(meta) : [];
        const files = metaFiles.length > 0 ? metaFiles : extractLinks(rawText, backfillExtractOpts);
        if (files.length === 0) continue;
        const sender = r.actor_id === 'root' ? rootId : r.actor_id;
        const originMsgId =
          isNote && typeof meta.note === 'string' && meta.note.trim()
            ? meta.note.trim()
            : isNote && /^note\d+$/.test(r.summary.trim())
              ? r.summary.trim()
              : r.id;
        const title = rawText && rawText.trim() !== originMsgId ? (firstLine(rawText, 80) ?? '') : '';
        for (const file of files) {
          upsertDeliverableNonDestructiveInTx(db, {
            sourceKind: 'hist', sourceId: r.id, file, messageId: originMsgId,
            fromActor: sender, at: Number(r.created_at), fromFeed: isNote ? 0 : 1,
            title, humanExposedAt: isNote ? null : Number(r.created_at),
          });
        }
      }

      // 3. Inbox deliverable reports
      const inboxStmt = db.prepare(
        `SELECT seq, sender_id, payload, created_at FROM inbox
         WHERE target_actor_id = 'user'
           AND kind NOT IN (${NON_HUMAN_INBOX_KINDS_SQL})
           AND instr(payload, '[[') > 0
         ORDER BY seq ASC`,
      );
      for (const raw of inboxStmt.iterate()) {
        const r = raw as { seq: number; sender_id: string; payload: string; created_at: number };
        const text = extractInboxTextFromPayloadStr(r.payload);
        const files = extractLinks(text, backfillExtractOpts);
        if (files.length === 0) continue;
        const from = r.sender_id === 'root' ? rootId : r.sender_id;
        const title = firstLine(text, 80) ?? '';
        for (const file of files) {
          upsertDeliverableNonDestructiveInTx(db, {
            sourceKind: 'inbox', sourceId: String(r.seq), file, messageId: `inbox:${Number(r.seq)}`,
            fromActor: from, at: Number(r.created_at), fromFeed: 1, title, humanExposedAt: Number(r.created_at),
          });
        }
      }

      const watermark = JSON.stringify({
        rootId,
        lastMsgRowid: Number(msgWm.max_rowid),
        lastMsgCount: Number(msgWm.cnt),
        lastMsgSyncSeq: msgSyncSeq,
        lastInboxSeq: curWm.maxInboxSeq,
        lastMemWm: memWm,
        lastIssueSyncSeq: curWm.issueSyncSeq,
        lastIssueMaxTs: curWm.issueMaxTs,
        lastIssueSumTs: curWm.issueSumTs,
        lastIssueCount: curWm.issueCount,
      });
      db.prepare(`INSERT OR REPLACE INTO deliverables_meta (key, val) VALUES ('backfill_v1', ?)`).run(watermark);
    },
  );

  flushBodiesBestEffort(db);
  seedMissingDeliverableVersionHashes(db, opts?.env);
}
