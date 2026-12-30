// Shared unconfirmed-spend ledger types, test fs hooks, and strict atomic durable
// filesystem primitives (O_CREAT|O_EXCL temp write -> fchmod 0600 -> fsync -> rename -> dir fsync).

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { BoundarySpendAccountingItem } from '../../../kernel/src/index.ts';
import { getErrnoCode } from '../runner-primitives.ts';
import type { SessionCumulativeUsage } from '../usage-accounting.ts';

export interface UnconfirmedSpendSessionWatermark {
  readonly sessionId: string;
  readonly usage: SessionCumulativeUsage;
}

export interface UnconfirmedSpendLedgerEntry {
  readonly version: 1;
  readonly recordedAt: number;
  readonly source: 'api' | 'harness';
  /** SQLite workspace generation that owns this financial record. */
  readonly dbEpoch?: string;
  readonly actorId: string;
  readonly sessionId: string;
  readonly turnId: string;
  readonly leaseEpoch?: number;
  readonly reservationId?: string;
  readonly totalCostCents: number;
  readonly spendItems: readonly BoundarySpendAccountingItem[];
  readonly usageOwnerSessionId?: string;
  readonly sessionCumulativeUsage?: SessionCumulativeUsage;
  readonly sessionWatermarks?: readonly UnconfirmedSpendSessionWatermark[];
  readonly error: string;
}

export interface QuarantinedSpendLedgerEntry {
  readonly version: 1;
  readonly quarantinedAt: number;
  readonly quarantineReason: string;
  readonly filePath: string;
  readonly entry: UnconfirmedSpendLedgerEntry;
}

export interface UnconfirmedSpendLedgerTarget {
  readonly dbPath?: string;
  readonly socketPath?: string;
  /** Explicit epoch override for callers that already hold the live workspace epoch. */
  readonly dbEpoch?: string;
  readonly env?: NodeJS.ProcessEnv;
}

export interface SpendLedgerFsHooks {
  readonly statSync?: typeof fs.statSync;
  readonly mkdirSync?: typeof fs.mkdirSync;
  readonly readdirSync?: typeof fs.readdirSync;
  readonly openSync?: typeof fs.openSync;
  readonly writeSync?: typeof fs.writeSync;
  readonly fsyncSync?: typeof fs.fsyncSync;
  readonly fchmodSync?: typeof fs.fchmodSync;
  readonly closeSync?: typeof fs.closeSync;
  readonly renameSync?: typeof fs.renameSync;
  readonly unlinkSync?: typeof fs.unlinkSync;
}

export interface RecordUnconfirmedSpendResult {
  readonly persisted: boolean;
  readonly filePath: string;
  readonly error?: string;
}

export interface CorruptSpendLedgerFile {
  readonly filePath: string;
  readonly fileName: string;
  readonly raw: string;
  readonly reason: string;
}

export interface InspectedUnconfirmedSpendLedger {
  readonly filePath: string;
  readonly ledgerDir: string;
  readonly entries: UnconfirmedSpendLedgerEntry[];
  readonly quarantinedEntries: QuarantinedSpendLedgerEntry[];
  readonly corruptFiles: CorruptSpendLedgerFile[];
  readonly orphanedTempFiles: string[];
  readonly readErrors?: string[];
}

export interface ReplayUnconfirmedSpendResult {
  readonly filePath: string;
  readonly ledgerDir: string;
  readonly totalRead: number;
  readonly settled: number;
  readonly quarantined: number;
  readonly remaining: number;
  readonly corruptPreserved: number;
  readonly errors: string[];
}

export interface ResolvedFsOps {
  readonly statSync: typeof fs.statSync;
  readonly mkdirSync: typeof fs.mkdirSync;
  readonly readdirSync: typeof fs.readdirSync;
  readonly openSync: typeof fs.openSync;
  readonly writeSync: typeof fs.writeSync;
  readonly fsyncSync: typeof fs.fsyncSync;
  readonly fchmodSync: typeof fs.fchmodSync;
  readonly closeSync: typeof fs.closeSync;
  readonly renameSync: typeof fs.renameSync;
  readonly unlinkSync: typeof fs.unlinkSync;
}

const UNSUPPORTED_DIR_FSYNC_ERRNOS = new Set([
  'EINVAL',
  'EBADF',
  'ENOSYS',
  'ENOTSUP',
  'EOPNOTSUPP',
]);
const UNSUPPORTED_FCHMOD_ERRNOS = new Set([
  'ENOSYS',
  'ENOTSUP',
  'EOPNOTSUPP',
]);

let globalTestFsHooks: SpendLedgerFsHooks | null = null;

/** Test-only hook to inject deterministic fsync/fchmod/rename I/O errors across E2E paths. */
export function setUnconfirmedSpendLedgerFsHooksForTest(hooks: SpendLedgerFsHooks | null): void {
  globalTestFsHooks = hooks;
}

export function resolveFsOps(override?: SpendLedgerFsHooks): ResolvedFsOps {
  const h = override ?? globalTestFsHooks ?? undefined;
  return {
    statSync: h?.statSync ?? fs.statSync,
    mkdirSync: h?.mkdirSync ?? fs.mkdirSync,
    readdirSync: h?.readdirSync ?? fs.readdirSync,
    openSync: h?.openSync ?? fs.openSync,
    writeSync: h?.writeSync ?? fs.writeSync,
    fsyncSync: h?.fsyncSync ?? fs.fsyncSync,
    fchmodSync: h?.fchmodSync ?? fs.fchmodSync,
    closeSync: h?.closeSync ?? fs.closeSync,
    renameSync: h?.renameSync ?? fs.renameSync,
    unlinkSync: h?.unlinkSync ?? fs.unlinkSync,
  };
}

function writeAllSync(fd: number, buf: Buffer, ops: ResolvedFsOps): void {
  let offset = 0;
  while (offset < buf.length) {
    const written = ops.writeSync(fd, buf, offset, buf.length - offset);
    if (written <= 0) {
      throw new Error(`Short write to unconfirmed spend ledger (${offset}/${buf.length} bytes)`);
    }
    offset += written;
  }
}

export function fsyncDirStrict(dirPath: string, ops: ResolvedFsOps): void {
  let dirFd: number | undefined;
  try {
    dirFd = ops.openSync(dirPath, fs.constants.O_RDONLY);
    ops.fsyncSync(dirFd);
  } catch (err) {
    const code = getErrnoCode(err);
    if (code && UNSUPPORTED_DIR_FSYNC_ERRNOS.has(code)) {
      return;
    }
    if (process.platform === 'win32' && (code === 'EPERM' || code === 'EISDIR')) {
      return;
    }
    throw err;
  } finally {
    if (dirFd !== undefined) {
      try {
        ops.closeSync(dirFd);
      } catch {
        // ignore close error on read-only directory fd
      }
    }
  }
}

function enforceMode0600Strict(fd: number, ops: ResolvedFsOps): void {
  try {
    ops.fchmodSync(fd, 0o600);
  } catch (err) {
    const code = getErrnoCode(err);
    if (code && UNSUPPORTED_FCHMOD_ERRNOS.has(code)) {
      return;
    }
    if (process.platform === 'win32' && code === 'EINVAL') {
      return;
    }
    throw err;
  }
}

// Only the direct ledger directory can reuse a successful parent sync.
// A changed parent or replaced child, even at the same path, needs a fresh
// sync. Quarantine and shared temp directory chains always sync every level.
let syncedLedgerDirectory: string | undefined;

/**
 * Enforces the durable-root precondition (`durableRoot` MUST already exist and be a directory;
 * no arbitrary recursive `mkdir -p` above `durableRoot`), then walks `segments` step-by-step:
 * - Creates each child non-recursively (`{ recursive: false, mode }`), tolerating ONLY `EEXIST`
 *   after verifying the existing entry is a directory.
 * - EEXIST alone never proves a concurrent creator synced the parent.
 * - NEVER deletes/rolls back created directories on fsync error so a concurrent writer's synced
 *   directory incarnation is never removed or replaced.
 */
function ensureDirChainFromDurableRootSync(
  durableRoot: string,
  segments: readonly string[],
  mode: number,
  ops: ResolvedFsOps,
): void {
  const rootStat = ops.statSync(durableRoot);
  if (!rootStat.isDirectory()) {
    throw Object.assign(
      new Error(`ENOTDIR: durable root is not a directory: ${durableRoot}`),
      { code: 'ENOTDIR' },
    );
  }

  let current = durableRoot;
  for (const seg of segments) {
    const parent = current;
    const child = path.join(parent, seg);
    let created = false;
    try {
      ops.mkdirSync(child, { recursive: false, mode });
      created = true;
    } catch (err) {
      if (getErrnoCode(err) !== 'EEXIST') {
        throw err;
      }
    }
    const childStat = ops.statSync(child, { bigint: true });
    if (!childStat.isDirectory()) {
      throw Object.assign(
        new Error(`ENOTDIR: expected directory at ${child}`),
        { code: 'ENOTDIR' },
      );
    }
    if (segments.length === 1 && childStat.ino && childStat.birthtimeNs) {
      const p = ops.statSync(parent, { bigint: true });
      const key = [child, p.dev, p.ino, p.ctimeNs, p.mtimeNs, childStat.dev, childStat.ino, childStat.birthtimeNs].join(':');
      if (created || syncedLedgerDirectory !== key) {
        syncedLedgerDirectory = undefined;
        fsyncDirStrict(parent, ops);
        syncedLedgerDirectory = key;
      }
    } else {
      fsyncDirStrict(parent, ops);
    }
    current = child;
  }
}

export function writeAtomicJsonFileStrict(
  durableRoot: string,
  segments: readonly string[],
  finalPath: string,
  payloadJson: string,
  ops: ResolvedFsOps,
): void {
  const dirPath = path.join(durableRoot, ...segments);
  ensureDirChainFromDurableRootSync(durableRoot, segments, 0o700, ops);
  const tmpName = `.tmp.${process.pid}.${Date.now()}.${crypto.randomBytes(6).toString('hex')}.json`;
  const tmpPath = path.join(dirPath, tmpName);
  const buf = Buffer.from(`${payloadJson}\n`, 'utf8');
  const flags = fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY;
  const fd = ops.openSync(tmpPath, flags, 0o600);
  let closed = false;
  try {
    enforceMode0600Strict(fd, ops);
    writeAllSync(fd, buf, ops);
    ops.fsyncSync(fd);
    ops.closeSync(fd);
    closed = true;
    ops.renameSync(tmpPath, finalPath);
    fsyncDirStrict(dirPath, ops);
  } catch (err) {
    if (!closed) {
      try {
        ops.closeSync(fd);
      } catch {
        // ignore
      }
    }
    try {
      ops.unlinkSync(tmpPath);
    } catch {
      // ignore ENOENT if already renamed or never created
    }
    throw err;
  }
}

export function unlinkSettledFileStrict(
  ledgerDir: string,
  recordPath: string,
  ops: ResolvedFsOps,
): void {
  try {
    ops.unlinkSync(recordPath);
  } catch (err) {
    if (getErrnoCode(err) === 'ENOENT') return;
    throw err;
  }
  fsyncDirStrict(ledgerDir, ops);
}
