import { performance } from 'node:perf_hooks';
import { DeferToSoloBatchSignal, type KernelDb } from './db.ts';
import { isSqliteFtsCorruptCandidate } from './search-index-writer.ts';

export interface ActorLedger {
  budgetCents: number; // < 0 means unlimited
  spentCents: number;
  reservedCents: number;
}

export interface ReservationRecord {
  reservationId: string;
  actorId: string;
  amountCents: number;
  createdAt: number;
  ownerId?: string;
}

export interface ReserveResult {
  ok: boolean;
  reason?: 'actor_not_found' | 'duplicate_reservation' | 'invalid_amount' | 'budget_exceeded';
  reservationId: string;
  reservedCents: number;
  remainingCents: number | null;
}

export interface ReleaseResult {
  ok: boolean;
  actorId?: string;
  releasedCents: number;
}

export class SpendLedgerMap {
  private readonly actors = new Map<string, ActorLedger>();
  private readonly reservations = new Map<string, ReservationRecord>();

  hydrateFromDb(db: KernelDb): number {
    this.actors.clear();
    this.reservations.clear();
    const rows = db.raw
      .prepare(`SELECT id, budget_cents, spent_cents FROM actors`)
      .all() as Array<{ id: string; budget_cents: number; spent_cents: number }>;

    for (const row of rows) {
      this.actors.set(row.id, {
        budgetCents: Number(row.budget_cents),
        spentCents: Number(row.spent_cents),
        reservedCents: 0,
      });
    }
    return rows.length;
  }

  upsertActor(actorId: string, budgetCents: number, spentCents?: number): void {
    const existing = this.actors.get(actorId);
    if (existing) {
      existing.budgetCents = budgetCents;
      if (spentCents !== undefined) {
        existing.spentCents = spentCents;
      }
      return;
    }
    this.actors.set(actorId, {
      budgetCents,
      spentCents: spentCents ?? 0,
      reservedCents: 0,
    });
  }

  getActor(actorId: string): (ActorLedger & { remainingCents: number | null }) | undefined {
    const entry = this.actors.get(actorId);
    if (!entry) return undefined;
    const remainingCents =
      entry.budgetCents < 0
        ? null
        : Math.max(0, entry.budgetCents - entry.spentCents - entry.reservedCents);
    return {
      budgetCents: entry.budgetCents,
      spentCents: entry.spentCents,
      reservedCents: entry.reservedCents,
      remainingCents,
    };
  }

  /**
   * Synchronous in-memory reservation to prevent double-spending across concurrent runners.
   * Zero SQLite round-trip on the hot path.
   */
  reserve(
    actorId: string,
    reservationId: string,
    amountCents: number,
    now: number = Date.now(),
    ownerId?: string,
  ): ReserveResult {
    if (!Number.isInteger(amountCents) || amountCents < 0) {
      return {
        ok: false,
        reason: 'invalid_amount',
        reservationId,
        reservedCents: 0,
        remainingCents: null,
      };
    }

    const actor = this.actors.get(actorId);
    if (!actor) {
      return {
        ok: false,
        reason: 'actor_not_found',
        reservationId,
        reservedCents: 0,
        remainingCents: 0,
      };
    }

    if (this.reservations.has(reservationId)) {
      const remaining =
        actor.budgetCents < 0
          ? null
          : Math.max(0, actor.budgetCents - actor.spentCents - actor.reservedCents);
      return {
        ok: false,
        reason: 'duplicate_reservation',
        reservationId,
        reservedCents: actor.reservedCents,
        remainingCents: remaining,
      };
    }

    if (actor.budgetCents >= 0) {
      const projected = actor.spentCents + actor.reservedCents + amountCents;
      if (projected > actor.budgetCents) {
        const remaining = Math.max(0, actor.budgetCents - actor.spentCents - actor.reservedCents);
        return {
          ok: false,
          reason: 'budget_exceeded',
          reservationId,
          reservedCents: actor.reservedCents,
          remainingCents: remaining,
        };
      }
    }

    actor.reservedCents += amountCents;
    this.reservations.set(reservationId, {
      reservationId,
      actorId,
      amountCents,
      createdAt: now,
      ownerId,
    });

    const remaining =
      actor.budgetCents < 0
        ? null
        : Math.max(0, actor.budgetCents - actor.spentCents - actor.reservedCents);

    return {
      ok: true,
      reservationId,
      reservedCents: actor.reservedCents,
      remainingCents: remaining,
    };
  }

  /**
   * Synchronous release of an unused reservation (e.g. aborted/failed LLM call).
   */
  releaseReservation(reservationId: string): ReleaseResult {
    const rec = this.reservations.get(reservationId);
    if (!rec) {
      return { ok: false, releasedCents: 0 };
    }
    this.reservations.delete(reservationId);
    const actor = this.actors.get(rec.actorId);
    if (actor) {
      actor.reservedCents = Math.max(0, actor.reservedCents - rec.amountCents);
    }
    return {
      ok: true,
      actorId: rec.actorId,
      releasedCents: rec.amountCents,
    };
  }

  /**
   * Applied in post-commit hook after SQLite transaction commits the spend.
   * Atomically increments spentCents and releases the matching reservation if provided.
   */
  applyCommittedSpend(
    actorId: string,
    actualCostCents: number,
    reservationId?: string,
  ): number {
    let actor = this.actors.get(actorId);
    if (!actor) {
      actor = { budgetCents: -1, spentCents: 0, reservedCents: 0 };
      this.actors.set(actorId, actor);
    }

    if (actualCostCents > 0) {
      actor.spentCents += actualCostCents;
    }

    if (reservationId) {
      const rec = this.reservations.get(reservationId);
      if (rec && rec.actorId === actorId) {
        this.reservations.delete(reservationId);
        actor.reservedCents = Math.max(0, actor.reservedCents - rec.amountCents);
      }
    }

    return actor.spentCents;
  }

  /**
   * Release all dangling reservations held by a disconnected connection/owner,
   * optionally deferring reservations that are still in-flight in GroupCommitQueue
   * (either by explicit reservationId or because the actor has an in-flight commit).
   */
  releaseByOwner(
    ownerId: string,
    excludeReservationIds?: ReadonlySet<string>,
    excludeActorIds?: ReadonlySet<string>,
  ): ReleaseResult[] {
    const released: ReleaseResult[] = [];
    for (const [resId, rec] of this.reservations) {
      if (rec.ownerId === ownerId) {
        if (excludeReservationIds?.has(resId)) continue;
        if (excludeActorIds?.has(rec.actorId)) continue;
        released.push(this.releaseReservation(resId));
      }
    }
    return released;
  }

  /**
   * Release all remaining reservations held by a specific (ownerId, actorId) pair,
   * optionally excluding reservationIds still referenced by another in-flight commit.
   */
  releaseByOwnerAndActor(
    ownerId: string,
    actorId: string,
    excludeReservationIds?: ReadonlySet<string>,
  ): ReleaseResult[] {
    const released: ReleaseResult[] = [];
    for (const [resId, rec] of this.reservations) {
      if (rec.ownerId === ownerId && rec.actorId === actorId) {
        if (excludeReservationIds?.has(resId)) continue;
        released.push(this.releaseReservation(resId));
      }
    }
    return released;
  }

  getReservation(reservationId: string): ReservationRecord | undefined {
    return this.reservations.get(reservationId);
  }

  activeReservationsForActor(actorId: string): number {
    let count = 0;
    for (const rec of this.reservations.values()) {
      if (rec.actorId === actorId) count += 1;
    }
    return count;
  }

  get activeReservationCount(): number {
    return this.reservations.size;
  }

  get actorCount(): number {
    return this.actors.size;
  }

  /**
   * Remove a reaped/deleted actor's in-memory ledger entry once it has zero active reservations.
   */
  deleteActor(actorId: string): boolean {
    if (this.activeReservationsForActor(actorId) > 0) return false;
    return this.actors.delete(actorId);
  }
}

const SQLITE_INFRA_PRIMARY_ERRCODES = new Set<number>([
  5,  // SQLITE_BUSY
  8,  // SQLITE_READONLY
  10, // SQLITE_IOERR
  11, // SQLITE_CORRUPT
  13, // SQLITE_FULL
  14, // SQLITE_CANTOPEN
  26, // SQLITE_NOTADB
]);

const SQLITE_INFRA_CODE_RE =
  /^SQLITE_(?:BUSY|FULL|IOERR|CORRUPT|READONLY|CANTOPEN|NOTADB)(?:_|$)/i;

const SQLITE_INFRA_MSG_RE =
  /\bSQLITE_(?:BUSY|FULL|IOERR|CORRUPT|READONLY|CANTOPEN|NOTADB)\b|database is locked|database table is locked|database or disk is full|disk I\/O error|database disk image is malformed|attempt to write a readonly database|unable to open database file/i;

export function isSqliteInfraError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { code?: unknown; errcode?: unknown; errstr?: unknown; message?: unknown };
  if (typeof e.errcode === 'number' && Number.isInteger(e.errcode) && e.errcode > 0) {
    // Trust node:sqlite's authoritative primary errcode so SQLITE_CONSTRAINT_TRIGGER (1811 -> 19)
    // or other per-item SQL errors are never misclassified via substring matches on e.message.
    return SQLITE_INFRA_PRIMARY_ERRCODES.has(e.errcode & 0xff);
  }
  if (typeof e.code === 'string' && SQLITE_INFRA_CODE_RE.test(e.code)) return true;
  if (typeof e.errstr === 'string' && SQLITE_INFRA_MSG_RE.test(e.errstr)) return true;
  if (typeof e.message === 'string' && SQLITE_INFRA_MSG_RE.test(e.message)) return true;
  return false;
}

export interface GroupCommitTx {
  onCommit(hook: () => void): void;
  onRollback?(hook: () => void): void;
}

export interface GroupCommitOptions {
  windowMs?: number;
  maxBatchSize?: number;
  /**
   * Soft wall-clock budget (ms) for a single synchronous SQLite transaction batch.
   * Once at least one op commits in the current batch and elapsed time reaches this budget,
   * remaining ops stay at the head of the queue (exact FIFO) and resume after yielding
   * to the Node.js event loop. Set <= 0 or Infinity to disable time slicing.
   * Defaults to 12ms.
   */
  maxBatchDurationMs?: number;
  onHookError?: (err: unknown) => void;
}

export interface GroupCommitMetrics {
  totalBatches: number;
  totalOps: number;
  totalCommitMs: number;
  avgBatchSize: number;
  maxBatchSize: number;
  lastBatchSize: number;
  fallbackRetries: number;
  timeSliceSplits: number;
  pendingOps: number;
}

interface PendingOp<T = unknown> {
  fn: (db: KernelDb, tx: GroupCommitTx) => T;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
}

export class GroupCommitQueue {
  private readonly db: KernelDb;
  private readonly windowMs: number;
  private readonly maxBatchSize: number;
  private readonly maxBatchDurationMs: number;
  private readonly onHookError?: (err: unknown) => void;

  private pending: PendingOp[] = [];
  private fallbackQueue: PendingOp[] = [];
  private timer: NodeJS.Timeout | null = null;
  private immediate: NodeJS.Immediate | null = null;
  private closed = false;

  private totalBatches = 0;
  private totalOps = 0;
  private totalCommitMs = 0;
  private maxBatch = 0;
  private lastBatch = 0;
  private fallbackRetries = 0;
  private timeSliceSplits = 0;

  constructor(db: KernelDb, opts: GroupCommitOptions = {}) {
    this.db = db;
    this.windowMs = opts.windowMs ?? 2;
    const rawMaxBatch = opts.maxBatchSize ?? 32;
    this.maxBatchSize = Number.isFinite(rawMaxBatch) ? Math.max(1, Math.floor(rawMaxBatch)) : 32;
    const rawMaxDuration = opts.maxBatchDurationMs ?? 12;
    this.maxBatchDurationMs =
      Number.isFinite(rawMaxDuration) && rawMaxDuration > 0 ? rawMaxDuration : Infinity;
    this.onHookError = opts.onHookError;
  }

  enqueue<T>(fn: (db: KernelDb, tx: GroupCommitTx) => T): Promise<T> {
    if (this.closed) {
      return Promise.reject(new Error('GroupCommitQueue is closed'));
    }

    return new Promise<T>((resolve, reject) => {
      this.pending.push({
        fn: fn as (db: KernelDb, tx: GroupCommitTx) => unknown,
        resolve: resolve as (value: unknown) => void,
        reject,
      });

      if (this.pending.length >= this.maxBatchSize) {
        this.clearTimer();
        this.scheduleImmediate();
      } else if (this.timer === null && this.immediate === null) {
        this.timer = setTimeout(() => {
          this.timer = null;
          this.flushOneBatch();
        }, Math.max(0, this.windowMs));
      }
    });
  }

  flushNow(): void {
    if (this.db.isInTransaction) {
      throw new Error('GroupCommitQueue.flushNow() cannot run inside an active outer SQLite transaction');
    }
    this.clearTimers();
    while (this.fallbackQueue.length > 0 || this.pending.length > 0) {
      this.flushOneBatch(true);
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    this.flushNow();
  }

  getMetrics(): GroupCommitMetrics {
    return {
      totalBatches: this.totalBatches,
      totalOps: this.totalOps,
      totalCommitMs: this.totalCommitMs,
      avgBatchSize: this.totalBatches > 0 ? this.totalOps / this.totalBatches : 0,
      maxBatchSize: this.maxBatch,
      lastBatchSize: this.lastBatch,
      fallbackRetries: this.fallbackRetries,
      timeSliceSplits: this.timeSliceSplits,
      pendingOps: this.pending.length + this.fallbackQueue.length,
    };
  }

  private clearTimer(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private clearTimers(): void {
    this.clearTimer();
    if (this.immediate !== null) {
      clearImmediate(this.immediate);
      this.immediate = null;
    }
  }

  private scheduleImmediate(): void {
    if (this.immediate !== null) return;
    this.immediate = setImmediate(() => {
      this.immediate = null;
      this.flushOneBatch();
    });
  }

  private scheduleContinuation(elapsedMs: number, timeSliced: boolean): void {
    const remaining = this.fallbackQueue.length + this.pending.length;
    if (remaining === 0) return;
    if (
      this.fallbackQueue.length > 0 ||
      timeSliced ||
      (this.maxBatchDurationMs < Infinity && elapsedMs >= this.maxBatchDurationMs)
    ) {
      // Yield via setImmediate so libuv services I/O poll (UDS/TCP/SSE sockets) and
      // advances to the next tick's timers without starving queued RPCs behind unrelated timers.
      this.clearTimer();
      this.scheduleImmediate();
      return;
    }
    if (this.pending.length >= this.maxBatchSize) {
      this.clearTimer();
      this.scheduleImmediate();
    } else if (this.timer === null && this.immediate === null) {
      this.timer = setTimeout(() => {
        this.timer = null;
        this.flushOneBatch();
      }, Math.max(0, this.windowMs));
    }
  }

  private drainFallbackItems(
    items: PendingOp[],
    t0: number,
    draining: boolean,
    ftsHealedInitial: boolean,
  ): boolean {
    let ftsHealedInFlush = ftsHealedInitial;
    let timeSliced = false;
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i]!;
      const itemHooks: Array<() => void> = [];
      const itemRollbackHooks: Array<() => void> = [];
      const itemTx: GroupCommitTx = {
        onCommit(hook: () => void) {
          itemHooks.push(hook);
        },
        onRollback(hook: () => void) {
          itemRollbackHooks.push(hook);
        },
      };
      const itemT0 = performance.now();
      let val: unknown;
      let itemCommitted = false;
      let itemErrFinal: unknown;
      for (;;) {
        itemHooks.length = 0;
        itemRollbackHooks.length = 0;
        try {
          this.db.setGroupCommitBatchContext?.({ index: 0, splitTrailing() {} });
          val = this.db.inTransaction(() => item.fn(this.db, itemTx));
          itemCommitted = true;
          break;
        } catch (itemErr) {
          itemErrFinal = itemErr;
          for (let r = itemRollbackHooks.length - 1; r >= 0; r -= 1) {
            try {
              itemRollbackHooks[r]!();
            } catch (hookErr) {
              this.reportHookError(hookErr, 'onRollback');
            }
          }
          if (
            !ftsHealedInFlush &&
            isSqliteFtsCorruptCandidate(itemErr) &&
            this.db.tryHealDerivedFts?.()
          ) {
            ftsHealedInFlush = true;
            itemErrFinal = undefined;
            continue;
          }
          break;
        } finally {
          this.db.setGroupCommitBatchContext?.(null);
        }
      }
      if (!itemCommitted) {
        item.reject(itemErrFinal);
        if (isSqliteInfraError(itemErrFinal)) {
          for (let j = i + 1; j < items.length; j += 1) {
            items[j]!.reject(itemErrFinal);
          }
          break;
        }
        if (
          !draining &&
          i + 1 < items.length &&
          this.maxBatchDurationMs < Infinity &&
          performance.now() - t0 >= this.maxBatchDurationMs
        ) {
          this.fallbackQueue.unshift(...items.slice(i + 1));
          this.timeSliceSplits += 1;
          timeSliced = true;
          break;
        }
        continue;
      }

      const itemElapsed = performance.now() - itemT0;
      this.totalBatches += 1;
      this.totalOps += 1;
      this.totalCommitMs += itemElapsed;
      this.lastBatch = 1;
      if (this.maxBatch < 1) this.maxBatch = 1;

      this.runCommitHooks(itemHooks);
      item.resolve(val);

      if (
        !draining &&
        i + 1 < items.length &&
        this.maxBatchDurationMs < Infinity &&
        performance.now() - t0 >= this.maxBatchDurationMs
      ) {
        this.fallbackQueue.unshift(...items.slice(i + 1));
        this.timeSliceSplits += 1;
        timeSliced = true;
        break;
      }
    }
    return timeSliced;
  }

  private flushOneBatch(draining = false): void {
    if (this.fallbackQueue.length === 0 && this.pending.length === 0) return;
    if (this.db.isInTransaction) {
      throw new Error('GroupCommitQueue.flushOneBatch() cannot run inside an active outer SQLite transaction');
    }
    const t0 = performance.now();
    // Preserve exact FIFO ordering: finish draining any isolated fallback items from a
    // prior failed batch item-by-item without ever re-grouping them into a failing batch.
    if (this.fallbackQueue.length > 0) {
      const items = this.fallbackQueue.splice(0, this.fallbackQueue.length);
      const sliced = this.drainFallbackItems(items, t0, draining, false);
      if (!draining && (this.fallbackQueue.length > 0 || this.pending.length > 0)) {
        this.scheduleContinuation(performance.now() - t0, sliced);
      }
      return;
    }

    const batch =
      this.pending.length <= this.maxBatchSize
        ? this.pending.splice(0, this.pending.length)
        : this.pending.splice(0, this.maxBatchSize);

    const hooks: Array<() => void> = [];
    const rollbackHooks: Array<() => void> = [];
    const results = new Array<unknown>(batch.length);
    const tx: GroupCommitTx = {
      onCommit(hook: () => void) {
        hooks.push(hook);
      },
      onRollback(hook: () => void) {
        rollbackHooks.push(hook);
      },
    };

    let committed = false;
    let batchErr: unknown;
    let ftsHealedInFlush = false;
    let timeSliced = false;
    for (;;) {
      hooks.length = 0;
      rollbackHooks.length = 0;
      let deferredFromIndex = -1;
      timeSliced = false;
      try {
        this.db.inTransaction(() => {
          for (let i = 0; i < batch.length; i += 1) {
            let splitTrailingRequested = false;
            this.db.setGroupCommitBatchContext?.({
              index: i,
              splitTrailing: () => {
                splitTrailingRequested = true;
              },
            });
            try {
              results[i] = batch[i]!.fn(this.db, tx);
            } catch (opErr) {
              if (opErr instanceof DeferToSoloBatchSignal && i > 0) {
                deferredFromIndex = i;
                break;
              }
              throw opErr;
            }
            if (splitTrailingRequested && i + 1 < batch.length) {
              deferredFromIndex = i + 1;
              break;
            }
            if (
              !draining &&
              i + 1 < batch.length &&
              this.maxBatchDurationMs < Infinity &&
              performance.now() - t0 >= this.maxBatchDurationMs
            ) {
              deferredFromIndex = i + 1;
              timeSliced = true;
              break;
            }
          }
        });
        committed = true;
        if (deferredFromIndex > 0 && deferredFromIndex < batch.length) {
          const trailing = batch.splice(deferredFromIndex);
          this.pending.unshift(...trailing);
          if (timeSliced) {
            this.timeSliceSplits += 1;
          }
        }
        break;
      } catch (err) {
        batchErr = err;
        for (let r = rollbackHooks.length - 1; r >= 0; r -= 1) {
          try {
            rollbackHooks[r]!();
          } catch (hookErr) {
            this.reportHookError(hookErr, 'onRollback');
          }
        }
        if (
          !ftsHealedInFlush &&
          isSqliteFtsCorruptCandidate(err) &&
          this.db.tryHealDerivedFts?.()
        ) {
          ftsHealedInFlush = true;
          batchErr = undefined;
          continue;
        }
        // Fallback below: isolate failing item(s) without aborting valid siblings in the batch
        break;
      } finally {
        this.db.setGroupCommitBatchContext?.(null);
      }
    }

    if (committed) {
      const elapsed = performance.now() - t0;
      this.totalBatches += 1;
      this.totalOps += batch.length;
      this.totalCommitMs += elapsed;
      this.lastBatch = batch.length;
      if (batch.length > this.maxBatch) this.maxBatch = batch.length;

      this.runCommitHooks(hooks);
      for (let i = 0; i < batch.length; i += 1) {
        batch[i].resolve(results[i]);
      }
      if (!draining && (this.fallbackQueue.length > 0 || this.pending.length > 0)) {
        this.scheduleContinuation(performance.now() - t0, timeSliced);
      }
      return;
    }

    // Fail fast on SQLite infrastructure errors (BUSY/FULL/IOERR/CORRUPT/READONLY/CANTOPEN):
    // retrying BEGIN IMMEDIATE up to 32x per item amplifies lock contention and stalls the event loop.
    if (isSqliteInfraError(batchErr)) {
      for (let i = 0; i < batch.length; i += 1) {
        batch[i].reject(batchErr);
      }
      if (!draining && (this.fallbackQueue.length > 0 || this.pending.length > 0)) {
        this.scheduleContinuation(performance.now() - t0, false);
      }
      return;
    }

    if (batch.length === 1) {
      batch[0]!.reject(batchErr);
      if (!draining && (this.fallbackQueue.length > 0 || this.pending.length > 0)) {
        this.scheduleContinuation(performance.now() - t0, false);
      }
      return;
    }

    this.fallbackRetries += 1;
    timeSliced = this.drainFallbackItems(batch, t0, draining, ftsHealedInFlush);
    if (!draining && (this.fallbackQueue.length > 0 || this.pending.length > 0)) {
      this.scheduleContinuation(performance.now() - t0, timeSliced);
    }
  }

  private reportHookError(err: unknown, label: 'onCommit' | 'onRollback'): void {
    if (this.onHookError) {
      try {
        this.onHookError(err);
      } catch {
        // Never let error reporter abort sibling hooks or leave batch Promises unsettled
      }
    } else {
      console.error(`[GroupCommitQueue] ${label} hook error:`, err);
    }
  }

  private runCommitHooks(hooks: ReadonlyArray<() => void>): void {
    for (let i = 0; i < hooks.length; i += 1) {
      try {
        hooks[i]();
      } catch (err) {
        this.reportHookError(err, 'onCommit');
      }
    }
  }
}
