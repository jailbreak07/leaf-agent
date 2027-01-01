import type { StatementSync } from 'node:sqlite';
import { escapeLikePattern } from '../../../platform/src/index.ts';
import { queryActorObservationsBatch } from '../actor-observation.ts';
import {
  InvalidCursorError,
  encodeActorCursor,
  parseActorCursor,
} from '../actor-queries.ts';
import {
  hasTable,
  hasTableColumn,
  sqlPlaceholders,
  withPinnedDbSchema,
} from '../db.ts';
import { AgentRoundsReadOnlyQueries } from '../gateway-rounds-ro.ts';
import { CLOSED_ISSUE_SQL } from '../issue-status.ts';
import { PENDING_CHAT_INPUT_SQL } from '../owner-inbox.ts';
import {
  TERMINAL_ACTOR_STATUSES,
  firstLineTitle,
  mapRawSyncAction,
  safeParseJsonOrEmpty,
  type RawSyncActionRow,
} from '../record-helpers.ts';
import type { ReadOnlyStoreContext, RoActorRow } from '../watermarks.ts';
import { batchLoadAgentStats } from './agent-msg-stats.ts';
import {
  createUserInboxStatements,
  findLatestInboundConversation,
  findLatestInboundRoute,
  listPendingUserInboxRows,
  readUserInboxMetrics,
  type UserInboxStatements,
} from './inbound-and-inbox.ts';
import { loadSubtreeAgentMetrics } from './subtree-metrics.ts';
import type {
  RoAgentListFilter,
  RoLatestInboundRoute,
  RoPendingUserInboxRow,
  RoSyncPayload,
  RoUserInboxMetrics,
} from './types.ts';

export class AgentsReadOnlyQueries {
  private readonly ctx: ReadOnlyStoreContext;
  private rounds: AgentRoundsReadOnlyQueries | null = null;
  private readonly stmtSyncSince: StatementSync;
  private readonly stmtCountActors: StatementSync;
  private readonly stmtCountOpenIssues: StatementSync;
  private readonly inboxStmts: UserInboxStatements;

  constructor(ctx: ReadOnlyStoreContext) {
    this.ctx = ctx;
    this.stmtSyncSince = ctx.db.prepare(
      `SELECT seq, ts, entity_type, entity_id, op, payload
       FROM sync_actions
       WHERE seq > ?
       ORDER BY seq ASC
       LIMIT ?`,
    );
    this.stmtCountActors = ctx.db.prepare(`SELECT COUNT(*) AS cnt FROM actors`);
    this.stmtCountOpenIssues = ctx.db.prepare(
      `SELECT COUNT(*) AS cnt FROM issues WHERE status NOT IN ${CLOSED_ISSUE_SQL}`,
    );
    this.inboxStmts = createUserInboxStatements(ctx);
  }

  getSync(since = 0, limit = 500): RoSyncPayload {
    const safeSince = Number.isFinite(since) && since >= 0 ? Math.floor(since) : 0;
    const safeLimit = Math.max(1, Math.min(Math.floor(limit), 2000));
    const rows = this.stmtSyncSince.all(safeSince, safeLimit + 1) as unknown as RawSyncActionRow[];
    const hasMore = rows.length > safeLimit;
    const slice = hasMore ? rows.slice(0, safeLimit) : rows;
    const actions = slice.map(mapRawSyncAction);
    // A separate MAX(seq) after an empty page could skip an action committed after the SELECT.
    const seq = actions.at(-1)?.seq ?? safeSince;

    return { seq, hasMore, actions };
  }

  // Desktop quit and panic need a live, stable page even on a cold message cache.
  listActiveActors(filter: RoAgentListFilter = {}) {
    const { rows, ...page } = this.listActorRows<Pick<RoActorRow, 'id' | 'kind' | 'status'> & { hasQueuedInput: number }>(
      { ...filter, activeOnly: true }, 'id, kind, status',
    );
    return { agents: rows.map(({ id, kind, status, hasQueuedInput }) => ({ id, kind, status, hasQueuedInput })), ...page };
  }

  private listActorRows<T>(filter: RoAgentListFilter, columns: string) {
    const rawLimit = typeof filter.limit === 'number' && Number.isFinite(filter.limit) ? Math.floor(filter.limit) : 100;
    const limit = Math.max(1, Math.min(rawLimit, 1000));
    const where: string[] = [];
    const params: (string | number)[] = [];
    if (filter.names && filter.names.length > 0) {
      const ph = sqlPlaceholders(filter.names.length);
      where.push(`(id IN (${ph}) OR name IN (${ph}))`);
      params.push(...filter.names, ...filter.names);
    }
    // Emergency stop must find queued conversations before a runner acquires them.
    // Keep the actual actor status intact so quit/busy counts still exclude idle actors.
    const queued = `EXISTS (SELECT 1 FROM inbox WHERE target_actor_id = actors.id AND ${PENDING_CHAT_INPUT_SQL})`;
    const now = Date.now();
    if (filter.activeOnly) {
      where.push(`(lower(trim(status)) IN ('running', 'busy', 'working', 'thinking', 'in_progress', 'waiting')
        OR (status = 'idle' AND ${queued}))`);
      params.push(now);
    }
    if (filter.status) { where.push(`status = ?`); params.push(filter.status); }
    if (filter.excludeStatuses && filter.excludeStatuses.length > 0) {
      where.push(`status NOT IN (${sqlPlaceholders(filter.excludeStatuses.length)})`);
      params.push(...filter.excludeStatuses);
    }
    if (filter.minUpdatedAt !== undefined && Number.isFinite(filter.minUpdatedAt)) {
      where.push(`updated_at >= ?`);
      params.push(Math.floor(filter.minUpdatedAt));
    }
    if (filter.kind) { where.push(`kind = ?`); params.push(filter.kind); }
    if (filter.project) { where.push(`project_id = ?`); params.push(filter.project); }
    if (filter.issueId) {
      const bindings = [`instr(',' || replace(COALESCE(issue_id, ''), ' ', '') || ',', ',' || ? || ',') > 0`];
      params.push(filter.issueId);
      for (const table of ['actor_issues', 'actor_issue_sessions']) {
        if (!hasTable(this.ctx.db, table)) continue;
        bindings.push(`id IN (SELECT actor_id FROM ${table} WHERE issue_id = ?)`);
        params.push(filter.issueId);
      }
      where.push(`(${bindings.join(' OR ')})`);
    }
    if (filter.q && filter.q.trim()) {
      const pat = escapeLikePattern(filter.q.trim());
      where.push(`(id LIKE ? ESCAPE '\\' OR name LIKE ? ESCAPE '\\')`);
      params.push(pat, pat);
    }
    const baseWhereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
    const total = Number(
      (this.ctx.db.prepare(`SELECT COUNT(*) AS cnt FROM actors ${baseWhereSql}`).get(...params) as { cnt: number })?.cnt ?? 0,
    );
    const parsed = parseActorCursor(filter.cursor);
    if (!parsed.ok) throw new InvalidCursorError();
    const parsedCursor = parsed.value;
    // Active actors can change updated_at between pages. Keep their cursor stable.
    const wantsRowidOrder = filter.activeOnly || filter.status === 'exited' || (filter.after !== undefined && Number.isFinite(filter.after));
    if (parsedCursor && wantsRowidOrder && parsedCursor.updatedAt !== undefined) throw new InvalidCursorError();
    const useRowidOrder = wantsRowidOrder || (parsedCursor !== null && parsedCursor.updatedAt === undefined);
    if (parsedCursor) {
      if (parsedCursor.updatedAt !== undefined) {
        where.push(`(updated_at < ? OR (updated_at = ? AND rowid < ?))`);
        params.push(parsedCursor.updatedAt, parsedCursor.updatedAt, parsedCursor.rowid);
      } else {
        where.push(`rowid < ?`);
        params.push(parsedCursor.rowid);
      }
    } else if (filter.after !== undefined && Number.isFinite(filter.after)) {
      where.push(`rowid < ?`);
      params.push(Math.floor(filter.after));
    }
    const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
    const orderSql = useRowidOrder ? 'ORDER BY rowid DESC' : 'ORDER BY updated_at DESC, rowid DESC';
    const queueColumn = filter.activeOnly ? `, ${queued} AS hasQueuedInput` : '';
    const rows = this.ctx.db
      .prepare(`SELECT rowid, ${columns}${queueColumn} FROM actors ${whereSql} ${orderSql} LIMIT ?`)
      .all(...(filter.activeOnly ? [now] : []), ...params, limit + 1) as unknown as Array<T & { rowid: number; updated_at?: number }>;
    const more = rows.length > limit;
    const slice = more ? rows.slice(0, limit) : rows;
    const last = more && slice.length > 0 ? slice[slice.length - 1] : undefined;
    const nextAfter = last && useRowidOrder ? Number(last.rowid) : undefined;
    const nextCursor = last
      ? useRowidOrder
        ? String(Number(last.rowid))
        : encodeActorCursor(Number(last.updated_at), Number(last.rowid))
      : null;
    return { rows: slice, more, ...(nextAfter !== undefined ? { nextAfter } : {}), nextCursor, total };
  }

  private enrichAgentRows(
    slice: Array<RoActorRow & { rowid: number; context_generation?: number; workspace_json?: string | null }>,
  ): Array<RoActorRow & Record<string, unknown>> {
    if (slice.length === 0) return [];
    const rootId = this.ctx.getRootActorId();
    const actorIds = slice.map((r) => r.id);
    const { msgStatsMap, firstInputMap, lastMsgMap, kidsStatsMap } = batchLoadAgentStats(
      this.ctx.db,
      actorIds,
    );
    const subtreeMap = loadSubtreeAgentMetrics(this.ctx.db, slice, { expandRootSubtree: false });
    const obsMap = queryActorObservationsBatch(
      this.ctx.db,
      slice as unknown as Array<Record<string, unknown>>,
      {
        compactAtOpts: { dbPath: this.ctx.dbPath },
        probeGitStatus: false,
      },
    );

    return slice.map((row, idx) => {
      const msgStats = msgStatsMap.get(row.id);
      const firstInput = firstInputMap.get(row.id);
      const lastMsg = lastMsgMap.get(row.id);
      const kidsStats = kidsStatsMap.get(row.id);
      const subtree = subtreeMap.get(row.id);
      const obs = obsMap.get(row.id);

      let fullGoal = '';
      if (firstInput) {
        const meta = safeParseJsonOrEmpty(firstInput.meta) as Record<string, unknown>;
        fullGoal = (
          typeof meta.content === 'string' && meta.content.length > 0
            ? meta.content
            : firstInput.summary
        ).trim();
      }
      if (!fullGoal) fullGoal = row.name;
      const goalCut = fullGoal.length > 320;
      const goal = goalCut ? `${fullGoal.slice(0, 319)}…` : fullGoal;
      const title = firstLineTitle(fullGoal, 48) || row.name;
      const spent = subtree ? subtree.spent : Number(row.spent_cents) / 100;
      const updatedAt = Number(row.updated_at);
      const started =
        msgStats?.started !== null && msgStats?.started !== undefined
          ? Number(msgStats.started)
          : updatedAt;
      const isTerminal = TERMINAL_ACTOR_STATUSES.has(row.status);
      const idNumMatch = /(\d+)$/.exec(row.id);
      const n = idNumMatch ? Number.parseInt(idNumMatch[1]!, 10) : idx + 1;
      const seq = Number(row.rowid);

      const {
        rowid: _rowid,
        context_generation: _contextGen,
        workspace_json: _workspaceJson,
        ...baseActor
      } = row;
      return {
        ...baseActor,
        issueId: row.issue_id ?? null,
        parent: row.parent_id ?? null,
        mode: row.kind === 'root' ? 'root' : 'spawn',
        hidden: false,
        spent,
        subtreeSpent: subtree ? subtree.subtreeSpent : spent,
        unknown: subtree ? subtree.unknown : 0,
        subtreeUnknown: subtree ? subtree.subtreeUnknown : 0,
        subtreeFailed: subtree ? subtree.subtreeFailed : 0,
        requests: Number(msgStats?.reqs ?? 0),
        since: updatedAt,
        started,
        sent: Number(msgStats?.sent ?? 0),
        stoppedBy: isTerminal ? (row.parent_id ?? rootId) : null,
        goal,
        goalCut,
        title,
        final: {
          name: lastMsg?.id ?? '',
          at: lastMsg ? Number(lastMsg.created_at) : updatedAt,
          kind: lastMsg?.kind ?? 'message',
          end: isTerminal,
        },
        kids: Number(kidsStats?.kids ?? 0),
        ended: Number(kidsStats?.ended ?? 0),
        n,
        seq,
        ...(obs ? { liveness: obs.liveness, context: obs.context, activeTurnStartedAt: obs.liveness.activeTurnStartedAt ?? null } : {}),
        startedAt: started,
      };
    });
  }

  private resolveEnrichedActorSelectCols(): string {
    const baseCols = this.ctx.resolveActorSelectCols();
    const extra: string[] = [];
    if (hasTableColumn(this.ctx.db, 'actors', 'context_generation')) {
      extra.push('context_generation');
    }
    if (hasTableColumn(this.ctx.db, 'actors', 'workspace_json')) {
      extra.push('workspace_json');
    }
    return extra.length > 0 ? `${baseCols}, ${extra.join(', ')}` : baseCols;
  }

  getAgent(id: string): RoActorRow | null {
    return this.ctx.getActorRow(id);
  }

  listAgentRounds(agentId: string, limit: number = 50) {
    this.rounds ??= new AgentRoundsReadOnlyQueries(this.ctx);
    return this.rounds.listAgentRounds(agentId, limit);
  }

  getAgentDetail(actorId: string): (RoActorRow & Record<string, unknown>) | null {
    return withPinnedDbSchema(this.ctx.db, () => {
      const cleanId = typeof actorId === 'string' ? actorId.trim() : '';
      if (!cleanId) return null;
      const cols = this.resolveEnrichedActorSelectCols();
      const row = this.ctx.db
        .prepare(`SELECT rowid, ${cols} FROM actors WHERE id = ?`)
        .get(cleanId) as
        | (RoActorRow & { rowid: number; context_generation?: number; workspace_json?: string | null })
        | undefined;
      if (!row) return null;
      return this.enrichAgentRows([row])[0] ?? null;
    });
  }

  listAgents(filter: RoAgentListFilter = {}): {
    agents: Array<RoActorRow & Record<string, unknown>>;
    more: boolean;
    nextAfter?: number;
    nextCursor: string | null;
    total: number;
  } {
    return withPinnedDbSchema(this.ctx.db, () => {
      const { rows: slice, ...page } = this.listActorRows<
        RoActorRow & { context_generation?: number; workspace_json?: string | null }
      >(filter, this.resolveEnrichedActorSelectCols());
      const agents = this.enrichAgentRows(slice);
      // Preserve the primary issue while exposing the requested secondary binding.
      if (filter.issueId) for (const agent of agents) {
        const ids = (agent.issue_id ?? '').split(',').map((id) => id.trim()).filter(Boolean);
        if (!ids.includes(filter.issueId)) agent.issueId = [...ids, filter.issueId].join(',');
      }
      return { agents, ...page };
    });
  }

  listPendingUserInbox(nowMs = Date.now(), limit = 64, afterSeq = 0): RoPendingUserInboxRow[] {
    return listPendingUserInboxRows(this.inboxStmts.stmtPendingUserInbox, nowMs, limit, afterSeq);
  }

  getUserInboxMetrics(nowMs = Date.now()): RoUserInboxMetrics {
    return readUserInboxMetrics(this.inboxStmts.stmtUserInboxMetrics, nowMs);
  }

  getLatestInboundConversation(channel: string): string | null {
    return findLatestInboundConversation(this.inboxStmts.stmtLatestInboundByPrefix, channel);
  }

  getLatestInboundRoute(opts?: {
    refId?: string | null;
    maxSeq?: number | null;
    allowedChannels?: readonly string[] | ReadonlySet<string>;
  }): RoLatestInboundRoute | null {
    return findLatestInboundRoute(
      this.inboxStmts.stmtLatestInboundImByRef,
      this.inboxStmts.stmtLatestInboundImGlobal,
      opts,
    );
  }

  getHealth(): {
    ok: true;
    seq: number;
    actorsCount: number;
    openIssuesCount: number;
    pendingUserInboxCount: number;
    oldestPendingUserMsgAgeMs: number;
  } {
    const seq = this.ctx.getLatestSyncSeq();
    const actorsRow = this.stmtCountActors.get() as { cnt: number };
    const issuesRow = this.stmtCountOpenIssues.get() as { cnt: number };
    const userMetrics = this.getUserInboxMetrics();
    return {
      ok: true,
      seq,
      actorsCount: Number(actorsRow.cnt),
      openIssuesCount: Number(issuesRow.cnt),
      pendingUserInboxCount: userMetrics.pendingUserInboxCount,
      oldestPendingUserMsgAgeMs: userMetrics.oldestPendingUserMsgAgeMs,
    };
  }
}
