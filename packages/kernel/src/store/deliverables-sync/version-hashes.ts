import type { DatabaseSync } from 'node:sqlite';
import { hasTable } from '../schema.ts';
import {
  DELIVERABLE_VERSION_HASH_HEAD_TAIL_PREFIX,
  preHashDeliverableFilesForPaths,
  preHashOversizedDeliverableMigrationForPaths,
} from '../search-index-writer.ts';
import { extractLinks, type ExtractLinksOptions } from './links.ts';

export interface PreExtractDeliverableTextsOptions extends ExtractLinksOptions {
  readonly db?: DatabaseSync | null;
  readonly workspaceRoots?: readonly string[];
}

/**
 * Extracts unique `[[path]]` links from one or more markdown/text strings and
 * computes raw-file SHA-256 hashes (for ALL deliverable formats including PDF/binary)
 * strictly OUTSIDE SQLite `BEGIN IMMEDIATE`.
 */
export function preHashDeliverableFilesForTexts(
  texts: readonly (string | null | undefined)[],
  opts?: PreExtractDeliverableTextsOptions,
): Map<string, string | null> {
  const paths = new Set<string>();
  for (const t of texts) {
    if (!t || !t.includes('[[')) continue;
    for (const link of extractLinks(t, opts)) {
      paths.add(link.path);
    }
  }
  if (paths.size === 0) return new Map();
  return preHashDeliverableFilesForPaths(paths, {
    ...(opts?.workspaceRoots !== undefined ? { workspaceRoots: opts.workspaceRoots } : {}),
    ...(opts?.db !== undefined ? { db: opts.db } : {}),
    ...(opts?.env !== undefined ? { env: opts.env } : {}),
  });
}

const deliverablesVersionHashColCache = new WeakMap<DatabaseSync, boolean>();

export function hasDeliverablesVersionHashCol(db: DatabaseSync): boolean {
  const cached = deliverablesVersionHashColCache.get(db);
  if (cached !== undefined) return cached;
  let exists = false;
  try {
    const rows = db.prepare(`PRAGMA table_info(deliverables)`).all() as Array<{ name?: string }>;
    exists = rows.some((r) => r.name === 'version_hash');
  } catch {
    exists = false;
  }
  deliverablesVersionHashColCache.set(db, exists);
  return exists;
}

/**
 * Populates missing `deliverables.version_hash` baseline digests and refreshes existing local
 * files larger than 32 MiB (migrating legacy head-only digests to head+tail digests) from disk
 * without mutating `deliverables.at`, so the very first post-upgrade real edit triggers change
 * detection while no-op updates remain quiet.
 */
export function seedMissingDeliverableVersionHashes(
  raw: DatabaseSync,
  env: NodeJS.ProcessEnv = process.env,
): number {
  if (!hasTable(raw, 'deliverables')) return 0;
  const delivCols = new Set(
    (raw.prepare('PRAGMA table_info(deliverables)').all() as Array<{ name: string }>).map(
      (r) => r.name,
    ),
  );
  if (!delivCols.has('version_hash')) return 0;
  const removedFilter = delivCols.has('removed_from_source') ? 'AND removed_from_source = 0' : '';
  const nullRows = raw
    .prepare(
      `SELECT DISTINCT file_path
       FROM deliverables
       WHERE version_hash IS NULL
         ${removedFilter}`,
    )
    .all() as Array<{ file_path: string }>;
  const existingRows = raw
    .prepare(
      `SELECT DISTINCT file_path
       FROM deliverables
       WHERE version_hash IS NOT NULL
         AND version_hash NOT LIKE '${DELIVERABLE_VERSION_HASH_HEAD_TAIL_PREFIX}%'
         ${removedFilter}`,
    )
    .all() as Array<{ file_path: string }>;

  const nullPaths = nullRows
    .map((r) => r.file_path)
    .filter((fp): fp is string => typeof fp === 'string' && fp.length > 0);
  const existingPaths = existingRows
    .map((r) => r.file_path)
    .filter((fp): fp is string => typeof fp === 'string' && fp.length > 0);
  if (nullPaths.length === 0 && existingPaths.length === 0) return 0;

  const nullUpdates: Array<[string, string]> = [];
  if (nullPaths.length > 0) {
    const hashed = preHashDeliverableFilesForPaths(nullPaths, { db: raw, env });
    for (const [fp, digest] of hashed) {
      if (digest !== null) nullUpdates.push([digest, fp]);
    }
  }

  const oversizedUpdates: Array<[string, string, string]> = [];
  if (existingPaths.length > 0) {
    const migrations = preHashOversizedDeliverableMigrationForPaths(existingPaths, { db: raw, env });
    for (const [fp, info] of migrations) {
      if (info !== null) {
        oversizedUpdates.push([info.current, fp, info.legacyHeadOnly]);
      }
    }
  }
  if (nullUpdates.length === 0 && oversizedUpdates.length === 0) return 0;

  const apply = (): number => {
    let updated = 0;
    if (nullUpdates.length > 0) {
      const stmtNull = raw.prepare(
        `UPDATE deliverables
         SET version_hash = ?
         WHERE file_path = ?
           AND version_hash IS NULL
           ${removedFilter}`,
      );
      for (const [digest, fp] of nullUpdates) {
        updated += Number(stmtNull.run(digest, fp).changes ?? 0);
      }
    }
    if (oversizedUpdates.length > 0) {
      const stmtOversized = raw.prepare(
        `UPDATE deliverables
         SET version_hash = ?
         WHERE file_path = ?
           AND version_hash IN (?)
           ${removedFilter}`,
      );
      for (const [current, fp, legacyHeadOnly] of oversizedUpdates) {
        updated += Number(stmtOversized.run(current, fp, legacyHeadOnly).changes ?? 0);
      }
    }
    return updated;
  };
  if (raw.isTransaction) return apply();
  raw.exec('BEGIN IMMEDIATE');
  try {
    const updated = apply();
    raw.exec('COMMIT');
    return updated;
  } catch (err) {
    try { raw.exec('ROLLBACK'); } catch { /* preserve original error */ }
    throw err;
  }
}
