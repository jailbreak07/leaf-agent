import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { GatewayRoStore, ImStateStore } from '../../../gateway/src/index.ts';
import { inferFeishuReceiveIdType } from '../api-client.ts';
import { normalizeFeishuIssueId } from '../issue-routing.ts';
import type { FeishuAdapterConfig, ResolvedFeishuConfig } from '../types.ts';
import type { EventDeduplicator } from '../webhook.ts';

const MSG_INBOX_SEQ_KV_PREFIX = 'msg_inbox_seq:';
const MSG_INBOX_SEQ_TTL_MS = 30 * 24 * 60 * 60 * 1_000;
const PRIMARY_DELIVERED_KV_PREFIX = 'inbox_primary_delivered:';
const PRIMARY_DELIVERED_TTL_MS = 30 * 24 * 60 * 60 * 1_000;
const MAX_DELIVERED_INBOX_SEQS = 10_000;

type ImStateStoreCtor = new (dbPath?: string | null) => ImStateStore;
let cachedImStateStoreCtor: ImStateStoreCtor | null = null;

function findSiblingGatewayEntry(selfPath: string): string | null {
  const suffix = selfPath.endsWith('.js')
    ? ['gateway', 'dist', 'index.js']
    : selfPath.endsWith('.ts')
      ? ['gateway', 'src', 'index.ts']
      : null;
  if (!suffix) return null;
  let dir = path.dirname(selfPath);
  for (let depth = 0; depth < 5; depth += 1) {
    const candidate = path.resolve(dir, ...suffix);
    if (fs.existsSync(candidate)) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

/**
 * Lazily resolves `ImStateStore` only when a caller asks `FeishuAdapter` to open
 * its own SQLite state DB via `config.stateDbPath` (injected `stateStore` callers
 * and pure module imports avoid loading `@leaf/gateway`, `@leaf/kernel`, `@leaf/store`,
 * and `node:sqlite`).
 */
export function loadImStateStoreCtor(): ImStateStoreCtor {
  if (cachedImStateStoreCtor) return cachedImStateStoreCtor;
  const req = createRequire(import.meta.url);
  const selfPath = fileURLToPath(import.meta.url);
  const siblingGatewayPath = findSiblingGatewayEntry(selfPath);
  const gatewayMod = (
    siblingGatewayPath ? req(siblingGatewayPath) : req('@leaf/gateway')
  ) as { ImStateStore?: ImStateStoreCtor };
  if (typeof gatewayMod.ImStateStore !== 'function') {
    throw new Error('ImStateStore export is unavailable from @leaf/gateway');
  }
  cachedImStateStoreCtor = gatewayMod.ImStateStore;
  return cachedImStateStoreCtor;
}

export function addBoundedSetEntry(set: Set<string>, value: string, maxSize: number): void {
  if (set.size >= maxSize && !set.has(value)) {
    const oldest = set.values().next().value;
    if (oldest !== undefined) set.delete(oldest);
  }
  set.add(value);
}

export function setBoundedMapEntry<V>(map: Map<string, V>, key: string, value: V, maxSize: number): void {
  if (map.has(key)) {
    map.delete(key);
  } else if (map.size >= maxSize) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

export class FeishuAdapterState {
  readonly channel: 'feishu';
  readonly config: ResolvedFeishuConfig;
  readonly usesPairing: boolean;

  stateStore: ImStateStore | null = null;
  ownsStateStore = false;
  readonly ownDbPath?: string;

  roStore: GatewayRoStore | null = null;
  activeDbEpoch = '';
  syncCursor = 0;

  lastConversationId: string | null = null;
  readonly knownGroupChatIds = new Set<string>();
  readonly knownP2pChatIds = new Set<string>();

  readonly messageIssueMap = new Map<string, string>();
  readonly messageInboxSeqMap = new Map<string, number>();
  readonly deliveredInboxSeqs = new Set<number>();
  readonly primaryPartDeliveredInboxSeqs = new Set<number>();
  readonly inFlightInboxSeqDeliveries = new Map<number, Promise<void>>();

  readonly notifiedUserIssues = new Set<string>();
  readonly notifiedSubkeysByIssue = new Map<string, Set<string>>();

  readonly hasExplicitInitialStartTime: boolean;
  inboundStartTimeSec: number;
  inboundCursorAdvanced = false;

  constructor(
    channel: 'feishu',
    rawConfig: FeishuAdapterConfig,
    config: ResolvedFeishuConfig,
    usesPairing: boolean,
  ) {
    this.channel = channel;
    this.config = config;
    this.usesPairing = usesPairing;
    if (rawConfig.stateStore) {
      this.stateStore = rawConfig.stateStore;
      this.ownsStateStore = false;
    } else if (rawConfig.stateDbPath) {
      const StateStore = loadImStateStoreCtor();
      this.stateStore = new StateStore(rawConfig.stateDbPath);
      this.ownDbPath = this.stateStore.dbPath;
      this.ownsStateStore = true;
    }
    this.restorePersistedRoutingState(this.stateStore);
    this.hasExplicitInitialStartTime =
      rawConfig.inboundInitialStartTimeSec !== undefined &&
      Number.isFinite(rawConfig.inboundInitialStartTimeSec);
    if (this.hasExplicitInitialStartTime) {
      this.inboundStartTimeSec = Math.max(0, Math.floor(rawConfig.inboundInitialStartTimeSec!));
    } else {
      const persisted = this.readPersistedInboundStartTimeSec(this.stateStore);
      this.inboundStartTimeSec = persisted ?? Math.floor(this.config.now() / 1000);
    }
  }

  activeStore(store: ImStateStore | null = this.stateStore): ImStateStore | null {
    return store && !store.isClosed() ? store : null;
  }

  ensureOwnStateStoreForWs(dedup: EventDeduplicator): void {
    if (this.config.inboundMode === 'ws' && !this.stateStore && this.ownDbPath) {
      const StateStore = loadImStateStoreCtor();
      this.attachStateStore(new StateStore(this.ownDbPath), dedup);
      this.ownsStateStore = true;
    }
  }

  closeOwnedStateStore(dedup: EventDeduplicator): void {
    if (this.ownsStateStore && this.stateStore) {
      this.stateStore.close();
      this.stateStore = null;
      this.ownsStateStore = false;
      dedup.attachStateStore(null);
    }
  }

  restorePersistedRoutingState(store: ImStateStore | null): void {
    const active = this.activeStore(store);
    if (!active || typeof active.getPluginKv !== 'function') return;
    const now = this.config.now();
    const savedGroups = active.getPluginKv<unknown>(this.channel, 'known_group_chat_ids', now);
    if (Array.isArray(savedGroups)) {
      for (const raw of savedGroups) {
        if (typeof raw === 'string' && raw.trim()) {
          const groupId = raw.trim();
          this.knownGroupChatIds.add(groupId);
          this.knownP2pChatIds.delete(groupId);
        }
      }
    }
    if (this.lastConversationId && this.knownGroupChatIds.has(this.lastConversationId)) {
      this.lastConversationId = null;
    }
    // A paired installation restores the DM from its per-app Owner binding.
    if (!this.usesPairing && !this.lastConversationId) {
      const savedP2p = active.getPluginKv<unknown>(this.channel, 'last_p2p_conversation_id', now);
      if (typeof savedP2p === 'string' && savedP2p.trim()) {
        const p2pId = savedP2p.trim();
        if (!this.knownGroupChatIds.has(p2pId)) {
          this.lastConversationId = p2pId;
          this.knownP2pChatIds.add(p2pId);
        }
      }
    }
  }

  recordP2pConversationId(conversationId: string): boolean {
    const trimmed = conversationId.trim();
    if (!trimmed || this.knownGroupChatIds.has(trimmed)) {
      // Fail-closed: a known group chat_id must never be downgraded to p2p or erased from knownGroupChatIds.
      return false;
    }
    addBoundedSetEntry(this.knownP2pChatIds, trimmed, 512);
    this.lastConversationId = trimmed;
    const store = this.activeStore();
    if (!this.usesPairing && store && typeof store.setPluginKv === 'function') {
      store.setPluginKv(this.channel, 'last_p2p_conversation_id', trimmed, undefined, this.config.now());
    }
    return true;
  }

  recordGroupChatId(chatId: string): void {
    const trimmed = chatId.trim();
    if (!trimmed) return;
    this.knownP2pChatIds.delete(trimmed);
    const clearedLast = this.lastConversationId === trimmed;
    if (clearedLast) this.lastConversationId = null;
    const alreadyKnown = this.knownGroupChatIds.has(trimmed);
    if (!alreadyKnown) addBoundedSetEntry(this.knownGroupChatIds, trimmed, 512);
    const store = this.activeStore();
    if (store && typeof store.setPluginKv === 'function') {
      const now = this.config.now();
      if (!alreadyKnown) {
        store.setPluginKv(this.channel, 'known_group_chat_ids', [...this.knownGroupChatIds], undefined, now);
      }
      if (clearedLast && !this.usesPairing) {
        store.setPluginKv(this.channel, 'last_p2p_conversation_id', null, undefined, now);
      }
    }
  }

  resolvePollChatId(): string | null {
    const def = this.config.defaultChatId?.trim() || '';
    if (def && inferFeishuReceiveIdType(def, this.config.defaultReceiveIdType) === 'chat_id') return def;
    const last = this.lastConversationId?.trim() || '';
    if (last && inferFeishuReceiveIdType(last, 'chat_id') === 'chat_id') return last;
    return null;
  }

  getInboundCursorKvKey(chatIdOverride?: string | null): string {
    const chatId = chatIdOverride ?? this.resolvePollChatId() ?? this.config.defaultChatId;
    return chatId ? `inbound_poll_start_time_sec:${chatId}` : 'inbound_poll_start_time_sec';
  }

  readPersistedInboundStartTimeSec(store: ImStateStore | null): number | null {
    const active = this.activeStore(store);
    if (!active || typeof active.getPluginKv !== 'function') return null;
    const raw = active.getPluginKv<unknown>(this.channel, this.getInboundCursorKvKey(), this.config.now());
    return typeof raw === 'number' && Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : null;
  }

  persistInboundStartTimeSec(sec: number): void {
    const store = this.activeStore();
    if (!store || typeof store.setPluginKv !== 'function') return;
    store.setPluginKv(
      this.channel,
      this.getInboundCursorKvKey(),
      Math.max(0, Math.floor(sec)),
      undefined,
      this.config.now(),
    );
  }

  advanceInboundStartTimeSec(sec: number): void {
    const normalized = Math.max(0, Math.floor(sec));
    this.inboundStartTimeSec = normalized;
    this.inboundCursorAdvanced = true;
    this.persistInboundStartTimeSec(normalized);
  }

  readRoStoreDbEpoch(store: GatewayRoStore | null = this.roStore): string {
    if (!store || typeof store.getDbEpoch !== 'function') return '';
    const raw = store.getDbEpoch();
    return typeof raw === 'string' ? raw.trim() : '';
  }

  resolveCurrentDbEpoch(): string {
    return this.activeDbEpoch || this.readRoStoreDbEpoch() || this.activeStore()?.getActiveDbEpoch() || '';
  }

  clearWorkspaceScopedState(): void {
    this.notifiedUserIssues.clear();
    this.notifiedSubkeysByIssue.clear();
    this.messageIssueMap.clear();
    this.messageInboxSeqMap.clear();
    this.deliveredInboxSeqs.clear();
    this.primaryPartDeliveredInboxSeqs.clear();
  }

  recordMessageIssue(messageId: string, issueId: string): void {
    const trimmedMsgId = messageId.trim();
    const normalizedIssueId = normalizeFeishuIssueId(issueId);
    if (!trimmedMsgId || !normalizedIssueId) return;
    setBoundedMapEntry(this.messageIssueMap, trimmedMsgId, normalizedIssueId, 4096);
    const store = this.activeStore();
    if (store && typeof store.recordMessageIssue === 'function') {
      store.recordMessageIssue(this.channel, trimmedMsgId, normalizedIssueId, this.config.now());
    }
  }

  resolveIssueByMessageId(messageId: string): string | null {
    const trimmedMsgId = messageId.trim();
    if (!trimmedMsgId) return null;
    const cached = this.messageIssueMap.get(trimmedMsgId);
    if (cached) return cached;
    const store = this.activeStore();
    if (store && typeof store.getMessageIssue === 'function') {
      const persisted = normalizeFeishuIssueId(store.getMessageIssue(this.channel, trimmedMsgId));
      if (persisted) {
        setBoundedMapEntry(this.messageIssueMap, trimmedMsgId, persisted, 4096);
        return persisted;
      }
    }
    return null;
  }

  recordMessageInboxSeq(messageId: string, inboxSeq: number): void {
    const trimmedMsgId = messageId.trim();
    if (!trimmedMsgId || !Number.isSafeInteger(inboxSeq) || inboxSeq <= 0) return;
    setBoundedMapEntry(this.messageInboxSeqMap, trimmedMsgId, inboxSeq, 4096);
    const store = this.activeStore();
    if (store && typeof store.setPluginKv === 'function') {
      store.setPluginKv(
        this.channel,
        `${MSG_INBOX_SEQ_KV_PREFIX}${trimmedMsgId}`,
        { inboxSeq, dbEpoch: this.resolveCurrentDbEpoch() },
        MSG_INBOX_SEQ_TTL_MS,
        this.config.now(),
      );
    }
  }

  resolveInboxSeqByMessageId(messageId: string): number | null {
    const trimmedMsgId = messageId.trim();
    if (!trimmedMsgId) return null;
    const cached = this.messageInboxSeqMap.get(trimmedMsgId);
    if (cached !== undefined && Number.isSafeInteger(cached) && cached > 0) return cached;
    const store = this.activeStore();
    if (store && typeof store.getPluginKv === 'function') {
      const saved = store.getPluginKv<{ inboxSeq?: unknown; dbEpoch?: unknown }>(
        this.channel,
        `${MSG_INBOX_SEQ_KV_PREFIX}${trimmedMsgId}`,
        this.config.now(),
      );
      if (saved && typeof saved.inboxSeq === 'number' && Number.isSafeInteger(saved.inboxSeq) && saved.inboxSeq > 0) {
        const currentEpoch = this.resolveCurrentDbEpoch();
        const savedEpoch = typeof saved.dbEpoch === 'string' ? saved.dbEpoch.trim() : '';
        if (!currentEpoch || !savedEpoch || savedEpoch === currentEpoch) {
          setBoundedMapEntry(this.messageInboxSeqMap, trimmedMsgId, saved.inboxSeq, 4096);
          return saved.inboxSeq;
        }
      }
    }
    return null;
  }

  hasDeliveredInboxSeq(inboxSeq: number): boolean {
    if (!Number.isSafeInteger(inboxSeq) || inboxSeq <= 0) return false;
    if (this.deliveredInboxSeqs.has(inboxSeq)) return true;
    const store = this.activeStore();
    if (store && typeof store.hasOutboundConfirmed === 'function') {
      if (store.hasOutboundConfirmed(this.channel, inboxSeq, this.resolveCurrentDbEpoch())) {
        this.addDeliveredInboxSeqMemory(inboxSeq);
        return true;
      }
    }
    return false;
  }

  private addDeliveredInboxSeqMemory(inboxSeq: number): void {
    if (this.deliveredInboxSeqs.size >= MAX_DELIVERED_INBOX_SEQS && !this.deliveredInboxSeqs.has(inboxSeq)) {
      const oldest = this.deliveredInboxSeqs.values().next().value;
      if (oldest !== undefined) this.deliveredInboxSeqs.delete(oldest);
    }
    this.deliveredInboxSeqs.add(inboxSeq);
  }

  hasPrimaryPartDeliveredInboxSeq(inboxSeq: number): boolean {
    if (!Number.isSafeInteger(inboxSeq) || inboxSeq <= 0) return false;
    if (this.primaryPartDeliveredInboxSeqs.has(inboxSeq)) return true;
    const store = this.activeStore();
    if (store && typeof store.getPluginKv === 'function') {
      const saved = store.getPluginKv<{ dbEpoch?: string }>(
        this.channel,
        `${PRIMARY_DELIVERED_KV_PREFIX}${inboxSeq}`,
        this.config.now(),
      );
      if (saved) {
        const currentEpoch = this.resolveCurrentDbEpoch();
        const savedEpoch = typeof saved.dbEpoch === 'string' ? saved.dbEpoch.trim() : '';
        if (!currentEpoch || !savedEpoch || savedEpoch === currentEpoch) {
          this.addPrimaryPartDeliveredInboxSeq(inboxSeq, this.config.now(), false);
          return true;
        }
      }
    }
    return false;
  }

  private addPrimaryPartDeliveredInboxSeq(
    inboxSeq: number,
    deliveredAtMs = this.config.now(),
    persist = true,
  ): void {
    if (!Number.isSafeInteger(inboxSeq) || inboxSeq <= 0) return;
    if (
      this.primaryPartDeliveredInboxSeqs.size >= MAX_DELIVERED_INBOX_SEQS &&
      !this.primaryPartDeliveredInboxSeqs.has(inboxSeq)
    ) {
      const oldest = this.primaryPartDeliveredInboxSeqs.values().next().value;
      if (oldest !== undefined) this.primaryPartDeliveredInboxSeqs.delete(oldest);
    }
    this.primaryPartDeliveredInboxSeqs.add(inboxSeq);
    if (persist) {
      const store = this.activeStore();
      if (store && typeof store.setPluginKv === 'function') {
        store.setPluginKv(
          this.channel,
          `${PRIMARY_DELIVERED_KV_PREFIX}${inboxSeq}`,
          { dbEpoch: this.resolveCurrentDbEpoch(), deliveredAtMs },
          PRIMARY_DELIVERED_TTL_MS,
          deliveredAtMs,
        );
      }
    }
  }

  markInboxSeqDelivered(
    inboxSeq: number,
    deliveredAtMs = this.config.now(),
    opts?: { confirmInStore?: boolean },
  ): void {
    if (!Number.isSafeInteger(inboxSeq) || inboxSeq <= 0) return;
    this.addPrimaryPartDeliveredInboxSeq(inboxSeq, deliveredAtMs, true);
    if (opts?.confirmInStore !== false) {
      this.addDeliveredInboxSeqMemory(inboxSeq);
      const store = this.activeStore();
      if (store && typeof store.recordOutboundConfirmed === 'function') {
        store.recordOutboundConfirmed(
          this.channel,
          inboxSeq,
          deliveredAtMs,
          MAX_DELIVERED_INBOX_SEQS,
          this.resolveCurrentDbEpoch(),
        );
      }
    }
  }

  async isInboxSeqAlreadyDelivered(inboxSeq: number): Promise<boolean> {
    if (!Number.isSafeInteger(inboxSeq) || inboxSeq <= 0) return false;
    const inFlight = this.inFlightInboxSeqDeliveries.get(inboxSeq);
    if (inFlight) await inFlight.catch(() => {});
    return this.hasPrimaryPartDeliveredInboxSeq(inboxSeq) || this.hasDeliveredInboxSeq(inboxSeq);
  }

  async withInFlightInboxSeqDelivery<T>(
    inboxSeq: number | undefined,
    fn: () => Promise<T>,
  ): Promise<T> {
    if (inboxSeq === undefined || !Number.isSafeInteger(inboxSeq) || inboxSeq <= 0) return fn();
    while (this.inFlightInboxSeqDeliveries.has(inboxSeq)) {
      await this.inFlightInboxSeqDeliveries.get(inboxSeq)!.catch(() => {});
    }
    const gate = Promise.withResolvers<void>();
    this.inFlightInboxSeqDeliveries.set(inboxSeq, gate.promise);
    try {
      return await fn();
    } finally {
      if (this.inFlightInboxSeqDeliveries.get(inboxSeq) === gate.promise) {
        this.inFlightInboxSeqDeliveries.delete(inboxSeq);
      }
      gate.resolve();
    }
  }

  attachStateStore(store: ImStateStore, dedup: EventDeduplicator): void {
    if (this.ownsStateStore && this.stateStore && this.stateStore !== store) {
      this.stateStore.close();
    }
    this.stateStore = store;
    this.ownsStateStore = false;
    dedup.attachStateStore(store);
    const currentEpoch = this.readRoStoreDbEpoch();
    if (!store.isClosed() && currentEpoch) {
      store.syncWorkspaceEpoch(currentEpoch);
      this.activeDbEpoch = currentEpoch;
    }
    this.restorePersistedRoutingState(store);
    if (!store.isClosed() && typeof store.recordMessageIssue === 'function' && this.messageIssueMap.size > 0) {
      const now = this.config.now();
      for (const [msgId, issueId] of this.messageIssueMap) {
        store.recordMessageIssue(this.channel, msgId, issueId, now);
      }
    }
    if (!store.isClosed() && typeof store.setPluginKv === 'function' && this.messageInboxSeqMap.size > 0) {
      const now = this.config.now();
      const dbEpoch = this.resolveCurrentDbEpoch();
      for (const [msgId, inboxSeq] of this.messageInboxSeqMap) {
        store.setPluginKv(this.channel, `${MSG_INBOX_SEQ_KV_PREFIX}${msgId}`, { inboxSeq, dbEpoch }, MSG_INBOX_SEQ_TTL_MS, now);
      }
    }
    if (!store.isClosed() && typeof store.setPluginKv === 'function' && this.primaryPartDeliveredInboxSeqs.size > 0) {
      const now = this.config.now();
      const dbEpoch = this.resolveCurrentDbEpoch();
      for (const inboxSeq of this.primaryPartDeliveredInboxSeqs) {
        store.setPluginKv(this.channel, `${PRIMARY_DELIVERED_KV_PREFIX}${inboxSeq}`, { dbEpoch, deliveredAtMs: now }, PRIMARY_DELIVERED_TTL_MS, now);
      }
    }
    if (!this.hasExplicitInitialStartTime && !this.inboundCursorAdvanced) {
      const persisted = this.readPersistedInboundStartTimeSec(store);
      if (persisted !== null) this.inboundStartTimeSec = persisted;
    }
  }

  onWorkspaceEpochChange(dbEpoch?: string | null): void {
    const nextEpoch =
      typeof dbEpoch === 'string' && dbEpoch.trim() ? dbEpoch.trim() : this.readRoStoreDbEpoch();
    this.activeDbEpoch = nextEpoch;
    this.syncCursor = 0;
    this.clearWorkspaceScopedState();
    const store = this.activeStore();
    if (store) {
      store.onWorkspaceEpochChange(nextEpoch);
      store.setSyncCursor(this.channel, 0, this.config.now(), nextEpoch);
    }
  }

  attachSyncWatcher(store: GatewayRoStore, opts: { initialSeq?: number } = {}): void {
    this.roStore = store;
    const currentEpoch = this.readRoStoreDbEpoch(store);
    const activeImStore = this.activeStore();
    let epochChanged = false;
    if (currentEpoch) {
      if (this.activeDbEpoch && this.activeDbEpoch !== currentEpoch) epochChanged = true;
      if (activeImStore && activeImStore.syncWorkspaceEpoch(currentEpoch).changed) epochChanged = true;
      this.activeDbEpoch = currentEpoch;
    }
    if (epochChanged) this.clearWorkspaceScopedState();
    if (opts.initialSeq !== undefined) {
      this.syncCursor = opts.initialSeq;
    } else if (epochChanged) {
      this.syncCursor = 0;
      activeImStore?.setSyncCursor(this.channel, 0, this.config.now());
    } else {
      const latestSyncSeq = store.getLatestSyncSeq();
      const storedCursor = activeImStore?.getSyncCursor(this.channel) ?? null;
      if (storedCursor !== null) {
        const clamped = latestSyncSeq < storedCursor ? latestSyncSeq : storedCursor;
        this.syncCursor = clamped;
        if (clamped !== storedCursor) activeImStore?.setSyncCursor(this.channel, clamped, this.config.now());
      } else {
        this.syncCursor = latestSyncSeq;
        activeImStore?.setSyncCursor(this.channel, latestSyncSeq, this.config.now());
      }
    }
  }

  reconcileSyncPollEpoch(): 'reset_errors' | 'changed' | 'unchanged' {
    const currentEpoch = this.readRoStoreDbEpoch();
    if (!currentEpoch || this.activeDbEpoch === currentEpoch) return 'unchanged';
    if (this.activeDbEpoch) {
      this.activeDbEpoch = currentEpoch;
      this.syncCursor = 0;
      this.clearWorkspaceScopedState();
      const store = this.activeStore();
      if (store) {
        store.onWorkspaceEpochChange(currentEpoch);
        store.setSyncCursor(this.channel, 0, this.config.now(), currentEpoch);
      }
      return 'reset_errors';
    }
    const syncRes = this.activeStore()?.syncWorkspaceEpoch(currentEpoch);
    this.activeDbEpoch = currentEpoch;
    if (syncRes?.changed) {
      this.syncCursor = 0;
      this.clearWorkspaceScopedState();
      this.activeStore()?.setSyncCursor(this.channel, 0, this.config.now(), currentEpoch);
      return 'changed';
    }
    return 'unchanged';
  }

  advanceSyncCursor(seq: number): void {
    this.syncCursor = seq;
    this.stateStore?.setSyncCursor(this.channel, seq);
  }
}
