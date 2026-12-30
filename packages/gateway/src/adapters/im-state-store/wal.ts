import fs from 'node:fs';
import type { DatabaseSync, StatementSync } from 'node:sqlite';
import {
  DEFAULT_BUSY_TIMEOUT_MS,
  DEFAULT_IM_STATE_WAL_CHECKPOINT_INTERVAL_MS,
  DEFAULT_IM_STATE_WAL_TRUNCATE_THRESHOLD_BYTES,
  type ImStateStoreOptions,
  type WalCheckpointResult,
} from './schema.ts';

export class ImStateWalManager {
  private readonly dbPath: string;
  private readonly db: DatabaseSync;
  private readonly walTruncateThresholdBytes: number;
  private readonly passiveCheckpointStmt: StatementSync | null;
  private readonly truncateCheckpointStmt: StatementSync | null;
  private walCheckpointTimer: ReturnType<typeof setInterval> | null = null;

  constructor(
    dbPath: string,
    db: DatabaseSync,
    opts?: ImStateStoreOptions,
  ) {
    this.dbPath = dbPath;
    this.db = db;
    const rawTruncateThreshold = opts?.walTruncateThresholdBytes;
    this.walTruncateThresholdBytes =
      typeof rawTruncateThreshold === 'number' && Number.isFinite(rawTruncateThreshold) && rawTruncateThreshold >= 0
        ? Math.floor(rawTruncateThreshold)
        : DEFAULT_IM_STATE_WAL_TRUNCATE_THRESHOLD_BYTES;
    this.passiveCheckpointStmt = this.dbPath !== ':memory:' ? this.db.prepare('PRAGMA wal_checkpoint(PASSIVE)') : null;
    this.truncateCheckpointStmt = this.dbPath !== ':memory:' ? this.db.prepare('PRAGMA wal_checkpoint(TRUNCATE)') : null;
  }

  startPeriodicCheckpoint(onTick: () => void, opts?: ImStateStoreOptions): void {
    if (this.dbPath === ':memory:') return;
    const rawInterval = opts?.walCheckpointIntervalMs;
    const intervalMs =
      typeof rawInterval === 'number' && Number.isFinite(rawInterval) && rawInterval >= 0
        ? Math.floor(rawInterval)
        : DEFAULT_IM_STATE_WAL_CHECKPOINT_INTERVAL_MS;
    if (intervalMs <= 0) return;
    this.walCheckpointTimer = setInterval(() => {
      try {
        onTick();
      } catch {
        // Best-effort periodic checkpoint; never crash the gateway on transient busy/IO errors.
      }
    }, intervalMs);
    this.walCheckpointTimer.unref();
  }

  private getWalFileBytes(): number {
    if (this.dbPath === ':memory:') return 0;
    try {
      return fs.statSync(`${this.dbPath}-wal`).size;
    } catch {
      return 0;
    }
  }

  private runWalTruncateNonBlocking(): WalCheckpointResult | null {
    if (!this.truncateCheckpointStmt) return null;
    try {
      this.db.exec('PRAGMA busy_timeout = 0;');
      const row = this.truncateCheckpointStmt.get() as { busy?: number; log?: number; checkpointed?: number } | undefined;
      const busy = Number(row?.busy ?? 0);
      const log = Number(row?.log ?? 0);
      const checkpointed = Number(row?.checkpointed ?? 0);
      return { busy, log, checkpointed, truncated: busy === 0 };
    } catch {
      return null;
    } finally {
      try {
        this.db.exec(`PRAGMA busy_timeout = ${DEFAULT_BUSY_TIMEOUT_MS};`);
      } catch {
        // Ignore errors while restoring busy_timeout on a closing/errored handle.
      }
    }
  }

  runWalCheckpoint(mode: 'PASSIVE' | 'TRUNCATE', allowTruncateEscalation: boolean): WalCheckpointResult | null {
    if (this.dbPath === ':memory:' || !this.passiveCheckpointStmt || !this.truncateCheckpointStmt) return null;
    if (mode === 'TRUNCATE') return this.runWalTruncateNonBlocking();
    const row = this.passiveCheckpointStmt.get() as { busy?: number; log?: number; checkpointed?: number } | undefined;
    const busy = Number(row?.busy ?? 0);
    const log = Number(row?.log ?? 0);
    const checkpointed = Number(row?.checkpointed ?? 0);
    if (
      allowTruncateEscalation &&
      busy === 0 &&
      log >= 0 &&
      checkpointed === log &&
      this.walTruncateThresholdBytes > 0 &&
      this.getWalFileBytes() >= this.walTruncateThresholdBytes
    ) {
      const trunc = this.runWalTruncateNonBlocking();
      if (trunc && trunc.truncated) {
        return {
          busy: trunc.busy,
          log: Math.max(log, trunc.log),
          checkpointed: Math.max(checkpointed, trunc.checkpointed),
          truncated: true,
        };
      }
    }
    return { busy, log, checkpointed, truncated: false };
  }

  stopAndShutdownCheckpoint(): void {
    if (this.walCheckpointTimer) {
      clearInterval(this.walCheckpointTimer);
      this.walCheckpointTimer = null;
    }
    if (this.dbPath !== ':memory:') {
      try {
        const passive = this.runWalCheckpoint('PASSIVE', false);
        if (passive && passive.busy === 0 && passive.log >= 0 && passive.checkpointed === passive.log) {
          this.runWalCheckpoint('TRUNCATE', false);
        }
      } catch {
        // Best-effort checkpoint on shutdown; always close the SQLite handle.
      }
    }
  }
}
