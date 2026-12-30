import crypto from 'node:crypto';
import type { ImAttachment, ImDeliveryReceipt } from '../../gateway/src/index.ts';
import {
  downloadFeishuMessageResource,
  FeishuMediaValidationError,
  inferFeishuFileType,
  parseRetryAfterMs,
  uploadFeishuFile,
  uploadFeishuImage,
} from './api-media.ts';
import {
  FeishuApiError,
  createFeishuAbortError,
  createFeishuTimeoutError,
  createRequestAbortScope,
  isFeishuInvalidTokenResponse,
  isFeishuRateLimitCode,
  normalizePositiveTimeoutMs,
  raceWithAbort,
  readJsonWithAbort,
  resolvePositiveTimeoutMs,
} from './http-timeout.ts';
import { resolveDefaultAttachmentsDir } from './message-parser/attachments.ts';
import {
  DEFAULT_ACK_REACTION_EMOJI,
  DEFAULT_REACTION_TIMEOUT_MS,
  DEFAULT_REQUEST_TIMEOUT_MS,
  TOKEN_REFRESH_BUFFER_MS,
  type FeishuApiMessageItem,
  type FeishuImageType,
  type FeishuReceiveIdType,
  type FeishuRequestOptions,
  type FeishuSendOptions,
  type FeishuUploadFileType,
  type ResolvedFeishuConfig,
} from './types.ts';
import { logFeishuSecurityWarn } from './webhook-security.ts';

export { FeishuApiError, FeishuMediaValidationError, inferFeishuFileType };

const MAX_FEISHU_UUID_LEN = 50;
const EMAIL_RECEIVE_ID_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const METADATA_PERMANENT_NEGATIVE_CACHE_MS = 300_000;
const MAX_CACHED_CHAT_MODES = 512;
const MAX_CACHED_USER_OPEN_IDS = 128;
const REPLY_TARGET_UNAVAILABLE_CODES = new Set<number>([230011, 230001, 230013]);

/**
 * Infer the exact Feishu `receive_id_type` from well-known Feishu ID prefixes (`oc_`, `ou_`, `on_`)
 * and email format so inbound-learned `oc_*` chat IDs never fail with HTTP 400 when
 * `LEAF_FEISHU_RECEIVE_ID_TYPE` is set to a non-`chat_id` value.
 */
export function inferFeishuReceiveIdType(
  receiveId: string,
  fallback: FeishuReceiveIdType = 'chat_id',
): FeishuReceiveIdType {
  const trimmed = receiveId.trim();
  if (trimmed.startsWith('oc_')) return 'chat_id';
  if (trimmed.startsWith('ou_')) return 'open_id';
  if (trimmed.startsWith('on_')) return 'union_id';
  if (EMAIL_RECEIVE_ID_RE.test(trimmed)) return 'email';
  return fallback;
}

/**
 * Formats an idempotency key to satisfy Feishu Open API's 50-char `uuid` limit
 * without silently truncating distinguishing suffixes (`:text`, `:att:<digest>`, `:p2/3`).
 * Keys within 50 ASCII chars/bytes are preserved verbatim; longer keys use a deterministic
 * readable prefix + 24-hex SHA-256 digest of the full key (total <= 50 chars/bytes).
 */
export function formatFeishuIdempotencyUuid(idempotencyKey: string): string {
  if (
    idempotencyKey.length <= MAX_FEISHU_UUID_LEN &&
    Buffer.byteLength(idempotencyKey, 'utf8') <= MAX_FEISHU_UUID_LEN
  ) {
    return idempotencyKey;
  }
  const hash = crypto.createHash('sha256').update(idempotencyKey).digest('hex').slice(0, 24);
  const maxPrefixLen = MAX_FEISHU_UUID_LEN - 1 - hash.length;
  const asciiPrefix = idempotencyKey.replace(/[^A-Za-z0-9._:-]/g, '_').slice(0, maxPrefixLen);
  return asciiPrefix ? `${asciiPrefix}:${hash}` : hash;
}

export interface FeishuMessagesPageResponse {
  res: Response;
  data: {
    code?: number;
    msg?: string;
    data?: {
      items?: unknown[];
      has_more?: boolean;
      page_token?: string;
    };
  };
}

interface InflightEntry<T> {
  promise: Promise<T>;
  controller: AbortController;
  waiters: number;
}

type FeishuBotInfoResult = { openId: string | null; appName: string | null };

function asRecord(v: unknown): Record<string, unknown> | null {
  return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function parseApiResponse<T>(res: Response, json: { parsedOk: boolean; value: unknown }) {
  const raw = json.value;
  const parsedOk = json.parsedOk && asRecord(raw) !== null;
  const data = (parsedOk ? raw : {}) as { code?: number; msg?: string; data?: T };
  return { res, data, parsedOk };
}

export class FeishuApiClient {
  private readonly config: ResolvedFeishuConfig;
  private cachedToken: { token: string; expiresAt: number } | null = null;
  private inflightToken: InflightEntry<string> | null = null;
  private cachedBotInfo: FeishuBotInfoResult | null = null;
  private botInfoNegativeUntilMs = 0;
  private inflightBotInfo: InflightEntry<FeishuBotInfoResult> | null = null;
  private readonly cachedChatModes = new Map<string, string>();
  private readonly chatModeNegativeUntilMs = new Map<string, number>();
  private readonly inflightChatModes = new Map<string, InflightEntry<string | null>>();
  private readonly cachedOpenIdsByUserId = new Map<string, string>();
  private readonly userIdNegativeUntilMs = new Map<string, number>();
  private readonly inflightOpenIdsByUserId = new Map<string, InflightEntry<string | null>>();

  constructor(config: ResolvedFeishuConfig) {
    this.config = config;
  }

  private logWarn(event: string, data: Record<string, unknown>): void {
    logFeishuSecurityWarn(this.config, event, data);
  }

  private startSingleFlight<T>(params: {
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

  private async fetchScopedJson(params: {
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
      const res = await raceWithAbort(
        this.config.fetchImpl(params.url, {
          method: params.method,
          headers,
          ...(params.body !== undefined ? { body: JSON.stringify(params.body) } : {}),
          signal: scope.signal,
        }),
        scope.signal,
        () => scope.createError(),
      );
      const json = await readJsonWithAbort(res, scope.signal, () => scope.createError());
      return { res, json };
    } catch (err) {
      if (scope.timedOut || scope.externalAborted) {
        throw scope.createError();
      }
      throw err;
    } finally {
      scope.cleanup();
    }
  }

  private async awaitInflightWithCallerScope<T>(params: {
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

  private setBoundedMapEntry<V>(map: Map<string, V>, key: string, value: V, maxEntries: number): void {
    if (map.size >= maxEntries && !map.has(key)) {
      const oldest = map.keys().next().value;
      if (oldest !== undefined) map.delete(oldest);
    }
    map.set(key, value);
  }

  private getAttachmentsDir(): string {
    return (
      this.config.attachmentsDir ||
      resolveDefaultAttachmentsDir({ dataDir: this.config.dataDir })
    );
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
            const res = await raceWithAbort(
              this.config.fetchImpl(`${this.config.apiBase}/auth/v3/tenant_access_token/internal`, {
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

  /**
   * Shared single-flight GET helper for metadata endpoints (`getBotInfo`, `getChatMode`).
   * Isolates each caller's AbortSignal and explicit timeout so aborting one waiter never
   * cancels the shared request for other waiters, never negative-caches aborts or transient
   * failures, and emits structured warning logs on every failure.
   */
  private async runSingleFlightMetadataGet<T>(params: {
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
        this.config.requestTimeoutMs,
        undefined,
        DEFAULT_REQUEST_TIMEOUT_MS,
      );
      const sharedTimeoutMs =
        explicitTimeoutMs !== undefined ? Math.max(configTimeoutMs, explicitTimeoutMs) : configTimeoutMs;
      entry = this.startSingleFlight<T>({
        label,
        timeoutMs: sharedTimeoutMs,
        getInflight,
        setInflight,
        run: async ({ controller, isTimedOut, getAbortError }) => {
          const attempt = async (forceRefresh: boolean) => {
            const token = await this.getTenantAccessToken(forceRefresh, { signal: controller.signal });
            const res = await raceWithAbort(
              this.config.fetchImpl(`${this.config.apiBase}${endpoint}`, {
                method: 'GET',
                headers: { Authorization: `Bearer ${token}` },
                signal: controller.signal,
              }),
              controller.signal,
              getAbortError,
            );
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
              this.logWarn(logEvent, {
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
            this.logWarn(logEvent, {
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
                this.logWarn(logEvent, {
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
                this.logWarn(logEvent, {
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
            const networkErr = new FeishuApiError(
              'FEISHU_NETWORK_ERROR',
              `Feishu ${label} failed: ${err instanceof Error ? err.message : String(err)}`,
              { retryable: true },
            );
            if (!loggedWarn) {
              loggedWarn = true;
              this.logWarn(logEvent, {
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

    return this.awaitInflightWithCallerScope({
      entry,
      label,
      callerTimeoutMs: explicitTimeoutMs,
      signal: opts.signal,
      getInflight,
      setInflight,
      onCallerTimeout: (err) => {
        this.logWarn(logEvent, {
          ...logContext,
          code: err.code,
          retryable: true,
          error: err.message,
        });
      },
    });
  }

  /**
   * Lazily fetch and cache the bot's own `open_id` and `app_name` via `GET /bot/v3/info`
   * so group chat mention gating can distinguish `@bot` from colleague `@mentions`.
   */
  async getBotInfo(
    opts: FeishuRequestOptions = {},
  ): Promise<FeishuBotInfoResult> {
    if (opts.signal?.aborted) {
      throw createFeishuAbortError('getBotInfo', opts.signal.reason);
    }
    if (this.cachedBotInfo) return this.cachedBotInfo;
    const now = this.config.now();
    if (this.botInfoNegativeUntilMs > now) {
      return { openId: null, appName: null };
    }
    if (!this.config.appId || !this.config.appSecret) {
      return { openId: null, appName: null };
    }

    return this.runSingleFlightMetadataGet<FeishuBotInfoResult>({
      label: 'getBotInfo',
      logEvent: 'feishu.bot_info.fetch_failed',
      endpoint: '/bot/v3/info',
      opts,
      getInflight: () => this.inflightBotInfo,
      setInflight: (entry) => {
        this.inflightBotInfo = entry;
      },
      parseSuccess: (data) => {
        const nestedData = asRecord(data.data);
        const botObj = asRecord(data.bot) ?? asRecord(nestedData?.bot) ?? nestedData;
        const openId =
          typeof botObj?.open_id === 'string' && botObj.open_id.trim()
            ? botObj.open_id.trim()
            : null;
        const appName =
          typeof botObj?.app_name === 'string' && botObj.app_name.trim()
            ? botObj.app_name.trim()
            : null;
        if (!openId && !appName) return null;
        this.cachedBotInfo = { openId, appName };
        this.botInfoNegativeUntilMs = 0;
        return this.cachedBotInfo;
      },
      onPermanentFailure: () => {
        this.botInfoNegativeUntilMs = this.config.now() + METADATA_PERMANENT_NEGATIVE_CACHE_MS;
        return { openId: null, appName: null };
      },
    });
  }

  /**
   * Lazily fetch and cache a Feishu chat's `chat_mode` (`p2p`, `group`, `topic`, etc.) via
   * `GET /im/v1/chats/:chat_id` so inbound polling (whose message list omits `chat_type`)
   * can classify chats accurately and fail closed when unverified.
   */
  async getChatMode(
    chatId: string,
    opts: FeishuRequestOptions = {},
  ): Promise<string | null> {
    if (opts.signal?.aborted) {
      throw createFeishuAbortError('getChatMode', opts.signal.reason);
    }
    const trimmed = typeof chatId === 'string' ? chatId.trim() : '';
    if (!trimmed) return null;
    const cached = this.cachedChatModes.get(trimmed);
    if (cached !== undefined) return cached;
    const now = this.config.now();
    const negUntil = this.chatModeNegativeUntilMs.get(trimmed) ?? 0;
    if (negUntil > now) {
      return null;
    }
    if (!this.config.appId || !this.config.appSecret) {
      return null;
    }

    return this.runSingleFlightMetadataGet<string | null>({
      label: 'getChatMode',
      logEvent: 'feishu.chat_mode.fetch_failed',
      logContext: { chatId: trimmed },
      endpoint: `/im/v1/chats/${encodeURIComponent(trimmed)}`,
      opts,
      getInflight: () => this.inflightChatModes.get(trimmed) ?? null,
      setInflight: (entry) => {
        if (entry) {
          this.inflightChatModes.set(trimmed, entry);
        } else {
          this.inflightChatModes.delete(trimmed);
        }
      },
      parseSuccess: (data) => {
        const nestedData = asRecord(data.data);
        const rawMode =
          typeof nestedData?.chat_mode === 'string' && nestedData.chat_mode.trim()
            ? nestedData.chat_mode.trim().toLowerCase()
            : null;
        // Note: in /im/v1/chats/:chat_id, `chat_type` is group visibility ('private'|'public'), NOT p2p vs group.
        // Only fall back to `chat_type` if it explicitly carries 'p2p', 'group', or 'topic_group'.
        const rawFallbackType =
          !rawMode && typeof nestedData?.chat_type === 'string' && nestedData.chat_type.trim()
            ? nestedData.chat_type.trim().toLowerCase()
            : null;
        const mode =
          rawMode ??
          (rawFallbackType === 'p2p' || rawFallbackType === 'group' || rawFallbackType === 'topic_group'
            ? rawFallbackType
            : null);
        if (!mode) return null;
        this.setBoundedMapEntry(this.cachedChatModes, trimmed, mode, MAX_CACHED_CHAT_MODES);
        this.chatModeNegativeUntilMs.delete(trimmed);
        return mode;
      },
      onPermanentFailure: () => {
        this.setBoundedMapEntry(
          this.chatModeNegativeUntilMs,
          trimmed,
          this.config.now() + METADATA_PERMANENT_NEGATIVE_CACHE_MS,
          MAX_CACHED_CHAT_MODES,
        );
        return null;
      },
    });
  }

  /**
   * Record a verified `(user_id -> open_id)` mapping learned from signed inbound webhooks
   * so poll-mode Owner verification works without an extra `/contact/v3/users` roundtrip.
   */
  learnOwnerOpenIdForUserId(userId: string, openId: string): void {
    const trimmedUser = typeof userId === 'string' ? userId.trim() : '';
    const trimmedOpen = typeof openId === 'string' ? openId.trim() : '';
    if (!trimmedUser || !/^ou_[A-Za-z0-9_-]+$/.test(trimmedOpen)) return;
    this.setBoundedMapEntry(this.cachedOpenIdsByUserId, trimmedUser, trimmedOpen, MAX_CACHED_USER_OPEN_IDS);
    this.userIdNegativeUntilMs.delete(trimmedUser);
  }

  /**
   * Lazily resolve an employee `user_id` into its Feishu `open_id` (`ou_*`) via
   * `GET /contact/v3/users/:user_id?user_id_type=user_id` when `ownerUserId` is configured
   * without `ownerOpenId` and inbound polling receives `open_id`-only message items.
   */
  async resolveOpenIdByUserId(
    userId: string,
    opts: FeishuRequestOptions = {},
  ): Promise<string | null> {
    if (opts.signal?.aborted) {
      throw createFeishuAbortError('resolveOpenIdByUserId', opts.signal.reason);
    }
    const trimmed = typeof userId === 'string' ? userId.trim() : '';
    if (!trimmed) return null;
    const cached = this.cachedOpenIdsByUserId.get(trimmed);
    if (cached !== undefined) return cached;
    const now = this.config.now();
    const negUntil = this.userIdNegativeUntilMs.get(trimmed) ?? 0;
    if (negUntil > now) {
      return null;
    }
    if (!this.config.appId || !this.config.appSecret) {
      return null;
    }

    return this.runSingleFlightMetadataGet<string | null>({
      label: 'resolveOpenIdByUserId',
      logEvent: 'feishu.owner_open_id.resolve_failed',
      logContext: { userId: trimmed },
      endpoint: `/contact/v3/users/${encodeURIComponent(trimmed)}?user_id_type=user_id`,
      opts,
      getInflight: () => this.inflightOpenIdsByUserId.get(trimmed) ?? null,
      setInflight: (entry) => {
        if (entry) {
          this.inflightOpenIdsByUserId.set(trimmed, entry);
        } else {
          this.inflightOpenIdsByUserId.delete(trimmed);
        }
      },
      parseSuccess: (data) => {
        const nestedData = asRecord(data.data);
        const userObj = asRecord(nestedData?.user) ?? nestedData;
        const openId =
          typeof userObj?.open_id === 'string' && userObj.open_id.trim()
            ? userObj.open_id.trim()
            : '';
        if (!/^ou_[A-Za-z0-9_-]+$/.test(openId)) return null;
        const returnedUserId =
          typeof userObj?.user_id === 'string' && userObj.user_id.trim()
            ? userObj.user_id.trim()
            : '';
        if (returnedUserId && returnedUserId !== trimmed) return null;
        this.setBoundedMapEntry(this.cachedOpenIdsByUserId, trimmed, openId, MAX_CACHED_USER_OPEN_IDS);
        this.userIdNegativeUntilMs.delete(trimmed);
        return openId;
      },
      onPermanentFailure: () => {
        this.setBoundedMapEntry(
          this.userIdNegativeUntilMs,
          trimmed,
          this.config.now() + METADATA_PERMANENT_NEGATIVE_CACHE_MS,
          MAX_CACHED_USER_OPEN_IDS,
        );
        return null;
      },
    });
  }

  /**
   * Download an image or file resource from Feishu Open API
   * `GET /im/v1/messages/{message_id}/resources/{file_key}?type=image|file`
   * and persist it locally under `LEAF_ATTACHMENTS_DIR`.
   */
  async downloadMessageResource(
    messageId: string,
    fileKey: string,
    type: 'image' | 'file',
    fileName?: string,
    onError?: (detail: string, retryable: boolean) => void,
    opts: { signal?: AbortSignal; backgroundRetry?: boolean } = {},
  ): Promise<ImAttachment | null> {
    return downloadFeishuMessageResource({
      config: this.config,
      getTenantAccessToken: (forceRefresh, reqOpts) => this.getTenantAccessToken(forceRefresh, reqOpts),
      getAttachmentsDir: () => this.getAttachmentsDir(),
      messageId,
      fileKey,
      type,
      fileName,
      onError,
      signal: opts.signal,
      backgroundRetry: opts.backgroundRetry,
    });
  }

  async fetchMessagesPage(
    chatId: string,
    startTimeSec: number,
    forceRefresh: boolean,
    pageToken?: string,
    opts: FeishuRequestOptions = {},
  ): Promise<FeishuMessagesPageResponse> {
    const containerType = inferFeishuReceiveIdType(chatId, this.config.defaultReceiveIdType);
    if (containerType !== 'chat_id') {
      throw new FeishuApiError(
        'FEISHU_INVALID_POLL_CONTAINER_ID',
        `Feishu GET /im/v1/messages (container_id_type=chat) requires a chat_id (oc_*), got receive_id_type=${containerType}`,
        { retryable: false },
      );
    }
    const timeoutMs = resolvePositiveTimeoutMs(
      opts.timeoutMs,
      this.config.requestTimeoutMs,
      DEFAULT_REQUEST_TIMEOUT_MS,
    );
    const params = new URLSearchParams({
      container_id_type: 'chat',
      container_id: chatId,
      sort_type: 'ByCreateTimeAsc',
      page_size: '20',
      start_time: String(startTimeSec),
    });
    if (pageToken) params.set('page_token', pageToken);
    const { res, json } = await this.fetchScopedJson({
      label: 'fetchMessagesPage',
      method: 'GET',
      url: `${this.config.apiBase}/im/v1/messages?${params.toString()}`,
      forceRefresh,
      timeoutMs,
      signal: opts.signal,
    });
    const parsedObj = json.parsedOk ? asRecord(json.value) : null;
    const data: FeishuMessagesPageResponse['data'] = parsedObj
      ? (parsedObj as FeishuMessagesPageResponse['data'])
      : {
          code: -1,
          msg: json.parsedOk
            ? `Feishu fetchMessagesPage returned non-object JSON (HTTP ${res.status})`
            : `Feishu fetchMessagesPage returned non-JSON response (HTTP ${res.status})`,
        };
    return { res, data };
  }

  async uploadImage(
    filePath: string,
    imageType: FeishuImageType = 'message',
    opts: FeishuRequestOptions = {},
  ): Promise<string> {
    return uploadFeishuImage(
      this.config,
      (forceRefresh, reqOpts) => this.getTenantAccessToken(forceRefresh, reqOpts),
      filePath,
      imageType,
      opts,
    );
  }

  async uploadFile(
    filePath: string,
    fileType?: FeishuUploadFileType,
    fileName?: string,
    opts: FeishuRequestOptions = {},
  ): Promise<string> {
    return uploadFeishuFile(
      this.config,
      (forceRefresh, reqOpts) => this.getTenantAccessToken(forceRefresh, reqOpts),
      filePath,
      fileType,
      fileName,
      opts,
    );
  }

  async postMessage(
    receiveId: string,
    msgType: 'text' | 'post' | 'interactive' | 'image' | 'file',
    content: string,
    opts: FeishuSendOptions = {},
    onDelivered?: (atMs: number) => void,
  ): Promise<ImDeliveryReceipt> {
    const timeoutMs = resolvePositiveTimeoutMs(
      opts.timeoutMs,
      this.config.requestTimeoutMs,
      DEFAULT_REQUEST_TIMEOUT_MS,
    );
    const isReply = Boolean(opts.replyToExternalId);
    const trimmedReceiveId = receiveId.trim();
    const effectiveReceiveIdType =
      opts.receiveIdType ?? inferFeishuReceiveIdType(receiveId, this.config.defaultReceiveIdType);
    const directUrl = `${this.config.apiBase}/im/v1/messages?receive_id_type=${encodeURIComponent(effectiveReceiveIdType)}`;
    const url = isReply
      ? `${this.config.apiBase}/im/v1/messages/${encodeURIComponent(opts.replyToExternalId!)}/reply`
      : directUrl;
    const feishuUuid = opts.idempotencyKey
      ? formatFeishuIdempotencyUuid(opts.idempotencyKey)
      : undefined;
    const payload = {
      ...(!isReply ? { receive_id: receiveId } : {}),
      msg_type: msgType,
      content,
      ...(feishuUuid ? { uuid: feishuUuid } : {}),
    };
    const attemptSend = async (
      targetUrl: string,
      targetBody: Record<string, unknown>,
      forceRefresh: boolean,
    ) => {
      const { res, json } = await this.fetchScopedJson({
        label: 'postMessage',
        method: 'POST',
        url: targetUrl,
        body: targetBody,
        forceRefresh,
        timeoutMs,
        signal: opts.signal,
      });
      return parseApiResponse<{ message_id?: string }>(res, json);
    };

    try {
      let { res, data, parsedOk } = await attemptSend(url, payload, false);
      // Retry once with fresh token on token expiry / invalidation
      if (isFeishuInvalidTokenResponse(res.status, data.code)) {
        ({ res, data, parsedOk } = await attemptSend(url, payload, true));
      }

      // E2E-04: If replying to an original message that was recalled/deleted (`230011`, `230001`, `230013`),
      // fall back once to sending directly to the conversation `receiveId` so the reply is not dead-lettered.
      if (
        isReply &&
        trimmedReceiveId &&
        parsedOk &&
        typeof data.code === 'number' &&
        REPLY_TARGET_UNAVAILABLE_CODES.has(data.code)
      ) {
        this.logWarn('feishu.post_message.reply_target_unavailable_fallback', {
          replyToExternalId: opts.replyToExternalId,
          receiveId: trimmedReceiveId,
          feishuCode: data.code,
          httpStatus: res.status,
        });
        const fallbackUuid = opts.idempotencyKey
          ? formatFeishuIdempotencyUuid(`${opts.idempotencyKey}:direct_fb`)
          : undefined;
        const directPayload: Record<string, unknown> = {
          receive_id: receiveId,
          msg_type: msgType,
          content,
          ...(fallbackUuid ? { uuid: fallbackUuid } : {}),
        };
        ({ res, data, parsedOk } = await attemptSend(directUrl, directPayload, false));
        if (isFeishuInvalidTokenResponse(res.status, data.code)) {
          ({ res, data, parsedOk } = await attemptSend(directUrl, directPayload, true));
        }
      }

      const messageId =
        typeof data.data?.message_id === 'string' && data.data.message_id.trim()
          ? data.data.message_id.trim()
          : undefined;
      if (!res.ok || !parsedOk || data.code !== 0 || !messageId) {
        const retryAfterMs = parseRetryAfterMs(res.headers.get('retry-after'));
        const isMalformedSuccess =
          res.ok && (!parsedOk || data.code === undefined || (data.code === 0 && !messageId));
        const errCode = !parsedOk
          ? 'FEISHU_INVALID_JSON'
          : data.code === undefined
            ? 'FEISHU_MISSING_CODE'
            : data.code === 0 && !messageId
              ? 'FEISHU_MISSING_MESSAGE_ID'
              : `FEISHU_${data.code ?? res.status}`;
        const errMsg =
          data.msg ??
          (!parsedOk
            ? `Feishu API returned non-JSON response (HTTP ${res.status})`
            : data.code === undefined
              ? `Feishu API response missing code (HTTP ${res.status})`
              : data.code === 0 && !messageId
                ? `Feishu API response missing message_id (HTTP ${res.status})`
                : `Feishu API HTTP ${res.status}`);
        const errorObj: ImDeliveryReceipt['error'] = {
          code: errCode,
          message: errMsg,
          retryable:
            res.status >= 500 ||
            res.status === 408 ||
            res.status === 429 ||
            isFeishuRateLimitCode(data.code) ||
            isMalformedSuccess,
          ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
        };
        return {
          ok: false,
          channel: 'feishu',
          deliveredAt: this.config.now(),
          error: errorObj,
        };
      }

      const deliveredAt = this.config.now();
      onDelivered?.(deliveredAt);
      return {
        ok: true,
        channel: 'feishu',
        externalMessageId: messageId,
        deliveredAt,
      };
    } catch (err) {
      const isTimeout = err instanceof FeishuApiError && err.code === 'FEISHU_TIMEOUT';
      const isAborted = err instanceof FeishuApiError && err.code === 'FEISHU_ABORTED';
      return {
        ok: false,
        channel: 'feishu',
        deliveredAt: this.config.now(),
        error: {
          code: isTimeout ? 'FEISHU_TIMEOUT' : isAborted ? 'FEISHU_ABORTED' : 'FEISHU_NETWORK_ERROR',
          message: err instanceof Error ? err.message : String(err),
          retryable: !isAborted,
        },
      };
    }
  }

  private async requestJson<T>(
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
    endpoint: string,
    body: Record<string, unknown> | undefined,
    label: string,
    opts: FeishuRequestOptions = {},
  ): Promise<T | undefined> {
    const timeoutMs = resolvePositiveTimeoutMs(
      opts.timeoutMs,
      this.config.requestTimeoutMs,
      DEFAULT_REQUEST_TIMEOUT_MS,
    );
    const attempt = async (forceRefresh: boolean) => {
      try {
        const { res, json } = await this.fetchScopedJson({
          label,
          method,
          url: `${this.config.apiBase}${endpoint}`,
          body,
          forceRefresh,
          timeoutMs,
          signal: opts.signal,
        });
        return parseApiResponse<T>(res, json);
      } catch (err) {
        if (err instanceof FeishuApiError) throw err;
        throw new FeishuApiError(
          'FEISHU_NETWORK_ERROR',
          `Feishu ${label} failed: ${err instanceof Error ? err.message : String(err)}`,
          { retryable: true },
        );
      }
    };

    let { res, data, parsedOk } = await attempt(false);
    if (isFeishuInvalidTokenResponse(res.status, data.code)) {
      ({ res, data, parsedOk } = await attempt(true));
    }
    if (!res.ok || !parsedOk || data.code !== 0) {
      const retryAfterMs = parseRetryAfterMs(res.headers.get('retry-after'));
      const isMalformedSuccess = res.ok && (!parsedOk || data.code === undefined);
      const errCode = !parsedOk
        ? 'FEISHU_INVALID_JSON'
        : data.code === undefined
          ? 'FEISHU_MISSING_CODE'
          : `FEISHU_${data.code ?? res.status}`;
      throw new FeishuApiError(
        errCode,
        data.msg ??
          (!parsedOk
            ? `Feishu ${label} returned non-JSON response (http=${res.status})`
            : `Feishu ${label} failed (http=${res.status}, code=${String(data.code)})`),
        {
          httpStatus: res.status,
          ...(data.code !== undefined ? { feishuCode: data.code } : {}),
          retryable:
            res.status >= 500 ||
            res.status === 408 ||
            res.status === 429 ||
            isFeishuRateLimitCode(data.code) ||
            isMalformedSuccess,
          ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
        },
      );
    }
    return data.data;
  }

  /**
   * Fetch a message (and, for `merge_forward` messages, its child messages) via
   * `GET /im/v1/messages/:message_id`.
   */
  async getMessageItems(
    messageId: string,
    opts: FeishuRequestOptions = {},
  ): Promise<FeishuApiMessageItem[]> {
    if (opts.signal?.aborted) {
      throw createFeishuAbortError('getMessageItems', opts.signal.reason);
    }
    const trimmedId = typeof messageId === 'string' ? messageId.trim() : '';
    if (!trimmedId || !this.config.appId || !this.config.appSecret) {
      return [];
    }
    const data = await this.requestJson<{ items?: unknown[] } & Record<string, unknown>>(
      'GET',
      `/im/v1/messages/${encodeURIComponent(trimmedId)}`,
      undefined,
      'getMessageItems',
      opts,
    );
    if (!data) return [];
    if (Array.isArray(data.items)) {
      return data.items
        .map((item) => asRecord(item))
        .filter((item): item is Record<string, unknown> => item !== null) as FeishuApiMessageItem[];
    }
    if (
      typeof data.msg_type === 'string' ||
      typeof data.message_type === 'string' ||
      asRecord(data.body) !== null ||
      typeof data.content === 'string'
    ) {
      return [data as FeishuApiMessageItem];
    }
    return [];
  }

  async addMessageReaction(
    messageId: string,
    emojiType: string = DEFAULT_ACK_REACTION_EMOJI,
    opts: FeishuRequestOptions = {},
  ): Promise<{ reactionId?: string }> {
    const trimmedId = typeof messageId === 'string' ? messageId.trim() : '';
    const trimmedEmoji = typeof emojiType === 'string' ? emojiType.trim() : '';
    if (!trimmedId || !trimmedEmoji) {
      throw new FeishuApiError(
        'FEISHU_INVALID_ARGUMENT',
        'addMessageReaction requires non-empty messageId and emojiType',
      );
    }
    const timeoutMs = opts.timeoutMs ?? this.config.ackReactionTimeoutMs ?? DEFAULT_REACTION_TIMEOUT_MS;
    const data = await this.requestJson<{ reaction_id?: string }>(
      'POST',
      `/im/v1/messages/${encodeURIComponent(trimmedId)}/reactions`,
      { reaction_type: { emoji_type: trimmedEmoji } },
      'addMessageReaction',
      { timeoutMs, signal: opts.signal },
    );
    return data?.reaction_id ? { reactionId: data.reaction_id } : {};
  }

  async deleteMessageReaction(
    messageId: string,
    reactionId: string,
    opts: FeishuRequestOptions = {},
  ): Promise<void> {
    const trimmedId = typeof messageId === 'string' ? messageId.trim() : '';
    const trimmedReactionId = typeof reactionId === 'string' ? reactionId.trim() : '';
    if (!trimmedId || !trimmedReactionId) {
      throw new FeishuApiError(
        'FEISHU_INVALID_ARGUMENT',
        'deleteMessageReaction requires non-empty messageId and reactionId',
      );
    }
    const timeoutMs = opts.timeoutMs ?? this.config.ackReactionTimeoutMs ?? DEFAULT_REACTION_TIMEOUT_MS;
    await this.requestJson<unknown>(
      'DELETE',
      `/im/v1/messages/${encodeURIComponent(trimmedId)}/reactions/${encodeURIComponent(trimmedReactionId)}`,
      undefined,
      'deleteMessageReaction',
      { timeoutMs, signal: opts.signal },
    );
  }
}
