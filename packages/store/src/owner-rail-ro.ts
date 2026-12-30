// Owner 2-Section Left-Rail Projection & Read-Only helpers for
// `owner_requests` and `issue_close_events`.
// Pure read-only SQLite queries, 100% backward-compatible with legacy DBs.

export { nonCancelledInboxSqlPredicate } from './owner-inbox.ts';
export { getOwnerRailFreshnessToken } from './owner-rail/freshness.ts';
export {
  buildOwnerRailInboxDeltaSql,
  buildOwnerRailOwnerAuthoredInboxSql,
  buildOwnerRailUserInboxSql,
} from './owner-rail/inbox-index.ts';
export {
  NON_OWNER_VISIBLE_REPLY_KINDS_SQL,
  OWNER_EXPOSURE_EXCLUDED_INBOX_KINDS,
  OWNER_EXPOSURE_EXCLUDED_INBOX_KINDS_SQL,
  buildNextScheduledOwnerInboxSql,
  buildOwnerVisibleIssueRepliesWhere,
  deliveredInboxSqlPredicate,
  ownerExposureInboxSqlPredicate,
  ownerPendingEligibleAiInboxSqlPredicate,
  ownerVisibleAiInboxSqlPredicate,
  queryNextScheduledOwnerInboxDeliverAt,
  resolveCanonicalIssueResult,
  shouldExposeIssueForInboxMessage,
} from './owner-rail/predicates.ts';
export { queryOwnerLeftRail } from './owner-rail/projection.ts';
export {
  batchLoadIssueDeliverableUpdatedAt,
  batchLoadLatestCloseEvents,
  batchLoadOpenOwnerRequests,
  buildOwnerIssueStateProjection,
  loadIssueCloseEvents,
  queryIssueOwnerRequests,
  resolveDeliverableTabUpdatedAt,
} from './owner-rail/requests-and-closures.ts';
export {
  DEFAULT_OWNER_RAIL_CLOSED_RECENT_LIMIT,
  type OwnerIssueStateProjection,
  type OwnerRailCloseSummary,
  type OwnerRailItem,
  type OwnerRailProjection,
  type OwnerRailQueryOptions,
  type OwnerRailRequestSummary,
} from './owner-rail/types.ts';
