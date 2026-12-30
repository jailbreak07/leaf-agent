// RFC 6455 wire framing, close payload codec, heartbeat ping helper, and shared transport types.

import crypto from 'node:crypto';
import type net from 'node:net';
import type { Duplex } from 'node:stream';
import type tls from 'node:tls';

export const WS_MAGIC_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
export const WS_KEY_RE = /^[A-Za-z0-9+/]{22}==$/;
export const DEFAULT_MAX_WS_PAYLOAD_BYTES = 4 * 1024 * 1024;
export const DEFAULT_MAX_WS_FRAGMENTS = 1024;
export const DEFAULT_MAX_WS_BUFFERED_BYTES = 16 * 1024 * 1024;
export const DEFAULT_WS_WRITE_DRAIN_TIMEOUT_MS = 30_000;
export const DEFAULT_WS_HANDSHAKE_TIMEOUT_MS = 15_000;

export interface TransportConnection {
  send(payload: string): void;
  close(code?: number, reason?: string): void;
  isOpen(): boolean;
  onMessage(handler: (payload: string) => void): void;
  onClose(handler: (code: number, reason: string) => void): void;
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

export interface Rfc6455Options {
  maxPayloadBytes?: number;
  maxFragments?: number;
  maxBufferedBytes?: number;
  writeDrainTimeoutMs?: number;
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

const isValidCloseCode = (c: number): boolean =>
  c >= 1000 && c < 5000 && c !== 1004 && c !== 1005 && c !== 1006 && c !== 1015 && (c < 1016 || c >= 3000);

export function encodeWsFrame(opcode: number, payload: Buffer, mask = false): Buffer {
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

export function encodeClosePayload(code: number, reason: string): Buffer {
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

export const safeWrite = (s: Duplex, data: Buffer | string): boolean => {
  if (s.destroyed) return false;
  try { s.write(data); return true; } catch { return false; }
};

export const hardDestroySocket = (s: Duplex | null | undefined): void => {
  if (!s || s.destroyed) return;
  try {
    const sock = s as net.Socket;
    if (typeof sock.resetAndDestroy === 'function') sock.resetAndDestroy();
    else s.destroy();
  } catch {
    try { s.destroy(); } catch { /* ignore */ }
  }
};
