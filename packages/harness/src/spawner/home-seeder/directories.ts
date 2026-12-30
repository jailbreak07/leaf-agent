import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { renameWithRetry, rmWithRetry } from '../../../../platform/src/index.ts';
import type { CredentialWritebackFailure } from '../credential-writeback.ts';
import { isStrictlyInsideRoot } from '../persistent-home-gc.ts';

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

export async function writePersistentHomeGeneration(homeDir: string, leaseFilePath: string | null): Promise<void> {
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

const FAILED_WRITEBACK_HOME_PREFIX = '.leaf-writeback-failed-';

/**
 * Atomically moves an ephemeral HOME aside after a credential writeback failure.  A failed
 * writeback must never be followed by recursive deletion because the only refreshed token may
 * still live in that HOME.  Keeping the quarantine on the same filesystem makes this a metadata
 * operation even when the source filesystem is close to full.  If rename itself fails, callers
 * receive `null` and must leave the original HOME in place.
 */
export async function quarantineFailedWritebackHome(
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
