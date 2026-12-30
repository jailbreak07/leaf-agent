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
} from './ipc-endpoint.ts';
import {
  hasRunnableSiblingNode,
  isCompatibleNode,
  resolveCanonicalBinPath,
  resolveNodeRuntimeInDirectory,
  stripWindowsLongPathPrefix,
} from './paths.ts';
import { reapProcessTree } from './process-tree.ts';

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

const CSI_SEQUENCE_RE = /(?:\u001b\[|\u009b)[0-?]*[ -/]*[@-~]/g;
const ANSI_INTRODUCER_RE = /[\u001b\u0090\u0098\u009b\u009d-\u009f]/;
const CONTROL_STRING_INTRODUCER_RE = /\u001b[\]P_^X]|[\u0090\u0098\u009d-\u009f]/;
const OSC_INTRODUCER_RE = /\u001b\]|\u009d/;
const STRING_INTRODUCER_RE = /\u001b[P_^X]|[\u0090\u0098\u009e\u009f]/;
const WSL_MOUNT_PATH_RE = /^\/mnt\/[a-z](?:\/|$)/i;
const MSYS_DRIVE_PATH_RE = /^\/([a-zA-Z])(?:\/(.*))?$/;
const SAFE_ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const WINDOWS_APPS_SEGMENT_RE = /(?:^|[\\/])windowsapps(?:[\\/]|$)/i;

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

function isExecutableFilePosix(filePath: string): boolean {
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

const NATIVE_EXECUTABLE_MAGIC: readonly (readonly number[])[] = [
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

function isAbsoluteForPlatform(target: string, platform: NodeJS.Platform): boolean {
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

function dirnameForPlatform(target: string, platform: NodeJS.Platform): string {
  if (platform === 'win32' && !target.startsWith('/')) {
    return path.win32.dirname(target);
  }
  return path.dirname(target);
}

function firstWindowsPathEnvKey(env: NodeJS.ProcessEnv): string {
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() === 'path' && env[key] !== undefined) {
      return key;
    }
  }
  return 'Path';
}

function normalizePathSegment(segment: string, platform: NodeJS.Platform): string {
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

function posixSingleQuote(arg: string): string {
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

function fishQuote(arg: string): string {
  return `'${arg.replaceAll('\\', '\\\\').replaceAll("'", "\\'")}'`;
}

function nuDoubleQuote(arg: string): string {
  // Nushell `"..."` is non-interpolated (only `$"..."` interpolates), so escaping `\` and `"` is exact.
  return `"${arg.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`;
}

function psSingleQuote(arg: string): string {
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

function stripControlStrings(value: string, osc: boolean): string {
  if (!(osc ? OSC_INTRODUCER_RE : STRING_INTRODUCER_RE).test(value)) {
    return value;
  }
  let out = '';
  let spanStart = 0;
  let changed = false;

  for (let i = 0; i < value.length; i += 1) {
    const unit = value.charCodeAt(i);
    let width = 0;
    if (unit === 0x1b) {
      const next = value.charCodeAt(i + 1);
      if (osc ? next === 0x5d : next === 0x50 || next === 0x5f || next === 0x5e || next === 0x58) {
        width = 2;
      }
    } else if (osc ? unit === 0x9d : unit === 0x90 || unit === 0x98 || unit === 0x9e || unit === 0x9f) {
      width = 1;
    }
    if (!width) continue;

    let end = -1;
    for (let j = i + width; j < value.length; j += 1) {
      const c = value.charCodeAt(j);
      if (osc && c === 0x07) {
        end = j + 1;
        break;
      }
      if (c === 0x9c) {
        end = j + 1;
        break;
      }
      if (c === 0x1b && value.charCodeAt(j + 1) === 0x5c) {
        end = j + 2;
        break;
      }
    }
    if (end === -1) continue;
    changed = true;
    out += value.slice(spanStart, i);
    spanStart = end;
    i = end - 1;
  }

  if (!changed) return value;
  return out + value.slice(spanStart);
}

function stripGenericEscapes(value: string): string {
  let index = value.indexOf('\u001b');
  if (index === -1) return value;
  let out = '';
  let spanStart = 0;
  let changed = false;

  while (index !== -1) {
    let end = index + 1;
    let unit = value.charCodeAt(end);
    while (unit >= 0x20 && unit <= 0x2f) {
      end += 1;
      unit = value.charCodeAt(end);
    }
    if (unit >= 0x30 && unit <= 0x7e) {
      changed = true;
      out += value.slice(spanStart, index);
      end += 1;
      spanStart = end;
    }
    index = value.indexOf('\u001b', end);
  }

  return changed ? out + value.slice(spanStart) : value;
}

/**
 * Strips ANSI escape sequences (OSC, DCS/APC/PM/SOS, CSI, and 2/3-byte ESC sequences)
 * in linear time without backtracking, preserving plain text, tabs, and line breaks.
 */
export function stripAnsiEscapeSequences(value: string): string {
  if (!value || !ANSI_INTRODUCER_RE.test(value)) return value;
  const stripped = CONTROL_STRING_INTRODUCER_RE.test(value)
    ? stripControlStrings(stripControlStrings(value, true), false)
    : value;
  const withoutCsi = stripped.replace(CSI_SEQUENCE_RE, '');
  return stripGenericEscapes(withoutCsi);
}

/**
 * Resolves a WHATWG `TextDecoder` for a supported Windows OEM code page (e.g. `936` -> `gbk`).
 */
export function textDecoderForWindowsOemCodePage(
  codePage: string | number | null | undefined,
): TextDecoder | null {
  if (codePage === null || codePage === undefined) return null;
  const key = String(codePage).trim();
  const encoding = WINDOWS_OEM_CODE_PAGE_ENCODINGS[key];
  if (!encoding) return null;
  try {
    return new TextDecoder(encoding);
  } catch {
    return null;
  }
}

export function parseWindowsOemCodePageRegOutput(stdout: string): string | null {
  const match = /^\s*OEMCP\s+REG_SZ\s+(\d+)\s*$/im.exec(stdout);
  return match?.[1] ?? null;
}

let cachedWindowsOemCodePage: Promise<string | null> | undefined;

export async function queryWindowsOemCodePage(opts: {
  readonly timeoutMs?: number;
  readonly regQueryRunner?: (args: readonly string[], timeoutMs: number) => Promise<Buffer | string | null>;
} = {}): Promise<string | null> {
  const timeoutMs = Math.max(100, opts.timeoutMs ?? OEM_CODE_PAGE_QUERY_TIMEOUT_MS);
  const args = ['query', OEM_CODE_PAGE_KEY, '/v', 'OEMCP'] as const;
  if (opts.regQueryRunner) {
    try {
      const raw = await opts.regQueryRunner(args, timeoutMs);
      if (raw === null) return null;
      const text = typeof raw === 'string' ? raw : raw.toString('utf8');
      return parseWindowsOemCodePageRegOutput(text);
    } catch {
      return null;
    }
  }
  return await new Promise<string | null>((resolve) => {
    execFile(
      'reg.exe',
      [...args],
      { windowsHide: true, timeout: timeoutMs, encoding: 'buffer', maxBuffer: 64 * 1024 },
      (err, stdout) => {
        if (err || !stdout || stdout.length === 0) {
          resolve(null);
          return;
        }
        resolve(parseWindowsOemCodePageRegOutput(stdout.toString('utf8')));
      },
    );
  });
}

function readCachedWindowsOemCodePage(): Promise<string | null> {
  cachedWindowsOemCodePage ??= queryWindowsOemCodePage().then((page) => {
    if (!page) {
      // Do not cache transient failures/timeouts so subsequent decodes retry.
      cachedWindowsOemCodePage = undefined;
    }
    return page;
  });
  return cachedWindowsOemCodePage;
}

function toBuffer(bytes: Buffer | Uint8Array): Buffer {
  return Buffer.isBuffer(bytes)
    ? bytes
    : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

function isWindowsUtf8CodePage(codePage: string | number | null | undefined): boolean {
  return codePage !== null && codePage !== undefined && String(codePage).trim() === '65001';
}

function isPrintableAsciiOrWhitespace(bytes: Buffer): boolean {
  for (let i = 0; i < bytes.length; i += 1) {
    const b = bytes[i]!;
    if (b >= 0x20 && b <= 0x7e) continue;
    if (b === 0x09 || b === 0x0a || b === 0x0d) continue;
    return false;
  }
  return true;
}

function isValidIncompleteUtf8Tail(bytes: Buffer, start: number): boolean {
  const lead = bytes[start]!;
  const tailLen = bytes.length - start;
  if (lead >= 0xc2 && lead <= 0xdf) return tailLen < 2;
  if (lead >= 0xe0 && lead <= 0xef) {
    if (tailLen >= 3) return false;
    if (tailLen === 2) {
      const second = bytes[start + 1]!;
      if (lead === 0xe0 && second < 0xa0) return false;
      if (lead === 0xed && second >= 0xa0) return false;
    }
    return true;
  }
  if (lead >= 0xf0 && lead <= 0xf4) {
    if (tailLen >= 4) return false;
    if (tailLen >= 2) {
      const second = bytes[start + 1]!;
      if (lead === 0xf0 && second < 0x90) return false;
      if (lead === 0xf4 && second >= 0x90) return false;
    }
    return true;
  }
  return false;
}

/**
 * Checks whether `bytes` is valid UTF-8 even if a process kill/flush truncated a trailing multi-byte sequence.
 */
function isUtf8BeforeCutCharacter(bytes: Buffer): boolean {
  for (let length = 1; length <= Math.min(3, bytes.length); length += 1) {
    const start = bytes.length - length;
    const byte = bytes[start]!;
    if ((byte & 0xc0) !== 0x80) {
      const cutLength = isValidIncompleteUtf8Tail(bytes, start) ? length : 0;
      return isUtf8(bytes.subarray(0, bytes.length - cutLength));
    }
  }
  return isUtf8(bytes);
}

function decodeMixedOutputLines(bytes: Buffer, oemDecoder: TextDecoder): string {
  const lines: string[] = [];
  let lineStart = 0;
  for (let i = 0; i <= bytes.length; i += 1) {
    if (i < bytes.length && bytes[i] !== 0x0a) continue;
    const line = bytes.subarray(lineStart, i);
    const utf8 = i === bytes.length ? isUtf8BeforeCutCharacter(line) : isUtf8(line);
    lines.push(utf8 ? line.toString('utf8') : oemDecoder.decode(line));
    lineStart = i + 1;
  }
  return lines.join('\n');
}

/**
 * Decodes Windows subprocess (`reg.exe`, `cmd.exe`, PowerShell, CLI) raw bytes safely:
 * - `encodingMode: 'utf8-first'` (default): preserves valid UTF-8 lines as UTF-8 and falls back
 *   line-by-line to the Windows OEM code page (`936 -> gbk`, `932 -> shift_jis`, `65001 -> utf-8`, etc.).
 * - `encodingMode: 'oem'`: decodes directly with the resolved Windows OEM code page (skipping the
 *   UTF-8-first heuristic so dual-valid UTF-8/GBK byte pairs like `0xC2 0xA9` are not misread as `©`),
 *   while honoring Windows UTF-8 code page `65001`.
 */
function canFastDecodeAsUtf8(
  buf: Buffer,
  mode: WindowsOutputEncodingMode,
  oemCodePage: string | number | null | undefined,
): boolean {
  if (isWindowsUtf8CodePage(oemCodePage)) return true;
  return mode === 'oem' ? isPrintableAsciiOrWhitespace(buf) : isUtf8BeforeCutCharacter(buf);
}

export function decodeWindowsSubprocessOutput(
  bytes: Buffer | Uint8Array,
  opts: {
    readonly oemCodePage?: string | number | null;
    readonly platform?: NodeJS.Platform;
    readonly encodingMode?: WindowsOutputEncodingMode;
  } = {},
): string {
  const buf = toBuffer(bytes);
  if (buf.length === 0) return '';
  const mode: WindowsOutputEncodingMode = opts.encodingMode ?? 'utf8-first';
  if (canFastDecodeAsUtf8(buf, mode, opts.oemCodePage)) return buf.toString('utf8');
  const hasExplicitCodePage = opts.oemCodePage !== undefined && opts.oemCodePage !== null;
  const plat = opts.platform ?? process.platform;
  if (!hasExplicitCodePage && plat !== 'win32') return buf.toString('utf8');
  const oemDecoder = textDecoderForWindowsOemCodePage(opts.oemCodePage);
  if (!oemDecoder) return buf.toString('utf8');
  if (mode === 'oem') return oemDecoder.decode(buf);
  if (buf.length <= MIXED_LINE_DECODE_MAX_BYTES) {
    return decodeMixedOutputLines(buf, oemDecoder);
  }
  const newline = buf.indexOf(0x0a, buf.length - MIXED_LINE_DECODE_TAIL_BYTES - 1);
  const start = newline === -1 ? buf.length : newline + 1;
  return buf.toString('utf8', 0, start) + decodeMixedOutputLines(buf.subarray(start), oemDecoder);
}

/**
 * Async `reg.exe` / Windows subprocess byte decoder:
 * - `encodingMode: 'utf8-first'` (default): returns UTF-8 immediately when valid, otherwise resolves
 *   system `OEMCP` (cached on success) and decodes line-by-line.
 * - `encodingMode: 'oem'`: resolves system `OEMCP` for any non-ASCII bytes and decodes directly with
 *   that code page (`65001` -> UTF-8, `936` -> GBK, etc.) without UTF-8-first mis-decoding.
 */
export async function decodeWindowsRegExeOutput(
  bytes: Buffer | Uint8Array,
  opts: {
    readonly oemCodePage?: string | number | null;
    readonly platform?: NodeJS.Platform;
    readonly queryOemCodePage?: () => Promise<string | null>;
    readonly encodingMode?: WindowsOutputEncodingMode;
  } = {},
): Promise<string> {
  const buf = toBuffer(bytes);
  if (buf.length === 0) return '';
  const mode: WindowsOutputEncodingMode = opts.encodingMode ?? 'utf8-first';
  if (canFastDecodeAsUtf8(buf, mode, opts.oemCodePage)) return buf.toString('utf8');
  const plat = opts.platform ?? process.platform;
  let codePage: string | number | null | undefined = opts.oemCodePage;
  if (codePage === undefined) {
    if (opts.queryOemCodePage) {
      codePage = await opts.queryOemCodePage().catch(() => null);
    } else if (plat === 'win32') {
      codePage = await readCachedWindowsOemCodePage();
    } else {
      codePage = null;
    }
  }
  return decodeWindowsSubprocessOutput(buf, {
    oemCodePage: codePage,
    platform: plat,
    encodingMode: mode,
  });
}

/**
 * Expands Windows `%VAR%` references with exact `ExpandEnvironmentStrings` semantics
 * (unmatched `%` tokens do not consume the opening `%` of a following `%VAR%`, e.g. `100%;%SystemRoot%`),
 * up to 4 passes for nested references using case-insensitive lookup.
 */
export function expandWindowsEnvVarsExact(
  rawValue: string,
  envLookup: Readonly<Record<string, string | undefined>> | ReadonlyMap<string, string>,
): string {
  if (!rawValue.includes('%')) return rawValue;
  const ciMap = new Map<string, string>();
  if (envLookup instanceof Map) {
    for (const [k, v] of envLookup.entries()) {
      ciMap.set(k.toLowerCase(), v);
    }
  } else {
    for (const [k, v] of Object.entries(envLookup)) {
      if (typeof v === 'string') {
        ciMap.set(k.toLowerCase(), v);
      }
    }
  }

  let current = rawValue;
  for (let pass = 0; pass < 4; pass += 1) {
    if (!current.includes('%')) break;
    const parts = current.split('%');
    let result = parts[0]!;
    let changed = false;
    for (let i = 1; i < parts.length; i += 1) {
      const name = parts[i]!;
      const replacement = i + 1 < parts.length && name.length > 0 ? ciMap.get(name.toLowerCase()) : undefined;
      if (replacement === undefined) {
        result += `%${name}`;
      } else {
        i += 1;
        changed = true;
        result += replacement + parts[i]!;
      }
    }
    current = result;
    if (!changed) break;
  }
  return current;
}

/**
 * Builds a PowerShell command that loads `$PROFILE` (callers must NOT pass `-NoProfile`),
 * forces UTF-8 stdout without BOM, merges `Process` (`$PROFILE` prepends like `fnm`/`mise`/`conda`),
 * `User` (`HKCU`), and `Machine` (`HKLM`) `PATH` + critical env vars, and writes framed JSON.
 */
export function buildWindowsPowerShellEnvCaptureCommand(
  marker: string,
  criticalKeys: readonly string[],
): string {
  const safeKeys = criticalKeys.filter((k) => SAFE_ENV_NAME_RE.test(k));
  const wantsSystemProxyFallback = safeKeys.some((k) => /^(?:HTTPS?_PROXY|ALL_PROXY)$/i.test(k));
  const mid = Math.max(1, Math.floor(marker.length / 2));
  const markerPart1 = marker.slice(0, mid).replaceAll("'", "''");
  const markerPart2 = marker.slice(mid).replaceAll("'", "''");
  const keysLiteral = safeKeys.map((k) => `'${k}'`).join(',');

  return [
    "$ErrorActionPreference = 'SilentlyContinue'",
    "try { [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false) } catch {}",
    `$__leafMarker = '${markerPart1}' + '${markerPart2}'`,
    '$__leafMap = @{}',
    // F-08: Hydrate newly registered Machine/User env vars into the current Process block before
    // expanding REG_EXPAND_SZ `Path` entries, so freshly installed tools (`%VOLTA_HOME%\bin`,
    // `%SCOOP%\shims`, `%NVM_SYMLINK%`) expand against up-to-date `HKLM`/`HKCU` variables rather
    // than a stale inherited `explorer.exe` process environment.
    "$__leafRegVars = @{}; foreach ($__scope in @('Machine','User')) { try { $__vars = [Environment]::GetEnvironmentVariables($__scope); foreach ($__ek in $__vars.Keys) { $__eks = [string]$__ek; if ($__eks -and $__eks -notmatch '^(?i)path$') { $__evs = [string]$__vars[$__ek]; if (-not [string]::IsNullOrEmpty($__evs)) { $__leafRegVars[$__eks] = $__evs } } } } catch {} }; for ($__p = 0; $__p -lt 2; $__p++) { foreach ($__rk in @($__leafRegVars.Keys)) { $__cur = [Environment]::GetEnvironmentVariable($__rk,'Process'); if ([string]::IsNullOrEmpty($__cur) -or $__cur.Contains('%')) { [Environment]::SetEnvironmentVariable($__rk, [Environment]::ExpandEnvironmentVariables($__leafRegVars[$__rk]), 'Process') } } }",
    "$__leafProcPath = [Environment]::GetEnvironmentVariable('PATH','Process'); if (-not [string]::IsNullOrEmpty($__leafProcPath)) { $__leafProcPath = [Environment]::ExpandEnvironmentVariables([string]$__leafProcPath) }",
    "$__leafUserPath = try { (Get-Item -LiteralPath 'HKCU:\\Environment' -ErrorAction Stop).GetValue('Path', $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames) } catch { $null }; if ([string]::IsNullOrEmpty($__leafUserPath)) { $__leafUserPath = [Environment]::GetEnvironmentVariable('PATH','User') }; if (-not [string]::IsNullOrEmpty($__leafUserPath)) { $__leafUserPath = [Environment]::ExpandEnvironmentVariables([string]$__leafUserPath) }",
    "$__leafMachinePath = try { (Get-Item -LiteralPath 'HKLM:\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment' -ErrorAction Stop).GetValue('Path', $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames) } catch { $null }; if ([string]::IsNullOrEmpty($__leafMachinePath)) { $__leafMachinePath = [Environment]::GetEnvironmentVariable('PATH','Machine') }; if (-not [string]::IsNullOrEmpty($__leafMachinePath)) { $__leafMachinePath = [Environment]::ExpandEnvironmentVariables([string]$__leafMachinePath) }",
    "$__leafPath = (@($__leafProcPath, $__leafUserPath, $__leafMachinePath) | Where-Object { $_ }) -join ';'",
    "if ($__leafPath.Length -gt 0) { $__leafMap['PATH'] = $__leafPath }",
    ...(safeKeys.length > 0
      ? [
          `foreach ($__k in @(${keysLiteral})) { $__v = @([Environment]::GetEnvironmentVariable($__k,'Process'),[Environment]::GetEnvironmentVariable($__k,'User'),[Environment]::GetEnvironmentVariable($__k,'Machine')) | Where-Object { $_ } | Select-Object -First 1; if ($null -ne $__v -and ([string]$__v).Length -gt 0) { $__leafMap[$__k] = [Environment]::ExpandEnvironmentVariables([string]$__v) } }`,
        ]
      : []),
    ...(wantsSystemProxyFallback
      ? [
          "if (-not ($__leafMap.ContainsKey('HTTP_PROXY') -or $__leafMap.ContainsKey('HTTPS_PROXY') -or $__leafMap.ContainsKey('ALL_PROXY') -or $__leafMap.ContainsKey('http_proxy') -or $__leafMap.ContainsKey('https_proxy') -or $__leafMap.ContainsKey('all_proxy'))) { try { $__is = Get-ItemProperty -LiteralPath 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings' -ErrorAction Stop; if ($__is.ProxyEnable -eq 1 -and -not [string]::IsNullOrWhiteSpace([string]$__is.ProxyServer)) { $__ps = ([string]$__is.ProxyServer).Trim(); $__hp = $null; $__hsp = $null; $__sp = $null; if ($__ps -match '(?:^|[;\\s])(?:http|https|ftp|socks[45]?)\\s*=') { foreach ($__seg in ($__ps -split '[;\\s]+')) { $__eq = $__seg.IndexOf('='); if ($__eq -gt 0) { $__pk = $__seg.Substring(0, $__eq).Trim().ToLowerInvariant(); $__pv = $__seg.Substring($__eq + 1).Trim(); if ($__pv.Length -gt 0) { if ($__pk -eq 'http') { $__hp = if ($__pv -match '://') { $__pv } else { \"http://$__pv\" } } elseif ($__pk -eq 'https') { $__hsp = if ($__pv -match '://') { $__pv } else { \"http://$__pv\" } } elseif ($__pk -match '^socks[45]?$') { $__sp = if ($__pv -match '://') { $__pv } else { \"socks5://$__pv\" } } } } } } else { $__u = if ($__ps -match '://') { $__ps } else { \"http://$__ps\" }; $__hp = $__u; $__hsp = $__u; if ($__u -match '^socks5?://') { $__sp = $__u } }; if (-not $__hp -and -not $__hsp -and $__sp) { $__hp = $__sp; $__hsp = $__sp }; if ($__hp) { $__leafMap['HTTP_PROXY'] = $__hp }; if ($__hsp) { $__leafMap['HTTPS_PROXY'] = $__hsp }; if ($__sp) { $__leafMap['ALL_PROXY'] = $__sp }; if ($__hp -or $__hsp -or $__sp) { $__np = @(); if ($__leafMap.ContainsKey('NO_PROXY')) { $__np += ($__leafMap['NO_PROXY'] -split '[,;\\s]+') }; if (-not [string]::IsNullOrWhiteSpace([string]$__is.ProxyOverride)) { $__np += (([string]$__is.ProxyOverride) -split '[;,\\s]+') }; $__np += @('127.0.0.1','localhost','::1'); $__seen = @{}; $__outNp = @(); foreach ($__t in $__np) { $__tt = ([string]$__t).Trim(); if ($__tt.Length -gt 0 -and $__tt.ToLowerInvariant() -ne '<local>') { $__nk = if ($__tt.ToLowerInvariant() -eq '[::1]') { '::1' } else { $__tt.ToLowerInvariant() }; if (-not $__seen.ContainsKey($__nk)) { $__seen[$__nk] = $true; $__outNp += $__tt } } }; $__leafMap['NO_PROXY'] = ($__outNp -join ',') } } } catch {} }",
        ]
      : []),
    '[Console]::Write($__leafMarker)',
    '[Console]::Write(($__leafMap | ConvertTo-Json -Compress))',
    '[Console]::Write($__leafMarker)',
  ].join('; ');
}

/**
 * Builds a Windows Git Bash login-shell command that clears `DEBUG` traps and converts
 * `$PATH` to Windows native semicolon-delimited paths via `cygpath -wp "$PATH"`.
 */
export function buildWindowsGitBashPathCaptureCommand(marker: string): string {
  const mid = Math.max(1, Math.floor(marker.length / 2));
  const p1 = posixSingleQuote(marker.slice(0, mid));
  const p2 = posixSingleQuote(marker.slice(mid));
  return (
    `if (trap - DEBUG) 2>/dev/null; then trap - DEBUG; fi; ` +
    `printf '%s%s' ${p1} ${p2}; ` +
    `cygpath -wp "$PATH" 2>/dev/null || printf '%s' "$PATH"; ` +
    `printf '%s%s' ${p1} ${p2}`
  );
}

/**
 * Parses Windows Git Bash `cygpath -wp` (or fallback MSYS `/c/...`) framed PATH output,
 * stripping ANSI escape sequences, converting residual MSYS drive prefixes to Windows paths,
 * removing WSL `/mnt/[a-z]/` entries, and deduplicating case-insensitively.
 */
export function parseWindowsGitBashPathOutput(raw: string, marker: string): string[] {
  const cleaned = stripAnsiEscapeSequences(raw);
  const pieces = cleaned.split(marker);
  if (pieces.length < 3) return [];

  // Scan from the last framed segment backwards so any earlier trap/banner noise is ignored.
  let payload = '';
  for (let i = pieces.length - 2; i >= 1; i -= 1) {
    const candidate = (pieces[i] ?? '').trim();
    if (candidate) {
      payload = candidate;
      break;
    }
  }
  if (!payload) return [];

  // Only split on `:` when payload is purely POSIX/MSYS colon-delimited (never split a single `C:\...` path).
  const isColonDelimitedMsys =
    !payload.includes(';') && !/^[A-Za-z]:[\\/]/.test(payload) && /(?:^|:)\//.test(payload);
  const rawSegments = payload.split(isColonDelimitedMsys ? ':' : ';');

  const seen = new Set<string>();
  const out: string[] = [];
  for (const rawSeg of rawSegments) {
    let seg = rawSeg.trim().replace(/^"|"$/g, '');
    if (!seg || WSL_MOUNT_PATH_RE.test(seg)) continue;
    const msysMatch = MSYS_DRIVE_PATH_RE.exec(seg);
    if (msysMatch) {
      const drive = msysMatch[1]!.toUpperCase();
      const rest = (msysMatch[2] ?? '').replaceAll('/', '\\');
      seg = rest ? `${drive}:\\${rest}` : `${drive}:\\`;
    } else if (seg.startsWith('/')) {
      // Unmapped MSYS POSIX root path (e.g. /usr/bin) cannot be resolved by native Windows children.
      continue;
    }
    const norm = seg.toLowerCase().replace(/[\\/]+$/, '');
    if (!norm || seen.has(norm)) continue;
    seen.add(norm);
    out.push(seg);
  }
  return out;
}

export function formatEnvCaptureFrame(nonce: string, env: NodeJS.ProcessEnv): string {
  const parts: string[] = [];
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined || k.includes('=') || k.includes('\0') || v.includes('\0')) continue;
    parts.push(`${k}=${v}`);
  }
  return `LEAF-ENV1 ${nonce}\n${parts.join('\0')}\nLEAF-ENV1-END ${nonce}\n`;
}

export function parseEnvCaptureFrame(raw: string, expectedNonce: string): Record<string, string> | null {
  if (Buffer.byteLength(raw, 'utf8') > MAX_ENV_FRAME_BYTES) return null;
  const header = `LEAF-ENV1 ${expectedNonce}\n`;
  const footer = `\nLEAF-ENV1-END ${expectedNonce}\n`;
  if (!raw.startsWith(header) || !raw.endsWith(footer)) return null;
  const body = raw.slice(header.length, raw.length - footer.length);
  const out: Record<string, string> = {};
  if (body.length === 0) return out;
  for (const entry of body.split('\0')) {
    const eq = entry.indexOf('=');
    if (eq <= 0) return null;
    const key = entry.slice(0, eq);
    if (Object.hasOwn(out, key)) return null; // Reject duplicate keys strictly.
    out[key] = entry.slice(eq + 1);
  }
  return out;
}

/**
 * Hidden helper subcommand `leaf __print-env --nonce <uuid> --sock <path>` used by `capturePosixLoginShellEnv`.
 */
export async function runPrintEnvSubcommand(argv: string[]): Promise<number> {
  let nonce = '';
  let sockPath = '';
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--nonce' && argv[i + 1]) {
      nonce = argv[++i];
    } else if (argv[i] === '--sock' && argv[i + 1]) {
      sockPath = argv[++i];
    }
  }
  if (!nonce || !sockPath) return 2;
  const frame = formatEnvCaptureFrame(nonce, process.env);
  await new Promise<void>((resolve, reject) => {
    const sock = net.createConnection(sockPath);
    sock.once('error', reject);
    sock.once('connect', () => {
      sock.end(frame, 'utf8', () => resolve());
    });
  });
  return 0;
}

let cachedShellEnv: { fingerprint: string; expiresAt: number; env: Record<string, string> } | null = null;
let cachedSystemProxy: { platform: NodeJS.Platform; expiresAt: number; result: SystemProxyDiscoveryResult } | null = null;

export function clearEnvDiscoveryCache(): void {
  cachedShellEnv = null;
  cachedSystemProxy = null;
  cachedWindowsOemCodePage = undefined;
}

export interface SystemProxyDiscoveryResult {
  readonly httpProxy?: string;
  readonly httpsProxy?: string;
  readonly allProxy?: string;
  readonly noProxy: string;
  readonly hasProxy: boolean;
  readonly source: 'explicit_env' | 'macos_scutil' | 'windows_registry' | 'none';
}

export interface DiscoverSystemProxyOptions {
  readonly platform?: NodeJS.Platform;
  readonly timeoutMs?: number;
  readonly bypassCache?: boolean;
  /** Test seam: override macOS `scutil --proxy` execution. */
  readonly scutilRunner?: (timeoutMs: number) => Promise<string | null>;
  /** Test seam: override Windows `reg.exe query` execution for `Internet Settings`. */
  readonly regQueryRunner?: (regKey: string, timeoutMs: number) => Promise<Buffer | string | null>;
  readonly oemCodePage?: string | number | null;
  readonly queryOemCodePage?: () => Promise<string | null>;
}

/**
 * Returns true if `env` already has any explicit proxy server variable (`HTTPS_PROXY`,
 * `HTTP_PROXY`, `ALL_PROXY`, or lowercase / Windows case-insensitive equivalents).
 * Bare `NO_PROXY` alone does not count as an explicit proxy server.
 */
export function hasExplicitProxyEnv(
  env: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform = process.platform,
): boolean {
  for (const key of EXPLICIT_PROXY_SERVER_KEYS) {
    if (Object.hasOwn(env, key)) {
      const val = env[key];
      if (typeof val === 'string' && val.trim().length > 0) return true;
    }
  }
  if (platform === 'win32') {
    for (const key of ['HTTPS_PROXY', 'HTTP_PROXY', 'ALL_PROXY'] as const) {
      const val = readEnvVar(env, key, 'win32');
      if (typeof val === 'string' && val.trim().length > 0) return true;
    }
  }
  return false;
}

function readExistingNoProxy(
  env: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform,
): string | undefined {
  const parts: string[] = [];
  if (Object.hasOwn(env, 'no_proxy') && typeof env.no_proxy === 'string' && env.no_proxy.trim()) {
    parts.push(env.no_proxy.trim());
  }
  if (Object.hasOwn(env, 'NO_PROXY') && typeof env.NO_PROXY === 'string' && env.NO_PROXY.trim()) {
    parts.push(env.NO_PROXY.trim());
  }
  if (parts.length === 0 && platform === 'win32') {
    const winNo = readEnvVar(env, 'NO_PROXY', 'win32');
    if (typeof winNo === 'string' && winNo.trim()) parts.push(winNo.trim());
  }
  return parts.length > 0 ? parts.join(',') : undefined;
}

function mergeSystemProxyNoProxy(...lists: Array<string | undefined | null>): string {
  const seen = new Set<string>();
  const merged: string[] = [];
  const pushToken = (raw: string) => {
    const trimmed = raw.trim();
    if (!trimmed) return;
    const lower = trimmed.toLowerCase();
    if (lower === '<local>') return;
    const key = lower === '[::1]' ? '::1' : lower;
    if (seen.has(key)) return;
    seen.add(key);
    merged.push(trimmed);
  };
  for (const list of lists) {
    if (typeof list !== 'string' || !list.trim()) continue;
    for (const token of list.split(/[,;\s]+/)) {
      pushToken(token);
    }
  }
  for (const loopback of SYSTEM_PROXY_LOOPBACK_NO_PROXY) {
    pushToken(loopback);
  }
  return merged.join(',');
}

function parseValidProxyPort(rawPort: string | number | undefined): number | undefined {
  if (rawPort === undefined) return undefined;
  const text = String(rawPort).trim();
  if (!/^\d+$/.test(text)) return undefined;
  const num = Number.parseInt(text, 10);
  return num >= 1 && num <= 65535 ? num : undefined;
}

function formatSystemProxyEndpoint(
  rawHostOrUrl: string | undefined,
  rawPort?: string | number | undefined,
  defaultScheme: 'http' | 'https' | 'socks5' = 'http',
): string | undefined {
  if (typeof rawHostOrUrl !== 'string') return undefined;
  const trimmed = rawHostOrUrl.trim().replace(/^["']|["']$/g, '').trim();
  if (!trimmed) return undefined;

  const portProvided = rawPort !== undefined && String(rawPort).trim().length > 0;
  const validPort = parseValidProxyPort(rawPort);

  let candidate: string;
  if (trimmed.includes('://')) {
    candidate = trimmed;
  } else {
    // Bare IPv6 host without brackets (e.g. `::1` from `scutil --proxy` HTTPProxy)
    const unbracketedIpv6 = trimmed.includes(':') && !trimmed.startsWith('[') && trimmed.indexOf(':') !== trimmed.lastIndexOf(':');
    const hostPart = unbracketedIpv6 ? `[${trimmed}]` : trimmed;
    const alreadyHasPort =
      !unbracketedIpv6 &&
      (hostPart.startsWith('[') ? /^\[\S+\]:\d+$/.test(hostPart) : /^[^:]+:\d+$/.test(hostPart));
    if (!alreadyHasPort && portProvided && validPort === undefined) {
      return undefined;
    }
    candidate =
      !alreadyHasPort && validPort !== undefined
        ? `${defaultScheme}://${hostPart}:${validPort}`
        : `${defaultScheme}://${hostPart}`;
  }

  try {
    const parsed = new URL(candidate);
    if (!ALLOWED_SYSTEM_PROXY_PROTOCOLS.has(parsed.protocol) || !parsed.hostname) {
      return undefined;
    }
    if (!parsed.port && portProvided) {
      if (validPort === undefined) return undefined;
      parsed.port = String(validPort);
      return parsed.toString().replace(/\/$/, '');
    }
    return candidate.replace(/\/+$/, '');
  } catch {
    return undefined;
  }
}

function isScutilFlagEnabled(raw: string | undefined): boolean {
  if (!raw) return false;
  const norm = raw.trim().toLowerCase();
  return norm === '1' || norm === 'true' || norm === 'yes';
}

/**
 * Parses macOS `scutil --proxy` dictionary output into normalized proxy URLs (`HTTP_PROXY`,
 * `HTTPS_PROXY`, `ALL_PROXY`, `NO_PROXY`). Tracks brace depth so per-interface `__SCOPED__`
 * sub-dictionaries cannot clobber the active global proxy configuration.
 */
export function parseMacOsScutilProxyOutput(
  stdout: string,
  existingNoProxy?: string,
): SystemProxyDiscoveryResult {
  const topLevel: Record<string, string> = {};
  const exceptions: string[] = [];
  let depth = 0;
  let exceptionsDepth = -1;

  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;

    const opens = (line.match(/\{/g) ?? []).length;
    const closes = (line.match(/\}/g) ?? []).length;

    if (depth === 1 && /^ExceptionsList\s*:\s*<array>\s*\{\s*$/.test(line)) {
      depth += opens - closes;
      if (depth === 2) exceptionsDepth = 2;
      continue;
    }

    if (opens === 0 && closes === 0) {
      if (depth === 1) {
        const kv = /^([A-Za-z0-9_]+)\s*:\s*(.*?)\s*$/.exec(line);
        if (kv) {
          topLevel[kv[1]!] = kv[2]!;
        }
      } else if (depth === 2 && exceptionsDepth === 2) {
        const item = /^\d+\s*:\s*(.*?)\s*$/.exec(line);
        if (item && item[1]) {
          exceptions.push(item[1]);
        }
      }
      continue;
    }

    depth = Math.max(0, depth + opens - closes);
    if (exceptionsDepth !== -1 && depth < exceptionsDepth) {
      exceptionsDepth = -1;
    }
  }

  const httpProxy = isScutilFlagEnabled(topLevel.HTTPEnable)
    ? formatSystemProxyEndpoint(topLevel.HTTPProxy, topLevel.HTTPPort, 'http')
    : undefined;
  const httpsProxy = isScutilFlagEnabled(topLevel.HTTPSEnable)
    ? formatSystemProxyEndpoint(topLevel.HTTPSProxy, topLevel.HTTPSPort, 'http')
    : undefined;
  const socksProxy = isScutilFlagEnabled(topLevel.SOCKSEnable)
    ? formatSystemProxyEndpoint(topLevel.SOCKSProxy, topLevel.SOCKSPort, 'socks5')
    : undefined;

  const effectiveHttp = httpProxy ?? (!httpsProxy && socksProxy ? socksProxy : undefined);
  const effectiveHttps = httpsProxy ?? (!httpProxy && socksProxy ? socksProxy : undefined);
  const hasProxy = Boolean(effectiveHttp || effectiveHttps || socksProxy);
  const noProxy = mergeSystemProxyNoProxy(existingNoProxy, exceptions.join(','));

  return {
    ...(effectiveHttp ? { httpProxy: effectiveHttp } : {}),
    ...(effectiveHttps ? { httpsProxy: effectiveHttps } : {}),
    ...(socksProxy ? { allProxy: socksProxy } : {}),
    noProxy,
    hasProxy,
    source: hasProxy ? 'macos_scutil' : 'none',
  };
}

/**
 * Parses Windows `reg.exe query "HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings"`
 * output (`ProxyEnable`, `ProxyServer`, `ProxyOverride`) into normalized proxy URLs.
 */
export function parseWindowsInternetSettingsProxyOutput(
  stdout: string,
  existingNoProxy?: string,
): SystemProxyDiscoveryResult {
  const values: Record<string, string> = {};
  for (const rawLine of stdout.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    const match = /^([A-Za-z0-9_]+)\s+REG_(?:DWORD|QWORD|EXPAND_SZ|SZ)\s+(.*?)\s*$/i.exec(trimmed);
    if (match) {
      values[match[1]!.toLowerCase()] = match[2]!;
    }
  }

  const rawEnable = values.proxyenable?.trim() ?? '';
  const enableNum = /^0x[0-9a-f]+$/i.test(rawEnable)
    ? Number.parseInt(rawEnable, 16)
    : /^\d+$/.test(rawEnable)
      ? Number.parseInt(rawEnable, 10)
      : 0;
  const rawServer = values.proxyserver?.trim() ?? '';
  if (!Number.isFinite(enableNum) || enableNum === 0 || !rawServer) {
    return {
      noProxy: mergeSystemProxyNoProxy(existingNoProxy),
      hasProxy: false,
      source: 'none',
    };
  }

  let httpProxy: string | undefined;
  let httpsProxy: string | undefined;
  let socksProxy: string | undefined;

  if (/(?:^|[;\s])(?:http|https|ftp|socks[45]?)\s*=/i.test(rawServer)) {
    for (const seg of rawServer.split(/[;\s]+/)) {
      const eq = seg.indexOf('=');
      if (eq <= 0) continue;
      const proto = seg.slice(0, eq).trim().toLowerCase();
      const target = seg.slice(eq + 1).trim();
      if (!target) continue;
      if (proto === 'http') {
        httpProxy = formatSystemProxyEndpoint(target, undefined, 'http');
      } else if (proto === 'https') {
        httpsProxy = formatSystemProxyEndpoint(target, undefined, 'http');
      } else if (proto === 'socks' || proto === 'socks5' || proto === 'socks4') {
        socksProxy = formatSystemProxyEndpoint(target, undefined, 'socks5');
      }
    }
  } else {
    const single = formatSystemProxyEndpoint(rawServer, undefined, 'http');
    if (single) {
      httpProxy = single;
      httpsProxy = single;
      if (/^socks5?:\/\//i.test(single)) {
        socksProxy = single;
      }
    }
  }

  const effectiveHttp = httpProxy ?? (!httpsProxy && socksProxy ? socksProxy : undefined);
  const effectiveHttps = httpsProxy ?? (!httpProxy && socksProxy ? socksProxy : undefined);
  const hasProxy = Boolean(effectiveHttp || effectiveHttps || socksProxy);
  const noProxy = mergeSystemProxyNoProxy(existingNoProxy, values.proxyoverride);

  return {
    ...(effectiveHttp ? { httpProxy: effectiveHttp } : {}),
    ...(effectiveHttps ? { httpsProxy: effectiveHttps } : {}),
    ...(socksProxy ? { allProxy: socksProxy } : {}),
    noProxy,
    hasProxy,
    source: hasProxy ? 'windows_registry' : 'none',
  };
}

function runMacOsScutilProxy(timeoutMs: number): Promise<string | null> {
  const scutilBin = fs.existsSync('/usr/sbin/scutil') ? '/usr/sbin/scutil' : 'scutil';
  return new Promise<string | null>((resolve) => {
    execFile(
      scutilBin,
      ['--proxy'],
      { timeout: timeoutMs, encoding: 'utf8', maxBuffer: 128 * 1024 },
      (err, stdout) => {
        if (err || typeof stdout !== 'string' || !stdout.trim()) {
          resolve(null);
          return;
        }
        resolve(stdout);
      },
    );
  });
}

function runWindowsInternetSettingsRegQuery(regKey: string, timeoutMs: number): Promise<Buffer | null> {
  return new Promise<Buffer | null>((resolve) => {
    execFile(
      'reg.exe',
      ['query', regKey],
      { windowsHide: true, timeout: timeoutMs, encoding: 'buffer', maxBuffer: 256 * 1024 },
      (err, stdout) => {
        if (err || !stdout || stdout.length === 0) {
          resolve(null);
          return;
        }
        resolve(stdout);
      },
    );
  });
}

/**
 * Discovers OS-level system proxy settings when `env` has no explicit `HTTPS_PROXY`/`HTTP_PROXY`/`ALL_PROXY`:
 * - macOS (`darwin`): queries `scutil --proxy`.
 * - Windows (`win32`): queries `HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings`.
 * Never throws and never probes OS tools when explicit proxy env vars are already set.
 */
export async function discoverSystemProxy(
  env: Readonly<Record<string, string | undefined>> = process.env,
  opts: DiscoverSystemProxyOptions = {},
): Promise<SystemProxyDiscoveryResult> {
  const plat = opts.platform ?? process.platform;
  const existingNoProxy = readExistingNoProxy(env, plat);
  if (hasExplicitProxyEnv(env, plat)) {
    return {
      noProxy: mergeSystemProxyNoProxy(existingNoProxy),
      hasProxy: true,
      source: 'explicit_env',
    };
  }

  if (plat !== 'darwin' && plat !== 'win32') {
    return {
      noProxy: mergeSystemProxyNoProxy(existingNoProxy),
      hasProxy: false,
      source: 'none',
    };
  }

  const hasCustomSeam = Boolean(opts.scutilRunner || opts.regQueryRunner || opts.queryOemCodePage);
  const useCache = !opts.bypassCache && !hasCustomSeam;
  const now = Date.now();
  if (useCache && cachedSystemProxy && cachedSystemProxy.platform === plat && cachedSystemProxy.expiresAt > now) {
    const cached = cachedSystemProxy.result;
    return {
      ...cached,
      noProxy: mergeSystemProxyNoProxy(existingNoProxy, cached.noProxy),
    };
  }

  let rawResult: SystemProxyDiscoveryResult = {
    noProxy: mergeSystemProxyNoProxy(),
    hasProxy: false,
    source: 'none',
  };

  if (plat === 'darwin') {
    const timeoutMs = Math.max(200, opts.timeoutMs ?? DEFAULT_SCUTIL_PROXY_TIMEOUT_MS);
    const runner = opts.scutilRunner ?? (process.platform === 'darwin' ? runMacOsScutilProxy : async () => null);
    let stdout: string | null = null;
    try {
      stdout = await runner(timeoutMs);
    } catch {
      stdout = null;
    }
    if (stdout) {
      rawResult = parseMacOsScutilProxyOutput(stdout);
    }
  } else if (plat === 'win32') {
    const timeoutMs = Math.max(200, opts.timeoutMs ?? DEFAULT_WIN_PROXY_REG_TIMEOUT_MS);
    const runner =
      opts.regQueryRunner ??
      (process.platform === 'win32' ? runWindowsInternetSettingsRegQuery : async () => null);
    let raw: Buffer | string | null = null;
    try {
      raw = await runner(WIN_INTERNET_SETTINGS_KEY, timeoutMs);
    } catch {
      raw = null;
    }
    if (raw !== null && raw !== '') {
      const decoded =
        typeof raw === 'string'
          ? raw
          : await decodeWindowsRegExeOutput(raw, {
              oemCodePage: opts.oemCodePage,
              queryOemCodePage: opts.queryOemCodePage,
              platform: 'win32',
              encodingMode: 'oem',
            });
      rawResult = parseWindowsInternetSettingsProxyOutput(decoded);
    }
  }

  if (useCache) {
    cachedSystemProxy = {
      platform: plat,
      expiresAt: Date.now() + SYSTEM_PROXY_TTL_MS,
      result: rawResult,
    };
  }

  return {
    ...rawResult,
    noProxy: mergeSystemProxyNoProxy(existingNoProxy, rawResult.noProxy),
  };
}

function applySystemProxyToEnvRecord(
  target: Record<string, string | undefined>,
  discovered: SystemProxyDiscoveryResult,
  platform: NodeJS.Platform,
): void {
  if (!discovered.hasProxy || discovered.source === 'explicit_env') return;
  if (platform === 'win32') {
    const setWin = (upperKey: string, value: string | undefined) => {
      if (!value) return;
      for (const k of Object.keys(target)) {
        if (k.toLowerCase() === upperKey.toLowerCase()) delete target[k];
      }
      target[upperKey] = value;
    };
    setWin('HTTP_PROXY', discovered.httpProxy);
    setWin('HTTPS_PROXY', discovered.httpsProxy);
    setWin('ALL_PROXY', discovered.allProxy);
    setWin('NO_PROXY', discovered.noProxy);
    return;
  }
  if (discovered.httpProxy) {
    target.HTTP_PROXY = discovered.httpProxy;
    target.http_proxy = discovered.httpProxy;
  }
  if (discovered.httpsProxy) {
    target.HTTPS_PROXY = discovered.httpsProxy;
    target.https_proxy = discovered.httpsProxy;
  }
  if (discovered.allProxy) {
    target.ALL_PROXY = discovered.allProxy;
    target.all_proxy = discovered.allProxy;
  }
  target.NO_PROXY = discovered.noProxy;
  target.no_proxy = discovered.noProxy;
}

/**
 * Returns a copy of `baseEnv` hydrated with macOS (`scutil --proxy`) or Windows (`Internet Settings`)
 * system proxy variables ONLY when `baseEnv` has no explicit proxy server variables set.
 * When explicit proxy variables exist or no OS system proxy is enabled, returns `baseEnv` untouched.
 */
export async function resolveEnvWithSystemProxyFallback(
  baseEnv: NodeJS.ProcessEnv = process.env,
  opts: DiscoverSystemProxyOptions = {},
): Promise<NodeJS.ProcessEnv> {
  const plat = opts.platform ?? process.platform;
  if (hasExplicitProxyEnv(baseEnv, plat)) return baseEnv;
  const discovered = await discoverSystemProxy(baseEnv, opts);
  if (!discovered.hasProxy || discovered.source === 'explicit_env') return baseEnv;
  const next: NodeJS.ProcessEnv = { ...baseEnv };
  applySystemProxyToEnvRecord(next, discovered, plat);
  return next;
}

export interface ShellEnvCaptureOptions {
  leafEntryPath: string;
  env?: NodeJS.ProcessEnv;
  shellPath?: string;
  timeoutMs?: number;
  terminateGraceMs?: number;
  platform?: NodeJS.Platform;
  scutilRunner?: DiscoverSystemProxyOptions['scutilRunner'];
}

/**
 * Captures the user's POSIX / Fish / Nushell login shell environment over a private 0700 Unix socket,
 * preserving caller `LEAF_*` authoritative keys and inherited proxy variables.
/**
 * Selects a temp base directory for the ephemeral POSIX login-shell env UDS (`<base>/leaf-se-XXXXXX/s`)
 * that stays safely within the platform `sun_path` byte limit (103B on Darwin, 107B on Linux),
 * falling back to `/tmp` when `tmpDir` (e.g. a nested macOS app container or sandbox `TMPDIR`) is too long.
 */
export function resolveShellEnvProbeTmpBase(
  tmpDir?: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const paths = platform === 'win32' ? path.win32 : path.posix;
  const base = paths.resolve(tmpDir?.trim() || os.tmpdir());
  if (platform === 'win32') return base;
  const worstCaseSockPath = paths.join(base, 'leaf-se-XXXXXX', 's');
  if (
    Buffer.byteLength(worstCaseSockPath, 'utf8') > getPosixSunPathMaxBytes(platform) &&
    Buffer.byteLength(POSIX_FALLBACK_TMP_DIR, 'utf8') < Buffer.byteLength(base, 'utf8')
  ) {
    return POSIX_FALLBACK_TMP_DIR;
  }
  return base;
}

/**
 * Captures the user's POSIX login-shell environment via an ephemeral private UDS (`0700`),
 * never printing secrets to stdout/stderr or passing high file descriptors.
 */
export async function capturePosixLoginShellEnv(
  opts: ShellEnvCaptureOptions,
): Promise<Record<string, string> | null> {
  if (process.platform === 'win32') return null;
  const baseEnv = opts.env ?? process.env;
  const shellPath = opts.shellPath ?? (() => {
    try {
      return os.userInfo().shell || baseEnv.SHELL || '';
    } catch {
      return baseEnv.SHELL || '';
    }
  })();
  const shellName = path.basename(shellPath).toLowerCase();
  if (!shellPath || !ALLOWED_POSIX_SHELLS.has(shellName)) return null;

  const fingerprint = `${baseEnv.PATH ?? ''}\0${shellPath}\0${baseEnv.HOME ?? ''}`;
  const now = Date.now();
  if (cachedShellEnv && cachedShellEnv.fingerprint === fingerprint && cachedShellEnv.expiresAt > now) {
    return { ...cachedShellEnv.env };
  }

  const probeTmpBase = resolveShellEnvProbeTmpBase(baseEnv.TMPDIR);
  const tmpDir = fs.mkdtempSync(path.join(probeTmpBase, 'leaf-se-'));
  const sockPath = path.join(tmpDir, 's');
  const nonce = crypto.randomBytes(16).toString('hex');
  const timeoutMs = Math.max(500, opts.timeoutMs ?? 10_000);
  const terminateGraceMs = Math.max(50, opts.terminateGraceMs ?? 1_500);

  let server: net.Server | null = null;
  let capturedFrame: string | null = null;
  let frameOverflow = false;
  let resolveFrameDone!: () => void;
  const frameDone = new Promise<void>((resolve) => {
    resolveFrameDone = resolve;
  });

  try {
    server = net.createServer((socket) => {
      const chunks: Buffer[] = [];
      let total = 0;
      socket.on('data', (chunk: Buffer) => {
        total += chunk.length;
        if (total > MAX_ENV_FRAME_BYTES) {
          frameOverflow = true;
          socket.destroy();
          resolveFrameDone();
          return;
        }
        chunks.push(chunk);
      });
      socket.on('end', () => {
        if (!frameOverflow && capturedFrame === null) {
          capturedFrame = Buffer.concat(chunks).toString('utf8');
        }
        resolveFrameDone();
      });
      socket.on('error', () => resolveFrameDone());
    });

    await new Promise<void>((resolve, reject) => {
      server!.once('error', reject);
      server!.once('listening', resolve);
      server!.listen(sockPath);
    });

    const invocation = buildPosixShellInvocation(
      shellPath,
      process.execPath,
      [opts.leafEntryPath, '__print-env', '--nonce', nonce, '--sock', sockPath],
      { useExec: true },
    );
    const probeEnv: NodeJS.ProcessEnv = { ...baseEnv, [LEAF_SHELL_PATH_PROBE_ENV]: '1' };
    const child = spawn(shellPath, invocation.args, {
      detached: true,
      stdio: ['ignore', 'ignore', 'ignore'],
      env: probeEnv,
    });
    const childPid = child.pid;

    const exitCode = await new Promise<number | null>((resolve) => {
      let settled = false;
      let cancelReap: (() => void) | null = null;
      const done = (code: number | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(code);
      };
      const timer = setTimeout(() => {
        cancelReap = reapProcessTree(childPid, { graceMs: terminateGraceMs, detached: true });
        done(null);
      }, timeoutMs);
      timer.unref?.();
      child.once('error', () => {
        cancelReap?.();
        done(null);
      });
      child.once('exit', (code) => {
        cancelReap?.();
        done(code);
      });
    });

    if (exitCode === 0 && capturedFrame === null && !frameOverflow) {
      await Promise.race([
        frameDone,
        new Promise<void>((resolve) => {
          const t = setTimeout(resolve, 250);
          t.unref?.();
        }),
      ]);
    }

    if (exitCode !== 0 || frameOverflow || capturedFrame === null) return null;
    const parsed = parseEnvCaptureFrame(capturedFrame, nonce);
    if (!parsed) return null;

    if (baseEnv[LEAF_SHELL_PATH_PROBE_ENV] === undefined) {
      delete parsed[LEAF_SHELL_PATH_PROBE_ENV];
    }

    // Preserve authoritative LEAF_* keys and inherited proxy vars if shell did not define them.
    for (const [k, v] of Object.entries(baseEnv)) {
      if (v !== undefined && k.startsWith('LEAF_')) parsed[k] = v;
    }
    for (const proxyKey of PROXY_ENV_KEYS) {
      if (!parsed[proxyKey] && baseEnv[proxyKey]) parsed[proxyKey] = baseEnv[proxyKey]!;
    }

    const effectivePlat = opts.platform ?? process.platform;
    if ((effectivePlat === 'darwin' || opts.scutilRunner) && !hasExplicitProxyEnv(parsed, 'darwin')) {
      const sysProxy = await discoverSystemProxy(parsed, {
        platform: 'darwin',
        scutilRunner: opts.scutilRunner,
        timeoutMs: Math.min(timeoutMs, DEFAULT_SCUTIL_PROXY_TIMEOUT_MS),
      });
      if (sysProxy.hasProxy) {
        applySystemProxyToEnvRecord(parsed, sysProxy, 'darwin');
      }
    }

    if (!opts.scutilRunner && !opts.platform) {
      cachedShellEnv = { fingerprint, expiresAt: Date.now() + SHELL_ENV_TTL_MS, env: parsed };
    }
    return { ...parsed };
  } catch {
    return null;
  } finally {
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
    }
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // Ignore temp cleanup errors
    }
  }
}

/**
 * Probes local CLI harnesses on the resolved environment.
 */
export function discoverCliHarnesses(
  opts: { env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform; names?: readonly string[] } = {},
): DiscoveredHarness[] {
  const names = opts.names ?? DEFAULT_DISCOVERABLE_HARNESSES;
  return names.map((name) => {
    const resolved = lookPath(name, { env: opts.env, platform: opts.platform });
    return { name, found: resolved !== null, path: resolved };
  });
}
