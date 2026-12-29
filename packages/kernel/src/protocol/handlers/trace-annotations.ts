import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { redactSecrets } from '../../../../platform/src/index.ts';
import {
  annotationSections, annotationSeverities, listTraceTurns, type TraceAnnotation, type TraceAnnotationInput,
} from '../../../../store/src/index.ts';
import { makeCodedError, makeInvalidParams } from './handler-context.ts';

function field(value: unknown, name: string, max: number): string {
  if (typeof value !== 'string' || value.length > max || !value.trim() || value.includes('\0')) {
    throw makeInvalidParams(`Invalid annotation ${name}`);
  }
  return value.trim();
}

export function createTraceAnnotation(db: DatabaseSync, input: TraceAnnotationInput): TraceAnnotation {
  if (!input || !annotationSections.includes(input.section) || !annotationSeverities.includes(input.severity)) {
    throw makeInvalidParams('Invalid annotation section or severity');
  }
  if (!Array.isArray(input.evidence_refs) || input.evidence_refs.length > 64) {
    throw makeInvalidParams('Invalid annotation evidence_refs');
  }
  const actor_id = field(input.actor_id, 'actor_id', 256);
  const message_id = field(input.message_id, 'message_id', 1024);
  const turn = listTraceTurns(db, { actorId: actor_id, messageId: message_id })[0];
  if (!turn) throw makeCodedError('NOT_FOUND', 'Trace turn not found for actor');
  const issue_id = input.issue_id == null
    ? (turn.issueIds.length === 1 ? turn.issueIds[0]! : null)
    : field(input.issue_id, 'issue_id', 128);
  if (issue_id && !turn.issueIds.includes(issue_id)) throw makeInvalidParams('Issue does not belong to this turn');
  const row: TraceAnnotation = {
    id: randomUUID(), actor_id, message_id, issue_id, section: input.section, severity: input.severity,
    tag: redactSecrets(field(input.tag, 'tag', 120)), summary: redactSecrets(field(input.summary, 'summary', 4096)),
    evidence_refs: input.evidence_refs.map(ref => redactSecrets(field(ref, 'evidence_ref', 1024))),
    created_by: input.created_by === 'trace-xray' ? 'trace-xray' : 'owner', created_at: Date.now(),
  };
  db.prepare(`INSERT INTO trace_annotations
    (id,actor_id,message_id,issue_id,section,severity,tag,summary,evidence_refs,created_by,created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(
    row.id, actor_id, message_id, issue_id, row.section, row.severity, row.tag, row.summary,
    JSON.stringify(row.evidence_refs), row.created_by, row.created_at,
  );
  return row;
}

export function deleteTraceAnnotation(db: DatabaseSync, id: string) {
  const result = db.prepare('DELETE FROM trace_annotations WHERE id=?').run(field(id, 'id', 128));
  if (!result.changes) throw makeCodedError('NOT_FOUND', 'Trace annotation not found');
  return { deleted: true };
}
