import path from 'node:path';
import { queryActiveResourceWorkers } from '../../../../store/src/index.ts';
import { getTurnControl, type RouteContext } from '../context.ts';
import {
  WORKER_TOKEN_WINDOW_MS,
  metric,
  round1,
  type ProcessSample,
  type ProjectWorkerRow,
  type ResourcesTelemetrySnapshot,
  type ServiceSliceRow,
} from './types.ts';

const CORE_SERVICE_SLICES = ['leaf-kernel', 'leaf-gateway', 'leaf-runner', 'leaf-execd'] as const;
const OPTIONAL_RUNTIME_SLICES: ReadonlySet<string> = new Set([
  'codex',
  'claude',
  'opencode',
  'devin',
  'kimi',
  'pi',
  'agy',
]);
const SHARED_INFRA_SLICES = new Set(['leaf-gateway', 'leaf-kernel', 'leaf-execd', 'leaf-inline']);

export function instanceProcesses(rows: ProcessSample[] | null): ProcessSample[] | null {
  const self = rows?.find((p) => p.pid === process.pid);
  if (!self || !rows) return null;
  const instance = self.args.match(/(?:^|\s)(--leaf-instance=\S+)/)?.[1];
  const children = new Map<number, ProcessSample[]>();
  const owned = new Set([self.pid]);
  for (const p of rows) {
    // The CLI supervisor tags its children. System services have separate
    // parents, so accept their units only from the matching system gateway.
    if (
      (instance && p.ppid === self.ppid && p.args.split(/\s+/).includes(instance)) ||
      (self.unit === 'leaf-gateway.service' && /^leaf-(?:kernel|runner@\d+|execd)\.service$/.test(p.unit ?? ''))
    ) {
      owned.add(p.pid);
    }
    const siblings = children.get(p.ppid) ?? [];
    siblings.push(p);
    children.set(p.ppid, siblings);
  }
  // Set iteration visits newly added descendants, independent of ps row order.
  for (const pid of owned) {
    for (const child of children.get(pid) ?? []) owned.add(child.pid);
  }
  return rows.filter((p) => owned.has(p.pid));
}

function serviceName(p: ProcessSample, selfName: string): string | undefined {
  if (p.pid === process.pid) return selfName;
  // Match only the executable or Node entrypoint. A prompt, a project path or
  // desktop IDE helpers must never count as a CLI/service process.
  const exe = path.basename(p.args.split(/\s+/, 1)[0]!).replace(/\.exe$/i, '');
  if ((CORE_SERVICE_SLICES as readonly string[]).includes(exe) || OPTIONAL_RUNTIME_SLICES.has(exe)) {
    return exe;
  }
  if (exe !== 'node') return;
  const entry =
    /^\S+\s+(?:\S*\/)?packages\/(kernel|gateway|runner|execd|cli)\/(?:src|dist)\/(index|daemon|runner-daemon)\.(?:ts|js)(?:\s|$)/.exec(
      p.args,
    );
  if (!entry) return;
  if (entry[1] === 'cli') return entry[2] === 'runner-daemon' ? 'leaf-runner' : undefined;
  return 'leaf-' + entry[1];
}

export function aggregateServiceSlices(
  procs: ProcessSample[] | null,
  opts: { inline: boolean; selfName: string; platform: NodeJS.Platform; ramTotalMb: number | null; cpuCores: number },
): ResourcesTelemetrySnapshot['blocks']['services'] {
  const { inline, selfName, platform, ramTotalMb, cpuCores } = opts;
  const selfOnly = procs?.[0]?.selfOnly;
  const source = selfOnly ? 'process' : 'ps';
  const cpuWindow = selfOnly || platform === 'linux' ? 'since-start' : 'instant';
  const slices: readonly string[] = inline ? [selfName] : CORE_SERVICE_SLICES;
  const byService = new Map(slices.map((name) => [name, { rssKb: 0, cpu: 0, pids: 0 }]));
  let totalRssKb = 0;
  let totalCpu = 0;
  let totalPids = 0;
  for (const p of procs ?? []) {
    const name = serviceName(p, selfName);
    if (!name) continue;
    let group = byService.get(name);
    if (!group) {
      if (!OPTIONAL_RUNTIME_SLICES.has(name)) continue;
      group = { rssKb: 0, cpu: 0, pids: 0 };
      byService.set(name, group);
    }
    group.rssKb += p.rssKb;
    group.cpu += p.cpuPct;
    group.pids += 1;
    totalRssKb += p.rssKb;
    totalCpu += p.cpuPct;
    totalPids += 1;
  }
  const items: ServiceSliceRow[] = Array.from(byService, ([name, group]) => {
    const measured = procs && (!selfOnly || name === selfName);
    return {
      name,
      rssMb: metric(measured ? round1(group.rssKb / 1024) : null, 'MB', source, 'instant', ramTotalMb),
      cpuPct: metric(measured ? round1(group.cpu) : null, '%', source, cpuWindow, cpuCores * 100),
      pidCount: metric(measured ? group.pids : null, 'pids', source, 'instant'),
    };
  });
  return {
    available: procs !== null,
    totalRssMb: metric(procs ? round1(totalRssKb / 1024) : null, 'MB', source, 'instant', ramTotalMb),
    totalCpuPct: metric(procs ? round1(totalCpu) : null, '%', source, cpuWindow, cpuCores * 100),
    totalPids: metric(procs ? totalPids : null, 'pids', source, 'instant'),
    items,
  };
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function matchProcessActorStrength(args: string, actorId: string): 0 | 1 | 2 {
  const id = actorId.trim();
  if (!id || !args.includes(id)) return 0;
  const escaped = escapeRegExp(id);
  const explicitFlagRe = new RegExp(
    `(?:^|\\s)(?:--actor(?:[-_]id)?(?:=|\\s+)|LEAF_ACTOR_ID=)["']?${escaped}["']?(?:$|\\s)`,
  );
  if (explicitFlagRe.test(args)) return 2;
  // Generic or ultra-short IDs (e.g. "root") must not match arbitrary paths like /root/.nvm.
  if (id === 'root' || id.length < 3) return 0;
  const tokenBoundaryRe = new RegExp(`(?:^|[\\s="'/\\\\:])${escaped}(?:$|[\\s="'/\\\\:])`);
  return tokenBoundaryRe.test(args) ? 1 : 0;
}

function attributeProcessesToActors(
  procs: readonly ProcessSample[] | null,
  activeRows: ReadonlyArray<{ id: string; status: string }>,
  selfName: string,
): Map<string, { rssKb: number; cpuPct: number }> {
  const totals = new Map<string, { rssKb: number; cpuPct: number }>();
  if (!procs || procs.length === 0 || activeRows.length === 0) return totals;

  const ownerByPid = new Map<number, string>();
  const childrenByPpid = new Map<number, ProcessSample[]>();
  const procByPid = new Map<number, ProcessSample>();
  const directRoots: number[] = [];

  for (const p of procs) {
    procByPid.set(p.pid, p);
    const list = childrenByPpid.get(p.ppid);
    if (list) list.push(p);
    else childrenByPpid.set(p.ppid, [p]);

    if (p.pid === process.pid) continue;
    const svc = serviceName(p, selfName);
    if (svc && SHARED_INFRA_SLICES.has(svc)) continue;

    let bestActorId: string | null = null;
    let bestStrength = 0;
    let bestRunning = false;
    for (const a of activeRows) {
      const strength = matchProcessActorStrength(p.args, a.id);
      if (strength === 0) continue;
      const isRunning = a.status === 'running';
      if (
        bestActorId === null ||
        strength > bestStrength ||
        (strength === bestStrength && isRunning && !bestRunning) ||
        (strength === bestStrength && isRunning === bestRunning && a.id.length > bestActorId.length)
      ) {
        bestActorId = a.id;
        bestStrength = strength;
        bestRunning = isRunning;
      }
    }
    if (bestActorId !== null) {
      ownerByPid.set(p.pid, bestActorId);
      directRoots.push(p.pid);
    }
  }

  // Propagate exclusive actor ownership down each matched process's child tree.
  const queue = [...directRoots];
  for (let i = 0; i < queue.length; i += 1) {
    const pid = queue[i]!;
    const owner = ownerByPid.get(pid);
    if (!owner) continue;
    for (const child of childrenByPpid.get(pid) ?? []) {
      if (child.pid === process.pid || ownerByPid.has(child.pid)) continue;
      const svc = serviceName(child, selfName);
      if (svc && SHARED_INFRA_SLICES.has(svc)) continue;
      ownerByPid.set(child.pid, owner);
      queue.push(child.pid);
    }
  }

  for (const [pid, actorId] of ownerByPid) {
    const p = procByPid.get(pid);
    if (!p) continue;
    const acc = totals.get(actorId);
    if (acc) {
      acc.rssKb += p.rssKb;
      acc.cpuPct += p.cpuPct;
    } else {
      totals.set(actorId, { rssKb: p.rssKb, cpuPct: p.cpuPct });
    }
  }
  return totals;
}

export function queryActiveWorkers(
  ctx: RouteContext,
  now: number,
  procs: ProcessSample[] | null,
  deviceLabelByNodeId: ReadonlyMap<string, string | null>,
  selfName: string,
) {
  const snapshot = queryActiveResourceWorkers(ctx.store.db, now - WORKER_TOKEN_WINDOW_MS, 30);
  if (!snapshot) {
    return {
      activeWorkers: metric<number>(null, 'workers', 'sqlite:actors', 'instant'),
      runningWorkers: metric<number>(null, 'workers', 'sqlite:actors', 'instant'),
      items: [] as ProjectWorkerRow[],
    };
  }
  const activeLeases =
    typeof ctx.nodeBridge?.listActiveTurnLeases === 'function' ? ctx.nodeBridge.listActiveTurnLeases() : [];
  const activeLeaseByTurnId = new Map<string, string>();
  const activeNodeByActorFromLease = new Map<string, string>();
  for (const lease of activeLeases) {
    if (lease.turnId && lease.nodeId) {
      activeLeaseByTurnId.set(lease.turnId, lease.nodeId);
    }
    const leaseActorId = (lease as unknown as { actorId?: unknown }).actorId;
    if (typeof leaseActorId === 'string' && leaseActorId.trim() && lease.nodeId) {
      activeNodeByActorFromLease.set(leaseActorId.trim(), lease.nodeId);
    }
  }
  const { activeRows, tokenMap } = snapshot;
  const remoteNodeByActor = new Map<string, string>();
  for (const a of activeRows) {
    const activeRemoteTurn = getTurnControl(ctx)?.getActiveActorTurn(a.id) ?? null;
    const remoteNodeId =
      (activeRemoteTurn?.turnId && activeLeaseByTurnId.get(activeRemoteTurn.turnId)) ||
      activeNodeByActorFromLease.get(a.id) ||
      (activeRemoteTurn?.nodeId && !ctx.nodeBridge ? activeRemoteTurn.nodeId : undefined);
    if (remoteNodeId) remoteNodeByActor.set(a.id, remoteNodeId);
  }
  const localActiveRows = activeRows.filter((a) => !remoteNodeByActor.has(a.id));
  const procTotalsByActor = attributeProcessesToActors(procs, localActiveRows, selfName);
  let runningCount = 0;
  const items: ProjectWorkerRow[] = activeRows.map((a) => {
    if (a.status === 'running') runningCount += 1;
    const activeTurnStartedAt =
      typeof a.active_turn_started_at === 'number' && Number.isFinite(a.active_turn_started_at) && a.active_turn_started_at > 0
        ? a.active_turn_started_at
        : null;
    const durAnchor = activeTurnStartedAt ?? (Number(a.updated_at) > 0 ? Number(a.updated_at) : null);
    const durSec = a.status === 'running' && durAnchor !== null ? Math.max(0, Math.round((now - durAnchor) / 1000)) : null;
    const tok = tokenMap.get(a.id);
    const remoteNodeId = remoteNodeByActor.get(a.id);
    const procUsage = !remoteNodeId ? procTotalsByActor.get(a.id) : undefined;
    return {
      id: a.id,
      name: a.name || a.id,
      kind: a.kind,
      projectId: a.project_id ?? null,
      status: a.status,
      runningDurationSec: metric(
        durSec,
        's',
        activeTurnStartedAt !== null ? 'sqlite:turn_attempts.started_at' : 'sqlite:actors.updated_at',
        'current-state',
      ),
      tokensPerMin: metric(tok && tok.rows > 0 ? round1(tok.tokens / 15) : null, 'tok/min', 'sqlite:usage', '15m'),
      rssMb: metric(procUsage ? round1(procUsage.rssKb / 1024) : null, 'MB', 'ps:actor-match', 'instant'),
      cpuPct: metric(procUsage ? round1(procUsage.cpuPct) : null, '%', 'ps:actor-match', 'instant'),
      ...(remoteNodeId
        ? {
            nodeId: remoteNodeId,
            deviceLabel: deviceLabelByNodeId.get(remoteNodeId) ?? null,
          }
        : {}),
    };
  });
  items.sort(
    (a, b) =>
      (a.status === 'running' ? 0 : 1) - (b.status === 'running' ? 0 : 1) ||
      (b.tokensPerMin.value ?? -1) - (a.tokensPerMin.value ?? -1),
  );
  return {
    activeWorkers: metric(activeRows.length, 'workers', 'sqlite:actors', 'instant'),
    runningWorkers: metric(runningCount, 'workers', 'sqlite:actors', 'instant'),
    items: items.slice(0, 15),
  };
}

export function computeVerdict(blocks: ResourcesTelemetrySnapshot['blocks']): ResourcesTelemetrySnapshot['verdict'] {
  const { gatewayP95Ms: gwP95, gatewayMaxMs: gwMax, kernelP95Ms: kP95, kernelMaxMs: kMax } = blocks.eventLoop;
  const { ramPct, diskPct, cpuLoad1m, cpuCores } = blocks.host;
  const loadRatio = cpuLoad1m.value !== null && cpuCores > 0 ? cpuLoad1m.value / cpuCores : null;
  const top = [...blocks.services.items]
    .filter((s) => (s.cpuPct.value ?? 0) > 0 || (s.rssMb.value ?? 0) > 0)
    .sort((a, b) => (b.cpuPct.value ?? 0) - (a.cpuPct.value ?? 0) || (b.rssMb.value ?? 0) - (a.rssMb.value ?? 0))[0];
  const hint =
    top && top.cpuPct.value !== null ? ` · 主因 ${top.name} (${top.cpuPct.value}% CPU, ${top.rssMb.value ?? '—'} MB)` : '';

  const laggingReasons: string[] = [];
  if ((gwP95.value ?? -1) >= 100 || (gwMax.value ?? -1) >= 500) {
    laggingReasons.push(`Gateway 主线程阻塞 (p95 ${gwP95.value ?? '—'}ms / max ${gwMax.value ?? '—'}ms)`);
  }
  if ((kP95.value ?? -1) >= 100 || (kMax.value ?? -1) >= 500) {
    laggingReasons.push(`Kernel 主线程阻塞 (p95 ${kP95.value ?? '—'}ms / max ${kMax.value ?? '—'}ms)`);
  }
  if ((ramPct.value ?? -1) >= 90) {
    laggingReasons.push(`内存紧张 (${ramPct.value}%)`);
  }
  if (loadRatio !== null && loadRatio >= 1.5) {
    laggingReasons.push(`CPU 过载 (load ${cpuLoad1m.value}/${cpuCores}c)`);
  }
  if ((diskPct.value ?? -1) >= 90) {
    laggingReasons.push(`磁盘空间紧张 (${diskPct.value}%)`);
  }
  if (laggingReasons.length > 0) {
    const needsHint = (ramPct.value ?? -1) >= 90 || (loadRatio !== null && loadRatio >= 1.5);
    return { level: 'lagging', label: '卡顿', culprit: `${laggingReasons.join('；')}${needsHint ? hint : ''}` };
  }

  const busyReasons: string[] = [];
  if ((gwP95.value ?? -1) >= 40 || (kP95.value ?? -1) >= 40) {
    busyReasons.push(`事件循环延迟偏高 (gw ${gwP95.value ?? '—'}ms / kernel ${kP95.value ?? '—'}ms)`);
  }
  if ((ramPct.value ?? -1) >= 75) {
    busyReasons.push(`内存占用较高 (${ramPct.value}%)`);
  }
  if (loadRatio !== null && loadRatio >= 0.85) {
    busyReasons.push(`主机负载偏高 (load ${cpuLoad1m.value}/${cpuCores}c)`);
  }
  if ((diskPct.value ?? -1) >= 80) {
    busyReasons.push(`磁盘占用较高 (${diskPct.value}%)`);
  }
  if ((blocks.ci.queueDepth.value ?? -1) >= 20) {
    busyReasons.push(`待处理队列积压 (${blocks.ci.queueDepth.value} 项)`);
  }
  if (busyReasons.length > 0) {
    const needsHint = (ramPct.value ?? -1) >= 75 || (loadRatio !== null && loadRatio >= 0.85);
    return { level: 'busy', label: '偏忙', culprit: `${busyReasons.join('；')}${needsHint ? hint : ''}` };
  }
  return { level: 'ok', label: '正常', culprit: null };
}
