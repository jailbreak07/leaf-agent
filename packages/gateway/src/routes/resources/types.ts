import type { EventLoopDelaySnapshot } from '../../../../platform/src/index.ts';

export const RESOURCES_CACHE_TTL_MS = 4_000;
export const PROBE_TIMEOUT_MS = 1_500;
export const KERNEL_PROBE_TIMEOUT_MS = 400;
export const DISK_RING_MAX = 64;
export const DISK_GROWTH_MIN_SPAN_MS = 60_000;
export const WORKER_TOKEN_WINDOW_MS = 15 * 60_000;
export const GB = 1024 * 1024 * 1024;
export const MB = 1024 * 1024;

export interface ResourceMetric<T = number> {
  value: T | null;
  unit: string;
  source: string;
  window: string;
  limit: number | null;
  status: 'ok' | 'unavailable';
}

export interface ProcessSample {
  pid: number;
  ppid: number;
  cpuPct: number;
  rssKb: number;
  args: string;
  unit?: string;
  selfOnly?: boolean;
}

export interface ServiceSliceRow {
  name: string;
  rssMb: ResourceMetric;
  cpuPct: ResourceMetric;
  pidCount: ResourceMetric;
}

export interface ProjectWorkerRow {
  id: string;
  name: string;
  kind: string;
  projectId: string | null;
  status: string;
  runningDurationSec: ResourceMetric;
  tokensPerMin: ResourceMetric;
  rssMb: ResourceMetric;
  cpuPct: ResourceMetric;
  nodeId?: string;
  deviceLabel?: string | null;
}

export type ExecProbeFn = (
  cmd: string,
  args: readonly string[],
  opts: { timeout?: number; maxBuffer?: number; cwd?: string; env?: NodeJS.ProcessEnv; windowsHide?: boolean },
) => Promise<{ stdout: string; stderr?: string }>;

export interface ResourcesTelemetryProbes {
  now?: () => number;
  platform?: NodeJS.Platform;
  loadavg?: () => number[];
  cpuCount?: () => number;
  totalmem?: () => number;
  freemem?: () => number;
  readMemInfo?: () => Promise<{ totalBytes: number; availableBytes: number } | null>;
  readDarwinAvailableMem?: () => Promise<number | null>;
  readProcStatCpu?: () => Promise<{ total: number; idle: number } | null>;
  statfs?: (dir: string) => Promise<{ totalBytes: number; availableBytes: number } | null>;
  statFileSize?: (filePath: string) => Promise<number | null>;
  sampleProcesses?: () => Promise<ProcessSample[] | null>;
  sampleGit?: (cwd: string) => Promise<{
    mainSha: string | null;
    mainCommitEpochSec: number | null;
    mainRefSource: string;
    openWorktrees: number | null;
    mergesPerHour: number | null;
  } | null>;
  probeKernelEventLoop?: (socketPath: string) => Promise<Pick<EventLoopDelaySnapshot, 'enabled' | 'recent' | 'exceeds'> | null>;
}

export interface ResourcesTelemetrySnapshot {
  sampledAt: number;
  ttlMs: number;
  verdict: { level: 'ok' | 'busy' | 'lagging'; label: '正常' | '偏忙' | '卡顿'; culprit: string | null };
  blocks: {
    host: {
      hostname: string;
      platform: string;
      arch: string;
      cpuCores: number;
      ramAvailableBytes: number | null;
      ramUsedBytes: number | null;
      cpuLoad1m: ResourceMetric;
      cpuPct: ResourceMetric;
      ramUsedGb: ResourceMetric;
      ramPct: ResourceMetric;
      diskUsedGb: ResourceMetric;
      diskPct: ResourceMetric;
      diskDailyNetGrowthGb: ResourceMetric;
      diskEstDaysRemaining: ResourceMetric;
      stateDbMb: ResourceMetric;
    };
    services: {
      available: boolean;
      totalRssMb: ResourceMetric;
      totalCpuPct: ResourceMetric;
      totalPids: ResourceMetric;
      items: ServiceSliceRow[];
    };
    ci: {
      mainSha: ResourceMetric<string>;
      mainCommitAgeMin: ResourceMetric;
      openWorktrees: ResourceMetric;
      mergesPerHour: ResourceMetric;
      queueDepth: ResourceMetric;
    };
    eventLoop: {
      gatewayP95Ms: ResourceMetric;
      gatewayMaxMs: ResourceMetric;
      gatewayStallCount: ResourceMetric;
      kernelP95Ms: ResourceMetric;
      kernelMaxMs: ResourceMetric;
      kernelStallCount: ResourceMetric;
    };
    projects: { activeWorkers: ResourceMetric; runningWorkers: ResourceMetric; items: ProjectWorkerRow[] };
  };
}

export const round1 = (n: number) => Math.round(n * 10) / 10;
export const round2 = (n: number) => Math.round(n * 100) / 100;

export function metric<T extends number | string>(
  value: T | null | undefined,
  unit: string,
  source: string,
  window: string,
  limit: number | null = null,
): ResourceMetric<T> {
  if (value === null || value === undefined || (typeof value === 'number' && !Number.isFinite(value))) {
    return { value: null, unit, source, window, limit, status: 'unavailable' };
  }
  return { value, unit, source, window, limit, status: 'ok' };
}
