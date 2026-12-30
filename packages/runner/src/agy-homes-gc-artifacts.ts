// Shared helpers for `agy-homes` GC: read-only state DB snapshot, home directory
// scanner, `conversation_summaries.db` lineage reader, and Pass 2 persistent-home
// artifact inspection / lock-guarded quarantine.

export {
  canOpenStateDbReadOnly,
  computeDirSizeBytes,
  getDirNewestMtimeMs,
  isOneShotHomeSegment,
  loadStateDbSnapshot,
  recheckActorStateReadOnly,
  SANITIZED_RELEASE_CANARY_HOME_SEG,
  type ActorDbRow,
  type ActorSessionSnapshot,
  type AgyHomeArtifactCandidate,
  type AgyHomeCandidate,
  type ConversationLineage,
  type DbSnapshot,
  type PlannedConversationPrune,
  type PlannedSummariesPrune,
  type RecheckedActorState,
  type ResolvedSessionDisposition,
  type ScannedHomeDir,
} from './agy-homes-gc-artifacts/state-snapshot.ts';
export {
  evaluateOneShotPrecheck,
  readConversationLineageReadOnly,
  resolveSessionDisposition,
  scanHomeDirs,
} from './agy-homes-gc-artifacts/lineage-and-scan.ts';
export {
  inspectPersistentHomeArtifacts,
  quarantineArtifactsInsideLock,
} from './agy-homes-gc-artifacts/artifact-pruning.ts';
