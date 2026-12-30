import path from 'node:path';
import {
  ActiveTurnBlobPins,
  createDefaultRuntimeDriverRegistry, platformTag, remoteRuntimeId,
  mergeAdvertisedCapabilities,
  sanitizePlatformCapabilities,
  type RuntimeCapability,
} from '../../../node/src/index.ts';
import {
  shouldNodeOwnAgyHomesGc,
  shouldNodeOwnWorktreeGc,
  startAgyHomesGcCoordinator,
  startWorktreeGcCoordinator,
  type AgyHomesGcCoordinatorHandle,
  type WorktreeGcCoordinatorHandle,
} from '../../../runner/src/index.ts';
import type { NodeWssClient } from '../../../node/src/index.ts';
import { filterCapabilitiesByLiveRemoteDrivers } from '../node-daemon-remote.ts';
import {
  computeCapabilitiesSignature,
  createDynamicRuntimesTracker,
  type CoalescedHeartbeatScheduler,
  type DynamicRuntimesTracker,
} from '../node-daemon-runtime.ts';
import { createRemoteApiRuntimeDriver } from '../remote-api-runtime-driver.ts';
import type { discoverRemoteTurnCapabilities } from '../remote-turn-capabilities.ts';
import type { DaemonContext, NodeDaemonOptions, NodeTransport } from './lifecycle.ts';

export type RemoteDiscovery = Awaited<ReturnType<typeof discoverRemoteTurnCapabilities>>;

export function prepareCapabilities({ opts, env, mode }: DaemonContext) {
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
  return {
    effectivePlatform, effectiveArch, rawEffectiveCapabilities, capabilitiesConfigPath,
    offersApi, remoteTurnRuntimeDrivers,
  };
}

export function trackRuntimes(
  { opts, emit }: DaemonContext,
  effectiveNodeId: string,
  runtimeRegistry: NodeDaemonOptions['runtimeRegistry'],
  hb: CoalescedHeartbeatScheduler,
  prepared: ReturnType<typeof prepareCapabilities>,
  remote: RemoteDiscovery | undefined,
) {
  const { rawEffectiveCapabilities, remoteTurnRuntimeDrivers } = prepared;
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
  return { effectiveCapabilities, runtimesTracker };
}

export function startRemoteGc({ opts, env, lifecycle }: DaemonContext, initialized: NodeTransport) {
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
      if (lifecycle.stopped) return;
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
      if (lifecycle.stopped) return;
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
  return { activeTurnBlobs, clearRemoteGcTimers };
}

export function watchRuntimeChanges(
  { lifecycle, emit }: DaemonContext,
  { hostExecutor, nodeId: effectiveNodeId }: NodeTransport,
  client: NodeWssClient,
  hb: CoalescedHeartbeatScheduler,
  runtimesTracker: DynamicRuntimesTracker,
  policyPollMs: number,
  capabilityCheckMs: number,
) {
  const unsubscribeKernelDisconnect = hostExecutor?.client.onDisconnect((disconnectReason) => {
    if (lifecycle.stopped) return;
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
        if (lifecycle.stopped) return;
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
    if (lifecycle.stopped || !client.isConnected()) return;
    const runtimes = runtimesTracker.compute();
    const sig = computeCapabilitiesSignature(runtimes);
    if (sig !== hb.getLastSignature()) {
      hb.syncSignature(runtimes);
      hb.scheduleImmediate('capability_shift_changed');
    }
  }, capabilityCheckMs);
  capabilityTimer.unref?.();
  return {
    unsubscribeKernelDisconnect,
    stopPolling() {
      if (policyTimer) clearInterval(policyTimer);
      clearInterval(capabilityTimer);
    },
  };
}

export function startLocalGc(
  { opts, env, emit, mode }: DaemonContext,
  { hostExecutor, nodeId: effectiveNodeId }: NodeTransport,
) {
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
  return { worktreeGcCoordinator, agyHomesGcCoordinator };
}
