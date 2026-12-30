import {
  isZombieState,
  readProcessIdentity,
  reapExitedProcessGroup,
  reapProcessTree,
  verifyProcessIdentity,
} from '../../../../platform/src/index.ts';

export interface HomeCleanupProcessTarget {
  readonly pid?: number;
  readonly pgid?: number;
  readonly startTime?: string;
  readonly envelopeId?: string;
  readonly detached?: boolean;
  readonly exited?: boolean;
  readonly graceMs?: number;
}

export interface AttachedHomeProcessState {
  readonly target: HomeCleanupProcessTarget;
  readonly resolvedPid: number | undefined;
  readonly capturedStartTime: string | undefined;
  readonly leaderExitedAtAttach: boolean;
}

function normalizeOptionalToken(raw: string | undefined): string | undefined {
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  return trimmed.length > 0 ? trimmed : undefined;
}

export function captureAttachedHomeProcess(target: HomeCleanupProcessTarget): AttachedHomeProcessState {
  const resolvedPid = target.pid ?? target.pgid;
  const explicitStart = normalizeOptionalToken(target.startTime);
  if (explicitStart) {
    return {
      target,
      resolvedPid,
      capturedStartTime: explicitStart,
      leaderExitedAtAttach: false,
    };
  }
  if (!target.exited && resolvedPid && Number.isInteger(resolvedPid) && resolvedPid > 0) {
    const live = readProcessIdentity(resolvedPid);
    return {
      target,
      resolvedPid,
      capturedStartTime: live?.startTime,
      leaderExitedAtAttach: live === null,
    };
  }
  return {
    target,
    resolvedPid,
    capturedStartTime: undefined,
    leaderExitedAtAttach: Boolean(target.exited),
  };
}

export function mergeCleanupProcessTarget(
  overrideTarget: HomeCleanupProcessTarget | undefined,
  attached: AttachedHomeProcessState | null,
): AttachedHomeProcessState | null {
  if (!overrideTarget) return attached;
  const resolvedPid = overrideTarget.pid ?? overrideTarget.pgid;
  const explicitStart = normalizeOptionalToken(overrideTarget.startTime);
  const explicitEnv = normalizeOptionalToken(overrideTarget.envelopeId);
  const samePidAsAttached = Boolean(
    attached && resolvedPid !== undefined && attached.resolvedPid === resolvedPid,
  );
  const mergedTarget: HomeCleanupProcessTarget = {
    ...overrideTarget,
    ...(explicitEnv
      ? { envelopeId: explicitEnv }
      : samePidAsAttached && attached?.target.envelopeId
        ? { envelopeId: attached.target.envelopeId }
        : {}),
  };
  if (explicitStart) {
    return {
      target: mergedTarget,
      resolvedPid,
      capturedStartTime: explicitStart,
      leaderExitedAtAttach: false,
    };
  }
  if (samePidAsAttached && attached) {
    return {
      target: mergedTarget,
      resolvedPid,
      capturedStartTime: attached.capturedStartTime,
      leaderExitedAtAttach: attached.leaderExitedAtAttach,
    };
  }
  return {
    target: mergedTarget,
    resolvedPid,
    capturedStartTime: undefined,
    leaderExitedAtAttach: false,
  };
}

export function teardownAttachedProcess(state: AttachedHomeProcessState | null): void {
  if (!state) return;
  const { target, capturedStartTime, leaderExitedAtAttach } = state;
  const envelopeId = normalizeOptionalToken(target.envelopeId);

  if (target.exited) {
    const exitedTarget = target.pgid ?? (process.platform === 'win32' ? target.pid : undefined);
    if (!exitedTarget || !Number.isInteger(exitedTarget) || exitedTarget <= 0) return;
    if (envelopeId) {
      reapExitedProcessGroup(exitedTarget, {
        graceMs: target.graceMs,
        envelopeId,
        ...(capturedStartTime ? { expectedStartTime: capturedStartTime } : {}),
      });
      return;
    }
    const currentLeader = readProcessIdentity(exitedTarget);
    if (
      currentLeader &&
      !isZombieState(currentLeader.state) &&
      (leaderExitedAtAttach || (capturedStartTime && currentLeader.startTime !== capturedStartTime))
    ) {
      return;
    }
    if (process.platform === 'win32') {
      if (
        !capturedStartTime ||
        !currentLeader ||
        !verifyProcessIdentity({ pid: exitedTarget, startTime: capturedStartTime }, currentLeader)
      ) {
        return;
      }
    }
    reapExitedProcessGroup(exitedTarget, {
      graceMs: target.graceMs,
      ...(capturedStartTime ? { expectedStartTime: capturedStartTime } : {}),
    });
    return;
  }

  const pid = target.pid ?? target.pgid;
  if (!pid || !Number.isInteger(pid) || pid <= 0) return;
  const detached = target.detached ?? process.platform !== 'win32';
  const graceMs = target.graceMs ?? 500;

  if (envelopeId) {
    if (leaderExitedAtAttach) {
      reapExitedProcessGroup(pid, { graceMs, envelopeId });
    } else {
      reapProcessTree(pid, {
        graceMs,
        detached,
        envelopeId,
        ...(capturedStartTime ? { expectedStartTime: capturedStartTime } : {}),
      });
    }
    return;
  }

  const current = readProcessIdentity(pid);
  if (leaderExitedAtAttach) {
    // Leader had already exited when attachProcess() ran: any live process at `pid` now is recycled.
    if (current !== null) return;
    if (detached && process.platform !== 'win32') {
      reapExitedProcessGroup(pid, { graceMs });
    }
    return;
  }

  if (capturedStartTime) {
    if (current && current.startTime !== capturedStartTime) {
      // PID wrapped around to an unrelated process; refuse to send SIGTERM or SIGKILL.
      return;
    }
    if (!current) {
      if (detached && process.platform !== 'win32') {
        reapExitedProcessGroup(pid, { graceMs, expectedStartTime: capturedStartTime });
      }
      return;
    }
    reapProcessTree(pid, {
      graceMs,
      detached,
      expectedStartTime: capturedStartTime,
    });
    return;
  }

  if (process.platform === 'win32') {
    reapProcessTree(pid, { graceMs, detached: false });
    return;
  }
  reapProcessTree(pid, { graceMs, detached });
}
