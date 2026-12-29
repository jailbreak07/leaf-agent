// Transient filesystem retry helpers (primarily for Windows antivirus/indexer EBUSY/EPERM/ENOTEMPTY)
// plus atomic sibling trash-rename + out-of-band whole-pass exponential backoff directory removal.

import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const RETRYABLE_FS_CODES = new Set(['EBUSY', 'EPERM', 'EACCES', 'ENOTEMPTY', 'EMFILE', 'ENFILE']);
const WIN_RENAME_BACKOFF_MS = [25, 50, 100, 200, 400, 800] as const;
const WIN_RM_BACKOFF_MS = [250, 500, 1000, 2000] as const;
const DEFAULT_TRASH_PREFIX = '.leaf-trash-';
const MAX_CONCURRENT_BACKGROUND_DRAINS = 2;

let activeRealBackgroundDrains = 0;
const backgroundDrainWaiters: Array<() => void> = [];
const pendingBackgroundTrashDrains = new Set<Promise<unknown>>();
const lazyPendingStarters = new Set<() => void>();
let beforeExitHookInstalled = false;

function ensureBeforeExitDrainHook(): void {
  if (
    beforeExitHookInstalled ||
    (pendingBackgroundTrashDrains.size === 0 && lazyPendingStarters.size === 0)
  ) {
    return;
  }
  beforeExitHookInstalled = true;
  process.once('beforeExit', () => {
    beforeExitHookInstalled = false;
    if (pendingBackgroundTrashDrains.size > 0 || lazyPendingStarters.size > 0) {
      void flushPendingAtomicTrashDrains();
    }
  });
}

async function withBackgroundDrainSlot<T>(
  limitConcurrency: boolean,
  fn: () => Promise<T>,
): Promise<T> {
  if (!limitConcurrency) {
    return fn();
  }
  if (activeRealBackgroundDrains >= MAX_CONCURRENT_BACKGROUND_DRAINS) {
    await new Promise<void>((resolve) => {
      backgroundDrainWaiters.push(resolve);
    });
  }
  activeRealBackgroundDrains += 1;
  try {
    return await fn();
  } finally {
    activeRealBackgroundDrains -= 1;
    const next = backgroundDrainWaiters.shift();
    if (next) next();
  }
}

function trackBackgroundTrashDrain<T>(promise: Promise<T>): Promise<T> {
  const tracked = promise.finally(() => {
    pendingBackgroundTrashDrains.delete(settled);
  });
  const settled = tracked.then(
    () => undefined,
    () => undefined,
  );
  pendingBackgroundTrashDrains.add(settled);
  ensureBeforeExitDrainHook();
  return tracked;
}

/**
 * Resolves once all currently queued or in-flight background `removeDirViaAtomicTrash`
 * drains have settled.
 */
export async function flushPendingAtomicTrashDrains(): Promise<void> {
  while (pendingBackgroundTrashDrains.size > 0 || lazyPendingStarters.size > 0) {
    for (const start of [...lazyPendingStarters]) {
      start();
    }
    if (pendingBackgroundTrashDrains.size > 0) {
      await Promise.allSettled([...pendingBackgroundTrashDrains]);
    }
  }
}

export interface FsRetryOptions {
  maxAttempts?: number;
  baseDelayMs?: number;
  platform?: NodeJS.Platform;
}

export interface AtomicTrashFsOps {
  lstat(target: string): Promise<{ isDirectory(): boolean; isSymbolicLink?: () => boolean; mode?: number }>;
  readdir(dir: string): Promise<Array<{ name: string; isDirectory(): boolean; isSymbolicLink(): boolean }>>;
  rename(src: string, dst: string): Promise<void>;
  unlink(target: string): Promise<void>;
  rmdir(target: string): Promise<void>;
  chmod?(target: string, mode: number): Promise<void>;
}

export interface AtomicTrashRemoveOptions {
  platform?: NodeJS.Platform;
  trashPrefix?: string;
  maxRenameAttempts?: number;
  maxDrainPasses?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  /** Number of entries processed before yielding via `setImmediate` (default 32). */
  yieldEveryEntries?: number;
  /**
   * When true (default), resolves as soon as the atomic rename to sibling `.leaf-trash-<uuid>`
   * finishes and drains the renamed directory asynchronously out-of-band.
   * If atomic rename fails (`!renamed`), in-place drain is awaited synchronously.
   */
  backgroundDrain?: boolean;
  /**
   * When true alongside `backgroundDrain: true`, defers starting the background drain until
   * `result.startDrain()` is invoked (or a short fallback timer / `flushPending` triggers it),
   * keeping the libuv threadpool uncontended during caller lock/metadata critical sections.
   */
  lazyDrain?: boolean;
  /**
   * Optional async gate awaited before a real background drain begins (e.g. to let sibling
   * foreground git metadata operations finish before bulk background unlink I/O starts).
   */
  beforeBackgroundDrain?: () => Promise<void>;
  /**
   * When true, skips the atomic sibling rename step and drains `targetDir` in-place.
   * Useful when sweeping directories that are already in the trash namespace (e.g. `.leaf-wt-trash-*`).
   */
  skipRename?: boolean;
  onDrainError?: (err: unknown, trashedPath: string) => void;
  onSymlink?: (relativePath: string) => void;
  /** Optional filesystem adapter override for deterministic EBUSY/EPERM testing. */
  fsOps?: Partial<AtomicTrashFsOps>;
}

export interface AtomicTrashDrainStats {
  passes: number;
  removedEntries: number;
  retriedErrors: number;
  completed: boolean;
}

export interface AtomicTrashRemoveResult {
  existed: boolean;
  renamed: boolean;
  trashedPath: string | null;
  drainPromise: Promise<AtomicTrashDrainStats>;
  startDrain?: () => void;
}

export function getErrnoCode(err: unknown): string {
  const raw = err && typeof err === 'object' && 'code' in err ? (err as { code?: unknown }).code : undefined;
  return typeof raw === 'string' ? raw : '';
}

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

/**
 * Normalizes an absolute Windows path to the `\\?\` (or `\\?\UNC\`) extended-length form
 * so deep `node_modules` / worktree paths beyond 260 UTF-16 chars never fail with ENOENT/ENAMETOOLONG.
 * Passes POSIX paths through unchanged.
 */
export function toWindowsExtendedPath(
  rawPath: string,
  platform: NodeJS.Platform = process.platform,
): string {
  if (!rawPath || platform !== 'win32') return rawPath;
  if (rawPath.startsWith('\\\\?\\') || rawPath.startsWith('\\\\.\\')) {
    return rawPath;
  }
  const resolved = path.win32.resolve(rawPath);
  if (resolved.startsWith('\\\\')) {
    return `\\\\?\\UNC\\${resolved.slice(2)}`;
  }
  if (/^[A-Za-z]:\\/.test(resolved)) {
    return `\\\\?\\${resolved}`;
  }
  return resolved;
}

function isDangerousRootPath(target: string, platform: NodeJS.Platform): boolean {
  const trimmed = target.trim();
  if (!trimmed) return true;
  if (platform === 'win32') {
    const stripped = trimmed.replace(/^\\\\\?\\UNC\\/i, '\\\\').replace(/^\\\\\?\\/i, '');
    // Guard bare roots, drive roots (`C:`, `C:\`), and bare UNC server/share roots (`\\`, `\\server`, `\\server\share`).
    if (
      /^[\\/]+$/.test(stripped) ||
      /^[A-Za-z]:[\\/]*$/.test(stripped) ||
      /^\\\\[^\\]+[\\/]*$/.test(stripped) ||
      /^\\\\[^\\]+\\[^\\]+[\\/]*$/.test(stripped)
    ) {
      return true;
    }
    const normalized = path.win32.resolve(stripped);
    const parsed = path.win32.parse(normalized);
    return normalized === parsed.root;
  }
  const normalized = path.posix.resolve(trimmed);
  return normalized === '/';
}

const DEFAULT_TRASH_FS_OPS: AtomicTrashFsOps = {
  lstat: (target) => fsp.lstat(target),
  readdir: (dir) => fsp.readdir(dir, { withFileTypes: true }),
  rename: (src, dst) => fsp.rename(src, dst),
  unlink: (target) => fsp.unlink(target),
  rmdir: (target) => fsp.rmdir(target),
  chmod: (target, mode) => fsp.chmod(target, mode),
};

export function withFsRetrySync<T>(fn: () => T, opts: FsRetryOptions = {}): T {
  const maxAttempts = Math.max(1, opts.maxAttempts ?? 4);
  const baseDelayMs = Math.max(5, opts.baseDelayMs ?? 15);
  let lastErr: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      return fn();
    } catch (err) {
      lastErr = err;
      if (attempt >= maxAttempts || !RETRYABLE_FS_CODES.has(getErrnoCode(err))) {
        throw err;
      }
      const waitMs = baseDelayMs * attempt;
      const buf = new Int32Array(new SharedArrayBuffer(4));
      Atomics.wait(buf, 0, 0, waitMs);
    }
  }
  throw lastErr;
}

export function renameWithRetrySync(src: string, dst: string, opts?: FsRetryOptions): void {
  withFsRetrySync(() => fs.renameSync(src, dst), opts);
}

/**
 * Async rename with Windows exponential backoff (25->50->100->200->400->800ms) on transient lock codes.
 */
export async function renameWithRetry(
  src: string,
  dst: string,
  opts: FsRetryOptions = {},
): Promise<void> {
  const plat = opts.platform ?? process.platform;
  const delays = plat === 'win32' ? WIN_RENAME_BACKOFF_MS : [opts.baseDelayMs ?? 15];
  const maxAttempts = opts.maxAttempts ?? (plat === 'win32' ? delays.length + 1 : 2);
  let lastErr: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      await fsp.rename(src, dst);
      return;
    } catch (err) {
      lastErr = err;
      if (attempt >= maxAttempts || !RETRYABLE_FS_CODES.has(getErrnoCode(err))) {
        throw err;
      }
      await delay(delays[Math.min(attempt - 1, delays.length - 1)]);
    }
  }
  throw lastErr;
}

/**
 * Async recursive remove with Windows exponential backoff (250->500->1000->2000ms) on transient lock codes
 * and safe owner-permission relaxation on `EACCES`/`EPERM` (skipping symlinks).
 */
export async function rmWithRetry(
  target: string,
  rmOpts: fs.RmOptions = { recursive: true, force: true },
  opts: FsRetryOptions = {},
): Promise<void> {
  const plat = opts.platform ?? process.platform;
  const delays = plat === 'win32' ? WIN_RM_BACKOFF_MS : [opts.baseDelayMs ?? 25];
  const maxAttempts = opts.maxAttempts ?? (plat === 'win32' ? delays.length + 1 : 2);
  if (rmOpts.recursive) {
    await removeDirViaAtomicTrash(target, {
      platform: plat, skipRename: true, backgroundDrain: false, maxDrainPasses: maxAttempts, baseDelayMs: delays[0],
    });
    return;
  }
  let lastErr: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      await fsp.rm(target, rmOpts);
      return;
    } catch (err) {
      const code = getErrnoCode(err);
      if (code === 'ENOENT') return;
      lastErr = err;
      if (attempt >= maxAttempts || !RETRYABLE_FS_CODES.has(code)) {
        throw err;
      }
      await delay(delays[Math.min(attempt - 1, delays.length - 1)]);
    }
  }
  throw lastErr;
}

/**
 * Pin a single directory component relative to an already pinned parent. On Linux
 * O_PATH also permits opening owner-mode 000 directories for safe permission repair.
 * Keep the handle alive through the last child operation, including all retries.
 * Hosts without procfs revalidate the entire chain and canonical path before use.
 */
interface RemovalDirectory {
  path: string;
  mode?: number;
  canonical?: Buffer | string;
  check(): Promise<void>;
  close(): Promise<void>;
}

/** Windows realpath is case-insensitive and may differ by an extended prefix
 * or by 8.3 aliases. Compare a normalized key while retaining realpath's
 * symlink/junction resolution for the security check. */
function windowsPathKey(raw: string): string {
  let value = raw.replace(/\//g, '\\');
  value = value.replace(/^\\\\\?\\UNC\\/i, '\\\\').replace(/^\\\\\?\\/i, '');
  value = path.win32.normalize(value);
  if (/^[a-z]:/.test(value)) value = value[0]!.toUpperCase() + value.slice(1);
  return value.toLowerCase();
}

async function openRemovalDirectory(
  target: string,
  parent?: RemovalDirectory,
  platform: NodeJS.Platform = process.platform,
  ops: Pick<AtomicTrashFsOps, 'lstat'> = DEFAULT_TRASH_FS_OPS,
): Promise<RemovalDirectory> {
  const nativePath = ops === POSIX_BYTE_OPS ? asBytes(target) : target;
  if (process.platform === 'linux' && platform !== 'win32') {
    if (!parent && !fs.existsSync('/proc/self/fd')) throw new Error('Cannot pin removal directory without procfs');
    const flags = fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW | 0o10000000; // Linux O_PATH
    const handle = await fsp.open(nativePath, flags);
    return {
      path: `/proc/self/fd/${handle.fd}`,
      check: async () => {},
      close: () => handle.close(),
    };
  }

  // Portable path fallback. The configured parent of the removal root is trusted.
  const changed = () => Object.assign(new Error('Removal directory changed'), { code: 'ENOTDIR' });
  // Derive the expected path from the original root, never from a newly
  // resolved ancestor. An injected virtual filesystem has no native inode.
  await parent?.check();
  const first = await ops.lstat(target);
  if (first.isSymbolicLink?.() || !first.isDirectory()) throw changed();
  const bytes = (p: string) => ops === POSIX_BYTE_OPS ? asBytes(p) : Buffer.from(p);
  let canonical: Buffer | string | undefined;
  if ('ino' in first) {
    const resolved = await fsp.realpath(nativePath, { encoding: 'buffer' });
    canonical = platform === 'win32' ? windowsPathKey(resolved.toString()) : resolved;
  }
  const check = async () => {
    await parent?.check();
    const st = await ops.lstat(target);
    if (st.isSymbolicLink?.() || !st.isDirectory()) throw changed();
    if (canonical) {
      const resolved = await fsp.realpath(nativePath, { encoding: 'buffer' });
      const actual = platform === 'win32' ? windowsPathKey(resolved.toString()) : resolved;
      if (typeof actual === 'string') {
        if (typeof canonical !== 'string' || actual !== canonical) throw changed();
      } else if (typeof canonical === 'string' || !actual.equals(canonical)) {
        throw changed();
      }
    }
  };
  // A complete realpath above validates the full ancestor chain once. Virtual
  // adapters have no inode/realpath, so retain their lstat-based validation.
  if (!canonical) await check();
  return { path: target, canonical, check, close: async () => {} };
}

// Lossless byte-to-codepoint mapping for POSIX readdir names. The walker only
// splits on ASCII '/', and converts back to bytes at each syscall boundary.
const asBytes = (p: string): Buffer => Buffer.from(p, 'latin1');
const POSIX_BYTE_OPS: AtomicTrashFsOps = {
  ...DEFAULT_TRASH_FS_OPS,
  lstat: p => fsp.lstat(asBytes(p)),
  readdir: async p => (await fsp.readdir(asBytes(p), { withFileTypes: true, encoding: 'buffer' }))
    .map(entry => ({
      name: entry.name.toString('latin1'),
      isDirectory: () => entry.isDirectory(),
      isSymbolicLink: () => entry.isSymbolicLink(),
    })),
  unlink: p => fsp.unlink(asBytes(p)),
  rmdir: p => fsp.rmdir(asBytes(p)),
  chmod: (p, mode) => fsp.chmod(asBytes(p), mode),
};

async function runSingleDrainPass(
  rootPath: string,
  ops: AtomicTrashFsOps,
  pathApi: typeof path.posix | typeof path.win32,
  platform: NodeJS.Platform,
  yieldEvery: number,
  counters: { removedEntries: number; retriedErrors: number; opsSinceYield: number },
  onSymlink?: (relativePath: string) => void,
): Promise<{ retryableError: unknown | null }> {
  let lastRetryable: unknown | null = null;
  const handleError = (err: unknown): void => {
    const code = getErrnoCode(err);
    if (code === 'ENOENT') return;
    // A directory may have become a link. Retry from the root with a fresh lstat.
    if (!RETRYABLE_FS_CODES.has(code) && !['ENOTDIR', 'ELOOP', 'EISDIR'].includes(code)) throw err;
    counters.retriedErrors += 1;
    if (!lastRetryable || code !== 'ENOTEMPTY') lastRetryable = err;
  };

  const relax = async (dir: RemovalDirectory): Promise<void> => {
    if (!ops.chmod) return;
    const perms = (dir.mode ?? 0) & 0o7777;
    if ((perms & 0o700) === 0o700) return;
    await dir.check();
    await ops.chmod(dir.path, perms | 0o700).catch(() => {});
  };

  const removeLeaf = async (
    target: string, relative: string, link: boolean, parent?: RemovalDirectory, mode?: number,
  ): Promise<void> => {
    await parent?.check();
    try {
      await ops.unlink(target);
    } catch (err) {
      const code = getErrnoCode(err);
      if (platform === 'win32' && link && ['EPERM', 'EACCES', 'EISDIR'].includes(code)) {
        await parent?.check();
        await ops.rmdir(target); // NTFS junction
      } else if (code === 'EPERM' || code === 'EACCES') {
        if (parent) await relax(parent);
        // POSIX unlink only needs write permission on the parent. Never chmod
        // a replaceable leaf on the real POSIX filesystem.
        if (!link && mode !== undefined && !(mode & 0o200)) {
          await parent?.check();
          const fresh = await ops.lstat(target);
          if ((platform === 'win32' || !('ino' in fresh)) && !fresh.isSymbolicLink?.() && !fresh.isDirectory()) {
            await parent?.check();
            await ops.chmod?.(target, 0o666).catch(() => {});
          }
        } else if (code === 'EPERM') {
          throw err;
        }
        await parent?.check();
        await ops.unlink(target);
      } else {
        throw err;
      }
    }
    counters.removedEntries++;
    if (link && relative) onSymlink?.(ops === POSIX_BYTE_OPS ? asBytes(relative).toString() : relative);
  };

  const removeEntry = async (target: string, relative: string, parent?: RemovalDirectory): Promise<void> => {
    try {
      await parent?.check();
      const st = await ops.lstat(target);
      if (st.isSymbolicLink?.() || !st.isDirectory()) {
        await removeLeaf(target, relative, !!st.isSymbolicLink?.(), parent, st.mode);
        return;
      }

      const dir = await openRemovalDirectory(target, parent, platform, ops);
      try {
        dir.mode = st.mode;
        if (st.mode !== undefined) await relax(dir);
        await dir.check();
        const entries = await ops.readdir(dir.path);
        // Never let pending unlinks outlive the parent fd, even on fatal errors.
        const leaves: Array<() => Promise<void>> = [];
        const flush = async () => {
          if (!leaves.length) return;
          const results = await Promise.allSettled(leaves.splice(0).map(run => run()));
          for (const result of results) if (result.status === 'rejected') handleError(result.reason);
        };
        for (const child of entries) {
          const p = pathApi.join(dir.path, child.name);
          const rel = relative ? `${relative}/${child.name}` : child.name;
          if (ops === POSIX_BYTE_OPS && !child.isDirectory()) {
            // unlink never follows the final component, even with stale d_type.
            leaves.push(() => removeLeaf(p, rel, child.isSymbolicLink(), dir));
            if (leaves.length >= Math.min(32, yieldEvery)) await flush();
          } else {
            await flush();
            await removeEntry(p, rel, dir);
          }
          if (++counters.opsSinceYield >= yieldEvery) {
            counters.opsSinceYield = 0;
            await yieldToEventLoop();
          }
        }
        await flush();
      } finally {
        await dir.close();
      }
      await parent?.check();
      await ops.rmdir(target);
      counters.removedEntries++;
    } catch (err) {
      handleError(err);
    }
  };

  await removeEntry(ops === POSIX_BYTE_OPS ? Buffer.from(rootPath).toString('latin1') : rootPath, '');
  return { retryableError: lastRetryable };
}

async function drainTreeWithWholePassRetry(
  rootPath: string,
  ops: AtomicTrashFsOps,
  pathApi: typeof path.posix | typeof path.win32,
  platform: NodeJS.Platform,
  opts: {
    maxPasses: number;
    baseDelayMs: number;
    maxDelayMs: number;
    yieldEvery: number;
    backgroundDrain: boolean;
    onSymlink?: (relativePath: string) => void;
    onDrainError?: (err: unknown, trashedPath: string) => void;
  },
): Promise<AtomicTrashDrainStats> {
  const counters = { removedEntries: 0, retriedErrors: 0, opsSinceYield: 0 };
  let lastErr: unknown = null;
  let currentPass = 0;

  try {
    for (let pass = 1; pass <= opts.maxPasses; pass += 1) {
      currentPass = pass;
      const { retryableError } = await runSingleDrainPass(
        rootPath,
        ops,
        pathApi,
        platform,
        opts.yieldEvery,
        counters,
        opts.onSymlink,
      );
      if (!retryableError) {
        return {
          passes: pass,
          removedEntries: counters.removedEntries,
          retriedErrors: counters.retriedErrors,
          completed: true,
        };
      }
      lastErr = retryableError;
      if (pass < opts.maxPasses) {
        const backoffMs = Math.min(opts.maxDelayMs, opts.baseDelayMs * 2 ** (pass - 1));
        await delay(backoffMs);
      }
    }
  } catch (fatalErr) {
    if (opts.backgroundDrain) {
      opts.onDrainError?.(fatalErr, rootPath);
      return {
        passes: Math.max(1, currentPass),
        removedEntries: counters.removedEntries,
        retriedErrors: counters.retriedErrors,
        completed: false,
      };
    }
    throw fatalErr;
  }

  if (opts.backgroundDrain) {
    opts.onDrainError?.(lastErr, rootPath);
    return {
      passes: opts.maxPasses,
      removedEntries: counters.removedEntries,
      retriedErrors: counters.retriedErrors,
      completed: false,
    };
  }
  throw lastErr;
}

/**
 * Removes a directory (or file) via atomic rename to a sibling `.leaf-trash-<uuid>` path
 * followed by whole-pass exponential-backoff async drain with bounded background
 * concurrency and Windows `\\?\` extended-length path normalization.
 *
 * Because the rename immediately frees the original path on the same volume, callers can
 * recreate the target path immediately while large trees drain asynchronously out-of-band.
 * If atomic rename fails (`!renamed`), in-place drain is awaited synchronously so `targetDir`
 * is never left behind while callers recreate it.
 */
export async function removeDirViaAtomicTrash(
  targetDir: string,
  opts: AtomicTrashRemoveOptions = {},
): Promise<AtomicTrashRemoveResult> {
  const plat = opts.platform ?? process.platform;
  const hasCustomFsOps = Boolean(opts.fsOps);
  const fsPlat = hasCustomFsOps ? plat : process.platform;
  const pathApi = fsPlat === 'win32' ? path.win32 : path.posix;
  const ops: AtomicTrashFsOps = {
    ...DEFAULT_TRASH_FS_OPS,
    ...opts.fsOps,
  };

  if (isDangerousRootPath(targetDir, plat)) {
    throw new Error(`Refusing to remove filesystem root path: ${targetDir}`);
  }

  const normalizedTarget =
    fsPlat === 'win32'
      ? toWindowsExtendedPath(targetDir, 'win32')
      : path.resolve(targetDir);

  const trashPrefix = opts.trashPrefix ?? DEFAULT_TRASH_PREFIX;
  const parentDir = pathApi.dirname(normalizedTarget);
  const trashCandidate = pathApi.join(parentDir, `${trashPrefix}${crypto.randomUUID()}`);
  const maxRenameAttempts = Math.max(1, opts.maxRenameAttempts ?? (plat === 'win32' ? 6 : 4));
  const baseDelayMs = Math.max(5, opts.baseDelayMs ?? (plat === 'win32' ? 50 : 25));
  const maxDelayMs = Math.max(baseDelayMs, opts.maxDelayMs ?? 2_000);
  const maxDrainPasses = Math.max(1, opts.maxDrainPasses ?? 6);
  const yieldEvery = Math.max(1, opts.yieldEveryEntries ?? 32);
  const backgroundDrain = opts.backgroundDrain ?? true;

  const skipRename = opts.skipRename === true;

  let renamed = false;
  if (!skipRename) {
    for (let attempt = 1; attempt <= maxRenameAttempts; attempt += 1) {
      try {
        await ops.rename(normalizedTarget, trashCandidate);
        renamed = true;
        break;
      } catch (err) {
        const code = getErrnoCode(err);
        if (code === 'ENOENT') {
          return {
            existed: false,
            renamed: false,
            trashedPath: null,
            drainPromise: Promise.resolve({
              passes: 0,
              removedEntries: 0,
              retriedErrors: 0,
              completed: true,
            }),
          };
        }
        if (code === 'EXDEV') {
          // Cross-device rename not possible; fall back to synchronous in-place whole-pass retry removal.
          break;
        }
        if (!RETRYABLE_FS_CODES.has(code)) {
          throw err;
        }
        if (attempt < maxRenameAttempts) {
          const backoffMs = Math.min(maxDelayMs, baseDelayMs * 2 ** (attempt - 1));
          await delay(backoffMs);
        }
      }
    }
  }

  const drainTarget = renamed ? trashCandidate : normalizedTarget;
  const drainOps = !hasCustomFsOps && fsPlat !== 'win32' ? POSIX_BYTE_OPS : ops;
  const runDrain = (isBackground: boolean) =>
    drainTreeWithWholePassRetry(drainTarget, drainOps, pathApi, fsPlat, {
      maxPasses: maxDrainPasses,
      baseDelayMs,
      maxDelayMs,
      yieldEvery,
      backgroundDrain: isBackground,
      onSymlink: opts.onSymlink,
      onDrainError: opts.onDrainError,
    });

  if (backgroundDrain && renamed) {
    const executeBackgroundDrain = async (): Promise<AtomicTrashDrainStats> => {
      if (!hasCustomFsOps && opts.beforeBackgroundDrain) {
        await opts.beforeBackgroundDrain().catch(() => {});
      }
      return withBackgroundDrainSlot(!hasCustomFsOps, () => runDrain(true));
    };

    if (opts.lazyDrain) {
      let started = false;
      let resolveStart!: () => void;
      const startGate = new Promise<void>((resolve) => {
        resolveStart = resolve;
      });
      let fallbackTimer: ReturnType<typeof setTimeout> | undefined;
      const startDrain = (): void => {
        if (started) return;
        started = true;
        lazyPendingStarters.delete(startDrain);
        if (fallbackTimer !== undefined) {
          clearTimeout(fallbackTimer);
          fallbackTimer = undefined;
        }
        resolveStart();
      };
      lazyPendingStarters.add(startDrain);
      fallbackTimer = setTimeout(startDrain, 1_000);
      fallbackTimer.unref?.();
      const drainPromise = trackBackgroundTrashDrain(
        startGate.then(() => executeBackgroundDrain()),
      );
      return {
        existed: true,
        renamed: true,
        trashedPath: trashCandidate,
        drainPromise,
        startDrain,
      };
    }

    const drainPromise = trackBackgroundTrashDrain(
      yieldToEventLoop().then(() => executeBackgroundDrain()),
    );
    return {
      existed: true,
      renamed: true,
      trashedPath: trashCandidate,
      drainPromise,
    };
  }

  const stats = await runDrain(false);
  return {
    existed: true,
    renamed,
    trashedPath: renamed ? trashCandidate : null,
    drainPromise: Promise.resolve(stats),
  };
}

removeDirViaAtomicTrash.openDirectory = openRemovalDirectory;
removeDirViaAtomicTrash.flushPending = flushPendingAtomicTrashDrains;
removeDirViaAtomicTrash.getPendingCount = (): number =>
  pendingBackgroundTrashDrains.size + lazyPendingStarters.size;
