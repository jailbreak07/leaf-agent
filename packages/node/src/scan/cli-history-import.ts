/** Read-only discovery and explicit import of Claude Code / Codex history.
 *
 * The scanner deliberately returns a preview first. Import is a separate call
 * so onboarding can let the user choose projects and so the source JSONL files
 * are never modified.
 */
import crypto from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { indexMessageMetaInTx } from '../../../kernel/src/index.ts';
import { normalizeSearchIndexText, redactSecrets } from '../../../platform/src/index.ts';
import {
  MAX_TAKEOVER_MAX_BYTES,
  scanLocalHistoryTakeover,
  type HistoryTakeoverScanOptions,
  type TakeoverHistorySource,
} from './history-takeover.ts';

export type CliHistorySource = Extract<TakeoverHistorySource, 'claude' | 'codex'>;

const CLI_HISTORY_IMPORT_MAX_MESSAGE_CHARS = 4000;

export interface CliHistoryProjectPreview {
  readonly projectPath: string;
  readonly projectName: string;
  readonly sources: readonly CliHistorySource[];
  readonly sessionCount: number;
  readonly segmentCount: number;
  readonly lastActiveAt: string | null;
  readonly segments: readonly {
    source: CliHistorySource;
    sessionId?: string;
    timestamp: string;
    text: string;
    assistantSummary?: string;
    touchedFiles?: readonly string[];
  }[];
}

function formatImportedSegmentText(segment: {
  text: string;
  assistantSummary?: string;
  touchedFiles?: readonly string[];
}): string {
  const parts = [segment.text];
  if (segment.assistantSummary && !segment.text.includes(`助手结论：${segment.assistantSummary}`)) {
    parts.push(`助手结论：${segment.assistantSummary}`);
  }
  if (segment.touchedFiles && segment.touchedFiles.length > 0) {
    const filesLine = `涉及文件：${segment.touchedFiles.join(', ')}`;
    if (!segment.text.includes(filesLine)) {
      parts.push(filesLine);
    }
  }
  return parts.join('\n\n');
}

export interface CliHistoryImportPreview {
  readonly scannedAt: string;
  readonly projects: readonly CliHistoryProjectPreview[];
  readonly warnings: readonly string[];
}

export interface CliHistoryImportOptions extends HistoryTakeoverScanOptions {
  readonly projects?: readonly string[];
}

/** Scan only the two supported coding CLI stores. This performs no writes. */
export async function scanCliHistoryImport(options: CliHistoryImportOptions = {}): Promise<CliHistoryImportPreview> {
  const result = await scanLocalHistoryTakeover({
    ...options,
    sources: ['claude', 'codex'],
    days: options.days ?? 3650,
    maxBytes: options.maxBytes ?? MAX_TAKEOVER_MAX_BYTES,
    maxProjects: options.maxProjects ?? 32,
    maxMessagesPerProject: options.maxMessagesPerProject ?? 50,
    maxMessageChars: options.maxMessageChars ?? CLI_HISTORY_IMPORT_MAX_MESSAGE_CHARS,
    includeAssistantSummary: options.includeAssistantSummary ?? true,
    approvedProjects: options.projects,
  });
  const projects = result.projects.map(project => {
    const segments = project.recentUserMessages
      .filter(item => item.source === 'claude' || item.source === 'codex')
      .map(item => ({
        source: item.source as CliHistorySource,
        sessionId: item.sessionId,
        timestamp: item.timestamp,
        text: formatImportedSegmentText(item),
        ...(item.assistantSummary ? { assistantSummary: item.assistantSummary } : {}),
        ...(item.touchedFiles?.length ? { touchedFiles: item.touchedFiles } : {}),
      }));
    return {
      projectPath: project.path,
      projectName: project.name,
      sources: project.sources.filter((source): source is CliHistorySource => source === 'claude' || source === 'codex'),
      sessionCount: new Set(segments.map(item => item.sessionId).filter(Boolean)).size,
      segmentCount: segments.length,
      lastActiveAt: project.lastActiveAt,
      segments,
    };
  });
  return { scannedAt: result.scannedAt, projects, warnings: result.meta.warnings };
}

export interface CliHistoryImportDb {
  prepare(sql: string): { run(...args: unknown[]): { lastInsertRowid?: number | bigint; changes?: number | bigint } };
  /** Optional raw DatabaseSync handle for the canonical Kernel FTS writer. */
  raw?: DatabaseSync;
}

export interface CliHistoryImportResult { imported: number; skipped: number; projectPaths: string[] }

/** Store selected segments as inert system records. No inbox/view/pin rows are created. */
export function importCliHistory(db: CliHistoryImportDb, preview: CliHistoryImportPreview, projectPaths: readonly string[], now = Date.now()): CliHistoryImportResult {
  const selected = new Set(projectPaths);
  const insert = db.prepare(`INSERT INTO messages_meta
    (id, actor_id, turn_id, role, kind, summary, created_at, meta)
    VALUES (?, 'root', NULL, 'system', 'cli_history', ?, ?, ?)
    ON CONFLICT(id) DO NOTHING`);
  let index: { run(...args: unknown[]): unknown } | null = null;
  try {
    index = db.prepare(`INSERT INTO messages_meta_fts_v2 (rowid, id, kind, actor_id, text)
      VALUES (?, ?, ?, ?, ?)`);
  } catch { /* older stores rebuild lexical indexes during migration */ }
  let imported = 0;
  let skipped = 0;
  for (const project of preview.projects) {
    if (!selected.has(project.projectPath)) continue;
    for (const segment of project.segments) {
      const text = redactSecrets(formatImportedSegmentText(segment)).slice(0, 64 * 1024);
      const id = 'cli-history-' + crypto.createHash('sha256')
        .update(`${segment.source}\0${segment.sessionId ?? ''}\0${segment.timestamp}\0${text}`).digest('hex').slice(0, 40);
      const meta = JSON.stringify({
        source: segment.source,
        projectPath: project.projectPath,
        projectName: project.projectName,
        sessionId: segment.sessionId ?? null,
        content: text,
        importedAt: now,
      });
      const summary = `${project.projectName}: ${text.slice(0, 180)}`;
      const result = insert.run(id, summary, Date.parse(segment.timestamp) || now, meta);
      if (result.changes) {
        imported += 1;
        try {
          const raw = db.raw ?? (
            typeof (db as { exec?: unknown }).exec === 'function' ? db as unknown as DatabaseSync : undefined
          );
          if (raw) {
            indexMessageMetaInTx(raw, {
              rowid: Number(result.lastInsertRowid ?? 0),
              id,
              role: 'system',
              kind: 'cli_history',
              actorId: 'root',
              summary,
              meta,
              isNew: true,
            });
          } else {
            // Keep the light-weight test/injected DB contract useful without
            // bypassing the canonical CJK normalizer on its FTS fallback.
            index?.run(
              Number(result.lastInsertRowid ?? 0),
              id,
              'cli_history',
              'root',
              normalizeSearchIndexText(`${summary}\n${text}`),
            );
          }
        } catch { /* index backfill will repair this row */ }
      } else skipped += 1;
    }
  }
  return { imported, skipped, projectPaths: [...selected] };
}

export function deleteImportedCliHistory(db: { prepare(sql: string): { run(...args: unknown[]): { changes?: number | bigint } } }, filter: { source?: CliHistorySource; projectPath?: string } = {}): number {
  const clauses = ["kind = 'cli_history'"];
  const args: unknown[] = [];
  if (filter.source) { clauses.push("json_extract(meta, '$.source') = ?"); args.push(filter.source); }
  if (filter.projectPath) { clauses.push("json_extract(meta, '$.projectPath') = ?"); args.push(filter.projectPath); }
  return Number(db.prepare(`DELETE FROM messages_meta WHERE ${clauses.join(' AND ')}`).run(...args).changes ?? 0);
}
