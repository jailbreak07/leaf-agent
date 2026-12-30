import type { NodeHeartbeatFrame, TurnProgressFrame } from './protocol.ts';
import type { RegisteredNodeState } from './wss-server.ts';
import type { ResolvedNodeDispatchPolicy } from '../../platform/src/index.ts';
import type { NodeTurnCompleteMeta, NodeTurnDispatcherMetrics, NodeTurnResultRecord } from './node-turn-routing.ts';
import { TurnRuntime, type GatewayNodeTurnDispatcherOptions } from './turn-runtime/runtime.ts';

// Autonomous Control-Plane Node Turn Dispatcher.
// Watches runnable Kernel actors and pushes hygienic `turn.assign` frames over Gateway's
// `/ws/node` WSS bridge in `canary` and `active` modes while doing ZERO work in `off`/`shadow`.

export {
  DEFAULT_ACTOR_BACKOFF_BASE_MS, DEFAULT_ACTOR_BACKOFF_MAX_MS, DEFAULT_CROSSING_HB_ACK_MARGIN_MS,
  DEFAULT_CROSSING_HB_UNACKED_MARGIN_MS, DEFAULT_MAX_TRACKED_ACTORS, DEFAULT_NODE_DISPATCH_BATCH_LIMIT,
  DEFAULT_NODE_DISPATCH_CLAIM_GRACE_MS, DEFAULT_NODE_DISPATCH_SYNC_POLL_MS, DEFAULT_NODE_DISPATCH_TICK_MS,
  DEFAULT_NODE_PERSISTENT_TURN_MAX_DURATION_MS, DEFAULT_NODE_NACK_COOLDOWN_MS, DEFAULT_REMOTE_NODE_TURN_TIMEOUT_MS,
  MAX_NODE_TURN_MAX_DURATION_MS, MAX_REMOTE_NODE_TURN_TIMEOUT_MS,
  buildActorTurnAssignInput, resolveActorRoutingPlan, resolveCandidateAgentTypes, resolveNodeTurnMaxDurationMs,
  resolveRemoteNodeTurnTimeoutMs,
  type DispatchedActorRecord, type NodeTurnCompleteMeta, type NodeTurnDispatchBridge,
  type NodeTurnDispatcherMetrics, type NodeTurnDispatcherStore, type NodeTurnDispatcherStoreInput,
  type NodeTurnHostWritebackLockInput, type NodeTurnKernelStoreHooks, type NodeTurnResultRecord,
  type NodeTurnResultStore, type PersistedDispatchedTurnMeta, type RemoteTurnHistoryEntry,
  type RemoteWorkerSessionState, type RunnableActorCandidate, type SchedulerStateSnapshot,
} from './node-turn-routing.ts';

export {
  DEFAULT_NODE_TURN_ACK_TIMEOUT_MS, DEFAULT_NODE_TURN_NO_PROGRESS_TIMEOUT_MS, DEFAULT_NODE_TURN_MAX_DURATION_MS,
  DEFAULT_CAS_KEEPALIVE_MS, DEFAULT_NODE_DISPATCH_PREPARE_CONCURRENCY, type GatewayNodeTurnDispatcherOptions,
} from './turn-runtime/runtime.ts';

export class GatewayNodeTurnDispatcher {
  private readonly runtime: TurnRuntime;

  constructor(opts: GatewayNodeTurnDispatcherOptions) {
    this.runtime = new TurnRuntime(opts);
  }

  resolvePolicy(): ResolvedNodeDispatchPolicy {
    return this.runtime.resolvePolicy();
  }

  start(): void {
    return this.runtime.polling.start();
  }

  stop(): Promise<void> {
    return this.runtime.polling.stop();
  }

  notifySystemWake(sleepMs: number, now = this.runtime.now()): { shiftedTurns: number; graceUntil: number } {
    return this.runtime.polling.notifySystemWake(sleepMs, now);
  }

  wake(): void {
    return this.runtime.polling.wake();
  }

  onWorkspaceEpochChange(dbEpoch?: string | null, opts?: { replaySyncFromZero?: boolean; wake?: boolean }): void {
    return this.runtime.polling.onWorkspaceEpochChange(dbEpoch, opts);
  }

  getActiveActorTurn(
    actorId: string,
    includeInputs = false,
  ): { turnId: string; nodeId: string; issueId?: string; startedAt?: number; inboxSeqs?: number[] } | null {
    return this.runtime.leases.getActiveActorTurn(actorId, includeInputs);
  }

  getDispatchedTurnSummary(
    turnId: string,
  ): { actorId: string; nodeId: string; issueId?: string; startedAt: number } | null {
    return this.runtime.leases.getDispatchedTurnSummary(turnId);
  }

  getDispatchedTurnOwnership(turnId: string): { nodeId?: string; leaseEpoch?: number; releasedLocally?: boolean } | null {
    return this.runtime.leases.getDispatchedTurnOwnership(turnId);
  }

  cancelActorTurn(
    actorId: string,
    reason = 'cancelled',
    opts?: { skipBackoff?: boolean; wake?: boolean; expectedTurnId?: string },
  ): { cancelled: boolean; turnId?: string; nodeId?: string; reason?: string } {
    return this.runtime.leases.cancelActorTurn(actorId, reason, opts);
  }

  cancelNodeTurns(
    nodeId: string,
    reason = 'node_cancelled',
  ): Array<{ actorId?: string; turnId: string; cancelled: boolean }> {
    return this.runtime.leases.cancelNodeTurns(nodeId, reason);
  }

  cleanupActorWorkspace(actorId: string, issueId?: string, reason = 'workspace_cleanup'): boolean {
    return this.runtime.sessions.cleanupActorWorkspace(actorId, issueId, reason);
  }

  forgetActor(actorId: string): void {
    return this.runtime.sessions.forgetActor(actorId);
  }

  onKernelLiveEvent(event: unknown): void {
    return this.runtime.polling.onKernelLiveEvent(event);
  }

  onNodeRegistered(node?: RegisteredNodeState): void {
    return this.runtime.reconnect.onNodeRegistered(node);
  }

  onNodeHeartbeat(node?: RegisteredNodeState, frame?: NodeHeartbeatFrame): void {
    return this.runtime.leases.onNodeHeartbeat(node, frame);
  }

  onTurnAck(turnId: string, accepted: boolean, reason?: string): void {
    return this.runtime.leases.onTurnAck(turnId, accepted, reason);
  }

  onTurnProgress(frame: TurnProgressFrame, nodeId?: string): void {
    return this.runtime.leases.onTurnProgress(frame, nodeId);
  }

  getTurnResult(turnId: string): NodeTurnResultRecord | null {
    return this.runtime.results.getTurnResult(turnId);
  }

  listTurnResults(opts?: { actorId?: string; limit?: number }): NodeTurnResultRecord[] {
    return this.runtime.results.listTurnResults(opts);
  }

  onTurnComplete(turnId: string, outcome: 'ok' | 'error' | 'cancelled' = 'ok', meta?: NodeTurnCompleteMeta): void {
    return this.runtime.settlement.onTurnComplete(turnId, outcome, meta);
  }

  onSettingsUpdated(): void {
    return this.runtime.budget.onSettingsUpdated();
  }

  onTurnReleased(turnId: string): void {
    return this.runtime.leases.onTurnReleased(turnId);
  }

  onNodeDisconnected(nodeId: string): void {
    return this.runtime.reconnect.onNodeDisconnected(nodeId);
  }

  touchActiveRemoteCasBlobs(nowMs = this.runtime.now()): number {
    return this.runtime.leases.touchActiveRemoteCasBlobs(nowMs);
  }

  tickOnce(): Promise<number> {
    return this.runtime.polling.tickOnce();
  }

  getMetrics(): NodeTurnDispatcherMetrics {
    return this.runtime.polling.getMetrics();
  }
}
