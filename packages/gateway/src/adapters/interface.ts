import type { InboxPostInput } from '../../../kernel/src/index.ts';
import path from 'node:path';
import type { GatewayRoStore } from '../ro-store.ts';
import type { ImStateStore } from './im-state-store.ts';
import type { ChannelConnectorScope } from '../connector-layer.ts';

/**
 * Channel identifier for external IM integrations (e.g. 'slack', 'telegram', 'discord', 'webhook').
 * Kept open as string to avoid coupling the gateway core to any specific IM vendor.
 */
export type ImChannelId = string;

export interface ImAttachment {
  kind: 'image' | 'file' | 'audio' | 'link';
  type?: 'image' | 'file' | 'audio' | 'link';
  name: string;
  mime?: string;
  mimeType?: string;
  url?: string;
  localPath?: string;
  fileKey?: string;
  dataUrl?: string;
  base64?: string;
  sizeBytes?: number;
  sha256?: string;
}

/**
 * Standardized inbound message emitted by any external IM adapter.
 * Models never see raw IM webhook schemas; the gateway converts this into a standard
 * kernel `InboxPostInput` routed to an actor/issue transparently.
 */
export interface ImInboundMessage {
  channel: ImChannelId;
  externalMessageId: string;
  conversationId: string;
  threadId?: string | null;
  senderId: string;
  senderName?: string;
  text: string;
  attachments?: ImAttachment[];
  replyToExternalId?: string | null;
  receivedAt: number;
  /**
   * Reliable source-side creation timestamp in epoch ms (e.g. vendor message creation time),
   * when provided by the IM platform. Distinct from `receivedAt`, which may fall back to local time.
   */
  sourceCreatedAt?: number | null;
  /** Optional explicit routing hint (actor ID or issue ID). */
  routeHint?: ImRouteTarget;
  /** Opaque adapter-side metadata retained only for outbound receipt correlation. */
  channelMeta?: Record<string, unknown>;
  /** Connector instance that received this message. */
  connectorInstanceId?: string;
}

export interface ImRouteTarget {
  targetActorId: string;
  /** Let the kernel resolve the current issue session and copy the coordinator atomically. */
  issueReplyRoute?: 'assignee';
  issueId?: string | null;
  readUrgency?: 'interrupt' | 'now' | 'normal' | 'soon';
  /** Highest visible inbox seq seen by Owner on the target issue when authoring this IM reply. */
  seenSeq?: number;
  /** Fallback coordinator actor (e.g. 'root') when primary targetActorId turns terminal before delivery. */
  fallbackTargetActorId?: string | null;
  /** Coordinator actor (e.g. 'root') to receive a silent CC copy when primary target differs; pass null to disable. */
  ccTargetActorId?: string | null;
}

/**
 * Standardized outbound message produced by the workspace for delivery to an external IM.
 */
export interface ImOutboundMessage {
  channel: ImChannelId;
  conversationId: string;
  threadId?: string | null;
  replyToExternalId?: string | null;
  text: string;
  attachments?: ImAttachment[];
  /** Internal workspace reference (e.g. issue ID or message ID) for idempotent delivery. */
  refId?: string | null;
  /** Source inbox sequence number when originating from a kernel `inbox` row. */
  inboxSeq?: number;
  idempotencyKey?: string;
  /** Connector instance allowed to deliver this message. */
  connectorInstanceId?: string;
}

export interface ImDeliveryReceipt {
  ok: boolean;
  channel: ImChannelId;
  externalMessageId?: string;
  deliveredAt: number;
  error?: {
    code: string;
    message: string;
    retryable?: boolean;
    retryAfterMs?: number;
  };
}

export interface ImAdapterHealth {
  channel: ImChannelId;
  status: 'ready' | 'degraded' | 'stopped';
  detail?: string;
  lastEventAt?: number;
}

export interface ImAdapterPairingState {
  /** Whether this adapter requires an explicit owner pairing step (e.g. DM pair command). */
  required: boolean;
  /** Whether an owner has already been bound/paired. */
  paired: boolean;
  /** One-time pairing command for authenticated Owner settings UI (never expose on /healthz or logs). */
  command?: string;
  /** Optional redacted/masked owner identifier once paired. */
  ownerHint?: string;
}

export type SystemAlertSeverity = 'info' | 'warning' | 'error' | 'critical';

export interface SystemAlertInput {
  severity: SystemAlertSeverity;
  source: string;
  title: string;
  detail?: string;
  dedupKey?: string;
  cooldownMs?: number;
}

export interface SystemAlertResult {
  ok: boolean;
  deduplicated?: boolean;
  target: 'webhook' | 'chat_id' | 'none' | (string & {});
  externalMessageId?: string;
  error?: string;
  channelResults?: Record<string, SystemAlertResult>;
}

/**
 * Channel-agnostic outbound delivery contract for any external IM or notification sink
 * (Telegram, Slack, Discord, Webhook, etc.). Decouples OutboundDispatcher from vendor adapters.
 */
export interface OutboundChannelAdapter {
  readonly channel: ImChannelId;
  readonly displayName?: string;

  /** Deliver an outbound message to this external channel. */
  send(message: ImOutboundMessage): Promise<ImDeliveryReceipt>;

  /** Optional alias for `send` for custom adapters preferring `deliver`. */
  deliver?(message: ImOutboundMessage): Promise<ImDeliveryReceipt>;

  /** Optional channel-specific system alert delivery. */
  sendSystemAlert?(alert: SystemAlertInput): Promise<SystemAlertResult>;

  /** Optional last-seen inbound conversation ID for fallback routing. */
  getLastConversationId?(): string | null;

  /** Optional default conversation/chat ID configured on the adapter. */
  getDefaultConversationId?(): string | null;

  /** Optional check whether a conversation ID is a known group chat (excluded from implicit private fallback). */
  isKnownGroupConversationId?(conversationId: string): boolean;

  /** Optional check whether an inbox row seq has already been delivered by another adapter path (e.g. reminder card). */
  hasDeliveredInboxSeq?(inboxSeq: number): boolean;

  /** Whether this adapter natively resolves & uploads local `![[deliverables/...]]` / `(deliverables/...)` embeds. */
  readonly supportsLocalDeliverableUpload?: boolean;

  /** Whether this adapter delivers synthetic `issue.request` rows via its own sync watcher (e.g. interactive cards). */
  readonly handlesIssueRequestsViaSyncWatcher?: boolean;

  /** A target that can become available via pairing or inbound traffic. */
  getConversationWaitError?(conversationId: string | null): { code: string; message: string; retryable: true } | null;

  /** Optional vendor error codes that should trigger a critical system alert. */
  readonly criticalErrorCodes?: ReadonlySet<string>;

  /** Optional health snapshot for /healthz and monitoring. */
  health?(): ImAdapterHealth;

  /** Optional graceful teardown hook. */
  close?(): Promise<void> | void;
}

/**
 * Host callbacks injected into an IM adapter by @leaf/gateway.
 */
export interface ImAdapterContext {
  /** Immutable partner/instance scope for every mounted adapter. */
  connectorScope?: ChannelConnectorScope;
  workspaceBudgetBlock?(): string | null;
  /** Submit a normalized inbound IM message into the workspace (model-transparent). */
  onInbound(message: ImInboundMessage): Promise<{ inboxSeq: number; syncSeq: number }>;
  /** Resolve which internal actor/issue should receive a given inbound message. */
  resolveRoute(message: ImInboundMessage): Promise<ImRouteTarget>;
}

/**
 * External IM adapter contract (Slack, Telegram, Discord, etc.).
 * Zero coupling to LLM providers or kernel internals.
 */
export interface ImAdapter extends OutboundChannelAdapter {
  readonly channel: ImChannelId;
  readonly displayName: string;

  /** Start receiving inbound events (e.g. long-poll, webhook registration, socket). */
  start(ctx: ImAdapterContext): Promise<void>;

  /** Gracefully stop receiving events and flush pending outbound receipts. */
  stop(): Promise<void>;

  /** Deliver an outbound message back to the external IM channel. */
  send(message: ImOutboundMessage): Promise<ImDeliveryReceipt>;

  /** Optional structured HTTP webhook handler returning HTTP status + JSON body (e.g. URL verification challenge). */
  handleWebhook?(
    headers: Record<string, string | string[] | undefined>,
    rawBody: string,
    opts?: { dispatch?: boolean },
  ): Promise<{ status: number; body: Record<string, unknown> }>;

  /** Optional raw webhook payload normalizer when the gateway hosts an HTTP callback route. */
  normalizeWebhook?(
    headers: Record<string, string | string[] | undefined>,
    rawBody: string,
  ): Promise<ImInboundMessage | null>;

  /** Optional hook to attach Gateway's shared SQLite IM state store. */
  attachStateStore?(store: ImStateStore): void;

  /** Optional hook to attach Gateway's read-only store for background sync watchers. */
  attachSyncWatcher?(store: GatewayRoStore): void;

  /** Optional hook invoked when the workspace DB epoch rotates via online reset or import. */
  onWorkspaceEpochChange?(dbEpoch: string): void;

  /** Optional pairing status for Owner-authenticated settings views (never expose on /healthz or logs). */
  getPairingState?(): ImAdapterPairingState | null;

  /** Optional hook toggled when Gateway's live kernel event stream activates/deactivates. */
  setLiveWakeupActive?(active: boolean): void;

  /** Optional hook invoked on live kernel events to wake background adapter sync loops. */
  wakeSync?(): void;

  /** Current adapter health snapshot for /healthz and monitoring. */
  health(): ImAdapterHealth;

  /** Immutable scope assigned by the Gateway connector layer. */
  connectorScope?: ChannelConnectorScope;
}

function normalizeRouteIssueId(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  return /^i\d+$/i.test(trimmed) ? trimmed.toUpperCase() : trimmed;
}

function isTerminalActorDeliveryError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { code?: unknown; message?: unknown };
  const msg = typeof e.message === 'string' ? e.message : '';
  return (
    (e.code === 'FAILED_PRECONDITION' && /terminal actor/i.test(msg)) ||
    /Cannot post inbox message to terminal actor/i.test(msg)
  );
}

/**
 * Convert a standardized ImInboundMessage into a model-transparent kernel InboxPostInput.
 * Preserves only clean user text, attachments summary, and routing metadata—no vendor payload leak.
 * When `route.issueId` is set, routes as an Owner `issue_say` reply so Kernel atomically
 * appends to the issue timeline and resolves earlier delivered open `owner_requests`.
 */
export function inboundToInboxPost(
  message: ImInboundMessage,
  route: ImRouteTarget,
): InboxPostInput {
  const issueId = normalizeRouteIssueId(route.issueId);
  const isIssueReply = issueId !== null;
  const nowMs = Date.now();
  const deliverAt =
    typeof message.receivedAt === 'number' && Number.isFinite(message.receivedAt)
      ? Math.min(message.receivedAt, nowMs)
      : nowMs;
  const sourceCreatedAt =
    typeof message.sourceCreatedAt === 'number' &&
    Number.isFinite(message.sourceCreatedAt) &&
    message.sourceCreatedAt > 0
      ? Math.floor(message.sourceCreatedAt)
      : undefined;
  const connectorPrefix = message.connectorInstanceId ? `${message.connectorInstanceId}:` : '';
  const seenSeq =
    isIssueReply &&
    typeof route.seenSeq === 'number' &&
    Number.isSafeInteger(route.seenSeq) &&
    route.seenSeq > 0
      ? route.seenSeq
      : undefined;
  return {
    targetActorId: route.targetActorId,
    senderId: `im:${connectorPrefix}${message.channel}:${message.senderId}`,
    kind: isIssueReply ? 'issue_say' : 'user_message',
    refId: issueId,
    readUrgency: route.readUrgency ?? 'now',
    dedupKey: `im:${connectorPrefix}${message.channel}:${message.externalMessageId}`,
    deliverAt,
    ...(sourceCreatedAt !== undefined ? { sourceCreatedAt } : {}),
    ...(seenSeq !== undefined ? { seenSeq } : {}),
    payload: {
      ...(isIssueReply ? { issueId } : {}),
      ...(isIssueReply && route.issueReplyRoute && message.channelMeta?.messageType !== 'system_recall_notice'
        ? { issueReplyRoute: route.issueReplyRoute } : {}),
      text: message.text,
      attachments: message.attachments ?? [],
      channel: message.channel,
      ...(message.connectorInstanceId ? { connectorInstanceId: message.connectorInstanceId } : {}),
      conversationId: message.conversationId,
      threadId: message.threadId ?? null,
      senderName: message.senderName ?? message.senderId,
      replyToExternalId: message.replyToExternalId ?? null,
      ...(message.channelMeta?.messageType === 'system_recall_notice'
        ? { messageType: 'system_recall_notice' }
        : {}),
    },
  };
}

export type InboundSink = (post: InboxPostInput) => Promise<{ inboxSeq: number; syncSeq: number }>;
export type RouteResolver = (message: ImInboundMessage) => Promise<ImRouteTarget>;

/**
 * In-process registry managing zero or more external IM adapters.
 */
export class ImAdapterRegistry {
  workspaceBudgetBlock?: () => string | null;
  private readonly adapters = new Map<ImChannelId, ImAdapter>();
  private readonly sink: InboundSink;
  private readonly defaultResolver: RouteResolver;
  private readonly store: (Pick<GatewayRoStore, 'getIssueById'> & Partial<Pick<GatewayRoStore, 'getRootActorId'>>) | null;
  readonly connectorScope?: ChannelConnectorScope;
  private lastInboundChannel: ImChannelId | null = null;
  private readonly lastInboundChannelByIssue = new Map<string, ImChannelId>();

  constructor(opts: {
    sink: InboundSink;
    resolveRoute?: RouteResolver;
    store?: (Pick<GatewayRoStore, 'getIssueById'> & Partial<Pick<GatewayRoStore, 'getRootActorId'>>) | null;
    connectorScope?: ChannelConnectorScope;
  }) {
    this.sink = opts.sink;
    this.store = opts.store ?? null;
    this.connectorScope = opts.connectorScope;
    this.defaultResolver =
      opts.resolveRoute ??
      (async (msg) => ({
        targetActorId: msg.routeHint?.targetActorId ?? 'root',
        issueId: msg.routeHint?.issueId ?? null,
        readUrgency: msg.routeHint?.readUrgency ?? 'now',
      }));
  }

  register(adapter: ImAdapter): void {
    if (this.adapters.has(adapter.channel)) {
      throw new Error(`IM adapter already registered for channel: ${adapter.channel}`);
    }
    if (this.connectorScope && adapter.connectorScope) {
      if (
        adapter.connectorScope.instanceId !== this.connectorScope.instanceId ||
        path.resolve(adapter.connectorScope.dataDir) !== path.resolve(this.connectorScope.dataDir)
      ) {
        throw new Error(`IM adapter scope does not match connector instance: ${adapter.channel}`);
      }
    } else if (this.connectorScope && !adapter.connectorScope) {
      adapter.connectorScope = this.connectorScope;
    }
    this.adapters.set(adapter.channel, adapter);
  }

  unregister(channel: ImChannelId): boolean {
    return this.adapters.delete(channel);
  }

  get(channel: ImChannelId): ImAdapter | undefined {
    return this.adapters.get(channel);
  }

  list(): ImAdapter[] {
    return [...this.adapters.values()];
  }

  getLastInboundChannel(issueId?: string | null): ImChannelId | null {
    const normIssue = normalizeRouteIssueId(issueId);
    if (normIssue) {
      const byIssue = this.lastInboundChannelByIssue.get(normIssue);
      if (byIssue) return byIssue;
    }
    return this.lastInboundChannel;
  }

  async startAll(): Promise<void> {
    const ctx: ImAdapterContext = {
      ...(this.connectorScope ? { connectorScope: this.connectorScope } : {}),
      workspaceBudgetBlock: this.workspaceBudgetBlock,
      onInbound: (msg) => this.dispatchInbound(msg),
      resolveRoute: (msg) => this.defaultResolver(msg),
    };
    for (const adapter of this.adapters.values()) {
      await adapter.start(ctx);
    }
  }

  async stopAll(): Promise<void> {
    for (const adapter of this.adapters.values()) {
      await adapter.stop();
    }
  }

  onWorkspaceEpochChange(dbEpoch: string): void {
    for (const adapter of this.adapters.values()) {
      adapter.onWorkspaceEpochChange?.(dbEpoch);
    }
  }

  async dispatchInbound(message: ImInboundMessage): Promise<{ inboxSeq: number; syncSeq: number }> {
    const connectorInstanceId = message.connectorInstanceId?.trim() || this.connectorScope?.instanceId;
    if (this.connectorScope && connectorInstanceId && connectorInstanceId !== this.connectorScope.instanceId) {
      throw new Error('Inbound message connector scope does not match this instance');
    }
    const scopedMessage = connectorInstanceId && message.connectorInstanceId !== connectorInstanceId
      ? { ...message, connectorInstanceId }
      : message;
    const rawRoute = scopedMessage.routeHint ?? (await this.defaultResolver(scopedMessage));
    const resolvedTargetActorId =
      typeof rawRoute.targetActorId === 'string' && rawRoute.targetActorId.trim().length > 0
        ? rawRoute.targetActorId.trim()
        : ((await this.defaultResolver(scopedMessage)).targetActorId?.trim() || 'root');
    let route: ImRouteTarget =
      rawRoute.targetActorId === resolvedTargetActorId
        ? rawRoute
        : { ...rawRoute, targetActorId: resolvedTargetActorId };
    const candidateIssueId = normalizeRouteIssueId(route.issueId);
    if (candidateIssueId && this.store && typeof this.store.getIssueById === 'function') {
      const existing = this.store.getIssueById(candidateIssueId);
      route = existing
        ? { ...route, issueId: existing.id, issueReplyRoute: route.issueReplyRoute ?? 'assignee' }
        : { ...route, issueId: null, targetActorId: 'root' };
    } else if (candidateIssueId !== (route.issueId ?? null)) {
      route = { ...route, issueId: candidateIssueId };
    }
    const post = inboundToInboxPost(scopedMessage, route);
    const isIssueReply = post.kind === 'issue_say' && typeof post.refId === 'string' && post.refId.length > 0;
    const rootId =
      this.store && typeof this.store.getRootActorId === 'function'
        ? this.store.getRootActorId().trim() || null
        : null;
    const fallbackTarget =
      (typeof route.fallbackTargetActorId === 'string' && route.fallbackTargetActorId.trim()) ||
      rootId ||
      'root';

    let delivered: { inboxSeq: number; syncSeq: number };
    let deliveredTargetActorId = post.targetActorId;
    try {
      delivered = await this.sink(post);
    } catch (err) {
      if (
        isIssueReply &&
        fallbackTarget &&
        fallbackTarget !== post.targetActorId &&
        isTerminalActorDeliveryError(err)
      ) {
        deliveredTargetActorId = fallbackTarget;
        delivered = await this.sink({ ...post, targetActorId: fallbackTarget });
      } else {
        throw err;
      }
    }

    const resolvedCcTarget =
      route.ccTargetActorId === null
        ? null
        : typeof route.ccTargetActorId === 'string' && route.ccTargetActorId.trim()
          ? route.ccTargetActorId.trim()
          : isIssueReply && rootId
            ? rootId
            : null;
    const kernelCopies = route.issueReplyRoute && scopedMessage.channelMeta?.messageType !== 'system_recall_notice';
    if (isIssueReply && !kernelCopies && resolvedCcTarget && resolvedCcTarget !== deliveredTargetActorId) {
      const alreadyDeliveredToRoot =
        (deliveredTargetActorId === 'root' || (rootId !== null && deliveredTargetActorId === rootId)) &&
        (resolvedCcTarget === 'root' || (rootId !== null && resolvedCcTarget === rootId));
      if (!alreadyDeliveredToRoot) {
        try {
          const basePayload =
            post.payload && typeof post.payload === 'object' && !Array.isArray(post.payload)
              ? (post.payload as Record<string, unknown>)
              : { text: scopedMessage.text };
          const { seenSeq: _omitCcSeenSeq, ...ccBasePost } = post;
          const ccRes = await this.sink({
            ...ccBasePost,
            targetActorId: resolvedCcTarget,
            readUrgency: 'next',
            ...(post.dedupKey ? { dedupKey: `${post.dedupKey}:cc` } : {}),
            payload: { ...basePayload, cc: true, routedTo: deliveredTargetActorId },
          });
          if (ccRes.syncSeq > delivered.syncSeq) {
            delivered = { inboxSeq: delivered.inboxSeq, syncSeq: ccRes.syncSeq };
          }
        } catch {
          // Best-effort silent CC to coordinator; never fail an already-delivered primary reply.
        }
      }
    }
    if (scopedMessage.channel) {
      this.lastInboundChannel = scopedMessage.channel;
      if (isIssueReply && post.refId) {
        if (this.lastInboundChannelByIssue.has(post.refId)) {
          this.lastInboundChannelByIssue.delete(post.refId);
        } else if (this.lastInboundChannelByIssue.size >= 512) {
          const oldest = this.lastInboundChannelByIssue.keys().next().value;
          if (oldest !== undefined) this.lastInboundChannelByIssue.delete(oldest);
        }
        this.lastInboundChannelByIssue.set(post.refId, scopedMessage.channel);
      }
    }
    return delivered;
  }

  async sendOutbound(message: ImOutboundMessage): Promise<ImDeliveryReceipt> {
    const requestedConnectorInstance = message.connectorInstanceId?.trim() || this.connectorScope?.instanceId;
    if (this.connectorScope && requestedConnectorInstance !== this.connectorScope.instanceId) {
      return {
        ok: false,
        channel: message.channel,
        deliveredAt: Date.now(),
        error: {
          code: 'CONNECTOR_SCOPE_MISMATCH',
          message: 'Outbound message connector scope does not match this instance',
          retryable: false,
        },
      };
    }
    const adapter = this.adapters.get(message.channel);
    if (!adapter) {
      return {
        ok: false,
        channel: message.channel,
        deliveredAt: Date.now(),
        error: {
          code: 'ADAPTER_NOT_FOUND',
          message: `No IM adapter registered for channel: ${message.channel}`,
          retryable: false,
        },
      };
    }
    return adapter.send(
      requestedConnectorInstance && !message.connectorInstanceId
        ? { ...message, connectorInstanceId: requestedConnectorInstance }
        : message,
    );
  }

  healthAll(): ImAdapterHealth[] {
    return [...this.adapters.values()].map((a) => a.health());
  }
}
