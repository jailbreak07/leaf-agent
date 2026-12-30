import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { buildLexicalFtsQueryPlan, normalizeSearchIndexText } from '../../../../platform/src/index.ts';
import { collectDeliverableWorkspaceRoots } from '../../../../store/src/index.ts';
import { getStmts, type CachedSearchIndexStatements } from './statements.ts';
import { extractDeliverableBodyFromDisk, isIndexableDeliverablePath, statIndexableDeliverableFile, toDeliverableIndexRow, type PreExtractedDeliverableBody } from './deliverable-io.ts';
import { indexDeliverableInTx, type DeliverableIndexInput } from './deliverables.ts';
import { runChunkInTx } from './utils.ts';

interface PendingDeliverableBodyState { readonly committed: Map<number, boolean>; readonly txStack: Array<Map<number, boolean>>; readonly unscopedTx: Map<number, boolean>; }
const pendingDeliverableBodyState = new WeakMap<DatabaseSync, PendingDeliverableBodyState>();
function getPendingState(db: DatabaseSync): PendingDeliverableBodyState {
  let state = pendingDeliverableBodyState.get(db);
  if (!state) {
    state = {
      committed: new Map<number, boolean>(),
      txStack: [],
      unscopedTx: new Map<number, boolean>(),
    };
    pendingDeliverableBodyState.set(db, state);
  }
  return state;
}

function addPendingRowid(target: Map<number, boolean>, rowid: number, forceRefresh: boolean): void {
  target.set(rowid, forceRefresh || Boolean(target.get(rowid)));
}

export function enqueuePendingDeliverableBodyRowid(
  db: DatabaseSync,
  rowid: number,
  forceRefresh = false,
): void {
  const state = getPendingState(db);
  if (state.txStack.length > 0) {
    addPendingRowid(state.txStack[state.txStack.length - 1]!, rowid, forceRefresh);
  } else if (db.isTransaction) {
    addPendingRowid(state.unscopedTx, rowid, forceRefresh);
  } else {
    addPendingRowid(state.committed, rowid, forceRefresh);
  }
}

export function requeuePendingDeliverableBodyRowids(
  db: DatabaseSync,
  rowids: readonly number[],
  forceRefreshed?: ReadonlySet<number>,
): void {
  if (rowids.length === 0) return;
  const state = getPendingState(db);
  for (const rowid of rowids) {
    addPendingRowid(state.committed, rowid, Boolean(forceRefreshed?.has(rowid)));
  }
}

/**
 * Opens an isolated transaction-scoped bucket for deliverable `rowid`s enqueued during the
 * active SQLite transaction so a ROLLBACK discards ONLY this transaction's rowids without
 * wiping previously committed rowids waiting for retry.
 */
export function beginPendingDeliverableBodyTx(db: DatabaseSync): void {
  getPendingState(db).txStack.push(new Map<number, boolean>());
}

/**
 * Promotes deliverable `rowid`s enqueued during the active transaction scope into the committed queue.
 */
export function commitPendingDeliverableBodyTx(db: DatabaseSync): void {
  const state = pendingDeliverableBodyState.get(db);
  if (!state) return;
  const top = state.txStack.pop();
  if (state.txStack.length > 0) {
    if (top) {
      const parent = state.txStack[state.txStack.length - 1]!;
      for (const [rowid, force] of top) addPendingRowid(parent, rowid, force);
    }
    return;
  }
  if (top) {
    for (const [rowid, force] of top) addPendingRowid(state.committed, rowid, force);
  }
  for (const [rowid, force] of state.unscopedTx) addPendingRowid(state.committed, rowid, force);
  state.unscopedTx.clear();
}

/**
 * Discards ONLY deliverable `rowid`s (and their `forceRefresh` flags) enqueued during the
 * rolled-back transaction scope, preserving previously committed `rowid`s awaiting retry.
 */
export function rollbackPendingDeliverableBodyTx(db: DatabaseSync): void {
  const state = pendingDeliverableBodyState.get(db);
  if (!state) return;
  if (state.txStack.length > 0) {
    state.txStack.pop();
  } else {
    state.unscopedTx.clear();
  }
}

/**
 * Returns the number of deliverable `rowid`s currently queued for post-commit FTS v3 body extraction.
 */
export function getPendingDeliverableBodyCount(db: DatabaseSync): number {
  const state = pendingDeliverableBodyState.get(db);
  if (!state) return 0;
  if (state.txStack.length === 0 && state.unscopedTx.size === 0) {
    return state.committed.size;
  }
  const union = new Set<number>(state.committed.keys());
  for (const rowid of state.unscopedTx.keys()) union.add(rowid);
  for (const frame of state.txStack) {
    for (const rowid of frame.keys()) union.add(rowid);
  }
  return union.size;
}

const DELIVERABLE_ISSUE_PATH_RE = /deliverables[\\/](I\d+)[\\/]/gi;
const DELIVERABLE_WIKILINK_RE = /!?\[\[([^\]|\r\n]+?)(?:\|[^\]\r\n]*)?\]\]/g;

export function computeDeliverableFtsMetaSig(
  normTitle: string,
  normRefOrPath: string,
  normSourceId: string,
): string {
  return crypto
    .createHash('sha256')
    .update(`${normTitle}\0${normRefOrPath}\0${normSourceId}`)
    .digest('hex')
    .slice(0, 16);
}

export function isDeliverableFtsMetaStale(
  stmts: CachedSearchIndexStatements,
  rowid: number,
  rawTitle: string,
  normTitle: string,
  metaSig: string,
): boolean {
  const stored = stmts.selDeliverableFtsMeta?.get(rowid) as { meta_sig?: string } | undefined;
  if (stored?.meta_sig !== undefined) {
    return stored.meta_sig !== metaSig;
  }
  // Legacy pre-upgrade row without deliverables_fts_meta: probe contentless FTS5 `title` column.
  if (normTitle.length > 0 && stmts.selDeliverableFtsV3TitleMatch) {
    const titlePlan = buildLexicalFtsQueryPlan(rawTitle, { fixed: true });
    if (titlePlan.exactQuery) {
      try {
        const hit = stmts.selDeliverableFtsV3TitleMatch.get(rowid, `title : (${titlePlan.exactQuery})`);
        return !hit;
      } catch {
        return false;
      }
    }
  }
  return false;
}

/**
 * Pure-SQL (zero disk I/O) tx-safe helper that enqueues existing active canonical deliverables
 * referenced by an internal worker/coordinator inbox message (`refId`, `deliverables/Ixxxx/...`,
 * or `[[path]]`) for post-commit `mtime`-checked FTS5 refresh via `flushPendingDeliverableBodies`.
 */
export function enqueueExistingDeliverablesRefreshInTx(
  db: DatabaseSync,
  params: { issueId?: string | null; text?: string | null },
): number {
  const issueIds = new Set<string>();
  const ref = params.issueId?.trim();
  if (ref && /^I\d+$/i.test(ref)) {
    issueIds.add(`I${ref.slice(1)}`);
  }
  const text = params.text ?? '';
  if (text) {
    DELIVERABLE_ISSUE_PATH_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = DELIVERABLE_ISSUE_PATH_RE.exec(text)) !== null) {
      issueIds.add(`I${m[1]!.slice(1)}`);
      if (issueIds.size >= 10) break;
    }
  }
  const linkPaths = new Set<string>();
  if (text && text.includes('[[')) {
    DELIVERABLE_WIKILINK_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = DELIVERABLE_WIKILINK_RE.exec(text)) !== null) {
      const p = m[1]!.trim();
      if (p) {
        linkPaths.add(p);
        if (linkPaths.size >= 20) break;
      }
    }
  }
  if (issueIds.size === 0 && linkPaths.size === 0) return 0;

  const stmts = getStmts(db);
  if (!stmts.selActiveDeliverablesByIssue || !stmts.selActiveDeliverableByPath) return 0;

  const enqueued = new Set<number>();
  const enqueuePath = (filePath: string) => {
    if (!isIndexableDeliverablePath(filePath)) return;
    const canonicalRowid = Number(
      (stmts.selCanonicalDeliverableRowid.get(filePath) as { rowid?: number | null } | undefined)?.rowid ?? 0,
    );
    if (canonicalRowid > 0 && !enqueued.has(canonicalRowid)) {
      enqueued.add(canonicalRowid);
      enqueuePendingDeliverableBodyRowid(db, canonicalRowid, false);
    }
  };

  for (const id of issueIds) {
    const rows = stmts.selActiveDeliverablesByIssue.all(id) as Array<{ file_path: string }>;
    for (const r of rows) enqueuePath(r.file_path);
  }
  for (const p of linkPaths) {
    const row = stmts.selActiveDeliverableByPath.get(p) as { file_path?: string } | undefined;
    if (row?.file_path) enqueuePath(row.file_path);
  }
  return enqueued.size;
}

/**
 * Drains queued deliverable `rowid`s recorded during write transactions, performs ALL
 * filesystem stat/read/HTML extraction strictly OUTSIDE `BEGIN IMMEDIATE` (deduplicated
 * by unique `file_path`), and commits the pure-memory `deliverables` metadata and
 * `deliverables_fts_v3` updates in a fast `<1ms` transaction.
 *
 * If querying `deliverables` or committing the FTS update throws, all un-flushed `rowids`
 * are re-enqueued back into `pendingDeliverableBodyRowids` (merged with any newly queued IDs)
 * before rethrowing so queued bodies are never lost.
 */
export function flushPendingDeliverableBodies(
  db: DatabaseSync,
  opts?: {
    extractBody?: (filePath: string) => PreExtractedDeliverableBody | null;
  },
): number {
  if (db.isTransaction) return 0;
  const state = pendingDeliverableBodyState.get(db);
  if (!state) return 0;
  if (state.unscopedTx.size > 0) {
    for (const [rowid, force] of state.unscopedTx) addPendingRowid(state.committed, rowid, force);
    state.unscopedTx.clear();
  }
  if (state.committed.size === 0) return 0;
  const rowids: number[] = [];
  const batchForceRefresh = new Set<number>();
  for (const [rid, force] of state.committed) {
    rowids.push(rid);
    if (force) batchForceRefresh.add(rid);
  }
  state.committed.clear();

  try {
    const stmts = getStmts(db);
    if (!stmts.delDeliverableFtsV3 || !stmts.insDeliverableFtsV3) return 0;

    interface PendingDelivRow {
      rowid: number;
      source_kind: string;
      source_id: string;
      file_n: number;
      file_path: string;
      file_name: string;
      from_actor: string;
      title: string;
      content_mtime: number | null;
      content_excerpt: string | null;
    }

    const rows: PendingDelivRow[] = [];
    const CHUNK_SIZE = 400;
    for (let i = 0; i < rowids.length; i += CHUNK_SIZE) {
      const chunk = rowids.slice(i, i + CHUNK_SIZE);
      const placeholders = chunk.map(() => '?').join(', ');
      const fetched = db
        .prepare(
          `SELECT rowid, source_kind, source_id, file_n, file_path, file_name, from_actor, title, content_mtime, content_excerpt
           FROM deliverables
           WHERE rowid IN (${placeholders})`,
        )
        .all(...chunk) as unknown as PendingDelivRow[];
      rows.push(...fetched);
    }
    if (rows.length === 0) return 0;

    const existingV3BodyByRowid = new Map<number, string>();
    if (!stmts.isContentlessV3 && stmts.selDeliverableFtsV3Body) {
      for (const r of rows) {
        const rid = Number(r.rowid);
        const v3Row = stmts.selDeliverableFtsV3Body.get(rid) as { body?: string } | undefined;
        if (v3Row !== undefined) {
          existingV3BodyByRowid.set(rid, v3Row.body ?? '');
        }
      }
    }

    const rowsByPath = new Map<string, PendingDelivRow[]>();
    for (const r of rows) {
      let list = rowsByPath.get(r.file_path);
      if (!list) {
        list = [];
        rowsByPath.set(r.file_path, list);
      }
      list.push(r);
    }

    const isRowFresh = (r: PendingDelivRow, targetMtimeMs: number): boolean => {
      const rid = Number(r.rowid);
      if (batchForceRefresh.has(rid)) return false;
      const cachedMtime =
        r.content_mtime !== null && r.content_mtime !== undefined ? Number(r.content_mtime) : null;
      if (cachedMtime === null || cachedMtime !== targetMtimeMs) return false;
      if (stmts.isContentlessV3) {
        return true;
      }
      const v3Body = existingV3BodyByRowid.get(rid);
      if (v3Body === undefined) return false;
      return v3Body.length > 0 || r.content_excerpt === '';
    };

    const rowsToUpdate: Array<{ row: PendingDelivRow; preExtracted: PreExtractedDeliverableBody | null }> = [];
    const customExtract = opts?.extractBody;
    let cachedWorkspaceRoots: string[] | undefined;

    const enqueueStaleMetadataRowsWhenFileMissing = (targetRows: readonly PendingDelivRow[]) => {
      for (const r of targetRows) {
        const rid = Number(r.rowid);
        const refOrPath = [r.file_name, r.file_path, r.from_actor].filter(Boolean).join(' ');
        const normTitle = normalizeSearchIndexText(r.title ?? '');
        const normRefOrPath = normalizeSearchIndexText(refOrPath);
        const normSourceId = normalizeSearchIndexText(r.source_id ?? '');
        const metaSig = computeDeliverableFtsMetaSig(normTitle, normRefOrPath, normSourceId);
        if (isDeliverableFtsMetaStale(stmts, rid, r.title ?? '', normTitle, metaSig)) {
          rowsToUpdate.push({ row: r, preExtracted: null });
        }
      }
    };

    for (const [filePath, group] of rowsByPath) {
      const canonicalRowid = Number(
        (stmts.selCanonicalDeliverableRowid.get(filePath) as { rowid?: number | null } | undefined)?.rowid ?? 0,
      );
      let canonicalInGroup = group.find((r) => Number(r.rowid) === canonicalRowid);
      if (!canonicalInGroup && canonicalRowid > 0) {
        canonicalInGroup = stmts.selDeliverableRowByRowid?.get(canonicalRowid) as PendingDelivRow | undefined;
      }
      const targetRows = canonicalInGroup ? [canonicalInGroup] : group;

      if (customExtract) {
        const preExtracted = customExtract(filePath);
        if (!preExtracted) {
          enqueueStaleMetadataRowsWhenFileMissing(targetRows);
          continue;
        }
        for (const r of targetRows) {
          if (isRowFresh(r, preExtracted.mtimeMs)) continue;
          rowsToUpdate.push({ row: r, preExtracted });
        }
        continue;
      }

      if (cachedWorkspaceRoots === undefined) {
        cachedWorkspaceRoots = collectDeliverableWorkspaceRoots(db);
      }
      const diskStat = statIndexableDeliverableFile(
        filePath,
        cachedWorkspaceRoots !== undefined ? { workspaceRoots: cachedWorkspaceRoots } : { db },
      );
      if (!diskStat) {
        enqueueStaleMetadataRowsWhenFileMissing(targetRows);
        continue;
      }

      const needyRows = targetRows.filter((r) => !isRowFresh(r, diskStat.mtimeMs));
      if (needyRows.length === 0) continue;

      const preExtracted = extractDeliverableBodyFromDisk(diskStat);
      if (!preExtracted) {
        enqueueStaleMetadataRowsWhenFileMissing(needyRows);
        continue;
      }
      for (const r of needyRows) {
        rowsToUpdate.push({ row: r, preExtracted });
      }
    }

    if (rowsToUpdate.length === 0) return 0;

    runChunkInTx(db, () => {
      for (const { row, preExtracted } of rowsToUpdate) {
        indexDeliverableInTx(db, toDeliverableIndexRow(row, preExtracted));
      }
    });
    return rowsToUpdate.length;
  } catch (err) {
    requeuePendingDeliverableBodyRowids(db, rowids, batchForceRefresh);
    throw err;
  }
}

