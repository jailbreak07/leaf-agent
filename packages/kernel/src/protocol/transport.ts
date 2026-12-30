import crypto from 'node:crypto';
import net from 'node:net';
import {
  assertRuntimeResource,
  bindIpcServer,
  createNdjsonChunkHandler,
  resolveIpcEndpoint,
  startSocketInodeWatchdog,
  type BoundIpcHandle,
  type SocketInodeMismatchInfo,
  type SocketInodeWatchdogHandle,
} from '../../../platform/src/index.ts';
import type {
  KernelLivePush,
  KernelNotify,
  KernelRequest,
  KernelResponse,
  LiveEvent,
} from './types.ts';

const MAX_LIVE_SOCKET_BUFFER_BYTES = 256 * 1024;
export const DEFAULT_MAX_FRAME_BYTES = 16 * 1024 * 1024; // 16 MiB safety cap per NDJSON line
export const DEFAULT_SOCKET_WATCHDOG_INTERVAL_MS = 10_000;

function resolveMaxFrameBytes(cap?: number): number {
  return cap !== undefined && Number.isFinite(cap) && cap >= 1 ? Math.floor(cap) : DEFAULT_MAX_FRAME_BYTES;
}

function verifyKernelAuthTokenConstantTime(provided: unknown, expected: string): boolean {
  if (typeof provided !== 'string' || provided.length === 0) {
    return false;
  }
  const providedDigest = crypto.createHash('sha256').update(provided, 'utf8').digest();
  const expectedDigest = crypto.createHash('sha256').update(expected, 'utf8').digest();
  return crypto.timingSafeEqual(providedDigest, expectedDigest);
}

export interface KernelTransportCallbacks {
  handleRequest: (req: KernelRequest, connId: string) => Promise<unknown>;
  onConnectionClosed: (connId: string) => void;
}

export interface KernelTransportWatchdogOptions {
  socketWatchdogIntervalMs?: number;
  enableSocketWatchdog?: boolean;
  onSocketInodeMismatch?: (info: SocketInodeMismatchInfo) => void;
}

export interface KernelTransportOptions extends KernelTransportWatchdogOptions {
  platform?: NodeJS.Platform;
  tmpDir?: string;
  maxFrameBytes?: number;
  authToken?: string;
}

const socketWatchdogOverridesByPath = new Map<string, KernelTransportWatchdogOptions>();

export function registerKernelSocketWatchdog(
  socketPath: string,
  options: KernelTransportWatchdogOptions,
): () => void {
  socketWatchdogOverridesByPath.set(socketPath, options);
  return () => {
    if (socketWatchdogOverridesByPath.get(socketPath) === options) {
      socketWatchdogOverridesByPath.delete(socketPath);
    }
  };
}

export class KernelTransport {
  readonly socketPath: string;
  readonly socketMode: number;
  private readonly runtimeMode: 'local' | 'server';
  private readonly callbacks: KernelTransportCallbacks;
  private readonly watchdogOptions?: KernelTransportWatchdogOptions;
  private readonly maxFrameBytes: number;
  private readonly authToken: string | null;

  private server: net.Server | null = null;
  private boundHandle: BoundIpcHandle | null = null;
  private socketWatchdog: SocketInodeWatchdogHandle | null = null;
  private startingPromise: Promise<void> | null = null;
  private closingDuringStart = false;
  private readonly connections = new Set<net.Socket>();
  private readonly connSockets = new Map<string, net.Socket>();
  private readonly liveSubscribers = new Set<string>();
  private readonly localLiveListeners = new Set<(event: LiveEvent) => void>();
  private nextConnId = 1;
  private requestsHandledCount = 0;

  constructor(
    socketPath: string,
    socketMode: number,
    callbacks: KernelTransportCallbacks,
    runtimeMode: 'local' | 'server' = 'server',
    options?: KernelTransportOptions,
  ) {
    assertRuntimeResource(socketPath, 'socket', 'server');
    this.socketPath = resolveIpcEndpoint({
      explicit: socketPath,
      role: 'kernel',
      dataDir: process.cwd(),
      platform: options?.platform,
      tmpDir: options?.tmpDir,
    }).address;
    this.socketMode = socketMode;
    this.runtimeMode = runtimeMode;
    this.callbacks = callbacks;
    this.watchdogOptions = options;
    this.maxFrameBytes = resolveMaxFrameBytes(options?.maxFrameBytes);
    const rawToken = options?.authToken;
    this.authToken = typeof rawToken === 'string' && rawToken.trim().length > 0 ? rawToken.trim() : null;
  }

  get authRequired(): boolean {
    return this.authToken !== null;
  }

  get boundInode(): number | null {
    return this.boundHandle?.boundInode ?? null;
  }

  get isSocketWatchdogActive(): boolean {
    return this.socketWatchdog !== null;
  }

  onLocalLive(listener: (event: LiveEvent) => void): () => void {
    this.localLiveListeners.add(listener);
    return () => {
      this.localLiveListeners.delete(listener);
    };
  }

  get activeConnections(): number {
    return this.connections.size;
  }

  get requestsHandled(): number {
    return this.requestsHandledCount;
  }

  hasConnection(connId: string): boolean {
    const sock = this.connSockets.get(connId);
    return Boolean(sock && !sock.destroyed && sock.writable);
  }

  sendNotifyToConn(connId: string, notify: KernelNotify): boolean {
    const sock = this.connSockets.get(connId);
    if (!sock || sock.destroyed || !sock.writable) return false;
    sock.write(`${JSON.stringify(notify)}\n`);
    return true;
  }

  subscribeLive(connId: string): boolean {
    const sock = this.connSockets.get(connId);
    if (!sock || sock.destroyed || !sock.writable) return false;
    this.liveSubscribers.add(connId);
    return true;
  }

  broadcastLive(event: LiveEvent): number {
    let delivered = 0;
    for (const listener of this.localLiveListeners) {
      try {
        listener(event);
        delivered += 1;
      } catch {
        // Ignore in-process live listener error
      }
    }
    if (this.liveSubscribers.size === 0) return delivered;
    const frame = `${JSON.stringify({ push: 'live', event } satisfies KernelLivePush)}\n`;
    for (const connId of this.liveSubscribers) {
      const sock = this.connSockets.get(connId);
      if (!sock || sock.destroyed || !sock.writable) {
        this.liveSubscribers.delete(connId);
        continue;
      }
      if ((sock.writableLength ?? 0) >= MAX_LIVE_SOCKET_BUFFER_BYTES) {
        // Ephemeral backpressure drop: never block or stall kernel on slow subscribers
        continue;
      }
      try {
        sock.write(frame);
        delivered += 1;
      } catch {
        // Ignore write error; socket close/error cleanup will unsubscribe
      }
    }
    return delivered;
  }

  async start(): Promise<void> {
    if (this.server && this.boundHandle) return;
    if (this.startingPromise) {
      return this.startingPromise;
    }
    assertRuntimeResource(this.socketPath, 'socket', 'server');
    this.closingDuringStart = false;
    const startTask = (async () => {
      const server = net.createServer((socket) => this.handleConnection(socket));
      let handle: BoundIpcHandle;
      try {
        handle = await bindIpcServer(server, {
          address: this.socketPath,
          socketMode: this.socketMode,
          runtimeMode: this.runtimeMode,
        });
      } catch (err) {
        this.server = null;
        this.boundHandle = null;
        throw err;
      }

      if (this.closingDuringStart) {
        await handle.close(this.connections).catch(() => {});
        this.server = null;
        this.boundHandle = null;
        const err = new Error('Kernel transport closed during start') as Error & { code: string };
        err.code = 'KERNEL_CLOSED';
        throw err;
      }

      this.server = server;
      this.boundHandle = handle;

      const override = socketWatchdogOverridesByPath.get(this.socketPath);
      const explicitEnable =
        this.watchdogOptions?.enableSocketWatchdog ?? override?.enableSocketWatchdog;
      const explicitInterval =
        this.watchdogOptions?.socketWatchdogIntervalMs ?? override?.socketWatchdogIntervalMs;
      const intervalMs =
        explicitEnable === false
          ? 0
          : (explicitInterval ?? DEFAULT_SOCKET_WATCHDOG_INTERVAL_MS);
      const onMismatch =
        this.watchdogOptions?.onSocketInodeMismatch ?? override?.onSocketInodeMismatch;

      if (
        this.boundHandle &&
        !this.boundHandle.isWindowsPipe &&
        this.boundHandle.boundInode !== null &&
        intervalMs > 0
      ) {
        this.socketWatchdog = startSocketInodeWatchdog({
          socketPath: this.boundHandle.address,
          expectedInode: this.boundHandle.boundInode,
          intervalMs,
          onMismatch: (info) => {
            if (onMismatch) {
              onMismatch(info);
            } else {
              process.stderr.write(
                `${JSON.stringify({
                  event: 'kernel.socket_inode_mismatch',
                  ts: Date.now(),
                  socketPath: info.socketPath,
                  reason: info.reason,
                  expectedInode: info.expectedInode,
                  observedInode: info.observedInode,
                  error: info.error?.message ?? null,
                })}\n`,
              );
            }
          },
        });
      }
    })();

    this.startingPromise = startTask;
    try {
      await startTask;
    } finally {
      if (this.startingPromise === startTask) {
        this.startingPromise = null;
      }
    }
  }

  async closeServer(): Promise<void> {
    this.closingDuringStart = true;
    if (this.startingPromise) {
      await this.startingPromise.catch(() => {});
    }
    this.stopSocketWatchdog();
    const server = this.server;
    const handle = this.boundHandle;
    this.server = null;
    this.boundHandle = null;

    if (server) {
      for (const connId of this.liveSubscribers) {
        const sock = this.connSockets.get(connId);
        if (sock && !sock.destroyed) sock.destroy();
      }
      this.liveSubscribers.clear();
      this.localLiveListeners.clear();
      if (handle) {
        await handle.close(this.connections);
      } else {
        for (const sock of this.connections) {
          if (!sock.destroyed) sock.end();
        }
        await new Promise<void>((resolve) => {
          server.close(() => resolve());
        });
      }
    }
    // net.Server.close can finish before the individual socket 'close'
    // callbacks. Release their turns while scheduler statements are still
    // valid, since the caller may close SQLite as soon as we return.
    for (const [connId, socket] of this.connSockets) this.cleanupConnection(connId, socket);
  }

  private stopSocketWatchdog(): void {
    if (this.socketWatchdog) {
      this.socketWatchdog.stop();
      this.socketWatchdog = null;
    }
  }

  unlinkSocket(): void {
    // Handled safely by BoundIpcHandle.close() (inode-checked so a newer server's socket is never unlinked).
  }

  private cleanupConnection(connId: string, socket: net.Socket): void {
    if (!this.connections.delete(socket)) return;
    this.connSockets.delete(connId);
    this.liveSubscribers.delete(connId);
    this.callbacks.onConnectionClosed(connId);
  }

  private handleConnection(socket: net.Socket): void {
    const connId = `conn:${this.nextConnId++}`;
    this.connections.add(socket);
    this.connSockets.set(connId, socket);
    let frameAborted = false;
    const cleanup = () => this.cleanupConnection(connId, socket);

    const failFrameTooLarge = () => {
      if (frameAborted) return;
      frameAborted = true;
      socket.pause();
      this.sendResponse(socket, {
        id: '',
        ok: false,
        error: {
          code: 'FRAME_TOO_LARGE',
          message: `NDJSON frame exceeded max size (${this.maxFrameBytes} bytes)`,
        },
      });
      if (!socket.destroyed) {
        const forceTimer = setTimeout(() => {
          if (!socket.destroyed) socket.destroy();
        }, 250);
        forceTimer.unref?.();
        socket.once('close', () => clearTimeout(forceTimer));
        socket.end();
      }
    };

    socket.setEncoding('utf8');
    socket.on('data', createNdjsonChunkHandler({
      onLine: (line) => this.dispatchLine(socket, connId, line),
      isStopped: () => frameAborted,
      limit: { maxFrameBytes: this.maxFrameBytes, onOversized: failFrameTooLarge },
    }));

    socket.on('close', cleanup);
    socket.on('error', cleanup);
  }

  private sendResponse(socket: net.Socket, resp: KernelResponse): void {
    if (socket.destroyed || !socket.writable) return;
    const json = JSON.stringify(resp);
    const frameBytes = Buffer.byteLength(json, 'utf8');
    if (frameBytes > this.maxFrameBytes && resp.error?.code !== 'FRAME_TOO_LARGE') {
      const fallback: KernelResponse = {
        id: resp.id,
        ok: false,
        error: {
          code: 'FRAME_TOO_LARGE',
          message: `NDJSON response frame (${frameBytes} bytes) exceeded max size (${this.maxFrameBytes} bytes)`,
        },
      };
      socket.write(`${JSON.stringify(fallback)}\n`);
      return;
    }
    socket.write(`${json}\n`);
  }

  private dispatchLine(socket: net.Socket, connId: string, line: string): void {
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch (err) {
      this.sendResponse(socket, {
        id: '',
        ok: false,
        error: { code: 'INVALID_JSON', message: (err as Error).message },
      });
      return;
    }

    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      this.sendResponse(socket, {
        id: '',
        ok: false,
        error: { code: 'INVALID_JSON', message: 'Request must be a JSON object' },
      });
      return;
    }

    const rawObj = raw as Record<string, unknown>;
    const reqId = typeof rawObj.id === 'string' ? rawObj.id : '';
    if (this.authToken !== null && !verifyKernelAuthTokenConstantTime(rawObj.authToken, this.authToken)) {
      this.sendResponse(socket, {
        id: reqId,
        ok: false,
        error: {
          code: 'UNAUTHORIZED',
          message: 'Invalid or missing kernel IPC auth token',
        },
      });
      return;
    }
    if ('authToken' in rawObj) {
      delete rawObj.authToken;
    }

    const req = rawObj as unknown as KernelRequest;
    this.requestsHandledCount += 1;

    this.callbacks
      .handleRequest(req, connId)
      .then((data) => {
        if (req.op === 'live.publish' && !reqId) return;
        this.sendResponse(socket, { id: reqId, ok: true, data });
      })
      .catch((err: unknown) => {
        const message = err instanceof Error ? err.message : String(err);
        const code =
          err instanceof Error && 'code' in err && typeof (err as { code?: unknown }).code === 'string'
            ? (err as { code: string }).code
            : 'KERNEL_ERROR';
        const data =
          err instanceof Error && 'data' in err ? (err as { data?: unknown }).data : undefined;
        this.sendResponse(socket, {
          id: typeof req?.id === 'string' ? req.id : '',
          ok: false,
          error: data !== undefined ? { code, message, data } : { code, message },
        });
      });
  }
}

/**
 * Lightweight pipelined NDJSON Unix-socket client for runners, gateways, tests, and benchmarks.
 */
export { KernelClient } from './client.ts';
export type { KernelClientOptions } from './client.ts';
