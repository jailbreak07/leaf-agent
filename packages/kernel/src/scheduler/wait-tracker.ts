import crypto from 'node:crypto';
import type { StatementSync } from 'node:sqlite';
import { isSyntheticInboxKind } from '../../../platform/src/index.ts';
import {
  inboxDeliveryReadySql,
  isOwnerInboxMessage,
  ownerInboxSqlPredicate,
  pendingInboxSql,
} from '../../../store/src/index.ts';
import type { KernelDb } from '../store/db.ts';
import type { GroupCommitTx } from '../store/group-commit.ts';
import { deleteInboxFtsInTx } from '../store/search-index-writer.ts';
import { isClosedIssueStatus } from '../../../store/src/index.ts';
import { isTerminalActorStatus } from '../store/schema.ts';
import {
  makePermissionDeniedError,
  resolveCallerIdentity,
  type KernelCallerIdentity,
} from '../protocol/handlers/subtree-authz.ts';
import type { InboxPostInput, WaitKind, WaitRegisterInput } from '../protocol/types.ts';
import { validateWaitTargetId } from './time-parser.ts';
import type { TurnScheduler, WakeupReason } from './turn-scheduler.ts';

const MAX_TIMEOUT_MS = 2_147_483_647;

function isSqliteLockConflict(err: unknown): boolean {
  const e = err as { errcode?: unknown; code?: unknown; message?: unknown; errstr?: unknown } | null;
  // node:sqlite provides extended codes. A trigger can supply arbitrary
  // message text, so never override an authoritative code with a substring.
  if (typeof e?.errcode === 'number') {
    const primary = e.errcode & 0xff;
    return primary === 5 || primary === 6; // SQLITE_BUSY / SQLITE_LOCKED
  }
  if (typeof e?.code === 'string' && /^SQLITE_/i.test(e.code)) {
    return /^SQLITE_(BUSY|LOCKED)(_|$)/i.test(e.code);
  }
  return /\bSQLITE_(BUSY|LOCKED)(_|\b)|\bdatabase (?:table |schema )?is (?:locked|busy)\b/i
    .test(String(e?.message ?? e?.errstr ?? err));
}

function parsePayloadObjectBestEffort(rawPayload: unknown): Record<string, unknown> | null {
  if (rawPayload && typeof rawPayload === 'object' && !Array.isArray(rawPayload)) {
    return rawPayload as Record<string, unknown>;
  }
  if (typeof rawPayload === 'string') {
    const trimmed = rawPayload.trim();
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          return parsed as Record<string, unknown>;
        }
      } catch {
        return null;
      }
    }
  }
  return null;
}

/**
 * Returns true when an agent inbox payload explicitly signals turn/task completion
 * (`ctx post --to parent --end` -> `payload.end === true`, or equivalent runner flags).
 */
export function isCompletionInboxPayload(rawPayload: unknown): boolean {
  const obj = parsePayloadObjectBestEffort(rawPayload);
  if (!obj) return false;
  return obj.end === true || obj.endTurn === true || obj.ctxPostEnd === true;
}

// Keep a backlog from crowding the worker's report out of the parent prompt.
export function unreadInboxRefs(rows: readonly { seq: number }[]): string {
  const refs = rows.slice(0, 8).map(row => `inbox:${row.seq}`).join(', ');
  return rows.length > 8 ? `${refs} …（共 ${rows.length} 条）` : refs;
}

interface WaitRow {
  id: string; actor_id: string; wait_kind: WaitKind; target_id: string | null;
  until_at: number | null; next_hint: string; status: string; created_at: number;
}

export interface WaitTrackerCallbacks {
  enqueueWrite: <T>(fn: (tx: GroupCommitTx) => T) => Promise<T>;
  postInboxInTx: (msg: InboxPostInput, now: number, tx: GroupCommitTx, wakeupReason: WakeupReason) => { inboxSeq: number; syncSeq: number };
  isActorTerminal: (actorId: string) => boolean;
  onActorTerminal: (actorId: string) => void;
  recordError: (source: string, err: unknown, extra?: Record<string, unknown>) => void;
  hasActiveBackgroundTasks?: (actorId: string) => Promise<boolean> | boolean;
}

export class WaitTracker {
  private readonly db: KernelDb;
  private readonly scheduler: TurnScheduler;
  private readonly cb: WaitTrackerCallbacks;
  private readonly waitTimers = new Map<string, NodeJS.Timeout>();
  private closed = false;
  private totalWaitWakeups = 0;

  private readonly stmtCancelUnreadWorkerMessages: StatementSync;
  private readonly stmtDrainPendingInboxForActor: StatementSync;
  private readonly stmtInsertWait: StatementSync;
  private readonly stmtFindActiveWait: StatementSync;
  private readonly stmtFindActiveOwnerWait: StatementSync;
  private readonly stmtFindActiveUntilWait: StatementSync;
  private readonly stmtUpdateActiveWait: StatementSync;
  private readonly stmtWaitById: StatementSync;
  private readonly stmtWaitingByActor: StatementSync;
  private readonly stmtWaitingAgentTargetsByActor: StatementSync;
  private readonly stmtWaitingByKindTarget: StatementSync;
  private readonly stmtWaitingOwnerByActor: StatementSync;
  private readonly stmtAllWaitingWaits: StatementSync;
  private readonly stmtMarkWaitFired: StatementSync;
  private readonly stmtCancelWait: StatementSync;
  private readonly stmtIssueStatus: StatementSync;
  private readonly stmtActorStatus: StatementSync;
  private readonly stmtIsIdleCompletedWorker: StatementSync;
  private readonly stmtLatestPendingOwnerInbox: StatementSync;
  private readonly stmtInboxPayloadBySeq: StatementSync;
  private readonly stmtUpdateInboxPayloadBySeq: StatementSync;
  private readonly stmtHasDeliveredAgentInboxSince: StatementSync;
  private readonly stmtDrainTrailingEmptyNextIdleWaitSatisfied: StatementSync;

  constructor(db: KernelDb, scheduler: TurnScheduler, cb: WaitTrackerCallbacks) {
    this.db = db;
    this.scheduler = scheduler;
    this.cb = cb;

    // Retire dead mail for GC, but distinguish unclaimed inputs from a turn's
    // explicit acknowledgements. Running claims are still undrained until commit.
    this.stmtCancelUnreadWorkerMessages = db.raw.prepare(`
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
    `);
    this.stmtDrainPendingInboxForActor = db.raw.prepare(`UPDATE inbox SET drained_at = ? WHERE target_actor_id = ? AND drained_at IS NULL AND target_actor_id != 'user'`);
    this.stmtInsertWait = db.raw.prepare(`INSERT INTO actor_waits (id, actor_id, wait_kind, target_id, until_at, next_hint, status, created_at, fired_at) VALUES (?, ?, ?, ?, ?, ?, 'waiting', ?, NULL)`);
    this.stmtFindActiveWait = db.raw.prepare(`SELECT id, actor_id, wait_kind, target_id, until_at, next_hint, status, created_at FROM actor_waits WHERE status = 'waiting' AND actor_id = ? AND wait_kind = ? AND target_id = ? LIMIT 1`);
    this.stmtFindActiveOwnerWait = db.raw.prepare(`SELECT id, actor_id, wait_kind, target_id, until_at, next_hint, status, created_at FROM actor_waits WHERE status = 'waiting' AND actor_id = ? AND wait_kind = 'owner' ORDER BY created_at DESC, rowid DESC LIMIT 1`);
    this.stmtFindActiveUntilWait = db.raw.prepare(`SELECT id, actor_id, wait_kind, target_id, until_at, next_hint, status, created_at FROM actor_waits WHERE status = 'waiting' AND actor_id = ? AND wait_kind = 'until' AND target_id IS NULL AND until_at = ? ORDER BY created_at DESC, rowid DESC LIMIT 1`);
    this.stmtUpdateActiveWait = db.raw.prepare(`UPDATE actor_waits SET until_at = ?, next_hint = ?, created_at = ? WHERE id = ? AND status = 'waiting'`);
    this.stmtWaitById = db.raw.prepare(`SELECT id, actor_id, wait_kind, target_id, until_at, next_hint, status, created_at FROM actor_waits WHERE id = ?`);
    this.stmtWaitingByActor = db.raw.prepare(`SELECT id, actor_id, wait_kind, target_id, until_at, next_hint, status, created_at FROM actor_waits WHERE status = 'waiting' AND actor_id = ?`);
    this.stmtWaitingAgentTargetsByActor = db.raw.prepare(`SELECT target_id FROM actor_waits WHERE status = 'waiting' AND wait_kind = 'agent' AND actor_id = ? AND target_id IS NOT NULL`);
    this.stmtWaitingByKindTarget = db.raw.prepare(`SELECT id, actor_id, wait_kind, target_id, until_at, next_hint, status, created_at FROM actor_waits WHERE status = 'waiting' AND wait_kind = ? AND target_id = ?`);
    this.stmtWaitingOwnerByActor = db.raw.prepare(`SELECT id, actor_id, wait_kind, target_id, until_at, next_hint, status, created_at FROM actor_waits WHERE status = 'waiting' AND wait_kind = 'owner' AND actor_id = ?`);
    this.stmtAllWaitingWaits = db.raw.prepare(`SELECT id, actor_id, wait_kind, target_id, until_at, next_hint, status, created_at FROM actor_waits WHERE status = 'waiting'`);
    this.stmtMarkWaitFired = db.raw.prepare(`UPDATE actor_waits SET status = 'fired', fired_at = ? WHERE id = ? AND status = 'waiting'`);
    this.stmtCancelWait = db.raw.prepare(`UPDATE actor_waits SET status = 'cancelled' WHERE id = ? AND status = 'waiting'`);
    this.stmtIssueStatus = db.raw.prepare(`SELECT status FROM issues WHERE id = ?`);
    this.stmtActorStatus = db.raw.prepare(`SELECT kind, status, hold_reason, status_line FROM actors WHERE id = ?`);
    this.stmtIsIdleCompletedWorker = db.raw.prepare(`
      SELECT 1 AS ok FROM actors a
      WHERE a.id = ? AND a.kind = 'worker' AND a.status = 'idle'
        AND EXISTS (SELECT 1 FROM messages_meta m WHERE m.actor_id = a.id AND m.turn_id IS NOT NULL)
        AND NOT EXISTS (SELECT 1 FROM inbox ib WHERE ib.target_actor_id = a.id AND ib.drained_at IS NULL AND ib.read_urgency != 'next')
        AND NOT EXISTS (SELECT 1 FROM actor_waits w WHERE w.actor_id = a.id AND w.status = 'waiting')
        AND NOT EXISTS (SELECT 1 FROM actors c WHERE c.parent_id = a.id AND c.status NOT IN ('exited', 'killed', 'closed'))
    `);
    this.stmtLatestPendingOwnerInbox = db.raw.prepare(
      `SELECT seq, sender_id, kind FROM inbox
       WHERE target_actor_id = ? AND drained_at IS NULL AND deliver_at <= ? AND ${inboxDeliveryReadySql()}
         AND ${ownerInboxSqlPredicate()}
       ORDER BY seq DESC LIMIT 1`,
    );
    this.stmtInboxPayloadBySeq = db.raw.prepare(`SELECT payload FROM inbox WHERE seq = ? LIMIT 1`);
    this.stmtUpdateInboxPayloadBySeq = db.raw.prepare(`UPDATE inbox SET payload = ? WHERE seq = ?`);
    this.stmtHasDeliveredAgentInboxSince = db.raw.prepare(`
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
    `);
    this.stmtDrainTrailingEmptyNextIdleWaitSatisfied = db.raw.prepare(`
      UPDATE inbox
      SET drained_at = ?
      WHERE kind = 'wait.satisfied'
        AND ref_id = ?
        AND drained_at IS NULL
        AND target_actor_id != 'user'
        AND json_valid(payload) = 1
        AND COALESCE(TRIM(CAST(json_extract(payload, '$.next') AS TEXT)), '') = ''
        AND json_extract(payload, '$.trigger') IN ('agent_idle_completed', 'agent_idle_completed_on_restart')
    `);
  }

  start(now: number): void {
    this.closed = false;
    this.hydrateWaits(now);
  }

  close(): void {
    this.closed = true;
    for (const t of this.waitTimers.values()) clearTimeout(t);
    this.waitTimers.clear();
  }

  getMetrics(): { armedWaitTimers: number; totalWaitWakeups: number } {
    return { armedWaitTimers: this.waitTimers.size, totalWaitWakeups: this.totalWaitWakeups };
  }

  hasActiveBgCheckerConfigured(): boolean {
    return typeof this.cb.hasActiveBackgroundTasks === 'function';
  }

  isIdleCompletedWorkerSync(actorId: string): boolean {
    return this.isIdleCompletedWorker(actorId);
  }

  async checkActorHasActiveBgTasks(actorId: string): Promise<boolean> {
    const checker = this.cb.hasActiveBackgroundTasks;
    if (!checker) return false;
    try {
      return Boolean(await checker(actorId));
    } catch (err) {
      this.cb.recordError('execd_bg_active_check', err, { actorId });
      return false;
    }
  }

  private isIdleCompletedWorker(actorId: string): boolean {
    return !this.scheduler.getActiveTurn(actorId) && Boolean(this.stmtIsIdleCompletedWorker.get(actorId));
  }

  private findPendingMatureOwnerInbox(
    actorId: string,
    now: number,
  ): { seq: number; sender_id: string; kind: string } | undefined {
    return this.stmtLatestPendingOwnerInbox.get(actorId, now) as
      | { seq: number; sender_id: string; kind: string }
      | undefined;
  }

  private hasNonEmptyNextHint(wait: Pick<WaitRow, 'next_hint'>): boolean {
    return typeof wait.next_hint === 'string' && wait.next_hint.trim().length > 0;
  }

  private findDeliveredAgentInboxSinceWait(wait: WaitRow, now: number): number | null {
    if (!wait.target_id) return null;
    const rows = this.stmtHasDeliveredAgentInboxSince.all(
      wait.actor_id,
      wait.target_id,
      now,
      wait.created_at,
      wait.created_at,
    ) as Array<{ seq: number; kind: string }>;
    for (const row of rows) {
      if (!isSyntheticInboxKind(row.kind)) {
        return Number(row.seq);
      }
    }
    return null;
  }

  private isAgentSenderStillRunning(senderId: string): boolean {
    if (this.scheduler.getActiveTurn(senderId)) return true;
    const actor = this.stmtActorStatus.get(senderId) as
      | { kind: string; status: string }
      | undefined;
    return Boolean(actor && actor.status === 'running');
  }

  private attachSatisfiedWaitHintsToInboxRow(
    inboxSeq: number,
    firedWaits: readonly WaitRow[],
    opts: { appendTextFooter: boolean },
  ): void {
    const withHints = firedWaits.filter((w) => typeof w.next_hint === 'string' && w.next_hint.trim().length > 0);
    if (withHints.length === 0) return;
    const row = this.stmtInboxPayloadBySeq.get(inboxSeq) as { payload: string } | undefined;
    if (!row) return;
    let payloadObj: Record<string, unknown>;
    try {
      const parsed = JSON.parse(row.payload) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        payloadObj = { ...(parsed as Record<string, unknown>) };
      } else {
        payloadObj = { text: typeof parsed === 'string' ? parsed : row.payload };
      }
    } catch {
      payloadObj = { text: row.payload };
    }
    const hints = withHints.map((w) => w.next_hint.trim());
    const joinedHint = hints.join(' | ');
    payloadObj.waitNext = joinedHint;
    payloadObj.satisfiedWaits = withHints.map((w) => ({
      id: w.id,
      waitKind: w.wait_kind,
      targetId: w.target_id,
      next: w.next_hint.trim(),
    }));
    if (opts.appendTextFooter) {
      const footer = `[wait next: ${joinedHint}]`;
      const textKey =
        typeof payloadObj.body === 'string'
          ? 'body'
          : typeof payloadObj.text === 'string'
            ? 'text'
            : typeof payloadObj.message === 'string'
              ? 'message'
              : null;
      if (textKey) {
        const cur = payloadObj[textKey] as string;
        if (!cur.includes(joinedHint)) {
          payloadObj[textKey] = cur.trim().length > 0 ? `${cur}\n\n${footer}` : footer;
        }
      } else {
        payloadObj.text = footer;
      }
    }
    this.stmtUpdateInboxPayloadBySeq.run(JSON.stringify(payloadObj), inboxSeq);
  }

  private canSettleAgentWait(target: string, sender: string, urgency: string, payload: unknown): boolean {
    if (!sender || sender.trim().toLowerCase() === 'harness' || sender === target) return false;
    // --end arrives before turn.release. Even a passive completion consumes
    // the wait and carries its hint, without a second wait.satisfied wakeup.
    return isCompletionInboxPayload(payload) ||
      (urgency !== 'next' && !this.isAgentSenderStillRunning(sender));
  }

  hasMatchingInboxWait(
    targetActorId: string,
    senderId: string,
    readUrgency: string,
    kind?: string | null,
    payload?: unknown,
  ): boolean {
    if (isSyntheticInboxKind(kind)) return false;
    if (isOwnerInboxMessage({ senderId, kind })) {
      return (this.stmtWaitingOwnerByActor.all(targetActorId) as unknown as WaitRow[]).length > 0;
    }
    if (!this.canSettleAgentWait(targetActorId, senderId, readUrgency, payload)) return false;
    const waits = this.stmtWaitingByKindTarget.all('agent', senderId) as unknown as WaitRow[];
    return waits.some((w) => w.actor_id === targetActorId);
  }

  private buildHeldTriggerInfo(
    targetId: string,
    actorStatus: 'held',
    holdReason: string | null | undefined,
    statusLine: string | null | undefined,
    trigger: 'agent_held' | 'agent_already_held' | 'agent_held_on_restart',
    rawReason?: string | null,
  ): Record<string, unknown> {
    const cleanHoldReason = typeof holdReason === 'string' && holdReason.trim() ? holdReason.trim() : null;
    const cleanReason = typeof rawReason === 'string' && rawReason.trim() ? rawReason.trim() : null;
    const cleanStatusLine = typeof statusLine === 'string' && statusLine.trim() ? statusLine.trim() : null;
    const detailParts: string[] = [];
    if (cleanHoldReason) detailParts.push(`hold_reason=${cleanHoldReason}`);
    if (cleanReason && cleanReason !== cleanHoldReason) detailParts.push(`reason=${cleanReason}`);
    if (cleanStatusLine) detailParts.push(`status_line=${cleanStatusLine}`);
    const detail = detailParts.length > 0 ? ` (${detailParts.join('; ')})` : '';
    return {
      trigger,
      actorStatus,
      holdReason: cleanHoldReason,
      ...(cleanReason ? { reason: cleanReason } : {}),
      ...(cleanStatusLine ? { statusLine: cleanStatusLine } : {}),
      text: `Wait satisfied: agent ${targetId} is ${actorStatus}${detail}. Inspect status and resume, kill, or re-delegate as needed.`,
    };
  }

  private evaluateIssueWaitTarget(targetId: string | null, onRestart = false): Record<string, unknown> | null {
    const trimmed = typeof targetId === 'string' ? targetId.trim() : '';
    if (!trimmed) {
      return { trigger: onRestart ? 'issue_missing_on_restart' : 'issue_missing' };
    }
    const issue = this.stmtIssueStatus.get(trimmed) as { status: string } | undefined;
    if (!issue) {
      return { trigger: onRestart ? 'issue_missing_on_restart' : 'issue_missing' };
    }
    if (isClosedIssueStatus(issue.status)) {
      return { trigger: onRestart ? 'issue_closed_on_restart' : 'issue_already_closed' };
    }
    return null;
  }

  private evaluateAgentWaitTarget(targetId: string, onRestart = false): Record<string, unknown> | null {
    const actor = this.stmtActorStatus.get(targetId) as
      | { kind: string; status: string; hold_reason: string | null; status_line: string | null }
      | undefined;
    if (!actor) return { trigger: onRestart ? 'agent_missing_on_restart' : 'agent_missing' };
    if (isTerminalActorStatus(actor.status)) {
      return { trigger: onRestart ? 'agent_exited_on_restart' : 'agent_already_exited', exitStatus: actor.status };
    }
    if (actor.status === 'held') {
      return this.buildHeldTriggerInfo(
        targetId,
        actor.status,
        actor.hold_reason,
        actor.status_line,
        onRestart ? 'agent_held_on_restart' : 'agent_already_held',
      );
    }
    if (this.isIdleCompletedWorker(targetId)) {
      return { trigger: onRestart ? 'agent_idle_completed_on_restart' : 'agent_idle_completed' };
    }
    return null;
  }

  maybeFireIdleWorkerWaits(actorId: string, now: number): void {
    if (this.closed) return;
    const waits = this.stmtWaitingByKindTarget.all('agent', actorId) as unknown as WaitRow[];
    if (waits.length === 0 || !this.isIdleCompletedWorker(actorId)) return;
    void this.runIdleWorkerWaitCheck(actorId, now).catch((err) =>
      this.cb.recordError('idle_worker_wait', err, { actorId }),
    );
  }

  private async runIdleWorkerWaitCheck(actorId: string, now: number): Promise<void> {
    if (this.closed) return;
    if (this.cb.hasActiveBackgroundTasks) {
      const hasActiveBg = await this.checkActorHasActiveBgTasks(actorId);
      if (this.closed || hasActiveBg || !this.isIdleCompletedWorker(actorId)) return;
    }
    await this.cb.enqueueWrite((tx) => {
      if (this.closed || !this.isIdleCompletedWorker(actorId)) return;
      const fireNow = Math.max(Date.now(), now);
      const fresh = this.stmtWaitingByKindTarget.all('agent', actorId) as unknown as WaitRow[];
      for (const w of fresh) {
        if (!this.hasNonEmptyNextHint(w)) {
          const deliveredSeq = this.findDeliveredAgentInboxSinceWait(w, fireNow);
          if (deliveredSeq !== null) {
            this.satisfyWaitQuietlyInTx(
              w,
              { trigger: 'agent_idle_completed', suppressedByInboxSeq: deliveredSeq },
              fireNow,
              tx,
            );
            continue;
          }
        }
        this.fireWaitInTx(w, { trigger: 'agent_idle_completed' }, fireNow, tx);
      }
    });
  }

  private assertNoAgentWaitCycle(actorId: string, targetId: string): void {
    if (actorId === targetId) {
      const err = new Error(
        `Cannot register agent wait: actor "${actorId}" cannot wait on itself (cycle detected: ${actorId} -> ${targetId})`,
      ) as Error & { code?: string; data?: unknown };
      err.code = 'INVALID_ARGUMENT';
      err.data = { actorId, targetId, cycle: [actorId, targetId] };
      throw err;
    }

    // BFS from targetId following active agent waits to check reachability back to actorId.
    const parent = new Map<string, string>();
    const visited = new Set<string>([targetId]);
    const queue: string[] = [targetId];
    let head = 0;
    while (head < queue.length) {
      const curr = queue[head++]!;
      const rows = this.stmtWaitingAgentTargetsByActor.all(curr) as Array<{ target_id: string }>;
      for (const r of rows) {
        const next = r.target_id;
        if (!next) continue;
        if (next === actorId) {
          const cycle: string[] = [actorId];
          const tail: string[] = [curr];
          let cursor = curr;
          while (parent.has(cursor)) {
            cursor = parent.get(cursor)!;
            tail.push(cursor);
          }
          tail.reverse();
          cycle.push(...tail, actorId);
          const err = new Error(
            `Cannot register agent wait: cycle detected (${cycle.join(' -> ')})`,
          ) as Error & { code?: string; data?: unknown };
          err.code = 'INVALID_ARGUMENT';
          err.data = { actorId, targetId, cycle };
          throw err;
        }
        if (!visited.has(next)) {
          visited.add(next);
          parent.set(next, curr);
          queue.push(next);
        }
      }
    }
  }

  execRegisterWait(
    input: WaitRegisterInput,
    now: number,
    tx: GroupCommitTx,
    caller?: KernelCallerIdentity,
    opts?: { precheckedHasActiveBg?: boolean },
  ): { id: string; status: 'waiting' | 'fired' | 'cancelled'; seq: number } {
    const resolvedCaller = resolveCallerIdentity(this.db.raw, caller);
    const trimmedActorId = typeof input?.actorId === 'string' ? input.actorId.trim() : '';
    if (resolvedCaller && !resolvedCaller.isRoot) {
      if (!trimmedActorId || trimmedActorId !== resolvedCaller.callerActorId) {
        throw makePermissionDeniedError(
          `PERMISSION_DENIED: actor "${resolvedCaller.callerActorId}" cannot register wait for "${trimmedActorId || 'unknown'}"`,
        );
      }
    }
    const actorId = trimmedActorId || input.actorId;
    if (this.cb.isActorTerminal(actorId)) {
      return { id: input.id ?? `wait-${crypto.randomBytes(6).toString('hex')}`, status: 'cancelled', seq: 0 };
    }
    let targetId = input.waitKind === 'owner' ? (input.targetId ?? 'user') : (input.targetId ?? null);
    const untilAt = input.untilAt ?? null;
    const nextHint = input.nextHint ?? '';

    if (input.waitKind === 'agent') {
      const validatedTargetId = validateWaitTargetId('agent', targetId);
      const targetActor = this.stmtActorStatus.get(validatedTargetId) as
        | { kind: string; status: string; hold_reason: string | null; status_line: string | null }
        | undefined;
      if (!targetActor) {
        const bgHint =
          validatedTargetId.startsWith('bg-') || validatedTargetId.startsWith('bg_')
            ? ` (background tasks auto-wake without ctx wait; use "ctx wait extend ${validatedTargetId}" to extend its deadline)`
            : '';
        const err = new Error(
          `Cannot register agent wait: target actor "${validatedTargetId}" does not exist${bgHint}.`,
        ) as Error & { code?: string; data?: unknown };
        err.code = 'NOT_FOUND';
        err.data = { actorId, targetId: validatedTargetId };
        throw err;
      }
      targetId = validatedTargetId;
      this.assertNoAgentWaitCycle(actorId, targetId);
    } else if (input.waitKind === 'issue') {
      targetId = validateWaitTargetId('issue', targetId);
    }

    const existing =
      input.waitKind === 'owner'
        ? (this.stmtFindActiveOwnerWait.get(actorId) as WaitRow | undefined)
        : input.waitKind === 'until' && targetId === null && untilAt !== null
          ? (this.stmtFindActiveUntilWait.get(actorId, untilAt) as WaitRow | undefined)
          : targetId !== null
            ? (this.stmtFindActiveWait.get(actorId, input.waitKind, targetId) as WaitRow | undefined)
            : undefined;
    let row: WaitRow;
    if (existing) {
      const mergedHint = nextHint || existing.next_hint;
      const mergedUntil = untilAt ?? existing.until_at;
      this.stmtUpdateActiveWait.run(mergedUntil, mergedHint, now, existing.id);
      row = { ...existing, until_at: mergedUntil, next_hint: mergedHint, created_at: now };
    } else {
      const id = input.id ?? `wait-${crypto.randomBytes(6).toString('hex')}`;
      this.stmtInsertWait.run(id, actorId, input.waitKind, targetId, untilAt, nextHint, now);
      row = { id, actor_id: actorId, wait_kind: input.waitKind, target_id: targetId, until_at: untilAt, next_hint: nextHint, status: 'waiting', created_at: now };
    }
    const seq = this.db.appendSyncAction(
      'wait', row.id, 'upsert',
      { id: row.id, actorId: row.actor_id, waitKind: row.wait_kind, targetId: row.target_id, untilAt: row.until_at, nextHint: row.next_hint },
      now,
    );

    if (input.waitKind === 'issue') {
      const trigger = this.evaluateIssueWaitTarget(targetId);
      if (trigger) {
        this.fireWaitInTx(row, trigger, now, tx);
        return { id: row.id, status: 'fired', seq };
      }
    } else if (input.waitKind === 'agent' && targetId) {
      const trigger = this.evaluateAgentWaitTarget(targetId);
      if (trigger) {
        if (trigger.trigger === 'agent_idle_completed') {
          if (opts?.precheckedHasActiveBg === true) {
            return { id: row.id, status: 'waiting', seq };
          }
          if (opts?.precheckedHasActiveBg === undefined && this.hasActiveBgCheckerConfigured()) {
            tx.onCommit(() => this.maybeFireIdleWorkerWaits(targetId, now));
            return { id: row.id, status: 'waiting', seq };
          }
        }
        if (
          trigger.trigger === 'agent_already_exited' &&
          (trigger.exitStatus === 'killed' || trigger.exitStatus === 'closed') &&
          !this.hasNonEmptyNextHint(row)
        ) {
          this.cancelWaitInTx(row, 'agent_already_terminated', now, tx, { exitStatus: trigger.exitStatus });
          return { id: row.id, status: 'cancelled', seq };
        }
        this.fireWaitInTx(row, trigger, now, tx);
        return { id: row.id, status: 'fired', seq };
      }
    } else if (input.waitKind === 'until' && untilAt !== null) {
      if (untilAt <= now) {
        this.fireWaitInTx(row, { trigger: 'until_reached' }, now, tx);
        return { id: row.id, status: 'fired', seq };
      }
      tx.onCommit(() => { this.armWaitTimer(row.id, untilAt); });
    } else if (input.waitKind === 'owner') {
      const pendingOwner = this.findPendingMatureOwnerInbox(actorId, now);
      if (pendingOwner) {
        this.fireWaitInTx(
          row,
          {
            trigger: 'owner_inbox_already_pending',
            inboxSeq: Number(pendingOwner.seq),
            senderId: pendingOwner.sender_id,
          },
          now,
          tx,
        );
        return { id: row.id, status: 'fired', seq };
      }
    }

    return { id: row.id, status: 'waiting', seq };
  }

  execCancelWait(
    waitId: string,
    now: number,
    tx: GroupCommitTx,
    caller?: KernelCallerIdentity,
  ): { cancelled: boolean; seq: number } {
    const resolvedCaller = resolveCallerIdentity(this.db.raw, caller);
    if (resolvedCaller && !resolvedCaller.isRoot) {
      const existing = this.stmtWaitById.get(waitId) as WaitRow | undefined;
      if (existing) {
        const ownerId = typeof existing.actor_id === 'string' ? existing.actor_id.trim() : '';
        if (ownerId !== resolvedCaller.callerActorId) {
          throw makePermissionDeniedError(
            `PERMISSION_DENIED: actor "${resolvedCaller.callerActorId}" cannot cancel wait "${waitId}" owned by "${ownerId || 'unknown'}"`,
          );
        }
      }
    }
    const cancelled = Number(this.stmtCancelWait.run(waitId).changes) > 0;
    const seq = this.db.appendSyncAction('wait', waitId, 'delete', { waitId, cancelled }, now);
    tx.onCommit(() => { this.clearWaitTimer(waitId); });
    return { cancelled, seq };
  }

  onIssueClosed(issueId: string, now: number, tx: GroupCommitTx): number {
    const waits = this.stmtWaitingByKindTarget.all('issue', issueId) as unknown as WaitRow[];
    let fired = 0;
    for (const w of waits) if (this.fireWaitInTx(w, { trigger: 'issue_closed' }, now, tx)) fired += 1;
    return fired;
  }

  onActorExited(
    actorId: string,
    exitStatus: string,
    now: number,
    tx: GroupCommitTx,
    opts?: { holdReason?: string | null; reason?: string | null },
  ): number {
    if (exitStatus === 'idle') {
      tx.onCommit(() => this.maybeFireIdleWorkerWaits(actorId, now));
      return 0;
    }
    if (exitStatus === 'held') {
      const waits = this.stmtWaitingByKindTarget.all('agent', actorId) as unknown as WaitRow[];
      if (waits.length === 0) return 0;
      const actor = this.stmtActorStatus.get(actorId) as
        | { kind: string; status: string; hold_reason: string | null; status_line: string | null }
        | undefined;
      const triggerInfo = this.buildHeldTriggerInfo(
        actorId,
        exitStatus,
        opts?.holdReason !== undefined ? opts.holdReason : (actor?.hold_reason ?? null),
        actor?.status_line ?? null,
        'agent_held',
        opts?.reason ?? null,
      );
      let fired = 0;
      for (const w of waits) if (this.fireWaitInTx(w, triggerInfo, now, tx)) fired += 1;
      return fired;
    }
    if (!isTerminalActorStatus(exitStatus)) return 0;
    const unread = this.stmtCancelUnreadWorkerMessages.all(now, actorId, now) as { seq: number; sender_id: string | null }[];
    for (const row of unread) deleteInboxFtsInTx(this.db.raw, Number(row.seq));
    this.stmtDrainPendingInboxForActor.run(now, actorId);
    // One passive receipt per live sender. Never wake a parent just for cleanup
    // or quote the contents of messages into another actor's context.
    for (const [sender, rows] of Map.groupBy(unread, row => row.sender_id)) {
      if (!sender || sender === 'user' || sender.toLowerCase() === 'parent') continue;
      const target = this.stmtActorStatus.get(sender);
      if (!target || isTerminalActorStatus(String(target.status))) continue;
      const refs = unreadInboxRefs(rows.sort((a, b) => b.seq - a.seq));
      this.cb.postInboxInTx({
        targetActorId: sender, senderId: 'harness', kind: 'inbox.undelivered', readUrgency: 'next',
        payload: { body: `${actorId} 已终止，未领取 ${refs}。结报可能未包含这些要求。` },
      }, now, tx, 'inbox');
    }
    tx.onCommit(() => this.cb.onActorTerminal(actorId));
    for (const own of this.stmtWaitingByActor.all(actorId) as unknown as WaitRow[]) {
      this.cancelWaitInTx(own, 'actor_terminal', now, tx, { exitStatus });
    }
    if (exitStatus === 'killed' || exitStatus === 'closed') {
      // Drain any already-enqueued undrained empty-next `agent_idle_completed` wait.satisfied
      // row for this terminated actor so it cannot wake the parent in a trailing empty turn.
      this.stmtDrainTrailingEmptyNextIdleWaitSatisfied.run(now, actorId);
    }
    const waits = this.stmtWaitingByKindTarget.all('agent', actorId) as unknown as WaitRow[];
    let fired = 0;
    for (const w of waits) {
      if (!this.hasNonEmptyNextHint(w)) {
        if (exitStatus === 'killed' || exitStatus === 'closed') {
          this.cancelWaitInTx(w, 'agent_terminated', now, tx, { exitStatus });
          continue;
        }
        const deliveredSeq = this.findDeliveredAgentInboxSinceWait(w, now);
        if (deliveredSeq !== null) {
          this.satisfyWaitQuietlyInTx(
            w,
            { trigger: 'agent_exited', exitStatus, suppressedByInboxSeq: deliveredSeq },
            now,
            tx,
          );
          continue;
        }
      }
      if (this.fireWaitInTx(w, { trigger: 'agent_exited', exitStatus }, now, tx)) fired += 1;
    }
    return fired;
  }

  onInboxFromOwner(
    targetActorId: string,
    senderId: string,
    readUrgency: string,
    now: number,
    tx?: GroupCommitTx,
    kind?: string | null,
    payload?: unknown,
    inboxSeq?: number,
  ): void {
    if (isSyntheticInboxKind(kind)) return;
    const firedWaits: WaitRow[] = [];
    const markSatisfied = (w: WaitRow, trigger: string) => {
      if (Number(this.stmtMarkWaitFired.run(now, w.id).changes) === 0) return;
      firedWaits.push(w);
      this.db.appendSyncAction(
        'wait', w.id, 'event',
        { id: w.id, actorId: w.actor_id, waitKind: w.wait_kind, targetId: w.target_id, status: 'fired', next: w.next_hint, nextHint: w.next_hint, trigger, senderId },
        now,
      );
      const cleanup = () => { this.clearWaitTimer(w.id); this.totalWaitWakeups += 1; };
      if (tx) tx.onCommit(cleanup);
      else cleanup();
    };
    if (isOwnerInboxMessage({ senderId, kind })) {
      for (const w of this.stmtWaitingOwnerByActor.all(targetActorId) as unknown as WaitRow[]) markSatisfied(w, 'owner_inbox');
      if (typeof inboxSeq === 'number' && firedWaits.length > 0) {
        this.attachSatisfiedWaitHintsToInboxRow(inboxSeq, firedWaits, { appendTextFooter: false });
      }
      return;
    }
    if (!this.canSettleAgentWait(targetActorId, senderId, readUrgency, payload)) return;
    for (const w of this.stmtWaitingByKindTarget.all('agent', senderId) as unknown as WaitRow[]) {
      if (w.actor_id === targetActorId) markSatisfied(w, 'agent_inbox');
    }
    if (typeof inboxSeq === 'number' && firedWaits.length > 0) {
      const normalizedKind = typeof kind === 'string' ? kind.trim().toLowerCase() : '';
      this.attachSatisfiedWaitHintsToInboxRow(inboxSeq, firedWaits, {
        appendTextFooter: normalizedKind !== 'issue_say',
      });
    }
  }

  private cancelWaitInTx(
    wait: WaitRow,
    reason: string,
    now: number,
    tx: GroupCommitTx,
    extra?: Record<string, unknown>,
  ): boolean {
    if (Number(this.stmtCancelWait.run(wait.id).changes) === 0) return false;
    this.db.appendSyncAction(
      'wait',
      wait.id,
      'event',
      {
        id: wait.id,
        actorId: wait.actor_id,
        waitKind: wait.wait_kind,
        targetId: wait.target_id,
        status: 'cancelled',
        reason,
        ...(extra ?? {}),
      },
      now,
    );
    tx.onCommit(() => {
      this.clearWaitTimer(wait.id);
    });
    return true;
  }

  private satisfyWaitQuietlyInTx(
    wait: WaitRow,
    triggerInfo: Record<string, unknown>,
    now: number,
    tx: GroupCommitTx,
  ): boolean {
    if (this.cb.isActorTerminal(wait.actor_id)) {
      return this.cancelWaitInTx(wait, 'waiter_terminal', now, tx);
    }
    if (Number(this.stmtMarkWaitFired.run(now, wait.id).changes) === 0) return false;
    this.db.appendSyncAction(
      'wait',
      wait.id,
      'event',
      {
        id: wait.id,
        actorId: wait.actor_id,
        waitKind: wait.wait_kind,
        targetId: wait.target_id,
        status: 'fired',
        next: wait.next_hint,
        nextHint: wait.next_hint,
        suppressedInbox: true,
        ...triggerInfo,
      },
      now,
    );
    tx.onCommit(() => {
      this.clearWaitTimer(wait.id);
      this.totalWaitWakeups += 1;
    });
    return true;
  }

  private fireWaitInTx(wait: WaitRow, triggerInfo: Record<string, unknown>, now: number, tx: GroupCommitTx): boolean {
    if (this.cb.isActorTerminal(wait.actor_id)) {
      this.cancelWaitInTx(wait, 'waiter_terminal', now, tx);
      return false;
    }
    if (Number(this.stmtMarkWaitFired.run(now, wait.id).changes) === 0) return false;
    this.db.appendSyncAction('wait', wait.id, 'event', { id: wait.id, actorId: wait.actor_id, waitKind: wait.wait_kind, targetId: wait.target_id, status: 'fired', next: wait.next_hint, nextHint: wait.next_hint, ...triggerInfo }, now);
    this.cb.postInboxInTx(
      {
        targetActorId: wait.actor_id, senderId: 'harness', kind: 'wait.satisfied',
        ...(triggerInfo.actorStatus === 'held'
          ? { readUrgency: 'now' as const } : {}),
        refId: wait.target_id ?? wait.id,
        payload: { waitId: wait.id, waitKind: wait.wait_kind, targetId: wait.target_id, untilAt: wait.until_at, next: wait.next_hint, ...triggerInfo },
        dedupKey: `wait:${wait.id}`,
      },
      now, tx, 'wait.satisfied',
    );
    tx.onCommit(() => { this.clearWaitTimer(wait.id); this.totalWaitWakeups += 1; });
    return true;
  }

  private hydrateWaits(now: number): void {
    const waits = this.stmtAllWaitingWaits.all() as unknown as WaitRow[];
    for (const w of waits) {
      if (this.cb.isActorTerminal(w.actor_id)) {
        void this.cb.enqueueWrite((tx) => {
          const fresh = this.stmtWaitById.get(w.id) as WaitRow | undefined;
          if (fresh?.status === 'waiting') {
            this.stmtCancelWait.run(fresh.id);
            this.db.appendSyncAction('wait', fresh.id, 'event', { id: fresh.id, actorId: fresh.actor_id, waitKind: fresh.wait_kind, targetId: fresh.target_id, status: 'cancelled', reason: 'waiter_terminal_on_restart' }, Date.now());
            tx.onCommit(() => { this.clearWaitTimer(fresh.id); });
          }
        }).catch((err) => this.cb.recordError('hydrate_terminal_wait', err, { waitId: w.id }));
        continue;
      }
      if (w.wait_kind === 'until' && w.until_at !== null) {
        this.armWaitTimer(w.id, w.until_at, 0, w.until_at <= now ? 'hydrate_until_wait' : 'trigger_until_wait');
      } else if (w.wait_kind === 'issue') {
        const trigger = this.evaluateIssueWaitTarget(w.target_id, true);
        if (trigger) {
          void this.cb.enqueueWrite((tx) => {
            const fresh = this.stmtWaitById.get(w.id) as WaitRow | undefined;
            if (fresh?.status === 'waiting') {
              const latestTrigger = this.evaluateIssueWaitTarget(fresh.target_id, true);
              if (latestTrigger) this.fireWaitInTx(fresh, latestTrigger, Date.now(), tx);
            }
          }).catch((err) => this.cb.recordError('hydrate_issue_wait', err, { waitId: w.id }));
        }
      } else if (w.wait_kind === 'agent' && w.target_id) {
        const targetId = w.target_id;
        const trigger = this.evaluateAgentWaitTarget(targetId, true);
        if (trigger) {
          void (async () => {
            if (
              trigger.trigger === 'agent_idle_completed_on_restart' &&
              this.cb.hasActiveBackgroundTasks
            ) {
              const hasActiveBg = await this.checkActorHasActiveBgTasks(targetId);
              if (this.closed || hasActiveBg || !this.isIdleCompletedWorker(targetId)) return;
            }
            await this.cb.enqueueWrite((tx) => {
              if (this.closed) return;
              if (
                trigger.trigger === 'agent_idle_completed_on_restart' &&
                !this.isIdleCompletedWorker(targetId)
              ) {
                return;
              }
              const fresh = this.stmtWaitById.get(w.id) as WaitRow | undefined;
              if (fresh?.status === 'waiting') {
                const fireNow = Date.now();
                if (!this.hasNonEmptyNextHint(fresh)) {
                  if (
                    trigger.trigger === 'agent_exited_on_restart' &&
                    (trigger.exitStatus === 'killed' || trigger.exitStatus === 'closed')
                  ) {
                    this.cancelWaitInTx(fresh, 'agent_terminated_on_restart', fireNow, tx, {
                      exitStatus: trigger.exitStatus,
                    });
                    return;
                  }
                  if (trigger.trigger === 'agent_idle_completed_on_restart') {
                    const deliveredSeq = this.findDeliveredAgentInboxSinceWait(fresh, fireNow);
                    if (deliveredSeq !== null) {
                      this.satisfyWaitQuietlyInTx(
                        fresh,
                        { ...trigger, suppressedByInboxSeq: deliveredSeq },
                        fireNow,
                        tx,
                      );
                      return;
                    }
                  }
                }
                this.fireWaitInTx(fresh, trigger, fireNow, tx);
              }
            });
          })().catch((err) => this.cb.recordError('hydrate_agent_wait', err, { waitId: w.id }));
        }
      } else if (w.wait_kind === 'owner') {
        const pendingOwner = this.findPendingMatureOwnerInbox(w.actor_id, now);
        if (pendingOwner) {
          void this.cb.enqueueWrite((tx) => {
            const fresh = this.stmtWaitById.get(w.id) as WaitRow | undefined;
            if (fresh?.status !== 'waiting') return;
            const latest = this.findPendingMatureOwnerInbox(fresh.actor_id, Math.max(Date.now(), now));
            if (latest) {
              this.fireWaitInTx(
                fresh,
                {
                  trigger: 'owner_inbox_pending_on_restart',
                  inboxSeq: Number(latest.seq),
                  senderId: latest.sender_id,
                },
                Date.now(),
                tx,
              );
            }
          }).catch((err) => this.cb.recordError('hydrate_owner_wait', err, { waitId: w.id }));
        }
      }
    }
  }

  private armWaitTimer(waitId: string, untilAt: number, retryMs = 0, source = 'trigger_until_wait'): void {
    if (this.closed) return;
    this.clearWaitTimer(waitId);
    const delay = Math.min(Math.max(retryMs, untilAt - Date.now()), MAX_TIMEOUT_MS);
    const timer = setTimeout(async () => {
      if (this.closed || this.waitTimers.get(waitId) !== timer) return;
      if (Date.now() < untilAt) { this.armWaitTimer(waitId, untilAt); return; }
      // Keep ownership until commit. Cancellation or re-registration may
      // replace this timer while the write is queued.
      try {
        await this.cb.enqueueWrite((tx) => {
          if (this.closed || this.waitTimers.get(waitId) !== timer) return;
          const fresh = this.stmtWaitById.get(waitId) as WaitRow | undefined;
          if (fresh?.status === 'waiting' && fresh.wait_kind === 'until' && fresh.until_at === untilAt) {
            this.fireWaitInTx(fresh, { trigger: 'until_reached' }, Date.now(), tx);
          }
        });
        if (this.waitTimers.get(waitId) === timer) this.clearWaitTimer(waitId);
      } catch (err) {
        if (this.waitTimers.get(waitId) === timer) {
          if (isSqliteLockConflict(err)) {
            const backoff = retryMs === 0 ? 250 : Math.min(30_000, retryMs * 2);
            this.armWaitTimer(waitId, untilAt, backoff);
          } else {
            this.clearWaitTimer(waitId);
          }
        }
        this.cb.recordError(source, err, { waitId });
      }
    }, delay);
    timer.unref();
    this.waitTimers.set(waitId, timer);
  }

  private clearWaitTimer(waitId: string): void {
    const prev = this.waitTimers.get(waitId);
    if (prev) { clearTimeout(prev); this.waitTimers.delete(waitId); }
  }
}
