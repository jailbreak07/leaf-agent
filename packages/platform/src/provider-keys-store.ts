// Single source of truth (SSOT) for reading, validating, merging, staging,
// committing, switching defaultProvider, and atomically persisting 0600
// provider-keys.json across Gateway and CLI (`leaf setup` / `leaf doctor`).

export {
  MAX_PROVIDER_KEYS_FILE_BYTES,
  PROVIDER_KEYS_DIR_MODE,
  PROVIDER_KEYS_FILE_MODE,
  PROVIDER_KEYS_KIND_ALIASES,
  ProviderKeysStoreError,
  extractPlainHeaders,
  maskProviderApiKeyFingerprint,
  normalizeCanonicalProviderKey,
  normalizeProviderKeysApiMode,
  providerKeyDisplay,
  type CommitStagedProviderKeyOptions,
  type ProviderKeyUpsertEntry,
  type ProviderKeysApiMode,
  type ReadProviderKeysOptions,
  type RedactedProviderCredentialSummary,
  type RemoveProviderKeyOptions,
  type SetDefaultProviderInKeyFileOptions,
  type StageProviderKeyOptions,
  type StagedProviderEntry,
  type StoredKeySlot,
  type StoredProviderBlock,
  type StoredProviderKeysDocument,
  type UpsertProviderKeyOptions,
} from './provider-keys-store/types-and-normalize.ts';
export {
  buildNextProviderBlock,
  endpointsMatchForApiModeInheritance,
  extractPrimaryProviderCredential,
  extractProviderBlockSlots,
  findProviderBlock,
  isOfficialProviderDefaultOrigin,
  normalizeProviderEndpoint,
  originsMatchForKeyInheritance,
  providerBlockUrlError,
  resolveDeduplicatedProviderBlock,
  validateProviderBaseUrl,
} from './provider-keys-store/block-merge.ts';
export {
  assertSafeProviderKeysParentDirSync,
  readProviderKeysDocumentSafeSync,
  readProviderKeysDocumentStrictSync,
  writeProviderKeysDocumentAtomicSync,
  writeProviderKeysRawAtomicSync,
} from './provider-keys-store/document-io.ts';
export {
  commitStagedProviderKeyInFile,
  hasStagedProviderKeyInFile,
  stageProviderKeyInFile,
} from './provider-keys-store/staging.ts';
export {
  removeProviderKeyFromFile,
  setDefaultProviderInKeyFile,
  upsertProviderKeyInFile,
} from './provider-keys-store/mutations.ts';
