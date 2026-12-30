import fs from 'node:fs';
import os from 'node:os';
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
} = shared;

import type {
  SetupRuntimeChoice, SetupApiProvider, SetupApiMode, LeafDoctorCheck, LeafDoctorApiProviderInfo, LeafDoctorCliInfo,
  LeafDoctorLocalModelInfo, LeafDoctorPerfHistogram, LeafDoctorGatewayPerf, LeafDoctorReport, RunLeafDoctorOptions,
  RunLeafSetupOptions, LeafSetupResult, DoctorSetupCliIoOptions, LocalRuntime,
} from './shared.ts';

import {
  type ParsedProviderKeysFile, type RealApiProviderKind, EMPTY_KEYS_FILE,
  parseProviderApiMode, readProviderKeysFile,
} from '../../../runner/src/index.ts';
import {
  type VendorEnvRule, type LocalModelId, storageProviderEnvSpecs, vendorEnvRules, matchVendorEnvRule,
  matchesHostSuffix, matchOfficialProviderHost, localModelById, localModels, localModelByPlaceholder, localModelByPort,
  isLocalModelPlaceholderKey, type ProviderStorageKind,
} from '../../../platform/src/provider-descriptors.ts';
import type { ActorRecord } from '../../../kernel/src/index.ts';

export const OFFICIAL_ENV_PREFIXES_BY_KIND: ReadonlyMap<RealApiProviderKind, readonly string[]> = (() => {
  const byKind = new Map<RealApiProviderKind, string[]>();
  for (const rule of SETUP_VENDOR_ENV_ORIGIN_RULES) {
    if (!rule.officialKind) continue;
    const list = byKind.get(rule.officialKind) ?? [];
    list.push(rule.envPrefix);
    byKind.set(rule.officialKind, list);
  }
  return byKind;
})();

export function resolveApiProviderEnvVarName(kind: RealApiProviderKind, env: NodeJS.ProcessEnv): string | undefined {
  const spec = storageProviderEnvSpecs[kind];
  if (kind === 'custom') {
    for (const keyVar of spec.primaryKeyVars) {
      if (nonEmpty(env[keyVar])) return keyVar;
    }
    if (nonEmpty(env[spec.poolKeyVar])) return spec.poolKeyVar;
    for (const keyVar of spec.fallbackKeyVars ?? []) {
      if (nonEmpty(env[keyVar])) return keyVar;
    }
    return undefined;
  }
  for (const envName of OFFICIAL_ENV_PREFIXES_BY_KIND.get(kind) ?? spec.primaryKeyVars) {
    if (nonEmpty(env[envName])) return envName;
  }
  if (nonEmpty(env[spec.poolKeyVar])) return spec.poolKeyVar;
  return undefined;
}

export function findDisallowedSetupApiKeyEnvTargetReason(
  envName: string,
  kind: RealApiProviderKind,
  targetBaseUrl: string | undefined,
  env: NodeJS.ProcessEnv,
): string | null {
  const check = validateProviderApiKeyEnv(envName);
  if (!check.ok) return check.error;
  const matchedRule = matchVendorEnvRule(check.name, SETUP_VENDOR_ENV_ORIGIN_RULES);
  if (!matchedRule) return null;
  if (!targetBaseUrl) {
    if (matchedRule.officialKind === kind || (matchedRule.allowLoopback === true && kind === 'custom')) {
      return null;
    }
    return `vendor environment variable "${check.name}" cannot be bound to provider "${kind}" without a matching official --base-url (use a dedicated uppercase *_API_KEY or *_KEY variable name such as CUSTOM_KEY)`;
  }
  let parsed: URL;
  try {
    parsed = new URL(targetBaseUrl);
  } catch {
    return 'invalid target baseUrl';
  }
  const host = parsed.hostname.toLowerCase();
  const isLoopback = host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
  if (matchedRule.allowLoopback && isLoopback) return null;
  if (parsed.protocol === 'https:' && (!parsed.port || parsed.port === '443')) {
    if (
      (matchedRule.officialKind && inferApiProvider({ baseUrl: parsed.origin }) === matchedRule.officialKind) ||
      matchedRule.allowedHostSuffixes.some((suffix) => matchesHostSuffix(host, suffix))
    ) {
      return null;
    }
  }
  const configuredBaseUrlVars = [...(matchedRule.baseUrlEnvs ?? []), storageProviderEnvSpecs.custom.baseUrlVar];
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
  return `vendor environment variable "${check.name}" is restricted to its official origin and cannot be sent to "${redactSecrets(parsed.origin)}" (use a dedicated uppercase *_API_KEY or *_KEY variable name such as CUSTOM_KEY)`;
}

export function inspectProviderCredentials(
  providerKeysPath: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): {
  providers: LeafDoctorApiProviderInfo[];
  defaultProvider?: SetupApiProvider;
  fileData: ParsedProviderKeysFile;
  fileExists: boolean;
  fileValid: boolean;
  fileError?: string;
  insecureMode?: number;
  rejectedEnvByKind: ReadonlyMap<RealApiProviderKind, { envName: string; reason: string }>;
} {
  let fileExists = false;
  let fileValid = true;
  let fileError: string | undefined;
  let insecureMode: number | undefined;

  const docRes = readJsonObjectSafe(providerKeysPath);
  const hasInvalidProvidersField =
    docRes.exists &&
    docRes.ok &&
    docRes.data.providers !== undefined &&
    (typeof docRes.data.providers !== 'object' ||
      docRes.data.providers === null ||
      Array.isArray(docRes.data.providers));
  fileExists = docRes.exists;
  fileValid = docRes.ok && !hasInvalidProvidersField;
  fileError =
    docRes.error ??
    (hasInvalidProvidersField ? 'Invalid "providers" field (expected JSON object)' : undefined);

  if (fileExists && platform !== 'win32') {
    try {
      const st = fs.lstatSync(providerKeysPath);
      const mode = st.mode & 0o777;
      if ((mode & 0o077) !== 0) insecureMode = mode;
    } catch {
      // ignore stat race
    }
  }

  const fileData: ParsedProviderKeysFile =
    docRes.exists && fileValid ? readProviderKeysFile(providerKeysPath, env) : EMPTY_KEYS_FILE;

  // Extract raw apiKeyEnv metadata from file blocks (for display, unset-env & rejected-env diagnostics).
  const fileEnvRefByKind = new Map<RealApiProviderKind, { activeEnv?: string; unsetEnv?: string }>();
  const rejectedEnvByKind = new Map<RealApiProviderKind, { envName: string; reason: string }>();
  if (docRes.exists && docRes.ok) {
    const rawProviders = docRes.data.providers;
    if (rawProviders && typeof rawProviders === 'object' && !Array.isArray(rawProviders)) {
      for (const [rawKey, rawBlock] of Object.entries(rawProviders as Record<string, unknown>)) {
        const kind = PROVIDER_KIND_ALIASES[rawKey.trim().toLowerCase()];
        if (!kind || !rawBlock || typeof rawBlock !== 'object' || Array.isArray(rawBlock)) continue;
        const block = rawBlock as Record<string, unknown>;
        const slots = Array.isArray(block.slots)
          ? (block.slots.filter((s) => s && typeof s === 'object' && !Array.isArray(s)) as Record<string, unknown>[])
          : [];
        const blockBaseUrl = nonEmpty(block.baseUrl);
        const envRefs: Array<{ ref: string; targetBaseUrl?: string }> = [];
        for (const slot of slots) {
          const ref = nonEmpty(slot.apiKeyEnv);
          if (ref) envRefs.push({ ref, targetBaseUrl: nonEmpty(slot.baseUrl) ?? blockBaseUrl });
        }
        const blockRef = nonEmpty(block.apiKeyEnv);
        if (blockRef) envRefs.push({ ref: blockRef, targetBaseUrl: blockBaseUrl });

        const allowedRefs: string[] = [];
        for (const item of envRefs) {
          const disallowedReason = findDisallowedSetupApiKeyEnvTargetReason(
            item.ref,
            kind,
            item.targetBaseUrl,
            env,
          );
          if (disallowedReason) {
            if (!rejectedEnvByKind.has(kind)) {
              rejectedEnvByKind.set(kind, { envName: item.ref, reason: disallowedReason });
            }
          } else {
            allowedRefs.push(item.ref);
          }
        }
        const activeEnv = allowedRefs.find((r) => Boolean(nonEmpty(env[r])));
        const unsetEnv = allowedRefs.find((r) => !nonEmpty(env[r]));
        const prev = fileEnvRefByKind.get(kind);
        fileEnvRefByKind.set(kind, {
          activeEnv: prev?.activeEnv ?? activeEnv,
          unsetEnv: prev?.unsetEnv ?? unsetEnv,
        });
      }
    }
  }

  const providers: LeafDoctorApiProviderInfo[] = [];
  for (const kind of CANONICAL_API_PROVIDERS) {
    const resolved = readProviderEnvForKind(kind, env, fileData);
    const fileEntry = fileData.byKind.get(kind);
    const envRef = fileEnvRefByKind.get(kind);

    // Avoid duplicating a phantom env-only `custom` entry when only OPENAI_API_KEY + official OPENAI_BASE_URL are set.
    const customSpec = storageProviderEnvSpecs.custom;
    if (
      kind === 'custom' &&
      !fileEntry &&
      resolved.hasEnvCreds &&
      !customSpec.primaryKeyVars.some((name) => nonEmpty(env[name])) &&
      !nonEmpty(env[customSpec.poolKeyVar]) &&
      !nonEmpty(env[customSpec.baseUrlVar])
    ) {
      const openAiBase = nonEmpty(env[storageProviderEnvSpecs.openai.baseUrlVar]);
      if (openAiBase && originsMatchForKeyInheritance('openai', undefined, openAiBase, false)) {
        continue;
      }
    }

    if (resolved.hasCreds) {
      // Exact parity with @leaf/runner: env credentials override or supplement an unset file entry.
      const fromFile = Boolean(fileEntry?.hasCreds && !resolved.hasEnvCreds);
      const apiKeyEnv = fromFile ? envRef?.activeEnv : resolveApiProviderEnvVarName(kind, env);
      providers.push({
        provider: kind,
        configured: true,
        source: fromFile ? 'provider-keys.json' : 'env',
        ...(resolved.apiKey ? { keyFingerprint: maskApiKey(resolved.apiKey) } : {}),
        ...(apiKeyEnv ? { apiKeyEnv } : {}),
        ...(resolved.baseUrl ? { baseUrl: redactSecrets(resolved.baseUrl) } : {}),
        ...(resolved.apiMode ? { apiMode: resolved.apiMode } : {}),
      });
    } else if (fileEntry || envRef?.unsetEnv || rejectedEnvByKind.has(kind)) {
      const rejectedEnv = rejectedEnvByKind.get(kind);
      providers.push({
        provider: kind,
        configured: false,
        source: 'provider-keys.json',
        ...((envRef?.unsetEnv ?? rejectedEnv?.envName)
          ? { apiKeyEnv: envRef?.unsetEnv ?? rejectedEnv?.envName }
          : {}),
        ...(fileEntry?.baseUrl ? { baseUrl: redactSecrets(fileEntry.baseUrl) } : {}),
        ...(fileEntry?.apiMode ? { apiMode: fileEntry.apiMode } : {}),
      });
    }
  }

  return {
    providers,
    ...(fileData.defaultProvider ? { defaultProvider: fileData.defaultProvider } : {}),
    fileData,
    fileExists,
    fileValid,
    ...(fileError ? { fileError } : {}),
    ...(insecureMode !== undefined ? { insecureMode } : {}),
    rejectedEnvByKind,
  };
}

export function validateHttpUrlFlag(
  raw: string,
  flagName: string,
): { ok: true; normalized: string; isLoopback: boolean } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false, error: `${flagName} must be a non-empty http(s) URL` };
  if (/[\s\x00-\x1f\x7f]/.test(trimmed)) {
    return { ok: false, error: `${flagName} must not contain whitespace or control characters` };
  }
  const isGatewayFlag =
    flagName === '--gateway-url' || flagName === 'LEAF_GATEWAY_URL' || flagName === 'LEAF_GATEWAY_BASE_URL';
  const target = isGatewayFlag ? normalizeGatewayConnectUrl(trimmed) : trimmed;
  let parsed: URL;
  try {
    parsed = new URL(target);
  } catch {
    return { ok: false, error: `Invalid ${flagName} "${trimmed}" (expected http:// or https:// URL)` };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, error: `${flagName} protocol must be http: or https: (got ${parsed.protocol})` };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: `${flagName} must not embed credentials` };
  }
  if (parsed.search || parsed.hash) {
    return { ok: false, error: `${flagName} must not include query strings or URL fragments` };
  }
  const blockedReason = findBlockedProviderAddressReason(parsed.hostname);
  if (blockedReason) {
    return { ok: false, error: `${flagName} host is forbidden: ${blockedReason}` };
  }
  const host = parsed.hostname.toLowerCase();
  const isLoopback = host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
  return { ok: true, normalized: target.replace(/\/+$/, ''), isLoopback };
}

export function isGeminiOpenAiCompatPath(pathname: string): boolean {
  return /\/openai(?:\/|$)/i.test(pathname);
}

export function classifyApiKeyPrefix(
  rawKey: string,
): { readonly kind: 'recognized'; readonly provider: SetupApiProvider } | { readonly kind: 'unrecognized'; readonly hint?: string } {
  const trimmed = rawKey.trim();
  if (trimmed.startsWith('sk-ant-')) {
    return { kind: 'recognized', provider: 'anthropic' };
  }
  if (trimmed.startsWith('AIza')) {
    return { kind: 'recognized', provider: 'gemini' };
  }
  if (trimmed.startsWith('sk-or-')) {
    return {
      kind: 'unrecognized',
      hint: 'OpenRouter key prefix "sk-or-*" detected; pass `--provider custom --base-url https://openrouter.ai/api/v1 --model <model-id>`',
    };
  }
  if (trimmed.startsWith('sk-')) {
    return { kind: 'recognized', provider: 'openai' };
  }
  return { kind: 'unrecognized' };
}

export function inferApiProvider(opts: {
  explicit?: SetupApiProvider;
  baseUrl?: string;
  apiKey?: string;
  apiKeyEnv?: string;
  model?: string;
}): SetupApiProvider {
  if (opts.explicit) return opts.explicit;
  if (opts.baseUrl) {
    try {
      const parsed = new URL(opts.baseUrl);
      const matched = matchOfficialProviderHost(parsed.hostname);
      if (matched === 'gemini') {
        // Native Gemini official endpoints (`/`, `/v1`, `/v1beta`) infer `gemini` to match Desktop;
        // OpenAI-compatible endpoints (`/v1beta/openai`) stay on `custom` (OpenAI Chat wire mode).
        return isGeminiOpenAiCompatPath(parsed.pathname) ? 'custom' : 'gemini';
      }
      if (matched) return matched;
    } catch {
      // validated earlier
    }
    return 'custom';
  }
  if (opts.apiKey) {
    const classified = classifyApiKeyPrefix(opts.apiKey);
    if (classified.kind === 'recognized') {
      return classified.provider;
    }
  }
  const envUpper = opts.apiKeyEnv?.toUpperCase() ?? '';
  if (envUpper.startsWith('ANTHROPIC_')) return 'anthropic';
  if (envUpper.startsWith('GEMINI_') || envUpper.startsWith('GOOGLE_')) return 'gemini';
  if (envUpper.startsWith('OPENAI_')) return 'openai';
  const modelLower = opts.model?.trim().toLowerCase() ?? '';
  if (modelLower.startsWith('claude') || modelLower.startsWith('anthropic/')) return 'anthropic';
  if (modelLower.startsWith('gemini') || modelLower.startsWith('google/')) return 'gemini';
  return 'openai';
}

export function assertSafeParentDirForWriteSync(dir: string): void {
  try {
    const st = fs.lstatSync(dir);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new Error(`Refusing to write inside symlink or non-directory "${dir}"`);
    }
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return;
    throw err;
  }
}

export function assertRegularOrMissingConfigTargetSync(filePath: string): void {
  assertSafeParentDirForWriteSync(path.dirname(filePath));
  try {
    const st = fs.lstatSync(filePath);
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new Error(`Refusing to overwrite symlink or non-regular config file "${filePath}"`);
    }
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return;
    throw err;
  }
}

export interface CorruptSetupConfigEntry {
  readonly filePath: string;
  readonly basename: string;
  readonly error: string;
}

export function inspectCorruptSetupConfigFiles(opts: {
  providerKeysPath: string;
  settingsPath: string;
  policyPath: string;
  env: NodeJS.ProcessEnv;
}): CorruptSetupConfigEntry[] {
  const corrupt: CorruptSetupConfigEntry[] = [];

  const keysRes = readJsonObjectSafe(opts.providerKeysPath);
  const keysBadProviders =
    keysRes.exists &&
    keysRes.ok &&
    keysRes.data.providers !== undefined &&
    (typeof keysRes.data.providers !== 'object' ||
      keysRes.data.providers === null ||
      Array.isArray(keysRes.data.providers));
  if (keysRes.exists && (!keysRes.ok || keysBadProviders)) {
    corrupt.push({
      filePath: opts.providerKeysPath,
      basename: path.basename(opts.providerKeysPath),
      error: keysRes.error ?? 'invalid "providers" field',
    });
  }

  const settingsRes = readJsonObjectSafe(opts.settingsPath);
  if (settingsRes.exists && !settingsRes.ok) {
    corrupt.push({
      filePath: opts.settingsPath,
      basename: path.basename(opts.settingsPath),
      error: settingsRes.error ?? 'corrupt file',
    });
  }

  const policyRes = readJsonObjectSafe(opts.policyPath);
  if (policyRes.exists && !policyRes.ok) {
    corrupt.push({
      filePath: opts.policyPath,
      basename: path.basename(opts.policyPath),
      error: policyRes.error ?? 'corrupt file',
    });
  } else if (policyRes.exists && policyRes.ok) {
    const snap = new PolicyStore({
      policyFilePath: opts.policyPath,
      env: opts.env,
      warnStream: { write: () => true },
    }).getSnapshot();
    if (snap.lastError) {
      corrupt.push({
        filePath: opts.policyPath,
        basename: path.basename(opts.policyPath),
        error: redactSecrets(snap.lastError),
      });
    }
  }

  return corrupt;
}

export function applySettingsPatchInMemory(
  base: Record<string, unknown>,
  patch: Record<string, unknown>,
): Record<string, unknown> {
  for (const [k, v] of Object.entries(patch)) {
    const violation = findSecretViolation(v, k);
    if (violation) throw new Error(`Refusing to write secret to settings.json: ${violation}`);
  }
  const next: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) delete next[k];
    else next[k] = v;
  }
  return next;
}

export function writeSettingsPatchAtomic(settingsPath: string, patch: Record<string, unknown>): void {
  for (const [k, v] of Object.entries(patch)) {
    const violation = findSecretViolation(v, k);
    if (violation) throw new Error(`Refusing to write secret to settings.json: ${violation}`);
  }
  const dir = path.dirname(settingsPath);
  assertSafeParentDirForWriteSync(dir);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  assertSafeParentDirForWriteSync(dir);
  withFileLockSync(`${settingsPath}.lock`, () => {
    const existing = readJsonObjectSafe(settingsPath);
    if (existing.exists && !existing.ok) {
      throw new Error(
        `Refusing to overwrite invalid settings.json (${existing.error ?? 'corrupt file'})`,
      );
    }
    const next: Record<string, unknown> = { ...existing.data };
    for (const [k, v] of Object.entries(patch)) {
      if (v === undefined) delete next[k];
      else next[k] = v;
    }
    writeAtomicPrivateFileSync(settingsPath, `${JSON.stringify(next, null, 2)}\n`, {
      mode: 0o644,
      dirMode: 0o700,
      ensureDir: true,
      verifyParentStrict: true,
    });
  });
}

export function upsertSetupProviderKeyFile(
  providerKeysPath: string,
  entry: {
    provider: SetupApiProvider;
    onlyIfAbsent?: boolean;
    apiKey?: string;
    apiKeyEnv?: string;
    baseUrl?: string;
    clearBaseUrl?: boolean;
    apiMode?: SetupApiMode;
    model?: string;
  },
): void {
  upsertProviderKeyInFile(providerKeysPath, entry, {
    strictPermissions: false,
    setActive: true,
    onlyIfAbsent: Boolean(entry.onlyIfAbsent),
  });
}

export function setSetupDefaultProviderInKeyFile(providerKeysPath: string, provider: SetupApiProvider): boolean {
  return setDefaultProviderInKeyFile(providerKeysPath, provider, {
    strictPermissions: false,
    requireProviderEntry: false,
  });
}

export async function syncRunningRoots(
  options: {
    socketPath: string;
    timeoutMs: number;
    callerActorId?: string;
    authToken?: string | null;
    settings: Record<string, unknown>;
    rootRuntime: string;
    model: string | null;
    workspace: string | null;
  },
): Promise<boolean> {
  const { socketPath, timeoutMs, callerActorId, authToken, settings, rootRuntime, model, workspace } = options;
  const client = new KernelClient(socketPath, { authToken: authToken ?? null });
  let expired = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const apply = async () => {
    await client.connect();
    if (expired) {
      await client.close();
      return false;
    }
    const { actors } = await client.request<{ actors: Array<ActorRecord & { holdReason?: string | null }> }>({
      // Include held roots so setup can wake a root quarantined while no
      // runtime was configured. Terminal actors are still excluded by the
      // Kernel's activeOnly=false semantics.
      op: 'actor.list', callerActorId, filter: { kind: 'root', activeOnly: false },
    });
    const roots = actors.filter(a => a.kind === 'root' && a.id !== RELEASE_CANARY_ACTOR_ID);
    if (!roots.length) return false;
    let complete = true;
    for (const root of roots) {
      if (expired) return false;
      const overridden = resolveSettingsRuntimeMode(root, settings) !== rootRuntime;
      const patch = {
        ...(!overridden ? { model } : {}),
        ...(workspace ? { workDir: workspace } : {}),
      };
      if (overridden) complete = false;
      if (overridden && !workspace) continue;
      const { actor } = await client.request<{ actor: ActorRecord }>({
        op: 'actor.patch', callerActorId, actorId: root.id, patch,
      });
      if (actor.id !== root.id || actor.model !== model || (workspace && actor.workDir !== workspace)) {
        complete = false;
      }
      const holdReason = typeof root.holdReason === 'string' ? root.holdReason.trim().toLowerCase() : '';
      const setupHeld = root.status.trim().toLowerCase() === 'held' &&
        (holdReason === 'circuit_breaker' || /\bmodel_not_configured\b/i.test(root.statusLine ?? ''));
      if (setupHeld) {
        const resumed = await client.request<{ actorId: string; status: string }>({
          op: 'actor.resume', callerActorId, actorId: root.id,
        });
        if (resumed.actorId !== root.id || !['idle', 'running'].includes(resumed.status)) {
          complete = false;
        }
      }
    }
    return complete;
  };
  try {
    return await Promise.race([
      apply(),
      new Promise<boolean>(resolve => {
        timer = setTimeout(() => { expired = true; resolve(false); }, timeoutMs);
      }),
    ]);
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
    await client.close();
  }
}

export function assertNotSilentProductionOverwrite(opts: {
  explicitDataDir: boolean;
  force: boolean;
  dataDir: string;
  policyPath: string;
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
}): void {
  if (opts.explicitDataDir || opts.force) return;

  const inheritedEnvVar = nonEmpty(readEnvVar(opts.env, 'LEAF_DATA_DIR', opts.platform))
    ? 'LEAF_DATA_DIR'
    : nonEmpty(readEnvVar(opts.env, 'LEAF_POLICY_FILE', opts.platform))
      ? 'LEAF_POLICY_FILE'
      : nonEmpty(readEnvVar(opts.env, 'LEAF_POLICY_PATH', opts.platform))
        ? 'LEAF_POLICY_PATH'
        : undefined;
  if (!inheritedEnvVar) return;

  const policyRes = readJsonObjectSafe(opts.policyPath);
  if (!policyRes.exists || !policyRes.ok) return;

  const rawRevision = policyRes.data.revision;
  const hasHighRevision = typeof rawRevision === 'number' && Number.isFinite(rawRevision) && rawRevision > 1;
  const rawRuntimePolicy = policyRes.data.runtimePolicy;
  const hasRuntimePolicy =
    rawRuntimePolicy !== undefined &&
    rawRuntimePolicy !== null &&
    typeof rawRuntimePolicy === 'object' &&
    !Array.isArray(rawRuntimePolicy) &&
    Object.keys(rawRuntimePolicy as Record<string, unknown>).length > 0;

  if (!hasHighRevision && !hasRuntimePolicy) return;

  const reasons: string[] = [];
  if (hasHighRevision) reasons.push(`revision=${rawRevision}`);
  if (hasRuntimePolicy) reasons.push('runtimePolicy configured');
  throw new Error(
    `Refusing to silently overwrite initialized config in "${opts.dataDir}" (inherited from ${inheritedEnvVar}; ${opts.policyPath} has ${reasons.join(', ')}). Pass --data-dir "${opts.dataDir}" to confirm this target, --data-dir <other-dir> to isolate, or --force to overwrite.`,
  );
}

export const SETUP_PROJECT_MARKERS = [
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

export function normalizeSetupPathKey(p: string, platform: NodeJS.Platform): string {
  const resolved = path.resolve(p).replace(/[\\/]+$/, '') || p;
  return platform === 'win32' || platform === 'darwin' ? resolved.toLowerCase() : resolved;
}

export function isExistingSetupProjectDir(canonicalDir: string, homeDir: string, platform: NodeJS.Platform): boolean {
  const stopDirs = new Set<string>();
  for (const rawStop of [homeDir, os.homedir(), os.tmpdir()]) {
    if (!rawStop?.trim()) continue;
    stopDirs.add(normalizeSetupPathKey(rawStop, platform));
    const realStop = safeRealpath(rawStop);
    if (realStop) stopDirs.add(normalizeSetupPathKey(realStop, platform));
  }
  let current = path.resolve(canonicalDir);
  for (let depth = 0; depth < 12; depth += 1) {
    if (stopDirs.has(normalizeSetupPathKey(current, platform))) break;
    try {
      const st = fs.lstatSync(path.join(current, '.git'));
      if (st.isDirectory() || st.isFile()) return true;
    } catch {
      // continue walking up
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  for (const marker of SETUP_PROJECT_MARKERS) {
    try {
      if (fs.lstatSync(path.join(canonicalDir, marker)).isFile()) return true;
    } catch {
      // continue
    }
  }
  return false;
}

export function detectImplicitSetupProjectWorkspaceDir(opts: {
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  effectiveHomeDir: string;
  dataDir: string;
  settingsPath: string;
  policyPath: string;
  providerKeysPath: string;
}): string | null {
  if (readEnvVar(opts.env, 'LEAF_ISOLATED_INSTANCE', opts.platform)?.trim() === '1') return null;
  let rawCandidate = nonEmpty(readEnvVar(opts.env, 'LEAF_LAUNCH_CWD', opts.platform));
  if (!rawCandidate) {
    try {
      rawCandidate = nonEmpty(process.cwd());
    } catch {
      rawCandidate = undefined;
    }
  }
  if (!rawCandidate) return null;
  const canonical = resolveSafeWorkspaceDir(
    path.isAbsolute(rawCandidate) ? rawCandidate : path.resolve(rawCandidate),
    {
      home: opts.effectiveHomeDir,
      protectedDirs: [
        ...new Set([
          opts.dataDir,
          path.dirname(opts.settingsPath),
          path.dirname(opts.policyPath),
          path.dirname(opts.providerKeysPath),
        ]),
      ],
      exemptSubdirs: [path.join(opts.dataDir, 'workspace')],
    },
    { ensureExists: false, resolveCanonical: true },
  );
  if (!canonical) return null;
  if (isWithinLeafOwnRuntimeInstall(canonical, import.meta.url, opts.env, opts.platform)) return null;
  return isExistingSetupProjectDir(canonical, opts.effectiveHomeDir, opts.platform) ? canonical : null;
}
