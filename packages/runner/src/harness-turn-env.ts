// Unified barrel re-exporting all harness turn environment, session continuity,
// child HOME/credential seeding, and usage / account_fatal helpers.

export {
  augmentDelegateTurnPrompt,
  buildAgyContinuityHistory,
  buildDelegateResumeRecoveryPrompt,
  countActorCompacts,
  findLatestCompactId,
  findPriorAgySession,
  findPriorDelegateSession,
  isContinuationCompatible,
  isPreCompactSessionId,
  isResumeSessionNotFoundFailure,
  isSessionInUseFailure,
  resolveSessionInUseRetryDelayMs,
  waitAbortableMs,
} from './harness-session-continuity.ts';

export {
  buildAgyChildEnv,
  buildDelegateRuntimeEnv,
  ensurePersistentActorHome,
  isSensitiveHostDaemonEnvKey,
  normalizeExecutor,
  resolveDelegateWorktreePaths,
} from './harness-child-env.ts';

export {
  detectAccountFatal,
  detectEndedByCtxPost,
  detectStderrAccountFatalNarrow,
  extractDelegateUsage,
  extractExternalSessionId,
} from './harness-usage-and-fatal.ts';
