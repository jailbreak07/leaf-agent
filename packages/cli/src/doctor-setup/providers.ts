// Doctor/setup providers compatibility facade. Implementations live in cohesive submodules.
export {
  OFFICIAL_ENV_PREFIXES_BY_KIND,
  classifyApiKeyPrefix,
  findDisallowedSetupApiKeyEnvTargetReason,
  inferApiProvider,
  inspectProviderCredentials,
  isGeminiOpenAiCompatPath,
  resolveApiProviderEnvVarName,
  validateHttpUrlFlag,
} from './providers/credentials.ts';
export {
  applySettingsPatchInMemory,
  assertNotSilentProductionOverwrite,
  assertRegularOrMissingConfigTargetSync,
  assertSafeParentDirForWriteSync,
  inspectCorruptSetupConfigFiles,
  setSetupDefaultProviderInKeyFile,
  upsertSetupProviderKeyFile,
  writeSettingsPatchAtomic,
  type CorruptSetupConfigEntry,
} from './providers/config-store.ts';
export {
  SETUP_PROJECT_MARKERS,
  detectImplicitSetupProjectWorkspaceDir,
  isExistingSetupProjectDir,
  normalizeSetupPathKey,
  syncRunningRoots,
} from './providers/runtime-sync.ts';
