import type { DatabaseSync } from 'node:sqlite';
import type { DetectedEntityId } from '../../../platform/src/index.ts';
import { getCachedPreparedStatement, prepareInboxQuery } from '../db.ts';
import {
  collectDeliverableWorkspaceRoots,
  readBoundedDeliverableSnippetBody,
} from '../deliverable-snippet.ts';
import {
  MESSAGES_META_FTS_CONTENT_MAX_CHARS,
  MESSAGES_META_FTS_SUMMARY_MAX_CHARS,
  MESSAGES_META_FTS_TAIL_WHERE,
  messageMetaFtsSourceTexts,
} from '../inbox-search.ts';
import {
  extractFeedText,
  safeParseJsonOrEmpty,
  type RawIssueProjectionRow,
} from '../record-helpers.ts';
import {
  extractMessageDisplayText,
  isSystemPinMemoryNoteRow,
  loadDeliverableExcerpts,
} from './hit-mappers.ts';
import { INBOX_COLS, ISSUE_COLS, MSG_BASE_WHERE, MSG_COLS } from './sql-and-statements.ts';
import type {
  RawDeliverableSearchRow,
  RawInboxSearchRow,
  RawMessageSearchRow,
  RoFindHit,
  SearchQueryOptions,
} from './types.ts';

export interface FixedRowMatchers {
  readonly fixedNeedleLower: string;
  readonly fixedNeedleCaseInvariant: boolean;
  readonly matchesFixedText: (text: string | null | undefined, start?: number) => boolean;
  readonly matchesFixedIssueRow?: (r: RawIssueProjectionRow) => boolean;
  readonly matchesFixedInboxRow?: (ib: RawInboxSearchRow) => boolean;
  readonly matchesFixedMessageRow?: (m: RawMessageSearchRow) => boolean;
  readonly matchesFixedDeliverableRow?: (d: RawDeliverableSearchRow) => boolean;
  readonly prepareDeliverableBatch?: (rows: readonly RawDeliverableSearchRow[]) => void;
  readonly deferredFixedDeliverablePending: Map<string, string> | null;
}

export function createFixedRowMatchers(
  db: DatabaseSync,
  fixedMode: boolean,
  effectiveRawQuery: string,
  opts: SearchQueryOptions,
  deferFixedDeliverableDiskCheck: boolean,
): FixedRowMatchers {
  const fixedNeedleLower = fixedMode ? effectiveRawQuery.toLowerCase() : '';
  const fixedNeedleCaseInvariant = fixedMode && fixedNeedleLower === effectiveRawQuery.toUpperCase();
  const matchesFixedText = (text: string | null | undefined, start = 0): boolean => {
    if (!fixedMode) return true;
    if (!text || text.length < fixedNeedleLower.length) return false;
    return fixedNeedleCaseInvariant
      ? text.includes(fixedNeedleLower, start)
      : text.toLowerCase().includes(fixedNeedleLower, start);
  };
  const matchesFixedIssueRow = fixedMode
    ? (r: RawIssueProjectionRow): boolean => {
        if (matchesFixedText(r.id) || matchesFixedText(r.title) || matchesFixedText(r.body)) {
          return true;
        }
        const closeStmt = getCachedPreparedStatement(
          db,
          `SELECT summary FROM issue_close_events WHERE issue_id = ? AND summary != ''`,
        );
        if (closeStmt) {
          try {
            const closeRows = closeStmt.all(r.id) as Array<{ summary?: string | null }>;
            for (const cr of closeRows) {
              if (matchesFixedText(cr.summary)) return true;
            }
          } catch {
            // ignore on legacy DBs without issue_close_events
          }
        }
        return false;
      }
    : undefined;
  const matchesFixedInboxRow = fixedMode
    ? (ib: RawInboxSearchRow): boolean => {
        const text = extractFeedText(safeParseJsonOrEmpty(ib.payload));
        if (matchesFixedText(text)) return true;
        if (matchesFixedText(ib.ref_id) || matchesFixedText(ib.sender_id) || matchesFixedText(ib.target_actor_id) || matchesFixedText(ib.kind)) {
          return true;
        }
        return !text && matchesFixedText(ib.payload);
      }
    : undefined;
  const matchesFixedMessageRow = fixedMode
    ? (m: RawMessageSearchRow): boolean => {
        if (
          matchesFixedText(m.id) ||
          matchesFixedText(m.summary) ||
          matchesFixedText(extractMessageDisplayText(m)) ||
          matchesFixedText(m.actor_id)
        ) {
          return true;
        }
        if (m.kind !== 'note' && matchesFixedText(m.kind)) return true;
        const meta = safeParseJsonOrEmpty(m.meta) as Record<string, unknown>;
        return typeof meta.topic === 'string' && matchesFixedText(meta.topic);
      }
    : undefined;
  let cachedDelivRoots: string[] | undefined;
  const deferredFixedDeliverablePending =
    fixedMode && deferFixedDeliverableDiskCheck ? new Map<string, string>() : null;
  const matchesDeliverableMetadata = (d: RawDeliverableSearchRow) =>
    matchesFixedText(d.title) || matchesFixedText(d.file_name) || matchesFixedText(d.file_path) ||
    matchesFixedText(d.source_id) || matchesFixedText(d.from_actor);
  let fixedExcerpts = new Map<RawDeliverableSearchRow, string | null>();
  const matchesFixedDeliverableRow = fixedMode
    ? (d: RawDeliverableSearchRow): boolean => {
        if (matchesDeliverableMetadata(d) || matchesFixedText(fixedExcerpts.get(d))) return true;
        if (deferredFixedDeliverablePending) {
          const hitKey = `deliverable:${d.source_kind}:${d.source_id}:${d.file_n}`;
          deferredFixedDeliverablePending.set(hitKey, d.file_path);
          return true;
        }
        if (cachedDelivRoots === undefined) {
          cachedDelivRoots = collectDeliverableWorkspaceRoots(db, {
            extraRoots: opts.extraRoots,
            env: opts.env,
          });
        }
        const diskBody = readBoundedDeliverableSnippetBody(d.file_path, {
          workspaceRoots: cachedDelivRoots,
        });
        return matchesFixedText(diskBody);
      }
    : undefined;
  const prepareDeliverableBatch = fixedMode
    ? (rows: readonly RawDeliverableSearchRow[]) => {
        fixedExcerpts = loadDeliverableExcerpts(db, rows.filter(d => !matchesDeliverableMetadata(d)));
      }
    : undefined;

  return {
    fixedNeedleLower,
    fixedNeedleCaseInvariant,
    matchesFixedText,
    matchesFixedIssueRow,
    matchesFixedInboxRow,
    matchesFixedMessageRow,
    matchesFixedDeliverableRow,
    prepareDeliverableBatch,
    deferredFixedDeliverablePending,
  };
}

export function createMessageFixedCjkSupplement(
  db: DatabaseSync,
  trimmed: string,
  effectiveRawQuery: string,
  matchesFixedText: (text: string | null | undefined, start?: number) => boolean,
  whereSql: string,
  extraParams: readonly (string | number)[] = [],
) {
  return {
    query: (limit: number) =>
      prepareInboxQuery(
        db,
        `SELECT ${MSG_COLS} FROM messages_meta INDEXED BY idx_messages_fts_tail
         WHERE ${MESSAGES_META_FTS_TAIL_WHERE}
           AND (instr(summary, ?) > 0 OR instr(meta, ?) > 0)
           AND ${whereSql}
         ORDER BY created_at DESC LIMIT ?`,
      ).iterate(
        trimmed,
        trimmed,
        ...extraParams,
        limit,
      ) as unknown as Iterable<RawMessageSearchRow>,
    matches: (m: RawMessageSearchRow) => {
      const { summaryText, contentText } = messageMetaFtsSourceTexts(m.summary, m.meta);
      const needleLen = effectiveRawQuery.length;
      // Include phrases that straddle the FTS prefix cut as well as those entirely past it.
      return (
        (summaryText.length > MESSAGES_META_FTS_SUMMARY_MAX_CHARS &&
          matchesFixedText(
            summaryText,
            Math.max(0, MESSAGES_META_FTS_SUMMARY_MAX_CHARS + 1 - needleLen),
          )) ||
        (contentText.length > MESSAGES_META_FTS_CONTENT_MAX_CHARS &&
          matchesFixedText(
            contentText,
            Math.max(0, MESSAGES_META_FTS_CONTENT_MAX_CHARS + 1 - needleLen),
          ))
      );
    },
  };
}

// Resolve the same keys once for lexical, direct-ID and graph hits. Inbox
// membership comes from the claim ledger, never from text or timestamps.
export function resolveSelfTurnExclusionKeys(
  db: DatabaseSync,
  actorId: string | undefined,
  excludeSelfTurnId: string | undefined,
): Set<string> {
  const selfTurnKeys = new Set<string>();
  const turn = excludeSelfTurnId?.trim();
  if (turn && actorId) {
    const inputs = getCachedPreparedStatement(db, `
      SELECT id FROM messages_meta WHERE actor_id = ? AND turn_id = ?
        AND (role IN ('user', 'assistant') OR kind IN ('input', 'say', 'user', 'draft'))
        AND kind NOT IN ('note', 'compact')`);
    for (const row of inputs?.iterate(actorId, turn) ?? []) selfTurnKeys.add(`message:${row.id}`);
    // Imported databases may lack the claim tables.
    const claimed = getCachedPreparedStatement(db, `
      SELECT tai.inbox_seq FROM turn_attempt_inbox tai
      JOIN turn_attempts ta ON ta.actor_id = tai.actor_id AND ta.attempt_id = tai.attempt_id
      WHERE ta.actor_id = ? AND ta.turn_id = ?`);
    for (const row of claimed?.iterate(actorId, turn) ?? []) selfTurnKeys.add(`inbox:inbox:${row.inbox_seq}`);
  }
  return selfTurnKeys;
}

// Direct entity lookup, including standalone numeric issue shortcuts:
// - `issues` and workspace `notes` (`kind = 'note'`) are open to all registered workspace actors.
// - non-note `messages_meta` rows (e.g. `compact`) and `inbox` remain strictly scoped to `visibleIds`.
export function collectDirectEntityIdHits(params: {
  db: DatabaseSync;
  entityIds: readonly DetectedEntityId[];
  scopes: ReadonlySet<string>;
  isScoped: boolean;
  canReadWorkspaceKnowledge: boolean;
  visibleIds: readonly string[] | null;
  ph: string;
  scopedInboxWhere: string;
  opts: SearchQueryOptions;
  nowMs: number;
  canReadNoteRow: (m: { actor_id: string; kind: string; meta: string }) => boolean;
  keepMessage: (row: RawMessageSearchRow) => boolean;
  keepInbox: (row: RawInboxSearchRow) => boolean;
  mapIssueRow: (r: RawIssueProjectionRow) => RoFindHit;
  mapMessageRow: (m: RawMessageSearchRow) => RoFindHit;
  mapInboxRow: (ib: RawInboxSearchRow) => RoFindHit;
}): RoFindHit[] {
  const {
    db,
    entityIds,
    scopes,
    isScoped,
    canReadWorkspaceKnowledge,
    visibleIds,
    ph,
    scopedInboxWhere,
    opts,
    nowMs,
    canReadNoteRow,
    keepMessage,
    keepInbox,
    mapIssueRow,
    mapMessageRow,
    mapInboxRow,
  } = params;
  const directHits: RoFindHit[] = [];
  for (const ent of entityIds) {
    if (ent.kind === 'issue' && scopes.has('issues') && canReadWorkspaceKnowledge) {
      const stmt = getCachedPreparedStatement(
        db,
        `SELECT ${ISSUE_COLS} FROM issues WHERE id = ? LIMIT 1`,
      );
      const row = stmt?.get(ent.id) as RawIssueProjectionRow | undefined;
      if (row) directHits.push(mapIssueRow(row));
    } else if (ent.kind === 'note' && scopes.has('messages')) {
      if (!isScoped || visibleIds === null) {
        const stmt = getCachedPreparedStatement(
          db,
          `SELECT ${MSG_COLS} FROM messages_meta WHERE id = ? AND ${MSG_BASE_WHERE} LIMIT 1`,
        );
        const row = stmt?.get(ent.id) as RawMessageSearchRow | undefined;
        if (row && canReadNoteRow(row) && keepMessage(row)) {
          directHits.push(mapMessageRow(row));
        }
      } else if (canReadWorkspaceKnowledge || visibleIds.length > 0) {
        const visClauses: string[] = [];
        const visParams: (string | number)[] = [];
        if (canReadWorkspaceKnowledge) {
          visClauses.push(`kind = 'note'`);
        }
        if (visibleIds.length > 0) {
          visClauses.push(`actor_id IN (${ph})`);
          visParams.push(...visibleIds);
        }
        const stmt = getCachedPreparedStatement(
          db,
          `SELECT ${MSG_COLS} FROM messages_meta WHERE id = ? AND ${MSG_BASE_WHERE} AND (${visClauses.join(' OR ')}) LIMIT 1`,
        );
        const row = stmt?.get(ent.id, ...visParams) as RawMessageSearchRow | undefined;
        if (row && canReadNoteRow(row) && keepMessage(row)) {
          directHits.push(mapMessageRow(row));
        }
      }
    } else if (ent.kind === 'note' && scopes.has('memories') && canReadWorkspaceKnowledge) {
      const stmt = getCachedPreparedStatement(
        db,
        `SELECT ${MSG_COLS} FROM messages_meta WHERE id = ? AND ${MSG_BASE_WHERE} AND kind = 'note' LIMIT 1`,
      );
      const row = stmt?.get(ent.id) as RawMessageSearchRow | undefined;
      if (
        row &&
        isSystemPinMemoryNoteRow(row, opts, nowMs) &&
        canReadNoteRow(row) && keepMessage(row)
      ) {
        directHits.push(mapMessageRow(row));
      }
    } else if (ent.kind === 'inbox' && scopes.has('inbox') && (visibleIds === null || visibleIds.length > 0)) {
      const sql = `SELECT ${INBOX_COLS} FROM inbox WHERE seq = ? AND ${scopedInboxWhere} LIMIT 1`;
      const stmt = getCachedPreparedStatement(db, sql);
      const row = (
        visibleIds ? stmt?.get(ent.num, ...visibleIds, ...visibleIds) : stmt?.get(ent.num)
      ) as RawInboxSearchRow | undefined;
      if (row && keepInbox(row)) directHits.push(mapInboxRow(row));
    }
  }
  return directHits;
}
