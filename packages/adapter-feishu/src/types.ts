import type { ImAttachment, ImDeliveryReceipt, ImInboundMessage, ImStateStore } from '../../gateway/src/index.ts';
import type { ResolveFeishuInboundRouteInput } from './issue-routing.ts';

export interface FeishuApiMessageItem {
  message_id?: string;
  root_id?: string;
  parent_id?: string;
  upper_message_id?: string;
  msg_type?: string;
  message_type?: string;
  create_time?: string | number;
  update_time?: string | number;
  updated?: boolean;
  deleted?: boolean;
  chat_id?: string;
  sender?: {
    id?: string;
    id_type?: string;
    sender_type?: string;
    name?: string;
  };
  body?: {
    content?: string;
  };
  content?: string;
  mentions?: unknown[];
}

export interface FeishuQuotedContextResult {
  block: string;
  attachments: ImAttachment[];
  messageType?: string;
}

export interface FeishuInboundContext extends Pick<ResolveFeishuInboundRouteInput,
  'lookupIssueByMessageId' | 'lookupInboxSeqByMessageId' | 'roStore' | 'onStaleIssueRef' | 'onAmbiguousIssueRef'
> {
  config: ResolvedFeishuConfig;
  sendCard?: (
    receiveId: string,
    card: FeishuInteractiveCard,
    opts?: FeishuSendOptions,
  ) => Promise<ImDeliveryReceipt>;
  sendText?: (
    receiveId: string,
    text: string,
    opts?: FeishuSendOptions,
  ) => Promise<ImDeliveryReceipt>;
  resolveQuotedContext?: (
    parentMessageId: string,
    botIdentity?: FeishuBotIdentity,
    opts?: { signal?: AbortSignal },
  ) => Promise<FeishuQuotedContextResult | null>;
  onEventAt: (atMs: number) => void;
  onConversationId: (conversationId: string) => void;
  onGroupChatId?: (chatId: string) => void;
  isKnownGroupChatId?: (chatId: string) => boolean;
  resolveChatType?: (
    chatId: string,
    opts?: { signal?: AbortSignal },
  ) => Promise<string | null>;
  onAcceptedUserMessage?: (
    messageId: string,
    meta?: { conversationId: string; feishuCreatedAtMs: number | null; acceptedAtMs: number },
  ) => void;
  onInboundDispatched?: (messageId: string, dispatchedAtMs: number) => void;
  onInboundAborted?: (messageId: string) => void;
  recordIssueMessage?: (messageId: string, issueId: string) => void;
}

export type FeishuReceiveIdType =
  | 'chat_id'
  | 'open_id'
  | 'user_id'
  | 'union_id'
  | 'email';

export type FeishuInboundMode = 'webhook' | 'poll' | 'both' | 'ws';

export type FeishuUploadFileType = 'opus' | 'mp4' | 'pdf' | 'doc' | 'xls' | 'ppt' | 'stream';
export type FeishuImageType = 'message' | 'avatar';
export type SystemAlertSeverity = 'info' | 'warning' | 'error' | 'critical';

export interface SystemAlertInput {
  severity: SystemAlertSeverity;
  source: string;
  title: string;
  detail?: string;
  issueId?: string | null;
  dedupKey?: string;
  cooldownMs?: number;
}

export interface SystemAlertResult {
  ok: boolean;
  deduplicated?: boolean;
  target: 'webhook' | 'chat_id' | 'none';
  externalMessageId?: string;
  error?: string;
}

export interface FeishuAdapterConfig {
  appId: string;
  appSecret: string;
  apiBase?: string;
  verificationToken?: string | null;
  encryptKey?: string | null;
  inboundMode?: FeishuInboundMode | 'websocket';
  ownerOpenId?: string | null;
  ownerUserId?: string | null;
  botOpenId?: string | null;
  defaultChatId?: string | null;
  defaultReceiveIdType?: FeishuReceiveIdType;
  defaultTargetActorId?: string;
  consoleBaseUrl?: string | null;
  dedupMaxEntries?: number;
  dedupTtlMs?: number;
  syncPollMs?: number;
  inboundPollMs?: number;
  activeInboundPollMs?: number;
  activePollWindowMs?: number;
  inboundMaxBackoffMs?: number;
  inboundInitialStartTimeSec?: number;
  attachmentsDir?: string | null;
  uploadRoots?: readonly string[];
  getWorkFileRoots?: () => readonly string[];
  maxInlineImageBytes?: number;
  requestTimeoutMs?: number;
  mediaUploadTimeoutMs?: number;
  resourceDownloadTimeoutMs?: number;
  maxInboundImageBytes?: number;
  maxInboundFileBytes?: number;
  maxAttachmentsDirBytes?: number;
  attachmentsRetentionMs?: number;
  attachmentsActiveGraceMs?: number;
  alertChatId?: string | null;
  alertWebhookUrl?: string | null;
  alertCooldownMs?: number;
  ackReactionEmoji?: string;
  ackReactionTimeoutMs?: number;
  log?: (level: 'info' | 'warn' | 'error', event: string, data?: Record<string, unknown>) => void;
  now?: () => number;
  /** Fallback for pairing when no file-backed IM store is attached. */
  dataDir?: string;
  stateDbPath?: string | null;
  stateStore?: ImStateStore | null;
  fetchImpl?: typeof fetch;
}

export interface FeishuWebhookResult {
  ok: boolean;
  status: number;
  body: Record<string, unknown>;
  code?: string;
  error?: string;
  inbound?: ImInboundMessage;
  deduplicated?: boolean;
  challenge?: string;
}

export interface FeishuInteractiveCard {
  config?: {
    wide_screen_mode?: boolean;
    enable_forward?: boolean;
    update_multi?: boolean;
  };
  header: {
    template: string;
    title: {
      tag: 'plain_text';
      content: string;
    };
  };
  elements: Array<Record<string, unknown>>;
}

export type ResolvedFeishuConfig = Required<
  Pick<
    FeishuAdapterConfig,
    | 'appId'
    | 'appSecret'
    | 'apiBase'
    | 'defaultReceiveIdType'
    | 'defaultTargetActorId'
    | 'dedupMaxEntries'
    | 'dedupTtlMs'
    | 'syncPollMs'
    | 'inboundPollMs'
    | 'activeInboundPollMs'
    | 'activePollWindowMs'
    | 'inboundMaxBackoffMs'
  >
> & {
  inboundMode: FeishuInboundMode;
  dataDir?: string;
  verificationToken: string | null;
  encryptKey: string | null;
  ownerOpenId: string | null;
  ownerUserId: string | null;
  botOpenId: string | null;
  defaultChatId: string | null;
  consoleBaseUrl: string | null;
  attachmentsDir: string | null;
  uploadRoots: string[];
  maxInlineImageBytes: number;
  requestTimeoutMs?: number;
  mediaUploadTimeoutMs?: number;
  resourceDownloadTimeoutMs?: number;
  maxInboundImageBytes?: number;
  maxInboundFileBytes?: number;
  maxAttachmentsDirBytes: number;
  attachmentsRetentionMs: number;
  attachmentsActiveGraceMs: number;
  alertChatId: string | null;
  alertWebhookUrl: string | null;
  alertCooldownMs: number;
  ackReactionEmoji: string;
  ackReactionTimeoutMs: number;
  log?: (level: 'info' | 'warn' | 'error', event: string, data?: Record<string, unknown>) => void;
  now: () => number;
  fetchImpl: typeof fetch;
};

export interface FeishuBotIdentity {
  botOpenId?: string | null;
  appId?: string | null;
  botName?: string | null;
}

export interface FeishuResourceRef {
  type: 'image' | 'file';
  fileKey: string;
  fileName?: string;
}

export interface FeishuRequestOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface FeishuSendOptions extends FeishuRequestOptions {
  receiveIdType?: FeishuReceiveIdType;
  replyToExternalId?: string | null;
  idempotencyKey?: string;
  /** Associated workspace issue ID so replies quoting this Feishu message route back into the issue. */
  issueId?: string | null;
  /** Source kernel inbox sequence number so quoting this Feishu message advances Console `seenSeq`. */
  inboxSeq?: number | null;
  /** Internal flag for automated background notifications so they never consume pending first-reply slots. */
  isBackgroundNotification?: boolean;
}

export const DEFAULT_FEISHU_API_BASE = 'https://open.feishu.cn/open-apis';
export const TOKEN_REFRESH_BUFFER_MS = 120_000;
export const DEFAULT_ACTIVE_INBOUND_POLL_MS = 1_000;
export const DEFAULT_ACTIVE_POLL_WINDOW_MS = 120_000;
export const DEFAULT_MAX_INLINE_IMAGE_BYTES = 5 * 1024 * 1024;
export const FEISHU_MAX_IMAGE_UPLOAD_BYTES = 10 * 1024 * 1024;
export const FEISHU_MAX_FILE_UPLOAD_BYTES = 30 * 1024 * 1024;
export const FEISHU_MAX_IMAGE_DOWNLOAD_BYTES = FEISHU_MAX_IMAGE_UPLOAD_BYTES;
export const FEISHU_MAX_FILE_DOWNLOAD_BYTES = FEISHU_MAX_FILE_UPLOAD_BYTES;
export const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;
export const DEFAULT_QUOTED_MESSAGE_TIMEOUT_MS = 5_000;
export const DEFAULT_MEDIA_UPLOAD_TIMEOUT_MS = 30_000;
export const DEFAULT_RESOURCE_DOWNLOAD_TIMEOUT_MS = 30_000;
export const DEFAULT_ALERT_COOLDOWN_MS = 60_000;
export const DEFAULT_ACK_REACTION_EMOJI = 'EYES';
export const DEFAULT_REACTION_TIMEOUT_MS = 3_000;
export const DEFAULT_MAX_ATTACHMENTS_DIR_BYTES = 1024 * 1024 * 1024;
export const DEFAULT_ATTACHMENTS_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
export const DEFAULT_ATTACHMENTS_ACTIVE_GRACE_MS = 30 * 60 * 1000;
