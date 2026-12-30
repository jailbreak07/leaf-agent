/**
 * Live `/ws/node` supervision for `@leaf/desktop` sidecar (`DesktopSidecarHost`).
 * Connects a real `LeafNodeClient` (`placement: 'desktop'`, `transportMode: 'remote-cas'`),
 * auto-discovers paired `0600` `remote-node-identity.json` credentials (including post-boot
 * pairing, credential rotation, deletion, and revocation), pre-loads clamped cold-start
 * `node-capabilities.json` manifests, and syncs live connection status into `DesktopSidecarHost`.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import type {
  RemoteCasWorkspaceManager,
  createDefaultRemoteCasTurnExecutor,
} from '../../../../packages/cli/src/index.ts';
import {
  ActiveTurnBlobPins, DESKTOP_DEFAULT_MAX_CONCURRENCY, LeafNodeClient, LocalCasBlobStore,
  IdentityFileWatcher,
  identityFingerprint,
  localModelCapabilities,
  loadRemoteNodeIdentity,
  mergeAdvertisedCapabilities,
  resolveNodeBuildIdentity,
  sanitizePlatformCapabilities,
  type ControlHelloAckFrame,
  type FetchLike,
  type LeafNodeClientOptions,
  type LocalCasGcOptions,
  type PersistedRemoteNodeIdentity,
  type RuntimeCapability,
  type RuntimeCommandProbe,
} from '../../../../packages/node/src/index.ts';
import { readEnvVar } from '../../../../packages/platform/src/index.ts';
import type { DesktopSidecarHost, DesktopSidecarHostOptions } from '../sidecar-host.ts';
import type { ChildNodeConnectionState, ChildNodeConnectionStatus } from '../../../../packages/platform/src/desktop-contracts/contracts.ts';
import {
  DesktopIdentityLease,
  buildDesktopRemoteTransport,
  desktopDrivers,
  loadColdStartCapabilities,
  loadDesktopCliRemoteModule,
  resolveDesktopRuntimes,
  resolveInitialSupervisorIdentity,
  resolveSupervisorPaths,
  validatePinnedIdentity,
  type ClientAuthSpec,
  type DesktopRemoteTurnExecutor,
} from '../node-wss-identity.ts';
import { sanitizeFreeText } from '../redact.ts';

export type { DesktopRemoteTurnExecutor };

/**
 * Default bounded fast-start wait budget for cold-start login-shell `envReady` before the initial
 * `/ws/node` capability probe. Covers typical `.zshrc` / `.bash_profile` / Registry hydration
 * (~50–800ms) while ensuring a hung login shell never stalls WSS registration indefinitely.
 */
export const DEFAULT_WSS_ENV_READY_TIMEOUT_MS = 1_500;
/**
 * Default bounded drain window (ms) for graceful supervisor shutdown when flushing in-flight turns
 * and `pendingCompletions`.
 */
export const DEFAULT_WSS_DRAIN_GRACE_MS = 3_000;
/**
 * Maximum wait budget (ms) for sending the stop-accepting `'draining'` heartbeat before flushing
 * in-flight turns during `DesktopNodeWssSupervisor.close()`.
 */
export const DEFAULT_WSS_DRAIN_HEARTBEAT_MAX_MS = 1_000;
/**
 * Default bounded drain window (ms) for `local_identity_handoff` when a local CLI `leaf node connect`
 * requests ownership while Desktop Sidecar holds active remote turns or `pendingCompletions`.
 */
export const DEFAULT_HANDOFF_DRAIN_GRACE_MS = 30_000;

export interface DesktopNodeWssSupervisorCloseOptions {
  /** Optional total deadline budget (ms) passed down by an outer shutdown watchdog. */
  readonly maxDrainBudgetMs?: number;
}

type DesktopCli = Awaited<ReturnType<typeof loadDesktopCliRemoteModule>>;
type RemoteSnapshot = Pick<Awaited<ReturnType<DesktopCli['discoverRemoteTurnCapabilities']>>,
  'drivers' | 'features' | 'localModels'>;
interface RuntimeDiscovery {
  readonly snapshot?: RemoteSnapshot;
  beforeConnect(attempt: number): Promise<void>;
  refresh(trigger: 'connect' | 'scan' | 'env' | 'background'): Promise<void>;
  flushPendingOnConnected(): void;
  close(): void;
}

export interface DesktopNodeWssSupervisorOptions {
  readonly dataDir?: string;
  readonly identityPath?: string;
  readonly configPath?: string;
  readonly homeDir?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly appVersion?: string;
  readonly nodeSha?: string;
  readonly url?: string;
  readonly nodeId?: string;
  readonly privateKeyPem?: string;
  readonly authToken?: string;
  readonly runtimes?: readonly RuntimeCapability[];
  readonly capabilities?: readonly string[];
  readonly reconnectBaseMs?: number;
  readonly reconnectMaxMs?: number;
  readonly heartbeatIntervalMs?: number;
  readonly connectTimeoutMs?: number;
  readonly drainGraceMs?: number;
  /** Bounded drain window (ms) for `local_identity_handoff` before Desktop closes its WSS client. */
  readonly handoffDrainGraceMs?: number;
  /** Optional override (ms) for aborting disconnected worktree-leased turns on the underlying client. */
  readonly worktreeDisconnectGraceMs?: number;
  readonly allowUnpairedStandby?: boolean;
  readonly identityPollIntervalMs?: number;
  readonly remoteWorkspaceTtlMs?: number;
  readonly remoteWorkspaceGcIntervalMs?: number;
  readonly remoteCasBlobTtlMs?: number;
  readonly remoteCasBlobMaxBytes?: number;
  readonly remoteCasBlobGcIntervalMs?: number;
  readonly workspaceManager?: RemoteCasWorkspaceManager;
  readonly onWorkspaceCleanup?: LeafNodeClientOptions['onWorkspaceCleanup'];
  readonly onTurn?: LeafNodeClientOptions['onTurn'];
  readonly createRemoteExecutor?: typeof createDefaultRemoteCasTurnExecutor;
  readonly useDefaultRemoteExecutor?: boolean;
  readonly executeRemoteTurn?: DesktopRemoteTurnExecutor;
  readonly remoteTurnCommandProbe?: RuntimeCommandProbe;
  readonly remoteTurnFetch?: FetchLike;
  readonly onConnected?: (ack: ControlHelloAckFrame) => void;
  readonly onDisconnected?: (reason: string) => void;
  readonly onError?: (err: unknown) => void;
  readonly host?: DesktopSidecarHost;
  /** Optional promise settling once cold-start login-shell environment hydration settles. */
  readonly envReady?: Promise<void>;
  /** Bounded fast-start wait budget (ms) for `envReady` before initial WSS handshake (default 1,500ms). */
  readonly envReadyTimeoutMs?: number;
}

interface StandbyConnectWaiter {
  readonly resolve: (ack: ControlHelloAckFrame) => void;
  readonly reject: (err: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

let cachedDesktopPackageVersion: string | null | undefined;
function readDesktopPackageVersion(): string | undefined {
  if (cachedDesktopPackageVersion !== undefined) return cachedDesktopPackageVersion ?? undefined;
  try {
    const pkgPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../package.json');
    if (fs.existsSync(pkgPath)) {
      const parsed = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { version?: unknown };
      if (typeof parsed.version === 'string' && parsed.version.trim()) {
        cachedDesktopPackageVersion = parsed.version.trim();
        return cachedDesktopPackageVersion;
      }
    }
  } catch {
    // ignore
  }
  cachedDesktopPackageVersion = null;
  return undefined;
}

export class DesktopNodeWssSupervisor {
  readonly wssClient: NonNullable<DesktopSidecarHostOptions['wssClient']>;

  readonly #opts: DesktopNodeWssSupervisorOptions;
  readonly #env: NodeJS.ProcessEnv;
  readonly #platform: NodeJS.Platform;
  readonly #connectTimeoutMs: number;
  readonly #drainGraceMs: number;
  readonly #handoffDrainGraceMs: number;
  readonly #onError?: (err: unknown) => void;
  readonly #watchIdentity: boolean;
  readonly #pinnedWsUrl: string | undefined;
  readonly #pinnedNodeId: string | undefined;
  readonly #staticAuth?: ClientAuthSpec;
  #discovery?: RuntimeDiscovery;
  #activateDiscovery?: (trigger?: 'connect' | 'env') => Promise<void>;
  #unsubscribeScan?: () => void;
  readonly #configPath: string;
  readonly #casDataDir: string;
  readonly #remoteWorkspaceTtlMs: number | undefined;
  readonly #remoteWorkspaceRootDir: string;
  #workspaceManager: RemoteCasWorkspaceManager | null;
  #workspaceManagerPromise: Promise<RemoteCasWorkspaceManager> | null = null;
  readonly #remoteWorkspaceGcIntervalMs: number;
  #workspaceGcTimer: ReturnType<typeof setInterval> | null = null;
  readonly #casBlobsRootDir: string;
  readonly #remoteCasBlobGcOpts: Pick<LocalCasGcOptions, 'ttlMs' | 'maxTotalBytes'>;
  readonly #remoteCasBlobGcIntervalMs: number;
  #casBlobGcTimer: ReturnType<typeof setInterval> | null = null;
  readonly #clientBlobStores = new WeakMap<LeafNodeClient, LocalCasBlobStore>();
  #fallbackCasBlobStore: LocalCasBlobStore | null = null;
  readonly #activeTurnBlobs = new ActiveTurnBlobPins();
  readonly #identityWatcher: IdentityFileWatcher;

  readonly #identityPath: string;
  #lease?: DesktopIdentityLease;
  #owner?: ReturnType<DesktopIdentityLease['owner']>;
  #cliLeaseTimer?: ReturnType<typeof setInterval>;
  #nodeId: string;
  #url: string;
  #baseUrl = '';
  #childState: ChildNodeConnectionState | null = null;
  #childReason: string | null = null;
  #client: LeafNodeClient | null = null;
  #lastHelloAck: ControlHelloAckFrame | null = null;
  #activeIdentityKey: string | null = null;
  #revokedIdentityKey: string | null = null;

  #cachedCapabilities: string[] | undefined;
  #cachedManifestRev: number | undefined;
  #cachedManifest: Record<string, unknown> | undefined;
  #cachedDraining = false;
  #cachedDrainReason: string | undefined;

  #host?: DesktopSidecarHost;
  readonly #envReady?: Promise<void>;
  readonly #envReadyTimeoutMs: number;
  #envReadySettled = false;
  #envReadyTimedOut = false;
  #envHydratedPending = false;
  #started = false;
  #closed = false;
  #closePromise: Promise<void> | null = null;
  #reconcileRunning = false;
  #reconcilePromise: Promise<void> | null = null;
  #reconcileQueued = false;
  readonly #closingClients = new Set<Promise<void>>();
  #connectWaiters: StandbyConnectWaiter[] = [];

  constructor(opts: DesktopNodeWssSupervisorOptions = {}) {
    this.#opts = opts;
    this.#env = opts.env ?? process.env;
    this.#platform = opts.platform ?? process.platform;
    this.#connectTimeoutMs = Math.max(500, Math.floor(opts.connectTimeoutMs ?? 15_000));
    this.#drainGraceMs =
      opts.drainGraceMs !== undefined && Number.isFinite(opts.drainGraceMs)
        ? Math.min(30_000, Math.max(0, Math.floor(opts.drainGraceMs)))
        : DEFAULT_WSS_DRAIN_GRACE_MS;
    const rawHandoffDrainMs = readEnvVar(this.#env, 'LEAF_DESKTOP_HANDOFF_DRAIN_GRACE_MS', this.#platform);
    const envHandoffDrainMs = rawHandoffDrainMs ? Number.parseInt(rawHandoffDrainMs, 10) : NaN;
    this.#handoffDrainGraceMs =
      opts.handoffDrainGraceMs !== undefined && Number.isFinite(opts.handoffDrainGraceMs)
        ? Math.min(120_000, Math.max(0, Math.floor(opts.handoffDrainGraceMs)))
        : Number.isFinite(envHandoffDrainMs) && envHandoffDrainMs >= 0
          ? Math.min(120_000, Math.floor(envHandoffDrainMs))
          : opts.drainGraceMs !== undefined && Number.isFinite(opts.drainGraceMs)
            ? this.#drainGraceMs
            : DEFAULT_HANDOFF_DRAIN_GRACE_MS;
    this.#envReadyTimeoutMs =
      opts.envReadyTimeoutMs !== undefined && Number.isFinite(opts.envReadyTimeoutMs)
        ? Math.min(30_000, Math.max(0, Math.floor(opts.envReadyTimeoutMs)))
        : DEFAULT_WSS_ENV_READY_TIMEOUT_MS;
    if (opts.envReady) {
      this.#envReady = opts.envReady;
      const onEnvReadySettled = () => {
        this.#envReadySettled = true;
        if (this.#envReadyTimedOut && !this.#closed) {
          void this.notifyEnvHydrated();
        }
      };
      void opts.envReady.then(onEnvReadySettled, onEnvReadySettled);
    } else {
      this.#envReadySettled = true;
    }
    // IdentityFileWatcher uses fs.watch on the credential directory for immediate updates.  Keep
    // stat-based recovery as a very low-rate fallback for filesystems that drop watch events,
    // rather than polling every 200ms (432k metadata calls per day while idle).
    const pollIntervalMs = Number.isFinite(opts.identityPollIntervalMs)
      ? Math.max(20, Math.floor(opts.identityPollIntervalMs!))
      : 30_000;
    this.#onError = opts.onError;

    const paths = resolveSupervisorPaths(opts, this.#env, this.#platform);
    this.#identityPath = paths.identityPath;
    this.#configPath = paths.configPath;
    this.#casDataDir = paths.casDataDir;
    const envWorkspaceTtlMs = this.#env.LEAF_REMOTE_WORKSPACE_TTL_MS
      ? Number.parseInt(this.#env.LEAF_REMOTE_WORKSPACE_TTL_MS, 10)
      : NaN;
    const effectiveWorkspaceTtlMs =
      opts.remoteWorkspaceTtlMs !== undefined
        ? opts.remoteWorkspaceTtlMs
        : Number.isFinite(envWorkspaceTtlMs) && envWorkspaceTtlMs > 0
          ? envWorkspaceTtlMs
          : undefined;
    this.#remoteWorkspaceTtlMs = effectiveWorkspaceTtlMs;
    this.#remoteWorkspaceRootDir = path.join(path.resolve(this.#casDataDir), 'remote-workspaces');
    this.#workspaceManager = opts.workspaceManager ?? null;
    const envWorkspaceGcIntervalMs = this.#env.LEAF_REMOTE_WORKSPACE_GC_INTERVAL_MS
      ? Number.parseInt(this.#env.LEAF_REMOTE_WORKSPACE_GC_INTERVAL_MS, 10)
      : NaN;
    this.#remoteWorkspaceGcIntervalMs =
      opts.remoteWorkspaceGcIntervalMs !== undefined
        ? Math.max(0, Math.floor(opts.remoteWorkspaceGcIntervalMs))
        : Number.isFinite(envWorkspaceGcIntervalMs) && envWorkspaceGcIntervalMs >= 0
          ? Math.floor(envWorkspaceGcIntervalMs)
          : 10 * 60_000;
    this.#casBlobsRootDir = path.join(path.resolve(this.#casDataDir), 'cas-blobs');
    const rawCasTtlMs = readEnvVar(this.#env, 'LEAF_REMOTE_CAS_TTL_MS', this.#platform);
    const envCasTtlMs = rawCasTtlMs ? Number.parseInt(rawCasTtlMs, 10) : NaN;
    const effectiveCasTtlMs =
      opts.remoteCasBlobTtlMs !== undefined
        ? opts.remoteCasBlobTtlMs
        : Number.isFinite(envCasTtlMs) && envCasTtlMs > 0
          ? envCasTtlMs
          : undefined;
    const rawCasMaxBytes = readEnvVar(this.#env, 'LEAF_REMOTE_CAS_MAX_BYTES', this.#platform);
    const envCasMaxBytes = rawCasMaxBytes ? Number.parseInt(rawCasMaxBytes, 10) : NaN;
    const effectiveCasMaxBytes =
      opts.remoteCasBlobMaxBytes !== undefined
        ? opts.remoteCasBlobMaxBytes
        : Number.isFinite(envCasMaxBytes) && envCasMaxBytes > 0
          ? envCasMaxBytes
          : undefined;
    this.#remoteCasBlobGcOpts = {
      ...(effectiveCasTtlMs !== undefined ? { ttlMs: effectiveCasTtlMs } : {}),
      ...(effectiveCasMaxBytes !== undefined ? { maxTotalBytes: effectiveCasMaxBytes } : {}),
    };
    const rawCasGcIntervalMs = readEnvVar(this.#env, 'LEAF_REMOTE_CAS_GC_INTERVAL_MS', this.#platform);
    const envCasGcIntervalMs = rawCasGcIntervalMs ? Number.parseInt(rawCasGcIntervalMs, 10) : NaN;
    this.#remoteCasBlobGcIntervalMs =
      opts.remoteCasBlobGcIntervalMs !== undefined
        ? Math.max(0, Math.floor(opts.remoteCasBlobGcIntervalMs))
        : Number.isFinite(envCasGcIntervalMs) && envCasGcIntervalMs >= 0
          ? Math.floor(envCasGcIntervalMs)
          : 10 * 60_000;
    // Ensure the watched parent exists before IdentityFileWatcher starts. This lets fs.watch
    // handle first-time pairing immediately while its 30s stat fallback remains available for
    // filesystems that drop events.
    try {
      fs.mkdirSync(path.dirname(paths.identityPath), { recursive: true, mode: 0o700 });
    } catch {
      // The fallback poller retries when the parent becomes available.
    }
    this.#identityWatcher = new IdentityFileWatcher({
      identityPath: paths.identityPath,
      platform: this.#platform,
      pollIntervalMs,
      watchCliLocks: true,
      onPoll: () => this.#checkLeaseOwner(),
      onChange: () => {
        void this.#reconcileIdentityFromDisk();
      },
    });

    const coldCaps = loadColdStartCapabilities(
      paths.configPath,
      opts.capabilities,
      this.#env,
      this.#onError,
    );
    this.#cachedCapabilities = coldCaps.capabilities
      ? sanitizePlatformCapabilities(coldCaps.capabilities, { platform: this.#platform, arch: process.arch })
      : undefined;
    this.#cachedManifestRev = coldCaps.manifestRev;
    this.#cachedManifest = coldCaps.capabilityManifest;

    this.wssClient = this.#buildWssClientFacade();

    const resolved = resolveInitialSupervisorIdentity(opts, this.#env, this.#platform, this.#onError);
    this.#watchIdentity = resolved.watchIdentity;
    this.#pinnedWsUrl = resolved.pinnedWsUrl;
    this.#pinnedNodeId = resolved.pinnedNodeId;
    this.#nodeId = resolved.nodeId;
    this.#url = resolved.url;
    this.#baseUrl = resolved.authSpec?.baseUrl ?? '';
    this.#identityWatcher.refreshStatSignature();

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
    if (this.#owner === 'cli-online') return '由本机 CLI 节点接管在线';
    if (this.#owner === 'cli-connecting') return '本机 CLI 节点连接中';
    return undefined;
  }

  isConnected(): boolean {
    return this.#owner === 'cli-online' || (this.#client?.isConnected() ?? false);
  }

  get childConnection(): ChildNodeConnectionStatus | null {
    if (this.#closed || !this.#url || !this.#nodeId || this.#childState === null) return null;
    const owner: 'desktop' | 'cli' =
      this.#owner === 'cli-online' || this.#owner === 'cli-connecting' ? 'cli' : 'desktop';
    const state: ChildNodeConnectionState =
      this.#owner === 'cli-online'
        ? 'connected'
        : this.#owner === 'cli-connecting'
          ? 'connecting'
          : this.#owner === 'other-desktop'
            ? 'disconnected'
            : this.#client?.isConnected()
              ? 'connected'
              : this.#childState;
    const reason =
      state === 'connected' || state === 'connecting'
        ? undefined
        : this.#owner === 'other-desktop'
          ? 'other_desktop_active'
          : this.#childReason || undefined;
    return {
      state,
      nodeId: this.#nodeId,
      ...(this.#baseUrl ? { baseUrl: this.#baseUrl } : {}),
      wsUrl: this.#url,
      owner,
      ...(reason ? { reason } : {}),
    };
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
    const available = online && !this.#cachedDraining;
    return {
      online,
      canRunRemoteTurn: available && (this.#client?.getRuntimes() ?? []).some(r => r.health === 'healthy' && r.availableConcurrency > 0),
      // This sidecar has no build runner. The standalone node daemon owns builds.
      canBuild: false,
      buildReason: 'desktop_build_runner_unconfigured',
    };
  }

  attachHost(host: DesktopSidecarHost): void {
    this.#unsubscribeScan?.();
    this.#host = host;
    this.#unsubscribeScan = host.subscribe(event => {
      if (event.type === 'scan') void this.#discovery?.refresh('scan');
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
      this.#identityWatcher.start();
      void this.#reconcileIdentityFromDisk();
    }
    this.#sweepExpiredWorkspaces();
    if (this.#remoteWorkspaceGcIntervalMs > 0 && this.#workspaceGcTimer === null) {
      this.#workspaceGcTimer = setInterval(() => {
        this.#sweepExpiredWorkspaces();
      }, this.#remoteWorkspaceGcIntervalMs);
      this.#workspaceGcTimer.unref?.();
    }
    this.#sweepExpiredCasBlobs();
    if (this.#remoteCasBlobGcIntervalMs > 0 && this.#casBlobGcTimer === null) {
      this.#casBlobGcTimer = setInterval(() => {
        this.#sweepExpiredCasBlobs();
      }, this.#remoteCasBlobGcIntervalMs);
      this.#casBlobGcTimer.unref?.();
    }
    if (this.#staticAuth) {
      this.#childState = 'connecting';
      this.#childReason = null;
      this.#syncHostState();
      this.#reconcilePromise = this.#createClient(this.#staticAuth, null).then(async client => {
        if (this.#closed) return this.#closeClientTracked(client, 'desktop_sidecar_shutdown');
        this.#client = client;
        this.#connectClient(client);
        if (this.#envHydratedPending) {
          void this.notifyEnvHydrated();
        }
      }).catch(err => this.#onError?.(err));
    }
  }

  /**
   * Notifies the supervisor that `this.#env` (`process.env`) has been hydrated or updated in-place
   * after startup (e.g. delayed login-shell completion or background shell env recovery).
   * Immediately re-probes remote-turn drivers and `git-sync:v1` without waiting for the 15s
   * periodic heartbeat or 1s background cooldown, pushing any capability change over `/ws/node`.
   */
  notifyEnvHydrated(): Promise<void> {
    if (this.#closed) return Promise.resolve();
    if (!this.#client) {
      this.#envHydratedPending = true;
      return Promise.resolve();
    }
    if (!this.#discovery) {
      if (this.#activateDiscovery) {
        return this.#activateDiscovery('env');
      }
      this.#envHydratedPending = true;
      return Promise.resolve();
    }
    this.#envHydratedPending = false;
    return this.#discovery.refresh('env');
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
      void this.#reconcileIdentityFromDisk();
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
    return await new Promise<ControlHelloAckFrame>((resolve, reject) => {
      const waiter: StandbyConnectWaiter = {
        resolve,
        reject,
        timer: setTimeout(() => {
          this.#connectWaiters = this.#connectWaiters.filter((w) => w !== waiter);
          reject(new Error(`Timed out waiting for control.hello_ack after ${timeoutMs}ms`));
        }, Math.max(50, timeoutMs)),
      };
      waiter.timer.unref?.();
      this.#connectWaiters.push(waiter);
    });
  }

  async close(
    reason = 'desktop_sidecar_shutdown',
    closeOpts?: DesktopNodeWssSupervisorCloseOptions,
  ): Promise<void> {
    if (this.#closePromise) return await this.#closePromise;
    this.#closed = true;
    this.#unsubscribeScan?.();
    if (this.#workspaceGcTimer !== null) {
      clearInterval(this.#workspaceGcTimer);
      this.#workspaceGcTimer = null;
    }
    if (this.#casBlobGcTimer !== null) {
      clearInterval(this.#casBlobGcTimer);
      this.#casBlobGcTimer = null;
    }
    this.#identityWatcher.stop();
    clearInterval(this.#cliLeaseTimer);
    this.#rejectConnectWaiters(new Error('DesktopNodeWssSupervisor is closed'));
    this.#closePromise = (async () => {
      const active = this.#client;
      this.#client = null;
      this.#activeIdentityKey = null;
      this.#lastHelloAck = null;
      if (active) {
        if (active.isConnected()) {
          active.setDraining(true, reason);
          const isRevoked = reason.toLowerCase().includes('credential_revoked');
          const hasExplicitBudget =
            closeOpts?.maxDrainBudgetMs !== undefined && Number.isFinite(closeOpts.maxDrainBudgetMs);
          const overallDeadline = hasExplicitBudget
            ? Date.now() + Math.max(0, Math.floor(closeOpts!.maxDrainBudgetMs!))
            : null;
          const baseHbTimeoutMs = isRevoked
            ? 250
            : Math.min(DEFAULT_WSS_DRAIN_HEARTBEAT_MAX_MS, Math.max(250, this.#drainGraceMs));
          const hbTimeoutMs =
            overallDeadline !== null
              ? Math.max(0, Math.min(baseHbTimeoutMs, overallDeadline - Date.now()))
              : baseHbTimeoutMs;
          if (hbTimeoutMs > 0) {
            await active.sendHeartbeatNow('draining', reason, hbTimeoutMs).catch(() => false);
          }
          if (!isRevoked && this.#drainGraceMs > 0) {
            const flushDeadline =
              overallDeadline !== null
                ? Math.min(Date.now() + this.#drainGraceMs, overallDeadline)
                : Date.now() + this.#drainGraceMs;
            while (
              active.isConnected() &&
              (active.getActiveTurnCount() > 0 || active.getPendingCompletionCount() > 0) &&
              Date.now() < flushDeadline
            ) {
              await new Promise<void>((r) => setTimeout(r, 25));
            }
          }
        }
        await this.#closeClientTracked(active, reason);
      }
      if (this.#reconcilePromise) {
        await this.#reconcilePromise.catch(() => {});
      }
      if (this.#client) {
        const leftover = this.#client;
        this.#client = null;
        this.#activeIdentityKey = null;
        this.#lastHelloAck = null;
        await this.#closeClientTracked(leftover, reason);
      }
      if (this.#closingClients.size > 0) {
        await Promise.allSettled([...this.#closingClients]);
      }
      this.#lease?.close();
      this.#lease = undefined;
      this.#owner = undefined;
      this.#childState = null;
      this.#childReason = null;
      this.#syncHostState();
    })();
    return await this.#closePromise;
  }

  #buildWssClientFacade(): NonNullable<DesktopSidecarHostOptions['wssClient']> {
    return {
      updateCapabilities: (update) => {
        const mergedCapabilities =
          update.capabilities !== undefined
            ? sanitizePlatformCapabilities(
                mergeAdvertisedCapabilities(update.capabilities, this.#opts.capabilities) ?? [],
                { platform: this.#platform, arch: process.arch },
              )
            : undefined;
        if (mergedCapabilities !== undefined) this.#cachedCapabilities = mergedCapabilities;
        if (update.manifestRev !== undefined) this.#cachedManifestRev = update.manifestRev;
        if (update.capabilityManifest !== undefined) {
          this.#cachedManifest = structuredClone(update.capabilityManifest);
        }
        this.#client?.updateCapabilities({ ...this.#wireCapabilities(), manifestRev: update.manifestRev });
      },
      flushHeartbeat: (flushOpts) => {
        if (flushOpts?.status === 'draining') {
          this.#cachedDraining = true;
          this.#cachedDrainReason = flushOpts.drainReason?.trim() || this.#cachedDrainReason;
        } else if (flushOpts?.status === 'online') {
          this.#cachedDraining = false;
          this.#cachedDrainReason = undefined;
        }
        return this.#client ? this.#client.flushHeartbeat(flushOpts) : Promise.resolve(false);
      },
      setDraining: (draining, reason) => {
        this.#cachedDraining = draining;
        this.#cachedDrainReason = draining ? reason?.trim() || undefined : undefined;
        this.#client?.setDraining(draining, reason);
      },
      abortActiveTurns: (reason) => (this.#client ? this.#client.abortActiveTurns(reason) : []),
      getActiveTurnCount: () => this.getActiveTurnCount(),
      getPendingCompletionCount: () => this.getPendingCompletionCount(),
    };
  }

  #closeClientTracked(client: LeafNodeClient, reason: string): Promise<void> {
    this.#discovery?.close();
    this.#discovery = undefined;
    this.#activateDiscovery = undefined;
    const p = client.close(reason).catch(() => {});
    this.#closingClients.add(p);
    void p.finally(() => {
      this.#closingClients.delete(p);
    });
    return p;
  }

  // Keep the full, clamped config for recovery. Only the view sent over WSS is
      // Intersected with current availability without rewriting persisted state.
  #wireCapabilities(remote = this.#discovery?.snapshot) {
    const manifest = structuredClone(this.#cachedManifest);
    let caps = this.#cachedCapabilities;
    if (remote) {
      const ids = new Set(remote.drivers.map(driver => driver.id));
      const grants = manifest?.turnCapabilities;
      if (manifest && grants && typeof grants === 'object') {
        manifest.turnCapabilities = Object.fromEntries(Object.entries(grants).filter(([id]) => ids.has(id)));
      }
      caps = caps?.filter(cap => {
        const [kind, id] = cap.split(':');
        return (kind !== 'cli' && kind !== 'cli-auth') || !desktopDrivers.has(id) || ids.has(id);
      });
      const tiers = manifest?.tiers as { tier1Safe?: boolean } | undefined;
      if (manifest && Array.isArray(manifest.localModels) && tiers?.tier1Safe) {
        manifest.localModels = remote.localModels;
        caps = mergeAdvertisedCapabilities(
          (caps ?? []).filter(cap => !cap.startsWith('local-model:')),
          localModelCapabilities(remote.localModels),
        );
      }
    }
    return { capabilities: caps, capabilityManifest: manifest };
  }

  async #awaitEnvReadyForInitialProbe(signal: AbortSignal): Promise<void> {
    if (!this.#envReady || this.#envReadySettled || this.#envReadyTimedOut || this.#closed || signal.aborted) {
      return;
    }
    if (this.#envReadyTimeoutMs <= 0) {
      this.#envReadyTimedOut = true;
      return;
    }
    const outcome = await new Promise<'ready' | 'timeout' | 'aborted'>((resolve) => {
      const onAbort = () => {
        clearTimeout(timer);
        resolve('aborted');
      };
      const timer = setTimeout(() => {
        signal.removeEventListener('abort', onAbort);
        resolve('timeout');
      }, this.#envReadyTimeoutMs);
      timer.unref?.();
      signal.addEventListener('abort', onAbort, { once: true });
      const onSettled = () => {
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        resolve('ready');
      };
      void this.#envReady!.then(onSettled, onSettled);
    });
    if (outcome === 'ready') {
      this.#envReadySettled = true;
    } else if (outcome === 'timeout' && !this.#envReadySettled) {
      this.#envReadyTimedOut = true;
    }
  }

  #runtimeDiscovery(cli: DesktopCli): RuntimeDiscovery {
    const controller = new AbortController();
    let snapshot: RemoteSnapshot | undefined;
    let running: Promise<void> | undefined;
    let queued = false;
    let lastProbe = -Infinity;
    let beforeConnectDepth = 0;
    let pendingConnectedFlush = false;
    let connectGeneration = 0;
    const probe = async (client: LeafNodeClient, waitEnvReady: boolean) => {
      if (waitEnvReady) {
        await this.#awaitEnvReadyForInitialProbe(controller.signal);
        if (controller.signal.aborted || this.#closed || this.#client !== client) return;
      }
      do {
        queued = false;
        lastProbe = performance.now();
        const { drivers, features, localModels } = await cli.discoverRemoteTurnCapabilities(desktopDrivers, {
          env: this.#env, platform: this.#platform, homeDir: this.#opts.homeDir,
          signal: controller.signal,
          runCommand: this.#opts.remoteTurnCommandProbe, fetchFn: this.#opts.remoteTurnFetch,
        });
        if (controller.signal.aborted || this.#closed || this.#client !== client) return;
        // A scan, env hydration, or wake during a slow inspection can supersede its results.
        if (queued) continue;
        const next = { drivers, features, localModels };
        if (isDeepStrictEqual(snapshot, next)) return;
        client.updateCapabilities(this.#wireCapabilities(next));
        snapshot = next;
        if (client.isConnected()) {
          pendingConnectedFlush = false;
          void client.flushHeartbeat({ immediate: true, includeManifest: true }).catch(err => this.#onError?.(err));
        } else if (beforeConnectDepth === 0) {
          pendingConnectedFlush = true;
        }
      } while (queued);
    };
    const refresh: RuntimeDiscovery['refresh'] = async (trigger) => {
      if (!this.#client || this.#closed || controller.signal.aborted) return;
      if (running) {
        if (trigger !== 'background') queued = true;
        return running;
      }
      // Bound CLI launches on rapid transport retries and short heartbeat intervals.
      if (trigger === 'background' && performance.now() - lastProbe < 1_000) return;
      const waitEnvReady = trigger === 'connect' && !this.#envReadySettled && !this.#envReadyTimedOut;
      running = probe(this.#client, waitEnvReady).catch(err => this.#onError?.(err)).finally(() => { running = undefined; });
      return running;
    };
    return {
      get snapshot() { return snapshot; },
      close: () => controller.abort(),
      beforeConnect: async (attempt) => {
        const gen = ++connectGeneration;
        beforeConnectDepth += 1;
        try {
          await refresh(attempt > 1 ? 'background' : 'connect');
          if (gen === connectGeneration && beforeConnectDepth === 1 && !running) {
            pendingConnectedFlush = false;
          }
        } finally {
          beforeConnectDepth -= 1;
        }
      },
      refresh,
      flushPendingOnConnected: () => {
        if (!pendingConnectedFlush || controller.signal.aborted || this.#closed) return;
        const active = this.#client;
        if (!active || !active.isConnected()) return;
        pendingConnectedFlush = false;
        void active.flushHeartbeat({ immediate: true, includeManifest: true }).catch(err => this.#onError?.(err));
      },
    };
  }

  async #ensureWorkspaceManager(
    cliModule?: Awaited<ReturnType<typeof loadDesktopCliRemoteModule>>,
  ): Promise<RemoteCasWorkspaceManager> {
    if (this.#workspaceManager) return this.#workspaceManager;
    if (!this.#workspaceManagerPromise) {
      this.#workspaceManagerPromise = (async () => {
        const cli = cliModule ?? (await loadDesktopCliRemoteModule());
        const mgr = new cli.RemoteCasWorkspaceManager(
          this.#casDataDir,
          this.#remoteWorkspaceTtlMs !== undefined ? { ttlMs: this.#remoteWorkspaceTtlMs } : undefined,
        );
        this.#workspaceManager = mgr;
        return mgr;
      })().catch((err) => {
        this.#workspaceManagerPromise = null;
        throw err;
      });
    }
    return this.#workspaceManagerPromise;
  }

  #canSweep(): boolean {
    return !this.#closed && (this.#owner === undefined || this.#owner === 'desktop');
  }

  #sweepExpiredWorkspaces(): void {
    if (!this.#canSweep()) return;
    const sweep = (manager: RemoteCasWorkspaceManager): void => {
      if (!this.#canSweep()) return;
      const now = Date.now();
      try { manager.sweepExpired(now); } catch { /* best-effort workspace GC */ }
      try { manager.sweepOrphanTurnDirs(now); } catch { /* best-effort staging GC */ }
    };
    if (this.#workspaceManager) return sweep(this.#workspaceManager);
    if (!fs.existsSync(this.#remoteWorkspaceRootDir) &&
        !fs.existsSync(path.join(this.#casDataDir, 'remote-turns'))) return;
    void this.#ensureWorkspaceManager().then(sweep).catch(() => { /* best-effort TTL GC */ });
  }

  #sweepExpiredCasBlobs(): void {
    if (!this.#canSweep()) return;
    const store =
      (this.#client ? this.#clientBlobStores.get(this.#client) : undefined) ??
      (fs.existsSync(this.#casBlobsRootDir)
        ? (this.#fallbackCasBlobStore ??= new LocalCasBlobStore({ rootDir: this.#casBlobsRootDir }))
        : null);
    if (!store) return;
    const protectedSha256 = this.#activeTurnBlobs.collectProtectedSha256(store);
    try {
      store.sweepGc({
        now: Date.now(),
        ...this.#remoteCasBlobGcOpts,
        ...(protectedSha256.size > 0 ? { protectedSha256 } : {}),
      });
    } catch { /* best-effort CAS blob GC */ }
  }

  async #createClient(spec: ClientAuthSpec, identityKey: string | null): Promise<LeafNodeClient> {
    const { onTurn, executeRemoteTurn, createRemoteExecutor, useDefaultRemoteExecutor, runtimes } = this.#opts;
    const needsCliModule = !onTurn && Boolean(executeRemoteTurn || createRemoteExecutor || useDefaultRemoteExecutor);
    // Construct the lightweight WSS client before loading the CLI graph. The sidecar must
    // establish its control-plane session within the bounded cold-start budget, even when the
    // CLI's transitive backend graph takes several seconds to load.
    let isDefaultExecutor =
      !onTurn &&
      !executeRemoteTurn &&
      Boolean(
        useDefaultRemoteExecutor && !createRemoteExecutor,
      );
    const hasExecutor = Boolean(onTurn || executeRemoteTurn || createRemoteExecutor || useDefaultRemoteExecutor);
    let discovery: RuntimeDiscovery | undefined;
    let transport: Awaited<ReturnType<typeof buildDesktopRemoteTransport>> | undefined;
    let transportPromise: Promise<typeof transport> | undefined;
    // Direct supervisor users without a startup env gate retain eager discovery semantics.
    // Only the real sidecar path with envReady needs the deferred cold-start import.
    if ((!isDefaultExecutor || !this.#envReady) && needsCliModule) {
      const cli = await loadDesktopCliRemoteModule();
      if (createRemoteExecutor) {
        isDefaultExecutor = !onTurn && !executeRemoteTurn && createRemoteExecutor === cli.createDefaultRemoteCasTurnExecutor;
      }
      if (isDefaultExecutor) discovery = this.#runtimeDiscovery(cli);
      const workspaceManager = this.#workspaceManager ?? await this.#ensureWorkspaceManager(cli);
      transport = await buildDesktopRemoteTransport({
        spec,
        casDataDir: this.#casDataDir,
        configPath: this.#configPath,
        platform: this.#platform,
        env: this.#env,
        workspaceManager,
        executeRemoteTurn: this.#opts.executeRemoteTurn,
        createRemoteExecutor: this.#opts.createRemoteExecutor,
        useDefaultRemoteExecutor,
        cliModule: cli,
      });
    }
    const ensureTransport = (): Promise<typeof transport> => {
      if (!transportPromise) {
        transportPromise = (async () => {
          const cli = needsCliModule ? await loadDesktopCliRemoteModule() : undefined;
          const workspaceManager =
            this.#workspaceManager ?? (needsCliModule ? await this.#ensureWorkspaceManager(cli) : null);
          transport = await buildDesktopRemoteTransport({
            spec,
            casDataDir: this.#casDataDir,
            configPath: this.#configPath,
            platform: this.#platform,
            env: this.#env,
            ...(workspaceManager ? { workspaceManager } : {}),
            executeRemoteTurn: this.#opts.executeRemoteTurn,
            createRemoteExecutor: this.#opts.createRemoteExecutor,
            useDefaultRemoteExecutor,
            cliModule: cli,
          });
          return transport;
        })();
      }
      return transportPromise;
    };
    const nodeIdentity = resolveNodeBuildIdentity(this.#opts, this.#env, readDesktopPackageVersion());
    let activateDiscovery: ((trigger?: 'connect' | 'env') => Promise<void>) | undefined;
    const client: LeafNodeClient = new LeafNodeClient({
      nodeId: spec.nodeId,
      url: spec.wsUrl,
      ...(nodeIdentity.appVersion !== undefined ? { appVersion: nodeIdentity.appVersion } : {}),
      ...(nodeIdentity.nodeSha !== undefined ? { nodeSha: nodeIdentity.nodeSha } : {}),
      ...(spec.privateKeyPem ? { privateKeyPem: spec.privateKeyPem } : spec.authToken ? { authToken: spec.authToken } : {}),
      placement: 'desktop',
      transportMode: 'remote-cas',
      ...(isDefaultExecutor ? {
        // Preserve the bounded cold-start gate even though discovery itself is activated after
        // the client is constructed. This keeps initial hello timing deterministic while the
        // expensive CLI import runs in parallel.
        beforeConnect: async (attempt) => {
          await this.#awaitEnvReadyForInitialProbe(new AbortController().signal);
          // If the CLI graph loaded during the env gate, retain the original behavior and
          // include the first capability probe in node.hello. Slow imports fall through with
          // the intentionally empty cold-start view and refresh after connection.
          if (!discovery && this.#envReadySettled) {
            try {
              const cli = await loadDesktopCliRemoteModule();
              if (!this.#closed && this.#client === client) {
                if (!discovery) {
                  discovery = this.#runtimeDiscovery(cli);
                  this.#discovery = discovery;
                }
                this.#activateDiscovery = undefined;
              }
            } catch (err) {
              this.#onError?.(err);
            }
          }
          if (discovery) await discovery.beforeConnect(attempt);
        },
        onPeriodicHeartbeat: () => { void discovery?.refresh('background'); },
        getFeatures: () => [...(discovery?.snapshot?.features ?? ['remote-turn-policy'])],
        // The desktop concurrency limit is shared across all discovered drivers.
        getRuntimes: () => {
          const free = Math.max(0, DESKTOP_DEFAULT_MAX_CONCURRENCY - client.getActiveTurnCount());
          return (discovery?.snapshot?.drivers ?? []).map(driver => ({
            agentType: driver.id, sandboxModes: driver.sandboxModes, health: 'healthy' as const,
            maxConcurrency: DESKTOP_DEFAULT_MAX_CONCURRENCY, availableConcurrency: free,
          }));
        },
      } : {
        runtimes: resolveDesktopRuntimes(runtimes, hasExecutor).map(runtime =>
          hasExecutor ? runtime : { ...runtime, availableConcurrency: 0, health: 'unavailable' as const }),
      }),
      // Default executor capabilities are loaded asynchronously and clamped by discovery. Do
      // not send stale persisted CLI grants in the initial hello before that probe completes.
      ...(isDefaultExecutor
        ? { capabilities: [] }
        : this.#cachedCapabilities !== undefined
          ? { capabilities: [...this.#cachedCapabilities] }
          : {}),
      ...(this.#cachedManifestRev !== undefined ? { manifestRev: this.#cachedManifestRev } : {}),
      ...(this.#cachedManifest !== undefined ? { capabilityManifest: this.#cachedManifest } : {}),
      ...(this.#cachedDraining ? { status: 'draining' as const } : {}),
      ...(this.#opts.reconnectBaseMs !== undefined ? { reconnectBaseMs: this.#opts.reconnectBaseMs } : {}),
      ...(this.#opts.reconnectMaxMs !== undefined ? { reconnectMaxMs: this.#opts.reconnectMaxMs } : {}),
      ...(this.#opts.heartbeatIntervalMs !== undefined ? { heartbeatIntervalMs: this.#opts.heartbeatIntervalMs } : {}),
      ...(this.#opts.worktreeDisconnectGraceMs !== undefined
        ? { worktreeDisconnectGraceMs: this.#opts.worktreeDisconnectGraceMs }
        : {}),
      onWorkspaceCleanup: (frame) => {
        const cleanupArgs = {
          actorId: frame.actorId,
          ...(frame.issueId ? { issueId: frame.issueId } : {}),
        };
        if (this.#workspaceManager) {
          try {
            this.#workspaceManager.cleanupWorkspace(cleanupArgs);
          } catch (err) {
            this.#onError?.(err);
          }
          this.#opts.onWorkspaceCleanup?.(frame);
          return;
        }
        if (!fs.existsSync(this.#remoteWorkspaceRootDir)) {
          this.#opts.onWorkspaceCleanup?.(frame);
          return;
        }
        void this.#ensureWorkspaceManager()
          .then((mgr) => {
            try {
              mgr.cleanupWorkspace(cleanupArgs);
            } catch (err) {
              this.#onError?.(err);
            }
            this.#opts.onWorkspaceCleanup?.(frame);
          })
          .catch((err) => {
            this.#onError?.(err);
            this.#opts.onWorkspaceCleanup?.(frame);
          });
      },
      onTurn: async (turn, signal) => {
        this.#host?.notifyActiveTasksChanged();
        const releasePinned = this.#activeTurnBlobs.pin(turn);
        try {
          if (this.#opts.onTurn) {
            return await this.#opts.onTurn(turn, signal);
          }
          const activeTransport = transport ?? await ensureTransport();
          if (!activeTransport) return { outcome: 'error', error: 'desktop_turn_executor_unconfigured' };
          try {
            const prepared = await activeTransport.prepareTurn(turn, signal);
            if (signal.aborted) return { outcome: 'cancelled' };
            const outcome = await activeTransport.executeTurn(turn, prepared, signal, {
              isConnected: () => client.isConnected(),
              onProgress: (status, summary) => {
                client.sendTurnProgress(turn.turnId, turn.leaseEpoch, status, summary, turn.traceparent);
              },
            });
            return await activeTransport.finalizeTurn(turn, outcome);
          } catch (err) {
            if (signal.aborted) return { outcome: 'cancelled' };
            return { outcome: 'error', error: sanitizeFreeText(err instanceof Error ? err.message : String(err)) };
          }
        } finally {
          releasePinned();
          // Run after LeafNodeClient.finishLocalTurn removes `turn.turnId` from `activeTurns`.
          setImmediate(() => {
            this.#host?.notifyActiveTasksChanged();
          }).unref?.();
        }
      },
      onConnected: (ack) => {
        if (this.#closed || this.#client !== client) return;
        this.#lastHelloAck = ack;
        this.#childState = 'connected';
        this.#childReason = null;
        this.#syncHostState();
        discovery?.flushPendingOnConnected();
        if (isDefaultExecutor && this.#envReadyTimedOut && !discovery) {
          setImmediate(() => activateDiscovery?.()).unref?.();
        }
        this.#opts.onConnected?.(ack);
        this.#resolveConnectWaiters(ack);
      },
      onConnectError: (reason) => {
        if (this.#closed || this.#client !== client) return;
        this.#childState = 'reconnecting';
        this.#childReason = sanitizeFreeText(reason) || null;
        this.#syncHostState();
      },
      onDisconnected: (reason) => {
        if (this.#client !== client) return;
        this.#lastHelloAck = null;
        const isRevoked = reason.toLowerCase().includes('credential_revoked');
        this.#childState = isRevoked ? 'disconnected' : 'reconnecting';
        this.#childReason = sanitizeFreeText(reason) || null;
        this.#syncHostState();
        this.#opts.onDisconnected?.(reason);
        if (this.#watchIdentity && !this.#closed) {
          if (isRevoked && identityKey) {
            this.#revokedIdentityKey = identityKey;
          }
          void this.#reconcileIdentityFromDisk();
        }
      },
    });
    // Activate discovery after the client exists. Its first probe still waits for envReady,
    // while the WSS handshake proceeds immediately with an intentionally empty capability view.
    if (isDefaultExecutor && this.#envReady && !discovery) {
      // Defer the expensive CLI module evaluation until after the first WSS handshake has
      // started. Import evaluation can occupy the event loop for multiple seconds on a cold
      // filesystem and would otherwise defeat the bounded fast-start gate above.
      let activationPromise: Promise<void> | undefined;
      activateDiscovery = (trigger = 'connect') => {
        if (discovery) {
          const nextTrigger = this.#envHydratedPending ? 'env' : trigger;
          this.#envHydratedPending = false;
          return discovery.refresh(nextTrigger);
        }
        if (trigger === 'env') {
          this.#envHydratedPending = true;
        }
        activationPromise ??= loadDesktopCliRemoteModule().then(cli => {
          if (this.#closed || this.#client !== client) return;
          if (!discovery) {
            discovery = this.#runtimeDiscovery(cli);
            this.#discovery = discovery;
          }
          this.#activateDiscovery = undefined;
          const nextTrigger = this.#envHydratedPending ? 'env' : trigger;
          this.#envHydratedPending = false;
          return discovery.refresh(nextTrigger);
        }).catch(err => this.#onError?.(err));
        return activationPromise;
      };
      this.#activateDiscovery = activateDiscovery;
    } else {
      this.#discovery = discovery;
      this.#activateDiscovery = undefined;
    }
    if (transport) {
      this.#clientBlobStores.set(client, transport.blobStore);
      transport.attachClient(client);
    }
    if (this.#cachedDraining) {
      client.setDraining(true, this.#cachedDrainReason);
    }
    return client;
  }

  #connectClient(client: LeafNodeClient): void {
    void client.connect(this.#connectTimeoutMs).catch((err: unknown) => {
      if (!this.#closed && this.#client === client) {
        this.#onError?.(err);
      }
    });
  }

  #resolveConnectWaiters(ack: ControlHelloAckFrame): void {
    const waiters = this.#connectWaiters;
    this.#connectWaiters = [];
    for (const w of waiters) {
      clearTimeout(w.timer);
      w.resolve(ack);
    }
  }

  #rejectConnectWaiters(err: Error): void {
    const waiters = this.#connectWaiters;
    this.#connectWaiters = [];
    for (const w of waiters) {
      clearTimeout(w.timer);
      w.reject(err);
    }
  }

  async #dropIdentity(reason: string): Promise<void> {
    await this.#teardownCurrentClient(reason);
    this.#lease?.close();
    this.#lease = undefined;
    this.#owner = undefined;
    this.#url = '';
    this.#baseUrl = '';
    this.#childState = null;
    this.#childReason = null;
    this.#syncHostState();
  }

  async #drainClientForHandoff(client: LeafNodeClient, reason: string): Promise<'ready' | 'aborted_by_cli'> {
    client.setDraining(true, reason);
    const hasWork = () => client.getActiveTurnCount() > 0 || client.getPendingCompletionCount() > 0;
    if (!hasWork() || this.#handoffDrainGraceMs <= 0) {
      return 'ready';
    }
    if (client.isConnected()) {
      const hbTimeoutMs = Math.min(1_000, Math.max(250, this.#handoffDrainGraceMs));
      await client.sendHeartbeatNow('draining', reason, hbTimeoutMs).catch(() => false);
    }
    const deadline = Date.now() + this.#handoffDrainGraceMs;
    while (!this.#closed && this.#client === client && hasWork() && Date.now() < deadline) {
      if (this.#revokedIdentityKey !== null && this.#revokedIdentityKey === this.#activeIdentityKey) {
        break;
      }
      if (this.#lease) {
        try {
          if (this.#lease.owner() === 'desktop') {
            client.setDraining(this.#cachedDraining, this.#cachedDrainReason);
            if (client.isConnected()) {
              void client
                .sendHeartbeatNow(
                  this.#cachedDraining ? 'draining' : 'online',
                  this.#cachedDrainReason,
                  1_000,
                )
                .catch(() => false);
            }
            return 'aborted_by_cli';
          }
        } catch {
          // Proceed with normal handoff teardown if lock probe fails.
        }
      }
      await new Promise<void>((r) => setTimeout(r, 25));
    }
    return 'ready';
  }

  async #teardownCurrentClient(reason: string): Promise<void> {
    const old = this.#client;
    if (!old) return;
    this.#client = null;
    this.#activeIdentityKey = null;
    this.#lastHelloAck = null;
    await this.#closeClientTracked(old, reason);
    this.#syncHostState();
  }

  #checkLeaseOwner(): void {
    if (this.#closed || this.#reconcileRunning) return;
    try {
      if (this.#lease?.owner() !== this.#owner) void this.#reconcileIdentityFromDisk();
    } catch (err) {
      this.#onError?.(err);
    }
  }

  #reconcileIdentityFromDisk(): Promise<void> {
    if (this.#closed) return this.#reconcilePromise ?? Promise.resolve();
    if (this.#reconcileRunning) {
      this.#reconcileQueued = true;
      return this.#reconcilePromise ?? Promise.resolve();
    }
    this.#reconcileRunning = true;
    const run = (async () => {
      try {
        do {
          this.#reconcileQueued = false;
          if (this.#closed) return;
          this.#identityWatcher.refreshStatSignature();
          let paired: PersistedRemoteNodeIdentity | null = null;
          try {
            paired = loadRemoteNodeIdentity({
              dataDir: this.#opts.dataDir,
              identityPath: this.#opts.identityPath,
              homeDir: this.#opts.homeDir,
              platform: this.#platform,
              env: this.#env,
            });
          } catch (err: unknown) {
            this.#onError?.(err);
            continue;
          }

          if (!paired) {
            this.#revokedIdentityKey = null;
            if (this.#lease || this.#childState !== null) await this.#dropIdentity('identity_deleted');
            continue;
          }

          try {
            validatePinnedIdentity(paired, this.#pinnedWsUrl, this.#pinnedNodeId);
          } catch (err: unknown) {
            this.#onError?.(err);
            await this.#dropIdentity('identity_mismatch');
            this.#nodeId = paired.nodeId;
            this.#url = paired.wsUrl;
            this.#baseUrl = paired.baseUrl;
            this.#childState = 'disconnected';
            this.#childReason = 'identity_mismatch';
            this.#syncHostState();
            continue;
          }

          if (this.#lease && (paired.nodeId !== this.#nodeId || paired.wsUrl !== this.#url)) {
            await this.#dropIdentity('identity_rotated');
            if (this.#closed) return;
          }
          let nextOwner: ReturnType<DesktopIdentityLease['owner']>;
          try {
            this.#lease ??= new DesktopIdentityLease(this.#identityPath, paired.wsUrl, paired.nodeId);
            nextOwner = this.#lease.owner();
          } catch (err) {
            this.#onError?.(err);
            await this.#dropIdentity('identity_lock_failed');
            this.#nodeId = paired.nodeId;
            this.#url = paired.wsUrl;
            this.#baseUrl = paired.baseUrl;
            this.#childState = 'disconnected';
            this.#childReason = 'identity_lock_failed';
            this.#syncHostState();
            continue;
          }
          if (nextOwner !== 'desktop') {
            if (!this.#client) {
              // Update ownership synchronously before any await so standby startup GC sees non-ownership immediately.
              this.#owner = nextOwner;
              this.#lease.release();
            } else {
              const drainOutcome = await this.#drainClientForHandoff(this.#client, 'local_identity_handoff');
              if (this.#closed) return;
              if (drainOutcome === 'aborted_by_cli') {
                this.#owner = 'desktop';
                this.#syncHostState();
                continue;
              }
              await this.#teardownCurrentClient('local_identity_handoff');
              if (this.#closed) return;
              this.#lease.release();
              this.#owner = nextOwner;
            }
            this.#nodeId = paired.nodeId;
            this.#url = paired.wsUrl;
            this.#baseUrl = paired.baseUrl;
            this.#childState =
              this.#owner === 'cli-online'
                ? 'connected'
                : this.#owner === 'cli-connecting'
                  ? 'connecting'
                  : 'disconnected';
            this.#childReason = this.#owner === 'other-desktop' ? 'other_desktop_active' : null;
            this.#host?.setNodeId(paired.nodeId);
            this.#syncHostState();
            continue;
          }
          this.#owner = nextOwner;
          const nextKey = identityFingerprint(paired);
          if (nextKey === this.#revokedIdentityKey) {
            this.#nodeId = paired.nodeId;
            this.#url = paired.wsUrl;
            this.#baseUrl = paired.baseUrl;
            if (this.#client && this.#activeIdentityKey === nextKey) {
              await this.#teardownCurrentClient('credential_revoked');
            }
            this.#childState = 'disconnected';
            if (!this.#childReason || !this.#childReason.toLowerCase().includes('credential_revoked')) {
              this.#childReason = 'credential_revoked';
            }
            this.#syncHostState();
            continue;
          }

          if (nextKey === this.#activeIdentityKey && this.#client) {
            continue;
          }

          this.#revokedIdentityKey = null;
          if (this.#client) {
            await this.#teardownCurrentClient('identity_rotated');
            if (this.#closed) return;
          }

          this.#nodeId = paired.nodeId;
          this.#url = paired.wsUrl;
          this.#baseUrl = paired.baseUrl;
          this.#childState = 'connecting';
          this.#childReason = null;
          this.#host?.setNodeId(paired.nodeId);
          this.#syncHostState();

          const nextClient = await this.#createClient(
            {
              nodeId: paired.nodeId,
              wsUrl: paired.wsUrl,
              baseUrl: paired.baseUrl,
              privateKeyPem: paired.privateKeyPem,
            },
            nextKey,
          );
          if (this.#closed) {
            await this.#closeClientTracked(nextClient, 'desktop_sidecar_shutdown');
            return;
          }
          this.#client = nextClient;
          this.#activeIdentityKey = nextKey;
          if (this.#started && !this.#closed) {
            this.#connectClient(nextClient);
            if (this.#envHydratedPending) {
              void this.notifyEnvHydrated();
            }
          }
        } while (this.#reconcileQueued && !this.#closed);
      } finally {
        this.#reconcileRunning = false;
        this.#reconcilePromise = null;
        // A killed CLI cannot touch the lock on exit. Probe only the open
        // SQLite lease while standing by, without polling the identity file.
        if (!this.#closed && (this.#owner === 'cli-connecting' || this.#owner === 'cli-online')) {
          this.#cliLeaseTimer ??= setInterval(() => this.#checkLeaseOwner(), 4_000);
          this.#cliLeaseTimer.unref?.();
        } else {
          clearInterval(this.#cliLeaseTimer);
          this.#cliLeaseTimer = undefined;
        }
      }
    })();
    if (this.#reconcileRunning) {
      this.#reconcilePromise = run;
    }
    return run;
  }
}

export interface CreateSidecarWssSupervisorOptions {
  readonly envReady?: Promise<void>;
  readonly envReadyTimeoutMs?: number;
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
      ...(opts?.envReadyTimeoutMs !== undefined ? { envReadyTimeoutMs: opts.envReadyTimeoutMs } : {}),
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
