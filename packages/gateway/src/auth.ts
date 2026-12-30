import crypto from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import net from 'node:net';
import { timingSafeEqualStr } from '../../platform/src/timing-safe.ts';
import { verifyRootToken } from '../../kernel/src/protocol/root-policy.ts';
import { isLoopbackAddress } from './loopback.ts';
import type { GatewayConfig, TrustProxySetting } from './config.ts';
import type { DeliverableCapScope } from './deliverables/types.ts';

export type AuthLevel = 'public' | 'read' | 'user' | 'owner';
export type SessionRole = 'local' | 'owner' | 'editor' | 'anonymous';
export type RevocableSessionRole = 'owner' | 'editor';

export interface PersistedRevokedSessionEntry {
  role: RevocableSessionRole;
  fingerprint: string;
  capBinding: string;
  issuedAtMs: number;
  expiresAtMs: number;
}

export interface PersistedRevocationState {
  entries: PersistedRevokedSessionEntry[];
  watermarks: Partial<Record<RevocableSessionRole, number>>;
}

export interface SessionRevocationStore {
  loadRevocationState(secretId: string, nowMs?: number): PersistedRevocationState;
  upsertRevokedSession(secretId: string, entry: PersistedRevokedSessionEntry): void;
  evictRevokedSessions(
    secretId: string,
    role: RevocableSessionRole,
    fingerprints: readonly string[],
    revokedBeforeMs: number,
    nowMs?: number,
  ): void;
  pruneExpiredRevocations(secretId: string, nowMs: number, sessionMaxAgeMs: number): void;
}

export interface SessionState {
  signedIn: boolean;
  needSignIn: boolean;
  mode: SessionRole;
  role: SessionRole;
}

const SESSION_COOKIE = 'leaf_session';
const SESSION_MAX_AGE_SECONDS = 30 * 24 * 3600;
const SESSION_MAX_AGE_MS = SESSION_MAX_AGE_SECONDS * 1000;
const SESSION_FUTURE_SKEW_MS = 60_000;

export const DEFAULT_LOGIN_MAX_FAILURES = 10;
export const DEFAULT_LOGIN_RATE_LIMIT_WINDOW_MS = 5 * 60 * 1000;
export const MAX_REVOKED_SESSION_TOKENS = 8192;
const MAX_LOGIN_RATE_LIMIT_KEYS = 4096;
const MAX_KNOWN_TOKEN_META = 4096;
const SESSION_NONCE_RE = /^[0-9a-f]{16,64}$/i;

export interface InspectSessionResult {
  session: SessionState;
  rateLimited: boolean;
  retryAfterSec?: number;
  sessionTokenId?: string;
  sessionIssuedAtMs?: number;
  sessionExpiresAtMs?: number;
}

export function computeSessionCapBinding(sessionSecret: string, sessionTokenId: string): string {
  return crypto
    .createHmac('sha256', sessionSecret)
    .update(`deliverable-cap-session:${sessionTokenId}`)
    .digest('hex')
    .slice(0, 24);
}

export function computeCredentialCapBinding(
  sessionSecret: string,
  role: 'owner' | 'editor',
  credential: string,
): string {
  return crypto
    .createHmac('sha256', sessionSecret)
    .update(`deliverable-cap-cred:${role}:${credential}`)
    .digest('hex')
    .slice(0, 24);
}

export function computeCredentialSessionTokenId(
  sessionSecret: string,
  role: 'owner' | 'editor',
  credential: string,
): string {
  return `cred:${role}:${computeCredentialCapBinding(sessionSecret, role, credential)}`;
}

export interface GatewayAuthOptions {
  rootActorId?: () => string;
  maxRevokedTokens?: number;
  revocationStore?: SessionRevocationStore | null;
  now?: () => number;
}

interface RoleRevocationPartition {
  tokens: Map<string, PersistedRevokedSessionEntry>;
  capBindings: Map<string, number>;
  revokedBeforeMs: number;
}

interface SessionCloseHookRecord {
  role?: RevocableSessionRole;
  issuedAtMs?: number;
  hooks: Set<() => void>;
}

function computeRevocationSecretId(sessionSecret: string): string {
  return crypto
    .createHash('sha256')
    .update(`leaf-session-revocation-ns:${sessionSecret}`)
    .digest('hex')
    .slice(0, 24);
}

export type LoginRateLimitCheck =
  | { allowed: true }
  | { allowed: false; retryAfterSec: number };

export function parsePositiveIntEnv(
  env: NodeJS.ProcessEnv | undefined,
  key: string,
  fallback: number,
): number {
  const raw = env?.[key]?.trim();
  if (!raw) return fallback;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n >= 1 ? n : fallback;
}

export function parseNonNegativeIntEnv(
  env: NodeJS.ProcessEnv | undefined,
  key: string,
  fallback: number,
): number {
  const raw = env?.[key]?.trim();
  if (!raw) return fallback;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

type AuthRequest = Pick<IncomingMessage, 'headers' | 'socket' | 'url' | 'method'>;

const requestTrustProxy = new WeakMap<AuthRequest, TrustProxySetting>();
// Keep the operator-configured public origin attached to each request. A
// reverse proxy may rewrite Host to its loopback upstream authority.
const requestConsoleOrigin = new WeakMap<AuthRequest, string | null>();

const localHttpsOrigins = new WeakSet<AuthRequest>();

export function setRequestTrustProxy(req: AuthRequest, config: GatewayConfig): void {
  requestTrustProxy.set(req, config.trustProxy);
  requestConsoleOrigin.set(req, normalizeConfiguredOrigin(config.consoleBaseUrl));
  if (!config.autoLoopbackHttps || !isLoopbackAddress(req.socket?.remoteAddress) ||
      req.headers['x-forwarded-proto']?.toString().trim().toLowerCase() !== 'https') return;
  // Only infer the public origin for a local TLS terminator. A local process
  // cannot use XFF to select a rate-limit bucket or gain local-only privileges.
  const host = req.headers['x-forwarded-host'] ?? req.headers.host;
  if (typeof host !== 'string' || /[\s,/?#@\\]/.test(host)) return;
  try {
    const authority = new URL('https://' + host);
    if (!isLoopbackAddress(authority.hostname) ||
        (req.headers['x-forwarded-for'] && req.headers.origin === authority.origin)) localHttpsOrigins.add(req);
  } catch { /* Origin validation rejects malformed authorities. */ }
}

function normalizeConfiguredOrigin(raw: string | null | undefined): string | null {
  if (!raw?.trim()) return null;
  try {
    const parsed = new URL(raw.trim());
    if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.username || parsed.password) return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

export function getRequestConsoleOrigin(req: AuthRequest): string | null {
  return requestConsoleOrigin.get(req) ?? null;
}

export function trustsForwardedOrigin(req: AuthRequest, trustProxy?: TrustProxySetting): boolean {
  return localHttpsOrigins.has(req) || isTrustedProxyRequest(req, trustProxy);
}

function normalizeIpToken(raw: string | undefined | null): string | null {
  if (!raw) return null;
  let token = raw.trim();
  if (!token || token.length > 64) return null;
  if (token.startsWith('[')) {
    const closeIdx = token.indexOf(']');
    if (closeIdx > 1) {
      token = token.slice(1, closeIdx);
    }
  } else {
    // Strip IPv4 :port suffix (e.g. 203.0.113.5:54321) without breaking IPv6 addresses
    const firstColon = token.indexOf(':');
    if (firstColon > 0 && token.indexOf(':', firstColon + 1) === -1) {
      token = token.slice(0, firstColon);
    }
  }
  const lower = token.toLowerCase();
  const normalized = lower.startsWith('::ffff:') ? lower.slice(7) : lower;
  return net.isIP(normalized) ? normalized : null;
}

export function isTrustedProxyRequest(
  req?: AuthRequest,
  trustProxy?: TrustProxySetting,
): boolean {
  if (!req) return false;
  const effective = trustProxy ?? requestTrustProxy.get(req);
  if (effective === true) return true;
  return effective === 'loopback' && isLoopbackAddress(req.socket?.remoteAddress);
}

export function resolveClientIp(
  req?: AuthRequest,
  trustProxy?: TrustProxySetting,
): string {
  const remoteIp =
    normalizeIpToken((req?.socket as { remoteAddress?: string } | undefined)?.remoteAddress) ??
    'unknown';
  if (!req || !isTrustedProxyRequest(req, trustProxy)) {
    return remoteIp;
  }
  const rawXff = req.headers['x-forwarded-for'];
  const headerVal = typeof rawXff === 'string' ? rawXff : Array.isArray(rawXff) ? rawXff.join(',') : undefined;
  if (headerVal) {
    const parts = headerVal.split(',');
    for (let i = parts.length - 1; i >= 0; i -= 1) {
      const ip = normalizeIpToken(parts[i]);
      if (ip) return ip;
    }
  }
  return remoteIp;
}

export function isSecureRequest(
  req?: AuthRequest,
  trustProxy?: TrustProxySetting,
): boolean {
  if (!req) return false;
  if ((req.socket as { encrypted?: boolean } | undefined)?.encrypted) return true;
  if (!trustsForwardedOrigin(req, trustProxy)) return false;
  const xfp = req.headers['x-forwarded-proto'];
  if (typeof xfp === 'string') {
    const first = xfp.split(',')[0]?.trim().toLowerCase();
    if (first === 'https') return true;
  } else if (Array.isArray(xfp) && xfp[0]) {
    const first = xfp[0].split(',')[0]?.trim().toLowerCase();
    if (first === 'https') return true;
  }
  return false;
}

function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    const key = part.slice(0, eq).trim();
    const val = part.slice(eq + 1).trim();
    if (!key) continue;
    try {
      out[key] = decodeURIComponent(val);
    } catch {
      // Gracefully ignore malformed percent-encoding instead of throwing URIError (HTTP 502)
    }
  }
  return out;
}

export class GatewayAuth {
  private readonly rootActorId: () => string;
  private readonly config: GatewayConfig;
  private readonly env?: NodeJS.ProcessEnv;
  private readonly maxRevokedTokens: number;
  private readonly revocationStore: SessionRevocationStore | null;
  private readonly revocationSecretId: string;
  private readonly nowFn: () => number;
  private readonly authFailuresByIp = new Map<string, number[]>();
  private inspectedRequests = new WeakMap<AuthRequest, InspectSessionResult>();
  private readonly revocations: Record<RevocableSessionRole, RoleRevocationPartition> = {
    owner: { tokens: new Map(), capBindings: new Map(), revokedBeforeMs: 0 },
    editor: { tokens: new Map(), capBindings: new Map(), revokedBeforeMs: 0 },
  };
  private readonly sessionCloseHooks = new Map<string, SessionCloseHookRecord>();
  private readonly knownTokenMeta = new Map<string, { role: RevocableSessionRole; issuedAtMs: number }>();
  private readonly lastIssuedAtByRole: Record<RevocableSessionRole, number> = { owner: 0, editor: 0 };

  constructor(config: GatewayConfig, env?: NodeJS.ProcessEnv, opts?: GatewayAuthOptions) {
    this.rootActorId = opts?.rootActorId ?? (() => 'root');
    this.config = config;
    this.env = env;
    this.maxRevokedTokens =
      typeof opts?.maxRevokedTokens === 'number' && Number.isFinite(opts.maxRevokedTokens) && opts.maxRevokedTokens >= 1
        ? Math.floor(opts.maxRevokedTokens)
        : MAX_REVOKED_SESSION_TOKENS;
    this.revocationStore = opts?.revocationStore ?? null;
    this.revocationSecretId = computeRevocationSecretId(config.sessionSecret);
    this.nowFn = opts?.now ?? Date.now;
    this.hydratePersistedRevocations(this.nowFn());
  }

  private hydratePersistedRevocations(nowMs = Date.now()): void {
    if (!this.revocationStore) return;
    let state: PersistedRevocationState;
    try {
      state = this.revocationStore.loadRevocationState(this.revocationSecretId, nowMs);
    } catch {
      return;
    }
    for (const role of ['owner', 'editor'] as const) {
      const wm = state.watermarks[role];
      if (typeof wm === 'number' && Number.isFinite(wm) && wm > 0 && wm + SESSION_MAX_AGE_MS > nowMs) {
        this.revocations[role].revokedBeforeMs = wm;
      }
    }
    for (const entry of state.entries) {
      if (entry.role !== 'owner' && entry.role !== 'editor') continue;
      if (entry.expiresAtMs <= nowMs) continue;
      const part = this.revocations[entry.role];
      if (part.revokedBeforeMs > 0 && entry.issuedAtMs <= part.revokedBeforeMs) continue;
      part.tokens.set(entry.fingerprint, entry);
      part.capBindings.set(entry.capBinding, entry.expiresAtMs);
    }
    this.enforcePartitionCapacity('owner', nowMs);
    this.enforcePartitionCapacity('editor', nowMs);
  }

  private resolveRateLimitEnv(env?: NodeJS.ProcessEnv): NodeJS.ProcessEnv | undefined {
    return env ?? this.env ?? process.env;
  }

  private checkLoginRateLimitForIp(
    clientIp: string,
    env?: NodeJS.ProcessEnv,
    nowMs = Date.now(),
  ): LoginRateLimitCheck {
    const effectiveEnv = this.resolveRateLimitEnv(env);
    const maxFailures = parsePositiveIntEnv(
      effectiveEnv,
      'LEAF_LOGIN_MAX_FAILURES',
      DEFAULT_LOGIN_MAX_FAILURES,
    );
    const windowMs = parsePositiveIntEnv(
      effectiveEnv,
      'LEAF_LOGIN_RATE_LIMIT_WINDOW_MS',
      DEFAULT_LOGIN_RATE_LIMIT_WINDOW_MS,
    );
    const cutoff = nowMs - windowMs;
    const existing = this.authFailuresByIp.get(clientIp);
    if (!existing || existing.length === 0) return { allowed: true };
    const active = existing.filter((ts) => ts > cutoff);
    if (active.length === 0) {
      this.authFailuresByIp.delete(clientIp);
      return { allowed: true };
    }
    if (active.length !== existing.length) {
      this.authFailuresByIp.set(clientIp, active);
    }
    if (active.length >= maxFailures) {
      const oldest = active[0]!;
      const retryAfterSec = Math.max(1, Math.ceil((oldest + windowMs - nowMs) / 1000));
      return { allowed: false, retryAfterSec };
    }
    return { allowed: true };
  }

  private recordLoginFailureForIp(
    clientIp: string,
    env?: NodeJS.ProcessEnv,
    nowMs = Date.now(),
  ): void {
    const effectiveEnv = this.resolveRateLimitEnv(env);
    const windowMs = parsePositiveIntEnv(
      effectiveEnv,
      'LEAF_LOGIN_RATE_LIMIT_WINDOW_MS',
      DEFAULT_LOGIN_RATE_LIMIT_WINDOW_MS,
    );
    const cutoff = nowMs - windowMs;
    const active = (this.authFailuresByIp.get(clientIp) ?? []).filter((ts) => ts > cutoff);
    active.push(nowMs);
    this.authFailuresByIp.delete(clientIp);
    if (this.authFailuresByIp.size >= MAX_LOGIN_RATE_LIMIT_KEYS) {
      const oldestKey = this.authFailuresByIp.keys().next().value;
      if (oldestKey !== undefined) this.authFailuresByIp.delete(oldestKey);
    }
    this.authFailuresByIp.set(clientIp, active);
  }

  checkLoginRateLimit(
    req: AuthRequest,
    env?: NodeJS.ProcessEnv,
    nowMs = this.nowFn(),
  ): LoginRateLimitCheck {
    const clientIp = resolveClientIp(req, this.config.trustProxy);
    return this.checkLoginRateLimitForIp(clientIp, env, nowMs);
  }

  recordLoginFailure(
    req: AuthRequest,
    env?: NodeJS.ProcessEnv,
    nowMs = this.nowFn(),
  ): void {
    const clientIp = resolveClientIp(req, this.config.trustProxy);
    this.recordLoginFailureForIp(clientIp, env, nowMs);
  }

  clearLoginFailures(_req: AuthRequest): void {
    // No-op: successful authentication (especially via lower-privilege editorToken)
    // must never wipe sliding-window authentication failures for the client IP; failures expire
    // naturally via DEFAULT_LOGIN_RATE_LIMIT_WINDOW_MS.
  }

  private recordKnownTokenMeta(fingerprint: string, role: RevocableSessionRole, issuedAtMs: number): void {
    this.knownTokenMeta.delete(fingerprint);
    if (this.knownTokenMeta.size >= MAX_KNOWN_TOKEN_META) {
      const oldestKey = this.knownTokenMeta.keys().next().value;
      if (oldestKey !== undefined) this.knownTokenMeta.delete(oldestKey);
    }
    this.knownTokenMeta.set(fingerprint, { role, issuedAtMs });
    const hookEntry = this.sessionCloseHooks.get(fingerprint);
    if (hookEntry && hookEntry.role === undefined) {
      hookEntry.role = role;
      hookEntry.issuedAtMs = issuedAtMs;
    }
  }

  signSessionToken(role: 'owner' | 'editor', explicitNowMs?: number): string {
    let issuedAtMs: number;
    if (explicitNowMs !== undefined) {
      issuedAtMs = explicitNowMs;
    } else {
      const baseNow = this.nowFn();
      const watermark = this.revocations[role].revokedBeforeMs;
      issuedAtMs =
        watermark >= baseNow && watermark - baseNow < Math.floor(SESSION_FUTURE_SKEW_MS / 2)
          ? watermark + 1
          : baseNow;
    }
    this.lastIssuedAtByRole[role] = Math.max(this.lastIssuedAtByRole[role], issuedAtMs);
    const nonce = crypto.randomBytes(8).toString('hex');
    const payload = `${role}.${issuedAtMs}.${nonce}`;
    const sig = crypto
      .createHmac('sha256', this.config.sessionSecret)
      .update(payload)
      .digest('hex');
    const token = `${payload}.${sig}`;
    const fingerprint = crypto.createHash('sha256').update(token).digest('hex');
    this.recordKnownTokenMeta(fingerprint, role, issuedAtMs);
    return token;
  }

  private parseVerifiedSessionToken(
    token: string,
    nowMs = this.nowFn(),
  ): { role: 'owner' | 'editor'; issuedAtMs: number; expiresAtMs: number; fingerprint: string } | null {
    const parts = token.split('.');
    let role: string;
    let ts: string;
    let sig: string;
    let payload: string;
    if (parts.length === 3) {
      [role, ts, sig] = parts as [string, string, string];
      payload = `${role}.${ts}`;
    } else if (parts.length === 4) {
      const [pRole, pTs, nonce, pSig] = parts as [string, string, string, string];
      if (!SESSION_NONCE_RE.test(nonce)) return null;
      role = pRole;
      ts = pTs;
      sig = pSig;
      payload = `${role}.${ts}.${nonce}`;
    } else {
      return null;
    }
    if (role !== 'owner' && role !== 'editor') return null;
    if (!/^\d+$/.test(ts)) return null;
    const issuedAtMs = Number(ts);
    if (!Number.isSafeInteger(issuedAtMs)) return null;
    const expected = crypto
      .createHmac('sha256', this.config.sessionSecret)
      .update(payload)
      .digest('hex');
    if (!timingSafeEqualStr(sig, expected)) return null;
    const ageMs = nowMs - issuedAtMs;
    if (ageMs < -SESSION_FUTURE_SKEW_MS || ageMs > SESSION_MAX_AGE_MS) return null;
    const fingerprint = crypto.createHash('sha256').update(token).digest('hex');
    this.recordKnownTokenMeta(fingerprint, role, issuedAtMs);
    return {
      role,
      issuedAtMs,
      expiresAtMs: issuedAtMs + SESSION_MAX_AGE_MS,
      fingerprint,
    };
  }

  private isIssuedAtRevokedByWatermark(role: RevocableSessionRole, issuedAtMs: number, nowMs = this.nowFn()): boolean {
    const part = this.revocations[role];
    if (part.revokedBeforeMs <= 0) return false;
    if (part.revokedBeforeMs + SESSION_MAX_AGE_MS <= nowMs) {
      part.revokedBeforeMs = 0;
      return false;
    }
    return issuedAtMs <= part.revokedBeforeMs;
  }

  private isParsedTokenRevoked(
    parsed: { role: RevocableSessionRole; issuedAtMs: number; fingerprint: string },
    nowMs = this.nowFn(),
  ): boolean {
    if (this.isIssuedAtRevokedByWatermark(parsed.role, parsed.issuedAtMs, nowMs)) return true;
    const part = this.revocations[parsed.role];
    const entry = part.tokens.get(parsed.fingerprint);
    if (!entry) return false;
    if (entry.expiresAtMs <= nowMs) {
      part.tokens.delete(parsed.fingerprint);
      part.capBindings.delete(entry.capBinding);
      return false;
    }
    return true;
  }

  private isTokenFingerprintRevoked(fingerprint: string, nowMs = this.nowFn()): boolean {
    for (const role of ['owner', 'editor'] as const) {
      const part = this.revocations[role];
      const entry = part.tokens.get(fingerprint);
      if (!entry) continue;
      if (entry.expiresAtMs <= nowMs) {
        part.tokens.delete(fingerprint);
        part.capBindings.delete(entry.capBinding);
        continue;
      }
      return true;
    }
    return false;
  }

  private prunePartitionExpired(role: RevocableSessionRole, nowMs = Date.now()): boolean {
    const part = this.revocations[role];
    let pruned = false;
    if (part.revokedBeforeMs > 0 && part.revokedBeforeMs + SESSION_MAX_AGE_MS <= nowMs) {
      part.revokedBeforeMs = 0;
      pruned = true;
    }
    for (const [fp, entry] of part.tokens) {
      if (entry.expiresAtMs <= nowMs) {
        part.tokens.delete(fp);
        part.capBindings.delete(entry.capBinding);
        pruned = true;
      }
    }
    for (const [binding, exp] of part.capBindings) {
      if (exp <= nowMs) {
        part.capBindings.delete(binding);
        pruned = true;
      }
    }
    return pruned;
  }

  private pruneExpiredRevokedTokens(nowMs = Date.now()): void {
    const prunedOwner = this.prunePartitionExpired('owner', nowMs);
    const prunedEditor = this.prunePartitionExpired('editor', nowMs);
    if ((prunedOwner || prunedEditor) && this.revocationStore) {
      try {
        this.revocationStore.pruneExpiredRevocations(this.revocationSecretId, nowMs, SESSION_MAX_AGE_MS);
      } catch {
        // Best-effort DB prune
      }
    }
  }

  private enforcePartitionCapacity(role: RevocableSessionRole, nowMs = Date.now()): void {
    const part = this.revocations[role];
    if (part.tokens.size <= this.maxRevokedTokens) return;
    if (this.prunePartitionExpired(role, nowMs) && this.revocationStore) {
      try {
        this.revocationStore.pruneExpiredRevocations(this.revocationSecretId, nowMs, SESSION_MAX_AGE_MS);
      } catch {
        // Best-effort DB prune
      }
    }
    if (part.tokens.size <= this.maxRevokedTokens) return;
    const evictedFingerprints: string[] = [];
    while (part.tokens.size > this.maxRevokedTokens) {
      let earliestEntry: PersistedRevokedSessionEntry | undefined;
      for (const entry of part.tokens.values()) {
        if (
          !earliestEntry ||
          entry.expiresAtMs < earliestEntry.expiresAtMs ||
          (entry.expiresAtMs === earliestEntry.expiresAtMs && entry.issuedAtMs < earliestEntry.issuedAtMs)
        ) {
          earliestEntry = entry;
        }
      }
      if (!earliestEntry) break;
      part.tokens.delete(earliestEntry.fingerprint);
      part.capBindings.delete(earliestEntry.capBinding);
      evictedFingerprints.push(earliestEntry.fingerprint);
      if (earliestEntry.issuedAtMs > part.revokedBeforeMs) {
        part.revokedBeforeMs = earliestEntry.issuedAtMs;
      }
    }
    if (part.revokedBeforeMs > 0) {
      for (const [fp, entry] of part.tokens) {
        if (entry.issuedAtMs <= part.revokedBeforeMs) {
          part.tokens.delete(fp);
          part.capBindings.delete(entry.capBinding);
          evictedFingerprints.push(fp);
        }
      }
    }
    if (evictedFingerprints.length > 0 && this.revocationStore) {
      try {
        this.revocationStore.evictRevokedSessions(
          this.revocationSecretId,
          role,
          evictedFingerprints,
          part.revokedBeforeMs,
          nowMs,
        );
      } catch {
        // Best-effort DB persistence
      }
    }
  }

  private closeBoundSessionStreams(tokenId: string): void {
    const entry = this.sessionCloseHooks.get(tokenId);
    if (!entry || entry.hooks.size === 0) return;
    const fns = [...entry.hooks];
    this.sessionCloseHooks.delete(tokenId);
    for (const closeFn of fns) {
      try {
        closeFn();
      } catch {
        // Best-effort SSE close on revocation
      }
    }
  }

  revokeSessionToken(token: string, nowMs = this.nowFn()): string | null {
    const parsed = this.parseVerifiedSessionToken(token, nowMs);
    if (!parsed) return null;
    this.inspectedRequests = new WeakMap();
    const part = this.revocations[parsed.role];
    if (this.isIssuedAtRevokedByWatermark(parsed.role, parsed.issuedAtMs, nowMs)) {
      this.closeBoundSessionStreams(parsed.fingerprint);
      return parsed.fingerprint;
    }
    const existing = part.tokens.get(parsed.fingerprint);
    if (existing && existing.expiresAtMs > nowMs) {
      this.closeBoundSessionStreams(parsed.fingerprint);
      return parsed.fingerprint;
    }
    const capBinding = computeSessionCapBinding(this.config.sessionSecret, parsed.fingerprint);
    const entry: PersistedRevokedSessionEntry = {
      role: parsed.role,
      fingerprint: parsed.fingerprint,
      capBinding,
      issuedAtMs: parsed.issuedAtMs,
      expiresAtMs: parsed.expiresAtMs,
    };
    part.tokens.delete(parsed.fingerprint);
    part.tokens.set(parsed.fingerprint, entry);
    part.capBindings.delete(capBinding);
    part.capBindings.set(capBinding, parsed.expiresAtMs);
    if (this.revocationStore) {
      try {
        this.revocationStore.upsertRevokedSession(this.revocationSecretId, entry);
      } catch {
        // Best-effort DB persistence
      }
    }
    this.enforcePartitionCapacity(parsed.role, nowMs);
    this.closeBoundSessionStreams(parsed.fingerprint);
    return parsed.fingerprint;
  }

  isSessionCapBindingRevoked(capBinding: string, nowMs = this.nowFn()): boolean {
    for (const role of ['owner', 'editor'] as const) {
      const part = this.revocations[role];
      const expiresAtMs = part.capBindings.get(capBinding);
      if (expiresAtMs === undefined) continue;
      if (expiresAtMs <= nowMs) {
        part.capBindings.delete(capBinding);
        continue;
      }
      return true;
    }
    return false;
  }

  resolveRequestDeliverableCapScope(
    req: AuthRequest,
    env?: NodeJS.ProcessEnv,
  ): DeliverableCapScope | null {
    const inspected = this.inspectDetailed(req, env);
    if (!inspected.session.signedIn) return null;
    if (inspected.sessionTokenId && !inspected.sessionTokenId.startsWith('cred:')) {
      return {
        kind: 'session',
        id: computeSessionCapBinding(this.config.sessionSecret, inspected.sessionTokenId),
        ...(inspected.session.role === 'owner' || inspected.session.role === 'editor'
          ? { role: inspected.session.role }
          : {}),
        ...(inspected.sessionIssuedAtMs !== undefined ? { issuedAtMs: inspected.sessionIssuedAtMs } : {}),
      };
    }
    if (inspected.session.role === 'owner' && this.config.authPassphrase) {
      return {
        kind: 'cred',
        id: computeCredentialCapBinding(this.config.sessionSecret, 'owner', this.config.authPassphrase),
      };
    }
    if (inspected.session.role === 'editor' && this.config.editorToken) {
      return {
        kind: 'cred',
        id: computeCredentialCapBinding(this.config.sessionSecret, 'editor', this.config.editorToken),
      };
    }
    if (!this.config.requireAuth && inspected.session.role === 'local') {
      return { kind: 'local' };
    }
    return null;
  }

  isDeliverableCapScopeActive(scope: DeliverableCapScope, nowMs = this.nowFn()): boolean {
    if (scope.kind === 'local') {
      return !this.config.requireAuth;
    }
    if (scope.kind === 'session') {
      if (this.isSessionCapBindingRevoked(scope.id, nowMs)) return false;
      if (
        scope.role &&
        scope.issuedAtMs !== undefined &&
        this.isIssuedAtRevokedByWatermark(scope.role, scope.issuedAtMs, nowMs)
      ) {
        return false;
      }
      return true;
    }
    if (scope.kind === 'cred') {
      if (this.config.authPassphrase) {
        const ownerId = computeCredentialCapBinding(
          this.config.sessionSecret,
          'owner',
          this.config.authPassphrase,
        );
        if (timingSafeEqualStr(scope.id, ownerId)) return true;
      }
      if (this.config.editorToken) {
        const editorId = computeCredentialCapBinding(
          this.config.sessionSecret,
          'editor',
          this.config.editorToken,
        );
        if (timingSafeEqualStr(scope.id, editorId)) return true;
      }
      return false;
    }
    return false;
  }

  getRevokedTokenCount(nowMs = this.nowFn()): number {
    this.pruneExpiredRevokedTokens(nowMs);
    return this.revocations.owner.tokens.size + this.revocations.editor.tokens.size;
  }

  getRevokedTokenCountByRole(role: RevocableSessionRole, nowMs = this.nowFn()): number {
    this.prunePartitionExpired(role, nowMs);
    return this.revocations[role].tokens.size;
  }

  getRevokedBeforeMs(role: RevocableSessionRole, nowMs = this.nowFn()): number {
    this.prunePartitionExpired(role, nowMs);
    return this.revocations[role].revokedBeforeMs;
  }

  private parseCredentialSessionTokenId(
    tokenId: string,
  ): { role: RevocableSessionRole; binding: string } | null {
    const m = /^cred:(owner|editor):([0-9a-f]{24})$/.exec(tokenId);
    if (!m) return null;
    return { role: m[1] as RevocableSessionRole, binding: m[2]! };
  }

  private isCredentialSessionTokenActive(parsed: {
    role: RevocableSessionRole;
    binding: string;
  }): boolean {
    if (parsed.role === 'owner') {
      const expected = this.config.authPassphrase?.trim() ?? '';
      return (
        expected.length > 0 &&
        timingSafeEqualStr(
          parsed.binding,
          computeCredentialCapBinding(this.config.sessionSecret, 'owner', expected),
        )
      );
    }
    const expected = this.config.editorToken?.trim() ?? '';
    return (
      expected.length > 0 &&
      timingSafeEqualStr(
        parsed.binding,
        computeCredentialCapBinding(this.config.sessionSecret, 'editor', expected),
      )
    );
  }

  registerSessionCloseHook(tokenId: string, closeFn: () => void): () => void {
    if (!tokenId) return () => {};
    const credParsed = this.parseCredentialSessionTokenId(tokenId);
    if (credParsed) {
      if (!this.isCredentialSessionTokenActive(credParsed)) {
        try {
          closeFn();
        } catch {
          // Ignore close errors for rotated plaintext credentials
        }
        return () => {};
      }
      let entry = this.sessionCloseHooks.get(tokenId);
      if (!entry) {
        entry = { role: credParsed.role, hooks: new Set() };
        this.sessionCloseHooks.set(tokenId, entry);
      } else if (entry.role === undefined) {
        entry.role = credParsed.role;
      }
      entry.hooks.add(closeFn);
      let active = true;
      return () => {
        if (!active) return;
        active = false;
        const cur = this.sessionCloseHooks.get(tokenId);
        if (!cur) return;
        cur.hooks.delete(closeFn);
        if (cur.hooks.size === 0) this.sessionCloseHooks.delete(tokenId);
      };
    }
    const nowMs = this.nowFn();
    const meta = this.knownTokenMeta.get(tokenId);
    if (
      this.isTokenFingerprintRevoked(tokenId, nowMs) ||
      (meta !== undefined && this.isIssuedAtRevokedByWatermark(meta.role, meta.issuedAtMs, nowMs))
    ) {
      try {
        closeFn();
      } catch {
        // Ignore close errors for already-revoked tokens
      }
      return () => {};
    }
    let entry = this.sessionCloseHooks.get(tokenId);
    if (!entry) {
      entry = {
        ...(meta ? { role: meta.role, issuedAtMs: meta.issuedAtMs } : {}),
        hooks: new Set(),
      };
      this.sessionCloseHooks.set(tokenId, entry);
    } else if (meta && entry.role === undefined) {
      entry.role = meta.role;
      entry.issuedAtMs = meta.issuedAtMs;
    }
    entry.hooks.add(closeFn);
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      const cur = this.sessionCloseHooks.get(tokenId);
      if (!cur) return;
      cur.hooks.delete(closeFn);
      if (cur.hooks.size === 0) this.sessionCloseHooks.delete(tokenId);
    };
  }

  private extractRawHeaderTokens(req: AuthRequest): string[] {
    const out: string[] = [];
    const authHeader = req.headers.authorization as string | string[] | undefined;
    const pushAuth = (raw: string) => {
      if (raw.startsWith('Bearer ')) {
        const tok = raw.slice(7).trim();
        if (tok) out.push(tok);
      }
    };
    if (typeof authHeader === 'string') {
      pushAuth(authHeader);
    } else if (Array.isArray(authHeader)) {
      for (const item of authHeader) {
        if (typeof item === 'string') pushAuth(item);
      }
    }
    for (const key of ['x-leaf-token', 'x-session-key', 'x-token'] as const) {
      const val = req.headers[key];
      if (typeof val === 'string') {
        const trimmed = val.trim();
        if (trimmed) out.push(trimmed);
      } else if (Array.isArray(val)) {
        for (const item of val) {
          if (typeof item === 'string') {
            const trimmed = item.trim();
            if (trimmed) out.push(trimmed);
          }
        }
      }
    }
    return out;
  }

  verifySessionToken(token: string, nowMs = this.nowFn()): 'owner' | 'editor' | null {
    const parsed = this.parseVerifiedSessionToken(token, nowMs);
    if (!parsed) return null;
    if (this.isParsedTokenRevoked(parsed, nowMs)) return null;
    return parsed.role;
  }

  revokeRoleSessions(role: RevocableSessionRole, nowMs = this.nowFn()): number {
    const part = this.revocations[role];
    const boundedLastIssued = Math.min(
      this.lastIssuedAtByRole[role],
      nowMs + Math.floor(SESSION_FUTURE_SKEW_MS / 2),
    );
    const nextWatermark = Math.max(nowMs, part.revokedBeforeMs, boundedLastIssued);
    part.revokedBeforeMs = nextWatermark;
    this.inspectedRequests = new WeakMap();

    const evictedFingerprints: string[] = [];
    for (const [fp, entry] of part.tokens) {
      if (entry.issuedAtMs <= nextWatermark) {
        part.tokens.delete(fp);
        part.capBindings.delete(entry.capBinding);
        evictedFingerprints.push(fp);
      }
    }
    if (this.revocationStore) {
      try {
        this.revocationStore.evictRevokedSessions(
          this.revocationSecretId,
          role,
          evictedFingerprints,
          part.revokedBeforeMs,
          nowMs,
        );
      } catch {
        // Best-effort DB persistence
      }
    }

    const matchingTokenIds: string[] = [];
    for (const [tokenId, entry] of this.sessionCloseHooks.entries()) {
      const resolvedRole = entry.role ?? this.knownTokenMeta.get(tokenId)?.role;
      const resolvedIssuedAt = entry.issuedAtMs ?? this.knownTokenMeta.get(tokenId)?.issuedAtMs;
      if (resolvedRole === undefined) {
        matchingTokenIds.push(tokenId);
      } else if (resolvedRole === role && (resolvedIssuedAt === undefined || resolvedIssuedAt <= nextWatermark)) {
        matchingTokenIds.push(tokenId);
      }
    }
    for (const tokenId of matchingTokenIds) {
      this.closeBoundSessionStreams(tokenId);
    }
    return part.revokedBeforeMs;
  }

  setAuthPassphrase(passphrase: string | null, nowMs = this.nowFn()): boolean {
    const prev = this.config.authPassphrase?.trim() || null;
    const normalized = passphrase?.trim() || null;
    this.config.authPassphrase = normalized;
    this.authFailuresByIp.clear();
    if (prev !== normalized) {
      this.revokeRoleSessions('owner', nowMs);
      return true;
    }
    return false;
  }

  reissueSessionCookie(role: 'owner' | 'editor', res: ServerResponse, req?: AuthRequest): string {
    const token = this.signSessionToken(role);
    this.setCookie(res, token, req);
    return token;
  }

  inspectDetailed(req: AuthRequest, env?: NodeJS.ProcessEnv): InspectSessionResult {
    const cached = this.inspectedRequests.get(req);
    if (cached) return cached;

    const finish = (result: InspectSessionResult): InspectSessionResult => {
      this.inspectedRequests.set(req, result);
      return result;
    };

    const tryVerifiedToken = (rawToken: string | undefined): InspectSessionResult | null => {
      if (!rawToken) return null;
      const parsed = this.parseVerifiedSessionToken(rawToken, nowMs);
      if (!parsed || this.isParsedTokenRevoked(parsed, nowMs)) return null;
      return finish({
        session: { signedIn: true, needSignIn: false, mode: parsed.role, role: parsed.role },
        rateLimited: false,
        sessionTokenId: parsed.fingerprint,
        sessionIssuedAtMs: parsed.issuedAtMs,
        sessionExpiresAtMs: parsed.expiresAtMs,
      });
    };

    const nowMs = this.nowFn();
    // A CLI request never falls through to local no-auth mode or cookie auth.
    const token = req.headers['x-leaf-root-token'];
    if (token !== undefined) {
      const scoped = isRootTokenScopedRequest(req.method, req.url);
      const local = isLoopbackAddress(req.socket.remoteAddress ?? '') &&
        !Object.keys(req.headers).some(k => /^(forwarded$|x-forwarded-|x-real-ip$|origin$|sec-fetch-site$)/i.test(k));
      const cap = local && scoped && typeof token === 'string' &&
        verifyRootToken(token, (env ?? this.env)?.LEAF_ROOT_TOKEN_SECRET?.trim(), nowMs);
      const ok = cap && cap.ok && (!cap.actorKind || cap.actorKind === 'root') && (cap.actorId === this.rootActorId() || cap.actorId === 'root');
      return finish({ rateLimited: false, session: ok
        ? { signedIn: true, needSignIn: false, mode: 'owner', role: 'owner' }
        : { signedIn: false, needSignIn: true, mode: 'anonymous', role: 'anonymous' } });
    }
    // 1. Check signed session cookie
    const cookies = parseCookies(req.headers.cookie);
    const cookieResult = tryVerifiedToken(cookies[SESSION_COOKIE]);
    if (cookieResult) return cookieResult;

    // 2. Check single authentication header (Authorization: Bearer, X-Leaf-Token, X-Session-Key, or X-Token)
    const rawHeaderTokens = this.extractRawHeaderTokens(req);
    const hasConfiguredCredentials = Boolean(
      this.config.requireAuth || this.config.authPassphrase || this.config.editorToken,
    );

    // Reject multi-header credential stuffing immediately without testing any secret,
    // penalizing each distinct stuffed header against the per-IP sliding failure window.
    if (rawHeaderTokens.length > 1) {
      if (hasConfiguredCredentials) {
        const clientIp = resolveClientIp(req, this.config.trustProxy);
        const distinctCount = Math.max(1, new Set(rawHeaderTokens).size);
        for (let i = 0; i < distinctCount; i += 1) {
          const rateCheck = this.checkLoginRateLimitForIp(clientIp, env, nowMs);
          if (!rateCheck.allowed) {
            return finish({
              session: { signedIn: false, needSignIn: true, mode: 'anonymous', role: 'anonymous' },
              rateLimited: true,
              retryAfterSec: rateCheck.retryAfterSec,
            });
          }
          this.recordLoginFailureForIp(clientIp, env, nowMs);
        }
      }
      return finish({
        session: { signedIn: false, needSignIn: true, mode: 'anonymous', role: 'anonymous' },
        rateLimited: false,
      });
    }

    if (rawHeaderTokens.length === 1) {
      const providedToken = rawHeaderTokens[0]!;
      // 2a. Check HMAC-signed session token first (not plaintext passphrase verification)
      const headerResult = tryVerifiedToken(providedToken);
      if (headerResult) return headerResult;

      // 2b. Plaintext passphrase / editorToken verification under unified per-IP rate limiting
      if (hasConfiguredCredentials) {
        const clientIp = resolveClientIp(req, this.config.trustProxy);
        const rateCheck = this.checkLoginRateLimitForIp(clientIp, env, nowMs);
        if (!rateCheck.allowed) {
          return finish({
            session: { signedIn: false, needSignIn: true, mode: 'anonymous', role: 'anonymous' },
            rateLimited: true,
            retryAfterSec: rateCheck.retryAfterSec,
          });
        }
        const expectedPassphrase = this.config.authPassphrase?.trim() ?? '';
        if (
          expectedPassphrase &&
          timingSafeEqualStr(providedToken, expectedPassphrase)
        ) {
          return finish({
            session: { signedIn: true, needSignIn: false, mode: 'owner', role: 'owner' },
            rateLimited: false,
            sessionTokenId: computeCredentialSessionTokenId(
              this.config.sessionSecret,
              'owner',
              expectedPassphrase,
            ),
          });
        }
        const expectedEditorToken = this.config.editorToken?.trim() ?? '';
        if (
          expectedEditorToken &&
          timingSafeEqualStr(providedToken, expectedEditorToken)
        ) {
          return finish({
            session: { signedIn: true, needSignIn: false, mode: 'editor', role: 'editor' },
            rateLimited: false,
            sessionTokenId: computeCredentialSessionTokenId(
              this.config.sessionSecret,
              'editor',
              expectedEditorToken,
            ),
          });
        }
        this.recordLoginFailureForIp(clientIp, env, nowMs);
        return finish({
          session: { signedIn: false, needSignIn: true, mode: 'anonymous', role: 'anonymous' },
          rateLimited: false,
        });
      }
    }

    // 3. Open local mode when auth is not required
    if (!this.config.requireAuth) {
      return finish({
        session: { signedIn: true, needSignIn: false, mode: 'local', role: 'local' },
        rateLimited: false,
      });
    }

    return finish({
      session: { signedIn: false, needSignIn: true, mode: 'anonymous', role: 'anonymous' },
      rateLimited: false,
    });
  }

  inspect(req: AuthRequest, env?: NodeJS.ProcessEnv): SessionState {
    return this.inspectDetailed(req, env).session;
  }

  admit(
    req: AuthRequest,
    level: AuthLevel,
    env?: NodeJS.ProcessEnv,
  ):
    | { ok: true; session: SessionState }
    | { ok: false; status: number; code: string; error: string; retryAfterSec?: number } {
    const inspected = this.inspectDetailed(req, env);
    if (level === 'public') {
      return { ok: true, session: inspected.session };
    }
    if (inspected.rateLimited) {
      return {
        ok: false,
        status: 429,
        code: 'RATE_LIMITED',
        error: inspected.retryAfterSec
          ? `验证失败次数过多，请 ${inspected.retryAfterSec} 秒后再试`
          : '验证失败次数过多，请稍后再试',
        retryAfterSec: inspected.retryAfterSec,
      };
    }
    const { session } = inspected;
    if (!session.signedIn) {
      if (req.headers['x-leaf-root-token'] !== undefined) return { ok: false, status: 403, code: 'FORBIDDEN', error: 'Root token access denied' };
      return {
        ok: false,
        status: 401,
        code: 'signin',
        error: '请先登录后继续',
      };
    }
    if (level === 'owner' && session.role !== 'owner' && session.role !== 'local') {
      return {
        ok: false,
        status: 403,
        code: 'FORBIDDEN',
        error: '需要管理员（Owner）登录会话才能执行该操作',
      };
    }
    return { ok: true, session };
  }

  private issueSessionLogin(
    role: 'owner' | 'editor',
    res: ServerResponse,
    req?: AuthRequest,
  ): { ok: true; session: SessionState; token: string } {
    const token = this.signSessionToken(role);
    this.setCookie(res, token, req);
    return {
      ok: true,
      token,
      session: { signedIn: true, needSignIn: false, mode: role, role },
    };
  }

  login(
    body: { passphrase?: string; token?: string },
    res: ServerResponse,
    req?: AuthRequest,
  ):
    | { ok: true; session: SessionState; token: string }
    | { ok: false; status: number; code: string; kind?: string; error: string } {
    if (!this.config.requireAuth && !this.config.authPassphrase && !this.config.editorToken) {
      return this.issueSessionLogin('owner', res, req);
    }

    if (this.config.requireAuth && !this.config.authPassphrase && !this.config.editorToken) {
      return {
        ok: false,
        status: 403,
        code: 'signin',
        kind: 'no_passphrase',
        error: '服务端尚未配置访问口令（请设置 LEAF_AUTH_PASSPHRASE 或局域网口令后重试）',
      };
    }

    const secret = (body.passphrase ?? body.token ?? '').trim();
    if (!secret) {
      return { ok: false, status: 401, code: 'signin', error: '请输入访问口令' };
    }

    const expectedPassphrase = this.config.authPassphrase?.trim() ?? '';
    if (expectedPassphrase && timingSafeEqualStr(secret, expectedPassphrase)) {
      return this.issueSessionLogin('owner', res, req);
    }

    const expectedEditorToken = this.config.editorToken?.trim() ?? '';
    if (expectedEditorToken && timingSafeEqualStr(secret, expectedEditorToken)) {
      return this.issueSessionLogin('editor', res, req);
    }

    return { ok: false, status: 401, code: 'signin', error: '访问口令错误，请检查是否包含多余空格或已更新口令' };
  }

  logout(res: ServerResponse, req?: AuthRequest, nowMs = this.nowFn()): string[] {
    const secureAttr = isSecureRequest(req, this.config.trustProxy) ? '; Secure' : '';
    res.setHeader(
      'Set-Cookie',
      `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secureAttr}`,
    );
    if (!req) return [];
    const tokensToRevoke = new Set<string>();
    const cookieTok = parseCookies(req.headers.cookie)[SESSION_COOKIE];
    if (cookieTok) tokensToRevoke.add(cookieTok);
    for (const candidate of this.extractRawHeaderTokens(req)) {
      tokensToRevoke.add(candidate);
    }
    const revokedIds: string[] = [];
    for (const tok of tokensToRevoke) {
      const fp = this.revokeSessionToken(tok, nowMs);
      if (fp) revokedIds.push(fp);
    }
    return revokedIds;
  }

  private setCookie(res: ServerResponse, token: string, req?: AuthRequest): void {
    const secureAttr = isSecureRequest(req, this.config.trustProxy) ? '; Secure' : '';
    res.setHeader(
      'Set-Cookie',
      `${SESSION_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_MAX_AGE_SECONDS}${secureAttr}`,
    );
  }
}

const ROOT_TOKEN_EXACT_ROUTES = new Set([
  'GET /api/settings',
  'PUT /api/settings',
  'GET /api/autopilot',
  'POST /api/autopilot',
  'GET /api/nodes',
  'POST /api/nodes/lan-config',
]);

function isSafeSingleRouteSegment(raw: string): boolean {
  if (!raw || raw.includes('/') || raw.includes('\\') || raw === '.' || raw === '..' || /[\x00-\x1f\x7f#]/.test(raw)) {
    return false;
  }
  let decoded: string;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    return false;
  }
  return Boolean(decoded) && decoded !== '.' && decoded !== '..' &&
    !decoded.includes('/') && !decoded.includes('\\') && !/[\x00-\x1f\x7f]/.test(decoded);
}

function isRootTokenScopedRequest(method: string | undefined, rawUrl: string | undefined): boolean {
  if (!method || !rawUrl) return false;
  const upperMethod = method.toUpperCase();
  if (ROOT_TOKEN_EXACT_ROUTES.has(`${upperMethod} ${rawUrl}`)) return true;
  if (!rawUrl.startsWith('/api/traces/')) return false;
  const qIdx = rawUrl.indexOf('?');
  const rawPathname = qIdx === -1 ? rawUrl : rawUrl.slice(0, qIdx);
  if (rawPathname.includes('//') || rawPathname.includes('\\') || /[\x00-\x1f\x7f#]/.test(rawPathname)) return false;
  if (upperMethod === 'GET') {
    if (
      rawPathname === '/api/traces/overview' ||
      rawPathname === '/api/traces/annotations' ||
      rawPathname === '/api/traces/export'
    ) {
      return true;
    }
    const actorMatch = /^\/api\/traces\/actors\/([^/]+)$/.exec(rawPathname);
    if (actorMatch) return isSafeSingleRouteSegment(actorMatch[1]!);
    const turnMatch = /^\/api\/traces\/turns\/([^/]+)$/.exec(rawPathname);
    if (turnMatch) return isSafeSingleRouteSegment(turnMatch[1]!);
    return false;
  }
  if (upperMethod === 'POST') {
    return rawPathname === '/api/traces/annotations';
  }
  if (upperMethod === 'DELETE') {
    const annMatch = /^\/api\/traces\/annotations\/([^/]+)$/.exec(rawPathname);
    if (annMatch) return isSafeSingleRouteSegment(annMatch[1]!);
  }
  return false;
}

export function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

export function sendError(
  res: ServerResponse,
  status: number,
  code: string,
  error: string,
  extra?: Record<string, unknown>,
): void {
  sendJson(res, status, { ok: false, error, code, ...(extra ?? {}) });
}
