import type { DatabaseSync } from 'node:sqlite';
import {
  resolveCompactThresholds,
  resolveRuntimeCompactAtTokens,
  type ResolveCompactAtTokensOptions,
} from '../../../platform/src/index.ts';
import { hasTableColumn, resolveSqliteDbFilePath } from '../db.ts';
import { readLiveActorContextTelemetry } from '../live-context-telemetry.ts';
import { listPinnedNotesForActor, type PinnedNoteRecord } from '../pinned-notes.ts';
import { queryActorPostCompactMetricsLight } from './post-compact-scan.ts';
import type {
  ActorContextWatermark,
  ActorPostCompactLightMetrics,
  ActorStatusSnapshot,
  ResolvedEffectiveActorContext,
} from './types.ts';

const CLOSED_SQL = "('done', 'cancelled', 'closed', 'not_planned')";

export function formatTokenCount(n: number): string {
  const safe = Number.isFinite(n) ? Math.trunc(n) : 0;
  return String(safe).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

export function formatActorContextSummary(
  snap: Pick<
    ActorContextWatermark,
    | 'contextWindowTokens'
    | 'compactAtTokens'
    | 'activeEntries'
    | 'activeTokens'
    | 'isFreshPostCompactSession'
  > & {
    pinnedTokens?: number;
    pinnedNotes?: { tokens: number };
  },
): string {
  const thresholdStr = formatTokenCount(snap.compactAtTokens);
  if (snap.contextWindowTokens !== null && snap.contextWindowTokens > 0) {
    const pctStr =
      snap.compactAtTokens > 0
        ? `${((snap.contextWindowTokens / snap.compactAtTokens) * 100).toFixed(1)}%`
        : '0.0%';
    const entryWord = snap.activeEntries === 1 ? 'entry' : 'entries';
    return `${formatTokenCount(snap.contextWindowTokens)} / ${thresholdStr} tokens (${pctStr}, ${snap.activeEntries} active ${entryWord})`;
  }

  const pinnedTok = snap.pinnedTokens ?? snap.pinnedNotes?.tokens ?? 0;
  if (snap.isFreshPostCompactSession) {
    return `fresh session (handoff ${formatTokenCount(snap.activeTokens)}t + pinned ~${formatTokenCount(pinnedTok)}t; live window measured after turn 1, threshold ${thresholdStr})`;
  }
  const entryWord = snap.activeEntries === 1 ? 'entry' : 'entries';
  return `fresh session (${snap.activeEntries} active ${entryWord} ${formatTokenCount(snap.activeTokens)}t + pinned ~${formatTokenCount(pinnedTok)}t; live window measured after turn 1, threshold ${thresholdStr})`;
}

/**
 * Merges fresh `live-context-telemetry` (when matching the current compact boundary and not
 * superseded by a committed turn) with committed post-compact metrics, and applies the
 * canonical model-window-clamped `resolveCompactThresholds` (`T100`) ceiling.
 */
export function resolveEffectiveActorContextMetrics(
  db: DatabaseSync,
  actorId: string,
  light: ActorPostCompactLightMetrics,
  opts?: number | ResolveCompactAtTokensOptions,
  extra?: {
    nowMs?: number;
    skipLiveTelemetry?: boolean;
  },
): ResolvedEffectiveActorContext {
  const env = typeof opts === 'object' && opts !== null ? opts.env : undefined;
  const explicitDbPath = typeof opts === 'object' && opts !== null ? opts.dbPath : undefined;
  const effectiveDbPath = explicitDbPath ?? resolveSqliteDbFilePath(db);
  const resolvedCompactAtOpts: number | ResolveCompactAtTokensOptions | undefined =
    typeof opts === 'number'
      ? opts
      : opts !== undefined
        ? effectiveDbPath && !opts.dbPath
          ? { ...opts, dbPath: effectiveDbPath }
          : opts
        : effectiveDbPath
          ? { dbPath: effectiveDbPath }
          : undefined;
  const configuredCompactAtTokens = resolveRuntimeCompactAtTokens(resolvedCompactAtOpts);

  let usedTokens = light.contextWindowTokens;
  let modelContextWindowTokens = light.modelContextWindowTokens;
  let fromLiveTelemetry = false;

  if (!extra?.skipLiveTelemetry) {
    const live = readLiveActorContextTelemetry(actorId, effectiveDbPath, {
      db,
      nowMs: extra?.nowMs,
      env,
    });
    const validLive = live && live.compactBoundary === light.latestCompactBoundaryId ? live : null;
    if (validLive) {
      let useLive = false;
      if (light.contextWindowTokens === null) {
        useLive = true;
      } else {
        const sameTurnAlreadyCommitted = Boolean(
          validLive.turnId &&
            light.latestCommittedTurnId &&
            validLive.turnId === light.latestCommittedTurnId,
        );
        const committedStrictlyNewer = Boolean(
          light.latestCommittedCreatedAt !== null &&
            light.latestCommittedCreatedAt > validLive.updatedAt,
        );
        if (!sameTurnAlreadyCommitted && !committedStrictlyNewer) {
          useLive = true;
        }
      }
      if (useLive) {
        usedTokens = validLive.contextTokens;
        fromLiveTelemetry = true;
      }
      modelContextWindowTokens =
        (useLive ? validLive.contextWindowTokens : undefined) ??
        light.modelContextWindowTokens ??
        validLive.contextWindowTokens ??
        null;
    }
  }

  const effectiveCompactAtTokens = resolveCompactThresholds({
    contextWindowTokens: modelContextWindowTokens,
    compactAtTokens: configuredCompactAtTokens,
  }).auto100Tokens;

  const contextUtilizationPct =
    usedTokens !== null && effectiveCompactAtTokens > 0
      ? Math.round((usedTokens / effectiveCompactAtTokens) * 1000) / 10
      : null;
  const isFreshPostCompactSession = light.compactCount > 0 && usedTokens === null;
  const compactBaselineTokens =
    isFreshPostCompactSession &&
    light.latestPostCompactSessionId === null &&
    typeof light.compactBaselineTokens === 'number' &&
    Number.isFinite(light.compactBaselineTokens) &&
    light.compactBaselineTokens > 0
      ? Math.trunc(light.compactBaselineTokens)
      : null;

  return {
    usedTokens,
    compactBaselineTokens,
    modelContextWindowTokens,
    configuredCompactAtTokens,
    effectiveCompactAtTokens,
    contextUtilizationPct,
    isFreshPostCompactSession,
    fromLiveTelemetry,
  };
}

/**
 * Unified store truth for an actor's post-compact live context window watermark,
 * active view entry stats, pinned system-prompt footprint, and effective compact threshold.
 */
export function queryActorContextWatermark(
  db: DatabaseSync,
  actorId: string,
  opts?: number | ResolveCompactAtTokensOptions,
  preloadedActor?: Record<string, unknown> | null,
): ActorContextWatermark {
  const actor =
    preloadedActor !== undefined
      ? preloadedActor
      : ((db
          .prepare(`SELECT id, kind, parent_id, project_id FROM actors WHERE id = ?`)
          .get(actorId) as Record<string, unknown> | undefined) ?? null);

  const viewStats = db
    .prepare(
      `SELECT COUNT(*) AS active_entries, COALESCE(SUM(token_count), 0) AS active_tokens
       FROM view_entries WHERE actor_id = ? AND active = 1`,
    )
    .get(actorId) as { active_entries: number; active_tokens: number };
  const activeEntries = Number(viewStats.active_entries);
  const activeTokens = Number(viewStats.active_tokens);

  let pinnedItems: PinnedNoteRecord[] = [];
  try {
    pinnedItems = listPinnedNotesForActor(
      db,
      actor
        ? {
            id: String(actor.id),
            kind: String(actor.kind),
            parentId: (actor.parent_id as string | null) ?? null,
            projectId: (actor.project_id as string | null) ?? null,
          }
        : { id: actorId, kind: actorId === 'root' ? 'root' : 'worker' },
    );
  } catch {
    // ignore if older schema
  }
  const pinnedTokens = pinnedItems.reduce((acc, item) => acc + item.tokens, 0);

  const light = queryActorPostCompactMetricsLight(db, actorId, { activeEntries });
  const effective = resolveEffectiveActorContextMetrics(db, actorId, light, opts);

  return {
    activeEntries,
    activeTokens,
    viewTokens: activeTokens,
    pinnedNotes: {
      count: pinnedItems.length,
      tokens: pinnedTokens,
      items: pinnedItems.map((n) => ({
        id: n.id,
        scope: n.scope,
        topic: n.topic,
        pinnedBy: n.pinnedBy,
        tokens: n.tokens,
        source: n.source,
      })),
    },
    compactCount: light.compactCount,
    completedCompacts: light.compactCount,
    contextWindowTokens: effective.usedTokens,
    compactAtTokens: effective.effectiveCompactAtTokens,
    configuredCompactAtTokens: effective.configuredCompactAtTokens,
    modelContextWindowTokens: effective.modelContextWindowTokens,
    contextUtilizationPct: effective.contextUtilizationPct,
    isFreshPostCompactSession: effective.isFreshPostCompactSession,
    latestPostCompactSessionId: light.latestPostCompactSessionId,
  };
}

export function queryActorStatusSnapshot(
  db: DatabaseSync,
  actorId: string,
  nowMs: number,
  opts?: number | ResolveCompactAtTokensOptions,
): ActorStatusSnapshot {
  const contextGenSelect = hasTableColumn(db, 'actors', 'context_generation')
    ? 'context_generation'
    : '0 AS context_generation';
  const workspaceJsonSelect = hasTableColumn(db, 'actors', 'workspace_json')
    ? 'workspace_json'
    : 'NULL AS workspace_json';
  const actor = db
    .prepare(
      `SELECT id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, ${contextGenSelect}, ${workspaceJsonSelect}, updated_at
       FROM actors WHERE id = ?`,
    )
    .get(actorId) as Record<string, unknown> | undefined;

  const watermark = queryActorContextWatermark(db, actorId, opts, actor ?? null);

  const inboxReady = Number(
    (
      db
        .prepare(
          `SELECT COUNT(*) AS c FROM inbox
           WHERE target_actor_id = ? AND drained_at IS NULL AND deliver_at <= ?`,
        )
        .get(actorId, nowMs) as { c: number }
    ).c,
  );
  const inboxScheduled = Number(
    (
      db
        .prepare(
          `SELECT COUNT(*) AS c FROM inbox
           WHERE target_actor_id = ? AND drained_at IS NULL AND deliver_at > ?`,
        )
        .get(actorId, nowMs) as { c: number }
    ).c,
  );

  const openIssues = Number(
    (
      db
        .prepare(`SELECT COUNT(*) AS c FROM issues WHERE status NOT IN ${CLOSED_SQL}`)
        .get() as { c: number }
    ).c,
  );

  let waitingCount = 0;
  try {
    waitingCount = Number(
      (
        db
          .prepare(`SELECT COUNT(*) AS c FROM actor_waits WHERE actor_id = ? AND status = 'waiting'`)
          .get(actorId) as { c: number }
      ).c,
    );
  } catch {
    // ignore if older schema
  }

  return {
    actorId,
    actor: actor ?? null,
    ...watermark,
    inboxReady,
    inboxScheduled,
    openIssues,
    waitingCount,
  };
}
