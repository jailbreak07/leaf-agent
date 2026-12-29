import { randomUUID } from 'node:crypto';
import type {
  ChannelConnectorScope,
  ChannelPairingPollResult,
  ChannelPairingProvider,
  ChannelPairingSession,
} from '../../gateway/src/index.ts';

/** Official Feishu/Lark one-click app registration endpoint (RFC 8628 device flow). */
export const FEISHU_APP_REGISTRATION_URL = 'https://accounts.feishu.cn/oauth/v1/app/registration';
const DEFAULT_EXPIRES_IN_SECONDS = 600;
const DEFAULT_INTERVAL_MS = 5000;
const MAX_RESPONSE_BYTES = 64 * 1024;

interface RegistrationSession {
  readonly session: ChannelPairingSession;
  readonly deviceCode: string;
  endpoint: string;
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
): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await fetchImpl(endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(fields).toString(),
  });
  const bytes = await response.arrayBuffer();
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

  constructor(opts: {
    fetchImpl?: typeof fetch;
    scope: ChannelConnectorScope;
    endpoint?: string;
  }) {
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.scope = opts.scope;
    this.endpoint = opts.endpoint?.trim() || FEISHU_APP_REGISTRATION_URL;
    const parsed = new URL(this.endpoint);
    if (parsed.username || parsed.password || parsed.search || parsed.hash || !['http:', 'https:'].includes(parsed.protocol)) {
      throw new Error('Feishu pairing endpoint must be a URL without credentials or query parameters');
    }
  }

  async beginPairing(): Promise<ChannelPairingSession> {
    const response = await postRegistration(this.fetchImpl, this.endpoint, {
      action: 'begin',
      archetype: 'PersonalAgent',
      auth_method: 'client_secret',
      request_user_info: 'open_id tenant_brand',
    });
    const deviceCode = stringField(response.body.device_code);
    if (response.status < 200 || response.status >= 300 || !deviceCode) {
      throw new Error(remoteError(response.body));
    }
    const userCode = stringField(response.body.user_code);
    const verificationUri =
      stringField(response.body.verification_uri_complete) ||
      stringField(response.body.verification_uri) ||
      (userCode ? `https://open.feishu.cn/page/cli?user_code=${encodeURIComponent(userCode)}` : '');
    const expiresAt = Date.now() + integerField(response.body.expire_in ?? response.body.expires_in, DEFAULT_EXPIRES_IN_SECONDS) * 1000;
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
    if (!record || record.session.expiresAt <= Date.now()) {
      this.sessions.delete(sessionId);
      return { status: 'expired', sessionId, channel: 'feishu', scope: this.scope, error: 'Pairing session has expired' };
    }
    const response = await postRegistration(this.fetchImpl, record.endpoint, {
      action: 'poll',
      device_code: record.deviceCode,
    });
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
      this.sessions.delete(sessionId);
      const userInfo = response.body.user_info && typeof response.body.user_info === 'object'
        ? response.body.user_info as Record<string, unknown>
        : null;
      const ownerOpenId = stringField(userInfo?.open_id);
      return {
        status: 'authorized',
        sessionId,
        channel: 'feishu',
        scope: this.scope,
        config: {
          appId,
          appSecret,
          inboundMode: 'ws',
          ...(ownerOpenId ? { ownerOpenId } : {}),
        },
      };
    }
    this.sessions.delete(sessionId);
    return { status: 'error', sessionId, channel: 'feishu', scope: this.scope, error: remoteError(response.body) };
  }

  async commitCredentials(sessionId: string, _config: Record<string, unknown>): Promise<void> {
    const record = this.sessions.get(sessionId);
    if (!record || record.session.expiresAt <= Date.now()) {
      this.sessions.delete(sessionId);
      throw new Error('Pairing session has expired');
    }
    this.sessions.delete(sessionId);
  }
}
