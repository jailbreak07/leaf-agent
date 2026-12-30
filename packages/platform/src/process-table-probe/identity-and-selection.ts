// Live `(pid, startTime)` process identity inspection, verified signaling,
// POSIX process-group / child queries, and pure envelope table selection.

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import {
  DIGITS_ONLY_RE,
  LEAF_ENVELOPE_ID_ENV,
  MACOS_PS_ENV,
  isErrno,
  isZombieState,
  parseLinuxProcStat,
  parseMacosPsArgvOutput,
  parseMacosPsEnvOutput,
  parseMacosPsOutput,
  parseWindowsCreationDateOutput,
  resolveDarwinProcessTool,
  windowsPowerShellExecutable,
  windowsProcessQueryArgs,
  type EnvelopeMembersResult,
  type EnvelopeTableSelectionOptions,
  type ListEnvelopeMembersOptions,
  type ProcessIdentity,
  type SignalVerifiedOptions,
  type SignalVerifiedResult,
} from './types-and-parsers.ts';

const MAX_PROC_ENVIRON_BYTES = 256 * 1024;
const SHARED_PROC_ENVIRON_BUF = Buffer.allocUnsafe(MAX_PROC_ENVIRON_BYTES);

let cachedSelfWin32Identity: ProcessIdentity | null = null;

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

export function linuxProcHasEnvelopeId(pid: number, needleBytes: Buffer, myEuid?: number): boolean {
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
    const ps = resolveDarwinProcessTool('ps');
    const psRes = spawnSync(ps, ['-axo', 'pid=,ppid=,pgid=,stat=,lstart='], {
      encoding: 'utf8', env: MACOS_PS_ENV, timeout: 3_000,
    });
    if (psRes.status === 0 && psRes.stdout) return parseMacosPsOutput(psRes.stdout).filter(p => p.pgid === pgid);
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

export function resolveEffectiveLinuxMinStartTime(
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
