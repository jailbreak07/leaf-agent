import path from 'node:path';
import { errorMessage, getErrnoCode } from '../runner-primitives.ts';
import {
  MAX_AUTH_QUARANTINE_MS,
  MAX_RUNTIME_VENDOR_RETRY_AFTER_MS,
  type RuntimeRegistryAlert,
} from '../runtime-registry-policies.ts';
import {
  LOCKS_DIR_NAME,
  STATE_FILE_NAME,
  STATE_LOCK_NAME,
  applyMutationOpsToPersistedState,
  getStateFileSignature,
  loadPersistedRuntimeStates,
  persistRuntimeStateWithLock,
  readPersistedRuntimeStateSync,
  syncImmutableHaltSentinels,
  type PersistedRuntimeStateEntry,
  type RuntimeStateMutationOp,
} from '../runtime-registry-store.ts';
import type { RuntimePool } from './pool.ts';
import { reconcilePoolState } from './reconciliation.ts';

/** Serializes writes and replays unflushed local mutations over peer commits. */
export class RuntimePersistence {
  private lastLocksDirMtimeMs = -1;
  private lastStateFileSig: string | null = null;
  private lastCommittedStateRev = 0;
  private persistInFlight = false;
  private pendingPersist = false;
  private inFlightBatchOps: RuntimeStateMutationOp[] = [];
  private pendingOps: RuntimeStateMutationOp[] = [];
  private persistChain: Promise<void> = Promise.resolve();
  persistErrorCount = 0;
  lastPersistErrorAt: number | null = null;
  lastPersistErrorCode: string | null = null;

  readonly #pool: RuntimePool;

  constructor(pool: RuntimePool) {
    this.#pool = pool;
  }

  private getStateFilePath(): string | null { return this.#pool.dataDir ? path.join(this.#pool.dataDir, STATE_FILE_NAME) : null; }
  getLocksDirPath(): string | null { return this.#pool.dataDir ? path.join(this.#pool.dataDir, LOCKS_DIR_NAME) : null; }
  private getStateLockPath(): string | null {
    const locksDir = this.getLocksDirPath();
    return locksDir ? path.join(locksDir, STATE_LOCK_NAME) : null;
  }

  async flushPersistedState(): Promise<void> {
    const hadQueuedAtStart = this.pendingOps.length > 0;
    let retryAttempted = false;
    while (true) {
      const chain = this.persistChain;
      await chain;
      // A failed pass deliberately stops instead of spinning on a permanent
      // filesystem error, but it leaves the exact mutation batch queued. An
      // explicit flush is the retry boundary once the transient fault clears.
      if (!this.persistInFlight && this.pendingOps.length > 0 && hadQueuedAtStart && !retryAttempted) {
        retryAttempted = true;
        this.pendingPersist = true;
        this.startPersistPass();
        continue;
      }
      if (!this.persistInFlight && !this.pendingPersist && this.persistChain === chain) {
        return;
      }
    }
  }

  loadPersistedState(): void {
    const statePath = this.getStateFilePath();
    if (!statePath) return;
    const nowMs = this.#pool.now();
    const { wasCorrupt, fileSig } = loadPersistedRuntimeStates({
      statePath,
      states: this.#pool.states,
      nowMs,
      maxVendorRetryAfterMs: MAX_RUNTIME_VENDOR_RETRY_AFTER_MS,
      maxAuthQuarantineMs: MAX_AUTH_QUARANTINE_MS,
      onCorrupt: (corruptBasename, errMsg) => {
        this.#pool.emitAlert({
          level: 'critical',
          code: 'runtime_state_corrupt',
          message: `Corrupt runtime-state.json renamed to ${corruptBasename} and re-initialized cleanly (${errMsg})`,
          ts: this.#pool.now(),
        });
      },
    });
    for (const [id, st] of this.#pool.states.entries()) {
      this.#pool.syncAuthProbationCacheFromState(id, st, nowMs);
    }
    this.lastStateFileSig = fileSig;
    if (wasCorrupt) {
      this.enqueuePersistOps([{ kind: 'reinit_corrupt', profileIds: this.#pool.profiles.map((p) => p.id) }]);
    }
  }

  private clonePersistedRuntimes(
    src: Readonly<Record<string, PersistedRuntimeStateEntry>>,
  ): Record<string, PersistedRuntimeStateEntry> {
    const out: Record<string, PersistedRuntimeStateEntry> = {};
    for (const [id, entry] of Object.entries(src)) {
      let clonedFam: Record<string, { cooldownUntil: number; consecutive429s: number; last429AtMs?: number; failureId?: string; failureRev?: number }> | undefined;
      if (entry.cooldownByFamily) {
        clonedFam = {};
        for (const [fam, fEntry] of Object.entries(entry.cooldownByFamily)) {
          clonedFam[fam] = { ...fEntry };
        }
      }
      let clonedModelFam: PersistedRuntimeStateEntry['modelUnavailableByFamily'];
      if (entry.modelUnavailableByFamily) {
        clonedModelFam = {};
        for (const [fam, fEntry] of Object.entries(entry.modelUnavailableByFamily)) {
          clonedModelFam[fam] = { ...fEntry };
        }
      }
      out[id] = {
        ...entry,
        ...(clonedFam ? { cooldownByFamily: clonedFam } : {}),
        ...(clonedModelFam ? { modelUnavailableByFamily: clonedModelFam } : {}),
      };
    }
    return out;
  }

  /**
   * Reconciles a committed disk snapshot (`runtimes`) into local in-memory `this.#pool.states`,
   * replaying any local unflushed ops (`inFlightBatchOps` + `pendingOps`) on top while
   * preserving `inFlight`, halt sentinels, monotonic `healthGeneration`, and `lastUsedAt`.
   */
  private reconcileCommittedRuntimeStates(
    committedRuntimes: Readonly<Record<string, PersistedRuntimeStateEntry>>,
    committedRev: number,
    nowMs: number,
  ): void {
    if (committedRev > this.lastCommittedStateRev) {
      this.lastCommittedStateRev = committedRev;
    }
    const localUnflushed =
      this.inFlightBatchOps.length > 0 || this.pendingOps.length > 0
        ? [...this.inFlightBatchOps, ...this.pendingOps]
        : null;
    const effectiveRuntimes = localUnflushed
      ? applyMutationOpsToPersistedState({
          runtimes: this.clonePersistedRuntimes(committedRuntimes),
          stateRevision: Math.max(this.lastCommittedStateRev, committedRev),
          ops: localUnflushed,
          nowMs,
          maxVendorRetryAfterMs: MAX_RUNTIME_VENDOR_RETRY_AFTER_MS,
          maxAuthQuarantineMs: MAX_AUTH_QUARANTINE_MS,
        }).runtimes
      : committedRuntimes;
    reconcilePoolState(this.#pool, committedRuntimes, effectiveRuntimes, nowMs);
  }

  /**
   * Stat-guarded cross-process reconciliation of committed `runtime-state.json` before
   * mutable admission (`acquire`, `refreshState`, `getSnapshots`, `probeFailoverAvailability`).
   * Safely ignores `ENOENT`/non-files/transient parse errors; never called by pure `observeSnapshots`.
   */
  syncCommittedStateFromDisk(nowMs: number): void {
    const statePath = this.getStateFilePath();
    if (!statePath) return;
    const sig = getStateFileSignature(statePath);
    if (!sig || sig === this.lastStateFileSig) return;
    const res = readPersistedRuntimeStateSync({
      statePath,
      nowMs,
      maxVendorRetryAfterMs: MAX_RUNTIME_VENDOR_RETRY_AFTER_MS,
      maxAuthQuarantineMs: MAX_AUTH_QUARANTINE_MS,
    });
    if (!res.ok) return;
    this.reconcileCommittedRuntimeStates(res.runtimes, res.stateRevision, nowMs);
    this.lastStateFileSig = res.fileSig;
  }

  loadImmutableHaltSentinels(): void {
    const locksDir = this.getLocksDirPath();
    if (!locksDir) return;
    this.lastLocksDirMtimeMs = syncImmutableHaltSentinels({
      locksDir,
      profileIds: this.#pool.profiles.map((p) => p.id),
      states: this.#pool.states,
      nowMs: this.#pool.now(),
      lastLocksDirMtimeMs: this.lastLocksDirMtimeMs,
    });
  }

  /**
   * Drops uncommitted `record_*` ops that were already superseded by a later local `clear_*`
   * for the same runtime (and model family), so a failed/requeued expired fault is never
   * replayed to disk only to overwrite a peer's newer fault ID or defeat compare-and-clear.
   */
  private coalescePendingOps(ops: readonly RuntimeStateMutationOp[]): RuntimeStateMutationOp[] {
    if (ops.length <= 1) return [...ops];
    const clearedFamilies = new Set<string>();
    const clearedModelFamilies = new Set<string>();
    const clearedGlobals = new Set<string>();
    const clearedAuths = new Set<string>();
    const clearedProbations = new Set<string>();
    const keptReversed: RuntimeStateMutationOp[] = [];
    for (let i = ops.length - 1; i >= 0; i -= 1) {
      const op = ops[i]!;
      switch (op.kind) {
        case 'clear_family_429':
          clearedFamilies.add(`${op.runtimeId}\0${op.family}`);
          keptReversed.push(op);
          break;
        case 'record_family_429':
          if (!clearedFamilies.has(`${op.runtimeId}\0${op.family}`)) {
            keptReversed.push(op);
          }
          break;
        case 'clear_model_unavailable':
          clearedModelFamilies.add(`${op.runtimeId}\0${op.family}`);
          keptReversed.push(op);
          break;
        case 'record_model_unavailable':
          if (!clearedModelFamilies.has(`${op.runtimeId}\0${op.family}`)) {
            keptReversed.push(op);
          }
          break;
        case 'clear_global_429':
          clearedGlobals.add(op.runtimeId);
          keptReversed.push(op);
          break;
        case 'record_global_429':
          if (!clearedGlobals.has(op.runtimeId)) {
            keptReversed.push(op);
          }
          break;
        case 'clear_auth_quarantine':
          clearedAuths.add(op.runtimeId);
          clearedProbations.add(op.runtimeId);
          keptReversed.push(op);
          break;
        case 'record_auth_expired':
          if (!clearedAuths.has(op.runtimeId)) {
            clearedProbations.add(op.runtimeId);
            keptReversed.push(op);
          }
          break;
        case 'clear_auth_probation':
          clearedProbations.add(op.runtimeId);
          keptReversed.push(op);
          break;
        case 'record_auth_probation':
          if (!clearedProbations.has(op.runtimeId)) {
            keptReversed.push(op);
          }
          break;
        default:
          keptReversed.push(op);
          break;
      }
    }
    keptReversed.reverse();
    return keptReversed;
  }

  private getEnabledPoolsMap(): Record<string, string[]> | undefined {
    if (this.#pool.profiles.length === 0) return undefined;
    const pools: Record<string, string[]> = {};
    for (const p of this.#pool.profiles) {
      const key = p.agentType.trim().toLowerCase();
      if (!key) continue;
      if (!pools[key]) pools[key] = [];
      if (p.enabled) pools[key]!.push(p.id);
    }
    return pools;
  }

  enqueuePersistOps(ops: readonly RuntimeStateMutationOp[]): void {
    if (ops.length === 0) return;
    if (!this.getStateFilePath() || !this.getStateLockPath() || !this.#pool.dataDir) return;
    this.pendingOps = this.coalescePendingOps([...this.pendingOps, ...ops]);
    if (this.persistInFlight) {
      this.pendingPersist = true;
      return;
    }
    this.startPersistPass();
  }

  private startPersistPass(): void {
    const statePath = this.getStateFilePath();
    const lockPath = this.getStateLockPath();
    if (!statePath || !lockPath || !this.#pool.dataDir || this.pendingOps.length === 0) return;
    const runPass = (): Promise<void> => {
      const batchOps = this.coalescePendingOps(this.pendingOps.splice(0, this.pendingOps.length));
      this.inFlightBatchOps = batchOps;
      this.pendingPersist = false;
      this.persistInFlight = true;
      return persistRuntimeStateWithLock({
        dataDir: this.#pool.dataDir!,
        lockPath,
        statePath,
        ops: batchOps,
        pools: this.getEnabledPoolsMap(),
        now: this.#pool.now,
        maxVendorRetryAfterMs: MAX_RUNTIME_VENDOR_RETRY_AFTER_MS,
        maxAuthQuarantineMs: MAX_AUTH_QUARANTINE_MS,
      })
        .then((committed) => {
          this.inFlightBatchOps = [];
          if (committed) {
            this.reconcileCommittedRuntimeStates(committed.runtimes, committed.stateRevision, this.#pool.now());
            this.lastStateFileSig = committed.fileSig;
          }
        })
        .catch((err) => {
          this.inFlightBatchOps = [];
          // Preserve exact op ordering on transient write failure without spinning in a hot loop,
          // dropping any uncommitted record_* ops already superseded by a queued clear_*.
          this.pendingOps = this.coalescePendingOps([...batchOps, ...this.pendingOps]);
          this.persistErrorCount += 1;
          const ts = this.#pool.now();
          this.lastPersistErrorAt = ts;
          const errCode = getErrnoCode(err) ?? null;
          this.lastPersistErrorCode = errCode;
          const errMsg = errorMessage(err);
          const alert: RuntimeRegistryAlert = {
            level: 'critical',
            code: 'runtime_state_persist_failed',
            ts,
            message: `Failed to persist runtime state (errorCount=${this.persistErrorCount}${errCode ? `, errno=${errCode}` : ''}): ${errMsg}`,
          };
          if (this.#pool.onAlert) {
            this.#pool.emitAlert(alert);
          } else {
            try {
              console.error(JSON.stringify({ event: 'runtime.alert', ...alert }));
            } catch {
              // ignore logging failures
            }
          }
        })
        .finally(() => {
          if (this.pendingPersist && this.pendingOps.length > 0) {
            this.persistChain = runPass();
          } else {
            this.persistInFlight = false;
          }
        });
    };
    this.persistChain = runPass();
  }
}
