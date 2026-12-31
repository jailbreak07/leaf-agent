import type {
  MutableFamilyCooldownState,
  MutableModelUnavailableState,
  PersistedRuntimeStateEntry,
} from '../runtime-registry-store.ts';
import type { RuntimePool } from './pool.ts';
import { MODEL_UNAVAILABLE_TTL_MS } from '../runtime-registry-policies.ts';

/** Update existing slot objects so outstanding leases keep their local counters.
 * Compare-and-clear fences must always reflect disk, even when local writes are pending.
 */
export function reconcilePoolState(
  pool: RuntimePool,
  committedRuntimes: Readonly<Record<string, PersistedRuntimeStateEntry>>,
  effectiveRuntimes: Readonly<Record<string, PersistedRuntimeStateEntry>>,
  nowMs: number,
): void {
  const maxNullable = (a: number | null | undefined, b: number | null | undefined): number | null =>
    a == null ? (b ?? null) : b == null ? a : Math.max(a, b);

  for (const [id, st] of pool.states.entries()) {
    const committed = committedRuntimes[id];
    const eff = effectiveRuntimes[id];
    const nextGlobalUntil = eff?.cooldownUntil ?? null;
    const nextGlobalConsec = eff?.consecutive429s ?? 0;
    const nextGlobalLast = eff?.last429At ?? null;
    const nextGlobalId = eff?.globalFailureId ?? null;
    const nextGlobalRev = eff?.globalFailureRev ?? null;
    const hasEffGlobal = nextGlobalUntil !== null || nextGlobalConsec > 0;
    const isNewGlobalFault =
      hasEffGlobal &&
      ((nextGlobalId !== null && nextGlobalId !== (st.globalFailureId ?? null)) ||
        (nextGlobalId === null &&
          (st.globalFailureId ?? null) === null &&
          ((nextGlobalLast ?? -1) > (st.last429At ?? -1) ||
            nextGlobalConsec > st.consecutive429s ||
            (nextGlobalUntil !== null && nextGlobalUntil > nowMs && nextGlobalUntil > (st.cooldownUntil ?? 0)))));
    if (isNewGlobalFault) {
      pool.healthGeneration += 1;
      st.last429Gen = pool.healthGeneration;
    }
    st.cooldownUntil = nextGlobalUntil;
    st.consecutive429s = nextGlobalConsec;
    st.last429At = nextGlobalLast;
    st.globalFailureId = nextGlobalId;
    st.globalFailureRev = nextGlobalRev;
    st.committedGlobalFailureId = committed?.globalFailureId ?? null;
    st.committedGlobalFailureRev = committed?.globalFailureRev ?? null;
    st.committedGlobalLast429At = committed?.last429At ?? null;
    st.lastUsedAt = maxNullable(st.lastUsedAt, eff?.lastUsedAt);

    const prevFamMap = st.cooldownByFamily;
    if (eff?.cooldownByFamily && Object.keys(eff.cooldownByFamily).length > 0) {
      const nextFamMap: Record<string, MutableFamilyCooldownState> = {};
      for (const [fam, famEff] of Object.entries(eff.cooldownByFamily)) {
        const committedFam = committed?.cooldownByFamily?.[fam];
        const prevFam = prevFamMap?.[fam];
        const nextFamId = famEff.failureId ?? null;
        const prevFamId = prevFam?.failureId ?? null;
        const nextFamLast = famEff.last429AtMs ?? null;
        const isNewFamFault =
          (nextFamId !== null && nextFamId !== prevFamId) ||
          (nextFamId === null &&
            prevFamId === null &&
            (!prevFam ||
              (nextFamLast ?? -1) > (prevFam.last429AtMs ?? -1) ||
              famEff.consecutive429s > prevFam.consecutive429s ||
              (famEff.cooldownUntil > nowMs && famEff.cooldownUntil > (prevFam.cooldownUntil ?? 0))));
        let famGen = prevFam?.last429Gen ?? 0;
        if (isNewFamFault) {
          pool.healthGeneration += 1;
          famGen = pool.healthGeneration;
        }
        nextFamMap[fam] = {
          cooldownUntil: famEff.cooldownUntil > 0 ? famEff.cooldownUntil : null,
          consecutive429s: famEff.consecutive429s,
          last429AtMs: nextFamLast,
          last429Gen: famGen,
          failureId: nextFamId,
          failureRev: famEff.failureRev ?? null,
          committedFailureId: committedFam?.failureId ?? null,
          committedFailureRev: committedFam?.failureRev ?? null,
          committedLast429AtMs: committedFam?.last429AtMs ?? null,
        };
      }
      st.cooldownByFamily = nextFamMap;
    } else {
      delete st.cooldownByFamily;
    }

    const prevModelUnavailableMap = st.modelUnavailableByFamily;
    if (eff?.modelUnavailableByFamily && Object.keys(eff.modelUnavailableByFamily).length > 0) {
      const nextModelUnavailableMap: Record<string, MutableModelUnavailableState> = {};
      for (const [fam, famEff] of Object.entries(eff.modelUnavailableByFamily)) {
        if (famEff.unavailableAtMs + MODEL_UNAVAILABLE_TTL_MS <= nowMs) continue;
        const committedFam = committed?.modelUnavailableByFamily?.[fam];
        const prevFam = prevModelUnavailableMap?.[fam];
        const nextFamId = famEff.failureId ?? null;
        const prevFamId = prevFam?.failureId ?? null;
        const nextUnavailableAt = famEff.unavailableAtMs;
        const isNewModelFault =
          (nextFamId !== null && nextFamId !== prevFamId) ||
          (nextFamId === null && prevFamId === null && (!prevFam || nextUnavailableAt > prevFam.unavailableAtMs));
        let modelGen = prevFam?.lastUnavailableGen ?? 0;
        if (isNewModelFault) {
          pool.healthGeneration += 1;
          modelGen = pool.healthGeneration;
        }
        nextModelUnavailableMap[fam] = {
          unavailableAtMs: nextUnavailableAt,
          model: famEff.model ?? null,
          errorCode: famEff.errorCode ?? null,
          reason: famEff.reason ?? null,
          lastUnavailableGen: modelGen,
          failureId: nextFamId,
          failureRev: famEff.failureRev ?? null,
          committedFailureId: committedFam?.failureId ?? null,
          committedFailureRev: committedFam?.failureRev ?? null,
          committedUnavailableAtMs: committedFam?.unavailableAtMs ?? null,
        };
      }
      if (Object.keys(nextModelUnavailableMap).length > 0) st.modelUnavailableByFamily = nextModelUnavailableMap;
      else delete st.modelUnavailableByFamily;
    } else {
      delete st.modelUnavailableByFamily;
    }

    const nextAuthAt = eff?.authQuarantinedAt ?? null;
    const nextAuthUntil = eff?.authQuarantinedUntil ?? null;
    const nextAuthId = eff?.authId ?? null;
    const nextAuthRev = eff?.authRev ?? null;
    const hasEffAuth = nextAuthAt !== null || nextAuthUntil !== null;
    const isNewAuthFault =
      hasEffAuth &&
      ((nextAuthId !== null && nextAuthId !== (st.authId ?? null)) ||
        (nextAuthId === null &&
          (st.authId ?? null) === null &&
          ((nextAuthAt ?? -1) > (st.authQuarantinedAt ?? -1) ||
            (nextAuthUntil !== null && nextAuthUntil > nowMs && nextAuthUntil > (st.authQuarantinedUntil ?? 0)))));
    if (isNewAuthFault) {
      pool.healthGeneration += 1;
      st.authQuarantineGen = pool.healthGeneration;
      pool.authQuarantineSeedObservations.delete(id);
    } else if (!hasEffAuth && (st.authQuarantinedAt !== null || st.authQuarantinedUntil !== null)) {
      pool.authQuarantineSeedObservations.delete(id);
      const agentType = pool.profileById.get(id)?.agentType;
      if (agentType) pool.authPoolExhaustedAlertedByAgent.delete(agentType);
      if (eff?.lastAuthAlertAt == null) st.lastAuthAlertAt = null;
    }
    st.authQuarantinedAt = nextAuthAt;
    st.authQuarantinedUntil = nextAuthUntil;
    st.authQuarantineReason = eff?.authQuarantineReason ?? null;
    st.authQuarantineErrorCode = eff?.authQuarantineErrorCode ?? null;
    st.authQuarantineSeedMtimeMs = eff?.authQuarantineSeedMtimeMs ?? null;
    st.authQuarantineSeedHash = eff?.authQuarantineSeedHash ?? null;
    st.authId = nextAuthId;
    st.authRev = nextAuthRev;
    st.committedAuthId = committed?.authId ?? null;
    st.committedAuthRev = committed?.authRev ?? null;
    st.committedAuthAt = committed?.authQuarantinedAt ?? null;
    st.lastAuthAlertAt = maxNullable(st.lastAuthAlertAt, eff?.lastAuthAlertAt);

    const nextProbAt = eff?.authProbationAt ?? null;
    const nextProbUntil = eff?.authProbationUntil ?? null;
    const nextProbId = eff?.authProbationId ?? null;
    const nextProbRev = eff?.authProbationRev ?? null;
    const hasEffProbation = nextProbAt !== null || nextProbUntil !== null;
    const isNewProbationFault =
      hasEffProbation &&
      ((nextProbId !== null && nextProbId !== (st.authProbationId ?? null)) ||
        (nextProbId === null &&
          (st.authProbationId ?? null) === null &&
          ((nextProbAt ?? -1) > (st.authProbationAt ?? -1) ||
            (nextProbUntil !== null && nextProbUntil > nowMs && nextProbUntil > (st.authProbationUntil ?? 0)))));
    if (isNewProbationFault) {
      pool.healthGeneration += 1;
      st.authProbationGen = pool.healthGeneration;
    }
    st.authProbationAt = nextProbAt;
    st.authProbationUntil = nextProbUntil;
    st.authProbationReason = eff?.authProbationReason ?? null;
    st.authProbationStrikes = eff?.authProbationStrikes ?? 0;
    st.authProbationId = nextProbId;
    st.authProbationRev = nextProbRev;
    st.committedAuthProbationId = committed?.authProbationId ?? null;
    st.committedAuthProbationRev = committed?.authProbationRev ?? null;
    st.committedAuthProbationAt = committed?.authProbationAt ?? null;
    // Gateway and Kernel may advance the re-auth epoch while this Runner stays
    // online. Keep the local copy in lockstep with the committed snapshot so
    // lifecycle code does not have to perform a second disk read on every turn.
    st.reauthEpoch = eff?.reauthEpoch ?? null;

    // A fatal halt is represented by both the persisted fields and the
    // immutable sentinel. The sentinel synchronizer below handles the latter.
    // Once Gateway/engine.reset has removed both, the committed state is the
    // authoritative clear and must be allowed to unpoison this process.
    st.haltedAt = eff?.haltedAt ?? null;
    st.haltReason = eff?.haltReason ?? null;
    st.haltErrorCode = eff?.haltErrorCode ?? null;
    st.committedHaltedAt = committed?.haltedAt ?? null;
    st.committedHaltReason = committed?.haltReason ?? null;
    st.committedHaltErrorCode = committed?.haltErrorCode ?? null;
    pool.syncAuthProbationCacheFromState(id, st, nowMs);
  }
}
