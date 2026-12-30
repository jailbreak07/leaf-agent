// Reference-only 0600 config store (<dataDir>/node-capabilities.json) and 250ms-debounced hot-sync watcher.
// Fail-closed: verifies through findSecretViolation() before writing or emitting any manifest.

import fs from 'node:fs';
import path from 'node:path';
import {
  PrivateFileError,
  findSecretViolation,
  readRegularFileStrictSync,
  resolveDefaultLocalDataDir,
  writeAtomicPrivateFileSync,
} from '../../../platform/src/index.ts';
import {
  getEnvVar,
  isWindowsDriveOrUncPath,
  joinPathForHost,
  normalizeWindowsDriveLetter,
  resolveHomeDir,
  stripUtf8Bom,
  watchFilenameKey,
} from './platform-paths.ts';
import {
  buildCapabilitySummaryFromScan,
  buildNodeCapabilityManifest,
  extractAdvertisedCapabilities,
} from './scanner.ts';
import type {
  NodeCapabilitiesConfig,
  NodeScanSummary,
  TierEnablementConfig,
} from './types.ts';

export const DEFAULT_DESKTOP_MAX_CONCURRENCY = 1;
export const DEFAULT_HOT_SYNC_DEBOUNCE_MS = 250;
export const NODE_CAPABILITIES_FILE_MODE = 0o600;
const MAX_NODE_CAPABILITIES_FILE_BYTES = 1_048_576;

export const DEFAULT_TIER_CONFIG: Readonly<TierEnablementConfig> = {
  tier1Safe: true,
  tier2LocalCredentials: false,
  tier3PrimaryBrowser: false,
  tier4DesktopControl: false,
};

export class CapabilityConfigSecurityError extends Error {
  readonly code: 'SECRET_VIOLATION' | 'INVALID_CONFIG';

  constructor(code: 'SECRET_VIOLATION' | 'INVALID_CONFIG', message: string) {
    super(message);
    this.name = 'CapabilityConfigSecurityError';
    this.code = code;
  }
}

export function resolveNodeCapabilitiesConfigPath(opts: {
  configPath?: string;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
} = {}): string {
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  const explicitOrEnv =
    opts.configPath?.trim() ||
    getEnvVar(env, 'LEAF_NODE_CAPABILITIES_PATH', platform)?.trim();
  if (explicitOrEnv) {
    if (isWindowsDriveOrUncPath(explicitOrEnv)) {
      return normalizeWindowsDriveLetter(path.win32.normalize(explicitOrEnv));
    }
    // Keep host temp paths usable for Windows simulations on POSIX.
    return platform === 'win32' ? path.resolve(explicitOrEnv) : path.posix.resolve(explicitOrEnv);
  }
  const dataDir = resolveDefaultLocalDataDir({
    platform,
    env,
    ...(opts.homeDir !== undefined ? { homeDir: opts.homeDir } : {}),
  });
  return joinPathForHost(dataDir, 'node-capabilities.json');
}

function canFallbackToLegacyCapabilitiesConfig(
  opts: { configPath?: string; env?: NodeJS.ProcessEnv },
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): boolean {
  if (opts.configPath?.trim()) return false;
  if (getEnvVar(env, 'LEAF_NODE_CAPABILITIES_PATH', platform)?.trim()) return false;
  if (getEnvVar(env, 'LEAF_DATA_DIR', platform)?.trim()) return false;
  return true;
}

function readNodeCapabilitiesConfigFile(
  target: string,
  platform?: NodeJS.Platform,
): NodeCapabilitiesConfig | null {
  let raw: string;
  try {
    raw = stripUtf8Bom(
      readRegularFileStrictSync(target, {
        maxBytes: MAX_NODE_CAPABILITIES_FILE_BYTES,
        forbidHardlinks: false,
        platform,
      }),
    );
  } catch (err: unknown) {
    if (err instanceof PrivateFileError) {
      if (err.code === 'ENOENT') return null;
      if (
        err.code === 'SYMLINK' ||
        err.code === 'NON_REGULAR' ||
        err.code === 'CONCURRENT_SWAP' ||
        err.code === 'TOO_LARGE'
      ) {
        throw new CapabilityConfigSecurityError('INVALID_CONFIG', err.message);
      }
      throw err.cause !== undefined ? err.cause : err;
    }
    throw err;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err: unknown) {
    throw new CapabilityConfigSecurityError(
      'INVALID_CONFIG',
      `Failed to parse ${target}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new CapabilityConfigSecurityError('INVALID_CONFIG', `Invalid config object in ${target}`);
  }
  assertConfigFreeOfSecrets(parsed);
  return parsed as NodeCapabilitiesConfig;
}

export function assertConfigFreeOfSecrets(config: unknown): void {
  const hit = findSecretViolation(config, 'nodeCapabilitiesConfig');
  if (hit) {
    throw new CapabilityConfigSecurityError('SECRET_VIOLATION', hit);
  }
}

export function loadNodeCapabilitiesConfig(opts: {
  configPath?: string;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
} = {}): NodeCapabilitiesConfig | null {
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  const target = resolveNodeCapabilitiesConfigPath(opts);
  const primary = readNodeCapabilitiesConfigFile(target, opts.platform);
  if (primary !== null) return primary;

  if (canFallbackToLegacyCapabilitiesConfig(opts, env, platform)) {
    const home = resolveHomeDir({ homeDir: opts.homeDir, env, platform });
    const legacyTarget = joinPathForHost(home, '.leaf', 'node-capabilities.json');
    if (legacyTarget !== target) {
      return readNodeCapabilitiesConfigFile(legacyTarget, opts.platform);
    }
  }
  return null;
}

/**
 * Atomically writes reference-only `<dataDir>/node-capabilities.json` with mode 0o600.
 * Fail-closed: rejects via `findSecretViolation()` before touching disk and refuses symlinks/non-regular files.
 */
export function saveNodeCapabilitiesConfig(
  config: NodeCapabilitiesConfig,
  opts: { configPath?: string; homeDir?: string; env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform } = {},
): string {
  assertConfigFreeOfSecrets(config);
  // Also ensure the resulting manifest passes secret + 64 KiB validation
  buildNodeCapabilityManifest(config);

  const plat = opts.platform ?? process.platform;
  const target = resolveNodeCapabilitiesConfigPath(opts);
  try {
    writeAtomicPrivateFileSync(target, `${JSON.stringify(config, null, 2)}\n`, {
      mode: NODE_CAPABILITIES_FILE_MODE,
      dirMode: 0o700,
      ensureDir: true,
      fsyncParentDir: false,
      platform: plat,
    });
  } catch (err: unknown) {
    if (err instanceof PrivateFileError && (err.code === 'SYMLINK' || err.code === 'NON_REGULAR')) {
      throw new CapabilityConfigSecurityError(
        'INVALID_CONFIG',
        `Refusing symlink or non-regular file at ${target}`,
      );
    }
    throw err instanceof PrivateFileError && err.cause !== undefined ? err.cause : err;
  }
  return target;
}

export interface MergeScanIntoConfigResult {
  config: NodeCapabilitiesConfig;
}

export function mergeScanIntoConfig(
  existing: NodeCapabilitiesConfig | null,
  scan: NodeScanSummary,
  opts: {
    tiers?: Partial<TierEnablementConfig>;
    maxConcurrency?: number;
    now?: () => number;
  } = {},
): MergeScanIntoConfigResult {
  const now = (opts.now ?? (() => Date.now()))();
  const baseTiers: TierEnablementConfig = {
    ...DEFAULT_TIER_CONFIG,
    ...(existing?.tiers ?? {}),
    ...(opts.tiers ?? {}),
  };

  const maxConcurrency =
    opts.maxConcurrency !== undefined && Number.isInteger(opts.maxConcurrency) && opts.maxConcurrency >= 1
      ? opts.maxConcurrency
      : existing?.maxConcurrency !== undefined && Number.isInteger(existing.maxConcurrency) && existing.maxConcurrency >= 1
        ? existing.maxConcurrency
        : DEFAULT_DESKTOP_MAX_CONCURRENCY;

  const summary = buildCapabilitySummaryFromScan(scan);
  const nextRev = (existing?.manifestRev ?? 0) + 1;

  const config: NodeCapabilitiesConfig = {
    schemaVersion: 1,
    updatedAt: now,
    manifestRev: nextRev,
    maxConcurrency,
    tiers: baseTiers,
    enabledCapabilities: [],
    summary,
  };
  config.enabledCapabilities = extractAdvertisedCapabilities(config);

  return { config };
}

export interface HotSyncWssClientLike {
  updateCapabilities(update: {
    capabilities?: readonly string[];
    manifestRev?: number;
    capabilityManifest?: Record<string, unknown>;
  }): void;
  flushHeartbeat(opts?: {
    includeManifest?: boolean;
    debounceMs?: number;
    immediate?: boolean;
    status?: 'online' | 'draining';
    drainReason?: string;
    timeoutMs?: number;
  }): Promise<boolean>;
}


function readConfigStatSignature(filePath: string): string | null {
  try {
    const st = fs.statSync(filePath);
    return `${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`;
  } catch {
    return null;
  }
}

export interface NodeCapabilitiesWatcherOptions {
  configPath?: string;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  wssClient: HotSyncWssClientLike;
  debounceMs?: number;
  /**
   * Optional pre-publish security clamp/validator invoked in `syncNow()` BEFORE advertising
   * capabilities or manifest to `wssClient.updateCapabilities` / `flushHeartbeat`.
   */
  buildManifest?: typeof buildNodeCapabilityManifest;
  validateBeforePublish?: (config: NodeCapabilitiesConfig) => NodeCapabilitiesConfig;
  onSync?: (config: NodeCapabilitiesConfig, acked: boolean) => void;
  onError?: (err: unknown) => void;
}

/**
 * Watches `~/.leaf/node-capabilities.json` (and supports programmatic toggle updates)
 * with a 250ms debounce triggering `wssClient.flushHeartbeat({ includeManifest: true })`
 * for <2s zero-restart hot sync.
 */
export class NodeCapabilitiesWatcher {
  readonly configPath: string;
  private readonly platform: NodeJS.Platform;
  private readonly wssClient: HotSyncWssClientLike;
  private readonly debounceMs: number;
  private readonly buildManifest: typeof buildNodeCapabilityManifest;
  private readonly validateBeforePublish?: (config: NodeCapabilitiesConfig) => NodeCapabilitiesConfig;
  private readonly onSync?: (config: NodeCapabilitiesConfig, acked: boolean) => void;
  private readonly onError?: (err: unknown) => void;
  private stopWatching: (() => void) | null = null;
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private closed = false;

  constructor(opts: NodeCapabilitiesWatcherOptions) {
    this.platform = opts.platform ?? process.platform;
    this.configPath = resolveNodeCapabilitiesConfigPath({
      configPath: opts.configPath,
      homeDir: opts.homeDir,
      env: opts.env,
      platform: this.platform,
    });
    this.buildManifest = opts.buildManifest ?? buildNodeCapabilityManifest;
    this.wssClient = opts.wssClient;
    this.debounceMs = Math.max(0, opts.debounceMs ?? DEFAULT_HOT_SYNC_DEBOUNCE_MS);
    this.validateBeforePublish = opts.validateBeforePublish;
    this.onSync = opts.onSync;
    this.onError = opts.onError;
  }

  start(): void {
    if (this.closed || this.stopWatching) return;
    const dir = path.dirname(this.configPath);
    const targetName = watchFilenameKey(path.basename(this.configPath), this.platform);
    const isWin = this.platform === 'win32' || process.platform === 'win32';
    fs.mkdirSync(dir, isWin ? { recursive: true } : { recursive: true, mode: 0o700 });
    try {
      const watcher = fs.watch(dir, (_eventType, filename) => {
        if (this.closed) return;
        if (filename && watchFilenameKey(filename.toString(), this.platform) !== targetName) return;
        this.scheduleSync();
      });
      watcher.on('error', (err) => {
        this.onError?.(err);
      });
      watcher.unref?.();
      this.stopWatching = () => watcher.close();
    } catch (err) {
      // Linux can exhaust the per-user inotify quota even with file descriptors available.
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'EMFILE' && code !== 'ENOSPC') throw err;
      const initialSig = readConfigStatSignature(this.configPath);
      let sawWatchFileEvent = false;
      const onChange = () => {
        sawWatchFileEvent = true;
        this.scheduleSync();
      };
      fs.watchFile(this.configPath, { persistent: false, interval: 500 }, onChange);
      // `fs.watchFile` captures its baseline stat asynchronously on the libuv threadpool,
      // so a write immediately after `start()` can be absorbed into that baseline and never
      // emit an event. Re-check once against the synchronous pre-watch snapshot.
      const startupCheckTimer = setTimeout(() => {
        if (this.closed || sawWatchFileEvent) return;
        if (readConfigStatSignature(this.configPath) !== initialSig) {
          this.scheduleSync();
        }
      }, 50);
      startupCheckTimer.unref?.();
      this.stopWatching = () => {
        clearTimeout(startupCheckTimer);
        fs.unwatchFile(this.configPath, onChange);
      };
      this.onError?.(err);
    }
  }

  /**
   * Programmatic toggle helper: persists updated config (0600 on POSIX, Windows-safe atomic write on win32) and schedules debounced hot sync.
   */
  applyAndSync(nextConfig: NodeCapabilitiesConfig): void {
    saveNodeCapabilitiesConfig(nextConfig, { configPath: this.configPath, platform: this.platform });
    this.scheduleSync();
  }

  scheduleSync(): void {
    if (this.closed) return;
    if (this.debounceTimer !== null) clearTimeout(this.debounceTimer);
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      void this.syncNow();
    }, this.debounceMs);
    this.debounceTimer.unref?.();
  }

  async syncNow(): Promise<boolean> {
    if (this.closed) return false;
    try {
      const rawConfig = loadNodeCapabilitiesConfig({ configPath: this.configPath });
      if (!rawConfig) return false;
      const config = this.validateBeforePublish ? this.validateBeforePublish(rawConfig) : rawConfig;
      assertConfigFreeOfSecrets(config);
      const capabilities = extractAdvertisedCapabilities(config);
      const manifest = this.buildManifest(config);
      this.wssClient.updateCapabilities({
        capabilities,
        manifestRev: config.manifestRev,
        capabilityManifest: manifest,
      });
      const acked = await this.wssClient.flushHeartbeat({
        includeManifest: true,
        immediate: true,
      });
      this.onSync?.(config, acked);
      return acked;
    } catch (err: unknown) {
      this.onError?.(err);
      return false;
    }
  }

  close(): void {
    this.closed = true;
    if (this.debounceTimer !== null) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    this.stopWatching?.();
    this.stopWatching = null;
  }
}
