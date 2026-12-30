// Execution Node WSS runtime daemon (`leaf node connect`).
// Shares HostTurnExecutor with `runner-daemon.ts`, reports dynamic RuntimeRegistry capabilities
// with <50ms shift/429/403/drain heartbeat push, and exposes pluggable TurnTransportAdapter
// for both `--mode local` (local-fs) and `--mode remote-cas` (Mac/Linux Desktop workers).

import { createHash } from 'node:crypto';
import { lutimesSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import {
  IdentityFileWatcher,
  identityFingerprint,
  loadRemoteNodeIdentity,
  SAFE_LEAF_NODE_ID_RE,
  resolveRemoteNodeIdentityPath,
  type NodeCliConnectParams,
  type NodeCliMode,
  type NodePlacement,
  type NodeTransportMode,
} from '../../node/src/index.ts';
import { emitJsonLine } from '../../runner/src/index.ts';
import { discoverRemoteTurnCapabilities } from './remote-turn-capabilities.ts';
import {
  attachDaemonCapabilitiesHotSync,
  resolveRemoteDaemonIdentity,
} from './node-daemon-remote.ts';
import {
  createHeartbeatScheduler,
  initNodeTransportAdapter,
  resolveLocalPaths,
  waitMs,
  type RunningNodeDaemon,
} from './node-daemon-runtime.ts';
import { connectToControlPlane, createDaemonConnection } from './node-daemon/connection.ts';
import {
  DaemonLifecycle,
  resolveDrainBudgets,
  runConnectLoop,
  startRunningSession,
  StartupAbortedError,
  type NodeDaemonOptions,
} from './node-daemon/lifecycle.ts';
import {
  prepareCapabilities,
  startLocalGc,
  startRemoteGc,
  trackRuntimes,
  watchRuntimeChanges,
  type RemoteDiscovery,
} from './node-daemon/runtime-services.ts';

export type { NodeDaemonOptions };
export { resolveLocalPaths, type RunningNodeDaemon };
export {
  LocalFsTurnTransportAdapter,
  RemoteCasTurnTransportAdapter,
  type RemoteCasTurnTransportOptions,
  type TurnTransportAdapter,
  type TurnTransportPrepareResult,
} from './node-transport-adapters.ts';
export {
  DEFAULT_REMOTE_TURN_TIMEOUT_MS,
  createDefaultRemoteCasTurnExecutor,
  type RemoteCasTurnExecutorOptions,
} from './remote-cas-turn-executor.ts';
export {
  RemoteCasWorkspaceManager,
  computeRemoteWorkspaceKey,
} from './remote-cas-workspace-manager.ts';

const DEFAULT_HANDOFF_WAIT_TIMEOUT_MS = 35_000;
const MAX_HANDOFF_WAIT_TIMEOUT_MS = 180_000;

// Protocol shared with DesktopIdentityLease. SQLite supplies cross-platform,
// crash-released locks. Never unlink these empty files (that splits the lock).
// Hold CLI priority even across reconnects. The sidecar releases its WSS
// reservation only after draining and closing the old client. EXCLUSIVE on WSS means ACKed.
async function claimPairedIdentity(
  identityPath: string,
  url: string,
  nodeId: string,
  signal: AbortSignal,
  opts?: {
    timeoutMs?: number;
    onWaiting?: () => void;
    onAcquired?: (waitedMs: number) => void;
  },
) {
  if (signal.aborted) throw new StartupAbortedError(String(signal.reason));
  const key = createHash('sha256').update(JSON.stringify([url, nodeId])).digest('hex');
  const prefix = path.join(path.dirname(identityPath), 'node-' + key);
  const priority = new DatabaseSync(prefix + '.cli.lock');
  // SQLite lock transitions alone do not emit directory watch events. Touch
  // the existing inode without opening/closing a second fd (POSIX locks).
  const notifyDesktop = () => {
    const now = new Date();
    try { lutimesSync(prefix + '.cli.lock', now, now); } catch { /* Desktop also polls ownership. */ }
  };
  let socket: DatabaseSync | undefined;
  try {
    try {
      priority.exec('PRAGMA busy_timeout=100; BEGIN EXCLUSIVE');
    } catch (err) {
      if ((err as { errcode?: number }).errcode === 5) {
        throw new Error('A local leaf node connect already owns this paired identity');
      }
      throw err;
    }
    notifyDesktop();
    const reservation = new DatabaseSync(prefix + '.wss.lock');
    socket = reservation;
    const waitTimeoutMs = Math.max(500, Math.floor(opts?.timeoutMs ?? DEFAULT_HANDOFF_WAIT_TIMEOUT_MS));
    const deadline = Date.now() + waitTimeoutMs;
    let waitStartedAt: number | null = null;
    for (;;) {
      if (signal.aborted) throw new StartupAbortedError(String(signal.reason));
      try {
        reservation.exec('BEGIN IMMEDIATE; ROLLBACK');
        break;
      } catch (err) {
        if ((err as { errcode?: number }).errcode !== 5) throw err;
        if (waitStartedAt === null) {
          waitStartedAt = Date.now();
          opts?.onWaiting?.();
        }
        if (Date.now() >= deadline) {
          throw new Error(`Timed out waiting for desktop WSS handoff after ${waitTimeoutMs}ms`);
        }
        await waitMs(25);
      }
    }
    if (waitStartedAt !== null) {
      opts?.onAcquired?.(Math.max(0, Date.now() - waitStartedAt));
    }
    reservation.exec('PRAGMA busy_timeout=100');
    return {
      setOnline(online: boolean) {
        if (online === reservation.isTransaction) return;
        reservation.exec(online ? 'BEGIN EXCLUSIVE' : 'ROLLBACK');
        notifyDesktop();
      },
      close() {
        reservation.close();
        priority.close();
        notifyDesktop();
      },
    };
  } catch (err) {
    socket?.close();
    priority.close();
    notifyDesktop();
    throw err;
  }
}

/**
 * Embeddable Execution Node daemon connecting outbound to Control Plane `/ws/node`.
 */
export async function startNodeDaemon(opts: NodeDaemonOptions): Promise<RunningNodeDaemon> {
  const env = opts.env ?? process.env;
  const mode: NodeCliMode = opts.mode ?? 'local';
  const transportMode: NodeTransportMode = mode === 'remote-cas' ? 'remote-cas' : 'local-fs';
  const placement: NodePlacement = opts.placement ?? (mode === 'remote-cas' ? 'desktop' : 'server');
  const budgets = resolveDrainBudgets(opts, env);
  const envHandoffTimeoutMs = env.LEAF_NODE_HANDOFF_TIMEOUT_MS
    ? Number.parseInt(env.LEAF_NODE_HANDOFF_TIMEOUT_MS, 10)
    : NaN;
  const handoffTimeoutMs =
    opts.handoffTimeoutMs !== undefined && Number.isFinite(opts.handoffTimeoutMs)
      ? Math.min(MAX_HANDOFF_WAIT_TIMEOUT_MS, Math.max(500, Math.floor(opts.handoffTimeoutMs)))
      : Number.isFinite(envHandoffTimeoutMs) && envHandoffTimeoutMs > 0
        ? Math.min(MAX_HANDOFF_WAIT_TIMEOUT_MS, Math.max(500, Math.floor(envHandoffTimeoutMs)))
        : DEFAULT_HANDOFF_WAIT_TIMEOUT_MS;
  const policyPollMs = Math.max(50, Math.floor(opts.policyPollMs ?? 250));
  const capabilityCheckMs = Math.max(50, Math.floor(opts.capabilityCheckMs ?? 1_000));

  const emit = (obj: Record<string, unknown>) => {
    if (opts.onEvent) {
      try {
        opts.onEvent(obj);
      } catch {
        // Isolate observer callback failures
      }
    }
    if (opts.emitLogs !== false) emitJsonLine(obj);
  };

  if (opts.privateKeyPem !== undefined && !opts.privateKeyPem.trim()) {
    throw new Error('NodeDaemonOptions privateKeyPem must not be empty or whitespace-only');
  }
  const resolvedRemote = resolveRemoteDaemonIdentity({
    mode,
    nodeId: opts.nodeId,
    explicitNodeId: opts.explicitNodeId,
    url: opts.url,
    token: opts.token,
    privateKeyPem: opts.privateKeyPem,
    dataDir: opts.dataDir,
    identityPath: opts.identityPath,
    env,
  });
  const effectiveUrl = resolvedRemote.url;
  if (opts.token && resolvedRemote.privateKeyPem) {
    throw new Error('NodeDaemonOptions cannot specify both token and privateKeyPem');
  }
  if (resolvedRemote.privateKeyPem && !SAFE_LEAF_NODE_ID_RE.test(resolvedRemote.nodeId)) {
    throw new Error(`Invalid nodeId "${resolvedRemote.nodeId}" for LeafSig authentication`);
  }

  const isStandaloneCustomAdapter = Boolean(opts.transportAdapter && !opts.transportAdapter.hostExecutor);
  const autoBootstrapEnabled = isStandaloneCustomAdapter
    ? opts.autoBootstrapLocalIdentity === true
    : opts.autoBootstrapLocalIdentity !== false;
  const shouldAutoBootstrap =
    mode === 'local' && !opts.token && !resolvedRemote.privateKeyPem && autoBootstrapEnabled;

  let lease: Awaited<ReturnType<typeof claimPairedIdentity>> | undefined;
  let identityWatcher: IdentityFileWatcher | undefined;
  const identityAbort = new AbortController();
  const identityPath = resolvedRemote.pairedFingerprint
    ? resolveRemoteNodeIdentityPath({ dataDir: opts.dataDir, identityPath: opts.identityPath, env })
    : undefined;
  const lifecycle = new DaemonLifecycle();
  const context = { opts, env, mode, transportMode, placement, emit, lifecycle };
  // Ignore metadata-only rewrites. Invalid replacements must also retire the old
  // credential. The next startup will run the normal strict validation and fail closed.
  const checkIdentity = () => {
    if (!identityPath || lifecycle.stopped || identityAbort.signal.aborted) return;
    let reason = 'identity_rotated';
    try {
      const next = loadRemoteNodeIdentity({ identityPath, env });
      if (!next) reason = 'identity_removed';
      else if (identityFingerprint(next) === resolvedRemote.pairedFingerprint) return;
    } catch { /* Revalidate after releasing the old lease. */ }
    identityAbort.abort(reason);
    if (lifecycle.stopRef) void lifecycle.stopRef(reason);
  };
  const startupSignal = opts.startupSignal
    ? AbortSignal.any([opts.startupSignal, identityAbort.signal])
    : identityAbort.signal;
  const prepared = prepareCapabilities(context);
  const { effectivePlatform, effectiveArch, remoteTurnRuntimeDrivers, offersApi, capabilitiesConfigPath } = prepared;
  // Probe installed CLI drivers BEFORE claiming the local Desktop identity lock so Desktop stays
  // online during read-only discovery and the Desktop->CLI WSS handoff gap stays sub-second.
  let remote: RemoteDiscovery | undefined;
  try {
    if (identityPath) {
      identityWatcher = new IdentityFileWatcher({
        identityPath, platform: process.platform, pollIntervalMs: 200,
        onChange: checkIdentity,
      });
      identityWatcher.start();
      checkIdentity();
    }
    remote = remoteTurnRuntimeDrivers
      ? await discoverRemoteTurnCapabilities(remoteTurnRuntimeDrivers, {
          env,
          platform: effectivePlatform,
          signal: startupSignal,
          runCommand: opts.remoteTurnCommandProbe,
          fetchFn: opts.remoteTurnFetch,
        })
      : undefined;
    if (offersApi && remote && !remote.drivers.some(driver => driver.id === 'api')) {
      throw new Error('Cannot advertise --agent api: configure API provider credentials on this node first.');
    }
    if (identityPath) {
      checkIdentity();
      // Acquire local identity handoff BEFORE startup GC, client construction, or pending-turns scan
      // so an active Desktop Sidecar drains in-flight turns & flushes completions cleanly first.
      lease = await claimPairedIdentity(identityPath, effectiveUrl, resolvedRemote.nodeId, startupSignal, {
        timeoutMs: handoffTimeoutMs,
        onWaiting: () => {
          emit({
            event: 'node.handoff_waiting',
            ts: Date.now(),
            nodeId: resolvedRemote.nodeId,
            timeoutMs: handoffTimeoutMs,
            message: 'Waiting for local Desktop node to finish draining active turns before taking over...',
          });
        },
        onAcquired: (waitedMs) => {
          emit({
            event: 'node.handoff_acquired',
            ts: Date.now(),
            nodeId: resolvedRemote.nodeId,
            waitedMs,
            message: `Local Desktop node drained and handed off identity in ${waitedMs}ms.`,
          });
        },
      });
      checkIdentity();
    }
    if (startupSignal.aborted) {
      throw new StartupAbortedError(String(startupSignal.reason ?? 'SIGTERM'));
    }
  } catch (err) {
    lifecycle.stopped = true;
    identityWatcher?.stop();
    lease?.close();
    if (identityAbort.signal.aborted) throw new StartupAbortedError(identityAbort.signal.reason);
    throw err;
  }
  const hb = createHeartbeatScheduler(resolvedRemote.nodeId, emit);
  let initialized: Awaited<ReturnType<typeof initNodeTransportAdapter>>;
  try {
    initialized = await initNodeTransportAdapter({
      opts: { ...opts, capabilitiesConfigPath, remoteTurnRuntimeDrivers },
      env,
      mode,
      nodeId: resolvedRemote.nodeId,
      url: effectiveUrl,
      privateKeyPem: resolvedRemote.privateKeyPem,
      shouldAutoBootstrap,
      emit,
      onRuntimeStateChange: (reason) => hb.scheduleImmediate(reason),
    });
  } catch (err) {
    lifecycle.stopped = true;
    identityWatcher?.stop();
    lease?.close();
    if (identityAbort.signal.aborted) throw new StartupAbortedError(identityAbort.signal.reason);
    throw err;
  }
  const { nodeId: effectiveNodeId, privateKeyPem: effectivePrivateKeyPem, hostExecutor, transportAdapter } = initialized;
  const { activeTurnBlobs, clearRemoteGcTimers } = startRemoteGc(context, initialized);
  hb.setNodeId(effectiveNodeId);

  const runtimeRegistry = opts.runtimeRegistry ?? hostExecutor?.runtimeRegistry;
  let unsubscribeExternalRegistry: (() => void) | undefined;
  if (runtimeRegistry && !hostExecutor) {
    unsubscribeExternalRegistry = runtimeRegistry.onStateChange((ev) => {
      hb.scheduleImmediate(`runtime_registry:${ev.kind}`);
    });
  }

  if (effectivePrivateKeyPem && !SAFE_LEAF_NODE_ID_RE.test(effectiveNodeId)) {
    lifecycle.stopped = true;
    identityWatcher?.stop();
    clearRemoteGcTimers();
    unsubscribeExternalRegistry?.();
    lease?.close();
    await transportAdapter.close();
    throw new Error(`Invalid nodeId "${effectiveNodeId}" for LeafSig authentication`);
  }

  const { effectiveCapabilities, runtimesTracker } = trackRuntimes(
    context, effectiveNodeId, runtimeRegistry, hb, prepared, remote,
  );
  const { client, stopWakeProbe } = createDaemonConnection(context, {
    initialized, effectiveUrl, effectiveCapabilities, remote, hb, runtimesTracker,
    activeTurnBlobs, lease, checkIdentity, identitySignal: identityAbort.signal,
  });
  const { unsubscribeKernelDisconnect, stopPolling } = watchRuntimeChanges(
    context, initialized, client, hb, runtimesTracker, policyPollMs, capabilityCheckMs,
  );

  let capabilitiesHotSync: ReturnType<typeof attachDaemonCapabilitiesHotSync> = null;
  try {
    if (identityPath) {
      // Discovery and handoff can outlast the original pairing.
      checkIdentity();
    }
    capabilitiesHotSync = attachDaemonCapabilitiesHotSync({
      client,
      nodeId: effectiveNodeId,
      mode,
      placement,
      dataDir: opts.dataDir,
      dbPath: opts.dbPath,
      tracesDir: opts.tracesDir,
      socketPath: opts.socketPath,
      capabilitiesConfigPath,
      explicitCapabilities: effectiveCapabilities,
      remoteDrivers: remote?.drivers,
      remoteDriverRegistry: remoteTurnRuntimeDrivers,
      platform: effectivePlatform,
      arch: effectiveArch,
      env,
      emit,
    });
    await connectToControlPlane(context, client, effectiveNodeId, effectiveUrl, startupSignal);
  } catch (err) {
    lifecycle.stopped = true;
    identityWatcher?.stop();
    hb.setStopped(true);
    capabilitiesHotSync?.close();
    hb.clear();
    stopPolling();
    clearRemoteGcTimers();
    stopWakeProbe();
    unsubscribeExternalRegistry?.();
    unsubscribeKernelDisconnect?.();
    await client.close('connect_failed');
    lease?.close();
    await transportAdapter.close();
    // A concurrent handshake rejection may settle connect() before the abort.
    if (identityAbort.signal.aborted) throw new StartupAbortedError(identityAbort.signal.reason);
    throw err;
  }

  const { worktreeGcCoordinator, agyHomesGcCoordinator } = startLocalGc(context, initialized);
  return startRunningSession(context, {
    initialized, hb, runtimesTracker, runtimeRegistry, client, budgets,
    worktreeGcCoordinator, agyHomesGcCoordinator,
    identitySignal: identityAbort.signal,
    stopWatchingIdentity: () => identityWatcher?.stop(),
    releaseLease: () => lease?.close(),
    stopBackgroundTasks() {
      hb.setStopped(true);
      capabilitiesHotSync?.close();
      hb.clear();
      stopPolling();
      clearRemoteGcTimers();
      stopWakeProbe();
      worktreeGcCoordinator?.stop();
      agyHomesGcCoordinator?.stop();
      unsubscribeExternalRegistry?.();
      unsubscribeKernelDisconnect?.();
    },
  });
}

/**
 * CLI runtime handler injected into `packages/node/src/cli.ts` via `connectRuntime`.
 */
export async function runNodeDaemon(
  params: NodeCliConnectParams,
  env: NodeJS.ProcessEnv = process.env,
): Promise<number> {
  return runConnectLoop(params, env, startNodeDaemon);
}
