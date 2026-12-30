import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { hasTable, hasTableColumn } from '../db.ts';
import {
  listPinnedNotesByScopes,
  type PinnedScopeFilterOptions,
} from '../pinned-notes.ts';
import {
  mapActorRow,
  mapIssueRow,
  mapViewEntryRow,
  type ActorRow,
  type IssueRow,
  type ViewEntryRow,
} from '../row-mappers.ts';
import type {
  ActorContextSnapshot,
  ActorRecord,
  IssueRecord,
  MemoryRecord,
  ViewEntryRecord,
} from '../types.ts';
import type { ReadOnlyStoreMetrics } from './inbox-candidates.ts';

export class ReadOnlyEntitiesReader {
  private readonly db: DatabaseSync;
  private readonly metrics: ReadOnlyStoreMetrics;
  private readonly queryLatestCompactIdRaw: (actorId: string) => string | null;

  private readonly stmtActorById: StatementSync;
  private readonly stmtViewEntriesActive: StatementSync;
  private readonly stmtViewEntriesAll: StatementSync;
  private readonly stmtIssueById: StatementSync;
  private readonly stmtIssueBlockers: StatementSync;
  private readonly stmtIssueChildren: StatementSync;
  private readonly stmtMaxSyncSeq: StatementSync;
  private readonly stmtActorMaxSyncSeq: StatementSync;
  private readonly stmtActorContextGen: StatementSync | null;
  private readonly stmtMaxActiveViewPos: StatementSync;

  constructor(
    db: DatabaseSync,
    metrics: ReadOnlyStoreMetrics,
    queryLatestCompactIdRaw: (actorId: string) => string | null,
  ) {
    this.db = db;
    this.metrics = metrics;
    this.queryLatestCompactIdRaw = queryLatestCompactIdRaw;

    const statusLineSelect = hasTableColumn(this.db, 'actors', 'status_line')
      ? 'status_line'
      : 'NULL AS status_line';
    const issueIdSelect = hasTableColumn(this.db, 'actors', 'issue_id')
      ? 'issue_id'
      : 'NULL AS issue_id';
    const workspaceJsonSelect = hasTableColumn(this.db, 'actors', 'workspace_json')
      ? 'workspace_json'
      : 'NULL AS workspace_json';
    const contextGenSelect = hasTableColumn(this.db, 'actors', 'context_generation')
      ? 'context_generation'
      : '0 AS context_generation';
    this.stmtActorById = this.db.prepare(
      `SELECT id, kind, name, parent_id, project_id, status, ${statusLineSelect}, model, work_dir, budget_cents, spent_cents, ${issueIdSelect}, ${workspaceJsonSelect}, ${contextGenSelect}, updated_at
       FROM actors WHERE id = ?`,
    );
    this.stmtViewEntriesActive = this.db.prepare(
      `SELECT id, actor_id, entry_id, entry_kind, position, active, token_count, trace_id, created_at, updated_at
       FROM view_entries
       WHERE actor_id = ? AND active = 1
       ORDER BY position ASC, id ASC`,
    );
    this.stmtViewEntriesAll = this.db.prepare(
      `SELECT id, actor_id, entry_id, entry_kind, position, active, token_count, trace_id, created_at, updated_at
       FROM view_entries
       WHERE actor_id = ?
       ORDER BY position ASC, id ASC`,
    );
    this.stmtIssueById = this.db.prepare(
      `SELECT id, num, title, body, status, priority, assignee_id, parent_id, created_at, updated_at, meta
       FROM issues WHERE id = ?`,
    );
    this.stmtIssueBlockers = this.db.prepare(
      `SELECT blocked_by_id FROM issue_deps WHERE issue_id = ? ORDER BY blocked_by_id ASC`,
    );
    this.stmtIssueChildren = this.db.prepare(
      `SELECT id, num, title, body, status, priority, assignee_id, parent_id, created_at, updated_at, meta
       FROM issues WHERE parent_id = ? ORDER BY num ASC`,
    );
    this.stmtMaxSyncSeq = this.db.prepare(`SELECT COALESCE(MAX(seq), 0) AS seq FROM sync_actions`);
    this.stmtActorMaxSyncSeq = this.db.prepare(
      `SELECT COALESCE(MAX(seq), 0) AS seq FROM sync_actions WHERE entity_type IN ('actor', 'view_entry') AND entity_id = ?`,
    );
    this.stmtActorContextGen = hasTableColumn(this.db, 'actors', 'context_generation')
      ? this.db.prepare(`SELECT context_generation FROM actors WHERE id = ?`)
      : null;
    this.stmtMaxActiveViewPos = this.db.prepare(
      `SELECT COALESCE(MAX(position), 0) AS max_pos FROM view_entries WHERE actor_id = ? AND active = 1`,
    );
  }

  getActor(actorId: string): ActorRecord | undefined {
    this.metrics.sqliteReads += 1;
    const row = this.stmtActorById.get(actorId) as ActorRow | undefined;
    return row ? mapActorRow(row) : undefined;
  }

  isIdleArchive(actorId: string): boolean {
    return (
      hasTable(this.db, 'idle_worker_archives') &&
      Boolean(this.db.prepare('SELECT 1 FROM idle_worker_archives WHERE actor_id = ?').get(actorId))
    );
  }

  listMemoriesByScopes(
    scopes: readonly string[],
    limit: number,
    opts?: PinnedScopeFilterOptions,
  ): MemoryRecord[] {
    if ((scopes.length === 0 && !opts?.actorId && !opts?.projectId) || limit <= 0) return [];
    this.metrics.sqliteReads += 1;
    return listPinnedNotesByScopes(this.db, scopes, limit, opts).map((r) => ({
      id: r.id,
      scope: r.scope,
      topic: r.topic,
      content: r.content,
      sourceIds: r.sourceIds,
      pinnedBy: r.pinnedBy,
      source: r.source,
    }));
  }

  getViewEntries(actorId: string, activeOnly: boolean): ViewEntryRecord[] {
    this.metrics.sqliteReads += 1;
    const stmt = activeOnly ? this.stmtViewEntriesActive : this.stmtViewEntriesAll;
    const rows = stmt.all(actorId) as unknown as ViewEntryRow[];
    return rows.map(mapViewEntryRow);
  }

  getIssue(id: string): IssueRecord | undefined {
    this.metrics.sqliteReads += 1;
    const row = this.stmtIssueById.get(id) as IssueRow | undefined;
    return row ? mapIssueRow(row) : undefined;
  }

  listIssueBlockers(id: string): string[] {
    this.metrics.sqliteReads += 1;
    const rows = this.stmtIssueBlockers.all(id) as Array<{ blocked_by_id: string }>;
    return rows.map((r) => r.blocked_by_id);
  }

  listIssueChildren(parentId: string): IssueRecord[] {
    this.metrics.sqliteReads += 1;
    const rows = this.stmtIssueChildren.all(parentId) as unknown as IssueRow[];
    return rows.map(mapIssueRow);
  }

  lastSyncSeq(): number {
    this.metrics.sqliteReads += 1;
    const row = this.stmtMaxSyncSeq.get() as { seq: number };
    return Number(row.seq);
  }

  actorLatestSyncSeq(actorId: string): number {
    this.metrics.sqliteReads += 1;
    const row = this.stmtActorMaxSyncSeq.get(actorId) as { seq: number };
    return Number(row.seq);
  }

  /**
   * Sample `(contextGeneration, compactBoundaryId, viewWatermarkPos, actorVersion)` together
   * inside a single SQLite read snapshot (MVCC WAL transaction) before constructing a model request.
   */
  readActorContextSnapshot(actorId: string): ActorContextSnapshot {
    const readInSnapshot = (): ActorContextSnapshot => {
      this.metrics.sqliteReads += 1;
      const syncRow = this.stmtActorMaxSyncSeq.get(actorId) as { seq: number };
      const wmRow = this.stmtMaxActiveViewPos.get(actorId) as { max_pos: number };
      const compactId = this.queryLatestCompactIdRaw(actorId);
      let contextGeneration = 0;
      if (this.stmtActorContextGen) {
        const genRow = this.stmtActorContextGen.get(actorId) as
          | { context_generation: number }
          | undefined;
        contextGeneration = Number(genRow?.context_generation ?? 0);
      } else {
        const cntRow = this.db
          .prepare(`SELECT COUNT(*) AS cnt FROM messages_meta WHERE actor_id = ? AND kind = 'compact'`)
          .get(actorId) as { cnt: number };
        contextGeneration = Number(cntRow.cnt ?? 0);
      }
      return {
        actorVersion: Number(syncRow.seq ?? 0),
        contextGeneration,
        compactBoundaryId: compactId ?? 'genesis',
        viewWatermarkPos: Number(wmRow.max_pos ?? 0),
      };
    };
    if (this.db.isTransaction) return readInSnapshot();
    this.db.exec('BEGIN');
    try {
      const snap = readInSnapshot();
      this.db.exec('COMMIT');
      return snap;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // ignore rollback error
      }
      throw err;
    }
  }
}
