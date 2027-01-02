import type { ServerResponse } from 'node:http';
import { timingSafeEqualStr } from '../../../platform/src/timing-safe.ts';
import { verifyRootToken } from '../../../kernel/src/protocol/root-policy.ts';
import type { GatewayConfig } from '../config.ts';
import { isLoopbackAddress } from '../loopback.ts';
import type { DeliverableCapScope } from '../deliverables/types.ts';
import { isSecureRequest, parseCookieValues, resolveClientIp } from './request.ts';
import { isRootTokenScopedRequest } from './routes.ts';
import { SessionAuth } from './session.ts';
import {
  computeCredentialCapBinding, computeCredentialSessionTokenId, computeSessionCapBinding,
  HOST_SESSION_COOKIE, SESSION_COOKIE, SESSION_MAX_AGE_SECONDS,
  type AuthLevel, type AuthRequest, type GatewayAuthOptions, type InspectSessionResult,
  DEFAULT_LOGIN_MAX_FAILURES, DEFAULT_LOGIN_RATE_LIMIT_WINDOW_MS, MAX_LOGIN_RATE_LIMIT_KEYS,
  type LoginRateLimitCheck, type RevocableSessionRole, type SessionState,
} from './types.ts';

export function parsePositiveIntEnv(env: NodeJS.ProcessEnv | undefined, key: string, fallback: number): number {
  const raw = env?.[key]?.trim(); if (!raw) return fallback;
  const n = Number.parseInt(raw, 10); return Number.isFinite(n) && n >= 1 ? n : fallback;
}
export function parseNonNegativeIntEnv(env: NodeJS.ProcessEnv | undefined, key: string, fallback: number): number {
  const raw = env?.[key]?.trim(); if (!raw) return fallback;
  const n = Number.parseInt(raw, 10); return Number.isFinite(n) && n >= 0 ? n : fallback;
}

export class GatewayAuth {
  private readonly rootActorId: () => string;
  private readonly config: GatewayConfig;
  private readonly env?: NodeJS.ProcessEnv;
  private readonly nowFn: () => number;
  private readonly session: SessionAuth;
  private readonly authFailuresByIp = new Map<string, number[]>();
  private inspectedRequests = new WeakMap<AuthRequest, InspectSessionResult>();
  constructor(config: GatewayConfig, env?: NodeJS.ProcessEnv, opts?: GatewayAuthOptions) {
    this.rootActorId = opts?.rootActorId ?? (() => 'root'); this.config = config; this.env = env;
    this.nowFn = opts?.now ?? Date.now; this.session = new SessionAuth(config, opts);
  }
  private resolveRateLimitEnv(env?: NodeJS.ProcessEnv): NodeJS.ProcessEnv | undefined { return env ?? this.env ?? process.env; }
  private checkLoginRateLimitForIp(clientIp: string, env?: NodeJS.ProcessEnv, nowMs = Date.now()): LoginRateLimitCheck {
    const effectiveEnv = this.resolveRateLimitEnv(env);
    const maxFailures = parsePositiveIntEnv(effectiveEnv, 'LEAF_LOGIN_MAX_FAILURES', DEFAULT_LOGIN_MAX_FAILURES);
    const windowMs = parsePositiveIntEnv(effectiveEnv, 'LEAF_LOGIN_RATE_LIMIT_WINDOW_MS', DEFAULT_LOGIN_RATE_LIMIT_WINDOW_MS);
    const cutoff = nowMs - windowMs; const existing = this.authFailuresByIp.get(clientIp);
    if (!existing?.length) return { allowed: true };
    const active = existing.filter((ts) => ts > cutoff);
    if (!active.length) { this.authFailuresByIp.delete(clientIp); return { allowed: true }; }
    if (active.length !== existing.length) this.authFailuresByIp.set(clientIp, active);
    if (active.length >= maxFailures) return { allowed: false, retryAfterSec: Math.max(1, Math.ceil((active[0]! + windowMs - nowMs) / 1000)) };
    return { allowed: true };
  }
  private recordLoginFailureForIp(clientIp: string, env?: NodeJS.ProcessEnv, nowMs = Date.now()): void {
    const windowMs = parsePositiveIntEnv(this.resolveRateLimitEnv(env), 'LEAF_LOGIN_RATE_LIMIT_WINDOW_MS', DEFAULT_LOGIN_RATE_LIMIT_WINDOW_MS);
    const active = (this.authFailuresByIp.get(clientIp) ?? []).filter((ts) => ts > nowMs - windowMs); active.push(nowMs); this.authFailuresByIp.delete(clientIp);
    if (this.authFailuresByIp.size >= MAX_LOGIN_RATE_LIMIT_KEYS) { const oldest = this.authFailuresByIp.keys().next().value; if (oldest !== undefined) this.authFailuresByIp.delete(oldest); }
    this.authFailuresByIp.set(clientIp, active);
  }
  checkLoginRateLimit(req: AuthRequest, env?: NodeJS.ProcessEnv, nowMs = this.nowFn()): LoginRateLimitCheck { return this.checkLoginRateLimitForIp(resolveClientIp(req, this.config.trustProxy), env, nowMs); }
  recordLoginFailure(req: AuthRequest, env?: NodeJS.ProcessEnv, nowMs = this.nowFn()): void { this.recordLoginFailureForIp(resolveClientIp(req, this.config.trustProxy), env, nowMs); }
  clearLoginFailures(_req: AuthRequest): void { /* Sliding failures expire naturally. */ }
  signSessionToken(role: RevocableSessionRole, explicitNowMs?: number): string { return this.session.signSessionToken(role, explicitNowMs); }
  verifySessionToken(token: string, nowMs = this.nowFn()): RevocableSessionRole | null { return this.session.verifySessionToken(token, nowMs); }
  revokeSessionToken(token: string, nowMs = this.nowFn()): string | null { this.inspectedRequests = new WeakMap(); return this.session.revokeSessionToken(token, nowMs); }
  revokeRoleSessions(role: RevocableSessionRole, nowMs = this.nowFn()): number { this.inspectedRequests = new WeakMap(); return this.session.revokeRoleSessions(role, nowMs); }
  registerSessionCloseHook(tokenId: string, closeFn: () => void): () => void { return this.session.registerSessionCloseHook(tokenId, closeFn); }
  getRevokedTokenCount(nowMs = this.nowFn()): number { return this.session.getRevokedTokenCount(nowMs); }
  getRevokedTokenCountByRole(role: RevocableSessionRole, nowMs = this.nowFn()): number { return this.session.getRevokedTokenCountByRole(role, nowMs); }
  getRevokedBeforeMs(role: RevocableSessionRole, nowMs = this.nowFn()): number { return this.session.getRevokedBeforeMs(role, nowMs); }
  isSessionCapBindingRevoked(capBinding: string, nowMs = this.nowFn()): boolean { return this.session.isSessionCapBindingRevoked(capBinding, nowMs); }
  resolveRequestDeliverableCapScope(req: AuthRequest, env?: NodeJS.ProcessEnv): DeliverableCapScope | null {
    const inspected = this.inspectDetailed(req, env); if (!inspected.session.signedIn) return null;
    if (inspected.sessionTokenId && !inspected.sessionTokenId.startsWith('cred:')) return { kind: 'session', id: computeSessionCapBinding(this.config.sessionSecret, inspected.sessionTokenId), ...(inspected.session.role === 'owner' || inspected.session.role === 'editor' ? { role: inspected.session.role } : {}), ...(inspected.sessionIssuedAtMs !== undefined ? { issuedAtMs: inspected.sessionIssuedAtMs } : {}) };
    if (inspected.session.role === 'owner' && this.config.authPassphrase) return { kind: 'cred', id: computeCredentialCapBinding(this.config.sessionSecret, 'owner', this.config.authPassphrase) };
    if (inspected.session.role === 'editor' && this.config.editorToken) return { kind: 'cred', id: computeCredentialCapBinding(this.config.sessionSecret, 'editor', this.config.editorToken) };
    return !this.config.requireAuth && inspected.session.role === 'local' ? { kind: 'local' } : null;
  }
  isDeliverableCapScopeActive(scope: DeliverableCapScope, nowMs = this.nowFn()): boolean {
    if (scope.kind === 'local') return !this.config.requireAuth;
    if (scope.kind === 'session') return !this.session.isSessionCapBindingRevoked(scope.id, nowMs) && !(scope.role && scope.issuedAtMs !== undefined && this.session.isIssuedAtRevoked(scope.role, scope.issuedAtMs, nowMs));
    if (scope.kind === 'cred') {
      if (this.config.authPassphrase && timingSafeEqualStr(scope.id, computeCredentialCapBinding(this.config.sessionSecret, 'owner', this.config.authPassphrase))) return true;
      if (this.config.editorToken && timingSafeEqualStr(scope.id, computeCredentialCapBinding(this.config.sessionSecret, 'editor', this.config.editorToken))) return true;
    }
    return false;
  }
  setAuthPassphrase(passphrase: string | null, nowMs = this.nowFn()): boolean {
    const prev = this.config.authPassphrase?.trim() || null; const normalized = passphrase?.trim() || null; this.config.authPassphrase = normalized; this.authFailuresByIp.clear();
    if (prev !== normalized) { this.revokeRoleSessions('owner', nowMs); return true; } return false;
  }
  reissueSessionCookie(role: RevocableSessionRole, res: ServerResponse, req?: AuthRequest): string { const token = this.signSessionToken(role); this.setCookie(res, token, req); return token; }
  private extractRawHeaderTokens(req: AuthRequest): string[] {
    const out: string[] = []; const authHeader = req.headers.authorization as string | string[] | undefined;
    const pushAuth = (raw: string) => { if (raw.startsWith('Bearer ')) { const tok = raw.slice(7).trim(); if (tok) out.push(tok); } };
    if (typeof authHeader === 'string') pushAuth(authHeader); else if (Array.isArray(authHeader)) for (const item of authHeader) if (typeof item === 'string') pushAuth(item);
    for (const key of ['x-leaf-token', 'x-session-key', 'x-token'] as const) { const val = req.headers[key]; if (typeof val === 'string' && val.trim()) out.push(val.trim()); else if (Array.isArray(val)) for (const item of val) if (typeof item === 'string' && item.trim()) out.push(item.trim()); }
    return out;
  }
  private extractSessionCookieCandidates(header: string | undefined): string[] {
    const cookies = parseCookieValues(header);
    const out: string[] = [];
    const hostValues = cookies.get(HOST_SESSION_COOKIE);
    if (hostValues) out.push(...hostValues);
    const legacyValues = cookies.get(SESSION_COOKIE);
    if (legacyValues) out.push(...legacyValues);
    return out;
  }
  inspectDetailed(req: AuthRequest, env?: NodeJS.ProcessEnv): InspectSessionResult {
    const cached = this.inspectedRequests.get(req); if (cached) return cached; const nowMs = this.nowFn();
    const finish = (result: InspectSessionResult) => { this.inspectedRequests.set(req, result); return result; };
    const tryToken = (raw: string | undefined): InspectSessionResult | null => {
      if (!raw) return null; const parsed = this.session.inspectSessionToken(raw, nowMs); if (!parsed) return null;
      const tokenId = parsed.fingerprint;
      return finish({ session: { signedIn: true, needSignIn: false, mode: parsed.role, role: parsed.role }, rateLimited: false, sessionTokenId: tokenId, sessionIssuedAtMs: parsed.issuedAtMs, sessionExpiresAtMs: parsed.expiresAtMs });
    };
    const rootToken = req.headers['x-leaf-root-token'];
    if (rootToken !== undefined) {
      const scoped = isRootTokenScopedRequest(req.method, req.url); const local = isLoopbackAddress(req.socket.remoteAddress ?? '') && !Object.keys(req.headers).some((k) => /^(forwarded$|x-forwarded-|x-real-ip$|origin$|sec-fetch-site$)/i.test(k));
      const cap = local && scoped && typeof rootToken === 'string' && verifyRootToken(rootToken, (env ?? this.env)?.LEAF_ROOT_TOKEN_SECRET?.trim(), nowMs);
      const ok = cap && cap.ok && (!cap.actorKind || cap.actorKind === 'root') && (cap.actorId === this.rootActorId() || cap.actorId === 'root');
      return finish({ rateLimited: false, session: ok ? { signedIn: true, needSignIn: false, mode: 'owner', role: 'owner' } : { signedIn: false, needSignIn: true, mode: 'anonymous', role: 'anonymous' } });
    }
    for (const candidate of this.extractSessionCookieCandidates(req.headers.cookie)) {
      const cookieResult = tryToken(candidate);
      if (cookieResult) return cookieResult;
    }
    const rawTokens = this.extractRawHeaderTokens(req); const hasCredentials = Boolean(this.config.requireAuth || this.config.authPassphrase || this.config.editorToken);
    if (rawTokens.length > 1) {
      if (hasCredentials) { const ip = resolveClientIp(req, this.config.trustProxy); for (let i = 0; i < Math.max(1, new Set(rawTokens).size); i += 1) { const check = this.checkLoginRateLimitForIp(ip, env, nowMs); if (!check.allowed) return finish({ session: { signedIn: false, needSignIn: true, mode: 'anonymous', role: 'anonymous' }, rateLimited: true, retryAfterSec: check.retryAfterSec }); this.recordLoginFailureForIp(ip, env, nowMs); } }
      return finish({ session: { signedIn: false, needSignIn: true, mode: 'anonymous', role: 'anonymous' }, rateLimited: false });
    }
    if (rawTokens.length === 1) {
      const provided = rawTokens[0]!; const headerResult = tryToken(provided); if (headerResult) return headerResult;
      if (hasCredentials) {
        const ip = resolveClientIp(req, this.config.trustProxy); const check = this.checkLoginRateLimitForIp(ip, env, nowMs);
        if (!check.allowed) return finish({ session: { signedIn: false, needSignIn: true, mode: 'anonymous', role: 'anonymous' }, rateLimited: true, retryAfterSec: check.retryAfterSec });
        const owner = this.config.authPassphrase?.trim() ?? ''; if (owner && timingSafeEqualStr(provided, owner)) return finish({ session: { signedIn: true, needSignIn: false, mode: 'owner', role: 'owner' }, rateLimited: false, sessionTokenId: computeCredentialSessionTokenId(this.config.sessionSecret, 'owner', owner) });
        const editor = this.config.editorToken?.trim() ?? ''; if (editor && timingSafeEqualStr(provided, editor)) return finish({ session: { signedIn: true, needSignIn: false, mode: 'editor', role: 'editor' }, rateLimited: false, sessionTokenId: computeCredentialSessionTokenId(this.config.sessionSecret, 'editor', editor) });
        this.recordLoginFailureForIp(ip, env, nowMs); return finish({ session: { signedIn: false, needSignIn: true, mode: 'anonymous', role: 'anonymous' }, rateLimited: false });
      }
    }
    if (!this.config.requireAuth) return finish({ session: { signedIn: true, needSignIn: false, mode: 'local', role: 'local' }, rateLimited: false });
    return finish({ session: { signedIn: false, needSignIn: true, mode: 'anonymous', role: 'anonymous' }, rateLimited: false });
  }
  inspect(req: AuthRequest, env?: NodeJS.ProcessEnv): SessionState { return this.inspectDetailed(req, env).session; }
  admit(req: AuthRequest, level: AuthLevel, env?: NodeJS.ProcessEnv):
    | { ok: true; session: SessionState }
    | { ok: false; status: number; code: string; error: string; retryAfterSec?: number } {
    const inspected = this.inspectDetailed(req, env);
    if (level === 'public') return { ok: true, session: inspected.session };
    if (inspected.rateLimited) return { ok: false, status: 429, code: 'RATE_LIMITED', error: inspected.retryAfterSec ? `验证失败次数过多，请 ${inspected.retryAfterSec} 秒后再试` : '验证失败次数过多，请稍后再试', retryAfterSec: inspected.retryAfterSec };
    const { session } = inspected;
    if (!session.signedIn) {
      if (req.headers['x-leaf-root-token'] !== undefined) return { ok: false, status: 403, code: 'FORBIDDEN', error: 'Root token access denied' };
      return { ok: false, status: 401, code: 'signin', error: '请先登录后继续' };
    }
    if (level === 'owner' && session.role !== 'owner' && session.role !== 'local') return { ok: false, status: 403, code: 'FORBIDDEN', error: '需要管理员（Owner）登录会话才能执行该操作' };
    return { ok: true, session };
  }
  private issueSessionLogin(role: RevocableSessionRole, res: ServerResponse, req?: AuthRequest): { ok: true; session: SessionState; token: string } {
    const token = this.signSessionToken(role); this.setCookie(res, token, req); return { ok: true, token, session: { signedIn: true, needSignIn: false, mode: role, role } };
  }
  login(body: { passphrase?: string; token?: string }, res: ServerResponse, req?: AuthRequest):
    | { ok: true; session: SessionState; token: string }
    | { ok: false; status: number; code: string; kind?: string; error: string } {
    if (!this.config.requireAuth && !this.config.authPassphrase && !this.config.editorToken) return this.issueSessionLogin('owner', res, req);
    if (this.config.requireAuth && !this.config.authPassphrase && !this.config.editorToken) return { ok: false, status: 403, code: 'signin', kind: 'no_passphrase', error: '服务端尚未配置访问口令（请设置 LEAF_AUTH_PASSPHRASE 或局域网口令后重试）' };
    const secret = (body.passphrase ?? body.token ?? '').trim(); if (!secret) return { ok: false, status: 401, code: 'signin', error: '请输入访问口令' };
    const owner = this.config.authPassphrase?.trim() ?? ''; if (owner && timingSafeEqualStr(secret, owner)) return this.issueSessionLogin('owner', res, req);
    const editor = this.config.editorToken?.trim() ?? ''; if (editor && timingSafeEqualStr(secret, editor)) return this.issueSessionLogin('editor', res, req);
    return { ok: false, status: 401, code: 'signin', error: '访问口令错误，请检查是否包含多余空格或已更新口令' };
  }
  logout(res: ServerResponse, req?: AuthRequest, nowMs = this.nowFn()): string[] {
    const secureAttr = isSecureRequest(req, this.config.trustProxy) ? '; Secure' : '';
    res.setHeader('Set-Cookie', [
      `${HOST_SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0; Secure`,
      `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secureAttr}`,
    ]);
    if (!req) return [];
    const candidates = new Set<string>();
    for (const cookie of this.extractSessionCookieCandidates(req.headers.cookie)) candidates.add(cookie);
    for (const candidate of this.extractRawHeaderTokens(req)) candidates.add(candidate);
    const revoked: string[] = []; for (const token of candidates) { const fp = this.revokeSessionToken(token, nowMs); if (fp) revoked.push(fp); } return revoked;
  }
  private setCookie(res: ServerResponse, token: string, req?: AuthRequest): void {
    const secure = isSecureRequest(req, this.config.trustProxy);
    const cookieName = secure ? HOST_SESSION_COOKIE : SESSION_COOKIE;
    const secureAttr = secure ? '; Secure' : '';
    res.setHeader('Set-Cookie', `${cookieName}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_MAX_AGE_SECONDS}${secureAttr}`);
  }
}
