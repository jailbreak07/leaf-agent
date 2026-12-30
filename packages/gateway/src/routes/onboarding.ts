// Owner-only onboarding & provider-keys HTTP routes for Gateway.
//
// Security invariants:
//   - Custom API keys are persisted ONLY to 0600 provider-keys.json (NEVER into settings.json).
//   - Plaintext API keys are NEVER logged, echoed in HTTP responses, or leaked in error messages.
//   - Endpoint probes disable automatic redirects (`redirect: 'manual'`) to prevent cross-origin key leakage.
//   - Onboarding writes BOTH `rootRuntime` and `projectRuntime` and syncs active actors.

import crypto from 'node:crypto';
import type { Stats } from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  NODE_SETUP_POLICY_FILENAME,
  cliDispatchBlockReason,
  isCliProbeAuthCacheFresh,
  isNonChatUtilityModel,
  loadNodeSetupPolicy,
  probeOfficialCliAuthStatusAsync,
  readCliProbeDiskCache,
  resolveHomeDir,
  normalizePathKey,
  scanCliHistoryImport,
  resolveSyncableNodeRuntime,
  sanitizeCliModelId,
  saveNodeSetupPolicy,
  scanCodingClis,
  shortIdToCliCatalogId,
  syncNodeSetupPolicySelection,
} from '../../../node/src/index.ts';
import {
  OFFICIAL_PROVIDER_DEFAULT_MODELS,
  PolicyStore,
  allowsLocalAmbientCliEnv,
  checkForbiddenWorkspacePath,
  checkResolvedDnsForSsrf,
  commitStagedProviderKeyInFile,
  createPinnedFetch,
  defaultLocalProvider,
  endpointsMatchForApiModeInheritance,
  extractPrimaryProviderCredential,
  extractProviderBlockSlots,
  findBlockedProbeAddressReason,
  findBlockedProviderAddressReason,
  findProviderBlock,
  formatApiWorkerModel,
  hasStagedProviderKeyInFile,
  isCanonicalCliFamily,
  isDefaultWorkerModel,
  isOfficialProviderDefaultOrigin,
  isSameOrWithinDir,
  loadPiProviderBaseUrl,
  maskProviderApiKeyFingerprint,
  providerKeyDisplay,
  normalizeCanonicalProviderKey,
  normalizeOpenAiBaseUrl,
  normalizeProviderEndpoint,
  normalizeProviderKeysApiMode,
  originsMatchForKeyInheritance,
  parseApiTargetSpec,
  parseCanonicalCliDriverName,
  parseCliPrefixFromModel,
  probePiAiAvailable,
  readProviderKeysDocumentSafeSync,
  readProviderKeysDocumentStrictSync,
  readProxyEnvConfig,
  redactSecrets,
  removeProviderKeyFromFile,
  resolveLeafRuntimeRoot,
  setDefaultProviderInKeyFile,
  shouldProxyUrl,
  stageProviderKeyInFile,
  upsertProviderKeyInFile,
  validateProviderApiKeyEnv,
  validateProviderBaseUrl,
  validateWorkspaceDirCandidate,
  writeProviderKeysRawAtomicSync,
  type CanonicalCliFamily,
  type DnsLookupAllFn,
  type DnsPin,
  type ProviderKeyUpsertEntry,
  type RedactedProviderCredentialSummary,
  type StoredProviderBlock,
  type StoredProviderKeysDocument,
} from '../../../platform/src/index.ts';
import { sendError, sendJson } from '../auth.ts';
import { buildWorkspacePathCheckOptions, isLoopbackAddress, type GatewayConfig } from '../config.ts';
import {
  RuntimeSettingsStore,
  findPrototypePollutionKey,
  findSecretViolation,
  isPrototypePollutionKey,
} from '../settings-store.ts';
import {
  admitAuth,
  admitRoute,
  assertOriginCsrfHeaders,
  makeHttpError,
  readEffectiveSettings,
  readJsonBody,
  safeDecodeURIComponent,
  sendCaughtRouteError,
  withRuntimeSettingsSyncQueue,
  withSettingsWriteQueue,
  type RouteContext,
  type RouteRequest,
} from './context.ts';
import { invalidateResponseCacheDomain } from './response-cache.ts';
import { invalidateSyncReadDomains, publishSettingsUpdated } from './sync-and-sse.ts';
import {
  handleOnboardingCliModelsRoute,
  readRecentCliProbeSnapshot,
  readSharedShortCliProbeCache,
  type CliModelsProbeResult,
} from './onboarding-cli-models.ts';
import { handleOnboardingCliActionRoutes } from './onboarding-cli-actions.ts';
import { discovery } from './onboarding-discovery.ts';
import { handleOnboardingLocalToolsRoute, scanGatewayLocalTools, type GatewayLocalToolsScanner } from './onboarding-local-tools.ts';
import { applyConcurrencySettings, onboardingConcurrency } from './runner-concurrency.ts';
import {
  canonicalizeRootModelSettingsPatch,
  canonicalizeRuntimeSettingsPatch,
  ensureAndCanonicalizeWorkspaceDir,
  resolveHomeDirFromEnv,
  syncActorsForRuntimeSettings,
  syncSettingsPolicy,
} from './settings.ts';
import { inferRootRuntimeFromModel, isManagedRuntimeMode } from '../managed-runtime.ts';

export {
  checkResolvedDnsForSsrf,
  findBlockedProbeAddressReason,
  findBlockedProviderAddressReason,
  type DnsLookupAllFn,
};

type CanonicalApiProvider = 'openai' | 'anthropic' | 'gemini' | 'custom';
type VerifyProviderKind = 'openai' | 'anthropic' | 'gemini' | 'ollama' | 'lmstudio' | 'custom';
type ProviderApiMode = 'chat' | 'responses' | 'anthropic';

interface VerifyProviderConnectivityResult {
  readonly ok: boolean;
  readonly latencyMs: number;
  readonly gatewayOk: boolean;
  readonly providerOk: boolean;
  readonly reachable?: boolean;
  readonly endpointChecked: string;
  readonly verifiedBaseUrl?: string;
  readonly statusCode?: number;
  readonly models?: string[];
  readonly workspaceExists?: boolean;
  readonly workspaceValid?: boolean;
  readonly workspaceError?: string | null;
  readonly code?: string;
  readonly error?: string;
  readonly detail: string;
}

interface ProviderEndpointProbeResult {
  readonly blockedBy?: 'host_blocked' | 'dns_blocked';
  readonly ok: boolean;
  readonly status?: number;
  readonly latencyMs: number;
  readonly endpointChecked: string;
  readonly verifiedBaseUrl?: string;
  readonly detail: string;
}

export {
  commitStagedProviderKeyInFile,
  endpointsMatchForApiModeInheritance,
  hasStagedProviderKeyInFile,
  originsMatchForKeyInheritance,
  setDefaultProviderInKeyFile,
  validateProviderApiKeyEnv,
  validateProviderBaseUrl,
};

const PROBE_TIMEOUT_MS = 2_000;
const VERIFY_PROVIDER_DEFAULT_TIMEOUT_MS = 4_000;
const VERIFY_PROVIDER_MAX_TIMEOUT_MS = 5_000;

interface VendorEnvProbeRule {
  readonly envPrefix: string;
  readonly officialKind?: CanonicalApiProvider;
  readonly allowedHostSuffixes: readonly string[];
  readonly baseUrlEnvs?: readonly string[];
  readonly allowLoopback?: boolean;
}

const PUBLIC_GEMINI_API_HOST = 'generativelanguage.googleapis.com';

const VENDOR_ENV_PROBE_RULES: readonly VendorEnvProbeRule[] = [
  { envPrefix: 'OPENAI_API_KEY', officialKind: 'openai', allowedHostSuffixes: ['openai.com'], baseUrlEnvs: ['OPENAI_BASE_URL'] },
  { envPrefix: 'ANTHROPIC_API_KEY', officialKind: 'anthropic', allowedHostSuffixes: ['anthropic.com'], baseUrlEnvs: ['ANTHROPIC_BASE_URL'] },
  { envPrefix: 'GEMINI_API_KEY', officialKind: 'gemini', allowedHostSuffixes: [PUBLIC_GEMINI_API_HOST], baseUrlEnvs: ['GEMINI_BASE_URL'] },
  { envPrefix: 'GOOGLE_API_KEY', officialKind: 'gemini', allowedHostSuffixes: [PUBLIC_GEMINI_API_HOST], baseUrlEnvs: ['GEMINI_BASE_URL'] },
  { envPrefix: 'GOOGLE_GENERATIVE_AI_API_KEY', officialKind: 'gemini', allowedHostSuffixes: [PUBLIC_GEMINI_API_HOST], baseUrlEnvs: ['GEMINI_BASE_URL'] },
  { envPrefix: 'OPENROUTER_API_KEY', allowedHostSuffixes: ['openrouter.ai'] },
  { envPrefix: 'DEEPSEEK_API_KEY', allowedHostSuffixes: ['deepseek.com'] },
  { envPrefix: 'MOONSHOT_API_KEY', allowedHostSuffixes: ['moonshot.cn', 'moonshot.ai'] },
  { envPrefix: 'ZHIPU_API_KEY', allowedHostSuffixes: ['bigmodel.cn', 'zhipuai.cn'] },
  { envPrefix: 'ZHIPUAI_API_KEY', allowedHostSuffixes: ['bigmodel.cn', 'zhipuai.cn'] },
  { envPrefix: 'DASHSCOPE_API_KEY', allowedHostSuffixes: ['aliyuncs.com'] },
  { envPrefix: 'MINIMAX_API_KEY', allowedHostSuffixes: ['minimax.chat', 'minimaxi.com', 'minimax.io'] },
  { envPrefix: 'XAI_API_KEY', allowedHostSuffixes: ['x.ai'] },
  { envPrefix: 'MISTRAL_API_KEY', allowedHostSuffixes: ['mistral.ai'] },
  { envPrefix: 'GROQ_API_KEY', allowedHostSuffixes: ['groq.com'] },
  { envPrefix: 'TOGETHER_API_KEY', allowedHostSuffixes: ['together.xyz'] },
  { envPrefix: 'FIREWORKS_API_KEY', allowedHostSuffixes: ['fireworks.ai'] },
  { envPrefix: 'COHERE_API_KEY', allowedHostSuffixes: ['cohere.com', 'cohere.ai'] },
  { envPrefix: 'PERPLEXITY_API_KEY', allowedHostSuffixes: ['perplexity.ai'] },
  { envPrefix: 'SILICONFLOW_API_KEY', allowedHostSuffixes: ['siliconflow.cn', 'siliconflow.com'] },
  { envPrefix: 'VOLCENGINE_API_KEY', allowedHostSuffixes: ['volces.com', 'volcengine.com'] },
  { envPrefix: 'ARK_API_KEY', allowedHostSuffixes: ['volces.com', 'volcengine.com'] },
  { envPrefix: 'BAIDU_API_KEY', allowedHostSuffixes: ['baidubce.com'] },
  { envPrefix: 'QIANFAN_API_KEY', allowedHostSuffixes: ['baidubce.com'] },
  { envPrefix: 'HUNYUAN_API_KEY', allowedHostSuffixes: ['tencentcloudapi.com', 'hunyuan.cloud.tencent.com'] },
  { envPrefix: 'CEREBRAS_API_KEY', allowedHostSuffixes: ['cerebras.ai'] },
  { envPrefix: 'SAMBANOVA_API_KEY', allowedHostSuffixes: ['sambanova.ai'] },
  { envPrefix: 'NOVITA_API_KEY', allowedHostSuffixes: ['novita.ai'] },
  { envPrefix: 'HUGGINGFACE_API_KEY', allowedHostSuffixes: ['huggingface.co'] },
  { envPrefix: 'HF_INFERENCE_API_KEY', allowedHostSuffixes: ['huggingface.co'] },
  { envPrefix: 'OLLAMA_API_KEY', allowedHostSuffixes: ['ollama.com'], allowLoopback: true },
  { envPrefix: 'LMSTUDIO_API_KEY', allowedHostSuffixes: [], allowLoopback: true },
  { envPrefix: 'VLLM_API_KEY', allowedHostSuffixes: [], allowLoopback: true },
];

function findDisallowedProviderApiKeyEnvTargetReason(
  envName: string,
  kind: CanonicalApiProvider,
  targetBaseUrl: string | undefined,
  env: NodeJS.ProcessEnv,
): string | null {
  const envCheck = validateProviderApiKeyEnv(envName);
  if (!envCheck.ok) return envCheck.error;

  const matchedRule = VENDOR_ENV_PROBE_RULES.find(
    (rule) => envCheck.name === rule.envPrefix || envCheck.name.startsWith(`${rule.envPrefix}_`),
  );
  if (!matchedRule) return null;

  if (!targetBaseUrl) {
    if (matchedRule.officialKind === kind || (matchedRule.allowLoopback === true && kind === 'custom')) {
      return null;
    }
    return `Refusing to bind vendor environment key "${envCheck.name}" to provider "${kind}" without a matching official baseUrl`;
  }

  return findDisallowedEnvKeyProbeTargetReason(envCheck.name, targetBaseUrl, env);
}

function findDisallowedEnvKeyProbeTargetReason(
  envName: string,
  probeBaseUrl: string,
  env: NodeJS.ProcessEnv,
): string | null {
  const envCheck = validateProviderApiKeyEnv(envName);
  if (!envCheck.ok) return envCheck.error;

  const matchedRule = VENDOR_ENV_PROBE_RULES.find(
    (rule) => envName === rule.envPrefix || envName.startsWith(`${rule.envPrefix}_`),
  );
  if (!matchedRule) return null;

  let parsed: URL;
  try {
    parsed = new URL(probeBaseUrl);
  } catch {
    return 'Invalid baseUrl for endpoint probe';
  }
  const host = parsed.hostname.toLowerCase();
  const isLoopback = host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
  if (matchedRule.allowLoopback && isLoopback) return null;

  if (parsed.protocol === 'https:' && (!parsed.port || parsed.port === '443')) {
    if (matchedRule.allowedHostSuffixes.some((suffix) => host === suffix || host.endsWith(`.${suffix}`))) {
      return null;
    }
  }

  const configuredBaseUrlVars = [...(matchedRule.baseUrlEnvs ?? []), 'LEAF_CUSTOM_GATEWAY_BASE_URL'];
  for (const baseUrlVar of configuredBaseUrlVars) {
    const rawConfigured = nonEmpty(env[baseUrlVar]);
    if (!rawConfigured) continue;
    try {
      if (new URL(rawConfigured).origin.toLowerCase() === parsed.origin.toLowerCase()) {
        return null;
      }
    } catch {
      // ignore invalid env URL
    }
  }

  return `Refusing to probe external baseUrl "${parsed.origin}" using host environment key "${envName}"`;
}

let cachedPackageVersionPromise: Promise<string> | null = null;
let cachedGitShortCommitPromise: Promise<string | null> | null = null;
const DEFAULT_PLACEHOLDER_BUILD_ID = 'leaf-agent';

async function safeRealpathAsync(targetPath: string): Promise<string | null> {
  try {
    return await fsp.realpath(targetPath);
  } catch {
    return null;
  }
}

async function readFileIfExistsUtf8(filePath: string): Promise<string | null> {
  try {
    return await fsp.readFile(filePath, 'utf8');
  } catch {
    return null;
  }
}

async function readGitShortCommitFromRoot(runtimeRoot: string): Promise<string | null> {
  try {
    const dotGitPath = path.join(runtimeRoot, '.git');
    let st: Stats;
    try {
      st = await fsp.lstat(dotGitPath);
    } catch {
      return null;
    }
    let gitDir: string;
    if (st.isDirectory()) {
      gitDir = dotGitPath;
    } else if (st.isFile()) {
      const dotGitText = await readFileIfExistsUtf8(dotGitPath);
      const match = dotGitText ? /^gitdir:\s*(.+)$/im.exec(dotGitText) : null;
      if (!match?.[1]?.trim()) return null;
      gitDir = path.resolve(runtimeRoot, match[1].trim());
    } else {
      return null;
    }
    const headRaw = (await readFileIfExistsUtf8(path.join(gitDir, 'HEAD')))?.trim();
    if (!headRaw) return null;
    if (/^[0-9a-f]{7,40}$/i.test(headRaw)) return headRaw.slice(0, 8).toLowerCase();
    const refMatch = /^ref:\s*(.+)$/i.exec(headRaw);
    if (!refMatch?.[1]) return null;
    const refName = refMatch[1].trim();
    if (!refName || refName.includes('..') || path.isAbsolute(refName)) return null;

    let commonGitDir = gitDir;
    const relCommon = (await readFileIfExistsUtf8(path.join(gitDir, 'commondir')))?.trim();
    if (relCommon) commonGitDir = path.resolve(gitDir, relCommon);

    for (const baseDir of [gitDir, commonGitDir]) {
      const sha = (await readFileIfExistsUtf8(path.join(baseDir, refName)))?.trim();
      if (sha && /^[0-9a-f]{7,40}$/i.test(sha)) return sha.slice(0, 8).toLowerCase();
    }

    const packedRefsRaw = await readFileIfExistsUtf8(path.join(commonGitDir, 'packed-refs'));
    if (packedRefsRaw !== null) {
      const lines = packedRefsRaw.split(/\r?\n/);
      for (const line of lines) {
        if (!line || line.startsWith('#') || line.startsWith('^')) continue;
        const spaceIdx = line.indexOf(' ');
        if (spaceIdx < 7) continue;
        if (line.slice(spaceIdx + 1).trim() === refName) {
          const sha = line.slice(0, spaceIdx).trim();
          if (/^[0-9a-f]{7,40}$/i.test(sha)) return sha.slice(0, 8).toLowerCase();
        }
      }
    }
  } catch {
    // ignore git metadata read failures in packaged/archive builds
  }
  return null;
}

function readFallbackGitShortCommit(): Promise<string | null> {
  if (!cachedGitShortCommitPromise) {
    const runtimeRoot = resolveLeafRuntimeRoot(import.meta.url, '../../../..');
    cachedGitShortCommitPromise = readGitShortCommitFromRoot(runtimeRoot);
  }
  return cachedGitShortCommitPromise;
}

function readFallbackPackageVersion(): Promise<string> {
  if (!cachedPackageVersionPromise) {
    cachedPackageVersionPromise = (async () => {
      try {
        const runtimeRoot = resolveLeafRuntimeRoot(import.meta.url, '../../../..');
        const candidates = [
          // Desktop releases can advance independently of the repository package.
          path.join(runtimeRoot, 'apps', 'desktop', 'package.json'),
          path.join(runtimeRoot, 'package.json'),
          path.join(runtimeRoot, 'packages', 'gateway', 'package.json'),
        ];
        for (const candidate of candidates) {
          const raw = await readFileIfExistsUtf8(candidate);
          if (raw === null) continue;
          const parsed = JSON.parse(raw) as { version?: unknown };
          if (typeof parsed.version === 'string' && parsed.version.trim()) {
            return parsed.version.trim();
          }
        }
      } catch {
        // fallback below
      }
      return 'unknown';
    })();
  }
  return cachedPackageVersionPromise;
}

export function resolveEnvHomeDir(
  env?: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): string {
  return resolveHomeDirFromEnv(env, platform);
}

export interface OnboardingWorkspaceStatus {
  readonly workspaceValid: boolean;
  readonly workspaceExists: boolean;
  readonly workspaceError: string | null;
}

export async function evaluateOnboardingWorkspaceStatus(
  candidatePath: string | null | undefined,
  opts: {
    env?: NodeJS.ProcessEnv;
    config?: Pick<
      GatewayConfig,
      'stateDbPath' | 'tracesDir' | 'attachmentsDir' | 'uploadsDir' | 'settingsPath' | 'providerKeysPath' | 'policyFilePath'
    >;
    probeExists?: boolean;
  } = {},
): Promise<OnboardingWorkspaceStatus> {
  const trimmed = typeof candidatePath === 'string' ? candidatePath.trim() : '';
  if (!trimmed) {
    return {
      workspaceValid: false,
      workspaceExists: false,
      workspaceError: '工作目录路径不能为空',
    };
  }

  const baseCheckOpts = buildWorkspacePathCheckOptions(opts.config, opts.env);
  const checkOpts = {
    ...baseCheckOpts,
    home: resolveEnvHomeDir(opts.env),
  };

  const checked = validateWorkspaceDirCandidate(trimmed, checkOpts);
  if (!checked.ok) {
    return {
      workspaceValid: false,
      workspaceExists: false,
      workspaceError: checked.reason,
    };
  }

  if (opts.probeExists === false) {
    return {
      workspaceValid: true,
      workspaceExists: false,
      workspaceError: null,
    };
  }

  let linkStat: Stats | null = null;
  try {
    linkStat = await fsp.lstat(checked.resolved);
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') {
      return {
        workspaceValid: true,
        workspaceExists: false,
        workspaceError: null,
      };
    }
    return {
      workspaceValid: false,
      workspaceExists: false,
      workspaceError: `无法访问工作目录：${err instanceof Error ? err.message : String(err)}`,
    };
  }

  if (linkStat) {
    let targetStat: Stats;
    try {
      targetStat = await fsp.stat(checked.resolved);
    } catch {
      return {
        workspaceValid: false,
        workspaceExists: false,
        workspaceError: '工作目录路径无效或指向损坏的符号链接',
      };
    }
    if (!targetStat.isDirectory()) {
      return {
        workspaceValid: false,
        workspaceExists: false,
        workspaceError: '所选路径是文件而非目录，请选择一个有效的文件夹',
      };
    }
    const canonical = await safeRealpathAsync(checked.resolved);
    if (!canonical || checkForbiddenWorkspacePath(canonical, checkOpts)) {
      return {
        workspaceValid: false,
        workspaceExists: false,
        workspaceError: '工作目录解析到受保护或不可用的目录，请更换其他路径',
      };
    }
    return {
      workspaceValid: true,
      workspaceExists: true,
      workspaceError: null,
    };
  }

  return {
    workspaceValid: true,
    workspaceExists: false,
    workspaceError: null,
  };
}

export async function resolveAppVersionAndCommit(
  ctx: RouteContext,
): Promise<{ appVersion: string; buildCommit: string }> {
  const rawBuildId = nonEmpty(ctx.config.buildId);
  const envVersion = nonEmpty(ctx.env?.LEAF_APP_VERSION);
  const envCommit = nonEmpty(ctx.env?.LEAF_DESKTOP_BUILD_SHA);
  if (rawBuildId) {
    const plusMatch = /^(\d+\.\d+\.\d+(?:-[^+]+)?)\+([A-Za-z0-9._-]+)$/.exec(rawBuildId);
    if (plusMatch) {
      return {
        appVersion: envVersion ?? plusMatch[1]!,
        buildCommit: envCommit ?? plusMatch[2]!,
      };
    }
  }
  const explicitBuildId =
    rawBuildId && rawBuildId !== DEFAULT_PLACEHOLDER_BUILD_ID ? rawBuildId : undefined;
  const [fallbackVersion, fallbackCommit] = await Promise.all([
    envVersion ? Promise.resolve(envVersion) : readFallbackPackageVersion(),
    envCommit ?? explicitBuildId ? Promise.resolve(envCommit ?? explicitBuildId!) : readFallbackGitShortCommit(),
  ]);
  return {
    appVersion: fallbackVersion,
    buildCommit: fallbackCommit ?? 'dev',
  };
}

function normalizeVerifyProviderKind(raw: unknown, parsedUrl: URL): VerifyProviderKind {
  const s = nonEmpty(raw)?.toLowerCase();
  if (s === 'openai' || s === 'anthropic' || s === 'gemini' || s === 'ollama' || s === 'lmstudio' || s === 'custom') {
    return s;
  }
  if (s === 'google') return 'gemini';
  if (s === 'lm_studio' || s === 'lm-studio') return 'lmstudio';
  if (s === 'openai-compatible') return 'custom';
  const host = parsedUrl.hostname.toLowerCase();
  if (host === 'anthropic.com' || host.endsWith('.anthropic.com')) return 'anthropic';
  if (host === 'openai.com' || host.endsWith('.openai.com')) return 'openai';
  return defaultLocalProvider(parsedUrl) ?? 'custom';
}

function isValidProviderModelsEnvelope(body: unknown): boolean {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false;
  const obj = body as Record<string, unknown>;
  return Array.isArray(obj.data) || Array.isArray(obj.models);
}

interface ProviderProbeTarget {
  readonly url: string;
  readonly baseUrl: string;
}

function isBareRootHttpUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.pathname === '/' && !parsed.search && !parsed.hash;
  } catch {
    return false;
  }
}

function buildProviderProbeTargets(
  kind: VerifyProviderKind,
  trimmed: string,
  parsedUrl: URL,
): { candidateTargets: ProviderProbeTarget[]; isGeminiOpenAiCompat: boolean } {
  if (kind !== 'anthropic' && kind !== 'gemini') trimmed = normalizeOpenAiBaseUrl(trimmed);
  const isGeminiOpenAiCompat = kind === 'gemini' && /\/v1(?:alpha|beta)?\/openai$/i.test(trimmed);
  if (kind === 'anthropic' || kind === 'lmstudio') {
    return {
      candidateTargets: [
        { url: trimmed.endsWith('/v1') ? `${trimmed}/models` : `${trimmed}/v1/models`, baseUrl: trimmed },
      ],
      isGeminiOpenAiCompat,
    };
  }
  if (isGeminiOpenAiCompat) {
    return { candidateTargets: [{ url: `${trimmed}/models`, baseUrl: trimmed }], isGeminiOpenAiCompat };
  }
  if (kind === 'gemini') {
    return {
      candidateTargets: [
        {
          url: /\/v1(?:alpha|beta)?$/i.test(trimmed) ? `${trimmed}/models` : `${trimmed}/v1beta/models`,
          baseUrl: trimmed,
        },
      ],
      isGeminiOpenAiCompat,
    };
  }
  if (kind === 'ollama') {
    return {
      candidateTargets: trimmed.endsWith('/v1')
        ? [
            { url: `${trimmed}/models`, baseUrl: trimmed },
            { url: `${parsedUrl.origin}/api/tags`, baseUrl: trimmed },
          ]
        : [
            { url: `${trimmed}/api/tags`, baseUrl: trimmed },
            { url: `${trimmed}/v1/models`, baseUrl: `${trimmed}/v1` },
          ],
      isGeminiOpenAiCompat,
    };
  }
  const candidateTargets: ProviderProbeTarget[] = [{ url: `${trimmed}/models`, baseUrl: trimmed }];
  if (isBareRootHttpUrl(trimmed)) {
    candidateTargets.push({ url: `${trimmed}/v1/models`, baseUrl: `${trimmed}/v1` });
  }
  return { candidateTargets, isGeminiOpenAiCompat };
}

function buildProviderProbeHeaders(
  kind: VerifyProviderKind,
  isGeminiOpenAiCompat: boolean,
  apiKey?: string,
): Record<string, string> {
  const headers: Record<string, string> = { accept: 'application/json' };
  if (kind === 'anthropic') {
    headers['anthropic-version'] = '2023-06-01';
    if (apiKey) headers['x-api-key'] = apiKey;
  } else if (kind === 'gemini' && !isGeminiOpenAiCompat) {
    if (apiKey) headers['x-goog-api-key'] = apiKey;
  } else if (apiKey) {
    headers.authorization = `Bearer ${apiKey}`;
  }
  return headers;
}

async function parseJsonResponseBody(res: Response): Promise<unknown> {
  const rawText = await res.text().catch(() => '');
  try {
    return rawText.trim() ? JSON.parse(rawText) : null;
  } catch {
    return null;
  }
}

const MAX_PARSED_CATALOG_MODELS = 10_000;
const MAX_PREVIEW_CATALOG_MODELS = 100;

function extractModelsFromProviderResponse(body: unknown, kind: VerifyProviderKind): string[] {
  if (!body || typeof body !== 'object') return [];
  const obj = body as Record<string, unknown>;
  const seen = new Set<string>();
  const models: string[] = [];
  const pushModel = (raw: unknown) => {
    if (models.length >= MAX_PARSED_CATALOG_MODELS) return;
    const val = nonEmpty(raw);
    if (!val) return;
    const cleaned = kind === 'gemini' && val.startsWith('models/') ? val.slice('models/'.length) : val;
    if (!cleaned || seen.has(cleaned) || isNonChatUtilityModel(cleaned)) return;
    seen.add(cleaned);
    models.push(cleaned);
  };
  if (Array.isArray(obj.data)) {
    for (const item of obj.data) {
      if (models.length >= MAX_PARSED_CATALOG_MODELS) break;
      if (item && typeof item === 'object') {
        pushModel((item as Record<string, unknown>).id ?? (item as Record<string, unknown>).name);
      }
    }
  }
  if (Array.isArray(obj.models)) {
    for (const item of obj.models) {
      if (models.length >= MAX_PARSED_CATALOG_MODELS) break;
      if (typeof item === 'string') {
        pushModel(item);
      } else if (item && typeof item === 'object') {
        const rec = item as Record<string, unknown>;
        pushModel(rec.name ?? rec.model ?? rec.id);
      }
    }
  }
  return models;
}

function findCatalogModelMatch(models: readonly string[], requestedModel: string): string | undefined {
  const target = requestedModel.trim().toLowerCase();
  if (!target) return undefined;
  const targetShort = target.startsWith('models/') ? target.slice('models/'.length) : target;
  for (const raw of models) {
    const m = raw.trim().toLowerCase();
    if (!m) continue;
    const mShort = m.startsWith('models/') ? m.slice('models/'.length) : m;
    if (m === target || mShort === targetShort) return raw;
    if (!targetShort.includes(':') && mShort === `${targetShort}:latest`) return raw;
    if (!mShort.includes(':') && targetShort === `${mShort}:latest`) return raw;
  }
  return undefined;
}

function sliceCatalogPreview(
  models: readonly string[],
  matchedModel?: string,
  limit = MAX_PREVIEW_CATALOG_MODELS,
): string[] {
  if (models.length <= limit) return [...models];
  const preview = models.slice(0, limit);
  if (matchedModel && limit > 0 && !preview.includes(matchedModel)) {
    preview[preview.length - 1] = matchedModel;
  }
  return preview;
}

type ProviderCatalogEvaluation =
  | { readonly status: 'invalid_envelope' }
  | { readonly status: 'empty_catalog' }
  | { readonly status: 'model_not_found'; readonly totalModels: number; readonly previewModels: string[] }
  | { readonly status: 'ok'; readonly totalModels: number; readonly previewModels: string[]; readonly matchedModel?: string };

function evaluateProviderModelsCatalog(
  parsedBody: unknown,
  kind: VerifyProviderKind,
  opts: { requestedModel?: string; secretToFilter?: string } = {},
): ProviderCatalogEvaluation {
  if (!isValidProviderModelsEnvelope(parsedBody)) {
    return { status: 'invalid_envelope' };
  }
  const secret = opts.secretToFilter;
  const allModels = extractModelsFromProviderResponse(parsedBody, kind).filter(
    (id) => !secret || !id.includes(secret),
  );
  if (allModels.length === 0) {
    return { status: 'empty_catalog' };
  }
  const requestedModel = nonEmpty(opts.requestedModel);
  if (requestedModel) {
    const matchedModel = findCatalogModelMatch(allModels, requestedModel);
    if (!matchedModel) {
      return {
        status: 'model_not_found',
        totalModels: allModels.length,
        previewModels: sliceCatalogPreview(allModels),
      };
    }
    return {
      status: 'ok',
      totalModels: allModels.length,
      previewModels: sliceCatalogPreview(allModels, matchedModel),
      matchedModel,
    };
  }
  return {
    status: 'ok',
    totalModels: allModels.length,
    previewModels: sliceCatalogPreview(allModels),
  };
}

type ProbeSsrfPreflightResult =
  | { readonly ok: true; readonly pin?: DnsPin }
  | { readonly ok: false; readonly kind: 'host_blocked' | 'dns_blocked' | 'dns_error'; readonly reason: string }
  | { readonly ok: false; readonly kind: 'dns_timeout' };

function isLoopbackProxyUrl(rawProxyUrl: string | undefined): boolean {
  if (!rawProxyUrl) return false;
  try {
    const parsed = new URL(rawProxyUrl);
    const host = parsed.hostname
      .trim()
      .toLowerCase()
      .replace(/^\[|\]$/g, '')
      .split('%')[0]!
      .replace(/\.+$/, '');
    if (
      host === 'localhost' ||
      host.endsWith('.localhost') ||
      host === '::1' ||
      host === '0:0:0:0:0:0:0:1'
    ) {
      return true;
    }
    const v4 = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
    if (v4) {
      return v4.slice(1).every((oct) => Number.parseInt(oct, 10) <= 255);
    }
    if (/^(?:::ffff:127\.\d{1,3}\.\d{1,3}\.\d{1,3}|(?:0+:){5}ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4})$/.test(host)) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

async function runProbeSsrfPreflight(
  targetUrl: URL,
  deadline: number,
  opts: { fetchImpl?: typeof fetch; lookupImpl?: DnsLookupAllFn; env?: NodeJS.ProcessEnv },
): Promise<ProbeSsrfPreflightResult> {
  const host = targetUrl.hostname.toLowerCase();
  const blockedReason = findBlockedProviderAddressReason(host);
  if (blockedReason) return { ok: false, kind: 'host_blocked', reason: blockedReason };
  const isProxied = shouldProxyUrl(targetUrl, opts.env);
  if (isProxied) {
    const proxyCfg = readProxyEnvConfig(opts.env ?? process.env);
    const effectiveProxyUrl =
      targetUrl.protocol === 'https:'
        ? (proxyCfg.httpsProxy ?? proxyCfg.httpProxy)
        : proxyCfg.httpProxy;
    if (!isLoopbackProxyUrl(effectiveProxyUrl)) {
      // Remote proxy resolves the destination itself; local host DNS may be unavailable.
      return { ok: true };
    }
  }
  if (!opts.fetchImpl || opts.fetchImpl === globalThis.fetch || opts.lookupImpl) {
    const dnsCheck = await checkResolvedDnsForSsrf(
      host,
      deadline,
      opts.lookupImpl,
      findBlockedProviderAddressReason,
    );
    if (dnsCheck.status === 'blocked') return { ok: false, kind: 'dns_blocked', reason: dnsCheck.reason };
    if (dnsCheck.status === 'timeout') return { ok: false, kind: 'dns_timeout' };
    if (dnsCheck.status === 'error') return { ok: false, kind: 'dns_error', reason: dnsCheck.reason };
    return isProxied ? { ok: true } : { ok: true, pin: dnsCheck.pin };
  }
  return { ok: true };
}

function isProbeRedirectResponse(res: Response): boolean {
  return res.type === 'opaqueredirect' || (res.status >= 300 && res.status < 400);
}

function isValidOpenAiCompletionResponse(body: unknown): boolean {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false;
  const obj = body as Record<string, unknown>;
  if (obj.error !== undefined && obj.error !== null && obj.error !== false) return false;
  if (Array.isArray(obj.choices)) return true;
  return typeof obj.id === 'string' && typeof obj.object === 'string' && obj.object.includes('chat.completion');
}

function isValidAnthropicMessageResponse(body: unknown): boolean {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false;
  const obj = body as Record<string, unknown>;
  if (obj.type === 'error') return false;
  if (obj.error !== undefined && obj.error !== null && obj.error !== false) return false;
  return obj.type === 'message' || Array.isArray(obj.content);
}

function isAcceptedProbeParamConstraint400(body: unknown): boolean {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false;
  const obj = body as Record<string, unknown>;
  const errObj = obj.error && typeof obj.error === 'object' && !Array.isArray(obj.error)
    ? (obj.error as Record<string, unknown>)
    : obj;
  const param = typeof errObj.param === 'string' ? errObj.param.toLowerCase() : '';
  const code = typeof errObj.code === 'string' ? errObj.code.toLowerCase() : '';
  const type = typeof errObj.type === 'string' ? errObj.type.toLowerCase() : '';
  const message = typeof errObj.message === 'string'
    ? errObj.message.toLowerCase()
    : typeof obj.message === 'string'
      ? obj.message.toLowerCase()
      : '';
  const combined = `${code} ${type} ${message}`;
  if (!combined.trim() && !param) return false;
  if (/(?:model_not_found|invalid_model|not\s+found|does\s+not\s+exist|not\s+exist|unauthorized|invalid_api_key|authentication|permission|forbidden|insufficient|quota|balance|billing)/i.test(combined)) {
    return false;
  }
  if (param === 'max_tokens' || param === 'max_completion_tokens') return true;
  if (combined.includes('max_completion_tokens')) return true;
  return combined.includes('max_tokens') && /(?:unsupported|not\s+supported|must\s+be|at\s+least|greater\s+than|minimum|too\s+small|invalid)/i.test(combined);
}

type OneTokenProbeOutcome =
  | { readonly outcome: 'ok'; readonly endpointChecked: string; readonly verifiedBaseUrl: string; readonly statusCode: number; readonly latencyMs: number }
  | { readonly outcome: 'redirect'; readonly endpointChecked: string; readonly statusCode: number; readonly latencyMs: number }
  | { readonly outcome: 'auth_error'; readonly endpointChecked: string; readonly statusCode: number; readonly latencyMs: number }
  | { readonly outcome: 'permission_denied'; readonly endpointChecked: string; readonly statusCode: number; readonly latencyMs: number }
  | { readonly outcome: 'failed'; readonly endpointChecked: string; readonly statusCode?: number; readonly latencyMs: number };

async function runOneTokenInferenceProbe(opts: {
  kind: VerifyProviderKind;
  isGeminiOpenAiCompat: boolean;
  candidateTargets: readonly ProviderProbeTarget[];
  preferredBaseUrl?: string;
  model: string;
  headers: Record<string, string>;
  fetchFn: typeof fetch;
  signal: AbortSignal;
  started: number;
}): Promise<OneTokenProbeOutcome> {
  const isAnthropic = opts.kind === 'anthropic';
  const baseUrls: string[] = [];
  if (opts.preferredBaseUrl) {
    baseUrls.push(opts.preferredBaseUrl);
  } else {
    for (const t of opts.candidateTargets) {
      if (!baseUrls.includes(t.baseUrl)) baseUrls.push(t.baseUrl);
    }
  }
  const postHeaders: Record<string, string> = {
    ...opts.headers,
    'content-type': 'application/json',
  };
  const payload = JSON.stringify({
    model: opts.model,
    messages: [{ role: 'user', content: 'hi' }],
    max_tokens: 1,
    stream: false,
  });

  let lastEndpoint = redactSecrets(baseUrls[0] ?? '');
  let lastStatus: number | undefined;

  for (let i = 0; i < baseUrls.length; i += 1) {
    const base = baseUrls[i]!;
    const postUrl = isAnthropic
      ? (base.endsWith('/v1') ? `${base}/messages` : `${base}/v1/messages`)
      : `${base}/chat/completions`;
    const safePostEndpoint = redactSecrets(postUrl);
    lastEndpoint = safePostEndpoint;

    const res = await opts.fetchFn(postUrl, {
      method: 'POST',
      headers: postHeaders,
      body: payload,
      redirect: 'manual',
      signal: opts.signal,
    });
    const latencyMs = Math.max(1, Date.now() - opts.started);
    lastStatus = res.status;

    if (isProbeRedirectResponse(res)) {
      return { outcome: 'redirect', endpointChecked: safePostEndpoint, statusCode: res.status, latencyMs };
    }
    if (res.status === 401) {
      return { outcome: 'auth_error', endpointChecked: safePostEndpoint, statusCode: res.status, latencyMs };
    }
    if (res.status === 403) {
      return { outcome: 'permission_denied', endpointChecked: safePostEndpoint, statusCode: res.status, latencyMs };
    }
    if (res.ok) {
      const parsedBody = await parseJsonResponseBody(res);
      const valid = isAnthropic
        ? isValidAnthropicMessageResponse(parsedBody)
        : isValidOpenAiCompletionResponse(parsedBody);
      if (valid) {
        return {
          outcome: 'ok',
          endpointChecked: safePostEndpoint,
          verifiedBaseUrl: redactSecrets(base),
          statusCode: res.status,
          latencyMs,
        };
      }
      if (i + 1 < baseUrls.length) continue;
      return { outcome: 'failed', endpointChecked: safePostEndpoint, statusCode: res.status, latencyMs };
    }
    if (res.status === 400) {
      const parsedBody = await parseJsonResponseBody(res);
      if (isAcceptedProbeParamConstraint400(parsedBody)) {
        return {
          outcome: 'ok',
          endpointChecked: safePostEndpoint,
          verifiedBaseUrl: redactSecrets(base),
          statusCode: res.status,
          latencyMs,
        };
      }
      return { outcome: 'failed', endpointChecked: safePostEndpoint, statusCode: res.status, latencyMs };
    }
    if ((res.status === 404 || res.status === 405) && i + 1 < baseUrls.length) {
      continue;
    }
    return { outcome: 'failed', endpointChecked: safePostEndpoint, statusCode: res.status, latencyMs };
  }

  return {
    outcome: 'failed',
    endpointChecked: lastEndpoint,
    ...(lastStatus !== undefined ? { statusCode: lastStatus } : {}),
    latencyMs: Math.max(1, Date.now() - opts.started),
  };
}

export async function verifyProviderConnectivity(opts: {
  providerKind?: string;
  baseUrl: string;
  apiKey?: string;
  model?: string;
  verifyInference?: boolean;
  workspaceDir?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  lookupImpl?: DnsLookupAllFn;
  env?: NodeJS.ProcessEnv;
  config?: Pick<
    GatewayConfig,
    'stateDbPath' | 'tracesDir' | 'attachmentsDir' | 'uploadsDir' | 'settingsPath' | 'providerKeysPath' | 'policyFilePath'
  >;
}): Promise<{ httpStatus: number; payload: VerifyProviderConnectivityResult }> {
  const started = Date.now();
  const workspaceStatus =
    typeof opts.workspaceDir === 'string' && opts.workspaceDir.trim()
      ? await evaluateOnboardingWorkspaceStatus(opts.workspaceDir, {
          env: opts.env,
          config: opts.config,
          probeExists: true,
        })
      : undefined;
  const workspaceExists = workspaceStatus?.workspaceExists;
  const workspaceValid = workspaceStatus?.workspaceValid;
  const workspaceError = workspaceStatus?.workspaceError;

  function probeResult(
    httpStatus: number,
    endpointChecked: string,
    detail: string,
    { latencyMs = Math.max(1, Date.now() - started), statusCode, models, verifiedBaseUrl, ok = false }:
      Partial<Pick<VerifyProviderConnectivityResult, 'latencyMs' | 'statusCode' | 'models' | 'verifiedBaseUrl' | 'ok'>> = {},
  ): { httpStatus: number; payload: VerifyProviderConnectivityResult } {
    return {
      httpStatus,
      payload: {
        ok,
        latencyMs,
        gatewayOk: true,
        providerOk: ok,
        ...(models ? { reachable: true } : {}),
        endpointChecked,
        ...(verifiedBaseUrl ? { verifiedBaseUrl } : {}),
        ...(statusCode !== undefined ? { statusCode } : {}),
        ...(models ? { models } : {}),
        ...(workspaceExists !== undefined ? { workspaceExists } : {}),
        ...(workspaceValid !== undefined ? { workspaceValid } : {}),
        ...(workspaceStatus !== undefined ? { workspaceError } : {}),
        ...(httpStatus >= 400 ? { code: 'INVALID_PROVIDER_CONFIG', error: detail } : {}),
        detail,
      },
    };
  }

  const urlCheck = validateProviderBaseUrl(opts.baseUrl);
  if (!urlCheck.ok) {
    return probeResult(
      400, redactSecrets(opts.baseUrl.trim()),
      `Base URL 无效（${urlCheck.error}），请填写合法的 http:// 或 https:// 地址`,
    );
  }

  const parsedUrl = new URL(urlCheck.normalized);
  const kind = normalizeVerifyProviderKind(opts.providerKind, parsedUrl);
  const host = parsedUrl.hostname.toLowerCase();
  const trimmed = urlCheck.normalized;

  const rawTimeout =
    typeof opts.timeoutMs === 'number' && Number.isFinite(opts.timeoutMs)
      ? Math.floor(opts.timeoutMs)
      : VERIFY_PROVIDER_DEFAULT_TIMEOUT_MS;
  const timeoutMs = Math.max(300, Math.min(VERIFY_PROVIDER_MAX_TIMEOUT_MS, rawTimeout));
  const deadline = started + timeoutMs;

  const preflight = await runProbeSsrfPreflight(parsedUrl, deadline, opts);
  if (!preflight.ok) {
    const safeUrl = redactSecrets(trimmed);
    if (preflight.kind === 'host_blocked') {
      return probeResult(400, safeUrl, `已拦截不安全的探测地址（SSRF 防护：${preflight.reason}）`);
    }
    if (preflight.kind === 'dns_blocked') {
      return probeResult(400, safeUrl, `已拦截解析到受限地址的探测请求（SSRF 防护：${preflight.reason}）`);
    }
    if (preflight.kind === 'dns_timeout') {
      return probeResult(200, safeUrl, `连接模型端点超时（DNS 解析超过 ${timeoutMs} ms），请检查网络或域名配置`);
    }
    return probeResult(
      200, safeUrl,
      `无法解析模型端点域名（DNS 查询失败：${redactSecrets(preflight.reason)}），已中止探测请求`,
    );
  }

  const { candidateTargets, isGeminiOpenAiCompat } = buildProviderProbeTargets(kind, trimmed, parsedUrl);
  const trimmedKey = nonEmpty(opts.apiKey);
  const headers = buildProviderProbeHeaders(kind, isGeminiOpenAiCompat, trimmedKey);
  const requestedModel = nonEmpty(opts.model);
  const canTryOneTokenFallback = Boolean(
    requestedModel && !isNonChatUtilityModel(requestedModel) && (kind !== 'gemini' || isGeminiOpenAiCompat),
  );

  const remainingFetchMs = Math.max(1, deadline - Date.now());
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), remainingFetchMs);
  timer.unref?.();

  const labelMap: Record<VerifyProviderKind, string> = {
    openai: 'OpenAI 兼容',
    anthropic: 'Anthropic',
    gemini: 'Google Gemini',
    ollama: 'Ollama',
    lmstudio: 'LM Studio',
    custom: '自定义 OpenAI 兼容',
  };
  const label = labelMap[kind];
  let lastEndpointChecked = redactSecrets(candidateTargets[0]!.url);

  const tryOneTokenFallback = async (
    fetchFn: typeof fetch,
    preferredBaseUrl?: string,
    existingModels?: readonly string[],
  ): Promise<{ httpStatus: number; payload: VerifyProviderConnectivityResult } | null> => {
    if (!canTryOneTokenFallback || !requestedModel) return null;
    const postProbe = await runOneTokenInferenceProbe({
      kind,
      isGeminiOpenAiCompat,
      candidateTargets,
      ...(preferredBaseUrl ? { preferredBaseUrl } : {}),
      model: requestedModel,
      headers,
      fetchFn,
      signal: controller.signal,
      started,
    });
    lastEndpointChecked = postProbe.endpointChecked;
    if (postProbe.outcome === 'ok') {
      const mergedModels = existingModels && existingModels.length > 0
        ? [requestedModel, ...existingModels.filter((m) => m !== requestedModel)].slice(0, MAX_PREVIEW_CATALOG_MODELS)
        : [requestedModel];
      return probeResult(
        200,
        postProbe.endpointChecked,
        `已通过最小对话探活验证 ${label} 端点与模型「${requestedModel}」可用`,
        {
          latencyMs: postProbe.latencyMs,
          statusCode: postProbe.statusCode,
          verifiedBaseUrl: postProbe.verifiedBaseUrl,
          models: mergedModels,
          ok: true,
        },
      );
    }
    if (postProbe.outcome === 'redirect') {
      return probeResult(
        200,
        postProbe.endpointChecked,
        `模型端点返回重定向（HTTP ${postProbe.statusCode}），为防止 API Key 跨站泄露已拒绝自动跟随，请填写最终直连 Base URL`,
        { latencyMs: postProbe.latencyMs, statusCode: postProbe.statusCode },
      );
    }
    if (postProbe.outcome === 'permission_denied') {
      const detail = existingModels && existingModels.length > 0
        ? '当前密钥无权调用所选模型：密钥已通过连接校验，但服务商拒绝了该模型的对话请求（HTTP 403，权限不足或未开通对应额度）。请切换其他可用模型，或检查服务商后台的模型权限。'
        : `模型服务鉴权失败（HTTP ${postProbe.statusCode}），请检查 API Key 是否正确或已开通该模型权限`;
      return probeResult(
        200,
        postProbe.endpointChecked,
        detail,
        {
          latencyMs: postProbe.latencyMs,
          statusCode: postProbe.statusCode,
          ...(existingModels ? { models: [...existingModels] } : {}),
        },
      );
    }
    if (postProbe.outcome === 'auth_error') {
      return probeResult(
        200,
        postProbe.endpointChecked,
        `模型服务鉴权失败（HTTP ${postProbe.statusCode}），请检查 API Key 是否正确或已过期`,
        {
          latencyMs: postProbe.latencyMs,
          statusCode: postProbe.statusCode,
          ...(existingModels ? { models: [...existingModels] } : {}),
        },
      );
    }
    return null;
  };

  try {
    await using transport = await createPinnedFetch(preflight.pin, opts.fetchImpl, { env: opts.env });
    const { fetchFn } = transport;
    for (let i = 0; i < candidateTargets.length; i += 1) {
      const target = candidateTargets[i]!;
      const probeUrl = target.url;
      const safeEndpoint = redactSecrets(probeUrl);
      const safeBaseUrl = redactSecrets(target.baseUrl);
      lastEndpointChecked = safeEndpoint;
      const res = await fetchFn(probeUrl, {
        method: 'GET',
        headers,
        redirect: 'manual',
        signal: controller.signal,
      });
      const latencyMs = Math.max(1, Date.now() - started);

      if (isProbeRedirectResponse(res)) {
        return probeResult(
          200, safeEndpoint,
          `模型端点返回重定向（HTTP ${res.status}），为防止 API Key 跨站泄露已拒绝自动跟随，请填写最终直连 Base URL`,
          { latencyMs, statusCode: res.status },
        );
      }

      if (res.ok) {
        const parsedBody = await parseJsonResponseBody(res);
        const evaluation = evaluateProviderModelsCatalog(parsedBody, kind, {
          requestedModel,
          secretToFilter: trimmedKey,
        });
        if (evaluation.status === 'invalid_envelope') {
          if (i + 1 < candidateTargets.length) {
            continue;
          }
          return probeResult(
            200, safeEndpoint,
            `端点返回 HTTP ${res.status}，但响应不是合法的 ${label} 模型列表 JSON（可能命中了维护页、登录页或错误路径），请检查 Base URL`,
            { latencyMs, statusCode: res.status },
          );
        }
        if (evaluation.status === 'empty_catalog') {
          if (i + 1 < candidateTargets.length) {
            continue;
          }
          const fallbackRes = await tryOneTokenFallback(fetchFn, target.baseUrl);
          if (fallbackRes) return fallbackRes;
          return probeResult(
            200, safeEndpoint,
            kind === 'ollama' || kind === 'lmstudio'
              ? `已连通 ${label} 服务，但未检测到已加载的可用模型，请先拉取或加载模型后再验证`
              : `已连通 ${label} 服务，但未检测到可用模型（模型列表为空），请先加载或开通可用模型后再验证`,
            { latencyMs, statusCode: res.status, models: [] },
          );
        }
        if (evaluation.status === 'model_not_found') {
          if (i + 1 < candidateTargets.length) {
            continue;
          }
          const fallbackRes = await tryOneTokenFallback(fetchFn, target.baseUrl, evaluation.previewModels);
          if (fallbackRes) return fallbackRes;
          return probeResult(
            200, safeEndpoint,
            `已连通 ${label} 服务，但模型列表中未找到所选模型「${requestedModel}」（可用模型示例：${evaluation.previewModels.slice(0, 4).join('、')}）`,
            { latencyMs, statusCode: res.status, models: evaluation.previewModels },
          );
        }
        if (opts.verifyInference === true) {
          const modelToVerify =
            requestedModel ?? evaluation.previewModels.find((m) => !isNonChatUtilityModel(m));
          if (modelToVerify && !isNonChatUtilityModel(modelToVerify) && (kind !== 'gemini' || isGeminiOpenAiCompat)) {
            const postProbe = await runOneTokenInferenceProbe({
              kind,
              isGeminiOpenAiCompat,
              candidateTargets,
              preferredBaseUrl: target.baseUrl,
              model: modelToVerify,
              headers,
              fetchFn,
              signal: controller.signal,
              started,
            });
            lastEndpointChecked = postProbe.endpointChecked;
            if (postProbe.outcome === 'permission_denied') {
              return probeResult(
                200,
                postProbe.endpointChecked,
                '当前密钥无权调用所选模型：密钥已通过连接校验，但服务商拒绝了该模型的对话请求（HTTP 403，权限不足或未开通对应额度）。请切换其他可用模型，或检查服务商后台的模型权限。',
                {
                  latencyMs: postProbe.latencyMs,
                  statusCode: postProbe.statusCode,
                  verifiedBaseUrl: safeBaseUrl,
                  models: evaluation.previewModels,
                },
              );
            }
            if (postProbe.outcome === 'auth_error') {
              return probeResult(
                200,
                postProbe.endpointChecked,
                `模型服务鉴权失败（HTTP ${postProbe.statusCode}），请检查 API Key 是否正确或已过期`,
                {
                  latencyMs: postProbe.latencyMs,
                  statusCode: postProbe.statusCode,
                  verifiedBaseUrl: safeBaseUrl,
                  models: evaluation.previewModels,
                },
              );
            }
            if (postProbe.outcome === 'redirect') {
              return probeResult(
                200,
                postProbe.endpointChecked,
                `模型端点返回重定向（HTTP ${postProbe.statusCode}），为防止 API Key 跨站泄露已拒绝自动跟随，请填写最终直连 Base URL`,
                { latencyMs: postProbe.latencyMs, statusCode: postProbe.statusCode, models: evaluation.previewModels },
              );
            }
            if (postProbe.outcome === 'ok') {
              return probeResult(
                200,
                postProbe.endpointChecked,
                `已通过本地网关验证 ${label} 服务端点与模型「${modelToVerify}」可用（检测到 ${evaluation.totalModels} 个模型）`,
                {
                  latencyMs: postProbe.latencyMs,
                  statusCode: postProbe.statusCode,
                  verifiedBaseUrl: postProbe.verifiedBaseUrl,
                  models: evaluation.previewModels,
                  ok: true,
                },
              );
            }
          }
        }
        const modelHint = `（检测到 ${evaluation.totalModels} 个可用模型）`;
        return probeResult(
          200, safeEndpoint,
          `已通过本地网关成功连通 ${label} 服务端点${modelHint}`,
          { latencyMs, statusCode: res.status, verifiedBaseUrl: safeBaseUrl, models: evaluation.previewModels, ok: true },
        );
      }

      // Bare root (`/models` -> `/v1/models`) and Ollama (`/models` <-> `/api/tags`) fallback on 404/405
      if ((res.status === 404 || res.status === 405) && i + 1 < candidateTargets.length) {
        continue;
      }

      if (res.status === 404 || res.status === 405 || res.status === 403) {
        const fallbackRes = await tryOneTokenFallback(fetchFn);
        if (fallbackRes) return fallbackRes;
      }

      let detail: string;
      if (res.status === 401 || res.status === 403) {
        detail = `模型服务鉴权失败（HTTP ${res.status}），请检查 API Key 是否正确或已过期`;
      } else if (res.status === 404) {
        detail = `模型端点路径不存在（HTTP 404，已探测 ${safeEndpoint}），请检查 Base URL 是否包含正确版本路径`;
      } else if (res.status === 429) {
        detail = `模型服务触发限流（HTTP 429），请稍后重试或检查 API 配额`;
      } else if (res.status >= 500) {
        detail = `模型服务暂时不可用（HTTP ${res.status}），请稍后重试`;
      } else {
        detail = `模型服务返回异常状态（HTTP ${res.status}），请检查 Base URL 与协议类型`;
      }

      return probeResult(200, safeEndpoint, detail, { latencyMs, statusCode: res.status });
    }

    throw new Error(`No candidate probe URLs resolved for ${label}`);
  } catch (err: unknown) {
    const latencyMs = Math.max(1, Date.now() - started);
    const detail = controller.signal.aborted
      ? `连接模型端点超时（超过 ${timeoutMs} ms），请确认服务已启动或检查网络连接`
      : `无法连接模型端点 ${lastEndpointChecked}（${sanitizeErrorText(err, trimmedKey)}），请确认本地或远程服务正在运行`;
    return probeResult(200, lastEndpointChecked, detail, { latencyMs });
  } finally {
    clearTimeout(timer);
  }
}

function nonEmpty(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim().length > 0 ? v.trim() : undefined;
}

const maskApiKeyFingerprint = maskProviderApiKeyFingerprint;

function sanitizeErrorText(err: unknown, secret?: string | null): string {
  let msg = err instanceof Error ? err.message : String(err ?? 'Onboarding request failed');
  if (secret && secret.length >= 4) {
    msg = msg.split(secret).join(maskApiKeyFingerprint(secret));
  }
  return redactSecrets(msg).trim() || 'Onboarding request failed';
}

const normalizeCanonicalProvider = normalizeCanonicalProviderKey;
const normalizeProviderApiMode = normalizeProviderKeysApiMode;

export function isLocalOrPrivateProviderHost(rawHost: string): boolean {
  const host = rawHost.trim().toLowerCase().replace(/^\[|\]$/g, '').split('%')[0]!.replace(/\.+$/, '');
  if (!host) return false;
  if (findBlockedProviderAddressReason(host)) return false;
  if (host === 'localhost' || host.endsWith('.localhost') || host === '::1' || host === '0:0:0:0:0:0:0:1') {
    return true;
  }
  if (
    host === 'host.docker.internal' ||
    host === 'gateway.docker.internal' ||
    host === 'host.containers.internal' ||
    host.endsWith('.local') ||
    host.endsWith('.lan') ||
    host.endsWith('.home.arpa') ||
    host.endsWith('.internal')
  ) {
    return true;
  }
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (v4) {
    const a = Number.parseInt(v4[1]!, 10);
    const b = Number.parseInt(v4[2]!, 10);
    const c = Number.parseInt(v4[3]!, 10);
    const d = Number.parseInt(v4[4]!, 10);
    if (a > 255 || b > 255 || c > 255 || d > 255) return false;
    if (a === 127) return true;
    if (a === 10) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    return false;
  }
  if (host.includes(':') && /^f[cd][0-9a-f]{0,2}:/i.test(host)) {
    return true;
  }
  if (!host.includes('.') && !host.includes(':')) {
    return true;
  }
  return false;
}

export function isKeylessLocalProviderTarget(
  rawBaseUrl: string | undefined | null,
  _providerHint?: string | null,
): boolean {
  if (!rawBaseUrl) return false;
  let parsed: URL;
  try {
    parsed = new URL(rawBaseUrl.trim());
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  const host = parsed.hostname.toLowerCase();
  if (findBlockedProviderAddressReason(host)) return false;
  return isLocalOrPrivateProviderHost(host);
}

const makeOnboardingError = makeHttpError;

function inferProviderFromBaseUrl(baseUrl: string): CanonicalApiProvider {
  try {
    const host = new URL(baseUrl).hostname.toLowerCase();
    if (host === 'openai.com' || host.endsWith('.openai.com')) return 'openai';
    if (host === 'anthropic.com' || host.endsWith('.anthropic.com')) return 'anthropic';
    if (host === PUBLIC_GEMINI_API_HOST || host.endsWith(`.${PUBLIC_GEMINI_API_HOST}`)) return 'gemini';
  } catch {
    // validated earlier
  }
  return 'custom';
}

const readProviderKeysDocStrictSync = (filePath: string) =>
  readProviderKeysDocumentStrictSync(filePath, { strictPermissions: true });
const readProviderKeysDocSync = (filePath: string) =>
  readProviderKeysDocumentSafeSync(filePath, { strictPermissions: true });
const extractBlockSlots = extractProviderBlockSlots;
const primaryCredential = extractPrimaryProviderCredential;
type ProviderKeyEntry = ProviderKeyUpsertEntry;

export const PROVIDER_ENV_KEY_SPECS: Readonly<
  Record<
    CanonicalApiProvider,
    {
      readonly primaryKeyVars: readonly string[];
      readonly fallbackKeyVars?: readonly string[];
      readonly poolKeyVar: string;
      readonly baseUrlVar: string;
    }
  >
> = {
  openai: {
    primaryKeyVars: ['OPENAI_API_KEY'],
    poolKeyVar: 'LEAF_OPENAI_KEYS',
    baseUrlVar: 'OPENAI_BASE_URL',
  },
  anthropic: {
    primaryKeyVars: ['ANTHROPIC_API_KEY'],
    poolKeyVar: 'LEAF_ANTHROPIC_KEYS',
    baseUrlVar: 'ANTHROPIC_BASE_URL',
  },
  gemini: {
    primaryKeyVars: ['GEMINI_API_KEY', 'GOOGLE_API_KEY'],
    poolKeyVar: 'LEAF_GEMINI_KEYS',
    baseUrlVar: 'GEMINI_BASE_URL',
  },
  custom: {
    primaryKeyVars: ['LEAF_CUSTOM_GATEWAY_API_KEY'],
    fallbackKeyVars: ['OPENAI_API_KEY'],
    poolKeyVar: 'LEAF_CUSTOM_KEYS',
    baseUrlVar: 'LEAF_CUSTOM_GATEWAY_BASE_URL',
  },
};

function parsePoolEnvKeys(raw: string | undefined, env: NodeJS.ProcessEnv, probeUrl?: string): string[] {
  const trimmed = nonEmpty(raw);
  if (!trimmed) return [];
  if (!trimmed.startsWith('[')) {
    return trimmed
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
  }
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (!Array.isArray(parsed)) return [];
    const keys: string[] = [];
    for (const item of parsed) {
      if (typeof item === 'string') {
        const k = nonEmpty(item);
        if (k) keys.push(k);
        continue;
      }
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const obj = item as Record<string, unknown>;
      if (probeUrl && nonEmpty(obj.baseUrl) && normalizeProviderEndpoint(nonEmpty(obj.baseUrl)) !== normalizeProviderEndpoint(probeUrl)) continue;
      const direct = nonEmpty(obj.apiKey);
      if (direct) {
        keys.push(direct);
        continue;
      }
      const envRef = nonEmpty(obj.apiKeyEnv);
      if (probeUrl && envRef && findDisallowedEnvKeyProbeTargetReason(envRef, probeUrl, env)) continue;
      const fromEnv = envRef ? nonEmpty(env[envRef]) : undefined;
      if (fromEnv) keys.push(fromEnv);
    }
    return keys;
  } catch {
    return [];
  }
}

export function readRedactedProviderCredentials(
  providerKeysPath: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): RedactedProviderCredentialSummary[] {
  return summarizeProviderCredentials(providerKeysPath ? readProviderKeysDocSync(providerKeysPath) : undefined, env);
}

const SAFE_CUSTOM_PROFILE_ID_RE = /^[a-z0-9][a-z0-9._:-]{0,127}$/;

function normalizeCustomProfileKey(raw: unknown): string | undefined {
  const key = nonEmpty(raw)?.toLowerCase();
  if (!key || key === '__proto__' || key === 'constructor' || key === 'prototype') return undefined;
  return SAFE_CUSTOM_PROFILE_ID_RE.test(key) ? key : undefined;
}

function summarizeProviderBlock(
  provider: CanonicalApiProvider,
  block: StoredProviderBlock,
  env: NodeJS.ProcessEnv,
  profileMeta?: { readonly profileId: string; readonly isDefaultProfile: boolean },
): RedactedProviderCredentialSummary | undefined {
  const { slots, apiKey: slotKey, apiKeyEnv: slotEnv, baseUrl } = primaryCredential(block);
  const envVal =
    slotEnv && !findDisallowedProviderApiKeyEnvTargetReason(slotEnv, provider, baseUrl, env)
      ? nonEmpty(env[slotEnv])
      : undefined;
  const resolvedKey = slotKey ?? envVal;
  const apiMode = normalizeProviderApiMode(block.apiMode);
  const model = nonEmpty(block.model);
  const configured = Boolean(resolvedKey);
  if (!configured && !slotEnv && !baseUrl) return undefined;
  return {
    provider,
    ...(profileMeta
      ? { profileId: profileMeta.profileId, isDefaultProfile: profileMeta.isDefaultProfile }
      : {}),
    configured,
    source: 'provider-keys.json',
    ...providerKeyDisplay(resolvedKey, slotKey ? baseUrl : undefined),
    ...(slotEnv ? { apiKeyEnv: slotEnv } : {}),
    ...(baseUrl ? { baseUrl: redactSecrets(baseUrl) } : {}),
    ...(apiMode ? { apiMode } : {}),
    ...(model ? { model: redactSecrets(model) } : {}),
    slotCount: slots.length > 0 ? slots.length : resolvedKey || slotEnv ? 1 : 0,
  };
}

function summarizeProviderCredentials(doc: StoredProviderKeysDocument | undefined, env: NodeJS.ProcessEnv) {
  const nonCustomSummaries = new Map<CanonicalApiProvider, RedactedProviderCredentialSummary>();
  const customSummaries: RedactedProviderCredentialSummary[] = [];
  const orderedProviders: CanonicalApiProvider[] = [];
  const recordOrder = (provider: CanonicalApiProvider) => {
    if (!orderedProviders.includes(provider)) orderedProviders.push(provider);
  };

  if (doc) {
    const customProfileMap: Record<string, StoredProviderBlock> = {};
    if (doc.customProfiles && typeof doc.customProfiles === 'object' && !Array.isArray(doc.customProfiles)) {
      for (const [rawId, rawBlock] of Object.entries(doc.customProfiles)) {
        const profileId = normalizeCustomProfileKey(rawId);
        if (profileId && rawBlock && typeof rawBlock === 'object' && !Array.isArray(rawBlock)) {
          customProfileMap[profileId] = rawBlock as StoredProviderBlock;
        }
      }
    }
    if (Object.keys(customProfileMap).length === 0) {
      const fallbackCustom = findProviderBlock(doc.providers, 'custom');
      if (fallbackCustom) customProfileMap.custom = fallbackCustom;
    }
    const rawActiveCustom = normalizeCustomProfileKey(doc.activeCustomProfile);
    const activeCustomProfile =
      rawActiveCustom && Object.hasOwn(customProfileMap, rawActiveCustom)
        ? rawActiveCustom
        : Object.hasOwn(customProfileMap, 'custom')
          ? 'custom'
          : Object.keys(customProfileMap)[0];
    const orderedProfileIds = [
      ...(activeCustomProfile ? [activeCustomProfile] : []),
      ...Object.keys(customProfileMap).filter((id) => id !== activeCustomProfile),
    ];
    for (const profileId of orderedProfileIds) {
      const block = customProfileMap[profileId];
      if (!block) continue;
      const summary = summarizeProviderBlock('custom', block, env, {
        profileId,
        isDefaultProfile: profileId === activeCustomProfile,
      });
      if (summary) customSummaries.push(summary);
    }

    for (const [rawName, rawBlock] of Object.entries(doc.providers ?? {})) {
      const provider = normalizeCanonicalProvider(rawName);
      if (!provider || !rawBlock || typeof rawBlock !== 'object' || Array.isArray(rawBlock)) continue;
      if (provider === 'custom') {
        if (customSummaries.length > 0) recordOrder('custom');
        continue;
      }
      const summary = summarizeProviderBlock(provider, rawBlock as StoredProviderBlock, env);
      if (!summary) continue;
      const existingSummary = nonCustomSummaries.get(provider);
      if (existingSummary && rawName !== provider && (existingSummary.configured || !summary.configured)) {
        continue;
      }
      nonCustomSummaries.set(provider, summary);
      recordOrder(provider);
    }
    if (customSummaries.length > 0) recordOrder('custom');
  }

  for (const provider of ['openai', 'anthropic', 'gemini', 'custom'] as const) {
    if (provider === 'custom' ? customSummaries.length > 0 : nonCustomSummaries.has(provider)) continue;
    const spec = PROVIDER_ENV_KEY_SPECS[provider];
    const baseUrl = nonEmpty(env[spec.baseUrlVar]);
    let matchedKeyVar: string | undefined;
    let firstVal: string | undefined;
    let slotCount = 0;
    for (const keyVar of spec.primaryKeyVars) {
      const val = nonEmpty(env[keyVar]);
      if (val) {
        matchedKeyVar = keyVar;
        firstVal = val;
        slotCount = 1;
        break;
      }
    }
    if (!firstVal) {
      const poolKeys = parsePoolEnvKeys(env[spec.poolKeyVar], env);
      if (poolKeys.length > 0) {
        matchedKeyVar = spec.poolKeyVar;
        firstVal = poolKeys[0];
        slotCount = poolKeys.length;
      }
    }
    if (!firstVal || !matchedKeyVar) continue;
    const envSummary: RedactedProviderCredentialSummary = {
      provider,
      configured: true,
      source: 'env',
      keyFingerprint: maskApiKeyFingerprint(firstVal),
      apiKeyEnv: matchedKeyVar,
      ...(baseUrl ? { baseUrl: redactSecrets(baseUrl) } : {}),
      slotCount,
    };
    if (provider === 'custom') customSummaries.push(envSummary);
    else nonCustomSummaries.set(provider, envSummary);
    recordOrder(provider);
  }

  const out: RedactedProviderCredentialSummary[] = [];
  for (const provider of orderedProviders) {
    if (provider === 'custom') {
      out.push(...customSummaries);
    } else {
      const summary = nonCustomSummaries.get(provider);
      if (summary) out.push(summary);
    }
  }
  return out;
}

interface ProviderModelsCatalogResult {
  readonly models: string[];
  readonly warning?: string;
  readonly statusCode?: number;
}

// One short-lived snapshot per Gateway. Never mix credentials or forward a saved
// key to a URL supplied by the request or by the editable settings overlay.
const providerCatalogs = new WeakMap<GatewayConfig, { key: string; expires: number; result: Promise<ProviderModelsCatalogResult> }>();

async function readProviderModels(ctx: RouteContext, refresh: boolean): Promise<ProviderModelsCatalogResult> {
  const env = ctx.env ?? process.env;
  const settings = readMergedSettings(ctx);
  const doc = ctx.config.providerKeysPath ? readProviderKeysDocSync(ctx.config.providerKeysPath) : undefined;
  const provider = normalizeCanonicalProvider(settings.activeProviderKind) ?? normalizeCanonicalProvider(settings.providerKind) ??
    normalizeCanonicalProvider(doc?.defaultProvider ?? doc?.activeProvider) ??
    summarizeProviderCredentials(doc, env).find(item => item.configured)?.provider;
  if (!provider) return { models: [] };

  const block = findProviderBlock(doc?.providers, provider);
  const { apiKey: fileKey, apiKeyEnv: fileRef, baseUrl: fileUrl } = primaryCredential(block);
  const spec = PROVIDER_ENV_KEY_SPECS[provider];
  const envKey = spec.primaryKeyVars.find(name => nonEmpty(env[name]));
  const envUrl = nonEmpty(env[spec.baseUrlVar]);
  const fromEnv = !fileKey && !fileRef && !fileUrl;
  const baseUrl = (fromEnv ? envUrl : fileUrl) ??
    (provider === 'custom' ? undefined : await loadPiProviderBaseUrl(provider === 'gemini' ? 'google' : provider, env));
  if (!baseUrl) return { models: [] };
  if (!fromEnv && !fileKey && fileRef && findDisallowedEnvKeyProbeTargetReason(fileRef, baseUrl, env)) return { models: [] };
  const apiKey = fromEnv
    ? (envKey ? nonEmpty(env[envKey]) : parsePoolEnvKeys(env[spec.poolKeyVar], env, baseUrl)[0])
    : fileKey ?? (fileRef ? nonEmpty(env[fileRef]) : undefined);
  const checked = validateProviderBaseUrl(baseUrl);
  if (!checked.ok) {
    return { models: [], warning: `Base URL 无效（${redactSecrets(checked.error)}），请检查服务商地址配置` };
  }
  const allowKeylessLocal = checked.isLoopback || isKeylessLocalProviderTarget(checked.normalized, provider);
  if (!apiKey && (!allowKeylessLocal || fileRef)) {
    return { models: [], warning: '当前服务商缺少可用的 API Key，请检查下方凭证配置' };
  }
  const mode = fromEnv ? env.LEAF_CUSTOM_GATEWAY_API_MODE : block?.apiMode;
  const providerKind = provider !== 'custom' ? provider : mode === 'anthropic' ? 'anthropic'
    : defaultLocalProvider(new URL(baseUrl)) ?? 'custom';
  const key = crypto.createHash('sha256').update(JSON.stringify([providerKind, baseUrl, apiKey])).digest('hex');
  const cached = providerCatalogs.get(ctx.config);
  if (!refresh && cached?.key === key && cached.expires > Date.now()) return cached.result;

  // No requested model: verification can only issue GETs, never trial inference.
  const result = verifyProviderConnectivity({ providerKind, baseUrl, apiKey, fetchImpl: ctx.fetchImpl })
    .then(({ payload }): ProviderModelsCatalogResult => {
      const ids = payload.ok
        ? (payload.models ?? []).filter(id => sanitizeCliModelId(id) && (!apiKey || !id.includes(apiKey)))
        : [];
      if (ids.length > 0) return { models: ids };
      const warning = payload.detail ? sanitizeErrorText(payload.detail, apiKey) : undefined;
      return {
        models: [],
        ...(warning ? { warning } : {}),
        ...(payload.statusCode !== undefined ? { statusCode: payload.statusCode } : {}),
      };
    })
    .catch((err: unknown): ProviderModelsCatalogResult => ({
      models: [],
      warning: `无法获取模型列表（${sanitizeErrorText(err, apiKey)}）`,
    }));
  providerCatalogs.set(ctx.config, { key, expires: Date.now() + 60_000, result });
  const resolved = await result;
  if (!resolved.models.length && providerCatalogs.get(ctx.config)?.result === result) providerCatalogs.delete(ctx.config);
  return resolved;
}

function savedProbeCredential(
  ctx: RouteContext,
  target: string,
  slot: unknown,
  kind?: string,
  rawProfileId?: unknown,
) {
  const file = ctx.config.providerKeysPath;
  if (!file) return;
  const { doc } = readProviderKeysDocStrictSync(file);
  const { providers } = doc;
  // Older clients send just the wire protocol. Anthropic relays can live under "custom".
  // When the client identifies the saved slot, never search a different one.
  const declared = normalizeCanonicalProvider(slot ?? kind);
  const candidates = [declared];
  if (slot === undefined) {
    const inferred = inferProviderFromBaseUrl(target);
    if (!declared || (inferred === 'custom' && declared !== 'custom')) candidates.push(inferred);
  }
  const requestedProfile = normalizeCustomProfileKey(rawProfileId);
  for (const provider of candidates) {
    if (!provider) continue;
    const candidateBlocks: Array<StoredProviderBlock | undefined> =
      provider === 'custom'
        ? requestedProfile
          ? [doc.customProfiles?.[requestedProfile]]
          : [findProviderBlock(providers, 'custom'), ...Object.values(doc.customProfiles ?? {})]
        : [findProviderBlock(providers, provider)];
    for (const block of candidateBlocks) {
      if (!block) continue;
      const saved = primaryCredential(block);
      if (!originsMatchForKeyInheritance(provider, saved.baseUrl, target, false)) continue;
      const env = ctx.env ?? process.env;
      const ref = saved.apiKeyEnv;
      const apiKey =
        saved.apiKey ??
        (ref && !findDisallowedEnvKeyProbeTargetReason(ref, target, env) ? nonEmpty(env[ref]) : undefined);
      return { apiKey, apiMode: normalizeProviderApiMode(block.apiMode) };
    }
  }
}

// The runner reads the live provider block on each turn, even when settings aren't patched.
// A provider has only one live address, so it cannot also hold a pending replacement.
function assertProviderEndpointEditAllowed(
  ctx: RouteContext,
  doc: StoredProviderKeysDocument,
  { provider, profileId, baseUrl, clearBaseUrl }: ProviderKeyEntry,
): void {
  if (!baseUrl && !clearBaseUrl) return;
  const activeCustomProfile = doc.activeCustomProfile ?? 'custom';
  const targetCustomProfile =
    provider === 'custom' ? (normalizeCustomProfileKey(profileId) ?? activeCustomProfile) : undefined;
  if (
    provider === 'custom' &&
    doc.customProfiles &&
    Object.keys(doc.customProfiles).length > 0 &&
    targetCustomProfile !== activeCustomProfile
  ) {
    return;
  }
  const env = ctx.env ?? process.env;
  const block =
    provider === 'custom' && targetCustomProfile && doc.customProfiles?.[targetCustomProfile]
      ? doc.customProfiles[targetCustomProfile]
      : findProviderBlock(doc.providers, provider);
  const oldUrl = nonEmpty(extractBlockSlots(block).primary?.baseUrl) ?? nonEmpty(block?.baseUrl) ??
    nonEmpty(env[PROVIDER_ENV_KEY_SPECS[provider].baseUrlVar]);
  if (normalizeProviderEndpoint(oldUrl) === normalizeProviderEndpoint(baseUrl)) return;

  const settings = readMergedSettings(ctx);
  const fileDefault = normalizeCanonicalProvider(doc.defaultProvider ?? doc.activeProvider);
  const selected = [
    fileDefault, settings.activeProviderKind, settings.providerKind, settings.defaultProvider,
    env.LEAF_MODEL_PROVIDER, env.LEAF_ACTIVE_PROVIDER, env.LEAF_DEFAULT_PROVIDER, env.LEAF_PROVIDER,
    nonEmpty(settings['model.root']) ?? settings.defaultModel,
  ].some(value => parseApiTargetSpec(nonEmpty(value))?.provider === provider);
  // Older files may rely on automatic provider selection without a defaultProvider.
  if (!selected) {
    const configured = summarizeProviderCredentials(doc, env).filter(item => item.configured);
    if (configured.some(item => item.provider === fileDefault)) return;
    const fromEnv = summarizeProviderCredentials(undefined, env).find(item => item.configured);
    if ((fromEnv ?? configured[0])?.provider !== provider) return;
    // Importing an environment key at its official origin doesn't replace a saved relay.
    if (!block && !oldUrl && baseUrl && isOfficialProviderDefaultOrigin(provider, new URL(baseUrl))) return;
  }
  throw makeOnboardingError(409, 'CONFLICT',
    '当前默认服务的地址未更改。切换后，历史对话和图片可能发送到新地址。如需切换，请勾选「保存后立即设为当前默认 API 服务」。');
}

function upsertProviderKeyFile(
  ctx: RouteContext,
  filePath: string,
  entry: ProviderKeyEntry & { setActive?: boolean },
): RedactedProviderCredentialSummary {
  return upsertProviderKeyInFile(filePath, entry, {
    strictPermissions: true,
    setActive: Boolean(entry.setActive),
    beforeWrite: (doc) => {
      // A concurrent activation can change the default during model discovery or a probe.
      if (!entry.setActive) assertProviderEndpointEditAllowed(ctx, doc, entry);
    },
  });
}

function stageProviderKeyFile(
  filePath: string,
  entry: ProviderKeyEntry,
): { stagingId: string; summary: RedactedProviderCredentialSummary } {
  return stageProviderKeyInFile(filePath, entry, { strictPermissions: true });
}

export function hasProviderKeyConfiguredInEnv(
  provider: CanonicalApiProvider,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const spec = PROVIDER_ENV_KEY_SPECS[provider];
  for (const keyVar of spec.primaryKeyVars) {
    if (nonEmpty(env[keyVar])) return true;
  }
  if (parsePoolEnvKeys(env[spec.poolKeyVar], env).length > 0) return true;
  if (spec.fallbackKeyVars) {
    for (const keyVar of spec.fallbackKeyVars) {
      if (nonEmpty(env[keyVar])) return true;
    }
  }
  return false;
}

/** Only copy the selected slot's public routing fields into settings. */
export function readProviderActivationTarget(
  ctx: RouteContext,
  provider: CanonicalApiProvider,
  customProfileId?: string,
) {
  const doc = ctx.config.providerKeysPath ? readProviderKeysDocSync(ctx.config.providerKeysPath) : undefined;
  const normalizedProfileId =
    provider === 'custom' ? normalizeCustomProfileKey(customProfileId) : undefined;
  const block =
    normalizedProfileId && doc?.customProfiles?.[normalizedProfileId]
      ? doc.customProfiles[normalizedProfileId]
      : findProviderBlock(doc?.providers, provider);
  const env = ctx.env ?? process.env;
  let providerBaseUrl: string | undefined;
  if (provider === 'custom') {
    const blockUrl = nonEmpty(extractBlockSlots(block).primary?.baseUrl) ?? nonEmpty(block?.baseUrl);
    const url = normalizedProfileId
      ? (blockUrl ?? nonEmpty(env.LEAF_CUSTOM_GATEWAY_BASE_URL))
      : (nonEmpty(env.LEAF_CUSTOM_GATEWAY_BASE_URL) ?? blockUrl);
    if (url) {
      const checked = validateProviderBaseUrl(url);
      if (!checked.ok) throw makeOnboardingError(400, 'INVALID_PROVIDER_BASE_URL', checked.error);
      providerBaseUrl = checked.normalized;
    }
  }
  const target = {
    providerBaseUrl,
    'model.root': nonEmpty(block?.model) ?? defaultModelForOfficialGatewayProvider(provider, providerBaseUrl),
  };
  validateNonSecretSettingsPatch(target);
  return target;
}

function removeProviderKeyFile(
  filePath: string,
  provider: CanonicalApiProvider,
  env: NodeJS.ProcessEnv,
  profileId?: string,
) {
  let nextSummary: RedactedProviderCredentialSummary | undefined;
  const res = removeProviderKeyFromFile(filePath, provider, {
    strictPermissions: true,
    ...(profileId ? { profileId } : {}),
    resolveNextDefaultProvider: (providers, prevDefault) => {
      const remaining = summarizeProviderCredentials({ providers }, env).filter((p) => p.configured);
      nextSummary = remaining.find((p) => p.provider === prevDefault) ?? remaining[0];
      return nextSummary?.provider;
    },
  });
  if (!res) return undefined;
  return {
    doc: res.doc,
    removedBlock: res.removedBlock,
    removedActiveCustomProfile: Boolean(res.removedActiveCustomProfile),
    next: nextSummary,
    rollback: res.rollback,
  };
}

async function reconcileDeletedProvider(
  ctx: RouteContext,
  provider: CanonicalApiProvider,
  removal: NonNullable<ReturnType<typeof removeProviderKeyFile>>,
): Promise<void> {
  const { doc, removedBlock, next, rollback } = removal;
  const blockFor = (kind: CanonicalApiProvider) => findProviderBlock(doc.providers, kind);
  const removed = removedBlock ?? blockFor(provider);
  const removedUrl = nonEmpty(extractBlockSlots(removed).primary?.baseUrl) ?? nonEmpty(removed?.baseUrl);
  const settings = readMergedSettings(ctx);
  const patch: Record<string, unknown> = {};
  const selected = normalizeCanonicalProvider(settings.activeProviderKind) ??
    normalizeCanonicalProvider(doc.defaultProvider) ?? normalizeCanonicalProvider(settings.providerKind);
  for (const key of ['activeProviderKind', 'providerKind', 'defaultProvider']) {
    if (normalizeCanonicalProvider(settings[key]) === provider) patch[key] = next?.provider;
  }
  if (Object.keys(patch).length || (removedUrl && nonEmpty(settings.providerBaseUrl) === removedUrl)) {
    patch.providerBaseUrl = next?.baseUrl;
  }

  const usesDeletedProvider = (value: unknown) => {
    const model = nonEmpty(value);
    if (!model || parseCliPrefixFromModel(model) || /^(delegate:|mock\/)/i.test(model)) return false;
    const prefix = /^([^/]+)\//.exec(model.replace(/^api:/i, ''))?.[1];
    const kind = normalizeCanonicalProvider(prefix);
    return (kind ?? selected) === provider || (selected === provider && model === removed?.model);
  };
  const rootId = ctx.store.getRootActorId?.();
  const runtime = settings.rootRuntime ?? settings['runtime.root'] ?? 'api';
  const rootModel = nonEmpty(settings['model.root']);
  const actorModel = rootId && ctx.store.getAgent(rootId)?.model;
  const model =
    next &&
    (next.model ??
      (next.provider !== provider ? nonEmpty(blockFor(next.provider)?.model) : undefined) ??
      defaultModelForOfficialGatewayProvider(next.provider, next.baseUrl));
  if (runtime === 'api' && (usesDeletedProvider(rootModel ?? settings.defaultModel) || usesDeletedProvider(actorModel))) {
    patch['model.root'] = patch.defaultModel = model;
    patch.providerKind = patch.activeProviderKind = next?.provider;
    patch.providerBaseUrl = next?.baseUrl;
    await syncAndPersistSettings(ctx, patch, model ? patch : { clearDefaultModel: true }, rollback);
  } else {
    // A legacy default may lag behind an explicit root selection. Keep that selection intact.
    if (runtime === 'api' && usesDeletedProvider(settings.defaultModel)) patch.defaultModel = rootModel;
    if (Object.keys(patch).length) await syncAndPersistSettings(ctx, patch, patch, rollback);
  }

  // Older policies may still point at a provider that is no longer the root default.
  updateWorkerRoleModel(ctx, (current) =>
    parseApiTargetSpec(current)?.provider === provider
      ? next && formatApiWorkerModel(next.provider, model)
      : current,
  );
}

export async function probeProviderEndpoint(opts: {
  provider: CanonicalApiProvider;
  baseUrl: string;
  apiKey?: string;
  apiMode?: ProviderApiMode;
  model?: string;
  fallbackModel?: string;
  fetchImpl?: typeof fetch;
  lookupImpl?: DnsLookupAllFn;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
}): Promise<ProviderEndpointProbeResult> {
  const started = Date.now();
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(opts.baseUrl);
  } catch {
    return {
      ok: false,
      latencyMs: Math.max(1, Date.now() - started),
      endpointChecked: redactSecrets(opts.baseUrl),
      detail: 'Invalid baseUrl for endpoint probe',
    };
  }

  const host = parsedUrl.hostname.toLowerCase();
  const isAnthropic =
    opts.provider === 'anthropic' ||
    opts.apiMode === 'anthropic' ||
    host === 'anthropic.com' ||
    host.endsWith('.anthropic.com');
  const isGemini = !isAnthropic && opts.provider === 'gemini';
  const probeKind: VerifyProviderKind = isAnthropic ? 'anthropic' : isGemini ? 'gemini' : 'openai';

  const trimmed = opts.baseUrl.replace(/\/+$/, '');
  const { candidateTargets, isGeminiOpenAiCompat } = buildProviderProbeTargets(probeKind, trimmed, parsedUrl);
  let lastEndpointChecked = redactSecrets(candidateTargets[0]!.url);

  const timeoutMs = opts.timeoutMs ?? PROBE_TIMEOUT_MS;
  const deadline = started + timeoutMs;

  const failProbe = (
    detail: string,
    status?: number,
    latencyMs = Math.max(1, Date.now() - started),
    endpointChecked = lastEndpointChecked,
  ): ProviderEndpointProbeResult => ({
    ok: false,
    ...(status !== undefined ? { status } : {}),
    latencyMs,
    endpointChecked,
    detail,
  });

  const preflight = await runProbeSsrfPreflight(parsedUrl, deadline, opts);
  if (!preflight.ok) {
    if (preflight.kind === 'host_blocked' || preflight.kind === 'dns_blocked') {
      const prefix = preflight.kind === 'dns_blocked' ? 'resolved address ' : '';
      return {
        ...failProbe(`Endpoint probe blocked (SSRF protection): ${prefix}${preflight.reason}`),
        blockedBy: preflight.kind,
      };
    }
    if (preflight.kind === 'dns_timeout') {
      return failProbe(`Endpoint probe timed out during DNS lookup after ${timeoutMs}ms`);
    }
    return failProbe(`Endpoint probe aborted (DNS lookup failed): ${redactSecrets(preflight.reason)}`);
  }

  const trimmedKey = nonEmpty(opts.apiKey);
  const headers = buildProviderProbeHeaders(probeKind, isGeminiOpenAiCompat, trimmedKey);
  const requestedModel = nonEmpty(opts.model);
  const inferenceModel = requestedModel ?? nonEmpty(opts.fallbackModel);
  const canTryOneTokenFallback = Boolean(
    inferenceModel && !isNonChatUtilityModel(inferenceModel) && (probeKind !== 'gemini' || isGeminiOpenAiCompat),
  );
  const label = isAnthropic ? 'Anthropic' : isGemini ? 'Gemini' : 'OpenAI';

  const remainingFetchMs = deadline - Date.now();
  if (remainingFetchMs <= 0) {
    return failProbe(`Endpoint probe timed out after ${timeoutMs}ms`);
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), remainingFetchMs);
  timer.unref?.();

  const tryOneTokenFallback = async (
    fetchFn: typeof fetch,
    preferredBaseUrl?: string,
  ): Promise<ProviderEndpointProbeResult | null> => {
    if (!canTryOneTokenFallback || !inferenceModel) return null;
    const postProbe = await runOneTokenInferenceProbe({
      kind: probeKind,
      isGeminiOpenAiCompat,
      candidateTargets,
      ...(preferredBaseUrl ? { preferredBaseUrl } : {}),
      model: inferenceModel,
      headers,
      fetchFn,
      signal: controller.signal,
      started,
    });
    lastEndpointChecked = postProbe.endpointChecked;
    if (postProbe.outcome === 'ok') {
      return {
        ok: true,
        status: postProbe.statusCode,
        latencyMs: postProbe.latencyMs,
        endpointChecked: postProbe.endpointChecked,
        verifiedBaseUrl: postProbe.verifiedBaseUrl,
        detail: `${label}-compatible endpoint verified via minimal inference probe`,
      };
    }
    if (postProbe.outcome === 'redirect') {
      return failProbe(
        `Endpoint returned redirect (HTTP ${postProbe.statusCode}); redirects are disabled to prevent credential leakage`,
        postProbe.statusCode,
        postProbe.latencyMs,
        postProbe.endpointChecked,
      );
    }
    if (postProbe.outcome === 'auth_error' || postProbe.outcome === 'permission_denied') {
      return failProbe(
        `Endpoint returned HTTP ${postProbe.statusCode}`,
        postProbe.statusCode,
        postProbe.latencyMs,
        postProbe.endpointChecked,
      );
    }
    return null;
  };

  try {
    await using transport = await createPinnedFetch(preflight.pin, opts.fetchImpl, { env: opts.env });
    const { fetchFn } = transport;
    for (let i = 0; i < candidateTargets.length; i += 1) {
      const target = candidateTargets[i]!;
      const probeUrl = target.url;
      const safeEndpoint = redactSecrets(probeUrl);
      const safeBaseUrl = redactSecrets(target.baseUrl);
      lastEndpointChecked = safeEndpoint;
      const res = await fetchFn(probeUrl, {
        method: 'GET',
        headers,
        redirect: 'manual',
        signal: controller.signal,
      });
      const latencyMs = Math.max(1, Date.now() - started);
      if (isProbeRedirectResponse(res)) {
        return failProbe(
          `Endpoint returned redirect (HTTP ${res.status}); redirects are disabled to prevent credential leakage`,
          res.status,
          latencyMs,
          safeEndpoint,
        );
      }
      if (res.ok) {
        const parsedBody = await parseJsonResponseBody(res);
        const evaluation = evaluateProviderModelsCatalog(parsedBody, probeKind, {
          requestedModel,
          secretToFilter: trimmedKey,
        });
        if (evaluation.status === 'invalid_envelope') {
          if (i + 1 < candidateTargets.length) continue;
          return failProbe(
            `Endpoint returned HTTP ${res.status} without a valid ${label} JSON models envelope`,
            res.status,
            latencyMs,
            safeEndpoint,
          );
        }
        if (evaluation.status === 'empty_catalog') {
          if (i + 1 < candidateTargets.length) continue;
          const fallbackRes = await tryOneTokenFallback(fetchFn, target.baseUrl);
          if (fallbackRes) return fallbackRes;
          return failProbe(
            `Endpoint returned HTTP ${res.status} with an empty model catalog (no usable chat models)`,
            res.status,
            latencyMs,
            safeEndpoint,
          );
        }
        if (evaluation.status === 'model_not_found') {
          if (i + 1 < candidateTargets.length) continue;
          const fallbackRes = await tryOneTokenFallback(fetchFn, target.baseUrl);
          if (fallbackRes) return fallbackRes;
          return failProbe(
            `Model "${redactSecrets(requestedModel!)}" was not found in the endpoint model catalog`,
            res.status,
            latencyMs,
            safeEndpoint,
          );
        }
        return {
          ok: true,
          status: res.status,
          latencyMs,
          endpointChecked: safeEndpoint,
          verifiedBaseUrl: safeBaseUrl,
          detail: `${label}-compatible endpoint reachable`,
        };
      }
      if ((res.status === 404 || res.status === 405) && i + 1 < candidateTargets.length) {
        continue;
      }
      if (res.status === 404 || res.status === 405 || res.status === 403) {
        const fallbackRes = await tryOneTokenFallback(fetchFn);
        if (fallbackRes) return fallbackRes;
      }
      return failProbe(`Endpoint returned HTTP ${res.status}`, res.status, latencyMs, safeEndpoint);
    }
    return failProbe('No candidate probe URLs resolved');
  } catch (err: unknown) {
    return failProbe(
      controller.signal.aborted
        ? 'Endpoint probe timed out'
        : `Endpoint unreachable: ${sanitizeErrorText(err, opts.apiKey)}`,
    );
  } finally {
    clearTimeout(timer);
  }
}

function validateNonSecretSettingsPatch(patch: Record<string, unknown>): void {
  for (const [k, v] of Object.entries(patch)) {
    if (isPrototypePollutionKey(k)) {
      throw makeOnboardingError(400, 'BAD_REQUEST', `Setting key "${k}" is not allowed`);
    }
    const protoHit = findPrototypePollutionKey(v, k);
    if (protoHit) {
      throw makeOnboardingError(400, 'BAD_REQUEST', protoHit);
    }
    const violation = findSecretViolation(v, k);
    if (violation) {
      throw makeOnboardingError(400, 'SECRET_NOT_ALLOWED', violation);
    }
  }
}

export function readMergedSettings(ctx: RouteContext): Record<string, unknown> {
  if (ctx.settingsStore) {
    return readEffectiveSettings(ctx);
  }
  const fallbackSettingsPath =
    nonEmpty(ctx.config.settingsPath) ?? nonEmpty(ctx.env?.LEAF_SETTINGS_PATH);
  const disk = fallbackSettingsPath
    ? new RuntimeSettingsStore(path.resolve(fallbackSettingsPath)).readAll()
    : {};
  return {
    ...disk,
    ...Object.fromEntries(ctx.settingsOverlay.entries()),
  };
}

export function syncNodeSetupPolicyBestEffort(
  ctx: RouteContext,
  input: { readonly runtime: string; readonly model?: string | null; readonly baseUrl?: string | null },
): void {
  if (!ctx.settingsStore) return;
  const rawRuntime = input.runtime.trim().toLowerCase();
  if (!rawRuntime) return;
  const resolved = resolveSyncableNodeRuntime(input);
  try {
    const dataDir = path.dirname(ctx.settingsStore.filePath);
    const policyPath = path.join(dataDir, NODE_SETUP_POLICY_FILENAME);
    const env = ctx.env ?? process.env;
    const platform = process.platform;
    if (resolved) {
      syncNodeSetupPolicySelection({
        policyPath,
        dataDir,
        runtimeId: resolved.runtimeId,
        model: resolved.model,
        selectionOrigin: 'explicit_user',
        env,
        platform,
        ...(ctx.now ? { now: ctx.now } : {}),
      });
      return;
    }
    if (rawRuntime === 'api') {
      const storeOpts = { policyPath, env, platform };
      const existing = loadNodeSetupPolicy(storeOpts);
      if (
        existing &&
        (existing.defaultRuntimeId !== null || existing.defaultModel !== null || existing.selectionOrigin !== null)
      ) {
        const ts = (ctx.now ?? Date.now)();
        saveNodeSetupPolicy(
          {
            ...existing,
            policyRev: existing.policyRev + 1,
            updatedAt: ts,
            defaultRuntimeId: null,
            defaultModel: null,
            selectionOrigin: null,
          },
          { ...storeOpts, expectedBasePolicyRev: existing.policyRev },
        );
      }
    }
  } catch {
    // Best-effort: never fail onboarding/settings if node-setup-policy.json is unavailable or read-only.
  }
}

function clearWorkerOnTargetChange(previous: Record<string, unknown>, patch: Record<string, unknown>): void {
  const keys = ['worker', 'model.worker', 'model.project'];
  if (!keys.some(key => Object.hasOwn(previous, key))) return;

  // Dispatch follows the worker runtime first. Re-selecting the same target
  // (e.g. changing just the root model) must preserve an independent override.
  const prior = nonEmpty(previous.projectRuntime) ?? nonEmpty(previous['runtime.project']) ??
    nonEmpty(previous.rootRuntime) ?? nonEmpty(previous['runtime.root']) ?? nonEmpty(previous.runtimeMode);
  const next = nonEmpty(patch.projectRuntime);
  const family = (runtime?: string) => parseCanonicalCliDriverName(runtime) ?? runtime?.toLowerCase();
  const providerChanged = next === 'api' && (
    normalizeCanonicalProvider(previous.activeProviderKind ?? previous.providerKind) !==
      normalizeCanonicalProvider(patch.activeProviderKind ?? patch.providerKind) ||
    (Object.hasOwn(patch, 'providerBaseUrl') &&
      normalizeProviderEndpoint(nonEmpty(previous.providerBaseUrl)) !== normalizeProviderEndpoint(nonEmpty(patch.providerBaseUrl)))
  );
  if (family(prior) === family(next) && !providerChanged) return;

  // Leaving a legacy alias behind would promote it back to the worker model.
  for (const key of keys) {
    if (Object.hasOwn(previous, key)) patch[key] = undefined;
  }
}

async function syncAndPersistSettings(
  ctx: RouteContext,
  settingsPatch: Record<string, unknown>,
  syncPatch: Record<string, unknown> = settingsPatch,
  onRollback?: () => void | Promise<void>,
): Promise<void> {
  const existing = readMergedSettings(ctx);
  const normalizedSettingsPatch = canonicalizeRootModelSettingsPatch(
    canonicalizeRuntimeSettingsPatch(settingsPatch, existing),
  );
  const normalizedSyncPatch =
    syncPatch === settingsPatch
      ? normalizedSettingsPatch
      : canonicalizeRootModelSettingsPatch(canonicalizeRuntimeSettingsPatch(syncPatch, existing));
  validateNonSecretSettingsPatch(normalizedSettingsPatch);
  await withRuntimeSettingsSyncQueue(ctx, async () => {
    let rollbackPolicy: (() => void) | undefined;
    let actorSync: Awaited<ReturnType<typeof syncActorsForRuntimeSettings>> | undefined;
    try {
      actorSync = await syncActorsForRuntimeSettings(ctx, normalizedSyncPatch, { patch: normalizedSettingsPatch, replace: false });
      await withSettingsWriteQueue(ctx, () => {
        const persist = () => {
          if (normalizedSettingsPatch.onboardingCompleted === true) {
            applyConcurrencySettings(normalizedSettingsPatch, readMergedSettings(ctx), ctx.config.policyStore);
            rollbackPolicy = syncSettingsPolicy(ctx, normalizedSettingsPatch);
          }
          ctx.settingsStore?.setPatch(normalizedSettingsPatch, false);
        };
        if (ctx.settingsStore) {
          ctx.settingsStore.withWriteLock(persist);
        } else {
          persist();
        }
        for (const [k, v] of Object.entries(normalizedSettingsPatch)) {
          if (v === undefined) ctx.settingsOverlay.delete(k);
          else ctx.settingsOverlay.set(k, v);
        }
        invalidateResponseCacheDomain(ctx.store, 'bootstrap');
        publishSettingsUpdated(ctx, Object.keys(normalizedSettingsPatch));
      });
    } catch (err) {
      try { rollbackPolicy?.(); } catch { /* A concurrent policy edit takes precedence. */ }
      await onRollback?.();
      await actorSync?.rollback();
      throw err;
    }
  });
}

export function syncDefaultWorkerModel(
  ctx: RouteContext,
  previous: Record<string, unknown>,
  target?: string,
  previousPolicyDefault?: string,
): void {
  updateWorkerRoleModel(ctx, (current, policyDefault) =>
    isDefaultWorkerModel(current, previous, previousPolicyDefault ?? policyDefault) ? target : current,
  );
  if (target === undefined) {
    const settings = readMergedSettings(ctx);
    const runtime = nonEmpty(settings.rootRuntime) ?? nonEmpty(settings.projectRuntime);
    if (runtime) {
      const doc = ctx.config.providerKeysPath ? readProviderKeysDocSync(ctx.config.providerKeysPath) : undefined;
      const activeProvider =
        normalizeCanonicalProvider(settings.activeProviderKind) ??
        normalizeCanonicalProvider(settings.providerKind) ??
        normalizeCanonicalProvider(doc?.defaultProvider ?? doc?.activeProvider);
      const activeBlock = activeProvider ? findProviderBlock(doc?.providers, activeProvider) : undefined;
      const rawModel =
        nonEmpty(settings['model.root']) ??
        nonEmpty(settings.defaultModel) ??
        nonEmpty(activeBlock?.model);
      const parsedApiModel = rawModel ? parseApiTargetSpec(rawModel)?.model : undefined;
      const model =
        runtime.trim().toLowerCase() === 'api'
          ? (parsedApiModel ?? rawModel ?? null)
          : (rawModel ?? null);
      const baseUrl =
        nonEmpty(settings.providerBaseUrl) ??
        (activeBlock ? primaryCredential(activeBlock).baseUrl : undefined) ??
        null;
      syncNodeSetupPolicyBestEffort(ctx, { runtime, model, baseUrl });
    }
  }
}

function updateWorkerRoleModel(
  ctx: RouteContext,
  resolve: (current: string | undefined, policyDefault?: string) => string | undefined,
): void {
  const policyStore =
    ctx.config.policyStore ??
    (ctx.config.policyFilePath
      ? new PolicyStore({
          policyFilePath: ctx.config.policyFilePath,
          env: ctx.env ?? process.env,
          warnStream: { write: () => true },
        })
      : undefined);
  if (!policyStore) return;
  try {
    const { policy: prevPolicy, revision } = policyStore.getSnapshot({ force: true });
    const current = nonEmpty(prevPolicy.roleModels?.worker?.model);
    const target = resolve(current, prevPolicy.defaultModel);
    const options = { actorId: target ? 'onboarding' : 'settings', expectedRevision: revision };
    if (current === target) return;
    if (target) {
      policyStore.update({ roleModels: { worker: { model: target } } }, options);
    } else {
      policyStore.update({}, { ...options, unsetPaths: ['roleModels.worker.model'] });
    }
  } catch {
    // Best-effort: never fail onboarding if policy.json is unavailable or read-only.
  }
}

function sendOnboardingCaughtError(
  res: RouteRequest['res'],
  err: unknown,
  defaultCode: string,
  submittedKey?: string | null,
): true {
  return sendCaughtRouteError(res, err, defaultCode, {
    formatMessage: (e) => sanitizeErrorText(e, submittedKey),
  });
}

const DEFERRED_READY_CACHE_POSITIVE_TTL_MS = 15_000;
const DEFERRED_READY_CACHE_NEGATIVE_TTL_MS = 2_000;
const DEFERRED_LOOPBACK_PROBE_TIMEOUT_MS = 600;

interface DeferredReadinessCacheEntry {
  readonly ready: boolean;
  readonly expiresAt: number;
}

const deferredOnboardingProbeCache = new WeakMap<GatewayConfig, Map<string, DeferredReadinessCacheEntry>>();

function readDeferredProbeCache(config: GatewayConfig, key: string): boolean | undefined {
  const entry = deferredOnboardingProbeCache.get(config)?.get(key);
  if (!entry) return undefined;
  if (Date.now() >= entry.expiresAt) {
    deferredOnboardingProbeCache.get(config)?.delete(key);
    return undefined;
  }
  return entry.ready;
}

function writeDeferredProbeCache(config: GatewayConfig, key: string, ready: boolean): boolean {
  let map = deferredOnboardingProbeCache.get(config);
  if (!map) {
    map = new Map();
    deferredOnboardingProbeCache.set(config, map);
  }
  const prev = map.get(key)?.ready;
  map.set(key, {
    ready,
    expiresAt: Date.now() + (ready ? DEFERRED_READY_CACHE_POSITIVE_TTL_MS : DEFERRED_READY_CACHE_NEGATIVE_TTL_MS),
  });
  return prev !== ready;
}

function isUsableConfiguredModelId(raw: string | null | undefined): boolean {
  const trimmed = raw?.trim();
  if (!trimmed) return false;
  const lower = trimmed.toLowerCase();
  if (lower === 'mock' || lower.startsWith('mock/')) return false;
  if (lower === 'api') return false;
  if (/^api:[^/]+\/\s*$/i.test(trimmed)) return false;
  if (lower.startsWith('api:') && !lower.includes('/') && Boolean(normalizeCanonicalProvider(lower.slice('api:'.length).trim()))) {
    return false;
  }
  return true;
}

type DeferredOnboardingEvaluation =
  | { readonly ready: boolean; readonly needsAsyncProbe: false }
  | {
      readonly ready: false;
      readonly needsAsyncProbe: true;
      readonly kind: 'cli';
      readonly cacheKey: string;
      readonly cliFamily: CanonicalCliFamily;
      readonly binaryPath?: string;
      readonly homeDir: string;
    }
  | {
      readonly ready: false;
      readonly needsAsyncProbe: true;
      readonly kind: 'loopback';
      readonly cacheKey: string;
      readonly baseUrl: string;
      readonly slotKey?: string;
    };

function evaluateDeferredOnboardingReadinessSync(
  ctx: RouteContext,
  merged: Record<string, unknown>,
): DeferredOnboardingEvaluation {
  const env = ctx.env ?? process.env;
  const hasBoundWorkspace = Boolean(
    nonEmpty(merged.workspaceDir) ||
      (env.LEAF_ISOLATED_INSTANCE === '1' && nonEmpty(env.LEAF_WORKSPACE_DIR)),
  );
  if (!hasBoundWorkspace) {
    return { ready: false, needsAsyncProbe: false };
  }
  const rawRootRuntime =
    nonEmpty(merged.rootRuntime)?.toLowerCase() ??
    nonEmpty(merged['runtime.root'])?.toLowerCase() ??
    null;
  const hasExplicitConfigRecord = Boolean(
    rawRootRuntime ||
      nonEmpty(merged.providerKind) ||
      nonEmpty(merged.activeProviderKind) ||
      nonEmpty(merged['model.root']) ||
      nonEmpty(merged.providerBaseUrl),
  );
  if (!hasExplicitConfigRecord) {
    return { ready: false, needsAsyncProbe: false };
  }

  if (rawRootRuntime && rawRootRuntime !== 'api') {
    if (rawRootRuntime === 'harness') {
      return { ready: false, needsAsyncProbe: false };
    }
    const cliFamily = parseCanonicalCliDriverName(rawRootRuntime);
    if (!isCanonicalCliFamily(cliFamily) || cliDispatchBlockReason(merged, cliFamily)) {
      return { ready: false, needsAsyncProbe: false };
    }
    const homeDir = resolveHomeDir({ env, platform: process.platform });
    const cacheKey = `cli:${cliFamily}:${homeDir}`;
    const catalogId = shortIdToCliCatalogId(cliFamily);
    const recentProbe = readRecentCliProbeSnapshot(ctx, catalogId);
    if (recentProbe?.installationState === 'available' && recentProbe.authState === 'authenticated') {
      return { ready: true, needsAsyncProbe: false };
    }
    if (
      recentProbe?.authState === 'unauthenticated' ||
      recentProbe?.installationState === 'not_found' ||
      recentProbe?.installationState === 'unsupported'
    ) {
      return { ready: false, needsAsyncProbe: false };
    }
    const cached = readDeferredProbeCache(ctx.config, cacheKey);
    if (cached !== undefined) {
      return { ready: cached, needsAsyncProbe: false };
    }
    if (ctx.scanLocalOnboardingTools) {
      return {
        ready: false,
        needsAsyncProbe: true,
        kind: 'cli',
        cacheKey,
        cliFamily,
        homeDir,
      };
    }
    const scanned = scanCodingClis({ env, homeDir, platform: process.platform }).find((c) => c.id === cliFamily);
    if (!scanned?.found || !scanned.binaryPath) {
      return { ready: false, needsAsyncProbe: false };
    }
    const shared = readSharedShortCliProbeCache({
      cliId: catalogId,
      binaryPath: scanned.binaryPath,
      env,
      platform: process.platform,
    });
    if (shared && shared.models.length > 0) {
      return { ready: true, needsAsyncProbe: false };
    }
    try {
      const disk = readCliProbeDiskCache<CliModelsProbeResult>({
        cliId: catalogId,
        cwd: homeDir,
        binaryPath: scanned.binaryPath,
        env,
        platform: process.platform,
      });
      if (disk.hit && disk.entry?.data?.authState === 'authenticated' && isCliProbeAuthCacheFresh(disk.entry)) {
        return { ready: true, needsAsyncProbe: false };
      }
    } catch {
      // fall through to async probe on /api/onboarding/status
    }
    return {
      ready: false,
      needsAsyncProbe: true,
      kind: 'cli',
      cacheKey,
      cliFamily,
      binaryPath: scanned.binaryPath,
      homeDir,
    };
  }

  // API runtime mode: require pi-ai, explicit/configured target provider with active credentials, valid baseUrl, and usable model.
  if (!probePiAiAvailable(env)) {
    return { ready: false, needsAsyncProbe: false };
  }
  const doc = ctx.config.providerKeysPath ? readProviderKeysDocSync(ctx.config.providerKeysPath) : undefined;
  const rawProvider = nonEmpty(merged.activeProviderKind) ?? nonEmpty(merged.providerKind);
  const selectedProvider = rawProvider
    ? normalizeCanonicalProvider(rawProvider)
    : normalizeCanonicalProvider(doc?.defaultProvider ?? doc?.activeProvider);
  if (!selectedProvider) {
    return { ready: false, needsAsyncProbe: false };
  }
  const providers = summarizeProviderCredentials(doc, env);
  const cred = providers.find((p) => p.provider === selectedProvider && p.configured);
  if (!cred) {
    return { ready: false, needsAsyncProbe: false };
  }
  const block = findProviderBlock(doc?.providers, selectedProvider);
  const { apiKey: slotKey, baseUrl: blockBaseUrl } = primaryCredential(block);
  const effectiveBaseUrl =
    nonEmpty(merged.providerBaseUrl) ??
    cred.baseUrl ??
    blockBaseUrl ??
    (selectedProvider === 'custom' ? nonEmpty(env.LEAF_CUSTOM_GATEWAY_BASE_URL) : undefined);
  if (selectedProvider === 'custom' && !effectiveBaseUrl) {
    return { ready: false, needsAsyncProbe: false };
  }
  const candidateModel =
    nonEmpty(merged['model.root']) ??
    nonEmpty(merged.defaultModel) ??
    nonEmpty(block?.model) ??
    nonEmpty(ctx.config.defaultModel) ??
    defaultModelForOfficialGatewayProvider(selectedProvider, effectiveBaseUrl);
  if (!isUsableConfiguredModelId(candidateModel)) {
    return { ready: false, needsAsyncProbe: false };
  }
  if (effectiveBaseUrl) {
    const checkedUrl = validateProviderBaseUrl(effectiveBaseUrl);
    if (!checkedUrl.ok) {
      return { ready: false, needsAsyncProbe: false };
    }
    if (checkedUrl.isLoopback) {
      const placeholderTag = slotKey === 'ollama' || slotKey === 'lm-studio' ? slotKey : 'keyed';
      const cacheKey = `loopback:${checkedUrl.normalized}:${placeholderTag}`;
      const cached = readDeferredProbeCache(ctx.config, cacheKey);
      if (cached !== undefined) {
        return { ready: cached, needsAsyncProbe: false };
      }
      return {
        ready: false,
        needsAsyncProbe: true,
        kind: 'loopback',
        cacheKey,
        baseUrl: checkedUrl.normalized,
        ...(slotKey ? { slotKey } : {}),
      };
    }
  }
  return { ready: true, needsAsyncProbe: false };
}

async function probeDeferredLoopbackReadiness(
  baseUrl: string,
  slotKey: string | undefined,
  fetchImpl: typeof fetch | undefined,
): Promise<boolean> {
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    return false;
  }
  const fetchFn = fetchImpl ?? globalThis.fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), DEFERRED_LOOPBACK_PROBE_TIMEOUT_MS);
  timer.unref?.();
  try {
    const isLmStudio = slotKey === 'lm-studio' || parsed.port === '1234';
    const isOllama = !isLmStudio && (slotKey === 'ollama' || parsed.port === '11434');
    const hasPlaceholderKey = slotKey === 'ollama' || slotKey === 'lm-studio';
    const probeUrl = isOllama
      ? `${parsed.origin}/api/tags`
      : isLmStudio
        ? `${parsed.origin}/v1/models`
        : `${baseUrl.replace(/\/+$/, '')}/models`;
    const res = await fetchFn(probeUrl, {
      method: 'GET',
      headers: { accept: 'application/json' },
      redirect: 'manual',
      signal: controller.signal,
    });
    if (!isOllama && !isLmStudio) {
      return true;
    }
    if (!hasPlaceholderKey && (res.status === 401 || res.status === 403)) {
      return true;
    }
    if (!res.ok) return false;
    const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    if (isOllama) {
      const models = Array.isArray(body?.models) ? body.models : [];
      return models.some(
        (m) =>
          m &&
          typeof m === 'object' &&
          typeof (m as Record<string, unknown>).name === 'string' &&
          !isNonChatUtilityModel(((m as Record<string, unknown>).name as string).trim()),
      );
    }
    const data = Array.isArray(body?.data) ? body.data : [];
    return data.some(
      (m) =>
        m &&
        typeof m === 'object' &&
        typeof (m as Record<string, unknown>).id === 'string' &&
        !isNonChatUtilityModel(((m as Record<string, unknown>).id as string).trim()),
    );
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

async function refreshDeferredOnboardingReadiness(ctx: RouteContext): Promise<void> {
  const merged = readMergedSettings(ctx);
  if (merged.onboardingCompleted !== false) return;
  const evalRes = evaluateDeferredOnboardingReadinessSync(ctx, merged);
  if (!evalRes.needsAsyncProbe) return;

  const env = ctx.env ?? process.env;
  let ready = false;
  if (evalRes.kind === 'cli') {
    if (ctx.scanLocalOnboardingTools) {
      try {
        const scanned = await ctx.scanLocalOnboardingTools({
          env,
          platform: process.platform,
          skipLocalModels: true,
        });
        const catalogId = shortIdToCliCatalogId(evalRes.cliFamily);
        const match = scanned.codingClis.find((c) => c.id === catalogId);
        ready = match?.readiness === 'ready';
      } catch {
        ready = false;
      }
    } else if (evalRes.binaryPath) {
      try {
        const probed = await probeOfficialCliAuthStatusAsync(evalRes.cliFamily, evalRes.binaryPath, {
          homeDir: evalRes.homeDir,
          env,
          platform: process.platform,
          preserveAmbientProviderKeys: allowsLocalAmbientCliEnv(env),
        });
        ready = probed.status === 'authenticated';
      } catch {
        ready = false;
      }
    }
  } else {
    ready = await probeDeferredLoopbackReadiness(evalRes.baseUrl, evalRes.slotKey, ctx.fetchImpl);
  }

  const changed = writeDeferredProbeCache(ctx.config, evalRes.cacheKey, ready);
  if (changed) {
    invalidateResponseCacheDomain(ctx.store, 'bootstrap');
  }
}

function mapHostPlatformToOnboardingPlatform(platform: NodeJS.Platform): 'macos' | 'windows' | 'linux' {
  if (platform === 'darwin') return 'macos';
  if (platform === 'win32') return 'windows';
  return 'linux';
}

/**
 * Single authoritative onboarding completion predicate shared by `GET /api/onboarding/status`
 * and `GET /api/bootstrap` (P1-04).
 *
 * Credentials (including inherited shell keys and staged provider keys) indicate
 * availability, not a choice of runtime. Keep explicit model and runtime settings
 * as the upgrade path for installations predating the completion flag, and unlock
 * deferred CLI `leaf setup` installations (`onboardingCompleted: false`) once the
 * explicitly configured runtime actually becomes ready.
 */
function resolveReadyDeploymentEnvApiProvider(
  ctx: RouteContext,
  merged: Record<string, unknown>,
  providers: readonly RedactedProviderCredentialSummary[],
): { provider: CanonicalApiProvider; model: string; baseUrl: string | null } | null {
  const env = ctx.env ?? process.env;
  const isExplicitEnvDeployment =
    nonEmpty(env.LEAF_MODE)?.toLowerCase() === 'server' ||
    ctx.config.requireAuth ||
    Boolean(nonEmpty(ctx.config.authPassphrase)) ||
    !isLoopbackAddress(ctx.config.host) ||
    Boolean(
      nonEmpty(env.LEAF_ACTIVE_PROVIDER) ||
      nonEmpty(env.LEAF_DEFAULT_PROVIDER) ||
      nonEmpty(env.LEAF_PROVIDER),
    );
  if (!isExplicitEnvDeployment || !probePiAiAvailable(env)) return null;

  const preferred = normalizeCanonicalProvider(
    nonEmpty(merged.activeProviderKind) ??
    nonEmpty(merged.providerKind) ??
    nonEmpty(env.LEAF_ACTIVE_PROVIDER) ??
    nonEmpty(env.LEAF_DEFAULT_PROVIDER) ??
    nonEmpty(env.LEAF_PROVIDER),
  );
  const configured = providers.filter((p) => p.configured);
  if (configured.length === 0) return null;
  const summary =
    (preferred ? configured.find((p) => p.provider === preferred) : undefined) ?? configured[0];
  if (!summary) return null;
  const canonical = normalizeCanonicalProvider(summary.provider);
  if (!canonical) return null;

  const doc = ctx.config.providerKeysPath ? readProviderKeysDocSync(ctx.config.providerKeysPath) : undefined;
  const blockModel = nonEmpty(findProviderBlock(doc?.providers, canonical)?.model);
  const baseUrl = nonEmpty(merged.providerBaseUrl) ?? summary.baseUrl ?? null;
  const model =
    blockModel ??
    (ctx.config.defaultModel ? nonEmpty(ctx.config.defaultModel) : undefined) ??
    defaultModelForOfficialGatewayProvider(canonical, baseUrl ?? undefined);
  if (!model || !isUsableConfiguredModelId(model)) return null;
  return { provider: canonical, model, baseUrl };
}

export function isOnboardingCompletedForContext(
  ctx: RouteContext,
  merged = readMergedSettings(ctx),
): boolean {
  if (isManagedRuntimeMode(ctx.env ?? process.env)) return true;
  if (merged.onboardingCompleted === true) return true;
  if (merged.onboardingCompleted === false) return evaluateDeferredOnboardingReadinessSync(ctx, merged).ready;
  if (ctx.config.availableModels.length > 0 || Boolean(ctx.config.defaultModel?.trim())) return true;
  const rootRuntime =
    nonEmpty(merged.rootRuntime)?.toLowerCase() ??
    nonEmpty(merged['runtime.root'])?.toLowerCase() ??
    null;
  if (rootRuntime && rootRuntime !== 'api') return true;
  if (nonEmpty(merged['model.root']) || nonEmpty(merged.providerBaseUrl)) return true;
  const providers = readRedactedProviderCredentials(ctx.config.providerKeysPath, ctx.env);
  return resolveReadyDeploymentEnvApiProvider(ctx, merged, providers) !== null;
}

const LAUNCH_PROJECT_MARKERS = [
  'package.json',
  'pyproject.toml',
  'Cargo.toml',
  'go.mod',
  'pom.xml',
  'build.gradle',
  'build.gradle.kts',
  'CMakeLists.txt',
  'Makefile',
  'composer.json',
  'Gemfile',
  'tsconfig.json',
  'deno.json',
  'deno.jsonc',
  'flake.nix',
  'mix.exs',
  'pubspec.yaml',
  'Package.swift',
  'requirements.txt',
] as const;

function normalizeWorkspacePathKey(p: string): string {
  const resolved = path.resolve(p).replace(/[\\/]+$/, '') || p;
  return process.platform === 'win32' || process.platform === 'darwin' ? resolved.toLowerCase() : resolved;
}

async function hasGitMarkerInDirOrAncestor(dir: string, stopDirs: ReadonlySet<string>): Promise<boolean> {
  let current = path.resolve(dir);
  for (let depth = 0; depth < 12; depth += 1) {
    if (stopDirs.has(normalizeWorkspacePathKey(current))) return false;
    try {
      const st = await fsp.lstat(path.join(current, '.git'));
      if (st.isDirectory() || st.isFile()) return true;
    } catch {
      // continue walking up
    }
    const parent = path.dirname(current);
    if (parent === current) return false;
    current = parent;
  }
  return false;
}

async function isExistingProjectDirectory(canonicalDir: string, homeDir: string): Promise<boolean> {
  const stopDirs = new Set<string>([
    normalizeWorkspacePathKey(homeDir),
    normalizeWorkspacePathKey(os.homedir()),
    normalizeWorkspacePathKey(os.tmpdir()),
  ]);
  for (const dir of [homeDir, os.homedir(), os.tmpdir()]) {
    const real = await safeRealpathAsync(dir);
    if (real) stopDirs.add(normalizeWorkspacePathKey(real));
  }
  if (await hasGitMarkerInDirOrAncestor(canonicalDir, stopDirs)) return true;
  for (const marker of LAUNCH_PROJECT_MARKERS) {
    try {
      const st = await fsp.lstat(path.join(canonicalDir, marker));
      if (st.isFile()) return true;
    } catch {
      // continue
    }
  }
  return false;
}

async function isWithinLeafOwnRuntimeRoot(candidateDir: string, env: NodeJS.ProcessEnv | undefined): Promise<boolean> {
  const effectiveEnv = env ?? process.env;
  const roots = [
    resolveLeafRuntimeRoot(import.meta.url, '../../../..', {}),
    resolveLeafRuntimeRoot(import.meta.url, '../../../..', effectiveEnv),
    nonEmpty(effectiveEnv.LEAF_DESKTOP_RUNTIME_ROOT),
  ].filter((v): v is string => Boolean(v));
  const candVariants = [path.resolve(candidateDir)];
  const realCand = await safeRealpathAsync(candidateDir);
  if (realCand && !candVariants.includes(realCand)) candVariants.push(realCand);
  for (const rawRoot of roots) {
    const absRoot = path.resolve(rawRoot);
    const rootVariants = [absRoot];
    const realRoot = await safeRealpathAsync(absRoot);
    if (realRoot && !rootVariants.includes(realRoot)) rootVariants.push(realRoot);
    for (const c of candVariants) {
      for (const r of rootVariants) {
        if (isSameOrWithinDir(c, r)) return true;
      }
    }
  }
  return false;
}

async function detectLaunchProjectWorkspaceDir(ctx: RouteContext): Promise<string | null> {
  let rawCandidate = nonEmpty(ctx.env?.LEAF_LAUNCH_CWD);
  if (!rawCandidate) {
    try {
      rawCandidate = nonEmpty(process.cwd());
    } catch {
      rawCandidate = undefined;
    }
  }
  if (!rawCandidate) return null;

  const homeDir = resolveEnvHomeDir(ctx.env);
  const checkOpts = {
    ...buildWorkspacePathCheckOptions(ctx.config, ctx.env),
    home: homeDir,
  };
  const checked = validateWorkspaceDirCandidate(rawCandidate, checkOpts);
  if (!checked.ok) return null;

  const status = await evaluateOnboardingWorkspaceStatus(rawCandidate, {
    env: ctx.env,
    config: ctx.config,
    probeExists: true,
  });
  if (!status.workspaceValid || !status.workspaceExists) return null;

  const canonical = await safeRealpathAsync(checked.resolved);
  if (!canonical || checkForbiddenWorkspacePath(canonical, checkOpts)) return null;
  if (await isWithinLeafOwnRuntimeRoot(canonical, ctx.env)) return null;
  return (await isExistingProjectDirectory(canonical, homeDir)) ? canonical : null;
}

async function containerWorkspaceDir(env: NodeJS.ProcessEnv, isolated: boolean): Promise<string | null> {
  const dataDir = nonEmpty(env.LEAF_DATA_DIR) ?? nonEmpty(process.env.LEAF_DATA_DIR) ?? '/var/lib/leaf';
  const root = path.resolve(dataDir, 'workspaces');
  if (!isolated && root !== '/var/lib/leaf/workspaces') return null;
  try {
    if (!(await fsp.lstat(root)).isDirectory()) return null;
    const entries = await fsp.readdir(root, { withFileTypes: true });
    const projects = entries
      .filter(entry => entry.isDirectory() && !entry.name.startsWith('.'))
      .map(entry => entry.name)
      .sort();
    return projects.length ? path.join(root, projects[0]!) : root;
  } catch {
    // A fresh volume may not have its workspace directory yet.
    return isolated ? root : null;
  }
}

function buildWorkspaceQuickPaths(opts: {
  workspaceDir: string | null;
  isolatedWorkspace: string | null;
  launchProjectDir: string | null;
  defaultWorkspaceDir: string;
}): Array<{ label: string; path: string }> {
  const out: Array<{ label: string; path: string }> = [];
  const seen = new Set<string>();
  const push = (label: string, candidate: string | null | undefined) => {
    const trimmed = candidate?.trim();
    if (!trimmed) return;
    const key = normalizeWorkspacePathKey(trimmed);
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ label, path: trimmed });
  };
  if (opts.isolatedWorkspace) {
    push('当前工作目录', opts.workspaceDir);
    push('默认工作目录', opts.isolatedWorkspace);
    return out;
  }
  if (opts.workspaceDir) {
    push('当前工作目录', opts.workspaceDir);
    push('当前项目目录', opts.launchProjectDir);
    push('默认工作目录', opts.defaultWorkspaceDir);
    return out;
  }
  if (opts.launchProjectDir) {
    push('当前项目目录', opts.launchProjectDir);
  }
  push('默认工作目录', opts.defaultWorkspaceDir);
  return out;
}

async function buildOnboardingStatusPayload(ctx: RouteContext, probeWorkspace = true): Promise<Record<string, unknown>> {
  const env = ctx.env ?? process.env;
  const managedRuntime = isManagedRuntimeMode(env);
  const merged = readMergedSettings(ctx);
  const providers = managedRuntime ? [] : readRedactedProviderCredentials(ctx.config.providerKeysPath, ctx.env);
  const explicitRootRuntime = nonEmpty(merged.rootRuntime) ?? nonEmpty(merged['runtime.root']) ?? null;
  const inferredRootRuntime = explicitRootRuntime
    ? null
    : inferRootRuntimeFromModel(nonEmpty(merged['model.root']) ?? nonEmpty(merged.defaultModel) ?? ctx.config.defaultModel);
  const rootRuntime = explicitRootRuntime ?? inferredRootRuntime;
  const explicitProjectRuntime = nonEmpty(merged.projectRuntime) ?? nonEmpty(merged['runtime.project']) ?? null;
  const inferredProjectRuntime = explicitProjectRuntime
    ? null
    : inferRootRuntimeFromModel(
        nonEmpty(merged.worker) ?? nonEmpty(merged['model.worker']) ?? nonEmpty(merged['model.project']),
      ) ?? inferredRootRuntime;
  const projectRuntime = explicitProjectRuntime ?? inferredProjectRuntime;
  const preferredEnvProvider = normalizeCanonicalProvider(
    nonEmpty(ctx.env?.LEAF_ACTIVE_PROVIDER) ??
    nonEmpty(ctx.env?.LEAF_DEFAULT_PROVIDER) ??
    nonEmpty(ctx.env?.LEAF_PROVIDER),
  );
  const matchedEnvProvider = preferredEnvProvider
    ? providers.find((p) => p.provider === preferredEnvProvider && p.configured)?.provider
    : undefined;
  const providerKind =
    nonEmpty(merged.activeProviderKind) ??
    nonEmpty(merged.providerKind) ??
    matchedEnvProvider ??
    providers.find((p) => p.configured)?.provider ??
    providers[0]?.provider ??
    null;
  const selectedSummary = providers.find((p) => p.provider === providerKind);
  const providerBaseUrl = managedRuntime ? null : nonEmpty(merged.providerBaseUrl) ?? selectedSummary?.baseUrl ?? null;
  const doc = !managedRuntime && ctx.config.providerKeysPath ? readProviderKeysDocSync(ctx.config.providerKeysPath) : undefined;
  const selectedApiProvider = normalizeCanonicalProvider(providerKind);
  const blockModel = selectedApiProvider
    ? nonEmpty(findProviderBlock(doc?.providers, selectedApiProvider)?.model)
    : undefined;
  const onboardingCompleted = managedRuntime || isOnboardingCompletedForContext(ctx, merged);
  const vendorFallbackModel =
    onboardingCompleted && selectedApiProvider && selectedSummary?.configured
      ? defaultModelForOfficialGatewayProvider(selectedApiProvider, providerBaseUrl ?? undefined) ?? null
      : null;
  const defaultModel =
    nonEmpty(merged['model.root']) ??
    (inferredRootRuntime
      ? nonEmpty(merged.defaultModel) ?? (ctx.config.defaultModel ? nonEmpty(ctx.config.defaultModel) ?? null : null)
      : rootRuntime && rootRuntime !== 'api'
        ? null
        : nonEmpty(merged.defaultModel) ??
          blockModel ??
          (ctx.config.defaultModel ? nonEmpty(ctx.config.defaultModel) ?? null : null) ??
          vendorFallbackModel);
  const workspaceDir = managedRuntime ? null : nonEmpty(merged.workspaceDir) ?? null;
  const isolatedWorkspace = !managedRuntime && ctx.env?.LEAF_ISOLATED_INSTANCE === '1' ? (nonEmpty(ctx.env.LEAF_WORKSPACE_DIR) ?? null) : null;
  const containerIsolated = env.LEAF_CONTAINER_ISOLATED === '1';
  const containerWorkspace = !managedRuntime && probeWorkspace ? await containerWorkspaceDir(env, containerIsolated) : null;
  const defaultWorkspaceDir = managedRuntime ? null : containerWorkspace ?? path.join(resolveEnvHomeDir(ctx.env), 'LeafAgent');
  const launchProjectDir = !managedRuntime && probeWorkspace && !isolatedWorkspace && !containerWorkspace ? await detectLaunchProjectWorkspaceDir(ctx) : null;
  const suggestedWorkspaceDir = managedRuntime ? null : workspaceDir ?? isolatedWorkspace ?? launchProjectDir ?? defaultWorkspaceDir;
  const workspaceQuickPaths = managedRuntime
    ? []
    : buildWorkspaceQuickPaths({
        workspaceDir,
        isolatedWorkspace,
        launchProjectDir,
        defaultWorkspaceDir: defaultWorkspaceDir!,
      });
  // Even validation alone resolves symlinks via lstat. The discovery
  // consent preview needs only the configured string, never a live probe.
  const workspaceStatus = !managedRuntime && probeWorkspace ? await evaluateOnboardingWorkspaceStatus(workspaceDir ?? suggestedWorkspaceDir!, {
    env: ctx.env,
    config: ctx.config,
  }) : undefined;
  const { appVersion, buildCommit } = await resolveAppVersionAndCommit(ctx);
  const importsRec =
    merged['desktop.imports'] && typeof merged['desktop.imports'] === 'object' && !Array.isArray(merged['desktop.imports'])
      ? (merged['desktop.imports'] as Record<string, unknown>)
      : undefined;
  const importedCliCount = Array.isArray(importsRec?.codingCliIds)
    ? importsRec.codingCliIds.filter((id) => typeof id === 'string' && Boolean(CANONICAL_DESKTOP_CLI_ID_MAP[id.trim().toLowerCase()])).length
    : 0;
  const cliRuntimeCount = Math.max(importedCliCount, rootRuntime && rootRuntime !== 'api' ? 1 : 0);
  const configuredApiCount = providers.filter((p) => p.configured).length;
  // Console skips the wizard for a positive count. Keep pending choices in
  // rootRuntime, providerKind and defaultModel until setup is ready.
  const configuredRuntimeCount = onboardingCompleted ? Math.max(1, cliRuntimeCount + configuredApiCount) : 0;
  const configuredModels: string[] = [];
  if (onboardingCompleted) {
    for (const candidate of [defaultModel, ...ctx.config.availableModels]) {
      if (typeof candidate === 'string' && isUsableConfiguredModelId(candidate)) {
        const trimmed = candidate.trim();
        if (!configuredModels.includes(trimmed)) configuredModels.push(trimmed);
      }
    }
  }
  const platform = mapHostPlatformToOnboardingPlatform(process.platform);

  return {
    ok: true,
    ...(managedRuntime ? { managedRuntime: true } : {}),
    configured: onboardingCompleted,
    containerIsolated,
    onboardingCompleted,
    configuredRuntimeCount,
    configuredModels,
    platform,
    rootRuntime: rootRuntime ?? 'api',
    projectRuntime: projectRuntime ?? 'api',
    providerKind,
    activeProviderKind: nonEmpty(merged.activeProviderKind) ?? null,
    providerBaseUrl: providerBaseUrl ? redactSecrets(providerBaseUrl) : null,
    defaultModel,
    workspaceDir,
    suggestedWorkspaceDir,
    defaultWorkspaceDir,
    launchWorkspaceDir: launchProjectDir,
    workspaceQuickPaths,
    workspaceExists: workspaceStatus?.workspaceExists,
    workspaceValid: workspaceStatus?.workspaceValid,
    workspaceError: workspaceStatus?.workspaceError,
    appVersion,
    buildCommit,
    providers,
  };
}

const CANONICAL_DESKTOP_CLI_ID_MAP: Readonly<Record<string, string>> = {
  claude: 'cli-claude-code',
  'claude-cli': 'cli-claude-code',
  'claude-code': 'cli-claude-code',
  'cli-claude-code': 'cli-claude-code',
  'cli-claude': 'cli-claude-code',
  codex: 'cli-codex',
  'codex-cli': 'cli-codex',
  'cli-codex': 'cli-codex',
  agy: 'cli-antigravity',
  'agy-cli': 'cli-antigravity',
  antigravity: 'cli-antigravity',
  'cli-antigravity': 'cli-antigravity',
  'cli-agy': 'cli-antigravity',
  opencode: 'cli-opencode',
  'opencode-acp': 'cli-opencode',
  'cli-opencode': 'cli-opencode',
  devin: 'cli-devin',
  'devin-cli': 'cli-devin',
  'devin-acp': 'cli-devin',
  'oar-devin': 'cli-devin',
  'cli-devin': 'cli-devin',
  kimi: 'cli-kimi',
  'kimi-cli': 'cli-kimi',
  'kimi-acp': 'cli-kimi',
  'kimi-code': 'cli-kimi',
  'oar-kimi': 'cli-kimi',
  'cli-kimi': 'cli-kimi',
  pi: 'cli-pi',
  'pi-cli': 'cli-pi',
  'pi-rpc': 'cli-pi',
  'oar-pi': 'cli-pi',
  'cli-pi': 'cli-pi',
};

export function sanitizeDesktopImportsForPersistence(rawImports: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...rawImports };
  const cleanStringList = (arr: unknown): string[] => {
    if (!Array.isArray(arr)) return [];
    const seen = new Set<string>();
    const res: string[] = [];
    for (const item of arr) {
      const s = nonEmpty(item);
      if (s && !seen.has(s)) {
        seen.add(s);
        res.push(s);
      }
    }
    return res;
  };

  let hadLegacyOllamaCli = false;
  if (Array.isArray(rawImports.codingCliIds)) {
    const cleanClis: string[] = [];
    const seen = new Set<string>();
    for (const rawId of rawImports.codingCliIds) {
      const trimmed = nonEmpty(rawId);
      if (!trimmed) continue;
      const lower = trimmed.toLowerCase();
      if (lower === 'cli-ollama') {
        hadLegacyOllamaCli = true;
        continue;
      }
      const canonical = CANONICAL_DESKTOP_CLI_ID_MAP[lower];
      if (canonical && !seen.has(canonical)) {
        seen.add(canonical);
        cleanClis.push(canonical);
      }
    }
    out.codingCliIds = cleanClis;
    const rawPrimary = nonEmpty(rawImports.primaryCodingCliId)?.toLowerCase();
    const canonicalPrimary = rawPrimary ? CANONICAL_DESKTOP_CLI_ID_MAP[rawPrimary] : undefined;
    if (canonicalPrimary && cleanClis.includes(canonicalPrimary)) {
      out.primaryCodingCliId = canonicalPrimary;
    } else {
      delete out.primaryCodingCliId;
    }
  } else {
    delete out.primaryCodingCliId;
  }

  if (Array.isArray(rawImports.modelRuntimeIds) || hadLegacyOllamaCli) {
    const models = cleanStringList(rawImports.modelRuntimeIds);
    if (hadLegacyOllamaCli && !models.includes('rt-ollama')) models.push('rt-ollama');
    out.modelRuntimeIds = models;
  }
  if (Array.isArray(rawImports.mcpServerIds)) out.mcpServerIds = cleanStringList(rawImports.mcpServerIds);
  if (Array.isArray(rawImports.gitRepoIds)) out.gitRepoIds = cleanStringList(rawImports.gitRepoIds);
  if (Array.isArray(rawImports.browserProfileIds)) out.browserProfileIds = cleanStringList(rawImports.browserProfileIds);
  return out;
}

// Keep the fallback inside the inventory cache. Use the same DNS, redirect and
// model filtering rules as a manual provider check, without sending credentials.
function onboardingScanner(ctx: RouteContext): GatewayLocalToolsScanner {
  const scan = ctx.scanLocalOnboardingTools ?? scanGatewayLocalTools;
  const env = ctx.env ?? process.env;
  if (env.LEAF_CONTAINER_ISOLATED !== '1') return scan;
  return async opts => {
    const result = await scan(opts);
    const ollama = result.localModels.find(model => model.runtime === 'ollama');
    if (opts.skipLocalModels || !ollama || ollama.reachable) return result;
    const baseUrl = nonEmpty(env.LEAF_OLLAMA_BASE_URL) ?? 'http://host.docker.internal:11434';
    const { payload } = await verifyProviderConnectivity({
      providerKind: 'ollama', baseUrl, env, fetchImpl: opts.fetchImpl, timeoutMs: opts.localModelTimeoutMs ?? 600,
    });
    if (!payload.reachable || !payload.models) return result;
    const host = { ...ollama, reachable: true, endpoint: baseUrl.replace(/\/+$/, ''), models: payload.models };
    return { ...result, localModels: result.localModels.map(model => model === ollama ? host : model) };
  };
}

async function handleCliHistory({ ctx, req, res, method, url }: RouteRequest, managed: boolean): Promise<boolean> {
  if (managed) {
    const msg = '托管在线工作台不支持扫描服务端本机历史会话';
    sendError(res, 403, 'FORBIDDEN', msg, { message: msg });
    return true;
  }
  if (method === 'GET') {
    const preview = await scanCliHistoryImport({ env: ctx.env ?? process.env, homeDir: resolveEnvHomeDir(ctx.env) });
    const projects = preview.projects.map(({ projectPath, projectName, sources, segmentCount, lastActiveAt }) => ({
      projectPath, projectName, sources, segmentCount, lastActiveAt,
    }));
    sendJson(res, 200, { scannedAt: preview.scannedAt, projects, warnings: preview.warnings });
    return true;
  }
  if (method === 'DELETE') {
    const source = url.searchParams.get('source') ?? undefined;
    const projectPath = url.searchParams.get('projectPath') || undefined;
    if (source !== undefined && source !== 'claude' && source !== 'codex') {
      sendError(res, 400, 'BAD_REQUEST', 'source must be claude or codex');
      return true;
    }
    const result = await ctx.bridge.deleteCliHistory({ source, projectPath });
    invalidateSyncReadDomains(ctx.store);
    sendJson(res, 200, { ok: true, ...result });
    return true;
  }
  const body = await readJsonBody(req, Math.min(ctx.config.maxBodyBytes, 512 * 1024));
  const selected = Array.isArray(body.projects) ? body.projects : [];
  const selections = selected.flatMap(value => {
    if (typeof value === 'string') {
      const projectPath = value.trim();
      return projectPath ? [{ projectPath, source: undefined as 'claude' | 'codex' | undefined }] : [];
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) return [];
    const item = value as { projectPath?: unknown; source?: unknown };
    if (typeof item.projectPath !== 'string' || !item.projectPath.trim()) return [];
    return [{ projectPath: item.projectPath.trim(), source: item.source === 'claude' || item.source === 'codex' ? item.source : undefined }];
  });
  if (!selections.length) { sendJson(res, 200, { imported: 0, skipped: 0 }); return true; }
  // Scan the complete discovered-project set before applying the user's
  // selection. Passing only selected roots to the scanner would erase an
  // unselected nested project and let its sessions fall back into a selected
  // ancestor. Retain explicit selections after nearest-root bucketing so valid
  // projects outside the preview top-32 window are never silently dropped.
  const preview = await scanCliHistoryImport({
    env: ctx.env ?? process.env,
    homeDir: resolveEnvHomeDir(ctx.env),
    includeProjects: selections.map(selection => selection.projectPath),
  });
  const canonicalCache = new Map<string, string>();
  const canonicalSelection = async (projectPath: string): Promise<string> => {
    const trimmed = projectPath.trim();
    const cached = canonicalCache.get(trimmed);
    if (cached !== undefined) return cached;
    let resolved = trimmed;
    try { resolved = await fsp.realpath(resolved); } catch { /* keep lexical path */ }
    const key = normalizePathKey(resolved, process.platform);
    canonicalCache.set(trimmed, key);
    return key;
  };
  const selectionEntries = await Promise.all(
    selections.map(async (selection) => [await canonicalSelection(selection.projectPath), selection] as const),
  );
  const selectionsByPath = new Map(selectionEntries);
  const projectKeys = await Promise.all(
    preview.projects.map((project) => canonicalSelection(project.projectPath)),
  );
  const segments = preview.projects.flatMap((project, idx) => project.segments.filter(segment => {
    const selection = selectionsByPath.get(projectKeys[idx]!);
    if (!selection) return false;
    return !selection?.source || selection.source === segment.source;
  }).map(segment => ({
    source: segment.source, projectPath: project.projectPath, projectName: project.projectName,
    ...(segment.sessionId ? { sessionId: segment.sessionId } : {}), timestamp: segment.timestamp, text: segment.text,
  })));
  const result = await ctx.bridge.importCliHistory({ segments });
  invalidateSyncReadDomains(ctx.store);
  sendJson(res, 200, { ok: true, ...result });
  return true;
}

export async function handleOnboardingRoutes(r: RouteRequest): Promise<boolean> {
  const { ctx, req, res, method, pathname, url } = r;
  const managed = isManagedRuntimeMode(ctx.env ?? process.env);

  if (pathname === '/api/onboarding/cli-history') {
    if (!admitRoute(r, ['GET', 'POST', 'DELETE'], 'owner')) return true;
    return handleCliHistory(r, managed);
  }
  if (pathname === '/api/onboarding/cli-history/import') {
    if (!admitRoute(r, ['POST'], 'owner')) return true;
    return handleCliHistory(r, managed);
  }

  if (pathname === '/api/onboarding/discovery') {
    return discovery(r, () => buildOnboardingStatusPayload(ctx, false), resolveEnvHomeDir(ctx.env));
  }
  // 1. GET /api/onboarding/status
  if (pathname === '/api/onboarding/status') {
    if (!admitRoute(r, ['GET'], 'owner')) return true;
    if (!managed) await refreshDeferredOnboardingReadiness(ctx);
    sendJson(res, 200, await buildOnboardingStatusPayload(ctx));
    return true;
  }

  // 1a. GET /api/onboarding/local-tools (host-local CLI & local model probe for browser mode)
  if (pathname === '/api/onboarding/local-tools') {
    return await handleOnboardingLocalToolsRoute(r, onboardingScanner(ctx));
  }

  if (pathname === '/api/settings/provider-models') {
    if (!admitRoute(r, ['POST'], 'owner')) return true;
    try {
      const body = await readJsonBody(req, Math.min(ctx.config.maxBodyBytes, 1024));
      const catalog = await readProviderModels(ctx, body.refresh === true).catch((err: unknown): ProviderModelsCatalogResult => ({
        models: [],
        warning: `无法获取模型列表（${sanitizeErrorText(err)}）`,
      }));
      sendJson(res, 200, {
        ok: true,
        models: catalog.models,
        ...(catalog.warning ? { warning: catalog.warning } : {}),
        ...(catalog.statusCode !== undefined ? { statusCode: catalog.statusCode } : {}),
      });
      return true;
    } catch (err) {
      return sendOnboardingCaughtError(res, err, 'PROVIDER_MODELS_ERROR', null);
    }
  }

  // 1b. POST /api/onboarding/verify-provider (server-side proxy avoiding browser CORS failures)
  if (pathname === '/api/onboarding/verify-provider') {
    if (!admitRoute(r, ['POST'], 'owner')) return true;
    if (managed) {
      const msg = '托管在线工作台不支持配置外部模型服务商';
      sendError(res, 403, 'FORBIDDEN', msg, { message: msg });
      return true;
    }
    let submittedKey: string | null = null;
    try {
      const body = await readJsonBody(req, Math.min(ctx.config.maxBodyBytes, 64 * 1024));
      let baseUrl = typeof body.baseUrl === 'string' ? body.baseUrl.trim() : '';
      let apiKey = nonEmpty(body.apiKey);
      const requestedApiKeyEnv = nonEmpty(body.apiKeyEnv);
      let providerKind = nonEmpty(body.providerKind);
      if (!baseUrl) {
        const canonical = normalizeCanonicalProvider(providerKind ?? body.provider);
        if (canonical && canonical !== 'custom') {
          baseUrl = (await loadPiProviderBaseUrl(canonical === 'gemini' ? 'google' : canonical, ctx.env ?? process.env)) ?? '';
        }
      }
      if (!apiKey) {
        const target = validateProviderBaseUrl(baseUrl);
        if (target.ok) {
          if (requestedApiKeyEnv) {
            const envCheck = validateProviderApiKeyEnv(requestedApiKeyEnv);
            if (!envCheck.ok) {
              sendJson(res, 400, { ok: false, gatewayOk: true, providerOk: false, code: 'INVALID_PROVIDER_CONFIG', error: envCheck.error, detail: envCheck.error });
              return true;
            }
            const effectiveEnv = ctx.env ?? process.env;
            const disallowedEnvErr = findDisallowedEnvKeyProbeTargetReason(envCheck.name, target.normalized, effectiveEnv);
            if (disallowedEnvErr) {
              sendJson(res, 400, { ok: false, gatewayOk: true, providerOk: false, code: 'INVALID_PROVIDER_CONFIG', error: disallowedEnvErr, detail: disallowedEnvErr });
              return true;
            }
            apiKey = nonEmpty(effectiveEnv[envCheck.name]);
          }
          if (!apiKey) {
            const saved = savedProbeCredential(ctx, target.normalized, body.provider, providerKind, body.profileId);
            apiKey = saved?.apiKey;
            if ((!providerKind || providerKind === 'custom') && saved?.apiMode === 'anthropic') providerKind = 'anthropic';
          }
          // Local / WSL2 / Docker / LAN / self-hosted Ollama & LM Studio servers support anonymous discovery.
          // Public cloud APIs still require a key.
          const keylessLocal =
            target.isLoopback ||
            isKeylessLocalProviderTarget(target.normalized, providerKind ?? nonEmpty(body.provider));
          if (!apiKey && !keylessLocal) {
            const detail = '鉴权失败，请为该地址填写 API Key';
            sendJson(res, 400, { ok: false, gatewayOk: true, providerOk: false, code: 'INVALID_PROVIDER_CONFIG', error: detail, detail });
            return true;
          }
        }
      }
      submittedKey = apiKey ?? null;
      const result = await verifyProviderConnectivity({
        providerKind,
        baseUrl,
        apiKey,
        model: typeof body.model === 'string' ? body.model : undefined,
        verifyInference: body.verifyInference === true,
        workspaceDir: typeof body.workspaceDir === 'string' ? body.workspaceDir : undefined,
        timeoutMs: typeof body.timeoutMs === 'number' ? body.timeoutMs : undefined,
        fetchImpl: ctx.fetchImpl,
        env: ctx.env,
        config: ctx.config,
      });
      sendJson(res, result.httpStatus, result.payload);
      return true;
    } catch (err: unknown) {
      return sendOnboardingCaughtError(res, err, 'VERIFY_PROVIDER_ERROR', submittedKey);
    } finally {
      submittedKey = null;
    }
  }

  // 1c. POST /api/onboarding/cli-models (L0/L1/L2 progressive CLI model catalog)
  if (pathname === '/api/onboarding/cli-models') {
    return await handleOnboardingCliModelsRoute(r);
  }

  // 1d. POST/GET /api/onboarding/cli-action* (controlled in-app CLI install & login runner)
  if (pathname === '/api/onboarding/cli-action' || pathname.startsWith('/api/onboarding/cli-action/')) {
    return await handleOnboardingCliActionRoutes(r);
  }

  // 2. GET / POST / PUT /api/settings/provider-keys
  if (pathname === '/api/settings/provider-keys') {
    if (method === 'GET') {
      if (!admitAuth(ctx, req, res, 'owner')) return true;
      if (managed) {
        sendJson(res, 200, { ok: true, managedRuntime: true, providers: [] });
        return true;
      }
      const providers = readRedactedProviderCredentials(ctx.config.providerKeysPath, ctx.env);
      sendJson(res, 200, { ok: true, providers });
      return true;
    }
    if (!admitRoute(r, ['POST', 'PUT'], 'owner')) return true;
    if (managed) {
      const msg = '托管在线工作台不支持修改模型服务商密钥';
      sendError(res, 403, 'FORBIDDEN', msg, { message: msg });
      return true;
    }
    let submittedKey: string | null = null;
    try {
      const body = await readJsonBody(req, Math.min(ctx.config.maxBodyBytes, 128 * 1024));
      submittedKey = nonEmpty(body.apiKey) ?? null;
      return await executeCustomApiProviderSave(ctx, body, res, submittedKey);
    } catch (err: unknown) {
      return sendOnboardingCaughtError(res, err, 'ONBOARDING_ERROR', submittedKey);
    } finally {
      submittedKey = null;
    }
  }

  // 3. DELETE /api/settings/provider-keys/:provider
  const deleteMatch = /^\/api\/settings\/provider-keys\/([^/]+)$/.exec(pathname);
  if (deleteMatch) {
    if (!admitRoute(r, ['DELETE'], 'owner')) return true;
    if (managed) {
      const msg = '托管在线工作台不支持修改模型服务商密钥';
      sendError(res, 403, 'FORBIDDEN', msg, { message: msg });
      return true;
    }
    try {
      assertOriginCsrfHeaders(req, { trustProxy: ctx.config.trustProxy });
      const decodedTarget = safeDecodeURIComponent(deleteMatch[1]!);
      const provider = normalizeCanonicalProvider(decodedTarget);
      if (!provider) {
        sendError(res, 400, 'BAD_REQUEST', 'Unknown provider (expected openai|anthropic|gemini|custom)');
        return true;
      }
      const rawQueryProfileId = r.url.searchParams.get('profileId');
      const requestedProfileId =
        provider === 'custom' && rawQueryProfileId !== null
          ? normalizeCustomProfileKey(rawQueryProfileId)
          : undefined;
      if (provider === 'custom' && rawQueryProfileId !== null && nonEmpty(rawQueryProfileId) && !requestedProfileId) {
        sendError(res, 400, 'BAD_REQUEST', 'Invalid custom profileId');
        return true;
      }
      const { removed, remainingProviders } = await withRuntimeSettingsSyncQueue(ctx, async () => {
        const removal = await withSettingsWriteQueue(ctx, () =>
          ctx.config.providerKeysPath
            ? removeProviderKeyFile(
                ctx.config.providerKeysPath,
                provider,
                ctx.env ?? process.env,
                requestedProfileId,
              )
            : undefined,
        );
        const didRemove = Boolean(removal);
        const nextProviders = readRedactedProviderCredentials(ctx.config.providerKeysPath, ctx.env);
        if (
          removal &&
          (!nextProviders.some((p) => p.provider === provider && p.configured) ||
            removal.removedActiveCustomProfile)
        ) {
          await reconcileDeletedProvider(ctx, provider, removal);
        }
        invalidateResponseCacheDomain(ctx.store, 'bootstrap');
        if (didRemove) publishSettingsUpdated(ctx, ['credentials']);
        return { removed: didRemove, remainingProviders: nextProviders };
      });
      sendJson(res, 200, {
        ok: true,
        provider,
        ...(requestedProfileId ? { profileId: requestedProfileId } : {}),
        removed,
        providers: remainingProviders,
      });
      return true;
    } catch (err: unknown) {
      return sendOnboardingCaughtError(res, err, 'ONBOARDING_ERROR');
    }
  }

  return false;
}

function defaultModelForOfficialGatewayProvider(
  provider: CanonicalApiProvider,
  baseUrl?: string,
): string | undefined {
  const effectiveProvider = baseUrl ? inferProviderFromBaseUrl(baseUrl) : provider;
  if (effectiveProvider === 'openai' || effectiveProvider === 'anthropic' || effectiveProvider === 'gemini') {
    return OFFICIAL_PROVIDER_DEFAULT_MODELS[effectiveProvider];
  }
  return undefined;
}

async function discoverLoopbackLocalModel(
  baseUrl: string,
  fetchImpl?: typeof fetch,
  env?: NodeJS.ProcessEnv,
): Promise<string | undefined> {
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    return undefined;
  }
  const preflight = await runProbeSsrfPreflight(parsed, Date.now() + 600, { fetchImpl, env });
  if (!preflight.ok) {
    if (preflight.kind === 'host_blocked' || preflight.kind === 'dns_blocked') {
      throw makeOnboardingError(400, 'BAD_REQUEST', `Local model discovery blocked (SSRF protection): ${preflight.reason}`);
    }
    return undefined;
  }
  await using transport = await createPinnedFetch(preflight.pin, fetchImpl, { env });
  const trimmed = baseUrl.replace(/\/+$/, '');
  const { candidateTargets } = buildProviderProbeTargets('openai', trimmed, parsed);
  const candidates = [...candidateTargets.map((t) => t.url), `${parsed.origin}/api/tags`];
  for (const url of candidates) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 600);
    timer.unref?.();
    try {
      const res = await transport.fetchFn(url, {
        method: 'GET',
        headers: { accept: 'application/json' },
        redirect: 'manual',
        signal: controller.signal,
      });
      if (!res.ok) continue;
      const body = await res.json().catch(() => null);
      const firstModel = extractModelsFromProviderResponse(body, 'custom')[0];
      if (firstModel) return firstModel;
    } catch {
      // Best-effort loopback discovery only
    } finally {
      clearTimeout(timer);
    }
  }
  return undefined;
}

async function executeCustomApiProviderSave(
  ctx: RouteContext,
  body: Record<string, unknown>,
  res: RouteRequest['res'],
  apiKey: string | null,
): Promise<boolean> {
  const apiKeyEnv = nonEmpty(body.apiKeyEnv);
  if (apiKeyEnv) {
    const envCheck = validateProviderApiKeyEnv(apiKeyEnv);
    if (!envCheck.ok) {
      sendError(res, 400, 'BAD_REQUEST', envCheck.error);
      return true;
    }
  }

  const hasBaseUrlField =
    Object.prototype.hasOwnProperty.call(body, 'baseUrl') ||
    Object.prototype.hasOwnProperty.call(body, 'providerBaseUrl');
  const rawBaseUrlVal = Object.prototype.hasOwnProperty.call(body, 'baseUrl')
    ? body.baseUrl
    : body.providerBaseUrl;
  const clearBaseUrl =
    hasBaseUrlField &&
    (rawBaseUrlVal === null || (typeof rawBaseUrlVal === 'string' && rawBaseUrlVal.trim() === ''));

  let normalizedBaseUrl: string | undefined;
  let isLoopbackBaseUrl = false;
  if (hasBaseUrlField && !clearBaseUrl) {
    if (typeof rawBaseUrlVal !== 'string') {
      sendError(res, 400, 'BAD_REQUEST', 'baseUrl must be a string or null');
      return true;
    }
    const checked = validateProviderBaseUrl(rawBaseUrlVal);
    if (!checked.ok) {
      sendError(res, 400, 'BAD_REQUEST', checked.error);
      return true;
    }
    normalizedBaseUrl = checked.normalized;
    isLoopbackBaseUrl = checked.isLoopback;
  }

  const rawProvider = body.provider ?? body.protocol ?? body.providerKind;
  const hasProviderField = body.provider !== undefined || body.protocol !== undefined || body.providerKind !== undefined;
  const normalizedProvider = normalizeCanonicalProvider(rawProvider);
  if (hasProviderField && !normalizedProvider) {
    sendError(res, 400, 'BAD_REQUEST', 'Unknown provider (expected openai|anthropic|gemini|custom)');
    return true;
  }
  const provider = normalizedProvider ?? (normalizedBaseUrl ? inferProviderFromBaseUrl(normalizedBaseUrl) : 'openai');
  const hasApiModeField = Object.prototype.hasOwnProperty.call(body, 'apiMode');
  const clearApiMode =
    body.clearApiMode === true ||
    (hasApiModeField &&
      (body.apiMode === null || (typeof body.apiMode === 'string' && body.apiMode.trim() === '')));
  const apiMode = clearApiMode ? undefined : normalizeProviderApiMode(body.apiMode);
  if (normalizedBaseUrl && (provider === 'openai' || provider === 'custom') && apiMode !== 'anthropic') {
    normalizedBaseUrl = normalizeOpenAiBaseUrl(normalizedBaseUrl);
  }

  const providerKeysPath = ctx.config.providerKeysPath;
  if (!providerKeysPath) {
    sendError(res, 500, 'INTERNAL_ERROR', 'providerKeysPath is not configured');
    return true;
  }

  const rawProfileIdInput = provider === 'custom' ? nonEmpty(body.profileId) : undefined;
  const requestedProfileId = rawProfileIdInput ? normalizeCustomProfileKey(rawProfileIdInput) : undefined;
  if (rawProfileIdInput && !requestedProfileId) {
    sendError(res, 400, 'BAD_REQUEST', 'Invalid custom profileId');
    return true;
  }

  const { doc: existingDoc } = readProviderKeysDocStrictSync(providerKeysPath);
  const existingBlock =
    provider === 'custom'
      ? requestedProfileId
        ? existingDoc.customProfiles?.[requestedProfileId]
        : (existingDoc.customProfiles?.[existingDoc.activeCustomProfile ?? 'custom'] ??
            findProviderBlock(existingDoc.providers, 'custom'))
      : findProviderBlock(existingDoc.providers, provider);
  const { apiKey: existingKey, apiKeyEnv: existingEnv, baseUrl: existingBaseUrl } = primaryCredential(existingBlock);
  const existingUrlCheck = existingBaseUrl ? validateProviderBaseUrl(existingBaseUrl) : null;
  // An edit can inherit a URL saved before host validation was enforced.
  if (!hasBaseUrlField && existingUrlCheck && !existingUrlCheck.ok) {
    sendError(res, 400, 'BAD_REQUEST', existingUrlCheck.error);
    return true;
  }
  const providerHint = nonEmpty(body.providerKind) ?? nonEmpty(body.provider) ?? nonEmpty(body.protocol);
  const allowKeylessLocal = Boolean(
    normalizedBaseUrl && (isLoopbackBaseUrl || isKeylessLocalProviderTarget(normalizedBaseUrl, providerHint)),
  );
  const existingIsKeylessPlaceholder =
    (existingKey === 'ollama' || existingKey === 'lm-studio') &&
    Boolean(
      existingUrlCheck?.ok &&
        (existingUrlCheck.isLoopback || isKeylessLocalProviderTarget(existingUrlCheck.normalized)),
    );
  // R3-P1-01: NEVER inherit credentials across different target origins (or onto a local/LAN keyless model from a cloud relay).
  const sameOriginAsExisting = originsMatchForKeyInheritance(
    provider,
    existingBaseUrl,
    normalizedBaseUrl,
    clearBaseUrl,
  );
  const hasExistingCreds =
    sameOriginAsExisting &&
    Boolean((existingKey && (allowKeylessLocal || !existingIsKeylessPlaceholder)) || existingEnv);

  if (!apiKey && !apiKeyEnv && !allowKeylessLocal && !hasExistingCreds) {
    sendError(res, 400, 'BAD_REQUEST', 'apiKey or apiKeyEnv is required');
    return true;
  }

  const effectiveApiKey =
    apiKey ?? (!apiKeyEnv && allowKeylessLocal && !hasExistingCreds ? 'ollama' : undefined);

  const setAsRuntime = body.setAsRuntime === undefined || body.setAsRuntime === true;
  const stageOnly = !setAsRuntime && body.stage === true;
  if (!setAsRuntime && !stageOnly) {
    assertProviderEndpointEditAllowed(ctx, existingDoc, {
      provider,
      ...(requestedProfileId ? { profileId: requestedProfileId } : {}),
      baseUrl: normalizedBaseUrl,
      clearBaseUrl,
    });
  }
  const targetBaseUrl = normalizedBaseUrl ?? (clearBaseUrl ? undefined : existingBaseUrl);
  if (apiKeyEnv) {
    const targetEnvErr = findDisallowedProviderApiKeyEnvTargetReason(
      apiKeyEnv,
      provider,
      targetBaseUrl,
      ctx.env ?? process.env,
    );
    if (targetEnvErr) {
      sendError(res, 400, 'BAD_REQUEST', targetEnvErr);
      return true;
    }
  }
  const sameEndpoint = endpointsMatchForApiModeInheritance(provider, existingBaseUrl, normalizedBaseUrl, clearBaseUrl);
  const clearModel = body.clearModel === true;
  const explicitModel = clearModel ? undefined : nonEmpty(body.model);
  let model = explicitModel;
  const shouldRediscoverKeylessPlaceholder =
    body.probe === true && existingIsKeylessPlaceholder && !apiKey && !apiKeyEnv;
  if (!clearModel) {
    if (!model && sameOriginAsExisting && !shouldRediscoverKeylessPlaceholder) {
      model = nonEmpty(existingBlock?.model);
    }
    if (!model && allowKeylessLocal && normalizedBaseUrl) {
      model = await discoverLoopbackLocalModel(normalizedBaseUrl, ctx.fetchImpl, ctx.env);
    }
    // A relay's hostname does not identify the selected provider; preserve saved model across same-origin path updates.
    if (!model && sameOriginAsExisting) {
      model = nonEmpty(existingBlock?.model);
    }
    model ??= defaultModelForOfficialGatewayProvider(
      provider,
      setAsRuntime && provider !== 'custom' ? undefined : targetBaseUrl,
    );
  }
  const rawWorkspaceDir = nonEmpty(body.workspaceDir);
  const workspaceDir =
    setAsRuntime && rawWorkspaceDir
      ? await ensureAndCanonicalizeWorkspaceDir(rawWorkspaceDir, ctx.env, ctx.config)
      : rawWorkspaceDir;
  const settingsPatch: Record<string, unknown> | null = setAsRuntime
    ? {
        onboardingCompleted: true,
        ...onboardingConcurrency(body),
        rootRuntime: 'api',
        projectRuntime: 'api',
        providerKind: provider,
        activeProviderKind: provider,
        providerBaseUrl: targetBaseUrl,
        'model.root': model,
        defaultModel: model,
        ...(workspaceDir ? { workspaceDir } : {}),
      }
    : null;
  if (settingsPatch) validateNonSecretSettingsPatch(settingsPatch);

  let probe: ProviderEndpointProbeResult | undefined;
  if (body.probe === true) {
    const probeBaseUrl = targetBaseUrl;
    if (probeBaseUrl) {
      const envRefName = apiKeyEnv ?? (hasExistingCreds ? existingEnv : undefined);
      const effectiveEnv = ctx.env ?? process.env;
      if (!effectiveApiKey && envRefName) {
        const probeEnvErr = findDisallowedEnvKeyProbeTargetReason(envRefName, probeBaseUrl, effectiveEnv);
        if (probeEnvErr) {
          sendError(res, 400, 'BAD_REQUEST', probeEnvErr);
          return true;
        }
      }
      const probeKey =
        effectiveApiKey ??
        (envRefName && validateProviderApiKeyEnv(envRefName).ok ? nonEmpty(effectiveEnv[envRefName]) : undefined) ??
        (hasExistingCreds ? existingKey : undefined);
      const probeApiMode = clearApiMode
        ? undefined
        : apiMode ?? (sameEndpoint ? normalizeProviderApiMode(existingBlock?.apiMode) : undefined);
      probe = await probeProviderEndpoint({
        provider,
        baseUrl: probeBaseUrl,
        ...(probeKey ? { apiKey: probeKey } : {}),
        ...(probeApiMode ? { apiMode: probeApiMode } : {}),
        ...(explicitModel ? { model: explicitModel } : model ? { fallbackModel: model } : {}),
        fetchImpl: ctx.fetchImpl,
        env: ctx.env,
      });
      if (!probe.ok && (probe.blockedBy || body.saveOnProbeFailure !== true)) {
        sendJson(res, 422, {
          ok: false,
          code: 'PROBE_FAILED',
          error: sanitizeErrorText(probe.detail, apiKey),
          probe,
        });
        return true;
      }
    }
  }

  const effectiveSavedBaseUrl =
    probe?.ok && probe.verifiedBaseUrl && probe.verifiedBaseUrl !== targetBaseUrl && !clearBaseUrl
      ? probe.verifiedBaseUrl
      : normalizedBaseUrl;
  if (settingsPatch && effectiveSavedBaseUrl) {
    settingsPatch.providerBaseUrl = effectiveSavedBaseUrl;
  }

  const entry: ProviderKeyEntry = {
    provider,
    ...(requestedProfileId ? { profileId: requestedProfileId } : {}),
    ...(effectiveApiKey ? { apiKey: effectiveApiKey } : {}),
    ...(apiKeyEnv ? { apiKeyEnv } : {}),
    ...(effectiveSavedBaseUrl ? { baseUrl: effectiveSavedBaseUrl } : {}),
    ...(clearBaseUrl ? { clearBaseUrl: true } : {}),
    ...(apiMode ? { apiMode } : {}),
    ...(clearApiMode ? { clearApiMode: true } : {}),
    ...(model ? { model } : {}),
    ...(clearModel ? { clearModel: true } : {}),
  };
  if (stageOnly) {
    const { stagingId, summary, providers } = await withRuntimeSettingsSyncQueue(ctx, () =>
      withSettingsWriteQueue(ctx, () => {
        const staged = stageProviderKeyFile(providerKeysPath, entry);
        return {
          ...staged,
          providers: readRedactedProviderCredentials(providerKeysPath, ctx.env),
        };
      }),
    );
    sendJson(res, 200, {
      ok: true,
      staged: true,
      stagingId,
      provider,
      credential: summary,
      ...(probe ? { probe } : {}),
      providers,
    });
    return true;
  }

  const saved = await withRuntimeSettingsSyncQueue(ctx, async () => {
    let prevKeyFileRaw: string | null = null;
    let hadKeyFileBefore = false;
    const upserted = await withSettingsWriteQueue(ctx, async () => {
      if (settingsPatch) {
        try {
          const st = await fsp.lstat(providerKeysPath);
          if (!st.isSymbolicLink() && st.isFile()) {
            prevKeyFileRaw = await fsp.readFile(providerKeysPath, 'utf8');
            hadKeyFileBefore = true;
          }
        } catch {
          hadKeyFileBefore = false;
        }
      }
      return upsertProviderKeyFile(ctx, providerKeysPath, {
        ...entry,
        setActive: setAsRuntime,
      });
    });

    if (settingsPatch) {
      const previous = readMergedSettings(ctx);
      clearWorkerOnTargetChange(previous, settingsPatch);
      const prevPolicyDefault = ctx.config.policyStore?.getSnapshot({ force: true }).policy.defaultModel;
      const syncPatch = model ? settingsPatch : { ...settingsPatch, clearDefaultModel: true };
      await syncAndPersistSettings(ctx, settingsPatch, syncPatch, async () => {
        try {
          if (hadKeyFileBefore && prevKeyFileRaw !== null) {
            writeProviderKeysRawAtomicSync(providerKeysPath, prevKeyFileRaw);
          } else if (!hadKeyFileBefore) {
            await fsp.rm(providerKeysPath, { force: true });
          }
        } catch {
          // Best-effort provider-keys rollback
        }
        invalidateResponseCacheDomain(ctx.store, 'bootstrap');
      });
      await withSettingsWriteQueue(ctx, () => {
        syncDefaultWorkerModel(ctx, previous, formatApiWorkerModel(provider, model), prevPolicyDefault);
        syncNodeSetupPolicyBestEffort(ctx, {
          runtime: 'api',
          model: model ?? null,
          baseUrl: effectiveSavedBaseUrl ?? targetBaseUrl ?? null,
        });
      });
    }
    return upserted;
  });

  sendJson(res, 200, {
    ok: true,
    credential: saved,
    ...(setAsRuntime ? { rootRuntime: 'api', projectRuntime: 'api', onboardingCompleted: true } : {}),
    ...(probe ? { probe } : {}),
    providers: readRedactedProviderCredentials(providerKeysPath, ctx.env),
  });
  return true;
}
