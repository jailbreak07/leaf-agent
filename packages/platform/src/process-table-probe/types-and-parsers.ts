// Shared process-table types, cross-platform binary resolvers, and OS output parsers.

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

export const LEAF_ENVELOPE_ID_ENV = 'LEAF_ENVELOPE_ID';
export type SignalVerifiedResult = 'signaled' | 'exited' | 'recycled' | 'exempt' | 'error';

export interface ProcessIdentity {
  pid: number;
  startTime: string;
  ppid?: number;
  pgid?: number;
  state?: string;
  /** Linux CPU ticks including reaped children (e.g. short-lived compilers). Only compare for the same (pid, startTime). */
  cpuTicks?: number;
  exempt?: boolean;
}

export interface SignalVerifiedOptions {
  readIdentity?: (pid: number) => ProcessIdentity | null;
  killFn?: (pid: number, signal: NodeJS.Signals) => void;
  isExempt?: (pid: number) => boolean;
}

export interface EnvelopeMembersResult {
  targets: ProcessIdentity[];
  exemptPids: number[];
  skippedRecycledPids: number[];
}

export interface EnvelopeTableSelectionOptions {
  all: ReadonlyMap<number, ProcessIdentity>;
  rootPid?: number;
  rootPgid?: number;
  rootIdentity?: ProcessIdentity | null;
  taggedPids?: ReadonlySet<number>;
  exemptPids?: ReadonlySet<number>;
  selfPid?: number;
  /** True when the envelope root leader is known to have already exited (blocks untagged recycled rootPid/rootPgid). */
  leaderKnownExited?: boolean;
}

export interface ListEnvelopeMembersOptions {
  rootPid?: number;
  rootPgid?: number;
  rootIdentity?: ProcessIdentity | null;
  envelopeId?: string;
  selfPid?: number;
  platform?: NodeJS.Platform;
  /** Optional Linux monotonic boot-tick lower bound; processes started earlier skip `/proc/<pid>/environ`. */
  minStartTime?: string;
  /** Optional dedicated Linux cgroup v2 leaf directory to enumerate `cgroup.procs` in O(group size). */
  cgroupPath?: string;
  /** True when the leader has already exited (`child-exit` or initial `readProcessIdentity(rootPid) === null`). */
  leaderKnownExited?: boolean;
  /** Cooperative cancellation signal for async envelope probes. */
  signal?: AbortSignal;
}

export interface LinuxEnvelopeScanStats {
  asyncProcScans: number;
  asyncEnvironReads: number;
  asyncCgroupScans: number;
  coalescedQueries: number;
}

const WIN_CIM_FORMAT =
  `ForEach-Object { $cd = if ($_.CreationDate) { $_.CreationDate.ToUniversalTime().ToString('o') } else { '' }; "$($_.ProcessId)\`t$($_.ParentProcessId)\`t$cd" }`;

const ENV_TOKEN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
export const DIGITS_ONLY_RE = /^\d+$/;
export const MACOS_PS_ENV = { ...process.env, LC_ALL: 'C' };
export const EMPTY_ENVELOPE_RESULT: EnvelopeMembersResult = {
  targets: [],
  exemptPids: [],
  skippedRecycledPids: [],
};
export const execFileAsync = promisify(execFile);

// GUI launches may have no PATH or omit /bin and /usr/sbin.
export function resolveDarwinProcessTool(tool: 'ps' | 'sysctl'): string {
  const candidates = tool === 'ps' ? ['/bin/ps', '/usr/bin/ps'] : ['/usr/sbin/sysctl', '/sbin/sysctl'];
  return candidates.find(candidate => fs.existsSync(candidate)) ?? tool;
}

export function isErrno(err: unknown, code: string): boolean {
  return Boolean(err && typeof err === 'object' && 'code' in err && (err as { code?: unknown }).code === code);
}

export function isZombieState(state?: string): boolean {
  return Boolean(state && state.startsWith('Z'));
}

/**
 * Parses `/proc/<pid>/stat` safely AFTER the last `')'` so process names containing
 * spaces or parentheses never corrupt field positions (proc(5): state=0, ppid=1, pgrp=2, starttime=19).
 */
export function parseLinuxProcStat(pid: number, statContent: string): ProcessIdentity | null {
  if (!Number.isInteger(pid) || pid <= 0 || !statContent) return null;
  const rparen = statContent.lastIndexOf(')');
  if (rparen === -1) return null;
  const fields = statContent.slice(rparen + 1).trim().split(/\s+/);
  if (fields.length <= 19) return null;
  const state = fields[0];
  const ppid = Number.parseInt(fields[1] ?? '', 10);
  const pgid = Number.parseInt(fields[2] ?? '', 10);
  const startTime = fields[19];
  if (!state || !Number.isFinite(ppid) || !Number.isFinite(pgid) || !startTime) return null;
  const cpuTicks = Number(fields[11]) + Number(fields[12]) + Number(fields[13]) + Number(fields[14]);
  return { pid, startTime, ppid, pgid, state, ...(Number.isSafeInteger(cpuTicks) ? { cpuTicks } : {}) };
}

/**
 * Parses macOS `ps -axo pid=,ppid=,pgid=,stat=,lstart=` (and legacy 4-column without `stat=`).
 */
export function parseMacosPsOutput(stdout: string): ProcessIdentity[] {
  const out: ProcessIdentity[] = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    const m5 =
      /^(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+([A-Za-z]{3}\s+[A-Za-z]{3}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4})$/.exec(
        trimmed,
      );
    if (m5) {
      const pid = Number.parseInt(m5[1]!, 10);
      const state = m5[4]!;
      const startTime = m5[5]!.trim();
      if (pid > 0 && startTime) {
        out.push({
          pid,
          ppid: Number.parseInt(m5[2]!, 10),
          pgid: Number.parseInt(m5[3]!, 10),
          state,
          startTime,
        });
      }
      continue;
    }
    const m4 = /^(\d+)\s+(\d+)\s+(\d+)\s+(.+)$/.exec(trimmed);
    if (!m4) continue;
    const pid = Number.parseInt(m4[1]!, 10);
    const startTime = m4[4]!.trim();
    if (pid > 0 && startTime) {
      out.push({ pid, ppid: Number.parseInt(m4[2]!, 10), pgid: Number.parseInt(m4[3]!, 10), startTime });
    }
  }
  return out;
}

/**
 * Returns true if the macOS process environment marks a LaunchServices desktop app
 * (`XPC_SERVICE_NAME=application.*`), which must NEVER be killed on session teardown.
 */
export function isExemptMacosLaunchServicesEnv(
  input: string | readonly string[] | NodeJS.ProcessEnv | undefined | null,
): boolean {
  if (!input) return false;
  if (typeof input === 'string') {
    return input.split(/[\0\s]+/).some((tok) => tok.startsWith('XPC_SERVICE_NAME=application.'));
  }
  if (Array.isArray(input)) {
    return input.some((e) => typeof e === 'string' && e.startsWith('XPC_SERVICE_NAME=application.'));
  }
  const xpc = (input as NodeJS.ProcessEnv).XPC_SERVICE_NAME;
  return typeof xpc === 'string' && xpc.startsWith('application.');
}

/** Parses macOS `ps -ww -axo pid=,command=` into a `pid -> argv` map for argv/env separation. */
export function parseMacosPsArgvOutput(stdout: string): Map<number, string> {
  const map = new Map<number, string>();
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    const firstSpace = line.search(/\s/);
    if (firstSpace === -1) continue;
    const pid = Number.parseInt(line.slice(0, firstSpace), 10);
    if (!Number.isInteger(pid) || pid <= 0) continue;
    const argv = line.slice(firstSpace + 1).trim();
    if (argv) map.set(pid, argv);
  }
  return map;
}

/**
 * Parses macOS `ps -Eww -axo pid=,command=` for `LEAF_ENVELOPE_ID=<id>` and LaunchServices
 * exemptions. When `argvByPid` (from `ps -ww -axo pid=,command=`) is provided, strips the exact
 * argv prefix so CLI arguments can never spoof `XPC_SERVICE_NAME` or `LEAF_ENVELOPE_ID`.
 */
export function parseMacosPsEnvOutput(
  stdout: string,
  envelopeId?: string,
  argvByPid?: ReadonlyMap<number, string>,
): { taggedPids: Set<number>; exemptPids: Set<number> } {
  const taggedPids = new Set<number>();
  const exemptPids = new Set<number>();
  const needle = envelopeId ? `${LEAF_ENVELOPE_ID_ENV}=${envelopeId}` : null;
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    const firstSpace = line.search(/\s/);
    if (firstSpace === -1) continue;
    const pid = Number.parseInt(line.slice(0, firstSpace), 10);
    if (!Number.isInteger(pid) || pid <= 0) continue;
    const rest = line.slice(firstSpace + 1).trim();
    if (!rest) continue;

    let envTokens: string[] | null = null;
    if (argvByPid?.has(pid)) {
      const argv = argvByPid.get(pid)!;
      if (rest === argv) {
        envTokens = [];
      } else if (rest.startsWith(`${argv} `)) {
        envTokens = rest.slice(argv.length + 1).trim().split(/\s+/).filter(Boolean);
      }
    }
    if (envTokens === null) {
      // Fallback when argv snapshot is unavailable: scan backward through the trailing env block,
      // re-attaching whitespace continuation words (e.g. `TERM_PROGRAM=Apple Terminal`) to their
      // preceding `KEY=VALUE` token while stopping before argv option flags (`-...`).
      const tokens = rest.split(/\s+/);
      const envEntries: string[] = [];
      let pendingContinuation: string[] = [];
      for (let i = tokens.length - 1; i >= 1; i -= 1) {
        const tok = tokens[i]!;
        if (ENV_TOKEN_RE.test(tok)) {
          const entry =
            pendingContinuation.length > 0 ? `${tok} ${pendingContinuation.reverse().join(' ')}` : tok;
          envEntries.push(entry);
          pendingContinuation = [];
        } else {
          if (envEntries.length > 0 && tok.startsWith('-')) {
            break;
          }
          pendingContinuation.push(tok);
        }
      }
      envTokens = envEntries.reverse();
    }

    for (const token of envTokens) {
      if (needle && token === needle) taggedPids.add(pid);
      if (token.startsWith('XPC_SERVICE_NAME=application.') && !/\s/.test(token)) exemptPids.add(pid);
    }
  }
  return { taggedPids, exemptPids };
}

/** Resolve the PowerShell binary without allowing current-directory PATH hijacking. */
export function resolveWindowsPowerShellPath(env: NodeJS.ProcessEnv = process.env): string {
  const configuredRoot = env.SystemRoot?.trim() || env.WINDIR?.trim() || '';
  const systemRoot = path.win32.isAbsolute(configuredRoot) ? configuredRoot : 'C:\\Windows';
  return path.win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

export function windowsPowerShellExecutable(env: NodeJS.ProcessEnv = process.env): string {
  return process.platform === 'win32' ? resolveWindowsPowerShellPath(env) : 'powershell.exe';
}

export function windowsProcessQueryArgs(pid?: number): string[] {
  const filter = pid === undefined ? '' : ` -Filter "ProcessId=${pid}"`;
  return ['-NoProfile', '-NonInteractive', '-Command', `Get-CimInstance Win32_Process${filter} | ${WIN_CIM_FORMAT}`];
}

/** Keep CIM queries off the event loop. A failed query is distinct from an empty table. */
export async function queryWindowsProcesses(signal?: AbortSignal, pid?: number): Promise<ProcessIdentity[] | null> {
  if (pid !== undefined && (!Number.isInteger(pid) || pid <= 0)) return [];
  try {
    const { stdout } = await execFileAsync(windowsPowerShellExecutable(), windowsProcessQueryArgs(pid), {
      encoding: 'utf8', windowsHide: true, timeout: 4_000, signal,
    });
    return parseWindowsCreationDateOutput(stdout);
  } catch {
    return null;
  }
}

/** Parses Windows PowerShell CIM (`ProcessId\tParentProcessId\tCreationDate`) or CSV output. */
export function parseWindowsCreationDateOutput(stdout: string): ProcessIdentity[] {
  const out: ProcessIdentity[] = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const parts = line.includes('\t') ? line.split('\t') : line.split(',');
    if (parts.length < 3) continue;
    const pid = Number.parseInt(parts[0]!.trim(), 10);
    const ppid = Number.parseInt(parts[1]!.trim(), 10);
    const startTime = parts.slice(2).join(',').trim();
    if (Number.isInteger(pid) && pid > 0 && startTime) {
      out.push({ pid, ppid: Number.isFinite(ppid) ? ppid : undefined, startTime });
    }
  }
  return out;
}
