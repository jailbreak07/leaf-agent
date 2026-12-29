// Cross-platform process-tree teardown with `(pid, startTime)` PID-reuse safety,
// macOS LaunchServices exemption, and Raft-style ESRCH guards.
// - On POSIX, verifies `(pid, startTime)` identity before escalating SIGTERM -> SIGKILL
//   so a recycled PID/pgid is never signaled; exempts macOS `XPC_SERVICE_NAME=application.*`.
// - On Windows, tears down connected child trees via `taskkill /PID <pid> /T /F` after
//   identity verification.

import { execFile } from 'node:child_process';
import {
  isZombieState,
  listEnvelopeMembers,
  readProcessIdentity,
  signalPidVerified,
  sweepProcessEnvelopeFallback,
  verifyProcessIdentity,
  type ProcessIdentity,
} from './process-envelope.ts';
import { collectLinuxDescendantIdentities, readPosixProcessGroup } from './process-table-probe.ts';

export interface ReapProcessTreeOptions {
  /** Graceful wait between SIGTERM and SIGKILL on POSIX (default 1500ms). */
  graceMs?: number;
  /** Whether the child was spawned with `detached: true` (own process group leader). */
  detached?: boolean;
  /** Optional known `(pid, startTime)` token captured at spawn time to block PID reuse. */
  expectedStartTime?: string;
  /** Optional `LEAF_ENVELOPE_ID` tag to sweep detached `setsid()` grandchildren as well. */
  envelopeId?: string;
  /** Optional drain timeout when `envelopeId` sweep is enabled (default 2000ms). */
  drainTimeoutMs?: number;
}

function isEsrch(err: unknown): boolean {
  return Boolean(
    err && typeof err === 'object' && 'code' in err && (err as { code?: unknown }).code === 'ESRCH',
  );
}

function signalPosixTarget(target: number, signal: NodeJS.Signals | 0): 'ok' | 'esrch' | 'error' {
  try {
    process.kill(target, signal);
    return 'ok';
  } catch (err) {
    return isEsrch(err) ? 'esrch' : 'error';
  }
}

/**
 * Best-effort synchronous signal to a process group (when detached) or single PID.
 * Returns `false` if the target already exited (ESRCH), so callers can avoid blind SIGKILL.
 */
export function killProcessGroupBestEffort(
  pid: number | undefined,
  signal: NodeJS.Signals,
  detached = true,
): boolean {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return false;
  if (process.platform === 'win32') {
    try {
      process.kill(pid, signal);
      return true;
    } catch {
      return false;
    }
  }

  if (detached) {
    const groupRes = signalPosixTarget(-pid, signal);
    if (groupRes === 'ok') return true;
    if (groupRes === 'esrch') {
      return signalPosixTarget(pid, signal) === 'ok';
    }
  }
  return signalPosixTarget(pid, signal) === 'ok';
}

/**
 * Reaps a running process tree (SIGTERM -> graceMs -> SIGKILL only if `(pid, startTime)` matches).
 * Returns a cancel function for pending escalation and subsequent envelope scans.
 */
export function reapProcessTree(
  pid: number | undefined,
  opts: ReapProcessTreeOptions = {},
): () => void {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return () => {};
  const detached = opts.detached ?? true;
  const graceMs = Math.max(50, opts.graceMs ?? 1_500);
  const hasExpectedStartTime = typeof opts.expectedStartTime === 'string' && opts.expectedStartTime.length > 0;

  // The Windows envelope takes its initial identity from the async CIM snapshot.
  const capturedIdentity: ProcessIdentity | null = hasExpectedStartTime
    ? { pid, startTime: opts.expectedStartTime! }
    : opts.envelopeId && process.platform === 'win32' ? null : readProcessIdentity(pid);

  // When envelopeId is provided, delegate exclusively to sweepProcessEnvelopeFallback
  // (which enforces rootIdentity PID-reuse safety) and return immediately so targets are never double-signaled.
  if (opts.envelopeId) {
    const controller = new AbortController();
    void sweepProcessEnvelopeFallback({
      signal: controller.signal,
      envelopeId: opts.envelopeId,
      rootPid: pid,
      rootPgid: detached ? pid : undefined,
      rootIdentity: capturedIdentity,
      graceMs,
      drainTimeoutMs: opts.drainTimeoutMs ?? 2_000,
      reason: 'explicit-stop',
    });
    return () => controller.abort();
  }

  // Fail-closed validation whenever expectedStartTime is provided: if identity cannot be read
  // (null/dead/unreadable) or startTime does not match, refuse to signal.
  let verifiedLeader: ProcessIdentity | null = capturedIdentity;
  if (hasExpectedStartTime) {
    const current = readProcessIdentity(pid);
    if (!current || !verifyProcessIdentity(capturedIdentity!, current)) {
      return () => {};
    }
    verifiedLeader = current;
  }

  if (process.platform === 'win32') {
    // CIM can be unavailable or time out on a remote node. A missing snapshot
    // must still fall back to taskkill so cancellation cannot strand a CLI tree.
    // Preserve the PID-reuse guard only when CIM returned a live identity that
    // demonstrably belongs to another process.
    if (verifiedLeader && isZombieState(verifiedLeader.state)) {
      return () => {};
    }
    const current = readProcessIdentity(pid);
    if (verifiedLeader && current && !verifyProcessIdentity(verifiedLeader, current)) {
      return () => {};
    }
    execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, () => {
      // Best-effort cleanup
    });
    return () => {};
  }

  // Leader already exited before reapProcessTree() was invoked (`verifiedLeader === null`) and
  // neither `expectedStartTime` nor `envelopeId` was provided: never send blind `kill(-pid, SIGKILL)`
  // after `graceMs` (which could murder a recycled PID/PGID). Snapshot live group member identities
  // at entry and escalate strictly via `(memberPid, memberStartTime)` verification.
  if (!verifiedLeader) {
    if (!detached) return () => {};
    if (signalPosixTarget(-pid, 0) === 'esrch') return () => {};

    if (process.platform === 'darwin') {
      const { targets, exemptPids } = listEnvelopeMembers({ rootPgid: pid });
      if (exemptPids.length > 0) {
        if (targets.length === 0) return () => {};
        for (const ident of targets) signalPidVerified(ident, 'SIGTERM');
      } else if (signalPosixTarget(-pid, 'SIGTERM') === 'esrch' || targets.length === 0) {
        return () => {};
      }
      const timer = setTimeout(() => {
        for (const ident of targets) signalPidVerified(ident, 'SIGKILL');
      }, graceMs);
      timer.unref();
      return () => {
        clearTimeout(timer);
      };
    }

    let initialMembers: ProcessIdentity[] = [];
    try {
      initialMembers = readPosixProcessGroup(pid).filter(
        (m) => m.pid > 1 && m.pid !== process.pid && !isZombieState(m.state),
      );
    } catch {
      initialMembers = [];
    }
    if (signalPosixTarget(-pid, 'SIGTERM') === 'esrch' || initialMembers.length === 0) {
      return () => {};
    }
    const timer = setTimeout(() => {
      for (const member of initialMembers) {
        signalPidVerified(member, 'SIGKILL');
      }
    }, graceMs);
    timer.unref();
    return () => {
      clearTimeout(timer);
    };
  }

  let trackedDescendants: ProcessIdentity[] = [];

  // On macOS, inspect group members first to ensure LaunchServices desktop apps (and their helpers)
  // are never hit by `-pgid`.
  if (detached && process.platform === 'darwin') {
    const { targets, exemptPids } = listEnvelopeMembers({
      rootPid: pid,
      rootPgid: pid,
      rootIdentity: verifiedLeader,
      envelopeId: opts.envelopeId,
    });
    if (exemptPids.length > 0) {
      if (targets.length === 0) return () => {};
      for (const ident of targets) {
        signalPidVerified(ident, 'SIGTERM');
      }
      const timer = setTimeout(() => {
        for (const ident of targets) {
          signalPidVerified(ident, 'SIGKILL');
        }
      }, graceMs);
      timer.unref();
      return () => {
        clearTimeout(timer);
      };
    }
    trackedDescendants = targets.filter((t) => t.pid !== pid);
  } else if (detached && process.platform === 'linux') {
    trackedDescendants = collectLinuxDescendantIdentities(verifiedLeader);
  }

  const target = detached ? -pid : pid;
  const termRes = signalPosixTarget(target, 'SIGTERM');
  if (termRes === 'esrch') {
    if (detached) {
      const singleRes = signalPidVerified(verifiedLeader, 'SIGTERM');
      if (singleRes === 'exited' || singleRes === 'recycled') return () => {};
    } else {
      return () => {};
    }
  }

  const leaderSnapshot = verifiedLeader;
  const timer = setTimeout(() => {
    if (!detached) {
      signalPidVerified(leaderSnapshot, 'SIGKILL');
      return;
    }

    const groupAlive = signalPosixTarget(-pid, 0) === 'ok';
    const singleAlive = signalPosixTarget(pid, 0) === 'ok';
    if (!groupAlive && !singleAlive) return;

    const currentLeader = readProcessIdentity(pid);
    if (currentLeader) {
      if (currentLeader.startTime !== leaderSnapshot.startTime) {
        // PID was recycled to a different process during graceMs; refuse to signal `-pid` or `pid`.
        for (const member of trackedDescendants) {
          signalPidVerified(member, 'SIGKILL');
        }
        return;
      }
      // Leader PID (live or zombie) still holds `pid` with matching `startTime`, proving the
      // kernel never freed or recycled PGID `pid`.
      if (groupAlive) {
        signalPosixTarget(-pid, 'SIGKILL');
      }
      if (!isZombieState(currentLeader.state)) {
        signalPidVerified(leaderSnapshot, 'SIGKILL');
      }
      for (const member of trackedDescendants) {
        signalPidVerified(member, 'SIGKILL');
      }
      return;
    }

    // Leader exited and was reaped during `graceMs`: only signal `-pid` if at least one `t=0`
    // descendant is still verified alive in PGID `pid` (proving PGID `pid` was never freed).
    let groupVerifiedByLiveMember = false;
    for (const member of trackedDescendants) {
      const liveMember = readProcessIdentity(member.pid);
      if (verifyProcessIdentity(member, liveMember) && liveMember?.pgid === pid) {
        groupVerifiedByLiveMember = true;
        break;
      }
    }
    if (groupVerifiedByLiveMember && signalPosixTarget(-pid, 0) === 'ok') {
      signalPosixTarget(-pid, 'SIGKILL');
    }
    for (const member of trackedDescendants) {
      signalPidVerified(member, 'SIGKILL');
    }
  }, graceMs);
  timer.unref();

  return () => {
    clearTimeout(timer);
  };
}

/**
 * Sweeps any surviving background children in a detached process group after the leader exits.
 * Must be attached to the child `exit` event (NOT `close`, which can deadlock when grandchildren
 * inherit stdout/stderr pipes). Follows `(pid, startTime)` + Raft ESRCH guards: sends SIGTERM
 * first and escalates to SIGKILL only for verified survivors after `graceMs`.
 */
export function reapExitedProcessGroup(
  pgid: number | undefined,
  opts: {
    graceMs?: number;
    envelopeId?: string;
    drainTimeoutMs?: number;
    expectedStartTime?: string;
    platform?: NodeJS.Platform;
  } = {},
): void {
  if (!pgid || !Number.isInteger(pgid) || pgid <= 0) return;
  const plat = opts.platform ?? process.platform;
  const hasExpectedStartTime = typeof opts.expectedStartTime === 'string' && opts.expectedStartTime.length > 0;

  if (opts.envelopeId) {
    void sweepProcessEnvelopeFallback({
      envelopeId: opts.envelopeId,
      platform: plat,
      // Windows retains ParentProcessId after exit but has no POSIX process groups.
      rootPid: plat === 'win32' ? pgid : undefined,
      rootPgid: pgid,
      ...(hasExpectedStartTime ? { rootIdentity: { pid: pgid, startTime: opts.expectedStartTime! } } : {}),
      graceMs: Math.max(50, opts.graceMs ?? 500),
      drainTimeoutMs: opts.drainTimeoutMs ?? 2_000,
      reason: 'child-exit',
    });
    return;
  }

  if (plat === 'win32') {
    if (hasExpectedStartTime) {
      const current = readProcessIdentity(pgid);
      if (!current || !verifyProcessIdentity({ pid: pgid, startTime: opts.expectedStartTime! }, current)) {
        return;
      }
    }
    execFile('taskkill', ['/PID', String(pgid), '/T', '/F'], { windowsHide: true }, () => {
      // Best-effort cleanup
    });
    return;
  }

  // Probe the process group first; if no surviving grandchildren exist, return immediately.
  if (signalPosixTarget(-pgid, 0) === 'esrch') return;

  const initialLeader = readProcessIdentity(pgid);
  if (
    hasExpectedStartTime &&
    initialLeader &&
    !isZombieState(initialLeader.state) &&
    initialLeader.startTime !== opts.expectedStartTime!
  ) {
    return;
  }
  const initial = listEnvelopeMembers({ rootPgid: pgid });
  const graceMs = Math.max(50, opts.graceMs ?? 500);

  const escalateToSigkill = (hadExempt: boolean): void => {
    const currentLeader = readProcessIdentity(pgid);
    const pgidRecycled = Boolean(
      currentLeader &&
        !isZombieState(currentLeader.state) &&
        ((hasExpectedStartTime && currentLeader.startTime !== opts.expectedStartTime!) ||
          !initialLeader ||
          currentLeader.startTime !== initialLeader.startTime),
    );
    const fresh = pgidRecycled ? { targets: [], exemptPids: [] } : listEnvelopeMembers({ rootPgid: pgid });
    const exemptSet = new Set<number>([...initial.exemptPids, ...fresh.exemptPids]);
    const hasExempt = hadExempt || exemptSet.size > 0;

    const mergedByPid = new Map<number, ProcessIdentity>();
    for (const ident of initial.targets) {
      if (!exemptSet.has(ident.pid)) {
        mergedByPid.set(ident.pid, ident);
      }
    }
    if (!pgidRecycled) {
      for (const ident of fresh.targets) {
        if (!exemptSet.has(ident.pid) && !mergedByPid.has(ident.pid)) {
          mergedByPid.set(ident.pid, ident);
        }
      }
    }

    if (!hasExempt && !pgidRecycled && signalPosixTarget(-pgid, 0) === 'ok') {
      signalPosixTarget(-pgid, 'SIGKILL');
    }

    for (const ident of mergedByPid.values()) {
      signalPidVerified(ident, 'SIGKILL');
    }
  };

  // Never fall through to kill(-pgid) when ANY exempt LaunchServices app (or helper) is in the group!
  if (initial.exemptPids.length > 0) {
    if (initial.targets.length === 0) return;
    for (const ident of initial.targets) {
      signalPidVerified(ident, 'SIGTERM');
    }
    const timer = setTimeout(() => {
      escalateToSigkill(true);
    }, graceMs);
    timer.unref();
    return;
  }

  const termRes = signalPosixTarget(-pgid, 'SIGTERM');
  if (termRes === 'esrch') return;

  const timer = setTimeout(() => {
    escalateToSigkill(false);
  }, graceMs);
  timer.unref();
}
