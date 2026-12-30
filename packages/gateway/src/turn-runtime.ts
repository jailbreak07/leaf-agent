import type {
  GatewayNodeTurnDispatcher,
  NodeHeartbeatFrame,
  NodeTurnCompleteMeta,
  NodeTurnDispatcherMetrics,
  NodeTurnResultRecord,
  NodeTurnResultStore,
  RegisteredNodeState,
  TurnProgressFrame,
} from '../../node/src/index.ts';

/**
 * The small control surface Gateway routes need from the remote turn owner.
 *
 * Keeping this contract here means routes do not have to know which concrete
 * dispatcher (or, later, which isolated runtime) owns a turn. The methods are
 * deliberately synchronous where the current dispatcher is synchronous. That
 * preserves the cancellation and ownership checks at the HTTP boundary.
 */
export interface TurnControl {
  getActiveActorTurn(
    actorId: string,
    includeInputs?: boolean,
  ): { turnId: string; nodeId: string; issueId?: string; startedAt?: number; inboxSeqs?: number[] } | null;
  getDispatchedTurnSummary?(
    turnId: string,
  ): { actorId: string; nodeId: string; issueId?: string; startedAt: number } | null;
  cancelActorTurn(
    actorId: string,
    reason?: string,
    opts?: { skipBackoff?: boolean; wake?: boolean; expectedTurnId?: string },
  ): { cancelled: boolean; turnId?: string; nodeId?: string; reason?: string };
  cancelNodeTurns(
    nodeId: string,
    reason?: string,
  ): Array<{ actorId?: string; turnId: string; cancelled: boolean }>;
  onSettingsUpdated?(): void;
  onWorkspaceEpochChange?(dbEpoch?: string | null, opts?: { replaySyncFromZero?: boolean; wake?: boolean }): void;
}

/**
 * Gateway's runtime boundary for remote turns. The adapter below currently
 * delegates to the in-process dispatcher. A later worker-thread runtime can
 * implement this same contract without changing HTTP routes or lifecycle code.
 */
export interface RemoteTurnRuntime extends TurnControl {
  getDispatchedTurnSummary(
    turnId: string,
  ): { actorId: string; nodeId: string; issueId?: string; startedAt: number } | null;
  start(): void;
  stop(): Promise<void>;
  wake(): void;
  tickOnce(): Promise<number>;
  onKernelLiveEvent(event: unknown): void;
  onNodeRegistered(node?: RegisteredNodeState): void;
  onNodeHeartbeat(node?: RegisteredNodeState, frame?: NodeHeartbeatFrame): void;
  onNodeDisconnected(nodeId: string): void;
  onTurnAck(turnId: string, accepted: boolean, reason?: string): void;
  onTurnProgress(frame: TurnProgressFrame, nodeId?: string): void;
  onTurnComplete(turnId: string, outcome?: 'ok' | 'error' | 'cancelled', meta?: NodeTurnCompleteMeta): void;
  getDispatchedTurnOwnership(turnId: string): { nodeId?: string; leaseEpoch?: number; releasedLocally?: boolean } | null;
  getMetrics(): NodeTurnDispatcherMetrics;
  getTurnResult(turnId: string): NodeTurnResultRecord | null;
  listTurnResults(opts?: { actorId?: string; limit?: number }): NodeTurnResultRecord[];
  pendingDrains(): NodeTurnResultRecord[];
}

/**
 * Thin lifecycle adapter around the legacy dispatcher. Delegation is kept
 * method-by-method instead of copying state so existing integration callers
 * that patch or observe the public dispatcher continue to see the same state.
 */
export class GatewayTurnRuntimeAdapter implements RemoteTurnRuntime {
  private readonly dispatcher: GatewayNodeTurnDispatcher;
  private readonly resultStore?: Pick<NodeTurnResultStore, 'pendingDrains'>;

  constructor(
    dispatcher: GatewayNodeTurnDispatcher,
    resultStore?: Pick<NodeTurnResultStore, 'pendingDrains'>,
  ) {
    this.dispatcher = dispatcher;
    this.resultStore = resultStore;
  }

  start(): void { this.dispatcher.start(); }
  stop(): Promise<void> { return this.dispatcher.stop(); }
  wake(): void { this.dispatcher.wake(); }
  tickOnce(): Promise<number> { return this.dispatcher.tickOnce(); }
  onKernelLiveEvent(event: unknown): void { this.dispatcher.onKernelLiveEvent(event); }
  onNodeRegistered(node?: RegisteredNodeState): void { this.dispatcher.onNodeRegistered(node); }
  onNodeHeartbeat(node?: RegisteredNodeState, frame?: NodeHeartbeatFrame): void { this.dispatcher.onNodeHeartbeat(node, frame); }
  onNodeDisconnected(nodeId: string): void { this.dispatcher.onNodeDisconnected(nodeId); }
  onTurnAck(turnId: string, accepted: boolean, reason?: string): void { this.dispatcher.onTurnAck(turnId, accepted, reason); }
  onTurnProgress(frame: TurnProgressFrame, nodeId?: string): void { this.dispatcher.onTurnProgress(frame, nodeId); }
  onTurnComplete(turnId: string, outcome: 'ok' | 'error' | 'cancelled' = 'ok', meta?: NodeTurnCompleteMeta): void {
    this.dispatcher.onTurnComplete(turnId, outcome, meta);
  }

  getActiveActorTurn(actorId: string, includeInputs?: boolean): ReturnType<GatewayNodeTurnDispatcher['getActiveActorTurn']> {
    return this.dispatcher.getActiveActorTurn(actorId, includeInputs);
  }
  getDispatchedTurnSummary(turnId: string): ReturnType<GatewayNodeTurnDispatcher['getDispatchedTurnSummary']> {
    return this.dispatcher.getDispatchedTurnSummary(turnId);
  }
  cancelActorTurn(
    actorId: string,
    reason?: string,
    opts?: Parameters<GatewayNodeTurnDispatcher['cancelActorTurn']>[2],
  ): ReturnType<GatewayNodeTurnDispatcher['cancelActorTurn']> {
    return this.dispatcher.cancelActorTurn(actorId, reason, opts);
  }
  cancelNodeTurns(
    nodeId: string,
    reason?: string,
  ): ReturnType<GatewayNodeTurnDispatcher['cancelNodeTurns']> {
    return this.dispatcher.cancelNodeTurns(nodeId, reason);
  }
  onSettingsUpdated(): void { this.dispatcher.onSettingsUpdated(); }
  onWorkspaceEpochChange(
    dbEpoch?: string | null,
    opts?: Parameters<GatewayNodeTurnDispatcher['onWorkspaceEpochChange']>[1],
  ): void {
    this.dispatcher.onWorkspaceEpochChange(dbEpoch, opts);
  }
  getDispatchedTurnOwnership(turnId: string): ReturnType<GatewayNodeTurnDispatcher['getDispatchedTurnOwnership']> {
    return this.dispatcher.getDispatchedTurnOwnership(turnId);
  }
  getMetrics(): NodeTurnDispatcherMetrics { return this.dispatcher.getMetrics(); }
  getTurnResult(turnId: string): NodeTurnResultRecord | null { return this.dispatcher.getTurnResult(turnId); }
  listTurnResults(opts?: { actorId?: string; limit?: number }): NodeTurnResultRecord[] {
    return this.dispatcher.listTurnResults(opts);
  }
  pendingDrains(): NodeTurnResultRecord[] { return this.resultStore?.pendingDrains?.() ?? []; }
}

export function createGatewayTurnRuntime(
  dispatcher: GatewayNodeTurnDispatcher,
  resultStore?: Pick<NodeTurnResultStore, 'pendingDrains'>,
): RemoteTurnRuntime {
  return new GatewayTurnRuntimeAdapter(dispatcher, resultStore);
}
