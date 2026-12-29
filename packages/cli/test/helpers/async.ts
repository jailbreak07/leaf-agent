import net from 'node:net';

export interface Deferred<T = void> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
}

export function createDeferred<T = void>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

export async function waitForCondition(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 5_000,
  stepMs = 20,
  label?: string,
): Promise<number> {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if (await predicate()) return Date.now() - t0;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  throw new Error(
    label
      ? `Timed out after ${timeoutMs}ms waiting for: ${label}`
      : `Condition not met within ${timeoutMs}ms`,
  );
}

export function waitFor(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 5_000,
  label?: string,
  stepMs = 20,
): Promise<number> {
  return waitForCondition(predicate, timeoutMs, stepMs, label);
}

export async function waitForValue<T>(
  fn: () => Promise<T | null | undefined> | T | null | undefined,
  timeoutMs = 10_000,
  stepMs = 30,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastErr: unknown;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value !== null && value !== undefined && value !== false) return value;
    } catch (err) {
      lastErr = err;
    }
    await new Promise((r) => setTimeout(r, stepMs));
  }
  throw new Error(
    `Timed out after ${timeoutMs}ms waiting for condition${lastErr ? ` (last error: ${String(lastErr)})` : ''}`,
  );
}

export async function createTcpProxy(initialTargetPort: number) {
  let allowConnections = true;
  let targetPort = initialTargetPort;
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
    clientSock.pipe(serverSock);
    serverSock.pipe(clientSock);
  });
  await new Promise<void>((res) => proxy.listen(0, '127.0.0.1', () => res()));
  const port = (proxy.address() as net.AddressInfo).port;
  return {
    port,
    url: `ws://127.0.0.1:${port}/ws/node`,
    setAllowed(ok: boolean) {
      allowConnections = ok;
    },
    setTargetPort(nextPort: number) {
      targetPort = nextPort;
    },
    dropAll() {
      for (const s of [...sockets]) s.destroy();
      sockets.clear();
    },
    close: () =>
      new Promise<void>((res) => {
        for (const s of [...sockets]) s.destroy();
        proxy.close(() => res());
      }),
  };
}
