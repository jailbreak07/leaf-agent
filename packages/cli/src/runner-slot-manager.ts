// Formally auditable in-process async multi-slot turn scheduler & two-phase graceful drain state machine.
// Enforces:
//   - Bounded concurrency: 1-64 ordinary slots (default 8) plus dedicated root slots (default 1).
//   - Actor exclusivity: at most 1 in-flight slot per actorId inside this runner process.
//   - Strict per-turn error isolation: throwing/rejecting turns never leak slots, never raise
//     unhandled rejections, and never disrupt sibling slots.
//   - Event-driven wakeup: zero busy-poll when saturated; 0ms wakeup when a slot settles or wakeup fires.
//   - Monotonic lifecycle: 'running' -> 'draining' -> 'aborting' -> 'stopped'
//     (or 'running' -> 'draining' -> 'stopped' when Phase 1 drains cleanly within drainGraceMs).

export type RunnerLifecycleState = 'running' | 'draining' | 'aborting' | 'stopped';
export type TurnSlotPhase = 'claiming' | 'running' | 'settling';
export type TurnSlotPriority = 'normal' | 'root';

export interface TurnSlotLaunchOptions {
  readonly priority?: TurnSlotPriority;
}

export interface RunnerSlotManagerOptions {
  /** Dedicated interactive slots (default 1). Set to 0 to share the ordinary pool. */
  readonly rootReservedSlots?: number;
}

export interface InFlightTurnSlot {
  readonly actorId: string;
  readonly sessionId: string;
  readonly priority: TurnSlotPriority;
  readonly startedAt: number;
  phase: TurnSlotPhase;
  readonly abort: AbortController;
  readonly promise: Promise<void>;
}

export interface RunnerSlotManagerSnapshot {
  readonly state: RunnerLifecycleState;
  readonly maxConcurrency: number;
  readonly rootReservedSlots: number;
  readonly inFlightCount: number;
  readonly rootInFlightCount: number;
  readonly inFlightActors: readonly string[];
  readonly totalStarted: number;
  readonly totalCompleted: number;
  readonly totalFailed: number;
  readonly peakConcurrency: number;
}

export interface TurnSlotContext {
  readonly actorId: string;
  readonly sessionId: string;
  readonly abort: AbortController;
  readonly setPhase: (phase: TurnSlotPhase) => void;
}

export interface DrainOptions {
  readonly drainGraceMs?: number;
  readonly abortGraceMs?: number;
  readonly onDraining?: (snapshot: RunnerSlotManagerSnapshot, reason: string) => void;
  readonly onAborting?: (snapshot: RunnerSlotManagerSnapshot, reason: string) => void;
  readonly onAbortSlot?: (slot: InFlightTurnSlot, reason: string) => void | Promise<void>;
  readonly onStopped?: (snapshot: RunnerSlotManagerSnapshot, summary: DrainResult) => void;
}

export interface DrainResult {
  readonly reason: string;
  readonly drainedCleanly: boolean;
  readonly escalatedToAbort: boolean;
  readonly abortedActors: readonly string[];
  readonly remainingActors: readonly string[];
  readonly durationMs: number;
}

const MIN_RUNNER_MAX_CONCURRENCY = 1;
const MAX_RUNNER_MAX_CONCURRENCY = 64;
export const DEFAULT_RUNNER_MAX_CONCURRENCY = 8;
export const DEFAULT_ROOT_RESERVED_SLOTS = 1;
const MAX_ROOT_RESERVED_SLOTS = 8;
export const DEFAULT_DRAIN_GRACE_MS = 15_000;
export const DEFAULT_ABORT_GRACE_MS = 5_000;

const LIFECYCLE_RANK: Readonly<Record<RunnerLifecycleState, number>> = {
  running: 0,
  draining: 1,
  aborting: 2,
  stopped: 3,
};

export function clampMaxConcurrency(
  raw: number | undefined,
  fallback: number = DEFAULT_RUNNER_MAX_CONCURRENCY,
): number {
  const safeFallback = Math.max(
    MIN_RUNNER_MAX_CONCURRENCY,
    Math.min(MAX_RUNNER_MAX_CONCURRENCY, Math.floor(fallback)),
  );
  if (raw === undefined || !Number.isFinite(raw)) return safeFallback;
  return Math.max(
    MIN_RUNNER_MAX_CONCURRENCY,
    Math.min(MAX_RUNNER_MAX_CONCURRENCY, Math.floor(raw)),
  );
}

function clampRootReservedSlots(
  raw: number | undefined,
  fallback: number = DEFAULT_ROOT_RESERVED_SLOTS,
): number {
  const safeFallback = Math.max(0, Math.min(MAX_ROOT_RESERVED_SLOTS, Math.floor(fallback)));
  if (raw === undefined || !Number.isFinite(raw)) return safeFallback;
  return Math.max(0, Math.min(MAX_ROOT_RESERVED_SLOTS, Math.floor(raw)));
}

function clampGraceMs(raw: number | undefined, fallback: number): number {
  if (raw === undefined || !Number.isFinite(raw)) return fallback;
  return Math.max(0, Math.floor(raw));
}

function safeSyncInvoke(fn: (() => void) | undefined): void {
  if (!fn) return;
  try {
    fn();
  } catch {
    // Lifecycle hooks must never corrupt scheduler state or crash sibling turns
  }
}

async function safeAsyncInvoke(fn: (() => void | Promise<void>) | undefined): Promise<void> {
  if (!fn) return;
  try {
    await fn();
  } catch {
    // Error/abort callbacks must never produce unhandled rejections
  }
}

export class RunnerSlotManager {
  private _state: RunnerLifecycleState = 'running';
  private _maxConcurrency: number;
  private readonly _rootReservedSlots: number;
  private readonly inFlight = new Map<string, InFlightTurnSlot>();
  private rootsInFlight = 0;
  private totalStarted = 0;
  private totalCompleted = 0;
  private totalFailed = 0;
  private peakConcurrency = 0;

  private wakeupPending = false;
  private readonly tickWaiters = new Set<() => void>();
  private readonly drainWaiters = new Set<() => void>();

  private drainReason = 'SIGTERM';
  private drainStartedPerfMs: number | null = null;
  private drainOpts: DrainOptions = {};
  private drainPromise: Promise<DrainResult> | null = null;
  private escalatedToAbort = false;
  private readonly abortedActors = new Set<string>();
  private readonly abortSlotPromises: Promise<void>[] = [];

  constructor(
    maxConcurrency: number = DEFAULT_RUNNER_MAX_CONCURRENCY,
    opts?: RunnerSlotManagerOptions,
  ) {
    this._maxConcurrency = clampMaxConcurrency(maxConcurrency, DEFAULT_RUNNER_MAX_CONCURRENCY);
    this._rootReservedSlots = clampRootReservedSlots(
      opts?.rootReservedSlots,
      DEFAULT_ROOT_RESERVED_SLOTS,
    );
  }

  get state(): RunnerLifecycleState {
    return this._state;
  }

  get maxConcurrency(): number {
    return this._maxConcurrency;
  }

  get rootReservedSlots(): number {
    return this._rootReservedSlots;
  }

  setMaxConcurrency(next: number): number {
    const clamped = clampMaxConcurrency(next, this._maxConcurrency);
    const prev = this._maxConcurrency;
    this._maxConcurrency = clamped;
    if (clamped > prev) {
      this.signalWakeup();
    }
    return this._maxConcurrency;
  }

  get inFlightCount(): number {
    return this.inFlight.size;
  }

  get rootInFlightCount(): number {
    return this.rootsInFlight;
  }

  hasActor(actorId: string): boolean {
    return this.inFlight.has(actorId);
  }

  getSlot(actorId: string): InFlightTurnSlot | undefined {
    return this.inFlight.get(actorId);
  }

  canAcceptMore(priority: TurnSlotPriority = 'normal'): boolean {
    return this.availableSlots(priority) > 0;
  }

  availableSlots(priority: TurnSlotPriority = 'normal'): number {
    if (this._state !== 'running') return 0;
    if (this._rootReservedSlots === 0) return Math.max(0, this._maxConcurrency - this.inFlight.size);
    if (priority === 'root') return Math.max(0, this._rootReservedSlots - this.rootsInFlight);
    return Math.max(0, this._maxConcurrency - (this.inFlight.size - this.rootsInFlight));
  }

  getActiveActorIds(): ReadonlySet<string> {
    return new Set(this.inFlight.keys());
  }

  getSnapshot(): RunnerSlotManagerSnapshot {
    return {
      state: this._state,
      maxConcurrency: this._maxConcurrency,
      rootReservedSlots: this._rootReservedSlots,
      inFlightCount: this.inFlight.size,
      rootInFlightCount: this.rootInFlightCount,
      inFlightActors: [...this.inFlight.keys()],
      totalStarted: this.totalStarted,
      totalCompleted: this.totalCompleted,
      totalFailed: this.totalFailed,
      peakConcurrency: this.peakConcurrency,
    };
  }

  private transitionTo(next: RunnerLifecycleState): boolean {
    if (LIFECYCLE_RANK[next] <= LIFECYCLE_RANK[this._state]) {
      return false;
    }
    this._state = next;
    this.wakeTickWaiters();
    this.wakeDrainWaiters();
    return true;
  }

  private wakeTickWaiters(): void {
    if (this.tickWaiters.size === 0) return;
    const waiters = [...this.tickWaiters];
    this.tickWaiters.clear();
    for (const wake of waiters) {
      wake();
    }
  }

  private wakeDrainWaiters(): void {
    if (this.drainWaiters.size === 0) return;
    const waiters = [...this.drainWaiters];
    this.drainWaiters.clear();
    for (const wake of waiters) {
      wake();
    }
  }

  private notifySlotFreed(): void {
    this.wakeTickWaiters();
    if (this.inFlight.size === 0) {
      this.wakeDrainWaiters();
    }
  }

  /**
   * Launch an isolated async turn slot for `actorId`.
   * Returns false without side effects if not running, at capacity, or actorId is already in flight.
   */
  launch(
    actorId: string,
    sessionId: string,
    runFn: (ctx: TurnSlotContext) => Promise<void>,
    onUnhandledError?: (actorId: string, err: unknown) => void | Promise<void>,
    opts?: TurnSlotLaunchOptions,
  ): boolean {
    const priority: TurnSlotPriority = opts?.priority === 'root' ? 'root' : 'normal';
    if (!this.canAcceptMore(priority) || this.inFlight.has(actorId)) return false;

    const abort = new AbortController();
    const startedAt = Date.now();
    let resolveDone!: () => void;
    const promise = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });

    const slot: InFlightTurnSlot = {
      actorId,
      sessionId,
      priority,
      startedAt,
      phase: 'claiming',
      abort,
      promise,
    };

    this.inFlight.set(actorId, slot);
    if (priority === 'root') this.rootsInFlight += 1;
    this.totalStarted += 1;
    if (this.inFlight.size > this.peakConcurrency) {
      this.peakConcurrency = this.inFlight.size;
    }

    const setPhase = (phase: TurnSlotPhase): void => {
      slot.phase = phase;
    };

    void (async () => {
      try {
        await runFn({ actorId, sessionId, abort, setPhase });
        this.totalCompleted += 1;
      } catch (err) {
        this.totalFailed += 1;
        await safeAsyncInvoke(onUnhandledError ? () => onUnhandledError(actorId, err) : undefined);
      } finally {
        this.inFlight.delete(actorId);
        if (priority === 'root') this.rootsInFlight -= 1;
        this.notifySlotFreed();
        resolveDone();
      }
    })();

    return true;
  }

  signalWakeup(): void {
    this.wakeupPending = true;
    if (this._state !== 'running' || this.canAcceptMore() || this.canAcceptMore('root')) {
      this.wakeTickWaiters();
    }
  }

  /**
   * Event-driven dispatch-loop sleep:
   *  - Returns immediately when no longer 'running'.
   *  - When normal worker slots are saturated, does NOT busy-poll
   *    on pollMs, while still waking immediately on signalWakeup() if reserved root headroom remains
   *    (or on slot-freed / drain signal).
   *  - Otherwise waits for `pollMs` OR immediate wakeup / slot-freed / drain signal.
   */
  waitForNextTick(pollMs: number): Promise<void> {
    if (this._state !== 'running') {
      return Promise.resolve();
    }
    const normalSaturated = !this.canAcceptMore();
    const hasAnyHeadroom = !normalSaturated || this.canAcceptMore('root');
    if (hasAnyHeadroom && this.wakeupPending) {
      this.wakeupPending = false;
      return Promise.resolve();
    }

    return new Promise<void>((resolve) => {
      let done = false;
      let timer: ReturnType<typeof setTimeout> | null = null;

      const finish = () => {
        if (done) return;
        done = true;
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        this.tickWaiters.delete(finish);
        if (this.canAcceptMore() || this.canAcceptMore('root')) {
          this.wakeupPending = false;
        }
        resolve();
      };

      this.tickWaiters.add(finish);

      if (!normalSaturated) {
        const waitMs = Math.max(1, Math.floor(pollMs));
        timer = setTimeout(finish, waitMs);
      }
    });
  }

  /**
   * Immediately abort all currently in-flight turn slots without changing lifecycle state
   * (e.g. unexpected kernel UDS disconnect where kernel already reaped connection-bound leases,
   * while the runner stays in 'running' state to auto-reconnect).
   */
  abortInFlight(
    reason: string,
    onAbortSlot?: (slot: InFlightTurnSlot, reason: string) => void | Promise<void>,
  ): string[] {
    const activeSlots = [...this.inFlight.values()];
    const aborted: string[] = [];
    for (const slot of activeSlots) {
      aborted.push(slot.actorId);
      if (!slot.abort.signal.aborted) {
        try {
          slot.abort.abort(reason);
        } catch {
          // Ignore defensive listener errors on AbortSignal
        }
      }
      if (onAbortSlot) {
        void safeAsyncInvoke(() => onAbortSlot(slot, reason));
      }
    }
    return aborted;
  }

  /**
   * Phase 1 ('running' -> 'draining'): stop accepting new turns immediately and wake dispatch loop.
   */
  beginDrain(reason: string = 'SIGTERM', opts: DrainOptions = {}): void {
    this.drainOpts = { ...this.drainOpts, ...opts };
    if (this._state !== 'running') return;
    this.drainReason = reason;
    this.drainStartedPerfMs = performance.now();
    this.transitionTo('draining');
    const snapshot = this.getSnapshot();
    safeSyncInvoke(this.drainOpts.onDraining ? () => this.drainOpts.onDraining!(snapshot, reason) : undefined);
  }

  /**
   * Phase 2 ('draining' -> 'aborting'): abort every remaining in-flight slot immediately.
   * Safe and idempotent if already 'aborting' or 'stopped'.
   */
  escalateAbort(reason: string = 'drain_timeout', opts: DrainOptions = {}): void {
    this.drainOpts = { ...this.drainOpts, ...opts };
    if (this._state === 'running') {
      this.beginDrain(reason, this.drainOpts);
    }
    if (this._state !== 'draining') return;

    this.escalatedToAbort = true;
    this.transitionTo('aborting');
    const snapshot = this.getSnapshot();
    safeSyncInvoke(this.drainOpts.onAborting ? () => this.drainOpts.onAborting!(snapshot, reason) : undefined);

    const activeSlots = [...this.inFlight.values()];
    for (const slot of activeSlots) {
      this.abortedActors.add(slot.actorId);
      if (!slot.abort.signal.aborted) {
        try {
          slot.abort.abort(reason);
        } catch {
          // Ignore defensive listener errors on AbortSignal
        }
      }
      if (this.drainOpts.onAbortSlot) {
        const onAbortSlot = this.drainOpts.onAbortSlot;
        this.abortSlotPromises.push(safeAsyncInvoke(() => onAbortSlot(slot, reason)));
      }
    }
  }

  private waitForDrainCondition(timeoutMs: number, predicate: () => boolean): Promise<boolean> {
    if (predicate()) return Promise.resolve(true);
    if (timeoutMs <= 0) return Promise.resolve(predicate());

    return new Promise<boolean>((resolve) => {
      let done = false;
      let timer: ReturnType<typeof setTimeout> | null = null;

      const check = () => {
        if (done) return;
        if (!predicate()) return;
        done = true;
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        this.drainWaiters.delete(check);
        resolve(true);
      };

      const onTimeout = () => {
        if (done) return;
        done = true;
        timer = null;
        this.drainWaiters.delete(check);
        resolve(predicate());
      };

      this.drainWaiters.add(check);
      timer = setTimeout(onTimeout, timeoutMs);
    });
  }

  /**
   * Drive the two-phase graceful drain to terminal 'stopped' state.
   * Idempotent: concurrent callers share the same DrainResult promise.
   */
  awaitDrain(opts: DrainOptions = {}): Promise<DrainResult> {
    this.drainOpts = { ...this.drainOpts, ...opts };
    if (this._state === 'running') {
      this.beginDrain(this.drainReason, this.drainOpts);
    }
    if (this.drainPromise) {
      return this.drainPromise;
    }

    this.drainPromise = (async (): Promise<DrainResult> => {
      const mergedOpts = this.drainOpts;
      const drainGraceMs = clampGraceMs(mergedOpts.drainGraceMs, DEFAULT_DRAIN_GRACE_MS);
      const abortGraceMs = clampGraceMs(mergedOpts.abortGraceMs, DEFAULT_ABORT_GRACE_MS);

      // Phase 1: wait up to remaining drainGraceMs on a monotonic clock for all in-flight turns
      // to finish naturally (or exit Phase 1 early if escalateAbort() transitions state to 'aborting').
      while (this._state === 'draining' && this.inFlight.size > 0) {
        const elapsed =
          this.drainStartedPerfMs !== null ? Math.max(0, performance.now() - this.drainStartedPerfMs) : 0;
        const remainingGraceMs = drainGraceMs - elapsed;
        if (remainingGraceMs <= 0) break;
        await this.waitForDrainCondition(
          Math.ceil(remainingGraceMs),
          () => this.inFlight.size === 0 || this._state !== 'draining',
        );
      }

      // If turns are still active after Phase 1 grace window, escalate to Phase 2 ('aborting').
      if (this._state === 'draining' && this.inFlight.size > 0) {
        this.escalateAbort('drain_timeout', this.drainOpts);
      }

      // Phase 2: wait up to abortGraceMs on a monotonic clock for both aborted turns' finally
      // cleanups and async onAbortSlot callbacks (e.g. execd cancelDelegate RPCs) to settle.
      if (this._state === 'aborting') {
        const inFlightPromises = [...this.inFlight.values()].map((slot) => slot.promise);
        const pendingAbortWork: Promise<void>[] = [...inFlightPromises, ...this.abortSlotPromises];
        if (pendingAbortWork.length > 0 && abortGraceMs > 0) {
          const abortStartedPerfMs = performance.now();
          const allSettled = Promise.allSettled(pendingAbortWork).then(() => true);
          while (true) {
            const remainingAbortMs = abortGraceMs - (performance.now() - abortStartedPerfMs);
            if (remainingAbortMs <= 0) break;
            let timer: ReturnType<typeof setTimeout> | null = null;
            let settled = false;
            try {
              settled = await Promise.race([
                allSettled,
                new Promise<boolean>((resolve) => {
                  timer = setTimeout(() => resolve(false), Math.ceil(remainingAbortMs));
                }),
              ]);
            } finally {
              if (timer !== null) {
                clearTimeout(timer);
                timer = null;
              }
            }
            if (settled) break;
          }
        }
      }

      const remainingActors = [...this.inFlight.keys()];
      this.transitionTo('stopped');

      const result: DrainResult = {
        reason: this.drainReason,
        drainedCleanly: !this.escalatedToAbort && remainingActors.length === 0,
        escalatedToAbort: this.escalatedToAbort,
        abortedActors: [...this.abortedActors],
        remainingActors,
        durationMs:
          this.drainStartedPerfMs !== null
            ? Math.max(0, Math.round(performance.now() - this.drainStartedPerfMs))
            : 0,
      };

      const snapshot = this.getSnapshot();
      safeSyncInvoke(
        this.drainOpts.onStopped ? () => this.drainOpts.onStopped!(snapshot, result) : undefined,
      );

      return result;
    })();

    return this.drainPromise;
  }
}
