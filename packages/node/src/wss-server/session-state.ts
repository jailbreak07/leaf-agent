import type { ConnectionMetrics } from '../../../platform/src/index.ts';
import type { LeaseStateMachine } from '../lease-state.ts';
import type { TransportConnection } from '../rfc6455.ts';
import type { ControlPlaneWssServerOptions, RegisteredNodeState } from './contracts.ts';
import type { ReopenedLeases } from './reopened-leases.ts';

export interface SessionHost {
  readonly opts: ControlPlaneWssServerOptions;
  readonly now: () => number;
  readonly closed: boolean;
  readonly connections: ConnectionMetrics;
  readonly leaseMachine: LeaseStateMachine;
  readonly reopened: ReopenedLeases;
  readonly nodes: Map<string, RegisteredNodeState>;
  readonly activeConns: Map<string, TransportConnection>;
  readonly helloAckedConns: WeakSet<TransportConnection>;
  readonly activeOwnerConnByNode: Map<string, string>;
  readonly allowedCapabilitiesByNode: Map<string, readonly string[]>;
  readonly connByOwnerId: Map<string, TransportConnection>;
  readonly connsByNode: ReadonlyMap<string, Set<TransportConnection>>;
  readonly revocationEpochByNode: ReadonlyMap<string, number>;
  readonly allConns: Set<TransportConnection>;
  readonly closeSchedulerByConn: Map<TransportConnection, (reason: string) => void>;
  readonly helloSeqByNode: Map<string, number>;
  readonly helloTimers: Set<ReturnType<typeof setTimeout>>;
  readonly idleTimers: Set<ReturnType<typeof setInterval>>;
  reportInternalError(context: string, err: unknown): void;
  invokeOnHelloAborted(nodeId: string, ownerConnId: string, closeReason?: string): void;
  trackNodeConn(nodeId: string, conn: TransportConnection): void;
  untrackNodeConn(nodeId: string, conn: TransportConnection): void;
  pruneHelloSeqEntries(): void;
  pruneDisconnectedNodes(): void;
}

export interface SessionState {
  boundNodeId: string | null;
  trackedHelloNodeId: string | null;
  helloReceived: boolean;
  observedCloseReason?: string;
  lastActivityAt: number;
}
