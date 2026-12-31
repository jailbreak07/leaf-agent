import path from 'node:path';
import * as shared from './shared.ts';

const {
  execFileAsync,
  MIN_NODE_MAJOR,
  MIN_NODE_MINOR,
  MIN_NODE_VERSION,
  SYSTEM_TOOL_PROBE_TIMEOUT_MS,
  DOCTOR_SHELL_HYDRATION_TIMEOUT_MS,
  DEFAULT_GATEWAY_PORT,
  GATEWAY_HEALTH_TIMEOUT_MS,
  MAX_PROBE_TIMEOUT_MS,
  MAX_KEYS_FILE_BYTES,
  MAX_STDIN_KEY_BYTES,
  ENV_VAR_NAME_RE,
  STRICT_UINT_RE,
  CONTROL_CHAR_RE,
  CANONICAL_API_PROVIDERS,
  SETUP_CLI_RUNTIME_IDS,
  VALID_RUNTIME_CHOICES,
  SETUP_RUNTIME_OPTIONS_HELP,
  SETUP_NON_AUTO_RUNTIME_OPTIONS_HELP,
  SETUP_PROVIDER_OPTIONS_HELP,
  LOCAL_MODEL_LABELS_SLASH,
  LOCAL_MODEL_LABELS_COMPACT,
  DEFAULT_LOOPBACK_PLACEHOLDER_MODEL,
  DOCTOR_HELP,
  SETUP_HELP,
  maskApiKey,
  isCliRuntimeConfirmedInPolicy,
  meetsMinNodeVersion,
  expandLeadingTilde,
  normalizeHomeDirOption,
  resolveDataDir,
  pickPreferredApiProvider,
  resolveProviderKeysPath,
  resolveSettingsPath,
  checkDataDirWritable,
  isWorkspaceDirectory,
  isValidDotGitEntry,
  findEnclosingGitRepoRoot,
  readFilesystemDeviceId,
  resolveDoctorWorktreeBaseDir,
  checkWorktreeVolumeCow,
  readJsonObjectSafe,
  SETUP_VENDOR_ENV_ORIGIN_RULES,
  apiKeyPipe,
  nonEmpty, errorMessage, redactSecrets, readEnvVar, normalizeGatewayConnectUrl, cliDispatchBlockReason,
  defaultModelForApiProviderKind, probePiAiAvailable, PROVIDER_KIND_ALIASES, scanLocalModels,
  initialMaxConcurrent, validateProviderApiKeyEnv,
  PolicyStore, RELEASE_CANARY_ACTOR_ID, canonicalCliToRuntimeMode, extractPrimaryProviderCredential,
  findBlockedProviderAddressReason, findProviderBlock, findSecretViolation, formatApiWorkerModel, formatGatewayConnectUrl,
  isDefaultWorkerModel, isSameOrWithinDir, isWithinLeafOwnRuntimeInstall, lookPath, maskProviderApiKeyFingerprint,
  normalizeTurnRuntimeMode, originsMatchForKeyInheritance, parseApiTargetSpec, parseCanonicalCliDriverName, parseCliPrefixFromModel,
  parseLocalRuntimeRunnersState, readProviderKeysDocumentSafeSync, readProxyEnvConfig, resolveConfiguredPath,
  resolveDefaultLocalDataDir, resolveDelegateModelFromRolePolicy, resolvePolicyFilePath, resolveSafeWorkspaceDir,
  resolveSettingsRuntimeMode, safeRealpath, setDefaultProviderInKeyFile, stripAnsiEscapeSequences, upsertProviderKeyInFile,
  validateWorkspaceDirCandidate, withFileLockSync, writeAtomicPrivateFileSync, buildDiagnosticsBundle, KernelClient,
  resolveHomeDir, hydrateProcessEnvIfNeeded, parseStrictLoopbackBaseUrl, scanCanonicalCodingClis, readProviderEnvForKind, isCliProbeCrashNote,
  isCliVersionUnsupportedNote, extractUnsupportedCliVersion,
} = shared;

import type {
  SetupRuntimeChoice, SetupApiProvider, SetupApiMode, LeafDoctorCheck, LeafDoctorApiProviderInfo, LeafDoctorCliInfo,
  LeafDoctorLocalModelInfo, LeafDoctorPerfHistogram, LeafDoctorGatewayPerf, LeafDoctorReport, RunLeafDoctorOptions,
  RunLeafSetupOptions, LeafSetupResult, DoctorSetupCliIoOptions, LocalRuntime,
} from './shared.ts';

import {
  type CodingCliDiscovery, type FetchLike, resolvePlatformScanEnv, shortIdToCliCatalogId,
} from '../../../node/src/index.ts';

import { inspectProviderCredentials } from './providers.ts';
import type { RealApiProviderKind } from '../../../runner/src/index.ts';
import type { LocalRuntimeRunnersState } from '../../../platform/src/index.ts';

export function resolveDoctorSetupPaths(
  opts: Pick<RunLeafDoctorOptions, 'dataDir' | 'homeDir'>,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
) {
  const normalizedHomeDir = normalizeHomeDirOption(opts.homeDir, env, platform);
  const effectiveHomeDir = resolveHomeDir({ homeDir: normalizedHomeDir, env, platform });
  const explicitDataDir = Boolean(opts.dataDir?.trim());
  const dataDir = resolveDataDir({ dataDir: opts.dataDir, homeDir: normalizedHomeDir, env, platform });
  const settingsPath = explicitDataDir
    ? path.join(dataDir, 'settings.json')
    : resolveSettingsPath(dataDir, env, platform);
  const policyPath = explicitDataDir
    ? path.join(dataDir, 'policy.json')
    : resolvePolicyFilePath({ dataDir, env });
  const providerKeysPath = explicitDataDir
    ? path.join(dataDir, 'provider-keys.json')
    : resolveProviderKeysPath(dataDir, env, platform);
  return {
    normalizedHomeDir,
    effectiveHomeDir,
    explicitDataDir,
    dataDir,
    settingsPath,
    policyPath,
    providerKeysPath,
  };
}

export const AUTH_RETRY_HINT = 'Check your connection and retry with `leaf doctor --timeout-ms 15000`';

export type SystemToolProbeResult =
  | { readonly state: 'ok'; readonly summary: string }
  | { readonly state: 'missing' }
  | { readonly state: 'macos_clt_stub' }
  | { readonly state: 'broken'; readonly error: string };

export const MACOS_CLT_STUB_RE =
  /xcrun:\s*error:\s*invalid active developer path|no developer tools were found|missing xcrun/i;

export function summarizeToolVersionLine(tool: 'git' | 'tar' | 'ffmpeg', rawStdout: string, rawStderr: string): string {
  const clean = stripAnsiEscapeSequences(`${rawStdout}\n${rawStderr}`);
  const first = clean
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l.length > 0);
  if (!first) return 'present';
  if (tool === 'git') {
    const m = /^git version\s+([^\s]+)/i.exec(first);
    if (m?.[1]) return m[1];
  } else if (tool === 'ffmpeg') {
    const m = /^ffmpeg version\s+([^\s,]+)/i.exec(first);
    if (m?.[1]) return m[1];
  } else if (tool === 'tar') {
    const m = /^(?:tar\s*\([^)]+\)\s*([^\s]+)|bsdtar\s+([^\s]+))/i.exec(first);
    const ver = m?.[1] ?? m?.[2];
    if (ver) return ver;
  }
  const safe = redactSecrets(first).replace(/[\x00-\x1f\x7f]+/g, ' ').trim();
  return safe.length > 40 ? `${safe.slice(0, 37)}…` : safe || 'present';
}

export async function probeSingleSystemTool(
  tool: 'git' | 'tar' | 'ffmpeg',
  args: readonly string[],
  scanEnv: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  timeoutMs: number,
): Promise<SystemToolProbeResult> {
  const resolved = lookPath(tool, { env: scanEnv, platform });
  if (!resolved) return { state: 'missing' };

  // A macOS installation without Command Line Tools exposes an executable xcrun shim at
  // /usr/bin/git. Probe every PATH candidate in order so a later Homebrew or /usr/local
  // Git can satisfy doctor instead of reporting the shim as the only installation.
  const candidates: string[] = [];
  if (tool === 'git' && platform === 'darwin') {
    const pathEntries = (scanEnv.PATH ?? '').split(':').map((entry) => entry.trim()).filter(Boolean);
    const seen = new Set<string>();
    for (const entry of pathEntries) {
      const candidate = lookPath(tool, { env: { ...scanEnv, PATH: entry }, platform });
      if (candidate && !seen.has(candidate)) {
        seen.add(candidate);
        candidates.push(candidate);
      }
    }
  }
  if (candidates.length === 0) candidates.push(resolved);

  // Support cross-platform simulated tests on POSIX while skipping Windows .exe/.cmd shims on POSIX hosts.
  let lastResult: SystemToolProbeResult = { state: 'missing' };
  for (const candidate of candidates) {
    const canExecuteOnHost =
      platform === process.platform ||
      (process.platform !== 'win32' && platform !== 'win32' && !/\.(?:exe|cmd|bat|ps1)$/i.test(candidate));
    if (!canExecuteOnHost) {
      return { state: 'ok', summary: 'present' };
    }

    try {
      const pending = execFileAsync(candidate, [...args], {
        env: scanEnv,
        encoding: 'utf8',
        timeout: timeoutMs,
        maxBuffer: 16 * 1024,
        windowsHide: true,
      });
      pending.child.stdin?.end();
      const { stdout, stderr } = await pending;
      const combined = `${typeof stdout === 'string' ? stdout : ''}\n${typeof stderr === 'string' ? stderr : ''}`;
      if (MACOS_CLT_STUB_RE.test(combined)) {
        lastResult = { state: 'macos_clt_stub' };
        continue;
      }
      return {
        state: 'ok',
        summary: summarizeToolVersionLine(
          tool,
          typeof stdout === 'string' ? stdout : '',
          typeof stderr === 'string' ? stderr : '',
        ),
      };
    } catch (err: unknown) {
      const e = err as NodeJS.ErrnoException & { stdout?: unknown; stderr?: unknown };
      if (e?.code === 'ENOENT') {
        lastResult = { state: 'missing' };
        continue;
      }
      const stdout = typeof e?.stdout === 'string' ? e.stdout : '';
      const stderr = typeof e?.stderr === 'string' ? e.stderr : '';
      const combined = stripAnsiEscapeSequences(`${stdout}\n${stderr}`);
      if (MACOS_CLT_STUB_RE.test(combined)) {
        lastResult = { state: 'macos_clt_stub' };
        continue;
      }
      if (tool === 'tar' && /(?:unrecognized|illegal|invalid|unknown)\s+option/i.test(combined)) {
        return { state: 'ok', summary: 'present' };
      }
      const line = redactSecrets(
        combined
          .split(/\r?\n/)
          .map((l) => l.trim())
          .find((l) => l.length > 0) ?? errorMessage(err),
      )
        .replace(/[\x00-\x1f\x7f]+/g, ' ')
        .trim();
      return {
        state: 'broken',
        error: line.length > 120 ? `${line.slice(0, 117)}…` : line || 'probe failed',
      };
    }
  }
  return lastResult;
}

export async function probeSystemToolsCheck(
  rawEnv: NodeJS.ProcessEnv,
  homeDir: string,
  platform: NodeJS.Platform,
  timeoutMs: number,
): Promise<LeafDoctorCheck> {
  const scanEnv = resolvePlatformScanEnv(rawEnv, homeDir, platform);
  const boundedTimeout = Math.max(50, Math.min(timeoutMs, SYSTEM_TOOL_PROBE_TIMEOUT_MS));
  const [gitRes, tarRes, ffmpegRes] = await Promise.all([
    probeSingleSystemTool('git', ['--version'], scanEnv, platform, boundedTimeout),
    probeSingleSystemTool('tar', ['--version'], scanEnv, platform, boundedTimeout),
    probeSingleSystemTool('ffmpeg', ['-version'], scanEnv, platform, boundedTimeout),
  ]);

  const ffmpegInstallCmd =
    platform === 'darwin'
      ? 'brew install ffmpeg'
      : platform === 'win32'
        ? 'winget install --id Gyan.FFmpeg -e'
        : 'sudo apt-get install -y ffmpeg';

  function describeRequiredTool(tool: 'git' | 'tar', result: SystemToolProbeResult): string {
    switch (result.state) {
      case 'ok': return `${tool} (${result.summary})`;
      case 'missing': return `${tool}: not found`;
      case 'macos_clt_stub': return `${tool}: macOS Command Line Tools stub inactive (xcrun missing active developer path)`;
      case 'broken': return `${tool}: broken (${result.error})`;
    }
  }
  const gitPart = describeRequiredTool('git', gitRes);
  const tarPart = describeRequiredTool('tar', tarRes);
  const ffmpegPart =
    ffmpegRes.state === 'ok'
      ? `ffmpeg (${ffmpegRes.summary})`
      : `ffmpeg: optional, not found (install via \`${ffmpegInstallCmd}\` for audio/video deliverables)`;

  const fixes: string[] = [];
  if (gitRes.state === 'macos_clt_stub' || tarRes.state === 'macos_clt_stub') {
    fixes.push('Run `xcode-select --install` to install Apple Command Line Tools');
  }
  if (gitRes.state !== 'ok' && gitRes.state !== 'macos_clt_stub') {
    fixes.push(
      platform === 'darwin'
        ? 'Install git (`xcode-select --install` or `brew install git`)'
        : platform === 'win32'
          ? 'Install Git for Windows (`winget install --id Git.Git -e`)'
          : 'Install git (e.g. `sudo apt-get install -y git`)',
    );
  }
  if (tarRes.state !== 'ok' && tarRes.state !== 'macos_clt_stub') {
    fixes.push(
      platform === 'darwin'
        ? 'Ensure `/usr/bin/tar` is on PATH (or `brew install gnu-tar`)'
        : platform === 'win32'
          ? 'Ensure Windows `tar.exe` (System32) is on PATH'
          : 'Install tar (e.g. `sudo apt-get install -y tar`)',
    );
  }

  const hasRequiredGap = gitRes.state !== 'ok' || tarRes.state !== 'ok';
  return {
    id: 'system_tools',
    label: 'System toolchain (git, tar, ffmpeg)',
    status: hasRequiredGap ? 'warn' : ffmpegRes.state === 'ok' ? 'ok' : 'info',
    detail: `${gitPart}; ${tarPart}; ${ffmpegPart}`,
    ...(fixes.length > 0 ? { fix: fixes.join('; ') } : {}),
  };
}

export async function scanSetupClis(
  opts: RunLeafDoctorOptions,
  homeDir: string,
  explicitDataDir?: string,
): Promise<LeafDoctorCliInfo[]> {
  const clis = await scanCanonicalCodingClis({
    env: opts.env,
    platform: opts.platform,
    homeDir,
    explicitDataDir,
    timeoutMs: opts.timeoutMs,
    now: opts.now,
  });
  return clis.map((cli) => {
    if (!isCliVersionUnsupportedNote(cli.detectionNote)) return cli;
    const version = extractUnsupportedCliVersion(cli.detectionNote);
    return version ? { ...cli, version } : cli;
  });
}

export function collectAutoAuthorizedCliIds(
  clis: readonly LeafDoctorCliInfo[],
  previousSettings: Record<string, unknown>,
  previouslyBoundCli: string | null,
  priorAuthenticatedIds?: ReadonlySet<CodingCliDiscovery['id']>,
): string[] {
  const foundSupported = clis.filter((c) => c.found);
  const authenticated = foundSupported.filter((c) => c.authStatus === 'authenticated');
  const unconfirmed = foundSupported.filter((c) => c.authStatus === 'unknown');
  // A timeout neither authorizes a new CLI nor revokes one the user already selected.
  const previousImports = previousSettings['desktop.imports'];
  const hasSelection = Boolean(
    previousImports && typeof previousImports === 'object' && Object.hasOwn(previousImports, 'codingCliIds'),
  );
  const retained = unconfirmed.filter((c) =>
    priorAuthenticatedIds?.has(c.id) ||
    c.id === previouslyBoundCli ||
    (hasSelection && !cliDispatchBlockReason(previousSettings, c.id)),
  );
  return [...authenticated, ...retained].map((c) => shortIdToCliCatalogId(c.id));
}

export function buildDesktopImports(
  settings: Record<string, unknown>,
  codingCliIds: readonly string[],
  primaryCliId: string,
): Record<string, unknown> {
  const prevDesktopImports =
    settings['desktop.imports'] &&
    typeof settings['desktop.imports'] === 'object' &&
    !Array.isArray(settings['desktop.imports'])
      ? (settings['desktop.imports'] as Record<string, unknown>)
      : {};
  const toStringList = (val: unknown): string[] =>
    Array.isArray(val) ? val.filter((item): item is string => typeof item === 'string') : [];
  return {
    ...prevDesktopImports,
    codingCliIds: [...codingCliIds],
    primaryCodingCliId: codingCliIds.includes(primaryCliId) ? primaryCliId : undefined,
    mcpServerIds: toStringList(prevDesktopImports.mcpServerIds),
    modelRuntimeIds: toStringList(prevDesktopImports.modelRuntimeIds),
    gitRepoIds: toStringList(prevDesktopImports.gitRepoIds),
    browserProfileIds: toStringList(prevDesktopImports.browserProfileIds),
  };
}

export function buildApiCredentialsCheck(
  creds: ReturnType<typeof inspectProviderCredentials>,
  providerKeysPath: string,
): { readonly check: LeafDoctorCheck; readonly hasMissingEnvWarning: boolean } {
  const configuredApiProviders = creds.providers.filter((p) => p.configured);
  const rejectedEnvApiProviders = creds.providers.filter(
    (p) => !p.configured && creds.rejectedEnvByKind.has(p.provider),
  );
  const unsetEnvApiProviders = creds.providers.filter(
    (p) => !p.configured && p.apiKeyEnv && !creds.rejectedEnvByKind.has(p.provider),
  );
  if (!creds.fileValid) {
    return {
      hasMissingEnvWarning: false,
      check: {
        id: 'api_credentials',
        label: 'API credentials',
        status: 'fail',
        detail: `Failed to parse ${providerKeysPath}: ${creds.fileError ?? 'invalid JSON'}`,
        fix: `Back up ${providerKeysPath} and run \`leaf setup --force ...\` to rebuild clean config (or repair its JSON manually).`,
      },
    };
  }
  if (creds.insecureMode !== undefined) {
    return {
      hasMissingEnvWarning: false,
      check: {
        id: 'api_credentials',
        label: 'API credentials',
        status: 'warn',
        detail: `${providerKeysPath} has loose permissions (0${creds.insecureMode.toString(8)}); expected 0600`,
        fix: `chmod 600 "${providerKeysPath}"`,
      },
    };
  }
  if (configuredApiProviders.length > 0) {
    const activeDetail = configuredApiProviders
      .map((p) => `${p.provider} (${p.source}${p.keyFingerprint ? ` ${p.keyFingerprint}` : ''}${p.baseUrl ? ` @ ${p.baseUrl}` : ''})`)
      .join('; ');
    const unsetSuffix =
      unsetEnvApiProviders.length > 0
        ? `; unset env refs: ${unsetEnvApiProviders.map((p) => `${p.provider} ($${p.apiKeyEnv})`).join(', ')}`
        : '';
    const rejectedSuffix =
      rejectedEnvApiProviders.length > 0
        ? `; disallowed env refs: ${rejectedEnvApiProviders.map((p) => `${p.provider} ($${p.apiKeyEnv})`).join(', ')}`
        : '';
    return {
      hasMissingEnvWarning: false,
      check: {
        id: 'api_credentials',
        label: 'API credentials',
        status: 'ok',
        detail: `${activeDetail}${unsetSuffix}${rejectedSuffix}`,
      },
    };
  }
  if (rejectedEnvApiProviders.length > 0) {
    const details = rejectedEnvApiProviders
      .map((p) => {
        const rej = creds.rejectedEnvByKind.get(p.provider)!;
        return `${p.provider} ($${rej.envName}): ${rej.reason}`;
      })
      .join('; ');
    return {
      hasMissingEnvWarning: true,
      check: {
        id: 'api_credentials',
        label: 'API credentials',
        status: 'warn',
        detail: `Disallowed apiKeyEnv referenced in ${providerKeysPath}: ${details}`,
        fix: `Re-run \`leaf setup --runtime api --provider ${rejectedEnvApiProviders[0]!.provider} --api-key-env <UPPERCASE_API_KEY>\` with an allowed uppercase *_API_KEY or *_KEY variable name (e.g. OPENAI_API_KEY or CUSTOM_KEY).`,
      },
    };
  }
  if (unsetEnvApiProviders.length > 0) {
    const missingVars = unsetEnvApiProviders.map((p) => p.apiKeyEnv!).join(', ');
    return {
      hasMissingEnvWarning: true,
      check: {
        id: 'api_credentials',
        label: 'API credentials',
        status: 'warn',
        detail: `Provider key env var(s) referenced in ${providerKeysPath} are unset: ${unsetEnvApiProviders
          .map((p) => `${p.provider} ($${p.apiKeyEnv})`)
          .join(', ')}`,
        fix: `Export ${missingVars} in your environment.`,
      },
    };
  }
  return {
    hasMissingEnvWarning: false,
    check: {
      id: 'api_credentials',
      label: 'API credentials',
      status: 'info',
      detail: 'No API key file or provider env vars configured',
    },
  };
}

export interface StagedReadinessOverrides {
  readonly getSettingsData: () => Record<string, unknown>;
  readonly providerKeysReadPath?: string;
  readonly policyReadPath?: string;
}

export interface ReadinessProbeCache {
  clis?: LeafDoctorCliInfo[];
  localModels?: Awaited<ReturnType<typeof scanLocalModels>>;
  systemToolsCheck?: LeafDoctorCheck;
  loopbackFailuresByProvider?: Map<RealApiProviderKind, { detail: string; fix: string }>;
}
