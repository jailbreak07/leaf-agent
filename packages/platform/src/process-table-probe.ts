// Cross-platform OS process table parsers, `(pid, startTime)` identity verification,
// macOS LaunchServices exemption detection, and envelope member enumeration.

import { execFile, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { Worker } from 'node:worker_threads';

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
const DIGITS_ONLY_RE = /^\d+$/;
const MAX_PROC_ENVIRON_BYTES = 256 * 1024;
const SHARED_PROC_ENVIRON_BUF = Buffer.allocUnsafe(MAX_PROC_ENVIRON_BYTES);
const MACOS_PS_ENV = { ...process.env, LC_ALL: 'C' };

// GUI launches may have no PATH or omit /bin and /usr/sbin.
export function resolveDarwinProcessTool(tool: 'ps' | 'sysctl'): string {
  const candidates = tool === 'ps' ? ['/bin/ps', '/usr/bin/ps'] : ['/usr/sbin/sysctl', '/sbin/sysctl'];
  return candidates.find(candidate => fs.existsSync(candidate)) ?? tool;
}

function isErrno(err: unknown, code: string): boolean {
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

const execFileAsync = promisify(execFile);

/** Resolve the PowerShell binary without allowing current-directory PATH hijacking. */
export function resolveWindowsPowerShellPath(env: NodeJS.ProcessEnv = process.env): string {
  const configuredRoot = env.SystemRoot?.trim() || env.WINDIR?.trim() || '';
  const systemRoot = path.win32.isAbsolute(configuredRoot) ? configuredRoot : 'C:\\Windows';
  return path.win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

function windowsPowerShellExecutable(env: NodeJS.ProcessEnv = process.env): string {
  return process.platform === 'win32' ? resolveWindowsPowerShellPath(env) : 'powershell.exe';
}

function windowsProcessQueryArgs(pid?: number): string[] {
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

/**
 * Read only the requested parent's live children, including forks from worker
 * threads. Unlike best-effort envelope cleanup, a liveness probe must distinguish
 * an empty tree from a partial one. Return null on a race or unreadable member.
 */
export function readLinuxProcessChildren(parent: ProcessIdentity): ProcessIdentity[] | null {
  if (process.platform !== 'linux') return null;
  try {
    const tasks = `/proc/${parent.pid}/task`;
    const tids = fs.readdirSync(tasks);
    if (!tids.includes(String(parent.pid))) return null;
    const children: ProcessIdentity[] = [];
    for (const tid of tids) {
      const pids = fs.readFileSync(`${tasks}/${tid}/children`, 'utf8').trim();
      if (!pids) continue;
      for (const pid of pids.split(/\s+/)) {
        const child = readProcessIdentity(Number(pid));
        // A thread-group leader may be Z after pthread_exit while sibling
        // threads still run. Never certify the rest of that tree as idle.
        if (!child || child.ppid !== parent.pid || isZombieState(child.state)) return null;
        children.push(child);
      }
    }
    const live = readProcessIdentity(parent.pid);
    if (!live || live.startTime !== parent.startTime || live.ppid !== parent.ppid || isZombieState(live.state)) return null;
    return children;
  } catch {
    return null;
  }
}

/**
 * Best-effort O(tree size) Linux descendant collector via `/proc/<pid>/task/<tid>/children`.
 * Unlike `readLinuxProcessChildren` (which fails closed on partial/zombie sibling threads for
 * idle-certification probes), this collects every live non-zombie descendant identity without
 * scanning `/proc` so `reapProcessTree` can verify `(pid, startTime)` after leader exit.
 */
export function collectLinuxDescendantIdentities(root: ProcessIdentity, maxNodes = 2_048): ProcessIdentity[] {
  if (process.platform !== 'linux') return [];
  const results: ProcessIdentity[] = [];
  const visited = new Set<number>([root.pid]);
  const queue: ProcessIdentity[] = [root];
  while (queue.length > 0 && results.length < maxNodes) {
    const parent = queue.shift()!;
    let tids: string[];
    try {
      tids = fs.readdirSync(`/proc/${parent.pid}/task`);
    } catch {
      continue;
    }
    for (const tid of tids) {
      let rawPids: string;
      try {
        rawPids = fs.readFileSync(`/proc/${parent.pid}/task/${tid}/children`, 'utf8').trim();
      } catch {
        continue;
      }
      if (!rawPids) continue;
      for (const tok of rawPids.split(/\s+/)) {
        const childPid = Number.parseInt(tok, 10);
        if (!Number.isInteger(childPid) || childPid <= 1 || visited.has(childPid)) continue;
        visited.add(childPid);
        const child = readProcessIdentity(childPid, { platform: 'linux' });
        if (!child || child.ppid !== parent.pid || isZombieState(child.state)) continue;
        results.push(child);
        queue.push(child);
        if (results.length >= maxNodes) break;
      }
      if (results.length >= maxNodes) break;
    }
  }
  return results;
}

let cachedSelfWin32Identity: ProcessIdentity | null = null;

/** Reads live `(pid, startTime)` process identity on Linux, macOS, or Windows. */
export function readProcessIdentity(
  pid: number,
  opts: { platform?: NodeJS.Platform } = {},
): ProcessIdentity | null {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  const plat = opts.platform ?? process.platform;
  if (plat === 'linux') {
    try {
      return parseLinuxProcStat(pid, fs.readFileSync(`/proc/${pid}/stat`, 'utf8'));
    } catch {
      return null;
    }
  }
  if (plat === 'darwin') {
    const res = spawnSync(resolveDarwinProcessTool('ps'), ['-p', String(pid), '-o', 'pid=,ppid=,pgid=,stat=,lstart='], {
      encoding: 'utf8',
      env: MACOS_PS_ENV,
      timeout: 2_000,
    });
    return res.status === 0 && res.stdout
      ? parseMacosPsOutput(res.stdout).find((p) => p.pid === pid) ?? null
      : null;
  }
  if (plat === 'win32') {
    const isSelf = plat === process.platform && pid === process.pid;
    if (isSelf && cachedSelfWin32Identity && cachedSelfWin32Identity.pid === pid) {
      return { ...cachedSelfWin32Identity };
    }
    const res = spawnSync(windowsPowerShellExecutable(), windowsProcessQueryArgs(pid), {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 3_000,
    });
    const found =
      res.status === 0 && res.stdout
        ? parseWindowsCreationDateOutput(res.stdout).find((p) => p.pid === pid) ?? null
        : null;
    if (isSelf && found) {
      cachedSelfWin32Identity = { ...found };
    }
    return found;
  }
  return null;
}

/** Verifies `(pid, startTime)` identity match and ensures process is not a zombie. */
export function verifyProcessIdentity(
  expected: ProcessIdentity,
  current: ProcessIdentity | null,
): boolean {
  return Boolean(
    current &&
      !isZombieState(current.state) &&
      current.pid === expected.pid &&
      current.startTime === expected.startTime,
  );
}

/**
 * Signals `expected.pid` ONLY after verifying `(pid, startTime)` still matches and is non-exempt.
 * Refuses to signal recycled PIDs (`'recycled'`).
 */
export function signalPidVerified(
  expected: ProcessIdentity,
  signal: NodeJS.Signals,
  opts: SignalVerifiedOptions = {},
): SignalVerifiedResult {
  if (expected.exempt || opts.isExempt?.(expected.pid)) return 'exempt';
  const current = (opts.readIdentity ?? ((p: number) => readProcessIdentity(p)))(expected.pid);
  if (!current || isZombieState(current.state)) return 'exited';
  if (current.startTime !== expected.startTime) return 'recycled';
  try {
    (opts.killFn ?? ((p: number, s: NodeJS.Signals) => process.kill(p, s)))(expected.pid, signal);
    return 'signaled';
  } catch (err) {
    return isErrno(err, 'ESRCH') ? 'exited' : 'error';
  }
}

const SELF_LINUX_START_TIME: string | null =
  process.platform === 'linux' ? (readProcessIdentity(process.pid, { platform: 'linux' })?.startTime ?? null) : null;

function readLinuxProcOwnerUid(pid: number): number | null {
  try {
    return fs.statSync(`/proc/${pid}`).uid;
  } catch {
    return null;
  }
}

function linuxProcHasEnvelopeId(pid: number, needleBytes: Buffer, myEuid?: number): boolean {
  if (typeof myEuid === 'number' && myEuid > 0) {
    const ownerUid = readLinuxProcOwnerUid(pid);
    if (ownerUid === null || ownerUid !== myEuid) return false;
  }
  let fd: number | null = null;
  try {
    fd = fs.openSync(`/proc/${pid}/environ`, 'r');
    const buf = SHARED_PROC_ENVIRON_BUF;
    let offset = 0;
    while (offset < buf.length) {
      const n = fs.readSync(fd, buf, offset, buf.length - offset, null);
      if (n <= 0) break;
      offset += n;
    }
    const raw = buf.subarray(0, offset);
    for (let start = 0; start < raw.length; ) {
      let end = raw.indexOf(0, start);
      if (end === -1) end = raw.length;
      if (end - start === needleBytes.length && raw.subarray(start, end).equals(needleBytes)) {
        return true;
      }
      start = end + 1;
    }
    return false;
  } catch {
    return false;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close errors
      }
    }
  }
}

function readLinuxCgroupSubtreeMembersSync(cgroupPath: string, selfPid: number): Map<number, ProcessIdentity> | null {
  if (!cgroupPath || cgroupPath.includes('\0')) return null;
  try {
    const rootStat = fs.lstatSync(cgroupPath);
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) return null;
  } catch {
    return null;
  }
  const all = new Map<number, ProcessIdentity>();
  const queue: Array<{ dir: string; depth: number }> = [{ dir: cgroupPath, depth: 0 }];
  let visitedDirs = 0;
  while (queue.length > 0 && visitedDirs < 128) {
    const current = queue.shift()!;
    visitedDirs += 1;
    try {
      const raw = fs.readFileSync(path.join(current.dir, 'cgroup.procs'), 'utf8');
      for (const line of raw.split(/\s+/)) {
        if (!line || !DIGITS_ONLY_RE.test(line)) continue;
        const pid = Number.parseInt(line, 10);
        if (pid <= 2 || pid === selfPid || all.has(pid)) continue;
        const ident = readProcessIdentity(pid, { platform: 'linux' });
        if (ident && !isZombieState(ident.state) && ident.ppid !== 2) {
          all.set(pid, ident);
        }
      }
    } catch {
      return visitedDirs === 1 ? null : all;
    }
    if (current.depth >= 6) continue;
    try {
      for (const entry of fs.readdirSync(current.dir, { withFileTypes: true })) {
        if (entry.isDirectory() && !entry.isSymbolicLink()) {
          queue.push({ dir: path.join(current.dir, entry.name), depth: current.depth + 1 });
        }
      }
    } catch {
      // Best-effort sub-cgroup traversal
    }
  }
  return all;
}

/** Unlike a best-effort envelope sweep, restart recovery must distinguish a failed
 * probe from a drained group. Include zombies so a zombie-only group can be
 * distinguished from a still-visible group with no readable members. */
export function readPosixProcessGroup(pgid: number): ProcessIdentity[] {
  if (process.platform === 'linux') {
    const members: ProcessIdentity[] = [];
    for (const name of fs.readdirSync('/proc')) {
      if (!/^\d+$/.test(name)) continue;
      const member = readProcessIdentity(Number(name));
      if (member?.pgid === pgid) members.push(member);
    }
    return members;
  }
  if (process.platform === 'darwin') {
    const ps = spawnSync(resolveDarwinProcessTool('ps'), ['-axo', 'pid=,ppid=,pgid=,stat=,lstart='], {
      encoding: 'utf8', env: MACOS_PS_ENV, timeout: 3_000,
    });
    if (ps.status === 0 && ps.stdout) return parseMacosPsOutput(ps.stdout).filter(p => p.pgid === pgid);
  }
  throw new Error('Cannot inspect process group');
}

/** Inspect only the candidate member, never unrelated processes' environments. */
export function hasProcessEnvelopeId(pid: number, envelopeId: string): boolean {
  if (process.platform === 'linux') {
    return linuxProcHasEnvelopeId(pid, Buffer.from(`${LEAF_ENVELOPE_ID_ENV}=${envelopeId}`));
  }
  if (process.platform !== 'darwin') return false;
  const read = (flags: string) => spawnSync(resolveDarwinProcessTool('ps'), [flags, '-p', String(pid), '-o', 'pid=,command='], {
    encoding: 'utf8', env: MACOS_PS_ENV, timeout: 2_000,
  });
  const argv = read('-ww');
  const env = read('-Eww');
  if (argv.status !== 0 || env.status !== 0) return false;
  const parsed = parseMacosPsEnvOutput(env.stdout, envelopeId, parseMacosPsArgvOutput(argv.stdout));
  return parsed.taggedPids.has(pid) && !parsed.exemptPids.has(pid);
}

/**
 * Pure process-table member selection with:
 * - Zombie (`Z*`) exclusion
 * - Root `(pid, startTime)` PID-reuse blocking (refuses recycled `rootPid` AND `ppid`/`pgid` expansion off it)
 * - Transitive descendant subtree exemption for macOS LaunchServices GUI apps
 */
export function selectEnvelopeMembersFromTable(
  opts: EnvelopeTableSelectionOptions,
): EnvelopeMembersResult {
  const selfPid = opts.selfPid ?? process.pid;
  const rootPid = opts.rootPid;
  const rootPgid = opts.rootPgid;
  const expectedRoot = opts.rootIdentity ?? null;

  const live = new Map<number, ProcessIdentity>();
  for (const [pid, ident] of opts.all) {
    if (pid <= 1 || pid === selfPid || isZombieState(ident.state)) continue;
    live.set(pid, ident);
  }

  const skippedRecycledPids: number[] = [];
  let rootRecycled = false;
  const candidateLeaderPid = expectedRoot?.pid ?? rootPid ?? (opts.leaderKnownExited ? rootPgid : undefined);
  if (expectedRoot) {
    const liveExpected = live.get(expectedRoot.pid);
    if (liveExpected && liveExpected.startTime !== expectedRoot.startTime) {
      skippedRecycledPids.push(expectedRoot.pid);
      if (rootPid === undefined || rootPid === expectedRoot.pid) {
        rootRecycled = true;
      }
    }
  } else if (opts.leaderKnownExited && candidateLeaderPid !== undefined) {
    if (live.has(candidateLeaderPid) && !opts.taggedPids?.has(candidateLeaderPid)) {
      skippedRecycledPids.push(candidateLeaderPid);
      rootRecycled = true;
    }
  }

  // Propagate LaunchServices GUI app exemption transitively to the entire descendant subtree
  // so GUI helper subprocesses (which have XPC_SERVICE_NAME=0) are never killed.
  const exemptAll = new Set<number>(opts.exemptPids ?? []);
  if (exemptAll.size > 0) {
    let grew = true;
    while (grew) {
      grew = false;
      for (const [pid, ident] of live) {
        if (!exemptAll.has(pid) && ident.ppid !== undefined && exemptAll.has(ident.ppid)) {
          exemptAll.add(pid);
          grew = true;
        }
      }
    }
  }

  const recycledRootPid = rootRecycled ? candidateLeaderPid : undefined;
  const allowRootTree = !rootRecycled;
  const allowPgid = !rootRecycled || (rootPgid !== undefined && rootPgid !== candidateLeaderPid);

  const matched = new Set<number>();
  for (const [pid, ident] of live) {
    if (recycledRootPid !== undefined && pid === recycledRootPid) continue;
    if (
      (allowRootTree && rootPid !== undefined && (pid === rootPid || ident.ppid === rootPid)) ||
      (allowPgid && rootPgid !== undefined && ident.pgid === rootPgid) ||
      Boolean(opts.taggedPids?.has(pid))
    ) {
      matched.add(pid);
    }
  }

  let grew = true;
  while (grew) {
    grew = false;
    for (const [pid, ident] of live) {
      if (matched.has(pid) || (recycledRootPid !== undefined && pid === recycledRootPid)) continue;
      if (
        ident.ppid !== undefined &&
        (matched.has(ident.ppid) || (allowRootTree && rootPid !== undefined && ident.ppid === rootPid))
      ) {
        matched.add(pid);
        grew = true;
      }
    }
  }

  const targets: ProcessIdentity[] = [];
  const exemptPids: number[] = [];
  for (const pid of matched) {
    if (exemptAll.has(pid)) {
      exemptPids.push(pid);
    } else {
      const ident = live.get(pid);
      if (ident) targets.push(ident);
    }
  }
  return { targets, exemptPids, skippedRecycledPids };
}

function resolveEffectiveLinuxMinStartTime(
  opts: ListEnvelopeMembersOptions,
  selfPid: number,
): string | null {
  if (opts.minStartTime && DIGITS_ONLY_RE.test(opts.minStartTime)) {
    return opts.minStartTime;
  }
  if (opts.rootIdentity?.startTime && DIGITS_ONLY_RE.test(opts.rootIdentity.startTime)) {
    return opts.rootIdentity.startTime;
  }
  if (!opts.rootIdentity && opts.leaderKnownExited && selfPid === process.pid && SELF_LINUX_START_TIME && DIGITS_ONLY_RE.test(SELF_LINUX_START_TIME)) {
    return SELF_LINUX_START_TIME;
  }
  return null;
}

function selectLinuxEnvelopeFromTableSync(
  all: ReadonlyMap<number, ProcessIdentity>,
  opts: {
    rootPid?: number;
    rootPgid?: number;
    rootIdentity: ProcessIdentity | null;
    envelopeId?: string;
    selfPid: number;
    minStartTime: string | null;
    leaderKnownExited: boolean;
    skipEnvironScan?: boolean;
  },
): EnvelopeMembersResult {
  const { rootPid, rootPgid, rootIdentity, envelopeId, selfPid, minStartTime, leaderKnownExited } = opts;
  const myEuid = typeof process.geteuid === 'function' ? process.geteuid() : -1;
  const minStartBig = minStartTime ? BigInt(minStartTime) : null;
  const taggedPids = new Set<number>();

  if (envelopeId && !opts.skipEnvironScan) {
    const needle = Buffer.from(`${LEAF_ENVELOPE_ID_ENV}=${envelopeId}`, 'utf8');
    const candidateLeaderPid = rootIdentity?.pid ?? rootPid ?? (leaderKnownExited ? rootPgid : undefined);
    const liveLeader = candidateLeaderPid !== undefined ? all.get(candidateLeaderPid) : undefined;
    let rootRecycled = false;
    if (rootIdentity) {
      rootRecycled = Boolean(
        (rootPid === undefined || rootPid === rootIdentity.pid) &&
          liveLeader &&
          liveLeader.startTime !== rootIdentity.startTime,
      );
    } else if (leaderKnownExited && candidateLeaderPid !== undefined && liveLeader) {
      if (linuxProcHasEnvelopeId(candidateLeaderPid, needle, myEuid)) {
        taggedPids.add(candidateLeaderPid);
      } else {
        rootRecycled = true;
      }
    }

    const allowRootTree = !rootRecycled;
    const allowPgid = !rootRecycled || (rootPgid !== undefined && rootPgid !== candidateLeaderPid);
    const recycledPid = rootRecycled ? candidateLeaderPid : undefined;

    // Compute full transitive tree + pgid closure FIRST so descendants never open /proc/<pid>/environ.
    const treeMatched = new Set<number>();
    for (const [pid, ident] of all) {
      if (recycledPid !== undefined && pid === recycledPid) continue;
      if (
        (allowRootTree && rootPid !== undefined && (pid === rootPid || ident.ppid === rootPid)) ||
        (allowPgid && rootPgid !== undefined && ident.pgid === rootPgid)
      ) {
        treeMatched.add(pid);
      }
    }
    let grew = true;
    while (grew) {
      grew = false;
      for (const [pid, ident] of all) {
        if (treeMatched.has(pid) || (recycledPid !== undefined && pid === recycledPid)) continue;
        if (ident.ppid !== undefined && treeMatched.has(ident.ppid)) {
          treeMatched.add(pid);
          grew = true;
        }
      }
    }

    for (const [pid, ident] of all) {
      if (treeMatched.has(pid) || taggedPids.has(pid)) continue;
      if (recycledPid !== undefined && pid === recycledPid) continue;
      if (minStartBig !== null && DIGITS_ONLY_RE.test(ident.startTime) && BigInt(ident.startTime) < minStartBig) {
        continue;
      }
      if (linuxProcHasEnvelopeId(pid, needle, myEuid)) {
        taggedPids.add(pid);
      }
    }
  }

  return selectEnvelopeMembersFromTable({
    all,
    rootPid,
    rootPgid,
    rootIdentity,
    taggedPids,
    selfPid,
    leaderKnownExited,
  });
}

/**
 * Enumerates live process members belonging to an envelope (by rootPid, rootPgid, ppid
 * descendant chain, or `LEAF_ENVELOPE_ID=<id>`), enforcing `rootIdentity` PID-reuse safety
 * and separating exempt macOS desktop apps (plus their helper subtrees).
 */
export function listEnvelopeMembers(opts: ListEnvelopeMembersOptions): EnvelopeMembersResult {
  const plat = opts.platform ?? process.platform;
  const selfPid = opts.selfPid ?? process.pid;
  const rootPid = opts.rootPid;
  const rootPgid = opts.rootPgid ?? rootPid;
  const rootIdentity = opts.rootIdentity ?? null;
  const envelopeId = opts.envelopeId;
  const leaderKnownExited = Boolean(opts.leaderKnownExited);

  if (plat === 'linux') {
    if (opts.cgroupPath) {
      const cgMembers = readLinuxCgroupSubtreeMembersSync(opts.cgroupPath, selfPid);
      if (cgMembers !== null) {
        // Every process inside the dedicated leaf cgroup belongs to the envelope scope.
        const taggedPids = new Set<number>(cgMembers.keys());
        return selectEnvelopeMembersFromTable({
          all: cgMembers,
          rootPid,
          rootPgid,
          rootIdentity,
          taggedPids,
          selfPid,
          leaderKnownExited,
        });
      }
    }
    let entries: string[];
    try {
      entries = fs.readdirSync('/proc');
    } catch {
      return { targets: [], exemptPids: [], skippedRecycledPids: [] };
    }
    const all = new Map<number, ProcessIdentity>();
    for (const name of entries) {
      if (!DIGITS_ONLY_RE.test(name)) continue;
      const pid = Number.parseInt(name, 10);
      if (pid <= 2 || pid === selfPid) continue;
      const ident = readProcessIdentity(pid, { platform: 'linux' });
      if (ident && !isZombieState(ident.state) && ident.ppid !== 2) {
        all.set(pid, ident);
      }
    }
    return selectLinuxEnvelopeFromTableSync(all, {
      rootPid,
      rootPgid,
      rootIdentity,
      envelopeId,
      selfPid,
      minStartTime: resolveEffectiveLinuxMinStartTime(opts, selfPid),
      leaderKnownExited,
    });
  }

  if (plat === 'darwin') {
    const ps = resolveDarwinProcessTool('ps');
    const tableRes = spawnSync(ps, ['-axo', 'pid=,ppid=,pgid=,stat=,lstart='], {
      encoding: 'utf8',
      env: MACOS_PS_ENV,
      timeout: 3_000,
    });
    if (tableRes.status !== 0 || !tableRes.stdout) {
      return { targets: [], exemptPids: [], skippedRecycledPids: [] };
    }
    const all = new Map<number, ProcessIdentity>();
    for (const ident of parseMacosPsOutput(tableRes.stdout)) {
      if (ident.pid > 1 && ident.pid !== selfPid && !isZombieState(ident.state)) {
        all.set(ident.pid, ident);
      }
    }
    const argvRes = spawnSync(ps, ['-ww', '-axo', 'pid=,command='], {
      encoding: 'utf8',
      env: MACOS_PS_ENV,
      timeout: 3_000,
    });
    const argvByPid = argvRes.status === 0 && argvRes.stdout ? parseMacosPsArgvOutput(argvRes.stdout) : undefined;
    const envRes = spawnSync(ps, ['-Eww', '-axo', 'pid=,command='], {
      encoding: 'utf8',
      env: MACOS_PS_ENV,
      timeout: 3_000,
    });
    const { taggedPids, exemptPids: directExempt } = parseMacosPsEnvOutput(
      envRes.stdout ?? '',
      envelopeId,
      argvByPid,
    );
    return selectEnvelopeMembersFromTable({
      all,
      rootPid,
      rootPgid,
      rootIdentity,
      taggedPids,
      exemptPids: directExempt,
      selfPid,
      leaderKnownExited,
    });
  }

  if (plat === 'win32') {
    const res = spawnSync(
      windowsPowerShellExecutable(),
      windowsProcessQueryArgs(),
      { encoding: 'utf8', windowsHide: true, timeout: 4_000 },
    );
    if (res.status !== 0 || !res.stdout) {
      return { targets: [], exemptPids: [], skippedRecycledPids: [] };
    }
    const all = new Map<number, ProcessIdentity>();
    for (const ident of parseWindowsCreationDateOutput(res.stdout)) {
      if (ident.pid > 0 && ident.pid !== selfPid) all.set(ident.pid, ident);
    }
    return selectEnvelopeMembersFromTable({
      all,
      rootPid,
      rootPgid: undefined,
      rootIdentity,
      selfPid,
      leaderKnownExited,
    });
  }

  return { targets: [], exemptPids: [], skippedRecycledPids: [] };
}

// --- Off-main-thread coalesced async process-table scanner (F3) ---

const EMPTY_ENVELOPE_RESULT: EnvelopeMembersResult = {
  targets: [],
  exemptPids: [],
  skippedRecycledPids: [],
};

const linuxScanStats: LinuxEnvelopeScanStats = {
  asyncProcScans: 0,
  asyncEnvironReads: 0,
  asyncCgroupScans: 0,
  coalescedQueries: 0,
};

export function getLinuxEnvelopeScanStats(): LinuxEnvelopeScanStats {
  return { ...linuxScanStats };
}

export function resetLinuxEnvelopeScanStats(): void {
  linuxScanStats.asyncProcScans = 0;
  linuxScanStats.asyncEnvironReads = 0;
  linuxScanStats.asyncCgroupScans = 0;
  linuxScanStats.coalescedQueries = 0;
}

const LINUX_PROC_WORKER_CODE = `'use strict';
const fs = require('node:fs');
const { parentPort } = require('node:worker_threads');

const DIGITS_RE = /^\\d+$/;
const ENV_PREFIX = Buffer.from('LEAF_ENVELOPE_ID=', 'utf8');
const STAT_BUF = Buffer.allocUnsafe(4096);
const ENVIRON_BUF = Buffer.allocUnsafe(256 * 1024);

function isZombie(state) {
  return Boolean(state && state.startsWith('Z'));
}

function readProcStat(pid) {
  let fd = null;
  try {
    fd = fs.openSync('/proc/' + pid + '/stat', 'r');
    const n = fs.readSync(fd, STAT_BUF, 0, STAT_BUF.length, 0);
    if (n <= 0) return null;
    const statContent = STAT_BUF.subarray(0, n).toString('utf8');
    const rparen = statContent.lastIndexOf(')');
    if (rparen === -1) return null;
    const fields = statContent.slice(rparen + 1).trim().split(/\\s+/);
    if (fields.length <= 19) return null;
    const state = fields[0];
    const ppid = Number.parseInt(fields[1] || '', 10);
    const pgid = Number.parseInt(fields[2] || '', 10);
    const startTime = fields[19];
    if (!state || !Number.isFinite(ppid) || !Number.isFinite(pgid) || !startTime) return null;
    const cpuTicks = Number(fields[11]) + Number(fields[12]) + Number(fields[13]) + Number(fields[14]);
    const out = { pid, startTime, ppid, pgid, state };
    if (Number.isSafeInteger(cpuTicks)) out.cpuTicks = cpuTicks;
    return out;
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

function readProcEnvelopeIds(pid) {
  let fd = null;
  try {
    fd = fs.openSync('/proc/' + pid + '/environ', 'r');
    let offset = 0;
    while (offset < ENVIRON_BUF.length) {
      const n = fs.readSync(fd, ENVIRON_BUF, offset, ENVIRON_BUF.length - offset, null);
      if (n <= 0) break;
      offset += n;
    }
    const raw = ENVIRON_BUF.subarray(0, offset);
    let values = null;
    for (let start = 0; start < raw.length; ) {
      let end = raw.indexOf(0, start);
      if (end === -1) end = raw.length;
      const len = end - start;
      if (len > ENV_PREFIX.length && raw.subarray(start, start + ENV_PREFIX.length).equals(ENV_PREFIX)) {
        const val = raw.subarray(start + ENV_PREFIX.length, end).toString('utf8');
        if (values === null) values = [val];
        else values.push(val);
      }
      start = end + 1;
    }
    return values;
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

parentPort.on('message', (msg) => {
  const myEuid = msg.myEuid;
  const queries = msg.queries;
  let entries;
  try {
    entries = fs.readdirSync('/proc');
  } catch {
    parentPort.postMessage({
      batchId: msg.batchId,
      procScans: 0,
      environReads: 0,
      results: queries.map((q) => ({ queryId: q.queryId, targets: [], exemptPids: [], skippedRecycledPids: [] })),
    });
    return;
  }

  const all = new Map();
  const startBigByPid = new Map();
  for (let i = 0; i < entries.length; i += 1) {
    const name = entries[i];
    if (!DIGITS_RE.test(name)) continue;
    const pid = Number.parseInt(name, 10);
    if (pid <= 2) continue;
    const ident = readProcStat(pid);
    if (ident && !isZombie(ident.state) && ident.ppid !== 2) {
      all.set(pid, ident);
      if (DIGITS_RE.test(ident.startTime)) {
        startBigByPid.set(pid, BigInt(ident.startTime));
      }
    }
  }

  let environReads = 0;
  const uidByPid = new Map();
  const envIdsByPid = new Map();

  function getUid(pid) {
    if (uidByPid.has(pid)) return uidByPid.get(pid);
    let uid = -1;
    try {
      uid = fs.statSync('/proc/' + pid).uid;
    } catch {
      uid = -1;
    }
    uidByPid.set(pid, uid);
    return uid;
  }

  function hasEnvelopeTag(pid, envelopeId) {
    if (myEuid > 0 && getUid(pid) !== myEuid) return false;
    let vals;
    if (envIdsByPid.has(pid)) {
      vals = envIdsByPid.get(pid);
    } else {
      environReads += 1;
      vals = readProcEnvelopeIds(pid);
      envIdsByPid.set(pid, vals);
    }
    return Boolean(vals && vals.includes(envelopeId));
  }

  const results = [];
  for (let qi = 0; qi < queries.length; qi += 1) {
    const q = queries[qi];
    const selfPid = q.selfPid;
    const rootPid = q.rootPid;
    const rootPgid = q.rootPgid !== undefined ? q.rootPgid : rootPid;
    const expectedRoot = q.rootIdentity || null;
    const envelopeId = q.envelopeId;
    const leaderKnownExited = Boolean(q.leaderKnownExited);
    const minStartBig = q.minStartTime && DIGITS_RE.test(q.minStartTime) ? BigInt(q.minStartTime) : null;

    const skippedRecycledPids = [];
    let rootRecycled = false;
    const candidateLeaderPid = expectedRoot ? expectedRoot.pid : (rootPid !== undefined ? rootPid : (leaderKnownExited ? rootPgid : undefined));
    const taggedPids = new Set();

    if (expectedRoot) {
      const liveExpected = expectedRoot.pid !== selfPid ? all.get(expectedRoot.pid) : undefined;
      if (liveExpected && liveExpected.startTime !== expectedRoot.startTime) {
        skippedRecycledPids.push(expectedRoot.pid);
        if (rootPid === undefined || rootPid === expectedRoot.pid) {
          rootRecycled = true;
        }
      }
    } else if (leaderKnownExited && candidateLeaderPid !== undefined && candidateLeaderPid !== selfPid && all.has(candidateLeaderPid)) {
      if (envelopeId && hasEnvelopeTag(candidateLeaderPid, envelopeId)) {
        taggedPids.add(candidateLeaderPid);
      } else {
        skippedRecycledPids.push(candidateLeaderPid);
        rootRecycled = true;
      }
    }

    const recycledRootPid = rootRecycled ? candidateLeaderPid : undefined;
    const allowRootTree = !rootRecycled;
    const allowPgid = !rootRecycled || (rootPgid !== undefined && rootPgid !== candidateLeaderPid);

    const matched = new Set();
    for (const [pid, ident] of all) {
      if (pid === selfPid) continue;
      if (recycledRootPid !== undefined && pid === recycledRootPid) continue;
      if (
        (allowRootTree && rootPid !== undefined && (pid === rootPid || ident.ppid === rootPid)) ||
        (allowPgid && rootPgid !== undefined && ident.pgid === rootPgid) ||
        taggedPids.has(pid)
      ) {
        matched.add(pid);
      }
    }

    let grew = true;
    while (grew) {
      grew = false;
      for (const [pid, ident] of all) {
        if (pid === selfPid || matched.has(pid) || (recycledRootPid !== undefined && pid === recycledRootPid)) continue;
        if (ident.ppid !== undefined && matched.has(ident.ppid)) {
          matched.add(pid);
          grew = true;
        }
      }
    }

    if (envelopeId) {
      let addedTag = false;
      for (const [pid] of all) {
        if (pid === selfPid || matched.has(pid)) continue;
        if (recycledRootPid !== undefined && pid === recycledRootPid) continue;
        if (minStartBig !== null) {
          const pStart = startBigByPid.get(pid);
          if (pStart !== undefined && pStart < minStartBig) continue;
        }
        if (hasEnvelopeTag(pid, envelopeId)) {
          matched.add(pid);
          addedTag = true;
        }
      }
      if (addedTag) {
        let grewAfterTag = true;
        while (grewAfterTag) {
          grewAfterTag = false;
          for (const [pid, ident] of all) {
            if (pid === selfPid || matched.has(pid) || (recycledRootPid !== undefined && pid === recycledRootPid)) continue;
            if (ident.ppid !== undefined && matched.has(ident.ppid)) {
              matched.add(pid);
              grewAfterTag = true;
            }
          }
        }
      }
    }

    const targets = [];
    for (const pid of matched) {
      const ident = all.get(pid);
      if (ident) targets.push(ident);
    }
    results.push({ queryId: q.queryId, targets, exemptPids: [], skippedRecycledPids });
  }

  parentPort.postMessage({
    batchId: msg.batchId,
    procScans: 1,
    environReads,
    results,
  });
});
`;

interface PendingLinuxWorkerQuery {
  queryId: number;
  opts: ListEnvelopeMembersOptions;
  selfPid: number;
  minStartTime: string | null;
  resolve: (res: EnvelopeMembersResult) => void;
  cleanupAbort?: () => void;
  cancelled?: boolean;
}

interface WorkerBatchResponse {
  batchId: number;
  procScans: number;
  environReads: number;
  results: Array<{
    queryId: number;
    targets: ProcessIdentity[];
    exemptPids: number[];
    skippedRecycledPids: number[];
  }>;
}

let linuxProcWorker: Worker | null = null;
let nextLinuxBatchId = 1;
let nextLinuxQueryId = 1;
let pendingLinuxQueries: PendingLinuxWorkerQuery[] = [];
let inFlightLinuxBatch: Map<number, PendingLinuxWorkerQuery> | null = null;
let linuxDispatchScheduled = false;

function settleInFlightBatchOnWorkerFailure(): void {
  const active = inFlightLinuxBatch;
  inFlightLinuxBatch = null;
  linuxProcWorker = null;
  if (active) {
    for (const item of active.values()) {
      item.cleanupAbort?.();
      if (item.opts.signal?.aborted) {
        item.resolve(EMPTY_ENVELOPE_RESULT);
      } else {
        item.resolve(listEnvelopeMembers(item.opts));
      }
    }
  }
  if (pendingLinuxQueries.length > 0 && !linuxDispatchScheduled) {
    linuxDispatchScheduled = true;
    setImmediate(flushPendingLinuxQueries);
  }
}

function ensureLinuxProcWorker(): Worker {
  if (linuxProcWorker) return linuxProcWorker;
  const worker = new Worker(LINUX_PROC_WORKER_CODE, { eval: true });
  worker.on('message', (msg: WorkerBatchResponse) => {
    const active = inFlightLinuxBatch;
    inFlightLinuxBatch = null;
    linuxScanStats.asyncProcScans += msg.procScans;
    linuxScanStats.asyncEnvironReads += msg.environReads;
    if (active) {
      if (active.size > 1) {
        linuxScanStats.coalescedQueries += active.size - 1;
      }
      const byId = new Map(msg.results.map((r) => [r.queryId, r]));
      for (const [qid, item] of active) {
        item.cleanupAbort?.();
        const found = byId.get(qid);
        item.resolve(
          found
            ? {
                targets: found.targets,
                exemptPids: found.exemptPids,
                skippedRecycledPids: found.skippedRecycledPids,
              }
            : EMPTY_ENVELOPE_RESULT,
        );
      }
    }
    if (pendingLinuxQueries.length > 0) {
      if (!linuxDispatchScheduled) {
        linuxDispatchScheduled = true;
        setImmediate(flushPendingLinuxQueries);
      }
    } else {
      worker.unref();
    }
  });
  worker.on('error', () => {
    settleInFlightBatchOnWorkerFailure();
  });
  worker.on('exit', () => {
    if (linuxProcWorker === worker) {
      settleInFlightBatchOnWorkerFailure();
    }
  });
  worker.unref();
  linuxProcWorker = worker;
  return worker;
}

function flushPendingLinuxQueries(): void {
  linuxDispatchScheduled = false;
  if (inFlightLinuxBatch || pendingLinuxQueries.length === 0) return;

  const rawBatch = pendingLinuxQueries;
  pendingLinuxQueries = [];
  const activeBatch = new Map<number, PendingLinuxWorkerQuery>();
  for (const q of rawBatch) {
    if (q.cancelled || q.opts.signal?.aborted) {
      q.cleanupAbort?.();
      q.resolve(EMPTY_ENVELOPE_RESULT);
      continue;
    }
    activeBatch.set(q.queryId, q);
  }
  if (activeBatch.size === 0) return;

  let worker: Worker;
  try {
    worker = ensureLinuxProcWorker();
  } catch {
    for (const q of activeBatch.values()) {
      q.cleanupAbort?.();
      q.resolve(listEnvelopeMembers(q.opts));
    }
    return;
  }

  inFlightLinuxBatch = activeBatch;
  worker.ref();
  const myEuid = typeof process.geteuid === 'function' ? process.geteuid() : -1;
  worker.postMessage({
    batchId: nextLinuxBatchId++,
    myEuid,
    queries: [...activeBatch.values()].map((q) => ({
      queryId: q.queryId,
      rootPid: q.opts.rootPid,
      rootPgid: q.opts.rootPgid ?? q.opts.rootPid,
      rootIdentity: q.opts.rootIdentity ?? null,
      envelopeId: q.opts.envelopeId,
      selfPid: q.selfPid,
      minStartTime: q.minStartTime,
      leaderKnownExited: Boolean(q.opts.leaderKnownExited),
    })),
  });
}

async function readLinuxCgroupSubtreeMembersAsync(
  cgroupPath: string,
  selfPid: number,
): Promise<Map<number, ProcessIdentity> | null> {
  if (!cgroupPath || cgroupPath.includes('\0')) return null;
  try {
    const rootStat = await fs.promises.lstat(cgroupPath);
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) return null;
  } catch {
    return null;
  }
  const all = new Map<number, ProcessIdentity>();
  const queue: Array<{ dir: string; depth: number }> = [{ dir: cgroupPath, depth: 0 }];
  let visitedDirs = 0;
  while (queue.length > 0 && visitedDirs < 128) {
    const current = queue.shift()!;
    visitedDirs += 1;
    try {
      const raw = await fs.promises.readFile(path.join(current.dir, 'cgroup.procs'), 'utf8');
      for (const line of raw.split(/\s+/)) {
        if (!line || !DIGITS_ONLY_RE.test(line)) continue;
        const pid = Number.parseInt(line, 10);
        if (pid <= 2 || pid === selfPid || all.has(pid)) continue;
        const ident = readProcessIdentity(pid, { platform: 'linux' });
        if (ident && !isZombieState(ident.state) && ident.ppid !== 2) {
          all.set(pid, ident);
        }
      }
    } catch {
      return visitedDirs === 1 ? null : all;
    }
    if (current.depth >= 6) continue;
    try {
      const entries = await fs.promises.readdir(current.dir, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.isDirectory() && !entry.isSymbolicLink()) {
          queue.push({ dir: path.join(current.dir, entry.name), depth: current.depth + 1 });
        }
      }
    } catch {
      // Best-effort sub-cgroup traversal
    }
  }
  return all;
}

/**
 * Non-blocking off-main-thread / async envelope member probe with causal single-flight batch
 * coalescing across concurrent exits and `(euid, minStartTime)` `/proc/<pid>/environ` filtering.
 */
export async function listEnvelopeMembersAsync(opts: ListEnvelopeMembersOptions): Promise<EnvelopeMembersResult> {
  if (opts.signal?.aborted) return EMPTY_ENVELOPE_RESULT;
  const plat = opts.platform ?? process.platform;
  const selfPid = opts.selfPid ?? process.pid;
  const rootPid = opts.rootPid;
  const rootPgid = opts.rootPgid ?? rootPid;
  const rootIdentity = opts.rootIdentity ?? null;
  const envelopeId = opts.envelopeId;
  const leaderKnownExited = Boolean(opts.leaderKnownExited);

  if (plat !== process.platform) {
    return listEnvelopeMembers(opts);
  }

  if (plat === 'linux') {
    if (opts.cgroupPath) {
      const cgMembers = await readLinuxCgroupSubtreeMembersAsync(opts.cgroupPath, selfPid);
      if (opts.signal?.aborted) return EMPTY_ENVELOPE_RESULT;
      if (cgMembers !== null) {
        linuxScanStats.asyncCgroupScans += 1;
        const taggedPids = new Set<number>(cgMembers.keys());
        return selectEnvelopeMembersFromTable({
          all: cgMembers,
          rootPid,
          rootPgid,
          rootIdentity,
          taggedPids,
          selfPid,
          leaderKnownExited,
        });
      }
    }

    const minStartTime = resolveEffectiveLinuxMinStartTime(opts, selfPid);
    return await new Promise<EnvelopeMembersResult>((resolve) => {
      const item: PendingLinuxWorkerQuery = {
        queryId: nextLinuxQueryId++,
        opts,
        selfPid,
        minStartTime,
        resolve,
      };
      if (opts.signal) {
        const onAbort = () => {
          item.cancelled = true;
          const idx = pendingLinuxQueries.indexOf(item);
          if (idx !== -1) {
            pendingLinuxQueries.splice(idx, 1);
            item.cleanupAbort?.();
            resolve(EMPTY_ENVELOPE_RESULT);
          }
        };
        opts.signal.addEventListener('abort', onAbort, { once: true });
        item.cleanupAbort = () => opts.signal?.removeEventListener('abort', onAbort);
      }
      pendingLinuxQueries.push(item);
      if (!linuxDispatchScheduled && !inFlightLinuxBatch) {
        linuxDispatchScheduled = true;
        setImmediate(flushPendingLinuxQueries);
      }
    });
  }

  if (plat === 'darwin') {
    try {
      const ps = resolveDarwinProcessTool('ps');
      const execPs = (args: string[]) =>
        execFileAsync(ps, args, {
          encoding: 'utf8',
          env: MACOS_PS_ENV,
          timeout: 3_000,
          maxBuffer: 16 * 1024 * 1024,
          signal: opts.signal,
        }).then((r) => r.stdout, () => '');
      const [tableOut, argvOut, envOut] = await Promise.all([
        execPs(['-axo', 'pid=,ppid=,pgid=,stat=,lstart=']),
        execPs(['-ww', '-axo', 'pid=,command=']),
        execPs(['-Eww', '-axo', 'pid=,command=']),
      ]);
      if (opts.signal?.aborted || !tableOut) return EMPTY_ENVELOPE_RESULT;
      const all = new Map<number, ProcessIdentity>();
      for (const ident of parseMacosPsOutput(tableOut)) {
        if (ident.pid > 1 && ident.pid !== selfPid && !isZombieState(ident.state)) {
          all.set(ident.pid, ident);
        }
      }
      const argvByPid = argvOut ? parseMacosPsArgvOutput(argvOut) : undefined;
      const { taggedPids, exemptPids: directExempt } = parseMacosPsEnvOutput(envOut, envelopeId, argvByPid);
      return selectEnvelopeMembersFromTable({
        all,
        rootPid,
        rootPgid,
        rootIdentity,
        taggedPids,
        exemptPids: directExempt,
        selfPid,
        leaderKnownExited,
      });
    } catch {
      return EMPTY_ENVELOPE_RESULT;
    }
  }

  return listEnvelopeMembers(opts);
}
