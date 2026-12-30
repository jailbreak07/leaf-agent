import os from 'node:os';
import path from 'node:path';
import { queryActionableQueueDepth } from '../../../../store/src/index.ts';
import { MANAGED_RUNTIME_HOST_LABEL, isManagedRuntimeMode } from '../../managed-runtime.ts';
import type { GatewayRoStore } from '../../ro-store.ts';
import { getTurnControl, type RouteContext } from '../context.ts';
import {
  defaultProbeKernelEventLoop,
  defaultReadDarwinAvailableMem,
  defaultReadMemInfo,
  defaultReadProcStatCpu,
  defaultSampleGit,
  defaultSampleProcesses,
  defaultStatFileSize,
  defaultStatfs,
  resolveStateDbFilePath,
} from './probes.ts';
import {
  aggregateServiceSlices,
  computeVerdict,
  instanceProcesses,
  queryActiveWorkers,
} from './processes-and-workers.ts';
import {
  DISK_GROWTH_MIN_SPAN_MS,
  DISK_RING_MAX,
  GB,
  MB,
  RESOURCES_CACHE_TTL_MS,
  metric,
  round1,
  round2,
  type ResourcesTelemetryProbes,
  type ResourcesTelemetrySnapshot,
} from './types.ts';

interface ResourcesCacheState {
  sampledAt: number;
  snapshot: ResourcesTelemetrySnapshot | null;
  inflight: Promise<ResourcesTelemetrySnapshot> | null;
  diskRing: Array<{ ts: number; usedBytes: number }>;
  prevCpu: { total: number; idle: number } | null;
}

const cacheByStore = new WeakMap<GatewayRoStore, ResourcesCacheState>();

function getCacheState(store: GatewayRoStore): ResourcesCacheState {
  let state = cacheByStore.get(store);
  if (!state) {
    state = { sampledAt: 0, snapshot: null, inflight: null, diskRing: [], prevCpu: null };
    cacheByStore.set(store, state);
  }
  return state;
}

export function clearResourcesCache(store: GatewayRoStore): void {
  cacheByStore.delete(store);
}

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

export async function collectResourcesTelemetry(
  ctx: RouteContext,
  opts: { probes?: ResourcesTelemetryProbes; ttlMs?: number; bypassCache?: boolean } = {},
): Promise<{ snapshot: ResourcesTelemetrySnapshot; cached: boolean }> {
  const probes = opts.probes ?? {};
  const nowFn = probes.now ?? Date.now;
  const ttlMs = Math.min(5_000, Math.max(0, opts.ttlMs ?? RESOURCES_CACHE_TTL_MS));
  const state = getCacheState(ctx.store);
  if (!opts.bypassCache && state.snapshot && ttlMs > 0 && nowFn() - state.sampledAt < ttlMs) {
    return { snapshot: state.snapshot, cached: true };
  }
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
    const [memInfo, darwinAvailMem, cpuSample, fsStats, processTable, gitInfo, kernelEl, dbSz, walSz, shmSz, credRes] =
      await Promise.all([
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

    let diskUsedGb: number | null = null;
    let diskTotalGb: number | null = null;
    let diskPct: number | null = null;
    let diskGrowthVal: number | null = null;
    let diskGrowthWin = 'insufficient';
    let diskDaysRemaining: number | null = null;
    if (
      fsStats &&
      Number.isFinite(fsStats.totalBytes) &&
      Number.isFinite(fsStats.availableBytes) &&
      fsStats.totalBytes > 0 &&
      fsStats.availableBytes >= 0
    ) {
      const usedBytes = Math.max(0, fsStats.totalBytes - fsStats.availableBytes);
      if (Number.isFinite(usedBytes) && usedBytes >= 0) {
        diskTotalGb = round2(fsStats.totalBytes / GB);
        diskUsedGb = round2(usedBytes / GB);
        diskPct = round1((usedBytes / fsStats.totalBytes) * 100);
        state.diskRing.push({ ts: sampleTs, usedBytes });
        if (state.diskRing.length > DISK_RING_MAX) state.diskRing.shift();
        const spanMs = sampleTs - state.diskRing[0]!.ts;
        if (state.diskRing.length >= 2 && spanMs >= DISK_GROWTH_MIN_SPAN_MS) {
          const perDayGb = ((usedBytes - state.diskRing[0]!.usedBytes) / GB) * (86_400_000 / spanMs);
          if (Number.isFinite(perDayGb)) {
            const thresholded = Math.abs(perDayGb) < 0.01 ? 0 : round2(perDayGb);
            diskGrowthVal = Object.is(thresholded, -0) ? 0 : thresholded;
            diskGrowthWin = `${Math.round(spanMs / 60_000)}m`;
            diskDaysRemaining = diskGrowthVal >= 0.01 ? round1(fsStats.availableBytes / GB / diskGrowthVal) : null;
          }
        }
      }
    }

    const procs = instanceProcesses(processTable);
    const inline = ctx.env?.LEAF_PROCESS_MODEL === 'inline';
    const selfName = inline ? 'leaf-inline' : 'leaf-gateway';
    const services = aggregateServiceSlices(procs, { inline, selfName, platform, ramTotalMb, cpuCores });

    const gwEl = ctx.eventLoopDelay?.snapshot();
    const gwRecent = gwEl?.enabled ? gwEl.recent : null;
    const kernelRecent = kernelEl?.enabled ? kernelEl.recent : null;
    const dbBytes = dbSz !== null ? dbSz + (walSz ?? 0) + (shmSz ?? 0) : null;
    const commitAgeMin = gitInfo?.mainCommitEpochSec
      ? round1(Math.max(0, (sampleTs / 1000 - gitInfo.mainCommitEpochSec) / 60))
      : null;

    const managed = isManagedRuntimeMode(ctx.env ?? process.env);
    const blocks: ResourcesTelemetrySnapshot['blocks'] = {
      host: {
        hostname: managed ? MANAGED_RUNTIME_HOST_LABEL : os.hostname(),
        platform,
        arch: process.arch,
        cpuCores,
        ramAvailableBytes,
        ramUsedBytes,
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
      services,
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

  const promise = compute().finally(() => {
    if (state.inflight === promise) state.inflight = null;
  });
  state.inflight = promise;
  return { snapshot: await promise, cached: false };
}
