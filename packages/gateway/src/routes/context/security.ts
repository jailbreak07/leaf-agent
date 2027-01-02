import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import {
  getRecordedErrorCode,
  getRequestConsoleOrigin,
  isSecureRequest,
  resolveClientIp,
  trustsForwardedOrigin,
  sendError,
  type AuthLevel,
  type SessionState,
} from '../../auth.ts';
import { isLoopbackAddress, type TrustProxySetting } from '../../config.ts';
const DELIVERABLE_CAP_ASSET_PATH_RE = /^\/api\/deliverables\/[^/]+\/\d+\/page\/([^/]+)\/.+$/;
const DELIVERABLE_PAGE_PATH_RE = /^\/api\/deliverables\/[^/]+\/\d+\/page$/;

import {
  makeHttpError,
  readRawBuffer,
  isDevCorsRequest,
  type RouteContext,
  type RouteRequest,
} from './implementation.ts';

export function checkLocalNoAuthReadIsolation(
  ctx: Pick<RouteContext, 'config'>,
  req: IncomingMessage,
  method: string,
  pathname: string,
  url: URL,
): { ok: true } | { ok: false; status: number; code: string; error: string } {
  if (ctx.config.requireAuth) return { ok: true };
  if (method !== 'GET' && method !== 'HEAD') return { ok: true };
  if (pathname !== '/api' && !pathname.startsWith('/api/')) return { ok: true };
  if (isDevCorsRequest(req)) return { ok: true };

  // Capability-scoped deliverable assets enforce HMAC capability + foreign-HTTP-Origin checks
  // in handleDeliverables and must remain reachable from sandboxed opaque-origin iframes.
  const capAssetMatch = DELIVERABLE_CAP_ASSET_PATH_RE.exec(pathname);
  if (capAssetMatch && capAssetMatch[1] !== 'reply' && capAssetMatch[1] !== 'state') {
    return { ok: true };
  }

  const rawOrigin = typeof req.headers.origin === 'string' ? req.headers.origin.trim().toLowerCase() : '';
  if (rawOrigin === 'null') {
    return {
      ok: false,
      status: 403,
      code: 'CROSS_SITE_READ_DENIED',
      error: 'Sandboxed opaque-origin read request is not allowed in local no-auth mode',
    };
  }

  const secFetchSite = typeof req.headers['sec-fetch-site'] === 'string'
    ? req.headers['sec-fetch-site'].trim().toLowerCase()
    : '';
  if (secFetchSite === 'cross-site') {
    const secFetchMode = typeof req.headers['sec-fetch-mode'] === 'string'
      ? req.headers['sec-fetch-mode'].trim().toLowerCase()
      : '';
    const secFetchDest = typeof req.headers['sec-fetch-dest'] === 'string'
      ? req.headers['sec-fetch-dest'].trim().toLowerCase()
      : '';
    const isTopLevelDocNav = secFetchMode === 'navigate' && secFetchDest === 'document';
    if (isTopLevelDocNav && DELIVERABLE_PAGE_PATH_RE.test(pathname) && url.searchParams.get('frame') !== '1') {
      return { ok: true };
    }
    return {
      ok: false,
      status: 403,
      code: 'CROSS_SITE_READ_DENIED',
      error: 'Cross-site read request is not allowed in local no-auth mode',
    };
  }

  return { ok: true };
}

export function assertOriginCsrfHeaders(
  req: IncomingMessage,
  opts?: { trustProxy?: TrustProxySetting; consoleBaseUrl?: string | null },
): void {
  if (isDevCorsRequest(req)) return;
  const originHeader = req.headers.origin;
  const hasOrigin = typeof originHeader === 'string' && originHeader.trim() !== '';
  if (hasOrigin) {
    const trimmed = originHeader.trim();
    if (trimmed.toLowerCase() === 'null') throw makeHttpError(403, 'CSRF_ORIGIN_DENIED', 'Cross-origin or sandboxed Origin is not allowed');
    const forwardedHost =
      trustsForwardedOrigin(req, opts?.trustProxy) && typeof req.headers['x-forwarded-host'] === 'string'
        ? req.headers['x-forwarded-host'].split(',')[0]?.trim() ?? ''
        : '';
    const hostHeader = forwardedHost || (typeof req.headers.host === 'string' ? req.headers.host.trim() : '');
    if (!hostHeader) throw makeHttpError(403, 'CSRF_ORIGIN_DENIED', 'Missing Host header for Origin verification');
    let originUrl: URL;
    try { originUrl = new URL(trimmed); } catch { throw makeHttpError(403, 'CSRF_ORIGIN_DENIED', 'Invalid Origin header'); }
    if (originUrl.protocol !== 'http:' && originUrl.protocol !== 'https:') throw makeHttpError(403, 'CSRF_ORIGIN_DENIED', 'Cross-origin request is not allowed');
    const configuredOrigin = normalizeConfiguredOrigin(opts?.consoleBaseUrl) ?? getRequestConsoleOrigin(req);
    // A configured public console origin remains valid when a trusted reverse
    // proxy rewrites Host to its loopback upstream authority. Compare parsed
    // origins so paths, credentials, and malformed values cannot broaden it.
    const configuredOriginMatchesLoopback =
      Boolean(configuredOrigin && originUrl.origin === configuredOrigin && isLoopbackAuthority(hostHeader));
    if (!configuredOriginMatchesLoopback) {
      const expectedProto = isSecureRequest(req, opts?.trustProxy) ? 'https:' : 'http:';
      if (/[\s/?#@\\]/.test(hostHeader)) throw makeHttpError(403, 'CSRF_ORIGIN_DENIED', 'Invalid Host header for Origin verification');
      let hostUrl: URL;
      try { hostUrl = new URL(`${expectedProto}//${hostHeader}`); } catch { throw makeHttpError(403, 'CSRF_ORIGIN_DENIED', 'Invalid Host header for Origin verification'); }
      if (!hostUrl.host || hostUrl.username || hostUrl.password || hostUrl.pathname !== '/' || hostUrl.search || hostUrl.hash) throw makeHttpError(403, 'CSRF_ORIGIN_DENIED', 'Invalid Host header for Origin verification');
      if (originUrl.protocol !== expectedProto) throw makeHttpError(403, 'CSRF_ORIGIN_DENIED', 'Cross-scheme Origin request is not allowed');
      if (originUrl.host.toLowerCase() !== hostUrl.host.toLowerCase()) throw makeHttpError(403, 'CSRF_ORIGIN_DENIED', 'Cross-origin request is not allowed');
    }
  }
  const secFetchSite = req.headers['sec-fetch-site'];
  if (typeof secFetchSite === 'string') {
    const normalizedSite = secFetchSite.trim().toLowerCase();
    if (normalizedSite === 'cross-site') {
      throw makeHttpError(403, 'CSRF_ORIGIN_DENIED', 'Cross-site request is not allowed');
    }
    if (!hasOrigin && normalizedSite === 'same-site') {
      throw makeHttpError(403, 'CSRF_ORIGIN_DENIED', 'Same-site request without Origin header is not allowed');
    }
  }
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

function isLoopbackAuthority(raw: string): boolean {
  if (!raw || /[\s/?#@\\]/.test(raw)) return false;
  try {
    const parsed = new URL(`http://${raw}`);
    return Boolean(parsed.host) && !parsed.username && !parsed.password && parsed.pathname === '/' &&
      !parsed.search && !parsed.hash && isLoopbackAddress(parsed.hostname);
  } catch {
    return false;
  }
}

function assertJsonCsrfHeaders(req: IncomingMessage): void {
  assertOriginCsrfHeaders(req);
  const contentTypeHeader = req.headers['content-type'];
  if (typeof contentTypeHeader === 'string' && contentTypeHeader.trim() !== '') {
    const mediaType = contentTypeHeader.split(';')[0]?.trim().toLowerCase() ?? '';
    if (mediaType && mediaType !== 'application/json' && !mediaType.endsWith('+json')) {
      throw makeHttpError(415, 'UNSUPPORTED_MEDIA_TYPE', 'Expected Content-Type: application/json');
    }
  }
}

export async function readJsonBody(
  req: IncomingMessage,
  maxBytes: number,
): Promise<Record<string, unknown>> {
  assertJsonCsrfHeaders(req);
  const buf = await readRawBuffer(req, maxBytes);
  const raw = buf.length === 0 ? '' : buf.toString('utf8').trim();
  if (!raw) return {};
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { throw makeHttpError(400, 'INVALID_JSON', 'Invalid JSON body'); }
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
  throw makeHttpError(400, 'INVALID_JSON', 'JSON body must be an object');
}

export function parseOptionalInt(raw: string | null): number | undefined {
  if (raw === null || raw.trim() === '') return undefined;
  const trimmed = raw.trim();
  if (!/^[+-]?\d+$/.test(trimmed)) return undefined;
  const n = Number(trimmed);
  return Number.isSafeInteger(n) ? n : undefined;
}

export function safeDecodeURIComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

export function sanitizeContentDispositionFilename(
  raw: string | null | undefined,
  fallback = 'download',
): string {
  const cleaned = path.basename((raw ?? '').trim()).replace(/["\\\r\n/\0\x00-\x1f\x7f]/g, '_').trim();
  return cleaned || fallback;
}

function encodeRfc5987(value: string): string {
  return encodeURIComponent(value).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

export function buildContentDisposition(
  disposition: 'inline' | 'attachment',
  rawName: string | null | undefined,
  fallback = 'download',
): string {
  const safeName = sanitizeContentDispositionFilename(rawName, fallback);
  const asciiName = safeName.replace(/[^\x20-\x7e]|["\\;]/g, '_').trim() || fallback;
  return asciiName !== safeName
    ? `${disposition}; filename="${asciiName}"; filename*=UTF-8''${encodeRfc5987(safeName)}`
    : `${disposition}; filename="${asciiName}"`;
}

const ALLOWED_LOOPBACK_HOSTNAMES = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

function parseValidatedHostUrl(hostHeader: unknown): URL | null {
  if (typeof hostHeader !== 'string') return null;
  const trimmed = hostHeader.trim();
  if (!trimmed || /[\s/?#@\\\x00-\x1f\x7f]/.test(trimmed)) return null;
  let parsed: URL;
  try {
    parsed = new URL(`http://${trimmed}`);
  } catch {
    return null;
  }
  if (!parsed.host || parsed.username || parsed.password || parsed.pathname !== '/' || parsed.search || parsed.hash) {
    return null;
  }
  return parsed;
}

export type ParsedGatewayRequestUrl =
  | { ok: true; url: URL; pathname: string }
  | { ok: false; status: 400; code: 'BAD_REQUEST'; error: string };

/**
 * Safely validates the `Host` header (when present) and parses `req.url` without throwing
 * `ERR_INVALID_URL` on malformed `Host` headers (e.g. `Host: bad:port`) or invalid request URLs.
 */
export function parseGatewayRequestUrl(
  req: Pick<IncomingMessage, 'url' | 'headers'>,
): ParsedGatewayRequestUrl {
  const rawHost = req.headers.host;
  let baseOrigin = 'http://localhost';
  if (rawHost !== undefined) {
    const hostUrl = parseValidatedHostUrl(rawHost);
    if (!hostUrl) {
      return {
        ok: false,
        status: 400,
        code: 'BAD_REQUEST',
        error: 'Invalid Host header',
      };
    }
    baseOrigin = hostUrl.origin;
  }

  const suppliedUrl = req.url ?? '/';
  const rawUrl = /^\/{2,}(?=api(?:\/|\?|$))/i.test(suppliedUrl)
    ? `/${suppliedUrl.replace(/^\/+/, '')}`
    : suppliedUrl;
  let url: URL;
  try {
    url = new URL(rawUrl, baseOrigin);
  } catch {
    return {
      ok: false,
      status: 400,
      code: 'BAD_REQUEST',
      error: 'Invalid request URL',
    };
  }
  const pathname = url.pathname.replace(/\/{2,}/g, '/');
  return { ok: true, url, pathname };
}

/**
 * Validates that an HTTP `Host` header strictly names a loopback host (`127.0.0.1`, `localhost`,
 * or `[::1]`, with optional port) to block DNS rebinding attacks in local no-auth mode.
 */
export function isAllowedLoopbackHostHeader(hostHeader: unknown): boolean {
  const parsed = parseValidatedHostUrl(hostHeader);
  return parsed !== null && ALLOWED_LOOPBACK_HOSTNAMES.has(parsed.hostname.toLowerCase());
}

/**
 * Enforces strict loopback `Host` header validation whenever Gateway runs in local no-auth mode
 * on a loopback bind address, blocking DNS rebinding attacks (`Host: evil.com:<port>`).
 */
export function checkLoopbackHostInLocalNoAuthMode(
  ctx: Pick<RouteContext, 'config'>,
  req: IncomingMessage,
): { ok: true } | { ok: false; status: number; code: string; error: string } {
  if (ctx.config.requireAuth || !isLoopbackAddress(ctx.config.host)) {
    return { ok: true };
  }
  const rawHost = req.headers.host;
  // Synthetic unit-test mocks without a socket and without a Host header are allowed;
  // all real socket connections or any request carrying a Host header MUST pass strict loopback validation.
  const hasRealSocket = Boolean((req.socket as { remoteAddress?: string } | undefined)?.remoteAddress);
  if (rawHost === undefined && !hasRealSocket) {
    return { ok: true };
  }
  if (!isAllowedLoopbackHostHeader(rawHost)) {
    return {
      ok: false,
      status: 403,
      code: 'FORBIDDEN_HOST',
      error: 'Non-loopback Host header is not allowed in local no-auth mode',
    };
  }
  return { ok: true };
}

export function admitAuth(
  ctx: RouteContext,
  req: IncomingMessage,
  res: ServerResponse,
  level: AuthLevel,
): SessionState | null {
  const hostVerdict = checkLoopbackHostInLocalNoAuthMode(ctx, req);
  if (!hostVerdict.ok) {
    sendError(res, hostVerdict.status, hostVerdict.code, hostVerdict.error);
    return null;
  }
  const verdict = ctx.auth.admit(req, level, ctx.env);
  if (!verdict.ok) {
    if (verdict.status === 429 && verdict.retryAfterSec !== undefined) {
      res.setHeader('Retry-After', String(verdict.retryAfterSec));
      sendError(res, verdict.status, verdict.code, verdict.error, { retryAfterSec: verdict.retryAfterSec });
    } else {
      sendError(res, verdict.status, verdict.code, verdict.error);
    }
    return null;
  }
  return verdict.session;
}

export function admitRoute(
  { ctx, req, res, method, pathname }: RouteRequest,
  methods: readonly string[],
  level: AuthLevel,
  options?: { sendAllow: boolean },
): SessionState | null {
  if (!methods.includes(method)) {
    if (options?.sendAllow) res.setHeader('Allow', methods.join(', '));
    sendError(res, 405, 'METHOD_NOT_ALLOWED', `Method ${method} not allowed on ${pathname}`);
    return null;
  }
  return admitAuth(ctx, req, res, level);
}

export function checkAuth(
  ctx: RouteContext,
  req: IncomingMessage,
  res: ServerResponse,
  level: AuthLevel,
): boolean {
  return admitAuth(ctx, req, res, level) !== null;
}

export function handleKernelError(res: ServerResponse, err: unknown): void {
  const e = err as Error & { code?: string; status?: number };
  if (e?.status && e?.code) {
    if (e.status === 413 && !res.headersSent) {
      res.setHeader('Connection', 'close');
    }
    sendError(res, e.status, e.code, e.message);
    return;
  }
  if (e?.code === 'BAD_REQUEST' || e?.code === 'INVALID_ARGUMENT' || e?.code === 'INVALID_PARAMS') {
    sendError(res, 400, e.code, e.message);
    return;
  }
  if (e?.code === 'PERMISSION_DENIED' || e?.code === 'FORBIDDEN') {
    sendError(res, 403, e.code, e.message);
    return;
  }
  if (e?.code === 'NOT_FOUND') {
    sendError(res, 404, 'NOT_FOUND', e.message);
    return;
  }
  if (e?.code === 'CONFLICT' || e?.code === 'DB_EPOCH_MISMATCH') {
    sendError(res, 409, e.code, e.message);
    return;
  }
  if (e?.code === 'BUDGET_EXCEEDED') {
    sendError(res, 402, 'BUDGET_EXCEEDED', e.message);
    return;
  }
  sendError(
    res,
    502,
    e?.code ?? 'KERNEL_ERROR',
    e instanceof Error ? e.message : 'Kernel write failed',
  );
}

/** Public webhook failures must never expose kernel transport details such as a UDS path. */
export function handleWebhookError(res: ServerResponse, err?: unknown): void {
  const e = err as Error & { code?: string; status?: number };
  // Preserve intentionally safe HTTP parsing errors such as body-size limits.
  if (e?.status && e?.code && e.status >= 400 && e.status < 500) {
    sendError(res, e.status, e.code, e.message);
    return;
  }
  sendError(res, 502, 'WEBHOOK_UNAVAILABLE', 'Webhook delivery is temporarily unavailable');
}

const AUTH_REJECT_LOG_WINDOW_MS = 10_000;
const MAX_AUTH_REJECT_LOG_KEYS = 512;

interface AuthRejectThrottleEntry {
  lastEmittedAt: number;
  suppressed: number;
}

const authRejectThrottleByStore = new WeakMap<object, Map<string, AuthRejectThrottleEntry>>();

function classifyAuthSchemeForLog(authHeader: string | string[] | undefined): 'Bearer' | 'LeafSig' | 'other' | undefined {
  const raw = typeof authHeader === 'string' ? authHeader : Array.isArray(authHeader) ? authHeader[0] : undefined;
  if (!raw?.trim()) return undefined;
  const scheme = raw.trim().split(/\s+/, 1)[0]?.toLowerCase() ?? '';
  if (scheme === 'bearer') return 'Bearer';
  if (scheme === 'leafsig') return 'LeafSig';
  return 'other';
}

/**
 * Emits a sanitized, flood-throttled single-line structured JSON log for Gateway 401/403
 * authentication/authorization rejections. Never logs tokens, cookies, query strings, or bodies.
 */
export function logGatewayAuthRejection(
  ctx: Pick<RouteContext, 'store' | 'config' | 'now' | 'authLog'>,
  req: IncomingMessage,
  res: ServerResponse,
  method: string,
  normalizedRoute: string,
): void {
  const status = res.statusCode;
  if (status !== 401 && status !== 403) return;
  const nowMs = ctx.now ? ctx.now() : Date.now();
  const code = getRecordedErrorCode(res) ?? (status === 401 ? 'UNAUTHORIZED' : 'FORBIDDEN');
  const clientIp = resolveClientIp(req, ctx.config.trustProxy);
  const authScheme = classifyAuthSchemeForLog(req.headers.authorization);
  const hasCookie = typeof req.headers.cookie === 'string' && req.headers.cookie.trim().length > 0;
  const hasRootTokenHeader = req.headers['x-leaf-root-token'] !== undefined;

  let throttleMap = authRejectThrottleByStore.get(ctx.store);
  if (!throttleMap) {
    throttleMap = new Map();
    authRejectThrottleByStore.set(ctx.store, throttleMap);
  }
  const throttleKey = `${clientIp}\0${status}\0${code}\0${method}\0${normalizedRoute}`;
  const existing = throttleMap.get(throttleKey);
  let suppressed = 0;
  if (existing && nowMs - existing.lastEmittedAt < AUTH_REJECT_LOG_WINDOW_MS) {
    existing.suppressed += 1;
    return;
  }
  if (existing) {
    suppressed = existing.suppressed;
    throttleMap.delete(throttleKey);
  }
  if (throttleMap.size >= MAX_AUTH_REJECT_LOG_KEYS) {
    for (const [k, v] of throttleMap) {
      if (nowMs - v.lastEmittedAt >= AUTH_REJECT_LOG_WINDOW_MS) throttleMap.delete(k);
      if (throttleMap.size < MAX_AUTH_REJECT_LOG_KEYS) break;
    }
    while (throttleMap.size >= MAX_AUTH_REJECT_LOG_KEYS) {
      const oldest = throttleMap.keys().next().value;
      if (oldest === undefined) break;
      throttleMap.delete(oldest);
    }
  }
  throttleMap.set(throttleKey, { lastEmittedAt: nowMs, suppressed: 0 });

  const entry: Record<string, unknown> = {
    event: 'gateway.auth.rejected',
    status,
    code,
    method,
    route: normalizedRoute,
    clientIp,
    hasCookie,
    ...(authScheme ? { authScheme } : {}),
    ...(hasRootTokenHeader ? { hasRootTokenHeader: true } : {}),
    ...(suppressed > 0 ? { suppressed } : {}),
    ts: nowMs,
  };
  if (ctx.authLog) {
    try { ctx.authLog(entry); } catch { /* never break response path */ }
    return;
  }
  try {
    process.stderr.write(`${JSON.stringify(entry)}\n`);
  } catch { /* ignore stderr errors */ }
}
