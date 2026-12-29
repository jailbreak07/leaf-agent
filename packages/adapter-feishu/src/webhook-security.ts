import crypto from 'node:crypto';
import type { ImDeliveryReceipt, ImInboundMessage, ImStateStore, PluginDedupStore } from '../../gateway/src/index.ts';
import { timingSafeEqualStr } from '../../platform/src/timing-safe.ts';
import type { FeishuSendOptions, FeishuWebhookResult, ResolvedFeishuConfig } from './types.ts';

const FEISHU_TIMESTAMP_MAX_SKEW_SEC = 300;
// Feishu retries keep the original event header.create_time while retrying for
// up to six hours. The HTTP signature timestamp is still limited to ±5 minutes.
const FEISHU_EVENT_MAX_AGE_SEC = 6 * 60 * 60;

function getHeader(
  headers: Record<string, string | string[] | undefined>,
  name: string,
): string | undefined {
  if (Object.hasOwn(headers, name)) {
    const direct = headers[name];
    if (direct !== undefined) return Array.isArray(direct) ? direct[0] : direct;
  }
  const lower = name.toLowerCase();
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === lower) {
      const val = headers[key];
      if (val !== undefined) return Array.isArray(val) ? val[0] : val;
    }
  }
  return undefined;
}

/**
 * Compute Feishu Event Subscription v2 SHA-256 signature:
 * sha256(timestamp + nonce + encryptKey + rawBody)
 */
export function computeFeishuSignature(
  timestamp: string,
  nonce: string,
  encryptKey: string,
  rawBody: string,
): string {
  return crypto
    .createHash('sha256')
    .update(`${timestamp}${nonce}${encryptKey}${rawBody}`, 'utf8')
    .digest('hex');
}

/**
 * Decrypt Feishu AES-256-CBC encrypted webhook payload.
 * Key = sha256(encryptKey), IV = first 16 bytes of base64-decoded ciphertext.
 */
export function decryptFeishuPayload(encryptedBase64: string, encryptKey: string): string {
  const key = crypto.createHash('sha256').update(encryptKey, 'utf8').digest();
  const buf = Buffer.from(encryptedBase64, 'base64');
  if (buf.length <= 16) {
    throw new Error('Encrypted Feishu payload is too short');
  }
  const iv = buf.subarray(0, 16);
  const ciphertext = buf.subarray(16);
  const decipher = crypto.createDecipheriv('aes-256-cbc', key, iv);
  const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  return decrypted.toString('utf8');
}

export class EventDeduplicator {
  private readonly pollCommits = new Map<string, Map<string, number>>();
  private readonly seenEvents = new Map<string, number>();
  private readonly inFlight = new Set<string>();
  private readonly maxEntries: number;
  private readonly ttlMs: number;
  private readonly reserveLeaseMs?: number;
  private readonly pluginId: string;
  private stateStore: ImStateStore | null;
  private dedupScope: PluginDedupStore | null = null;

  constructor(
    maxEntries: number,
    ttlMs: number,
    stateStore?: ImStateStore | null,
    reserveLeaseMs?: number,
    pluginId = 'feishu',
  ) {
    this.maxEntries = maxEntries;
    this.ttlMs = ttlMs;
    this.reserveLeaseMs = reserveLeaseMs;
    this.pluginId = pluginId;
    this.stateStore = null;
    this.attachStateStore(stateStore ?? null);
  }

  attachStateStore(stateStore: ImStateStore | null): void {
    this.pollCommits.clear();
    this.stateStore = stateStore;
    if (stateStore && !stateStore.isClosed()) {
      stateStore.migrateLegacyDedupTable('feishu_event_dedup', this.pluginId);
      this.dedupScope = stateStore.createPluginStoreScope(this.pluginId).dedup;
    } else {
      this.dedupScope = null;
    }
  }

  private activeScope(): PluginDedupStore | null {
    return this.stateStore && !this.stateStore.isClosed() ? this.dedupScope : null;
  }

  // The inclusive poll cursor can revisit a message long after the event TTL expires.
  // Keep only successful IDs still reachable from the cursor, including blocked pages.
  getPollCommits(chatId: string): Map<string, number> {
    const cached = this.pollCommits.get(chatId);
    if (cached) return cached;
    const saved = this.stateStore?.getPluginKv<Record<string, number>>(this.pluginId, `poll_commits:${chatId}`);
    const commits = new Map(Object.entries(saved ?? {}));
    this.pollCommits.set(chatId, commits);
    return commits;
  }

  savePollCommits(chatId: string, cursor: number): void {
    const commits = this.getPollCommits(chatId);
    for (const [id, sec] of commits) {
      if (sec < cursor) commits.delete(id);
    }
    this.stateStore?.setPluginKv(this.pluginId, `poll_commits:${chatId}`, Object.fromEntries(commits));
  }

  recordPollCommit(chatId: string, messageId: string, itemSec: number, cursor?: number): void {
    if (!chatId || !messageId) return;
    if (cursor !== undefined && itemSec < cursor) return;
    const commits = this.getPollCommits(chatId);
    commits.set(messageId, itemSec);
    if (commits.size > this.maxEntries) {
      const sorted = [...commits.entries()].sort((a, b) => a[1] - b[1]);
      const overflow = commits.size - this.maxEntries;
      for (let i = 0; i < overflow; i += 1) {
        commits.delete(sorted[i]![0]);
      }
    }
    this.savePollCommits(chatId, cursor ?? 0);
  }

  isSeen(eventId: string, now: number): boolean {
    if (this.inFlight.has(eventId)) return true;
    const scope = this.activeScope();
    if (scope) return scope.hasEventDedup(eventId, now);
    const existing = this.seenEvents.get(eventId);
    return existing !== undefined && now - existing < this.ttlMs;
  }

  claim(ids: string[], now: number): boolean {
    if (ids.length === 0) return true;
    for (const id of ids) if (this.inFlight.has(id)) return false;
    const scope = this.activeScope();
    if (scope) {
      if (!scope.reserveDedup(ids, now, this.ttlMs, this.maxEntries, this.reserveLeaseMs)) return false;
      for (const id of ids) this.inFlight.add(id);
      return true;
    }
    for (const id of ids) if (this.isSeen(id, now)) return false;
    for (const id of ids) this.inFlight.add(id);
    return true;
  }

  commit(ids: string[], now: number, meta?: { inboxSeq?: number; syncSeq?: number }): void {
    for (const id of ids) this.inFlight.delete(id);
    const scope = this.activeScope();
    if (scope) {
      scope.commitDedup(ids, now, this.ttlMs, this.maxEntries, meta);
      return;
    }
    for (const id of ids) this.recordSeen(id, now);
  }

  getConflictState(ids: string[], now: number): { status: 'none' | 'in_flight' | 'committed'; inboxSeq?: number; syncSeq?: number } {
    for (const id of ids) if (this.inFlight.has(id)) return { status: 'in_flight' };
    const scope = this.activeScope();
    if (scope) return scope.getEventDedupState(ids, now);
    for (const id of ids) {
      const existing = this.seenEvents.get(id);
      if (existing !== undefined && now - existing < this.ttlMs) return { status: 'committed' };
    }
    return { status: 'none' };
  }

  release(ids: string[]): void {
    for (const id of ids) this.inFlight.delete(id);
    this.activeScope()?.releaseDedup(ids);
  }

  recordSeen(eventId: string, now: number): boolean {
    const scope = this.activeScope();
    if (scope) {
      return !scope.reserveDedup([eventId], now, this.ttlMs, this.maxEntries);
    }
    // Evict expired entries opportunistically
    if (this.seenEvents.size >= this.maxEntries) {
      const cutoff = now - this.ttlMs;
      for (const [k, ts] of this.seenEvents.entries()) {
        if (ts < cutoff || this.seenEvents.size >= this.maxEntries) {
          this.seenEvents.delete(k);
        }
      }
    }
    const existing = this.seenEvents.get(eventId);
    if (existing !== undefined && now - existing < this.ttlMs) {
      return true;
    }
    this.seenEvents.set(eventId, now);
    return false;
  }
}

export type VerifiedWebhookEnvelope =
  | { ok: true; parsed: Record<string, unknown>; signatureVerified: boolean }
  | { ok: false; result: FeishuWebhookResult };

function envelopeError(status: number, code: string, error: string): VerifiedWebhookEnvelope {
  return {
    ok: false,
    result: { ok: false, status, code, error, body: { ok: false, code, error } },
  };
}

export const FEISHU_MAX_WEBHOOK_PAYLOAD_BYTES = 256 * 1024;
const FEISHU_UNSIGNED_CHALLENGE_MAX_BYTES = 4096;

function parseEnvelopeTimestampSec(rawTs: unknown): number | null {
  if (typeof rawTs === 'number' && Number.isFinite(rawTs) && rawTs > 0) {
    return rawTs > 100_000_000_000 ? Math.floor(rawTs / 1000) : Math.floor(rawTs);
  }
  if (typeof rawTs === 'string') {
    const trimmed = rawTs.trim();
    if (/^\d{9,11}$/.test(trimmed)) return Number.parseInt(trimmed, 10);
    if (/^\d{12,14}$/.test(trimmed)) return Math.floor(Number.parseInt(trimmed, 10) / 1000);
  }
  return null;
}

export function verifyAndUnwrapFeishuEnvelope(
  config: ResolvedFeishuConfig,
  headers: Record<string, string | string[] | undefined>,
  rawBody: string,
  now: number,
): VerifiedWebhookEnvelope {
  // 0. Fail-closed when neither encryptKey nor verificationToken is configured
  if (!config.encryptKey && !config.verificationToken) {
    return envelopeError(
      503,
      'WEBHOOK_AUTH_NOT_CONFIGURED',
      'Feishu webhook requires encryptKey or verificationToken to be configured',
    );
  }

  // 0b. Enforce strict 256KB webhook payload cap BEFORE signature hashing or JSON.parse
  const rawBodyBytes = Buffer.byteLength(rawBody, 'utf8');
  if (rawBodyBytes > FEISHU_MAX_WEBHOOK_PAYLOAD_BYTES) {
    return envelopeError(413, 'PAYLOAD_TOO_LARGE', 'Feishu webhook payload exceeds 256KB limit');
  }

  // 1. When encryptKey is configured, verify X-Lark-Signature & ±300s timestamp BEFORE JSON.parse!
  // Per Feishu spec, only a small unsigned encrypted `url_verification` challenge (< 4KB) may omit signature headers.
  let deferredMissingSignature = false;
  let signatureVerified = false;
  if (config.encryptKey) {
    const timestamp = getHeader(headers, 'x-lark-request-timestamp');
    const nonce = getHeader(headers, 'x-lark-request-nonce');
    const signature = getHeader(headers, 'x-lark-signature');
    if (!timestamp || !nonce || !signature) {
      if (rawBodyBytes <= FEISHU_UNSIGNED_CHALLENGE_MAX_BYTES && rawBody.includes('"encrypt"')) {
        deferredMissingSignature = true;
      } else {
        return envelopeError(401, 'MISSING_SIGNATURE', 'Missing Feishu signature headers');
      }
    } else {
      const expected = computeFeishuSignature(timestamp, nonce, config.encryptKey, rawBody);
      if (!timingSafeEqualStr(signature.toLowerCase(), expected.toLowerCase())) {
        return envelopeError(401, 'INVALID_SIGNATURE', 'Invalid Feishu signature');
      }
      const trimmedTs = timestamp.trim();
      const tsSec = /^\d{9,11}$/.test(trimmedTs) ? Number.parseInt(trimmedTs, 10) : NaN;
      if (!Number.isFinite(tsSec) || Math.abs(Math.floor(now / 1000) - tsSec) > FEISHU_TIMESTAMP_MAX_SKEW_SEC) {
        return envelopeError(
          401,
          'TIMESTAMP_OUT_OF_WINDOW',
          'Feishu webhook timestamp is invalid or outside the ±300s replay window',
        );
      }
      signatureVerified = true;
    }
  }

  // 2. Parse JSON envelope only after pre-auth size & signature gates pass
  let parsed: Record<string, unknown>;
  try {
    const first = JSON.parse(rawBody);
    if (!first || typeof first !== 'object' || Array.isArray(first)) {
      throw new Error('Body must be a JSON object');
    }
    parsed = first as Record<string, unknown>;
  } catch {
    return envelopeError(400, 'INVALID_JSON', 'Invalid Feishu JSON payload');
  }

  if (deferredMissingSignature && typeof parsed.encrypt !== 'string') {
    return envelopeError(401, 'MISSING_SIGNATURE', 'Missing Feishu signature headers');
  }

  // 3. Decrypt encrypted envelope if present
  if (typeof parsed.encrypt === 'string') {
    if (!config.encryptKey) {
      return envelopeError(
        400,
        'ENCRYPT_KEY_NOT_CONFIGURED',
        'Received encrypted Feishu payload without LEAF_FEISHU_ENCRYPT_KEY',
      );
    }
    let decryptedParsed: unknown;
    try {
      const decryptedText = decryptFeishuPayload(parsed.encrypt, config.encryptKey);
      decryptedParsed = JSON.parse(decryptedText);
    } catch {
      return envelopeError(401, 'DECRYPT_FAILED', 'Failed to decrypt Feishu payload');
    }
    if (!decryptedParsed || typeof decryptedParsed !== 'object' || Array.isArray(decryptedParsed)) {
      return envelopeError(400, 'BAD_REQUEST', 'Decrypted Feishu payload must be a JSON object');
    }
    parsed = decryptedParsed as Record<string, unknown>;
  }

  // If signature headers were absent, only encrypted url_verification is allowed
  if (deferredMissingSignature && parsed.type !== 'url_verification') {
    return envelopeError(401, 'MISSING_SIGNATURE', 'Missing Feishu signature headers');
  }

  // 4. Verification token check when configured
  const headerObj =
    parsed.header && typeof parsed.header === 'object' && !Array.isArray(parsed.header)
      ? (parsed.header as Record<string, unknown>)
      : null;
  if (config.verificationToken) {
    const incomingToken =
      typeof headerObj?.token === 'string'
        ? headerObj.token
        : typeof parsed.token === 'string'
          ? parsed.token
          : '';
    if (!incomingToken || !timingSafeEqualStr(incomingToken, config.verificationToken)) {
      return envelopeError(401, 'INVALID_TOKEN', 'Invalid Feishu verification token');
    }
  }

  // 5. Replay check in pure verificationToken mode. Event v2 create_time is
  // immutable across Feishu's 15s/5m/1h/6h retries, so use a bounded age and
  // let processFeishuEvent's event_id deduplication reject repeated delivery.
  // Missing create_time is rejected instead of bypassing replay protection.
  if (!signatureVerified && parsed.type !== 'url_verification') {
    const headerTsSec = parseEnvelopeTimestampSec(headerObj?.create_time);
    const ageSec = headerTsSec === null ? NaN : Math.floor(now / 1000) - headerTsSec;
    if (
      !Number.isFinite(ageSec) ||
      ageSec < -FEISHU_TIMESTAMP_MAX_SKEW_SEC ||
      ageSec > FEISHU_EVENT_MAX_AGE_SEC
    ) {
      return envelopeError(
        401,
        'TIMESTAMP_OUT_OF_WINDOW',
        'Feishu webhook header.create_time is missing, invalid, or outside the 6h retry window',
      );
    }
  }

  return { ok: true, parsed, signatureVerified };
}

export type FeishuOwnerVerifyResult =
  | { ok: true; operatorIdentity: string }
  | { ok: false; code: 'OWNER_NOT_CONFIGURED' | 'FORBIDDEN' };

/**
 * Extract `{ openId, userId }` accurately from both `poll` (`GET /im/v1/messages` where `id_type`
 * defaults to `'open_id'`) and `webhook` (`event.sender.sender_id`). Never confuses `union_id` with `openId`.
 */
export function extractFeishuSenderIds(
  sender: Record<string, unknown> | null | undefined,
): { openId: string; userId: string } {
  if (!sender || typeof sender !== 'object') {
    return { openId: '', userId: '' };
  }
  const nested =
    sender.sender_id && typeof sender.sender_id === 'object' && !Array.isArray(sender.sender_id)
      ? (sender.sender_id as Record<string, unknown>)
      : {};
  let openId = typeof nested.open_id === 'string' ? nested.open_id.trim() : '';
  let userId = typeof nested.user_id === 'string' ? nested.user_id.trim() : '';

  const rawId = typeof sender.id === 'string' ? sender.id.trim() : '';
  const idType = typeof sender.id_type === 'string' ? sender.id_type.trim().toLowerCase() : '';
  if (rawId) {
    if (!idType || idType === 'open_id') {
      if (!openId) openId = rawId;
    } else if (idType === 'user_id') {
      if (!userId) userId = rawId;
    }
  }
  return { openId, userId };
}

export function inspectFeishuInboundSender(
  rawSender: unknown,
  appId: string,
): {
  sender: Record<string, unknown>;
  senderType: string;
  senderIds: { openId: string; userId: string };
  rawSenderId: string;
  isValidUserSender: boolean;
} {
  const sender =
    rawSender && typeof rawSender === 'object' && !Array.isArray(rawSender)
      ? (rawSender as Record<string, unknown>)
      : {};
  const senderType =
    typeof sender.sender_type === 'string' ? sender.sender_type.toLowerCase() : '';
  const senderIdsObj =
    sender.sender_id && typeof sender.sender_id === 'object' && !Array.isArray(sender.sender_id)
      ? (sender.sender_id as Record<string, unknown>)
      : {};
  const senderIds = extractFeishuSenderIds(sender);
  const rawSenderId =
    senderIds.openId ||
    senderIds.userId ||
    (typeof sender.id === 'string' && sender.id.trim()) ||
    (typeof senderIdsObj.union_id === 'string' && senderIdsObj.union_id.trim()) ||
    'unknown';
  const isBotSelf = Boolean(
    appId &&
      (rawSenderId === appId || senderIds.openId === appId || senderIds.userId === appId),
  );
  return {
    sender,
    senderType,
    senderIds,
    rawSenderId,
    isValidUserSender: senderType === 'user' && !isBotSelf,
  };
}

/**
 * Fail-closed constant-time Owner identity check against configured `ownerOpenId` / `ownerUserId`.
 */
export function verifyFeishuOwnerIdentity(
  config: Pick<ResolvedFeishuConfig, 'ownerOpenId' | 'ownerUserId'>,
  senderIds: { openId?: string | null; userId?: string | null },
): FeishuOwnerVerifyResult {
  const cfgOpenId = config.ownerOpenId?.trim() || '';
  const cfgUserId = config.ownerUserId?.trim() || '';
  if (!cfgOpenId && !cfgUserId) {
    return { ok: false, code: 'OWNER_NOT_CONFIGURED' };
  }
  const openId = senderIds.openId?.trim() || '';
  const userId = senderIds.userId?.trim() || '';
  const matchesOpenId = Boolean(cfgOpenId && openId && timingSafeEqualStr(openId, cfgOpenId));
  const matchesUserId = Boolean(cfgUserId && userId && timingSafeEqualStr(userId, cfgUserId));
  if ((cfgOpenId && openId && !matchesOpenId) || (cfgUserId && userId && !matchesUserId)) {
    return { ok: false, code: 'FORBIDDEN' };
  }
  if (!matchesOpenId && !matchesUserId) {
    return { ok: false, code: 'FORBIDDEN' };
  }
  return {
    ok: true,
    operatorIdentity: matchesOpenId ? openId : userId,
  };
}

export function logFeishuSecurityWarn(
  config: Pick<ResolvedFeishuConfig, 'log' | 'now'>,
  event: string,
  data: Record<string, unknown>,
): void {
  if (config.log) {
    config.log('warn', event, data);
    return;
  }
  try {
    process.stderr.write(`${JSON.stringify({ level: 'warn', event, ts: config.now(), ...data })}\n`);
  } catch {
    /* ignore stderr write failure */
  }
}

// A failed notification must release dedup state so delivery can be retried.
export async function notifyBudgetBlock(
  sendText: ((receiveId: string, text: string, opts?: FeishuSendOptions) => Promise<ImDeliveryReceipt>) | undefined,
  message: ImInboundMessage,
  reason: string,
): Promise<void> {
  const receipt = await sendText?.(message.conversationId, reason, {
    receiveIdType: 'chat_id',
    replyToExternalId: message.externalMessageId,
    idempotencyKey: `budget:${message.externalMessageId}`,
  });
  if (!receipt?.ok) throw new Error(receipt?.error?.message ?? reason);
}
