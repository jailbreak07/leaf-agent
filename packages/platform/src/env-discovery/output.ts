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


import { LEAF_SHELL_PATH_PROBE_ENV, WINDOWS_OEM_CODE_PAGE_ENCODINGS, type WindowsOutputEncodingMode, CSI_SEQUENCE_RE, ANSI_INTRODUCER_RE, CONTROL_STRING_INTRODUCER_RE, OSC_INTRODUCER_RE, STRING_INTRODUCER_RE, WSL_MOUNT_PATH_RE, MSYS_DRIVE_PATH_RE, SAFE_ENV_NAME_RE, WINDOWS_APPS_SEGMENT_RE, type WindowsExecutableFsOps, isWindowsAppsPath, isWindowsExecutableFile, DEFAULT_DISCOVERABLE_HARNESSES, type DiscoveredHarness, type LookPathOptions, readEnvVar, readPathEnv, isExecutableFilePosix, lookPath, NATIVE_EXECUTABLE_MAGIC, isNativeExecutable, isAbsoluteForPlatform, dirnameForPlatform, firstWindowsPathEnvKey, normalizePathSegment, withCliRuntimeOnPath, posixSingleQuote, fishQuote, nuDoubleQuote, psSingleQuote, type PosixShellFamily, type PosixShellInvocation, buildPosixShellInvocation } from './core.ts';
import { discoveryCache } from './state.ts';
export function stripControlStrings(value: string, osc: boolean): string {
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

export function stripGenericEscapes(value: string): string {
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

export let cachedWindowsOemCodePage: Promise<string | null> | undefined;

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

export function readCachedWindowsOemCodePage(): Promise<string | null> {
  cachedWindowsOemCodePage ??= queryWindowsOemCodePage().then((page) => {
    if (!page) {
      // Do not cache transient failures/timeouts so subsequent decodes retry.
      cachedWindowsOemCodePage = undefined;
    }
    return page;
  });
  return cachedWindowsOemCodePage;
}

export function toBuffer(bytes: Buffer | Uint8Array): Buffer {
  return Buffer.isBuffer(bytes)
    ? bytes
    : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

export function isWindowsUtf8CodePage(codePage: string | number | null | undefined): boolean {
  return codePage !== null && codePage !== undefined && String(codePage).trim() === '65001';
}

export function isPrintableAsciiOrWhitespace(bytes: Buffer): boolean {
  for (let i = 0; i < bytes.length; i += 1) {
    const b = bytes[i]!;
    if (b >= 0x20 && b <= 0x7e) continue;
    if (b === 0x09 || b === 0x0a || b === 0x0d) continue;
    return false;
  }
  return true;
}

export function isValidIncompleteUtf8Tail(bytes: Buffer, start: number): boolean {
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
export function isUtf8BeforeCutCharacter(bytes: Buffer): boolean {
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

export function decodeMixedOutputLines(bytes: Buffer, oemDecoder: TextDecoder): string {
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
export function canFastDecodeAsUtf8(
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


export function clearEnvDiscoveryCache(): void {
  discoveryCache.cachedShellEnv = null;
  discoveryCache.cachedSystemProxy = null;
  cachedWindowsOemCodePage = undefined;
}
