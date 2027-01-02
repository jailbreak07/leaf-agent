import net from 'node:net';
import type { GatewayConfig, TrustProxySetting } from '../config.ts';
import { isLoopbackAddress } from '../loopback.ts';
import type { AuthRequest } from './types.ts';

const requestTrustProxy = new WeakMap<AuthRequest, TrustProxySetting>();
const requestConsoleOrigin = new WeakMap<AuthRequest, string | null>();
const localHttpsOrigins = new WeakSet<AuthRequest>();

export function setRequestTrustProxy(req: AuthRequest, config: GatewayConfig): void {
  requestTrustProxy.set(req, config.trustProxy);
  requestConsoleOrigin.set(req, normalizeConfiguredOrigin(config.consoleBaseUrl));
  if (!config.autoLoopbackHttps || !isLoopbackAddress(req.socket?.remoteAddress) ||
      req.headers['x-forwarded-proto']?.toString().trim().toLowerCase() !== 'https') return;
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
  } catch { return null; }
}
export function getRequestConsoleOrigin(req: AuthRequest): string | null { return requestConsoleOrigin.get(req) ?? null; }
export function trustsForwardedOrigin(req: AuthRequest, trustProxy?: TrustProxySetting): boolean {
  return localHttpsOrigins.has(req) || isTrustedProxyRequest(req, trustProxy);
}
function normalizeIpToken(raw: string | undefined | null): string | null {
  if (!raw) return null;
  let token = raw.trim();
  if (!token || token.length > 64) return null;
  if (token.startsWith('[')) {
    const closeIdx = token.indexOf(']');
    if (closeIdx > 1) token = token.slice(1, closeIdx);
  } else {
    const firstColon = token.indexOf(':');
    if (firstColon > 0 && token.indexOf(':', firstColon + 1) === -1) token = token.slice(0, firstColon);
  }
  const lower = token.toLowerCase();
  const normalized = lower.startsWith('::ffff:') ? lower.slice(7) : lower;
  return net.isIP(normalized) ? normalized : null;
}
export function isTrustedProxyRequest(req?: AuthRequest, trustProxy?: TrustProxySetting): boolean {
  if (!req) return false;
  const effective = trustProxy ?? requestTrustProxy.get(req);
  if (effective === true) return true;
  return effective === 'loopback' && isLoopbackAddress(req.socket?.remoteAddress);
}
export function resolveClientIp(req?: AuthRequest, trustProxy?: TrustProxySetting): string {
  const remoteIp = normalizeIpToken((req?.socket as { remoteAddress?: string } | undefined)?.remoteAddress) ?? 'unknown';
  if (!req || !isTrustedProxyRequest(req, trustProxy)) return remoteIp;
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
export function isSecureRequest(req?: AuthRequest, trustProxy?: TrustProxySetting): boolean {
  if (!req) return false;
  if ((req.socket as { encrypted?: boolean } | undefined)?.encrypted) return true;
  if (!trustsForwardedOrigin(req, trustProxy)) return false;
  const xfp = req.headers['x-forwarded-proto'];
  if (typeof xfp === 'string') return xfp.split(',')[0]?.trim().toLowerCase() === 'https';
  if (Array.isArray(xfp) && xfp[0]) return xfp[0].split(',')[0]?.trim().toLowerCase() === 'https';
  return false;
}
export function parseCookieValues(header: string | undefined): Map<string, string[]> {
  const out = new Map<string, string[]>();
  if (!header) return out;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    const key = part.slice(0, eq).trim();
    const val = part.slice(eq + 1).trim();
    if (!key) continue;
    try {
      const decoded = decodeURIComponent(val);
      const list = out.get(key);
      if (list) list.push(decoded);
      else out.set(key, [decoded]);
    } catch { /* Ignore malformed percent-encoding. */ }
  }
  return out;
}
export function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, values] of parseCookieValues(header)) {
    if (values.length > 0) out[key] = values[values.length - 1]!;
  }
  return out;
}
