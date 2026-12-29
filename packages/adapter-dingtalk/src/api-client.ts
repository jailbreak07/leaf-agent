import type { ChannelProbeResult } from '../../gateway/src/index.ts';
import {
  DEFAULT_DINGTALK_API_BASE,
  DINGTALK_DEFAULT_REQUEST_TIMEOUT_MS,
  DINGTALK_TOPIC_ROBOT,
  type DingTalkStreamSubscription,
  type ResolvedDingTalkConfig,
} from './types.ts';

const ALLOWED_DINGTALK_API_HOST_RE = /(?:^|\.)(?:dingtalk\.com|dingtalk\.io)$/i;
const MAX_JSON_RESPONSE_BYTES = 256 * 1024;
const TOKEN_EARLY_REFRESH_MS = 60_000;
const DEFAULT_TOKEN_TTL_SECONDS = 7200;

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
      const response = await this.config.fetchImpl(url, {
        method: init.method,
        headers: {
          accept: 'application/json',
          ...(init.body ? { 'content-type': 'application/json' } : {}),
          ...(init.headers ?? {}),
        },
        ...(init.body ? { body: JSON.stringify(init.body) } : {}),
        redirect: 'error',
        signal: controller.signal,
      });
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
    parsedEndpoint.searchParams.set('ticket', ticket);
    return {
      endpoint,
      ticket,
      wsUrl: parsedEndpoint.toString(),
    };
  }

  async sendDirectMessage(
    staffId: string,
    text: string,
    opts?: { readonly title?: string; readonly preferPlainText?: boolean; readonly timeoutMs?: number },
  ): Promise<DingTalkSendResponse> {
    const token = await this.getAccessToken(false, { timeoutMs: opts?.timeoutMs });
    const payload = buildRobotMessagePayload(text, opts);
    const data = await this.requestJson(`${this.config.apiBase}/v1.0/robot/oToMessages/batchSend`, {
      method: 'POST',
      headers: { 'x-acs-dingtalk-access-token': token },
      body: {
        robotCode: this.config.robotCode,
        userIds: [staffId],
        msgKey: payload.msgKey,
        msgParam: payload.msgParam,
      },
      timeoutMs: opts?.timeoutMs,
    });
    return {
      processQueryKey: typeof data.processQueryKey === 'string' ? data.processQueryKey : undefined,
    };
  }

  async sendGroupMessage(
    openConversationId: string,
    text: string,
    opts?: { readonly title?: string; readonly preferPlainText?: boolean; readonly timeoutMs?: number },
  ): Promise<DingTalkSendResponse> {
    const token = await this.getAccessToken(false, { timeoutMs: opts?.timeoutMs });
    const payload = buildRobotMessagePayload(text, opts);
    const data = await this.requestJson(`${this.config.apiBase}/v1.0/robot/groupMessages/send`, {
      method: 'POST',
      headers: { 'x-acs-dingtalk-access-token': token },
      body: {
        robotCode: this.config.robotCode,
        openConversationId,
        msgKey: payload.msgKey,
        msgParam: payload.msgParam,
      },
      timeoutMs: opts?.timeoutMs,
    });
    return {
      processQueryKey: typeof data.processQueryKey === 'string' ? data.processQueryKey : undefined,
    };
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
    }
    const token = await this.getAccessToken(false, { timeoutMs: opts?.timeoutMs });
    const body = buildSessionWebhookPayload(text, opts);
    const data = await this.requestJson(parsed.toString(), {
      method: 'POST',
      headers: { 'x-acs-dingtalk-access-token': token },
      body,
      timeoutMs: opts?.timeoutMs,
    });
    return {
      processQueryKey:
        typeof data.processQueryKey === 'string'
          ? data.processQueryKey
          : typeof data.messageId === 'string'
            ? data.messageId
            : undefined,
    };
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
