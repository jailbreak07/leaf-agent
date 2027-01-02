import { randomUUID } from 'node:crypto';
import os from 'node:os';
import { performance } from 'node:perf_hooks';
import type { DatabaseSync } from 'node:sqlite';
import { inboxDueSql, nonCancelledInboxSqlPredicate, soonFlushedSql, soonInboxReadySql } from '../../../store/src/index.ts';
import { RUNNING_DELEGATES_SQL, TIMER_INBOX_WHERE } from '../store/schema.ts';
import type { TurnScheduler } from './turn-scheduler.ts';

const MINUTE = 60_000;
const PRIOR_SIZE = 8;
const PRIOR_MS = 15 * MINUTE;

function clamp(value: number, low: number, high: number): number {
  return Math.min(high, Math.max(low, value));
}

// Called only when opening a batch. The two samples are independent:
// failures contribute to concurrency but never to execution durations.
export function planSoonBatch(durations: number[], concurrency: number[], candidate: number) {
  const k = durations.length;
  if (!k) return { threshold: PRIOR_SIZE, delay: PRIOR_MS };
  const alpha = k / (k + 8 * (1 - k / 32));
  const load = Math.max(candidate, ...concurrency);
  const sorted = durations.toSorted((a, b) => a - b);
  const position = (k - 1) * 0.75;
  const lower = Math.floor(position);
  const q = sorted[lower]! + (sorted[Math.ceil(position)]! - sorted[lower]!) * (position - lower);
  const size = clamp(Math.ceil(load * 0.75), 2, 16);
  const budget = clamp(q * clamp(load / 8, 0.5, 1), 2 * MINUTE, 25 * MINUTE);
  return {
    threshold: Math.round(PRIOR_SIZE * (1 - alpha) + alpha * size),
    delay: Math.ceil(clamp(PRIOR_MS * (1 - alpha) + alpha * budget, 2 * MINUTE, 25 * MINUTE)),
  };
}

interface Batch {
  epoch: string;
  head_seq: number;
  first_at: number;
  due_at: number;
  threshold: number;
}

interface Delivery {
  seq: number;
  ref_id: string | null;
  queued_at: number;
  sender_id: string;
  delegate: number;
  passive: number;
  membership: string | null;
}

// Wall time is used only to restore a budget. In a live process use the
// high-resolution monotonic clock, plus system uptime on hosts where it
// includes suspend. Allow for uptime's whole-second quantization.
interface Budget {
  firstAt: number;
  dueAt: number;
  monoDue: number;
  uptimeDue: number;
}

function countdown(batch: Batch, previous: Budget | undefined, now: number): Budget {
  if (previous && previous.firstAt === batch.first_at && previous.dueAt === batch.due_at) return previous;
  const left = now < batch.first_at ? 0 : Math.max(0, batch.due_at - now);
  return { firstAt: batch.first_at, dueAt: batch.due_at, monoDue: performance.now() + left, uptimeDue: os.uptime() * 1000 + left };
}

function remaining(budget: Budget): number {
  const mono = budget.monoDue - performance.now();
  const boot = budget.uptimeDue - os.uptime() * 1000;
  return boot < mono - 1000 ? boot : mono;
}

export interface SoonAlarm {
  epoch: string | null;
  inboxSeq: number;
  refId: string | null;
  fireAt: number;
  delay: number;
  budget?: Budget;
  retryWakeup?: { seq: number; ref_id: string | null };
}

// The timer transaction must have delivered a scheduled occurrence before
// it can count. This is stricter than merely passing its wall-clock date.
export const PENDING_SOON_SQL = `drained_at IS NULL AND read_urgency = 'soon'
  AND (deliver_at <= created_at OR delivered_at IS NOT NULL)
  AND ${nonCancelledInboxSqlPredicate()}
  AND NOT ${soonFlushedSql()}`;
const OBJECT = `CASE WHEN json_valid(payload) AND json_type(payload) = 'object'
  THEN payload ELSE json_object('body', payload) END`;
export const FLUSH_SOON_SQL = `UPDATE inbox SET payload =
  json_set(json_remove(${OBJECT}, '$._soonBatch'), '$._soonFlushedAt', ?)
  WHERE target_actor_id = ? AND ${PENDING_SOON_SQL}`;

// All mutations run inside the caller's SQLite write transaction. A row
// keeps its membership even if its sender is collected before the batch.
// The marker also distinguishes a partial take from a wholly new queue.
export class SoonBatches {
  private readonly scheduler: TurnScheduler;
  private readonly queue;
  private readonly batch;
  private readonly load;
  private readonly running;
  private readonly busy;
  private readonly save;
  private readonly clear;
  private readonly join;
  private readonly detach;
  private readonly flush;
  private readonly flushAll;
  private readonly targets;
  private readonly recipient;

  constructor(db: DatabaseSync, scheduler: TurnScheduler) {
    this.scheduler = scheduler;
    this.queue = db.prepare(`SELECT seq, ref_id, sender_id, MAX(created_at, deliver_at) AS queued_at,
      CASE WHEN json_valid(payload) THEN json_extract(payload, '$._soonBatch') END AS membership,
      CASE WHEN json_valid(payload) THEN COALESCE(json_extract(payload,'$.cc'),0) ELSE 0 END AS passive,
      kind IN ('message','issue_say') AND (COALESCE(json_extract(${OBJECT},'$.cc'),0)=1 OR EXISTS (
        SELECT 1 FROM actors s WHERE s.id = sender_id AND s.kind = 'worker' AND s.parent_id = target_actor_id
      )) AS delegate
      FROM inbox WHERE target_actor_id = ? AND ${PENDING_SOON_SQL} ORDER BY queued_at, seq LIMIT 16`);
    this.batch = db.prepare('SELECT * FROM soon_batches WHERE actor_id = ?');
    this.load = db.prepare('SELECT durations, concurrency FROM soon_load WHERE actor_id = ?');
    this.running = db.prepare(`SELECT count(*) AS n, count(*) FILTER (WHERE t.actor_id = ?) AS sending
      ${RUNNING_DELEGATES_SQL} ?`);
    this.busy = db.prepare(`SELECT 1 FROM actors a WHERE a.parent_id = ? AND a.kind = 'worker' AND
      (a.status = 'running' OR (a.status = 'idle' AND EXISTS (
        SELECT 1 FROM inbox i WHERE i.target_actor_id = a.id AND i.drained_at IS NULL
          AND i.read_urgency != 'next' AND i.kind != 'discovery_hint'
          AND ${inboxDueSql('i')} AND ${soonInboxReadySql('i')}
      ))) LIMIT 1`);
    this.save = db.prepare(`INSERT OR REPLACE INTO soon_batches
      (actor_id, epoch, head_seq, first_at, due_at, threshold) VALUES (?, ?, ?, ?, ?, ?)`);
    this.clear = db.prepare('DELETE FROM soon_batches WHERE actor_id = ?');
    this.join = db.prepare(`UPDATE inbox SET payload = json_set(${OBJECT}, '$._soonBatch', ?) WHERE seq = ?`);
    this.detach = db.prepare(`UPDATE inbox SET payload = json_remove(payload, '$._soonBatch') WHERE seq = ?`);
    this.flush = db.prepare(`${FLUSH_SOON_SQL} AND seq IN (SELECT value FROM json_each(?))`);
    this.flushAll = db.prepare(FLUSH_SOON_SQL);
    this.targets = db.prepare(`SELECT actor_id FROM soon_batches UNION
      SELECT target_actor_id FROM inbox INDEXED BY idx_inbox_timer WHERE ${TIMER_INBOX_WHERE} AND target_actor_id != 'user' AND ${PENDING_SOON_SQL}`);
    this.recipient = db.prepare('SELECT status FROM actors WHERE id = ?');
  }

  pendingTargets(): string[] {
    return this.targets.all().map(row => String(row.actor_id));
  }

  closeInTx(actorId: string): void {
    this.clear.run(actorId);
  }

  private deliveries(actorId: string): Delivery[] {
    return this.queue.all(actorId) as unknown as Delivery[];
  }

  private current(actorId: string): Batch | undefined {
    return this.batch.get(actorId) as unknown as Batch | undefined;
  }

  canDrain(actorId: string, now: number, running = this.running.get(null, actorId)?.n): boolean {
    return running === 0 && this.recipient.get(actorId)?.status === 'idle' && !this.scheduler.getActiveTurn(actorId) &&
      this.scheduler.isActorWakeupEligible(actorId, now) && !this.scheduler.hasPendingInbox(actorId, now) &&
      !this.scheduler.hasActiveChildTurn(actorId) && !this.busy.get(actorId, now, now - this.scheduler.getSoonWakeupMs());
  }

  private open(actorId: string, head: Delivery, candidate: number): Batch {
    const load = this.load.get(actorId);
    const { threshold, delay } = planSoonBatch(
      load ? JSON.parse(String(load.durations)) : [],
      load ? JSON.parse(String(load.concurrency)) : [],
      candidate,
    );
    return { epoch: randomUUID(), head_seq: head.seq, first_at: head.queued_at, due_at: head.queued_at + delay, threshold };
  }

  checkInTx(actorId: string, now: number, previous?: SoonAlarm, firing = false): Delivery | undefined {
    const saved = this.current(actorId);
    if (firing && (saved?.epoch ?? null) !== previous?.epoch) return;
    const rows = this.deliveries(actorId);
    const workers = this.scheduler.adaptiveSoon
      ? rows.filter(row => row.delegate || (saved && row.membership === saved.epoch)) : [];
    const head = workers[0];
    // A mixed queue retains the original all-message size limit. A pure
    // worker wave can grow past eight, but never needs a seventeenth row.
    if (rows.length === 16 || (workers.length < rows.length && rows.length >= PRIOR_SIZE)) {
      this.flushAll.run(now, actorId);
      if (saved) this.closeInTx(actorId);
      return rows[0];
    }

    const ready: Delivery[] = [];
    for (const row of rows) {
      if (workers.includes(row)) continue;
      if (row.membership != null) this.detach.run(row.seq);
      if (now >= row.queued_at + this.scheduler.getSoonWakeupMs()) ready.push(row);
    }
    if (head) {
      const active = this.running.get(head.sender_id, actorId)!;
      const r = Number(active.n);
      const p = workers.length;
      const retained = saved && workers.some(row => row.membership === saved.epoch);
      const batch = retained ? saved : this.open(actorId, head, r + Number(!active.sending));
      if (batch.head_seq !== head.seq) {
        batch.head_seq = head.seq;
        batch.epoch = randomUUID();
      }
      const budget = countdown(batch, retained ? previous?.budget : undefined, now);
      // Copies are useful context, never evidence that a worker finished.
      // Repeated updates by a single active child are still just one sender.
      const reports = new Set(workers.filter(row => !row.passive).map(row => row.sender_id)).size;
      const early = r === 0 ? reports > 0 && this.canDrain(actorId, now, r)
        : 2 * reports >= batch.threshold && reports >= 3 * r;
      if (p >= batch.threshold || early || remaining(budget) <= 0) {
        ready.push(...workers);
        if (saved) this.closeInTx(actorId);
      } else {
        if (!retained || head.membership !== batch.epoch) {
          this.save.run(actorId, batch.epoch, head.seq, batch.first_at, batch.due_at, batch.threshold);
        }
        for (const row of workers) {
          if (row.membership !== batch.epoch) this.join.run(batch.epoch, row.seq);
        }
      }
    } else if (saved) {
      this.closeInTx(actorId);
    }
    if (!ready.length) return;
    this.flush.run(now, actorId, JSON.stringify(ready.map(row => row.seq)));
    return ready[0];
  }

  // Re-read after group commit. A later write in the same transaction
  // may have replaced the head, closed the batch or opened another one.
  nextAlarm(actorId: string, now: number, previous?: SoonAlarm): SoonAlarm | undefined {
    const rows = this.deliveries(actorId);
    if (!rows.length) return;
    const batch = this.current(actorId);
    const budget = batch && countdown(batch, previous?.budget, now);
    const adaptiveDelay = budget && remaining(budget);
    let first: SoonAlarm | undefined;
    for (const row of rows) {
      const managed = batch && budget && row.membership === batch.epoch;
      const fireAt = managed ? batch.due_at : row.queued_at + this.scheduler.getSoonWakeupMs();
      const delay = managed ? adaptiveDelay! : fireAt - now;
      if (!first || delay < first.delay) {
        first = { epoch: batch?.epoch ?? null, inboxSeq: row.seq, refId: row.ref_id, fireAt, delay, budget };
      }
    }
    return first;
  }
}
