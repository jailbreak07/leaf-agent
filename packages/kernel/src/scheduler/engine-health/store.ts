import type { StatementSync } from "node:sqlite";
import { areEngineKeysEquivalent, normalizeCanonicalEngineKey } from "../../../../platform/src/index.ts";
import type { KernelDb } from "../../store/db.ts";
import type { GroupCommitTx } from "../../store/group-commit.ts";
import { actorEngineCandidates, normalizeEngineId, resolveProviderCircuitKey, DEFAULT_PROVIDER_CIRCUIT_KEY } from "./normalization.ts";
import type { EngineHealthRecord, EngineHaltInput, EngineHaltResult, EngineResetResult, EngineHealthState } from "./types.ts";
interface RawEngineHealthRow {
  engine: string;
  state: string;
  reason: string | null;
  error_code: string | null;
  tripped_at: number | null;
  tripped_by_actor: string | null;
  updated_at: number;
}
function rowToRecord(row: RawEngineHealthRow): EngineHealthRecord {
  return {
    engine: row.engine,
    state: row.state === "halted_fatal" ? "halted_fatal" : "healthy",
    reason: row.reason ?? null,
    errorCode: row.error_code ?? null,
    trippedAt: row.tripped_at !== null && row.tripped_at !== undefined ? Number(row.tripped_at) : null,
    trippedByActor: row.tripped_by_actor ?? null,
    updatedAt: Number(row.updated_at),
  };
}
interface StagedEngineChange {
  readonly record: EngineHealthRecord | null;
  readonly updatedAt: number;
  readonly stagedInTx: boolean;
  readonly hasRollbackHook: boolean;
}
export class EngineHealthStore {
  private readonly db: KernelDb;
  private readonly stmtGet: StatementSync;
  private readonly stmtListAll: StatementSync;
  private readonly stmtListHalted: StatementSync;
  private readonly stmtHalt: StatementSync;
  private readonly stmtReset: StatementSync;
  private readonly haltedCache = new Map<string, EngineHealthRecord>();
  private readonly stagedTxChanges = new Map<string, StagedEngineChange>();

  constructor(db: KernelDb) {
    this.db = db;
    this.stmtGet = db.raw.prepare(
      `SELECT engine, state, reason, error_code, tripped_at, tripped_by_actor, updated_at
       FROM engine_health WHERE engine = ?`,
    );
    this.stmtListAll = db.raw.prepare(
      `SELECT engine, state, reason, error_code, tripped_at, tripped_by_actor, updated_at
       FROM engine_health ORDER BY engine ASC`,
    );
    this.stmtListHalted = db.raw.prepare(
      `SELECT engine, state, reason, error_code, tripped_at, tripped_by_actor, updated_at
       FROM engine_health WHERE state = 'halted_fatal' ORDER BY engine ASC`,
    );
    this.stmtHalt = db.raw.prepare(
      `INSERT INTO engine_health (engine, state, reason, error_code, tripped_at, tripped_by_actor, updated_at)
       VALUES (?, 'halted_fatal', ?, ?, ?, ?, ?)
       ON CONFLICT(engine) DO UPDATE SET
         state = 'halted_fatal',
         reason = excluded.reason,
         error_code = excluded.error_code,
         tripped_at = COALESCE(engine_health.tripped_at, excluded.tripped_at),
         tripped_by_actor = COALESCE(engine_health.tripped_by_actor, excluded.tripped_by_actor),
         updated_at = excluded.updated_at`,
    );
    this.stmtReset = db.raw.prepare(
      `INSERT INTO engine_health (engine, state, reason, error_code, tripped_at, tripped_by_actor, updated_at)
       VALUES (?, 'healthy', NULL, NULL, NULL, NULL, ?)
       ON CONFLICT(engine) DO UPDATE SET
         state = 'healthy',
         reason = NULL,
         error_code = NULL,
         tripped_at = NULL,
         tripped_by_actor = NULL,
         updated_at = excluded.updated_at`,
    );
    this.hydrateFromDb();
  }

  hydrateFromDb(): void {
    this.stagedTxChanges.clear();
    this.haltedCache.clear();
    const rows = this.stmtListHalted.all() as unknown as RawEngineHealthRow[];
    for (const row of rows) {
      const rec = rowToRecord(row);
      this.haltedCache.set(rec.engine, rec);
    }
  }

  private isDbInTransaction(): boolean {
    return Boolean(this.db.isInTransaction || this.db.raw.isTransaction);
  }

  /**
   * Reconciles uncommitted staged entries if an outer SQLite transaction aborted without
   * firing `tx.onRollback` (e.g. direct `db.inTransaction` callers passing `{ onCommit }` only).
   * Zero-cost no-op in steady state (`stagedTxChanges.size === 0`) and zero SQLite round-trips
   * inside active `GroupCommitQueue` batches (`inTx && staged.hasRollbackHook`).
   */
  private reconcileStagedTxChanges(): void {
    if (this.stagedTxChanges.size === 0) return;
    const inTx = this.isDbInTransaction();
    for (const [eng, staged] of [...this.stagedTxChanges.entries()]) {
      if (staged.stagedInTx && !inTx) {
        this.stagedTxChanges.delete(eng);
        continue;
      }
      if (inTx && staged.hasRollbackHook) {
        continue;
      }
      const row = this.stmtGet.get(eng) as RawEngineHealthRow | undefined;
      if (staged.record !== null) {
        const stillHalted =
          row !== undefined &&
          row.state === "halted_fatal" &&
          Number(row.updated_at) === staged.updatedAt &&
          (row.reason ?? null) === staged.record.reason &&
          (row.error_code ?? null) === staged.record.errorCode;
        if (!stillHalted) {
          this.stagedTxChanges.delete(eng);
        }
      } else {
        const stillHealthy = row !== undefined && row.state === "healthy" && Number(row.updated_at) === staged.updatedAt;
        if (!stillHealthy) {
          this.stagedTxChanges.delete(eng);
        }
      }
    }
  }

  private getEffectiveHalted(engineKey: string): EngineHealthRecord | null {
    const staged = this.stagedTxChanges.get(engineKey);
    if (staged !== undefined) {
      return staged.record && staged.record.state === "halted_fatal" ? staged.record : null;
    }
    const committed = this.haltedCache.get(engineKey);
    return committed && committed.state === "halted_fatal" ? committed : null;
  }

  getStatus(rawEngine: string): EngineHealthRecord {
    const engine = normalizeEngineId(rawEngine);
    if (!engine) {
      const err = new Error("engine must be a non-empty string") as Error & {
        code?: string;
      };
      err.code = "INVALID_ENGINE";
      throw err;
    }
    const row = this.stmtGet.get(engine) as RawEngineHealthRow | undefined;
    if (row && row.state === "halted_fatal") {
      return rowToRecord(row);
    }
    const haltedRows = this.stmtListHalted.all() as unknown as RawEngineHealthRow[];
    for (const haltedRow of haltedRows) {
      if (areEngineKeysEquivalent(haltedRow.engine, engine)) {
        return rowToRecord(haltedRow);
      }
    }
    if (!row) {
      return {
        engine,
        state: "healthy",
        reason: null,
        errorCode: null,
        trippedAt: null,
        trippedByActor: null,
        updatedAt: 0,
      };
    }
    return rowToRecord(row);
  }

  listAll(): EngineHealthRecord[] {
    const rows = this.stmtListAll.all() as unknown as RawEngineHealthRow[];
    return rows.map(rowToRecord);
  }

  listHaltedEngines(): string[] {
    if (this.stagedTxChanges.size > 0) {
      this.reconcileStagedTxChanges();
    }
    if (this.stagedTxChanges.size === 0) {
      return [...this.haltedCache.keys()];
    }
    const keys = new Set<string>(this.haltedCache.keys());
    for (const [eng, staged] of this.stagedTxChanges) {
      if (staged.record && staged.record.state === "halted_fatal") {
        keys.add(eng);
      } else {
        keys.delete(eng);
      }
    }
    return [...keys];
  }

  /**
   * Fast in-memory check (hydrated from SQLite + intra-tx staged changes) whether any engine
   * canonically equivalent to `rawEngine` (e.g. `pool:claude` ↔ `delegate:claude`,
   * `api:gemini` ↔ `api:google`) is `halted_fatal`.
   */
  findHaltedForEngine(rawEngine: string | null | undefined): EngineHealthRecord | null {
    if (this.stagedTxChanges.size > 0) {
      this.reconcileStagedTxChanges();
    }
    if (this.haltedCache.size === 0 && this.stagedTxChanges.size === 0) return null;
    const normalized = normalizeEngineId(rawEngine);
    if (normalized) {
      const exact = this.getEffectiveHalted(normalized);
      if (exact) return exact;
    }
    const targetCanonical = normalizeCanonicalEngineKey(rawEngine);
    if (!targetCanonical) return null;
    if (this.stagedTxChanges.size === 0) {
      for (const rec of this.haltedCache.values()) {
        if (rec.state === "halted_fatal" && areEngineKeysEquivalent(rec.engine, targetCanonical)) {
          return rec;
        }
      }
      return null;
    }
    for (const staged of this.stagedTxChanges.values()) {
      const rec = staged.record;
      if (rec && rec.state === "halted_fatal" && areEngineKeysEquivalent(rec.engine, targetCanonical)) {
        return rec;
      }
    }
    for (const [eng, rec] of this.haltedCache) {
      if (this.stagedTxChanges.has(eng)) continue;
      if (rec.state === "halted_fatal" && areEngineKeysEquivalent(rec.engine, targetCanonical)) {
        return rec;
      }
    }
    return null;
  }

  /**
   * Fast in-memory check (hydrated from SQLite + intra-tx staged changes) whether any engine
   * bound to `model` is `halted_fatal`.
   */
  findHaltedForModel(model: string | null | undefined, defaultModel?: string | null): EngineHealthRecord | null {
    if (this.stagedTxChanges.size > 0) {
      this.reconcileStagedTxChanges();
    }
    if (this.haltedCache.size === 0 && this.stagedTxChanges.size === 0) return null;
    const canonical = resolveProviderCircuitKey(model, defaultModel);
    if (canonical && canonical !== DEFAULT_PROVIDER_CIRCUIT_KEY) {
      const hit = this.findHaltedForEngine(canonical);
      if (hit) return hit;
    }
    for (const candidate of actorEngineCandidates(model, defaultModel)) {
      const hit = this.getEffectiveHalted(candidate);
      if (hit) return hit;
    }
    return null;
  }

  /**
   * Persist threshold-1 fatal halt for an engine. Zero retry, zero rotation.
   * When `tx` is provided, stages the halt immediately for intra-transaction visibility
   * (`turn.acquire` in the same `GroupCommitQueue` batch) while deferring permanent
   * `haltedCache` mutation to `tx.onCommit(...)` and reverting cleanly on rollback.
   */
  haltEngine(input: EngineHaltInput, tx?: GroupCommitTx): EngineHaltResult {
    if (this.stagedTxChanges.size > 0) {
      this.reconcileStagedTxChanges();
    }
    const engine = normalizeEngineId(input.engine);
    if (!engine) {
      const err = new Error("engine must be a non-empty string") as Error & {
        code?: string;
      };
      err.code = "INVALID_ENGINE";
      throw err;
    }
    const now = input.now ?? Date.now();
    const reason = input.reason.trim() || "account_fatal";
    const errorCode = input.errorCode?.trim() || "ENGINE_HALTED_FATAL";
    const trippedByActor = input.trippedByActor?.trim() || null;

    const existing = this.stmtGet.get(engine) as RawEngineHealthRow | undefined;
    const alreadyHalted =
      existing?.state === "halted_fatal" ||
      (this.stmtListHalted.all() as unknown as RawEngineHealthRow[]).some((row) => areEngineKeysEquivalent(row.engine, engine));

    this.stmtHalt.run(engine, reason, errorCode, now, trippedByActor, now);
    const updatedRow = this.stmtGet.get(engine) as RawEngineHealthRow | undefined;
    if (!updatedRow) throw new Error("Missing RawEngineHealthRow after write");
    const rec = rowToRecord(updatedRow);
    const effectiveTx = tx ?? input.tx;
    if (effectiveTx) {
      const prevStaged = this.stagedTxChanges.get(rec.engine);
      const stagedEntry: StagedEngineChange = {
        record: rec,
        updatedAt: rec.updatedAt,
        stagedInTx: this.isDbInTransaction(),
        hasRollbackHook: typeof effectiveTx.onRollback === "function",
      };
      this.stagedTxChanges.set(rec.engine, stagedEntry);
      effectiveTx.onRollback?.(() => {
        if (this.stagedTxChanges.get(rec.engine) === stagedEntry) {
          if (prevStaged !== undefined) {
            this.stagedTxChanges.set(rec.engine, prevStaged);
          } else {
            this.stagedTxChanges.delete(rec.engine);
          }
        }
      });
      effectiveTx.onCommit(() => {
        if (this.stagedTxChanges.get(rec.engine) === stagedEntry) {
          this.stagedTxChanges.delete(rec.engine);
        }
        this.haltedCache.set(rec.engine, rec);
      });
    } else {
      this.stagedTxChanges.delete(rec.engine);
      this.haltedCache.set(rec.engine, rec);
    }
    return { ...rec, alreadyHalted };
  }

  /**
   * Explicit operator recovery: transition an engine (and any canonically equivalent halted aliases,
   * e.g. `pool:claude` ↔ `delegate:claude`, `api:gemini` ↔ `api:google`) back to `healthy`.
   * When `tx` is provided, stages the reset for intra-transaction visibility while deferring
   * permanent `haltedCache` deletion to `tx.onCommit(...)` and reverting cleanly on rollback.
   */
  resetEngine(rawEngine: string, now: number = Date.now(), tx?: GroupCommitTx): EngineResetResult {
    if (this.stagedTxChanges.size > 0) {
      this.reconcileStagedTxChanges();
    }
    const engine = normalizeEngineId(rawEngine);
    if (!engine) {
      const err = new Error("engine must be a non-empty string") as Error & {
        code?: string;
      };
      err.code = "INVALID_ENGINE";
      throw err;
    }
    const existing = this.stmtGet.get(engine) as RawEngineHealthRow | undefined;
    const haltedRows = this.stmtListHalted.all() as unknown as RawEngineHealthRow[];
    const matchingHalted = haltedRows.filter((row) => areEngineKeysEquivalent(row.engine, engine));
    const previousState: EngineHealthState = existing?.state === "halted_fatal" || matchingHalted.length > 0 ? "halted_fatal" : "healthy";

    const enginesToReset = new Set<string>();
    for (const row of matchingHalted) {
      enginesToReset.add(row.engine);
    }
    if (existing || enginesToReset.size === 0) {
      enginesToReset.add(engine);
    }
    for (const target of enginesToReset) {
      this.stmtReset.run(target, now);
    }

    const primaryEngine = existing?.state === "halted_fatal" ? engine : (matchingHalted[0]?.engine ?? engine);
    const updatedRow = this.stmtGet.get(primaryEngine) as RawEngineHealthRow | undefined;
    if (!updatedRow) throw new Error("Missing RawEngineHealthRow after write");
    const rec = rowToRecord(updatedRow);
    const stagedResetKeys = [...enginesToReset];
    const clearedKeys = [...new Set([...enginesToReset, engine])];
    if (tx) {
      const prevStagedByKey = new Map<string, StagedEngineChange | undefined>();
      const stagedEntriesByKey = new Map<string, StagedEngineChange>();
      const stagedInTx = this.isDbInTransaction();
      const hasRollbackHook = typeof tx.onRollback === "function";
      for (const key of stagedResetKeys) {
        prevStagedByKey.set(key, this.stagedTxChanges.get(key));
        const stagedEntry: StagedEngineChange = {
          record: null,
          updatedAt: now,
          stagedInTx,
          hasRollbackHook,
        };
        stagedEntriesByKey.set(key, stagedEntry);
        this.stagedTxChanges.set(key, stagedEntry);
      }
      tx.onRollback?.(() => {
        for (const [key, stagedEntry] of stagedEntriesByKey) {
          if (this.stagedTxChanges.get(key) === stagedEntry) {
            const prev = prevStagedByKey.get(key);
            if (prev !== undefined) {
              this.stagedTxChanges.set(key, prev);
            } else {
              this.stagedTxChanges.delete(key);
            }
          }
        }
      });
      tx.onCommit(() => {
        for (const [key, stagedEntry] of stagedEntriesByKey) {
          if (this.stagedTxChanges.get(key) === stagedEntry) {
            this.stagedTxChanges.delete(key);
          }
        }
        for (const key of clearedKeys) {
          this.haltedCache.delete(key);
        }
      });
    } else {
      for (const key of clearedKeys) {
        this.stagedTxChanges.delete(key);
        this.haltedCache.delete(key);
      }
    }
    return { ...rec, previousState };
  }
}
