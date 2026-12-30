import { normalizeProviderCircuitKey } from '../engine-health.ts';
import {
  MAX_BLOCKED_WAITERS_PER_PROVIDER,
  MAX_TIMEOUT_MS,
  type InternalProviderCircuit,
  type ProviderCircuitConfig,
  type ProviderCircuitProbeIdentity,
  type ProviderCircuitRuntimeContext,
  type ProviderCircuitWaitersReleasedNotification,
} from './types.ts';

export function getOrCreateCircuit(
  ctx: ProviderCircuitRuntimeContext,
  rawProvider: string,
): InternalProviderCircuit {
  const provider = normalizeProviderCircuitKey(rawProvider);
  let entry = ctx.circuits.get(provider);
  if (!entry) {
    entry = {
      provider,
      state: 'closed',
      failures: [],
      affectedActors: new Map(),
      blockedWaiters: new Set(),
      openUntil: 0,
      consecutiveOpens: 0,
      probeActorId: null,
      probeTurnId: null,
      probeLeaseEpoch: null,
      probeStartedAt: null,
      lastReason: null,
      lastTrippedAt: null,
      lastRecoveredAt: null,
      totalTrips: 0,
      recoveryTimer: null,
    };
    ctx.circuits.set(provider, entry);
  }
  return entry;
}

export function pruneFailures(
  entry: InternalProviderCircuit,
  windowMs: number,
  now: number,
): number {
  const cutoff = now - windowMs;
  while (entry.failures.length > 0 && entry.failures[0]!.ts < cutoff) {
    entry.failures.shift();
  }
  return entry.failures.length;
}

export function countActiveFailuresReadOnly(
  entry: InternalProviderCircuit | undefined,
  windowMs: number,
  now: number,
): number {
  if (!entry) return 0;
  const cutoff = now - windowMs;
  let count = 0;
  for (const ev of entry.failures) {
    if (ev.ts >= cutoff) count += 1;
  }
  return count;
}

export function computeBackoffPauseMs(
  config: ProviderCircuitConfig,
  consecutiveOpens: number,
): number {
  const exp = Math.max(0, consecutiveOpens - 1);
  const raw = config.basePauseMs * 2 ** Math.min(exp, 20);
  return Math.min(config.maxPauseMs, Math.max(config.basePauseMs, Math.floor(raw)));
}

export function clearRecoveryTimer(entry: InternalProviderCircuit): void {
  if (entry.recoveryTimer) {
    clearTimeout(entry.recoveryTimer);
    entry.recoveryTimer = null;
  }
}

export function clearProbeFields(entry: InternalProviderCircuit): void {
  entry.probeActorId = null;
  entry.probeTurnId = null;
  entry.probeLeaseEpoch = null;
  entry.probeStartedAt = null;
}

export function matchesActiveProbe(
  entry: InternalProviderCircuit,
  probe?: ProviderCircuitProbeIdentity,
): boolean {
  return Boolean(
    probe &&
      entry.state === 'half_open' &&
      entry.probeActorId !== null &&
      entry.probeTurnId !== null &&
      entry.probeLeaseEpoch !== null &&
      entry.probeActorId === probe.actorId &&
      entry.probeTurnId === probe.turnId &&
      entry.probeLeaseEpoch === probe.leaseEpoch,
  );
}

export function expireStaleProbeIfNeeded(
  entry: InternalProviderCircuit,
  probeTimeoutMs: number,
  now: number,
): void {
  if (
    entry.state === 'half_open' &&
    entry.probeActorId !== null &&
    entry.probeStartedAt !== null &&
    now - entry.probeStartedAt >= probeTimeoutMs
  ) {
    clearProbeFields(entry);
  }
}

export function recordBlockedWaiter(entry: InternalProviderCircuit, actorId: string): void {
  const trimmed = actorId.trim();
  if (!trimmed) return;
  if (entry.blockedWaiters.has(trimmed)) return;
  if (entry.blockedWaiters.size >= MAX_BLOCKED_WAITERS_PER_PROVIDER) {
    const oldest = entry.blockedWaiters.values().next().value;
    if (oldest !== undefined) entry.blockedWaiters.delete(oldest);
  }
  entry.blockedWaiters.add(trimmed);
}

export function emitWaitersReleased(
  ctx: ProviderCircuitRuntimeContext,
  entry: InternalProviderCircuit,
  circuitState: 'half_open' | 'closed',
  reason: ProviderCircuitWaitersReleasedNotification['reason'],
  releasedAt: number,
  excludeActorId?: string,
): void {
  if (entry.blockedWaiters.size === 0) return;
  const waiterActorIds: string[] = [];
  for (const id of entry.blockedWaiters) {
    if (excludeActorId && id === excludeActorId) continue;
    waiterActorIds.push(id);
  }
  entry.blockedWaiters.clear();
  if (waiterActorIds.length === 0) return;
  ctx.onCircuitWaitersReleased?.({
    provider: entry.provider,
    circuitState,
    waiterActorIds,
    releasedAt,
    reason,
  });
}

export function drainAffectedActors(
  entry: InternalProviderCircuit,
): Array<{ actorId: string; actorResumeGen: number }> {
  const drained: Array<{ actorId: string; actorResumeGen: number }> = [];
  for (const [actorId, actorResumeGen] of entry.affectedActors.entries()) {
    drained.push({ actorId, actorResumeGen });
  }
  entry.affectedActors.clear();
  return drained;
}

export function recordAffectedActor(
  ctx: ProviderCircuitRuntimeContext,
  entry: InternalProviderCircuit,
  actorId: string,
  actorResumeGen: number,
): void {
  const currentResumeGen = ctx.getActorResumeGen(actorId);
  if (currentResumeGen <= actorResumeGen) {
    const prev = entry.affectedActors.get(actorId);
    if (prev === undefined || actorResumeGen > prev) {
      entry.affectedActors.set(actorId, actorResumeGen);
    }
  }
}

export function transitionOpenToHalfOpen(
  ctx: ProviderCircuitRuntimeContext,
  entry: InternalProviderCircuit,
  now: number,
): void {
  clearRecoveryTimer(entry);
  if (entry.state !== 'open') return;
  entry.state = 'half_open';
  entry.openUntil = 0;
  entry.failures.length = 0;
  clearProbeFields(entry);
  const affectedActorEntries = drainAffectedActors(entry);
  ctx.logStream.write(
    `${JSON.stringify({
      event: 'kernel.provider.circuit_half_open',
      ts: now,
      provider: entry.provider,
      consecutiveOpens: entry.consecutiveOpens,
    })}\n`,
  );
  ctx.onCircuitRecovered?.({
    provider: entry.provider,
    circuitState: 'half_open',
    affectedActorEntries,
    recoveredAt: now,
    reason: 'cooldown_expired',
  });
  emitWaitersReleased(ctx, entry, 'half_open', 'cooldown_expired', now);
}

export function scheduleRecoveryTimer(
  ctx: ProviderCircuitRuntimeContext,
  entry: InternalProviderCircuit,
  delayMs: number,
): void {
  clearRecoveryTimer(entry);
  if (ctx.isClosed()) return;
  const safeDelay = Number.isFinite(delayMs) ? Math.max(1, delayMs) : ctx.config.basePauseMs;
  const targetAt = Date.now() + safeDelay;
  const armStep = () => {
    if (ctx.isClosed()) return;
    const now = Date.now();
    const target = Math.max(targetAt, entry.openUntil);
    const remaining = target - now;
    const clamped = Math.min(Math.max(1, remaining), MAX_TIMEOUT_MS);
    entry.recoveryTimer = setTimeout(() => {
      entry.recoveryTimer = null;
      if (ctx.isClosed() || entry.state !== 'open') return;
      const firedAt = Date.now();
      if (firedAt < entry.openUntil || firedAt < targetAt) {
        armStep();
        return;
      }
      transitionOpenToHalfOpen(ctx, entry, firedAt);
    }, clamped);
    entry.recoveryTimer.unref();
  };
  armStep();
}
