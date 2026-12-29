// Pure-Node RFC 6455 WebSocket server & client framing, upgrade validation,
// and timing-safe Bearer auth helpers.

import crypto from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import type { Duplex } from 'node:stream';
import tls from 'node:tls';
import { readProxyEnvConfig, shouldProxyUrl } from '../../platform/src/index.ts';
import type { NodePlacement } from './protocol.ts';

const WS_MAGIC_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const WS_KEY_RE = /^[A-Za-z0-9+/]{22}==$/;
export const DEFAULT_MAX_WS_PAYLOAD_BYTES = 4 * 1024 * 1024;
export const DEFAULT_MAX_WS_FRAGMENTS = 1024;
export const DEFAULT_MAX_WS_BUFFERED_BYTES = 16 * 1024 * 1024;
export const DEFAULT_WS_WRITE_DRAIN_TIMEOUT_MS = 30_000;
export const DEFAULT_WS_HANDSHAKE_TIMEOUT_MS = 15_000;

export interface TransportConnection {
  send(payload: string): void; close(code?: number, reason?: string): void; isOpen(): boolean;
  onMessage(handler: (payload: string) => void): void; onClose(handler: (code: number, reason: string) => void): void;
  onError(handler: (error: Error) => void): void;
  onActivity?: (handler: () => void) => void;
  ping?: (signal: AbortSignal) => Promise<void>;
  pause?: () => void;
  resume?: () => void;
  destroy?: (reason?: string) => void;
}
export interface NodeWebSocketConnection extends TransportConnection {
  /** Wait for the peer to read preceding frames. Only one Ping may be outstanding. */
  ping(signal: AbortSignal): Promise<void>;
}

// Track a single outstanding control frame per socket. A late rejection from a
// replaced transport must not tear down its successor.
export function startWebSocketPings(conn: TransportConnection, heartbeatMs: number, onTimeout: () => void): () => void {
  if (!conn.ping || !Number.isFinite(heartbeatMs) || heartbeatMs <= 0) return () => {};
  const intervalMs = Math.max(1_000, Math.floor(heartbeatMs));
  const timeoutMs = Math.max(1_000, Math.floor(intervalMs * 0.75));
  let stopped = false, pending = false;
  const timer = setInterval(async () => {
    if (pending || stopped || !conn.isOpen()) return;
    pending = true;
    try { await conn.ping!(AbortSignal.timeout(timeoutMs)); }
    catch { if (!stopped && conn.isOpen()) onTimeout(); }
    finally { pending = false; }
  }, intervalMs);
  timer.unref?.();
  return () => { stopped = true; clearInterval(timer); };
}

export interface Rfc6455Options {
  maxPayloadBytes?: number;
  maxFragments?: number;
  maxBufferedBytes?: number;
  writeDrainTimeoutMs?: number;
}
export type AuthResult =
  | boolean
  | {
    ok: boolean;
    reason?: string;
    retryable?: boolean;
    httpStatus?: number;
    retryAfterSeconds?: number;
    authScheme?: 'bearer' | 'leafsig';
    allowedNodeId?: string;
    allowedPlacement?: NodePlacement;
    allowedCapabilities?: readonly string[];
    keyId?: string;
  };
export interface AuthFailureHttpResponse {
  statusCode: 401 | 403 | 503;
  statusText: 'Unauthorized' | 'Forbidden' | 'Service Unavailable';
  retryable: boolean;
  reason?: string;
  headers: Record<string, string>;
}
export interface NodeWebSocketOptions {
  authToken?: string;
  headers?: Record<string, string>;
  handshakeTimeoutMs?: number;
  maxPayloadBytes?: number;
  maxFragments?: number;
  maxBufferedBytes?: number;
  writeDrainTimeoutMs?: number;
  env?: Readonly<Record<string, string | undefined>>;
  platform?: NodeJS.Platform;
  ca?: tls.SecureContextOptions['ca'];
  rejectUnauthorized?: boolean;
  signal?: AbortSignal;
}

export const TRANSIENT_AUTH_FAILURE_REASONS: ReadonlySet<string> = new Set([
  'lookup_error',
  'nonce_cache_full',
  'service_unavailable',
  'backend_unavailable',
  'upstream_unavailable',
  'transient_error',
]);

export const RECOVERABLE_AUTH_FAILURE_REASONS: ReadonlySet<string> = new Set([
  'clock_skew_exceeded',
]);

const FORBIDDEN_AUTH_FAILURE_REASONS: ReadonlySet<string> = new Set([
  'forbidden',
  'permission_denied',
  'capability_denied',
  'placement_denied',
]);

const EXPLICIT_REVOKED_AUTH_REASONS: ReadonlySet<string> = new Set([
  'credential_revoked',
  'revoked',
  'node_revoked',
  'invalid_node_token',
]);

const SAFE_AUTH_REASON_HEADER_RE = /^[A-Za-z0-9._:-]{1,64}$/;
const MAX_HANDSHAKE_JSON_ERROR_BYTES = 4096;

export function isTransientAuthFailureReason(reason: string | undefined): boolean {
  if (typeof reason !== 'string') return false;
  return TRANSIENT_AUTH_FAILURE_REASONS.has(reason.trim().toLowerCase());
}

export function isRecoverableAuthFailureReason(reason: string | undefined): boolean {
  if (typeof reason !== 'string') return false;
  return RECOVERABLE_AUTH_FAILURE_REASONS.has(reason.trim().toLowerCase());
}

export function classifyAuthFailure(authRes: AuthResult | undefined): AuthFailureHttpResponse {
  const obj = typeof authRes === 'object' && authRes !== null ? authRes : null;
  const reason = typeof obj?.reason === 'string' && obj.reason.trim().length > 0 ? obj.reason.trim() : undefined;
  const normReason = reason?.toLowerCase();

  if (obj?.retryable === true || obj?.httpStatus === 503 || isTransientAuthFailureReason(normReason)) {
    const rawRetryAfter = obj?.retryAfterSeconds;
    const retryAfterSeconds =
      typeof rawRetryAfter === 'number' && Number.isFinite(rawRetryAfter) && rawRetryAfter > 0
        ? Math.max(1, Math.min(60, Math.ceil(rawRetryAfter)))
        : 1;
    const headers: Record<string, string> = { 'Retry-After': String(retryAfterSeconds) };
    if (reason && SAFE_AUTH_REASON_HEADER_RE.test(reason)) {
      headers['X-Leaf-Auth-Reason'] = reason;
    }
    return {
      statusCode: 503,
      statusText: 'Service Unavailable',
      retryable: true,
      ...(reason !== undefined ? { reason } : {}),
      headers,
    };
  }

  if (obj?.httpStatus === 403 || (normReason !== undefined && FORBIDDEN_AUTH_FAILURE_REASONS.has(normReason))) {
    const headerReason = normReason && SAFE_AUTH_REASON_HEADER_RE.test(normReason) ? normReason : 'forbidden';
    return {
      statusCode: 403,
      statusText: 'Forbidden',
      retryable: false,
      ...(reason !== undefined ? { reason } : {}),
      headers: { 'X-Leaf-Auth-Reason': headerReason },
    };
  }

  if (isRecoverableAuthFailureReason(normReason) && normReason) {
    return {
      statusCode: 401,
      statusText: 'Unauthorized',
      retryable: true,
      reason,
      headers: { 'X-Leaf-Auth-Reason': normReason },
    };
  }

  const headers: Record<string, string> = {};
  if (normReason && EXPLICIT_REVOKED_AUTH_REASONS.has(normReason) && SAFE_AUTH_REASON_HEADER_RE.test(normReason)) {
    headers['X-Leaf-Auth-Reason'] = normReason;
  }
  return {
    statusCode: 401,
    statusText: 'Unauthorized',
    retryable: false,
    ...(reason !== undefined ? { reason } : {}),
    headers,
  };
}

export function verifyBearerToken(expected: string, provided: string | undefined): boolean {
  if (!expected || typeof provided !== 'string') return false;
  const token = provided.replace(/^bearer\s+/i, '');
  if (!token) return false;
  return crypto.timingSafeEqual(
    crypto.createHash('sha256').update(expected, 'utf8').digest(),
    crypto.createHash('sha256').update(token, 'utf8').digest(),
  );
}

export function createTokenAuthenticator(
  nodeTokens: Readonly<Record<string, string>>,
): (req: http.IncomingMessage) => AuthResult {
  const entries = Object.entries(nodeTokens);
  return (req: http.IncomingMessage): AuthResult => {
    const auth = req.headers.authorization;
    if (typeof auth !== 'string' || !/^bearer\s+\S+/i.test(auth)) return { ok: false };
    let matched: string | undefined;
    for (const [nodeId, expected] of entries) if (verifyBearerToken(expected, auth)) matched = nodeId;
    return matched !== undefined ? { ok: true, allowedNodeId: matched } : { ok: false };
  };
}

const isValidCloseCode = (c: number): boolean =>
  c >= 1000 && c < 5000 && c !== 1004 && c !== 1005 && c !== 1006 && c !== 1015 && (c < 1016 || c >= 3000);

function encodeWsFrame(opcode: number, payload: Buffer, mask = false): Buffer {
  const len = payload.byteLength;
  const headerLen = (len < 126 ? 2 : len <= 0xffff ? 4 : 10) + (mask ? 4 : 0);
  const out = Buffer.allocUnsafe(headerLen + len);
  out[0] = 0x80 | (opcode & 0x0f);
  let off = 2;
  if (len < 126) {
    out[1] = (mask ? 0x80 : 0) | len;
  } else if (len <= 0xffff) {
    out[1] = (mask ? 0x80 : 0) | 126;
    out.writeUInt16BE(len, 2);
    off = 4;
  } else {
    out[1] = (mask ? 0x80 : 0) | 127;
    out.writeBigUInt64BE(BigInt(len), 2);
    off = 10;
  }
  if (mask) {
    const maskKey = crypto.randomBytes(4);
    maskKey.copy(out, off);
    off += 4;
    for (let i = 0; i < len; i += 1) out[off + i] = payload[i]! ^ maskKey[i & 3]!;
  } else {
    payload.copy(out, off);
  }
  return out;
}

function truncateCloseReason(reason: string): Buffer {
  const raw = Buffer.from(reason, 'utf8');
  if (raw.byteLength <= 123) return raw;
  let end = 123;
  while (end > 0 && (raw[end]! & 0xc0) === 0x80) end -= 1;
  return raw.subarray(0, end);
}

function encodeClosePayload(code: number, reason: string): Buffer {
  const truncated = truncateCloseReason(reason);
  const out = Buffer.allocUnsafe(2 + truncated.byteLength);
  out.writeUInt16BE(isValidCloseCode(code) ? code : 1000, 0);
  truncated.copy(out, 2);
  return out;
}

const STRICT_UTF8_DECODER = new TextDecoder('utf-8', { fatal: true });

export function parseClosePayload(
  payload: Buffer,
): { ok: true; code: number; reason: string } | { ok: false; code: number; reason: string } {
  if (payload.byteLength === 1 || payload.byteLength > 125) {
    return { ok: false, code: 1002, reason: 'invalid_close_payload' };
  }
  const code = payload.byteLength >= 2 ? payload.readUInt16BE(0) : 1000;
  if (!isValidCloseCode(code)) return { ok: false, code: 1002, reason: 'invalid_close_code' };
  if (payload.byteLength <= 2) return { ok: true, code, reason: '' };
  let reason: string;
  try {
    reason = STRICT_UTF8_DECODER.decode(payload.subarray(2));
  } catch {
    return { ok: false, code: 1007, reason: 'invalid_close_reason_utf8' };
  }
  return { ok: true, code, reason };
}

const safeWrite = (s: Duplex, data: Buffer | string): boolean => {
  if (s.destroyed) return false;
  try { s.write(data); return true; } catch { return false; }
};

const hardDestroySocket = (s: Duplex | null | undefined): void => {
  if (!s || s.destroyed) return;
  try {
    const sock = s as net.Socket;
    if (typeof sock.resetAndDestroy === 'function') sock.resetAndDestroy();
    else s.destroy();
  } catch {
    try { s.destroy(); } catch { /* ignore */ }
  }
};

class Rfc6455Connection implements TransportConnection {
  private readonly socket: Duplex;
  private readonly maxPayloadBytes: number;
  private readonly maxFragments: number;
  private readonly maxBufferedBytes: number;
  private readonly writeDrainTimeoutMs: number;
  private readonly expectMasked: boolean;
  private readonly maskOutgoing: boolean;
  private readonly asyncClose: boolean;
  private rxChunks: Buffer[] = []; private rxOffset = 0; private rxBytes = 0;
  private fragOp: number | null = null; private fragChunks: Buffer[] = []; private fragBytes = 0;
  private open = true; private paused = false; private closeEmitted = false;
  private closedCode = 1006; private closedReason = '';
  private closeTimer: ReturnType<typeof setTimeout> | null = null;
  private drainTimer: ReturnType<typeof setTimeout> | null = null;
  private onMsg: ((p: string) => void) | null = null;
  private onCls: ((c: number, r: string) => void) | null = null;
  private onErr: ((e: Error) => void) | null = null;
  private onAct: (() => void) | null = null;
  private pendingPing?: { payload: Buffer; resolve: () => void; reject: (err: Error) => void };
  private readonly handleSocketError: (err: Error) => void;
  private readonly handleSocketEnd: () => void;
  private readonly handleSocketClose: () => void;
  private readonly handleSocketData: (chunk: Buffer) => void;
  private readonly handleSocketDrain: () => void;

  constructor(
    socket: Duplex,
    head: Buffer,
    opts: Rfc6455Options | number = {},
    role: 'server' | 'client' = 'server',
    deferInitialDrain = false,
  ) {
    const cfg = typeof opts === 'number' ? { maxPayloadBytes: opts } : opts;
    this.socket = socket;
    this.maxPayloadBytes = cfg.maxPayloadBytes ?? DEFAULT_MAX_WS_PAYLOAD_BYTES;
    this.maxFragments = cfg.maxFragments ?? DEFAULT_MAX_WS_FRAGMENTS;
    this.maxBufferedBytes =
      typeof cfg.maxBufferedBytes === 'number' && Number.isFinite(cfg.maxBufferedBytes) && cfg.maxBufferedBytes > 0
        ? Math.floor(cfg.maxBufferedBytes)
        : DEFAULT_MAX_WS_BUFFERED_BYTES;
    this.writeDrainTimeoutMs =
      typeof cfg.writeDrainTimeoutMs === 'number' && Number.isFinite(cfg.writeDrainTimeoutMs) && cfg.writeDrainTimeoutMs > 0
        ? Math.floor(cfg.writeDrainTimeoutMs)
        : DEFAULT_WS_WRITE_DRAIN_TIMEOUT_MS;
    this.expectMasked = role === 'server';
    this.maskOutgoing = role === 'client';
    this.asyncClose = role === 'client';
    this.handleSocketError = (err: Error) => { this.onErr?.(err); };
    this.handleSocketEnd = () => { this.destroy('socket_ended'); };
    this.handleSocketClose = () => {
      this.clearCloseTimer();
      this.clearDrainTimer();
      this.detachSocketDataListeners();
      this.emitClose(1006, 'socket_closed');
    };
    this.handleSocketData = (chunk: Buffer) => {
      this.enqueue(chunk);
      if (!this.paused) this.drain();
    };
    this.handleSocketDrain = () => {
      this.clearDrainTimer();
    };
    if (head.byteLength > 0) this.enqueue(head);
    socket.on('error', this.handleSocketError);
    socket.on('end', this.handleSocketEnd);
    socket.on('close', this.handleSocketClose);
    socket.on('data', this.handleSocketData);
    socket.on('drain', this.handleSocketDrain);
    if (head.byteLength > 0 && !deferInitialDrain) {
      queueMicrotask(() => { if (!this.paused) this.drain(); });
    }
  }

  drainInitialHead(): void {
    if (!this.paused && this.rxBytes > 0) this.drain();
  }

  isOpen(): boolean { return this.open && !this.socket.destroyed && this.socket.writable; }
  onMessage(h: (p: string) => void): void { this.onMsg = h; if (!this.paused && this.rxBytes > 0) this.drain(); }
  pause(): void {
    if (!this.open || this.paused) return;
    this.paused = true;
    if (!this.socket.destroyed) this.socket.pause();
  }
  resume(): void {
    if (!this.paused) return;
    this.paused = false;
    if (!this.open || this.socket.destroyed) return;
    this.drain();
    if (!this.paused && this.open && !this.socket.destroyed) this.socket.resume();
  }
  onClose(h: (c: number, r: string) => void): void {
    if (this.closeEmitted) {
      queueMicrotask(() => h(this.closedCode, this.closedReason));
      return;
    }
    this.onCls = h;
  }
  onError(h: (e: Error) => void): void { this.onErr = h; }
  onActivity(h: () => void): void { this.onAct = h; }
  getCloseInfo(): { closed: boolean; code: number; reason: string } {
    return { closed: this.closeEmitted, code: this.closedCode, reason: this.closedReason };
  }
  send(payload: string): void {
    this.writeFrame(0x1, Buffer.from(payload, 'utf8'));
  }
  async ping(signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    // RFC 6455 permits coalescing replies to multiple outstanding Pings.
    if (this.pendingPing) throw new Error('WebSocket Ping already in flight');
    const payload = crypto.randomBytes(8);
    const abort = () => this.pendingPing?.reject(signal.reason);
    try {
      await new Promise<void>((resolve, reject) => {
        this.pendingPing = { payload, resolve, reject };
        signal.addEventListener('abort', abort, { once: true });
        this.writeFrame(0x9, payload);
      });
    } finally {
      signal.removeEventListener('abort', abort);
      this.pendingPing = undefined;
    }
  }
  private writeFrame(opcode: number, payload: Buffer): void {
    if (!this.isOpen()) throw new Error('WebSocket is not open');
    const frame = encodeWsFrame(opcode, payload, this.maskOutgoing);
    const currentBuffered = this.socket.writableLength ?? 0;
    if (currentBuffered + frame.byteLength > this.maxBufferedBytes) {
      this.destroy('write_backpressure_exceeded');
      throw new Error(
        `WebSocket outbound buffer exceeded maxBufferedBytes (${currentBuffered + frame.byteLength} > ${this.maxBufferedBytes})`,
      );
    }
    try {
      const flushed = this.socket.write(frame);
      if (this.socket.errored) throw this.socket.errored;
      if (!flushed) {
        this.armDrainTimer();
      } else if ((this.socket.writableLength ?? 0) === 0) {
        this.clearDrainTimer();
      }
    } catch (err) {
      this.destroy('write_error');
      throw err;
    }
  }
  close(code = 1000, reason = ''): void { this.shutdown(code, reason, true, false); }
  destroy(reason = 'dropped'): void { this.shutdown(1006, reason, false, true); }

  private armDrainTimer(): void {
    if (this.drainTimer !== null || !this.open || this.socket.destroyed) return;
    this.drainTimer = setTimeout(() => {
      this.drainTimer = null;
      if (!this.open || this.socket.destroyed) return;
      if ((this.socket.writableLength ?? 0) > 0 || this.socket.writableNeedDrain) {
        this.destroy('write_drain_timeout');
      }
    }, this.writeDrainTimeoutMs);
    this.drainTimer.unref?.();
  }

  private clearDrainTimer(): void {
    if (this.drainTimer !== null) {
      clearTimeout(this.drainTimer);
      this.drainTimer = null;
    }
  }

  private clearCloseTimer(): void {
    if (this.closeTimer !== null) {
      clearTimeout(this.closeTimer);
      this.closeTimer = null;
    }
  }

  private detachSocketDataListeners(): void {
    this.socket.off('data', this.handleSocketData);
    this.socket.off('end', this.handleSocketEnd);
    this.socket.off('close', this.handleSocketClose);
    this.socket.off('drain', this.handleSocketDrain);
  }

  private shutdown(code: number, reason: string, sendClose: boolean, hard: boolean): void {
    if (!this.open && !hard) return;
    this.open = false; this.clearBuffers();
    this.clearDrainTimer();
    if (hard) {
      this.clearCloseTimer();
      this.detachSocketDataListeners();
    }
    if (!this.socket.destroyed) {
      if (sendClose) safeWrite(this.socket, encodeWsFrame(0x8, encodeClosePayload(code, reason), this.maskOutgoing));
      try {
        if (hard) {
          this.socket.destroy();
        } else {
          this.socket.end();
          this.clearCloseTimer();
          this.closeTimer = setTimeout(() => {
            this.closeTimer = null;
            if (!this.socket.destroyed) this.socket.destroy();
          }, 250);
          this.closeTimer.unref?.();
        }
      } catch { /* ignore */ }
    }
    this.emitClose(code, reason);
  }

  private clearBuffers(): void {
    this.paused = false;
    this.rxChunks = []; this.rxOffset = 0; this.rxBytes = 0;
    this.fragOp = null; this.fragChunks = []; this.fragBytes = 0;
  }

  private emitClose(code: number, reason: string): void {
    if (this.closeEmitted) return;
    this.closeEmitted = true; this.closedCode = code; this.closedReason = reason;
    this.open = false; this.clearBuffers();
    this.pendingPing?.reject(new Error('WebSocket closed before Pong'));
    const onCls = this.onCls;
    this.onMsg = null; this.onCls = null; this.onErr = null; this.onAct = null;
    if (!onCls) return;
    if (this.asyncClose) {
      queueMicrotask(() => onCls(code, reason));
    } else {
      onCls(code, reason);
    }
  }

  private enqueue(chunk: Buffer): void {
    if (!this.open || chunk.byteLength === 0) return;
    this.rxChunks.push(chunk);
    this.rxBytes += chunk.byteLength;
    if (this.paused && this.rxBytes > Math.max(this.maxPayloadBytes * 2, 16 * 1024)) {
      this.shutdown(1009, 'rx_buffer_overflow', true, true);
    }
  }

  private readRx(len: number, consume: boolean): Buffer {
    const first = this.rxChunks[0]!;
    if (!consume && first.byteLength - this.rxOffset >= len) return first.subarray(this.rxOffset, this.rxOffset + len);
    const out = Buffer.allocUnsafe(len);
    let copied = 0; let idx = 0; let off = this.rxOffset;
    while (copied < len) {
      const c = this.rxChunks[consume ? 0 : idx]!;
      const cur = consume ? this.rxOffset : off;
      const take = Math.min(len - copied, c.byteLength - cur);
      c.copy(out, copied, cur, cur + take);
      copied += take;
      if (consume) { this.rxOffset += take; if (this.rxOffset >= c.byteLength) { this.rxChunks.shift(); this.rxOffset = 0; } }
      else { idx += 1; off = 0; }
    }
    if (consume) this.rxBytes -= len;
    return out;
  }

  private drain(): void {
    while (this.open && !this.paused && this.rxBytes >= 2) {
      const [b0, b1] = this.readRx(2, false);
      const fin = (b0! & 0x80) !== 0; const op = b0! & 0x0f;
      const masked = (b1! & 0x80) !== 0;
      let len = b1! & 0x7f; let off = 2;
      if ((b0! & 0x70) !== 0) return this.shutdown(1002, 'reserved_bits', true, true);
      if (this.expectMasked && !masked) return this.shutdown(1002, 'unmasked_client_frame', true, true);
      if (!this.expectMasked && masked) return this.shutdown(1002, 'masked_server_frame', true, true);
      if ((op >= 0x3 && op <= 0x7) || op >= 0xB) return this.shutdown(1002, 'reserved_opcode', true, true);
      if (op >= 0x8 && (!fin || len > 125)) return this.shutdown(1002, 'invalid_control_frame', true, true);
      if (len === 126) { if (this.rxBytes < 4) return; len = this.readRx(4, false).readUInt16BE(2); off = 4; }
      else if (len === 127) {
        if (this.rxBytes < 10) return;
        const big = this.readRx(10, false).readBigUInt64BE(2);
        if (big > BigInt(this.maxPayloadBytes)) return this.shutdown(1009, 'payload_too_large', true, true);
        len = Number(big); off = 10;
      }
      if (len > this.maxPayloadBytes) return this.shutdown(1009, 'payload_too_large', true, true);
      const maskLen = masked ? 4 : 0;
      if (this.rxBytes < off + maskLen + len) return;
      this.readRx(off, true);
      const mask = masked ? this.readRx(4, true) : null;
      const payload = this.readRx(len, true);
      if (mask) {
        for (let i = 0; i < len; i += 1) payload[i] = payload[i]! ^ mask[i & 3]!;
      }
      this.handleFrame(fin, op, payload);
    }
  }

  private handleFrame(fin: boolean, op: number, payload: Buffer): void {
    this.onAct?.();
    if (op === 0x9) {
      if (this.isOpen()) {
        try { this.writeFrame(0xA, payload); } catch { /* destroyed on backpressure/write error */ }
      }
      return;
    }
    if (op === 0xA) {
      if (this.pendingPing?.payload.equals(payload)) this.pendingPing.resolve();
      return;
    }
    if (op === 0x8) {
      const parsed = parseClosePayload(payload);
      if (!parsed.ok) return this.shutdown(parsed.code, parsed.reason, true, true);
      return this.close(parsed.code, parsed.reason);
    }
    if (op === 0x1 || op === 0x2) {
      if (this.fragOp !== null) return this.shutdown(1002, 'unexpected_data_frame', true, true);
      if (fin) { this.onMsg?.(payload.toString('utf8')); return; }
      this.fragOp = op; this.fragChunks = [payload]; this.fragBytes = payload.byteLength;
      return;
    }
    if (op === 0x0) {
      if (this.fragOp === null) return this.shutdown(1002, 'orphan_continuation', true, true);
      if (this.fragChunks.length >= this.maxFragments) return this.shutdown(1009, 'too_many_fragments', true, true);
      this.fragBytes += payload.byteLength;
      if (this.fragBytes > this.maxPayloadBytes) return this.shutdown(1009, 'payload_too_large', true, true);
      this.fragChunks.push(payload);
      if (fin) {
        const merged = Buffer.concat(this.fragChunks);
        this.fragOp = null; this.fragChunks = []; this.fragBytes = 0;
        this.onMsg?.(merged.toString('utf8'));
      }
    }
  }
}

export class Rfc6455ServerConnection extends Rfc6455Connection {
  constructor(socket: Duplex, head: Buffer, opts: Rfc6455Options | number = {}) {
    super(socket, head, opts, 'server', false);
  }
}

class Rfc6455ClientConnection extends Rfc6455Connection {
  constructor(socket: Duplex, head: Buffer, opts: Rfc6455Options | number = {}, deferInitialDrain = false) {
    super(socket, head, opts, 'client', deferInitialDrain);
  }
}

export function upgradeHttpToWebSocket(
  req: http.IncomingMessage, socket: Duplex, head: Buffer, opts: Rfc6455Options | number = {},
): Rfc6455ServerConnection | null {
  const connTokens = (req.headers.connection ?? '').toLowerCase().split(',').map((t) => t.trim());
  const key = typeof req.headers['sec-websocket-key'] === 'string' ? req.headers['sec-websocket-key'].trim() : '';
  const valid = req.method === 'GET' && req.headers.upgrade?.toLowerCase() === 'websocket' &&
    connTokens.includes('upgrade') && req.headers['sec-websocket-version'] === '13' && WS_KEY_RE.test(key);
  if (!valid) { safeWrite(socket, 'HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n'); try { socket.destroy(); } catch { /* ignore */ } return null; }
  const accept = crypto.createHash('sha1').update(`${key}${WS_MAGIC_GUID}`).digest('base64');
  if (!safeWrite(socket, `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`)) {
    try { socket.destroy(); } catch { /* ignore */ } return null;
  }
  try { (socket as net.Socket).setKeepAlive?.(true, 10_000); } catch { /* ignore */ }
  try { (socket as net.Socket).setNoDelay?.(true); } catch { /* ignore */ }
  return new Rfc6455ServerConnection(socket, head, opts);
}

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

function resolveWsProxyUrl(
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

function openHttpConnectTunnel(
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

function openSocks5Tunnel(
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
