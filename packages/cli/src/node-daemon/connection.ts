import {
  GIT_SYNC_FEATURE,
  NodeWssClient,
  resolveNodeBuildIdentity,
  sanitizeUrlForError,
  type ActiveTurnBlobPins,
} from '../../../node/src/index.ts';
import {
  runNodeTurnLifecycle,
  type CoalescedHeartbeatScheduler,
  type DynamicRuntimesTracker,
} from '../node-daemon-runtime.ts';
import {
  isCredentialRevokedReason,
  StartupAbortedError,
  type DaemonContext,
  type NodeTransport,
} from './lifecycle.ts';
import type { RemoteDiscovery } from './runtime-services.ts';

const ONLINE_WAKE_PROBE_INTERVAL_MS = 1_000;
const ONLINE_WAKE_DRIFT_MS = 15_000;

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

interface ConnectionOptions {
  initialized: NodeTransport;
  effectiveUrl: string;
  effectiveCapabilities: string[];
  remote: RemoteDiscovery | undefined;
  hb: CoalescedHeartbeatScheduler;
  runtimesTracker: DynamicRuntimesTracker;
  activeTurnBlobs: ActiveTurnBlobPins | undefined;
  lease?: { setOnline(online: boolean): void };
  checkIdentity: () => void;
  identitySignal: AbortSignal;
}

export function createDaemonConnection(context: DaemonContext, options: ConnectionOptions) {
  const { opts, env, placement, transportMode, emit, lifecycle } = context;
  const {
    initialized, effectiveUrl, effectiveCapabilities, remote, hb, runtimesTracker,
    activeTurnBlobs, lease, checkIdentity, identitySignal,
  } = options;
  const {
    nodeId: effectiveNodeId, privateKeyPem: effectivePrivateKeyPem,
    transportAdapter, remoteWorkspaceManager,
  } = initialized;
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
      if (lifecycle.stopped || reason === lastConnectError) return;
      lastConnectError = reason;
      emit({
        event: 'node.connect_error', ts: Date.now(), nodeId: effectiveNodeId, level: 'warn',
        reason, url: sanitizeUrlForError(effectiveUrl),
        message: `Control plane connection failed (${reason}). ${connectErrorHint(reason)} Retrying automatically.`,
      });
    },
    onConnected: (ack) => {
      if (lifecycle.stopped) return;
      // A suspended host can leave a socket half-open until the next heartbeat watchdog
      // tick. Use wall time here since monotonic clocks include sleep on some platforms.
      // Start a fresh baseline per connection so a watchdog reconnect cannot fire twice.
      let lastTick = Date.now();
      clearInterval(onlineWakeProbe);
      onlineWakeProbe = setInterval(() => {
        const now = Date.now();
        const drift = now - lastTick - ONLINE_WAKE_PROBE_INTERVAL_MS;
        lastTick = now;
        if (!lifecycle.stopped && drift >= ONLINE_WAKE_DRIFT_MS && client.isConnected()) {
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
      if (!lifecycle.stopped && isCredentialRevokedReason(reason)) {
        // A replacement can land before the debounced filesystem notification.
        checkIdentity();
        if (identitySignal.aborted) return;
        client.disableReconnect();
        // Initial handshake rejection propagates to the CLI startup error handler.
        lifecycle.exitCode = lifecycle.stopRef ? 1 : 2;
        lifecycle.fatalDisconnectReason = reason;
        emit({
          event: 'node.fatal_disconnect',
          ts: Date.now(),
          nodeId: effectiveNodeId,
          reason,
          exitCode: lifecycle.exitCode,
        });
        if (lifecycle.stopRef) {
          void lifecycle.stopRef(reason);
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
  return {
    client,
    stopWakeProbe: () => clearInterval(onlineWakeProbe),
  };
}

export async function connectToControlPlane(
  { opts, emit, lifecycle }: DaemonContext,
  client: NodeWssClient,
  effectiveNodeId: string,
  effectiveUrl: string,
  startupSignal: AbortSignal,
): Promise<void> {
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
      if (!lifecycle.stopped && !client.isConnected()) {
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
}
