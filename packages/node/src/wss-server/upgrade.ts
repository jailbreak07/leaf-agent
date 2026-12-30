import type http from 'node:http';
import type { Duplex } from 'node:stream';
import type { ConnectionMetrics } from '../../../platform/src/index.ts';
import {
  DEFAULT_MAX_WS_FRAGMENTS,
  DEFAULT_MAX_WS_PAYLOAD_BYTES,
  createTokenAuthenticator,
  upgradeHttpToWebSocket,
  type AuthResult,
  type TransportConnection,
} from '../rfc6455.ts';
import { resolveUpgradePeerIp } from './auth-helpers.ts';
import {
  DEFAULT_MAX_WS_CONNECTIONS,
  DEFAULT_WS_AUTH_FAIL_RATE_LIMIT_MAX,
  DEFAULT_WS_AUTH_FAIL_RATE_LIMIT_WINDOW_MS,
  type ConnectionAuthScope,
  type ControlPlaneWssServerOptions,
} from './contracts.ts';
import { extractAuthScope, writeHttpErr } from './protocol-helpers.ts';

const MAX_AUTH_FAIL_RATE_BUCKETS = 4096;

interface AuthFailRateBucket {
  count: number;
  resetAt: number;
}

interface UpgradeHost {
  readonly closed: boolean;
  readonly revocationSeq: number;
  readonly revocationEpochByNode: ReadonlyMap<string, number>;
  readonly allConns: ReadonlySet<TransportConnection>;
  readonly connections: ConnectionMetrics;
  attachConnection(conn: TransportConnection, auth?: ConnectionAuthScope, startSeq?: number): void;
}

export class UpgradeGate {
  private readonly host: UpgradeHost;
  private readonly opts: ControlPlaneWssServerOptions;
  private readonly now: () => number;
  private readonly authFn?: (req: http.IncomingMessage, bodySha256Hex?: string) => AuthResult | Promise<AuthResult>;
  private pendingUpgrades = 0;
  private readonly authFailBuckets = new Map<string, AuthFailRateBucket>();

  constructor(host: UpgradeHost, opts: ControlPlaneWssServerOptions, now: () => number) {
    this.host = host;
    this.opts = opts;
    this.now = now;
    this.authFn = opts.authenticate ?? (opts.nodeTokens ? createTokenAuthenticator(opts.nodeTokens) : undefined);
  }

  reset(): void {
    this.pendingUpgrades = 0;
    this.authFailBuckets.clear();
  }

  resolveMaxConnections(): number {
    const raw = this.opts.maxConnections;
    return typeof raw === 'number' && Number.isFinite(raw) && raw >= 1
      ? Math.floor(raw)
      : DEFAULT_MAX_WS_CONNECTIONS;
  }

  resolveAuthFailRateLimit(): { max: number; windowMs: number } {
    const rawMax = this.opts.authFailRateLimitMax;
    const rawWin = this.opts.authFailRateLimitWindowMs;
    const max =
      typeof rawMax === 'number' && Number.isFinite(rawMax) && rawMax >= 1
        ? Math.floor(rawMax)
        : DEFAULT_WS_AUTH_FAIL_RATE_LIMIT_MAX;
    const windowMs =
      typeof rawWin === 'number' && Number.isFinite(rawWin) && rawWin >= 1
        ? Math.floor(rawWin)
        : DEFAULT_WS_AUTH_FAIL_RATE_LIMIT_WINDOW_MS;
    return { max, windowMs };
  }

  checkAuthFailRateLimit(peerIp: string): { blocked: false } | { blocked: true; retryAfterSec: number } {
    const { max } = this.resolveAuthFailRateLimit();
    const now = this.now();
    const bucket = this.authFailBuckets.get(peerIp);
    if (!bucket) return { blocked: false };
    if (now >= bucket.resetAt) {
      this.authFailBuckets.delete(peerIp);
      return { blocked: false };
    }
    if (bucket.count >= max) {
      const retryAfterSec = Math.max(1, Math.ceil((bucket.resetAt - now) / 1000));
      return { blocked: true, retryAfterSec };
    }
    return { blocked: false };
  }

  recordAuthFailure(peerIp: string): void {
    const { windowMs } = this.resolveAuthFailRateLimit();
    const now = this.now();
    const existing = this.authFailBuckets.get(peerIp);
    if (existing && now < existing.resetAt) {
      existing.count += 1;
      this.authFailBuckets.delete(peerIp);
      this.authFailBuckets.set(peerIp, existing);
      return;
    }
    if (existing) {
      this.authFailBuckets.delete(peerIp);
    }
    if (this.authFailBuckets.size >= MAX_AUTH_FAIL_RATE_BUCKETS) {
      for (const [k, b] of this.authFailBuckets) {
        if (now >= b.resetAt) this.authFailBuckets.delete(k);
        if (this.authFailBuckets.size < MAX_AUTH_FAIL_RATE_BUCKETS) break;
      }
      while (this.authFailBuckets.size >= MAX_AUTH_FAIL_RATE_BUCKETS) {
        const oldestKey = this.authFailBuckets.keys().next().value;
        if (oldestKey === undefined) break;
        this.authFailBuckets.delete(oldestKey);
      }
    }
    this.authFailBuckets.set(peerIp, { count: 1, resetAt: now + windowMs });
  }

  handleUpgrade(req: http.IncomingMessage, socket: Duplex, head: Buffer, opts: { rejectUnknownPath?: boolean } = {}): boolean {
    const wsPath = this.opts.path ?? '/ws/node';
    socket.on('error', () => { if (!socket.destroyed) socket.destroy(); });
    let reqUrl: URL;
    try { reqUrl = new URL(req.url ?? '/', 'http://localhost'); } catch { writeHttpErr(socket, '400 Bad Request'); return true; }
    if (reqUrl.pathname !== wsPath) {
      if (opts.rejectUnknownPath !== false) { writeHttpErr(socket, '404 Not Found'); return true; }
      return false;
    }
    if (this.host.closed) {
      writeHttpErr(socket, '503 Service Unavailable');
      return true;
    }
    const peerIp = resolveUpgradePeerIp(req, this.opts.trustProxy);
    const rateLimit = this.checkAuthFailRateLimit(peerIp);
    if (rateLimit.blocked) {
      this.host.connections.reject();
      writeHttpErr(socket, '429 Too Many Requests', { 'Retry-After': String(rateLimit.retryAfterSec) });
      return true;
    }
    const maxConnections = this.resolveMaxConnections();
    if (this.host.allConns.size + this.pendingUpgrades >= maxConnections) {
      this.host.connections.reject();
      writeHttpErr(socket, '503 Service Unavailable', { 'Retry-After': '1' });
      return true;
    }
    const upgradeStartSeq = this.host.revocationSeq;
    const finishUpgrade = (authRes: AuthResult | undefined, wasPaused = false): void => {
      if (socket.destroyed || socket.readableEnded || !socket.writable || this.host.closed) {
        if (!socket.destroyed) { try { socket.destroy(); } catch { /* ignore */ } }
        return;
      }
      const parsedAuth = extractAuthScope(authRes);
      if (!parsedAuth.ok) {
        const { statusCode, statusText, headers } = parsedAuth.failure;
        if (statusCode === 401 || statusCode === 403) {
          this.host.connections.reject();
          this.recordAuthFailure(peerIp);
        }
        writeHttpErr(socket, `${statusCode} ${statusText}`, headers);
        return;
      }
      const authScope = parsedAuth.authScope;
      if (authScope?.allowedNodeId !== undefined && (this.host.revocationEpochByNode.get(authScope.allowedNodeId) ?? 0) > upgradeStartSeq) {
        this.host.connections.reject();
        this.recordAuthFailure(peerIp);
        writeHttpErr(socket, '401 Unauthorized', { 'X-Leaf-Auth-Reason': 'credential_revoked' });
        return;
      }
      if (this.host.allConns.size >= this.resolveMaxConnections()) {
        this.host.connections.reject();
        writeHttpErr(socket, '503 Service Unavailable', { 'Retry-After': '1' });
        return;
      }
      const conn = upgradeHttpToWebSocket(req, socket, head, {
        maxPayloadBytes: this.opts.maxPayloadBytes ?? DEFAULT_MAX_WS_PAYLOAD_BYTES,
        maxFragments: this.opts.maxFragments ?? DEFAULT_MAX_WS_FRAGMENTS,
      });
      if (conn) {
        this.host.attachConnection(conn, authScope, upgradeStartSeq);
        if (wasPaused && !socket.destroyed) socket.resume();
      }
    };

    if (this.authFn) {
      let authRes: AuthResult | Promise<AuthResult>;
      try { authRes = this.authFn(req); } catch { writeHttpErr(socket, '500 Internal Server Error'); return true; }
      if (authRes && typeof (authRes as Promise<AuthResult>).then === 'function') {
        socket.pause();
        this.pendingUpgrades += 1;
        let pendingReleased = false;
        const releasePending = () => {
          if (pendingReleased) return;
          pendingReleased = true;
          this.pendingUpgrades = Math.max(0, this.pendingUpgrades - 1);
        };
        void (authRes as Promise<AuthResult>).then(
          (resolved) => {
            releasePending();
            finishUpgrade(resolved, true);
          },
          () => {
            releasePending();
            if (!socket.destroyed && !this.host.closed) writeHttpErr(socket, '500 Internal Server Error');
            else if (!socket.destroyed) { try { socket.destroy(); } catch { /* ignore */ } }
          },
        );
        return true;
      }
      finishUpgrade(authRes as AuthResult);
      return true;
    }
    finishUpgrade(undefined);
    return true;
  }
}
