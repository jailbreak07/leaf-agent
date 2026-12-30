import {
  OFFICIAL_PROVIDER_DEFAULT_MODELS,
  extractPrimaryProviderCredential,
  extractProviderBlockSlots,
  findProviderBlock,
  maskProviderApiKeyFingerprint,
  normalizeCanonicalProviderKey,
  normalizeProviderEndpoint,
  normalizeProviderKeysApiMode,
  originsMatchForKeyInheritance,
  providerKeyDisplay,
  readProviderKeysDocumentSafeSync,
  readProviderKeysDocumentStrictSync,
  redactSecrets,
  validateProviderApiKeyEnv,
  validateProviderBaseUrl,
  type RedactedProviderCredentialSummary,
  type StoredProviderBlock,
  type StoredProviderKeysDocument,
} from '../../../../platform/src/index.ts';
import {
  listApiPresets,
  matchOfficialProviderHost,
  matchVendorEnvRule,
  matchesHostSuffix,
  storageKinds,
  storageProviderEnvSpecs,
  vendorEnvRules,
  type ProviderStorageKind,
  type StorageProviderEnvSpec,
} from '@leaf/platform/provider-descriptors';
import { makeHttpError, type RouteContext } from '../context.ts';
import { nonEmpty, validateNonSecretSettingsPatch } from './validation.ts';

const VENDOR_ENV_PROBE_RULES = vendorEnvRules('gateway');

export function findDisallowedProviderApiKeyEnvTargetReason(
  envName: string,
  kind: ProviderStorageKind,
  targetBaseUrl: string | undefined,
  env: NodeJS.ProcessEnv,
): string | null {
  const envCheck = validateProviderApiKeyEnv(envName);
  if (!envCheck.ok) return envCheck.error;

  const matchedRule = matchVendorEnvRule(envCheck.name, VENDOR_ENV_PROBE_RULES);
  if (!matchedRule) return null;

  if (!targetBaseUrl) {
    if (matchedRule.officialKind === kind || (matchedRule.allowLoopback === true && kind === 'custom')) {
      return null;
    }
    return `Refusing to bind vendor environment key "${envCheck.name}" to provider "${kind}" without a matching official baseUrl`;
  }

  return findDisallowedEnvKeyProbeTargetReason(envCheck.name, targetBaseUrl, env);
}

export function findDisallowedEnvKeyProbeTargetReason(
  envName: string,
  probeBaseUrl: string,
  env: NodeJS.ProcessEnv,
): string | null {
  const envCheck = validateProviderApiKeyEnv(envName);
  if (!envCheck.ok) return envCheck.error;

  const matchedRule = matchVendorEnvRule(envCheck.name, VENDOR_ENV_PROBE_RULES);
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
    if (matchedRule.allowedHostSuffixes.some((suffix) => matchesHostSuffix(host, suffix))) {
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

  return `Refusing to probe external baseUrl "${parsed.origin}" using host environment key "${envName}"`;
}

export function inferProviderFromBaseUrl(baseUrl: string): ProviderStorageKind {
  try {
    return matchOfficialProviderHost(new URL(baseUrl).hostname, { geminiSubdomains: true }) ?? 'custom';
  } catch {
    // validated earlier
  }
  return 'custom';
}

export const readProviderKeysDocStrictSync = (filePath: string) =>
  readProviderKeysDocumentStrictSync(filePath, { strictPermissions: true });
export const readProviderKeysDocSync = (filePath: string) =>
  readProviderKeysDocumentSafeSync(filePath, { strictPermissions: true });

export const PROVIDER_ENV_KEY_SPECS: Readonly<
  Record<ProviderStorageKind, StorageProviderEnvSpec>
> = storageProviderEnvSpecs;

export function parsePoolEnvKeys(raw: string | undefined, env: NodeJS.ProcessEnv, probeUrl?: string): string[] {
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

export function normalizeCustomProfileKey(raw: unknown): string | undefined {
  const key = nonEmpty(raw)?.toLowerCase();
  if (!key || key === '__proto__' || key === 'constructor' || key === 'prototype') return undefined;
  return SAFE_CUSTOM_PROFILE_ID_RE.test(key) ? key : undefined;
}

function summarizeProviderBlock(
  provider: ProviderStorageKind,
  block: StoredProviderBlock,
  env: NodeJS.ProcessEnv,
  profileMeta?: { readonly profileId: string; readonly isDefaultProfile: boolean },
): RedactedProviderCredentialSummary | undefined {
  const { slots, apiKey: slotKey, apiKeyEnv: slotEnv, baseUrl } = extractPrimaryProviderCredential(block);
  const envVal =
    slotEnv && !findDisallowedProviderApiKeyEnvTargetReason(slotEnv, provider, baseUrl, env)
      ? nonEmpty(env[slotEnv])
      : undefined;
  const resolvedKey = slotKey ?? envVal;
  const apiMode = normalizeProviderKeysApiMode(block.apiMode);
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

export function summarizeProviderCredentials(doc: StoredProviderKeysDocument | undefined, env: NodeJS.ProcessEnv) {
  const nonCustomSummaries = new Map<ProviderStorageKind, RedactedProviderCredentialSummary>();
  const customSummaries: RedactedProviderCredentialSummary[] = [];
  const orderedProviders: ProviderStorageKind[] = [];
  const recordOrder = (provider: ProviderStorageKind) => {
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
      const provider = normalizeCanonicalProviderKey(rawName);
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

  for (const provider of storageKinds) {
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
      keyFingerprint: maskProviderApiKeyFingerprint(firstVal),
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

export function savedProbeCredential(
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
  const declared = normalizeCanonicalProviderKey(slot ?? kind);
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
      const saved = extractPrimaryProviderCredential(block);
      if (!originsMatchForKeyInheritance(provider, saved.baseUrl, target, false)) continue;
      const env = ctx.env ?? process.env;
      const ref = saved.apiKeyEnv;
      const apiKey =
        saved.apiKey ??
        (ref && !findDisallowedEnvKeyProbeTargetReason(ref, target, env) ? nonEmpty(env[ref]) : undefined);
      return { apiKey, apiMode: normalizeProviderKeysApiMode(block.apiMode) };
    }
  }
}

export function hasProviderKeyConfiguredInEnv(
  provider: ProviderStorageKind,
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
  provider: ProviderStorageKind,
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
    const blockUrl = nonEmpty(extractProviderBlockSlots(block).primary?.baseUrl) ?? nonEmpty(block?.baseUrl);
    const url = normalizedProfileId
      ? (blockUrl ?? nonEmpty(env.LEAF_CUSTOM_GATEWAY_BASE_URL))
      : (nonEmpty(env.LEAF_CUSTOM_GATEWAY_BASE_URL) ?? blockUrl);
    if (url) {
      const checked = validateProviderBaseUrl(url);
      if (!checked.ok) throw makeHttpError(400, 'INVALID_PROVIDER_BASE_URL', checked.error);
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

export function defaultModelForOfficialGatewayProvider(
  provider: ProviderStorageKind,
  baseUrl?: string,
): string | undefined {
  const effectiveProvider = baseUrl ? inferProviderFromBaseUrl(baseUrl) : provider;
  if (effectiveProvider === 'openai' || effectiveProvider === 'anthropic' || effectiveProvider === 'gemini') {
    return listApiPresets('onboarding').find((preset) => preset.id === effectiveProvider)?.recommendedModels[0]
      ?? OFFICIAL_PROVIDER_DEFAULT_MODELS[effectiveProvider];
  }
  return undefined;
}
