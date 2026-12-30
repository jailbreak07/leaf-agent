// Owner-only `GET /api/onboarding/local-tools` route.
// Enables browser-mode Web Console sessions launched via `leaf up` (without a paired Tauri
// execution node) to passively discover host-installed Coding CLIs and local Ollama / LM Studio
// model runtimes without reading third-party credential files or blocking the Gateway event loop.

import {
  OFFICIAL_CLI_AUTH_STATUS_COMMANDS,
  cliCatalogIdToShortId,
  cliProbeProfileKey,
  isBlankLocalCliProfile,
  isCliProbeAuthCacheFresh,
  probeOfficialCliAuthStatusAsync,
  readCliProbeDiskCache,
  resolveCliAuthProbeTimeoutMs,
  resolveHomeDir,
  resolvePlatformScanEnv,
  scanCodingClis,
  scanLocalModels,
  shortIdToCliCatalogId,
  shouldScanSystemDirs,
  type CanonicalCliCatalogId,
  type CodingCliDiscovery,
  type LocalModelEndpointDiscovery,
  type PassiveCliModelOption,
} from '../../../node/src/index.ts';
import { allowsLocalAmbientCliEnv, redactSecrets } from '../../../platform/src/index.ts';
import { listCliDescriptors, localModelByRuntime } from '@leaf/platform/provider-descriptors';
import { sendError, sendJson } from '../auth.ts';
import { isManagedRuntimeMode } from '../managed-runtime.ts';
import { admitRoute, readEffectiveSettings, type RouteRequest } from './context.ts';
import {
  canDeferBlankCliProfiles,
  invalidateCliProbeCacheForCli,
  nextCliObservationSeq,
  readRecentCliProbeSnapshot,
  readSharedShortCliProbeCache,
  registerRecentCliScanProbeListener,
  writeSharedShortCliProbeCache,
  type CliModelsProbeResult,
} from './onboarding-cli-models.ts';

export interface GatewayLocalCodingCliEntry {
  readonly id: CanonicalCliCatalogId;
  readonly name: string;
  readonly binaryPath: string;
  /** Exact terminal command to authenticate this CLI on the scanned host. */
  readonly loginCommand?: string;
  readonly version: string | null;
  readonly readiness: 'ready' | 'needs_sign_in' | 'unknown' | 'unsupported';
  readonly credential: {
    readonly kind: 'oauth_session' | 'file';
    readonly locator: string;
    readonly uploaded: false;
  } | null;
  readonly subscriptionType?: string;
  readonly configuredModel?: string | null;
  readonly suggestedModels?: readonly PassiveCliModelOption[];
  readonly ideDetected?: boolean;
  readonly ideInstallPath?: string | null;
  readonly note?: string;
}

export interface GatewayLocalModelRuntimeEntry {
  readonly id: 'rt-ollama' | 'rt-lmstudio';
  readonly runtime: 'ollama' | 'lm_studio';
  readonly endpoint: string;
  readonly reachable: boolean;
  readonly models: readonly string[];
}

export interface GatewayLocalToolsScanResult {
  readonly ok: true;
  readonly platform: 'macos' | 'windows' | 'linux';
  readonly scannedAt: string;
  readonly scanLatencyMs: number;
  readonly codingClis: readonly GatewayLocalCodingCliEntry[];
  readonly localModels: readonly GatewayLocalModelRuntimeEntry[];
}

export interface GatewayLocalToolsScanOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly refresh?: boolean;
  readonly includeSystemDirs?: boolean;
  readonly skipCliAuthProbe?: boolean;
  /** Defer first-paint model probes only for profiles with no local setup. */
  readonly deferBlankProfiles?: boolean;
  readonly skipLocalModels?: boolean;
  readonly cliAuthProbeTimeoutMs?: number;
  /** Shared wall-clock budget for PATH discovery and all auth probes, including pool homes. */
  readonly cliScanDeadlineMs?: number;
  readonly localModelTimeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
}

export type GatewayLocalToolsScanner = (
  opts: GatewayLocalToolsScanOptions,
) => Promise<GatewayLocalToolsScanResult>;

const CATALOG_CLI_LABELS = Object.freeze(Object.fromEntries(
  listCliDescriptors('scan').map((descriptor) => [descriptor.id, descriptor.label]),
));
const CLI_DISPLAY_NAMES: Readonly<Record<CodingCliDiscovery['id'], string>> = {
  claude: CATALOG_CLI_LABELS.claude ?? 'Claude Code',
  codex: `${CATALOG_CLI_LABELS.codex ?? 'Codex'} CLI`,
  agy: `${CATALOG_CLI_LABELS.agy ?? 'Antigravity'} CLI`,
  opencode: CATALOG_CLI_LABELS.opencode ?? 'OpenCode',
  devin: `${CATALOG_CLI_LABELS.devin ?? 'Devin'} CLI`,
  kimi: CATALOG_CLI_LABELS.kimi ?? 'Kimi Code',
  pi: `${CATALOG_CLI_LABELS.pi ?? 'Pi'} CLI`,
};

// Keep these commands in the browser-facing inventory so a detected but
// unauthenticated CLI always has one exact next step. These are intentionally
// the same commands used by `leaf setup --runtime auto`.
const CLI_LOGIN_COMMANDS: Readonly<Record<CodingCliDiscovery['id'], string>> = {
  claude: 'claude auth login',
  codex: 'codex login',
  agy: 'agy acp --login',
  opencode: 'opencode auth login',
  devin: 'devin auth login',
  kimi: 'kimi login',
  pi: 'pi auth login',
};

const ANTIGRAVITY_IDE_ONLY_NOTE =
  '仅检测到 Antigravity 桌面端，缺少独立的 agy 命令行工具。请安装并登录 agy CLI，或直接选用其他已就绪的 CLI。';
const ANTIGRAVITY_IDE_UNAUTH_CLI_NOTE =
  '检测到 Antigravity CLI 与 IDE，但 agy 尚未完成独立登录（IDE 登录态不会自动共享给 CLI）。请点击「一键登录」或在终端运行 agy acp --login。';
const ANTIGRAVITY_IDE_UNKNOWN_CLI_NOTE =
  '检测到 Antigravity IDE 与 agy CLI，暂未确认 agy CLI 的独立登录状态（IDE 登录态不会自动共享给 CLI），可稍后重新检测或在终端确认。';
const CLI_AUTH_UNKNOWN_NOTE =
  '本机鉴权状态探测超时或暂未确认，可稍后重新检测或在终端确认登录状态。';

function mapNodePlatformToUi(platform: NodeJS.Platform): 'macos' | 'windows' | 'linux' {
  if (platform === 'darwin') return 'macos';
  if (platform === 'win32') return 'windows';
  return 'linux';
}

function sanitizeNote(raw: string | null | undefined): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = redactSecrets(raw).replace(/[\r\n\t]+/g, ' ').trim();
  return trimmed ? trimmed.slice(0, 240) : undefined;
}

function mergeLiveProbeModels(
  configuredModel: string | null | undefined,
  liveModels: readonly PassiveCliModelOption[] | undefined,
  fallbackModels: readonly PassiveCliModelOption[] | undefined,
): readonly PassiveCliModelOption[] | undefined {
  if (!liveModels || liveModels.length === 0) {
    return Array.isArray(fallbackModels) && fallbackModels.length > 0 ? fallbackModels : undefined;
  }
  const configured = typeof configuredModel === 'string' && configuredModel.trim() ? configuredModel.trim() : null;
  if (!configured) return [...liveModels];
  const idx = liveModels.findIndex((m) => m.id.toLowerCase() === configured.toLowerCase());
  if (idx >= 0) {
    return liveModels.map((m, i) => (i === idx ? { ...m, isDefault: true } : m));
  }
  return [{ id: configured, isDefault: true, source: 'local_config' }, ...liveModels];
}

function defaultScanBudgetMs(platform: NodeJS.Platform): number {
  return platform === 'win32' ? 10_000 : 15_000;
}

const UNKNOWN_AUTH = { authState: 'unknown', locator: null, version: null } as const;

async function probeCliAuthStatusAsync(
  cli: CodingCliDiscovery,
  opts: {
    readonly env: NodeJS.ProcessEnv;
    readonly platform: NodeJS.Platform;
    readonly deadline: number;
    readonly timeoutOverrideMs?: number;
    readonly refresh?: boolean;
  },
): Promise<{
  readonly authState: 'authenticated' | 'unauthenticated' | 'unknown';
  readonly locator: string | null;
  readonly version: string | null;
  readonly subscriptionType?: string;
  readonly models?: readonly PassiveCliModelOption[];
}> {
  const binaryPath = cli.binaryPath;
  if (!binaryPath || performance.now() >= opts.deadline) return UNKNOWN_AUTH;

  const canonicalId = shortIdToCliCatalogId(cli.id);
  const spec = OFFICIAL_CLI_AUTH_STATUS_COMMANDS[cli.id];
  if (!spec) return UNKNOWN_AUTH;

  // Reuse a fresh short-TTL live `agy models` / `cli-models` probe to avoid running
  // duplicate slow `agy models` invocations back-to-back during onboarding.
  if (canonicalId === 'cli-antigravity' && !opts.refresh) {
    const shared = readSharedShortCliProbeCache({
      cliId: canonicalId,
      binaryPath,
      env: opts.env,
      platform: opts.platform,
    });
    if (shared && shared.models.length > 0) {
      return {
        authState: 'authenticated',
        locator: shared.locator ?? `${spec.displayCommand}（本机已登录）`,
        version: shared.version,
        subscriptionType: shared.subscriptionType,
        models: shared.models,
      };
    }
  }

  const homeDir = resolveHomeDir({ env: opts.env, platform: opts.platform });
  // Always run the live non-blocking official CLI auth-status probe on rescan so external
  // terminal logouts or OAuth token expiry are detected immediately rather than masked for 24h
  // by the binary-fingerprint disk cache.
  const remaining = Math.ceil(opts.deadline - performance.now());
  if (remaining <= 0) return UNKNOWN_AUTH;
  const controller = new AbortController();
  const expired = Promise.withResolvers<null>();
  // A per-process timeout starts over for every pool home. Stop the whole chain
  // at the scan deadline without waiting for child exit or inherited pipes.
  const timer = setTimeout(() => {
    expired.resolve(null);
    controller.abort();
  }, remaining);
  const timeoutMs = resolveCliAuthProbeTimeoutMs(cli.id, {
    binaryPath, platform: opts.platform, timeoutOverrideMs: opts.timeoutOverrideMs,
  });
  const probed = await Promise.race([
    expired.promise,
    probeOfficialCliAuthStatusAsync(cli.id, binaryPath, {
      homeDir,
      env: opts.env,
      platform: opts.platform,
      preserveAmbientProviderKeys: allowsLocalAmbientCliEnv(opts.env),
      cliAuthProbeTimeoutMs: Math.min(remaining, timeoutMs),
      signal: controller.signal,
    }),
  ]).finally(() => clearTimeout(timer));
  if (!probed || performance.now() >= opts.deadline) return UNKNOWN_AUTH;

  if (probed.status === 'unauthenticated') {
    if (canonicalId) {
      try {
        invalidateCliProbeCacheForCli(canonicalId, {
          env: opts.env,
          platform: opts.platform,
        });
      } catch {
        // ignore cache invalidation errors
      }
    }
    return { authState: 'unauthenticated', locator: null, version: null };
  }

  let authState: 'authenticated' | 'unauthenticated' | 'unknown' = probed.status;
  let version: string | null = null;
  let models: readonly PassiveCliModelOption[] | undefined =
    Array.isArray(probed.models) && probed.models.length > 0 ? probed.models : undefined;
  if (canonicalId) {
    try {
      const disk = readCliProbeDiskCache<CliModelsProbeResult>({
        cliId: canonicalId,
        cwd: homeDir,
        binaryPath,
        env: opts.env,
        platform: opts.platform,
      });
      if (disk.hit) {
        if (probed.status === 'authenticated' && typeof disk.entry?.data?.version === 'string') {
          version = disk.entry.data.version;
        } else if (
          probed.status === 'unknown' &&
          disk.entry?.data?.authState === 'authenticated' &&
          isCliProbeAuthCacheFresh(disk.entry)
        ) {
          authState = 'authenticated';
          if (typeof disk.entry.data.version === 'string') {
            version = disk.entry.data.version;
          }
          if (!models && Array.isArray(disk.entry.data.models) && disk.entry.data.models.length > 0) {
            models = disk.entry.data.models;
          }
        }
      }
    } catch {
      // ignore disk cache read errors
    }
  }

  const locator =
    authState === 'authenticated'
      ? probed.locator?.includes('runtime pool')
        ? `${spec.displayCommand}（运行池已登录）`
        : `${spec.displayCommand}（本机已登录）`
      : null;

  if (canonicalId === 'cli-antigravity' && authState === 'authenticated' && models && models.length > 0) {
    writeSharedShortCliProbeCache({
      cliId: canonicalId,
      binaryPath,
      env: opts.env,
      platform: opts.platform,
      authState: 'authenticated',
      models,
      version,
      subscriptionType: probed.subscriptionType,
      locator,
    });
  }

  return {
    authState,
    locator,
    version,
    subscriptionType: probed.subscriptionType,
    ...(models ? { models } : {}),
  };
}

function canDeferModelProbe(cli: CodingCliDiscovery, env: NodeJS.ProcessEnv, platform: NodeJS.Platform): boolean {
  if (cli.authStatus === 'unauthenticated') return true;
  if (!cli.binaryPath || cli.configuredModel || !isBlankLocalCliProfile(cli.id, env, platform)) return false;
  const cliId = shortIdToCliCatalogId(cli.id);
  if (!cliId) return false;
  const cached = readCliProbeDiskCache<CliModelsProbeResult>({
    cliId, env, platform, binaryPath: cli.binaryPath, cwd: resolveHomeDir({ env, platform }), allowOtherCwds: true,
  });
  return cached.entry?.data.authState !== 'authenticated';
}

export async function scanGatewayLocalTools(
  opts: GatewayLocalToolsScanOptions = {},
): Promise<GatewayLocalToolsScanResult> {
  const started = performance.now();
  const platform = opts.platform ?? process.platform;
  const deadline = started + (opts.cliScanDeadlineMs ?? defaultScanBudgetMs(platform));
  const remainingMs = () => Math.max(0, Math.ceil(deadline - performance.now()));
  const rawEnv = opts.env ?? process.env;
  const includeSystemDirs = opts.includeSystemDirs ?? shouldScanSystemDirs(rawEnv, platform);
  const scanEnv =
    includeSystemDirs === false
      ? rawEnv
      : resolvePlatformScanEnv(rawEnv, undefined, platform, { includeSystemDirs });

  // Start async loopback local-model probes immediately in parallel with fast synchronous CLI PATH scan
  const localModelsPromise = scanLocalModels({
    skipLocalModels: opts.skipLocalModels || remainingMs() === 0,
    env: scanEnv,
    platform,
    localModelTimeoutMs: Math.min(opts.localModelTimeoutMs ?? 600, remainingMs()),
    fetchFn: opts.fetchImpl,
  });

  const discoveredClis = scanCodingClis({
    env: scanEnv,
    platform,
    includeSystemDirs,
    skipCliAuthProbe: true,
    cliScanDeadlineMs: remainingMs(),
  });

  const skipAuthProbe =
    opts.skipCliAuthProbe === true || rawEnv.LEAF_SKIP_CLI_AUTH_PROBE?.trim() === '1';

  const authProbeEntries = await Promise.all(
    discoveredClis.map(async (cli) => {
      if (!cli.found || !cli.binaryPath || cli.hasCredentialFile || skipAuthProbe) {
        return {
          cli,
          authState: cli.hasCredentialFile
            ? ('authenticated' as const)
            : opts.deferBlankProfiles && cli.found && canDeferModelProbe(cli, scanEnv, platform)
              ? ('unauthenticated' as const)
              : ('unknown' as const),
          locator: cli.credentialLocator ?? null,
          version: null as string | null,
          subscriptionType: undefined,
          models: undefined as readonly PassiveCliModelOption[] | undefined,
        };
      }
      const probed = await probeCliAuthStatusAsync(cli, {
        env: scanEnv,
        platform,
        deadline,
        timeoutOverrideMs: opts.cliAuthProbeTimeoutMs,
        refresh: opts.refresh,
      });
      return { cli, ...probed };
    }),
  );

  const rawLocalModels: LocalModelEndpointDiscovery[] = await localModelsPromise;

  const codingClis: GatewayLocalCodingCliEntry[] = [];
  for (const { cli, authState, locator, version, subscriptionType, models } of authProbeEntries) {
    const id = shortIdToCliCatalogId(cli.id);
    if (!id) continue;

    if (cli.found && cli.binaryPath !== null) {
      const isReady = cli.hasCredentialFile || authState === 'authenticated';
      const readiness: GatewayLocalCodingCliEntry['readiness'] = isReady
        ? 'ready'
        : authState === 'unauthenticated'
          ? 'needs_sign_in'
          : 'unknown';
      const note =
        isReady
          ? undefined
          : cli.id === 'agy' && cli.ideDetected
            ? authState === 'unauthenticated'
              ? ANTIGRAVITY_IDE_UNAUTH_CLI_NOTE
              : ANTIGRAVITY_IDE_UNKNOWN_CLI_NOTE
            : readiness === 'unknown'
              ? sanitizeNote(cli.detectionNote) ?? CLI_AUTH_UNKNOWN_NOTE
              : sanitizeNote(cli.detectionNote);
      const credential: GatewayLocalCodingCliEntry['credential'] = isReady
        ? {
            kind: 'oauth_session',
            locator: locator || '本机已登录凭证（保留在本机）',
            uploaded: false,
          }
        : null;
      const suggestedModels = mergeLiveProbeModels(cli.configuredModel, models, cli.suggestedModels);
      codingClis.push({
        id,
        name: CLI_DISPLAY_NAMES[cli.id],
        binaryPath: cli.binaryPath,
        loginCommand: CLI_LOGIN_COMMANDS[cli.id],
        version,
        readiness,
        credential,
        ...(subscriptionType ? { subscriptionType } : {}),
        ...(cli.configuredModel !== undefined ? { configuredModel: cli.configuredModel } : {}),
        ...(suggestedModels && suggestedModels.length > 0
          ? { suggestedModels }
          : {}),
        ...(cli.ideDetected ? { ideDetected: true, ideInstallPath: cli.ideInstallPath ?? null } : {}),
        ...(note ? { note } : {}),
      });
    } else if (cli.geminiCliDetected) {
      codingClis.push({
        id,
        name: CLI_DISPLAY_NAMES[cli.id],
        binaryPath: '',
        loginCommand: CLI_LOGIN_COMMANDS[cli.id],
        version: null,
        readiness: 'unsupported',
        credential: null,
        note: '已检测到 Gemini CLI，但此项需使用独立的 Antigravity CLI（agy）。请安装并登录 agy，或直接选用其他已就绪的 CLI。',
      });
    } else if (cli.ideDetected) {
      codingClis.push({
        id,
        name: cli.id === 'agy' ? 'Antigravity IDE' : CLI_DISPLAY_NAMES[cli.id],
        binaryPath: cli.ideInstallPath ?? '',
        loginCommand: CLI_LOGIN_COMMANDS[cli.id],
        version: null,
        readiness: 'unsupported',
        credential: null,
        ideDetected: true,
        ideInstallPath: cli.ideInstallPath ?? null,
        note: cli.id === 'agy' ? ANTIGRAVITY_IDE_ONLY_NOTE : sanitizeNote(cli.detectionNote),
      });
    }
  }

  const localModels: GatewayLocalModelRuntimeEntry[] = rawLocalModels.map((m) => {
    const descriptor = localModelByRuntime(m.provider === 'ollama' ? 'ollama' : 'lm_studio');
    return {
    id: descriptor?.runtimeId ?? (m.provider === 'ollama' ? 'rt-ollama' : 'rt-lmstudio'),
    runtime: descriptor?.desktopRuntime ?? (m.provider === 'ollama' ? 'ollama' : 'lm_studio'),
    endpoint: m.baseUrl,
    reachable: m.reachable,
    models: m.models
      .map((name) => sanitizeNote(name))
      .filter((name): name is string => Boolean(name)),
    };
  });

  return {
    ok: true,
    platform: mapNodePlatformToUi(platform),
    scannedAt: new Date().toISOString(),
    scanLatencyMs: Math.max(1, Math.round(performance.now() - started)),
    codingClis,
    localModels,
  };
}

// Settings already runs the official CLI checks. Keep only the fields needed for a
// subsequent export or runtime-switch guard, without retaining credentials or model lists.
type CliSnapshot = Pick<GatewayLocalCodingCliEntry, 'id' | 'name' | 'binaryPath' | 'readiness' | 'version'> & {
  at?: number;
  seq?: number;
};
const RECENT_CLI_SCAN_TTL_MS = 5 * 60 * 1_000;
const recentScans = new WeakMap<RouteRequest['ctx']['store'], { at: number; seq: number; profile: string; clis: CliSnapshot[] }>();

// Keep the HTTP inventory separate from the longer-lived runtime-switch guard.
// A cache hit must never advance the guard's observation time.
const INVENTORY_TTL_MS = 15_000;
interface InventoryScan {
  result: Promise<GatewayLocalToolsScanResult>;
  path: string | undefined;
  profile: string;
  refresh: boolean;
  expiresAt?: number;
}
const quickScans = new WeakMap<RouteRequest['ctx']['store'], InventoryScan>();
const fullScans = new WeakMap<RouteRequest['ctx']['store'], InventoryScan>();

function toCliSnapshots(clis: readonly GatewayLocalCodingCliEntry[], at: number, seq: number): CliSnapshot[] {
  return clis.map(({ id, name, binaryPath, readiness, version }) => ({
    id,
    name,
    binaryPath,
    readiness,
    version,
    at,
    seq,
  }));
}

export function invalidateRecentCliScan(
  store: RouteRequest['ctx']['store'] | null | undefined,
  _cliId?: CanonicalCliCatalogId,
): void {
  if (!store) return;
  recentScans.delete(store);
  quickScans.delete(store);
  fullScans.delete(store);
}

export function syncRecentCliScanWithProbe(
  store: RouteRequest['ctx']['store'] | null | undefined,
  result: CliModelsProbeResult,
  probedAt: number = Date.now(),
  seq: number = nextCliObservationSeq(),
): void {
  if (!store || result.preview === true) return;
  const recent = recentScans.get(store);
  if (!recent || Date.now() - recent.at >= RECENT_CLI_SCAN_TTL_MS) return;

  const idx = recent.clis.findIndex((c) => c.id === result.cliId);
  const existing = idx >= 0 ? recent.clis[idx] : undefined;
  const existingAt = existing?.at ?? recent.at;
  const existingSeq = existing?.seq ?? recent.seq;
  if (probedAt < existingAt || (probedAt === existingAt && seq < existingSeq)) return;

  if (result.installationState === 'not_found') {
    fullScans.delete(store);
    quickScans.delete(store);
    if (idx >= 0) recent.clis.splice(idx, 1);
    return;
  }

  let nextReadiness: GatewayLocalCodingCliEntry['readiness'] | null = null;
  if (result.installationState === 'unsupported') {
    nextReadiness = 'unsupported';
  } else if (result.authState === 'authenticated') {
    nextReadiness = 'ready';
  } else if (result.authState === 'unauthenticated') {
    nextReadiness = 'needs_sign_in';
  } else if (result.authState === 'unknown' && result.installationState === 'available' && existing?.readiness === 'unsupported') {
    nextReadiness = 'unknown';
  }
  if (!nextReadiness) return;
  if (existing?.readiness !== nextReadiness) fullScans.delete(store);

  const shortId = cliCatalogIdToShortId(result.cliId);
  const nextEntry: CliSnapshot = {
    id: result.cliId,
    name: existing?.name || CLI_DISPLAY_NAMES[shortId] || result.cliId,
    binaryPath: result.binaryPath ?? existing?.binaryPath ?? '',
    version: result.version !== undefined ? result.version : (existing?.version ?? null),
    readiness: nextReadiness,
    at: probedAt,
    seq,
  };
  if (idx >= 0) {
    recent.clis[idx] = nextEntry;
  } else {
    recent.clis.push(nextEntry);
  }
}

registerRecentCliScanProbeListener(syncRecentCliScanWithProbe, (ctx, id) => {
  const scan = fullScans.get(ctx.store);
  if (!scan?.expiresAt || scan.expiresAt <= (ctx.now ?? Date.now)() || scan.path !== (ctx.env ?? process.env).PATH || scan.profile !== cliProbeProfileKey(ctx.env)) return;
  const inventory = recentScans.get(ctx.store);
  if (!inventory) return;
  const cli = inventory.clis.find(c => c.id === id);
  if (!cli) return 'not_found';
  if (cli.readiness === 'needs_sign_in' || cli.readiness === 'unsupported') return cli.readiness;
});

export async function checkCliRuntimeReadiness(
  ctx: RouteRequest['ctx'],
  shortCliId: string,
): Promise<{ code: string; message: string } | null> {
  const cliId = shortIdToCliCatalogId(shortCliId as CodingCliDiscovery['id']);
  if (!cliId) return null;
  const fallbackName = CLI_DISPLAY_NAMES[shortCliId as CodingCliDiscovery['id']] ?? shortCliId;
  const evaluateEntry = (entry: CliSnapshot | undefined): { code: string; message: string } | null => {
    if (!entry) return null;
    const label = entry.name || fallbackName;
    if (entry.readiness === 'needs_sign_in') {
      // The next inventory request may follow an external sign-in.
      fullScans.delete(ctx.store);
      return { code: 'CLI_NOT_SIGNED_IN', message: `${label} 需登录，请先在运行 Leaf 的电脑上完成登录后再切换。` };
    }
    if (entry.readiness === 'unsupported') {
      return { code: 'CLI_UNSUPPORTED', message: `${label} 暂不支持作为激活运行工具，请先安装独立命令行工具或选择已就绪的引擎。` };
    }
    return null;
  };

  let recent = recentScans.get(ctx.store);
  if (recent && (Date.now() - recent.at >= RECENT_CLI_SCAN_TTL_MS || recent.profile !== cliProbeProfileKey(ctx.env))) recent = undefined;
  if (!recent && ctx.scanLocalOnboardingTools) {
    try {
      const scanned = await ctx.scanLocalOnboardingTools({
        env: ctx.env ?? process.env,
        platform: process.platform,
        skipLocalModels: true,
      });
      const at = Date.now();
      const seq = nextCliObservationSeq();
      recent = { at, seq, profile: cliProbeProfileKey(ctx.env), clis: toCliSnapshots(scanned.codingClis, at, seq) };
      recentScans.set(ctx.store, recent);
    } catch {
      // Best-effort guard; avoid failing unrelated saves on scanner error.
    }
  }
  const fromScan = recent?.clis.find((c) => c.id === cliId);
  const probed = readRecentCliProbeSnapshot(ctx, cliId);
  const scanAt = fromScan?.at ?? recent?.at ?? 0;
  const scanSeq = fromScan?.seq ?? recent?.seq ?? 0;
  const probeIsFresher =
    probed !== null &&
    (probed.probedAt > scanAt || (probed.probedAt === scanAt && probed.seq > scanSeq));

  if (fromScan && !probeIsFresher) return evaluateEntry(fromScan);

  if (probed && (!fromScan || probeIsFresher)) {
    const label = fromScan?.name || fallbackName;
    if (probed.installationState === 'unsupported') {
      return { code: 'CLI_UNSUPPORTED', message: `${label} 暂不支持作为激活运行工具，请先安装独立命令行工具或选择已就绪的引擎。` };
    }
    if (probed.authState === 'unauthenticated') {
      return { code: 'CLI_NOT_SIGNED_IN', message: `${label} 需登录，请先在运行 Leaf 的电脑上完成登录后再切换。` };
    }
    if (probed.authState === 'authenticated') {
      return null;
    }
    if (fromScan && !(fromScan.readiness === 'unsupported' && probed.installationState === 'available')) {
      return evaluateEntry(fromScan);
    }
    return null;
  }

  return evaluateEntry(fromScan);
}

export async function getDiagnosticClis(ctx: RouteRequest['ctx']): Promise<readonly CliSnapshot[]> {
  const recent = recentScans.get(ctx.store);
  if (recent && recent.profile === cliProbeProfileKey(ctx.env) && Date.now() - recent.at < 60_000) return recent.clis;
  const scan = ctx.scanLocalOnboardingTools ?? scanGatewayLocalTools;
  return (await scan({ env: ctx.env, skipCliAuthProbe: true, skipLocalModels: true })).codingClis;
}

const CLI_ENV_READY_WAIT_BUDGET_MS = 4_000;

async function awaitCliEnvReadyBounded(promise: Promise<void>): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise.then(() => true, () => true),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), CLI_ENV_READY_WAIT_BUDGET_MS);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function readInventory(
  ctx: RouteRequest['ctx'], scan: GatewayLocalToolsScanner, quick: boolean, refresh: boolean,
): Promise<GatewayLocalToolsScanResult> {
  const { store } = ctx;
  const deadline = performance.now() + defaultScanBudgetMs(process.platform);
  // The recovered shell PATH may differ from the one used by the early quick scan,
  // but never block HTTP onboarding past client fetch timeouts if shell hydration stalls.
  let envReadySettled = true;
  if (!quick && ctx.cliEnvironmentReady) {
    envReadySettled = await awaitCliEnvReadyBounded(ctx.cliEnvironmentReady);
    if (!envReadySettled) {
      const invalidateOnHydrated = () => {
        fullScans.delete(store);
        quickScans.delete(store);
      };
      void ctx.cliEnvironmentReady.then(invalidateOnHydrated, invalidateOnHydrated);
    }
  }
  const cache = quick ? quickScans : fullScans;
  const previous = cache.get(store);
  const env = ctx.env ?? process.env;
  const now = ctx.now ?? Date.now;
  const profile = cliProbeProfileKey(env);
  if (previous && previous.path === env.PATH && previous.profile === profile) {
    if (previous.expiresAt === undefined && (!refresh || previous.refresh)) return previous.result;
    if (!refresh && previous.expiresAt !== undefined && previous.expiresAt > now()) return previous.result;
  }
  if (refresh && !quick) quickScans.delete(store);
  const entry: InventoryScan = {
    path: env.PATH,
    profile,
    refresh,
    result: scan({
      env,
      platform: process.platform,
      fetchImpl: ctx.fetchImpl,
      refresh,
      ...(quick
        ? {
            skipCliAuthProbe: true,
            deferBlankProfiles: !refresh && !isManagedRuntimeMode(env) && canDeferBlankCliProfiles(readEffectiveSettings(ctx)),
            localModelTimeoutMs: 350,
          }
        : {
            cliScanDeadlineMs: Math.max(0, Math.ceil(deadline - performance.now())),
            ...(process.platform === 'win32' ? { localModelTimeoutMs: 1_200 } : {}),
          }),
    }),
  };
  cache.set(store, entry);
  try {
    const result = await entry.result;
    // A forced scan or login may have superseded this one while it was running.
    if (cache.get(store) !== entry) return result;
    if (!envReadySettled) {
      cache.delete(store);
      return result;
    }
    entry.expiresAt = now() + INVENTORY_TTL_MS;
    if (!quick) {
      const at = Date.now();
      const seq = nextCliObservationSeq();
      recentScans.set(store, { at, seq, profile, clis: toCliSnapshots(result.codingClis, at, seq) });
    }
    return result;
  } catch (err) {
    if (cache.get(store) === entry) cache.delete(store);
    throw err;
  }
}

export async function handleOnboardingLocalToolsRoute(r: RouteRequest, scan: GatewayLocalToolsScanner): Promise<boolean> {
  const { ctx, res, pathname } = r;
  if (pathname !== '/api/onboarding/local-tools') return false;
  if (!admitRoute(r, ['GET'], 'owner', { sendAllow: true })) return true;

  try {
    const quick = r.url.searchParams.get('quick') === '1';
    const refresh = r.url.searchParams.get('refresh') === '1';
    const managed = isManagedRuntimeMode(ctx.env ?? process.env);
    const effectiveScan: GatewayLocalToolsScanner = managed
      ? (opts) => scan({ ...opts, skipCliAuthProbe: true, skipLocalModels: true })
      : scan;
    const result = await readInventory(ctx, effectiveScan, quick || managed, refresh);
    if (managed) {
      const codingClis = result.codingClis.map(({ binaryPath: _bp, ideInstallPath: _ip, credential: _cred, ...rest }) => ({
        ...rest,
        credential: null,
      }));
      sendJson(res, 200, {
        ok: true,
        managedRuntime: true,
        platform: result.platform,
        scannedAt: result.scannedAt,
        scanLatencyMs: result.scanLatencyMs,
        codingClis,
        localModels: [],
      });
      return true;
    }
    sendJson(res, 200, result);
    return true;
  } catch (err: unknown) {
    const msg = redactSecrets(err instanceof Error ? err.message : String(err));
    sendError(res, 500, 'LOCAL_TOOLS_SCAN_ERROR', msg);
    return true;
  }
}
