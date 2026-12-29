// Runtime bootstrap, coalesced heartbeat scheduling, and dynamic capability tracking for `node-daemon.ts`.

import path from 'node:path';
import {
  LocalCasBlobStore,
  type ControlHelloAckFrame,
  type FetchLike,
  type LeaseReconcileDirective,
  type NodeCliMode,
  type NodePlacement,
  type NodeTransportMode,
  type NodeWssClient,
  type RemoteBlobSyncAdapter,
  type RuntimeCapability,
  type RuntimeCommandProbe,
  type RuntimeDriverRegistry,
  type TurnExecutionOutcome,
} from '../../node/src/index.ts';
import {
  redactSecrets,
  resolveDefaultLocalDataDir,
  resolveIpcEndpoint,
} from '../../platform/src/index.ts';
import {
  createHostTurnExecutor,
  type AgyHomesGcCoordinatorHandle,
  type HostTurnExecutor,
  type ModelProvider,
  type runTurnLoop,
  type RuntimeRegistry,
  type WorktreeGcCoordinatorHandle,
} from '../../runner/src/index.ts';
import { deriveCasHttpSync } from './node-daemon-remote.ts';
import { bootstrapLocalNodeIdentity } from './node-local-identity.ts';
import {
  LocalFsTurnTransportAdapter,
  RemoteCasTurnTransportAdapter,
  type RemoteCasTurnTransportOptions,
  type TurnTransportAdapter,
} from './node-transport-adapters.ts';
import { createDefaultRemoteCasTurnExecutor } from './remote-cas-turn-executor.ts';
import { RemoteCasWorkspaceManager } from './remote-cas-workspace-manager.ts';

export interface NodeDaemonOptions {
  nodeId?: string;
  explicitNodeId?: boolean;
  url?: string;
  token?: string;
  privateKeyPem?: string;
  identityPath?: string;
  autoBootstrapLocalIdentity?: boolean;
  capabilitiesConfigPath?: string | false;
  mode?: NodeCliMode;
  placement?: NodePlacement;
  runtimes?: readonly RuntimeCapability[];
  explicitAgents?: boolean;
  capabilities?: readonly string[];
  dataDir?: string;
  dbPath?: string;
  tracesDir?: string;
  socketPath?: string;
  policyFilePath?: string;
  provider?: ModelProvider;
  runtimeRegistry?: RuntimeRegistry;
  runTurn?: typeof runTurnLoop;
  transportAdapter?: TurnTransportAdapter;
  remoteBlobSync?: RemoteBlobSyncAdapter;
  executeRemoteTurn?: RemoteCasTurnTransportOptions['executeRemoteTurn'];
  remoteTurnTimeoutMs?: number;
  remoteTurnRuntimeDrivers?: RuntimeDriverRegistry;
  remoteTurnCommandProbe?: RuntimeCommandProbe;
  remoteTurnFetch?: FetchLike;
  platform?: NodeJS.Platform;
  arch?: string;
  drainGraceMs?: number;
  abortGraceMs?: number;
  connectTimeoutMs?: number;
  reconnectBaseMs?: number;
  reconnectMaxMs?: number;
  heartbeatIntervalMs?: number;
  policyPollMs?: number;
  capabilityCheckMs?: number;
  /** Optional periodic interval (ms) for local-mode node -> execd worktree GC pushes (0 disables). */
  worktreeGcIntervalMs?: number;
  /** Optional initial delay (ms) before the first local-mode node -> execd worktree GC push. */
  worktreeGcInitialDelayMs?: number;
  /** Optional periodic interval (ms) for local-mode node `agy-homes` GC (0 disables). */
  agyHomesGcIntervalMs?: number;
  /** Optional initial delay (ms) before the first local-mode node `agy-homes` GC pass. */
  agyHomesGcInitialDelayMs?: number;
  /** Optional periodic interval (ms) for remote-cas persistent workspace TTL GC (0 disables, default 10 min). */
  remoteWorkspaceGcIntervalMs?: number;
  /** Optional TTL (ms) for remote-cas persistent workspaces before periodic/startup GC sweeps them. */
  remoteWorkspaceTtlMs?: number;
  /** Optional periodic interval (ms) for remote-cas local CAS blob GC (0 disables, default 10 min). */
  remoteCasBlobGcIntervalMs?: number;
  /** Optional TTL (ms) for remote-cas local CAS blobs before periodic/startup GC sweeps them. */
  remoteCasBlobTtlMs?: number;
  /** Optional soft byte cap for remote-cas local CAS blobs (oldest-mtime-first eviction). */
  remoteCasBlobMaxBytes?: number;
  /** Optional worktree lease TTL override (ms) for fallback node-side lease management. */
  worktreeLeaseTtlMs?: number;
  /** Optional worktree lease heartbeat interval override (ms) for fallback node-side lease management. */
  worktreeLeaseHeartbeatMs?: number;
  emitLogs?: boolean;
  onEvent?: (event: Record<string, unknown>) => void;
  onConnected?: (ack: ControlHelloAckFrame) => void;
  onDisconnected?: (reason: string) => void;
  onReconcileDirective?: (directive: LeaseReconcileDirective) => void;
  env?: NodeJS.ProcessEnv;
}

export interface RunningNodeDaemon {
  readonly nodeId: string;
  readonly mode: NodeCliMode;
  readonly transportMode: NodeTransportMode;
  readonly client: NodeWssClient;
  readonly runtimeRegistry: RuntimeRegistry | undefined;
  readonly transportAdapter: TurnTransportAdapter;
  readonly worktreeGcCoordinator: WorktreeGcCoordinatorHandle | null;
  readonly agyHomesGcCoordinator: AgyHomesGcCoordinatorHandle | null;
  readonly done: Promise<void>;
  readonly exitCode: number;
  readonly stopReason: string | null;
  getRuntimes(): RuntimeCapability[];
  triggerHeartbeat(status?: 'online' | 'draining', drainReason?: string): Promise<boolean>;
  stop(reason?: string): Promise<void>;
}

export function resolveLocalPaths(
  opts: Pick<NodeDaemonOptions, 'dataDir' | 'dbPath' | 'tracesDir' | 'socketPath'>,
  env: NodeJS.ProcessEnv,
): { dataDir: string; dbPath: string; tracesDir: string; socketPath: string } {
  const explicitDbPath = opts.dbPath?.trim() || env.LEAF_STATE_DB?.trim() || '';
  const dataDir =
    opts.dataDir?.trim() ||
    env.LEAF_DATA_DIR?.trim() ||
    (explicitDbPath ? path.dirname(path.resolve(explicitDbPath)) : resolveDefaultLocalDataDir({ env }));
  const dbPath = explicitDbPath || path.join(dataDir, 'state.db');
  const dbDir = path.dirname(path.resolve(dbPath));
  const tracesDir = opts.tracesDir?.trim() || env.LEAF_TRACES_DIR?.trim() || path.join(dbDir, 'traces');
  const explicitSock = opts.socketPath?.trim() || env.LEAF_KERNEL_SOCK?.trim() || '';
  const socketPath = resolveIpcEndpoint({ explicit: explicitSock || null, dataDir: dbDir, role: 'kernel' }).address;
  return { dataDir, dbPath, tracesDir, socketPath };
}

export function computeCapabilitiesSignature(caps: readonly RuntimeCapability[]): string {
  return caps
    .map((c) => `${c.agentType}:${c.maxConcurrency}:${c.availableConcurrency}:${c.health}`)
    .sort()
    .join('|');
}

export function waitMs(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    t.unref?.();
  });
}

export interface CoalescedHeartbeatScheduler {
  attachClient(client: NodeWssClient): void;
  setRuntimesGetter(getter: () => RuntimeCapability[]): void;
  setNodeId(nodeId: string): void;
  setStopped(stopped: boolean): void;
  getLastSignature(): string;
  syncSignature(runtimes?: readonly RuntimeCapability[]): void;
  scheduleImmediate(reason: string): void;
  onDisconnected(): void;
  clear(): void;
}

const HEARTBEAT_COALESCE_MIN_INTERVAL_MS = 20;

export function createHeartbeatScheduler(
  initialNodeId: string,
  emit: (obj: Record<string, unknown>) => void,
): CoalescedHeartbeatScheduler {
  let nodeId = initialNodeId;
  let stopped = false;
  let clientRef: NodeWssClient | null = null;
  let hbInFlight = false;
  let hbDirty = false;
  let hbPendingReason = '';
  let hbLastSentAt = 0;
  let hbTimer: ReturnType<typeof setTimeout> | null = null;
  let lastCapSignature = '';
  let getRuntimes: (() => RuntimeCapability[]) | null = null;

  const syncSignature = (runtimes?: readonly RuntimeCapability[]) => {
    const caps = runtimes ?? getRuntimes?.();
    if (caps) {
      lastCapSignature = computeCapabilitiesSignature(caps);
    }
  };

  const flushHeartbeat = () => {
    hbTimer = null;
    if (stopped || hbInFlight || !clientRef || !clientRef.isConnected()) return;
    const reason = hbPendingReason || 'state_change';
    hbInFlight = true;
    hbDirty = false;
    hbPendingReason = '';
    hbLastSentAt = Date.now();
    const sendPromise = clientRef.sendHeartbeatNow();
    syncSignature();
    emit({ event: 'node.heartbeat.pushed', ts: hbLastSentAt, nodeId, reason });
    void sendPromise.catch(() => false).finally(() => {
      hbInFlight = false;
      if (stopped || !hbDirty || !clientRef || !clientRef.isConnected()) return;
      const wait = Math.max(0, HEARTBEAT_COALESCE_MIN_INTERVAL_MS - (Date.now() - hbLastSentAt));
      if (hbTimer === null) {
        hbTimer = setTimeout(flushHeartbeat, wait);
        hbTimer.unref?.();
      }
    });
  };

  return {
    attachClient(client: NodeWssClient) {
      clientRef = client;
    },
    setRuntimesGetter(getter: () => RuntimeCapability[]) {
      getRuntimes = getter;
      syncSignature();
    },
    setNodeId(nextNodeId: string) {
      nodeId = nextNodeId;
    },
    setStopped(nextStopped: boolean) {
      stopped = nextStopped;
    },
    getLastSignature() {
      return lastCapSignature;
    },
    syncSignature,
    scheduleImmediate(reason: string) {
      if (stopped || !clientRef || !clientRef.isConnected()) return;
      hbDirty = true;
      hbPendingReason = reason;
      if (hbInFlight || hbTimer !== null) return;
      const wait = Math.max(0, HEARTBEAT_COALESCE_MIN_INTERVAL_MS - (Date.now() - hbLastSentAt));
      hbTimer = setTimeout(flushHeartbeat, wait);
      hbTimer.unref?.();
    },
    onDisconnected() {
      if (hbTimer !== null) {
        clearTimeout(hbTimer);
        hbTimer = null;
      }
      hbDirty = false;
      hbPendingReason = '';
    },
    clear() {
      if (hbTimer !== null) {
        clearTimeout(hbTimer);
        hbTimer = null;
      }
      hbDirty = false;
      hbPendingReason = '';
      hbInFlight = false;
    },
  };
}

export interface DynamicRuntimesTracker {
  compute(): RuntimeCapability[];
  claimTurnSlot(agentType: string): void;
  releaseTurnSlot(agentType: string): void;
}

export function createDynamicRuntimesTracker(opts: {
  runtimeRegistry: RuntimeRegistry | undefined;
  runtimes: readonly RuntimeCapability[] | undefined;
  explicitAgents: boolean | undefined;
  discoveredRuntimes?: readonly RuntimeCapability[];
}): DynamicRuntimesTracker {
  const cloneRuntime = (r: RuntimeCapability, availableConcurrency = r.availableConcurrency): RuntimeCapability => ({
    agentType: r.agentType,
    ...(r.models ? { models: [...r.models] } : {}),
    ...(r.sandboxModes ? { sandboxModes: [...r.sandboxModes] } : {}),
    ...(r.driverVersion !== undefined ? { driverVersion: r.driverVersion } : {}),
    maxConcurrency: r.maxConcurrency,
    availableConcurrency,
    health: r.health,
  });

  const staticFallbackRuntimes: RuntimeCapability[] = (
    opts.discoveredRuntimes !== undefined && opts.explicitAgents !== true
      ? opts.discoveredRuntimes
      : opts.runtimes && opts.runtimes.length > 0
        ? opts.runtimes
        : [{ agentType: 'default', maxConcurrency: 4, availableConcurrency: 4, health: 'healthy' as const }]
  ).map((r) => cloneRuntime(r));

  const inFlightByAgent = new Map<string, number>();

  const compute = (): RuntimeCapability[] => {
    const byAgent = new Map<string, RuntimeCapability>();

    if (opts.runtimeRegistry) {
      for (const cap of opts.runtimeRegistry.getAggregateCapabilities()) {
        const nodeInFlight = inFlightByAgent.get(cap.agentType) ?? 0;
        const registryInFlight = opts.runtimeRegistry
          .observeSnapshots(cap.agentType)
          .reduce((sum, s) => sum + s.inFlight, 0);
        const pendingBeforeAcquire = Math.max(0, nodeInFlight - registryInFlight);
        const availableConcurrency = Math.max(
          0,
          Math.min(cap.maxConcurrency, cap.availableConcurrency - pendingBeforeAcquire),
        );
        byAgent.set(cap.agentType, {
          agentType: cap.agentType,
          maxConcurrency: cap.maxConcurrency,
          availableConcurrency,
          health: cap.health,
        });
      }
    }

    const includeStatic = !opts.runtimeRegistry || opts.explicitAgents === true;
    if (includeStatic) {
      for (const r of staticFallbackRuntimes) {
        if (byAgent.has(r.agentType)) continue;
        const inFlight = inFlightByAgent.get(r.agentType) ?? 0;
        byAgent.set(
          r.agentType,
          cloneRuntime(r, Math.max(0, Math.min(r.maxConcurrency, r.maxConcurrency - inFlight))),
        );
      }
    }

    return [...byAgent.values()];
  };

  return {
    compute,
    claimTurnSlot(agentType: string) {
      inFlightByAgent.set(agentType, (inFlightByAgent.get(agentType) ?? 0) + 1);
    },
    releaseTurnSlot(agentType: string) {
      const prev = inFlightByAgent.get(agentType) ?? 0;
      if (prev <= 1) inFlightByAgent.delete(agentType);
      else inFlightByAgent.set(agentType, prev - 1);
    },
  };
}

export async function initNodeTransportAdapter(input: {
  opts: NodeDaemonOptions;
  env: NodeJS.ProcessEnv;
  mode: NodeCliMode;
  nodeId: string;
  url: string;
  privateKeyPem: string | undefined;
  shouldAutoBootstrap: boolean;
  emit: (obj: Record<string, unknown>) => void;
  onRuntimeStateChange: (reason: string) => void;
}) {
  const { opts, env, mode, url, shouldAutoBootstrap, emit, onRuntimeStateChange } = input;
  let effectiveNodeId = input.nodeId;
  let effectivePrivateKeyPem = input.privateKeyPem;
  let hostExecutor: HostTurnExecutor | undefined;
  let transportAdapter: TurnTransportAdapter;
  let remoteWorkspaceManager: RemoteCasWorkspaceManager | undefined;
  let remoteCasBlobStore: LocalCasBlobStore | undefined;
  let remoteCasBlobGcOpts: { ttlMs?: number; maxTotalBytes?: number } | undefined;

  const bootstrapIdentity = async (paths: ReturnType<typeof resolveLocalPaths>): Promise<void> => {
    const id = await bootstrapLocalNodeIdentity({
      nodeId: effectiveNodeId,
      dataDir: paths.dataDir,
      socketPath: paths.socketPath,
      timeoutMs: opts.connectTimeoutMs ?? 5_000,
      env,
      emit,
    });
    effectiveNodeId = id.nodeId;
    effectivePrivateKeyPem = id.privateKeyPem;
  };

  if (opts.transportAdapter) {
    transportAdapter = opts.transportAdapter;
    hostExecutor = opts.transportAdapter.hostExecutor;
    if (shouldAutoBootstrap) {
      try {
        await bootstrapIdentity(resolveLocalPaths(opts, env));
      } catch (err) {
        await transportAdapter.close();
        throw err;
      }
    }
  } else if (mode === 'local') {
    const paths = resolveLocalPaths(opts, env);
    if (shouldAutoBootstrap) {
      await bootstrapIdentity(paths);
    }
    hostExecutor = await createHostTurnExecutor({
      dbPath: paths.dbPath,
      tracesDir: paths.tracesDir,
      socketPath: paths.socketPath,
      workerId: effectiveNodeId,
      eventPrefix: 'node',
      mode: env.LEAF_MODE || 'server',
      policyFilePath: opts.policyFilePath,
      provider: opts.provider,
      runtimeRegistry: opts.runtimeRegistry,
      runTurn: opts.runTurn,
      emit,
      onRuntimeStateChange: (ev) => {
        onRuntimeStateChange(`runtime_registry:${ev.kind}`);
      },
      env,
    });
    const connectAttempts =
      opts.connectTimeoutMs !== undefined
        ? Math.min(50, Math.max(1, Math.ceil(opts.connectTimeoutMs / 50)))
        : 50;
    try {
      await hostExecutor.connect(connectAttempts, 50);
    } catch (err) {
      await hostExecutor.close();
      throw err;
    }
    transportAdapter = new LocalFsTurnTransportAdapter(hostExecutor, effectiveNodeId, {
      env,
      ...(opts.worktreeLeaseTtlMs !== undefined ? { worktreeLeaseTtlMs: opts.worktreeLeaseTtlMs } : {}),
      ...(opts.worktreeLeaseHeartbeatMs !== undefined
        ? { worktreeLeaseHeartbeatMs: opts.worktreeLeaseHeartbeatMs }
        : {}),
    });
  } else {
    const dataDir = opts.dataDir?.trim() || env.LEAF_DATA_DIR?.trim() || resolveDefaultLocalDataDir({ env });
    const envTtlMs = env.LEAF_REMOTE_WORKSPACE_TTL_MS ? Number.parseInt(env.LEAF_REMOTE_WORKSPACE_TTL_MS, 10) : NaN;
    const effectiveTtlMs =
      opts.remoteWorkspaceTtlMs !== undefined
        ? opts.remoteWorkspaceTtlMs
        : Number.isFinite(envTtlMs) && envTtlMs > 0
          ? envTtlMs
          : undefined;
    remoteWorkspaceManager = new RemoteCasWorkspaceManager(
      dataDir,
      effectiveTtlMs !== undefined ? { ttlMs: effectiveTtlMs } : undefined,
    );
    try { remoteWorkspaceManager.sweepExpired(Date.now()); } catch { /* best-effort startup GC */ }
    try { remoteWorkspaceManager.sweepOrphanTurnDirs(Date.now()); } catch { /* best-effort startup turn staging GC */ }
    const remoteSync =
      opts.remoteBlobSync ?? deriveCasHttpSync(url, effectiveNodeId, effectivePrivateKeyPem, opts.token);
    const blobStore = new LocalCasBlobStore({
      rootDir: path.join(dataDir, 'cas-blobs'),
      ...(remoteSync ? { remoteSync } : {}),
    });
    const envCasTtlMs = env.LEAF_REMOTE_CAS_TTL_MS ? Number.parseInt(env.LEAF_REMOTE_CAS_TTL_MS, 10) : NaN;
    const effectiveCasTtlMs =
      opts.remoteCasBlobTtlMs !== undefined
        ? opts.remoteCasBlobTtlMs
        : Number.isFinite(envCasTtlMs) && envCasTtlMs > 0
          ? envCasTtlMs
          : undefined;
    const envCasMaxBytes = env.LEAF_REMOTE_CAS_MAX_BYTES ? Number.parseInt(env.LEAF_REMOTE_CAS_MAX_BYTES, 10) : NaN;
    const effectiveCasMaxBytes =
      opts.remoteCasBlobMaxBytes !== undefined
        ? opts.remoteCasBlobMaxBytes
        : Number.isFinite(envCasMaxBytes) && envCasMaxBytes > 0
          ? envCasMaxBytes
          : undefined;
    remoteCasBlobStore = blobStore;
    remoteCasBlobGcOpts = {
      ...(effectiveCasTtlMs !== undefined ? { ttlMs: effectiveCasTtlMs } : {}),
      ...(effectiveCasMaxBytes !== undefined ? { maxTotalBytes: effectiveCasMaxBytes } : {}),
    };
    try {
      blobStore.sweepGc({ now: Date.now(), ...remoteCasBlobGcOpts });
    } catch { /* best-effort startup CAS blob GC */ }
    const executeRemoteTurn =
      opts.executeRemoteTurn ??
      createDefaultRemoteCasTurnExecutor({
        nodeId: effectiveNodeId,
        dataDir,
        workspaceManager: remoteWorkspaceManager,
        env,
        ...(opts.platform !== undefined ? { platform: opts.platform } : {}),
        ...(opts.arch !== undefined ? { arch: opts.arch } : {}),
        ...(opts.capabilitiesConfigPath !== undefined
          ? { capabilitiesConfigPath: opts.capabilitiesConfigPath }
          : {}),
        ...(opts.remoteTurnTimeoutMs !== undefined ? { timeoutMs: opts.remoteTurnTimeoutMs } : {}),
        ...(opts.remoteTurnRuntimeDrivers ? { runtimeDrivers: opts.remoteTurnRuntimeDrivers } : {}),
        ...(opts.remoteTurnCommandProbe ? { runCommand: opts.remoteTurnCommandProbe } : {}),
        ...(opts.remoteTurnFetch ? { fetchFn: opts.remoteTurnFetch } : {}),
      });
    transportAdapter = new RemoteCasTurnTransportAdapter({
      blobStore,
      remoteSync,
      nodeId: effectiveNodeId,
      executeRemoteTurn,
    });
  }

  return {
    nodeId: effectiveNodeId,
    privateKeyPem: effectivePrivateKeyPem,
    hostExecutor,
    transportAdapter,
    remoteWorkspaceManager,
    remoteCasBlobStore,
    remoteCasBlobGcOpts,
  };
}

export async function runNodeTurnLifecycle(input: {
  nodeId: string;
  turn: Parameters<TurnTransportAdapter['prepareTurn']>[0];
  signal: AbortSignal;
  client: NodeWssClient;
  transportAdapter: TurnTransportAdapter;
  runtimesTracker: DynamicRuntimesTracker;
  hb: CoalescedHeartbeatScheduler;
  emit: (obj: Record<string, unknown>) => void;
}): Promise<TurnExecutionOutcome> {
  const { nodeId, turn, signal, client, transportAdapter, runtimesTracker, hb, emit } = input;
  try {
    emit({
      event: 'node.turn.start', ts: Date.now(), nodeId, turnId: turn.turnId,
      leaseEpoch: turn.leaseEpoch, agentType: turn.agentType,
      ...(turn.actorId ? { actorId: turn.actorId } : {}),
    });
    const prepared = await transportAdapter.prepareTurn(turn, signal);
    let outcome = await transportAdapter.executeTurn(turn, prepared, signal, {
      onProgress: (status, summary, events, telemetry) => {
        client.sendTurnProgress(turn.turnId, turn.leaseEpoch, status, summary, turn.traceparent, events, telemetry);
      },
      isConnected: () => client.isConnected(),
    });
    if (transportAdapter.finalizeTurn) outcome = await transportAdapter.finalizeTurn(turn, outcome);
    emit({
      event: 'node.turn.complete', ts: Date.now(), nodeId, turnId: turn.turnId,
      leaseEpoch: turn.leaseEpoch, outcome: outcome.outcome,
      ...(outcome.error ? { error: redactSecrets(outcome.error) } : {}),
    });
    return outcome;
  } catch (err: unknown) {
    const msg = redactSecrets(err instanceof Error ? err.message : String(err));
    const outcome: TurnExecutionOutcome['outcome'] = signal.aborted ? 'cancelled' : 'error';
    emit({
      event: 'node.turn.error', ts: Date.now(), nodeId, turnId: turn.turnId,
      leaseEpoch: turn.leaseEpoch, outcome, error: msg,
    });
    return { outcome, error: msg };
  } finally {
    runtimesTracker.releaseTurnSlot(turn.agentType);
    hb.scheduleImmediate('turn_finished');
  }
}
