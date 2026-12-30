import http from 'node:http';
import net from 'node:net';

export function normalizePeerIpToken(raw: string | undefined | null): string | null {
  if (!raw) return null;
  let token = raw.trim();
  if (!token || token.length > 64) return null;
  if (token.startsWith('[')) { const closeIdx = token.indexOf(']'); if (closeIdx > 1) token = token.slice(1, closeIdx); }
  else { const firstColon = token.indexOf(':'); if (firstColon > 0 && token.indexOf(':', firstColon + 1) === -1) token = token.slice(0, firstColon); }
  const lower = token.toLowerCase();
  const normalized = lower.startsWith('::ffff:') ? lower.slice(7) : lower;
  return net.isIP(normalized) ? normalized : null;
}

export function isLoopbackPeerAddress(raw: string | undefined | null): boolean {
  const ip = normalizePeerIpToken(raw);
  return ip === '::1' || Boolean(ip?.startsWith('127.'));
}

export function resolveUpgradePeerIp(req: http.IncomingMessage, trustProxy: boolean | 'loopback' | undefined): string {
  const remoteRaw = req.socket?.remoteAddress;
  const remoteIp = normalizePeerIpToken(remoteRaw) ?? 'unknown';
  const trusted = trustProxy === true || (trustProxy === 'loopback' && isLoopbackPeerAddress(remoteRaw));
  if (!trusted) return remoteIp;
  const rawXff = req.headers['x-forwarded-for'];
  const headerVal = typeof rawXff === 'string' ? rawXff : Array.isArray(rawXff) ? rawXff.join(',') : undefined;
  if (headerVal) for (const part of headerVal.split(',').reverse()) { const ip = normalizePeerIpToken(part); if (ip) return ip; }
  return remoteIp;
}
