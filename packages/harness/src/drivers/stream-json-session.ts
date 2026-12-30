// Shared streaming NDJSON process session base (StreamJsonSessionSpi + createNdjsonLineParser).
// Uses StringDecoder('utf8') for safe multi-byte CJK/emoji chunk splits, bounded line buffering,
// ProcessSpawner injection, SIGTERM -> grace -> SIGKILL cancel, and dual raw/event streams.

import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { applyHeadlessPagerEnvInPlace, lookPath } from '../../../platform/src/index.ts';
import {
  assertSupportedOpenOptions, type DriverInstallation, type HarnessCapabilities, type HarnessDriver,
  type HarnessOpenOptions, type ProcessSpawnRequest, type ProcessSpawner, type SpawnedProcessHandle,
} from '../contracts/driver.ts';
import { classifyFailure, redactSecrets, type ClassifiedFailure } from '../contracts/failure.ts';
import type { ControlRequestBody, ControlResponseBody, RawRecord, RuntimeEventBody } from '../contracts/records.ts';
import type {
  CancelReason, ControlOutcome, HarnessSessionSpi, InteractionHandler, QueueInput,
  RawRecordReplay, RawSubscribeOptions, ResolvedPromptInput,
} from '../contracts/session.ts';
import { RetainedRecordBuffer } from '../kernel/retained-record-buffer.ts';
import {
  createHarnessSession, type HarnessSessionKernel, type HarnessSessionKernelOptions,
} from '../kernel/session-kernel.ts';
import { DEFAULT_CANCEL_GRACE_MS } from '../kernel/steer-cancel.ts';
import {
  DEFAULT_STRIPPED_HOST_ENV_KEYS,
  DEFAULT_STRIPPED_HOST_ENV_PREFIXES,
  isAlwaysStrippedHostSecretKey,
  isAlwaysStrippedNestedEnvKey,
  stripProxiedSessionLease,
} from '../oar/env-hook.ts';
import { applyAgyHomeEnv, ensureProviderConfigDirBestEffort, prepareSeededHome, type SeededHomeHandle } from '../spawner/home-seeder.ts';
import { DEFAULT_LOCAL_SPAWNER } from '../spawner/local-spawner.ts';

export const DEFAULT_MAX_NDJSON_LINE_BYTES = 32 * 1024 * 1024;
export const DEFAULT_MAX_TURN_TEXT_BYTES = 4 * 1024 * 1024;
const MIN_MAX_TURN_TEXT_BYTES = 512;
const TURN_TEXT_TRUNCATION_MARKER_BUDGET_BYTES = 64;
export const MAX_CAPTURED_STDERR_BYTES = 64 * 1024;
const MAX_RAW_UNSTRUCTURED_STDOUT_BYTES = 2048;
const EXIT_CLOSE_FALLBACK_MS = 500;
const MAX_SAFE_TIMER_MS = 2_147_483_647;
const MAX_CANCEL_GRACE_MS = MAX_SAFE_TIMER_MS - 1_000;

function clampSafeTimerMs(raw: number, fallback: number, minMs = 1, maxMs = MAX_SAFE_TIMER_MS): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return fallback;
  return Math.min(maxMs, Math.max(minMs, Math.floor(raw)));
}

export interface BoundedTurnTextBuffer {
  push(text: string): void;
  toString(): string;
  readonly totalBytes: number;
  readonly retainedBytes: number;
  readonly truncated: boolean;
  readonly hasChunks: boolean;
  readonly hasNonEmptyText: boolean;
  readonly maxBytes: number;
}

function sliceUtf8HeadSafe(buf: Buffer, maxBytes: number): Buffer {
  if (buf.length <= maxBytes) return buf;
  if (maxBytes <= 0) return Buffer.alloc(0);
  let end = maxBytes;
  if ((buf[end]! & 0xc0) === 0x80) {
    while (end > 0 && (buf[end - 1]! & 0xc0) === 0x80) end -= 1;
    if (end > 0) end -= 1;
  }
  return buf.subarray(0, end);
}

function sliceUtf8TailSafe(buf: Buffer, maxBytes: number): Buffer {
  if (buf.length <= maxBytes) return buf;
  if (maxBytes <= 0) return Buffer.alloc(0);
  let start = buf.length - maxBytes;
  while (start < buf.length && (buf[start]! & 0xc0) === 0x80) start += 1;
  return buf.subarray(start);
}

function sliceTextUtf8Safe(
  text: string,
  maxBytes: number,
): { readonly text: string; readonly bytes: number; readonly droppedBytes: number } {
  const totalBytes = Buffer.byteLength(text, 'utf8');
  if (maxBytes <= 0 || totalBytes === 0) {
    return { text: '', bytes: 0, droppedBytes: totalBytes };
  }
  if (totalBytes <= maxBytes) {
    return { text, bytes: totalBytes, droppedBytes: 0 };
  }
  // Every UTF-16 code unit encodes to >= 1 UTF-8 byte, so `maxBytes` UTF-8 bytes
  // always reside within the first `maxBytes` code units (+1 keeps a trailing surrogate pair intact).
  const prefix = text.length > maxBytes + 1 ? text.slice(0, maxBytes + 1) : text;
  const keptBuf = sliceUtf8HeadSafe(Buffer.from(prefix, 'utf8'), maxBytes);
  const keptText = keptBuf.length > 0 ? keptBuf.toString('utf8') : '';
  return {
    text: keptText,
    bytes: keptBuf.length,
    droppedBytes: totalBytes - keptBuf.length,
  };
}

export interface BoundedStderrBuffer {
  push(text: string): {
    readonly captured: string;
    readonly capturedBytes: number;
    readonly droppedBytes: number;
  };
  toString(): string;
  readonly retainedBytes: number;
  readonly droppedBytes: number;
  readonly totalBytes: number;
  readonly truncated: boolean;
  readonly maxBytes: number;
}

/**
 * Strictly UTF-8 byte-bounded prefix capture buffer for child-process stderr diagnostics.
 * Never exceeds `maxBytes` even on a single multi-MB chunk and never splits multi-byte codepoints.
 */
export function createBoundedStderrBuffer(maxBytes = MAX_CAPTURED_STDERR_BYTES): BoundedStderrBuffer {
  const effectiveMax = Number.isFinite(maxBytes) && maxBytes >= 0
    ? Math.floor(maxBytes)
    : MAX_CAPTURED_STDERR_BYTES;
  const parts: string[] = [];
  let retainedBytes = 0;
  let droppedBytes = 0;
  let totalBytes = 0;

  return {
    push(text: string) {
      if (!text) return { captured: '', capturedBytes: 0, droppedBytes: 0 };
      const chunkBytes = Buffer.byteLength(text, 'utf8');
      if (chunkBytes === 0) return { captured: '', capturedBytes: 0, droppedBytes: 0 };
      totalBytes += chunkBytes;
      if (droppedBytes > 0 || retainedBytes >= effectiveMax) {
        droppedBytes += chunkBytes;
        return { captured: '', capturedBytes: 0, droppedBytes: chunkBytes };
      }
      const remaining = effectiveMax - retainedBytes;
      if (chunkBytes <= remaining) {
        parts.push(text);
        retainedBytes += chunkBytes;
        return { captured: text, capturedBytes: chunkBytes, droppedBytes: 0 };
      }
      const sliced = sliceTextUtf8Safe(text, remaining);
      if (sliced.bytes > 0) {
        parts.push(sliced.text);
        retainedBytes += sliced.bytes;
      }
      droppedBytes += sliced.droppedBytes;
      return {
        captured: sliced.text,
        capturedBytes: sliced.bytes,
        droppedBytes: sliced.droppedBytes,
      };
    },
    toString(): string {
      return parts.join('');
    },
    get retainedBytes() { return retainedBytes; },
    get droppedBytes() { return droppedBytes; },
    get totalBytes() { return totalBytes; },
    get truncated() { return droppedBytes > 0; },
    get maxBytes() { return effectiveMax; },
  };
}

export function createBoundedTurnTextBuffer(maxBytes = DEFAULT_MAX_TURN_TEXT_BYTES): BoundedTurnTextBuffer {
  const effectiveMax = Number.isFinite(maxBytes) && maxBytes > 0
    ? Math.max(MIN_MAX_TURN_TEXT_BYTES, Math.floor(maxBytes))
    : DEFAULT_MAX_TURN_TEXT_BYTES;
  const usable = Math.max(0, effectiveMax - TURN_TEXT_TRUNCATION_MARKER_BUDGET_BYTES);
  const headCap = Math.floor(usable / 4);
  const tailCap = usable - headCap;

  const headChunks: Buffer[] = [];
  let headBytes = 0;
  let headBuf: Buffer = Buffer.alloc(0);
  let tailChunks: Buffer[] = [];
  let tailStartIdx = 0;
  let tailBytes = 0;
  let totalBytes = 0;
  let truncated = false;
  let hasChunks = false;
  let hasNonEmptyText = false;

  const appendTail = (chunk: Buffer): void => {
    if (chunk.length === 0 || tailCap <= 0) return;
    if (chunk.length >= tailCap) {
      const kept = Buffer.from(sliceUtf8TailSafe(chunk, tailCap));
      tailChunks = kept.length > 0 ? [kept] : [];
      tailStartIdx = 0;
      tailBytes = kept.length;
      return;
    }
    const owned = chunk.byteOffset === 0 && chunk.byteLength === chunk.buffer.byteLength ? chunk : Buffer.from(chunk);
    tailChunks.push(owned);
    tailBytes += owned.length;
    while (tailBytes > tailCap && tailStartIdx < tailChunks.length) {
      const front = tailChunks[tailStartIdx]!;
      if (tailBytes - front.length >= tailCap) {
        tailBytes -= front.length;
        tailChunks[tailStartIdx] = undefined as unknown as Buffer;
        tailStartIdx += 1;
      } else {
        const keep = front.length - (tailBytes - tailCap);
        const trimmed = Buffer.from(sliceUtf8TailSafe(front, keep));
        tailBytes -= front.length - trimmed.length;
        tailChunks[tailStartIdx] = trimmed;
        break;
      }
    }
    if (tailStartIdx > 64 && tailStartIdx * 2 >= tailChunks.length) {
      tailChunks = tailChunks.slice(tailStartIdx);
      tailStartIdx = 0;
    }
  };

  return {
    push(text: string): void {
      if (!text) return;
      hasChunks = true;
      if (!hasNonEmptyText && text.trim().length > 0) hasNonEmptyText = true;
      const buf = Buffer.from(text, 'utf8');
      if (buf.length === 0) return;
      totalBytes += buf.length;
      if (!truncated) {
        if (headBytes + buf.length <= effectiveMax) {
          headChunks.push(buf);
          headBytes += buf.length;
          return;
        }
        truncated = true;
        const existing = headBytes > 0 ? Buffer.concat(headChunks, headBytes) : Buffer.alloc(0);
        headChunks.length = 0;
        headBytes = 0;
        if (existing.length >= headCap) {
          headBuf = Buffer.from(sliceUtf8HeadSafe(existing, headCap));
          appendTail(existing.subarray(headBuf.length));
          appendTail(buf);
        } else {
          const headExtra = sliceUtf8HeadSafe(buf, headCap - existing.length);
          headBuf = existing.length > 0 ? Buffer.concat([existing, headExtra]) : Buffer.from(headExtra);
          appendTail(buf.subarray(headExtra.length));
        }
        return;
      }
      appendTail(buf);
    },
    toString(): string {
      if (!truncated) {
        return headBytes > 0 ? Buffer.concat(headChunks, headBytes).toString('utf8') : '';
      }
      const tailBuf = tailBytes > 0 ? Buffer.concat(tailChunks.slice(tailStartIdx), tailBytes) : Buffer.alloc(0);
      const omittedBytes = Math.max(0, totalBytes - headBuf.length - tailBuf.length);
      const marker = `\n...[output truncated: ${omittedBytes} bytes omitted]...\n`;
      return `${headBuf.toString('utf8')}${marker}${tailBuf.toString('utf8')}`;
    },
    get totalBytes() { return totalBytes; },
    get retainedBytes() { return truncated ? headBuf.length + tailBytes : headBytes; },
    get truncated() { return truncated; },
    get hasChunks() { return hasChunks; },
    get hasNonEmptyText() { return hasNonEmptyText; },
    get maxBytes() { return effectiveMax; },
  };
}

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

type ParsedJsonObjectLine =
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

interface StreamJsonWireErrorOptions {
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
  readonly buildTurnSpawn: (ctx: StreamJsonTurnContext) => StreamJsonTurnSpawnSpec;
  readonly createLineAdapter: (ctx: StreamJsonTurnContext) => StreamJsonLineAdapter;
}

interface PersistentProcessState {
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

interface ActiveTurnState {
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

const waitBounded = (promise: Promise<void>, timeoutMs: number): Promise<void> => {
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

interface StreamRawObserverEntry {
  readonly fn: (record: RawRecord) => void;
  readonly highWater: number;
  replaying: boolean;
  pendingLive: RawRecord[] | null;
}

export class StreamJsonSessionSpi implements HarnessSessionSpi {
  readonly driverId: string;
  readonly capabilities: HarnessCapabilities;
  private readonly cfg: StreamJsonSessionConfig;
  readonly rootSessionId: string;
  private readonly spawner: ProcessSpawner;
  private readonly cancelGraceMs: number;
  private readonly maxLineBytes: number;
  private readonly maxTurnTextBytes: number;
  private readonly stdoutMode: StreamJsonStdoutMode;
  private readonly persistentStdin: boolean;
  readonly supportsPerTurnEnv: boolean;
  private readonly requireTerminalResultFrame: boolean;
  private readonly now: () => number;

  private _externalSessionId: string | null;
  private seq = 0;
  private turnIndex = 0;
  private abortGeneration = 0;
  private disposed = false;
  private disposePromise: Promise<void> | null = null;
  private spawning = false;
  private pendingStartup: Promise<void> | null = null;
  private exitedEmitted = false;
  private lastExitCode: number | null = null;
  private lastExitSignal: NodeJS.Signals | null = null;
  private standaloneReplay?: RetainedRecordBuffer;
  private kernelReplay?: RawRecordReplay;
  private readonly pendingTeardowns = new Set<Promise<void>>();
  private readonly observers = new Set<StreamRawObserverEntry>();
  private readonly notifyQueue: RawRecord[] = [];
  private publishing = false;
  private readonly teardownAbortListeners = new Set<() => void>();
  private readonly pendingQueue: QueueInput[] = [];
  private activeTurn: ActiveTurnState | null = null;
  private persistentProcess: PersistentProcessState | null = null;
  private pendingWarmFallback: Promise<void> | null = null;
  private interactionHandler: InteractionHandler | null = null;
  private turnEnvOverride: NodeJS.ProcessEnv | null = null;

  constructor(config: StreamJsonSessionConfig) {
    this.cfg = config;
    this.driverId = config.driverId;
    this.persistentStdin = config.persistentStdin === true;
    this.supportsPerTurnEnv = !this.persistentStdin;
    this.capabilities = config.capabilities.supportsPersistentSession
      ? { ...config.capabilities, spawnsLazilyOnPrompt: true }
      : { ...config.capabilities, spawnsPerTurn: true, spawnsLazilyOnPrompt: true };
    this._externalSessionId = config.initialExternalSessionId ?? null;
    this.rootSessionId = config.rootSessionId ?? this._externalSessionId ?? config.driverId;
    this.spawner = config.spawner ?? DEFAULT_LOCAL_SPAWNER;
    this.cancelGraceMs = clampSafeTimerMs(
      config.cancelGraceMs ?? DEFAULT_CANCEL_GRACE_MS,
      DEFAULT_CANCEL_GRACE_MS,
      50,
      MAX_CANCEL_GRACE_MS,
    );
    this.maxLineBytes = Math.max(1024, config.maxLineBytes ?? DEFAULT_MAX_NDJSON_LINE_BYTES);
    this.maxTurnTextBytes = Math.max(MIN_MAX_TURN_TEXT_BYTES, config.maxTurnTextBytes ?? DEFAULT_MAX_TURN_TEXT_BYTES);
    this.stdoutMode = config.stdoutMode ?? 'ndjson';
    this.requireTerminalResultFrame = config.requireTerminalResultFrame === true;
    this.now = config.now ?? (() => Date.now());
  }

  get externalSessionId(): string | null { return this._externalSessionId; }
  get pid(): number | null {
    if (this.persistentProcess && !this.persistentProcess.exited && !this.persistentProcess.closed) {
      return this.persistentProcess.handle.pid ?? this.persistentProcess.handle.child.pid ?? null;
    }
    return this.activeTurn?.handle.pid ?? this.activeTurn?.handle.child.pid ?? null;
  }
  setTurnEnv(env: NodeJS.ProcessEnv | null): void { this.turnEnvOverride = env ? { ...env } : null; }
  setInteractionHandler(handler: InteractionHandler | null): void { this.interactionHandler = handler; }
  getInteractionHandler(): InteractionHandler | null { return this.interactionHandler; }
  useKernelReplay(replay: RawRecordReplay): void {
    this.kernelReplay = replay;
    this.standaloneReplay = undefined;
  }
  private retainStandalone(record: RawRecord): void {
    if (this.kernelReplay) return;
    this.standaloneReplay ??= new RetainedRecordBuffer({
      maxBytes: this.cfg.retainedBytes, maxEntries: this.cfg.maxRetainedRecords,
    });
    this.standaloneReplay.push(record);
  }
  records(): readonly RawRecord[] { return (this.kernelReplay ?? this.standaloneReplay)?.records() ?? []; }
  async whenTurnExited(): Promise<void> {
    await this.activeTurn?.finishedPromise;
    if (this.pendingTeardowns.size) await Promise.all(this.pendingTeardowns);
  }

  subscribeRaw(observer: (record: RawRecord) => void, opts?: RawSubscribeOptions): () => void {
    const afterSeq = opts?.afterSeq;
    const highWater = this.seq;
    const hasReplay = afterSeq !== undefined && !Number.isNaN(afterSeq);
    const retained = this.kernelReplay ?? this.standaloneReplay;
    const gap = retained && hasReplay && opts?.onGap ? retained.checkReplayGap(afterSeq, highWater) : null;
    const replay = retained && hasReplay ? retained.sliceAfter(afterSeq, highWater) : [];
    const entry: StreamRawObserverEntry = {
      fn: observer,
      highWater,
      replaying: hasReplay,
      pendingLive: hasReplay ? [] : null,
    };
    this.observers.add(entry);
    if (hasReplay) {
      try {
        if (gap && opts?.onGap && this.observers.has(entry)) {
          this.safeInvoke(opts.onGap, gap);
        }
        for (const rec of replay) {
          if (!this.observers.has(entry)) break;
          this.safeInvoke(observer, rec);
        }
        while (this.observers.has(entry) && entry.pendingLive !== null && entry.pendingLive.length > 0) {
          const liveRec = entry.pendingLive.shift()!;
          this.safeInvoke(observer, liveRec);
        }
      } finally {
        entry.replaying = false;
        entry.pendingLive = null;
      }
    }
    return () => {
      entry.pendingLive = null;
      this.observers.delete(entry);
    };
  }

  private async waitForPriorTurnTeardown(
    prior: ActiveTurnState,
    timeoutMs: number,
    signal?: AbortSignal,
    genAtEntry?: number,
  ): Promise<void> {
    if (prior.finalized || signal?.aborted || (genAtEntry !== undefined && this.abortGeneration !== genAtEntry)) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let removeAbort = (): void => {};
    let wakeOnAbort: (() => void) | null = null;
    const safeTimeoutMs = clampSafeTimerMs(timeoutMs, this.cancelGraceMs);
    try {
      await Promise.race([
        prior.finishedPromise,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, safeTimeoutMs);
          timer.unref?.();
        }),
        new Promise<void>((resolve) => {
          wakeOnAbort = resolve;
          this.teardownAbortListeners.add(resolve);
        }),
        ...(signal
          ? [new Promise<void>((resolve) => {
              const onAbort = () => resolve();
              signal.addEventListener('abort', onAbort, { once: true });
              removeAbort = () => signal.removeEventListener('abort', onAbort);
            })]
          : []),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
      removeAbort();
      if (wakeOnAbort) this.teardownAbortListeners.delete(wakeOnAbort);
    }
  }

  private checkPromptAbortOrDisposed(
    inputId: string,
    signal: AbortSignal | undefined,
    genAtEntry: number,
    disposedOutcome?: { readonly code: 'unreachable' | 'closed'; readonly message: string },
  ): ControlOutcome | null {
    if (this.disposed) {
      return {
        ok: false,
        code: disposedOutcome?.code ?? 'unreachable',
        message: disposedOutcome?.message ?? 'Session is already disposed',
        requestId: inputId,
      };
    }
    if (signal?.aborted || this.abortGeneration !== genAtEntry) {
      return { ok: false, code: 'cancelled', message: 'Prompt aborted', requestId: inputId };
    }
    return null;
  }

  private detachTurnSignalListener(turn: ActiveTurnState): void {
    if (turn.removeSignalListener) {
      turn.removeSignalListener();
      turn.removeSignalListener = null;
    }
  }

  private activeTurnForHandle(handle: SpawnedProcessHandle): ActiveTurnState | null {
    return this.activeTurn && this.activeTurn.handle === handle && !this.activeTurn.finalized
      ? this.activeTurn
      : null;
  }

  private canKeepPersistentProcessOpen(
    turn: ActiveTurnState,
    proc: PersistentProcessState | null,
    outcome: 'completed' | 'cancelled' | 'failed' | null,
  ): proc is PersistentProcessState {
    return (
      this.persistentStdin &&
      proc !== null &&
      proc.handle === turn.handle &&
      outcome === 'completed' &&
      !turn.cancelRequested &&
      !this.disposed &&
      this.isPersistentProcessAlive(proc)
    );
  }

  private activateSpawnedTurn(
    input: ResolvedPromptInput,
    ctx: StreamJsonTurnContext,
    spec: StreamJsonTurnSpawnSpec,
    stdio: ProcessSpawnRequest['stdio'],
    genAtEntry: number,
    handle: SpawnedProcessHandle,
    spawnStartedAtMs: number,
    spawnedAtMs: number,
    warmFallbackStarted: boolean,
    existingFinished?: { promise: Promise<void>; resolve: () => void },
  ): void {
    if (handle.pid !== undefined) {
      this.cfg.seededHome?.attachProcess({ pid: handle.pid, pgid: handle.pid, detached: true });
    }
    const adapter = this.cfg.createLineAdapter(ctx);
    const isRawTextStdout = this.stdoutMode === 'text' || adapter.inputMode === 'text';
    const turn = this.createActiveTurnState(
      input, ctx.turnIndex, genAtEntry, handle, adapter, false, spawnStartedAtMs, spawnedAtMs,
      warmFallbackStarted, existingFinished,
    );
    this.activeTurn = turn;

    const child = handle.child;
    const usePersistentHandle =
      this.persistentStdin && stdio === 'pipe-all' && Boolean(child.stdin) && !spec.closeStdinAfterWrite;
    if (usePersistentHandle) {
      this.persistentProcess = this.attachPersistentProcess(handle, isRawTextStdout);
    } else {
      this.attachOneShotProcess(turn, isRawTextStdout);
    }
    if (!warmFallbackStarted) {
      this.emitFrame(
        'stream-json/turn_started',
        { pid: handle.pid, inputId: input.inputId, spawnStartedAtMs, spawnedAtMs, ...(this.persistentStdin ? { reusedProcess: false } : {}) },
        [{ type: 'turn_started', inputId: input.inputId }],
        spawnedAtMs,
      );
      this.emitResponse(input.inputId, { status: 'accepted', data: { pid: handle.pid } });
    }
    this.attachTurnAbortSignal(turn, usePersistentHandle ? undefined : spec.signal);
    this.writeInitialTurnStdin(child, stdio, spec, usePersistentHandle);
  }

  private createStdoutReader(isRawTextStdout: boolean, resolveTurn: () => ActiveTurnState | null) {
    const stdoutDecoder = isRawTextStdout ? new StringDecoder('utf8') : null;
    const stdoutParser = isRawTextStdout
      ? null
      : createNdjsonLineParser(
          (line) => {
            const target = resolveTurn();
            if (target) this.handleStdoutLine(target, target.adapter, line);
          },
          {
            maxLineBytes: this.maxLineBytes,
            onOversizedLine: (droppedBytes) =>
              this.emitFrame('stream-json/stderr', { droppedBytes }, [
                { type: 'stderr_chunk', text: `[stream-json] Dropped oversized stdout line (${droppedBytes} bytes)\n` },
              ]),
          },
        );
    const onStdoutData = (chunk: Buffer | string) => {
      if (stdoutDecoder) {
        const text =
          typeof chunk === 'string'
            ? chunk
            : stdoutDecoder.write(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        const target = resolveTurn();
        if (text && target) this.handleStdoutLine(target, target.adapter, text);
        return;
      }
      stdoutParser!.push(chunk);
    };
    const flushStdout = (turn: ActiveTurnState) => {
      if (stdoutDecoder) {
        const stdoutTail = stdoutDecoder.end();
        if (stdoutTail) this.handleStdoutLine(turn, turn.adapter, stdoutTail);
      } else {
        stdoutParser!.flush();
      }
    };
    return { stdoutDecoder, stdoutParser, onStdoutData, flushStdout };
  }

  private enrichFailureWithStderr(turn: ActiveTurnState, base: ClassifiedFailure): ClassifiedFailure {
    const stderrSummary = turn.stderrBuf.toString().trim();
    if (!stderrSummary) return base;
    const redactedStderr = redactSecrets(stderrSummary).slice(0, 1500).trim();
    if (!redactedStderr || base.message.includes(redactedStderr)) return base;
    return { ...base, message: `${base.message} | stderr: ${redactedStderr}` };
  }

  private computeFailureDetailText(turn: ActiveTurnState, stderrSummary: string): string {
    const stdoutFallback =
      !stderrSummary && !turn.sawStructuredJsonFrame && !turn.sawToolOrProtocolActivity
        ? turn.rawUnstructuredStdoutParts.join('\n').trim().slice(0, 2000)
        : '';
    return (stderrSummary || stdoutFallback).slice(0, 2000).trim();
  }

  private emitSessionReady(
    turn: ActiveTurnState,
    opts: {
      readonly measured: boolean;
      readonly readyAtMs: number;
      readonly receivedAtMs?: number;
      readonly sourceFrameType?: string;
      readonly firstOutputAtMs?: number;
      readonly reason?: StreamJsonSessionReadyFrame['reason'];
      readonly forceReusedFlag?: boolean;
    },
  ): void {
    if (turn.sessionReadyEmitted) return;
    turn.sessionReadyEmitted = true;
    const frame: StreamJsonSessionReadyFrame = {
      inputId: turn.inputId,
      ...(turn.handle.pid !== undefined ? { pid: turn.handle.pid } : {}),
      spawnStartedAtMs: turn.spawnStartedAtMs,
      spawnedAtMs: turn.spawnedAtMs,
      readyAtMs: opts.readyAtMs,
      measured: opts.measured,
      ...(opts.forceReusedFlag || this.persistentStdin ? { reusedProcess: turn.reusedProcess } : {}),
      ...(opts.sourceFrameType !== undefined ? { sourceFrameType: opts.sourceFrameType } : {}),
      ...(opts.firstOutputAtMs !== undefined ? { firstOutputAtMs: opts.firstOutputAtMs } : {}),
      ...(opts.reason !== undefined ? { reason: opts.reason } : {}),
    };
    this.emitFrame('stream-json/session_ready', frame, [], opts.receivedAtMs);
  }

  private async cancelActiveTurn(turn: ActiveTurnState, reason: CancelReason, swallowKillError: boolean): Promise<void> {
    turn.cancelRequested = true;
    turn.abortReason = reason;
    if (this.persistentProcess?.handle === turn.handle) {
      this.persistentProcess = null;
    }
    if (swallowKillError) {
      await turn.handle.killTree(this.cancelGraceMs).catch(() => {});
    } else {
      await turn.handle.killTree(this.cancelGraceMs);
    }
    await waitBounded(turn.finishedPromise, this.cancelGraceMs + 1_000);
  }

  async prompt(input: ResolvedPromptInput): Promise<ControlOutcome> {
    if (this.disposed) return { ok: false, code: 'unreachable', message: 'Session is already disposed', requestId: input.inputId };
    if (this.spawning || this.pendingWarmFallback) return { ok: false, code: 'busy', message: 'A turn is already active', requestId: input.inputId };
    const prior = this.activeTurn;
    if (prior && !prior.turnEndedEmitted) {
      return { ok: false, code: 'busy', message: 'A turn is already active', requestId: input.inputId };
    }

    const genAtEntry = this.abortGeneration;
    if (input.signal?.aborted) {
      return { ok: false, code: 'cancelled', message: 'Prompt aborted', requestId: input.inputId };
    }
    let resolveStartup!: () => void;
    const startupPromise = new Promise<void>((resolve) => { resolveStartup = resolve; });
    this.spawning = true;
    this.pendingStartup = startupPromise;
    let handle: SpawnedProcessHandle;
    let ctx: StreamJsonTurnContext;
    let spec: StreamJsonTurnSpawnSpec;
    let stdio: ProcessSpawnRequest['stdio'];

    try {
      if (prior) {
        // Prior turn already emitted turn_ended and closed stdin; wait cleanly for child teardown
        // so back-to-back turns (<100ms apart) serialize instead of rejecting with "A turn is already active".
        const settleMs = Math.max(EXIT_CLOSE_FALLBACK_MS + 1_000, this.cancelGraceMs);
        await this.waitForPriorTurnTeardown(prior, settleMs, input.signal, genAtEntry);
        const gateAfterWait = this.checkPromptAbortOrDisposed(input.inputId, input.signal, genAtEntry);
        if (gateAfterWait) return gateAfterWait;
        if (this.activeTurn === prior && !prior.finalized) {
          prior.teardownSuppressed = true;
          await prior.handle.killTree(this.cancelGraceMs).catch(() => {});
          await waitBounded(prior.finishedPromise, this.cancelGraceMs + 500);
        }
        const gateAfterKill = this.checkPromptAbortOrDisposed(input.inputId, input.signal, genAtEntry);
        if (gateAfterKill) return gateAfterKill;
        if (this.activeTurn) return { ok: false, code: 'busy', message: 'A turn is already active', requestId: input.inputId };
      }

      const gateBeforeSpawn = this.checkPromptAbortOrDisposed(input.inputId, input.signal, genAtEntry);
      if (gateBeforeSpawn) return gateBeforeSpawn;

      this.emitRequest(input.inputId, { op: 'prompt', inputId: input.inputId, text: input.text, ...(input.artifacts ? { artifacts: input.artifacts } : {}) });
      ctx = this.createTurnContext(input, ++this.turnIndex);
      spec = this.cfg.buildTurnSpawn(ctx);
      if (
        spec.stdinPayload !== undefined &&
        spec.maxStdinPayloadBytes !== undefined &&
        spec.maxStdinPayloadBytes > 0
      ) {
        const payloadBytes = Buffer.byteLength(spec.stdinPayload, 'utf8');
        if (payloadBytes > spec.maxStdinPayloadBytes) {
          const failNowMs = this.now();
          const message = redactSecrets(
            `Prompt frame size (${payloadBytes} UTF-8 bytes) exceeds ${this.driverId} safe stdin limit (${spec.maxStdinPayloadBytes} bytes); refusing silent truncation`,
          );
          const failure: ClassifiedFailure = {
            kind: 'context_length',
            code: 'input_too_large',
            message,
            retryable: false,
          };
          this.emitResponse(input.inputId, { status: 'rejected', code: 'invalid', message, failure });
          this.emitFrame(
            'stream-json/turn_ended',
            { exitCode: null, signal: null, inputId: input.inputId, rejectedBeforeWrite: true },
            [{ type: 'turn_ended', outcome: 'failed', failure }],
            failNowMs,
          );
          return { ok: false, code: 'invalid', message, failure, requestId: input.inputId };
        }
      }
      stdio = spec.stdio ?? (spec.stdinPayload !== undefined ? 'pipe-all' : 'stdin-ignore');

      // Warm persistent-stdin fast path: reuse live child process without respawning.
      if (this.persistentStdin && this.persistentProcess) {
        if (
          this.isPersistentProcessAlive(this.persistentProcess) &&
          stdio === 'pipe-all' &&
          spec.stdinPayload !== undefined &&
          !spec.closeStdinAfterWrite
        ) {
          const proc = this.persistentProcess;
          const adapter = this.cfg.createLineAdapter(ctx);
          const reuseStartedAtMs = this.now();
          const warmTurn = this.createActiveTurnState(
            input, ctx.turnIndex, genAtEntry, proc.handle, adapter, true, reuseStartedAtMs, reuseStartedAtMs, false,
          );
          this.activeTurn = warmTurn;
          this.attachTurnAbortSignal(warmTurn);
          this.emitFrame(
            'stream-json/turn_started',
            { pid: proc.handle.pid, inputId: input.inputId, spawnStartedAtMs: reuseStartedAtMs, spawnedAtMs: reuseStartedAtMs, reusedProcess: true },
            [{ type: 'turn_started', inputId: input.inputId }],
            reuseStartedAtMs,
          );
          this.emitResponse(input.inputId, { status: 'accepted', data: { pid: proc.handle.pid, reusedProcess: true } });

          let writeOk = true;
          try {
            const stdin = proc.handle.child.stdin;
            if (!stdin || stdin.destroyed || stdin.writableEnded || proc.stdinBroken) {
              writeOk = false;
            } else {
              stdin.write(spec.stdinPayload, 'utf8', (err) => {
                if (err) {
                  proc.stdinBroken = true;
                  if (this.canTriggerWarmColdFallback(warmTurn)) {
                    this.triggerWarmFallbackFromBrokenProc(proc, warmTurn);
                  }
                } else {
                  warmTurn.warmWriteConfirmed = true;
                }
              });
              warmTurn.warmWriteDoneAtMs = this.now();
              if (proc.stdinBroken || stdin.destroyed) writeOk = false;
            }
          } catch {
            proc.stdinBroken = true;
            writeOk = false;
          }

          if (writeOk) {
            // Defer `stream-json/session_ready` until the reused child confirms prompt ingestion
            // or output on stdout (preserving `warmWriteDoneAtMs`), so async EPIPE -> cold respawn
            // never leaks a bogus `reusedProcess: true` ready frame for the dead old PID.
            return { ok: true, requestId: input.inputId };
          }

          // Synchronous stdin failure before any turn output arrived: tear down stale child
          // and transparently fall back to a cold respawn with --resume <externalSessionId>.
          if (!warmTurn.warmFallbackStarted && !warmTurn.turnEndedEmitted && !warmTurn.sawStructuredJsonFrame && !warmTurn.sawToolOrProtocolActivity) {
            warmTurn.warmFallbackStarted = true;
            this.detachTurnSignalListener(warmTurn);
            if (this.activeTurn === warmTurn) this.activeTurn = null;
            warmTurn.finalized = true;
            warmTurn.resolveFinished();
            if (this.persistentProcess === proc) this.persistentProcess = null;
            await this.shutdownPersistentProcess(proc);
            const gateAfterFallback = this.checkPromptAbortOrDisposed(input.inputId, input.signal, genAtEntry, {
              code: 'closed',
              message: 'Session disposed during fallback respawn',
            });
            if (gateAfterFallback) return gateAfterFallback;
            // Refresh spawn spec in case externalSessionId or env changed before cold fallback.
            ctx = this.createTurnContext(input, ctx.turnIndex);
            spec = this.cfg.buildTurnSpawn(ctx);
            stdio = spec.stdio ?? (spec.stdinPayload !== undefined ? 'pipe-all' : 'stdin-ignore');
          } else {
            return { ok: true, requestId: input.inputId };
          }
        } else {
          // Stale/broken persistent process: tear down before cold spawn.
          const staleProc = this.persistentProcess;
          this.persistentProcess = null;
          await this.shutdownPersistentProcess(staleProc);
          const gateAfterStale = this.checkPromptAbortOrDisposed(input.inputId, input.signal, genAtEntry, {
            code: 'closed',
            message: 'Session disposed during respawn',
          });
          if (gateAfterStale) return gateAfterStale;
        }
      }

      const spawnStartedAtMs = this.now();
      try {
        handle = await this.spawnWithScopedSignal(spec, stdio, input.signal);
      } catch (err: unknown) {
        if (this.disposed) return { ok: false, code: 'closed', message: 'Session disposed during spawn', requestId: input.inputId };
        const failure = classifyFailure(err, this.now());
        this.emitResponse(input.inputId, { status: 'rejected', code: 'unreachable', message: failure.message, failure });
        this.emitFrame('stream-json/turn_ended', { inputId: input.inputId }, [{ type: 'turn_ended', outcome: failure.kind === 'cancelled' ? 'cancelled' : 'failed', failure }]);
        return { ok: false, code: 'unreachable', message: failure.message, failure, requestId: input.inputId };
      }
      const spawnedAtMs = this.now();

      if (this.disposed || input.signal?.aborted || this.abortGeneration !== genAtEntry) {
        await handle.killTree(this.cancelGraceMs).catch(() => {});
        await handle.cleanup().catch(() => {});
        if (this.disposed) {
          return { ok: false, code: 'closed', message: 'Session disposed during spawn', requestId: input.inputId };
        }
        const failure = classifyFailure({ aborted: true, message: 'Prompt aborted' }, this.now());
        this.emitResponse(input.inputId, { status: 'rejected', code: 'unreachable', message: failure.message, failure });
        this.emitFrame('stream-json/turn_ended', { inputId: input.inputId }, [{ type: 'turn_ended', outcome: 'cancelled', failure }]);
        return { ok: false, code: 'cancelled', message: 'Prompt aborted', failure, requestId: input.inputId };
      }

      this.activateSpawnedTurn(input, ctx, spec, stdio, genAtEntry, handle, spawnStartedAtMs, spawnedAtMs, false);
      return { ok: true, requestId: input.inputId };
    } finally {
      this.spawning = false;
      if (this.pendingStartup === startupPromise) {
        this.pendingStartup = null;
      }
      resolveStartup();
    }
  }

  private createTurnContext(input: ResolvedPromptInput, turnIndex: number): StreamJsonTurnContext {
    return {
      input,
      externalSessionId: this._externalSessionId,
      turnIndex,
      ...(this.turnEnvOverride ? { turnEnv: this.turnEnvOverride } : {}),
    };
  }

  private createActiveTurnState(
    input: ResolvedPromptInput, turnIndex: number, abortGeneration: number,
    handle: SpawnedProcessHandle, adapter: StreamJsonLineAdapter,
    reusedProcess: boolean, spawnStartedAtMs: number, spawnedAtMs: number,
    warmFallbackStarted: boolean,
    existingFinished?: { promise: Promise<void>; resolve: () => void },
  ): ActiveTurnState {
    let resolveFinished = existingFinished?.resolve;
    const finishedPromise = existingFinished?.promise ?? new Promise<void>((resolve) => { resolveFinished = resolve; });
    return {
      inputId: input.inputId, input, turnIndex, abortGeneration, handle, adapter, reusedProcess,
      spawnStartedAtMs, spawnedAtMs, warmWriteConfirmed: false, warmFallbackStarted,
      sessionReadyEmitted: false, promptAcceptedEmitted: false, sawModelOrToolOutput: false,
      cancelRequested: false, teardownSuppressed: false, abortReason: null, turnEndedEmitted: false,
      emittedOutcome: null, lastFailure: null, stderrBuf: createBoundedStderrBuffer(MAX_CAPTURED_STDERR_BYTES), textBuf: createBoundedTurnTextBuffer(this.maxTurnTextBytes),
      sawStructuredJsonFrame: false, sawToolOrProtocolActivity: false, sawBusinessEvent: false, rawUnstructuredStdoutBytes: 0, rawUnstructuredStdoutParts: [],
      finalized: false, finishedPromise, resolveFinished: resolveFinished!, removeSignalListener: null,
    };
  }

  private attachTurnAbortSignal(turn: ActiveTurnState, extraSignal?: AbortSignal): void {
    const signals = [turn.input.signal, extraSignal].filter(
      (s, i, arr): s is AbortSignal => Boolean(s) && arr.indexOf(s) === i,
    );
    if (signals.length === 0) return;
    const onAbort = () => { void this.abort('stop'); };
    const cleanups: Array<() => void> = [];
    for (const signal of signals) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
      cleanups.push(() => signal.removeEventListener('abort', onAbort));
    }
    turn.removeSignalListener = () => {
      for (const fn of cleanups) fn();
    };
  }

  private writeInitialTurnStdin(
    child: SpawnedProcessHandle['child'],
    stdio: ProcessSpawnRequest['stdio'],
    spec: StreamJsonTurnSpawnSpec,
    usePersistentHandle: boolean,
  ): void {
    if (stdio !== 'pipe-all' || !child.stdin) return;
    if (!usePersistentHandle) {
      child.stdin.on('error', () => { /* Ignore EPIPE if child closed stdin early. */ });
    }
    if (spec.stdinPayload !== undefined) {
      if (spec.closeStdinAfterWrite) child.stdin.end(spec.stdinPayload, 'utf8');
      else child.stdin.write(spec.stdinPayload, 'utf8');
    } else if (spec.closeStdinAfterWrite) {
      child.stdin.end();
    }
  }

  private async spawnWithScopedSignal(
    spec: StreamJsonTurnSpawnSpec,
    stdio: ProcessSpawnRequest['stdio'],
    inputSignal?: AbortSignal,
  ): Promise<SpawnedProcessHandle> {
    // Scope the spawn AbortSignal to the spawn attempt so both persistent and one-shot spawns
    // react immediately to session abort()/dispose(), while decoupling persistent processes from
    // per-turn AbortSignal once spawn completes.
    const useScopedSpawnSignal =
      this.persistentStdin && stdio === 'pipe-all' && !spec.closeStdinAfterWrite;
    const spawnAc = new AbortController();
    const cleanups: Array<() => void> = [];
    const forward = (sig?: AbortSignal) => {
      if (!sig) return;
      if (sig.aborted) {
        if (!spawnAc.signal.aborted) spawnAc.abort(sig.reason);
        return;
      }
      const onAbort = () => {
        if (!spawnAc.signal.aborted) spawnAc.abort(sig.reason);
      };
      sig.addEventListener('abort', onAbort, { once: true });
      cleanups.push(() => sig.removeEventListener('abort', onAbort));
    };
    forward(inputSignal);
    if (spec.signal && spec.signal !== inputSignal) forward(spec.signal);
    const onSessionAbort = () => {
      if (!spawnAc.signal.aborted) spawnAc.abort('session_abort');
    };
    if (this.disposed) {
      if (!spawnAc.signal.aborted) spawnAc.abort('session_disposed');
    } else {
      this.teardownAbortListeners.add(onSessionAbort);
      cleanups.push(() => this.teardownAbortListeners.delete(onSessionAbort));
    }
    try {
      const env = useScopedSpawnSignal ? { ...spec.env } : spec.env;
      if (useScopedSpawnSignal) stripProxiedSessionLease(env);
      return await this.spawner.spawn({
        bin: spec.bin, args: spec.args, cwd: spec.cwd, env, stdio,
        signal: spawnAc.signal, onSpawn: spec.onSpawn,
      });
    } finally {
      for (const fn of cleanups) fn();
    }
  }

  private canTriggerWarmColdFallback(active: ActiveTurnState | null): active is ActiveTurnState {
    return Boolean(
      active &&
      active.reusedProcess &&
      !active.warmFallbackStarted &&
      !active.finalized &&
      !active.cancelRequested &&
      !this.disposed &&
      !active.turnEndedEmitted &&
      !active.sawStructuredJsonFrame &&
      !active.sawToolOrProtocolActivity &&
      !active.textBuf.hasChunks &&
      !active.input.signal?.aborted &&
      active.abortGeneration === this.abortGeneration,
    );
  }

  private scheduleColdFallback(active: ActiveTurnState, beforeRespawn: () => Promise<void>): void {
    if (active.warmFallbackStarted || active.finalized) return;
    active.warmFallbackStarted = true;
    active.finalized = true;
    this.detachTurnSignalListener(active);
    if (this.activeTurn === active) this.activeTurn = null;
    const fallbackPromise = (async () => {
      try {
        await beforeRespawn().catch(() => {});
        await this.respawnColdAfterWarmDeath(active);
      } finally {
        if (this.pendingWarmFallback === fallbackPromise!) {
          this.pendingWarmFallback = null;
        }
      }
    })();
    this.pendingWarmFallback = fallbackPromise;
  }

  private triggerWarmFallbackFromBrokenProc(proc: PersistentProcessState, active: ActiveTurnState): void {
    if (!this.canTriggerWarmColdFallback(active)) return;
    if (this.persistentProcess === proc) this.persistentProcess = null;
    this.scheduleColdFallback(active, () => this.shutdownPersistentProcess(proc));
  }

  private isPersistentProcessAlive(proc: PersistentProcessState | null): proc is PersistentProcessState {
    if (!proc || proc.exited || proc.closed || proc.stdinBroken) return false;
    const child = proc.handle.child;
    if (child.exitCode !== null || child.signalCode !== null || child.killed) return false;
    const stdin = child.stdin;
    if (!stdin || stdin.destroyed || stdin.writableEnded) return false;
    return true;
  }

  private emitStderrFrame(
    text: string,
    captureMeta?: { readonly capturedDroppedBytes?: number; readonly totalStderrDroppedBytes?: number },
  ): void {
    const sliced = sliceTextUtf8Safe(text, MAX_CAPTURED_STDERR_BYTES);
    const native: Record<string, unknown> = { text: sliced.text };
    if (sliced.droppedBytes > 0) {
      native.droppedBytes = sliced.droppedBytes;
    }
    if (captureMeta?.capturedDroppedBytes && captureMeta.capturedDroppedBytes > 0) {
      native.capturedDroppedBytes = captureMeta.capturedDroppedBytes;
    }
    if (captureMeta?.totalStderrDroppedBytes && captureMeta.totalStderrDroppedBytes > 0) {
      native.totalStderrDroppedBytes = captureMeta.totalStderrDroppedBytes;
    }
    this.emitFrame(
      'stream-json/stderr',
      native,
      sliced.text ? [{ type: 'stderr_chunk', text: sliced.text }] : [],
    );
  }

  private pushStderr(turn: ActiveTurnState, text: string): void {
    if (!text) return;
    const { droppedBytes } = turn.stderrBuf.push(text);
    this.emitStderrFrame(
      text,
      droppedBytes > 0
        ? { capturedDroppedBytes: droppedBytes, totalStderrDroppedBytes: turn.stderrBuf.droppedBytes }
        : undefined,
    );
  }

  private attachOneShotProcess(turn: ActiveTurnState, isRawTextStdout: boolean): void {
    const child = turn.handle.child;
    const { onStdoutData, flushStdout } = this.createStdoutReader(isRawTextStdout, () => turn);
    const stderrDecoder = new StringDecoder('utf8');
    const onStderrData = (chunk: Buffer | string) =>
      this.pushStderr(turn, typeof chunk === 'string' ? chunk : stderrDecoder.write(chunk));
    child.stdout?.on('data', onStdoutData);
    child.stderr?.on('data', onStderrData);

    let closeFallbackTimer: ReturnType<typeof setTimeout> | null = null;
    const finalizeTurn = (code: number | null, signal: NodeJS.Signals | null) => {
      if (turn.finalized) return;
      if (closeFallbackTimer) { clearTimeout(closeFallbackTimer); closeFallbackTimer = null; }
      child.stdout?.off('data', onStdoutData);
      child.stderr?.off('data', onStderrData);
      flushStdout(turn);
      const stderrTail = stderrDecoder.end();
      if (stderrTail) this.pushStderr(turn, stderrTail);
      child.stdin?.destroy();
      child.stdout?.destroy();
      child.stderr?.destroy();
      this.finalizeTurnOnProcessExit(turn, code, signal);
    };

    child.once('exit', (code, signal) => {
      if (turn.finalized) return;
      closeFallbackTimer = setTimeout(() => finalizeTurn(code, signal), EXIT_CLOSE_FALLBACK_MS);
      closeFallbackTimer.unref?.();
    });
    child.once('close', (code, signal) => finalizeTurn(code, signal));
    child.once('error', (err) => {
      if (!turn.lastFailure) turn.lastFailure = classifyFailure(err, this.now());
      finalizeTurn(child.exitCode, child.signalCode);
    });
  }

  private attachPersistentProcess(handle: SpawnedProcessHandle, isRawTextStdout: boolean): PersistentProcessState {
    const child = handle.child;
    let resolveExited!: () => void;
    const exitedPromise = new Promise<void>((resolve) => { resolveExited = resolve; });
    const { stdoutDecoder, stdoutParser, onStdoutData, flushStdout } = this.createStdoutReader(
      isRawTextStdout,
      () => this.activeTurnForHandle(handle),
    );
    const stderrDecoder = new StringDecoder('utf8');

    const onStderrData = (chunk: Buffer | string) => {
      const text = typeof chunk === 'string' ? chunk : stderrDecoder.write(chunk);
      if (!text) return;
      const active = this.activeTurnForHandle(handle);
      if (active) {
        this.pushStderr(active, text);
      } else {
        this.emitStderrFrame(text);
      }
    };
    const onStdinError = () => {
      proc.stdinBroken = true;
      const active = this.activeTurnForHandle(handle);
      if (this.canTriggerWarmColdFallback(active)) {
        this.triggerWarmFallbackFromBrokenProc(proc, active);
        return;
      }
      if (!active && this.persistentProcess === proc && !proc.closed) {
        this.persistentProcess = null;
        void this.shutdownPersistentProcess(proc).catch(() => {});
      }
    };
    const onStdinClose = () => {
      proc.stdinBroken = true;
      const active = this.activeTurnForHandle(handle);
      if (active && !active.warmWriteConfirmed && this.canTriggerWarmColdFallback(active)) {
        this.triggerWarmFallbackFromBrokenProc(proc, active);
        return;
      }
      if (!active && this.persistentProcess === proc && !proc.closed) {
        this.persistentProcess = null;
        void this.shutdownPersistentProcess(proc).catch(() => {});
      }
    };

    const onProcessClosed = (code: number | null, signal: NodeJS.Signals | null) => {
      if (proc.closed) return;
      proc.closed = true;
      proc.exited = true;
      if (proc.closeFallbackTimer) { clearTimeout(proc.closeFallbackTimer); proc.closeFallbackTimer = null; }
      if (proc.shutdownTimer) { clearTimeout(proc.shutdownTimer); proc.shutdownTimer = null; }
      proc.detachListeners();

      const active = this.activeTurnForHandle(handle);
      if (active) {
        flushStdout(active);
        const stderrTail = stderrDecoder.end();
        if (stderrTail) this.pushStderr(active, stderrTail);
      }
      child.stdin?.destroy();
      child.stdout?.destroy();
      child.stderr?.destroy();

      if (this.persistentProcess === proc) {
        this.persistentProcess = null;
      }
      this.lastExitCode = code;
      this.lastExitSignal = signal;

      if (active && !active.finalized) {
        if (this.canTriggerWarmColdFallback(active)) {
          this.scheduleColdFallback(active, () =>
            handle.cleanup().catch(() => {}).finally(() => {
              proc.resolveExited();
            }),
          );
          return;
        }
        this.finalizeTurnOnProcessExit(active, code, signal, () => proc.resolveExited());
      } else {
        void handle.cleanup().catch(() => {}).finally(() => {
          proc.resolveExited();
        });
      }
    };

    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      proc.exited = true;
      if (proc.closed) return;
      proc.closeFallbackTimer = setTimeout(() => onProcessClosed(code, signal), EXIT_CLOSE_FALLBACK_MS);
      proc.closeFallbackTimer.unref?.();
    };
    const onClose = (code: number | null, signal: NodeJS.Signals | null) => onProcessClosed(code, signal);
    const onError = (err: Error) => {
      const active = this.activeTurnForHandle(handle);
      if (active && !active.lastFailure) active.lastFailure = classifyFailure(err, this.now());
      onProcessClosed(child.exitCode, child.signalCode);
    };

    const proc: PersistentProcessState = {
      handle,
      isRawTextStdout,
      stdoutDecoder,
      stdoutParser,
      stderrDecoder,
      stdinBroken: false,
      closed: false,
      exited: false,
      closeFallbackTimer: null,
      shutdownTimer: null,
      exitedPromise,
      resolveExited,
      detachListeners: () => {
        child.stdout?.off('data', onStdoutData);
        child.stderr?.off('data', onStderrData);
        child.stdin?.off('error', onStdinError);
        child.stdin?.off('close', onStdinClose);
        child.off('exit', onExit);
        child.off('close', onClose);
        child.off('error', onError);
      },
    };

    child.stdout?.on('data', onStdoutData);
    child.stderr?.on('data', onStderrData);
    child.stdin?.on('error', onStdinError);
    child.stdin?.on('close', onStdinClose);
    child.once('exit', onExit);
    child.once('close', onClose);
    child.once('error', onError);
    return proc;
  }

  private async respawnColdAfterWarmDeath(deadWarmTurn: ActiveTurnState): Promise<void> {
    const input = deadWarmTurn.input;
    const genAtEntry = deadWarmTurn.abortGeneration;
    const emitCancelledAndFinish = (): void => {
      if (!this.disposed) {
        const failure = classifyFailure({ aborted: true, message: 'Prompt aborted' }, this.now());
        this.emitFrame('stream-json/turn_ended', { inputId: input.inputId }, [
          { type: 'turn_ended', outcome: 'cancelled', failure },
        ]);
      }
      deadWarmTurn.resolveFinished();
    };
    if (this.disposed || input.signal?.aborted || this.abortGeneration !== genAtEntry) {
      emitCancelledAndFinish();
      return;
    }

    const ctx = this.createTurnContext(input, deadWarmTurn.turnIndex);
    const spec = this.cfg.buildTurnSpawn(ctx);
    const stdio = spec.stdio ?? (spec.stdinPayload !== undefined ? 'pipe-all' : 'stdin-ignore');
    const spawnStartedAtMs = deadWarmTurn.spawnStartedAtMs;
    let handle: SpawnedProcessHandle;
    try {
      handle = await this.spawnWithScopedSignal(spec, stdio, input.signal);
    } catch (err: unknown) {
      if (!this.disposed) {
        const failure = classifyFailure(err, this.now());
        this.emitFrame('stream-json/turn_ended', { inputId: input.inputId }, [
          { type: 'turn_ended', outcome: failure.kind === 'cancelled' ? 'cancelled' : 'failed', failure },
        ]);
      }
      deadWarmTurn.resolveFinished();
      return;
    }
    const spawnedAtMs = this.now();

    if (this.disposed || input.signal?.aborted || this.abortGeneration !== genAtEntry) {
      await handle.killTree(this.cancelGraceMs).catch(() => {});
      await handle.cleanup().catch(() => {});
      emitCancelledAndFinish();
      return;
    }

    this.activateSpawnedTurn(
      input, ctx, spec, stdio, genAtEntry, handle, spawnStartedAtMs, spawnedAtMs, true,
      { promise: deadWarmTurn.finishedPromise, resolve: deadWarmTurn.resolveFinished },
    );
  }

  private completePersistentTurn(turn: ActiveTurnState): void {
    if (turn.finalized) return;
    turn.finalized = true;
    this.detachTurnSignalListener(turn);
    if (this.activeTurn === turn) this.activeTurn = null;
    turn.resolveFinished();
    if (!this.disposed && turn.emittedOutcome === 'completed' && this.pendingQueue.length > 0) {
      setImmediate(() => this.drainNextQueued());
    }
  }

  private detachPersistentProcessForShutdown(proc: PersistentProcessState | null): void {
    if (!proc) return;
    if (this.persistentProcess === proc) this.persistentProcess = null;
    const stdin = proc.handle.child.stdin;
    if (stdin && !stdin.destroyed && !stdin.writableEnded) {
      try { stdin.end(); } catch { /* ignore */ }
    }
    if (!proc.closed && !proc.exited && !proc.shutdownTimer) {
      const graceMs = Math.min(this.cancelGraceMs, 1_500);
      proc.shutdownTimer = setTimeout(() => {
        proc.shutdownTimer = null;
        if (!proc.closed && !proc.exited) {
          void proc.handle.killTree(this.cancelGraceMs).catch(() => {});
        }
      }, graceMs);
      proc.shutdownTimer.unref?.();
    }
  }

  private async shutdownPersistentProcess(proc: PersistentProcessState): Promise<void> {
    if (this.persistentProcess === proc) this.persistentProcess = null;
    if (proc.closed) {
      await waitBounded(proc.exitedPromise, 500);
      return;
    }
    const stdin = proc.handle.child.stdin;
    if (!proc.stdinBroken && stdin && !stdin.destroyed && !stdin.writableEnded) {
      try { stdin.end(); } catch { /* ignore */ }
      const gracefulWaitMs = Math.min(this.cancelGraceMs, 1_000);
      await waitBounded(proc.exitedPromise, gracefulWaitMs);
    }
    if (!proc.closed) {
      await proc.handle.killTree(this.cancelGraceMs).catch(() => {});
      await waitBounded(proc.exitedPromise, this.cancelGraceMs + 500);
    }
  }

  private finalizeTurnOnProcessExit(
    turn: ActiveTurnState,
    code: number | null,
    signal: NodeJS.Signals | null,
    onAfterCleanup?: () => void,
  ): void {
    if (turn.finalized) {
      onAfterCleanup?.();
      return;
    }
    turn.finalized = true;
    this.detachTurnSignalListener(turn);

    this.lastExitCode = code;
    this.lastExitSignal = signal;

    let outcome: 'completed' | 'cancelled' | 'failed' = 'completed';
    const stderrSummary = turn.stderrBuf.toString().trim();
    if (!turn.turnEndedEmitted) {
      let failure: ClassifiedFailure | undefined;
      if (turn.cancelRequested) outcome = 'cancelled';
      else if (turn.lastFailure) {
        outcome = 'failed';
        failure = this.enrichFailureWithStderr(turn, turn.lastFailure);
      } else if ((code !== null && code !== 0) || signal !== null) {
        const detailText = this.computeFailureDetailText(turn, stderrSummary);
        failure = classifyFailure(
          { message: detailText || undefined, exitCode: code, signal },
          this.now(),
        );
        outcome = failure.kind === 'cancelled' ? 'cancelled' : 'failed';
      } else {
        const hasAnyBusinessOutput =
          turn.sawBusinessEvent ||
          turn.textBuf.hasNonEmptyText;
        if (this.requireTerminalResultFrame || !hasAnyBusinessOutput) {
          const detailText = this.computeFailureDetailText(turn, stderrSummary);
          const unrecognizedJsonl = !this.requireTerminalResultFrame && turn.sawStructuredJsonFrame && !hasAnyBusinessOutput;
          const fallbackCode = unrecognizedJsonl ? 'unrecognized_jsonl_output' : 'missing_result_frame';
          const baseMsg = unrecognizedJsonl
            ? 'Stream-JSON process exited with code 0 without any recognized output events'
            : 'Stream-JSON process exited with code 0 without terminal result frame';
          const missingResultMessage = redactSecrets(
            detailText ? `${baseMsg}: ${detailText}` : baseMsg,
          );
          const classified = classifyFailure(
            { message: detailText || missingResultMessage, exitCode: 1, signal: null },
            this.now(),
          );
          if (!detailText) {
            failure = {
              ...classified,
              kind: 'runtime_exited',
              code: fallbackCode,
              message: missingResultMessage,
              retryable: !unrecognizedJsonl,
            };
          } else if (classified.kind === 'runtime_exited' || classified.kind === 'unknown') {
            failure = {
              ...classified,
              code: classified.code ?? fallbackCode,
              message: missingResultMessage,
            };
          } else {
            failure = classified;
          }
          outcome = failure.kind === 'cancelled' ? 'cancelled' : 'failed';
        }
      }
      turn.turnEndedEmitted = true;
      this.emitSessionReady(turn, {
        measured: false,
        readyAtMs: turn.spawnedAtMs,
        reason: 'exited_before_init',
      });
      const finalText = turn.textBuf.toString();
      this.emitFrame(
        'stream-json/turn_ended',
        {
          exitCode: code,
          signal,
          inputId: turn.inputId,
          ...(turn.stderrBuf.droppedBytes > 0 ? { stderrDroppedBytes: turn.stderrBuf.droppedBytes } : {}),
        },
        [{
          type: 'turn_ended', outcome,
          ...(failure ? { failure } : {}),
          ...(outcome === 'completed' && finalText ? { finalText } : {}),
        }],
      );
    } else if (turn.cancelRequested) outcome = 'cancelled';
    else if (turn.teardownSuppressed) outcome = turn.emittedOutcome ?? 'completed';
    else if (turn.emittedOutcome === 'failed' || turn.emittedOutcome === 'cancelled') outcome = turn.emittedOutcome;
    else if (turn.lastFailure || (code !== null && code !== 0) || signal !== null) {
      const failure = turn.lastFailure
        ? this.enrichFailureWithStderr(turn, turn.lastFailure)
        : classifyFailure(
            { message: stderrSummary.slice(0, 2000).trim() || undefined, exitCode: code, signal },
            this.now(),
          );
      turn.lastFailure = failure;
      turn.emittedOutcome = 'failed';
      outcome = 'failed';
      this.emitFrame('stream-json/turn_ended', { exitCode: code, signal, postResultExit: true, inputId: turn.inputId }, [{
        type: 'turn_ended',
        outcome: 'failed',
        failure,
      }]);
    }

    if (this.activeTurn === turn) this.activeTurn = null;
    const teardown = turn.handle.cleanup().catch(() => {}).finally(() => {
      this.pendingTeardowns.delete(teardown);
      turn.resolveFinished();
      onAfterCleanup?.();
      if (!this.disposed && outcome === 'completed' && this.pendingQueue.length > 0) setImmediate(() => this.drainNextQueued());
    });
    this.pendingTeardowns.add(teardown);
  }

  async queue(input: QueueInput): Promise<ControlOutcome> {
    if (this.disposed) return { ok: false, code: 'unreachable', message: 'Session is already disposed', requestId: input.inputId };
    this.emitRequest(input.inputId, { op: 'queue', inputId: input.inputId, text: input.text });
    this.pendingQueue.push(input);
    this.emitResponse(input.inputId, { status: 'accepted' });
    if (!this.activeTurn && !this.spawning) setImmediate(() => this.drainNextQueued());
    return { ok: true, requestId: input.inputId };
  }

  async withdraw(inputId: string): Promise<ControlOutcome> {
    this.emitRequest(inputId, { op: 'withdraw', inputId });
    const idx = this.pendingQueue.findIndex((item) => item.inputId === inputId);
    if (idx === -1) {
      this.emitResponse(inputId, { status: 'rejected', code: 'not_queued', message: `Input "${inputId}" is not queued` });
      return { ok: false, code: 'not_queued', message: `Input "${inputId}" is not queued`, requestId: inputId };
    }
    this.pendingQueue.splice(idx, 1);
    this.emitResponse(inputId, { status: 'accepted' });
    return { ok: true, requestId: inputId };
  }

  async abort(reason: CancelReason = 'stop'): Promise<ControlOutcome> {
    this.abortGeneration += 1;
    for (const wake of [...this.teardownAbortListeners]) wake();
    const requestId = randomUUID();
    this.emitRequest(requestId, { op: 'abort', reason });
    const turn = this.activeTurn;
    if (!turn) {
      if (this.pendingStartup || this.pendingWarmFallback) {
        const pending: Promise<void>[] = [];
        if (this.pendingStartup) pending.push(this.pendingStartup);
        if (this.pendingWarmFallback) pending.push(this.pendingWarmFallback);
        await waitBounded(Promise.all(pending).then(() => {}), this.cancelGraceMs + 1_000);
        this.emitResponse(requestId, { status: 'accepted' });
        return { ok: true, requestId };
      }
      this.emitResponse(requestId, { status: 'accepted', data: { noActiveTurn: true } });
      return { ok: true, code: 'no_active_turn', message: 'No active turn to abort', requestId };
    }
    await this.cancelActiveTurn(turn, reason, false);
    this.emitResponse(requestId, { status: 'accepted' });
    return { ok: true, requestId };
  }

  dispose(): Promise<void> {
    if (this.disposePromise) return this.disposePromise;
    this.disposePromise = this.disposeInternal();
    return this.disposePromise;
  }

  private async disposeInternal(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.abortGeneration += 1;
    for (const wake of [...this.teardownAbortListeners]) wake();
    this.teardownAbortListeners.clear();
    this.pendingQueue.length = 0;
    const turn = this.activeTurn;
    const idlePersistent = this.persistentProcess && (!turn || this.persistentProcess.handle !== turn.handle)
      ? this.persistentProcess
      : null;
    if (turn) {
      await this.cancelActiveTurn(turn, 'close', true);
    }
    if (this.pendingStartup) {
      await waitBounded(this.pendingStartup, this.cancelGraceMs + 1_000);
    }
    if (this.pendingWarmFallback) {
      await waitBounded(this.pendingWarmFallback, this.cancelGraceMs + 1_000);
    }
    if (this.activeTurn && this.activeTurn !== turn) {
      await this.cancelActiveTurn(this.activeTurn, 'close', true);
    }
    if (idlePersistent) {
      await this.shutdownPersistentProcess(idlePersistent).catch(() => {});
    }
    if (this.persistentProcess) {
      const leftover = this.persistentProcess;
      this.persistentProcess = null;
      await this.shutdownPersistentProcess(leftover).catch(() => {});
    }
    if (this.pendingTeardowns.size) {
      await waitBounded(Promise.all(this.pendingTeardowns).then(() => {}), this.cancelGraceMs + 1_000);
    }
    if (this.cfg.seededHome) await this.cfg.seededHome.cleanup().catch(() => {});
    this.notifyQueue.length = 0;
    if (!this.exitedEmitted) {
      this.exitedEmitted = true;
      const exitedRecord: RawRecord = {
        kind: 'response',
        sessionId: this.rootSessionId,
        agentPath: [],
        seq: ++this.seq,
        receivedAt: this.now(),
        requestId: 'dispose',
        body: { status: 'exited', exitCode: this.lastExitCode, signal: this.lastExitSignal },
      };
      this.retainStandalone(exitedRecord);
      const prevPublishing = this.publishing;
      this.publishing = true;
      try {
        this.deliverRecordToObservers(exitedRecord);
      } finally {
        this.publishing = prevPublishing;
      }
    }
    for (const obs of this.observers) {
      obs.pendingLive = null;
    }
    this.observers.clear();
    this.notifyQueue.length = 0;
  }

  private handleStdoutLine(turn: ActiveTurnState, adapter: StreamJsonLineAdapter, line: string): void {
    const lineNowMs = this.now();
    const parsed = adapter.parseLine(line, lineNowMs);
    const isEmptyFrame =
      parsed.frameType === 'agy/empty' ||
      parsed.frameType === 'claude/empty' ||
      parsed.frameType === 'codex/empty' ||
      line.trim().length === 0;
    const isUnstructuredRawLine =
      (parsed.frameType === 'agy/text' ||
        parsed.frameType === 'claude/text' ||
        parsed.frameType === 'codex/text') &&
      typeof parsed.native === 'string';
    if (!isEmptyFrame && !isUnstructuredRawLine) {
      turn.sawStructuredJsonFrame = true;
    }
    if (parsed.externalSessionId) this._externalSessionId = parsed.externalSessionId;
    if (
      parsed.failure &&
      !turn.turnEndedEmitted &&
      !(turn.cancelRequested && parsed.failure.kind !== 'account_fatal')
    ) {
      turn.lastFailure = parsed.failure;
    }
    const events: RuntimeEventBody[] = [];
    for (const rawEv of parsed.events) {
      const ev: RuntimeEventBody =
        rawEv.type === 'turn_ended' &&
        turn.cancelRequested &&
        rawEv.outcome === 'failed' &&
        rawEv.failure?.kind !== 'account_fatal'
          ? {
              type: 'turn_ended',
              outcome: 'cancelled',
              ...(rawEv.finalText !== undefined ? { finalText: rawEv.finalText } : {}),
            }
          : rawEv;
      if (ev.type === 'session_opened' && ev.externalSessionId) this._externalSessionId = ev.externalSessionId;
      if (
        ev.type === 'tool_started' ||
        ev.type === 'tool_updated' ||
        ev.type === 'tool_ended' ||
        ev.type === 'session_opened' ||
        ev.type === 'thinking_delta'
      ) {
        turn.sawToolOrProtocolActivity = true;
      }
      if (
        ev.type === 'tool_started' ||
        ev.type === 'tool_updated' ||
        ev.type === 'tool_ended' ||
        ev.type === 'artifact_produced' ||
        ev.type === 'task_started' ||
        ev.type === 'task_updated' ||
        ev.type === 'task_ended' ||
        (ev.type === 'thinking_delta' && ev.text.length > 0)
      ) {
        turn.sawBusinessEvent = true;
      }
      if (ev.type === 'text_delta' && !ev.provisional) turn.textBuf.push(ev.text);
      if (ev.type === 'turn_ended') {
        let effectiveEv = ev;
        if (ev.outcome === 'failed' && ev.failure) {
          const enrichedFailure = this.enrichFailureWithStderr(turn, ev.failure);
          turn.lastFailure = enrichedFailure;
          if (enrichedFailure !== ev.failure) {
            effectiveEv = { ...ev, failure: enrichedFailure };
          }
        } else if (ev.failure) {
          turn.lastFailure = ev.failure;
        }
        if (turn.turnEndedEmitted) continue;
        turn.turnEndedEmitted = true;
        turn.emittedOutcome = effectiveEv.outcome;
        if (effectiveEv.outcome === 'completed' || effectiveEv.outcome === 'cancelled') turn.lastFailure = null;
        const keepPersistentOpen = this.canKeepPersistentProcessOpen(turn, this.persistentProcess, effectiveEv.outcome);
        if (!keepPersistentOpen && turn.handle.child.stdin && !turn.handle.child.stdin.writableEnded) {
          turn.handle.child.stdin.end();
        }
        events.push(effectiveEv);
        continue;
      }
      events.push(ev);
    }
    if (
      isUnstructuredRawLine &&
      !turn.sawStructuredJsonFrame &&
      !turn.sawToolOrProtocolActivity &&
      turn.rawUnstructuredStdoutBytes < MAX_RAW_UNSTRUCTURED_STDOUT_BYTES
    ) {
      const chunk = line.trim();
      if (chunk) {
        const remaining = MAX_RAW_UNSTRUCTURED_STDOUT_BYTES - turn.rawUnstructuredStdoutBytes;
        const sliced = sliceTextUtf8Safe(chunk, remaining);
        if (sliced.bytes > 0) {
          turn.rawUnstructuredStdoutParts.push(sliced.text);
          turn.rawUnstructuredStdoutBytes += sliced.bytes;
        }
        if (sliced.droppedBytes > 0) {
          turn.rawUnstructuredStdoutBytes = MAX_RAW_UNSTRUCTURED_STDOUT_BYTES;
        }
      }
    }
    const hasModelOrToolEvent = events.some(
      (ev) =>
        (ev.type === 'text_delta' && !ev.provisional) ||
        ev.type === 'thinking_delta' ||
        ev.type === 'tool_started' ||
        ev.type === 'tool_updated' ||
        ev.type === 'tool_ended',
    );
    const hasTurnEndedEvent = events.some((ev) => ev.type === 'turn_ended');
    const hasSessionOpenedEvent = events.some((ev) => ev.type === 'session_opened');
    const sourceFrameType = parsed.frameType ?? 'stream-json/frame';

    const warmReadyAtMs = turn.warmWriteDoneAtMs ?? turn.spawnedAtMs;
    const emitMeasuredReady = (): void => {
      const readyAtMs = turn.reusedProcess ? warmReadyAtMs : lineNowMs;
      this.emitSessionReady(turn, {
        measured: true,
        readyAtMs,
        receivedAtMs: readyAtMs,
        sourceFrameType: turn.reusedProcess ? 'stream-json/persistent_reuse' : sourceFrameType,
      });
    };
    const emitFallbackReady = (reason: 'no_init_before_output' | 'no_init_before_exit', firstOutputAtMs?: number): void => {
      if (turn.reusedProcess) {
        this.emitSessionReady(turn, {
          measured: true,
          readyAtMs: warmReadyAtMs,
          receivedAtMs: warmReadyAtMs,
          sourceFrameType: 'stream-json/persistent_reuse',
          forceReusedFlag: true,
        });
      } else {
        this.emitSessionReady(turn, {
          measured: false,
          readyAtMs: turn.spawnedAtMs,
          receivedAtMs: lineNowMs,
          firstOutputAtMs,
          reason,
        });
      }
    };

    if (
      !turn.sessionReadyEmitted &&
      !turn.sawModelOrToolOutput &&
      !hasModelOrToolEvent &&
      !hasTurnEndedEvent &&
      (parsed.sessionReady === true || hasSessionOpenedEvent)
    ) {
      emitMeasuredReady();
    }

    if (
      parsed.promptAccepted === true &&
      !turn.promptAcceptedEmitted &&
      !turn.sawModelOrToolOutput &&
      !hasModelOrToolEvent &&
      !hasTurnEndedEvent
    ) {
      emitMeasuredReady();
      turn.promptAcceptedEmitted = true;
      const acceptedFrame: StreamJsonPromptAcceptedFrame = {
        inputId: turn.inputId,
        ...(turn.handle.pid !== undefined ? { pid: turn.handle.pid } : {}),
        acceptedAtMs: lineNowMs,
        sourceFrameType,
      };
      this.emitFrame('stream-json/prompt_accepted', acceptedFrame, [], lineNowMs);
    }

    if (hasModelOrToolEvent) {
      emitFallbackReady('no_init_before_output', lineNowMs);
      turn.sawModelOrToolOutput = true;
    } else if (hasTurnEndedEvent) {
      emitFallbackReady('no_init_before_exit');
    }

    if (events.length > 0 || parsed.native !== undefined) {
      this.emitFrame(sourceFrameType, parsed.native ?? line, events, lineNowMs);
    }

    if (hasTurnEndedEvent && this.persistentStdin && this.persistentProcess && this.persistentProcess.handle === turn.handle) {
      const procAfterEmit = this.persistentProcess;
      if (this.canKeepPersistentProcessOpen(turn, procAfterEmit, turn.emittedOutcome)) {
        this.completePersistentTurn(turn);
      } else {
        this.detachPersistentProcessForShutdown(procAfterEmit);
      }
    }
  }

  private drainNextQueued(): void {
    if (!this.disposed && !this.activeTurn && !this.spawning && !this.pendingWarmFallback && this.pendingQueue.length > 0) void this.prompt(this.pendingQueue.shift()!);
  }
  private emitFrame(frameType: string, native: unknown, events: readonly RuntimeEventBody[], receivedAt?: number): void {
    this.emitRecord({ kind: 'frame', sessionId: this.rootSessionId, agentPath: [], seq: ++this.seq, receivedAt: receivedAt ?? this.now(), frameType, native, events });
  }
  private emitRequest(id: string, body: ControlRequestBody): void {
    this.emitRecord({ kind: 'request', sessionId: this.rootSessionId, agentPath: [], seq: ++this.seq, receivedAt: this.now(), id, direction: 'toRuntime', body });
  }
  private emitResponse(requestId: string, body: ControlResponseBody): void {
    this.emitRecord({ kind: 'response', sessionId: this.rootSessionId, agentPath: [], seq: ++this.seq, receivedAt: this.now(), requestId, body });
  }
  private emitRecord(record: RawRecord): void {
    this.retainStandalone(record);
    this.notifyQueue.push(record);
    this.drainNotifications();
  }
  private drainNotifications(): void {
    if (this.publishing) return;
    this.publishing = true;
    try {
      while (this.notifyQueue.length > 0) {
        const record = this.notifyQueue.shift()!;
        this.deliverRecordToObservers(record);
      }
    } finally {
      this.publishing = false;
    }
  }
  private deliverRecordToObservers(record: RawRecord): void {
    for (const obs of [...this.observers]) {
      if (!this.observers.has(obs) || record.seq <= obs.highWater) continue;
      if (obs.replaying) {
        obs.pendingLive?.push(record);
      } else {
        this.safeInvoke(obs.fn, record);
      }
    }
  }
  private safeInvoke<T>(fn: (arg: T) => void, arg: T): void {
    try { fn(arg); } catch { /* isolate observer failures */ }
  }
}

export interface StreamJsonCliDriverOptions {
  readonly id?: string;
  readonly bin?: string;
  readonly baseArgs?: readonly string[];
  readonly defaultEnv?: NodeJS.ProcessEnv;
  readonly spawner?: ProcessSpawner;
  readonly cancelGraceMs?: number;
  readonly contextWindow?: number;
  readonly maxLineBytes?: number;
  /** Opt-in/out override for persistent multi-turn stdin reuse (when supported by the driver). */
  readonly persistentStdin?: boolean;
  readonly now?: () => number;
}

export interface StreamJsonCliDriverSpec {
  readonly defaultId: string;
  readonly continuationKey: string;
  readonly defaultBin: string;
  readonly binEnvVars: readonly string[];
  readonly capabilities: HarnessCapabilities;
  readonly providerConfigDir?: { readonly envVar: string; readonly subdir: string };
  readonly closeStdinAfterWrite?: boolean;
  readonly persistentStdin?: boolean;
  readonly requireTerminalResultFrame?: boolean;
  readonly maxStdinPayloadBytes?: number;
}

interface PrepareStreamJsonDriverEnvParams {
  readonly defaultEnv?: NodeJS.ProcessEnv;
  readonly extraBaseEnv?: Readonly<Record<string, string>>;
  readonly options: Pick<HarnessOpenOptions, 'env' | 'homeIsolation'>;
  readonly providerConfigDir?: { readonly envVar: string; readonly subdir: string };
}

export interface PreparedStreamJsonDriverEnv {
  readonly childEnv: NodeJS.ProcessEnv;
  readonly seededHome: SeededHomeHandle | null;
  resolveTurnEnv(turnEnvPatch?: NodeJS.ProcessEnv): NodeJS.ProcessEnv;
}

function shouldStripStreamJsonBaseEnvKey(key: string, fromBareProcessEnv: boolean): boolean {
  if (isAlwaysStrippedHostSecretKey(key) || isAlwaysStrippedNestedEnvKey(key)) return true;
  if (!fromBareProcessEnv) return false;
  const upper = key.toUpperCase();
  if (DEFAULT_STRIPPED_HOST_ENV_KEYS.has(upper)) return true;
  if (upper === 'LEAF_CTX_PROXY_SOCK' || upper === 'LEAF_BG_PROXY_SOCK') return true;
  return DEFAULT_STRIPPED_HOST_ENV_PREFIXES.some((prefix) => upper.startsWith(prefix.toUpperCase()));
}

function sanitizeStreamJsonOverlayEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue;
    if (isAlwaysStrippedHostSecretKey(key) || isAlwaysStrippedNestedEnvKey(key)) continue;
    out[key] = value;
  }
  return out;
}

/**
 * Shared SSOT for stdio stream-json driver env hygiene, HOME isolation, provider config dirs,
 * host control-plane secret/socket stripping, and per-turn `turnEnv` merging.
 */
export async function prepareStreamJsonDriverEnv(
  params: PrepareStreamJsonDriverEnvParams,
): Promise<PreparedStreamJsonDriverEnv> {
  const { options, providerConfigDir } = params;
  const fromBareProcessEnv = !params.defaultEnv;
  const rawBase = params.defaultEnv ?? process.env;
  const baseEnv: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(rawBase)) {
    if (value === undefined) continue;
    if (shouldStripStreamJsonBaseEnvKey(key, fromBareProcessEnv)) continue;
    baseEnv[key] = value;
  }
  if (params.extraBaseEnv) {
    Object.assign(baseEnv, sanitizeStreamJsonOverlayEnv(params.extraBaseEnv));
  }
  const sanitizedOptionsEnv = options.env ? sanitizeStreamJsonOverlayEnv(options.env) : undefined;
  let seededHome: SeededHomeHandle | null = null;
  const childEnv: NodeJS.ProcessEnv = options.homeIsolation
    ? (seededHome = await prepareSeededHome({ ...options.homeIsolation, baseEnv, extraEnv: sanitizedOptionsEnv })).env
    : { ...baseEnv, ...(sanitizedOptionsEnv ?? {}) };
  delete childEnv.LEAF_ROOT_TOKEN_SECRET;
  delete childEnv.LEAF_KERNEL_AUTH_TOKEN;
  if (nonEmptyString(childEnv.LEAF_CTX_PROXY_SOCK)) {
    delete childEnv.LEAF_KERNEL_SOCK;
  }

  const resolvedHome = nonEmptyString(childEnv.HOME);
  const homeIsolated =
    Boolean(seededHome && seededHome.mode !== 'inherit') ||
    Boolean(options.homeIsolation && options.homeIsolation.mode !== 'inherit') ||
    (nonEmptyString(sanitizedOptionsEnv?.HOME) !== null &&
      nonEmptyString(sanitizedOptionsEnv?.HOME) !== nonEmptyString(baseEnv.HOME));
  const explicitProviderConfigDir = providerConfigDir ? nonEmptyString(sanitizedOptionsEnv?.[providerConfigDir.envVar]) : null;
  if (
    providerConfigDir &&
    resolvedHome &&
    homeIsolated &&
    !explicitProviderConfigDir
  ) {
    childEnv[providerConfigDir.envVar] = path.join(resolvedHome, providerConfigDir.subdir);
  }
  if (providerConfigDir) {
    ensureProviderConfigDirBestEffort(childEnv[providerConfigDir.envVar]);
  }
  applyHeadlessPagerEnvInPlace(childEnv);

  const resolveTurnEnv = (turnEnvPatch?: NodeJS.ProcessEnv): NodeJS.ProcessEnv => {
    if (!turnEnvPatch) return childEnv;
    const sanitizedPatch = sanitizeStreamJsonOverlayEnv(turnEnvPatch);
    const turnEnv: NodeJS.ProcessEnv = seededHome
      ? seededHome.mode !== 'inherit'
        ? {
            ...seededHome.env,
            ...sanitizedPatch,
            HOME: seededHome.homeDir,
            ...(seededHome.env.XDG_CONFIG_HOME ? { XDG_CONFIG_HOME: seededHome.env.XDG_CONFIG_HOME } : {}),
            ...(seededHome.env.XDG_DATA_HOME ? { XDG_DATA_HOME: seededHome.env.XDG_DATA_HOME } : {}),
            ...(seededHome.env.XDG_CACHE_HOME ? { XDG_CACHE_HOME: seededHome.env.XDG_CACHE_HOME } : {}),
            ...(seededHome.env.XDG_STATE_HOME ? { XDG_STATE_HOME: seededHome.env.XDG_STATE_HOME } : {}),
            ...(seededHome.env.USERPROFILE ? { USERPROFILE: seededHome.env.USERPROFILE } : {}),
          }
        : { ...seededHome.env, ...sanitizedPatch }
      : { ...baseEnv, ...(sanitizedOptionsEnv ?? {}), ...sanitizedPatch };
    if (seededHome && seededHome.mode !== 'inherit' && options.homeIsolation?.applyAgyIsolationConfig) {
      applyAgyHomeEnv(turnEnv, seededHome.homeDir, options.homeIsolation.agyHostEnv);
    }
    delete turnEnv.LEAF_ROOT_TOKEN_SECRET;
    delete turnEnv.LEAF_KERNEL_AUTH_TOKEN;
    if (!('LEAF_ROOT_TOKEN' in sanitizedPatch)) delete turnEnv.LEAF_ROOT_TOKEN;
    if (nonEmptyString(turnEnv.LEAF_CTX_PROXY_SOCK)) {
      delete turnEnv.LEAF_KERNEL_SOCK;
    }
    if (providerConfigDir) {
      const explicitTurnConfigDir = nonEmptyString(sanitizedPatch[providerConfigDir.envVar]);
      if (seededHome && seededHome.mode !== 'inherit') {
        turnEnv.HOME = seededHome.homeDir;
        turnEnv[providerConfigDir.envVar] =
          explicitTurnConfigDir ?? explicitProviderConfigDir ?? path.join(seededHome.homeDir, providerConfigDir.subdir);
      } else {
        if (!nonEmptyString(sanitizedPatch.HOME) && resolvedHome) turnEnv.HOME = resolvedHome;
        const turnHome = nonEmptyString(turnEnv.HOME);
        const turnHomeIsolated =
          homeIsolated || (turnHome !== null && turnHome !== nonEmptyString(baseEnv.HOME));
        if (
          turnHome &&
          turnHomeIsolated &&
          !explicitTurnConfigDir &&
          !explicitProviderConfigDir
        ) {
          turnEnv[providerConfigDir.envVar] = path.join(turnHome, providerConfigDir.subdir);
        } else if (!explicitTurnConfigDir && childEnv[providerConfigDir.envVar]) {
          turnEnv[providerConfigDir.envVar] = childEnv[providerConfigDir.envVar];
        }
      }
      ensureProviderConfigDirBestEffort(turnEnv[providerConfigDir.envVar]);
    }
    applyHeadlessPagerEnvInPlace(turnEnv);
    return turnEnv;
  };

  return { childEnv, seededHome, resolveTurnEnv };
}

/** Shared HarnessDriver base for stdio stream-json CLI drivers (bin probing, secret/proxy env hygiene, HOME isolation, and turn spawning). */
export abstract class StreamJsonCliDriverBase implements HarnessDriver {
  readonly id: string;
  readonly transport = 'stdio' as const;
  readonly continuationKey: string;
  protected readonly opts: StreamJsonCliDriverOptions;
  protected readonly baseArgs: readonly string[];
  private readonly defaultSpawner: ProcessSpawner;
  private readonly spec: StreamJsonCliDriverSpec;

  constructor(spec: StreamJsonCliDriverSpec, opts: StreamJsonCliDriverOptions = {}) {
    this.spec = spec;
    this.opts = opts;
    this.id = opts.id ?? spec.defaultId;
    this.continuationKey = spec.continuationKey;
    this.baseArgs = opts.baseArgs ? [...opts.baseArgs] : [];
    this.defaultSpawner = opts.spawner ?? DEFAULT_LOCAL_SPAWNER;
  }

  private resolveBin(env: NodeJS.ProcessEnv): string {
    const explicit = nonEmptyString(this.opts.bin);
    if (explicit) return explicit;
    for (const key of this.spec.binEnvVars) {
      const candidate = nonEmptyString(env[key]);
      if (candidate) return candidate;
    }
    return this.spec.defaultBin;
  }

  abstract matchesModel(model: string): boolean;
  abstract normalizeModel(model: string): string;
  protected abstract buildTurnArgs(
    ctx: StreamJsonTurnContext,
    options: HarnessOpenOptions,
    spawner: ProcessSpawner,
  ): string[];
  protected abstract createLineAdapter(): StreamJsonLineAdapter;
  protected formatStdinPayload(text: string): string {
    return text;
  }
  protected async afterPrepareEnv(
    _preparedEnv: PreparedStreamJsonDriverEnv,
    _options: HarnessOpenOptions,
  ): Promise<void> {}

  async probe(env: NodeJS.ProcessEnv = process.env): Promise<DriverInstallation> {
    const merged = this.opts.defaultEnv ? { ...this.opts.defaultEnv, ...env } : env;
    const resolved = lookPath(this.resolveBin(merged), { env: merged });
    return {
      driverId: this.id,
      transport: this.transport,
      available: resolved !== null,
      ...(resolved ? { binPath: resolved } : { missReason: 'not_on_path' }),
    };
  }

  capabilities(_installation: DriverInstallation): HarnessCapabilities {
    return this.spec.capabilities;
  }

  async open(options: HarnessOpenOptions): Promise<HarnessSessionSpi> {
    const spawner = options.spawner ?? this.defaultSpawner;
    assertSupportedOpenOptions(
      this.id,
      this.spec.capabilities,
      { ...options, spawner },
      { hostSandboxMechanism: 'spawner' },
    );
    const preparedEnv = await prepareStreamJsonDriverEnv({
      defaultEnv: this.opts.defaultEnv,
      options,
      providerConfigDir: this.spec.providerConfigDir,
    });
    if (preparedEnv.seededHome?.agyProfileDir) {
      options = { ...options, agyProfileDir: preparedEnv.seededHome.agyProfileDir };
    }
    await this.afterPrepareEnv(preparedEnv, options);

    const bin = this.resolveBin(preparedEnv.childEnv);
    return new StreamJsonSessionSpi({
      driverId: this.id,
      capabilities: this.spec.capabilities,
      initialExternalSessionId: options.sessionId ?? null,
      spawner,
      seededHome: preparedEnv.seededHome,
      cancelGraceMs: this.opts.cancelGraceMs,
      maxLineBytes: this.opts.maxLineBytes,
      ...(this.opts.now ? { now: this.opts.now } : {}),
      ...(this.spec.persistentStdin ? { persistentStdin: true } : {}),
      ...(this.spec.requireTerminalResultFrame ? { requireTerminalResultFrame: true } : {}),
      buildTurnSpawn: (ctx) => {
        const turnEnv = preparedEnv.resolveTurnEnv(ctx.turnEnv);
        return {
          bin,
          args: [...this.baseArgs, ...this.buildTurnArgs(ctx, options, spawner)],
          cwd: options.cwd,
          env: turnEnv,
          stdio: 'pipe-all',
          stdinPayload: this.formatStdinPayload(ctx.input.text),
          ...(this.spec.maxStdinPayloadBytes !== undefined ? { maxStdinPayloadBytes: this.spec.maxStdinPayloadBytes } : {}),
          ...(this.spec.closeStdinAfterWrite ? { closeStdinAfterWrite: true } : {}),
          signal: options.signal,
        };
      },
      createLineAdapter: () => this.createLineAdapter(),
    });
  }
}
