import type { DatabaseSync } from 'node:sqlite';
import type { ResolveCompactAtTokensOptions } from '../../../platform/src/index.ts';
import {
  resolveEffectiveActorContextMetrics,
  resolveRuntimeCompactAtTokens,
} from '../actor-watermark.ts';
import {
  forEachChunk,
  hasTable,
  resolveSqliteDbFilePath,
  sqlPlaceholders,
  withPinnedDbSchema,
} from '../db.ts';
import {
  hasLiveActorContextTelemetryInMemory,
  listLiveActorContextTelemetrySidecarFiles,
  resolveLiveTelemetrySidecarFilename,
} from '../live-context-telemetry.ts';
import {
  assembleActorObservation,
  mapWorktreeLeaseRow,
  normalizeProcessState,
  readRunningTurn,
} from './observation-query.ts';
import { batchQueryActorPostCompactMetricsLight } from './post-compact-metrics.ts';
import { queryExactViewEntries } from './post-compact-queries.ts';
import {
  DEFAULT_MAX_BATCH_GIT_PROBES,
  SQL_IN_CHUNK_SIZE,
  type ActorThreeAxisObservation,
  type ActorWorkspaceLeaseSummary,
  type BatchedLatestCompactBoundary,
  type QueryActorObservationsBatchOptions,
  type RawWorktreeLeaseRow,
  type RunningTurnObservation,
  type RunningTurnRow,
  type ViewEntryProbePair,
  type WorkspaceGitProbeResult,
} from './types.ts';
import {
  probeWorkspaceGitStateAsync,
  resolveAuthoritativeWorkspace,
} from './workspace-git.ts';

function forEachIdChunk(ids: readonly string[], fn: (chunk: string[], placeholders: string) => void): void {
  forEachChunk(ids, SQL_IN_CHUNK_SIZE, (chunk) => fn(chunk, sqlPlaceholders(chunk.length)));
}

/**
 * Batched 3-axis actor observation for list views (`ctx ps`):
 * avoids N+1 SQLite queries (turn_attempts, actor_waits, worktree_leases, compact counts,
 * active view entries, assistant-message presence) and bounds synchronous `git status`
 * probing to active non-terminal worktrees only.
 */
export function queryActorObservationsBatch(
  db: DatabaseSync,
  actorRows: readonly Record<string, unknown>[],
  opts: QueryActorObservationsBatchOptions = {},
): Map<string, ActorThreeAxisObservation> {
  return withPinnedDbSchema(db, () => queryActorObservationsBatchPinned(db, actorRows, opts));
}

function queryActorObservationsBatchPinned(
  db: DatabaseSync,
  actorRows: readonly Record<string, unknown>[],
  opts: QueryActorObservationsBatchOptions = {},
): Map<string, ActorThreeAxisObservation> {
  const result = new Map<string, ActorThreeAxisObservation>();
  if (actorRows.length === 0) return result;

  const nowMs = opts.nowMs ?? Date.now();
  const compactEnv =
    typeof opts.compactAtOpts === 'object' && opts.compactAtOpts !== null ? opts.compactAtOpts.env : undefined;
  const explicitDbPath =
    typeof opts.compactAtOpts === 'object' && opts.compactAtOpts !== null ? opts.compactAtOpts.dbPath : undefined;
  const effectiveDbPath = explicitDbPath ?? resolveSqliteDbFilePath(db);
  const resolvedCompactAtOpts: number | ResolveCompactAtTokensOptions | undefined =
    typeof opts.compactAtOpts === 'number'
      ? opts.compactAtOpts
      : opts.compactAtOpts !== undefined
        ? effectiveDbPath && !opts.compactAtOpts.dbPath
          ? { ...opts.compactAtOpts, dbPath: effectiveDbPath }
          : opts.compactAtOpts
        : effectiveDbPath
          ? { dbPath: effectiveDbPath }
          : undefined;
  const configuredCap = resolveRuntimeCompactAtTokens(resolvedCompactAtOpts);
  const perActorCompactAtOpts: ResolveCompactAtTokensOptions = {
    explicit: configuredCap,
    ...(effectiveDbPath ? { dbPath: effectiveDbPath } : {}),
    ...(compactEnv ? { env: compactEnv } : {}),
  };
  const liveSidecarFiles = listLiveActorContextTelemetrySidecarFiles(effectiveDbPath, compactEnv);
  const gitProbeCache = opts.gitProbeCache ?? new Map<string, WorkspaceGitProbeResult>();
  const maxGitProbes =
    opts.maxGitStatusProbes !== undefined
      ? Math.max(0, Math.floor(opts.maxGitStatusProbes))
      : DEFAULT_MAX_BATCH_GIT_PROBES;

  const actorIds: string[] = [];
  const seenIds = new Set<string>();
  for (const row of actorRows) {
    const id = String(row.id);
    if (!seenIds.has(id)) {
      seenIds.add(id);
      actorIds.push(id);
    }
  }

  const runningTurnByActor = new Map<string, RunningTurnObservation>();
  const pendingWaitsByActor = new Map<string, number>();
  const activeLeasesByActor = new Map<string, ActorWorkspaceLeaseSummary[]>();
  const compactCountByActor = new Map<string, number>();
  const latestCompactByActor = new Map<string, BatchedLatestCompactBoundary>();
  const activeViewEntriesByActor = new Map<string, number>();
  const activeViewPosByActor = new Map<string, Map<string, number>>();

  try {
    forEachIdChunk(actorIds, (chunk, placeholders) => {
      const rows = db
        .prepare(
          `SELECT actor_id, turn_id, started_at, updated_at FROM turn_attempts
           WHERE status = 'running' AND actor_id IN (${placeholders})
           ORDER BY lease_epoch DESC, updated_at DESC`,
        )
        .all(...chunk) as Array<RunningTurnRow & { actor_id: string }>;
      for (const r of rows) {
        if (runningTurnByActor.has(r.actor_id)) continue;
        runningTurnByActor.set(r.actor_id, readRunningTurn(r));
      }
    });
  } catch {
    // older/minimal DB without turn_attempts
  }

  try {
    forEachIdChunk(actorIds, (chunk, placeholders) => {
      const rows = db
        .prepare(
          `SELECT actor_id, COUNT(*) AS c FROM actor_waits
           WHERE status = 'waiting' AND actor_id IN (${placeholders})
           GROUP BY actor_id`,
        )
        .all(...chunk) as Array<{ actor_id: string; c: number }>;
      for (const r of rows) {
        pendingWaitsByActor.set(r.actor_id, Number(r.c ?? 0));
      }
    });
  } catch {
    // older/minimal DB without actor_waits
  }

  try {
    if (hasTable(db, 'worktree_leases')) {
      forEachIdChunk(actorIds, (chunk, placeholders) => {
        const rows = db
          .prepare(
            `SELECT actor_id, lease_id, node_id, status, lease_epoch, turn_id, branch, expires_at
             FROM worktree_leases
             WHERE status IN ('active', 'waiting_node')
               AND expires_at > ?
               AND actor_id IN (${placeholders})
             ORDER BY lease_epoch DESC, acquired_at DESC`,
          )
          .all(nowMs, ...chunk) as unknown as Array<RawWorktreeLeaseRow & { actor_id: string }>;
        for (const r of rows) {
          let list = activeLeasesByActor.get(r.actor_id);
          if (!list) {
            list = [];
            activeLeasesByActor.set(r.actor_id, list);
          }
          list.push(mapWorktreeLeaseRow(r));
        }
      });
    }
  } catch {
    // ignore if older schema
  }

  try {
    forEachIdChunk(actorIds, (chunk, placeholders) => {
      const compactRows = db
        .prepare(
          `SELECT actor_id, id, rowid AS seq, created_at, token_count FROM messages_meta
           WHERE kind = 'compact' AND actor_id IN (${placeholders})`,
        )
        .all(...chunk) as Array<{ actor_id: string; id: string; seq: number; created_at: number; token_count?: number }>;
      for (const r of compactRows) {
        compactCountByActor.set(r.actor_id, (compactCountByActor.get(r.actor_id) ?? 0) + 1);
        const seq = Number(r.seq);
        const createdAt = Number(r.created_at);
        const tok = Number(r.token_count ?? 0);
        const prev = latestCompactByActor.get(r.actor_id);
        if (!prev || createdAt > prev.created_at || (createdAt === prev.created_at && seq > prev.seq)) {
          latestCompactByActor.set(r.actor_id, {
            id: r.id,
            seq,
            created_at: createdAt,
            active_view_pos: null,
            token_count: Number.isFinite(tok) && tok > 0 ? Math.trunc(tok) : 0,
          });
        }
      }
    });
  } catch {
    // ignore if older schema
  }

  try {
    forEachIdChunk(actorIds, (chunk, placeholders) => {
      const viewCounts = db
        .prepare(
          `SELECT actor_id, COUNT(*) AS c FROM view_entries
           WHERE active = 1 AND actor_id IN (${placeholders})
           GROUP BY actor_id`,
        )
        .all(...chunk) as Array<{ actor_id: string; c: number }>;
      for (const r of viewCounts) {
        activeViewEntriesByActor.set(r.actor_id, Number(r.c ?? 0));
      }
    });
  } catch {
    // ignore if older schema
  }

  const compactViewPairs: ViewEntryProbePair[] = [];
  for (const [actorId, latestCompact] of latestCompactByActor) {
    compactViewPairs.push({ actorId, entryId: latestCompact.id });
  }
  const compactActiveViews = queryExactViewEntries(db, compactViewPairs, true);
  for (const [actorId, latestCompact] of latestCompactByActor) {
    const compactView = compactActiveViews.get(actorId)?.get(latestCompact.id);
    if (compactView?.position !== null && compactView?.position !== undefined && Number.isFinite(compactView.position)) {
      latestCompact.active_view_pos = compactView.position;
    }
    if (latestCompact.token_count <= 0 && compactView?.tokenCount !== null && compactView?.tokenCount !== undefined) {
      if (compactView.tokenCount > 0) latestCompact.token_count = Math.trunc(compactView.tokenCount);
    }
  }

  const lightMetricsByActor = batchQueryActorPostCompactMetricsLight(
    db,
    actorIds,
    compactCountByActor,
    latestCompactByActor,
    activeViewEntriesByActor,
    activeViewPosByActor,
  );

  let gitStatusProbesUsed = 0;
  for (const actorRow of actorRows) {
    const actorId = String(actorRow.id);
    const runningTurn = runningTurnByActor.get(actorId) ?? readRunningTurn();
    const activeTurnId = runningTurn.turnId;
    const pendingWaits = pendingWaitsByActor.get(actorId) ?? 0;
    const activeLeases = activeLeasesByActor.get(actorId) ?? [];
    const compactCount = compactCountByActor.get(actorId) ?? 0;

    let used: number | null = null;
    let actorCap = configuredCap;
    let utilizationPct: number | null = null;
    let isFreshPostCompactSession = compactCount > 0;
    let sessionId: string | null = null;
    const hasLiveCandidate =
      hasLiveActorContextTelemetryInMemory(actorId, effectiveDbPath) ||
      Boolean(liveSidecarFiles && liveSidecarFiles.has(resolveLiveTelemetrySidecarFilename(actorId)));

    const latestCompact = latestCompactByActor.get(actorId);
    const compactBaselineTokens =
      latestCompact && latestCompact.token_count > 0 ? latestCompact.token_count : null;

    // The batched light query already probes assistant rows for every actor and
    // returns an empty metric for actors without one. Resolving that empty
    // metric here preserves live-telemetry and compact-baseline handling while
    // avoiding a full messages_meta DISTINCT scan on every ctx ps refresh.
    const baseLight = lightMetricsByActor.get(actorId) ?? {
      compactCount,
      latestCompactBoundaryId: latestCompact?.id ?? 'genesis',
      contextWindowTokens: null,
      modelContextWindowTokens: null,
      latestCommittedTurnId: null,
      latestCommittedCreatedAt: null,
      latestPostCompactSessionId: null,
    };
    const light =
      baseLight.compactBaselineTokens !== undefined
        ? baseLight
        : { ...baseLight, compactBaselineTokens };
    const effective = resolveEffectiveActorContextMetrics(db, actorId, light, perActorCompactAtOpts, {
      nowMs: opts.nowMs,
      skipLiveTelemetry: !hasLiveCandidate,
    });
    used = effective.usedTokens ?? effective.compactBaselineTokens;
    actorCap = effective.effectiveCompactAtTokens;
    utilizationPct =
      effective.contextUtilizationPct ??
      (used !== null && actorCap > 0 ? Math.round((used / actorCap) * 1000) / 10 : null);
    isFreshPostCompactSession = effective.isFreshPostCompactSession;
    sessionId = light.latestPostCompactSessionId;

    const rawStatus = typeof actorRow.status === 'string' ? actorRow.status : 'unknown';
    const processState = normalizeProcessState(rawStatus, activeTurnId);
    const ws = resolveAuthoritativeWorkspace(actorRow);

    let shouldProbeGit = false;
    if (opts.probeGitStatus === false) {
      shouldProbeGit = false;
    } else if (ws.kind === 'worktree' && processState !== 'closed') {
      if (opts.probeGitStatus === true || gitStatusProbesUsed < maxGitProbes) {
        shouldProbeGit = true;
        gitStatusProbesUsed += 1;
      }
    }

    result.set(
      actorId,
      assembleActorObservation({
        actorRow,
        activeTurnId,
        activeTurnStartedAt: runningTurn.startedAt,
        lastTurnActivityAt: runningTurn.lastActivityAt,
        sessionId,
        pendingWaits,
        activeLeases,
        used,
        cap: actorCap,
        utilizationPct,
        compactCount,
        isFreshPostCompactSession,
        probeGitStatus: shouldProbeGit,
        gitProbeCache,
      }),
    );
  }
  return result;
}

export async function queryActorObservationsBatchAsync(
  db: DatabaseSync,
  actorRows: readonly Record<string, unknown>[],
  opts: QueryActorObservationsBatchOptions = {},
): Promise<Map<string, ActorThreeAxisObservation>> {
  const result = queryActorObservationsBatch(db, actorRows, { ...opts, probeGitStatus: false });
  if (opts.probeGitStatus === false || result.size === 0) return result;
  const maxProbes =
    opts.maxGitStatusProbes === undefined
      ? DEFAULT_MAX_BATCH_GIT_PROBES
      : Math.max(0, Math.floor(opts.maxGitStatusProbes));
  const pending: Array<{ id: string; observation: ActorThreeAxisObservation }> = [];
  for (const [id, observation] of result) {
    if (pending.length >= maxProbes) break;
    if (observation.workspaceState.root && observation.liveness.processState !== 'closed') {
      pending.push({ id, observation });
    }
  }
  const probes = await Promise.all(
    pending.map(async ({ id, observation }) => ({
      id,
      observation,
      git: await probeWorkspaceGitStateAsync(observation.workspaceState.root),
    })),
  );
  for (const { id, observation, git } of probes) {
    result.set(id, {
      ...observation,
      workspaceState: {
        ...observation.workspaceState,
        exists: git.exists,
        branch: observation.workspaceState.branch ?? git.branch,
        gitStatus: git.gitStatus,
        dirtyFiles: git.dirtyFiles,
      },
    });
  }
  return result;
}
