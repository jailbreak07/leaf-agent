/** Inbound DingTalk Stream callback parsing, authorization, pairing gate, and dispatch. */
import type {
  ChannelConnectorScope,
  GatewayRoStore,
  ImAdapterContext,
  ImInboundMessage,
} from '../../../../gateway/src/index.ts';
import { timingSafeEqualStr } from '../../../../platform/src/index.ts';
import type { DingTalkApiClient } from '../../api-client.ts';
import type { DingTalkPairingHandler } from '../../pairing.ts';
import {
  DINGTALK_TOPIC_ROBOT,
  type DingTalkBotMessagePayload,
  type DingTalkStreamFrame,
  type ResolvedDingTalkConfig,
} from '../../types.ts';
import { extractDingTalkMessageText, isRecord, trimString } from '../config.ts';
import { appendInboundAttachmentsToText, extractDingTalkInboundMediaRefs } from '../media.ts';
import { downloadDingTalkInboundMedia } from './inbound-media.ts';
import type { DingTalkAdapterState } from './state.ts';

const EXPLICIT_ISSUE_REF_RE = /\[\[(I\d+)\]\]/i;

export interface DingTalkInboundDeps {
  readonly channel: string;
  readonly store?: GatewayRoStore;
  readonly config: ResolvedDingTalkConfig;
  readonly apiClient: DingTalkApiClient;
  readonly state: DingTalkAdapterState;
  readonly getContext: () => ImAdapterContext | null;
  readonly getPairingHandler: () => DingTalkPairingHandler | null;
  readonly getConnectorScope: () => ChannelConnectorScope | undefined;
  readonly onEventAt: (ts: number) => void;
}

async function replyPairingMessage(
  deps: DingTalkInboundDeps,
  conversationId: string,
  staffId: string,
  sessionWebhook: string,
  text: string,
): Promise<void> {
  try {
    if (sessionWebhook) {
      await deps.apiClient.sendSessionWebhook(sessionWebhook, text, { preferPlainText: true });
      return;
    }
    if (staffId) {
      await deps.apiClient.sendDirectMessage(staffId, text, { preferPlainText: true });
    }
  } catch (err: unknown) {
    deps.config.log?.('warn', 'dingtalk.pairing.reply_failed', {
      conversationId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

export async function handleDingTalkStreamCallback(
  deps: DingTalkInboundDeps,
  frame: DingTalkStreamFrame,
): Promise<void> {
  const topic = trimString(frame.headers?.topic);
  if (topic && topic !== DINGTALK_TOPIC_ROBOT) return;

  const protocolId = trimString(frame.headers?.messageId);

  if (typeof frame.data !== 'string' || !frame.data.trim()) return;
  let payload: DingTalkBotMessagePayload;
  try {
    const parsed = JSON.parse(frame.data);
    if (!isRecord(parsed)) return;
    payload = parsed as DingTalkBotMessagePayload;
  } catch {
    return;
  }

  const businessMsgId = trimString(payload.msgId);
  const msgId = businessMsgId || protocolId;
  if (!msgId) return;

  const dedupKeys: string[] = [];
  if (protocolId) dedupKeys.push(`proto:${protocolId}`);
  if (businessMsgId) dedupKeys.push(`msg:${businessMsgId}`);
  if (!deps.state.reserveDedupKeys(dedupKeys)) return;

  let committed = false;
  try {
    const conversationId = trimString(payload.conversationId);
    if (!conversationId) {
      deps.state.commitDedupKeys(dedupKeys);
      committed = true;
      return;
    }

    const isGroup = trimString(payload.conversationType) === '2';
    const senderStaffId = trimString(payload.senderStaffId);
    const senderId = senderStaffId || trimString(payload.senderId);
    if (!senderId) {
      deps.state.commitDedupKeys(dedupKeys);
      committed = true;
      return;
    }

    const senderName = trimString(payload.senderNick) || senderId;
    const rawText = extractDingTalkMessageText(payload);
    const mediaRefs = extractDingTalkInboundMediaRefs(payload);
    if (!rawText && mediaRefs.length === 0) {
      deps.state.commitDedupKeys(dedupKeys);
      committed = true;
      return;
    }

    deps.onEventAt(deps.config.now());

    const sessionWebhook = trimString(payload.sessionWebhook);
    const webhookExpiry =
      typeof payload.sessionWebhookExpiredTime === 'number' && Number.isFinite(payload.sessionWebhookExpiredTime)
        ? payload.sessionWebhookExpiredTime
        : deps.config.now() + 15 * 60_000;
    if (sessionWebhook) {
      deps.state.recordSessionWebhook(conversationId, sessionWebhook, webhookExpiry);
    }

    if (isGroup) {
      deps.state.recordGroupConversationId(conversationId);
      // Group messages must mention the bot and come from the bound Owner.
      if (payload.isInAtList === false) {
        deps.state.commitDedupKeys(dedupKeys);
        committed = true;
        return;
      }
      if (!deps.config.ownerStaffId || !timingSafeEqualStr(senderId, deps.config.ownerStaffId)) {
        deps.state.commitDedupKeys(dedupKeys);
        committed = true;
        return;
      }
    } else {
      // Direct message: run single-Owner pairing gate when pairing is enabled.
      const pairingHandler = deps.getPairingHandler();
      if (pairingHandler) {
        const pairingReply = pairingHandler(senderId, conversationId, rawText);
        if (pairingReply !== null) {
          if (pairingReply.length > 0) {
            await replyPairingMessage(deps, conversationId, senderStaffId || senderId, sessionWebhook, pairingReply);
          }
          deps.state.commitDedupKeys(dedupKeys);
          committed = true;
          return;
        }
      }
      if (deps.config.ownerStaffId && !timingSafeEqualStr(senderId, deps.config.ownerStaffId)) {
        deps.state.commitDedupKeys(dedupKeys);
        committed = true;
        return;
      }
      deps.state.recordDmConversation(conversationId, senderStaffId);
    }

    const activeCtx = deps.getContext();
    if (!activeCtx) {
      deps.state.releaseDedupKeys(dedupKeys);
      return;
    }

    const attachments = await downloadDingTalkInboundMedia({
      config: deps.config,
      apiClient: deps.apiClient,
      msgId,
      refs: mediaRefs,
    });
    const text = appendInboundAttachmentsToText(rawText, attachments);

    const explicitIssueMatch = EXPLICIT_ISSUE_REF_RE.exec(text);
    const explicitIssueId = explicitIssueMatch ? explicitIssueMatch[1]!.toUpperCase() : null;
    const issue = explicitIssueId ? deps.store?.getIssueById(explicitIssueId) : null;
    const connectorScope = deps.getConnectorScope();

    const inbound: ImInboundMessage = {
      channel: deps.channel,
      externalMessageId: msgId,
      conversationId,
      senderId,
      senderName,
      text,
      ...(attachments.length > 0 ? { attachments } : {}),
      receivedAt: deps.config.now(),
      ...(typeof payload.createAt === 'number' && Number.isFinite(payload.createAt) && payload.createAt > 0
        ? { sourceCreatedAt: Math.floor(payload.createAt) }
        : {}),
      ...(explicitIssueId
        ? {
            routeHint: {
              targetActorId: issue?.lead_actor_id || issue?.assignee_id || 'root',
              issueReplyRoute: 'assignee',
              issueId: explicitIssueId,
              readUrgency: 'now',
            },
          }
        : {}),
      ...(connectorScope ? { connectorInstanceId: connectorScope.instanceId } : {}),
      channelMeta: {
        conversationType: isGroup ? 'group' : 'dm',
        ...(senderStaffId ? { senderStaffId } : {}),
        ...(payload.robotCode ? { robotCode: payload.robotCode } : {}),
      },
    };

    const res = await activeCtx.onInbound(inbound);
    deps.state.commitDedupKeys(dedupKeys, { inboxSeq: res?.inboxSeq, syncSeq: res?.syncSeq });
    committed = true;
  } catch (err: unknown) {
    if (!committed) {
      deps.state.releaseDedupKeys(dedupKeys);
    }
    throw err;
  }
}
