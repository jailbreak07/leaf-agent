/**
 * Shared types, constants, configuration parsing, and package metadata helpers for
 * `DesktopNodeWssSupervisor` submodules.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type {
  RemoteCasWorkspaceManager,
  createDefaultRemoteCasTurnExecutor,
} from '../../../../packages/cli/src/index.ts';
import type {
  ControlHelloAckFrame,
  FetchLike,
  LeafNodeClientOptions,
  LocalCasGcOptions,
  RuntimeCapability,
  RuntimeCommandProbe,
} from '../../../../packages/node/src/index.ts';
import { readEnvVar } from '../../../../packages/platform/src/index.ts';
import type { DesktopSidecarHost } from '../sidecar-host.ts';
import {
  resolveSupervisorPaths,
  type DesktopIdentityLease,
  type DesktopRemoteTurnExecutor,
  type loadDesktopCliRemoteModule,
} from '../node-wss-identity.ts';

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

export type DesktopCli = Awaited<ReturnType<typeof loadDesktopCliRemoteModule>>;
export type RemoteSnapshot = Pick<
  Awaited<ReturnType<DesktopCli['discoverRemoteTurnCapabilities']>>,
  'drivers' | 'features' | 'localModels'
>;
export type LeaseOwner = ReturnType<DesktopIdentityLease['owner']>;

export interface RuntimeDiscovery {
  readonly snapshot?: RemoteSnapshot;
  beforeConnect(attempt: number): Promise<void>;
  refresh(trigger: 'connect' | 'scan' | 'env' | 'background'): Promise<void>;
  flushPendingOnConnected(): void;
  close(): void;
}

export interface WireCapabilitiesPayload {
  readonly capabilities: string[] | undefined;
  readonly capabilityManifest: Record<string, unknown> | undefined;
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

export interface CreateSidecarWssSupervisorOptions {
  readonly envReady?: Promise<void>;
  readonly envReadyTimeoutMs?: number;
}

export interface StandbyConnectWaiter {
  readonly resolve: (ack: ControlHelloAckFrame) => void;
  readonly reject: (err: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

export interface SupervisorResolvedConfig {
  readonly connectTimeoutMs: number;
  readonly drainGraceMs: number;
  readonly handoffDrainGraceMs: number;
  readonly envReadyTimeoutMs: number;
  readonly identityPollIntervalMs: number;
  readonly identityPath: string;
  readonly configPath: string;
  readonly casDataDir: string;
  readonly remoteWorkspaceTtlMs: number | undefined;
  readonly remoteWorkspaceRootDir: string;
  readonly remoteWorkspaceGcIntervalMs: number;
  readonly casBlobsRootDir: string;
  readonly remoteCasBlobGcOpts: Pick<LocalCasGcOptions, 'ttlMs' | 'maxTotalBytes'>;
  readonly remoteCasBlobGcIntervalMs: number;
}

export function resolveSupervisorConfig(
  opts: DesktopNodeWssSupervisorOptions,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): SupervisorResolvedConfig {
  const connectTimeoutMs = Math.max(500, Math.floor(opts.connectTimeoutMs ?? 15_000));
  const drainGraceMs =
    opts.drainGraceMs !== undefined && Number.isFinite(opts.drainGraceMs)
      ? Math.min(30_000, Math.max(0, Math.floor(opts.drainGraceMs)))
      : DEFAULT_WSS_DRAIN_GRACE_MS;
  const rawHandoffDrainMs = readEnvVar(env, 'LEAF_DESKTOP_HANDOFF_DRAIN_GRACE_MS', platform);
  const envHandoffDrainMs = rawHandoffDrainMs ? Number.parseInt(rawHandoffDrainMs, 10) : NaN;
  const handoffDrainGraceMs =
    opts.handoffDrainGraceMs !== undefined && Number.isFinite(opts.handoffDrainGraceMs)
      ? Math.min(120_000, Math.max(0, Math.floor(opts.handoffDrainGraceMs)))
      : Number.isFinite(envHandoffDrainMs) && envHandoffDrainMs >= 0
        ? Math.min(120_000, Math.floor(envHandoffDrainMs))
        : opts.drainGraceMs !== undefined && Number.isFinite(opts.drainGraceMs)
          ? drainGraceMs
          : DEFAULT_HANDOFF_DRAIN_GRACE_MS;
  const envReadyTimeoutMs =
    opts.envReadyTimeoutMs !== undefined && Number.isFinite(opts.envReadyTimeoutMs)
      ? Math.min(30_000, Math.max(0, Math.floor(opts.envReadyTimeoutMs)))
      : DEFAULT_WSS_ENV_READY_TIMEOUT_MS;
  // IdentityFileWatcher uses fs.watch on the credential directory for immediate updates. Keep
  // stat-based recovery as a very low-rate fallback for filesystems that drop watch events,
  // rather than polling every 200ms (432k metadata calls per day while idle).
  const identityPollIntervalMs = Number.isFinite(opts.identityPollIntervalMs)
    ? Math.max(20, Math.floor(opts.identityPollIntervalMs!))
    : 30_000;

  const paths = resolveSupervisorPaths(opts, env, platform);
  const envWorkspaceTtlMs = env.LEAF_REMOTE_WORKSPACE_TTL_MS
    ? Number.parseInt(env.LEAF_REMOTE_WORKSPACE_TTL_MS, 10)
    : NaN;
  const remoteWorkspaceTtlMs =
    opts.remoteWorkspaceTtlMs !== undefined
      ? opts.remoteWorkspaceTtlMs
      : Number.isFinite(envWorkspaceTtlMs) && envWorkspaceTtlMs > 0
        ? envWorkspaceTtlMs
        : undefined;
  const remoteWorkspaceRootDir = path.join(path.resolve(paths.casDataDir), 'remote-workspaces');
  const envWorkspaceGcIntervalMs = env.LEAF_REMOTE_WORKSPACE_GC_INTERVAL_MS
    ? Number.parseInt(env.LEAF_REMOTE_WORKSPACE_GC_INTERVAL_MS, 10)
    : NaN;
  const remoteWorkspaceGcIntervalMs =
    opts.remoteWorkspaceGcIntervalMs !== undefined
      ? Math.max(0, Math.floor(opts.remoteWorkspaceGcIntervalMs))
      : Number.isFinite(envWorkspaceGcIntervalMs) && envWorkspaceGcIntervalMs >= 0
        ? Math.floor(envWorkspaceGcIntervalMs)
        : 10 * 60_000;

  const casBlobsRootDir = path.join(path.resolve(paths.casDataDir), 'cas-blobs');
  const rawCasTtlMs = readEnvVar(env, 'LEAF_REMOTE_CAS_TTL_MS', platform);
  const envCasTtlMs = rawCasTtlMs ? Number.parseInt(rawCasTtlMs, 10) : NaN;
  const effectiveCasTtlMs =
    opts.remoteCasBlobTtlMs !== undefined
      ? opts.remoteCasBlobTtlMs
      : Number.isFinite(envCasTtlMs) && envCasTtlMs > 0
        ? envCasTtlMs
        : undefined;
  const rawCasMaxBytes = readEnvVar(env, 'LEAF_REMOTE_CAS_MAX_BYTES', platform);
  const envCasMaxBytes = rawCasMaxBytes ? Number.parseInt(rawCasMaxBytes, 10) : NaN;
  const effectiveCasMaxBytes =
    opts.remoteCasBlobMaxBytes !== undefined
      ? opts.remoteCasBlobMaxBytes
      : Number.isFinite(envCasMaxBytes) && envCasMaxBytes > 0
        ? envCasMaxBytes
        : undefined;
  const remoteCasBlobGcOpts: Pick<LocalCasGcOptions, 'ttlMs' | 'maxTotalBytes'> = {
    ...(effectiveCasTtlMs !== undefined ? { ttlMs: effectiveCasTtlMs } : {}),
    ...(effectiveCasMaxBytes !== undefined ? { maxTotalBytes: effectiveCasMaxBytes } : {}),
  };
  const rawCasGcIntervalMs = readEnvVar(env, 'LEAF_REMOTE_CAS_GC_INTERVAL_MS', platform);
  const envCasGcIntervalMs = rawCasGcIntervalMs ? Number.parseInt(rawCasGcIntervalMs, 10) : NaN;
  const remoteCasBlobGcIntervalMs =
    opts.remoteCasBlobGcIntervalMs !== undefined
      ? Math.max(0, Math.floor(opts.remoteCasBlobGcIntervalMs))
      : Number.isFinite(envCasGcIntervalMs) && envCasGcIntervalMs >= 0
        ? Math.floor(envCasGcIntervalMs)
        : 10 * 60_000;

  return {
    connectTimeoutMs,
    drainGraceMs,
    handoffDrainGraceMs,
    envReadyTimeoutMs,
    identityPollIntervalMs,
    identityPath: paths.identityPath,
    configPath: paths.configPath,
    casDataDir: paths.casDataDir,
    remoteWorkspaceTtlMs,
    remoteWorkspaceRootDir,
    remoteWorkspaceGcIntervalMs,
    casBlobsRootDir,
    remoteCasBlobGcOpts,
    remoteCasBlobGcIntervalMs,
  };
}

let cachedDesktopPackageVersion: string | null | undefined;
export function readDesktopPackageVersion(): string | undefined {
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
