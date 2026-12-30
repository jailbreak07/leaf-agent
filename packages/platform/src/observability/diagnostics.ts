// Gateway diagnostics snapshot aggregation, `/healthz` state classification,
// and human-readable multi-subsystem diagnostics formatting.

import path from 'node:path';
import { isWindowsNamedPipe } from '../ipc-endpoint.ts';
import type {
  EventLoopDelaySnapshot,
  EventLoopDelayTracker,
  KeyedLatencyTracker,
} from '../latency-metrics.ts';
import {
  getRecentSlowRequests,
  resolveSlowThresholdMs,
} from '../observability-http.ts';
import { redactSecrets } from '../secret-guard.ts';
import { formatSystemdDriftLines, type SystemdDriftReport } from '../systemd-drift.ts';
import {
  parseRunnerProcessDiagnosticsSnapshot,
  probeExecdDiagnostics,
  queryKernelDiagnostics,
  readLocalRunnerDiagnostics,
} from './probes.ts';
import type {
  ActorAggregateSummary,
  CursorActorPage,
  DaemonMemorySnapshot,
  ExecdDiagnosticsSnapshot,
  GatewayDiagnosticsSnapshot,
  GatewayHealthzState,
  GatewayNodeDispatchSnapshot,
  KernelDiagnosticsSnapshot,
  KernelNodesSummary,
  RunnerProcessDiagnosticsSnapshot,
  SyncResponseCacheStats,
} from './types.ts';

function inferDataDirFromSocketPath(socketPath: string | undefined): string {
  if (!socketPath || isWindowsNamedPipe(socketPath)) return '';
  const resolved = path.resolve(socketPath);
  const parent = path.dirname(resolved);
  if (path.basename(parent) === 'run') {
    return path.dirname(parent);
  }
  return parent;
}

function aggregateRunnerProcessDiagnostics(processes: readonly RunnerProcessDiagnosticsSnapshot[]): {
  pid: number;
  memory: DaemonMemorySnapshot;
  eventLoopDelay: EventLoopDelaySnapshot;
  activeWarmSessions: number;
  processes: RunnerProcessDiagnosticsSnapshot[];
} | null {
  if (processes.length === 0) return null;
  if (processes.length === 1) {
    const only = processes[0]!;
    return {
      pid: only.pid,
      memory: only.memory,
      eventLoopDelay: only.eventLoopDelay,
      activeWarmSessions: only.activeWarmSessions,
      processes: [only],
    };
  }
  let rssBytes = 0;
  let heapUsedBytes = 0;
  let heapTotalBytes = 0;
  let hasHeapTotal = false;
  let activeWarmSessions = 0;
  let worstEl = processes[0]!.eventLoopDelay;
  for (const proc of processes) {
    rssBytes += proc.memory.rssBytes;
    heapUsedBytes += proc.memory.heapUsedBytes;
    if (typeof proc.memory.heapTotalBytes === 'number') {
      heapTotalBytes += proc.memory.heapTotalBytes;
      hasHeapTotal = true;
    }
    activeWarmSessions += proc.activeWarmSessions;
    if (
      proc.eventLoopDelay.p95Ms > worstEl.p95Ms ||
      (proc.eventLoopDelay.p95Ms === worstEl.p95Ms && proc.eventLoopDelay.maxMs > worstEl.maxMs)
    ) {
      worstEl = proc.eventLoopDelay;
    }
  }
  return {
    pid: processes[0]!.pid,
    memory: {
      rssBytes,
      heapUsedBytes,
      ...(hasHeapTotal ? { heapTotalBytes } : {}),
    },
    eventLoopDelay: worstEl,
    activeWarmSessions,
    processes: [...processes],
  };
}

export async function collectGatewayDiagnostics(opts: {
  storeKey: object; startedAt: number; socketPath: string; cacheStats: SyncResponseCacheStats;
  actors?: ReadonlyArray<{ status?: string }>;
  actorSummary?: ActorAggregateSummary;
  actorPage?: CursorActorPage;
  slowRequestThresholdMs?: number; env?: NodeJS.ProcessEnv;
  latencyTracker?: KeyedLatencyTracker; eventLoopDelay?: EventLoopDelayTracker;
  nodeDispatch?: GatewayNodeDispatchSnapshot;
  runnerDiagnostics?: RunnerProcessDiagnosticsSnapshot | readonly RunnerProcessDiagnosticsSnapshot[];
}): Promise<GatewayDiagnosticsSnapshot> {
  const [kernelDiag, execdDiag] = await Promise.all([
    queryKernelDiagnostics(opts.socketPath, 1500, { env: opts.env }),
    probeExecdDiagnostics({ env: opts.env }),
  ]);
  const explicitRunnerProcs = opts.runnerDiagnostics
    ? (Array.isArray(opts.runnerDiagnostics) ? opts.runnerDiagnostics : [opts.runnerDiagnostics])
        .map((item) => parseRunnerProcessDiagnosticsSnapshot(item))
        .filter((item): item is RunnerProcessDiagnosticsSnapshot => Boolean(item))
    : null;
  const candidateDataDir =
    opts.env?.LEAF_DATA_DIR?.trim() ||
    (opts.env?.LEAF_STATE_DB?.trim() ? path.dirname(path.resolve(opts.env.LEAF_STATE_DB.trim())) : '') ||
    inferDataDirFromSocketPath(opts.socketPath);
  const discoveredRunnerProcs =
    explicitRunnerProcs ?? (candidateDataDir ? readLocalRunnerDiagnostics(candidateDataDir) : []);
  const runnerProcessAgg = aggregateRunnerProcessDiagnostics(discoveredRunnerProcs);
  let actorCounts: GatewayDiagnosticsSnapshot['runner']['actors'];
  if (opts.actorSummary) {
    actorCounts = {
      total: opts.actorSummary.total,
      running: opts.actorSummary.running,
      idle: opts.actorSummary.idle,
      exited: opts.actorSummary.exited,
      byStatus: opts.actorSummary.byStatus,
      byRole: opts.actorSummary.byRole,
      byEngine: opts.actorSummary.byEngine,
    };
  } else {
    let running = 0; let idle = 0; let exited = 0;
    const list = opts.actors ?? [];
    for (const a of list) {
      if (a.status === 'running') running += 1;
      else if (a.status === 'exited' || a.status === 'closed' || a.status === 'killed') exited += 1;
      else idle += 1;
    }
    actorCounts = { total: list.length, running, idle, exited };
  }
  const sched = (kernelDiag.metrics?.scheduler ?? null) as Record<string, unknown> | null;
  const mem = process.memoryUsage();
  return {
    ok: true,
    ts: Date.now(),
    gateway: {
      pid: process.pid,
      uptimeSec: Math.floor(process.uptime()),
      startedAt: opts.startedAt,
      memory: { rssBytes: mem.rss, heapUsedBytes: mem.heapUsed, heapTotalBytes: mem.heapTotal },
      cache: opts.cacheStats,
      slowRequestThresholdMs: resolveSlowThresholdMs(opts.slowRequestThresholdMs, opts.env),
      recentSlowRequests: getRecentSlowRequests(opts.storeKey),
      ...(opts.latencyTracker ? { latency: opts.latencyTracker.snapshot(32) } : {}),
      ...(opts.eventLoopDelay ? { eventLoopDelay: opts.eventLoopDelay.snapshot() } : {}),
    },
    kernel: { available: kernelDiag.available, latencyMs: kernelDiag.latencyMs, metrics: kernelDiag.metrics, ...(kernelDiag.error ? { error: kernelDiag.error } : {}) },
    execd: execdDiag,
    runner: {
      ...(runnerProcessAgg
        ? {
            pid: runnerProcessAgg.pid,
            memory: runnerProcessAgg.memory,
            eventLoopDelay: runnerProcessAgg.eventLoopDelay,
            activeWarmSessions: runnerProcessAgg.activeWarmSessions,
            processes: runnerProcessAgg.processes,
          }
        : {}),
      activeTurns: typeof sched?.activeTurns === 'number' ? sched.activeTurns : null,
      activeTurnActors: Array.isArray(sched?.activeTurnActors) ? (sched.activeTurnActors as string[]) : [],
      draining: typeof sched?.draining === 'boolean' ? sched.draining : null,
      quarantinedActors: typeof sched?.quarantinedActors === 'number' ? sched.quarantinedActors : null,
      providerCircuitOpen: typeof sched?.providerCircuitOpen === 'boolean' ? sched.providerCircuitOpen : null,
      providerFailuresInWindow: typeof sched?.providerFailuresInWindow === 'number' ? sched.providerFailuresInWindow : null,
      haltedEngines: Array.isArray(sched?.haltedEngines) ? (sched.haltedEngines as string[]) : [],
      nodes: kernelDiag.nodes,
      nodesSummary: kernelDiag.nodesSummary ?? null,
      actors: actorCounts,
    },
    ...(opts.actorPage ? { actors: opts.actorPage } : {}),
    ...(opts.nodeDispatch
      ? {
          nodeDispatch: {
            ...opts.nodeDispatch,
            lastError: opts.nodeDispatch.lastError ? redactSecrets(opts.nodeDispatch.lastError) : null,
          },
        }
      : {}),
  };
}

export function classifyGatewayHealthz(health: Record<string, unknown> | undefined | null): {
  state: GatewayHealthzState;
  statusLabel: string;
} {
  if (!health || typeof health !== 'object' || Array.isArray(health)) {
    return { state: 'unknown', statusLabel: 'unknown' };
  }
  const hasOkBool = typeof health.ok === 'boolean';
  const rawStatus =
    typeof health.status === 'string'
      ? health.status.replace(/[\r\n\t]+/g, ' ').trim().slice(0, 64)
      : '';
  if (!hasOkBool && !rawStatus) {
    return { state: 'unknown', statusLabel: 'unknown' };
  }
  if (health.ok === false || (rawStatus !== '' && rawStatus.toLowerCase() !== 'ok')) {
    return { state: 'degraded', statusLabel: rawStatus || 'degraded' };
  }
  return { state: 'ok', statusLabel: rawStatus || 'ok' };
}

export function formatDiagnosticsSummary(report: {
  ts: number;
  kernel: KernelDiagnosticsSnapshot;
  gateway?: {
    available: boolean;
    ok?: boolean;
    degraded?: boolean;
    healthState?: GatewayHealthzState;
    url: string;
    status?: number;
    latencyMs: number;
    data?: GatewayDiagnosticsSnapshot;
    fallback?: 'healthz';
    health?: Record<string, unknown>;
    diagnosticsAuthRequired?: boolean;
    error?: string;
  } | null;
  execd: ExecdDiagnosticsSnapshot;
  systemdDrift?: SystemdDriftReport | null;
}): string {
  const fmtMb = (b: number) => `${(b / (1024 * 1024)).toFixed(1)}MiB`;
  const lines: string[] = [`Leaf Diagnostics (${new Date(report.ts).toISOString()})`];
  if (report.kernel.available && report.kernel.metrics) {
    const m = report.kernel.metrics as Record<string, any>;
    const sched = m.scheduler ?? {};
    const gc = m.groupCommit ?? {};
    const wal = m.walCheckpoint ?? {};
    lines.push(`kernel: OK (${report.kernel.latencyMs}ms) req=${m.requestsHandled ?? 0} conns=${m.activeConnections ?? 0} seq=${m.latestSyncSeq ?? 0}`);
    lines.push(`  scheduler: activeTurns=${sched.activeTurns ?? 0} draining=${Boolean(sched.draining)} quarantined=${sched.quarantinedActors ?? 0} circuitOpen=${Boolean(sched.providerCircuitOpen)} halted=[${(sched.haltedEngines ?? []).join(',')}]`);
    lines.push(`  sqlite-write: batches=${gc.totalBatches ?? 0} ops=${gc.totalOps ?? 0} avgBatch=${Number(gc.avgBatchSize ?? 0).toFixed(1)} walRuns=${wal.runs ?? 0}/${wal.truncateRuns ?? 0}`);
    const metricNodes =
      m.nodes && typeof m.nodes === 'object' && !Array.isArray(m.nodes)
        ? (m.nodes as KernelNodesSummary)
        : null;
    const nodesSummary = report.kernel.nodesSummary ?? metricNodes;
    if (nodesSummary) {
      lines.push(`  nodes: total=${nodesSummary.totalNodes ?? 0} online=${nodesSummary.onlineNodes ?? 0} draining=${nodesSummary.drainingNodes ?? 0} leases(active=${nodesSummary.activeWorktreeLeases ?? 0}, waiting=${nodesSummary.waitingNodeLeases ?? 0})`);
    } else if (report.kernel.nodes.length > 0) {
      lines.push(`  nodes: ${report.kernel.nodes.length} node(s) registered`);
    }
  } else {
    lines.push(`kernel: UNAVAILABLE (${report.kernel.error ?? 'unreachable'}) [${report.kernel.socketPath}]`);
  }
  if (report.gateway) {
    if (report.gateway.available && report.gateway.data) {
      const gw = report.gateway.data.gateway;
      lines.push(`gateway: OK (${report.gateway.latencyMs}ms) pid=${gw.pid} up=${gw.uptimeSec}s rss=${fmtMb(gw.memory.rssBytes)} heap=${fmtMb(gw.memory.heapUsedBytes)}`);
      lines.push(`  cache: entries=${gw.cache.entries} syncFrames=${gw.cache.syncFrameEntries} sse(sync=${gw.cache.syncSubscribers}, feed=${gw.cache.feedSubscribers}) slowRecent=${gw.recentSlowRequests.length}`);
      const gwRunner = report.gateway.data.runner;
      if (
        gwRunner &&
        (typeof gwRunner.pid === 'number' ||
          gwRunner.memory ||
          gwRunner.eventLoopDelay ||
          typeof gwRunner.activeWarmSessions === 'number')
      ) {
        const parts: string[] = [];
        if (typeof gwRunner.pid === 'number') parts.push(`pid=${gwRunner.pid}`);
        if (gwRunner.memory) {
          parts.push(`rss=${fmtMb(gwRunner.memory.rssBytes)} heap=${fmtMb(gwRunner.memory.heapUsedBytes)}`);
        }
        if (typeof gwRunner.activeWarmSessions === 'number') {
          parts.push(`warmSessions=${gwRunner.activeWarmSessions}`);
        }
        if (gwRunner.eventLoopDelay) {
          parts.push(`el(p95=${gwRunner.eventLoopDelay.p95Ms}ms, max=${gwRunner.eventLoopDelay.maxMs}ms)`);
        }
        if (Array.isArray(gwRunner.processes) && gwRunner.processes.length > 1) {
          parts.push(`procs=${gwRunner.processes.length}`);
        }
        lines.push(`  runner: ${parts.join(' ')}`);
      }
      if (!report.kernel.available) {
        const remoteSummary =
          gwRunner?.nodesSummary && typeof gwRunner.nodesSummary === 'object' && !Array.isArray(gwRunner.nodesSummary)
            ? gwRunner.nodesSummary
            : null;
        if (remoteSummary) {
          lines.push(`  nodes: total=${remoteSummary.totalNodes ?? 0} online=${remoteSummary.onlineNodes ?? 0} draining=${remoteSummary.drainingNodes ?? 0} leases(active=${remoteSummary.activeWorktreeLeases ?? 0}, waiting=${remoteSummary.waitingNodeLeases ?? 0})`);
        } else if (Array.isArray(gwRunner?.nodes) && gwRunner.nodes.length > 0) {
          lines.push(`  nodes: ${gwRunner.nodes.length} node(s) registered`);
        }
      }
    } else if (report.gateway.available) {
      const h = report.gateway.health;
      const { state: healthState, statusLabel } = classifyGatewayHealthz(h);
      const pidPart = typeof h?.pid === 'number' && Number.isFinite(h.pid) ? ` pid=${h.pid}` : '';
      const upPart =
        typeof h?.uptimeMs === 'number' && Number.isFinite(h.uptimeMs)
          ? ` up=${Math.floor(h.uptimeMs / 1000)}s`
          : typeof h?.uptimeSec === 'number' && Number.isFinite(h.uptimeSec)
            ? ` up=${Math.floor(h.uptimeSec)}s`
            : '';
      const fallbackName = report.gateway.fallback ?? 'healthz';
      if (report.gateway.diagnosticsAuthRequired) {
        const httpStatus = report.gateway.status ?? 200;
        if (healthState === 'degraded') {
          lines.push(
            `gateway: DEGRADED (healthz ${httpStatus} status=${statusLabel}; detailed diagnostics require coordinator auth) (${report.gateway.latencyMs}ms)${pidPart}${upPart} [${report.gateway.url}]`,
          );
        } else if (healthState === 'unknown') {
          const detail = h ? `unrecognized /healthz ${httpStatus}` : `non-JSON /healthz ${httpStatus}`;
          lines.push(
            `gateway: UNKNOWN (${detail}; detailed diagnostics require coordinator auth) (${report.gateway.latencyMs}ms)${pidPart}${upPart} health=unknown [${report.gateway.url}]`,
          );
        } else {
          lines.push(
            `gateway: OK (healthz ${httpStatus}; detailed diagnostics require coordinator auth) (${report.gateway.latencyMs}ms)${pidPart}${upPart} [${report.gateway.url}]`,
          );
        }
      } else if (healthState === 'degraded') {
        lines.push(
          `gateway: DEGRADED (${report.gateway.latencyMs}ms) via ${fallbackName} status=${statusLabel}${pidPart}${upPart} [${report.gateway.url}]`,
        );
      } else if (healthState === 'unknown') {
        lines.push(
          `gateway: UNKNOWN (${report.gateway.latencyMs}ms) via ${fallbackName}${pidPart}${upPart} health=unknown [${report.gateway.url}]`,
        );
      } else {
        lines.push(
          `gateway: OK (${report.gateway.latencyMs}ms) via ${fallbackName}${pidPart}${upPart} [${report.gateway.url}]`,
        );
      }
    } else {
      lines.push(`gateway: UNAVAILABLE (${report.gateway.error ?? 'unreachable'}) [${report.gateway.url}]`);
    }
  }
  if (report.execd.available && report.execd.ping) {
    const ping = report.execd.ping;
    const extras: string[] = [];
    if (ping.memory) {
      extras.push(`rss=${fmtMb(ping.memory.rssBytes)} heap=${fmtMb(ping.memory.heapUsedBytes)}`);
    }
    if (ping.activeBackgroundTasks) {
      extras.push(`bg=${ping.activeBackgroundTasks.active}/${ping.activeBackgroundTasks.max}`);
    }
    if (typeof ping.activeSandboxCount === 'number') {
      extras.push(`sandboxes=${ping.activeSandboxCount}`);
    }
    if (ping.eventLoopDelay) {
      extras.push(`el(p95=${ping.eventLoopDelay.p95Ms}ms, max=${ping.eventLoopDelay.maxMs}ms)`);
    }
    const extraSuffix = extras.length > 0 ? ` ${extras.join(' ')}` : '';
    lines.push(`execd: OK (${report.execd.latencyMs ?? 0}ms) pid=${ping.pid ?? '-'} uptimeMs=${ping.uptimeMs ?? '-'}${extraSuffix}`);
  } else {
    lines.push(`execd: ${report.execd.configured ? 'UNAVAILABLE' : 'NOT_CONFIGURED'} (${report.execd.error ?? 'unavailable'})`);
  }
  if (report.systemdDrift) {
    lines.push(...formatSystemdDriftLines(report.systemdDrift));
  }
  return lines.join('\n');
}
