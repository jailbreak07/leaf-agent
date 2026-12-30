// Owner-only `POST /api/onboarding/cli-models` route + three-tier (L0 / L1 OAR / L2 curated)
// progressive model catalog resolver with executable-fingerprint disk cache, 5-minute memory TTL,
// single-flight dedup, 90s slow-CLI (`agy`) unpack timeout ceiling, and phased timeout diagnostics.

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  CLI_PROBE_DEFAULT_TIMEOUT_MS,
  CLI_PROBE_INSTALLATION_SUB_TIMEOUT_MS,
  CLI_PROBE_SLOW_CLI_TIMEOUT_MS,
  CLI_PROBE_SLOW_INSTALLATION_SUB_TIMEOUT_MS,
  DEFAULT_CLI_AUTH_CACHE_TTL_MS,
  buildCliProbeTimeoutDiagnostics,
  buildIsolatedCliProbeEnv,
  cliCatalogIdToShortId,
  cliDispatchBlockReason,
  cliProbeProfileKey,
  computeBinaryFingerprint,
  sanitizeCliProbeEnv as sanitizeCliModelsProbeEnv,
  getCliProbeProfile,
  getPassiveCliModelCatalog,
  invalidateCliProbeDiskCache,
  isBlankLocalCliProfile,
  isCliProbeAuthCacheFresh,
  lookupBinaryOnPath,
  normalizeCliCatalogId,
  probeOfficialCliAuthStatusAsync,
  readCliProbeDiskCache,
  readPassiveCliDefaultModel,
  resolveCliAuthProbeHomeCandidates,
  resolveHomeDir,
  resolvePlatformScanEnv,
  sanitizeCliModelId,
  writeCliProbeDiskCache,
  type CanonicalCliCatalogId,
  type PassiveCliModelOption,
} from '../../../node/src/index.ts';
import {
  CANONICAL_CLI_FAMILIES,
  allowsLocalAmbientCliEnv,
  prepareWindowsOarProbe,
  redactSecrets,
  isSubscriptionCli,
  projectCliAccountUsage,
  resolveWorktreeFallbackOarEntry,
  type CliAccountUsage,
} from '../../../platform/src/index.ts';
import { sendError, sendJson } from '../auth.ts';
import { isManagedRuntimeMode } from '../managed-runtime.ts';
import { admitRoute, readJsonBody, sendCaughtRouteError, type RouteRequest } from './context.ts';


export type CliModelCatalogOption = PassiveCliModelOption;

export interface CliModelsProbeRequest {
  readonly cliId: CanonicalCliCatalogId;
  readonly workspaceDir?: string;
  readonly binaryPath?: string;
  readonly refresh?: boolean;
  readonly timeoutMs?: number;
  readonly env?: NodeJS.ProcessEnv;
  readonly signal?: AbortSignal;
}

export interface CliModelsProbeResult {
  readonly ok: boolean;
  readonly cliId: CanonicalCliCatalogId;
  readonly source: 'live' | 'local_config' | 'curated';
  readonly subscriptionType?: string;
  readonly accountUsage?: CliAccountUsage;
  readonly subscriptionExpiresAt?: string;
  readonly authState: 'authenticated' | 'unauthenticated' | 'unknown';
  readonly installationState?: 'available' | 'unsupported' | 'not_found';
  readonly installationCode?: string;
  readonly version?: string | null;
  readonly binaryPath?: string | null;
  readonly defaultModel: string | null;
  readonly models: readonly CliModelCatalogOption[];
  readonly preview?: boolean;
  readonly cached: boolean;
  readonly cacheSource?: 'memory' | 'disk' | 'none';
  readonly binaryFingerprint?: string | null;
  readonly timedOut?: boolean;
  readonly diagnosticHints?: readonly string[];
  readonly latencyMs: number;
  readonly note?: string;
}

export type GatewayCliModelsProber = (
  req: CliModelsProbeRequest,
) => Promise<Partial<CliModelsProbeResult> | null>;

export const DEFAULT_CLI_MODELS_TIMEOUT_MS = CLI_PROBE_DEFAULT_TIMEOUT_MS;
export const SLOW_CLI_MODELS_TIMEOUT_MS = CLI_PROBE_SLOW_CLI_TIMEOUT_MS;
export const MAX_CLI_MODELS_TIMEOUT_MS = CLI_PROBE_SLOW_CLI_TIMEOUT_MS;
export const MIN_CLI_MODELS_TIMEOUT_MS = 500;
const PREFLIGHT_MAX_AGE_MS = 60_000;
export const SHARED_SHORT_CLI_PROBE_TTL_MS = 30_000;
export const CLI_MODELS_UNKNOWN_CACHE_TTL_MS = 30_000;
export const CLI_MODELS_CACHE_TTL_MS = 5 * 60 * 1_000;
export const INSTALLATION_SUB_TIMEOUT_MS = CLI_PROBE_INSTALLATION_SUB_TIMEOUT_MS;
export const SLOW_CLI_INSTALLATION_SUB_TIMEOUT_MS = CLI_PROBE_SLOW_INSTALLATION_SUB_TIMEOUT_MS;

export function resolveEffectiveCliModelsTimeoutMs(
  cliId: CanonicalCliCatalogId,
  requestedTimeoutMs?: number,
): number {
  const profile = getCliProbeProfile(cliId);
  const defaultMs = profile?.defaultTimeoutMs ?? DEFAULT_CLI_MODELS_TIMEOUT_MS;
  const candidate =
    typeof requestedTimeoutMs === 'number' && Number.isFinite(requestedTimeoutMs)
      ? Math.floor(requestedTimeoutMs)
      : defaultMs;
  return Math.min(MAX_CLI_MODELS_TIMEOUT_MS, Math.max(MIN_CLI_MODELS_TIMEOUT_MS, candidate));
}

export function resolveInstallationSubTimeoutMs(
  cliId: CanonicalCliCatalogId,
  totalTimeoutMs: number,
): number {
  const profile = getCliProbeProfile(cliId);
  const subCap = profile?.installationSubTimeoutMs ?? INSTALLATION_SUB_TIMEOUT_MS;
  return Math.min(totalTimeoutMs, subCap);
}

const OAR_SPECIFIER = '@botiverse/oar';

const CANONICAL_TO_OAR_RUNTIME_ID: Readonly<Record<CanonicalCliCatalogId, string>> = {
  'cli-claude-code': 'claude',
  'cli-codex': 'codex',
  'cli-antigravity': 'antigravity',
  'cli-opencode': 'opencode',
  'cli-devin': 'devin',
  'cli-kimi': 'kimi',
  'cli-pi': 'pi',
};

interface OarModelEntryLike {
  readonly id?: unknown;
  readonly resolvedId?: unknown;
  readonly displayName?: unknown;
  readonly effortLevels?: unknown;
  readonly default?: unknown;
  readonly disabled?: { readonly reason?: unknown } | null;
}

interface OarListModelsResultLike {
  readonly kind?: unknown;
  readonly models?: readonly OarModelEntryLike[];
  readonly detail?: unknown;
  readonly reason?: unknown;
}

interface OarInstallationLike {
  readonly kind?: unknown;
  readonly code?: unknown;
  readonly reason?: unknown;
  readonly via?: unknown;
  readonly command?: unknown;
  readonly version?: unknown;
}

interface OarRuntimeLike {
  readonly id?: string;
  readonly installation?: (opts?: {
    readonly env?: Readonly<Record<string, string | null>>;
    readonly timeoutMs?: number;
  }) => Promise<OarInstallationLike>;
  readonly accountUsage?: (
    installation: Record<string, unknown>,
    opts: { env: Record<string, string | null>; timeoutMs: number; limitResetDetails: false },
  ) => Promise<{ kind: string; plan?: unknown; reason?: string }>;
  readonly listModels?: (
    installation: Record<string, unknown>,
    opts?: {
      readonly env?: Readonly<Record<string, string | null>>;
      readonly cwd?: string;
      readonly timeoutMs?: number;
    },
  ) => Promise<OarListModelsResultLike>;
}

interface OarModuleLike {
  readonly defaultRuntimes?: {
    get(id: string): OarRuntimeLike | undefined;
  };
}

let cachedOarModulePromise: Promise<OarModuleLike | null> | null = null;

async function loadOarModule(): Promise<OarModuleLike | null> {
  if (cachedOarModulePromise) return cachedOarModulePromise;
  cachedOarModulePromise = (async () => {
    try {
      const mod = (await import(OAR_SPECIFIER)) as OarModuleLike;
      if (mod?.defaultRuntimes) return mod;
    } catch {
      // fall through to worktree lookup
    }
    try {
      const fallbackPath = resolveWorktreeFallbackOarEntry(import.meta.url);
      if (fallbackPath) {
        const mod = (await import(pathToFileURL(fallbackPath).href)) as OarModuleLike;
        if (mod?.defaultRuntimes) return mod;
      }
    } catch {
      // OAR not installed in this environment
    }
    return null;
  })();
  return cachedOarModulePromise;
}

// On Linux without a keyring, OAR also tries to look up an email in agy's
// OAuth token file. Let only the official CLI access credentials. OAR needs
// its dependencies, the musl loader check and the non-secret ACP method id.
const linuxAgyUsage = async (
  installation: Record<string, unknown>,
  { env, timeoutMs, signal }: { env: Readonly<Record<string, string | null>>; timeoutMs: number; limitResetDetails?: boolean; signal?: AbortSignal },
): Promise<{ kind: string; plan?: unknown; reason?: string; rateLimited?: unknown; windows?: unknown; credits?: unknown }> => {
  const home = env.HOME;
  const entry = resolveWorktreeFallbackOarEntry(import.meta.url);
  if (!home || !entry || signal?.aborted) return { kind: 'unsupported' };
  const realEntry = fs.realpathSync(entry);
  const modules = path.resolve(realEntry, '../../../..');
  const state = path.join(home, '.gemini', 'antigravity-cli');
  let realHome = home;
  try {
    realHome = fs.realpathSync(home);
  } catch {
    realHome = home;
  }
  const realState = path.join(realHome, '.gemini', 'antigravity-cli');
  const acpAuthPath = path.join(state, 'cache', 'acp-auth-state.json');
  const realAcpAuthPath = path.join(realState, 'cache', 'acp-auth-state.json');
  const acpAllowArgs = [
    '--allow-fs-read=' + acpAuthPath,
    ...(realAcpAuthPath !== acpAuthPath ? ['--allow-fs-read=' + realAcpAuthPath] : []),
  ];
  let effectiveInstallation = installation;
  if (typeof installation.command === 'string' && installation.command.trim()) {
    try {
      const realCmd = fs.realpathSync(installation.command);
      if (realCmd !== installation.command) {
        effectiveInstallation = { ...installation, command: realCmd };
      }
    } catch {
      // Keep original command path if realpath is unavailable.
    }
  }
  const { stdout } = await promisify(execFile)(process.execPath, [
    '--permission', '--allow-child-process', '--allow-fs-read=/lib',
    '--allow-fs-read=' + modules, ...acpAllowArgs,
    '--input-type=module', '-e', `
      const [entry, token, realToken, installation, deadline] = process.argv.slice(1);
      if (process.permission.has('fs.read', token) || process.permission.has('fs.read', realToken)) process.exit(1);
      const { defaultRuntimes } = await import(entry);
      const timeoutMs = Number(deadline) - Date.now();
      if (timeoutMs < 100) process.exit(1);
      const { kind, reason, plan, rateLimited, windows, credits } =
        await defaultRuntimes.get('antigravity').accountUsage(JSON.parse(installation), { timeoutMs });
      console.log(JSON.stringify({ kind, reason, plan, rateLimited, windows, credits }));
    `, pathToFileURL(realEntry).href, path.join(state, 'antigravity-oauth-token'), path.join(realState, 'antigravity-oauth-token'), JSON.stringify(effectiveInstallation), String(Date.now() + timeoutMs - 150),
  ], {
    env: Object.fromEntries(Object.entries(env).filter((pair): pair is [string, string] => pair[1] !== null)),
    timeout: timeoutMs, maxBuffer: 256 * 1024, signal,
  });
  return JSON.parse(stdout);
};

export function resolveSafeOnboardingCwd(
  workspaceDir: string | undefined,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): string {
  const homeDir = resolveHomeDir({ env, platform });
  if (typeof workspaceDir === 'string') {
    const trimmed = workspaceDir.trim();
    if (trimmed && !trimmed.includes('\0') && trimmed.length <= 1024) {
      let candidate = trimmed;
      if (candidate === '~') candidate = homeDir;
      else if (candidate.startsWith('~/') || candidate.startsWith('~\\')) {
        candidate = path.join(homeDir, candidate.slice(2));
      }
      try {
        const resolved = path.resolve(candidate);
        if (fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()) {
          return resolved;
        }
      } catch {
        // fall through to safe dir
      }
    }
  }
  try {
    if (homeDir && fs.existsSync(homeDir) && fs.statSync(homeDir).isDirectory()) {
      return path.resolve(homeDir);
    }
  } catch {
    // fall through
  }
  return path.resolve(os.tmpdir());
}

export function resolveCliModelsCacheCwd(
  workspaceDir: string | undefined,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): string {
  const resolvedCwd = resolveSafeOnboardingCwd(workspaceDir, env, platform);
  const fallbackCwd = resolveSafeOnboardingCwd(undefined, env, platform);
  const homeDir = resolveHomeDir({ env, platform });
  const normalize = (dir: string) => (platform === 'win32' ? path.resolve(dir).toLowerCase() : path.resolve(dir));
  const normalizedCwd = normalize(resolvedCwd);
  const defaultCandidates = [
    fallbackCwd,
    ...(homeDir ? [homeDir, path.join(homeDir, 'LeafAgent')] : []),
    ...(env.LEAF_ISOLATED_INSTANCE === '1' && env.LEAF_WORKSPACE_DIR?.trim()
      ? [env.LEAF_WORKSPACE_DIR.trim()]
      : []),
  ];
  if (defaultCandidates.some((candidate) => normalize(candidate) === normalizedCwd)) {
    return fallbackCwd;
  }
  return resolvedCwd;
}

export { sanitizeCliModelsProbeEnv };

/**
 * Builds an `@botiverse/oar` env overlay with explicit `null` tombstones for every
 * key present in `hostEnv` (`process.env`) that is absent from `sanitizedEnv`.
 *
 * OAR's `sessionEnvironment(overlay, process.env)` clones `process.env` first and
 * only removes inherited keys when `overlay[key] === null`. Emitting tombstones
 * before string entries ensures Windows case-insensitive aliases (e.g. `Path` vs
 * `PATH`) are removed before the canonical sanitized value is written.
 */
export function buildCliModelsProbeEnvOverlay(
  sanitizedEnv: NodeJS.ProcessEnv,
  hostEnv: NodeJS.ProcessEnv = process.env,
): Record<string, string | null> {
  const overlay: Record<string, string | null> = {};
  for (const key of Object.keys(hostEnv)) {
    if (!Object.hasOwn(sanitizedEnv, key) || sanitizedEnv[key] === undefined) {
      overlay[key] = null;
    }
  }
  for (const [key, value] of Object.entries(sanitizedEnv)) {
    if (typeof value === 'string') {
      overlay[key] = value;
    }
  }
  return overlay;
}

function sanitizeLabel(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = redactSecrets(raw).replace(/[\r\n\t]+/g, ' ').trim();
  if (!trimmed) return undefined;
  return trimmed.length > 120 ? `${trimmed.slice(0, 117)}…` : trimmed;
}

function sanitizeEffortLevels(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const levels: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim().toLowerCase();
    if (trimmed && /^[a-z0-9_-]{1,32}$/.test(trimmed) && !levels.includes(trimmed)) {
      levels.push(trimmed);
    }
  }
  return levels.length > 0 ? levels : undefined;
}

function normalizeModelOptions(
  rawModels: readonly CliModelCatalogOption[] | undefined,
  fallbackSource: 'live' | 'local_config' | 'curated',
): CliModelCatalogOption[] {
  if (!Array.isArray(rawModels)) return [];
  const out: CliModelCatalogOption[] = [];
  const seen = new Set<string>();
  for (const entry of rawModels) {
    if (!entry || typeof entry !== 'object') continue;
    const id = sanitizeCliModelId(entry.id);
    if (!id) continue;
    const key = id.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const label = sanitizeLabel(entry.label);
    const effortLevels = sanitizeEffortLevels(entry.effortLevels);
    const disabledReason = sanitizeLabel(entry.disabledReason);
    const source =
      entry.source === 'live' || entry.source === 'local_config' || entry.source === 'curated'
        ? entry.source
        : fallbackSource;
    out.push({
      id,
      ...(label && label !== id ? { label } : {}),
      ...(entry.isDefault === true ? { isDefault: true } : {}),
      source,
      ...(effortLevels ? { effortLevels } : {}),
      ...(disabledReason ? { disabledReason } : {}),
    });
    if (out.length >= 120) break;
  }
  return out;
}

function normalizeOarEntries(entries: readonly OarModelEntryLike[] | undefined): CliModelCatalogOption[] {
  if (!Array.isArray(entries)) return [];
  const out: CliModelCatalogOption[] = [];
  const seen = new Set<string>();
  for (const raw of entries) {
    if (!raw || typeof raw !== 'object') continue;
    const id = sanitizeCliModelId(raw.id);
    if (!id) continue;
    const key = id.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const displayName = sanitizeLabel(raw.displayName);
    const resolvedId = sanitizeCliModelId(raw.resolvedId);
    const label =
      displayName && displayName !== id
        ? resolvedId && resolvedId !== id && !displayName.includes(resolvedId)
          ? `${displayName} (${resolvedId})`
          : displayName
        : resolvedId && resolvedId !== id
          ? `${id} (${resolvedId})`
          : undefined;
    const effortLevels = sanitizeEffortLevels(raw.effortLevels);
    const disabledReason = sanitizeLabel(raw.disabled?.reason);
    out.push({
      id,
      ...(label ? { label } : {}),
      ...(raw.default === true ? { isDefault: true } : {}),
      source: 'live',
      ...(effortLevels ? { effortLevels } : {}),
      ...(disabledReason ? { disabledReason } : {}),
    });
    if (out.length >= 120) break;
  }
  return out;
}

function hasEnvKeyCaseInsensitive(env: Readonly<Record<string, string | null>>, name: string): boolean {
  const lower = name.toLowerCase();
  return Object.keys(env).some((k) => k.toLowerCase() === lower && env[k] !== null);
}

/**
 * Default L1 prober backed by `@botiverse/oar` zero-token `runtime.installation()` + `runtime.listModels()`.
 * Enforces OAR identity & minimum-version policies (preventing IDE launcher / stale CLI misidentification),
 * verifies real authentication status independently for CLIs whose `listModels()` returns static catalogs
 * while logged out (e.g. `codex`, `opencode`, `claude`, `devin`), and disables `agy`'s detached `--bg-updater`
 * during probing (`AGY_CLI_DISABLE_AUTO_UPDATE=true`).
 */
export async function probeOarCliModels(
  req: CliModelsProbeRequest,
  internalOpts?: {
    readonly preResolvedScanEnv?: boolean;
    readonly platform?: NodeJS.Platform;
    readonly candidate?: string | null;
    readonly hostEnv?: NodeJS.ProcessEnv;
    readonly skipAuthProbe?: boolean;
    readonly poolSourceEnv?: NodeJS.ProcessEnv;
  },
): Promise<Partial<CliModelsProbeResult> | null> {
  const started = Date.now();
  const oar = await loadOarModule();
  if (!oar?.defaultRuntimes) return null;

  const oarRuntimeId = CANONICAL_TO_OAR_RUNTIME_ID[req.cliId];
  const createPiRuntimeFn = (oar as unknown as Record<string, unknown>).createPiRuntime;
  const runtime =
    oarRuntimeId === 'pi' && typeof createPiRuntimeFn === 'function'
      ? (createPiRuntimeFn({ execution: 'subprocess', command: 'pi' }) as OarRuntimeLike | undefined)
      : oar.defaultRuntimes.get(oarRuntimeId);
  if (!runtime || typeof runtime.listModels !== 'function') return null;

  const platform = internalOpts?.platform ?? process.platform;
  const rawEnv = req.env ?? process.env;
  const scanEnv = internalOpts?.preResolvedScanEnv
    ? rawEnv
    : resolvePlatformScanEnv(rawEnv, undefined, platform);
  const poolSourceEnv = internalOpts?.poolSourceEnv ?? scanEnv;
  const shortId = cliCatalogIdToShortId(req.cliId);
  const skipAuthProbe =
    internalOpts?.skipAuthProbe ?? (poolSourceEnv.LEAF_SKIP_CLI_AUTH_PROBE?.trim() === '1');
  const preserveAmbientProviderKeys = allowsLocalAmbientCliEnv(poolSourceEnv);
  const sanitizedEnv = sanitizeCliModelsProbeEnv(scanEnv, { preserveAmbientProviderKeys });
  const hostEnvForOverlay = internalOpts?.hostEnv ?? process.env;
  const buildOverlayForEnv = (
    candidateBaseEnv: NodeJS.ProcessEnv,
    isolated = false,
  ): Record<string, string | null> => {
    const candidateSanitized = sanitizeCliModelsProbeEnv(candidateBaseEnv, {
      preserveAmbientProviderKeys: preserveAmbientProviderKeys && !isolated,
    });
    const overlay = buildCliModelsProbeEnvOverlay(candidateSanitized, hostEnvForOverlay);
    if (
      req.cliId === 'cli-antigravity' &&
      !hasEnvKeyCaseInsensitive(overlay, 'AGY_CLI_DISABLE_AUTO_UPDATE')
    ) {
      overlay.AGY_CLI_DISABLE_AUTO_UPDATE = 'true';
    }
    return overlay;
  };
  const homeCandidates = resolveCliAuthProbeHomeCandidates(shortId, poolSourceEnv, {
    defaultHomeDir: resolveHomeDir({ env: sanitizedEnv, platform }),
    platform,
  });
  const effectiveCandidates =
    homeCandidates.length > 0
      ? homeCandidates
      : [{ homeDir: resolveHomeDir({ env: sanitizedEnv, platform }), source: 'host_home' as const, isolated: false }];
  const envOverlay = buildOverlayForEnv(
    sanitizedEnv,
    effectiveCandidates.every((candidate) => candidate.isolated),
  );
  const timeoutMs = resolveEffectiveCliModelsTimeoutMs(req.cliId, req.timeoutMs);
  const installSubTimeoutMs = resolveInstallationSubTimeoutMs(req.cliId, timeoutMs);
  const cwd = resolveSafeOnboardingCwd(req.workspaceDir, sanitizedEnv);

  await using shim = await prepareWindowsOarProbe(oarRuntimeId, sanitizedEnv, {
    platform, binaryPath: req.binaryPath?.trim(), candidate: internalOpts?.candidate,
  });
  let binaryPath: string | null = req.binaryPath?.trim() || null;
  let version: string | null = null;
  let installation: Record<string, unknown> | null = null;
  let subscription: Pick<CliModelsProbeResult, 'subscriptionType' | 'subscriptionExpiresAt' | 'accountUsage'> = {};
  let usageEnv = envOverlay;
  let probedModels: CliModelCatalogOption[] = [];

  const runAuthProbeForBinary = async (
    targetBinaryPath: string | null,
    signal: AbortSignal | undefined,
  ): Promise<CliModelsProbeResult['authState']> => {
    if (skipAuthProbe || !targetBinaryPath || signal?.aborted) return 'unknown';
    const probe = await probeOfficialCliAuthStatusAsync(shortId, targetBinaryPath, {
      homeDir: resolveHomeDir({ env: sanitizedEnv, platform }),
      env: poolSourceEnv,
      platform,
      preserveAmbientProviderKeys,
      // agy models fetches the account's menu, which can take longer than a status check.
      cliAuthProbeTimeoutMs: Math.min(shortId === 'agy' ? 15_000 : 4_000, Math.max(50, timeoutMs - (Date.now() - started))),
      signal,
      onAuthenticated: candidate => {
        usageEnv = buildOverlayForEnv(
          buildIsolatedCliProbeEnv(sanitizedEnv, candidate, platform),
          candidate.isolated,
        );
      },
    });
    subscription = {
      subscriptionType: probe.subscriptionType, subscriptionExpiresAt: probe.subscriptionExpiresAt,
    };
    if (Array.isArray(probe.models) && probe.models.length > 0) {
      probedModels = normalizeModelOptions(probe.models, 'live');
    }
    return probe.status;
  };

  // Start read-only auth probing concurrently with `runtime.installation()` for
  // non-agy CLIs whose executable is already on PATH, cutting serial probe latency.
  const preResolvedAuthBinary =
    !binaryPath && req.cliId !== 'cli-antigravity' && !skipAuthProbe && !req.signal?.aborted
      ? (internalOpts?.candidate?.trim() || lookupBinaryOnPath(shortId, sanitizedEnv, platform) || null)
      : null;
  let earlyAuthCtrl: AbortController | null = null;
  let earlyAuthPromise: Promise<CliModelsProbeResult['authState']> | null = null;
  let detachEarlyAuthAbort: (() => void) | null = null;
  const cancelEarlyAuth = () => {
    detachEarlyAuthAbort?.();
    detachEarlyAuthAbort = null;
    if (earlyAuthCtrl && !earlyAuthCtrl.signal.aborted) earlyAuthCtrl.abort();
  };
  if (preResolvedAuthBinary && typeof runtime.installation === 'function') {
    earlyAuthCtrl = new AbortController();
    const onReqAbort = () => earlyAuthCtrl?.abort();
    req.signal?.addEventListener('abort', onReqAbort, { once: true });
    detachEarlyAuthAbort = () => req.signal?.removeEventListener('abort', onReqAbort);
    earlyAuthPromise = runAuthProbeForBinary(preResolvedAuthBinary, earlyAuthCtrl.signal);
    earlyAuthPromise.catch(() => {});
  }

  try {
    if (binaryPath) {
      installation = { kind: 'available', via: 'executable', command: shim?.command ?? binaryPath };
    } else if (typeof runtime.installation === 'function') {
      const inst = await runtime.installation({
        env: shim ? { ...envOverlay, ...shim.installEnv } : envOverlay,
        timeoutMs: installSubTimeoutMs,
      });
      if (inst?.kind === 'available') {
        installation = inst as unknown as Record<string, unknown>;
        if (typeof inst.command === 'string' && inst.command.trim()) binaryPath = shim?.binaryPath ?? inst.command.trim();
        if (typeof inst.version === 'string' && inst.version.trim()) version = inst.version.trim();
      } else if (inst?.kind === 'unsupported') {
        cancelEarlyAuth();
        const code = typeof inst.code === 'string' && inst.code.trim() ? inst.code.trim() : 'unsupported';
        const reason = sanitizeLabel(inst.reason);
        const command = typeof inst.command === 'string' && inst.command.trim() ? inst.command.trim() : null;
        const note =
          code === 'version_unsupported'
            ? reason
              ? `当前 CLI 版本不满足最低要求，请升级后重试（${reason}）`
              : '当前 CLI 版本过低，请升级到受支持的版本后重试'
            : code === 'unrecognized_executable'
              ? reason
                ? `检测到的可执行文件不是受支持的官方 CLI（${reason}）`
                : '检测到的同名程序不是受支持的官方 CLI（可能是 IDE 启动器或无关脚本）'
              : reason
                ? `当前 CLI 不可用（${reason}）`
                : '当前 CLI 不可用，请检查安装状态或升级后重试';
        return {
          ok: true,
          cliId: req.cliId,
          source: 'curated',
          authState: 'unknown',
          installationState: 'unsupported',
          installationCode: code,
          binaryPath: shim?.binaryPath ?? command,
          version: null,
          defaultModel: null,
          models: [],
          latencyMs: Math.max(1, Date.now() - started),
          note,
        };
      }
    } else {
      const fallbackPath = lookupBinaryOnPath(shortId, sanitizedEnv, platform);
      if (fallbackPath) {
        binaryPath = fallbackPath;
        installation = { kind: 'available', via: 'executable', command: shim?.command ?? fallbackPath };
      }
    }

    if (!installation) {
      cancelEarlyAuth();
      return {
        ok: true,
        cliId: req.cliId,
        source: 'curated',
        authState: 'unknown',
        installationState: 'not_found',
        binaryPath: null,
        version: null,
        defaultModel: null,
        models: [],
        latencyMs: Math.max(1, Date.now() - started),
        note: '未在 PATH 中找到对应 CLI 可执行文件，当前展示常用模型预设',
      };
    }

    async function withUsage(auth: CliModelsProbeResult['authState']): Promise<CliModelsProbeResult['authState']> {
      const remaining = timeoutMs - (Date.now() - started) - 150;
      if (auth !== 'authenticated' || skipAuthProbe || !runtime?.accountUsage || !installation ||
          !isSubscriptionCli(req.cliId) || req.signal?.aborted || remaining < 200) return auth;
      // Account reads are optional. Reserve time to return the verified model
      // menu even when a provider stalls. Never inspect or redeem reset grants.
      const budget = Math.min(remaining, req.cliId === 'cli-antigravity' ? 30_000 : 6_000);
      try {
        const read = await runWithTimeout((usageSignal) => {
          if (process.platform === 'linux' && req.cliId === 'cli-antigravity') {
            return linuxAgyUsage(installation!, {
              env: usageEnv, timeoutMs: budget, limitResetDetails: false, signal: usageSignal,
            });
          }
          return runtime.accountUsage!(installation!, {
            env: usageEnv, timeoutMs: budget, limitResetDetails: false,
          });
        }, budget, req.signal);
        if (read.timedOut) return auth;
        const snapshot = read.value;
        if (snapshot.kind === 'reauth_required' && snapshot.reason !== 'scope_missing') return 'unauthenticated';
        if (snapshot.kind === 'available') {
          const plan = snapshot.plan;
          subscription = {
            ...subscription,
            ...(typeof plan === 'string' && /^[a-z][a-z0-9 .+_-]{0,39}$/i.test(plan) && { subscriptionType: plan }),
            accountUsage: projectCliAccountUsage(snapshot),
          };
        }
      } catch { /* Quota unavailable. Never relay provider exceptions or infer a balance. */ }
      return auth;
    }

    function curated(
      latencyMs: number,
      note: string,
      { authState = 'unknown', timedOut, diagnosticHints }: Partial<CliModelsProbeResult> = {},
    ): Partial<CliModelsProbeResult> {
      return {
        ok: true,
        cliId: req.cliId,
        source: 'curated',
        ...(authState === 'authenticated' && subscription),
        authState,
        installationState: 'available',
        ...(version ? { version } : {}),
        ...(binaryPath ? { binaryPath } : {}),
        defaultModel: null,
        models: [],
        ...(timedOut ? { timedOut } : {}),
        ...(diagnosticHints ? { diagnosticHints } : {}),
        latencyMs,
        note,
      };
    }

    if (req.signal?.aborted) {
      cancelEarlyAuth();
      const diag = buildCliProbeTimeoutDiagnostics(req.cliId, Date.now() - started);
      return curated(Math.max(1, Date.now() - started), diag.note, {
        timedOut: true,
        diagnosticHints: diag.diagnosticHints,
      });
    }

    const authProbeBinaryPath =
      binaryPath ??
      (typeof installation.command === 'string' && installation.command.trim()
        ? installation.command.trim()
        : null);
    // `codex` (and `opencode`/`claude`/`devin`) can return a static/catalog model list with
    // `kind: "ok"` even when NOT logged in. Verify real auth state independently via official read-only
    // auth-status subcommand in parallel with `listModels()`, while keeping `cli-antigravity` on its
    // live ACP `session/new` auth check so we do not double-spawn slow `agy` binaries.
    const probeAuth = (): Promise<CliModelsProbeResult['authState']> =>
      runAuthProbeForBinary(authProbeBinaryPath, req.signal);
    let authProbePromise: Promise<CliModelsProbeResult['authState']> | null = null;
    if (req.cliId !== 'cli-antigravity') {
      if (earlyAuthPromise && preResolvedAuthBinary && authProbeBinaryPath === preResolvedAuthBinary) {
        authProbePromise = earlyAuthPromise;
      } else {
        cancelEarlyAuth();
        authProbePromise = probeAuth();
      }
    }

    const isProxy407 = (candidateResult: OarListModelsResultLike | null): boolean =>
      candidateResult?.kind !== 'ok' && [candidateResult?.detail, candidateResult?.reason].some(
        value => typeof value === 'string' && /\b(?:HTTP(?:\/[\d.]+)?\s+407|407\s+proxy|proxy\s+auth(?:entication)?\s+required)\b/i.test(value),
      );

    let result: OarListModelsResultLike | null = null;
    for (let i = 0; i < effectiveCandidates.length; i += 1) {
      const candidate = effectiveCandidates[i]!;
      const attemptRemainingMs = Math.max(500, timeoutMs - (Date.now() - started));
      const candidateOverlay = candidate.isolated
        ? buildOverlayForEnv(buildIsolatedCliProbeEnv(sanitizedEnv, candidate, platform), true)
        : envOverlay;
      if (!authProbePromise) usageEnv = candidateOverlay;
      result = await runtime.listModels(installation, {
        env: candidateOverlay,
        cwd,
        timeoutMs: attemptRemainingMs,
      }).catch(() => null);
      // ACP may classify any authentication-related request error as signed
      // out, including a proxy challenge. Do not try another account for it.
      if (isProxy407(result)) {
        return curated(Math.max(1, Date.now() - started), '代理服务器要求身份验证（HTTP 407），请检查代理设置后重新检测');
      }
      if (result?.kind === 'ok') break;
      if (result?.kind !== 'unauthenticated') break;
      if (req.signal?.aborted || timeoutMs - (Date.now() - started) <= 500) break;
    }

    const models = result?.kind === 'ok' ? normalizeOarEntries(result.models) : [];
    // Some agy versions open an ACP session without advertising a usable menu.
    // Let the official read-only command fill that gap just like a missing menu.
    if (result?.kind === 'ok' && (shortId !== 'agy' || models.length > 0)) {
      const defaultEntry = models.find((m) => m.isDefault);
      const authState: CliModelsProbeResult['authState'] =
        await withUsage(authProbePromise ? await authProbePromise : 'authenticated');
      if (req.cliId === 'cli-antigravity' && authState === 'authenticated' && binaryPath && models.length > 0) {
        writeSharedShortCliProbeCache({
          cliId: req.cliId,
          binaryPath,
          env: poolSourceEnv,
          platform,
          authState: 'authenticated',
          models,
          defaultModel: defaultEntry?.id ?? null,
          version,
          ...subscription,
        });
      }
      return {
        ok: true,
        cliId: req.cliId,
        source: 'live',
        ...(authState === 'authenticated' && subscription),
        authState,
        installationState: 'available',
        ...(version ? { version } : {}),
        ...(binaryPath ? { binaryPath } : {}),
        defaultModel: defaultEntry?.id ?? null,
        models,
        latencyMs: Math.max(1, Date.now() - started),
        ...(authState === 'unauthenticated'
          ? { note: '未检测到登录态，请点击「一键登录」或在终端登录该 CLI' }
          : {}),
      };
    }

    const unauthenticated = (elapsed: number) => curated(
      elapsed,
      '未检测到登录态，请点击「一键登录」或在终端登录该 CLI，当前展示常用模型预设',
      { authState: 'unauthenticated' },
    );
    if (result?.kind === 'unauthenticated') return unauthenticated(Math.max(1, Date.now() - started));

    const reason = sanitizeLabel(result?.reason);
    const looksLikeTimeout = Boolean(reason && /timeout|timed\s*out|aborted|etimedout/i.test(reason));
    // A missing model menu does not imply logout. Only fall back to agy models
    // after ACP failed, so we never launch two agy instances concurrently.
    const probedAuth = authProbePromise ? await authProbePromise
      : !looksLikeTimeout && Date.now() - started < timeoutMs ? await probeAuth() : 'unknown';
    if (result?.kind === 'ok' && probedModels.length === 0 && probedAuth !== 'unauthenticated') {
      return curated(Math.max(1, Date.now() - started), '未获取到模型列表', { authState: await withUsage('authenticated') });
    }
    if (probedAuth === 'unauthenticated') return unauthenticated(Math.max(1, Date.now() - started));
    if (probedAuth === 'authenticated' && probedModels.length > 0) {
      const finalAuthState = await withUsage(probedAuth);
      if (finalAuthState === 'unauthenticated') return unauthenticated(Math.max(1, Date.now() - started));
      const defaultEntry = probedModels.find((m) => m.isDefault);
      if (req.cliId === 'cli-antigravity' && finalAuthState === 'authenticated' && binaryPath) {
        writeSharedShortCliProbeCache({
          cliId: req.cliId,
          binaryPath,
          env: poolSourceEnv,
          platform,
          authState: 'authenticated',
          models: probedModels,
          defaultModel: defaultEntry?.id ?? null,
          version,
          ...subscription,
        });
      }
      return {
        ok: true,
        cliId: req.cliId,
        source: 'live',
        ...(finalAuthState === 'authenticated' && subscription),
        authState: finalAuthState,
        installationState: 'available',
        ...(version ? { version } : {}),
        ...(binaryPath ? { binaryPath } : {}),
        defaultModel: defaultEntry?.id ?? null,
        models: probedModels,
        latencyMs: Math.max(1, Date.now() - started),
      };
    }
    const latencyMs = Math.max(1, Date.now() - started);
    const diag =
      looksLikeTimeout || (req.cliId === 'cli-antigravity' && probedAuth === 'unknown')
        ? buildCliProbeTimeoutDiagnostics(req.cliId, latencyMs)
        : null;
    const note = looksLikeTimeout && diag
      ? diag.note
      : reason
        ? `暂无法实时读取模型列表（${reason}），可点击「重新检测」重试`
        : '暂无法实时读取模型列表，可点击「重新检测」重试';
    return curated(latencyMs, note, { authState: await withUsage(probedAuth), timedOut: looksLikeTimeout, diagnosticHints: diag?.diagnosticHints });
  } finally {
    detachEarlyAuthAbort?.();
    detachEarlyAuthAbort = null;
  }
}

let cliObservationSeq = 0;

export function nextCliObservationSeq(): number {
  cliObservationSeq += 1;
  return cliObservationSeq;
}

type RecentCliScanProbeListener = (
  store: RouteRequest['ctx']['store'],
  result: CliModelsProbeResult,
  probedAt: number,
  seq: number,
) => void;

let recentCliScanProbeListener: RecentCliScanProbeListener | null = null;

type InventoryLookup = (ctx: RouteRequest['ctx'], id: CanonicalCliCatalogId) =>
  'needs_sign_in' | 'not_found' | 'unsupported' | undefined;
let lookupUnavailableCli: InventoryLookup | undefined;

export function registerRecentCliScanProbeListener(fn: RecentCliScanProbeListener, lookup: InventoryLookup): void {
  recentCliScanProbeListener = fn;
  lookupUnavailableCli = lookup;
}

interface CacheEntry {
  readonly probedAt: number;
  readonly seq: number;
  readonly expiresAt: number;
  readonly fingerprint: string | null;
  readonly authVerifiedAt?: number;
  readonly result: CliModelsProbeResult;
}

interface InFlightEntry {
  readonly generation: number;
  readonly promise: Promise<CliModelsProbeResult>;
  readonly controller: AbortController;
  waiters: number;
}

const DEFAULT_CACHE_BUCKET = {};
const MAX_CLI_MODELS_CACHE_ENTRIES = 128;
const MAX_SHARED_SHORT_CLI_PROBE_CACHE_ENTRIES = 128;
const cacheByProber = new WeakMap<object, Map<string, CacheEntry>>();
const inFlightByProber = new WeakMap<object, Map<CanonicalCliCatalogId | string, InFlightEntry>>();
const generationByProber = new WeakMap<object, Map<CanonicalCliCatalogId, number>>();

function setBoundedExpiringCacheEntry<V extends { readonly expiresAt: number }>(
  map: Map<string, V>,
  key: string,
  value: V,
  nowMs: number,
  maxEntries: number,
): void {
  if (map.has(key)) map.delete(key);
  if (map.size >= maxEntries) {
    for (const [existingKey, existing] of map) {
      if (existing.expiresAt <= nowMs) map.delete(existingKey);
    }
    while (map.size >= maxEntries) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
  }
  map.set(key, value);
}

export interface SharedShortCliProbeCacheEntry {
  readonly cliId: CanonicalCliCatalogId;
  readonly fingerprint: string;
  readonly binaryPath: string;
  readonly authState: 'authenticated';
  readonly version: string | null;
  readonly subscriptionType?: string;
  readonly subscriptionExpiresAt?: string;
  readonly accountUsage?: CliAccountUsage;
  readonly locator?: string | null;
  readonly models: readonly CliModelCatalogOption[];
  readonly defaultModel: string | null;
  readonly verifiedAt: number;
  readonly seq: number;
  readonly expiresAt: number;
}

const sharedShortCliProbeCache = new Map<string, SharedShortCliProbeCacheEntry>();

function buildSharedShortProbeCacheKey(
  cliId: CanonicalCliCatalogId,
  fingerprint: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): string {
  return `${cliId}|${cliProbeProfileKey(env, platform)}|${fingerprint}`;
}

export function readSharedShortCliProbeCache(opts: {
  cliId: CanonicalCliCatalogId;
  binaryPath: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  now?: () => number;
}): SharedShortCliProbeCacheEntry | null {
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const now = opts.now ?? Date.now;
  const fp = computeBinaryFingerprint(opts.binaryPath, { platform });
  if (!fp) return null;
  const key = buildSharedShortProbeCacheKey(opts.cliId, fp.key, env, platform);
  const entry = sharedShortCliProbeCache.get(key);
  if (!entry) return null;
  if (entry.expiresAt <= now()) {
    sharedShortCliProbeCache.delete(key);
    return null;
  }
  sharedShortCliProbeCache.delete(key);
  sharedShortCliProbeCache.set(key, entry);
  return entry;
}

export function writeSharedShortCliProbeCache(opts: {
  cliId: CanonicalCliCatalogId;
  binaryPath: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  authState: 'authenticated';
  models: readonly CliModelCatalogOption[];
  defaultModel?: string | null;
  version?: string | null;
  subscriptionType?: string;
  subscriptionExpiresAt?: string;
  accountUsage?: CliAccountUsage;
  locator?: string | null;
  ttlMs?: number;
  now?: () => number;
}): void {
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const now = opts.now ?? Date.now;
  const fp = computeBinaryFingerprint(opts.binaryPath, { platform });
  if (!fp) return;
  const models = normalizeModelOptions(opts.models, 'live');
  if (models.length === 0) return;
  const verifiedAt = now();
  const ttlMs = Math.max(1_000, Math.min(opts.ttlMs ?? SHARED_SHORT_CLI_PROBE_TTL_MS, CLI_MODELS_CACHE_TTL_MS));
  const key = buildSharedShortProbeCacheKey(opts.cliId, fp.key, env, platform);
  setBoundedExpiringCacheEntry(
    sharedShortCliProbeCache,
    key,
    {
      cliId: opts.cliId,
      fingerprint: fp.key,
      binaryPath: opts.binaryPath,
      authState: 'authenticated',
      version: opts.version ?? null,
      ...(opts.subscriptionType ? { subscriptionType: opts.subscriptionType } : {}),
      ...(opts.subscriptionExpiresAt ? { subscriptionExpiresAt: opts.subscriptionExpiresAt } : {}),
      ...(opts.accountUsage ? { accountUsage: opts.accountUsage } : {}),
      ...(opts.locator !== undefined ? { locator: opts.locator } : {}),
      models,
      defaultModel: sanitizeCliModelId(opts.defaultModel) ?? models.find((m) => m.isDefault)?.id ?? null,
      verifiedAt,
      seq: nextCliObservationSeq(),
      expiresAt: verifiedAt + ttlMs,
    },
    verifiedAt,
    MAX_SHARED_SHORT_CLI_PROBE_CACHE_ENTRIES,
  );
}

function getCacheMap(bucket: object): Map<string, CacheEntry> {
  let map = cacheByProber.get(bucket);
  if (!map) {
    map = new Map<string, CacheEntry>();
    cacheByProber.set(bucket, map);
  }
  return map;
}

function getInFlightMap(bucket: object): Map<string, InFlightEntry> {
  let map = inFlightByProber.get(bucket);
  if (!map) {
    map = new Map<string, InFlightEntry>();
    inFlightByProber.set(bucket, map);
  }
  return map;
}

function getGenerationMap(bucket: object): Map<CanonicalCliCatalogId, number> {
  let map = generationByProber.get(bucket);
  if (!map) {
    map = new Map<CanonicalCliCatalogId, number>();
    generationByProber.set(bucket, map);
  }
  return map;
}

function getCliGeneration(bucket: object, cliId: CanonicalCliCatalogId): number {
  return generationByProber.get(bucket)?.get(cliId) ?? 0;
}

function bumpCliGeneration(bucket: object, cliId: CanonicalCliCatalogId): number {
  const map = getGenerationMap(bucket);
  const next = (map.get(cliId) ?? 0) + 1;
  map.set(cliId, next);
  return next;
}

export function clearCliModelsCacheForTests(prober?: GatewayCliModelsProber): void {
  const bucket: object = prober ?? DEFAULT_CACHE_BUCKET;
  cacheByProber.get(bucket)?.clear();
  inFlightByProber.get(bucket)?.clear();
  generationByProber.get(bucket)?.clear();
  if (!prober) sharedShortCliProbeCache.clear();
}

export function invalidateCliProbeCacheForCli(
  cliId: CanonicalCliCatalogId,
  opts: {
    prober?: GatewayCliModelsProber;
    cachePath?: string;
    env?: NodeJS.ProcessEnv;
    platform?: NodeJS.Platform;
  } = {},
): void {
  const bucket: object = opts.prober ?? DEFAULT_CACHE_BUCKET;
  bumpCliGeneration(bucket, cliId);
  const prefix = `${cliId}|`;
  for (const k of [...sharedShortCliProbeCache.keys()]) {
    if (k.startsWith(prefix)) sharedShortCliProbeCache.delete(k);
  }
  const map = cacheByProber.get(bucket);
  if (map) {
    for (const k of [...map.keys()]) {
      if (k.startsWith(prefix)) map.delete(k);
    }
  }
  const inFlight = inFlightByProber.get(bucket);
  if (inFlight) {
    for (const k of [...inFlight.keys()]) {
      if (k.startsWith(prefix)) inFlight.delete(k);
    }
  }
  invalidateCliProbeDiskCache({
    cliId,
    cachePath: opts.cachePath,
    env: opts.env,
    platform: opts.platform,
  });
}

function sanitizeDiagnosticHints(raw: readonly string[] | undefined): readonly string[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const clean = redactSecrets(item).replace(/[\r\n\t]+/g, ' ').trim();
    if (clean && !out.includes(clean)) out.push(clean);
    if (out.length >= 6) break;
  }
  return out.length > 0 ? out : undefined;
}

function sanitizeFallbackNoteForModels(note: string | undefined, hasModels: boolean): string | undefined {
  if (!note) return undefined;
  const cleaned = redactSecrets(note);
  if (hasModels) return cleaned;
  return cleaned
    .replace(/，当前展示常用模型预设/g, '，暂无可用模型预设')
    .replace(/当前展示常用模型预设/g, '暂无可用模型预设');
}

function buildFallbackResult(
  cliId: CanonicalCliCatalogId,
  env: NodeJS.ProcessEnv,
  latencyMs: number,
  opts: {
    authState?: 'authenticated' | 'unauthenticated' | 'unknown';
    installationState?: 'available' | 'unsupported' | 'not_found';
    installationCode?: string;
    version?: string | null;
    binaryPath?: string | null;
    timedOut?: boolean;
    diagnosticHints?: readonly string[];
    note?: string;
  } = {},
): CliModelsProbeResult {
  const passive = getPassiveCliModelCatalog(cliId, { env });
  const models = passive?.suggestedModels ?? [];
  const configuredModel = passive?.configuredModel ?? null;
  const source: CliModelsProbeResult['source'] = configuredModel ? 'local_config' : 'curated';
  const hints = sanitizeDiagnosticHints(opts.diagnosticHints);
  const note = sanitizeFallbackNoteForModels(opts.note, models.length > 0);
  return {
    ok: true,
    cliId,
    source,
    authState: opts.authState ?? 'unknown',
    ...(opts.installationState ? { installationState: opts.installationState } : {}),
    ...(opts.installationCode ? { installationCode: opts.installationCode } : {}),
    ...(opts.version !== undefined ? { version: opts.version } : {}),
    ...(opts.binaryPath !== undefined ? { binaryPath: opts.binaryPath } : {}),
    defaultModel: configuredModel,
    models,
    cached: false,
    cacheSource: 'none',
    ...(opts.timedOut === true ? { timedOut: true } : {}),
    ...(hints ? { diagnosticHints: hints } : {}),
    latencyMs,
    ...(note ? { note } : {}),
  };
}

function mergePassiveDefaultIntoLiveModels(
  liveModels: CliModelCatalogOption[],
  explicitDefault: string | null,
  passiveConfiguredModel: string | null,
): { models: CliModelCatalogOption[]; defaultModel: string | null } {
  const existingDefault = explicitDefault ?? liveModels.find((m) => m.isDefault)?.id ?? null;
  if (existingDefault) {
    const models = liveModels.map((m) =>
      m.id.toLowerCase() === existingDefault.toLowerCase() ? { ...m, isDefault: true } : m,
    );
    return { models, defaultModel: existingDefault };
  }
  if (!passiveConfiguredModel) {
    return { models: liveModels, defaultModel: null };
  }
  const idx = liveModels.findIndex((m) => m.id.toLowerCase() === passiveConfiguredModel.toLowerCase());
  if (idx >= 0) {
    const models = liveModels.map((m, i) => (i === idx ? { ...m, isDefault: true } : m));
    return { models, defaultModel: liveModels[idx]!.id };
  }
  return {
    models: [
      { id: passiveConfiguredModel, isDefault: true, source: 'local_config' },
      ...liveModels,
    ],
    defaultModel: passiveConfiguredModel,
  };
}

async function runWithTimeout<T>(
  work: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
  parentSignal?: AbortSignal,
): Promise<{ timedOut: false; value: T } | { timedOut: true; aborted?: boolean }> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | null = null;
  let onParentAbort: (() => void) | null = null;
  if (parentSignal?.aborted) {
    controller.abort();
    return { timedOut: true, aborted: true };
  }
  try {
    return await Promise.race([
      work(controller.signal).then((value) => ({ timedOut: false as const, value })),
      new Promise<{ timedOut: true; aborted?: boolean }>((resolve) => {
        if (parentSignal) {
          onParentAbort = () => {
            controller.abort();
            resolve({ timedOut: true, aborted: true });
          };
          parentSignal.addEventListener('abort', onParentAbort, { once: true });
        }
        timer = setTimeout(() => {
          controller.abort();
          resolve({ timedOut: true });
        }, timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
    if (parentSignal && onParentAbort) parentSignal.removeEventListener('abort', onParentAbort);
  }
}

function awaitInFlightWithSignal(
  entry: InFlightEntry,
  signal: AbortSignal | undefined,
  onAborted: () => CliModelsProbeResult,
): Promise<CliModelsProbeResult> {
  if (!signal) return entry.promise;
  if (signal.aborted) {
    entry.waiters = Math.max(0, entry.waiters - 1);
    if (entry.waiters === 0 && !entry.controller.signal.aborted) entry.controller.abort();
    return Promise.resolve(onAborted());
  }
  return new Promise<CliModelsProbeResult>((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      entry.waiters = Math.max(0, entry.waiters - 1);
      if (entry.waiters === 0 && !entry.controller.signal.aborted) entry.controller.abort();
      resolve(onAborted());
    };
    signal.addEventListener('abort', onAbort, { once: true });
    entry.promise.then(
      (res) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        entry.waiters = Math.max(0, entry.waiters - 1);
        resolve(res);
      },
      (err) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        entry.waiters = Math.max(0, entry.waiters - 1);
        reject(err);
      },
    );
  });
}

export async function resolveCliModelsCatalog(opts: {
  cliId: CanonicalCliCatalogId;
  workspaceDir?: string;
  binaryPath?: string;
  refresh?: boolean;
  /** Settings can paint a model-only snapshot, then join a live probe for account facts. */
  catalogMode?: 'preview' | 'revalidate';
  /** Only the final onboarding check may reuse a recent live verification on refresh. */
  preflight?: boolean;
  timeoutMs?: number;
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  probeCliModels?: GatewayCliModelsProber;
  cachePath?: string;
  useDiskCache?: boolean;
  now?: () => number;
  ttlMs?: number;
  authCacheTtlMs?: number;
}): Promise<CliModelsProbeResult> {
  const now = opts.now ?? Date.now;
  const started = now();
  // The desktop can hydrate its shared environment while this probe is in flight.
  // Persist the result under the same profile that started the probe.
  const env = { ...(opts.env ?? process.env) };
  const platform = opts.platform ?? process.platform;
  const ttlMs = opts.ttlMs ?? CLI_MODELS_CACHE_TTL_MS;
  const timeoutMs = resolveEffectiveCliModelsTimeoutMs(opts.cliId, opts.timeoutMs);
  const cwd = resolveSafeOnboardingCwd(opts.workspaceDir, env, platform);
  const cacheCwd = resolveCliModelsCacheCwd(opts.workspaceDir, env, platform);
  const bucket: object = opts.probeCliModels ?? DEFAULT_CACHE_BUCKET;
  const cacheMap = getCacheMap(bucket);
  const inFlightMap = getInFlightMap(bucket);
  const cacheKey = `${opts.cliId}|${cliProbeProfileKey(env, platform)}|${cacheCwd}`;
  const shortId = cliCatalogIdToShortId(opts.cliId);
  const scanEnv = resolvePlatformScanEnv(env, undefined, platform);
  const candidateBinaryPath =
    opts.binaryPath?.trim() || lookupBinaryOnPath(shortId, scanEnv, platform) || null;
  const currentFingerprint = candidateBinaryPath
    ? computeBinaryFingerprint(candidateBinaryPath, { platform })
    : null;
  const diskCacheEnabled = opts.useDiskCache !== false;

  const currentGeneration = getCliGeneration(bucket, opts.cliId);
  const refresh = opts.refresh || opts.preflight;
  const cached = cacheMap.get(cacheKey);
  if (cached && cached.expiresAt <= started) {
    cacheMap.delete(cacheKey);
  }
  const fingerprintMatches = currentFingerprint !== null && cached?.fingerprint === currentFingerprint.key;
  const freshForPreflight = opts.preflight && fingerprintMatches && cached?.authVerifiedAt !== undefined &&
    started >= cached.authVerifiedAt && started - cached.authVerifiedAt < PREFLIGHT_MAX_AGE_MS;
  if (cached && cached.expiresAt > started &&
      (freshForPreflight || (!refresh && (!cached.fingerprint || fingerprintMatches)))) {
    cacheMap.delete(cacheKey);
    cacheMap.set(cacheKey, cached);
    return {
      ...cached.result,
      cached: true,
      cacheSource: 'memory',
      latencyMs: Math.max(1, now() - started),
    };
  }

  // Reuse a fresh local-tools `agy models` live scan within the short TTL so the wizard
  // does not run two slow Antigravity probes back-to-back.
  if (
    !opts.probeCliModels &&
    opts.cliId === 'cli-antigravity' &&
    candidateBinaryPath &&
    (!opts.refresh || opts.preflight)
  ) {
    const sharedHit = readSharedShortCliProbeCache({
      cliId: opts.cliId,
      binaryPath: candidateBinaryPath,
      env: scanEnv,
      platform,
      now,
    });
    if (sharedHit && sharedHit.models.length > 0) {
      const passive = getPassiveCliModelCatalog(opts.cliId, { env });
      const merged = mergePassiveDefaultIntoLiveModels(
        [...sharedHit.models],
        sharedHit.defaultModel,
        passive?.configuredModel ?? null,
      );
      const sharedResult: CliModelsProbeResult = {
        ok: true,
        cliId: opts.cliId,
        source: 'live',
        authState: 'authenticated',
        installationState: 'available',
        ...(sharedHit.version ? { version: sharedHit.version } : {}),
        binaryPath: sharedHit.binaryPath,
        defaultModel: merged.defaultModel,
        models: merged.models,
        ...(sharedHit.subscriptionType ? { subscriptionType: sharedHit.subscriptionType } : {}),
        ...(sharedHit.subscriptionExpiresAt ? { subscriptionExpiresAt: sharedHit.subscriptionExpiresAt } : {}),
        ...(sharedHit.accountUsage ? { accountUsage: sharedHit.accountUsage } : {}),
        cached: true,
        cacheSource: 'memory',
        binaryFingerprint: sharedHit.fingerprint,
        latencyMs: Math.max(1, now() - started),
      };
      const sharedNow = now();
      setBoundedExpiringCacheEntry(
        cacheMap,
        cacheKey,
        {
          probedAt: sharedHit.verifiedAt,
          seq: sharedHit.seq,
          expiresAt: Math.min(sharedHit.expiresAt, sharedNow + ttlMs),
          fingerprint: sharedHit.fingerprint,
          authVerifiedAt: sharedHit.verifiedAt,
          result: { ...sharedResult, cached: false, cacheSource: 'none' },
        },
        sharedNow,
        MAX_CLI_MODELS_CACHE_ENTRIES,
      );
      return sharedResult;
    }
  }

  // Never promote an unverified snapshot into the auth/usage caches. Even when
  // another caller is probing, the picker can render before that probe finishes.
  if (!refresh && opts.catalogMode === 'preview' && currentFingerprint) {
    const diskEntry = diskCacheEnabled ? readCliProbeDiskCache<CliModelsProbeResult>({
      cliId: opts.cliId, cwd: cacheCwd, binaryPath: candidateBinaryPath, cachePath: opts.cachePath, env, platform, now,
    }).entry : undefined;
    const disk = diskEntry?.data;
    const diskAuthFresh =
      disk?.cliId === opts.cliId &&
      disk.authState === 'authenticated' &&
      isCliProbeAuthCacheFresh(diskEntry, now(), opts.authCacheTtlMs ?? DEFAULT_CLI_AUTH_CACHE_TTL_MS);
    const live = disk?.cliId === opts.cliId && disk.authState === 'authenticated' && disk.source === 'live'
      ? normalizeModelOptions(disk.models, 'live').filter(m => m.source === 'live') : [];
    // A disabled entry must not reappear via the configured default.
    const configured = live.length ? null : readPassiveCliDefaultModel(opts.cliId, { env, platform }).model;
    const models: CliModelCatalogOption[] = configured
      ? [{ id: configured, source: 'local_config', isDefault: true }] : live.filter(m => !m.disabledReason);
    if (models.length) {
      const previewUsage = !configured && diskAuthFresh ? projectCliAccountUsage(disk?.accountUsage) : undefined;
      return {
        ok: true, cliId: opts.cliId, preview: true, authState: 'unknown',
        source: configured ? 'local_config' : 'live', models,
        defaultModel: configured ?? models.find(m => m.id === disk?.defaultModel || m.isDefault)?.id ?? null,
        ...(!configured && diskAuthFresh && disk?.subscriptionType ? { subscriptionType: disk.subscriptionType } : {}),
        ...(!configured && diskAuthFresh && disk?.subscriptionExpiresAt ? { subscriptionExpiresAt: disk.subscriptionExpiresAt } : {}),
        ...(previewUsage ? { accountUsage: previewUsage } : {}),
        cached: !configured, cacheSource: configured ? 'none' : 'disk', latencyMs: Math.max(1, now() - started),
      };
    }
  }

  const revalidate = !refresh && opts.catalogMode !== undefined;
  const buildAbortedFallback = (): CliModelsProbeResult =>
    buildFallbackResult(opts.cliId, env, Math.max(1, now() - started), {
      authState: 'unknown',
      ...(candidateBinaryPath ? { binaryPath: candidateBinaryPath } : {}),
      timedOut: true,
      note: '模型探测已取消',
    });

  if (opts.signal?.aborted) return buildAbortedFallback();

  if (!refresh) {
    const pending = inFlightMap.get(cacheKey);
    if (pending && pending.generation === currentGeneration && !pending.controller.signal.aborted) {
      pending.waiters += 1;
      const shared = await awaitInFlightWithSignal(pending, opts.signal, buildAbortedFallback);
      return {
        ...shared,
        cached: !opts.signal?.aborted,
        cacheSource: opts.signal?.aborted ? 'none' : (shared.cacheSource ?? 'memory'),
        latencyMs: Math.max(1, now() - started),
      };
    }

    // Serve fresh disk cache entries immediately (including preserved subscription/usage metadata)
    // so restarts and Settings opens avoid redundant cold CLI probes while revalidating in background.
    if (!revalidate && diskCacheEnabled && candidateBinaryPath) {
      const disk = readCliProbeDiskCache<CliModelsProbeResult>({
        cliId: opts.cliId,
        cwd: cacheCwd,
        binaryPath: candidateBinaryPath,
        cachePath: opts.cachePath,
        env,
        platform,
        now,
      });
      if (disk.hit && disk.entry) {
        const authFresh =
          disk.entry.data.authState !== 'authenticated' ||
          isCliProbeAuthCacheFresh(disk.entry, now(), opts.authCacheTtlMs ?? DEFAULT_CLI_AUTH_CACHE_TTL_MS);
        let authStillValid = authFresh;
        const preserveAmbientProviderKeys = allowsLocalAmbientCliEnv(scanEnv);
        if (!authFresh && !opts.probeCliModels && scanEnv.LEAF_SKIP_CLI_AUTH_PROBE?.trim() !== '1') {
          const { status: verifiedAuth } = await probeOfficialCliAuthStatusAsync(shortId, candidateBinaryPath, {
            env: scanEnv,
            platform,
            homeDir: resolveHomeDir({ env: scanEnv, platform }),
            preserveAmbientProviderKeys,
            cliAuthProbeTimeoutMs: Math.min(timeoutMs, 5_000),
            signal: opts.signal,
          });
          if (opts.signal?.aborted) return buildAbortedFallback();
          if (getCliGeneration(bucket, opts.cliId) !== currentGeneration) return resolveCliModelsCatalog(opts);
          if (verifiedAuth === 'authenticated') {
            authStillValid = true;
          } else if (verifiedAuth === 'unauthenticated') {
            invalidateCliProbeDiskCache({
              cliId: opts.cliId,
              cachePath: opts.cachePath,
              env,
              platform,
              now,
            });
          }
        }
        if (authStillValid) {
          const projectedUsage = projectCliAccountUsage(disk.entry.data.accountUsage);
          const sanitizedDiskData: CliModelsProbeResult = {
            ...disk.entry.data,
            ...(projectedUsage ? { accountUsage: projectedUsage } : { accountUsage: undefined }),
          };
          const diskResult: CliModelsProbeResult = {
            ...sanitizedDiskData,
            cached: true,
            cacheSource: 'disk',
            binaryFingerprint: disk.entry.fingerprint,
            latencyMs: Math.max(1, now() - started),
          };
          const liveVerifiedNow = !authFresh && authStillValid;
          const diskNow = now();
          setBoundedExpiringCacheEntry(
            cacheMap,
            cacheKey,
            {
              probedAt: liveVerifiedNow ? diskNow : disk.entry.cachedAt,
              seq: liveVerifiedNow ? nextCliObservationSeq() : 0,
              expiresAt: Math.min(disk.entry.expiresAt, diskNow + ttlMs),
              fingerprint: disk.entry.fingerprint,
              result: sanitizedDiskData,
            },
            diskNow,
            MAX_CLI_MODELS_CACHE_ENTRIES,
          );
          return diskResult;
        }
      }
    }
  }

  // Generations fence in-flight writes. Keep committed snapshots readable until
  // the newest refresh has a definite result, including during timeouts.
  const probeGeneration = refresh ? bumpCliGeneration(bucket, opts.cliId) : currentGeneration;
  function commitSnapshot(entry: CacheEntry): boolean {
    if (getCliGeneration(bucket, opts.cliId) !== probeGeneration) return false;
    if (refresh) {
      for (const key of cacheMap.keys()) {
        if (key !== cacheKey && key.startsWith(`${opts.cliId}|`)) cacheMap.delete(key);
      }
    }
    setBoundedExpiringCacheEntry(
      cacheMap,
      cacheKey,
      entry,
      now(),
      MAX_CLI_MODELS_CACHE_ENTRIES,
    );
    return true;
  }

  function shouldPreserveAuthenticatedSnapshot(atMs: number): boolean {
    if (!refresh && !revalidate) return false;
    const current = cacheMap.get(cacheKey);
    if (!current || current.expiresAt <= atMs || current.result.authState !== 'authenticated') return false;
    return !current.fingerprint || (currentFingerprint !== null && current.fingerprint === currentFingerprint.key);
  }

  const probeController = new AbortController();
  const skipAuthProbe = scanEnv.LEAF_SKIP_CLI_AUTH_PROBE?.trim() === '1';
  const preserveAmbientProviderKeys = allowsLocalAmbientCliEnv(scanEnv);
  const probeEnv = sanitizeCliModelsProbeEnv(scanEnv, { preserveAmbientProviderKeys });
  const customProber = opts.probeCliModels;
  async function runProbe(): Promise<CliModelsProbeResult> {
    try {
      const raced = await runWithTimeout(
        (signal) => {
          const probeReq: CliModelsProbeRequest = {
            cliId: opts.cliId,
            workspaceDir: cwd,
            ...(opts.binaryPath ? { binaryPath: opts.binaryPath } : {}),
            refresh,
            timeoutMs,
            env: probeEnv,
            signal,
          };
          return customProber
            ? customProber(probeReq)
            : probeOarCliModels(probeReq, {
                preResolvedScanEnv: true,
                platform,
                candidate: candidateBinaryPath,
                skipAuthProbe,
                poolSourceEnv: scanEnv,
              });
        },
        timeoutMs,
        probeController.signal,
      );

      const elapsed = Math.max(1, now() - started);
      if (raced.timedOut) {
        if (raced.aborted) return buildAbortedFallback();
        const diag = buildCliProbeTimeoutDiagnostics(opts.cliId, elapsed);
        return buildFallbackResult(opts.cliId, env, elapsed, {
          authState: 'unknown',
          ...(candidateBinaryPath ? { binaryPath: candidateBinaryPath } : {}),
          timedOut: true,
          diagnosticHints: diag.diagnosticHints,
          note: diag.note,
        });
      }

      const raw = raced.value;
      if (!raw) {
        const fallback = buildFallbackResult(opts.cliId, env, elapsed, {
          ...(candidateBinaryPath ? { binaryPath: candidateBinaryPath } : {}),
        });
        const atMs = now();
        if (!shouldPreserveAuthenticatedSnapshot(atMs)) {
          commitSnapshot({
            probedAt: atMs,
            seq: nextCliObservationSeq(),
            expiresAt: atMs + Math.min(ttlMs, CLI_MODELS_UNKNOWN_CACHE_TTL_MS),
            fingerprint: currentFingerprint?.key ?? null,
            result: fallback,
          });
        }
        return fallback;
      }

      const authState =
        raw.authState === 'authenticated' || raw.authState === 'unauthenticated' || raw.authState === 'unknown'
          ? raw.authState
          : 'unknown';
      const installationState =
        raw.installationState === 'available' ||
        raw.installationState === 'unsupported' ||
        raw.installationState === 'not_found'
          ? raw.installationState
          : undefined;
      const installationCode =
        typeof raw.installationCode === 'string' && raw.installationCode.trim()
          ? raw.installationCode.trim()
          : undefined;
      const version =
        typeof raw.version === 'string' && raw.version.trim()
          ? raw.version.trim()
          : raw.version === null
            ? null
            : undefined;
      const binaryPath =
        typeof raw.binaryPath === 'string' && raw.binaryPath.trim()
          ? raw.binaryPath.trim()
          : raw.binaryPath === null
            ? null
            : undefined;
      const normalizedModels = normalizeModelOptions(raw.models, raw.source ?? 'live');
      const passive = getPassiveCliModelCatalog(opts.cliId, { env });
      const effectiveBinaryPath = binaryPath ?? candidateBinaryPath ?? null;
      const effectiveFingerprint = effectiveBinaryPath
        ? computeBinaryFingerprint(effectiveBinaryPath, { platform })
        : null;

      // The catalog source describes model names, not how login was checked.
      // A live agy auth probe can succeed even if ACP supplied no model menu.
      const verifiedAuth = authState === 'authenticated' && raw.ok !== false && !raw.cached && !raw.timedOut &&
        currentFingerprint !== null && currentFingerprint.key === effectiveFingerprint?.key;
      const subscription = authState === 'authenticated' ? {
        subscriptionType: raw.subscriptionType,
        subscriptionExpiresAt: raw.subscriptionExpiresAt,
        accountUsage: projectCliAccountUsage(raw.accountUsage),
      } : {};

      if (normalizedModels.length > 0 && raw.source !== 'curated') {
        const merged = mergePassiveDefaultIntoLiveModels(
          normalizedModels,
          sanitizeCliModelId(raw.defaultModel),
          passive?.configuredModel ?? null,
        );
        const finalResult: CliModelsProbeResult = {
          ok: true,
          cliId: opts.cliId,
          source: raw.source === 'local_config' ? 'local_config' : 'live',
          authState,
          ...(installationState ? { installationState } : {}),
          ...(installationCode ? { installationCode } : {}),
          ...(version !== undefined ? { version } : {}),
          ...(binaryPath !== undefined ? { binaryPath } : effectiveBinaryPath ? { binaryPath: effectiveBinaryPath } : {}),
          defaultModel: merged.defaultModel,
          models: merged.models,
          ...subscription,
          cached: false,
          cacheSource: 'none',
          ...(effectiveFingerprint ? { binaryFingerprint: effectiveFingerprint.key } : {}),
          latencyMs: typeof raw.latencyMs === 'number' && Number.isFinite(raw.latencyMs) ? Math.max(1, Math.round(raw.latencyMs)) : elapsed,
          ...(raw.note ? { note: redactSecrets(raw.note) } : {}),
        };
        const verifiedAt = now();
        // An inconclusive refresh is returned to the caller without replacing
        // a fresh authenticated snapshot or extending its verification window.
        if (raw.timedOut || (authState === 'unknown' && shouldPreserveAuthenticatedSnapshot(verifiedAt))) {
          return finalResult;
        }
        const authenticated = authState === 'authenticated';
        const committed = commitSnapshot({
          probedAt: verifiedAt,
          seq: nextCliObservationSeq(),
          expiresAt: verifiedAt + (authenticated ? ttlMs : Math.min(ttlMs, CLI_MODELS_UNKNOWN_CACHE_TTL_MS)),
          fingerprint: effectiveFingerprint?.key ?? null,
          ...(verifiedAuth ? { authVerifiedAt: verifiedAt } : {}),
          result: finalResult,
        });
        if (committed && diskCacheEnabled) {
          if (authenticated && effectiveBinaryPath && finalResult.source === 'live') {
            const persistedUsage = projectCliAccountUsage(finalResult.accountUsage);
            writeCliProbeDiskCache({
              cliId: opts.cliId,
              cwd: cacheCwd,
              binaryPath: effectiveBinaryPath,
              // Persist projected non-PII subscription & usage metadata alongside cachedAt
              // so restarts and Settings opens render cached status immediately while revalidating.
              data: {
                ...finalResult,
                ...(persistedUsage ? { accountUsage: persistedUsage } : { accountUsage: undefined }),
              },
              cachePath: opts.cachePath,
              env,
              platform,
              now,
              ...(opts.ttlMs !== undefined ? { ttlMs: opts.ttlMs } : {}),
            });
          } else if ((refresh || revalidate) && authState === 'unauthenticated') {
            invalidateCliProbeDiskCache({ cliId: opts.cliId, cachePath: opts.cachePath, env, platform, now });
          }
        }
        return finalResult;
      }

      const fallback = {
        ...buildFallbackResult(opts.cliId, env, elapsed, {
          authState,
          installationState,
          installationCode,
          version,
          binaryPath,
          timedOut: raw.timedOut === true,
          diagnosticHints: raw.diagnosticHints,
          note: raw.note,
        }),
        ...subscription,
      };
      const unavailable = installationState === 'unsupported' || installationState === 'not_found';
      if (verifiedAuth && installationState === 'available') {
        const verifiedAt = now();
        commitSnapshot({
          probedAt: verifiedAt,
          seq: nextCliObservationSeq(),
          expiresAt: verifiedAt + Math.min(ttlMs, PREFLIGHT_MAX_AGE_MS),
          fingerprint: currentFingerprint.key,
          authVerifiedAt: verifiedAt,
          result: fallback,
        });
      } else if (!raw.timedOut && (authState === 'unauthenticated' || unavailable)) {
        const atMs = now();
        const committed = commitSnapshot({
          probedAt: atMs,
          seq: nextCliObservationSeq(),
          expiresAt: atMs + Math.min(ttlMs, unavailable ? 15_000 : CLI_MODELS_UNKNOWN_CACHE_TTL_MS),
          fingerprint: effectiveFingerprint?.key ?? null,
          result: fallback,
        });
        if (committed && diskCacheEnabled && (refresh || revalidate)) {
          invalidateCliProbeDiskCache({ cliId: opts.cliId, cachePath: opts.cachePath, env, platform, now });
        }
      } else if (!raw.timedOut && authState === 'unknown') {
        const atMs = now();
        if (!shouldPreserveAuthenticatedSnapshot(atMs)) {
          commitSnapshot({
            probedAt: atMs,
            seq: nextCliObservationSeq(),
            expiresAt: atMs + Math.min(ttlMs, CLI_MODELS_UNKNOWN_CACHE_TTL_MS),
            fingerprint: effectiveFingerprint?.key ?? null,
            result: fallback,
          });
        }
      }
      return fallback;
    } catch {
      if (probeController.signal.aborted) return buildAbortedFallback();
      const diag = opts.cliId === 'cli-antigravity' ? buildCliProbeTimeoutDiagnostics(opts.cliId, now() - started) : null;
      const fallback = buildFallbackResult(opts.cliId, env, Math.max(1, now() - started), {
        authState: 'unknown',
        ...(diag ? { diagnosticHints: diag.diagnosticHints } : {}),
        note: '实时模型探测失败，当前展示常用模型预设；可点击「重新检测」重试',
      });
      const atMs = now();
      if (!shouldPreserveAuthenticatedSnapshot(atMs)) {
        commitSnapshot({
          probedAt: atMs,
          seq: nextCliObservationSeq(),
          expiresAt: atMs + Math.min(ttlMs, CLI_MODELS_UNKNOWN_CACHE_TTL_MS),
          fingerprint: currentFingerprint?.key ?? null,
          result: fallback,
        });
      }
      return fallback;
    } finally {
      const active = inFlightMap.get(cacheKey);
      if (active && active.promise === execute) {
        inFlightMap.delete(cacheKey);
      }
    }
  }

  const execute = runProbe();
  const entry: InFlightEntry = {
    generation: probeGeneration,
    promise: execute,
    controller: probeController,
    waiters: 1,
  };
  inFlightMap.set(cacheKey, entry);
  return await awaitInFlightWithSignal(entry, opts.signal, buildAbortedFallback);
}

export interface WarmCliCatalogHarness {
  readonly name: string;
  readonly path?: string | null;
  readonly found: boolean;
}

export interface WarmCliCatalogsOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly settings?: Record<string, unknown> | null;
  readonly harnesses?: readonly WarmCliCatalogHarness[];
  readonly probeCliModels?: GatewayCliModelsProber;
  readonly cachePath?: string;
  readonly signal?: AbortSignal;
  readonly now?: () => number;
  readonly platform?: NodeJS.Platform;
}

// Never downgrade a saved CLI selection to "needs_sign_in" on a passive scan.
// Its login may be provided by a wrapper or a nonstandard profile location.
export function canDeferBlankCliProfiles(settings: Record<string, unknown>): boolean {
  return !settings['desktop.imports'] && !settings.onboardingCompleted &&
    !settings.rootRuntime && !settings['runtime.root'];
}

/**
 * Lightweight background warmup/renewal for installed, authorized CLI catalogs.
 * Reuses the sanitized, single-flight onboarding prober and skips entries whose
 * authenticated disk cache is still fresh.
 */
export async function warmCliCatalogs(opts: WarmCliCatalogsOptions = {}): Promise<void> {
  const env = opts.env ?? process.env;
  if (
    opts.signal?.aborted ||
    env.LEAF_SKIP_CLI_AUTH_PROBE?.trim() === '1' ||
    env.LEAF_MODEL_PROVIDER?.trim().toLowerCase() === 'mock' ||
    env.LEAF_TEST_FORCE_DRIVER?.trim().toLowerCase() === 'mock'
  ) {
    return;
  }
  const settings = opts.settings ?? {};
  const platform = opts.platform ?? process.platform;
  const now = opts.now ?? Date.now;
  const workspaceDir = typeof settings.workspaceDir === 'string' ? settings.workspaceDir : undefined;
  const scanEnv = resolvePlatformScanEnv(env, undefined, platform);
  const candidates: readonly WarmCliCatalogHarness[] = opts.harnesses
    ? opts.harnesses
    : CANONICAL_CLI_FAMILIES.map((name) => {
        const binaryPath = lookupBinaryOnPath(name, scanEnv, platform);
        return { name, path: binaryPath, found: Boolean(binaryPath) };
      });
  await Promise.allSettled(
    candidates.map(async ({ name, path: binaryPath, found }) => {
      if (opts.signal?.aborted) return;
      const cliId = normalizeCliCatalogId(name);
      if (!found || !binaryPath || !cliId || cliDispatchBlockReason(settings, name)) return;
      const { entry } = readCliProbeDiskCache<{ authState?: string }>({
        cliId,
        binaryPath,
        env,
        platform,
        cachePath: opts.cachePath,
        cwd: workspaceDir || resolveHomeDir({ env, platform }),
        allowOtherCwds: true,
        now,
      });
      if (entry?.data?.authState === 'authenticated' && isCliProbeAuthCacheFresh(entry, now())) return;
      // Warming before the first inventory can itself create CLI profile directories.
      // Preserve configured imports and cache renewal, but leave a new home untouched.
      if (!entry && canDeferBlankCliProfiles(settings) &&
          isBlankLocalCliProfile(cliCatalogIdToShortId(cliId), scanEnv, platform)) return;
      if (opts.signal?.aborted) return;
      await resolveCliModelsCatalog({
        cliId,
        workspaceDir,
        env,
        platform,
        probeCliModels: opts.probeCliModels,
        cachePath: opts.cachePath,
        signal: opts.signal,
        refresh: !!entry,
        now,
      });
    }),
  );
}

export function readRecentCliProbeSnapshot(
  ctx: RouteRequest['ctx'],
  cliId: CanonicalCliCatalogId,
): (Pick<CliModelsProbeResult, 'authState' | 'installationState' | 'binaryPath' | 'version'> & {
  readonly probedAt: number;
  readonly seq: number;
}) | null {
  const cache = getCacheMap(ctx.probeCliModels ?? DEFAULT_CACHE_BUCKET);
  const nowMs = Date.now();
  const prefix = `${cliId}|${cliProbeProfileKey(ctx.env)}|`;
  let best: CacheEntry | null = null;
  for (const [key, entry] of cache) {
    if (entry.expiresAt <= nowMs) {
      cache.delete(key);
      continue;
    }
    if (!key.startsWith(prefix)) continue;
    if (
      !best ||
      entry.probedAt > best.probedAt ||
      (entry.probedAt === best.probedAt && (entry.seq > best.seq || (entry.seq === best.seq && entry.expiresAt > best.expiresAt)))
    ) {
      best = entry;
    }
  }
  return best
    ? {
        authState: best.result.authState,
        installationState: best.result.installationState,
        binaryPath: best.result.binaryPath,
        version: best.result.version,
        probedAt: best.probedAt,
        seq: best.seq,
      }
    : null;
}

// Use the same scoped catalog already probed by the wizard. No network
// calls, path probes, cached credentials, or periodic usage polling.
export function discoveryCliSummary(ctx: RouteRequest['ctx'], workspace: string) {
  const bucket = ctx.probeCliModels ?? DEFAULT_CACHE_BUCKET;
  const home = path.resolve(resolveHomeDir({ env: ctx.env }));
  const normalizedWorkspace = path.resolve(workspace);
  const safeReal = (p: string): string => {
    try {
      return fs.realpathSync(p);
    } catch {
      return p;
    }
  };
  const realHome = safeReal(home);
  const realWorkspace = safeReal(normalizedWorkspace);
  const scope = cliProbeProfileKey(ctx.env);
  const cache = getCacheMap(bucket);
  const nowMs = Date.now();
  const bestByCli = new Map<string, { priority: number; result: CliModelsProbeResult }>();
  for (const [key, entry] of cache) {
    if (entry.expiresAt <= nowMs) {
      cache.delete(key);
      continue;
    }
    const { result } = entry;
    const { cliId, authState, source } = result;
    if (authState !== 'authenticated' || source !== 'live') continue;
    const prefix = `${cliId}|${scope}|`;
    if (!key.startsWith(prefix)) continue;
    const entryCwd = key.slice(prefix.length);
    const entryReal = safeReal(entryCwd);
    const matchesWorkspace = entryCwd === normalizedWorkspace || entryReal === realWorkspace;
    const matchesHome = entryCwd === home || entryReal === realHome;
    if (!matchesWorkspace && !matchesHome) continue;
    const priority = matchesWorkspace ? 2 : 1;
    const prev = bestByCli.get(cliId);
    if (!prev || priority > prev.priority) {
      bestByCli.set(cliId, { priority, result });
    }
  }
  const tools = [];
  for (const { result } of bestByCli.values()) {
    const plan = result.subscriptionType;
    const expiry = result.subscriptionExpiresAt;
    tools.push({
      cliId: result.cliId,
      models: result.models.filter(m => m.source === 'live' && !m.disabledReason).slice(0, 8).map(m => sanitizeCliModelId(m.id)).filter(Boolean),
      ...(result.accountUsage && { accountUsage: result.accountUsage }),
      plan: typeof plan === 'string' && /^[a-z][a-z0-9 -]{0,23}$/i.test(plan) ? plan : null,
      subscriptionExpiresAt: typeof expiry === 'string' && Number.isFinite(Date.parse(expiry))
        ? new Date(expiry).toISOString() : null,
    });
  }
  return tools;
}

export async function handleOnboardingCliModelsRoute(r: RouteRequest): Promise<boolean> {
  const { ctx, req, res, pathname } = r;
  if (pathname !== '/api/onboarding/cli-models') return false;

  if (!admitRoute(r, ['POST'], 'owner')) return true;

  const reqAbort = new AbortController();
  const onResClose = () => {
    if (!res.writableEnded) reqAbort.abort();
  };
  res.on('close', onResClose);

  try {
    const body = await readJsonBody(req, Math.min(ctx.config.maxBodyBytes, 32 * 1024));
    if (reqAbort.signal.aborted || res.writableEnded || res.destroyed) return true;
    const cliId = normalizeCliCatalogId(typeof body.cliId === 'string' ? body.cliId : '');
    if (!cliId) {
      sendError(
        res,
        400,
        'BAD_REQUEST',
        'Unsupported or missing cliId (expected cli-claude-code|cli-codex|cli-antigravity|cli-opencode|cli-devin|cli-kimi|cli-pi)',
      );
      return true;
    }

    // Never treat a quick scan's unknown authentication as signed out. Explicit
    // retries and final launch verification must still see external logins.
    if (body.refresh !== true && body.preflight !== true) {
      const blocked = lookupUnavailableCli?.(ctx, cliId);
      if (blocked) {
        sendJson(res, 200, buildFallbackResult(cliId, ctx.env ?? process.env, 0, blocked === 'needs_sign_in'
          ? { installationState: 'available', authState: 'unauthenticated' }
          : { installationState: blocked }));
        return true;
      }
    }
    // Existing PATH hits can start immediately. Wait for shell recovery
    // only for missing binaries or the final forced live verification.
    if (ctx.cliEnvironmentReady && (body.refresh === true || body.preflight === true ||
        !lookupBinaryOnPath(cliCatalogIdToShortId(cliId), resolvePlatformScanEnv(ctx.env ?? process.env, undefined), process.platform))) {
      await Promise.race([
        ctx.cliEnvironmentReady,
        new Promise<void>((resolve) => {
          if (reqAbort.signal.aborted) resolve();
          else reqAbort.signal.addEventListener('abort', () => resolve(), { once: true });
        }),
      ]);
      if (reqAbort.signal.aborted || res.writableEnded || res.destroyed) return true;
    }
    const managed = isManagedRuntimeMode(ctx.env ?? process.env);
    const result = await resolveCliModelsCatalog({
      cliId,
      workspaceDir: !managed && typeof body.workspaceDir === 'string' ? body.workspaceDir : undefined,
      refresh: body.refresh === true,
      catalogMode: body.catalogMode === 'preview' || body.catalogMode === 'revalidate' ? body.catalogMode : undefined,
      preflight: body.preflight === true,
      timeoutMs: typeof body.timeoutMs === 'number' ? body.timeoutMs : undefined,
      signal: reqAbort.signal,
      env: ctx.env,
      probeCliModels: ctx.probeCliModels,
    });
    if (reqAbort.signal.aborted || res.writableEnded || res.destroyed) return true;
    if (ctx.store && result.preview !== true && !result.cached) {
      const freshSnap = readRecentCliProbeSnapshot(ctx, cliId);
      recentCliScanProbeListener?.(
        ctx.store,
        result,
        freshSnap?.probedAt ?? Date.now(),
        freshSnap?.seq ?? nextCliObservationSeq(),
      );
    }
    if (managed) {
      const { binaryPath: _bp, ...sanitizedResult } = result as CliModelsProbeResult & { binaryPath?: unknown };
      sendJson(res, 200, sanitizedResult);
      return true;
    }
    sendJson(res, 200, result);
    return true;
  } catch (err: unknown) {
    if (reqAbort.signal.aborted || res.writableEnded || res.destroyed) return true;
    return sendCaughtRouteError(res, err, 'CLI_MODELS_ERROR', {
      formatMessage: (e) => redactSecrets(e instanceof Error ? e.message : String(e)),
    });
  } finally {
    res.off('close', onResClose);
  }
}
