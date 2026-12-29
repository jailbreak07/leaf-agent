// Owner-only channel-agnostic settings & hot-plug HTTP routes for Gateway:
//   - GET    /api/settings/channels
//   - PUT    /api/settings/channels/:channel
//   - DELETE /api/settings/channels/:channel

import { sendError, sendJson } from '../auth.ts';
import type { ImAdapterHealth, ImAdapterPairingState } from '../adapters/interface.ts';
import {
  sanitizeChannelError,
  type ChannelConfigFieldDescriptor,
  type ChannelDeviceSetupPollResult,
  type ChannelDeviceSetupSession,
  type ChannelPluginCapabilities,
} from '../builtin-channels.ts';
import {
  admitRoute,
  assertOriginCsrfHeaders,
  readJsonBody,
  safeDecodeURIComponent,
  sendCaughtRouteError,
  type RouteRequest,
} from './context.ts';

export interface ChannelStatusView {
  readonly id: string;
  readonly name: string;
  readonly displayName: string;
  readonly version: string;
  readonly description?: string;
  readonly capabilities: ChannelPluginCapabilities;
  readonly configFields: readonly ChannelConfigFieldDescriptor[];
  readonly source: 'vault' | 'env' | 'plugin' | 'none';
  readonly enabled: boolean;
  readonly mounted: boolean;
  readonly envConfigured: boolean;
  readonly disabledByVault: boolean;
  readonly configured: boolean;
  readonly config: Record<string, unknown>;
  readonly health: ImAdapterHealth;
  readonly pairing: ImAdapterPairingState | null;
  readonly updatedAt: number | null;
  readonly lastError: string | null;
}

export interface ChannelConfigureResult {
  readonly channel: ChannelStatusView;
  readonly meta?: Record<string, unknown>;
}

export interface GatewayChannelController {
  listChannels(): Promise<ChannelStatusView[]>;
  configureChannel(channelId: string, rawConfig: Record<string, unknown>): Promise<ChannelConfigureResult>;
  disconnectChannel(channelId: string): Promise<ChannelStatusView>;
  beginPairing?(channelId: string): Promise<ChannelDeviceSetupSession>;
  pollPairing?(channelId: string, sessionId: string): Promise<ChannelDeviceSetupPollResult & { channel?: ChannelStatusView }>;
  commitPairing?(channelId: string, sessionId: string, config: Record<string, unknown>): Promise<ChannelConfigureResult>;
}

function collectSubmittedSecrets(body: Record<string, unknown>): string[] {
  const secrets: string[] = [];
  const visit = (obj: Record<string, unknown>) => {
    for (const [k, v] of Object.entries(obj)) {
      if (typeof v === 'string' && v.trim().length >= 4 && /(?:secret|token|password|key)/i.test(k)) {
        secrets.push(v.trim());
      } else if (v && typeof v === 'object' && !Array.isArray(v)) {
        visit(v as Record<string, unknown>);
      }
    }
  };
  visit(body);
  return secrets;
}

function redactSubmittedSecrets(message: string, secrets: readonly string[]): string {
  let out = sanitizeChannelError(message);
  for (const secret of secrets) {
    if (secret) out = out.split(secret).join('[REDACTED]');
  }
  return out;
}

function extractConfigPayload(body: Record<string, unknown>): Record<string, unknown> {
  if (body.config && typeof body.config === 'object' && !Array.isArray(body.config)) {
    return body.config as Record<string, unknown>;
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(body)) {
    if (k === 'enabled' || k === 'action' || k === 'sessionId') continue;
    out[k] = v;
  }
  return out;
}

export async function handleChannelsRoutes(r: RouteRequest): Promise<boolean> {
  const { ctx, req, res, method, pathname } = r;

  // 1. GET /api/settings/channels
  if (pathname === '/api/settings/channels') {
    if (!admitRoute(r, ['GET'], 'owner')) return true;
    if (!ctx.channels) {
      sendError(res, 503, 'CHANNELS_UNAVAILABLE', 'Channel management is unavailable on this gateway instance');
      return true;
    }
    try {
      const channels = await ctx.channels.listChannels();
      sendJson(res, 200, { ok: true, channels });
      return true;
    } catch (err: unknown) {
      return sendCaughtRouteError(res, err, 'CHANNELS_LIST_FAILED', {
        formatMessage: (e) => sanitizeChannelError(e),
      });
    }
  }

  // 2. PUT / DELETE /api/settings/channels/:channel
  const pairingMatch = /^\/api\/settings\/channels\/([^/]+)\/pairing$/.exec(pathname);
  if (pairingMatch) {
    const channelId = safeDecodeURIComponent(pairingMatch[1]!).trim();
    if (method !== 'POST') {
      admitRoute(r, ['POST'], 'owner', { sendAllow: true });
      return true;
    }
    if (!admitRoute(r, ['POST'], 'owner')) return true;
    if (!ctx.channels) {
      sendError(res, 503, 'CHANNELS_UNAVAILABLE', 'Channel management is unavailable on this gateway instance');
      return true;
    }
    let submittedSecrets: string[] = [];
    try {
      const body = await readJsonBody(req, Math.min(ctx.config.maxBodyBytes, 128 * 1024));
      const action = typeof body.action === 'string' ? body.action.trim().toLowerCase() : 'begin';
      if (action === 'begin') {
        if (!ctx.channels.beginPairing) {
          sendError(res, 400, 'PAIRING_UNAVAILABLE', 'This channel does not support扫码配对');
          return true;
        }
        const pairing = await ctx.channels.beginPairing(channelId);
        sendJson(res, 200, { ok: true, pairing });
        return true;
      }
      const sessionId = typeof body.sessionId === 'string' ? body.sessionId.trim() : '';
      if (!sessionId) {
        sendError(res, 400, 'BAD_REQUEST', 'sessionId is required');
        return true;
      }
      if (action === 'poll') {
        if (!ctx.channels.pollPairing) {
          sendError(res, 400, 'PAIRING_UNAVAILABLE', 'This channel does not support扫码配对');
          return true;
        }
        const pairing = await ctx.channels.pollPairing(channelId, sessionId);
        sendJson(res, 200, { ok: true, pairing });
        return true;
      }
      if (action === 'commit') {
        if (!ctx.channels.commitPairing) {
          sendError(res, 400, 'PAIRING_UNAVAILABLE', 'This channel does not support扫码配对');
          return true;
        }
        submittedSecrets = collectSubmittedSecrets(body);
        const config = extractConfigPayload(body);
        const result = await ctx.channels.commitPairing(channelId, sessionId, config);
        sendJson(res, 200, { ok: true, channel: result.channel, ...(result.meta ? { meta: result.meta } : {}) });
        return true;
      }
      sendError(res, 400, 'BAD_REQUEST', 'Unknown pairing action');
      return true;
    } catch (err: unknown) {
      return sendCaughtRouteError(res, err, 'CHANNEL_PAIRING_FAILED', {
        formatMessage: (e) => redactSubmittedSecrets(e instanceof Error ? e.message : String(e), submittedSecrets),
      });
    } finally {
      submittedSecrets = [];
    }
  }

  const channelMatch = /^\/api\/settings\/channels\/([^/]+)$/.exec(pathname);
  if (channelMatch) {
    const channelId = safeDecodeURIComponent(channelMatch[1]!).trim();
    if (method === 'PUT') {
      if (!admitRoute(r, ['PUT'], 'owner')) return true;
      if (!ctx.channels) {
        sendError(res, 503, 'CHANNELS_UNAVAILABLE', 'Channel management is unavailable on this gateway instance');
        return true;
      }
      let submittedSecrets: string[] = [];
      try {
        const body = await readJsonBody(req, Math.min(ctx.config.maxBodyBytes, 128 * 1024));
        submittedSecrets = collectSubmittedSecrets(body);
        if (body.enabled === false) {
          sendError(res, 400, 'BAD_REQUEST', 'Use DELETE /api/settings/channels/:channel to disconnect a channel');
          return true;
        }
        const configPayload = extractConfigPayload(body);
        const result = await ctx.channels.configureChannel(channelId, configPayload);
        sendJson(res, 200, {
          ok: true,
          channel: result.channel,
          ...(result.meta ? { meta: result.meta } : {}),
        });
        return true;
      } catch (err: unknown) {
        return sendCaughtRouteError(res, err, 'CHANNEL_CONFIGURE_FAILED', {
          formatMessage: (e) => redactSubmittedSecrets(e instanceof Error ? e.message : String(e), submittedSecrets),
        });
      } finally {
        submittedSecrets = [];
      }
    }

    if (method === 'DELETE') {
      if (!admitRoute(r, ['DELETE'], 'owner')) return true;
      if (!ctx.channels) {
        sendError(res, 503, 'CHANNELS_UNAVAILABLE', 'Channel management is unavailable on this gateway instance');
        return true;
      }
      try {
        assertOriginCsrfHeaders(req, {
          trustProxy: ctx.config.trustProxy,
          consoleBaseUrl: ctx.config.consoleBaseUrl,
        });
        const channel = await ctx.channels.disconnectChannel(channelId);
        sendJson(res, 200, { ok: true, channel });
        return true;
      } catch (err: unknown) {
        return sendCaughtRouteError(res, err, 'CHANNEL_DISCONNECT_FAILED', {
          formatMessage: (e) => sanitizeChannelError(e),
        });
      }
    }

    admitRoute(r, ['PUT', 'DELETE'], 'owner', { sendAllow: true });
    return true;
  }

  return false;
}
