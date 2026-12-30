import type { DatabaseSync } from 'node:sqlite';
import {
  queryActorPostCompactMetricsLight,
  resolveEffectiveActorContextMetrics,
} from '../actor-watermark.ts';
import {
  TERMINAL_STATUS_SET,
  type ActorProcessLivenessState,
  type ActorThreeAxisObservation,
  type ActorWorkspaceLeaseSummary,
  type QueryActorObservationOptions,
  type RawWorktreeLeaseRow,
  type RunningTurnObservation,
  type RunningTurnRow,
  type WorkspaceGitProbeResult,
} from './types.ts';
import {
  probeWorkspaceGitState,
  probeWorkspaceGitStateAsync,
  resolveAuthoritativeWorkspace,
} from './workspace-git.ts';

export function normalizeProcessState(
  rawStatus: unknown,
  activeTurnId: string | null,
): ActorProcessLivenessState {
  const s = typeof rawStatus === 'string' ? rawStatus.trim().toLowerCase() : '';
  if (TERMINAL_STATUS_SET.has(s)) return 'closed';
  if (s === 'held') return 'held';
  if (s === 'running' || s === 'active' || activeTurnId !== null) return 'running';
  return 'idle';
}

export function readRunningTurn(row?: RunningTurnRow): RunningTurnObservation {
  return {
    turnId: typeof row?.turn_id === 'string' ? row.turn_id.trim() || null : null,
    startedAt: typeof row?.started_at === 'number' && Number.isFinite(row.started_at) ? Math.floor(row.started_at) : null,
    lastActivityAt: typeof row?.updated_at === 'number' && Number.isFinite(row.updated_at) ? Math.floor(row.updated_at) : null,
  };
}

function queryRunningTurn(db: DatabaseSync, actorId: string): RunningTurnObservation {
  try {
    const row = db
      .prepare(
        `SELECT turn_id, started_at, updated_at FROM turn_attempts
         WHERE actor_id = ? AND status = 'running'
         ORDER BY lease_epoch DESC, updated_at DESC
         LIMIT 1`,
      )
      .get(actorId) as RunningTurnRow | undefined;
    return readRunningTurn(row);
  } catch {
    return readRunningTurn();
  }
}

function queryPendingWaitCount(db: DatabaseSync, actorId: string): number {
  try {
    const row = db
      .prepare(`SELECT COUNT(*) AS c FROM actor_waits WHERE actor_id = ? AND status = 'waiting'`)
      .get(actorId) as { c: number } | undefined;
    return Number(row?.c ?? 0);
  } catch {
    return 0;
  }
}

export function mapWorktreeLeaseRow(r: RawWorktreeLeaseRow): ActorWorkspaceLeaseSummary {
  return {
    leaseId: r.lease_id,
    nodeId: r.node_id,
    status: r.status,
    leaseEpoch: Number(r.lease_epoch),
    turnId: r.turn_id ?? null,
    branch: r.branch ?? null,
    expiresAt: Number(r.expires_at),
  };
}

function queryActorActiveLeases(
  db: DatabaseSync,
  actorId: string,
  nowMs: number,
): ActorWorkspaceLeaseSummary[] {
  try {
    const rows = db
      .prepare(
        `SELECT lease_id, node_id, status, lease_epoch, turn_id, branch, expires_at
         FROM worktree_leases
         WHERE actor_id = ?
           AND status IN ('active', 'waiting_node')
           AND expires_at > ?
         ORDER BY lease_epoch DESC, acquired_at DESC`,
      )
      .all(actorId, nowMs) as unknown as RawWorktreeLeaseRow[];
    return rows.map(mapWorktreeLeaseRow);
  } catch {
    return [];
  }
}

export function assembleActorObservation(params: {
  actorRow: Record<string, unknown>;
  activeTurnId: string | null;
  activeTurnStartedAt: number | null;
  lastTurnActivityAt: number | null;
  sessionId: string | null;
  pendingWaits: number;
  activeLeases: ActorWorkspaceLeaseSummary[];
  used: number | null;
  cap: number;
  utilizationPct: number | null;
  compactCount: number;
  isFreshPostCompactSession: boolean;
  probeGitStatus: boolean;
  gitProbeCache?: Map<string, WorkspaceGitProbeResult>;
}): ActorThreeAxisObservation {
  const {
    actorRow,
    activeTurnId,
    activeTurnStartedAt,
    lastTurnActivityAt,
    sessionId,
    pendingWaits,
    activeLeases,
    used,
    cap,
    utilizationPct,
    compactCount,
    isFreshPostCompactSession,
    probeGitStatus,
    gitProbeCache,
  } = params;
  const rawStatus = typeof actorRow.status === 'string' ? actorRow.status : 'unknown';
  const processState = normalizeProcessState(rawStatus, activeTurnId);
  const sessionResumable = processState !== 'closed' && sessionId !== null;
  const ctx = `${used !== null ? String(used) : 'unknown'}/${cap}`;
  const remaining = used !== null ? Math.max(0, cap - used) : null;
  const contextGeneration =
    actorRow.context_generation !== undefined && actorRow.context_generation !== null
      ? Math.max(0, Math.floor(Number(actorRow.context_generation) || 0))
      : 0;

  const ws = resolveAuthoritativeWorkspace(actorRow);
  const gitProbe = ws.root
    ? probeWorkspaceGitState(ws.root, {
        probeGitStatus,
        cache: gitProbeCache,
      })
    : { exists: false, gitStatus: 'missing' as const, dirtyFiles: null, branch: null };

  return {
    liveness: {
      status: rawStatus,
      processState,
      activeTurnId,
      activeTurnStartedAt,
      lastTurnActivityAt,
      sessionId,
      sessionResumable,
      pendingWaits,
      activeLeaseCount: activeLeases.length,
    },
    context: {
      used,
      cap,
      ctx,
      remaining,
      utilizationPct,
      contextGeneration,
      compactCount,
      isFreshPostCompactSession,
    },
    workspaceState: {
      kind: ws.kind,
      root: ws.root,
      exists: gitProbe.exists,
      branch: ws.branch ?? gitProbe.branch,
      repo: ws.repo,
      writeScope: ws.writeScope,
      gitStatus: ws.root ? gitProbe.gitStatus : 'missing',
      dirtyFiles: ws.root ? gitProbe.dirtyFiles : null,
      activeLease: activeLeases[0] ?? null,
    },
  };
}

/**
 * Computes the three orthogonal objective reuse observation axes for an actor:
 * 1. `liveness` (process/execution status + session resumability)
 * 2. `context` (used/cap watermark + context_generation)
 * 3. `workspaceState` (authoritative worktree/dir binding + branch + dirty/clean + active lease)
 */
export function queryActorObservation(
  db: DatabaseSync,
  actorRow: Record<string, unknown>,
  opts: QueryActorObservationOptions = {},
): ActorThreeAxisObservation {
  const actorId = String(actorRow.id);
  const nowMs = opts.nowMs ?? Date.now();
  const watermark = opts.precomputedWatermark;

  let used: number | null;
  let cap: number;
  let utilizationPct: number | null;
  let compactCount: number;
  let isFreshPostCompactSession: boolean;
  let sessionId: string | null;

  if (watermark) {
    const baseline =
      watermark.contextWindowTokens === null &&
      watermark.isFreshPostCompactSession &&
      watermark.latestPostCompactSessionId === null &&
      watermark.activeTokens > 0
        ? watermark.activeTokens
        : null;
    used = watermark.contextWindowTokens ?? baseline;
    cap = watermark.compactAtTokens;
    utilizationPct =
      watermark.contextUtilizationPct ??
      (used !== null && cap > 0 ? Math.round((used / cap) * 1000) / 10 : null);
    compactCount = watermark.compactCount;
    isFreshPostCompactSession = watermark.isFreshPostCompactSession;
    sessionId = watermark.latestPostCompactSessionId;
  } else {
    const light = queryActorPostCompactMetricsLight(db, actorId);
    const effective = resolveEffectiveActorContextMetrics(db, actorId, light, opts.compactAtOpts, {
      nowMs: opts.nowMs,
    });
    used = effective.usedTokens ?? effective.compactBaselineTokens;
    cap = effective.effectiveCompactAtTokens;
    utilizationPct =
      effective.contextUtilizationPct ??
      (used !== null && cap > 0 ? Math.round((used / cap) * 1000) / 10 : null);
    compactCount = light.compactCount;
    isFreshPostCompactSession = effective.isFreshPostCompactSession;
    sessionId = light.latestPostCompactSessionId;
  }

  const runningTurn = queryRunningTurn(db, actorId);
  const activeTurnId = runningTurn.turnId;
  const pendingWaits = queryPendingWaitCount(db, actorId);
  const activeLeases = queryActorActiveLeases(db, actorId, nowMs);
  const rawStatus = typeof actorRow.status === 'string' ? actorRow.status : 'unknown';
  const processState = normalizeProcessState(rawStatus, activeTurnId);
  const ws = resolveAuthoritativeWorkspace(actorRow);
  const shouldProbeGit =
    opts.probeGitStatus ?? (ws.kind === 'worktree' && processState !== 'closed');

  return assembleActorObservation({
    actorRow,
    activeTurnId,
    activeTurnStartedAt: runningTurn.startedAt,
    lastTurnActivityAt: runningTurn.lastActivityAt,
    sessionId,
    pendingWaits,
    activeLeases,
    used,
    cap,
    utilizationPct,
    compactCount,
    isFreshPostCompactSession,
    probeGitStatus: shouldProbeGit,
    gitProbeCache: opts.gitProbeCache,
  });
}

export async function queryActorObservationAsync(
  db: DatabaseSync,
  actorRow: Record<string, unknown>,
  opts: QueryActorObservationOptions = {},
): Promise<ActorThreeAxisObservation> {
  const observation = queryActorObservation(db, actorRow, { ...opts, probeGitStatus: false });
  if (!observation.workspaceState.root || opts.probeGitStatus === false) return observation;
  const git = await probeWorkspaceGitStateAsync(observation.workspaceState.root);
  return {
    ...observation,
    workspaceState: {
      ...observation.workspaceState,
      exists: git.exists,
      branch: observation.workspaceState.branch ?? git.branch,
      gitStatus: git.gitStatus,
      dirtyFiles: git.dirtyFiles,
    },
  };
}
