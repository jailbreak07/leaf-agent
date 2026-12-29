// Durable directory-of-atomic-files reconciliation ledger + production replayer for billable
// provider spend whose Kernel `boundary.commit` checkpoint AND fallback commits were all rejected.
//
// Design invariants:
//   1. Each unconfirmed spend record is stored as an independent immutable content-addressed atomic
//      JSON file `<ledgerDir>/<sha256(canonicalFinancialPayload)>.json`, written via
//      ensureDirChainFromDurableRootSync(durableRoot, segments, 0700) -> O_CREAT|O_EXCL `.tmp.*` ->
//      fchmod(0600) -> full write -> fsync(fd) -> close -> atomic rename -> strict fsync(dir).
//   2. Concurrent writers across independent OS processes NEVER collide with replay unlink of
//      settled files, NEVER delete/replace a shared directory incarnation via rmdirSync rollback,
//      and conflicting financial amounts for the same `accountingId` hash to distinct immutable
//      filenames so neither overwrites or deletes the other.
//   3. A crashed write leaves only an ignored `.tmp.*` file and can NEVER corrupt or swallow
//      the next valid spend record.
//   4. `ACTOR_NOT_FOUND` and `ACCOUNTING_ID_CONFLICT` NEVER delete financial records: records are
//      atomically quarantined into `<ledgerDir>/quarantine/<hash>.json` (durably syncing the full
//      directory chain from durableRoot + file BEFORE unlinking the active retry file).
//   5. Strict durability: durableRoot must pre-exist as a directory (no arbitrary recursive mkdir),
//      every segment below durableRoot is created non-recursively and its parent fsynced before
//      first use. Genuine directory-fsync or fchmod I/O/permission errors fail closed
//      (`persisted: false`) instead of silently reporting durability.

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { apiSpendIdentity, validApiSpendUsage } from '../../store/src/index.ts';
import type { BoundaryMessageInput, BoundaryRequest, BoundarySpendAccountingItem } from '../../kernel/src/index.ts';
import { ProtocolError, type BoundaryClient, type BoundaryCommitReply } from './boundary-client.ts';
import { errorMessage, getErrnoCode } from './runner-primitives.ts';
import type { SessionCumulativeUsage } from './usage-accounting.ts';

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

const LEDGER_DIRNAME = 'unconfirmed-spend-ledger';
const FALLBACK_PARENT_DIRNAME =
  typeof process.getuid === 'function' ? `leaf-unconfirmed-spend-${process.getuid()}` : 'leaf-unconfirmed-spend';
const QUARANTINE_DIRNAME = 'quarantine';
const inFlightReplayByPath = new Map<string, Promise<ReplayUnconfirmedSpendResult>>();

function normLedgerEpoch(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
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

interface ResolvedFsOps {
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

function resolveFsOps(override?: SpendLedgerFsHooks): ResolvedFsOps {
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

interface ResolvedLedgerLocation {
  readonly durableRoot: string;
  readonly segments: readonly string[];
  readonly ledgerDir: string;
}

function resolveUnconfirmedSpendLedgerLocation(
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

interface UnconfirmedSpendLedgerDbEpochInfo {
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
function resolveUnconfirmedSpendLedgerDbEpochInfo(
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

function fsyncDirStrict(dirPath: string, ops: ResolvedFsOps): void {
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

function writeAtomicJsonFileStrict(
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

function isNonNegSafeInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
}

function isNonNegFiniteNum(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0;
}

const ALLOWED_WATERMARK_USAGE_KEYS = new Set([
  'inputTokens',
  'outputTokens',
  'thinkingTokens',
  'cacheReadTokens',
  'cacheWriteTokens',
  'totalTokens',
  'costCents',
  'costEstimated',
]);

function normalizeSessionCumulativeUsage(raw: unknown): SessionCumulativeUsage | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const keys = Object.keys(obj);
  if (keys.length === 0) return null;
  for (const key of keys) {
    if (!ALLOWED_WATERMARK_USAGE_KEYS.has(key)) return null;
    const val = obj[key];
    if (key === 'costEstimated') {
      if (val !== undefined && typeof val !== 'boolean') return null;
    } else if (val !== undefined && !isNonNegFiniteNum(val)) {
      return null;
    }
  }
  const inputTokens = isNonNegFiniteNum(obj.inputTokens) ? obj.inputTokens : 0;
  const outputTokens = isNonNegFiniteNum(obj.outputTokens) ? obj.outputTokens : 0;
  const thinkingTokens = isNonNegFiniteNum(obj.thinkingTokens) ? obj.thinkingTokens : undefined;
  const cacheReadTokens = isNonNegFiniteNum(obj.cacheReadTokens) ? obj.cacheReadTokens : 0;
  const cacheWriteTokens = isNonNegFiniteNum(obj.cacheWriteTokens) ? obj.cacheWriteTokens : 0;
  const totalTokens = isNonNegFiniteNum(obj.totalTokens)
    ? obj.totalTokens
    : inputTokens + outputTokens + (thinkingTokens ?? 0) + cacheReadTokens + cacheWriteTokens;
  const costCents = isNonNegFiniteNum(obj.costCents) ? obj.costCents : undefined;
  const costEstimated = typeof obj.costEstimated === 'boolean' ? obj.costEstimated : undefined;
  return {
    inputTokens,
    outputTokens,
    ...(thinkingTokens !== undefined ? { thinkingTokens } : {}),
    cacheReadTokens,
    cacheWriteTokens,
    totalTokens,
    ...(costCents !== undefined ? { costCents } : {}),
    ...(costEstimated !== undefined ? { costEstimated } : {}),
  };
}

function collectEntrySessionWatermarks(
  entry: Pick<UnconfirmedSpendLedgerEntry, 'usageOwnerSessionId' | 'sessionCumulativeUsage' | 'sessionWatermarks'>,
): UnconfirmedSpendSessionWatermark[] {
  const bySession = new Map<string, SessionCumulativeUsage>();
  const legacySid = typeof entry.usageOwnerSessionId === 'string' ? entry.usageOwnerSessionId.trim() : '';
  const legacyUsage = legacySid ? normalizeSessionCumulativeUsage(entry.sessionCumulativeUsage) : null;
  if (legacySid && legacyUsage) {
    bySession.set(legacySid, legacyUsage);
  }
  if (Array.isArray(entry.sessionWatermarks)) {
    for (const item of entry.sessionWatermarks) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const sid = typeof item.sessionId === 'string' ? item.sessionId.trim() : '';
      const usage = sid ? normalizeSessionCumulativeUsage(item.usage) : null;
      if (sid && usage) {
        bySession.set(sid, usage);
      }
    }
  }
  return Array.from(bySession.entries())
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([sessionId, usage]) => ({ sessionId, usage }));
}

/**
 * Detects mixed-version LKG rollback errors where an older Kernel rejects `messages`
 * (e.g. `usage_watermark` system messages) on `spendReconciliationOnly: true` commits.
 */
export function isSpendReconciliationWatermarkRejectedError(err: unknown): boolean {
  const code =
    err instanceof ProtocolError
      ? err.code
      : err && typeof err === 'object' && 'code' in err && typeof (err as { code?: unknown }).code === 'string'
        ? (err as { code: string }).code
        : undefined;
  if (
    code === 'ACTOR_NOT_FOUND' ||
    code === 'ACCOUNTING_ID_CONFLICT' ||
    code === 'IDEMPOTENCY_CONFLICT' ||
    code === 'TURN_NOT_OWNED' ||
    code === 'ATTEMPT_ALREADY_SETTLED' ||
    code === 'CLOSED'
  ) {
    return false;
  }
  const msg = errorMessage(err);
  const lower = msg.toLowerCase();
  const isInvalidParams = code === 'INVALID_PARAMS' || lower.includes('invalid_params');
  const mentionsSpendReconcile = lower.includes('spendreconciliationonly');
  const mentionsWatermarkOrMessages =
    lower.includes('execution side effects') ||
    lower.includes('messages') ||
    lower.includes('usage_watermark') ||
    lower.includes('watermark');
  return (
    (isInvalidParams && (mentionsSpendReconcile || mentionsWatermarkOrMessages)) ||
    (mentionsSpendReconcile && mentionsWatermarkOrMessages)
  );
}

/** Builds system `usage_watermark` boundary messages for one or more session watermarks. */
export function buildUsageWatermarkMessages(opts: {
  readonly sessionId: string;
  readonly turnId: string;
  readonly leaseEpoch?: number;
  readonly watermarks: readonly UnconfirmedSpendSessionWatermark[];
}): BoundaryMessageInput[] {
  const scopePrefix = `msg:${opts.sessionId || 'replay'}:t${opts.turnId}:e${opts.leaseEpoch ?? 0}:watermark`;
  return opts.watermarks.map((wm, idx) => ({
    id: idx === 0 ? scopePrefix : `${scopePrefix}:${idx}`,
    role: 'system' as const,
    kind: 'usage_watermark',
    summary: '',
    tokenCount: 0,
    costCents: 0,
    meta: {
      usageOwnerSessionId: wm.sessionId,
      sessionCumulativeUsage: wm.usage,
    },
  }));
}

/**
 * Single SSOT for LKG rollback resilience on `spendReconciliationOnly: true` commits:
 * attempts commit with watermark messages first, and automatically retries once with
 * `messages: []` when an older Kernel rejects watermark-bearing messages.
 */
export async function commitSpendReconciliationWithLkgFallback(opts: {
  readonly client: Pick<BoundaryClient, 'commitBoundary'>;
  readonly payload: BoundaryRequest;
  readonly watermarkMessages?: readonly BoundaryMessageInput[];
  readonly forceEmptyMessages?: boolean;
  readonly onWatermarkStripped?: () => void;
}): Promise<BoundaryCommitReply> {
  const { client, payload, watermarkMessages, forceEmptyMessages = false, onWatermarkStripped } = opts;
  const hasWatermarks = Boolean(!forceEmptyMessages && watermarkMessages && watermarkMessages.length > 0);
  try {
    return await client.commitBoundary({
      ...payload,
      ...(forceEmptyMessages
        ? { messages: [] }
        : hasWatermarks
          ? { messages: [...watermarkMessages!] }
          : {}),
    });
  } catch (err) {
    if (hasWatermarks && isSpendReconciliationWatermarkRejectedError(err)) {
      onWatermarkStripped?.();
      return await client.commitBoundary({
        ...payload,
        messages: [],
      });
    }
    throw err;
  }
}

function isValidLedgerEntry(parsed: unknown): parsed is UnconfirmedSpendLedgerEntry {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
  const obj = parsed as Record<string, unknown>;
  if (obj.version !== 1) return false;
  if (obj.dbEpoch !== undefined && (typeof obj.dbEpoch !== 'string' || !obj.dbEpoch.trim())) return false;
  if (typeof obj.actorId !== 'string' || !obj.actorId.trim()) return false;
  if (typeof obj.turnId !== 'string' || !obj.turnId.trim()) return false;
  if (obj.leaseEpoch !== undefined && (!isNonNegSafeInt(obj.leaseEpoch) || obj.leaseEpoch <= 0)) {
    return false;
  }
  if (!isNonNegSafeInt(obj.totalCostCents)) return false;
  if (!Array.isArray(obj.spendItems) || obj.spendItems.length === 0) return false;
  const seenAccountingIds = new Set<string>();
  let sumCostCents = 0;
  for (const item of obj.spendItems) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
    const rec = item as Record<string, unknown>;
    if (typeof rec.accountingId !== 'string' || !rec.accountingId.trim()) return false;
    const trimmedId = rec.accountingId.trim();
    if (seenAccountingIds.has(trimmedId)) return false;
    seenAccountingIds.add(trimmedId);
    if (!isNonNegSafeInt(rec.costCents)) return false;
    if (rec.apiUsage !== undefined && !validApiSpendUsage(rec.apiUsage, rec.costCents)) return false;
    if (rec.inputTokens !== undefined && !isNonNegSafeInt(rec.inputTokens)) return false;
    if (rec.outputTokens !== undefined && !isNonNegSafeInt(rec.outputTokens)) return false;
    sumCostCents += rec.costCents;
  }
  if (sumCostCents !== obj.totalCostCents) return false;
  if (obj.sessionWatermarks !== undefined) {
    if (!Array.isArray(obj.sessionWatermarks)) return false;
    for (const wm of obj.sessionWatermarks) {
      if (!wm || typeof wm !== 'object' || Array.isArray(wm)) return false;
      const rec = wm as Record<string, unknown>;
      if (typeof rec.sessionId !== 'string' || !rec.sessionId.trim()) return false;
      if (normalizeSessionCumulativeUsage(rec.usage) === null) return false;
    }
  }
  return true;
}

function normalizeAndValidateLedgerRecord(
  record: UnconfirmedSpendLedgerEntry,
): { ok: true; normalized: UnconfirmedSpendLedgerEntry } | { ok: false; error: string } {
  const dbEpoch = typeof record.dbEpoch === 'string' ? record.dbEpoch.trim() : undefined;
  if (record.dbEpoch !== undefined && !dbEpoch) {
    return { ok: false, error: 'Invalid ledger entry: dbEpoch must be a non-empty string' };
  }
  const actorId = typeof record.actorId === 'string' ? record.actorId.trim() : '';
  const turnId = typeof record.turnId === 'string' ? record.turnId.trim() : '';
  const sessionId = typeof record.sessionId === 'string' ? record.sessionId.trim() : '';
  if (!actorId) return { ok: false, error: 'Invalid ledger entry: actorId must be a non-empty string' };
  if (!turnId) return { ok: false, error: 'Invalid ledger entry: turnId must be a non-empty string' };
  if (record.leaseEpoch !== undefined && (!isNonNegSafeInt(record.leaseEpoch) || record.leaseEpoch <= 0)) {
    return { ok: false, error: 'Invalid ledger entry: leaseEpoch must be a positive safe integer' };
  }
  if (!isNonNegSafeInt(record.totalCostCents)) {
    return { ok: false, error: 'Invalid ledger entry: totalCostCents must be a non-negative safe integer' };
  }
  if (!Array.isArray(record.spendItems) || record.spendItems.length === 0) {
    return { ok: false, error: 'Invalid ledger entry: spendItems must be a non-empty array' };
  }
  const seenAccountingIds = new Set<string>();
  const normalizedItems: BoundarySpendAccountingItem[] = [];
  let sumCostCents = 0;
  for (const item of record.spendItems) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return { ok: false, error: 'Invalid ledger entry: spendItem must be an object' };
    }
    const accountingId = typeof item.accountingId === 'string' ? item.accountingId.trim() : '';
    if (!accountingId) {
      return { ok: false, error: 'Invalid ledger entry: spendItem accountingId must be non-empty' };
    }
    if (seenAccountingIds.has(accountingId)) {
      return { ok: false, error: `Invalid ledger entry: duplicate accountingId "${accountingId}"` };
    }
    seenAccountingIds.add(accountingId);
    if (!isNonNegSafeInt(item.costCents)) {
      return { ok: false, error: `Invalid ledger entry: costCents for "${accountingId}" must be a non-negative safe integer` };
    }
    if (item.apiUsage !== undefined && !validApiSpendUsage(item.apiUsage, item.costCents)) {
      return { ok: false, error: `Invalid ledger entry: invalid API usage for "${accountingId}"` };
    }
    if (item.inputTokens !== undefined && !isNonNegSafeInt(item.inputTokens)) {
      return { ok: false, error: `Invalid ledger entry: inputTokens for "${accountingId}" must be a non-negative safe integer` };
    }
    if (item.outputTokens !== undefined && !isNonNegSafeInt(item.outputTokens)) {
      return { ok: false, error: `Invalid ledger entry: outputTokens for "${accountingId}" must be a non-negative safe integer` };
    }
    sumCostCents += item.costCents;
    const kind = item.kind === 'discarded_stale' || item.kind === 'auto_compact' ? item.kind : 'main';
    normalizedItems.push({
      accountingId,
      kind,
      costCents: item.costCents,
      ...(item.apiUsage ? { apiUsage: item.apiUsage } : {}),
      ...(item.inputTokens !== undefined ? { inputTokens: item.inputTokens } : {}),
      ...(item.outputTokens !== undefined ? { outputTokens: item.outputTokens } : {}),
    });
  }
  if (sumCostCents !== record.totalCostCents) {
    return {
      ok: false,
      error: `Invalid ledger entry: totalCostCents (${record.totalCostCents}) !== sum(spendItems.costCents) (${sumCostCents})`,
    };
  }
  const reservationId = typeof record.reservationId === 'string' && record.reservationId.trim()
    ? record.reservationId.trim()
    : undefined;
  const usageOwnerSessionId = typeof record.usageOwnerSessionId === 'string' && record.usageOwnerSessionId.trim()
    ? record.usageOwnerSessionId.trim()
    : undefined;
  const normalizedSingleUsage =
    usageOwnerSessionId && record.sessionCumulativeUsage !== undefined
      ? normalizeSessionCumulativeUsage(record.sessionCumulativeUsage)
      : null;
  if (usageOwnerSessionId && record.sessionCumulativeUsage !== undefined && normalizedSingleUsage === null) {
    return {
      ok: false,
      error: `Invalid ledger entry: sessionCumulativeUsage for "${usageOwnerSessionId}" is invalid`,
    };
  }
  let normalizedWatermarks: UnconfirmedSpendSessionWatermark[] | undefined;
  if (record.sessionWatermarks !== undefined) {
    if (!Array.isArray(record.sessionWatermarks)) {
      return { ok: false, error: 'Invalid ledger entry: sessionWatermarks must be an array' };
    }
    const bySession = new Map<string, SessionCumulativeUsage>();
    if (usageOwnerSessionId && normalizedSingleUsage) {
      bySession.set(usageOwnerSessionId, normalizedSingleUsage);
    }
    for (const wm of record.sessionWatermarks) {
      if (!wm || typeof wm !== 'object' || Array.isArray(wm)) {
        return { ok: false, error: 'Invalid ledger entry: sessionWatermark entry must be an object' };
      }
      const sid = typeof wm.sessionId === 'string' ? wm.sessionId.trim() : '';
      if (!sid) {
        return { ok: false, error: 'Invalid ledger entry: sessionWatermark sessionId must be non-empty' };
      }
      const usage = normalizeSessionCumulativeUsage(wm.usage);
      if (usage === null) {
        return { ok: false, error: `Invalid ledger entry: sessionWatermark usage for "${sid}" is invalid` };
      }
      bySession.set(sid, usage);
    }
    if (bySession.size > 0) {
      normalizedWatermarks = Array.from(bySession.entries())
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([sid, usage]) => ({ sessionId: sid, usage }));
    }
  }
  return {
    ok: true,
    normalized: {
      version: 1,
      recordedAt: record.recordedAt,
      source: record.source,
      ...(dbEpoch ? { dbEpoch } : {}),
      actorId,
      sessionId,
      turnId,
      ...(record.leaseEpoch !== undefined ? { leaseEpoch: record.leaseEpoch } : {}),
      ...(reservationId ? { reservationId } : {}),
      totalCostCents: record.totalCostCents,
      spendItems: normalizedItems,
      ...(usageOwnerSessionId && normalizedSingleUsage
        ? { usageOwnerSessionId, sessionCumulativeUsage: normalizedSingleUsage }
        : {}),
      ...(normalizedWatermarks && normalizedWatermarks.length > 0
        ? { sessionWatermarks: normalizedWatermarks }
        : {}),
      error: record.error,
    },
  };
}

function isValidQuarantinedPayload(parsed: unknown): parsed is {
  version: 1;
  quarantinedAt: number;
  quarantineReason: string;
  entry: UnconfirmedSpendLedgerEntry;
} {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
  const obj = parsed as Record<string, unknown>;
  if (obj.version !== 1) return false;
  if (typeof obj.quarantinedAt !== 'number' || !Number.isFinite(obj.quarantinedAt)) return false;
  if (typeof obj.quarantineReason !== 'string' || !obj.quarantineReason.trim()) return false;
  return isValidLedgerEntry(obj.entry);
}

function canonicalizeSpendItemForHash(
  item: BoundarySpendAccountingItem,
) {
  const accountingId = item.accountingId.trim();
  const kind = item.kind === 'discarded_stale' || item.kind === 'auto_compact' ? item.kind : 'main';
  const costCents = isNonNegSafeInt(item.costCents) ? item.costCents : 0;
  const inputTokens = isNonNegSafeInt(item.inputTokens) ? item.inputTokens : null;
  const outputTokens = isNonNegSafeInt(item.outputTokens) ? item.outputTokens : null;
  return [accountingId, kind, costCents, inputTokens, outputTokens, ...apiSpendIdentity(item?.apiUsage)];
}

function buildEntryIdentityKey(
  entry: Pick<
    UnconfirmedSpendLedgerEntry,
    'actorId' | 'turnId' | 'leaseEpoch' | 'reservationId' | 'totalCostCents' | 'spendItems' | 'dbEpoch'
  >,
): string {
  const canonicalItems = entry.spendItems
    .map(canonicalizeSpendItemForHash)
    .sort((a, b) => {
      const sa = JSON.stringify(a);
      const sb = JSON.stringify(b);
      return sa < sb ? -1 : sa > sb ? 1 : 0;
    });
  const totalCostCents = isNonNegSafeInt(entry.totalCostCents) ? entry.totalCostCents : 0;
  return JSON.stringify([
    entry.actorId.trim(),
    entry.turnId.trim(),
    entry.leaseEpoch ?? null,
    entry.reservationId?.trim() || null,
    entry.dbEpoch?.trim() || null,
    totalCostCents,
    canonicalItems,
  ]);
}

function computeEntryHash(identityKey: string): string {
  return crypto.createHash('sha256').update(identityKey).digest('hex');
}

function buildReplayIdempotencyKey(entry: UnconfirmedSpendLedgerEntry): string {
  const hash = computeEntryHash(buildEntryIdentityKey(entry));
  const safeActor = entry.actorId.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 48);
  const epochSuffix = entry.dbEpoch?.trim() ? `:epoch:${entry.dbEpoch.trim()}` : '';
  return `spend-reconcile:${safeActor}:${hash}${epochSuffix}`;
}

export function recordUnconfirmedSpendLedger(
  target: string | UnconfirmedSpendLedgerTarget,
  entry: Omit<UnconfirmedSpendLedgerEntry, 'version' | 'recordedAt'>,
  opts?: { fsHooks?: SpendLedgerFsHooks },
): RecordUnconfirmedSpendResult {
  const location = resolveUnconfirmedSpendLedgerLocation(target);
  const dbEpoch = typeof entry.dbEpoch === 'string' && entry.dbEpoch.trim()
    ? entry.dbEpoch.trim()
    : resolveUnconfirmedSpendLedgerDbEpoch(target);
  const rawRecord: UnconfirmedSpendLedgerEntry = {
    version: 1,
    recordedAt: Date.now(),
    ...entry,
    ...(dbEpoch ? { dbEpoch } : {}),
  };
  const validated = normalizeAndValidateLedgerRecord(rawRecord);
  if (!validated.ok) {
    return {
      persisted: false,
      filePath: location.ledgerDir,
      error: validated.error,
    };
  }
  const record = validated.normalized;
  const hash = computeEntryHash(buildEntryIdentityKey(record));
  const finalPath = path.join(location.ledgerDir, `${hash}.json`);
  const ops = resolveFsOps(opts?.fsHooks);
  try {
    writeAtomicJsonFileStrict(
      location.durableRoot,
      location.segments,
      finalPath,
      JSON.stringify(record),
      ops,
    );
    return { persisted: true, filePath: finalPath };
  } catch (err) {
    return {
      persisted: false,
      filePath: finalPath,
      error: errorMessage(err),
    };
  }
}

interface ScannedRecordFile {
  readonly filePath: string;
  readonly fileName: string;
  readonly entry: UnconfirmedSpendLedgerEntry;
}

function scanLedgerJsonDir<T>(opts: {
  readonly dirPath: string;
  readonly fileNamePrefix?: string;
  readonly trackOrphanedTmp?: boolean;
  readonly invalidSchemaReason: string;
  readonly parseValid: (parsed: unknown, fullPath: string, fileName: string) => T | null;
  readonly ops?: ResolvedFsOps;
}): {
  items: T[];
  corruptFiles: CorruptSpendLedgerFile[];
  orphanedTempFiles: string[];
  readError?: string;
} {
  const ops = opts.ops ?? resolveFsOps();
  const items: T[] = [];
  const corruptFiles: CorruptSpendLedgerFile[] = [];
  const orphanedTempFiles: string[] = [];

  let dirents: fs.Dirent[];
  try {
    dirents = ops.readdirSync(opts.dirPath, { withFileTypes: true });
  } catch (err) {
    if (getErrnoCode(err) === 'ENOENT') {
      return { items, corruptFiles, orphanedTempFiles };
    }
    const msg = errorMessage(err);
    return { items, corruptFiles, orphanedTempFiles, readError: msg };
  }
  dirents.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

  for (const dirent of dirents) {
    if (!dirent.isFile()) continue;
    const fullPath = path.join(opts.dirPath, dirent.name);
    if (dirent.name.startsWith('.tmp.')) {
      if (opts.trackOrphanedTmp) orphanedTempFiles.push(fullPath);
      continue;
    }
    if (!dirent.name.endsWith('.json')) continue;
    const displayName = opts.fileNamePrefix ? `${opts.fileNamePrefix}/${dirent.name}` : dirent.name;
    let raw: string;
    try {
      raw = fs.readFileSync(fullPath, 'utf8');
    } catch (err) {
      if (getErrnoCode(err) === 'ENOENT') continue;
      corruptFiles.push({
        filePath: fullPath,
        fileName: displayName,
        raw: '',
        reason: err instanceof Error ? err.message : 'read_failed',
      });
      continue;
    }
    try {
      const parsed: unknown = JSON.parse(raw.trim());
      const valid = opts.parseValid(parsed, fullPath, dirent.name);
      if (valid !== null) {
        items.push(valid);
      } else {
        corruptFiles.push({
          filePath: fullPath,
          fileName: displayName,
          raw: raw.trim(),
          reason: opts.invalidSchemaReason,
        });
      }
    } catch (err) {
      corruptFiles.push({
        filePath: fullPath,
        fileName: displayName,
        raw: raw.trim(),
        reason: err instanceof Error ? err.message : 'invalid_json',
      });
    }
  }
  return { items, corruptFiles, orphanedTempFiles };
}

function scanActiveLedgerDir(
  ledgerDir: string,
  ops: ResolvedFsOps = resolveFsOps(),
): {
  records: ScannedRecordFile[];
  corruptFiles: CorruptSpendLedgerFile[];
  orphanedTempFiles: string[];
  readError?: string;
} {
  const res = scanLedgerJsonDir<ScannedRecordFile>({
    dirPath: ledgerDir,
    trackOrphanedTmp: true,
    invalidSchemaReason: 'invalid_ledger_entry_schema',
    parseValid: (parsed, filePath, fileName) =>
      isValidLedgerEntry(parsed) ? { filePath, fileName, entry: parsed } : null,
    ops,
  });
  return {
    records: res.items,
    corruptFiles: res.corruptFiles,
    orphanedTempFiles: res.orphanedTempFiles,
    ...(res.readError ? { readError: res.readError } : {}),
  };
}

function scanQuarantineDir(
  ledgerDir: string,
  ops: ResolvedFsOps = resolveFsOps(),
): {
  quarantinedEntries: QuarantinedSpendLedgerEntry[];
  corruptFiles: CorruptSpendLedgerFile[];
  readError?: string;
} {
  const res = scanLedgerJsonDir<QuarantinedSpendLedgerEntry>({
    dirPath: path.join(ledgerDir, QUARANTINE_DIRNAME),
    fileNamePrefix: QUARANTINE_DIRNAME,
    invalidSchemaReason: 'invalid_quarantined_entry_schema',
    parseValid: (parsed, filePath) =>
      isValidQuarantinedPayload(parsed)
        ? {
            version: 1,
            quarantinedAt: parsed.quarantinedAt,
            quarantineReason: parsed.quarantineReason,
            filePath,
            entry: parsed.entry,
          }
        : null,
    ops,
  });
  return {
    quarantinedEntries: res.items,
    corruptFiles: res.corruptFiles,
    ...(res.readError ? { readError: res.readError } : {}),
  };
}

export function inspectUnconfirmedSpendLedger(
  target: string | UnconfirmedSpendLedgerTarget,
  opts?: { fsHooks?: SpendLedgerFsHooks },
): InspectedUnconfirmedSpendLedger {
  const ledgerDir = resolveUnconfirmedSpendLedgerPath(target);
  const ops = resolveFsOps(opts?.fsHooks);
  const active = scanActiveLedgerDir(ledgerDir, ops);
  const quarantined = scanQuarantineDir(ledgerDir, ops);
  const readErrors: string[] = [];
  if (active.readError) readErrors.push(`active:${ledgerDir}:${active.readError}`);
  if (quarantined.readError) {
    readErrors.push(`quarantine:${path.join(ledgerDir, QUARANTINE_DIRNAME)}:${quarantined.readError}`);
  }
  return {
    filePath: ledgerDir,
    ledgerDir,
    entries: active.records.map((r) => r.entry),
    quarantinedEntries: quarantined.quarantinedEntries,
    corruptFiles: [...active.corruptFiles, ...quarantined.corruptFiles],
    orphanedTempFiles: active.orphanedTempFiles,
    ...(readErrors.length > 0 ? { readErrors } : {}),
  };
}

export function readUnconfirmedSpendLedger(
  target: string | UnconfirmedSpendLedgerTarget,
): UnconfirmedSpendLedgerEntry[] {
  return inspectUnconfirmedSpendLedger(target).entries;
}

export function hasPendingUnconfirmedSpendLedger(
  target: string | UnconfirmedSpendLedgerTarget,
  opts?: { fsHooks?: SpendLedgerFsHooks },
): boolean {
  const ledgerDir = resolveUnconfirmedSpendLedgerPath(target);
  const ops = resolveFsOps(opts?.fsHooks);
  let dirents: fs.Dirent[];
  try {
    dirents = ops.readdirSync(ledgerDir, { withFileTypes: true });
  } catch (err) {
    if (getErrnoCode(err) === 'ENOENT') return false;
    const msg = errorMessage(err);
    process.stderr.write(`[runner.unconfirmed-spend-ledger] readdirSync failed for ${ledgerDir}: ${msg}\n`);
    return true;
  }
  for (const dirent of dirents) {
    if (!dirent.isFile()) continue;
    if (dirent.name.startsWith('.tmp.')) continue;
    if (dirent.name.endsWith('.json')) return true;
  }
  return false;
}

function unlinkSettledFileStrict(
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

function quarantineRecordAtomically(
  location: ResolvedLedgerLocation,
  record: ScannedRecordFile,
  reason: string,
  ops: ResolvedFsOps,
): string {
  const quarantineSegments = [...location.segments, QUARANTINE_DIRNAME];
  const quarantineDir = path.join(location.ledgerDir, QUARANTINE_DIRNAME);
  const quarantinePath = path.join(quarantineDir, record.fileName);
  const payload = {
    version: 1 as const,
    quarantinedAt: Date.now(),
    quarantineReason: reason,
    entry: record.entry,
  };
  // Durably sync quarantined record FIRST (walking every segment from durableRoot and
  // unconditionally fsyncing each parent before quarantineDir/file); only unlink active record
  // after quarantine is fsynced!
  writeAtomicJsonFileStrict(
    location.durableRoot,
    quarantineSegments,
    quarantinePath,
    JSON.stringify(payload),
    ops,
  );
  unlinkSettledFileStrict(location.ledgerDir, record.filePath, ops);
  return quarantinePath;
}

/**
 * Replays pending durable unconfirmed-spend ledger files against Kernel using
 * `spendReconciliationOnly: true` (idempotent `provider_spend_accounting` deduplication +
 * `reservationId` settlement).
 * - Confirmed records are individually unlinked + dir-fsynced (never touching concurrent files).
 * - `ACTOR_NOT_FOUND` records are atomically quarantined to `<ledgerDir>/quarantine/` (NEVER deleted).
 */
export function replayUnconfirmedSpendLedger(
  client: Pick<BoundaryClient, 'commitBoundary' | 'isConnected'>,
  target: string | UnconfirmedSpendLedgerTarget,
  opts?: { emit?: (event: Record<string, unknown>) => void; fsHooks?: SpendLedgerFsHooks },
): Promise<ReplayUnconfirmedSpendResult> {
  const location = resolveUnconfirmedSpendLedgerLocation(target);
  const { ledgerDir } = location;
  const existing = inFlightReplayByPath.get(ledgerDir);
  if (existing) return existing;

  const ops = resolveFsOps(opts?.fsHooks);

  const safeEmit = (ev: Record<string, unknown>): void => {
    try {
      opts?.emit?.(ev);
    } catch {
      // Isolate observer emit failures from financial reconciliation state.
    }
  };

  const task = (async (): Promise<ReplayUnconfirmedSpendResult> => {
    const active = scanActiveLedgerDir(ledgerDir, ops);
    if (active.readError) {
      safeEmit({
        event: 'runner.unconfirmed_spend_ledger_read_error',
        ledgerDir,
        error: active.readError,
      });
      return {
        filePath: ledgerDir,
        ledgerDir,
        totalRead: 0,
        settled: 0,
        quarantined: 0,
        remaining: 0,
        corruptPreserved: 0,
        errors: [`readdir:${ledgerDir}:${active.readError}`],
      };
    }
    if (active.corruptFiles.length > 0) {
      safeEmit({
        event: 'runner.unconfirmed_spend_ledger_corrupt_files',
        ledgerDir,
        count: active.corruptFiles.length,
        files: active.corruptFiles.map((c) => ({ fileName: c.fileName, reason: c.reason })),
      });
    }
    if (active.records.length === 0) {
      return {
        filePath: ledgerDir,
        ledgerDir,
        totalRead: 0,
        settled: 0,
        quarantined: 0,
        remaining: 0,
        corruptPreserved: active.corruptFiles.length,
        errors: [],
      };
    }
    if (!client.isConnected()) {
      return {
        filePath: ledgerDir,
        ledgerDir,
        totalRead: active.records.length,
        settled: 0,
        quarantined: 0,
        remaining: active.records.length,
        corruptPreserved: active.corruptFiles.length,
        errors: ['client_not_connected'],
      };
    }

    let settled = 0;
    let quarantined = 0;
    const errors: string[] = [];

    for (const record of active.records) {
      if (!client.isConnected()) {
        errors.push('client_disconnected_mid_replay');
        break;
      }
      const { entry } = record;
      // A reset/restore rotates kernel_meta.db_epoch while retaining the shared
      // sidecar directory.  Never send a record from the discarded generation to
      // the new database.  Re-read immediately before each RPC so a reset queued
      // between two records cannot make the next record cross generations.
      const currentEpochInfo = resolveUnconfirmedSpendLedgerDbEpochInfo(target);
      const currentDbEpoch = currentEpochInfo.epoch;
      const legacyEpochReset =
        !entry.dbEpoch &&
        currentEpochInfo.updatedAt !== undefined &&
        typeof entry.recordedAt === 'number' &&
        Number.isFinite(entry.recordedAt) &&
        entry.recordedAt < currentEpochInfo.updatedAt;
      if ((currentDbEpoch && entry.dbEpoch && entry.dbEpoch !== currentDbEpoch) || legacyEpochReset) {
        try {
          unlinkSettledFileStrict(ledgerDir, record.filePath, ops);
          safeEmit({
            event: 'runner.unconfirmed_spend_stale_epoch_dropped',
            actorId: entry.actorId,
            turnId: entry.turnId,
            totalCostCents: entry.totalCostCents,
            recordDbEpoch: entry.dbEpoch ?? null,
            currentDbEpoch: currentDbEpoch ?? null,
            ...(legacyEpochReset ? { legacyEpochReset: true } : {}),
          });
        } catch (fsErr) {
          errors.push(`stale_epoch_unlink:${record.fileName}:${errorMessage(fsErr)}`);
        }
        continue;
      }
      const hasValidExecId =
        typeof entry.turnId === 'string' &&
        entry.turnId.trim().length > 0 &&
        typeof entry.leaseEpoch === 'number' &&
        Number.isInteger(entry.leaseEpoch) &&
        entry.leaseEpoch > 0;
      // Revisit older API reconciliations that may have an integer debit but
      // no dated usage. The kernel still deduplicates the original call IDs.
      const legacyApi = entry.source === 'api' && entry.spendItems.some(item => !item.apiUsage);
      const idempotencyKey = buildReplayIdempotencyKey(entry) + (legacyApi ? ':api-history' : '');
      const entryWatermarks = collectEntrySessionWatermarks(entry);
      const watermarkMessages =
        entryWatermarks.length > 0
          ? buildUsageWatermarkMessages({
              sessionId: entry.sessionId || 'replay',
              turnId: entry.turnId,
              leaseEpoch: entry.leaseEpoch,
              watermarks: entryWatermarks,
            })
          : undefined;
      const baseSpendCommitPayload: BoundaryRequest = {
        actorId: entry.actorId,
        ...(hasValidExecId ? { turnId: entry.turnId, leaseEpoch: entry.leaseEpoch } : {}),
        idempotencyKey,
        spendReconciliationOnly: true,
        ...(entry.reservationId ? { reservationId: entry.reservationId } : {}),
        ...(entry.source === 'api' ? { apiRecordedAt: entry.recordedAt ?? 0 } : {}),
        actualCostCents: entry.totalCostCents,
        spendItems: [...entry.spendItems],
      };

      let rpcError: unknown = null;
      let rpcSucceeded = false;
      try {
        await commitSpendReconciliationWithLkgFallback({
          client,
          payload: baseSpendCommitPayload,
          watermarkMessages,
        });
        rpcSucceeded = true;
      } catch (err) {
        rpcError = err;
      }

      if (rpcSucceeded) {
        let unlinked = false;
        try {
          unlinkSettledFileStrict(ledgerDir, record.filePath, ops);
          unlinked = true;
        } catch (fsErr) {
          const msg = errorMessage(fsErr);
          errors.push(`unlink_sync:${record.fileName}:${msg}`);
        }
        if (unlinked) {
          settled += 1;
          safeEmit({
            event: 'runner.unconfirmed_spend_replayed',
            actorId: entry.actorId,
            turnId: entry.turnId,
            reservationId: entry.reservationId ?? null,
            totalCostCents: entry.totalCostCents,
            accountingIds: entry.spendItems.map((s) => s.accountingId),
          });
        }
        continue;
      }

      // The epoch can rotate after the runner's pre-RPC probe. Kernel checks
      // the same marker inside its serialized commit transaction, so treat a
      // raced mismatch like the pre-RPC stale record and retire the sidecar
      // without sending the old charge into the new workspace.
      if (rpcError instanceof ProtocolError && rpcError.code === 'DB_EPOCH_MISMATCH') {
        // The Kernel's serialized transaction is authoritative. In particular,
        // `target` may be a ledger directory and therefore cannot be probed back
        // to a SQLite path. Re-probing that target used to return `undefined`,
        // leaving the file in place and causing every replay to repeat forever.
        const verdict =
          rpcError.data && typeof rpcError.data === 'object' && !Array.isArray(rpcError.data)
            ? rpcError.data as { expectedDbEpoch?: unknown; currentDbEpoch?: unknown }
            : undefined;
        const expectedDbEpoch = normLedgerEpoch(verdict?.expectedDbEpoch);
        const verdictCurrentDbEpoch = normLedgerEpoch(verdict?.currentDbEpoch);
        try {
          unlinkSettledFileStrict(ledgerDir, record.filePath, ops);
          safeEmit({
            event: 'runner.unconfirmed_spend_stale_epoch_dropped',
            actorId: entry.actorId,
            turnId: entry.turnId,
            totalCostCents: entry.totalCostCents,
            recordDbEpoch: entry.dbEpoch ?? expectedDbEpoch ?? null,
            currentDbEpoch: verdictCurrentDbEpoch ?? currentDbEpoch ?? null,
            source: 'kernel_verdict',
          });
        } catch (fsErr) {
          errors.push(`stale_epoch_unlink:${record.fileName}:${errorMessage(fsErr)}`);
        }
        continue;
      }

      if (
        rpcError instanceof ProtocolError &&
        (rpcError.code === 'ACTOR_NOT_FOUND' || rpcError.code === 'ACCOUNTING_ID_CONFLICT')
      ) {
        // NEVER delete an unreconcilable or conflicting
        // financial record; atomically quarantine it with full spend metadata + reason for
        // administrative reconciliation (durably syncing quarantine dir ancestry before unlink).
        const quarantineReason = rpcError.code;
        let quarantinePath: string | null = null;
        try {
          quarantinePath = quarantineRecordAtomically(location, record, quarantineReason, ops);
          quarantined += 1;
        } catch (qErr) {
          const msg = errorMessage(qErr);
          errors.push(`quarantine:${entry.actorId}:${entry.turnId}:${msg}`);
        }
        if (quarantinePath !== null) {
          safeEmit({
            event: 'runner.unconfirmed_spend_quarantined',
            actorId: entry.actorId,
            turnId: entry.turnId,
            reservationId: entry.reservationId ?? null,
            totalCostCents: entry.totalCostCents,
            reason: quarantineReason,
            quarantinePath,
          });
        }
        continue;
      }
      const msg = errorMessage(rpcError);
      errors.push(`${entry.actorId}:${entry.turnId}:${msg}`);
      if (rpcError instanceof ProtocolError && rpcError.code === 'CLOSED') {
        break;
      }
    }

    const after = scanActiveLedgerDir(ledgerDir, ops);
    if (after.readError) {
      errors.push(`readdir:${ledgerDir}:${after.readError}`);
    }
    const remaining = after.readError
      ? Math.max(0, active.records.length - settled - quarantined)
      : after.records.length;
    const corruptPreserved = after.readError ? active.corruptFiles.length : after.corruptFiles.length;
    return {
      filePath: ledgerDir,
      ledgerDir,
      totalRead: active.records.length,
      settled,
      quarantined,
      remaining,
      corruptPreserved,
      errors,
    };
  })();

  inFlightReplayByPath.set(ledgerDir, task);
  return task.finally(() => {
    if (inFlightReplayByPath.get(ledgerDir) === task) {
      inFlightReplayByPath.delete(ledgerDir);
    }
  });
}
