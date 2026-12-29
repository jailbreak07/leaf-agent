/**
 * Read-only record & note lookup helper extracted from `gateway-search-ro.ts`.
 */

import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { tryPrepareStatement } from './db.ts';
import { escapeLikePattern } from '../../platform/src/index.ts';
import { EXPIRED_TOOL_PLACEHOLDER, readTrace } from './cas-ro.ts';
import {
  deriveNoteTopic,
  isPinnedScopeVisibleToWorkers,
  parseAndNormalizePinScope,
  type PinnedNoteVisibility,
} from './pinned-notes.ts';
import {
  extractFeedText,
  firstLineTitle,
  inferRecordKind,
  safeParseJsonOrEmpty,
  sliceRecordText,
  type RawIssueProjectionRow,
} from './record-helpers.ts';
import type { ReadOnlyStoreContext } from './watermarks.ts';

const ISSUE_COLS =
  'id, num, title, body, status, priority, assignee_id, parent_id, created_at, updated_at, meta';
const MSG_COLS = 'id, actor_id, role, kind, summary, trace_id, created_at, meta';

interface RawMessageRow {
  rowid?: number;
  id: string;
  actor_id: string;
  role: string;
  kind: string;
  summary: string;
  trace_id: string | null;
  created_at: number;
  meta: string;
}

interface RawInboxRow {
  seq: number;
  target_actor_id: string;
  sender_id: string;
  kind: string;
  ref_id: string | null;
  payload: string;
  read_urgency: string;
  drained_at: number | null;
  created_at: number;
}

export interface RoRecordReadView<TFile = unknown> {
  name: string;
  kind: string;
  text: string;
  from: string | number;
  author?: { kind: string; human: boolean };
  person?: boolean;
  start?: number;
  size?: number;
  next: number | null;
  total: number;
  expired: boolean;
  at?: number;
  title?: string;
  refs?: Record<string, unknown>;
  files?: TFile[];
  quote?: {
    name: string;
    from: string;
    at: number;
    author?: { kind: string; human: boolean };
    text: string;
  };
}

export interface RoNoteView {
  id: string;
  actor_id: string;
  kind?: string;
  text: string;
  summary: string;
  sources: string[];
  trace_id: string | null;
  created_at: number;
  systemPin?: boolean;
  scope?: string;
  scopeLabel?: string;
  workerVisible?: boolean;
  wasPinned?: boolean;
  unpinnedAt?: number | null;
  topic?: string;
  pinnedBy?: string;
}

const GLOBAL_SCOPE_TOKENS = new Set(['*', 'all', 'global', 'owner', 'workspace']);
const ROOT_ACTOR_TOKENS = new Set(['root', 'agent1', 'master']);

export function formatPinnedNoteScopeLabel(
  rawScope: string,
  opts: { workerVisible: boolean; visibility: PinnedNoteVisibility; orphanedTarget: boolean },
): string {
  try {
    const parsed = parseAndNormalizePinScope(rawScope);
    if (parsed.kind === 'string' && parsed.token) {
      const tok = parsed.token;
      const lower = tok.toLowerCase();
      if (GLOBAL_SCOPE_TOKENS.has(lower)) return '全局可见';
      if (lower === 'root' || lower === 'master') return '仅主对话';
      if (lower === 'worker') return '所有子助手';
      if (lower === 'dream') return '仅后台整理';
      if (lower === 'project') return '项目助手';
      if (tok.startsWith('actor:')) {
        const target = tok.slice(6).toLowerCase();
        if (ROOT_ACTOR_TOKENS.has(target)) return '仅主对话';
        return opts.orphanedTarget ? '指定子助手（已结束）' : '指定子助手';
      }
      if (tok.startsWith('project:')) {
        return opts.orphanedTarget ? '指定项目（已结束）' : '指定项目';
      }
      if (tok.startsWith('subtree:')) {
        const target = tok.slice(8).toLowerCase();
        if (ROOT_ACTOR_TOKENS.has(target) || opts.workerVisible) return '主助手与子助手';
        return opts.orphanedTarget ? '指定范围（已结束）' : '指定子助手';
      }
    } else if (parsed.rules) {
      const roles = new Set<string>();
      let hasInclude = false;
      let hasNonRootInclude = false;
      let hasSubtree = false;
      let hasExclude = false;
      for (const item of parsed.rules) {
        if (typeof item === 'string') {
          const lower = item.toLowerCase();
          if (GLOBAL_SCOPE_TOKENS.has(lower)) roles.add('*');
          else if (['root', 'master', 'project', 'worker', 'dream'].includes(lower)) roles.add(lower);
          else if (item.startsWith('subtree:')) hasSubtree = true;
          else {
            hasInclude = true;
            const target = item.startsWith('actor:') ? item.slice(6).toLowerCase() : lower;
            if (!ROOT_ACTOR_TOKENS.has(target)) hasNonRootInclude = true;
          }
        } else {
          for (const r of item.roles ?? []) roles.add(r.toLowerCase());
          if ((item.include?.length ?? 0) > 0) {
            hasInclude = true;
            for (const inc of item.include ?? []) {
              const target = inc.startsWith('actor:') ? inc.slice(6).toLowerCase() : inc.toLowerCase();
              if (!ROOT_ACTOR_TOKENS.has(target)) hasNonRootInclude = true;
            }
          }
          if ((item.subtree?.length ?? 0) > 0) hasSubtree = true;
          if ((item.exclude?.length ?? 0) > 0) hasExclude = true;
        }
      }
      if (!hasExclude && (roles.has('*') || roles.has('all'))) return '全局可见';
      const hasRoot = roles.has('root') || roles.has('master');
      const hasWorker = roles.has('worker');
      if (!hasExclude && hasRoot && hasWorker) return '主助手与子助手';
      if (!hasExclude && !roles.has('dream') && hasRoot && !hasWorker && !hasInclude && !hasSubtree) {
        return roles.has('project') ? '主对话与项目助手' : '仅主对话';
      }
      if (!hasExclude && roles.size === 0 && hasInclude && !hasNonRootInclude && !hasSubtree) {
        return '仅主对话';
      }
      if (!hasExclude && hasWorker && !hasRoot && !hasInclude && !hasSubtree) return '所有子助手';
      if (!hasExclude && roles.has('dream') && roles.size === 1 && !hasInclude && !hasSubtree) return '仅后台整理';
      if (hasExclude || roles.has('dream')) return opts.orphanedTarget ? '指定范围（已结束）' : '指定范围';
    }
  } catch {
    // Fall back to semantic visibility classification below.
  }
  if (opts.workerVisible) return '主助手与子助手';
  if (opts.visibility === 'root-only') return '仅主对话';
  if (opts.visibility === 'targeted-worker') return opts.orphanedTarget ? '指定子助手（已结束）' : '指定子助手';
  return opts.orphanedTarget ? '指定范围（已结束）' : '指定范围';
}

function describeRawNoteScope(
  rawScope: unknown,
  fallbackScope: string,
): { scope: string; scopeLabel: string; workerVisible: boolean } {
  let scope = fallbackScope;
  if (typeof rawScope === 'string' && rawScope.trim()) {
    try {
      scope = parseAndNormalizePinScope(rawScope.trim()).normalized;
    } catch {
      scope = fallbackScope;
    }
  }
  const workerVisible = isPinnedScopeVisibleToWorkers(scope);
  const lower = scope.toLowerCase();
  const visibility: PinnedNoteVisibility = workerVisible
    ? 'worker-visible'
    : lower === 'root' || lower === 'master' || lower === 'actor:root' || lower === 'actor:agent1'
      ? 'root-only'
      : 'scoped';
  return {
    scope,
    scopeLabel: formatPinnedNoteScopeLabel(scope, { workerVisible, visibility, orphanedTarget: false }),
    workerVisible,
  };
}

export interface RecordReaderOptions<TFile = unknown> {
  getIssueSummaryById?: (
    idOrNum: string,
  ) => { body: string; updated_at: number; title: string } | null;
  extractFileLinks?: (text: string) => TFile[];
}

export class RecordReadOnlyReader<TFile = unknown> {
  private readonly ctx: ReadOnlyStoreContext;
  private readonly getIssueSummaryById?: RecordReaderOptions<TFile>['getIssueSummaryById'];
  private readonly extractFileLinks?: (text: string) => TFile[];

  private readonly stmtInboxBySeq: StatementSync;
  private readonly stmtInboxByRefId: StatementSync;
  private readonly stmtViewEntryById: StatementSync | null;
  private readonly stmtIssueByNote: StatementSync;
  private readonly stmtIssueByIdFallback: StatementSync;
  private readonly stmtIssueByNumFallback: StatementSync;
  private readonly stmtMessageByLegacyId: StatementSync;

  constructor(ctx: ReadOnlyStoreContext, opts: RecordReaderOptions<TFile> = {}) {
    this.ctx = ctx;
    this.getIssueSummaryById = opts.getIssueSummaryById;
    this.extractFileLinks = opts.extractFileLinks;
    this.stmtInboxBySeq = ctx.db.prepare(
      `SELECT seq, target_actor_id, sender_id, kind, ref_id, payload, read_urgency, drained_at, created_at FROM inbox WHERE seq = ?`,
    );
    this.stmtInboxByRefId = ctx.db.prepare(
      `SELECT seq, target_actor_id, sender_id, kind, ref_id, payload, read_urgency, drained_at, created_at FROM inbox WHERE ref_id = ? AND kind != 'issue.read' AND (NOT json_valid(payload) OR COALESCE(json_extract(payload, '$.cc'), 0) != 1) ORDER BY seq DESC LIMIT 1`,
    );
    this.stmtViewEntryById = tryPrepareStatement(
      ctx.db,
      `SELECT entry_id, actor_id, entry_kind, trace_id, created_at FROM view_entries WHERE active = 1 AND entry_id = ? ORDER BY id DESC LIMIT 1`,
    );
    this.stmtIssueByNote = ctx.db.prepare(
      `SELECT ${ISSUE_COLS} FROM issues WHERE json_extract(meta, '$.note') = ? LIMIT 1`,
    );
    this.stmtIssueByIdFallback = ctx.db.prepare(
      `SELECT body, updated_at, title FROM issues WHERE id = ?`,
    );
    this.stmtIssueByNumFallback = ctx.db.prepare(
      `SELECT body, updated_at, title FROM issues WHERE num = ?`,
    );
    this.stmtMessageByLegacyId = ctx.db.prepare(
      `SELECT ${MSG_COLS} FROM messages_meta WHERE kind IN ('note', 'compact') AND json_valid(meta) AND json_extract(meta, '$.legacyId') = ? LIMIT 1`,
    );
  }

  private lookupIssueSummary(idOrNum: string) {
    if (this.getIssueSummaryById) return this.getIssueSummaryById(idOrNum);
    const trimmed = idOrNum.trim();
    if (!trimmed) return null;
    let row = this.stmtIssueByIdFallback.get(trimmed) as
      | { body: string; updated_at: number; title: string }
      | undefined;
    if (!row) {
      const m = /^I?(\d+)$/i.exec(trimmed);
      if (m) {
        row = this.stmtIssueByNumFallback.get(Number.parseInt(m[1]!, 10)) as
          | { body: string; updated_at: number; title: string }
          | undefined;
      }
    }
    return row ? { ...row, updated_at: Number(row.updated_at) } : null;
  }

  readRecord(
    name: string,
    opts: { from?: number; lines?: string; now?: number; quote?: boolean } = {},
  ): RoRecordReadView<TFile> | null {
    const trimmed = name.trim();
    if (!trimmed) return null;
    const now = opts.now ?? Date.now();
    const kind = inferRecordKind(trimmed);

    const finalize = (view: RoRecordReadView<TFile>): RoRecordReadView<TFile> => {
      const isInput = view.kind === 'input';
      const fromStr =
        typeof view.from === 'string' && view.from
          ? view.from
          : isInput
            ? 'user'
            : this.ctx.getRootActorId();
      const enriched: RoRecordReadView<TFile> = {
        ...view,
        ...(isInput
          ? {
              author: view.author ?? { kind: 'person', human: true },
              person: view.person ?? true,
              title: view.title ?? firstLineTitle(view.text || view.name, 80),
            }
          : {}),
      };
      if (opts.quote && !enriched.quote) {
        enriched.quote = {
          name: enriched.name,
          from: fromStr,
          at: enriched.at ?? 0,
          ...(isInput ? { author: enriched.author ?? { kind: 'person', human: true } } : {}),
          text: enriched.text,
        };
      }
      return enriched;
    };

    const buildTextView = (
      fullText: string,
      recKind: string,
      author: string,
      at: number,
      title?: string,
      expired = false,
      refs: Record<string, unknown> = {},
    ): RoRecordReadView<TFile> => {
      const sliced = sliceRecordText(fullText, opts);
      const files = this.extractFileLinks ? this.extractFileLinks(fullText) : [];
      return finalize({
        name: trimmed,
        kind: recKind,
        text: sliced.text,
        from: opts.lines ? sliced.from : author,
        start: sliced.from,
        size: sliced.total,
        next: sliced.next,
        total: sliced.total,
        expired,
        at,
        ...(title !== undefined ? { title } : {}),
        refs,
        ...(files.length > 0 ? { files } : {}),
      });
    };

    let msg = this.ctx.stmtMessageById.get(trimmed) as unknown as RawMessageRow | undefined;
    if (!msg && /^(?:note|mem)-/i.test(trimmed)) {
      msg = this.stmtMessageByLegacyId.get(trimmed) as unknown as RawMessageRow | undefined;
    }
    if (msg) {
      const msgMeta = safeParseJsonOrEmpty(msg.meta) as Record<string, unknown>;
      const msgFullText =
        typeof msgMeta.content === 'string' && msgMeta.content.length > 0
          ? msgMeta.content
          : msg.summary;
      const msgKind = msg.kind || kind;
      const cliSource =
        msgKind === 'cli_history' && typeof msgMeta.source === 'string' && msgMeta.source.trim()
          ? msgMeta.source.trim()
          : undefined;
      const cliRefs: Record<string, unknown> =
        msgKind === 'cli_history'
          ? {
              ...(cliSource ? { source: cliSource } : {}),
              ...(typeof msgMeta.projectPath === 'string' && msgMeta.projectPath.trim()
                ? { projectPath: msgMeta.projectPath.trim() }
                : {}),
              ...(typeof msgMeta.projectName === 'string' && msgMeta.projectName.trim()
                ? { projectName: msgMeta.projectName.trim() }
                : {}),
            }
          : {};
      const author =
        msgKind === 'input'
          ? typeof msgMeta.from === 'string' && msgMeta.from.trim()
            ? msgMeta.from.trim()
            : 'user'
          : msgKind === 'cli_history'
            ? (cliSource || 'cli_history')
            : msg.actor_id || this.ctx.getRootActorId();
      if (msg.trace_id) {
        const msgTrace = readTrace(this.ctx.db, this.ctx.tracesDir, msg.trace_id, now);
        if (msgTrace.hit) {
          return buildTextView(
            msgTrace.content,
            msgKind,
            author,
            Number(msg.created_at),
            firstLineTitle(msgTrace.content, 80),
            false,
            cliRefs,
          );
        }
        const isToolMsg = msgKind === 'tool' || trimmed.startsWith('tool');
        const fallbackText = isToolMsg ? EXPIRED_TOOL_PLACEHOLDER : msgFullText || EXPIRED_TOOL_PLACEHOLDER;
        return buildTextView(
          fallbackText,
          msgKind,
          author,
          Number(msg.created_at),
          isToolMsg ? undefined : firstLineTitle(fallbackText, 80),
          isToolMsg || !msgFullText,
          cliRefs,
        );
      }
      return buildTextView(
        msgFullText,
        msgKind,
        author,
        Number(msg.created_at),
        firstLineTitle(msgFullText, 80),
        false,
        cliRefs,
      );
    }

    const traceRes = readTrace(this.ctx.db, this.ctx.tracesDir, trimmed, now);
    if (traceRes.hit) {
      const sliced = sliceRecordText(traceRes.content, opts);
      return finalize({
        name: trimmed,
        kind,
        text: sliced.text,
        from: sliced.from,
        next: sliced.next,
        total: sliced.total,
        expired: false,
      });
    }

    if (trimmed.startsWith('tool')) {
      return finalize({
        name: trimmed,
        kind: 'tool',
        text: EXPIRED_TOOL_PLACEHOLDER,
        from: 0,
        next: null,
        total: EXPIRED_TOOL_PLACEHOLDER.length,
        expired: true,
      });
    }

    if (trimmed.startsWith('body:') || /^I\d+$/i.test(trimmed)) {
      const issue = this.lookupIssueSummary(trimmed.startsWith('body:') ? trimmed.slice(5) : trimmed);
      if (issue) {
        return buildTextView(
          issue.body,
          trimmed.startsWith('body:') ? 'note' : 'issue',
          this.ctx.getRootActorId(),
          issue.updated_at,
          issue.title,
        );
      }
    }

    const inboxMatch = /^inbox:(\d+)$/.exec(trimmed);
    const inboxRow = (
      inboxMatch
        ? this.stmtInboxBySeq.get(Number.parseInt(inboxMatch[1]!, 10))
        : this.stmtInboxByRefId.get(trimmed)
    ) as unknown as RawInboxRow | undefined;
    if (inboxRow) {
      const text = extractFeedText(safeParseJsonOrEmpty(inboxRow.payload));
      const sender =
        inboxRow.sender_id === 'root' ? this.ctx.getRootActorId() : inboxRow.sender_id;
      const recKind = inboxMatch ? 'message' : kind === 'trace' ? inboxRow.kind || 'message' : kind;
      return buildTextView(
        text,
        recKind,
        sender,
        Number(inboxRow.created_at),
        inboxMatch ? undefined : firstLineTitle(text, 80),
      );
    }
    if (trimmed.startsWith('note')) {
      const issueRow = this.stmtIssueByNote.get(trimmed) as unknown as RawIssueProjectionRow | undefined;
      if (issueRow) {
        return buildTextView(
          issueRow.body,
          'note',
          this.ctx.getRootActorId(),
          Number(issueRow.updated_at),
          issueRow.title,
        );
      }
    }

    const viewEntry = this.stmtViewEntryById?.get(trimmed) as
      | {
          entry_id: string;
          actor_id: string;
          entry_kind: string;
          trace_id: string | null;
          created_at: number;
        }
      | undefined;
    if (viewEntry) {
      const vt = viewEntry.trace_id
        ? readTrace(this.ctx.db, this.ctx.tracesDir, viewEntry.trace_id, now)
        : null;
      const text = vt?.hit ? vt.content : '';
      const vKind = viewEntry.entry_kind || kind;
      return buildTextView(
        text,
        vKind,
        vKind === 'input' ? 'user' : viewEntry.actor_id,
        Number(viewEntry.created_at),
        firstLineTitle(text || trimmed, 80),
        !vt?.hit,
      );
    }

    if (opts.quote && /^(?:input|message|note)\d+$/.test(trimmed)) {
      return buildTextView('', kind, kind === 'input' ? 'user' : this.ctx.getRootActorId(), 0, trimmed, true);
    }

    return null;
  }

  private toNoteView(row: RawMessageRow): RoNoteView {
    const meta = safeParseJsonOrEmpty(row.meta) as Record<string, unknown>;
    let text = typeof meta.content === 'string' && meta.content.length > 0 ? meta.content : '';
    if (!text && row.trace_id) {
      const traceRes = readTrace(this.ctx.db, this.ctx.tracesDir, row.trace_id);
      if (traceRes.hit) text = traceRes.content;
    }
    if (!text) text = row.summary;
    const isNote = row.kind === 'note';
    const isPinned = isNote && meta.systemPin === true;
    const scopeDesc = isNote ? describeRawNoteScope(meta.scope, isPinned ? 'global' : 'workspace') : null;
    const wasPinned = isNote && (meta.systemPin === false || typeof meta.unpinnedAt === 'number');
    const unpinnedAt =
      isNote && typeof meta.unpinnedAt === 'number' && Number.isFinite(meta.unpinnedAt)
        ? meta.unpinnedAt
        : null;
    const explicitTopic =
      isNote &&
      typeof meta.topic === 'string' &&
      meta.topic.trim().length > 0 &&
      (meta.topicSource === 'explicit' ||
        (meta.topicSource == null && meta.topic !== deriveNoteTopic(text, row.id)))
        ? meta.topic
        : undefined;
    const pinnedBy =
      isNote && typeof meta.pinnedBy === 'string' && meta.pinnedBy.trim()
        ? meta.pinnedBy.trim()
        : undefined;
    return {
      id: row.id,
      actor_id: row.actor_id,
      kind: row.kind,
      text,
      summary: row.summary,
      sources: Array.isArray(meta.sources) ? (meta.sources as string[]) : [],
      trace_id: row.trace_id,
      created_at: Number(row.created_at),
      ...(isNote && scopeDesc
        ? {
            systemPin: isPinned,
            scope: scopeDesc.scope,
            scopeLabel: scopeDesc.scopeLabel,
            workerVisible: scopeDesc.workerVisible,
            wasPinned,
            unpinnedAt,
            ...(explicitTopic !== undefined ? { topic: explicitTopic } : {}),
            ...(pinnedBy !== undefined ? { pinnedBy } : {}),
          }
        : {}),
    };
  }

  listNotes(opts: { q?: string; before?: number | string; beforeRowid?: number; limit?: number } = {}): {
    notes: RoNoteView[];
    more: boolean;
    nextCursor: string | null;
  } {
    const limit = Math.max(1, Math.min(opts.limit ?? 100, 500));
    const where: string[] = [`kind IN ('note', 'compact')`];
    const params: (string | number)[] = [];
    if (opts.before !== undefined) {
      if (typeof opts.before === 'string') {
        const trimmed = opts.before.trim();
        const composite = /^(-?\d+):(\d+)$/.exec(trimmed);
        if (composite) {
          const ts = Number.parseInt(composite[1]!, 10);
          const rid = Number.parseInt(composite[2]!, 10);
          where.push(`(created_at < ? OR (created_at = ? AND rowid < ?))`);
          params.push(ts, ts, rid);
        } else if (/^-?\d+$/.test(trimmed)) {
          const ts = Number.parseInt(trimmed, 10);
          if (opts.beforeRowid !== undefined && Number.isFinite(opts.beforeRowid)) {
            where.push(`(created_at < ? OR (created_at = ? AND rowid < ?))`);
            params.push(ts, ts, opts.beforeRowid);
          } else {
            where.push(`created_at < ?`);
            params.push(ts);
          }
        }
      } else if (Number.isFinite(opts.before)) {
        if (opts.beforeRowid !== undefined && Number.isFinite(opts.beforeRowid)) {
          where.push(`(created_at < ? OR (created_at = ? AND rowid < ?))`);
          params.push(opts.before, opts.before, opts.beforeRowid);
        } else {
          where.push(`created_at < ?`);
          params.push(opts.before);
        }
      }
    }
    if (opts.q && opts.q.trim()) {
      const pat = escapeLikePattern(opts.q.trim());
      where.push(`(id LIKE ? ESCAPE '\\' OR summary LIKE ? ESCAPE '\\' OR meta LIKE ? ESCAPE '\\')`);
      params.push(pat, pat, pat);
    }
    const rows = this.ctx.db
      .prepare(
        `SELECT rowid, id, actor_id, role, kind, summary, trace_id, created_at, meta FROM messages_meta WHERE ${where.join(' AND ')} ORDER BY created_at DESC, rowid DESC LIMIT ?`,
      )
      .all(...params, limit + 1) as unknown as RawMessageRow[];
    const more = rows.length > limit;
    const pageRows = more ? rows.slice(0, limit) : rows;
    const lastRow = pageRows.length > 0 ? pageRows[pageRows.length - 1] : undefined;
    const nextCursor =
      more && lastRow && lastRow.rowid !== undefined
        ? `${Number(lastRow.created_at)}:${Number(lastRow.rowid)}`
        : null;
    return {
      notes: pageRows.map((r) => this.toNoteView(r)),
      more,
      nextCursor,
    };
  }

  getNoteById(id: string): RoNoteView | null {
    const trimmed = id.trim();
    let row = this.ctx.stmtMessageById.get(trimmed) as unknown as RawMessageRow | undefined;
    if (!row && /^\d+$/.test(trimmed)) {
      row = this.ctx.stmtMessageById.get(`note${trimmed}`) as unknown as RawMessageRow | undefined;
    }
    if (!row && /^(?:note|mem)-/i.test(trimmed)) {
      row = this.stmtMessageByLegacyId.get(trimmed) as unknown as RawMessageRow | undefined;
    }
    if (row && (row.kind === 'note' || row.kind === 'compact')) return this.toNoteView(row);
    return null;
  }
}
