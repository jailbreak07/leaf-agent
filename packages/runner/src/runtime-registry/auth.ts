import {
  AUTH_PROBATION_WINDOW_MS,
  DEFAULT_AUTH_ALERT_DEDUP_MS,
  DEFAULT_AUTH_PROBATION_COOLDOWN_MS,
  DEFAULT_AUTH_QUARANTINE_MS,
  MAX_AUTH_QUARANTINE_MS,
  type RecordAuthExpiredResult,
  type RecordAuthProbationResult,
} from '../runtime-registry-policies.ts';
import { createRuntimeFaultId } from '../runtime-registry-store.ts';
import { probeSeedCredentialObservation, buildCombinedSeedHash } from './credentials.ts';
import type { RuntimePool } from './pool.ts';
import type { RuntimeRouting, FailoverProbeContext } from './routing.ts';

export type AuthExpiredOptions = {
  reason?: string;
  errorCode?: string;
  quarantineMs?: number;
  alertDedupMs?: number;
  nowMs?: number;
  modelFamily?: string;
  probeContext?: FailoverProbeContext;
};

export function recordAuthExpired(
  routing: RuntimeRouting,
  runtimeId: string,
  opts: AuthExpiredOptions,
): RecordAuthExpiredResult {
  const { pool } = routing;
  const nowMs = opts.nowMs ?? pool.now();
  const profile = pool.profileById.get(runtimeId);
  const st = pool.states.get(runtimeId);
  const rawQMs = opts.quarantineMs ?? DEFAULT_AUTH_QUARANTINE_MS;
  const quarantineMs = Number.isFinite(rawQMs) && rawQMs > 0
    ? Math.max(1_000, Math.min(MAX_AUTH_QUARANTINE_MS, Math.round(rawQMs)))
    : DEFAULT_AUTH_QUARANTINE_MS;
  if (!profile || !st) {
    return {
      quarantineMs,
      quarantinedUntil: nowMs + quarantineMs,
      alreadyQuarantined: false,
      alertEmitted: false,
      remainingHealthy: 0,
      hasHealthyCoDuty: false,
      emergencyStandbyEligible: false,
      retryAfterMs: quarantineMs,
    };
  }

  const alreadyQuarantined = st.authQuarantinedUntil !== null && st.authQuarantinedUntil > nowMs;
  const errorCode = opts.errorCode?.trim() || 'AUTH_REQUIRED';
  const reason = opts.reason?.trim() || 'authentication required';
  const alertDedupMs =
    typeof opts.alertDedupMs === 'number' && Number.isFinite(opts.alertDedupMs) && opts.alertDedupMs >= 0
      ? opts.alertDedupMs
      : DEFAULT_AUTH_ALERT_DEDUP_MS;

  const authId = createRuntimeFaultId();
  pool.healthGeneration += 1;
  st.authQuarantineGen = pool.healthGeneration;
  st.authQuarantinedAt = nowMs;
  st.authQuarantinedUntil = Math.max(st.authQuarantinedUntil ?? 0, nowMs + quarantineMs);
  st.authQuarantineReason = reason;
  st.authQuarantineErrorCode = errorCode;
  st.authId = authId;
  st.authRev = null;
  pool.clearAuthProbationFields(st, runtimeId);
  pool.lastAllAuthReprobeAtByAgent.delete(profile.agentType);
  const credObs = probeSeedCredentialObservation(profile, pool.env);
  const prevCredObs = pool.lastCredentialObservations.get(runtimeId);
  pool.lastCredentialObservations.set(runtimeId, credObs);
  pool.authQuarantineSeedObservations.set(runtimeId, credObs);
  st.authQuarantineSeedMtimeMs =
    credObs.kind === 'present'
      ? credObs.maxMtimeMs
      : credObs.kind === 'absent'
        ? 0
        : null;
  st.authQuarantineSeedHash = buildCombinedSeedHash(credObs);
  if (credObs.kind === 'unreadable' && prevCredObs?.kind !== 'unreadable') {
    pool.emitAlert({
      level: 'warn',
      code: 'runtime_credential_unreadable',
      runtimeId,
      ts: nowMs,
      message: `Seed credential probe for runtime "${runtimeId}" is unreadable (${credObs.errorCodes.join(', ') || 'FS_ERROR'}); keeping auth_required quarantine intact`,
    });
  }

  const withinAlertDedup = st.lastAuthAlertAt !== null && nowMs - st.lastAuthAlertAt < alertDedupMs;
  const alertEmitted = !alreadyQuarantined && !withinAlertDedup;
  if (alertEmitted) {
    st.lastAuthAlertAt = nowMs;
  }

  pool.persistence.enqueuePersistOps([
    {
      kind: 'record_auth_expired',
      runtimeId,
      authQuarantinedAt: st.authQuarantinedAt,
      authQuarantinedUntil: st.authQuarantinedUntil,
      authQuarantineReason: st.authQuarantineReason,
      authQuarantineErrorCode: st.authQuarantineErrorCode,
      authQuarantineSeedMtimeMs: st.authQuarantineSeedMtimeMs,
      authQuarantineSeedHash: st.authQuarantineSeedHash ?? null,
      lastAuthAlertAt: st.lastAuthAlertAt,
      authId,
    },
  ]);

  const { remainingHealthy, hasHealthyCoDuty, emergencyStandbyEligible, retryAfterMs, unavailableReason } =
    routing.probeFailoverAvailability(
      profile.agentType,
      runtimeId,
      nowMs,
      quarantineMs,
      '__probe_auth_failover__',
      opts.modelFamily,
      opts.probeContext ?? {},
    );

  const isPoolAuthExhausted =
    remainingHealthy === 0 &&
    unavailableReason !== 'all_cooldown' &&
    unavailableReason !== 'all_at_capacity' &&
    unavailableReason !== 'all_model_unavailable';
  const poolExhaustedAlertEmitted =
    isPoolAuthExhausted && !pool.authPoolExhaustedAlertedByAgent.has(profile.agentType);
  if (poolExhaustedAlertEmitted) {
    pool.authPoolExhaustedAlertedByAgent.add(profile.agentType);
  }

  pool.emitStateChange('auth_required', runtimeId, profile.agentType, nowMs);

  if (alertEmitted) {
    pool.emitAlert({
      level: 'warn',
      code: 'runtime_auth_required',
      runtimeId,
      ts: nowMs,
      message: `Runtime "${runtimeId}" quarantined (${errorCode}): ${reason}. Re-authenticate this slot (e.g. run '${profile.agentType}' to log in) to restore it. Remaining active runtimes: ${remainingHealthy}`,
    });
  }
  if (poolExhaustedAlertEmitted) {
    pool.emitAlert({
      level: 'error',
      code: 'runtime_auth_pool_exhausted',
      runtimeId,
      ts: nowMs,
      message: `All runtime slots for "${profile.agentType}" are auth_required (last failed slot "${runtimeId}", ${errorCode}): ${reason}. Remaining active runtimes: 0`,
    });
  }

  return {
    quarantineMs,
    quarantinedUntil: st.authQuarantinedUntil,
    alreadyQuarantined,
    alertEmitted,
    poolExhaustedAlertEmitted,
    remainingHealthy,
    hasHealthyCoDuty,
    emergencyStandbyEligible,
    retryAfterMs,
    ...(unavailableReason ? { unavailableReason } : {}),
  };
}

export type AuthProbationOptions = {
  reason?: string;
  errorCode?: string;
  probationMs?: number;
  nowMs?: number;
  actorId?: string;
  modelFamily?: string;
  probeContext?: FailoverProbeContext;
};

export function recordAuthProbation(
  routing: RuntimeRouting,
  runtimeId: string,
  opts: AuthProbationOptions,
): RecordAuthProbationResult {
  const { pool } = routing;
  const nowMs = opts.nowMs ?? pool.now();
  pool.persistence.syncCommittedStateFromDisk(nowMs);
  const profile = pool.profileById.get(runtimeId);
  const st = pool.states.get(runtimeId);
  const rawProbMs = opts.probationMs ?? DEFAULT_AUTH_PROBATION_COOLDOWN_MS;
  const probationMs =
    Number.isFinite(rawProbMs) && rawProbMs > 0
      ? Math.max(1_000, Math.min(5 * 60_000, Math.round(rawProbMs)))
      : DEFAULT_AUTH_PROBATION_COOLDOWN_MS;

  if (!profile || !st) {
    return {
      promotedToAuthRequired: false,
      probationMs,
      cooldownUntil: nowMs + probationMs,
      strikes: 1,
      remainingHealthy: 0,
      hasHealthyCoDuty: false,
      emergencyStandbyEligible: false,
      retryAfterMs: probationMs,
    };
  }

  const prev = pool.authProbations.get(runtimeId);
  const freshPrev = prev && nowMs - prev.lastAtMs <= AUTH_PROBATION_WINDOW_MS ? prev : undefined;
  const isConfirmedRepeat = Boolean(freshPrev && nowMs >= freshPrev.probationUntilMs);
  if (isConfirmedRepeat && freshPrev) {
    const prevProbId = st.committedAuthProbationId ?? null;
    const prevProbRev = st.committedAuthProbationRev ?? null;
    const prevProbAt = st.committedAuthProbationAt ?? null;
    pool.clearAuthProbationFields(st, runtimeId);
    pool.persistence.enqueuePersistOps([
      {
        kind: 'clear_auth_probation',
        runtimeId,
        clearedAtMs: nowMs,
        expectedProbationId: prevProbId,
        expectedProbationRev: prevProbRev,
        expectedProbationAt: prevProbAt,
        force: true,
      },
    ]);
    return {
      promotedToAuthRequired: true,
      probationMs,
      cooldownUntil: nowMs + probationMs,
      strikes: freshPrev.strikes + 1,
      remainingHealthy: 0,
      hasHealthyCoDuty: false,
      emergencyStandbyEligible: false,
      retryAfterMs: probationMs,
    };
  }

  // Keep an already-active probation deadline fixed (non-sliding) so concurrent or repeated
  // failures within the probation window never push `probationUntilMs` forward indefinitely and
  // block promotion to `auth_required`. Persist `authProbationUntil`/`authProbationReason` via
  // `pendingOps` so `reconcileCommittedRuntimeStates` never wipes probation cooldown and peers +
  // Gateway observe the `probation` state.
  const probationUntil =
    freshPrev && freshPrev.probationUntilMs > nowMs
      ? freshPrev.probationUntilMs
      : nowMs + probationMs;
  const cooldownUntil = Math.max(st.cooldownUntil ?? 0, probationUntil);
  const probationReason = opts.reason?.trim() || st.authProbationReason || 'auth_probation';
  const probationId = createRuntimeFaultId();
  pool.healthGeneration += 1;
  st.authProbationGen = pool.healthGeneration;
  st.authProbationAt = nowMs;
  st.authProbationUntil = probationUntil;
  st.authProbationReason = probationReason;
  st.authProbationId = probationId;
  st.authProbationRev = null;
  const actorIds = freshPrev ? new Set(freshPrev.actorIds) : new Set<string>();
  if (opts.actorId) actorIds.add(opts.actorId);
  const strikes = freshPrev ? freshPrev.strikes + 1 : 1;
  st.authProbationStrikes = strikes;
  pool.authProbations.set(runtimeId, {
    strikes,
    firstAtMs: freshPrev?.firstAtMs ?? nowMs,
    lastAtMs: nowMs,
    probationUntilMs: probationUntil,
    actorIds,
  });
  pool.persistence.enqueuePersistOps([
    {
      kind: 'record_auth_probation',
      runtimeId,
      authProbationAt: nowMs,
      authProbationUntil: probationUntil,
      authProbationReason: probationReason,
      authProbationStrikes: strikes,
      authProbationId: probationId,
    },
  ]);

  const { remainingHealthy, hasHealthyCoDuty, emergencyStandbyEligible, retryAfterMs, unavailableReason } =
    routing.probeFailoverAvailability(
      profile.agentType,
      runtimeId,
      nowMs,
      probationMs,
      '__probe_auth_probation__',
      opts.modelFamily,
      opts.probeContext ?? {},
    );

  return {
    promotedToAuthRequired: false,
    probationMs,
    cooldownUntil,
    strikes,
    remainingHealthy,
    hasHealthyCoDuty,
    emergencyStandbyEligible,
    retryAfterMs,
    ...(unavailableReason ? { unavailableReason } : {}),
  };
}

export function clearAuthQuarantine(pool: RuntimePool, runtimeId: string, nowMs: number): boolean {
  const st = pool.states.get(runtimeId);
  if (!st) return false;
  const wasQuarantined = st.authQuarantinedUntil !== null || st.authQuarantinedAt !== null;
  if (!wasQuarantined) return false;
  const prevAuthId = st.committedAuthId ?? null;
  const prevAuthRev = st.committedAuthRev ?? null;
  const prevAuthAt = st.committedAuthAt ?? null;
  pool.clearAuthQuarantineFields(st, runtimeId, true);
  pool.clearAuthProbationFields(st, runtimeId);
  const clearedAgentType = pool.profileById.get(runtimeId)?.agentType;
  if (clearedAgentType) {
    pool.authPoolExhaustedAlertedByAgent.delete(clearedAgentType);
    pool.lastAllAuthReprobeAtByAgent.delete(clearedAgentType);
  }
  pool.persistence.enqueuePersistOps([
    {
      kind: 'clear_auth_quarantine',
      runtimeId,
      clearedAtMs: nowMs,
      expectedAuthId: prevAuthId,
      expectedAuthRev: prevAuthRev,
      expectedAuthAt: prevAuthAt,
      force: true,
    },
  ]);
  pool.emitStateChange('auth_quarantine_cleared', runtimeId, pool.profileById.get(runtimeId)?.agentType, nowMs);
  return true;
}
