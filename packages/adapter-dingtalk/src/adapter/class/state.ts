/** Persistent routing state, session webhook cache, and dedup/idempotency tracking for DingTalk. */
import type { ImStateStore, PluginDedupStore } from '../../../../gateway/src/index.ts';
import type { ResolvedDingTalkConfig } from '../../types.ts';
import { isRecord, setBoundedMap } from '../config.ts';

const MAX_INMEM_DEDUP = 2048;
const DEDUP_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_KNOWN_CONVERSATIONS = 512;
const WEBHOOK_EXPIRY_MARGIN_MS = 10_000;
const KNOWN_GROUP_IDS_KV_KEY = 'known_group_ids';
const LAST_DM_CONVERSATION_KV_KEY = 'last_dm_conversation_id';
const DM_STAFF_BY_CONVERSATION_KV_KEY = 'dm_staff_by_conversation';

export interface DingTalkCachedWebhook {
  readonly url: string;
  readonly expiresAt: number;
}

export class DingTalkAdapterState {
  private readonly channel: string;
  private readonly config: ResolvedDingTalkConfig;
  private readonly usesPairing: boolean;
  private stateStore: ImStateStore | null;
  private dedupStore: PluginDedupStore | null;
  private readonly seenDedupKeys = new Set<string>();
  private readonly deliveredKeys = new Set<string>();
  private readonly knownGroupIds = new Set<string>();
  private readonly dmStaffByConversation = new Map<string, string>();
  private readonly webhooksByConversation = new Map<string, DingTalkCachedWebhook>();
  private lastDmConversationId: string | null = null;

  constructor(params: {
    readonly channel: string;
    readonly config: ResolvedDingTalkConfig;
    readonly usesPairing: boolean;
  }) {
    this.channel = params.channel;
    this.config = params.config;
    this.usesPairing = params.usesPairing;
    this.stateStore = this.config.stateStore ?? null;
    this.dedupStore =
      this.config.dedup ??
      (this.stateStore && !this.stateStore.isClosed()
        ? this.stateStore.createPluginStoreScope('dingtalk').dedup
        : null);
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

  recordGroupConversationId(conversationId: string): void {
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

  recordDmConversation(conversationId: string, staffId?: string): void {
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

  recordPairedConversation(conversationId: string, staffId: string): void {
    this.lastDmConversationId = conversationId;
    setBoundedMap(this.dmStaffByConversation, conversationId, staffId, MAX_KNOWN_CONVERSATIONS);
  }

  recordSessionWebhook(conversationId: string, url: string, expiresAt: number): void {
    setBoundedMap(this.webhooksByConversation, conversationId, { url, expiresAt }, MAX_KNOWN_CONVERSATIONS);
  }

  getFreshSessionWebhook(conversationId: string, nowMs: number): DingTalkCachedWebhook | undefined {
    const cached = this.webhooksByConversation.get(conversationId);
    return cached && cached.expiresAt > nowMs + WEBHOOK_EXPIRY_MARGIN_MS ? cached : undefined;
  }

  getLastDmConversationId(): string | null {
    return this.lastDmConversationId;
  }

  isKnownGroupConversationId(conversationId: string): boolean {
    return this.knownGroupIds.has(conversationId);
  }

  getMappedStaffForConversation(conversationId: string): string | undefined {
    return this.dmStaffByConversation.get(conversationId);
  }

  clearDeliveredKeys(): void {
    this.deliveredKeys.clear();
  }

  hasDeliveredKey(key: string): boolean {
    if (!key) return false;
    if (this.stateStore && !this.stateStore.isClosed()) {
      return this.stateStore.hasDeliveryKey(this.channel, key);
    }
    return this.deliveredKeys.has(key);
  }

  recordDeliveredKey(key: string, nowMs: number): void {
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

  reserveDedupKeys(keys: readonly string[]): boolean {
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

  commitDedupKeys(keys: readonly string[], meta?: { inboxSeq?: number; syncSeq?: number }): void {
    const clean = [...new Set(keys.filter(Boolean))];
    if (clean.length === 0) return;
    if (this.dedupStore) {
      this.dedupStore.commitDedup(clean, this.config.now(), DEDUP_TTL_MS, undefined, meta);
    }
  }

  releaseDedupKeys(keys: readonly string[]): void {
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
}
