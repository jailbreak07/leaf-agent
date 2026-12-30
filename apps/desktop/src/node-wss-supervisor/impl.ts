/**
 * Live `/ws/node` supervision for `@leaf/desktop` sidecar (`DesktopSidecarHost`).
 * Connects a real `LeafNodeClient` (`placement: 'desktop'`, `transportMode: 'remote-cas'`),
 * auto-discovers paired `0600` `remote-node-identity.json` credentials (including post-boot
 * pairing, credential rotation, deletion, and revocation), pre-loads clamped cold-start
 * `node-capabilities.json` manifests, and syncs live connection status into `DesktopSidecarHost`.
 */

import type { ControlHelloAckFrame, LeafNodeClient } from '../../../../packages/node/src/index.ts';
import type { DesktopSidecarHost, DesktopSidecarHostOptions } from '../sidecar-host.ts';
import type {
  ChildNodeConnectionState,
  ChildNodeConnectionStatus,
} from '../../../../packages/platform/src/desktop-contracts/contracts.ts';
import {
  resolveInitialSupervisorIdentity,
  type ClientAuthSpec,
  type DesktopRemoteTurnExecutor,
} from '../node-wss-identity.ts';
import { sanitizeFreeText } from '../redact.ts';
import { CapabilityDiscoveryController } from './capabilities-and-discovery.ts';
import { ConnectWaiterQueue, createDesktopNodeClient } from './client-factory.ts';
import { IdentityReconciler, drainClientForClose } from './identity-reconciler.ts';
import {
  DEFAULT_HANDOFF_DRAIN_GRACE_MS,
  DEFAULT_WSS_DRAIN_GRACE_MS,
  DEFAULT_WSS_DRAIN_HEARTBEAT_MAX_MS,
  DEFAULT_WSS_ENV_READY_TIMEOUT_MS,
  resolveSupervisorConfig,
  type CreateSidecarWssSupervisorOptions,
  type DesktopNodeWssSupervisorCloseOptions,
  type DesktopNodeWssSupervisorOptions,
} from './types.ts';
import { WorkspaceAndCasGcManager } from './workspace-and-cas-gc.ts';

export type {
  CreateSidecarWssSupervisorOptions,
  DesktopNodeWssSupervisorCloseOptions,
  DesktopNodeWssSupervisorOptions,
  DesktopRemoteTurnExecutor,
};
export {
  DEFAULT_HANDOFF_DRAIN_GRACE_MS,
  DEFAULT_WSS_DRAIN_GRACE_MS,
  DEFAULT_WSS_DRAIN_HEARTBEAT_MAX_MS,
  DEFAULT_WSS_ENV_READY_TIMEOUT_MS,
};

export class DesktopNodeWssSupervisor {
  readonly wssClient: NonNullable<DesktopSidecarHostOptions['wssClient']>;

  readonly #opts: DesktopNodeWssSupervisorOptions;
  readonly #env: NodeJS.ProcessEnv;
  readonly #platform: NodeJS.Platform;
  readonly #connectTimeoutMs: number;
  readonly #drainGraceMs: number;
  readonly #onError?: (err: unknown) => void;
  readonly #watchIdentity: boolean;
  readonly #staticAuth?: ClientAuthSpec;
  readonly #configPath: string;
  readonly #casDataDir: string;

  readonly #capabilities: CapabilityDiscoveryController;
  readonly #gc: WorkspaceAndCasGcManager;
  readonly #reconciler: IdentityReconciler;

  #unsubscribeScan?: () => void;
  #nodeId: string;
  #url: string;
  #baseUrl = '';
  #childState: ChildNodeConnectionState | null = null;
  #childReason: string | null = null;
  #client: LeafNodeClient | null = null;
  #lastHelloAck: ControlHelloAckFrame | null = null;

  #host?: DesktopSidecarHost;
  #started = false;
  #closed = false;
  #closePromise: Promise<void> | null = null;
  #staticInitPromise: Promise<void> | null = null;
  readonly #closingClients = new Set<Promise<void>>();
  readonly #connectWaiters = new ConnectWaiterQueue();

  constructor(opts: DesktopNodeWssSupervisorOptions = {}) {
    this.#opts = opts;
    this.#env = opts.env ?? process.env;
    this.#platform = opts.platform ?? process.platform;
    this.#onError = opts.onError;

    const cfg = resolveSupervisorConfig(opts, this.#env, this.#platform);
    this.#connectTimeoutMs = cfg.connectTimeoutMs;
    this.#drainGraceMs = cfg.drainGraceMs;
    this.#configPath = cfg.configPath;
    this.#casDataDir = cfg.casDataDir;

    this.#gc = new WorkspaceAndCasGcManager({
      casDataDir: cfg.casDataDir,
      remoteWorkspaceTtlMs: cfg.remoteWorkspaceTtlMs,
      remoteWorkspaceRootDir: cfg.remoteWorkspaceRootDir,
      workspaceManager: opts.workspaceManager,
      remoteWorkspaceGcIntervalMs: cfg.remoteWorkspaceGcIntervalMs,
      casBlobsRootDir: cfg.casBlobsRootDir,
      remoteCasBlobGcOpts: cfg.remoteCasBlobGcOpts,
      remoteCasBlobGcIntervalMs: cfg.remoteCasBlobGcIntervalMs,
    });

    this.#capabilities = new CapabilityDiscoveryController({
      opts,
      env: this.#env,
      platform: this.#platform,
      configPath: cfg.configPath,
      envReadyTimeoutMs: cfg.envReadyTimeoutMs,
      onError: this.#onError,
      onLateEnvReady: () => {
        if (!this.#closed) {
          void this.notifyEnvHydrated();
        }
      },
    });

    this.wssClient = this.#capabilities.buildWssClientFacade({
      getClient: () => this.#client,
      getActiveTurnCount: () => this.getActiveTurnCount(),
      getPendingCompletionCount: () => this.getPendingCompletionCount(),
    });

    const resolved = resolveInitialSupervisorIdentity(
      opts,
      this.#env,
      this.#platform,
      this.#onError,
    );
    this.#watchIdentity = resolved.watchIdentity;
    this.#nodeId = resolved.nodeId;
    this.#url = resolved.url;
    this.#baseUrl = resolved.authSpec?.baseUrl ?? '';

    this.#reconciler = new IdentityReconciler({
      opts,
      env: this.#env,
      platform: this.#platform,
      identityPath: cfg.identityPath,
      identityPollIntervalMs: cfg.identityPollIntervalMs,
      handoffDrainGraceMs: cfg.handoffDrainGraceMs,
      pinnedWsUrl: resolved.pinnedWsUrl,
      pinnedNodeId: resolved.pinnedNodeId,
      host: {
        isClosed: () => this.#closed,
        getClient: () => this.#client,
        getIdentityTarget: () => ({ nodeId: this.#nodeId, url: this.#url }),
        setIdentityEndpoint: (endpoint, notifyHostNodeId) => {
          this.#nodeId = endpoint.nodeId;
          this.#url = endpoint.url;
          this.#baseUrl = endpoint.baseUrl;
          if (notifyHostNodeId) this.#host?.setNodeId(endpoint.nodeId);
        },
        clearIdentityEndpoint: () => {
          this.#url = '';
          this.#baseUrl = '';
        },
        getChildStatus: () => ({ state: this.#childState, reason: this.#childReason }),
        setChildStatus: (state, reason) => {
          this.#childState = state;
          this.#childReason = reason;
        },
        syncHostState: () => this.#syncHostState(),
        teardownCurrentClient: (reason) => this.#teardownCurrentClient(reason),
        createClient: (spec, identityKey) => this.#createClient(spec, identityKey),
        closeClientTracked: (client, reason) => this.#closeClientTracked(client, reason),
        activateClient: (client) => {
          this.#client = client;
          if (this.#started && !this.#closed) {
            this.#connectClient(client);
            if (this.#capabilities.envHydratedPending) {
              void this.notifyEnvHydrated();
            }
          }
        },
        getCachedDrainingState: () => ({
          draining: this.#capabilities.cachedDraining,
          reason: this.#capabilities.cachedDrainReason,
        }),
        onError: this.#onError,
      },
    });
    this.#reconciler.refreshStatSignature();

    // Paired clients must acquire ownership at start, after construction.
    if (!resolved.activeIdentityKey && resolved.authSpec) {
      this.#staticAuth = resolved.authSpec;
    }
    if (opts.host) {
      this.attachHost(opts.host);
    }
  }

  get nodeId(): string {
    return this.#nodeId;
  }

  get url(): string {
    return this.#url;
  }

  get client(): LeafNodeClient | null {
    return this.#client;
  }

  get cliStatus() {
    return this.#reconciler.cliStatus;
  }

  isConnected(): boolean {
    return this.#reconciler.owner === 'cli-online' || (this.#client?.isConnected() ?? false);
  }

  get childConnection(): ChildNodeConnectionStatus | null {
    return this.#reconciler.deriveChildConnection({
      closed: this.#closed,
      url: this.#url,
      nodeId: this.#nodeId,
      baseUrl: this.#baseUrl,
      childState: this.#childState,
      childReason: this.#childReason,
      clientConnected: this.#client?.isConnected() ?? false,
    });
  }

  #syncHostState(): void {
    this.#host?.setChildConnection(this.childConnection, this.isConnected());
  }

  getActiveTurnCount(): number {
    return this.#client?.getActiveTurnCount() ?? 0;
  }

  getPendingCompletionCount(): number {
    return this.#client?.getPendingCompletionCount() ?? 0;
  }

  get executionStatus() {
    const online = this.isConnected();
    const available = online && !this.#capabilities.cachedDraining;
    return {
      online,
      canRunRemoteTurn:
        available &&
        (this.#client?.getRuntimes() ?? []).some(
          (r) => r.health === 'healthy' && r.availableConcurrency > 0,
        ),
      // This sidecar has no build runner. The standalone node daemon owns builds.
      canBuild: false,
      buildReason: 'desktop_build_runner_unconfigured',
    };
  }

  attachHost(host: DesktopSidecarHost): void {
    this.#unsubscribeScan?.();
    this.#host = host;
    this.#unsubscribeScan = host.subscribe((event) => {
      if (event.type === 'scan') this.#capabilities.refreshOnScan();
    });
    const authoritative = host.getAuthoritativeManifestUpdate();
    if (authoritative) {
      this.wssClient.updateCapabilities(authoritative);
    }
    if (this.#nodeId) host.setNodeId(this.#nodeId);
    this.#syncHostState();
  }

  /**
   * Starts the outbound `/ws/node` connection (or unpaired standby identity watch) in the background.
   * Non-fatal if unpaired or Control Plane is unreachable at cold start.
   */
  start(): void {
    if (this.#closed || this.#started) return;
    this.#started = true;
    // Resolve the local owner before GC: only that process knows its active turns.
    if (this.#watchIdentity) {
      this.#reconciler.startWatching();
      void this.#reconciler.reconcileFromDisk();
    }
    this.#gc.startTimers(
      () => this.#canSweep(),
      () => this.#client,
    );
    if (this.#staticAuth) {
      this.#childState = 'connecting';
      this.#childReason = null;
      this.#syncHostState();
      this.#staticInitPromise = this.#createClient(this.#staticAuth, null)
        .then(async (client) => {
          if (this.#closed) return this.#closeClientTracked(client, 'desktop_sidecar_shutdown');
          this.#client = client;
          this.#connectClient(client);
          if (this.#capabilities.envHydratedPending) {
            void this.notifyEnvHydrated();
          }
        })
        .catch((err) => this.#onError?.(err))
        .finally(() => {
          this.#staticInitPromise = null;
        });
    }
  }

  /**
   * Notifies the supervisor that `this.#env` (`process.env`) has been hydrated or updated in-place
   * after startup (e.g. delayed login-shell completion or background shell env recovery).
   * Immediately re-probes remote-turn drivers and `git-sync:v1` without waiting for the 15s
   * periodic heartbeat or 1s background cooldown, pushing any capability change over `/ws/node`.
   */
  notifyEnvHydrated(): Promise<void> {
    return this.#capabilities.notifyEnvHydrated(Boolean(this.#client), this.#closed);
  }

  /**
   * Handles OS sleep/resume notifications from Tauri (`leaf-desktop-wake` / `sidecar.system_wake`):
   * immediately resets WSS reconnect backoff and re-establishes the connection.
   */
  handleSystemWake(sleepMs?: number): { reconnecting: boolean } {
    if (this.#closed || !this.#started) return { reconnecting: false };
    const reason =
      typeof sleepMs === 'number' && Number.isFinite(sleepMs) && sleepMs >= 0
        ? `system_wake:${Math.floor(sleepMs)}ms`
        : 'system_wake';
    if (this.#client) {
      this.#client.notifySystemWake(reason);
      return { reconnecting: true };
    }
    if (this.#watchIdentity) {
      void this.#reconciler.reconcileFromDisk();
    }
    return { reconnecting: false };
  }

  /**
   * Ensures supervision is started and awaits the next `control.hello_ack`
   * (including across post-boot pairing if started in unpaired standby).
   */
  async waitUntilConnected(timeoutMs = this.#connectTimeoutMs): Promise<ControlHelloAckFrame> {
    if (this.#closed) {
      throw new Error('DesktopNodeWssSupervisor is closed');
    }
    this.start();
    if (this.isConnected() && this.#lastHelloAck) {
      return this.#lastHelloAck;
    }
    return await this.#connectWaiters.wait(timeoutMs);
  }

  async close(
    reason = 'desktop_sidecar_shutdown',
    closeOpts?: DesktopNodeWssSupervisorCloseOptions,
  ): Promise<void> {
    if (this.#closePromise) return await this.#closePromise;
    this.#closed = true;
    this.#unsubscribeScan?.();
    this.#gc.stopTimers();
    this.#reconciler.stopWatching();
    this.#connectWaiters.rejectAll(new Error('DesktopNodeWssSupervisor is closed'));
    this.#closePromise = (async () => {
      const active = this.#client;
      this.#client = null;
      this.#reconciler.clearActiveIdentity();
      this.#lastHelloAck = null;
      if (active) {
        await drainClientForClose(active, reason, this.#drainGraceMs, closeOpts);
        await this.#closeClientTracked(active, reason);
      }
      if (this.#staticInitPromise) {
        await this.#staticInitPromise.catch(() => {});
      }
      if (this.#reconciler.reconcilePromise) {
        await this.#reconciler.reconcilePromise.catch(() => {});
      }
      if (this.#client) {
        const leftover = this.#client;
        this.#client = null;
        this.#reconciler.clearActiveIdentity();
        this.#lastHelloAck = null;
        await this.#closeClientTracked(leftover, reason);
      }
      if (this.#closingClients.size > 0) {
        await Promise.allSettled([...this.#closingClients]);
      }
      this.#reconciler.closeLease();
      this.#childState = null;
      this.#childReason = null;
      this.#syncHostState();
    })();
    return await this.#closePromise;
  }

  #canSweep(): boolean {
    const owner = this.#reconciler.owner;
    return !this.#closed && (owner === undefined || owner === 'desktop');
  }

  #closeClientTracked(client: LeafNodeClient, reason: string): Promise<void> {
    this.#capabilities.clearDiscovery();
    const p = client.close(reason).catch(() => {});
    this.#closingClients.add(p);
    void p.finally(() => {
      this.#closingClients.delete(p);
    });
    return p;
  }

  async #teardownCurrentClient(reason: string): Promise<void> {
    const old = this.#client;
    if (!old) return;
    this.#client = null;
    this.#reconciler.clearActiveIdentity();
    this.#lastHelloAck = null;
    await this.#closeClientTracked(old, reason);
    this.#syncHostState();
  }

  #createClient(spec: ClientAuthSpec, identityKey: string | null): Promise<LeafNodeClient> {
    return createDesktopNodeClient({
      spec,
      identityKey,
      opts: this.#opts,
      env: this.#env,
      platform: this.#platform,
      casDataDir: this.#casDataDir,
      configPath: this.#configPath,
      capabilities: this.#capabilities,
      gcManager: this.#gc,
      isClosed: () => this.#closed,
      getCurrentClient: () => this.#client,
      getHost: () => this.#host,
      onError: this.#onError,
      onConnected: (_client, ack, afterStateSync) => {
        this.#lastHelloAck = ack;
        this.#childState = 'connected';
        this.#childReason = null;
        this.#syncHostState();
        afterStateSync();
        this.#opts.onConnected?.(ack);
        this.#connectWaiters.resolveAll(ack);
      },
      onConnectError: (_client, reason) => {
        this.#childState = 'reconnecting';
        this.#childReason = sanitizeFreeText(reason) || null;
        this.#syncHostState();
      },
      onDisconnected: (_client, reason, idKey) => {
        this.#lastHelloAck = null;
        const isRevoked = reason.toLowerCase().includes('credential_revoked');
        this.#childState = isRevoked ? 'disconnected' : 'reconnecting';
        this.#childReason = sanitizeFreeText(reason) || null;
        this.#syncHostState();
        this.#opts.onDisconnected?.(reason);
        if (this.#watchIdentity && !this.#closed) {
          if (isRevoked && idKey) {
            this.#reconciler.markRevokedIdentity(idKey);
          }
          void this.#reconciler.reconcileFromDisk();
        }
      },
    });
  }

  #connectClient(client: LeafNodeClient): void {
    void client.connect(this.#connectTimeoutMs).catch((err: unknown) => {
      if (!this.#closed && this.#client === client) {
        this.#onError?.(err);
      }
    });
  }
}

/**
 * Resolves and constructs a `DesktopNodeWssSupervisor` for sidecar CLI startup whenever
 * `LEAF_DESKTOP_DISABLE_WSS !== '1'`, supporting unpaired cold-start standby with post-boot
 * `remote-node-identity.json` discovery and credential rotation.
 */
export function createSidecarWssSupervisorFromEnv(
  _args: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  opts?: CreateSidecarWssSupervisorOptions,
): DesktopNodeWssSupervisor | null {
  if (env.LEAF_DESKTOP_DISABLE_WSS === '1') return null;
  try {
    return new DesktopNodeWssSupervisor({
      env,
      allowUnpairedStandby: true,
      useDefaultRemoteExecutor: true,
      ...(opts?.envReady ? { envReady: opts.envReady } : {}),
      ...(opts?.envReadyTimeoutMs !== undefined
        ? { envReadyTimeoutMs: opts.envReadyTimeoutMs }
        : {}),
      onError: (err) => {
        process.stderr.write(
          `[leaf-desktop-sidecar] WSS supervisor warning: ${sanitizeFreeText(err instanceof Error ? err.message : String(err))}\n`,
        );
      },
    });
  } catch (err: unknown) {
    process.stderr.write(
      `[leaf-desktop-sidecar] Failed to initialize WSS supervisor: ${sanitizeFreeText(err instanceof Error ? err.message : String(err))}\n`,
    );
    return null;
  }
}
