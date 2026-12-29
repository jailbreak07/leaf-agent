/**
 * Identity resolution, cold-start capability clamping, prod-path guards, pinned-target validation,
 * and identity lease helpers for `DesktopNodeWssSupervisor`.
 */

import type {
  RemoteCasTurnTransportAdapter,
  RemoteCasWorkspaceManager,
  createDefaultRemoteCasTurnExecutor,
} from '../../../packages/cli/src/index.ts';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import os from 'node:os';
import path from 'node:path';
import {
  assertNotProdResourceInTest,
  readEnvVar,
  resolveDefaultLocalDataDir,
} from '../../../packages/platform/src/index.ts';
import {
  CasHttpBlobSyncAdapter,
  DEFAULT_TIER_CONFIG,
  DESKTOP_DEFAULT_MAX_CONCURRENCY,
  LocalCasBlobStore,
  buildNodeCapabilityManifest,
  computeTurnCapabilityMount,
  createDefaultRuntimeDriverRegistry,
  extractAdvertisedCapabilities,
  identityFingerprint,
  loadNodeCapabilitiesConfig,
  loadRemoteNodeIdentity,
  mergeAdvertisedCapabilities,
  normalizeControlPlaneEndpoints,
  normalizeRemoteCandidateNodeId,
  parsePlatformTag,
  resolveNodeCapabilitiesConfigPath,
  resolveRemoteNodeIdentityPath,
  type NodeCapabilitiesConfig,
  type PersistedRemoteNodeIdentity,
  type RuntimeCapability,
  type TurnAssignFrame,
  type TurnExecutionOutcome,
} from '../../../packages/node/src/index.ts';

type DesktopCliRemoteModule = typeof import('../../../packages/cli/src/index.ts');

let cliRemoteModulePromise: Promise<DesktopCliRemoteModule> | null = null;

/**
 * Lazily loads `packages/cli/src/index.ts` (which transitively imports kernel/runner/execd/store)
 * only when a paired remote WSS node actually constructs a remote-CAS turn client. Keeping this
 * off the cold-start static import graph cuts ~5 MB of unused backend modules from desktop boot.
 */
export function loadDesktopCliRemoteModule(): Promise<DesktopCliRemoteModule> {
  if (!cliRemoteModulePromise) {
    cliRemoteModulePromise = import('../../../packages/cli/src/index.ts').catch((err) => {
      cliRemoteModulePromise = null;
      throw err;
    });
  }
  return cliRemoteModulePromise;
}

export type DesktopRemoteTurnExecutor = (
  turn: TurnAssignFrame,
  hydratedBlobPaths: ReadonlyMap<string, string>,
  signal: AbortSignal,
  blobStore: LocalCasBlobStore,
) => Promise<TurnExecutionOutcome>;

export interface ClientAuthSpec {
  readonly nodeId: string;
  readonly wsUrl: string;
  readonly baseUrl: string;
  readonly privateKeyPem?: string;
  readonly authToken?: string;
}

export interface SupervisorIdentityConfigInput {
  readonly dataDir?: string;
  readonly identityPath?: string;
  readonly configPath?: string;
  readonly homeDir?: string;
  readonly url?: string;
  readonly nodeId?: string;
  readonly privateKeyPem?: string;
  readonly authToken?: string;
  readonly capabilities?: readonly string[];
  readonly allowUnpairedStandby?: boolean;
}

export interface SupervisorResolvedPaths {
  readonly identityPath: string;
  readonly casDataDir: string;
  readonly configPath: string;
}

export interface ColdStartCapabilitiesState {
  readonly capabilities: string[] | undefined;
  readonly manifestRev: number | undefined;
  readonly capabilityManifest: Record<string, unknown> | undefined;
}

export interface InitialSupervisorIdentityState {
  readonly watchIdentity: boolean;
  readonly pinnedWsUrl: string | undefined;
  readonly pinnedNodeId: string | undefined;
  readonly nodeId: string;
  readonly url: string;
  readonly activeIdentityKey: string | null;
  readonly authSpec: ClientAuthSpec | null;
}

/** Only a saved local credential choice survives a cold start. */
export function clampColdStartHighPrivilegeTiers(
  config: NodeCapabilitiesConfig,
): NodeCapabilitiesConfig {
  const clamped: NodeCapabilitiesConfig = {
    ...config,
    tiers: {
      ...DEFAULT_TIER_CONFIG,
      tier2LocalCredentials: config.tiers?.tier2LocalCredentials === true,
    },
  };
  return {
    ...clamped,
    enabledCapabilities: extractAdvertisedCapabilities(clamped),
  };
}

export function resolveSupervisorPaths(
  opts: SupervisorIdentityConfigInput,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): SupervisorResolvedPaths {
  const identityPath = resolveRemoteNodeIdentityPath({
    dataDir: opts.dataDir,
    identityPath: opts.identityPath,
    homeDir: opts.homeDir,
    platform,
    env,
  });
  const explicitDataDir = opts.dataDir?.trim();
  const casDataDir =
    explicitDataDir ||
    readEnvVar(env, 'LEAF_DATA_DIR', platform)?.trim() ||
    resolveDefaultLocalDataDir({ env, homeDir: opts.homeDir, platform });
  const configPath = resolveNodeCapabilitiesConfigPath({
    configPath: opts.configPath,
    homeDir: opts.homeDir,
    env: explicitDataDir ? { ...env, LEAF_DATA_DIR: explicitDataDir } : env,
    platform,
  });

  assertNotProdResourceInTest(identityPath, 'data_dir', env);
  assertNotProdResourceInTest(casDataDir, 'data_dir', env);
  // A rooted /var/lib/... acquires a drive letter during Windows normalization.
  if (opts.configPath) assertNotProdResourceInTest(opts.configPath, 'data_dir', env);
  assertNotProdResourceInTest(configPath, 'data_dir', env);

  return { identityPath, casDataDir, configPath };
}

// Compute potential grants from the clamped config. The supervisor limits them
// to drivers discovered on this connection before publishing the manifest.
export const desktopDrivers = createDefaultRuntimeDriverRegistry();
export function buildDesktopTurnManifest(cfg: NodeCapabilitiesConfig) {
  const drivers = desktopDrivers.list();
  const candidates = mergeAdvertisedCapabilities(extractAdvertisedCapabilities(cfg), cfg.enabledCapabilities);
  const turnCapabilities: Record<string, string[]> = Object.create(null);
  for (const cap of candidates) {
    if (parsePlatformTag(cap)) continue;
    const result = computeTurnCapabilityMount(
      { turnId: 'advertise', agentType: 'default', requiredCapabilities: [cap] },
      cfg,
    );
    if (!result.allowed) continue;
    for (const driver of drivers) {
      if (driver.supportsCapabilityMount?.(result.mount)) (turnCapabilities[driver.id] ??= []).push(cap);
    }
  }
  return buildNodeCapabilityManifest(cfg, turnCapabilities);
}

export function loadColdStartCapabilities(
  configPath: string,
  explicitCapabilities: readonly string[] | undefined,
  env: NodeJS.ProcessEnv,
  onError?: (err: unknown) => void,
): ColdStartCapabilitiesState {
  assertNotProdResourceInTest(configPath, 'data_dir', env);
  let capabilities = explicitCapabilities ? [...explicitCapabilities] : undefined;
  let manifestRev: number | undefined;
  let capabilityManifest: Record<string, unknown> | undefined;

  try {
    const diskCfg = loadNodeCapabilitiesConfig({ configPath });
    if (diskCfg) {
      const safeDiskCfg = clampColdStartHighPrivilegeTiers(diskCfg);
      capabilities = mergeAdvertisedCapabilities(
        extractAdvertisedCapabilities(safeDiskCfg),
        explicitCapabilities,
      );
      manifestRev = safeDiskCfg.manifestRev;
      capabilityManifest = buildDesktopTurnManifest(safeDiskCfg);
    }
  } catch (err: unknown) {
    onError?.(err);
  }

  return { capabilities, manifestRev, capabilityManifest };
}

export function validatePinnedIdentity(
  paired: PersistedRemoteNodeIdentity,
  pinnedWsUrl: string | undefined,
  pinnedNodeId: string | undefined,
): void {
  if (pinnedWsUrl && paired.wsUrl !== pinnedWsUrl) {
    throw new Error(
      `Paired identity wsUrl "${paired.wsUrl}" does not match requested url "${pinnedWsUrl}"`,
    );
  }
  if (pinnedNodeId && paired.nodeId !== pinnedNodeId) {
    throw new Error(
      `Node ID mismatch: nodeId "${pinnedNodeId}" does not match paired identity nodeId "${paired.nodeId}"`,
    );
  }
}

export function resolveInitialSupervisorIdentity(
  opts: SupervisorIdentityConfigInput,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  onError?: (err: unknown) => void,
): InitialSupervisorIdentityState {
  const explicitPrivateKey = opts.privateKeyPem?.trim() || undefined;
  const explicitAuthToken = opts.authToken?.trim() || undefined;
  if (explicitPrivateKey && explicitAuthToken) {
    throw new Error('DesktopNodeWssSupervisor cannot specify both privateKeyPem and authToken');
  }

  const hasStaticAuth = Boolean(explicitPrivateKey || explicitAuthToken);
  const pinnedWsUrl = opts.url?.trim()
    ? normalizeControlPlaneEndpoints(opts.url.trim()).wsUrl
    : undefined;
  const pinnedNodeId = opts.nodeId?.trim() || undefined;

  let paired: PersistedRemoteNodeIdentity | null = null;
  if (!hasStaticAuth || Boolean(opts.identityPath?.trim()) || !opts.url?.trim()) {
    try {
      paired = loadRemoteNodeIdentity({
        dataDir: opts.dataDir,
        identityPath: opts.identityPath,
        homeDir: opts.homeDir,
        platform,
        env,
      });
    } catch (err: unknown) {
      if (opts.allowUnpairedStandby && !hasStaticAuth && !opts.identityPath?.trim()) {
        onError?.(err);
        paired = null;
      } else {
        throw err;
      }
    }
    if (opts.identityPath?.trim() && !paired && !opts.allowUnpairedStandby) {
      throw new Error(`Paired remote node identity file not found: "${opts.identityPath.trim()}"`);
    }
  }

  const rawExplicitUrl =
    opts.url?.trim() ||
    env.LEAF_CONTROL_PLANE_URL?.trim() ||
    env.LEAF_NODE_URL?.trim() ||
    '';
  const rawUrl = rawExplicitUrl || paired?.wsUrl || '';

  if (!rawUrl) {
    if (opts.allowUnpairedStandby && !hasStaticAuth) {
      return {
        watchIdentity: true,
        pinnedWsUrl,
        pinnedNodeId,
        nodeId:
          pinnedNodeId ||
          env.LEAF_NODE_ID?.trim() ||
          normalizeRemoteCandidateNodeId(os.hostname()),
        url: '',
        activeIdentityKey: null,
        authSpec: null,
      };
    }
    throw new Error(
      'DesktopNodeWssSupervisor requires url, LEAF_CONTROL_PLANE_URL, or a paired remote-node-identity.json',
    );
  }

  const endpoints = normalizeControlPlaneEndpoints(rawUrl);
  let privateKeyPem = explicitPrivateKey;
  let authToken = explicitAuthToken;
  let effectiveNodeId = pinnedNodeId || '';
  let activeIdentityKey: string | null = null;

  if (!hasStaticAuth) {
    if (paired) {
      validatePinnedIdentity(paired, pinnedWsUrl, pinnedNodeId);
      effectiveNodeId = paired.nodeId;
      privateKeyPem = paired.privateKeyPem;
      activeIdentityKey = identityFingerprint(paired);
    } else if (env.LEAF_NODE_TOKEN?.trim()) {
      authToken = env.LEAF_NODE_TOKEN.trim();
    }
  }

  if (!effectiveNodeId) {
    effectiveNodeId =
      paired?.nodeId ||
      env.LEAF_NODE_ID?.trim() ||
      normalizeRemoteCandidateNodeId(os.hostname());
  }

  const wsUrl = paired && !hasStaticAuth ? paired.wsUrl : endpoints.wsUrl;
  const baseUrl = paired && !hasStaticAuth ? paired.baseUrl : endpoints.baseUrl;

  return {
    watchIdentity: !hasStaticAuth,
    pinnedWsUrl,
    pinnedNodeId,
    nodeId: effectiveNodeId,
    url: wsUrl,
    activeIdentityKey,
    authSpec: {
      nodeId: effectiveNodeId,
      wsUrl,
      baseUrl,
      ...(privateKeyPem ? { privateKeyPem } : authToken ? { authToken } : {}),
    },
  };
}

export function resolveDesktopRuntimes(
  runtimes: readonly RuntimeCapability[] | undefined,
  hasTurnExecutor: boolean,
): RuntimeCapability[] {
  if (runtimes && runtimes.length > 0) {
    return runtimes.map((r) => ({ ...r }));
  }
  return [
    {
      agentType: 'default',
      maxConcurrency: DESKTOP_DEFAULT_MAX_CONCURRENCY,
      availableConcurrency: hasTurnExecutor ? DESKTOP_DEFAULT_MAX_CONCURRENCY : 0,
      health: hasTurnExecutor ? 'healthy' : 'unavailable',
    },
  ];
}

export async function buildDesktopRemoteTransport(opts: {
  spec: ClientAuthSpec;
  casDataDir: string;
  configPath: string;
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  workspaceManager?: RemoteCasWorkspaceManager;
  executeRemoteTurn?: DesktopRemoteTurnExecutor;
  createRemoteExecutor?: typeof createDefaultRemoteCasTurnExecutor;
  useDefaultRemoteExecutor?: boolean;
  cliModule?: DesktopCliRemoteModule;
}): Promise<RemoteCasTurnTransportAdapter | undefined> {
  const { executeRemoteTurn, spec } = opts;
  if (!executeRemoteTurn && !opts.createRemoteExecutor && !opts.useDefaultRemoteExecutor) return undefined;
  assertNotProdResourceInTest(opts.casDataDir, 'data_dir', opts.env);
  const cli = opts.cliModule ?? (await loadDesktopCliRemoteModule());
  const resolvedCreateRemoteExecutor =
    opts.createRemoteExecutor ?? (opts.useDefaultRemoteExecutor ? cli.createDefaultRemoteCasTurnExecutor : undefined);
  const remoteSync =
    spec.privateKeyPem || spec.authToken
      ? new CasHttpBlobSyncAdapter({
          baseUrl: spec.baseUrl,
          nodeId: spec.nodeId,
          ...(spec.privateKeyPem ? { privateKeyPem: spec.privateKeyPem } : { authToken: spec.authToken }),
        })
      : undefined;
  const blobStore = new LocalCasBlobStore({
    rootDir: path.join(path.resolve(opts.casDataDir), 'cas-blobs'),
    ...(remoteSync ? { remoteSync } : {}),
  });
  return new cli.RemoteCasTurnTransportAdapter({
    blobStore,
    remoteSync,
    nodeId: spec.nodeId,
    executeRemoteTurn: executeRemoteTurn
      ? (turn, prepared, signal, store) =>
          executeRemoteTurn(turn, prepared.hydratedBlobPaths ?? new Map(), signal, store)
      : resolvedCreateRemoteExecutor?.({
          nodeId: spec.nodeId,
          runtimeDrivers: desktopDrivers,
          dataDir: opts.casDataDir,
          ...(opts.workspaceManager ? { workspaceManager: opts.workspaceManager } : {}),
          capabilitiesConfigPath: opts.configPath,
          env: opts.env,
          platform: opts.platform,
        }),
  });
}

// See claimPairedIdentity in the CLI. A RESERVED lock excludes other
// sidecars. Recheck priority after acquiring it to cover simultaneous startup.
export class DesktopIdentityLease {
  readonly #priority: DatabaseSync;
  readonly #socket: DatabaseSync;

  constructor(identityPath: string, url: string, nodeId: string) {
    const key = createHash('sha256').update(JSON.stringify([url, nodeId])).digest('hex');
    const prefix = path.join(path.dirname(identityPath), 'node-' + key);
    this.#priority = new DatabaseSync(prefix + '.cli.lock');
    try {
      this.#socket = new DatabaseSync(prefix + '.wss.lock');
    } catch (err) {
      this.#priority.close();
      throw err;
    }
  }

  #busy(db: DatabaseSync, sql: string): boolean {
    try {
      db.exec(sql);
      return false;
    } catch (err) {
      if ((err as { errcode?: number }).errcode === 5) return true; // SQLITE_BUSY
      throw err;
    }
  }

  owner(): 'cli-online' | 'cli-connecting' | 'desktop' | 'other-desktop' {
    if (this.#busy(this.#priority, 'PRAGMA user_version')) {
      return this.#busy(this.#socket, 'PRAGMA user_version') ? 'cli-online' : 'cli-connecting';
    }
    if (!this.#socket.isTransaction) {
      if (this.#busy(this.#socket, 'BEGIN IMMEDIATE')) return 'other-desktop';
      if (this.#busy(this.#priority, 'PRAGMA user_version')) return 'cli-connecting';
    }
    return 'desktop';
  }

  release(): void {
    if (this.#socket.isTransaction) this.#socket.exec('ROLLBACK');
  }

  close(): void {
    this.#socket.close();
    this.#priority.close();
  }
}
