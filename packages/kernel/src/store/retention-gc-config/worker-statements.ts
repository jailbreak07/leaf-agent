import type { KernelDb } from '../db.ts';

const SHARED_WORKER_REAP_GUARDS_SQL = `
  AND NOT EXISTS (SELECT 1 FROM actors c WHERE c.parent_id = a.id AND c.status NOT IN ('exited', 'killed', 'closed'))
  AND NOT EXISTS (SELECT 1 FROM worktree_leases wl WHERE wl.actor_id = a.id AND wl.status IN ('active', 'waiting_node'))
`;

const HELD_WORKER_REAP_GUARDS_SQL = `
  AND NOT EXISTS (
    SELECT 1 FROM issues i
    WHERE i.status NOT IN ('done', 'cancelled')
      AND (
        i.assignee_id = a.id
        OR (a.issue_id IS NOT NULL AND i.id = a.issue_id AND COALESCE(TRIM(i.assignee_id), '') = '')
      )
  )
  ${SHARED_WORKER_REAP_GUARDS_SQL}
`;

// Retain recoverable ended sessions even when the issue itself has closed.
const RETAIN_ISSUE_SESSIONS = `AND NOT EXISTS (
  SELECT 1 FROM actor_issue_sessions b WHERE b.actor_id=a.id AND b.role IN ('lead','candidate')
    AND a.status IN ('closed','exited')
)`;

const WORKER_REAP_GUARDS_SQL = `
  ${HELD_WORKER_REAP_GUARDS_SQL}
  AND NOT EXISTS (SELECT 1 FROM inbox ib WHERE ib.target_actor_id = a.id AND ib.drained_at IS NULL)
  AND NOT EXISTS (SELECT 1 FROM actor_waits w WHERE w.status = 'waiting' AND w.actor_id = a.id)
`;

const STALE_HELD_WORKERS_WHERE_SQL = `
  WHERE a.kind = 'worker' AND a.id != 'root' AND a.status = 'held'
    AND json_extract(a.workspace_json, '$.detachedHead') IS NULL
    ${HELD_WORKER_REAP_GUARDS_SQL}
    AND (
      a.updated_at < ?
      OR (
        a.updated_at < ?
        AND a.work_dir IS NOT NULL
        AND TRIM(a.work_dir) != ''
      )
    )
`;

export const TERMINAL_ACTORS_WITH_ACTIVE_VIEWS_SQL = `
  SELECT v.actor_id AS id
  FROM view_entries v
  CROSS JOIN actors a ON a.id = v.actor_id
  WHERE v.active = 1 AND v.entry_id >= ''
    AND a.status IN ('closed', 'killed', 'exited')
    AND NOT EXISTS (SELECT 1 FROM idle_worker_archives WHERE actor_id = a.id)
    ${RETAIN_ISSUE_SESSIONS}
  GROUP BY +v.actor_id
  LIMIT ?
`;

function deadWorkerPreservedMessageSql(tableRef: string, hasProviderSpendAccountingTable: boolean): string {
  const p = `${tableRef}.`;
  // Mirror `gateway-monitor-spend-ro.ts` (`SPEND_ROW_USAGE_FILTER_SQL` + `MESSAGE_SPEND_SQL`)
  // and `workspace-budget.ts` so dead-worker GC never wipes rows still required for
  // historical spend, token/subscription attribution, frozenHead model lookup, or
  // `provider_spend_accounting` checkpoint supersession.
  const notMirroredApiSpendSql =
    `(CASE WHEN json_valid(${p}meta) = 1 THEN json_extract(${p}meta, '$.apiSpend') IS NOT 1 ELSE 1 END)`;
  const spendUsageFilterSql = `(
    ${p}cost_cents > 0
    OR (
      length(${p}meta) > 2
      AND (
        instr(${p}meta, 'Tokens') > 0
        OR instr(${p}meta, 'usage') > 0
        OR instr(${p}meta, 'subscriptionEstimatedCents') > 0
      )
    )
  )`;
  const providerSupersessionSql = hasProviderSpendAccountingTable
    ? `OR (
        ${p}kind IN ('assistant', 'delegate')
        AND ${p}turn_id IS NOT NULL
        AND EXISTS (
          SELECT 1 FROM provider_spend_accounting psa
          WHERE psa.actor_id = ${p}actor_id
            AND psa.turn_id = ${p}turn_id
        )
      )`
    : '';
  return `(
    (${p}kind = 'note' AND json_valid(${p}meta) = 1 AND COALESCE(json_extract(${p}meta, '$.systemPin'), 0) = 1)
    OR (${p}role = 'assistant' AND instr(${p}meta, '"contextManifestCasSha256"') > 0)
    OR (${p}kind IN ('assistant', 'delegate') AND ${spendUsageFilterSql} AND ${notMirroredApiSpendSql})
    OR (${p}kind = 'assistant' AND instr(${p}meta, '"frozenHead"') > 0 AND json_valid(${p}meta) = 1 AND ${notMirroredApiSpendSql})
    ${providerSupersessionSql}
  )`;
}

export function prepareWorkerStatements(
  db: KernelDb,
  { hasProviderSpendAccountingTable, hasApiSpendTable, hasSearchEdgesTable, prunableInbox }: {
    hasProviderSpendAccountingTable: boolean;
    hasApiSpendTable: boolean;
    hasSearchEdgesTable: boolean;
    prunableInbox: string;
  },
) {
  return {
    stmtTerminalActorsWithActiveViews: db.raw.prepare(TERMINAL_ACTORS_WITH_ACTIVE_VIEWS_SQL),
    stmtSelectActiveTraceIdsByActor: db.raw.prepare(`
      SELECT DISTINCT trace_id FROM view_entries WHERE actor_id = ? AND active = 1 AND trace_id IS NOT NULL
    `),
    stmtDeactivateActorViewEntries: db.raw.prepare(`
      UPDATE view_entries SET active = 0, updated_at = ? WHERE actor_id = ? AND active = 1
    `),
    stmtStaleHeldWorkers: db.raw.prepare(`
      SELECT a.id, a.name, a.parent_id, a.project_id, a.model, a.work_dir, a.hold_reason, a.updated_at
      FROM actors a
      ${STALE_HELD_WORKERS_WHERE_SQL}
      ORDER BY a.updated_at ASC, a.id ASC LIMIT ?
    `),
    stmtStaleHeldWorkersAfterCursor: db.raw.prepare(`
      SELECT a.id, a.name, a.parent_id, a.project_id, a.model, a.work_dir, a.hold_reason, a.updated_at
      FROM actors a
      ${STALE_HELD_WORKERS_WHERE_SQL}
        AND (a.updated_at > ? OR (a.updated_at = ? AND a.id > ?))
      ORDER BY a.updated_at ASC, a.id ASC LIMIT ?
    `),
    stmtCloseHeldWorker: db.raw.prepare(`
      UPDATE actors SET status = 'closed', hold_reason = NULL, updated_at = ?
      WHERE id = ? AND kind = 'worker' AND status = 'held'
    `),
    stmtDrainActorPendingInbox: db.raw.prepare(`
      UPDATE inbox SET drained_at = ?
      WHERE target_actor_id = ? AND drained_at IS NULL AND target_actor_id != 'user'
    `),
    stmtCancelActorOwnedWaits: db.raw.prepare(`
      UPDATE actor_waits SET status = 'cancelled'
      WHERE actor_id = ? AND status = 'waiting'
    `),
    stmtOldTerminalWorkers: db.raw.prepare(`
      SELECT a.id FROM actors a
      WHERE a.kind = 'worker' AND a.id != 'root' AND a.status IN ('exited', 'killed', 'closed') AND a.updated_at < ?
        AND NOT EXISTS (SELECT 1 FROM idle_worker_archives WHERE actor_id = a.id)
    ${RETAIN_ISSUE_SESSIONS}
        ${WORKER_REAP_GUARDS_SQL}
      ORDER BY a.updated_at ASC LIMIT ?
    `),
    stmtDeleteActor: db.raw.prepare(`DELETE FROM actors WHERE id = ? AND kind = 'worker' AND status IN ('exited', 'killed', 'closed')`),
    stmtUpdateActorSpendTombstoneDeletedAt: db.raw.prepare(
      `UPDATE actor_spend_tombstones SET deleted_at = ? WHERE actor_id = ?`,
    ),
    stmtDeleteDeadWorkerMessages: db.raw.prepare(`
      DELETE FROM messages_meta
      WHERE messages_meta.actor_id = ?
        AND NOT ${deadWorkerPreservedMessageSql('messages_meta', hasProviderSpendAccountingTable)}
      RETURNING id, trace_id
    `),
    stmtHasOrphanDeadWorkerMessages: db.raw.prepare(`
      SELECT 1 AS ok
      FROM messages_meta m
      WHERE m.actor_id != 'root'
        AND m.actor_id != 'user'
        AND NOT EXISTS (SELECT 1 FROM actors a WHERE a.id = m.actor_id)
        AND EXISTS (SELECT 1 FROM actor_spend_tombstones t WHERE t.actor_id = m.actor_id)
        AND NOT ${deadWorkerPreservedMessageSql('m', hasProviderSpendAccountingTable)}
      LIMIT 1
    `),
    stmtDeleteOrphanDeadWorkerMessagesBatch: db.raw.prepare(`
      DELETE FROM messages_meta
      WHERE id IN (
        SELECT m.id
        FROM messages_meta m
        WHERE m.actor_id != 'root'
          AND m.actor_id != 'user'
          AND NOT EXISTS (SELECT 1 FROM actors a WHERE a.id = m.actor_id)
          AND EXISTS (SELECT 1 FROM actor_spend_tombstones t WHERE t.actor_id = m.actor_id)
          AND NOT ${deadWorkerPreservedMessageSql('m', hasProviderSpendAccountingTable)}
        LIMIT ?
      )
      RETURNING id, trace_id
    `),
    stmtDeleteMessageSearchEdges: hasSearchEdgesTable
      ? db.raw.prepare(`
          DELETE FROM search_edges
          WHERE (src_kind = 'message' AND src_id IN (SELECT CAST(value AS TEXT) FROM json_each(?)))
             OR (dst_kind = 'message' AND dst_id IN (SELECT CAST(value AS TEXT) FROM json_each(?)))
        `)
      : null,
    stmtHasCompactableSpendTombstones: db.raw.prepare(`
      SELECT 1 AS ok
      FROM actor_spend_tombstones t
      WHERE t.deleted_at < ?
        AND t.actor_id NOT LIKE '__rollup:%'
        AND NOT EXISTS (SELECT 1 FROM messages_meta m WHERE m.actor_id = t.actor_id)
        ${hasApiSpendTable ? 'AND NOT EXISTS (SELECT 1 FROM api_spend a WHERE a.actor_id = t.actor_id)' : ''}
        ${hasProviderSpendAccountingTable ? 'AND NOT EXISTS (SELECT 1 FROM provider_spend_accounting p WHERE p.actor_id = t.actor_id)' : ''}
      LIMIT 1
    `),
    stmtSelectCompactableSpendTombstones: db.raw.prepare(`
      SELECT t.actor_id, t.project_id, t.spent_cents, t.deleted_at
      FROM actor_spend_tombstones t
      WHERE t.deleted_at < ?
        AND t.actor_id NOT LIKE '__rollup:%'
        AND NOT EXISTS (SELECT 1 FROM messages_meta m WHERE m.actor_id = t.actor_id)
        ${hasApiSpendTable ? 'AND NOT EXISTS (SELECT 1 FROM api_spend a WHERE a.actor_id = t.actor_id)' : ''}
        ${hasProviderSpendAccountingTable ? 'AND NOT EXISTS (SELECT 1 FROM provider_spend_accounting p WHERE p.actor_id = t.actor_id)' : ''}
      ORDER BY t.deleted_at ASC, t.actor_id ASC
      LIMIT ?
    `),
    stmtUpsertSpendTombstoneRollup: db.raw.prepare(`
      INSERT INTO actor_spend_tombstones (actor_id, project_id, spent_cents, deleted_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(actor_id) DO UPDATE SET
        spent_cents = actor_spend_tombstones.spent_cents + excluded.spent_cents,
        deleted_at = MAX(actor_spend_tombstones.deleted_at, excluded.deleted_at)
    `),
    stmtDeleteSpendTombstoneByActorId: db.raw.prepare(
      `DELETE FROM actor_spend_tombstones WHERE actor_id = ?`,
    ),
    stmtSelectActorTraceIds: db.raw.prepare(`SELECT DISTINCT trace_id FROM view_entries WHERE actor_id = ? AND trace_id IS NOT NULL`),
    stmtDeleteActorViewEntries: db.raw.prepare(`DELETE FROM view_entries WHERE actor_id = ?`),
    stmtUnpinTraceIfUnreferenced: db.raw.prepare(`
      UPDATE trace_index
      SET pinned = 0, expires_at = COALESCE(expires_at, created_at + ?)
      WHERE id = ? AND pinned = 1
        AND NOT EXISTS (SELECT 1 FROM view_entries WHERE active = 1 AND trace_id IS NOT NULL AND trace_id = ?)
        AND NOT EXISTS (SELECT 1 FROM view_entries WHERE active = 1 AND entry_id = ?)
        AND NOT EXISTS (SELECT 1 FROM messages_meta m WHERE m.id = trace_index.id AND m.kind = 'note' AND json_valid(m.meta) = 1 AND json_extract(m.meta, '$.systemPin') = 1)
        AND NOT EXISTS (SELECT 1 FROM messages_meta m WHERE m.trace_id = trace_index.id AND m.trace_id IS NOT NULL AND m.kind = 'note' AND json_valid(m.meta) = 1 AND json_extract(m.meta, '$.systemPin') = 1)
    `),
    stmtDeleteActorWaits: db.raw.prepare(`DELETE FROM actor_waits WHERE actor_id = ? AND status != 'waiting'`),
    stmtWaitingAgentWaitsForTarget: db.raw.prepare(`SELECT id, actor_id FROM actor_waits WHERE status = 'waiting' AND wait_kind = 'agent' AND target_id = ?`),
    stmtFireAgentWait: db.raw.prepare(`UPDATE actor_waits SET status = 'fired', fired_at = ? WHERE id = ? AND status = 'waiting'`),
    stmtDeleteActorDrainedInbox: db.raw.prepare(`
      DELETE FROM inbox
      WHERE target_actor_id = ? AND drained_at IS NOT NULL
        AND ${prunableInbox}
    `),
  };
}
