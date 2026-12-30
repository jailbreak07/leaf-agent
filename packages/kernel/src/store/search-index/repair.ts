import { DatabaseSync } from 'node:sqlite';
import { FTS5_LEXICAL_V2_DDL, hasTable } from '../schema.ts';
import { rebuildAllSearchIndexesInTx } from './rebuild.ts';
import { flushPendingDeliverableBodies } from './pending.ts';
import { resetSearchIndexStmtCache, getStmts } from './statements.ts';

const DERIVED_FTS_TABLES = ['issues_fts_v2','inbox_fts_v2','messages_meta_fts_v2','deliverables_fts_v3'] as const;
const DERIVED_FTS_TRIGGERS = ['trg_issues_fts_v2_ad','trg_inbox_fts_v2_ad','trg_messages_meta_fts_v2_ad','trg_deliverables_fts_v3_ad'] as const;
const CORE_AUTHORITATIVE_TABLES = ['actors','issues','inbox','messages_meta','deliverables','kernel_meta'] as const;
const healingFtsDbs = new WeakSet<DatabaseSync>();
let ftsShadowVacuumRepairHandler: ((dbFilePath: string) => void) | null = null;
export function registerFtsShadowVacuumRepairHandler(handler: (dbFilePath: string) => void): void { ftsShadowVacuumRepairHandler = handler; }
export function withFtsWriteSelfHeal<T>(db: DatabaseSync, fn: () => T): T { try { return fn(); } catch (err) { if (isSqliteFtsCorruptCandidate(err) && tryHealCorruptDerivedFts(db)) return fn(); throw err; } }

export function isSqliteFtsCorruptCandidate(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { errcode?: unknown; code?: unknown; errstr?: unknown; message?: unknown };
  if (typeof e.errcode === 'number' && Number.isInteger(e.errcode) && e.errcode > 0) {
    return (e.errcode & 0xff) === 11;
  }
  if (typeof e.code === 'string' && /^SQLITE_CORRUPT(?:_|$)/i.test(e.code)) return true;
  const msg = typeof e.errstr === 'string' ? e.errstr : typeof e.message === 'string' ? e.message : '';
  return /\bSQLITE_CORRUPT(?:_VTAB)?\b|database disk image is malformed|fts5: corrupt/i.test(msg);
}

function isDerivedFtsTableOrShadow(name: string): boolean {
  return DERIVED_FTS_TABLES.some((fts) => name === fts || name.startsWith(`${fts}_`));
}

/**
 * Verifies that ONLY derived contentless FTS5 virtual tables are corrupted while all
 * authoritative base tables pass `PRAGMA quick_check(table)`, then drops, recreates,
 * and rebuilds the 4 FTS5 virtual tables in-place. Returns `false` fail-closed if no
 * FTS5 corruption is detected or if any base table is corrupt.
 */
export function tryHealCorruptDerivedFts(db: DatabaseSync): boolean {
  if (healingFtsDbs.has(db)) return false;
  healingFtsDbs.add(db);
  try {
    let corruptFtsDetected = false;
    for (const ftsTbl of DERIVED_FTS_TABLES) {
      if (!hasTable(db, ftsTbl)) continue;
      try {
        db.exec(`INSERT INTO ${ftsTbl}(${ftsTbl}) VALUES('integrity-check');`);
        if (hasTable(db, `${ftsTbl}_data`)) {
          const rows = db.prepare(`PRAGMA quick_check("${ftsTbl}_data")`).all() as Array<{ quick_check?: string }>;
          if (rows.length !== 1 || rows[0]?.quick_check !== 'ok') {
            corruptFtsDetected = true;
          }
        }
      } catch {
        corruptFtsDetected = true;
      }
    }
    if (!corruptFtsDetected) return false;

    // Fail-closed: ensure every authoritative base table B-tree is healthy before healing derived FTS5.
    const baseTables = new Set<string>();
    for (const core of CORE_AUTHORITATIVE_TABLES) {
      if (hasTable(db, core)) baseTables.add(core);
    }
    try {
      const masterRows = db
        .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`)
        .all() as Array<{ name?: unknown }>;
      for (const r of masterRows) {
        if (typeof r.name === 'string' && !isDerivedFtsTableOrShadow(r.name)) {
          baseTables.add(r.name);
        }
      }
    } catch {
      return false;
    }

    for (const tbl of baseTables) {
      try {
        const escaped = tbl.replaceAll('"', '""');
        const checkRows = db.prepare(`PRAGMA quick_check("${escaped}")`).all() as Array<{ quick_check?: string }>;
        if (checkRows.length !== 1 || checkRows[0]?.quick_check !== 'ok') {
          return false;
        }
      } catch {
        return false;
      }
    }

    resetSearchIndexStmtCache(db);
    for (const trg of DERIVED_FTS_TRIGGERS) {
      db.exec(`DROP TRIGGER IF EXISTS ${trg};`);
    }

    try {
      for (const ftsTbl of DERIVED_FTS_TABLES) {
        db.exec(`DROP TABLE IF EXISTS ${ftsTbl};`);
      }
    } catch (dropErr) {
      if (db.isTransaction || !ftsShadowVacuumRepairHandler) {
        return false;
      }
      const loc = db.location?.();
      if (!loc || loc === ':memory:' || !isSqliteFtsCorruptCandidate(dropErr)) {
        return false;
      }
      ftsShadowVacuumRepairHandler(loc);
    }

    db.exec(FTS5_LEXICAL_V2_DDL);
    resetSearchIndexStmtCache(db);

    if (db.isTransaction) {
      rebuildAllSearchIndexesInTx(db, { skipGraphRebuild: true });
    } else {
      db.exec('BEGIN IMMEDIATE');
      try {
        rebuildAllSearchIndexesInTx(db, { skipGraphRebuild: true });
        db.exec('COMMIT');
      } catch (rebuildErr) {
        try { db.exec('ROLLBACK'); } catch { /* ignore */ }
        throw rebuildErr;
      }
      try {
        flushPendingDeliverableBodies(db);
      } catch {
        // Non-fatal: pending rowids stay queued for retry
      }
    }
    return true;
  } catch {
    return false;
  } finally {
    healingFtsDbs.delete(db);
  }
}


