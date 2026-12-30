import { setImmediate as yieldLoop } from 'node:timers/promises';
import { activeTraceSql, PROTECTED_TRACE_SQL, type CasWriteGuard, type CasWriter } from './cas-gc-index.ts';
import type { KernelDb } from './db.ts';

export interface QuotaFile {
  fullPath: string;
  size: number;
  mtimeMs: number;
  ctimeMs: number;
}

interface Group {
  sha256: string;
  files: QuotaFile[];
  bytes: number;
  rowCount: number;
  remainingRefs: number;
  selected: boolean;
}

interface Candidate {
  id: string;
  sortTs: number;
  groups: Group[];
  context: boolean;
}

const PAGE_SIZE = 128;

export async function planQuota(
  db: KernelDb, files: Map<string, QuotaFile[]>, excluded: Set<string>, bytesToFree: number,
) {
  // Read each alias once. Keyset pages also bound work for one very common
  // digest. Never suspend with a SQLite iterator holding a read transaction.
  const aliases = db.raw.prepare(`SELECT rowid AS rid, id, created_at, (${PROTECTED_TRACE_SQL}) AS protected
    FROM trace_index t WHERE sha256 = ? AND rowid > ? ORDER BY rowid LIMIT ?`);
  const groups = new Map<string, Group>();
  const candidates: Candidate[] = [];
  let deadline = performance.now() + 3;
  for (const [sha256, blobs] of files) {
    if (performance.now() >= deadline) {
      await yieldLoop();
      deadline = performance.now() + 3;
    }
    let rowCount = 0;
    let latest = 0;
    let rid = -Infinity;
    let protectedBlob = false;
    for (;;) {
      const rows = aliases.all(sha256, rid, PAGE_SIZE);
      for (const row of rows) {
        if (excluded.has(String(row.id))) continue;
        if (row.protected) {
          protectedBlob = true;
          break;
        }
        latest = Math.max(latest, Number(row.created_at));
        rowCount++;
      }
      if (protectedBlob || rows.length < PAGE_SIZE) break;
      rid = Number(rows.at(-1)!.rid);
      await yieldLoop();
    }
    if (!protectedBlob && rowCount) {
      const group = {
        sha256, files: blobs, bytes: blobs.reduce((sum, b) => sum + b.size, 0),
        rowCount, remainingRefs: 0, selected: false,
      };
      groups.set(sha256, group);
      candidates.push({ id: sha256, sortTs: latest || blobs[0]!.mtimeMs, groups: [group], context: false });
    }
  }

  // Visit each owner's edges in primary-key order, even across page breaks.
  // One protected manifest member disqualifies the entire turn. Counting
  // every edge (including ineligible owners) protects shared prompts.
  const context = db.raw.prepare(`
    SELECT r.message_id, r.sha256, m.created_at,
      (m.id IS NULL OR ${activeTraceSql('m.id')}
        OR (t.id IS NOT NULL AND (${PROTECTED_TRACE_SQL}))) AS protected
    FROM trace_context_refs r
    LEFT JOIN messages_meta m ON m.id = r.message_id
    LEFT JOIN trace_index t ON t.id = 'context:' || r.sha256
    WHERE (r.message_id, r.sha256) > (?, ?)
    ORDER BY r.message_id, r.sha256 LIMIT ?`);
  let lastId = '';
  let lastSha = '';
  let turn: Candidate | undefined;
  let blocked = false;
  const finishTurn = () => {
    if (!blocked && turn?.groups.length) candidates.push(turn);
  };
  for (;;) {
    const rows = context.all(lastId, lastSha, PAGE_SIZE);
    for (const row of rows) {
      const id = String(row.message_id);
      if (!turn || lastId !== id) {
        finishTurn();
        turn = { id, sortTs: Number(row.created_at), groups: [], context: true };
        blocked = false;
      }
      lastId = id;
      lastSha = String(row.sha256);
      if (row.protected) blocked = true;
      const group = groups.get(lastSha);
      if (group) {
        group.remainingRefs++;
        turn.groups.push(group);
      }
    }
    if (rows.length < PAGE_SIZE) break;
    await yieldLoop();
  }
  finishTurn();

  await yieldLoop();
  candidates.sort((a, b) => a.sortTs - b.sortTs || a.id.localeCompare(b.id));
  const selected: Group[] = [];
  const turns: Candidate[] = [];
  for (const candidate of candidates) {
    if (bytesToFree <= 0) break;
    if (candidate.context) turns.push(candidate);
    for (const group of candidate.groups) {
      if (candidate.context) group.remainingRefs--;
      if (group.remainingRefs || group.selected) continue;
      group.selected = true;
      selected.push(group);
      bytesToFree -= group.bytes;
    }
  }
  // A turn whose entire content is still shared cannot save any space.
  return { selected, turns: turns.filter(t => t.groups.some(g => g.selected)) };
}

export async function evictQuotaRows(
  db: KernelDb, write: CasWriter, guard: CasWriteGuard, limit: number,
  plan: Awaited<ReturnType<typeof planQuota>>,
) {
  // A queue callback may be retried after rollback. Advance the cursor and
  // account for changes only when the whole transaction actually commits.
  async function batches<T>(items: T[], apply: (item: T, budget: number) => number, split = false) {
    let offset = 0;
    let total = 0;
    while (offset < items.length) {
      await yieldLoop();
      const result = await write(() => {
        const deadline = performance.now() + 3;
        let deleted = 0;
        let i = offset;
        do {
          deleted += apply(items[i]!, limit - deleted);
          if (!split || deleted < limit) i++;
        } while (i < items.length && i - offset < limit && deleted < limit && performance.now() < deadline);
        return { i, deleted };
      });
      offset = result.i;
      total += result.deleted;
    }
    return total;
  }

  // trace_context_release drops context:<sha> with the last reference.
  // Recheck the entire turn *before* firing that trigger, inside the writer.
  const mark = db.raw.prepare(`UPDATE messages_meta AS m
    SET meta = json_set(meta, '$.detailsReclaimed', 1)
    WHERE m.id = ? AND m.created_at = ? AND json_valid(m.meta) AND json_type(m.meta) = 'object'
      AND NOT (${activeTraceSql('m.id')})
      AND NOT EXISTS (
        SELECT 1 FROM trace_context_refs r
        LEFT JOIN trace_index t ON t.id = 'context:' || r.sha256
        WHERE r.message_id = m.id AND (
          EXISTS (SELECT 1 FROM ${guard.name} g WHERE g.sha256 = r.sha256)
          OR (t.id IS NOT NULL AND (${PROTECTED_TRACE_SQL}))
        )
      )`);
  const release = db.raw.prepare('DELETE FROM trace_context_refs WHERE message_id = ?');
  const changes = db.raw.prepare('SELECT total_changes() AS n');
  const released = await batches(plan.turns, turn => {
    if (!mark.run(turn.id, turn.sortTs).changes) return 0;
    const before = Number(changes.get()!.n);
    const direct = Number(release.run(turn.id).changes);
    return Number(changes.get()!.n) - before - direct;
  });

  // The protection scan already covered every alias. Revalidate the small
  // delta since the sweep started once per digest, not once per deleted row.
  const evict = db.raw.prepare(`DELETE FROM trace_index WHERE rowid IN (
    SELECT rowid FROM trace_index WHERE sha256 = $sha AND pinned = 0
      AND NOT EXISTS (SELECT 1 FROM ${guard.name} WHERE sha256 = $sha)
      AND NOT EXISTS (SELECT 1 FROM trace_context_refs WHERE sha256 = $sha)
    LIMIT $limit
  )`);
  const deleted = await batches(plan.selected, (group, budget) =>
    Number(evict.run({ $sha: group.sha256, $limit: budget }).changes), true);
  return released + deleted;
}
