import { DatabaseSync } from 'node:sqlite';
import { normalizeSearchIndexText, redactSecrets } from '../../../../platform/src/index.ts';
import { getStmts } from './statements.ts';
import { combineIssueBodyWithCloseSummary, syncIssueGraphAndTemporalByIdInTx, syncInboxGraphInTx, syncNoteGraphAndTemporalInTx, syncDeliverableGraphAndTemporalInTx } from './graph.ts';
import { extractInboxIndexText, extractMessageMetaIndexText } from './text.ts';
import { enqueueExistingDeliverablesRefreshInTx } from './pending.ts';
import { withFtsWriteSelfHeal } from './repair.ts';
import { loadIssueCloseSummaryText, syncIssueGraphAndTemporalInTx } from './graph.ts';
export interface IssueIndexInput {
  rowid?: number;
  id: string;
  title: string;
  body: string;
}

export function indexIssueInTx(db: DatabaseSync, row: IssueIndexInput): void {
  withFtsWriteSelfHeal(db, () => {
    const stmts = getStmts(db);
    const rowid =
      row.rowid ??
      Number((stmts.selIssueRowid.get(row.id) as { rowid?: number } | undefined)?.rowid ?? 0);
    if (!rowid) return;
    const closeSummary = loadIssueCloseSummaryText(stmts, row.id);
    stmts.delIssueFts.run(rowid);
    stmts.insIssueFts.run(
      rowid,
      normalizeSearchIndexText(row.id),
      normalizeSearchIndexText(row.title ?? ''),
      normalizeSearchIndexText(combineIssueBodyWithCloseSummary(row.body ?? '', closeSummary)),
    );
    syncIssueGraphAndTemporalInTx(stmts, rowid, row, false, closeSummary);
  });
}

/**
 * Re-indexes an existing issue row (including its latest `issue_close_events.summary`
 * into both `issues_fts_v2` and `search_edges`) inside the active transaction.
 */
export function indexIssueByIdInTx(db: DatabaseSync, issueId: string): boolean {
  const stmts = getStmts(db);
  const row = stmts.selIssueById.get(issueId) as
    | { rowid: number; id: string; title: string; body: string }
    | undefined;
  if (!row) return false;
  indexIssueInTx(db, {
    rowid: Number(row.rowid),
    id: row.id,
    title: row.title ?? '',
    body: row.body ?? '',
  });
  return true;
}

export interface InboxIndexInput {
  seq: number;
  senderId: string;
  targetActorId: string;
  refId: string | null;
  kind: string;
  payload: string | Record<string, unknown>;
  /** When true (newly inserted row), non-indexable rows (e.g. cc/excluded) skip FTS DELETE. */
  isNew?: boolean;
}

export function deleteInboxFtsInTx(db: DatabaseSync, seq: number): void {
  const rowid = Number(seq);
  if (!rowid) return;
  withFtsWriteSelfHeal(db, () => {
    const stmts = getStmts(db);
    stmts.delInboxFts.run(rowid);
    stmts.delEdgesForSrc?.run('inbox', `inbox:${rowid}`);
  });
}

export function indexInboxInTx(db: DatabaseSync, row: InboxIndexInput): void {
  const rowid = Number(row.seq);
  if (!rowid) return;
  const { indexable, text } = extractInboxIndexText(row.kind, row.payload);
  if (!indexable && row.isNew) return;
  withFtsWriteSelfHeal(db, () => {
    const stmts = getStmts(db);
    stmts.delInboxFts.run(rowid);
    if (!indexable) {
      stmts.delEdgesForSrc?.run('inbox', `inbox:${rowid}`);
      return;
    }
    stmts.insInboxFts.run(
      rowid,
      normalizeSearchIndexText(row.senderId ?? ''),
      normalizeSearchIndexText(row.targetActorId ?? ''),
      normalizeSearchIndexText(row.refId ?? ''),
      normalizeSearchIndexText(row.kind ?? ''),
      normalizeSearchIndexText(text),
    );
    syncInboxGraphInTx(stmts, rowid, row, text);
  });
}

export interface MessageMetaIndexInput {
  rowid?: number;
  id: string;
  role: string;
  kind: string;
  actorId: string;
  summary: string;
  meta: string | Record<string, unknown>;
  /** When true (newly inserted row), non-indexable rows (e.g. tool/command) skip SELECT+DELETE. */
  isNew?: boolean;
}

export function indexMessageMetaInTx(db: DatabaseSync, row: MessageMetaIndexInput): void {
  const { indexable, text } = extractMessageMetaIndexText(row.role, row.kind, row.summary, row.meta);
  if (!indexable && row.isNew) {
    return;
  }
  withFtsWriteSelfHeal(db, () => {
    const stmts = getStmts(db);
    const rowid =
      row.rowid ??
      Number((stmts.selMessageRowid.get(row.id) as { rowid?: number } | undefined)?.rowid ?? 0);
    if (!rowid) return;
    stmts.delMessageFts.run(rowid);
    if (!indexable) return;
    const safeText = redactSecrets(text);
    stmts.insMessageFts.run(
      rowid,
      normalizeSearchIndexText(row.id ?? ''),
      normalizeSearchIndexText(row.kind ?? ''),
      normalizeSearchIndexText(row.actorId ?? ''),
      normalizeSearchIndexText(safeText),
    );
    syncNoteGraphAndTemporalInTx(stmts, rowid, row, safeText);
  });
}

const LEGACY_INBOX_FTS_MAX_CHARS = 8192;
const LEGACY_MESSAGES_META_FTS_SUMMARY_MAX_CHARS = 4096;
const LEGACY_MESSAGES_META_FTS_CONTENT_MAX_CHARS = 8192;

