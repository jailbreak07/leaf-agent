// Unified read-only pinned-note loader and scope evaluator.
// Reads system-pinned notes from `messages_meta` (kind='note', meta.systemPin=true),
// supporting roles, include, exclude, and subtree inheritance.

export {
  DEFAULT_MAX_USER_PROFILE_TOKENS,
  DEFAULT_PINNED_MEMORY_MAX_CHARS,
  USER_PROFILE_TOPIC,
  deriveNoteTopic,
  estimateNoteTokens,
  evaluatePinnedMemoryBudget,
  formatPinnedMemoryLine,
  formatUserProfileBlock,
  isUserProfileTopic,
  partitionUserProfilePins,
  renderMemoryBodyForPrompt,
  type FormattedUserProfile,
  type PinnedMemoryBudgetEntry,
  type PinnedMemoryBudgetEvaluation,
  type PinnedMemoryNoteStatus,
  type PinnedMemoryOmissionReason,
} from './pinned-notes/rendering.ts';
export {
  PinScopeValidationError,
  parseAndNormalizePinScope,
  type ParsedPinScope,
  type PinScopeRuleItem,
  type PinScopeRuleObject,
} from './pinned-notes/scope-parser.ts';
export {
  buildActorScopes,
  isPinnedScopeVisibleToWorkers,
  matchesPinnedScopes,
  type AllPinnedNoteRecord,
  type PinnedNoteRecord,
  type PinnedNoteVisibility,
  type PinnedScopeFilterOptions,
  type ScopeActorDescriptor,
} from './pinned-notes/scope-matching.ts';
export {
  DEFAULT_PINNED_NOTE_LIMIT,
  collectActorAncestors,
  evaluatePinnedMemoryBudgetForActor,
  isActorAuthorizedForAllPinnedAudit,
  listActiveRootActors,
  listAllPinnedNotes,
  listPinnedNotesByScopes,
  listPinnedNotesForActor,
  queryRootPinnedMemoryBudgetDiagnostics,
  resolveScopeActorDescriptor,
  type ActorPinnedMemoryBudgetResult,
  type PinnedMemoryBudgetDiagnostics,
  type PinnedMemoryBudgetDiagnosticsActor,
} from './pinned-notes/queries.ts';
