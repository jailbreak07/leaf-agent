// Cross-platform IPC endpoint resolution and POSIX sun_path budget SSoT:
// - POSIX: Unix domain socket with macOS (103B) / Linux (107B) sun_path budgets
//   (88B / 92B safe budgets when reserving sibling atomic-rename temp paths) and
//   hardened /tmp/leaf-<uid> short-directory fallback when os.tmpdir() is too long.
// - Windows: Named Pipe `\\.\pipe\leaf-<role>-<hash16>`.

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveDefaultLocalDataDir } from './paths.ts';

/** Strict basename pattern for WorkerCapabilityProxy Unix sockets (blocks kernel.sock / execd.sock / ops.sock). Supports both legacy and compact 128-bit formats. */
export const PROXY_SOCKET_BASENAME_RE = /^(?:leaf-ctx-proxy-\d+-[0-9a-f]{12,64}|cp-(?:\d+-)?[0-9a-f]{32,64})\.sock$/;
export const SYSTEM_PROXY_DIR_BASENAME_RE = /^leaf-(?:dev-)?(?:node-)?ctx-proxy(?:-[A-Za-z0-9._-]+)?$/;

export type IpcEndpointKind = 'unix-socket' | 'windows-pipe';
export type IpcRole = 'kernel' | 'execd' | 'ctx-proxy' | 'shutdown';
export type DesktopIpcRole = 'sidecar' | 'helper' | 'browser-bridge';
export type ResolvedDesktopIpcEndpoint = ResolvedIpcEndpoint;

export interface ResolveDesktopIpcEndpointOptions {
  readonly explicit?: string | null;
  readonly homeDir?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly role?: DesktopIpcRole;
  readonly tmpDir?: string;
}

export type WindowsNamedPipeValidationResult =
  | { readonly ok: true; readonly address: string }
  | { readonly ok: false; readonly detail: string };

/** Maximum UTF-8 byte length of `sockaddr_un.sun_path` (excluding NUL terminator) on macOS (`sizeof = 104`). */
export const POSIX_SUN_PATH_MAX_DARWIN = 103;
/** Maximum UTF-8 byte length of `sockaddr_un.sun_path` (excluding NUL terminator) on Linux (`sizeof = 108`). */
export const POSIX_SUN_PATH_MAX_LINUX = 107;
/** Safe POSIX `sun_path` byte budget on macOS reserving space for sibling `.p<10hex>` atomic temp sockets. */
export const POSIX_SUN_PATH_SAFE_DARWIN = 88;
/** Safe POSIX `sun_path` byte budget on Linux reserving space for sibling `.p<10hex>` atomic temp sockets. */
export const POSIX_SUN_PATH_SAFE_LINUX = 92;
/** Canonical POSIX short fallback temp root when `os.tmpdir()` (e.g. macOS `/var/folders/...` or nested sandbox `TMPDIR`) is too long. */
export const POSIX_FALLBACK_TMP_DIR = '/tmp';

export interface ResolvedIpcEndpoint {
  readonly kind: IpcEndpointKind;
  /** Final address passed to `net.Server.listen()` and `net.createConnection()`. */
  readonly address: string;
  /** Populated on POSIX when the canonical path exceeded `sun_path` safe bytes and was shortened. */
  readonly shortenedFrom?: string;
}

export interface ResolveIpcEndpointOptions {
  explicit?: string | null;
  dataDir: string;
  role: IpcRole;
  platform?: NodeJS.Platform;
  cwd?: string;
  tmpDir?: string;
}

export interface ResolveShortPrivateSocketDirOptions {
  /** Candidate base temp dir (defaults to `os.tmpdir()`). */
  tmpDir?: string;
  /** Target platform for `sun_path` byte budget calculation (defaults to `process.platform`). */
  platform?: NodeJS.Platform;
  /** Directory name prefix before `-<uid>` (defaults to `'leaf'`, producing `leaf-<uid>`). */
  dirPrefix?: string;
  /** Explicit UID override for deterministic testing (defaults to `process.getuid()` or `0`). */
  uid?: number | string;
  /** UTF-8 byte length of the socket basename placed inside this directory (defaults to `24`). */
  suffixBytes?: number;
  /** Whether to reserve sibling atomic temp path bytes (`88B`/`92B` vs `103B`/`107B`). Defaults to `true`. */
  reserveSiblingTemp?: boolean;
  /** Optional explicit `sun_path` byte budget override. */
  maxBytes?: number;
  /** When true (and on matching POSIX platform), creates and verifies non-symlink UID-owned dir with `dirMode`. */
  ensure?: boolean;
  /** POSIX directory mode applied when `ensure: true` (defaults to `0o700`, e.g. `0o710` for group-traversable proxies). */
  dirMode?: number;
}

export interface ResolvedShortPrivateSocketDir {
  readonly dir: string;
  readonly usedFallbackTmp: boolean;
  readonly budgetBytes: number;
}

export interface ResolveShortPosixSocketPathOptions {
  readonly canonical: string;
  readonly shortPrefix: string;
  readonly hashLength?: 16 | 32;
  readonly platform?: NodeJS.Platform;
  readonly tmpDir?: string;
  readonly dirPrefix?: string;
  readonly uid?: number | string;
  readonly reserveSiblingTemp?: boolean;
}

export const WINDOWS_PIPE_PREFIX = '\\\\.\\pipe\\';
const SAFE_WINDOWS_PIPE_NAME_RE = /^[A-Za-z0-9._-]{1,128}$/;

const DESKTOP_ROLE_FILE_NAMES: Readonly<Record<DesktopIpcRole, string>> = {
  sidecar: 'desktop-sidecar.sock',
  helper: 'mac-helper.sock',
  'browser-bridge': 'browser-bridge.sock',
};

const DESKTOP_ROLE_SHORT_PREFIX: Readonly<Record<DesktopIpcRole, string>> = {
  sidecar: 'ds',
  helper: 'mh',
  'browser-bridge': 'bb',
};

export function isWindowsNamedPipe(endpoint: string): boolean {
  return endpoint.startsWith(WINDOWS_PIPE_PREFIX) || endpoint.startsWith('//./pipe/');
}

export function normalizeWindowsNamedPipe(endpoint: string): string {
  if (endpoint.startsWith('//./pipe/')) {
    return `${WINDOWS_PIPE_PREFIX}${endpoint.slice('//./pipe/'.length)}`;
  }
  return endpoint;
}

/**
 * Validates a Windows Named Pipe address (`\\.\pipe\<name>`, 1..=128 `[A-Za-z0-9._-]`, no `..`),
 * matching `validate_windows_named_pipe_address` in `apps/desktop/src-tauri/src/sidecar.rs`.
 */
export function validateWindowsNamedPipeAddress(endpoint: string): WindowsNamedPipeValidationResult {
  const normalized = normalizeWindowsNamedPipe(endpoint.trim());
  if (!normalized.startsWith(WINDOWS_PIPE_PREFIX)) {
    return { ok: false, detail: 'Invalid Windows Named Pipe prefix' };
  }
  const pipeName = normalized.slice(WINDOWS_PIPE_PREFIX.length);
  if (!pipeName || pipeName.includes('..') || !SAFE_WINDOWS_PIPE_NAME_RE.test(pipeName)) {
    return { ok: false, detail: 'Unsafe or malformed Windows Named Pipe name' };
  }
  return { ok: true, address: normalized };
}

/**
 * Normalizes a Windows path identically to `normalize_windows_seed_path` in
 * `apps/desktop/src-tauri/src/sidecar.rs` (unifying `/` -> `\`, collapsing `.`/`..`,
 * and stripping trailing backslashes outside roots) so SHA-256 Named Pipe hashes match 100%.
 */
export function normalizeWindowsSeedPath(raw: string): string {
  const replaced = raw.trim().replace(/\//g, '\\');
  if (!replaced) return '';

  let prefix = '';
  let rest = replaced;
  if (replaced.startsWith('\\\\')) {
    prefix = '\\\\';
    rest = replaced.replace(/^\\+/, '');
  } else if (/^[A-Za-z]:\\/.test(replaced)) {
    prefix = replaced.slice(0, 3);
    rest = replaced.slice(3).replace(/^\\+/, '');
  } else if (/^[A-Za-z]:/.test(replaced)) {
    prefix = replaced.slice(0, 2);
    rest = replaced.slice(2);
  } else if (replaced.startsWith('\\')) {
    prefix = '\\';
    rest = replaced.replace(/^\\+/, '');
  }

  const parts: string[] = [];
  for (const seg of rest.split('\\')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      if (parts.length > 0 && parts[parts.length - 1] !== '..') {
        parts.pop();
        continue;
      }
      if (!prefix) parts.push('..');
      continue;
    }
    parts.push(seg);
  }

  return parts.length === 0 ? prefix : `${prefix}${parts.join('\\')}`;
}

/**
 * Cross-platform IPC endpoint resolver shared by the desktop sidecar and native helper/browser bridge roles.
 *
 * - Windows (`win32`): Named Pipe `\\.\pipe\leaf-desktop-<role>-<sha256_16>` seeded from `<dataDir>\run\<role>.sock`
 * - macOS / Linux: `0600` Unix Domain Socket `<dataDir>/run/<role>.sock` with POSIX `sun_path` fallback.
 */
export function resolveDesktopIpcEndpoint(
  opts: ResolveDesktopIpcEndpointOptions = {},
): ResolvedDesktopIpcEndpoint {
  const role: DesktopIpcRole = opts.role ?? 'sidecar';
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  const explicit = opts.explicit?.trim() || null;

  if (explicit && isWindowsNamedPipe(explicit)) {
    return { kind: 'windows-pipe', address: normalizeWindowsNamedPipe(explicit) };
  }

  const dataDir = explicit
    ? ''
    : resolveDefaultLocalDataDir({
        platform,
        env,
        ...(opts.homeDir !== undefined ? { homeDir: opts.homeDir } : {}),
      });

  if (platform === 'win32') {
    const seedRaw = explicit ?? path.win32.join(dataDir, 'run', DESKTOP_ROLE_FILE_NAMES[role]);
    const seedBase = normalizeWindowsSeedPath(seedRaw);
    const hash = crypto.createHash('sha256').update(seedBase.toLowerCase(), 'utf8').digest('hex').slice(0, 16);
    return {
      kind: 'windows-pipe',
      address: `${WINDOWS_PIPE_PREFIX}leaf-desktop-${role}-${hash}`,
    };
  }

  const canonical = explicit
    ? path.posix.resolve(explicit)
    : path.posix.join(dataDir, 'run', DESKTOP_ROLE_FILE_NAMES[role]);
  return resolveShortPosixSocketPath({
    canonical,
    shortPrefix: DESKTOP_ROLE_SHORT_PREFIX[role],
    platform,
    tmpDir: opts.tmpDir,
  });
}

/**
 * Returns the hard kernel `sockaddr_un.sun_path` UTF-8 byte limit for the given POSIX platform
 * (`103` on darwin, `107` on linux/other POSIX).
 */
export function getPosixSunPathMaxBytes(platform: NodeJS.Platform = process.platform): number {
  return platform === 'darwin' ? POSIX_SUN_PATH_MAX_DARWIN : POSIX_SUN_PATH_MAX_LINUX;
}

/**
 * Returns the safe POSIX `sun_path` UTF-8 byte budget (`88`/`92` when reserving sibling temp rename paths,
 * or `103`/`107` when binding directly).
 */
export function getPosixSunPathSafeBytes(
  platform: NodeJS.Platform = process.platform,
  reserveSiblingTemp = true,
): number {
  if (!reserveSiblingTemp) {
    return getPosixSunPathMaxBytes(platform);
  }
  return platform === 'darwin' ? POSIX_SUN_PATH_SAFE_DARWIN : POSIX_SUN_PATH_SAFE_LINUX;
}

/**
 * Creates (if absent) and verifies a private non-symlink POSIX socket directory owned by the
 * current UID with the requested permissions (default `0o700`, or `0o710` for group-traversable proxies).
 */
export function ensureShortPrivateSocketDir(dir: string, mode = 0o700): string {
  const trimmed = dir.trim();
  if (!trimmed) {
    throw new Error('ensureShortPrivateSocketDir requires a non-empty directory path');
  }
  const targetDir = path.resolve(trimmed);

  let existing: fs.Stats | null = null;
  try {
    existing = fs.lstatSync(targetDir);
  } catch {
    existing = null;
  }
  if (existing) {
    if (existing.isSymbolicLink()) {
      throw new Error(`Refusing to use symlink socket directory: ${targetDir}`);
    }
    if (!existing.isDirectory()) {
      throw new Error(`Socket directory path is not a directory: ${targetDir}`);
    }
  } else {
    fs.mkdirSync(targetDir, { recursive: true, mode });
  }

  const st = fs.lstatSync(targetDir);
  if (st.isSymbolicLink()) {
    throw new Error(`Refusing to use symlink socket directory: ${targetDir}`);
  }
  if (!st.isDirectory()) {
    throw new Error(`Socket directory path is not a directory: ${targetDir}`);
  }
  if (typeof process.getuid === 'function' && st.uid !== process.getuid()) {
    throw new Error(
      `Refusing to use socket directory not owned by current uid (${process.getuid()}): ${targetDir} (owner uid ${st.uid})`,
    );
  }

  fs.chmodSync(targetDir, mode);
  return targetDir;
}

function bestEffortRealpathSync(rawPath: string): string {
  const resolved = path.resolve(rawPath);
  try {
    return fs.realpathSync(resolved);
  } catch {
    const tail: string[] = [];
    let cur = resolved;
    for (;;) {
      const parent = path.dirname(cur);
      if (parent === cur) return resolved;
      tail.unshift(path.basename(cur));
      cur = parent;
      try {
        return path.join(fs.realpathSync(cur), ...tail);
      } catch {
        // Keep walking up to deepest existing ancestor.
      }
    }
  }
}

/**
 * Resolves a short private per-UID POSIX socket directory (`<tmpDir>/<dirPrefix>-<uid>`),
 * automatically falling back to `/tmp/<dirPrefix>-<uid>` when `tmpDir` is too long for the
 * platform `sun_path` byte budget (e.g. macOS 49B `/var/folders/.../T` or nested sandbox `TMPDIR`).
 */
export function resolveShortPrivateSocketDir(
  opts: ResolveShortPrivateSocketDirOptions = {},
): ResolvedShortPrivateSocketDir {
  const plat = opts.platform ?? process.platform;
  const reserveSiblingTemp = opts.reserveSiblingTemp ?? true;
  const budgetBytes = opts.maxBytes ?? getPosixSunPathSafeBytes(plat, reserveSiblingTemp);
  const uid = opts.uid ?? (typeof process.getuid === 'function' ? process.getuid() : 0);
  const dirPrefix = opts.dirPrefix?.trim() || 'leaf';
  const dirName = `${dirPrefix}-${uid}`;
  const suffixBytes = Math.max(0, Math.trunc(opts.suffixBytes ?? 24));

  const paths = plat === 'win32' ? path.win32 : path.posix;
  const baseTmp = paths.resolve(opts.tmpDir?.trim() || os.tmpdir());
  const preferredDir = paths.join(baseTmp, dirName);
  const checkHostRealpath = plat !== 'win32' && plat === process.platform;
  const realPreferredDir = checkHostRealpath ? paths.join(bestEffortRealpathSync(baseTmp), dirName) : preferredDir;
  const preferredDirBytes = Math.max(
    Buffer.byteLength(preferredDir, 'utf8'),
    Buffer.byteLength(realPreferredDir, 'utf8'),
  );
  const preferredTotalBytes = preferredDirBytes + 1 + suffixBytes;

  let dir = preferredDir;
  let usedFallbackTmp = false;
  if (preferredTotalBytes > budgetBytes) {
    const fallbackDir = paths.join(POSIX_FALLBACK_TMP_DIR, dirName);
    const realFallbackDir = checkHostRealpath
      ? paths.join(bestEffortRealpathSync(POSIX_FALLBACK_TMP_DIR), dirName)
      : fallbackDir;
    const fallbackDirBytes = Math.max(
      Buffer.byteLength(fallbackDir, 'utf8'),
      Buffer.byteLength(realFallbackDir, 'utf8'),
    );
    if (fallbackDirBytes < preferredDirBytes) {
      dir = fallbackDir;
      usedFallbackTmp = true;
    }
  }

  if (opts.ensure && plat !== 'win32' && plat === process.platform) {
    dir = ensureShortPrivateSocketDir(dir, opts.dirMode ?? 0o700);
  }

  return { dir, usedFallbackTmp, budgetBytes };
}

/**
 * Shared POSIX `sun_path` shortener SSoT used by `@leaf/platform` (`resolveIpcEndpoint`)
 * and `@leaf/desktop` (`resolveDesktopIpcEndpoint`).
 */
export function resolveShortPosixSocketPath(opts: ResolveShortPosixSocketPathOptions): ResolvedIpcEndpoint {
  const plat = opts.platform ?? process.platform;
  const reserveSiblingTemp = opts.reserveSiblingTemp ?? true;
  const safeBytes = getPosixSunPathSafeBytes(plat, reserveSiblingTemp);

  if (Buffer.byteLength(opts.canonical, 'utf8') <= safeBytes) {
    return { kind: 'unix-socket', address: opts.canonical };
  }

  const hash = crypto.createHash('sha256').update(opts.canonical, 'utf8').digest('hex').slice(0, opts.hashLength ?? 16);
  const basename = `${opts.shortPrefix}-${hash}.sock`;
  const resolvedDir = resolveShortPrivateSocketDir({
    tmpDir: opts.tmpDir,
    platform: plat,
    dirPrefix: opts.dirPrefix,
    uid: opts.uid,
    suffixBytes: Buffer.byteLength(basename, 'utf8'),
    reserveSiblingTemp,
  });
  return {
    kind: 'unix-socket',
    address: path.posix.join(resolvedDir.dir, basename),
    shortenedFrom: opts.canonical,
  };
}

/**
 * Resolves a safe IPC endpoint for `net.Server.listen` / `net.createConnection`.
 * Never calls `path.resolve` on Windows Named Pipes.
 */
export function resolveIpcEndpoint(opts: ResolveIpcEndpointOptions): ResolvedIpcEndpoint {
  const plat = opts.platform ?? process.platform;
  const cwd = opts.cwd ?? process.cwd();
  const explicit = opts.explicit?.trim() || null;

  if (explicit && isWindowsNamedPipe(explicit)) {
    return { kind: 'windows-pipe', address: normalizeWindowsNamedPipe(explicit) };
  }

  if (plat === 'win32') {
    const seedBase = explicit ? path.win32.resolve(cwd, explicit) : path.win32.resolve(cwd, opts.dataDir);
    const seed = seedBase.toLowerCase();
    const hash = crypto.createHash('sha256').update(seed).digest('hex').slice(0, 16);
    return {
      kind: 'windows-pipe',
      address: `${WINDOWS_PIPE_PREFIX}leaf-${opts.role}-${hash}`,
    };
  }

  const canonical = explicit
    ? path.resolve(cwd, explicit)
    : path.join(path.resolve(cwd, opts.dataDir), `${opts.role}.sock`);

  // Proxy sockets never use sibling `.p<10hex>` atomic rename; use full sun_path limit for `ctx-proxy`.
  const reserveSiblingTemp = opts.role !== 'ctx-proxy';

  // If an explicit socket path already exists on disk as a live Unix socket within the hard kernel
  // sun_path limit (e.g. a server bound directly without resolveIpcEndpoint), connect to it directly
  // instead of redirecting the client to a nonexistent shortened hash path.
  if (
    explicit &&
    reserveSiblingTemp &&
    process.platform !== 'win32' &&
    Buffer.byteLength(canonical, 'utf8') > getPosixSunPathSafeBytes(plat) &&
    Buffer.byteLength(canonical, 'utf8') <= getPosixSunPathMaxBytes(plat)
  ) {
    try {
      if (fs.lstatSync(canonical).isSocket()) {
        return { kind: 'unix-socket', address: canonical };
      }
    } catch {
      // Socket not yet bound at canonical; proceed with safe-budget shortening.
    }
  }

  return resolveShortPosixSocketPath({
    canonical,
    // Group-traversable proxy directories must stay separate from private kernel/execd sockets.
    ...(opts.role === 'ctx-proxy'
      ? { shortPrefix: 'cp', dirPrefix: 'leaf-cp', hashLength: 32 }
      : { shortPrefix: opts.role[0]! }),
    platform: plat,
    tmpDir: opts.tmpDir,
    reserveSiblingTemp,
  });
}
