// Cross-process advisory file lock using atomic exclusive open ('wx') with stale-lock recovery.
// Zero native dependencies; works identically on Linux, macOS, and Windows.

import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { getErrnoCode } from './fs-retry.ts';
import { readProcessIdentity } from './process-table-probe/identity-and-selection.ts';
import { isZombieState } from './process-table-probe/types-and-parsers.ts';

export interface FileLockOptions {
  /** Max time to wait to acquire the lock before throwing (default 15_000ms). */
  timeoutMs?: number;
  /** Consider an existing remote or corrupt lock stale after this duration (default 60_000ms). */
  staleMs?: number;
  /** Base polling interval in ms (default 25ms, jittered up to 100ms). */
  pollMs?: number;
  /** File mode used when creating the lock file (default 0o640). */
  mode?: number;
  /** Optional periodic mtime heartbeat interval in ms while the lock is held. */
  heartbeatMs?: number;
  /** Optional shorter grace window (ms) for 0-byte / corrupt orphan lock files (defaults to `staleMs`). */
  orphanGraceMs?: number;
  /** Optional extra metadata merged into the lock JSON payload (e.g., `{ op }`). */
  metadata?: Readonly<Record<string, unknown>>;
  /** Optional custom error factory when lock acquisition times out. */
  onTimeout?: (resolvedLockPath: string, timeoutMs: number) => Error;
  /** Filesystem platform used for transient open errors. Defaults to process.platform. */
  platform?: NodeJS.Platform;
}

export interface FileLockSyncOptions extends FileLockOptions {}

interface LockMetadata {
  pid: number;
  startTime?: string;
  host?: string;
  token: string;
  acquiredAt: number;
  createdAt?: number;
  released?: boolean;
}

// Only needed when even writing the release marker failed. Never infer release
// from a live PID or path alone: the next callback may already own a new token.
const unpublishedReleases = new Map<string, { token: string; stat: fs.Stats }>();

let cachedSelfPid = 0;
let cachedSelfStartTime: string | undefined;

function getSelfStartTime(): string | undefined {
  if (cachedSelfPid !== process.pid) {
    cachedSelfPid = process.pid;
    cachedSelfStartTime = readProcessIdentity(process.pid)?.startTime;
  }
  return cachedSelfStartTime;
}

function isLocalLockOwnerStale(
  pid: number,
  expectedStartTime: string | undefined,
  ageMs: number,
  staleMs: number,
): boolean {
  // We know our own PID is alive even if the OS process probe is unavailable.
  // A mismatched start time still needs the recycled-PID check below.
  if (pid === process.pid && (!expectedStartTime || expectedStartTime === getSelfStartTime())) return false;
  if (!isProcessAlive(pid)) return true;
  const ident = readProcessIdentity(pid);
  if (ident) {
    if (isZombieState(ident.state) || ident.state?.startsWith('X')) return true;
    if (typeof expectedStartTime === 'string' && expectedStartTime.length > 0 && ident.startTime !== expectedStartTime) {
      return true;
    }
    return false;
  }
  if (!isProcessAlive(pid)) return true;
  return ageMs >= staleMs;
}

const MIN_RECLAIM_LOCK_STALE_MS = 250;
const MAX_RECLAIM_LOCK_STALE_MS = 2_000;
const LOCK_EXCL_FLAGS =
  fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | (fs.constants.O_NOFOLLOW ?? 0);

function isSameRegularFile(cur: fs.Stats, expected: fs.Stats): boolean {
  return cur.isFile() && !cur.isSymbolicLink() && cur.dev === expected.dev && cur.ino === expected.ino;
}

interface InspectedLockState {
  stale: boolean;
  stat?: fs.Stats;
  meta?: Partial<LockMetadata> | null;
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (process.platform === 'linux') {
    const ident = readProcessIdentity(pid, { platform: 'linux' });
    if (ident && (isZombieState(ident.state) || ident.state?.startsWith('X'))) return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return Boolean(err && typeof err === 'object' && 'code' in err && (err as { code?: unknown }).code === 'EPERM');
  }
}

function parseLockMetadata(raw: string): Partial<LockMetadata> | null {
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Partial<LockMetadata>;
    }
  } catch {
    // Fall through to legacy `pid:acquiredAt` metadata format
  }
  const trimmed = raw.trim();
  const legacyMatch = /^(\d+):(\d+)$/.exec(trimmed);
  if (legacyMatch) {
    const pid = Number.parseInt(legacyMatch[1]!, 10);
    const acquiredAt = Number.parseInt(legacyMatch[2]!, 10);
    if (Number.isInteger(pid) && pid > 0 && Number.isFinite(acquiredAt)) {
      return { pid, acquiredAt };
    }
  }
  return null;
}

function withRegularLockFileNoFollow<T>(
  filePath: string,
  flags: number,
  fn: (fd: number, stat: fs.Stats, raw: string) => T,
): T | null {
  const stat = fs.lstatSync(filePath);
  if (stat.isSymbolicLink() || !stat.isFile()) return null;
  const openFlags = flags | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
  const fd = fs.openSync(filePath, openFlags);
  try {
    const fstat = fs.fstatSync(fd);
    if (!fstat.isFile() || fstat.dev !== stat.dev || fstat.ino !== stat.ino) return null;
    const buf = Buffer.allocUnsafe(4096);
    const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
    return fn(fd, fstat, buf.subarray(0, bytesRead).toString('utf8'));
  } finally {
    try { fs.closeSync(fd); } catch { /* ignore */ }
  }
}

function readRegularLockFileNoFollow(filePath: string) {
  return withRegularLockFileNoFollow(filePath, fs.constants.O_RDONLY, (_fd, stat, raw) => ({ stat, raw }));
}

function extractAcquiredAt(meta: Partial<LockMetadata> | null, stat: fs.Stats): number {
  if (typeof meta?.acquiredAt === 'number' && Number.isFinite(meta.acquiredAt)) {
    return meta.acquiredAt;
  }
  if (typeof meta?.createdAt === 'number' && Number.isFinite(meta.createdAt)) {
    return meta.createdAt;
  }
  return stat.mtimeMs;
}

function inspectLockState(
  lockPath: string,
  staleMs: number,
  now: number,
  orphanGraceMs?: number,
): InspectedLockState {
  try {
    const inspected = readRegularLockFileNoFollow(lockPath);
    if (!inspected) return { stale: false };
    const { stat, raw } = inspected;
    const meta = parseLockMetadata(raw);
    const hasValidPid = typeof meta?.pid === 'number' && Number.isInteger(meta.pid) && meta.pid > 0;
    const hasHost = typeof meta?.host === 'string' && meta.host.trim().length > 0;
    const isRemoteHost = hasHost && meta!.host !== os.hostname();
    const acquiredAt = extractAcquiredAt(meta, stat);

    const localRelease = unpublishedReleases.get(lockPath);
    if (
      (meta?.released === true && meta.pid === undefined && typeof meta.token === 'string') ||
      (localRelease && localRelease.token === meta?.token && isSameRegularFile(stat, localRelease.stat))
    ) {
      return { stale: true, stat, meta };
    }

    if (isRemoteHost) {
      // Remote holder: cannot inspect local PID table; rely on mtime/heartbeat freshness.
      const ageMs = now - Math.max(acquiredAt, stat.mtimeMs);
      if (ageMs >= staleMs) {
        return { stale: true, stat, meta };
      }
      return { stale: false };
    }

    if (hasValidPid) {
      // Local holder: never steal a lock owned by the exact live local (pid, startTime) owner
      // (even if heartbeat lagged past staleMs). Dead, zombie, or recycled-startTime PIDs are
      // immediately reclaimable; cross-UID unreadable PIDs expire after staleMs.
      const ageMs = now - Math.max(acquiredAt, stat.mtimeMs);
      const expectedStartTime = typeof meta?.startTime === 'string' ? meta.startTime : undefined;
      if (isLocalLockOwnerStale(meta!.pid!, expectedStartTime, ageMs, staleMs)) {
        return { stale: true, stat, meta };
      }
      return { stale: false };
    }

    // 0-byte or corrupt/partial-JSON orphan lockfile: recover after orphanGraceMs (bounded by staleMs).
    const effectiveOrphanGraceMs =
      orphanGraceMs !== undefined ? Math.min(staleMs, Math.max(50, orphanGraceMs)) : staleMs;
    const ageMs = now - stat.mtimeMs;
    if (ageMs >= effectiveOrphanGraceMs) {
      return { stale: true, stat, meta };
    }
  } catch {
    // Missing or unreadable
  }
  return { stale: false };
}

function tryCleanupStaleReclaimLock(reclaimLockPath: string, staleMs: number, now: number): void {
  const reclaimTtlMs = Math.min(
    MAX_RECLAIM_LOCK_STALE_MS,
    Math.max(MIN_RECLAIM_LOCK_STALE_MS, Math.floor(staleMs / 4)),
  );
  try {
    const inspected = readRegularLockFileNoFollow(reclaimLockPath);
    if (!inspected) return;
    const { stat, raw } = inspected;
    const meta = parseLockMetadata(raw);
    const hasValidPid = typeof meta?.pid === 'number' && Number.isInteger(meta.pid) && meta.pid > 0;
    const hasHost = typeof meta?.host === 'string' && meta.host.trim().length > 0;
    const isRemoteHost = hasHost && meta!.host !== os.hostname();
    const acquiredAt = extractAcquiredAt(meta, stat);
    const ageMs = now - acquiredAt;
    const expectedStartTime = typeof meta?.startTime === 'string' ? meta.startTime : undefined;
    const localOwnerDead =
      !isRemoteHost &&
      hasValidPid &&
      isLocalLockOwnerStale(meta!.pid!, expectedStartTime, ageMs, reclaimTtlMs);
    const expiredTtl = ageMs >= reclaimTtlMs && (isRemoteHost || !hasValidPid || localOwnerDead);
    const wedgedBeyondStale = ageMs >= Math.max(reclaimTtlMs, staleMs);
    if (localOwnerDead || expiredTtl || wedgedBeyondStale) {
      if (isSameRegularFile(fs.lstatSync(reclaimLockPath), stat)) {
        fs.unlinkSync(reclaimLockPath);
      }
    }
  } catch {
    // Already removed or replaced
  }
}

function tryReclaimStaleLock(
  lockPath: string,
  staleMs: number,
  now: number,
  token: string,
  mode = 0o640,
  orphanGraceMs?: number,
): boolean {
  const pre = inspectLockState(lockPath, staleMs, now, orphanGraceMs);
  if (!pre.stale || !pre.stat) return false;

  const reclaimLockPath = `${lockPath}.reclaim.lock`;
  let reclaimFd: number;
  try {
    reclaimFd = fs.openSync(reclaimLockPath, LOCK_EXCL_FLAGS, mode);
  } catch (err) {
    if (getErrnoCode(err) === 'EEXIST') {
      tryCleanupStaleReclaimLock(reclaimLockPath, staleMs, now);
    }
    return false;
  }

  let reclaimStat: fs.Stats | null = null;
  try {
    try {
      const selfStartTime = getSelfStartTime();
      const reclaimMeta: LockMetadata = {
        pid: process.pid,
        ...(selfStartTime ? { startTime: selfStartTime } : {}),
        host: os.hostname(),
        token,
        acquiredAt: now,
      };
      fs.writeFileSync(reclaimFd, JSON.stringify(reclaimMeta), 'utf8');
      reclaimStat = fs.fstatSync(reclaimFd);
    } finally {
      fs.closeSync(reclaimFd);
    }

    // Re-verify lockPath's stat (dev/ino) and stale owner while holding the exclusive reclaim lock
    // before unlinking. Never issue an overwriting renameSync onto lockPath.
    const cur = inspectLockState(lockPath, staleMs, Date.now(), orphanGraceMs);
    if (!cur.stale || !cur.stat) return false;
    if (cur.stat.dev !== pre.stat.dev || cur.stat.ino !== pre.stat.ino) return false;
    if (
      pre.meta?.pid !== cur.meta?.pid ||
      pre.meta?.token !== cur.meta?.token ||
      pre.meta?.startTime !== cur.meta?.startTime
    ) {
      return false;
    }

    if (!isSameRegularFile(fs.lstatSync(lockPath), cur.stat)) {
      return false;
    }
    fs.unlinkSync(lockPath);
    return true;
  } catch {
    return false;
  } finally {
    try {
      if (!reclaimStat || isSameRegularFile(fs.lstatSync(reclaimLockPath), reclaimStat)) {
        fs.unlinkSync(reclaimLockPath);
      }
    } catch {
      // Already cleaned up
    }
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function sleepSyncMs(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.max(1, ms));
}

function ownsLock(resolved: string, token: string, acquiredStat: fs.Stats): boolean {
  const inspected = readRegularLockFileNoFollow(resolved);
  return !!inspected && isSameRegularFile(inspected.stat, acquiredStat) &&
    parseLockMetadata(inspected.raw)?.token === token;
}

// Publish only AFTER the last unlink attempt. Once visible, a contender can
// reclaim through .reclaim.lock and the old owner must never unlink again.
function markReleased(resolved: string, token: string, acquiredStat: fs.Stats, err: unknown): void {
  if (getErrnoCode(err) === 'ENOENT') return;
  try {
    withRegularLockFileNoFollow(resolved, fs.constants.O_RDWR, (fd, stat, raw) => {
      if (!isSameRegularFile(stat, acquiredStat) || parseLockMetadata(raw)?.token !== token) return;
      if (stat.nlink !== 1 || stat.size !== Buffer.byteLength(raw)) {
        throw new Error('Cannot mark a linked or partially read lock');
      }
      // Replace the live PID with a shorter token-only record on the verified
      // descriptor. Space padding keeps valid JSON without truncating by path.
      fs.writeFileSync(fd, JSON.stringify({ token, released: true }).padEnd(stat.size), 'utf8');
    });
  } catch (markerError) {
    if (getErrnoCode(markerError) === 'ENOENT') return;
    unpublishedReleases.set(resolved, { token, stat: acquiredStat });
    // A write inside fn may already be committed. Preserve its result or error.
    process.emitWarning(
      `File lock release only recorded locally for ${resolved} (${getErrnoCode(err)}, ${getErrnoCode(markerError)})`,
    );
  }
}

function shouldRetryRelease(attempt: number, err: unknown): boolean {
  return attempt === 0 && ['EACCES', 'EPERM', 'EBUSY'].includes(getErrnoCode(err));
}

function releaseOwnedLock(resolved: string, token: string, acquiredStat: fs.Stats): void {
  for (let attempt = 0; ; attempt++) {
    try {
      if (ownsLock(resolved, token, acquiredStat) && isSameRegularFile(fs.lstatSync(resolved), acquiredStat)) {
        fs.unlinkSync(resolved);
      }
      return;
    } catch (err) {
      if (!shouldRetryRelease(attempt, err)) return markReleased(resolved, token, acquiredStat, err);
      sleepSyncMs(5);
    }
  }
}

async function releaseOwnedLockAsync(resolved: string, token: string, acquiredStat: fs.Stats): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      if (ownsLock(resolved, token, acquiredStat) && isSameRegularFile(await fsp.lstat(resolved), acquiredStat)) {
        await fsp.unlink(resolved);
      }
      return;
    } catch (err) {
      if (!shouldRetryRelease(attempt, err)) return markReleased(resolved, token, acquiredStat, err);
      await sleep(5);
    }
  }
}

function tryAcquireLockOnce(
  resolved: string,
  mode: number,
  token: string,
  now: number,
  metadata?: Readonly<Record<string, unknown>>,
  platform: NodeJS.Platform = process.platform,
): fs.Stats | null {
  let fd: number;
  try {
    fd = fs.openSync(resolved, LOCK_EXCL_FLAGS, mode);
  } catch (err) {
    const code = getErrnoCode(err);
    if (code === 'EEXIST') return null;
    // Windows reports STATUS_DELETE_PENDING as EPERM/EACCES while a prior
    // unlink still has an open handle. Only retry that narrow race when the
    // parent is an existing writable directory. This keeps missing or
    // read-only parents as immediate, actionable errors.
    if (platform === 'win32' && (code === 'EPERM' || code === 'EACCES')) {
      try {
        const parent = fs.statSync(path.dirname(resolved));
        if (parent.isDirectory()) {
          fs.accessSync(path.dirname(resolved), fs.constants.W_OK);
          return null;
        }
      } catch {
        // Parent validation failed, so this is a permanent filesystem error.
      }
    }
    throw err;
  }

  let createdStat: fs.Stats | null = null;
  try {
    unpublishedReleases.delete(resolved);
    createdStat = fs.fstatSync(fd);
    const selfStartTime = getSelfStartTime();
    const meta: LockMetadata & Record<string, unknown> = {
      ...(metadata ?? {}),
      pid: process.pid,
      ...(selfStartTime ? { startTime: selfStartTime } : {}),
      host: os.hostname(),
      token,
      acquiredAt: now,
    };
    fs.writeFileSync(fd, JSON.stringify(meta), 'utf8');
    return fs.fstatSync(fd);
  } catch (err) {
    // Clean up our own half-initialized 0-byte lock file (e.g. ENOSPC/EIO during metadata write)
    // so a transient write failure never wedges subsequent contenders for staleMs.
    try {
      if (!createdStat || isSameRegularFile(fs.lstatSync(resolved), createdStat)) {
        fs.unlinkSync(resolved);
      }
    } catch {
      // Best-effort cleanup
    }
    throw err;
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // Ignore
    }
  }
}

function prepareLockContext(lockPath: string, opts: FileLockOptions) {
  const timeoutMs = Math.max(50, opts.timeoutMs ?? 15_000);
  const staleMs = Math.max(100, opts.staleMs ?? 60_000);
  const pollMs = Math.max(5, opts.pollMs ?? 25);
  const mode = opts.mode ?? 0o640;
  const resolved = path.resolve(lockPath);
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  return {
    timeoutMs,
    staleMs,
    pollMs,
    mode,
    resolved,
    token: crypto.randomBytes(8).toString('hex'),
    deadline: Date.now() + timeoutMs,
  };
}

function makeLockTimeoutError(opts: FileLockOptions, resolved: string, timeoutMs: number): Error {
  return opts.onTimeout
    ? opts.onTimeout(resolved, timeoutMs)
    : new Error(`Timed out after ${timeoutMs}ms waiting for file lock: ${resolved}`);
}

/**
 * Acquires a cross-process exclusive lock at `lockPath`, executes `fn`, and guarantees release.
 */
export async function withFileLock<T>(
  lockPath: string,
  fn: () => Promise<T> | T,
  opts: FileLockOptions = {},
): Promise<T> {
  const { timeoutMs, staleMs, pollMs, mode, resolved, token, deadline } = prepareLockContext(lockPath, opts);
  let acquiredStat: fs.Stats | null = null;

  while (!acquiredStat) {
    const now = Date.now();
    acquiredStat = tryAcquireLockOnce(resolved, mode, token, now, opts.metadata, opts.platform);
    if (acquiredStat) break;
    if (tryReclaimStaleLock(resolved, staleMs, now, token, mode, opts.orphanGraceMs)) continue;
    if (now >= deadline) throw makeLockTimeoutError(opts, resolved, timeoutMs);
    const jitter = Math.floor(Math.random() * Math.min(pollMs, 50));
    await sleep(Math.min(100, pollMs + jitter));
  }

  let released = false;
  let heartbeatInFlight: Promise<void> | null = null;
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  if (typeof opts.heartbeatMs === 'number' && Number.isFinite(opts.heartbeatMs) && opts.heartbeatMs > 0) {
    const intervalMs = Math.max(20, Math.floor(opts.heartbeatMs));
    heartbeatTimer = setInterval(() => {
      if (released || !acquiredStat || heartbeatInFlight) return;
      const owned = acquiredStat;
      heartbeatInFlight = (async () => {
        try {
          const cur = await fsp.lstat(resolved);
          if (released || !isSameRegularFile(cur, owned)) return;
          const now = new Date();
          await fsp.utimes(resolved, now, now);
        } catch {
          // Best-effort mtime heartbeat
        }
      })().finally(() => {
        heartbeatInFlight = null;
      });
    }, intervalMs);
    heartbeatTimer.unref?.();
  }

  try {
    return await fn();
  } finally {
    released = true;
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    if (heartbeatInFlight) await heartbeatInFlight;
    await releaseOwnedLockAsync(resolved, token, acquiredStat);
  }
}

/**
 * Synchronous variant of {@link withFileLock} using the same race-free `.reclaim.lock` + `(dev, ino)`
 * stale reclamation and verified `(dev, ino)` + token ownership release.
 */
export function withFileLockSync<T>(
  lockPath: string,
  fn: () => T,
  opts: FileLockSyncOptions = {},
): T {
  const { timeoutMs, staleMs, pollMs, mode, resolved, token, deadline } = prepareLockContext(lockPath, opts);
  let acquiredStat: fs.Stats | null = null;

  while (!acquiredStat) {
    const now = Date.now();
    acquiredStat = tryAcquireLockOnce(resolved, mode, token, now, opts.metadata, opts.platform);
    if (acquiredStat) break;
    if (tryReclaimStaleLock(resolved, staleMs, now, token, mode, opts.orphanGraceMs)) continue;
    if (Date.now() >= deadline) throw makeLockTimeoutError(opts, resolved, timeoutMs);
    sleepSyncMs(pollMs);
  }

  try {
    return fn();
  } finally {
    releaseOwnedLock(resolved, token, acquiredStat);
  }
}

/**
 * Acquires multiple locks in deterministic lexical order to prevent cross-process AB/BA deadlocks.
 */
export async function withOrderedFileLocks<T>(
  lockPaths: readonly string[],
  fn: () => Promise<T> | T,
  opts: FileLockOptions = {},
): Promise<T> {
  const ordered = [...new Set(lockPaths.map((p) => path.resolve(p)))].sort();
  const runAt = async (idx: number): Promise<T> => {
    if (idx >= ordered.length) return await fn();
    return withFileLock(ordered[idx]!, () => runAt(idx + 1), opts);
  };
  return runAt(0);
}
