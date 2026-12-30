import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync, StatementSync } from 'node:sqlite';
import {
  assertRuntimeResource,
  claimLegacyReportWorkspace,
  newReportWorkspaceId,
  ownedReportWorkspace,
  publishReportWorkspaceId,
} from '../../../../platform/src/index.ts';
import { REPORT_WORKSPACE_KEY } from '../../../../store/src/index.ts';
import {
  indexContextEmbeddingsBatch,
  type ContextEmbeddingBatchIndexOptions,
  type ContextEmbeddingBatchIndexResult,
} from '../context-embeddings-indexer.ts';
import { advanceDeliverablesWatermarkInTx } from '../deliverables-backfill.ts';
import {
  beginPendingDeliverableBodyTx,
  commitPendingDeliverableBodyTx,
  flushPendingDeliverableBodies,
  isSqliteFtsCorruptCandidate,
  rollbackPendingDeliverableBodyTx,
  tryHealCorruptDerivedFts,
} from '../search-index-writer.ts';
import { normalizeWalDbPath, notifyWalWriteForDbPath } from '../wal-checkpointer.ts';
import { DbGeneration } from './commit-generation.ts';
import { isSqliteFullError } from './sqlite-errors.ts';
import { initializeSchema } from './startup.ts';
import { cleanupLegacyWritebackLockFiles } from './writeback-locks.ts';
import type { OpenWritableDb } from './writer-lock.ts';

export interface OpenDbOptions {
  busyTimeoutMs?: number;
  walAutoCheckpoint?: number;
  cacheSizeKb?: number;
  env?: NodeJS.ProcessEnv;
}

export interface InTransactionOptions {
  /** Force monotonic db_commit_generation + crash-recovery intent persistence for this transaction. */
  commitGeneration?: boolean;
}

export type SyncEntityType =
  | 'actor'
  | 'issue'
  | 'issue_dep'
  | 'inbox'
  | 'message'
  | 'view_entry'
  | 'trace'
  | 'memory'
  | 'overview_block'
  | 'wait'
  | 'command'
  | 'engine_health'
  | 'node'
  | 'worktree_lease';

export type SyncOp = 'upsert' | 'delete' | 'event';

export class DeferToSoloBatchSignal extends Error {
  constructor() {
    super('DEFER_TO_SOLO_BATCH');
  }
}

export interface GroupCommitBatchContext {
  readonly index: number;
  readonly splitTrailing: () => void;
}

export abstract class KernelDbCore {
  readonly raw: DatabaseSync;
  readonly dbPath: string;
  private readonly normalizedDbPath: string | null;
  private readonly generation: DbGeneration;
  private readonly busyTimeoutMs: number;
  private readonly env?: NodeJS.ProcessEnv;

  private readonly stmtInsertSync: StatementSync;
  private readonly stmtMaxSyncSeq: StatementSync;
  private txCommitGenerationRequested = false;
  private inTx = false;
  private txSawIssueSyncAction = false;
  private txSawInboxSyncAction = false;
  private txStartTotalChanges = 0;
  private groupCommitBatchCtx: GroupCommitBatchContext | null = null;
  private sqliteFullEscapeFn: (() => unknown) | null = null;
  private ftsDirectTxRetryActive = false;
  private closed = false;

  protected constructor(open: OpenWritableDb, dbPath: string, opts: OpenDbOptions) {
    assertRuntimeResource(dbPath, 'db', 'server');
    this.dbPath = dbPath;
    this.env = opts.env;
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
      cleanupLegacyWritebackLockFiles(dbPath);
    }

    const busyTimeoutMs = opts.busyTimeoutMs ?? 5000;
    this.busyTimeoutMs = busyTimeoutMs;
    const walAutoCheckpoint = opts.walAutoCheckpoint ?? 0;
    const cacheSizeKb = opts.cacheSizeKb ?? 65536;

    const fastTestSqlite = process.env.LEAF_TEST_FAST_SQLITE === '1';
    this.raw = open(dbPath, busyTimeoutMs);
    this.normalizedDbPath = normalizeWalDbPath(dbPath);
    this.generation = new DbGeneration(this.raw, this.normalizedDbPath, () => this.close());
    try {
      const hasMeta = initializeSchema(this.raw, this.generation, {
        fastTestSqlite, busyTimeoutMs, cacheSizeKb, walAutoCheckpoint, env: this.env,
      });
      if (this.normalizedDbPath) this.initializeReportWorkspace(this.normalizedDbPath, hasMeta);
      this.stmtInsertSync = this.raw.prepare(
        `INSERT INTO sync_actions (ts, entity_type, entity_id, op, payload) VALUES (?, ?, ?, ?, ?)`,
      );
      this.stmtMaxSyncSeq = this.raw.prepare(
        `SELECT COALESCE(MAX(seq), 0) AS seq FROM sync_actions`,
      );
      this.generation.captureBaseline();
    } catch (err) {
      this.generation.closeDbGenerationFd();
      try { this.raw.close(); } catch { /* preserve the initialization error */ }
      throw err;
    }
  }

  // Keep this independent of db_epoch, which rotates on restore and inode changes.
  // A new database (including a partially initialized schema) never probes the
  // path-derived bucket. Only an existing workspace may migrate one in place.
  private initializeReportWorkspace(db: string, existing: boolean): void {
    let value = this.generation.readKernelMetaValue(REPORT_WORKSPACE_KEY);
    if (value === undefined) {
      const legacy = existing && this.raw.prepare(`
        SELECT 1 FROM actors WHERE kind='root' UNION ALL SELECT 1 FROM issues LIMIT 1
      `).get();
      this.raw.prepare('INSERT OR IGNORE INTO kernel_meta (key, val, updated_at) VALUES (?, ?, ?)')
        .run(REPORT_WORKSPACE_KEY, newReportWorkspaceId(legacy ? db : null, this.env), Date.now());
      this.syncWal();
      value = this.generation.readKernelMetaValue(REPORT_WORKSPACE_KEY);
    }
    if (typeof value !== 'string') return;
    // Commit the intended owner before creating its marker. A crash on either
    // side of the filesystem operation resumes with the same token. Once
    // finalized, a missing marker never authorizes adoption of existing files.
    const pending = value.startsWith('pending:');
    const id = pending ? value.slice('pending:'.length) : value;
    if (pending) {
      if (!claimLegacyReportWorkspace(id, this.env)) return;
      this.generation.writeKernelMetaValue(REPORT_WORKSPACE_KEY, id, Date.now());
    }
    publishReportWorkspaceId(db, id);
  }

  reportWorkspace(mode: 'existing' | 'ensure' = 'existing'): string | null {
    return ownedReportWorkspace(this.generation.readKernelMetaValue(REPORT_WORKSPACE_KEY), this.env, mode);
  }

  get isInTransaction(): boolean {
    return this.inTx;
  }

  /** Reclaim a bounded number of free pages when the database is idle. */
  reclaimFreePages(maxPages = 512, allowFullVacuum = true): number {
    if (this.closed || this.inTx || this.raw.isTransaction) return 0;
    const pages = Math.max(1, Math.min(16_384, Math.floor(maxPages)));
    try {
      const mode = String((this.raw.prepare('PRAGMA auto_vacuum').get() as { auto_vacuum?: unknown })?.auto_vacuum ?? '');
      const free = Number((this.raw.prepare('PRAGMA freelist_count').get() as { freelist_count?: unknown })?.freelist_count ?? 0);
      if (!Number.isFinite(free) || free <= 0) return 0;
      if (mode === '2' || mode.toLowerCase() === 'incremental') {
        this.raw.exec(`PRAGMA incremental_vacuum(${Math.min(pages, free)});`);
        return Math.min(pages, free);
      }
      // Existing NONE-mode databases cannot use incremental_vacuum. A full
      // rebuild is reserved for an idle cycle and only when enough pages were
      // freed to justify the exclusive lock.
      if ((mode === '0' || mode.toLowerCase() === 'none') && allowFullVacuum && free >= 4096) {
        this.raw.exec('PRAGMA auto_vacuum = INCREMENTAL; VACUUM;');
        try {
          this.checkpoint('TRUNCATE');
        } catch {
          // Readers may still pin the WAL. The rebuild itself succeeded.
        }
        return free;
      }
    } catch {
      // Vacuum is maintenance only. A busy or read-only database must not
      // make the retention cycle fail.
    }
    return 0;
  }

  /** Best effort only. Never wait for readers or rebuild a legacy DB on the request path. */
  reclaimStateDbSpace(): void {
    if (this.closed || this.inTx || this.raw.isTransaction) return;
    try {
      this.raw.exec('PRAGMA busy_timeout = 0');
      this.reclaimFreePages(4096, false);
      this.checkpoint('TRUNCATE');
    } catch {
      // The caller remeasures usage even if another connection holds the WAL.
    } finally {
      this.raw.exec(`PRAGMA busy_timeout = ${this.busyTimeoutMs}`);
    }
  }

  tryHealDerivedFts(): boolean {
    if (this.closed || this.inTx || this.raw.isTransaction) return false;
    return tryHealCorruptDerivedFts(this.raw);
  }

  setGroupCommitBatchContext(ctx: GroupCommitBatchContext | null): void {
    this.groupCommitBatchCtx = ctx;
  }

  ensureSoloBatch(): void {
    const ctx = this.groupCommitBatchCtx;
    if (!ctx) return;
    if (ctx.index > 0) {
      throw new DeferToSoloBatchSignal();
    }
    ctx.splitTrailing();
  }

  registerSqliteFullEscape<T>(escapeFn: () => T): void {
    if (this.inTx) {
      this.sqliteFullEscapeFn = escapeFn;
    }
  }

  /**
   * Releases an untouched `BEGIN IMMEDIATE` write lock while executing synchronous
   * filesystem staging (e.g. `history.restore`), then re-acquires `BEGIN IMMEDIATE`
   * before returning so callers can re-check SQLite invariants and write rows.
   */
  suspendCleanTransaction<T>(fn: () => T): T {
    if (!this.inTx || !this.raw.isTransaction) {
      return fn();
    }
    if (this.generation.readTotalChanges() !== this.txStartTotalChanges) {
      return fn();
    }
    this.raw.exec('COMMIT');
    try {
      return fn();
    } finally {
      this.generation.beginImmediate();
      this.generation.reconcileDbGenerationIntent();
      this.txStartTotalChanges = this.generation.readTotalChanges();
    }
  }

  syncWal(): void {
    this.generation.syncWal();
  }

  writeLockMetrics() {
    return this.generation.writeLockMetrics();
  }

  inTransaction<T>(fn: () => T, opts?: InTransactionOptions): T {
    if (this.inTx) {
      if (opts?.commitGeneration) {
        this.txCommitGenerationRequested = true;
      }
      return fn();
    }
    if (this.generation.needsFirstWriteMarker) this.generation.advanceDbMarker();
    this.sqliteFullEscapeFn = null;
    this.txCommitGenerationRequested = Boolean(opts?.commitGeneration);
    this.txSawIssueSyncAction = false;
    this.txSawInboxSyncAction = false;
    let committed = false;
    let bodyTxOpened = false;
    let needsFtsRetryOutsideQueue = false;
    let result!: T;
    try {
      this.generation.beginImmediate();
      // The SQLite lock is ours as soon as BEGIN succeeds, even if setup
      // fails before the deliverable queue opens its own scope.
      this.inTx = true;
      this.generation.reconcileDbGenerationIntent();
      this.txStartTotalChanges = this.generation.readTotalChanges();
      beginPendingDeliverableBodyTx(this.raw);
      bodyTxOpened = true;
      result = fn();
      if (this.txSawIssueSyncAction || this.txSawInboxSyncAction) {
        advanceDeliverablesWatermarkInTx(this.raw, {
          issue: this.txSawIssueSyncAction,
          inbox: this.txSawInboxSyncAction,
        });
      }
      if (this.generation.readTotalChanges() !== this.txStartTotalChanges) {
        this.generation.commitChanges(this.txCommitGenerationRequested);
      } else {
        this.raw.exec('COMMIT');
      }
      committed = true;
      commitPendingDeliverableBodyTx(this.raw);
    } catch (err) {
      if (this.inTx && !committed) {
        this.generation.rollbackWriteTransaction();
        if (bodyTxOpened) rollbackPendingDeliverableBodyTx(this.raw);
      }
      const fullEscape = this.sqliteFullEscapeFn as (() => unknown) | null;
      this.sqliteFullEscapeFn = null;
      if (!committed && fullEscape && isSqliteFullError(err)) {
        result = fullEscape() as T;
        committed = true;
        // The escape hatch commits its own transaction outside the normal
        // wrapper. Record that commit in the same monotonic sequence.
        this.generation.recordExternalCommit({ refreshEpoch: true });
      } else if (
        !committed &&
        !this.groupCommitBatchCtx &&
        !this.ftsDirectTxRetryActive &&
        isSqliteFtsCorruptCandidate(err)
      ) {
        needsFtsRetryOutsideQueue = true;
        const retryOpts = this.txCommitGenerationRequested ? { commitGeneration: true } : opts;
        this.inTx = false;
        this.txCommitGenerationRequested = false;
        this.txSawIssueSyncAction = false;
        this.txSawInboxSyncAction = false;
        if (this.tryHealDerivedFts()) {
          this.ftsDirectTxRetryActive = true;
          try {
            return this.inTransaction(fn, retryOpts);
          } finally {
            this.ftsDirectTxRetryActive = false;
          }
        }
        throw err;
      } else {
        throw err;
      }
    } finally {
      this.sqliteFullEscapeFn = null;
      if (!needsFtsRetryOutsideQueue) {
        this.inTx = false;
        this.txCommitGenerationRequested = false;
        this.txSawIssueSyncAction = false;
        this.txSawInboxSyncAction = false;
      }
    }
    if (committed) {
      try {
        flushPendingDeliverableBodies(this.raw);
      } catch {
        // non-fatal: primary transaction is already durably committed; un-flushed rowids remain queued for next flush
      }
      notifyWalWriteForDbPath(this.normalizedDbPath);
    }
    return result;
  }

  appendSyncAction(
    entityType: SyncEntityType,
    entityId: string,
    op: SyncOp,
    payload: unknown = {},
    ts: number = Date.now(),
  ): number {
    if (!this.inTx && !this.raw.isTransaction) {
      return this.inTransaction(() => this.appendSyncAction(entityType, entityId, op, payload, ts));
    }
    const payloadStr = typeof payload === 'string' ? payload : JSON.stringify(payload);
    if (this.generation.needsFirstWriteMarker && !this.raw.isTransaction) this.generation.advanceDbMarker();
    const res = this.stmtInsertSync.run(ts, entityType, entityId, op, payloadStr);
    if (entityType === 'issue') {
      if (this.inTx) this.txSawIssueSyncAction = true;
      else advanceDeliverablesWatermarkInTx(this.raw, { issue: true });
    } else if (entityType === 'inbox') {
      if (this.inTx) this.txSawInboxSyncAction = true;
      else advanceDeliverablesWatermarkInTx(this.raw, { inbox: true });
    }
    if (!this.inTx) {
      notifyWalWriteForDbPath(this.normalizedDbPath);
    }
    return Number(res.lastInsertRowid);
  }

  getLatestSyncSeq(): number {
    const row = this.stmtMaxSyncSeq.get() as { seq: number };
    return Number(row.seq);
  }

  async indexContextEmbeddings(
    opts?: ContextEmbeddingBatchIndexOptions,
  ): Promise<ContextEmbeddingBatchIndexResult> {
    return indexContextEmbeddingsBatch(this.raw, opts);
  }

  checkpoint(mode: 'PASSIVE' | 'FULL' | 'RESTART' | 'TRUNCATE' = 'PASSIVE'): {
    busy: number;
    log: number;
    checkpointed: number;
  } {
    if (
      this.normalizedDbPath &&
      !this.closed &&
      !this.inTx &&
      !this.raw.isTransaction &&
      this.generation.hasUntrackedChanges()
    ) {
      this.generation.recordExternalCommit({ refreshEpoch: false });
    }
    const row = this.raw.prepare(`PRAGMA wal_checkpoint(${mode})`).get() as {
      busy: number;
      log: number;
      checkpointed: number;
    };
    return {
      busy: Number(row.busy),
      log: Number(row.log),
      checkpointed: Number(row.checkpointed),
    };
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (!this.inTx && !this.raw.isTransaction) {
      try {
        if (this.normalizedDbPath && this.generation.readTotalChanges() > 0) {
          this.raw.exec('PRAGMA busy_timeout = 0; PRAGMA synchronous = FULL;');
          this.generation.advanceDbMarker();
        }
      } catch {
        // Even a full or locked database must release the handle.
      }
      if (this.normalizedDbPath) {
        try {
          this.raw.exec('PRAGMA busy_timeout = 0;');
          this.raw.prepare('PRAGMA wal_checkpoint(PASSIVE)').get();
          // A clean close should release the WAL file when no external reader
          // pins frames. A zero timeout keeps shutdown from wedging on readers.
          const truncated = this.raw.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get() as {
            busy?: number;
          };
          if (Number(truncated?.busy ?? 0) > 0) {
            // RESTART is a graceful fallback when a reader keeps the file size
            // pinned. It never waits because busy_timeout remains zero.
            this.raw.prepare('PRAGMA wal_checkpoint(RESTART)').get();
          }
        } catch {
          // Best-effort non-blocking WAL flush on clean close when auto-checkpoint is disabled.
        }
      }
      try {
        this.raw.exec('PRAGMA busy_timeout = 0; PRAGMA analysis_limit = 400; PRAGMA optimize;');
      } catch {
        // Best-effort planner statistics refresh on clean close; never fail handle teardown.
      } finally {
        try {
          this.raw.exec(`PRAGMA busy_timeout = ${this.busyTimeoutMs};`);
        } catch {
          // Ignore pragma restore errors during handle teardown.
        }
      }
    }
    try {
      this.raw.close();
    } finally {
      this.generation.closeDbGenerationFd();
    }
  }
}
