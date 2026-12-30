import path from 'node:path';
import { isPathWithinOrEqual } from '../../../platform/src/index.ts';
import { sanitizeOutboundText, type TurnTelemetry } from '../../../node/src/index.ts';
import {
  MAX_PERSISTED_REMOTE_STEPS,
  MAX_PERSISTED_REMOTE_STEPS_BYTES,
  MAX_PROGRESS_BATCH_EVENTS,
  MAX_REMOTE_STEP_OUTPUT_CHARS,
  MAX_REMOTE_TRACE_DETAIL_CHARS,
  MAX_REMOTE_TRACE_TEXT_CHARS,
  PROGRESS_THROTTLE_MS,
  UNSAFE_REL_SEGMENT_RE,
  type ParentReport,
  type PersistedRemoteTurnStep,
  type RemoteCasTurnHooks,
  type RemoteTraceEvent,
} from './types.ts';

// Remote drivers expose tool results, not the local runner's inbox. Only
// classify a successful direct shell command, never a search pattern or output.
export function remoteParentReport(raw: string, toolName: string | undefined): ParentReport | undefined {
  if (toolName && !/^(?:bash|sh|shell|powershell|command_execution|exec_command|run_command|run_shell_command)$/i.test(toolName)) return;
  // Trace details may be truncated before the closing delimiter. Markdown in
  // the body is data, even when it includes shell operators or literal flags.
  const command = raw.trim().replace(/<<-?[ \t]*(['"]?)[A-Za-z_][A-Za-z0-9_]*\1[ \t]*\r?\n[\s\S]*$/, '').trim();
  if (/[;&|\r\n]/.test(command)) return;
  const match = /^(?:(?:env\s+)?[A-Za-z_][A-Za-z0-9_]*=(?:[^\s"']+|"[^"]*"|'[^']*')\s+)*ctx\s+(post|issue\s+say)\s+(.+)$/i.exec(command);
  if (!match) return;

  // Keep inline quoted messages together so their contents cannot supply flags.
  const args = match[2]!.match(/(?:[^\s"'\\]|\\.|"(?:[^"\\]|\\.)*"|'[^']*')+/g) ?? [];
  let toParent = false;
  let end = false;
  for (const [i, arg] of args.entries()) {
    if (arg === '--' || arg.startsWith('#')) break;
    if (/^(?:-h|--help|--when)(?:=|$)/.test(arg)) return;
    if (arg === '--end' || arg === '--end=true') end = true;
    if (arg === '--to' || arg.startsWith('--to=')) {
      const value = arg === '--to' ? args[i + 1] : arg.slice(5);
      toParent ||= Boolean(value?.replace(/^(['"])(.*)\1$/, '$2').split(',').some((id) => id.trim() === 'parent'));
    }
  }
  if (!toParent) return;
  return end && match[1] === 'post' ? 'end' : 'report';
}

export function normalizeRemoteWorkspacePathsInText(
  raw: string,
  workspacePrefixes: readonly string[],
): string {
  let out = raw;
  for (const prefix of workspacePrefixes) {
    if (!prefix) continue;
    const slashPrefix = prefix.replaceAll('\\', '/');
    const candidates = slashPrefix === prefix ? [prefix] : [prefix, slashPrefix];
    for (const cand of candidates) {
      if (!out.includes(cand)) continue;
      out = out.replaceAll(`${cand}/`, '').replaceAll(`${cand}\\`, '').replaceAll(cand, '.');
    }
  }
  return out;
}

export function normalizeRemoteStepCwd(
  rawCwd: string | undefined,
  workspaceDir: string,
  realWorkspaceDir: string,
): string | undefined {
  if (typeof rawCwd !== 'string') return undefined;
  const trimmed = rawCwd.trim();
  if (!trimmed) return undefined;
  if (trimmed === '.' || trimmed === './') return '.';
  if (!path.isAbsolute(trimmed)) {
    const cleanRel = trimmed.replaceAll('\\', '/').replace(/^\.\//, '').replace(/\/+$/, '');
    if (!cleanRel || cleanRel === '.') return '.';
    if (!UNSAFE_REL_SEGMENT_RE.test(cleanRel)) return cleanRel;
    return undefined;
  }
  const resolved = path.resolve(trimmed);
  for (const root of [realWorkspaceDir, workspaceDir]) {
    if (!root) continue;
    const resolvedRoot = path.resolve(root);
    if (resolved === resolvedRoot) return '.';
    if (isPathWithinOrEqual(resolved, resolvedRoot)) {
      const rel = path.relative(resolvedRoot, resolved).replaceAll('\\', '/');
      return rel || '.';
    }
  }
  return undefined;
}

export function formatTraceEventSummary(ev: RemoteTraceEvent): string | undefined {
  if (ev.kind === 'token' || ev.kind === 'thinking') {
    const text = ev.text?.trim();
    return text ? sanitizeOutboundText(text, 120) : undefined;
  }
  if (ev.kind === 'tool_start') {
    const label = ev.detail?.trim() || ev.toolName?.trim();
    return label ? sanitizeOutboundText(label, 120) : undefined;
  }
  if (ev.kind === 'tool_end') {
    const label = ev.toolName?.trim() || ev.text?.trim();
    return label ? sanitizeOutboundText(label, 120) : undefined;
  }
  if (ev.kind === 'tool_stdout') {
    const text = ev.text?.trim();
    return text ? sanitizeOutboundText(text, 120) : undefined;
  }
  return undefined;
}

export function createRemoteTurnStepCollector(): {
  record(ev: RemoteTraceEvent): void;
  getSteps(): PersistedRemoteTurnStep[];
} {
  const steps: PersistedRemoteTurnStep[] = [];
  const toolIndexByCallId = new Map<string, number>();
  let totalBytes = 0;

  const canGrow = (extraBytes: number): boolean =>
    totalBytes + extraBytes <= MAX_PERSISTED_REMOTE_STEPS_BYTES;

  const appendOutput = (step: PersistedRemoteTurnStep, chunk: string): void => {
    if (!chunk) return;
    const existing = step.output ?? '';
    if (existing.length >= MAX_REMOTE_STEP_OUTPUT_CHARS) return;
    const remaining = MAX_REMOTE_STEP_OUTPUT_CHARS - existing.length;
    const slice = chunk.length > remaining ? chunk.slice(0, remaining) : chunk;
    const bytes = Buffer.byteLength(slice, 'utf8');
    if (!canGrow(bytes)) return;
    step.output = existing ? `${existing}${slice}` : slice;
    totalBytes += bytes;
  };

  return {
    record(ev: RemoteTraceEvent): void {
      if (ev.kind === 'token') return;
      const ts = Number.isFinite(ev.ts) ? Math.floor(ev.ts!) : Date.now();
      if (ev.kind === 'thinking') {
        const text = ev.text ?? '';
        if (!text) return;
        const last = steps[steps.length - 1];
        if (last && last.kind === 'thinking' && (last.text?.length ?? 0) < MAX_REMOTE_STEP_OUTPUT_CHARS) {
          const remaining = MAX_REMOTE_STEP_OUTPUT_CHARS - (last.text?.length ?? 0);
          const slice = text.length > remaining ? text.slice(0, remaining) : text;
          const bytes = Buffer.byteLength(slice, 'utf8');
          if (canGrow(bytes)) {
            last.text = `${last.text ?? ''}${slice}`;
            last.endTs = ts;
            totalBytes += bytes;
          }
          return;
        }
        if (steps.length >= MAX_PERSISTED_REMOTE_STEPS) return;
        const bounded = text.slice(0, MAX_REMOTE_STEP_OUTPUT_CHARS);
        const bytes = Buffer.byteLength(bounded, 'utf8') + 64;
        if (!canGrow(bytes)) return;
        steps.push({ kind: 'thinking', text: bounded, status: 'done', ts, endTs: ts });
        totalBytes += bytes;
        return;
      }

      if (ev.kind === 'tool_start') {
        if (steps.length >= MAX_PERSISTED_REMOTE_STEPS) return;
        const toolName = (ev.toolName?.trim() || 'tool').slice(0, 64);
        const detail = ev.detail?.trim() ? ev.detail.trim().slice(0, MAX_REMOTE_TRACE_DETAIL_CHARS) : undefined;
        const callId = ev.callId?.trim() ? ev.callId.trim().slice(0, 128) : undefined;
        const cwd = ev.cwd?.trim() ? ev.cwd.trim().slice(0, 256) : undefined;
        const existingIdx = callId ? toolIndexByCallId.get(callId) : undefined;
        if (existingIdx !== undefined) {
          const existing = steps[existingIdx];
          if (existing && existing.kind === 'tool') {
            if (detail && !existing.detail) existing.detail = detail;
            if (cwd && !existing.cwd) existing.cwd = cwd;
          }
          return;
        }
        const bytes = Buffer.byteLength(toolName, 'utf8') + Buffer.byteLength(detail ?? '', 'utf8') + 128;
        if (!canGrow(bytes)) return;
        const step: PersistedRemoteTurnStep = {
          kind: 'tool',
          toolName,
          ...(detail ? { detail } : {}),
          ...(cwd ? { cwd } : {}),
          ...(callId ? { callId } : {}),
          status: 'running',
          ts,
        };
        const idx = steps.length;
        steps.push(step);
        if (callId) toolIndexByCallId.set(callId, idx);
        totalBytes += bytes;
        return;
      }

      if (ev.kind === 'tool_stdout') {
        const text = ev.text ?? '';
        if (!text) return;
        const callId = ev.callId?.trim();
        let target: PersistedRemoteTurnStep | undefined =
          callId !== undefined ? steps[toolIndexByCallId.get(callId) ?? -1] : undefined;
        if (!target) {
          for (let i = steps.length - 1; i >= 0; i -= 1) {
            if (steps[i]?.kind === 'tool') {
              target = steps[i];
              break;
            }
          }
        }
        if (target) appendOutput(target, text);
        return;
      }

      if (ev.kind === 'tool_end') {
        const callId = ev.callId?.trim();
        let target: PersistedRemoteTurnStep | undefined =
          callId !== undefined ? steps[toolIndexByCallId.get(callId) ?? -1] : undefined;
        if (!target) {
          for (let i = steps.length - 1; i >= 0; i -= 1) {
            const candidate = steps[i];
            if (candidate?.kind === 'tool' && candidate.status === 'running') {
              target = candidate;
              break;
            }
          }
        }
        if (!target && steps.length < MAX_PERSISTED_REMOTE_STEPS) {
          const toolName = (ev.toolName?.trim() || 'tool').slice(0, 64);
          const bytes = Buffer.byteLength(toolName, 'utf8') + 128;
          if (canGrow(bytes)) {
            target = {
              kind: 'tool',
              toolName,
              ...(ev.detail?.trim() ? { detail: ev.detail.trim().slice(0, MAX_REMOTE_TRACE_DETAIL_CHARS) } : {}),
              ...(ev.cwd?.trim() ? { cwd: ev.cwd.trim().slice(0, 256) } : {}),
              ...(callId ? { callId: callId.slice(0, 128) } : {}),
              status: 'done',
              ts,
            };
            const idx = steps.length;
            steps.push(target);
            if (callId) toolIndexByCallId.set(callId, idx);
            totalBytes += bytes;
          }
        }
        if (!target) return;
        if (ev.text) appendOutput(target, ev.text);
        if (typeof ev.exitCode === 'number' && Number.isFinite(ev.exitCode)) {
          target.exitCode = Math.trunc(ev.exitCode);
        }
        const failed = ev.isError === true || (target.exitCode !== undefined && target.exitCode !== 0);
        target.status = failed ? 'error' : 'done';
        target.endTs = ts;
      }
    },
    getSteps(): PersistedRemoteTurnStep[] {
      return steps.map((step) => ({
        ...step,
        status: step.status === 'running' ? 'done' : step.status,
      }));
    },
  };
}

export function sanitizeTraceEvent(
  rawEv: RemoteTraceEvent,
  fallbackTs: number,
  workspacePrefixes: readonly string[],
  workspaceDir: string,
  realWorkspaceDir: string,
): RemoteTraceEvent {
  const evTs = Number.isFinite(rawEv.ts) ? Math.floor(rawEv.ts!) : fallbackTs;
  const normDetail = typeof rawEv.detail === 'string' && rawEv.detail.trim()
    ? sanitizeOutboundText(
        normalizeRemoteWorkspacePathsInText(rawEv.detail.trim(), workspacePrefixes),
        MAX_REMOTE_TRACE_DETAIL_CHARS,
      )
    : undefined;
  const normText = typeof rawEv.text === 'string' && rawEv.text.length > 0
    ? sanitizeOutboundText(
        normalizeRemoteWorkspacePathsInText(rawEv.text, workspacePrefixes),
        MAX_REMOTE_TRACE_TEXT_CHARS,
      )
    : undefined;
  const normCwd = normalizeRemoteStepCwd(rawEv.cwd, workspaceDir, realWorkspaceDir);
  return {
    kind: rawEv.kind,
    ...(rawEv.toolName?.trim() ? { toolName: rawEv.toolName.trim().slice(0, 64) } : {}),
    ...(rawEv.callId?.trim() ? { callId: rawEv.callId.trim().slice(0, 128) } : {}),
    ...(normDetail ? { detail: normDetail } : {}),
    ...(normText ? { text: normText } : {}),
    ...(normCwd ? { cwd: normCwd } : {}),
    ...(typeof rawEv.exitCode === 'number' && Number.isFinite(rawEv.exitCode)
      ? { exitCode: Math.trunc(rawEv.exitCode) }
      : {}),
    ...(rawEv.isError === true ? { isError: true } : {}),
    ts: evTs,
  };
}

export function createProgressStreamForwarder(input: {
  hooks?: RemoteCasTurnHooks;
  now: () => number;
  workspacePrefixes: readonly string[];
}) {
  const { hooks, now, workspacePrefixes } = input;
  const pendingTraceEvents: RemoteTraceEvent[] = [];
  let pendingTelemetry: TurnTelemetry | undefined;
  let progressFlushTimer: ReturnType<typeof setTimeout> | null = null;
  let lastProgressAt = 0;

  const clearProgressTimer = (): void => {
    if (progressFlushTimer !== null) {
      clearTimeout(progressFlushTimer);
      progressFlushTimer = null;
    }
  };

  const enqueueTraceEvent = (ev: RemoteTraceEvent): void => {
    const last = pendingTraceEvents[pendingTraceEvents.length - 1];
    if (
      last &&
      last.kind === ev.kind &&
      (ev.kind === 'token' || ev.kind === 'thinking' || (ev.kind === 'tool_stdout' && last.callId === ev.callId))
    ) {
      const merged = `${last.text ?? ''}${ev.text ?? ''}`;
      if (merged.length <= MAX_REMOTE_TRACE_TEXT_CHARS) {
        pendingTraceEvents[pendingTraceEvents.length - 1] = {
          ...last,
          text: merged,
          ts: ev.ts ?? last.ts,
        };
        return;
      }
    }
    pendingTraceEvents.push(ev);
  };

  const flushProgressEvents = (fallbackText?: string): void => {
    clearProgressTimer();
    const telemetryToSend = pendingTelemetry;
    pendingTelemetry = undefined;
    if (pendingTraceEvents.length === 0) {
      if ((fallbackText || telemetryToSend) && (hooks?.isConnected?.() ?? true)) {
        lastProgressAt = now();
        hooks?.onProgress?.(
          'streaming',
          fallbackText ? sanitizeOutboundText(fallbackText, 120) : undefined,
          undefined,
          telemetryToSend,
        );
      }
      return;
    }
    if (!(hooks?.isConnected?.() ?? true)) {
      pendingTraceEvents.length = 0;
      return;
    }
    const batch = pendingTraceEvents.splice(0, MAX_PROGRESS_BATCH_EVENTS);
    let summary: string | undefined;
    for (let i = batch.length - 1; i >= 0; i -= 1) {
      summary = formatTraceEventSummary(batch[i]!);
      if (summary) break;
    }
    if (!summary && fallbackText) {
      summary = sanitizeOutboundText(fallbackText, 120);
    }
    lastProgressAt = now();
    hooks?.onProgress?.('streaming', summary, batch, telemetryToSend);
    if (pendingTraceEvents.length > 0) {
      progressFlushTimer = setTimeout(() => flushProgressEvents(), PROGRESS_THROTTLE_MS);
      progressFlushTimer.unref?.();
    }
  };

  return {
    recordTelemetry(telemetry: TurnTelemetry | undefined): void {
      if (telemetry?.usage?.contextTokens) {
        pendingTelemetry = telemetry;
      }
    },
    enqueueTraceEvent,
    scheduleOrFlushTraceBatch(ts: number, fallbackText?: string): void {
      if (pendingTraceEvents.length >= MAX_PROGRESS_BATCH_EVENTS || ts - lastProgressAt >= PROGRESS_THROTTLE_MS) {
        flushProgressEvents(fallbackText);
      } else if (progressFlushTimer === null) {
        const waitMs = Math.max(1, PROGRESS_THROTTLE_MS - (ts - lastProgressAt));
        progressFlushTimer = setTimeout(() => flushProgressEvents(), waitMs);
        progressFlushTimer.unref?.();
      }
    },
    forwardFallbackDelta(ts: number, text?: string): void {
      if (!text && !pendingTelemetry) return;
      if (ts - lastProgressAt >= PROGRESS_THROTTLE_MS && (hooks?.isConnected?.() ?? true)) {
        const telemetryToSend = pendingTelemetry;
        pendingTelemetry = undefined;
        lastProgressAt = ts;
        const normalizedSummary = text
          ? sanitizeOutboundText(normalizeRemoteWorkspacePathsInText(text, workspacePrefixes), 120)
          : undefined;
        hooks?.onProgress?.('streaming', normalizedSummary, undefined, telemetryToSend);
      } else if (pendingTelemetry && progressFlushTimer === null) {
        const waitMs = Math.max(1, PROGRESS_THROTTLE_MS - (ts - lastProgressAt));
        progressFlushTimer = setTimeout(() => flushProgressEvents(), waitMs);
        progressFlushTimer.unref?.();
      }
    },
    flushAll(): void {
      while (pendingTraceEvents.length > 0 || pendingTelemetry) {
        flushProgressEvents();
      }
    },
    dispose: clearProgressTimer,
  };
}
