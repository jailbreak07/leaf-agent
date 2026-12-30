import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import type { DatabaseSync, StatementSync } from 'node:sqlite';
import {
  LatencyHistogram,
  PrivateFileError,
  readRegularFileStrictSync,
  writeAtomicPrivateFileSync,
} from '../../../../platform/src/index.ts';
import { isSqliteBusyError } from './sqlite-errors.ts';

function readDbMarker(file: string): string | null {
  try {
    return readRegularFileStrictSync(file, { maxBytes: 128 });
  } catch (err) {
    if (err instanceof PrivateFileError && err.code === 'ENOENT') return null;
    throw err;
  }
}

const DB_COMMIT_GENERATION_META_KEY = 'db_commit_generation';
const DB_GENERATION_WIDTH = 20;
const DB_GENERATION_BYTES = DB_GENERATION_WIDTH + 1;
const DB_GENERATION_INTENT_MAX_BYTES = 256;

interface DbGenerationIntent {
  generation: number | null;
  token: string;
}

function readDbGenerationMarker(raw: string): number | null {
  const value = raw.trim();
  if (!/^\d+$/.test(value)) return null;
  const generation = Number(value);
  return Number.isSafeInteger(generation) && generation >= 0 ? generation : null;
}

/** Tracks commit generations and the crash-recovery markers for one SQLite handle. */
export class DbGeneration {
  private readonly raw: DatabaseSync;
  private readonly normalizedDbPath: string | null;
  private readonly close: () => void;
  private readonly dbGenerationPath: string | null;
  private readonly dbGenerationIntentPath: string | null;
  private dbGenerationFd: number | null = null;
  private readonly writeLockLatency = new LatencyHistogram();
  private writeBusyErrors = 0;
  private stmtKernelMetaGet?: StatementSync;
  private stmtKernelMetaUpsert?: StatementSync;
  private stmtTotalChanges?: StatementSync;
  private cachedDbEpoch: string | null = null;
  private lastCommittedGenTotalChanges = 0;
  private firstWriteMarkerPending = false;

  constructor(raw: DatabaseSync, normalizedDbPath: string | null, close: () => void) {
    this.raw = raw;
    this.normalizedDbPath = normalizedDbPath;
    this.close = close;
    this.dbGenerationPath = this.normalizedDbPath
      ? `${this.normalizedDbPath}-epoch-generation`
      : null;
    this.dbGenerationIntentPath = this.dbGenerationPath
      ? `${this.dbGenerationPath}-intent`
      : null;
  }

  captureBaseline(): void {
    this.cachedDbEpoch = this.readDbEpoch();
    this.lastCommittedGenTotalChanges = this.readTotalChanges();
  }

  hasUntrackedChanges(): boolean {
    return this.readTotalChanges() > this.lastCommittedGenTotalChanges;
  }

  get needsFirstWriteMarker(): boolean {
    return this.firstWriteMarkerPending;
  }

  commitChanges(commitGenerationRequested: boolean): void {
    const currentEpoch = this.readDbEpoch();
    const epochChanged = currentEpoch !== this.cachedDbEpoch;
    const useIntentCommit = commitGenerationRequested || epochChanged;
    const currentGeneration = this.readDbCommitGeneration();
    if (useIntentCommit) {
      this.commitDbGeneration(currentGeneration);
    } else {
      this.commitDbGenerationFast(currentGeneration);
    }
    // Only update in-memory epoch cache AFTER SQLite COMMIT succeeds.
    if (epochChanged) {
      this.cachedDbEpoch = currentEpoch;
    }
  }

  /** Record changes committed outside the normal transaction wrapper. */
  recordExternalCommit({ refreshEpoch }: { refreshEpoch: boolean }): void {
    this.beginImmediate();
    try {
      this.reconcileDbGenerationIntent();
      this.commitDbGeneration(this.readDbCommitGeneration());
      if (refreshEpoch) this.cachedDbEpoch = this.readDbEpoch();
    } catch (err) {
      this.rollbackWriteTransaction();
      throw err;
    }
  }

  readTotalChanges(): number {
    this.stmtTotalChanges ??= this.raw.prepare('SELECT total_changes() AS n');
    return Number((this.stmtTotalChanges.get() as { n: number }).n);
  }

  /**
   * Flushes OS page-cache WAL commit frames to stable storage under `PRAGMA synchronous = NORMAL`
   * before physical erasure of vault secrets, deliverables, uploads, or attachments.
   */
  syncWal(): void {
    if (!this.normalizedDbPath) return;
    // Use SQLite's own descriptors. A PASSIVE checkpoint can make no progress
    // behind a pinned reader. A FULL-synchronous generation commit flushes the
    // preceding WAL frames too, without copying an unbounded WAL into state.db.
    const previous = Number(this.raw.prepare('PRAGMA synchronous').get()!.synchronous);
    this.raw.exec('PRAGMA synchronous = FULL');
    try {
      this.beginImmediate();
      this.reconcileDbGenerationIntent();
      this.commitDbGenerationFast(this.readDbCommitGeneration());
    } catch (err) {
      this.rollbackWriteTransaction();
      throw err; // Keep the staged files for recovery if the barrier failed.
    } finally {
      this.raw.exec(`PRAGMA synchronous = ${previous}`);
    }
  }

  readKernelMetaValue(key: string): unknown {
    this.stmtKernelMetaGet ??= this.raw.prepare('SELECT val FROM kernel_meta WHERE key = ?');
    return (this.stmtKernelMetaGet.get(key) as { val?: unknown } | undefined)?.val;
  }

  private readDbEpoch(): string | null {
    const value = this.readKernelMetaValue('db_epoch');
    return typeof value === 'string' && value.length > 0 ? value : null;
  }

  writeKernelMetaValue(key: string, val: string, now: number): void {
    this.stmtKernelMetaUpsert ??= this.raw.prepare(
      `INSERT INTO kernel_meta (key, val, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET val = excluded.val, updated_at = excluded.updated_at`,
    );
    this.stmtKernelMetaUpsert.run(key, val, now);
  }

  private openDbGenerationFd(): number | null {
    const file = this.dbGenerationPath;
    if (!file) return null;
    if (this.dbGenerationFd !== null) return this.dbGenerationFd;
    const flags = fs.constants.O_RDWR
      | fs.constants.O_CREAT
      | (fs.constants.O_NOFOLLOW ?? 0);
    let fd = -1;
    try {
      fd = fs.openSync(file, flags, 0o600);
      if (!fs.fstatSync(fd).isFile()) {
        throw new PrivateFileError('NON_REGULAR', file, `Target must be a regular file: ${file}`);
      }
      this.dbGenerationFd = fd;
      return fd;
    } catch (err) {
      if (fd >= 0) {
        try { fs.closeSync(fd); } catch { /* ignore */ }
      }
      throw err;
    }
  }

  private readDbCommitGeneration(): number {
    const value = this.readKernelMetaValue(DB_COMMIT_GENERATION_META_KEY);
    if (typeof value !== 'string' || !/^\d+$/.test(value)) return 0;
    const generation = Number(value);
    return Number.isSafeInteger(generation) && generation >= 0 ? generation : 0;
  }

  private readDbGenerationHighWater(): number | null {
    const fd = this.openDbGenerationFd();
    if (fd === null) return null;
    const buf = Buffer.alloc(32);
    const bytesRead = fs.readSync(fd, buf, 0, 32, 0);
    return readDbGenerationMarker(buf.toString('ascii', 0, bytesRead));
  }

  /** Read the crash-recovery intent that accompanies a reserved generation. */
  private readDbGenerationIntent(): DbGenerationIntent | null {
    const file = this.dbGenerationIntentPath;
    if (!file) return null;
    let raw: string;
    try {
      raw = readRegularFileStrictSync(file, { maxBytes: DB_GENERATION_INTENT_MAX_BYTES });
    } catch (err) {
      if (err instanceof PrivateFileError && err.code === 'ENOENT') return null;
      throw err;
    }
    const value = raw.trim();
    const match = /^(\d+):([0-9a-f-]{8,128})$/i.exec(value);
    if (!match) {
      // A torn or invalidated intent cannot authorize undoing a reservation.
      return { generation: null, token: '' };
    }
    const generation = Number(match[1]);
    if (!Number.isSafeInteger(generation) || generation < 0) {
      return { generation: null, token: '' };
    }
    return { generation, token: match[2]! };
  }

  /**
   * Fast single-COMMIT generation bump for ordinary write transactions:
   * atomically increments `db_commit_generation` inside the caller's single SQLite COMMIT
   * and advances the external high-water sidecar via the persistent open FD (zero open/unlink
   * intent syscalls, zero second SQLite transaction), preserving 100% same-inode rollback detection
   * even across independent background WalCheckpointer TRUNCATE + SIGKILL.
   */
  private commitDbGenerationFast(current: number): void {
    const previousHighWater = this.readDbGenerationHighWater();
    const generation = Math.max(current, previousHighWater ?? 0) + 1;
    this.writeKernelMetaValue(DB_COMMIT_GENERATION_META_KEY, String(generation), Date.now());
    if (!this.dbGenerationPath) {
      this.raw.exec('COMMIT');
      this.lastCommittedGenTotalChanges = this.readTotalChanges();
      return;
    }
    this.writeDbGenerationHighWater(generation);
    try {
      this.raw.exec('COMMIT');
      this.lastCommittedGenTotalChanges = this.readTotalChanges();
    } catch (err) {
      try {
        this.restoreDbGenerationReservation(generation, previousHighWater);
      } catch {
        /* rollback proceeds; next opener reconciles fail-closed */
      }
      throw err;
    }
  }

  /** Reserve one generation under the write lock and keep its intent open through COMMIT. */
  private commitDbGeneration(
    current: number,
    highWater = this.readDbGenerationHighWater(),
    publishMarker?: () => void,
  ): void {
    const generation = Math.max(current, highWater ?? 0) + 1;
    this.writeKernelMetaValue(DB_COMMIT_GENERATION_META_KEY, String(generation), Date.now());
    const file = this.dbGenerationIntentPath;
    if (!file) {
      this.raw.exec('COMMIT');
      this.lastCommittedGenTotalChanges = this.readTotalChanges();
      return;
    }

    // Each writer needs a distinct inode. A later writer can unlink this
    // intent and create its own before we reacquire the lock to finalize.
    const intent = { generation, token: randomUUID() };
    const flags = fs.constants.O_WRONLY
      | fs.constants.O_CREAT
      | fs.constants.O_EXCL
      | (fs.constants.O_NOFOLLOW ?? 0);
    const fd = fs.openSync(file, flags, 0o600);
    let committed = false;
    try {
      fs.writeFileSync(fd, `${generation}:${intent.token}\n`, 'ascii');
      this.writeDbGenerationHighWater(generation);
      this.raw.exec('COMMIT');
      committed = true;
      this.lastCommittedGenTotalChanges = this.readTotalChanges();
      this.finalizeDbGeneration(intent, publishMarker);
    } catch (err) {
      if (!committed) {
        if (this.raw.isTransaction) {
          try { this.abandonDbGeneration(intent, highWater); } catch { /* reconcile on retry */ }
        }
        throw err;
      }
      // If unlink or the second BEGIN failed, this commit can still be
      // acknowledged. Invalidate its pending token via the original fd so
      // restoring even the immediately preceding snapshot rotates db_epoch.
      // Never truncate by path: another writer may already own it.
      try { fs.ftruncateSync(fd, 0); } catch { /* SQLite has already committed */ }
      if (publishMarker) throw err;
    } finally {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }

  private clearDbGenerationIntent(expected?: DbGenerationIntent): boolean {
    const file = this.dbGenerationIntentPath;
    if (!file) return true;
    const current = this.readDbGenerationIntent();
    if (!current) return false;
    if (
      expected &&
      (current.generation !== expected.generation || current.token !== expected.token)
    ) {
      return false;
    }
    try {
      fs.unlinkSync(file);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
    }
    return true;
  }

  /** Publish or restore the external high-water value without an fsync. */
  private writeDbGenerationHighWater(generation: number): void {
    const fd = this.openDbGenerationFd();
    if (fd === null) return;
    const payload = Buffer.from(`${String(generation).padStart(DB_GENERATION_WIDTH, '0')}\n`, 'ascii');
    const bytesWritten = fs.writeSync(fd, payload, 0, DB_GENERATION_BYTES, 0);
    if (bytesWritten !== DB_GENERATION_BYTES) {
      throw new Error(`Short db generation marker write: ${bytesWritten}/${DB_GENERATION_BYTES}`);
    }
  }

  /** Restore a reservation only when no newer writer has published over it. */
  private restoreDbGenerationReservation(
    generation: number,
    previousHighWater: number | null,
  ): void {
    const current = this.readDbGenerationHighWater();
    if (current !== generation) return;
    const fd = this.openDbGenerationFd();
    if (fd === null) return;
    if (previousHighWater === null) {
      fs.ftruncateSync(fd, 0);
      return;
    }
    this.writeDbGenerationHighWater(previousHighWater);
  }

  /** Reconcile an intent left by a killed writer while holding the SQLite lock. */
  reconcileDbGenerationIntent(): void {
    const intent = this.readDbGenerationIntent();
    if (!intent) return;
    const currentGeneration = this.readDbCommitGeneration();
    const highWater = this.readDbGenerationHighWater();
    // Each reservation is one past the previous maximum. Only that single
    // step can be uncommitted. Keep a larger gap visible to advanceDbMarker
    // so a snapshot missing earlier commits forces a new db_epoch.
    if (highWater === currentGeneration + 1 && intent.generation === highWater) {
      this.restoreDbGenerationReservation(highWater, currentGeneration);
    } else if (highWater === null || highWater < currentGeneration) {
      // The transaction committed but was killed before finalization. Promote
      // the marker to the durable database generation.
      this.writeDbGenerationHighWater(currentGeneration);
    }
    this.clearDbGenerationIntent();
  }

  rollbackWriteTransaction(): void {
    if (!this.raw.isOpen || !this.raw.isTransaction) return;
    try {
      this.raw.exec('ROLLBACK');
    } catch {
      // A stuck transaction would retain the writer lock and let direct
      // appends return uncommitted sequences. Retire the handle in that case.
      if (this.raw.isOpen && this.raw.isTransaction) this.close();
    }
  }

  /** Finalize a committed reservation under a fresh SQLite write lock. */
  private finalizeDbGeneration(
    intent: DbGenerationIntent,
    publishMarker?: () => void,
  ): void {
    this.beginImmediate();
    try {
      publishMarker?.();
      const currentGeneration = this.readDbCommitGeneration();
      const highWater = this.readDbGenerationHighWater();
      if (highWater === null || highWater < currentGeneration) {
        this.writeDbGenerationHighWater(currentGeneration);
      }
      this.clearDbGenerationIntent(intent);
      this.raw.exec('COMMIT');
    } catch (err) {
      this.rollbackWriteTransaction();
      throw err;
    }
  }

  /** Abandon a failed reservation before releasing the SQLite write lock. */
  private abandonDbGeneration(
    intent: DbGenerationIntent,
    previousHighWater: number | null,
  ): void {
    const current = this.readDbGenerationIntent();
    if (
      current &&
      current.generation === intent.generation &&
      current.token === intent.token
    ) {
      // Restore the numeric marker before deleting the status. This ordering
      // keeps a kill at every point from looking like a committed rollback.
      if (intent.generation !== null) {
        this.restoreDbGenerationReservation(intent.generation, previousHighWater);
      }
      this.clearDbGenerationIntent(intent);
    }
  }

  closeDbGenerationFd(): void {
    const fd = this.dbGenerationFd;
    this.dbGenerationFd = null;
    if (fd === null) return;
    try { fs.closeSync(fd); } catch { /* ignore */ }
  }

  // A same-inode restore can rewind everything inside SQLite, including
  // db_file_id. Compare with the marker outside the snapshot on open. Advance
  // it before the first writer transaction (offline snapshots) and again on
  // clean close (snapshots taken during this run).
  advanceDbMarker(onOpen?: 'wal' | 'rollback'): void {
    const base = this.normalizedDbPath;
    const sidecar = base && `${base}-epoch`;
    this.beginImmediate();
    try {
      this.reconcileDbGenerationIntent();
      const last = sidecar ? readDbMarker(sidecar) : null;
      const highWater = this.readDbGenerationHighWater();
      const currentGeneration = this.readDbCommitGeneration();
      const rolledBack = highWater !== null && currentGeneration < highWater;
      const now = Date.now();
      if (onOpen) {
        const file = base ? fs.statSync(base, { bigint: true }) : null;
        const identity = file ? `${file.dev}:${file.ino}:${file.birthtimeNs}` : ':memory:';
        const stored = this.readKernelMetaValue('db_marker');
        // Both absent is an upgrade from a database without markers.
        const matches = last === null ? stored === undefined
          : typeof stored === 'string' && stored.split(':').includes(last);
        if (onOpen === 'wal' && !rolledBack && matches && this.readKernelMetaValue('db_file_id') === identity && this.readKernelMetaValue('db_epoch')) {
          // Keep clean reopens free of writes. KernelServer always runs a
          // startup transaction before serving any RPCs.
          if (highWater === null || highWater < currentGeneration) {
            try {
              // The SQLite write lock still serializes this repair with every
              // other publisher. Never repair the marker after COMMIT where a
              // newer handle could have published a higher value.
              this.writeDbGenerationHighWater(currentGeneration);
            } catch {
              // A stale high-water marker is repaired by the next successful write.
            }
          }
          this.raw.exec('COMMIT');
          this.firstWriteMarkerPending = !!sidecar;
          this.cachedDbEpoch = this.readDbEpoch();
          return;
        }
        this.writeKernelMetaValue('db_file_id', identity, now);
        this.writeKernelMetaValue('db_epoch', randomUUID(), now);
      }
      // If interrupted after COMMIT but before rename, the previous sidecar
      // still identifies this commit. Once published, no older snapshot can
      // contain the fresh UUID.
      const next = randomUUID();
      const value = last ? `${next}:${last}` : next;
      if (sidecar) this.writeKernelMetaValue('db_marker', value, now);
      this.commitDbGeneration(currentGeneration, highWater, () => {
        // Serialize publication even for handles outside startKernel's writer
        // lock. Never publish a marker another opener has already superseded.
        if (sidecar && this.readKernelMetaValue('db_marker') === value) {
          writeAtomicPrivateFileSync(sidecar, next, { ensureDir: false });
        }
      });
      this.firstWriteMarkerPending = false;
      this.cachedDbEpoch = this.readDbEpoch();
    } catch (err) {
      this.rollbackWriteTransaction();
      throw err;
    }
  }

  // Include SQLite's busy-handler wait and the BEGIN itself, never the work
  // inside the transaction. A timed-out attempt matters even if no work ran.
  beginImmediate(): void {
    const started = performance.now();
    try {
      this.raw.exec('BEGIN IMMEDIATE');
    } catch (error) {
      if (isSqliteBusyError(error)) this.writeBusyErrors++;
      throw error;
    } finally {
      this.writeLockLatency.record(performance.now() - started);
    }
  }

  writeLockMetrics() {
    return { ...this.writeLockLatency.snapshot(), busyErrors: this.writeBusyErrors };
  }
}
