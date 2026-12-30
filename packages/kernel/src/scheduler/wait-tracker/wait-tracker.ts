import crypto from 'node:crypto';
import { isSyntheticInboxKind } from '../../../../platform/src/index.ts';
import { isOwnerInboxMessage } from '../../../../store/src/index.ts';
import {
  makePermissionDeniedError,
  resolveCallerIdentity,
  type KernelCallerIdentity,
} from '../../protocol/handlers/subtree-authz.ts';
import type { WaitRegisterInput } from '../../protocol/types.ts';
import type { KernelDb } from '../../store/db.ts';
import type { GroupCommitTx } from '../../store/group-commit.ts';
import { isTerminalActorStatus } from '../../store/schema.ts';
import { deleteInboxFtsInTx } from '../../store/search-index-writer.ts';
import { validateWaitTargetId } from '../time-parser.ts';
import type { TurnScheduler } from '../turn-scheduler.ts';
import {
  assertNoAgentWaitCycle,
  attachSatisfiedWaitHintsToInboxRow,
  buildHeldTriggerInfo,
  canSettleAgentWait,
  evaluateAgentWaitTarget,
  evaluateIssueWaitTarget,
  findDeliveredAgentInboxSinceWait,
  findPendingMatureOwnerInbox,
  hasNonEmptyNextHint,
  isIdleCompletedWorker,
  unreadInboxRefs,
} from './predicates-and-payloads.ts';
import { WaitSettlementController } from './settlement-and-hydration.ts';
import {
  prepareWaitTrackerStatements,
  type WaitRow,
  type WaitTrackerCallbacks,
  type WaitTrackerStatements,
} from './statements.ts';

export class WaitTracker {
  private readonly db: KernelDb;
  private readonly scheduler: TurnScheduler;
  private readonly cb: WaitTrackerCallbacks;
  private readonly stmts: WaitTrackerStatements;
  private readonly settlement: WaitSettlementController;
  private closed = false;

  constructor(db: KernelDb, scheduler: TurnScheduler, cb: WaitTrackerCallbacks) {
    this.db = db;
    this.scheduler = scheduler;
    this.cb = cb;
    this.stmts = prepareWaitTrackerStatements(db);
    this.settlement = new WaitSettlementController({
      db,
      stmts: this.stmts,
      scheduler,
      cb,
      isClosed: () => this.closed,
      checkActorHasActiveBgTasks: (actorId) => this.checkActorHasActiveBgTasks(actorId),
    });
  }

  start(now: number): void {
    this.closed = false;
    this.settlement.hydrateWaits(now);
  }

  close(): void {
    this.closed = true;
    this.settlement.clearAllTimers();
  }

  getMetrics(): { armedWaitTimers: number; totalWaitWakeups: number } {
    return this.settlement.getMetrics();
  }

  hasActiveBgCheckerConfigured(): boolean {
    return typeof this.cb.hasActiveBackgroundTasks === 'function';
  }

  isIdleCompletedWorkerSync(actorId: string): boolean {
    return isIdleCompletedWorker(this.stmts, this.scheduler, actorId);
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

  hasMatchingInboxWait(
    targetActorId: string,
    senderId: string,
    readUrgency: string,
    kind?: string | null,
    payload?: unknown,
  ): boolean {
    if (isSyntheticInboxKind(kind)) return false;
    if (isOwnerInboxMessage({ senderId, kind })) {
      return (this.stmts.stmtWaitingOwnerByActor.all(targetActorId) as unknown as WaitRow[]).length > 0;
    }
    if (!canSettleAgentWait(this.stmts, this.scheduler, targetActorId, senderId, readUrgency, payload)) {
      return false;
    }
    const waits = this.stmts.stmtWaitingByKindTarget.all('agent', senderId) as unknown as WaitRow[];
    return waits.some((w) => w.actor_id === targetActorId);
  }

  maybeFireIdleWorkerWaits(actorId: string, now: number): void {
    this.settlement.maybeFireIdleWorkerWaits(actorId, now);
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
      const targetActor = this.stmts.stmtActorStatus.get(validatedTargetId) as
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
      assertNoAgentWaitCycle(this.stmts, actorId, targetId);
    } else if (input.waitKind === 'issue') {
      targetId = validateWaitTargetId('issue', targetId);
    }

    const existing =
      input.waitKind === 'owner'
        ? (this.stmts.stmtFindActiveOwnerWait.get(actorId) as WaitRow | undefined)
        : input.waitKind === 'until' && targetId === null && untilAt !== null
          ? (this.stmts.stmtFindActiveUntilWait.get(actorId, untilAt) as WaitRow | undefined)
          : targetId !== null
            ? (this.stmts.stmtFindActiveWait.get(actorId, input.waitKind, targetId) as WaitRow | undefined)
            : undefined;
    let row: WaitRow;
    if (existing) {
      const mergedHint = nextHint || existing.next_hint;
      const mergedUntil = untilAt ?? existing.until_at;
      this.stmts.stmtUpdateActiveWait.run(mergedUntil, mergedHint, now, existing.id);
      row = { ...existing, until_at: mergedUntil, next_hint: mergedHint, created_at: now };
    } else {
      const id = input.id ?? `wait-${crypto.randomBytes(6).toString('hex')}`;
      this.stmts.stmtInsertWait.run(id, actorId, input.waitKind, targetId, untilAt, nextHint, now);
      row = {
        id,
        actor_id: actorId,
        wait_kind: input.waitKind,
        target_id: targetId,
        until_at: untilAt,
        next_hint: nextHint,
        status: 'waiting',
        created_at: now,
      };
    }
    const seq = this.db.appendSyncAction(
      'wait',
      row.id,
      'upsert',
      {
        id: row.id,
        actorId: row.actor_id,
        waitKind: row.wait_kind,
        targetId: row.target_id,
        untilAt: row.until_at,
        nextHint: row.next_hint,
      },
      now,
    );

    if (input.waitKind === 'issue') {
      const trigger = evaluateIssueWaitTarget(this.stmts, targetId);
      if (trigger) {
        this.settlement.fireWaitInTx(row, trigger, now, tx);
        return { id: row.id, status: 'fired', seq };
      }
    } else if (input.waitKind === 'agent' && targetId) {
      const trigger = evaluateAgentWaitTarget(this.stmts, this.scheduler, targetId);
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
          !hasNonEmptyNextHint(row)
        ) {
          this.settlement.cancelWaitInTx(row, 'agent_already_terminated', now, tx, {
            exitStatus: trigger.exitStatus,
          });
          return { id: row.id, status: 'cancelled', seq };
        }
        this.settlement.fireWaitInTx(row, trigger, now, tx);
        return { id: row.id, status: 'fired', seq };
      }
    } else if (input.waitKind === 'until' && untilAt !== null) {
      if (untilAt <= now) {
        this.settlement.fireWaitInTx(row, { trigger: 'until_reached' }, now, tx);
        return { id: row.id, status: 'fired', seq };
      }
      tx.onCommit(() => {
        this.settlement.armWaitTimer(row.id, untilAt);
      });
    } else if (input.waitKind === 'owner') {
      const pendingOwner = findPendingMatureOwnerInbox(this.stmts, actorId, now);
      if (pendingOwner) {
        this.settlement.fireWaitInTx(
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
      const existing = this.stmts.stmtWaitById.get(waitId) as WaitRow | undefined;
      if (existing) {
        const ownerId = typeof existing.actor_id === 'string' ? existing.actor_id.trim() : '';
        if (ownerId !== resolvedCaller.callerActorId) {
          throw makePermissionDeniedError(
            `PERMISSION_DENIED: actor "${resolvedCaller.callerActorId}" cannot cancel wait "${waitId}" owned by "${ownerId || 'unknown'}"`,
          );
        }
      }
    }
    const cancelled = Number(this.stmts.stmtCancelWait.run(waitId).changes) > 0;
    const seq = this.db.appendSyncAction('wait', waitId, 'delete', { waitId, cancelled }, now);
    tx.onCommit(() => {
      this.settlement.clearWaitTimer(waitId);
    });
    return { cancelled, seq };
  }

  onIssueClosed(issueId: string, now: number, tx: GroupCommitTx): number {
    const waits = this.stmts.stmtWaitingByKindTarget.all('issue', issueId) as unknown as WaitRow[];
    let fired = 0;
    for (const w of waits) {
      if (this.settlement.fireWaitInTx(w, { trigger: 'issue_closed' }, now, tx)) fired += 1;
    }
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
      const waits = this.stmts.stmtWaitingByKindTarget.all('agent', actorId) as unknown as WaitRow[];
      if (waits.length === 0) return 0;
      const actor = this.stmts.stmtActorStatus.get(actorId) as
        | { kind: string; status: string; hold_reason: string | null; status_line: string | null }
        | undefined;
      const triggerInfo = buildHeldTriggerInfo(
        actorId,
        exitStatus,
        opts?.holdReason !== undefined ? opts.holdReason : (actor?.hold_reason ?? null),
        actor?.status_line ?? null,
        'agent_held',
        opts?.reason ?? null,
      );
      let fired = 0;
      for (const w of waits) if (this.settlement.fireWaitInTx(w, triggerInfo, now, tx)) fired += 1;
      return fired;
    }
    if (!isTerminalActorStatus(exitStatus)) return 0;
    const unread = this.stmts.stmtCancelUnreadWorkerMessages.all(now, actorId, now) as {
      seq: number;
      sender_id: string | null;
    }[];
    for (const row of unread) deleteInboxFtsInTx(this.db.raw, Number(row.seq));
    this.stmts.stmtDrainPendingInboxForActor.run(now, actorId);
    // One passive receipt per live sender. Never wake a parent just for cleanup
    // or quote the contents of messages into another actor's context.
    for (const [sender, rows] of Map.groupBy(unread, (row) => row.sender_id)) {
      if (!sender || sender === 'user' || sender.toLowerCase() === 'parent') continue;
      const target = this.stmts.stmtActorStatus.get(sender);
      if (!target || isTerminalActorStatus(String(target.status))) continue;
      const refs = unreadInboxRefs(rows.sort((a, b) => b.seq - a.seq));
      this.cb.postInboxInTx(
        {
          targetActorId: sender,
          senderId: 'harness',
          kind: 'inbox.undelivered',
          readUrgency: 'next',
          payload: { body: `${actorId} 已终止，未领取 ${refs}。结报可能未包含这些要求。` },
        },
        now,
        tx,
        'inbox',
      );
    }
    tx.onCommit(() => this.cb.onActorTerminal(actorId));
    for (const own of this.stmts.stmtWaitingByActor.all(actorId) as unknown as WaitRow[]) {
      this.settlement.cancelWaitInTx(own, 'actor_terminal', now, tx, { exitStatus });
    }
    if (exitStatus === 'killed' || exitStatus === 'closed') {
      // Drain any already-enqueued undrained empty-next `agent_idle_completed` wait.satisfied
      // row for this terminated actor so it cannot wake the parent in a trailing empty turn.
      this.stmts.stmtDrainTrailingEmptyNextIdleWaitSatisfied.run(now, actorId);
    }
    const waits = this.stmts.stmtWaitingByKindTarget.all('agent', actorId) as unknown as WaitRow[];
    let fired = 0;
    for (const w of waits) {
      if (!hasNonEmptyNextHint(w)) {
        if (exitStatus === 'killed' || exitStatus === 'closed') {
          this.settlement.cancelWaitInTx(w, 'agent_terminated', now, tx, { exitStatus });
          continue;
        }
        const deliveredSeq = findDeliveredAgentInboxSinceWait(this.stmts, w, now);
        if (deliveredSeq !== null) {
          this.settlement.satisfyWaitQuietlyInTx(
            w,
            { trigger: 'agent_exited', exitStatus, suppressedByInboxSeq: deliveredSeq },
            now,
            tx,
          );
          continue;
        }
      }
      if (this.settlement.fireWaitInTx(w, { trigger: 'agent_exited', exitStatus }, now, tx)) fired += 1;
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
      if (this.settlement.markWaitSatisfiedFromInbox(w, trigger, senderId, now, tx)) {
        firedWaits.push(w);
      }
    };
    if (isOwnerInboxMessage({ senderId, kind })) {
      for (const w of this.stmts.stmtWaitingOwnerByActor.all(targetActorId) as unknown as WaitRow[]) {
        markSatisfied(w, 'owner_inbox');
      }
      if (typeof inboxSeq === 'number' && firedWaits.length > 0) {
        attachSatisfiedWaitHintsToInboxRow(this.stmts, inboxSeq, firedWaits, { appendTextFooter: false });
      }
      return;
    }
    if (!canSettleAgentWait(this.stmts, this.scheduler, targetActorId, senderId, readUrgency, payload)) {
      return;
    }
    for (const w of this.stmts.stmtWaitingByKindTarget.all('agent', senderId) as unknown as WaitRow[]) {
      if (w.actor_id === targetActorId) markSatisfied(w, 'agent_inbox');
    }
    if (typeof inboxSeq === 'number' && firedWaits.length > 0) {
      const normalizedKind = typeof kind === 'string' ? kind.trim().toLowerCase() : '';
      attachSatisfiedWaitHintsToInboxRow(this.stmts, inboxSeq, firedWaits, {
        appendTextFooter: normalizedKind !== 'issue_say',
      });
    }
  }
}
