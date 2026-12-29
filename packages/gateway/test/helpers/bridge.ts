import type { LiveEvent } from '../../../kernel/src/index.ts';
import {
  LeaseStateMachine,
  assertProtocolHygiene,
  type BridgeTurnAssignInput,
  type DispatchTurnResult,
  type RegisteredNodeState,
  type RuntimeCapability,
  type TurnLeaseRecord,
} from '../../../node/src/index.ts';
import type {
  NodeTurnDispatchBridge,
} from '../../src/index.ts';
import {
  KernelRpcBridge,
  type KernelRpcPayload,
  type KernelWriteBridge,
} from '../../src/kernel-bridge.ts';

export interface RecordedDispatch {
  nodeId: string;
  frame: BridgeTurnAssignInput;
}

export function makeNode(
  nodeId: string,
  runtimes: RuntimeCapability[],
  overrides: Partial<RegisteredNodeState> = {},
): RegisteredNodeState {
  return {
    nodeId,
    os: 'linux',
    arch: 'x64',
    runtimes,
    status: 'online',
    placement: 'server',
    transportMode: 'local-fs',
    connected: true,
    sessionId: `sess-${nodeId}`,
    connectedAt: 1_000,
    lastSeenAt: 1_000,
    ...overrides,
  };
}

export function createMockBridge(
  initialNodes: RegisteredNodeState[],
  opts: {
    useLeaseMachine?: boolean;
    now?: () => number;
    failDispatchWith?: { ok: false; reason: 'node_not_connected' } | Error;
    validateHygiene?: boolean;
  } = {},
) {
  const nodes = new Map<string, RegisteredNodeState>(initialNodes.map((n) => [n.nodeId, n]));
  const dispatches: RecordedDispatch[] = [];
  const cancelledTurns: Array<{ nodeId: string; turnId: string; reason?: string }> = [];
  const leases = new Map<string, TurnLeaseRecord>();
  const nowFn = opts.now ?? (() => Date.now());
  const useLeaseMachine = opts.useLeaseMachine ?? true;
  const leaseMachine = useLeaseMachine
    ? new LeaseStateMachine({ disableRealTimers: true, now: nowFn })
    : undefined;
  const validateHygiene = opts.validateHygiene ?? true;

  const bridge: NodeTurnDispatchBridge = {
    connectedNodeIds: () =>
      [...nodes.values()].filter((n) => n.connected !== false).map((n) => n.nodeId),
    listNodes: () =>
      [...nodes.values()].map((n) => ({ ...n, runtimes: n.runtimes.map((r) => ({ ...r })) })),
    getNode: (nodeId: string) => {
      const n = nodes.get(nodeId);
      return n ? { ...n, runtimes: n.runtimes.map((r) => ({ ...r })) } : null;
    },
    getTurnLease: (turnId: string) =>
      leaseMachine ? leaseMachine.getLease(turnId) : leases.get(turnId) ?? null,
    ...(leaseMachine
      ? { listActiveTurnLeases: (nodeId?: string) => leaseMachine.listActiveLeases(nodeId) }
      : {}),
    dispatchTurn: (nodeId: string, assignFrame: BridgeTurnAssignInput): DispatchTurnResult => {
      if (validateHygiene) {
        assertProtocolHygiene(assignFrame, 'turn.assign');
      }
      if (opts.failDispatchWith instanceof Error) {
        throw opts.failDispatchWith;
      }
      if (opts.failDispatchWith) {
        return opts.failDispatchWith;
      }
      const node = nodes.get(nodeId);
      if (!node || node.connected === false) return { ok: false, reason: 'node_not_connected' };
      if (leaseMachine) {
        const res = leaseMachine.assignTurn(assignFrame.turnId, nodeId, nowFn());
        if (!res.ok) return res;
        dispatches.push({ nodeId, frame: assignFrame });
        return { ok: true, lease: res.lease };
      }
      dispatches.push({ nodeId, frame: assignFrame });
      const lease: TurnLeaseRecord = {
        turnId: assignFrame.turnId,
        nodeId,
        leaseEpoch: 1,
        state: 'connected',
        createdAt: nowFn(),
        updatedAt: nowFn(),
        disconnectedAt: null,
        graceExpiresAt: null,
        completedAt: null,
      };
      leases.set(assignFrame.turnId, lease);
      return { ok: true, lease };
    },
    ...(leaseMachine
      ? {
          cancelTurn: (nodeId: string, turnId: string, reason?: string) => {
            cancelledTurns.push({ nodeId, turnId, reason });
            return leaseMachine.cancelTurn(turnId, reason ?? 'cancelled', undefined, nowFn(), nodeId);
          },
          wssServer: { leaseMachine },
        }
      : {}),
  };

  return { bridge, nodes, dispatches, cancelledTurns, leases, leaseMachine: leaseMachine! };
}

class StubKernelBridge extends KernelRpcBridge {
  constructor(overrides: Partial<KernelWriteBridge> = {}) {
    super();
    for (const [key, value] of Object.entries(overrides)) {
      if (value !== undefined) {
        Reflect.set(this, key, value);
      }
    }
  }

  protected override async send<T>(payload: KernelRpcPayload): Promise<T> {
    throw new Error(`Unexpected KernelWriteBridge RPC "${payload.op}"`);
  }

  override subscribeLive(_onEvent: (event: LiveEvent) => void): () => void {
    return () => {};
  }

  override async close(): Promise<void> {}
}

export function createStubKernelBridge(overrides: Partial<KernelWriteBridge> = {}): KernelWriteBridge {
  return new StubKernelBridge(overrides);
}
