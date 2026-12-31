import { normalizeModelFamily, normalizeModelIdentifier } from '../runtime-registry-policies.ts';
import type { RuntimeStateMutationOp } from '../runtime-registry-store.ts';
import type { RuntimePool } from './pool.ts';

/** Clear only faults that a successful lease is recent enough to have observed. */
export function applySuccessTransition(
  pool: RuntimePool,
  runtimeId: string,
  nowMs: number,
  healthGeneration?: number,
  acquiredAtMs?: number,
  modelFamily?: string,
  model?: string,
  observed?: {
    globalFailureId?: string | null;
    globalFailureRev?: number | null;
    globalLast429At?: number | null;
    authId?: string | null;
    authRev?: number | null;
    authAt?: number | null;
    authProbationId?: string | null;
    authProbationRev?: number | null;
    authProbationAt?: number | null;
    familyFailureId?: string | null;
    familyFailureRev?: number | null;
    familyLast429AtMs?: number | null;
    modelUnavailableFailureId?: string | null;
    modelUnavailableFailureRev?: number | null;
    modelUnavailableAt?: number | null;
  },
): { cleared429: boolean; clearedAuth: boolean; clearedModelUnavailable: boolean } {
  const st = pool.states.get(runtimeId);
  if (!st) return { cleared429: false, clearedAuth: false, clearedModelUnavailable: false };
  const normFam = normalizeModelFamily(modelFamily);
  st.lastUsedAt = st.lastUsedAt === null ? nowMs : Math.max(st.lastUsedAt, nowMs);
  const last429Gen = st.last429Gen ?? 0;
  const authQuarantineGen = st.authQuarantineGen ?? 0;
  // Monotonic healthGeneration is authoritative whenever provided (immune to same-ms / clock-skew races).
  // Legacy generation-less callers must strictly post-date (`>`) the failure timestamp so a same-ms
  // legacy recordSuccess cannot accidentally clear a newer failure.
  const canClearGlobal429 =
    st.last429At === null ||
    (healthGeneration !== undefined
      ? healthGeneration >= last429Gen
      : acquiredAtMs !== undefined
        ? acquiredAtMs > st.last429At
        : st.cooldownUntil === null || st.cooldownUntil <= nowMs);
  const canClearAuth =
    st.authQuarantinedAt === null ||
    (healthGeneration !== undefined
      ? healthGeneration >= authQuarantineGen
      : acquiredAtMs !== undefined
        ? acquiredAtMs > st.authQuarantinedAt
        : st.authQuarantinedUntil === null || st.authQuarantinedUntil <= nowMs);
  const clearedGlobal429 = canClearGlobal429 && (st.consecutive429s > 0 || st.cooldownUntil !== null);
  const clearedAuth = canClearAuth && (st.authQuarantinedUntil !== null || st.authQuarantinedAt !== null);
  let clearedModelUnavailable = false;

  const ops: RuntimeStateMutationOp[] = [];
  const ts = acquiredAtMs ?? nowMs;
  if (clearedGlobal429) {
    const expGlobalId =
      observed?.globalFailureId !== undefined ? observed.globalFailureId : (st.committedGlobalFailureId ?? null);
    const expGlobalRev =
      observed?.globalFailureRev !== undefined ? observed.globalFailureRev : (st.committedGlobalFailureRev ?? null);
    const expGlobalLast =
      observed?.globalLast429At !== undefined ? observed.globalLast429At : (st.committedGlobalLast429At ?? null);
    st.consecutive429s = 0;
    st.cooldownUntil = null;
    st.globalFailureId = null;
    st.globalFailureRev = null;
    ops.push({
      kind: 'clear_global_429',
      runtimeId,
      clearedAtMs: ts,
      expectedFailureId: expGlobalId,
      expectedFailureRev: expGlobalRev,
      expectedLast429AtMs: expGlobalLast,
      lastUsedAt: nowMs,
    });
  }

  let clearedFamily = false;
  if (normFam && st.cooldownByFamily) {
    const famSt = st.cooldownByFamily[normFam];
    if (famSt) {
      const famGen = famSt.last429Gen ?? 0;
      const canClearFam =
        famSt.last429AtMs === null ||
        (healthGeneration !== undefined
          ? healthGeneration >= famGen
          : acquiredAtMs !== undefined
            ? acquiredAtMs > famSt.last429AtMs
            : famSt.cooldownUntil === null || famSt.cooldownUntil <= nowMs);
      if (canClearFam && (famSt.consecutive429s > 0 || famSt.cooldownUntil !== null)) {
        const expFamId =
          observed?.familyFailureId !== undefined ? observed.familyFailureId : (famSt.committedFailureId ?? null);
        const expFamRev =
          observed?.familyFailureRev !== undefined ? observed.familyFailureRev : (famSt.committedFailureRev ?? null);
        const expFamLast =
          observed?.familyLast429AtMs !== undefined ? observed.familyLast429AtMs : (famSt.committedLast429AtMs ?? null);
        delete st.cooldownByFamily[normFam];
        if (Object.keys(st.cooldownByFamily).length === 0) {
          delete st.cooldownByFamily;
        }
        clearedFamily = true;
        ops.push({
          kind: 'clear_family_429',
          runtimeId,
          family: normFam,
          clearedAtMs: ts,
          expectedFailureId: expFamId,
          expectedFailureRev: expFamRev,
          expectedLast429AtMs: expFamLast,
          lastUsedAt: nowMs,
        });
      }
    }
  }

  const cleared429 = clearedGlobal429 || clearedFamily;
  const modelKey = normalizeModelIdentifier(model) ?? normFam;
  const resolvedModelKey = modelKey && st.modelUnavailableByFamily?.[modelKey]
    ? modelKey
    : !normalizeModelIdentifier(model) && normFam
      ? Object.entries(st.modelUnavailableByFamily ?? {})
        .find(([, entry]) => normalizeModelFamily(entry.model) === normFam)?.[0]
      : modelKey;
  if (resolvedModelKey && st.modelUnavailableByFamily) {
    const modelSt = st.modelUnavailableByFamily[resolvedModelKey];
    if (modelSt) {
      const modelGen = modelSt.lastUnavailableGen ?? 0;
      const canClearModel =
        healthGeneration !== undefined
          ? healthGeneration >= modelGen
          : acquiredAtMs !== undefined
            ? acquiredAtMs > modelSt.unavailableAtMs
            : false;
      if (canClearModel) {
        const expModelId =
          observed?.modelUnavailableFailureId !== undefined
            ? observed.modelUnavailableFailureId
            : (modelSt.committedFailureId ?? null);
        const expModelRev =
          observed?.modelUnavailableFailureRev !== undefined
            ? observed.modelUnavailableFailureRev
            : (modelSt.committedFailureRev ?? null);
        const expModelAt =
          observed?.modelUnavailableAt !== undefined
            ? observed.modelUnavailableAt
            : (modelSt.committedUnavailableAtMs ?? null);
        delete st.modelUnavailableByFamily[resolvedModelKey];
        if (Object.keys(st.modelUnavailableByFamily).length === 0) delete st.modelUnavailableByFamily;
        clearedModelUnavailable = true;
        ops.push({
          kind: 'clear_model_unavailable',
          runtimeId,
          family: resolvedModelKey,
          clearedAtMs: ts,
          expectedFailureId: expModelId,
          expectedFailureRev: expModelRev,
          expectedUnavailableAtMs: expModelAt,
          lastUsedAt: nowMs,
        });
      }
    }
  }
  const authProbationGen = st.authProbationGen ?? 0;
  const canClearProbation =
    (st.authProbationAt ?? null) === null ||
    (healthGeneration !== undefined
      ? healthGeneration >= authProbationGen
      : acquiredAtMs !== undefined
        ? acquiredAtMs > (st.authProbationAt ?? 0)
        : (st.authProbationUntil ?? null) === null || st.authProbationUntil! <= nowMs);
  if (canClearProbation) {
    pool.authProbations.delete(runtimeId);
    if ((st.authProbationUntil ?? null) !== null || (st.authProbationAt ?? null) !== null) {
      const expProbId =
        observed?.authProbationId !== undefined ? observed.authProbationId : (st.committedAuthProbationId ?? null);
      const expProbRev =
        observed?.authProbationRev !== undefined ? observed.authProbationRev : (st.committedAuthProbationRev ?? null);
      const expProbAt =
        observed?.authProbationAt !== undefined ? observed.authProbationAt : (st.committedAuthProbationAt ?? null);
      pool.clearAuthProbationFields(st, runtimeId);
      ops.push({
        kind: 'clear_auth_probation',
        runtimeId,
        clearedAtMs: ts,
        expectedProbationId: expProbId,
        expectedProbationRev: expProbRev,
        expectedProbationAt: expProbAt,
        lastUsedAt: nowMs,
      });
    }
  }
  const successAgentType = pool.profileById.get(runtimeId)?.agentType;
  if (successAgentType) {
    pool.authPoolExhaustedAlertedByAgent.delete(successAgentType);
    pool.lastAllAuthReprobeAtByAgent.delete(successAgentType);
  }
  if (clearedAuth) {
    const expAuthId = observed?.authId !== undefined ? observed.authId : (st.committedAuthId ?? null);
    const expAuthRev = observed?.authRev !== undefined ? observed.authRev : (st.committedAuthRev ?? null);
    const expAuthAt = observed?.authAt !== undefined ? observed.authAt : (st.committedAuthAt ?? null);
    pool.clearAuthQuarantineFields(st, runtimeId, true);
    ops.push({
      kind: 'clear_auth_quarantine',
      runtimeId,
      clearedAtMs: ts,
      expectedAuthId: expAuthId,
      expectedAuthRev: expAuthRev,
      expectedAuthAt: expAuthAt,
      lastUsedAt: nowMs,
    });
  }
  if (ops.length > 0) {
    pool.persistence.enqueuePersistOps(ops);
    const agentType = pool.profileById.get(runtimeId)?.agentType;
    if (cleared429) {
      pool.emitStateChange('cooldown_cleared', runtimeId, agentType, nowMs, normFam);
    }
    if (clearedAuth) pool.emitStateChange('auth_quarantine_cleared', runtimeId, agentType, nowMs);
    if (clearedModelUnavailable) pool.emitStateChange('model_unavailable', runtimeId, agentType, nowMs, normFam);
  }
  return { cleared429, clearedAuth, clearedModelUnavailable };
}
