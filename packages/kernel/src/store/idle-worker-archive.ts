import type { DatabaseSync } from 'node:sqlite';

import { PROVEN_IDLE_CLOSE } from '../../../store/src/index.ts';

function restoreWindow(db: DatabaseSync, id: string, closedAt: number): void {
  // Terminal sweeping stamped only the then-active rows with its sweep
  // time (sometimes a later batch). Earlier compaction discards stay out.
  db.prepare(`UPDATE view_entries SET active = 1
    WHERE actor_id = ? AND active = 0 AND updated_at >= ?`).run(id, closedAt);
  db.prepare(`UPDATE trace_index SET pinned = 1 WHERE id IN (
    SELECT trace_id FROM view_entries WHERE actor_id = ? AND active = 1 AND trace_id IS NOT NULL
  )`).run(id);
}

// Preserve the proof before sync-log rotation and protect the corresponding
// window from terminal and CAS sweeps. No status, timer or wait changes here.
export function preserveIdleWorkerArchives(db: DatabaseSync): void {
  const rows = db.prepare(`INSERT OR IGNORE INTO idle_worker_archives(actor_id, closed_at)
    ${PROVEN_IDLE_CLOSE} RETURNING actor_id, closed_at`).all();
  for (const row of rows) restoreWindow(db, String(row.actor_id), Number(row.closed_at));
}

export function reviveIdleWorkerInTx(db: DatabaseSync, id: string, now: number): boolean {
  const proof = db.prepare(`SELECT closed_at FROM idle_worker_archives WHERE actor_id = ?`).get(id)
    ?? db.prepare(`SELECT ts AS closed_at FROM (${PROVEN_IDLE_CLOSE} AND a.id = ?)`).get(id);
  if (!proof) return false;
  const changed = db.prepare(`UPDATE actors SET status = 'idle', updated_at = ?
    WHERE id = ? AND kind = 'worker' AND status = 'closed' AND hold_reason IS NULL
      AND NOT EXISTS (SELECT 1 FROM turn_attempts WHERE actor_id = ? AND status = 'running')
      AND NOT EXISTS (SELECT 1 FROM worktree_leases WHERE actor_id = ? AND status IN ('active', 'waiting_node'))`)
    .run(now, id, id, id).changes;
  if (!changed) return false;
  restoreWindow(db, id, Number(proof.closed_at));
  return true;
}
