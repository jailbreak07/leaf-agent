import { DEFAULT_REQUEST_TIMEOUT_MS, type FeishuRequestOptions } from '../types.ts';
import {
  FeishuApiError, SsrfBlockedError, createFeishuAbortError, feishuGuardedFetch,
  isFeishuInvalidTokenResponse, isFeishuRateLimitCode,
  normalizePositiveTimeoutMs, resolvePositiveTimeoutMs, raceWithAbort, readJsonWithAbort,
} from '../http-timeout.ts';
import { asRecord, type FeishuTransport, type InflightEntry } from './transport.ts';

export { asRecord };
export const METADATA_PERMANENT_NEGATIVE_CACHE_MS = 300_000;

/**
 * Shared single-flight GET helper for metadata endpoints (`getBotInfo`, `getChatMode`).
 * Isolates each caller's AbortSignal and explicit timeout so aborting one waiter never
 * cancels the shared request for other waiters, never negative-caches aborts or transient
 * failures, and emits structured warning logs on every failure.
 */
export async function runSingleFlightMetadataGet<T>(transport: FeishuTransport, params: {
  label: string;
  logEvent: string;
  logContext?: Record<string, unknown>;
  endpoint: string;
  opts: FeishuRequestOptions;
  getInflight: () => InflightEntry<T> | null;
  setInflight: (entry: InflightEntry<T> | null) => void;
  parseSuccess: (data: Record<string, unknown>) => T | null;
  onPermanentFailure: () => T;
}): Promise<T> {
  const {
    label,
    logEvent,
    logContext,
    endpoint,
    opts,
    getInflight,
    setInflight,
    parseSuccess,
    onPermanentFailure,
  } = params;
  if (opts.signal?.aborted) {
    throw createFeishuAbortError(label, opts.signal.reason);
  }

  const explicitTimeoutMs = normalizePositiveTimeoutMs(opts.timeoutMs);
  let entry = getInflight();

  if (!entry) {
    const configTimeoutMs = resolvePositiveTimeoutMs(
      transport.config.requestTimeoutMs,
      undefined,
      DEFAULT_REQUEST_TIMEOUT_MS,
    );
    const sharedTimeoutMs =
      explicitTimeoutMs !== undefined ? Math.max(configTimeoutMs, explicitTimeoutMs) : configTimeoutMs;
    entry = transport.startSingleFlight<T>({
      label,
      timeoutMs: sharedTimeoutMs,
      getInflight,
      setInflight,
      run: async ({ controller, isTimedOut, getAbortError }) => {
        const attempt = async (forceRefresh: boolean) => {
          const token = await transport.getTenantAccessToken(forceRefresh, { signal: controller.signal });
          await using guarded = await raceWithAbort(
            feishuGuardedFetch(transport.config, `${transport.config.apiBase}${endpoint}`, {
              method: 'GET',
              headers: { Authorization: `Bearer ${token}` },
              signal: controller.signal,
            }),
            controller.signal,
            getAbortError,
          );
          const res = guarded.response;
          const { parsedOk, value } = await readJsonWithAbort(
            res,
            controller.signal,
            getAbortError,
          );
          const rec = parsedOk ? asRecord(value) : null;
          return { res, data: rec ?? {}, parsedOk: rec !== null };
        };

        let loggedWarn = false;
        try {
          let { res, data, parsedOk } = await attempt(false);
          if (isFeishuInvalidTokenResponse(res.status, data.code)) {
            ({ res, data, parsedOk } = await attempt(true));
          }
          if (controller.signal.aborted) {
            throw getAbortError();
          }
          if (res.ok && parsedOk && data.code === 0) {
            const parsed = parseSuccess(data);
            if (parsed !== null) {
              return parsed;
            }
            loggedWarn = true;
            transport.logWarn(logEvent, {
              ...logContext,
              code: 'FEISHU_EMPTY_METADATA',
              httpStatus: res.status,
              retryable: false,
              negativeCacheMs: METADATA_PERMANENT_NEGATIVE_CACHE_MS,
              error: `Feishu ${label} succeeded without required metadata fields`,
            });
            return onPermanentFailure();
          }

          const feishuCode = typeof data.code === 'number' ? data.code : undefined;
          const isMalformedSuccess = res.ok && (!parsedOk || feishuCode === undefined);
          const retryable =
            res.status >= 500 ||
            res.status === 408 ||
            res.status === 429 ||
            isMalformedSuccess ||
            isFeishuRateLimitCode(feishuCode);
          const errCode = !parsedOk
            ? 'FEISHU_INVALID_JSON'
            : feishuCode === undefined
              ? 'FEISHU_MISSING_CODE'
              : `FEISHU_${feishuCode}`;
          const errMsg =
            (typeof data.msg === 'string' && data.msg.trim()) ||
            (!parsedOk
              ? `Feishu ${label} returned non-JSON response (http=${res.status})`
              : `Feishu ${label} failed (http=${res.status}, code=${String(feishuCode)})`);

          const details = {
            httpStatus: res.status,
            ...(feishuCode !== undefined ? { feishuCode } : {}),
            retryable,
          };
          loggedWarn = true;
          transport.logWarn(logEvent, {
            ...logContext,
            code: errCode,
            ...details,
            ...(!retryable ? { negativeCacheMs: METADATA_PERMANENT_NEGATIVE_CACHE_MS } : {}),
            error: errMsg,
          });
          if (retryable) throw new FeishuApiError(errCode, errMsg, details);
          return onPermanentFailure();
        } catch (err) {
          if (isTimedOut()) {
            const timeoutErr = getAbortError();
            if (!loggedWarn) {
              loggedWarn = true;
              transport.logWarn(logEvent, {
                ...logContext,
                code: timeoutErr.code,
                retryable: true,
                error: timeoutErr.message,
              });
            }
            throw timeoutErr;
          }
          if (controller.signal.aborted) {
            throw getAbortError();
          }
          if (err instanceof FeishuApiError) {
            if (err.code === 'FEISHU_ABORTED') {
              throw err;
            }
            if (!loggedWarn) {
              loggedWarn = true;
              transport.logWarn(logEvent, {
                ...logContext,
                code: err.code,
                ...(err.httpStatus !== undefined ? { httpStatus: err.httpStatus } : {}),
                ...(err.feishuCode !== undefined ? { feishuCode: err.feishuCode } : {}),
                retryable: err.retryable,
                error: err.message,
              });
            }
            throw err;
          }
          if (err instanceof SsrfBlockedError) {
            throw new FeishuApiError('FEISHU_SSRF_BLOCKED', err.message, { retryable: false });
          }
          const networkErr = new FeishuApiError(
            'FEISHU_NETWORK_ERROR',
            `Feishu ${label} failed: ${err instanceof Error ? err.message : String(err)}`,
            { retryable: true },
          );
          if (!loggedWarn) {
            loggedWarn = true;
            transport.logWarn(logEvent, {
              ...logContext,
              code: networkErr.code,
              retryable: true,
              error: networkErr.message,
            });
          }
          throw networkErr;
        }
      },
    });
  }

  return transport.awaitInflightWithCallerScope({
    entry,
    label,
    callerTimeoutMs: explicitTimeoutMs,
    signal: opts.signal,
    getInflight,
    setInflight,
    onCallerTimeout: (err) => {
      transport.logWarn(logEvent, {
        ...logContext,
        code: err.code,
        retryable: true,
        error: err.message,
      });
    },
  });
}
