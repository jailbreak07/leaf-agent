// Remote-CAS paired identity resolution & <2s NodeCapabilitiesWatcher wiring for `node-daemon.ts`.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  CasHttpBlobSyncAdapter,
  NodeCapabilitiesWatcher,
  type NodeCapabilitiesConfig,
  type RuntimeDriver,
  type RuntimeDriverRegistry,
  createDefaultRuntimeDriverRegistry,
  extractAdvertisedCapabilities,
  loadNodeCapabilitiesConfig,
  loadRemoteNodeIdentity,
  identityFingerprint,
  mergeAdvertisedCapabilities,
  normalizeControlPlaneEndpoints,
  resolveNodeCapabilitiesConfigPath,
  sanitizePlatformCapabilities,
  saveNodeCapabilitiesConfig,
  type HotSyncWssClientLike,
  type NodeCliMode,
  type NodePlacement,
  type NodeWssClient,
  type RemoteBlobSyncAdapter,
} from '../../node/src/index.ts';
import {
  assertNotProdResourceInTest,
  isWindowsNamedPipe,
  readEnvVar,
  redactSecrets,
} from '../../platform/src/index.ts';
import { buildRemoteTurnManifest } from './remote-turn-capabilities.ts';
import { errorMessage } from './cli-output.ts';

export function deriveCasHttpSync(
  wsUrl: string,
  nodeId: string,
  privateKeyPem: string | undefined,
  authToken: string | undefined,
): RemoteBlobSyncAdapter | undefined {
  const cleanPrivateKeyPem = privateKeyPem?.trim() ? privateKeyPem : undefined;
  const cleanAuthToken = authToken?.trim() || undefined;
  const cleanNodeId = nodeId?.trim() || '';
  if (!cleanPrivateKeyPem && !cleanAuthToken) return undefined;
  if (cleanPrivateKeyPem && !cleanNodeId) return undefined;
  try {
    const u = new URL(wsUrl.trim());
    const proto =
      u.protocol === 'wss:' || u.protocol === 'https:'
        ? 'https:'
        : u.protocol === 'ws:' || u.protocol === 'http:'
          ? 'http:'
          : '';
    if (!proto) return undefined;
    const basePath = u.pathname.replace(/\/+$/, '').replace(/\/ws\/node$/, '');
    return new CasHttpBlobSyncAdapter({
      baseUrl: `${proto}//${u.host}${basePath}`,
      ...(cleanNodeId ? { nodeId: cleanNodeId } : {}),
      ...(cleanPrivateKeyPem ? { privateKeyPem: cleanPrivateKeyPem } : { authToken: cleanAuthToken }),
    });
  } catch {
    return undefined;
  }
}

export interface ResolveRemoteDaemonInput {
  mode: NodeCliMode;
  nodeId?: string;
  explicitNodeId?: boolean;
  url?: string;
  token?: string;
  privateKeyPem?: string;
  dataDir?: string;
  identityPath?: string;
  env: NodeJS.ProcessEnv;
}

export class PairedIdentityMissingError extends Error {}

export interface ResolvedRemoteDaemonIdentity {
  pairedFingerprint?: string;
  nodeId: string;
  url: string;
  privateKeyPem?: string;
}

/**
 * Resolves `url`, `nodeId`, and `privateKeyPem` for `startNodeDaemon` from a persisted `0600`
 * `remote-node-identity.json` whenever `mode === 'remote-cas'` omits `url` and/or auth.
 */
export function resolveRemoteDaemonIdentity(
  input: ResolveRemoteDaemonInput,
): ResolvedRemoteDaemonIdentity {
  let pairedFingerprint: string | undefined;
  let effectiveUrl = input.url?.trim() || '';
  let effectiveNodeId = input.nodeId?.trim() || '';
  let effectivePrivateKeyPem = input.privateKeyPem?.trim() || undefined;
  const identityPath = input.identityPath?.trim() || undefined;
  const hasExplicitToken = Boolean(input.token?.trim());
  const hasExplicitAuth = Boolean(hasExplicitToken || effectivePrivateKeyPem);

  if (identityPath && input.mode !== 'remote-cas') {
    throw new Error('identityPath is only supported with mode "remote-cas"');
  }
  if (identityPath && hasExplicitToken) {
    throw new Error('Cannot specify identityPath together with token');
  }

  if (input.mode === 'remote-cas' && effectiveUrl) {
    effectiveUrl = normalizeControlPlaneEndpoints(effectiveUrl).wsUrl;
  }

  if (
    input.mode === 'remote-cas' &&
    (Boolean(identityPath) || !effectiveUrl || !hasExplicitAuth)
  ) {
    const paired = loadRemoteNodeIdentity({
      dataDir: input.dataDir,
      identityPath,
      env: input.env,
    });
    if (identityPath && !paired) {
      throw new PairedIdentityMissingError(`Paired remote node identity file not found: "${identityPath}"`);
    }
    if (paired) {
      if (identityPath && effectivePrivateKeyPem && effectivePrivateKeyPem !== paired.privateKeyPem.trim()) {
        throw new Error('Cannot specify identityPath together with a conflicting privateKeyPem');
      }
      const usingPairedAuth = Boolean(identityPath) || !hasExplicitAuth;
      if (usingPairedAuth) {
        if (effectiveUrl && effectiveUrl !== paired.wsUrl) {
          throw new Error(
            `Paired identity wsUrl "${paired.wsUrl}" does not match requested url "${effectiveUrl}"`,
          );
        }
        const hasExplicitNodeId = Boolean(
          input.explicitNodeId === true ||
            (input.explicitNodeId === undefined && effectiveNodeId) ||
            (Boolean(identityPath && effectivePrivateKeyPem) && Boolean(effectiveNodeId)),
        );
        if (hasExplicitNodeId && effectiveNodeId && effectiveNodeId !== paired.nodeId) {
          throw new Error(
            `Node ID mismatch: nodeId "${effectiveNodeId}" does not match paired identity nodeId "${paired.nodeId}"`,
          );
        }
        pairedFingerprint = identityFingerprint(paired);
        effectiveNodeId = paired.nodeId;
        effectivePrivateKeyPem = paired.privateKeyPem;
      }
      if (!effectiveUrl) {
        effectiveUrl = paired.wsUrl;
      }
    }
  }

  if (!effectiveUrl) {
    throw new Error('NodeDaemonOptions requires url (or a paired remote-node-identity.json in remote-cas mode)');
  }
  if (!effectiveNodeId) {
    throw new Error('NodeDaemonOptions requires nodeId (or a paired remote-node-identity.json in remote-cas mode)');
  }

  return {
    ...(pairedFingerprint ? { pairedFingerprint } : {}),
    nodeId: effectiveNodeId,
    url: effectiveUrl,
    ...(effectivePrivateKeyPem ? { privateKeyPem: effectivePrivateKeyPem } : {}),
  };
}

export interface DaemonCapabilitiesHotSyncHandle {
  readonly configPath: string;
  readonly watcher: NodeCapabilitiesWatcher | null;
  close(): void;
}

export interface AttachDaemonCapabilitiesHotSyncOptions {
  client: NodeWssClient;
  nodeId: string;
  mode: NodeCliMode;
  placement: NodePlacement;
  dataDir?: string;
  dbPath?: string;
  tracesDir?: string;
  socketPath?: string;
  capabilitiesConfigPath?: string | false;
  remoteDrivers?: readonly RuntimeDriver[];
  remoteDriverRegistry?: RuntimeDriverRegistry;
  explicitCapabilities?: readonly string[];
  platform?: NodeJS.Platform;
  arch?: string;
  env: NodeJS.ProcessEnv;
  emit: (event: Record<string, unknown>) => void;
}

/**
 * Loads initial `node-capabilities.json` (if present on disk) into `client` BEFORE `client.connect()`
 * so `node.hello` advertises the current capability manifest immediately, and attaches
 * `NodeCapabilitiesWatcher` for `<2s` hot-sync when enabled.
 */
/**
 * Clamps session-ephemeral high-privilege tiers (`tier3PrimaryBrowser` and `tier4DesktopControl`)
 * to `false` on cold start (matching Desktop `clampColdStartHighPrivilegeTiers`) so stale disk grants
 * from a previous process crash or reboot cannot remain silently active across daemon lifetimes.
 */
export function clampColdStartHighPrivilegeTiers(
  config: NodeCapabilitiesConfig,
): { readonly config: NodeCapabilitiesConfig; readonly changed: boolean } {
  const needsTierRewrite =
    typeof config.tiers?.tier2LocalCredentials !== 'boolean' ||
    config.tiers?.tier3PrimaryBrowser !== false ||
    config.tiers?.tier4DesktopControl !== false;
  if (!needsTierRewrite) {
    return { config, changed: false };
  }
  const clamped: NodeCapabilitiesConfig = {
    ...config,
    updatedAt: Date.now(),
    manifestRev: Math.max(0, Math.trunc(config.manifestRev ?? 0)) + 1,
    tiers: {
      ...config.tiers,
      tier1Safe: config.tiers?.tier1Safe !== false,
      tier2LocalCredentials: config.tiers?.tier2LocalCredentials === true,
      tier3PrimaryBrowser: false,
      tier4DesktopControl: false,
    },
  };
  return {
    config: {
      ...clamped,
      enabledCapabilities: extractAdvertisedCapabilities(clamped),
    },
    changed: true,
  };
}

/**
 * Intersects top-level `cli:<id>` and `cli-auth:<id>` capability tags with live `remoteDrivers`,
 * matching `DesktopNodeWssSupervisor.#wireCapabilities` without mutating on-disk approval state.
 */
export function filterCapabilitiesByLiveRemoteDrivers(
  caps: readonly string[],
  remoteDrivers?: readonly RuntimeDriver[],
  remoteDriverRegistry?: RuntimeDriverRegistry,
): string[] {
  if (!remoteDrivers) return [...caps];
  const knownDrivers = remoteDriverRegistry ?? createDefaultRuntimeDriverRegistry();
  const liveIds = new Set(remoteDrivers.map((d) => d.id));
  return caps.filter((cap) => {
    const sep = cap.indexOf(':');
    if (sep <= 0) return true;
    const kind = cap.slice(0, sep);
    const id = cap.slice(sep + 1);
    return (kind !== 'cli' && kind !== 'cli-auth') || !id || !knownDrivers.has(id) || liveIds.has(id);
  });
}

function pathEntryExists(targetPath: string): boolean {
  try {
    fs.lstatSync(targetPath);
    return true;
  } catch (err: unknown) {
    return (err as NodeJS.ErrnoException)?.code !== 'ENOENT';
  }
}

function sameResolvedPath(a: string, b: string): boolean {
  const ra = path.resolve(a);
  const rb = path.resolve(b);
  return process.platform === 'win32' ? ra.toLowerCase() === rb.toLowerCase() : ra === rb;
}

export function attachDaemonCapabilitiesHotSync(
  opts: AttachDaemonCapabilitiesHotSyncOptions,
): DaemonCapabilitiesHotSyncHandle | null {
  if (opts.capabilitiesConfigPath === false) return null;

  const explicitConfigPath =
    typeof opts.capabilitiesConfigPath === 'string' && opts.capabilitiesConfigPath.trim().length > 0
      ? opts.capabilitiesConfigPath.trim()
      : undefined;
  const envCapPath = readEnvVar(opts.env, 'LEAF_NODE_CAPABILITIES_PATH')?.trim() || undefined;
  const envHome =
    process.platform === 'win32'
      ? readEnvVar(opts.env, 'USERPROFILE')?.trim() ||
        (() => {
          const drive = readEnvVar(opts.env, 'HOMEDRIVE')?.trim();
          const hp = readEnvVar(opts.env, 'HOMEPATH')?.trim();
          return drive && hp ? path.win32.join(drive, hp) : undefined;
        })()
      : readEnvVar(opts.env, 'HOME')?.trim() || undefined;
  const explicitDataDir = opts.dataDir?.trim() || readEnvVar(opts.env, 'LEAF_DATA_DIR')?.trim() || undefined;
  const effectiveDataDir =
    explicitDataDir ||
    (opts.mode === 'local'
      ? (() => {
          const db = opts.dbPath?.trim() || readEnvVar(opts.env, 'LEAF_STATE_DB')?.trim() || '';
          if (db) return path.dirname(path.resolve(db));
          const tr = opts.tracesDir?.trim() || readEnvVar(opts.env, 'LEAF_TRACES_DIR')?.trim() || '';
          if (tr) return path.dirname(path.resolve(tr));
          const sk = opts.socketPath?.trim() || readEnvVar(opts.env, 'LEAF_KERNEL_SOCK')?.trim() || '';
          if (sk && !isWindowsNamedPipe(sk)) return path.dirname(path.resolve(sk));
          return undefined;
        })()
      : undefined);
  const isAmbientHome = !envHome || sameResolvedPath(envHome, os.homedir());
  if (
    opts.mode === 'local' &&
    opts.placement === 'server' &&
    !explicitConfigPath &&
    !envCapPath &&
    !effectiveDataDir &&
    isAmbientHome
  ) {
    return null;
  }
  let configPath: string;
  if (explicitConfigPath || envCapPath || !effectiveDataDir) {
    configPath = resolveNodeCapabilitiesConfigPath({
      ...(explicitConfigPath ? { configPath: explicitConfigPath } : {}),
      env: opts.env,
    });
  } else {
    const dataDirCapPath = path.join(path.resolve(effectiveDataDir), 'node-capabilities.json');
    if (isAmbientHome) {
      configPath = dataDirCapPath;
    } else {
      const homeCapPath = resolveNodeCapabilitiesConfigPath({ env: opts.env });
      configPath =
        pathEntryExists(dataDirCapPath) && !pathEntryExists(homeCapPath)
          ? dataDirCapPath
          : homeCapPath;
    }
  }
  assertNotProdResourceInTest(configPath, 'data_dir', opts.env);

  let entryPresentOnDisk = false;
  let configExistsOnDisk = false;
  try {
    const st = fs.lstatSync(configPath);
    entryPresentOnDisk = true;
    configExistsOnDisk = st.isFile() && !st.isSymbolicLink();
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      entryPresentOnDisk = true;
    }
  }

  const effectivePlatform = opts.platform ?? process.platform;
  const effectiveArch = opts.arch ?? process.arch;
  const filterAdvertisedCaps = (caps: readonly string[]): string[] =>
    filterCapabilitiesByLiveRemoteDrivers(
      sanitizePlatformCapabilities(caps, {
        platform: effectivePlatform,
        arch: effectiveArch,
      }),
      opts.remoteDrivers,
      opts.remoteDriverRegistry,
    );

  const buildManifest = (cfg: NodeCapabilitiesConfig) => buildRemoteTurnManifest(cfg, opts.remoteDrivers);

  if (entryPresentOnDisk) {
    try {
      const loadedCfg = loadNodeCapabilitiesConfig({ configPath });
      if (loadedCfg) {
        const { config: cfg, changed } = clampColdStartHighPrivilegeTiers(loadedCfg);
        if (changed && configExistsOnDisk) {
          try {
            saveNodeCapabilitiesConfig(cfg, {
              configPath,
              env: opts.env,
              platform: effectivePlatform,
            });
          } catch (persistErr: unknown) {
            opts.emit({
              event: 'node.capabilities.load_warning',
              ts: Date.now(),
              nodeId: opts.nodeId,
              error: redactSecrets(errorMessage(persistErr)),
            });
          }
          opts.emit({
            event: 'node.capabilities.cold_start_clamped',
            ts: Date.now(),
            nodeId: opts.nodeId,
            manifestRev: cfg.manifestRev,
          });
        }
        const capabilities = filterAdvertisedCaps(
          mergeAdvertisedCapabilities(
            extractAdvertisedCapabilities(cfg),
            opts.explicitCapabilities,
          ),
        );
        const capabilityManifest = buildManifest(cfg);
        opts.client.updateCapabilities({
          capabilities,
          manifestRev: cfg.manifestRev,
          capabilityManifest,
        });
      }
    } catch (err: unknown) {
      opts.emit({
        event: 'node.capabilities.load_warning',
        ts: Date.now(),
        nodeId: opts.nodeId,
        error: redactSecrets(errorMessage(err)),
      });
    }
  }

  const shouldWatch =
    opts.mode === 'remote-cas' ||
    opts.placement === 'desktop' ||
    configExistsOnDisk ||
    Boolean(explicitConfigPath);

  if (!shouldWatch) {
    return { configPath, watcher: null, close: () => {} };
  }

  const wssAdapter: HotSyncWssClientLike = {
    updateCapabilities: (update) => {
      opts.client.updateCapabilities({
        ...(update.capabilities !== undefined
          ? {
              capabilities: filterAdvertisedCaps(
                mergeAdvertisedCapabilities(update.capabilities, opts.explicitCapabilities),
              ),
            }
          : {}),
        ...(update.manifestRev !== undefined ? { manifestRev: update.manifestRev } : {}),
        ...(update.capabilityManifest !== undefined ? { capabilityManifest: update.capabilityManifest } : {}),
      });
    },
    flushHeartbeat: (flushOpts) => opts.client.flushHeartbeat(flushOpts),
  };

  const watcher = new NodeCapabilitiesWatcher({
    configPath,
    wssClient: wssAdapter,
    buildManifest,
    onSync: (cfg, acked) => {
      opts.emit({
        event: 'node.capabilities.synced',
        ts: Date.now(),
        nodeId: opts.nodeId,
        manifestRev: cfg.manifestRev,
        acked,
      });
    },
    onError: (err) => {
      opts.emit({
        event: 'node.capabilities.watcher_error',
        ts: Date.now(),
        nodeId: opts.nodeId,
        error: redactSecrets(errorMessage(err)),
      });
    },
  });

  try {
    watcher.start();
  } catch (err: unknown) {
    watcher.close();
    opts.emit({
      event: 'node.capabilities.watcher_error',
      ts: Date.now(),
      nodeId: opts.nodeId,
      error: redactSecrets(errorMessage(err)),
    });
    return { configPath, watcher: null, close: () => {} };
  }

  return {
    configPath,
    watcher,
    close: () => {
      watcher.close();
    },
  };
}
