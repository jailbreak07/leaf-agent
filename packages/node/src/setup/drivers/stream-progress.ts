// Real-time CLI stream progress extraction, trace-event sanitization/coalescing,
// and throttled delta delivery channel for remote CLI execution turns.

import type { RemoteTraceEvent, TurnTelemetry } from '../../protocol.ts';
import { redactSecrets } from '../../../../platform/src/index.ts';
import { isStaleRemoteSessionError, type CliStreamLineExtractor } from './cli-contracts.ts';
import { asRecord, extractLineStepTelemetry, extractNonEmptyString } from './output-metrics.ts';

export const CLI_STREAM_DELTA_THROTTLE_MS = 250;
export const CLI_STREAM_MAX_PENDING_BYTES = 64 * 1024;
export const CLI_STREAM_MAX_QUEUED_DELTAS = 64;

const CLI_STREAM_MAX_STDOUT_LINE_BYTES = 64 * 1024;
const CLI_STREAM_MAX_STDERR_LINE_BYTES = 16 * 1024;
export const TRACE_EVENT_MAX_TEXT_BYTES = 4_096;
const TRACE_EVENT_MAX_DETAIL_BYTES = 2_048;
const TRACE_EVENT_MAX_PENDING_EVENTS = 64;

export interface CliStreamProgressExtractor {
  push(stream: 'stdout' | 'stderr', chunk: string): void;
  flush(): void;
}

export interface ExtractedCliLine {
  readonly assistantText?: string;
  readonly events: RemoteTraceEvent[];
  readonly telemetry?: TurnTelemetry;
}

function truncateUtf8Head(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, 'utf8');
  if (buf.byteLength <= maxBytes) return text;
  let end = maxBytes;
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) {
    end -= 1;
  }
  return buf.subarray(0, end).toString('utf8');
}

export function sanitizeTraceText(raw: string, maxBytes: number): string {
  return truncateUtf8Head(redactSecrets(raw), maxBytes);
}

export function extractToolInputDetailAndCwd(
  rawInput: unknown,
): { detail?: string; cwd?: string } {
  if (typeof rawInput === 'string') {
    const trimmed = rawInput.trim();
    return trimmed ? { detail: sanitizeTraceText(trimmed, TRACE_EVENT_MAX_DETAIL_BYTES) } : {};
  }
  const obj = asRecord(rawInput);
  if (!obj) return {};
  const cwd = extractNonEmptyString(obj, ['cwd', 'workdir', 'Cwd', 'working_directory']);
  const primary =
    extractNonEmptyString(obj, [
      'CommandLine', 'command', 'commandLine', 'command_line', 'cmd',
      'file_path', 'filePath', 'path', 'Path', 'TargetFile', 'target_file',
      'pattern', 'query', 'url',
    ]);
  let detail = primary;
  if (!detail) {
    try {
      const serialized = JSON.stringify(obj);
      if (serialized && serialized !== '{}') detail = serialized;
    } catch { /* ignore */ }
  }
  return {
    ...(detail ? { detail: sanitizeTraceText(detail, TRACE_EVENT_MAX_DETAIL_BYTES) } : {}),
    ...(cwd && !cwd.includes('\0') ? { cwd: cwd.slice(0, 1_024) } : {}),
  };
}

function extractToolOutputText(rawOutput: unknown): string {
  if (typeof rawOutput === 'string') return rawOutput;
  if (Array.isArray(rawOutput)) {
    const parts: string[] = [];
    for (const entry of rawOutput) {
      if (typeof entry === 'string') {
        if (entry) parts.push(entry);
        continue;
      }
      const rec = asRecord(entry);
      if (!rec) continue;
      if (typeof rec.text === 'string' && rec.text) parts.push(rec.text);
      else if (typeof rec.content === 'string' && rec.content) parts.push(rec.content);
      else if (typeof rec.stdout === 'string' && rec.stdout) parts.push(rec.stdout);
    }
    return parts.join('\n');
  }
  const obj = asRecord(rawOutput);
  if (!obj) return '';
  const direct = extractNonEmptyString(obj, ['aggregated_output', 'output', 'stdout', 'text', 'content', 'result', 'summary', 'message', 'error']);
  if (direct) return direct;
  try {
    const serialized = JSON.stringify(obj);
    return serialized && serialized !== '{}' ? serialized : '';
  } catch {
    return '';
  }
}

export function extractToolExitCode(obj: Record<string, unknown> | null | undefined): number | undefined {
  if (!obj) return undefined;
  const raw = obj.exit_code ?? obj.exitCode ?? obj.code;
  return typeof raw === 'number' && Number.isSafeInteger(raw) ? raw : undefined;
}

export function createCliStreamProgressExtractor(opts: {
  readonly now: () => number;
  readonly onExtracted: (extracted: ExtractedCliLine) => void;
  readonly extractJsonLine?: CliStreamLineExtractor;
  readonly ignorePlainStdoutProgress?: boolean;
}): CliStreamProgressExtractor {
  const { now, onExtracted, extractJsonLine, ignorePlainStdoutProgress } = opts;
  let stdoutLineBuf = '';
  let stderrLineBuf = '';
  const toolNameByCallId = new Map<string, string>();
  const startedCallIds = new Set<string>();
  const endedCallIds = new Set<string>();

  const rememberTool = (callId: string | undefined, toolName: string): void => {
    if (!callId) return;
    if (toolNameByCallId.size >= 512) {
      const oldest = toolNameByCallId.keys().next().value;
      if (oldest !== undefined) toolNameByCallId.delete(oldest);
    }
    toolNameByCallId.set(callId, toolName);
  };

  const makeToolStart = (
    ts: number,
    toolName: string,
    callId: string | undefined,
    rawInput: unknown,
    explicitCwd?: string,
  ): RemoteTraceEvent | null => {
    const cleanName = toolName.trim().slice(0, 128) || 'tool';
    const cleanCallId = callId?.trim().slice(0, 256) || undefined;
    if (cleanCallId) {
      if (startedCallIds.has(cleanCallId)) return null;
      if (startedCallIds.size >= 512) {
        const oldest = startedCallIds.values().next().value;
        if (oldest !== undefined) startedCallIds.delete(oldest);
      }
      startedCallIds.add(cleanCallId);
      rememberTool(cleanCallId, cleanName);
    }
    const parsedInput = extractToolInputDetailAndCwd(rawInput);
    const cwd = (explicitCwd?.trim() && !explicitCwd.includes('\0') ? explicitCwd.trim().slice(0, 1_024) : undefined) ?? parsedInput.cwd;
    return {
      kind: 'tool_start',
      ts,
      toolName: cleanName,
      ...(cleanCallId ? { callId: cleanCallId } : {}),
      ...(parsedInput.detail ? { detail: parsedInput.detail } : {}),
      ...(cwd ? { cwd } : {}),
    };
  };

  const makeToolEnd = (
    ts: number,
    toolName: string | undefined,
    callId: string | undefined,
    rawOutput: unknown,
    endOpts?: { detail?: string; cwd?: string; exitCode?: number; isError?: boolean },
  ): RemoteTraceEvent | null => {
    const cleanCallId = callId?.trim().slice(0, 256) || undefined;
    if (cleanCallId) {
      if (endedCallIds.has(cleanCallId)) return null;
      if (endedCallIds.size >= 512) {
        const oldest = endedCallIds.values().next().value;
        if (oldest !== undefined) endedCallIds.delete(oldest);
      }
      endedCallIds.add(cleanCallId);
    }
    const resolvedName = (toolName?.trim() || (cleanCallId ? toolNameByCallId.get(cleanCallId) : undefined) || 'tool').slice(0, 128);
    const outText = extractToolOutputText(rawOutput);
    const cleanText = outText ? sanitizeTraceText(outText, TRACE_EVENT_MAX_TEXT_BYTES) : undefined;
    const cleanDetail = endOpts?.detail ? sanitizeTraceText(endOpts.detail, TRACE_EVENT_MAX_DETAIL_BYTES) : undefined;
    const cleanCwd = endOpts?.cwd?.trim() && !endOpts.cwd.includes('\0') ? endOpts.cwd.trim().slice(0, 1_024) : undefined;
    const exitCode = endOpts?.exitCode;
    const isError = endOpts?.isError ?? (exitCode !== undefined ? exitCode !== 0 : undefined);
    return {
      kind: 'tool_end',
      ts,
      toolName: resolvedName,
      ...(cleanCallId ? { callId: cleanCallId } : {}),
      ...(cleanDetail ? { detail: cleanDetail } : {}),
      ...(cleanCwd ? { cwd: cleanCwd } : {}),
      ...(cleanText ? { text: cleanText } : {}),
      ...(exitCode !== undefined ? { exitCode } : {}),
      ...(isError !== undefined ? { isError } : {}),
    };
  };

  const extractLine = (stream: 'stdout' | 'stderr', rawLine: string): ExtractedCliLine | null => {
    const line = rawLine.trim();
    if (!line) return null;
    if (isStaleRemoteSessionError(line)) return null;
    const ts = now();

    if (stream === 'stdout' && line.startsWith('{') && extractJsonLine) {
      try {
        const parsed = JSON.parse(line) as unknown;
        const obj = asRecord(parsed);
        if (obj) {
          const kind = typeof obj.type === 'string' ? obj.type : '';
          const evKind = typeof obj.event === 'string' ? obj.event : '';
          const events: RemoteTraceEvent[] = [];
          const textParts: string[] = [];
          const telemetry = extractLineStepTelemetry(obj);

          const pushAssistantText = (rawText: string, appendNewline = false): void => {
            if (!rawText) return;
            const clean = redactSecrets(rawText);
            if (!clean) return;
            const out = appendNewline ? `${clean}\n` : clean;
            textParts.push(out);
            events.push({ kind: 'token', ts, text: truncateUtf8Head(out, TRACE_EVENT_MAX_TEXT_BYTES) });
          };
          const pushThinking = (rawThinking: string): void => {
            if (!rawThinking || !rawThinking.trim()) return;
            events.push({ kind: 'thinking', ts, text: sanitizeTraceText(rawThinking, TRACE_EVENT_MAX_TEXT_BYTES) });
          };
          const extractContentBlocks = (content: unknown, allowText: boolean): void => {
            if (typeof content === 'string') {
              if (allowText && content.trim()) pushAssistantText(content, true);
              return;
            }
            if (!Array.isArray(content)) return;
            for (const block of content) {
              const b = asRecord(block);
              if (!b) continue;
              const bType = typeof b.type === 'string' ? b.type : '';
              if (bType === 'thinking' || bType === 'reasoning') {
                const t = typeof b.thinking === 'string' ? b.thinking : typeof b.text === 'string' ? b.text : '';
                if (t) pushThinking(t);
              } else if (bType === 'text' && typeof b.text === 'string' && b.text) {
                if (allowText) pushAssistantText(b.text, true);
              } else if (bType === 'tool_use') {
                const name = extractNonEmptyString(b, ['name', 'toolName', 'tool_name']) ?? 'tool';
                const cid = extractNonEmptyString(b, ['id', 'call_id', 'callId']);
                const ev = makeToolStart(ts, name, cid, b.input ?? b.args ?? b.arguments);
                if (ev) events.push(ev);
              } else if (bType === 'tool_result') {
                const cid = extractNonEmptyString(b, ['tool_use_id', 'call_id', 'callId', 'id']);
                const name = extractNonEmptyString(b, ['name', 'toolName', 'tool_name']);
                const exitCode = extractToolExitCode(b) ?? extractToolExitCode(asRecord(b.content));
                const isErr = b.is_error === true || b.isError === true;
                const ev = makeToolEnd(ts, name, cid, b.content ?? b.output ?? b.result, { exitCode, isError: isErr });
                if (ev) events.push(ev);
              }
            }
          };

          const keep = extractJsonLine({
            obj,
            kind,
            evKind,
            ts,
            events,
            pushAssistantText,
            pushThinking,
            extractContentBlocks,
            makeToolStart: (toolName, callId, rawInput, explicitCwd) =>
              makeToolStart(ts, toolName, callId, rawInput, explicitCwd),
            makeToolEnd: (toolName, callId, rawOutput, endOpts) =>
              makeToolEnd(ts, toolName, callId, rawOutput, endOpts),
          });
          if (keep === false) return null;

          const assistantText = textParts.join('');
          return assistantText || events.length > 0 || telemetry
            ? { ...(assistantText ? { assistantText } : {}), events, ...(telemetry ? { telemetry } : {}) }
            : null;
        }
      } catch {
        // Non-JSON line starting with '{' falls through to plain-text progress extraction.
      }
    }

    if (ignorePlainStdoutProgress && stream === 'stdout') return null;
    const plain = `${redactSecrets(line)}\n`;
    return {
      assistantText: plain,
      events: [{ kind: 'token', ts, text: truncateUtf8Head(plain, TRACE_EVENT_MAX_TEXT_BYTES) }],
    };
  };

  const emitLine = (stream: 'stdout' | 'stderr', line: string): void => {
    const extracted = extractLine(stream, line);
    if (extracted && ((extracted.assistantText && extracted.assistantText.trim().length > 0) || extracted.events.length > 0 || extracted.telemetry)) {
      onExtracted(extracted);
    }
  };

  const pushStream = (stream: 'stdout' | 'stderr', chunk: string): void => {
    if (!chunk) return;
    const maxLineBytes = stream === 'stdout' ? CLI_STREAM_MAX_STDOUT_LINE_BYTES : CLI_STREAM_MAX_STDERR_LINE_BYTES;
    const combined = (stream === 'stdout' ? stdoutLineBuf : stderrLineBuf) + chunk;
    const lines = combined.split(/\r?\n/);
    let remainder = lines.pop() ?? '';
    for (const line of lines) {
      emitLine(stream, line);
    }
    if (Buffer.byteLength(remainder, 'utf8') > maxLineBytes) {
      const trimmedStart = remainder.trimStart();
      if (!trimmedStart.startsWith('{')) {
        const tail = Buffer.from(remainder, 'utf8').subarray(-Math.min(4096, maxLineBytes)).toString('utf8');
        emitLine(stream, tail);
      }
      remainder = '';
    }
    if (stream === 'stdout') stdoutLineBuf = remainder;
    else stderrLineBuf = remainder;
  };

  return {
    push: pushStream,
    flush(): void {
      if (stdoutLineBuf) {
        const line = stdoutLineBuf;
        stdoutLineBuf = '';
        emitLine('stdout', line);
      }
      if (stderrLineBuf) {
        const line = stderrLineBuf;
        stderrLineBuf = '';
        emitLine('stderr', line);
      }
    },
  };
}

export interface ThrottledDeltaItem {
  readonly text: string;
  readonly events: readonly RemoteTraceEvent[];
  readonly telemetry?: TurnTelemetry;
  readonly timestamp: number;
}

export interface ThrottledDeltaChannel {
  push(extracted: ExtractedCliLine): void;
  close(): void;
  dispose(): void;
  next(): Promise<ThrottledDeltaItem | null>;
}

function truncateUtf8Tail(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, 'utf8');
  if (buf.byteLength <= maxBytes) return text;
  let start = buf.byteLength - maxBytes;
  // Advance past UTF-8 continuation bytes (10xxxxxx) to avoid splitting a multi-byte character.
  while (start < buf.byteLength && (buf[start]! & 0xc0) === 0x80) {
    start += 1;
  }
  return buf.subarray(start).toString('utf8');
}

function appendCoalescedTraceEvent(target: RemoteTraceEvent[], ev: RemoteTraceEvent): void {
  const prev = target.length > 0 ? target[target.length - 1] : undefined;
  if (
    prev &&
    prev.kind === ev.kind &&
    (ev.kind === 'token' || ev.kind === 'thinking' || (ev.kind === 'tool_stdout' && prev.callId === ev.callId)) &&
    typeof prev.text === 'string' &&
    typeof ev.text === 'string'
  ) {
    prev.text = truncateUtf8Tail(prev.text + ev.text, TRACE_EVENT_MAX_TEXT_BYTES);
    prev.ts = ev.ts;
    return;
  }
  if (target.length >= TRACE_EVENT_MAX_PENDING_EVENTS) {
    const dropIdx = target.findIndex((item) => item.kind !== 'tool_start' && item.kind !== 'tool_end');
    if (dropIdx >= 0) {
      target.splice(dropIdx, 1);
    }
  }
  target.push({ ...ev });
}

export function createThrottledDeltaChannel(
  now: () => number,
  throttleMs: number = CLI_STREAM_DELTA_THROTTLE_MS,
): ThrottledDeltaChannel {
  const queue: ThrottledDeltaItem[] = [];
  let pendingChunks: string[] = [];
  let pendingBytes = 0;
  let pendingEvents: RemoteTraceEvent[] = [];
  let pendingTelemetry: TurnTelemetry | undefined;
  let lastEmitAt = 0;
  let flushTimer: ReturnType<typeof setTimeout> | null = null;
  let closed = false;
  let waiter: (() => void) | null = null;

  const wake = (): void => {
    const fn = waiter;
    waiter = null;
    fn?.();
  };

  const enqueue = (text: string, events: RemoteTraceEvent[], telemetry: TurnTelemetry | undefined, timestamp: number): void => {
    if (!text && events.length === 0 && !telemetry) return;
    if (queue.length >= CLI_STREAM_MAX_QUEUED_DELTAS) {
      const nonBoundaryIdx = queue.findIndex(
        (item) => !item.events.some((ev) => ev.kind === 'tool_start' || ev.kind === 'tool_end'),
      );
      if (nonBoundaryIdx >= 0) {
        queue.splice(nonBoundaryIdx, 1);
      } else {
        const oldest = queue.shift()!;
        const keptBoundaries = oldest.events.filter((ev) => ev.kind === 'tool_start' || ev.kind === 'tool_end');
        if (keptBoundaries.length > 0 && queue.length > 0) {
          queue[0] = {
            ...queue[0]!,
            events: [...keptBoundaries, ...queue[0]!.events].slice(0, TRACE_EVENT_MAX_PENDING_EVENTS),
          };
        }
      }
    }
    queue.push({ text, events, ...(telemetry ? { telemetry } : {}), timestamp });
    wake();
  };

  const flushPending = (): void => {
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    if (pendingChunks.length === 0 && pendingEvents.length === 0 && !pendingTelemetry) return;
    const combined = pendingChunks.join('');
    const batchEvents = pendingEvents;
    const batchTelemetry = pendingTelemetry;
    pendingChunks = [];
    pendingBytes = 0;
    pendingEvents = [];
    pendingTelemetry = undefined;
    const ts = now();
    lastEmitAt = ts;
    enqueue(combined, batchEvents, batchTelemetry, ts);
  };

  return {
    push(extracted: ExtractedCliLine): void {
      if (closed) return;
      const text = extracted.assistantText ?? '';
      if (text) {
        const bounded = truncateUtf8Tail(text, CLI_STREAM_MAX_PENDING_BYTES);
        const chunkBytes = Buffer.byteLength(bounded, 'utf8');
        if (chunkBytes >= CLI_STREAM_MAX_PENDING_BYTES) {
          pendingChunks = [bounded];
          pendingBytes = chunkBytes;
        } else {
          pendingChunks.push(bounded);
          pendingBytes += chunkBytes;
          while (pendingBytes > CLI_STREAM_MAX_PENDING_BYTES && pendingChunks.length > 1) {
            const dropped = pendingChunks.shift()!;
            pendingBytes -= Buffer.byteLength(dropped, 'utf8');
          }
        }
      }
      for (const ev of extracted.events) {
        appendCoalescedTraceEvent(pendingEvents, ev);
      }
      if (extracted.telemetry) {
        pendingTelemetry = extracted.telemetry;
      }
      if (pendingChunks.length === 0 && pendingEvents.length === 0 && !pendingTelemetry) return;

      const ts = now();
      const elapsed = lastEmitAt === 0 ? throttleMs : Math.max(0, ts - lastEmitAt);
      if (elapsed >= throttleMs) {
        flushPending();
      } else if (!flushTimer) {
        flushTimer = setTimeout(() => {
          flushTimer = null;
          if (!closed) flushPending();
        }, Math.max(1, throttleMs - elapsed));
        flushTimer.unref?.();
      }
    },
    close(): void {
      if (closed) return;
      flushPending();
      closed = true;
      wake();
    },
    dispose(): void {
      if (flushTimer) {
        clearTimeout(flushTimer);
        flushTimer = null;
      }
      closed = true;
      pendingChunks = [];
      pendingBytes = 0;
      pendingEvents = [];
      wake();
    },
    async next(): Promise<ThrottledDeltaItem | null> {
      while (true) {
        if (queue.length > 0) return queue.shift()!;
        if (closed) return null;
        await new Promise<void>((resolve) => {
          waiter = resolve;
        });
      }
    },
  };
}
