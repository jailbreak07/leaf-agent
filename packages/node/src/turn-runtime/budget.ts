import type { LeafRuntimePolicy } from '../../../platform/src/index.ts';
import {
  budgetLimits, getWorkspaceBudgetInFlightCents, readDbVersionSnapshot, releaseWorkspaceBudgetReservation,
  workspaceBudgetBlockDetail, workspaceTurnReservationId, type WorkspaceBudgetBlockDetail,
} from '../../../store/src/index.ts';
import type { TurnRuntime } from './runtime.ts';
import { setBoundedLru } from './bounded.ts';

const DEFAULT_BUDGET_EXHAUSTED_CACHE_MS = 5_000;
const DEFAULT_BUDGET_EXHAUSTED_BACKOFF_BASE_MS = 500;
const DEFAULT_BUDGET_EXHAUSTED_BACKOFF_MAX_MS = 5_000;

const MAX_BUDGET_BLOCKED_NOTIFIED_ENTRIES = 1024;

export function createTurnBudget(runtime: TurnRuntime) {
  function releaseTurnBudgetReservation(turnId: string): void {
    const actorId = runtime.pendingBudgetTurns.get(turnId);
    if (!actorId) return;
    runtime.pendingBudgetTurns.delete(turnId);
    if (runtime.rpcFn) {
      runtime.leases.trackLeaseOp(runtime.rpcFn({ op: 'workspace_budget.release', actorId, turnId })
        .then(() => {}, err => {
          // An unclaimed handoff also expires if the connection is lost.
          runtime.log({ event: 'gateway.node_turn_dispatcher.budget_release_error', ts: runtime.now(),
            actorId, turnId, error: err instanceof Error ? err.message : String(err) });
        }));
    } else if (runtime.store?.db) {
      releaseWorkspaceBudgetReservation(runtime.store.db, workspaceTurnReservationId(actorId, turnId));
    }
    invalidateBudgetExhaustedState();
  }

  function invalidateBudgetExhaustedState(): void {
    runtime.budgetExhaustedCache = null;
    runtime.budgetExhaustedIdleBackoff = null;
  }

  function onSettingsUpdated(): void {
    invalidateBudgetExhaustedState();
    runtime.polling.wake();
  }

  function resolveBilledWorkspaceBudgetBlock(
    settings: Record<string, unknown>,
    now: number,
  ): WorkspaceBudgetBlockDetail | null {
    const db = runtime.store?.db;
    if (!db) return null;
    const limits = budgetLimits(settings);
    if (!limits.dailyBudgetCents && !limits.monthlyBudgetCents) {
      invalidateBudgetExhaustedState();
      return null;
    }
    const dbVersion = readDbVersionSnapshot(db);
    const currentInFlight = getWorkspaceBudgetInFlightCents(db, now);
    const cached = runtime.budgetExhaustedCache;
    if (
      cached &&
      cached.dailyBudgetCents === limits.dailyBudgetCents &&
      cached.monthlyBudgetCents === limits.monthlyBudgetCents &&
      now >= cached.checkedAt &&
      now < cached.expiresAt &&
      now < cached.detail.resetAt &&
      currentInFlight >= cached.inFlightCents &&
      dbVersion !== null &&
      cached.dbVersion !== null &&
      dbVersion.dataVersion === cached.dbVersion.dataVersion &&
      dbVersion.schemaVersion === cached.dbVersion.schemaVersion &&
      dbVersion.totalChanges === cached.dbVersion.totalChanges
    ) {
      return cached.detail;
    }
    const detail = workspaceBudgetBlockDetail(db, settings, 'billed', now);
    if (!detail) {
      invalidateBudgetExhaustedState();
      return null;
    }
    runtime.budgetExhaustedCache = {
      detail,
      dailyBudgetCents: limits.dailyBudgetCents,
      monthlyBudgetCents: limits.monthlyBudgetCents,
      inFlightCents: detail.inFlightCents,
      checkedAt: now,
      expiresAt: Math.min(now + DEFAULT_BUDGET_EXHAUSTED_CACHE_MS, detail.resetAt),
      dbVersion,
    };
    return detail;
  }

  function shouldSkipTimerTickDueToBudgetExhaustion(): boolean {
    const backoff = runtime.budgetExhaustedIdleBackoff;
    if (!backoff) return false;
    if (
      runtime.customListRunnable ||
      !runtime.store?.db ||
      runtime.dispatchedByActor.size > 0 ||
      runtime.pendingDrains.size > 0 ||
      runtime.pendingTurnReleases.size > 0
    ) {
      runtime.budgetExhaustedIdleBackoff = null;
      return false;
    }
    const now = runtime.now();
    if (now >= backoff.resetAt) {
      invalidateBudgetExhaustedState();
      return false;
    }
    if (now >= backoff.until) {
      return false;
    }
    const settings = runtime.getSettings() ?? null;
    const limits = budgetLimits(settings ?? {});
    if (
      limits.dailyBudgetCents !== backoff.dailyBudgetCents ||
      limits.monthlyBudgetCents !== backoff.monthlyBudgetCents
    ) {
      invalidateBudgetExhaustedState();
      return false;
    }
    if (getWorkspaceBudgetInFlightCents(runtime.store.db, now) < backoff.inFlightCents) {
      invalidateBudgetExhaustedState();
      return false;
    }
    const dbVersion = readDbVersionSnapshot(runtime.store.db);
    if (
      !dbVersion ||
      dbVersion.dataVersion !== backoff.dbVersion.dataVersion ||
      dbVersion.schemaVersion !== backoff.dbVersion.schemaVersion ||
      dbVersion.totalChanges !== backoff.dbVersion.totalChanges
    ) {
      invalidateBudgetExhaustedState();
      return false;
    }
    const connectedNodesKey = runtime.nodeBridge.connectedNodeIds().slice().sort().join('\0');
    if (connectedNodesKey !== backoff.connectedNodesKey) {
      runtime.budgetExhaustedIdleBackoff = null;
      return false;
    }
    const policy = runtime.resolvePolicy();
    if (policy.mode !== backoff.policyMode || runtime.resolveCurrentPolicyDoc() !== backoff.policyDoc) {
      runtime.budgetExhaustedIdleBackoff = null;
      return false;
    }
    return true;
  }

  function updateBudgetExhaustedIdleBackoff(input: {
    readonly allBudgetBlocked: boolean;
    readonly detail: WorkspaceBudgetBlockDetail | null;
    readonly settings: Record<string, unknown>;
    readonly connectedIds: readonly string[];
    readonly policyMode: string;
    readonly policyDoc: LeafRuntimePolicy | null;
    readonly now: number;
  }): void {
    if (
      !input.allBudgetBlocked ||
      !input.detail ||
      runtime.customListRunnable ||
      !runtime.store?.db ||
      runtime.dispatchedByActor.size > 0 ||
      runtime.pendingDrains.size > 0 ||
      runtime.pendingTurnReleases.size > 0
    ) {
      runtime.budgetExhaustedIdleBackoff = null;
      return;
    }
    const dbVersion = readDbVersionSnapshot(runtime.store.db);
    if (!dbVersion) {
      runtime.budgetExhaustedIdleBackoff = null;
      return;
    }
    const limits = budgetLimits(input.settings);
    const prev = runtime.budgetExhaustedIdleBackoff;
    const sameStreak =
      prev !== null &&
      prev.dailyBudgetCents === limits.dailyBudgetCents &&
      prev.monthlyBudgetCents === limits.monthlyBudgetCents &&
      prev.dbVersion.dataVersion === dbVersion.dataVersion &&
      prev.dbVersion.schemaVersion === dbVersion.schemaVersion &&
      prev.dbVersion.totalChanges === dbVersion.totalChanges;
    const nextStreak = sameStreak ? Math.min(prev.streak + 1, 6) : 1;
    const backoffMs = Math.min(
      DEFAULT_BUDGET_EXHAUSTED_BACKOFF_MAX_MS,
      DEFAULT_BUDGET_EXHAUSTED_BACKOFF_BASE_MS * (2 ** (nextStreak - 1)),
    );
    runtime.budgetExhaustedIdleBackoff = {
      dailyBudgetCents: limits.dailyBudgetCents,
      monthlyBudgetCents: limits.monthlyBudgetCents,
      inFlightCents: input.detail.inFlightCents,
      dbVersion,
      connectedNodesKey: input.connectedIds.slice().sort().join('\0'),
      policyMode: input.policyMode,
      policyDoc: input.policyDoc,
      resetAt: input.detail.resetAt,
      until: Math.min(input.now + backoffMs, input.detail.resetAt),
      streak: nextStreak,
    };
  }

  function clearBudgetBlockedNotice(actorId: string): void {
    if (runtime.budgetBlockedNotified.delete(actorId) && runtime.rpcFn) {
      void runtime.rpcFn({ op: 'actor.patch', actorId, patch: { statusLine: null } }).catch(() => {});
    }
  }

  function notifyBudgetBlocked(
    detail: WorkspaceBudgetBlockDetail,
    actorId: string,
    issueId: string | undefined,
    now: number,
  ): void {
    if (runtime.lastError !== detail.reason) {
      runtime.log({ event: 'gateway.node_turn_dispatcher.budget_blocked', ts: now, reason: detail.reason, actorId });
    }
    runtime.lastError = detail.reason;
    const windowKey = `${detail.period}:${detail.resetAt}`;
    if (runtime.budgetBlockedNotified.get(actorId) !== windowKey) {
      setBoundedLru(runtime.budgetBlockedNotified, actorId, windowKey, MAX_BUDGET_BLOCKED_NOTIFIED_ENTRIES);
      if (runtime.rpcFn) {
        const statusLine = `[budget_exceeded] ${detail.reason}`.slice(0, 200);
        void runtime.rpcFn({ op: 'actor.patch', actorId, patch: { statusLine } }).catch(() => {});
        const bj = new Date(detail.resetAt + 8 * 3_600_000);
        const pad = (n: number) => String(n).padStart(2, '0');
        const resetLabel = `北京时间 ${bj.getUTCFullYear()}-${pad(bj.getUTCMonth() + 1)}-${pad(bj.getUTCDate())} ${pad(bj.getUTCHours())}:${pad(bj.getUTCMinutes())}`;
        const issueSuffix = issueId ? `（工单 ${issueId}）` : '';
        const text = `【任务因工作区预算上限已暂停等待】${actorId}${issueSuffix} 已暂停跨机派发：${detail.reason}\n调整预算上限或等待新周期重置（预计 ${resetLabel}）后，任务将自动恢复继续执行。`;
        void runtime.rpcFn({
          op: 'inbox.post',
          message: {
            targetActorId: 'user',
            senderId: 'system',
            kind: 'alert',
            readUrgency: 'now',
            ...(issueId ? { refId: issueId } : {}),
            dedupKey: `workspace_budget_blocked:${actorId}:${windowKey}`,
            payload: {
              event: 'runner.workspace_budget_blocked',
              priority: 'high',
              severity: 'warning',
              text,
              actorId,
              ...(issueId ? { issueId } : {}),
              reason: detail.reason,
              period: detail.period,
              resetAt: detail.resetAt,
            },
          },
        }).catch(() => {});
      }
    }
  }

  return {
    onSettingsUpdated, notifyBudgetBlocked, releaseTurnBudgetReservation,
    shouldSkipTimerTickDueToBudgetExhaustion, invalidateBudgetExhaustedState, clearBudgetBlockedNotice,
    resolveBilledWorkspaceBudgetBlock, updateBudgetExhaustedIdleBackoff,
  };
}
