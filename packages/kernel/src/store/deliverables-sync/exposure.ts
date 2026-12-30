import type { DatabaseSync } from 'node:sqlite';
import { ownerInboxSqlPredicate } from '../../../../store/src/index.ts';
import { extractEmbeddedIssueIds, extractInboxTextFromPayloadStr } from './links.ts';

export const NON_HUMAN_INBOX_KINDS_SQL =
  `'alarm', 'idle_sweep', 'discovery_hint', 'wait.satisfied', 'issue.read', 'settings.update', 'dream', 'compact'`;

export const ISSUE_DIRECT_EXPOSURE_SQL = `owner_exposed_at IS NOT NULL
  OR (json_valid(meta) AND (
    LOWER(TRIM(COALESCE(CAST(json_extract(meta, '$.decidedBy') AS TEXT), ''))) IN ('user', 'owner')
  ))`;

export const SYNC_ACTION_EXPOSURE_SQL = `entity_type = 'issue'
  AND json_valid(payload)
  AND (
    json_extract(payload, '$.ownerExposedAt') IS NOT NULL
  )`;

/**
 * Strict Front-Stage Human-Exposure Gate ([BLOCKING-1]):
 * An issue counts as human-exposed iff ANY of these objective DB facts hold:
 *  - `issues.owner_exposed_at IS NOT NULL`
 *  - `issues.meta` proves prior user handoff/decision (`decidedBy = 'user'`)
 *  - Historical `sync_actions` shows the issue was ever assigned to `'user'`
 *  - Historical `inbox` shows an Owner `issue_say` (`user`/`owner`/`im:*`) or outbound `issue_say` to `'user'`
 *  - Historical outbound `inbox` (`target_actor_id = 'user'`) embedded the issue (outside code blocks)
 */
export function isIssueHumanExposed(
  db: DatabaseSync,
  issueId: string,
): boolean {
  const normId = issueId.trim().toUpperCase();
  if (!normId) return false;

  if (db.prepare(`SELECT 1 FROM issues WHERE id = ? AND (${ISSUE_DIRECT_EXPOSURE_SQL})`).get(normId)) return true;

  const syncHit = db
    .prepare(
      `SELECT 1 FROM sync_actions
       WHERE entity_id = ?
         AND ${SYNC_ACTION_EXPOSURE_SQL}
       LIMIT 1`,
    )
    .get(normId);
  if (syncHit) return true;

  const ownerSayHit = db
    .prepare(
      `SELECT 1 FROM inbox
       WHERE ref_id = ?
         AND kind = 'issue_say'
         AND (target_actor_id = 'user' OR ${ownerInboxSqlPredicate()})
       LIMIT 1`,
    )
    .get(normId);
  if (ownerSayHit) return true;

  const embedCandidates = db
    .prepare(
      `SELECT payload FROM inbox
       WHERE target_actor_id = 'user'
         AND instr(payload, '![[') > 0
         AND kind NOT IN (${NON_HUMAN_INBOX_KINDS_SQL})
         AND instr(UPPER(payload), ?) > 0`,
    )
    .all(`![[${normId}`) as Array<{ payload: string }>;
  for (const row of embedCandidates) {
    const text = extractInboxTextFromPayloadStr(row.payload);
    if (extractEmbeddedIssueIds(text).includes(normId)) {
      return true;
    }
  }

  return false;
}

/**
 * Batch-collects the subset of `candidateIssueIds` (or all issues when omitted)
 * that satisfy the strict front-stage human-exposure gate.
 */
export function collectHumanExposedIssueIds(
  db: DatabaseSync,
  candidateIssueIds?: ReadonlySet<string>,
): Set<string> {
  const exposed = new Set<string>();
  const want = (id: string): boolean => !candidateIssueIds || candidateIssueIds.has(id);

  // 1. Direct `issues` facts
  for (const raw of db.prepare(`SELECT id FROM issues WHERE ${ISSUE_DIRECT_EXPOSURE_SQL}`).iterate()) {
    const id = String((raw as { id: string }).id).toUpperCase();
    if (want(id)) exposed.add(id);
  }

  // 2. Historical `sync_actions` facts
  for (const raw of db
    .prepare(`SELECT DISTINCT entity_id FROM sync_actions WHERE ${SYNC_ACTION_EXPOSURE_SQL}`)
    .iterate()) {
    const id = String((raw as { entity_id: string }).entity_id).toUpperCase();
    if (want(id)) exposed.add(id);
  }

  // 3. Owner `issue_say` or outbound user `issue_say`
  for (const raw of db
    .prepare(
      `SELECT DISTINCT ref_id FROM inbox
       WHERE ref_id IS NOT NULL
         AND kind = 'issue_say'
         AND (target_actor_id = 'user' OR ${ownerInboxSqlPredicate()})`,
    )
    .iterate()) {
    const id = String((raw as { ref_id: string }).ref_id).toUpperCase();
    if (/^I\d+$/.test(id) && want(id)) exposed.add(id);
  }

  // 4. Outbound `inbox` (`target_actor_id = 'user'`) embedding an issue
  for (const raw of db
    .prepare(
      `SELECT payload FROM inbox
       WHERE target_actor_id = 'user'
         AND kind NOT IN (${NON_HUMAN_INBOX_KINDS_SQL})
         AND instr(payload, '![[') > 0`,
    )
    .iterate()) {
    const text = extractInboxTextFromPayloadStr((raw as { payload: string }).payload);
    for (const embeddedId of extractEmbeddedIssueIds(text)) {
      if (want(embeddedId)) exposed.add(embeddedId);
    }
  }

  return exposed;
}

/**
 * Retroactively latches `human_exposed_at` on an issue's current front-stage deliverables
 * (`message_id NOT LIKE 'inbox:%' AND removed_from_source = 0`), preserving any earlier
 * latch timestamp via `COALESCE(human_exposed_at, ?)`.
 */
export function latchIssueFrontStageDeliverablesExposedInTx(
  db: DatabaseSync,
  issueId: string,
  exposedAt: number,
): number {
  const normId = issueId.trim().toUpperCase();
  if (!normId || !Number.isFinite(exposedAt) || exposedAt <= 0) return 0;
  const res = db
    .prepare(
      `UPDATE deliverables
       SET human_exposed_at = COALESCE(human_exposed_at, ?)
       WHERE source_kind = 'issue'
         AND source_id = ?
         AND message_id NOT LIKE 'inbox:%'
         AND removed_from_source = 0
         AND human_exposed_at IS NULL`,
    )
    .run(exposedAt, normId);
  return Number(res.changes ?? 0);
}
