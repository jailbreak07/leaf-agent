// Lazy NDJSON UDS RPC client and Kernel wire-frame payload builders for GatewayNodeWssBridge.

import type http from 'node:http';
import net from 'node:net';
import { assertRuntimeResource, createNdjsonChunkHandler } from '../../platform/src/index.ts';
import type { LeaseStateMachine, TurnLeaseRecord } from './lease-state.ts';
import type { LeafSigNonceCache } from './leaf-sig.ts';
import type {
  LeaseReconcileDirective,
  NodeHeartbeatFrame,
  NodeHelloFrame,
  TurnAckFrame,
  TurnCompleteFrame,
  TurnProgressFrame,
} from './protocol.ts';
import type { AuthResult } from './rfc6455.ts';
import type { NodeTokenInput } from './token-auth.ts';
import type { DispatchTurnRequest, RegisteredNodeState } from './wss-server.ts';

interface KernelRpcOptions {
  timeoutMs?: number;
}

export type KernelRpcFn = <T = unknown>(
  req: Record<string, unknown> & { op: string },
  options?: KernelRpcOptions,
) => Promise<T>;

export type BridgeTurnAssignInput = Omit<DispatchTurnRequest, 'nodeId'> & { nodeId?: string };

export interface GatewayNodeWssBridgeOptions {
  path?: string;
  env?: NodeJS.ProcessEnv;
  nodeTokens?: NodeTokenInput;
  authenticate?: (req: http.IncomingMessage) => AuthResult | Promise<AuthResult>;
  leafSigMaxSkewMs?: number;
  leafSigNonceCache?: LeafSigNonceCache;
  enableLeafSig?: boolean;
  kernelRequest?: KernelRpcFn;
  kernelSocketPath?: string;
  kernelAuthToken?: string | null;
  kernelRequestTimeoutMs?: number;
  kernelMaxBufferBytes?: number;
  heartbeatIntervalMs?: number;
  helloTimeoutMs?: number;
  idleTimeoutMs?: number;
  idleCheckIntervalMs?: number;
  now?: () => number;
  features?: readonly string[];
  appVersion?: string;
  graceDisconnectMs?: number;
  maxPayloadBytes?: number;
  maxFragments?: number;
  maxInboundQueueFrames?: number;
  maxInboundQueueBytes?: number;
  trustProxy?: boolean | 'loopback';
  maxConnections?: number;
  authFailRateLimitMax?: number;
  authFailRateLimitWindowMs?: number;
  leaseMachine?: LeaseStateMachine;
  rejectUnknownPath?: boolean;
  onError?: (context: string, err: unknown) => void;
  onNodeRegistered?: (node: RegisteredNodeState, frame: NodeHelloFrame) => void;
  onHelloAborted?: (info: { nodeId: string; ownerConnId: string; closeReason?: string }) => void;
  onNodeHeartbeat?: (node: RegisteredNodeState, frame: NodeHeartbeatFrame) => void;
  onNodeDisconnected?: (
    nodeId: string,
    closeReason: string,
    ownerConnId: string,
    affectedTurns: TurnLeaseRecord[],
  ) => void;
  onMissingTurns?: (nodeId: string, missingTurnIds: string[]) => void;
  onTurnAck?: (frame: TurnAckFrame, nodeId: string) => void;
  onTurnProgress?: (frame: TurnProgressFrame, nodeId: string) => void;
  onTurnComplete?: (frame: TurnCompleteFrame, nodeId: string) => void;
  /** Optional Gateway-side lookup of dispatched turn ownership for non-worktree reconnect fencing. */
  getDispatchedTurnMeta?: (turnId: string) => { nodeId?: string; leaseEpoch?: number; releasedLocally?: boolean } | null;
}

interface KernelReconcileDirectiveWire {
  turnId: string;
  action: 'continue' | 'cancel_stale';
  reason?: string;
  expectedLeaseEpoch?: number;
  reportedLeaseEpoch?: number;
}

export interface KernelReconcileResponseWire {
  ok?: boolean;
  directives?: KernelReconcileDirectiveWire[];
}

export const DEFAULT_MAX_UDS_BUFFER_BYTES = 4 * 1024 * 1024;

export function buildNodeRegisterRpcPayload(opts: {
  node: RegisteredNodeState;
  nodeId?: string;
  os?: string;
  arch?: string;
  runtimes?: RegisteredNodeState['runtimes'];
  status?: RegisteredNodeState['status'];
  ownerConnId?: string;
}): Record<string, unknown> & { op: string } {
  const { node } = opts;
  const ownerConnId = 'ownerConnId' in opts ? opts.ownerConnId : node.ownerConnId;
  const status = 'status' in opts ? opts.status : node.status;
  return {
    op: 'node.register',
    nodeId: opts.nodeId ?? node.nodeId,
    os: opts.os ?? node.os,
    arch: opts.arch ?? node.arch,
    runtimes: opts.runtimes ?? node.runtimes,
    ...(status !== undefined ? { status } : {}),
    ...(ownerConnId !== undefined ? { ownerConnId } : {}),
    ...(node.placement !== undefined ? { placement: node.placement } : {}),
    ...(node.capabilities !== undefined ? { capabilities: node.capabilities } : {}),
    ...(node.transportMode !== undefined ? { transportMode: node.transportMode } : {}),
    ...(node.manifestRev !== undefined ? { manifestRev: node.manifestRev } : {}),
    ...(node.capabilityManifest !== undefined ? { capabilityManifest: node.capabilityManifest } : {}),
    ...(node.features !== undefined ? { features: node.features } : {}),
    ...(node.appVersion !== undefined ? { appVersion: node.appVersion } : {}),
    ...(node.nodeSha !== undefined ? { nodeSha: node.nodeSha } : {}),
    ...(node.keyId !== undefined ? { keyId: node.keyId } : {}),
  };
}

export function mapKernelReconcileDirectives(
  rec: KernelReconcileResponseWire | undefined,
  reportedEpochByTurn: ReadonlyMap<string, number>,
): LeaseReconcileDirective[] {
  if (!Array.isArray(rec?.directives)) return [];
  return rec.directives.map((d): LeaseReconcileDirective => {
    const reportedEpoch = d.reportedLeaseEpoch ?? reportedEpochByTurn.get(d.turnId);
    if (d.action === 'continue') {
      if (
        d.expectedLeaseEpoch !== undefined &&
        reportedEpoch !== undefined &&
        d.expectedLeaseEpoch !== reportedEpoch
      ) {
        return {
          turnId: d.turnId,
          leaseEpoch: reportedEpoch,
          action: 'cancel_stale',
          reason: 'stale_epoch',
        };
      }
      return {
        turnId: d.turnId,
        leaseEpoch: d.expectedLeaseEpoch ?? reportedEpoch ?? 1,
        action: 'continue',
        ...(d.reason !== undefined ? { reason: d.reason } : {}),
      };
    }
    return {
      turnId: d.turnId,
      leaseEpoch: reportedEpoch ?? d.expectedLeaseEpoch ?? 1,
      action: 'cancel_stale',
      ...(d.reason !== undefined ? { reason: d.reason } : {}),
    };
  });
}

export interface LazyKernelUdsRpcClientOptions {
  authToken?: string | null;
  env?: NodeJS.ProcessEnv;
}

export class LazyKernelUdsRpcClient {
  private readonly socketPath: string;
  private readonly timeoutMs: number;
  private readonly maxBufferBytes: number;
  private readonly authToken: string | null;
  private socket: net.Socket | null = null;
  private connecting: Promise<net.Socket> | null = null;
  private connectingSocket: net.Socket | null = null;
  private nextId = 1;
  private closed = false;
  private readonly inflight = new Map<string, {
    sock: net.Socket;
    resolve: (data: unknown) => void;
    reject: (err: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }>();

  constructor(
    socketPath: string,
    timeoutMs = 5_000,
    maxBufferBytes = DEFAULT_MAX_UDS_BUFFER_BYTES,
    options?: LazyKernelUdsRpcClientOptions,
  ) {
    this.socketPath = socketPath;
    this.timeoutMs = Math.max(50, timeoutMs);
    this.maxBufferBytes = Math.max(1024, maxBufferBytes);
    const rawAuthToken =
      options?.authToken !== undefined
        ? options.authToken
        : (options?.env ?? process.env).LEAF_KERNEL_AUTH_TOKEN;
    this.authToken = typeof rawAuthToken === 'string' && rawAuthToken.trim().length > 0 ? rawAuthToken.trim() : null;
  }

  private rejectAllInflight(message: string): void {
    for (const [, p] of this.inflight) {
      clearTimeout(p.timer);
      p.reject(new Error(message));
    }
    this.inflight.clear();
  }

  private rejectInflightForSocket(sock: net.Socket, message: string | Error): void {
    const error = typeof message === 'string' ? new Error(message) : message;
    for (const [id, p] of this.inflight) {
      if (p.sock !== sock) continue;
      this.inflight.delete(id);
      clearTimeout(p.timer);
      p.reject(error);
    }
  }

  private ensureSocket(): Promise<net.Socket> {
    if (this.closed) return Promise.reject(new Error('Kernel UDS RPC client is closed'));
    try {
      assertRuntimeResource(this.socketPath, 'socket', 'client');
    } catch (err) {
      return Promise.reject(err instanceof Error ? err : new Error(String(err)));
    }
    if (this.socket && !this.socket.destroyed) return Promise.resolve(this.socket);
    if (this.connecting) return this.connecting;

    const connectPromise = new Promise<net.Socket>((resolve, reject) => {
      const sock = net.createConnection({ path: this.socketPath });
      sock.setEncoding('utf8');
      this.connectingSocket = sock;
      let settled = false;

      const cleanupInitial = () => {
        sock.off('connect', onConnect);
        sock.off('error', onInitialErr);
        sock.off('close', onInitialClose);
        if (this.connectingSocket === sock) this.connectingSocket = null;
      };

      const onConnect = () => {
        if (settled) return;
        settled = true;
        cleanupInitial();
        if (this.closed) {
          sock.destroy();
          reject(new Error('Kernel UDS RPC client is closed'));
          return;
        }
        this.socket = sock;
        sock.on('data', createNdjsonChunkHandler({
          isStopped: () => this.socket !== sock || sock.destroyed,
          onLine: (line) => this.handleLine(sock, line),
          limit: {
            maxFrameBytes: this.maxBufferBytes,
            onOversized: () => this.resetSocket(sock,
              `Kernel UDS response exceeded max buffer (${this.maxBufferBytes} bytes)`),
          },
        }));
        sock.on('error', (err: Error) => {
          if (this.socket === sock) this.socket = null;
          this.rejectInflightForSocket(sock, `Kernel UDS socket error: ${err.message}`);
        });
        sock.on('close', () => {
          if (this.socket === sock) this.socket = null;
          this.rejectInflightForSocket(sock, 'Kernel UDS socket closed');
        });
        resolve(sock);
      };

      const onInitialErr = (err: Error) => {
        if (settled) return;
        settled = true;
        cleanupInitial();
        reject(err);
      };

      const onInitialClose = () => {
        if (settled) return;
        settled = true;
        cleanupInitial();
        reject(new Error(this.closed ? 'Kernel UDS RPC client is closed' : 'Kernel UDS socket closed before connect'));
      };

      sock.once('connect', onConnect);
      sock.once('error', onInitialErr);
      sock.once('close', onInitialClose);
    }).finally(() => {
      if (this.connecting === connectPromise) this.connecting = null;
    });

    void connectPromise.catch(() => {});
    this.connecting = connectPromise;
    return connectPromise;
  }

  private resetSocket(sock: net.Socket, message: string | Error): void {
    if (this.socket === sock) this.socket = null;
    this.rejectInflightForSocket(sock, message);
    if (!sock.destroyed) sock.destroy();
  }

  private ensureSocketWithDeadline(deadline: number, timeoutMessage: string): Promise<net.Socket> {
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      return Promise.reject(new Error(timeoutMessage));
    }
    const connectPromise = this.ensureSocket();
    return new Promise<net.Socket>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.connecting === connectPromise && this.connectingSocket && !this.connectingSocket.destroyed) {
          this.connectingSocket.destroy();
        }
        reject(new Error(timeoutMessage));
      }, remainingMs);
      timer.unref?.();
      connectPromise.then(
        (sock) => { clearTimeout(timer); resolve(sock); },
        (err) => { clearTimeout(timer); reject(err); },
      );
    });
  }

  private handleLine(sock: net.Socket, line: string): void {
    let parsed: { id?: string; ok?: boolean; data?: unknown; error?: { code?: string; message?: string } };
    try {
      parsed = JSON.parse(line);
    } catch {
      return this.resetSocket(sock, 'Kernel UDS received malformed JSON frame');
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return this.resetSocket(sock, 'Kernel UDS received non-object JSON frame');
    }
    // The Kernel can also send unsolicited notifications and live events.
    if (!('id' in parsed) && 'event' in parsed) return;
    if (typeof parsed.id !== 'string' || typeof parsed.ok !== 'boolean' ||
        (parsed.error !== undefined && typeof parsed.error?.message !== 'string')) {
      return this.resetSocket(sock, 'Kernel UDS received invalid response frame');
    }
    const pending = this.inflight.get(parsed.id);
    if (!pending || pending.sock !== sock) return;
    this.inflight.delete(parsed.id);
    clearTimeout(pending.timer);
    if (parsed.ok) {
      pending.resolve(parsed.data);
    } else {
      const err = new Error(parsed.error?.message ?? 'Kernel RPC failed') as Error & { code?: string };
      if (parsed.error?.code) err.code = parsed.error.code;
      pending.reject(Object.assign(err, { kernelRejected: true }));
    }
  }

  async request<T = unknown>(
    payload: Record<string, unknown> & { op: string },
    options?: KernelRpcOptions,
  ): Promise<T> {
    if (this.closed) throw new Error('Kernel UDS RPC client is closed');
    const timeoutMs = options?.timeoutMs ?? this.timeoutMs;
    const timeoutMessage = `Kernel RPC "${payload.op}" timed out after ${timeoutMs}ms`;
    const deadline = Date.now() + timeoutMs;
    const sock = await this.ensureSocketWithDeadline(deadline, timeoutMessage);
    if (this.closed || sock.destroyed) {
      if (this.closed && !sock.destroyed) sock.destroy();
      throw new Error('Kernel UDS RPC client is closed');
    }
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      throw new Error(timeoutMessage);
    }
    const id = `nb-${this.nextId++}`;
    const line = `${JSON.stringify(this.authToken ? { ...payload, id, authToken: this.authToken } : { ...payload, id })}\n`;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        // Fence queued grants before the caller can reconnect. Other RPCs on
        // this socket have unknown outcomes and must not be replayed here.
        if (!this.inflight.has(id)) return;
        this.inflight.delete(id);
        clearTimeout(timer);
        reject(new Error(timeoutMessage));
        this.resetSocket(sock, 'Kernel UDS socket reset after RPC timeout');
      }, remainingMs);
      timer.unref?.();
      this.inflight.set(id, { sock, resolve: resolve as (data: unknown) => void, reject, timer });
      try {
        sock.write(line, (err) => {
          if (err && this.inflight.delete(id)) {
            clearTimeout(timer);
            reject(err);
          }
        });
      } catch (err) {
        this.inflight.delete(id);
        clearTimeout(timer);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  async close(): Promise<void> {
    this.closed = true;
    this.rejectAllInflight('Kernel UDS RPC client closed');
    const pendingSock = this.connectingSocket;
    this.connectingSocket = null;
    if (pendingSock && !pendingSock.destroyed) pendingSock.destroy();
    const sock = this.socket;
    this.socket = null;
    if (!sock || sock.destroyed) return;
    await new Promise<void>((resolve) => {
      const t = setTimeout(() => { if (!sock.destroyed) sock.destroy(); resolve(); }, 200);
      t.unref?.();
      sock.once('close', () => { clearTimeout(t); resolve(); });
      sock.end();
    });
  }
}
