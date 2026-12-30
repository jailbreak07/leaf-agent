export {
  canonicalCliFromName, inferLegacyContinuationKey, isContinuationCompatible,
  countActorCompacts, isPreCompactSessionId, RECENT_CONTINUITY_SCAN_LIMIT,
  findLatestCompactId,
} from './harness-session-continuity/base.ts';
export { findPriorAgySession, findPriorDelegateSession } from './harness-session-continuity/scan.ts';
export {
  MAX_AGY_CONTINUITY_HISTORY_BYTES, DEFAULT_AGY_CONTINUITY_HISTORY_BYTES,
  resolveContinuityHistoryMaxBytes, MAX_PERSISTED_ASSISTANT_SUMMARY_BYTES,
  sanitizeContinuitySummaryText, sanitizePersistedAssistantSummary,
} from './harness-session-continuity/history.ts';
export type {
  ComposeAssistantOutboundSummaryOptions, ComposeAssistantOutboundSummaryResult,
} from './harness-session-continuity/history.ts';
export { composeAssistantOutboundSummary } from './harness-session-continuity/outbound.ts';
export { buildAgyContinuityHistory } from './harness-session-continuity/build.ts';
export {
  isSessionInUseFailure, resolveSessionInUseRetryDelayMs, waitAbortableMs,
  isResumeSessionNotFoundFailure, normalizeDelegatePromptModel, resolveWorkerPromptMetadata,
  buildDelegateResumeRecoveryPrompt, augmentDelegateTurnPrompt,
} from './harness-session-continuity/recovery.ts';
