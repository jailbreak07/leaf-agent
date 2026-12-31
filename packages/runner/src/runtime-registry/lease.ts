import type { RuntimeReservation } from '../runtime-capacity.ts';
import {
  normalizeModelFamily,
  normalizeModelIdentifier,
  type RuntimeAcquireResult,
  type RuntimeLeaseOutcome,
  type RuntimeLeaseSettlement,
  type RuntimeSelectionContext,
} from '../runtime-registry-policies.ts';
import type { RuntimePool } from './pool.ts';
import type { RuntimeRegistry } from './registry.ts';
import { applySuccessTransition } from './success.ts';

type FailureRecorder = Pick<
  RuntimeRegistry,
  'recordRateLimit429' | 'recordAuthExpired' | 'recordModelUnavailable' | 'recordAccountFatal403'
>;

export function finishAcquire(
  pool: RuntimePool,
  registry: FailureRecorder,
  ctx: RuntimeSelectionContext,
  reservation: RuntimeReservation,
): RuntimeAcquireResult {
  const leaseModelFamily = ctx.modelFamily;
  const { outcome, release } = reservation;
  if (outcome.alert) pool.emitAlert(outcome.alert);
  if (!outcome.ok) {
    return {
      ok: false,
      reason: outcome.reason,
      ...(outcome.retryAfterMs !== undefined ? { retryAfterMs: outcome.retryAfterMs } : {}),
      ...(outcome.minCooldownRemainingMs !== undefined ? { minCooldownRemainingMs: outcome.minCooldownRemainingMs } : {}),
    };
  }

  const st = pool.states.get(outcome.runtime.id)!;
  const healthGeneration = pool.healthGeneration;
  // Fence cross-process clears strictly against the COMMITTED disk fault observed at acquisition,
  // never against an uncommitted local fault ID that might be replayed later.
  const observedGlobalFailureId = st.committedGlobalFailureId ?? null;
  const observedGlobalFailureRev = st.committedGlobalFailureRev ?? null;
  const observedGlobalLast429At = st.committedGlobalLast429At ?? null;
  const observedAuthId = st.committedAuthId ?? null;
  const observedAuthRev = st.committedAuthRev ?? null;
  const observedAuthAt = st.committedAuthAt ?? null;
  const observedAuthProbationId = st.committedAuthProbationId ?? null;
  const observedAuthProbationRev = st.committedAuthProbationRev ?? null;
  const observedAuthProbationAt = st.committedAuthProbationAt ?? null;
  const observedFamSt = leaseModelFamily ? st.cooldownByFamily?.[leaseModelFamily] : undefined;
  const observedFamilyFailureId = observedFamSt?.committedFailureId ?? null;
  const observedFamilyFailureRev = observedFamSt?.committedFailureRev ?? null;
  const observedFamilyLast429AtMs = observedFamSt?.committedLast429AtMs ?? null;
  const leaseModel = normalizeModelIdentifier(ctx.model);
  const observedModelUnavailableSt = leaseModelFamily
    ? st.modelUnavailableByFamily?.[leaseModel ?? leaseModelFamily]
    : undefined;
  const observedModelUnavailableFailureId = observedModelUnavailableSt?.committedFailureId ?? null;
  const observedModelUnavailableFailureRev = observedModelUnavailableSt?.committedFailureRev ?? null;
  const observedModelUnavailableAt = observedModelUnavailableSt?.committedUnavailableAtMs ?? null;
  st.inFlight += 1;
  if (ctx.actorKind === 'root') st.rootInFlightCount = (st.rootInFlightCount ?? 0) + 1;
  const acquireMarker = pool.nextAcquireMarker(ctx.nowMs);
  st.lastUsedAt = acquireMarker;
  pool.emitStateChange('acquired', outcome.runtime.id, outcome.runtime.agentType, ctx.nowMs);

  let settledResult: RuntimeLeaseSettlement | null = null;
  let settling = false;
  const settle = (leaseOutcome: RuntimeLeaseOutcome): RuntimeLeaseSettlement => {
    if (settledResult !== null) {
      return { ...settledResult, alreadySettled: true };
    }
    if (settling) {
      return {
        kind: 'neutral',
        runtimeId: outcome.runtime.id,
        alreadySettled: true,
        healthGeneration: pool.healthGeneration,
      };
    }
    settling = true;
    const runtimeId = outcome.runtime.id;
    const nowMs = leaseOutcome.nowMs ?? pool.now();
    const isOutermostDefer = pool.deferredNotificationQueue === null;
    const localQueue: Array<() => void> = [];
    if (isOutermostDefer) pool.deferredNotificationQueue = localQueue;
    let result: RuntimeLeaseSettlement;
    try {
      switch (leaseOutcome.kind) {
        case 'success': {
          const effectiveFamily =
            leaseOutcome.modelFamily !== undefined
              ? normalizeModelFamily(leaseOutcome.modelFamily)
              : leaseModelFamily;
          const matchesObservedFam = effectiveFamily !== undefined && effectiveFamily === leaseModelFamily;
          const { cleared429, clearedAuth, clearedModelUnavailable } = applySuccessTransition(
            pool,
            runtimeId,
            nowMs,
            healthGeneration,
            ctx.nowMs,
            effectiveFamily,
            leaseModel,
            {
              globalFailureId: observedGlobalFailureId,
              globalFailureRev: observedGlobalFailureRev,
              globalLast429At: observedGlobalLast429At,
              authId: observedAuthId,
              authRev: observedAuthRev,
              authAt: observedAuthAt,
              authProbationId: observedAuthProbationId,
              authProbationRev: observedAuthProbationRev,
              authProbationAt: observedAuthProbationAt,
              ...(matchesObservedFam
                ? {
                    familyFailureId: observedFamilyFailureId,
                    familyFailureRev: observedFamilyFailureRev,
                    familyLast429AtMs: observedFamilyLast429AtMs,
                  }
                : {}),
              ...(matchesObservedFam
                ? {
                    modelUnavailableFailureId: observedModelUnavailableFailureId,
                    modelUnavailableFailureRev: observedModelUnavailableFailureRev,
                    modelUnavailableAt: observedModelUnavailableAt,
                  }
                : {}),
            },
          );
          result = {
            kind: 'success',
            runtimeId,
            alreadySettled: false,
            clearedCooldown: cleared429,
            clearedAuthQuarantine: clearedAuth,
            clearedModelUnavailable,
            healthGeneration: pool.healthGeneration,
          };
          break;
        }
        case 'rate_limit_429': {
          const effectiveFamily =
            leaseOutcome.modelFamily !== undefined
              ? normalizeModelFamily(leaseOutcome.modelFamily)
              : leaseModelFamily;
          const rl = registry.recordRateLimit429(runtimeId, {
            retryAfterMs: leaseOutcome.retryAfterMs,
            reason: leaseOutcome.reason,
            nowMs,
            acquiredAtMs: ctx.nowMs,
            ...(effectiveFamily ? { modelFamily: effectiveFamily } : {}),
            probeContext: {
              releasingLease: true,
              actorId: ctx.actorId,
              ...(ctx.actorKind !== undefined ? { actorKind: ctx.actorKind } : {}),
              ...(ctx.actorRole !== undefined ? { actorRole: ctx.actorRole } : {}),
              ...(ctx.hostMaxConcurrency !== undefined ? { hostMaxConcurrency: ctx.hostMaxConcurrency } : {}),
              ...(ctx.activeBackgroundTasks !== undefined ? { activeBackgroundTasks: ctx.activeBackgroundTasks } : {}),
              ...(ctx.workerLifecycleState !== undefined ? { workerLifecycleState: ctx.workerLifecycleState } : {}),
            },
          });
          result = {
            kind: 'rate_limit_429',
            runtimeId,
            alreadySettled: false,
            healthGeneration: pool.healthGeneration,
            ...rl,
          };
          break;
        }
        case 'auth_required': {
          const authRes = registry.recordAuthExpired(runtimeId, {
            reason: leaseOutcome.reason,
            errorCode: leaseOutcome.errorCode,
            quarantineMs: leaseOutcome.quarantineMs,
            alertDedupMs: leaseOutcome.alertDedupMs,
            nowMs,
            ...(leaseModelFamily ? { modelFamily: leaseModelFamily } : {}),
            probeContext: {
              releasingLease: true,
              actorId: ctx.actorId,
              ...(ctx.actorKind !== undefined ? { actorKind: ctx.actorKind } : {}),
              ...(ctx.actorRole !== undefined ? { actorRole: ctx.actorRole } : {}),
              ...(ctx.hostMaxConcurrency !== undefined ? { hostMaxConcurrency: ctx.hostMaxConcurrency } : {}),
              ...(ctx.activeBackgroundTasks !== undefined ? { activeBackgroundTasks: ctx.activeBackgroundTasks } : {}),
              ...(ctx.workerLifecycleState !== undefined ? { workerLifecycleState: ctx.workerLifecycleState } : {}),
            },
          });
          result = {
            kind: 'auth_required',
            runtimeId,
            alreadySettled: false,
            healthGeneration: pool.healthGeneration,
            ...authRes,
          };
          break;
        }
        case 'model_unavailable': {
          const effectiveFamily =
            leaseOutcome.modelFamily !== undefined
              ? normalizeModelFamily(leaseOutcome.modelFamily)
              : leaseModelFamily;
          const modelRes = registry.recordModelUnavailable(runtimeId, {
            reason: leaseOutcome.reason,
            model: leaseOutcome.model,
            errorCode: leaseOutcome.errorCode,
            nowMs,
            ...(effectiveFamily ? { modelFamily: effectiveFamily } : {}),
            probeContext: {
              releasingLease: true,
              actorId: ctx.actorId,
              ...(ctx.actorKind !== undefined ? { actorKind: ctx.actorKind } : {}),
              ...(ctx.actorRole !== undefined ? { actorRole: ctx.actorRole } : {}),
              ...(ctx.hostMaxConcurrency !== undefined ? { hostMaxConcurrency: ctx.hostMaxConcurrency } : {}),
              ...(ctx.activeBackgroundTasks !== undefined ? { activeBackgroundTasks: ctx.activeBackgroundTasks } : {}),
              ...(ctx.workerLifecycleState !== undefined ? { workerLifecycleState: ctx.workerLifecycleState } : {}),
            },
          });
          result = {
            kind: 'model_unavailable',
            runtimeId,
            alreadySettled: false,
            healthGeneration: pool.healthGeneration,
            ...modelRes,
          };
          break;
        }
        case 'account_fatal_403': {
          const fatalRes = registry.recordAccountFatal403(runtimeId, {
            reason: leaseOutcome.reason,
            errorCode: leaseOutcome.errorCode,
            nowMs,
          });
          result = {
            kind: 'account_fatal_403',
            runtimeId,
            alreadySettled: false,
            healthGeneration: pool.healthGeneration,
            ...fatalRes,
          };
          break;
        }
        case 'neutral':
        default: {
          result = {
            kind: 'neutral',
            runtimeId,
            alreadySettled: false,
            healthGeneration: pool.healthGeneration,
          };
          break;
        }
      }
      // Complete state transition & capacity decrement BEFORE publishing any synchronous listener
      // notifications so reentrant listener calls to lease.release()/settle() observe settledResult.
      settledResult = result;
      st.inFlight = Math.max(0, st.inFlight - 1);
      if (ctx.actorKind === 'root') st.rootInFlightCount = Math.max(0, (st.rootInFlightCount ?? 0) - 1);
      try { release?.(); } catch (err) { pool.emitCapacityError(err, nowMs); }
      pool.emitStateChange('released', runtimeId, outcome.runtime.agentType, nowMs);
    } finally {
      settling = false;
      if (isOutermostDefer) {
        pool.deferredNotificationQueue = null;
        for (const fn of localQueue) fn();
      }
    }
    return result;
  };

  const lease = {
    runtime: outcome.runtime,
    reason: outcome.reason,
    switchedRuntime: outcome.switchedRuntime,
    suggestCompactHint: Boolean(outcome.suggestCompactHint),
    emergencyStandby: Boolean(outcome.emergencyStandby),
    acquiredAt: ctx.nowMs,
    ...(leaseModelFamily ? { modelFamily: leaseModelFamily } : {}),
    ...(leaseModel ? { model: leaseModel } : {}),
    healthGeneration,
    get settled(): boolean {
      return settledResult !== null;
    },
    settle,
    release: () => {
      settle({ kind: 'neutral' });
    },
  };
  return { ok: true, lease };
}
