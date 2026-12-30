// Canonical sensitive-path security policy and TOCTOU/hardlink-safe upload reader.
// Single source of truth shared across @leaf/adapter-feishu, @leaf/gateway, @leaf/execd, and @leaf/kernel.

export {
  DEFAULT_SENSITIVE_READ_PATTERNS,
  DEFAULT_SENSITIVE_WRITE_PATTERNS,
  globPatternToRegex,
  isForbiddenUploadRootPath,
} from './security-policy/sensitive-path-rules.ts';
export {
  isSensitiveFilePath,
  type SensitivePathOptions,
  type SensitivePathResult,
} from './security-policy/sensitive-paths.ts';
export {
  UploadSecurityError,
  openVerifiedRegularFile,
  readFileSafelyForUpload,
  validateSafeUploadPath,
  type ReadFileSafelyForUploadOptions,
  type SafeUploadFileResult,
  type UploadSecurityErrorCode,
} from './security-policy/upload-reader.ts';
export {
  hashFileSafelyAsync,
  hashOpenFileAsync,
  openFileSafelyAsync,
  readFileSafelyAsync,
} from './security-policy/upload-reader-async.ts';
export {
  AMBIENT_PROVIDER_API_KEYS,
  CLAUDE_PARENT_SESSION_MARKER_KEYS,
  CLI_AUTH_ENV_VARS,
  CLOUD_HOST_CREDENTIAL_ENV_KEYS,
  LOCAL_CLI_PROVIDER_CONFIG_ENV_KEYS,
  allowsLocalAmbientCliEnv,
  hasConfiguredCliPoolEnv,
  isContainerIsolatedBoundary,
  isExplicitStrictSandboxRequested,
  isLocalCliProviderEnvKey,
  isSensitiveLocalCommandEnvKey,
  resolveCliBillingEnv,
  sanitizeLocalCommandEnv,
  shouldRequireSandboxedDelegate,
  stripAmbientProviderApiKeys,
} from './security-policy/env-and-sandbox-policy.ts';
