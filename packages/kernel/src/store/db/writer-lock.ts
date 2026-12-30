import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { assertRuntimeResource } from '../../../../platform/src/index.ts';
import { isSqliteBusyError, isSqliteCorruptError } from './sqlite-errors.ts';

export type OpenWritableDb = (filename: string, timeout: number) => DatabaseSync;

export function unlinkCorruptLockSidecar(lockPath: string): void {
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
export function acquireKernelWriterLock(open: OpenWritableDb, filename: string): DatabaseSync | null {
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
    const lock = open(lockPath, 0);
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
