import {
  VISIBLE_TIMER_SQL,
  deliveredInboxSqlPredicate,
  inboxDeliveryReadySql,
  parseJsonObject,
  parseParticipants,
  soonInboxReadySql,
} from '../../../store/src/index.ts';
import type { KernelDb } from '../store/db.ts';
import type { GroupCommitTx } from '../store/group-commit.ts';
import type { InboxPostInput } from '../protocol/types.ts';
import type { TurnScheduler, WakeupReason } from './turn-scheduler.ts';

const MAX_ROOT_TREE_HOPS = 16;
export const REVISIT_WAKE_LIMIT = 50;
const REVISIT_SCAN_BATCH_SIZE = 50;
const REVISIT_EXCERPT_CHARS = 320;

const NO_OPEN_BLOCKERS_SQL = `
  AND NOT EXISTS (
    SELECT 1 FROM issue_deps d
    JOIN issues b ON b.id = d.blocked_by_id
    WHERE d.issue_id = i.id AND b.status NOT IN ('done', 'cancelled')
  )
`;

const ASSIGNEE_NOT_EXCLUDED_SQL = `
  AND (
    i.assignee_id IS NULL
    OR i.assignee_id NOT IN (SELECT value FROM json_each(?))
  )
`;

const ROOT_TREE_CTE = `
  WITH RECURSIVE root_tree(id, depth) AS (
    SELECT ?, 0
    UNION
    SELECT a.id, rt.depth + 1
    FROM actors a
    JOIN root_tree rt ON a.parent_id = rt.id
    WHERE rt.depth < ${MAX_ROOT_TREE_HOPS} AND a.id != rt.id
  )
`;

const NO_ACTIVE_WAIT_SQL = `
  AND NOT EXISTS (
    SELECT 1 FROM actor_waits w
    WHERE w.actor_id = actors.id
      AND w.status = 'waiting'
      AND NOT (? = 1 AND w.wait_kind = 'agent')
      AND NOT (
        w.wait_kind = 'agent'
        AND w.target_id IS NOT NULL
        AND NOT EXISTS (
          SELECT 1 FROM actors t
          WHERE t.id = w.target_id
            AND t.status NOT IN ('exited', 'killed', 'closed')
        )
      )
      AND NOT (
        w.wait_kind = 'issue'
        AND (
          w.target_id IS NULL
          OR NOT EXISTS (
            SELECT 1 FROM issues i
            WHERE i.id = w.target_id
              AND i.status NOT IN ('done', 'cancelled')
          )
        )
      )
  )
`;

export const READY_ISSUE_OWNER_CLEARANCE_SQL = `
  AND COALESCE(LOWER(TRIM(i.owner_signal)), '') != 'needs_decision'
  AND NOT EXISTS (
    SELECT 1 FROM owner_requests r
    LEFT JOIN inbox ib ON ib.seq = r.inbox_seq
    WHERE r.issue_id = i.id
      AND r.resolved_at IS NULL
      AND (ib.seq IS NULL OR ${deliveredInboxSqlPredicate('ib')})
  )
`;

// Only positive timestamps expire. A permanent defer (-1) overrides legacy revisitAt.
const ISSUE_DEFER_ALLOWS_WAKE_SQL = '(i.defer_until IS NULL OR (i.defer_until > 0 AND i.defer_until <= ?))';

export const READY_ISSUE_SCHEDULE_AND_DEPS_SQL = `
  AND ${ISSUE_DEFER_ALLOWS_WAKE_SQL}
  AND (
    NOT json_valid(i.meta)
    OR COALESCE(json_extract(i.meta, '$.stage'), 'todo') != 'parked'
  )
  AND (
    NOT json_valid(i.meta)
    OR (
      CASE
        WHEN json_type(i.meta, '$.wakeAt.at') IN ('integer', 'real')
          THEN CAST(json_extract(i.meta, '$.wakeAt.at') AS INTEGER)
        WHEN json_type(i.meta, '$.wakeAt') IN ('integer', 'real')
          THEN CAST(json_extract(i.meta, '$.wakeAt') AS INTEGER)
        ELSE NULL
      END IS NULL
      OR CASE
        WHEN json_type(i.meta, '$.wakeAt.at') IN ('integer', 'real')
          THEN CAST(json_extract(i.meta, '$.wakeAt.at') AS INTEGER)
        WHEN json_type(i.meta, '$.wakeAt') IN ('integer', 'real')
          THEN CAST(json_extract(i.meta, '$.wakeAt') AS INTEGER)
        ELSE 0
      END <= ?
    )
  )
  AND (
    NOT json_valid(i.meta)
    OR (
      CASE
        WHEN json_type(i.meta, '$.revisitAt.at') IN ('integer', 'real')
          THEN CAST(json_extract(i.meta, '$.revisitAt.at') AS INTEGER)
        WHEN json_type(i.meta, '$.revisitAt') IN ('integer', 'real')
          THEN CAST(json_extract(i.meta, '$.revisitAt') AS INTEGER)
        ELSE NULL
      END IS NULL
      OR CASE
        WHEN json_type(i.meta, '$.revisitAt.at') IN ('integer', 'real')
          THEN CAST(json_extract(i.meta, '$.revisitAt.at') AS INTEGER)
        WHEN json_type(i.meta, '$.revisitAt') IN ('integer', 'real')
          THEN CAST(json_extract(i.meta, '$.revisitAt') AS INTEGER)
        ELSE 0
      END <= ?
    )
  )
  AND NOT EXISTS (
    SELECT 1 FROM issue_deps d
    JOIN issues b ON b.id = d.blocked_by_id
    WHERE d.issue_id = i.id AND b.status NOT IN ('done', 'cancelled')
  )
`;

export type IdleSweepStatements = ReturnType<typeof prepareIdleSweepStatements>;

export function prepareIdleSweepStatements(db: KernelDb) {
  return {
    stmtIdleRoots: db.raw.prepare(`
      SELECT id, updated_at FROM actors
      WHERE kind = 'root'
        AND status = 'idle'
        ${NO_ACTIVE_WAIT_SQL}
    `),
    stmtLiveRoots: db.raw.prepare(`
      SELECT id, status FROM actors
      WHERE kind = 'root'
        AND status NOT IN ('exited', 'killed', 'closed')
    `),
    stmtLiveWorkers: db.raw.prepare(`
      SELECT id, status, issue_id, parent_id, updated_at FROM actors
      WHERE kind = 'worker'
        AND status NOT IN ('exited', 'killed', 'closed')
    `),
    stmtActorKind: db.raw.prepare(`
      SELECT kind, parent_id FROM actors
      WHERE id = ?
    `),
    stmtActiveWorkerBoundIssues: (() => {
      try {
        return db.raw.prepare(`
          SELECT issue_id FROM actor_issues
          WHERE actor_id IN (SELECT value FROM json_each(?))
        `);
      } catch {
        return null;
      }
    })(),
    stmtActiveWorkerAssignedIssues: (() => {
      try {
        return db.raw.prepare(`
          SELECT id FROM issues
          WHERE assignee_id IN (SELECT value FROM json_each(?))
            AND status NOT IN ('done', 'cancelled')
        `);
      } catch {
        return null;
      }
    })(),
    stmtActorsWithPendingInbox: db.raw.prepare(`
      SELECT a.value AS actor_id
      FROM json_each(?) a
      WHERE EXISTS (
        SELECT 1 FROM inbox
        WHERE target_actor_id = a.value
          AND drained_at IS NULL
          AND read_urgency != 'next'
          AND kind != 'discovery_hint'
          AND (deliver_at <= ? OR deliver_at <= created_at)
          AND ${soonInboxReadySql()}
          AND ${inboxDeliveryReadySql()}
      )
    `),
    stmtHasDueSoonInbox: db.raw.prepare(`
      SELECT 1 FROM inbox WHERE target_actor_id = ? AND drained_at IS NULL
        AND read_urgency = 'soon' AND (deliver_at <= ? OR deliver_at <= created_at)
        AND ${inboxDeliveryReadySql()} LIMIT 1
    `),
    stmtPendingWorkerSoonInbox: db.raw.prepare(`
      SELECT seq, ref_id FROM inbox
      WHERE target_actor_id = ?
        AND drained_at IS NULL
        AND read_urgency = 'soon'
        AND kind IN ('message', 'issue_say')
        AND (deliver_at <= ? OR deliver_at <= created_at)
        AND ${inboxDeliveryReadySql()}
        AND NOT (json_valid(payload) AND json_extract(payload, '$._soonFlushedAt') IS NOT NULL)
        AND EXISTS (
          SELECT 1 FROM actors s
          WHERE s.id = inbox.sender_id
            AND s.kind = 'worker'
        )
      ORDER BY seq ASC
      LIMIT 1
    `),
    stmtFlushWorkerSoonInbox: db.raw.prepare(`
      UPDATE inbox
      SET payload = CASE
        WHEN json_valid(payload) AND json_type(payload) = 'object'
          THEN json_set(payload, '$._soonFlushedAt', ?)
        ELSE json_object('body', payload, '_soonFlushedAt', ?)
      END
      WHERE target_actor_id = ?
        AND drained_at IS NULL
        AND read_urgency = 'soon'
        AND kind IN ('message', 'issue_say')
        AND (deliver_at <= ? OR deliver_at <= created_at)
        AND ${inboxDeliveryReadySql()}
        AND NOT (json_valid(payload) AND json_extract(payload, '$._soonFlushedAt') IS NOT NULL)
        AND EXISTS (
          SELECT 1 FROM actors s
          WHERE s.id = inbox.sender_id
            AND s.kind = 'worker'
        )
    `),
    stmtHasScheduledTimer: db.raw.prepare(`
      SELECT 1 AS ok FROM inbox
      WHERE target_actor_id = ?
        AND drained_at IS NULL
        AND read_urgency != 'next'
        AND kind != 'alarm'
        AND ${VISIBLE_TIMER_SQL}
        AND deliver_at > ?
        AND deliver_at <= ?
        AND deliver_at > created_at
        AND (deliver_at - created_at) <= ?
        AND (
          NOT json_valid(payload)
          OR COALESCE(json_extract(payload, '$._schedule.kind'), '') != 'periodic'
          OR (
            json_type(payload, '$._schedule.everyMs') IN ('integer', 'real')
            AND CAST(json_extract(payload, '$._schedule.everyMs') AS INTEGER) > 0
            AND CAST(json_extract(payload, '$._schedule.everyMs') AS INTEGER) <= ?
          )
        )
      LIMIT 1
    `),
    stmtMaxNonSweepInboxSeq: db.raw.prepare(`
      SELECT COALESCE(MAX(seq), 0) AS max_seq FROM inbox
      WHERE target_actor_id = ? AND kind NOT IN ('idle_sweep', 'discovery_hint') AND ${VISIBLE_TIMER_SQL}
    `),
    stmtHasPendingIdleSweep: db.raw.prepare(`
      SELECT 1 AS ok FROM inbox
      WHERE target_actor_id = ? AND kind = 'idle_sweep' AND drained_at IS NULL
      LIMIT 1
    `),
    stmtReadyRootIssues: db.raw.prepare(`
      ${ROOT_TREE_CTE}
      SELECT i.id, i.title, i.priority
      FROM issues i
      WHERE i.status = 'todo'
        AND (
          i.assignee_id = ?
          OR (
              i.assignee_id IS NULL
              OR TRIM(i.assignee_id) = ''
              OR i.assignee_id IN (SELECT id FROM root_tree)
          )
        )
        ${ASSIGNEE_NOT_EXCLUDED_SQL}
        AND i.id NOT IN (SELECT value FROM json_each(?))
        ${READY_ISSUE_OWNER_CLEARANCE_SQL}
        ${READY_ISSUE_SCHEDULE_AND_DEPS_SQL}
      ORDER BY i.priority ASC, i.created_at ASC
      LIMIT 20
    `),
    // Match the partial idx_issues_defer_until predicate for the next deadline.
    stmtNextIssueDefer: db.raw.prepare(`
      SELECT MIN(defer_until) AS at FROM issues
      WHERE status NOT IN ('done', 'cancelled')
        AND defer_until > ?
    `),
    stmtParkedDeadlines: db.raw.prepare(`
      SELECT meta FROM issues
      WHERE status IN ('todo', 'doing') AND defer_until IS NULL
        AND json_valid(meta) AND json_extract(meta, '$.stage') = 'parked'
        AND json_extract(meta, '$.revisitAt') IS NOT NULL
    `),
    stmtParkedRevisitIssues: db.raw.prepare(`
      SELECT i.id, i.num, i.title, i.status, i.priority, i.assignee_id, i.created_by, i.participants, i.defer_until, i.created_at, i.meta
      FROM issues i
      WHERE i.status IN ('todo', 'doing')
        AND ${ISSUE_DEFER_ALLOWS_WAKE_SQL}
        AND json_valid(i.meta)
        AND json_extract(i.meta, '$.stage') = 'parked'
        AND json_extract(i.meta, '$.revisitAt') IS NOT NULL
        ${ASSIGNEE_NOT_EXCLUDED_SQL}
        ${NO_OPEN_BLOCKERS_SQL}
        AND (
          ? = 0
          OR i.priority > ?
          OR (i.priority = ? AND i.created_at > ?)
          OR (i.priority = ? AND i.created_at = ? AND i.id > ?)
        )
      ORDER BY i.priority ASC, i.created_at ASC, i.id ASC
      LIMIT ?
    `),
    stmtDeferredDueIssues: db.raw.prepare(`
      SELECT i.id, i.num, i.title, i.status, i.priority, i.assignee_id, i.created_by, i.participants, i.defer_until, i.meta
      FROM issues i
      WHERE i.status IN ('todo', 'doing')
        AND i.defer_until IS NOT NULL
        AND i.defer_until > 0
        AND i.defer_until <= ?
        ${ASSIGNEE_NOT_EXCLUDED_SQL}
        ${NO_OPEN_BLOCKERS_SQL}
        AND (
          ? = 0
          OR i.priority > ?
          OR (i.priority = ? AND i.defer_until > ?)
          OR (i.priority = ? AND i.defer_until = ? AND i.id > ?)
        )
      ORDER BY i.priority ASC, i.defer_until ASC, i.id ASC
      LIMIT ?
    `),
    stmtSelectIssueForWake: db.raw.prepare(`
      SELECT i.id, i.num, i.title, i.status, i.priority, i.assignee_id, i.created_by, i.participants, i.defer_until, i.meta,
             substr(i.body, 1, ${REVISIT_EXCERPT_CHARS + 1}) AS overview,
             (SELECT substr(coalesce(json_extract(ib.payload, '$.text'), json_extract(ib.payload, '$.body')), 1, ${REVISIT_EXCERPT_CHARS + 1})
              FROM inbox ib
              WHERE ib.ref_id = i.id AND ib.kind = 'issue_say'
                AND json_valid(ib.payload) AND coalesce(json_extract(ib.payload, '$.cc'), 0) != 1
                AND ${deliveredInboxSqlPredicate('ib')}
              ORDER BY ib.seq DESC LIMIT 1) AS latest_comment
      FROM issues i
      WHERE i.id = ?
        AND ${ISSUE_DEFER_ALLOWS_WAKE_SQL}
        AND i.status IN ('todo', 'doing')
        ${NO_OPEN_BLOCKERS_SQL}
    `),
    stmtUpdateIssueMeta: db.raw.prepare(`
      UPDATE issues
      SET meta = ?,
          defer_until = NULL,
          updated_at = ?
      WHERE id = ?
    `),
    stmtClearIssueDefer: db.raw.prepare(`
      UPDATE issues SET defer_until = NULL, updated_at = ? WHERE id = ?
    `),
  };
}

export function extractRevisitAtMs(meta: Record<string, unknown>): number | null {
  const raw = meta.revisitAt;
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (typeof raw === 'string') {
    const num = Number(raw);
    if (Number.isFinite(num) && /^\d+$/.test(raw.trim())) return num;
    const parsed = Date.parse(raw);
    return Number.isFinite(parsed) ? parsed : null;
  }
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const at = (raw as { at?: unknown }).at;
    if (typeof at === 'number' && Number.isFinite(at)) return at;
    if (typeof at === 'string') {
      const parsed = Date.parse(at);
      return Number.isFinite(parsed) ? parsed : null;
    }
  }
  return null;
}

export interface RevisitWakeDeps {
  db: KernelDb;
  scheduler: TurnScheduler;
  stmts: Pick<
    IdleSweepStatements,
    | 'stmtDeferredDueIssues'
    | 'stmtParkedRevisitIssues'
    | 'stmtSelectIssueForWake'
    | 'stmtClearIssueDefer'
    | 'stmtUpdateIssueMeta'
  >;
  enqueueWrite: <T>(fn: (tx: GroupCommitTx) => T) => Promise<T>;
  postInboxInTx: (
    msg: InboxPostInput,
    now: number,
    tx: GroupCommitTx,
    wakeupReason: WakeupReason,
  ) => { inboxSeq: number; syncSeq: number };
}

interface DeferredDueRow {
  id: string;
  num: number;
  title: string;
  status: string;
  priority: number;
  assignee_id: string | null;
  created_by: string | null;
  participants: string;
  defer_until: number | null;
  meta: string;
}

type RevisitRow = DeferredDueRow & { overview: string | null; latest_comment: string | null };

function excerpt(raw: string | null): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const chars = Array.from(raw);
  const text = chars.slice(0, REVISIT_EXCERPT_CHARS).join('').replace(/\s+/g, ' ').trim();
  return text ? text + (chars.length > REVISIT_EXCERPT_CHARS ? '…' : '') : undefined;
}

interface ParkedRevisitRow {
  id: string;
  num: number;
  title: string;
  status: string;
  priority: number;
  assignee_id: string | null;
  created_by: string | null;
  participants: string;
  defer_until: number | null;
  created_at: number;
  meta: string;
}

export async function wakeDueDeferredAndParkedIssues(
  deps: RevisitWakeDeps,
  now: number,
): Promise<{ revisitedIssues: string[]; wakeups: number }> {
  const revisitedIssues: string[] = [];
  let wakeups = 0;
  const eligibilityCache = new Map<string, boolean>();
  const isTargetEligible = (target: string): boolean => {
    const cached = eligibilityCache.get(target);
    if (cached !== undefined) return cached;
    const eligible = deps.scheduler.isActorWakeupEligible(target, now);
    eligibilityCache.set(target, eligible);
    return eligible;
  };
  const unpark = (id: string, meta: Record<string, unknown>) => {
    const { revisitAt, ...rest } = meta;
    const nextMeta = { ...rest, stage: 'todo', revisitedAt: now, lastRevisitAt: revisitAt };
    deps.stmts.stmtUpdateIssueMeta.run(JSON.stringify(nextMeta), now, id);
  };
  const emitRevisitWake = (
    fresh: RevisitRow,
    freshTarget: string,
    tx: GroupCommitTx,
    syncExtra: Record<string, unknown>,
    payloadExtra: Record<string, unknown>,
  ) => {
    deps.db.appendSyncAction(
      'issue',
      fresh.id,
      'upsert',
      {
        id: fresh.id,
        num: fresh.num,
        title: fresh.title,
        status: fresh.status,
        priority: fresh.priority,
        assigneeId: fresh.assignee_id,
        ...syncExtra,
      },
      now,
    );
    deps.postInboxInTx(
      {
        targetActorId: freshTarget,
        senderId: 'harness',
        kind: 'issue.revisit',
        refId: fresh.id,
        readUrgency: 'now',
        payload: {
          issueId: fresh.id,
          title: fresh.title,
          overview: excerpt(fresh.overview),
          latestComment: excerpt(fresh.latest_comment),
          ...payloadExtra,
        },
        dedupKey: `issue_revisit:${fresh.id}`,
      },
      now,
      tx,
      'idle_sweep',
    );
  };

  // 1. Wake deferred issues whose defer_until timestamp is due (supports todo/doing).
  // Paginate past ineligible targets (e.g. halted engine / open provider circuit / quarantined actor)
  // so a constrained queue cannot fill the scan window and permanently starve healthy engines.
  const wokenDeferredIds = new Set<string>();
  const ineligibleDeferredAssignees = new Set<string>();
  let deferredWokeCount = 0;
  let deferredHasCursor = 0;
  let deferredCursorPriority = 0;
  let deferredCursorDeferUntil = 0;
  let deferredCursorId = '';
  while (deferredWokeCount < REVISIT_WAKE_LIMIT) {
    const deferredRows = deps.stmts.stmtDeferredDueIssues.all(
      now,
      JSON.stringify([...ineligibleDeferredAssignees]),
      deferredHasCursor,
      deferredCursorPriority,
      deferredCursorPriority,
      deferredCursorDeferUntil,
      deferredCursorPriority,
      deferredCursorDeferUntil,
      deferredCursorId,
      REVISIT_SCAN_BATCH_SIZE,
    ) as unknown as DeferredDueRow[];
    if (deferredRows.length === 0) break;
    const lastRow = deferredRows[deferredRows.length - 1]!;
    deferredHasCursor = 1;
    deferredCursorPriority = lastRow.priority;
    deferredCursorDeferUntil = lastRow.defer_until!;
    deferredCursorId = lastRow.id;

    for (const row of deferredRows) {
      if (deferredWokeCount >= REVISIT_WAKE_LIMIT) break;
      const target = deps.scheduler.resolveIssueNotificationTarget(
        row.assignee_id,
        row.created_by,
        parseParticipants(row.participants),
      );
      if (!target) continue;
      if (!isTargetEligible(target)) {
        if (row.assignee_id && row.assignee_id.trim() === target) {
          ineligibleDeferredAssignees.add(row.assignee_id);
        }
        continue;
      }
      let woke = false;
      try {
        woke = await deps.enqueueWrite((tx) => {
          const fresh = deps.stmts.stmtSelectIssueForWake.get(now, row.id, now) as unknown as RevisitRow | undefined;
          if (!fresh || fresh.defer_until === null) {
            return false;
          }
          const freshTarget = deps.scheduler.resolveIssueNotificationTarget(
            fresh.assignee_id,
            fresh.created_by,
            parseParticipants(fresh.participants),
          );
          if (!freshTarget || !deps.scheduler.isActorWakeupEligible(freshTarget, now)) {
            return false;
          }
          // Consume a coincident legacy deadline in this same transaction. Otherwise
          // a concurrent sweep can observe the cleared defer and post a second wake.
          const meta = parseJsonObject(fresh.meta);
          const parkedAt = meta.stage === 'parked' ? extractRevisitAtMs(meta) : null;
          if (parkedAt !== null && parkedAt <= now) unpark(fresh.id, meta);
          else deps.stmts.stmtClearIssueDefer.run(now, fresh.id);
          emitRevisitWake(
            fresh,
            freshTarget,
            tx,
            { deferUntil: null },
            { status: fresh.status, deferUntil: fresh.defer_until, revisitAt: fresh.defer_until },
          );
          return true;
        });
      } catch (err) {
        if ((err as Error & { code?: string })?.code === 'FAILED_PRECONDITION') continue;
        throw err;
      } finally {
        eligibilityCache.clear();
      }
      if (!woke) continue;
      deferredWokeCount += 1;
      wokenDeferredIds.add(row.id);
      revisitedIssues.push(row.id);
      wakeups += 1;
    }

    if (deferredRows.length < REVISIT_SCAN_BATCH_SIZE) break;
  }

  // 2. Legacy fallback: wake parked issues whose meta.revisitAt has expired (revisitAt <= now).
  // Paginate past future revisitAt entries and ineligible targets so they cannot starve due healthy work.
  const ineligibleParkedAssignees = new Set<string>();
  let parkedWokeCount = 0;
  let parkedHasCursor = 0;
  let parkedCursorPriority = 0;
  let parkedCursorCreatedAt = 0;
  let parkedCursorId = '';
  while (parkedWokeCount < REVISIT_WAKE_LIMIT) {
    const parkedRows = deps.stmts.stmtParkedRevisitIssues.all(
      now,
      JSON.stringify([...ineligibleParkedAssignees]),
      parkedHasCursor,
      parkedCursorPriority,
      parkedCursorPriority,
      parkedCursorCreatedAt,
      parkedCursorPriority,
      parkedCursorCreatedAt,
      parkedCursorId,
      REVISIT_SCAN_BATCH_SIZE,
    ) as unknown as ParkedRevisitRow[];
    if (parkedRows.length === 0) break;
    const lastRow = parkedRows[parkedRows.length - 1]!;
    parkedHasCursor = 1;
    parkedCursorPriority = lastRow.priority;
    parkedCursorCreatedAt = lastRow.created_at;
    parkedCursorId = lastRow.id;

    for (const row of parkedRows) {
      if (parkedWokeCount >= REVISIT_WAKE_LIMIT) break;
      if (wokenDeferredIds.has(row.id)) continue;
      const revisitAtMs = extractRevisitAtMs(parseJsonObject(row.meta));
      if (revisitAtMs === null || revisitAtMs > now) continue;

      const target = deps.scheduler.resolveIssueNotificationTarget(
        row.assignee_id,
        row.created_by,
        parseParticipants(row.participants),
      );
      if (!target) continue;
      if (!isTargetEligible(target)) {
        if (row.assignee_id && row.assignee_id.trim() === target) {
          ineligibleParkedAssignees.add(row.assignee_id);
        }
        continue;
      }

      let woke = false;
      try {
        woke = await deps.enqueueWrite((tx) => {
          const fresh = deps.stmts.stmtSelectIssueForWake.get(now, row.id, now) as unknown as RevisitRow | undefined;
          if (!fresh) return false;
          const freshMeta = parseJsonObject(fresh.meta);
          if (freshMeta.stage !== 'parked') return false;
          const freshRevisitAtMs = extractRevisitAtMs(freshMeta);
          if (freshRevisitAtMs === null || freshRevisitAtMs > now) return false;

          const freshTarget = deps.scheduler.resolveIssueNotificationTarget(
            fresh.assignee_id,
            fresh.created_by,
            parseParticipants(fresh.participants),
          );
          if (!freshTarget || !deps.scheduler.isActorWakeupEligible(freshTarget, now)) {
            return false;
          }

          unpark(fresh.id, freshMeta);
          emitRevisitWake(
            fresh,
            freshTarget,
            tx,
            {},
            { revisitAt: freshRevisitAtMs, previousStage: 'parked', nextStage: 'todo' },
          );
          return true;
        });
      } catch (err) {
        if ((err as Error & { code?: string })?.code === 'FAILED_PRECONDITION') continue;
        throw err;
      } finally {
        eligibilityCache.clear();
      }
      if (!woke) continue;
      parkedWokeCount += 1;
      revisitedIssues.push(row.id);
      wakeups += 1;
    }

    if (parkedRows.length < REVISIT_SCAN_BATCH_SIZE) break;
  }

  return { revisitedIssues, wakeups };
}
