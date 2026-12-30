import type { HeartbeatTurnResult } from '../../kernel/src/index.ts';
import type { BoundaryClient } from './boundary-client.ts';

export interface TurnHeartbeatClock {
  wallNow: () => number;
  monotonicNow: () => number;
}

const SLEEP_JUMP_DETECTION_THRESHOLD_MS = 1_000;

const DEFAULT_TURN_HEARTBEAT_CLOCK: TurnHeartbeatClock = {
  wallNow: () => Date.now(),
  monotonicNow: () => Number(process.hrtime.bigint() / 1_000_000n),
};

// Run on the turn's own event loop so a frozen Runner cannot retain its lease.
export function startTurnHeartbeat(
  client: BoundaryClient,
  lease: { actorId: string; turnId: string; leaseEpoch: number; leaseTtlMs: number; leaseExpiresAt?: number },
  onLeaseLost: (reason: string) => void,
  clock: TurnHeartbeatClock = DEFAULT_TURN_HEARTBEAT_CLOCK,
): () => void {
  const { actorId, turnId, leaseEpoch, leaseTtlMs } = lease;
  const maxInterval = 3 * 60_000;
  const interval = leaseTtlMs > 0 ? Math.max(1, Math.min(maxInterval, Math.floor(leaseTtlMs / 3))) : maxInterval;
  let stopped = false;
  let pending = false;
  let lastWallNow = clock.wallNow();
  let lastMonotonicNow = clock.monotonicNow();
  // The Kernel's lease timer is authoritative, but a heartbeat RPC can be delayed
  // behind a wedged socket. Keep an independent local deadline so a stale runner
  // cannot continue mutating its worktree after the Kernel may have re-dispatched
  // the turn. Successful heartbeats replace this deadline with the Kernel's exact
  // expiry, while transient RPC failures leave the existing deadline untouched.
  let localLeaseExpiresAt =
    typeof lease.leaseExpiresAt === 'number' && Number.isFinite(lease.leaseExpiresAt)
      ? lease.leaseExpiresAt
      : leaseTtlMs > 0
        ? lastWallNow + leaseTtlMs
        : undefined;
  let hardDeadlineTimer: ReturnType<typeof setTimeout> | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    if (timer !== undefined) clearInterval(timer);
    if (hardDeadlineTimer !== undefined) clearTimeout(hardDeadlineTimer);
  };
  const cutOffAtLeaseDeadline = () => {
    if (stopped) return;
    stop();
    onLeaseLost('turn_heartbeat:lease_expired');
  };
  const observeClock = (): boolean => {
    const wallNow = clock.wallNow();
    const monotonicNow = clock.monotonicNow();
    const wallDelta = wallNow - lastWallNow;
    const monotonicDelta = Math.max(0, monotonicNow - lastMonotonicNow);
    lastWallNow = wallNow;
    lastMonotonicNow = monotonicNow;
    if (
      localLeaseExpiresAt !== undefined &&
      wallDelta > SLEEP_JUMP_DETECTION_THRESHOLD_MS &&
      wallDelta > monotonicDelta + SLEEP_JUMP_DETECTION_THRESHOLD_MS
    ) {
      // Date.now() includes suspend time while the runner's monotonic clock may
      // pause with the process. Preserve the awake-time lease and give one full
      // heartbeat interval for the first post-wake RPC to renew it.
      const sleepGap = wallDelta - monotonicDelta;
      localLeaseExpiresAt = Math.max(localLeaseExpiresAt + sleepGap, wallNow + interval);
      return true;
    }
    return false;
  };
  const armHardDeadline = () => {
    if (stopped || localLeaseExpiresAt === undefined) return;
    if (hardDeadlineTimer !== undefined) clearTimeout(hardDeadlineTimer);
    const remainingMs = localLeaseExpiresAt - clock.wallNow();
    if (remainingMs <= 0) {
      if (observeClock()) {
        armHardDeadline();
        return;
      }
      cutOffAtLeaseDeadline();
      return;
    }
    hardDeadlineTimer = setTimeout(() => {
      if (stopped) return;
      if (observeClock()) {
        armHardDeadline();
        return;
      }
      if (localLeaseExpiresAt !== undefined && clock.wallNow() < localLeaseExpiresAt) {
        armHardDeadline();
        return;
      }
      cutOffAtLeaseDeadline();
    }, remainingMs);
    hardDeadlineTimer.unref();
  };
  armHardDeadline();
  if (stopped) return stop;
  timer = setInterval(async () => {
    if (stopped || pending) return;
    const wokeFromSleep = observeClock();
    if (wokeFromSleep) armHardDeadline();
    pending = true;
    try {
      const result = await client.request<HeartbeatTurnResult>(
        { op: 'turn.heartbeat', actorId, turnId, leaseEpoch },
        { timeoutMs: Math.min(interval, 10_000) },
      );
      if (!stopped && !result.ok) {
        stop();
        onLeaseLost(`turn_heartbeat:${result.reason}`);
      } else if (!stopped && result.ok) {
        const responseExpiry =
          typeof result.leaseExpiresAt === 'number' && Number.isFinite(result.leaseExpiresAt)
            ? result.leaseExpiresAt
            : typeof result.leaseTtlMs === 'number' && Number.isFinite(result.leaseTtlMs) && result.leaseTtlMs > 0
              ? clock.wallNow() + result.leaseTtlMs
              : localLeaseExpiresAt !== undefined && leaseTtlMs > 0
                ? clock.wallNow() + leaseTtlMs
                : undefined;
        // A delayed success cannot resurrect a lease that crossed its local
        // cutoff while the request was in flight.
        if (responseExpiry === undefined || responseExpiry <= clock.wallNow()) {
          cutOffAtLeaseDeadline();
        } else {
          localLeaseExpiresAt = responseExpiry;
          armHardDeadline();
        }
      }
    } catch (error) {
      // A transient RPC failure doesn't establish loss of ownership. Retry on the next tick.
      if (!stopped) {
        if (localLeaseExpiresAt !== undefined && clock.wallNow() >= localLeaseExpiresAt) {
          cutOffAtLeaseDeadline();
        } else {
          process.stderr.write(`[runner.turn-heartbeat] ${actorId}/${turnId}: ${String(error)}\n`);
        }
      }
    } finally {
      pending = false;
    }
  }, interval);
  timer.unref();
  return stop;
}
