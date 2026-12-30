import { setImmediate as yieldLoop } from 'node:timers/promises';
import type { CasGcOptions } from './cas.ts';
import type { KernelDb } from './db.ts';
import { DEFAULT_UNREFERENCED_TRACE_INDEX_RETENTION_MS, TRACE_INDEX_EXPIRY_SQL } from './schema.ts';

// Keep the active lookups separate so SQLite uses both partial indexes.
// Steps may be linked through their owning message rather than a trace ID.
export function activeTraceSql(id: string): string {
  return `EXISTS (SELECT 1 FROM view_entries v WHERE v.active = 1 AND v.trace_id IS NOT NULL AND v.trace_id = ${id})
    OR EXISTS (SELECT 1 FROM view_entries v WHERE v.active = 1 AND v.entry_id = ${id})
    OR (${id} GLOB 'steps:*' AND EXISTS (
      SELECT 1 FROM view_entries v WHERE v.active = 1 AND v.entry_id = substr(${id}, 7)
    ))`;
}

// Historical message bodies (including externalized delegate replies) are
// not diagnostic steps. A shared file inherits protection from every alias.
export const PROTECTED_TRACE_SQL = `t.pinned = 1 OR ${activeTraceSql('t.id')}
    OR (t.id NOT GLOB 'steps:*' AND (
      EXISTS (SELECT 1 FROM messages_meta m WHERE m.trace_id = t.id AND m.kind != 'tool')
      OR EXISTS (SELECT 1 FROM messages_meta m WHERE m.id = t.id AND m.kind IN ('note', 'compact'))
    ))`;

// The age of a shared blob is not the age of its last consumer.
const EXPIRED_AND_UNUSED = `t.pinned = 0 AND ${TRACE_INDEX_EXPIRY_SQL} <= ?
  AND NOT (${PROTECTED_TRACE_SQL})
  AND NOT (t.id GLOB 'context:*' AND EXISTS (
    SELECT 1 FROM trace_context_refs r WHERE r.sha256 = t.sha256
  ))`;

export const SWEEP_EXPIRED_TRACE_INDEX_SQL = `SELECT t.id FROM trace_index t
 WHERE ${EXPIRED_AND_UNUSED} LIMIT ?`;

let nextSweep = 0;

// The Kernel has a single writer. Remember only digests acquiring a reference
// while this sweep yields, including UPSERTs that reuse both rowid and created_at.
// TEMP triggers participate in queue rollback and never change the on-disk schema.
// This also lets the quota pass check all aliases outside the write transaction.
export function watchCasWrites(db: KernelDb) {
  const name = `cas_gc_changes_${++nextSweep}`;
  const triggers: string[] = [];
  const version = db.raw.prepare('PRAGMA data_version');
  const initialVersion = version.get()!.data_version;
  const stop = () => db.raw.exec([
    ...triggers.map(trigger => `DROP TRIGGER IF EXISTS temp.${trigger};`),
    `DROP TABLE IF EXISTS temp.${name};`,
  ].join('\n'));
  const watch = (table: string, select: string, when = '', update = 'UPDATE') => {
    for (const operation of ['INSERT', update]) {
      const trigger = `${name}_${triggers.length}`;
      triggers.push(trigger);
      db.raw.exec(`CREATE TEMP TRIGGER ${trigger} AFTER ${operation} ON main.${table}
        ${when && (operation !== 'INSERT' || !when.includes('OLD.')) ? 'WHEN ' + when : ''}
        BEGIN
          INSERT INTO ${name} ${select} ON CONFLICT DO NOTHING;
        END`);
    }
  };
  try {
    db.raw.exec(`CREATE TEMP TABLE ${name}(sha256 TEXT PRIMARY KEY) WITHOUT ROWID`);
    // The only GC update to trace_index releases an old implicit step pin.
    watch('trace_index', 'VALUES (NEW.sha256)',
      "NOT (OLD.pinned = 1 AND NEW.pinned = 0 AND OLD.id GLOB 'steps:*' AND OLD.sha256 = NEW.sha256)");
    watch('trace_context_refs', 'VALUES (NEW.sha256)');
    watch('view_entries', `SELECT sha256 FROM trace_index
      WHERE id IN (NEW.trace_id, NEW.entry_id, 'steps:' || NEW.entry_id)`,
      'NEW.active = 1', 'UPDATE OF active, entry_id, trace_id');
  // `meta.systemPin` protects a diagnostic `steps:<message>` row even though
  // the message itself is not a normal retained body. A pin can be added by
  // updating only `meta` after the quota plan has yielded, so keep that digest
  // in the write delta as well.
  watch('messages_meta', 'SELECT sha256 FROM trace_index WHERE id IN (NEW.id, NEW.trace_id)',
    '', 'UPDATE OF id, trace_id, kind, meta');
  } catch (err) {
    stop();
    throw err;
  }
  return {
    name,
    stop,
    // Another connection cannot fire our TEMP triggers. Abandon stale plans.
    checkVersion() {
      if (version.get()!.data_version !== initialVersion) throw new Error('CAS GC interrupted by an external writer');
    },
  };
}

export type CasWriteGuard = ReturnType<typeof watchCasWrites>;

export function casWriter(db: KernelDb, enqueue: CasGcOptions['enqueueWrite'], guard?: CasWriteGuard) {
  return async <T>(fn: () => T) => {
    const run = () => {
      guard?.checkVersion();
      return fn();
    };
    return enqueue ? enqueue(run) : db.inTransaction(run);
  };
}
export type CasWriter = ReturnType<typeof casWriter>;

// Page by the primary key even if every step is pinned and still active.
// The usual page has no pins and needs neither a write lock nor JS rows.
export async function releaseHistoricalStepPins(db: KernelDb, write: CasWriter, guard: CasWriteGuard, limit: number) {
  const page = db.raw.prepare(`SELECT max(id) AS last, max(pinned) AS pinned FROM (
    SELECT id, pinned FROM trace_index WHERE id >= ? AND id < 'steps;' ORDER BY id LIMIT ?
  )`);
  const release = db.raw.prepare(`UPDATE trace_index
    SET pinned = 0, expires_at = COALESCE(expires_at, created_at + ?)
    WHERE id >= ? AND id <= ? AND pinned = 1
      AND NOT EXISTS (SELECT 1 FROM ${guard.name} g WHERE g.sha256 = trace_index.sha256)
      AND NOT (${activeTraceSql('trace_index.id')})
      AND NOT EXISTS (
        SELECT 1 FROM messages_meta m
        WHERE m.trace_id = trace_index.id AND m.kind = 'note'
          AND json_valid(m.meta) = 1 AND json_extract(m.meta, '$.systemPin') = 1
      )`);
  let start = 'steps:';
  for (;;) {
    const row = page.get(start, limit)!;
    if (!row.last) break;
    if (row.pinned) await write(() => release.run(DEFAULT_UNREFERENCED_TRACE_INDEX_RETENTION_MS, start, row.last));
    start = row.last + '\0';
    await yieldLoop();
  }
}

export async function sweepExpired(
  db: KernelDb, write: CasWriter, guard: CasWriteGuard | undefined, now: number, limit: number,
) {
  // SQLite cannot seek a tuple (expression, rowid) in the expression index.
  // Drain the equal-time suffix first, then seek strictly newer expirations.
  const scan = (range: string, order: string) => db.raw.prepare(`
    SELECT t.rowid AS rid, t.id, t.sha256, ${TRACE_INDEX_EXPIRY_SQL} AS expiry
    FROM trace_index t WHERE t.pinned = 0 AND ${range} ORDER BY ${order} LIMIT ?`);
  const ties = scan(`${TRACE_INDEX_EXPIRY_SQL} = ? AND t.rowid > ?`, 't.rowid');
  const later = scan(`${TRACE_INDEX_EXPIRY_SQL} > ? AND ${TRACE_INDEX_EXPIRY_SQL} <= ?`,
    `${TRACE_INDEX_EXPIRY_SQL}, t.rowid`);
  const check = db.raw.prepare(`${guard ? 'DELETE' : 'SELECT 1'} FROM trace_index AS t
    WHERE t.rowid = ? AND t.id = ? AND t.sha256 = ? AND ${EXPIRED_AND_UNUSED}
    ${guard ? `AND NOT EXISTS (SELECT 1 FROM ${guard.name} g WHERE g.sha256 = t.sha256)` : ''}`);
  const excluded = new Set<string>();
  let swept = 0;
  let expiry = -Infinity;
  let rid = 0;
  for (;;) {
    const rows = expiry === -Infinity ? [] : ties.all(expiry, rid, limit);
    if (rows.length < limit) rows.push(...later.all(expiry, now, limit - rows.length));
    if (!rows.length) break;
    if (guard) {
      swept += await write(() => {
        let deleted = 0;
        for (const row of rows) deleted += Number(check.run(row.rid, row.id, row.sha256, now).changes);
        return deleted;
      });
    } else {
      for (const row of rows) {
        if (check.get(row.rid, row.id, row.sha256, now)) excluded.add(String(row.id));
      }
      swept = excluded.size;
    }
    if (rows.length < limit) break;
    expiry = Number(rows.at(-1)!.expiry);
    rid = Number(rows.at(-1)!.rid);
    await yieldLoop();
  }
  return { swept, excluded };
}
