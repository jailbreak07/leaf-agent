// WebSocket handshake error parsing and HTTP CONNECT / SOCKS5 proxy tunnel negotiation.

import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import type { Duplex } from 'node:stream';
import { readProxyEnvConfig, shouldProxyUrl } from '../../../platform/src/index.ts';
import { SAFE_AUTH_REASON_HEADER_RE } from './auth.ts';
import { hardDestroySocket } from './framing.ts';

function parseStructuredJsonErrorCode(bodyText: string | undefined): string | undefined {
  if (!bodyText) return undefined;
  const trimmed = bodyText.trim();
  if (!trimmed.startsWith('{')) return undefined;
  try {
    const parsed = JSON.parse(trimmed) as {
      code?: unknown;
      reason?: unknown;
      error?: unknown;
    };
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
    const nested = parsed.error && typeof parsed.error === 'object' && !Array.isArray(parsed.error)
      ? (parsed.error as { code?: unknown; reason?: unknown })
      : undefined;
    const candidates = [
      nested?.code,
      nested?.reason,
      parsed.code,
      parsed.reason,
      typeof parsed.error === 'string' ? parsed.error : undefined,
    ];
    for (const candidate of candidates) {
      if (typeof candidate !== 'string') continue;
      const norm = candidate.trim().toLowerCase();
      if (norm && SAFE_AUTH_REASON_HEADER_RE.test(norm)) return norm;
    }
  } catch {
    // Truncated or non-JSON body -> ignore safely.
  }
  return undefined;
}

export class WebSocketHandshakeError extends Error {
  readonly code: string;
  readonly statusCode?: number;
  readonly authReason?: string;
  readonly wwwAuthenticate?: string;
  readonly contentType?: string;
  readonly errorCode?: string;

  constructor(message: string, code: string, response?: http.IncomingMessage, responseBody?: string) {
    super(message);
    this.code = code;
    if (response) {
      this.statusCode = response.statusCode;
      const raw = response.headers['x-leaf-auth-reason'];
      const reason = (Array.isArray(raw) ? raw[0] : raw)?.trim().toLowerCase();
      // An untrusted header must not become free-form log text or imply revocation.
      if (reason) this.authReason = SAFE_AUTH_REASON_HEADER_RE.test(reason) ? reason : 'unknown';
      const rawWww = response.headers['www-authenticate'];
      this.wwwAuthenticate = (Array.isArray(rawWww) ? rawWww[0] : rawWww)?.trim() || undefined;
      const rawCt = response.headers['content-type'];
      const ct = (Array.isArray(rawCt) ? rawCt[0] : rawCt)?.split(';')[0]?.trim().toLowerCase();
      if (ct) this.contentType = ct;
      if (ct && (ct === 'application/json' || ct.endsWith('+json'))) {
        this.errorCode = parseStructuredJsonErrorCode(responseBody);
      }
    }
  }
}

export function resolveWsProxyUrl(
  requestUrl: URL,
  isSecure: boolean,
  env?: Readonly<Record<string, string | undefined>>,
  platform?: NodeJS.Platform,
): URL | null {
  if (!shouldProxyUrl(requestUrl, env, platform)) return null;
  const cfg = readProxyEnvConfig(env ?? process.env, platform ?? process.platform);
  const raw = isSecure ? (cfg.httpsProxy ?? cfg.httpProxy) : cfg.httpProxy;
  if (!raw) return null;
  try {
    return new URL(raw);
  } catch {
    return null;
  }
}

function decodeProxyCredentialPart(raw: string): string {
  if (!raw) return '';
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

function parseIpv6Bytes(host: string): Buffer | null {
  if (!net.isIPv6(host)) return null;
  let normalized = host;
  const v4DotIdx = normalized.lastIndexOf('.');
  if (v4DotIdx !== -1) {
    const lastColon = normalized.lastIndexOf(':');
    const v4Part = normalized.slice(lastColon + 1);
    const octets = v4Part.split('.').map((p) => Number.parseInt(p, 10));
    if (octets.length !== 4 || octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
    const hi = ((octets[0]! << 8) | octets[1]!).toString(16);
    const lo = ((octets[2]! << 8) | octets[3]!).toString(16);
    normalized = `${normalized.slice(0, lastColon + 1)}${hi}:${lo}`;
  }
  const halves = normalized.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':').filter(Boolean) : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':').filter(Boolean) : [];
  const missing = halves.length === 2 ? 8 - (left.length + right.length) : 0;
  if (missing < 0 || (halves.length === 1 && left.length !== 8)) return null;
  const groups = [...left, ...Array<string>(missing).fill('0'), ...right];
  if (groups.length !== 8) return null;
  const out = Buffer.allocUnsafe(16);
  for (let i = 0; i < 8; i += 1) {
    const val = Number.parseInt(groups[i]!, 16);
    if (!Number.isInteger(val) || val < 0 || val > 0xffff) return null;
    out.writeUInt16BE(val, i * 2);
  }
  return out;
}

export function openHttpConnectTunnel(
  proxyUrl: URL,
  destHost: string,
  destPort: number,
  safeUrl: string,
  signal: AbortSignal,
): Promise<Duplex> {
  return new Promise<Duplex>((resolve, reject) => {
    if (signal.aborted) {
      reject(new WebSocketHandshakeError(`WebSocket proxy handshake aborted (${safeUrl})`, 'handshake_timeout'));
      return;
    }
    const unbracketedDest = destHost.replace(/^\[(.+)\]$/, '$1');
    const authority = unbracketedDest.includes(':') ? `[${unbracketedDest}]:${destPort}` : `${unbracketedDest}:${destPort}`;
    const proxyHost = proxyUrl.hostname.replace(/^\[(.+)\]$/, '$1');
    const proxyPort = Number.parseInt(proxyUrl.port, 10) || (proxyUrl.protocol === 'https:' ? 443 : 80);
    const hasAuth = Boolean(proxyUrl.username || proxyUrl.password);
    const proxyAuth = hasAuth
      ? `Basic ${Buffer.from(`${decodeProxyCredentialPart(proxyUrl.username)}:${decodeProxyCredentialPart(proxyUrl.password)}`, 'utf8').toString('base64')}`
      : undefined;

    const proxyTransport = proxyUrl.protocol === 'https:' ? https : http;
    let settled = false;
    let connectReq: http.ClientRequest;
    try {
      connectReq = proxyTransport.request({
        protocol: proxyUrl.protocol,
        hostname: proxyHost,
        port: proxyPort,
        method: 'CONNECT',
        path: authority,
        headers: {
          Host: authority,
          'Proxy-Connection': 'Keep-Alive',
          ...(proxyAuth ? { 'Proxy-Authorization': proxyAuth } : {}),
        },
        agent: false,
      });
    } catch (err) {
      reject(err instanceof Error ? err : new Error(String(err)));
      return;
    }

    const onAbort = () => {
      if (settled) return;
      settled = true;
      hardDestroySocket(connectReq.socket);
      try { connectReq.destroy(); } catch { /* ignore */ }
      reject(new WebSocketHandshakeError(`WebSocket handshake timed out (${safeUrl})`, 'handshake_timeout'));
    };
    signal.addEventListener('abort', onAbort, { once: true });

    const finishReject = (err: Error, sock?: Duplex | null) => {
      signal.removeEventListener('abort', onAbort);
      hardDestroySocket(sock);
      hardDestroySocket(connectReq.socket);
      try { connectReq.destroy(); } catch { /* ignore */ }
      if (settled) return;
      settled = true;
      reject(err);
    };

    connectReq.once('connect', (proxyRes, tunnelSocket, proxyHead) => {
      signal.removeEventListener('abort', onAbort);
      if (settled || signal.aborted) {
        hardDestroySocket(tunnelSocket);
        return;
      }
      if (proxyRes.statusCode !== 200) {
        const status = proxyRes.statusCode;
        const code =
          status === 407 || status === 401
            ? 'proxy_auth_required'
            : status
              ? `proxy_http_${status}`
              : 'proxy_connect_failed';
        finishReject(
          new WebSocketHandshakeError(`WebSocket proxy CONNECT rejected (${safeUrl}, ${code})`, code),
          tunnelSocket,
        );
        return;
      }
      settled = true;
      if (proxyHead.byteLength > 0) {
        tunnelSocket.unshift(proxyHead);
      }
      resolve(tunnelSocket);
    });

    connectReq.once('response', (proxyRes) => {
      proxyRes.resume();
      const status = proxyRes.statusCode;
      const code =
        status === 407 || status === 401
          ? 'proxy_auth_required'
          : status
            ? `proxy_http_${status}`
            : 'proxy_connect_failed';
      finishReject(
        new WebSocketHandshakeError(`WebSocket proxy CONNECT rejected (${safeUrl}, ${code})`, code),
        proxyRes.socket,
      );
    });

    connectReq.on('error', (err: NodeJS.ErrnoException) => {
      const rawCode = err.code && /^[A-Z][A-Z0-9_]{0,63}$/.test(err.code) ? err.code.toLowerCase() : 'connect_failed';
      const code = `proxy_${rawCode}`;
      finishReject(new WebSocketHandshakeError(`WebSocket proxy connection failed (${safeUrl}, ${code})`, code));
    });

    connectReq.end();
  });
}

export function openSocks5Tunnel(
  proxyUrl: URL,
  destHost: string,
  destPort: number,
  safeUrl: string,
  signal: AbortSignal,
): Promise<Duplex> {
  return new Promise<Duplex>((resolve, reject) => {
    if (signal.aborted) {
      reject(new WebSocketHandshakeError(`WebSocket SOCKS5 handshake aborted (${safeUrl})`, 'handshake_timeout'));
      return;
    }
    const unbracketedDest = destHost.replace(/^\[(.+)\]$/, '$1');
    const proxyHost = proxyUrl.hostname.replace(/^\[(.+)\]$/, '$1');
    const proxyPort = Number.parseInt(proxyUrl.port, 10) || 1080;
    const hasAuth = Boolean(proxyUrl.username || proxyUrl.password);
    const userBuf = hasAuth ? Buffer.from(decodeProxyCredentialPart(proxyUrl.username), 'utf8') : Buffer.alloc(0);
    const passBuf = hasAuth ? Buffer.from(decodeProxyCredentialPart(proxyUrl.password), 'utf8') : Buffer.alloc(0);
    if (userBuf.byteLength > 255 || passBuf.byteLength > 255) {
      reject(new WebSocketHandshakeError(`SOCKS5 credentials exceed 255 bytes (${safeUrl})`, 'proxy_auth_required'));
      return;
    }

    const destAddrPayload = (() => {
      if (net.isIPv4(unbracketedDest)) {
        const octets = unbracketedDest.split('.').map((p) => Number.parseInt(p, 10));
        return Buffer.from([0x01, octets[0]!, octets[1]!, octets[2]!, octets[3]!]);
      }
      const v6 = parseIpv6Bytes(unbracketedDest);
      if (v6) {
        return Buffer.concat([Buffer.from([0x04]), v6]);
      }
      const hostBuf = Buffer.from(unbracketedDest, 'utf8');
      if (hostBuf.byteLength === 0 || hostBuf.byteLength > 255) return null;
      return Buffer.concat([Buffer.from([0x03, hostBuf.byteLength]), hostBuf]);
    })();
    if (!destAddrPayload) {
      reject(new WebSocketHandshakeError(`Invalid SOCKS5 destination host (${safeUrl})`, 'proxy_connect_failed'));
      return;
    }

    const sock = net.connect({ host: proxyHost, port: proxyPort });
    let settled = false;
    let rx: Buffer = Buffer.alloc(0);
    let stage: 'greeting' | 'auth' | 'connect_hdr' | 'connect_domain' | 'done' = 'greeting';
    let domainReplyTotal = 0;

    const cleanupListeners = () => {
      signal.removeEventListener('abort', onAbort);
      sock.off('data', onData);
      sock.off('error', onError);
      sock.off('close', onClose);
      sock.off('end', onClose);
    };

    const failSocks = (code: string, message: string) => {
      cleanupListeners();
      hardDestroySocket(sock);
      if (settled) return;
      settled = true;
      reject(new WebSocketHandshakeError(message, code));
    };

    const onAbort = () => failSocks('handshake_timeout', `WebSocket handshake timed out (${safeUrl})`);
    const onError = (err: NodeJS.ErrnoException) => {
      const rawCode = err.code && /^[A-Z][A-Z0-9_]{0,63}$/.test(err.code) ? err.code.toLowerCase() : 'connect_failed';
      failSocks(`proxy_${rawCode}`, `WebSocket SOCKS5 proxy failed (${safeUrl}, proxy_${rawCode})`);
    };
    const onClose = () => failSocks('proxy_connect_failed', `WebSocket SOCKS5 proxy closed prematurely (${safeUrl})`);

    const sendConnectRequest = () => {
      const portBuf = Buffer.allocUnsafe(2);
      portBuf.writeUInt16BE(destPort, 0);
      stage = 'connect_hdr';
      sock.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00]), destAddrPayload, portBuf]));
    };

    const finishSuccess = (consumed: number) => {
      const leftover = rx.subarray(consumed);
      rx = Buffer.alloc(0);
      stage = 'done';
      cleanupListeners();
      if (settled || signal.aborted) {
        hardDestroySocket(sock);
        return;
      }
      settled = true;
      if (leftover.byteLength > 0) sock.unshift(leftover);
      resolve(sock);
    };

    const onData = (chunk: Buffer) => {
      rx = rx.byteLength === 0 ? chunk : Buffer.concat([rx, chunk]);
      while (!settled) {
        if (stage === 'greeting') {
          if (rx.byteLength < 2) return;
          const ver = rx[0]!;
          const method = rx[1]!;
          rx = rx.subarray(2);
          if (ver !== 0x05) {
            failSocks('proxy_connect_failed', `Invalid SOCKS5 greeting version (${safeUrl})`);
            return;
          }
          if (method === 0x02 && hasAuth) {
            stage = 'auth';
            sock.write(
              Buffer.concat([
                Buffer.from([0x01, userBuf.byteLength]),
                userBuf,
                Buffer.from([passBuf.byteLength]),
                passBuf,
              ]),
            );
            continue;
          }
          if (method === 0x00) {
            sendConnectRequest();
            continue;
          }
          failSocks('proxy_auth_required', `WebSocket SOCKS5 proxy authentication required (${safeUrl}, proxy_auth_required)`);
          return;
        }
        if (stage === 'auth') {
          if (rx.byteLength < 2) return;
          const authVer = rx[0]!;
          const status = rx[1]!;
          rx = rx.subarray(2);
          if (authVer !== 0x01 || status !== 0x00) {
            failSocks('proxy_auth_required', `WebSocket SOCKS5 proxy authentication rejected (${safeUrl}, proxy_auth_required)`);
            return;
          }
          sendConnectRequest();
          continue;
        }
        if (stage === 'connect_hdr') {
          if (rx.byteLength < 4) return;
          const ver = rx[0]!;
          const rep = rx[1]!;
          const atyp = rx[3]!;
          if (ver !== 0x05 || rep !== 0x00) {
            failSocks('proxy_connect_failed', `WebSocket SOCKS5 CONNECT rejected (${safeUrl}, rep=${rep})`);
            return;
          }
          if (atyp === 0x01) {
            if (rx.byteLength < 4 + 4 + 2) return;
            finishSuccess(10);
            return;
          }
          if (atyp === 0x04) {
            if (rx.byteLength < 4 + 16 + 2) return;
            finishSuccess(22);
            return;
          }
          if (atyp === 0x03) {
            if (rx.byteLength < 5) return;
            domainReplyTotal = 5 + rx[4]! + 2;
            stage = 'connect_domain';
            continue;
          }
          failSocks('proxy_connect_failed', `Invalid SOCKS5 address type (${safeUrl})`);
          return;
        }
        if (stage === 'connect_domain') {
          if (rx.byteLength < domainReplyTotal) return;
          finishSuccess(domainReplyTotal);
          return;
        }
        return;
      }
    };

    signal.addEventListener('abort', onAbort, { once: true });
    sock.on('data', onData);
    sock.on('error', onError);
    sock.once('close', onClose);
    sock.once('end', onClose);
    sock.once('connect', () => {
      if (settled) return;
      sock.write(hasAuth ? Buffer.from([0x05, 0x02, 0x00, 0x02]) : Buffer.from([0x05, 0x01, 0x00]));
    });
  });
}
