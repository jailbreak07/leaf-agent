import type { DatabaseSync } from 'node:sqlite';
import { getCachedPreparedStatement, sqlPlaceholders } from '../db.ts';
import {
  hydrateDeliverableSearchHits,
  hydrateIssueSearchHits,
  isSystemPinMemoryNoteRow,
  mapInboxSearchHit,
  mapMessageSearchHit,
} from '../gateway-search/hit-mappers.ts';
import {
  INBOX_BASE_WHERE,
  INBOX_COLS,
  MSG_BASE_WHERE,
  MSG_COLS,
} from '../gateway-search/sql-and-statements.ts';
import type {
  DeferSnippetFn,
  RawInboxSearchRow,
  RawMessageSearchRow,
  RoFindHit,
} from '../gateway-search/types.ts';
import { canActorReadSystemPinNoteMeta, type ActorVisibilityScope } from '../queries.ts';
import { MAX_GRAPH_NEIGHBORS, type NeighborScoreEntry } from './types.ts';

/**
 * Ranks top neighbors with a fixed page-invariant cap (`MAX_GRAPH_NEIGHBORS`) so
 * RRF scores and cursor pagination remain 100% stable, then batch-hydrates issues,
 * notes/compacts, deliverables, and inbox rows under actor visibility and `asOfTs` rules.
 */
export function hydrateRankedNeighbors(params: {
  db: DatabaseSync;
  neighborScores: ReadonlyMap<string, NeighborScoreEntry>;
  rootId: string;
  deferSnippet: DeferSnippetFn;
  visibleIds: readonly string[] | null;
  allowNotes: boolean;
  allowMemories: boolean;
  isScoped: boolean;
  actorScope: ActorVisibilityScope | null;
  asOfTs?: number;
  includeInvalidated?: boolean;
  liveNowMs: number;
}): RoFindHit[] {
  const {
    db,
    neighborScores,
    rootId,
    deferSnippet,
    visibleIds,
    allowNotes,
    allowMemories,
    isScoped,
    actorScope,
    asOfTs,
    includeInvalidated,
    liveNowMs,
  } = params;

  const rankedNeighbors = [...neighborScores.values()]
    .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id))
    .slice(0, MAX_GRAPH_NEIGHBORS);

  const needIssueIds: string[] = [];
  const needNoteIds: string[] = [];
  const needDelivPaths: string[] = [];
  const needInboxSeqs: number[] = [];
  for (const n of rankedNeighbors) {
    if (n.kind === 'issue') needIssueIds.push(n.id);
    else if (n.kind === 'note') needNoteIds.push(n.id);
    else if (n.kind === 'deliverable') needDelivPaths.push(n.id);
    else if (n.kind === 'inbox') {
      const m = /^inbox:(\d+)$/.exec(n.id);
      if (m) needInboxSeqs.push(Number.parseInt(m[1]!, 10));
    }
  }

  const hydratedByKey = new Map<string, RoFindHit>();

  hydrateIssueSearchHits(db, needIssueIds, rootId, deferSnippet, hydratedByKey, asOfTs);

  if (needNoteIds.length > 0) {
    const stmt = getCachedPreparedStatement(
      db,
      `SELECT ${MSG_COLS} FROM messages_meta WHERE id IN (${sqlPlaceholders(needNoteIds.length)}) AND kind IN ('note', 'compact') AND ${MSG_BASE_WHERE}`,
    );
    if (stmt) {
      const rows = stmt.all(...needNoteIds) as unknown as RawMessageSearchRow[];
      for (const m of rows) {
        if (asOfTs !== undefined && Number(m.created_at ?? 0) > asOfTs) continue;
        if (
          !allowNotes &&
          allowMemories &&
          !isSystemPinMemoryNoteRow(m, { asOfTs, includeInvalidated }, liveNowMs)
        ) {
          continue;
        }
        if (isScoped && actorScope) {
          if (m.kind === 'compact') {
            if (visibleIds !== null && !visibleIds.includes(m.actor_id)) {
              continue;
            }
          } else if (!canActorReadSystemPinNoteMeta(m, actorScope)) {
            continue;
          }
        }
        hydratedByKey.set(`note:${m.id}`, mapMessageSearchHit(m, rootId, deferSnippet));
      }
    }
  }

  hydrateDeliverableSearchHits(db, needDelivPaths, rootId, deferSnippet, hydratedByKey, {
    asOfTs,
    includeInvalidated,
  });

  if (needInboxSeqs.length > 0 && (visibleIds === null || visibleIds.length > 0)) {
    const ph = sqlPlaceholders(needInboxSeqs.length);
    const visPh = visibleIds ? sqlPlaceholders(visibleIds.length) : '';
    const sql = visibleIds
      ? `SELECT ${INBOX_COLS} FROM inbox WHERE seq IN (${ph}) AND ${INBOX_BASE_WHERE} AND (target_actor_id IN (${visPh}) OR sender_id IN (${visPh}))`
      : `SELECT ${INBOX_COLS} FROM inbox WHERE seq IN (${ph}) AND ${INBOX_BASE_WHERE}`;
    const stmt = getCachedPreparedStatement(db, sql);
    if (stmt) {
      const bindParams = visibleIds
        ? [...needInboxSeqs, ...visibleIds, ...visibleIds]
        : needInboxSeqs;
      const rows = stmt.all(...bindParams) as unknown as RawInboxSearchRow[];
      for (const ib of rows) {
        if (asOfTs !== undefined && Number(ib.created_at ?? 0) > asOfTs) continue;
        hydratedByKey.set(`inbox:inbox:${ib.seq}`, mapInboxSearchHit(ib, rootId, deferSnippet));
      }
    }
  }

  const graphItems: RoFindHit[] = [];
  for (const n of rankedNeighbors) {
    const hit = hydratedByKey.get(`${n.kind}:${n.id}`);
    if (hit) graphItems.push(hit);
  }
  return graphItems;
}
