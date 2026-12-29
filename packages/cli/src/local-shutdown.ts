// Windows SIGTERM terminates immediately. An independent CLI cannot write to the
// supervisor's stdin, so carry the same shutdown frame over a local IPC endpoint.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import net from 'node:net';
import path from 'node:path';
import { bindIpcServer, resolveIpcEndpoint } from '../../platform/src/index.ts';

function shutdownAddress(dataDir: string, token: string): string {
  // Pipe names are enumerable. Keep the capability in the private runtime file.
  const id = createHash('sha256').update(token).digest('hex').slice(0, 24);
  return resolveIpcEndpoint({
    role: 'shutdown', dataDir, explicit: path.join(dataDir, 'run', `stop-${id}.sock`),
  }).address;
}

function shutdownRequest(token: string): Buffer {
  return Buffer.from(`${token}\n{"cmd":"shutdown","reason":"leaf_stop"}\n`);
}

export async function listenForLocalShutdown(dataDir: string) {
  const requested = Promise.withResolvers<void>();
  const token = randomBytes(32).toString('hex');
  const expected = shutdownRequest(token);
  const clients = new Set<net.Socket>();
  const server = net.createServer(socket => {
    clients.add(socket);
    socket.once('close', () => clients.delete(socket));
    socket.on('error', () => socket.destroy());
    socket.setTimeout(1000, () => socket.destroy());
    let received = Buffer.alloc(0);
    socket.on('data', chunk => {
      if (socket.destroyed || received.length + chunk.length > expected.length) {
        socket.destroy();
        return;
      }
      received = Buffer.concat([received, chunk]);
      if (received.length < expected.length) return;
      socket.destroy();
      if (timingSafeEqual(received, expected)) requested.resolve();
    });
  });
  const handle = await bindIpcServer(server, { address: shutdownAddress(dataDir, token), runtimeMode: 'local' });
  return { token, address: handle.address, requested: requested.promise, close: () => handle.close(clients) };
}

export async function requestLocalShutdown(dataDir: string, token: string, timeoutMs: number): Promise<void> {
  // Flush before waitForPidExit starts synchronous Windows process identity checks.
  // The pipe may already be closed during drain. Only PID exit counts as success.
  const socket = net.createConnection(shutdownAddress(dataDir, token));
  await new Promise<void>(resolve => {
    const timer = setTimeout(() => socket.destroy(), Math.min(1000, timeoutMs));
    socket.once('close', () => {
      clearTimeout(timer);
      resolve();
    });
    socket.on('error', () => socket.destroy());
    socket.once('connect', () => socket.end(shutdownRequest(token)));
  });
}
