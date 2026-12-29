// Provider error classification, Retry-After parsing, backoff retry, and ConcurrencyGate.
// Delegates failure classification and Retry-After / reset-delay parsing to `@leaf/harness` SSOT.

import {
  classifyFailure,
  extractBodyRetryAfterMs as extractHarnessBodyRetryAfterMs,
  parseRetryAfterHeaderMs,
} from '../../../harness/src/contracts/failure.ts';
import type { KeyPoolExhaustedError } from './key-pool.ts';

export type FailureKind = 'throttle' | 'transport' | 'auth' | 'context_length' | 'request' | 'aborted' | 'unknown';
export type RetryRule = 'wait' | 'backoff' | 'never';

export interface ClassifiedError {
  kind: FailureKind;
  retryable: boolean;
  rule: RetryRule;
  provider?: string;
  status?: number;
  retryAfterMs?: number;
  /** Stable marker for callers that need to hold on billing exhaustion while retaining the legacy kind. */
  billing?: true;
  message: string;
}
export interface RetryAttemptInfo { attempt: number; maxRetries: number; delayMs: number; classified: ClassifiedError; }
export interface RetryOptions {
  maxRetries?: number; baseDelayMs?: number; maxDelayMs?: number; jitterRatio?: number;
  provider?: string; signal?: AbortSignal; onRetry?: (info: RetryAttemptInfo) => void; random?: () => number;
}
export interface ConcurrencyGateOptions { maxConcurrent?: number; minIntervalMs?: number; now?: () => number; }
export interface ConcurrencyGateStats { active: number; maxConcurrent: number; queued: number; cooldownUntil: number; totalAcquired: number; totalCooldowns: number; }

export class ProviderHttpError extends Error {
  readonly provider: string; readonly status: number; readonly body: string;
  readonly retryAfterMs?: number; readonly headers: Record<string, string>;
  constructor(opts: { provider: string; status: number; body: string; retryAfterMs?: number; headers?: Record<string, string> }) {
    super(`${opts.provider} HTTP ${opts.status}: ${opts.body.length > 400 ? `${opts.body.slice(0, 400)}...` : opts.body}`);
    this.name = 'ProviderHttpError';
    this.provider = opts.provider; this.status = opts.status; this.body = opts.body;
    this.retryAfterMs = opts.retryAfterMs; this.headers = opts.headers ?? {};
  }
}

export class StreamTruncatedError extends Error {
  readonly provider: string; readonly reason: string;
  constructor(provider: string, reason = 'SSE stream ended before terminal event') {
    super(`${provider} stream truncated: ${reason}`);
    this.name = 'StreamTruncatedError';
    this.provider = provider; this.reason = reason;
  }
}

const TRANSIENT_HTTP_STATUSES = new Set([408, 500, 502, 503, 504, 520, 521, 522, 523, 524]);
const EXTRA_PI_AUTH_RE = /\b(?:permission_(?:error|denied)|model_access_denied|forbidden)\b/i;
const MODEL_PERMISSION_RE =
  /\b(?:permission_(?:error|denied)|model_access_denied|forbidden|does\s+not\s+have\s+access\s+to\s+model|model.*not\s+allowed|not\s+authorized\s+to\s+access.*model|insufficient\s+permissions?)\b|无权(?:访问|调用)|模型权限/i;
const INVALID_CREDENTIAL_RE =
  /\b(?:invalid[_\s-]?api[_\s-]?key|incorrect[_\s-]?api[_\s-]?key|authentication[_\s-]?error|unauthenticated|unauthorized|invalid[_\s-]?token|expired[_\s-]?token)\b/i;

export function isModelPermissionError(
  classified: Pick<ClassifiedError, 'kind' | 'status' | 'message'> | null | undefined,
  rawText?: string,
): boolean {
  if (!classified) return false;
  const text = `${classified.message ?? ''} ${rawText ?? ''}`;
  if (classified.status === 403) {
    return !INVALID_CREDENTIAL_RE.test(text) || MODEL_PERMISSION_RE.test(text);
  }
  if (classified.status === 401) return false;
  return classified.kind === 'auth' && MODEL_PERMISSION_RE.test(text) && !INVALID_CREDENTIAL_RE.test(text);
}

function parseNonNegNumber(raw: string | null | undefined): number | undefined {
  const s = raw?.trim();
  if (!s || !/^\d+(?:\.\d+)?$/.test(s)) return undefined;
  const n = Number(s);
  return Number.isFinite(n) && n >= 0 ? n : undefined;
}

export function parseRetryAfterMs(value: string | null | undefined, now = Date.now()): number | undefined {
  return parseRetryAfterHeaderMs(value, now);
}

export function extractRetryAfterMs(headers: Headers | Record<string, string | undefined> | undefined, now = Date.now()): number | undefined {
  if (!headers) return undefined;
  const get = (n: string) => (headers instanceof Headers ? headers.get(n) : Object.entries(headers).find(([k]) => k.toLowerCase() === n)?.[1]);
  const ms = parseNonNegNumber(get('retry-after-ms'));
  return ms !== undefined ? Math.ceil(ms) : (parseRetryAfterMs(get('retry-after'), now) ?? parseRetryAfterMs(get('x-ratelimit-reset-after'), now));
}

export function extractBodyRetryAfterMs(body: string | null | undefined): number | undefined {
  return extractHarnessBodyRetryAfterMs(body);
}

function mk(kind: FailureKind, message: string, provider?: string, status?: number, retryAfterMs?: number, billing = false): ClassifiedError {
  const rule: RetryRule = kind === 'throttle' ? 'wait' : kind === 'transport' ? 'backoff' : 'never';
  return {
    kind, retryable: rule !== 'never', rule, provider,
    ...(status !== undefined ? { status } : {}),
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    ...(billing ? { billing: true as const } : {}),
    message,
  };
}

function isExplicitAbortError(err: unknown): boolean {
  if (err instanceof DOMException && err.name === 'AbortError') return true;
  if (!(err instanceof Error)) return false;
  const code = (err as NodeJS.ErrnoException).code;
  return err.name === 'AbortError' || code === 'ABORT_ERR' || code === 'ERR_CANCELED';
}

function extractNestedMessage(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  const rec = err as NodeJS.ErrnoException & { cause?: unknown };
  const parts = [err.message, rec.code];
  if (rec.cause instanceof Error) parts.push(rec.cause.message, (rec.cause as NodeJS.ErrnoException).code);
  else if (typeof rec.cause === 'string') parts.push(rec.cause);
  return parts.filter(Boolean).join(' ');
}

function classifyHttpStatus(status: number, body: string, provider?: string, retryAfterMs?: number): ClassifiedError {
  const h = classifyFailure({ message: body, httpStatus: status });
  const effectiveRetryAfterMs = retryAfterMs ?? h.retryAfterMs ?? extractHarnessBodyRetryAfterMs(body);
  if (status === 407 || h.proxyError) return mk('transport', body, provider, status, effectiveRetryAfterMs);
  if (status === 402 || h.kind === 'billing') return mk('unknown', body, provider, status, undefined, true);
  if (status === 429 || status === 529 || h.kind === 'rate_limited' || h.kind === 'quota') {
    return mk('throttle', body, provider, status, effectiveRetryAfterMs);
  }
  if (
    h.kind === 'account_fatal' ||
    h.kind === 'auth' ||
    status === 401 ||
    status === 403 ||
    (status >= 400 && status < 500 && EXTRA_PI_AUTH_RE.test(body))
  ) {
    return mk('auth', body, provider, status);
  }
  if (h.kind === 'context_length' || status === 413) return mk('context_length', body, provider, status);
  if (TRANSIENT_HTTP_STATUSES.has(status) || (status < 500 && h.kind === 'provider')) {
    return mk('transport', body, provider, status, effectiveRetryAfterMs);
  }
  if (h.kind === 'overloaded') return mk('throttle', body, provider, status, effectiveRetryAfterMs);
  // Fatal client/request errors (HTTP 400, 404, 422, etc.) are hard-locked to 0 retries (rule: 'never').
  return status >= 400 && status < 500 ? mk('request', body, provider, status) : mk('unknown', body, provider, status);
}

function isKeyPoolExhaustedError(err: unknown): err is KeyPoolExhaustedError {
  return err instanceof Error && err.name === 'KeyPoolExhaustedError';
}

// A slot can become available while another request is in flight, but each
// generate() may try it only once. Let the next turn retry after a short pause.
const KEY_POOL_RETRY_MS = 1_000;

function classifyKeyPoolExhaustion(err: KeyPoolExhaustedError, provider?: string): ClassifiedError {
  const slots = Array.isArray(err.slots) ? err.slots : [];
  // An empty pool or permanently disabled credentials require configuration changes.
  if (slots.every(s => s.state === 'disabled_auth' || s.state === 'disabled_revoked')) {
    const authStatus = slots.find(s => s.lastFailureStatus === 401 || s.lastFailureStatus === 403)?.lastFailureStatus;
    return mk('auth', err.message, err.provider || provider, authStatus);
  }
  let delay = err.retryAfterMs !== undefined && err.retryAfterMs > 0 ? err.retryAfterMs : Infinity;
  let hasActive = false;
  let hasTransport = false;
  let hasNonTransport = false;
  let transportStatus: number | undefined;
  for (const slot of slots) {
    if (slot.state === 'disabled_auth' || slot.state === 'disabled_revoked') continue;
    if (slot.state === 'active') {
      hasActive = true;
      delay = Math.min(delay, KEY_POOL_RETRY_MS);
    } else {
      if ((slot.state === 'cooldown' || slot.state === 'probing') && slot.cooldownRemainingMs > 0) {
        delay = Math.min(delay, slot.cooldownRemainingMs);
      }
      if (slot.lastFailureReason === 'transport') {
        hasTransport = true;
        if (transportStatus === undefined && slot.lastFailureStatus !== undefined) {
          transportStatus = slot.lastFailureStatus;
        }
      } else {
        hasNonTransport = true;
      }
    }
  }
  const effectiveDelay = Number.isFinite(delay) ? delay : KEY_POOL_RETRY_MS;
  if (!hasActive && hasTransport && !hasNonTransport) {
    return mk('transport', err.message, err.provider || provider, transportStatus, effectiveDelay);
  }
  return mk('throttle', err.message, err.provider || provider, 429, effectiveDelay);
}

export function isSpendCheckpointFailure(err: unknown): boolean {
  return err instanceof Error && (err as NodeJS.ErrnoException).code === 'SPEND_CHECKPOINT_FAILED';
}

export function classifyError(err: unknown, provider?: string): ClassifiedError {
  // Local dispatch/accounting failures must never trigger provider retry or key failover,
  // even when the nested checkpoint error looks like a transport failure.
  const code = err instanceof Error ? (err as NodeJS.ErrnoException).code : undefined;
  if (code === 'SPEND_CHECKPOINT_FAILED' || code === 'WORKSPACE_BUDGET_BLOCKED') return mk('unknown', code, provider);
  if (err instanceof StreamTruncatedError) return mk('transport', err.message, err.provider || provider);
  if (err instanceof ProviderHttpError) return classifyHttpStatus(err.status, err.body, err.provider || provider, err.retryAfterMs);
  if (isKeyPoolExhaustedError(err)) return classifyKeyPoolExhaustion(err, provider);
  if (isExplicitAbortError(err)) return mk('aborted', err instanceof Error ? err.message : String(err), provider);

  const text = extractNestedMessage(err);
  if (
    (err && typeof err === 'object' && (err as { code?: unknown }).code === 'PI_AI_NOT_INSTALLED') ||
    /Cannot resolve @earendil-works\/pi-ai/i.test(text)
  ) {
    return mk('unknown', text, provider);
  }
  if (err && typeof err === 'object' && 'status' in err && typeof (err as { status?: unknown }).status === 'number') {
    const rec = err as { status: number; retryAfterMs?: unknown };
    return classifyHttpStatus(rec.status, text, provider, typeof rec.retryAfterMs === 'number' ? rec.retryAfterMs : undefined);
  }

  const h = classifyFailure({ message: text, code });
  if (h.httpStatus !== undefined) return classifyHttpStatus(h.httpStatus, text, provider, h.retryAfterMs);
  if (h.kind === 'context_length') return mk('context_length', text, provider);
  if (h.invalidRequest) return mk('request', text, provider);
  if (h.kind === 'rate_limited' || h.kind === 'overloaded' || h.kind === 'quota') {
    return mk('throttle', text, provider, undefined, h.retryAfterMs);
  }
  if (h.kind === 'provider') return mk('transport', text, provider, undefined, h.retryAfterMs);
  if (h.kind === 'billing') return mk('unknown', text, provider, h.httpStatus, h.retryAfterMs, true);
  if (h.kind === 'auth' || h.kind === 'account_fatal' || EXTRA_PI_AUTH_RE.test(text)) return mk('auth', text, provider);
  if (h.kind === 'cancelled') return mk('aborted', text, provider);
  return mk('unknown', text, provider);
}

export function isFatalActorRequestError(err: unknown, provider?: string): boolean {
  return classifyError(err, provider).kind === 'request';
}

export function computeBackoffMs(attempt: number, classified: ClassifiedError, opts: Pick<RetryOptions, 'baseDelayMs' | 'maxDelayMs' | 'jitterRatio' | 'random'> = {}): number {
  const maxDelayMs = opts.maxDelayMs ?? 30_000;
  if (classified.retryAfterMs !== undefined && classified.retryAfterMs >= 0) return Math.min(maxDelayMs, classified.retryAfterMs);
  const exp = Math.min(maxDelayMs, (opts.baseDelayMs ?? 250) * 2 ** Math.max(0, attempt));
  const jitterRatio = opts.jitterRatio ?? 0.2;
  if (jitterRatio <= 0) return Math.round(exp);
  const delta = exp * jitterRatio;
  return Math.max(0, Math.min(maxDelayMs, Math.round(exp - delta + (opts.random ?? Math.random)() * 2 * delta)));
}

function makeAbortError(reason?: unknown): Error {
  if (reason instanceof Error) return reason;
  const err = new Error(typeof reason === 'string' && reason.length > 0 ? reason : 'Request aborted');
  err.name = 'AbortError';
  return err;
}

export function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(makeAbortError(signal.reason));
  if (ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => { clearTimeout(timer); reject(makeAbortError(signal?.reason)); };
    const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export async function withRetry<T>(fn: (attempt: number) => Promise<T>, opts: RetryOptions = {}): Promise<T> {
  const maxRetries = Math.max(0, opts.maxRetries ?? 3);
  for (let attempt = 0; ; attempt += 1) {
    if (opts.signal?.aborted) throw makeAbortError(opts.signal.reason);
    try {
      return await fn(attempt);
    } catch (err) {
      // Losing the checkpoint error here makes the outer turn retry a paid input.
      if (isSpendCheckpointFailure(err)) throw err;
      if (opts.signal?.aborted) throw makeAbortError(opts.signal.reason);
      const classified = classifyError(err, opts.provider);
      if (!classified.retryable || attempt >= maxRetries) throw err;
      const delayMs = computeBackoffMs(attempt, classified, opts);
      opts.onRetry?.({ attempt: attempt + 1, maxRetries, delayMs, classified });
      await sleepWithAbort(delayMs, opts.signal);
    }
  }
}

interface GateWaiter { resolve: (release: () => void) => void; reject: (err: Error) => void; signal?: AbortSignal; onAbort?: () => void; }

export class ConcurrencyGate {
  readonly maxConcurrent: number; readonly minIntervalMs: number; private readonly now: () => number;
  private active = 0; private lastStartAt = 0; private cooldownUntil = 0;
  private totalAcquired = 0; private totalCooldowns = 0;
  private readonly queue: GateWaiter[] = []; private drainTimer: NodeJS.Timeout | null = null;

  constructor(opts: ConcurrencyGateOptions = {}) {
    this.maxConcurrent = Math.max(1, opts.maxConcurrent ?? 4);
    this.minIntervalMs = Math.max(0, opts.minIntervalMs ?? 0);
    this.now = opts.now ?? Date.now;
  }

  cooldown(ms: number): void {
    if (ms <= 0) return;
    const target = this.now() + ms;
    if (target > this.cooldownUntil) { this.cooldownUntil = target; this.totalCooldowns += 1; this.scheduleDrain(); }
  }
  async acquire(signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted) throw makeAbortError(signal.reason);
    if (this.active < this.maxConcurrent && this.queue.length === 0 && this.readyWaitMs() === 0) return this.grant();
    return new Promise<() => void>((resolve, reject) => {
      const w: GateWaiter = { resolve, reject, signal };
      if (signal) {
        w.onAbort = () => { const idx = this.queue.indexOf(w); if (idx !== -1) this.queue.splice(idx, 1); reject(makeAbortError(signal.reason)); };
        signal.addEventListener('abort', w.onAbort, { once: true });
      }
      this.queue.push(w);
      this.scheduleDrain();
    });
  }
  async run<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const release = await this.acquire(signal);
    try { return await fn(); } finally { release(); }
  }
  stats(): ConcurrencyGateStats {
    return { active: this.active, maxConcurrent: this.maxConcurrent, queued: this.queue.length, cooldownUntil: this.cooldownUntil, totalAcquired: this.totalAcquired, totalCooldowns: this.totalCooldowns };
  }
  private readyWaitMs(): number {
    const now = this.now();
    const pacingUntil = this.minIntervalMs > 0 && this.lastStartAt > 0 ? this.lastStartAt + this.minIntervalMs : 0;
    return Math.max(0, this.cooldownUntil - now, pacingUntil - now);
  }
  private grant(): () => void {
    this.active += 1; this.lastStartAt = this.now(); this.totalAcquired += 1;
    let released = false;
    return () => { if (released) return; released = true; this.active = Math.max(0, this.active - 1); this.drain(); };
  }
  private scheduleDrain(): void {
    if (this.queue.length === 0 || this.active >= this.maxConcurrent) return;
    const waitMs = this.readyWaitMs();
    if (waitMs === 0) return this.drain();
    if (this.drainTimer !== null) clearTimeout(this.drainTimer);
    this.drainTimer = setTimeout(() => { this.drainTimer = null; this.drain(); }, waitMs);
  }
  private drain(): void {
    if (this.drainTimer !== null) { clearTimeout(this.drainTimer); this.drainTimer = null; }
    while (this.queue.length > 0 && this.active < this.maxConcurrent) {
      if (this.readyWaitMs() > 0) return this.scheduleDrain();
      const w = this.queue.shift()!;
      if (w.signal && w.onAbort) w.signal.removeEventListener('abort', w.onAbort);
      if (w.signal?.aborted) w.reject(makeAbortError(w.signal.reason));
      else w.resolve(this.grant());
    }
  }
}
