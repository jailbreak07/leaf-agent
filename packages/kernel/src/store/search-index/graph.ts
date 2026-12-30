import crypto from 'node:crypto';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { redactSecrets, extractDeterministicGraphRefs, extractIssueTemporalInterval, extractNoteTemporalInterval, isMeaningfulCodeSymbol, isTrustedOwnerSenderId, isValidDeliverableGraphPath, type SearchGraphEntityKind } from '../../../../platform/src/index.ts';
import { parseJsonObject } from '../../../../store/src/index.ts';
import { getStmts, type CachedSearchIndexStatements } from './statements.ts';
import { extractInboxIndexText, extractMessageMetaIndexText } from './text.ts';
import { parseJsonObj } from './text.ts';
import type { IssueIndexInput, InboxIndexInput, MessageMetaIndexInput } from './entities.ts';
import type { DeliverableIndexInput } from './deliverables.ts';
const ISSUE_ID_TOKEN_RE = /^I\d+$/i;
const NOTE_ID_TOKEN_RE = /^note\d+$/i;
import { toDeliverableIndexRow, type DeliverableDbRow } from './deliverable-io.ts';
function normalizeIssueRefId(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!ISSUE_ID_TOKEN_RE.test(trimmed)) return null;
  return `I${trimmed.slice(1)}`;
}

function normalizeNoteRefId(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!NOTE_ID_TOKEN_RE.test(trimmed)) return null;
  return `note${trimmed.slice(4)}`;
}

function loadExistingSrcEdgeValidAt(
  stmts: CachedSearchIndexStatements,
  srcKind: SearchGraphEntityKind,
  srcId: string,
): Map<string, number> {
  const map = new Map<string, number>();
  if (!stmts.selExistingSrcEdgeValidAt) return map;
  const rows = stmts.selExistingSrcEdgeValidAt.all(srcKind, srcId) as Array<{
    dst_kind: string;
    dst_id: string;
    edge_type: string;
    valid_at: number;
  }>;
  for (const r of rows) {
    map.set(`${r.edge_type}:${r.dst_kind}:${r.dst_id}`, Number(r.valid_at ?? 0));
  }
  return map;
}

export function loadIssueCloseSummaryText(stmts: CachedSearchIndexStatements, issueId: string): string {
  if (!stmts.selIssueCloseSummaries || !issueId) return '';
  try {
    const rows = stmts.selIssueCloseSummaries.all(issueId) as Array<{ summary?: string | null }>;
    if (rows.length === 0) return '';
    const seen = new Set<string>();
    const parts: string[] = [];
    for (const r of rows) {
      const s = typeof r.summary === 'string' ? r.summary.trim() : '';
      if (!s || seen.has(s)) continue;
      seen.add(s);
      parts.push(s);
    }
    return parts.join('\n');
  } catch {
    return '';
  }
}

export function loadAllIssueCloseSummariesMap(db: DatabaseSync): Map<string, string> {
  const byIssue = new Map<string, string[]>();
  try {
    for (const raw of db
      .prepare(
        `SELECT issue_id, summary FROM issue_close_events WHERE summary != '' ORDER BY created_at ASC, id ASC`,
      )
      .iterate()) {
      const r = raw as { issue_id: string; summary: string };
      const s = typeof r.summary === 'string' ? r.summary.trim() : '';
      if (!r.issue_id || !s) continue;
      let list = byIssue.get(r.issue_id);
      if (!list) {
        list = [];
        byIssue.set(r.issue_id, list);
      }
      if (!list.includes(s)) list.push(s);
    }
  } catch {
    return new Map();
  }
  const out = new Map<string, string>();
  for (const [id, parts] of byIssue) {
    out.set(id, parts.join('\n'));
  }
  return out;
}

export function combineIssueBodyWithCloseSummary(body: string, closeSummary: string): string {
  if (!closeSummary) return body;
  return body ? `${body}\n${closeSummary}` : closeSummary;
}

export function isGraphIndexableInboxRow(kind: string, senderId: string): boolean {
  const normKind = (kind ?? '').trim().toLowerCase();
  if (normKind === 'issue_say') return true;
  if (normKind === 'user_message' && isTrustedOwnerSenderId(senderId)) return true;
  return false;
}

export function syncInboxGraphInTx(
  stmts: CachedSearchIndexStatements,
  rowid: number,
  row: InboxIndexInput,
  text: string,
): void {
  if (!stmts.upsertSearchEdge || !stmts.delEdgesForSrc) return;
  const srcId = `inbox:${rowid}`;
  stmts.delEdgesForSrc.run('inbox', srcId);
  if (!text || !isGraphIndexableInboxRow(row.kind, row.senderId)) return;

  const metaRow = stmts.selInboxGraphMeta?.get(rowid) as { created_at: number } | undefined;
  const createdAt = Number(metaRow?.created_at ?? 0);
  const now = createdAt > 0 ? createdAt : Date.now();
  const ownerBoost = isTrustedOwnerSenderId(row.senderId) ? 0.05 : 0;

  const refIssueId = normalizeIssueRefId(row.refId);
  if (refIssueId) {
    stmts.upsertSearchEdge.run(
      'inbox',
      srcId,
      'issue',
      refIssueId,
      'mentions_issue',
      0.95 + ownerBoost,
      createdAt,
      null,
      now,
    );
  }

  const refs = extractDeterministicGraphRefs(text, {
    selfKind: 'inbox',
    selfId: srcId,
  });
  for (const ref of refs) {
    stmts.upsertSearchEdge.run(
      'inbox',
      srcId,
      ref.dstKind,
      ref.dstId,
      ref.edgeType,
      ref.weight + ownerBoost,
      createdAt,
      null,
      now,
    );
  }
}

export function syncIssueGraphAndTemporalInTx(
  stmts: CachedSearchIndexStatements,
  rowid: number,
  row: IssueIndexInput,
  preserveCreationValidAt = false,
  preloadedCloseSummary?: string,
): void {
  if (!stmts.upsertSearchEdge || !stmts.upsertSearchTemporal || !stmts.delIssueNonDepEdges) return;
  const metaRow = stmts.selIssueGraphMeta?.get(rowid) as
    | {
        parent_id: string | null;
        status: string;
        created_at: number;
        updated_at: number;
        meta: string;
      }
    | undefined;
  const createdAt = Number(metaRow?.created_at ?? 0);
  const updatedAt = Number(metaRow?.updated_at ?? createdAt);
  const status = metaRow?.status ?? 'todo';
  const metaObj = parseJsonObj(metaRow?.meta);
  const interval = extractIssueTemporalInterval(createdAt, updatedAt, status, metaObj);
  const now = updatedAt > 0 ? updatedAt : Date.now();

  stmts.upsertSearchTemporal.run(
    'issue',
    row.id,
    interval.validAt,
    interval.invalidAt,
    now,
  );

  const prevValidAt = preserveCreationValidAt
    ? null
    : loadExistingSrcEdgeValidAt(stmts, 'issue', row.id);
  const resolveEdgeValidAt = (edgeType: string, dstKind: string, dstId: string): number => {
    if (preserveCreationValidAt) return interval.validAt;
    const prev = prevValidAt?.get(`${edgeType}:${dstKind}:${dstId}`);
    return prev !== undefined ? prev : now;
  };

  stmts.delIssueNonDepEdges.run(row.id);

  const parentId = normalizeIssueRefId(metaRow?.parent_id);
  if (parentId && parentId !== row.id) {
    stmts.upsertSearchEdge.run(
      'issue',
      row.id,
      'issue',
      parentId,
      'child_of',
      1.35,
      resolveEdgeValidAt('child_of', 'issue', parentId),
      interval.invalidAt,
      now,
    );
  }

  const metaNoteId = normalizeNoteRefId(metaObj.note);
  if (metaNoteId) {
    stmts.upsertSearchEdge.run(
      'issue',
      row.id,
      'note',
      metaNoteId,
      'mentions_note',
      1.05,
      resolveEdgeValidAt('mentions_note', 'note', metaNoteId),
      interval.invalidAt,
      now,
    );
  }

  const closeSummary =
    preloadedCloseSummary !== undefined
      ? preloadedCloseSummary
      : loadIssueCloseSummaryText(stmts, row.id);
  const graphText = [row.title ?? '', row.body ?? '', closeSummary].filter(Boolean).join('\n');
  const refs = extractDeterministicGraphRefs(graphText, {
    selfKind: 'issue',
    selfId: row.id,
  });
  for (const ref of refs) {
    stmts.upsertSearchEdge.run(
      'issue',
      row.id,
      ref.dstKind,
      ref.dstId,
      ref.edgeType,
      ref.weight,
      resolveEdgeValidAt(ref.edgeType, ref.dstKind, ref.dstId),
      interval.invalidAt,
      now,
    );
  }
}

/**
 * Synchronizes `search_temporal` and `search_edges` for an existing issue without re-writing
 * its FTS5 posting list (used when status, parent_id, or meta changes while title/body are unchanged).
 */
export function syncIssueGraphAndTemporalByIdInTx(db: DatabaseSync, row: IssueIndexInput): void {
  const stmts = getStmts(db);
  const rowid =
    row.rowid ??
    Number((stmts.selIssueRowid.get(row.id) as { rowid?: number } | undefined)?.rowid ?? 0);
  if (!rowid) return;
  syncIssueGraphAndTemporalInTx(stmts, rowid, row, false);
}

export function syncNoteGraphAndTemporalInTx(
  stmts: CachedSearchIndexStatements,
  rowid: number,
  row: MessageMetaIndexInput,
  text: string,
): void {
  if (row.kind !== 'note' && row.kind !== 'compact') return;
  if (!stmts.upsertSearchEdge || !stmts.upsertSearchTemporal || !stmts.delEdgesForSrc) return;
  const metaRow = stmts.selMessageGraphMeta?.get(rowid) as { created_at: number } | undefined;
  const createdAt = Number(metaRow?.created_at ?? 0);
  const metaObj = parseJsonObj(row.meta);
  const interval = extractNoteTemporalInterval(createdAt, metaObj);
  const now = interval.invalidAt ?? (createdAt > 0 ? createdAt : Date.now());

  const canonicalSupersededBy = interval.supersededBy
    ? normalizeIssueRefId(interval.supersededBy) ??
      normalizeNoteRefId(interval.supersededBy) ??
      interval.supersededBy
    : null;

  stmts.upsertSearchTemporal.run(
    'note',
    row.id,
    interval.validAt,
    interval.invalidAt,
    now,
  );
  stmts.delEdgesForSrc.run('note', row.id);
  stmts.delSupersedesEdgesForDst?.run('note', row.id);

  // Explicit metadata links: meta.issue, meta.about, meta.sources, meta.supersededBy
  const addMetaTarget = (raw: unknown, weight: number) => {
    const issueId = normalizeIssueRefId(raw);
    if (issueId) {
      stmts.upsertSearchEdge!.run(
        'note',
        row.id,
        'issue',
        issueId,
        'mentions_issue',
        weight,
        interval.validAt,
        interval.invalidAt,
        now,
      );
      return;
    }
    const noteId = normalizeNoteRefId(raw);
    if (noteId && noteId !== row.id) {
      stmts.upsertSearchEdge!.run(
        'note',
        row.id,
        'note',
        noteId,
        'mentions_note',
        weight,
        interval.validAt,
        interval.invalidAt,
        now,
      );
    }
  };
  addMetaTarget(metaObj.issue, 1.15);
  addMetaTarget(metaObj.about, 1.1);
  if (Array.isArray(metaObj.sources)) {
    for (const src of metaObj.sources.slice(0, 16)) {
      addMetaTarget(src, 1.0);
    }
  }
  // Supersession edge direction: `new -> old` (`new` supersedes `old`)
  if (canonicalSupersededBy && canonicalSupersededBy !== row.id) {
    const targetKind: SearchGraphEntityKind = ISSUE_ID_TOKEN_RE.test(canonicalSupersededBy)
      ? 'issue'
      : 'note';
    stmts.upsertSearchEdge.run(
      targetKind,
      canonicalSupersededBy,
      'note',
      row.id,
      'supersedes',
      1.2,
      interval.invalidAt ?? now,
      null,
      now,
    );
  }

  const refs = extractDeterministicGraphRefs(text, { selfKind: 'note', selfId: row.id });
  for (const ref of refs) {
    stmts.upsertSearchEdge.run(
      'note',
      row.id,
      ref.dstKind,
      ref.dstId,
      ref.edgeType,
      ref.weight,
      interval.validAt,
      interval.invalidAt,
      now,
    );
  }
}

export function syncDeliverableGraphAndTemporalInTx(
  stmts: CachedSearchIndexStatements,
  rowid: number,
  row: DeliverableIndexInput,
): boolean {
  if (!stmts.upsertSearchEdge || !stmts.upsertSearchTemporal) return false;
  if (!isValidDeliverableGraphPath(row.filePath)) return false;
  const metaRow = stmts.selDeliverableGraphMeta?.get(rowid) as
    | { at: number; removed_from_source: number; content_excerpt: string | null }
    | undefined;
  const at = Number(metaRow?.at ?? 0);
  let removed = Number(metaRow?.removed_from_source ?? 0) === 1;
  if (removed) {
    const canonicalRowid = Number(
      (stmts.selCanonicalDeliverableRowid.get(row.filePath) as { rowid?: number | null } | undefined)?.rowid ??
        rowid,
    );
    if (canonicalRowid !== rowid) {
      const canonicalMeta = stmts.selDeliverableGraphMeta?.get(canonicalRowid) as
        | { removed_from_source?: number }
        | undefined;
      if (Number(canonicalMeta?.removed_from_source ?? 0) === 0) {
        removed = false;
      }
    }
  }
  const invalidAt = removed && at > 0 ? at : null;
  const now = at > 0 ? at : Date.now();

  stmts.upsertSearchTemporal.run('deliverable', row.filePath, at, invalidAt, now);

  const issueId = normalizeIssueRefId(row.sourceId);
  if (issueId && (row.sourceKind === 'issue' || ISSUE_ID_TOKEN_RE.test(row.sourceId))) {
    stmts.upsertSearchEdge.run(
      'deliverable',
      row.filePath,
      'issue',
      issueId,
      'deliverable_of',
      1.15,
      at,
      invalidAt,
      now,
    );
  }

  const snippetText = [
    redactSecrets(row.title ?? ''),
    row.filePath ?? '',
    row.preExtractedBody?.excerpt ?? (metaRow?.content_excerpt ? redactSecrets(metaRow.content_excerpt) : ''),
  ]
    .filter(Boolean)
    .join('\n');
  if (snippetText) {
    stmts.delDeliverableContentEdges?.run(row.filePath);
    const refs = extractDeterministicGraphRefs(snippetText, {
      selfKind: 'deliverable',
      selfId: row.filePath,
    });
    for (const ref of refs) {
      stmts.upsertSearchEdge.run(
        'deliverable',
        row.filePath,
        ref.dstKind,
        ref.dstId,
        ref.edgeType,
        ref.weight,
        at,
        invalidAt,
        now,
      );
    }
  }
  return true;
}

