/** Persistence and passive discovery for the desktop node. */
import { isDeepStrictEqual } from 'node:util';
import { buildDesktopTurnManifest } from './node-wss-identity.ts';
import {
  DEFAULT_TIER_CONFIG,
  NodeCapabilitiesWatcher,
  extractAdvertisedCapabilities,
  loadNodeCapabilitiesConfig,
  resolveNodeCapabilitiesConfigPath,
  saveNodeCapabilitiesConfig,
  scanLocalNodeCapabilities,
  type HotSyncWssClientLike,
  type NodeCapabilitiesConfig,
  type NodeScanOptions,
  type NodeScanSummary,
} from '../../../packages/node/src/index.ts';
import type { NodeScanSnapshot } from '../../../packages/platform/src/desktop-contracts/contracts.ts';
import { backupCorruptJsonFile } from './sidecar-extended.ts';
import {
  buildDesktopScanEnv,
  buildPersistedNodeCapabilitiesConfig,
  buildUiScanSnapshot,
} from './scan-adapter.ts';

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

function isValidNodeCapabilitiesSchema(disk: unknown): disk is NodeCapabilitiesConfig {
  if (!isObj(disk) || disk.schemaVersion !== 1) return false;
  if (!isObj(disk.summary) || !Array.isArray(disk.summary.codingClis) || !Array.isArray(disk.summary.localModels)) return false;
  return typeof disk.manifestRev === 'number' && Number.isSafeInteger(disk.manifestRev) && disk.manifestRev >= 1;
}

export interface DesktopConfigSyncOptions {
  readonly nodeId: string;
  readonly nodeName: string;
  readonly configPath?: string;
  readonly homeDir?: string;
  readonly env: NodeJS.ProcessEnv;
  readonly platform: NodeJS.Platform;
  readonly maxConcurrency: number;
  readonly scanOptions: Omit<NodeScanOptions, 'homeDir' | 'env' | 'platform' | 'now'>;
  readonly wssClient?: HotSyncWssClientLike;
  readonly hotReloadDebounceMs?: number;
  readonly enableHotReloadWatcher: boolean;
  readonly now: () => number;
  readonly onExternalDiskSynced: (securityClamped: boolean) => void;
}

export class DesktopConfigSync {
  readonly configPath: string;
  readonly #opts: DesktopConfigSyncOptions;
  #nodeId: string;
  #lastScan: NodeScanSummary | null = null;
  #hasCompletedFullScan = false;
  #persistedConfig: NodeCapabilitiesConfig | null = null;
  #corruptManifestRevFloor = 0;
  #watcher: NodeCapabilitiesWatcher | null = null;
  #closed = false;

  constructor(opts: DesktopConfigSyncOptions) {
    this.#opts = opts;
    this.#nodeId = opts.nodeId;
    this.configPath = resolveNodeCapabilitiesConfigPath({
      configPath: opts.configPath,
      homeDir: opts.homeDir,
      env: opts.env,
      platform: opts.platform,
    });
  }

  setNodeId(nextNodeId: string): void {
    const trimmed = nextNodeId.trim();
    if (trimmed) this.#nodeId = trimmed;
  }

  getAuthoritativeManifestUpdate(): { capabilities: string[]; manifestRev: number; capabilityManifest: Record<string, unknown> } | null {
    const cfg = this.#persistedConfig;
    return cfg
      ? { capabilities: extractAdvertisedCapabilities(cfg), manifestRev: cfg.manifestRev, capabilityManifest: buildDesktopTurnManifest(cfg) }
      : null;
  }

  async pushCurrentManifestNow(): Promise<boolean> {
    if (this.#closed || !this.#opts.wssClient || !this.#persistedConfig) return false;
    const cfg = this.#persistedConfig;
    this.#opts.wssClient.updateCapabilities({
      capabilities: extractAdvertisedCapabilities(cfg),
      manifestRev: cfg.manifestRev,
      capabilityManifest: buildDesktopTurnManifest(cfg),
    });
    return await this.#opts.wssClient.flushHeartbeat({ immediate: true, includeManifest: true }).catch(() => false);
  }

  hydrateFromDisk(): { tier2Enabled: boolean; needsTierRewrite: boolean; corruptedBackupPath: string | null } {
    try {
      const disk = loadNodeCapabilitiesConfig({ configPath: this.configPath });
      if (!disk || !isValidNodeCapabilitiesSchema(disk)) {
        return { tier2Enabled: false, needsTierRewrite: Boolean(disk), corruptedBackupPath: null };
      }
      this.#persistedConfig = disk;
      const safeTiers = disk.tiers?.tier2LocalCredentials === true;
      const needsTierRewrite = !isDeepStrictEqual(disk.tiers, { ...DEFAULT_TIER_CONFIG, tier2LocalCredentials: safeTiers });
      return { tier2Enabled: safeTiers, needsTierRewrite, corruptedBackupPath: null };
    } catch {
      const backed = backupCorruptJsonFile(this.configPath, this.#opts.now(), this.#opts.platform);
      if (backed) {
        const rev = /"manifestRev"\s*:\s*(\d+)/.exec(backed.rawText)?.[1];
        const extracted = rev ? Number.parseInt(rev, 10) : 0;
        this.#corruptManifestRevFloor = Math.max(2, extracted + 1, Math.floor(this.#opts.now() / 1000));
      }
      return { tier2Enabled: false, needsTierRewrite: false, corruptedBackupPath: backed?.backupPath ?? null };
    }
  }

  startWatcher(): void {
    if (this.#closed || !this.#opts.enableHotReloadWatcher || this.#watcher) return;
    const wss = this.#opts.wssClient ?? { updateCapabilities: () => undefined, flushHeartbeat: async () => true };
    this.#watcher = new NodeCapabilitiesWatcher({
      configPath: this.configPath,
      platform: this.#opts.platform,
      wssClient: wss,
      buildManifest: buildDesktopTurnManifest,
      debounceMs: this.#opts.hotReloadDebounceMs === undefined ? undefined : Math.max(0, Math.min(1_500, Math.trunc(this.#opts.hotReloadDebounceMs))),
      validateBeforePublish: (disk) => this.#validateExternalConfig(disk),
    });
    this.#watcher.start();
  }

  #validateExternalConfig(disk: NodeCapabilitiesConfig): NodeCapabilitiesConfig {
    if (this.#closed) return this.#persistedConfig ?? disk;
    const previous = this.#persistedConfig;
    const localCredentials = disk.tiers?.tier2LocalCredentials === true;
    const rawCaps = Array.isArray(disk.enabledCapabilities) ? disk.enabledCapabilities : [];
    const safe = buildPersistedNodeCapabilitiesConfig({
      // A first external write may precede discovery. Accept its credential choice,
      // but do not let it advertise unverified tools or models.
      existing: previous ?? {
        ...disk,
        summary: { ...disk.summary, codingClis: [], localModels: [], desktopCapabilities: [] },
      },
      scan: this.#lastScan,
      localCredentials,
      maxConcurrency: this.#opts.maxConcurrency,
      nowMs: this.#opts.now(),
      hasFullScan: this.#hasCompletedFullScan,
    });
    if (!safe) throw new Error('Waiting for the initial local capability scan');
    const unsafe = rawCaps.some((cap) => typeof cap !== 'string' || !safe.enabledCapabilities.includes(cap));
    const missing = safe.enabledCapabilities.some((cap) => !rawCaps.includes(cap));
    const rewrite = unsafe || missing || !isDeepStrictEqual(disk.tiers, safe.tiers);
    const baseRev = Math.max(this.#corruptManifestRevFloor, previous?.manifestRev ?? 0, disk.manifestRev || 0);
    safe.manifestRev = rewrite ? baseRev + 1 : baseRev;
    this.#persistedConfig = safe;
    if (rewrite) saveNodeCapabilitiesConfig(safe, { configPath: this.configPath, platform: this.#opts.platform });
    this.#opts.onExternalDiskSynced(rewrite);
    return safe;
  }

  async runFullScan(quick = false): Promise<{ scan: NodeScanSummary; snapshot: NodeScanSnapshot }> {
    const scanEnv = buildDesktopScanEnv(this.#opts.env, this.#opts.homeDir, this.#opts.platform);
    // macOS cold starts need the individual CLI budgets, including Keychain access.
    // On Windows, bound total CLI + local-model probe wall time strictly below the 15s Tauri RPC deadline.
    const timeout = this.#opts.platform === 'win32'
      ? (this.#hasCompletedFullScan ? 5_000 : 3_000)
      : this.#opts.platform === 'linux' && !this.#hasCompletedFullScan ? 1_200 : undefined;
    const winBudgets = this.#opts.platform === 'win32'
      ? {
          cliScanDeadlineMs: this.#hasCompletedFullScan ? 9_500 : 7_500,
          localModelTimeoutMs: this.#hasCompletedFullScan ? 1_200 : 800,
        }
      : undefined;
    const scan = await scanLocalNodeCapabilities({
      ...(timeout !== undefined ? { cliAuthProbeTimeoutMs: timeout } : {}),
      ...winBudgets,
      ...this.#opts.scanOptions,
      ...(quick ? { skipCliAuthProbe: true } : {}),
      homeDir: this.#opts.homeDir,
      env: scanEnv,
      platform: this.#opts.platform,
      now: this.#opts.now,
    });
    const snapshot = buildUiScanSnapshot({
      scan,
      nodeId: this.#nodeId,
      nodeName: this.#opts.nodeName,
      homeDir: this.#opts.homeDir,
      env: scanEnv,
    });
    return { scan, snapshot };
  }

  invalidateScan(): void {
    this.#lastScan = null;
    this.#hasCompletedFullScan = false;
  }

  acceptScan(scan: NodeScanSummary, quick: boolean): void {
    this.#lastScan = scan;
    this.#hasCompletedFullScan = !quick;
  }

  persist(localCredentials: boolean): void {
    if (this.#closed) return;
    const next = buildPersistedNodeCapabilitiesConfig({
      existing: this.#persistedConfig,
      scan: this.#lastScan,
      localCredentials,
      maxConcurrency: this.#opts.maxConcurrency,
      nowMs: this.#opts.now(),
      hasFullScan: this.#hasCompletedFullScan,
    });
    if (!next) return;
    if (this.#corruptManifestRevFloor > next.manifestRev) next.manifestRev = this.#corruptManifestRevFloor;
    this.#persistedConfig = next;
    saveNodeCapabilitiesConfig(next, { configPath: this.configPath, platform: this.#opts.platform });
    this.#opts.wssClient?.updateCapabilities({
      capabilities: extractAdvertisedCapabilities(next),
      manifestRev: next.manifestRev,
      capabilityManifest: buildDesktopTurnManifest(next),
    });
    this.#watcher?.scheduleSync();
  }

  close(): void {
    this.#closed = true;
    this.#watcher?.close();
    this.#watcher = null;
  }
}
