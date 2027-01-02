import { randomUUID } from 'node:crypto';
import type {
  ChannelConnectorScope,
  ChannelPairingPollResult,
  ChannelPairingProvider,
  ChannelPairingSession,
} from '../../gateway/src/index.ts';
import { fetchWithSsrfGuard, findBlockedProbeAddressReason } from '@leaf/platform/ssrf';
import {
  DEFAULT_DINGTALK_OAPI_BASE,
  DEFAULT_DINGTALK_REGISTRATION_SOURCE,
  DINGTALK_DEFAULT_REQUEST_TIMEOUT_MS,
} from './types.ts';

/** Official DingTalk one-click bot registration base URL (init -> begin -> poll). */
export const DINGTALK_REGISTRATION_BASE_URL = DEFAULT_DINGTALK_OAPI_BASE;
export const DINGTALK_REGISTRATION_SOURCE = DEFAULT_DINGTALK_REGISTRATION_SOURCE;

const ALLOWED_DINGTALK_HOST_RE = /(?:^|\.)(?:dingtalk\.com|dingtalk\.io)$/i;
const DEFAULT_EXPIRES_IN_SECONDS = 7200;
const DEFAULT_INTERVAL_SECONDS = 2;
const MIN_INTERVAL_MS = 1_000;
const MAX_INTERVAL_MS = 30_000;
const MAX_RESPONSE_BYTES = 64 * 1024;
const MAX_ACTIVE_SESSIONS = 64;

interface RegistrationSession {
  readonly session: ChannelPairingSession;
  readonly deviceCode: string;
  readonly baseUrl: string;
  authorizedConfig?: Record<string, unknown>;
}

function stringField(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function positiveIntegerField(value: unknown, fallback: number): number {
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
}

function validateRegistrationBaseUrl(raw: string, allowCustom: boolean): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error('DingTalk registration base URL must be a valid URL');
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error('DingTalk registration base URL must not contain credentials, query parameters, or hash');
  }
  if (!allowCustom) {
    if (parsed.protocol !== 'https:') {
      throw new Error('DingTalk registration base URL must use HTTPS');
    }
    if (!ALLOWED_DINGTALK_HOST_RE.test(parsed.hostname)) {
      throw new Error('DingTalk registration base URL must point to an official DingTalk domain');
    }
  } else if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error('DingTalk registration base URL must use HTTP or HTTPS');
  } else {
    const blocked = findBlockedProbeAddressReason(parsed.hostname);
    if (blocked) {
      throw new Error(`DingTalk registration base URL blocked by SSRF policy: ${blocked}`);
    }
  }
  return parsed.toString().replace(/\/+$/, '');
}

async function postRegistrationJson(
  fetchImpl: typeof fetch,
  url: string,
  payload: Record<string, unknown>,
  timeoutMs: number,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    await using guarded = await fetchWithSsrfGuard(
      url,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json',
        },
        body: JSON.stringify(payload),
        signal: controller.signal,
      },
      {
        fetchImpl,
        addressPolicy: 'public',
        allowInitialLoopback: true,
        maxRedirects: 0,
      },
    );
    const response = guarded.response;
    const bytes = await response.arrayBuffer();
    if (bytes.byteLength > MAX_RESPONSE_BYTES) {
      throw new Error('DingTalk pairing response is too large');
    }
    let body: unknown;
    try {
      body = JSON.parse(new TextDecoder().decode(bytes));
    } catch {
      throw new Error(`DingTalk pairing returned invalid JSON (HTTP ${response.status})`);
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new Error(`DingTalk pairing returned an invalid response (HTTP ${response.status})`);
    }
    return { status: response.status, body: body as Record<string, unknown> };
  } finally {
    clearTimeout(timer);
  }
}

function remoteRegistrationError(body: Record<string, unknown>, fallback: string): string {
  const failReason = stringField(body.fail_reason);
  const errmsg = stringField(body.errmsg) || stringField(body.message);
  const errcode = typeof body.errcode === 'number' ? body.errcode : undefined;
  if (failReason) return failReason;
  if (errmsg && errcode !== undefined && errcode !== 0) {
    return `${errmsg} (errcode=${errcode})`;
  }
  return errmsg || fallback;
}

/**
 * DingTalk's official browser-safe one-click bot registration device flow
 * (`oapi.dingtalk.com/app/registration/{init,begin,poll}`). Keeps `device_code`
 * strictly in memory and returns only an opaque session ID + verification URL
 * to the Gateway and Console.
 */
export class DingTalkPairingProvider implements ChannelPairingProvider {
  private readonly fetchImpl: typeof fetch;
  private readonly scope: ChannelConnectorScope;
  private readonly baseUrl: string;
  private readonly source: string;
  private readonly timeoutMs: number;
  private readonly now: () => number;
  private readonly sessions = new Map<string, RegistrationSession>();

  constructor(opts: {
    readonly scope: ChannelConnectorScope;
    readonly fetchImpl?: typeof fetch;
    readonly baseUrl?: string;
    readonly source?: string;
    readonly env?: NodeJS.ProcessEnv;
    readonly timeoutMs?: number;
    readonly now?: () => number;
  }) {
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.scope = opts.scope;
    const env = opts.env ?? {};
    const allowCustom =
      Boolean(opts.fetchImpl) ||
      env.LEAF_DINGTALK_ALLOW_CUSTOM_API_BASE?.trim() === '1';
    const rawBase =
      opts.baseUrl?.trim() ||
      env.LEAF_DINGTALK_REGISTRATION_BASE_URL?.trim() ||
      DINGTALK_REGISTRATION_BASE_URL;
    this.baseUrl = validateRegistrationBaseUrl(rawBase, allowCustom);
    this.source =
      opts.source?.trim() ||
      env.LEAF_DINGTALK_REGISTRATION_SOURCE?.trim() ||
      DINGTALK_REGISTRATION_SOURCE;
    this.timeoutMs = positiveIntegerField(opts.timeoutMs, DINGTALK_DEFAULT_REQUEST_TIMEOUT_MS);
    this.now = opts.now ?? (() => Date.now());
  }

  private pruneExpiredSessions(): void {
    const nowMs = this.now();
    for (const [id, record] of this.sessions) {
      if (record.session.expiresAt <= nowMs) {
        this.sessions.delete(id);
      }
    }
  }

  async beginPairing(): Promise<ChannelPairingSession> {
    this.pruneExpiredSessions();
    if (this.sessions.size >= MAX_ACTIVE_SESSIONS) {
      throw new Error('Too many active DingTalk pairing sessions');
    }

    const initResp = await postRegistrationJson(
      this.fetchImpl,
      `${this.baseUrl}/app/registration/init`,
      { source: this.source },
      this.timeoutMs,
    );
    const nonce = stringField(initResp.body.nonce);
    if (initResp.status < 200 || initResp.status >= 300 || initResp.body.errcode !== 0 || !nonce) {
      throw new Error(remoteRegistrationError(initResp.body, 'DingTalk registration init failed'));
    }

    const beginResp = await postRegistrationJson(
      this.fetchImpl,
      `${this.baseUrl}/app/registration/begin`,
      { nonce },
      this.timeoutMs,
    );
    const deviceCode = stringField(beginResp.body.device_code);
    const verificationUri =
      stringField(beginResp.body.verification_uri_complete) ||
      stringField(beginResp.body.verification_uri);
    if (
      beginResp.status < 200 ||
      beginResp.status >= 300 ||
      beginResp.body.errcode !== 0 ||
      !deviceCode ||
      !verificationUri
    ) {
      throw new Error(remoteRegistrationError(beginResp.body, 'DingTalk registration begin failed'));
    }

    const userCode = stringField(beginResp.body.user_code);
    const expiresInSeconds = positiveIntegerField(beginResp.body.expires_in, DEFAULT_EXPIRES_IN_SECONDS);
    const intervalSeconds = positiveIntegerField(beginResp.body.interval, DEFAULT_INTERVAL_SECONDS);
    const intervalMs = Math.min(Math.max(intervalSeconds * 1000, MIN_INTERVAL_MS), MAX_INTERVAL_MS);

    const session: ChannelPairingSession = {
      sessionId: randomUUID(),
      channel: 'dingtalk',
      scope: this.scope,
      verificationUri,
      ...(userCode ? { userCode } : {}),
      expiresAt: this.now() + expiresInSeconds * 1000,
      intervalMs,
    };

    this.sessions.set(session.sessionId, {
      session,
      deviceCode,
      baseUrl: this.baseUrl,
    });
    return session;
  }

  async pollPairing(sessionId: string): Promise<ChannelPairingPollResult> {
    const record = this.sessions.get(sessionId);
    if (!record || record.session.expiresAt <= this.now()) {
      this.sessions.delete(sessionId);
      return {
        status: 'expired',
        sessionId,
        channel: 'dingtalk',
        scope: this.scope,
        error: 'Pairing session has expired',
      };
    }

    if (record.authorizedConfig) {
      return {
        status: 'authorized',
        sessionId,
        channel: 'dingtalk',
        scope: this.scope,
        config: { ...record.authorizedConfig },
      };
    }

    const pollResp = await postRegistrationJson(
      this.fetchImpl,
      `${record.baseUrl}/app/registration/poll`,
      { device_code: record.deviceCode },
      this.timeoutMs,
    );

    if (pollResp.status < 200 || pollResp.status >= 300 || pollResp.body.errcode !== 0) {
      this.sessions.delete(sessionId);
      return {
        status: 'error',
        sessionId,
        channel: 'dingtalk',
        scope: this.scope,
        error: remoteRegistrationError(pollResp.body, 'DingTalk pairing poll failed'),
      };
    }

    const statusRaw = stringField(pollResp.body.status).toUpperCase();
    if (statusRaw === 'WAITING') {
      return {
        status: 'pending',
        sessionId,
        channel: 'dingtalk',
        scope: this.scope,
      };
    }

    if (statusRaw === 'EXPIRED') {
      this.sessions.delete(sessionId);
      return {
        status: 'expired',
        sessionId,
        channel: 'dingtalk',
        scope: this.scope,
        error: 'DingTalk pairing QR code has expired',
      };
    }

    if (statusRaw === 'FAIL') {
      this.sessions.delete(sessionId);
      const reason = remoteRegistrationError(pollResp.body, 'DingTalk pairing failed');
      const denied = /cancel|deny|denied|reject|拒绝|取消/i.test(reason);
      return {
        status: denied ? 'denied' : 'error',
        sessionId,
        channel: 'dingtalk',
        scope: this.scope,
        error: reason,
      };
    }

    if (statusRaw === 'SUCCESS') {
      const clientId = stringField(pollResp.body.client_id);
      const clientSecret = stringField(pollResp.body.client_secret);
      if (!clientId || !clientSecret) {
        this.sessions.delete(sessionId);
        return {
          status: 'error',
          sessionId,
          channel: 'dingtalk',
          scope: this.scope,
          error: 'DingTalk authorization succeeded without returning credentials',
        };
      }
      const config = {
        clientId,
        clientSecret,
        inboundMode: 'stream',
      };
      // Keep the authorized credentials cached in-memory until commitCredentials() confirms
      // that GatewayChannelManager.configureChannel() succeeded, so transient mount failures
      // do not force the user to re-scan the QR code.
      record.authorizedConfig = config;
      return {
        status: 'authorized',
        sessionId,
        channel: 'dingtalk',
        scope: this.scope,
        config: { ...config },
      };
    }

    this.sessions.delete(sessionId);
    return {
      status: 'error',
      sessionId,
      channel: 'dingtalk',
      scope: this.scope,
      error: remoteRegistrationError(pollResp.body, `Unexpected DingTalk pairing status: ${statusRaw || 'empty'}`),
    };
  }

  async commitCredentials(sessionId: string, _config: Record<string, unknown>): Promise<void> {
    const record = this.sessions.get(sessionId);
    if (!record || record.session.expiresAt <= this.now()) {
      this.sessions.delete(sessionId);
      throw new Error('Pairing session has expired');
    }
    this.sessions.delete(sessionId);
  }
}
