import type { ChannelConnectorScope, ImStateStore, PluginDedupStore } from '../../gateway/src/index.ts';

export const DEFAULT_DINGTALK_API_BASE = 'https://api.dingtalk.com';
export const DEFAULT_DINGTALK_OAPI_BASE = 'https://oapi.dingtalk.com';
export const DEFAULT_DINGTALK_REGISTRATION_SOURCE = 'DING_DWS_CLAW';
export const DINGTALK_TOPIC_ROBOT = '/v1.0/im/bot/messages/get';
export const DINGTALK_DEFAULT_REQUEST_TIMEOUT_MS = 10_000;
export const DINGTALK_MAX_MARKDOWN_CHARS = 15_000;
export const DINGTALK_MAX_INBOUND_MEDIA_BYTES = 20 * 1024 * 1024;
export const DINGTALK_MAX_OUTBOUND_MEDIA_BYTES = 20 * 1024 * 1024;

export type DingTalkInboundMode = 'stream';

export interface DingTalkWebSocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: string, listener: (event: any) => void): void;
  removeEventListener(type: string, listener: (event: any) => void): void;
}

export type DingTalkWebSocketFactory = (url: string) => DingTalkWebSocketLike;

export interface DingTalkAdapterConfig {
  readonly clientId: string;
  readonly clientSecret: string;
  readonly robotCode?: string;
  readonly inboundMode?: DingTalkInboundMode;
  readonly apiBase?: string;
  readonly oapiBase?: string;
  readonly ownerStaffId?: string;
  readonly defaultConversationId?: string;
  readonly dataDir?: string;
  readonly attachmentsDir?: string | null;
  readonly uploadRoots?: readonly string[];
  readonly getWorkFileRoots?: () => readonly string[];
  readonly consoleBaseUrl?: string | null;
  readonly maxInboundMediaBytes?: number;
  readonly maxOutboundMediaBytes?: number;
  readonly stateDbPath?: string;
  readonly stateStore?: ImStateStore;
  readonly dedup?: PluginDedupStore;
  readonly connectorScope?: ChannelConnectorScope;
  readonly requestTimeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
  readonly webSocketFactory?: DingTalkWebSocketFactory;
  readonly now?: () => number;
  readonly log?: (level: 'info' | 'warn' | 'error', event: string, data?: Record<string, unknown>) => void;
}

export interface ResolvedDingTalkConfig {
  readonly clientId: string;
  readonly clientSecret: string;
  readonly robotCode: string;
  readonly inboundMode: DingTalkInboundMode;
  readonly apiBase: string;
  readonly oapiBase: string;
  ownerStaffId?: string;
  readonly defaultConversationId?: string;
  readonly dataDir?: string;
  readonly attachmentsDir?: string;
  readonly uploadRoots: readonly string[];
  readonly getWorkFileRoots?: () => readonly string[];
  readonly consoleBaseUrl?: string;
  readonly maxInboundMediaBytes: number;
  readonly maxOutboundMediaBytes: number;
  readonly stateDbPath?: string;
  readonly stateStore?: ImStateStore;
  readonly dedup?: PluginDedupStore;
  readonly connectorScope?: ChannelConnectorScope;
  readonly requestTimeoutMs: number;
  readonly fetchImpl: typeof fetch;
  readonly webSocketFactory?: DingTalkWebSocketFactory;
  readonly now: () => number;
  readonly log?: (level: 'info' | 'warn' | 'error', event: string, data?: Record<string, unknown>) => void;
}

export interface DingTalkStreamSubscription {
  readonly type: 'EVENT' | 'CALLBACK';
  readonly topic: string;
}

export interface DingTalkStreamHeaders {
  readonly topic?: string;
  readonly messageId?: string;
  readonly contentType?: string;
  readonly time?: string;
  readonly [key: string]: unknown;
}

export interface DingTalkStreamFrame {
  readonly specVersion?: string;
  readonly type: 'SYSTEM' | 'EVENT' | 'CALLBACK' | string;
  readonly headers: DingTalkStreamHeaders;
  readonly data?: string;
}

export interface DingTalkBotMessagePayload {
  readonly msgId?: string;
  readonly msgtype?: string;
  readonly conversationId?: string;
  readonly conversationType?: '1' | '2' | string;
  readonly conversationTitle?: string;
  readonly senderId?: string;
  readonly senderStaffId?: string;
  readonly senderNick?: string;
  readonly chatbotUserId?: string;
  readonly chatbotCorpId?: string;
  readonly robotCode?: string;
  readonly sessionWebhook?: string;
  readonly sessionWebhookExpiredTime?: number;
  readonly createAt?: number;
  readonly isInAtList?: boolean;
  readonly text?: {
    readonly content?: string;
    readonly isReplyMsg?: boolean;
    readonly repliedMsg?: Record<string, unknown>;
  };
  readonly content?: unknown;
  readonly richText?: { readonly richTextList?: unknown[] };
}
