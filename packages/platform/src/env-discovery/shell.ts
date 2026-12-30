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
import { type SystemProxyDiscoveryResult, type DiscoverSystemProxyOptions, hasExplicitProxyEnv, parseMacOsScutilProxyOutput, parseWindowsInternetSettingsProxyOutput, discoverSystemProxy, resolveEnvWithSystemProxyFallback } from './proxy.ts';
import { discoveryCache } from './state.ts';
import { applySystemProxyToEnvRecord } from './proxy.ts';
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
  if (discoveryCache.cachedShellEnv && discoveryCache.cachedShellEnv.fingerprint === fingerprint && discoveryCache.cachedShellEnv.expiresAt > now) {
    return { ...discoveryCache.cachedShellEnv.env };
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
      discoveryCache.cachedShellEnv = { fingerprint, expiresAt: Date.now() + SHELL_ENV_TTL_MS, env: parsed };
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
