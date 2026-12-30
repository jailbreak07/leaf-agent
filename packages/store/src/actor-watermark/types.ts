export interface ActorPinnedNotesSummary {
  count: number;
  tokens: number;
  items: Array<{
    id: string;
    scope: string;
    topic: string;
    pinnedBy: string | null;
    tokens: number;
    source: 'note';
  }>;
}

export interface ActorContextWatermark {
  activeEntries: number;
  activeTokens: number;
  viewTokens: number;
  pinnedNotes: ActorPinnedNotesSummary;
  compactCount: number;
  completedCompacts: number;
  contextWindowTokens: number | null;
  compactAtTokens: number;
  configuredCompactAtTokens?: number;
  modelContextWindowTokens?: number | null;
  contextUtilizationPct: number | null;
  isFreshPostCompactSession: boolean;
  latestPostCompactSessionId: string | null;
}

export interface ActorStatusSnapshot extends ActorContextWatermark {
  actorId: string;
  actor: Record<string, unknown> | null;
  inboxReady: number;
  inboxScheduled: number;
  openIssues: number;
  waitingCount: number;
}

export interface ActorPostCompactLightMetrics {
  compactCount: number;
  latestCompactBoundaryId: string;
  compactBaselineTokens?: number | null;
  contextWindowTokens: number | null;
  modelContextWindowTokens: number | null;
  latestCommittedTurnId: string | null;
  latestCommittedCreatedAt: number | null;
  latestPostCompactSessionId: string | null;
}

export interface ResolvedEffectiveActorContext {
  usedTokens: number | null;
  /** Retained post-compact handoff baseline tokens before the first post-compact turn settles. */
  compactBaselineTokens: number | null;
  modelContextWindowTokens: number | null;
  configuredCompactAtTokens: number;
  effectiveCompactAtTokens: number;
  contextUtilizationPct: number | null;
  isFreshPostCompactSession: boolean;
  fromLiveTelemetry: boolean;
}

export interface LatestCompactBoundary {
  id: string;
  seq: number;
  created_at: number;
  active_view_pos: number | null;
  token_count: number;
}

export interface PostCompactCandidateRow {
  id: string;
  ctx_tokens: number | null;
  model_window_tokens: number | null;
  turn_id: string | null;
  created_at: number | null;
  session_boundary: string | null;
  session_seq: number | null;
  sid: string | null;
}

export interface VerifiedResumeSession {
  id: string;
  /** The runner has already ruled out reuse of a pre-compact ID at this boundary. */
  compactBoundary: string;
}
