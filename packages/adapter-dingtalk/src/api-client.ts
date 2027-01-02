import type { ChannelProbeResult } from '../../gateway/src/index.ts';
import { shouldProxyUrl } from '@leaf/platform/fetch-proxy';
import {
  SsrfBlockedError,
  checkResolvedDnsForSsrf,
  fetchWithSsrfGuard,
  findBlockedProbeAddressReason,
  findBlockedPublicAddressReason,
} from '@leaf/platform/ssrf';
import {
  DEFAULT_DINGTALK_API_BASE,
  DINGTALK_DEFAULT_REQUEST_TIMEOUT_MS,
  DINGTALK_MAX_INBOUND_MEDIA_BYTES,
  DINGTALK_TOPIC_ROBOT,
  type DingTalkStreamSubscription,
  type ResolvedDingTalkConfig,
} from './types.ts';

const ALLOWED_DINGTALK_API_HOST_RE = /(?:^|\.)(?:dingtalk\.com|dingtalk\.io)$/i;
const ALLOWED_DINGTALK_MEDIA_HOST_RE =
  /(?:^|\.)(?:dingtalk\.com|dingtalk\.io|dingtalkapps\.com|alicdn\.com|aliyuncs\.com)$/i;
const MAX_JSON_RESPONSE_BYTES = 256 * 1024;
const TOKEN_EARLY_REFRESH_MS = 60_000;
const DEFAULT_TOKEN_TTL_SECONDS = 7200;

function isDingTalkAuthTokenError(err: unknown): err is DingTalkApiError {
  if (!(err instanceof DingTalkApiError)) return false;
  if (err.httpStatus === 401) return true;
  const code = err.code?.toLowerCase() ?? '';
  return (
    code === '40014' ||
    code === '42001' ||
    code === 'invalidauthentication' ||
    code === 'invalid_token' ||
    code === 'invalidaccesstoken'
  );
}

export class DingTalkApiError extends Error {
  readonly httpStatus?: number;
  readonly code?: string;
  readonly retryable: boolean;

  constructor(
    message: string,
    opts: { readonly httpStatus?: number; readonly code?: string; readonly retryable?: boolean } = {},
  ) {
    super(message);
    this.name = 'DingTalkApiError';
    this.httpStatus = opts.httpStatus;
    this.code = opts.code;
    this.retryable = Boolean(opts.retryable);
  }
}

export interface DingTalkStreamEndpoint {
  readonly endpoint: string;
  readonly ticket: string;
  readonly wsUrl: string;
}

export interface DingTalkSendResponse {
  readonly processQueryKey?: string;
}

function deriveMarkdownTitle(text: string, explicitTitle?: string): string {
  const cleanExplicit = explicitTitle?.trim();
  if (cleanExplicit) return cleanExplicit.slice(0, 64);
  const firstLine = text
    .split('\n')
    .map((line) => line.replace(/^[#*\s>\-`]+/, '').trim())
    .find((line) => line.length > 0);
  return (firstLine ?? 'Leaf Agent').slice(0, 32);
}

function buildRobotMessagePayload(
  text: string,
  opts?: { readonly title?: string; readonly preferPlainText?: boolean },
): { readonly msgKey: string; readonly msgParam: string } {
  const useMarkdown =
    !opts?.preferPlainText &&
    (/^[#*>-]|[*_`#\[\]]/.test(text) || text.includes('\n'));
  if (useMarkdown) {
    return {
      msgKey: 'sampleMarkdown',
      msgParam: JSON.stringify({
        title: deriveMarkdownTitle(text, opts?.title),
        text,
      }),
    };
  }
  return {
    msgKey: 'sampleText',
    msgParam: JSON.stringify({ content: text }),
  };
}

function buildSessionWebhookPayload(
  text: string,
  opts?: { readonly title?: string; readonly preferPlainText?: boolean },
): Record<string, unknown> {
  const useMarkdown =
    !opts?.preferPlainText &&
    (/^[#*>-]|[*_`#\[\]]/.test(text) || text.includes('\n'));
  if (useMarkdown) {
    return {
      msgtype: 'markdown',
      markdown: {
        title: deriveMarkdownTitle(text, opts?.title),
        text,
      },
    };
  }
  return {
    msgtype: 'text',
    text: { content: text },
  };
}

function isCustomApiAllowed(apiBase: string, hasCustomFetch: boolean): boolean {
  if (hasCustomFetch) return true;
  try {
    const parsed = new URL(apiBase);
    return !ALLOWED_DINGTALK_API_HOST_RE.test(parsed.hostname) || parsed.protocol !== 'https:';
  } catch {
    return false;
  }
}

export class DingTalkApiClient {
  private readonly config: ResolvedDingTalkConfig;
  private readonly allowNonOfficialHosts: boolean;
  private cachedToken: { token: string; expiresAtMs: number } | null = null;
  private inflightToken: Promise<string> | null = null;

  constructor(config: ResolvedDingTalkConfig) {
    this.config = config;
    this.allowNonOfficialHosts = isCustomApiAllowed(
      config.apiBase || DEFAULT_DINGTALK_API_BASE,
      config.fetchImpl !== fetch,
    );
  }

  private redact(text: string): string {
    let out = text;
    if (this.config.clientSecret) {
      out = out.split(this.config.clientSecret).join('[REDACTED]');
    }
    if (this.cachedToken?.token) {
      out = out.split(this.cachedToken.token).join('[REDACTED]');
    }
    return out.slice(0, 240);
  }

  private async requestJson(
    url: string,
    init: {
      readonly method: 'GET' | 'POST';
      readonly headers?: Record<string, string>;
      readonly body?: Record<string, unknown>;
      readonly timeoutMs?: number;
      readonly signal?: AbortSignal;
    },
  ): Promise<Record<string, unknown>> {
    const timeoutMs = init.timeoutMs ?? this.config.requestTimeoutMs ?? DINGTALK_DEFAULT_REQUEST_TIMEOUT_MS;
    const controller = new AbortController();
    const onParentAbort = () => controller.abort();
    if (init.signal) {
      if (init.signal.aborted) controller.abort();
      else init.signal.addEventListener('abort', onParentAbort, { once: true });
    }
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref?.();
    try {
      await using guarded = await fetchWithSsrfGuard(
        url,
        {
          method: init.method,
          headers: {
            accept: 'application/json',
            ...(init.body ? { 'content-type': 'application/json' } : {}),
            ...(init.headers ?? {}),
          },
          ...(init.body ? { body: JSON.stringify(init.body) } : {}),
          signal: controller.signal,
        },
        {
          fetchImpl: this.config.fetchImpl,
          addressPolicy: 'public',
          allowInitialLoopback: this.allowNonOfficialHosts,
          maxRedirects: 0,
        },
      );
      const response = guarded.response;
      const bytes = await response.arrayBuffer();
      if (bytes.byteLength > MAX_JSON_RESPONSE_BYTES) {
        throw new DingTalkApiError('DingTalk API response exceeded size limit', {
          httpStatus: response.status,
          retryable: false,
        });
      }
      const rawText = new TextDecoder().decode(bytes);
      let parsed: Record<string, unknown> = {};
      if (rawText.trim().length > 0) {
        try {
          const val = JSON.parse(rawText);
          if (val && typeof val === 'object' && !Array.isArray(val)) {
            parsed = val as Record<string, unknown>;
          }
        } catch {
          if (!response.ok) {
            throw new DingTalkApiError(
              this.redact(`DingTalk API HTTP ${response.status}: ${rawText.slice(0, 120)}`),
              {
                httpStatus: response.status,
                retryable: response.status === 429 || response.status >= 500,
              },
            );
          }
          throw new DingTalkApiError(`DingTalk API returned invalid JSON (HTTP ${response.status})`, {
            httpStatus: response.status,
            retryable: false,
          });
        }
      }
      if (!response.ok) {
        const code = typeof parsed.code === 'string' ? parsed.code : undefined;
        const msg =
          (typeof parsed.message === 'string' && parsed.message.trim()) ||
          (typeof parsed.errmsg === 'string' && parsed.errmsg.trim()) ||
          `DingTalk API HTTP ${response.status}`;
        throw new DingTalkApiError(this.redact(msg), {
          httpStatus: response.status,
          code,
          retryable: response.status === 429 || response.status >= 500,
        });
      }
      if (typeof parsed.errcode === 'number' && parsed.errcode !== 0) {
        const msg =
          (typeof parsed.errmsg === 'string' && parsed.errmsg.trim()) ||
          `DingTalk error ${parsed.errcode}`;
        throw new DingTalkApiError(this.redact(msg), {
          httpStatus: response.status,
          code: String(parsed.errcode),
          retryable: parsed.errcode === -1,
        });
      }
      return parsed;
    } catch (err: unknown) {
      if (err instanceof DingTalkApiError) throw err;
      if (err instanceof SsrfBlockedError) {
        throw new DingTalkApiError(this.redact(err.message), { code: err.code, retryable: false });
      }
      const isAbort = err instanceof Error && err.name === 'AbortError';
      throw new DingTalkApiError(
        this.redact(isAbort ? 'DingTalk API request timed out or aborted' : err instanceof Error ? err.message : String(err)),
        { retryable: true },
      );
    } finally {
      clearTimeout(timer);
      if (init.signal) init.signal.removeEventListener('abort', onParentAbort);
    }
  }

  async getAccessToken(forceRefresh = false, opts?: { readonly timeoutMs?: number; readonly signal?: AbortSignal }): Promise<string> {
    const nowMs = this.config.now();
    if (!forceRefresh && this.cachedToken && this.cachedToken.expiresAtMs - TOKEN_EARLY_REFRESH_MS > nowMs) {
      return this.cachedToken.token;
    }
    if (!forceRefresh && this.inflightToken) {
      return this.inflightToken;
    }
    const fetchPromise = (async () => {
      const url = `${this.config.apiBase}/v1.0/oauth2/accessToken`;
      const data = await this.requestJson(url, {
        method: 'POST',
        body: {
          appKey: this.config.clientId,
          appSecret: this.config.clientSecret,
        },
        timeoutMs: opts?.timeoutMs,
        signal: opts?.signal,
      });
      const token = typeof data.accessToken === 'string' ? data.accessToken.trim() : '';
      if (!token) {
        throw new DingTalkApiError('DingTalk OAuth token response did not include accessToken', {
          retryable: false,
        });
      }
      const expireIn =
        typeof data.expireIn === 'number' && Number.isFinite(data.expireIn) && data.expireIn > 0
          ? data.expireIn
          : DEFAULT_TOKEN_TTL_SECONDS;
      this.cachedToken = {
        token,
        expiresAtMs: this.config.now() + expireIn * 1000,
      };
      return token;
    })();

    this.inflightToken = fetchPromise;
    try {
      return await fetchPromise;
    } finally {
      if (this.inflightToken === fetchPromise) {
        this.inflightToken = null;
      }
    }
  }

  async openStreamConnection(
    subscriptions: readonly DingTalkStreamSubscription[] = [
      { type: 'EVENT', topic: '*' },
      { type: 'CALLBACK', topic: DINGTALK_TOPIC_ROBOT },
    ],
    opts?: { readonly timeoutMs?: number; readonly signal?: AbortSignal },
  ): Promise<DingTalkStreamEndpoint> {
    const url = `${this.config.apiBase}/v1.0/gateway/connections/open`;
    const data = await this.requestJson(url, {
      method: 'POST',
      body: {
        clientId: this.config.clientId,
        clientSecret: this.config.clientSecret,
        ua: 'leaf-adapter-dingtalk/1.0.0',
        subscriptions: [...subscriptions],
      },
      timeoutMs: opts?.timeoutMs,
      signal: opts?.signal,
    });
    const endpoint = typeof data.endpoint === 'string' ? data.endpoint.trim() : '';
    const ticket = typeof data.ticket === 'string' ? data.ticket.trim() : '';
    if (!endpoint || !ticket) {
      throw new DingTalkApiError('DingTalk Stream open response missing endpoint or ticket', {
        retryable: true,
      });
    }
    let parsedEndpoint: URL;
    try {
      parsedEndpoint = new URL(endpoint);
    } catch {
      throw new DingTalkApiError('DingTalk Stream endpoint is not a valid URL', { retryable: false });
    }
    const allowedProtocol = this.allowNonOfficialHosts
      ? parsedEndpoint.protocol === 'wss:' || parsedEndpoint.protocol === 'ws:'
      : parsedEndpoint.protocol === 'wss:';
    if (!allowedProtocol) {
      throw new DingTalkApiError('DingTalk Stream endpoint must use WSS', { retryable: false });
    }
    if (!this.allowNonOfficialHosts && !ALLOWED_DINGTALK_API_HOST_RE.test(parsedEndpoint.hostname)) {
      throw new DingTalkApiError('DingTalk Stream endpoint must belong to an official DingTalk domain', {
        retryable: false,
      });
    }
    const endpointBlocked = this.allowNonOfficialHosts
      ? findBlockedProbeAddressReason(parsedEndpoint.hostname)
      : findBlockedPublicAddressReason(parsedEndpoint.hostname);
    if (endpointBlocked) {
      throw new DingTalkApiError(`DingTalk Stream endpoint blocked by SSRF policy: ${endpointBlocked}`, {
        code: 'SSRF_BLOCKED',
        retryable: false,
      });
    }
    if (
      !this.allowNonOfficialHosts &&
      this.config.fetchImpl === globalThis.fetch &&
      !shouldProxyUrl(`https://${parsedEndpoint.host}`, process.env)
    ) {
      const dnsCheck = await checkResolvedDnsForSsrf(
        parsedEndpoint.hostname,
        Date.now() + Math.min(5_000, opts?.timeoutMs ?? this.config.requestTimeoutMs ?? DINGTALK_DEFAULT_REQUEST_TIMEOUT_MS),
        undefined,
        findBlockedPublicAddressReason,
      );
      if (dnsCheck.status === 'blocked') {
        throw new DingTalkApiError(`DingTalk Stream endpoint DNS blocked by SSRF policy: ${dnsCheck.reason}`, {
          code: 'SSRF_BLOCKED',
          retryable: false,
        });
      }
    }
    parsedEndpoint.searchParams.set('ticket', ticket);
    return {
      endpoint,
      ticket,
      wsUrl: parsedEndpoint.toString(),
    };
  }

  invalidateAccessToken(expectedToken?: string): void {
    if (!expectedToken || this.cachedToken?.token === expectedToken) {
      this.cachedToken = null;
    }
  }

  private async withAccessTokenRetry<T>(
    opts: { readonly timeoutMs?: number; readonly signal?: AbortSignal } | undefined,
    fn: (token: string) => Promise<T>,
  ): Promise<T> {
    const token = await this.getAccessToken(false, opts);
    try {
      return await fn(token);
    } catch (err: unknown) {
      if (!isDingTalkAuthTokenError(err)) throw err;
      this.invalidateAccessToken(token);
      const freshToken = await this.getAccessToken(true, opts);
      try {
        return await fn(freshToken);
      } catch (retryErr: unknown) {
        if (isDingTalkAuthTokenError(retryErr)) {
          this.invalidateAccessToken(freshToken);
          throw new DingTalkApiError(retryErr.message, {
            httpStatus: retryErr.httpStatus,
            code: retryErr.code,
            retryable: true,
          });
        }
        throw retryErr;
      }
    }
  }

  async sendDirectRobotMessage(
    staffId: string,
    msgKey: string,
    msgParam: string,
    opts?: { readonly timeoutMs?: number; readonly signal?: AbortSignal },
  ): Promise<DingTalkSendResponse> {
    const data = await this.withAccessTokenRetry(opts, (token) =>
      this.requestJson(`${this.config.apiBase}/v1.0/robot/oToMessages/batchSend`, {
        method: 'POST',
        headers: { 'x-acs-dingtalk-access-token': token },
        body: {
          robotCode: this.config.robotCode,
          userIds: [staffId],
          msgKey,
          msgParam,
        },
        timeoutMs: opts?.timeoutMs,
        signal: opts?.signal,
      }),
    );
    return {
      processQueryKey: typeof data.processQueryKey === 'string' ? data.processQueryKey : undefined,
    };
  }

  async sendGroupRobotMessage(
    openConversationId: string,
    msgKey: string,
    msgParam: string,
    opts?: { readonly timeoutMs?: number; readonly signal?: AbortSignal },
  ): Promise<DingTalkSendResponse> {
    const data = await this.withAccessTokenRetry(opts, (token) =>
      this.requestJson(`${this.config.apiBase}/v1.0/robot/groupMessages/send`, {
        method: 'POST',
        headers: { 'x-acs-dingtalk-access-token': token },
        body: {
          robotCode: this.config.robotCode,
          openConversationId,
          msgKey,
          msgParam,
        },
        timeoutMs: opts?.timeoutMs,
        signal: opts?.signal,
      }),
    );
    return {
      processQueryKey: typeof data.processQueryKey === 'string' ? data.processQueryKey : undefined,
    };
  }

  async sendDirectMessage(
    staffId: string,
    text: string,
    opts?: { readonly title?: string; readonly preferPlainText?: boolean; readonly timeoutMs?: number },
  ): Promise<DingTalkSendResponse> {
    const payload = buildRobotMessagePayload(text, opts);
    return this.sendDirectRobotMessage(staffId, payload.msgKey, payload.msgParam, { timeoutMs: opts?.timeoutMs });
  }

  async sendGroupMessage(
    openConversationId: string,
    text: string,
    opts?: { readonly title?: string; readonly preferPlainText?: boolean; readonly timeoutMs?: number },
  ): Promise<DingTalkSendResponse> {
    const payload = buildRobotMessagePayload(text, opts);
    return this.sendGroupRobotMessage(openConversationId, payload.msgKey, payload.msgParam, { timeoutMs: opts?.timeoutMs });
  }

  async sendSessionWebhook(
    webhookUrl: string,
    text: string,
    opts?: { readonly title?: string; readonly preferPlainText?: boolean; readonly timeoutMs?: number },
  ): Promise<DingTalkSendResponse> {
    let parsed: URL;
    try {
      parsed = new URL(webhookUrl);
    } catch {
      throw new DingTalkApiError('Invalid DingTalk sessionWebhook URL', { retryable: false });
    }
    if (!this.allowNonOfficialHosts) {
      if (parsed.protocol !== 'https:' || !ALLOWED_DINGTALK_API_HOST_RE.test(parsed.hostname)) {
        throw new DingTalkApiError('Refusing to post to non-DingTalk sessionWebhook URL', {
          retryable: false,
        });
      }
    } else if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      throw new DingTalkApiError('Unsupported DingTalk sessionWebhook protocol', { retryable: false });
    }
    const webhookBlocked = this.allowNonOfficialHosts
      ? findBlockedProbeAddressReason(parsed.hostname)
      : findBlockedPublicAddressReason(parsed.hostname);
    if (webhookBlocked) {
      throw new DingTalkApiError(`DingTalk sessionWebhook blocked by SSRF policy: ${webhookBlocked}`, {
        code: 'SSRF_BLOCKED',
        retryable: false,
      });
    }
    const body = buildSessionWebhookPayload(text, opts);
    const data = await this.withAccessTokenRetry({ timeoutMs: opts?.timeoutMs }, (token) =>
      this.requestJson(parsed.toString(), {
        method: 'POST',
        headers: { 'x-acs-dingtalk-access-token': token },
        body,
        timeoutMs: opts?.timeoutMs,
      }),
    );
    return {
      processQueryKey:
        typeof data.processQueryKey === 'string'
          ? data.processQueryKey
          : typeof data.messageId === 'string'
            ? data.messageId
            : undefined,
    };
  }

  async downloadMessageFile(
    downloadCode: string,
    opts?: { readonly timeoutMs?: number; readonly signal?: AbortSignal; readonly maxBytes?: number },
  ): Promise<{ readonly bytes: Buffer; readonly contentType: string | null }> {
    const cleanCode = downloadCode.trim();
    if (!cleanCode) {
      throw new DingTalkApiError('DingTalk downloadCode is required', { retryable: false });
    }
    const meta = await this.withAccessTokenRetry(opts, (token) =>
      this.requestJson(`${this.config.apiBase}/v1.0/robot/messageFiles/download`, {
        method: 'POST',
        headers: { 'x-acs-dingtalk-access-token': token },
        body: {
          downloadCode: cleanCode,
          robotCode: this.config.robotCode,
        },
        timeoutMs: opts?.timeoutMs,
        signal: opts?.signal,
      }),
    );
    const downloadUrl = typeof meta.downloadUrl === 'string' ? meta.downloadUrl.trim() : '';
    if (!downloadUrl) {
      throw new DingTalkApiError('DingTalk messageFiles/download response missing downloadUrl', {
        retryable: false,
      });
    }
    let parsed: URL;
    try {
      parsed = new URL(downloadUrl);
    } catch {
      throw new DingTalkApiError('Invalid DingTalk media downloadUrl', { retryable: false });
    }
    if (!this.allowNonOfficialHosts) {
      if (parsed.protocol !== 'https:' || !ALLOWED_DINGTALK_MEDIA_HOST_RE.test(parsed.hostname)) {
        throw new DingTalkApiError('Refusing to download DingTalk media from non-official host', {
          retryable: false,
        });
      }
    } else if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      throw new DingTalkApiError('Unsupported DingTalk media downloadUrl protocol', { retryable: false });
    }

    const timeoutMs = opts?.timeoutMs ?? this.config.requestTimeoutMs ?? DINGTALK_DEFAULT_REQUEST_TIMEOUT_MS;
    const maxBytes = opts?.maxBytes ?? this.config.maxInboundMediaBytes ?? DINGTALK_MAX_INBOUND_MEDIA_BYTES;
    const controller = new AbortController();
    const onParentAbort = () => controller.abort();
    if (opts?.signal) {
      if (opts.signal.aborted) controller.abort();
      else opts.signal.addEventListener('abort', onParentAbort, { once: true });
    }
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref?.();
    try {
      await using guarded = await fetchWithSsrfGuard(
        parsed.toString(),
        {
          method: 'GET',
          signal: controller.signal,
        },
        {
          fetchImpl: this.config.fetchImpl,
          addressPolicy: 'public',
          allowInitialLoopback: this.allowNonOfficialHosts,
          httpsOnly: !this.allowNonOfficialHosts,
          maxRedirects: 5,
          validateUrl: !this.allowNonOfficialHosts
            ? (hopUrl) =>
                ALLOWED_DINGTALK_MEDIA_HOST_RE.test(hopUrl.hostname)
                  ? null
                  : 'Refusing to download DingTalk media from non-official host'
            : undefined,
        },
      );
      const response = guarded.response;
      if (!response.ok) {
        throw new DingTalkApiError(`DingTalk media download failed (HTTP ${response.status})`, {
          httpStatus: response.status,
          retryable: response.status === 429 || response.status >= 500,
        });
      }
      const contentLength = Number(response.headers.get('content-length') ?? '');
      if (Number.isFinite(contentLength) && contentLength > maxBytes) {
        throw new DingTalkApiError(`DingTalk media exceeds max size (${contentLength}B > ${maxBytes}B)`, {
          code: 'DINGTALK_MEDIA_TOO_LARGE',
          retryable: false,
        });
      }
      const rawBytes = Buffer.from(await response.arrayBuffer());
      if (rawBytes.byteLength > maxBytes) {
        throw new DingTalkApiError(`DingTalk media exceeds max size (${rawBytes.byteLength}B > ${maxBytes}B)`, {
          code: 'DINGTALK_MEDIA_TOO_LARGE',
          retryable: false,
        });
      }
      return {
        bytes: rawBytes,
        contentType: response.headers.get('content-type'),
      };
    } catch (err: unknown) {
      if (err instanceof DingTalkApiError) throw err;
      if (err instanceof SsrfBlockedError) {
        throw new DingTalkApiError(this.redact(err.message), { code: err.code, retryable: false });
      }
      const isAbort = err instanceof Error && err.name === 'AbortError';
      throw new DingTalkApiError(
        this.redact(isAbort ? 'DingTalk media download timed out or aborted' : err instanceof Error ? err.message : String(err)),
        { retryable: true },
      );
    } finally {
      clearTimeout(timer);
      if (opts?.signal) opts.signal.removeEventListener('abort', onParentAbort);
    }
  }

  async uploadMedia(
    params: {
      readonly type: 'image' | 'file' | 'voice';
      readonly data: Buffer;
      readonly fileName: string;
      readonly mimeType?: string;
    },
    opts?: { readonly timeoutMs?: number; readonly signal?: AbortSignal },
  ): Promise<string> {
    const timeoutMs = opts?.timeoutMs ?? Math.max(this.config.requestTimeoutMs ?? DINGTALK_DEFAULT_REQUEST_TIMEOUT_MS, 20_000);
    const data = await this.withAccessTokenRetry({ timeoutMs, signal: opts?.signal }, async (token) => {
      const url = `${this.config.oapiBase}/media/upload?access_token=${encodeURIComponent(token)}&type=${encodeURIComponent(params.type)}`;
      const controller = new AbortController();
      const onParentAbort = () => controller.abort();
      if (opts?.signal) {
        if (opts.signal.aborted) controller.abort();
        else opts.signal.addEventListener('abort', onParentAbort, { once: true });
      }
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      timer.unref?.();
      try {
        const view = new Uint8Array(params.data.buffer as ArrayBuffer, params.data.byteOffset, params.data.byteLength);
        const blob = new Blob([view], { type: params.mimeType || 'application/octet-stream' });
        const form = new FormData();
        form.append('media', blob, params.fileName);
        await using guarded = await fetchWithSsrfGuard(
          url,
          {
            method: 'POST',
            body: form,
            signal: controller.signal,
          },
          {
            fetchImpl: this.config.fetchImpl,
            addressPolicy: 'public',
            allowInitialLoopback: this.allowNonOfficialHosts,
            maxRedirects: 0,
          },
        );
        const response = guarded.response;
        const bytes = await response.arrayBuffer();
        if (bytes.byteLength > MAX_JSON_RESPONSE_BYTES) {
          throw new DingTalkApiError('DingTalk media upload response exceeded size limit', {
            httpStatus: response.status,
            retryable: false,
          });
        }
        const rawText = new TextDecoder().decode(bytes);
        let parsed: Record<string, unknown> = {};
        if (rawText.trim().length > 0) {
          try {
            const val = JSON.parse(rawText);
            if (val && typeof val === 'object' && !Array.isArray(val)) {
              parsed = val as Record<string, unknown>;
            }
          } catch {
            throw new DingTalkApiError(`DingTalk media upload returned invalid JSON (HTTP ${response.status})`, {
              httpStatus: response.status,
              retryable: response.status === 429 || response.status >= 500,
            });
          }
        }
        if (!response.ok) {
          const code = typeof parsed.code === 'string' ? parsed.code : typeof parsed.errcode === 'number' ? String(parsed.errcode) : undefined;
          const msg =
            (typeof parsed.message === 'string' && parsed.message.trim()) ||
            (typeof parsed.errmsg === 'string' && parsed.errmsg.trim()) ||
            `DingTalk media upload HTTP ${response.status}`;
          throw new DingTalkApiError(this.redact(msg), {
            httpStatus: response.status,
            code,
            retryable: response.status === 429 || response.status >= 500,
          });
        }
        if (typeof parsed.errcode === 'number' && parsed.errcode !== 0) {
          const msg =
            (typeof parsed.errmsg === 'string' && parsed.errmsg.trim()) ||
            `DingTalk media upload error ${parsed.errcode}`;
          throw new DingTalkApiError(this.redact(msg), {
            httpStatus: response.status,
            code: String(parsed.errcode),
            retryable: parsed.errcode === -1,
          });
        }
        return parsed;
      } catch (err: unknown) {
        if (err instanceof DingTalkApiError) throw err;
        if (err instanceof SsrfBlockedError) {
          throw new DingTalkApiError(this.redact(err.message), { code: err.code, retryable: false });
        }
        const isAbort = err instanceof Error && err.name === 'AbortError';
        throw new DingTalkApiError(
          this.redact(isAbort ? 'DingTalk media upload timed out or aborted' : err instanceof Error ? err.message : String(err)),
          { retryable: true },
        );
      } finally {
        clearTimeout(timer);
        if (opts?.signal) opts.signal.removeEventListener('abort', onParentAbort);
      }
    });

    const mediaId = typeof data.media_id === 'string' ? data.media_id.trim() : '';
    if (!mediaId) {
      throw new DingTalkApiError('DingTalk media upload response missing media_id', { retryable: false });
    }
    return mediaId;
  }

  async probeCredentials(timeoutMs = 10_000): Promise<ChannelProbeResult> {
    const startedAt = this.config.now();
    try {
      await this.getAccessToken(true, { timeoutMs });
      const checkedAt = this.config.now();
      return {
        ok: true,
        checkedAt,
        latencyMs: Math.max(0, checkedAt - startedAt),
      };
    } catch (err: unknown) {
      const checkedAt = this.config.now();
      return {
        ok: false,
        checkedAt,
        latencyMs: Math.max(0, checkedAt - startedAt),
        error: this.redact(err instanceof Error ? err.message : String(err)),
      };
    }
  }
}
