import type { KernelDb } from '../../store/db.ts';
import type { GroupCommitTx } from '../../store/group-commit.ts';
import type { TurnScheduler } from '../turn-scheduler.ts';
import {
  evaluateAgentWaitTarget,
  evaluateIssueWaitTarget,
  findDeliveredAgentInboxSinceWait,
  findPendingMatureOwnerInbox,
  hasNonEmptyNextHint,
  isIdleCompletedWorker,
  isSqliteLockConflict,
} from './predicates-and-payloads.ts';
import type { WaitRow, WaitTrackerCallbacks, WaitTrackerStatements } from './statements.ts';

const MAX_TIMEOUT_MS = 2_147_483_647;

export interface WaitSettlementDeps {
  readonly db: KernelDb;
  readonly stmts: WaitTrackerStatements;
  readonly scheduler: TurnScheduler;
  readonly cb: WaitTrackerCallbacks;
  readonly isClosed: () => boolean;
  readonly checkActorHasActiveBgTasks: (actorId: string) => Promise<boolean>;
}

export class WaitSettlementController {
  private readonly deps: WaitSettlementDeps;
  private readonly waitTimers = new Map<string, NodeJS.Timeout>();
  private totalWaitWakeups = 0;

  constructor(deps: WaitSettlementDeps) {
    this.deps = deps;
  }

  getMetrics(): { armedWaitTimers: number; totalWaitWakeups: number } {
    return { armedWaitTimers: this.waitTimers.size, totalWaitWakeups: this.totalWaitWakeups };
  }

  clearAllTimers(): void {
    for (const t of this.waitTimers.values()) clearTimeout(t);
    this.waitTimers.clear();
  }

  clearWaitTimer(waitId: string): void {
    const prev = this.waitTimers.get(waitId);
    if (prev) {
      clearTimeout(prev);
      this.waitTimers.delete(waitId);
    }
  }

  cancelWaitInTx(
    wait: WaitRow,
    reason: string,
    now: number,
    tx: GroupCommitTx,
    extra?: Record<string, unknown>,
  ): boolean {
    if (Number(this.deps.stmts.stmtCancelWait.run(wait.id).changes) === 0) return false;
    this.deps.db.appendSyncAction(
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

  satisfyWaitQuietlyInTx(
    wait: WaitRow,
    triggerInfo: Record<string, unknown>,
    now: number,
    tx: GroupCommitTx,
  ): boolean {
    if (this.deps.cb.isActorTerminal(wait.actor_id)) {
      return this.cancelWaitInTx(wait, 'waiter_terminal', now, tx);
    }
    if (Number(this.deps.stmts.stmtMarkWaitFired.run(now, wait.id).changes) === 0) return false;
    this.deps.db.appendSyncAction(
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

  fireWaitInTx(
    wait: WaitRow,
    triggerInfo: Record<string, unknown>,
    now: number,
    tx: GroupCommitTx,
  ): boolean {
    if (this.deps.cb.isActorTerminal(wait.actor_id)) {
      this.cancelWaitInTx(wait, 'waiter_terminal', now, tx);
      return false;
    }
    if (Number(this.deps.stmts.stmtMarkWaitFired.run(now, wait.id).changes) === 0) return false;
    this.deps.db.appendSyncAction(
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
        ...triggerInfo,
      },
      now,
    );
    this.deps.cb.postInboxInTx(
      {
        targetActorId: wait.actor_id,
        senderId: 'harness',
        kind: 'wait.satisfied',
        ...(triggerInfo.actorStatus === 'held' ? { readUrgency: 'now' as const } : {}),
        refId: wait.target_id ?? wait.id,
        payload: {
          waitId: wait.id,
          waitKind: wait.wait_kind,
          targetId: wait.target_id,
          untilAt: wait.until_at,
          next: wait.next_hint,
          ...triggerInfo,
        },
        dedupKey: `wait:${wait.id}`,
      },
      now,
      tx,
      'wait.satisfied',
    );
    tx.onCommit(() => {
      this.clearWaitTimer(wait.id);
      this.totalWaitWakeups += 1;
    });
    return true;
  }

  markWaitSatisfiedFromInbox(
    wait: WaitRow,
    trigger: string,
    senderId: string,
    now: number,
    tx?: GroupCommitTx,
  ): boolean {
    if (Number(this.deps.stmts.stmtMarkWaitFired.run(now, wait.id).changes) === 0) return false;
    this.deps.db.appendSyncAction(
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
        trigger,
        senderId,
      },
      now,
    );
    const cleanup = () => {
      this.clearWaitTimer(wait.id);
      this.totalWaitWakeups += 1;
    };
    if (tx) tx.onCommit(cleanup);
    else cleanup();
    return true;
  }

  maybeFireIdleWorkerWaits(actorId: string, now: number): void {
    if (this.deps.isClosed()) return;
    const waits = this.deps.stmts.stmtWaitingByKindTarget.all('agent', actorId) as unknown as WaitRow[];
    if (waits.length === 0 || !isIdleCompletedWorker(this.deps.stmts, this.deps.scheduler, actorId)) return;
    void this.runIdleWorkerWaitCheck(actorId, now).catch((err) =>
      this.deps.cb.recordError('idle_worker_wait', err, { actorId }),
    );
  }

  private async runIdleWorkerWaitCheck(actorId: string, now: number): Promise<void> {
    if (this.deps.isClosed()) return;
    if (this.deps.cb.hasActiveBackgroundTasks) {
      const hasActiveBg = await this.deps.checkActorHasActiveBgTasks(actorId);
      if (
        this.deps.isClosed() ||
        hasActiveBg ||
        !isIdleCompletedWorker(this.deps.stmts, this.deps.scheduler, actorId)
      ) {
        return;
      }
    }
    await this.deps.cb.enqueueWrite((tx) => {
      if (this.deps.isClosed() || !isIdleCompletedWorker(this.deps.stmts, this.deps.scheduler, actorId)) {
        return;
      }
      const fireNow = Math.max(Date.now(), now);
      const fresh = this.deps.stmts.stmtWaitingByKindTarget.all('agent', actorId) as unknown as WaitRow[];
      for (const w of fresh) {
        if (!hasNonEmptyNextHint(w)) {
          const deliveredSeq = findDeliveredAgentInboxSinceWait(this.deps.stmts, w, fireNow);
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

  hydrateWaits(now: number): void {
    const waits = this.deps.stmts.stmtAllWaitingWaits.all() as unknown as WaitRow[];
    for (const w of waits) {
      if (this.deps.cb.isActorTerminal(w.actor_id)) {
        void this.deps.cb
          .enqueueWrite((tx) => {
            const fresh = this.deps.stmts.stmtWaitById.get(w.id) as WaitRow | undefined;
            if (fresh?.status === 'waiting') {
              this.deps.stmts.stmtCancelWait.run(fresh.id);
              this.deps.db.appendSyncAction(
                'wait',
                fresh.id,
                'event',
                {
                  id: fresh.id,
                  actorId: fresh.actor_id,
                  waitKind: fresh.wait_kind,
                  targetId: fresh.target_id,
                  status: 'cancelled',
                  reason: 'waiter_terminal_on_restart',
                },
                Date.now(),
              );
              tx.onCommit(() => {
                this.clearWaitTimer(fresh.id);
              });
            }
          })
          .catch((err) => this.deps.cb.recordError('hydrate_terminal_wait', err, { waitId: w.id }));
        continue;
      }
      if (w.wait_kind === 'until' && w.until_at !== null) {
        this.armWaitTimer(
          w.id,
          w.until_at,
          0,
          w.until_at <= now ? 'hydrate_until_wait' : 'trigger_until_wait',
        );
      } else if (w.wait_kind === 'issue') {
        const trigger = evaluateIssueWaitTarget(this.deps.stmts, w.target_id, true);
        if (trigger) {
          void this.deps.cb
            .enqueueWrite((tx) => {
              const fresh = this.deps.stmts.stmtWaitById.get(w.id) as WaitRow | undefined;
              if (fresh?.status === 'waiting') {
                const latestTrigger = evaluateIssueWaitTarget(this.deps.stmts, fresh.target_id, true);
                if (latestTrigger) this.fireWaitInTx(fresh, latestTrigger, Date.now(), tx);
              }
            })
            .catch((err) => this.deps.cb.recordError('hydrate_issue_wait', err, { waitId: w.id }));
        }
      } else if (w.wait_kind === 'agent' && w.target_id) {
        const targetId = w.target_id;
        const trigger = evaluateAgentWaitTarget(this.deps.stmts, this.deps.scheduler, targetId, true);
        if (trigger) {
          void (async () => {
            if (
              trigger.trigger === 'agent_idle_completed_on_restart' &&
              this.deps.cb.hasActiveBackgroundTasks
            ) {
              const hasActiveBg = await this.deps.checkActorHasActiveBgTasks(targetId);
              if (
                this.deps.isClosed() ||
                hasActiveBg ||
                !isIdleCompletedWorker(this.deps.stmts, this.deps.scheduler, targetId)
              ) {
                return;
              }
            }
            await this.deps.cb.enqueueWrite((tx) => {
              if (this.deps.isClosed()) return;
              if (
                trigger.trigger === 'agent_idle_completed_on_restart' &&
                !isIdleCompletedWorker(this.deps.stmts, this.deps.scheduler, targetId)
              ) {
                return;
              }
              const fresh = this.deps.stmts.stmtWaitById.get(w.id) as WaitRow | undefined;
              if (fresh?.status === 'waiting') {
                const fireNow = Date.now();
                if (!hasNonEmptyNextHint(fresh)) {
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
                    const deliveredSeq = findDeliveredAgentInboxSinceWait(this.deps.stmts, fresh, fireNow);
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
          })().catch((err) => this.deps.cb.recordError('hydrate_agent_wait', err, { waitId: w.id }));
        }
      } else if (w.wait_kind === 'owner') {
        const pendingOwner = findPendingMatureOwnerInbox(this.deps.stmts, w.actor_id, now);
        if (pendingOwner) {
          void this.deps.cb
            .enqueueWrite((tx) => {
              const fresh = this.deps.stmts.stmtWaitById.get(w.id) as WaitRow | undefined;
              if (fresh?.status !== 'waiting') return;
              const latest = findPendingMatureOwnerInbox(
                this.deps.stmts,
                fresh.actor_id,
                Math.max(Date.now(), now),
              );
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
            })
            .catch((err) => this.deps.cb.recordError('hydrate_owner_wait', err, { waitId: w.id }));
        }
      }
    }
  }

  armWaitTimer(waitId: string, untilAt: number, retryMs = 0, source = 'trigger_until_wait'): void {
    if (this.deps.isClosed()) return;
    this.clearWaitTimer(waitId);
    const delay = Math.min(Math.max(retryMs, untilAt - Date.now()), MAX_TIMEOUT_MS);
    const timer = setTimeout(async () => {
      if (this.deps.isClosed() || this.waitTimers.get(waitId) !== timer) return;
      if (Date.now() < untilAt) {
        this.armWaitTimer(waitId, untilAt);
        return;
      }
      // Keep ownership until commit. Cancellation or re-registration may
      // replace this timer while the write is queued.
      try {
        await this.deps.cb.enqueueWrite((tx) => {
          if (this.deps.isClosed() || this.waitTimers.get(waitId) !== timer) return;
          const fresh = this.deps.stmts.stmtWaitById.get(waitId) as WaitRow | undefined;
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
        this.deps.cb.recordError(source, err, { waitId });
      }
    }, delay);
    timer.unref();
    this.waitTimers.set(waitId, timer);
  }
}
