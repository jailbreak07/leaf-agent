export {
  DEFAULT_COMPACT_AT_TOKENS,
  resolveCompactThresholds,
  resolveRuntimeCompactAtTokens,
  type CompactThresholds,
  type ResolveCompactAtTokensOptions,
} from '../../platform/src/index.ts';
export {
  queryActorPostCompactMetricsLight,
  queryLatestCompactBoundaryId,
} from './actor-watermark/post-compact-scan.ts';
export {
  formatActorContextSummary,
  formatTokenCount,
  queryActorContextWatermark,
  queryActorStatusSnapshot,
  resolveEffectiveActorContextMetrics,
} from './actor-watermark/snapshot.ts';
export {
  POST_COMPACT_ASSISTANT_WHERE,
  buildActiveViewPosByEntrySql,
  buildInactiveViewEntriesForActorSql,
  buildLatestCompactBoundarySql,
  buildPostCompactCandidatesSql,
  buildPreCompactSessionIdsForActorSql,
} from './actor-watermark/sql.ts';
export type {
  ActorContextWatermark,
  ActorPinnedNotesSummary,
  ActorPostCompactLightMetrics,
  ActorStatusSnapshot,
  ResolvedEffectiveActorContext,
} from './actor-watermark/types.ts';
