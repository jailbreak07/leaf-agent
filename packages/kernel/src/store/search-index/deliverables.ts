import { DatabaseSync } from 'node:sqlite';
import { normalizeSearchIndexText, redactSecrets } from '../../../../platform/src/index.ts';
import { getStmts, type CachedSearchIndexStatements } from './statements.ts';
import { extractDeliverableBodyFromDisk, statIndexableDeliverableFile, isIndexableDeliverablePath, toDeliverableIndexRow, type PreExtractedDeliverableBody } from './deliverable-io.ts';
import { enqueueExistingDeliverablesRefreshInTx, enqueuePendingDeliverableBodyRowid, isDeliverableFtsMetaStale, computeDeliverableFtsMetaSig } from './pending.ts';
import { withFtsWriteSelfHeal } from './repair.ts';
import { syncDeliverableGraphAndTemporalInTx } from './graph.ts';
export interface DeliverableIndexInput {
  rowid?: number;
  sourceKind: string;
  sourceId: string;
  fileN: number;
  filePath: string;
  fileName: string;
  fromActor: string;
  title: string;
  /**
   * Optional pre-extracted body from `preExtractDeliverableBodyFromDisk`.
   * When provided (including explicit `null` when file is absent/non-indexable),
   * `indexDeliverableInTx` performs ZERO filesystem I/O inside the SQLite write transaction.
   */
  preExtractedBody?: PreExtractedDeliverableBody | null;
}

export function indexDeliverableInTx(db: DatabaseSync, row: DeliverableIndexInput): void {
  withFtsWriteSelfHeal(db, () => indexDeliverableInTxInner(db, row));
}

function indexDeliverableInTxInner(db: DatabaseSync, row: DeliverableIndexInput): void {
  const stmts = getStmts(db);
  const rowid =
    row.rowid ??
    Number(
      (
        stmts.selDeliverableRowid.get(
          row.sourceKind,
          row.sourceId,
          row.fileN,
          row.filePath,
        ) as { rowid?: number } | undefined
      )?.rowid ?? 0,
    );
  if (!rowid) return;
  syncDeliverableGraphAndTemporalInTx(stmts, rowid, row);
  const refOrPath = [row.fileName, row.filePath, row.fromActor].filter(Boolean).join(' ');
  const normTitle = normalizeSearchIndexText(redactSecrets(row.title ?? ''));
  const normRefOrPath = normalizeSearchIndexText(refOrPath);
  const normSourceId = normalizeSearchIndexText(row.sourceId ?? '');
  const metaSig = computeDeliverableFtsMetaSig(normTitle, normRefOrPath, normSourceId);

  if (stmts.delDeliverableFtsV3 && stmts.insDeliverableFtsV3) {
    const canonicalRowid = Number(
      (stmts.selCanonicalDeliverableRowid.get(row.filePath) as { rowid?: number | null } | undefined)?.rowid ??
        rowid,
    );
    const isCanonical = canonicalRowid === rowid;

    // Path-deduplication: only the canonical MIN(rowid) for each file_path indexes
    // the bounded 256 KiB body into deliverables_fts_v3. Duplicate-path rows index metadata
    // only (body='') to eliminate 2.86x duplicate FTS5 postings while remaining searchable by
    // title, ref_or_path, and issue_id.
    if (!isCanonical) {
      stmts.delDeliverableFtsV3.run(rowid);
      stmts.insDeliverableFtsV3.run(rowid, normTitle, normRefOrPath, normSourceId, '');
      stmts.upsertDeliverableFtsMeta?.run(rowid, metaSig);

      const canonicalRow = stmts.selDeliverableRowByRowid?.get(canonicalRowid) as
        | {
            rowid: number;
            source_kind: string;
            source_id: string;
            file_n: number;
            file_path: string;
            file_name: string;
            from_actor: string;
            title: string;
            content_mtime: number | null;
            content_hash: string | null;
            content_excerpt: string | null;
          }
        | undefined;

      if (row.preExtractedBody !== undefined) {
        if (row.preExtractedBody !== null) {
          stmts.updDeliverableHashAndExcerpt?.run(
            row.preExtractedBody.hash,
            row.preExtractedBody.excerpt,
            rowid,
          );
          if (
            canonicalRow &&
            (canonicalRow.content_mtime === null ||
              Number(canonicalRow.content_mtime) !== row.preExtractedBody.mtimeMs)
          ) {
            indexDeliverableInTx(db, {
              rowid: Number(canonicalRow.rowid),
              sourceKind: canonicalRow.source_kind,
              sourceId: canonicalRow.source_id,
              fileN: Number(canonicalRow.file_n),
              filePath: canonicalRow.file_path,
              fileName: canonicalRow.file_name,
              fromActor: canonicalRow.from_actor,
              title: canonicalRow.title ?? '',
              preExtractedBody: row.preExtractedBody,
            });
          }
        }
      } else if (db.isTransaction) {
        if (canonicalRow) {
          if (canonicalRow.content_hash !== null || canonicalRow.content_excerpt !== null) {
            stmts.updDeliverableHashAndExcerpt?.run(
              canonicalRow.content_hash,
              canonicalRow.content_excerpt !== null ? redactSecrets(canonicalRow.content_excerpt) : null,
              rowid,
            );
          }
          if (canonicalRow.content_mtime === null && isIndexableDeliverablePath(row.filePath)) {
            enqueuePendingDeliverableBodyRowid(db, canonicalRowid, false);
          }
        }
      } else if (canonicalRow) {
        const diskStat = statIndexableDeliverableFile(row.filePath, { db });
        if (
          diskStat &&
          (canonicalRow.content_mtime === null || Number(canonicalRow.content_mtime) !== diskStat.mtimeMs)
        ) {
          const preExtracted = extractDeliverableBodyFromDisk(diskStat);
          if (preExtracted) {
            indexDeliverableInTx(db, toDeliverableIndexRow(canonicalRow, preExtracted));
            stmts.updDeliverableHashAndExcerpt?.run(preExtracted.hash, preExtracted.excerpt, rowid);
          }
        } else if (canonicalRow.content_hash !== null || canonicalRow.content_excerpt !== null) {
          stmts.updDeliverableHashAndExcerpt?.run(
            canonicalRow.content_hash,
            canonicalRow.content_excerpt !== null ? redactSecrets(canonicalRow.content_excerpt) : null,
            rowid,
          );
        }
      }
      return;
    }

    type DeliverableContentMetaRow = {
      content_mtime?: number | null;
      content_hash?: string | null;
      content_excerpt?: string | null;
    };

    const hasExistingContentlessBody = (existingMeta: DeliverableContentMetaRow | undefined): boolean => {
      if (!stmts.isContentlessV3) return false;
      if (existingMeta?.content_mtime === null || existingMeta?.content_mtime === undefined) return false;
      const hasIndexedBodyFact =
        Number(existingMeta.content_mtime) > 0 ||
        existingMeta.content_hash !== null ||
        (typeof existingMeta.content_excerpt === 'string' && existingMeta.content_excerpt.length > 0);
      if (!hasIndexedBodyFact) return false;
      return Boolean(stmts.selDeliverableFtsV3Exists?.get(rowid));
    };

    // Returns preserved body string, or null when existing contentless FTS5 postings must be left untouched.
    const resolvePreservedBody = (
      existingMeta: DeliverableContentMetaRow | undefined,
      existingV3: { body?: string } | undefined,
    ): string | null => {
      if (!stmts.isContentlessV3) {
        return existingV3 !== undefined &&
          typeof existingV3.body === 'string' &&
          existingV3.body.length > 0 &&
          existingMeta?.content_mtime !== null &&
          existingMeta?.content_mtime !== undefined
          ? existingV3.body
          : '';
      }
      if (hasExistingContentlessBody(existingMeta)) {
        // Preserve existing 32 KiB contentless FTS5 postings when metadata is unchanged;
        // when title/ref/source metadata changed while the file is missing on disk, refresh
        // the FTS row with updated metadata + preserved content_excerpt to eliminate ghost titles.
        if (!isDeliverableFtsMetaStale(stmts, rowid, row.title ?? '', normTitle, metaSig)) {
          return null;
        }
        return typeof existingMeta?.content_excerpt === 'string' && existingMeta.content_excerpt.length > 0
          ? normalizeSearchIndexText(redactSecrets(existingMeta.content_excerpt))
          : '';
      }
      if (
        existingMeta?.content_mtime !== null &&
        existingMeta?.content_mtime !== undefined &&
        typeof existingMeta.content_excerpt === 'string' &&
        existingMeta.content_excerpt.length > 0
      ) {
        return normalizeSearchIndexText(redactSecrets(existingMeta.content_excerpt));
      }
      return '';
    };

    let normBody = '';
    if (row.preExtractedBody !== undefined) {
      if (row.preExtractedBody !== null) {
        normBody = row.preExtractedBody.normBody;
        stmts.updDeliverableContentMeta?.run(
          row.preExtractedBody.mtimeMs,
          row.preExtractedBody.hash,
          row.preExtractedBody.excerpt,
          rowid,
        );
        stmts.updDeliverableSiblingsHashAndExcerpt?.run(
          row.preExtractedBody.hash,
          row.preExtractedBody.excerpt,
          row.filePath,
          rowid,
        );
      } else {
        const existingMeta = stmts.selDeliverableContentMeta?.get(rowid) as
          | DeliverableContentMetaRow
          | undefined;
        const existingV3 = !stmts.isContentlessV3
          ? (stmts.selDeliverableFtsV3Body?.get(rowid) as { body?: string } | undefined)
          : undefined;
        const preserved = resolvePreservedBody(existingMeta, existingV3);
        if (preserved === null) return;
        normBody = preserved;
      }
    } else if (db.isTransaction) {
      // Enforce ZERO synchronous filesystem I/O inside BEGIN IMMEDIATE: preserve any existing
      // body in memory and enqueue this canonical rowid for post-commit extraction via flushPendingDeliverableBodies.
      if (!stmts.isContentlessV3) {
        const existingV3 = stmts.selDeliverableFtsV3Body?.get(rowid) as { body?: string } | undefined;
        normBody = existingV3?.body ?? '';
      } else {
        const existingMeta = stmts.selDeliverableContentMeta?.get(rowid) as
          | DeliverableContentMetaRow
          | undefined;
        if (hasExistingContentlessBody(existingMeta)) {
          // Preserve existing 32 KiB contentless FTS5 postings during the tx; post-commit flush will
          // refresh title+body only if the file still exists on disk.
          enqueuePendingDeliverableBodyRowid(db, rowid, true);
          return;
        }
        if (typeof existingMeta?.content_excerpt === 'string' && existingMeta.content_excerpt.length > 0) {
          normBody = normalizeSearchIndexText(redactSecrets(existingMeta.content_excerpt));
        }
      }
      enqueuePendingDeliverableBodyRowid(db, rowid, stmts.isContentlessV3);
    } else {
      const existingV3 = !stmts.isContentlessV3
        ? (stmts.selDeliverableFtsV3Body?.get(rowid) as { body?: string } | undefined)
        : undefined;
      const existingMeta = stmts.selDeliverableContentMeta?.get(rowid) as
        | DeliverableContentMetaRow
        | undefined;
      const diskStat = statIndexableDeliverableFile(row.filePath, { db });
      if (diskStat) {
        const cachedMtime =
          existingMeta?.content_mtime !== null && existingMeta?.content_mtime !== undefined
            ? Number(existingMeta.content_mtime)
            : null;
        if (
          !stmts.isContentlessV3 &&
          existingV3 !== undefined &&
          cachedMtime !== null &&
          cachedMtime === diskStat.mtimeMs
        ) {
          normBody = existingV3.body ?? '';
        } else {
          const preExtracted = extractDeliverableBodyFromDisk(diskStat);
          if (preExtracted) {
            normBody = preExtracted.normBody;
            stmts.updDeliverableContentMeta?.run(
              preExtracted.mtimeMs,
              preExtracted.hash,
              preExtracted.excerpt,
              rowid,
            );
            stmts.updDeliverableSiblingsHashAndExcerpt?.run(
              preExtracted.hash,
              preExtracted.excerpt,
              row.filePath,
              rowid,
            );
          }
        }
      } else {
        const preserved = resolvePreservedBody(existingMeta, existingV3);
        if (preserved === null) return;
        normBody = preserved;
      }
    }

    stmts.delDeliverableFtsV3.run(rowid);
    stmts.insDeliverableFtsV3.run(rowid, normTitle, normRefOrPath, normSourceId, normBody);
    stmts.upsertDeliverableFtsMeta?.run(rowid, metaSig);
  }
}

