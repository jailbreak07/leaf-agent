// Off-main-thread coalesced async process-table scanner and async cgroup v2 traversal.

import fs from 'node:fs';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { listEnvelopeMembers } from './envelope-scan-sync.ts';
import {
  readProcessIdentity,
  resolveEffectiveLinuxMinStartTime,
  selectEnvelopeMembersFromTable,
} from './identity-and-selection.ts';
import { LINUX_PROC_WORKER_CODE } from './linux-proc-worker.ts';
import {
  DIGITS_ONLY_RE,
  EMPTY_ENVELOPE_RESULT,
  MACOS_PS_ENV,
  execFileAsync,
  isZombieState,
  parseMacosPsArgvOutput,
  parseMacosPsEnvOutput,
  parseMacosPsOutput,
  resolveDarwinProcessTool,
  type EnvelopeMembersResult,
  type LinuxEnvelopeScanStats,
  type ListEnvelopeMembersOptions,
  type ProcessIdentity,
} from './types-and-parsers.ts';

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
