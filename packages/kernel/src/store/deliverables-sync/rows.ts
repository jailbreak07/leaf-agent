import type { DatabaseSync } from 'node:sqlite';
import { indexDeliverableInTx, type PreExtractedDeliverableBody } from '../search-index-writer.ts';
import type { ExtractedLink } from './links.ts';
import { hasDeliverablesVersionHashCol } from './version-hashes.ts';

export interface IssueDeliverableSyncResult {
  readonly count: number;
  readonly newOrUpdatedCount: number;
}

export function allocateNextFileN(usedFileNs: Set<number>, startAt = 0): number {
  let candidate = startAt;
  while (usedFileNs.has(candidate)) {
    candidate += 1;
  }
  usedFileNs.add(candidate);
  return candidate;
}

export function indexDeliverableRowInTx(
  db: DatabaseSync,
  row: {
    rowid: number;
    sourceKind: string;
    sourceId: string;
    fileN: number;
    filePath: string;
    fileName: string;
    fromActor: string;
    title: string;
    preExtractedBodies?: ReadonlyMap<string, PreExtractedDeliverableBody | null>;
    preExtractedBody?: PreExtractedDeliverableBody | null;
  },
): void {
  const hasPreExtracted =
    row.preExtractedBody !== undefined || Boolean(row.preExtractedBodies?.has(row.filePath));
  const resolvedPreExtracted =
    row.preExtractedBody !== undefined
      ? row.preExtractedBody
      : (row.preExtractedBodies?.get(row.filePath) ?? null);
  indexDeliverableInTx(db, {
    rowid: row.rowid,
    sourceKind: row.sourceKind,
    sourceId: row.sourceId,
    fileN: row.fileN,
    filePath: row.filePath,
    fileName: row.fileName,
    fromActor: row.fromActor,
    title: row.title,
    ...(hasPreExtracted ? { preExtractedBody: resolvedPreExtracted } : {}),
  });
}

export function upsertDeliverableNonDestructiveInTx(
  db: DatabaseSync,
  row: {
    sourceKind: string;
    sourceId: string;
    file: ExtractedLink;
    preferredFileN?: number;
    messageId: string;
    fromActor: string;
    at: number;
    fromFeed: number;
    title: string;
    humanExposedAt: number | null;
    preExtractedBody?: PreExtractedDeliverableBody | null;
    versionHash?: string | null;
  },
): void {
  const { file } = row;
  const preferredFileN = row.preferredFileN ?? file.n;
  const hasVersionHash = hasDeliverablesVersionHashCol(db);
  const existing = db
    .prepare(
      `SELECT rowid, file_n, at, removed_from_source${hasVersionHash ? ', version_hash' : ''}
       FROM deliverables
       WHERE source_kind = ? AND source_id = ? AND message_id = ? AND file_path = ?
       ORDER BY rowid ASC LIMIT 1`,
    )
    .get(row.sourceKind, row.sourceId, row.messageId, file.path) as
    | {
        rowid: number;
        file_n: number;
        at: number;
        removed_from_source?: number;
        version_hash?: string | null;
      }
    | undefined;

  let rowid: number;
  let fileN: number;
  const incomingHash = row.versionHash ?? null;
  if (existing) {
    rowid = Number(existing.rowid);
    fileN = Number(existing.file_n);
    const prevAt = Number(existing.at ?? 0);
    const wasRemoved = Number(existing.removed_from_source ?? 0) === 1;
    const prevHash = hasVersionHash ? (existing.version_hash ?? null) : null;
    const hashChanged = Boolean(
      incomingHash !== null && prevHash !== null && incomingHash !== prevHash,
    );
    const effectiveAt =
      wasRemoved || hashChanged || !Number.isFinite(prevAt) || prevAt <= 0 ? row.at : prevAt;
    const effectiveHash = incomingHash ?? prevHash;
    if (hasVersionHash) {
      db.prepare(
        `UPDATE deliverables
         SET file_name = ?,
             file_format = ?,
             file_role = ?,
             from_actor = ?,
             at = ?,
             from_feed = ?,
             title = ?,
             removed_from_source = 0,
             human_exposed_at = COALESCE(human_exposed_at, ?),
             version_hash = ?
         WHERE rowid = ?`,
      ).run(
        file.name,
        file.format,
        file.role,
        row.fromActor,
        effectiveAt,
        row.fromFeed,
        row.title,
        row.humanExposedAt,
        effectiveHash,
        rowid,
      );
    } else {
      db.prepare(
        `UPDATE deliverables
         SET file_name = ?,
             file_format = ?,
             file_role = ?,
             from_actor = ?,
             at = ?,
             from_feed = ?,
             title = ?,
             removed_from_source = 0,
             human_exposed_at = COALESCE(human_exposed_at, ?)
         WHERE rowid = ?`,
      ).run(
        file.name,
        file.format,
        file.role,
        row.fromActor,
        effectiveAt,
        row.fromFeed,
        row.title,
        row.humanExposedAt,
        rowid,
      );
    }
  } else {
    const usedNs = new Set(
      (
        db
          .prepare(`SELECT file_n FROM deliverables WHERE source_kind = ? AND source_id = ?`)
          .all(row.sourceKind, row.sourceId) as Array<{ file_n: number }>
      ).map((r) => Number(r.file_n)),
    );
    fileN = allocateNextFileN(usedNs, preferredFileN);
    const res = hasVersionHash
      ? db
          .prepare(
            `INSERT INTO deliverables
              (source_kind, source_id, file_n, file_path, file_name, file_format, file_role, message_id, from_actor, at, from_feed, title, human_exposed_at, removed_from_source, version_hash)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`,
          )
          .run(
            row.sourceKind, row.sourceId, fileN, file.path, file.name, file.format, file.role,
            row.messageId, row.fromActor, row.at, row.fromFeed, row.title, row.humanExposedAt, incomingHash,
          )
      : db
          .prepare(
            `INSERT INTO deliverables
              (source_kind, source_id, file_n, file_path, file_name, file_format, file_role, message_id, from_actor, at, from_feed, title, human_exposed_at, removed_from_source)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`,
          )
          .run(
            row.sourceKind, row.sourceId, fileN, file.path, file.name, file.format, file.role,
            row.messageId, row.fromActor, row.at, row.fromFeed, row.title, row.humanExposedAt,
          );
    rowid = Number(res.lastInsertRowid);
  }
  indexDeliverableRowInTx(db, {
    rowid, sourceKind: row.sourceKind, sourceId: row.sourceId, fileN,
    filePath: file.path, fileName: file.name, fromActor: row.fromActor, title: row.title,
    ...(row.preExtractedBody !== undefined ? { preExtractedBody: row.preExtractedBody } : {}),
  });
}
