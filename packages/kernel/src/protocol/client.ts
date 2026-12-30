import net from 'node:net';
import { resolveIpcClientAddress } from '../../../platform/src/ipc-bind.ts';
import { createNdjsonChunkHandler } from '../../../platform/src/stream-lines.ts';
import type { KernelLivePush, KernelNotify, KernelRequest, KernelResponse, LiveEvent } from './types.ts';

const DEFAULT_MAX_FRAME_BYTES = 16 * 1024 * 1024;
function resolveMaxFrameBytes(cap?: number): number {
  return cap !== undefined && Number.isFinite(cap) && cap >= 1 ? Math.floor(cap) : DEFAULT_MAX_FRAME_BYTES;
}

export interface KernelClientOptions {
  timeoutMs?: number;
  maxFrameBytes?: number;
  authToken?: string | null;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
}

export class KernelClient {
  private readonly resolveSocketPath: () => string;
  private readonly timeoutMs: number;
  private readonly maxFrameBytes: number;
  private readonly authToken: string | undefined;
  private socket: net.Socket | null = null;
  private connecting: Promise<void> | null = null;
  private connectingSocket: net.Socket | null = null;
  private connectEpoch = 0;
  private nextId = 1;
  private readonly inflight = new Map<
    string,
    { resolve: (data: unknown) => void; reject: (err: Error) => void }
  >();
  private readonly notifyHandlers = new Set<(notify: KernelNotify) => void>();
  private readonly liveHandlers = new Set<(event: LiveEvent) => void>();
  private readonly closeHandlers = new Set<() => void>();

  constructor(socketPath: string, options?: KernelClientOptions) {
    const env = options?.env ?? process.env;
    const endpoint = { platform: options?.platform, tmpDir: env.TMPDIR, cwd: process.cwd() };
    this.resolveSocketPath = () => resolveIpcClientAddress(socketPath, 'kernel', endpoint);
    const timeoutMs = options?.timeoutMs ?? 30_000;
    this.timeoutMs = Number.isFinite(timeoutMs) && timeoutMs >= 1 ? Math.floor(timeoutMs) : 30_000;
    this.maxFrameBytes = resolveMaxFrameBytes(options?.maxFrameBytes);
    const rawToken = options?.authToken !== undefined
      ? options.authToken
      : env.LEAF_KERNEL_AUTH_TOKEN;
    this.authToken = typeof rawToken === 'string' && rawToken.trim().length > 0 ? rawToken.trim() : undefined;
  }

  onNotify(handler: (notify: KernelNotify) => void): () => void {
    this.notifyHandlers.add(handler);
    return () => {
      this.notifyHandlers.delete(handler);
    };
  }

  onLive(handler: (event: LiveEvent) => void): () => void {
    this.liveHandlers.add(handler);
    return () => {
      this.liveHandlers.delete(handler);
    };
  }

  onClose(handler: () => void): () => void {
    this.closeHandlers.add(handler);
    return () => {
      this.closeHandlers.delete(handler);
    };
  }

  isConnected(): boolean {
    return !!this.socket && !this.socket.destroyed && this.socket.writable && !this.socket.readableEnded;
  }

  /** The optional signal covers the socket lifetime, including the pending connect. */
  async connect(signal?: AbortSignal): Promise<void> {
    if (this.socket && !this.socket.destroyed) return;
    if (signal?.aborted) {
      throw signal.reason instanceof Error
        ? signal.reason
        : Object.assign(new Error('The operation was aborted'), { name: 'AbortError' });
    }
    if (this.connecting) {
      if (!signal) {
        return this.connecting;
      }
      return new Promise<void>((resolve, reject) => {
        const onAbort = () => {
          reject(
            signal.reason instanceof Error
              ? signal.reason
              : Object.assign(new Error('The operation was aborted'), { name: 'AbortError' }),
          );
        };
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
        this.connecting!.then(
          () => {
            signal.removeEventListener('abort', onAbort);
            resolve();
          },
          (err) => {
            signal.removeEventListener('abort', onAbort);
            reject(err);
          },
        );
      });
    }
    const endpoint = this.resolveSocketPath();
    const epoch = ++this.connectEpoch;
    const sock = net.createConnection({ path: endpoint, signal });
    sock.setEncoding('utf8');
    this.connectingSocket = sock;

    let connectTask: Promise<void> | null = null;
    connectTask = (async () => {
      try {
        await new Promise<void>((resolve, reject) => {
          const onError = (err: Error) => {
            sock.off('connect', onConnect);
            reject(err);
          };
          const onConnect = () => {
            sock.off('error', onError);
            resolve();
          };
          sock.once('error', onError);
          sock.once('connect', onConnect);
        });

        if (this.connectEpoch !== epoch || sock.destroyed) {
          if (!sock.destroyed) sock.destroy();
          throw new Error('KernelClient closed during connect');
        }

        this.socket = sock;
        sock.on('error', (err: Error) => {
          if (this.socket !== sock) return;
          for (const [, pending] of this.inflight) {
            pending.reject(new Error(`KernelClient socket closed: ${err.message}`));
          }
          this.inflight.clear();
          this.socket = null;
        });
        sock.on('data', createNdjsonChunkHandler({
          onLine: (line) => this.handleResponseLine(sock, line),
          isStopped: () => this.socket !== sock,
          limit: {
            maxFrameBytes: this.maxFrameBytes,
            onOversized: () => this.failProtocolError(
              sock, 'FRAME_TOO_LARGE', `KernelClient NDJSON frame exceeded max size (${this.maxFrameBytes} bytes)`,
            ),
          },
        }));

        sock.on('close', () => {
          const isCurrent = this.socket === sock;
          if (isCurrent) {
            for (const [, pending] of this.inflight) {
              pending.reject(new Error('KernelClient socket closed'));
            }
            this.inflight.clear();
            this.socket = null;
          }
          if (isCurrent || this.socket === null) {
            for (const handler of this.closeHandlers) {
              try {
                handler();
              } catch {
                // Ignore close listener errors
              }
            }
          }
        });
      } finally {
        if (connectTask !== null && this.connecting === connectTask) {
          this.connecting = null;
        }
        if (this.connectingSocket === sock) {
          this.connectingSocket = null;
        }
      }
    })();

    this.connecting = connectTask;
    return connectTask;
  }

  request<T = unknown>(
    payload: Record<string, unknown> & { op: KernelRequest['op'] },
  ): Promise<T> {
    const sock = this.socket;
    if (!sock || !this.isConnected()) {
      return Promise.reject(new Error('KernelClient is not connected'));
    }
    const id = `r${this.nextId++}`;
    const frameObj = this.authToken !== undefined
      ? { ...payload, id, authToken: this.authToken }
      : { ...payload, id };
    const frame = JSON.stringify(frameObj);
    const frameBytes = Buffer.byteLength(frame, 'utf8');
    if (frameBytes > this.maxFrameBytes) {
      const err = Object.assign(
        new Error(
          `Kernel RPC "${payload.op}" request frame (${frameBytes} bytes) exceeded max size (${this.maxFrameBytes} bytes)`,
        ),
        {
          code: 'FRAME_TOO_LARGE',
          dispatched: false,
          frameBytes,
          maxFrameBytes: this.maxFrameBytes,
        },
      );
      return Promise.reject(err);
    }

    return new Promise<T>((resolve, reject) => {
      const fail = (err: Error) => {
        // A late write callback must not affect a completed RPC or a new socket.
        if (this.inflight.delete(id)) {
          clearTimeout(timer);
          reject(err);
        }
      };
      const timer = setTimeout(() => {
        const timeoutError = Object.assign(new Error(`Kernel RPC "${payload.op}" timed out after ${this.timeoutMs}ms`), {
          code: 'RPC_TIMEOUT',
        });
        // The request may have been processed even though its reply was lost.
        // Destroy the connection so a late frame cannot satisfy a later RPC.
        if (!this.inflight.delete(id)) return;
        clearTimeout(timer);
        reject(timeoutError);
        this.resetSocket(sock, new Error('KernelClient socket reset after RPC timeout'));
      }, this.timeoutMs);
      timer.unref();
      this.inflight.set(id, {
        resolve: (data) => { clearTimeout(timer); resolve(data as T); },
        reject: (err) => { clearTimeout(timer); reject(err); },
      });
      try {
        sock.write(`${frame}\n`, (err) => { if (err) fail(err); });
      } catch (err) {
        fail(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  async close(): Promise<void> {
    this.connectEpoch += 1;
    this.connecting = null;
    if (this.connectingSocket) {
      const pendingSock = this.connectingSocket;
      this.connectingSocket = null;
      if (!pendingSock.destroyed) pendingSock.destroy();
    }
    if (!this.socket) return;
    const sock = this.socket;
    this.socket = null;
    for (const [, pending] of this.inflight) {
      pending.reject(new Error('KernelClient socket closed'));
    }
    this.inflight.clear();
    await new Promise<void>((resolve) => {
      if (sock.destroyed) {
        resolve();
        return;
      }
      const forceTimer = setTimeout(() => {
        if (!sock.destroyed) sock.destroy();
      }, 250);
      forceTimer.unref?.();
      sock.once('close', () => {
        clearTimeout(forceTimer);
        resolve();
      });
      sock.end();
    });
  }

  private resetSocket(sock: net.Socket, error: Error): void {
    if (this.socket === sock) {
      this.socket = null;
      for (const [, pending] of this.inflight) pending.reject(error);
      this.inflight.clear();
    }
    if (!sock.destroyed) sock.destroy();
  }

  private failProtocolError(sock: net.Socket, code: string, message: string): void {
    this.resetSocket(sock, Object.assign(new Error(message), { code }));
  }

  private handleResponseLine(sock: net.Socket, line: string): void {
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.failProtocolError(sock, 'INVALID_JSON', `KernelClient received malformed JSON frame: ${msg}`);
      return;
    }
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      this.failProtocolError(sock, 'INVALID_JSON', 'KernelClient received non-object JSON frame');
      return;
    }
    const parsed = raw as KernelResponse | KernelNotify | KernelLivePush;
    if ('push' in parsed && parsed.push === 'live' && !('id' in parsed)) {
      for (const handler of this.liveHandlers) {
        try {
          handler(parsed.event);
        } catch {
          // Ignore live listener errors
        }
      }
      return;
    }
    if ('event' in parsed && !('push' in parsed) && !('id' in parsed)) {
      for (const handler of this.notifyHandlers) {
        try {
          handler(parsed);
        } catch {
          // Ignore notify listener errors
        }
      }
      return;
    }
    const resp = parsed as KernelResponse;
    const pending = this.inflight.get(resp.id);
    if (!pending) return;
    this.inflight.delete(resp.id);
    if (resp.ok) {
      pending.resolve(resp.data);
    } else {
      const err = new Error(resp.error?.message ?? 'Kernel request failed') as Error & {
        code?: string;
        data?: unknown;
      };
      err.code = resp.error?.code;
      err.data = resp.error?.data;
      // The capability proxy also emits negative frames when it lost the upstream
      // reply. Neither these nor malformed frames prove the Kernel rejected a write.
      if (resp.ok === false && typeof err.code === 'string' && err.code &&
          err.code !== 'UPSTREAM_UNAVAILABLE' && err.code !== 'UPSTREAM_EMPTY') {
        Object.assign(err, { kernelRejected: true });
      }
      pending.reject(err);
    }
  }
}
