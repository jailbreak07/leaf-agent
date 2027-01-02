import {
  SsrfBlockedError,
  checkResolvedDnsForSsrf,
  fetchWithSsrfGuard,
  findBlockedProbeAddressReason,
  findBlockedPublicAddressReason,
  type DnsLookupAllFn,
  type GuardedFetchResult,
} from '@leaf/platform/ssrf';
import type { ResolvedFeishuConfig } from './types.ts';

export class FeishuApiError extends Error {
  readonly code: string;
  readonly httpStatus?: number;
  readonly feishuCode?: number;
  readonly retryable: boolean;
  readonly retryAfterMs?: number;
  constructor(
    code: string,
    message: string,
    opts: { httpStatus?: number; feishuCode?: number; retryable?: boolean; retryAfterMs?: number } = {},
  ) {
    super(message);
    this.name = 'FeishuApiError';
    this.code = code;
    this.httpStatus = opts.httpStatus;
    this.feishuCode = opts.feishuCode;
    this.retryable = opts.retryable ?? false;
    this.retryAfterMs = opts.retryAfterMs;
  }
}

const FEISHU_RATE_LIMIT_CODES = new Set<number>([99991400, 11232]);
const FEISHU_INVALID_TOKEN_CODES = new Set<number>([
  99991661,
  99991663,
  99991664,
  99991668,
  99991677,
]);

export function isFeishuRateLimitCode(code: unknown): boolean {
  return typeof code === 'number' && FEISHU_RATE_LIMIT_CODES.has(code);
}

export function isFeishuInvalidTokenResponse(
  httpStatus: number | undefined,
  feishuCode: unknown,
): boolean {
  return (
    httpStatus === 401 ||
    (typeof feishuCode === 'number' && FEISHU_INVALID_TOKEN_CODES.has(feishuCode))
  );
}

export function normalizePositiveTimeoutMs(raw: number | undefined, minMs = 10): number | undefined {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) {
    return undefined;
  }
  return Math.max(minMs, Math.floor(raw));
}

export function resolvePositiveTimeoutMs(
  explicitMs: number | undefined,
  configuredMs: number | undefined,
  fallbackMs: number,
  minMs = 10,
): number {
  return (
    normalizePositiveTimeoutMs(explicitMs, minMs) ??
    normalizePositiveTimeoutMs(configuredMs, minMs) ??
    Math.max(minMs, Math.floor(fallbackMs))
  );
}

export function createFeishuTimeoutError(label: string, timeoutMs: number): FeishuApiError {
  return new FeishuApiError('FEISHU_TIMEOUT', `Feishu ${label} timed out after ${timeoutMs}ms`, {
    retryable: true,
  });
}

export function createFeishuAbortError(label: string, reason?: unknown): FeishuApiError {
  if (reason instanceof FeishuApiError) {
    return reason;
  }
  return new FeishuApiError('FEISHU_ABORTED', `Feishu ${label} aborted`, {
    retryable: false,
  });
}

export interface FeishuRequestAbortScope {
  readonly signal: AbortSignal;
  readonly timedOut: boolean;
  readonly externalAborted: boolean;
  readonly timeoutMs: number | undefined;
  createError: () => FeishuApiError;
  refreshTimeout: () => void;
  cleanup: () => void;
}

export function createRequestAbortScope(opts: {
  label: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}): FeishuRequestAbortScope {
  const { label } = opts;
  const timeoutMs = normalizePositiveTimeoutMs(opts.timeoutMs);
  const externalSignal = opts.signal;
  const controller = new AbortController();

  let localTimedOut = false;
  let externalAborted = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let onExternalAbort: (() => void) | null = null;

  const isExternalTimeoutReason = (reason: unknown): boolean =>
    reason instanceof FeishuApiError && reason.code === 'FEISHU_TIMEOUT';

  const createError = (): FeishuApiError => {
    if (localTimedOut && timeoutMs !== undefined) {
      return createFeishuTimeoutError(label, timeoutMs);
    }
    return createFeishuAbortError(label, controller.signal.reason ?? externalSignal?.reason);
  };

  if (externalSignal?.aborted) {
    const reason = externalSignal.reason;
    if (!isExternalTimeoutReason(reason)) {
      externalAborted = true;
    }
    controller.abort(reason);
  } else {
    if (externalSignal) {
      onExternalAbort = () => {
        if (controller.signal.aborted) return;
        const reason = externalSignal.reason;
        if (!isExternalTimeoutReason(reason)) {
          externalAborted = true;
        }
        controller.abort(reason);
      };
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
    if (timeoutMs !== undefined) {
      timer = setTimeout(() => {
        if (controller.signal.aborted) return;
        localTimedOut = true;
        controller.abort(createFeishuTimeoutError(label, timeoutMs));
      }, timeoutMs);
      timer.unref?.();
    }
  }

  return {
    signal: controller.signal,
    get timedOut() {
      return localTimedOut || isExternalTimeoutReason(controller.signal.reason);
    },
    get externalAborted() {
      return externalAborted;
    },
    timeoutMs,
    createError,
    refreshTimeout() {
      if (!controller.signal.aborted) timer?.refresh();
    },
    cleanup() {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (externalSignal && onExternalAbort) {
        externalSignal.removeEventListener('abort', onExternalAbort);
        onExternalAbort = null;
      }
    },
  };
}

/**
 * Races an async operation against an AbortSignal so even a hung fetchImpl or
 * stalled response body that ignores `init.signal` settles promptly on abort/timeout.
 */
export function raceWithAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal,
  getAbortError: Error | (() => Error),
  onAbort?: () => void,
): Promise<T> {
  const resolveAbortError = (): Error =>
    typeof getAbortError === 'function' ? getAbortError() : getAbortError;
  if (signal.aborted) {
    // Attach no-op rejection handler so an abandoned promise never triggers UnhandledPromiseRejection.
    promise.catch(() => {});
    onAbort?.();
    return Promise.reject(resolveAbortError());
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const handleAbort = () => {
      if (settled) return;
      settled = true;
      onAbort?.();
      reject(resolveAbortError());
    };
    signal.addEventListener('abort', handleAbort, { once: true });
    promise.then(
      (val) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', handleAbort);
        resolve(val);
      },
      (err) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', handleAbort);
        reject(err);
      },
    );
  });
}

export async function readJsonWithAbort(
  res: Response,
  signal: AbortSignal,
  getAbortError: () => Error,
): Promise<{ parsedOk: boolean; value: unknown }> {
  try {
    const value = await raceWithAbort(res.json(), signal, getAbortError, () => {
      void res.body?.cancel().catch(() => {});
    });
    if (signal.aborted) {
      throw getAbortError();
    }
    return { parsedOk: true, value };
  } catch (err) {
    if (signal.aborted) {
      throw err instanceof FeishuApiError ? err : getAbortError();
    }
    return { parsedOk: false, value: null };
  }
}

export const ALLOWED_FEISHU_API_HOST_RE = /(?:^|\.)(?:feishu\.cn|larksuite\.com|larkoffice\.com)$/i;

export function isOfficialFeishuHost(hostname: string): boolean {
  const cleaned = hostname.trim().toLowerCase().replace(/\.+$/, '');
  return Boolean(cleaned) && ALLOWED_FEISHU_API_HOST_RE.test(cleaned);
}

function isSameOrigin(urlA: string, urlB: string | null | undefined): boolean {
  if (!urlB) return false;
  try {
    return new URL(urlA).origin === new URL(urlB).origin;
  } catch {
    return false;
  }
}

export function feishuGuardedFetch(
  config: Pick<ResolvedFeishuConfig, 'apiBase' | 'alertWebhookUrl' | 'fetchImpl'>,
  url: string,
  init: RequestInit = {},
  opts: { readonly maxRedirects?: number; readonly lookupImpl?: DnsLookupAllFn } = {},
): Promise<GuardedFetchResult> {
  const allowInitialLoopback =
    isSameOrigin(url, config.apiBase) || isSameOrigin(url, config.alertWebhookUrl);
  return fetchWithSsrfGuard(url, init, {
    fetchImpl: config.fetchImpl,
    addressPolicy: 'public',
    allowInitialLoopback,
    maxRedirects: opts.maxRedirects ?? 0,
    ...(opts.lookupImpl ? { lookupImpl: opts.lookupImpl } : {}),
  });
}

export function validateFeishuWsEndpointUrl(
  address: URL,
  opts: { readonly requireOfficialHost?: boolean } = {},
): { ok: true } | { ok: false; reason: string } {
  if (address.protocol !== 'wss:') {
    return { ok: false, reason: 'WebSocket endpoint must use wss:' };
  }
  if (address.username || address.password) {
    return { ok: false, reason: 'WebSocket endpoint must not contain credentials' };
  }
  const blocked = opts.requireOfficialHost
    ? findBlockedPublicAddressReason(address.hostname)
    : findBlockedProbeAddressReason(address.hostname);
  if (blocked) {
    return { ok: false, reason: blocked };
  }
  if (opts.requireOfficialHost && !isOfficialFeishuHost(address.hostname)) {
    return { ok: false, reason: `non-official Feishu WebSocket host "${address.hostname}" is forbidden` };
  }
  return { ok: true };
}

export {
  SsrfBlockedError,
  checkResolvedDnsForSsrf,
  findBlockedProbeAddressReason,
  findBlockedPublicAddressReason,
};
