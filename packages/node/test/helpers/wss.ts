import crypto from 'node:crypto';
import net from 'node:net';
import { Transform } from 'node:stream';
import { validateActionScopeText, type TransportConnection } from '../../src/index.ts';

export type ScopeOverrides = Partial<{
  os: string;
  arch: string;
  cwd: string;
  branch: string;
  baseline: string;
  writeScope: string;
  port: number;
}>;

export function makeScope(goal: string, overrides: ScopeOverrides = {}): string {
  const o = {
    os: 'linux',
    arch: 'x64',
    cwd: '/work/repo',
    branch: 'main',
    baseline: 'deadbee',
    writeScope: 'packages/node/**',
    port: 4123,
    ...overrides,
  };
  const text = `env: ${o.os}/${o.arch} | cwd=${o.cwd} | branch=${o.branch} | base=${o.baseline}\nwrite: ${o.writeScope} | PORT=${o.port}\ngoal: ${goal}`;
  validateActionScopeText(text);
  return text;
}

export interface TcpProxyHandle {
  port: number;
  url: string;
  setTargetPort(p: number): void;
  setAllowed(ok: boolean): void;
  pauseExisting(): void;
  dropAll(): void;
  close(): Promise<void>;
}

export async function createTcpProxy(initialTargetPort: number, uplinkBytesPerSecond?: number): Promise<TcpProxyHandle> {
  let targetPort = initialTargetPort;
  let allowConnections = true;
  const sockets = new Set<net.Socket>();
  const proxy = net.createServer((clientSock) => {
    if (!allowConnections) {
      clientSock.destroy();
      return;
    }
    const serverSock = net.connect(targetPort, '127.0.0.1');
    sockets.add(clientSock);
    sockets.add(serverSock);
    const clean = () => {
      sockets.delete(clientSock);
      sockets.delete(serverSock);
    };
    clientSock.on('error', () => serverSock.destroy());
    serverSock.on('error', () => clientSock.destroy());
    clientSock.on('close', () => {
      clean();
      serverSock.destroy();
    });
    serverSock.on('close', () => {
      clean();
      clientSock.destroy();
    });
    if (uplinkBytesPerSecond) {
      const uplink = new Transform({
        transform(chunk: Buffer, _encoding, done) {
          setTimeout(() => done(null, chunk), 1000 * chunk.byteLength / uplinkBytesPerSecond);
        },
      });
      clientSock.on('close', () => uplink.destroy());
      clientSock.pipe(uplink).pipe(serverSock);
    } else {
      clientSock.pipe(serverSock);
    }
    serverSock.pipe(clientSock);
  });
  await new Promise<void>((resolve, reject) => {
    proxy.once('error', reject);
    proxy.listen(0, '127.0.0.1', () => {
      proxy.off('error', reject);
      resolve();
    });
  });
  const port = (proxy.address() as net.AddressInfo).port;
  return {
    port,
    url: `ws://127.0.0.1:${port}/ws/node`,
    setTargetPort(p: number) {
      targetPort = p;
    },
    setAllowed(ok: boolean) {
      allowConnections = ok;
    },
    pauseExisting() {
      for (const socket of sockets) socket.pause();
    },
    dropAll() {
      for (const s of [...sockets]) s.destroy();
      sockets.clear();
    },
    close: () =>
      new Promise<void>((res) => {
        for (const s of [...sockets]) s.destroy();
        sockets.clear();
        proxy.close(() => res());
      }),
  };
}

export function openRawWs(
  port: number,
  reqPath = '/ws/node',
  extraHeadersOrAuthToken = '',
): Promise<{ socket: net.Socket; initialData: Buffer }> {
  const extraHeaders =
    extraHeadersOrAuthToken && !extraHeadersOrAuthToken.includes(':')
      ? `Authorization: Bearer ${extraHeadersOrAuthToken}\r\n`
      : extraHeadersOrAuthToken;
  return new Promise((resolve, reject) => {
    const key = crypto.randomBytes(16).toString('base64');
    const socket = net.connect(port, '127.0.0.1');
    socket.setNoDelay(true);
    let rx = Buffer.alloc(0);
    socket.on('error', reject);
    socket.on('connect', () => {
      socket.write(
        `GET ${reqPath} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\n` +
          `Connection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n${extraHeaders}\r\n`,
      );
    });
    const onData = (chunk: Buffer) => {
      rx = Buffer.concat([rx, chunk]);
      const idx = rx.indexOf('\r\n\r\n');
      if (idx === -1) return;
      socket.off('data', onData);
      const header = rx.subarray(0, idx).toString('utf8');
      if (!header.startsWith('HTTP/1.1 101')) {
        socket.destroy();
        reject(new Error(`Upgrade rejected: ${header.split('\r\n')[0]}`));
        return;
      }
      resolve({ socket, initialData: rx.subarray(idx + 4) });
    };
    socket.on('data', onData);
  });
}

export function createFakeConn(opts: { supportPause?: boolean } = {}) {
  let open = true;
  let msgHandler: ((raw: string) => void) | null = null;
  let closeHandler: ((code: number, reason: string) => void) | null = null;
  const sent: string[] = [];
  const closedEvents: Array<{ code: number; reason: string }> = [];
  let pauseCount = 0;
  let resumeCount = 0;

  const conn: TransportConnection = {
    isOpen: () => open,
    send: (raw: string) => {
      if (!open) throw new Error('closed');
      sent.push(raw);
    },
    close: (code = 1000, reason = '') => {
      if (!open) return;
      open = false;
      closedEvents.push({ code, reason });
      closeHandler?.(code, reason);
    },
    onError: () => {},
    onMessage: (cb) => {
      msgHandler = cb;
    },
    onClose: (cb) => {
      closeHandler = cb;
    },
    ...(opts.supportPause
      ? {
          pause: () => {
            pauseCount += 1;
          },
          resume: () => {
            resumeCount += 1;
          },
        }
      : {}),
  };

  return {
    conn,
    sent,
    closedEvents,
    get pauseCount() {
      return pauseCount;
    },
    get resumeCount() {
      return resumeCount;
    },
    receive: (raw: string) => msgHandler?.(raw),
    isOpen: () => open,
  };
}

export function rawHttpUpgrade(
  port: number,
  reqPath: string,
  extraHeaders: Record<string, string> = {},
): Promise<{ statusLine: string; statusCode: number; headers: Record<string, string>; raw: string }> {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection({ host: '127.0.0.1', port });
    let data = '';
    const key = crypto.randomBytes(16).toString('base64');
    const hdrLines = [
      `GET ${reqPath} HTTP/1.1`,
      `Host: 127.0.0.1:${port}`,
      'Connection: Upgrade',
      'Upgrade: websocket',
      'Sec-WebSocket-Version: 13',
      `Sec-WebSocket-Key: ${key}`,
      ...Object.entries(extraHeaders).map(([k, v]) => `${k}: ${v}`),
      '',
      '',
    ].join('\r\n');
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      sock.destroy();
      reject(new Error(`Timed out waiting for upgrade response on ${reqPath}`));
    }, 3000);
    timer.unref?.();
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const headerEnd = data.indexOf('\r\n\r\n');
      const head = headerEnd === -1 ? data : data.slice(0, headerEnd);
      const lines = head.split('\r\n');
      const statusLine = lines[0] ?? '';
      const match = /^HTTP\/\d+\.\d+\s+(\d{3})\b/.exec(statusLine);
      const statusCode = match ? Number(match[1]) : 0;
      const headers: Record<string, string> = {};
      for (const line of lines.slice(1)) {
        const idx = line.indexOf(':');
        if (idx > 0) headers[line.slice(0, idx).trim().toLowerCase()] = line.slice(idx + 1).trim();
      }
      sock.destroy();
      resolve({ statusLine, statusCode, headers, raw: data });
    };
    sock.once('connect', () => sock.write(hdrLines));
    sock.on('data', (chunk) => {
      data += chunk.toString('utf8');
      if (data.includes('\r\n\r\n')) finish();
    });
    sock.once('end', finish);
    sock.once('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
  });
}
