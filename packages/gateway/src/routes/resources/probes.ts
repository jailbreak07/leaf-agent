import { execFile } from 'node:child_process';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  buildHardenedGitPrefixArgs,
  buildSafeGitEnv,
  collectNeutralizedGitDriverArgs,
  queryKernelDiagnostics,
  resolveTrustedGitBinary,
} from '../../../../platform/src/index.ts';
import {
  KERNEL_PROBE_TIMEOUT_MS,
  MB,
  PROBE_TIMEOUT_MS,
  type ExecProbeFn,
  type ProcessSample,
} from './types.ts';

const execFileAsync = promisify(execFile);

const defaultExecProbe: ExecProbeFn = (cmd, args, opts) =>
  execFileAsync(cmd, [...args], { ...opts, windowsHide: true });

export async function defaultReadMemInfo(platform: NodeJS.Platform) {
  if (platform !== 'linux') return null;
  try {
    const text = await fs.promises.readFile('/proc/meminfo', 'utf8');
    const totalKb = /^MemTotal:\s+(\d+)\s+kB$/m.exec(text)?.[1];
    const availKb = /^MemAvailable:\s+(\d+)\s+kB$/m.exec(text)?.[1];
    return totalKb && availKb ? { totalBytes: Number(totalKb) * 1024, availableBytes: Number(availKb) * 1024 } : null;
  } catch {
    return null;
  }
}

export async function defaultReadProcStatCpu(platform: NodeJS.Platform) {
  if (platform !== 'linux') return null;
  try {
    const first = /^cpu\s+(.+)$/m.exec(await fs.promises.readFile('/proc/stat', 'utf8'))?.[1];
    const parts = first ? first.trim().split(/\s+/).map(Number) : [];
    if (parts.length < 4 || parts.some((n) => !Number.isFinite(n))) return null;
    return { total: parts.reduce((a, b) => a + b, 0), idle: (parts[3] ?? 0) + (parts[4] ?? 0) };
  } catch {
    return null;
  }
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
  } catch {
    return null;
  }
}

export async function defaultStatfs(
  dir: string,
  statfsFn: (target: string) => Promise<{ bsize: unknown; blocks: unknown; bavail: unknown }> = (target) =>
    fs.promises.statfs(target),
) {
  try {
    const st = await statfsFn(dir);
    const bsize = Number(st.bsize);
    const blocks = Number(st.blocks);
    const bavail = Number(st.bavail);
    if (!Number.isFinite(bsize) || !Number.isFinite(blocks) || !Number.isFinite(bavail) || bsize <= 0 || blocks <= 0 || bavail < 0) {
      return null;
    }
    const totalBytes = bsize * blocks;
    const availableBytes = bsize * bavail;
    if (!Number.isFinite(totalBytes) || !Number.isFinite(availableBytes) || totalBytes <= 0 || availableBytes < 0) {
      return null;
    }
    return { totalBytes, availableBytes };
  } catch {
    return null;
  }
}

export async function defaultStatFileSize(filePath: string): Promise<number | null> {
  try {
    const st = await fs.promises.stat(filePath);
    return Number.isFinite(st.size) ? st.size : null;
  } catch {
    return null;
  }
}

function sampleSelf(): ProcessSample[] {
  const cpu = process.cpuUsage();
  return [
    {
      pid: process.pid,
      ppid: process.ppid,
      args: '',
      selfOnly: true,
      cpuPct: (100 * (cpu.user + cpu.system)) / (process.uptime() * 1_000_000),
      rssKb: process.memoryUsage.rss() / 1024,
    },
  ];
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
      const pid = Number(m[1]);
      const ppid = Number(m[2]);
      const cpuPct = Number(m[3]);
      const rssKb = Number(m[4]);
      const rest = m[5]!.trim();
      const unit = withUnit ? rest.split(/\s+/, 1)[0] : undefined;
      if (![pid, ppid, cpuPct, rssKb].every(Number.isFinite)) continue;
      out.push({ pid, ppid, cpuPct, rssKb, ...(unit && { unit }), args: unit ? rest.slice(unit.length).trim() : rest });
    }
    return out;
  } catch {
    return sampleSelf();
  }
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

export async function defaultSampleGit(cwd: string) {
  let ref = 'main';
  let logLine = await runGit(cwd, ['log', '-1', '--no-show-signature', '--format=%h\t%ct', 'main']);
  if (!logLine) {
    ref = 'HEAD';
    logLine = await runGit(cwd, ['log', '-1', '--no-show-signature', '--format=%h\t%ct', 'HEAD']);
  }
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

export async function defaultProbeKernelEventLoop(socketPath: string, env?: NodeJS.ProcessEnv) {
  try {
    const diag = await queryKernelDiagnostics(socketPath, KERNEL_PROBE_TIMEOUT_MS, { env });
    const el = diag.available && diag.metrics ? (diag.metrics.eventLoopDelay as Record<string, unknown> | undefined) : undefined;
    if (!el || el.enabled !== true || typeof el.exceeds !== 'number') return null;
    // Older kernels expose only cumulative values, which cannot establish current lag.
    const recent = el.recent as Record<string, unknown> | null;
    return {
      enabled: true,
      exceeds: el.exceeds,
      recent:
        recent && typeof recent.p95Ms === 'number' && typeof recent.maxMs === 'number'
          ? { p95Ms: recent.p95Ms, maxMs: recent.maxMs }
          : null,
    };
  } catch {
    return null;
  }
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
