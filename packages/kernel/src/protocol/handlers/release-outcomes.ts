// Kernel RPC handlers for the additive `release_turn_outcomes` health ABI:
// - `release.record_turn_outcome`: persists a 4-value fail-closed outcomeClass row and prunes stale history.
// - `release.query_turn_outcomes`: queries matching rows + authoritative soak/handshake summary counts over kernel.sock.

import { RELEASE_CANARY_ACTOR_ID, resolveCurrentReleaseSha } from '../../../../platform/src/index.ts';
import type {
  ReleaseTurnOutcomeClass,
  ReleaseTurnOutcomeInput,
  ReleaseTurnOutcomeQuery,
  ReleaseTurnOutcomeQueryResult,
  ReleaseTurnOutcomeRecord,
  ReleaseTurnOutcomeSummary,
} from '../types.ts';
import type { KernelHandlerContext } from './handler-context.ts';
import { requirePlatformCaller, type KernelCallerIdentity } from './subtree-authz.ts';

const VALID_OUTCOME_CLASSES = new Set<string>(['ok', 'local_fault', 'upstream_fault', 'user_abort']);
const RETENTION_MS = 7 * 86_400_000;
const MAX_RETAINED_ROWS = 5_000;
const MAX_REPLY_EXCERPT_CHARS = 256;
const DEFAULT_QUERY_LIMIT = 200;
const MAX_QUERY_LIMIT = 2_000;

interface RawReleaseTurnOutcomeRow {
  id: number;
  release_sha: string;
  turn_id: string | null;
  actor_id: string;
  actor_kind: string;
  outcome_class: string;
  failure_kind: string | null;
  is_handshake: number;
  steps_completed: number;
  tool_calls_count: number;
  stream_events_count: number;
  reply_excerpt: string | null;
  started_at: number;
  settled_at: number;
}

function mapOutcomeRow(row: RawReleaseTurnOutcomeRow): ReleaseTurnOutcomeRecord {
  return {
    id: Number(row.id),
    releaseSha: row.release_sha,
    turnId: row.turn_id ?? null,
    actorId: row.actor_id,
    actorKind: row.actor_kind,
    outcomeClass: row.outcome_class as ReleaseTurnOutcomeClass,
    failureKind: row.failure_kind ?? null,
    isHandshake: Number(row.is_handshake) === 1,
    stepsCompleted: Number(row.steps_completed ?? 0),
    toolCallsCount: Number(row.tool_calls_count ?? 0),
    streamEventsCount: Number(row.stream_events_count ?? 0),
    replyExcerpt: row.reply_excerpt ?? null,
    startedAt: Number(row.started_at),
    settledAt: Number(row.settled_at),
  };
}

function clampNonNegInt(v: unknown, fallback = 0): number {
  if (typeof v !== 'number' || !Number.isFinite(v)) return fallback;
  return Math.max(0, Math.floor(v));
}

export function execRecordReleaseTurnOutcome(
  ctx: KernelHandlerContext,
  input: ReleaseTurnOutcomeInput,
  now: number = Date.now(),
  caller?: KernelCallerIdentity,
): { id: number; releaseSha: string; settledAt: number } {
  requirePlatformCaller(ctx.db.raw, caller, 'release.record_turn_outcome');
  const actorId = typeof input?.actorId === 'string' ? input.actorId.trim() : '';
  if (!actorId) {
    const err = new Error('release.record_turn_outcome requires non-empty actorId') as Error & { code?: string };
    err.code = 'INVALID_ARGUMENT';
    throw err;
  }
  const outcomeClass = typeof input?.outcomeClass === 'string' ? input.outcomeClass.trim() : '';
  if (!VALID_OUTCOME_CLASSES.has(outcomeClass)) {
    const err = new Error(
      `Invalid outcomeClass "${outcomeClass}": expected ok | local_fault | upstream_fault | user_abort`,
    ) as Error & { code?: string };
    err.code = 'INVALID_ARGUMENT';
    throw err;
  }

  const turnId = typeof input.turnId === 'string' && input.turnId.trim() ? input.turnId.trim() : null;
  // Both runner reports and recovery run under BEGIN IMMEDIATE. Keep the
  // first receipt even across release changes. Anonymous reports have no key.
  if (turnId) {
    const existing = ctx.db.raw.prepare(
      `SELECT id, release_sha, settled_at FROM release_turn_outcomes
       WHERE actor_id = ? AND turn_id = ? ORDER BY id LIMIT 1`,
    ).get(actorId, turnId);
    if (existing) {
      return { id: Number(existing.id), releaseSha: String(existing.release_sha), settledAt: Number(existing.settled_at) };
    }
  }

  const releaseSha =
    typeof input.releaseSha === 'string' && input.releaseSha.trim().length > 0
      ? input.releaseSha.trim()
      : resolveCurrentReleaseSha(ctx.runtimeEnv);

  let actorKind = typeof input.actorKind === 'string' && input.actorKind.trim() ? input.actorKind.trim() : '';
  if (!actorKind) {
    const actorRow = ctx.stmts.stmtSelectActorById.get(actorId) as { kind?: string } | undefined;
    actorKind = actorRow?.kind ?? 'worker';
  }

  const failureKind =
    typeof input.failureKind === 'string' && input.failureKind.trim() ? input.failureKind.trim().slice(0, 128) : null;
  const isHandshake = input.isHandshake === true || actorId === RELEASE_CANARY_ACTOR_ID ? 1 : 0;
  const stepsCompleted = clampNonNegInt(input.stepsCompleted, 0);
  const toolCallsCount = clampNonNegInt(input.toolCallsCount, 0);
  const streamEventsCount = clampNonNegInt(input.streamEventsCount, 0);
  const replyExcerpt =
    typeof input.replyExcerpt === 'string' && input.replyExcerpt.length > 0
      ? input.replyExcerpt.slice(0, MAX_REPLY_EXCERPT_CHARS)
      : null;
  const settledAt = clampNonNegInt(input.settledAt, now) || now;
  const startedAt = clampNonNegInt(input.startedAt, settledAt) || settledAt;

  const res = ctx.db.raw
    .prepare(
      `INSERT INTO release_turn_outcomes (
         release_sha, turn_id, actor_id, actor_kind, outcome_class, failure_kind,
         is_handshake, steps_completed, tool_calls_count, stream_events_count,
         reply_excerpt, started_at, settled_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      releaseSha,
      turnId,
      actorId,
      actorKind,
      outcomeClass,
      failureKind,
      isHandshake,
      stepsCompleted,
      toolCallsCount,
      streamEventsCount,
      replyExcerpt,
      startedAt,
      settledAt,
    );

  // Opportunistic retention pruning (7d or last 5,000 rows)
  const insertedId = Number(res.lastInsertRowid);
  if (insertedId % 50 === 0) {
    try {
      ctx.db.raw.prepare(`DELETE FROM release_turn_outcomes WHERE settled_at < ?`).run(now - RETENTION_MS);
      ctx.db.raw
        .prepare(
          `DELETE FROM release_turn_outcomes
           WHERE id <= COALESCE(
             (SELECT id FROM release_turn_outcomes ORDER BY id DESC LIMIT 1 OFFSET ?),
             0
           )`,
        )
        .run(MAX_RETAINED_ROWS);
    } catch {
      // Non-fatal retention pruning
    }
  }

  return { id: insertedId, releaseSha, settledAt };
}

export function execQueryReleaseTurnOutcomes(
  ctx: KernelHandlerContext,
  query: ReleaseTurnOutcomeQuery = {},
): ReleaseTurnOutcomeQueryResult {
  const whereClauses: string[] = [];
  const params: Array<string | number> = [];

  if (typeof query.releaseSha === 'string' && query.releaseSha.trim()) {
    whereClauses.push('release_sha = ?');
    params.push(query.releaseSha.trim());
  }
  if (typeof query.sinceMs === 'number' && Number.isFinite(query.sinceMs)) {
    whereClauses.push('settled_at >= ?');
    params.push(Math.floor(query.sinceMs));
  }
  if (typeof query.actorId === 'string' && query.actorId.trim()) {
    whereClauses.push('actor_id = ?');
    params.push(query.actorId.trim());
  }
  if (typeof query.isHandshake === 'boolean') {
    whereClauses.push('is_handshake = ?');
    params.push(query.isHandshake ? 1 : 0);
  }

  const whereSql = whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';
  const rawLimit = typeof query.limit === 'number' && Number.isFinite(query.limit) ? Math.floor(query.limit) : DEFAULT_QUERY_LIMIT;
  const limit = Math.max(1, Math.min(MAX_QUERY_LIMIT, rawLimit));

  const rawRows = ctx.db.raw
    .prepare(
      `SELECT id, release_sha, turn_id, actor_id, actor_kind, outcome_class, failure_kind,
              is_handshake, steps_completed, tool_calls_count, stream_events_count,
              reply_excerpt, started_at, settled_at
       FROM release_turn_outcomes
       ${whereSql}
       ORDER BY settled_at DESC, id DESC
       LIMIT ?`,
    )
    .all(...params, limit) as unknown as RawReleaseTurnOutcomeRow[];

  const aggRow = ctx.db.raw
    .prepare(
      `SELECT
         COALESCE(SUM(CASE WHEN actor_kind IN ('root', 'project') AND is_handshake = 0 AND outcome_class = 'ok' THEN 1 ELSE 0 END), 0) AS proven_coord,
         COALESCE(SUM(CASE WHEN actor_kind IN ('root', 'project') AND is_handshake = 0 AND outcome_class = 'local_fault' THEN 1 ELSE 0 END), 0) AS coord_local_faults,
         COUNT(DISTINCT CASE WHEN actor_kind NOT IN ('root', 'project') AND is_handshake = 0 AND outcome_class = 'local_fault' THEN actor_id END) AS distinct_worker_local_faults,
         COALESCE(SUM(CASE WHEN actor_kind NOT IN ('root', 'project') AND is_handshake = 0 AND outcome_class = 'ok' THEN 1 ELSE 0 END), 0) AS proven_workers,
         COALESCE(SUM(CASE WHEN is_handshake = 1 AND outcome_class = 'ok' THEN 1 ELSE 0 END), 0) AS verified_handshakes,
         COALESCE(SUM(CASE WHEN is_handshake = 1 AND outcome_class = 'local_fault' THEN 1 ELSE 0 END), 0) AS handshake_local_faults
       FROM release_turn_outcomes
       ${whereSql}`,
    )
    .get(...params) as
    | {
        proven_coord: number;
        coord_local_faults: number;
        distinct_worker_local_faults: number;
        proven_workers: number;
        verified_handshakes: number;
        handshake_local_faults: number;
      }
    | undefined;

  const handshakeWhere = whereClauses.length > 0 ? `${whereSql} AND is_handshake = 1` : 'WHERE is_handshake = 1';
  const latestHandshakeRow = ctx.db.raw
    .prepare(
      `SELECT id, release_sha, turn_id, actor_id, actor_kind, outcome_class, failure_kind,
              is_handshake, steps_completed, tool_calls_count, stream_events_count,
              reply_excerpt, started_at, settled_at
       FROM release_turn_outcomes
       ${handshakeWhere}
       ORDER BY settled_at DESC, id DESC
       LIMIT 1`,
    )
    .get(...params) as RawReleaseTurnOutcomeRow | undefined;

  const summary: ReleaseTurnOutcomeSummary = {
    provenCoordinatorTurns: Number(aggRow?.proven_coord ?? 0),
    coordinatorLocalFaults: Number(aggRow?.coord_local_faults ?? 0),
    distinctWorkerLocalFaults: Number(aggRow?.distinct_worker_local_faults ?? 0),
    provenWorkerTurns: Number(aggRow?.proven_workers ?? 0),
    verifiedHandshakes: Number(aggRow?.verified_handshakes ?? 0),
    handshakeLocalFaults: Number(aggRow?.handshake_local_faults ?? 0),
    latestHandshake: latestHandshakeRow ? mapOutcomeRow(latestHandshakeRow) : null,
  };

  return {
    rows: rawRows.map(mapOutcomeRow),
    summary,
  };
}
