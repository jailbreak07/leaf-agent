import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  buildHardenedGitPrefixArgs,
  buildSafeGitEnv,
  collectNeutralizedGitDriverArgs,
  queryKernelDiagnostics,
  resolveTrustedGitBinary,
  type EventLoopDelaySnapshot,
} from '../../../platform/src/index.ts';
import {
  buildGatewayResourcesPayload,
  normalizeResourcesRange,
  queryActionableQueueDepth,
  queryActiveResourceWorkers,
} from '../../../store/src/index.ts';
import { sendJson } from '../auth.ts';
import type { GatewayRoStore } from '../ro-store.ts';
import { checkAuth, getTurnControl, parseOptionalInt, type RouteContext, type RouteRequest } from './context.ts';
import { buildMonitorSpendAsync, DEFAULT_SPEND_WINDOW, SPEND_WINDOWS } from './monitor-spend.ts';
import { MANAGED_RUNTIME_HOST_LABEL, isManagedRuntimeMode } from '../managed-runtime.ts';

const execFileAsync = promisify(execFile);
export const RESOURCES_CACHE_TTL_MS = 4_000;
const PROBE_TIMEOUT_MS = 1_500;
const KERNEL_PROBE_TIMEOUT_MS = 400;
const DISK_RING_MAX = 64;
const DISK_GROWTH_MIN_SPAN_MS = 60_000;
const WORKER_TOKEN_WINDOW_MS = 15 * 60_000;
const GB = 1024 * 1024 * 1024;
const MB = 1024 * 1024;

export interface ResourceMetric<T = number> {
  value: T | null; unit: string; source: string; window: string; limit: number | null; status: 'ok' | 'unavailable';
}
export interface ProcessSample {
  pid: number; ppid: number; cpuPct: number; rssKb: number; args: string;
  unit?: string; selfOnly?: boolean;
}
export interface ServiceSliceRow {
  name: string; rssMb: ResourceMetric; cpuPct: ResourceMetric; pidCount: ResourceMetric;
}
export interface ProjectWorkerRow {
  id: string; name: string; kind: string; projectId: string | null; status: string;
  runningDurationSec: ResourceMetric; tokensPerMin: ResourceMetric; rssMb: ResourceMetric; cpuPct: ResourceMetric;
  nodeId?: string;
  deviceLabel?: string | null;
}
export type ExecProbeFn = (
  cmd: string,
  args: readonly string[],
  opts: { timeout?: number; maxBuffer?: number; cwd?: string; env?: NodeJS.ProcessEnv; windowsHide?: boolean },
) => Promise<{ stdout: string; stderr?: string }>;

const defaultExecProbe: ExecProbeFn = (cmd, args, opts) =>
  execFileAsync(cmd, [...args], { ...opts, windowsHide: true });

export interface ResourcesTelemetryProbes {
  now?: () => number; platform?: NodeJS.Platform; loadavg?: () => number[]; cpuCount?: () => number;
  totalmem?: () => number; freemem?: () => number;
  readMemInfo?: () => Promise<{ totalBytes: number; availableBytes: number } | null>;
  readDarwinAvailableMem?: () => Promise<number | null>;
  readProcStatCpu?: () => Promise<{ total: number; idle: number } | null>;
  statfs?: (dir: string) => Promise<{ totalBytes: number; availableBytes: number } | null>;
  statFileSize?: (filePath: string) => Promise<number | null>;
  sampleProcesses?: () => Promise<ProcessSample[] | null>;
  sampleGit?: (cwd: string) => Promise<{
    mainSha: string | null; mainCommitEpochSec: number | null; mainRefSource: string;
    openWorktrees: number | null; mergesPerHour: number | null;
  } | null>;
  probeKernelEventLoop?: (socketPath: string) => Promise<Pick<EventLoopDelaySnapshot, 'enabled' | 'recent' | 'exceeds'> | null>;
}
export interface ResourcesTelemetrySnapshot {
  sampledAt: number; ttlMs: number;
  verdict: { level: 'ok' | 'busy' | 'lagging'; label: '正常' | '偏忙' | '卡顿'; culprit: string | null };
  blocks: {
    host: {
      hostname: string; platform: string; arch: string; cpuCores: number;
      ramAvailableBytes: number | null; ramUsedBytes: number | null;
      cpuLoad1m: ResourceMetric; cpuPct: ResourceMetric; ramUsedGb: ResourceMetric; ramPct: ResourceMetric;
      diskUsedGb: ResourceMetric; diskPct: ResourceMetric; diskDailyNetGrowthGb: ResourceMetric;
      diskEstDaysRemaining: ResourceMetric; stateDbMb: ResourceMetric;
    };
    services: {
      available: boolean; totalRssMb: ResourceMetric; totalCpuPct: ResourceMetric; totalPids: ResourceMetric; items: ServiceSliceRow[];
    };
    ci: {
      mainSha: ResourceMetric<string>; mainCommitAgeMin: ResourceMetric; openWorktrees: ResourceMetric;
      mergesPerHour: ResourceMetric; queueDepth: ResourceMetric;
    };
    eventLoop: {
      gatewayP95Ms: ResourceMetric; gatewayMaxMs: ResourceMetric; gatewayStallCount: ResourceMetric;
      kernelP95Ms: ResourceMetric; kernelMaxMs: ResourceMetric; kernelStallCount: ResourceMetric;
    };
    projects: { activeWorkers: ResourceMetric; runningWorkers: ResourceMetric; items: ProjectWorkerRow[] };
  };
}

interface ResourcesCacheState {
  sampledAt: number; snapshot: ResourcesTelemetrySnapshot | null; inflight: Promise<ResourcesTelemetrySnapshot> | null;
  diskRing: Array<{ ts: number; usedBytes: number }>; prevCpu: { total: number; idle: number } | null;
}

const cacheByStore = new WeakMap<GatewayRoStore, ResourcesCacheState>();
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

function instanceProcesses(rows: ProcessSample[] | null): ProcessSample[] | null {
  const self = rows?.find((p) => p.pid === process.pid);
  if (!self || !rows) return null;
  const instance = self.args.match(/(?:^|\s)(--leaf-instance=\S+)/)?.[1];
  const children = new Map<number, ProcessSample[]>();
  const owned = new Set([self.pid]);
  for (const p of rows) {
    // The CLI supervisor tags its children. System services have separate
    // parents, so accept their units only from the matching system gateway.
    if ((instance && p.ppid === self.ppid && p.args.split(/\s+/).includes(instance)) ||
        (self.unit === 'leaf-gateway.service' && /^leaf-(?:kernel|runner@\d+|execd)\.service$/.test(p.unit ?? ''))) {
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
  const entry = /^\S+\s+(?:\S*\/)?packages\/(kernel|gateway|runner|execd|cli)\/(?:src|dist)\/(index|daemon|runner-daemon)\.(?:ts|js)(?:\s|$)/.exec(p.args);
  if (!entry) return;
  if (entry[1] === 'cli') return entry[2] === 'runner-daemon' ? 'leaf-runner' : undefined;
  return 'leaf-' + entry[1];
}

const round1 = (n: number) => Math.round(n * 10) / 10;
const round2 = (n: number) => Math.round(n * 100) / 100;

function metric<T extends number | string>(
  value: T | null | undefined, unit: string, source: string, window: string, limit: number | null = null,
): ResourceMetric<T> {
  if (value === null || value === undefined || (typeof value === 'number' && !Number.isFinite(value))) {
    return { value: null, unit, source, window, limit, status: 'unavailable' };
  }
  return { value, unit, source, window, limit, status: 'ok' };
}

function getCacheState(store: GatewayRoStore): ResourcesCacheState {
  let state = cacheByStore.get(store);
  if (!state) {
    state = { sampledAt: 0, snapshot: null, inflight: null, diskRing: [], prevCpu: null };
    cacheByStore.set(store, state);
  }
  return state;
}

export function clearResourcesCache(store: GatewayRoStore): void { cacheByStore.delete(store); }

export function invalidateResourcesSnapshotCache(store: GatewayRoStore): void {
  const state = cacheByStore.get(store);
  if (!state) return;
  state.snapshot = null;
  state.sampledAt = 0;
}

export async function prewarmResourcesCpuSnapshot(
  store: GatewayRoStore,
  platform: NodeJS.Platform = process.platform,
): Promise<void> {
  const state = getCacheState(store);
  if (state.prevCpu) return;
  const sample = await defaultReadProcStatCpu(platform);
  if (sample && !state.prevCpu) state.prevCpu = sample;
}

async function defaultReadMemInfo(platform: NodeJS.Platform) {
  if (platform !== 'linux') return null;
  try {
    const text = await fs.promises.readFile('/proc/meminfo', 'utf8');
    const totalKb = /^MemTotal:\s+(\d+)\s+kB$/m.exec(text)?.[1];
    const availKb = /^MemAvailable:\s+(\d+)\s+kB$/m.exec(text)?.[1];
    return totalKb && availKb ? { totalBytes: Number(totalKb) * 1024, availableBytes: Number(availKb) * 1024 } : null;
  } catch { return null; }
}

async function defaultReadProcStatCpu(platform: NodeJS.Platform) {
  if (platform !== 'linux') return null;
  try {
    const first = /^cpu\s+(.+)$/m.exec(await fs.promises.readFile('/proc/stat', 'utf8'))?.[1];
    const parts = first ? first.trim().split(/\s+/).map(Number) : [];
    if (parts.length < 4 || parts.some((n) => !Number.isFinite(n))) return null;
    return { total: parts.reduce((a, b) => a + b, 0), idle: (parts[3] ?? 0) + (parts[4] ?? 0) };
  } catch { return null; }
}

export function parseDarwinVmStatAvailableBytes(stdout: string): number | null {
  const pageMatch = /page size of\s+(\d+)\s+bytes/i.exec(stdout);
  const pageSize = pageMatch ? Number(pageMatch[1]) : Number.NaN;
  if (!Number.isFinite(pageSize) || pageSize <= 0) return null;
  const readPages = (label: string): number | null => {
    const m = new RegExp(`^\\s*Pages\\s+${label}:\\s*(\\d+)\\.?\\s*$`, 'im').exec(stdout);
    if (!m) return null;
    const n = Number(m[1]);
    return Number.isFinite(n) && n >= 0 ? n : null;
  };
  const free = readPages('free');
  const inactive = readPages('inactive');
  if (free === null || inactive === null) return null;
  const purgeable = readPages('purgeable') ?? 0;
  const speculative = readPages('speculative') ?? 0;
  const bytes = (free + inactive + purgeable + speculative) * pageSize;
  return Number.isFinite(bytes) && bytes >= 0 ? bytes : null;
}

export async function defaultReadDarwinAvailableMem(execFn: ExecProbeFn = defaultExecProbe): Promise<number | null> {
  try {
    const { stdout } = await execFn('vm_stat', [], {
      timeout: PROBE_TIMEOUT_MS,
      maxBuffer: 256 * 1024,
      env: { ...process.env, LC_ALL: 'C' },
    });
    return parseDarwinVmStatAvailableBytes(stdout);
  } catch { return null; }
}

export async function defaultStatfs(
  dir: string,
  statfsFn: (target: string) => Promise<{ bsize: unknown; blocks: unknown; bavail: unknown }> = (target) => fs.promises.statfs(target),
) {
  try {
    const st = await statfsFn(dir);
    const bsize = Number(st.bsize); const blocks = Number(st.blocks); const bavail = Number(st.bavail);
    if (!Number.isFinite(bsize) || !Number.isFinite(blocks) || !Number.isFinite(bavail) || bsize <= 0 || blocks <= 0 || bavail < 0) return null;
    const totalBytes = bsize * blocks;
    const availableBytes = bsize * bavail;
    if (!Number.isFinite(totalBytes) || !Number.isFinite(availableBytes) || totalBytes <= 0 || availableBytes < 0) return null;
    return { totalBytes, availableBytes };
  } catch { return null; }
}

async function defaultStatFileSize(filePath: string): Promise<number | null> {
  try { const st = await fs.promises.stat(filePath); return Number.isFinite(st.size) ? st.size : null; } catch { return null; }
}

function sampleSelf(): ProcessSample[] {
  const cpu = process.cpuUsage();
  return [{
    pid: process.pid, ppid: process.ppid, args: '', selfOnly: true,
    cpuPct: 100 * (cpu.user + cpu.system) / (process.uptime() * 1_000_000),
    rssKb: process.memoryUsage.rss() / 1024,
  }];
}

export async function defaultSampleProcesses(
  platform: NodeJS.Platform,
  execFn: ExecProbeFn = defaultExecProbe,
): Promise<ProcessSample[] | null> {
  if (platform === 'win32') return sampleSelf();
  if (platform !== 'linux' && platform !== 'darwin') return null;
  try {
    const withUnit = platform === 'linux' && !!process.env.INVOCATION_ID;
    const fields = withUnit ? 'pid=,ppid=,pcpu=,rss=,unit=,args=' : 'pid=,ppid=,pcpu=,rss=,args=';
    const { stdout } = await execFn('ps', ['-ww', '-eo', fields], {
      timeout: PROBE_TIMEOUT_MS,
      maxBuffer: 2 * MB,
      env: { ...process.env, LC_ALL: 'C' },
    });
    const out: ProcessSample[] = [];
    for (const line of stdout.split('\n')) {
      const m = /^\s*(\d+)\s+(\d+)\s+([\d.]+)\s+(\d+)\s+(.+)$/.exec(line);
      if (!m) continue;
      const pid = Number(m[1]); const ppid = Number(m[2]); const cpuPct = Number(m[3]); const rssKb = Number(m[4]);
      const rest = m[5]!.trim();
      const unit = withUnit ? rest.split(/\s+/, 1)[0] : undefined;
      if (![pid, ppid, cpuPct, rssKb].every(Number.isFinite)) continue;
      out.push({ pid, ppid, cpuPct, rssKb, ...(unit && { unit }), args: unit ? rest.slice(unit.length).trim() : rest });
    }
    return out;
  } catch { return sampleSelf(); }
}

export async function runGit(
  cwd: string,
  args: string[],
  execFn: ExecProbeFn = defaultExecProbe,
): Promise<string | null> {
  try {
    let extraConfigArgs: readonly string[] = [];
    if (args[0] === 'status' && execFn === defaultExecProbe) {
      const neutralized = await collectNeutralizedGitDriverArgs(cwd, { timeoutMs: PROBE_TIMEOUT_MS });
      if (!neutralized.safeToRun) return null;
      extraConfigArgs = neutralized.configArgs;
    }
    const hardenedArgs = [...buildHardenedGitPrefixArgs(), ...extraConfigArgs, '-C', cwd, ...args];
    return (
      await execFn(resolveTrustedGitBinary(), hardenedArgs, {
        cwd,
        env: buildSafeGitEnv(),
        timeout: PROBE_TIMEOUT_MS,
        maxBuffer: 512 * 1024,
        windowsHide: true,
      })
    ).stdout.trim();
  } catch {
    return null;
  }
}

async function defaultSampleGit(cwd: string) {
  let ref = 'main';
  let logLine = await runGit(cwd, ['log', '-1', '--no-show-signature', '--format=%h\t%ct', 'main']);
  if (!logLine) { ref = 'HEAD'; logLine = await runGit(cwd, ['log', '-1', '--no-show-signature', '--format=%h\t%ct', 'HEAD']); }
  if (!logLine) return null;
  const [sha, epochStr] = logLine.split('\t');
  const epoch = Number(epochStr);
  const [wtOut, mergeOut] = await Promise.all([
    runGit(cwd, ['worktree', 'list', '--porcelain']),
    runGit(cwd, ['rev-list', '--merges', '--count', '--since=1.hour.ago', ref]),
  ]);
  return {
    mainSha: sha?.trim() || null,
    mainCommitEpochSec: Number.isFinite(epoch) && epoch > 0 ? epoch : null,
    mainRefSource: `git log ${ref}`,
    openWorktrees: wtOut !== null ? wtOut.split('\n').filter((l) => l.startsWith('worktree ')).length : null,
    mergesPerHour: mergeOut !== null && /^\d+$/.test(mergeOut) ? Number(mergeOut) : null,
  };
}

async function defaultProbeKernelEventLoop(socketPath: string, env?: NodeJS.ProcessEnv) {
  try {
    const diag = await queryKernelDiagnostics(socketPath, KERNEL_PROBE_TIMEOUT_MS, { env });
    const el = diag.available && diag.metrics ? (diag.metrics.eventLoopDelay as Record<string, unknown> | undefined) : undefined;
    if (!el || el.enabled !== true || typeof el.exceeds !== 'number') return null;
    // Older kernels expose only cumulative values, which cannot establish current lag.
    const recent = el.recent as Record<string, unknown> | null;
    return {
      enabled: true, exceeds: el.exceeds,
      recent: recent && typeof recent.p95Ms === 'number' && typeof recent.maxMs === 'number'
        ? { p95Ms: recent.p95Ms, maxMs: recent.maxMs } : null,
    };
  } catch { return null; }
}

const WINDOWS_FILE_URL_PATH_RE = /^\/[A-Za-z]:(?:\/|$)/;

export function resolveStateDbFilePath(
  stateDbPath: string,
  platform: NodeJS.Platform = process.platform,
): string | null {
  if (!stateDbPath || stateDbPath === ':memory:') return null;
  if (!stateDbPath.startsWith('file:')) return stateDbPath;
  const [withoutQuery, query = ''] = stateDbPath.split('?');
  if (!withoutQuery?.startsWith('file:/') || /(?:^|&)mode=memory(?:&|$)/i.test(query)) {
    return null;
  }
  try {
    const parsed = new URL(withoutQuery);
    if (parsed.protocol !== 'file:') return null;
    const hasRemoteHost = Boolean(parsed.hostname && parsed.hostname !== 'localhost');
    if (hasRemoteHost && platform !== 'win32') {
      return null;
    }
    const useWindows =
      platform === 'win32' || (!hasRemoteHost && WINDOWS_FILE_URL_PATH_RE.test(parsed.pathname));
    return fileURLToPath(parsed, { windows: useWindows }) || null;
  } catch {
    return null;
  }
}

const SHARED_INFRA_SLICES = new Set(['leaf-gateway', 'leaf-kernel', 'leaf-execd', 'leaf-inline']);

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

function queryActiveWorkers(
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
    typeof ctx.nodeBridge?.listActiveTurnLeases === 'function'
      ? ctx.nodeBridge.listActiveTurnLeases()
      : [];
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
      id: a.id, name: a.name || a.id, kind: a.kind, projectId: a.project_id ?? null, status: a.status,
      runningDurationSec: metric(durSec, 's', activeTurnStartedAt !== null ? 'sqlite:turn_attempts.started_at' : 'sqlite:actors.updated_at', 'current-state'),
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
  items.sort((a, b) => ((a.status === 'running' ? 0 : 1) - (b.status === 'running' ? 0 : 1)) || ((b.tokensPerMin.value ?? -1) - (a.tokensPerMin.value ?? -1)));
  return {
    activeWorkers: metric(activeRows.length, 'workers', 'sqlite:actors', 'instant'),
    runningWorkers: metric(runningCount, 'workers', 'sqlite:actors', 'instant'),
    items: items.slice(0, 15),
  };
}

function computeVerdict(blocks: ResourcesTelemetrySnapshot['blocks']): ResourcesTelemetrySnapshot['verdict'] {
  const { gatewayP95Ms: gwP95, gatewayMaxMs: gwMax, kernelP95Ms: kP95, kernelMaxMs: kMax } = blocks.eventLoop;
  const { ramPct, diskPct, cpuLoad1m, cpuCores } = blocks.host;
  const loadRatio = cpuLoad1m.value !== null && cpuCores > 0 ? cpuLoad1m.value / cpuCores : null;
  const top = [...blocks.services.items]
    .filter((s) => (s.cpuPct.value ?? 0) > 0 || (s.rssMb.value ?? 0) > 0)
    .sort((a, b) => (b.cpuPct.value ?? 0) - (a.cpuPct.value ?? 0) || (b.rssMb.value ?? 0) - (a.rssMb.value ?? 0))[0];
  const hint = top && top.cpuPct.value !== null ? ` · 主因 ${top.name} (${top.cpuPct.value}% CPU, ${top.rssMb.value ?? '—'} MB)` : '';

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

export async function collectResourcesTelemetry(
  ctx: RouteContext,
  opts: { probes?: ResourcesTelemetryProbes; ttlMs?: number; bypassCache?: boolean } = {},
): Promise<{ snapshot: ResourcesTelemetrySnapshot; cached: boolean }> {
  const probes = opts.probes ?? {};
  const nowFn = probes.now ?? Date.now;
  const ttlMs = Math.min(5_000, Math.max(0, opts.ttlMs ?? RESOURCES_CACHE_TTL_MS));
  const state = getCacheState(ctx.store);
  if (!opts.bypassCache && state.snapshot && ttlMs > 0 && nowFn() - state.sampledAt < ttlMs) return { snapshot: state.snapshot, cached: true };
  if (!opts.bypassCache && state.inflight) return { snapshot: await state.inflight, cached: true };

  const compute = async (): Promise<ResourcesTelemetrySnapshot> => {
    const sampleTs = nowFn();
    const platform = probes.platform ?? process.platform;
    const cpuCores = Math.max(1, (probes.cpuCount ?? (() => os.cpus().length))());
    const dbFile = resolveStateDbFilePath(ctx.config.stateDbPath);
    const dataDir = dbFile ? path.dirname(dbFile) : process.cwd();
    const repoCwd = ctx.config.workFileRoots?.[0] || process.cwd();
    const statSize = probes.statFileSize ?? defaultStatFileSize;

    const hasRemoteNodes = Boolean(ctx.nodeBridge || getTurnControl(ctx));
    const [memInfo, darwinAvailMem, cpuSample, fsStats, processTable, gitInfo, kernelEl, dbSz, walSz, shmSz, credRes] = await Promise.all([
      (probes.readMemInfo ?? (() => defaultReadMemInfo(platform)))(),
      platform === 'darwin' ? (probes.readDarwinAvailableMem ?? (() => defaultReadDarwinAvailableMem()))() : Promise.resolve(null),
      (probes.readProcStatCpu ?? (() => defaultReadProcStatCpu(platform)))(),
      (probes.statfs ?? ((dir: string) => defaultStatfs(dir)))(dataDir),
      (probes.sampleProcesses ?? (() => defaultSampleProcesses(platform)))(),
      (probes.sampleGit ?? defaultSampleGit)(repoCwd),
      (probes.probeKernelEventLoop ?? ((sock: string) => defaultProbeKernelEventLoop(sock, ctx.env)))(ctx.config.socketPath),
      dbFile ? statSize(dbFile) : Promise.resolve(null),
      dbFile ? statSize(`${dbFile}-wal`) : Promise.resolve(null),
      dbFile ? statSize(`${dbFile}-shm`) : Promise.resolve(null),
      hasRemoteNodes && ctx.bridge?.listNodeCredentials
        ? ctx.bridge.listNodeCredentials().catch(() => ({ ok: true as const, credentials: [] }))
        : Promise.resolve({ ok: true as const, credentials: [] }),
    ]);
    const deviceLabelByNodeId = new Map<string, string | null>();
    for (const c of credRes.credentials ?? []) {
      if (c?.nodeId) deviceLabelByNodeId.set(c.nodeId, c.deviceLabel ?? null);
    }

    const rawLoad = platform === 'win32' ? null : (probes.loadavg ?? os.loadavg)()[0] ?? null;
    let effectiveCpuSample = cpuSample;
    if (
      !probes.readProcStatCpu &&
      effectiveCpuSample &&
      (!state.prevCpu || effectiveCpuSample.total <= state.prevCpu.total)
    ) {
      if (!state.prevCpu) state.prevCpu = effectiveCpuSample;
      await new Promise((resolve) => setTimeout(resolve, 25));
      const followUp = await defaultReadProcStatCpu(platform);
      if (followUp) effectiveCpuSample = followUp;
    }
    let cpuPctVal: number | null = null;
    if (effectiveCpuSample && state.prevCpu && effectiveCpuSample.total > state.prevCpu.total) {
      const dTotal = effectiveCpuSample.total - state.prevCpu.total;
      cpuPctVal = round1(((dTotal - Math.max(0, effectiveCpuSample.idle - state.prevCpu.idle)) / dTotal) * 100);
    }
    if (effectiveCpuSample) state.prevCpu = effectiveCpuSample;

    const rawTotalMem = memInfo?.totalBytes ?? (probes.totalmem ?? os.totalmem)();
    const totalMem = Number.isFinite(rawTotalMem) && rawTotalMem > 0 ? rawTotalMem : null;
    let availMem: number | null;
    let memSrc = 'os.freemem';
    if (memInfo && Number.isFinite(memInfo.availableBytes) && memInfo.availableBytes >= 0) {
      availMem = memInfo.availableBytes;
      memSrc = '/proc/meminfo';
    } else if (platform === 'darwin') {
      availMem = darwinAvailMem !== null && Number.isFinite(darwinAvailMem) && darwinAvailMem >= 0 ? darwinAvailMem : null;
      memSrc = 'vm_stat';
    } else {
      const free = (probes.freemem ?? os.freemem)();
      availMem = Number.isFinite(free) && free >= 0 ? free : null;
    }
    const hasValidRam = totalMem !== null && availMem !== null && Number.isFinite(availMem) && availMem >= 0;
    const ramAvailableBytes = hasValidRam && availMem !== null ? Math.round(Math.min(totalMem, Math.max(0, availMem))) : null;
    const ramUsedBytes = hasValidRam && ramAvailableBytes !== null ? Math.max(0, Math.round(totalMem - ramAvailableBytes)) : null;
    const ramTotalGb = totalMem !== null ? round2(totalMem / GB) : null;
    const ramUsedGb = ramUsedBytes !== null ? round2(ramUsedBytes / GB) : null;
    const ramPct = hasValidRam && ramUsedBytes !== null ? round1((ramUsedBytes / totalMem) * 100) : null;
    const ramTotalMb = totalMem !== null ? Math.round(totalMem / MB) : null;

    let diskUsedGb: number | null = null; let diskTotalGb: number | null = null; let diskPct: number | null = null;
    let diskGrowthVal: number | null = null; let diskGrowthWin = 'insufficient'; let diskDaysRemaining: number | null = null;
    if (
      fsStats &&
      Number.isFinite(fsStats.totalBytes) &&
      Number.isFinite(fsStats.availableBytes) &&
      fsStats.totalBytes > 0 &&
      fsStats.availableBytes >= 0
    ) {
      const usedBytes = Math.max(0, fsStats.totalBytes - fsStats.availableBytes);
      if (Number.isFinite(usedBytes) && usedBytes >= 0) {
        diskTotalGb = round2(fsStats.totalBytes / GB); diskUsedGb = round2(usedBytes / GB); diskPct = round1((usedBytes / fsStats.totalBytes) * 100);
        state.diskRing.push({ ts: sampleTs, usedBytes });
        if (state.diskRing.length > DISK_RING_MAX) state.diskRing.shift();
        const spanMs = sampleTs - state.diskRing[0]!.ts;
        if (state.diskRing.length >= 2 && spanMs >= DISK_GROWTH_MIN_SPAN_MS) {
          const perDayGb = ((usedBytes - state.diskRing[0]!.usedBytes) / GB) * (86_400_000 / spanMs);
          if (Number.isFinite(perDayGb)) {
            const thresholded = Math.abs(perDayGb) < 0.01 ? 0 : round2(perDayGb);
            diskGrowthVal = Object.is(thresholded, -0) ? 0 : thresholded;
            diskGrowthWin = `${Math.round(spanMs / 60_000)}m`;
            diskDaysRemaining = diskGrowthVal >= 0.01 ? round1((fsStats.availableBytes / GB) / diskGrowthVal) : null;
          }
        }
      }
    }

    const procs = instanceProcesses(processTable);
    const inline = ctx.env?.LEAF_PROCESS_MODEL === 'inline';
    const selfName = inline ? 'leaf-inline' : 'leaf-gateway';
    const selfOnly = procs?.[0]?.selfOnly;
    const source = selfOnly ? 'process' : 'ps';
    const cpuWindow = selfOnly || platform === 'linux' ? 'since-start' : 'instant';
    const slices: readonly string[] = inline ? [selfName] : CORE_SERVICE_SLICES;
    const byService = new Map(slices.map((name) => [name, { rssKb: 0, cpu: 0, pids: 0 }]));
    let totalRssKb = 0; let totalCpu = 0; let totalPids = 0;
    for (const p of procs ?? []) {
      const name = serviceName(p, selfName);
      if (!name) continue;
      let group = byService.get(name);
      if (!group) {
        if (!OPTIONAL_RUNTIME_SLICES.has(name)) continue;
        group = { rssKb: 0, cpu: 0, pids: 0 };
        byService.set(name, group);
      }
      group.rssKb += p.rssKb; group.cpu += p.cpuPct; group.pids += 1;
      totalRssKb += p.rssKb; totalCpu += p.cpuPct; totalPids += 1;
    }
    const serviceItems: ServiceSliceRow[] = Array.from(byService, ([name, group]) => {
      const measured = procs && (!selfOnly || name === selfName);
      return {
        name, rssMb: metric(measured ? round1(group.rssKb / 1024) : null, 'MB', source, 'instant', ramTotalMb),
        cpuPct: metric(measured ? round1(group.cpu) : null, '%', source, cpuWindow, cpuCores * 100),
        pidCount: metric(measured ? group.pids : null, 'pids', source, 'instant'),
      };
    });

    const gwEl = ctx.eventLoopDelay?.snapshot();
    const gwRecent = gwEl?.enabled ? gwEl.recent : null;
    const kernelRecent = kernelEl?.enabled ? kernelEl.recent : null;
    const dbBytes = dbSz !== null ? dbSz + (walSz ?? 0) + (shmSz ?? 0) : null;
    const commitAgeMin = gitInfo?.mainCommitEpochSec ? round1(Math.max(0, (sampleTs / 1000 - gitInfo.mainCommitEpochSec) / 60)) : null;

    const managed = isManagedRuntimeMode(ctx.env ?? process.env);
    const blocks: ResourcesTelemetrySnapshot['blocks'] = {
      host: {
        hostname: managed ? MANAGED_RUNTIME_HOST_LABEL : os.hostname(), platform, arch: process.arch, cpuCores,
        ramAvailableBytes, ramUsedBytes,
        cpuLoad1m: metric(rawLoad !== null ? round2(rawLoad) : null, 'load', 'os.loadavg', '1m', cpuCores),
        cpuPct: metric(cpuPctVal, '%', '/proc/stat', 'delta', 100),
        ramUsedGb: metric(ramUsedGb, 'GB', memSrc, 'instant', ramTotalGb),
        ramPct: metric(ramPct, '%', memSrc, 'instant', 100),
        diskUsedGb: metric(diskUsedGb, 'GB', 'fs.statfs', 'instant', diskTotalGb),
        diskPct: metric(diskPct, '%', 'fs.statfs', 'instant', 100),
        diskDailyNetGrowthGb: metric(diskGrowthVal, 'GB/day', 'statfs+ring', diskGrowthWin),
        diskEstDaysRemaining: metric(diskDaysRemaining, 'days', 'statfs+ring', diskGrowthWin),
        stateDbMb: metric(dbBytes !== null ? round1(dbBytes / MB) : null, 'MB', 'fs.stat(state.db)', 'instant'),
      },
      services: {
        available: procs !== null,
        totalRssMb: metric(procs ? round1(totalRssKb / 1024) : null, 'MB', source, 'instant', ramTotalMb),
        totalCpuPct: metric(procs ? round1(totalCpu) : null, '%', source, cpuWindow, cpuCores * 100),
        totalPids: metric(procs ? totalPids : null, 'pids', source, 'instant'),
        items: serviceItems,
      },
      ci: {
        mainSha: metric(gitInfo?.mainSha ?? null, 'sha', gitInfo?.mainRefSource ?? 'git', 'head'),
        mainCommitAgeMin: metric(commitAgeMin, 'min', gitInfo?.mainRefSource ?? 'git', 'latest'),
        openWorktrees: metric(gitInfo?.openWorktrees ?? null, 'worktrees', 'git worktree list', 'instant'),
        mergesPerHour: metric(gitInfo?.mergesPerHour ?? null, 'merges/hr', 'git log --merges', '1h'),
        queueDepth: metric(queryActionableQueueDepth(ctx.store.db, sampleTs), 'items', 'sqlite:inbox', 'instant'),
      },
      eventLoop: {
        gatewayP95Ms: metric(gwRecent?.p95Ms, 'ms', 'gateway:monitorEventLoopDelay', '5-10s', 100),
        gatewayMaxMs: metric(gwRecent?.maxMs, 'ms', 'gateway:monitorEventLoopDelay', '5-10s', 500),
        gatewayStallCount: metric(gwEl?.enabled ? gwEl.exceeds : null, 'stalls', 'gateway:monitorEventLoopDelay', 'since-start'),
        kernelP95Ms: metric(kernelRecent?.p95Ms, 'ms', 'kernel:metrics.eventLoopDelay', '5-10s', 100),
        kernelMaxMs: metric(kernelRecent?.maxMs, 'ms', 'kernel:metrics.eventLoopDelay', '5-10s', 500),
        kernelStallCount: metric(kernelEl?.enabled ? kernelEl.exceeds : null, 'stalls', 'kernel:metrics.eventLoopDelay', 'since-start'),
      },
      projects: queryActiveWorkers(ctx, sampleTs, procs, deviceLabelByNodeId, selfName),
    };

    const snap: ResourcesTelemetrySnapshot = { sampledAt: sampleTs, ttlMs, verdict: computeVerdict(blocks), blocks };
    // Avoid caching a cold `cpuPct: null` baseline snapshot for 4s when `/proc/stat` is available.
    if (effectiveCpuSample === null || cpuPctVal !== null) {
      state.snapshot = snap;
      state.sampledAt = sampleTs;
    }
    return snap;
  };

  const promise = compute().finally(() => { if (state.inflight === promise) state.inflight = null; });
  state.inflight = promise;
  return { snapshot: await promise, cached: false };
}

export async function handleResources(r: RouteRequest): Promise<boolean> {
  const { ctx, req, res, method, url, pathname } = r;
  if (method !== 'GET' || pathname !== '/api/resources') return false;
  if (!checkAuth(ctx, req, res, 'read')) return true;

  const now = ctx.now?.() ?? Date.now();
  const range = normalizeResourcesRange(url.searchParams.get('range'));
  const winSpec = SPEND_WINDOWS.get(range) ?? DEFAULT_SPEND_WINDOW;
  const [spend, telemetry] = await Promise.all([
    buildMonitorSpendAsync(ctx.store, winSpec, now),
    collectResourcesTelemetry(ctx),
  ]);
  const health = ctx.store.getHealth();
  const basePayload = buildGatewayResourcesPayload(ctx.store.db, {
    now,
    range,
    canonicalDeliverableHost: ctx.config.canonicalDeliverableHost,
    availableModels: ctx.config.availableModels,
    defaultModel: ctx.config.defaultModel,
    openIssuesCount: health.openIssuesCount,
    cursor: url.searchParams.get('cursor'),
    limit: parseOptionalInt(url.searchParams.get('limit')),
    spend: {
      window: winSpec.id,
      billedCostCents: spend.billedCostCents,
      subscriptionEstimatedCents: spend.subscriptionEstimatedCents,
      estimatedEquivalentCents: spend.estimatedEquivalentCents,
      lifetimeSpentCents: spend.lifetimeSpentCents,
      byModel: spend.byModel,
      byActor: spend.byActor,
    },
  });

  const managed = isManagedRuntimeMode(ctx.env ?? process.env);
  const sanitizedPayload = (() => {
    if (!managed) return basePayload;
    const rawMachines = Array.isArray(basePayload.machines) ? basePayload.machines : [];
    const machines = rawMachines.map((m) =>
      m && typeof m === 'object'
        ? { ...(m as Record<string, unknown>), id: 'managed', host: MANAGED_RUNTIME_HOST_LABEL }
        : m,
    );
    const rawActors = basePayload.actors as { items?: unknown[] } | undefined;
    const actors =
      rawActors && typeof rawActors === 'object' && Array.isArray(rawActors.items)
        ? {
            ...rawActors,
            items: rawActors.items.map((item) =>
              item && typeof item === 'object' ? { ...(item as Record<string, unknown>), work_dir: null } : item,
            ),
          }
        : basePayload.actors;
    return {
      ...basePayload,
      managedRuntime: true,
      machines,
      actors,
    };
  })();

  const { snapshot, cached } = telemetry;
  const sanitizedBlocks = managed
    ? {
        ...snapshot.blocks,
        host: {
          ...snapshot.blocks.host,
          hostname: MANAGED_RUNTIME_HOST_LABEL,
        },
      }
    : snapshot.blocks;
  sendJson(res, 200, {
    ...sanitizedPayload,
    cached, ttlMs: snapshot.ttlMs, sampledAt: snapshot.sampledAt, verdict: snapshot.verdict, blocks: sanitizedBlocks,
  });
  return true;
}
