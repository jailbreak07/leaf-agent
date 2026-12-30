import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { isSqliteBusyError, isSqliteCorruptError } from './sqlite-errors.ts';
import { unlinkCorruptLockSidecar, type OpenWritableDb } from './writer-lock.ts';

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
  open: OpenWritableDb,
  coordPath: string,
  busyTimeoutMs: number,
): DatabaseSync {
  const openOnce = () => {
    const coordDb = open(coordPath, busyTimeoutMs);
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

function claimWritebackSlot(
  open: OpenWritableDb,
  lockBase: string,
): { slot: number; slotDb: DatabaseSync; token: string } | null {
  for (let slot = 0; slot < WRITEBACK_MAX_SLOTS; slot += 1) {
    const slotPath = writebackSlotPath(lockBase, slot);
    const openSlotOnce = (): DatabaseSync => {
      const slotDb = open(slotPath, 0);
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

function isWritebackSlotAlive(open: OpenWritableDb, lockBase: string, slot: number): boolean {
  const slotPath = writebackSlotPath(lockBase, slot);
  const probeOnce = (): boolean => {
    const probe = open(slotPath, 0);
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
  open: OpenWritableDb,
  lockBase: string,
  busyTimeoutMs: number,
): WritebackHolderState | null {
  const existing = writebackHolders.get(lockBase);
  if (existing) return existing;

  const claimed = claimWritebackSlot(open, lockBase);
  if (!claimed) return null;

  let coordDb: DatabaseSync;
  try {
    coordDb = openWritebackCoordDb(open, `${lockBase}-writeback.lock`, busyTimeoutMs);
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

export function cleanupLegacyWritebackLockFiles(dbPath: string): void {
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
  open: OpenWritableDb,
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
    holder = getOrCreateWritebackHolder(open, lockBase, busyTimeoutMs);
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
          alive = isWritebackSlotAlive(open, lockBase, row.slot);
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
