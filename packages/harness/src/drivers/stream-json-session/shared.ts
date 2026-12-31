// Shared streaming NDJSON process session base (StreamJsonSessionSpi + createNdjsonLineParser).
// Uses StringDecoder('utf8') for safe multi-byte CJK/emoji chunk splits, bounded line buffering,
// ProcessSpawner injection, SIGTERM -> grace -> SIGKILL cancel, and dual raw/event streams.

import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { applyHeadlessPagerEnvInPlace, lookPath } from '../../../../platform/src/index.ts';
import {
  assertSupportedOpenOptions, type DriverInstallation, type HarnessCapabilities, type HarnessDriver,
  type HarnessOpenOptions, type ProcessSpawnRequest, type ProcessSpawner, type SpawnedProcessHandle,
} from '../../contracts/driver.ts';
import { classifyFailure, redactSecrets, type ClassifiedFailure } from '../../contracts/failure.ts';
import type { ControlRequestBody, ControlResponseBody, RawRecord, RuntimeEventBody } from '../../contracts/records.ts';
import type {
  CancelReason, ControlOutcome, HarnessSessionSpi, InteractionHandler, QueueInput,
  RawRecordReplay, RawSubscribeOptions, ResolvedPromptInput,
} from '../../contracts/session.ts';
import { RetainedRecordBuffer } from '../../kernel/retained-record-buffer.ts';
import {
  createHarnessSession, type HarnessSessionKernel, type HarnessSessionKernelOptions,
} from '../../kernel/session-kernel.ts';
import { DEFAULT_CANCEL_GRACE_MS } from '../../kernel/steer-cancel.ts';
export { stripProxiedSessionLease };
import {
  DEFAULT_STRIPPED_HOST_ENV_KEYS,
  DEFAULT_STRIPPED_HOST_ENV_PREFIXES,
  isAlwaysStrippedHostSecretKey,
  isAlwaysStrippedNestedEnvKey,
  stripProxiedSessionLease,
} from '../../oar/env-hook.ts';
import { applyAgyHomeEnv, ensureProviderConfigDirBestEffort, prepareSeededHome, type SeededHomeHandle } from '../../spawner/home-seeder.ts';
import { DEFAULT_LOCAL_SPAWNER } from '../../spawner/local-spawner.ts';
import { DEFAULT_MAX_NDJSON_LINE_BYTES, DEFAULT_MAX_TURN_TEXT_BYTES, MIN_MAX_TURN_TEXT_BYTES, MAX_CAPTURED_STDERR_BYTES, MAX_SAFE_TIMER_MS, MAX_CANCEL_GRACE_MS, TURN_TEXT_TRUNCATION_MARKER_BUDGET_BYTES, MAX_RAW_UNSTRUCTURED_STDOUT_BYTES, EXIT_CLOSE_FALLBACK_MS, clampSafeTimerMs, sliceTextUtf8Safe, createBoundedStderrBuffer, createBoundedTurnTextBuffer, type BoundedStderrBuffer, type BoundedTurnTextBuffer } from './buffers.ts';
export { DEFAULT_MAX_NDJSON_LINE_BYTES, DEFAULT_MAX_TURN_TEXT_BYTES, MIN_MAX_TURN_TEXT_BYTES, MAX_CAPTURED_STDERR_BYTES, MAX_SAFE_TIMER_MS, MAX_CANCEL_GRACE_MS, TURN_TEXT_TRUNCATION_MARKER_BUDGET_BYTES, MAX_RAW_UNSTRUCTURED_STDOUT_BYTES, EXIT_CLOSE_FALLBACK_MS, clampSafeTimerMs, sliceTextUtf8Safe, createBoundedStderrBuffer, createBoundedTurnTextBuffer, type BoundedStderrBuffer, type BoundedTurnTextBuffer } from './buffers.ts';

export const nonEmptyString = (v: unknown): string | null =>
  typeof v === 'string' && v.trim().length > 0 ? v.trim() : null;

export const nonNegativeNumber = (v: unknown): number | undefined => {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
  return Number.isFinite(n) && n >= 0 ? n : undefined;
};

export const asJsonObject = (v: unknown): Record<string, unknown> | null =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;

/** Iteratively strips driver/provider prefixes from a model name, returning undefined for sentinels or foreign aliases. */
export function stripModelPrefixes(
  rawModel: string | null | undefined,
  isIgnored: (lower: string) => boolean,
  prefixes: readonly string[],
): string | undefined {
  let cur = nonEmptyString(rawModel);
  while (cur) {
    const lower = cur.toLowerCase();
    if (isIgnored(lower)) return undefined;
    let stripped = false;
    for (const prefix of prefixes) {
      if (lower.startsWith(prefix)) {
        cur = nonEmptyString(cur.slice(prefix.length));
        stripped = true;
        break;
      }
    }
    if (!stripped) return cur ?? undefined;
  }
  return undefined;
}

export type ParsedJsonObjectLine =
  | { readonly ok: true; readonly obj: Record<string, unknown> }
  | { readonly ok: false; readonly result: StreamJsonParsedLine };

/** Decodes an NDJSON line into a JSON object or emits a protocol diagnostic (never text_delta). */
export function parseStreamJsonObjectLine(line: string, prefix: string): ParsedJsonObjectLine {
  const trimmed = line.trim();
  if (!trimmed) return { ok: false, result: { frameType: `${prefix}/empty`, events: [] } };
  let parsed: unknown;
  const diagText = line.endsWith('\n') ? line : `${line}\n`;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return {
      ok: false,
      result: { frameType: `${prefix}/text`, native: line, events: [{ type: 'stderr_chunk', text: diagText }] },
    };
  }
  const obj = asJsonObject(parsed);
  if (!obj) {
    return {
      ok: false,
      result: { frameType: `${prefix}/text`, native: parsed, events: [{ type: 'stderr_chunk', text: diagText }] },
    };
  }
  return { ok: true, obj };
}

export function extractStreamJsonHttpStatus(
  obj: Record<string, unknown>,
  nested: Record<string, unknown> | null,
  fallback?: number,
): number | undefined {
  const nestedData = asJsonObject(nested?.data);
  return (
    nonNegativeNumber(obj.status) ??
    nonNegativeNumber(obj.statusCode) ??
    nonNegativeNumber(obj.http_status) ??
    nonNegativeNumber(obj.httpStatus) ??
    nonNegativeNumber(nested?.status) ??
    nonNegativeNumber(nested?.statusCode) ??
    nonNegativeNumber(nested?.http_status) ??
    nonNegativeNumber(nested?.httpStatus) ??
    nonNegativeNumber(nestedData?.status) ??
    nonNegativeNumber(nestedData?.statusCode) ??
    nonNegativeNumber(nestedData?.http_status) ??
    nonNegativeNumber(nestedData?.httpStatus) ??
    fallback
  );
}

export function extractStreamJsonErrorsArray(errors: unknown): {
  message: string | null;
  httpStatus?: number;
  code?: string;
} {
  if (!Array.isArray(errors) || errors.length === 0) return { message: null };
  const parts: string[] = [];
  let httpStatus: number | undefined;
  let code: string | undefined;
  for (const entry of errors) {
    if (typeof entry === 'string') {
      const t = nonEmptyString(entry);
      if (t) parts.push(t);
    } else {
      const rec = asJsonObject(entry);
      if (rec) {
        const t = nonEmptyString(rec.message) ?? nonEmptyString(rec.error);
        if (t) parts.push(t);
        httpStatus ??=
          nonNegativeNumber(rec.status) ??
          nonNegativeNumber(rec.statusCode) ??
          nonNegativeNumber(rec.http_status) ??
          nonNegativeNumber(rec.httpStatus);
        code ??= nonEmptyString(rec.code) ?? nonEmptyString(rec.type) ?? undefined;
      }
    }
  }
  return {
    message: parts.length > 0 ? parts.join('; ') : null,
    ...(httpStatus !== undefined ? { httpStatus } : {}),
    ...(code !== undefined ? { code } : {}),
  };
}

export interface StreamJsonWireErrorOptions {
  readonly fallbackMsg?: string;
  readonly fallbackHttpStatus?: number;
  readonly fallbackCode?: string;
  readonly timing?: Record<string, unknown>;
  readonly includeErrorsArray?: boolean;
  readonly mapSessionNotFoundRpc?: boolean;
  readonly preserveAccountFatalType?: boolean;
}

export function classifyStreamJsonWireError(
  obj: Record<string, unknown>,
  nowMs: number,
  opts: StreamJsonWireErrorOptions = {},
): ClassifiedFailure {
  const errorsInfo = opts.includeErrorsArray ? extractStreamJsonErrorsArray(obj.errors) : { message: null };
  const nested = asJsonObject(obj.error);
  const nestedData = asJsonObject(nested?.data);
  const message =
    errorsInfo.message ??
    nonEmptyString(obj.message) ??
    (typeof obj.error === 'string' ? nonEmptyString(obj.error) : null) ??
    nonEmptyString(nested?.message) ??
    nonEmptyString(nestedData?.message) ??
    opts.fallbackMsg ??
    JSON.stringify(obj);
  const httpStatus = extractStreamJsonHttpStatus(obj, nested, errorsInfo.httpStatus ?? opts.fallbackHttpStatus);
  const code =
    nonEmptyString(obj.code) ??
    nonEmptyString(nested?.code) ??
    nonEmptyString(nestedData?.code) ??
    nonEmptyString(nested?.type) ??
    nonEmptyString(nested?.name) ??
    errorsInfo.code ??
    opts.fallbackCode ??
    undefined;
  let base = classifyFailure(
    {
      message,
      code,
      httpStatus,
      ...(opts.mapSessionNotFoundRpc && code && /session[_-]?not[_-]?found/i.test(code) ? { rpcCode: -32002 } : {}),
      observedAtMs: nowMs,
    },
    nowMs,
  );
  if (opts.preserveAccountFatalType && obj.type === 'account_fatal' && base.kind !== 'account_fatal') {
    base = { ...base, kind: 'account_fatal', retryable: false, ...(base.code ? {} : { code: 'account_fatal' }) };
  }
  // Explicit wire timings take precedence over delays inferred from diagnostic text.
  for (const fields of [obj, nested, nestedData, asJsonObject(obj.data), opts.timing]) {
    if (!fields) continue;
    const seconds = nonNegativeNumber(fields.retry_after_seconds) ??
      nonNegativeNumber(fields.retryAfterSeconds) ?? nonNegativeNumber(fields.resets_in_seconds);
    if (seconds !== undefined) {
      const retryAfterMs = Math.round(seconds * 1000);
      if (Number.isSafeInteger(nowMs + retryAfterMs)) return { ...base, retryAfterMs, resetsAtMs: nowMs + retryAfterMs };
    }
    const absolute = fields.resetsAt ?? fields.resets_at;
    const timestamp = nonNegativeNumber(absolute);
    const resetsAtMs = timestamp !== undefined
      ? Math.round(timestamp < 1e12 ? timestamp * 1000 : timestamp)
      : typeof absolute === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(absolute) ? Date.parse(absolute) : NaN;
    if (Number.isSafeInteger(resetsAtMs)) {
      return { ...base, resetsAtMs, retryAfterMs: Math.max(0, resetsAtMs - nowMs) };
    }
  }
  return base;
}

/** Routes Anthropic/Agy content_block_delta frames by explicit delta.type so thinking never leaks into text_delta. */
export function pushContentBlockDeltaEvents(deltaRaw: unknown, events: RuntimeEventBody[]): void {
  const d = asJsonObject(deltaRaw);
  if (!d) return;
  const dt = typeof d.type === 'string' ? d.type : '';
  if (dt === 'thinking_delta' || dt === 'thinking' || dt === 'reasoning_delta' || dt === 'reasoning') {
    const t = typeof d.thinking === 'string' ? d.thinking : typeof d.text === 'string' ? d.text : '';
    if (t.length > 0) events.push({ type: 'thinking_delta', text: t });
  } else if (dt === 'text_delta' || dt === 'text') {
    if (typeof d.text === 'string' && d.text.length > 0) events.push({ type: 'text_delta', text: d.text });
  } else if (!dt) {
    if (typeof d.thinking === 'string' && d.thinking.length > 0) events.push({ type: 'thinking_delta', text: d.thinking });
    else if (typeof d.text === 'string' && d.text.length > 0) events.push({ type: 'text_delta', text: d.text });
  }
}

export interface NdjsonLineParserOptions {
  readonly maxLineBytes?: number;
  readonly onOversizedLine?: (droppedBytes: number) => void;
}
export interface NdjsonLineParser {
  push(chunk: Buffer | Uint8Array | string): void;
  flush(): void;
  reset(): void;
}

/** UTF-8 safe streaming NDJSON line parser using `StringDecoder('utf8')` with bounded line protection. */
export function createNdjsonLineParser(
  onLine: (line: string) => void,
  opts: NdjsonLineParserOptions = {},
): NdjsonLineParser {
  const maxLineBytes = Math.max(1024, opts.maxLineBytes ?? DEFAULT_MAX_NDJSON_LINE_BYTES);
  let decoder = new StringDecoder('utf8');
  let buffer = '', bufferedBytes = 0, dropping = false, droppedBytes = 0;

  const emit = (raw: string): void => {
    const cleaned = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    if (cleaned.length > 0) onLine(cleaned);
  };
  const feed = (text: string): void => {
    let start = 0;
    while (start < text.length) {
      const nl = text.indexOf('\n', start);
      if (dropping) {
        if (nl === -1) { droppedBytes += Buffer.byteLength(text.slice(start), 'utf8'); return; }
        droppedBytes += Buffer.byteLength(text.slice(start, nl + 1), 'utf8');
        opts.onOversizedLine?.(droppedBytes);
        dropping = false; droppedBytes = 0; start = nl + 1; continue;
      }
      if (nl === -1) {
        const tail = text.slice(start);
        const bytes = Buffer.byteLength(tail, 'utf8');
        if (bufferedBytes + bytes > maxLineBytes) {
          dropping = true; droppedBytes = bufferedBytes + bytes; buffer = ''; bufferedBytes = 0;
        } else { buffer += tail; bufferedBytes += bytes; }
        return;
      }
      const seg = text.slice(start, nl);
      const bytes = Buffer.byteLength(seg, 'utf8');
      if (bufferedBytes + bytes > maxLineBytes) {
        opts.onOversizedLine?.(bufferedBytes + bytes + 1);
      } else {
        emit(buffer ? buffer + seg : seg);
      }
      buffer = ''; bufferedBytes = 0; start = nl + 1;
    }
  };

  return {
    push(chunk) {
      if (typeof chunk === 'string') { feed(chunk); return; }
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
      feed(decoder.write(buf));
    },
    flush() {
      const tail = decoder.end();
      if (tail) feed(tail);
      if (dropping) { opts.onOversizedLine?.(droppedBytes); dropping = false; droppedBytes = 0; return; }
      if (buffer.length > 0) { const rem = buffer; buffer = ''; bufferedBytes = 0; emit(rem); }
    },
    reset() { decoder = new StringDecoder('utf8'); buffer = ''; bufferedBytes = 0; dropping = false; droppedBytes = 0; },
  };
}

export interface StreamJsonTurnContext {
  readonly input: ResolvedPromptInput;
  readonly externalSessionId: string | null;
  readonly turnIndex: number;
  readonly turnEnv?: NodeJS.ProcessEnv;
}
export interface StreamJsonTurnSpawnSpec extends Omit<ProcessSpawnRequest, 'stdio'> {
  readonly stdio?: ProcessSpawnRequest['stdio'];
  readonly stdinPayload?: string;
  /** Hard UTF-8 byte ceiling on `stdinPayload`; fails fast with `context_length` before writing stdin when exceeded. */
  readonly maxStdinPayloadBytes?: number;
  /** Close child stdin immediately after writing `stdinPayload` (default: false; closes on turn_ended/exit). */
  readonly closeStdinAfterWrite?: boolean;
}
export interface StreamJsonParsedLine {
  readonly frameType?: string;
  readonly native?: unknown;
  readonly events: readonly RuntimeEventBody[];
  readonly externalSessionId?: string;
  readonly failure?: ClassifiedFailure;
  /** True when this frame signals that CLI process boot / session init completed before LLM output. */
  readonly sessionReady?: boolean;
  /** True when this frame confirms the CLI ingested the user prompt and dispatched it to the model. */
  readonly promptAccepted?: boolean;
}
export interface StreamJsonSessionReadyFrame {
  readonly inputId: string;
  readonly pid?: number;
  readonly spawnStartedAtMs: number;
  readonly spawnedAtMs: number;
  readonly readyAtMs: number;
  readonly measured: boolean;
  readonly reusedProcess?: boolean;
  readonly sourceFrameType?: string;
  readonly firstOutputAtMs?: number;
  readonly reason?: 'no_init_before_output' | 'no_init_before_exit' | 'exited_before_init';
}
export interface StreamJsonPromptAcceptedFrame {
  readonly inputId: string;
  readonly pid?: number;
  readonly acceptedAtMs: number;
  readonly sourceFrameType?: string;
}
export type StreamJsonStdoutMode = 'ndjson' | 'text';
export interface StreamJsonLineAdapter {
  /** When `'text'`, stdout is streamed as raw UTF-8 text chunks preserving original newlines and blank lines. */
  readonly inputMode?: StreamJsonStdoutMode;
  parseLine(line: string, nowMs: number): StreamJsonParsedLine;
}
export interface StreamJsonSessionConfig {
  readonly driverId: string;
  readonly capabilities: HarnessCapabilities;
  readonly rootSessionId?: string;
  readonly initialExternalSessionId?: string | null;
  readonly spawner?: ProcessSpawner;
  readonly seededHome?: SeededHomeHandle | null;
  readonly cancelGraceMs?: number;
  readonly maxLineBytes?: number;
  readonly maxTurnTextBytes?: number;
  readonly retainedBytes?: number;
  readonly maxRetainedRecords?: number;
  /** Controls stdout framing (`'ndjson'` line splitting by default; `'text'` streams raw UTF-8 preserving newlines). */
  readonly stdoutMode?: StreamJsonStdoutMode;
  /** When true, keeps the child process and stdin pipe open across turns after a clean `completed` turn. */
  readonly persistentStdin?: boolean;
  /** When true, exiting with code 0 without a terminal `turn_ended` result frame fails instead of forging `completed`. */
  readonly requireTerminalResultFrame?: boolean;
  readonly now?: () => number;
  readonly readTranscript?: HarnessSessionSpi["readTranscript"];
  readonly buildTurnSpawn: (ctx: StreamJsonTurnContext) => StreamJsonTurnSpawnSpec;
  readonly createLineAdapter: (ctx: StreamJsonTurnContext) => StreamJsonLineAdapter;
}

export interface PersistentProcessState {
  readonly handle: SpawnedProcessHandle;
  readonly isRawTextStdout: boolean;
  readonly stdoutDecoder: StringDecoder | null;
  readonly stdoutParser: ReturnType<typeof createNdjsonLineParser> | null;
  readonly stderrDecoder: StringDecoder;
  stdinBroken: boolean;
  closed: boolean;
  exited: boolean;
  closeFallbackTimer: ReturnType<typeof setTimeout> | null;
  shutdownTimer: ReturnType<typeof setTimeout> | null;
  readonly exitedPromise: Promise<void>;
  readonly resolveExited: () => void;
  readonly detachListeners: () => void;
}

export interface ActiveTurnState {
  readonly inputId: string;
  readonly input: ResolvedPromptInput;
  readonly turnIndex: number;
  readonly abortGeneration: number;
  readonly handle: SpawnedProcessHandle;
  readonly adapter: StreamJsonLineAdapter;
  readonly reusedProcess: boolean;
  readonly spawnStartedAtMs: number;
  readonly spawnedAtMs: number;
  warmWriteDoneAtMs?: number;
  warmWriteConfirmed: boolean;
  warmFallbackStarted: boolean;
  sessionReadyEmitted: boolean;
  promptAcceptedEmitted: boolean;
  sawModelOrToolOutput: boolean;
  cancelRequested: boolean;
  teardownSuppressed: boolean;
  abortReason: CancelReason | null;
  turnEndedEmitted: boolean;
  emittedOutcome: 'completed' | 'cancelled' | 'failed' | null;
  lastFailure: ClassifiedFailure | null;
  readonly stderrBuf: BoundedStderrBuffer;
  readonly textBuf: BoundedTurnTextBuffer;
  sawStructuredJsonFrame: boolean;
  sawToolOrProtocolActivity: boolean;
  sawBusinessEvent: boolean;
  rawUnstructuredStdoutBytes: number;
  readonly rawUnstructuredStdoutParts: string[];
  finalized: boolean;
  finishedPromise: Promise<void>;
  resolveFinished: () => void;
  removeSignalListener: (() => void) | null;
}

export const waitBounded = (promise: Promise<void>, timeoutMs: number): Promise<void> => {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const safeMs = clampSafeTimerMs(timeoutMs, 1_000);
  return Promise.race([
    promise,
    new Promise<void>((r) => {
      timer = setTimeout(r, safeMs);
      timer.unref?.();
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
};

export interface StreamRawObserverEntry {
  readonly fn: (record: RawRecord) => void;
  readonly highWater: number;
  replaying: boolean;
  pendingLive: RawRecord[] | null;
}
