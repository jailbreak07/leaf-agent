// Layered monotonic-hrtime turn timeout watchdog.
// Tracks initial setup/first-progress timeout, admission-queue bounds, silent
// model/tool windows, CPU-idle stalled child trees, and a non-renewable hard cap.

import {
  DEFAULT_ADMISSION_QUEUE_TIMEOUT_MS,
  summarizeTimeoutInput,
  type TurnTimeoutPolicy,
} from './policy.ts';

function monotonicNowMs(): number {
  return Number(process.hrtime.bigint() / 1_000_000n);
}

export type TurnWatchdogTimeoutReason =
  | 'turn_timeout:setup_no_output'
  | 'turn_timeout:admission_queue_timeout'
  | 'turn_timeout:no_output'
  | 'turn_timeout:hard_limit';

interface ToolActivity {
  descendants: number | null;
  cpuAdvanced: boolean;
  cpuIdleMs?: number;
  quietMs: number;
}

export interface TurnTimeoutSnapshot {
  toolActivity?: ToolActivity;
  reason: TurnWatchdogTimeoutReason;
  thresholdMs: number;
  capturedAtMs: number;
  lastRawFrameAtMs: number | null;
  noFrameMs: number;
  lastProgressAtMs: number | null;
  activeTools: Array<{ callId: string; toolName: string; inputSummary: string; startedAtMs: number }>;
}

export interface TurnWatchdogHandle {
  readonly stalledToolTimeoutMs?: number;
  /** Diagnostic events never refresh any timeout or mark progress. */
  onRuntimeEvent?(kind: string, driver?: string): void;
  postEndSnapshot?(): Record<string, unknown>;
  onActivity(opts?: {
    setupOnly?: boolean;
    nonFrame?: boolean;
    admissionQueued?: boolean;
    admissionAcquired?: boolean;
  }): void;
  onToolActivity?(sample: ToolActivity): void;
  onToolStart(key: string, toolName?: string, detail?: string): void;
  onToolEnd(key: string): void;
  notifySystemWake?(sleptMs?: number): void;
  resetSetup?(): void;
  activeToolCount(): number;
  getTimedOutReason(): string | null;
  dispose(): void;
}

export function createTurnWatchdog(
  policy: TurnTimeoutPolicy,
  onTimeout: (reason: TurnWatchdogTimeoutReason, snapshot: TurnTimeoutSnapshot) => void,
  opts: {
    checkIntervalMs?: number;
    standbyClock?: { nowMs: () => number; cpuMs: () => number };
    onSilentTool?: (sample: ToolActivity) => void;
    onToolStarted?: () => void;
  } = {},
): TurnWatchdogHandle & { notifySystemWake(sleptMs?: number): void } {
  const intervalMs = Math.max(25, Math.min(5_000, opts.checkIntervalMs ?? 1_000));
  const nowMs = opts.standbyClock?.nowMs ?? monotonicNowMs;
  const cpuMs = opts.standbyClock?.cpuMs ?? (process.platform === 'win32'
    ? () => {
        const { user, system } = process.cpuUsage();
        return (user + system) / 1_000;
      }
    : undefined);
  const startMs = nowMs();
  let sampledAt = startMs;
  let sampledCpu = cpuMs?.() ?? 0;
  let suspendedOffsetMs = 0;

  // Windows QPC advances in standby. The first callback after resume can be
  // an activity event or the hard deadline, before the next interval tick.
  function activeNow(heartbeat = false, sleptMs?: number): number {
    const raw = nowMs();
    const gap = raw - sampledAt;
    if (heartbeat || (cpuMs && gap > intervalMs + 15_000)) {
      const cpu = cpuMs?.() ?? 0;
      if (sleptMs !== undefined && Number.isFinite(sleptMs)) {
        // Credit only the unsampled portion, even if a timer already handled this wake.
        suspendedOffsetMs += Math.max(0, Math.min(gap, sleptMs));
      } else if (cpuMs && gap - intervalMs > 15_000 && cpu - sampledCpu < intervalMs) {
        // Preserve the normal tick and count CPU-bound event-loop stalls in full.
        suspendedOffsetMs += gap - intervalMs;
      }
      sampledAt = raw;
      sampledCpu = cpu;
    }
    return raw - suspendedOffsetMs;
  }

  let setupStartedAtMs = startMs;
  let lastActivityMs = startMs;
  let hasProgress = false;
  let inAdmissionQueue = false;
  let admissionQueuedSinceMs: number | null = null;
  let timedOutReason: TurnWatchdogTimeoutReason | null = null;
  let disposed = false;
  const activeTools = new Map<string, TurnTimeoutSnapshot['activeTools'][number]>();
  let toolActivity: ToolActivity | undefined;
  let observationStartedAtMs = Date.now();
  let lastRawFrameAtMs: number | null = null;
  let lastProgressAtMs: number | null = null;
  let lastEventKind: string | null = null;
  let lastEventAtMs: number | null = null;
  let runtimeDriver: string | undefined;
  let promptSettled: boolean | null = null;
  let turnEnded = false;
  let processExited = false;

  const timeout = (reason: TurnWatchdogTimeoutReason, thresholdMs: number): void => {
    timedOutReason = reason;
    const capturedAtMs = Date.now();
    onTimeout(reason, {
      reason,
      thresholdMs,
      capturedAtMs,
      lastRawFrameAtMs,
      lastProgressAtMs,
      noFrameMs: Math.max(0, capturedAtMs - (lastRawFrameAtMs ?? observationStartedAtMs)),
      activeTools: [...activeTools.values()],
      ...(toolActivity ? { toolActivity } : {}),
    });
  };

  const hasValidSetupTimeout =
    typeof policy.setupTimeoutMs === 'number' &&
    Number.isFinite(policy.setupTimeoutMs) &&
    policy.setupTimeoutMs > 0;
  const rawAdmissionQueueTimeoutMs = policy.admissionQueueTimeoutMs ?? DEFAULT_ADMISSION_QUEUE_TIMEOUT_MS;
  const effectiveAdmissionQueueTimeoutMs = Math.min(policy.hardTurnTimeoutMs, rawAdmissionQueueTimeoutMs);
  const hasValidAdmissionQueueTimeout =
    typeof effectiveAdmissionQueueTimeoutMs === 'number' &&
    Number.isFinite(effectiveAdmissionQueueTimeoutMs) &&
    effectiveAdmissionQueueTimeoutMs > 0;
  const hasValidIdleTimeout =
    typeof policy.idleNoOutputTimeoutMs === 'number' &&
    Number.isFinite(policy.idleNoOutputTimeoutMs) &&
    policy.idleNoOutputTimeoutMs > 0;

  const timer = setInterval(() => {
    if (disposed || timedOutReason) return;
    const now = activeNow(true);
    if (now - startMs >= policy.hardTurnTimeoutMs) {
      timeout('turn_timeout:hard_limit', policy.hardTurnTimeoutMs);
      return;
    }
    if (
      !hasProgress &&
      activeTools.size === 0 &&
      inAdmissionQueue &&
      admissionQueuedSinceMs !== null &&
      hasValidAdmissionQueueTimeout &&
      now - admissionQueuedSinceMs >= effectiveAdmissionQueueTimeoutMs
    ) {
      timeout('turn_timeout:admission_queue_timeout', effectiveAdmissionQueueTimeoutMs);
      return;
    }
    if (!hasProgress && activeTools.size === 0 && hasValidSetupTimeout) {
      const setupTighterThanIdle = !hasValidIdleTimeout || policy.setupTimeoutMs < policy.idleNoOutputTimeoutMs;
      if (setupTighterThanIdle && now - setupStartedAtMs >= policy.setupTimeoutMs) {
        timeout('turn_timeout:setup_no_output', policy.setupTimeoutMs);
        return;
      }
    }
    const idleLimit = activeTools.size > 0 ? policy.activeToolGraceMs : policy.idleNoOutputTimeoutMs;
    if (now - lastActivityMs >= idleLimit) {
      timeout('turn_timeout:no_output', idleLimit);
    }
  }, intervalMs);
  timer.unref();

  // The inner executor receives the same duration. Capture in-flight calls before
  // its own timer unwinds them, even if the polling interval straddles the deadline.
  let deadline: ReturnType<typeof setTimeout> | undefined;
  function checkDeadline(): void {
    if (disposed || timedOutReason) return;
    const remaining = policy.hardTurnTimeoutMs - (activeNow(true) - startMs);
    if (remaining <= 0) {
      timeout('turn_timeout:hard_limit', policy.hardTurnTimeoutMs);
    } else {
      deadline = setTimeout(checkDeadline, remaining).unref();
    }
  }
  if (policy.hardTurnTimeoutMs > 0 && policy.hardTurnTimeoutMs <= 2_147_483_647) {
    deadline = setTimeout(checkDeadline, policy.hardTurnTimeoutMs).unref();
  }

  return {
    notifySystemWake(sleptMs) {
      if (!disposed && !timedOutReason) activeNow(true, sleptMs);
    },
    stalledToolTimeoutMs: policy.stalledToolTimeoutMs,
    onRuntimeEvent(kind, driver): void {
      if (disposed) return;
      if (kind === 'prompt_pending') {
        runtimeDriver = driver;
        promptSettled = false;
        turnEnded = false;
        processExited = false;
      }
      if (kind === 'prompt_settled') promptSettled = true;
      if (kind === 'turn_ended') turnEnded = true;
      if (kind === 'process_exited') processExited = true;
      lastEventKind = kind;
      lastEventAtMs = Date.now();
    },
    postEndSnapshot() {
      return {
        ...(runtimeDriver ? { driver: runtimeDriver } : {}),
        promptSettled,
        turnEnded,
        processExited,
        lastEventKind,
        lastEventAgeMs: lastEventAtMs === null ? null : Math.max(0, Date.now() - lastEventAtMs),
        lastRawFrameAtMs,
        lastProgressAtMs,
        inFlightTools: activeTools.size,
        toolStartedAtMs: Array.from(activeTools.values(), (t) => t.startedAtMs),
        ...(toolActivity ? { toolActivity } : {}),
      };
    },
    onToolActivity({ descendants, cpuAdvanced, cpuIdleMs, quietMs }): void {
      if (disposed || timedOutReason || !activeTools.size) return;
      // Process existence alone cannot distinguish a sleeping/deadlocked child.
      // CPU movement is an idle heartbeat only, never a frame or a deadline reset.
      const now = activeNow();
      const changed =
        !toolActivity ||
        toolActivity.cpuAdvanced !== cpuAdvanced ||
        Boolean(toolActivity.descendants) !== Boolean(descendants);
      toolActivity = {
        descendants,
        cpuAdvanced,
        quietMs,
        ...(cpuIdleMs !== undefined ? { cpuIdleMs } : {}),
      };
      if (changed) opts.onSilentTool?.(toolActivity);
      // Only act on a fresh comparison. A stale sample cannot expire a busy
      // process between polls, and other stream activity still buys a full window.
      const limit = policy.stalledToolTimeoutMs;
      if (
        limit !== undefined &&
        limit > 0 &&
        !cpuAdvanced &&
        descendants !== null &&
        descendants > 0 &&
        cpuIdleMs !== undefined &&
        cpuIdleMs >= limit &&
        now - lastActivityMs >= limit
      ) {
        if (now - startMs >= policy.hardTurnTimeoutMs) {
          timeout('turn_timeout:hard_limit', policy.hardTurnTimeoutMs);
        } else {
          timeout('turn_timeout:no_output', limit);
        }
      }
    },
    onActivity(activityOpts): void {
      const receivedAt = Date.now();
      const now = activeNow();
      if (!activityOpts?.nonFrame) lastRawFrameAtMs = receivedAt;
      lastActivityMs = now;
      if (activityOpts?.admissionQueued) {
        if (!hasProgress) {
          if (admissionQueuedSinceMs === null) admissionQueuedSinceMs = now;
          inAdmissionQueue = true;
          if (!hasValidAdmissionQueueTimeout || now - admissionQueuedSinceMs < effectiveAdmissionQueueTimeoutMs) {
            setupStartedAtMs = now;
          }
        }
        return;
      }
      if (activityOpts?.admissionAcquired) {
        if (!hasProgress) {
          inAdmissionQueue = false;
          setupStartedAtMs = now;
        }
        return;
      }
      if (!activityOpts?.setupOnly) {
        inAdmissionQueue = false;
        lastProgressAtMs = receivedAt;
        hasProgress = true;
      }
    },
    onToolStart(key, toolName = 'tool', detail): void {
      lastActivityMs = activeNow();
      inAdmissionQueue = false;
      hasProgress = true;
      toolActivity = undefined;
      if (!disposed && !timedOutReason && !activeTools.has(key)) opts.onToolStarted?.();
      activeTools.set(key, {
        callId: key,
        toolName,
        inputSummary: summarizeTimeoutInput(detail),
        startedAtMs: Date.now(),
      });
    },
    onToolEnd(key: string): void {
      lastActivityMs = activeNow();
      inAdmissionQueue = false;
      hasProgress = true;
      toolActivity = undefined;
      activeTools.delete(key);
    },
    resetSetup(): void {
      const now = activeNow();
      observationStartedAtMs = Date.now();
      lastRawFrameAtMs = null;
      lastProgressAtMs = null;
      toolActivity = undefined;
      setupStartedAtMs = now;
      lastActivityMs = now;
      inAdmissionQueue = false;
      admissionQueuedSinceMs = null;
      hasProgress = false;
    },
    activeToolCount(): number {
      return activeTools.size;
    },
    getTimedOutReason(): string | null {
      return timedOutReason;
    },
    dispose(): void {
      disposed = true;
      clearInterval(timer);
      clearTimeout(deadline);
    },
  };
}
