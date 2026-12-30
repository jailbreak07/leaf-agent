import type { DatabaseSync } from 'node:sqlite';
import { getCachedPreparedStatement } from '../db.ts';
import { deriveNoteTopic } from '../pinned-notes.ts';

export interface DiscoveryInputRow {
  readonly drained_at: number | null;
  readonly status: string | null;
  readonly turn_id: string | null;
  readonly attempt_status: string | null;
  readonly lease_epoch: number | null;
}

export interface PinnedNoteSummaryRow {
  id: string;
  text: string;
}

export interface PinnedNoteEditMeta {
  actorId: string;
  scope: string;
  sources?: string[];
  topic?: string;
  pinnedBy: string;
}

const LATEST_DISCOVERY_INPUT_SQL = `
  SELECT i.drained_at, link.status, a.turn_id, a.status AS attempt_status, a.lease_epoch
  FROM inbox i
  LEFT JOIN turn_attempt_inbox link ON link.actor_id = i.target_actor_id AND link.inbox_seq = i.seq
  LEFT JOIN turn_attempts a ON a.actor_id = link.actor_id AND a.attempt_id = link.attempt_id
  WHERE i.seq = ? AND i.target_actor_id = ? AND i.sender_id = 'user'
    AND CASE WHEN json_valid(i.payload) THEN json_extract(i.payload, '$.discovery.id') END = ?
  ORDER BY link.updated_at DESC, a.lease_epoch DESC, link.attempt_num DESC LIMIT 1
`;

const DISCOVERY_REPLY_WITHOUT_TURN_SQL = `
  SELECT 1 FROM inbox
  WHERE seq > ? AND target_actor_id = 'user'
    AND sender_id IN (?, 'root') AND ref_id IS NULL
  LIMIT 1
`;

const DISCOVERY_REPLY_WITH_TURN_SQL = `
  SELECT 1 FROM inbox i
  WHERE i.seq > ? AND i.target_actor_id = 'user' AND i.ref_id IS NULL
    AND (
      (i.sender_id IN (?, 'root') AND (
        NOT json_valid(i.payload)
        OR json_extract(i.payload, '$.turnId') IS NULL
        OR json_extract(i.payload, '$.turnId') = ?
        OR (? = 1 AND EXISTS (
          SELECT 1 FROM turn_attempts ta
          WHERE ta.actor_id = ? AND ta.turn_id = json_extract(i.payload, '$.turnId')
            AND ta.lease_epoch >= ?
        ))
      ))
      OR (i.sender_id = 'system' AND (
        (json_valid(i.payload) AND json_extract(i.payload, '$.turnId') = ?)
        OR (i.dedup_key IS NOT NULL AND instr(i.dedup_key, ':' || ? || ':') > 0)
      ))
    )
  LIMIT 1
`;

const DISCOVERY_ACTIVE_WORK_SQL = `
  SELECT 1 FROM actors WHERE (id = ? AND status IN ('running', 'waiting'))
    OR (parent_id IN (?, 'root') AND kind = 'worker' AND status IN ('running', 'waiting')
        AND id != ?)
  LIMIT 1
`;

const UNPINNED_NOTE_IDS_SQL = `
  SELECT id
  FROM messages_meta
  WHERE kind = 'note' AND (NOT json_valid(meta) OR COALESCE(json_extract(meta, '$.systemPin'), 0) != 1)
  ORDER BY
    CASE WHEN json_valid(meta) AND (json_extract(meta, '$.systemPin') = 0 OR json_extract(meta, '$.unpinnedAt') IS NOT NULL) THEN 0 ELSE 1 END ASC,
    COALESCE(CASE WHEN json_valid(meta) THEN CAST(json_extract(meta, '$.unpinnedAt') AS INTEGER) END, created_at) DESC,
    rowid DESC
  LIMIT ?
`;

const PINNED_NOTES_SUMMARY_SQL = `
  SELECT id, COALESCE(NULLIF(json_extract(meta, '$.content'), ''), summary) AS text
  FROM messages_meta
  WHERE kind = 'note' AND json_valid(meta) AND json_extract(meta, '$.systemPin') = 1
  ORDER BY created_at DESC, rowid DESC
`;

const PINNED_NOTE_META_BY_ID_SQL = `
  SELECT meta, actor_id, summary
  FROM messages_meta
  WHERE id = ? AND kind = 'note'
    AND json_valid(meta) AND json_extract(meta, '$.systemPin') = 1
`;

export function queryLatestDiscoveryInput(
  db: DatabaseSync | null | undefined,
  seq: number,
  targetActorId: string,
  discoveryId: string,
): DiscoveryInputRow | undefined {
  if (!db || typeof db.prepare !== 'function') return undefined;
  const stmt = getCachedPreparedStatement(db, LATEST_DISCOVERY_INPUT_SQL);
  if (!stmt) return undefined;
  return stmt.get(seq, targetActorId, discoveryId) as DiscoveryInputRow | undefined;
}

export function hasDiscoveryReplyInDb(
  db: DatabaseSync | null | undefined,
  seq: number,
  targetActorId: string,
  row: DiscoveryInputRow,
): boolean {
  if (!db || typeof db.prepare !== 'function') return false;
  if (row.turn_id === null) {
    const stmt = getCachedPreparedStatement(db, DISCOVERY_REPLY_WITHOUT_TURN_SQL);
    if (!stmt) return false;
    return Boolean(stmt.get(seq, targetActorId));
  }
  const settled = row.status !== 'running' || row.attempt_status !== 'running';
  const leaseEpoch = row.lease_epoch ?? 0;
  const stmt = getCachedPreparedStatement(db, DISCOVERY_REPLY_WITH_TURN_SQL);
  if (!stmt) return false;
  return Boolean(
    stmt.get(
      seq,
      targetActorId,
      row.turn_id,
      settled ? 1 : 0,
      targetActorId,
      leaseEpoch,
      row.turn_id,
      row.turn_id,
    ),
  );
}

export function hasActiveDiscoveryWorkInDb(
  db: DatabaseSync | null | undefined,
  targetActorId: string,
  excludeActorId: string,
): boolean {
  if (!db || typeof db.prepare !== 'function') return false;
  const stmt = getCachedPreparedStatement(db, DISCOVERY_ACTIVE_WORK_SQL);
  if (!stmt) return false;
  return Boolean(stmt.get(targetActorId, targetActorId, excludeActorId));
}

export function queryUnpinnedNoteIds(
  db: DatabaseSync | null | undefined,
  limit = 200,
): string[] {
  if (!db || typeof db.prepare !== 'function') return [];
  try {
    const stmt = getCachedPreparedStatement(db, UNPINNED_NOTE_IDS_SQL);
    if (!stmt) return [];
    const rows = stmt.all(limit) as Array<{ id: string }>;
    return rows.map((r) => r.id);
  } catch {
    return [];
  }
}

export function queryPinnedNotesSummary(db: DatabaseSync): PinnedNoteSummaryRow[] {
  const stmt = getCachedPreparedStatement(db, PINNED_NOTES_SUMMARY_SQL);
  if (!stmt) return [];
  return stmt.all() as unknown as PinnedNoteSummaryRow[];
}

export function queryPinnedNoteMeta(db: DatabaseSync, id: string): PinnedNoteEditMeta | null {
  const stmt = getCachedPreparedStatement(db, PINNED_NOTE_META_BY_ID_SQL);
  if (!stmt) return null;
  const row = stmt.get(id) as { meta?: unknown; actor_id?: unknown; summary?: unknown } | undefined;
  if (!row) return null;
  const meta = JSON.parse(String(row.meta)) as Record<string, unknown>;
  // Older pins have no provenance. Compare against the pre-edit body only.
  const explicit =
    meta.topicSource === 'explicit' ||
    (meta.topicSource == null && meta.topic !== deriveNoteTopic(String(meta.content || row.summary || ''), id));
  const sources = Array.isArray(meta.sources)
    ? meta.sources.filter((s): s is string => typeof s === 'string')
    : undefined;
  return {
    actorId: String(row.actor_id),
    scope: typeof meta.scope === 'string' && meta.scope ? meta.scope : 'global',
    sources,
    topic: explicit && typeof meta.topic === 'string' ? meta.topic : undefined,
    pinnedBy: typeof meta.pinnedBy === 'string' && meta.pinnedBy ? meta.pinnedBy : String(row.actor_id),
  };
}
