import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import {
  assertRuntimeResource,
  LatencyHistogram,
  claimLegacyReportWorkspace,
  newReportWorkspaceId,
  ownedReportWorkspace,
  publishReportWorkspaceId,
  PrivateFileError,
  readRegularFileStrictSync,
  writeAtomicPrivateFileSync,
} from '../../../platform/src/index.ts';
import { REPORT_WORKSPACE_KEY } from '../../../store/src/index.ts';
import {
  indexContextEmbeddingsBatch,
  type ContextEmbeddingBatchIndexOptions,
  type ContextEmbeddingBatchIndexResult,
} from './context-embeddings-indexer.ts';
import { advanceDeliverablesWatermarkInTx } from './deliverables-backfill.ts';
import {
  backfillLongProseFtsIfNeeded,
  beginPendingDeliverableBodyTx,
  commitPendingDeliverableBodyTx,
  flushPendingDeliverableBodies,
  isSqliteFtsCorruptCandidate,
  registerFtsShadowVacuumRepairHandler,
  rollbackPendingDeliverableBodyTx,
  tryHealCorruptDerivedFts,
} from './search-index-writer.ts';
import {
  canTakeSchemaFastPath,
  ensureReleaseTurnOutcomesSchemaIfNeeded,
  initializeCanonicalSchemaMetadata,
  LONG_PROSE_FTS_BACKFILL_SENTINEL,
  reconcileCanonicalSchema,
  persistSchemaFingerprint,
  runSteadyStateStartupReconciliations,
} from './migrations.ts';
import { SCHEMA_DDL, SCHEMA_VERSION } from './schema.ts';
import {
  DEFAULT_WAL_JOURNAL_SIZE_LIMIT_BYTES,
  normalizeWalDbPath,
  notifyWalWriteForDbPath,
} from './wal-checkpointer.ts';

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

/** Resolve the existing prefix even for a not-yet-created report directory. */
export function canonicalHostRoot(input: string): string {
  const absolute = path.resolve(input);
  let dir = absolute;
  for (;;) {
    try {
      const root = path.resolve(fs.realpathSync(dir), path.relative(dir, absolute));
      return process.platform === 'win32' ? root.toLowerCase() : root;
    } catch {
      const parent = path.dirname(dir);
      if (dir === parent) return process.platform === 'win32' ? absolute.toLowerCase() : absolute;
      dir = parent;
    }
  }
}

interface WritebackLockRow {
  id: string;
  slot: number;
  owner_token: string;
  mode: 'grant' | 'publish';
  actor_id: string;
  issue_id: string | null;
  workspace: string | null;
  deliverables_dir: string | null;
}

interface WritebackHolderState {
  lockBase: string;
  slot: number;
  token: string;
  slotDb: DatabaseSync;
  coordDb: DatabaseSync;
  stmtInsert: StatementSync;
  stmtDeleteById: StatementSync;
  stmtDeleteByOwner: StatementSync;
  stmtDeleteStaleForSlot: StatementSync;
  stmtSelectAll: StatementSync;
  stmtSelectPublish: StatementSync;
  localIds: Set<string>;
}

const WRITEBACK_COORD_BUSY_TIMEOUT_MS = 2000;
const WRITEBACK_MAX_SLOTS = 256;
const WRITEBACK_SCHEMA_DDL = `
  CREATE TABLE IF NOT EXISTS writeback_locks (
    id TEXT PRIMARY KEY,
    slot INTEGER NOT NULL,
    owner_token TEXT NOT NULL,
    mode TEXT NOT NULL,
    actor_id TEXT NOT NULL,
    issue_id TEXT,
    workspace TEXT,
    deliverables_dir TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_writeback_locks_slot ON writeback_locks(slot);
`;

const writebackHolders = new Map<string, WritebackHolderState>();

registerFtsShadowVacuumRepairHandler((loc: string) => {
  assertRuntimeResource(loc, 'db', 'server');
  const repair = new DatabaseSync(
    loc,
    { defensive: false, timeout: 2000 } as ConstructorParameters<typeof DatabaseSync>[1],
  );
  try {
    repair.exec(`
      PRAGMA writable_schema = ON;
      DELETE FROM sqlite_master
      WHERE name IN (
        'trg_issues_fts_v2_ad', 'trg_inbox_fts_v2_ad', 'trg_messages_meta_fts_v2_ad', 'trg_deliverables_fts_v3_ad',
        'issues_fts_v2', 'inbox_fts_v2', 'messages_meta_fts_v2', 'deliverables_fts_v3'
      )
         OR name LIKE 'issues_fts_v2_%'
         OR name LIKE 'inbox_fts_v2_%'
         OR name LIKE 'messages_meta_fts_v2_%'
         OR name LIKE 'deliverables_fts_v3_%';
      PRAGMA writable_schema = OFF;
      VACUUM;
    `);
  } finally {
    try {
      repair.close();
    } catch {
      /* ignore */
    }
  }
});

export class DeferToSoloBatchSignal extends Error {
  constructor() {
    super('DEFER_TO_SOLO_BATCH');
  }
}

export interface GroupCommitBatchContext {
  readonly index: number;
  readonly splitTrailing: () => void;
}

function sqlitePrimaryErrcode(err: unknown): number | null {
  const errcode = (err as { errcode?: unknown } | null)?.errcode;
  return typeof errcode === 'number' && Number.isInteger(errcode) && errcode > 0
    ? (errcode & 0xff)
    : null;
}

function isSqliteBusyError(err: unknown): boolean {
  return sqlitePrimaryErrcode(err) === 5;
}

export function isSqliteCorruptError(err: unknown): boolean {
  const code = sqlitePrimaryErrcode(err);
  if (code !== null) return code === 11 || code === 26;
  if (!err || typeof err !== 'object') return false;
  const e = err as { code?: unknown; errstr?: unknown; message?: unknown };
  if (typeof e.code === 'string' && /^SQLITE_(?:CORRUPT|NOTADB)(?:_|$)/i.test(e.code)) return true;
  const msg = typeof e.errstr === 'string' ? e.errstr : typeof e.message === 'string' ? e.message : '';
  return /\bSQLITE_(?:CORRUPT|NOTADB)\b|database disk image is malformed|file is not a database/i.test(msg);
}

export function isSqliteFullError(err: unknown): boolean {
  const code = sqlitePrimaryErrcode(err);
  if (code !== null) return code === 13;
  if (!err || typeof err !== 'object') return false;
  const e = err as { code?: unknown; errstr?: unknown; message?: unknown };
  if (typeof e.code === 'string' && /^SQLITE_FULL(?:_|$)/i.test(e.code)) return true;
  const msg = typeof e.errstr === 'string' ? e.errstr : typeof e.message === 'string' ? e.message : '';
  return /\bSQLITE_FULL\b|database or disk is full/i.test(msg);
}

function unlinkCorruptLockSidecar(lockPath: string): void {
  for (const suffix of ['', '-journal', '-wal', '-shm']) {
    try {
      fs.unlinkSync(lockPath + suffix);
    } catch {
      /* ignore */
    }
  }
}

/**
 * One running Kernel per database, independent of its IPC endpoint or data directory.
 * Like the writeback slots, keep the sidecar inode stable. Closing the handle (or
 * process death) drops the OS lock without holding a transaction on state.db.
 */
export function acquireKernelWriterLock(filename: string): DatabaseSync | null {
  // SQLite URI query parameters do not distinguish two writers of the same file.
  let dbPath = filename;
  if (filename.startsWith('file:')) {
    dbPath = filename.startsWith('file:/')
      ? fileURLToPath(filename)
      : decodeURIComponent(filename.slice(5).split(/[?#]/, 1)[0]!);
  }
  if (dbPath === ':memory:' || !dbPath) return null;
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  // Resolve file symlinks too. Fail closed for a dangling link whose eventual
  // target could otherwise get a second lock under its own name.
  const canonical = fs.lstatSync(dbPath, { throwIfNoEntry: false })
    ? fs.realpathSync(dbPath)
    : path.join(fs.realpathSync(path.dirname(dbPath)), path.basename(dbPath));
  const lockPath = `${canonical}-kernel.lock`;
  assertRuntimeResource(lockPath, 'db', 'server');
  const openAndLock = (): DatabaseSync => {
    const lock = new DatabaseSync(lockPath, { timeout: 0 });
    try {
      lock.exec('BEGIN EXCLUSIVE');
      return lock;
    } catch (err) {
      try {
        lock.close();
      } catch {
        /* ignore */
      }
      throw err;
    }
  };
  try {
    return openAndLock();
  } catch (err) {
    if (isSqliteBusyError(err)) {
      throw Object.assign(new Error(`State DB already in use by another Kernel: ${canonical}`), { code: 'EBUSY' });
    }
    if (!isSqliteCorruptError(err)) throw err;
    unlinkCorruptLockSidecar(lockPath);
    try {
      return openAndLock();
    } catch (retryErr) {
      if (isSqliteBusyError(retryErr)) {
        throw Object.assign(new Error(`State DB already in use by another Kernel: ${canonical}`), { code: 'EBUSY' });
      }
      throw retryErr;
    }
  }
}

function hostPathContains(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  return !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep);
}

function hostPathsOverlap(a: string, b: string): boolean {
  return hostPathContains(a, b) || hostPathContains(b, a);
}

function writebackScopesConflict(
  req: { actorId: string; issueId: string | null; paths: readonly string[] },
  row: WritebackLockRow,
): boolean {
  if (req.actorId === row.actor_id) return true;
  if (req.issueId && row.issue_id && req.issueId === row.issue_id) return true;
  if (req.paths.length === 0) return false;
  for (const existing of [row.workspace, row.deliverables_dir]) {
    if (!existing) continue;
    for (const candidate of req.paths) {
      if (hostPathsOverlap(candidate, existing)) return true;
    }
  }
  return false;
}

function writebackSlotPath(lockBase: string, slot: number): string {
  return `${lockBase}-writeback-s${slot}.lock`;
}

function openWritebackCoordDb(
  coordPath: string,
  busyTimeoutMs: number,
): DatabaseSync {
  const openOnce = () => {
    const coordDb = new DatabaseSync(coordPath, { timeout: busyTimeoutMs });
    try {
      coordDb.exec(`PRAGMA synchronous = OFF; PRAGMA busy_timeout = ${busyTimeoutMs};`);
      const hasLockTable = coordDb.prepare(
        `SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'writeback_locks'`,
      ).get();
      if (!hasLockTable) {
        coordDb.exec(WRITEBACK_SCHEMA_DDL);
      }
      return coordDb;
    } catch (err) {
      try { coordDb.close(); } catch { /* ignore */ }
      throw err;
    }
  };
  try {
    return openOnce();
  } catch (err) {
    if (!isSqliteCorruptError(err)) throw err;
    unlinkCorruptLockSidecar(coordPath);
    return openOnce();
  }
}

function claimWritebackSlot(lockBase: string): { slot: number; slotDb: DatabaseSync; token: string } | null {
  for (let slot = 0; slot < WRITEBACK_MAX_SLOTS; slot += 1) {
    const slotPath = writebackSlotPath(lockBase, slot);
    const openSlotOnce = (): DatabaseSync => {
      const slotDb = new DatabaseSync(slotPath, { timeout: 0 });
      try {
        slotDb.exec('BEGIN EXCLUSIVE');
        return slotDb;
      } catch (err) {
        try { slotDb.close(); } catch { /* ignore */ }
        throw err;
      }
    };
    try {
      return { slot, slotDb: openSlotOnce(), token: randomUUID() };
    } catch (err) {
      if (isSqliteBusyError(err)) continue;
      if (!isSqliteCorruptError(err)) throw err;
      unlinkCorruptLockSidecar(slotPath);
      try {
        return { slot, slotDb: openSlotOnce(), token: randomUUID() };
      } catch (retryErr) {
        if (isSqliteBusyError(retryErr)) continue;
        throw retryErr;
      }
    }
  }
  return null;
}

function isWritebackSlotAlive(lockBase: string, slot: number): boolean {
  const slotPath = writebackSlotPath(lockBase, slot);
  const probeOnce = (): boolean => {
    const probe = new DatabaseSync(slotPath, { timeout: 0 });
    try {
      probe.exec('BEGIN EXCLUSIVE');
      return false;
    } catch (err) {
      if (isSqliteBusyError(err)) return true;
      throw err;
    } finally {
      try { probe.close(); } catch { /* ignore */ }
    }
  };
  try {
    return probeOnce();
  } catch (err) {
    if (!isSqliteCorruptError(err)) throw err;
    unlinkCorruptLockSidecar(slotPath);
    return probeOnce();
  }
}

function closeWritebackHolder(holder: WritebackHolderState): void {
  if (writebackHolders.get(holder.lockBase) === holder) {
    writebackHolders.delete(holder.lockBase);
  }
  try { holder.coordDb.close(); } catch { /* ignore */ }
  try { holder.slotDb.close(); } catch { /* ignore */ }
}

function getOrCreateWritebackHolder(
  lockBase: string,
  busyTimeoutMs: number,
): WritebackHolderState | null {
  const existing = writebackHolders.get(lockBase);
  if (existing) return existing;

  const claimed = claimWritebackSlot(lockBase);
  if (!claimed) return null;

  let coordDb: DatabaseSync;
  try {
    coordDb = openWritebackCoordDb(`${lockBase}-writeback.lock`, busyTimeoutMs);
  } catch (err) {
    try { claimed.slotDb.close(); } catch { /* ignore */ }
    throw err;
  }

  try {
    const holder: WritebackHolderState = {
      lockBase,
      slot: claimed.slot,
      token: claimed.token,
      slotDb: claimed.slotDb,
      coordDb,
      stmtInsert: coordDb.prepare(
        `INSERT INTO writeback_locks (id, slot, owner_token, mode, actor_id, issue_id, workspace, deliverables_dir)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ),
      stmtDeleteById: coordDb.prepare(`DELETE FROM writeback_locks WHERE id = ?`),
      stmtDeleteByOwner: coordDb.prepare(`DELETE FROM writeback_locks WHERE slot = ? AND owner_token = ?`),
      stmtDeleteStaleForSlot: coordDb.prepare(`DELETE FROM writeback_locks WHERE slot = ? AND owner_token <> ?`),
      stmtSelectAll: coordDb.prepare(
        `SELECT id, slot, owner_token, mode, actor_id, issue_id, workspace, deliverables_dir FROM writeback_locks`,
      ),
      stmtSelectPublish: coordDb.prepare(
        `SELECT id, slot, owner_token, mode, actor_id, issue_id, workspace, deliverables_dir FROM writeback_locks WHERE mode = 'publish'`,
      ),
      localIds: new Set<string>(),
    };
    writebackHolders.set(lockBase, holder);
    return holder;
  } catch (err) {
    try { coordDb.close(); } catch { /* ignore */ }
    try { claimed.slotDb.close(); } catch { /* ignore */ }
    throw err;
  }
}

function cleanupLegacyWritebackLockFiles(dbPath: string): void {
  if (dbPath === ':memory:') return;
  try {
    const dir = path.dirname(dbPath);
    const prefix = `${path.basename(dbPath)}-writeback-`;
    const legacyBucketRe = /^[gp]?[0-9a-f]{3}\.lock$/;
    for (const entry of fs.readdirSync(dir)) {
      if (!entry.startsWith(prefix)) continue;
      if (!legacyBucketRe.test(entry.slice(prefix.length))) continue;
      const fullPath = path.join(dir, entry);
      try {
        const st = fs.lstatSync(fullPath);
        if (st.isFile() && st.size === 0) fs.unlinkSync(fullPath);
      } catch {
        // best-effort cleanup
      }
    }
  } catch {
    // best-effort cleanup
  }
}

/**
 * Single sidecar lock table + O(processes) crash-released SQLite slot locks
 * give exact actor/issue/subtree fencing without writing state.db, exploding
 * open FDs on macOS (ulimit -n 256), or leaving thousands of bucket lock files.
 * Grants never conflict with sibling grants; publications conflict with any
 * overlapping actor, issue, or ancestor/descendant path in either mode.
 * Crashed holders release their slot lock immediately in the OS so the next
 * caller reclaims their stale rows automatically.
 */
const cachedWritebackLockBase = new WeakMap<DatabaseSync, { location: string; lockBase: string }>();

function resolveWritebackLockBase(db: DatabaseSync, location: string): string {
  const cached = cachedWritebackLockBase.get(db);
  if (cached && cached.location === location) return cached.lockBase;
  const lockBase = canonicalHostRoot(location);
  cachedWritebackLockBase.set(db, { location, lockBase });
  return lockBase;
}

export function tryLockHostWriteback(
  db: DatabaseSync, actorId: string, workspace: string | null, issueId: string | null,
  mode: 'grant' | 'publish', deliverablesDir?: string, batch?: Set<string>,
  alreadyCanonical = false,
): (() => void) | null {
  const location = db.location();
  if (!location) return null;

  const normWorkspace = workspace ? (alreadyCanonical ? workspace : canonicalHostRoot(workspace)) : null;
  const normDeliverables = deliverablesDir
    ? (alreadyCanonical ? deliverablesDir : canonicalHostRoot(deliverablesDir))
    : null;
  const normIssueId = issueId?.trim().toUpperCase() || null;

  const batchKey = batch && mode === 'grant'
    ? JSON.stringify([actorId, normIssueId, normWorkspace, normDeliverables])
    : null;
  if (batchKey && batch!.has(batchKey)) {
    return () => {};
  }

  const paths: string[] = [];
  if (normWorkspace) paths.push(normWorkspace);
  if (normDeliverables && normDeliverables !== normWorkspace) paths.push(normDeliverables);

  const lockBase = resolveWritebackLockBase(db, location);
  let holder: WritebackHolderState | null = null;
  try {
    // Lease grants run under the main SQLite write lock. Contention must
    // return writeback_busy immediately, including during sidecar setup.
    const busyTimeoutMs = mode === 'grant' ? 0 : WRITEBACK_COORD_BUSY_TIMEOUT_MS;
    holder = getOrCreateWritebackHolder(lockBase, busyTimeoutMs);
    if (!holder) return null;

    const lockId = randomUUID();
    const checkedSlots = new Map<number, boolean>();
    let inCoordTx = false;
    try {
      // A publisher and a grant can share the same process-local holder.
      holder.coordDb.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}; BEGIN IMMEDIATE`);
      inCoordTx = true;

      holder.stmtDeleteStaleForSlot.run(holder.slot, holder.token);

      const rows = (mode === 'grant'
        ? holder.stmtSelectPublish.all()
        : holder.stmtSelectAll.all()) as unknown as WritebackLockRow[];

      for (const row of rows) {
        if (!writebackScopesConflict({ actorId, issueId: normIssueId, paths }, row)) {
          continue;
        }
        if (row.slot === holder.slot && row.owner_token === holder.token) {
          if (holder.localIds.has(row.id)) {
            holder.coordDb.exec('ROLLBACK');
            inCoordTx = false;
            if (holder.localIds.size === 0) closeWritebackHolder(holder);
            return null;
          }
          holder.stmtDeleteById.run(row.id);
          continue;
        }
        let alive = checkedSlots.get(row.slot);
        if (alive === undefined) {
          alive = isWritebackSlotAlive(lockBase, row.slot);
          checkedSlots.set(row.slot, alive);
        }
        if (alive) {
          holder.coordDb.exec('ROLLBACK');
          inCoordTx = false;
          if (holder.localIds.size === 0) closeWritebackHolder(holder);
          return null;
        }
        holder.stmtDeleteByOwner.run(row.slot, row.owner_token);
      }

      holder.stmtInsert.run(
        lockId,
        holder.slot,
        holder.token,
        mode,
        actorId,
        normIssueId,
        normWorkspace,
        normDeliverables,
      );
      holder.coordDb.exec('COMMIT');
      inCoordTx = false;
    } catch (err) {
      if (inCoordTx) {
        try { holder.coordDb.exec('ROLLBACK'); } catch { /* ignore */ }
      }
      if (holder.localIds.size === 0) closeWritebackHolder(holder);
      throw err;
    }

    holder.localIds.add(lockId);
    if (batchKey) batch!.add(batchKey);

    const activeHolder = holder;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      activeHolder.localIds.delete(lockId);
      const isLast = activeHolder.localIds.size === 0;
      try {
        activeHolder.coordDb.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}; BEGIN IMMEDIATE`);
        try {
          if (isLast) {
            activeHolder.stmtDeleteByOwner.run(activeHolder.slot, activeHolder.token);
          } else {
            activeHolder.stmtDeleteById.run(lockId);
          }
          activeHolder.coordDb.exec('COMMIT');
        } catch (innerErr) {
          try { activeHolder.coordDb.exec('ROLLBACK'); } catch { /* ignore */ }
          throw innerErr;
        }
      } catch {
        // Best-effort: closing slotDb on last release invalidates any leftover row.
      } finally {
        if (activeHolder.localIds.size === 0) {
          closeWritebackHolder(activeHolder);
        }
      }
    };
  } catch (err) {
    if (holder && holder.localIds.size === 0) closeWritebackHolder(holder);
    if (isSqliteBusyError(err)) return null;
    throw err;
  }
}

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

export class KernelDb {
  readonly raw: DatabaseSync;
  readonly dbPath: string;
  private readonly normalizedDbPath: string | null;
  private readonly dbGenerationPath: string | null;
  private readonly dbGenerationIntentPath: string | null;
  private dbGenerationFd: number | null = null;
  private readonly busyTimeoutMs: number;
  private readonly writeLockLatency = new LatencyHistogram();
  private writeBusyErrors = 0;
  private readonly walAutoCheckpoint: number;
  private readonly env?: NodeJS.ProcessEnv;

  private readonly stmtInsertSync: StatementSync;
  private readonly stmtMaxSyncSeq: StatementSync;
  private stmtKernelMetaGet?: StatementSync;
  private stmtKernelMetaUpsert?: StatementSync;
  private stmtTotalChanges?: StatementSync;
  private cachedDbEpoch: string | null = null;
  private lastCommittedGenTotalChanges = 0;
  private txCommitGenerationRequested = false;
  private inTx = false;
  private txSawIssueSyncAction = false;
  private txSawInboxSyncAction = false;
  private txStartTotalChanges = 0;
  private groupCommitBatchCtx: GroupCommitBatchContext | null = null;
  private sqliteFullEscapeFn: (() => unknown) | null = null;
  private ftsDirectTxRetryActive = false;
  private firstWriteMarkerPending = false;
  private closed = false;

  constructor(dbPath: string, opts: OpenDbOptions = {}) {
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
    this.walAutoCheckpoint = walAutoCheckpoint;
    const cacheSizeKb = opts.cacheSizeKb ?? 65536;

    const fastTestSqlite = process.env.LEAF_TEST_FAST_SQLITE === '1';
    this.raw = new DatabaseSync(dbPath, { timeout: busyTimeoutMs });
    this.normalizedDbPath = normalizeWalDbPath(dbPath);
    this.dbGenerationPath = this.normalizedDbPath
      ? `${this.normalizedDbPath}-epoch-generation`
      : null;
    this.dbGenerationIntentPath = this.dbGenerationPath
      ? `${this.dbGenerationPath}-intent`
      : null;
    try {
      // VACUUM INTO copies kernel_meta but leaves rollback journaling enabled.
      // Commit the new epoch *before* WAL can erase that evidence, including
      // when startup is killed or the next write hits SQLITE_BUSY.
      const wasWal = this.raw.prepare('PRAGMA journal_mode').get()?.journal_mode === 'wal';
      const hasMeta = this.raw.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='kernel_meta'").get();
      if (hasMeta) this.advanceDbMarker(wasWal ? 'wal' : 'rollback');
      // Enable pointer maps before creating tables. Existing NONE databases
      // require a rebuild, which is reserved for idle maintenance.
      if (Number(this.raw.prepare('PRAGMA page_count').get()?.page_count) <= 1) {
        this.raw.exec('PRAGMA auto_vacuum = INCREMENTAL;');
      }
      this.raw.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = ${fastTestSqlite ? 'OFF' : 'NORMAL'};
      PRAGMA busy_timeout = ${busyTimeoutMs};
      PRAGMA foreign_keys = ON;
      PRAGMA recursive_triggers = ON;
      PRAGMA temp_store = MEMORY;
      PRAGMA cache_size = -${cacheSizeKb};
      PRAGMA wal_autocheckpoint = ${walAutoCheckpoint};
      PRAGMA journal_size_limit = ${DEFAULT_WAL_JOURNAL_SIZE_LIMIT_BYTES};
      PRAGMA analysis_limit = 400;
      `);

      if (canTakeSchemaFastPath(this.raw)) {
        runSteadyStateStartupReconciliations(this.raw, this.env);
      } else {
        this.raw.exec(SCHEMA_DDL);
        // Backfill legacy >8 KiB inbox / >4-8 KiB messages_meta FTS entries while
        // any prior partial tail indexes still match the legacy bounds.
        backfillLongProseFtsIfNeeded(this.raw, LONG_PROSE_FTS_BACKFILL_SENTINEL);
        reconcileCanonicalSchema(this.raw, this.env);
        if (!hasMeta) this.advanceDbMarker('rollback');
        ensureReleaseTurnOutcomesSchemaIfNeeded(this.raw);
        initializeCanonicalSchemaMetadata(this.raw);
        // Existing CLI history rows may have been indexed by an older raw-SQL
        // importer. Repair them before exposing the upgraded database.
        runSteadyStateStartupReconciliations(this.raw, this.env, { forceCliHistoryReindex: true });
        const currentVersion = Number(
          (this.raw.prepare('PRAGMA user_version').get() as { user_version: number }).user_version,
        );
        if (currentVersion < SCHEMA_VERSION) {
          this.raw.exec(`PRAGMA user_version = ${SCHEMA_VERSION};`);
        }
        persistSchemaFingerprint(this.raw);
      }

      if (this.normalizedDbPath) this.initializeReportWorkspace(this.normalizedDbPath, !!hasMeta);
      this.stmtInsertSync = this.raw.prepare(
        `INSERT INTO sync_actions (ts, entity_type, entity_id, op, payload) VALUES (?, ?, ?, ?, ?)`,
      );
      this.stmtMaxSyncSeq = this.raw.prepare(
        `SELECT COALESCE(MAX(seq), 0) AS seq FROM sync_actions`,
      );
      this.cachedDbEpoch = this.readDbEpoch();
      this.lastCommittedGenTotalChanges = this.readTotalChanges();
    } catch (err) {
      this.closeDbGenerationFd();
      try { this.raw.close(); } catch { /* preserve the initialization error */ }
      throw err;
    }
  }

  // Keep this independent of db_epoch, which rotates on restore and inode changes.
  // A new database (including a partially initialized schema) never probes the
  // path-derived bucket. Only an existing workspace may migrate one in place.
  private initializeReportWorkspace(db: string, existing: boolean): void {
    let value = this.readKernelMetaValue(REPORT_WORKSPACE_KEY);
    if (value === undefined) {
      const legacy = existing && this.raw.prepare(`
        SELECT 1 FROM actors WHERE kind='root' UNION ALL SELECT 1 FROM issues LIMIT 1
      `).get();
      this.raw.prepare('INSERT OR IGNORE INTO kernel_meta (key, val, updated_at) VALUES (?, ?, ?)')
        .run(REPORT_WORKSPACE_KEY, newReportWorkspaceId(legacy ? db : null, this.env), Date.now());
      this.syncWal();
      value = this.readKernelMetaValue(REPORT_WORKSPACE_KEY);
    }
    if (typeof value !== 'string') return;
    // Commit the intended owner before creating its marker. A crash on either
    // side of the filesystem operation resumes with the same token. Once
    // finalized, a missing marker never authorizes adoption of existing files.
    const pending = value.startsWith('pending:');
    const id = pending ? value.slice('pending:'.length) : value;
    if (pending) {
      if (!claimLegacyReportWorkspace(id, this.env)) return;
      this.writeKernelMetaValue(REPORT_WORKSPACE_KEY, id, Date.now());
    }
    publishReportWorkspaceId(db, id);
  }

  reportWorkspace(mode: 'existing' | 'ensure' = 'existing'): string | null {
    return ownedReportWorkspace(this.readKernelMetaValue(REPORT_WORKSPACE_KEY), this.env, mode);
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

  private readTotalChanges(): number {
    this.stmtTotalChanges ??= this.raw.prepare('SELECT total_changes() AS n');
    return Number((this.stmtTotalChanges.get() as { n: number }).n);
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
    if (this.readTotalChanges() !== this.txStartTotalChanges) {
      return fn();
    }
    this.raw.exec('COMMIT');
    try {
      return fn();
    } finally {
      this.beginImmediate();
      this.reconcileDbGenerationIntent();
      this.txStartTotalChanges = this.readTotalChanges();
    }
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

  private readKernelMetaValue(key: string): unknown {
    this.stmtKernelMetaGet ??= this.raw.prepare('SELECT val FROM kernel_meta WHERE key = ?');
    return (this.stmtKernelMetaGet.get(key) as { val?: unknown } | undefined)?.val;
  }

  private readDbEpoch(): string | null {
    const value = this.readKernelMetaValue('db_epoch');
    return typeof value === 'string' && value.length > 0 ? value : null;
  }

  private writeKernelMetaValue(key: string, val: string, now: number): void {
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
  private reconcileDbGenerationIntent(): void {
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

  private rollbackWriteTransaction(): void {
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

  private closeDbGenerationFd(): void {
    const fd = this.dbGenerationFd;
    this.dbGenerationFd = null;
    if (fd === null) return;
    try { fs.closeSync(fd); } catch { /* ignore */ }
  }

  // A same-inode restore can rewind everything inside SQLite, including
  // db_file_id. Compare with the marker outside the snapshot on open. Advance
  // it before the first writer transaction (offline snapshots) and again on
  // clean close (snapshots taken during this run).
  private advanceDbMarker(onOpen?: 'wal' | 'rollback'): void {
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
  private beginImmediate(): void {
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

  inTransaction<T>(fn: () => T, opts?: InTransactionOptions): T {
    if (this.inTx) {
      if (opts?.commitGeneration) {
        this.txCommitGenerationRequested = true;
      }
      return fn();
    }
    if (this.firstWriteMarkerPending) this.advanceDbMarker();
    this.sqliteFullEscapeFn = null;
    this.txCommitGenerationRequested = Boolean(opts?.commitGeneration);
    this.txSawIssueSyncAction = false;
    this.txSawInboxSyncAction = false;
    let committed = false;
    let bodyTxOpened = false;
    let needsFtsRetryOutsideQueue = false;
    let result!: T;
    try {
      this.beginImmediate();
      // The SQLite lock is ours as soon as BEGIN succeeds, even if setup
      // fails before the deliverable queue opens its own scope.
      this.inTx = true;
      this.reconcileDbGenerationIntent();
      this.txStartTotalChanges = this.readTotalChanges();
      beginPendingDeliverableBodyTx(this.raw);
      bodyTxOpened = true;
      result = fn();
      if (this.txSawIssueSyncAction || this.txSawInboxSyncAction) {
        advanceDeliverablesWatermarkInTx(this.raw, {
          issue: this.txSawIssueSyncAction,
          inbox: this.txSawInboxSyncAction,
        });
      }
      if (this.readTotalChanges() !== this.txStartTotalChanges) {
        const currentEpoch = this.readDbEpoch();
        const epochChanged = currentEpoch !== this.cachedDbEpoch;
        const useIntentCommit = this.txCommitGenerationRequested || epochChanged;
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
      } else {
        this.raw.exec('COMMIT');
      }
      committed = true;
      commitPendingDeliverableBodyTx(this.raw);
    } catch (err) {
      if (this.inTx && !committed) {
        this.rollbackWriteTransaction();
        if (bodyTxOpened) rollbackPendingDeliverableBodyTx(this.raw);
      }
      const fullEscape = this.sqliteFullEscapeFn as (() => unknown) | null;
      this.sqliteFullEscapeFn = null;
      if (!committed && fullEscape && isSqliteFullError(err)) {
        result = fullEscape() as T;
        committed = true;
        // The escape hatch commits its own transaction outside the normal
        // wrapper. Record that commit in the same monotonic sequence.
        this.beginImmediate();
        try {
          this.reconcileDbGenerationIntent();
          this.commitDbGeneration(this.readDbCommitGeneration());
          this.cachedDbEpoch = this.readDbEpoch();
        } catch (generationErr) {
          this.rollbackWriteTransaction();
          throw generationErr;
        }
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
    if (this.firstWriteMarkerPending && !this.raw.isTransaction) this.advanceDbMarker();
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
      this.readTotalChanges() > this.lastCommittedGenTotalChanges
    ) {
      this.beginImmediate();
      try {
        this.reconcileDbGenerationIntent();
        this.commitDbGeneration(this.readDbCommitGeneration());
      } catch (err) {
        this.rollbackWriteTransaction();
        throw err;
      }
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
        if (this.normalizedDbPath && this.readTotalChanges() > 0) {
          this.raw.exec('PRAGMA busy_timeout = 0; PRAGMA synchronous = FULL;');
          this.advanceDbMarker();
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
      this.closeDbGenerationFd();
    }
  }
}

export function openKernelDb(dbPath: string, opts?: OpenDbOptions): KernelDb {
  return new KernelDb(dbPath, opts);
}

export { openReadOnlyDb, type OpenReadOnlyDbOptions } from '../../../store/src/index.ts';
