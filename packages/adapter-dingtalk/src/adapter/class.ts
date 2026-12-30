import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type {
  ChannelAdapter,
  ChannelConnectorScope,
  ChannelProbeResult,
  ImAdapterContext,
  ImAdapterHealth,
  ImAdapterPairingState,
  ImAttachment,
  ImDeliveryReceipt,
  ImInboundMessage,
  ImOutboundMessage,
  ImStateStore,
  PluginDedupStore,
} from '../../../gateway/src/index.ts';
import {
  MAX_MODEL_IMAGE_BASE64_BYTES,
  UploadSecurityError,
  findFencedCodeLines,
  isPortableAttachmentName,
  needsUploadNormalization,
  normalizeUploadImage,
  parseAttachmentDownloadUrl,
  readFileSafelyForUpload,
  renderScreenImage,
  resolveDefaultLocalDataDir,
  sniffImageMagicMime,
  timingSafeEqualStr,
} from '../../../platform/src/index.ts';
import { DingTalkApiClient, DingTalkApiError, type DingTalkSendResponse } from '../api-client.ts';
import {
  maskDingTalkOwnerId,
  prepareDingTalkPairing,
  readDingTalkPairingToken,
  type DingTalkPairingHandler,
} from '../pairing.ts';
import { runDingTalkStreamLoop } from '../stream-client.ts';
import {
  DEFAULT_DINGTALK_API_BASE,
  DEFAULT_DINGTALK_OAPI_BASE,
  DINGTALK_DEFAULT_REQUEST_TIMEOUT_MS,
  DINGTALK_MAX_INBOUND_MEDIA_BYTES,
  DINGTALK_MAX_MARKDOWN_CHARS,
  DINGTALK_MAX_OUTBOUND_MEDIA_BYTES,
  DINGTALK_TOPIC_ROBOT,
  type DingTalkAdapterConfig,
  type DingTalkBotMessagePayload,
  type DingTalkStreamFrame,
  type ResolvedDingTalkConfig,
} from '../types.ts';

import {
  buildPortableAttachmentNames,
  formatDingTalkDeliverableRefs,
  formatDingTalkInboundAttachment,
  appendInboundAttachmentsToText,
  isImageAttachment,
  normalizeSafeDeliverableRelPath,
  sniffMimeFromBytes,
  extensionForMime,
  extractDingTalkInboundMediaRefs,
  buildConsoleDeliverableUrl,
} from './media.ts';
import { extractDingTalkMessageText, splitDingTalkMarkdown, resolveDingTalkConfig, setBoundedMap, trimString, isRecord, ensureSafeAttachmentsDir } from './config.ts';

const MAX_INMEM_DEDUP = 2048;
const DEDUP_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_KNOWN_CONVERSATIONS = 512;
const WEBHOOK_EXPIRY_MARGIN_MS = 10_000;
const EXPLICIT_ISSUE_REF_RE = /\[\[(I\d+)\]\]/i;
const KNOWN_GROUP_IDS_KV_KEY = 'known_group_ids';
const LAST_DM_CONVERSATION_KV_KEY = 'last_dm_conversation_id';
const DM_STAFF_BY_CONVERSATION_KV_KEY = 'dm_staff_by_conversation';

interface DingTalkInboundMediaRef {
  readonly kind: 'image' | 'file' | 'audio';
  readonly downloadCode: string;
  readonly fileName?: string;
}
export class DingTalkAdapter implements ChannelAdapter {
  readonly channel = 'dingtalk';
  readonly displayName = 'DingTalk';
  connectorScope?: ChannelConnectorScope;

  private readonly config: ResolvedDingTalkConfig;
  private readonly apiClient: DingTalkApiClient;
  private readonly usesPairing: boolean;
  private stateStore: ImStateStore | null;
  private dedupStore: PluginDedupStore | null;
  private readonly seenDedupKeys = new Set<string>();
  private readonly deliveredKeys = new Set<string>();
  private readonly knownGroupIds = new Set<string>();
  private readonly dmStaffByConversation = new Map<string, string>();
  private readonly webhooksByConversation = new Map<string, { url: string; expiresAt: number }>();

  private pairingHandler: DingTalkPairingHandler | null = null;
  private ctx: ImAdapterContext | null = null;
  private abortController: AbortController | null = null;
  private streamTask: Promise<void> | null = null;
  private started = false;
  private connected = false;
  private lastError: string | null = null;
  private lastEventAt: number | undefined = undefined;
  private lastDmConversationId: string | null = null;

  constructor(rawConfig: DingTalkAdapterConfig) {
    this.config = resolveDingTalkConfig(rawConfig);
    this.connectorScope = this.config.connectorScope;
    this.apiClient = new DingTalkApiClient(this.config);
    this.stateStore = this.config.stateStore ?? null;
    this.dedupStore =
      this.config.dedup ??
      (this.stateStore && !this.stateStore.isClosed()
        ? this.stateStore.createPluginStoreScope('dingtalk').dedup
        : null);
    this.usesPairing = !this.config.ownerStaffId;
    this.restorePersistedRoutingState(this.stateStore);
  }

  attachStateStore(store: ImStateStore): void {
    this.stateStore = store;
    if (!this.dedupStore) {
      this.dedupStore = store.createPluginStoreScope('dingtalk').dedup;
    }
    this.restorePersistedRoutingState(store);
  }

  private activeStore(store: ImStateStore | null = this.stateStore): ImStateStore | null {
    return store && !store.isClosed() ? store : null;
  }

  private restorePersistedRoutingState(store: ImStateStore | null): void {
    const active = this.activeStore(store);
    if (!active || typeof active.getPluginKv !== 'function') return;
    const now = this.config.now();
    const savedGroups = active.getPluginKv<unknown>(this.channel, KNOWN_GROUP_IDS_KV_KEY, now);
    if (Array.isArray(savedGroups)) {
      for (const raw of savedGroups) {
        if (typeof raw === 'string' && raw.trim()) {
          const groupId = raw.trim();
          this.knownGroupIds.add(groupId);
          this.dmStaffByConversation.delete(groupId);
        }
      }
    }
    if (this.lastDmConversationId && this.knownGroupIds.has(this.lastDmConversationId)) {
      this.lastDmConversationId = null;
    }
    const savedDmStaff = active.getPluginKv<unknown>(this.channel, DM_STAFF_BY_CONVERSATION_KV_KEY, now);
    if (isRecord(savedDmStaff)) {
      for (const [convId, staffId] of Object.entries(savedDmStaff)) {
        const cleanConv = convId.trim();
        const cleanStaff = typeof staffId === 'string' ? staffId.trim() : '';
        if (cleanConv && cleanStaff && !this.knownGroupIds.has(cleanConv)) {
          setBoundedMap(this.dmStaffByConversation, cleanConv, cleanStaff, MAX_KNOWN_CONVERSATIONS);
        }
      }
    }
    if (!this.usesPairing && !this.lastDmConversationId) {
      const savedDm = active.getPluginKv<unknown>(this.channel, LAST_DM_CONVERSATION_KV_KEY, now);
      if (typeof savedDm === 'string' && savedDm.trim() && !this.knownGroupIds.has(savedDm.trim())) {
        this.lastDmConversationId = savedDm.trim();
      }
    }
  }

  private recordGroupConversationId(conversationId: string): void {
    const trimmed = conversationId.trim();
    if (!trimmed) return;
    const hadDmStaff = this.dmStaffByConversation.delete(trimmed);
    const clearedLastDm = this.lastDmConversationId === trimmed;
    if (clearedLastDm) {
      this.lastDmConversationId = null;
    }
    const alreadyKnown = this.knownGroupIds.has(trimmed);
    if (!alreadyKnown) {
      if (this.knownGroupIds.size >= MAX_KNOWN_CONVERSATIONS) {
        const oldest = this.knownGroupIds.values().next().value;
        if (oldest !== undefined) this.knownGroupIds.delete(oldest);
      }
      this.knownGroupIds.add(trimmed);
    }
    const store = this.activeStore();
    if (store && typeof store.setPluginKv === 'function') {
      const now = this.config.now();
      if (!alreadyKnown) {
        store.setPluginKv(this.channel, KNOWN_GROUP_IDS_KV_KEY, [...this.knownGroupIds], undefined, now);
      }
      if (hadDmStaff) {
        store.setPluginKv(
          this.channel,
          DM_STAFF_BY_CONVERSATION_KV_KEY,
          Object.fromEntries(this.dmStaffByConversation.entries()),
          undefined,
          now,
        );
      }
      if (clearedLastDm && !this.usesPairing) {
        store.setPluginKv(this.channel, LAST_DM_CONVERSATION_KV_KEY, null, undefined, now);
      }
    }
  }

  private recordDmConversation(conversationId: string, staffId?: string): void {
    const trimmed = conversationId.trim();
    if (!trimmed || this.knownGroupIds.has(trimmed)) return;
    this.lastDmConversationId = trimmed;
    const cleanStaff = staffId?.trim() || '';
    if (cleanStaff) {
      setBoundedMap(this.dmStaffByConversation, trimmed, cleanStaff, MAX_KNOWN_CONVERSATIONS);
    }
    const store = this.activeStore();
    if (store && typeof store.setPluginKv === 'function') {
      const now = this.config.now();
      if (!this.usesPairing) {
        store.setPluginKv(this.channel, LAST_DM_CONVERSATION_KV_KEY, trimmed, undefined, now);
      }
      if (cleanStaff) {
        store.setPluginKv(
          this.channel,
          DM_STAFF_BY_CONVERSATION_KV_KEY,
          Object.fromEntries(this.dmStaffByConversation.entries()),
          undefined,
          now,
        );
      }
    }
  }

  onWorkspaceEpochChange(_dbEpoch: string): void {
    this.deliveredKeys.clear();
  }

  private hasDeliveredKey(key: string): boolean {
    if (!key) return false;
    if (this.stateStore && !this.stateStore.isClosed()) {
      return this.stateStore.hasDeliveryKey(this.channel, key);
    }
    return this.deliveredKeys.has(key);
  }

  private recordDeliveredKey(key: string, nowMs: number): void {
    if (!key) return;
    if (this.stateStore && !this.stateStore.isClosed()) {
      this.stateStore.recordDeliveryKey(this.channel, key, nowMs);
      return;
    }
    if (this.deliveredKeys.size >= MAX_INMEM_DEDUP) {
      const oldest = this.deliveredKeys.values().next().value;
      if (oldest !== undefined) this.deliveredKeys.delete(oldest);
    }
    this.deliveredKeys.add(key);
  }

  private reserveDedupKeys(keys: readonly string[]): boolean {
    const clean = [...new Set(keys.filter(Boolean))];
    if (clean.length === 0) return true;
    if (this.dedupStore) {
      const nowMs = this.config.now();
      return this.dedupStore.reserveDedup(clean, nowMs, DEDUP_TTL_MS);
    }
    for (const k of clean) {
      if (this.seenDedupKeys.has(k)) return false;
    }
    for (const k of clean) {
      if (this.seenDedupKeys.size >= MAX_INMEM_DEDUP) {
        const oldest = this.seenDedupKeys.values().next().value;
        if (oldest !== undefined) this.seenDedupKeys.delete(oldest);
      }
      this.seenDedupKeys.add(k);
    }
    return true;
  }

  private commitDedupKeys(keys: readonly string[], meta?: { inboxSeq?: number; syncSeq?: number }): void {
    const clean = [...new Set(keys.filter(Boolean))];
    if (clean.length === 0) return;
    if (this.dedupStore) {
      this.dedupStore.commitDedup(clean, this.config.now(), DEDUP_TTL_MS, undefined, meta);
    }
  }

  private releaseDedupKeys(keys: readonly string[]): void {
    const clean = [...new Set(keys.filter(Boolean))];
    if (clean.length === 0) return;
    if (this.dedupStore) {
      this.dedupStore.releaseDedup(clean);
      return;
    }
    for (const k of clean) {
      this.seenDedupKeys.delete(k);
    }
  }

  private resolveAttachmentsDir(): string {
    if (this.config.attachmentsDir) return path.resolve(this.config.attachmentsDir);
    if (this.config.dataDir) return path.join(path.resolve(this.config.dataDir), 'attachments');
    return path.join(resolveDefaultLocalDataDir(), 'attachments');
  }

  private resolveAllowedUploadRoots(): readonly string[] | undefined {
    const roots = [
      ...this.config.uploadRoots,
      ...(this.config.getWorkFileRoots?.() ?? []),
      ...(this.config.attachmentsDir ? [this.config.attachmentsDir] : []),
      ...(this.config.dataDir ? [path.join(this.config.dataDir, 'attachments')] : []),
    ]
      .map((r) => trimString(r))
      .filter((r) => r.length > 0);
    return roots.length > 0 ? [...new Set(roots)] : undefined;
  }

  private async downloadInboundMedia(
    msgId: string,
    refs: readonly DingTalkInboundMediaRef[],
  ): Promise<ImAttachment[]> {
    if (refs.length === 0) return [];
    const attachments: ImAttachment[] = [];
    let realDir: string | null = null;
    for (let i = 0; i < refs.length; i += 1) {
      const ref = refs[i]!;
      try {
        const downloaded = await this.apiClient.downloadMessageFile(ref.downloadCode, {
          maxBytes: this.config.maxInboundMediaBytes,
        });
        if (!realDir) {
          realDir = ensureSafeAttachmentsDir(this.resolveAttachmentsDir());
        }
        let finalBytes = downloaded.bytes;
        let mimeType = sniffMimeFromBytes(finalBytes, downloaded.contentType, ref.kind, ref.fileName);
        let sha256 = createHash('sha256').update(finalBytes).digest('hex');
        let effectiveKind: 'image' | 'file' | 'audio' = ref.kind;
        let transcoded = false;

        // Pre-compress HEIC/HEIF camera photos and oversize inbound images
        // (>5MB base64 payload budget or >2048px dimensions) cleanly for native
        // multimodal channels, falling back safely to original bytes on error.
        const isHeifImage = mimeType === 'image/heic' || mimeType === 'image/heif';
        const isOversizeBytes =
          ref.kind === 'image' && 4 * Math.ceil(finalBytes.byteLength / 3) > MAX_MODEL_IMAGE_BASE64_BYTES;
        const needsDimOrFormatNorm =
          ref.kind === 'image' && finalBytes.byteLength >= 24 && needsUploadNormalization(finalBytes, mimeType);
        if (isHeifImage || isOversizeBytes || needsDimOrFormatNorm) {
          try {
            const rendered =
              !isHeifImage && (mimeType === 'image/png' || mimeType === 'image/jpeg' || mimeType === 'image/webp')
                ? (await renderScreenImage(finalBytes, mimeType, 'screen-v2', sha256).catch(() => null)) ??
                  (await normalizeUploadImage(finalBytes).catch(() => null))
                : await normalizeUploadImage(finalBytes).catch(() => null);
            if (rendered?.data) {
              const outBytes = Buffer.from(rendered.data, 'base64');
              const fitsModelBudget = 4 * Math.ceil(outBytes.length / 3) <= MAX_MODEL_IMAGE_BASE64_BYTES;
              const shouldAccept =
                outBytes.length > 0 &&
                (isHeifImage ||
                  (fitsModelBudget && (isOversizeBytes ? outBytes.length < finalBytes.byteLength : true)));
              if (shouldAccept) {
                finalBytes = outBytes;
                sha256 = createHash('sha256').update(outBytes).digest('hex');
                mimeType = rendered.mimeType;
                effectiveKind = 'image';
                transcoded = true;
              }
            }
          } catch {
            // Safe fallback: preserve original downloaded bytes intact.
          }
        }

        const ext = extensionForMime(mimeType);
        const { displayName, diskName } = buildPortableAttachmentNames({
          msgId,
          index: i,
          fileName: ref.fileName,
          ext,
          kind: effectiveKind,
          sha256,
          forceExt: transcoded,
        });
        const finalPath = path.join(realDir ?? this.resolveAttachmentsDir(), diskName);
        if (path.dirname(finalPath) !== realDir || !isPortableAttachmentName(diskName)) {
          throw new Error(`Invalid DingTalk attachment target name: ${diskName}`);
        }
        try {
          const existingStat = fs.lstatSync(finalPath);
          if (existingStat.isSymbolicLink() || !existingStat.isFile()) {
            throw new Error(`Refusing to overwrite symlink or non-regular attachment: ${diskName}`);
          }
        } catch (statErr) {
          if ((statErr as NodeJS.ErrnoException)?.code !== 'ENOENT') throw statErr;
        }
        const tmpPath = path.join(realDir, `.tmp_${i + 1}_${sha256.slice(0, 10)}_${randomBytes(4).toString('hex')}.tmp`);
        try {
          await fsp.writeFile(tmpPath, finalBytes, { mode: 0o600, flag: 'wx' });
          await fsp.rename(tmpPath, finalPath);
        } catch (writeErr) {
          await fsp.unlink(tmpPath).catch(() => {});
          throw writeErr;
        }
        attachments.push({
          kind: effectiveKind,
          type: effectiveKind,
          name: displayName,
          mime: mimeType,
          mimeType,
          localPath: finalPath,
          ...(effectiveKind !== 'image'
            ? { url: `/api/attachments/${encodeURIComponent(diskName)}?download=${sha256}` }
            : {}),
          sizeBytes: finalBytes.byteLength,
          sha256,
        });
      } catch (err: unknown) {
        this.config.log?.('warn', 'dingtalk.inbound.media_download_failed', {
          msgId,
          kind: ref.kind,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    return attachments;
  }

  async start(ctx: ImAdapterContext): Promise<void> {
    if (this.started) return;
    if (ctx.connectorScope && !this.connectorScope) {
      this.connectorScope = ctx.connectorScope;
    }
    this.ctx = ctx;

    if (this.usesPairing) {
      const dbPath = this.config.stateDbPath;
      this.pairingHandler = prepareDingTalkPairing(this.config, dbPath, (staffId, conversationId) => {
        this.lastDmConversationId = conversationId;
        setBoundedMap(this.dmStaffByConversation, conversationId, staffId, MAX_KNOWN_CONVERSATIONS);
      });
    }

    this.started = true;
    this.lastError = null;
    const ac = new AbortController();
    this.abortController = ac;

    this.streamTask = runDingTalkStreamLoop(
      {
        config: this.config,
        apiClient: this.apiClient,
        onCallback: (frame) => this.handleStreamCallback(frame),
        onStatus: ({ connected, error }) => {
          this.connected = connected;
          this.lastError = error;
          if (connected) {
            this.lastEventAt = this.config.now();
          }
        },
      },
      ac.signal,
    ).catch((err: unknown) => {
      this.connected = false;
      this.lastError = err instanceof Error ? err.message : String(err);
    });
  }

  async stop(): Promise<void> {
    this.started = false;
    this.connected = false;
    const ac = this.abortController;
    this.abortController = null;
    ac?.abort();
    const task = this.streamTask;
    this.streamTask = null;
    if (task) {
      await task.catch(() => {});
    }
    this.ctx = null;
  }

  async reload(ctx: ImAdapterContext): Promise<void> {
    await this.stop();
    await this.start(ctx);
  }

  health(): ImAdapterHealth {
    if (!this.started) {
      return { channel: this.channel, status: 'stopped', detail: 'DingTalk Stream adapter stopped' };
    }
    if (this.connected && !this.lastError) {
      return {
        channel: this.channel,
        status: 'ready',
        detail: 'DingTalk Stream WebSocket connected',
        ...(this.lastEventAt !== undefined ? { lastEventAt: this.lastEventAt } : {}),
      };
    }
    return {
      channel: this.channel,
      status: 'degraded',
      detail: this.lastError ?? 'Connecting to DingTalk Stream...',
      ...(this.lastEventAt !== undefined ? { lastEventAt: this.lastEventAt } : {}),
    };
  }

  healthSnapshot(): ImAdapterHealth {
    return this.health();
  }

  async testProbe(): Promise<ChannelProbeResult> {
    return this.apiClient.probeCredentials(this.config.requestTimeoutMs);
  }

  getPairingState(): ImAdapterPairingState {
    if (!this.usesPairing) {
      return {
        required: false,
        paired: true,
        ...(this.config.ownerStaffId ? { ownerHint: maskDingTalkOwnerId(this.config.ownerStaffId) } : {}),
      };
    }
    if (this.config.ownerStaffId) {
      return {
        required: true,
        paired: true,
        ownerHint: maskDingTalkOwnerId(this.config.ownerStaffId),
      };
    }
    const token = readDingTalkPairingToken(this.config, this.config.stateDbPath);
    return {
      required: true,
      paired: false,
      ...(token ? { command: `/pair ${token}` } : {}),
    };
  }

  getLastConversationId(): string | null {
    return this.lastDmConversationId;
  }

  getDefaultConversationId(): string | null {
    if (this.config.defaultConversationId) return this.config.defaultConversationId;
    if (this.lastDmConversationId) return this.lastDmConversationId;
    if (this.config.ownerStaffId) return `staff:${this.config.ownerStaffId}`;
    return null;
  }

  isKnownGroupConversationId(conversationId: string): boolean {
    return this.knownGroupIds.has(conversationId);
  }

  getConversationWaitError(
    conversationId: string | null,
  ): { code: string; message: string; retryable: true } | null {
    if (conversationId) return null;
    if (this.getDefaultConversationId()) return null;
    return {
      code: this.usesPairing ? 'OWNER_PAIRING_REQUIRED' : 'NO_TARGET_CONVERSATION',
      message: this.usesPairing
        ? 'Waiting for DingTalk Owner /pair DM before outbound delivery'
        : 'Waiting for first DingTalk conversation',
      retryable: true,
    };
  }

  async handleStreamCallback(frame: DingTalkStreamFrame): Promise<void> {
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
    if (!this.reserveDedupKeys(dedupKeys)) return;

    let committed = false;
    try {
      const conversationId = trimString(payload.conversationId);
      if (!conversationId) {
        this.commitDedupKeys(dedupKeys);
        committed = true;
        return;
      }

      const isGroup = trimString(payload.conversationType) === '2';
      const senderStaffId = trimString(payload.senderStaffId);
      const senderId = senderStaffId || trimString(payload.senderId);
      if (!senderId) {
        this.commitDedupKeys(dedupKeys);
        committed = true;
        return;
      }

      const senderName = trimString(payload.senderNick) || senderId;
      const rawText = extractDingTalkMessageText(payload);
      const mediaRefs = extractDingTalkInboundMediaRefs(payload);
      if (!rawText && mediaRefs.length === 0) {
        this.commitDedupKeys(dedupKeys);
        committed = true;
        return;
      }

      this.lastEventAt = this.config.now();

      const sessionWebhook = trimString(payload.sessionWebhook);
      const webhookExpiry =
        typeof payload.sessionWebhookExpiredTime === 'number' && Number.isFinite(payload.sessionWebhookExpiredTime)
          ? payload.sessionWebhookExpiredTime
          : this.config.now() + 15 * 60_000;
      if (sessionWebhook) {
        setBoundedMap(
          this.webhooksByConversation,
          conversationId,
          { url: sessionWebhook, expiresAt: webhookExpiry },
          MAX_KNOWN_CONVERSATIONS,
        );
      }

      if (isGroup) {
        this.recordGroupConversationId(conversationId);
        // Group messages must mention the bot and come from the bound Owner.
        if (payload.isInAtList === false) {
          this.commitDedupKeys(dedupKeys);
          committed = true;
          return;
        }
        if (!this.config.ownerStaffId || !timingSafeEqualStr(senderId, this.config.ownerStaffId)) {
          this.commitDedupKeys(dedupKeys);
          committed = true;
          return;
        }
      } else {
        // Direct message: run single-Owner pairing gate when pairing is enabled.
        if (this.pairingHandler) {
          const pairingReply = this.pairingHandler(senderId, conversationId, rawText);
          if (pairingReply !== null) {
            if (pairingReply.length > 0) {
              await this.replyPairingMessage(conversationId, senderStaffId || senderId, sessionWebhook, pairingReply);
            }
            this.commitDedupKeys(dedupKeys);
            committed = true;
            return;
          }
        }
        if (this.config.ownerStaffId && !timingSafeEqualStr(senderId, this.config.ownerStaffId)) {
          this.commitDedupKeys(dedupKeys);
          committed = true;
          return;
        }
        this.recordDmConversation(conversationId, senderStaffId);
      }

      const activeCtx = this.ctx;
      if (!activeCtx) {
        this.releaseDedupKeys(dedupKeys);
        return;
      }

      const attachments = await this.downloadInboundMedia(msgId, mediaRefs);
      const text = appendInboundAttachmentsToText(rawText, attachments);

      const explicitIssueMatch = EXPLICIT_ISSUE_REF_RE.exec(text);
      const explicitIssueId = explicitIssueMatch ? explicitIssueMatch[1]!.toUpperCase() : null;

      const inbound: ImInboundMessage = {
        channel: this.channel,
        externalMessageId: msgId,
        conversationId,
        senderId,
        senderName,
        text,
        ...(attachments.length > 0 ? { attachments } : {}),
        receivedAt: this.config.now(),
        ...(typeof payload.createAt === 'number' && Number.isFinite(payload.createAt) && payload.createAt > 0
          ? { sourceCreatedAt: Math.floor(payload.createAt) }
          : {}),
        ...(explicitIssueId
          ? {
              routeHint: {
                targetActorId: 'root',
                issueId: explicitIssueId,
                readUrgency: 'now',
              },
            }
          : {}),
        ...(this.connectorScope ? { connectorInstanceId: this.connectorScope.instanceId } : {}),
        channelMeta: {
          conversationType: isGroup ? 'group' : 'dm',
          ...(senderStaffId ? { senderStaffId } : {}),
          ...(payload.robotCode ? { robotCode: payload.robotCode } : {}),
        },
      };

      const res = await activeCtx.onInbound(inbound);
      this.commitDedupKeys(dedupKeys, { inboxSeq: res?.inboxSeq, syncSeq: res?.syncSeq });
      committed = true;
    } catch (err: unknown) {
      if (!committed) {
        this.releaseDedupKeys(dedupKeys);
      }
      throw err;
    }
  }

  private async replyPairingMessage(
    conversationId: string,
    staffId: string,
    sessionWebhook: string,
    text: string,
  ): Promise<void> {
    try {
      if (sessionWebhook) {
        await this.apiClient.sendSessionWebhook(sessionWebhook, text, { preferPlainText: true });
        return;
      }
      if (staffId) {
        await this.apiClient.sendDirectMessage(staffId, text, { preferPlainText: true });
      }
    } catch (err: unknown) {
      this.config.log?.('warn', 'dingtalk.pairing.reply_failed', {
        conversationId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private async deliverChunk(params: {
    readonly conversationId: string;
    readonly chunk: string;
    readonly isGroup: boolean;
    readonly mappedStaff: string;
    readonly cachedWebhook?: { readonly url: string; readonly expiresAt: number };
    readonly preferSessionWebhook: boolean;
  }): Promise<DingTalkSendResponse | null> {
    const { conversationId, chunk, isGroup, mappedStaff, cachedWebhook, preferSessionWebhook } = params;
    const sendViaOpenApi = async (): Promise<DingTalkSendResponse | null> => {
      if (isGroup) return this.apiClient.sendGroupMessage(conversationId, chunk);
      if (mappedStaff) return this.apiClient.sendDirectMessage(mappedStaff, chunk);
      return null;
    };

    if (preferSessionWebhook && cachedWebhook) {
      try {
        return await this.apiClient.sendSessionWebhook(cachedWebhook.url, chunk);
      } catch (err: unknown) {
        if (!isGroup && !mappedStaff) throw err;
        this.config.log?.('warn', 'dingtalk.outbound.session_webhook_fallback', {
          conversationId,
          error: err instanceof Error ? err.message : String(err),
        });
        const fallback = await sendViaOpenApi();
        if (fallback) return fallback;
        throw err;
      }
    }

    if (isGroup || mappedStaff) {
      try {
        const res = await sendViaOpenApi();
        if (res) return res;
      } catch (err: unknown) {
        if (!cachedWebhook) throw err;
        this.config.log?.('warn', 'dingtalk.outbound.openapi_fallback_webhook', {
          conversationId,
          error: err instanceof Error ? err.message : String(err),
        });
        return this.apiClient.sendSessionWebhook(cachedWebhook.url, chunk);
      }
    }

    if (cachedWebhook) {
      return this.apiClient.sendSessionWebhook(cachedWebhook.url, chunk);
    }
    return null;
  }

  private async deliverAttachment(params: {
    readonly conversationId: string;
    readonly attachment: ImAttachment;
    readonly isGroup: boolean;
    readonly mappedStaff: string;
    readonly cachedWebhook?: { readonly url: string; readonly expiresAt: number };
  }): Promise<DingTalkSendResponse | null> {
    const { conversationId, attachment, isGroup, mappedStaff, cachedWebhook } = params;
    const isLink = attachment.kind === 'link' || attachment.type === 'link';
    if (isLink && attachment.url) {
      const label = (attachment.name || attachment.url).replace(/([[\]])/g, '\\$1');
      return this.deliverChunk({
        conversationId,
        chunk: `[${label}](${attachment.url})`,
        isGroup,
        mappedStaff,
        cachedWebhook,
        preferSessionWebhook: false,
      });
    }

    const isImg = isImageAttachment(attachment);
    const isAudio = attachment.kind === 'audio' || attachment.type === 'audio';
    let mediaId = trimString(attachment.fileKey);
    let fileName = trimString(attachment.name) || (attachment.localPath ? path.basename(attachment.localPath) : 'attachment');

    if (!mediaId) {
      const localPath = trimString(attachment.localPath);
      if (!localPath) {
        throw new DingTalkApiError('DingTalk outbound attachment requires localPath or fileKey', {
          code: 'DINGTALK_MEDIA_INVALID',
          retryable: false,
        });
      }
      const allowRoots = this.resolveAllowedUploadRoots();
      let buf: Buffer;
      let resolvedPath: string;
      try {
        const read = readFileSafelyForUpload(localPath, {
          maxBytes: this.config.maxOutboundMediaBytes,
          ...(allowRoots ? { allowRoots } : {}),
        });
        buf = read.buffer;
        resolvedPath = read.realPath;
      } catch (err: unknown) {
        if (err instanceof UploadSecurityError) {
          throw new DingTalkApiError(err.message, {
            code: `DINGTALK_MEDIA_${err.code}`,
            retryable: false,
          });
        }
        throw new DingTalkApiError(err instanceof Error ? err.message : String(err), {
          code: 'DINGTALK_MEDIA_READ_FAILED',
          retryable: false,
        });
      }
      if (buf.byteLength <= 0) {
        throw new DingTalkApiError(`DingTalk outbound attachment is empty: ${fileName}`, {
          code: 'DINGTALK_MEDIA_EMPTY',
          retryable: false,
        });
      }
      if (!trimString(attachment.name)) {
        fileName = path.basename(resolvedPath);
      }
      const mimeType = sniffMimeFromBytes(buf, attachment.mimeType ?? attachment.mime ?? null, isImg ? 'image' : isAudio ? 'audio' : 'file', fileName);
      mediaId = await this.apiClient.uploadMedia({
        type: isImg ? 'image' : isAudio ? 'voice' : 'file',
        data: buf,
        fileName,
        mimeType,
      });
    }

    const msgKey = isImg ? 'sampleImageMsg' : 'sampleFile';
    const rawExt = path.extname(fileName).replace(/^\./, '').toLowerCase() || 'file';
    const msgParam = isImg
      ? JSON.stringify({ photoURL: mediaId })
      : JSON.stringify({ mediaId, fileName, fileType: rawExt });

    if (isGroup) {
      return this.apiClient.sendGroupRobotMessage(conversationId, msgKey, msgParam);
    }
    if (mappedStaff) {
      return this.apiClient.sendDirectRobotMessage(mappedStaff, msgKey, msgParam);
    }
    if (cachedWebhook) {
      const fallbackText = isImg ? `[图片: ${fileName}]` : `[文件: ${fileName}]`;
      return this.apiClient.sendSessionWebhook(cachedWebhook.url, fallbackText);
    }
    return null;
  }

  async send(message: ImOutboundMessage): Promise<ImDeliveryReceipt> {
    const requestedInstance = message.connectorInstanceId?.trim();
    if (this.connectorScope && requestedInstance && requestedInstance !== this.connectorScope.instanceId) {
      return {
        ok: false,
        channel: this.channel,
        deliveredAt: this.config.now(),
        error: {
          code: 'CONNECTOR_SCOPE_MISMATCH',
          message: 'Outbound message connector scope does not match this instance',
          retryable: false,
        },
      };
    }

    const conversationId = trimString(message.conversationId) || this.getDefaultConversationId() || '';
    if (!conversationId) {
      return {
        ok: false,
        channel: this.channel,
        deliveredAt: this.config.now(),
        error: {
          code: this.usesPairing ? 'OWNER_PAIRING_REQUIRED' : 'NO_TARGET_CONVERSATION',
          message: 'No DingTalk target conversation available',
          retryable: true,
        },
      };
    }

    const formattedText = formatDingTalkDeliverableRefs(message.text, this.config.consoleBaseUrl);
    const chunks = splitDingTalkMarkdown(formattedText);
    const attachments = Array.isArray(message.attachments) ? message.attachments : [];
    if (chunks.length === 0 && attachments.length === 0) {
      return {
        ok: true,
        channel: this.channel,
        deliveredAt: this.config.now(),
      };
    }

    const isGroup = this.knownGroupIds.has(conversationId);
    const explicitStaff = conversationId.startsWith('staff:') ? conversationId.slice('staff:'.length).trim() : '';
    const mappedStaff = explicitStaff || this.dmStaffByConversation.get(conversationId) || this.config.ownerStaffId || '';
    const cachedWebhook = this.webhooksByConversation.get(conversationId);
    const freshWebhook =
      cachedWebhook && cachedWebhook.expiresAt > this.config.now() + WEBHOOK_EXPIRY_MARGIN_MS
        ? cachedWebhook
        : undefined;
    const preferSessionWebhook = Boolean(trimString(message.replyToExternalId));
    const baseIdempotencyKey = trimString(message.idempotencyKey);

    let lastQueryKey: string | undefined;
    try {
      for (let i = 0; i < chunks.length; i += 1) {
        const chunk = chunks[i]!;
        const chunkKey = baseIdempotencyKey
          ? chunks.length === 1 && attachments.length === 0
            ? baseIdempotencyKey
            : `${baseIdempotencyKey}:p${i + 1}/${chunks.length}`
          : '';
        if (chunkKey && this.hasDeliveredKey(chunkKey)) {
          continue;
        }
        const res = await this.deliverChunk({
          conversationId,
          chunk,
          isGroup,
          mappedStaff,
          cachedWebhook: freshWebhook,
          preferSessionWebhook,
        });
        if (res === null) {
          return {
            ok: false,
            channel: this.channel,
            deliveredAt: this.config.now(),
            error: {
              code: 'NO_TARGET_STAFF_ID',
              message: 'No DingTalk staffId or active sessionWebhook available for direct delivery',
              retryable: true,
            },
          };
        }
        if (res.processQueryKey) lastQueryKey = res.processQueryKey;
        if (chunkKey) {
          this.recordDeliveredKey(chunkKey, this.config.now());
        }
      }

      for (let i = 0; i < attachments.length; i += 1) {
        const att = attachments[i]!;
        const attDigest = createHash('sha256')
          .update(JSON.stringify([att.kind, att.name, att.localPath ?? '', att.fileKey ?? '', att.url ?? '']))
          .digest('hex')
          .slice(0, 16);
        const attKey = baseIdempotencyKey ? `${baseIdempotencyKey}:att:${i}:${attDigest}` : '';
        if (attKey && this.hasDeliveredKey(attKey)) {
          continue;
        }
        const res = await this.deliverAttachment({
          conversationId,
          attachment: att,
          isGroup,
          mappedStaff,
          cachedWebhook: freshWebhook,
        });
        if (res === null) {
          return {
            ok: false,
            channel: this.channel,
            deliveredAt: this.config.now(),
            error: {
              code: 'NO_TARGET_STAFF_ID',
              message: 'No DingTalk staffId or active sessionWebhook available for attachment delivery',
              retryable: true,
            },
          };
        }
        if (res.processQueryKey) lastQueryKey = res.processQueryKey;
        if (attKey) {
          this.recordDeliveredKey(attKey, this.config.now());
        }
      }

      return {
        ok: true,
        channel: this.channel,
        ...(lastQueryKey ? { externalMessageId: lastQueryKey } : {}),
        deliveredAt: this.config.now(),
      };
    } catch (err: unknown) {
      const apiErr = err instanceof DingTalkApiError ? err : null;
      return {
        ok: false,
        channel: this.channel,
        deliveredAt: this.config.now(),
        error: {
          code: apiErr?.code ?? (apiErr?.httpStatus ? `HTTP_${apiErr.httpStatus}` : 'DINGTALK_SEND_FAILED'),
          message: err instanceof Error ? err.message : String(err),
          retryable: apiErr ? apiErr.retryable : true,
        },
      };
    }
  }
}
