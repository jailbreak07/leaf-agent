// Outbound pure-Node RFC 6455 WebSocket client handshake with TLS and proxy support.

import crypto from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import type { Duplex } from 'node:stream';
import tls from 'node:tls';
import { Rfc6455ClientConnection } from './connection.ts';
import {
  DEFAULT_WS_HANDSHAKE_TIMEOUT_MS,
  WS_MAGIC_GUID,
  hardDestroySocket,
  type NodeWebSocketConnection,
  type NodeWebSocketOptions,
} from './framing.ts';
import {
  WebSocketHandshakeError,
  openHttpConnectTunnel,
  openSocks5Tunnel,
  resolveWsProxyUrl,
} from './proxy-tunnel.ts';

const MAX_HANDSHAKE_JSON_ERROR_BYTES = 4096;

export function openNode24WebSocket(url: string, opts: NodeWebSocketOptions = {}): Promise<NodeWebSocketConnection> {
  return new Promise<NodeWebSocketConnection>((resolve, reject) => {
    let target: URL;
    try {
      target = new URL(url);
    } catch (err) {
      reject(err instanceof Error ? err : new Error(String(err)));
      return;
    }
    const isSecure = target.protocol === 'wss:';
    if (!isSecure && target.protocol !== 'ws:') {
      reject(new Error(`Unsupported WebSocket protocol: ${target.protocol}`));
      return;
    }
    const requestUrl = new URL(target.toString());
    requestUrl.protocol = isSecure ? 'https:' : 'http:';

    const headers: Record<string, string> = { ...(opts.headers ?? {}) };
    if (opts.authToken && !Object.keys(headers).some((k) => k.toLowerCase() === 'authorization')) {
      headers.Authorization = `Bearer ${opts.authToken}`;
    }
    const wsKey = crypto.randomBytes(16).toString('base64');
    const expectedAccept = crypto.createHash('sha1').update(`${wsKey}${WS_MAGIC_GUID}`).digest('base64');
    headers.Connection = 'Upgrade';
    headers.Upgrade = 'websocket';
    headers['Sec-WebSocket-Version'] = '13';
    headers['Sec-WebSocket-Key'] = wsKey;

    const safeUrl = target.origin;
    const rawTimeout = opts.handshakeTimeoutMs ?? DEFAULT_WS_HANDSHAKE_TIMEOUT_MS;
    const handshakeTimeoutMs =
      Number.isFinite(rawTimeout) && rawTimeout > 0 ? Math.max(1, Math.floor(rawTimeout)) : DEFAULT_WS_HANDSHAKE_TIMEOUT_MS;

    const transport = isSecure ? https : http;
    const handshakeAbort = new AbortController();
    let settled = false;
    let req: http.ClientRequest | null = null;
    let activeTunnelSocket: Duplex | null = null;
    let activeTlsSocket: Duplex | null = null;
    let removeExternalAbort: (() => void) | null = null;

    const externalAbortError = (): Error => {
      const reason = opts.signal?.reason;
      if (reason instanceof Error) return reason;
      const error = new Error('WebSocket handshake aborted');
      error.name = 'AbortError';
      return error;
    };

    let handshakeTimer: ReturnType<typeof setTimeout> | null = setTimeout(() => {
      handshakeTimer = null;
      if (settled) return;
      settled = true;
      removeExternalAbort?.(); removeExternalAbort = null;
      handshakeAbort.abort();
      hardDestroySocket(activeTlsSocket);
      hardDestroySocket(activeTunnelSocket);
      hardDestroySocket(req?.socket);
      try { req?.destroy(); } catch { /* ignore */ }
      reject(new WebSocketHandshakeError(
        `WebSocket handshake timed out after ${handshakeTimeoutMs}ms (${safeUrl})`, 'handshake_timeout',
      ));
    }, handshakeTimeoutMs);
    handshakeTimer.unref?.();

    const clearHandshakeTimer = () => {
      if (handshakeTimer !== null) {
        clearTimeout(handshakeTimer);
        handshakeTimer = null;
      }
    };

    const fail = (err: Error, socket?: Duplex | null) => {
      clearHandshakeTimer();
      removeExternalAbort?.(); removeExternalAbort = null;
      handshakeAbort.abort();
      try { socket?.destroy(); } catch { /* ignore */ }
      try { activeTlsSocket?.destroy(); } catch { /* ignore */ }
      try { activeTunnelSocket?.destroy(); } catch { /* ignore */ }
      try { req?.socket?.destroy(); } catch { /* ignore */ }
      try { req?.destroy(); } catch { /* ignore */ }
      if (settled) return;
      settled = true;
      reject(err);
    };

    const onExternalAbort = () => fail(externalAbortError());
    if (opts.signal) {
      if (opts.signal.aborted) { onExternalAbort(); return; }
      opts.signal.addEventListener('abort', onExternalAbort, { once: true });
      removeExternalAbort = () => opts.signal?.removeEventListener('abort', onExternalAbort);
    }

    const startUpgradeRequest = (tunnelSocket: Duplex | null) => {
      if (settled) {
        hardDestroySocket(tunnelSocket);
        return;
      }
      activeTunnelSocket = tunnelSocket;
      if (tunnelSocket) {
        tunnelSocket.on('error', (err: NodeJS.ErrnoException) => {
          if (!settled) {
            const rawCode = err.code && /^[A-Z][A-Z0-9_]{0,63}$/.test(err.code) ? err.code.toLowerCase() : 'connect_failed';
            fail(
              new WebSocketHandshakeError(`WebSocket proxy tunnel failed (${safeUrl}, proxy_${rawCode})`, `proxy_${rawCode}`),
              tunnelSocket,
            );
          }
        });
      }
      const unbracketedHost = target.hostname.replace(/^\[(.+)\]$/, '$1');
      const servername = net.isIP(unbracketedHost) === 0 ? unbracketedHost : undefined;
      try {
        if (tunnelSocket && isSecure) {
          const tunnelAgent = new https.Agent({ keepAlive: false });
          tunnelAgent.createConnection = () => {
            const tlsSock = tls.connect({
              socket: tunnelSocket as net.Socket,
              ...(servername ? { servername } : {}),
              ...(opts.ca !== undefined ? { ca: opts.ca } : {}),
              ...(opts.rejectUnauthorized !== undefined ? { rejectUnauthorized: opts.rejectUnauthorized } : {}),
            });
            activeTlsSocket = tlsSock;
            return tlsSock;
          };
          req = https.request(requestUrl, {
            method: 'GET',
            headers,
            agent: tunnelAgent,
          });
        } else if (tunnelSocket) {
          const tunnelAgent = new http.Agent({ keepAlive: false });
          tunnelAgent.createConnection = () => tunnelSocket as net.Socket;
          req = http.request(requestUrl, {
            method: 'GET',
            headers,
            agent: tunnelAgent,
          });
        } else {
          req = transport.request(requestUrl, {
            method: 'GET',
            headers,
            agent: false,
            ...(isSecure && opts.ca !== undefined ? { ca: opts.ca } : {}),
            ...(isSecure && opts.rejectUnauthorized !== undefined ? { rejectUnauthorized: opts.rejectUnauthorized } : {}),
          });
        }
      } catch (err) {
        fail(err instanceof Error ? err : new Error(String(err)), tunnelSocket);
        return;
      }

      const activeReq = req;
      activeReq.once('upgrade', (res, socket, head) => {
        clearHandshakeTimer();
        if (settled) {
          try { socket.destroy(); } catch { /* ignore */ }
          return;
        }
        const upgradeHdr = (res.headers.upgrade ?? '').toLowerCase();
        const connTokens = (res.headers.connection ?? '').toLowerCase().split(',').map((t) => t.trim());
        const acceptHdr = typeof res.headers['sec-websocket-accept'] === 'string'
          ? res.headers['sec-websocket-accept'].trim()
          : '';
        if (
          res.statusCode !== 101 ||
          upgradeHdr !== 'websocket' ||
          !connTokens.includes('upgrade') ||
          acceptHdr !== expectedAccept
        ) {
          fail(new WebSocketHandshakeError(`WebSocket upgrade handshake invalid (${safeUrl})`, 'handshake_invalid'), socket);
          return;
        }
        settled = true;
        removeExternalAbort?.(); removeExternalAbort = null;
        try { (socket as net.Socket).setKeepAlive?.(true, 10_000); } catch { /* ignore */ }
        try { (socket as net.Socket).setNoDelay?.(true); } catch { /* ignore */ }
        try { (socket as net.Socket).setTimeout?.(0); } catch { /* ignore */ }
        const conn = new Rfc6455ClientConnection(
          socket,
          head,
          {
            maxPayloadBytes: opts.maxPayloadBytes,
            maxFragments: opts.maxFragments,
            maxBufferedBytes: opts.maxBufferedBytes,
            writeDrainTimeoutMs: opts.writeDrainTimeoutMs,
          },
          true,
        );
        resolve(conn);
        if (head.byteLength > 0) {
          queueMicrotask(() => conn.drainInitialHead());
        }
      });

      activeReq.once('response', (res) => {
        const code = res.statusCode && res.statusCode !== 101 ? `http_${res.statusCode}` : 'handshake_invalid';
        const rawCt = res.headers['content-type'];
        const ct = (Array.isArray(rawCt) ? rawCt[0] : rawCt)?.split(';')[0]?.trim().toLowerCase();
        const isJsonAuthRejection =
          (res.statusCode === 401 || res.statusCode === 403) &&
          !res.headers['x-leaf-auth-reason'] &&
          Boolean(ct && (ct === 'application/json' || ct.endsWith('+json')));
        if (!isJsonAuthRejection) {
          res.resume();
          fail(new WebSocketHandshakeError(`WebSocket upgrade rejected (${safeUrl}, ${code})`, code, res), res.socket);
          return;
        }
        const chunks: Buffer[] = [];
        let total = 0;
        let finished = false;
        const finishRejection = () => {
          if (finished) return;
          finished = true;
          const body = chunks.length > 0 ? Buffer.concat(chunks).toString('utf8') : undefined;
          fail(new WebSocketHandshakeError(`WebSocket upgrade rejected (${safeUrl}, ${code})`, code, res, body), res.socket);
        };
        res.on('data', (chunk: Buffer) => {
          if (finished) return;
          const remaining = MAX_HANDSHAKE_JSON_ERROR_BYTES - total;
          if (remaining > 0) {
            chunks.push(chunk.byteLength <= remaining ? chunk : chunk.subarray(0, remaining));
            total += Math.min(chunk.byteLength, remaining);
          }
          if (total >= MAX_HANDSHAKE_JSON_ERROR_BYTES) {
            res.resume();
            finishRejection();
          }
        });
        res.once('end', finishRejection);
        res.once('close', finishRejection);
        res.once('error', finishRejection);
      });

      activeReq.on('error', (err: NodeJS.ErrnoException) => {
        // Avoid copying raw messages, which can include URLs, certificate data or response bytes.
        const code = err.code && /^[A-Z][A-Z0-9_]{0,95}$/.test(err.code) ? err.code : 'connect_failed';
        const syscall = err.syscall && /^[a-z_]{1,32}$/.test(err.syscall) ? err.syscall : undefined;
        const operation = isSecure && (code === 'EPROTO' || !syscall) ? 'TLS handshake' : syscall ?? 'WebSocket connection';
        fail(new WebSocketHandshakeError(`${operation} failed (${safeUrl}, ${code})`, code));
      });

      activeReq.end();
    };

    const proxyUrl = resolveWsProxyUrl(requestUrl, isSecure, opts.env, opts.platform);
    if (!proxyUrl) {
      startUpgradeRequest(null);
      return;
    }

    const destPort = Number.parseInt(target.port, 10) || (isSecure ? 443 : 80);
    const tunnelPromise =
      proxyUrl.protocol === 'socks5:' || proxyUrl.protocol === 'socks:'
        ? openSocks5Tunnel(proxyUrl, target.hostname, destPort, safeUrl, handshakeAbort.signal)
        : openHttpConnectTunnel(proxyUrl, target.hostname, destPort, safeUrl, handshakeAbort.signal);

    tunnelPromise.then(
      (tunnelSocket) => startUpgradeRequest(tunnelSocket),
      (err) => fail(err instanceof Error ? err : new Error(String(err))),
    );
  });
}
