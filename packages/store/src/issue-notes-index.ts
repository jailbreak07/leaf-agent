import type { StatementSync } from 'node:sqlite';
import { getTableIndexes } from './db.ts';
import { safeParseJsonOrEmpty } from './record-helpers.ts';
import type { ReadOnlyStoreContext } from './watermarks.ts';

export interface IssueLinkedNote {
  note: string;
  text: string;
  at: number;
  by: string;
}

interface RawLinkedNoteRow {
  rowid?: number;
  id: string;
  actor_id: string;
  summary: string;
  created_at: number;
  meta: string;
}

type FallbackNoteEntry = { rowid: number; note: IssueLinkedNote };

const MAX_NOTES_PER_ISSUE = 200;

/**
 * Direct SQLite indexed reader for issue-linked notes in `messages_meta`.
 * Uses `idx_messages_note_issue` + `idx_messages_note_about` partial expression indexes;
 * falls back to streaming `stmt.iterate()` only on unmigrated read-only DBs lacking those indexes.
 */
export class IssueNotesIndex {
  private readonly ctx: ReadOnlyStoreContext;
  private readonly hasNoteIndexes: boolean;
  private readonly stmtIndexedNotes: StatementSync;
  private readonly stmtFallbackScan: StatementSync;
  private readonly stmtFallbackDelta: StatementSync;

  private fullScanCount = 0;
  private hitCount = 0;
  private incrementalUpdateCount = 0;

  // Fallback-only cache used strictly when opened on an unmigrated RO DB without partial indexes
  private fallbackByIssue: Map<string, FallbackNoteEntry[]> | null = null;
  private fallbackLastRowid = 0;
  private fallbackLastCount = 0;
  private fallbackLastSyncSeq = 0;

  constructor(ctx: ReadOnlyStoreContext) {
    this.ctx = ctx;
    const idxNames = getTableIndexes(ctx.db, 'messages_meta');
    this.hasNoteIndexes = idxNames.has('idx_messages_note_issue') && idxNames.has('idx_messages_note_about');

    this.stmtIndexedNotes = ctx.db.prepare(
      `SELECT id, actor_id, summary, created_at, meta FROM messages_meta
        WHERE kind = 'note' AND json_extract(meta, '$.issue') = ?
       UNION
       SELECT id, actor_id, summary, created_at, meta FROM messages_meta
        WHERE kind = 'note' AND json_extract(meta, '$.about') = ?
       ORDER BY created_at DESC, id DESC LIMIT ?`,
    );
    this.stmtFallbackScan = ctx.db.prepare(
      `SELECT rowid, id, actor_id, summary, created_at, meta FROM messages_meta
       WHERE kind = 'note' AND (meta LIKE '%"issue"%' OR meta LIKE '%"about"%')
       ORDER BY rowid ASC`,
    );
    this.stmtFallbackDelta = ctx.db.prepare(
      `SELECT rowid, id, actor_id, summary, created_at, meta FROM messages_meta
       WHERE rowid > ? AND kind = 'note' AND (meta LIKE '%"issue"%' OR meta LIKE '%"about"%')
       ORDER BY rowid ASC`,
    );
  }

  getCacheStats() {
    return {
      issueNotesFullScans: this.fullScanCount,
      issueNotesHits: this.hitCount,
      issueNotesIncrementalUpdates: this.incrementalUpdateCount,
    };
  }

  private toLinkedNote(row: RawLinkedNoteRow): IssueLinkedNote {
    const meta = safeParseJsonOrEmpty(row.meta) as Record<string, unknown>;
    const text = typeof meta.content === 'string' && meta.content.length > 0 ? meta.content : row.summary;
    return { note: row.id, text, at: Number(row.created_at), by: row.actor_id };
  }

  getNotesForIssue(issueId: string, limit = 100): IssueLinkedNote[] {
    const cap = Math.max(1, Math.min(limit, MAX_NOTES_PER_ISSUE));
    if (this.hasNoteIndexes) {
      this.hitCount += 1;
      const rows = this.stmtIndexedNotes.all(issueId, issueId, cap) as unknown as RawLinkedNoteRow[];
      rows.reverse();
      return rows.map((r) => this.toLinkedNote(r));
    }

    // Streaming fallback for unmigrated read-only DBs (full scan once, then O(delta) via rowid)
    const wm = this.ctx.getMessagesMetaWatermarkParts();
    const indexRows = (byIssue: Map<string, FallbackNoteEntry[]>, iter: Iterable<unknown>) => {
      const touched = new Set<string>();
      for (const raw of iter) {
        const row = raw as unknown as RawLinkedNoteRow;
        const meta = safeParseJsonOrEmpty(row.meta) as Record<string, unknown>;
        const targets: string[] = [];
        if (typeof meta.issue === 'string' && meta.issue.length > 0) targets.push(meta.issue);
        if (typeof meta.about === 'string' && meta.about.length > 0 && !targets.includes(meta.about)) {
          targets.push(meta.about);
        }
        if (targets.length === 0) continue;
        const entry: FallbackNoteEntry = { rowid: Number(row.rowid ?? 0), note: this.toLinkedNote(row) };
        for (const t of targets) {
          let list = byIssue.get(t);
          if (!list) {
            list = [];
            byIssue.set(t, list);
          }
          list.push(entry);
          touched.add(t);
        }
      }
      for (const t of touched) {
        const list = byIssue.get(t);
        if (!list) continue;
        if (list.length > 1) {
          list.sort((a, b) => a.note.at - b.note.at || a.rowid - b.rowid || a.note.note.localeCompare(b.note.note));
        }
        if (list.length > MAX_NOTES_PER_ISSUE) list.splice(0, list.length - MAX_NOTES_PER_ISSUE);
      }
    };

    if (
      !this.fallbackByIssue ||
      wm.maxRowid < this.fallbackLastRowid ||
      wm.count < this.fallbackLastCount ||
      wm.msgSyncSeq !== this.fallbackLastSyncSeq
    ) {
      this.fullScanCount += 1;
      const byIssue = new Map<string, FallbackNoteEntry[]>();
      indexRows(byIssue, this.stmtFallbackScan.iterate());
      this.fallbackByIssue = byIssue;
      this.fallbackLastRowid = wm.maxRowid;
      this.fallbackLastCount = wm.count;
      this.fallbackLastSyncSeq = wm.msgSyncSeq;
    } else if (wm.maxRowid > this.fallbackLastRowid || wm.count !== this.fallbackLastCount) {
      this.incrementalUpdateCount += 1;
      indexRows(this.fallbackByIssue, this.stmtFallbackDelta.iterate(this.fallbackLastRowid));
      this.fallbackLastRowid = wm.maxRowid;
      this.fallbackLastCount = wm.count;
    } else {
      this.hitCount += 1;
    }
    const list = this.fallbackByIssue.get(issueId);
    if (!list || list.length === 0) return [];
    const slice = list.length > cap ? list.slice(list.length - cap) : list;
    return slice.map((e) => e.note);
  }
}
