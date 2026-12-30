import type { StatementSync } from 'node:sqlite';
import {
  inboxDeliveryReadySql,
  ownerInboxSqlPredicate,
  pendingInboxSql,
} from '../../../../store/src/index.ts';
import type { InboxPostInput, WaitKind } from '../../protocol/types.ts';
import type { KernelDb } from '../../store/db.ts';
import type { GroupCommitTx } from '../../store/group-commit.ts';
import type { WakeupReason } from '../turn-scheduler.ts';

export interface WaitRow {
  id: string;
  actor_id: string;
  wait_kind: WaitKind;
  target_id: string | null;
  until_at: number | null;
  next_hint: string;
  status: string;
  created_at: number;
}

export interface WaitTrackerCallbacks {
  enqueueWrite: <T>(fn: (tx: GroupCommitTx) => T) => Promise<T>;
  postInboxInTx: (
    msg: InboxPostInput,
    now: number,
    tx: GroupCommitTx,
    wakeupReason: WakeupReason,
  ) => { inboxSeq: number; syncSeq: number };
  isActorTerminal: (actorId: string) => boolean;
  onActorTerminal: (actorId: string) => void;
  recordError: (source: string, err: unknown, extra?: Record<string, unknown>) => void;
  hasActiveBackgroundTasks?: (actorId: string) => Promise<boolean> | boolean;
}

export interface WaitTrackerStatements {
  readonly stmtCancelUnreadWorkerMessages: StatementSync;
  readonly stmtDrainPendingInboxForActor: StatementSync;
  readonly stmtInsertWait: StatementSync;
  readonly stmtFindActiveWait: StatementSync;
  readonly stmtFindActiveOwnerWait: StatementSync;
  readonly stmtFindActiveUntilWait: StatementSync;
  readonly stmtUpdateActiveWait: StatementSync;
  readonly stmtWaitById: StatementSync;
  readonly stmtWaitingByActor: StatementSync;
  readonly stmtWaitingAgentTargetsByActor: StatementSync;
  readonly stmtWaitingByKindTarget: StatementSync;
  readonly stmtWaitingOwnerByActor: StatementSync;
  readonly stmtAllWaitingWaits: StatementSync;
  readonly stmtMarkWaitFired: StatementSync;
  readonly stmtCancelWait: StatementSync;
  readonly stmtIssueStatus: StatementSync;
  readonly stmtActorStatus: StatementSync;
  readonly stmtIsIdleCompletedWorker: StatementSync;
  readonly stmtLatestPendingOwnerInbox: StatementSync;
  readonly stmtInboxPayloadBySeq: StatementSync;
  readonly stmtUpdateInboxPayloadBySeq: StatementSync;
  readonly stmtHasDeliveredAgentInboxSince: StatementSync;
  readonly stmtDrainTrailingEmptyNextIdleWaitSatisfied: StatementSync;
}

export function prepareWaitTrackerStatements(db: KernelDb): WaitTrackerStatements {
  return {
    // Retire dead mail for GC, but distinguish unclaimed inputs from a turn's
    // explicit acknowledgements. Running claims are still undrained until commit.
    stmtCancelUnreadWorkerMessages: db.raw.prepare(`
      UPDATE inbox SET drained_at = ?, payload = json_set(
        CASE WHEN json_valid(payload) AND json_type(payload) = 'object' THEN payload
             ELSE json_object('body', payload) END,
        '$.cancelled', json('true'), '$.cancelledReason', 'target_terminal')
      WHERE target_actor_id = ? AND target_actor_id != 'user'
        AND kind IN ('message', 'issue_say', 'delegate', 'goal', 'user_message')
        AND ${pendingInboxSql()}
        AND EXISTS (SELECT 1 FROM actors WHERE id = inbox.target_actor_id AND kind = 'worker')
      RETURNING seq, CASE WHEN sender_id = 'root' AND NOT EXISTS (SELECT 1 FROM actors WHERE id = 'root')
        THEN (SELECT id FROM actors WHERE kind = 'root' ORDER BY updated_at DESC LIMIT 1)
        ELSE sender_id END AS sender_id
    `),
    stmtDrainPendingInboxForActor: db.raw.prepare(
      `UPDATE inbox SET drained_at = ? WHERE target_actor_id = ? AND drained_at IS NULL AND target_actor_id != 'user'`,
    ),
    stmtInsertWait: db.raw.prepare(
      `INSERT INTO actor_waits (id, actor_id, wait_kind, target_id, until_at, next_hint, status, created_at, fired_at) VALUES (?, ?, ?, ?, ?, ?, 'waiting', ?, NULL)`,
    ),
    stmtFindActiveWait: db.raw.prepare(
      `SELECT id, actor_id, wait_kind, target_id, until_at, next_hint, status, created_at FROM actor_waits WHERE status = 'waiting' AND actor_id = ? AND wait_kind = ? AND target_id = ? LIMIT 1`,
    ),
    stmtFindActiveOwnerWait: db.raw.prepare(
      `SELECT id, actor_id, wait_kind, target_id, until_at, next_hint, status, created_at FROM actor_waits WHERE status = 'waiting' AND actor_id = ? AND wait_kind = 'owner' ORDER BY created_at DESC, rowid DESC LIMIT 1`,
    ),
    stmtFindActiveUntilWait: db.raw.prepare(
      `SELECT id, actor_id, wait_kind, target_id, until_at, next_hint, status, created_at FROM actor_waits WHERE status = 'waiting' AND actor_id = ? AND wait_kind = 'until' AND target_id IS NULL AND until_at = ? ORDER BY created_at DESC, rowid DESC LIMIT 1`,
    ),
    stmtUpdateActiveWait: db.raw.prepare(
      `UPDATE actor_waits SET until_at = ?, next_hint = ?, created_at = ? WHERE id = ? AND status = 'waiting'`,
    ),
    stmtWaitById: db.raw.prepare(
      `SELECT id, actor_id, wait_kind, target_id, until_at, next_hint, status, created_at FROM actor_waits WHERE id = ?`,
    ),
    stmtWaitingByActor: db.raw.prepare(
      `SELECT id, actor_id, wait_kind, target_id, until_at, next_hint, status, created_at FROM actor_waits WHERE status = 'waiting' AND actor_id = ?`,
    ),
    stmtWaitingAgentTargetsByActor: db.raw.prepare(
      `SELECT target_id FROM actor_waits WHERE status = 'waiting' AND wait_kind = 'agent' AND actor_id = ? AND target_id IS NOT NULL`,
    ),
    stmtWaitingByKindTarget: db.raw.prepare(
      `SELECT id, actor_id, wait_kind, target_id, until_at, next_hint, status, created_at FROM actor_waits WHERE status = 'waiting' AND wait_kind = ? AND target_id = ?`,
    ),
    stmtWaitingOwnerByActor: db.raw.prepare(
      `SELECT id, actor_id, wait_kind, target_id, until_at, next_hint, status, created_at FROM actor_waits WHERE status = 'waiting' AND wait_kind = 'owner' AND actor_id = ?`,
    ),
    stmtAllWaitingWaits: db.raw.prepare(
      `SELECT id, actor_id, wait_kind, target_id, until_at, next_hint, status, created_at FROM actor_waits WHERE status = 'waiting'`,
    ),
    stmtMarkWaitFired: db.raw.prepare(
      `UPDATE actor_waits SET status = 'fired', fired_at = ? WHERE id = ? AND status = 'waiting'`,
    ),
    stmtCancelWait: db.raw.prepare(
      `UPDATE actor_waits SET status = 'cancelled' WHERE id = ? AND status = 'waiting'`,
    ),
    stmtIssueStatus: db.raw.prepare(`SELECT status FROM issues WHERE id = ?`),
    stmtActorStatus: db.raw.prepare(`SELECT kind, status, hold_reason, status_line FROM actors WHERE id = ?`),
    stmtIsIdleCompletedWorker: db.raw.prepare(`
      SELECT 1 AS ok FROM actors a
      WHERE a.id = ? AND a.kind = 'worker' AND a.status = 'idle'
        AND EXISTS (SELECT 1 FROM messages_meta m WHERE m.actor_id = a.id AND m.turn_id IS NOT NULL)
        AND NOT EXISTS (SELECT 1 FROM inbox ib WHERE ib.target_actor_id = a.id AND ib.drained_at IS NULL AND ib.read_urgency != 'next')
        AND NOT EXISTS (SELECT 1 FROM actor_waits w WHERE w.actor_id = a.id AND w.status = 'waiting')
        AND NOT EXISTS (SELECT 1 FROM actors c WHERE c.parent_id = a.id AND c.status NOT IN ('exited', 'killed', 'closed'))
    `),
    stmtLatestPendingOwnerInbox: db.raw.prepare(
      `SELECT seq, sender_id, kind FROM inbox
       WHERE target_actor_id = ? AND drained_at IS NULL AND deliver_at <= ? AND ${inboxDeliveryReadySql()}
         AND ${ownerInboxSqlPredicate()}
       ORDER BY seq DESC LIMIT 1`,
    ),
    stmtInboxPayloadBySeq: db.raw.prepare(`SELECT payload FROM inbox WHERE seq = ? LIMIT 1`),
    stmtUpdateInboxPayloadBySeq: db.raw.prepare(`UPDATE inbox SET payload = ? WHERE seq = ?`),
    stmtHasDeliveredAgentInboxSince: db.raw.prepare(`
      SELECT seq, kind FROM inbox
      WHERE target_actor_id = ?
        AND sender_id = ?
        AND read_urgency != 'next'
        AND deliver_at <= ? AND ${inboxDeliveryReadySql()}
        AND (created_at >= ? OR COALESCE(delivered_at, deliver_at) >= ?)
        AND NOT (drained_at IS NOT NULL AND drained_at < deliver_at)
        AND (NOT json_valid(payload) OR (COALESCE(json_extract(payload, '$.cancelled'), 0) != 1 AND COALESCE(json_extract(payload, '$._schedule.cancelled'), 0) != 1))
      ORDER BY seq DESC
      LIMIT 8
    `),
    stmtDrainTrailingEmptyNextIdleWaitSatisfied: db.raw.prepare(`
      UPDATE inbox
      SET drained_at = ?
      WHERE kind = 'wait.satisfied'
        AND ref_id = ?
        AND drained_at IS NULL
        AND target_actor_id != 'user'
        AND json_valid(payload) = 1
        AND COALESCE(TRIM(CAST(json_extract(payload, '$.next') AS TEXT)), '') = ''
        AND json_extract(payload, '$.trigger') IN ('agent_idle_completed', 'agent_idle_completed_on_restart')
    `),
  };
}
