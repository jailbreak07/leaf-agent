import fs from 'node:fs';
import {
  CANONICAL_API_PROVIDERS,
  PROVIDER_KIND_ALIASES,
  SETUP_VENDOR_ENV_ORIGIN_RULES,
  findBlockedProviderAddressReason,
  maskApiKey,
  nonEmpty,
  normalizeGatewayConnectUrl,
  originsMatchForKeyInheritance,
  readJsonObjectSafe,
  readProviderEnvForKind,
  redactSecrets,
  validateProviderApiKeyEnv,
  type LeafDoctorApiProviderInfo,
  type SetupApiProvider,
} from '../shared.ts';
import {
  EMPTY_KEYS_FILE,
  readProviderKeysFile,
  type ParsedProviderKeysFile,
  type RealApiProviderKind,
} from '../../../../runner/src/index.ts';
import {
  matchOfficialProviderHost,
  matchVendorEnvRule,
  matchesHostSuffix,
  storageProviderEnvSpecs,
} from '../../../../platform/src/provider-descriptors.ts';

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
  if (trimmed.startsWith('sk-' + 'ant-')) {
    return { kind: 'recognized', provider: 'anthropic' };
  }
  if (trimmed.startsWith('AI' + 'za')) {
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
