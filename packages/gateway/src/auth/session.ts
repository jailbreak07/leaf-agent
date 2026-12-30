import crypto from 'node:crypto';
import type { ServerResponse } from 'node:http';
import { timingSafeEqualStr } from '../../../platform/src/timing-safe.ts';
import type { GatewayConfig } from '../config.ts';
import {
  computeCredentialCapBinding, computeSessionCapBinding, type AuthRequest, type GatewayAuthOptions,
  MAX_KNOWN_TOKEN_META, MAX_REVOKED_SESSION_TOKENS, type RevocableSessionRole, type PersistedRevocationState,
  type PersistedRevokedSessionEntry, type RoleRevocationPartition, SESSION_FUTURE_SKEW_MS,
  SESSION_MAX_AGE_MS, SESSION_MAX_AGE_SECONDS, SESSION_NONCE_RE, type SessionCloseHookRecord,
  type SessionRevocationStore, type SessionTokenInfo, type SessionTokenMeta,
} from './types.ts';

export class SessionAuth {
  private readonly config: GatewayConfig;
  private readonly maxRevokedTokens: number;
  private readonly revocationStore: SessionRevocationStore | null;
  private readonly revocationSecretId: string;
  private readonly nowFn: () => number;
  private readonly revocations: Record<RevocableSessionRole, RoleRevocationPartition> = {
    owner: { tokens: new Map(), capBindings: new Map(), revokedBeforeMs: 0 },
    editor: { tokens: new Map(), capBindings: new Map(), revokedBeforeMs: 0 },
  };
  private readonly sessionCloseHooks = new Map<string, SessionCloseHookRecord>();
  private readonly knownTokenMeta = new Map<string, SessionTokenMeta>();
  private readonly lastIssuedAtByRole: Record<RevocableSessionRole, number> = { owner: 0, editor: 0 };

  constructor(config: GatewayConfig, opts?: GatewayAuthOptions) {
    this.config = config;
    this.maxRevokedTokens = typeof opts?.maxRevokedTokens === 'number' && Number.isFinite(opts.maxRevokedTokens) && opts.maxRevokedTokens >= 1
      ? Math.floor(opts.maxRevokedTokens) : MAX_REVOKED_SESSION_TOKENS;
    this.revocationStore = opts?.revocationStore ?? null;
    this.revocationSecretId = crypto.createHash('sha256').update(`leaf-session-revocation-ns:${config.sessionSecret}`).digest('hex').slice(0, 24);
    this.nowFn = opts?.now ?? Date.now;
    this.hydratePersistedRevocations(this.nowFn());
  }
  private hydratePersistedRevocations(nowMs = Date.now()): void {
    if (!this.revocationStore) return;
    let state: PersistedRevocationState;
    try { state = this.revocationStore.loadRevocationState(this.revocationSecretId, nowMs); } catch { return; }
    for (const role of ['owner', 'editor'] as const) {
      const wm = state.watermarks[role];
      if (typeof wm === 'number' && Number.isFinite(wm) && wm > 0 && wm + SESSION_MAX_AGE_MS > nowMs) this.revocations[role].revokedBeforeMs = wm;
    }
    for (const entry of state.entries) {
      if (entry.role !== 'owner' && entry.role !== 'editor') continue;
      if (entry.expiresAtMs <= nowMs) continue;
      const part = this.revocations[entry.role];
      if (part.revokedBeforeMs > 0 && entry.issuedAtMs <= part.revokedBeforeMs) continue;
      part.tokens.set(entry.fingerprint, entry); part.capBindings.set(entry.capBinding, entry.expiresAtMs);
    }
    this.enforcePartitionCapacity('owner', nowMs); this.enforcePartitionCapacity('editor', nowMs);
  }
  private recordKnownTokenMeta(fingerprint: string, role: RevocableSessionRole, issuedAtMs: number): void {
    this.knownTokenMeta.delete(fingerprint);
    if (this.knownTokenMeta.size >= MAX_KNOWN_TOKEN_META) {
      const oldestKey = this.knownTokenMeta.keys().next().value;
      if (oldestKey !== undefined) this.knownTokenMeta.delete(oldestKey);
    }
    this.knownTokenMeta.set(fingerprint, { role, issuedAtMs });
    const hookEntry = this.sessionCloseHooks.get(fingerprint);
    if (hookEntry && hookEntry.role === undefined) { hookEntry.role = role; hookEntry.issuedAtMs = issuedAtMs; }
  }
  signSessionToken(role: RevocableSessionRole, explicitNowMs?: number): string {
    const issuedAtMs = explicitNowMs !== undefined ? explicitNowMs : (() => {
      const baseNow = this.nowFn(); const watermark = this.revocations[role].revokedBeforeMs;
      return watermark >= baseNow && watermark - baseNow < Math.floor(SESSION_FUTURE_SKEW_MS / 2) ? watermark + 1 : baseNow;
    })();
    this.lastIssuedAtByRole[role] = Math.max(this.lastIssuedAtByRole[role], issuedAtMs);
    const payload = `${role}.${issuedAtMs}.${crypto.randomBytes(8).toString('hex')}`;
    const sig = crypto.createHmac('sha256', this.config.sessionSecret).update(payload).digest('hex');
    const token = `${payload}.${sig}`;
    this.recordKnownTokenMeta(crypto.createHash('sha256').update(token).digest('hex'), role, issuedAtMs);
    return token;
  }
  private parseVerifiedSessionToken(token: string, nowMs = this.nowFn()): SessionTokenInfo | null {
    const parts = token.split('.'); let role: string; let ts: string; let sig: string; let payload: string;
    if (parts.length === 3) { [role, ts, sig] = parts as [string, string, string]; payload = `${role}.${ts}`; }
    else if (parts.length === 4) {
      const [pRole, pTs, nonce, pSig] = parts as [string, string, string, string];
      if (!SESSION_NONCE_RE.test(nonce)) return null; role = pRole; ts = pTs; sig = pSig; payload = `${role}.${ts}.${nonce}`;
    } else return null;
    if (role !== 'owner' && role !== 'editor' || !/^\d+$/.test(ts)) return null;
    const issuedAtMs = Number(ts);
    if (!Number.isSafeInteger(issuedAtMs)) return null;
    const expected = crypto.createHmac('sha256', this.config.sessionSecret).update(payload).digest('hex');
    if (!timingSafeEqualStr(sig, expected)) return null;
    const ageMs = nowMs - issuedAtMs;
    if (ageMs < -SESSION_FUTURE_SKEW_MS || ageMs > SESSION_MAX_AGE_MS) return null;
    const fingerprint = crypto.createHash('sha256').update(token).digest('hex');
    this.recordKnownTokenMeta(fingerprint, role, issuedAtMs);
    return { role, issuedAtMs, expiresAtMs: issuedAtMs + SESSION_MAX_AGE_MS, fingerprint };
  }
  private isIssuedAtRevokedByWatermark(role: RevocableSessionRole, issuedAtMs: number, nowMs = this.nowFn()): boolean {
    const part = this.revocations[role];
    if (part.revokedBeforeMs <= 0) return false;
    if (part.revokedBeforeMs + SESSION_MAX_AGE_MS <= nowMs) { part.revokedBeforeMs = 0; return false; }
    return issuedAtMs <= part.revokedBeforeMs;
  }
  private isParsedTokenRevoked(parsed: Pick<SessionTokenInfo, 'role' | 'issuedAtMs' | 'fingerprint'>, nowMs = this.nowFn()): boolean {
    if (this.isIssuedAtRevokedByWatermark(parsed.role, parsed.issuedAtMs, nowMs)) return true;
    const part = this.revocations[parsed.role]; const entry = part.tokens.get(parsed.fingerprint);
    if (!entry) return false;
    if (entry.expiresAtMs <= nowMs) { part.tokens.delete(parsed.fingerprint); part.capBindings.delete(entry.capBinding); return false; }
    return true;
  }
  private isTokenFingerprintRevoked(fingerprint: string, nowMs = this.nowFn()): boolean {
    for (const role of ['owner', 'editor'] as const) {
      const part = this.revocations[role]; const entry = part.tokens.get(fingerprint);
      if (!entry) continue;
      if (entry.expiresAtMs <= nowMs) { part.tokens.delete(fingerprint); part.capBindings.delete(entry.capBinding); continue; }
      return true;
    }
    return false;
  }
  private prunePartitionExpired(role: RevocableSessionRole, nowMs = Date.now()): boolean {
    const part = this.revocations[role]; let pruned = false;
    if (part.revokedBeforeMs > 0 && part.revokedBeforeMs + SESSION_MAX_AGE_MS <= nowMs) { part.revokedBeforeMs = 0; pruned = true; }
    for (const [fp, entry] of part.tokens) if (entry.expiresAtMs <= nowMs) { part.tokens.delete(fp); part.capBindings.delete(entry.capBinding); pruned = true; }
    for (const [binding, exp] of part.capBindings) if (exp <= nowMs) { part.capBindings.delete(binding); pruned = true; }
    return pruned;
  }
  private pruneExpiredRevokedTokens(nowMs = Date.now()): void {
    const changed = this.prunePartitionExpired('owner', nowMs) || this.prunePartitionExpired('editor', nowMs);
    if (changed && this.revocationStore) try { this.revocationStore.pruneExpiredRevocations(this.revocationSecretId, nowMs, SESSION_MAX_AGE_MS); } catch { /* Best effort. */ }
  }
  private enforcePartitionCapacity(role: RevocableSessionRole, nowMs = Date.now()): void {
    const part = this.revocations[role]; if (part.tokens.size <= this.maxRevokedTokens) return;
    if (this.prunePartitionExpired(role, nowMs) && this.revocationStore) try { this.revocationStore.pruneExpiredRevocations(this.revocationSecretId, nowMs, SESSION_MAX_AGE_MS); } catch { /* Best effort. */ }
    if (part.tokens.size <= this.maxRevokedTokens) return;
    const evicted: string[] = [];
    while (part.tokens.size > this.maxRevokedTokens) {
      let earliest: PersistedRevokedSessionEntry | undefined;
      for (const entry of part.tokens.values()) if (!earliest || entry.expiresAtMs < earliest.expiresAtMs || (entry.expiresAtMs === earliest.expiresAtMs && entry.issuedAtMs < earliest.issuedAtMs)) earliest = entry;
      if (!earliest) break;
      part.tokens.delete(earliest.fingerprint); part.capBindings.delete(earliest.capBinding); evicted.push(earliest.fingerprint);
      if (earliest.issuedAtMs > part.revokedBeforeMs) part.revokedBeforeMs = earliest.issuedAtMs;
    }
    if (part.revokedBeforeMs > 0) for (const [fp, entry] of part.tokens) if (entry.issuedAtMs <= part.revokedBeforeMs) { part.tokens.delete(fp); part.capBindings.delete(entry.capBinding); evicted.push(fp); }
    if (evicted.length && this.revocationStore) try { this.revocationStore.evictRevokedSessions(this.revocationSecretId, role, evicted, part.revokedBeforeMs, nowMs); } catch { /* Best effort. */ }
  }
  private closeBoundSessionStreams(tokenId: string): void {
    const entry = this.sessionCloseHooks.get(tokenId); if (!entry || entry.hooks.size === 0) return;
    const fns = [...entry.hooks]; this.sessionCloseHooks.delete(tokenId);
    for (const closeFn of fns) try { closeFn(); } catch { /* Best effort SSE close. */ }
  }
  revokeSessionToken(token: string, nowMs = this.nowFn()): string | null {
    const parsed = this.parseVerifiedSessionToken(token, nowMs); if (!parsed) return null;
    if (this.isIssuedAtRevokedByWatermark(parsed.role, parsed.issuedAtMs, nowMs)) { this.closeBoundSessionStreams(parsed.fingerprint); return parsed.fingerprint; }
    const part = this.revocations[parsed.role]; const existing = part.tokens.get(parsed.fingerprint);
    if (existing && existing.expiresAtMs > nowMs) { this.closeBoundSessionStreams(parsed.fingerprint); return parsed.fingerprint; }
    const entry: PersistedRevokedSessionEntry = { role: parsed.role, fingerprint: parsed.fingerprint, capBinding: computeSessionCapBinding(this.config.sessionSecret, parsed.fingerprint), issuedAtMs: parsed.issuedAtMs, expiresAtMs: parsed.expiresAtMs };
    part.tokens.delete(parsed.fingerprint); part.tokens.set(parsed.fingerprint, entry); part.capBindings.delete(entry.capBinding); part.capBindings.set(entry.capBinding, parsed.expiresAtMs);
    if (this.revocationStore) try { this.revocationStore.upsertRevokedSession(this.revocationSecretId, entry); } catch { /* Best effort. */ }
    this.enforcePartitionCapacity(parsed.role, nowMs); this.closeBoundSessionStreams(parsed.fingerprint); return parsed.fingerprint;
  }
  isSessionCapBindingRevoked(capBinding: string, nowMs = this.nowFn()): boolean {
    for (const role of ['owner', 'editor'] as const) { const part = this.revocations[role]; const exp = part.capBindings.get(capBinding); if (exp === undefined) continue; if (exp <= nowMs) { part.capBindings.delete(capBinding); continue; } return true; }
    return false;
  }
  inspectSessionToken(token: string, nowMs = this.nowFn()): SessionTokenInfo | null { const parsed = this.parseVerifiedSessionToken(token, nowMs); return parsed && !this.isParsedTokenRevoked(parsed, nowMs) ? parsed : null; }
  verifySessionToken(token: string, nowMs = this.nowFn()): RevocableSessionRole | null { return this.inspectSessionToken(token, nowMs)?.role ?? null; }
  revokeRoleSessions(role: RevocableSessionRole, nowMs = this.nowFn()): number {
    const part = this.revocations[role]; const boundedLastIssued = Math.min(this.lastIssuedAtByRole[role], nowMs + Math.floor(SESSION_FUTURE_SKEW_MS / 2));
    const nextWatermark = Math.max(nowMs, part.revokedBeforeMs, boundedLastIssued); part.revokedBeforeMs = nextWatermark;
    const evicted: string[] = [];
    for (const [fp, entry] of part.tokens) if (entry.issuedAtMs <= nextWatermark) { part.tokens.delete(fp); part.capBindings.delete(entry.capBinding); evicted.push(fp); }
    if (this.revocationStore) try { this.revocationStore.evictRevokedSessions(this.revocationSecretId, role, evicted, part.revokedBeforeMs, nowMs); } catch { /* Best effort. */ }
    const matches: string[] = [];
    for (const [tokenId, entry] of this.sessionCloseHooks) { const r = entry.role ?? this.knownTokenMeta.get(tokenId)?.role; const issued = entry.issuedAtMs ?? this.knownTokenMeta.get(tokenId)?.issuedAtMs; if (r === undefined || (r === role && (issued === undefined || issued <= nextWatermark))) matches.push(tokenId); }
    for (const tokenId of matches) this.closeBoundSessionStreams(tokenId); return part.revokedBeforeMs;
  }
  registerSessionCloseHook(tokenId: string, closeFn: () => void): () => void {
    if (!tokenId) return () => {};
    const m = /^cred:(owner|editor):([0-9a-f]{24})$/.exec(tokenId);
    if (m) {
      const role = m[1] as RevocableSessionRole; const expected = (role === 'owner' ? this.config.authPassphrase : this.config.editorToken)?.trim() ?? '';
      if (!expected || !timingSafeEqualStr(m[2]!, computeCredentialCapBinding(this.config.sessionSecret, role, expected))) { try { closeFn(); } catch {} return () => {}; }
      return this.addCloseHook(tokenId, closeFn, role);
    }
    const now = this.nowFn(); const meta = this.knownTokenMeta.get(tokenId);
    if (this.isTokenFingerprintRevoked(tokenId, now) || (meta && this.isIssuedAtRevokedByWatermark(meta.role, meta.issuedAtMs, now))) { try { closeFn(); } catch {} return () => {}; }
    return this.addCloseHook(tokenId, closeFn, meta?.role, meta?.issuedAtMs);
  }
  private addCloseHook(tokenId: string, closeFn: () => void, role?: RevocableSessionRole, issuedAtMs?: number): () => void {
    let entry = this.sessionCloseHooks.get(tokenId);
    if (!entry) { entry = { ...(role ? { role, issuedAtMs } : {}), hooks: new Set() }; this.sessionCloseHooks.set(tokenId, entry); }
    else if (role && entry.role === undefined) { entry.role = role; entry.issuedAtMs = issuedAtMs; }
    entry.hooks.add(closeFn); let active = true;
    return () => { if (!active) return; active = false; const cur = this.sessionCloseHooks.get(tokenId); if (!cur) return; cur.hooks.delete(closeFn); if (!cur.hooks.size) this.sessionCloseHooks.delete(tokenId); };
  }
  isIssuedAtRevoked(role: RevocableSessionRole, issuedAtMs: number, nowMs = this.nowFn()): boolean { return this.isIssuedAtRevokedByWatermark(role, issuedAtMs, nowMs); }
  getRevokedTokenCount(nowMs = this.nowFn()): number { this.pruneExpiredRevokedTokens(nowMs); return this.revocations.owner.tokens.size + this.revocations.editor.tokens.size; }
  getRevokedTokenCountByRole(role: RevocableSessionRole, nowMs = this.nowFn()): number { this.prunePartitionExpired(role, nowMs); return this.revocations[role].tokens.size; }
  getRevokedBeforeMs(role: RevocableSessionRole, nowMs = this.nowFn()): number { this.prunePartitionExpired(role, nowMs); return this.revocations[role].revokedBeforeMs; }
}
