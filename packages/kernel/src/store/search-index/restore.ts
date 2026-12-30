import { DatabaseSync } from 'node:sqlite';
import { getStmts } from './statements.ts';
import { preExtractDeliverableBodyFromDisk, type PreExtractedDeliverableBody, type DeliverableDbRow, toDeliverableIndexRow } from './deliverable-io.ts';
import { indexDeliverableInTx, type DeliverableIndexInput } from './deliverables.ts';
import { runChunkInTx } from './utils.ts';
export function reindexRestoredReports(db: DatabaseSync, root: string, paths: string[]): void {
  const stmts = getStmts(db);
  const pending = db.prepare('UPDATE deliverables SET content_mtime = NULL WHERE rowid = ?');
  const batch: DeliverableIndexInput[] = [];
  const flush = () => {
    runChunkInTx(db, () => {
      for (const row of batch) indexDeliverableInTx(db, row);
    });
    batch.length = 0;
  };
  for (const file of paths) {
    const canonical = stmts.selCanonicalDeliverableRowid.get(file);
    if (!canonical) continue;
    const row = stmts.selDeliverableRowByRowid?.get(canonical.rowid) as unknown as DeliverableDbRow | undefined;
    if (!row) continue;
    const body = preExtractDeliverableBodyFromDisk(file, { workspaceRoots: [root] });
    if (body) batch.push(toDeliverableIndexRow(row, body));
    else pending.run(row.rowid); // Allow the normal startup backfill to retry a failed read.
    if (batch.length >= 100) flush();
  }
  if (batch.length) flush();
}

