// Local status inspection and human-readable status formatting (`leaf status`).

import fs from 'node:fs';
import type { LocalRuntimeRunnersState } from '../../../platform/src/index.ts';
import { DEFAULT_PROBE_TIMEOUT_MS, probeGatewayHealthzDetails } from '../local-runtime-state.ts';
import {
  scanLocalWorktreeLandscape,
  type LocalWorktreeLandscape,
  type ScannedWorktreeEntry,
} from '../local-worktree-gc.ts';
import {
  formatBytesHuman,
  inspectLocalRuntime,
  parsePortFromUrl,
  resolveLifecycleTargets,
} from './runtime-probe.ts';

export interface LeafStatusReport {
  readonly running: boolean;
  readonly state: 'running' | 'degraded' | 'stopped';
  readonly degraded: boolean;
  readonly pid: number | null;
  readonly mode: 'local' | 'server' | 'unknown';
  readonly processModel: 'inline' | 'multi' | 'unknown';
  readonly startedAt: number | null;
  readonly gatewayUrl: string | null;
  readonly port: number | null;
  readonly gatewayHealthy: boolean;
  readonly kernelReachable: boolean;
  readonly activeRunners: number | null;
  readonly configuredRunners: number | null;
  readonly runnerCircuitOpen: boolean;
  readonly runners: LocalRuntimeRunnersState | null;
  readonly worktreeGcMounted: boolean | null;
  readonly staleRuntimeFile: boolean;
  readonly dataDir: string;
  readonly dataDirExists: boolean;
  readonly stateDbPath: string;
  readonly stateDbExists: boolean;
  readonly stateDbBytes: number;
  readonly socketPath: string;
  readonly worktrees: {
    readonly knownRepos: string[];
    readonly containerDirs: string[];
    readonly activeCount: number;
    readonly residualCount: number;
    readonly residualCleanCount: number;
    readonly residualUnmergedCount: number;
    readonly residualDanglingCount: number;
    readonly managedBranchCount: number;
    readonly mergedBranchCount: number;
    readonly unmergedBranchCount: number;
    readonly archiveRefCount: number;
    readonly expiredArchiveRefCount: number;
    readonly items: ScannedWorktreeEntry[];
  };
}

export async function inspectLeafStatus(opts: {
  readonly stateDbPath?: string;
  readonly dataDir?: string;
  readonly gatewayUrl?: string;
  readonly extraRepos?: readonly string[];
  readonly timeoutMs?: number;
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: number;
  readonly platform?: NodeJS.Platform;
  readonly currentUid?: number | null;
  readonly inspectCmdline?: (pid: number, platform: NodeJS.Platform) => Promise<string | null>;
} = {}): Promise<LeafStatusReport> {
  const env = opts.env ?? process.env;
  if (opts.extraRepos?.some((r) => !r.trim())) {
    throw new Error('--repo requires a non-empty directory path');
  }
  const timeoutMs = opts.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  const { hasExplicitDataDir, dataDir, settingsPath } = resolveLifecycleTargets(opts.dataDir, env);
  const dataDirExists = fs.existsSync(dataDir);
  const {
    stateDbPath, runtimeState, socketPath, candidatePid, pidAlive, desktopPid, desktopAlive, staleRuntimeFile, kernelReachable, gatewayUrl,
  } = await inspectLocalRuntime({
    stateDbPath: opts.stateDbPath,
    dataDir,
    hasExplicitDataDir,
    env,
    timeoutMs,
    gatewayUrl: opts.gatewayUrl,
    platform: opts.platform,
    inspectCmdline: opts.inspectCmdline,
  });
  let stateDbExists = false;
  let stateDbBytes = 0;
  try {
    const st = fs.statSync(stateDbPath);
    if (st.isFile()) {
      stateDbExists = true;
      stateDbBytes = st.size;
    }
  } catch {
    // missing
  }

  const gatewayProbe = gatewayUrl
    ? await probeGatewayHealthzDetails(gatewayUrl, timeoutMs, {
        retryOnTimeout: pidAlive || desktopAlive || kernelReachable,
      })
    : { ok: false };
  const gatewayHealthy = gatewayProbe.ok;
  const runners = (pidAlive && runtimeState?.runners) || gatewayProbe.runners || null;
  const runnersDegraded = Boolean(runners?.degraded);
  const gatewayDegraded =
    gatewayProbe.ok &&
    (gatewayProbe.degraded === true ||
      (gatewayProbe.status !== undefined && gatewayProbe.status.toLowerCase() !== 'ok'));
  const running = gatewayHealthy || kernelReachable || pidAlive || desktopAlive;
  const baseState: LeafStatusReport['state'] =
    gatewayHealthy && kernelReachable
      ? 'running'
      : running
        ? 'degraded'
        : 'stopped';
  const state: LeafStatusReport['state'] =
    baseState === 'running' && (runnersDegraded || gatewayDegraded)
      ? 'degraded'
      : baseState;
  const degraded = state === 'degraded';

  const landscape: LocalWorktreeLandscape = await scanLocalWorktreeLandscape({
    dataDir,
    stateDbPath,
    settingsPath,
    extraRepos: opts.extraRepos,
    env,
    now: opts.now,
    ...(opts.currentUid !== undefined ? { currentUid: opts.currentUid } : {}),
  });

  return {
    running,
    state,
    degraded,
    pid: pidAlive ? candidatePid : desktopAlive ? desktopPid : null,
    mode: runtimeState ? runtimeState.mode : running ? 'local' : 'unknown',
    processModel: runtimeState ? runtimeState.processModel : running ? 'inline' : 'unknown',
    startedAt: pidAlive && runtimeState ? runtimeState.startedAt : null,
    gatewayUrl,
    port: parsePortFromUrl(gatewayUrl),
    gatewayHealthy,
    kernelReachable,
    activeRunners: runners ? runners.active : null,
    configuredRunners: runners ? runners.configured : null,
    runnerCircuitOpen: Boolean(runners?.circuitOpen),
    runners,
    worktreeGcMounted: pidAlive && runtimeState ? runtimeState.worktreeGcMounted : null,
    staleRuntimeFile,
    dataDir,
    dataDirExists,
    stateDbPath,
    stateDbExists,
    stateDbBytes,
    socketPath,
    worktrees: {
      knownRepos: landscape.knownRepos,
      containerDirs: landscape.containerDirs,
      activeCount: landscape.counts.active,
      residualCount: landscape.counts.residual,
      residualCleanCount: landscape.counts.residualClean,
      residualUnmergedCount: landscape.counts.residualUnmerged,
      residualDanglingCount: landscape.counts.residualDangling,
      managedBranchCount: landscape.counts.managedBranches,
      mergedBranchCount: landscape.counts.mergedBranches,
      unmergedBranchCount: landscape.counts.unmergedBranches,
      archiveRefCount: landscape.counts.archiveRefs,
      expiredArchiveRefCount: landscape.counts.expiredArchiveRefs,
      items: landscape.worktrees,
    },
  };
}

export function formatLeafStatusHuman(report: LeafStatusReport): string {
  const stateLabel =
    report.pid !== null
      ? `${report.state} (${report.mode}, ${report.processModel}, pid ${report.pid})`
      : report.state;
  const gwLabel = report.gatewayUrl
    ? `${report.gatewayUrl}${report.port ? ` (port ${report.port})` : ''} [${report.gatewayHealthy ? 'healthy' : 'unreachable'}]`
    : 'not running';
  const dbSize = report.stateDbExists ? formatBytesHuman(report.stateDbBytes) : 'missing';

  const lines = [
    `Leaf Agent Status: ${stateLabel}`,
    `  Gateway:    ${gwLabel}`,
    `  Kernel IPC: ${report.socketPath} [${report.kernelReachable ? 'reachable' : 'offline'}]`,
  ];
  if (report.runners !== null) {
    const r = report.runners;
    const statusParts: string[] = [];
    if (r.degraded) statusParts.push('degraded');
    if (r.circuitOpen) {
      statusParts.push(
        r.circuitOpenRunners.length > 0
          ? `circuit open: ${r.circuitOpenRunners.join(', ')}`
          : 'circuit open',
      );
    }
    if (r.recovering) {
      statusParts.push('recovering');
    } else if (r.nextRecoveryAt !== null) {
      const waitSec = Math.max(0, Math.ceil((r.nextRecoveryAt - Date.now()) / 1000));
      statusParts.push(`auto-recovery in ${waitSec}s`);
    }
    const runnerTag = statusParts.length > 0 ? statusParts.join('; ') : 'healthy';
    lines.push(`  Runners:    ${r.active}/${r.configured} active [${runnerTag}]`);
  }
  lines.push(
    `  Data dir:   ${report.dataDir}${report.dataDirExists ? '' : ' (not created yet)'}`,
    `  State DB:   ${report.stateDbPath} (${dbSize})`,
  );
  if (report.worktreeGcMounted !== null) {
    lines.push(`  WorktreeGC: ${report.worktreeGcMounted ? 'mounted' : 'disabled'}`);
  }
  lines.push(
    `  Worktrees:  ${report.worktrees.activeCount} active, ${report.worktrees.residualCount} residual` +
      ` (${report.worktrees.residualCleanCount} clean, ${report.worktrees.residualUnmergedCount} unmerged` +
      `${report.worktrees.residualDanglingCount > 0 ? `, ${report.worktrees.residualDanglingCount} dangling` : ''})`,
  );
  lines.push(
    `  Git refs:   ${report.worktrees.managedBranchCount} leaf/* branches` +
      ` (${report.worktrees.mergedBranchCount} merged, ${report.worktrees.unmergedBranchCount} unmerged), ` +
      `${report.worktrees.archiveRefCount} archive refs` +
      `${report.worktrees.expiredArchiveRefCount > 0 ? ` (${report.worktrees.expiredArchiveRefCount} expired)` : ''}`,
  );
  if (report.staleRuntimeFile) {
    lines.push(`  [NOTE] Stale runtime state file found (process exited); run \`leaf stop\` or \`leaf up\` to clear.`);
  }
  return `${lines.join('\n')}\n`;
}
