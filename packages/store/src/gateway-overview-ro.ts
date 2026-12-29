import { VISIBLE_TIMER_SQL } from './autopilot.ts';
import type { StatementSync } from 'node:sqlite';
import { pendingInboxTimerSql } from './owner-inbox.ts';
import { safeParseJsonOrEmpty } from './record-helpers.ts';
import type { ReadOnlyStoreContext } from './watermarks.ts';

const TIMER_TEXT_MAX = 120;
export const DEFAULT_SENTINEL_BUDGET_CENTS = 10_000_000;

export function isSentinelBudgetCents(budgetCents: number): boolean {
  return !Number.isFinite(budgetCents) || budgetCents <= 0 || budgetCents >= DEFAULT_SENTINEL_BUDGET_CENTS;
}

export interface RoTimerView {
  id: string;
  seq?: number;
  kind: 'alarm' | 'periodic' | 'wait';
  target_actor_id: string;
  sender_id?: string;
  refId?: string | null;
  deliver_at?: number;
  interval_ms?: number;
  command?: string;
  payload?: unknown;
  status: string;
  created_at: number;
  from: string;
  to: string[];
  at: number;
  every: number | null;
  text: string;
}

function formatTimerText(raw: string): string {
  const line = raw.split('\n').find((l) => l.trim() !== '')?.trim() ?? '';
  return line.length > TIMER_TEXT_MAX ? `${line.slice(0, TIMER_TEXT_MAX - 1)}…` : line;
}

function extractTimerPayloadText(payload: unknown): string {
  if (typeof payload === 'string') return formatTimerText(payload);
  if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
    const obj = payload as Record<string, unknown>;
    for (const key of ['text', 'body', 'message', 'content', 'prompt', 'next', 'summary'] as const) {
      const val = obj[key];
      if (typeof val === 'string' && val.trim().length > 0) return formatTimerText(val);
    }
  }
  return '';
}

function extractTimerRecipients(payload: unknown, fallbackTarget: string): string[] {
  if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
    const rawTo = (payload as Record<string, unknown>).to;
    if (Array.isArray(rawTo)) {
      const recipients = rawTo.map((x) => (typeof x === 'string' ? x.trim() : '')).filter((x) => x.length > 0);
      if (recipients.length > 0) return recipients;
    }
  }
  return fallbackTarget ? [fallbackTarget] : [];
}

function extractTimerEvery(payload: unknown): number | null {
  if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
    const { _schedule, every } = payload as Record<string, unknown>;
    const schedule = _schedule as Record<string, unknown> | undefined;
    const rawEvery = schedule?.kind === 'periodic' ? (schedule.everyMs ?? every) : every;
    if (typeof rawEvery === 'number' && Number.isFinite(rawEvery) && rawEvery > 0) return rawEvery;
  }
  return null;
}

export class OverviewReadOnlyQueries {
  private readonly stmtFutureInbox: StatementSync;
  private readonly stmtWaitingActorWaits: StatementSync;

  constructor(ctx: ReadOnlyStoreContext) {
    this.stmtFutureInbox = ctx.db.prepare(
      `SELECT seq, target_actor_id, sender_id, kind, ref_id, payload, deliver_at, created_at
       FROM inbox
       WHERE ${pendingInboxTimerSql(ctx.hasInboxDeliveredAt)}
         AND ${VISIBLE_TIMER_SQL}
       ORDER BY deliver_at ASC
       LIMIT 200`,
    );
    this.stmtWaitingActorWaits = ctx.db.prepare(
      `SELECT id, actor_id, until_at, next_hint, status, created_at
       FROM actor_waits WHERE status = 'waiting' AND wait_kind = 'until' ORDER BY until_at ASC LIMIT 200`,
    );
  }

  listTimers(now: number = Date.now()): { timers: RoTimerView[] } {
    const timers: RoTimerView[] = [];

    const futureInbox = this.stmtFutureInbox.all(now) as unknown as Array<{
      seq: number;
      target_actor_id: string;
      sender_id: string;
      kind: string;
      ref_id: string | null;
      payload: string;
      deliver_at: number;
      created_at: number;
    }>;
    for (const row of futureInbox) {
      const payload = safeParseJsonOrEmpty(row.payload);
      const deliverAt = Number(row.deliver_at);
      timers.push({
        id: `inbox:${row.seq}`,
        seq: Number(row.seq),
        kind: 'alarm',
        target_actor_id: row.target_actor_id,
        sender_id: row.sender_id,
        refId: row.ref_id ?? null,
        deliver_at: deliverAt,
        payload,
        status: 'scheduled',
        created_at: Number(row.created_at),
        from: row.sender_id || row.target_actor_id || 'harness',
        to: extractTimerRecipients(payload, row.target_actor_id),
        at: deliverAt,
        every: extractTimerEvery(payload),
        text: extractTimerPayloadText(payload),
      });
    }


    const waitRows = this.stmtWaitingActorWaits.all() as unknown as Array<{
      id: string;
      actor_id: string;
      until_at: number | null;
      next_hint: string;
      status: string;
      created_at: number;
    }>;
    for (const row of waitRows) {
      const createdAt = Number(row.created_at);
      const deliverAt = row.until_at === null ? undefined : Number(row.until_at);
      timers.push({
        id: row.id,
        kind: 'wait',
        target_actor_id: row.actor_id,
        deliver_at: deliverAt,
        payload: { next: row.next_hint },
        status: row.status,
        created_at: createdAt,
        from: row.actor_id || 'harness',
        to: row.actor_id ? [row.actor_id] : [],
        at: deliverAt ?? createdAt,
        every: null,
        text: formatTimerText(row.next_hint),
      });
    }

    return { timers };
  }
}
