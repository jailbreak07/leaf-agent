import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  assertNotProdResourceInTest,
  assertRuntimeResource,
  isBackupReportPath,
  isGitWorkspace,
  ISSUE_DELIVERABLES_ID_RE,
  parseIssueDeliverablesDirPath,
  resolveAttachmentsDir,
  resolveUploadDir,
  validateExistingWritableMountDirSync,
} from '../../../../platform/src/index.ts';
import {
  AUTOPILOT_HISTORY_KEYS,
  DIRECT_WORKER_TURNS_SQL,
  DISCOVERY_PROJECTS_KEY,
  deliveredInboxSqlPredicate,
  readDiscoveryProjects,
} from '../../../../store/src/index.ts';
import { preserveMessageSpend } from './api-spend.ts';
import { makePermissionDeniedError } from './subtree-authz.ts';
import { makeCodedError, makeInvalidParams } from './handler-context.ts';
import {
  CONTEXT_EMBEDDINGS_DDL,
  FTS5_LEXICAL_V2_DDL,
  SEARCH_GRAPH_DDL,
  hasTable,
  purgeDeletedRequestMaxIssueInTx,
  recordDeletedIssueMax,
  recordDeletedRequestMaxInTx,
  upsertKernelMeta,
} from '../../store/schema.ts';
import { indexMessageMetaInTx, resetSearchIndexStmtCache } from '../../store/search-index-writer.ts';
import type { GroupCommitTx } from '../../store/group-commit.ts';
import { isSqliteFullError, type KernelDb } from '../../store/db.ts';
import {
  beginWorkspaceStaging,
  canonicalizeExistingRootPrefix,
  fsyncDirBestEffort,
  reconcileWorkspaceStaging,
} from '../../store/workspace-staging.ts';
import type { HistoryDeletion, WorkspaceReset } from '../types.ts';

// SQLite CASE short-circuits even when legacy rows contain malformed JSON.
const safeMeta = "CASE WHEN json_valid(meta) THEN meta ELSE '{}' END";
const protectedMessage = `(role='system' OR kind='compact' OR
  coalesce(json_extract(${safeMeta}, '$.systemPin'), 0)=1)`;

function sameWorkspace(a: string, b: string) {
  if (a === ':memory:' || b === ':memory:') return a === b;
  return path.resolve(a) === path.resolve(b);
}

// Match the coordinator used to provision the issue directory. Never take
// deletion paths from issue text, attachment records or the RPC caller.
function stageDeliverables(db: KernelDb, tx: GroupCommitTx, key: string) {
  const coordinator = db.raw.prepare(`SELECT work_dir FROM actors
    WHERE kind='root' AND trim(work_dir)<>''
    ORDER BY updated_at DESC LIMIT 1`).get();
  const managed = db.reportWorkspace();
  const workDir = coordinator?.work_dir;
  const purgeManaged = managed && stageReportDirectory(managed, tx, key);
  const purgeLocal = typeof workDir === 'string' && path.isAbsolute(workDir) && !isGitWorkspace(workDir)
    && stageReportDirectory(workDir, tx, key);
  if (!purgeManaged && !purgeLocal) return;
  return () => {
    try { if (purgeManaged) purgeManaged(); }
    finally { if (purgeLocal) purgeLocal(); }
  };
}

function stageReportDirectory(workDir: string, tx: GroupCommitTx, key: string) {
  const canonWorkDir = canonicalizeExistingRootPrefix(workDir);
  if (!fs.lstatSync(canonWorkDir, { throwIfNoEntry: false })?.isDirectory()) return;
  const parsed = parseIssueDeliverablesDirPath(path.join(fs.realpathSync(canonWorkDir), 'deliverables', key));
  if (!parsed) return;
  const { deliverablesDir: root, issueDir: target } = parsed;
  if (!fs.lstatSync(root, { throwIfNoEntry: false })?.isDirectory() || fs.realpathSync(root) !== root) return;
  const stat = fs.lstatSync(target, { throwIfNoEntry: false });
  if (!stat) return;
  if (!stat.isSymbolicLink() && fs.realpathSync(target) !== target) return;
  return stageDirectory(tx, target);
}

function stageDirectory(tx: GroupCommitTx, target: string) {
  const root = path.dirname(target);
  // A sibling write can roll the whole batch back. Move the entry itself
  // (including a leaf symlink) and only recurse once SQLite has committed.
  if (!tx.onRollback) throw new Error('Issue deletion requires rollback support');
  const staging = fs.mkdtempSync(path.join(root, '.delete-'));
  const moved = path.join(staging, path.basename(target));
  try {
    fs.renameSync(target, moved);
  } catch (err) {
    fs.rmdirSync(staging);
    throw err;
  }
  function verifyStaging() {
    if (fs.realpathSync(staging) !== staging) throw new Error('Staging directory changed during deletion');
  }
  tx.onRollback(() => {
    verifyStaging();
    if (fs.lstatSync(moved, { throwIfNoEntry: false })) {
      fs.renameSync(moved, target);
    }
    fs.rmdirSync(staging);
  });
  return () => {
    verifyStaging();
    fs.rmSync(staging, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    fsyncDirBestEffort(root);
  };
}

export interface HistoryDeleteReconcileResult {
  restoredDeliverablesDirs: number;
  purgedDeliverablesStagingDirs: number;
  skippedConflicts: number;
  errors: string[];
}

function isSafeSingleSegment(name: string): boolean {
  return Boolean(name) && name !== '.' && name !== '..' && !name.includes('/') && !name.includes('\\');
}

function resolveRealSafeDir(dirPath: string): string | null {
  assertNotProdResourceInTest(dirPath, 'data_dir');
  try {
    const st = fs.lstatSync(dirPath, { throwIfNoEntry: false });
    if (!st || st.isSymbolicLink() || !st.isDirectory()) return null;
    return fs.realpathSync(dirPath);
  } catch {
    return null;
  }
}

function resolveHistoryDirs(dbPath: string, dirs?: Pick<WorkspaceReset, 'uploadsDir' | 'attachmentsDir'>) {
  const fileBacked = Boolean(dbPath && !dbPath.startsWith(':') && !dbPath.startsWith('file:'));
  const uploadsDir = fileBacked || dirs?.uploadsDir
    ? resolveUploadDir({ dbPath, uploadsDir: dirs?.uploadsDir }) : null;
  const attachmentsDir = fileBacked || dirs?.attachmentsDir
    ? resolveAttachmentsDir({ dbPath, attachmentsDir: dirs?.attachmentsDir }) : null;
  // KernelServer can pass inherited defaults as explicit paths. Protect
  // destructive operations even in a child that lost its test markers.
  if (uploadsDir) assertRuntimeResource(uploadsDir, 'data_dir', 'server');
  if (attachmentsDir) assertRuntimeResource(attachmentsDir, 'data_dir', 'server');
  return { fileBacked, uploadsDir, attachmentsDir };
}

/**
 * Startup crash-recovery & sweep for `history.delete` `.delete-*` staging directories:
 * - Pre-commit crash (issue still exists in SQLite): restores staged deliverables
 *   directories back to their canonical path.
 * - Post-commit crash (issue deleted from SQLite): purges orphaned `.delete-*`
 *   directories completely.
 */
export function reconcileHistoryDeleteStaging(
  db: KernelDb,
  opts?: { deliverablesRoots?: readonly string[]; uploadsDir?: string; attachmentsDir?: string },
): HistoryDeleteReconcileResult {
  const { uploadsDir, attachmentsDir } = resolveHistoryDirs(db.dbPath, opts);
  const result: HistoryDeleteReconcileResult = {
    restoredDeliverablesDirs: 0,
    purgedDeliverablesStagingDirs: 0,
    skippedConflicts: 0,
    errors: reconcileWorkspaceStaging(db, 'delete-reset'),
  };

  const sql = db.raw;
  const stmtHasIssue = sql.prepare('SELECT 1 FROM issues WHERE id = ?');

  // Older resets staged uploads without a journal. Only these legacy
  // directories need a history-presence fallback for the commit boundary.
  const hasHistory = ['issues', 'inbox', 'messages_meta', 'deliverables']
    .some(table => sql.prepare('SELECT 1 FROM ' + table + ' LIMIT 1').get());
  const reconcileRoot = (rootPath: string, kind: 'deliverables' | 'uploads' | 'attachments') => {
    const realRoot = resolveRealSafeDir(rootPath);
    if (!realRoot) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(realRoot, { withFileTypes: true });
    } catch (err) {
      result.errors.push(`scan(${realRoot}): ${err instanceof Error ? err.message : String(err)}`);
      return;
    }

    for (const entry of entries) {
      // Journal-owned reset directories must never be interpreted as issue deletions.
      if (!entry.name.startsWith('.delete-') || entry.name.startsWith('.delete-reset-')) continue;
      const stagingPath = path.join(realRoot, entry.name);
      try {
        const st = fs.lstatSync(stagingPath, { throwIfNoEntry: false });
        if (!st || st.isSymbolicLink() || !st.isDirectory()) continue;
        if (fs.realpathSync(stagingPath) !== stagingPath) continue;

        const children = fs.readdirSync(stagingPath);
        if (children.length === 0) {
          fs.rmdirSync(stagingPath);
          if (kind === 'deliverables') result.purgedDeliverablesStagingDirs += 1;
          continue;
        }

        let hasConflict = false;
        for (const childName of children) {
          if (!isSafeSingleSegment(childName) || (kind === 'uploads' && !['files', 'images'].includes(childName))
              || (kind === 'attachments' && childName.startsWith('.'))) {
            hasConflict = true;
            result.skippedConflicts += 1;
            continue;
          }
          const childPath = path.join(stagingPath, childName);
          const survives =
            kind === 'deliverables'
              ? ISSUE_DELIVERABLES_ID_RE.test(childName) && Boolean(stmtHasIssue.get(childName))
              : hasHistory;

          if (survives) {
            const targetPath = path.join(realRoot, childName);
            if (fs.lstatSync(targetPath, { throwIfNoEntry: false })) {
              hasConflict = true;
              result.skippedConflicts += 1;
            } else {
              fs.renameSync(childPath, targetPath);
              if (kind === 'deliverables') result.restoredDeliverablesDirs += 1;
            }
          } else {
            fs.rmSync(childPath, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
          }
        }

        if (!hasConflict) {
          fs.rmSync(stagingPath, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
          if (kind === 'deliverables') result.purgedDeliverablesStagingDirs += 1;
        }
      } catch (err) {
        result.errors.push(`staging(${stagingPath}): ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  };

  if (uploadsDir) reconcileRoot(uploadsDir, 'uploads');
  if (attachmentsDir) reconcileRoot(attachmentsDir, 'attachments');

  const delivRoots = new Set<string>();
  const actorRows = sql
    .prepare(`SELECT DISTINCT work_dir FROM actors WHERE kind = 'root' AND trim(work_dir) <> ''`)
    .all() as Array<{ work_dir: string }>;
  const managed = db.reportWorkspace();
  if (managed) actorRows.push({ work_dir: managed });
  for (const row of actorRows) {
    if (typeof row.work_dir !== 'string' || !path.isAbsolute(row.work_dir)) continue;
    const realWorkDir = resolveRealSafeDir(row.work_dir);
    if (!realWorkDir || isGitWorkspace(realWorkDir)) continue;
    const delivRoot = resolveRealSafeDir(path.join(realWorkDir, 'deliverables'));
    if (delivRoot) delivRoots.add(delivRoot);
  }
  if (opts?.deliverablesRoots) {
    for (const raw of opts.deliverablesRoots) {
      if (typeof raw !== 'string' || !path.isAbsolute(raw)) continue;
      const realRoot = resolveRealSafeDir(raw);
      if (realRoot) delivRoots.add(realRoot);
    }
  }
  for (const root of delivRoots) {
    reconcileRoot(root, 'deliverables');
  }

  return result;
}

// Called inside the kernel write queue transaction. Base-table DELETE triggers
// maintain lexical FTS, graph and embedding indexes.
export function deleteHistory(
  db: KernelDb, input: HistoryDeletion, tx: GroupCommitTx,
  _vaultDir?: string | null,
): boolean | (() => boolean) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return false;
  const { kind, key } = input;
  if (input.confirm !== true || typeof input.workspace !== 'string' || !input.workspace.trim() ||
      !sameWorkspace(input.workspace, db.dbPath) || typeof key !== 'string' || !key.trim()) {
    return false;
  }
  const sql = db.raw;
  // A reset earlier in this write batch can reuse the key at the same path.
  if (input.dbEpoch !== undefined && input.dbEpoch !== sql.prepare("SELECT val FROM kernel_meta WHERE key='db_epoch'").get()?.val) {
    throw makeCodedError('DB_EPOCH_MISMATCH', 'Workspace changed. Reload before deleting history.');
  }
  const now = Date.now();
  const isIssueDelete = kind === 'issue';
  function tombstone(type: 'issue' | 'inbox' | 'message' | 'issue_dep' | 'wait', id: string) {
    sql.prepare('DELETE FROM sync_actions WHERE entity_type=? AND entity_id=?').run(type, id);
    db.appendSyncAction(type, id, 'delete', {});
  }
  function removeInbox(seq: number) {
    // Capture only the direct chat association before removing both pieces of
    // evidence. Without it the surviving answer looks like unpublished work.
    const direct = !isIssueDelete && sql.prepare(`SELECT actor_id, turn_id FROM (${DIRECT_WORKER_TURNS_SQL})
      WHERE seq=? AND id='inbox:'||actor_id||':'||seq`).get(seq);
    const inbox = isIssueDelete
      ? sql.prepare(`DELETE FROM inbox WHERE seq=? RETURNING target_actor_id,sender_id,created_at,
          CASE WHEN json_valid(payload) THEN coalesce(payload ->> '$.text',payload ->> '$.body') END AS body,
          CASE WHEN json_valid(payload) THEN payload ->> '$.turnId' END AS turn_id`).get(seq)
      : sql.prepare(`DELETE FROM inbox WHERE seq=? RETURNING target_actor_id,sender_id,ref_id,kind,created_at,
          CASE WHEN json_valid(payload) THEN coalesce(payload ->> '$.text',payload ->> '$.body') END AS body,
          CASE WHEN json_valid(payload) THEN payload ->> '$.turnId' END AS turn_id,
          CASE WHEN json_valid(payload) THEN coalesce(payload ->> '$.issueId',payload ->> '$.issue',payload ->> '$.about') END AS payload_issue_id,
          CASE WHEN json_valid(payload) THEN lower(trim(CAST(payload ->> '$.signal' AS TEXT))) END AS payload_signal,
          CASE WHEN json_valid(payload) THEN
            coalesce(json_extract(payload,'$.needsReply'),json_extract(payload,'$.needs_reply'),0) IN (1,'1','true')
          END AS payload_needs_reply,
          CASE WHEN json_valid(payload) THEN
            coalesce(json_extract(payload,'$.cc'),0) IN (1,'1','true')
          END AS payload_is_cc`).get(seq);
    if (!inbox) return false;
    if (inbox.sender_id === 'user' && readDiscoveryProjects(sql, String(inbox.target_actor_id))?.seq === seq) {
      sql.prepare('DELETE FROM kernel_meta WHERE key = ?').run(DISCOVERY_PROJECTS_KEY);
    }
    if (inbox.target_actor_id === 'user' && typeof inbox.body === 'string' && inbox.body.trim()) {
      removeReply(inbox.sender_id as string, inbox.body, Number(inbox.created_at), inbox.turn_id as string | null);
    }
    // Both runner paths persist drained input under this deterministic ID.
    const mirror = 'inbox:' + inbox.target_actor_id + ':' + seq;
    const copy = sql.prepare(`SELECT meta FROM messages_meta WHERE id=? AND actor_id=?
      AND role='user' AND NOT ${protectedMessage} AND json_extract(${safeMeta},'$.inboxSeq')=?`).get(mirror, inbox.target_actor_id, seq);
    if (copy) {
      if (direct) {
        sql.prepare(`UPDATE messages_meta SET meta=json_insert(${safeMeta}, '$.directReply', json('true'))
          WHERE actor_id=? AND turn_id=? AND role='assistant' AND kind IN ('assistant','delegate')`)
          .run(direct.actor_id, direct.turn_id);
      }
      if (JSON.parse(String(copy.meta)).midTurnInjected) removeInjectedText(mirror);
      removeMessage(mirror);
    }
    sql.prepare('DELETE FROM turn_attempt_inbox WHERE inbox_seq=?').run(seq);
    const hasOwnerRequests = !isIssueDelete && hasTable(sql, 'owner_requests');
    const deletedReq = isIssueDelete
      ? (sql.prepare('DELETE FROM owner_requests WHERE inbox_seq=?').run(seq), undefined)
      : hasOwnerRequests
        ? (sql
            .prepare('DELETE FROM owner_requests WHERE inbox_seq=? RETURNING issue_id, request_num, resolved_at')
            .get(seq) as { issue_id: string; request_num: number; resolved_at: number | null } | undefined)
        : undefined;
    if (isIssueDelete || hasOwnerRequests) {
      sql.prepare('UPDATE owner_requests SET resolved_source_seq=NULL WHERE resolved_source_seq=?').run(seq);
    }
    sql.prepare('DELETE FROM issue_close_events WHERE inbox_seq=?').run(seq);
    sql.prepare('DELETE FROM deliverables WHERE message_id=?').run('inbox:' + seq);
    tombstone('inbox', String(seq));
    if (isIssueDelete) return true;

    const rawFallbackIssueId =
      typeof inbox.ref_id === 'string' && inbox.ref_id.trim()
        ? inbox.ref_id.trim()
        : typeof inbox.payload_issue_id === 'string' && inbox.payload_issue_id.trim()
          ? inbox.payload_issue_id.trim()
          : null;
    const normalizedFallbackIssueId =
      rawFallbackIssueId && /^i\d+$/i.test(rawFallbackIssueId)
        ? rawFallbackIssueId.toUpperCase()
        : rawFallbackIssueId;
    const affectedIssueId = deletedReq?.issue_id ?? normalizedFallbackIssueId;
    const wasLegacyDecisionInbox =
      !deletedReq &&
      inbox.target_actor_id === 'user' &&
      Number(inbox.payload_is_cc ?? 0) !== 1 &&
      (inbox.kind === 'issue.request' ||
        inbox.payload_signal === 'needs_decision' ||
        Number(inbox.payload_needs_reply ?? 0) === 1);

    if (affectedIssueId) {
      if (deletedReq) {
        recordDeletedRequestMaxInTx(sql, deletedReq.issue_id, Number(deletedReq.request_num), now);
      }
      const removedOpenDecision =
        (deletedReq !== undefined && (deletedReq.resolved_at === null || deletedReq.resolved_at === undefined)) ||
        wasLegacyDecisionInbox;
      let clearedSignal = false;
      if (removedOpenDecision) {
        const hasRemainingOpenReq =
          hasOwnerRequests &&
          Boolean(
            sql
              .prepare(
                `SELECT 1
                 FROM owner_requests r
                 LEFT JOIN inbox ib ON ib.seq = r.inbox_seq
                 WHERE r.issue_id = ?
                   AND r.resolved_at IS NULL
                   AND (ib.seq IS NULL OR ${deliveredInboxSqlPredicate('ib')})
                 LIMIT 1`,
              )
              .get(affectedIssueId, now),
          );
        const hasRemainingLegacyAsk =
          wasLegacyDecisionInbox &&
          Boolean(
            sql
              .prepare(
                `SELECT 1
                 FROM inbox ib2
                 WHERE ib2.ref_id = ?
                   AND ib2.target_actor_id = 'user'
                   AND ${deliveredInboxSqlPredicate('ib2')}
                   ${hasOwnerRequests ? 'AND NOT EXISTS (SELECT 1 FROM owner_requests r2 WHERE r2.inbox_seq = ib2.seq)' : ''}
                   AND (
                     ib2.kind = 'issue.request'
                     OR (
                       json_valid(ib2.payload)
                       AND COALESCE(json_extract(ib2.payload, '$.cc'), 0) NOT IN (1, '1', 'true')
                       AND (
                         LOWER(TRIM(CAST(json_extract(ib2.payload, '$.signal') AS TEXT))) = 'needs_decision'
                         OR COALESCE(json_extract(ib2.payload, '$.needsReply'), json_extract(ib2.payload, '$.needs_reply'), 0) IN (1, '1', 'true')
                       )
                     )
                   )
                 LIMIT 1`,
              )
              .get(affectedIssueId, now),
          );
        if (!hasRemainingOpenReq && !hasRemainingLegacyAsk) {
          const upd = sql
            .prepare(
              `UPDATE issues
               SET owner_signal = 'quiet', updated_at = MAX(updated_at, ?)
               WHERE id = ?
                 AND owner_signal = 'needs_decision'
                 AND status NOT IN ('done', 'cancelled')`,
            )
            .run(now, affectedIssueId);
          clearedSignal = Number(upd.changes ?? 0) > 0;
        }
      }
      if (deletedReq || clearedSignal) {
        db.appendSyncAction(
          'issue',
          affectedIssueId,
          'event',
          {
            op: 'owner_requests_deleted',
            id: affectedIssueId,
            updatedAt: now,
            touchOnly: true,
            ...(clearedSignal ? { ownerSignal: 'quiet' } : {}),
          },
          now,
        );
      }
    }
    return true;
  }
  function removeReply(actor: string, body: string, at: number, turn: string | null) {
    // Boundary outputs share a timestamp. A separate inbox.post can precede
    // settlement, so also consider the sender's execution covering the post.
    const query = `SELECT id,kind,summary,${safeMeta} AS data FROM messages_meta
      WHERE actor_id=? AND role='assistant' AND kind IN ('assistant','message','delegate')
        AND NOT ${protectedMessage} AND (summary=? OR instr(meta,'"toolCalls"')>0)`;
    function findReplies(condition: string, ...args: (string | number | null)[]) {
      return sql.prepare(query + ' AND ' + condition).all(actor, body, ...args).flatMap(row => {
        const meta = JSON.parse(String(row.data));
        const posts = Array.isArray(meta?.toolCalls) ? meta.toolCalls.filter(
          (call: {tool?: string; args?: {to?: string; body?: string}}) =>
            call?.tool === 'post' && call.args?.body === body && typeof call.args.to === 'string' && call.args.to.trim() === 'user') : [];
        return row.summary === body || posts.length ? [{ row, meta, posts }] : [];
      });
    }
    let candidates = findReplies(`created_at=? AND
      (? IS NULL OR coalesce(turn_id,json_extract(${safeMeta},'$.turnId'))=?)`, at, turn, turn);
    if (!candidates.length) {
      candidates = turn ? findReplies('turn_id=?', turn) :
        findReplies(`turn_id IN (SELECT turn_id FROM turn_attempts
          WHERE actor_id=? AND started_at<=? AND (settled_at IS NULL OR settled_at>=?))`, actor, at, at);
    }
    if (candidates.length !== 1) return;
    const { row, meta, posts } = candidates[0]!;
    const id = String(row.id);
    if (!meta?.toolCalls?.length) {
      removeMessage(id);
      return;
    }
    // Keep call IDs paired with their tool results and preserve sibling calls.
    for (const post of posts) post.args.body = '[deleted]';
    const summary = row.summary === body ? '[deleted]' : String(row.summary);
    const serialized = JSON.stringify(meta);
    sql.prepare('UPDATE messages_meta SET summary=?, meta=? WHERE id=?').run(summary, serialized, id);
    indexMessageMetaInTx(sql, { id, role: 'assistant', kind: String(row.kind), actorId: actor, summary, meta: serialized });
  }
  // Mid-turn inputs are also embedded in a tool result. Retain the tool output
  // and the other updates in the same batch.
  function removeInjectedText(mirror: string) {
    const tools = sql.prepare(`SELECT id,actor_id,role,kind,summary,meta FROM messages_meta
      WHERE NOT ${protectedMessage} AND instr(meta,'"midTurnUserUpdates"')>0 AND EXISTS
      (SELECT 1 FROM json_each(${safeMeta},'$.midTurnUserUpdates') WHERE CASE WHEN type='object' THEN value ->> '$.id' END=?)`).all(mirror);
    for (const tool of tools) {
      const meta = JSON.parse(String(tool.meta));
      let summary = String(tool.summary);
      meta.midTurnUserUpdates = meta.midTurnUserUpdates.filter((update: {id: string; text: string}) => {
        if (update.id !== mirror) return true;
        const at = summary.lastIndexOf(update.text);
        if (at >= 0) summary = summary.slice(0, at) + '[deleted]' + summary.slice(at + update.text.length);
        return false;
      });
      const serialized = JSON.stringify(meta);
      sql.prepare('UPDATE messages_meta SET summary=?, meta=? WHERE id=?').run(summary, serialized, tool.id);
      indexMessageMetaInTx(sql, { id: String(tool.id), role: String(tool.role), kind: String(tool.kind),
        actorId: String(tool.actor_id), summary, meta: serialized });
    }
  }
  // Keep a full issue-sized delete in one base-table batch. The trace cleanup
  // below has its own smaller variable-limit chunks because each message can
  // contribute both a persisted trace and a synthetic steps trace.
  const MESSAGE_DELETE_BATCH_SIZE = 800;
  const TRACE_DELETE_BATCH_SIZE = 400;
  const SYNC_INSERT_BATCH_SIZE = 180;
  function removeMessages(rawIds: string[]): number {
    if (rawIds.length === 0) return 0;
    const uniqueIds = Array.from(new Set(rawIds));
    let removed = 0;
    for (let offset = 0; offset < uniqueIds.length; offset += MESSAGE_DELETE_BATCH_SIZE) {
      const chunk = uniqueIds.slice(offset, offset + MESSAGE_DELETE_BATCH_SIZE);
      const chunkPh = chunk.map(() => '?').join(',');
      const rows = sql.prepare(
        `SELECT id, trace_id, cost_cents FROM messages_meta WHERE id IN (${chunkPh}) AND NOT ${protectedMessage}`,
      ).all(...chunk) as Array<{ id: string; trace_id: string | null; cost_cents: number }>;
      if (rows.length === 0) continue;
      const matchedIds = rows.map((r) => String(r.id));
      const matchedPh = matchedIds.map(() => '?').join(',');
      for (const row of rows) {
        if (Number(row.cost_cents ?? 0) > 0) preserveMessageSpend(sql, String(row.id));
      }
      sql.prepare(`DELETE FROM messages_meta WHERE id IN (${matchedPh})`).run(...matchedIds);
      // Keep the side lookup compact without paying a per-row delete trigger.
      sql.prepare(`DELETE FROM message_issue_refs WHERE message_id IN (${matchedPh})`).run(...matchedIds);
      sql.prepare(`DELETE FROM deliverables WHERE message_id IN (${matchedPh})`).run(...matchedIds);
      sql.prepare(`DELETE FROM view_entries WHERE entry_id IN (${matchedPh})`).run(...matchedIds);
      // Drop only unshared trace references. The CAS collector owns blob disposal.
      // Split OR into two NOT EXISTS clauses so SQLite uses idx_view_entries_trace_id
      // and idx_view_entries_entry_id without scanning view_entries.
      const traceCandidates: string[] = [];
      const seenTraces = new Set<string>();
      for (const row of rows) {
        if (typeof row.trace_id === 'string' && row.trace_id && !seenTraces.has(row.trace_id)) {
          seenTraces.add(row.trace_id);
          traceCandidates.push(row.trace_id);
        }
        const stepsId = 'steps:' + String(row.id);
        if (!seenTraces.has(stepsId)) {
          seenTraces.add(stepsId);
          traceCandidates.push(stepsId);
        }
      }
      if (traceCandidates.length > 0) {
        for (let traceOffset = 0; traceOffset < traceCandidates.length; traceOffset += TRACE_DELETE_BATCH_SIZE) {
          const traceChunk = traceCandidates.slice(traceOffset, traceOffset + TRACE_DELETE_BATCH_SIZE);
          const tracePh = traceChunk.map(() => '?').join(',');
          sql.prepare(`DELETE FROM trace_index WHERE id IN (${tracePh})
            AND NOT EXISTS (SELECT 1 FROM messages_meta WHERE trace_id=trace_index.id)
            AND NOT EXISTS (SELECT 1 FROM view_entries WHERE trace_id IS NOT NULL AND trace_id=trace_index.id)
            AND NOT EXISTS (SELECT 1 FROM view_entries WHERE entry_id=trace_index.id)`)
            .run(...traceChunk);
        }
      }
      sql.prepare(`DELETE FROM search_edges WHERE src_kind='message' AND src_id IN (${matchedPh})`).run(...matchedIds);
      sql.prepare(`DELETE FROM search_edges WHERE dst_kind='message' AND dst_id IN (${matchedPh})`).run(...matchedIds);
      sql.prepare(`DELETE FROM sync_actions WHERE entity_type='message' AND entity_id IN (${matchedPh})`).run(...matchedIds);
      // Preserve one delete action per message while avoiding 500 individual
      // prepare/run calls on the hot path.
      for (let syncOffset = 0; syncOffset < matchedIds.length; syncOffset += SYNC_INSERT_BATCH_SIZE) {
        const syncChunk = matchedIds.slice(syncOffset, syncOffset + SYNC_INSERT_BATCH_SIZE);
        const syncValues = syncChunk.map(() => '(?, ?, ?, ?, ?)').join(',');
        const syncParams = syncChunk.flatMap((id) => [now, 'message', id, 'delete', '{}']);
        sql.prepare(`INSERT INTO sync_actions (ts, entity_type, entity_id, op, payload) VALUES ${syncValues}`)
          .run(...syncParams);
      }
      removed += matchedIds.length;
    }
    return removed;
  }
  function removeMessage(id: string) {
    return removeMessages([id]) > 0;
  }
  if (kind === 'inbox') return /^[1-9]\d*$/.test(key) && Number.isSafeInteger(Number(key)) && removeInbox(Number(key));
  if (kind === 'message') {
    if (sql.prepare(`SELECT 1 FROM messages_meta WHERE id=? AND ${protectedMessage}`).get(key)) {
      throw makePermissionDeniedError('System messages, compact summaries and pinned notes are protected');
    }
    const source = sql.prepare(`SELECT i.seq FROM inbox i JOIN messages_meta m
      ON i.seq=json_extract(${safeMeta},'$.inboxSeq') AND i.target_actor_id=m.actor_id
      WHERE m.id=? AND m.role='user' AND m.id='inbox:'||m.actor_id||':'||i.seq`).get(key);
    return source ? removeInbox(Number(source.seq)) : removeMessage(key);
  }
  if (kind !== 'issue' || !ISSUE_DELIVERABLES_ID_RE.test(key)) return false;
  const issue = sql.prepare('SELECT num FROM issues WHERE id=?').get(key);
  if (!issue) return false;

  recordDeletedIssueMax(sql, Number(issue.num));
  purgeDeletedRequestMaxIssueInTx(sql, key, now);
  const inbox = sql.prepare(`SELECT seq FROM inbox WHERE ref_id=? OR
    (ref_id IS NULL AND CASE WHEN json_valid(payload) THEN
      coalesce(payload ->> '$.issueId',payload ->> '$.issue',payload ->> '$.about') END=?)`).all(key, key);
  for (const row of inbox) removeInbox(Number(row.seq));
  const messages = sql.prepare(`SELECT m.id FROM message_issue_refs r
    JOIN messages_meta m ON m.id = r.message_id
    WHERE r.issue_id=? AND NOT ${protectedMessage}`).all(key);
  removeMessages(messages.map((row) => String(row.id)));

  sql.prepare("DELETE FROM deliverables WHERE source_kind='issue' AND source_id=?").run(key);
  const waits = sql.prepare("DELETE FROM actor_waits WHERE wait_kind='issue' AND target_id=? RETURNING id").all(key);
  for (const wait of waits) tombstone('wait', String(wait.id));
  for (const actor of sql.prepare('UPDATE actors SET issue_id=NULL WHERE issue_id=? RETURNING id').all(key)) {
    db.appendSyncAction('actor', String(actor.id), 'upsert', { issueId: null });
  }
  for (const child of sql.prepare('UPDATE issues SET parent_id=NULL WHERE parent_id=? RETURNING id').all(key)) {
    db.appendSyncAction('issue', String(child.id), 'upsert', { parentId: null });
  }
  const deps = sql.prepare(`DELETE FROM issue_deps WHERE issue_id=? OR blocked_by_id=?
    RETURNING issue_id,blocked_by_id`).all(key, key);
  for (const dep of deps) tombstone('issue_dep', dep.issue_id + ':' + dep.blocked_by_id);
  for (const table of ['actor_issues', 'owner_requests', 'issue_close_events', 'owner_issue_state', 'cancelled_chat_inputs']) {
    sql.prepare(`DELETE FROM ${table} WHERE issue_id=?`).run(key);
  }
  sql.prepare('DELETE FROM issues WHERE id=?').run(key);
  tombstone('issue', key);
  const purgeReports = stageDeliverables(db, tx, key);
  if (!purgeReports) return true;
  return () => {
    db.syncWal?.();
    purgeReports();
    return true;
  };
}

const CAS_SHARD_DIR_RE = /^[0-9a-f]{2}$/;
const MAX_TRACE_SCAN_DEPTH = 4;

const RESET_HISTORY_TABLES = [
  'owner_requests',
  'owner_issue_state',
  'issue_close_events',
  'issue_deps',
  'deliverables',
  'deliverables_meta',
  'actor_issues',
  'actor_waits',
  'cancelled_chat_inputs',
  'workspace_budget_reservations',
  'turn_attempt_takes',
  'turn_attempt_inbox',
  'turn_attempts',
  'soon_batches',
  'soon_load',
  'boundary_batches',
  'view_entries',
  'inbox',
  'messages_meta',
  'trace_annotations',
  'trace_context_refs',
  'trace_index',
  'issues',
  'api_spend',
  'provider_spend_accounting',
  'worktree_leases',
  'release_turn_outcomes',
  'sync_actions',
  'search_edges',
  'search_temporal',
  'context_embeddings',
] as const;

const RESET_KERNEL_META_KEYS = [
  'deleted_issue_max',
  'deleted_request_max',
  DISCOVERY_PROJECTS_KEY,
  ...AUTOPILOT_HISTORY_KEYS,
  'discovery_hint_state',
  'discovery_trigger_shadow',
  'next_note_num',
  'dream_git_state',
] as const;

export interface WorkspaceResetOutcome {
  issues: number;
  messages: number;
  purge?: () => void;
}

const RESET_DERIVED_DELETE_TRIGGERS = [
  'trg_issues_fts_v2_ad',
  'trg_inbox_fts_v2_ad',
  'trg_messages_meta_fts_v2_ad',
  'trg_deliverables_fts_v3_ad',
  'trg_issues_search_graph_ad',
  'trg_issue_deps_search_graph_ad',
  'trg_messages_meta_search_graph_ad',
  'trg_deliverables_search_graph_ad',
  'trg_inbox_search_graph_ad',
  'trg_issues_context_embeddings_ad',
  'trg_messages_meta_context_embeddings_ad',
  'trg_inbox_context_embeddings_ad',
  'trg_deliverables_context_embeddings_ad',
] as const;

const RESET_DERIVED_FTS_TABLES = [
  'issues_fts_v2',
  'inbox_fts_v2',
  'messages_meta_fts_v2',
  'deliverables_fts_v3',
] as const;

function applyResetTailMutationsInTx(sql: KernelDb['raw'], now: number): void {
  if (hasTable(sql, 'sqlite_sequence')) {
    sql
      .prepare(
        `DELETE FROM sqlite_sequence
         WHERE name IN ('inbox', 'view_entries', 'sync_actions', 'issue_close_events', 'release_turn_outcomes')`,
      )
      .run();
  }

  sql.prepare("DELETE FROM actors WHERE kind != 'root'").run();
  // Workspace reset starts a new history epoch. The actors delete trigger is
  // intentionally retained for RetentionGc, but its historical spend snapshots
  // belong to the discarded epoch and must not survive the reset.
  if (hasTable(sql, 'actor_spend_tombstones')) {
    sql.prepare('DELETE FROM actor_spend_tombstones').run();
  }
  sql
    .prepare(
      `UPDATE actors
       SET status = 'idle',
           issue_id = NULL,
           status_line = NULL,
           hold_reason = NULL,
           spent_cents = 0,
           context_generation = context_generation + 1,
           updated_at = ?
       WHERE kind = 'root'`,
    )
    .run(now);

  if (hasTable(sql, 'kernel_meta')) {
    const ph = RESET_KERNEL_META_KEYS.map(() => '?').join(',');
    sql.prepare(`DELETE FROM kernel_meta WHERE key IN (${ph})`).run(...RESET_KERNEL_META_KEYS);
    upsertKernelMeta(sql, 'db_epoch', randomUUID(), now);
  }
}

function executeSqliteFullEscapeReset(
  db: KernelDb,
  staging: ReturnType<typeof beginWorkspaceStaging>,
  counts: { issues: number; messages: number },
): WorkspaceResetOutcome {
  const sql = db.raw;
  resetSearchIndexStmtCache(sql);

  try {
    const tr = sql.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get() as { busy?: number } | undefined;
    if (Number(tr?.busy ?? 0) !== 0) {
      sql.exec('PRAGMA wal_checkpoint(RESTART)');
    }
  } catch {
    // Best-effort pre-escape WAL space reclamation
  }

  const fkRow = sql.prepare('PRAGMA foreign_keys').get() as { foreign_keys?: number } | undefined;
  const restoreForeignKeys = Number(fkRow?.foreign_keys ?? 1) !== 0;

  const runClearPass = (): (() => void) | undefined => {
    sql.exec('BEGIN IMMEDIATE');
    let committed = false;
    try {
      for (const trg of RESET_DERIVED_DELETE_TRIGGERS) {
        sql.exec(`DROP TRIGGER IF EXISTS ${trg}`);
      }
      for (const fts of RESET_DERIVED_FTS_TABLES) {
        sql.exec(`DROP TABLE IF EXISTS ${fts}`);
      }
      for (const table of RESET_HISTORY_TABLES) {
        if (hasTable(sql, table)) {
          sql.prepare(`DELETE FROM ${table}`).run();
        }
      }
      applyResetTailMutationsInTx(sql, Date.now());
      sql.exec(FTS5_LEXICAL_V2_DDL);
      sql.exec(SEARCH_GRAPH_DDL);
      sql.exec(CONTEXT_EMBEDDINGS_DDL);
      const purge = staging.seal();
      sql.exec('COMMIT');
      committed = true;
      return purge;
    } finally {
      if (!committed && sql.isTransaction) {
        try {
          sql.exec('ROLLBACK');
        } catch {
          /* ignore */
        }
      }
    }
  };

  sql.exec('PRAGMA foreign_keys = OFF');
  let switchedToMemoryJournal = false;
  try {
    let purge: (() => void) | undefined;
    try {
      purge = runClearPass();
    } catch (tier1Err) {
      if (!isSqliteFullError(tier1Err)) throw tier1Err;
      // Tier 2 (0 free disk blocks & ungrowable WAL): overwrite existing DB pages in place
      // using an in-memory rollback journal when no external reader pins `-shm`, then restore WAL.
      const modeRow = sql.prepare('PRAGMA journal_mode = MEMORY').get() as { journal_mode?: string } | undefined;
      if (modeRow?.journal_mode?.toLowerCase() !== 'memory') {
        throw tier1Err;
      }
      switchedToMemoryJournal = true;
      purge = runClearPass();
    }
    resetSearchIndexStmtCache(sql);
    if (switchedToMemoryJournal) {
      return {
        issues: counts.issues,
        messages: counts.messages,
        purge: () => {
          try {
            purge?.();
          } finally {
            try {
              sql.exec('PRAGMA journal_mode = WAL');
            } catch {
              /* restored on next reopen if still low space */
            }
          }
        },
      };
    }
    try {
      sql.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    } catch {
      /* best-effort post-escape WAL shrink */
    }
    return { issues: counts.issues, messages: counts.messages, purge };
  } finally {
    resetSearchIndexStmtCache(sql);
    if (restoreForeignKeys) {
      try {
        sql.exec('PRAGMA foreign_keys = ON');
      } catch {
        /* ignore */
      }
    }
  }
}

function makeResetBusyError(message: string): Error & { code: string } {
  const err = new Error(message) as Error & { code: string };
  err.code = 'RESET_BUSY';
  return err;
}

/**
 * Atomically resets all workspace history (issues, inbox, messages,
 * spend/lease records, plaintext `.jsonl` traces, deliverables, uploads, and
 * attachments) while preserving the `root` actor's workspace/model
 * configuration, paired nodes, paired channel credentials (e.g.
 * `<dataDir>/vault/feishu/`), and external user source files. Refuses
 * fail-closed with `RESET_BUSY` if any actor, turn, or active
 * worktree lease is still running.
 */
export function resetWorkspaceHistory(
  db: KernelDb,
  input: WorkspaceReset,
  tx: GroupCommitTx,
  opts: {
    activeTurnCount?: number;
    vaultDir?: string | null;
    tracesDir?: string | null;
  } = {},
): WorkspaceResetOutcome {
  if (
    !input ||
    typeof input !== 'object' ||
    Array.isArray(input) ||
    input.confirm !== true ||
    typeof input.workspace !== 'string' ||
    !input.workspace.trim() ||
    !sameWorkspace(input.workspace, db.dbPath)
  ) {
    throw makeInvalidParams('history.reset requires confirm=true and matching workspace');
  }
  db.ensureSoloBatch?.();
  const sql = db.raw;
  if ((opts.activeTurnCount ?? 0) > 0) {
    throw makeResetBusyError('RESET_BUSY: cannot reset workspace while active turns are running');
  }
  if (sql.prepare("SELECT 1 FROM actors WHERE status = 'running' LIMIT 1").get()) {
    throw makeResetBusyError('RESET_BUSY: cannot reset workspace while actors are running');
  }
  if (
    hasTable(sql, 'turn_attempts') &&
    sql.prepare("SELECT 1 FROM turn_attempts WHERE status = 'running' LIMIT 1").get()
  ) {
    throw makeResetBusyError('RESET_BUSY: cannot reset workspace while turn attempts are running');
  }
  if (
    hasTable(sql, 'worktree_leases') &&
    sql.prepare("SELECT 1 FROM worktree_leases WHERE status IN ('active', 'waiting_node') LIMIT 1").get()
  ) {
    throw makeResetBusyError('RESET_BUSY: cannot reset workspace while worktree leases are active');
  }

  // Validate every file store before staging even the first report.
  const { fileBacked, uploadsDir, attachmentsDir } = resolveHistoryDirs(db.dbPath, input);
  const resolvedTracesDir =
    opts.tracesDir !== undefined
      ? opts.tracesDir
      : typeof input.tracesDir === 'string' && input.tracesDir.trim()
        ? input.tracesDir.trim()
        : fileBacked
          ? path.join(path.dirname(path.resolve(db.dbPath)), 'traces')
          : null;
  if (resolvedTracesDir?.trim()) assertRuntimeResource(resolvedTracesDir.trim(), 'data_dir', 'server');

  const issues = Number((sql.prepare('SELECT count(*) AS n FROM issues').get() as { n?: number } | undefined)?.n ?? 0);
  const inboxCount = Number((sql.prepare('SELECT count(*) AS n FROM inbox').get() as { n?: number } | undefined)?.n ?? 0);
  const metaCount = Number(
    (sql.prepare('SELECT count(*) AS n FROM messages_meta').get() as { n?: number } | undefined)?.n ?? 0,
  );
  const messages = inboxCount + metaCount;

  // Collect deliverables roots before deleting non-root actors.
  const delivRoots = new Set<string>();
  const managed = db.reportWorkspace();
  if (managed) {
    const realManaged = resolveRealSafeDir(path.join(managed, 'deliverables'));
    if (realManaged) delivRoots.add(realManaged);
  }
  const actorDirs = sql
    .prepare(`SELECT DISTINCT work_dir FROM actors WHERE kind = 'root' AND trim(work_dir) <> ''`)
    .all() as Array<{ work_dir: string }>;
  for (const row of actorDirs) {
    if (typeof row.work_dir !== 'string' || !path.isAbsolute(row.work_dir)) continue;
    const realWorkDir = validateExistingWritableMountDirSync(canonicalizeExistingRootPrefix(row.work_dir));
    if (!realWorkDir || isGitWorkspace(realWorkDir)) continue;
    const delivRoot = resolveRealSafeDir(path.join(realWorkDir, 'deliverables'));
    if (delivRoot) delivRoots.add(delivRoot);
  }

  if (!tx.onRollback) throw new Error('Workspace reset requires rollback support');
  const staging = beginWorkspaceStaging(db, 'delete-reset', hook => tx.onRollback!(hook));
  const stageEntry = (target: string) => {
    assertNotProdResourceInTest(target, 'path');
    fs.renameSync(target, staging.stagePath(target));
  };

  // Whole issue folders belong to Leaf. Elsewhere, mirror the exporter's
  // report filter without moving unrelated siblings or following symlinks.
  function stageReports(dir: string, relative = 'deliverables') {
    if (fs.realpathSync(dir) !== dir) throw new Error('Deliverables directory changed during reset');
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith('.')) continue;
      const target = path.join(dir, entry.name);
      const file = relative + '/' + entry.name;
      if (relative === 'deliverables' && ISSUE_DELIVERABLES_ID_RE.test(entry.name)) stageEntry(target);
      else if (entry.isDirectory()) stageReports(target, file);
      else if (entry.isFile() && isBackupReportPath(file)) stageEntry(target);
    }
  }
  for (const root of delivRoots) stageReports(root);

  // Stage plaintext `.jsonl` trace files under tracesDir without following symlinks
  // or descending into CAS hex shard directories / dotfiles (e.g. `.node-uploads.jsonl`).
  if (resolvedTracesDir && resolvedTracesDir.trim()) {
    const realTracesDir = resolveRealSafeDir(resolvedTracesDir.trim());
    if (realTracesDir) {
      const stageTraceJsonl = (dir: string, depth: number) => {
        if (fs.realpathSync(dir) !== dir) throw new Error('Traces directory changed during reset');
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          if (entry.name.startsWith('.') || !isSafeSingleSegment(entry.name)) continue;
          if (entry.isSymbolicLink()) continue;
          const target = path.join(dir, entry.name);
          if (entry.isDirectory()) {
            if (depth >= MAX_TRACE_SCAN_DEPTH) continue;
            if (depth === 0 && CAS_SHARD_DIR_RE.test(entry.name)) continue;
            const realSub = resolveRealSafeDir(target);
            if (realSub && path.dirname(realSub) === dir) {
              stageTraceJsonl(realSub, depth + 1);
            }
          } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.jsonl')) {
            const st = fs.lstatSync(target, { throwIfNoEntry: false });
            if (!st || st.isSymbolicLink() || !st.isFile()) continue;
            stageEntry(target);
          }
        }
      };
      stageTraceJsonl(realTracesDir, 0);
    }
  }

  // Stage chat uploads and legacy attachments so subsequent restore never hits filename conflicts.
  if (uploadsDir) {
    const realUploads = resolveRealSafeDir(canonicalizeExistingRootPrefix(uploadsDir));
    if (realUploads) {
      for (const sub of ['images', 'files'] as const) {
        const subDir = resolveRealSafeDir(path.join(realUploads, sub));
        if (subDir) stageEntry(subDir);
      }
    }
  }
  if (attachmentsDir) {
    const realAttachments = resolveRealSafeDir(canonicalizeExistingRootPrefix(attachmentsDir));
    if (realAttachments) {
      for (const entry of fs.readdirSync(realAttachments, { withFileTypes: true })) {
        if (entry.name.startsWith('.') || !isSafeSingleSegment(entry.name)) continue;
        stageEntry(path.join(realAttachments, entry.name));
      }
    }
  }

  // Register zero-allocation SQLITE_FULL escape hatch once all filesystem targets are safely staged.
  db.registerSqliteFullEscape?.(() =>
    executeSqliteFullEscapeReset(db, staging, { issues, messages }),
  );

  // Wipe workspace history tables atomically inside the single-writer transaction.
  for (const table of RESET_HISTORY_TABLES) {
    if (hasTable(sql, table)) {
      sql.prepare(`DELETE FROM ${table}`).run();
    }
  }
  applyResetTailMutationsInTx(sql, Date.now());

  return { issues, messages, purge: staging.seal() };
}
