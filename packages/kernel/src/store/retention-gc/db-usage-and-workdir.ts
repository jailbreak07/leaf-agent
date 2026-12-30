// SQLite state.db size measurement and lock-outside work_dir filesystem probes
// for Kernel bounded RetentionGc.

import fs from 'node:fs';
import type { KernelDb } from '../db.ts';

export type WorkDirProbeResult =
  | { state: 'ok' }
  | { state: 'missing'; reason: 'missing' | 'not_a_directory'; errno?: string }
  | { state: 'inaccessible'; errno: string; message?: string };

const DEFINITE_MISSING_WORKDIR_ERRNOS = new Set<string>(['ENOENT', 'ENOTDIR']);

export interface StateDbUsage {
  /** SQLite pages that are currently in use, excluding freelist pages. */
  effectivePageBytes: number;
  /** Main database file size on disk. */
  physicalDbBytes: number;
  /** WAL sidecar size on disk, when present. */
  walBytes: number;
  /** Background pressure includes physical disk space awaiting reclamation. */
  bytes: number;
}

function effectiveStateDbBytes(db: KernelDb): number {
  let pageSize = 0;
  let pageCount = 0;
  let freelistCount = 0;
  try {
    pageSize = Number((db.raw.prepare('PRAGMA page_size').get() as { page_size?: unknown } | undefined)?.page_size ?? 0);
    pageCount = Number((db.raw.prepare('PRAGMA page_count').get() as { page_count?: unknown } | undefined)?.page_count ?? 0);
    freelistCount = Number((db.raw.prepare('PRAGMA freelist_count').get() as { freelist_count?: unknown } | undefined)?.freelist_count ?? 0);
  } catch {
    // A closed or legacy connection reports zero logical usage. Physical sizes
    // below remain useful when available.
  }
  return Number.isSafeInteger(pageSize) && pageSize > 0 && Number.isSafeInteger(pageCount) && pageCount >= 0
    ? Math.max(0, pageCount - Math.max(0, freelistCount)) * pageSize
    : 0;
}

// Closing any independent descriptor for the main DB inode releases SQLite's
// process-wide POSIX locks. Use stat(2) even when a connection is already open.
function fileSize(filePath: string): number {
  try {
    return fs.statSync(filePath, { throwIfNoEntry: false })?.size ?? 0;
  } catch {
    return 0;
  }
}

/** Content admission counts live pages only, falling back to the main file. */
export function measureLiveStateDbBytes(db: KernelDb): number {
  const bytes = effectiveStateDbBytes(db);
  return bytes > 0 || db.dbPath === ':memory:' ? bytes : fileSize(db.dbPath);
}

/**
 * Measure state.db without opening a second connection or forcing a blocking
 * checkpoint. The effective page count catches logical growth while db+WAL
 * catches bytes that still occupy disk before the next checkpoint.
 */
export function measureStateDbUsage(db: KernelDb): StateDbUsage {
  const effectivePageBytes = effectiveStateDbBytes(db);
  const physicalDbBytes = db.dbPath === ':memory:' ? 0 : fileSize(db.dbPath);
  const walBytes = db.dbPath === ':memory:' ? 0 : fileSize(`${db.dbPath}-wal`);
  return {
    effectivePageBytes,
    physicalDbBytes,
    walBytes,
    bytes: Math.max(effectivePageBytes, physicalDbBytes + walBytes),
  };
}

export function probeWorkDir(dirPath: string): WorkDirProbeResult {
  try {
    const stat = fs.statSync(dirPath);
    if (stat.isDirectory()) return { state: 'ok' };
    return { state: 'missing', reason: 'not_a_directory' };
  } catch (err) {
    const e = err as NodeJS.ErrnoException | null;
    const errno = typeof e?.code === 'string' && e.code.trim().length > 0 ? e.code.trim() : 'UNKNOWN';
    if (DEFINITE_MISSING_WORKDIR_ERRNOS.has(errno)) {
      return { state: 'missing', reason: 'missing', errno };
    }
    return {
      state: 'inaccessible',
      errno,
      ...(typeof e?.message === 'string' && e.message.trim().length > 0 ? { message: e.message } : {}),
    };
  }
}
