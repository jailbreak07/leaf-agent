import { normalizeProviderCircuitKey } from '../engine-health.ts';
import { getProviderCircuitSnapshot } from './snapshots.ts';
import {
  clearProbeFields,
  clearRecoveryTimer,
  computeBackoffPauseMs,
  countActiveFailuresReadOnly,
  drainAffectedActors,
  emitWaitersReleased,
  getOrCreateCircuit,
  matchesActiveProbe,
  pruneFailures,
  recordAffectedActor,
  scheduleRecoveryTimer,
  transitionOpenToHalfOpen,
} from './state-helpers.ts';
import type {
  ProviderCircuitFailureOutcome,
  ProviderCircuitFailurePreview,
  ProviderCircuitProbeIdentity,
  ProviderCircuitRuntimeContext,
} from './types.ts';

/**
 * Pure read-only preview of `recordFailure` so `GroupCommitQueue` Pass 1 rollbacks never
 * mutate per-provider failure windows or double-count failures.
 */
export function previewProviderCircuitFailure(
  ctx: ProviderCircuitRuntimeContext,
  rawProvider: string,
  countsForCb: boolean,
  now: number,
  probe?: ProviderCircuitProbeIdentity,
): ProviderCircuitFailurePreview {
  const provider = normalizeProviderCircuitKey(rawProvider);
  const entry = ctx.circuits.get(provider);
  const activeFailures = countActiveFailuresReadOnly(entry, ctx.config.windowMs, now);

  const halfOpenPreview: ProviderCircuitFailurePreview = {
    provider,
    state: 'half_open',
    providerCircuitOpen: false,
    failuresInWindow: 0,
    retryAfterMs: 0,
  };

  if (entry && entry.state === 'open') {
    if (entry.openUntil > now) {
      return {
        provider,
        state: 'open',
        providerCircuitOpen: true,
        failuresInWindow: countsForCb ? activeFailures + 1 : activeFailures,
        retryAfterMs: Math.max(0, entry.openUntil - now),
      };
    }
    // Cooldown expired: late pre-open failure never re-opens without an active probe.
    return halfOpenPreview;
  }

  if (entry && entry.state === 'half_open') {
    if (countsForCb && matchesActiveProbe(entry, probe)) {
      const nextPause = computeBackoffPauseMs(ctx.config, entry.consecutiveOpens + 1);
      return {
        provider,
        state: 'open',
        providerCircuitOpen: true,
        failuresInWindow: 1,
        retryAfterMs: nextPause,
      };
    }
    return halfOpenPreview;
  }

  const failuresInWindow = countsForCb ? activeFailures + 1 : activeFailures;
  const tripsCircuit = countsForCb && failuresInWindow >= ctx.config.threshold;
  return {
    provider,
    state: tripsCircuit ? 'open' : 'closed',
    providerCircuitOpen: tripsCircuit,
    failuresInWindow,
    retryAfterMs: tripsCircuit ? ctx.config.basePauseMs : 0,
  };
}

/**
 * Record an eligible provider-outage failure for `rawProvider`.
 * - In `closed`: increments sliding window and opens at `threshold` with `basePauseMs`.
 * - In `open` (cooldown active): preserves existing `openUntil` (late in-flight failures never extend an open window).
 * - In `open` (cooldown expired): lazily enters `half_open` WITHOUT re-opening or escalating backoff
 *   from a late pre-open failure.
 * - In `half_open`: strictly fenced by full active probe identity `(actorId, turnId, leaseEpoch)`;
 *   ONLY the active probe's failure re-opens with capped exponential backoff (`consecutiveOpens + 1`),
 *   while late/non-probe failures NEVER wipe the active probe or escalate backoff.
 */
export function recordProviderCircuitFailure(
  ctx: ProviderCircuitRuntimeContext,
  rawProvider: string,
  actorId: string,
  reason: string,
  actorResumeGen: number,
  now: number,
  opts?: { probe?: ProviderCircuitProbeIdentity; halfOpenProbeOnly?: boolean },
): ProviderCircuitFailureOutcome {
  if (opts?.halfOpenProbeOnly) {
    const provider = normalizeProviderCircuitKey(rawProvider);
    const existing = ctx.circuits.get(provider);
    if (!existing || existing.state !== 'half_open' || !matchesActiveProbe(existing, opts.probe)) {
      const snap = getProviderCircuitSnapshot(ctx, provider, now);
      return {
        provider: snap.provider,
        state: snap.state,
        providerCircuitOpen: snap.state === 'open' && snap.retryAfterMs > 0,
        tripped: false,
        failuresInWindow: snap.failuresInWindow,
        retryAfterMs: snap.retryAfterMs,
        consecutiveOpens: snap.consecutiveOpens,
      };
    }
  }

  const entry = getOrCreateCircuit(ctx, rawProvider);

  if (entry.state === 'open') {
    if (entry.openUntil <= now) {
      // Cooldown expired: transition to half_open, do NOT treat a late pre-open failure as a failed probe.
      transitionOpenToHalfOpen(ctx, entry, now);
      return {
        provider: entry.provider,
        state: 'half_open',
        providerCircuitOpen: false,
        tripped: false,
        failuresInWindow: 0,
        retryAfterMs: 0,
        consecutiveOpens: entry.consecutiveOpens,
      };
    }
    entry.failures.push({ ts: now, actorId, actorResumeGen });
    const failuresInWindow = pruneFailures(entry, ctx.config.windowMs, now);
    recordAffectedActor(ctx, entry, actorId, actorResumeGen);
    return {
      provider: entry.provider,
      state: 'open',
      providerCircuitOpen: true,
      tripped: false,
      failuresInWindow,
      retryAfterMs: Math.max(0, entry.openUntil - now),
      consecutiveOpens: entry.consecutiveOpens,
    };
  }

  if (entry.state === 'half_open') {
    if (!matchesActiveProbe(entry, opts?.probe)) {
      return {
        provider: entry.provider,
        state: 'half_open',
        providerCircuitOpen: false,
        tripped: false,
        failuresInWindow: 0,
        retryAfterMs: 0,
        consecutiveOpens: entry.consecutiveOpens,
      };
    }
    entry.state = 'open';
    entry.consecutiveOpens += 1;
    const pauseMs = computeBackoffPauseMs(ctx.config, entry.consecutiveOpens);
    entry.openUntil = now + pauseMs;
    entry.lastReason = reason;
    entry.lastTrippedAt = now;
    entry.totalTrips += 1;
    clearProbeFields(entry);
    entry.blockedWaiters.clear();
    entry.failures = [{ ts: now, actorId, actorResumeGen }];
    recordAffectedActor(ctx, entry, actorId, actorResumeGen);
    scheduleRecoveryTimer(ctx, entry, pauseMs);
    ctx.logStream.write(
      `${JSON.stringify({
        event: 'kernel.provider.circuit_open',
        ts: now,
        provider: entry.provider,
        state: 'open',
        fromHalfOpen: true,
        consecutiveOpens: entry.consecutiveOpens,
        failuresInWindow: 1,
        windowMs: ctx.config.windowMs,
        pauseMs,
        triggerActorId: actorId,
        reason,
      })}\n`,
    );
    return {
      provider: entry.provider,
      state: 'open',
      providerCircuitOpen: true,
      tripped: true,
      failuresInWindow: 1,
      retryAfterMs: pauseMs,
      consecutiveOpens: entry.consecutiveOpens,
    };
  }

  // State is 'closed'
  entry.failures.push({ ts: now, actorId, actorResumeGen });
  const failuresInWindow = pruneFailures(entry, ctx.config.windowMs, now);
  if (failuresInWindow >= ctx.config.threshold) {
    entry.state = 'open';
    entry.consecutiveOpens = 1;
    const pauseMs = computeBackoffPauseMs(ctx.config, 1);
    entry.openUntil = now + pauseMs;
    entry.lastReason = reason;
    entry.lastTrippedAt = now;
    entry.totalTrips += 1;
    clearProbeFields(entry);
    for (const ev of entry.failures) {
      recordAffectedActor(ctx, entry, ev.actorId, ev.actorResumeGen);
    }
    scheduleRecoveryTimer(ctx, entry, pauseMs);
    ctx.logStream.write(
      `${JSON.stringify({
        event: 'kernel.provider.circuit_open',
        ts: now,
        provider: entry.provider,
        state: 'open',
        consecutiveOpens: entry.consecutiveOpens,
        failuresInWindow,
        windowMs: ctx.config.windowMs,
        pauseMs,
        triggerActorId: actorId,
        reason,
      })}\n`,
    );
    return {
      provider: entry.provider,
      state: 'open',
      providerCircuitOpen: true,
      tripped: true,
      failuresInWindow,
      retryAfterMs: pauseMs,
      consecutiveOpens: entry.consecutiveOpens,
    };
  }

  return {
    provider: entry.provider,
    state: 'closed',
    providerCircuitOpen: false,
    tripped: false,
    failuresInWindow,
    retryAfterMs: 0,
    consecutiveOpens: entry.consecutiveOpens,
  };
}

/** Reset a single provider's circuit back to `closed` (leaves all other providers untouched). */
export function resetProviderCircuit(
  ctx: ProviderCircuitRuntimeContext,
  rawProvider: string,
  now: number,
  excludeActorId?: string,
): boolean {
  const provider = normalizeProviderCircuitKey(rawProvider);
  const entry = ctx.circuits.get(provider);
  if (!entry) return false;
  clearRecoveryTimer(entry);
  const hadState =
    entry.state !== 'closed' ||
    entry.openUntil > 0 ||
    entry.affectedActors.size > 0 ||
    entry.blockedWaiters.size > 0 ||
    entry.failures.length > 0;
  entry.state = 'closed';
  entry.openUntil = 0;
  entry.consecutiveOpens = 0;
  entry.failures.length = 0;
  clearProbeFields(entry);
  const affectedActorEntries = drainAffectedActors(entry);
  if (!hadState) return false;
  entry.lastRecoveredAt = now;
  ctx.onCircuitRecovered?.({
    provider: entry.provider,
    circuitState: 'closed',
    affectedActorEntries,
    recoveredAt: now,
    reason: 'manual_reset',
    excludeActorId,
  });
  emitWaitersReleased(ctx, entry, 'closed', 'manual_reset', now, excludeActorId);
  return true;
}
