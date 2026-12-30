import { preserveMessageSpend } from '../api-spend.ts';
import { indexMessageMetaInTx } from '../../../store/search-index-writer.ts';
import type { KernelDb } from '../../../store/db.ts';

// SQLite CASE short-circuits even when legacy rows contain malformed JSON.
export const SAFE_META_SQL = "CASE WHEN json_valid(meta) THEN meta ELSE '{}' END";
export const PROTECTED_MESSAGE_SQL = `(role='system' OR kind='compact' OR
  coalesce(json_extract(${SAFE_META_SQL}, '$.systemPin'), 0)=1)`;

// Keep a full issue-sized delete in one base-table batch. The trace cleanup
// below has its own smaller variable-limit chunks because each message can
// contribute both a persisted trace and a synthetic steps trace.
const MESSAGE_DELETE_BATCH_SIZE = 800;
const TRACE_DELETE_BATCH_SIZE = 400;
const SYNC_INSERT_BATCH_SIZE = 180;

export function appendHistoryTombstone(
  db: KernelDb,
  type: 'issue' | 'inbox' | 'message' | 'issue_dep' | 'wait',
  id: string,
): void {
  db.raw.prepare('DELETE FROM sync_actions WHERE entity_type=? AND entity_id=?').run(type, id);
  db.appendSyncAction(type, id, 'delete', {});
}

export function removeReplyInTx(
  sql: KernelDb['raw'],
  now: number,
  actor: string,
  body: string,
  at: number,
  turn: string | null,
): void {
  // Boundary outputs share a timestamp. A separate inbox.post can precede
  // settlement, so also consider the sender's execution covering the post.
  const query = `SELECT id,kind,summary,${SAFE_META_SQL} AS data FROM messages_meta
    WHERE actor_id=? AND role='assistant' AND kind IN ('assistant','message','delegate')
      AND NOT ${PROTECTED_MESSAGE_SQL} AND (summary=? OR instr(meta,'"toolCalls"')>0)`;
  function findReplies(condition: string, ...args: (string | number | null)[]) {
    return sql.prepare(query + ' AND ' + condition).all(actor, body, ...args).flatMap(row => {
      const meta = JSON.parse(String(row.data));
      const posts = Array.isArray(meta?.toolCalls) ? meta.toolCalls.filter(
        (call: { tool?: string; args?: { to?: string; body?: string } }) =>
          call?.tool === 'post' && call.args?.body === body && typeof call.args.to === 'string' && call.args.to.trim() === 'user') : [];
      return row.summary === body || posts.length ? [{ row, meta, posts }] : [];
    });
  }
  let candidates = findReplies(`created_at=? AND
    (? IS NULL OR coalesce(turn_id,json_extract(${SAFE_META_SQL},'$.turnId'))=?)`, at, turn, turn);
  if (!candidates.length) {
    candidates = turn ? findReplies('turn_id=?', turn) :
      findReplies(`turn_id IN (SELECT turn_id FROM turn_attempts
        WHERE actor_id=? AND started_at<=? AND (settled_at IS NULL OR settled_at>=?))`, actor, at, at);
  }
  if (candidates.length !== 1) return;
  const { row, meta, posts } = candidates[0]!;
  const id = String(row.id);
  if (!meta?.toolCalls?.length) {
    removeMessageInTx(sql, now, id);
    return;
  }
  // Keep call IDs paired with their tool results and preserve sibling calls.
  for (const post of posts) post.args.body = '[deleted]';
  const summary = row.summary === body ? '[deleted]' : String(row.summary);
  const serialized = JSON.stringify(meta);
  sql.prepare('UPDATE messages_meta SET summary=?, meta=? WHERE id=?').run(summary, serialized, id);
  indexMessageMetaInTx(sql, { id, role: 'assistant', kind: String(row.kind), actorId: actor, summary, meta: serialized });
}

// Mid-turn inputs are also embedded in a tool result. Retain the tool output
// and the other updates in the same batch.
export function removeInjectedTextInTx(sql: KernelDb['raw'], mirror: string): void {
  const tools = sql.prepare(`SELECT id,actor_id,role,kind,summary,meta FROM messages_meta
    WHERE NOT ${PROTECTED_MESSAGE_SQL} AND instr(meta,'"midTurnUserUpdates"')>0 AND EXISTS
    (SELECT 1 FROM json_each(${SAFE_META_SQL},'$.midTurnUserUpdates') WHERE CASE WHEN type='object' THEN value ->> '$.id' END=?)`).all(mirror);
  for (const tool of tools) {
    const meta = JSON.parse(String(tool.meta));
    let summary = String(tool.summary);
    meta.midTurnUserUpdates = meta.midTurnUserUpdates.filter((update: { id: string; text: string }) => {
      if (update.id !== mirror) return true;
      const at = summary.lastIndexOf(update.text);
      if (at >= 0) summary = summary.slice(0, at) + '[deleted]' + summary.slice(at + update.text.length);
      return false;
    });
    const serialized = JSON.stringify(meta);
    sql.prepare('UPDATE messages_meta SET summary=?, meta=? WHERE id=?').run(summary, serialized, tool.id);
    indexMessageMetaInTx(sql, {
      id: String(tool.id),
      role: String(tool.role),
      kind: String(tool.kind),
      actorId: String(tool.actor_id),
      summary,
      meta: serialized,
    });
  }
}

export function removeMessagesInTx(sql: KernelDb['raw'], now: number, rawIds: string[]): number {
  if (rawIds.length === 0) return 0;
  const uniqueIds = Array.from(new Set(rawIds));
  let removed = 0;
  for (let offset = 0; offset < uniqueIds.length; offset += MESSAGE_DELETE_BATCH_SIZE) {
    const chunk = uniqueIds.slice(offset, offset + MESSAGE_DELETE_BATCH_SIZE);
    const chunkPh = chunk.map(() => '?').join(',');
    const rows = sql.prepare(
      `SELECT id, trace_id, cost_cents FROM messages_meta WHERE id IN (${chunkPh}) AND NOT ${PROTECTED_MESSAGE_SQL}`,
    ).all(...chunk) as Array<{ id: string; trace_id: string | null; cost_cents: number }>;
    if (rows.length === 0) continue;
    const matchedIds = rows.map((r) => String(r.id));
    const matchedPh = matchedIds.map(() => '?').join(',');
    for (const row of rows) {
      if (Number(row.cost_cents ?? 0) > 0) preserveMessageSpend(sql, String(row.id));
    }
    sql.prepare(`DELETE FROM messages_meta WHERE id IN (${matchedPh})`).run(...matchedIds);
    // Keep the side lookup compact without paying a per-row delete trigger.
    sql.prepare(`DELETE FROM message_issue_refs WHERE message_id IN (${matchedPh})`).run(...matchedIds);
    sql.prepare(`DELETE FROM deliverables WHERE message_id IN (${matchedPh})`).run(...matchedIds);
    sql.prepare(`DELETE FROM view_entries WHERE entry_id IN (${matchedPh})`).run(...matchedIds);
    // Drop only unshared trace references. The CAS collector owns blob disposal.
    // Split OR into two NOT EXISTS clauses so SQLite uses idx_view_entries_trace_id
    // and idx_view_entries_entry_id without scanning view_entries.
    const traceCandidates: string[] = [];
    const seenTraces = new Set<string>();
    for (const row of rows) {
      if (typeof row.trace_id === 'string' && row.trace_id && !seenTraces.has(row.trace_id)) {
        seenTraces.add(row.trace_id);
        traceCandidates.push(row.trace_id);
      }
      const stepsId = 'steps:' + String(row.id);
      if (!seenTraces.has(stepsId)) {
        seenTraces.add(stepsId);
        traceCandidates.push(stepsId);
      }
    }
    if (traceCandidates.length > 0) {
      for (let traceOffset = 0; traceOffset < traceCandidates.length; traceOffset += TRACE_DELETE_BATCH_SIZE) {
        const traceChunk = traceCandidates.slice(traceOffset, traceOffset + TRACE_DELETE_BATCH_SIZE);
        const tracePh = traceChunk.map(() => '?').join(',');
        sql.prepare(`DELETE FROM trace_index WHERE id IN (${tracePh})
          AND NOT EXISTS (SELECT 1 FROM messages_meta WHERE trace_id=trace_index.id)
          AND NOT EXISTS (SELECT 1 FROM view_entries WHERE trace_id IS NOT NULL AND trace_id=trace_index.id)
          AND NOT EXISTS (SELECT 1 FROM view_entries WHERE entry_id=trace_index.id)`)
          .run(...traceChunk);
      }
    }
    sql.prepare(`DELETE FROM search_edges WHERE src_kind='message' AND src_id IN (${matchedPh})`).run(...matchedIds);
    sql.prepare(`DELETE FROM search_edges WHERE dst_kind='message' AND dst_id IN (${matchedPh})`).run(...matchedIds);
    sql.prepare(`DELETE FROM sync_actions WHERE entity_type='message' AND entity_id IN (${matchedPh})`).run(...matchedIds);
    // Preserve one delete action per message while avoiding 500 individual
    // prepare/run calls on the hot path.
    for (let syncOffset = 0; syncOffset < matchedIds.length; syncOffset += SYNC_INSERT_BATCH_SIZE) {
      const syncChunk = matchedIds.slice(syncOffset, syncOffset + SYNC_INSERT_BATCH_SIZE);
      const syncValues = syncChunk.map(() => '(?, ?, ?, ?, ?)').join(',');
      const syncParams = syncChunk.flatMap((id) => [now, 'message', id, 'delete', '{}']);
      sql.prepare(`INSERT INTO sync_actions (ts, entity_type, entity_id, op, payload) VALUES ${syncValues}`)
        .run(...syncParams);
    }
    removed += matchedIds.length;
  }
  return removed;
}

export function removeMessageInTx(sql: KernelDb['raw'], now: number, id: string): boolean {
  return removeMessagesInTx(sql, now, [id]) > 0;
}
