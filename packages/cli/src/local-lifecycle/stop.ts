// Fail-closed local runtime and Desktop supervisor shutdown (`leaf stop`).

import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  isProcessAlive,
  isWindowsNamedPipe,
  probeUnixSocket,
  readProcessIdentity,
  verifyProcessIdentity,
} from '../../../platform/src/index.ts';
import { errorMessage } from '../cli-output.ts';
import {
  ownerAlive,
  probeKernelSocket,
  readLocalInlineRuntimeState,
  reapOrphans,
  removeLocalInlineRuntimeState,
  resolveLocalInlineRuntimeStatePath,
  verifyLeafRuntimeProcess,
  waitForPidExit,
} from '../local-runtime-state.ts';
import { requestLocalShutdown } from '../local-shutdown.ts';
import {
  inspectDesktopSupervisor,
  readDesktopFallbackRuntime,
  removeDesktopRuntimePidFile,
  resolveLifecycleTargets,
  resolveRuntimeSocketPath,
} from './runtime-probe.ts';

export const DEFAULT_STOP_TIMEOUT_MS = 6_000;
const FORCE_KILL_WAIT_MS = 2_000;

export interface LeafStopResult {
  readonly ok: boolean;
  readonly stopped: boolean;
  readonly alreadyStopped: boolean;
  readonly forced: boolean;
  readonly pid: number | null;
  readonly desktopPid?: number | null;
  readonly dataDir: string;
  readonly cleanedStaleState: boolean;
  readonly elapsedMs: number;
  readonly error?: string;
}

export async function stopLeafLocalRuntime(opts: {
  readonly dataDir?: string;
  readonly timeoutMs?: number;
  readonly force?: boolean;
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly inspectCmdline?: (pid: number, platform: NodeJS.Platform) => Promise<string | null>;
} = {}): Promise<LeafStopResult> {
  const t0 = Date.now();
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_STOP_TIMEOUT_MS;
  const { hasExplicitDataDir, dataDir, stateDbPath } = resolveLifecycleTargets(opts.dataDir, env);
  const runtimeState = readLocalInlineRuntimeState(dataDir);
  const desktopFallback = readDesktopFallbackRuntime(dataDir, platform);
  const socketPath = resolveRuntimeSocketPath(runtimeState, hasExplicitDataDir, stateDbPath, env);
  const stopResult = (
    overrides: Partial<Omit<LeafStopResult, 'dataDir' | 'elapsedMs'>>,
  ): LeafStopResult => ({
    ok: false,
    stopped: false,
    alreadyStopped: false,
    forced: false,
    pid: null,
    cleanedStaleState: false,
    ...overrides,
    dataDir,
    elapsedMs: Date.now() - t0,
  });

  const reapForegroundGroupsIfPresent = async (): Promise<boolean> => {
    if (platform === 'win32') return false;
    const foregroundDir = path.join(dataDir, 'run', 'foreground');
    let entries: string[];
    try {
      entries = fs.readdirSync(foregroundDir);
    } catch {
      return false;
    }
    if (entries.length === 0) return false;
    const { reapForegroundGroups } = await import('../../../execd/src/index.ts');
    await reapForegroundGroups(foregroundDir);
    return true;
  };
  // A stop during startup may race further child registrations before the owner exits.
  const drainChildren = async () => {
    const reapedMulti = runtimeState?.instance
      ? await (() => {
          const latest = readLocalInlineRuntimeState(dataDir);
          return reapOrphans(latest?.instance === runtimeState.instance ? latest : runtimeState);
        })()
      : false;
    const reapedForeground = await reapForegroundGroupsIfPresent().catch(() => false);
    return reapedMulti || reapedForeground;
  };

  let effectiveRuntimeState = runtimeState;
  let candidatePid = runtimeState?.pid ?? desktopFallback.pid;
  let stoppedDesktopPid: number | null = null;
  let desktopForced = false;
  let cleanedDesktopState = false;

  const desktopSupervisor = await inspectDesktopSupervisor({
    desktopFallback,
    runtimeState,
    candidatePid,
    platform,
    inspectCmdline: opts.inspectCmdline,
  });
  const cleanStaleDesktopPid = (): boolean =>
    desktopSupervisor.kind === 'stale' || (desktopSupervisor.kind === 'none' && desktopFallback.pid !== null)
      ? removeDesktopRuntimePidFile(dataDir, {
          desktopPid: desktopFallback.desktopPid,
          runtimePid: desktopFallback.pid,
        })
      : false;

  if (desktopSupervisor.kind === 'unverified') {
    return stopResult({
      pid: desktopSupervisor.desktopPid,
      desktopPid: desktopSupervisor.desktopPid,
      error: `Refusing to signal supervising desktop PID ${desktopSupervisor.desktopPid}: ${desktopSupervisor.reason}`,
    });
  }

  if (desktopSupervisor.kind === 'verified') {
    const desktopPid = desktopSupervisor.desktopPid;
    const desktopIdentity = readProcessIdentity(desktopPid);
    const desktopDeadline = Date.now() + timeoutMs;

    if (platform === 'win32') {
      if (!opts.force) {
        return stopResult({
          pid: candidatePid ?? desktopPid,
          desktopPid,
          error: `Leaf Desktop (pid ${desktopPid}) is supervising this runtime; quit Leaf Agent from the system tray or retry with --force`,
        });
      }
      desktopForced = true;
      try {
        if (!desktopIdentity || verifyProcessIdentity(desktopIdentity, readProcessIdentity(desktopPid))) {
          process.kill(desktopPid, 'SIGKILL');
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== 'ESRCH') {
          return stopResult({
            forced: true,
            pid: candidatePid ?? desktopPid,
            desktopPid,
            error: `Failed to terminate Leaf Desktop (pid ${desktopPid}): ${errorMessage(err)}`,
          });
        }
      }
      const exitedAfterKill = await waitForPidExit(desktopPid, FORCE_KILL_WAIT_MS, desktopIdentity?.startTime);
      if (!exitedAfterKill) {
        return stopResult({
          forced: true,
          pid: candidatePid ?? desktopPid,
          desktopPid,
          error: `Leaf Desktop (pid ${desktopPid}) did not exit after SIGKILL`,
        });
      }
    } else {
      let desktopAlreadyGone = false;
      try {
        process.kill(desktopPid, 'SIGTERM');
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code === 'ESRCH') {
          desktopAlreadyGone = true;
        } else {
          return stopResult({
            pid: candidatePid ?? desktopPid,
            desktopPid,
            error: `Failed to send SIGTERM to Leaf Desktop (pid ${desktopPid}): ${errorMessage(err)}`,
          });
        }
      }

      const desktopExitedGracefully =
        desktopAlreadyGone ||
        (await waitForPidExit(desktopPid, desktopDeadline - Date.now(), desktopIdentity?.startTime));

      if (!desktopExitedGracefully) {
        if (!opts.force) {
          return stopResult({
            pid: candidatePid ?? desktopPid,
            desktopPid,
            error: `Leaf Desktop (pid ${desktopPid}) supervising this runtime did not exit within ${timeoutMs}ms after SIGTERM; quit Leaf Agent from the system tray or retry with --force`,
          });
        }
        desktopForced = true;
        try {
          if (!desktopIdentity || verifyProcessIdentity(desktopIdentity, readProcessIdentity(desktopPid))) {
            process.kill(desktopPid, 'SIGKILL');
          }
        } catch (err) {
          if ((err as NodeJS.ErrnoException)?.code !== 'ESRCH') {
            return stopResult({
              forced: true,
              pid: candidatePid ?? desktopPid,
              desktopPid,
              error: `Failed to send SIGKILL to Leaf Desktop (pid ${desktopPid}): ${errorMessage(err)}`,
            });
          }
        }
        const desktopExitedAfterKill = await waitForPidExit(desktopPid, FORCE_KILL_WAIT_MS, desktopIdentity?.startTime);
        if (!desktopExitedAfterKill) {
          return stopResult({
            forced: true,
            pid: candidatePid ?? desktopPid,
            desktopPid,
            error: `Leaf Desktop (pid ${desktopPid}) did not exit after SIGKILL`,
          });
        }
      }
    }

    stoppedDesktopPid = desktopPid;
    cleanedDesktopState = removeDesktopRuntimePidFile(dataDir, { desktopPid });

    // Re-check whether the child runtime exited along with Desktop. When Desktop was
    // SIGKILL'd under --force on Unix, the runtime in its own process group may remain
    // alive and must also be stopped before reporting success.
    const latestRuntimeState = readLocalInlineRuntimeState(dataDir);
    effectiveRuntimeState = latestRuntimeState ?? runtimeState;
    const remainingCandidatePid = effectiveRuntimeState?.pid ?? desktopFallback.pid;
    const remainingRuntimeAlive =
      remainingCandidatePid !== null &&
      remainingCandidatePid !== desktopPid &&
      (effectiveRuntimeState && effectiveRuntimeState.pid === remainingCandidatePid
        ? ownerAlive(effectiveRuntimeState)
        : isProcessAlive(remainingCandidatePid));

    if (!remainingRuntimeAlive) {
      await drainChildren();
      const cleanedInline =
        effectiveRuntimeState !== null ? removeLocalInlineRuntimeState(dataDir, effectiveRuntimeState.pid) : false;
      const kernelReachable = await probeKernelSocket(socketPath, 500);
      if (kernelReachable) {
        return stopResult({
          forced: desktopForced,
          pid: remainingCandidatePid ?? desktopPid,
          desktopPid,
          cleanedStaleState: cleanedDesktopState || cleanedInline,
          error: `Leaf Desktop (pid ${desktopPid}) exited, but Kernel IPC at ${socketPath} is still reachable`,
        });
      }
      return stopResult({
        ok: true,
        stopped: true,
        forced: desktopForced || effectiveRuntimeState?.forced === true,
        pid: remainingCandidatePid ?? desktopPid,
        desktopPid,
        cleanedStaleState: cleanedDesktopState || cleanedInline,
      });
    }
    candidatePid = remainingCandidatePid;
  }

  const desktopFields = stoppedDesktopPid !== null ? { desktopPid: stoppedDesktopPid } : {};
  const finishStop = async (pid: number): Promise<LeafStopResult> => {
    const latest = readLocalInlineRuntimeState(dataDir);
    const forced =
      desktopForced ||
      Boolean(effectiveRuntimeState?.instance && latest?.instance === effectiveRuntimeState.instance && latest.forced);
    await drainChildren();
    const cleanedInline = removeLocalInlineRuntimeState(dataDir, pid);
    const cleanedDesktopPid = cleanStaleDesktopPid();
    const cleanedStaleState = cleanedDesktopState || cleanedInline || cleanedDesktopPid;
    return stopResult({ ok: true, stopped: true, pid, ...desktopFields, forced, cleanedStaleState });
  };
  if (candidatePid === null || !(effectiveRuntimeState ? ownerAlive(effectiveRuntimeState) : isProcessAlive(candidatePid))) {
    const stopped = await drainChildren();
    const cleanedInline =
      effectiveRuntimeState !== null ? removeLocalInlineRuntimeState(dataDir, effectiveRuntimeState.pid) : false;
    const cleanedDesktopPid = cleanStaleDesktopPid();
    const cleanedStaleState = cleanedDesktopState || cleanedInline || cleanedDesktopPid;
    const kernelReachable = await probeKernelSocket(socketPath, 500);
    if (kernelReachable) {
      return stopResult({
        ...desktopFields,
        cleanedStaleState,
        error: `Kernel IPC at ${socketPath} is still reachable, but no live managed runtime PID was found in ${resolveLocalInlineRuntimeStatePath(dataDir)}`,
      });
    }
    return stopResult({
      ok: true,
      stopped,
      alreadyStopped: !stopped,
      forced: desktopForced || effectiveRuntimeState?.forced === true,
      ...desktopFields,
      cleanedStaleState,
    });
  }

  const verification = await verifyLeafRuntimeProcess(candidatePid, {
    platform,
    inspectCmdline: opts.inspectCmdline,
  });
  if (!verification.verified) {
    if (
      !effectiveRuntimeState?.ownerStartTime &&
      verification.cmdline !== null &&
      !(await probeKernelSocket(socketPath, 500))
    ) {
      const stopped = await drainChildren();
      const cleanedInline =
        effectiveRuntimeState !== null ? removeLocalInlineRuntimeState(dataDir, effectiveRuntimeState.pid) : false;
      const cleanedStaleState = cleanedDesktopState || cleanedInline || cleanStaleDesktopPid();
      return stopResult({
        ok: true,
        stopped,
        alreadyStopped: !stopped,
        forced: desktopForced || effectiveRuntimeState?.forced === true,
        ...desktopFields,
        cleanedStaleState,
      });
    }
    return stopResult({
      pid: candidatePid,
      ...desktopFields,
      forced: desktopForced,
      error: `Refusing to signal PID ${candidatePid}: ${verification.reason ?? 'unverified process'}`,
    });
  }

  const deadline = Date.now() + timeoutMs;
  if (platform === 'win32') {
    if (effectiveRuntimeState?.shutdownToken) {
      await requestLocalShutdown(dataDir, effectiveRuntimeState.shutdownToken, timeoutMs);
    }
  } else {
    try {
      process.kill(candidatePid, 'SIGTERM');
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'ESRCH') return finishStop(candidatePid);
      return stopResult({
        pid: candidatePid,
        ...desktopFields,
        forced: desktopForced,
        error: `Failed to send SIGTERM to PID ${candidatePid}: ${errorMessage(err)}`,
      });
    }
  }

  const exitedGracefully = await waitForPidExit(candidatePid, deadline - Date.now(), effectiveRuntimeState?.ownerStartTime);
  if (exitedGracefully) return finishStop(candidatePid);

  if (!opts.force) {
    const reason = platform !== 'win32' ? 'SIGTERM'
      : effectiveRuntimeState?.shutdownToken ? 'shutdown request' : 'no shutdown pipe was found';
    return stopResult({
      pid: candidatePid,
      ...desktopFields,
      forced: desktopForced,
      error: `Leaf runtime (pid ${candidatePid}) did not exit within ${timeoutMs}ms after ${reason}; retry with --force`,
    });
  }

  // Remember the socket before killing the owner. A successor may rebind
  // the same pathname while we wait for process exit.
  let socket: fs.Stats | undefined;
  if (!isWindowsNamedPipe(socketPath)) {
    try { socket = fs.lstatSync(socketPath); } catch { /* no socket to clean */ }
  }
  try {
    if (!effectiveRuntimeState?.ownerStartTime ||
        verifyProcessIdentity({ pid: candidatePid, startTime: effectiveRuntimeState.ownerStartTime }, readProcessIdentity(candidatePid))) {
      process.kill(candidatePid, 'SIGKILL');
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ESRCH') {
      return stopResult({
        forced: true,
        pid: candidatePid,
        ...desktopFields,
        error: `Failed to send SIGKILL to PID ${candidatePid}: ${errorMessage(err)}`,
      });
    }
  }

  const exitedAfterKill = await waitForPidExit(candidatePid, FORCE_KILL_WAIT_MS, effectiveRuntimeState?.ownerStartTime);
  if (exitedAfterKill) await drainChildren();
  const cleanedInlineAfterKill = exitedAfterKill ? removeLocalInlineRuntimeState(dataDir, candidatePid) : false;
  const cleanedDesktopPidAfterKill = exitedAfterKill ? cleanStaleDesktopPid() : false;
  const cleanedStaleState = exitedAfterKill
    ? cleanedDesktopState || cleanedInlineAfterKill || cleanedDesktopPidAfterKill
    : cleanedDesktopState;
  if (exitedAfterKill && socket?.isSocket()) {
    try {
      // The PID may appear dead before the last thread drops the listening
      // descriptor. Give the original socket a bounded chance to close.
      const until = performance.now() + 500;
      for (;;) {
        const outcome = await probeUnixSocket(socketPath);
        const current = fs.lstatSync(socketPath);
        if (current.dev !== socket.dev || current.ino !== socket.ino || !current.isSocket()) break;
        if (outcome === 'refused') {
          fs.unlinkSync(socketPath);
          break;
        }
        if (outcome !== 'connected' || performance.now() >= until) break;
        await delay(50);
      }
    } catch {
      // Best effort. The next IPC bind also checks for stale sockets.
    }
  }
  return stopResult({
    ok: exitedAfterKill,
    stopped: exitedAfterKill,
    forced: true,
    pid: candidatePid,
    ...desktopFields,
    cleanedStaleState,
    ...(!exitedAfterKill
      ? { error: `Leaf runtime (pid ${candidatePid}) did not exit after SIGKILL` }
      : {}),
  });
}

export function formatLeafStopHuman(res: LeafStopResult): string {
  if (!res.ok) {
    return `leaf stop failed: ${res.error ?? 'unknown error'}\n`;
  }
  if (res.alreadyStopped) {
    const suffix = res.cleanedStaleState ? ' (cleaned stale runtime file)' : '';
    return `Leaf Agent is not running for ${res.dataDir}${suffix}.\n`;
  }
  if (res.pid === null) return `Stopped orphaned Leaf processes in ${res.elapsedMs}ms (${res.dataDir}).\n`;
  const mode = res.forced ? 'force-stopped (SIGKILL)' : 'stopped cleanly';
  if (res.desktopPid) {
    if (res.desktopPid === res.pid) {
      return `Leaf Agent Desktop (pid ${res.desktopPid}) ${mode} in ${res.elapsedMs}ms (${res.dataDir}).\n`;
    }
    return `Leaf Agent (pid ${res.pid}, desktop pid ${res.desktopPid}) ${mode} in ${res.elapsedMs}ms (${res.dataDir}).\n`;
  }
  return `Leaf Agent (pid ${res.pid}) ${mode} in ${res.elapsedMs}ms (${res.dataDir}).\n`;
}
