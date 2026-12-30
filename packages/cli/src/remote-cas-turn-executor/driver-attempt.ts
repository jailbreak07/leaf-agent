import fs from 'node:fs';
import path from 'node:path';
import { createTurnWatchdog, resolveTurnTimeoutPolicy } from '../../../runner/src/index.ts';
import {
  captureGitWorkspaceBefore,
  snapshotWorkspace,
  type DiscoveryContext,
  type GitSyncManifest,
  type GitWorkspaceBeforeState,
  type RuntimeDriver,
  type TurnCapabilityMount,
  type TurnEffort,
  type TurnRequest,
  type TurnResultMetrics,
  type TurnTelemetry,
  type TurnUsage,
} from '../../../node/src/index.ts';
import { sanitizeRemoteSessionId } from '../remote-cas-workspace-manager.ts';
import {
  createProgressStreamForwarder,
  createRemoteTurnStepCollector,
  remoteParentReport,
  sanitizeTraceEvent,
} from './trace-stream.ts';
import {
  MAX_DELTA_BUFFER_BYTES,
  parseRemoteNonNegInt,
  type ParentReport,
  type PersistedRemoteTurnStep,
  type RemoteCasTurnHooks,
  type RemoteTraceEvent,
} from './types.ts';

export interface DriverAttemptResult {
  before: ReturnType<typeof snapshotWorkspace> | null;
  gitBefore: GitWorkspaceBeforeState | null;
  completedText: string;
  deltaChunks: string[];
  deltaTruncated: boolean;
  steps: PersistedRemoteTurnStep[];
  completedModel: string | undefined;
  observedSessionId: string | undefined;
  usage: TurnUsage | undefined;
  stepUsage: boolean;
  modelUsage: TurnResultMetrics['modelUsage'];
  latencyMs: number;
  errorCode: string | undefined;
  errorMessage: string | undefined;
}

export interface RunDriverAttemptInput {
  driver: RuntimeDriver;
  model: string | undefined;
  sandboxMode: NonNullable<TurnRequest['sandboxMode']>;
  capabilityMount: TurnCapabilityMount | undefined;
  prompt: string;
  effectiveEffort: TurnEffort | undefined;
  effectiveSubagents: boolean | undefined;
  resumeSessionId: string | undefined;
  workspaceDir: string;
  executionCwd: string;
  deliverablesDir: string | undefined;
  activeGitSync: GitSyncManifest | undefined;
  effectiveTimeoutMs: number;
  discoveryCtx: DiscoveryContext;
  env: NodeJS.ProcessEnv;
  now: () => number;
  hooks?: RemoteCasTurnHooks;
  signal: AbortSignal;
  execAbort: AbortController;
  isTimedOut: () => boolean;
  onWatchdogTimeout: (reason: string) => void;
  onDriverStart: (runtimeId: string, getPartialText: () => string) => void;
  onDriverStderr: (stderr: string) => void;
}

export async function runDriverAttempt(input: RunDriverAttemptInput): Promise<DriverAttemptResult> {
  const {
    driver,
    model,
    sandboxMode,
    capabilityMount,
    prompt,
    effectiveEffort,
    effectiveSubagents,
    resumeSessionId,
    workspaceDir,
    executionCwd,
    deliverablesDir,
    activeGitSync,
    effectiveTimeoutMs,
    discoveryCtx,
    env,
    now,
    hooks,
    signal,
    execAbort,
    isTimedOut,
    onWatchdogTimeout,
    onDriverStart,
    onDriverStderr,
  } = input;

  const turnReq: TurnRequest = {
    sandboxMode,
    ...(capabilityMount ? { capabilityMount } : {}),
    runtimeId: driver.id,
    prompt,
    ...(model ? { model } : {}),
    ...(effectiveEffort !== undefined ? { effort: effectiveEffort } : {}),
    ...(effectiveSubagents !== undefined ? { subagents: effectiveSubagents } : {}),
    ...(resumeSessionId ? { resumeSessionId } : {}),
    cwd: executionCwd,
    ...(deliverablesDir ? { deliverablesDir } : {}),
    timeoutMs: effectiveTimeoutMs,
  };

  let completedText = '';
  const deltaChunks: string[] = [];
  onDriverStart(driver.id, () => completedText || deltaChunks.join(''));
  let deltaBufferBytes = 0;
  let deltaTruncated = false;
  let completedModel = model;
  let observedSessionId: string | undefined;
  let usage: TurnUsage | undefined;
  let stepUsage = false;
  let modelUsage: TurnResultMetrics['modelUsage'];
  let latencyMs = 0;
  let errorCode: string | undefined;
  let errorMessage: string | undefined;

  let realWorkspaceDir = workspaceDir;
  try {
    realWorkspaceDir = fs.realpathSync.native(workspaceDir);
  } catch {
    realWorkspaceDir = path.resolve(workspaceDir);
  }
  const workspacePrefixes = [...new Set([realWorkspaceDir, path.resolve(workspaceDir), workspaceDir])]
    .filter((p) => Boolean(p))
    .sort((a, b) => b.length - a.length);

  const stepCollector = createRemoteTurnStepCollector();
  const progressForwarder = createProgressStreamForwarder({ hooks, now, workspacePrefixes });

  let parentReport: ParentReport | undefined;
  let reportIdleTimer: ReturnType<typeof setTimeout> | undefined;
  let reportReaped = false;
  const postEndReapMs = parseRemoteNonNegInt(env.LEAF_TURN_POST_END_REAP_MS, 60_000, 1);
  const postReportIdleReapMs = parseRemoteNonNegInt(env.LEAF_TURN_POST_REPORT_IDLE_REAP_MS, 300_000, 0);
  const pendingReports = new Map<string, ParentReport>();

  const watchdogPolicy = resolveTurnTimeoutPolicy(env, {
    hardTurnTimeoutMs: effectiveTimeoutMs,
    ...(effectiveEffort === 'persistent' ? { persistent: true } : {}),
  });
  const watchdog = createTurnWatchdog(
    watchdogPolicy,
    (reason) => {
      if (reportReaped || signal.aborted) return;
      onWatchdogTimeout(reason);
      if (!execAbort.signal.aborted) {
        execAbort.abort(reason);
      }
    },
    { checkIntervalMs: Math.min(1_000, Math.max(25, Math.floor(effectiveTimeoutMs / 4))) },
  );

  const driverAbort = new AbortController();
  const forwardExecAbort = (): void => {
    if (!driverAbort.signal.aborted) {
      driverAbort.abort(execAbort.signal.reason);
    }
  };
  if (execAbort.signal.aborted) {
    forwardExecAbort();
  } else {
    execAbort.signal.addEventListener('abort', forwardExecAbort, { once: true });
  }

  // Both kinds of report need a full quiet window after the last delta.
  // A successful --end takes precedence over any earlier ordinary report.
  const resetReportIdleTimer = (): void => {
    if (!parentReport) return;
    clearTimeout(reportIdleTimer);
    const terminal = parentReport === 'end';
    const delay = terminal ? postEndReapMs : postReportIdleReapMs;
    if (delay <= 0 || watchdog.activeToolCount() > 0 || driverAbort.signal.aborted) return;
    reportIdleTimer = setTimeout(() => {
      if (watchdog.activeToolCount() > 0 || driverAbort.signal.aborted || execAbort.signal.aborted || signal.aborted || isTimedOut()) return;
      reportReaped = true;
      driverAbort.abort(terminal ? 'remote_post_end_reap' : 'remote_post_report_idle_reap');
    }, delay);
    reportIdleTimer.unref?.();
  };

  const gitBefore: GitWorkspaceBeforeState | null = activeGitSync
    ? await captureGitWorkspaceBefore(workspaceDir, execAbort.signal, activeGitSync.checkoutEol)
    : null;
  const before = activeGitSync ? null : snapshotWorkspace(workspaceDir);

  try {
    for await (const ev of driver.execute(turnReq, driverAbort.signal, discoveryCtx)) {
      if (ev.type === 'started') {
        watchdog.onActivity({ setupOnly: true });
        const sid = sanitizeRemoteSessionId(ev.sessionId);
        if (sid) observedSessionId = sid;
      } else if (ev.type === 'delta') {
        watchdog.onActivity();
        const rawDeltaTelemetry = (ev as { telemetry?: TurnTelemetry }).telemetry;
        progressForwarder.recordTelemetry(rawDeltaTelemetry);
        if (!deltaTruncated && ev.text) {
          const chunkBytes = Buffer.byteLength(ev.text, 'utf8');
          const remaining = MAX_DELTA_BUFFER_BYTES - deltaBufferBytes;
          if (chunkBytes <= remaining) {
            deltaChunks.push(ev.text);
            deltaBufferBytes += chunkBytes;
          } else {
            if (remaining > 0) {
              deltaChunks.push(Buffer.from(ev.text, 'utf8').subarray(0, remaining).toString('utf8'));
              deltaBufferBytes = MAX_DELTA_BUFFER_BYTES;
            }
            deltaTruncated = true;
          }
        }
        const ts = now();
        const rawTraceEvents = (ev as { traceEvents?: readonly RemoteTraceEvent[] }).traceEvents;
        if (Array.isArray(rawTraceEvents) && rawTraceEvents.length > 0) {
          for (const rawTraceEv of rawTraceEvents) {
            const callKey = rawTraceEv.callId || rawTraceEv.toolName || 'tool';
            if (rawTraceEv.kind === 'tool_start') {
              const detail = rawTraceEv.detail ?? rawTraceEv.text;
              const report = detail && remoteParentReport(detail, rawTraceEv.toolName);
              if (report) pendingReports.set(callKey, report);
              else pendingReports.delete(callKey);
              watchdog.onToolStart(callKey, rawTraceEv.toolName, detail);
            } else if (rawTraceEv.kind === 'tool_end') {
              watchdog.onToolEnd(callKey);
              const succeeded = rawTraceEv.isError !== true &&
                (rawTraceEv.exitCode === 0 || (rawTraceEv.exitCode === undefined && rawTraceEv.isError === false));
              if (succeeded && parentReport !== 'end') {
                const report = rawTraceEv.detail
                  ? remoteParentReport(rawTraceEv.detail, rawTraceEv.toolName)
                  : pendingReports.get(callKey);
                if (report) parentReport = report;
              }
              pendingReports.delete(callKey);
            }
            const sanitizedEv = sanitizeTraceEvent(rawTraceEv, ts, workspacePrefixes, workspaceDir, realWorkspaceDir);
            stepCollector.record(sanitizedEv);
            progressForwarder.enqueueTraceEvent(sanitizedEv);
          }
          progressForwarder.scheduleOrFlushTraceBatch(ts, ev.text);
        } else {
          progressForwarder.forwardFallbackDelta(ts, ev.text);
        }
        resetReportIdleTimer();
      } else {
        completedModel = ev.model ?? completedModel;
        if (ev.usage) {
          usage = ev.usage;
          stepUsage = ev.type === 'error' && ev.stepUsage === true;
          modelUsage = ev.modelUsage;
        }
        if (ev.type === 'completed') {
          completedText = ev.text;
          const sid = sanitizeRemoteSessionId(ev.sessionId);
          if (sid) observedSessionId = sid;
          latencyMs = ev.latencyMs;
        } else {
          // Only suppress a cancellation caused by a report timer that
          // already fired. A late reap cannot erase an earlier failure.
          if (reportReaped && !signal.aborted && !isTimedOut() && (ev.code === 'CANCELLED' || ev.code === 'VERIFY_TIMEOUT')) continue;
          errorCode = ev.code;
          errorMessage = ev.message;
          onDriverStderr(ev.stderr || ev.message);
        }
      }
    }
    progressForwarder.flushAll();
  } finally {
    execAbort.signal.removeEventListener('abort', forwardExecAbort);
    progressForwarder.dispose();
    clearTimeout(reportIdleTimer);
    watchdog.dispose();
  }

  return {
    before,
    gitBefore,
    completedText,
    deltaChunks,
    deltaTruncated,
    steps: stepCollector.getSteps(),
    completedModel,
    observedSessionId,
    usage,
    stepUsage,
    modelUsage,
    latencyMs,
    errorCode,
    errorMessage,
  };
}
