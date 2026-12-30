import { SQL_TRIM_CHARS } from '../db.ts';

export const COMPACT_COUNT_SQL = `SELECT COUNT(*) AS c FROM messages_meta WHERE actor_id = ? AND kind = 'compact'`;
export const ACTIVE_VIEW_ENTRIES_COUNT_SQL = `SELECT COUNT(*) AS c FROM view_entries WHERE actor_id = ? AND active = 1`;

const POST_COMPACT_CTX_TOKENS_SQL_EXPR = `CASE
  WHEN json_type(m.meta, '$.contextTokens') IN ('integer', 'real')
   AND CAST(json_extract(m.meta, '$.contextTokens') AS INTEGER) > 0
    THEN CAST(json_extract(m.meta, '$.contextTokens') AS INTEGER)
  WHEN json_type(m.meta, '$.usage.contextTokens') IN ('integer', 'real')
   AND CAST(json_extract(m.meta, '$.usage.contextTokens') AS INTEGER) > 0
    THEN CAST(json_extract(m.meta, '$.usage.contextTokens') AS INTEGER)
  ELSE NULL
END`;

const POST_COMPACT_MODEL_WINDOW_SQL_EXPR = `CASE
  WHEN json_type(m.meta, '$.contextWindowTokens') IN ('integer', 'real')
   AND CAST(json_extract(m.meta, '$.contextWindowTokens') AS INTEGER) > 0
    THEN CAST(json_extract(m.meta, '$.contextWindowTokens') AS INTEGER)
  ELSE NULL
END`;

// Only these IDs can be passed to CLI resume. The API's internal sessionId
// still participates in the pre-compact reuse guard for successful steps.
const cliSessionIdSql = (alias: string): string =>
  `COALESCE(${['agySessionId', 'externalSessionId', 'conversationId'].map(key =>
    `CASE WHEN json_type(${alias}.meta, '$.${key}') = 'text'
          THEN NULLIF(trim(json_extract(${alias}.meta, '$.${key}'), ${SQL_TRIM_CHARS}), '') END`,
  ).join(', ')})`;

const extSessionIdSql = (alias: string): string =>
  `COALESCE(${cliSessionIdSql(alias)}, NULLIF(json_extract(${alias}.meta, '$.sessionId'), ''))`;

// A preempted CLI turn can advance the session despite having no final
// reply or assistant view entry. Its persisted ID and measured usage are the
// evidence for resume, independent of the interrupt's error-code spelling.
export const POST_COMPACT_ASSISTANT_WHERE = `m.actor_id = ?
  AND m.role = 'assistant'
  AND m.kind NOT IN ('compact', 'note', 'note-files', 'tool', 'tool_result', 'tool_call', 'tool_output', 'command', 'turn_interrupted', 'error')
  AND json_valid(m.meta)
  AND COALESCE(json_type(m.meta, '$.compactedInTurn'), '') != 'true'
  AND COALESCE(json_extract(m.meta, '$.compactedInTurn'), 0) NOT IN (1, 'true')
  AND COALESCE(json_extract(m.meta, '$.compactConflict'), 0) NOT IN (1, 'true')
  AND COALESCE(json_extract(m.meta, '$.staleContextConflict'), 0) NOT IN (1, 'true')
  AND COALESCE(json_type(m.meta, '$.failed'), '') != 'true'
  AND COALESCE(json_extract(m.meta, '$.failed'), 0) NOT IN (1, 'true')
  AND (
    COALESCE(json_extract(m.meta, '$.aborted'), 0) NOT IN (1, 'true')
    OR (m.kind IN ('assistant', 'delegate')
        AND (${cliSessionIdSql('m')}) IS NOT NULL)
  )
  AND COALESCE(json_type(m.meta, '$.timedOut'), '') != 'true'
  AND COALESCE(json_extract(m.meta, '$.timedOut'), 0) NOT IN (1, 'true')
  AND COALESCE(json_type(m.meta, '$.turnRetry'), 'null') = 'null'
  AND COALESCE(json_type(m.meta, '$.accountFatal'), 'null') = 'null'`;

/**
 * Single Source of Truth SQL builders for `actor-watermark.ts`.
 * Replaces O(N²) correlated `NOT EXISTS` subqueries over `view_entries` and pre-compact
 * `messages_meta` with direct indexed lookups and single-pass reverse streaming.
 */
export function buildLatestCompactBoundarySql(): string {
  return `SELECT m.id, m.rowid AS seq, m.created_at, m.token_count
FROM messages_meta m
WHERE m.actor_id = ? AND m.kind = 'compact'
ORDER BY m.created_at DESC, m.rowid DESC
LIMIT 1`;
}

export function buildActiveViewPosByEntrySql(): string {
  return `SELECT MAX(position) AS max_pos, MAX(token_count) AS entry_tokens
FROM view_entries
WHERE entry_id = ? AND +actor_id = ? AND active = 1`;
}

export function buildInactiveViewEntriesForActorSql(): string {
  return `SELECT entry_id
FROM view_entries
WHERE actor_id = ? AND active = 0`;
}

export function buildPreCompactSessionIdsForActorSql(): string {
  const preSid = extSessionIdSql('pre');
  return `SELECT DISTINCT (${preSid}) AS sid
FROM messages_meta pre
WHERE pre.actor_id = ?
  AND +pre.rowid < ?
  AND (
    instr(pre.meta, 'essionId') > 0
    OR instr(pre.meta, 'conversationId') > 0
    OR instr(pre.meta, '\\u') > 0
  )
  AND json_valid(pre.meta)
  AND (${preSid}) IS NOT NULL`;
}

export function buildPostCompactCandidatesSql(hasCompact: boolean): string {
  const mSid = extSessionIdSql('m');
  const afterCompact = hasCompact ? `AND m.rowid > ?
  AND m.created_at >= ?
  AND COALESCE(json_extract(m.meta, '$.compactBoundaryId'), '') != ?` : '';
  return `SELECT m.id,
       ${POST_COMPACT_CTX_TOKENS_SQL_EXPR} AS ctx_tokens,
       ${POST_COMPACT_MODEL_WINDOW_SQL_EXPR} AS model_window_tokens,
       COALESCE(NULLIF(m.turn_id, ''), NULLIF(json_extract(m.meta, '$.turnId'), '')) AS turn_id,
       m.created_at,
       json_extract(m.meta, '$.sessionCompactBoundary') AS session_boundary,
       json_extract(m.meta, '$.sessionCompactSeq') AS session_seq,
       (${mSid}) AS sid
FROM messages_meta m
WHERE ${POST_COMPACT_ASSISTANT_WHERE}
  ${afterCompact}
  AND (
    (${POST_COMPACT_CTX_TOKENS_SQL_EXPR}) IS NOT NULL
    OR (${POST_COMPACT_MODEL_WINDOW_SQL_EXPR}) IS NOT NULL
    OR (${mSid}) IS NOT NULL
  )
ORDER BY m.created_at DESC, m.rowid DESC`;
}
