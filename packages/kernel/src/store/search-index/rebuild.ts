import { DatabaseSync } from 'node:sqlite';
import { hasTable } from '../schema.ts';
import { normalizeSearchIndexText } from '../../../../platform/src/index.ts';
import { collectDeliverableWorkspaceRoots } from '../../../../store/src/index.ts';
import { getStmts } from './statements.ts';
import { loadAllIssueCloseSummariesMap, syncInboxGraphInTx, syncNoteGraphAndTemporalInTx, syncDeliverableGraphAndTemporalInTx, isGraphIndexableInboxRow } from './graph.ts';
import { extractInboxIndexText, extractMessageMetaIndexText } from './text.ts';
import { redactSecrets } from '../../../../platform/src/index.ts';
import { preExtractDeliverableBodiesForPaths, preExtractDeliverableBodyFromDisk, type PreExtractedDeliverableBody, toDeliverableIndexRow } from './deliverable-io.ts';
import { indexDeliverableInTx } from './deliverables.ts';
import { syncIssueGraphAndTemporalInTx, combineIssueBodyWithCloseSummary } from './graph.ts';
import { runChunkInTx } from './utils.ts';
export interface RebuildSearchIndexCounts {
  issues: number;
  inbox: number;
  messages: number;
  deliverables: number;
}

export interface RebuildSearchIndexOptions {
  /**
   * When true, preserves existing entries in contentless `deliverables_fts_v3` (never running
   * `delete-all` that would wipe historical 32 KiB bodies of deleted/moved files), pruning only
   * orphan rowids and indexing only `deliverables` rows missing from `deliverables_fts_v3`.
   */
  preserveDeliverablesV3?: boolean;
  /**
   * When true, rebuilds only the 4 lexical FTS5 virtual tables without rebuilding `search_edges` / `search_temporal`.
   */
  skipGraphRebuild?: boolean;
}

/**
 * Rebuilds all 4 `*_fts_v2` tables and `deliverables_fts_v3` from their base tables inside the
 * caller's active transaction. Clears each FTS table first so rebuilds are strictly idempotent
 * (unless `opts.preserveDeliverablesV3` is set to protect existing contentless `deliverables_fts_v3`
 * history during lexical V2 migrations).
 */
export function rebuildAllSearchIndexesInTx(
  db: DatabaseSync,
  opts?: RebuildSearchIndexOptions,
): RebuildSearchIndexCounts {
  const stmts = getStmts(db);
  const preserveDeliverablesV3 = Boolean(opts?.preserveDeliverablesV3);
  const counts: RebuildSearchIndexCounts = {
    issues: 0,
    inbox: 0,
    messages: 0,
    deliverables: 0,
  };

  db.exec(`
    INSERT INTO issues_fts_v2(issues_fts_v2) VALUES('delete-all');
    INSERT INTO inbox_fts_v2(inbox_fts_v2) VALUES('delete-all');
    INSERT INTO messages_meta_fts_v2(messages_meta_fts_v2) VALUES('delete-all');
  `);
  if (stmts.insDeliverableFtsV3) {
    if (preserveDeliverablesV3) {
      db.exec(`DELETE FROM deliverables_fts_v3 WHERE rowid NOT IN (SELECT rowid FROM deliverables);`);
      if (hasTable(db, 'deliverables_fts_meta')) {
        db.exec(`DELETE FROM deliverables_fts_meta WHERE rowid NOT IN (SELECT rowid FROM deliverables);`);
      }
    } else {
      db.exec(`INSERT INTO deliverables_fts_v3(deliverables_fts_v3) VALUES('delete-all');`);
      if (hasTable(db, 'deliverables_fts_meta')) {
        db.exec(`DELETE FROM deliverables_fts_meta;`);
      }
    }
  }

  const closeSummaryByIssue = loadAllIssueCloseSummariesMap(db);
  for (const raw of db.prepare(`SELECT rowid, id, title, body FROM issues`).iterate()) {
    const r = raw as { rowid: number; id: string; title: string; body: string };
    const closeSummary = closeSummaryByIssue.get(r.id) ?? '';
    stmts.insIssueFts.run(
      Number(r.rowid),
      normalizeSearchIndexText(r.id),
      normalizeSearchIndexText(r.title ?? ''),
      normalizeSearchIndexText(combineIssueBodyWithCloseSummary(r.body ?? '', closeSummary)),
    );
    counts.issues += 1;
  }

  for (const raw of db
    .prepare(`SELECT seq, sender_id, target_actor_id, ref_id, kind, payload, deliver_at, drained_at FROM inbox`)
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
    const { indexable, text } = extractInboxIndexText(r.kind, r.payload);
    if (!indexable) continue;
    stmts.insInboxFts.run(
      Number(r.seq),
      normalizeSearchIndexText(r.sender_id ?? ''),
      normalizeSearchIndexText(r.target_actor_id ?? ''),
      normalizeSearchIndexText(r.ref_id ?? ''),
      normalizeSearchIndexText(r.kind ?? ''),
      normalizeSearchIndexText(text),
    );
    counts.inbox += 1;
  }

  for (const raw of db
    .prepare(
      `SELECT rowid, id, role, kind, actor_id, summary, meta
       FROM messages_meta
       WHERE role != 'tool'
         AND kind NOT IN ('tool', 'tool_result', 'tool_call', 'tool_output', 'command', 'note-files')`,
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
    const { indexable, text } = extractMessageMetaIndexText(r.role, r.kind, r.summary, r.meta);
    if (!indexable) continue;
    stmts.insMessageFts.run(
      Number(r.rowid),
      normalizeSearchIndexText(r.id ?? ''),
      normalizeSearchIndexText(r.kind ?? ''),
      normalizeSearchIndexText(r.actor_id ?? ''),
      normalizeSearchIndexText(text),
    );
    counts.messages += 1;
  }

  const inTx = db.isTransaction;
  const preExtractedByPath = new Map<string, PreExtractedDeliverableBody | null>();
  const rebuildWorkspaceRoots =
    stmts.insDeliverableFtsV3 && !inTx ? collectDeliverableWorkspaceRoots(db) : undefined;
  const deliverablesQuery =
    preserveDeliverablesV3 && stmts.insDeliverableFtsV3
      ? `SELECT d.rowid, d.source_kind, d.source_id, d.file_n, d.file_path, d.file_name, d.from_actor, d.title
         FROM deliverables d
         LEFT JOIN deliverables_fts_v3 v3 ON v3.rowid = d.rowid
         WHERE v3.rowid IS NULL
         ORDER BY d.rowid ASC`
      : `SELECT rowid, source_kind, source_id, file_n, file_path, file_name, from_actor, title FROM deliverables ORDER BY rowid ASC`;
  for (const raw of db.prepare(deliverablesQuery).iterate()) {
    const r = raw as {
      rowid: number;
      source_kind: string;
      source_id: string;
      file_n: number;
      file_path: string;
      file_name: string;
      from_actor: string;
      title: string;
    };
    let preExtractedBody: PreExtractedDeliverableBody | null | undefined;
    if (stmts.insDeliverableFtsV3 && !inTx) {
      if (!preExtractedByPath.has(r.file_path)) {
        preExtractedByPath.set(
          r.file_path,
          preExtractDeliverableBodyFromDisk(r.file_path, { workspaceRoots: rebuildWorkspaceRoots }),
        );
      }
      preExtractedBody = preExtractedByPath.get(r.file_path) ?? null;
    }
    indexDeliverableInTx(db, toDeliverableIndexRow(r, preExtractedBody));
    counts.deliverables += 1;
  }

  if (!opts?.skipGraphRebuild) {
    rebuildSearchGraphInTx(db);
  }
  return counts;
}

const SEARCH_GRAPH_TABLES = ['search_edges', 'search_temporal'] as const;
const SEARCH_GRAPH_TRIGGERS = [
  'trg_issues_search_graph_ad',
  'trg_issues_search_graph_au',
  'trg_issue_deps_search_graph_ai',
  'trg_issue_deps_search_graph_ad',
  'trg_messages_meta_search_graph_ad',
  'trg_messages_meta_note_search_graph_au',
  'trg_deliverables_search_graph_ad',
  'trg_inbox_search_graph_ad',
] as const;



export interface RebuildSearchGraphCounts {
  issues: number;
  deps: number;
  notes: number;
  deliverables: number;
}

/**
 * Rebuilds the deterministic entity association graph (`search_edges`) and
 * valid-time table (`search_temporal`) from authoritative base tables
 * inside the caller's active transaction.
 */
export function rebuildSearchGraphInTx(db: DatabaseSync): RebuildSearchGraphCounts {
  const stmts = getStmts(db);
  const counts: RebuildSearchGraphCounts = {
    issues: 0,
    deps: 0,
    notes: 0,
    deliverables: 0,
  };
  if (!stmts.upsertSearchEdge || !stmts.upsertSearchTemporal) return counts;

  db.exec(`
    DELETE FROM search_edges;
    DELETE FROM search_temporal;
  `);

  const closeSummaryByIssue = loadAllIssueCloseSummariesMap(db);
  for (const raw of db.prepare(`SELECT rowid, id, title, body FROM issues`).iterate()) {
    const r = raw as { rowid: number; id: string; title: string; body: string };
    syncIssueGraphAndTemporalInTx(
      stmts,
      Number(r.rowid),
      {
        rowid: Number(r.rowid),
        id: r.id,
        title: r.title ?? '',
        body: r.body ?? '',
      },
      true,
      closeSummaryByIssue.get(r.id) ?? '',
    );
    counts.issues += 1;
  }

  for (const raw of db
    .prepare(`SELECT issue_id, blocked_by_id, created_at FROM issue_deps`)
    .iterate()) {
    const r = raw as { issue_id: string; blocked_by_id: string; created_at: number };
    const ts = Number(r.created_at ?? 0);
    stmts.upsertSearchEdge.run(
      'issue',
      r.issue_id,
      'issue',
      r.blocked_by_id,
      'blocked_by',
      1.2,
      ts,
      null,
      ts,
    );
    counts.deps += 1;
  }

  for (const raw of db
    .prepare(
      `SELECT rowid, id, role, kind, actor_id, summary, meta
       FROM messages_meta
       WHERE kind IN ('note', 'compact')`,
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
    const { indexable, text } = extractMessageMetaIndexText(r.role, r.kind, r.summary, r.meta);
    if (!indexable) continue;
    syncNoteGraphAndTemporalInTx(
      stmts,
      Number(r.rowid),
      {
        rowid: Number(r.rowid),
        id: r.id,
        role: r.role,
        kind: r.kind,
        actorId: r.actor_id,
        summary: r.summary,
        meta: r.meta,
      },
      text,
    );
    counts.notes += 1;
  }

  for (const raw of db
    .prepare(
      `SELECT rowid, source_kind, source_id, file_n, file_path, file_name, from_actor, title
       FROM deliverables
       ORDER BY rowid ASC`,
    )
    .iterate()) {
    const r = raw as {
      rowid: number;
      source_kind: string;
      source_id: string;
      file_n: number;
      file_path: string;
      file_name: string;
      from_actor: string;
      title: string;
    };
    if (syncDeliverableGraphAndTemporalInTx(stmts, Number(r.rowid), toDeliverableIndexRow(r))) {
      counts.deliverables += 1;
    }
  }

  for (const raw of db
    .prepare(
      `SELECT seq, sender_id, target_actor_id, ref_id, kind, payload, deliver_at, drained_at
       FROM inbox
       WHERE LOWER(kind) IN ('issue_say', 'user_message')`,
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
    if (!isGraphIndexableInboxRow(r.kind, r.sender_id)) continue;
    const { indexable, text } = extractInboxIndexText(r.kind, r.payload);
    if (!indexable || !text) continue;
    syncInboxGraphInTx(
      stmts,
      Number(r.seq),
      {
        seq: Number(r.seq),
        senderId: r.sender_id,
        targetActorId: r.target_actor_id,
        refId: r.ref_id,
        kind: r.kind,
        payload: r.payload,
      },
      text,
    );
  }

  return counts;
}
