import type { DatabaseSync } from 'node:sqlite';
import {
  AUTOPILOT_CONTINUOUS, AUTOPILOT_DISCOVERY_KEY, AUTOPILOT_KEY, autopilotDirection,
  readAutopilotDiscovery, readAutopilotUntil,
} from '../../../store/src/index.ts';
import { upsertKernelMeta } from '../store/schema.ts';

export const DISCOVERY_HINT_STATE_META_KEY = 'discovery_hint_state';

function direction(deadline: number, allow: boolean) {
  return autopilotDirection(deadline === AUTOPILOT_CONTINUOUS ? 'continuous' : 'timed', allow);
}

function updateQueuedDirections(db: DatabaseSync, from: string, to: string) {
  if (from === to) return;
  db.prepare(`UPDATE inbox SET payload = replace(payload, ?, ?)
    WHERE sender_id = 'harness' AND drained_at IS NULL AND kind IN ('idle_sweep','discovery_hint')
      AND instr(payload, ?) > 0`).run(from, to, from);
}

function disableDiscoveryInTx(db: DatabaseSync, now: number) {
  db.prepare('DELETE FROM kernel_meta WHERE key IN (?, ?)').run(DISCOVERY_HINT_STATE_META_KEY, AUTOPILOT_DISCOVERY_KEY);
  db.prepare(`UPDATE inbox SET drained_at = ? WHERE drained_at IS NULL
    AND sender_id = 'harness' AND kind = 'discovery_hint'`).run(now);
}

export function recoverAutopilotInTx(db: DatabaseSync, now: number) {
  const until = readAutopilotUntil(db, now);
  if (until === null) return closeAutopilotInTx(db, now);
  if (!readAutopilotDiscovery(db, until)) {
    // Pre-opt-in leases may have both an unserved hint and an old ready-task
    // reminder authorizing discovery. Keep the task list and its delivery.
    disableDiscoveryInTx(db, now);
    updateQueuedDirections(db, direction(until, true), direction(until, false));
  }
}

export function configureDiscoveryInTx(db: DatabaseSync, now: number, previous: number | null, until: number, enabled: boolean) {
  const wasEnabled = readAutopilotDiscovery(db, previous);
  if (enabled) {
    if (!wasEnabled) db.prepare('DELETE FROM kernel_meta WHERE key = ?').run(DISCOVERY_HINT_STATE_META_KEY);
    upsertKernelMeta(db, AUTOPILOT_DISCOVERY_KEY, '1', now);
  } else {
    disableDiscoveryInTx(db, now);
  }
  if (previous !== null) {
    updateQueuedDirections(db, direction(previous, wasEnabled), direction(until, enabled));
  }
  return wasEnabled !== enabled;
}

export function closeAutopilotInTx(db: DatabaseSync, now: number, deadline?: number) {
  // A late timer must never close a replacement lease.
  if (deadline !== undefined) {
    if (!db.prepare('DELETE FROM kernel_meta WHERE key = ? AND val = ?').run(AUTOPILOT_KEY, String(deadline)).changes) return;
  } else {
    db.prepare('DELETE FROM kernel_meta WHERE key = ?').run(AUTOPILOT_KEY);
  }
  disableDiscoveryInTx(db, now);
  // Retire unconsumed nudges without touching explicit timers, worker results or active turns.
  db.prepare(`UPDATE inbox SET drained_at = ? WHERE drained_at IS NULL
    AND sender_id = 'harness' AND kind = 'idle_sweep'`).run(now);
}
