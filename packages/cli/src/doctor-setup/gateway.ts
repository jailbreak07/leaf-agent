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
} = shared;

import type {
  SetupRuntimeChoice, SetupApiProvider, SetupApiMode, LeafDoctorCheck, LeafDoctorApiProviderInfo, LeafDoctorCliInfo,
  LeafDoctorLocalModelInfo, LeafDoctorPerfHistogram, LeafDoctorGatewayPerf, LeafDoctorReport, RunLeafDoctorOptions,
  RunLeafSetupOptions, LeafSetupResult, DoctorSetupCliIoOptions, LocalRuntime,
} from './shared.ts';

import { inspectLocalRuntime } from '../local-lifecycle.ts';
import { validateHttpUrlFlag } from './providers.ts';
import { hasForeignLeafInstanceEnv } from '../config.ts';
import type { FetchLike } from '../../../node/src/index.ts';

export async function probeGatewayHealth(
  url: string,
  timeoutMs: number,
  fetchFn: FetchLike,
  now: () => number,
): Promise<LeafDoctorReport['gateway']> {
  const baseUrl = url.replace(/\/+$/, '');
  const healthUrl = `${baseUrl}/healthz`;
  const started = now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();

  try {
    const res = await fetchFn(healthUrl, {
      method: 'GET',
      redirect: 'manual',
      signal: controller.signal,
      headers: { Accept: 'application/json' },
    });
    const latencyMs = Math.max(0, now() - started);
    if (res.status >= 300 && res.status < 400) {
      return { url: baseUrl, running: false, latencyMs, detail: `HTTP ${res.status} redirect rejected from ${healthUrl}` };
    }
    if (!res.ok) {
      return {
        url: baseUrl, running: false, latencyMs,
        ...(res.status === 401 || res.status === 403 ? { authRequired: true } : {}),
        detail: `HTTP ${res.status} from ${healthUrl}`,
      };
    }
    const body = (await res.json().catch(() => null)) as {
      ok?: unknown;
      status?: unknown;
      degraded?: unknown;
      activeRunners?: unknown;
      configuredRunners?: unknown;
      runnerCircuitOpen?: unknown;
      runners?: unknown;
    } | null;
    if (body && body.ok === true) {
      const runners = parseLocalRuntimeRunnersState(body.runners);
      const isDegraded =
        body.degraded === true ||
        (typeof body.status === 'string' && body.status.toLowerCase() !== 'ok') ||
        Boolean(runners?.degraded);
      if (isDegraded) {
        const runnerNote = runners
          ? `${runners.active}/${runners.configured} runners active${runners.circuitOpen ? '; runner circuit open' : ''}`
          : typeof body.activeRunners === 'number' && typeof body.configuredRunners === 'number'
            ? `${body.activeRunners}/${body.configuredRunners} runners active${body.runnerCircuitOpen === true ? '; runner circuit open' : ''}`
            : `status=${typeof body.status === 'string' ? body.status : 'degraded'}`;
        return {
          url: baseUrl,
          running: true,
          degraded: true,
          ...(runners ? { runners } : {}),
          latencyMs,
          detail: `Running (degraded: ${runnerNote}) at ${baseUrl} (${latencyMs}ms)`,
        };
      }
      return {
        url: baseUrl,
        running: true,
        ...(runners ? { runners } : {}),
        latencyMs,
        detail: `Running at ${baseUrl} (${latencyMs}ms)`,
      };
    }
    return { url: baseUrl, running: false, latencyMs, detail: `Unexpected /healthz response at ${baseUrl}` };
  } catch {
    return { url: baseUrl, running: false, detail: `Not running at ${baseUrl}` };
  } finally {
    clearTimeout(timer);
  }
}

export function parseDoctorPerfHistogram(raw: unknown): LeafDoctorPerfHistogram | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const o = raw as Record<string, unknown>;
  const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null);
  const count = n(o.count), p50 = n(o.p50), p95 = n(o.p95), p99 = n(o.p99), maxMs = n(o.maxMs);
  if (count === null || p50 === null || p95 === null || p99 === null || maxMs === null) return undefined;
  return { count, p50, p95, p99, maxMs };
}

export async function probeGatewayPerf(
  baseUrl: string,
  timeoutMs: number,
  fetchFn: FetchLike,
  env: NodeJS.ProcessEnv,
): Promise<LeafDoctorGatewayPerf | undefined> {
  const perfUrl = `${baseUrl.replace(/\/+$/, '')}/api/diagnostics/perf`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.min(timeoutMs, 1_000));
  timer.unref?.();
  try {
    const headers: Record<string, string> = { Accept: 'application/json' };
    const token = nonEmpty(env.LEAF_OWNER_TOKEN) ?? nonEmpty(env.LEAF_AUTH_TOKEN);
    if (token) headers.Authorization = `Bearer ${token}`;
    const res = await fetchFn(perfUrl, { method: 'GET', redirect: 'manual', signal: controller.signal, headers });
    if (!res.ok) return undefined;
    const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body || body.ok !== true || !body.gateway || typeof body.gateway !== 'object') return undefined;
    const gw = body.gateway as Record<string, unknown>;
    const globalHist = parseDoctorPerfHistogram(gw.global);
    if (!globalHist) return undefined;
    const routesRaw = Array.isArray(gw.routes) ? gw.routes : [];
    const topRoutes = routesRaw
      .slice(0, 5)
      .map((item) => {
        if (!item || typeof item !== 'object') return null;
        const rec = item as Record<string, unknown>;
        const route = typeof rec.route === 'string' && rec.route.trim() ? rec.route.trim() : null;
        const hist = parseDoctorPerfHistogram(rec);
        return route && hist ? { route, ...hist } : null;
      })
      .filter((x): x is LeafDoctorPerfHistogram & { route: string } => x !== null);
    const slowRequestCount = Array.isArray(gw.slowRequests) ? gw.slowRequests.length : 0;
    const slowThresholdMs = typeof body.slowThresholdMs === 'number' && Number.isFinite(body.slowThresholdMs) ? body.slowThresholdMs : 200;
    const fe = body.frontend && typeof body.frontend === 'object' ? (body.frontend as Record<string, unknown>) : null;
    const uxRaw = fe?.ux && typeof fe.ux === 'object' ? (fe.ux as Record<string, unknown>) : null;
    const artifactOpenMs = parseDoctorPerfHistogram(uxRaw?.artifactOpenMs);
    const issueSwitchMs = parseDoctorPerfHistogram(uxRaw?.issueSwitchMs);
    const bootstrapMs = parseDoctorPerfHistogram(uxRaw?.bootstrapMs);
    const uxSlowCount = Array.isArray(uxRaw?.recentSlow) ? uxRaw.recentSlow.length : 0;
    const hasUx = (artifactOpenMs?.count ?? 0) > 0 || (issueSwitchMs?.count ?? 0) > 0 || (bootstrapMs?.count ?? 0) > 0;
    return {
      slowThresholdMs,
      slowRequestCount,
      global: globalHist,
      topRoutes,
      ...(hasUx ? { ux: { artifactOpenMs, issueSwitchMs, bootstrapMs, slowCount: uxSlowCount } } : {}),
    };
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

export function formatDefaultGatewayUrl(env: NodeJS.ProcessEnv): string {
  const rawHost = nonEmpty(env.LEAF_GATEWAY_HOST) ?? '127.0.0.1';
  let hostPart = rawHost;
  let embeddedPort: number | undefined;

  const bracketPortMatch = /^\[([^\]]+)\]:(\d+)$/.exec(rawHost);
  if (bracketPortMatch) {
    hostPart = bracketPortMatch[1]!;
    const p = Number.parseInt(bracketPortMatch[2]!, 10);
    if (Number.isFinite(p) && p > 0 && p <= 65_535) embeddedPort = p;
  } else {
    const singleColonPortMatch = /^([^:\s]+):(\d+)$/.exec(rawHost);
    if (singleColonPortMatch) {
      hostPart = singleColonPortMatch[1]!;
      const p = Number.parseInt(singleColonPortMatch[2]!, 10);
      if (Number.isFinite(p) && p > 0 && p <= 65_535) embeddedPort = p;
    }
  }

  const rawPortStr = nonEmpty(env.LEAF_GATEWAY_PORT);
  const gwPortRaw = rawPortStr && STRICT_UINT_RE.test(rawPortStr) ? Number.parseInt(rawPortStr, 10) : NaN;
  const gwPort =
    Number.isFinite(gwPortRaw) && gwPortRaw > 0 && gwPortRaw <= 65_535
      ? gwPortRaw
      : embeddedPort ?? DEFAULT_GATEWAY_PORT;

  const candidate = formatGatewayConnectUrl(hostPart, gwPort);
  const validated = validateHttpUrlFlag(candidate, '--gateway-url');
  return validated.ok ? validated.normalized : `http://127.0.0.1:${DEFAULT_GATEWAY_PORT}`;
}

export function hasForeignOtherInstanceEnv(
  env: NodeJS.ProcessEnv,
  dataDir: string,
  platform: NodeJS.Platform,
): boolean {
  const withoutGatewayUrl: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) {
    const upper = platform === 'win32' ? key.toUpperCase() : key;
    if (upper === 'LEAF_GATEWAY_URL' || upper === 'LEAF_GATEWAY_BASE_URL') continue;
    withoutGatewayUrl[key] = value;
  }
  return hasForeignLeafInstanceEnv(withoutGatewayUrl, { dataDir }, platform);
}

export function hasExplicitGatewayHostOrPortEnv(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): boolean {
  if (nonEmpty(readEnvVar(env, 'LEAF_GATEWAY_HOST', platform))) return true;
  const rawPort = nonEmpty(readEnvVar(env, 'LEAF_GATEWAY_PORT', platform));
  if (!rawPort || !STRICT_UINT_RE.test(rawPort)) return false;
  const port = Number.parseInt(rawPort, 10);
  return Number.isFinite(port) && port > 0 && port <= 65_535;
}

export interface DoctorGatewayTarget {
  readonly url: string;
  readonly probe: boolean;
  readonly skipDetail?: string;
}

export async function resolveDoctorGatewayTarget(opts: {
  explicitGatewayUrl?: string;
  explicitDataDir: boolean;
  dataDir: string;
  dataDirExists: boolean;
  dataDirOk: boolean;
  localRuntime?: LocalRuntime;
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  timeoutMs: number;
}): Promise<DoctorGatewayTarget> {
  if (opts.explicitGatewayUrl !== undefined) {
    const checkedGw = validateHttpUrlFlag(opts.explicitGatewayUrl, '--gateway-url');
    if (!checkedGw.ok) throw new Error(checkedGw.error);
    return { url: checkedGw.normalized, probe: true };
  }

  const foreignOtherEnv = opts.explicitDataDir
    ? hasForeignOtherInstanceEnv(opts.env, opts.dataDir, opts.platform)
    : false;
  if (!foreignOtherEnv) {
    const rawEnvUrl = nonEmpty(readEnvVar(opts.env, 'LEAF_GATEWAY_URL', opts.platform));
    const rawEnvBaseUrl = nonEmpty(readEnvVar(opts.env, 'LEAF_GATEWAY_BASE_URL', opts.platform));
    const envGatewayUrl = rawEnvUrl ?? rawEnvBaseUrl;
    if (envGatewayUrl) {
      const envVarName = rawEnvUrl ? 'LEAF_GATEWAY_URL' : 'LEAF_GATEWAY_BASE_URL';
      const checkedGw = validateHttpUrlFlag(envGatewayUrl, envVarName);
      if (!checkedGw.ok) throw new Error(checkedGw.error);
      return { url: checkedGw.normalized, probe: true };
    }
  }

  const defaultUrl = formatDefaultGatewayUrl(foreignOtherEnv ? {} : opts.env);
  if (!opts.dataDirExists) {
    return {
      url: defaultUrl,
      probe: false,
      skipDetail: 'Not running (data directory not created yet)',
    };
  }

  const runtime = opts.localRuntime ?? await inspectLocalRuntime({
    dataDir: opts.dataDir,
    hasExplicitDataDir: opts.explicitDataDir,
    env: opts.env,
    timeoutMs: opts.timeoutMs,
  });
  if (runtime.gatewayUrl) {
    // Runtime metadata may select a loopback port, never an external probe target.
    const candidate = URL.parse(runtime.gatewayUrl);
    const discovered = candidate && validateHttpUrlFlag(candidate.href, '--gateway-url');
    if (discovered && discovered.ok && discovered.isLoopback) {
      return { url: discovered.normalized, probe: true };
    }
    return {
      url: defaultUrl,
      probe: false,
      skipDetail: 'Not running (ignored non-loopback runtime gateway URL)',
    };
  }

  if (opts.dataDirOk && !foreignOtherEnv && hasExplicitGatewayHostOrPortEnv(opts.env, opts.platform)) {
    return { url: defaultUrl, probe: true };
  }

  return {
    url: defaultUrl,
    probe: false,
    skipDetail: `Not running (no active local runtime for ${opts.dataDir})`,
  };
}

/**
 * Hydrates the live POSIX host environment from the user's login shell (matching `leaf up`)
 * when callers scan the real default environment without an explicit custom `opts.env` or
 * `--home` override. Never mutates or leaks host state into isolated test fixtures that pass
 * a custom `opts.env`.
 */
export async function resolveDoctorSetupEnv(opts: RunLeafDoctorOptions): Promise<NodeJS.ProcessEnv> {
  const baseEnv = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const usesLiveHostEnv =
    (opts.env === undefined || opts.env === process.env) &&
    (opts.platform === undefined || opts.platform === process.platform) &&
    opts.homeDir === undefined;
  const hydrate =
    opts.hydrateEnv ?? (usesLiveHostEnv && platform !== 'win32' ? hydrateProcessEnvIfNeeded : undefined);
  if (!hydrate) return baseEnv;
  const timeoutMs =
    opts.timeoutMs !== undefined
      ? Math.max(50, Math.min(opts.timeoutMs, DOCTOR_SHELL_HYDRATION_TIMEOUT_MS))
      : DOCTOR_SHELL_HYDRATION_TIMEOUT_MS;
  try {
    return await hydrate(baseEnv, {
      platform,
      timeoutMs,
      backgroundRetry: false,
    });
  } catch {
    return baseEnv;
  }
}
