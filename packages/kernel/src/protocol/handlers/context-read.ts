import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { buildLexicalFtsQuery, buildMultiTokenLikeWhere, escapeLikePattern } from '../../../../platform/src/index.ts';
import {
  VISIBLE_TIMER_SQL, pendingInboxSql, queryActorObservationAsync, queryActorObservationsBatchAsync,
  queryActorStatusSnapshot, queryIssueDetail, queryIssueList, queryPsActorsSnapshot,
  ReadOnlyStoreContext, resolveCatEntry, SearchReadOnlyQueries,
} from '../../../../store/src/index.ts';
import type { ContextReadRequest } from '../context-read.ts';
import { makeInvalidParams, type KernelHandlerContext } from './handler-context.ts';
import {
  extractCallerIdentity,
  makePermissionDeniedError,
  resolveCallerIdentity,
  resolveVisibleActorIds,
  type KernelCallerIdentity,
} from './subtree-authz.ts';

export function contextReader(
  ctx: KernelHandlerContext,
  req: unknown,
  callerOverride?: KernelCallerIdentity,
): string {
  const reader = resolveCallerIdentity(ctx.db.raw, callerOverride ?? extractCallerIdentity(req));
  if (!reader?.isRegistered) throw makePermissionDeniedError('Context reads require a registered caller');
  return reader.callerActorId;
}

function required(value: string): string {
  if (typeof value !== 'string' || !value.trim()) throw makeInvalidParams('Expected non-empty string');
  return value.trim();
}

function limit(value?: number, fallback = 50): number {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < 1 || value > 10000) throw makeInvalidParams('Expected limit in 1..10000');
  return value;
}

function strings(values?: readonly string[]): readonly string[] {
  if (values === undefined) return [];
  if (!Array.isArray(values)) throw makeInvalidParams('Expected string array');
  return values.map(required);
}

export async function execContextRead(
  ctx: KernelHandlerContext,
  req: ContextReadRequest,
  callerOverride?: KernelCallerIdentity,
) {
  const caller = callerOverride ?? extractCallerIdentity(req);
  const reader = contextReader(ctx, req, caller);
  const { raw: db, dbPath } = ctx.db;
  const tracesDir = ctx.tracesDir ?? path.join(path.dirname(dbPath), 'traces');
  switch (req.op) {
    case 'issue.list':
      return queryIssueList(db, { ...req.filter, limit: limit(req.filter?.limit) });
    case 'issue.show':
      return queryIssueDetail(db, required(req.issueId), limit(req.commentsLimit, 10));
    case 'entry.show':
      return resolveCatEntry(db, tracesDir, required(req.entryId), undefined, { viewerActorId: reader });
    case 'actor.status': {
      const targetId = required(req.targetActorId ?? reader);
      const { resolvedCaller, allowedActorIds } = resolveVisibleActorIds(db, caller);
      if (allowedActorIds !== null && !allowedActorIds.has(targetId)) {
        throw makePermissionDeniedError(
          `PERMISSION_DENIED: actor "${resolvedCaller!.callerActorId}" cannot query actor.status for "${targetId}"`,
        );
      }
      const nowMs = Date.now();
      const compactAtOpts = { dbPath, env: ctx.runtimeEnv };
      const snap = queryActorStatusSnapshot(db, targetId, nowMs, compactAtOpts);
      if (snap.actor) {
        const observation = await queryActorObservationAsync(db, snap.actor, {
          nowMs,
          compactAtOpts,
          precomputedWatermark: snap,
          probeGitStatus: true,
        });
        return {
          ...snap,
          liveness: observation.liveness,
          context: observation.context,
          workspaceState: observation.workspaceState,
        };
      }
      return snap;
    }
    case 'actor.ps': {
      const { resolvedCaller, allowedActorIds } = resolveVisibleActorIds(db, caller);
      const requestedLimit = limit(req.filter?.limit, 10000);
      const requestedOffset =
        typeof req.filter?.offset === 'number' && Number.isInteger(req.filter.offset) && req.filter.offset > 0
          ? req.filter.offset
          : 0;
      const nowMs = Date.now();
      const compactAtOpts = { dbPath, env: ctx.runtimeEnv };
      const attachObservations = async (actors: Array<Record<string, unknown>>) => {
        if (actors.length === 0) return actors;
        const obsMap = await queryActorObservationsBatchAsync(db, actors, {
          nowMs,
          compactAtOpts,
          maxGitStatusProbes: 8,
        });
        return actors.map((actorRow) => {
          const obs = obsMap.get(String(actorRow.id));
          return obs
            ? {
                ...actorRow,
                liveness: obs.liveness,
                context: obs.context,
                workspaceState: obs.workspaceState,
              }
            : actorRow;
        });
      };
      if (allowedActorIds !== null) {
        if (req.filter?.projectFilter !== undefined && req.filter?.projectFilter !== null) {
          const pf = typeof req.filter.projectFilter === 'string' ? req.filter.projectFilter.trim() : '';
          if (!pf || !allowedActorIds.has(pf)) {
            throw makePermissionDeniedError(
              `PERMISSION_DENIED: actor "${resolvedCaller!.callerActorId}" cannot query actor.ps with projectFilter "${pf || String(req.filter.projectFilter)}"`,
            );
          }
        }
        const snap = queryPsActorsSnapshot(db, {
          ...req.filter,
          statuses: strings(req.filter?.statuses),
          kinds: strings(req.filter?.kinds),
          limit: undefined,
          offset: undefined,
        });
        const visibleActors = snap.actors.filter(
          (item) => typeof item.id === 'string' && allowedActorIds.has(item.id.trim()),
        );
        const filteredActors = visibleActors.slice(requestedOffset, requestedOffset + requestedLimit);
        const hasMore = requestedOffset + filteredActors.length < visibleActors.length;
        return {
          actors: await attachObservations(filteredActors),
          ...(hasMore || requestedOffset > 0 ? { hasMore, total: visibleActors.length } : {}),
        };
      }
      const snap = queryPsActorsSnapshot(db, {
        ...req.filter,
        statuses: strings(req.filter?.statuses),
        kinds: strings(req.filter?.kinds),
        limit: requestedLimit,
        ...(requestedOffset > 0 ? { offset: requestedOffset } : {}),
      });
      return {
        actors: await attachObservations(snap.actors),
        ...(snap.hasMore !== undefined ? { hasMore: snap.hasMore } : {}),
        ...(snap.total !== undefined ? { total: snap.total } : {}),
      };
    }
    case 'search.query': {
      // DB scopes only. Never run rg with Kernel privileges or accept client paths/env.
      const searchQueries = ctx.searchQueries ?? new SearchReadOnlyQueries(
        ctx.readOnlyStore ?? new ReadOnlyStoreContext({ dbPath, tracesDir, db }),
      );
      const activeTurnId = req.includeSelf
        ? undefined
        : (typeof req.excludeSelfTurnId === 'string' && req.excludeSelfTurnId.trim()
          ? req.excludeSelfTurnId.trim()
          : ctx.scheduler.getActiveTurn(reader)?.turnId);
      return searchQueries.search(required(req.query), limit(req.limit, 20), req.scope, {
        actorId: reader,
        ...(activeTurnId ? { excludeSelfTurnId: activeTurnId } : {}),
        fixed: req.fixed,
        cursor: req.cursor,
        asOfTs: req.asOfTs,
        includeInvalidated: req.includeInvalidated,
      });
    }
    default:
      return listRows(db, req, reader);
  }
}

const LOG_BASE_SELECT_COLS =
  `m.id, m.actor_id, m.turn_id, m.role, m.kind, m.summary, m.trace_id, m.token_count, m.created_at,
   CASE WHEN json_valid(m.meta) = 1 AND json_extract(m.meta, '$.detailsReclaimed') = 1
        THEN 1 ELSE 0 END AS detailsReclaimed`;

const LOG_STATS_EXTRACT_EXPR =
  `CASE WHEN json_valid(m.meta) = 1 THEN json_extract(m.meta,` +
  `'$.timing.turnWallMs','$.durationMs','$.usage.inputTokens','$.inputTokens',` +
  `'$.usage.outputTokens','$.outputTokens','$.usage.cacheReadTokens','$.cacheReadTokens',` +
  `'$.contextTokens','$.usage.contextTokens','$.exitCode','$.failed','$.aborted',` +
  `'$.timedOut','$.errorCode','$.turnRetry','$.accountFatal','$.model','$.engine') END AS _ext`;

const LOG_FAILED_PREDICATE_SQL =
  `(m.kind IN ('error', 'turn_interrupted') OR CASE WHEN json_valid(m.meta) = 1 THEN (` +
  `json_extract(m.meta, '$.failed') IN (1, 'true') OR json_extract(m.meta, '$.aborted') IN (1, 'true') ` +
  `OR json_extract(m.meta, '$.timedOut') IN (1, 'true') ` +
  `OR (json_extract(m.meta, '$.turnRetry') IS NOT NULL AND json_type(m.meta, '$.turnRetry') != 'false' AND json_extract(m.meta, '$.turnRetry') NOT IN (0, 'false', '')) ` +
  `OR (json_extract(m.meta, '$.accountFatal') IS NOT NULL AND json_type(m.meta, '$.accountFatal') != 'false' AND json_extract(m.meta, '$.accountFatal') NOT IN (0, 'false', ''))` +
  `) ELSE 0 END = 1)`;

type ListRequest = Extract<ContextReadRequest, { op: 'inbox.list' | 'wait.list' | 'log.list' | 'note.friction.list' }>;

function listRows(db: DatabaseSync, req: ListRequest, reader: string) {
  const clauses: string[] = [];
  const params: Array<string | number> = [];
  const match = (column: string, values: readonly string[] | undefined) => {
    const items = strings(values);
    if (items.length) {
      clauses.push(`${column} IN (${items.map(() => '?').join(',')})`);
      params.push(...items);
    }
  };
  const explicitTarget = req.targetActorId !== undefined ? required(req.targetActorId) : undefined;
  const actor = explicitTarget ?? (req.showAll ? undefined : reader);
  if ('sinceMs' in req && req.sinceMs !== undefined) {
    clauses.push('created_at >= ?');
    params.push(req.sinceMs);
  }
  if ('kinds' in req) match('kind', req.kinds);
  let select: string;
  let order = 'created_at DESC, rowid DESC';
  switch (req.op) {
    case 'inbox.list': {
      select = 'SELECT seq, target_actor_id, sender_id, kind, ref_id, payload, deliver_at, dedup_key, drained_at, created_at FROM inbox';
      const mode = req.mode ?? (req.seq === undefined ? 'pending' : 'history');
      if (mode === 'pending' || mode === 'timed') {
        clauses.push(mode === 'pending' ? pendingInboxSql() : `drained_at IS NULL AND deliver_at > ? AND ${VISIBLE_TIMER_SQL}`);
        params.push(Date.now());
        order = 'deliver_at, seq';
      } else if (mode === 'history') order = 'seq DESC';
      else throw makeInvalidParams('Unknown inbox mode');
      if (req.seq !== undefined) {
        if (!Number.isSafeInteger(req.seq) || req.seq < 1) {
          throw makeInvalidParams('Expected positive integer seq');
        }
        clauses.push('seq = ?');
        params.push(req.seq);
      }
      const explicitFrom = req.fromActor !== undefined ? required(req.fromActor) : undefined;
      if (explicitFrom !== undefined) match('sender_id', [explicitFrom]);
      const target = explicitTarget ?? (req.seq !== undefined || explicitFrom !== undefined || req.showAll ? undefined : reader);
      if (target) {
        if (mode === 'history' && req.seq === undefined) {
          if (target === 'user') {
            clauses.push("target_actor_id = 'user'");
          } else {
            clauses.push("target_actor_id = ? AND target_actor_id != 'user'");
            params.push(target);
          }
        } else {
          match('target_actor_id', [target]);
        }
      }
      break;
    }
    case 'wait.list': {
      select = 'SELECT id, actor_id, wait_kind, target_id, until_at, next_hint, status, created_at, fired_at FROM actor_waits';
      const explicitWaitId = req.waitId !== undefined ? required(req.waitId) : undefined;
      if (explicitWaitId !== undefined) match('id', [explicitWaitId]);
      else if (actor) match('actor_id', [actor]);
      match('status', req.statuses);
      order = 'created_at DESC, id ASC';
      break;
    }
    case 'log.list': {
      select = `SELECT ${LOG_BASE_SELECT_COLS}${req.includeStats ? ', ' + LOG_STATS_EXTRACT_EXPR : ''} FROM messages_meta m`;
      if (actor) match('m.actor_id', [actor]);
      if (req.failedOnly) clauses.push(LOG_FAILED_PREDICATE_SQL);
      if (req.grep) {
        const grep = required(req.grep);
        const fts = buildLexicalFtsQuery(grep);
        const tokens = grep.split(/\s+/);
        const like = buildMultiTokenLikeWhere(fts ? ['m.id'] : ['m.summary', 'm.id', 'm.kind', 'm.meta'], tokens);
        if (fts) {
          clauses.push(`m.rowid IN (SELECT rowid FROM messages_meta_fts_v2 WHERE messages_meta_fts_v2 MATCH ?
            UNION SELECT m.rowid FROM messages_meta m WHERE ${like.whereSql})`);
          params.push(fts);
        } else clauses.push(like.whereSql);
        params.push(...like.params);
      }
      break;
    }
    case 'note.friction.list': {
      select = 'SELECT id, actor_id, summary, meta, created_at FROM messages_meta';
      clauses.push("kind = 'note'", "summary LIKE ? ESCAPE '\\'");
      params.push(escapeLikePattern(req.kind ? `[harness-friction:${required(req.kind)}]` : '[harness-friction:').slice(1));
      const explicitSubtree = req.subtree !== undefined ? required(req.subtree) : undefined;
      if (explicitSubtree !== undefined) {
        clauses.push(`actor_id IN (WITH RECURSIVE subtree(id) AS (
          SELECT ? UNION SELECT a.id FROM actors a JOIN subtree s ON a.parent_id = s.id
        ) SELECT id FROM subtree)`);
        params.push(explicitSubtree);
      } else if (explicitTarget !== undefined) {
        match('actor_id', [explicitTarget]);
      }
      break;
    }
  }
  const where = clauses.length ? ' WHERE ' + clauses.join(' AND ') : '';
  return db.prepare(`${select}${where} ORDER BY ${order} LIMIT ?`).all(...params, limit(req.limit));
}
