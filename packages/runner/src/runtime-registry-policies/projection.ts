// Snapshot projection (model-family & actor-role), slot concurrency math,
// local profile conversion, and aggregate capability projection.

import { normalizeModelFamily } from '../../../platform/src/index.ts';
import type { ParsedLocalRuntime } from '../local-runtime-env.ts';
import {
  DEFAULT_RUNTIME_MAX_CONCURRENCY,
  HALF_OPEN_PROBE_MAX_CONCURRENCY,
  type RuntimeCapability,
  type RuntimeHealth,
  type RuntimeProfile,
  type RuntimeSelectionContext,
  type RuntimeSelectorPolicy,
  type RuntimeSnapshot,
} from './types.ts';
import { normalizeModelIdentifier } from './types.ts';
import { MODEL_UNAVAILABLE_TTL_MS } from './types.ts';

const VALID_RUNTIME_HEALTH = new Set<RuntimeHealth>(['healthy', 'degraded', 'unavailable']);

export const ROOT_RESERVED_OVERFLOW_SLOTS = 1;

export function isHalfOpenProbeSnapshot(
  snap: Pick<RuntimeSnapshot, 'state' | 'cooldownUntil' | 'consecutive429s'>,
): boolean {
  return snap.state === 'active' && snap.cooldownUntil === null && snap.consecutive429s > 0;
}

/**
 * Pure projection layering a specific `modelFamily`'s active cooldown (or post-cooldown half-open
 * `consecutive429s > 0` probe state) onto a `RuntimeSnapshot` without altering account-wide states
 * (`disabled`, `halted_fatal`, `auth_required`).
 */
export function projectSnapshotForModelFamily(
  snap: RuntimeSnapshot,
  modelFamily: string | undefined,
  nowMs: number,
  model?: string,
): RuntimeSnapshot {
  const fam = normalizeModelFamily(modelFamily);
  if (!fam) return snap;
  if (snap.state === 'disabled' || snap.state === 'halted_fatal' || snap.state === 'auth_required') {
    return snap;
  }
  const modelKey = normalizeModelIdentifier(model);
  const modelUnavailable = modelKey
    ? snap.modelUnavailableByFamily?.[modelKey]
    : snap.modelUnavailableByFamily?.[fam] ?? Object.values(snap.modelUnavailableByFamily ?? {})
      .find((entry) => normalizeModelFamily(entry.model) === fam);
  const modelUnavailableActive = modelUnavailable && modelUnavailable.unavailableAtMs + MODEL_UNAVAILABLE_TTL_MS > nowMs;
  if (modelUnavailableActive && snap.state === 'active') {
    return {
      ...snap,
      state: 'model_unavailable',
      available: 0,
    };
  }
  const famCd = snap.cooldownByFamily?.[fam];
  if (famCd && famCd.cooldownUntil > nowMs) {
    const nextUntil = snap.cooldownUntil !== null ? Math.max(snap.cooldownUntil, famCd.cooldownUntil) : famCd.cooldownUntil;
    const nextConsecutive = Math.max(snap.consecutive429s, famCd.consecutive429s);
    const nextLast429At =
      snap.last429At === null
        ? (famCd.last429AtMs ?? null)
        : famCd.last429AtMs !== undefined
          ? Math.max(snap.last429At, famCd.last429AtMs)
          : snap.last429At;
    if (
      snap.state === 'cooldown' &&
      snap.available === 0 &&
      snap.cooldownUntil === nextUntil &&
      snap.consecutive429s === nextConsecutive &&
      snap.last429At === nextLast429At
    ) {
      return snap;
    }
    return {
      ...snap,
      state: 'cooldown',
      available: 0,
      cooldownUntil: nextUntil,
      consecutive429s: nextConsecutive,
      last429At: nextLast429At,
    };
  }

  const famConsecutive = snap.consecutive429sByFamily?.[fam] ?? 0;
  const famLast429At = snap.last429AtByFamily?.[fam];
  const nextConsecutive = Math.max(snap.consecutive429s, famConsecutive);
  const nextLast429At =
    snap.last429At === null
      ? (famLast429At ?? null)
      : famLast429At !== undefined
        ? Math.max(snap.last429At, famLast429At)
        : snap.last429At;
  const nextAvailable =
    snap.state === 'active' && snap.cooldownUntil === null && nextConsecutive > 0
      ? Math.max(0, Math.min(snap.profile.maxConcurrency, HALF_OPEN_PROBE_MAX_CONCURRENCY) - snap.inFlight)
      : snap.available;
  if (
    snap.consecutive429s === nextConsecutive &&
    snap.last429At === nextLast429At &&
    snap.available === nextAvailable
  ) {
    return snap;
  }
  return {
    ...snap,
    available: nextAvailable,
    consecutive429s: nextConsecutive,
    last429At: nextLast429At,
  };
}

export function isRootInteractiveActor(
  ctx: Pick<RuntimeSelectionContext, 'actorKind'>,
): boolean {
  return ctx.actorKind === 'root';
}

export function effectiveRuntimeMaxConcurrency(
  profileMaxConcurrency: number,
  ctx: Pick<RuntimeSelectionContext, 'actorKind'>,
): number {
  return isRootInteractiveActor(ctx)
    ? profileMaxConcurrency + ROOT_RESERVED_OVERFLOW_SLOTS
    : profileMaxConcurrency;
}

export function getBaseSlotMaxConcurrency(
  snap: Pick<RuntimeSnapshot, 'profile' | 'state' | 'cooldownUntil' | 'consecutive429s'>,
  rawCap: number = snap.profile.maxConcurrency,
): number {
  const normalizedCap = Math.max(1, rawCap);
  return isHalfOpenProbeSnapshot(snap)
    ? Math.min(normalizedCap, HALF_OPEN_PROBE_MAX_CONCURRENCY)
    : normalizedCap;
}

export function getEffectiveSlotMaxConcurrency(
  snap: Pick<RuntimeSnapshot, 'profile' | 'state' | 'cooldownUntil' | 'consecutive429s'>,
  ctx: Pick<RuntimeSelectionContext, 'actorKind'>,
  rawCap: number = snap.profile.maxConcurrency,
): number {
  const baseCap = getBaseSlotMaxConcurrency(snap, rawCap);
  if (isHalfOpenProbeSnapshot(snap)) return baseCap;
  return effectiveRuntimeMaxConcurrency(baseCap, ctx);
}

/**
 * Project aggregate runtime load into the view used by one actor class.
 * Root leases occupy the single overflow slot and therefore do not consume a
 * worker slot. A second root lease is still rejected even when the aggregate
 * profile cap has room for the overflow slot.
 */
export function projectSnapshotForActor(
  snap: RuntimeSnapshot,
  ctx: Pick<RuntimeSelectionContext, 'actorKind'>,
): RuntimeSnapshot {
  if (ctx.actorKind === undefined) return snap;
  const rootInFlight = Math.max(0, snap.rootInFlightCount ?? 0);
  const cap = getEffectiveSlotMaxConcurrency(snap, ctx);
  const halfOpen = isHalfOpenProbeSnapshot(snap);
  const roleInFlight = ctx.actorKind === 'root'
    ? rootInFlight >= ROOT_RESERVED_OVERFLOW_SLOTS
      ? Math.max(snap.inFlight, cap)
      : Math.max(0, snap.inFlight)
    : halfOpen
      ? Math.max(0, snap.inFlight)
      : Math.max(0, snap.inFlight - rootInFlight);
  return {
    ...snap,
    inFlight: roleInFlight,
    rootInFlightCount: ctx.actorKind === 'root' || halfOpen ? rootInFlight : 0,
    available: snap.state === 'active' ? Math.max(0, cap - roleInFlight) : 0,
  };
}

export function profilesFromParsedLocalRuntimes(
  entries: readonly ParsedLocalRuntime[],
  defaultMaxConcurrency: number = DEFAULT_RUNTIME_MAX_CONCURRENCY,
): RuntimeProfile[] {
  const safeDefault = Math.max(1, Math.floor(defaultMaxConcurrency));
  return entries.map((e) => ({
    id: e.id,
    agentType: e.agentType,
    enabled: e.enabled,
    seedHomeDir: e.seedHomeDir,
    ...(e.upstreamProxyUrl ? { upstreamProxyUrl: e.upstreamProxyUrl } : {}),
    ...(e.credentialSyncPaths?.length ? { credentialSyncPaths: e.credentialSyncPaths } : {}),
    ...(e.errorRules?.length ? { errorRules: e.errorRules } : {}),
    maxConcurrency: e.maxConcurrency !== undefined ? Math.max(1, Math.floor(e.maxConcurrency)) : safeDefault,
    weight: e.weight !== undefined && e.weight > 0 ? e.weight : 1,
    ...(e.group ? { group: e.group } : {}),
    ...(typeof e.requireUniqueProxy === 'boolean' ? { requireUniqueProxy: e.requireUniqueProxy } : {}),
  }));
}

/** Project protocol-clean `{ agentType, maxConcurrency, availableConcurrency, health }` from snapshots. */
export function projectAggregateCapabilities(
  snapshots: readonly RuntimeSnapshot[],
  policy: RuntimeSelectorPolicy,
  nowMs: number,
): RuntimeCapability[] {
  const byAgent = new Map<string, RuntimeSnapshot[]>();
  for (const snap of snapshots) {
    const list = byAgent.get(snap.profile.agentType) ?? [];
    list.push(snap);
    byAgent.set(snap.profile.agentType, list);
  }

  const out: RuntimeCapability[] = [];
  for (const [agentType, snaps] of byAgent.entries()) {
    let proj: { maxConcurrency: number; availableConcurrency: number; health: RuntimeHealth } | null = null;
    if (policy.getEffectiveCapacity) {
      try { proj = policy.getEffectiveCapacity(snapshots, nowMs, agentType); } catch { proj = null; }
      if (
        proj &&
        (typeof proj.maxConcurrency !== 'number' ||
          !Number.isFinite(proj.maxConcurrency) ||
          typeof proj.availableConcurrency !== 'number' ||
          !Number.isFinite(proj.availableConcurrency) ||
          !VALID_RUNTIME_HEALTH.has(proj.health))
      ) {
        proj = null;
      }
    }
    if (!proj) {
      const enabled = snaps.filter((s) => s.profile.enabled);
      const nonHalted = enabled.filter((s) => s.state !== 'halted_fatal' && s.state !== 'auth_required');
      const active = nonHalted.filter((s) => s.state === 'active');
      proj = {
        maxConcurrency: nonHalted.reduce((acc, s) => acc + s.profile.maxConcurrency, 0),
        availableConcurrency: active.reduce((acc, s) => acc + s.available, 0),
        health: active.length === 0 ? 'unavailable' : active.length < enabled.length ? 'degraded' : 'healthy',
      };
    }
    const maxConcurrency = Math.max(0, Math.floor(proj.maxConcurrency));
    const availableConcurrency = Math.max(0, Math.min(maxConcurrency, Math.floor(proj.availableConcurrency)));
    out.push({ agentType, maxConcurrency, availableConcurrency, health: proj.health });
  }
  return out;
}
