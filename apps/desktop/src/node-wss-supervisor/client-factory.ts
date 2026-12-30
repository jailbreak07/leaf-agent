/**
 * Constructs and wires a `LeafNodeClient` for `DesktopNodeWssSupervisor`, including deferred
 * CLI module loading for bounded cold-start handshakes, remote-CAS transport attachment,
 * turn execution bridging, and connection lifecycle callbacks.
 */

import {
  DESKTOP_DEFAULT_MAX_CONCURRENCY,
  LeafNodeClient,
  resolveNodeBuildIdentity,
  type ControlHelloAckFrame,
} from '../../../../packages/node/src/index.ts';
import type { DesktopSidecarHost } from '../sidecar-host.ts';
import {
  buildDesktopRemoteTransport,
  loadDesktopCliRemoteModule,
  resolveDesktopRuntimes,
  type ClientAuthSpec,
} from '../node-wss-identity.ts';
import { sanitizeFreeText } from '../redact.ts';
import type { CapabilityDiscoveryController } from './capabilities-and-discovery.ts';
import {
  readDesktopPackageVersion,
  type DesktopNodeWssSupervisorOptions,
  type RuntimeDiscovery,
  type StandbyConnectWaiter,
} from './types.ts';
import type { WorkspaceAndCasGcManager } from './workspace-and-cas-gc.ts';

export class ConnectWaiterQueue {
  #waiters: StandbyConnectWaiter[] = [];

  wait(timeoutMs: number): Promise<ControlHelloAckFrame> {
    return new Promise<ControlHelloAckFrame>((resolve, reject) => {
      const waiter: StandbyConnectWaiter = {
        resolve,
        reject,
        timer: setTimeout(() => {
          this.#waiters = this.#waiters.filter((w) => w !== waiter);
          reject(new Error(`Timed out waiting for control.hello_ack after ${timeoutMs}ms`));
        }, Math.max(50, timeoutMs)),
      };
      waiter.timer.unref?.();
      this.#waiters.push(waiter);
    });
  }

  resolveAll(ack: ControlHelloAckFrame): void {
    const waiters = this.#waiters;
    this.#waiters = [];
    for (const w of waiters) {
      clearTimeout(w.timer);
      w.resolve(ack);
    }
  }

  rejectAll(err: Error): void {
    const waiters = this.#waiters;
    this.#waiters = [];
    for (const w of waiters) {
      clearTimeout(w.timer);
      w.reject(err);
    }
  }
}

export interface CreateDesktopNodeClientParams {
  readonly spec: ClientAuthSpec;
  readonly identityKey: string | null;
  readonly opts: DesktopNodeWssSupervisorOptions;
  readonly env: NodeJS.ProcessEnv;
  readonly platform: NodeJS.Platform;
  readonly casDataDir: string;
  readonly configPath: string;
  readonly capabilities: CapabilityDiscoveryController;
  readonly gcManager: WorkspaceAndCasGcManager;
  readonly isClosed: () => boolean;
  readonly getCurrentClient: () => LeafNodeClient | null;
  readonly getHost: () => DesktopSidecarHost | undefined;
  readonly onError?: (err: unknown) => void;
  readonly onConnected: (
    client: LeafNodeClient,
    ack: ControlHelloAckFrame,
    afterStateSync: () => void,
  ) => void;
  readonly onConnectError: (client: LeafNodeClient, reason: string) => void;
  readonly onDisconnected: (
    client: LeafNodeClient,
    reason: string,
    identityKey: string | null,
  ) => void;
}

export async function createDesktopNodeClient(
  params: CreateDesktopNodeClientParams,
): Promise<LeafNodeClient> {
  const {
    spec,
    identityKey,
    opts,
    env,
    platform,
    casDataDir,
    configPath,
    capabilities,
    gcManager,
    isClosed,
    getCurrentClient,
    getHost,
    onError,
  } = params;
  const { onTurn, executeRemoteTurn, createRemoteExecutor, useDefaultRemoteExecutor, runtimes } =
    opts;
  const needsCliModule =
    !onTurn && Boolean(executeRemoteTurn || createRemoteExecutor || useDefaultRemoteExecutor);
  // Construct the lightweight WSS client before loading the CLI graph. The sidecar must
  // establish its control-plane session within the bounded cold-start budget, even when the
  // CLI's transitive backend graph takes several seconds to load.
  let isDefaultExecutor =
    !onTurn && !executeRemoteTurn && Boolean(useDefaultRemoteExecutor && !createRemoteExecutor);
  const hasExecutor = Boolean(
    onTurn || executeRemoteTurn || createRemoteExecutor || useDefaultRemoteExecutor,
  );
  let discovery: RuntimeDiscovery | undefined;
  let transport: Awaited<ReturnType<typeof buildDesktopRemoteTransport>> | undefined;
  let transportPromise: Promise<typeof transport> | undefined;

  const discoveryHooks = {
    getClient: getCurrentClient,
    isClosed,
  };

  // Direct supervisor users without a startup env gate retain eager discovery semantics.
  // Only the real sidecar path with envReady needs the deferred cold-start import.
  if ((!isDefaultExecutor || !capabilities.envReady) && needsCliModule) {
    const cli = await loadDesktopCliRemoteModule();
    if (createRemoteExecutor) {
      isDefaultExecutor =
        !onTurn && !executeRemoteTurn && createRemoteExecutor === cli.createDefaultRemoteCasTurnExecutor;
    }
    if (isDefaultExecutor) discovery = capabilities.createRuntimeDiscovery(cli, discoveryHooks);
    const workspaceManager =
      gcManager.workspaceManager ?? (await gcManager.ensureWorkspaceManager(cli));
    transport = await buildDesktopRemoteTransport({
      spec,
      casDataDir,
      configPath,
      platform,
      env,
      workspaceManager,
      executeRemoteTurn: opts.executeRemoteTurn,
      createRemoteExecutor: opts.createRemoteExecutor,
      useDefaultRemoteExecutor,
      cliModule: cli,
    });
  }

  const ensureTransport = (): Promise<typeof transport> => {
    if (!transportPromise) {
      transportPromise = (async () => {
        const cli = needsCliModule ? await loadDesktopCliRemoteModule() : undefined;
        const workspaceManager =
          gcManager.workspaceManager ??
          (needsCliModule ? await gcManager.ensureWorkspaceManager(cli) : null);
        transport = await buildDesktopRemoteTransport({
          spec,
          casDataDir,
          configPath,
          platform,
          env,
          ...(workspaceManager ? { workspaceManager } : {}),
          executeRemoteTurn: opts.executeRemoteTurn,
          createRemoteExecutor: opts.createRemoteExecutor,
          useDefaultRemoteExecutor,
          cliModule: cli,
        });
        return transport;
      })();
    }
    return transportPromise;
  };

  const nodeIdentity = resolveNodeBuildIdentity(opts, env, readDesktopPackageVersion());
  let activateDiscovery: ((trigger?: 'connect' | 'env') => Promise<void>) | undefined;

  const client: LeafNodeClient = new LeafNodeClient({
    nodeId: spec.nodeId,
    url: spec.wsUrl,
    ...(nodeIdentity.appVersion !== undefined ? { appVersion: nodeIdentity.appVersion } : {}),
    ...(nodeIdentity.nodeSha !== undefined ? { nodeSha: nodeIdentity.nodeSha } : {}),
    ...(spec.privateKeyPem
      ? { privateKeyPem: spec.privateKeyPem }
      : spec.authToken
        ? { authToken: spec.authToken }
        : {}),
    placement: 'desktop',
    transportMode: 'remote-cas',
    ...(isDefaultExecutor
      ? {
          // Preserve the bounded cold-start gate even though discovery itself is activated after
          // the client is constructed. This keeps initial hello timing deterministic while the
          // expensive CLI import runs in parallel.
          beforeConnect: async (attempt) => {
            await capabilities.awaitEnvReadyForInitialProbe(
              new AbortController().signal,
              isClosed,
            );
            // If the CLI graph loaded during the env gate, retain the original behavior and
            // include the first capability probe in node.hello. Slow imports fall through with
            // the intentionally empty cold-start view and refresh after connection.
            if (!discovery && capabilities.envReadySettled) {
              try {
                const cli = await loadDesktopCliRemoteModule();
                if (!isClosed() && getCurrentClient() === client) {
                  if (!discovery) {
                    discovery = capabilities.createRuntimeDiscovery(cli, discoveryHooks);
                    capabilities.discovery = discovery;
                  }
                  capabilities.activateDiscovery = undefined;
                }
              } catch (err) {
                onError?.(err);
              }
            }
            if (discovery) await discovery.beforeConnect(attempt);
          },
          onPeriodicHeartbeat: () => {
            void discovery?.refresh('background');
          },
          getFeatures: () => [...(discovery?.snapshot?.features ?? ['remote-turn-policy'])],
          // The desktop concurrency limit is shared across all discovered drivers.
          getRuntimes: () => {
            const free = Math.max(0, DESKTOP_DEFAULT_MAX_CONCURRENCY - client.getActiveTurnCount());
            return (discovery?.snapshot?.drivers ?? []).map((driver) => ({
              agentType: driver.id,
              sandboxModes: driver.sandboxModes,
              health: 'healthy' as const,
              maxConcurrency: DESKTOP_DEFAULT_MAX_CONCURRENCY,
              availableConcurrency: free,
            }));
          },
        }
      : {
          runtimes: resolveDesktopRuntimes(runtimes, hasExecutor).map((runtime) =>
            hasExecutor
              ? runtime
              : { ...runtime, availableConcurrency: 0, health: 'unavailable' as const },
          ),
        }),
    // Default executor capabilities are loaded asynchronously and clamped by discovery. Do
    // not send stale persisted CLI grants in the initial hello before that probe completes.
    ...(isDefaultExecutor
      ? { capabilities: [] }
      : capabilities.cachedCapabilities !== undefined
        ? { capabilities: [...capabilities.cachedCapabilities] }
        : {}),
    ...(capabilities.cachedManifestRev !== undefined
      ? { manifestRev: capabilities.cachedManifestRev }
      : {}),
    ...(capabilities.cachedManifest !== undefined
      ? { capabilityManifest: capabilities.cachedManifest }
      : {}),
    ...(capabilities.cachedDraining ? { status: 'draining' as const } : {}),
    ...(opts.reconnectBaseMs !== undefined ? { reconnectBaseMs: opts.reconnectBaseMs } : {}),
    ...(opts.reconnectMaxMs !== undefined ? { reconnectMaxMs: opts.reconnectMaxMs } : {}),
    ...(opts.heartbeatIntervalMs !== undefined
      ? { heartbeatIntervalMs: opts.heartbeatIntervalMs }
      : {}),
    ...(opts.worktreeDisconnectGraceMs !== undefined
      ? { worktreeDisconnectGraceMs: opts.worktreeDisconnectGraceMs }
      : {}),
    onWorkspaceCleanup: (frame) => {
      gcManager.handleWorkspaceCleanup(frame, onError, opts.onWorkspaceCleanup);
    },
    onTurn: async (turn, signal) => {
      getHost()?.notifyActiveTasksChanged();
      const releasePinned = gcManager.pinTurnBlobs(turn);
      try {
        if (opts.onTurn) {
          return await opts.onTurn(turn, signal);
        }
        const activeTransport = transport ?? (await ensureTransport());
        if (!activeTransport) {
          return { outcome: 'error', error: 'desktop_turn_executor_unconfigured' };
        }
        try {
          const prepared = await activeTransport.prepareTurn(turn, signal);
          if (signal.aborted) return { outcome: 'cancelled' };
          const outcome = await activeTransport.executeTurn(turn, prepared, signal, {
            isConnected: () => client.isConnected(),
            onProgress: (status, summary) => {
              client.sendTurnProgress(
                turn.turnId,
                turn.leaseEpoch,
                status,
                summary,
                turn.traceparent,
              );
            },
          });
          return await activeTransport.finalizeTurn(turn, outcome);
        } catch (err) {
          if (signal.aborted) return { outcome: 'cancelled' };
          return {
            outcome: 'error',
            error: sanitizeFreeText(err instanceof Error ? err.message : String(err)),
          };
        }
      } finally {
        releasePinned();
        // Run after LeafNodeClient.finishLocalTurn removes `turn.turnId` from `activeTurns`.
        setImmediate(() => {
          getHost()?.notifyActiveTasksChanged();
        }).unref?.();
      }
    },
    onConnected: (ack) => {
      if (isClosed() || getCurrentClient() !== client) return;
      params.onConnected(client, ack, () => {
        discovery?.flushPendingOnConnected();
        if (isDefaultExecutor && capabilities.envReadyTimedOut && !discovery) {
          setImmediate(() => activateDiscovery?.()).unref?.();
        }
      });
    },
    onConnectError: (reason) => {
      if (isClosed() || getCurrentClient() !== client) return;
      params.onConnectError(client, reason);
    },
    onDisconnected: (reason) => {
      if (getCurrentClient() !== client) return;
      params.onDisconnected(client, reason, identityKey);
    },
  });

  // Activate discovery after the client exists. Its first probe still waits for envReady,
  // while the WSS handshake proceeds immediately with an intentionally empty capability view.
  if (isDefaultExecutor && capabilities.envReady && !discovery) {
    // Defer the expensive CLI module evaluation until after the first WSS handshake has
    // started. Import evaluation can occupy the event loop for multiple seconds on a cold
    // filesystem and would otherwise defeat the bounded fast-start gate above.
    let activationPromise: Promise<void> | undefined;
    activateDiscovery = (trigger = 'connect') => {
      if (discovery) {
        const nextTrigger = capabilities.envHydratedPending ? 'env' : trigger;
        capabilities.envHydratedPending = false;
        return discovery.refresh(nextTrigger);
      }
      if (trigger === 'env') {
        capabilities.envHydratedPending = true;
      }
      activationPromise ??= loadDesktopCliRemoteModule()
        .then((cli) => {
          if (isClosed() || getCurrentClient() !== client) return;
          if (!discovery) {
            discovery = capabilities.createRuntimeDiscovery(cli, discoveryHooks);
            capabilities.discovery = discovery;
          }
          capabilities.activateDiscovery = undefined;
          const nextTrigger = capabilities.envHydratedPending ? 'env' : trigger;
          capabilities.envHydratedPending = false;
          return discovery.refresh(nextTrigger);
        })
        .catch((err) => onError?.(err));
      return activationPromise;
    };
    capabilities.activateDiscovery = activateDiscovery;
  } else {
    capabilities.discovery = discovery;
    capabilities.activateDiscovery = undefined;
  }

  if (transport) {
    gcManager.registerClientBlobStore(client, transport.blobStore);
    transport.attachClient(client);
  }
  if (capabilities.cachedDraining) {
    client.setDraining(true, capabilities.cachedDrainReason);
  }
  return client;
}
