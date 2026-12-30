// RFC 6455 full-duplex connection state machine and HTTP server upgrade handler.

import crypto from 'node:crypto';
import type http from 'node:http';
import type net from 'node:net';
import type { Duplex } from 'node:stream';
import {
  DEFAULT_MAX_WS_BUFFERED_BYTES,
  DEFAULT_MAX_WS_FRAGMENTS,
  DEFAULT_MAX_WS_PAYLOAD_BYTES,
  DEFAULT_WS_WRITE_DRAIN_TIMEOUT_MS,
  WS_KEY_RE,
  WS_MAGIC_GUID,
  encodeClosePayload,
  encodeWsFrame,
  parseClosePayload,
  safeWrite,
  type Rfc6455Options,
  type TransportConnection,
} from './framing.ts';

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

export class Rfc6455ClientConnection extends Rfc6455Connection {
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
