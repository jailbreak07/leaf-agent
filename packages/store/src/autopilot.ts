import type { DatabaseSync, StatementSync } from 'node:sqlite';

// The workspace lease lives in kernel_meta, in the same transaction as its inbox timer.
// One-shot rounds do not enable the periodic lease. Infinity would become null over JSON.
export const AUTOPILOT_KEY = 'autopilotUntil';
export const AUTOPILOT_DISCOVERY_KEY = 'autopilotDiscovery';
export const AUTOPILOT_ROUND_KEY = 'autopilotOnce';
// Deadlines and inbox sequences belong to one history epoch. Keep clearing
// the old reset spellings alongside the keys used by the readers and writers.
export const AUTOPILOT_HISTORY_KEYS = [
  AUTOPILOT_KEY, AUTOPILOT_DISCOVERY_KEY, AUTOPILOT_ROUND_KEY, 'autopilot_until', 'autopilot_round',
] as const;
export const AUTOPILOT_CONTINUOUS = Number.MAX_SAFE_INTEGER;
export const AUTOPILOT_WRAPUP = 'autopilot:wrapup';
// The lease owns this timer. Listing it as independently cancellable would
// let a generic timer cancellation silently discard the end-of-session summary.
export const VISIBLE_TIMER_SQL = `NOT (sender_id = 'harness' AND dedup_key IS '${AUTOPILOT_WRAPUP}')`;

const readers = new WeakMap<DatabaseSync, StatementSync>();

function readMeta(db: DatabaseSync, key: string) {
  let read = readers.get(db);
  if (!read) {
    read = db.prepare('SELECT val FROM kernel_meta WHERE key = ?');
    readers.set(db, read);
  }
  return read.get(key)?.val;
}

export function readAutopilotUntil(db: DatabaseSync, now = Date.now()): number | null {
  const until = Number(readMeta(db, AUTOPILOT_KEY));
  return Number.isSafeInteger(until) && until > now ? until : null;
}

export function readAutopilotDiscovery(db: DatabaseSync, until: number | null): boolean {
  return until !== null && readMeta(db, AUTOPILOT_DISCOVERY_KEY) === '1';
}

// A one-shot round owns an ordered set of inbox deliveries. The first is the
// Owner's control event. No time window or actor status implies membership.
export function readAutopilotRound(db: DatabaseSync): number[] {
  const value = readMeta(db, AUTOPILOT_ROUND_KEY);
  if (typeof value !== 'string') return [];
  try {
    const seqs = JSON.parse(value);
    if (Array.isArray(seqs) && seqs.every(seq => Number.isSafeInteger(seq) && seq > 0)) return seqs;
  } catch { /* Invalid state cannot authorize a round or interrupt a turn. */ }
  return [];
}

export function activeAutopilotRound(db: DatabaseSync): number | null {
  const seqs = readAutopilotRound(db);
  if (!seqs.length) return null;
  // A tool step may already have drained the input while its turn still runs.
  const active = db.prepare(`SELECT 1 FROM json_each(?) s
    JOIN inbox i ON i.seq = s.value JOIN actors a ON a.id = i.target_actor_id
    WHERE a.status NOT IN ('closed','killed','exited') AND
      (i.drained_at IS NULL OR EXISTS (
        SELECT 1 FROM turn_attempt_inbox b JOIN turn_attempts t USING(actor_id, attempt_id)
        WHERE b.actor_id = a.id AND b.inbox_seq = i.seq AND t.status = 'running'
      )) LIMIT 1`).get(JSON.stringify(seqs));
  return active ? seqs[0]! : null;
}

export function autopilotDirection(mode: 'once' | 'continuous' | 'timed', allowDiscovery = mode === 'once'): string {
  return `Owner enabled ${mode} autopilot and authorized proactive work${allowDiscovery ? ' and Discovery' : ''}. ` +
    'Advance ready tasks, reusing warm workers for related follow-ups where practical. ' +
    (allowDiscovery
      ? 'When none are ready, use the discovery skill on the selected project. If only discovery projects are listed, inspect them read-only. Otherwise investigate the current workspace. '
      : 'When none are ready, wait for new work. ') +
    'Respect Owner constraints and approval boundaries. ' +
    (mode === 'once' ? 'Complete one round, report the results in main chat and stop.' :
      'Continue only while autopilot remains active in the latest world snapshot.');
}
