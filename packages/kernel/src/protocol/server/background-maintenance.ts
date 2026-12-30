import { runCasGcAsync, type CasGcStats } from '../../store/cas.ts';
import type { KernelDb } from '../../store/db.ts';
import type { GroupCommitQueue } from '../../store/group-commit.ts';
import { readCommittedSyncActionsSince, type KernelSyncActionEvent } from '../rpc-dispatcher.ts';

export const DEFAULT_CAS_GC_INTERVAL_MS = 6 * 60 * 60 * 1000;

export interface CasGcMetrics {
  runs: number;
  errors: number;
  lastRunAt: number | null;
  lastStats: CasGcStats | null;
}

export class BackgroundErrorTracker {
  private readonly counts = new Map<string, number>();
  private readonly errorLogStream: { write: (chunk: string) => unknown };

  constructor(errorLogStream: { write: (chunk: string) => unknown }) {
    this.errorLogStream = errorLogStream;
  }

  increment(source: string): void {
    this.counts.set(source, (this.counts.get(source) ?? 0) + 1);
  }

  record(source: string, err: unknown, extra?: Record<string, unknown>): void {
    this.increment(source);
    const message = err instanceof Error ? err.message : String(err);
    try {
      this.errorLogStream.write(
        `${JSON.stringify({ event: 'kernel.background_error', source, ts: Date.now(), message, ...(extra ?? {}) })}\n`,
      );
    } catch {
      // Never crash kernel on stderr write error
    }
  }

  getCounts(): Record<string, number> {
    return Object.fromEntries(this.counts);
  }
}

export interface SyncActionBroadcasterDeps {
  readonly db: KernelDb;
  readonly isClosed: () => boolean;
}

export class SyncActionBroadcaster {
  private readonly deps: SyncActionBroadcasterDeps;
  private readonly listeners = new Set<(actions: readonly KernelSyncActionEvent[]) => void>();
  private lastNotifiedSyncSeq = 0;

  constructor(deps: SyncActionBroadcasterDeps) {
    this.deps = deps;
  }

  subscribe(listener: (actions: readonly KernelSyncActionEvent[]) => void): () => void {
    if (this.deps.isClosed()) return () => {};
    if (this.listeners.size === 0) this.lastNotifiedSyncSeq = this.deps.db.getLatestSyncSeq();
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  flush(): void {
    if (this.deps.isClosed() || this.listeners.size === 0) return;
    try {
      const latestSeq = this.deps.db.getLatestSyncSeq();
      if (latestSeq <= this.lastNotifiedSyncSeq) return;
      const events = readCommittedSyncActionsSince(this.deps.db, this.lastNotifiedSyncSeq, latestSeq);
      this.lastNotifiedSyncSeq = latestSeq;
      if (events.length === 0) return;
      for (const listener of this.listeners) {
        try {
          listener(events);
        } catch {
          /* Never crash kernel on listener callback error */
        }
      }
    } catch {
      /* Ignore notification read error if DB is closing */
    }
  }

  clear(): void {
    this.listeners.clear();
  }
}

export interface CasGcSchedulerDeps {
  readonly db: KernelDb;
  readonly queue: GroupCommitQueue;
  readonly tracesDir: string | null;
  readonly intervalMs: number;
  readonly logStream: { write: (chunk: string) => unknown };
  readonly isStarted: () => boolean;
}

export class CasGcScheduler {
  private readonly deps: CasGcSchedulerDeps;
  private timer: NodeJS.Timeout | null = null;
  private inFlight = false;
  private promise: Promise<void> | null = null;
  private runs = 0;
  private errors = 0;
  private lastRunAt: number | null = null;
  private lastStats: CasGcStats | null = null;

  constructor(deps: CasGcSchedulerDeps) {
    this.deps = deps;
  }

  start(): void {
    if (this.timer || !this.deps.tracesDir || this.deps.intervalMs <= 0) return;
    const timer = setInterval(() => this.runTick(), this.deps.intervalMs);
    timer.unref();
    this.timer = timer;
  }

  stop(): void {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = null;
  }

  async close(): Promise<void> {
    this.stop();
    if (this.promise) await this.promise;
  }

  getMetrics(): CasGcMetrics {
    return {
      runs: this.runs,
      errors: this.errors,
      lastRunAt: this.lastRunAt,
      lastStats: this.lastStats ? { ...this.lastStats } : null,
    };
  }

  private runTick(): void {
    if (!this.deps.isStarted() || !this.deps.tracesDir || this.inFlight) return;
    this.inFlight = true;
    const now = Date.now();
    const tracesDir = this.deps.tracesDir;
    this.promise = runCasGcAsync(this.deps.db, tracesDir, {
      now,
      enqueueWrite: (fn) => this.deps.queue.enqueue((_db, tx) => fn(tx)),
    })
      .then((stats) => {
        this.runs += 1;
        this.lastRunAt = now;
        this.lastStats = stats;
      })
      .catch((err: unknown) => {
        this.errors += 1;
        const message = err instanceof Error ? err.message : String(err);
        try {
          this.deps.logStream.write(
            `${JSON.stringify({ event: 'kernel.cas_gc.error', ts: now, message })}\n`,
          );
        } catch {
          // Never crash kernel on log write error
        }
      })
      .finally(() => {
        this.inFlight = false;
        this.promise = null;
      });
  }
}
