// Execution Node WSS runtime daemon (`leaf node connect`).
// Shares HostTurnExecutor with `runner-daemon.ts`, reports dynamic RuntimeRegistry capabilities
// with <50ms shift/429/403/drain heartbeat push, and exposes pluggable TurnTransportAdapter
// for both `--mode local` (local-fs) and `--mode remote-cas` (Mac/Linux Desktop workers).

import { createHash } from 'node:crypto';
import { lutimesSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import {
  ActiveTurnBlobPins,
  GIT_SYNC_FEATURE,
  IdentityFileWatcher,
  identityFingerprint,
  loadRemoteNodeIdentity,
  NodeWssClient,
  SAFE_LEAF_NODE_ID_RE,
  resolveNodeBuildIdentity,
  resolveRemoteNodeIdentityPath,
  sanitizeUrlForError,
  createDefaultRuntimeDriverRegistry, platformTag, remoteRuntimeId,
  mergeAdvertisedCapabilities,
  sanitizePlatformCapabilities,
  type NodeCliConnectParams,
  type NodeCliMode,
  type NodePlacement,
  type NodeTransportMode,
  type RuntimeCapability,
} from '../../node/src/index.ts';
import {
  emitJsonLine,
  shouldNodeOwnAgyHomesGc,
  shouldNodeOwnWorktreeGc,
  startAgyHomesGcCoordinator,
  startWorktreeGcCoordinator,
  type AgyHomesGcCoordinatorHandle,
  type WorktreeGcCoordinatorHandle,
} from '../../runner/src/index.ts';
import { discoverRemoteTurnCapabilities } from './remote-turn-capabilities.ts';
import {
  PairedIdentityMissingError,
  attachDaemonCapabilitiesHotSync,
  filterCapabilitiesByLiveRemoteDrivers,
  resolveRemoteDaemonIdentity,
} from './node-daemon-remote.ts';
import {
  computeCapabilitiesSignature,
  createDynamicRuntimesTracker,
  createHeartbeatScheduler,
  initNodeTransportAdapter,
  resolveLocalPaths,
  runNodeTurnLifecycle,
  waitMs,
  type NodeDaemonOptions as BaseNodeDaemonOptions,
  type RunningNodeDaemon,
} from './node-daemon-runtime.ts';
import {
  LocalFsTurnTransportAdapter,
  RemoteCasTurnTransportAdapter,
  type RemoteCasTurnTransportOptions,
  type TurnTransportAdapter,
  type TurnTransportPrepareResult,
} from './node-transport-adapters.ts';
import {
  DEFAULT_REMOTE_TURN_TIMEOUT_MS,
  createDefaultRemoteCasTurnExecutor,
  type RemoteCasTurnExecutorOptions,
} from './remote-cas-turn-executor.ts';
import { installEscalatingShutdownListener } from './runner-daemon-helpers.ts';
import { createRemoteApiRuntimeDriver } from './remote-api-runtime-driver.ts';
import { DEFAULT_ABORT_GRACE_MS, DEFAULT_DRAIN_GRACE_MS } from './runner-slot-manager.ts';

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

class StartupAbortedError extends Error {
  readonly signalReason: string;
  constructor(reason: string) {
    super(`Node daemon startup aborted (${reason})`);
    this.name = 'StartupAbortedError';
    this.signalReason = reason;
  }
}

export {
  DEFAULT_REMOTE_TURN_TIMEOUT_MS,
  LocalFsTurnTransportAdapter,
  RemoteCasTurnTransportAdapter,
  createDefaultRemoteCasTurnExecutor,
  resolveLocalPaths,
  type RemoteCasTurnExecutorOptions,
  type RemoteCasTurnTransportOptions,
  type RunningNodeDaemon,
  type TurnTransportAdapter,
  type TurnTransportPrepareResult,
};
export {
  RemoteCasWorkspaceManager,
  computeRemoteWorkspaceKey,
} from './remote-cas-workspace-manager.ts';

const DEFAULT_HANDOFF_WAIT_TIMEOUT_MS = 35_000;
const MAX_HANDOFF_WAIT_TIMEOUT_MS = 180_000;
const ONLINE_WAKE_PROBE_INTERVAL_MS = 1_000;
const ONLINE_WAKE_DRIFT_MS = 15_000;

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

function isCredentialRevokedReason(reason: string): boolean {
  return reason === 'credential_revoked' || reason.startsWith('credential_revoked:');
}

function connectErrorHint(reason: string): string {
  if (reason === 'proxy_auth_required') {
    return 'Check HTTP_PROXY/HTTPS_PROXY/ALL_PROXY credentials (proxy authentication required).';
  }
  if (reason.startsWith('proxy_')) {
    return 'Check HTTP_PROXY/HTTPS_PROXY/ALL_PROXY/NO_PROXY settings and proxy reachability.';
  }
  if (reason === 'ECONNREFUSED') return 'Check that the gateway is listening on the configured port.';
  if (reason === 'ENOTFOUND' || reason === 'EAI_AGAIN') return 'Check the gateway hostname and DNS settings.';
  if (reason === 'EPROTO') return 'Check that the gateway port supports TLS and the URL uses the correct scheme.';
  if (/TLS|SSL|CERT|ISSUER|SELF_SIGNED/.test(reason)) return 'Check the TLS certificate, trust chain and gateway hostname.';
  if (reason.startsWith('http_') || reason === 'handshake_invalid') {
    return 'Check the gateway address and WebSocket upgrade settings on the reverse proxy.';
  }
  if (reason === 'auth_header_error') return 'Check the node credentials.';
  return 'Check the gateway address and network connectivity.';
}

/**
 * Embeddable Execution Node daemon connecting outbound to Control Plane `/ws/node`.
 */
export async function startNodeDaemon(opts: NodeDaemonOptions): Promise<RunningNodeDaemon> {
  const env = opts.env ?? process.env;
  const mode: NodeCliMode = opts.mode ?? 'local';
  const transportMode: NodeTransportMode = mode === 'remote-cas' ? 'remote-cas' : 'local-fs';
  const placement: NodePlacement = opts.placement ?? (mode === 'remote-cas' ? 'desktop' : 'server');
  const drainGraceMs = Math.max(0, Math.floor(opts.drainGraceMs ?? DEFAULT_DRAIN_GRACE_MS));
  const abortGraceMs = Math.max(0, Math.floor(opts.abortGraceMs ?? DEFAULT_ABORT_GRACE_MS));
  const MAX_COMPLETION_FLUSH_GRACE_MS = 120_000;
  const envCompletionFlushMs = env.LEAF_NODE_COMPLETION_FLUSH_MS
    ? Number.parseInt(env.LEAF_NODE_COMPLETION_FLUSH_MS, 10)
    : NaN;
  const explicitCompletionFlushMs =
    opts.completionFlushGraceMs !== undefined && Number.isFinite(opts.completionFlushGraceMs)
      ? Math.min(MAX_COMPLETION_FLUSH_GRACE_MS, Math.max(0, Math.floor(opts.completionFlushGraceMs)))
      : Number.isFinite(envCompletionFlushMs) && envCompletionFlushMs >= 0
        ? Math.min(MAX_COMPLETION_FLUSH_GRACE_MS, Math.floor(envCompletionFlushMs))
        : undefined;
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
  let stopReason: string | null = null;
  let stopped = false;
  let exitCode = 0;
  let fatalDisconnectReason: string | null = null;
  let stopRef: ((reason?: string) => Promise<void>) | null = null;
  // Ignore metadata-only rewrites. Invalid replacements must also retire the old
  // credential. The next startup will run the normal strict validation and fail closed.
  const checkIdentity = () => {
    if (!identityPath || stopped || identityAbort.signal.aborted) return;
    let reason = 'identity_rotated';
    try {
      const next = loadRemoteNodeIdentity({ identityPath, env });
      if (!next) reason = 'identity_removed';
      else if (identityFingerprint(next) === resolvedRemote.pairedFingerprint) return;
    } catch { /* Revalidate after releasing the old lease. */ }
    identityAbort.abort(reason);
    if (stopRef) void stopRef(reason);
  };
  const startupSignal = opts.startupSignal
    ? AbortSignal.any([opts.startupSignal, identityAbort.signal])
    : identityAbort.signal;
  const effectivePlatform: NodeJS.Platform = opts.platform ?? process.platform;
  const effectiveArch: string = opts.arch ?? process.arch;
  const sanitizedExplicitCaps = opts.capabilities
    ? sanitizePlatformCapabilities(opts.capabilities, {
        platform: effectivePlatform,
        arch: effectiveArch,
      })
    : undefined;
  const hostTag = platformTag(effectivePlatform, effectiveArch);
  const rawEffectiveCapabilities = mergeAdvertisedCapabilities(
    sanitizedExplicitCaps ?? [],
    hostTag ? [hostTag] : [],
  );
  // Pin advertisement and execution to the same file, including after deletion.
  const remoteDir = opts.dataDir?.trim() || env.LEAF_DATA_DIR?.trim();
  const capabilitiesConfigPath = opts.capabilitiesConfigPath ?? (mode === 'remote-cas'
    ? env.LEAF_NODE_CAPABILITIES_PATH?.trim() || (remoteDir ? path.resolve(remoteDir, 'node-capabilities.json') : undefined)
    : undefined);
  // A metered provider must be explicitly offered by the operator. Never
  // turn ambient provider credentials into an auto-discovered API slot.
  const offersApi = opts.runtimes?.some(rt => remoteRuntimeId(rt.agentType) === 'api');
  const remoteTurnRuntimeDrivers = mode === 'remote-cas' && !opts.executeRemoteTurn && !opts.transportAdapter
    ? opts.remoteTurnRuntimeDrivers ?? createDefaultRuntimeDriverRegistry()
    : undefined;
  if (offersApi && remoteTurnRuntimeDrivers && !opts.remoteTurnRuntimeDrivers) {
    remoteTurnRuntimeDrivers.register(createRemoteApiRuntimeDriver(
      remoteDir ? { ...env, LEAF_DATA_DIR: remoteDir } : env,
    ));
  }
  // Probe installed CLI drivers BEFORE claiming the local Desktop identity lock so Desktop stays
  // online during read-only discovery and the Desktop->CLI WSS handoff gap stays sub-second.
  let remote: Awaited<ReturnType<typeof discoverRemoteTurnCapabilities>> | undefined;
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
    stopped = true;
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
    stopped = true;
    identityWatcher?.stop();
    lease?.close();
    if (identityAbort.signal.aborted) throw new StartupAbortedError(identityAbort.signal.reason);
    throw err;
  }
  const effectiveNodeId = initialized.nodeId;
  const effectivePrivateKeyPem = initialized.privateKeyPem;
  const hostExecutor = initialized.hostExecutor;
  const transportAdapter = initialized.transportAdapter;
  const remoteWorkspaceManager = initialized.remoteWorkspaceManager;
  const remoteCasBlobStore = initialized.remoteCasBlobStore;
  const remoteCasBlobGcOpts = initialized.remoteCasBlobGcOpts;
  const envRemoteGcIntervalMs = env.LEAF_REMOTE_WORKSPACE_GC_INTERVAL_MS
    ? Number.parseInt(env.LEAF_REMOTE_WORKSPACE_GC_INTERVAL_MS, 10)
    : NaN;
  const remoteWorkspaceGcIntervalMs =
    opts.remoteWorkspaceGcIntervalMs !== undefined
      ? Math.max(0, Math.floor(opts.remoteWorkspaceGcIntervalMs))
      : Number.isFinite(envRemoteGcIntervalMs) && envRemoteGcIntervalMs >= 0
        ? Math.floor(envRemoteGcIntervalMs)
        : 10 * 60_000;
  let remoteWorkspaceGcTimer: ReturnType<typeof setInterval> | undefined;
  if (remoteWorkspaceManager && remoteWorkspaceGcIntervalMs > 0) {
    remoteWorkspaceGcTimer = setInterval(() => {
      if (stopped) return;
      try {
        const gcNow = Date.now();
        remoteWorkspaceManager.sweepExpired(gcNow);
        remoteWorkspaceManager.sweepOrphanTurnDirs(gcNow);
      } catch { /* best-effort periodic TTL GC */ }
    }, remoteWorkspaceGcIntervalMs);
    remoteWorkspaceGcTimer.unref?.();
  }
  const envRemoteCasGcIntervalMs = env.LEAF_REMOTE_CAS_GC_INTERVAL_MS
    ? Number.parseInt(env.LEAF_REMOTE_CAS_GC_INTERVAL_MS, 10)
    : NaN;
  const remoteCasBlobGcIntervalMs =
    opts.remoteCasBlobGcIntervalMs !== undefined
      ? Math.max(0, Math.floor(opts.remoteCasBlobGcIntervalMs))
      : Number.isFinite(envRemoteCasGcIntervalMs) && envRemoteCasGcIntervalMs >= 0
        ? Math.floor(envRemoteCasGcIntervalMs)
        : 10 * 60_000;
  const activeTurnBlobs = remoteCasBlobStore && remoteCasBlobGcIntervalMs > 0 ? new ActiveTurnBlobPins() : undefined;
  let remoteCasBlobGcTimer: ReturnType<typeof setInterval> | undefined;
  if (remoteCasBlobStore && activeTurnBlobs) {
    remoteCasBlobGcTimer = setInterval(() => {
      if (stopped) return;
      try {
        remoteCasBlobStore.sweepGc({
          now: Date.now(),
          ...remoteCasBlobGcOpts,
          protectedSha256: activeTurnBlobs.collectProtectedSha256(remoteCasBlobStore),
        });
      } catch { /* best-effort periodic CAS blob GC */ }
    }, remoteCasBlobGcIntervalMs);
    remoteCasBlobGcTimer.unref?.();
  }
  hb.setNodeId(effectiveNodeId);

  const runtimeRegistry = opts.runtimeRegistry ?? hostExecutor?.runtimeRegistry;
  let unsubscribeExternalRegistry: (() => void) | undefined;
  if (runtimeRegistry && !hostExecutor) {
    unsubscribeExternalRegistry = runtimeRegistry.onStateChange((ev) => {
      hb.scheduleImmediate(`runtime_registry:${ev.kind}`);
    });
  }

  const clearRemoteGcTimers = (): void => {
    if (remoteWorkspaceGcTimer) {
      clearInterval(remoteWorkspaceGcTimer);
      remoteWorkspaceGcTimer = undefined;
    }
    if (remoteCasBlobGcTimer) {
      clearInterval(remoteCasBlobGcTimer);
      remoteCasBlobGcTimer = undefined;
    }
  };

  if (effectivePrivateKeyPem && !SAFE_LEAF_NODE_ID_RE.test(effectiveNodeId)) {
    stopped = true;
    identityWatcher?.stop();
    clearRemoteGcTimers();
    unsubscribeExternalRegistry?.();
    lease?.close();
    await transportAdapter.close();
    throw new Error(`Invalid nodeId "${effectiveNodeId}" for LeafSig authentication`);
  }

  const effectiveCapabilities = filterCapabilitiesByLiveRemoteDrivers(
    rawEffectiveCapabilities,
    remote?.drivers,
    remoteTurnRuntimeDrivers,
  );
  if (remote && remote.unavailableDrivers.length > 0) {
    emit({
      event: 'node.runtimes_skipped',
      ts: Date.now(),
      nodeId: effectiveNodeId,
      skipped: remote.unavailableDrivers.map(({ driver, evidence }) => ({
        agentType: driver.id,
        state: evidence?.state ?? 'unavailable',
        ...(evidence?.reasonCode ? { reasonCode: evidence.reasonCode } : {}),
      })),
    });
  }

  const defaultDiscoveredConcurrency =
    opts.runtimes && opts.runtimes.length > 0 && Number.isInteger(opts.runtimes[0]!.maxConcurrency) && opts.runtimes[0]!.maxConcurrency >= 1
      ? opts.runtimes[0]!.maxConcurrency
      : 4;
  const discoveredRuntimes: RuntimeCapability[] | undefined =
    remote && !runtimeRegistry && opts.explicitAgents !== true
      ? remote.drivers.map((driver) => ({
          agentType: driver.id,
          ...(driver.sandboxModes?.length ? { sandboxModes: [...driver.sandboxModes] } : {}),
          maxConcurrency: defaultDiscoveredConcurrency,
          availableConcurrency: defaultDiscoveredConcurrency,
          health: 'healthy' as const,
        }))
      : undefined;
  const runtimesTracker = createDynamicRuntimesTracker({
    runtimeRegistry,
    runtimes: opts.runtimes,
    explicitAgents: opts.explicitAgents,
    ...(discoveredRuntimes !== undefined ? { discoveredRuntimes } : {}),
  });
  hb.setRuntimesGetter(runtimesTracker.compute);

  const nodeIdentity = resolveNodeBuildIdentity(opts, env);

  let onlineWakeProbe: ReturnType<typeof setInterval> | undefined;
  let lastConnectError: string | undefined;
  const client: NodeWssClient = new NodeWssClient({
    nodeId: effectiveNodeId,
    url: effectiveUrl,
    ...(opts.platform !== undefined ? { os: opts.platform } : {}),
    ...(opts.arch !== undefined ? { arch: opts.arch } : {}),
    ...(nodeIdentity.appVersion !== undefined ? { appVersion: nodeIdentity.appVersion } : {}),
    ...(nodeIdentity.nodeSha !== undefined ? { nodeSha: nodeIdentity.nodeSha } : {}),
    ...(opts.token ? { authToken: opts.token } : {}),
    ...(effectivePrivateKeyPem ? { privateKeyPem: effectivePrivateKeyPem } : {}),
    placement,
    transportMode,
    features: [
      ...(remote?.features ?? (transportMode === 'remote-cas' && !opts.executeRemoteTurn ? [GIT_SYNC_FEATURE] : [])),
    ],
    capabilities: effectiveCapabilities,
    ...(opts.reconnectBaseMs !== undefined ? { reconnectBaseMs: opts.reconnectBaseMs } : {}),
    ...(opts.reconnectMaxMs !== undefined ? { reconnectMaxMs: opts.reconnectMaxMs } : {}),
    ...(opts.heartbeatIntervalMs !== undefined ? { heartbeatIntervalMs: opts.heartbeatIntervalMs } : {}),
    ...(opts.worktreeDisconnectGraceMs !== undefined ? { worktreeDisconnectGraceMs: opts.worktreeDisconnectGraceMs } : {}),
    getRuntimes: runtimesTracker.compute,
    onConnectError: (reason) => {
      if (stopped || reason === lastConnectError) return;
      lastConnectError = reason;
      emit({
        event: 'node.connect_error', ts: Date.now(), nodeId: effectiveNodeId, level: 'warn',
        reason, url: sanitizeUrlForError(effectiveUrl),
        message: `Control plane connection failed (${reason}). ${connectErrorHint(reason)} Retrying automatically.`,
      });
    },
    onConnected: (ack) => {
      if (stopped) return;
      // A suspended host can leave a socket half-open until the next heartbeat watchdog
      // tick. Use wall time here since monotonic clocks include sleep on some platforms.
      // Start a fresh baseline per connection so a watchdog reconnect cannot fire twice.
      let lastTick = Date.now();
      clearInterval(onlineWakeProbe);
      onlineWakeProbe = setInterval(() => {
        const now = Date.now();
        const drift = now - lastTick - ONLINE_WAKE_PROBE_INTERVAL_MS;
        lastTick = now;
        if (!stopped && drift >= ONLINE_WAKE_DRIFT_MS && client.isConnected()) {
          client.notifySystemWake('clock_jump_sleep');
        }
      }, ONLINE_WAKE_PROBE_INTERVAL_MS);
      onlineWakeProbe.unref?.();
      lastConnectError = undefined;
      lease?.setOnline(true);
      const runtimes = runtimesTracker.compute();
      hb.syncSignature(runtimes);
      emit({
        event: 'node.connected',
        ts: Date.now(),
        nodeId: effectiveNodeId,
        sessionId: ack.sessionId,
        heartbeatIntervalMs: ack.heartbeatIntervalMs,
        graceDisconnectMs: ack.graceDisconnectMs,
        reconciledCount: ack.reconciledLeases.length,
        runtimes,
      });
      opts.onConnected?.(ack);
    },
    onDisconnected: (reason, retryDelayMs) => {
      clearInterval(onlineWakeProbe);
      lastConnectError = undefined;
      lease?.setOnline(false);
      hb.onDisconnected();
      emit({
        event: 'node.disconnected', ts: Date.now(), nodeId: effectiveNodeId, reason,
        ...(reason === 'superseded_by_reconnect' ? {
          level: 'warn',
          message: 'Another connection is using this node ID. Check for duplicate node processes or shared identities.',
          retryDelayMs,
        } : {}),
      });
      opts.onDisconnected?.(reason);
      if (!stopped && isCredentialRevokedReason(reason)) {
        // A replacement can land before the debounced filesystem notification.
        checkIdentity();
        if (identityAbort.signal.aborted) return;
        client.disableReconnect();
        // Initial handshake rejection propagates to the CLI startup error handler.
        exitCode = stopRef ? 1 : 2;
        fatalDisconnectReason = reason;
        emit({
          event: 'node.fatal_disconnect',
          ts: Date.now(),
          nodeId: effectiveNodeId,
          reason,
          exitCode,
        });
        if (stopRef) {
          void stopRef(reason);
        }
      }
    },
    onReconcileDirective: (directive) => {
      emit({
        event: 'node.reconcile',
        ts: Date.now(),
        nodeId: effectiveNodeId,
        turnId: directive.turnId,
        leaseEpoch: directive.leaseEpoch,
        action: directive.action,
        ...(directive.reason ? { reason: directive.reason } : {}),
      });
      opts.onReconcileDirective?.(directive);
    },
    onWorkspaceCleanup: (frame) => {
      const removed = remoteWorkspaceManager?.cleanupWorkspace({
        actorId: frame.actorId,
        ...(frame.issueId ? { issueId: frame.issueId } : {}),
      }) ?? 0;
      emit({
        event: 'node.workspace.cleanup',
        ts: Date.now(),
        nodeId: effectiveNodeId,
        actorId: frame.actorId,
        ...(frame.issueId ? { issueId: frame.issueId } : {}),
        ...(frame.reason ? { reason: frame.reason } : {}),
        removed,
      });
    },
    onTurn: (turn, signal) => {
      // Synchronously claim in-flight slot BEFORE any await so handoff from
      // LeafNodeClient.pendingDispatchCountByAgent has zero double-booking race window.
      runtimesTracker.claimTurnSlot(turn.agentType);
      hb.scheduleImmediate('turn_started');
      const releasePins = activeTurnBlobs?.pin(turn);
      const lifecycle = runNodeTurnLifecycle({
        nodeId: effectiveNodeId,
        turn,
        signal,
        client,
        transportAdapter,
        runtimesTracker,
        hb,
        emit,
      });
      return releasePins ? lifecycle.finally(releasePins) : lifecycle;
    },
  });
  transportAdapter.attachClient?.(client);
  hb.attachClient(client);

  const unsubscribeKernelDisconnect = hostExecutor?.client.onDisconnect((disconnectReason) => {
    if (stopped) return;
    const abortReason = `kernel_uds_disconnected:${disconnectReason}`;
    const abortedTurns = client.abortActiveTurns(abortReason);
    if (abortedTurns.length > 0) {
      emit({
        event: 'node.uds_disconnected',
        ts: Date.now(),
        nodeId: effectiveNodeId,
        pid: process.pid,
        reason: disconnectReason,
        abortedTurns,
      });
    }
  });

  const policyTimer = hostExecutor
    ? setInterval(() => {
        if (stopped) return;
        void hostExecutor
          .refreshPolicy()
          .then((res) => {
            if (res.runtimePolicyReloaded) {
              hb.scheduleImmediate('policy_reloaded');
            }
          })
          .catch(() => {});
      }, policyPollMs)
    : null;
  policyTimer?.unref?.();

  // Detect time-driven shift window transitions or cooldown expiries promptly without waiting 15s.
  const capabilityTimer = setInterval(() => {
    if (stopped || !client.isConnected()) return;
    const runtimes = runtimesTracker.compute();
    const sig = computeCapabilitiesSignature(runtimes);
    if (sig !== hb.getLastSignature()) {
      hb.syncSignature(runtimes);
      hb.scheduleImmediate('capability_shift_changed');
    }
  }, capabilityCheckMs);
  capabilityTimer.unref?.();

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
    const shouldRetryInitialConnect = opts.retryInitialConnect ?? (opts.connectTimeoutMs === undefined);
    const initialConnectTimeoutMs = shouldRetryInitialConnect
      ? Number.POSITIVE_INFINITY
      : (opts.connectTimeoutMs ?? 15_000);
    if (startupSignal.aborted) {
      throw new StartupAbortedError(String(startupSignal.reason ?? 'SIGTERM'));
    }
    let waitingNoticeTimer: ReturnType<typeof setTimeout> | null = null;
    if (shouldRetryInitialConnect) {
      waitingNoticeTimer = setTimeout(() => {
        waitingNoticeTimer = null;
        if (!stopped && !client.isConnected()) {
          emit({
            event: 'node.connect_retrying',
            ts: Date.now(),
            nodeId: effectiveNodeId,
            url: sanitizeUrlForError(effectiveUrl),
            message: 'Control plane still unreachable. Retrying with exponential backoff.',
          });
        }
      }, opts.connectTimeoutMs ?? 15_000);
      waitingNoticeTimer.unref?.();
    }
    let onStartupAbort: (() => void) | undefined;
    try {
      const connectPromise = client.connect(initialConnectTimeoutMs);
      const abortPromise = new Promise<never>((_resolve, reject) => {
        onStartupAbort = () => {
          reject(new StartupAbortedError(String(startupSignal.reason ?? 'SIGTERM')));
          void client.close('startup_aborted');
        };
        startupSignal.addEventListener('abort', onStartupAbort, { once: true });
      });
      await Promise.race([connectPromise, abortPromise]);
    } finally {
      if (waitingNoticeTimer !== null) clearTimeout(waitingNoticeTimer);
      if (onStartupAbort) {
        startupSignal.removeEventListener('abort', onStartupAbort);
      }
    }
  } catch (err) {
    stopped = true;
    identityWatcher?.stop();
    hb.setStopped(true);
    capabilitiesHotSync?.close();
    hb.clear();
    if (policyTimer) clearInterval(policyTimer);
    clearInterval(capabilityTimer);
    clearRemoteGcTimers();
    clearInterval(onlineWakeProbe);
    unsubscribeExternalRegistry?.();
    unsubscribeKernelDisconnect?.();
    await client.close('connect_failed');
    lease?.close();
    await transportAdapter.close();
    // A concurrent handshake rejection may settle connect() before the abort.
    if (identityAbort.signal.aborted) throw new StartupAbortedError(identityAbort.signal.reason);
    throw err;
  }

  const worktreeGcCoordinator: WorktreeGcCoordinatorHandle | null =
    mode === 'local' &&
    hostExecutor?.execdClient &&
    shouldNodeOwnWorktreeGc(effectiveNodeId, env) &&
    opts.worktreeGcIntervalMs !== 0
      ? startWorktreeGcCoordinator({
          client: hostExecutor.client,
          store: hostExecutor.store,
          execdClient: hostExecutor.execdClient,
          dbPath: hostExecutor.dbPath,
          runnerId: effectiveNodeId,
          eventPrefix: 'node',
          env,
          ...(opts.worktreeGcIntervalMs !== undefined ? { intervalMs: opts.worktreeGcIntervalMs } : {}),
          ...(opts.worktreeGcInitialDelayMs !== undefined
            ? { initialDelayMs: opts.worktreeGcInitialDelayMs }
            : {}),
          emit,
        })
      : null;
  const agyHomesGcCoordinator: AgyHomesGcCoordinatorHandle | null =
    mode === 'local' &&
    hostExecutor &&
    shouldNodeOwnAgyHomesGc(effectiveNodeId, env) &&
    opts.agyHomesGcIntervalMs !== 0
      ? startAgyHomesGcCoordinator({
          dbPath: hostExecutor.dbPath,
          runnerId: effectiveNodeId,
          eventPrefix: 'node',
          env,
          ...(opts.agyHomesGcIntervalMs !== undefined ? { intervalMs: opts.agyHomesGcIntervalMs } : {}),
          ...(opts.agyHomesGcInitialDelayMs !== undefined
            ? { initialDelayMs: opts.agyHomesGcInitialDelayMs }
            : {}),
          emit,
        })
      : null;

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
      stopped = true;
      identityWatcher?.stop();
      stopReason = reason;
      client.disableReconnect();
      hb.setStopped(true);
      capabilitiesHotSync?.close();
      hb.clear();
      if (policyTimer) clearInterval(policyTimer);
      clearInterval(capabilityTimer);
      clearRemoteGcTimers();
      clearInterval(onlineWakeProbe);
      worktreeGcCoordinator?.stop();
      agyHomesGcCoordinator?.stop();
      unsubscribeExternalRegistry?.();
      unsubscribeKernelDisconnect?.();

      const drainReason = reason.trim() || 'SIGTERM';
      const isCredentialRevoked = isCredentialRevokedReason(drainReason);
      if (isCredentialRevoked && exitCode === 0) {
        exitCode = 1;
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
      if (!isCredentialRevoked && !identityAbort.signal.aborted) {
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
      if (!isCredentialRevoked && !identityAbort.signal.aborted && !escalateAbortRequested) {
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
      lease?.close();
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
        exitCode,
      });
      resolveDone();
    })();
    return stopPromise;
  };

  stopRef = stop;
  if (fatalDisconnectReason) {
    void stop(fatalDisconnectReason);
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
      return exitCode;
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

/**
 * CLI runtime handler injected into `packages/node/src/cli.ts` via `connectRuntime`.
 */
export async function runNodeDaemon(
  params: NodeCliConnectParams,
  env: NodeJS.ProcessEnv = process.env,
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
