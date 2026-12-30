import { extractFeishuResources } from './message-parser/post-and-mentions.ts';
import type { FeishuWebhookResult } from './types.ts';
import {
  computeFeishuSignature,
  decryptFeishuPayload,
  EventDeduplicator,
} from './webhook-security.ts';
import type {
  FeishuInboundChatQueue,
  FeishuWsEventContext,
  WebhookProcessDepsBase,
} from './webhook/inbound-admission.ts';

export { computeFeishuSignature, decryptFeishuPayload, EventDeduplicator };
export type { FeishuWsEventContext };

export const DEFAULT_MAX_CHAT_QUEUE_DEPTH = 128;

export class ChatQueueOverflowError extends Error {
  readonly code = 'CHAT_QUEUE_OVERFLOW';
  readonly chatId: string;
  readonly depth: number;
  readonly maxDepth: number;

  constructor(chatId: string, depth: number, maxDepth: number) {
    super(`Feishu per-chat inbound queue limit (${maxDepth}) exceeded for ${chatId}`);
    this.name = 'ChatQueueOverflowError';
    this.chatId = chatId;
    this.depth = depth;
    this.maxDepth = maxDepth;
  }
}

/**
 * Per-chat FIFO serial queue so inbound events for the same conversation
 * download attachments and dispatch to `onInbound` in arrival order, while
 * independent chats proceed concurrently, a single failure never blocks
 * subsequent messages, and per-chat queue depth is bounded (`maxDepthPerChat`).
 */
export class ChatSerialQueue implements FeishuInboundChatQueue {
  private readonly tails = new Map<string, Promise<void>>();
  private readonly depths = new Map<string, number>();
  readonly maxDepthPerChat: number;

  constructor(maxDepthPerChat = DEFAULT_MAX_CHAT_QUEUE_DEPTH) {
    this.maxDepthPerChat = Math.max(1, Math.floor(maxDepthPerChat));
  }

  getDepth(chatId: string): number {
    return this.depths.get(chatId) ?? 0;
  }

  canAccept(chatId: string): boolean {
    return this.getDepth(chatId) < this.maxDepthPerChat;
  }

  run<T>(chatId: string, task: () => Promise<T>): Promise<T> {
    const curDepth = this.depths.get(chatId) ?? 0;
    if (curDepth >= this.maxDepthPerChat) {
      return Promise.reject(new ChatQueueOverflowError(chatId, curDepth, this.maxDepthPerChat));
    }
    this.depths.set(chatId, curDepth + 1);
    const previous = this.tails.get(chatId);
    let current: Promise<T>;
    if (previous) {
      current = previous.then(task, task);
    } else {
      try {
        current = Promise.resolve(task());
      } catch (err) {
        current = Promise.reject(err);
      }
    }
    let settled!: Promise<void>;
    const cleanup = (): void => {
      const nextDepth = (this.depths.get(chatId) ?? 1) - 1;
      if (nextDepth <= 0) {
        this.depths.delete(chatId);
      } else {
        this.depths.set(chatId, nextDepth);
      }
      if (this.tails.get(chatId) === settled) {
        this.tails.delete(chatId);
      }
    };
    settled = current.then(cleanup, cleanup);
    this.tails.set(chatId, settled);
    return current;
  }

  async drain(): Promise<void> {
    while (this.tails.size > 0) {
      await Promise.allSettled([...this.tails.values()]);
    }
  }
}

const defaultDedupChatQueues = new WeakMap<EventDeduplicator, ChatSerialQueue>();

export function resolveInboundChatQueue(deps: {
  dedup: EventDeduplicator;
  chatQueue?: ChatSerialQueue;
}): ChatSerialQueue {
  if (deps.chatQueue) return deps.chatQueue;
  let queue = defaultDedupChatQueues.get(deps.dedup);
  if (!queue) {
    queue = new ChatSerialQueue();
    defaultDedupChatQueues.set(deps.dedup, queue);
  }
  return queue;
}

export interface ProcessWebhookDeps extends WebhookProcessDepsBase {
  chatQueue?: ChatSerialQueue;
}

export const FEISHU_RETIRED_CARD_TOAST = {
  type: 'info',
  content: '机器审批卡片已下线，请在 Console 工单对话中处理',
} as const;

export function shouldFastAckWsMessage(
  message: Record<string, unknown> | null | undefined,
): boolean {
  if (!message) return false;
  const messageType = typeof message.message_type === 'string' ? message.message_type : 'text';
  if (messageType === 'merge_forward') return true;
  if (typeof message.parent_id === 'string' && message.parent_id.trim().length > 0) return true;
  const rawContent = typeof message.content === 'string' ? message.content : '{}';
  return extractFeishuResources(messageType, rawContent).length > 0;
}

let cachedWebhookIntakeMod: typeof import('./webhook/event-intake.ts') | null = null;
let webhookIntakeModP: Promise<typeof import('./webhook/event-intake.ts')> | null = null;

function loadWebhookIntakeMod(): Promise<typeof import('./webhook/event-intake.ts')> {
  return (webhookIntakeModP ??= import('./webhook/event-intake.ts').then((mod) => {
    cachedWebhookIntakeMod = mod;
    return mod;
  }));
}

const WEBHOOK_INTAKE_RUNTIME = {
  retiredCardToast: FEISHU_RETIRED_CARD_TOAST,
  resolveChatQueue: (deps: WebhookProcessDepsBase): FeishuInboundChatQueue =>
    deps.chatQueue ?? resolveInboundChatQueue({ dedup: deps.dedup }),
} as const;

/**
 * Verify signature/token, decrypt if needed, handle url_verification, deduplicate,
 * and normalize `im.message.receive_v1` events into `ImInboundMessage`.
 */
export function processFeishuWebhook(
  deps: ProcessWebhookDeps,
  headers: Record<string, string | string[] | undefined>,
  rawBody: string,
  opts: { dispatch?: boolean } = {},
): Promise<FeishuWebhookResult> {
  if (cachedWebhookIntakeMod) {
    return cachedWebhookIntakeMod.processFeishuWebhookIntake(deps, headers, rawBody, WEBHOOK_INTAKE_RUNTIME, opts);
  }
  return loadWebhookIntakeMod().then((mod) =>
    mod.processFeishuWebhookIntake(deps, headers, rawBody, WEBHOOK_INTAKE_RUNTIME, opts),
  );
}

/** Both transports authenticate before entering the shared claim/dispatch/commit path. */
export function processFeishuEvent(
  deps: ProcessWebhookDeps,
  parsed: Record<string, unknown>,
  source: 'webhook' | 'ws',
  dispatch = true,
  wsCtx?: FeishuWsEventContext,
): Promise<FeishuWebhookResult> {
  if (cachedWebhookIntakeMod) {
    return cachedWebhookIntakeMod.processFeishuEventIntake(deps, parsed, source, WEBHOOK_INTAKE_RUNTIME, dispatch, wsCtx);
  }
  return loadWebhookIntakeMod().then((mod) =>
    mod.processFeishuEventIntake(deps, parsed, source, WEBHOOK_INTAKE_RUNTIME, dispatch, wsCtx),
  );
}
