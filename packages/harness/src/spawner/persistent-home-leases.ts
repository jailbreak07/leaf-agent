// Persistent per-actor delegate home path resolution, per-home startup locks,
// and out-of-HOME daemon-owned lease tracking.

import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  isZombieState,
  readProcessIdentity,
  resolveDefaultLocalDataDir,
  rmWithRetry,
  withFileLock,
} from '../../../platform/src/index.ts';

/** Safety age for a cold home. Byte-budget eviction is preferred and this is only a generous backstop. */
export const DEFAULT_PERSISTENT_DELEGATE_HOME_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/** Total logical byte budget for persistent delegate homes, including shared hard-linked files once. */
export const DEFAULT_PERSISTENT_DELEGATE_HOME_MAX_BYTES = 4 * 1024 * 1024 * 1024;
/**
 * Legacy grace cap for partial/unparseable lease files. Live same-UID PIDs are NEVER evicted
 * solely for exceeding this duration while `isOwnedProcessAlive(pid)` remains true.
 */
export const DEFAULT_MAX_LEASE_AGE_MS = 24 * 60 * 60 * 1000;
export const PERSISTENT_LEASES_ROOT_DIR_NAME = '.leases';
export const PERSISTENT_HOME_LOCK_FILE_NAME = '.persistent-home.lock';
export const PERSISTENT_HOME_MARKER_DIRS: ReadonlySet<string> = new Set([
  '.gemini',
  '.config',
  '.local',
  '.cache',
  '.codex',
  '.claude',
]);

const CLEAN_PERSISTENT_SEGMENT_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,47}$/;
const rootLockChains = new Map<string, Promise<void>>();

export interface PersistentHomePathInfo {
  readonly rootDir: string;
  readonly slotSeg: string;
  readonly actorSeg: string;
  readonly slotDir: string;
  readonly homeDir: string;
  readonly leaseDir: string;
}

export interface PersistentHomeLeaseRecord {
  readonly pid: number;
  readonly startedAt: number;
  /** Random per-start generation. A stale release can only unlink its own token file. */
  readonly generation?: string;
}

export function bestEffortRealpathSync(p: string): string {
  const resolved = path.resolve(p);
  try {
    return fs.realpathSync.native(resolved);
  } catch {
    const tail: string[] = [];
    let cur = resolved;
    while (true) {
      const parent = path.dirname(cur);
      if (parent === cur) return resolved;
      tail.unshift(path.basename(cur));
      cur = parent;
      try {
        return path.join(fs.realpathSync.native(cur), ...tail);
      } catch {
        // Keep walking up to deepest existing ancestor.
      }
    }
  }
}

export function isStrictlyInsideRoot(
  candidateReal: string,
  rootReal: string,
  expectedDepth?: number,
): boolean {
  const rel = path.relative(rootReal, candidateReal);
  if (
    rel.length === 0 ||
    rel === '.' ||
    rel === '..' ||
    rel.startsWith(`..${path.sep}`) ||
    path.isAbsolute(rel)
  ) {
    return false;
  }
  if (expectedDepth !== undefined) {
    return rel.split(path.sep).filter(Boolean).length === expectedDepth;
  }
  return true;
}

function canUsePersistentHomeCandidate(candidate: string): boolean {
  const myUid = typeof process.getuid === 'function' ? process.getuid() : null;
  let probe = candidate;
  for (;;) {
    let lst: fs.Stats;
    try {
      lst = fs.lstatSync(probe);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (code === 'ENOENT') {
        const parent = path.dirname(probe);
        if (parent === probe) return false;
        probe = parent;
        continue;
      }
      return false;
    }

    if (probe === candidate) {
      if (lst.isSymbolicLink() || !lst.isDirectory()) return false;
      if (myUid !== null && lst.uid !== myUid) return false;
    } else if (lst.isSymbolicLink()) {
      try {
        if (!fs.statSync(probe).isDirectory()) return false;
      } catch {
        return false;
      }
    } else if (!lst.isDirectory()) {
      return false;
    }

    try {
      fs.accessSync(probe, fs.constants.W_OK | fs.constants.X_OK);
      return true;
    } catch {
      return false;
    }
  }
}

/**
 * Resolves the persistent per-actor delegate home root directory.
 * Priority: `LEAF_DELEGATE_HOMES_DIR` -> an instance-scoped root below an explicitly
 * configured `LEAF_DATA_DIR` or `LEAF_EXECD_STATE_DIR` -> the platform persistent Leaf data
 * directory (`LEAF_DATA_DIR`, `XDG_DATA_HOME/leaf`, or `~/.leaf`) -> a per-UID disk temp bucket.
 *
 * An explicit data/state directory is an instance boundary. It must never fall back to
 * a shared RAM-backed root, because another same-UID Leaf instance may own homes there.
 * When the configured directory is unavailable, use a hashed disk-temp bucket that remains
 * distinct for that instance.
 */
export function resolvePersistentDelegateHomeRoot(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.LEAF_DELEGATE_HOMES_DIR?.trim();
  if (configured) return bestEffortRealpathSync(configured);
  const uid = typeof process.getuid === 'function' ? String(process.getuid()) : 'default';

  const instanceDirs = [env.LEAF_DATA_DIR?.trim(), env.LEAF_EXECD_STATE_DIR?.trim()]
    .filter((value): value is string => Boolean(value))
    .map((value) => path.resolve(value));
  if (instanceDirs.length > 0) {
    for (const instanceDir of instanceDirs) {
      const candidate = path.join(instanceDir, 'delegate-homes');
      // Walk upward ONLY on ENOENT; stop at the nearest existing ancestor and verify
      // actual W_OK | X_OK writability so read-only candidates (e.g. 0500 LEAF_DATA_DIR)
      // fall through cleanly to writable LEAF_EXECD_STATE_DIR or the hashed bucket.
      if (canUsePersistentHomeCandidate(candidate)) {
        return bestEffortRealpathSync(candidate);
      }
    }

    // Keep the instance boundary when configured data roots are unavailable. This fallback is
    // deliberately disk-backed so a reboot or tmpfs cleanup cannot erase resumable sessions.
    const instanceHash = crypto
      .createHash('sha256')
      .update(instanceDirs.join('\0'), 'utf8')
      .digest('hex')
      .slice(0, 16);
    const bucketName = `leaf-delegate-homes-${uid}-${instanceHash}`;
    const tempRoot = os.tmpdir().startsWith(`${path.sep}dev${path.sep}shm${path.sep}`) ? '/tmp' : os.tmpdir();
    return bestEffortRealpathSync(path.join(tempRoot, bucketName));
  }

  const defaultDataDir = resolveDefaultLocalDataDir({ env });
  const defaultCandidate = path.join(defaultDataDir, 'delegate-homes');
  // A host-provided HOME can itself be a short-lived sandbox/tmpfs path. Never turn that
  // accidental location into the persistent session store when no explicit Leaf data root exists.
  if (!defaultDataDir.startsWith(`${path.sep}dev${path.sep}shm${path.sep}`) && canUsePersistentHomeCandidate(defaultCandidate)) {
    return bestEffortRealpathSync(defaultCandidate);
  }
  const tempRoot = os.tmpdir().startsWith(`${path.sep}dev${path.sep}shm${path.sep}`) ? '/tmp' : os.tmpdir();
  return bestEffortRealpathSync(path.join(tempRoot, `leaf-delegate-homes-${uid}`));
}

export function resolvePersistentDelegateHomeTtlMs(env: NodeJS.ProcessEnv = process.env): number {
  const rawMs = env.LEAF_DELEGATE_HOME_TTL_MS?.trim();
  if (rawMs) {
    const parsed = Number(rawMs);
    if (Number.isFinite(parsed) && parsed > 0) return Math.floor(parsed);
  }
  const rawHours = env.LEAF_DELEGATE_HOME_TTL_HOURS?.trim();
  if (rawHours) {
    const parsed = Number(rawHours);
    if (Number.isFinite(parsed) && parsed > 0) return Math.floor(parsed * 3_600_000);
  }
  return DEFAULT_PERSISTENT_DELEGATE_HOME_TTL_MS;
}

export function resolvePersistentDelegateHomeMaxBytes(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.LEAF_DELEGATE_HOME_MAX_BYTES?.trim();
  if (raw) {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed > 0) return Math.floor(parsed);
  }
  return DEFAULT_PERSISTENT_DELEGATE_HOME_MAX_BYTES;
}

/**
 * Injective, traversal-proof persistent home segment sanitizer.
 * Rejects NUL bytes; keeps clean single-segment IDs readable and appends a SHA-256 suffix
 * whenever sanitization or truncation occurs so distinct inputs (e.g. `a/b` vs `a_b`, `../x` vs `x`)
 * can never collide or escape the root directory.
 */
export function sanitizePersistentHomeSegment(raw: string | undefined, fallback: string): string {
  if (raw !== undefined && raw.includes('\0')) {
    throw new Error('Invalid persistent home segment: NUL byte is forbidden');
  }
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return fallback;
  if (CLEAN_PERSISTENT_SEGMENT_RE.test(trimmed) && !trimmed.includes('..') && !trimmed.includes('__h_')) {
    return trimmed;
  }
  const hash = crypto.createHash('sha256').update(trimmed, 'utf8').digest('hex').slice(0, 16);
  const base =
    trimmed
      .replace(/\.\./g, '_')
      .replace(/[^a-zA-Z0-9._-]/g, '_')
      .replace(/^[._]+/, '')
      .slice(0, 28) || fallback;
  return `${base}__h_${hash}`;
}

/**
 * Deterministically computes the persistent home and out-of-HOME lease directory paths
 * before calling `prepareSeededHome` so callers can pre-register active homes before startup.
 */
export function resolvePersistentHomePath(opts: {
  readonly persistentRootDir?: string;
  readonly slotId?: string;
  readonly actorId?: string;
  readonly env?: NodeJS.ProcessEnv;
}): PersistentHomePathInfo {
  const rawRoot = opts.persistentRootDir
    ? path.resolve(opts.persistentRootDir)
    : resolvePersistentDelegateHomeRoot(opts.env);
  const rootDir = bestEffortRealpathSync(rawRoot);
  const slotSeg = sanitizePersistentHomeSegment(opts.slotId, 'default');
  const actorSeg = sanitizePersistentHomeSegment(opts.actorId, 'actor');
  const slotDir = path.join(rootDir, slotSeg);
  const homeDir = path.join(slotDir, actorSeg);
  const leaseDir = path.join(rootDir, PERSISTENT_LEASES_ROOT_DIR_NAME, slotSeg, actorSeg);
  return { rootDir, slotSeg, actorSeg, slotDir, homeDir, leaseDir };
}

// Startups announce themselves before checking for a root-wide GC. A GC
// claims the root first, then drains previously announced startups. Never
// wait for the root while holding a home lock (opposite lock order).
export async function withPersistentHomeLock<T>(
  rootPath: string, slot: string, actor: string, fn: (realRoot: string) => Promise<T>,
): Promise<T> {
  const root = await ensureOwnedPrivateDir(rootPath);
  const key = crypto.createHash('sha256').update(JSON.stringify([slot, actor]).toLowerCase()).digest('hex');
  const lock = path.join(root, `.persistent-home.${key}.lock`);
  const result = await withFileLock(lock, async () => {
    try {
      await fsp.lstat(path.join(root, PERSISTENT_HOME_LOCK_FILE_NAME));
      return null;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
    return { value: await fn(root) };
  }, { mode: 0o600 });
  if (result) return result.value;
  return withPersistentHomeRootLock(root, () => fn(root));
}

/** Exclusive root operations (including GC quarantine and legacy layouts). */
export async function withPersistentHomeRootLock<T>(
  rootPath: string,
  fn: () => Promise<T>,
): Promise<T> {
  const key = bestEffortRealpathSync(rootPath);
  const prev = rootLockChains.get(key) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = prev.then(() => gate);
  rootLockChains.set(key, tail);
  await prev;
  try {
    const realRoot = await ensureOwnedPrivateDir(rootPath);
    const lockPath = path.join(realRoot, PERSISTENT_HOME_LOCK_FILE_NAME);
    return await withFileLock(lockPath, async () => {
      for (const name of await fsp.readdir(realRoot)) {
        if (/^\.persistent-home\.[a-f0-9]{64}\.lock$/.test(name)) {
          await withFileLock(path.join(realRoot, name), () => {}, { mode: 0o600, pollMs: 5 });
        }
      }
      return fn();
    }, { mode: 0o600 });
  } finally {
    release();
    if (rootLockChains.get(key) === tail) {
      rootLockChains.delete(key);
    }
  }
}

export async function ensureOwnedPrivateDir(dirPath: string): Promise<string> {
  await fsp.mkdir(dirPath, { recursive: true, mode: 0o700 });
  const st = await fsp.lstat(dirPath);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error(`Refusing non-directory or symlink home path: ${dirPath}`);
  }
  const myUid = typeof process.getuid === 'function' ? process.getuid() : null;
  if (myUid !== null && st.uid !== myUid) {
    throw new Error(`Refusing home directory owned by another UID (${st.uid} !== ${myUid}): ${dirPath}`);
  }
  try {
    await fsp.chmod(dirPath, 0o700);
  } catch {
    // Best-effort on platforms without POSIX chmod.
  }
  return await fsp.realpath(dirPath);
}

/**
 * Creates a daemon-owned lease file OUTSIDE `$HOME` at `<realRoot>/.leases/<slotSeg>/<actorSeg>/<token>.lease`.
 */
export async function acquirePersistentHomeLease(
  realRoot: string,
  slotSeg: string,
  actorSeg: string,
): Promise<string> {
  const canonicalRoot = await ensureOwnedPrivateDir(realRoot);
  const leasesRoot = await ensureOwnedPrivateDir(path.join(canonicalRoot, PERSISTENT_LEASES_ROOT_DIR_NAME));
  if (!isStrictlyInsideRoot(leasesRoot, canonicalRoot)) {
    throw new Error(`Refusing persistent lease root escaping home root: ${leasesRoot}`);
  }
  const leaseSlotDir = await ensureOwnedPrivateDir(path.join(leasesRoot, slotSeg));
  if (!isStrictlyInsideRoot(leaseSlotDir, leasesRoot)) {
    throw new Error(`Refusing persistent lease slot escaping lease root: ${leaseSlotDir}`);
  }
  const leaseActorDir = await ensureOwnedPrivateDir(path.join(leaseSlotDir, actorSeg));
  if (!isStrictlyInsideRoot(leaseActorDir, leaseSlotDir)) {
    throw new Error(`Refusing persistent lease actor dir escaping slot: ${leaseActorDir}`);
  }
  const token = `${process.pid}-${Date.now()}-${crypto.randomBytes(8).toString('hex')}`;
  const leaseFilePath = path.join(leaseActorDir, `${token}.lease`);
  await fsp.writeFile(
    leaseFilePath,
    JSON.stringify({ pid: process.pid, startedAt: Date.now(), generation: token }),
    { mode: 0o600, flag: 'wx' },
  );
  return leaseFilePath;
}

/**
 * Removes a lease file, restoring `0700` on its parent lease directory first if permissions were tightened.
 */
export async function releasePersistentHomeLease(leaseFilePath: string): Promise<void> {
  try {
    await fsp.unlink(leaseFilePath);
    return;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code === 'ENOENT') return;
  }
  const dir = path.dirname(leaseFilePath);
  try {
    const st = await fsp.lstat(dir);
    const myUid = typeof process.getuid === 'function' ? process.getuid() : null;
    if (!st.isSymbolicLink() && st.isDirectory() && (myUid === null || st.uid === myUid)) {
      await fsp.chmod(dir, 0o700);
    }
  } catch {
    // Best-effort permission recovery.
  }
  await fsp.unlink(leaseFilePath).catch(() => {});
}

/**
 * Checks whether a same-UID process is alive.
 * `EPERM` (foreign-UID process such as PID 1) is treated as NOT-ours (`false`) to prevent GC pinning.
 */
export function isOwnedProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (process.platform === 'linux') {
    const ident = readProcessIdentity(pid, { platform: 'linux' });
    if (ident && isZombieState(ident.state)) return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function hasLiveLeaseInDir(
  realRoot: string,
  leasesDir: string,
  nowMs: number,
  ttlMs: number,
  maxLeaseAgeMs: number,
): Promise<boolean> {
  const myUid = typeof process.getuid === 'function' ? process.getuid() : null;
  let dirStat: fs.Stats;
  try {
    dirStat = await fsp.lstat(leasesDir);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return false;
    // Fail closed on non-ENOENT permission/IO errors so we never delete an active session's HOME.
    return true;
  }
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return false;
  if (myUid !== null && dirStat.uid !== myUid) return false;
  try {
    const realLeasesDir = await fsp.realpath(leasesDir);
    if (!isStrictlyInsideRoot(realLeasesDir, realRoot)) return false;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return false;
    return true;
  }

  let entries: fs.Dirent[];
  try {
    entries = await fsp.readdir(leasesDir, { withFileTypes: true });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return false;
    try {
      await fsp.chmod(leasesDir, 0o700);
      entries = await fsp.readdir(leasesDir, { withFileTypes: true });
    } catch (err2) {
      const code2 = (err2 as NodeJS.ErrnoException | null)?.code;
      if (code2 === 'ENOENT' || code2 === 'ENOTDIR') return false;
      // Fail closed on non-ENOENT directory read/permission error.
      return true;
    }
  }

  const recentGraceMs = Math.min(ttlMs, maxLeaseAgeMs, 60_000);
  for (const entry of entries) {
    if (!entry.name.endsWith('.lease') || entry.isSymbolicLink() || !entry.isFile()) continue;
    const full = path.join(leasesDir, entry.name);
    let st: fs.Stats;
    try {
      st = await fsp.lstat(full);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (code === 'ENOENT') continue;
      return true;
    }
    if (st.isSymbolicLink() || !st.isFile()) continue;
    if (myUid !== null && st.uid !== myUid) continue;
    let raw: string;
    try {
      raw = await fsp.readFile(full, 'utf8');
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (code === 'ENOENT') continue;
      // Fail closed on non-ENOENT lease file read/permission error (e.g. EACCES/EIO).
      return true;
    }
    try {
      const parsed = JSON.parse(raw) as { pid?: unknown; startedAt?: unknown; generation?: unknown };
      const expectedGeneration = entry.name.slice(0, -'.lease'.length);
      if (parsed.generation !== undefined && parsed.generation !== expectedGeneration) continue;
      if (
        typeof parsed.pid === 'number' &&
        typeof parsed.startedAt === 'number' &&
        Number.isFinite(parsed.startedAt) &&
        parsed.startedAt > 0
      ) {
        if (isOwnedProcessAlive(parsed.pid)) {
          return true;
        }
      }
    } catch {
      // Transient partial write during concurrent lease creation.
      const mtimeAgeMs = nowMs - st.mtimeMs;
      if (mtimeAgeMs >= -60_000 && mtimeAgeMs < recentGraceMs) {
        return true;
      }
    }
  }
  return false;
}

export async function hasLiveActiveLease(
  realRoot: string,
  slotSeg: string | null,
  actorSeg: string,
  nowMs: number = Date.now(),
  ttlMs: number = DEFAULT_PERSISTENT_DELEGATE_HOME_TTL_MS,
  maxLeaseAgeMs: number = DEFAULT_MAX_LEASE_AGE_MS,
): Promise<boolean> {
  let rootStat: fs.Stats;
  try {
    rootStat = await fsp.lstat(realRoot);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return false;
    return true;
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return false;
  let canonicalRoot: string;
  try {
    canonicalRoot = await fsp.realpath(realRoot);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return false;
    return true;
  }
  if (slotSeg === null) {
    // Defense-in-depth (P2-3): if a depth-1 segment happens to match a slot directory under
    // `<realRoot>/.leases/<actorSeg>/<childActor>/`, treat any live lease under that slot as active.
    const asSlotLeasesDir = path.join(canonicalRoot, PERSISTENT_LEASES_ROOT_DIR_NAME, actorSeg);
    let slotStat: fs.Stats;
    try {
      slotStat = await fsp.lstat(asSlotLeasesDir);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (code === 'ENOENT' || code === 'ENOTDIR') return false;
      return true;
    }
    if (slotStat.isSymbolicLink() || !slotStat.isDirectory()) return false;
    let children: fs.Dirent[];
    try {
      children = await fsp.readdir(asSlotLeasesDir, { withFileTypes: true });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (code === 'ENOENT' || code === 'ENOTDIR') return false;
      return true;
    }
    for (const child of children) {
      if (child.isSymbolicLink() || !child.isDirectory()) continue;
      if (await hasLiveLeaseInDir(canonicalRoot, path.join(asSlotLeasesDir, child.name), nowMs, ttlMs, maxLeaseAgeMs)) {
        return true;
      }
    }
    return false;
  }
  const leasesDir = path.join(canonicalRoot, PERSISTENT_LEASES_ROOT_DIR_NAME, slotSeg, actorSeg);
  return hasLiveLeaseInDir(canonicalRoot, leasesDir, nowMs, ttlMs, maxLeaseAgeMs);
}

export async function cleanupActorLeaseDir(
  realRoot: string,
  slotSeg: string | null,
  actorSeg: string,
  myUid: number | null,
): Promise<void> {
  if (slotSeg === null) return;
  try {
    const rootStat = await fsp.lstat(realRoot);
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return;
    const canonicalRoot = await fsp.realpath(realRoot);
    const leasesRoot = path.join(canonicalRoot, PERSISTENT_LEASES_ROOT_DIR_NAME);
    const leaseSlotDir = path.join(leasesRoot, slotSeg);
    const leaseActorDir = path.join(leaseSlotDir, actorSeg);
    const st = await fsp.lstat(leaseActorDir);
    if (st.isSymbolicLink() || !st.isDirectory()) return;
    if (myUid !== null && st.uid !== myUid) return;
    const realActorLeaseDir = await fsp.realpath(leaseActorDir);
    if (!isStrictlyInsideRoot(realActorLeaseDir, canonicalRoot)) return;
    await fsp.chmod(realActorLeaseDir, 0o700).catch(() => {});
    await rmWithRetry(realActorLeaseDir, { recursive: true, force: true });
    await fsp.rmdir(leaseSlotDir).catch(() => {});
  } catch {
    // Best-effort lease dir cleanup.
  }
}
