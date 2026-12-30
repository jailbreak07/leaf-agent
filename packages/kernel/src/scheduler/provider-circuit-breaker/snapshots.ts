import { DEFAULT_PROVIDER_CIRCUIT_KEY, normalizeProviderCircuitKey } from '../engine-health.ts';
import { countActiveFailuresReadOnly, pruneFailures } from './state-helpers.ts';
import type {
  ProviderCircuitRuntimeContext,
  ProviderCircuitSnapshot,
  ProviderCircuitState,
} from './types.ts';

export function clearCircuitAffectedActor(
  ctx: ProviderCircuitRuntimeContext,
  actorId: string,
): boolean {
  let removed = false;
  for (const entry of ctx.circuits.values()) {
    if (entry.affectedActors.delete(actorId)) removed = true;
    entry.blockedWaiters.delete(actorId);
  }
  return removed;
}

export function isCircuitActorAffected(
  ctx: ProviderCircuitRuntimeContext,
  actorId: string,
): boolean {
  for (const entry of ctx.circuits.values()) {
    if (entry.affectedActors.has(actorId)) return true;
  }
  return false;
}

export function isProviderCircuitOpen(
  ctx: ProviderCircuitRuntimeContext,
  now: number,
  rawProvider?: string,
): boolean {
  if (rawProvider !== undefined) {
    const provider = normalizeProviderCircuitKey(rawProvider);
    const entry = ctx.circuits.get(provider);
    return Boolean(entry && entry.state === 'open' && entry.openUntil > now);
  }
  for (const entry of ctx.circuits.values()) {
    if (entry.state === 'open' && entry.openUntil > now) return true;
  }
  return false;
}

export function getTotalCircuitFailuresInWindow(
  ctx: ProviderCircuitRuntimeContext,
  now: number,
): number {
  let total = 0;
  for (const entry of ctx.circuits.values()) {
    total += pruneFailures(entry, ctx.config.windowMs, now);
  }
  return total;
}

export function getProviderCircuitSnapshot(
  ctx: ProviderCircuitRuntimeContext,
  rawProvider: string = DEFAULT_PROVIDER_CIRCUIT_KEY,
  now: number = Date.now(),
): ProviderCircuitSnapshot {
  const provider = normalizeProviderCircuitKey(rawProvider);
  const entry = ctx.circuits.get(provider);
  if (!entry) {
    return {
      provider,
      state: 'closed',
      failuresInWindow: 0,
      consecutiveOpens: 0,
      openUntil: null,
      retryAfterMs: 0,
      probeActorId: null,
      probeTurnId: null,
      probeStartedAt: null,
      lastReason: null,
      lastTrippedAt: null,
      lastRecoveredAt: null,
      totalTrips: 0,
    };
  }
  const effectiveState: ProviderCircuitState =
    entry.state === 'open' && entry.openUntil <= now ? 'half_open' : entry.state;
  const isOpenNow = effectiveState === 'open' && entry.openUntil > now;
  const probeTimedOut =
    effectiveState === 'half_open' &&
    entry.probeActorId !== null &&
    entry.probeStartedAt !== null &&
    now - entry.probeStartedAt >= ctx.config.probeTimeoutMs;
  const probeActorId = effectiveState === 'half_open' && !probeTimedOut ? entry.probeActorId : null;
  const probeTurnId = probeActorId ? entry.probeTurnId : null;
  const probeStartedAt = probeActorId ? entry.probeStartedAt : null;
  return {
    provider: entry.provider,
    state: effectiveState,
    failuresInWindow: countActiveFailuresReadOnly(entry, ctx.config.windowMs, now),
    consecutiveOpens: entry.consecutiveOpens,
    openUntil: isOpenNow ? entry.openUntil : null,
    retryAfterMs: isOpenNow ? Math.max(0, entry.openUntil - now) : 0,
    probeActorId,
    probeTurnId,
    probeStartedAt,
    lastReason: entry.lastReason,
    lastTrippedAt: entry.lastTrippedAt,
    lastRecoveredAt: entry.lastRecoveredAt,
    totalTrips: entry.totalTrips,
  };
}

export function listProviderCircuitSnapshots(
  ctx: ProviderCircuitRuntimeContext,
  now: number,
): ProviderCircuitSnapshot[] {
  return [...ctx.circuits.keys()]
    .sort()
    .map((provider) => getProviderCircuitSnapshot(ctx, provider, now));
}

export function listOpenCircuitProviders(
  ctx: ProviderCircuitRuntimeContext,
  now: number,
): string[] {
  const out: string[] = [];
  for (const entry of ctx.circuits.values()) {
    if (entry.state === 'open' && entry.openUntil > now) {
      out.push(entry.provider);
    }
  }
  return out.sort();
}

export function listHalfOpenCircuitProviders(
  ctx: ProviderCircuitRuntimeContext,
  now: number,
): string[] {
  const out: string[] = [];
  for (const entry of ctx.circuits.values()) {
    if (entry.state === 'half_open' || (entry.state === 'open' && entry.openUntil <= now)) {
      out.push(entry.provider);
    }
  }
  return out.sort();
}

export function toProviderCircuitSnapshotMap(
  ctx: ProviderCircuitRuntimeContext,
  now: number,
): Record<string, ProviderCircuitSnapshot> {
  const out: Record<string, ProviderCircuitSnapshot> = {};
  for (const snap of listProviderCircuitSnapshots(ctx, now)) {
    out[snap.provider] = snap;
  }
  return out;
}
