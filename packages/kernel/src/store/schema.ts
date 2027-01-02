import type { DatabaseSync, StatementSync } from 'node:sqlite';
import {
  FEED_HIST_CONTENT_WHERE,
  FEED_HIST_KIND_SQL,
  FEED_INBOX_CONTENT_WHERE,
  CONSOLE_CONSUMED_WHERE,
  HANDLED_INBOX_WHERE,
  HANDLED_ISSUE_WHERE,
  UNREAD_INBOX_CONTENT_WHERE,
  INBOX_FTS_TAIL_WHERE,
  MESSAGES_META_FTS_CONTENT_MAX_CHARS,
  MESSAGES_META_FTS_SUMMARY_MAX_CHARS,
  MESSAGES_META_FTS_TAIL_WHERE,
  MESSAGE_SPEND_SQL,
  WORKSPACE_BUDGET_RESERVATIONS_DDL,
  inboxClaimPrioritySql,
  ownerInboxSqlPredicate,
  SQL_TRIM_CHARS,
  USER_OUTBOUND_REPLY_CONTENT_WHERE,
} from '../../../store/src/index.ts';

export const SCHEMA_VERSION = 6;

// Immediate user messages have no actor to wake. Keep overdue timers and
// periodic rearming even if an earlier firing already stamped delivered_at.
export const TIMER_INBOX_WHERE = `drained_at IS NULL AND (
  target_actor_id != 'user'
  OR (delivered_at IS NULL AND deliver_at > created_at)
  OR CASE WHEN json_valid(payload) THEN
    (json_extract(payload, '$._schedule.kind') = 'periodic' AND COALESCE(json_extract(payload, '$._schedule.rearmed'), 0) != 1)
    OR (delivered_at IS NULL AND json_extract(payload, '$._schedule.kind') = 'conditional')
  END
)`;

// Inbox is also the durable chat log. Keep retained history out of the
// expiration index. Open requests are checked separately at deletion time.
export const PRUNABLE_INBOX_WHERE = `
  kind NOT IN ('issue_say', 'issue.approved', 'issue.rejected', 'issue.closed')
  AND NOT ${ownerInboxSqlPredicate()}
  AND (target_actor_id != 'user' OR (
    console_seen_at IS NOT NULL AND (console_seen_at >= deliver_at OR drained_at < deliver_at)
    AND NOT ${USER_OUTBOUND_REPLY_CONTENT_WHERE}
  ))
`;

export const TERMINAL_ACTOR_STATUSES = ['exited', 'closed', 'killed'] as const;
export type TerminalActorStatus = (typeof TERMINAL_ACTOR_STATUSES)[number];
export const TERMINAL_ACTOR_STATUS_SET: ReadonlySet<string> = new Set<string>(
  TERMINAL_ACTOR_STATUSES,
);

export const CANONICAL_ACTOR_STATUSES = [
  'idle',
  'running',
  'held',
  'waiting',
  ...TERMINAL_ACTOR_STATUSES,
] as const;
export type ActorStatus = (typeof CANONICAL_ACTOR_STATUSES)[number];
export const CANONICAL_ACTOR_STATUS_SET: ReadonlySet<string> = new Set<string>(
  CANONICAL_ACTOR_STATUSES,
);

export function isCanonicalActorStatus(status: unknown): status is ActorStatus {
  return typeof status === 'string' && CANONICAL_ACTOR_STATUS_SET.has(status);
}

export function isTerminalActorStatus(
  status: string | null | undefined,
): status is TerminalActorStatus {
  return typeof status === 'string' && TERMINAL_ACTOR_STATUS_SET.has(status);
}

export const NON_NOTIFIABLE_ACTOR_STATUS_SET: ReadonlySet<string> = new Set<string>([
  'held',
  ...TERMINAL_ACTOR_STATUSES,
]);

export const ACTOR_HOLD_REASONS = ['user', 'circuit_breaker', 'recovery_gate'] as const;
export type ActorHoldReason = (typeof ACTOR_HOLD_REASONS)[number];
export const ACTOR_HOLD_REASON_SET: ReadonlySet<string> = new Set<string>(ACTOR_HOLD_REASONS);

export function normalizeActorHoldReason(raw: unknown): ActorHoldReason | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return ACTOR_HOLD_REASON_SET.has(trimmed) ? (trimmed as ActorHoldReason) : null;
}

export const RUNNER_FAILURE_STATUS_LINE_RE =
  /^\s*\[(?:node_placement|circuit_open|model_404|fatal_4xx|turn_failed(?:_exhausted)?|cooldown|at_capacity|retrying)\b/i;

export function stripStaleFaultStatusLine(statusLine: string | null | undefined): string | null {
  if (typeof statusLine !== 'string') return null;
  const trimmed = statusLine.trim();
  if (!trimmed) return null;
  return RUNNER_FAILURE_STATUS_LINE_RE.test(trimmed) ? null : statusLine;
}

export const CANONICAL_READ_URGENCIES = ['interrupt', 'now', 'normal', 'soon', 'next'] as const;
export type CanonicalReadUrgency = (typeof CANONICAL_READ_URGENCIES)[number];
export const CANONICAL_READ_URGENCY_SET: ReadonlySet<string> = new Set<string>(
  CANONICAL_READ_URGENCIES,
);

export function normalizeReadUrgency(raw: unknown): CanonicalReadUrgency {
  if (raw === undefined || raw === null || raw === '') return 'normal';
  if (typeof raw !== 'string') {
    const err = new Error(`Invalid read_urgency: expected string, got ${typeof raw}`) as Error & {
      code?: string;
    };
    err.code = 'INVALID_ARGUMENT';
    throw err;
  }
  const norm = raw.trim().toLowerCase();
  if (!norm) return 'normal';
  if (CANONICAL_READ_URGENCY_SET.has(norm)) {
    return norm as CanonicalReadUrgency;
  }
  const err = new Error(
    `Invalid read_urgency "${raw}": expected one of ${CANONICAL_READ_URGENCIES.join(', ')}`,
  ) as Error & { code?: string; data?: unknown };
  err.code = 'INVALID_ARGUMENT';
  err.data = { readUrgency: raw, allowed: [...CANONICAL_READ_URGENCIES] };
  throw err;
}

export function extractInboxPayloadText(payload: unknown): string {
  if (typeof payload === 'string') return payload;
  if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
    const obj = payload as Record<string, unknown>;
    for (const key of ['body', 'text', 'goal', 'message'] as const) {
      if (typeof obj[key] === 'string' && (obj[key] as string).length > 0) {
        return obj[key] as string;
      }
    }
    for (const key of ['body', 'text', 'goal', 'message'] as const) {
      if (typeof obj[key] === 'string') {
        return obj[key] as string;
      }
    }
  }
  return '';
}

export const MESSAGES_META_FTS_MAX_CHARS = MESSAGES_META_FTS_SUMMARY_MAX_CHARS;
export {
  INBOX_FTS_EXCLUDED_KINDS,
  INBOX_FTS_MAX_CHARS,
  MESSAGES_META_FTS_CONTENT_MAX_CHARS,
  MESSAGES_META_FTS_SUMMARY_MAX_CHARS,
  MESSAGES_META_FTS_TAIL_WHERE,
} from '../../../store/src/index.ts';

export const MESSAGES_META_FTS_EXCLUDED_KINDS = [
  'tool',
  'tool_result',
  'tool_call',
  'tool_output',
  'command',
  'note-files',
] as const;

export const FTS5_LEXICAL_V2_DDL = /* sql */ `
-- CJK-spaced lexical FTS5 v2 indexes:
-- Contentless with delete support (content='', contentless_delete=1).
-- Single-writer Kernel updates via search-index-writer.ts inside the same write tx;
-- pure-SQL AFTER DELETE triggers keep GC & raw deletes automatically synchronized
-- with ZERO JS UDFs inside SQLite triggers.

CREATE VIRTUAL TABLE IF NOT EXISTS issues_fts_v2 USING fts5(
  id,
  title,
  body,
  content='',
  contentless_delete=1,
  tokenize='porter unicode61'
);

CREATE TRIGGER IF NOT EXISTS trg_issues_fts_v2_ad AFTER DELETE ON issues BEGIN
  DELETE FROM issues_fts_v2 WHERE rowid = old.rowid;
END;

CREATE VIRTUAL TABLE IF NOT EXISTS inbox_fts_v2 USING fts5(
  sender_id,
  target_actor_id,
  ref_id,
  kind,
  text,
  content='',
  contentless_delete=1,
  tokenize='porter unicode61'
);

CREATE TRIGGER IF NOT EXISTS trg_inbox_fts_v2_ad AFTER DELETE ON inbox BEGIN
  DELETE FROM inbox_fts_v2 WHERE rowid = old.rowid;
END;

CREATE VIRTUAL TABLE IF NOT EXISTS messages_meta_fts_v2 USING fts5(
  id,
  kind,
  actor_id,
  text,
  content='',
  contentless_delete=1,
  tokenize='porter unicode61'
);

CREATE TRIGGER IF NOT EXISTS trg_messages_meta_fts_v2_ad AFTER DELETE ON messages_meta BEGIN
  DELETE FROM messages_meta_fts_v2 WHERE rowid = old.rowid;
END;

-- Deliverables FTS5 v3 index (contentless + path-deduped):
-- Contentless (content='', contentless_delete=1) bounded 32 KiB body index on canonical file_path rowid
-- with porter stemming + CJK spacing (zero _content shadow-table bloat, zero 2.86x duplicate body postings).
CREATE VIRTUAL TABLE IF NOT EXISTS deliverables_fts_v3 USING fts5(
  title,
  ref_or_path,
  issue_id,
  body,
  content='',
  contentless_delete=1,
  tokenize='porter unicode61'
);

CREATE TRIGGER IF NOT EXISTS trg_deliverables_fts_v3_ad AFTER DELETE ON deliverables BEGIN
  DELETE FROM deliverables_fts_v3 WHERE rowid = old.rowid;
END;
`;

/**
 * Core columns of the `issues` table (strictly excluding legacy `sources`).
 * Plus lightweight `meta` JSON for non-indexed display metadata.
 */
export const ISSUE_CORE_COLUMNS = [
  'id',
  'num',
  'title',
  'body',
  'status',
  'priority',
  'assignee_id',
  'parent_id',
  'created_by',
  'participants',
  'defer_until',
  'created_at',
  'updated_at',
] as const;

export const SEARCH_GRAPH_DDL = /* sql */ `
-- Deterministic valid-time entity association graph.
-- Pure additive CREATE TABLE/TRIGGER IF NOT EXISTS with NO PRAGMA user_version bump
-- (100% LKG rollback compatible; zero JS UDFs inside SQLite triggers).

CREATE TABLE IF NOT EXISTS search_edges (
  src_kind TEXT NOT NULL,
  src_id TEXT NOT NULL,
  dst_kind TEXT NOT NULL,
  dst_id TEXT NOT NULL,
  edge_type TEXT NOT NULL,
  weight REAL NOT NULL DEFAULT 1.0,
  valid_at INTEGER NOT NULL DEFAULT 0,
  invalid_at INTEGER,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (src_kind, src_id, dst_kind, dst_id, edge_type)
) STRICT, WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS idx_search_edges_dst
  ON search_edges(dst_kind, dst_id, edge_type);

CREATE TABLE IF NOT EXISTS search_temporal (
  entity_kind TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  valid_at INTEGER NOT NULL,
  invalid_at INTEGER,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (entity_kind, entity_id)
) STRICT, WITHOUT ROWID;

CREATE TRIGGER IF NOT EXISTS trg_issues_search_graph_ad AFTER DELETE ON issues BEGIN
  DELETE FROM search_edges
  WHERE (src_kind = 'issue' AND src_id = old.id)
     OR (dst_kind = 'issue' AND dst_id = old.id);
  DELETE FROM search_temporal WHERE entity_kind = 'issue' AND entity_id = old.id;
END;

CREATE TRIGGER IF NOT EXISTS trg_issues_search_graph_au
AFTER UPDATE OF title, body, status, parent_id, meta ON issues
WHEN old.title IS NOT new.title
  OR old.body IS NOT new.body
  OR old.status IS NOT new.status
  OR old.parent_id IS NOT new.parent_id
  OR old.meta IS NOT new.meta
BEGIN
  DELETE FROM search_temporal WHERE entity_kind = 'issue' AND entity_id = new.id;
END;

CREATE TRIGGER IF NOT EXISTS trg_issue_deps_search_graph_ai AFTER INSERT ON issue_deps BEGIN
  INSERT INTO search_edges (
    src_kind, src_id, dst_kind, dst_id, edge_type, weight, valid_at, invalid_at, updated_at
  )
  VALUES ('issue', new.issue_id, 'issue', new.blocked_by_id, 'blocked_by', 1.2, new.created_at, NULL, new.created_at)
  ON CONFLICT(src_kind, src_id, dst_kind, dst_id, edge_type)
  DO UPDATE SET
    weight = excluded.weight,
    valid_at = excluded.valid_at,
    invalid_at = NULL,
    updated_at = excluded.updated_at;
END;

CREATE TRIGGER IF NOT EXISTS trg_issue_deps_search_graph_ad AFTER DELETE ON issue_deps BEGIN
  DELETE FROM search_edges
  WHERE src_kind = 'issue' AND src_id = old.issue_id
    AND dst_kind = 'issue' AND dst_id = old.blocked_by_id
    AND edge_type = 'blocked_by';
END;

CREATE TRIGGER IF NOT EXISTS trg_messages_meta_search_graph_ad AFTER DELETE ON messages_meta BEGIN
  DELETE FROM search_edges
  WHERE (src_kind = 'note' AND src_id = old.id)
     OR (dst_kind = 'note' AND dst_id = old.id);
  DELETE FROM search_temporal WHERE entity_kind IN ('note', 'message') AND entity_id = old.id;
END;

CREATE TRIGGER IF NOT EXISTS trg_messages_meta_note_search_graph_au
AFTER UPDATE OF summary, meta ON messages_meta
WHEN new.kind = 'note'
  AND (old.summary IS NOT new.summary OR old.meta IS NOT new.meta)
BEGIN
  DELETE FROM search_temporal WHERE entity_kind = 'note' AND entity_id = new.id;
END;

CREATE TRIGGER IF NOT EXISTS trg_deliverables_search_graph_ad AFTER DELETE ON deliverables BEGIN
  DELETE FROM search_edges
  WHERE src_kind = 'deliverable' AND src_id = old.file_path
    AND dst_kind = 'issue' AND dst_id = old.source_id
    AND edge_type = 'deliverable_of'
    AND NOT EXISTS (
      SELECT 1 FROM deliverables d
      WHERE d.file_path = old.file_path AND d.source_id = old.source_id
    );
  DELETE FROM search_edges
  WHERE src_kind = 'deliverable' AND src_id = old.file_path
    AND NOT EXISTS (SELECT 1 FROM deliverables d WHERE d.file_path = old.file_path);
  DELETE FROM search_temporal
  WHERE entity_kind = 'deliverable' AND entity_id = old.file_path
    AND NOT EXISTS (SELECT 1 FROM deliverables d WHERE d.file_path = old.file_path);
END;

CREATE TRIGGER IF NOT EXISTS trg_inbox_search_graph_ad AFTER DELETE ON inbox BEGIN
  DELETE FROM search_edges
  WHERE (src_kind = 'inbox' AND src_id = 'inbox:' || old.seq)
     OR (dst_kind = 'inbox' AND dst_id = 'inbox:' || old.seq);
  DELETE FROM search_temporal WHERE entity_kind = 'inbox' AND entity_id = 'inbox:' || old.seq;
END;
`;

export const CONTEXT_EMBEDDINGS_DDL = /* sql */ `
-- Lightweight 384d Int8 dense vector cache (optional enhancement).
-- Pure additive CREATE TABLE IF NOT EXISTS with NO PRAGMA user_version bump
-- (100% LKG rollback compatible; local A4 BM25F+graph works identically when empty).
CREATE TABLE IF NOT EXISTS context_embeddings (
  doc_id TEXT PRIMARY KEY,
  model TEXT NOT NULL,
  dims INTEGER NOT NULL,
  content_hash TEXT NOT NULL,
  vec_int8_blob BLOB NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS idx_context_embeddings_model_updated
  ON context_embeddings(model, dims, updated_at DESC);

CREATE TRIGGER IF NOT EXISTS trg_issues_context_embeddings_ad AFTER DELETE ON issues BEGIN
  DELETE FROM context_embeddings WHERE doc_id = 'issue:' || old.id;
END;

CREATE TRIGGER IF NOT EXISTS trg_messages_meta_context_embeddings_ad AFTER DELETE ON messages_meta BEGIN
  DELETE FROM context_embeddings WHERE doc_id IN ('note:' || old.id, 'message:' || old.id);
END;

CREATE TRIGGER IF NOT EXISTS trg_inbox_context_embeddings_ad AFTER DELETE ON inbox BEGIN
  DELETE FROM context_embeddings WHERE doc_id = 'inbox:' || old.seq;
END;

CREATE TRIGGER IF NOT EXISTS trg_deliverables_context_embeddings_ad AFTER DELETE ON deliverables BEGIN
  DELETE FROM context_embeddings
  WHERE doc_id = 'deliverable:' || old.file_path
    AND NOT EXISTS (SELECT 1 FROM deliverables d WHERE d.file_path = old.file_path);
END;
`;

export const RELEASE_TURN_OUTCOMES_DDL = /* sql */ `
CREATE TABLE IF NOT EXISTS release_turn_outcomes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  release_sha TEXT NOT NULL,
  turn_id TEXT,
  actor_id TEXT NOT NULL,
  actor_kind TEXT NOT NULL,
  outcome_class TEXT NOT NULL CHECK(outcome_class IN ('ok', 'local_fault', 'upstream_fault', 'user_abort')),
  failure_kind TEXT,
  is_handshake INTEGER NOT NULL DEFAULT 0,
  steps_completed INTEGER NOT NULL DEFAULT 0,
  tool_calls_count INTEGER NOT NULL DEFAULT 0,
  stream_events_count INTEGER NOT NULL DEFAULT 0,
  reply_excerpt TEXT,
  started_at INTEGER NOT NULL,
  settled_at INTEGER NOT NULL
) STRICT;

-- Old databases can already contain duplicates. Index lookups without rewriting history.
CREATE INDEX IF NOT EXISTS idx_release_turn_outcomes_actor_turn
  ON release_turn_outcomes(actor_id, turn_id) WHERE turn_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_release_turn_outcomes_sha_settled
  ON release_turn_outcomes(release_sha, settled_at DESC);

CREATE INDEX IF NOT EXISTS idx_release_turn_outcomes_settled
  ON release_turn_outcomes(settled_at);
`;

const TURN_ATTEMPTS_DDL = /* sql */ `
-- Durable TurnAttempt & immutable claimed inbox batch ownership:
-- Canonical STRICT WITHOUT ROWID composite-PK/FK schema for durable turn ownership.
-- turn_attempt_inbox is the SINGLE authoritative membership & per-seq disposition table.
CREATE TABLE IF NOT EXISTS turn_attempts (
  attempt_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  turn_id TEXT NOT NULL,
  lease_epoch INTEGER NOT NULL,
  attempt_num INTEGER NOT NULL DEFAULT 1,
  max_attempts INTEGER NOT NULL DEFAULT 3,
  status TEXT NOT NULL DEFAULT 'running'
    CHECK(status IN ('running', 'completed', 'failed', 'interrupted', 'exhausted', 'superseded', 'released')),
  owner_conn_id TEXT,
  had_progress INTEGER NOT NULL DEFAULT 0,
  steps_completed INTEGER NOT NULL DEFAULT 0,
  failure_reason TEXT,
  error_signature TEXT,
  consecutive_same_error INTEGER NOT NULL DEFAULT 0,
  recovery_source TEXT,
  release_sha TEXT,
  host_scope_json TEXT,
  remote_node_id TEXT,
  remote_receipt_epoch INTEGER,
  started_at INTEGER NOT NULL,
  settled_at INTEGER,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (actor_id, attempt_id)
) STRICT, WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS idx_turn_attempts_epoch
  ON turn_attempts(lease_epoch DESC, actor_id);
CREATE INDEX IF NOT EXISTS idx_turn_attempts_actor_lease
  ON turn_attempts(actor_id, lease_epoch DESC, updated_at DESC, attempt_id DESC);

CREATE TABLE IF NOT EXISTS turn_attempt_inbox (
  attempt_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  inbox_seq INTEGER NOT NULL,
  attempt_num INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'running'
    CHECK(status IN ('running', 'completed', 'failed', 'interrupted', 'exhausted', 'superseded', 'released')),
  error_signature TEXT,
  consecutive_same_error INTEGER NOT NULL DEFAULT 0,
  had_progress INTEGER NOT NULL DEFAULT 0,
  failure_reason TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (actor_id, inbox_seq, attempt_id),
  FOREIGN KEY (actor_id, attempt_id) REFERENCES turn_attempts(actor_id, attempt_id) ON DELETE CASCADE
) STRICT, WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS idx_turn_attempt_inbox_actor_attempt
  ON turn_attempt_inbox(actor_id, attempt_id);

CREATE INDEX IF NOT EXISTS idx_turn_attempt_inbox_running
  ON turn_attempt_inbox(status, actor_id, attempt_id)
  WHERE status = 'running';

-- A leased --take hides new mail immediately, but its tool result can be
-- lost on disconnect. Keep these receipts separate from the immutable
-- acquire batch so a crash cannot charge fresh mail a retry.
CREATE TABLE IF NOT EXISTS turn_attempt_takes (
  actor_id TEXT NOT NULL,
  attempt_id TEXT NOT NULL,
  inbox_seq INTEGER NOT NULL REFERENCES inbox(seq) ON DELETE CASCADE,
  PRIMARY KEY (actor_id, attempt_id, inbox_seq),
  FOREIGN KEY (actor_id, attempt_id) REFERENCES turn_attempts(actor_id, attempt_id) ON DELETE CASCADE
) STRICT, WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_turn_attempt_takes_seq ON turn_attempt_takes(inbox_seq);

-- Permanent API usage history, independent of reply delivery and the short-lived
-- provider_spend_accounting replay cache. Row order serializes per-actor rounding.
CREATE TABLE IF NOT EXISTS api_spend (
  accounting_id TEXT PRIMARY KEY,
  actor_id TEXT NOT NULL,
  cost_microcents INTEGER NOT NULL CHECK(cost_microcents >= 0),
  cost_cents INTEGER NOT NULL CHECK(cost_cents >= 0),
  remainder INTEGER NOT NULL CHECK(remainder BETWEEN -500000 AND 499999),
  created_at INTEGER NOT NULL,
  meta TEXT NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS idx_api_spend_actor ON api_spend(actor_id);
-- Monitor pagination needs implicit rowid immediately after created_at.
CREATE INDEX IF NOT EXISTS idx_api_spend_created ON api_spend(created_at);
CREATE INDEX IF NOT EXISTS idx_api_spend_created_cost ON api_spend(created_at, cost_microcents);

-- Exactly-once durable provider spend accounting table:
-- Deduplicates billable provider invocations by stable accounting_id across semantic commits,
-- discarded-stale checkpoints, and accounting-only fallbacks.
CREATE TABLE IF NOT EXISTS provider_spend_accounting (
  accounting_id TEXT PRIMARY KEY,
  actor_id TEXT NOT NULL,
  turn_id TEXT NOT NULL,
  lease_epoch INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('main', 'discarded_stale', 'auto_compact')),
  cost_cents INTEGER NOT NULL CHECK(cost_cents >= 0),
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS idx_provider_spend_accounting_created
  ON provider_spend_accounting(created_at);

-- Project attribution snapshot for workers removed by terminal retention GC.
-- Historical messages/api_spend rows keep their actor_id, so this tombstone
-- lets read-only spend reports resolve the original project after actors DELETE.
CREATE TABLE IF NOT EXISTS actor_spend_tombstones (
  actor_id TEXT PRIMARY KEY,
  project_id TEXT,
  spent_cents INTEGER NOT NULL CHECK(spent_cents >= 0),
  deleted_at INTEGER NOT NULL
) STRICT;
CREATE TRIGGER IF NOT EXISTS actors_capture_spend_tombstone
BEFORE DELETE ON actors
WHEN OLD.kind = 'worker'
BEGIN
  INSERT INTO actor_spend_tombstones(actor_id, project_id, spent_cents, deleted_at)
  VALUES (OLD.id, OLD.project_id, MAX(0, OLD.spent_cents), CAST(strftime('%s','now') AS INTEGER) * 1000)
  ON CONFLICT(actor_id) DO UPDATE SET
    project_id = excluded.project_id,
    spent_cents = excluded.spent_cents,
    deleted_at = excluded.deleted_at;
END;
`;

// Canonical indexes are part of the bootstrap schema. They used to be added
// by a pre-release upgrade pass, which made a cold database depend on legacy
// migration code before reaching the current schema.
const CANONICAL_ADDITIVE_INDEXES_DDL = /* sql */ `
CREATE UNIQUE INDEX IF NOT EXISTS idx_one_running_attempt_per_actor
  ON turn_attempts(actor_id) WHERE status = 'running';
CREATE UNIQUE INDEX IF NOT EXISTS idx_worktree_leases_active_path
  ON worktree_leases(worktree_path)
  WHERE status IN ('active', 'waiting_node');
CREATE INDEX IF NOT EXISTS idx_actors_issue ON actors(issue_id, status);
CREATE INDEX IF NOT EXISTS idx_issues_owner_signal ON issues(owner_signal, updated_at DESC)
  WHERE owner_signal IS NOT NULL AND status NOT IN ('done', 'cancelled');
CREATE INDEX IF NOT EXISTS idx_deliverables_human_exposed
  ON deliverables(human_exposed_at DESC) WHERE human_exposed_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_deliverables_active_group
  ON deliverables(at DESC, source_kind, source_id, file_path)
  WHERE removed_from_source = 0;
CREATE INDEX IF NOT EXISTS idx_deliverables_unindexed_body
  ON deliverables(file_path) WHERE content_mtime IS NULL;
CREATE INDEX IF NOT EXISTS idx_deliverables_content_mtime
  ON deliverables(content_mtime) WHERE content_mtime IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_inbox_console_consumed
  ON inbox(deliver_at, seq) WHERE ${CONSOLE_CONSUMED_WHERE};
CREATE INDEX IF NOT EXISTS idx_inbox_unseen_ref
  ON inbox(ref_id, deliver_at, created_at, kind)
  WHERE target_actor_id = 'user' AND console_seen_at IS NULL AND ${UNREAD_INBOX_CONTENT_WHERE};
CREATE INDEX IF NOT EXISTS idx_inbox_delayed_user
  ON inbox(target_actor_id, ref_id, deliver_at)
  WHERE target_actor_id = 'user' AND deliver_at > created_at
    AND (console_seen_at IS NULL OR console_seen_at < deliver_at);
CREATE INDEX IF NOT EXISTS idx_inbox_actor_due
  ON inbox(deliver_at, target_actor_id)
  WHERE drained_at IS NULL AND target_actor_id != 'user';
CREATE INDEX IF NOT EXISTS idx_inbox_timer
  ON inbox(deliver_at, seq) WHERE ${TIMER_INBOX_WHERE};
CREATE INDEX IF NOT EXISTS idx_inbox_feed
  ON inbox(seq) WHERE ${FEED_INBOX_CONTENT_WHERE};
CREATE INDEX IF NOT EXISTS idx_inbox_ref_id_feed
  ON inbox(ref_id, seq) WHERE ref_id IS NOT NULL AND ${FEED_INBOX_CONTENT_WHERE};
CREATE INDEX IF NOT EXISTS idx_inbox_ref_id_handled
  ON inbox(ref_id) WHERE ref_id IS NOT NULL AND ${HANDLED_INBOX_WHERE};
CREATE INDEX IF NOT EXISTS idx_inbox_console_unseen
  ON inbox(target_actor_id, console_seen_at, seq);
CREATE INDEX IF NOT EXISTS idx_inbox_sender_due
  ON inbox(sender_id, deliver_at) WHERE drained_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_inbox_drained_at
  ON inbox(drained_at) WHERE drained_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_inbox_gc_due
  ON inbox(drained_at, seq) WHERE drained_at IS NOT NULL AND ${PRUNABLE_INBOX_WHERE};
CREATE INDEX IF NOT EXISTS idx_issues_status_updated ON issues(status, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_messages_actor_turn
  ON messages_meta(actor_id, turn_id) WHERE turn_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_messages_actor_reqs
  ON messages_meta(actor_id)
  WHERE role = 'assistant' AND kind != 'turn_interrupted'
    AND (CASE WHEN COALESCE(json_valid(meta), 0) = 1
      AND (json_extract(meta, '$.turnRetry') IS NOT NULL OR COALESCE(json_type(meta, '$.failed'), '') = 'true')
      THEN 1 ELSE 0 END) = 0;
CREATE INDEX IF NOT EXISTS idx_messages_system_pin
  ON messages_meta(kind, json_extract(meta, '$.systemPin'), created_at DESC)
  WHERE kind = 'note' AND json_extract(meta, '$.systemPin') = 1;
CREATE INDEX IF NOT EXISTS idx_actors_kind_status ON actors(kind, status, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_actors_name ON actors(name, kind, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_issues_defer_until
  ON issues(defer_until) WHERE defer_until IS NOT NULL AND status NOT IN ('done', 'cancelled');
CREATE INDEX IF NOT EXISTS idx_actor_waits_until
  ON actor_waits(status, wait_kind, until_at ASC) WHERE wait_kind = 'until';
CREATE INDEX IF NOT EXISTS idx_turn_attempts_settled_gc
  ON turn_attempts(settled_at, lease_epoch) WHERE status != 'running' AND settled_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_turn_attempts_updated
  ON turn_attempts(updated_at);
CREATE INDEX IF NOT EXISTS idx_issues_handled ON issues(id) WHERE ${HANDLED_ISSUE_WHERE};
CREATE INDEX IF NOT EXISTS idx_issues_owner_exposed ON issues(owner_exposed_at DESC)
  WHERE owner_exposed_at IS NOT NULL;
`;

// The partial running-attempt index is also the live delegate set. Sampling
// its size never needs to scan the retained history or idle actors.
export const RUNNING_DELEGATES_SQL = `
  FROM turn_attempts t INDEXED BY idx_one_running_attempt_per_actor
  CROSS JOIN actors w ON w.id = t.actor_id
  WHERE t.status = 'running' AND w.kind = 'worker' AND w.parent_id =`;

const SOON_BATCHES_DDL = /* sql */ `
CREATE TABLE IF NOT EXISTS soon_batches (
  actor_id TEXT PRIMARY KEY REFERENCES actors(id) ON DELETE CASCADE,
  epoch TEXT NOT NULL,
  head_seq INTEGER NOT NULL,
  first_at INTEGER NOT NULL,
  due_at INTEGER NOT NULL,
  threshold INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS soon_load (
  actor_id TEXT PRIMARY KEY REFERENCES actors(id) ON DELETE CASCADE,
  durations TEXT NOT NULL DEFAULT '[]',
  concurrency TEXT NOT NULL DEFAULT '[]'
) STRICT;

-- One guarded transition per (actor_id, attempt_id), including recovery,
-- cancellation and supersession. The release following a final boundary
-- cannot sample it twice. Keep both arrays bounded independently.
CREATE TRIGGER IF NOT EXISTS sample_soon_load
AFTER UPDATE OF status ON turn_attempts
WHEN OLD.status = 'running' AND NEW.status != 'running'
BEGIN
  INSERT INTO soon_load(actor_id, durations, concurrency)
  SELECT parent.id,
    CASE WHEN NEW.status = 'completed' AND NEW.settled_at >= NEW.started_at
      THEN json_array(NEW.settled_at - NEW.started_at) ELSE '[]' END,
    (SELECT CASE WHEN count(*) = 0 THEN '[]' ELSE json_array(count(*) + 1) END
      ${RUNNING_DELEGATES_SQL} parent.id)
  FROM actors child JOIN actors parent ON parent.id = child.parent_id
  WHERE child.id = NEW.actor_id AND child.kind = 'worker'
  ON CONFLICT(actor_id) DO UPDATE SET
    durations = CASE WHEN excluded.durations = '[]' THEN durations ELSE
      json_remove(json_insert(durations, '$[#]', json_extract(excluded.durations, '$[0]')), '$[#-33]') END,
    concurrency = CASE WHEN excluded.concurrency = '[]' THEN '[]' ELSE
      json_remove(json_insert(concurrency, '$[#]', json_extract(excluded.concurrency, '$[0]')), '$[#-33]') END;
END;
`;

const CANONICAL_WORKSPACE_BUDGET_DDL = /* sql */ `
${WORKSPACE_BUDGET_RESERVATIONS_DDL}
CREATE TRIGGER IF NOT EXISTS release_turn_workspace_budget
AFTER UPDATE OF status ON turn_attempts
WHEN OLD.status = 'running' AND NEW.status != 'running'
BEGIN
  DELETE FROM workspace_budget_reservations
    WHERE actor_id = OLD.actor_id AND lease_epoch = OLD.lease_epoch;
END;
`;

export const VALID_ISSUE_STAGE = `CASE WHEN json_valid(meta) THEN
    CASE json_type(meta,'$.stage')
      WHEN 'text' THEN lower(trim(json_extract(meta,'$.stage'),${SQL_TRIM_CHARS})) <> 'review'
      ELSE COALESCE(json_type(meta,'$.stage'),'null') = 'null'
    END ELSE 1 END`;
export const ISSUE_STAGE_CONSTRAINT = ` CONSTRAINT issue_stage_valid CHECK(${VALID_ISSUE_STAGE})`;

export const ISSUES_DDL = `CREATE TABLE IF NOT EXISTS issues (
  id TEXT PRIMARY KEY,
  num INTEGER NOT NULL UNIQUE,
  title TEXT NOT NULL,
  body TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'todo' CHECK(status IN ('todo', 'doing', 'done', 'cancelled')),
  priority INTEGER NOT NULL DEFAULT 2,
  assignee_id TEXT,
  lead_actor_id TEXT,
  lead_epoch INTEGER NOT NULL DEFAULT 0,
  parent_id TEXT,
  created_by TEXT NOT NULL DEFAULT 'root',
  participants TEXT NOT NULL DEFAULT '[]',
  defer_until INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  meta TEXT NOT NULL DEFAULT '{}'${ISSUE_STAGE_CONSTRAINT},
  owner_signal TEXT,
  notify_at INTEGER NOT NULL DEFAULT 0,
  owner_exposed_at INTEGER
) STRICT;`;

export const KERNEL_META_DDL = /* sql */ `CREATE TABLE IF NOT EXISTS kernel_meta (
  key TEXT PRIMARY KEY,
  val TEXT NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;`;

export const ACTORS_DDL = /* sql */ `CREATE TABLE IF NOT EXISTS actors (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK(kind IN ('root', 'worker')),
  name TEXT NOT NULL,
  parent_id TEXT,
  project_id TEXT,
  status TEXT NOT NULL DEFAULT 'idle' CHECK(status IN ('idle', 'running', 'held', 'waiting', 'exited', 'closed', 'killed')),
  model TEXT,
  work_dir TEXT,
  budget_cents INTEGER NOT NULL DEFAULT -1,
  spent_cents INTEGER NOT NULL DEFAULT 0,
  description TEXT,
  status_line TEXT,
  read_only INTEGER NOT NULL DEFAULT 0,
  issue_id TEXT,
  hold_reason TEXT,
  context_generation INTEGER NOT NULL DEFAULT 0,
  workspace_json TEXT,
  updated_at INTEGER NOT NULL
) STRICT;`;

// Both explicit and default deadlines use one range seek. Keep the expression
// identical in the partial index and the sweep so SQLite can match it.
export const DEFAULT_UNREFERENCED_TRACE_INDEX_RETENTION_MS = 14 * 86_400_000;
export const TRACE_INDEX_EXPIRY_SQL = `coalesce(expires_at, created_at + ${DEFAULT_UNREFERENCED_TRACE_INDEX_RETENTION_MS})`;

export const SCHEMA_DDL = /* sql */ `
-- Retire obsolete secondary indexes on existing databases.
DROP INDEX IF EXISTS idx_search_edges_type;
DROP INDEX IF EXISTS idx_provider_spend_accounting_actor_turn;
DROP INDEX IF EXISTS idx_actor_spend_tombstones_project;
DROP INDEX IF EXISTS idx_node_pairing_tokens_unused;
DROP INDEX IF EXISTS idx_owner_requests_issue_all;
DROP INDEX IF EXISTS idx_inbox_sender_created;

${ACTORS_DDL}

CREATE TABLE IF NOT EXISTS idle_worker_archives (
  actor_id TEXT PRIMARY KEY REFERENCES actors(id) ON DELETE CASCADE,
  closed_at INTEGER NOT NULL
) STRICT;
CREATE TRIGGER IF NOT EXISTS clear_idle_worker_archive AFTER UPDATE OF status ON actors
WHEN OLD.status = 'closed'
BEGIN
  DELETE FROM idle_worker_archives WHERE actor_id = OLD.id;
END;

CREATE INDEX IF NOT EXISTS idx_actors_project ON actors(project_id, status);
CREATE INDEX IF NOT EXISTS idx_actors_parent ON actors(parent_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_actors_updated ON actors(updated_at DESC);

${ISSUES_DDL}

-- Note: idx_issues_owner_signal (on additive column owner_signal) is created in
-- applyAdditiveColumnAndIndexMigrations (migrations.ts) after ALTER TABLE issues ADD COLUMN
-- so legacy DB upgrades never fail during SCHEMA_DDL.
CREATE INDEX IF NOT EXISTS idx_issues_assignee_status ON issues(assignee_id, status);
CREATE INDEX IF NOT EXISTS idx_issues_parent ON issues(parent_id);
CREATE INDEX IF NOT EXISTS idx_issues_updated ON issues(updated_at);
CREATE INDEX IF NOT EXISTS idx_issues_open_sort ON issues(priority ASC, updated_at DESC, num DESC) WHERE status NOT IN ('done', 'cancelled');

CREATE TABLE IF NOT EXISTS issue_deps (
  issue_id TEXT NOT NULL,
  blocked_by_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (issue_id, blocked_by_id)
) STRICT;

CREATE INDEX IF NOT EXISTS idx_issue_deps_blocked_by ON issue_deps(blocked_by_id);

-- A Stop can reach the writer before the corresponding HTTP send.
CREATE TABLE IF NOT EXISTS cancelled_chat_inputs (
  actor_id TEXT NOT NULL,
  issue_id TEXT NOT NULL,
  mutation_id TEXT NOT NULL,
  cancelled_at INTEGER NOT NULL,
  PRIMARY KEY (actor_id, issue_id, mutation_id)
) STRICT, WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS inbox (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  target_actor_id TEXT NOT NULL,
  sender_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  ref_id TEXT,
  payload TEXT NOT NULL DEFAULT '{}',
  read_urgency TEXT NOT NULL DEFAULT 'normal',
  deliver_at INTEGER NOT NULL,
  dedup_key TEXT,
  drained_at INTEGER,
  console_seen_at INTEGER,
  delivered_at INTEGER,
  created_at INTEGER NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS idx_inbox_pending ON inbox(target_actor_id, drained_at, deliver_at);
-- Claim turns in recipient/priority/sequence order. The partial index keeps
-- drained history and Owner-targeted rows out of the hot path and lets the
-- bounded claim stop after K rows instead of sorting every due row for the recipient.
CREATE INDEX IF NOT EXISTS idx_inbox_claim_priority
  ON inbox(target_actor_id, drained_at, ${inboxClaimPrioritySql()}, seq)
  WHERE drained_at IS NULL AND target_actor_id != 'user';
CREATE INDEX IF NOT EXISTS idx_inbox_worker_target_seq_desc ON inbox(target_actor_id, seq DESC)
  WHERE target_actor_id != 'user';
CREATE INDEX IF NOT EXISTS idx_inbox_target_seq_user ON inbox(target_actor_id, seq DESC)
  WHERE target_actor_id = 'user';
CREATE INDEX IF NOT EXISTS idx_inbox_sender_created_seq_desc ON inbox(sender_id, created_at DESC, seq DESC);
CREATE INDEX IF NOT EXISTS idx_inbox_dedup ON inbox(target_actor_id, dedup_key) WHERE dedup_key IS NOT NULL AND drained_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_inbox_user_mutation ON inbox(dedup_key) WHERE sender_id = 'user' AND dedup_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_inbox_scheduled ON inbox(deliver_at ASC) WHERE drained_at IS NULL AND deliver_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_inbox_ref_id ON inbox(ref_id) WHERE ref_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_inbox_feed_main ON inbox(seq) WHERE ref_id IS NULL AND ${FEED_INBOX_CONTENT_WHERE};
CREATE INDEX IF NOT EXISTS idx_inbox_fts_tail ON inbox(created_at DESC, seq DESC) WHERE ${INBOX_FTS_TAIL_WHERE};
CREATE INDEX IF NOT EXISTS idx_inbox_created_at ON inbox(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_inbox_user_embeds ON inbox(target_actor_id, seq) WHERE target_actor_id = 'user' AND instr(payload, '![[') > 0;

CREATE TABLE IF NOT EXISTS messages_meta (
  id TEXT PRIMARY KEY,
  actor_id TEXT NOT NULL,
  turn_id TEXT,
  role TEXT NOT NULL,
  kind TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  trace_id TEXT,
  token_count INTEGER NOT NULL DEFAULT 0,
  cost_cents INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  meta TEXT NOT NULL DEFAULT '{}',
  history_issue TEXT GENERATED ALWAYS AS (CASE WHEN json_valid(meta) THEN coalesce(
    meta ->> '$.issue', meta ->> '$.issueId', meta ->> '$.refId', meta ->> '$.about'
  ) END) VIRTUAL
) STRICT;

-- SQLite appends rowid to each index key, so this supports per-actor rowid ranges.
CREATE INDEX IF NOT EXISTS idx_messages_actor_rowid ON messages_meta(actor_id);
CREATE INDEX IF NOT EXISTS idx_messages_actor_created ON messages_meta(actor_id, created_at);
-- Actor context observations probe the newest assistant metadata row. Keep the
-- candidate set narrow when older turns do not carry a context watermark.
CREATE INDEX IF NOT EXISTS idx_messages_actor_context_probe
  ON messages_meta(actor_id, created_at DESC)
  WHERE role = 'assistant'
    AND kind NOT IN ('compact', 'note', 'note-files', 'tool', 'tool_result', 'tool_call', 'tool_output', 'command', 'turn_interrupted', 'error')
    AND (
      instr(meta, 'contextTokens') > 0
      OR instr(meta, 'contextWindowTokens') > 0
      OR instr(meta, 'essionId') > 0
      OR instr(meta, 'conversationId') > 0
      OR instr(meta, '\\u') > 0
    );
CREATE INDEX IF NOT EXISTS idx_messages_created_at ON messages_meta(created_at, actor_id, token_count);
CREATE INDEX IF NOT EXISTS idx_messages_actor_kind_created ON messages_meta(actor_id, kind, created_at);
CREATE INDEX IF NOT EXISTS idx_messages_kind_created ON messages_meta(kind, created_at);
-- The implicit rowid suffix orders all historical feed candidates together.
CREATE INDEX IF NOT EXISTS idx_messages_feed_rowid ON messages_meta(${FEED_HIST_KIND_SQL})
  WHERE ${FEED_HIST_CONTENT_WHERE};
CREATE INDEX IF NOT EXISTS idx_messages_note_issue ON messages_meta(json_extract(meta, '$.issue'), created_at) WHERE kind = 'note' AND json_extract(meta, '$.issue') IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_messages_note_about ON messages_meta(json_extract(meta, '$.about'), created_at) WHERE kind = 'note' AND json_extract(meta, '$.about') IS NOT NULL;
-- Issue deletion resolves the historical issue association across all message
-- kinds. Keep the same fallback expression used by history.delete indexed so a
-- large unrelated history does not force a JSON parse/table scan.
CREATE TABLE IF NOT EXISTS message_issue_refs (
  message_id TEXT PRIMARY KEY,
  issue_id TEXT NOT NULL
) STRICT, WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_message_issue_refs_issue ON message_issue_refs(issue_id);
CREATE TRIGGER IF NOT EXISTS trg_messages_meta_issue_ref_ai AFTER INSERT ON messages_meta
WHEN NEW.history_issue IS NOT NULL BEGIN
  INSERT INTO message_issue_refs(message_id, issue_id) VALUES (NEW.id, NEW.history_issue)
  ON CONFLICT(message_id) DO UPDATE SET issue_id = excluded.issue_id;
END;
CREATE TRIGGER IF NOT EXISTS trg_messages_meta_issue_ref_au AFTER UPDATE OF meta ON messages_meta
WHEN OLD.history_issue IS NOT NEW.history_issue BEGIN
  DELETE FROM message_issue_refs WHERE message_id = OLD.id;
  INSERT INTO message_issue_refs(message_id, issue_id)
    SELECT NEW.id, NEW.history_issue WHERE NEW.history_issue IS NOT NULL;
END;
-- Avoid parsing a month of reply JSON at each budget check. Older API
-- sessions persisted the model only on the first reply with a frozen head.
CREATE INDEX IF NOT EXISTS idx_messages_budget ON messages_meta(kind, created_at, cost_cents)
  WHERE kind IN ('assistant','delegate') AND cost_cents > 0 AND ${MESSAGE_SPEND_SQL};
CREATE INDEX IF NOT EXISTS idx_messages_frozen_model ON messages_meta(json_extract(meta, '$.prefixHash'))
  WHERE kind = 'assistant' AND instr(meta, '"frozenHead"') > 0 AND json_valid(meta);
CREATE INDEX IF NOT EXISTS idx_messages_trace ON messages_meta(trace_id) WHERE trace_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_messages_turn_id ON messages_meta(turn_id) WHERE turn_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_messages_fts_tail ON messages_meta(created_at DESC) WHERE ${MESSAGES_META_FTS_TAIL_WHERE};

CREATE TABLE IF NOT EXISTS view_entries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  actor_id TEXT NOT NULL,
  entry_id TEXT NOT NULL,
  entry_kind TEXT NOT NULL,
  position INTEGER NOT NULL,
  active INTEGER NOT NULL DEFAULT 1,
  token_count INTEGER NOT NULL DEFAULT 0,
  trace_id TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS idx_view_entries_actor_active ON view_entries(actor_id, active, position);
CREATE INDEX IF NOT EXISTS idx_view_entries_active_trace ON view_entries(trace_id) WHERE active = 1 AND trace_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_view_entries_active_entry ON view_entries(entry_id) WHERE active = 1;
CREATE INDEX IF NOT EXISTS idx_view_entries_entry_id ON view_entries(entry_id);
CREATE INDEX IF NOT EXISTS idx_view_entries_trace_id ON view_entries(trace_id) WHERE trace_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_view_entries_inactive_updated ON view_entries(updated_at) WHERE active = 0;

CREATE TABLE IF NOT EXISTS trace_index (
  id TEXT PRIMARY KEY,
  sha256 TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  compressed_bytes INTEGER NOT NULL DEFAULT 0,
  codec TEXT NOT NULL DEFAULT 'zstd',
  created_at INTEGER NOT NULL,
  expires_at INTEGER,
  pinned INTEGER NOT NULL DEFAULT 0
) STRICT;

CREATE INDEX IF NOT EXISTS idx_trace_index_sha256 ON trace_index(sha256);
CREATE INDEX IF NOT EXISTS idx_trace_index_expires ON trace_index(${TRACE_INDEX_EXPIRY_SQL}) WHERE pinned = 0;

-- Context belongs to historical messages, independent of the active model view.
CREATE INDEX IF NOT EXISTS idx_messages_context ON messages_meta(actor_id, created_at)
  WHERE role = 'assistant' AND instr(meta, '"contextManifestCasSha256"') > 0;
-- Reverse scan yields (created_at DESC, rowid DESC) without temp B-Tree sorting.
CREATE INDEX IF NOT EXISTS idx_messages_context_created ON messages_meta(created_at)
  WHERE role = 'assistant' AND instr(meta, '"contextManifestCasSha256"') > 0;
-- Direct index seek for single-issue and primary-issue trace filters.
CREATE INDEX IF NOT EXISTS idx_messages_context_primary_issue
  ON messages_meta(json_extract(meta, '$.contextSummary.issueIds[0]'), created_at)
  WHERE role = 'assistant' AND instr(meta, '"contextManifestCasSha256"') > 0
    AND json_valid(meta) AND json_type(meta, '$.contextSummary.issueIds[0]') = 'text';
-- Narrow index for rare multi-issue turns when filtering by secondary issueIds.
CREATE INDEX IF NOT EXISTS idx_messages_context_multi_issue
  ON messages_meta(created_at)
  WHERE role = 'assistant' AND instr(meta, '"contextManifestCasSha256"') > 0
    AND json_valid(meta) AND json_type(meta, '$.contextSummary.issueIds') = 'array'
    AND json_array_length(meta, '$.contextSummary.issueIds') > 1;
CREATE TABLE IF NOT EXISTS trace_context_refs (
  message_id TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  PRIMARY KEY (message_id, sha256)
) STRICT, WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_trace_context_sha ON trace_context_refs(sha256);

CREATE TABLE IF NOT EXISTS trace_annotations (
  id TEXT PRIMARY KEY,
  actor_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  issue_id TEXT,
  section TEXT NOT NULL CHECK(section IN ('system','memory','handoff','world','embed','history','thinking','tool','turn')),
  severity TEXT NOT NULL CHECK(severity IN ('risk','warn','info')),
  tag TEXT NOT NULL,
  summary TEXT NOT NULL,
  evidence_refs TEXT NOT NULL CHECK(json_valid(evidence_refs) AND json_type(evidence_refs) = 'array'),
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS idx_trace_annotations_actor ON trace_annotations(actor_id, created_at);
CREATE INDEX IF NOT EXISTS idx_trace_annotations_message ON trace_annotations(message_id, created_at);
CREATE INDEX IF NOT EXISTS idx_trace_annotations_issue ON trace_annotations(issue_id, created_at);

CREATE TRIGGER IF NOT EXISTS trace_context_delete AFTER DELETE ON messages_meta
WHEN OLD.role = 'assistant' BEGIN
  DELETE FROM trace_annotations WHERE message_id = OLD.id;
  DELETE FROM trace_context_refs WHERE message_id = OLD.id;
END;
CREATE TRIGGER IF NOT EXISTS trace_context_release AFTER DELETE ON trace_context_refs
WHEN NOT EXISTS (SELECT 1 FROM trace_context_refs WHERE sha256 = OLD.sha256) BEGIN
  DELETE FROM trace_index WHERE id = 'context:' || OLD.sha256;
END;

CREATE TABLE IF NOT EXISTS sync_actions (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  op TEXT NOT NULL CHECK(op IN ('upsert', 'delete', 'event')),
  payload TEXT NOT NULL DEFAULT '{}'
) STRICT;

CREATE INDEX IF NOT EXISTS idx_sync_actions_entity ON sync_actions(entity_type, entity_id);
CREATE INDEX IF NOT EXISTS idx_sync_actions_entity_seq ON sync_actions(entity_type, seq);
CREATE INDEX IF NOT EXISTS idx_sync_actions_ts ON sync_actions(ts);

CREATE TABLE IF NOT EXISTS boundary_batches (
  idempotency_key TEXT PRIMARY KEY,
  actor_id TEXT NOT NULL,
  response_json TEXT NOT NULL,
  committed_at INTEGER NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS idx_boundary_batches_actor ON boundary_batches(actor_id, committed_at);
CREATE INDEX IF NOT EXISTS idx_boundary_batches_committed ON boundary_batches(committed_at);

CREATE TABLE IF NOT EXISTS actor_waits (
  id TEXT PRIMARY KEY,
  actor_id TEXT NOT NULL,
  wait_kind TEXT NOT NULL CHECK(wait_kind IN ('issue', 'agent', 'until', 'owner')),
  target_id TEXT,
  until_at INTEGER,
  next_hint TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'waiting' CHECK(status IN ('waiting', 'fired', 'cancelled')),
  created_at INTEGER NOT NULL,
  fired_at INTEGER
) STRICT;

CREATE INDEX IF NOT EXISTS idx_actor_waits_status ON actor_waits(status, wait_kind, target_id);
CREATE INDEX IF NOT EXISTS idx_actor_waits_actor ON actor_waits(actor_id, status);
CREATE UNIQUE INDEX IF NOT EXISTS idx_actor_waits_active_dedup ON actor_waits(actor_id, wait_kind, target_id) WHERE status = 'waiting';
CREATE UNIQUE INDEX IF NOT EXISTS idx_actor_waits_active_owner_dedup ON actor_waits(actor_id, wait_kind) WHERE status = 'waiting' AND wait_kind = 'owner';
CREATE INDEX IF NOT EXISTS idx_actor_waits_settled_gc ON actor_waits(status, COALESCE(fired_at, created_at)) WHERE status IN ('fired', 'cancelled');

-- Immutable source addresses survive handoff, merged issues and retries.
-- A delivery can carry several original inputs but each input has one current destination.
CREATE TABLE IF NOT EXISTS issue_reply_inputs (
  input_seq INTEGER PRIMARY KEY REFERENCES inbox(seq) ON DELETE CASCADE,
  issue_id TEXT NOT NULL,
  delivery_seq INTEGER NOT NULL REFERENCES inbox(seq) ON DELETE CASCADE,
  answered_seq INTEGER REFERENCES inbox(seq) ON DELETE SET NULL
) STRICT;
CREATE INDEX IF NOT EXISTS idx_issue_reply_inputs_issue ON issue_reply_inputs(issue_id);
CREATE INDEX IF NOT EXISTS idx_issue_reply_inputs_delivery ON issue_reply_inputs(delivery_seq);

CREATE TABLE IF NOT EXISTS issue_merges (
  source_id TEXT PRIMARY KEY,
  target_id TEXT NOT NULL,
  merged_at INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS issue_session_events (
  issue_id TEXT NOT NULL,
  epoch INTEGER NOT NULL,
  at INTEGER NOT NULL,
  kind TEXT NOT NULL,
  prior_id TEXT,
  actor_id TEXT,
  model TEXT,
  PRIMARY KEY (issue_id, epoch)
) STRICT;

CREATE TABLE IF NOT EXISTS actor_issues (
  actor_id TEXT NOT NULL,
  issue_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (actor_id, issue_id)
) STRICT;

CREATE INDEX IF NOT EXISTS idx_actor_issues_issue ON actor_issues(issue_id);

-- Keep the long-standing three-column actor_issues binding table compatible
-- with older raw fixtures and exports. Session role and continuation fencing
-- live in this additive companion table, so positional INSERTs into
-- actor_issues remain valid while persistent issue sessions gain their own
-- durable metadata.
CREATE TABLE IF NOT EXISTS actor_issue_sessions (
  actor_id TEXT NOT NULL,
  issue_id TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'helper' CHECK(role IN ('helper', 'lead', 'candidate', 'ephemeral', 'archived')),
  bound_model TEXT,
  bound_work_dir TEXT,
  fenced_attempt TEXT,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (actor_id, issue_id)
) STRICT;

CREATE INDEX IF NOT EXISTS idx_actor_issue_sessions_issue_role ON actor_issue_sessions(issue_id, role, actor_id);

-- Private candidate reports establish authorship without publishing drafts.
CREATE TABLE IF NOT EXISTS issue_draft_authors (
  issue_id TEXT NOT NULL,
  file_path TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  PRIMARY KEY (issue_id, file_path),
  FOREIGN KEY (actor_id, issue_id) REFERENCES actor_issue_sessions(actor_id, issue_id) ON DELETE CASCADE
) STRICT;

CREATE TABLE IF NOT EXISTS engine_health (
  engine TEXT PRIMARY KEY,
  state TEXT NOT NULL DEFAULT 'healthy' CHECK(state IN ('healthy', 'halted_fatal')),
  reason TEXT,
  error_code TEXT,
  tripped_at INTEGER,
  tripped_by_actor TEXT,
  updated_at INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS deliverables (
  source_kind TEXT NOT NULL,
  source_id TEXT NOT NULL,
  file_n INTEGER NOT NULL,
  file_path TEXT NOT NULL,
  file_name TEXT NOT NULL,
  file_format TEXT NOT NULL,
  file_role TEXT NOT NULL,
  message_id TEXT NOT NULL,
  from_actor TEXT NOT NULL,
  produced_by_actor_id TEXT,
  at INTEGER NOT NULL,
  from_feed INTEGER NOT NULL DEFAULT 0,
  title TEXT NOT NULL DEFAULT '',
  human_exposed_at INTEGER,
  removed_from_source INTEGER NOT NULL DEFAULT 0,
  content_mtime INTEGER,
  content_hash TEXT,
  content_excerpt TEXT,
  version_hash TEXT,
  PRIMARY KEY (source_kind, source_id, file_n, file_path)
) STRICT;

CREATE INDEX IF NOT EXISTS idx_deliverables_at ON deliverables(at);
-- Note: idx_deliverables_human_exposed (on additive column human_exposed_at) is created in
-- applyAdditiveColumnAndIndexMigrations (migrations.ts) after ALTER TABLE deliverables ADD COLUMN,
-- matching idx_inbox_console_unseen so upgrades from older databases never fail during SCHEMA_DDL.
CREATE INDEX IF NOT EXISTS idx_deliverables_file_path ON deliverables(file_path);
CREATE INDEX IF NOT EXISTS idx_deliverables_file_name ON deliverables(file_name);

CREATE TABLE IF NOT EXISTS deliverables_meta (
  key TEXT PRIMARY KEY,
  val TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS deliverables_fts_meta (
  rowid INTEGER PRIMARY KEY,
  meta_sig TEXT NOT NULL
) STRICT;

CREATE TRIGGER IF NOT EXISTS trg_deliverables_fts_meta_ad AFTER DELETE ON deliverables BEGIN
  DELETE FROM deliverables_fts_meta WHERE rowid = old.rowid;
END;

CREATE TABLE IF NOT EXISTS owner_requests (
  inbox_seq INTEGER PRIMARY KEY,
  issue_id TEXT NOT NULL,
  request_num INTEGER NOT NULL,
  sender_id TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  resolved_at INTEGER,
  resolved_reason TEXT CHECK(resolved_reason IS NULL OR resolved_reason IN ('answered', 'obsolete', 'issue_closed')),
  resolved_by TEXT,
  resolved_source_seq INTEGER,
  UNIQUE(issue_id, request_num)
) STRICT;

CREATE INDEX IF NOT EXISTS idx_owner_requests_issue_open
  ON owner_requests(issue_id, created_at DESC)
  WHERE resolved_at IS NULL;

CREATE TABLE IF NOT EXISTS issue_close_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  issue_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('done', 'cancelled')),
  summary TEXT NOT NULL DEFAULT '',
  closed_by TEXT NOT NULL,
  inbox_seq INTEGER,
  idempotency_key TEXT UNIQUE,
  created_at INTEGER NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS idx_issue_close_events_issue
  ON issue_close_events(issue_id, created_at DESC, id DESC);

CREATE TABLE IF NOT EXISTS owner_issue_state (
  issue_id TEXT PRIMARY KEY,
  last_read_seq INTEGER NOT NULL DEFAULT 0,
  last_read_at INTEGER NOT NULL DEFAULT 0,
  manual_unread INTEGER NOT NULL DEFAULT 0 CHECK(manual_unread IN (0, 1)),
  tab_seen_json TEXT NOT NULL DEFAULT '{}',
  updated_at INTEGER NOT NULL,
  starred INTEGER NOT NULL DEFAULT 0 CHECK(starred IN (0, 1))
) STRICT;

${KERNEL_META_DDL}

-- Schema v4 (pure additive, 100% LKG rollback safe):
-- Execution node registry and exclusive worktree leases for control-plane scheduling.
CREATE TABLE IF NOT EXISTS nodes (
  node_id TEXT PRIMARY KEY,
  os TEXT NOT NULL,
  arch TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'offline' CHECK(status IN ('online', 'draining', 'offline')),
  runtimes_json TEXT NOT NULL DEFAULT '[]',
  placement TEXT NOT NULL DEFAULT 'server',
  capabilities_json TEXT NOT NULL DEFAULT '[]',
  transport_mode TEXT NOT NULL DEFAULT 'local-fs',
  owner_conn_id TEXT,
  capability_manifest_json TEXT,
  manifest_rev INTEGER NOT NULL DEFAULT 0,
  drain_reason TEXT,
  app_version TEXT,
  node_sha TEXT,
  connected_at INTEGER,
  last_heartbeat_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS idx_nodes_status
  ON nodes(status, last_heartbeat_at DESC);

CREATE TABLE IF NOT EXISTS worktree_leases (
  lease_id TEXT PRIMARY KEY,
  node_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  turn_id TEXT,
  worktree_path TEXT NOT NULL,
  branch TEXT,
  lease_epoch INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active', 'waiting_node', 'released', 'expired')),
  acquired_at INTEGER NOT NULL,
  heartbeat_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  released_at INTEGER
) STRICT;

CREATE INDEX IF NOT EXISTS idx_worktree_leases_node_status
  ON worktree_leases(node_id, status);

CREATE INDEX IF NOT EXISTS idx_worktree_leases_actor_status
  ON worktree_leases(actor_id, status);

CREATE INDEX IF NOT EXISTS idx_worktree_leases_expires
  ON worktree_leases(expires_at);

-- Canonical schema creation installs this partial unique index directly. Legacy duplicate
-- convergence belonged to the retired pre-0.1.0 upgrade path.

CREATE INDEX IF NOT EXISTS idx_worktree_leases_path_epoch
  ON worktree_leases(worktree_path, lease_epoch DESC);

CREATE INDEX IF NOT EXISTS idx_worktree_leases_settled_gc
  ON worktree_leases(COALESCE(released_at, expires_at))
  WHERE status IN ('released', 'expired');

-- Schema v5 (pure additive, 100% LKG rollback safe):
-- Single-use hashed pairing tokens and Ed25519 node credentials (plaintext codes are never stored).
CREATE TABLE IF NOT EXISTS node_pairing_tokens (
  pair_id TEXT PRIMARY KEY,
  code_hash_sha256 TEXT NOT NULL UNIQUE,
  device_label TEXT,
  created_by TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER,
  issued_node_id TEXT,
  revoked_at INTEGER
) STRICT;

CREATE INDEX IF NOT EXISTS idx_node_pairing_tokens_expires
  ON node_pairing_tokens(expires_at);

CREATE TABLE IF NOT EXISTS node_credentials (
  node_id TEXT PRIMARY KEY,
  credential_id TEXT NOT NULL UNIQUE,
  key_alg TEXT NOT NULL DEFAULT 'ed25519',
  public_key_pem TEXT NOT NULL,
  token_hash_sha256 TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active', 'revoked')),
  device_label TEXT,
  os TEXT,
  arch TEXT,
  created_at INTEGER NOT NULL,
  last_used_at INTEGER,
  revoked_at INTEGER,
  revoke_reason TEXT
) STRICT;

CREATE INDEX IF NOT EXISTS idx_node_credentials_status
  ON node_credentials(status, created_at DESC);

-- Stable, low-friction projections for capability-proxied ctx sql reads.
-- ctx_sql_actor_id() is registered by the proxy and CLI read handles.  Notes
-- with an explicit actor scope stay private to that actor, while shared notes
-- remain visible to the workspace.  Sensitive coordination tables are never
-- exposed through these projections.
CREATE VIEW IF NOT EXISTS ctx_actors AS
  SELECT id, kind, name, parent_id, project_id, status, model, description,
         status_line, read_only, issue_id, hold_reason, context_generation, updated_at
    FROM actors;

CREATE VIEW IF NOT EXISTS ctx_issues AS
  SELECT id, num, title, body, status, priority, assignee_id, parent_id,
         created_by, participants, defer_until, created_at, updated_at,
         owner_signal, notify_at, owner_exposed_at
    FROM issues;

CREATE VIEW IF NOT EXISTS ctx_messages AS
  SELECT id, actor_id, turn_id, role, kind, summary, trace_id, token_count,
         cost_cents, created_at
    FROM messages_meta
   WHERE kind != 'note' OR ctx_sql_can_read_note(meta);

CREATE VIEW IF NOT EXISTS ctx_notes AS
  SELECT id, actor_id, turn_id, summary, created_at,
         CASE WHEN json_valid(meta) THEN json_extract(meta, '$.scope') END AS scope,
         CASE WHEN json_valid(meta) THEN json_extract(meta, '$.topic') END AS topic
    FROM messages_meta
   WHERE kind = 'note'
     AND ctx_sql_can_read_note(meta);

CREATE VIEW IF NOT EXISTS ctx_inbox AS
  SELECT seq, target_actor_id, sender_id, kind, ref_id, deliver_at, drained_at,
         created_at, payload
    FROM inbox
   WHERE ctx_sql_can_read_inbox(target_actor_id, sender_id);

CREATE VIEW IF NOT EXISTS ctx_trace_index AS
  SELECT id, sha256, bytes, compressed_bytes, codec, created_at, expires_at, pinned
    FROM trace_index;

${FTS5_LEXICAL_V2_DDL}

${SEARCH_GRAPH_DDL}

${CONTEXT_EMBEDDINGS_DDL}

${RELEASE_TURN_OUTCOMES_DDL}

${TURN_ATTEMPTS_DDL}
${CANONICAL_ADDITIVE_INDEXES_DDL}
${CANONICAL_WORKSPACE_BUDGET_DDL}
${SOON_BATCHES_DDL}
`;

// Only applied to our static DDL. Keep quoted values (including JSON paths)
// byte-for-byte while ignoring keyword case and spacing between SQL tokens.
function normalizeSchemaSql(sql: string): string {
  return sql.trim().replace(/;+$/, '')
    .match(/'(?:''|[^'])*'|"(?:""|[^"])*"|\w+|\S/g)!
    .map(token => token.startsWith("'") || token.startsWith('"') ? token : token.toLowerCase())
    .join(' ');
}

// CREATE INDEX IF NOT EXISTS checks only the name. A stale partial predicate
// makes INDEXED BY fail at prepare time, even if no rows match the query.
export function ensureIndexes(db: DatabaseSync, ddl: string): void {
  ensureManagedObjects(db, ddl, 'INDEX', /^[ \t]*(CREATE (?:UNIQUE )?INDEX )(?:IF NOT EXISTS )?(idx_\w+)((?:[^;']|'[^']*')*);/gmi);
}

// CREATE VIEW IF NOT EXISTS also leaves stale visibility predicates in place.
// Only reconcile the managed ctx_* views declared by the canonical schema.
export function ensureViews(db: DatabaseSync, ddl: string): void {
  ensureManagedObjects(db, ddl, 'VIEW', /^[ \t]*(CREATE VIEW )(?:IF NOT EXISTS )?(ctx_\w+)((?:[^;']|'[^']*')*);/gmi);
}

function ensureManagedObjects(db: DatabaseSync, ddl: string, kind: 'INDEX' | 'VIEW', pattern: RegExp): void {
  const rows = db.prepare('SELECT name, sql FROM sqlite_master WHERE type = ? AND sql IS NOT NULL').all(kind.toLowerCase());
  const current = new Map(rows.map(row => [String(row.name).toLowerCase(), String(row.sql)]));
  const changes: string[] = [];
  // Never execute catalog text or extract names from anything other than our own DDL.
  const seen = new Set<string>();
  for (const [, prefix, name, body] of ddl.matchAll(pattern)) {
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const sql = prefix + name + body;
    const existing = current.get(key);
    if (existing === sql || (existing && normalizeSchemaSql(existing) === normalizeSchemaSql(sql))) continue;
    if (existing) changes.push(`DROP ${kind} IF EXISTS ${name};`);
    changes.push(`${sql};`);
  }
  if (!changes.length) return;

  // Readers see either schema, and a failed CREATE (e.g. uniqueness) must
  // leave the old definition intact. Also works inside a table rebuild transaction.
  db.exec('SAVEPOINT sync_managed_objects');
  try {
    db.exec(changes.join('\n'));
    db.exec('RELEASE sync_managed_objects');
  } catch (err) {
    db.exec('ROLLBACK TO sync_managed_objects; RELEASE sync_managed_objects');
    throw err;
  }
}

export function hasTable(db: DatabaseSync, tableName: string): boolean {
  try {
    return Boolean(
      db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1`).get(tableName),
    );
  } catch {
    return false;
  }
}

export function tryPrepareStmt(db: DatabaseSync, sql: string): StatementSync | null {
  try {
    return db.prepare(sql);
  } catch {
    return null;
  }
}

export function hasKernelMetaSentinel(db: DatabaseSync, key: string): boolean {
  return Boolean(db.prepare(`SELECT 1 FROM kernel_meta WHERE key = ? LIMIT 1`).get(key));
}

export function recordDeletedIssueMax(db: DatabaseSync, num: number): void {
  // Keep stale links from targeting a newly allocated issue after deleting the last one.
  db.prepare(`INSERT INTO kernel_meta(key,val,updated_at) VALUES ('deleted_issue_max',?,?)
    ON CONFLICT(key) DO UPDATE SET val=excluded.val, updated_at=excluded.updated_at
    WHERE CAST(val AS INTEGER)<CAST(excluded.val AS INTEGER)`).run(String(num), Date.now());
}

export function upsertKernelMeta(db: DatabaseSync, key: string, val: string, now: number): void {
  db.prepare(
    `INSERT INTO kernel_meta (key, val, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET val = excluded.val, updated_at = excluded.updated_at`,
  ).run(key, val, now);
}

export const DELETED_REQUEST_MAX_KEY = 'deleted_request_max';

export function readDeletedRequestMaxMap(db: DatabaseSync): Map<string, number> {
  const out = new Map<string, number>();
  if (!hasTable(db, 'kernel_meta')) return out;
  const row = db
    .prepare(`SELECT val FROM kernel_meta WHERE key = ? LIMIT 1`)
    .get(DELETED_REQUEST_MAX_KEY) as { val?: unknown } | undefined;
  if (!row || typeof row.val !== 'string' || !row.val.trim()) return out;
  try {
    const parsed = JSON.parse(row.val) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return out;
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (k && typeof v === 'number' && Number.isSafeInteger(v) && v >= 1) {
        out.set(k, v);
      }
    }
  } catch {
    // Malformed metadata value: fall back to empty map
  }
  return out;
}

export function readDeletedRequestMaxForIssue(db: DatabaseSync, issueId: string): number {
  return readDeletedRequestMaxMap(db).get(issueId) ?? 0;
}

export function recordDeletedRequestMaxInTx(
  db: DatabaseSync,
  issueId: string,
  requestNum: number,
  now: number,
): void {
  if (!issueId || !Number.isSafeInteger(requestNum) || requestNum < 1) return;
  if (!hasTable(db, 'kernel_meta')) return;
  const map = readDeletedRequestMaxMap(db);
  if ((map.get(issueId) ?? 0) >= requestNum) return;
  map.set(issueId, requestNum);
  upsertKernelMeta(db, DELETED_REQUEST_MAX_KEY, JSON.stringify(Object.fromEntries(map)), now);
}

export function purgeDeletedRequestMaxIssueInTx(
  db: DatabaseSync,
  issueId: string,
  now: number,
): void {
  if (!issueId || !hasTable(db, 'kernel_meta')) return;
  const map = readDeletedRequestMaxMap(db);
  if (!map.delete(issueId)) return;
  if (map.size === 0) {
    db.prepare(`DELETE FROM kernel_meta WHERE key = ?`).run(DELETED_REQUEST_MAX_KEY);
  } else {
    upsertKernelMeta(db, DELETED_REQUEST_MAX_KEY, JSON.stringify(Object.fromEntries(map)), now);
  }
}
