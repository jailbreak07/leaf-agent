import { isLoopbackBaseUrl } from '../../../platform/src/provider-url.ts';
// Least-loaded key selection with round-robin ties, differentiated cooldown ladders,
// half-open single-probe recovery, throttled mtime hot-reload, and pre-flight contextWindow enforcement.

import fs from 'node:fs';
import path from 'node:path';
import { redactSecrets } from '../../../harness/src/contracts/failure.ts';
import { type ClassifiedError, classifyError } from './classify.ts';
import { approxTokenCount } from './compact.ts';
import { trackStreamAttempts, type ModelProvider, type ModelRequest, type ModelResponse } from './provider-adapter.ts';

export type KeySlotState = 'active' | 'probing' | 'cooldown' | 'disabled_auth' | 'disabled_revoked';
export type SlotFailureReason = 'rate' | 'quota' | 'credit' | 'auth' | 'revoked' | 'transport' | 'none';

export const DEFAULT_AISTUDIO_CONTEXT_WINDOW = 400_000; export const DEFAULT_COOLDOWN_MS = 30_000;
export const DEFAULT_QUOTA_COOLDOWN_MS = 15 * 60_000; export const DEFAULT_TRANSPORT_COOLDOWN_MS = 10_000;
export const DEFAULT_MAX_COOLDOWN_MS = 30 * 60_000; export const MAX_TRANSPORT_COOLDOWN_MS = 10 * 60_000;
export const MAX_VENDOR_RETRY_AFTER_MS = 60 * 60_000; export const DEFAULT_RATE_FORGET_MS = 30 * 60_000;
export const DEFAULT_PROBE_TIMEOUT_MS = 30_000; export const DEFAULT_RELOAD_THROTTLE_MS = 5_000;
export const DEFAULT_CREDIT_LADDER_MS: readonly number[] = [30 * 60_000, 2 * 3600_000, 8 * 3600_000, 24 * 3600_000, 3 * 24 * 3600_000, 7 * 24 * 3600_000];

const IMAGE_ATTACHMENT_TOKEN_ESTIMATE = 256;
const PROVIDER_ALIASES: Record<string, string> = { gemini: 'aistudio', aistudio: 'gemini', custom: 'openai-compatible', 'openai-compatible': 'custom' };
const REVOKED_KEY_RE = /account.*suspend|suspended|banned|abuse|billing.*disabled|consumer.*suspended|key.*revoked|project.*disabled|permission_error|access.*revoked/i;
const CREDIT_ERROR_RE = /insufficient_quota|credit balance is too low|out of credit|insufficient credit|billing.*limit|payment required/i;
const QUOTA_ERROR_RE = /generaterequestsperday|requests per day|daily.*quota|weekly.*limit|usage limit|quota exceeded|exceeded your current quota|resource_exhausted/i;
const TIMING_KEYS = ['contextWindow', 'defaultCooldownMs', 'quotaCooldownMs', 'transportCooldownMs', 'maxCooldownMs', 'rateForgetMs', 'probeTimeoutMs'] as const;

export interface KeySlotConfig { id: string; apiKey?: string; apiKeyEnv?: string; baseUrl?: string; headers?: Record<string, string>; }
export interface KeyPoolProviderFileConfig {
  contextWindow?: number; defaultCooldownMs?: number; quotaCooldownMs?: number; transportCooldownMs?: number;
  maxCooldownMs?: number; rateForgetMs?: number; probeTimeoutMs?: number; creditLadderMs?: number[]; slots?: KeySlotConfig[];
}
export interface KeyPoolFileConfig extends KeyPoolProviderFileConfig { version?: number; providers?: Record<string, KeyPoolProviderFileConfig>; }
export interface KeyPoolOptions extends Omit<KeyPoolProviderFileConfig, 'creditLadderMs'> {
  provider: string; configPath?: string; envKeysVar?: string; env?: NodeJS.ProcessEnv;
  reloadThrottleMs?: number; creditLadderMs?: readonly number[]; now?: () => number;
}
export interface ResolvedKeySlot {
  readonly id: string; readonly index: number; readonly apiKey: string; readonly baseUrl?: string;
  readonly headers?: Record<string, string>; readonly recoveredFromCooldown: boolean; readonly generation: number;
}
export interface KeySlotSnapshot {
  id: string; index: number; state: KeySlotState; keyFingerprint: string; cooldownUntil: number; cooldownRemainingMs: number;
  consecutiveFailures: number; creditRung: number; totalRequests: number; totalFailures: number;
  lastFailureReason?: SlotFailureReason; lastFailureStatus?: number; lastError?: string; lastSuccessAt?: number; lastFailureAt?: number;
}
export interface KeyPoolSnapshot {
  provider: string; contextWindow?: number; activeSlotId: string | null; totalSlots: number; availableSlots: number;
  reloadCount: number; lastReloadAt?: number; lastReloadError?: string; slots: KeySlotSnapshot[];
}
interface InternalKeySlot extends Omit<KeySlotSnapshot, 'index' | 'keyFingerprint' | 'cooldownRemainingMs'> {
  apiKey: string; baseUrl?: string; headers?: Record<string, string>; probeUntil: number; lastCooldownEndedAt: number;
  generation: number; inFlight: number; reprobingAuth?: boolean;
}
interface PoolTiming {
  contextWindow?: number; defaultCooldownMs: number; quotaCooldownMs: number; transportCooldownMs: number;
  maxCooldownMs: number; rateForgetMs: number; probeTimeoutMs: number; creditLadderMs: readonly number[];
}

export class ContextWindowExceededError extends Error {
  readonly provider: string; readonly model: string; readonly estimatedTokens: number; readonly contextWindow: number;
  constructor(o: { provider: string; model: string; estimatedTokens: number; contextWindow: number }) {
    super(`${o.provider} context_length_exceeded for model ${o.model}: estimated ${o.estimatedTokens} tokens exceeds context window cap ${o.contextWindow}`);
    this.name = 'ContextWindowExceededError'; this.provider = o.provider; this.model = o.model; this.estimatedTokens = o.estimatedTokens; this.contextWindow = o.contextWindow;
  }
}
export class KeyPoolExhaustedError extends Error {
  readonly provider: string; readonly retryAfterMs?: number; readonly slots: KeySlotSnapshot[]; readonly reason?: string;
  constructor(o: { provider: string; retryAfterMs?: number; slots: KeySlotSnapshot[]; reason?: string }) {
    const summary = o.slots.map((s) => {
      const stateLabel = s.state === 'cooldown' && s.lastFailureReason === 'transport' ? 'backoff' : s.state;
      return `${s.id}:${stateLabel}${s.cooldownRemainingMs > 0 ? `(${s.cooldownRemainingMs}ms)` : ''}`;
    }).join(', ');
    super(`All API key slots exhausted for ${o.provider}${o.reason ? ` (${o.reason})` : ''}: [${summary}]${o.retryAfterMs !== undefined ? `; earliest retry in ${o.retryAfterMs}ms` : ''}`);
    this.name = 'KeyPoolExhaustedError'; this.provider = o.provider; this.retryAfterMs = o.retryAfterMs; this.slots = o.slots; this.reason = o.reason;
  }
}

export function redactApiKey(apiKey: string): string { const t = apiKey.trim(); return t.length < 8 ? '****' : `****${t.slice(-4)}`; }
export function sanitizeSecretText(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const s of secrets) if (s && s.length >= 4) out = out.split(s).join(redactApiKey(s));
  return redactSecrets(out);
}
export function estimateRequestTokens(req: ModelRequest): number {
  let tokens = req.system ? approxTokenCount(req.system) : 0;
  for (const m of req.messages) {
    if (m.content) tokens += approxTokenCount(m.content);
    for (const part of m.replay?.parts ?? []) {
      if (part.type === 'thinking') tokens += approxTokenCount(part.thinking || part.thinkingSignature);
    }
    if (m.toolCalls?.length) tokens += approxTokenCount(JSON.stringify(m.toolCalls));
    tokens += ((m.images?.length ?? 0) + (m.attachments?.length ?? 0)) * IMAGE_ATTACHMENT_TOKEN_ESTIMATE;
  }
  return req.tools?.length ? tokens + approxTokenCount(JSON.stringify(req.tools)) : tokens;
}
export function enforceContextWindow(req: ModelRequest, contextWindow: number | undefined, provider: string): number {
  const estimatedTokens = estimateRequestTokens(req);
  if (contextWindow && Number.isFinite(contextWindow) && contextWindow > 0 && estimatedTokens > contextWindow) throw new ContextWindowExceededError({ provider, model: req.model, estimatedTokens, contextWindow });
  return estimatedTokens;
}
export function classifySlotFailureReason(c: ClassifiedError): SlotFailureReason {
  if (c.kind === 'context_length' || c.kind === 'aborted') return 'none';
  if (c.billing === true || c.status === 402 || CREDIT_ERROR_RE.test(c.message)) return 'credit';
  if (c.kind === 'auth') return REVOKED_KEY_RE.test(c.message) ? 'revoked' : 'auth';
  if ((c.status === 403 || c.status === 502) && REVOKED_KEY_RE.test(c.message)) return 'revoked';
  // Vendor-specific 5xx codes can fall outside the retry classifier's allowlist.
  if (c.kind === 'unknown' && c.status !== undefined && c.status >= 500 && c.status < 600) return 'transport';
  if (c.kind === 'request' || c.kind === 'unknown') return 'none';
  if (c.kind === 'throttle') return c.retryAfterMs && c.retryAfterMs > 0 ? 'rate' : QUOTA_ERROR_RE.test(c.message) ? 'quota' : 'rate';
  return 'transport';
}

const isAiStudio = (p: string): boolean => { const n = p.trim().toLowerCase(); return n === 'aistudio' || n === 'gemini'; };
const posInt = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) && Math.floor(v) >= 1 ? Math.floor(v) : undefined);

function parseEnvKeyList(raw: string | undefined, provider: string): KeySlotConfig[] {
  const t = raw?.trim();
  if (!t) return [];
  if (!t.startsWith('[')) return t.split(',').map((s) => s.trim()).filter(Boolean).map((apiKey, i) => ({ id: `${provider}-${i + 1}`, apiKey }));
  try {
    const parsed = JSON.parse(t) as unknown;
    return Array.isArray(parsed) ? parsed.flatMap((item, i): KeySlotConfig[] => {
      if (typeof item === 'string' && item.trim()) return [{ id: `${provider}-${i + 1}`, apiKey: item.trim() }];
      if (!item || typeof item !== 'object') return [];
      const o = item as Record<string, unknown>;
      return [{ id: typeof o.id === 'string' && o.id.trim() ? o.id.trim() : `${provider}-${i + 1}`, apiKey: typeof o.apiKey === 'string' ? o.apiKey : undefined, apiKeyEnv: typeof o.apiKeyEnv === 'string' ? o.apiKeyEnv : undefined, baseUrl: typeof o.baseUrl === 'string' ? o.baseUrl : undefined, headers: o.headers && typeof o.headers === 'object' ? (o.headers as Record<string, string>) : undefined }];
    }) : [];
  } catch { return []; }
}
function selectProviderBlock(fileCfg: KeyPoolFileConfig, provider: string): KeyPoolProviderFileConfig | undefined {
  if (fileCfg.providers) {
    const norm = provider.trim().toLowerCase();
    for (const [k, v] of Object.entries(fileCfg.providers)) if (k.trim().toLowerCase() === norm) return v;
    const alias = PROVIDER_ALIASES[norm];
    if (alias && fileCfg.providers[alias]) return fileCfg.providers[alias];
  }
  return Array.isArray(fileCfg.slots) || typeof fileCfg.contextWindow === 'number' ? fileCfg : undefined;
}

export class ProviderKeyPool {
  readonly provider: string; private readonly configPath?: string; private readonly settingsPath?: string; private readonly env: NodeJS.ProcessEnv;
  private readonly now: () => number; private readonly reloadThrottleMs: number; private cfg: PoolTiming;
  private slots: InternalKeySlot[] = []; private lastStatKey: string | null = null; private lastSettingsStatKey: string | null = null; private lastStatCheckAt?: number;
  private reloadCount = 0; private lastReloadAt?: number; private lastReloadError?: string;
  // Pool-wide sequence prevents generation reuse when a slot ID disappears and returns.
  private generation = 0;
  private cursor = 0;
  // Track the actual slot object, so late completions cannot decrement a replacement key.
  private readonly requests = new WeakMap<ResolvedKeySlot, InternalKeySlot>();

  constructor(opts: KeyPoolOptions) {
    this.provider = opts.provider; this.env = opts.env ?? process.env; this.now = opts.now ?? Date.now;
    this.configPath = (opts.configPath ?? this.env.LEAF_PROVIDER_KEYS_FILE?.trim()) || undefined;
    this.settingsPath = this.configPath ? path.join(path.dirname(this.configPath), 'settings.json') : undefined;
    this.reloadThrottleMs = Math.max(0, opts.reloadThrottleMs ?? DEFAULT_RELOAD_THROTTLE_MS);
    this.cfg = { contextWindow: opts.contextWindow === 0 ? 0 : isAiStudio(this.provider) ? DEFAULT_AISTUDIO_CONTEXT_WINDOW : undefined, defaultCooldownMs: DEFAULT_COOLDOWN_MS, quotaCooldownMs: DEFAULT_QUOTA_COOLDOWN_MS, transportCooldownMs: DEFAULT_TRANSPORT_COOLDOWN_MS, maxCooldownMs: DEFAULT_MAX_COOLDOWN_MS, rateForgetMs: DEFAULT_RATE_FORGET_MS, probeTimeoutMs: DEFAULT_PROBE_TIMEOUT_MS, creditLadderMs: DEFAULT_CREDIT_LADDER_MS };
    this.applyTiming(opts);
    if (opts.slots?.length) this.applySlotConfigs(opts.slots);
    if (this.configPath) this.reload(true);
    if (this.slots.length === 0) {
      const normKey = this.provider.trim().toUpperCase().replace(/[^A-Z0-9]/g, '_');
      const envVar = opts.envKeysVar ?? (isAiStudio(this.provider) ? 'LEAF_GEMINI_KEYS' : normKey ? `LEAF_${normKey}_KEYS` : undefined);
      const envSlots = envVar ? parseEnvKeyList(this.env[envVar], this.provider) : [];
      if (envSlots.length > 0) this.applySlotConfigs(envSlots);
    }
  }
  allSlotsLocal(defaultBaseUrl?: string): boolean {
    this.reloadIfChanged();
    return this.slots.length > 0 && this.slots.every(slot => isLoopbackBaseUrl(slot.baseUrl ?? defaultBaseUrl));
  }
  getContextWindow(): number | undefined { this.reloadIfChanged(); return this.cfg.contextWindow; }
  reloadIfChanged(force = false): boolean {
    if (!this.configPath) return false;
    const now = this.now();
    if (!force && this.lastStatCheckAt !== undefined && now >= this.lastStatCheckAt && now - this.lastStatCheckAt < this.reloadThrottleMs) return false;
    this.lastStatCheckAt = now;
    if (this.slots.some((s) => s.state === 'disabled_auth')) {
      const nextSettingsKey = this.readSettingsStatKey();
      if (this.lastSettingsStatKey !== null && nextSettingsKey !== this.lastSettingsStatKey) {
        this.lastSettingsStatKey = nextSettingsKey;
        this.unfreezeAuthDisabledSlots();
      }
    }
    try { const st = fs.statSync(this.configPath); const k = `${st.mtimeMs}:${st.size}`; return k === this.lastStatKey ? false : this.reload(false, k); }
    catch (err) { this.lastReloadError = err instanceof Error ? err.message : String(err); return false; }
  }
  reload(initial = false, precomputedStatKey?: string): boolean {
    if (!this.configPath) return false;
    this.lastStatCheckAt = this.now();
    try {
      const statKey = precomputedStatKey ?? (() => { const s = fs.statSync(this.configPath!); return `${s.mtimeMs}:${s.size}`; })();
      const parsed = JSON.parse(fs.readFileSync(this.configPath, 'utf8')) as KeyPoolFileConfig;
      const block = selectProviderBlock(parsed, this.provider);
      if (!block) { this.lastStatKey = statKey; return false; }
      this.applyTiming({ ...block, contextWindow: block.contextWindow ?? parsed.contextWindow });
      if (Array.isArray(block.slots)) {
        this.applySlotConfigs(block.slots);
        if (!initial && this.allSlotsDisabled()) this.unfreezeAuthDisabledSlots();
      }
      this.lastStatKey = statKey; this.lastReloadError = undefined;
      if (!initial) { this.reloadCount += 1; this.lastReloadAt = this.now(); }
      return true;
    } catch (err) { this.lastReloadError = sanitizeSecretText(err instanceof Error ? err.message : String(err), this.slots.map((s) => s.apiKey)); return false; }
  }
  get singleSlot(): boolean { return this.slots.length <= 1; }
  private nextSlot(now: number, excludeIds?: ReadonlySet<string>): number {
    let best = -1;
    for (let offset = 0; offset < this.slots.length; offset++) {
      const index = (this.cursor + offset) % this.slots.length;
      const slot = this.slots[index]!;
      if (excludeIds?.has(slot.id)) continue;
      // Give an expired lease one recovery probe even under steady low traffic.
      if (this.isExpiredLease(slot, now)) return index;
      if (slot.state === 'active' && (best < 0 || slot.inFlight < this.slots[best]!.inFlight)) best = index;
    }
    return best;
  }
  selectSlot(excludeIds?: ReadonlySet<string>): ResolvedKeySlot {
    this.reloadIfChanged();
    const now = this.now();
    let index = this.nextSlot(now, excludeIds);
    if (index < 0 && !excludeIds?.size && this.reloadIfChanged(true)) index = this.nextSlot(now);
    const reprobingAuth = index < 0 && this.allSlotsDisabled();
    if (reprobingAuth) {
      index = this.slots.findIndex(s => !excludeIds?.has(s.id) &&
        (s.state === 'disabled_auth' || (s.state === 'probing' && s.reprobingAuth && s.probeUntil <= now)));
    }
    if (index >= 0) {
      const s = this.slots[index]!;
      const recovered = s.state !== 'active';
      if (recovered) {
        if (s.state === 'cooldown' && s.cooldownUntil > 0) s.lastCooldownEndedAt = s.cooldownUntil;
        s.generation = ++this.generation;
        s.state = 'probing'; s.reprobingAuth = reprobingAuth; s.cooldownUntil = 0; s.probeUntil = now + this.cfg.probeTimeoutMs;
      }
      s.totalRequests += 1;
      const request = { id: s.id, index, apiKey: s.apiKey, baseUrl: s.baseUrl, headers: s.headers, recoveredFromCooldown: recovered, generation: s.generation };
      // Probes have their own exclusive expiring lease. An abandoned probe must
      // never leave a permanent load count after its successor takes over, nor
      // advance the active-slot cursor past the slot being probed.
      if (!recovered) {
        this.cursor = (index + 1) % this.slots.length;
        s.inFlight++;
        this.requests.set(request, s);
      }
      return request;
    }
    const snap = this.snapshot();
    // Report actual lease times. The retry policy also accounts for active slots excluded this pass.
    let minRemaining: number | undefined;
    for (const s of this.slots) {
      const rem = s.state === 'cooldown' && s.cooldownUntil > now ? s.cooldownUntil - now : s.state === 'probing' && s.probeUntil > now ? s.probeUntil - now : 0;
      if (rem > 0) minRemaining = minRemaining === undefined ? rem : Math.min(minRemaining, rem);
    }
    const nonDisabled = snap.slots.filter((s) => s.state !== 'disabled_auth' && s.state !== 'disabled_revoked');
    const allAuth = snap.slots.length > 0 && nonDisabled.length === 0;
    const allTransport = nonDisabled.length > 0 && !nonDisabled.some((s) => s.state === 'active') && nonDisabled.every((s) => s.lastFailureReason === 'transport');
    const transportStatus = allTransport ? nonDisabled.find((s) => s.lastFailureStatus !== undefined)?.lastFailureStatus : undefined;
    const reason = this.slots.length === 0 ? 'no_slots_configured'
      : allAuth ? 'all_auth_failed'
      : allTransport ? (transportStatus ? `upstream_http_${transportStatus}` : 'upstream_network_error')
      : 'all_slots_unavailable';
    throw new KeyPoolExhaustedError({ provider: this.provider, retryAfterMs: minRemaining, slots: snap.slots, reason });
  }
  private finishRequest(slot: ResolvedKeySlot): void {
    const owner = this.requests.get(slot);
    if (owner) {
      this.requests.delete(slot);
      owner.inFlight--;
    }
  }
  releaseProbe(slot: ResolvedKeySlot): void {
    this.finishRequest(slot);
    const s = this.slots.find(x => x.id === slot.id);
    if (s?.state === 'probing' && s.generation === slot.generation) {
      if (s.reprobingAuth) { s.state = 'disabled_auth'; s.reprobingAuth = false; }
      s.probeUntil = 0;
    }
  }
  markSuccess(slot: ResolvedKeySlot): void {
    this.finishRequest(slot);
    const index = this.slots.findIndex(x => x.id === slot.id);
    const s = index >= 0 ? this.slots[index] : undefined;
    if (!s || s.generation !== slot.generation) return;
    const now = this.now();
    // Expiry permits a successor. Only a generation change proves one took over.
    if (s.state === 'probing' && !slot.recoveredFromCooldown) return;
    const recoveredFromProbe = s.state === 'probing';
    this.resetHealth(s, false);
    s.lastSuccessAt = now;
    if (recoveredFromProbe) this.cursor = index;
  }
  resetSlot(slotId: string): boolean {
    const s = this.slots.find(x => x.id === slotId);
    if (!s) return false;
    s.generation = ++this.generation;
    this.resetHealth(s, true);
    return true;
  }
  markFailure(slot: string | ResolvedKeySlot, classified: ClassifiedError): { failover: boolean; newState: KeySlotState; reason: SlotFailureReason } {
    if (typeof slot !== 'string') this.finishRequest(slot);
    const slotId = typeof slot === 'string' ? slot : slot.id;
    const s = this.slots.find(x => x.id === slotId);
    if (!s) return { failover: false, newState: 'disabled_auth', reason: 'none' };
    const reason = classifySlotFailureReason(classified);
    // A stale request may still fail over, but cannot settle a different probe or replacement key.
    if (typeof slot !== 'string' && slot.generation !== s.generation) {
      return { failover: reason !== 'none', newState: s.state, reason };
    }
    if (reason === 'none') {
      if (s.state === 'probing') { if (s.reprobingAuth) { s.state = 'disabled_auth'; s.reprobingAuth = false; } s.probeUntil = 0; }
      return { failover: false, newState: s.state, reason };
    }
    const now = this.now();
    s.generation = ++this.generation;
    if (reason === 'rate' && s.lastCooldownEndedAt > 0 && now - s.lastCooldownEndedAt >= this.cfg.rateForgetMs) s.consecutiveFailures = 0;
    s.reprobingAuth = false; s.probeUntil = 0; s.totalFailures += 1; s.consecutiveFailures += 1; s.lastFailureAt = now; s.lastFailureReason = reason; s.lastFailureStatus = classified.status;
    s.lastError = sanitizeSecretText(classified.message, this.slots.map((x) => x.apiKey)).slice(0, 300);
    if (reason === 'auth' || reason === 'revoked') {
      s.state = reason === 'revoked' ? 'disabled_revoked' : 'disabled_auth';
      if (s.state === 'disabled_auth' && this.lastSettingsStatKey === null) this.lastSettingsStatKey = this.readSettingsStatKey();
      s.cooldownUntil = 0;
      return { failover: true, newState: s.state, reason };
    }
    s.state = 'cooldown'; s.cooldownUntil = now + this.computeCooldownMs(s, reason, classified.retryAfterMs);
    return { failover: true, newState: s.state, reason };
  }
  snapshot(): KeyPoolSnapshot {
    this.reloadIfChanged();
    const now = this.now();
    const activeSlotId = this.slots[this.nextSlot(now)]?.id ?? null;
    let availableSlots = 0;
    const slots: KeySlotSnapshot[] = this.slots.map((s, index) => {
      const state: KeySlotState = s.state === 'probing' && s.reprobingAuth && s.probeUntil <= now
        ? 'disabled_auth'
        : this.isExpiredLease(s, now) ? 'active' : s.state;
      if (state === 'active') availableSlots += 1;
      return {
        id: s.id, index, state, keyFingerprint: redactApiKey(s.apiKey), cooldownUntil: state === 'cooldown' ? s.cooldownUntil : 0, cooldownRemainingMs: state === 'cooldown' ? Math.max(0, s.cooldownUntil - now) : 0,
        consecutiveFailures: s.consecutiveFailures, creditRung: s.creditRung, totalRequests: s.totalRequests, totalFailures: s.totalFailures,
        ...(s.lastFailureReason !== undefined ? { lastFailureReason: s.lastFailureReason } : {}), ...(s.lastFailureStatus !== undefined ? { lastFailureStatus: s.lastFailureStatus } : {}), ...(s.lastError !== undefined ? { lastError: s.lastError } : {}), ...(s.lastSuccessAt !== undefined ? { lastSuccessAt: s.lastSuccessAt } : {}), ...(s.lastFailureAt !== undefined ? { lastFailureAt: s.lastFailureAt } : {}),
      };
    });
    return { provider: this.provider, ...(this.cfg.contextWindow !== undefined ? { contextWindow: this.cfg.contextWindow } : {}), activeSlotId, totalSlots: slots.length, availableSlots, reloadCount: this.reloadCount, ...(this.lastReloadAt !== undefined ? { lastReloadAt: this.lastReloadAt } : {}), ...(this.lastReloadError !== undefined ? { lastReloadError: this.lastReloadError } : {}), slots };
  }
  private readSettingsStatKey(): string {
    if (!this.settingsPath) return 'none';
    try { const st = fs.statSync(this.settingsPath); return `${st.mtimeMs}:${st.size}`; } catch { return 'missing'; }
  }
  private allSlotsDisabled(): boolean {
    return this.slots.length > 0 && this.slots.every((s) => s.state === 'disabled_auth' || s.state === 'disabled_revoked' || (s.state === 'probing' && Boolean(s.reprobingAuth)));
  }
  private unfreezeAuthDisabledSlots(): void {
    for (const s of this.slots) {
      if (s.state === 'disabled_auth' || (s.state === 'probing' && s.reprobingAuth)) {
        s.generation = ++this.generation;
        this.resetHealth(s, false);
      }
    }
  }
  private applyTiming(src: Omit<KeyPoolProviderFileConfig, 'creditLadderMs'> & { creditLadderMs?: readonly number[] }): void {
    for (const k of TIMING_KEYS) { const v = posInt(src[k]); if (v !== undefined) this.cfg[k] = v; }
    this.cfg.maxCooldownMs = Math.max(this.cfg.defaultCooldownMs, this.cfg.maxCooldownMs);
    if (Array.isArray(src.creditLadderMs)) {
      const ladder = src.creditLadderMs.filter((n) => typeof n === 'number' && Number.isFinite(n) && n > 0);
      if (ladder.length > 0) this.cfg.creditLadderMs = ladder;
    }
  }
  private isExpiredLease(s: InternalKeySlot, now: number): boolean { return (s.state === 'cooldown' && s.cooldownUntil <= now) || (s.state === 'probing' && !s.reprobingAuth && s.probeUntil <= now); }
  private resetHealth(s: InternalKeySlot, full: boolean): void {
    s.state = 'active'; s.reprobingAuth = false; s.cooldownUntil = 0; s.probeUntil = 0; s.consecutiveFailures = 0; s.creditRung = 0;
    if (full) { s.lastCooldownEndedAt = 0; s.lastFailureReason = undefined; s.lastFailureStatus = undefined; s.lastError = undefined; }
  }
  private computeCooldownMs(s: InternalKeySlot, reason: 'rate' | 'quota' | 'credit' | 'transport', retryAfterMs?: number): number {
    if (reason === 'credit') { const r = Math.min(s.creditRung, this.cfg.creditLadderMs.length - 1); s.creditRung += 1; return this.cfg.creditLadderMs[r]!; }
    const vendor = retryAfterMs && retryAfterMs > 0 ? Math.max(1, Math.ceil(retryAfterMs)) : undefined;
    const exp = 2 ** Math.max(0, s.consecutiveFailures - 1);
    const cap = reason === 'transport' ? Math.min(this.cfg.maxCooldownMs, MAX_TRANSPORT_COOLDOWN_MS) : MAX_VENDOR_RETRY_AFTER_MS;
    if (vendor) return Math.min(cap, vendor);
    return reason === 'quota' ? this.cfg.quotaCooldownMs : Math.min(reason === 'transport' ? cap : this.cfg.maxCooldownMs, (reason === 'transport' ? this.cfg.transportCooldownMs : this.cfg.defaultCooldownMs) * exp);
  }
  private applySlotConfigs(configs: readonly KeySlotConfig[]): void {
    const byId = new Map(this.slots.map((s) => [s.id, s]));
    this.slots = configs.flatMap((cfg, i): InternalKeySlot[] => {
      if (!cfg || typeof cfg !== 'object') return [];
      const rawKey = typeof cfg.apiKey === 'string' ? cfg.apiKey.trim() : '';
      const envName = typeof cfg.apiKeyEnv === 'string' ? cfg.apiKeyEnv.trim() : '';
      const apiKey = rawKey || (envName ? this.env[envName]?.trim() ?? '' : '');
      if (!apiKey) return [];
      const id = (typeof cfg.id === 'string' ? cfg.id.trim() : '') || `${this.provider}-${i + 1}`;
      const prev = byId.get(id);
      if (prev && prev.apiKey === apiKey) {
        if (prev.baseUrl === cfg.baseUrl && JSON.stringify(prev.headers) === JSON.stringify(cfg.headers)) return [prev];
        return [{ ...prev, inFlight: 0, baseUrl: cfg.baseUrl, headers: cfg.headers, generation: ++this.generation,
          state: 'active', reprobingAuth: false, cooldownUntil: 0, probeUntil: 0, consecutiveFailures: 0, creditRung: 0 }];
      }
      return [{ id, apiKey, inFlight: 0, baseUrl: cfg.baseUrl, headers: cfg.headers, generation: ++this.generation,
        state: 'active', cooldownUntil: 0, probeUntil: 0, lastCooldownEndedAt: 0, consecutiveFailures: 0, creditRung: 0, totalRequests: 0, totalFailures: 0 }];
    });
  }
}

export interface KeyPoolModelProviderOptions {
  baseProvider?: ModelProvider;
  defaultBaseUrl?: string;
  kind: 'openai' | 'anthropic' | 'gemini' | 'custom'; pool: ProviderKeyPool;
  createSlotProvider: (slot: ResolvedKeySlot, contextWindow: number | undefined, singleSlot: boolean) => ModelProvider;
  onFailover?: (info: { fromSlotId: string; reason: ClassifiedError; slotReason: SlotFailureReason; newState: KeySlotState }) => void;
}
export class KeyPoolModelProvider implements ModelProvider {
  readonly baseProvider?: ModelProvider;
  private readonly defaultBaseUrl?: string;
  get localFree() { return this.pool.allSlotsLocal(this.defaultBaseUrl); }
  readonly kind: 'openai' | 'anthropic' | 'gemini' | 'custom'; readonly pool: ProviderKeyPool;
  private readonly createSlotProvider: KeyPoolModelProviderOptions['createSlotProvider'];
  private readonly onFailover?: KeyPoolModelProviderOptions['onFailover'];
  private readonly providerCache = new Map<string, { sig: string; provider: ModelProvider }>();
  constructor(opts: KeyPoolModelProviderOptions) { this.baseProvider = opts.baseProvider; this.defaultBaseUrl = opts.defaultBaseUrl; this.kind = opts.kind; this.pool = opts.pool; this.createSlotProvider = opts.createSlotProvider; this.onFailover = opts.onFailover; }
  async generate(req: ModelRequest, signal?: AbortSignal): Promise<ModelResponse> {
    const checkAbort = () => { if (signal?.aborted) { const e = new Error('The operation was aborted'); e.name = 'AbortError'; throw e; } };
    checkAbort();
    const contextWindow = this.pool.getContextWindow();
    enforceContextWindow(req, contextWindow, this.pool.provider);
    const stream = trackStreamAttempts(req);
    for (const attempted = new Set<string>(); ; ) {
      checkAbort();
      const slot = this.pool.selectSlot(attempted); attempted.add(slot.id);
      try {
        stream.reset();
        const res = await this.getOrCreateSlotProvider(slot, contextWindow).generate(stream.request, signal);
        this.pool.markSuccess(slot);
        return res;
      } catch (err) {
        if (signal?.aborted) { this.pool.releaseProbe(slot); throw err; }
        const classified = classifyError(err, this.pool.provider);
        const decision = this.pool.markFailure(slot, classified);
        if (!decision.failover) throw err;
        this.onFailover?.({ fromSlotId: slot.id, reason: classified, slotReason: decision.reason, newState: decision.newState });
      }
    }
  }
  getOrCreateSlotProvider(slot: ResolvedKeySlot, contextWindow: number | undefined): ModelProvider {
    const singleSlot = this.pool.singleSlot;
    const sig = `${slot.apiKey}\0${slot.baseUrl ?? ''}\0${slot.headers ? JSON.stringify(slot.headers) : ''}\0${contextWindow ?? ''}\0${singleSlot}`;
    const cached = this.providerCache.get(slot.id);
    if (cached?.sig === sig) return cached.provider;
    const provider = this.createSlotProvider(slot, contextWindow, singleSlot);
    this.providerCache.set(slot.id, { sig, provider }); return provider;
  }
}
