import { ReadOnlyStoreContext, SearchReadOnlyQueries } from '../../store/src/index.ts';
import type { KernelDb } from '../src/store/db.ts';

export function searchHits(db: KernelDb, scope: string, query: string, limit = 50) {
  const ctx = new ReadOnlyStoreContext({ db: db.raw, dbPath: db.dbPath });
  return new SearchReadOnlyQueries(ctx).search(query, limit, scope, { disableGraph: true }).hits;
}
