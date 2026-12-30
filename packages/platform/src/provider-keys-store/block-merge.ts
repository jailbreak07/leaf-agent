// Pure URL/SSRF validation, origin/endpoint key-inheritance checks, slot extraction,
// alias deduplication, and next-block synthesis for provider-keys.json entries.

import { matchOfficialProviderHost } from '../provider-descriptors.ts';
import { findSecretViolation, isSecretKeyName, redactSecrets } from '../secret-guard.ts';
import { findBlockedProviderAddressReason } from '../ssrf.ts';
import type { CanonicalApiProviderKind } from '../turn-target.ts';
import {
  CRLF_OR_NUL_RE,
  ProviderKeysStoreError,
  UNSAFE_OBJECT_KEYS,
  extractPlainHeaders,
  isPlainRecord,
  nonEmpty,
  normalizeCanonicalProviderKey,
  normalizeCustomProfileId,
  normalizeProviderKeysApiMode,
  providerKeyDisplay,
  type ProviderKeyUpsertEntry,
  type RedactedProviderCredentialSummary,
  type StoredKeySlot,
  type StoredProviderBlock,
} from './types-and-normalize.ts';

const MANAGED_PROVIDER_BLOCK_KEYS = new Set([
  'baseUrl',
  'apiMode',
  'model',
  'headers',
  'slots',
  'apiKey',
  'apiKeyEnv',
]);
const SAFE_KEY_POOL_NUMBER_KEYS = new Set([
  'contextWindow',
  'defaultCooldownMs',
  'quotaCooldownMs',
  'transportCooldownMs',
  'maxCooldownMs',
  'rateForgetMs',
  'probeTimeoutMs',
]);

function extractSafeBlockCustomFields(block: StoredProviderBlock | undefined): Record<string, unknown> {
  if (!isPlainRecord(block)) return {};
  const out: Record<string, unknown> = {};
  for (const [rawKey, value] of Object.entries(block)) {
    const key = rawKey.trim();
    if (
      !key ||
      key !== rawKey ||
      MANAGED_PROVIDER_BLOCK_KEYS.has(key) ||
      UNSAFE_OBJECT_KEYS.has(key) ||
      CRLF_OR_NUL_RE.test(key) ||
      isSecretKeyName(key)
    ) {
      continue;
    }
    if (SAFE_KEY_POOL_NUMBER_KEYS.has(key)) {
      if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
        out[key] = value;
      }
      continue;
    }
    if (key === 'creditLadderMs') {
      if (
        Array.isArray(value) &&
        value.length > 0 &&
        value.every((n) => typeof n === 'number' && Number.isFinite(n) && n > 0)
      ) {
        out[key] = [...value];
      }
      continue;
    }
    if (typeof value === 'boolean') {
      out[key] = value;
    } else if (typeof value === 'number' && Number.isFinite(value)) {
      out[key] = value;
    } else if (typeof value === 'string' && !CRLF_OR_NUL_RE.test(value) && !findSecretViolation(value, key)) {
      out[key] = value;
    } else if (
      Array.isArray(value) &&
      value.every(
        (item) =>
          typeof item === 'boolean' ||
          (typeof item === 'number' && Number.isFinite(item)) ||
          (typeof item === 'string' && !CRLF_OR_NUL_RE.test(item) && !findSecretViolation(item, key)),
      )
    ) {
      out[key] = [...value];
    }
  }
  return out;
}

export function validateProviderBaseUrl(
  raw: string,
): { ok: true; normalized: string; isLoopback: boolean } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false, error: 'baseUrl must be a non-empty http(s) URL' };
  if (/[\s\x00-\x1f\x7f]/.test(trimmed)) {
    return { ok: false, error: 'baseUrl must not contain whitespace or control characters' };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: 'Invalid baseUrl (expected valid http:// or https:// URL)' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, error: 'baseUrl protocol must be http: or https:' };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: 'baseUrl must not embed username or password credentials' };
  }
  if (parsed.search || parsed.hash) {
    return { ok: false, error: 'baseUrl must not include query strings or URL fragments' };
  }
  const host = parsed.hostname.toLowerCase();
  const blocked = findBlockedProviderAddressReason(host);
  if (blocked) return { ok: false, error: `baseUrl blocked (SSRF protection): ${blocked}` };
  const isLoopback = host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
  const normalized = trimmed.replace(/\/+$/, '');
  return { ok: true, normalized, isLoopback };
}

export function isOfficialProviderDefaultOrigin(provider: CanonicalApiProviderKind, parsed: URL): boolean {
  if (parsed.protocol !== 'https:' || (parsed.port && parsed.port !== '443')) return false;
  return matchOfficialProviderHost(parsed.hostname) === provider;
}

export function originsMatchForKeyInheritance(
  provider: CanonicalApiProviderKind,
  existingBaseUrl: string | undefined,
  targetBaseUrl: string | undefined,
  clearBaseUrl: boolean,
): boolean {
  const existingTrimmed = nonEmpty(existingBaseUrl);
  // Explicit baseUrl clear on an official provider reverts a proxy override back to the
  // provider's own canonical default (never forwards a key to a new third-party origin).
  if (clearBaseUrl) {
    return provider === 'openai' || provider === 'anthropic' || provider === 'gemini';
  }
  const effectiveTarget = nonEmpty(targetBaseUrl) ?? existingTrimmed;
  if (!existingTrimmed && !effectiveTarget) {
    return provider === 'openai' || provider === 'anthropic' || provider === 'gemini';
  }
  if (existingTrimmed && effectiveTarget) {
    try {
      return new URL(existingTrimmed).origin.toLowerCase() === new URL(effectiveTarget).origin.toLowerCase();
    } catch {
      return false;
    }
  }
  try {
    return isOfficialProviderDefaultOrigin(provider, new URL(effectiveTarget!));
  } catch {
    return false;
  }
}

export function normalizeProviderEndpoint(raw: string | undefined): string | null {
  const trimmed = nonEmpty(raw);
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    const pathname = parsed.pathname.replace(/\/+$/, '');
    return `${parsed.origin.toLowerCase()}${pathname}`;
  } catch {
    return null;
  }
}

export function endpointsMatchForApiModeInheritance(
  provider: CanonicalApiProviderKind,
  existingBaseUrl: string | undefined,
  targetBaseUrl: string | undefined,
  clearBaseUrl: boolean,
): boolean {
  if (!originsMatchForKeyInheritance(provider, existingBaseUrl, targetBaseUrl, clearBaseUrl)) {
    return false;
  }
  const existingNorm = normalizeProviderEndpoint(existingBaseUrl);
  if (clearBaseUrl) {
    return existingNorm === null;
  }
  const targetNorm = normalizeProviderEndpoint(targetBaseUrl);
  if (targetNorm === null || existingNorm === null) {
    return true;
  }
  return existingNorm === targetNorm;
}

export function extractProviderBlockSlots(block: StoredProviderBlock | undefined): {
  slots: StoredKeySlot[];
  primary: StoredKeySlot | undefined;
  others: StoredKeySlot[];
} {
  const slots = Array.isArray(block?.slots)
    ? (block.slots.filter((s) => isPlainRecord(s)) as StoredKeySlot[])
    : [];
  const primary = slots.find((s) => s.id === 'default') ?? slots[0];
  return { slots, primary, others: slots.filter((s) => s !== primary) };
}

/**
 * Resolves the primary credential of a provider block.
 * Never pairs a flat top-level `apiKey`/`apiKeyEnv` with an unrelated `baseUrl` from a keyless slot.
 */
export function extractPrimaryProviderCredential(block: StoredProviderBlock | undefined): {
  primary: StoredKeySlot | undefined;
  slots: StoredKeySlot[];
  others: StoredKeySlot[];
  apiKey: string | undefined;
  apiKeyEnv: string | undefined;
  baseUrl: string | undefined;
} {
  const { primary, slots, others } = extractProviderBlockSlots(block);
  const credential = primary ?? block;
  return {
    primary,
    slots,
    others,
    apiKey: nonEmpty(credential?.apiKey),
    apiKeyEnv: nonEmpty(credential?.apiKeyEnv),
    baseUrl: nonEmpty(primary?.baseUrl) ?? nonEmpty(block?.baseUrl),
  };
}

export function findProviderBlock(
  providers: Record<string, StoredProviderBlock> | undefined,
  provider: CanonicalApiProviderKind,
): StoredProviderBlock | undefined {
  if (!isPlainRecord(providers)) return undefined;
  const direct = Object.hasOwn(providers, provider) ? providers[provider] : undefined;
  if (isPlainRecord(direct)) return direct as StoredProviderBlock;
  for (const [rawKey, rawBlock] of Object.entries(providers)) {
    if (normalizeCanonicalProviderKey(rawKey) === provider && isPlainRecord(rawBlock)) {
      return rawBlock as StoredProviderBlock;
    }
  }
  return undefined;
}

export function resolveDeduplicatedProviderBlock(
  rawProviders: Record<string, StoredProviderBlock> | undefined,
  provider: CanonicalApiProviderKind,
  opts?: { readonly onlyIfAbsent?: boolean },
): {
  nextProviders: Record<string, StoredProviderBlock>;
  existingBlock: StoredProviderBlock | undefined;
} {
  const nextProviders: Record<string, StoredProviderBlock> = {};
  if (isPlainRecord(rawProviders)) {
    for (const [k, v] of Object.entries(rawProviders)) {
      if (!UNSAFE_OBJECT_KEYS.has(k) && isPlainRecord(v)) {
        nextProviders[k] = v as StoredProviderBlock;
      }
    }
  }
  const matchingKeys = Object.keys(nextProviders).filter(
    (k) => normalizeCanonicalProviderKey(k) === provider,
  );
  if (opts?.onlyIfAbsent && matchingKeys.length > 0) {
    throw new ProviderKeysStoreError(
      409,
      'CONFLICT',
      'Refusing to replace an existing custom API with a detected local model. Re-run leaf setup.',
    );
  }
  const canonicalPrev = Object.hasOwn(nextProviders, provider) ? nextProviders[provider] : undefined;
  let existingBlock: StoredProviderBlock | undefined = isPlainRecord(canonicalPrev)
    ? canonicalPrev
    : undefined;
  for (const k of matchingKeys) {
    if (k === provider) continue;
    const aliasBlock = nextProviders[k];
    if (!existingBlock && isPlainRecord(aliasBlock)) {
      existingBlock = aliasBlock;
    }
    delete nextProviders[k];
  }
  return { nextProviders, existingBlock };
}

export function providerBlockUrlError(block: StoredProviderBlock): string | undefined {
  const { slots } = extractProviderBlockSlots(block);
  for (const url of [block.baseUrl, ...slots.map((slot) => slot.baseUrl)]) {
    if (!url) continue;
    if (typeof url !== 'string') return 'baseUrl must be a string';
    const checked = validateProviderBaseUrl(url);
    if (!checked.ok) return checked.error;
  }
  return undefined;
}

function sanitizeStoredKeySlot(raw: StoredKeySlot, fallbackIndex: number): StoredKeySlot {
  const id = nonEmpty(raw.id) ?? `slot-${fallbackIndex}`;
  const apiKey = nonEmpty(raw.apiKey);
  const apiKeyEnv = nonEmpty(raw.apiKeyEnv);
  const baseUrl = nonEmpty(raw.baseUrl);
  const headers = extractPlainHeaders(raw.headers);
  return {
    id,
    ...(apiKey ? { apiKey } : {}),
    ...(apiKeyEnv ? { apiKeyEnv } : {}),
    ...(baseUrl ? { baseUrl } : {}),
    ...(headers ? { headers } : {}),
  };
}

export function buildNextProviderBlock(
  existingBlock: StoredProviderBlock | undefined,
  entry: ProviderKeyUpsertEntry,
): { nextBlock: StoredProviderBlock; summary: RedactedProviderCredentialSummary } {
  const {
    primary: primaryExisting,
    others: rawOtherSlots,
    apiKey,
    apiKeyEnv,
    baseUrl: existingSlotBaseUrl,
  } = extractPrimaryProviderCredential(existingBlock);

  const entryBaseUrl = nonEmpty(entry.baseUrl);
  const sameOrigin = originsMatchForKeyInheritance(
    entry.provider,
    existingSlotBaseUrl,
    entryBaseUrl,
    Boolean(entry.clearBaseUrl),
  );
  const sameEndpoint = endpointsMatchForApiModeInheritance(
    entry.provider,
    existingSlotBaseUrl,
    entryBaseUrl,
    Boolean(entry.clearBaseUrl),
  );

  const nextSlotBaseUrl = entry.clearBaseUrl
    ? undefined
    : entryBaseUrl ?? (sameOrigin ? nonEmpty(primaryExisting?.baseUrl) : undefined);
  const existingSlotHeaders = extractPlainHeaders(primaryExisting?.headers);
  const entryApiKey = nonEmpty(entry.apiKey);
  const entryApiKeyEnv = nonEmpty(entry.apiKeyEnv);

  const nextSlot: StoredKeySlot = {
    id: nonEmpty(primaryExisting?.id) ?? 'default',
    ...(entryApiKey
      ? { apiKey: entryApiKey }
      : entryApiKeyEnv
        ? { apiKeyEnv: entryApiKeyEnv }
        : sameOrigin && apiKey
          ? { apiKey }
          : sameOrigin && apiKeyEnv
            ? { apiKeyEnv }
            : {}),
    ...(nextSlotBaseUrl ? { baseUrl: nextSlotBaseUrl } : {}),
    ...(!entry.clearHeaders && sameOrigin && existingSlotHeaders ? { headers: existingSlotHeaders } : {}),
  };

  const sanitizedOtherSlots = sameOrigin
    ? rawOtherSlots.map((slot, idx) => {
        const sanitized = sanitizeStoredKeySlot(slot, idx + 1);
        const { baseUrl, headers, ...credentialFields } = sanitized;
        return {
          ...credentialFields,
          ...(!entry.clearBaseUrl && baseUrl ? { baseUrl } : {}),
          ...(!entry.clearHeaders && headers ? { headers } : {}),
        };
      })
    : [];

  const nextBaseUrl = entry.clearBaseUrl
    ? undefined
    : entryBaseUrl ?? (sameOrigin ? nonEmpty(existingBlock?.baseUrl) : undefined);
  const nextApiMode = entry.clearApiMode
    ? undefined
    : normalizeProviderKeysApiMode(entry.apiMode) ??
      (sameEndpoint ? normalizeProviderKeysApiMode(existingBlock?.apiMode) : undefined);
  const nextModel = entry.clearModel
    ? undefined
    : nonEmpty(entry.model) ?? (sameOrigin ? nonEmpty(existingBlock?.model) : undefined);
  const nextBlockHeaders = entry.clearHeaders
    ? undefined
    : extractPlainHeaders(entry.headers) ??
      (sameOrigin ? extractPlainHeaders(existingBlock?.headers) : undefined);
  const preservedCustomFields = sameOrigin ? extractSafeBlockCustomFields(existingBlock) : {};

  const nextBlock: StoredProviderBlock = {
    ...preservedCustomFields,
    ...(nextBaseUrl ? { baseUrl: nextBaseUrl } : {}),
    ...(nextApiMode ? { apiMode: nextApiMode } : {}),
    ...(nextModel ? { model: nextModel } : {}),
    ...(nextBlockHeaders ? { headers: nextBlockHeaders } : {}),
    slots: sameOrigin ? [nextSlot, ...sanitizedOtherSlots] : [nextSlot],
  };

  const urlError = providerBlockUrlError(nextBlock);
  if (urlError) {
    throw new ProviderKeysStoreError(400, 'BAD_REQUEST', urlError);
  }

  const normalizedProfileId =
    entry.provider === 'custom' ? normalizeCustomProfileId(entry.profileId) : undefined;
  return {
    nextBlock,
    summary: {
      provider: entry.provider,
      ...(normalizedProfileId ? { profileId: normalizedProfileId } : {}),
      configured: Boolean(nextSlot.apiKey || nextSlot.apiKeyEnv),
      source: 'provider-keys.json',
      ...providerKeyDisplay(nextSlot.apiKey, nextBaseUrl),
      ...(nextSlot.apiKeyEnv ? { apiKeyEnv: nextSlot.apiKeyEnv } : {}),
      ...(nextBaseUrl ? { baseUrl: redactSecrets(nextBaseUrl) } : {}),
      ...(nextApiMode ? { apiMode: nextApiMode } : {}),
      ...(nextModel ? { model: redactSecrets(nextModel) } : {}),
      slotCount: nextBlock.slots!.length,
    },
  };
}
