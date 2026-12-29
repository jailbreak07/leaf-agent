// Bidirectional refresh-token writeback & locked slot credential synchronization.
// Prevents concurrent OAuth workers sharing a slot from overwriting refreshed tokens with stale
// seed copies or triggering refresh-token-reuse family revocation.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { renameWithRetrySync } from '../../../platform/src/index.ts';
import { errorMessage, extractFsErrnoCode } from './credential-errors.ts';
import {
  assertNoSymlinkEscape,
  resolveCredentialSyncPaths,
  resolveSlotCredentialLockBase,
  syncSlotCredentialsToActorHome,
  validateRelativeCredentialPath,
  withSlotCredentialLock,
  type SyncSlotCredentialsOptions,
} from './credential-lock.ts';

export interface CredentialFileSnapshot {
  readonly hash: string;
  readonly mtimeMs: number;
  readonly size: number;
}

export interface CredentialPayloadValidationOk {
  readonly ok: true;
  readonly parsedTimestampMs: number | null;
}

export interface CredentialPayloadValidationFail {
  readonly ok: false;
  readonly reason: string;
}

export type CredentialPayloadValidationResult =
  | CredentialPayloadValidationOk
  | CredentialPayloadValidationFail;

export interface WritebackSlotCredentialsOptions extends SyncSlotCredentialsOptions {
  /** Pre-turn snapshots of actor credential files; unchanged files are never written back. */
  readonly baselineActorSnapshots?: ReadonlyMap<string, CredentialFileSnapshot>;
  /** Pre-turn snapshots of seed credential files; detects concurrent seed updates by other workers/operators. */
  readonly baselineSeedSnapshots?: ReadonlyMap<string, CredentialFileSnapshot>;
  /** A previous turn has no trustworthy baseline. Only recover a strictly newer logical timestamp. */
  readonly requireNewerTimestamp?: boolean;
  /** Allow creating a missing seed file when absent (default false to avoid resurrecting revoked seeds). */
  readonly allowCreateMissingSeed?: boolean;
}

export interface WritebackSlotCredentialsSkipped {
  readonly relPath: string;
  readonly reason: string;
}

export interface WritebackSlotCredentialsError {
  readonly relPath: string;
  readonly errnoCode: string;
  readonly message: string;
}

export interface WritebackSlotCredentialsResult {
  readonly writtenFiles: string[];
  readonly skippedFiles: WritebackSlotCredentialsSkipped[];
  readonly errors: WritebackSlotCredentialsError[];
}

/**
 * Converts an unexpected writeback exception into the same structured shape returned for an
 * individual file failure.  Lock acquisition and filesystem wrappers can still throw before the
 * per-file best-effort loop runs, and callers must preserve the actor HOME in that case too.
 */
export function credentialWritebackResultFromError(err: unknown): WritebackSlotCredentialsResult {
  return {
    writtenFiles: [],
    skippedFiles: [],
    errors: [{
      relPath: '.',
      errnoCode: extractFsErrnoCode(err),
      message: errorMessage(err),
    }],
  };
}

/**
 * A writeback failure that callers can safely carry across HOME cleanup and RPC boundaries.
 *
 * `writebackSlotCredentialsFromActorHome` is deliberately best effort and therefore returns
 * errors instead of throwing for individual files.  The old callers treated that result as a
 * successful no-op, which made an ephemeral HOME containing a newly refreshed token disappear.
 * Keep this classification next to the result type so every caller agrees that an optional file
 * disappearing with ENOENT is benign while a failed write/rename is actionable.
 */
export interface CredentialWritebackFailure {
  readonly code: 'CREDENTIAL_WRITEBACK_FAILED';
  readonly attempts: number;
  readonly errors: readonly WritebackSlotCredentialsError[];
  readonly message: string;
  readonly preservedHomeDir?: string;
  readonly quarantinedHomeDir?: string;
}

/** ENOENT means an optional credential file disappeared before it could be inspected. */
export function getFatalWritebackErrors(
  result: WritebackSlotCredentialsResult | null | undefined,
): readonly WritebackSlotCredentialsError[] {
  if (!result?.errors.length) return [];
  return result.errors.filter((error) => error.errnoCode !== 'ENOENT');
}

export function hasFatalWritebackErrors(
  result: WritebackSlotCredentialsResult | null | undefined,
): boolean {
  return getFatalWritebackErrors(result).length > 0;
}

function formatWritebackFailureErrors(errors: readonly WritebackSlotCredentialsError[]): string {
  return errors
    .map((error) => `${error.relPath} (${error.errnoCode}): ${error.message}`)
    .join('; ');
}

export function createCredentialWritebackFailure(
  result: WritebackSlotCredentialsResult,
  attempts: number,
  opts: { preservedHomeDir?: string; quarantinedHomeDir?: string } = {},
): CredentialWritebackFailure {
  const errors = getFatalWritebackErrors(result);
  const safeAttempts = Number.isInteger(attempts) && attempts > 0 ? attempts : 1;
  return {
    code: 'CREDENTIAL_WRITEBACK_FAILED',
    attempts: safeAttempts,
    errors,
    message: `Credential writeback failed after ${safeAttempts} attempt${safeAttempts === 1 ? '' : 's'}: ${formatWritebackFailureErrors(errors)}`,
    ...(opts.preservedHomeDir ? { preservedHomeDir: opts.preservedHomeDir } : {}),
    ...(opts.quarantinedHomeDir ? { quarantinedHomeDir: opts.quarantinedHomeDir } : {}),
  };
}

/** Error thrown by HOME cleanup after an unsaved credential refresh was preserved/quarantined. */
export class CredentialWritebackError extends Error {
  readonly code = 'CREDENTIAL_WRITEBACK_FAILED';
  readonly failure: CredentialWritebackFailure;
  readonly result: WritebackSlotCredentialsResult;

  constructor(
    result: WritebackSlotCredentialsResult,
    attempts: number,
    opts: { preservedHomeDir?: string; quarantinedHomeDir?: string } = {},
  ) {
    const failure = createCredentialWritebackFailure(result, attempts, opts);
    super(failure.message);
    this.name = 'CredentialWritebackError';
    this.failure = failure;
    this.result = result;
  }
}

export interface WritebackSlotCredentialsLockedOptions extends WritebackSlotCredentialsOptions {
  readonly dbPath?: string;
  readonly slotId: string;
  readonly actorHomeDir: string;
  readonly seedHomeDir: string;
  readonly timeoutMs?: number;
}

const LOGICAL_REFRESH_TIMESTAMP_KEYS = [
  'last_refresh',
  'lastRefresh',
  'refreshed_at',
  'refreshedAt',
  'updated_at',
  'updatedAt',
  'issued_at',
  'issuedAt',
  'obtained_at',
  'obtainedAt',
] as const;

const LOGICAL_EXPIRY_TIMESTAMP_KEYS = [
  'expiresAt',
  'expires_at',
  'expiry_date',
  'expiryDate',
  'expires',
  'expiry',
] as const;

const MIN_ABSOLUTE_EPOCH_SECONDS = 1_000_000_000; // 2001-09-09 UTC — excludes relative durations like expires_in=3600
const MAX_CREDENTIAL_TIMESTAMP_DEPTH = 4;

function parseLogicalTimestampValue(val: unknown, opts: { requireEpoch?: boolean } = {}): number | null {
  const minNumeric = opts.requireEpoch ? MIN_ABSOLUTE_EPOCH_SECONDS : 1;
  if (typeof val === 'number' && Number.isFinite(val) && val >= minNumeric) {
    // Normalize seconds vs milliseconds epoch values.
    return val < 10_000_000_000 ? Math.floor(val * 1000) : Math.floor(val);
  }
  if (typeof val === 'string') {
    const trimmed = val.trim();
    if (!trimmed) return null;
    if (/^\d+$/.test(trimmed)) {
      const n = Number(trimmed);
      if (Number.isFinite(n) && n >= minNumeric) {
        return n < 10_000_000_000 ? Math.floor(n * 1000) : Math.floor(n);
      }
      return null;
    }
    const parsed = Date.parse(trimmed);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return null;
}

function extractLogicalCredentialTimestampMs(obj: Record<string, unknown>): number | null {
  let bestRefresh: number | null = null;
  let bestExpiry: number | null = null;
  const walk = (rec: Record<string, unknown>, depth: number): void => {
    for (const key of LOGICAL_REFRESH_TIMESTAMP_KEYS) {
      const ts = parseLogicalTimestampValue(rec[key]);
      if (ts !== null && (bestRefresh === null || ts > bestRefresh)) {
        bestRefresh = ts;
      }
    }
    for (const key of LOGICAL_EXPIRY_TIMESTAMP_KEYS) {
      const ts = parseLogicalTimestampValue(rec[key], { requireEpoch: true });
      if (ts !== null && (bestExpiry === null || ts > bestExpiry)) {
        bestExpiry = ts;
      }
    }
    if (depth >= MAX_CREDENTIAL_TIMESTAMP_DEPTH) return;
    for (const val of Object.values(rec)) {
      if (val && typeof val === 'object' && !Array.isArray(val)) {
        walk(val as Record<string, unknown>, depth + 1);
      }
    }
  };
  walk(obj, 0);
  return bestRefresh ?? bestExpiry;
}

/**
 * Validates that a candidate credential payload is non-empty and structurally sound before
 * writing it back to `seedHomeDir`. JSON files must parse to a non-empty plain object.
 */
export function validateCredentialPayload(
  relPath: string,
  buf: Buffer,
): CredentialPayloadValidationResult {
  if (buf.length === 0) {
    return { ok: false, reason: 'empty_file' };
  }
  const text = buf.toString('utf8');
  if (text.trim().length === 0) {
    return { ok: false, reason: 'whitespace_only' };
  }
  if (relPath.toLowerCase().endsWith('.json')) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return { ok: false, reason: 'invalid_json' };
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, reason: 'json_not_object' };
    }
    const obj = parsed as Record<string, unknown>;
    if (Object.keys(obj).length === 0) {
      return { ok: false, reason: 'empty_json_object' };
    }
    return { ok: true, parsedTimestampMs: extractLogicalCredentialTimestampMs(obj) };
  }
  return { ok: true, parsedTimestampMs: null };
}

function readRegularFileSnapshot(filePath: string): { buf: Buffer; stat: fs.Stats; hash: string } | null {
  try {
    const lst = fs.lstatSync(filePath);
    if (lst.isSymbolicLink() || !lst.isFile()) return null;
    const buf = fs.readFileSync(filePath);
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return null;
    const hash = crypto.createHash('sha256').update(buf).digest('hex');
    return { buf, stat, hash };
  } catch {
    return null;
  }
}

/**
 * Captures SHA-256 + mtime snapshots of all present regular credential files in `rootDir`.
 * Never throws when `rootDir` or individual files are absent or unreadable.
 */
export function snapshotSlotCredentialFiles(
  rootDir: string,
  opts: SyncSlotCredentialsOptions = {},
): Map<string, CredentialFileSnapshot> {
  const out = new Map<string, CredentialFileSnapshot>();
  const rawPaths = resolveCredentialSyncPaths(opts.credentialSyncPaths, opts.env, opts.agentType);
  if (rawPaths.length === 0) return out;

  const resolvedRoot = path.resolve(rootDir);
  let realRoot: string;
  try {
    if (!fs.statSync(resolvedRoot).isDirectory()) return out;
    realRoot = fs.realpathSync(resolvedRoot);
  } catch {
    return out;
  }

  for (const raw of rawPaths) {
    let rel: string;
    try {
      rel = validateRelativeCredentialPath(raw);
    } catch {
      continue;
    }
    const relPosix = rel.replaceAll('\\', '/');
    const target = path.resolve(realRoot, rel);
    try {
      assertNoSymlinkEscape(realRoot, target, raw, 'rootDir');
    } catch {
      continue;
    }
    const snap = readRegularFileSnapshot(target);
    if (!snap) continue;
    out.set(relPosix, {
      hash: snap.hash,
      mtimeMs: snap.stat.mtimeMs,
      size: snap.stat.size,
    });
  }
  return out;
}

/**
 * Computes a deterministic 16-hex combined SHA-256 across all present credential files in `rootDir`
 * (or `null` when no configured/default credential files are present).
 */
export function computeSlotCredentialCombinedHash(
  rootDir: string,
  opts: SyncSlotCredentialsOptions = {},
): string | null {
  const snaps = snapshotSlotCredentialFiles(rootDir, opts);
  if (snaps.size === 0) return null;
  const combined = crypto.createHash('sha256');
  for (const relPosix of [...snaps.keys()].sort()) {
    const snap = snaps.get(relPosix)!;
    combined.update(relPosix);
    combined.update('\0');
    combined.update(snap.hash);
    combined.update('\n');
  }
  return combined.digest('hex').slice(0, 16);
}

/**
 * Atomically writes back fresher, validated credential files (such as `.codex/auth.json` after an
 * OAuth refresh-token rotation) from `actorHomeDir` to `seedHomeDir`.
 *
 * Safety invariants:
 * - Callers MUST invoke this under `withSlotCredentialLock` (or use `writebackSlotCredentialsLocked`).
 * - Rejects empty files, invalid/truncated JSON, non-object JSON, and `{}`.
 * - Rejects path traversal and symlink escapes on both roots.
 * - Never overwrites a strictly newer seed credential (compares logical refresh timestamp + mtime
 *   and honors optional pre-turn baseline snapshots).
 * - Uses atomic exclusive temp write + `renameWithRetrySync` while preserving safe `0o600`/`0o640` permissions.
 * - Never throws on best-effort seed write errors (e.g. read-only seed mount); reports them in `errors`.
 */
export function writebackSlotCredentialsFromActorHome(
  actorHomeDir: string,
  seedHomeDir: string,
  opts: WritebackSlotCredentialsOptions = {},
): WritebackSlotCredentialsResult {
  const writtenFiles: string[] = [];
  const skippedFiles: WritebackSlotCredentialsSkipped[] = [];
  const errors: WritebackSlotCredentialsError[] = [];

  const rawPaths = resolveCredentialSyncPaths(opts.credentialSyncPaths, opts.env, opts.agentType);
  if (rawPaths.length === 0) {
    return { writtenFiles, skippedFiles, errors };
  }

  const resolvedActor = path.resolve(actorHomeDir);
  const resolvedSeed = path.resolve(seedHomeDir);
  let actorRoot: string;
  let seedRoot: string;
  try {
    if (!fs.statSync(resolvedActor).isDirectory()) {
      return { writtenFiles, skippedFiles, errors };
    }
    actorRoot = fs.realpathSync(resolvedActor);
  } catch {
    return { writtenFiles, skippedFiles, errors };
  }
  try {
    if (!fs.statSync(resolvedSeed).isDirectory()) {
      return { writtenFiles, skippedFiles, errors };
    }
    seedRoot = fs.realpathSync(resolvedSeed);
  } catch {
    return { writtenFiles, skippedFiles, errors };
  }
  if (actorRoot === seedRoot) {
    return { writtenFiles, skippedFiles, errors };
  }

  const allowCreateMissingSeed = opts.allowCreateMissingSeed === true;

  for (const raw of rawPaths) {
    let rel: string;
    try {
      rel = validateRelativeCredentialPath(raw);
    } catch (err) {
      errors.push({
        relPath: raw,
        errnoCode: 'INVALID_PATH',
        message: errorMessage(err),
      });
      continue;
    }
    const relPosix = rel.replaceAll('\\', '/');
    const src = path.resolve(actorRoot, rel);
    const dst = path.resolve(seedRoot, rel);

    try {
      assertNoSymlinkEscape(actorRoot, src, raw, 'actorHomeDir');
      assertNoSymlinkEscape(seedRoot, dst, raw, 'seedHomeDir');
    } catch (err) {
      errors.push({
        relPath: relPosix,
        errnoCode: extractFsErrnoCode(err),
        message: errorMessage(err),
      });
      continue;
    }

    const actorSnap = readRegularFileSnapshot(src);
    if (!actorSnap) {
      skippedFiles.push({ relPath: relPosix, reason: 'actor_missing' });
      continue;
    }

    const baselineActor = opts.baselineActorSnapshots?.get(relPosix);
    if (baselineActor && baselineActor.hash === actorSnap.hash) {
      skippedFiles.push({ relPath: relPosix, reason: 'unchanged_since_baseline' });
      continue;
    }

    const actorValid = validateCredentialPayload(relPosix, actorSnap.buf);
    if (!actorValid.ok) {
      skippedFiles.push({ relPath: relPosix, reason: `invalid_payload:${actorValid.reason}` });
      continue;
    }

    let seedExists = false;
    let seedSnap: { buf: Buffer; stat: fs.Stats; hash: string } | null = null;
    try {
      const dstLst = fs.lstatSync(dst);
      if (dstLst.isSymbolicLink() || !dstLst.isFile()) {
        skippedFiles.push({ relPath: relPosix, reason: 'seed_not_regular_file' });
        continue;
      }
      seedExists = true;
      seedSnap = readRegularFileSnapshot(dst);
    } catch (err) {
      const code = extractFsErrnoCode(err);
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        errors.push({
          relPath: relPosix,
          errnoCode: code,
          message: errorMessage(err),
        });
        continue;
      }
    }

    if (!seedExists && !allowCreateMissingSeed) {
      skippedFiles.push({ relPath: relPosix, reason: 'seed_missing' });
      continue;
    }

    if (seedExists && !seedSnap) {
      skippedFiles.push({ relPath: relPosix, reason: 'seed_unreadable' });
      continue;
    }
    if (seedSnap) {
      if (seedSnap.hash === actorSnap.hash) {
        skippedFiles.push({ relPath: relPosix, reason: 'identical' });
        continue;
      }
      const seedValid = validateCredentialPayload(relPosix, seedSnap.buf);
      const seedTs = seedValid.ok ? seedValid.parsedTimestampMs : null;
      const actorTs = actorValid.parsedTimestampMs;

      const baselineSeed = opts.baselineSeedSnapshots?.get(relPosix);
      const actorMutatedDuringTurn = Boolean(
        opts.baselineActorSnapshots && (!baselineActor || baselineActor.hash !== actorSnap.hash),
      );
      const seedUnchangedSinceBaseline = Boolean(
        opts.baselineSeedSnapshots && baselineSeed && baselineSeed.hash === seedSnap.hash,
      );

      const comparable = actorTs !== null && seedTs !== null;
      if (comparable && actorTs < seedTs) {
        skippedFiles.push({ relPath: relPosix, reason: 'seed_timestamp_newer' });
        continue;
      }
      // Filesystem time orders writes, not token generations. A delayed write
      // must never win a tie or an unversioned race against a changed seed.
      if (!comparable || actorTs === seedTs) {
        if (opts.baselineSeedSnapshots && !seedUnchangedSinceBaseline) {
          skippedFiles.push({ relPath: relPosix, reason: 'seed_changed_since_baseline' });
          continue;
        }
        const sameMsMutation = actorMutatedDuringTurn && seedUnchangedSinceBaseline;
        if (opts.requireNewerTimestamp || actorSnap.stat.mtimeMs < seedSnap.stat.mtimeMs ||
            (!sameMsMutation && actorSnap.stat.mtimeMs === seedSnap.stat.mtimeMs)) {
          skippedFiles.push({ relPath: relPosix, reason: 'not_newer_than_seed' });
          continue;
        }
      }
    }

    let tmpPath: string | null = null;
    try {
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      assertNoSymlinkEscape(seedRoot, dst, raw, 'seedHomeDir');
      const preservedMode = seedSnap ? ((seedSnap.stat.mode & 0o640) || 0o600) : 0o600;
      tmpPath = `${dst}.wb-${process.pid}-${crypto.randomBytes(6).toString('hex')}.tmp`;
      fs.writeFileSync(tmpPath, actorSnap.buf, { mode: preservedMode, flag: 'wx' });
      try {
        fs.chmodSync(tmpPath, preservedMode);
      } catch {
        // Best-effort permission alignment
      }
      renameWithRetrySync(tmpPath, dst);
      tmpPath = null;
      try {
        fs.utimesSync(dst, actorSnap.stat.atime, actorSnap.stat.mtime);
      } catch {
        // Best-effort mtime alignment so subsequent comparisons see identical timestamps
      }
      writtenFiles.push(relPosix);
    } catch (err) {
      if (tmpPath) {
        try {
          fs.rmSync(tmpPath, { force: true });
        } catch {
          // Best-effort temp cleanup
        }
      }
      errors.push({
        relPath: relPosix,
        errnoCode: extractFsErrnoCode(err),
        message: errorMessage(err),
      });
    }
  }

  return { writtenFiles, skippedFiles, errors };
}

/**
 * Serialized (in-process + cross-process file lock) post-turn refresh-token writeback
 * from `actorHomeDir -> seedHomeDir`.
 */
export async function writebackSlotCredentialsLocked(
  opts: WritebackSlotCredentialsLockedOptions,
): Promise<WritebackSlotCredentialsResult> {
  const lockBase = resolveSlotCredentialLockBase({
    dbPath: opts.dbPath,
    env: opts.env,
    seedHomeDir: opts.seedHomeDir,
  });
  return withSlotCredentialLock(
    lockBase,
    opts.slotId,
    () =>
      writebackSlotCredentialsFromActorHome(opts.actorHomeDir, opts.seedHomeDir, {
        credentialSyncPaths: opts.credentialSyncPaths,
        agentType: opts.agentType,
        env: opts.env,
        baselineActorSnapshots: opts.baselineActorSnapshots,
        baselineSeedSnapshots: opts.baselineSeedSnapshots,
        requireNewerTimestamp: opts.requireNewerTimestamp,
        allowCreateMissingSeed: opts.allowCreateMissingSeed,
      }),
    opts.timeoutMs,
  );
}

/** Called under the slot lock immediately after seeding, or when checking out a warm HOME. */
export function captureSlotCredentialTurn(opts: WritebackSlotCredentialsLockedOptions) {
  syncSlotCredentialsToActorHome(opts.seedHomeDir, opts.actorHomeDir, opts);
  const baselineSeedSnapshots = snapshotSlotCredentialFiles(opts.seedHomeDir, opts);
  const baselineActorSnapshots = snapshotSlotCredentialFiles(opts.actorHomeDir, opts);
  return () => writebackSlotCredentialsLocked({ ...opts, baselineSeedSnapshots, baselineActorSnapshots });
}
