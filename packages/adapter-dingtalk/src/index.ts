import type {
  BuiltinChannelPlugin,
  ChannelPluginContext,
  ChannelRedactedConfigView,
  ChannelValidationContext,
  ChannelValidationResult,
} from '../../gateway/src/index.ts';
import { findBlockedProbeAddressReason } from '@leaf/platform/ssrf';
import { DingTalkAdapter, resolveDingTalkConfig } from './adapter.ts';
import { DingTalkApiClient, DingTalkApiError } from './api-client.ts';
import {
  DingTalkPairingProvider,
  DINGTALK_REGISTRATION_BASE_URL,
  DINGTALK_REGISTRATION_SOURCE,
} from './device-pairing.ts';
import {
  DEFAULT_DINGTALK_API_BASE,
  DEFAULT_DINGTALK_OAPI_BASE,
  DEFAULT_DINGTALK_REGISTRATION_SOURCE,
  DINGTALK_TOPIC_ROBOT,
  type DingTalkAdapterConfig,
  type DingTalkBotMessagePayload,
  type DingTalkInboundMode,
  type DingTalkStreamFrame,
  type DingTalkWebSocketFactory,
  type DingTalkWebSocketLike,
  type ResolvedDingTalkConfig,
} from './types.ts';

export {
  DEFAULT_DINGTALK_API_BASE,
  DEFAULT_DINGTALK_OAPI_BASE,
  DEFAULT_DINGTALK_REGISTRATION_SOURCE,
  DINGTALK_TOPIC_ROBOT,
  type DingTalkAdapterConfig,
  type DingTalkBotMessagePayload,
  type DingTalkInboundMode,
  type DingTalkStreamFrame,
  type DingTalkWebSocketFactory,
  type DingTalkWebSocketLike,
  type ResolvedDingTalkConfig,
};

export {
  DingTalkAdapter,
  extractDingTalkMessageText,
  formatDingTalkDeliverableRefs,
  resolveDingTalkConfig,
  splitDingTalkMarkdown,
} from './adapter.ts';
export { DingTalkApiClient, DingTalkApiError } from './api-client.ts';
export {
  DingTalkPairingProvider,
  DINGTALK_REGISTRATION_BASE_URL,
  DINGTALK_REGISTRATION_SOURCE,
} from './device-pairing.ts';

export type DingTalkPluginConfig = Partial<DingTalkAdapterConfig>;

const DINGTALK_CLIENT_ID_RE = /^[a-zA-Z0-9_-]{4,128}$/;
const ALLOWED_DINGTALK_API_HOST_RE = /(?:^|\.)(?:dingtalk\.com|dingtalk\.io)$/i;

function trimOptionalString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

export function loadDingTalkConfigFromEnv(env: NodeJS.ProcessEnv): DingTalkAdapterConfig | null {
  const clientId = trimOptionalString(env.LEAF_DINGTALK_CLIENT_ID) || trimOptionalString(env.DINGTALK_CLIENT_ID);
  const clientSecret =
    trimOptionalString(env.LEAF_DINGTALK_CLIENT_SECRET) || trimOptionalString(env.DINGTALK_CLIENT_SECRET);
  if (!clientId || !clientSecret) return null;
  const apiBase = trimOptionalString(env.LEAF_DINGTALK_API_BASE) || undefined;
  const ownerStaffId = trimOptionalString(env.LEAF_DINGTALK_OWNER_STAFF_ID) || undefined;
  const robotCode = trimOptionalString(env.LEAF_DINGTALK_ROBOT_CODE) || undefined;
  const defaultConversationId = trimOptionalString(env.LEAF_DINGTALK_DEFAULT_CONVERSATION_ID) || undefined;
  return {
    clientId,
    clientSecret,
    inboundMode: 'stream',
    ...(apiBase ? { apiBase } : {}),
    ...(ownerStaffId ? { ownerStaffId } : {}),
    ...(robotCode ? { robotCode } : {}),
    ...(defaultConversationId ? { defaultConversationId } : {}),
  };
}

function validateDingTalkApiBase(
  raw: string,
  ctx: Pick<ChannelValidationContext, 'env' | 'fetchImpl'>,
): { ok: true; url: string } | { ok: false; error: string } {
  const value = raw || DEFAULT_DINGTALK_API_BASE;
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return { ok: false, error: 'apiBase 必须是合法的 URL' };
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    return { ok: false, error: 'apiBase 不允许包含凭据、查询参数或锚点' };
  }
  const allowCustom = Boolean(ctx.fetchImpl) || ctx.env.LEAF_DINGTALK_ALLOW_CUSTOM_API_BASE?.trim() === '1';
  if (!allowCustom) {
    if (parsed.protocol !== 'https:') {
      return { ok: false, error: 'apiBase 必须使用 HTTPS 协议' };
    }
    if (!ALLOWED_DINGTALK_API_HOST_RE.test(parsed.hostname)) {
      return { ok: false, error: 'apiBase 必须指向官方钉钉开放平台域名' };
    }
  } else if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return { ok: false, error: 'apiBase 仅支持 http 或 https 协议' };
  } else {
    const blocked = findBlockedProbeAddressReason(parsed.hostname);
    if (blocked) {
      return { ok: false, error: `apiBase 指向受保护或非法网段（${blocked}）` };
    }
  }
  return { ok: true, url: parsed.toString().replace(/\/+$/, '') };
}

function sanitizeValidationError(raw: string, clientSecret: string): string {
  let out = raw;
  if (clientSecret) out = out.split(clientSecret).join('[REDACTED]');
  return out.slice(0, 240);
}

async function validateDingTalkPluginConfig(
  rawConfig: Record<string, unknown>,
  ctx: ChannelValidationContext,
): Promise<ChannelValidationResult> {
  const clientId = trimOptionalString(rawConfig.clientId);
  const clientSecret = trimOptionalString(rawConfig.clientSecret);
  if (!clientId || !DINGTALK_CLIENT_ID_RE.test(clientId)) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_CLIENT_ID',
      error: '请填写有效的钉钉 Client ID（AppKey，例如 dingxxxxxxxx）',
    };
  }
  if (!clientSecret || clientSecret.length > 512) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_CLIENT_SECRET',
      error: '请填写有效的钉钉 Client Secret（AppSecret）',
    };
  }

  const rawMode = trimOptionalString(rawConfig.inboundMode).toLowerCase() || 'stream';
  if (rawMode !== 'stream') {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_INBOUND_MODE',
      error: '钉钉接入方式目前仅支持 stream 长连接模式',
    };
  }

  const rawApiBase = trimOptionalString(rawConfig.apiBase) || trimOptionalString(ctx.env.LEAF_DINGTALK_API_BASE);
  const apiBaseCheck = validateDingTalkApiBase(rawApiBase, ctx);
  if (!apiBaseCheck.ok) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_API_BASE',
      error: apiBaseCheck.error,
    };
  }

  const ownerStaffId = trimOptionalString(rawConfig.ownerStaffId);
  if (ownerStaffId && (/\s/.test(ownerStaffId) || ownerStaffId.length > 128)) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_OWNER_STAFF_ID',
      error: 'Owner Staff ID 格式不正确',
    };
  }

  const robotCode = trimOptionalString(rawConfig.robotCode);
  if (robotCode && !DINGTALK_CLIENT_ID_RE.test(robotCode)) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_ROBOT_CODE',
      error: 'Robot Code 格式不正确',
    };
  }

  const apiClient = new DingTalkApiClient(
    resolveDingTalkConfig({
      clientId,
      clientSecret,
      apiBase: apiBaseCheck.url,
      inboundMode: 'stream',
      ...(robotCode ? { robotCode } : {}),
      requestTimeoutMs: 10_000,
      ...(ctx.fetchImpl ? { fetchImpl: ctx.fetchImpl } : {}),
    }),
  );

  try {
    await apiClient.getAccessToken(true, { timeoutMs: 10_000 });
  } catch (err: unknown) {
    const isAuthFailure =
      err instanceof DingTalkApiError &&
      !err.retryable &&
      typeof err.httpStatus === 'number' &&
      err.httpStatus >= 400 &&
      err.httpStatus < 500;
    return {
      ok: false,
      status: isAuthFailure ? 400 : 502,
      code: isAuthFailure ? 'CHANNEL_CREDENTIALS_INVALID' : 'CHANNEL_UPSTREAM_UNAVAILABLE',
      error: sanitizeValidationError(
        isAuthFailure
          ? '钉钉 Client ID 或 Client Secret 校验失败，请检查开放平台凭据是否正确'
          : `无法连接钉钉开放平台校验凭据：${err instanceof Error ? err.message : String(err)}`,
        clientSecret,
      ),
    };
  }

  const normalizedConfig: Record<string, unknown> = {
    clientId,
    clientSecret,
    inboundMode: 'stream',
    ...(apiBaseCheck.url !== DEFAULT_DINGTALK_API_BASE ? { apiBase: apiBaseCheck.url } : {}),
    ...(ownerStaffId ? { ownerStaffId } : {}),
    ...(robotCode && robotCode !== clientId ? { robotCode } : {}),
  };

  return {
    ok: true,
    normalizedConfig,
  };
}

function redactDingTalkPluginConfig(
  vaultConfig: Record<string, unknown> | null,
  ctx: { readonly env: NodeJS.ProcessEnv },
): ChannelRedactedConfigView {
  const source: Record<string, unknown> | null =
    vaultConfig ?? (loadDingTalkConfigFromEnv(ctx.env) as unknown as Record<string, unknown> | null);
  if (!source) {
    return {
      configured: false,
      fields: {
        inboundMode: 'stream',
        apiBase: DEFAULT_DINGTALK_API_BASE,
        hasClientSecret: false,
      },
    };
  }
  const clientId = trimOptionalString(source.clientId);
  const hasClientSecret = trimOptionalString(source.clientSecret).length > 0;
  const apiBase = trimOptionalString(source.apiBase) || DEFAULT_DINGTALK_API_BASE;
  const ownerStaffId = trimOptionalString(source.ownerStaffId);
  const robotCode = trimOptionalString(source.robotCode);

  return {
    configured: Boolean(clientId && hasClientSecret),
    fields: {
      ...(clientId ? { clientId } : {}),
      hasClientSecret,
      inboundMode: 'stream',
      apiBase,
      ...(ownerStaffId ? { ownerStaffId } : {}),
      ...(robotCode ? { robotCode } : {}),
    },
  };
}

function hasExplicitFields(cfg: DingTalkPluginConfig | undefined): boolean {
  if (!cfg || typeof cfg !== 'object') return false;
  return Object.values(cfg).some((v) => v !== undefined && v !== null && v !== '');
}

function resolvePluginAdapterConfig(ctx: ChannelPluginContext<DingTalkPluginConfig>): DingTalkAdapterConfig | null {
  const cfg = ctx.config ?? {};
  const base = hasExplicitFields(cfg) ? cfg : loadDingTalkConfigFromEnv(ctx.env);
  if (!base || !trimOptionalString(base.clientId) || !trimOptionalString(base.clientSecret)) {
    return null;
  }
  const rawApiBase = trimOptionalString(base.apiBase) || trimOptionalString(ctx.env.LEAF_DINGTALK_API_BASE);
  let resolvedApiBase: string | undefined;
  if (rawApiBase) {
    const apiBaseCheck = validateDingTalkApiBase(rawApiBase, {
      env: ctx.env,
      ...(ctx.fetchImpl ? { fetchImpl: ctx.fetchImpl } : {}),
    });
    if (!apiBaseCheck.ok) {
      throw new Error(apiBaseCheck.error);
    }
    resolvedApiBase = apiBaseCheck.url;
  }
  const consoleBaseUrl =
    trimOptionalString(base.consoleBaseUrl) ||
    trimOptionalString(ctx.env.LEAF_CONSOLE_BASE_URL) ||
    trimOptionalString(ctx.env.LEAF_CONSOLE_URL) ||
    trimOptionalString(ctx.gatewayConfig?.consoleBaseUrl) ||
    undefined;
  const uploadRoots = [
    ...(base.uploadRoots ?? []),
    ...(ctx.gatewayConfig?.workFileRoots ?? []),
    ctx.gatewayConfig?.attachmentsDir ?? '',
    ctx.gatewayConfig?.uploadsDir ?? '',
  ]
    .map((r) => trimOptionalString(r))
    .filter((r) => r.length > 0);
  return {
    clientId: trimOptionalString(base.clientId),
    clientSecret: trimOptionalString(base.clientSecret),
    inboundMode: 'stream',
    ...(resolvedApiBase ? { apiBase: resolvedApiBase } : {}),
    ...(base.oapiBase ? { oapiBase: base.oapiBase } : {}),
    ...(base.ownerStaffId ? { ownerStaffId: base.ownerStaffId } : {}),
    ...(base.robotCode ? { robotCode: base.robotCode } : {}),
    ...(base.defaultConversationId ? { defaultConversationId: base.defaultConversationId } : {}),
    dataDir: ctx.connectorScope.dataDir,
    ...(base.attachmentsDir || ctx.gatewayConfig?.attachmentsDir
      ? { attachmentsDir: base.attachmentsDir || ctx.gatewayConfig?.attachmentsDir }
      : {}),
    ...(uploadRoots.length > 0 ? { uploadRoots: [...new Set(uploadRoots)] } : {}),
    ...(ctx.gatewayConfig ? { getWorkFileRoots: () => ctx.gatewayConfig.workFileRoots ?? [] } : {}),
    ...(consoleBaseUrl ? { consoleBaseUrl } : {}),
    connectorScope: ctx.connectorScope,
    stateStore: ctx.imStateStore,
    dedup: ctx.dedup,
    ...(ctx.fetchImpl ? { fetchImpl: ctx.fetchImpl } : {}),
    log: (level, event, data) => ctx.log(level, event, data),
  };
}

/** Built-in DingTalk Stream & QR registration channel adapter wiring for Gateway. */
export const dingtalkControlPlugin: BuiltinChannelPlugin<DingTalkPluginConfig> = {
  manifest: {
    id: 'dingtalk',
    version: '1.0.0',
    name: 'DingTalk',
    displayName: '钉钉',
    kind: 'channel',
    description: '支持钉钉手机扫码一键建机器人与 Stream 长连接（无需公网回调），并提供私聊配对绑定。',
    configFields: [
      { key: 'clientId', label: 'Client ID (AppKey)', kind: 'text', required: true, placeholder: 'dingxxxxxxxxxxxxxxxx' },
      { key: 'clientSecret', label: 'Client Secret (AppSecret)', kind: 'secret', required: true },
      {
        key: 'inboundMode',
        label: '接入方式',
        kind: 'select',
        options: ['stream'],
        defaultValue: 'stream',
      },
      { key: 'apiBase', label: '开放平台地址', kind: 'url', placeholder: DEFAULT_DINGTALK_API_BASE },
      { key: 'ownerStaffId', label: 'Owner Staff ID（可选）', kind: 'text' },
    ],
    capabilities: {
      selfServiceConfig: true,
      deviceSetup: true,
      inboundModes: ['stream'],
      defaultSelfServiceInboundMode: 'stream',
    },
  },
  validateConfig: validateDingTalkPluginConfig,
  redactConfig: redactDingTalkPluginConfig,
  pairingProvider(ctx) {
    return new DingTalkPairingProvider({
      scope: ctx.scope,
      env: ctx.env,
      ...(ctx.fetchImpl ? { fetchImpl: ctx.fetchImpl } : {}),
    });
  },
  setup(ctx) {
    const dingtalk = resolvePluginAdapterConfig(ctx);
    if (!dingtalk) {
      ctx.log('info', 'dingtalk.plugin.unconfigured');
      return;
    }
    const adapter = new DingTalkAdapter(dingtalk);
    ctx.kv.set('lastMountedAt', Date.now());
    ctx.registerChannel(adapter);
  },
};

export default dingtalkControlPlugin;
