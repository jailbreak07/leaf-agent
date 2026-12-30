// Unified read-only pinned-note loader and scope evaluator.
// Reads system-pinned notes from `messages_meta` (kind='note', meta.systemPin=true),
// supporting roles, include, exclude, and subtree inheritance.

export {
  DEFAULT_MAX_USER_PROFILE_TOKENS,
  USER_PROFILE_TOPIC,
  deriveNoteTopic,
  estimateNoteTokens,
  formatUserProfileBlock,
  isUserProfileTopic,
  partitionUserProfilePins,
  renderMemoryBodyForPrompt,
  type FormattedUserProfile,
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
  isActorAuthorizedForAllPinnedAudit,
  listAllPinnedNotes,
  listPinnedNotesByScopes,
  listPinnedNotesForActor,
} from './pinned-notes/queries.ts';
