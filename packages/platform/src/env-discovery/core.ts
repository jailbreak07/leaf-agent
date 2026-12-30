// Cross-platform CLI environment discovery:
// - `lookPath`: POSIX executable bit check + Windows PATHEXT search (excluding extensionless Unix shims).
// - Windows OEMCP/GBK-safe subprocess & `reg.exe` output decoding (mixed UTF-8 / OEM line decoding).
// - ANSI escape sequence stripping & shell syntax builders (POSIX + DEBUG-trap clear, fish, Nushell,
//   Windows PowerShell `$PROFILE`, and Windows Git Bash `cygpath -wp`).
// - POSIX login-shell env capture via 0700 temp UDS + `LEAF-ENV1 <nonce>` frame (never stdout/high FDs),
//   30-minute TTL cache, proxy inheritance preservation, and bounded timeout with SIGTERM-grace reaping.
// - Windows async `reg.exe query` Path refresh with 30s TTL, monotonic sequence guard, and prefix merge.
// - `discoverCliHarnesses`: lists available local CLI harnesses (`claude`, `codex`, `agy`, `opencode`, `devin`).

import { isUtf8 } from 'node:buffer';
import { execFile, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {
  POSIX_FALLBACK_TMP_DIR,
  getPosixSunPathMaxBytes,
} from '../ipc-endpoint.ts';
import {
  hasRunnableSiblingNode,
  isCompatibleNode,
  resolveCanonicalBinPath,
  resolveNodeRuntimeInDirectory,
  stripWindowsLongPathPrefix,
} from '../paths.ts';
import { reapProcessTree } from '../process-tree.ts';

const ALLOWED_POSIX_SHELLS = new Set(['zsh', 'bash', 'sh', 'dash', 'ksh', 'ksh93', 'ash', 'fish', 'nu']);
const DEBUG_TRAP_POSIX_SHELLS = new Set(['bash', 'zsh', 'sh', 'ksh', 'ksh93']);
const PROXY_ENV_KEYS = ['HTTPS_PROXY', 'HTTP_PROXY', 'ALL_PROXY', 'NO_PROXY', 'https_proxy', 'http_proxy', 'all_proxy', 'no_proxy'] as const;
const EXPLICIT_PROXY_SERVER_KEYS = ['HTTPS_PROXY', 'HTTP_PROXY', 'ALL_PROXY', 'https_proxy', 'http_proxy', 'all_proxy'] as const;
const SYSTEM_PROXY_LOOPBACK_NO_PROXY = ['127.0.0.1', 'localhost', '::1'] as const;
const ALLOWED_SYSTEM_PROXY_PROTOCOLS = new Set(['http:', 'https:', 'socks:', 'socks5:']);
const WIN_INTERNET_SETTINGS_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings';
const SYSTEM_PROXY_TTL_MS = 15_000;
const DEFAULT_SCUTIL_PROXY_TIMEOUT_MS = 1_500;
const DEFAULT_WIN_PROXY_REG_TIMEOUT_MS = 2_000;
const MAX_ENV_FRAME_BYTES = 1024 * 1024;
const SHELL_ENV_TTL_MS = 30 * 60_000;
const OEM_CODE_PAGE_KEY = 'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Nls\\CodePage';
const OEM_CODE_PAGE_QUERY_TIMEOUT_MS = 1_000;
const MIXED_LINE_DECODE_MAX_BYTES = 512 * 1024;
const MIXED_LINE_DECODE_TAIL_BYTES = 64 * 1024;


export const LEAF_SHELL_PATH_PROBE_ENV = 'LEAF_SHELL_PATH_PROBE';

/**
 * Windows OEM code pages supported by Node's built-in WHATWG `TextDecoder`.
 * Non-UTF-8 `reg.exe` / `cmd.exe` outputs on CJK / Cyrillic / Thai / Vietnamese Windows
 * use these encodings (notably CP936 -> `gbk` on Simplified Chinese Windows).
 */
export const WINDOWS_OEM_CODE_PAGE_ENCODINGS: Readonly<Record<string, string>> = {
  '866': 'ibm866',
  '874': 'windows-874',
  '932': 'shift_jis',
  '936': 'gbk',
  '949': 'euc-kr',
  '950': 'big5',
  '1258': 'windows-1258',
  '65001': 'utf-8',
};

export type WindowsOutputEncodingMode = 'utf8-first' | 'oem';

export const CSI_SEQUENCE_RE = /(?:\u001b\[|\u009b)[0-?]*[ -/]*[@-~]/g;
export const ANSI_INTRODUCER_RE = /[\u001b\u0090\u0098\u009b\u009d-\u009f]/;
export const CONTROL_STRING_INTRODUCER_RE = /\u001b[\]P_^X]|[\u0090\u0098\u009d-\u009f]/;
export const OSC_INTRODUCER_RE = /\u001b\]|\u009d/;
export const STRING_INTRODUCER_RE = /\u001b[P_^X]|[\u0090\u0098\u009e\u009f]/;
export const WSL_MOUNT_PATH_RE = /^\/mnt\/[a-z](?:\/|$)/i;
export const MSYS_DRIVE_PATH_RE = /^\/([a-zA-Z])(?:\/(.*))?$/;
export const SAFE_ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
export const WINDOWS_APPS_SEGMENT_RE = /(?:^|[\\/])windowsapps(?:[\\/]|$)/i;

export interface WindowsExecutableFsOps {
  statSync: (filePath: string) => Pick<fs.Stats, 'isFile'>;
  lstatSync: (filePath: string) => Pick<fs.Stats, 'isDirectory'>;
}

export function isWindowsAppsPath(filePath: string): boolean {
  return WINDOWS_APPS_SEGMENT_RE.test(filePath);
}

/**
 * Checks whether a Windows path points to a launchable executable file, including
 * Microsoft Store / Winget App Execution Aliases (`WindowsApps\*.exe`).
 *
 * App Execution Aliases are `IO_REPARSE_TAG_APPEXECLINK` reparse points: `CreateProcess`
 * launches them directly, while `fs.statSync` may throw `EACCES`/`EINVAL`/`EPERM` (or
 * `ENOENT` under `WindowsApps`) or report `size === 0`. Never reject `size === 0`, and
 * fall back to `!lstatSync(filePath).isDirectory()` when `statSync` cannot follow the alias.
 */
export function isWindowsExecutableFile(
  filePath: string,
  fsOps: Pick<WindowsExecutableFsOps, 'statSync' | 'lstatSync'> = fs,
): boolean {
  try {
    return fsOps.statSync(filePath).isFile();
  } catch (error: unknown) {
    const code =
      error && typeof error === 'object' && 'code' in error
        ? String((error as { code?: unknown }).code ?? '')
        : '';
    if ((code === 'ENOENT' || code === 'ENOTDIR') && !isWindowsAppsPath(filePath)) {
      return false;
    }
    try {
      return !fsOps.lstatSync(filePath).isDirectory();
    } catch {
      return false;
    }
  }
}

export const DEFAULT_DISCOVERABLE_HARNESSES = ['claude', 'codex', 'agy', 'opencode', 'devin', 'kimi', 'pi'] as const;

export interface DiscoveredHarness {
  readonly name: string;
  readonly found: boolean;
  readonly path: string | null;
}

export interface LookPathOptions {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
}

/**
 * Cross-platform environment variable (or case-insensitive record) lookup.
 * Uses a fast exact lookup first, falling back on `platform === 'win32'` to a
 * case-insensitive scan over own keys.
 */
export function readEnvVar<T = string>(
  env: Readonly<Record<string, T | undefined>>,
  key: string,
  platform: NodeJS.Platform = process.platform,
): T | undefined {
  if (Object.hasOwn(env, key)) {
    const direct = env[key];
    if (direct !== undefined) return direct;
  }
  if (platform !== 'win32') return undefined;
  const lower = key.toLowerCase();
  for (const k of Object.keys(env)) {
    if (k.toLowerCase() === lower) {
      const val = env[k];
      if (val !== undefined) return val;
    }
  }
  return undefined;
}

/**
 * Reads `PATH` safely across platforms.
 * On Windows (`platform === 'win32'`), merges all case-variant `PATH`/`Path`/`path` own keys
 * (uppercase `PATH` first if present, then remaining variants in key order) with case-insensitive
 * deduplication so mixed-case inputs like `{ Path: 'C:\\Windows\\System32', PATH: 'C:\\Tools' }`
 * or `{ PATH: '', Path: 'C:\\Windows\\System32' }` never drop system directories.
 * On POSIX, reads exact `env.PATH`.
 */
export function readPathEnv(
  env: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform !== 'win32') {
    return Object.hasOwn(env, 'PATH') && typeof env.PATH === 'string' ? env.PATH : '';
  }
  const values: string[] = [];
  if (Object.hasOwn(env, 'PATH') && typeof env.PATH === 'string' && env.PATH.trim()) {
    values.push(env.PATH);
  }
  for (const key of Object.keys(env)) {
    if (key === 'PATH' || key.toLowerCase() !== 'path') continue;
    const val = env[key];
    if (typeof val === 'string' && val.trim()) {
      values.push(val);
    }
  }
  if (values.length === 0) return '';
  if (values.length === 1) return values[0]!;
  const seen = new Set<string>();
  const merged: string[] = [];
  for (const raw of values) {
    for (const part of raw.split(';')) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      const norm = normalizePathSegment(trimmed, 'win32').replace(/[\\/]+$/, '').toLowerCase();
      if (!norm || seen.has(norm)) continue;
      seen.add(norm);
      merged.push(trimmed);
    }
  }
  return merged.join(';');
}

export function isExecutableFilePosix(filePath: string): boolean {
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile()) return false;
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Cross-platform executable lookup across PATH (and PATHEXT on Windows).
 * On Windows, skips directories and extensionless Unix wrapper scripts (no shebang support),
 * supports Microsoft Store / WinGet `WindowsApps` reparse-point aliases, and appends `.ps1`
 * at the end of `PATHEXT` as a fallback when not already listed.
 */
export function lookPath(command: string, opts: LookPathOptions = {}): string | null {
  const trimmed = command.trim();
  if (!trimmed) return null;
  const plat = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  const pathMod = plat === 'win32' ? path.win32 : path.posix;
  const sep = plat === 'win32' ? ';' : ':';

  const hasSeparator = trimmed.includes('/') || (plat === 'win32' && trimmed.includes('\\'));
  const pathRaw = readPathEnv(env, plat);
  const dirs = hasSeparator
    ? ['']
    : pathRaw.split(sep).map((d) => d.trim().replace(/^"|"$/g, '')).filter(Boolean);

  if (plat === 'win32') {
    const pathextRaw = readEnvVar(env, 'PATHEXT', 'win32') || '.COM;.EXE;.BAT;.CMD';
    const parsedExts = pathextRaw
      .split(';')
      .map((e) => e.trim().toLowerCase())
      .filter((e) => e.startsWith('.') && e.length > 1);
    const exts: string[] = [];
    const seenExts = new Set<string>();
    for (const ext of parsedExts.length > 0 ? parsedExts : ['.com', '.exe', '.bat', '.cmd']) {
      if (seenExts.has(ext)) continue;
      seenExts.add(ext);
      exts.push(ext);
    }
    if (!seenExts.has('.ps1')) {
      exts.push('.ps1');
    }
    const cmdExt = pathMod.extname(trimmed).toLowerCase();
    const candidatesExt = cmdExt ? [''] : exts;
    const hostJoin = process.platform === 'win32' ? path.win32.join : path.join;

    for (const dir of dirs) {
      const base = hasSeparator ? trimmed : hostJoin(dir, trimmed);
      for (const ext of candidatesExt) {
        const full = stripWindowsLongPathPrefix(`${base}${ext}`);
        // Reject extensionless Unix shims on Windows.
        if (!pathMod.extname(full)) continue;
        if (isWindowsExecutableFile(full)) return resolveCanonicalBinPath(full);
      }
    }
    return null;
  }

  for (const dir of dirs) {
    const full = hasSeparator ? trimmed : pathMod.join(dir, trimmed);
    if (isExecutableFilePosix(full)) return resolveCanonicalBinPath(full);
  }
  return null;
}

export const NATIVE_EXECUTABLE_MAGIC: readonly (readonly number[])[] = [
  [0x7f, 0x45, 0x4c, 0x46], // ELF
  [0xcf, 0xfa, 0xed, 0xfe], // Mach-O 64-bit LE
  [0xfe, 0xed, 0xfa, 0xcf], // Mach-O 64-bit BE
  [0xce, 0xfa, 0xed, 0xfe], // Mach-O 32-bit LE
  [0xfe, 0xed, 0xfa, 0xce], // Mach-O 32-bit BE
  [0xca, 0xfe, 0xba, 0xbe], // Mach-O universal BE
  [0xbe, 0xba, 0xfe, 0xca], // Mach-O universal LE
  [0x4d, 0x5a], // Windows PE (MZ)
];

/**
 * Returns true if the target file begins with a compiled native executable header
 * (ELF, Mach-O, or Windows PE). Compiled binaries do not execute via `#!/usr/bin/env node`
 * and therefore should not reorder PATH for sibling Node pairing.
 */
export function isNativeExecutable(filePath: string): boolean {
  let fd: number | null = null;
  try {
    fd = fs.openSync(filePath, 'r');
    const head = Buffer.alloc(4);
    const bytesRead = fs.readSync(fd, head, 0, head.length, 0);
    return NATIVE_EXECUTABLE_MAGIC.some(
      (magic) => bytesRead >= magic.length && magic.every((byte, idx) => head[idx] === byte),
    );
  } catch {
    return false;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close errors
      }
    }
  }
}

export function isAbsoluteForPlatform(target: string, platform: NodeJS.Platform): boolean {
  if (!target) return false;
  if (platform === 'win32') {
    return (
      /^[A-Za-z]:[\\/]/.test(target) ||
      /^\\\\[^\\]+\\[^\\]+/.test(target) ||
      (process.platform !== 'win32' && path.posix.isAbsolute(target))
    );
  }
  return path.posix.isAbsolute(target);
}

export function dirnameForPlatform(target: string, platform: NodeJS.Platform): string {
  if (platform === 'win32' && !target.startsWith('/')) {
    return path.win32.dirname(target);
  }
  return path.dirname(target);
}

export function firstWindowsPathEnvKey(env: NodeJS.ProcessEnv): string {
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() === 'path' && env[key] !== undefined) {
      return key;
    }
  }
  return 'Path';
}

export function normalizePathSegment(segment: string, platform: NodeJS.Platform): string {
  const trimmed = segment.trim();
  if (platform !== 'win32') return trimmed;
  return trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')
    ? trimmed.slice(1, -1).trim()
    : trimmed;
}

/**
 * Pairs a script-based CLI (e.g. nvm/fnm/Homebrew `claude`/`codex` with `#!/usr/bin/env node` or
 * `.cmd` shim) with a compatible sibling `node` directory when PATH does not already select a
 * modern runtime. Also ensures script CLIs launched under a minimal GUI PATH (with no `node` on
 * PATH at all) receive a runnable fallback Node runtime directory so `#!/usr/bin/env node` never
 * crashes with exit code 127. Also strips Windows alternate-case `Path`/`PATH` twins.
 */
export function withCliRuntimeOnPath<T extends NodeJS.ProcessEnv>(
  commandPath: string,
  env: T,
  opts: {
    readonly platform?: NodeJS.Platform;
    readonly hostNodeDir?: string | null;
  } = {},
): T {
  const platform = opts.platform ?? process.platform;
  const trimmed = commandPath.trim();
  if (!trimmed) return env;

  const resolvedCommand = isAbsoluteForPlatform(trimmed, platform)
    ? trimmed
    : lookPath(trimmed, { platform, env });
  if (!resolvedCommand || !isAbsoluteForPlatform(resolvedCommand, platform)) {
    return env;
  }

  if (isNativeExecutable(resolvedCommand)) {
    return env;
  }

  const commandDir = dirnameForPlatform(resolvedCommand, platform);
  const pathKey = platform === 'win32' ? firstWindowsPathEnvKey(env) : 'PATH';
  const sep = platform === 'win32' ? ';' : path.delimiter;
  const rawPath =
    readPathEnv(env, platform) ||
    (platform === process.platform ? readPathEnv(process.env, platform) : '');
  const segments = rawPath
    .split(sep)
    .map((entry) => normalizePathSegment(entry, platform))
    .filter(Boolean);

  const alternateCasePathKeys =
    platform === 'win32'
      ? Object.keys(env).filter((k) => k !== pathKey && k.toLowerCase() === 'path')
      : [];

  // lookPath canonicalizes bin directories, but PATH can still contain fnm/nvm
  // aliases or Darwin's /tmp. Compare identities without rewriting unrelated entries.
  const dirKey = (dir: string): string => {
    if (platform === 'win32') return dir.toLowerCase();
    if (!path.posix.isAbsolute(dir)) return dir;
    try {
      return fs.realpathSync.native(dir);
    } catch {
      return dir;
    }
  };

  const finalizePath = (nextSegments: readonly string[]): T => {
    const deduped: string[] = [];
    const seen = new Set<string>();
    for (const seg of nextSegments) {
      if (!seg) continue;
      const key = platform === 'win32' ? seg.toLowerCase() : dirKey(seg);
      if (seen.has(key)) continue;
      seen.add(key);
      deduped.push(seg);
    }
    const unchanged =
      deduped.length === segments.length &&
      deduped.every((seg, idx) => seg === segments[idx]) &&
      alternateCasePathKeys.length === 0;
    if (unchanged) return env;
    const paired: NodeJS.ProcessEnv = { ...env, [pathKey]: deduped.join(sep) };
    for (const twin of alternateCasePathKeys) {
      delete paired[twin];
    }
    return paired as T;
  };

  // Preserve a modern Node selected by the user. Leaf's bundled Node is only
  // a fallback: its ABI can differ from the CLI's sibling even on Node 22+.
  const siblingNode = resolveNodeRuntimeInDirectory(commandDir, platform);
  if (isCompatibleNode(siblingNode)) {
    const commandKey = dirKey(commandDir);
    const otherDirs: string[] = [];
    let foundNode = false;
    for (const segment of segments) {
      const key = dirKey(segment);
      if (key === commandKey) {
        foundNode = true;
        continue;
      }
      otherDirs.push(segment);
      if (foundNode) continue;
      const node = resolveNodeRuntimeInDirectory(segment, platform);
      if (!node) continue;
      if (!key.endsWith('/resources/runtime/node/bin') && isCompatibleNode(node)) return env;
      foundNode = true;
    }
    return finalizePath([commandDir, ...otherDirs]);
  }

  // No compatible sibling Node in `commandDir` (e.g. `~/.npm-global/bin/codex`, `~/.local/bin/codex`,
  // or a sibling older than Node 22). Preserve PATH unchanged whenever PATH already provides any
  // runnable `node`. Only when PATH has zero runnable `node` (e.g. macOS GUI minimal
  // `/usr/bin:/bin:/usr/sbin:/sbin`) append a fallback runtime dir so `#!/usr/bin/env node` succeeds.
  if (segments.some((segment) => hasRunnableSiblingNode(segment, platform))) {
    return env;
  }

  const fallbackDirs: string[] = [];
  const candidateHostNodeDir =
    opts.hostNodeDir !== undefined
      ? opts.hostNodeDir
      : platform === process.platform && typeof process.execPath === 'string' && process.execPath.trim()
        ? dirnameForPlatform(process.execPath, platform)
        : null;
  if (candidateHostNodeDir && hasRunnableSiblingNode(candidateHostNodeDir, platform)) {
    fallbackDirs.push(candidateHostNodeDir);
  }
  if (siblingNode) {
    fallbackDirs.push(commandDir);
  }
  if (fallbackDirs.length === 0) {
    return env;
  }
  return finalizePath([...segments, ...fallbackDirs]);
}

export function posixSingleQuote(arg: string): string {
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

export function fishQuote(arg: string): string {
  return `'${arg.replaceAll('\\', '\\\\').replaceAll("'", "\\'")}'`;
}

export function nuDoubleQuote(arg: string): string {
  // Nushell `"..."` is non-interpolated (only `$"..."` interpolates), so escaping `\` and `"` is exact.
  return `"${arg.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`;
}

export function psSingleQuote(arg: string): string {
  return `'${arg.replaceAll("'", "''")}'`;
}

export type PosixShellFamily = 'posix' | 'fish' | 'nu' | 'pwsh';

export interface PosixShellInvocation {
  readonly args: string[];
  readonly shellFamily: PosixShellFamily;
}

/**
 * Builds a shell-native interactive login command invocation (`-i -l -c`, or `-Login -Command`
 * for PowerShell on POSIX) for POSIX shells (`bash`/`zsh`/`sh`/`ksh`/`dash`/`ash`), `fish`,
 * Nushell (`nu`), and PowerShell (`pwsh`/`powershell`), clearing any `DEBUG` trap on supporting
 * POSIX shells and expanding `~` entries in Nushell's list `$env.PATH`.
 */
export function buildPosixShellInvocation(
  shellPath: string,
  execPath: string,
  execArgs: readonly string[],
  opts: { readonly useExec?: boolean } = {},
): PosixShellInvocation {
  const normalizedBase = path.posix
    .basename(shellPath.replaceAll('\\', '/'))
    .toLowerCase()
    .replace(/\.exe$/, '');

  if (/^(?:pwsh|powershell)(?:-preview)?$/u.test(normalizedBase)) {
    const invoked = [psSingleQuote(execPath), ...execArgs.map((arg) => psSingleQuote(arg))].join(' ');
    return {
      args: ['-Login', '-Command', `& ${invoked}`],
      shellFamily: 'pwsh',
    };
  }

  if (normalizedBase === 'nu') {
    // Expand leading `~` in Nushell list PATH when present so external child receives real paths.
    const expandNuPath =
      `try { if ($env.PATH? | describe | str starts-with 'list') { ` +
      `$env.PATH = ($env.PATH | each {|p| if ($p | str starts-with '~') { ` +
      `$p | path expand --no-symlink } else { $p } }) } }`;
    const invoked = [
      `^${nuDoubleQuote(execPath)}`,
      ...execArgs.map((arg) => nuDoubleQuote(arg)),
    ].join(' ');
    return {
      args: ['-i', '-l', '-c', `${expandNuPath}; ${invoked}`],
      shellFamily: 'nu',
    };
  }

  if (normalizedBase === 'fish') {
    const prefix = opts.useExec ? 'exec ' : '';
    const invoked = [fishQuote(execPath), ...execArgs.map((arg) => fishQuote(arg))].join(' ');
    return {
      args: ['-i', '-l', '-c', `${prefix}${invoked}`],
      shellFamily: 'fish',
    };
  }

  const prefix = opts.useExec ? 'exec ' : '';
  const invoked = [posixSingleQuote(execPath), ...execArgs.map((arg) => posixSingleQuote(arg))].join(' ');
  // Guard `trap - DEBUG` with a subshell `if` so shells without DEBUG traps (dash / OpenBSD sh)
  // stay exit-0 even under `set -e`, while bash/zsh/ksh drop any noisy DEBUG trap before exec.
  const clearDebugTrap = DEBUG_TRAP_POSIX_SHELLS.has(normalizedBase)
    ? 'if (trap - DEBUG) 2>/dev/null; then trap - DEBUG; fi; '
    : '';
  return {
    args: ['-i', '-l', '-c', `${clearDebugTrap}${prefix}${invoked}`],
    shellFamily: 'posix',
  };
}
