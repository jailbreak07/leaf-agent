import type { DatabaseSync } from 'node:sqlite';
import { hasTable } from './db.ts';

// A promotion can occur while an old turn of this very actor is still
// running (A -> B -> A). Never transfer authority into that attempt.
export function activeLeadIssues(db: DatabaseSync, actorId: string): Map<string, number> {
  if (!hasTable(db, 'actor_issue_sessions')) return new Map();
  const rows = db.prepare(`SELECT i.id, i.lead_epoch FROM issues i
    JOIN actor_issue_sessions b ON b.issue_id=i.id AND b.actor_id=i.lead_actor_id
    JOIN actors a ON a.id=b.actor_id
    WHERE i.lead_actor_id=? AND b.role='lead' AND a.kind='worker'
      AND a.status IN ('idle','running','waiting') AND a.model IS b.bound_model AND a.work_dir IS b.bound_work_dir
      AND NOT EXISTS (SELECT 1 FROM turn_attempts t WHERE t.actor_id=a.id
        AND t.status='running' AND t.attempt_id=b.fenced_attempt)`).all(actorId);
  return new Map(rows.map(row => [String(row.id), Number(row.lead_epoch)]));
}

// A legacy "closed" status alone is ambiguous. Only the last actor event can
// prove an idle close. Held expiry also used retention_gc, with a reapReason.
export const PROVEN_IDLE_CLOSE = `
  SELECT a.id, s.ts
  FROM actors a JOIN sync_actions s ON s.seq = (
    SELECT seq FROM sync_actions
    WHERE entity_type = 'actor' AND entity_id = a.id ORDER BY seq DESC LIMIT 1
  )
  WHERE a.kind = 'worker' AND a.status = 'closed' AND a.hold_reason IS NULL
    AND a.updated_at <= s.ts AND s.op = 'upsert' AND json_valid(s.payload)
    AND json_extract(s.payload, '$.status') = 'closed'
    AND json_extract(s.payload, '$.reapedBy') = 'retention_gc'
    AND json_extract(s.payload, '$.reapReason') IS NULL
`;

// Both the read projection and the kernel's guarded revival refer to
// the worker as "a". Archival revival additionally restores its window.
export const RESUMABLE_ISSUE_SESSION_SQL = `a.status IN ('closed','exited') AND a.hold_reason IS NULL
  AND NOT EXISTS (SELECT 1 FROM turn_attempts t WHERE t.actor_id=a.id AND t.status='running')
  AND NOT EXISTS (SELECT 1 FROM worktree_leases w WHERE w.actor_id=a.id AND w.status IN ('active','waiting_node'))
  AND (EXISTS (SELECT 1 FROM view_entries v WHERE v.actor_id=a.id AND v.active=1)
    OR EXISTS (SELECT 1 FROM messages_meta m WHERE m.actor_id=a.id AND m.role='assistant'
      AND json_valid(m.meta) AND length(coalesce(json_extract(m.meta,'$.externalSessionId'),
        json_extract(m.meta,'$.conversationId'),json_extract(m.meta,'$.agySessionId')))>0)
    OR (a.status='closed' AND (EXISTS (SELECT 1 FROM idle_worker_archives ar WHERE ar.actor_id=a.id)
      OR EXISTS (SELECT 1 FROM (${PROVEN_IDLE_CLOSE}) proof WHERE proof.id=a.id))))`;
