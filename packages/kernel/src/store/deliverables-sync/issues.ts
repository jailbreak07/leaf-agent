import type { DatabaseSync, StatementSync } from 'node:sqlite';
import type { PreExtractedDeliverableBody } from '../search-index-writer.ts';
import { isIssueHumanExposed } from './exposure.ts';
import { extractIssueLinks, safeJson, type ExtractLinksOptions } from './links.ts';
import { allocateNextFileN, indexDeliverableRowInTx, type IssueDeliverableSyncResult } from './rows.ts';
import { hasDeliverablesVersionHashCol } from './version-hashes.ts';

interface ExistingDeliverableRow {
  rowid: number;
  file_n: number;
  file_path: string;
  human_exposed_at: number | null;
  removed_from_source: number;
  at: number;
  content_mtime: number | null;
  content_hash: string | null;
  version_hash?: string | null;
}

function promoteCanonicalBodiesAfterRetireOrDeleteInTx(
  db: DatabaseSync,
  affectedPaths: ReadonlySet<string>,
  preExtractedBodies?: ReadonlyMap<string, PreExtractedDeliverableBody | null>,
  retiredAt?: number,
): void {
  if (affectedPaths.size === 0) return;
  const stmtNextCanonical = db.prepare(
    `SELECT rowid, source_kind, source_id, file_n, file_path, file_name, from_actor, title, content_mtime, removed_from_source
     FROM deliverables
     WHERE file_path = ?
     ORDER BY removed_from_source ASC, rowid ASC LIMIT 1`,
  );
  const stmtRetiredWithBody = db.prepare(
    `SELECT rowid, source_kind, source_id, file_n, file_path, file_name, from_actor, title
     FROM deliverables
     WHERE file_path = ? AND removed_from_source = 1 AND content_mtime IS NOT NULL`,
  );
  const stmtClearRetiredMtime = db.prepare(
    `UPDATE deliverables SET content_mtime = NULL WHERE rowid = ?`,
  );
  interface DeliverableDbSyncRow {
    rowid: number;
    source_kind: string;
    source_id: string;
    file_n: number;
    file_path: string;
    file_name: string;
    from_actor: string;
    title: string;
  }
  const indexDbRow = (r: DeliverableDbSyncRow) => {
    indexDeliverableRowInTx(db, {
      rowid: Number(r.rowid),
      sourceKind: r.source_kind,
      sourceId: r.source_id,
      fileN: Number(r.file_n),
      filePath: r.file_path,
      fileName: r.file_name,
      fromActor: r.from_actor,
      title: r.title ?? '',
      preExtractedBodies,
    });
  };
  let stmtInvalidateTemporal: StatementSync | null | undefined;
  for (const fp of affectedPaths) {
    const next = stmtNextCanonical.get(fp) as
      | (DeliverableDbSyncRow & {
          content_mtime: number | null;
          removed_from_source: number;
        })
      | undefined;
    if (!next) continue;
    if (Number(next.removed_from_source) === 0) {
      if (next.content_mtime === null) {
        // Demote any retired rows that previously held the canonical 32 KiB FTS body
        // before promoting the surviving active row, preserving the single-body-per-path invariant.
        const retiredHolders = stmtRetiredWithBody.all(fp) as unknown as DeliverableDbSyncRow[];
        for (const retired of retiredHolders) {
          stmtClearRetiredMtime.run(Number(retired.rowid));
          indexDbRow(retired);
        }
        indexDbRow(next);
      }
    } else if (retiredAt !== undefined && retiredAt > 0) {
      if (stmtInvalidateTemporal === undefined) {
        try {
          stmtInvalidateTemporal = db.prepare(
            `UPDATE search_temporal
             SET invalid_at = COALESCE(invalid_at, ?), updated_at = ?
             WHERE entity_kind = 'deliverable' AND entity_id = ?`,
          );
        } catch {
          stmtInvalidateTemporal = null;
        }
      }
      stmtInvalidateTemporal?.run(retiredAt, retiredAt, fp);
    }
  }
}

/**
 * Non-destructively synchronizes front-stage `deliverables` rows for a single issue
 * (scanning both `body` and `meta.result`, stripping markdown code blocks first).
 *
 * - NEVER physically `DELETE`s previously human-exposed rows (`human_exposed_at IS NOT NULL`)
 *   and NEVER uses `INSERT OR REPLACE` (preserving stable `rowid` and monotonic `human_exposed_at`).
 * - Matches existing rows by `file_path` for incremental `UPDATE ... WHERE rowid = ?`.
 * - Marks disappeared exposed rows with `removed_from_source = 1` (preserving historical rows for
 *   audit/`includeInvalidated` while excluding them from default live RO search);
 *   cleans up disappeared pure unexposed draft rows (`human_exposed_at IS NULL`).
 */
export function syncIssueDeliverablesDetailedInTx(
  db: DatabaseSync,
  issue: {
    id: string;
    title: string;
    body: string;
    updatedAt: number;
    meta: Record<string, unknown> | string;
    rootId?: string;
  },
  preExtractedBodies?: ReadonlyMap<string, PreExtractedDeliverableBody | null>,
  extractOpts?: ExtractLinksOptions,
  preHashedFiles?: ReadonlyMap<string, string | null>,
): IssueDeliverableSyncResult {
  const metaObj = typeof issue.meta === 'string' ? safeJson(issue.meta) : (issue.meta ?? {});
  const hasVersionHash = hasDeliverablesVersionHashCol(db);

  const existingRows = db
    .prepare(
      `SELECT rowid, file_n, file_path, human_exposed_at, removed_from_source, at, content_mtime, content_hash${hasVersionHash ? ', version_hash' : ''}
       FROM deliverables
       WHERE source_kind = 'issue' AND source_id = ? AND message_id NOT LIKE 'inbox:%' AND message_id NOT LIKE 'merge:%'
       ORDER BY file_n ASC, rowid ASC`,
    )
    .all(issue.id) as unknown as ExistingDeliverableRow[];

  const existingPathSet = new Set(existingRows.map((row) => row.file_path));
  const mergedExtractOpts: ExtractLinksOptions =
    existingPathSet.size > 0
      ? {
          ...extractOpts,
          preserveExistingPaths: extractOpts?.preserveExistingPaths
            ? new Set([...extractOpts.preserveExistingPaths, ...existingPathSet])
            : existingPathSet,
        }
      : (extractOpts ?? {});
  const files = extractIssueLinks(issue.body ?? '', metaObj, mergedExtractOpts);

  const newPathSet = new Set(files.map((f) => f.path));
  const canonicalByPath = new Map<string, ExistingDeliverableRow>();
  const duplicateRows: ExistingDeliverableRow[] = [];

  for (const row of existingRows) {
    const prev = canonicalByPath.get(row.file_path);
    if (!prev) {
      canonicalByPath.set(row.file_path, row);
    } else if (prev.human_exposed_at === null && row.human_exposed_at !== null) {
      duplicateRows.push(prev);
      canonicalByPath.set(row.file_path, row);
    } else {
      duplicateRows.push(row);
    }
  }

  const usedFileNs = new Set<number>();
  const retiredOrDeletedPaths = new Set<string>();
  const stmtMarkRemoved = db.prepare(
    `UPDATE deliverables SET removed_from_source = 1 WHERE rowid = ?`,
  );
  const stmtDeleteRow = db.prepare(`DELETE FROM deliverables WHERE rowid = ?`);

  const retireRemovedRow = (row: ExistingDeliverableRow): void => {
    if (row.human_exposed_at !== null) {
      usedFileNs.add(Number(row.file_n));
      if (Number(row.removed_from_source) === 0) {
        stmtMarkRemoved.run(Number(row.rowid));
        retiredOrDeletedPaths.add(row.file_path);
      }
    } else {
      stmtDeleteRow.run(Number(row.rowid));
      retiredOrDeletedPaths.add(row.file_path);
    }
  };

  for (const row of duplicateRows) retireRemovedRow(row);
  for (const [filePath, row] of canonicalByPath) {
    if (newPathSet.has(filePath)) usedFileNs.add(Number(row.file_n));
    else retireRemovedRow(row);
  }

  promoteCanonicalBodiesAfterRetireOrDeleteInTx(
    db,
    retiredOrDeletedPaths,
    preExtractedBodies,
    issue.updatedAt,
  );
  if (files.length === 0) return { count: 0, newOrUpdatedCount: 0 };

  const alreadyLatched = existingRows.some((r) => r.human_exposed_at !== null);
  const needsExposureCheck = files.some((f) => {
    const existing = canonicalByPath.get(f.path);
    return !existing || existing.human_exposed_at === null;
  });
  const exposedAt =
    needsExposureCheck &&
    (alreadyLatched ||
      isIssueHumanExposed(db, issue.id))
      ? issue.updatedAt
      : null;

  const noteId =
    typeof metaObj.note === 'string' && metaObj.note.trim() ? metaObj.note.trim() : `body:${issue.id}`;
  const fromActor = issue.rootId ?? 'root';
  const title = issue.title ?? '';

  const stmtUpdate = db.prepare(
    hasVersionHash
      ? `UPDATE deliverables
         SET file_name = ?,
             file_format = ?,
             file_role = ?,
             message_id = ?,
             from_actor = ?,
             at = ?,
             title = ?,
             removed_from_source = 0,
             human_exposed_at = COALESCE(human_exposed_at, ?),
             version_hash = ?
         WHERE rowid = ?`
      : `UPDATE deliverables
         SET file_name = ?,
             file_format = ?,
             file_role = ?,
             message_id = ?,
             from_actor = ?,
             at = ?,
             title = ?,
             removed_from_source = 0,
             human_exposed_at = COALESCE(human_exposed_at, ?)
         WHERE rowid = ?`,
  );
  const stmtInsert = db.prepare(
    hasVersionHash
      ? `INSERT INTO deliverables
          (source_kind, source_id, file_n, file_path, file_name, file_format, file_role, message_id, from_actor, at, from_feed, title, human_exposed_at, removed_from_source, version_hash)
         VALUES ('issue', ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, 0, ?)`
      : `INSERT INTO deliverables
          (source_kind, source_id, file_n, file_path, file_name, file_format, file_role, message_id, from_actor, at, from_feed, title, human_exposed_at, removed_from_source)
         VALUES ('issue', ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, 0)`,
  );

  let newOrUpdatedCount = 0;
  for (const f of files) {
    const existing = canonicalByPath.get(f.path);
    const nextVersionHash = preHashedFiles?.get(f.path) ?? null;
    let rowid: number;
    let fileN: number;
    if (existing) {
      rowid = Number(existing.rowid);
      fileN = Number(existing.file_n);
      const wasRemoved = Number(existing.removed_from_source) === 1;
      const prevVersionHash = hasVersionHash ? (existing.version_hash ?? null) : null;
      const contentChanged = Boolean(
        nextVersionHash !== null &&
          prevVersionHash !== null &&
          nextVersionHash !== prevVersionHash,
      );
      const isUpdated = wasRemoved || contentChanged;
      if (isUpdated) newOrUpdatedCount += 1;
      const existingAt = Number(existing.at ?? 0);
      const nextAt = isUpdated || existingAt <= 0 ? issue.updatedAt : existingAt;
      const storedVersionHash = nextVersionHash ?? prevVersionHash;
      if (hasVersionHash) {
        stmtUpdate.run(
          f.name, f.format, f.role, noteId, fromActor, nextAt, title, exposedAt, storedVersionHash, rowid,
        );
      } else {
        stmtUpdate.run(f.name, f.format, f.role, noteId, fromActor, nextAt, title, exposedAt, rowid);
      }
    } else {
      newOrUpdatedCount += 1;
      fileN = allocateNextFileN(usedFileNs, 0);
      const res = hasVersionHash
        ? stmtInsert.run(
            issue.id, fileN, f.path, f.name, f.format, f.role, noteId, fromActor, issue.updatedAt, title, exposedAt, nextVersionHash,
          )
        : stmtInsert.run(
            issue.id, fileN, f.path, f.name, f.format, f.role, noteId, fromActor, issue.updatedAt, title, exposedAt,
          );
      rowid = Number(res.lastInsertRowid);
    }
    indexDeliverableRowInTx(db, {
      rowid, sourceKind: 'issue', sourceId: issue.id, fileN,
      filePath: f.path, fileName: f.name, fromActor, title, preExtractedBodies,
    });
  }
  return { count: files.length, newOrUpdatedCount };
}

export function syncIssueDeliverablesInTx(
  db: DatabaseSync,
  issue: {
    id: string;
    title: string;
    body: string;
    updatedAt: number;
    meta: Record<string, unknown> | string;
    rootId?: string;
  },
  preExtractedBodies?: ReadonlyMap<string, PreExtractedDeliverableBody | null>,
  extractOpts?: ExtractLinksOptions,
  preHashedFiles?: ReadonlyMap<string, string | null>,
): number {
  return syncIssueDeliverablesDetailedInTx(db, issue, preExtractedBodies, extractOpts, preHashedFiles).count;
}
