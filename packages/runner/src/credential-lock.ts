// Compatibility exports for Runner callers. Execd uses the same lock and CAS implementation.
export {
  DEFAULT_CLI_CREDENTIAL_SYNC_PATHS,
  SeedCredentialPreflightError,
  getDefaultCredentialSyncPathsForCli,
  isSeedCredentialPreflightError,
  preflightSeedCredentials,
  resolveCredentialSyncPaths,
  resolveSlotCredentialLockBase,
  resolveSlotCredentialLockPath,
  syncSlotCredentialsToActorHome,
  withSlotCredentialLock,
  type PreflightSeedCredentialsFsOps,
  type PreflightSeedCredentialsOptions,
  type SeedCredentialDiagnostic,
  type SeedCredentialPreflightCode,
  type SeedCredentialPreflightResult,
  type SyncSlotCredentialsOptions,
  type SyncSlotCredentialsResult,
  assertNoSymlinkEscape,
  validateRelativeCredentialPath,
} from '../../harness/src/index.ts';
export * from './credential-writeback.ts';
