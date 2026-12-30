import { DatabaseSync } from 'node:sqlite';
export function runChunkInTx(raw: DatabaseSync, fn: () => void): void {
  if (raw.isTransaction) { fn(); return; }
  raw.exec('BEGIN IMMEDIATE');
  try { fn(); raw.exec('COMMIT'); } catch (err) { try { raw.exec('ROLLBACK'); } catch {} throw err; }
}
