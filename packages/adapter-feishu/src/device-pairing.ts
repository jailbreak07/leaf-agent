import { randomUUID } from 'node:crypto';
import type {
  ChannelConnectorScope,
  ChannelPairingPollResult,
  ChannelPairingProvider,
  ChannelPairingSession,
} from '../../gateway/src/index.ts';
import { createRequestAbortScope, raceWithAbort } from './http-timeout.ts';
import { fetchWithSsrfGuard } from '@leaf/platform/ssrf';

/** Official Feishu/Lark one-click app registration endpoint (RFC 8628 device flow). */
export const FEISHU_APP_REGISTRATION_URL = 'https://accounts.feishu.cn/oauth/v1/app/registration';
const DEFAULT_EXPIRES_IN_SECONDS = 600;
const DEFAULT_INTERVAL_MS = 5000;
const DEFAULT_PAIRING_TIMEOUT_MS = 10_000;
const MAX_RESPONSE_BYTES = 64 * 1024;
const MAX_ACTIVE_SESSIONS = 64;

interface RegistrationSession {
  readonly session: ChannelPairingSession;
  readonly deviceCode: string;
  endpoint: string;
  authorizedConfig?: Record<string, unknown>;
}

function stringField(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function integerField(value: unknown, fallback: number): number {
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
}

async function postRegistration(
  fetchImpl: typeof fetch,
  endpoint: string,
  fields: Record<string, string>,
  timeoutMs: number,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const scope = createRequestAbortScope({
    label: 'Feishu pairing request',
    timeoutMs,
  });
  try {
    await using guarded = await raceWithAbort(
      fetchWithSsrfGuard(
        endpoint,
        {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams(fields).toString(),
          signal: scope.signal,
        },
        {
          fetchImpl,
          addressPolicy: 'public',
          allowInitialLoopback: fetchImpl !== globalThis.fetch,
          maxRedirects: 0,
        },
      ),
      scope.signal,
      scope.createError,
    );
    const response = guarded.response;
    const bytes = await raceWithAbort(response.arrayBuffer(), scope.signal, scope.createError);
    if (bytes.byteLength > MAX_RESPONSE_BYTES) throw new Error('Feishu pairing response is too large');
    let body: unknown;
    try {
      body = JSON.parse(new TextDecoder().decode(bytes));
    } catch {
      throw new Error(`Feishu pairing returned invalid JSON (HTTP ${response.status})`);
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new Error(`Feishu pairing returned an invalid response (HTTP ${response.status})`);
    }
    return { status: response.status, body: body as Record<string, unknown> };
  } catch (err: unknown) {
    if (scope.timedOut || scope.externalAborted) {
      throw scope.createError();
    }
    throw err;
  } finally {
    scope.cleanup();
  }
}

function remoteError(body: Record<string, unknown>): string {
  const error = stringField(body.error);
  const description = stringField(body.error_description) || stringField(body.msg);
  return description || error || 'Feishu pairing request failed';
}

/**
 * Feishu's browser-safe device flow. The provider keeps device codes in memory
 * and returns only a short opaque session ID to the Gateway and Console.
 */
export class FeishuPairingProvider implements ChannelPairingProvider {
  private readonly fetchImpl: typeof fetch;
  private readonly scope: ChannelConnectorScope;
  private readonly sessions = new Map<string, RegistrationSession>();
  private readonly endpoint: string;
  private readonly timeoutMs: number;
  private readonly now: () => number;

  constructor(opts: {
    fetchImpl?: typeof fetch;
    scope: ChannelConnectorScope;
    endpoint?: string;
    timeoutMs?: number;
    now?: () => number;
  }) {
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.scope = opts.scope;
    this.endpoint = opts.endpoint?.trim() || FEISHU_APP_REGISTRATION_URL;
    this.timeoutMs = integerField(opts.timeoutMs, DEFAULT_PAIRING_TIMEOUT_MS);
    this.now = opts.now ?? (() => Date.now());
    const parsed = new URL(this.endpoint);
    if (parsed.username || parsed.password || parsed.search || parsed.hash || !['http:', 'https:'].includes(parsed.protocol)) {
      throw new Error('Feishu pairing endpoint must be a URL without credentials or query parameters');
    }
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
      throw new Error('Too many active Feishu pairing sessions');
    }
    const response = await postRegistration(
      this.fetchImpl,
      this.endpoint,
      {
        action: 'begin',
        archetype: 'PersonalAgent',
        auth_method: 'client_secret',
        request_user_info: 'open_id tenant_brand',
      },
      this.timeoutMs,
    );
    const deviceCode = stringField(response.body.device_code);
    if (response.status < 200 || response.status >= 300 || !deviceCode) {
      throw new Error(remoteError(response.body));
    }
    const userCode = stringField(response.body.user_code);
    const verificationUri =
      stringField(response.body.verification_uri_complete) ||
      stringField(response.body.verification_uri) ||
      (userCode ? `https://open.feishu.cn/page/cli?user_code=${encodeURIComponent(userCode)}` : '');
    const expiresAt = this.now() + integerField(response.body.expire_in ?? response.body.expires_in, DEFAULT_EXPIRES_IN_SECONDS) * 1000;
    const session: ChannelPairingSession = {
      sessionId: randomUUID(),
      channel: 'feishu',
      scope: this.scope,
      verificationUri,
      ...(userCode ? { userCode } : {}),
      expiresAt,
      intervalMs: integerField(response.body.interval, DEFAULT_INTERVAL_MS),
    };
    if (!verificationUri) throw new Error('Feishu pairing response did not include a verification URI');
    this.sessions.set(session.sessionId, { session, deviceCode, endpoint: this.endpoint });
    return session;
  }

  async pollPairing(sessionId: string): Promise<ChannelPairingPollResult> {
    const record = this.sessions.get(sessionId);
    if (!record || record.session.expiresAt <= this.now()) {
      this.sessions.delete(sessionId);
      return { status: 'expired', sessionId, channel: 'feishu', scope: this.scope, error: 'Pairing session has expired' };
    }
    if (record.authorizedConfig) {
      return {
        status: 'authorized',
        sessionId,
        channel: 'feishu',
        scope: this.scope,
        config: { ...record.authorizedConfig },
      };
    }
    const response = await postRegistration(
      this.fetchImpl,
      record.endpoint,
      {
        action: 'poll',
        device_code: record.deviceCode,
      },
      this.timeoutMs,
    );
    const error = stringField(response.body.error);
    if (error === 'authorization_pending' || error === 'slow_down') {
      return { status: 'pending', sessionId, channel: 'feishu', scope: this.scope };
    }
    if (error === 'access_denied') {
      this.sessions.delete(sessionId);
      return { status: 'denied', sessionId, channel: 'feishu', scope: this.scope, error: remoteError(response.body) };
    }
    if (error === 'expired_token' || error === 'invalid_grant') {
      this.sessions.delete(sessionId);
      return { status: 'expired', sessionId, channel: 'feishu', scope: this.scope, error: remoteError(response.body) };
    }
    const appId = stringField(response.body.client_id);
    const appSecret = stringField(response.body.client_secret);
    if (response.status >= 200 && response.status < 300 && appId && appSecret) {
      const userInfo = response.body.user_info && typeof response.body.user_info === 'object'
        ? response.body.user_info as Record<string, unknown>
        : null;
      const ownerOpenId = stringField(userInfo?.open_id);
      const config = {
        appId,
        appSecret,
        inboundMode: 'ws',
        ...(ownerOpenId ? { ownerOpenId } : {}),
      };
      // Preserve the authorized credentials in memory until commitCredentials() confirms
      // GatewayChannelManager.configureChannel() succeeded, so transient mount errors
      // do not destroy the completed QR authorization.
      record.authorizedConfig = config;
      return {
        status: 'authorized',
        sessionId,
        channel: 'feishu',
        scope: this.scope,
        config: { ...config },
      };
    }
    this.sessions.delete(sessionId);
    return { status: 'error', sessionId, channel: 'feishu', scope: this.scope, error: remoteError(response.body) };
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
