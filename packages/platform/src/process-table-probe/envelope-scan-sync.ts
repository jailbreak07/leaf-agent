// Synchronous cross-platform process-table envelope member enumeration.

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  linuxProcHasEnvelopeId,
  readProcessIdentity,
  resolveEffectiveLinuxMinStartTime,
  selectEnvelopeMembersFromTable,
} from './identity-and-selection.ts';
import {
  DIGITS_ONLY_RE,
  LEAF_ENVELOPE_ID_ENV,
  MACOS_PS_ENV,
  isZombieState,
  parseMacosPsArgvOutput,
  parseMacosPsEnvOutput,
  parseMacosPsOutput,
  parseWindowsCreationDateOutput,
  resolveDarwinProcessTool,
  windowsPowerShellExecutable,
  windowsProcessQueryArgs,
  type EnvelopeMembersResult,
  type ListEnvelopeMembersOptions,
  type ProcessIdentity,
} from './types-and-parsers.ts';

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
