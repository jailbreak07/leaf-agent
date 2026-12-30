// Atomic POSIX foreground process-group marker registration (`<dataDir>/run/foreground`)
// shared by @leaf/harness (LocalProcessSpawner), @leaf/execd (SandboxDriver / SandboxProcessSpawner /
// reapForegroundGroups), and @leaf/cli (`leaf up` inline startup & `leaf stop --force`).
// Ensures detached CLI / bash child process groups survive-checked identity verification and are
// thoroughly reaped after an ungraceful parent `SIGKILL`.

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { isZombieState, readProcessIdentity, resolveDarwinProcessTool, resolveWindowsPowerShellPath, type ProcessIdentity } from './process-table-probe.ts';
import { isProductionResourcePath, isTestRuntime } from './test-guard.ts';

let cachedHostBootId: { platform: NodeJS.Platform; value: string } | null = null;

/** Parses macOS `sysctl -n kern.boottime` output (`{ sec = 1712345678, usec = 123456 } ...`) into a canonical token. */
export function parseDarwinBootTimeOutput(stdout: string): string | undefined {
  const match = /sec\s*=\s*(\d+)(?:\s*,\s*usec\s*=\s*(\d+))?/.exec(stdout);
  if (!match?.[1]) return;
  return `darwin:boot:${match[1]}.${match[2] ?? '0'}`;
}

/** Parses Windows `Win32_OperatingSystem.LastBootUpTime` UTC ISO output into a canonical token. */
export function parseWindowsBootTimeOutput(stdout: string): string | undefined {
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/.test(line)) {
      return `win32:${line}`;
    }
  }
  return;
}

function readHostBootIdUncached(platform: NodeJS.Platform): string | undefined {
  if (platform === 'linux') {
    try {
      const raw = fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
      return raw || undefined;
    } catch {
      return;
    }
  }
  if (platform === 'darwin') {
    const sysctl = resolveDarwinProcessTool('sysctl');
    try {
      const uuidRes = spawnSync(sysctl, ['-n', 'kern.bootsessionuuid'], {
        encoding: 'utf8',
        timeout: 2_000,
      });
      const uuid = uuidRes.status === 0 && uuidRes.stdout ? uuidRes.stdout.trim() : '';
      if (uuid) return `darwin:uuid:${uuid}`;
    } catch {
      // Fall back to kern.boottime
    }
    try {
      const bootRes = spawnSync(sysctl, ['-n', 'kern.boottime'], {
        encoding: 'utf8',
        timeout: 2_000,
      });
      if (bootRes.status === 0 && bootRes.stdout) {
        return parseDarwinBootTimeOutput(bootRes.stdout);
      }
    } catch {
      return;
    }
    return;
  }
  if (platform === 'win32') {
    try {
      const cmd =
        "(Get-CimInstance Win32_OperatingSystem).LastBootUpTime.ToUniversalTime().ToString('o')";
      const res = spawnSync(resolveWindowsPowerShellPath(), ['-NoProfile', '-NonInteractive', '-Command', cmd], {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 3_000,
      });
      if (res.status === 0 && res.stdout) {
        return parseWindowsBootTimeOutput(res.stdout);
      }
    } catch {
      return;
    }
    return;
  }
  return;
}

export function readHostBootId(platform: NodeJS.Platform = process.platform): string | undefined {
  if (cachedHostBootId && cachedHostBootId.platform === platform) {
    return cachedHostBootId.value;
  }
  const value = readHostBootIdUncached(platform);
  if (value) {
    cachedHostBootId = { platform, value };
  }
  return value;
}

export interface ForegroundGroupMarker {
  readonly pid: number;
  readonly startTime: string;
  readonly bootId: string;
  readonly platform: 'linux' | 'darwin';
}

const LINUX_MARKER_RE = /^([1-9]\d*)\.(\d+)\.([a-f0-9-]{36})$/;
const DARWIN_MARKER_RE = /^([1-9]\d*)\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)\.darwin$/;

function decodeBase64UrlToken(token: string): string | null {
  try {
    const decoded = Buffer.from(token, 'base64url').toString('utf8').trim();
    return decoded.length > 0 && !decoded.includes('\0') ? decoded : null;
  } catch {
    return null;
  }
}

export function parseForegroundGroupMarkerName(name: string): ForegroundGroupMarker | null {
  const linuxMatch = LINUX_MARKER_RE.exec(name);
  if (linuxMatch) {
    const pid = Number(linuxMatch[1]);
    if (!Number.isSafeInteger(pid) || pid <= 1 || pid > 0x7fffffff) return null;
    return { pid, startTime: linuxMatch[2]!, bootId: linuxMatch[3]!, platform: 'linux' };
  }
  const darwinMatch = DARWIN_MARKER_RE.exec(name);
  if (darwinMatch) {
    const pid = Number(darwinMatch[1]);
    if (!Number.isSafeInteger(pid) || pid <= 1 || pid > 0x7fffffff) return null;
    const startTime = decodeBase64UrlToken(darwinMatch[2]!);
    const bootId = decodeBase64UrlToken(darwinMatch[3]!);
    if (!startTime || !bootId) return null;
    return { pid, startTime, bootId, platform: 'darwin' };
  }
  return null;
}

export function formatForegroundGroupMarkerName(marker: ForegroundGroupMarker): string {
  if (marker.platform === 'linux') {
    return `${marker.pid}.${marker.startTime}.${marker.bootId}`;
  }
  const encodedStart = Buffer.from(marker.startTime, 'utf8').toString('base64url');
  const encodedBoot = Buffer.from(marker.bootId, 'utf8').toString('base64url');
  return `${marker.pid}.${encodedStart}.${encodedBoot}.darwin`;
}

export interface ResolveForegroundGroupsDirOptions {
  readonly platform?: NodeJS.Platform;
  readonly fallbackProcessEnv?: NodeJS.ProcessEnv;
}

export function resolveInlineForegroundGroupsDir(
  env: NodeJS.ProcessEnv | undefined,
  opts: ResolveForegroundGroupsDirOptions = {},
): string | undefined {
  const platform = opts.platform ?? process.platform;
  if (platform !== 'linux' && platform !== 'darwin') return undefined;
  const rawProcessModel =
    env?.LEAF_PROCESS_MODEL?.trim() ||
    (env?.LEAF_PROCESS_MODEL === undefined ? opts.fallbackProcessEnv?.LEAF_PROCESS_MODEL?.trim() : undefined);
  if (rawProcessModel !== 'inline') return undefined;
  const rawDataDir = env?.LEAF_DATA_DIR?.trim();
  if (!rawDataDir) return undefined;
  if ((isTestRuntime(env) || isTestRuntime()) && isProductionResourcePath(rawDataDir, 'path')) {
    return undefined;
  }
  return path.join(path.resolve(rawDataDir), 'run', 'foreground');
}

export interface RegisterForegroundGroupOptions {
  readonly platform?: NodeJS.Platform;
  readonly selfPid?: number;
  readonly allowAlreadyExited?: boolean;
  /** Optional per-launch identity for verifying group members after their leader exits. */
  readonly envelopeId?: string;
  readonly getBootId?: (platform: NodeJS.Platform) => string | undefined;
  readonly readIdentity?: (pid: number, platform: NodeJS.Platform) => ProcessIdentity | null;
}

/**
 * Atomically publishes a verified POSIX foreground process-group marker in `dir`
 * (`<pid>.<startTime>.<bootId>` on Linux, base64url-encoded `.darwin` marker on macOS).
 * Returns an idempotent `unregister()` callback that removes the marker on clean teardown.
 */
export function registerForegroundGroup(
  dir: string,
  pid: number,
  opts: RegisterForegroundGroupOptions = {},
): () => void {
  const platform = opts.platform ?? process.platform;
  if (platform !== 'linux' && platform !== 'darwin') {
    if (opts.allowAlreadyExited) return () => {};
    throw new Error('Cannot verify foreground process group');
  }
  if (!Number.isSafeInteger(pid) || pid <= 1 || pid > 0x7fffffff) {
    throw new Error('Cannot verify foreground process group');
  }
  const selfPid = opts.selfPid ?? process.pid;
  const bootId = opts.getBootId ? opts.getBootId(platform) : readHostBootId(platform);
  const leader = opts.readIdentity
    ? opts.readIdentity(pid, platform)
    : readProcessIdentity(pid, { platform });
  if (!leader || isZombieState(leader.state)) {
    if (opts.allowAlreadyExited) return () => {};
    throw new Error('Cannot verify foreground process group');
  }
  if (!bootId || !leader.startTime || leader.ppid !== selfPid || leader.pgid !== pid) {
    throw new Error('Cannot verify foreground process group');
  }
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const fileName = formatForegroundGroupMarkerName({
    pid,
    startTime: leader.startTime,
    bootId,
    platform,
  });
  const file = path.join(dir, fileName);
  fs.writeFileSync(file, opts.envelopeId ?? '', { flag: 'wx', mode: 0o600 });
  let unregistered = false;
  return () => {
    if (unregistered) return;
    unregistered = true;
    try {
      fs.unlinkSync(file);
    } catch {
      /* Rechecked on next startup. */
    }
  };
}
