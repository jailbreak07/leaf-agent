// Single source of truth (SSOT) for reading, validating, merging, staging,
// committing, switching defaultProvider, and atomically persisting 0600
// provider-keys.json across Gateway and CLI (`leaf setup` / `leaf doctor`).

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isKeylessLocalProviderBaseUrl } from './desktop-contracts/onboarding-probe.ts';
import { withFileLockSync } from './file-lock.ts';
import {
  PrivateFileError,
  readRegularFileStrictSync,
  writeAtomicPrivateFileSync,
} from './fs-atomic-private.ts';
import { findSecretViolation, isSecretKeyName, redactSecrets } from './secret-guard.ts';
import { findBlockedProviderAddressReason } from './ssrf.ts';
import type { CanonicalApiProviderKind } from './turn-target.ts';

export const MAX_PROVIDER_KEYS_FILE_BYTES = 256 * 1024;
export const PROVIDER_KEYS_FILE_MODE = 0o600;
export const PROVIDER_KEYS_DIR_MODE = 0o700;

const STAGED_ENTRY_TTL_MS = 60 * 60 * 1000;
const MAX_STAGED_ENTRIES = 16;

const UNSAFE_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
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
const CRLF_OR_NUL_RE = /[\r\n\0]/;

export type ProviderKeysApiMode = 'chat' | 'responses' | 'anthropic';

export const PROVIDER_KEYS_KIND_ALIASES: Readonly<Record<string, CanonicalApiProviderKind>> = {
  openai: 'openai',
  anthropic: 'anthropic',
  gemini: 'gemini',
  google: 'gemini',
  aistudio: 'gemini',
  custom: 'custom',
  'openai-compatible': 'custom',
  ollama: 'custom',
  lmstudio: 'custom',
  lm_studio: 'custom',
  'lm-studio': 'custom',
};

export interface StoredKeySlot {
  id: string;
  apiKey?: string;
  apiKeyEnv?: string;
  baseUrl?: string;
  headers?: Record<string, string>;
}

export interface StoredProviderBlock {
  baseUrl?: string;
  apiMode?: ProviderKeysApiMode;
  model?: string;
  headers?: Record<string, string>;
  slots?: StoredKeySlot[];
  apiKey?: string;
  apiKeyEnv?: string;
  [k: string]: unknown;
}

export interface StagedProviderEntry {
  provider: CanonicalApiProviderKind;
  profileId?: string;
  block: StoredProviderBlock;
  createdAt: number;
}

export interface StoredProviderKeysDocument {
  version?: number;
  defaultProvider?: CanonicalApiProviderKind;
  activeProvider?: CanonicalApiProviderKind;
  activeCustomProfile?: string;
  customProfiles?: Record<string, StoredProviderBlock>;
  providers?: Record<string, StoredProviderBlock>;
  staged?: Record<string, StagedProviderEntry>;
  [k: string]: unknown;
}

export interface ProviderKeyUpsertEntry {
  provider: CanonicalApiProviderKind;
  profileId?: string;
  apiKey?: string;
  apiKeyEnv?: string;
  baseUrl?: string;
  clearBaseUrl?: boolean;
  apiMode?: ProviderKeysApiMode;
  clearApiMode?: boolean;
  model?: string;
  clearModel?: boolean;
  headers?: Record<string, string>;
  clearHeaders?: boolean;
}

export interface RedactedProviderCredentialSummary {
  readonly provider: CanonicalApiProviderKind;
  readonly profileId?: string;
  readonly isDefaultProfile?: boolean;
  readonly configured: boolean;
  readonly source: 'provider-keys.json' | 'env';
  readonly keyless?: boolean;
  readonly keyFingerprint?: string;
  readonly apiKeyEnv?: string;
  readonly baseUrl?: string;
  readonly apiMode?: ProviderKeysApiMode;
  readonly model?: string;
  readonly slotCount: number;
}

export interface ReadProviderKeysOptions {
  /** Reject group/world-readable modes (`0o077`) on POSIX when `true` (default: `true`). */
  readonly strictPermissions?: boolean;
  /** Maximum file size in bytes (default: `MAX_PROVIDER_KEYS_FILE_BYTES`). */
  readonly maxBytes?: number;
  /** Optional platform override (defaults to `process.platform`). */
  readonly platform?: NodeJS.Platform;
}

export interface UpsertProviderKeyOptions extends ReadProviderKeysOptions {
  /** Update `defaultProvider` to `entry.provider` when `true` (default: `false`). */
  readonly setActive?: boolean;
  /** Throw a 409 conflict when an existing block for `entry.provider` (or alias) is present. */
  readonly onlyIfAbsent?: boolean;
  /** Optional guard invoked under the file lock after reading the current document and before writing. */
  readonly beforeWrite?: (doc: StoredProviderKeysDocument) => void;
}

export interface StageProviderKeyOptions extends ReadProviderKeysOptions {
  readonly nowMs?: number;
  readonly stagingId?: string;
}

export interface CommitStagedProviderKeyOptions extends ReadProviderKeysOptions {
  readonly expectedSlot?: CanonicalApiProviderKind;
}

export interface SetDefaultProviderInKeyFileOptions extends ReadProviderKeysOptions {
  /** Require a matching provider block in `doc.providers` when `true` (default: `true`). */
  readonly requireProviderEntry?: boolean;
  /** Optional custom profile ID to promote when `provider === 'custom'`. */
  readonly profileId?: string;
}

export interface RemoveProviderKeyOptions extends ReadProviderKeysOptions {
  readonly profileId?: string;
  readonly resolveNextDefaultProvider?: (
    providers: Record<string, StoredProviderBlock>,
    previousDefault: CanonicalApiProviderKind | undefined,
  ) => CanonicalApiProviderKind | undefined;
}

export class ProviderKeysStoreError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string, cause?: unknown) {
    super(message, cause !== undefined ? { cause } : undefined);
    this.name = 'ProviderKeysStoreError';
    this.status = status;
    this.code = code;
  }
}

function nonEmpty(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function stripLeadingUtf8Bom(raw: string): string {
  return raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function maskProviderApiKeyFingerprint(apiKey: string): string {
  const trimmed = apiKey.trim();
  return trimmed.length < 8 ? '****' : `****${trimmed.slice(-4)}`;
}

// Local runtimes may require a nonempty SDK token even when the service needs no key.
export function providerKeyDisplay(apiKey: string | undefined, baseUrl?: string) {
  if (!apiKey) return {};
  return (apiKey === 'ollama' || apiKey === 'lm-studio') && isKeylessLocalProviderBaseUrl(baseUrl)
    ? { keyless: true }
    : { keyFingerprint: maskProviderApiKeyFingerprint(apiKey) };
}

const CUSTOM_PROFILE_ID_RE = /^[a-z0-9][a-z0-9._:-]{0,127}$/;

function normalizeCustomProfileId(raw: unknown): string | undefined {
  const key = nonEmpty(raw)?.toLowerCase();
  if (!key || UNSAFE_OBJECT_KEYS.has(key) || !CUSTOM_PROFILE_ID_RE.test(key)) return undefined;
  return key;
}

export function normalizeCanonicalProviderKey(raw: unknown): CanonicalApiProviderKind | null {
  const key = nonEmpty(raw)?.toLowerCase();
  if (!key || !Object.hasOwn(PROVIDER_KEYS_KIND_ALIASES, key)) return null;
  return PROVIDER_KEYS_KIND_ALIASES[key]!;
}

export function normalizeProviderKeysApiMode(raw: unknown): ProviderKeysApiMode | undefined {
  const s = nonEmpty(raw)?.toLowerCase();
  return s === 'chat' || s === 'responses' || s === 'anthropic' ? s : undefined;
}

export function extractPlainHeaders(raw: unknown): Record<string, string> | undefined {
  if (!isPlainRecord(raw)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    const key = k.trim();
    if (!key || UNSAFE_OBJECT_KEYS.has(key) || CRLF_OR_NUL_RE.test(key) || typeof v !== 'string') {
      continue;
    }
    const val = v.trim();
    if (val && !CRLF_OR_NUL_RE.test(val)) {
      out[key] = val;
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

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
  const host = parsed.hostname.toLowerCase();
  if (provider === 'openai') return host === 'openai.com' || host.endsWith('.openai.com');
  if (provider === 'anthropic') return host === 'anthropic.com' || host.endsWith('.anthropic.com');
  if (provider === 'gemini') return host === ['generativelanguage', 'googleapis', 'com'].join('.');
  return false;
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

export function assertSafeProviderKeysParentDirSync(dir: string, allowMissing: boolean): void {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(dir);
  } catch (err: unknown) {
    if (allowMissing && (err as NodeJS.ErrnoException)?.code === 'ENOENT') return;
    throw new ProviderKeysStoreError(409, 'CONFLICT', `Unable to verify provider-keys directory "${dir}"`, err);
  }
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new ProviderKeysStoreError(
      409,
      'CONFLICT',
      `Refusing to access symlink or non-regular provider-keys directory "${dir}"`,
    );
  }
}

function prepareProviderKeysParentDirSync(filePath: string): void {
  const dir = path.dirname(filePath);
  assertSafeProviderKeysParentDirSync(dir, true);
  fs.mkdirSync(dir, { recursive: true, mode: PROVIDER_KEYS_DIR_MODE });
  assertSafeProviderKeysParentDirSync(dir, false);
}

function withProviderKeysFileLockSync<T>(filePath: string, fn: () => T): T {
  const lockPath = `${filePath}.lock`;
  try {
    const lockSt = fs.lstatSync(lockPath);
    if (lockSt.isSymbolicLink() || !lockSt.isFile()) {
      throw new ProviderKeysStoreError(
        409,
        'CONFLICT',
        `Refusing to use symlink or non-regular provider-keys lock file "${lockPath}"`,
      );
    }
  } catch (err: unknown) {
    if (err instanceof ProviderKeysStoreError) throw err;
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      throw new ProviderKeysStoreError(409, 'CONFLICT', `Unable to inspect provider-keys lock "${lockPath}"`, err);
    }
  }
  return withFileLockSync(lockPath, fn);
}

function isRegularFileSync(filePath: string): boolean {
  try {
    const st = fs.lstatSync(filePath);
    return !st.isSymbolicLink() && st.isFile();
  } catch {
    return false;
  }
}

function extractPlainStagedRecord(
  staged: unknown,
): Record<string, StagedProviderEntry> | undefined {
  if (!isPlainRecord(staged)) return undefined;
  const out: Record<string, StagedProviderEntry> = {};
  for (const [k, v] of Object.entries(staged)) {
    if (!UNSAFE_OBJECT_KEYS.has(k) && isPlainRecord(v)) {
      out[k] = v as unknown as StagedProviderEntry;
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function readProviderKeysDocumentStrictSync(
  filePath: string,
  opts: ReadProviderKeysOptions = {},
): { exists: boolean; doc: StoredProviderKeysDocument } {
  const strictPermissions = opts.strictPermissions !== false;
  let rawText: string;
  try {
    rawText = readRegularFileStrictSync(filePath, {
      maxBytes: opts.maxBytes ?? MAX_PROVIDER_KEYS_FILE_BYTES,
      forbidHardlinks: true,
      forbiddenModeMask: strictPermissions ? 0o077 : 0,
      ...(opts.platform ? { platform: opts.platform } : {}),
    });
  } catch (err: unknown) {
    if (err instanceof PrivateFileError && err.code === 'ENOENT') {
      return { exists: false, doc: { version: 1, providers: {} } };
    }
    throw new ProviderKeysStoreError(
      409,
      'CONFLICT',
      `Refusing to modify unsafe or invalid provider-keys.json: ${redactSecrets(err instanceof Error ? err.message : String(err))}`,
      err,
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(stripLeadingUtf8Bom(rawText));
  } catch (err: unknown) {
    throw new ProviderKeysStoreError(
      409,
      'CONFLICT',
      'Refusing to overwrite invalid provider-keys.json (invalid JSON)',
      err,
    );
  }
  if (!isPlainRecord(parsed)) {
    throw new ProviderKeysStoreError(
      409,
      'CONFLICT',
      'Refusing to overwrite invalid provider-keys.json (expected JSON object)',
    );
  }
  const doc = parsed as StoredProviderKeysDocument;
  if (doc.providers !== undefined && !isPlainRecord(doc.providers)) {
    throw new ProviderKeysStoreError(
      409,
      'CONFLICT',
      'Refusing to overwrite invalid provider-keys.json (invalid "providers" field)',
    );
  }
  if (doc.customProfiles !== undefined && !isPlainRecord(doc.customProfiles)) {
    throw new ProviderKeysStoreError(
      409,
      'CONFLICT',
      'Refusing to overwrite invalid provider-keys.json (invalid "customProfiles" field)',
    );
  }
  const providersCopy: Record<string, StoredProviderBlock> = {};
  if (doc.providers) {
    for (const [k, v] of Object.entries(doc.providers)) {
      if (!UNSAFE_OBJECT_KEYS.has(k) && isPlainRecord(v)) {
        providersCopy[k] = v;
      }
    }
  }
  const customProfilesCopy: Record<string, StoredProviderBlock> = {};
  if (doc.customProfiles) {
    for (const [k, v] of Object.entries(doc.customProfiles)) {
      const profileId = normalizeCustomProfileId(k);
      if (profileId && isPlainRecord(v)) {
        customProfilesCopy[profileId] = v;
      }
    }
  }
  const legacyCustomBlock = findProviderBlock(providersCopy, 'custom');
  if (Object.keys(customProfilesCopy).length === 0 && legacyCustomBlock) {
    customProfilesCopy.custom = legacyCustomBlock;
  }
  const rawActiveProfile = normalizeCustomProfileId(doc.activeCustomProfile);
  const activeCustomProfile =
    rawActiveProfile && Object.hasOwn(customProfilesCopy, rawActiveProfile)
      ? rawActiveProfile
      : Object.hasOwn(customProfilesCopy, 'custom')
        ? 'custom'
        : Object.keys(customProfilesCopy)[0];
  if (
    activeCustomProfile &&
    customProfilesCopy[activeCustomProfile] &&
    !findProviderBlock(providersCopy, 'custom')
  ) {
    providersCopy.custom = customProfilesCopy[activeCustomProfile]!;
  }
  const normalizedDoc: StoredProviderKeysDocument = {
    ...doc,
    version: typeof doc.version === 'number' ? doc.version : 1,
    providers: providersCopy,
  };
  if (Object.keys(customProfilesCopy).length > 0) {
    normalizedDoc.customProfiles = customProfilesCopy;
    if (activeCustomProfile) {
      normalizedDoc.activeCustomProfile = activeCustomProfile;
    } else {
      delete normalizedDoc.activeCustomProfile;
    }
  } else {
    delete normalizedDoc.customProfiles;
    delete normalizedDoc.activeCustomProfile;
  }
  return {
    exists: true,
    doc: normalizedDoc,
  };
}

export function readProviderKeysDocumentSafeSync(
  filePath: string,
  opts: ReadProviderKeysOptions = {},
): StoredProviderKeysDocument {
  try {
    return readProviderKeysDocumentStrictSync(filePath, opts).doc;
  } catch {
    return { version: 1, providers: {} };
  }
}

export function writeProviderKeysRawAtomicSync(
  filePath: string,
  raw: string,
  opts?: { readonly platform?: NodeJS.Platform },
): void {
  try {
    writeAtomicPrivateFileSync(filePath, raw, {
      mode: PROVIDER_KEYS_FILE_MODE,
      dirMode: PROVIDER_KEYS_DIR_MODE,
      ensureDir: true,
      verifyParentStrict: true,
      ...(opts?.platform ? { platform: opts.platform } : {}),
    });
  } catch (err: unknown) {
    if (err instanceof PrivateFileError) {
      throw new ProviderKeysStoreError(
        409,
        'CONFLICT',
        `Refusing to write unsafe or invalid provider-keys.json: ${redactSecrets(err.message)}`,
        err,
      );
    }
    throw err;
  }
}

export function writeProviderKeysDocumentAtomicSync(
  filePath: string,
  doc: StoredProviderKeysDocument,
  opts?: { readonly platform?: NodeJS.Platform },
): void {
  writeProviderKeysRawAtomicSync(filePath, `${JSON.stringify(doc, null, 2)}\n`, opts);
}

export function upsertProviderKeyInFile(
  filePath: string,
  entry: ProviderKeyUpsertEntry,
  opts: UpsertProviderKeyOptions = {},
): RedactedProviderCredentialSummary {
  prepareProviderKeysParentDirSync(filePath);
  return withProviderKeysFileLockSync(filePath, () => {
    const { doc } = readProviderKeysDocumentStrictSync(filePath, opts);
    opts.beforeWrite?.(doc);
    const customProfiles: Record<string, StoredProviderBlock> = { ...(doc.customProfiles ?? {}) };
    const currentActiveProfile = doc.activeCustomProfile;
    const { nextProviders: providers, existingBlock: dedupedExisting } = resolveDeduplicatedProviderBlock(
      doc.providers,
      entry.provider,
      { onlyIfAbsent: opts.onlyIfAbsent },
    );
    const existingDefault = normalizeCanonicalProviderKey(doc.defaultProvider ?? doc.activeProvider) ?? undefined;
    const nextDefaultProvider = opts.setActive ? entry.provider : existingDefault;
    const existingStaged = extractPlainStagedRecord(doc.staged);

    if (entry.provider === 'custom') {
      const explicitProfileId = normalizeCustomProfileId(entry.profileId);
      if (entry.profileId !== undefined && nonEmpty(entry.profileId) && !explicitProfileId) {
        throw new ProviderKeysStoreError(400, 'BAD_REQUEST', 'Invalid custom profileId');
      }
      const targetProfileId = explicitProfileId ?? currentActiveProfile ?? 'custom';
      const existingBlock = Object.hasOwn(customProfiles, targetProfileId)
        ? customProfiles[targetProfileId]
        : explicitProfileId
          ? undefined
          : dedupedExisting;
      const { nextBlock, summary } = buildNextProviderBlock(existingBlock, {
        ...entry,
        profileId: targetProfileId,
      });
      customProfiles[targetProfileId] = nextBlock;
      const nextActiveCustomProfile =
        opts.setActive || !currentActiveProfile || !Object.hasOwn(customProfiles, currentActiveProfile)
          ? targetProfileId
          : currentActiveProfile;
      providers.custom = customProfiles[nextActiveCustomProfile]!;
      writeProviderKeysDocumentAtomicSync(
        filePath,
        {
          version: 1,
          ...(nextDefaultProvider ? { defaultProvider: nextDefaultProvider } : {}),
          activeCustomProfile: nextActiveCustomProfile,
          customProfiles,
          providers,
          ...(existingStaged ? { staged: existingStaged } : {}),
        },
        opts,
      );
      return {
        ...summary,
        profileId: targetProfileId,
        isDefaultProfile: nextActiveCustomProfile === targetProfileId,
      };
    }

    const { nextBlock, summary } = buildNextProviderBlock(dedupedExisting, entry);
    providers[entry.provider] = nextBlock;
    const hasCustomProfiles = Object.keys(customProfiles).length > 0;
    const preservedActiveCustom =
      hasCustomProfiles && currentActiveProfile && Object.hasOwn(customProfiles, currentActiveProfile)
        ? currentActiveProfile
        : hasCustomProfiles
          ? Object.keys(customProfiles)[0]
          : undefined;
    if (preservedActiveCustom && customProfiles[preservedActiveCustom]) {
      providers.custom = customProfiles[preservedActiveCustom]!;
    }
    writeProviderKeysDocumentAtomicSync(
      filePath,
      {
        version: 1,
        ...(nextDefaultProvider ? { defaultProvider: nextDefaultProvider } : {}),
        ...(preservedActiveCustom ? { activeCustomProfile: preservedActiveCustom } : {}),
        ...(hasCustomProfiles ? { customProfiles } : {}),
        providers,
        ...(existingStaged ? { staged: existingStaged } : {}),
      },
      opts,
    );
    return summary;
  });
}

function pruneStagedEntries(
  staged: Record<string, StagedProviderEntry> | undefined,
  nowMs: number,
): Record<string, StagedProviderEntry> {
  if (!isPlainRecord(staged)) return {};
  const entries = Object.entries(staged)
    .filter(
      ([k, v]) =>
        !UNSAFE_OBJECT_KEYS.has(k) &&
        isPlainRecord(v) &&
        typeof v.createdAt === 'number' &&
        nowMs - v.createdAt <= STAGED_ENTRY_TTL_MS &&
        Boolean(normalizeCanonicalProviderKey(v.provider)),
    )
    .sort((a, b) => b[1].createdAt - a[1].createdAt)
    .slice(0, MAX_STAGED_ENTRIES - 1);
  return Object.fromEntries(entries);
}

export function stageProviderKeyInFile(
  filePath: string,
  entry: ProviderKeyUpsertEntry,
  opts: StageProviderKeyOptions = {},
): { stagingId: string; summary: RedactedProviderCredentialSummary } {
  prepareProviderKeysParentDirSync(filePath);
  return withProviderKeysFileLockSync(filePath, () => {
    const { doc } = readProviderKeysDocumentStrictSync(filePath, opts);
    const providers = { ...(doc.providers ?? {}) };
    const customProfiles = { ...(doc.customProfiles ?? {}) };
    const explicitProfileId =
      entry.provider === 'custom' ? normalizeCustomProfileId(entry.profileId) : undefined;
    if (
      entry.provider === 'custom' &&
      entry.profileId !== undefined &&
      nonEmpty(entry.profileId) &&
      !explicitProfileId
    ) {
      throw new ProviderKeysStoreError(400, 'BAD_REQUEST', 'Invalid custom profileId');
    }
    const targetProfileId =
      entry.provider === 'custom'
        ? (explicitProfileId ?? doc.activeCustomProfile ?? 'custom')
        : undefined;
    const existingBlock =
      entry.provider === 'custom' && targetProfileId
        ? (Object.hasOwn(customProfiles, targetProfileId)
            ? customProfiles[targetProfileId]
            : explicitProfileId
              ? undefined
              : findProviderBlock(providers, 'custom'))
        : findProviderBlock(providers, entry.provider);
    const { nextBlock: candidateBlock, summary } = buildNextProviderBlock(existingBlock, {
      ...entry,
      ...(targetProfileId ? { profileId: targetProfileId } : {}),
    });
    const nowMs = opts.nowMs ?? Date.now();
    const stagingId = opts.stagingId ?? crypto.randomUUID();
    const nextStaged = pruneStagedEntries(doc.staged, nowMs);
    nextStaged[stagingId] = {
      provider: entry.provider,
      ...(targetProfileId ? { profileId: targetProfileId } : {}),
      block: candidateBlock,
      createdAt: nowMs,
    };
    const existingDefault = normalizeCanonicalProviderKey(doc.defaultProvider ?? doc.activeProvider) ?? undefined;
    const hasCustomProfiles = Object.keys(customProfiles).length > 0;
    writeProviderKeysDocumentAtomicSync(
      filePath,
      {
        version: 1,
        ...(existingDefault ? { defaultProvider: existingDefault } : {}),
        ...(hasCustomProfiles && doc.activeCustomProfile
          ? { activeCustomProfile: doc.activeCustomProfile }
          : {}),
        ...(hasCustomProfiles ? { customProfiles } : {}),
        providers,
        staged: nextStaged,
      },
      opts,
    );
    return { stagingId, summary };
  });
}

export function hasStagedProviderKeyInFile(
  filePath: string,
  stagingId: string,
  opts: ReadProviderKeysOptions = {},
): boolean {
  if (UNSAFE_OBJECT_KEYS.has(stagingId) || !isRegularFileSync(filePath)) return false;
  const { exists, doc } = readProviderKeysDocumentStrictSync(filePath, opts);
  if (!exists || !isPlainRecord(doc.staged)) return false;
  const entry = Object.hasOwn(doc.staged, stagingId) ? doc.staged[stagingId] : undefined;
  return Boolean(
    isPlainRecord(entry) &&
      normalizeCanonicalProviderKey(entry.provider) &&
      isPlainRecord(entry.block) &&
      !providerBlockUrlError(entry.block as StoredProviderBlock),
  );
}

export function commitStagedProviderKeyInFile(
  filePath: string,
  stagingId: string,
  expectedSlotOrOpts?: CanonicalApiProviderKind | CommitStagedProviderKeyOptions,
): { committed: boolean; provider?: CanonicalApiProviderKind } {
  if (UNSAFE_OBJECT_KEYS.has(stagingId)) return { committed: false };
  const opts: CommitStagedProviderKeyOptions =
    typeof expectedSlotOrOpts === 'string'
      ? { expectedSlot: expectedSlotOrOpts }
      : (expectedSlotOrOpts ?? {});
  assertSafeProviderKeysParentDirSync(path.dirname(filePath), true);
  if (!isRegularFileSync(filePath)) return { committed: false };
  return withProviderKeysFileLockSync(filePath, () => {
    const { exists, doc } = readProviderKeysDocumentStrictSync(filePath, opts);
    if (!exists || !isPlainRecord(doc.staged)) return { committed: false };
    const stagedEntry = Object.hasOwn(doc.staged, stagingId) ? doc.staged[stagingId] : undefined;
    const provider = normalizeCanonicalProviderKey(stagedEntry?.provider);
    if (!isPlainRecord(stagedEntry) || !provider || !isPlainRecord(stagedEntry.block)) {
      return { committed: false };
    }
    if (opts.expectedSlot && opts.expectedSlot !== provider) return { committed: false };
    const candidateBlock = stagedEntry.block as StoredProviderBlock;
    if (providerBlockUrlError(candidateBlock)) return { committed: false };

    const { nextProviders } = resolveDeduplicatedProviderBlock(doc.providers, provider);
    const customProfiles: Record<string, StoredProviderBlock> = { ...(doc.customProfiles ?? {}) };
    let nextActiveCustomProfile = doc.activeCustomProfile;
    if (provider === 'custom') {
      const targetProfileId =
        normalizeCustomProfileId(stagedEntry.profileId) ?? doc.activeCustomProfile ?? 'custom';
      customProfiles[targetProfileId] = candidateBlock;
      nextActiveCustomProfile = targetProfileId;
    }
    const providers: Record<string, StoredProviderBlock> = {
      ...nextProviders,
      [provider]: candidateBlock,
    };
    const hasCustomProfiles = Object.keys(customProfiles).length > 0;
    if (hasCustomProfiles && nextActiveCustomProfile && customProfiles[nextActiveCustomProfile]) {
      providers.custom = customProfiles[nextActiveCustomProfile]!;
    }
    const nextStaged = { ...(extractPlainStagedRecord(doc.staged) ?? {}) };
    delete nextStaged[stagingId];
    writeProviderKeysDocumentAtomicSync(
      filePath,
      {
        version: 1,
        defaultProvider: provider,
        ...(hasCustomProfiles && nextActiveCustomProfile
          ? { activeCustomProfile: nextActiveCustomProfile }
          : {}),
        ...(hasCustomProfiles ? { customProfiles } : {}),
        providers,
        ...(Object.keys(nextStaged).length > 0 ? { staged: nextStaged } : {}),
      },
      opts,
    );
    return { committed: true, provider };
  });
}

export function setDefaultProviderInKeyFile(
  filePath: string,
  provider: CanonicalApiProviderKind,
  opts: SetDefaultProviderInKeyFileOptions = {},
): boolean {
  const requireProviderEntry = opts.requireProviderEntry !== false;
  const dir = path.dirname(filePath);
  let dirSt: fs.Stats;
  try {
    dirSt = fs.lstatSync(dir);
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return false;
    throw new ProviderKeysStoreError(409, 'CONFLICT', `Unable to verify provider-keys directory "${dir}"`, err);
  }
  if (dirSt.isSymbolicLink() || !dirSt.isDirectory()) {
    throw new ProviderKeysStoreError(
      409,
      'CONFLICT',
      `Refusing to access symlink or non-regular provider-keys directory "${dir}"`,
    );
  }
  if (requireProviderEntry && !isRegularFileSync(filePath)) return false;

  return withProviderKeysFileLockSync(filePath, () => {
    const { exists, doc } = readProviderKeysDocumentStrictSync(filePath, opts);
    if (!exists) return false;
    const providers = { ...(doc.providers ?? {}) };
    const customProfiles = { ...(doc.customProfiles ?? {}) };
    const hasCustomProfiles = Object.keys(customProfiles).length > 0;
    let nextActiveCustomProfile = doc.activeCustomProfile;

    if (provider === 'custom') {
      const requestedProfile = normalizeCustomProfileId(opts.profileId);
      if (opts.profileId !== undefined && nonEmpty(opts.profileId) && !requestedProfile) {
        return false;
      }
      if (requestedProfile) {
        if (!Object.hasOwn(customProfiles, requestedProfile)) return false;
        nextActiveCustomProfile = requestedProfile;
      } else {
        nextActiveCustomProfile = doc.activeCustomProfile ?? Object.keys(customProfiles)[0];
      }
      if (nextActiveCustomProfile && customProfiles[nextActiveCustomProfile]) {
        providers.custom = customProfiles[nextActiveCustomProfile]!;
      }
    }

    if (
      requireProviderEntry &&
      !Object.keys(providers).some((k) => normalizeCanonicalProviderKey(k) === provider)
    ) {
      return false;
    }
    if (
      normalizeCanonicalProviderKey(doc.defaultProvider) === provider &&
      !doc.activeProvider &&
      nextActiveCustomProfile === doc.activeCustomProfile &&
      JSON.stringify(doc.providers?.custom) === JSON.stringify(providers.custom)
    ) {
      return true;
    }
    const existingStaged = extractPlainStagedRecord(doc.staged);
    writeProviderKeysDocumentAtomicSync(
      filePath,
      {
        version: 1,
        defaultProvider: provider,
        ...(hasCustomProfiles && nextActiveCustomProfile
          ? { activeCustomProfile: nextActiveCustomProfile }
          : {}),
        ...(hasCustomProfiles ? { customProfiles } : {}),
        providers,
        ...(existingStaged ? { staged: existingStaged } : {}),
      },
      opts,
    );
    return true;
  });
}

export function removeProviderKeyFromFile(
  filePath: string,
  provider: CanonicalApiProviderKind,
  opts: RemoveProviderKeyOptions = {},
):
  | {
      doc: StoredProviderKeysDocument;
      removedBlock?: StoredProviderBlock;
      removedActiveCustomProfile?: boolean;
      nextActiveCustomProfile?: string;
      nextDefaultProvider: CanonicalApiProviderKind | undefined;
      rollback: () => void;
    }
  | undefined {
  const dir = path.dirname(filePath);
  let dirSt: fs.Stats;
  try {
    dirSt = fs.lstatSync(dir);
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return undefined;
    throw new ProviderKeysStoreError(409, 'CONFLICT', `Unable to verify provider-keys directory "${dir}"`, err);
  }
  if (dirSt.isSymbolicLink() || !dirSt.isDirectory()) {
    throw new ProviderKeysStoreError(
      409,
      'CONFLICT',
      `Refusing to access symlink or non-regular provider-keys directory "${dir}"`,
    );
  }

  return withProviderKeysFileLockSync(filePath, () => {
    const { exists, doc } = readProviderKeysDocumentStrictSync(filePath, opts);
    if (!exists) return undefined;
    const providers = { ...(doc.providers ?? {}) };
    const customProfiles = { ...(doc.customProfiles ?? {}) };
    let nextActiveCustomProfile = doc.activeCustomProfile;
    let removed = false;
    let removedBlock: StoredProviderBlock | undefined;
    let removedActiveCustomProfile = false;

    const requestedProfile =
      provider === 'custom' ? normalizeCustomProfileId(opts.profileId) : undefined;
    if (provider === 'custom' && opts.profileId !== undefined && nonEmpty(opts.profileId) && !requestedProfile) {
      return undefined;
    }

    if (provider === 'custom' && requestedProfile) {
      if (!Object.hasOwn(customProfiles, requestedProfile)) return undefined;
      removedBlock = customProfiles[requestedProfile];
      removedActiveCustomProfile = doc.activeCustomProfile === requestedProfile;
      delete customProfiles[requestedProfile];
      removed = true;
      for (const k of Object.keys(providers)) {
        if (normalizeCanonicalProviderKey(k) === 'custom') {
          delete providers[k];
        }
      }
      const remainingIds = Object.keys(customProfiles);
      if (remainingIds.length > 0) {
        nextActiveCustomProfile =
          !removedActiveCustomProfile &&
          doc.activeCustomProfile &&
          Object.hasOwn(customProfiles, doc.activeCustomProfile)
            ? doc.activeCustomProfile
            : remainingIds[0]!;
        providers.custom = customProfiles[nextActiveCustomProfile]!;
      } else {
        nextActiveCustomProfile = undefined;
      }
    } else {
      if (provider === 'custom' && Object.keys(customProfiles).length > 0) {
        removedBlock =
          (doc.activeCustomProfile ? customProfiles[doc.activeCustomProfile] : undefined) ??
          findProviderBlock(providers, 'custom');
        removedActiveCustomProfile = true;
        for (const k of Object.keys(customProfiles)) {
          delete customProfiles[k];
        }
        nextActiveCustomProfile = undefined;
        removed = true;
      }
      for (const k of Object.keys(providers)) {
        if (normalizeCanonicalProviderKey(k) === provider) {
          removedBlock ??= providers[k];
          delete providers[k];
          removed = true;
        }
      }
    }

    if (!removed) return undefined;
    const prevDefault = normalizeCanonicalProviderKey(doc.defaultProvider ?? doc.activeProvider) ?? undefined;
    const hasRemainingCustom = Object.keys(customProfiles).length > 0;
    const nextDefaultProvider = opts.resolveNextDefaultProvider
      ? opts.resolveNextDefaultProvider(providers, prevDefault)
      : prevDefault && (prevDefault !== provider || (provider === 'custom' && hasRemainingCustom))
        ? prevDefault
        : undefined;
    const updated: StoredProviderKeysDocument = {
      ...doc,
      providers,
    };
    if (nextDefaultProvider) {
      updated.defaultProvider = nextDefaultProvider;
    } else {
      delete updated.defaultProvider;
    }
    if (hasRemainingCustom) {
      updated.customProfiles = customProfiles;
      if (nextActiveCustomProfile) {
        updated.activeCustomProfile = nextActiveCustomProfile;
      } else {
        delete updated.activeCustomProfile;
      }
    } else {
      delete updated.customProfiles;
      delete updated.activeCustomProfile;
    }
    delete updated.activeProvider;
    writeProviderKeysDocumentAtomicSync(filePath, updated, opts);
    const rollback = () =>
      withProviderKeysFileLockSync(filePath, () => {
        // Never undo another credential edit made concurrently while actors/settings were syncing.
        if (
          JSON.stringify(readProviderKeysDocumentStrictSync(filePath, opts).doc) ===
          JSON.stringify(updated)
        ) {
          writeProviderKeysDocumentAtomicSync(filePath, doc, opts);
        }
      });
    return {
      doc,
      removedBlock,
      removedActiveCustomProfile,
      nextActiveCustomProfile,
      nextDefaultProvider,
      rollback,
    };
  });
}
