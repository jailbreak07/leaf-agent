import { performance } from 'node:perf_hooks';
import type { TurnScheduler } from '../../scheduler/turn-scheduler.ts';
import { executionGateBlocks, readExecutionGate } from '../handlers/turns.ts';
import type { RpcDispatcherDeps } from './dispatcher-context.ts';

const UDS_RECOVERY_WAKEUP_REASONS = new Set<string>([
  'provider_circuit_recovered',
  'capacity_recovered',
  'actor_resumed',
  'disconnect_recovery',
  'lease_expired_recovery',
]);

const NON_DISPATCHABLE_ACTOR_STATUSES = new Set<string>([
  'running',
  'held',
  'exited',
  'killed',
  'closed',
]);

interface PendingUdsWakeup {
  actorId: string;
  reason: string;
  inboxSeq?: number;
  ts: number;
  isRecovery: boolean;
}

interface SchedulerWakeupSubscribers {
  /** Persistent Runner daemons registered via `runner.hello` (receive all due ready + recovery wakeups). */
  readonly runnerConns: Set<string>;
  /** Connections registered only via `turn.acquire` / `live.subscribe` (receive recovery wakeups only). */
  readonly recoveryOnlyConns: Set<string>;
  /** Coalesced pending wakeups keyed by `actorId` within the current event-loop turn. */
  readonly pendingByActor: Map<string, PendingUdsWakeup>;
  flushScheduled: boolean;
}

const wakeupSubscribersByScheduler = new WeakMap<TurnScheduler, SchedulerWakeupSubscribers>();

const UDS_WAKEUP_FLUSH_SLICE_MS = 6;

function isActorImmediatelySchedulableForWakeup(
  deps: RpcDispatcherDeps,
  actorId: string,
  now: number,
): boolean {
  try {
    if (!actorId || actorId === 'user') return false;
    const executionGate = readExecutionGate(deps.db, {
      actorId,
      soonWakeupMs: deps.scheduler.getSoonWakeupMs(),
    });
    if (executionGateBlocks(executionGate)) return false;
    if (deps.scheduler.isDrainingForActor(actorId, now)) return false;
    if (deps.scheduler.getActiveTurn(actorId) !== undefined) return false;
    if (deps.scheduler.isActorRecovering(actorId)) return false;
    const actorRow = deps.ctx.stmts.stmtSelectActorStatus.get(actorId) as
      | { status?: string }
      | undefined;
    if (!actorRow || NON_DISPATCHABLE_ACTOR_STATUSES.has(actorRow.status ?? '')) return false;
    if (!deps.scheduler.isActorWakeupEligible(actorId, now)) return false;
    return deps.scheduler.hasPendingInbox(actorId, now);
  } catch {
    return false;
  }
}

function pruneClosedSubscriberConns(deps: RpcDispatcherDeps, subs: SchedulerWakeupSubscribers): void {
  for (const connId of [...subs.runnerConns]) {
    if (!deps.transport.hasConnection(connId)) {
      subs.runnerConns.delete(connId);
    }
  }
  for (const connId of [...subs.recoveryOnlyConns]) {
    if (!deps.transport.hasConnection(connId)) {
      subs.recoveryOnlyConns.delete(connId);
    }
  }
}

export function enqueueUdsWakeup(
  deps: RpcDispatcherDeps,
  ev: { actorId: string; reason: string; inboxSeq?: number; ts?: number },
): void {
  const subs = wakeupSubscribersByScheduler.get(deps.scheduler);
  if (!subs) return;
  const isRecovery = UDS_RECOVERY_WAKEUP_REASONS.has(ev.reason);
  if (isRecovery) {
    if (subs.runnerConns.size === 0 && subs.recoveryOnlyConns.size === 0) return;
  } else if (subs.runnerConns.size === 0) {
    return;
  }

  const ts = typeof ev.ts === 'number' && Number.isFinite(ev.ts) ? ev.ts : Date.now();
  const prev = subs.pendingByActor.get(ev.actorId);
  if (!prev) {
    subs.pendingByActor.set(ev.actorId, {
      actorId: ev.actorId,
      reason: ev.reason,
      ...(ev.inboxSeq !== undefined ? { inboxSeq: ev.inboxSeq } : {}),
      ts,
      isRecovery,
    });
  } else {
    // Recovery reasons take precedence over routine ready reasons so Runner local cooldowns
    // (e.g. half_open probe wait / manual actor.resume) are never masked by a same-tick 'inbox' wakeup.
    const nextReason = isRecovery || !prev.isRecovery ? ev.reason : prev.reason;
    const nextInboxSeq = ev.inboxSeq !== undefined ? ev.inboxSeq : prev.inboxSeq;
    subs.pendingByActor.set(ev.actorId, {
      actorId: ev.actorId,
      reason: nextReason,
      ...(nextInboxSeq !== undefined ? { inboxSeq: nextInboxSeq } : {}),
      ts: Math.max(prev.ts, ts),
      isRecovery: prev.isRecovery || isRecovery,
    });
  }

  if (subs.flushScheduled) return;
  subs.flushScheduled = true;
  const scheduleFlush = () => {
    setImmediate(() => {
      subs.flushScheduled = false;
      if (deps.isClosed?.()) {
        subs.pendingByActor.clear();
        return;
      }
      const batch = [...subs.pendingByActor.values()];
      subs.pendingByActor.clear();
      if (batch.length === 0) return;

      pruneClosedSubscriberConns(deps, subs);
      if (subs.runnerConns.size === 0 && subs.recoveryOnlyConns.size === 0) return;

      const runnerConns = [...subs.runnerConns];
      const allConns =
        subs.recoveryOnlyConns.size > 0 ? [...runnerConns, ...subs.recoveryOnlyConns] : runnerConns;
      const wallNow = Date.now();
      const sliceT0 = batch.length > 16 ? performance.now() : 0;
      for (let i = 0; i < batch.length; i += 1) {
        if (i > 0 && sliceT0 > 0 && performance.now() - sliceT0 >= UDS_WAKEUP_FLUSH_SLICE_MS) {
          for (let j = i; j < batch.length; j += 1) {
            const rem = batch[j]!;
            if (!subs.pendingByActor.has(rem.actorId)) {
              subs.pendingByActor.set(rem.actorId, rem);
            }
          }
          if (!subs.flushScheduled && subs.pendingByActor.size > 0) {
            subs.flushScheduled = true;
            scheduleFlush();
          }
          return;
        }
        const entry = batch[i]!;
        const targetConns = entry.isRecovery ? allConns : runnerConns;
        if (targetConns.length === 0) continue;
        if (!entry.isRecovery) {
          const checkNow = Math.max(wallNow, entry.ts);
          if (!isActorImmediatelySchedulableForWakeup(deps, entry.actorId, checkNow)) {
            continue;
          }
        }
        const payload = {
          type: 'notify' as const,
          event: 'wakeup' as const,
          actorId: entry.actorId,
          reason: entry.reason,
          ...(entry.inboxSeq !== undefined ? { inboxSeq: entry.inboxSeq } : {}),
        };
        for (const targetConnId of targetConns) {
          deps.transport.sendNotifyToConn(targetConnId, payload);
        }
      }
    });
  };
  scheduleFlush();
}

export function registerWakeupSubscriberConn(
  deps: RpcDispatcherDeps,
  connId: string,
  tier: 'runner' | 'recovery_only',
): void {
  if (!connId.startsWith('conn:')) return;
  let subs = wakeupSubscribersByScheduler.get(deps.scheduler);
  if (!subs) {
    subs = {
      runnerConns: new Set<string>(),
      recoveryOnlyConns: new Set<string>(),
      pendingByActor: new Map<string, PendingUdsWakeup>(),
      flushScheduled: false,
    };
    wakeupSubscribersByScheduler.set(deps.scheduler, subs);
    deps.scheduler.onWakeup((ev) => {
      enqueueUdsWakeup(deps, ev);
    });
  }
  if (!deps.transport.hasConnection(connId)) return;
  if (tier === 'runner') {
    subs.recoveryOnlyConns.delete(connId);
    subs.runnerConns.add(connId);
  } else if (!subs.runnerConns.has(connId)) {
    subs.recoveryOnlyConns.add(connId);
  }
}

export function unregisterWakeupSubscriberConn(
  target: TurnScheduler | Pick<RpcDispatcherDeps, 'scheduler'>,
  connId: string,
): void {
  const scheduler = 'scheduler' in target ? target.scheduler : target;
  const subs = wakeupSubscribersByScheduler.get(scheduler);
  if (!subs) return;
  subs.runnerConns.delete(connId);
  subs.recoveryOnlyConns.delete(connId);
}

export function getWakeupSubscriberCounts(scheduler: TurnScheduler): {
  runner: number;
  recoveryOnly: number;
} {
  const subs = wakeupSubscribersByScheduler.get(scheduler);
  return {
    runner: subs?.runnerConns.size ?? 0,
    recoveryOnly: subs?.recoveryOnlyConns.size ?? 0,
  };
}
