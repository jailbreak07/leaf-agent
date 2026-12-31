import fs from 'node:fs';
import path from 'node:path';
import { errorMessage } from '../runner-primitives.ts';
import {
  CO_DUTY_FAILOVER_RETRY_AFTER_MS,
  COOLDOWN_LADDER_MS,
  MAX_RUNTIME_VENDOR_RETRY_AFTER_MS,
  MODEL_UNAVAILABLE_TTL_MS,
  MIN_RUNTIME_VENDOR_RETRY_AFTER_MS,
  normalizeModelFamily,
  normalizeModelIdentifier,
  type RecordModelUnavailableResult,
  type RecordAccountFatal403Result,
  type RecordRateLimit429Result,
} from '../runtime-registry-policies.ts';
import {
  HALT_SENTINEL_PREFIX,
  createRuntimeFaultId,
  sanitizeFileSegment,
  writeFileAtomic,
} from '../runtime-registry-store.ts';
import type { RuntimeRouting, FailoverProbeContext } from './routing.ts';

export type ModelUnavailableOptions = {
  reason?: string;
  model?: string;
  errorCode?: string;
  modelFamily?: string;
  nowMs?: number;
  probeContext?: FailoverProbeContext;
};

export function recordModelUnavailable(
  routing: RuntimeRouting,
  runtimeId: string,
  opts: ModelUnavailableOptions,
): RecordModelUnavailableResult {
  const { pool } = routing;
  const nowMs = opts.nowMs ?? pool.now();
  if (pool.dataDir) pool.persistence.syncCommittedStateFromDisk(nowMs);
  const normFam = normalizeModelFamily(opts.modelFamily);
  const profile = pool.profileById.get(runtimeId);
  const st = pool.states.get(runtimeId);
  const fallbackRetryAfterMs = CO_DUTY_FAILOVER_RETRY_AFTER_MS;
  if (!profile || !st || !normFam) {
    return {
      ...(normFam ? { modelFamily: normFam } : {}),
      unavailableAtMs: nowMs,
      alreadyUnavailable: false,
      remainingHealthy: 0,
      hasHealthyCoDuty: false,
      emergencyStandbyEligible: false,
      retryAfterMs: fallbackRetryAfterMs,
    };
  }

  const modelKey = normalizeModelIdentifier(opts.model) ?? normFam;
  const existing = st.modelUnavailableByFamily?.[modelKey];
  if (existing && existing.unavailableAtMs + MODEL_UNAVAILABLE_TTL_MS <= nowMs) {
    delete st.modelUnavailableByFamily![modelKey];
    if (Object.keys(st.modelUnavailableByFamily!).length === 0) delete st.modelUnavailableByFamily;
  }
  const activeExisting = st.modelUnavailableByFamily?.[modelKey];
  const alreadyUnavailable = Boolean(activeExisting);
  if (!activeExisting) {
    const failureId = createRuntimeFaultId();
    pool.healthGeneration += 1;
    if (!st.modelUnavailableByFamily) st.modelUnavailableByFamily = {};
    st.modelUnavailableByFamily[modelKey] = {
      unavailableAtMs: nowMs,
      model: opts.model?.trim() || null,
      errorCode: opts.errorCode?.trim() || null,
      reason: opts.reason?.trim() || null,
      lastUnavailableGen: pool.healthGeneration,
      failureId,
      failureRev: null,
    };
    pool.persistence.enqueuePersistOps([
      {
        kind: 'record_model_unavailable',
        runtimeId,
        family: modelKey,
        unavailableAtMs: nowMs,
        failureId,
        ...(opts.model?.trim() ? { model: opts.model.trim() } : {}),
        ...(opts.errorCode?.trim() ? { errorCode: opts.errorCode.trim() } : {}),
        ...(opts.reason?.trim() ? { reason: opts.reason.trim() } : {}),
        lastUsedAt: st.lastUsedAt,
      },
    ]);
    pool.emitStateChange('model_unavailable', runtimeId, profile.agentType, nowMs, normFam);
  }

  const unavailableAtMs = st.modelUnavailableByFamily?.[modelKey]?.unavailableAtMs ?? nowMs;
  const { remainingHealthy, hasHealthyCoDuty, emergencyStandbyEligible, retryAfterMs, unavailableReason } =
    routing.probeFailoverAvailability(
      profile.agentType,
      runtimeId,
      nowMs,
      fallbackRetryAfterMs,
      '__probe_model_unavailable__',
      normFam,
      opts.probeContext ?? {},
      opts.model,
    );
  return {
    modelFamily: normFam,
    unavailableAtMs,
    alreadyUnavailable,
    remainingHealthy,
    hasHealthyCoDuty,
    emergencyStandbyEligible,
    retryAfterMs,
    ...(unavailableReason ? { unavailableReason } : {}),
  };
}

export type RateLimit429Options = {
  retryAfterMs?: number | null;
  reason?: string;
  nowMs?: number;
  acquiredAtMs?: number;
  modelFamily?: string;
  probeContext?: FailoverProbeContext;
};

export function recordRateLimit429(
  routing: RuntimeRouting,
  runtimeId: string,
  opts: RateLimit429Options,
): RecordRateLimit429Result {
  const { pool } = routing;
  const nowMs = opts.nowMs ?? pool.now();
  if (pool.dataDir) {
    pool.persistence.syncCommittedStateFromDisk(nowMs);
  }
  const normFam = normalizeModelFamily(opts.modelFamily);
  const profile = pool.profileById.get(runtimeId);
  const st = pool.states.get(runtimeId);
  if (!profile || !st) {
    return {
      cooldownMs: COOLDOWN_LADDER_MS[0], cooldownUntil: nowMs + COOLDOWN_LADDER_MS[0], consecutive429s: 1,
      hasHealthyCoDuty: false, emergencyStandbyEligible: false, retryAfterMs: COOLDOWN_LADDER_MS[0],
      ...(normFam ? { modelFamily: normFam } : {}),
    };
  }

  const vendorMs = typeof opts.retryAfterMs === 'number' && Number.isFinite(opts.retryAfterMs) && opts.retryAfterMs > 0
    ? Math.max(MIN_RUNTIME_VENDOR_RETRY_AFTER_MS, Math.min(MAX_RUNTIME_VENDOR_RETRY_AFTER_MS, Math.round(opts.retryAfterMs)))
    : null;
  const acquiredAtMs =
    typeof opts.acquiredAtMs === 'number' && Number.isFinite(opts.acquiredAtMs)
      ? opts.acquiredAtMs
      : undefined;

  let cooldownMs: number;
  let cooldownUntil: number;
  let consecutive429s: number;

  if (normFam) {
    if (!st.cooldownByFamily) st.cooldownByFamily = {};
    const famSt = st.cooldownByFamily[normFam] ?? {
      cooldownUntil: null,
      consecutive429s: 0,
      last429AtMs: null,
      last429Gen: 0,
      failureId: null,
      failureRev: null,
    };
    const prevConsecutive = famSt.consecutive429s;
    const prevLast429At = famSt.last429AtMs;
    const prevCooldownUntil = famSt.cooldownUntil;
    const isSameBatch =
      acquiredAtMs !== undefined &&
      prevConsecutive > 0 &&
      prevLast429At !== null &&
      acquiredAtMs <= prevLast429At;

    if (isSameBatch) {
      consecutive429s = prevConsecutive;
      const ladderMs = COOLDOWN_LADDER_MS[Math.min(consecutive429s - 1, COOLDOWN_LADDER_MS.length - 1)]!;
      const candidateUntil = vendorMs !== null ? nowMs + vendorMs : 0;
      const nextUntil = Math.max(prevCooldownUntil ?? 0, candidateUntil);
      if (nextUntil > (prevCooldownUntil ?? 0)) {
        const failureId = createRuntimeFaultId();
        pool.healthGeneration += 1;
        const nextLast429At = Math.max(prevLast429At, nowMs);
        famSt.last429Gen = pool.healthGeneration;
        famSt.cooldownUntil = nextUntil;
        famSt.last429AtMs = nextLast429At;
        famSt.failureId = failureId;
        famSt.failureRev = null;
        st.cooldownByFamily[normFam] = famSt;
        cooldownUntil = nextUntil;
        cooldownMs = vendorMs ?? Math.max(1_000, cooldownUntil - nowMs);
        pool.persistence.enqueuePersistOps([
          {
            kind: 'record_family_429',
            runtimeId,
            family: normFam,
            cooldownUntil,
            consecutive429s,
            last429AtMs: nextLast429At,
            failureId,
            lastUsedAt: st.lastUsedAt,
          },
        ]);
      } else {
        st.cooldownByFamily[normFam] = famSt;
        cooldownUntil = prevCooldownUntil !== null && prevCooldownUntil > nowMs ? prevCooldownUntil : nowMs;
        cooldownMs =
          prevCooldownUntil !== null && prevCooldownUntil > nowMs
            ? Math.max(1_000, prevCooldownUntil - nowMs)
            : ladderMs;
      }
    } else {
      const failureId = createRuntimeFaultId();
      pool.healthGeneration += 1;
      famSt.consecutive429s = Math.min(COOLDOWN_LADDER_MS.length, famSt.consecutive429s + 1);
      cooldownMs = vendorMs ?? COOLDOWN_LADDER_MS[Math.min(famSt.consecutive429s - 1, COOLDOWN_LADDER_MS.length - 1)]!;
      famSt.last429Gen = pool.healthGeneration;
      famSt.cooldownUntil = Math.max(famSt.cooldownUntil ?? 0, nowMs + cooldownMs);
      famSt.last429AtMs = nowMs;
      famSt.failureId = failureId;
      famSt.failureRev = null;
      st.cooldownByFamily[normFam] = famSt;
      cooldownUntil = famSt.cooldownUntil;
      consecutive429s = famSt.consecutive429s;
      pool.persistence.enqueuePersistOps([
        {
          kind: 'record_family_429',
          runtimeId,
          family: normFam,
          cooldownUntil,
          consecutive429s,
          last429AtMs: nowMs,
          failureId,
          lastUsedAt: st.lastUsedAt,
        },
      ]);
    }
  } else {
    const prevConsecutive = st.consecutive429s;
    const prevLast429At = st.last429At;
    const prevCooldownUntil = st.cooldownUntil;
    const isSameBatch =
      acquiredAtMs !== undefined &&
      prevConsecutive > 0 &&
      prevLast429At !== null &&
      acquiredAtMs <= prevLast429At;

    if (isSameBatch) {
      consecutive429s = prevConsecutive;
      const ladderMs = COOLDOWN_LADDER_MS[Math.min(consecutive429s - 1, COOLDOWN_LADDER_MS.length - 1)]!;
      const candidateUntil = vendorMs !== null ? nowMs + vendorMs : 0;
      const nextUntil = Math.max(prevCooldownUntil ?? 0, candidateUntil);
      if (nextUntil > (prevCooldownUntil ?? 0)) {
        const failureId = createRuntimeFaultId();
        pool.healthGeneration += 1;
        const nextLast429At = Math.max(prevLast429At, nowMs);
        st.last429Gen = pool.healthGeneration;
        st.cooldownUntil = nextUntil;
        st.last429At = nextLast429At;
        st.globalFailureId = failureId;
        st.globalFailureRev = null;
        cooldownUntil = nextUntil;
        cooldownMs = vendorMs ?? Math.max(1_000, cooldownUntil - nowMs);
        pool.persistence.enqueuePersistOps([
          {
            kind: 'record_global_429',
            runtimeId,
            cooldownUntil,
            consecutive429s,
            last429At: nextLast429At,
            failureId,
            lastUsedAt: st.lastUsedAt,
          },
        ]);
      } else {
        cooldownUntil = prevCooldownUntil !== null && prevCooldownUntil > nowMs ? prevCooldownUntil : nowMs;
        cooldownMs =
          prevCooldownUntil !== null && prevCooldownUntil > nowMs
            ? Math.max(1_000, prevCooldownUntil - nowMs)
            : ladderMs;
      }
    } else {
      const failureId = createRuntimeFaultId();
      pool.healthGeneration += 1;
      st.consecutive429s = Math.min(COOLDOWN_LADDER_MS.length, st.consecutive429s + 1);
      cooldownMs = vendorMs ?? COOLDOWN_LADDER_MS[Math.min(st.consecutive429s - 1, COOLDOWN_LADDER_MS.length - 1)]!;
      st.last429Gen = pool.healthGeneration;
      st.cooldownUntil = Math.max(st.cooldownUntil ?? 0, nowMs + cooldownMs);
      st.last429At = nowMs;
      st.globalFailureId = failureId;
      st.globalFailureRev = null;
      cooldownUntil = st.cooldownUntil;
      consecutive429s = st.consecutive429s;
      pool.persistence.enqueuePersistOps([
        {
          kind: 'record_global_429',
          runtimeId,
          cooldownUntil,
          consecutive429s,
          last429At: nowMs,
          failureId,
          lastUsedAt: st.lastUsedAt,
        },
      ]);
    }
  }

  pool.emitStateChange('rate_limit_429', runtimeId, profile.agentType, nowMs, normFam);

  const { hasHealthyCoDuty, emergencyStandbyEligible, retryAfterMs, unavailableReason } =
    routing.probeFailoverAvailability(
      profile.agentType,
      runtimeId,
      nowMs,
      cooldownMs,
      '__probe_coduty__',
      normFam,
      opts.probeContext ?? {},
    );

  return {
    cooldownMs,
    cooldownUntil,
    consecutive429s,
    hasHealthyCoDuty,
    emergencyStandbyEligible,
    retryAfterMs,
    ...(normFam ? { modelFamily: normFam } : {}),
    ...(unavailableReason ? { unavailableReason } : {}),
  };
}

export type AccountFatal403Options = { reason: string; errorCode?: string; nowMs?: number };

export function recordAccountFatal403(
  routing: RuntimeRouting,
  runtimeId: string,
  opts: AccountFatal403Options,
): RecordAccountFatal403Result {
  const { pool } = routing;
  const nowMs = opts.nowMs ?? pool.now();
  if (pool.dataDir) pool.persistence.loadImmutableHaltSentinels();
  const profile = pool.profileById.get(runtimeId);
  const st = pool.states.get(runtimeId);
  const errorCode = opts.errorCode ?? 'ACCOUNT_FATAL_403';

  let sentinelPath: string | null = null;
  const locksDir = pool.persistence.getLocksDirPath();
  const expectedSentinel = locksDir ? path.join(locksDir, `${HALT_SENTINEL_PREFIX}${sanitizeFileSegment(runtimeId)}.json`) : null;
  const alreadyHalted = Boolean(st && st.haltedAt !== null);

  if (profile && st && !alreadyHalted) {
    pool.healthGeneration += 1;
    st.haltedAt = nowMs;
    st.haltReason = opts.reason;
    st.haltErrorCode = errorCode;
    // Persist the fatal fields alongside the sentinel. Gateway and Kernel can
    // then clear both ledgers and an online Runner can reconcile immediately.
    pool.persistence.enqueuePersistOps([
      {
        kind: 'record_halted_fatal',
        runtimeId,
        haltedAt: nowMs,
        haltReason: opts.reason,
        haltErrorCode: errorCode,
      },
    ]);
    sentinelPath = expectedSentinel;
    if (sentinelPath) {
      try {
        writeFileAtomic(sentinelPath, `${JSON.stringify({ runtimeId, agentType: profile.agentType, haltedAt: nowMs, reason: opts.reason, errorCode }, null, 2)}\n`);
      } catch (err) {
        sentinelPath = null;
        pool.emitAlert({
          level: 'critical',
          code: 'runtime_halt_sentinel_write_failed',
          runtimeId,
          ts: nowMs,
          message: `Failed to write fatal halt sentinel for runtime "${runtimeId}": ${errorMessage(err)}`,
        });
      }
    }
    pool.emitStateChange('account_fatal_403', runtimeId, profile.agentType, nowMs);
  } else if (alreadyHalted && expectedSentinel && fs.existsSync(expectedSentinel)) {
    sentinelPath = expectedSentinel;
  }

  const remainingNonHalted = routing.observeSnapshots(profile?.agentType ?? 'agy', nowMs).filter(
    (s) => s.profile.enabled && s.state !== 'halted_fatal',
  ).length;
  if (!alreadyHalted) {
    pool.emitAlert({
      level: 'critical', code: 'runtime_halted_fatal', runtimeId, ts: nowMs,
      message: `Runtime "${runtimeId}" halted_fatal (${errorCode}): ${opts.reason}. Remaining non-halted runtimes: ${remainingNonHalted}`,
    });
  }
  return { remainingNonHalted, shouldHaltEngine: remainingNonHalted === 0, sentinelPath };
}
