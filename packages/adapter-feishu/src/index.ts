import type {
  BuiltinChannelPlugin,
  ChannelPluginContext,
  ChannelRedactedConfigView,
  ChannelValidationContext,
  ChannelValidationResult,
} from '../../gateway/src/index.ts';
import { FeishuAdapter } from './adapter.ts';
import { FeishuPairingProvider } from './device-pairing.ts';
import { FeishuApiClient, FeishuApiError } from './api-client.ts';
import {
  loadFeishuConfigFromEnv,
  normalizeUploadRoots,
  resolveFeishuConfig,
  resolveGatewayFeishuConfig,
} from './config.ts';
import {
  DEFAULT_FEISHU_API_BASE,
  type FeishuAdapterConfig,
  type FeishuInboundMode,
} from './types.ts';
import {
  ALLOWED_FEISHU_API_HOST_RE,
  findBlockedProbeAddressReason,
  validateFeishuWsEndpointUrl,
} from './http-timeout.ts';

export {
  DEFAULT_ACK_REACTION_EMOJI,
  DEFAULT_ACTIVE_INBOUND_POLL_MS,
  DEFAULT_ACTIVE_POLL_WINDOW_MS,
  DEFAULT_MEDIA_UPLOAD_TIMEOUT_MS,
  DEFAULT_QUOTED_MESSAGE_TIMEOUT_MS,
  DEFAULT_REACTION_TIMEOUT_MS,
  DEFAULT_REQUEST_TIMEOUT_MS,
  DEFAULT_RESOURCE_DOWNLOAD_TIMEOUT_MS,
  FEISHU_MAX_FILE_DOWNLOAD_BYTES,
  FEISHU_MAX_IMAGE_DOWNLOAD_BYTES,
  type FeishuAdapterConfig,
  type FeishuApiMessageItem,
  type FeishuBotIdentity,
  type FeishuInboundMode,
  type FeishuInteractiveCard,
  type FeishuQuotedContextResult,
  type FeishuReceiveIdType,
  type FeishuRequestOptions,
  type FeishuSendOptions,
  type FeishuWebhookResult,
} from './types.ts';

export {
  DEFAULT_LATENCY_MAX_PENDING,
  DEFAULT_LATENCY_MAX_SAMPLES,
  DEFAULT_LATENCY_PENDING_TTL_MS,
  DEFAULT_LATENCY_RECENT_LIMIT,
  FeishuFirstReplyLatencyTracker,
  computeLatencyPercentiles,
  formatLatencySummaryLine,
  type FeishuFirstReplyLatencySample,
  type FeishuFirstReplyLatencySummary,
  type FeishuInboundSource,
  type FeishuLatencyTrackerOptions,
  type LatencyPercentiles,
  type OptionalLatencyPercentiles,
  type RecordInboundAcceptedInput,
  type RecordOutboundDeliveredInput,
} from './latency-tracker.ts';

export {
  FeishuApiClient,
  FeishuApiError,
  formatFeishuIdempotencyUuid,
  inferFeishuReceiveIdType,
} from './api-client.ts';

export {
  loadFeishuConfigFromEnv,
  normalizeUploadRoots,
  resolveGatewayFeishuConfig,
  type ResolveGatewayFeishuConfigInput,
  type ResolvedGatewayFeishuSettings,
} from './config.ts';

export { buildSystemAlertCard } from './alerts.ts';
export {
  FEISHU_CARD_MAX_BYTES,
  FEISHU_CARD_V2_TABLE_MAX_BYTES,
  FEISHU_MEDIA_GENERIC_FALLBACK,
  FEISHU_MEDIA_OVERSIZE_FALLBACK,
  FEISHU_POST_MAX_BYTES,
  FEISHU_POST_MAX_CHARS,
  buildFeishuMarkdownCardV2Content,
  buildIssueReminderCard,
  enforceFeishuCardByteLimit,
  formatFeishuMediaFallbackReason,
  formatOwnerFacingSenderLabel,
  hasGfmPipeTable,
  larkMarkdown,
  linkifyFeishuIssueRefs,
  literalTildes,
  measureFeishuPostJsonBytes,
  renderGfmTablesForFeishuPost,
  splitFeishuMarkdown,
  type FeishuOwnerRequestCardContext,
} from './markdown.ts';

export { sweepAttachmentsDirQuota } from './api-media.ts';
export { MAX_WS_PING_INTERVAL_MS } from './websocket.ts';
export { validateFeishuWsEndpointUrl };

export {
  buildOwnerRequestDedupKey,
  extractFeishuSenderIds,
  verifyFeishuOwnerIdentity,
  type FeishuOwnerVerifyResult,
} from './poller.ts';

export {
  ChatQueueOverflowError,
  ChatSerialQueue,
  DEFAULT_MAX_CHAT_QUEUE_DEPTH,
  FEISHU_RETIRED_CARD_TOAST,
  computeFeishuSignature,
  decryptFeishuPayload,
} from './webhook.ts';

export {
  extractAllMentionedIssueIds,
  extractExplicitIssueIdFromText,
  normalizeFeishuIssueId,
  resolveFeishuInboundRoute,
  resolveFeishuIssueReplyTargetActor,
  type FeishuIssueRouteMatchSource,
  type ResolveFeishuInboundRouteInput,
  type ResolveFeishuInboundRouteResult,
} from './issue-routing.ts';

export {
  DEFAULT_MERGE_FORWARD_MAX_CHARS,
  DEFAULT_MERGE_FORWARD_MAX_ITEMS,
  DEFAULT_QUOTED_CONTEXT_MAX_CHARS,
  extractFeishuMessageSummary,
  extractInteractiveCardText,
  formatFeishuMergeForwardSummary,
  formatFeishuQuotedContext,
  prependQuotedContextToText,
} from './message-parser/summary.ts';
export { resolveDefaultAttachmentsDir, type ResolveAttachmentsDirOptions } from './message-parser/attachments.ts';

export { FeishuAdapter } from './adapter.ts';
export { FeishuPairingProvider, FEISHU_APP_REGISTRATION_URL } from './device-pairing.ts';

export type FeishuPluginConfig = Partial<FeishuAdapterConfig>;

const FEISHU_APP_ID_RE = /^[a-zA-Z0-9_-]{4,128}$/;
const FEISHU_OWNER_OPEN_ID_RE = /^ou_[a-zA-Z0-9_-]{4,128}$/;
const VALID_INBOUND_MODES = new Set<FeishuInboundMode>(['ws', 'webhook', 'poll', 'both']);

function trimOptionalString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function validateFeishuApiBase(
  raw: string,
  ctx: Pick<ChannelValidationContext, 'env' | 'fetchImpl'>,
): { ok: true; url: string } | { ok: false; error: string } {
  const value = raw || DEFAULT_FEISHU_API_BASE;
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return { ok: false, error: 'apiBase 必须是合法的 URL' };
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    return { ok: false, error: 'apiBase 不允许包含凭据、查询参数或锚点' };
  }
  const allowCustom = Boolean(ctx.fetchImpl) || ctx.env.LEAF_FEISHU_ALLOW_CUSTOM_API_BASE?.trim() === '1';
  if (!allowCustom) {
    if (parsed.protocol !== 'https:') {
      return { ok: false, error: 'apiBase 必须使用 HTTPS 协议' };
    }
    if (!ALLOWED_FEISHU_API_HOST_RE.test(parsed.hostname)) {
      return { ok: false, error: 'apiBase 必须指向官方飞书或 Lark 开放平台域名' };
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

function sanitizeFeishuValidationError(raw: string, appSecret: string): string {
  let out = raw;
  if (appSecret) out = out.split(appSecret).join('[REDACTED]');
  return out.slice(0, 240);
}

async function validateFeishuPluginConfig(
  rawConfig: Record<string, unknown>,
  ctx: ChannelValidationContext,
): Promise<ChannelValidationResult> {
  const appId = trimOptionalString(rawConfig.appId);
  const appSecret = trimOptionalString(rawConfig.appSecret);
  if (!appId || !FEISHU_APP_ID_RE.test(appId)) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_APP_ID',
      error: '请填写有效的飞书 App ID（例如 cli_xxxxxxxx）',
    };
  }
  if (!appSecret || appSecret.length > 512) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_APP_SECRET',
      error: '请填写有效的飞书 App Secret',
    };
  }

  const rawMode = trimOptionalString(rawConfig.inboundMode).toLowerCase() || 'ws';
  const inboundMode = (rawMode === 'websocket' ? 'ws' : rawMode) as FeishuInboundMode;
  if (!VALID_INBOUND_MODES.has(inboundMode)) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_INBOUND_MODE',
      error: '接入方式必须是 ws、webhook、poll 或 both',
    };
  }

  const apiBaseCheck = validateFeishuApiBase(trimOptionalString(rawConfig.apiBase), ctx);
  if (!apiBaseCheck.ok) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_API_BASE',
      error: apiBaseCheck.error,
    };
  }

  const ownerOpenId = trimOptionalString(rawConfig.ownerOpenId);
  if (ownerOpenId && !FEISHU_OWNER_OPEN_ID_RE.test(ownerOpenId)) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_OWNER_OPEN_ID',
      error: 'Owner Open ID 格式不正确（需以 ou_ 开头）',
    };
  }

  const defaultChatId = trimOptionalString(rawConfig.defaultChatId);
  if (defaultChatId && (/\s/.test(defaultChatId) || defaultChatId.length > 128)) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_DEFAULT_CHAT_ID',
      error: '默认会话 ID 格式不正确',
    };
  }

  // Pre-flight verify credentials via Feishu tenant_access_token before persisting or hot-swapping.
  const apiClient = new FeishuApiClient(
    resolveFeishuConfig({
      appId,
      appSecret,
      apiBase: apiBaseCheck.url,
      inboundMode,
      requestTimeoutMs: 10_000,
      ...(ctx.fetchImpl ? { fetchImpl: ctx.fetchImpl } : {}),
    }),
  );

  try {
    await apiClient.getTenantAccessToken(true, { timeoutMs: 10_000 });
  } catch (err: unknown) {
    const isAuthFailure =
      err instanceof FeishuApiError &&
      !err.retryable &&
      ((typeof err.httpStatus === 'number' && err.httpStatus >= 400 && err.httpStatus < 500) ||
        (typeof err.feishuCode === 'number' && err.feishuCode !== 0));
    return {
      ok: false,
      status: isAuthFailure ? 400 : 502,
      code: isAuthFailure ? 'CHANNEL_CREDENTIALS_INVALID' : 'CHANNEL_UPSTREAM_UNAVAILABLE',
      error: sanitizeFeishuValidationError(
        isAuthFailure
          ? '飞书 App ID 或 App Secret 校验失败，请检查开放平台凭据是否正确'
          : `无法连接飞书开放平台校验凭据：${err instanceof Error ? err.message : String(err)}`,
        appSecret,
      ),
    };
  }

  let meta: Record<string, unknown> | undefined;
  try {
    const botInfo = await apiClient.getBotInfo({ timeoutMs: 4_000 });
    if (botInfo.appName || botInfo.openId) {
      meta = {
        ...(botInfo.appName ? { appName: botInfo.appName } : {}),
        ...(botInfo.openId ? { botOpenId: botInfo.openId } : {}),
      };
    }
  } catch {
    // Best-effort metadata lookup; bot:info scope is optional for token validation.
  }

  const normalizedConfig: Record<string, unknown> = {
    appId,
    appSecret,
    inboundMode,
    ...(apiBaseCheck.url !== DEFAULT_FEISHU_API_BASE ? { apiBase: apiBaseCheck.url } : {}),
    ...(ownerOpenId ? { ownerOpenId } : {}),
    ...(defaultChatId ? { defaultChatId } : {}),
  };

  return {
    ok: true,
    normalizedConfig,
    ...(meta ? { meta } : {}),
  };
}

function redactFeishuPluginConfig(
  vaultConfig: Record<string, unknown> | null,
  ctx: { readonly env: NodeJS.ProcessEnv },
): ChannelRedactedConfigView {
  const source: Record<string, unknown> | null =
    vaultConfig ?? (loadFeishuConfigFromEnv(ctx.env) as unknown as Record<string, unknown> | null);
  if (!source) {
    return {
      configured: false,
      fields: {
        inboundMode: 'ws',
        apiBase: DEFAULT_FEISHU_API_BASE,
        hasAppSecret: false,
      },
    };
  }
  const appId = trimOptionalString(source.appId);
  const hasAppSecret = trimOptionalString(source.appSecret).length > 0;
  const rawMode = trimOptionalString(source.inboundMode).toLowerCase();
  const inboundMode = rawMode === 'websocket' ? 'ws' : rawMode || 'ws';
  const apiBase = trimOptionalString(source.apiBase) || DEFAULT_FEISHU_API_BASE;
  const ownerOpenId = trimOptionalString(source.ownerOpenId);
  const defaultChatId = trimOptionalString(source.defaultChatId);
  const hasVerificationToken = trimOptionalString(source.verificationToken).length > 0;
  const hasEncryptKey = trimOptionalString(source.encryptKey).length > 0;

  return {
    configured: Boolean(appId && hasAppSecret),
    fields: {
      ...(appId ? { appId } : {}),
      hasAppSecret,
      inboundMode,
      apiBase,
      ...(ownerOpenId ? { ownerOpenId } : {}),
      ...(defaultChatId ? { defaultChatId } : {}),
      ...(hasVerificationToken ? { hasVerificationToken: true } : {}),
      ...(hasEncryptKey ? { hasEncryptKey: true } : {}),
    },
  };
}

function hasExplicitFeishuFields(cfg: FeishuPluginConfig | undefined): boolean {
  if (!cfg || typeof cfg !== 'object') return false;
  return Object.values(cfg).some((v) => v !== undefined && v !== null && v !== '');
}

function resolvePluginFeishuAdapterConfig(ctx: ChannelPluginContext<FeishuPluginConfig>): FeishuAdapterConfig | null {
  const cfg = ctx.config ?? {};
  const explicit = hasExplicitFeishuFields(cfg);
  const envConsoleUrl = ctx.env.LEAF_CONSOLE_BASE_URL?.trim() || ctx.env.LEAF_CONSOLE_URL?.trim() || null;
  const fallbackConsoleUrl = envConsoleUrl ?? ctx.gatewayConfig.consoleBaseUrl;
  let feishuOverride: FeishuAdapterConfig | null;
  if (explicit) {
    feishuOverride = {
      appId: cfg.appId ?? '',
      appSecret: cfg.appSecret ?? '',
      ...cfg,
      dataDir: ctx.connectorScope.dataDir,
      consoleBaseUrl: cfg.consoleBaseUrl?.trim() || fallbackConsoleUrl,
    };
  } else {
    const fromEnv = loadFeishuConfigFromEnv(ctx.env);
    if (!fromEnv) return null;
    feishuOverride = {
      ...fromEnv,
      dataDir: ctx.connectorScope.dataDir,
      consoleBaseUrl: fromEnv.consoleBaseUrl?.trim() || fallbackConsoleUrl,
      ...(fromEnv.uploadRoots !== undefined
        ? {
            uploadRoots: normalizeUploadRoots([
              ...fromEnv.uploadRoots,
              fromEnv.attachmentsDir ?? ctx.gatewayConfig.attachmentsDir,
              ctx.gatewayConfig.uploadsDir,
            ]),
            getWorkFileRoots: () => ctx.gatewayConfig.workFileRoots,
          }
        : {}),
    };
  }

  const { feishu } = resolveGatewayFeishuConfig({
    env: ctx.env,
    feishuOverride,
    alertChatIdOverride: cfg.alertChatId !== undefined ? cfg.alertChatId : feishuOverride.alertChatId,
    alertWebhookUrlOverride: cfg.alertWebhookUrl !== undefined ? cfg.alertWebhookUrl : feishuOverride.alertWebhookUrl,
    attachmentsDir: ctx.gatewayConfig.attachmentsDir,
    uploadsDir: ctx.gatewayConfig.uploadsDir,
    workFileRoots: ctx.gatewayConfig.workFileRoots,
    ...(cfg.uploadRoots === undefined ? { getWorkFileRoots: () => ctx.gatewayConfig.workFileRoots } : {}),
  });
  return feishu;
}

/** Built-in Feishu (Lark) channel adapter wiring for Gateway. */
export const feishuControlPlugin: BuiltinChannelPlugin<FeishuPluginConfig> = {
  manifest: {
    id: 'feishu',
    version: '1.0.0',
    name: 'Feishu (Lark)',
    displayName: '飞书 / Lark',
    kind: 'channel',
    description: '通过飞书长连接（无需公网回调）接收和推送消息，支持私聊配对绑定。',
    configFields: [
      { key: 'appId', label: 'App ID', kind: 'text', required: true, placeholder: 'cli_xxxxxxxxxxxxxxxx' },
      { key: 'appSecret', label: 'App Secret', kind: 'secret', required: true },
      {
        key: 'inboundMode',
        label: '接入方式',
        kind: 'select',
        options: ['ws', 'webhook', 'poll', 'both'],
        defaultValue: 'ws',
      },
      { key: 'apiBase', label: '开放平台地址', kind: 'url', placeholder: DEFAULT_FEISHU_API_BASE },
      { key: 'ownerOpenId', label: 'Owner Open ID（可选）', kind: 'text', placeholder: 'ou_xxxxxxxxxxxxxxxx' },
    ],
    capabilities: {
      selfServiceConfig: true,
      deviceSetup: true,
      inboundModes: ['ws', 'webhook', 'poll', 'both'],
      defaultSelfServiceInboundMode: 'ws',
    },
  },
  validateConfig: validateFeishuPluginConfig,
  redactConfig: redactFeishuPluginConfig,
  pairingProvider(ctx) {
    return new FeishuPairingProvider({
      scope: ctx.scope,
      ...(ctx.fetchImpl ? { fetchImpl: ctx.fetchImpl } : {}),
    });
  },
  setup(ctx) {
    ctx.dedup.migrateLegacyTable('feishu_event_dedup');
    const feishu = resolvePluginFeishuAdapterConfig(ctx);
    if (!feishu) {
      ctx.log('info', 'feishu.plugin.unconfigured');
      return;
    }
    const adapter = new FeishuAdapter({
      ...feishu,
      ...(ctx.fetchImpl && !feishu.fetchImpl ? { fetchImpl: ctx.fetchImpl } : {}),
      log: (level, event, data) => ctx.log(level, event, data),
      stateStore: feishu.stateStore ?? (feishu.stateDbPath ? undefined : ctx.imStateStore),
    });
    ctx.kv.set('lastMountedAt', Date.now());
    ctx.registerChannel(adapter);
  },
};

export default feishuControlPlugin;
