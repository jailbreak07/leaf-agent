// Unified vendor-neutral HOME seeder supporting inherit, persistent, and ephemeral modes.
// Reuses packages/platform/src/fs-retry.ts and process-tree.ts; zero hardcoded vendor paths or ports.

import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  isNonInteractivePagerValue,
  isZombieState,
  readProcessIdentity,
  reapExitedProcessGroup,
  reapProcessTree,
  renameWithRetry,
  resolveProjectedRealpath,
  rmWithRetry,
  verifyProcessIdentity,
  withFileLock,
  withFsRetrySync,
} from '../../../platform/src/index.ts';
import { extractFsErrnoCode } from './credential-errors.ts';
import {
  captureSlotCredentialTurn,
  resolveCredentialSyncPaths,
  validateRelativeCredentialPath,
  withSlotCredentialLock,
} from './credential-lock.ts';
import {
  CredentialWritebackError,
  credentialWritebackResultFromError,
  createCredentialWritebackFailure,
  hasFatalWritebackErrors,
  type CredentialWritebackFailure,
  type WritebackSlotCredentialsResult,
} from './credential-writeback.ts';
import type { HomeIsolationOptions } from '../contracts/driver.ts';
import {
  AGY_LEAF_RULES_OVERRIDE_BLOCK,
  AGY_LOGIN_FILES,
  applyAgyHomeEnv,
  ensureAgyIsolatedHomeConfig,
  hasIsolatedGeminiDirSync,
  isHostHomeDirectory,
  mergeAgyAgentsRulesContent,
} from './agy-home-policy.ts';
import {
  acquirePersistentHomeLease,
  ensureOwnedPrivateDir,
  isStrictlyInsideRoot,
  releasePersistentHomeLease,
  resolvePersistentDelegateHomeRoot,
  sanitizePersistentHomeSegment,
  withPersistentHomeLock,
} from './persistent-home-gc.ts';

export * from './agy-home-policy.ts';
export {
  DEFAULT_MAX_LEASE_AGE_MS,
  DEFAULT_PERSISTENT_DELEGATE_HOME_MAX_BYTES,
  DEFAULT_PERSISTENT_DELEGATE_HOME_TTL_MS,
  GC_QUARANTINE_PREFIX,
  PERSISTENT_HOME_LOCK_FILE_NAME,
  PERSISTENT_HOME_MARKER_DIRS,
  PERSISTENT_LEASES_ROOT_DIR_NAME,
  acquirePersistentHomeLease,
  cleanupActorLeaseDir,
  cleanupOrphanQuarantines,
  evictActorPersistentHomes,
  hasLiveActiveLease,
  isOwnedProcessAlive,
  isStrictlyInsideRoot,
  makeQuarantinePath,
  markQuarantineInFlight,
  releasePersistentHomeLease,
  removeQuarantinedPath,
  resolvePersistentDelegateHomeRoot,
  resolvePersistentDelegateHomeMaxBytes,
  resolvePersistentDelegateHomeTtlMs,
  resolvePersistentHomePath,
  sanitizePersistentHomeSegment,
  sweepStalePersistentHomes,
  withPersistentHomeRootLock,
  type EvictActorPersistentHomesOptions,
  type EvictActorPersistentHomesReport,
  type PersistentHomePathInfo,
  type PersistentHomeLeaseRecord,
  type SweepStalePersistentHomesOptions,
  type SweepStalePersistentHomesReport,
} from './persistent-home-gc.ts';

export const DEFAULT_SEED_SKIP_DIRS: ReadonlySet<string> = new Set([
  'cache',
  'caches',
  'logs',
  'log',
  'tmp',
  'temp',
  'sessions',
  'transcripts',
  'history',
  'conversations',
  'brain',
  'implicit',
  'annotations',
  'crashes',
  'presence',
  'bin',
  'builtin',
  'node_modules',
  '.git',
  '.leaf-active-leases',
]);

export const DEFAULT_SEED_REFRESH_CREDENTIAL_PATTERNS: readonly RegExp[] = [
  /(?:^|\/)(?:auth|oauth|cred|credentials|token|tokens|account|accounts)[^/]*\.(?:json|toml|yaml|yml|pb|txt)$/i,
  /(?:^|\/)antigravity-oauth-token(?:-unified)?$/i,
  /(?:^|\/)\.credentials\.json$/i,
  /(?:^|\/)google_accounts\.json$/i,
  /(?:^|\/)oauth_creds\.json$/i,
];

/**
 * Control-plane managed config files (e.g. Codex `.codex/config.toml` / `config.toml`) that are
 * refreshed atomically alongside credentials whenever `refreshCredentials: true` is enabled,
 * preventing stale account/slot configs from persisting across re-login or seed updates.
 */
export const DEFAULT_SEED_REFRESH_CONFIG_PATTERNS: readonly RegExp[] = [
  /(?:^|\/)config\.toml$/i,
];

export const DEFAULT_SEED_SKIP_FILE_PATTERNS: readonly RegExp[] = [
  /\.lock$/i,
  /\.pid$/i,
  /\.sock$/i,
  /-wal$/i,
  /-shm$/i,
  /^\.leaf-home-generation$/i,
  /^conversation_summaries\.db/i,
  /^jetbox_summaries_proto\.pb$/i,
  /^jetski_state\.pbtxt$/i,
  /^history\.jsonl$/i,
  /^last_conversations\.json$/i,
];

const SHARED_CODEX_PLUGINS_REL_PATH = '.codex/plugins';
const SHARED_STATIC_CACHE_DIR_NAME = '.shared-static';
const DISPOSABLE_HOME_REL_PATHS = Object.freeze([
  '.npm',
  '.cache',
  '.codex/cache',
  '.codex/tmp',
  '.codex/temp',
  '.codex/crash',
  '.codex/crashes',
  '.gemini/antigravity-cli/crash',
  '.gemini/antigravity-cli/crashes',
  'tmp',
  'temp',
  'crash',
  'crashes',
]);

export interface SweepStaleEphemeralHomesOptions {
  readonly roots?: readonly string[];
  readonly prefix?: string;
  readonly minAgeMs?: number;
  readonly nowMs?: number;
}

export interface SweepStaleEphemeralHomesReport {
  readonly removed: number;
  readonly errors: number;
}

export interface ResolveEphemeralHomeRootOptions {
  /**
   * When `true`, skips Linux `/dev/shm` tmpfs and prefers writable `<LEAF_DATA_DIR>/ephemeral-homes`
   * (falling back to per-UID `os.tmpdir()/leaf-ephemeral-homes-<uid>`).
   * Required for runtimes whose Linux sandbox isolates `/dev/shm` (e.g. Codex 0.179+).
   */
  readonly avoidDevShm?: boolean;
}

/**
 * Resolves the parent directory for ephemeral seeded worker homes.
 * Honors `LEAF_EPHEMERAL_HOME_ROOT`; otherwise prefers per-UID tmpfs under `/dev/shm` on Linux
 * (avoiding NVMe/SSD wear and `/tmp` restrictions such as Codex 0.179+ helper-binary PATH aliases)
 * unless `opts.avoidDevShm` is set, then writable `<LEAF_DATA_DIR>/ephemeral-homes`, falling back
 * to per-UID `os.tmpdir()/leaf-ephemeral-homes-<uid>`.
 */
export function resolveEphemeralHomeRoot(
  env: NodeJS.ProcessEnv = process.env,
  opts?: ResolveEphemeralHomeRootOptions,
): string {
  const configured = env.LEAF_EPHEMERAL_HOME_ROOT?.trim();
  if (configured) return path.resolve(configured);
  const uid = typeof process.getuid === 'function' ? String(process.getuid()) : 'default';
  if (process.platform === 'linux' && !opts?.avoidDevShm) {
    try {
      fs.accessSync('/dev/shm', fs.constants.W_OK | fs.constants.X_OK);
      return path.join('/dev/shm', `leaf-ephemeral-homes-${uid}`);
    } catch {
      // /dev/shm unavailable or read-only; fall through to LEAF_DATA_DIR / per-UID tmpdir.
    }
  }
  const dataDir = env.LEAF_DATA_DIR?.trim();
  if (dataDir) {
    const resolvedData = path.resolve(dataDir);
    const candidate = path.join(resolvedData, 'ephemeral-homes');
    try {
      const probe = fs.existsSync(candidate) ? candidate : resolvedData;
      fs.accessSync(probe, fs.constants.W_OK | fs.constants.X_OK);
      return candidate;
    } catch {
      // Data dir not writable by this service user; fall back to per-UID tmpdir.
    }
  }
  return path.join(os.tmpdir(), `leaf-ephemeral-homes-${uid}`);
}

/**
 * Best-effort creates a provider config directory (e.g. `CODEX_HOME = <home>/.codex`) with mode `0700`
 * when `dirPath` is an absolute path and its immediate parent directory already exists and is a real directory.
 * Avoids Codex 0.179+ startup warnings ("CODEX_HOME points to ..., but that path does not exist")
 * without creating stray directory trees for relative or synthetic test paths whose parent does not exist.
 */
export function ensureProviderConfigDirBestEffort(dirPath: string | null | undefined): void {
  const trimmed = typeof dirPath === 'string' ? dirPath.trim() : '';
  if (!trimmed || trimmed.includes('\0') || !path.isAbsolute(trimmed)) return;
  const resolved = path.resolve(trimmed);
  try {
    const existing = fs.lstatSync(resolved);
    if (existing.isSymbolicLink() || existing.isDirectory()) return;
    return;
  } catch (err) {
    if ((err as NodeJS.ErrnoException | null)?.code !== 'ENOENT') return;
  }
  const parent = path.dirname(resolved);
  if (!parent || parent === resolved) return;
  try {
    const parentStat = fs.lstatSync(parent);
    if (!parentStat.isDirectory()) return;
    fs.mkdirSync(resolved, { recursive: false, mode: 0o700 });
  } catch {
    // Best-effort: ignore EEXIST races, read-only parents, or synthetic test paths.
  }
}

/**
 * Best-effort startup sweep of stale ephemeral worker home directories (e.g. `leaf-wh-*`)
 * owned by the current UID that were orphaned by prior crashes. Never follows symlinks.
 */
export async function sweepStaleEphemeralHomes(
  opts: SweepStaleEphemeralHomesOptions = {},
): Promise<SweepStaleEphemeralHomesReport> {
  const prefix = opts.prefix ?? 'leaf-wh-';
  const minAgeMs = Math.max(0, opts.minAgeMs ?? 5 * 60_000);
  const nowMs = opts.nowMs ?? Date.now();
  const myUid = typeof process.getuid === 'function' ? process.getuid() : null;
  const uidSeg = myUid !== null ? String(myUid) : 'default';
  const defaultRoots = [
    resolveEphemeralHomeRoot(),
    resolveEphemeralHomeRoot(process.env, { avoidDevShm: true }),
    path.join(os.tmpdir(), `leaf-ephemeral-homes-${uidSeg}`),
    os.tmpdir(),
  ];
  const roots = [...new Set((opts.roots ?? defaultRoots).map((r) => path.resolve(r)))];
  let removed = 0;
  let errors = 0;

  for (const root of roots) {
    let entries: fs.Dirent[];
    try {
      entries = await fsp.readdir(root, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.name.startsWith(prefix) || entry.isSymbolicLink() || !entry.isDirectory()) continue;
      const fullPath = path.join(root, entry.name);
      try {
        const st = await fsp.lstat(fullPath);
        if (!st.isDirectory() || st.isSymbolicLink()) continue;
        if (myUid !== null && st.uid !== myUid) continue;
        if (nowMs - st.mtimeMs < minAgeMs) continue;
        await rmWithRetry(fullPath, { recursive: true, force: true });
        removed += 1;
      } catch {
        errors += 1;
      }
    }
  }
  return { removed, errors };
}

/**
 * Removes disposable CLI caches after a persistent turn exits. Conversation/session state,
 * credential files, and provider databases are intentionally outside this allowlist.
 */
export async function purgeDisposableHomeCaches(homeDir: string): Promise<number> {
  const resolved = path.resolve(homeDir);
  let realHome: string;
  try {
    const st = await fsp.lstat(resolved);
    if (st.isSymbolicLink() || !st.isDirectory()) return 0;
    realHome = await fsp.realpath(resolved);
  } catch {
    return 0;
  }
  let removed = 0;
  for (const rel of DISPOSABLE_HOME_REL_PATHS) {
    const candidate = path.join(realHome, ...rel.split('/'));
    try {
      const st = await fsp.lstat(candidate);
      if (st.isSymbolicLink()) {
        await fsp.unlink(candidate);
        removed += 1;
        continue;
      }
      if (!st.isDirectory() && !st.isFile()) continue;
      const realCandidate = await fsp.realpath(candidate);
      if (!isStrictlyInsideRoot(realCandidate, realHome)) continue;
      await rmWithRetry(realCandidate, { recursive: st.isDirectory(), force: true });
      removed += 1;
    } catch (err) {
      if ((err as NodeJS.ErrnoException | null)?.code !== 'ENOENT') {
        // Cache pruning is best effort. A read-only cache must never make a completed turn fail.
      }
    }
  }
  return removed;
}

async function writePersistentHomeGeneration(homeDir: string, leaseFilePath: string | null): Promise<void> {
  if (!leaseFilePath) return;
  const marker = path.join(homeDir, '.leaf-home-generation');
  try {
    const existing = await fsp.lstat(marker);
    if (existing.isSymbolicLink() || !existing.isFile()) throw new Error('Refusing non-file persistent home generation marker');
  } catch (err) {
    if ((err as NodeJS.ErrnoException | null)?.code !== 'ENOENT') throw err;
  }
  const generation = path.basename(leaseFilePath, '.lease');
  const temp = `${marker}.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
  try {
    await fsp.writeFile(temp, `${generation}\n`, { mode: 0o600, flag: 'wx' });
    await renameWithRetry(temp, marker);
  } catch (err) {
    await rmWithRetry(temp, { force: true }).catch(() => {});
    throw err;
  }
}

async function fingerprintStaticDirectory(sourceDir: string): Promise<string> {
  const hash = crypto.createHash('sha256');
  const walk = async (dir: string, relPrefix: string): Promise<void> => {
    const entries = await fsp.readdir(dir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        hash.update(`d:${rel}\0`);
        await walk(full, rel);
      } else if (entry.isFile()) {
        const st = await fsp.lstat(full);
        hash.update(`f:${rel}:${st.size}:${Math.floor(st.mtimeMs)}\0`);
      }
    }
  };
  await walk(sourceDir, '');
  return hash.digest('hex').slice(0, 32);
}

async function copyStaticDirectoryReadOnly(sourceDir: string, targetDir: string): Promise<void> {
  await fsp.mkdir(targetDir, { recursive: true, mode: 0o700 });
  const entries = await fsp.readdir(sourceDir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const src = path.join(sourceDir, entry.name);
    const dst = path.join(targetDir, entry.name);
    if (entry.isDirectory()) {
      await copyStaticDirectoryReadOnly(src, dst);
      await fsp.chmod(dst, 0o700).catch(() => {});
    } else if (entry.isFile()) {
      await fsp.copyFile(src, dst);
      await fsp.chmod(dst, 0o444).catch(() => {});
    }
  }
  await fsp.chmod(targetDir, 0o700).catch(() => {});
}

async function ensureSharedCodexPlugins(sourceDir: string, sharedRoot: string): Promise<string> {
  const realSource = await fsp.realpath(sourceDir);
  const fingerprint = await fingerprintStaticDirectory(realSource);
  const cacheRoot = await ensureOwnedPrivateDir(path.join(path.resolve(sharedRoot), SHARED_STATIC_CACHE_DIR_NAME));
  const cacheDir = path.join(cacheRoot, `codex-plugins-${fingerprint}`);
  const lockPath = path.join(cacheRoot, '.codex-plugins.lock');
  await withFileLock(lockPath, async () => {
    try {
      const marker = await fsp.lstat(path.join(cacheDir, '.leaf-static-ready'));
      if (marker.isFile()) return;
    } catch {
      // Build the cache below.
    }
    const tempDir = `${cacheDir}.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
    await rmWithRetry(tempDir, { recursive: true, force: true }).catch(() => {});
    try {
      await copyStaticDirectoryReadOnly(realSource, tempDir);
      await fsp.chmod(tempDir, 0o700).catch(() => {});
      await fsp.writeFile(path.join(tempDir, '.leaf-static-ready'), '1\n', { mode: 0o400, flag: 'wx' });
      await fsp.chmod(tempDir, 0o700).catch(() => {});
      await renameWithRetry(tempDir, cacheDir);
    } catch (err) {
      await rmWithRetry(tempDir, { recursive: true, force: true }).catch(() => {});
      // Another process may have completed the same fingerprint between the checks.
      try {
        const marker = await fsp.lstat(path.join(cacheDir, '.leaf-static-ready'));
        if (!marker.isFile()) throw err;
      } catch {
        throw err;
      }
    }
  }, { mode: 0o600 });
  return cacheDir;
}

async function linkStaticDirectoryIntoHome(sourceDir: string, targetDir: string): Promise<number> {
  try {
    const existing = await fsp.lstat(targetDir);
    if (existing.isSymbolicLink() || !existing.isDirectory()) return 0;
    if ((await fsp.readdir(targetDir)).length > 0) return 0;
  } catch (err) {
    if ((err as NodeJS.ErrnoException | null)?.code !== 'ENOENT') return 0;
    await fsp.mkdir(targetDir, { recursive: true, mode: 0o700 });
  }
  let linked = 0;
  const walk = async (src: string, dst: string): Promise<void> => {
    const entries = await fsp.readdir(src, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name === '.leaf-static-ready' || entry.isSymbolicLink()) continue;
      const srcEntry = path.join(src, entry.name);
      const dstEntry = path.join(dst, entry.name);
      if (entry.isDirectory()) {
        // Keep the destination writable while hard-linking. Individual shared files are
        // read-only, while writable directories allow a provider to replace a plugin safely.
        await fsp.mkdir(dstEntry, { recursive: true, mode: 0o700 });
        await walk(srcEntry, dstEntry);
        await fsp.chmod(dstEntry, 0o700).catch(() => {});
      } else if (entry.isFile()) {
        try {
          await fsp.link(srcEntry, dstEntry);
        } catch (err) {
          const code = (err as NodeJS.ErrnoException | null)?.code;
          if (code !== 'EXDEV' && code !== 'EPERM' && code !== 'EOPNOTSUPP') throw err;
          await fsp.copyFile(srcEntry, dstEntry);
        }
        await fsp.chmod(dstEntry, 0o444).catch(() => {});
        linked += 1;
      }
    }
  };
  await walk(sourceDir, targetDir);
  await fsp.chmod(targetDir, 0o700).catch(() => {});
  return linked;
}

export interface HomeSeedOptions extends HomeIsolationOptions {
  readonly baseEnv?: NodeJS.ProcessEnv;
  readonly extraEnv?: Readonly<Record<string, string>>;
  readonly maxDepth?: number;
  readonly ephemeralPrefix?: string;
  readonly seedFsOps?: SeedHomeFsOps;
}

export interface HomeCleanupProcessTarget {
  readonly pid?: number;
  readonly pgid?: number;
  readonly startTime?: string;
  readonly envelopeId?: string;
  readonly detached?: boolean;
  readonly exited?: boolean;
  readonly graceMs?: number;
}

export interface SeededHomeHandle {
  readonly mode: 'inherit' | 'persistent' | 'ephemeral';
  readonly homeDir: string;
  readonly env: NodeJS.ProcessEnv;
  readonly seededFiles: number;
  readonly agyProfileDir?: string;
  /** Last structured credential writeback result, when this HOME was slot-backed. */
  readonly credentialWritebackResult?: WritebackSlotCredentialsResult;
  /** Actionable writeback failure. The ephemeral HOME is retained or quarantined when present. */
  readonly credentialWritebackFailure?: CredentialWritebackFailure;
  /** Location retained after a failed ephemeral writeback, if atomic quarantine succeeded. */
  readonly quarantinedHomeDir?: string;
  /** Mark an externally managed writeback failure before calling cleanup(). */
  readonly retainCredentialWritebackFailure?: (
    result: WritebackSlotCredentialsResult,
    attempts?: number,
  ) => void;
  attachProcess(target: HomeCleanupProcessTarget): void;
  cleanup(target?: HomeCleanupProcessTarget): Promise<void>;
}

export function sanitizeHomeSegment(raw: string | undefined, fallback: string): string {
  const cleaned = (raw ?? '').replace(/[^a-zA-Z0-9._-]/g, '_').replace(/^\.+/, '').slice(0, 48);
  return cleaned || fallback;
}

export function buildIsolatedHomeEnv(
  baseEnv: NodeJS.ProcessEnv,
  homeDir: string,
  extraEnv?: Readonly<Record<string, string>>,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...baseEnv,
    ...(extraEnv ?? {}),
    HOME: homeDir,
    XDG_CONFIG_HOME: path.join(homeDir, '.config'),
    XDG_DATA_HOME: path.join(homeDir, '.local', 'share'),
    XDG_CACHE_HOME: path.join(homeDir, '.cache'),
    XDG_STATE_HOME: path.join(homeDir, '.local', 'state'),
  };
  if (!extraEnv?.CODEX_HOME?.trim()) {
    env.CODEX_HOME = path.join(homeDir, '.codex');
  }
  if (!extraEnv?.CLAUDE_CONFIG_DIR?.trim()) {
    env.CLAUDE_CONFIG_DIR = path.join(homeDir, '.claude');
  }
  if (!extraEnv?.KIMI_CODE_HOME?.trim()) {
    env.KIMI_CODE_HOME = path.join(homeDir, '.kimi-code');
  }
  if (!extraEnv?.OAR_PI_AGENT_DIR?.trim()) {
    delete env.OAR_PI_AGENT_DIR;
    if (!extraEnv?.PI_CODING_AGENT_DIR?.trim()) {
      env.PI_CODING_AGENT_DIR = path.join(homeDir, '.pi', 'agent');
    }
  }
  if (!extraEnv?.OPENCODE_CONFIG_DIR?.trim()) {
    env.OPENCODE_CONFIG_DIR = path.join(homeDir, '.config', 'opencode');
  }
  if (process.platform === 'win32') {
    env.USERPROFILE = homeDir;
  }
  return env;
}

export type SeedHomeFailureKind =
  | 'seed_home_unreadable'
  | 'seed_dir_unreadable'
  | 'seed_credential_unreadable'
  | 'seed_target_unreadable'
  | 'seed_io_error';

export interface SeedHomeDiagnostic {
  readonly kind: SeedHomeFailureKind;
  readonly seedDir: string;
  readonly path: string;
  readonly relPath: string;
  readonly operation: 'stat' | 'readdir' | 'lstat' | 'readFile';
  readonly errnoCode: string;
  readonly isCredential?: boolean;
  readonly message: string;
}

export class SeedHomeError extends Error {
  /** Preserves POSIX errno code (e.g. `EACCES`, `EPERM`, `EIO`) for NodeJS.ErrnoException compatibility. */
  readonly code: string;
  readonly errnoCode: string;
  readonly kind: SeedHomeFailureKind;
  readonly seedDir: string;
  readonly failedPath: string;
  readonly relPath: string;
  readonly diagnostic: SeedHomeDiagnostic;

  constructor(diagnostic: SeedHomeDiagnostic, cause?: unknown) {
    super(
      `Failed to seed HOME (${diagnostic.kind}, ${diagnostic.errnoCode}) at "${diagnostic.path}" during ${diagnostic.operation}: ${diagnostic.message}`,
      cause !== undefined ? { cause } : undefined,
    );
    this.name = 'SeedHomeError';
    this.code = diagnostic.errnoCode;
    this.errnoCode = diagnostic.errnoCode;
    this.kind = diagnostic.kind;
    this.seedDir = diagnostic.seedDir;
    this.failedPath = diagnostic.path;
    this.relPath = diagnostic.relPath;
    this.diagnostic = diagnostic;
  }
}

export interface SeedHomeFsOps {
  readonly statSync?: typeof fs.statSync;
  readonly readdir?: typeof fsp.readdir;
  readonly lstat?: typeof fsp.lstat;
  readonly readFile?: typeof fsp.readFile;
}

const PERMISSION_OR_IO_ERRNOS: ReadonlySet<string> = new Set(['EACCES', 'EPERM', 'EIO']);

function isPermissionOrIoErrno(code: string): boolean {
  return PERMISSION_OR_IO_ERRNOS.has(code);
}

function createSeedHomeError(
  kind: SeedHomeFailureKind,
  seedDir: string,
  targetPath: string,
  relPath: string,
  operation: SeedHomeDiagnostic['operation'],
  errnoCode: string,
  err: unknown,
  isCredential?: boolean,
): SeedHomeError {
  return new SeedHomeError(
    {
      kind: errnoCode === 'EIO' ? 'seed_io_error' : kind,
      seedDir,
      path: targetPath,
      relPath,
      operation,
      errnoCode,
      ...(isCredential !== undefined ? { isCredential } : {}),
      message: err instanceof Error ? err.message : String(err),
    },
    err,
  );
}

const FAILED_WRITEBACK_HOME_PREFIX = '.leaf-writeback-failed-';

/**
 * Atomically moves an ephemeral HOME aside after a credential writeback failure.  A failed
 * writeback must never be followed by recursive deletion because the only refreshed token may
 * still live in that HOME.  Keeping the quarantine on the same filesystem makes this a metadata
 * operation even when the source filesystem is close to full.  If rename itself fails, callers
 * receive `null` and must leave the original HOME in place.
 */
async function quarantineFailedWritebackHome(
  homeDir: string,
  rootDir: string,
  failure: CredentialWritebackFailure,
): Promise<string | null> {
  let root: string;
  try {
    root = await fsp.realpath(rootDir);
  } catch {
    root = path.resolve(rootDir);
  }
  const candidate = path.join(
    root,
    `${FAILED_WRITEBACK_HOME_PREFIX}${process.pid}-${crypto.randomBytes(8).toString('hex')}`,
  );
  try {
    await renameWithRetry(homeDir, candidate);
    try {
      await fsp.chmod(candidate, 0o700);
    } catch {
      // Best-effort permission hardening. The source HOME was already private.
    }
    // Leave a small, secret-free manifest when there is enough space. The credential contents
    // remain untouched if this metadata write fails under ENOSPC.
    try {
      await fsp.writeFile(
        path.join(candidate, 'writeback-failure.json'),
        JSON.stringify({
          code: failure.code,
          attempts: failure.attempts,
          errors: failure.errors,
          createdAt: new Date().toISOString(),
        }, null, 2),
        { mode: 0o600, flag: 'wx' },
      );
    } catch {
      // The quarantined credentials are the durable evidence when the filesystem is full.
    }
    return candidate;
  } catch {
    // Fail closed. Never remove the original HOME when quarantine cannot be made atomic.
    return null;
  }
}

async function sha256FileAsync(
  filePath: string,
  lstatFn: typeof fsp.lstat,
  readFileFn: typeof fsp.readFile,
): Promise<string | null> {
  try {
    const st = await lstatFn(filePath);
    if (st.isSymbolicLink() || !st.isFile()) return null;
    const buf = await readFileFn(filePath);
    return crypto.createHash('sha256').update(buf).digest('hex');
  } catch {
    return null;
  }
}

async function copyFileAtomically(
  seedDir: string,
  src: string,
  dst: string,
  relPath: string,
  allowRefresh: boolean,
  isCredential: boolean,
  lstatFn: typeof fsp.lstat,
  readFileFn: typeof fsp.readFile,
): Promise<boolean> {
  let exists = false;
  try {
    const dstStat = await lstatFn(dst);
    if (dstStat.isSymbolicLink() || !dstStat.isFile()) return false;
    exists = true;
  } catch (err) {
    const code = extractFsErrnoCode(err);
    if (code !== 'ENOENT') {
      if (isPermissionOrIoErrno(code)) {
        throw createSeedHomeError('seed_target_unreadable', seedDir, dst, relPath, 'lstat', code, err, isCredential);
      }
      return false;
    }
  }

  if (exists && !allowRefresh) return false;

  let srcBuf: Buffer;
  let srcOp: 'lstat' | 'readFile' = 'lstat';
  try {
    const srcStat = await lstatFn(src);
    if (srcStat.isSymbolicLink() || !srcStat.isFile()) return false;
    srcOp = 'readFile';
    srcBuf = await readFileFn(src);
  } catch (err) {
    const code = extractFsErrnoCode(err);
    if (code === 'ENOENT') return false;
    if ((code === 'EACCES' || code === 'EPERM') && !isCredential) return false;
    if (isPermissionOrIoErrno(code)) {
      throw createSeedHomeError(
        isCredential ? 'seed_credential_unreadable' : 'seed_home_unreadable',
        seedDir,
        src,
        relPath,
        srcOp,
        code,
        err,
        isCredential,
      );
    }
    throw err;
  }

  if (exists) {
    const srcHash = crypto.createHash('sha256').update(srcBuf).digest('hex');
    const dstHash = await sha256FileAsync(dst, lstatFn, readFileFn);
    if (srcHash === dstHash) return false;
  }

  await fsp.mkdir(path.dirname(dst), { recursive: true, mode: 0o700 });
  const tmp = `${dst}.seed-${process.pid}-${crypto.randomBytes(8).toString('hex')}.tmp`;
  try {
    await fsp.writeFile(tmp, srcBuf, { mode: 0o600, flag: 'wx' });
    try {
      await fsp.chmod(tmp, 0o600);
    } catch {
      // Best-effort permission hardening on platforms that ignore POSIX modes.
    }
    await renameWithRetry(tmp, dst);
    return true;
  } catch (err) {
    await rmWithRetry(tmp, { force: true }).catch(() => {});
    throw err;
  }
}

interface DeferredSeedFile {
  readonly src: string;
  readonly dst: string;
  readonly relPosix: string;
  readonly allowRefresh: boolean;
}

export interface SeedDirectoryOptions {
  readonly maxDepth?: number;
  readonly skipDirs?: readonly string[];
  readonly skipFilePatterns?: readonly RegExp[];
  readonly refreshCredentials?: boolean;
  readonly refreshFilePatterns?: readonly RegExp[];
  readonly fsOps?: SeedHomeFsOps;
  /**
   * @internal When provided, credential files (and any paths in `deferRelPaths`) are recorded
   * here instead of being read/copied during the unlocked recursive walk so the caller can copy
   * them atomically inside `withSlotCredentialLock`.
   */
  readonly deferCredentialsInto?: DeferredSeedFile[];
  readonly deferRelPaths?: ReadonlySet<string>;
  /** Persistent root used to share immutable `.codex/plugins` trees across worker homes. */
  readonly sharedStaticRoot?: string;
}

/**
 * Recursively copies regular files from `seedDir` into `targetDir`.
 * Never overwrites existing non-credential files, never follows symlinks in `seedDir` or `targetDir`,
 * skips transient caches/logs/conversations and lock/WAL/socket files, and fails closed with
 * `SeedHomeError` on permission/IO errors (`EACCES`/`EPERM`/`EIO`) on the seed root, non-skipped
 * seed subdirectories, target paths, or credential files while remaining compatible with missing
 * optional seed directories (`ENOENT`/`ENOTDIR`).
 */
export async function seedHomeDirectory(
  seedDir: string,
  targetDir: string,
  opts: SeedDirectoryOptions = {},
): Promise<number> {
  const maxDepth = Math.max(0, opts.maxDepth ?? 6);
  const statSyncFn = opts.fsOps?.statSync ?? fs.statSync;
  const readdirFn = opts.fsOps?.readdir ?? fsp.readdir;
  const lstatFn = opts.fsOps?.lstat ?? fsp.lstat;
  const readFileFn = opts.fsOps?.readFile ?? fsp.readFile;

  const skipDirs = new Set(DEFAULT_SEED_SKIP_DIRS);
  if (opts.skipDirs) {
    for (const d of opts.skipDirs) skipDirs.add(d.toLowerCase());
  }
  const skipFiles = opts.skipFilePatterns
    ? [...DEFAULT_SEED_SKIP_FILE_PATTERNS, ...opts.skipFilePatterns]
    : DEFAULT_SEED_SKIP_FILE_PATTERNS;
  const credentialPatterns = opts.refreshFilePatterns ?? DEFAULT_SEED_REFRESH_CREDENTIAL_PATTERNS;
  const configPatterns = opts.refreshFilePatterns ? [] : DEFAULT_SEED_REFRESH_CONFIG_PATTERNS;
  const refreshPatterns = opts.refreshCredentials
    ? [...credentialPatterns, ...configPatterns]
    : [];

  const resolvedSeed = path.resolve(seedDir);
  let seedStat: fs.Stats;
  try {
    seedStat = withFsRetrySync(() => statSyncFn(resolvedSeed));
  } catch (err) {
    const code = extractFsErrnoCode(err);
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return 0;
    }
    throw createSeedHomeError('seed_home_unreadable', resolvedSeed, resolvedSeed, '.', 'stat', code, err);
  }
  if (!seedStat.isDirectory()) return 0;

  let rootEntries: fs.Dirent[];
  try {
    rootEntries = await readdirFn(resolvedSeed, { withFileTypes: true });
  } catch (err) {
    const code = extractFsErrnoCode(err);
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return 0;
    }
    throw createSeedHomeError('seed_home_unreadable', resolvedSeed, resolvedSeed, '.', 'readdir', code, err);
  }

  let copied = 0;

  const walk = async (
    srcDir: string,
    dstDir: string,
    relPrefix: string,
    depth: number,
    preloadedEntries?: fs.Dirent[],
  ): Promise<void> => {
    if (depth > maxDepth) return;
    let entries: fs.Dirent[];
    if (preloadedEntries !== undefined) {
      entries = preloadedEntries;
    } else {
      try {
        entries = await readdirFn(srcDir, { withFileTypes: true });
      } catch (err) {
        const code = extractFsErrnoCode(err);
        if (code === 'ENOENT' || code === 'ENOTDIR') {
          return;
        }
        throw createSeedHomeError(
          depth === 0 ? 'seed_home_unreadable' : 'seed_dir_unreadable',
          resolvedSeed,
          srcDir,
          relPrefix || '.',
          'readdir',
          code,
          err,
        );
      }
    }

    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const src = path.join(srcDir, entry.name);
      const dst = path.join(dstDir, entry.name);
      const relPosix = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;

      if (entry.isDirectory()) {
        if (opts.sharedStaticRoot && relPosix === SHARED_CODEX_PLUGINS_REL_PATH) {
          const sharedPlugins = await ensureSharedCodexPlugins(src, opts.sharedStaticRoot);
          await linkStaticDirectoryIntoHome(sharedPlugins, dst);
          continue;
        }
        if (skipDirs.has(entry.name.toLowerCase())) continue;
        try {
          const existingDst = await lstatFn(dst);
          if (existingDst.isSymbolicLink() || !existingDst.isDirectory()) continue;
        } catch (err) {
          const code = extractFsErrnoCode(err);
          if (code !== 'ENOENT') {
            if (isPermissionOrIoErrno(code)) {
              throw createSeedHomeError('seed_target_unreadable', resolvedSeed, dst, relPosix, 'lstat', code, err);
            }
            continue;
          }
          await fsp.mkdir(dst, { recursive: true, mode: 0o700 });
        }
        await walk(src, dst, relPosix, depth + 1);
      } else if (entry.isFile()) {
        if (skipFiles.some((re) => re.test(entry.name))) continue;
        const isCredential =
          credentialPatterns.some((re) => re.test(relPosix)) ||
          Boolean(opts.deferRelPaths?.has(relPosix));
        const allowRefresh = refreshPatterns.some((re) => re.test(relPosix));
        if (isCredential && opts.deferCredentialsInto) {
          opts.deferCredentialsInto.push({ src, dst, relPosix, allowRefresh });
          continue;
        }
        const didCopy = await copyFileAtomically(
          resolvedSeed,
          src,
          dst,
          relPosix,
          allowRefresh,
          isCredential,
          lstatFn,
          readFileFn,
        );
        if (didCopy) copied += 1;
      }
    }
  };

  await fsp.mkdir(targetDir, { recursive: true, mode: 0o700 });
  await walk(resolvedSeed, targetDir, '', 0, rootEntries);
  return copied;
}

const AGY_LOCAL_SYNC_MAX_BYTES = 256 * 1024;

/**
 * One-way local agy profile sync. Copies login files + `mcp_config.json` and merges host
 * `config/AGENTS.md` with Leaf's override block via `mergeAgyAgentsRulesContent`, without ever
 * enumerating arbitrary personal state, hooks, or conversation history.
 */
async function syncLocalAgyLogin(profile: string, homeDir: string): Promise<number> {
  const source = path.join(profile, 'antigravity-cli');
  const target = await ensureOwnedPrivateDir(path.join(homeDir, '.gemini', 'antigravity-cli'));
  if (!isStrictlyInsideRoot(target, homeDir, 2)) throw new Error('Invalid isolated agy login directory');
  const stat = async (file: string) => fsp.lstat(file).catch((err) => {
    if (extractFsErrnoCode(err) !== 'ENOENT') throw err;
    return null;
  });
  for (const dir of [profile, source]) {
    const st = await stat(dir);
    if (st && !st.isDirectory()) throw new Error('Refusing linked or invalid agy login directory');
  }
  let copied = 0;
  for (const name of [...AGY_LOGIN_FILES, 'mcp_config.json']) {
    const src = path.join(source, name);
    const dst = path.join(target, name);
    const srcStat = await stat(src);
    const dstStat = await stat(dst);
    if (dstStat && (!dstStat.isFile() || dstStat.nlink !== 1)) throw new Error('Invalid isolated agy login file');
    if (!srcStat) {
      // Honor host logout / MCP config removal. A keyring-only login can legitimately have no files.
      if (dstStat) await fsp.unlink(dst);
      continue;
    }
    if (!srcStat.isFile() || srcStat.nlink !== 1 || srcStat.size > AGY_LOCAL_SYNC_MAX_BYTES) {
      throw new Error('Refusing linked or invalid agy login file');
    }
    if (await copyFileAtomically(profile, src, dst, name, true, true, fsp.lstat, fsp.readFile)) copied++;
  }

  // Merge host global `config/AGENTS.md` with Leaf's override block (never syncing host `hooks.json`).
  const srcConfigDir = path.join(profile, 'config');
  const srcConfigStat = await stat(srcConfigDir);
  if (srcConfigStat && !srcConfigStat.isDirectory()) {
    throw new Error('Refusing linked or invalid agy config directory');
  }
  const dstConfigDir = await ensureOwnedPrivateDir(path.join(homeDir, '.gemini', 'config'));
  if (!isStrictlyInsideRoot(dstConfigDir, homeDir, 2)) {
    throw new Error('Invalid isolated agy config directory');
  }
  const srcAgents = path.join(srcConfigDir, 'AGENTS.md');
  const dstAgents = path.join(dstConfigDir, 'AGENTS.md');
  const srcAgentsStat = srcConfigStat ? await stat(srcAgents) : null;
  const dstAgentsStat = await stat(dstAgents);
  if (dstAgentsStat && (!dstAgentsStat.isFile() || dstAgentsStat.nlink !== 1)) {
    throw new Error('Invalid isolated agy rules file');
  }
  let nextAgentsContent = `${AGY_LEAF_RULES_OVERRIDE_BLOCK}\n`;
  if (srcAgentsStat) {
    if (!srcAgentsStat.isFile() || srcAgentsStat.nlink !== 1 || srcAgentsStat.size > AGY_LOCAL_SYNC_MAX_BYTES) {
      throw new Error('Refusing linked or invalid agy rules file');
    }
    const rawBuf = await fsp.readFile(srcAgents);
    if (rawBuf.includes(0)) {
      throw new Error('Refusing linked or invalid agy rules file');
    }
    nextAgentsContent = mergeAgyAgentsRulesContent(rawBuf.toString('utf8'));
  }
  let existingAgentsContent: string | null = null;
  if (dstAgentsStat) {
    existingAgentsContent = await fsp.readFile(dstAgents, 'utf8').catch(() => null);
  }
  if (existingAgentsContent !== nextAgentsContent) {
    const tmpAgents = path.join(
      dstConfigDir,
      `.AGENTS.md.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`,
    );
    await fsp.writeFile(tmpAgents, nextAgentsContent, { encoding: 'utf8', mode: 0o600 });
    try {
      await renameWithRetry(tmpAgents, dstAgents);
    } catch (err) {
      await fsp.unlink(tmpAgents).catch(() => {});
      throw err;
    }
    if (srcAgentsStat) copied++;
  }
  return copied;
}

interface AttachedHomeProcessState {
  readonly target: HomeCleanupProcessTarget;
  readonly resolvedPid: number | undefined;
  readonly capturedStartTime: string | undefined;
  readonly leaderExitedAtAttach: boolean;
}

function normalizeOptionalToken(raw: string | undefined): string | undefined {
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  return trimmed.length > 0 ? trimmed : undefined;
}

function captureAttachedHomeProcess(target: HomeCleanupProcessTarget): AttachedHomeProcessState {
  const resolvedPid = target.pid ?? target.pgid;
  const explicitStart = normalizeOptionalToken(target.startTime);
  if (explicitStart) {
    return {
      target,
      resolvedPid,
      capturedStartTime: explicitStart,
      leaderExitedAtAttach: false,
    };
  }
  if (!target.exited && resolvedPid && Number.isInteger(resolvedPid) && resolvedPid > 0) {
    const live = readProcessIdentity(resolvedPid);
    return {
      target,
      resolvedPid,
      capturedStartTime: live?.startTime,
      leaderExitedAtAttach: live === null,
    };
  }
  return {
    target,
    resolvedPid,
    capturedStartTime: undefined,
    leaderExitedAtAttach: Boolean(target.exited),
  };
}

function mergeCleanupProcessTarget(
  overrideTarget: HomeCleanupProcessTarget | undefined,
  attached: AttachedHomeProcessState | null,
): AttachedHomeProcessState | null {
  if (!overrideTarget) return attached;
  const resolvedPid = overrideTarget.pid ?? overrideTarget.pgid;
  const explicitStart = normalizeOptionalToken(overrideTarget.startTime);
  const explicitEnv = normalizeOptionalToken(overrideTarget.envelopeId);
  const samePidAsAttached = Boolean(
    attached && resolvedPid !== undefined && attached.resolvedPid === resolvedPid,
  );
  const mergedTarget: HomeCleanupProcessTarget = {
    ...overrideTarget,
    ...(explicitEnv
      ? { envelopeId: explicitEnv }
      : samePidAsAttached && attached?.target.envelopeId
        ? { envelopeId: attached.target.envelopeId }
        : {}),
  };
  if (explicitStart) {
    return {
      target: mergedTarget,
      resolvedPid,
      capturedStartTime: explicitStart,
      leaderExitedAtAttach: false,
    };
  }
  if (samePidAsAttached && attached) {
    return {
      target: mergedTarget,
      resolvedPid,
      capturedStartTime: attached.capturedStartTime,
      leaderExitedAtAttach: attached.leaderExitedAtAttach,
    };
  }
  return {
    target: mergedTarget,
    resolvedPid,
    capturedStartTime: undefined,
    leaderExitedAtAttach: false,
  };
}

function teardownAttachedProcess(state: AttachedHomeProcessState | null): void {
  if (!state) return;
  const { target, capturedStartTime, leaderExitedAtAttach } = state;
  const envelopeId = normalizeOptionalToken(target.envelopeId);

  if (target.exited) {
    const exitedTarget = target.pgid ?? (process.platform === 'win32' ? target.pid : undefined);
    if (!exitedTarget || !Number.isInteger(exitedTarget) || exitedTarget <= 0) return;
    if (envelopeId) {
      reapExitedProcessGroup(exitedTarget, {
        graceMs: target.graceMs,
        envelopeId,
        ...(capturedStartTime ? { expectedStartTime: capturedStartTime } : {}),
      });
      return;
    }
    const currentLeader = readProcessIdentity(exitedTarget);
    if (
      currentLeader &&
      !isZombieState(currentLeader.state) &&
      (leaderExitedAtAttach || (capturedStartTime && currentLeader.startTime !== capturedStartTime))
    ) {
      return;
    }
    if (process.platform === 'win32') {
      if (
        !capturedStartTime ||
        !currentLeader ||
        !verifyProcessIdentity({ pid: exitedTarget, startTime: capturedStartTime }, currentLeader)
      ) {
        return;
      }
    }
    reapExitedProcessGroup(exitedTarget, {
      graceMs: target.graceMs,
      ...(capturedStartTime ? { expectedStartTime: capturedStartTime } : {}),
    });
    return;
  }

  const pid = target.pid ?? target.pgid;
  if (!pid || !Number.isInteger(pid) || pid <= 0) return;
  const detached = target.detached ?? process.platform !== 'win32';
  const graceMs = target.graceMs ?? 500;

  if (envelopeId) {
    if (leaderExitedAtAttach) {
      reapExitedProcessGroup(pid, { graceMs, envelopeId });
    } else {
      reapProcessTree(pid, {
        graceMs,
        detached,
        envelopeId,
        ...(capturedStartTime ? { expectedStartTime: capturedStartTime } : {}),
      });
    }
    return;
  }

  const current = readProcessIdentity(pid);
  if (leaderExitedAtAttach) {
    // Leader had already exited when attachProcess() ran: any live process at `pid` now is recycled.
    if (current !== null) return;
    if (detached && process.platform !== 'win32') {
      reapExitedProcessGroup(pid, { graceMs });
    }
    return;
  }

  if (capturedStartTime) {
    if (current && current.startTime !== capturedStartTime) {
      // PID wrapped around to an unrelated process; refuse to send SIGTERM or SIGKILL.
      return;
    }
    if (!current) {
      if (detached && process.platform !== 'win32') {
        reapExitedProcessGroup(pid, { graceMs, expectedStartTime: capturedStartTime });
      }
      return;
    }
    reapProcessTree(pid, {
      graceMs,
      detached,
      expectedStartTime: capturedStartTime,
    });
    return;
  }

  if (process.platform === 'win32') {
    reapProcessTree(pid, { graceMs, detached: false });
    return;
  }
  reapProcessTree(pid, { graceMs, detached });
}

export interface EnsureIsolatedHomeGitConfigOptions {
  readonly baseEnv?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly bestEffort?: boolean;
}

export type IsolatedHomeGitConfigSkippedReason =
  | 'invalid_home_dir'
  | 'host_home_refused'
  | 'home_missing_or_symlink'
  | 'symlink_or_non_file'
  | 'io_error';

export interface EnsureIsolatedHomeGitConfigResult {
  readonly applied: boolean;
  readonly written: boolean;
  readonly skippedReason?: IsolatedHomeGitConfigSkippedReason;
}

const GITCONFIG_SECTION_RE = /^\s*\[\s*([^\s\]"]+)\s*(?:"([^"]*)")?\s*\](?:\s*[#;].*)?$/;
const GITCONFIG_KV_RE = /^\s*([a-zA-Z][a-zA-Z0-9-]*)\s*=\s*(.*)$/;

function parseGitConfigScalarValue(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('"')) {
    let value = '';
    let escaped = false;
    for (let i = 1; i < trimmed.length; i += 1) {
      const ch = trimmed[i]!;
      if (escaped) {
        value += ch;
        escaped = false;
        continue;
      }
      if (ch === '\\') {
        escaped = true;
        continue;
      }
      if (ch === '"') break;
      value += ch;
    }
    return value.trim();
  }
  const commentIdx = trimmed.search(/[#;]/);
  return (commentIdx === -1 ? trimmed : trimmed.slice(0, commentIdx)).trim();
}

/**
 * Ensures an isolated delegate/worker `.gitconfig` configures `[core] pager = cat`
 * without clobbering existing sections or keys. Idempotent when `core.pager` is
 * already set to a non-interactive pager (`cat`, `/bin/cat`, `/usr/bin/cat`, `true`, `:`).
 */
export function mergeIsolatedGitConfigContent(existingRaw: string | null): string {
  if (!existingRaw || existingRaw.trim().length === 0) {
    return '[core]\n\tpager = cat\n';
  }
  const stripped = existingRaw.replace(/^\uFEFF/, '');
  let inCoreSection = false;
  let lastCorePager: string | undefined;
  for (const line of stripped.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith(';')) continue;
    const secMatch = GITCONFIG_SECTION_RE.exec(line);
    if (secMatch) {
      inCoreSection = secMatch[1]!.toLowerCase() === 'core' && secMatch[2] === undefined;
      continue;
    }
    if (!inCoreSection) continue;
    const kvMatch = GITCONFIG_KV_RE.exec(line);
    if (kvMatch && kvMatch[1]!.toLowerCase() === 'pager') {
      lastCorePager = parseGitConfigScalarValue(kvMatch[2]!);
    }
  }
  if (lastCorePager !== undefined && isNonInteractivePagerValue(lastCorePager)) {
    return existingRaw;
  }
  const suffix = existingRaw.endsWith('\n') ? '' : '\n';
  return `${existingRaw}${suffix}\n[core]\n\tpager = cat\n`;
}

/**
 * Seeds or merges `[core]\n\tpager = cat\n` into `<homeDir>/.gitconfig` ONLY inside
 * Leaf-owned isolated homes so even `env -i PATH="$PATH" HOME="$delegateHome" git diff`
 * inside a PTY exits immediately instead of spawning `/usr/bin/pager`.
 * Strictly refuses the host user's real `$HOME` and never follows symlinks.
 */
export async function ensureIsolatedHomeGitConfig(
  homeDir: string,
  opts: EnsureIsolatedHomeGitConfigOptions = {},
): Promise<EnsureIsolatedHomeGitConfigResult> {
  const platform = opts.platform ?? process.platform;
  const bestEffort = opts.bestEffort ?? true;
  const trimmed = typeof homeDir === 'string' ? homeDir.trim() : '';
  if (!trimmed || trimmed.includes('\0') || !path.isAbsolute(trimmed)) {
    return { applied: false, written: false, skippedReason: 'invalid_home_dir' };
  }
  const baseEnv = opts.baseEnv ?? process.env;
  if (isHostHomeDirectory(trimmed, baseEnv, platform)) {
    return { applied: false, written: false, skippedReason: 'host_home_refused' };
  }

  let realHome: string;
  try {
    const st = await fsp.lstat(trimmed);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      return { applied: false, written: false, skippedReason: 'home_missing_or_symlink' };
    }
    realHome = await fsp.realpath(trimmed);
    if (isHostHomeDirectory(realHome, baseEnv, platform)) {
      return { applied: false, written: false, skippedReason: 'host_home_refused' };
    }
  } catch {
    return { applied: false, written: false, skippedReason: 'home_missing_or_symlink' };
  }

  const gitConfigPath = path.join(realHome, '.gitconfig');
  try {
    let existingRaw: string | null = null;
    try {
      const st = await fsp.lstat(gitConfigPath);
      if (st.isSymbolicLink() || !st.isFile()) {
        return { applied: false, written: false, skippedReason: 'symlink_or_non_file' };
      }
      existingRaw = await fsp.readFile(gitConfigPath, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException | null)?.code !== 'ENOENT') throw err;
    }

    const nextContent = mergeIsolatedGitConfigContent(existingRaw);
    if (existingRaw !== null && existingRaw === nextContent) {
      return { applied: true, written: false };
    }

    const tmp = `${gitConfigPath}.leaf-git-${process.pid}-${crypto.randomBytes(8).toString('hex')}.tmp`;
    try {
      await fsp.writeFile(tmp, nextContent, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
      try {
        await fsp.chmod(tmp, 0o600);
      } catch {
        // Best-effort on platforms without POSIX chmod.
      }
      await renameWithRetry(tmp, gitConfigPath);
      return { applied: true, written: true };
    } catch (err) {
      await rmWithRetry(tmp, { force: true }).catch(() => {});
      throw err;
    }
  } catch (err) {
    if (!bestEffort) throw err;
    return { applied: false, written: false, skippedReason: 'io_error' };
  }
}

export async function prepareSeededHome(options: HomeSeedOptions): Promise<SeededHomeHandle> {
  const baseEnv = options.baseEnv ?? process.env;
  let attachedProcess: AttachedHomeProcessState | null = null;
  let cleaned = false;
  let credentialWritebackResult: WritebackSlotCredentialsResult | undefined;
  let credentialWritebackFailure: CredentialWritebackFailure | undefined;
  let pendingCredentialWritebackFailure: {
    result: WritebackSlotCredentialsResult;
    attempts: number;
  } | undefined;
  let quarantinedHomeDir: string | undefined;

  const retainCredentialWritebackFailure = (
    result: WritebackSlotCredentialsResult,
    attempts = 1,
  ): void => {
    if (!hasFatalWritebackErrors(result)) return;
    credentialWritebackResult = result;
    pendingCredentialWritebackFailure = {
      result,
      attempts: Number.isInteger(attempts) && attempts > 0 ? attempts : 1,
    };
  };

  const preservePendingWritebackFailure = async (
    mode: SeededHomeHandle['mode'],
    homeDir: string,
  ): Promise<CredentialWritebackError> => {
    const pending = pendingCredentialWritebackFailure;
    if (!pending) {
      throw new Error('No pending credential writeback failure');
    }
    const preliminary = createCredentialWritebackFailure(pending.result, pending.attempts);
    let quarantined: string | null = null;
    if (mode === 'ephemeral') {
      const rootDir = options.ephemeralRootDir
        ? path.resolve(options.ephemeralRootDir)
        : resolveEphemeralHomeRoot(baseEnv);
      quarantined = await quarantineFailedWritebackHome(homeDir, rootDir, preliminary);
      if (quarantined) quarantinedHomeDir = quarantined;
    }
    const failure = createCredentialWritebackFailure(pending.result, pending.attempts, {
      ...(quarantined ? { quarantinedHomeDir: quarantined } : { preservedHomeDir: homeDir }),
    });
    credentialWritebackFailure = failure;
    pendingCredentialWritebackFailure = undefined;
    try {
      await options.ephemeralCredentials?.onWritebackFailure?.(failure);
    } catch {
      // A diagnostic hook must never make us delete the preserved credential copy.
    }
    return new CredentialWritebackError(pending.result, pending.attempts, {
      ...(quarantined ? { quarantinedHomeDir: quarantined } : { preservedHomeDir: homeDir }),
    });
  };

  const createHandle = (
    mode: SeededHomeHandle['mode'],
    homeDir: string,
    env: NodeJS.ProcessEnv,
    seededFiles: number,
    onCleanup?: () => Promise<void>,
  ): SeededHomeHandle => {
    const handle: SeededHomeHandle = {
      mode,
      homeDir,
      env,
      seededFiles,
      ...(options.agyLoginDir && options.agyHostEnv ? { agyProfileDir: env.GEMINI_HOME } : {}),
      get credentialWritebackResult() {
        return credentialWritebackResult;
      },
      get credentialWritebackFailure() {
        return credentialWritebackFailure;
      },
      get quarantinedHomeDir() {
        return quarantinedHomeDir;
      },
      retainCredentialWritebackFailure,
      attachProcess(target) {
        attachedProcess = captureAttachedHomeProcess(target);
      },
      async cleanup(target) {
        if (cleaned) return;
        cleaned = true;
        teardownAttachedProcess(mergeCleanupProcessTarget(target, attachedProcess));

        if (pendingCredentialWritebackFailure) {
          const failure = await preservePendingWritebackFailure(mode, homeDir);
          if (mode === 'ephemeral') throw failure;
          await onCleanup?.();
          throw failure;
        }

        await onCleanup?.();
      },
    };
    return handle;
  };

  if (options.mode === 'inherit') {
    if (options.agyLoginDir) throw new Error('Local agy requires an isolated HOME');
    const homeDir = baseEnv.HOME || (process.platform === 'win32' ? baseEnv.USERPROFILE : undefined) || os.homedir();
    const env: NodeJS.ProcessEnv = { ...baseEnv, ...(options.extraEnv ?? {}) };
    return createHandle('inherit', homeDir, env, 0);
  }

  if (options.agyLoginDir) {
    // Check before creating a directory or taking a lock, including when a parent is a symlink.
    const root = options.mode === 'persistent' ? options.persistentRootDir : options.ephemeralRootDir;
    if (!root || options.seedHomeDir) throw new Error('Invalid local agy HOME options');
    const src = resolveProjectedRealpath(path.resolve(options.agyLoginDir));
    const dst = resolveProjectedRealpath(path.resolve(root));
    if (!src.ok || !dst.ok || !path.relative(src.projected, dst.projected)
        || isStrictlyInsideRoot(dst.projected, src.projected) || isStrictlyInsideRoot(src.projected, dst.projected)) {
      throw new Error('Refusing overlapping host and isolated agy profiles');
    }
  }

  let homeDir: string;
  let leaseFilePath: string | null = null;
  let persistentSharedStaticRoot: string | undefined;
  if (options.mode === 'persistent') {
    const root = options.persistentRootDir
      ? path.resolve(options.persistentRootDir)
      : resolvePersistentDelegateHomeRoot(baseEnv);
    persistentSharedStaticRoot = root;
    const slotSeg = sanitizePersistentHomeSegment(options.slotId, 'default');
    const actorSeg = sanitizePersistentHomeSegment(options.actorId, 'actor');
    const prepared = await withPersistentHomeLock(root, slotSeg, actorSeg, async realRoot => {
      const slotDir = path.join(realRoot, slotSeg);
      const realSlotDir = await ensureOwnedPrivateDir(slotDir);
      if (!isStrictlyInsideRoot(realSlotDir, realRoot)) {
        throw new Error(`Refusing persistent home slot escaping root: ${slotDir}`);
      }
      const candidateHome = path.join(realSlotDir, actorSeg);
      const realHome = await ensureOwnedPrivateDir(candidateHome);
      if (!isStrictlyInsideRoot(realHome, realSlotDir)) {
        throw new Error(`Refusing persistent home escaping slot root: ${candidateHome}`);
      }
      const lease = options.trackActiveLease
        ? await acquirePersistentHomeLease(realRoot, slotSeg, actorSeg)
        : null;
      const now = new Date();
      await fsp.utimes(realHome, now, now).catch(() => {});
      return { realHome, lease };
    });
    homeDir = prepared.realHome;
    leaseFilePath = prepared.lease;
    await writePersistentHomeGeneration(homeDir, leaseFilePath);
  } else {
    const root = options.ephemeralRootDir
      ? path.resolve(options.ephemeralRootDir)
      : resolveEphemeralHomeRoot(baseEnv);
    const resolvedSysTmp = path.resolve(os.tmpdir());
    const realSysTmp = (() => {
      try {
        return fs.realpathSync(resolvedSysTmp);
      } catch {
        return resolvedSysTmp;
      }
    })();
    const isSharedSysTmp = root === resolvedSysTmp || root === realSysTmp;
    const effectiveRoot = isSharedSysTmp
      ? await (async () => {
          await fsp.mkdir(root, { recursive: true });
          const st = await fsp.stat(root);
          if (!st.isDirectory()) {
            throw new Error(`Refusing non-directory ephemeral home root: ${root}`);
          }
          return await fsp.realpath(root);
        })()
      : await ensureOwnedPrivateDir(root);
    const prefix = sanitizeHomeSegment(options.ephemeralPrefix, options.agyLoginDir ? `leaf-oneshot-p${process.pid}-` : 'leaf-harness-home-');
    const createdHomeDir = await fsp.mkdtemp(
      path.join(effectiveRoot, prefix.endsWith('-') ? prefix : `${prefix}-`),
    );
    const myUid = typeof process.getuid === 'function' ? process.getuid() : null;
    try {
      const st = await fsp.lstat(createdHomeDir);
      if (st.isSymbolicLink() || !st.isDirectory()) {
        throw new Error(`Refusing non-directory or symlink ephemeral home path: ${createdHomeDir}`);
      }
      if (myUid !== null && st.uid !== myUid) {
        throw new Error(
          `Refusing ephemeral home directory owned by another UID (${st.uid} !== ${myUid}): ${createdHomeDir}`,
        );
      }
      try {
        await fsp.chmod(createdHomeDir, 0o700);
      } catch {
        // Ignore on platforms without POSIX chmod.
      }
      const realCreatedHome = await fsp.realpath(createdHomeDir);
      if (!isStrictlyInsideRoot(realCreatedHome, effectiveRoot)) {
        throw new Error(`Refusing ephemeral home escaping root: ${createdHomeDir}`);
      }
      homeDir = realCreatedHome;
    } catch (err) {
      await rmWithRetry(createdHomeDir, { recursive: true, force: true }).catch(() => {});
      throw err;
    }
  }

  let seededFiles = 0;
  let writeback: ReturnType<typeof captureSlotCredentialTurn> | undefined;
  const slot = options.mode === 'ephemeral' ? options.ephemeralCredentials : undefined;
  try {
    const seedHomeDir = options.seedHomeDir;
    if (seedHomeDir) {
      if (slot) {
        // Phase 1 (unlocked): recursively copy non-credential files in parallel across workers
        // while deferring credential files so we never hold `withSlotCredentialLock` across slow
        // directory walks or risk lock contention/timeouts under 36-worker concurrency.
        const deferredCredentials: DeferredSeedFile[] = [];
        const deferRelPaths = new Set<string>();
        for (const rawRel of resolveCredentialSyncPaths(
          slot.credentialSyncPaths,
          baseEnv,
        )) {
          try {
            deferRelPaths.add(validateRelativeCredentialPath(rawRel).replaceAll('\\', '/'));
          } catch {
            // Invalid paths will still be rejected inside captureSlotCredentialTurn.
          }
        }
        seededFiles = await seedHomeDirectory(seedHomeDir, homeDir, {
          maxDepth: options.maxDepth,
          skipDirs: options.seedSkipDirs,
          skipFilePatterns: options.seedSkipFilePatterns,
          refreshCredentials: options.refreshSeedCredentials,
          refreshFilePatterns: options.refreshSeedFilePatterns,
          fsOps: options.seedFsOps,
          deferCredentialsInto: deferredCredentials,
          deferRelPaths,
          sharedStaticRoot: persistentSharedStaticRoot,
        });
        // Phase 2 (locked): atomically copy only deferred credential files and capture the
        // credential writeback baseline under `withSlotCredentialLock`.
        const resolvedSeed = path.resolve(seedHomeDir);
        const lstatFn = options.seedFsOps?.lstat ?? fsp.lstat;
        const readFileFn = options.seedFsOps?.readFile ?? fsp.readFile;
        await withSlotCredentialLock(slot.dbPath, slot.slotId, async () => {
          const copiedRelPaths = new Set<string>();
          for (const cred of deferredCredentials) {
            copiedRelPaths.add(cred.relPosix);
            const didCopy = await copyFileAtomically(
              resolvedSeed,
              cred.src,
              cred.dst,
              cred.relPosix,
              cred.allowRefresh,
              true,
              lstatFn,
              readFileFn,
            );
            if (didCopy) seededFiles += 1;
          }
          // Catch any configured credential file written into seedHomeDir between Phase 1 and Phase 2.
          for (const relPosix of deferRelPaths) {
            if (copiedRelPaths.has(relPosix)) continue;
            const src = path.join(resolvedSeed, ...relPosix.split('/'));
            const dst = path.join(homeDir, ...relPosix.split('/'));
            const st = await lstatFn(src).catch(() => null);
            if (!st || st.isSymbolicLink() || !st.isFile()) continue;
            await fsp.mkdir(path.dirname(dst), { recursive: true, mode: 0o700 });
            const didCopy = await copyFileAtomically(
              resolvedSeed,
              src,
              dst,
              relPosix,
              Boolean(options.refreshSeedCredentials),
              true,
              lstatFn,
              readFileFn,
            );
            if (didCopy) seededFiles += 1;
          }
          writeback = captureSlotCredentialTurn({ ...slot, seedHomeDir, actorHomeDir: homeDir });
        });
      } else {
        seededFiles = await seedHomeDirectory(seedHomeDir, homeDir, {
          maxDepth: options.maxDepth,
          skipDirs: options.seedSkipDirs,
          skipFilePatterns: options.seedSkipFilePatterns,
          refreshCredentials: options.refreshSeedCredentials,
          refreshFilePatterns: options.refreshSeedFilePatterns,
          fsOps: options.seedFsOps,
          sharedStaticRoot: persistentSharedStaticRoot,
        });
      }
    }
    if (options.agyLoginDir) {
      const result = await ensureAgyIsolatedHomeConfig(homeDir, { baseEnv, bestEffort: false });
      if (!result.applied) throw new Error(`Failed to isolate agy HOME: ${result.skippedReason}`);
      seededFiles = await syncLocalAgyLogin(options.agyLoginDir, homeDir);
    } else if (
      options.applyAgyIsolationConfig === true ||
      (options.applyAgyIsolationConfig !== false && hasIsolatedGeminiDirSync(homeDir))
    ) {
      await ensureAgyIsolatedHomeConfig(homeDir, { baseEnv, bestEffort: true });
    }
    const inheritAgyHostForGitConfig = Boolean(options.agyLoginDir && options.agyHostEnv);
    if (!inheritAgyHostForGitConfig) {
      await ensureIsolatedHomeGitConfig(homeDir, { baseEnv, bestEffort: true });
    }
  } catch (err) {
    if (options.mode === 'ephemeral') {
      await rmWithRetry(homeDir, { recursive: true, force: true }).catch(() => {});
    } else if (leaseFilePath) {
      await releasePersistentHomeLease(leaseFilePath);
    }
    throw err;
  }

  const inheritAgyHost = Boolean(options.agyLoginDir && options.agyHostEnv);
  const env = inheritAgyHost
    ? { ...baseEnv, ...(options.extraEnv ?? {}) }
    : buildIsolatedHomeEnv(baseEnv, homeDir, options.extraEnv);
  if (options.agyLoginDir || options.applyAgyIsolationConfig === true) {
    applyAgyHomeEnv(env, homeDir, options.agyLoginDir ? options.agyHostEnv : undefined);
  }

  return createHandle(options.mode, homeDir, env, seededFiles, async () => {
    if (options.mode === 'ephemeral') {
      let preserveHome = false;
      try {
        const results: WritebackSlotCredentialsResult[] = [];
        if (writeback) {
          const publish = writeback;
          writeback = undefined;
          const first = await publish().catch(credentialWritebackResultFromError);
          results.push(first);
          // A transient ENOSPC/rename race can clear before cleanup finishes. Retry once while
          // the actor HOME still exists. The final failure is retained with both attempt count
          // and the exact structured errors.
          if (hasFatalWritebackErrors(first)) {
            results.push(await publish().catch(credentialWritebackResultFromError));
          }
        }
        if (results.length > 0) {
          const last = results[results.length - 1]!;
          const writtenFiles = [...new Set(results.flatMap((result) => result.writtenFiles))];
          const result: WritebackSlotCredentialsResult = {
            writtenFiles,
            skippedFiles: last.skippedFiles,
            errors: last.errors,
          };
          credentialWritebackResult = result;
          if (hasFatalWritebackErrors(result)) {
            preserveHome = true;
            retainCredentialWritebackFailure(result, results.length);
            const failure = await preservePendingWritebackFailure(options.mode, homeDir);
            throw failure;
          }
          if (writtenFiles.length) await slot?.onWriteback?.(result);
        }
      } finally {
        if (!preserveHome) await rmWithRetry(homeDir, { recursive: true, force: true });
      }
    } else {
      // Keep resumable session databases and conversation logs while reclaiming disposable
      // package/model caches before releasing the lease. The lease fences concurrent GC.
      await purgeDisposableHomeCaches(homeDir).catch(() => {});
      if (leaseFilePath) {
        await releasePersistentHomeLease(leaseFilePath);
      }
      const now = new Date();
      await fsp.utimes(homeDir, now, now).catch(() => {});
    }
  });
}
