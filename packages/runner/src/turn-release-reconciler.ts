// Bounded-concurrency, single-timer background release reconciler for shared BoundaryClient transports.
// Invariant: NEVER evict or abandon an unresolved owned lease due to queue capacity;
// bound only concurrent in-flight `releaseTurn` RPCs and drive all pending obligations fairly
// on one shared `.unref()` timer until confirmed release/non-ownership, disconnect, or shutdown.

import { ProtocolError, type BoundaryClient } from './boundary-client.ts';

export const DEFAULT_RELEASE_RETRY_BACKOFF_MS = [50, 200, 500, 1000, 2000] as const;
export const DEFAULT_RELEASE_RECONCILE_INTERVAL_MS = 5_000;
export const DEFAULT_MAX_CONCURRENT_TURN_RELEASES = 16;
export const DEFAULT_RELEASE_ATTEMPT_TIMEOUT_MS = 15_000;

export interface TurnReleaseOptions {
  readonly outcome: 'released' | 'failed' | 'interrupted';
  readonly failureReason?: string;
}

export interface TurnReleaseObligation extends Partial<TurnReleaseOptions> {
  readonly actorId: string;
  readonly turnId: string;
  readonly leaseEpoch?: number;
}

export interface TurnReleaseReconcilerOptions {
  readonly client: Pick<BoundaryClient, 'releaseTurn' | 'isConnected'>;
  readonly isClosed?: () => boolean;
  readonly backoffMs?: readonly number[];
  readonly reconcileIntervalMs?: number;
  readonly maxConcurrency?: number;
  readonly attemptTimeoutMs?: number;
  readonly onSlowReconcile?: (info: {
    actorId: string;
    turnId: string;
    leaseEpoch?: number;
    attempts: number;
    reconcileIntervalMs: number;
  }) => void;
  readonly onRecovered?: (info: {
    actorId: string;
    turnId: string;
    leaseEpoch?: number;
    released: boolean;
    attempts: number;
  }) => void;
  readonly onDrained?: () => void;
}

interface PendingReleaseEntry {
  readonly key: string;
  readonly actorId: string;
  readonly turnId: string;
  readonly leaseEpoch: number | undefined;
  readonly releaseOpts: TurnReleaseOptions | undefined;
  attempts: number;
  nextDueAtMs: number;
  inFlight: boolean;
  enteredSlowReconcile: boolean;
}

/**
 * Validates that a resolved `turn.release` response proves this execution lease is no longer owned:
 * - `released === true`: lease was just released by Kernel.
 * - `released === false` with `reason === 'not_active' | 'not_owned'` (or legacy Kernel with valid identity):
 *   lease had already ended / been superseded.
 * - `released === false` with `invalid_identity` or unknown transient reason: NOT confirmed!
 */
export function isTurnReleaseConfirmed(
  res: { released?: boolean; reason?: string } | null | undefined,
  turnId: string | undefined,
  leaseEpoch: number | undefined,
): boolean {
  if (!res || typeof res !== 'object') return false;
  if (res.released === true) return true;
  if (res.released !== false) return false;
  if (res.reason === 'not_active' || res.reason === 'not_owned') return true;
  if (res.reason !== undefined) return false;
  return Boolean(
    typeof turnId === 'string' &&
      turnId.trim().length > 0 &&
      typeof leaseEpoch === 'number' &&
      Number.isInteger(leaseEpoch) &&
      leaseEpoch > 0,
  );
}

export class TurnReleaseReconciler {
  private readonly client: Pick<BoundaryClient, 'releaseTurn' | 'isConnected'>;
  private readonly isClosed: () => boolean;
  private readonly backoffMs: readonly number[];
  private readonly reconcileIntervalMs: number;
  private readonly concurrencyLimit: number;
  private readonly attemptTimeoutMs: number;
  private readonly onSlowReconcile: TurnReleaseReconcilerOptions['onSlowReconcile'];
  private readonly onRecovered: TurnReleaseReconcilerOptions['onRecovered'];
  private readonly onDrained: TurnReleaseReconcilerOptions['onDrained'];

  private readonly entries = new Map<string, PendingReleaseEntry>();
  private readonly attemptTimers = new Set<ReturnType<typeof setTimeout>>();
  private inFlightCount = 0;
  private generation = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private timerDueAtMs = Number.POSITIVE_INFINITY;

  constructor(opts: TurnReleaseReconcilerOptions) {
    this.client = opts.client;
    this.isClosed = opts.isClosed ?? (() => false);
    this.backoffMs =
      opts.backoffMs && opts.backoffMs.length > 0
        ? [...opts.backoffMs]
        : DEFAULT_RELEASE_RETRY_BACKOFF_MS;
    this.reconcileIntervalMs = Math.max(
      10,
      Math.floor(opts.reconcileIntervalMs ?? DEFAULT_RELEASE_RECONCILE_INTERVAL_MS),
    );
    this.concurrencyLimit = Math.max(
      1,
      Math.floor(opts.maxConcurrency ?? DEFAULT_MAX_CONCURRENT_TURN_RELEASES),
    );
    this.attemptTimeoutMs =
      opts.attemptTimeoutMs !== undefined &&
      Number.isFinite(opts.attemptTimeoutMs) &&
      opts.attemptTimeoutMs > 0
        ? Math.max(1, Math.floor(opts.attemptTimeoutMs))
        : DEFAULT_RELEASE_ATTEMPT_TIMEOUT_MS;
    this.onSlowReconcile = opts.onSlowReconcile;
    this.onRecovered = opts.onRecovered;
    this.onDrained = opts.onDrained;
  }

  get size(): number {
    return this.entries.size;
  }

  get inFlight(): number {
    return this.inFlightCount;
  }

  get maxConcurrency(): number {
    return this.concurrencyLimit;
  }

  enqueue(info: TurnReleaseObligation): void {
    if (this.isClosed() || !this.client.isConnected()) return;
    const key = JSON.stringify([info.actorId, info.turnId, info.leaseEpoch ?? null]);
    if (this.entries.has(key)) return;

    const releaseOpts = info.outcome
      ? { outcome: info.outcome, ...(info.failureReason ? { failureReason: info.failureReason } : {}) }
      : undefined;
    const now = Date.now();
    const fastDelayMs = this.backoffMs[0];
    const delayMs = fastDelayMs ?? this.reconcileIntervalMs;
    const enteredSlowReconcile = fastDelayMs === undefined;

    const entry: PendingReleaseEntry = {
      key,
      actorId: info.actorId,
      turnId: info.turnId,
      leaseEpoch: info.leaseEpoch,
      releaseOpts,
      attempts: 0,
      nextDueAtMs: now + Math.max(0, delayMs),
      inFlight: false,
      enteredSlowReconcile,
    };
    this.entries.set(key, entry);

    if (enteredSlowReconcile) {
      this.onSlowReconcile?.({
        actorId: info.actorId,
        turnId: info.turnId,
        ...(info.leaseEpoch !== undefined ? { leaseEpoch: info.leaseEpoch } : {}),
        attempts: 0,
        reconcileIntervalMs: this.reconcileIntervalMs,
      });
    }

    if (this.inFlightCount < this.concurrencyLimit) {
      if (entry.nextDueAtMs <= now) {
        this.pump();
      } else if (this.timer === null || entry.nextDueAtMs < this.timerDueAtMs) {
        this.armTimer(entry.nextDueAtMs, now);
      }
    }
  }

  clear(): void {
    this.generation += 1;
    this.inFlightCount = 0;
    this.clearTimer();
    for (const handle of this.attemptTimers) {
      clearTimeout(handle);
    }
    this.attemptTimers.clear();
    this.entries.clear();
  }

  private clearTimer(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.timerDueAtMs = Number.POSITIVE_INFINITY;
  }

  private armTimer(dueAtMs: number, now: number): void {
    if (this.timer !== null && this.timerDueAtMs <= dueAtMs) return;
    this.clearTimer();
    const delayMs = Math.max(0, dueAtMs - now);
    this.timerDueAtMs = dueAtMs;
    const handle = setTimeout(() => {
      if (this.timer === handle) {
        this.timer = null;
        this.timerDueAtMs = Number.POSITIVE_INFINITY;
      }
      this.pump();
    }, delayMs);
    handle.unref?.();
    this.timer = handle;
  }

  private pump(): void {
    if (this.isClosed() || !this.client.isConnected()) {
      const hadEntries = this.entries.size > 0;
      this.clear();
      if (hadEntries) this.onDrained?.();
      return;
    }
    if (this.entries.size === 0) {
      this.clearTimer();
      return;
    }
    if (this.inFlightCount >= this.concurrencyLimit) {
      this.clearTimer();
      return;
    }

    const now = Date.now();
    let minDue = Number.POSITIVE_INFINITY;

    for (const entry of this.entries.values()) {
      if (entry.inFlight) continue;
      if (entry.nextDueAtMs <= now) {
        this.dispatch(entry);
        if (this.inFlightCount >= this.concurrencyLimit) {
          this.clearTimer();
          return;
        }
      } else if (entry.nextDueAtMs < minDue) {
        minDue = entry.nextDueAtMs;
      }
    }

    if (minDue < Number.POSITIVE_INFINITY) {
      this.armTimer(minDue, now);
    } else {
      this.clearTimer();
    }
  }

  private dispatch(entry: PendingReleaseEntry): void {
    const gen = this.generation;
    entry.inFlight = true;
    entry.attempts += 1;
    this.inFlightCount += 1;

    const callOpts = entry.releaseOpts
      ? { ...entry.releaseOpts, timeoutMs: this.attemptTimeoutMs }
      : { timeoutMs: this.attemptTimeoutMs };

    let callPromise: Promise<{ released: boolean; reason?: string }>;
    try {
      callPromise = Promise.resolve(
        this.client.releaseTurn(entry.actorId, entry.turnId, entry.leaseEpoch, callOpts),
      );
    } catch (syncErr) {
      callPromise = Promise.reject(syncErr);
    }
    // Absorb late rejections if the reconciler-level timeout guard wins the race first.
    callPromise.catch(() => {});

    let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
    const clearAttemptTimer = () => {
      if (timeoutHandle !== null) {
        clearTimeout(timeoutHandle);
        this.attemptTimers.delete(timeoutHandle);
        timeoutHandle = null;
      }
    };

    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      timeoutHandle = setTimeout(() => {
        if (timeoutHandle !== null) {
          this.attemptTimers.delete(timeoutHandle);
          timeoutHandle = null;
        }
        reject(
          new ProtocolError(
            'RPC_TIMEOUT',
            `turn.release timed out after ${this.attemptTimeoutMs}ms for actor=${entry.actorId} turn=${entry.turnId}`,
            {
              actorId: entry.actorId,
              turnId: entry.turnId,
              leaseEpoch: entry.leaseEpoch,
              timeoutMs: this.attemptTimeoutMs,
            },
          ),
        );
      }, this.attemptTimeoutMs);
      timeoutHandle.unref?.();
      this.attemptTimers.add(timeoutHandle);
    });

    const finishAttempt = (confirmed: boolean, recoveredResult?: { released: boolean }): void => {
      if (this.generation !== gen) return;
      this.inFlightCount = Math.max(0, this.inFlightCount - 1);
      entry.inFlight = false;
      if (this.isClosed() || !this.client.isConnected()) {
        const hadEntries = this.entries.size > 0;
        this.clear();
        if (hadEntries) this.onDrained?.();
        return;
      }
      if (this.entries.get(entry.key) !== entry) {
        this.pump();
        return;
      }
      if (confirmed) {
        this.entries.delete(entry.key);
        if (recoveredResult) {
          this.onRecovered?.({
            actorId: entry.actorId,
            turnId: entry.turnId,
            ...(entry.leaseEpoch !== undefined ? { leaseEpoch: entry.leaseEpoch } : {}),
            released: recoveredResult.released,
            attempts: entry.attempts,
          });
        }
        if (this.entries.size === 0) {
          this.clearTimer();
          this.onDrained?.();
        } else {
          this.pump();
        }
        return;
      }
      this.rescheduleEntry(entry);
      this.pump();
    };

    void Promise.race([callPromise, timeoutPromise])
      .finally(clearAttemptTimer)
      .then(
        (res) => {
          const confirmed = isTurnReleaseConfirmed(res, entry.turnId, entry.leaseEpoch);
          finishAttempt(confirmed, confirmed ? { released: res.released } : undefined);
        },
        (err: unknown) => {
          const terminal =
            err instanceof ProtocolError &&
            (err.code === 'TURN_NOT_OWNED' ||
              err.code === 'ATTEMPT_ALREADY_SETTLED' ||
              err.code === 'NOT_FOUND' ||
              err.code === 'CLOSED');
          finishAttempt(terminal);
        },
      );
  }

  private rescheduleEntry(entry: PendingReleaseEntry): void {
    const fastDelayMs = this.backoffMs[entry.attempts];
    const delayMs = fastDelayMs ?? this.reconcileIntervalMs;
    if (fastDelayMs === undefined && !entry.enteredSlowReconcile) {
      entry.enteredSlowReconcile = true;
      this.onSlowReconcile?.({
        actorId: entry.actorId,
        turnId: entry.turnId,
        ...(entry.leaseEpoch !== undefined ? { leaseEpoch: entry.leaseEpoch } : {}),
        attempts: entry.attempts,
        reconcileIntervalMs: this.reconcileIntervalMs,
      });
    }
    entry.nextDueAtMs = Date.now() + Math.max(0, delayMs);
    // Rotate to tail of Map for strict round-robin fairness across all pending obligations.
    this.entries.delete(entry.key);
    this.entries.set(entry.key, entry);
  }
}
