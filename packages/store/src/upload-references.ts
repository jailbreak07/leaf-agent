import type { DatabaseSync, StatementSync } from 'node:sqlite';

type ReferenceStatement = Pick<StatementSync, 'get'>;

const statementByDb = new WeakMap<DatabaseSync, ReferenceStatement>();

function referenceStatement(db: DatabaseSync): ReferenceStatement {
  const existing = statementByDb.get(db);
  if (existing) return existing;
  const statement = db.prepare(`
    SELECT 1
    FROM (
      SELECT body AS text FROM issues
      UNION ALL SELECT meta AS text FROM issues
      UNION ALL SELECT summary AS text FROM messages_meta
      UNION ALL SELECT meta AS text FROM messages_meta
      UNION ALL SELECT payload AS text FROM inbox
    )
    WHERE instr(COALESCE(text, ''), ?) > 0
    LIMIT 1
  `);
  statementByDb.set(db, statement);
  return statement;
}

/**
 * Returns whether an uploaded id is present in persisted issue, message, or
 * inbox content. The metadata columns contain the structured attachment lists,
 * while body and summary also cover Markdown links persisted by older clients.
 * A caller that cannot read the database should fail closed and preserve the
 * file rather than treating an unavailable reference check as proof of absence.
 */
export function isUploadReferenced(db: DatabaseSync, id: string): boolean {
  const clean = id.trim();
  if (!clean) return true;
  const needles = new Set([
    clean,
    `/api/files/${clean}`,
    `/api/images/${clean}`,
    `/api/attachments/${clean}`,
    encodeURIComponent(clean),
  ]);
  try {
    const stmt = referenceStatement(db);
    for (const needle of needles) {
      if (stmt.get(needle) !== undefined) return true;
    }
    return false;
  } catch {
    return true;
  }
}
