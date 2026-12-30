import { installEscalatingShutdownListener } from '../runner-daemon-helpers.ts';
import { PairedIdentityMissingError } from '../node-daemon-remote.ts';
import type { NodeCliConnectParams, NodeCliMode, NodePlacement, NodeTransportMode } from '../../../node/src/index.ts';
import {
  waitMs,
  type CoalescedHeartbeatScheduler,
  type DynamicRuntimesTracker,
  type initNodeTransportAdapter,
  type NodeDaemonOptions as BaseNodeDaemonOptions,
  type RunningNodeDaemon,
} from '../node-daemon-runtime.ts';
import { DEFAULT_ABORT_GRACE_MS, DEFAULT_DRAIN_GRACE_MS } from '../runner-slot-manager.ts';

export interface NodeDaemonOptions extends BaseNodeDaemonOptions {
  /** Override reported OS platform for `node.hello` (injectable for tests). */
  platform?: NodeJS.Platform;
  /** Override reported CPU architecture for `node.hello`. */
  arch?: string;
  /** Override reported app version for `node.hello` (defaults to env/package.json). */
  appVersion?: string;
  /** Override reported node commit/release SHA for `node.hello` (defaults to env/release path). */
  nodeSha?: string;
  /**
   * When true, startup keeps retrying with exponential backoff instead of exiting after `connectTimeoutMs`
   * if the control plane is not yet reachable (deterministic `credential_revoked` still fails fast).
   * Defaults to `true` unless `connectTimeoutMs` is explicitly provided.
   */
  retryInitialConnect?: boolean;
  /** Optional AbortSignal to cancel initial startup connection wait cleanly (e.g. SIGINT/SIGTERM). */
  startupSignal?: AbortSignal;
  /**
   * Bounded flush window (ms) after active turns drain to allow in-flight `pendingCompletions`
   * (async CAS blob uploads + `turn.complete_ack`) to finish before closing the WebSocket.
   * Overridable via `LEAF_NODE_COMPLETION_FLUSH_MS` (clamped to `[0, 120_000]`).
   */
  completionFlushGraceMs?: number;
  /**
   * Bounded timeout (ms) waiting for an active local Desktop node to drain and release `.wss.lock`
   * during `local_identity_handoff`. Overridable via `LEAF_NODE_HANDOFF_TIMEOUT_MS` (default 35_000ms).
   */
  handoffTimeoutMs?: number;
  /**
   * Optional override (ms) for aborting in-flight worktree-leased turns if WSS stays disconnected
   * past the host disconnect grace window. Defaults to `control.hello_ack.graceDisconnectMs`.
   */
  worktreeDisconnectGraceMs?: number;
}

export class StartupAbortedError extends Error {
  readonly signalReason: string;
  constructor(reason: string) {
    super(`Node daemon startup aborted (${reason})`);
    this.name = 'StartupAbortedError';
    this.signalReason = reason;
  }
}

export type NodeTransport = Awaited<ReturnType<typeof initNodeTransportAdapter>>;

export interface DaemonContext {
  opts: NodeDaemonOptions;
  env: NodeJS.ProcessEnv;
  mode: NodeCliMode;
  placement: NodePlacement;
  transportMode: NodeTransportMode;
  emit: (event: Record<string, unknown>) => void;
  lifecycle: DaemonLifecycle;
}

// Identity changes and handshake failures can arrive before the stop handler is installed.
export class DaemonLifecycle {
  stopped = false;
  exitCode = 0;
  fatalDisconnectReason: string | null = null;
  stopRef: RunningNodeDaemon['stop'] | null = null;
}

export function isCredentialRevokedReason(reason: string): boolean {
  return reason === 'credential_revoked' || reason.startsWith('credential_revoked:');
}

const MAX_COMPLETION_FLUSH_GRACE_MS = 120_000;

export function resolveDrainBudgets(opts: NodeDaemonOptions, env: NodeJS.ProcessEnv) {
  const drainGraceMs = Math.max(0, Math.floor(opts.drainGraceMs ?? DEFAULT_DRAIN_GRACE_MS));
  const abortGraceMs = Math.max(0, Math.floor(opts.abortGraceMs ?? DEFAULT_ABORT_GRACE_MS));
  const envCompletionFlushMs = env.LEAF_NODE_COMPLETION_FLUSH_MS
    ? Number.parseInt(env.LEAF_NODE_COMPLETION_FLUSH_MS, 10)
    : NaN;
  const explicitCompletionFlushMs =
    opts.completionFlushGraceMs !== undefined && Number.isFinite(opts.completionFlushGraceMs)
      ? Math.min(MAX_COMPLETION_FLUSH_GRACE_MS, Math.max(0, Math.floor(opts.completionFlushGraceMs)))
      : Number.isFinite(envCompletionFlushMs) && envCompletionFlushMs >= 0
        ? Math.min(MAX_COMPLETION_FLUSH_GRACE_MS, Math.floor(envCompletionFlushMs))
        : undefined;
  return { drainGraceMs, abortGraceMs, explicitCompletionFlushMs };
}

interface RunningSession {
  initialized: NodeTransport;
  hb: CoalescedHeartbeatScheduler;
  runtimesTracker: DynamicRuntimesTracker;
  runtimeRegistry: RunningNodeDaemon['runtimeRegistry'];
  client: RunningNodeDaemon['client'];
  worktreeGcCoordinator: RunningNodeDaemon['worktreeGcCoordinator'];
  agyHomesGcCoordinator: RunningNodeDaemon['agyHomesGcCoordinator'];
  identitySignal: AbortSignal;
  stopWatchingIdentity: () => void;
  releaseLease: () => void;
  stopBackgroundTasks: () => void;
  budgets: ReturnType<typeof resolveDrainBudgets>;
}

export function startRunningSession(context: DaemonContext, session: RunningSession): RunningNodeDaemon {
  const { mode, transportMode, placement, emit, lifecycle } = context;
  const {
    initialized, hb, runtimesTracker, runtimeRegistry, client, identitySignal,
    worktreeGcCoordinator, agyHomesGcCoordinator, budgets,
  } = session;
  const { nodeId: effectiveNodeId, transportAdapter, hostExecutor } = initialized;
  const { drainGraceMs, abortGraceMs, explicitCompletionFlushMs } = budgets;
  let stopReason: string | null = null;
  emit({
    event: 'node.ready',
    ts: Date.now(),
    nodeId: effectiveNodeId,
    pid: process.pid,
    mode,
    transportMode,
    placement,
    worktreeGcMounted: worktreeGcCoordinator !== null,
    agyHomesGcMounted: agyHomesGcCoordinator !== null,
    runtimes: runtimesTracker.compute(),
  });

  let resolveDone!: () => void;
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });

  let stopPromise: Promise<void> | null = null;
  let escalateAbortRequested = false;

  const stop = async (reason = 'SIGTERM'): Promise<void> => {
    if (stopPromise) {
      // Second signal escalates immediately from draining to abort.
      escalateAbortRequested = true;
      return stopPromise;
    }
    stopPromise = (async () => {
      lifecycle.stopped = true;
      session.stopWatchingIdentity();
      stopReason = reason;
      client.disableReconnect();
      session.stopBackgroundTasks();

      const drainReason = reason.trim() || 'SIGTERM';
      const isCredentialRevoked = isCredentialRevokedReason(drainReason);
      if (isCredentialRevoked && lifecycle.exitCode === 0) {
        lifecycle.exitCode = 1;
      }
      emit({
        event: 'node.draining',
        ts: Date.now(),
        nodeId: effectiveNodeId,
        reason: drainReason,
        inFlightTurns: client.getActiveTurnCount(),
        drainGraceMs,
      });

      const drainNotice = /^(SIGTERM|SIGINT)$/i.test(drainReason) ? hostExecutor?.beginDrain() : undefined;
      const drainSend = client.sendHeartbeatNow('draining', drainReason, Math.min(2_000, Math.max(200, drainGraceMs)));
      hb.syncSignature();
      await drainSend.catch(() => false);

      const drainStartedAt = Date.now();
      if (!isCredentialRevoked && !identitySignal.aborted) {
        const drainDeadline = drainStartedAt + drainGraceMs;
        while (client.getActiveTurnCount() > 0 && !escalateAbortRequested && Date.now() < drainDeadline) {
          await waitMs(25);
        }
      }

      let abortedTurns: string[] = [];
      if (client.getActiveTurnCount() > 0) {
        abortedTurns = client.abortActiveTurns(`node_${drainReason.toLowerCase()}`);
        emit({
          event: 'node.aborting',
          ts: Date.now(),
          nodeId: effectiveNodeId,
          reason: drainReason,
          abortedTurns,
          abortGraceMs,
        });
        const abortDeadline = Date.now() + abortGraceMs;
        while (client.getActiveTurnCount() > 0 && Date.now() < abortDeadline) {
          await waitMs(25);
        }
      }

      // Bounded flush window for pendingCompletions (async CAS blob uploads + turn.complete_ack)
      // while socket is still open; breaks immediately on second signal or disconnect.
      if (!isCredentialRevoked && !identitySignal.aborted && !escalateAbortRequested) {
        const remainingDrainMs = Math.max(0, drainStartedAt + drainGraceMs - Date.now());
        const defaultFlushFloorMs = Math.min(
          MAX_COMPLETION_FLUSH_GRACE_MS,
          Math.max(1_000, Math.min(drainGraceMs, 30_000)),
        );
        const completionFlushMs =
          explicitCompletionFlushMs ??
          Math.min(MAX_COMPLETION_FLUSH_GRACE_MS, Math.max(remainingDrainMs, defaultFlushFloorMs));
        const ackDeadline = Date.now() + completionFlushMs;
        while (
          client.isConnected() &&
          client.getPendingCompletionCount() > 0 &&
          !escalateAbortRequested &&
          Date.now() < ackDeadline
        ) {
          await waitMs(20);
        }
      }

      await client.close('node_shutdown');
      session.releaseLease();
      await Promise.race([
        Promise.allSettled([
          worktreeGcCoordinator?.whenIdle(),
          agyHomesGcCoordinator?.whenIdle(),
        ]),
        waitMs(2_000),
      ]);
      await drainNotice;
      await transportAdapter.close();
      emit({
        event: 'node.stopped',
        ts: Date.now(),
        nodeId: effectiveNodeId,
        pid: process.pid,
        abortedTurns,
        exitCode: lifecycle.exitCode,
      });
      resolveDone();
    })();
    return stopPromise;
  };

  lifecycle.stopRef = stop;
  if (lifecycle.fatalDisconnectReason) {
    void stop(lifecycle.fatalDisconnectReason);
  }

  return {
    nodeId: effectiveNodeId,
    mode,
    transportMode,
    client,
    runtimeRegistry,
    transportAdapter,
    worktreeGcCoordinator,
    agyHomesGcCoordinator,
    done,
    get stopReason() {
      return stopReason;
    },
    get exitCode() {
      return lifecycle.exitCode;
    },
    getRuntimes: runtimesTracker.compute,
    triggerHeartbeat: (status, drainReason) => {
      const sendPromise = client.sendHeartbeatNow(status, drainReason);
      hb.syncSignature();
      return sendPromise;
    },
    stop,
  };
}

export async function runConnectLoop(
  params: NodeCliConnectParams,
  env: NodeJS.ProcessEnv,
  startNodeDaemon: (opts: NodeDaemonOptions) => Promise<RunningNodeDaemon>,
): Promise<number> {
  if (params.mode === 'local') {
    const hasDb = Boolean(params.stateDbPath || env.LEAF_STATE_DB?.trim() || params.dataDir || env.LEAF_DATA_DIR?.trim());
    if (!hasDb && env.LEAF_MODE === 'server') {
      process.stderr.write(
        `${JSON.stringify({
          event: 'node.error',
          ts: Date.now(),
          nodeId: params.nodeId,
          error: 'local server mode requires LEAF_STATE_DB/LEAF_DATA_DIR or --state-db/--data-dir',
        })}\n`,
      );
      return 2;
    }
  }

  const startupAbort = new AbortController();
  let running: RunningNodeDaemon | null = null;
  let shutdownSignal: string | null = null;
  const uninstallShutdown = installEscalatingShutdownListener((sig) => {
    shutdownSignal = sig;
    if (running) {
      void running.stop(sig);
    } else {
      startupAbort.abort(sig);
    }
  });
  const keepalive = setInterval(() => {}, 60_000);
  const options: NodeDaemonOptions = {
    // Re-read file-backed credentials on every start. Only explicit CLI/env
    // targets remain pinned when a new pairing changes the host or node ID.
    nodeId: !params.identityPath || params.explicitNodeId ? params.nodeId : undefined,
    url: !params.identityPath || params.explicitUrl ? params.url : undefined,
    token: params.token,
    privateKeyPem: params.identityPath ? undefined : params.privateKeyPem,
    identityPath: params.identityPath,
    mode: params.mode,
    placement: params.placement,
    runtimes: params.runtimes,
    explicitAgents: params.explicitAgents,
    ...(params.capabilities !== undefined ? { capabilities: params.capabilities } : {}),
    dataDir: params.dataDir,
    dbPath: params.stateDbPath,
    tracesDir: params.tracesDir,
    socketPath: params.socketPath,
    policyFilePath: params.policyFilePath,
    drainGraceMs: params.drainGraceMs,
    retryInitialConnect: true,
    startupSignal: startupAbort.signal,
    emitLogs: true,
    env,
  };
  try {
    for (;;) {
      try {
        running = await startNodeDaemon(options);
      } catch (err) {
        // The CLI already read a valid pairing. It can disappear while the
        // runtime loads or the previous connection is shutting down.
        if (err instanceof PairedIdentityMissingError && params.identityPath && params.privateKeyPem) return 0;
        if (!(err instanceof StartupAbortedError)) throw err;
        if (!shutdownSignal && err.signalReason === 'identity_rotated') continue;
        return 0;
      }
      if (shutdownSignal) void running.stop(shutdownSignal);
      await running.done;
      if (shutdownSignal || running.stopReason !== 'identity_rotated') return running.exitCode;
      running = null;
    }
  } finally {
    clearInterval(keepalive);
    uninstallShutdown();
  }
}
