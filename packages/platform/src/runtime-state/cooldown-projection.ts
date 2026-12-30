// Pure pool-cooldown evaluation and earliest-recovery projection over read-only
// runtime state snapshots.

import {
  resolveActorRuntimeTarget,
  type ActorRuntimeTarget,
  type KnownModelFamily,
} from './model-family.ts';
import type {
  ReadOnlyRuntimeEntryState,
  ReadOnlyRuntimeStateSnapshot,
} from './snapshot-parser.ts';

export interface RuntimePoolCooldownProjection {
  readonly retryAt: number;
  readonly reason: string;
  readonly modelFamily?: KnownModelFamily;
}

interface SlotBlockAssessment {
  readonly blocked: boolean;
  readonly retryAt: number | null;
  readonly isRateLimit: boolean;
  readonly isFamilyScoped: boolean;
}

function assessSlotForFamily(
  slot: ReadOnlyRuntimeEntryState,
  modelFamily: string | undefined,
  nowMs: number,
): SlotBlockAssessment {
  if (slot.haltedAt !== null) {
    return { blocked: true, retryAt: null, isRateLimit: false, isFamilyScoped: false };
  }

  const authUntil =
    slot.authQuarantinedUntil !== null && slot.authQuarantinedUntil > nowMs
      ? slot.authQuarantinedUntil
      : null;
  const globalUntil =
    slot.cooldownUntil !== null && slot.cooldownUntil > nowMs
      ? slot.cooldownUntil
      : null;
  const famEntry = modelFamily ? slot.cooldownByFamily?.[modelFamily] : undefined;
  const famUntil =
    famEntry && famEntry.cooldownUntil > nowMs
      ? famEntry.cooldownUntil
      : null;

  if (authUntil === null && globalUntil === null && famUntil === null) {
    return { blocked: false, retryAt: null, isRateLimit: false, isFamilyScoped: false };
  }

  const maxUntil = Math.max(authUntil ?? 0, globalUntil ?? 0, famUntil ?? 0);
  const isRateLimit = globalUntil !== null || famUntil !== null;
  const isFamilyScoped = famUntil !== null && (globalUntil === null || famUntil > globalUntil);
  return {
    blocked: true,
    retryAt: maxUntil > nowMs ? Math.trunc(maxUntil) : null,
    isRateLimit,
    isFamilyScoped,
  };
}

function evaluatePoolBlocking(
  slots: readonly ReadOnlyRuntimeEntryState[],
  modelFamily: string | undefined,
  nowMs: number,
): { allBlocked: boolean; minRetryAt: number | null; anyRateLimit: boolean; anyFamilyScoped: boolean } {
  if (slots.length === 0) {
    return { allBlocked: false, minRetryAt: null, anyRateLimit: false, anyFamilyScoped: false };
  }
  let minRetryAt = Number.POSITIVE_INFINITY;
  let anyRateLimit = false;
  let anyFamilyScoped = false;
  for (const slot of slots) {
    const a = assessSlotForFamily(slot, modelFamily, nowMs);
    if (!a.blocked) {
      return { allBlocked: false, minRetryAt: null, anyRateLimit: false, anyFamilyScoped: false };
    }
    if (a.retryAt !== null && a.retryAt > nowMs && a.retryAt < minRetryAt) {
      minRetryAt = a.retryAt;
    }
    if (a.isRateLimit) anyRateLimit = true;
    if (a.isFamilyScoped) anyFamilyScoped = true;
  }
  return {
    allBlocked: true,
    minRetryAt: Number.isFinite(minRetryAt) ? Math.trunc(minRetryAt) : null,
    anyRateLimit,
    anyFamilyScoped,
  };
}

function selectCandidatePoolsForActor(
  snapshot: ReadOnlyRuntimeStateSnapshot,
  target: ActorRuntimeTarget,
): Array<readonly ReadOnlyRuntimeEntryState[]> {
  if (target.exempt || snapshot.pools.size === 0) return [];
  if (target.agentType) {
    const exact = snapshot.pools.get(target.agentType);
    if (exact && exact.length > 0) return [exact];
    // Legacy runtime-state.json without explicit `pools` or prefixed IDs
    if (!snapshot.hasExplicitPools && snapshot.pools.size === 1) {
      const def = snapshot.pools.get('default');
      if (def && def.length > 0) return [def];
    }
    return [];
  }

  if (snapshot.pools.size === 1) {
    return [...snapshot.pools.values()].filter((slots) => slots.length > 0);
  }

  if (target.modelFamily === 'claude') {
    const matched = ['agy', 'claude', 'default']
      .map((p) => snapshot.pools.get(p))
      .filter((s): s is readonly ReadOnlyRuntimeEntryState[] => Boolean(s && s.length > 0));
    if (matched.length > 0) return matched;
  } else if (target.modelFamily === 'gemini') {
    const matched = ['agy', 'default']
      .map((p) => snapshot.pools.get(p))
      .filter((s): s is readonly ReadOnlyRuntimeEntryState[] => Boolean(s && s.length > 0));
    if (matched.length > 0) return matched;
  } else if (target.modelFamily === 'gpt') {
    const matched = ['codex', 'agy', 'default']
      .map((p) => snapshot.pools.get(p))
      .filter((s): s is readonly ReadOnlyRuntimeEntryState[] => Boolean(s && s.length > 0));
    if (matched.length > 0) return matched;
  }

  return [...snapshot.pools.values()].filter((slots) => slots.length > 0);
}

/**
 * Evaluates whether an actor (given its configured `actor.model`) is currently blocked by
 * an all-slot pool cooldown in Runner's `runtime-state.json` (+ 403 halt sentinels).
 * Respects `cooldownByFamily` isolation so a Claude 429 never falsely cools down Gemini actors.
 */
export function evaluateActorRuntimePoolCooldown(
  snapshot: ReadOnlyRuntimeStateSnapshot,
  rawModel: string | null | undefined,
  nowMs: number,
): RuntimePoolCooldownProjection | null {
  if (!snapshot.present || snapshot.pools.size === 0) return null;
  const target = resolveActorRuntimeTarget(rawModel);
  if (target.exempt) return null;
  const candidatePools = selectCandidatePoolsForActor(snapshot, target);
  if (candidatePools.length === 0) return null;

  let minRetryAt = Number.POSITIVE_INFINITY;
  let anyRateLimit = false;
  let anyFamilyScoped = false;

  for (const slots of candidatePools) {
    const res = evaluatePoolBlocking(slots, target.modelFamily, nowMs);
    if (!res.allBlocked) return null;
    if (res.minRetryAt !== null && res.minRetryAt < minRetryAt) {
      minRetryAt = res.minRetryAt;
    }
    if (res.anyRateLimit) anyRateLimit = true;
    if (res.anyFamilyScoped) anyFamilyScoped = true;
  }

  if (!Number.isFinite(minRetryAt) || minRetryAt <= nowMs) return null;

  const reason = !anyRateLimit
    ? 'all_auth_required'
    : anyFamilyScoped && target.modelFamily
      ? `all_cooldown:${target.modelFamily}`
      : 'all_cooldown';

  return {
    retryAt: Math.trunc(minRetryAt),
    reason,
    ...(target.modelFamily ? { modelFamily: target.modelFamily } : {}),
  };
}

/**
 * Returns the earliest future recovery timestamp (`> nowMs`) across any currently all-blocked
 * pool or `(pool, modelFamily)` pair in Runner's `runtime-state.json`. Used to cap `/api/bootstrap`
 * and `/api/sync` cache TTLs so recovered pools surface immediately.
 */
export function getEarliestRuntimePoolRetryAt(
  snapshot: ReadOnlyRuntimeStateSnapshot,
  nowMs: number,
): number | null {
  if (!snapshot.present || snapshot.pools.size === 0) return null;
  let minAt = Number.POSITIVE_INFINITY;

  for (const slots of snapshot.pools.values()) {
    if (slots.length === 0) continue;

    const globalRes = evaluatePoolBlocking(slots, undefined, nowMs);
    if (globalRes.allBlocked && globalRes.minRetryAt !== null && globalRes.minRetryAt < minAt) {
      minAt = globalRes.minRetryAt;
    }

    const families = new Set<string>();
    for (const slot of slots) {
      if (!slot.cooldownByFamily) continue;
      for (const [fam, cd] of Object.entries(slot.cooldownByFamily)) {
        if (cd.cooldownUntil > nowMs) families.add(fam);
      }
    }
    for (const fam of families) {
      const famRes = evaluatePoolBlocking(slots, fam, nowMs);
      if (famRes.allBlocked && famRes.minRetryAt !== null && famRes.minRetryAt < minAt) {
        minAt = famRes.minRetryAt;
      }
    }
  }

  return Number.isFinite(minAt) ? Math.trunc(minAt) : null;
}
