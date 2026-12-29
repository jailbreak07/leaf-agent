import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import net from 'node:net';
import { Duplex } from 'node:stream';
import { describe, it } from 'node:test';
import {
  ControlPlaneWssServer,
  PROTOCOL_VERSION,
  Rfc6455ServerConnection,
  encodeFrame,
  verifyBearerToken,
} from '../src/index.ts';
import {
  DEFAULT_MAX_WS_BUFFERED_BYTES,
  DEFAULT_WS_WRITE_DRAIN_TIMEOUT_MS,
} from '../src/rfc6455.ts';
import { openRawWs } from './helpers/wss.ts';

function encodeClientFrame(opts: {
  fin?: boolean; rsv?: number; opcode: number; masked?: boolean; payload?: Buffer;
}): Buffer {
  const payload = opts.payload ?? Buffer.alloc(0);
  const fin = opts.fin ?? true;
  const rsv = opts.rsv ?? 0;
  const masked = opts.masked ?? true;
  const len = payload.byteLength;
  const headerLen = (len < 126 ? 2 : len <= 0xffff ? 4 : 10) + (masked ? 4 : 0);
  const out = Buffer.alloc(headerLen + len);
  out[0] = (fin ? 0x80 : 0) | ((rsv & 0x7) << 4) | (opts.opcode & 0x0f);
  let off = 2;
  if (len < 126) {
    out[1] = (masked ? 0x80 : 0) | len;
  } else if (len <= 0xffff) {
    out[1] = (masked ? 0x80 : 0) | 126;
    out.writeUInt16BE(len, 2);
    off = 4;
  } else {
    out[1] = (masked ? 0x80 : 0) | 127;
    out.writeBigUInt64BE(BigInt(len), 2);
    off = 10;
  }
  if (masked) {
    const mask = crypto.randomBytes(4);
    mask.copy(out, off);
    off += 4;
    for (let i = 0; i < len; i += 1) out[off + i] = payload[i]! ^ mask[i & 3]!;
  } else {
    payload.copy(out, off);
  }
  return out;
}

function readServerFrame(buf: Buffer): { opcode: number; payload: Buffer; total: number } | null {
  if (buf.byteLength < 2) return null;
  const opcode = buf[0]! & 0x0f;
  let len = buf[1]! & 0x7f;
  let off = 2;
  if (len === 126) {
    if (buf.byteLength < 4) return null;
    len = buf.readUInt16BE(2);
    off = 4;
  } else if (len === 127) {
    if (buf.byteLength < 10) return null;
    len = Number(buf.readBigUInt64BE(2));
    off = 10;
  }
  if (buf.byteLength < off + len) return null;
  return { opcode, payload: buf.subarray(off, off + len), total: off + len };
}

function waitServerCloseCode(socket: net.Socket, initial: Buffer = Buffer.alloc(0)): Promise<number> {
  return new Promise((resolve, reject) => {
    let rx = initial;
    const timer = setTimeout(() => reject(new Error('Timed out waiting for close frame')), 5_000);
    const check = () => {
      while (true) {
        const f = readServerFrame(rx);
        if (!f) break;
        rx = rx.subarray(f.total);
        if (f.opcode === 0x8 && f.payload.byteLength >= 2) {
          clearTimeout(timer);
          socket.destroy();
          resolve(f.payload.readUInt16BE(0));
          return;
        }
      }
    };
    socket.on('data', (chunk: Buffer) => { rx = Buffer.concat([rx, chunk]); check(); });
    socket.on('error', () => {});
    check();
  });
}

function rawHttpExchange(port: number, rawRequest: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1');
    let out = '';
    socket.on('error', () => {});
    socket.on('connect', () => socket.write(rawRequest));
    socket.on('data', (c) => { out += c.toString('utf8'); });
    socket.on('close', () => resolve(out));
    setTimeout(() => { socket.destroy(); reject(new Error('HTTP timeout')); }, 5_000).unref();
  });
}

describe('@leaf/node RFC 6455 framing, upgrade hardening, and timing-safe auth', () => {
  it('enforces RFC 6455 §5.1 masking, RSV bits, control frames, close codes, and fragment caps', async () => {
    const server = new ControlPlaneWssServer({ maxFragments: 8 });
    const addr = await server.listen();
    try {
      // 1. Unmasked client frame -> 1002
      {
        const { socket, initialData } = await openRawWs(addr.port);
        const codeP = waitServerCloseCode(socket, initialData);
        socket.write(encodeClientFrame({ opcode: 0x1, masked: false, payload: Buffer.from('unmasked') }));
        assert.equal(await codeP, 1002);
      }

      // 2. Non-zero RSV1 bit -> 1002
      {
        const { socket, initialData } = await openRawWs(addr.port);
        const codeP = waitServerCloseCode(socket, initialData);
        socket.write(encodeClientFrame({ opcode: 0x1, rsv: 0x4, payload: Buffer.from('rsv') }));
        assert.equal(await codeP, 1002);
      }

      // 3. Fragmented control frame (FIN=0 ping) -> 1002
      {
        const { socket, initialData } = await openRawWs(addr.port);
        const codeP = waitServerCloseCode(socket, initialData);
        socket.write(encodeClientFrame({ fin: false, opcode: 0x9, payload: Buffer.from('hi') }));
        assert.equal(await codeP, 1002);
      }

      // 4. Control frame > 125 bytes -> 1002
      {
        const { socket, initialData } = await openRawWs(addr.port);
        const codeP = waitServerCloseCode(socket, initialData);
        socket.write(encodeClientFrame({ fin: true, opcode: 0x9, payload: Buffer.alloc(126, 0x41) }));
        assert.equal(await codeP, 1002);
      }

      // 5. 1-byte close payload & forbidden close code 1005 -> 1002
      for (const badClose of [Buffer.from([0x03]), Buffer.from([0x03, 0xed])]) {
        const { socket, initialData } = await openRawWs(addr.port);
        const codeP = waitServerCloseCode(socket, initialData);
        socket.write(encodeClientFrame({ opcode: 0x8, payload: badClose }));
        assert.equal(await codeP, 1002);
      }

      // 6. Orphan continuation frame -> 1002
      {
        const { socket, initialData } = await openRawWs(addr.port);
        const codeP = waitServerCloseCode(socket, initialData);
        socket.write(encodeClientFrame({ fin: true, opcode: 0x0, payload: Buffer.from('orphan') }));
        assert.equal(await codeP, 1002);
      }

      // 7. Data frame while fragmented -> 1002
      {
        const { socket, initialData } = await openRawWs(addr.port);
        const codeP = waitServerCloseCode(socket, initialData);
        socket.write(Buffer.concat([
          encodeClientFrame({ fin: false, opcode: 0x1, payload: Buffer.from('part1') }),
          encodeClientFrame({ fin: true, opcode: 0x1, payload: Buffer.from('illegal') }),
        ]));
        assert.equal(await codeP, 1002);
      }

      // 8. 0-byte continuation flood exceeds maxFragments (8) -> 1009
      {
        const { socket, initialData } = await openRawWs(addr.port);
        const codeP = waitServerCloseCode(socket, initialData);
        const flood = [encodeClientFrame({ fin: false, opcode: 0x1, payload: Buffer.alloc(0) })];
        for (let i = 0; i < 10; i += 1) {
          flood.push(encodeClientFrame({ fin: false, opcode: 0x0, payload: Buffer.alloc(0) }));
        }
        socket.write(Buffer.concat(flood));
        assert.equal(await codeP, 1009);
      }
    } finally {
      await server.close();
    }
  });

  it('rejects pending Pings on abort and close, ignoring late Pongs from an earlier upload', async () => {
    const sent: Buffer[] = [];
    const socket = new Duplex({
      read() {},
      write(chunk: Buffer, _encoding, done) { sent.push(chunk); done(); },
    });
    const conn = new Rfc6455ServerConnection(socket, Buffer.alloc(0));
    const abort = new AbortController();
    const first = conn.ping(abort.signal);
    const ping = readServerFrame(sent[0]!);
    assert.equal(ping?.opcode, 0x9);
    abort.abort();
    await assert.rejects(first, { name: 'AbortError' });

    const second = conn.ping(AbortSignal.timeout(1_000));
    socket.emit('data', encodeClientFrame({ opcode: 0xA, payload: ping.payload }));
    conn.destroy();
    await assert.rejects(second, /closed before Pong/);
  });

  it('handles ping/pong, fragmented messages, split 1-byte TCP chunks, and coalesced TCP frames cleanly', async () => {
    const server = new ControlPlaneWssServer();
    const addr = await server.listen();
    try {
      const { socket, initialData } = await openRawWs(addr.port);
      let rx = initialData;
      const received: Array<{ opcode: number; payload: Buffer }> = [];
      let waiter: (() => void) | null = null;
      socket.on('data', (c: Buffer) => {
        rx = Buffer.concat([rx, c]);
        while (true) {
          const f = readServerFrame(rx);
          if (!f) break;
          rx = rx.subarray(f.total);
          received.push({ opcode: f.opcode, payload: f.payload });
          waiter?.();
        }
      });
      const waitForCount = (n: number) => new Promise<void>((resolve, reject) => {
        if (received.length >= n) return resolve();
        const t = setTimeout(() => reject(new Error(`Timed out waiting for ${n} frames`)), 5_000);
        waiter = () => { if (received.length >= n) { clearTimeout(t); waiter = null; resolve(); } };
      });

      // 1. Ping -> Pong with identical payload
      socket.write(encodeClientFrame({ opcode: 0x9, payload: Buffer.from('ping-42') }));
      await waitForCount(1);
      assert.equal(received[0]!.opcode, 0xA);
      assert.equal(received[0]!.payload.toString('utf8'), 'ping-42');

      // 2. Fragmented node.hello sent 1 byte at a time across TCP + coalesced heartbeat
      const helloJson = encodeFrame({
        type: 'node.hello', protocolVersion: PROTOCOL_VERSION, nodeId: 'node-frag',
        os: 'linux', arch: 'x64', runtimes: [], activeLeases: [], ts: Date.now(),
      });
      const mid = Math.floor(helloJson.length / 2);
      const fragWire = Buffer.concat([
        encodeClientFrame({ fin: false, opcode: 0x1, payload: Buffer.from(helloJson.slice(0, mid)) }),
        encodeClientFrame({ fin: true, opcode: 0x0, payload: Buffer.from(helloJson.slice(mid)) }),
      ]);
      // Drip 1 byte per chunk
      for (let i = 0; i < fragWire.byteLength; i += 1) {
        socket.write(fragWire.subarray(i, i + 1));
      }
      await waitForCount(2);
      const ack = JSON.parse(received[1]!.payload.toString('utf8')) as { type: string; nodeId: string };
      assert.equal(ack.type, 'control.hello_ack');
      assert.equal(ack.nodeId, 'node-frag');

      // 3. Two coalesced heartbeat frames in a single TCP write
      const hb = encodeFrame({ type: 'node.heartbeat', nodeId: 'node-frag', runtimes: [], activeLeases: [], ts: Date.now() });
      socket.write(Buffer.concat([
        encodeClientFrame({ opcode: 0x1, payload: Buffer.from(hb) }),
        encodeClientFrame({ opcode: 0x1, payload: Buffer.from(hb) }),
      ]));
      await waitForCount(4);
      assert.equal(JSON.parse(received[2]!.payload.toString('utf8')).type, 'control.heartbeat_ack');
      assert.equal(JSON.parse(received[3]!.payload.toString('utf8')).type, 'control.heartbeat_ack');
      socket.destroy();
    } finally {
      await server.close();
    }
  });

  it('survives malformed upgrade headers/URLs and throwing authenticate() without crashing Node', async () => {
    let shouldThrow = false;
    const server = new ControlPlaneWssServer({
      authenticate: () => {
        if (shouldThrow) throw new Error('boom');
        return true;
      },
    });
    const addr = await server.listen();
    try {
      // Missing Sec-WebSocket-Version: 13 -> 400
      const key = crypto.randomBytes(16).toString('base64');
      const r1 = await rawHttpExchange(
        addr.port,
        `GET /ws/node HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\n\r\n`,
      );
      assert.match(r1, /^HTTP\/1\.1 400/);

      // Invalid Sec-WebSocket-Key -> 400
      const r2 = await rawHttpExchange(
        addr.port,
        `GET /ws/node HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: short\r\nSec-WebSocket-Version: 13\r\n\r\n`,
      );
      assert.match(r2, /^HTTP\/1\.1 400/);

      // Malformed upgrade URL (double-slash authority parse failure) -> 400
      const r3 = await rawHttpExchange(
        addr.port,
        `GET http://[::1 HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`,
      );
      assert.match(r3, /^HTTP\/1\.1 400/);

      // authenticate() throws -> 500 cleanly
      shouldThrow = true;
      const r4 = await rawHttpExchange(
        addr.port,
        `GET /ws/node HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`,
      );
      assert.match(r4, /^HTTP\/1\.1 500/);
    } finally {
      await server.close();
    }
  });

  it('enforces timing-safe Bearer token auth, nodeId identity binding, and rejects same-socket re-hello hijack', async () => {
    assert.equal(verifyBearerToken('secret-a', 'Bearer secret-a'), true);
    assert.equal(verifyBearerToken('secret-a', 'Bearer wrong'), false);
    assert.equal(verifyBearerToken('secret-a', ''), false);

    const server = new ControlPlaneWssServer({
      nodeTokens: { 'node-a': 'token-a-secret', 'node-b': 'token-b-secret' },
    });
    const addr = await server.listen();
    try {
      // Missing / wrong token -> 401
      await assert.rejects(() => openRawWs(addr.port, '/ws/node'), /401/);
      await assert.rejects(() => openRawWs(addr.port, '/ws/node', 'Authorization: Bearer wrong\r\n'), /401/);

      // Token for node-a trying to hijack node-b -> close 1008
      {
        const { socket, initialData } = await openRawWs(addr.port, '/ws/node', 'Authorization: Bearer token-a-secret\r\n');
        const codeP = waitServerCloseCode(socket, initialData);
        const hijackHello = encodeFrame({
          type: 'node.hello', protocolVersion: PROTOCOL_VERSION, nodeId: 'node-b',
          os: 'linux', arch: 'x64', runtimes: [], activeLeases: [], ts: Date.now(),
        });
        socket.write(encodeClientFrame({ opcode: 0x1, payload: Buffer.from(hijackHello) }));
        assert.equal(await codeP, 1008);
        assert.equal(server.getNode('node-b'), null);
      }

      // Valid node-a binds, then tries to re-hello as node-b on same socket -> close 1008
      {
        const { socket, initialData } = await openRawWs(addr.port, '/ws/node', 'Authorization: Bearer token-a-secret\r\n');
        const codeP = waitServerCloseCode(socket, initialData);
        const helloA = encodeFrame({
          type: 'node.hello', protocolVersion: PROTOCOL_VERSION, nodeId: 'node-a',
          os: 'linux', arch: 'x64', runtimes: [], activeLeases: [], ts: Date.now(),
        });
        const rehelloB = encodeFrame({
          type: 'node.hello', protocolVersion: PROTOCOL_VERSION, nodeId: 'node-b',
          os: 'linux', arch: 'x64', runtimes: [], activeLeases: [], ts: Date.now(),
        });
        socket.write(Buffer.concat([
          encodeClientFrame({ opcode: 0x1, payload: Buffer.from(helloA) }),
          encodeClientFrame({ opcode: 0x1, payload: Buffer.from(rehelloB) }),
        ]));
        assert.equal(await codeP, 1008);
        assert.equal(server.getNode('node-b'), null);
      }
    } finally {
      await server.close();
    }
  });

  it('Rfc6455Connection enforces maxBufferedBytes (16 MiB default) and writeDrainTimeoutMs (30s default) watchdog', async () => {
    function makeStalledDuplex(highWaterMark = 16 * 1024): Duplex & { releaseWrites: () => void } {
      const pendingCallbacks: Array<(error?: Error | null) => void> = [];
      let stalled = true;
      const stream = new Duplex({
        writableHighWaterMark: highWaterMark,
        read() {},
        write(_chunk, _encoding, callback) {
          if (!stalled) {
            callback();
            return;
          }
          pendingCallbacks.push(callback);
        },
      }) as Duplex & { releaseWrites: () => void };
      stream.releaseWrites = () => {
        stalled = false;
        while (pendingCallbacks.length > 0) {
          const cb = pendingCallbacks.shift();
          cb?.();
        }
      };
      return stream;
    }

    assert.equal(DEFAULT_MAX_WS_BUFFERED_BYTES, 16 * 1024 * 1024);
    assert.equal(DEFAULT_WS_WRITE_DRAIN_TIMEOUT_MS, 30_000);

    // 1. Exceeding maxBufferedBytes tears down connection immediately with write_backpressure_exceeded
    {
      const stalledSock = makeStalledDuplex(1024);
      const conn = new Rfc6455ServerConnection(stalledSock, Buffer.alloc(0), {
        maxBufferedBytes: 16 * 1024,
        writeDrainTimeoutMs: 5_000,
      });
      let closeEvent: { code: number; reason: string } | null = null;
      conn.onClose((code, reason) => {
        closeEvent = { code, reason };
      });

      const chunk4k = 'x'.repeat(4 * 1024);
      conn.send(chunk4k);
      conn.send(chunk4k);
      conn.send(chunk4k);
      assert.equal(conn.isOpen(), true);

      assert.throws(() => conn.send(chunk4k), /maxBufferedBytes/);
      assert.equal(conn.isOpen(), false);
      assert.equal(stalledSock.destroyed, true);
      assert.deepEqual(conn.getCloseInfo(), {
        closed: true,
        code: 1006,
        reason: 'write_backpressure_exceeded',
      });
      assert.deepEqual(closeEvent, { code: 1006, reason: 'write_backpressure_exceeded' });
    }

    // 2. Half-open stalled peer without 'drain' within writeDrainTimeoutMs triggers write_drain_timeout
    {
      const stalledSock = makeStalledDuplex(64);
      const conn = new Rfc6455ServerConnection(stalledSock, Buffer.alloc(0), {
        maxBufferedBytes: 1024 * 1024,
        writeDrainTimeoutMs: 60,
      });
      const closedPromise = new Promise<{ code: number; reason: string }>((resolve) => {
        conn.onClose((code, reason) => resolve({ code, reason }));
      });

      conn.send('y'.repeat(256));
      await new Promise((r) => setTimeout(r, 25));
      if (conn.isOpen()) conn.send('keepalive');

      const closed = await closedPromise;
      assert.deepEqual(closed, { code: 1006, reason: 'write_drain_timeout' });
      assert.equal(conn.isOpen(), false);
      assert.equal(stalledSock.destroyed, true);
    }

    // 3. Timely 'drain' clears the watchdog and keeps the WebSocket open
    {
      const recoverableSock = makeStalledDuplex(64);
      const conn = new Rfc6455ServerConnection(recoverableSock, Buffer.alloc(0), {
        maxBufferedBytes: 1024 * 1024,
        writeDrainTimeoutMs: 70,
      });
      conn.send('z'.repeat(256));
      await new Promise((r) => setTimeout(r, 15));
      recoverableSock.releaseWrites();
      await new Promise((r) => setTimeout(r, 85));
      assert.equal(conn.isOpen(), true, 'timely drain must disarm watchdog');
      conn.close();
    }
  });
});
