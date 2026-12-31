// Runtime path resolution, desktop PID/port fallback inspection, and local runtime probing.

import fs from 'node:fs';
import path from 'node:path';
import {
  formatGatewayConnectUrl,
  isProcessAlive,
  normalizeGatewayConnectUrl,
  readProcessIdentity,
  resolveDefaultLocalDataDir,
  resolveIpcEndpoint,
} from '../../../platform/src/index.ts';
import { stripUtf8Bom } from '../cli-output.ts';
import { parseLeafMode } from '../config.ts';
import {
  ownerAlive,
  probeKernelSocket,
  readLocalInlineRuntimeState,
  verifyLeafDesktopProcess,
  verifyLeafRuntimeProcess,
  type LocalInlineRuntimeState,
} from '../local-runtime-state.ts';
import { safeRealpathOrResolve } from '../local-worktree-gc/common.ts';

const DESKTOP_RUNTIME_PID_FILENAME = 'desktop-local-runtime.pid';
const DESKTOP_PORT_FILENAME = 'desktop-port';

export interface DesktopFallbackRuntime {
  readonly pid: number | null;
  readonly desktopPid: number | null;
  readonly port: number | null;
  readonly dataDir: string | null;
  readonly entryScript: string | null;
}

export type DesktopSupervisorState =
  | { readonly kind: 'none' }
  | { readonly kind: 'stale'; readonly desktopPid: number; readonly reason: string }
  | { readonly kind: 'verified'; readonly desktopPid: number; readonly cmdline: string }
  | { readonly kind: 'unverified'; readonly desktopPid: number; readonly cmdline: string | null; readonly reason: string };

function isValidPidValue(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 1 && value <= 0x7fffffff;
}

export function normalizeComparePath(targetPath: string, platform: NodeJS.Platform): string {
  const looksWinPath =
    platform === 'win32' &&
    (/^[A-Za-z]:(?:[\\/]|$)/.test(targetPath) || targetPath.startsWith('\\\\'));
  if (looksWinPath && process.platform !== 'win32') {
    const resolvedWin = path.win32.resolve(targetPath.replaceAll('/', '\\'));
    const rootWin = path.win32.parse(resolvedWin).root;
    const trimmedWin =
      resolvedWin.length > rootWin.length ? resolvedWin.replace(/\\+$/, '') : resolvedWin;
    return trimmedWin.toLowerCase();
  }
  const real = safeRealpathOrResolve(targetPath);
  const parsed = path.parse(real);
  const trimmed = real.length > parsed.root.length ? real.replace(/[\\/]+$/, '') : real;
  return platform === 'win32' ? trimmed.replaceAll('/', '\\').toLowerCase() : trimmed;
}

export function sameDataDirPath(a: string, b: string, platform: NodeJS.Platform): boolean {
  return normalizeComparePath(a, platform) === normalizeComparePath(b, platform);
}

export function isSameOrChildPath(
  candidatePath: string,
  parentDir: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const normCandidate = normalizeComparePath(candidatePath, platform);
  const normParent = normalizeComparePath(parentDir, platform);
  if (normCandidate === normParent) return true;
  const sep = platform === 'win32' ? '\\' : path.posix.sep;
  const prefix = normParent.endsWith(sep) ? normParent : `${normParent}${sep}`;
  return normCandidate.startsWith(prefix);
}

function resolveDesktopRuntimePidPath(dataDir: string): string {
  return path.join(path.resolve(dataDir), 'run', DESKTOP_RUNTIME_PID_FILENAME);
}

export function readDesktopFallbackRuntime(
  dataDir: string,
  platform: NodeJS.Platform = process.platform,
): DesktopFallbackRuntime {
  let pid: number | null = null;
  let desktopPid: number | null = null;
  let port: number | null = null;
  let recordDataDir: string | null = null;
  let entryScript: string | null = null;

  const pidPath = resolveDesktopRuntimePidPath(dataDir);
  try {
    const st = fs.lstatSync(pidPath);
    if (!st.isSymbolicLink() && st.isFile()) {
      const parsed = JSON.parse(stripUtf8Bom(fs.readFileSync(pidPath, 'utf8'))) as {
        runtimePid?: unknown;
        desktopPid?: unknown;
        dataDir?: unknown;
        entryScript?: unknown;
      };
      const recordedDir = typeof parsed.dataDir === 'string' && parsed.dataDir.trim() ? parsed.dataDir.trim() : null;
      // Ignore PID files copied from a different data directory so cleaning a backup
      // never signals the live Desktop instance owning the original directory.
      if (!recordedDir || sameDataDirPath(recordedDir, dataDir, platform)) {
        if (isValidPidValue(parsed.runtimePid)) pid = parsed.runtimePid;
        if (isValidPidValue(parsed.desktopPid)) desktopPid = parsed.desktopPid;
        recordDataDir = recordedDir;
        if (typeof parsed.entryScript === 'string' && parsed.entryScript.trim()) {
          entryScript = parsed.entryScript.trim();
        }
      }
    }
  } catch {
    // ignore
  }

  const portPath = path.join(path.resolve(dataDir), DESKTOP_PORT_FILENAME);
  try {
    const st = fs.lstatSync(portPath);
    if (!st.isSymbolicLink() && st.isFile()) {
      const parsedPort = Number.parseInt(fs.readFileSync(portPath, 'utf8').trim(), 10);
      if (Number.isInteger(parsedPort) && parsedPort >= 1024 && parsedPort <= 65535) {
        port = parsedPort;
      }
    }
  } catch {
    // ignore
  }

  return { pid, desktopPid, port, dataDir: recordDataDir, entryScript };
}

export function removeDesktopRuntimePidFile(
  dataDir: string,
  expected?: { desktopPid?: number | null; runtimePid?: number | null },
): boolean {
  const pidPath = resolveDesktopRuntimePidPath(dataDir);
  try {
    const st = fs.lstatSync(pidPath);
    if (st.isSymbolicLink() || !st.isFile()) return false;
    if (expected) {
      const current = JSON.parse(stripUtf8Bom(fs.readFileSync(pidPath, 'utf8'))) as {
        desktopPid?: unknown;
        runtimePid?: unknown;
      };
      if (expected.desktopPid != null && current.desktopPid !== expected.desktopPid) return false;
      if (expected.runtimePid != null && current.runtimePid !== expected.runtimePid) return false;
    }
    fs.unlinkSync(pidPath);
    return true;
  } catch {
    return false;
  }
}

export async function inspectDesktopSupervisor(opts: {
  readonly desktopFallback: DesktopFallbackRuntime;
  readonly runtimeState: LocalInlineRuntimeState | null;
  readonly candidatePid: number | null;
  readonly platform: NodeJS.Platform;
  readonly inspectCmdline?: (pid: number, platform: NodeJS.Platform) => Promise<string | null>;
}): Promise<DesktopSupervisorState> {
  const { desktopFallback, runtimeState, candidatePid, platform, inspectCmdline } = opts;
  const desktopPid = desktopFallback.desktopPid;
  if (desktopPid === null) return { kind: 'none' };
  if (desktopPid !== process.pid && !isProcessAlive(desktopPid)) {
    return { kind: 'stale', desktopPid, reason: 'desktop process exited' };
  }

  const runtimeIdentity =
    candidatePid !== null && isProcessAlive(candidatePid) ? readProcessIdentity(candidatePid) : null;
  const isParentOfCandidate = runtimeIdentity?.ppid === desktopPid;
  const runtimeOwnedElsewhere = Boolean(
    runtimeState &&
      ownerAlive(runtimeState) &&
      desktopFallback.pid !== null &&
      runtimeState.pid !== desktopFallback.pid &&
      !isParentOfCandidate,
  );

  const verification = await verifyLeafDesktopProcess(desktopPid, { platform, inspectCmdline });
  if (verification.verified) {
    return { kind: 'verified', desktopPid, cmdline: verification.cmdline ?? '' };
  }
  if (isParentOfCandidate) {
    return {
      kind: 'unverified',
      desktopPid,
      cmdline: verification.cmdline,
      reason: verification.reason ?? 'unverified supervising desktop process',
    };
  }
  if (runtimeOwnedElsewhere || verification.cmdline !== null) {
    return {
      kind: 'stale',
      desktopPid,
      reason: verification.reason ?? 'recycled desktop PID',
    };
  }
  return {
    kind: 'unverified',
    desktopPid,
    cmdline: null,
    reason: verification.reason ?? 'Unable to verify desktop PID command line safely',
  };
}

export function resolveLifecycleDataDir(explicitDataDir: string | undefined, env: NodeJS.ProcessEnv): string {
  if (explicitDataDir !== undefined) {
    const trimmed = explicitDataDir.trim();
    if (!trimmed) {
      throw new Error('--data-dir requires a non-empty directory path');
    }
    return path.resolve(trimmed);
  }
  if (env.LEAF_DATA_DIR && env.LEAF_DATA_DIR.trim()) return path.resolve(env.LEAF_DATA_DIR.trim());
  if (parseLeafMode(env.LEAF_MODE, 'local') === 'server') {
    return path.resolve(process.cwd(), 'data');
  }
  return resolveDefaultLocalDataDir({ env });
}

export function resolveLifecycleTargets(
  explicitDataDir: string | undefined,
  env: NodeJS.ProcessEnv,
): {
  hasExplicitDataDir: boolean;
  dataDir: string;
  stateDbPath: string;
  settingsPath: string;
} {
  const dataDir = resolveLifecycleDataDir(explicitDataDir, env);
  const hasExplicitDataDir = explicitDataDir !== undefined;
  const stateDbPath =
    !hasExplicitDataDir && env.LEAF_STATE_DB?.trim()
      ? path.resolve(env.LEAF_STATE_DB.trim())
      : path.join(dataDir, 'state.db');
  const settingsPath = hasExplicitDataDir
    ? path.join(dataDir, 'settings.json')
    : env.LEAF_SETTINGS_PATH?.trim()
      ? path.resolve(env.LEAF_SETTINGS_PATH.trim())
      : path.join(dataDir, 'settings.json');
  return { hasExplicitDataDir, dataDir, stateDbPath, settingsPath };
}

export function parsePortFromUrl(urlStr: string | null): number | null {
  if (!urlStr) return null;
  try {
    const u = new URL(urlStr);
    if (u.port) {
      const n = Number.parseInt(u.port, 10);
      return Number.isInteger(n) && n > 0 ? n : null;
    }
    return u.protocol === 'https:' ? 443 : 80;
  } catch {
    return null;
  }
}

export function computeDirBytesBounded(dirPath: string, maxEntries = 5_000): number {
  let total = 0;
  let visited = 0;
  const queue: string[] = [dirPath];
  while (queue.length > 0 && visited < maxEntries) {
    const cur = queue.shift()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(cur, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (visited >= maxEntries) break;
      visited += 1;
      if (ent.isSymbolicLink()) continue;
      const full = path.join(cur, ent.name);
      try {
        const st = fs.lstatSync(full);
        if (st.isSymbolicLink()) continue;
        if (st.isFile()) total += st.size;
        else if (st.isDirectory()) queue.push(full);
      } catch {
        // ignore
      }
    }
  }
  return total;
}

export function formatBytesHuman(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function resolveRuntimeSocketPath(
  runtimeState: LocalInlineRuntimeState | null,
  hasExplicitDataDir: boolean,
  stateDbPath: string,
  env: NodeJS.ProcessEnv,
): string {
  return (
    runtimeState?.socketPath ??
    resolveIpcEndpoint({
      explicit: hasExplicitDataDir ? undefined : env.LEAF_KERNEL_SOCK,
      dataDir: path.dirname(stateDbPath),
      role: 'kernel',
    }).address
  );
}

export async function inspectLocalRuntime(opts: {
  readonly stateDbPath?: string;
  dataDir: string;
  hasExplicitDataDir: boolean;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  gatewayUrl?: string;
  readonly platform?: NodeJS.Platform;
  readonly inspectCmdline?: (pid: number, platform: NodeJS.Platform) => Promise<string | null>;
}) {
  const { dataDir, hasExplicitDataDir, env, timeoutMs } = opts;
  const platform = opts.platform ?? process.platform;
  if (opts.stateDbPath !== undefined && !opts.stateDbPath.trim()) {
    throw new Error('--state-db requires a non-empty file path');
  }
  if (opts.gatewayUrl !== undefined && !opts.gatewayUrl.trim()) {
    throw new Error('--gateway-url requires a non-empty URL');
  }
  const runtimeState = readLocalInlineRuntimeState(dataDir);
  const stateDbPath = opts.stateDbPath?.trim()
    ? path.resolve(opts.stateDbPath.trim())
    : runtimeState?.stateDbPath || (!hasExplicitDataDir && env.LEAF_STATE_DB?.trim()
      ? path.resolve(env.LEAF_STATE_DB.trim())
      : path.join(dataDir, 'state.db'));
  const desktopFallback = readDesktopFallbackRuntime(dataDir, platform);

  const socketPath = resolveRuntimeSocketPath(runtimeState, hasExplicitDataDir, stateDbPath, env);

  const candidatePid = runtimeState?.pid ?? desktopFallback.pid;
  let pidAlive = runtimeState ? ownerAlive(runtimeState) : candidatePid !== null && isProcessAlive(candidatePid);
  const desktopSupervisor = await inspectDesktopSupervisor({
    desktopFallback,
    runtimeState,
    candidatePid,
    platform,
    inspectCmdline: opts.inspectCmdline,
  });
  const desktopAlive = desktopSupervisor.kind === 'verified';
  const desktopUnverified = desktopSupervisor.kind === 'unverified';
  const desktopPid = desktopAlive || desktopUnverified ? desktopSupervisor.desktopPid : null;

  const kernelReachable = await probeKernelSocket(socketPath, timeoutMs, {
    retryOnTimeout: pidAlive || desktopAlive,
  });
  if (
    pidAlive &&
    !kernelReachable &&
    candidatePid !== null &&
    candidatePid !== process.pid &&
    !runtimeState?.ownerStartTime
  ) {
    const verification = await verifyLeafRuntimeProcess(candidatePid, {
      platform,
      inspectCmdline: opts.inspectCmdline,
    });
    if (!verification.verified && verification.cmdline !== null) {
      pidAlive = false;
    }
  }
  const staleRuntimeFile =
    !desktopAlive &&
    !desktopUnverified &&
    (runtimeState !== null || desktopFallback.pid !== null) &&
    !pidAlive;

  const explicitUrl = opts.gatewayUrl?.trim();
  let gatewayUrl = explicitUrl ? normalizeGatewayConnectUrl(explicitUrl) : null;
  if (!gatewayUrl) {
    if (runtimeState && (pidAlive || kernelReachable)) {
      gatewayUrl = runtimeState.gatewayUrl;
    } else if (desktopFallback.port && (pidAlive || desktopAlive || kernelReachable)) {
      gatewayUrl = `http://127.0.0.1:${desktopFallback.port}`;
    } else if (kernelReachable) {
      const host = env.LEAF_GATEWAY_HOST?.trim() || '127.0.0.1';
      const port = env.LEAF_GATEWAY_PORT?.trim() || '3140';
      gatewayUrl = formatGatewayConnectUrl(host, port);
    }
  }

  return {
    stateDbPath,
    runtimeState,
    socketPath,
    candidatePid,
    pidAlive,
    desktopPid,
    desktopAlive,
    desktopUnverified,
    staleRuntimeFile,
    kernelReachable,
    gatewayUrl,
  };
}
