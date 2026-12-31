// Shared OAR sandbox policy contracts, path resolution helpers, and OS sandbox binary probes
// (Linux bwrap / macOS Seatbelt). Zero process lifecycle state; zero top-level await.

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export interface BwrapReadOnlySpec {
  readonly bwrapBin: string;
  readonly cwd: string;
  readonly writablePaths: readonly string[];
  readonly readOnlyPaths: readonly string[];
  /** Additional explicit denyRead paths/globs (e.g. from host LEAF_SANDBOX_DENY_READ). */
  readonly denyReadPaths?: readonly string[];
  /** Precomputed host runtime secret/DB/homes mask paths captured before child env stripping. */
  readonly hostDenyReadMasks?: readonly string[];
  /** Optional host homeDir override (defaults to `os.homedir()`). */
  readonly hostHomeDir?: string;
  /** Optional worktree scan entry cap (defaults to 25,000; fail-closed on root truncation). */
  readonly maxScanEntries?: number;
  /** Optional worktree scan depth cap (defaults to 16; fail-closed on root truncation). */
  readonly maxScanDepth?: number;
}

export interface StandaloneReadOnlySeatbeltOptions {
  readonly cwd?: string;
  readonly readOnlyPaths?: readonly string[];
  readonly env?: NodeJS.ProcessEnv;
  readonly hostEnv?: NodeJS.ProcessEnv;
  readonly homeDir?: string;
  readonly denyReadPaths?: readonly string[];
  readonly hostDenyReadMasks?: readonly string[];
  readonly controlDir?: string;
  /** Fail-closed default: `false` (denies all outbound network unless explicitly allowed / loopback proxy). */
  readonly allowNetwork?: boolean;
  readonly allowedHosts?: readonly string[];
  readonly egressProxyPort?: number;
  /**
   * Single-user local desktop mode ONLY: allows strictly read-only access to the active CLI's
   * host auth store (and macOS Keychain for Keychain-backed CLIs) when inheriting host `$HOME`,
   * plus narrow non-code runtime state write/lock subpaths required for read-only CLI startup
   * (e.g. OpenCode log directory, Pi settings/auth lockfile directories).
   * Never grants workspace/config/auth writes, never overrides explicit `denyReadPaths`, and defaults to `false`.
   */
  readonly allowLocalCliAuth?: boolean;
  /** Active OAR runtime ID (e.g. `'claude'`, `'codex'`, `'antigravity'`, `'opencode'`, `'devin'`, `'kimi'`, `'pi'`) used to scope `allowLocalCliAuth`. */
  readonly localCliRuntimeId?: string;
  /** Optional target binary (may be a symlink) whose bin dir, resolved package root, and interpreter dir are allowed strictly read-only. */
  readonly targetBin?: string;
  /** Optional `process.execPath` override for deterministic testing of `Leaf Agent.app` / AppTranslocation discovery. */
  readonly processExecPath?: string;
  /** Optional `process.argv[1]` override for deterministic testing of `Leaf Agent.app` / AppTranslocation discovery. */
  readonly processArgv1?: string;
}

export interface SeatbeltReadOnlySpec {
  readonly sandboxExecBin: string;
  readonly profilePath: string;
  readonly writablePaths?: readonly string[];
  readonly options?: StandaloneReadOnlySeatbeltOptions;
}

export interface AcpSandboxFilterSpec {
  readonly disableHostTerminal: boolean;
  readonly cancelPermissions: boolean;
  readonly stripAgyPermissionBypass?: boolean;
}

export interface EnvelopeLaunchSpec {
  readonly targetBin: string;
  readonly prefixArgs: readonly string[];
  readonly cwd?: string;
  readonly metaPath?: string;
  readonly relayPiStdin?: boolean;
  readonly hostTmpDir?: string;
  readonly graceMs?: number;
  readonly bwrapReadOnly?: BwrapReadOnlySpec;
  readonly seatbeltReadOnly?: SeatbeltReadOnlySpec;
  readonly acpFilter?: AcpSandboxFilterSpec;
}

const DEFAULT_BWRAP_CANDIDATES = ['/usr/bin/bwrap', '/bin/bwrap'] as const;
const SEATBELT_SANDBOX_EXEC_BIN = '/usr/bin/sandbox-exec';
const bwrapProbeCache = new Map<string, { ok: boolean; error?: string }>();

function isExecutableFile(filePath: string): boolean {
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile()) return false;
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function findBwrapBin(env: NodeJS.ProcessEnv = process.env): string | null {
  const explicit = env.LEAF_BWRAP_BIN?.trim();
  if (explicit && path.isAbsolute(explicit)) {
    return isExecutableFile(explicit) ? explicit : null;
  }
  for (const candidate of DEFAULT_BWRAP_CANDIDATES) {
    if (isExecutableFile(candidate)) return candidate;
  }
  const rawPath = env.PATH ?? '';
  for (const dir of rawPath.split(path.delimiter)) {
    const trimmed = dir.trim();
    if (!trimmed) continue;
    const candidate = path.join(trimmed, 'bwrap');
    if (isExecutableFile(candidate)) return candidate;
  }
  return null;
}

export function safeRealpath(target: string): string | null {
  try {
    return fs.realpathSync(target);
  } catch {
    try {
      fs.lstatSync(target);
      return path.resolve(target);
    } catch {
      return null;
    }
  }
}

/** Probes Linux bwrap availability once per `(bin, ino, mtimeMs, size)`. */
export function probeStandaloneBwrap(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): { readonly available: true; readonly bwrapBin: string } | { readonly available: false; readonly reason: string } {
  if (platform !== 'linux') {
    return { available: false, reason: `bwrap requires Linux (current platform: ${platform})` };
  }
  const bwrapBin = findBwrapBin(env);
  if (!bwrapBin) {
    return { available: false, reason: 'bubblewrap (bwrap) binary not found on PATH or /usr/bin/bwrap' };
  }
  let cacheKey = bwrapBin;
  try {
    const st = fs.statSync(bwrapBin);
    cacheKey = `${bwrapBin}:${st.ino}:${st.mtimeMs}:${st.size}`;
  } catch (err) {
    return { available: false, reason: `Cannot stat bwrap binary "${bwrapBin}": ${err instanceof Error ? err.message : String(err)}` };
  }
  const cached = bwrapProbeCache.get(cacheKey);
  if (cached) {
    return cached.ok
      ? { available: true, bwrapBin }
      : { available: false, reason: cached.error ?? 'bwrap probe failed' };
  }
  try {
    execFileSync(
      bwrapBin,
      ['--unshare-pid', '--unshare-ipc', '--unshare-uts', '--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--tmpfs', '/tmp', '--die-with-parent', '--', '/bin/true'],
      { stdio: 'ignore', timeout: 3_000 },
    );
    bwrapProbeCache.set(cacheKey, { ok: true });
    return { available: true, bwrapBin };
  } catch (err) {
    const reason = `bwrap namespace probe failed (${bwrapBin}): ${err instanceof Error ? err.message : String(err)}`;
    bwrapProbeCache.set(cacheKey, { ok: false, error: reason });
    return { available: false, reason };
  }
}

/** Probes macOS `/usr/bin/sandbox-exec` availability for standalone read-only Seatbelt containment. */
export function probeStandaloneSeatbelt(
  platform: NodeJS.Platform = process.platform,
): { readonly available: true; readonly sandboxExecBin: string } | { readonly available: false; readonly reason: string } {
  if (platform !== 'darwin') {
    return { available: false, reason: `Seatbelt requires macOS (current platform: ${platform})` };
  }
  if (!isExecutableFile(SEATBELT_SANDBOX_EXEC_BIN)) {
    return { available: false, reason: `macOS Seatbelt binary not executable: ${SEATBELT_SANDBOX_EXEC_BIN}` };
  }
  return { available: true, sandboxExecBin: SEATBELT_SANDBOX_EXEC_BIN };
}

export function createSandboxUnavailableError(message: string): Error {
  return Object.assign(new Error(message), { name: 'SandboxUnavailableError', code: 'SANDBOX_UNAVAILABLE' });
}
