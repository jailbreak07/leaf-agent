import { DatabaseSync } from 'node:sqlite';
import { assertRuntimeResource } from '../../../platform/src/index.ts';
import { registerFtsShadowVacuumRepairHandler } from './search-index-writer.ts';
import { KernelDbCore, type OpenDbOptions } from './db/kernel-db.ts';
import { repairFtsShadowTables } from './db/startup.ts';
import { acquireKernelWriterLock as lockWriter } from './db/writer-lock.ts';
import { tryLockHostWriteback as lockWriteback } from './db/writeback-locks.ts';

export { openReadOnlyDb, type OpenReadOnlyDbOptions } from '../../../store/src/index.ts';
export {
  DeferToSoloBatchSignal,
  type GroupCommitBatchContext,
  type InTransactionOptions,
  type OpenDbOptions,
  type SyncEntityType,
  type SyncOp,
} from './db/kernel-db.ts';
export { isSqliteCorruptError, isSqliteFullError } from './db/sqlite-errors.ts';
export { canonicalHostRoot } from './db/writeback-locks.ts';

// Keep all writable SQLite opens at the single-writer boundary, including
// sidecar locks and the special non-defensive connection used for FTS repair.
function openWritableDb(filename: string, timeout: number): DatabaseSync {
  return new DatabaseSync(filename, { timeout });
}

let ftsShadowVacuumRepairHandlerRegistered = false;

function ensureFtsShadowVacuumRepairHandlerRegistered(): void {
  if (ftsShadowVacuumRepairHandlerRegistered) return;
  ftsShadowVacuumRepairHandlerRegistered = true;
  registerFtsShadowVacuumRepairHandler((loc: string) => {
    assertRuntimeResource(loc, 'db', 'server');
    const repair = new DatabaseSync(
      loc,
      { defensive: false, timeout: 2000 } as ConstructorParameters<typeof DatabaseSync>[1],
    );
    repairFtsShadowTables(repair);
  });
}

export class KernelDb extends KernelDbCore {
  constructor(dbPath: string, opts: OpenDbOptions = {}) {
    ensureFtsShadowVacuumRepairHandlerRegistered();
    super(openWritableDb, dbPath, opts);
  }
}

export function openKernelDb(dbPath: string, opts?: OpenDbOptions): KernelDb {
  return new KernelDb(dbPath, opts);
}

export function acquireKernelWriterLock(filename: string): DatabaseSync | null {
  return lockWriter(openWritableDb, filename);
}

export function tryLockHostWriteback(
  db: DatabaseSync, actorId: string, workspace: string | null, issueId: string | null,
  mode: 'grant' | 'publish', deliverablesDir?: string, batch?: Set<string>,
  alreadyCanonical = false,
): (() => void) | null {
  return lockWriteback(openWritableDb, db, actorId, workspace, issueId, mode, deliverablesDir, batch, alreadyCanonical);
}
