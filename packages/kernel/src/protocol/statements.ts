import { inboxDueSql, SELECT_INBOX_BY_DEDUP_KEY } from '../../../store/src/index.ts';
import type { KernelDb } from '../store/db.ts';

export type KernelStatements = ReturnType<typeof prepareKernelStatements>;

export function prepareKernelStatements(db: KernelDb) {
  return {
    stmtUpsertActor: db.raw.prepare(`
      INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, description, status_line, read_only, issue_id, workspace_json, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        kind = excluded.kind,
        name = excluded.name,
        parent_id = excluded.parent_id,
        project_id = excluded.project_id,
        status = excluded.status,
        model = excluded.model,
        work_dir = excluded.work_dir,
        budget_cents = excluded.budget_cents,
        description = excluded.description,
        status_line = excluded.status_line,
        read_only = 0,
        issue_id = excluded.issue_id,
        workspace_json = excluded.workspace_json,
        updated_at = excluded.updated_at
    `),
    stmtSelectActorById: db.raw.prepare(`
      SELECT id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, description, status_line, issue_id, workspace_json, context_generation, updated_at
      FROM actors WHERE id = ? LIMIT 1
    `),
    stmtSelectAllActors: db.raw.prepare(`
      SELECT id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, description, status_line, issue_id, workspace_json, context_generation, updated_at
      FROM actors ORDER BY updated_at DESC, id ASC
    `),
    stmtSelectActorParent: db.raw.prepare(`
      SELECT parent_id FROM actors WHERE id = ? LIMIT 1
    `),
    stmtSelectActorIdById: db.raw.prepare(`
      SELECT id FROM actors WHERE id = ? LIMIT 1
    `),
    stmtSelectRootActor: db.raw.prepare(`
      SELECT id FROM actors WHERE kind = 'root' ORDER BY updated_at DESC LIMIT 1
    `),
    stmtSelectActorBudgetAndSpent: db.raw.prepare(`
      SELECT budget_cents, spent_cents FROM actors WHERE id = ?
    `),
    stmtSelectActorStatus: db.raw.prepare(`
      SELECT status, kind FROM actors WHERE id = ?
    `),
    stmtSelectActorStatusLine: db.raw.prepare(`
      SELECT status_line FROM actors WHERE id = ?
    `),
    stmtClearActorStatusLine: db.raw.prepare(`
      UPDATE actors SET status_line = NULL, updated_at = ? WHERE id = ?
    `),
    stmtUpdateActorSpendAndStatus: db.raw.prepare(`
      UPDATE actors SET spent_cents = spent_cents + ?, status = ?, updated_at = ? WHERE id = ?
    `),
    stmtUpdateActorSpend: db.raw.prepare(`
      UPDATE actors SET spent_cents = spent_cents + ?, updated_at = ? WHERE id = ?
    `),
    stmtUpdateActorStatus: db.raw.prepare(`
      UPDATE actors SET status = ?, updated_at = ? WHERE id = ?
    `),
    stmtSelectActorSpent: db.raw.prepare(`
      SELECT spent_cents FROM actors WHERE id = ?
    `),
    stmtSelectActorContextGeneration: db.raw.prepare(`
      SELECT context_generation FROM actors WHERE id = ?
    `),
    stmtIncrementActorContextGeneration: db.raw.prepare(`
      UPDATE actors SET context_generation = context_generation + 1, updated_at = ? WHERE id = ?
    `),
    stmtSelectLatestCompactId: db.raw.prepare(`
      SELECT id FROM messages_meta WHERE actor_id = ? AND kind = 'compact' ORDER BY created_at DESC, rowid DESC LIMIT 1
    `),
    stmtSelectMessageOwner: db.raw.prepare(`
      SELECT actor_id FROM messages_meta WHERE id = ?
    `),
    stmtSelectMessageKeepHygiene: db.raw.prepare(`
      SELECT kind, meta FROM messages_meta WHERE id = ? LIMIT 1
    `),
    stmtInsertMessage: db.raw.prepare(`
      INSERT INTO messages_meta
        (id, actor_id, turn_id, role, kind, summary, trace_id, token_count, cost_cents, created_at, meta)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        turn_id = excluded.turn_id,
        role = excluded.role,
        kind = excluded.kind,
        summary = excluded.summary,
        trace_id = excluded.trace_id,
        token_count = excluded.token_count,
        cost_cents = excluded.cost_cents,
        meta = excluded.meta
    `),
    stmtStampUserMessageConsumedAt: db.raw.prepare(`
      UPDATE messages_meta
      SET meta = CASE
        WHEN json_valid(meta) AND json_type(meta) = 'object' THEN
          CASE
            WHEN ?2 IS NOT NULL AND (
              COALESCE(json_type(meta, '$.inboxCreatedAt'), '') NOT IN ('integer', 'real')
              OR json_extract(meta, '$.inboxCreatedAt') <= 0
            )
            THEN json_set(meta, '$.consumedAt', ?1, '$.inboxCreatedAt', ?2)
            ELSE json_set(meta, '$.consumedAt', ?1)
          END
        WHEN ?2 IS NOT NULL THEN json_object('consumedAt', ?1, 'inboxCreatedAt', ?2)
        ELSE json_object('consumedAt', ?1)
      END
      WHERE id = ?3 AND actor_id = ?4 AND role = 'user'
    `),
    stmtInsertViewEntry: db.raw.prepare(`
      INSERT INTO view_entries
        (actor_id, entry_id, entry_kind, position, active, token_count, trace_id, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `),
    stmtDeactivateViewEntry: db.raw.prepare(`
      UPDATE view_entries SET active = 0, updated_at = ? WHERE actor_id = ? AND entry_id = ? AND active = 1
    `),
    stmtSelectActiveTraceIdByEntry: db.raw.prepare(`
      SELECT DISTINCT trace_id FROM view_entries
      WHERE actor_id = ? AND entry_id = ? AND active = 1 AND trace_id IS NOT NULL
    `),
    stmtSelectTraceExists: db.raw.prepare(`
      SELECT id FROM trace_index WHERE id = ?
    `),
    stmtSelectTraceOwnerFromMessages: db.raw.prepare(`
      SELECT actor_id FROM messages_meta WHERE id = ? AND actor_id != ?
      UNION ALL
      SELECT actor_id FROM messages_meta WHERE trace_id IS NOT NULL AND trace_id = ? AND actor_id != ?
      LIMIT 1
    `),
    stmtSelectTraceOwnerFromViews: db.raw.prepare(`
      SELECT actor_id FROM view_entries WHERE entry_id = ? AND actor_id != ?
      UNION ALL
      SELECT actor_id FROM view_entries WHERE trace_id IS NOT NULL AND trace_id = ? AND actor_id != ?
      LIMIT 1
    `),
    stmtSelectTraceOwnedByActor: db.raw.prepare(`
      SELECT 1 AS ok FROM messages_meta WHERE actor_id = ? AND (id = ? OR (trace_id IS NOT NULL AND trace_id = ?))
      UNION ALL
      SELECT 1 AS ok FROM view_entries WHERE actor_id = ? AND (entry_id = ? OR (trace_id IS NOT NULL AND trace_id = ?))
      LIMIT 1
    `),
    stmtUpsertTrace: db.raw.prepare(`
      INSERT INTO trace_index (id, sha256, bytes, compressed_bytes, codec, created_at, expires_at, pinned)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        sha256 = excluded.sha256,
        bytes = excluded.bytes,
        compressed_bytes = excluded.compressed_bytes,
        codec = excluded.codec,
        expires_at = excluded.expires_at,
        pinned = excluded.pinned
    `),
    stmtPinTrace: db.raw.prepare(`
      UPDATE trace_index SET pinned = 1 WHERE id = ?
    `),
    stmtUnpinTraceIfUnreferenced: db.raw.prepare(`
      UPDATE trace_index
      SET pinned = 0,
          expires_at = COALESCE(expires_at, created_at + ?)
      WHERE id = ?
        AND pinned = 1
        AND NOT EXISTS (
          SELECT 1 FROM view_entries WHERE active = 1 AND trace_id IS NOT NULL AND trace_id = ?
        )
        AND NOT EXISTS (
          SELECT 1 FROM view_entries WHERE active = 1 AND entry_id = ?
        )
        AND NOT EXISTS (
          SELECT 1 FROM messages_meta m
          WHERE m.id = trace_index.id
            AND m.kind = 'note'
            AND json_valid(m.meta) = 1
            AND json_extract(m.meta, '$.systemPin') = 1
        )
        AND NOT EXISTS (
          SELECT 1 FROM messages_meta m
          WHERE m.trace_id = trace_index.id
            AND m.trace_id IS NOT NULL
            AND m.kind = 'note'
            AND json_valid(m.meta) = 1
            AND json_extract(m.meta, '$.systemPin') = 1
        )
    `),
    stmtSelectInboxByDedupKey: db.raw.prepare(SELECT_INBOX_BY_DEDUP_KEY),
    stmtSelectUserMutation: db.raw.prepare(`
      SELECT seq, target_actor_id, kind, ref_id, payload FROM inbox
      WHERE sender_id = 'user' AND dedup_key = ? ORDER BY seq LIMIT 1
    `),
    stmtSelectIssueReplyByMutation: db.raw.prepare(`
      SELECT seq, target_actor_id FROM inbox
      WHERE ref_id = ? AND sender_id = ? AND kind = 'issue_say' AND json_valid(payload)
        AND trim(json_extract(payload, '$.clientMutationId')) = ?
        AND (COALESCE(json_extract(payload, '$.cc'), 0) IN (1,'1')) = ?
      ORDER BY seq LIMIT 1
    `),
    stmtSelectInboxSyncSeq: db.raw.prepare(`
      SELECT COALESCE(MAX(seq), 0) AS seq FROM sync_actions WHERE entity_type = 'inbox' AND entity_id = ? AND op = 'upsert'
    `),
    stmtSelectInboxTimestampsForTarget: db.raw.prepare(`
      SELECT sender_id, kind, ref_id, created_at, deliver_at, drained_at FROM inbox WHERE seq = ? AND target_actor_id = ? LIMIT 1
    `),
    stmtSelectInboxTargetAndCreatedBySeq: db.raw.prepare(`
      SELECT target_actor_id, sender_id, kind, ref_id, created_at, deliver_at FROM inbox WHERE seq = ? LIMIT 1
    `),
    stmtInsertInbox: db.raw.prepare(`
      INSERT INTO inbox
        (target_actor_id, sender_id, kind, ref_id, payload, read_urgency, deliver_at, dedup_key, drained_at, console_seen_at, delivered_at, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `),
    stmtDrainInbox: db.raw.prepare(`
      UPDATE inbox SET drained_at = ? WHERE seq = ? AND drained_at IS NULL
    `),
    stmtDrainInboxForTarget: db.raw.prepare(`
      UPDATE inbox SET drained_at = ? WHERE seq = ? AND target_actor_id = ? AND drained_at IS NULL AND ${inboxDueSql()}
    `),
    stmtDrainInboxScoped: db.raw.prepare(`
      UPDATE inbox SET drained_at = ?
      WHERE seq = ? AND drained_at IS NULL
        AND (target_actor_id = ? OR (sender_id = ? AND deliver_at IS NOT NULL AND deliver_at > ?))
    `),
    stmtMarkInboxSeen: db.raw.prepare(`
      UPDATE inbox
      SET console_seen_at = ?
      WHERE seq = ?
        AND (deliver_at <= created_at OR deliver_at <= ?)
        AND (console_seen_at IS NULL OR (deliver_at > created_at AND console_seen_at < deliver_at))
    `),
    stmtMarkIssueUserInboxSeenUpTo: db.raw.prepare(`
      UPDATE inbox
      SET console_seen_at = ?
      WHERE target_actor_id = 'user'
        AND ref_id = ?
        AND seq <= ?
        AND (deliver_at <= created_at OR deliver_at <= ?)
        AND (console_seen_at IS NULL OR (deliver_at > created_at AND console_seen_at < deliver_at))
        AND (
          deliver_at <= created_at
          OR seq = ?
          OR EXISTS (
            SELECT 1 FROM inbox cur
            WHERE cur.seq = ?
              AND MAX(cur.created_at, cur.deliver_at) >= inbox.deliver_at
          )
        )
    `),
    stmtInsertIssue: db.raw.prepare(`
      INSERT INTO issues
        (id, num, title, body, status, priority, assignee_id, parent_id, created_by, participants, defer_until, created_at, updated_at, meta, owner_signal, notify_at, owner_exposed_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `),
    stmtSelectIssue: db.raw.prepare(`
      SELECT id, num, title, body, status, priority, assignee_id, lead_actor_id, lead_epoch, parent_id, created_by, participants, defer_until, created_at, updated_at, meta, owner_signal, notify_at, owner_exposed_at
      FROM issues WHERE id = ?
    `),
    stmtSelectIssueIdExists: db.raw.prepare(`
      SELECT id FROM issues WHERE id = ? LIMIT 1
    `),
    stmtUpdateIssue: db.raw.prepare(`
      UPDATE issues
      SET title = ?, body = ?, status = ?, priority = ?, assignee_id = ?, parent_id = ?, participants = ?, defer_until = ?, updated_at = ?, meta = ?, owner_signal = ?, notify_at = ?, owner_exposed_at = ?
      WHERE id = ?
    `),
    stmtTouchIssueSignal: db.raw.prepare(`
      UPDATE issues SET updated_at = ?, owner_signal = ?, notify_at = ? WHERE id = ?
    `),
    stmtSetIssueLead: db.raw.prepare(`
      UPDATE issues SET lead_actor_id = ?, lead_epoch = lead_epoch + 1, updated_at = ? WHERE id = ?
    `),
    stmtLatchIssueOwnerExposed: db.raw.prepare(`
      UPDATE issues SET owner_exposed_at = COALESCE(owner_exposed_at, ?) WHERE id = ?
    `),
    stmtSelectOwnerIssueState: db.raw.prepare(`
      SELECT issue_id, last_read_seq, last_read_at, manual_unread, tab_seen_json, updated_at, starred
      FROM owner_issue_state
      WHERE issue_id = ? LIMIT 1
    `),
    stmtUpsertOwnerIssueState: db.raw.prepare(`
      INSERT INTO owner_issue_state
        (issue_id, last_read_seq, last_read_at, manual_unread, tab_seen_json, updated_at, starred)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(issue_id) DO UPDATE SET
        last_read_seq = MAX(
          CASE
            WHEN owner_issue_state.last_read_seq >= 2000000000 THEN 0
            WHEN owner_issue_state.last_read_seq >= 1000000000 THEN owner_issue_state.last_read_seq - 1000000000
            ELSE owner_issue_state.last_read_seq
          END,
          excluded.last_read_seq
        ),
        last_read_at = MAX(owner_issue_state.last_read_at, excluded.last_read_at),
        manual_unread = excluded.manual_unread,
        tab_seen_json = excluded.tab_seen_json,
        updated_at = excluded.updated_at,
        starred = excluded.starred
    `),
    stmtAddIssueDep: db.raw.prepare(`
      INSERT OR IGNORE INTO issue_deps (issue_id, blocked_by_id, created_at) VALUES (?, ?, ?)
    `),
    stmtRemoveIssueDep: db.raw.prepare(`
      DELETE FROM issue_deps WHERE issue_id = ? AND blocked_by_id = ?
    `),
    stmtSelectBatchIdem: db.raw.prepare(`
      SELECT actor_id, response_json FROM boundary_batches WHERE idempotency_key = ?
    `),
    stmtInsertBatchIdem: db.raw.prepare(`
      INSERT INTO boundary_batches (idempotency_key, actor_id, response_json, committed_at)
      VALUES (?, ?, ?, ?)
    `),
    stmtLatestActorSyncSeq: db.raw.prepare(`
      SELECT COALESCE(MAX(seq), 0) AS seq FROM sync_actions WHERE entity_type IN ('actor', 'view_entry') AND entity_id = ?
    `),
    stmtDependentIssues: db.raw.prepare(`
      SELECT i.id, i.title, i.status, i.assignee_id, i.created_by, i.participants
      FROM issue_deps d
      JOIN issues i ON i.id = d.issue_id
      WHERE d.blocked_by_id = ? AND i.status NOT IN ('done', 'cancelled')
    `),
    stmtCountOpenBlockers: db.raw.prepare(`
      SELECT COUNT(*) AS c
      FROM issue_deps d
      JOIN issues b ON b.id = d.blocked_by_id
      WHERE d.issue_id = ? AND b.status NOT IN ('done', 'cancelled')
    `),
    stmtBlockersMeta: db.raw.prepare(`
      SELECT b.id, b.status, b.meta
      FROM issue_deps d
      JOIN issues b ON b.id = d.blocked_by_id
      WHERE d.issue_id = ?
    `),
    stmtCountOpenChildren: db.raw.prepare(`
      SELECT COUNT(*) AS c FROM issues WHERE parent_id = ? AND status NOT IN ('done', 'cancelled')
    `),
    stmtSelectChildren: db.raw.prepare(`
      SELECT id, title, status, meta FROM issues WHERE parent_id = ?
    `),
    stmtMaxIssueNum: db.raw.prepare(`
      SELECT MAX(COALESCE(MAX(num), 0), COALESCE(
        (SELECT CAST(val AS INTEGER) FROM kernel_meta WHERE key='deleted_issue_max'), 0)) AS max_num FROM issues
    `),
    stmtMaxViewPosition: db.raw.prepare(`
      SELECT COALESCE(MAX(position), 0) AS max_pos FROM view_entries WHERE actor_id = ?
    `),
    stmtMaxViewPositionNullable: db.raw.prepare(`
      SELECT MAX(position) AS max_pos FROM view_entries WHERE actor_id = ?
    `),
    stmtMaxActiveViewPosition: db.raw.prepare(`
      SELECT COALESCE(MAX(position), 0) AS max_pos FROM view_entries WHERE actor_id = ? AND active = 1
    `),
    stmtSelectActiveTraceIdsByActor: db.raw.prepare(`
      SELECT DISTINCT trace_id FROM view_entries
      WHERE actor_id = ? AND active = 1 AND trace_id IS NOT NULL
    `),
    stmtDeactivateAllViewEntriesByActor: db.raw.prepare(`
      UPDATE view_entries SET active = 0, updated_at = ? WHERE actor_id = ? AND active = 1
    `),
    stmtSelectActiveViewEntriesUpTo: db.raw.prepare(`
      SELECT id, entry_id, entry_kind, trace_id FROM view_entries
      WHERE actor_id = ? AND active = 1 AND position <= ?
      ORDER BY position ASC, id ASC
    `),
    stmtSelectActiveViewEntryIdsAfter: db.raw.prepare(`
      SELECT DISTINCT entry_id FROM view_entries
      WHERE actor_id = ? AND active = 1 AND position > ?
    `),
    stmtSelectViewEntryExists: db.raw.prepare(`
      SELECT 1 AS found FROM view_entries
      WHERE actor_id = ? AND entry_id = ? LIMIT 1
    `),
    stmtSelectUndrainedInboxBySeq: db.raw.prepare(`
      SELECT seq, target_actor_id, sender_id, kind, ref_id, payload, created_at FROM inbox
      WHERE target_actor_id = ? AND seq = ? AND drained_at IS NULL LIMIT 1
    `),
    stmtSelectKeepInboxBySeq: db.raw.prepare(`
      SELECT i.seq, i.sender_id, i.kind, i.ref_id, i.payload, i.created_at, i.deliver_at,
             m.id AS message_id, m.token_count, m.trace_id
      FROM inbox i LEFT JOIN messages_meta m ON m.id = 'inbox:' || i.target_actor_id || ':' || i.seq
      WHERE i.target_actor_id = ? AND i.seq = ? LIMIT 1
    `),
    stmtDeactivateViewEntriesUpTo: db.raw.prepare(`
      UPDATE view_entries SET active = 0, updated_at = ? WHERE actor_id = ? AND active = 1 AND position <= ?
    `),
    stmtDeactivateViewEntryByRowId: db.raw.prepare(`
      UPDATE view_entries SET active = 0, updated_at = ? WHERE id = ? AND active = 1
    `),
    stmtCountActiveViewEntriesAfter: db.raw.prepare(`
      SELECT COUNT(*) AS cnt FROM view_entries WHERE actor_id = ? AND active = 1 AND position > ?
    `),
    stmtShiftViewEntriesAfter: db.raw.prepare(`
      UPDATE view_entries SET position = position + ?, updated_at = ? WHERE actor_id = ? AND position > ?
    `),
  };
}
