// Unconfirmed-spend ledger directory resolution and live SQLite workspace db_epoch probing.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { UnconfirmedSpendLedgerTarget } from './storage.ts';

export const LEDGER_DIRNAME = 'unconfirmed-spend-ledger';
export const FALLBACK_PARENT_DIRNAME =
  typeof process.getuid === 'function' ? `leaf-unconfirmed-spend-${process.getuid()}` : 'leaf-unconfirmed-spend';
export const QUARANTINE_DIRNAME = 'quarantine';

export function normLedgerEpoch(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

export interface ResolvedLedgerLocation {
  readonly durableRoot: string;
  readonly segments: readonly string[];
  readonly ledgerDir: string;
}

export function resolveUnconfirmedSpendLedgerLocation(
  target: string | UnconfirmedSpendLedgerTarget,
): ResolvedLedgerLocation {
  const tmpRoot = path.resolve(os.tmpdir());
  const fallbackLedgerDir = path.join(tmpRoot, FALLBACK_PARENT_DIRNAME, LEDGER_DIRNAME);
  const buildFallback = (): ResolvedLedgerLocation => ({
    durableRoot: tmpRoot,
    segments: [FALLBACK_PARENT_DIRNAME, LEDGER_DIRNAME],
    ledgerDir: fallbackLedgerDir,
  });
  const buildFromParent = (parentDir: string): ResolvedLedgerLocation => {
    const durableRoot = path.resolve(parentDir);
    const ledgerDir = path.join(durableRoot, LEDGER_DIRNAME);
    if (ledgerDir === fallbackLedgerDir) {
      return buildFallback();
    }
    return {
      durableRoot,
      segments: [LEDGER_DIRNAME],
      ledgerDir,
    };
  };

  if (typeof target === 'string') {
    const trimmed = target.trim();
    if (trimmed) {
      const resolved = path.resolve(trimmed);
      if (path.basename(resolved) === LEDGER_DIRNAME) {
        if (resolved === fallbackLedgerDir) {
          return buildFallback();
        }
        return {
          durableRoot: path.dirname(resolved),
          segments: [LEDGER_DIRNAME],
          ledgerDir: resolved,
        };
      }
      return buildFromParent(path.dirname(resolved));
    }
    return buildFallback();
  }
  const dbPath = target.dbPath?.trim();
  if (dbPath) {
    return buildFromParent(path.dirname(path.resolve(dbPath)));
  }
  const envStateDir = target.env?.LEAF_STATE_DIR?.trim();
  if (envStateDir) {
    return buildFromParent(envStateDir);
  }
  const envDataDir = target.env?.LEAF_DATA_DIR?.trim();
  if (envDataDir) {
    return buildFromParent(envDataDir);
  }
  const sockPath = target.socketPath?.trim();
  if (sockPath && !sockPath.startsWith('\\\\.\\pipe\\')) {
    return buildFromParent(path.dirname(path.resolve(sockPath)));
  }
  return buildFallback();
}

function resolveLedgerDbPath(target: string | UnconfirmedSpendLedgerTarget): string | undefined {
  if (typeof target === 'string') {
    const trimmed = target.trim();
    if (!trimmed || path.basename(path.resolve(trimmed)) === LEDGER_DIRNAME) return undefined;
    return trimmed;
  }
  const dbPath = target.dbPath?.trim() || target.env?.LEAF_STATE_DB?.trim();
  return dbPath || undefined;
}

export interface UnconfirmedSpendLedgerDbEpochInfo {
  readonly epoch?: string;
  readonly updatedAt?: number;
}

// Keep at most one idle reader through a burst of failures. Always query the
// live epoch, including after an in-place reset that only changed the WAL.
let epochReader: {
  path: string;
  dev: bigint;
  ino: bigint;
  db: DatabaseSync;
  idle: NodeJS.Timeout;
} | undefined;

function closeEpochReader(): void {
  if (!epochReader) return;
  clearTimeout(epochReader.idle);
  try {
    epochReader.db.close();
  } catch {
    // A read-only probe must never make ledger persistence fail.
  }
  epochReader = undefined;
}

function ledgerEpochReader(file: string): DatabaseSync {
  const dbPath = path.resolve(file);
  const { dev, ino } = fs.statSync(dbPath, { bigint: true });
  if (epochReader && epochReader.path === dbPath && ino !== 0n &&
      epochReader.dev === dev && epochReader.ino === ino) {
    epochReader.idle.refresh();
    return epochReader.db;
  }
  closeEpochReader();
  const db = new DatabaseSync(dbPath, { readOnly: true, timeout: 1_000 });
  epochReader = { path: dbPath, dev, ino, db, idle: setTimeout(closeEpochReader, 1_000).unref() };
  return db;
}

/**
 * Reads the current workspace generation without creating or mutating a database.
 * Ledger-only tests and legacy callers may not have a SQLite file, so the absence
 * of an epoch is intentionally represented as `undefined`.
 */
export function resolveUnconfirmedSpendLedgerDbEpoch(
  target: string | UnconfirmedSpendLedgerTarget,
): string | undefined {
  return resolveUnconfirmedSpendLedgerDbEpochInfo(target).epoch;
}

/**
 * Reads both the current workspace epoch and the timestamp at which that epoch
 * was installed. The timestamp lets replay retire pre-reset records written by
 * older runners that predate the epoch marker in the durable ledger entry.
 */
export function resolveUnconfirmedSpendLedgerDbEpochInfo(
  target: string | UnconfirmedSpendLedgerTarget,
): UnconfirmedSpendLedgerDbEpochInfo {
  if (typeof target !== 'string') {
    const explicit = target.dbEpoch?.trim();
    if (explicit) return { epoch: explicit };
  }
  const dbPath = resolveLedgerDbPath(target);
  if (!dbPath || dbPath === ':memory:') return {};
  try {
    // Legacy schemas lack updated_at. Read the single row in either shape.
    const row = ledgerEpochReader(dbPath)
      .prepare("SELECT * FROM kernel_meta WHERE key = 'db_epoch' LIMIT 1")
      .get();
    const epoch = typeof row?.val === 'string' ? row.val.trim() : '';
    const updatedAt =
      typeof row?.updated_at === 'number' && Number.isFinite(row.updated_at) && row.updated_at > 0
        ? row.updated_at
        : undefined;
    return {
      ...(epoch ? { epoch } : {}),
      ...(updatedAt !== undefined ? { updatedAt } : {}),
    };
  } catch {
    closeEpochReader();
    return {};
  }
}

export function resolveUnconfirmedSpendLedgerPath(
  target: string | UnconfirmedSpendLedgerTarget,
): string {
  return resolveUnconfirmedSpendLedgerLocation(target).ledgerDir;
}
