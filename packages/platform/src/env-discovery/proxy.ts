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
import { stripControlStrings, stripGenericEscapes, stripAnsiEscapeSequences, textDecoderForWindowsOemCodePage, parseWindowsOemCodePageRegOutput, cachedWindowsOemCodePage, queryWindowsOemCodePage, readCachedWindowsOemCodePage, toBuffer, isWindowsUtf8CodePage, isPrintableAsciiOrWhitespace, isValidIncompleteUtf8Tail, isUtf8BeforeCutCharacter, decodeMixedOutputLines, canFastDecodeAsUtf8, decodeWindowsSubprocessOutput, decodeWindowsRegExeOutput, expandWindowsEnvVarsExact, buildWindowsPowerShellEnvCaptureCommand, buildWindowsGitBashPathCaptureCommand, parseWindowsGitBashPathOutput, formatEnvCaptureFrame, parseEnvCaptureFrame, runPrintEnvSubcommand, clearEnvDiscoveryCache } from './output.ts';
import { discoveryCache } from './state.ts';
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
  if (useCache && discoveryCache.cachedSystemProxy && discoveryCache.cachedSystemProxy.platform === plat && discoveryCache.cachedSystemProxy.expiresAt > now) {
    const cached = discoveryCache.cachedSystemProxy.result;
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
    discoveryCache.cachedSystemProxy = {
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

export function applySystemProxyToEnvRecord(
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
