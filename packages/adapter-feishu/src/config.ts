import {
  resolveConfiguredPath,
  resolveDefaultLocalDataDir,
  splitConfiguredPathList,
} from '../../platform/src/paths.ts';
import { isForbiddenUploadRootPath } from '@leaf/platform/security-policy/sensitive-path-rules';
import { findBlockedProbeAddressReason } from '@leaf/platform/ssrf';
import {
  DEFAULT_ACK_REACTION_EMOJI,
  DEFAULT_ACTIVE_INBOUND_POLL_MS,
  DEFAULT_ACTIVE_POLL_WINDOW_MS,
  DEFAULT_ALERT_COOLDOWN_MS,
  DEFAULT_ATTACHMENTS_ACTIVE_GRACE_MS,
  DEFAULT_ATTACHMENTS_RETENTION_MS,
  DEFAULT_FEISHU_API_BASE,
  DEFAULT_MAX_ATTACHMENTS_DIR_BYTES,
  DEFAULT_MAX_INLINE_IMAGE_BYTES,
  DEFAULT_MEDIA_UPLOAD_TIMEOUT_MS,
  DEFAULT_REACTION_TIMEOUT_MS,
  DEFAULT_REQUEST_TIMEOUT_MS,
  DEFAULT_RESOURCE_DOWNLOAD_TIMEOUT_MS,
  FEISHU_MAX_FILE_DOWNLOAD_BYTES,
  FEISHU_MAX_IMAGE_DOWNLOAD_BYTES,
  type FeishuAdapterConfig,
  type FeishuInboundMode,
  type FeishuReceiveIdType,
  type ResolvedFeishuConfig,
} from './types.ts';

function parseEnvInt(
  raw: string | undefined,
  opts: { min: number; positiveOnly?: boolean },
): number | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isFinite(parsed) || (opts.positiveOnly && parsed <= 0)) return undefined;
  return Math.max(opts.min, parsed);
}

function clampConfigInt(
  raw: number | undefined,
  fallback: number,
  opts: { min: number; positiveOnly?: boolean },
): number {
  if (raw === undefined || !Number.isFinite(raw) || (opts.positiveOnly && raw <= 0)) {
    return fallback;
  }
  return Math.max(opts.min, Math.floor(raw));
}

export function normalizeUploadRoots(roots: readonly (string | null | undefined)[]): string[] {
  const out: string[] = [];
  for (const raw of roots) {
    const trimmed = raw?.trim();
    if (!trimmed) continue;
    const resolved = resolveConfiguredPath(trimmed);
    if (!resolved || isForbiddenUploadRootPath(resolved)) continue;
    if (!out.includes(resolved)) out.push(resolved);
  }
  return out;
}

export function parseFeishuUploadRoots(raw: string | undefined): string[] {
  if (!raw?.trim()) return [];
  return normalizeUploadRoots(splitConfiguredPathList(raw));
}

function normalizeInboundMode(raw: string | undefined): FeishuInboundMode {
  const mode = raw?.trim().toLowerCase() || 'webhook';
  if (mode === 'websocket') return 'ws';
  if (mode === 'ws' || mode === 'webhook' || mode === 'poll' || mode === 'both') return mode;
  throw new Error(
    `Invalid env LEAF_FEISHU_INBOUND_MODE=${JSON.stringify(raw)} (expected webhook|poll|both|ws|websocket)`,
  );
}

export function loadFeishuConfigFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): FeishuAdapterConfig | null {
  const appId =
    env.LEAF_FEISHU_APP_ID?.trim() ||
    env.LARKSUITE_CLI_APP_ID?.trim() ||
    '';
  const appSecret =
    env.LEAF_FEISHU_APP_SECRET?.trim() ||
    env.LARKSUITE_CLI_APP_SECRET?.trim() ||
    '';
  const verificationToken = env.LEAF_FEISHU_VERIFICATION_TOKEN?.trim() || null;
  const encryptKey = env.LEAF_FEISHU_ENCRYPT_KEY?.trim() || null;
  const alertChatId = env.LEAF_FEISHU_ALERT_CHAT_ID?.trim() || null;
  const alertWebhookUrl = env.LEAF_FEISHU_ALERT_WEBHOOK_URL?.trim() || null;

  if (!appId && !appSecret && !verificationToken && !encryptKey && !alertChatId && !alertWebhookUrl) {
    return null;
  }

  const alertCooldownMs = parseEnvInt(env.LEAF_FEISHU_ALERT_COOLDOWN_MS, { min: 0 }) ?? DEFAULT_ALERT_COOLDOWN_MS;

  const inboundMode = normalizeInboundMode(env.LEAF_FEISHU_INBOUND_MODE);

  const syncPollMs = parseEnvInt(env.LEAF_FEISHU_POLL_MS, { min: 20 }) ?? 250;
  const inboundPollMs = parseEnvInt(env.LEAF_FEISHU_INBOUND_POLL_MS, { min: 50 }) ?? 3000;
  const activeInboundPollMs = parseEnvInt(env.LEAF_FEISHU_ACTIVE_INBOUND_POLL_MS, { min: 50 });
  const activePollWindowMs = parseEnvInt(env.LEAF_FEISHU_ACTIVE_POLL_WINDOW_MS, { min: 0 });

  const receiveIdTypeRaw = env.LEAF_FEISHU_RECEIVE_ID_TYPE?.trim() as
    | FeishuReceiveIdType
    | undefined;
  const validReceiveTypes: FeishuReceiveIdType[] = [
    'chat_id',
    'open_id',
    'user_id',
    'union_id',
    'email',
  ];
  const defaultReceiveIdType =
    receiveIdTypeRaw && validReceiveTypes.includes(receiveIdTypeRaw)
      ? receiveIdTypeRaw
      : 'chat_id';

  const rawUploadRoots = env.LEAF_FEISHU_UPLOAD_ROOTS?.trim();
  const requestTimeoutMs = parseEnvInt(env.LEAF_FEISHU_REQUEST_TIMEOUT_MS, { min: 10, positiveOnly: true });
  const mediaUploadTimeoutMs = parseEnvInt(env.LEAF_FEISHU_MEDIA_UPLOAD_TIMEOUT_MS, { min: 10, positiveOnly: true });
  const maxAttachmentsDirBytes =
    parseEnvInt(env.LEAF_ATTACHMENTS_QUOTA_BYTES, { min: 1, positiveOnly: true }) ??
    parseEnvInt(env.LEAF_UPLOAD_QUOTA_BYTES, { min: 1, positiveOnly: true });

  return {
    appId,
    appSecret,
    apiBase: env.LEAF_FEISHU_API_BASE?.trim() || DEFAULT_FEISHU_API_BASE,
    verificationToken,
    encryptKey,
    inboundMode,
    ...(inboundMode === 'ws' ? { dataDir: resolveDefaultLocalDataDir({ env }) } : {}),
    ownerOpenId: env.LEAF_FEISHU_OWNER_OPEN_ID?.trim() || null,
    ownerUserId: env.LEAF_FEISHU_OWNER_USER_ID?.trim() || null,
    botOpenId: env.LEAF_FEISHU_BOT_OPEN_ID?.trim() || null,
    defaultChatId:
      env.LEAF_FEISHU_DEFAULT_CHAT_ID?.trim() ||
      env.LEAF_FEISHU_CHAT_ID?.trim() ||
      null,
    defaultReceiveIdType,
    defaultTargetActorId: env.LEAF_FEISHU_TARGET_ACTOR?.trim() || 'root',
    consoleBaseUrl: env.LEAF_CONSOLE_BASE_URL?.trim() || env.LEAF_CONSOLE_URL?.trim() || null,
    attachmentsDir: env.LEAF_ATTACHMENTS_DIR?.trim() || null,
    ...(rawUploadRoots ? { uploadRoots: parseFeishuUploadRoots(rawUploadRoots) } : {}),
    alertChatId,
    alertWebhookUrl,
    alertCooldownMs,
    ...(env.LEAF_FEISHU_ACK_REACTION_EMOJI !== undefined
      ? { ackReactionEmoji: env.LEAF_FEISHU_ACK_REACTION_EMOJI.trim() }
      : {}),
    syncPollMs,
    inboundPollMs,
    ...(activeInboundPollMs !== undefined ? { activeInboundPollMs } : {}),
    ...(activePollWindowMs !== undefined ? { activePollWindowMs } : {}),
    ...(requestTimeoutMs !== undefined ? { requestTimeoutMs } : {}),
    ...(mediaUploadTimeoutMs !== undefined ? { mediaUploadTimeoutMs } : {}),
    ...(maxAttachmentsDirBytes !== undefined ? { maxAttachmentsDirBytes } : {}),
  };
}

// Feishu webhook retries back off across 15s + 5m + 1h + 6h (~7.1h cumulative tail);
// keep default dedup TTL at 8h so late webhook retries cannot duplicate inbound messages.
export const DEFAULT_DEDUP_TTL_MS = 28_800_000;

export function resolveFeishuConfig(config: FeishuAdapterConfig): ResolvedFeishuConfig {
  const baseUploadRoots = normalizeUploadRoots([
    ...(config.uploadRoots ?? []),
    config.attachmentsDir,
  ]);
  const getWorkFileRoots = config.getWorkFileRoots;

  return {
    appId: config.appId,
    appSecret: config.appSecret,
    apiBase: (config.apiBase ?? DEFAULT_FEISHU_API_BASE).replace(/\/+$/, ''),
    verificationToken: config.verificationToken ?? null,
    encryptKey: config.encryptKey ?? null,
    inboundMode: normalizeInboundMode(config.inboundMode),
    ...(config.dataDir ? { dataDir: config.dataDir } : {}),
    ownerOpenId: config.ownerOpenId?.trim() || null,
    ownerUserId: config.ownerUserId?.trim() || null,
    botOpenId: config.botOpenId?.trim() || null,
    defaultChatId: config.defaultChatId ?? null,
    defaultReceiveIdType: config.defaultReceiveIdType ?? 'chat_id',
    defaultTargetActorId: config.defaultTargetActorId ?? 'root',
    consoleBaseUrl: config.consoleBaseUrl ?? null,
    dedupMaxEntries: config.dedupMaxEntries ?? 4096,
    dedupTtlMs: config.dedupTtlMs ?? DEFAULT_DEDUP_TTL_MS,
    syncPollMs: config.syncPollMs ?? 250,
    inboundPollMs: config.inboundPollMs ?? 3000,
    activeInboundPollMs: clampConfigInt(config.activeInboundPollMs, DEFAULT_ACTIVE_INBOUND_POLL_MS, { min: 50 }),
    activePollWindowMs: clampConfigInt(config.activePollWindowMs, DEFAULT_ACTIVE_POLL_WINDOW_MS, { min: 0 }),
    inboundMaxBackoffMs: config.inboundMaxBackoffMs ?? 60_000,
    attachmentsDir: config.attachmentsDir ?? null,
    get uploadRoots(): string[] {
      return getWorkFileRoots
        ? normalizeUploadRoots([...baseUploadRoots, ...getWorkFileRoots()])
        : baseUploadRoots;
    },
    maxInlineImageBytes: config.maxInlineImageBytes ?? DEFAULT_MAX_INLINE_IMAGE_BYTES,
    requestTimeoutMs: clampConfigInt(config.requestTimeoutMs, DEFAULT_REQUEST_TIMEOUT_MS, { min: 10, positiveOnly: true }),
    mediaUploadTimeoutMs: clampConfigInt(config.mediaUploadTimeoutMs, DEFAULT_MEDIA_UPLOAD_TIMEOUT_MS, { min: 10, positiveOnly: true }),
    resourceDownloadTimeoutMs: clampConfigInt(config.resourceDownloadTimeoutMs, DEFAULT_RESOURCE_DOWNLOAD_TIMEOUT_MS, { min: 10, positiveOnly: true }),
    maxInboundImageBytes: clampConfigInt(config.maxInboundImageBytes, FEISHU_MAX_IMAGE_DOWNLOAD_BYTES, { min: 1 }),
    maxInboundFileBytes: clampConfigInt(config.maxInboundFileBytes, FEISHU_MAX_FILE_DOWNLOAD_BYTES, { min: 1 }),
    maxAttachmentsDirBytes: clampConfigInt(config.maxAttachmentsDirBytes, DEFAULT_MAX_ATTACHMENTS_DIR_BYTES, { min: 1, positiveOnly: true }),
    attachmentsRetentionMs: clampConfigInt(config.attachmentsRetentionMs, DEFAULT_ATTACHMENTS_RETENTION_MS, { min: 1000, positiveOnly: true }),
    attachmentsActiveGraceMs: clampConfigInt(config.attachmentsActiveGraceMs, DEFAULT_ATTACHMENTS_ACTIVE_GRACE_MS, { min: 0 }),
    alertChatId: config.alertChatId?.trim() || null,
    alertWebhookUrl: config.alertWebhookUrl?.trim() || null,
    alertCooldownMs: config.alertCooldownMs ?? DEFAULT_ALERT_COOLDOWN_MS,
    ackReactionEmoji:
      config.ackReactionEmoji !== undefined
        ? config.ackReactionEmoji.trim()
        : DEFAULT_ACK_REACTION_EMOJI,
    ackReactionTimeoutMs: clampConfigInt(config.ackReactionTimeoutMs, DEFAULT_REACTION_TIMEOUT_MS, { min: 100 }),
    ...(config.log ? { log: config.log } : {}),
    now: config.now ?? (() => Date.now()),
    fetchImpl: config.fetchImpl ?? globalThis.fetch,
  };
}

function parseOptionalHttpUrl(raw: string | null | undefined, label: string): string | null {
  if (raw === undefined || raw === null) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const u = new URL(trimmed);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') {
      throw new Error(`Unsupported protocol "${u.protocol}"`);
    }
    if (u.username || u.password) {
      throw new Error('URL must not contain embedded credentials');
    }
    const blocked = findBlockedProbeAddressReason(u.hostname);
    if (blocked) {
      throw new Error(`SSRF protection blocked host "${u.hostname}": ${blocked}`);
    }
    return u.toString().replace(/\/+$/, '');
  } catch (err) {
    throw new Error(
      `Invalid ${label}=${JSON.stringify(raw)}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

export interface ResolveGatewayFeishuConfigInput {
  env?: NodeJS.ProcessEnv;
  skipEnvConfig?: boolean;
  feishuOverride?: FeishuAdapterConfig | null;
  alertChatIdOverride?: string | null;
  alertWebhookUrlOverride?: string | null;
  attachmentsDir: string;
  uploadsDir: string;
  workFileRoots: readonly string[];
  getWorkFileRoots?: () => readonly string[];
}

export interface ResolvedGatewayFeishuSettings {
  feishu: FeishuAdapterConfig | null;
  feishuAlertChatId: string | null;
  feishuAlertWebhookUrl: string | null;
}

/**
 * Resolve Gateway-level Feishu configuration from explicit overrides or environment variables
 * (unless explicitly disabled via `skipEnvConfig: true`).
 */
export function resolveGatewayFeishuConfig(
  input: ResolveGatewayFeishuConfigInput,
): ResolvedGatewayFeishuSettings {
  const env = input.env ?? process.env;
  const skipEnvFeishu = input.skipEnvConfig === true;
  const feishuAlertChatId =
    input.alertChatIdOverride !== undefined
      ? input.alertChatIdOverride?.trim() || null
      : skipEnvFeishu
        ? null
        : env.LEAF_FEISHU_ALERT_CHAT_ID?.trim() || null;
  const feishuAlertWebhookUrl =
    input.alertWebhookUrlOverride !== undefined
      ? parseOptionalHttpUrl(input.alertWebhookUrlOverride, 'feishuAlertWebhookUrl')
      : skipEnvFeishu
        ? null
        : parseOptionalHttpUrl(env.LEAF_FEISHU_ALERT_WEBHOOK_URL, 'LEAF_FEISHU_ALERT_WEBHOOK_URL');
  const feishuBase =
    input.feishuOverride !== undefined
      ? input.feishuOverride
      : skipEnvFeishu
        ? null
        : loadFeishuConfigFromEnv(env);
  const useDynamicWorkRoots =
    Boolean(input.getWorkFileRoots) && input.feishuOverride?.uploadRoots === undefined;
  const feishu = feishuBase
    ? {
        ...feishuBase,
        attachmentsDir: feishuBase.attachmentsDir ?? input.attachmentsDir,
        uploadRoots:
          input.feishuOverride?.uploadRoots !== undefined
            ? normalizeUploadRoots(input.feishuOverride.uploadRoots)
            : normalizeUploadRoots([
                ...(feishuBase.uploadRoots ?? []),
                feishuBase.attachmentsDir ?? input.attachmentsDir,
                input.uploadsDir,
                ...(useDynamicWorkRoots ? [] : input.workFileRoots),
              ]),
        ...(useDynamicWorkRoots ? { getWorkFileRoots: input.getWorkFileRoots } : {}),
        alertChatId: feishuBase.alertChatId ?? feishuAlertChatId,
        alertWebhookUrl: feishuBase.alertWebhookUrl ?? feishuAlertWebhookUrl,
      }
    : null;
  return { feishu, feishuAlertChatId, feishuAlertWebhookUrl };
}
