import { parseRetryAfterMs } from '../api-media.ts';
import {
  FeishuApiError,
  SsrfBlockedError,
  createFeishuAbortError,
  createFeishuTimeoutError,
  createRequestAbortScope,
  feishuGuardedFetch,
  isFeishuRateLimitCode,
  normalizePositiveTimeoutMs,
  raceWithAbort,
  readJsonWithAbort,
  resolvePositiveTimeoutMs,
} from '../http-timeout.ts';
import {
  DEFAULT_REQUEST_TIMEOUT_MS,
  TOKEN_REFRESH_BUFFER_MS,
  type FeishuRequestOptions,
  type ResolvedFeishuConfig,
} from '../types.ts';
import { logFeishuSecurityWarn } from '../webhook-security.ts';

export interface InflightEntry<T> {
  promise: Promise<T>;
  controller: AbortController;
  waiters: number;
}

export function asRecord(v: unknown): Record<string, unknown> | null {
  return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

export class FeishuTransport {
  readonly config: ResolvedFeishuConfig;
  private cachedToken: { token: string; expiresAt: number } | null = null;
  private inflightToken: InflightEntry<string> | null = null;

  constructor(config: ResolvedFeishuConfig) {
    this.config = config;
  }

  logWarn(event: string, data: Record<string, unknown>): void {
    logFeishuSecurityWarn(this.config, event, data);
  }

  startSingleFlight<T>(params: {
    label: string;
    timeoutMs: number;
    getInflight: () => InflightEntry<T> | null;
    setInflight: (entry: InflightEntry<T> | null) => void;
    run: (ctx: {
      controller: AbortController;
      isTimedOut: () => boolean;
      getAbortError: () => FeishuApiError;
    }) => Promise<T>;
  }): InflightEntry<T> {
    const { label, timeoutMs, getInflight, setInflight, run } = params;
    const controller = new AbortController();
    let timedOut = false;
    const getAbortError = (): FeishuApiError =>
      timedOut
        ? createFeishuTimeoutError(label, timeoutMs)
        : createFeishuAbortError(label, controller.signal.reason);

    const timer = setTimeout(() => {
      if (controller.signal.aborted) return;
      timedOut = true;
      controller.abort(createFeishuTimeoutError(label, timeoutMs));
    }, timeoutMs);
    timer.unref?.();

    const newEntry: InflightEntry<T> = {
      promise: Promise.resolve(undefined as unknown as T),
      controller,
      waiters: 0,
    };

    const fetchPromise = (async () => {
      try {
        return await run({ controller, isTimedOut: () => timedOut, getAbortError });
      } finally {
        clearTimeout(timer);
        if (getInflight() === newEntry) {
          setInflight(null);
        }
      }
    })();
    // Prevent unhandled rejection when all waiters leave early via external abort.
    fetchPromise.catch(() => {});
    newEntry.promise = fetchPromise;
    setInflight(newEntry);
    return newEntry;
  }

  async fetchScopedJson(params: {
    label: string;
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE';
    url: string;
    body?: Record<string, unknown>;
    forceRefresh: boolean;
    timeoutMs: number;
    signal?: AbortSignal;
  }): Promise<{ res: Response; json: { parsedOk: boolean; value: unknown } }> {
    const scope = createRequestAbortScope({
      label: params.label,
      timeoutMs: params.timeoutMs,
      signal: params.signal,
    });
    try {
      const token = await this.getTenantAccessToken(params.forceRefresh, { signal: scope.signal });
      const headers: Record<string, string> = { Authorization: `Bearer ${token}` };
      if (params.body !== undefined) headers['Content-Type'] = 'application/json; charset=utf-8';
      await using guarded = await raceWithAbort(
        feishuGuardedFetch(this.config, params.url, {
          method: params.method,
          headers,
          ...(params.body !== undefined ? { body: JSON.stringify(params.body) } : {}),
          signal: scope.signal,
        }),
        scope.signal,
        () => scope.createError(),
      );
      const res = guarded.response;
      const json = await readJsonWithAbort(res, scope.signal, () => scope.createError());
      return { res, json };
    } catch (err) {
      if (scope.timedOut || scope.externalAborted) {
        throw scope.createError();
      }
      if (err instanceof SsrfBlockedError) {
        throw new FeishuApiError('FEISHU_SSRF_BLOCKED', err.message, { retryable: false });
      }
      throw err;
    } finally {
      scope.cleanup();
    }
  }

  async awaitInflightWithCallerScope<T>(params: {
    entry: InflightEntry<T>;
    label: string;
    callerTimeoutMs: number | undefined;
    signal: AbortSignal | undefined;
    getInflight: () => InflightEntry<T> | null;
    setInflight: (entry: InflightEntry<T> | null) => void;
    onCallerTimeout?: (err: FeishuApiError) => void;
  }): Promise<T> {
    const { entry, label, callerTimeoutMs, signal, getInflight, setInflight, onCallerTimeout } = params;
    entry.waiters += 1;
    if (!signal && callerTimeoutMs === undefined) {
      try {
        return await entry.promise;
      } finally {
        entry.waiters -= 1;
      }
    }

    const callerScope = createRequestAbortScope({ label, timeoutMs: callerTimeoutMs, signal });
    let callerAborted = false;
    try {
      return await raceWithAbort(entry.promise, callerScope.signal, () => {
        callerAborted = true;
        return callerScope.createError();
      });
    } catch (err) {
      if (callerScope.timedOut && err instanceof FeishuApiError && err.code === 'FEISHU_TIMEOUT') {
        onCallerTimeout?.(err);
      }
      throw err;
    } finally {
      callerScope.cleanup();
      entry.waiters -= 1;
      if (callerAborted && entry.waiters <= 0) {
        if (getInflight() === entry) setInflight(null);
        if (!entry.controller.signal.aborted) {
          entry.controller.abort(callerScope.signal.reason);
        }
      }
    }
  }

  /**
   * Fetch and cache Feishu `tenant_access_token` with concurrent refresh coalescing,
   * bounded request timeout, and external AbortSignal composition.
   */
  async getTenantAccessToken(forceRefresh = false, opts: FeishuRequestOptions = {}): Promise<string> {
    if (opts.signal?.aborted) {
      throw createFeishuAbortError('tenant_access_token', opts.signal.reason);
    }

    const now = this.config.now();
    if (
      !forceRefresh &&
      this.cachedToken &&
      now < this.cachedToken.expiresAt - TOKEN_REFRESH_BUFFER_MS
    ) {
      return this.cachedToken.token;
    }

    const explicitTimeoutMs = normalizePositiveTimeoutMs(opts.timeoutMs);
    let entry = !forceRefresh ? this.inflightToken : null;
    const joinedExisting = entry !== null;

    if (!entry) {
      const fetchTimeoutMs = resolvePositiveTimeoutMs(
        explicitTimeoutMs,
        this.config.requestTimeoutMs,
        DEFAULT_REQUEST_TIMEOUT_MS,
      );
      entry = this.startSingleFlight<string>({
        label: 'tenant_access_token',
        timeoutMs: fetchTimeoutMs,
        getInflight: () => this.inflightToken,
        setInflight: (next) => {
          this.inflightToken = next;
        },
        run: async ({ controller, isTimedOut, getAbortError }) => {
          try {
            await using guarded = await raceWithAbort(
              feishuGuardedFetch(this.config, `${this.config.apiBase}/auth/v3/tenant_access_token/internal`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json; charset=utf-8' },
                body: JSON.stringify({
                  app_id: this.config.appId,
                  app_secret: this.config.appSecret,
                }),
                signal: controller.signal,
              }),
              controller.signal,
              getAbortError,
            );
            const res = guarded.response;
            const json = await readJsonWithAbort(res, controller.signal, getAbortError);
            const data = (asRecord(json.value) ?? {}) as {
              code?: number;
              msg?: string;
              tenant_access_token?: string;
              expire?: number;
            };
            if (controller.signal.aborted) {
              throw getAbortError();
            }
            if (!res.ok || data.code !== 0 || !data.tenant_access_token) {
              throw new FeishuApiError(
                'FEISHU_TOKEN_ERROR',
                `Feishu tenant_access_token failed (http=${res.status}, code=${data.code}): ${data.msg ?? 'unknown error'}`,
                {
                  httpStatus: res.status,
                  feishuCode: data.code,
                  retryable:
                    res.status >= 500 ||
                    res.status === 408 ||
                    res.status === 429 ||
                    isFeishuRateLimitCode(data.code) ||
                    (res.ok && (!json.parsedOk || !data.code)),
                  retryAfterMs: parseRetryAfterMs(res.headers.get('retry-after')),
                },
              );
            }
            const ttlMs = Math.max(60, Number(data.expire ?? 7200)) * 1000;
            this.cachedToken = {
              token: data.tenant_access_token,
              expiresAt: this.config.now() + ttlMs,
            };
            return data.tenant_access_token;
          } catch (err) {
            if (isTimedOut() || controller.signal.aborted) {
              throw getAbortError();
            }
            if (err instanceof SsrfBlockedError) {
              throw new FeishuApiError('FEISHU_SSRF_BLOCKED', err.message, { retryable: false });
            }
            throw err;
          }
        },
      });
    }

    return this.awaitInflightWithCallerScope({
      entry,
      label: 'tenant_access_token',
      callerTimeoutMs: joinedExisting ? explicitTimeoutMs : undefined,
      signal: opts.signal,
      getInflight: () => this.inflightToken,
      setInflight: (next) => {
        this.inflightToken = next;
      },
    });
  }

  /**
   * Proactively pre-warm `tenant_access_token` so outbound sends hit a warm cache.
   * Deduplicates concurrent in-flight token fetches via `getTenantAccessToken`.
   */
  async warmTenantAccessToken(opts: FeishuRequestOptions = {}): Promise<void> {
    if (!this.config.appId || !this.config.appSecret) return;
    await this.getTenantAccessToken(false, opts);
  }
}
