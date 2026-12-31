import {
  OFFICIAL_CLI_AUTH_STATUS_COMMANDS,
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
  type CodingCliDiscovery,
  type LocalModelEndpointDiscovery,
  type PassiveCliModelOption,
} from '../../../../node/src/index.ts';
import { allowsLocalAmbientCliEnv, redactSecrets } from '../../../../platform/src/index.ts';
import { localModelById } from '@leaf/platform/provider-descriptors';
import {
  invalidateCliProbeCacheForCli,
  readSharedShortCliProbeCache,
  writeSharedShortCliProbeCache,
  type CliModelsProbeResult,
} from '../onboarding-cli-models.ts';
import {
  ANTIGRAVITY_IDE_ONLY_NOTE,
  ANTIGRAVITY_IDE_UNAUTH_CLI_NOTE,
  ANTIGRAVITY_IDE_UNKNOWN_CLI_NOTE,
  CLI_AUTH_UNKNOWN_NOTE,
  CLI_DISPLAY_NAMES,
  CLI_LOGIN_COMMANDS,
  PI_CLI_LOGIN_NOTE,
  defaultScanBudgetMs,
  type GatewayLocalCodingCliEntry,
  type GatewayLocalModelRuntimeEntry,
  type GatewayLocalToolsScanOptions,
  type GatewayLocalToolsScanResult,
} from './types.ts';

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
  readonly installationCode?: 'version_unsupported';
  readonly installationReason?: string;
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
    binaryPath,
    platform: opts.platform,
    timeoutOverrideMs: opts.timeoutOverrideMs,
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

  if (probed.installationCode === 'version_unsupported') {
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
    return {
      authState: 'unknown',
      locator: null,
      version: probed.version ?? null,
      installationCode: 'version_unsupported',
      ...(probed.installationReason ? { installationReason: probed.installationReason } : {}),
    };
  }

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
    return { authState: 'unauthenticated', locator: null, version: probed.version ?? null };
  }

  let authState: 'authenticated' | 'unauthenticated' | 'unknown' = probed.status;
  let version: string | null = probed.version ?? null;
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
        if (probed.status === 'authenticated' && !version && typeof disk.entry?.data?.version === 'string') {
          version = disk.entry.data.version;
        } else if (
          probed.status === 'unknown' &&
          disk.entry?.data?.authState === 'authenticated' &&
          isCliProbeAuthCacheFresh(disk.entry)
        ) {
          authState = 'authenticated';
          if (!version && typeof disk.entry.data.version === 'string') {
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
      catalogOrigin: 'cli_models_tsv',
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
    cliId,
    env,
    platform,
    binaryPath: cli.binaryPath,
    cwd: resolveHomeDir({ env, platform }),
    allowOtherCwds: true,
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
          installationCode: undefined as 'version_unsupported' | undefined,
          installationReason: undefined as string | undefined,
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
  for (const { cli, authState, locator, version, installationCode, installationReason, subscriptionType, models } of authProbeEntries) {
    const id = shortIdToCliCatalogId(cli.id);
    if (!id) continue;

    if (cli.found && cli.binaryPath !== null) {
      const isVersionUnsupported = installationCode === 'version_unsupported';
      const isReady = !isVersionUnsupported && (cli.hasCredentialFile || authState === 'authenticated');
      const readiness: GatewayLocalCodingCliEntry['readiness'] = isVersionUnsupported
        ? 'unsupported'
        : isReady
          ? 'ready'
          : authState === 'unauthenticated'
            ? 'needs_sign_in'
            : 'unknown';
      const unsupportedReason = sanitizeNote(installationReason);
      const note = isVersionUnsupported
        ? unsupportedReason
          ? `当前 CLI 版本不满足最低要求，请升级后重试（${unsupportedReason}）`
          : '当前 CLI 版本不满足最低要求，请升级后重试'
        : isReady
          ? undefined
          : cli.id === 'agy' && cli.ideDetected
            ? authState === 'unauthenticated'
              ? ANTIGRAVITY_IDE_UNAUTH_CLI_NOTE
              : ANTIGRAVITY_IDE_UNKNOWN_CLI_NOTE
            : cli.id === 'pi' && readiness === 'needs_sign_in'
              ? PI_CLI_LOGIN_NOTE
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
        ...(suggestedModels && suggestedModels.length > 0 ? { suggestedModels } : {}),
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
    const descriptor = localModelById(m.provider);
    return {
      id: descriptor.runtimeId,
      runtime: descriptor.desktopRuntime,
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
