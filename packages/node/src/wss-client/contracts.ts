import type { ActiveLeaseToken, ControlHelloAckFrame, RuntimeCapability } from '../protocol.ts';
import type { NodeWebSocketConnection, TransportConnection } from '../rfc6455.ts';
import type {
  ActiveLocalTurn,
  LeafNodeClientOptions as BaseLeafNodeClientOptions,
  TurnExecutionOutcome as BaseTurnExecutionOutcome,
  FlushHeartbeatOptions,
} from '../wss-client-protocol.ts';

export interface LeafNodeClientOptions extends BaseLeafNodeClientOptions {
  /**
   * Optional override (ms) for aborting in-flight worktree-leased turns if the WSS transport
   * stays disconnected past the host disconnect grace window. Defaults to `control.hello_ack.graceDisconnectMs`.
   */
  worktreeDisconnectGraceMs?: number;
  /**
   * Optional CAS HTTP adapter to notify immediately when the WSS transport reconnects,
   * aborting pre-reconnect stalled sockets in addition to the automatic `(baseUrl, nodeId)` link.
   */
  casHttpClient?: { notifyTransportReconnected(reason?: string): unknown };
}

export interface TurnExecutionOutcome extends BaseTurnExecutionOutcome {
  /** Local runtime driver ID that executed the turn (never sent on the wire). */
  runtimeId?: string;
}

export type {
  FlushHeartbeatOptions
};

export interface CompletionUploadOptions {
  /** Batch probe returning the subset of digests still missing on the Gateway. */
  probeMissing?: (digests: readonly string[]) => Promise<readonly string[]>;
  /** Bounded upload concurrency for artifact digests (default 6). */
  concurrency?: number;
}

export interface ActiveTurnRecord extends ActiveLocalTurn {
  worktreeLeaseId?: string;
  grace?: { timer: ReturnType<typeof setTimeout>; expiresAt: number };
}

/** Live access to the socket and callbacks shared across client subsystems. */
export interface ClientHost {
  readonly nodeId: string;
  readonly opts: LeafNodeClientOptions;
  readonly now: () => number;
  conn: NodeWebSocketConnection | null;
  reconnectTimer: ReturnType<typeof setTimeout> | null;
  readonly closed: boolean;
  readonly connecting: boolean;
  readonly handshakeComplete: boolean;
  readonly lastHelloAck: ControlHelloAckFrame | null;
  isConnected(): boolean;
  getActiveLeaseTokens(): ActiveLeaseToken[];
  getRuntimes(): RuntimeCapability[];
  readonly pendingDispatchCountByAgent: Map<string, number>;
  sendHeartbeatNow(status: 'online' | 'draining' | undefined, drainReason: string | undefined, timeoutMs?: number): Promise<boolean>;
  forceReconnect(reason: string, immediate?: boolean): void;
  handleMessage(conn: TransportConnection, raw: string): void;
  notifySystemWake(reason?: string): void;
  suspendWorktreeTurns(): void;
  expireWorktreeTurns(now: number): void;
  flushHeartbeat(opts?: FlushHeartbeatOptions): Promise<boolean>;
  markDegraded(reason: string, capabilities?: readonly string[], opts?: { immediate?: boolean; timeoutMs?: number }): Promise<boolean>;
  clearDegraded(capabilities?: readonly string[]): void;
}
