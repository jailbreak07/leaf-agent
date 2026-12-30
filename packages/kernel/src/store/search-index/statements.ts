import { DatabaseSync } from 'node:sqlite';
import { tryPrepareStmt as tryPrepare } from '../schema.ts';
export type CachedSearchIndexStatements = ReturnType<typeof prepareSearchIndexStatements>;
const stmtCache = new WeakMap<DatabaseSync, CachedSearchIndexStatements>();

function prepareDeliverableV3Statements(db: DatabaseSync) {
  const v3Tbl = db
    .prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'deliverables_fts_v3' LIMIT 1`)
    .get() as { sql?: string } | undefined;
  const isContentlessV3 =
    typeof v3Tbl?.sql === 'string' && /content\s*=\s*['"]['"]/i.test(v3Tbl.sql);
  return {
    isContentlessV3,
    selDeliverableRowByRowid: tryPrepare(
      db,
      `SELECT rowid, source_kind, source_id, file_n, file_path, file_name, from_actor, title, content_mtime, content_hash, content_excerpt
       FROM deliverables WHERE rowid = ?`,
    ),
    delDeliverableFtsV3: tryPrepare(db, `DELETE FROM deliverables_fts_v3 WHERE rowid = ?`),
    insDeliverableFtsV3: tryPrepare(
      db,
      `INSERT INTO deliverables_fts_v3 (rowid, title, ref_or_path, issue_id, body) VALUES (?, ?, ?, ?, ?)`,
    ),
    selDeliverableFtsV3Exists: tryPrepare(db, `SELECT 1 AS ok FROM deliverables_fts_v3 WHERE rowid = ? LIMIT 1`),
    selDeliverableFtsV3TitleMatch: tryPrepare(
      db,
      `SELECT 1 AS ok FROM deliverables_fts_v3 WHERE rowid = ? AND deliverables_fts_v3 MATCH ? LIMIT 1`,
    ),
    selDeliverableFtsMeta: tryPrepare(db, `SELECT meta_sig FROM deliverables_fts_meta WHERE rowid = ? LIMIT 1`),
    upsertDeliverableFtsMeta: tryPrepare(
      db,
      `INSERT INTO deliverables_fts_meta (rowid, meta_sig) VALUES (?, ?)
       ON CONFLICT(rowid) DO UPDATE SET meta_sig = excluded.meta_sig`,
    ),
    selActiveDeliverablesByIssue: tryPrepare(
      db,
      `SELECT file_path FROM deliverables WHERE source_kind = 'issue' AND source_id = ? AND removed_from_source = 0`,
    ),
    selActiveDeliverableByPath: tryPrepare(
      db,
      `SELECT file_path FROM deliverables WHERE file_path = ? AND removed_from_source = 0 LIMIT 1`,
    ),
    selDeliverableFtsV3Body: isContentlessV3
      ? null
      : tryPrepare(db, `SELECT body FROM deliverables_fts_v3 WHERE rowid = ?`),
    selDeliverableContentMeta: tryPrepare(
      db,
      `SELECT content_mtime, content_hash, content_excerpt FROM deliverables WHERE rowid = ?`,
    ),
    updDeliverableContentMeta: tryPrepare(
      db,
      `UPDATE deliverables SET content_mtime = ?, content_hash = ?, content_excerpt = ? WHERE rowid = ?`,
    ),
    updDeliverableHashAndExcerpt: tryPrepare(
      db,
      `UPDATE deliverables SET content_hash = ?, content_excerpt = ? WHERE rowid = ?`,
    ),
    updDeliverableSiblingsHashAndExcerpt: tryPrepare(
      db,
      `UPDATE deliverables SET content_hash = ?, content_excerpt = ? WHERE file_path = ? AND rowid != ?`,
    ),
  };
}

function prepareSearchGraphStatements(db: DatabaseSync) {
  return {
    selIssueGraphMeta: tryPrepare(
      db,
      `SELECT parent_id, status, created_at, updated_at, meta FROM issues WHERE rowid = ?`,
    ),
    selInboxGraphMeta: tryPrepare(
      db,
      `SELECT created_at FROM inbox WHERE seq = ?`,
    ),
    selMessageGraphMeta: tryPrepare(
      db,
      `SELECT created_at FROM messages_meta WHERE rowid = ?`,
    ),
    selDeliverableGraphMeta: tryPrepare(
      db,
      `SELECT at, removed_from_source, content_excerpt FROM deliverables WHERE rowid = ?`,
    ),
    selExistingSrcEdgeValidAt: tryPrepare(
      db,
      `SELECT dst_kind, dst_id, edge_type, valid_at FROM search_edges WHERE src_kind = ? AND src_id = ?`,
    ),
    delEdgesForSrc: tryPrepare(
      db,
      `DELETE FROM search_edges WHERE src_kind = ? AND src_id = ? AND edge_type != 'supersedes'`,
    ),
    delSupersedesEdgesForDst: tryPrepare(
      db,
      `DELETE FROM search_edges WHERE dst_kind = ? AND dst_id = ? AND edge_type = 'supersedes'`,
    ),
    delIssueNonDepEdges: tryPrepare(
      db,
      `DELETE FROM search_edges WHERE src_kind = 'issue' AND src_id = ? AND edge_type NOT IN ('blocked_by', 'supersedes')`,
    ),
    delDeliverableContentEdges: tryPrepare(
      db,
      `DELETE FROM search_edges WHERE src_kind = 'deliverable' AND src_id = ? AND edge_type != 'deliverable_of'`,
    ),
    upsertSearchEdge: tryPrepare(
      db,
      `INSERT INTO search_edges (
         src_kind, src_id, dst_kind, dst_id, edge_type, weight, valid_at, invalid_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(src_kind, src_id, dst_kind, dst_id, edge_type) DO UPDATE SET
         weight = MAX(search_edges.weight, excluded.weight),
         valid_at = excluded.valid_at,
         invalid_at = excluded.invalid_at,
         updated_at = excluded.updated_at`,
    ),
    upsertSearchTemporal: tryPrepare(
      db,
      `INSERT INTO search_temporal (
         entity_kind, entity_id, valid_at, invalid_at, updated_at
       ) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(entity_kind, entity_id) DO UPDATE SET
         valid_at = excluded.valid_at,
         invalid_at = excluded.invalid_at,
         updated_at = excluded.updated_at`,
    ),
  };
}

export function getStmts(db: DatabaseSync): CachedSearchIndexStatements {
  const cached = stmtCache.get(db);
  if (cached) {
    if (!cached.insDeliverableFtsV3 || !cached.updDeliverableContentMeta) {
      Object.assign(cached, prepareDeliverableV3Statements(db));
    }
    if (!cached.upsertSearchEdge || !cached.upsertSearchTemporal) {
      Object.assign(cached, prepareSearchGraphStatements(db));
    }
    if (!cached.selIssueCloseSummaries) {
      cached.selIssueCloseSummaries = tryPrepare(
        db,
        `SELECT summary FROM issue_close_events WHERE issue_id = ? AND summary != '' ORDER BY created_at ASC, id ASC`,
      );
    }
    return cached;
  }
  const statements = prepareSearchIndexStatements(db);
  stmtCache.set(db, statements);
  return statements;
}

function prepareSearchIndexStatements(db: DatabaseSync) {
  const v3 = prepareDeliverableV3Statements(db);
  const g = prepareSearchGraphStatements(db);
  return {
    selIssueRowid: db.prepare(`SELECT rowid FROM issues WHERE id = ?`),
    selIssueById: db.prepare(`SELECT rowid, id, title, body FROM issues WHERE id = ?`),
    delIssueFts: db.prepare(`DELETE FROM issues_fts_v2 WHERE rowid = ?`),
    insIssueFts: db.prepare(
      `INSERT INTO issues_fts_v2 (rowid, id, title, body) VALUES (?, ?, ?, ?)`,
    ),
    selIssueCloseSummaries: tryPrepare(
      db,
      `SELECT summary FROM issue_close_events WHERE issue_id = ? AND summary != '' ORDER BY created_at ASC, id ASC`,
    ),

    delInboxFts: db.prepare(`DELETE FROM inbox_fts_v2 WHERE rowid = ?`),
    insInboxFts: db.prepare(
      `INSERT INTO inbox_fts_v2 (rowid, sender_id, target_actor_id, ref_id, kind, text) VALUES (?, ?, ?, ?, ?, ?)`,
    ),

    selMessageRowid: db.prepare(`SELECT rowid FROM messages_meta WHERE id = ?`),
    delMessageFts: db.prepare(`DELETE FROM messages_meta_fts_v2 WHERE rowid = ?`),
    insMessageFts: db.prepare(
      `INSERT INTO messages_meta_fts_v2 (rowid, id, kind, actor_id, text) VALUES (?, ?, ?, ?, ?)`,
    ),

    selDeliverableRowid: db.prepare(
      `SELECT rowid FROM deliverables WHERE source_kind = ? AND source_id = ? AND file_n = ? AND file_path = ?`,
    ),
    selCanonicalDeliverableRowid:
      tryPrepare(
        db,
        `SELECT rowid FROM deliverables WHERE file_path = ? ORDER BY removed_from_source ASC, rowid ASC LIMIT 1`,
      ) ?? db.prepare(`SELECT MIN(rowid) AS rowid FROM deliverables WHERE file_path = ?`),
    ...v3,
    ...g,
  };
}


export function resetSearchIndexStmtCache(db: DatabaseSync): void {
  stmtCache.delete(db);
}
