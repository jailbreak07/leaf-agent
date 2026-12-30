import type { WorktreeLeaseDbRow } from '../node-registry-helpers.ts';
import {
  DEFAULT_SYSTEM_WAKE_CLOCK_JUMP_THRESHOLD_MS,
  type LeaseStoreContext,
} from './statements.ts';

const LIVE_WALL_CLOCK_TOLERANCE_MS = 5_000;
const NATIVE_DATE_NOW = Date.now;

export interface SystemWakeClockState {
  lastLiveWallClockAt: number | null;
  lastLiveMonotonicNs: bigint | null;
}

export function extendLeasesForSystemWake(
  ctx: LeaseStoreContext,
  sleepMs: number,
  now: number = Date.now(),
): { extendedLeaseIds: string[]; graceUntil: number } {
  const cleanSleepMs = Number.isFinite(sleepMs) ? Math.max(0, Math.floor(sleepMs)) : 0;
  const graceUntil = now + ctx.waitingNodeGraceMs;
  if (cleanSleepMs <= 0) {
    return { extendedLeaseIds: [], graceUntil };
  }
  return ctx.db.inTransaction(() => {
    const preSleepCutoff = now - cleanSleepMs;
    const candidates = ctx.stmts.selectWakeExtendableLeases.all(preSleepCutoff) as unknown as WorktreeLeaseDbRow[];
    const extendedLeaseIds: string[] = [];
    for (const row of candidates) {
      const currentExpiresAt = Number(row.expires_at);
      const nextExpiresAt = Math.min(
        now + ctx.maxLeaseTtlMs,
        Math.max(currentExpiresAt + cleanSleepMs, graceUntil),
      );
      if (nextExpiresAt <= currentExpiresAt) continue;
      ctx.stmts.extendLeaseExpiry.run(nextExpiresAt, row.lease_id);
      ctx.db.appendSyncAction(
        'worktree_lease',
        row.lease_id,
        'upsert',
        {
          leaseId: row.lease_id,
          nodeId: row.node_id,
          actorId: row.actor_id,
          ...(row.turn_id ? { turnId: row.turn_id } : {}),
          leaseEpoch: Number(row.lease_epoch),
          worktreePath: row.worktree_path,
          status: row.status,
          expiresAt: nextExpiresAt,
        },
        now,
      );
      extendedLeaseIds.push(row.lease_id);
    }
    return { extendedLeaseIds, graceUntil };
  });
}

export function maybeCompensateSystemWake(
  ctx: LeaseStoreContext,
  state: SystemWakeClockState,
  now: number,
): number {
  if (Date.now !== NATIVE_DATE_NOW) return 0;
  const wallNow = NATIVE_DATE_NOW();
  if (!Number.isFinite(now) || Math.abs(now - wallNow) > LIVE_WALL_CLOCK_TOLERANCE_MS) {
    return 0;
  }
  const monoNow = process.hrtime.bigint();
  if (state.lastLiveWallClockAt !== null && state.lastLiveMonotonicNs !== null) {
    const wallDeltaMs = now - state.lastLiveWallClockAt;
    const monoDeltaMs = Math.max(0, Number(monoNow - state.lastLiveMonotonicNs) / 1_000_000);
    state.lastLiveWallClockAt = now;
    state.lastLiveMonotonicNs = monoNow;
    const sleepDeltaMs = Math.floor(wallDeltaMs - monoDeltaMs);
    if (sleepDeltaMs >= DEFAULT_SYSTEM_WAKE_CLOCK_JUMP_THRESHOLD_MS) {
      extendLeasesForSystemWake(ctx, sleepDeltaMs, now);
      return sleepDeltaMs;
    }
    return 0;
  }
  state.lastLiveWallClockAt = now;
  state.lastLiveMonotonicNs = monoNow;
  return 0;
}
