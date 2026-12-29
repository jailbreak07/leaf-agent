// Fallback envelope process-tree sweeping, native `leaf-proc` binary lookup, and stdio normalization.

import { execFile, spawnSync, type StdioOptions } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { resolveLeafRuntimeRoot } from './paths.ts';
import {
  isZombieState,
  listEnvelopeMembers,
  listEnvelopeMembersAsync,
  queryWindowsProcesses,
  readProcessIdentity,
  selectEnvelopeMembersFromTable,
  signalPidVerified,
  verifyProcessIdentity,
  type EnvelopeMembersResult,
  type ProcessIdentity,
} from './process-table-probe.ts';

export type EnvelopeBackend = 'leaf-proc-native' | 'node-fallback';
export type EnvelopeTeardownReason = 'explicit-stop' | 'child-exit' | 'host-shutdown';

export interface EnvelopeTeardownReport {
  envelopeId: string;
  backend: EnvelopeBackend;
  reason: EnvelopeTeardownReason;
  signaledPids: number[];
  killedPids: number[];
  exemptPids: number[];
  skippedRecycledPids: number[];
  remainingPids: number[];
  durationMs: number;
}

export interface SweepEnvelopeOptions {
  envelopeId: string;
  rootPid?: number;
  rootPgid?: number;
  rootIdentity?: ProcessIdentity | null;
  reason?: EnvelopeTeardownReason;
  graceMs?: number;
  drainTimeoutMs?: number;
  selfPid?: number;
  platform?: NodeJS.Platform;
  minStartTime?: string;
  cgroupPath?: string;
  signal?: AbortSignal;
}

const execFileAsync = promisify(execFile);
const FULL_RESCAN_INTERVAL_MS = 100;

export async function waitForPromiseWithTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      promise.then(() => true),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), Math.max(0, timeoutMs));
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

/**
 * Pure-Node cross-platform envelope sweep with `(pid, startTime)` verification and
 * macOS LaunchServices exemption. Handles detached `setsid()` grandchildren on natural exit.
 */
export async function sweepProcessEnvelopeFallback(
  opts: SweepEnvelopeOptions,
): Promise<EnvelopeTeardownReport> {
  const startedAt = Date.now();
  const plat = opts.platform ?? process.platform;
  const selfPid = opts.selfPid ?? process.pid;
  const graceMs = Math.max(25, opts.graceMs ?? 1_500);
  const drainTimeoutMs = Math.max(100, opts.drainTimeoutMs ?? 3_000);
  const reason = opts.reason ?? 'explicit-stop';

  const signaledSet = new Set<number>();
  const killedSet = new Set<number>();
  const exemptSet = new Set<number>();
  const recycledSet = new Set<number>();
  const tracked = new Map<number, ProcessIdentity>();
  const readForPlat = (p: number) => readProcessIdentity(p, { platform: plat });

  const recordScan = (scan: EnvelopeMembersResult, expectedRoot: ProcessIdentity | null): void => {
    for (const pid of scan.exemptPids) exemptSet.add(pid);
    for (const pid of scan.skippedRecycledPids) recycledSet.add(pid);
    for (const ident of scan.targets) {
      if (
        expectedRoot &&
        ident.pid === expectedRoot.pid &&
        ident.startTime !== expectedRoot.startTime
      ) {
        recycledSet.add(ident.pid);
        continue;
      }
      if (!tracked.has(ident.pid)) tracked.set(ident.pid, ident);
    }
  };

  const buildFallbackReport = (remainingPids: number[]): EnvelopeTeardownReport => ({
    envelopeId: opts.envelopeId,
    backend: 'node-fallback',
    reason,
    signaledPids: [...signaledSet],
    killedPids: [...killedSet],
    exemptPids: [...exemptSet],
    skippedRecycledPids: [...recycledSet],
    remainingPids,
    durationMs: Date.now() - startedAt,
  });

  // Never trigger an extra scan on cancellation. Report the last known candidates.
  const unconfirmed = () => buildFallbackReport([...tracked.keys()]);
  if (opts.signal?.aborted) return unconfirmed();

  if (plat === 'win32') {
    // taskkill /T on a vanished leader cannot find orphans. Follow their retained
    // ParentProcessId links and recheck creation times before targeting live PIDs.
    const scanWindows = async () => {
      const rows = await queryWindowsProcesses(opts.signal);
      if (!rows) return null;
      const all = new Map(rows.map((row) => [row.pid, row]));
      if (reason === 'child-exit' && !opts.rootIdentity && opts.rootPid && all.has(opts.rootPid)) {
        // The child has exited, so this PID now belongs to someone else.
        return { targets: [], exemptPids: [], skippedRecycledPids: [opts.rootPid] };
      }
      return selectEnvelopeMembersFromTable({ all, rootPid: opts.rootPid, rootIdentity: opts.rootIdentity, selfPid });
    };
    const killTree = async (pid: number) => {
      signaledSet.add(pid);
      try {
        await execFileAsync('taskkill', ['/PID', String(pid), '/T', '/F'], {
          windowsHide: true, timeout: 4_000, signal: opts.signal,
        });
        killedSet.add(pid);
      } catch {
        // Best effort. Check survivors below, including on taskkill failure.
      }
    };
    const initial = await scanWindows();
    if (opts.signal?.aborted) return unconfirmed();
    if (initial) recordScan(initial, opts.rootIdentity ?? null);
    if (reason !== 'child-exit') {
      const root = opts.rootIdentity;
      if (root && root.pid !== selfPid && !recycledSet.has(root.pid)) {
        tracked.set(root.pid, root);
      } else if (!initial && !root && opts.rootPid && opts.rootPid > 1 && opts.rootPid !== selfPid) {
        // Preserve explicit stop on hosts without PowerShell. Never do this on exit.
        await killTree(opts.rootPid);
      }
    }
    for (const ident of tracked.values()) {
      if (opts.signal?.aborted) return unconfirmed();
      const current = (await queryWindowsProcesses(opts.signal, ident.pid))?.find((row) => row.pid === ident.pid);
      if (!current) continue;
      if (!verifyProcessIdentity(ident, current)) {
        recycledSet.add(ident.pid);
        continue;
      }
      if (opts.signal?.aborted) return unconfirmed();
      await killTree(ident.pid);
    }
    if (opts.signal?.aborted) return unconfirmed();
    if (!signaledSet.size) return buildFallbackReport([]);
    const final = await scanWindows();
    return final ? buildFallbackReport(final.targets.map((t) => t.pid)) : unconfirmed();
  }

  let effectiveRootIdentity: ProcessIdentity | null = opts.rootIdentity ?? null;
  let leaderKnownExited = reason === 'child-exit';
  if (!effectiveRootIdentity && reason !== 'child-exit' && opts.rootPid && opts.rootPid !== selfPid) {
    const probedRoot = readForPlat(opts.rootPid);
    if (probedRoot) {
      effectiveRootIdentity = probedRoot;
    } else {
      leaderKnownExited = true;
    }
  }

  const scanAsync = () =>
    listEnvelopeMembersAsync({
      rootPid: opts.rootPid,
      rootPgid: opts.rootPgid,
      rootIdentity: effectiveRootIdentity,
      envelopeId: opts.envelopeId,
      selfPid,
      platform: plat,
      minStartTime: opts.minStartTime,
      cgroupPath: opts.cgroupPath,
      leaderKnownExited,
      signal: opts.signal,
    });

  recordScan(await scanAsync(), effectiveRootIdentity);
  if (opts.signal?.aborted) return unconfirmed();
  if (effectiveRootIdentity && effectiveRootIdentity.pid !== selfPid && !tracked.has(effectiveRootIdentity.pid)) {
    const liveRoot = readForPlat(effectiveRootIdentity.pid);
    if (liveRoot && !isZombieState(liveRoot.state)) {
      if (liveRoot.startTime === effectiveRootIdentity.startTime) {
        tracked.set(effectiveRootIdentity.pid, effectiveRootIdentity);
      } else {
        recycledSet.add(effectiveRootIdentity.pid);
      }
    }
  }

  if (tracked.size === 0) return buildFallbackReport([]);

  const sendVerified = (ident: ProcessIdentity, sig: NodeJS.Signals, outSet: Set<number>): void => {
    const res = signalPidVerified(ident, sig, { readIdentity: readForPlat });
    if (res === 'signaled') outSet.add(ident.pid);
    else if (res === 'recycled') recycledSet.add(ident.pid);
    else if (res === 'exempt') exemptSet.add(ident.pid);
  };

  // Phase 1 (POSIX): Graceful SIGTERM to every identity-verified target.
  for (const ident of tracked.values()) sendVerified(ident, 'SIGTERM', signaledSet);

  if (graceMs > 0) {
    const graceDeadline = Date.now() + graceMs;
    while (Date.now() < graceDeadline) {
      let anyAlive = false;
      for (const ident of tracked.values()) {
        if (verifyProcessIdentity(ident, readForPlat(ident.pid))) {
          anyAlive = true;
          break;
        }
      }
      if (!anyAlive) break;
      await delay(25);
      if (opts.signal?.aborted) return unconfirmed();
    }
  }

  // Phase 2 (POSIX): Re-scan for newly forked grandchildren + identity-verified SIGKILL.
  recordScan(await scanAsync(), effectiveRootIdentity);
  if (opts.signal?.aborted) return unconfirmed();
  for (const ident of tracked.values()) sendVerified(ident, 'SIGKILL', killedSet);

  // Drain until 0 non-exempt survivors remain (checking BOTH tracked identities AND periodic full
  // scans so SIGKILL'd Linux processes with cleared /proc/<pid>/environ are tracked without stalling).
  const drainDeadline = Date.now() + drainTimeoutMs;
  let remaining: ProcessIdentity[] = [];
  let lastFullScanAt = 0;
  while (true) {
    const now = Date.now();
    const stillAlive = new Map<number, ProcessIdentity>();
    if (lastFullScanAt === 0 || now - lastFullScanAt >= FULL_RESCAN_INTERVAL_MS || now >= drainDeadline) {
      const check = await scanAsync();
      if (opts.signal?.aborted) return unconfirmed();
      lastFullScanAt = now;
      recordScan(check, effectiveRootIdentity);
      for (const ident of check.targets) {
        if (!recycledSet.has(ident.pid) && !exemptSet.has(ident.pid)) {
          stillAlive.set(ident.pid, ident);
        }
      }
    }
    for (const ident of tracked.values()) {
      if (stillAlive.has(ident.pid) || exemptSet.has(ident.pid) || recycledSet.has(ident.pid)) continue;
      if (verifyProcessIdentity(ident, readForPlat(ident.pid))) stillAlive.set(ident.pid, ident);
    }
    remaining = [...stillAlive.values()];
    if (remaining.length === 0) {
      if (lastFullScanAt !== now) {
        const finalCheck = await scanAsync();
        if (opts.signal?.aborted) return unconfirmed();
        lastFullScanAt = now;
        recordScan(finalCheck, effectiveRootIdentity);
        const freshSurvivors = finalCheck.targets.filter(
          (ident) => !recycledSet.has(ident.pid) && !exemptSet.has(ident.pid),
        );
        if (freshSurvivors.length > 0) remaining = freshSurvivors;
      }
      if (remaining.length === 0) break;
    }
    if (Date.now() >= drainDeadline) break;
    for (const ident of remaining) sendVerified(ident, 'SIGKILL', killedSet);
    await delay(25);
    if (opts.signal?.aborted) return unconfirmed();
  }

  return buildFallbackReport(remaining.map((r) => r.pid));
}

export function sweepProcessEnvelopeSyncBestEffort(
  envelopeId: string,
  rootPid: number | undefined,
  rootPgid: number | undefined,
  rootIdentity: ProcessIdentity | null,
): void {
  const plat = process.platform;
  if (plat === 'win32') {
    if (rootPid && (!rootIdentity || verifyProcessIdentity(rootIdentity, readProcessIdentity(rootPid)))) {
      try {
        spawnSync('taskkill', ['/PID', String(rootPid), '/T', '/F'], { windowsHide: true, timeout: 2_000 });
      } catch {
        // Best-effort exit sweep
      }
    }
    return;
  }
  const readForPlat = (p: number) => readProcessIdentity(p, { platform: plat });
  const members = listEnvelopeMembers({ rootPid, rootPgid, rootIdentity, envelopeId, platform: plat });
  for (const ident of members.targets) {
    signalPidVerified(ident, 'SIGKILL', { readIdentity: readForPlat });
  }
  if (rootIdentity) signalPidVerified(rootIdentity, 'SIGKILL', { readIdentity: readForPlat });
}

/** Resolves a compiled native `leaf-proc` binary if present and executable. */
export function resolveLeafProcBinary(
  overridePath?: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string | null {
  const exeName = platform === 'win32' ? 'leaf-proc.exe' : 'leaf-proc';
  const repoRoot = resolveLeafRuntimeRoot(import.meta.url, '../../..', env);
  const candidates = [
    overridePath?.trim(),
    env.LEAF_PROC_BIN?.trim(),
    path.join(repoRoot, 'crates', 'leaf-proc', 'target', 'release', exeName),
    path.join(repoRoot, 'crates', 'leaf-proc', 'target', 'debug', exeName),
    path.join(repoRoot, 'bin', exeName),
  ].filter((c): c is string => Boolean(c));

  const mode = platform === 'win32' ? fs.constants.F_OK : fs.constants.X_OK;
  for (const candidate of candidates) {
    try {
      if (!fs.statSync(candidate).isFile()) continue;
      fs.accessSync(candidate, mode);
      return candidate;
    } catch {
      // Try next candidate
    }
  }
  return null;
}

/**
 * Appends a dedicated `'pipe'` slot AFTER all caller-configured stdio slots so caller fds
 * (including `stdio[3]` / IPC channels) are never hijacked by `--owner-fd`.
 */
export function normalizeNativeStdio(stdio: StdioOptions | undefined): {
  stdio: StdioOptions;
  ownerFd: number;
} {
  if (!stdio || stdio === 'pipe') return { stdio: ['pipe', 'pipe', 'pipe', 'pipe'], ownerFd: 3 };
  if (stdio === 'inherit') return { stdio: ['inherit', 'inherit', 'inherit', 'pipe'], ownerFd: 3 };
  if (stdio === 'ignore') return { stdio: ['ignore', 'ignore', 'ignore', 'pipe'], ownerFd: 3 };
  if (stdio === 'overlapped') return { stdio: ['overlapped', 'overlapped', 'overlapped', 'pipe'], ownerFd: 3 };
  if (Array.isArray(stdio)) {
    const padded = [...stdio];
    while (padded.length < 3) padded.push('pipe');
    const ownerFd = padded.length;
    padded.push('pipe');
    return { stdio: padded, ownerFd };
  }
  return { stdio: ['pipe', 'pipe', 'pipe', 'pipe'], ownerFd: 3 };
}
