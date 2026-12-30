// Core types, constants, error class, key display masking, and field normalizers
// for the 0600 provider-keys.json store.

import { isKeylessLocalProviderBaseUrl } from '../desktop-contracts/onboarding-probe.ts';
import { isLocalModelPlaceholderKey, providerAliases } from '../provider-descriptors.ts';
import type { CanonicalApiProviderKind } from '../turn-target.ts';

export const MAX_PROVIDER_KEYS_FILE_BYTES = 256 * 1024;
export const PROVIDER_KEYS_FILE_MODE = 0o600;
export const PROVIDER_KEYS_DIR_MODE = 0o700;

export const STAGED_ENTRY_TTL_MS = 60 * 60 * 1000;
export const MAX_STAGED_ENTRIES = 16;

export const UNSAFE_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
export const CRLF_OR_NUL_RE = /[\r\n\0]/;
const CUSTOM_PROFILE_ID_RE = /^[a-z0-9][a-z0-9._:-]{0,127}$/;

export type ProviderKeysApiMode = 'chat' | 'responses' | 'anthropic';

export const PROVIDER_KEYS_KIND_ALIASES: Readonly<Record<string, CanonicalApiProviderKind>> = providerAliases.providerKeys;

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

export function nonEmpty(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

export function stripLeadingUtf8Bom(raw: string): string {
  return raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
}

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function maskProviderApiKeyFingerprint(apiKey: string): string {
  const trimmed = apiKey.trim();
  return trimmed.length < 8 ? '****' : `****${trimmed.slice(-4)}`;
}

// Local runtimes may require a nonempty SDK token even when the service needs no key.
export function providerKeyDisplay(apiKey: string | undefined, baseUrl?: string) {
  if (!apiKey) return {};
  return isLocalModelPlaceholderKey(apiKey)
    && isKeylessLocalProviderBaseUrl(baseUrl)
    ? { keyless: true }
    : { keyFingerprint: maskProviderApiKeyFingerprint(apiKey) };
}

export function normalizeCustomProfileId(raw: unknown): string | undefined {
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
