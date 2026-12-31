// Defensive read-only reader for OpenCode SQLite databases (`opencode.db`).
// Introspects tables and columns via `sqlite_master` / `PRAGMA table_info` so
// OpenCode v1 (`session`/`message`/`part`/`project`) and v2 (`session_v2`/
// `session_message`/`project`/`project_directory`/`workspace`/`worktree`)
// schemas are read safely without ever mutating the database or leaking handles.

import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import { forEachChunk, sqlPlaceholders, withReadOnlyDb } from './db.ts';

const SAFE_IDENT_RE = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
const DEFAULT_MAX_MESSAGES = 2_000;
const DEFAULT_BUSY_TIMEOUT_MS = 1_500;
const MAX_METADATA_ROWS = 50_000;
const PART_LOOKUP_CHUNK_SIZE = 200;

export interface OpenCodeSqliteUserMessage {
  readonly id: string;
  readonly sessionId?: string;
  readonly timestampMs: number;
  readonly cwd: string | null;
  readonly textBlocks: readonly string[];
}

export interface ReadOpenCodeSqliteHistoryOptions {
  readonly cutoffMs: number;
  readonly fallbackTimestampMs?: number;
  readonly maxMessages?: number;
  readonly busyTimeoutMs?: number;
}

export interface ReadOpenCodeSqliteHistoryResult {
  readonly messages: readonly OpenCodeSqliteUserMessage[];
  readonly warnings: readonly string[];
}

function quoteIdent(name: string): string {
  if (!SAFE_IDENT_RE.test(name)) {
    throw new Error(`Unsafe SQLite identifier: ${name}`);
  }
  return `"${name}"`;
}

function asNonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function parseJsonMaybe(raw: unknown): unknown {
  if (typeof raw !== 'string') return raw;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const ch = trimmed[0];
  if (ch !== '{' && ch !== '[') return raw;
  try {
    return JSON.parse(trimmed);
  } catch {
    return raw;
  }
}

function parseTimestampMs(raw: unknown, fallbackMs: number): number {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return raw > 1e12 ? raw : raw * 1000;
  }
  if (typeof raw === 'bigint') {
    const n = Number(raw);
    if (Number.isFinite(n) && n > 0) return n > 1e12 ? n : n * 1000;
  }
  if (typeof raw === 'string' && raw.trim()) {
    const trimmed = raw.trim();
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      const n = Number(trimmed);
      if (Number.isFinite(n) && n > 0) return n > 1e12 ? n : n * 1000;
    }
    const parsed = Date.parse(trimmed);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallbackMs;
}

function listTables(db: DatabaseSync): Map<string, string> {
  const map = new Map<string, string>();
  const rows = db
    .prepare(`SELECT name FROM sqlite_master WHERE type IN ('table', 'view')`)
    .all() as Array<{ name?: unknown }>;
  for (const row of rows) {
    const name = asNonEmptyString(row.name);
    if (name && SAFE_IDENT_RE.test(name)) {
      map.set(name.toLowerCase(), name);
    }
  }
  return map;
}

function getColumnMap(db: DatabaseSync, tableName: string): Map<string, string> {
  const map = new Map<string, string>();
  const rows = db.prepare(`PRAGMA table_info(${quoteIdent(tableName)})`).all() as Array<{ name?: unknown }>;
  for (const row of rows) {
    const name = asNonEmptyString(row.name);
    if (name && SAFE_IDENT_RE.test(name)) {
      map.set(name.toLowerCase(), name);
    }
  }
  return map;
}

function pickColumn(cols: ReadonlyMap<string, string>, candidates: readonly string[]): string | null {
  for (const candidate of candidates) {
    const exact = cols.get(candidate.toLowerCase());
    if (exact) return exact;
  }
  return null;
}

function extractDirFromObject(obj: Record<string, unknown> | null): string | null {
  if (!obj) return null;
  const direct =
    asNonEmptyString(obj.directory) ??
    asNonEmptyString(obj.cwd) ??
    asNonEmptyString(obj.worktree) ??
    asNonEmptyString(obj.path) ??
    asNonEmptyString(obj.root) ??
    asNonEmptyString(obj.workspaceDir) ??
    asNonEmptyString(obj.workspace_dir) ??
    asNonEmptyString(obj.projectDir) ??
    asNonEmptyString(obj.project_dir);
  if (direct) return direct;
  const pathObj = asRecord(obj.path);
  if (pathObj) {
    return asNonEmptyString(pathObj.cwd) ?? asNonEmptyString(pathObj.root) ?? asNonEmptyString(pathObj.directory);
  }
  const info = asRecord(obj.info);
  if (info) {
    return extractDirFromObject(info);
  }
  return null;
}

function isTruthyFlag(value: unknown): boolean {
  return value === true || value === 1 || value === '1' || value === 'true';
}

function extractTextBlocksFromValue(value: unknown, out: string[]): void {
  if (typeof value === 'string') {
    if (value.trim()) out.push(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      if (typeof item === 'string') {
        if (item.trim()) out.push(item);
        continue;
      }
      const obj = asRecord(item);
      if (!obj) continue;
      if (isTruthyFlag(obj.synthetic) || isTruthyFlag(obj.ignored)) continue;
      const pType = typeof obj.type === 'string' ? obj.type.trim().toLowerCase() : '';
      if (pType !== '' && pType !== 'text' && pType !== 'input_text') continue;
      const txt =
        typeof obj.text === 'string'
          ? obj.text
          : typeof obj.content === 'string'
            ? obj.content
            : pType !== '' && typeof obj.value === 'string'
              ? obj.value
              : null;
      if (txt && txt.trim()) out.push(txt);
    }
    return;
  }
  const obj = asRecord(value);
  if (!obj) return;
  if (isTruthyFlag(obj.synthetic) || isTruthyFlag(obj.ignored)) return;
  if (Array.isArray(obj.parts)) {
    extractTextBlocksFromValue(obj.parts, out);
    return;
  }
  const pType = typeof obj.type === 'string' ? obj.type.trim().toLowerCase() : '';
  if (pType !== '' && pType !== 'text' && pType !== 'input_text') return;
  if (typeof obj.text === 'string' && obj.text.trim()) {
    out.push(obj.text);
  } else if (typeof obj.content === 'string' && obj.content.trim()) {
    out.push(obj.content);
  } else if (Array.isArray(obj.content)) {
    extractTextBlocksFromValue(obj.content, out);
  }
}

function loadIdDirectoryMap(
  db: DatabaseSync,
  tableName: string | undefined,
  fkColCandidates: readonly string[],
  fallbackByFk?: ReadonlyMap<string, string>,
): { byId: Map<string, string>; byFk: Map<string, string> } {
  const byId = new Map<string, string>();
  const byFk = new Map<string, string>();
  if (!tableName) return { byId, byFk };
  try {
    const cols = getColumnMap(db, tableName);
    const idCol = pickColumn(cols, ['id']);
    const dirCol = pickColumn(cols, ['directory', 'worktree', 'path', 'cwd', 'root', 'dir', 'root_dir', 'project_dir']);
    const fkCol = pickColumn(cols, fkColCandidates);
    const dataCol = pickColumn(cols, ['data', 'metadata', 'meta', 'info']);
    const selected = [...new Set([idCol, dirCol, fkCol, dataCol].filter((c): c is string => c !== null))];
    if (selected.length === 0) return { byId, byFk };
    const sql = `SELECT ${selected.map(quoteIdent).join(', ')} FROM ${quoteIdent(tableName)} LIMIT ?`;
    const rows = db.prepare(sql).all(MAX_METADATA_ROWS) as Array<Record<string, unknown>>;
    for (const row of rows) {
      const id = idCol ? asNonEmptyString(row[idCol]) : null;
      const fk = fkCol ? asNonEmptyString(row[fkCol]) : null;
      const parsedData = dataCol ? asRecord(parseJsonMaybe(row[dataCol])) : null;
      const resolvedFk =
        fk ??
        asNonEmptyString(parsedData?.project_id) ??
        asNonEmptyString(parsedData?.projectID);
      const dir =
        (dirCol ? asNonEmptyString(row[dirCol]) : null) ??
        extractDirFromObject(parsedData) ??
        (resolvedFk && fallbackByFk ? fallbackByFk.get(resolvedFk) ?? null : null);
      if (!dir) continue;
      if (id) byId.set(id, dir);
      if (resolvedFk && !byFk.has(resolvedFk)) byFk.set(resolvedFk, dir);
    }
  } catch {
    // Auxiliary table schema mismatch is non-fatal.
  }
  return { byId, byFk };
}

function loadSessionCwdMap(
  db: DatabaseSync,
  tables: ReadonlyMap<string, string>,
): Map<string, string> {
  const projectMap = loadIdDirectoryMap(db, tables.get('project'), []);
  const projectDirMap = loadIdDirectoryMap(
    db,
    tables.get('project_directory'),
    ['project_id', 'projectid'],
    projectMap.byId,
  );
  // Merge project_directory lookup into projectMap.byId when project lacks a direct worktree path
  for (const [projId, dir] of projectDirMap.byFk) {
    if (!projectMap.byId.has(projId)) projectMap.byId.set(projId, dir);
  }
  const workspaceMap = loadIdDirectoryMap(
    db,
    tables.get('workspace'),
    ['project_id', 'projectid'],
    projectMap.byId,
  );
  const worktreeMap = loadIdDirectoryMap(
    db,
    tables.get('worktree'),
    ['project_id', 'projectid'],
    projectMap.byId,
  );

  const sessionCwdById = new Map<string, string>();
  for (const sessionTableKey of ['session', 'session_v2']) {
    const tableName = tables.get(sessionTableKey);
    if (!tableName) continue;
    try {
      const cols = getColumnMap(db, tableName);
      const idCol = pickColumn(cols, ['id', 'session_id', 'sessionid']);
      if (!idCol) continue;
      const dirCol = pickColumn(cols, ['directory', 'cwd', 'worktree', 'path', 'workspace_dir', 'project_dir']);
      const wtCol = pickColumn(cols, ['worktree_id', 'worktreeid']);
      const wsCol = pickColumn(cols, ['workspace_id', 'workspaceid']);
      const pdCol = pickColumn(cols, ['project_directory_id', 'projectdirectoryid']);
      const projCol = pickColumn(cols, ['project_id', 'projectid']);
      const dataCol = pickColumn(cols, ['data', 'metadata', 'meta', 'info']);
      const selected = [...new Set([idCol, dirCol, wtCol, wsCol, pdCol, projCol, dataCol].filter((c): c is string => c !== null))];
      const sql = `SELECT ${selected.map(quoteIdent).join(', ')} FROM ${quoteIdent(tableName)} LIMIT ?`;
      const rows = db.prepare(sql).all(MAX_METADATA_ROWS) as Array<Record<string, unknown>>;
      for (const row of rows) {
        const sid = asNonEmptyString(row[idCol]);
        if (!sid) continue;
        const parsedData = dataCol ? asRecord(parseJsonMaybe(row[dataCol])) : null;
        const wtId = (wtCol ? asNonEmptyString(row[wtCol]) : null) ?? asNonEmptyString(parsedData?.worktree_id) ?? asNonEmptyString(parsedData?.worktreeID);
        const wsId = (wsCol ? asNonEmptyString(row[wsCol]) : null) ?? asNonEmptyString(parsedData?.workspace_id) ?? asNonEmptyString(parsedData?.workspaceID);
        const pdId = (pdCol ? asNonEmptyString(row[pdCol]) : null) ?? asNonEmptyString(parsedData?.project_directory_id);
        const projId = (projCol ? asNonEmptyString(row[projCol]) : null) ?? asNonEmptyString(parsedData?.project_id) ?? asNonEmptyString(parsedData?.projectID);

        const dir =
          (dirCol ? asNonEmptyString(row[dirCol]) : null) ??
          extractDirFromObject(parsedData) ??
          (wtId ? worktreeMap.byId.get(wtId) ?? null : null) ??
          (wsId ? workspaceMap.byId.get(wsId) ?? null : null) ??
          (pdId ? projectDirMap.byId.get(pdId) ?? null : null) ??
          (projId ? projectMap.byId.get(projId) ?? null : null);
        if (dir) sessionCwdById.set(sid, dir);
      }
    } catch {
      // Non-fatal: continue with remaining session tables.
    }
  }
  return sessionCwdById;
}

function loadPartsForMessageIds(
  db: DatabaseSync,
  tables: ReadonlyMap<string, string>,
  messageIds: readonly string[],
): Map<string, string[]> {
  const partsByMsgId = new Map<string, string[]>();
  if (messageIds.length === 0) return partsByMsgId;

  for (const partTableKey of ['session_part', 'message_part', 'part']) {
    const tableName = tables.get(partTableKey);
    if (!tableName) continue;
    try {
      const cols = getColumnMap(db, tableName);
      const msgIdCol = pickColumn(cols, ['message_id', 'messageid', 'session_message_id']);
      if (!msgIdCol) continue;
      const orderCol = pickColumn(cols, ['time_created', 'created_at', 'idx', 'index', 'seq', 'id']);
      const dataCol = pickColumn(cols, ['data', 'payload']);
      const typeCol = pickColumn(cols, ['type', 'kind']);
      const textCol = pickColumn(cols, ['text', 'content', 'body']);
      const syntheticCol = pickColumn(cols, ['synthetic']);
      const ignoredCol = pickColumn(cols, ['ignored']);
      const selected = [
        ...new Set([msgIdCol, orderCol, dataCol, typeCol, textCol, syntheticCol, ignoredCol].filter((c): c is string => c !== null)),
      ];
      const orderClause = orderCol ? ` ORDER BY ${quoteIdent(orderCol)} ASC` : '';
      const remaining = messageIds.filter((id) => !partsByMsgId.has(id));
      if (remaining.length === 0) break;

      forEachChunk(remaining, PART_LOOKUP_CHUNK_SIZE, (chunk) => {
        const sql = `SELECT ${selected.map(quoteIdent).join(', ')} FROM ${quoteIdent(tableName)} WHERE ${quoteIdent(msgIdCol)} IN (${sqlPlaceholders(chunk.length)})${orderClause}`;
        const rows = db.prepare(sql).all(...(chunk as SQLInputValue[])) as Array<Record<string, unknown>>;
        for (const row of rows) {
          const mid = asNonEmptyString(row[msgIdCol]);
          if (!mid) continue;
          if (syntheticCol && isTruthyFlag(row[syntheticCol])) continue;
          if (ignoredCol && isTruthyFlag(row[ignoredCol])) continue;

          const blocks: string[] = [];
          if (dataCol && row[dataCol] !== null && row[dataCol] !== undefined) {
            const parsed = parseJsonMaybe(row[dataCol]);
            extractTextBlocksFromValue(parsed, blocks);
          }
          if (blocks.length === 0 && textCol && row[textCol] !== null && row[textCol] !== undefined) {
            const rowType = typeCol && typeof row[typeCol] === 'string' ? row[typeCol].trim().toLowerCase() : '';
            if (rowType === '' || rowType === 'text' || rowType === 'input_text') {
              extractTextBlocksFromValue(parseJsonMaybe(row[textCol]), blocks);
            }
          }
          if (blocks.length > 0) {
            const existing = partsByMsgId.get(mid);
            if (existing) existing.push(...blocks);
            else partsByMsgId.set(mid, blocks);
          }
        }
      });
    } catch {
      // Non-fatal: skip incompatible part table.
    }
  }
  return partsByMsgId;
}

function detectNumericCutoffParam(db: DatabaseSync, tableName: string, tsCol: string, cutoffMs: number): number | null {
  try {
    const sample = db
      .prepare(`SELECT ${quoteIdent(tsCol)} AS ts FROM ${quoteIdent(tableName)} WHERE ${quoteIdent(tsCol)} IS NOT NULL LIMIT 1`)
      .get() as { ts?: unknown } | undefined;
    if (!sample) return null;
    if (typeof sample.ts === 'number' && Number.isFinite(sample.ts)) {
      if (sample.ts > 1e12) return cutoffMs;
      if (sample.ts > 1e8) return Math.floor(cutoffMs / 1000);
    }
    if (typeof sample.ts === 'bigint') {
      const n = Number(sample.ts);
      if (n > 1e12) return cutoffMs;
      if (n > 1e8) return Math.floor(cutoffMs / 1000);
    }
  } catch {
    // ignore sample probe failure
  }
  return null;
}

interface PendingSqliteMessage {
  readonly id: string;
  readonly sessionId?: string;
  readonly timestampMs: number;
  readonly cwd: string | null;
  readonly textBlocks: string[];
}

/**
 * Opens an OpenCode SQLite database (`opencode.db`) strictly read-only,
 * introspects its schema defensively, and returns recent human-authored user
 * messages with resolved project/session directories. Always closes the handle.
 */
export function readOpenCodeSqliteHistory(
  dbPath: string,
  opts: ReadOpenCodeSqliteHistoryOptions,
): ReadOpenCodeSqliteHistoryResult {
  const warnings: string[] = [];
  const maxMessages = Math.max(1, Math.min(opts.maxMessages ?? DEFAULT_MAX_MESSAGES, 10_000));
  const fallbackMs = opts.fallbackTimestampMs ?? Date.now();
  const busyTimeoutMs = opts.busyTimeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS;

  try {
    return withReadOnlyDb(
      dbPath,
      (db) => {
        const tables = listTables(db);
        const msgTables = ['session_message', 'message']
          .map((k) => tables.get(k))
          .filter((name): name is string => name !== undefined);
        if (msgTables.length === 0) {
          return { messages: [], warnings };
        }

        const sessionCwdById = loadSessionCwdMap(db, tables);
        const pending: PendingSqliteMessage[] = [];
        const seenIds = new Set<string>();
        const needsPartLookup: string[] = [];

        for (const tableName of msgTables) {
          if (pending.length >= maxMessages) break;
          try {
            const cols = getColumnMap(db, tableName);
            const idCol = pickColumn(cols, ['id', 'message_id', 'messageid']);
            const sessionCol = pickColumn(cols, ['session_id', 'sessionid']);
            const roleCol = pickColumn(cols, ['role', 'sender', 'author', 'kind']);
            const tsCol = pickColumn(cols, [
              'time_created',
              'created_at',
              'createdat',
              'timestamp',
              'time',
              'time_updated',
              'updated_at',
            ]);
            const dirCol = pickColumn(cols, ['directory', 'cwd']);
            const partsCol = pickColumn(cols, ['parts']);
            const contentCol = pickColumn(cols, ['content', 'text', 'body']);
            const dataCol = pickColumn(cols, ['data', 'payload', 'message', 'info', 'metadata']);

            const selected = [
              ...new Set(
                [idCol, sessionCol, roleCol, tsCol, dirCol, partsCol, contentCol, dataCol].filter(
                  (c): c is string => c !== null,
                ),
              ),
            ];
            if (selected.length === 0) continue;

            const whereParts: string[] = [];
            const params: SQLInputValue[] = [];
            if (roleCol) {
              whereParts.push(`LOWER(CAST(${quoteIdent(roleCol)} AS TEXT)) = 'user'`);
            }
            if (tsCol && opts.cutoffMs > 0) {
              const numericCutoff = detectNumericCutoffParam(db, tableName, tsCol, opts.cutoffMs);
              if (numericCutoff !== null) {
                whereParts.push(`${quoteIdent(tsCol)} >= ?`);
                params.push(numericCutoff);
              }
            }
            const whereClause = whereParts.length > 0 ? ` WHERE ${whereParts.join(' AND ')}` : '';
            const orderClause = tsCol ? ` ORDER BY ${quoteIdent(tsCol)} DESC` : ' ORDER BY rowid DESC';
            const rowLimit = roleCol ? maxMessages * 2 : Math.max(maxMessages * 8, 8_000);
            params.push(rowLimit);

            const sql = `SELECT ${selected.map(quoteIdent).join(', ')} FROM ${quoteIdent(tableName)}${whereClause}${orderClause} LIMIT ?`;
            const rows = db.prepare(sql).all(...params) as Array<Record<string, unknown>>;

            for (const row of rows) {
              if (pending.length >= maxMessages) break;
              const parsedData = dataCol ? asRecord(parseJsonMaybe(row[dataCol])) : null;
              const dataInfo = asRecord(parsedData?.info);
              const dataInnerMsg = asRecord(parsedData?.message);

              const roleRaw =
                (roleCol ? asNonEmptyString(row[roleCol]) : null) ??
                asNonEmptyString(parsedData?.role) ??
                asNonEmptyString(dataInfo?.role) ??
                asNonEmptyString(dataInnerMsg?.role);
              if (!roleRaw || roleRaw.toLowerCase() !== 'user') continue;
              if (isTruthyFlag(parsedData?.synthetic) || isTruthyFlag(parsedData?.ignored)) continue;

              const timeObj = asRecord(parsedData?.time) ?? asRecord(dataInfo?.time);
              const ts = parseTimestampMs(
                (tsCol ? row[tsCol] : undefined) ??
                  timeObj?.created ??
                  parsedData?.createdAt ??
                  parsedData?.created_at ??
                  parsedData?.timestamp,
                fallbackMs,
              );
              if (ts < opts.cutoffMs) continue;

              const id =
                (idCol ? asNonEmptyString(row[idCol]) : null) ??
                asNonEmptyString(parsedData?.id) ??
                asNonEmptyString(dataInfo?.id) ??
                `${tableName}:${pending.length}`;
              if (seenIds.has(id)) continue;
              seenIds.add(id);

              const sessionId =
                (sessionCol ? asNonEmptyString(row[sessionCol]) : null) ??
                asNonEmptyString(parsedData?.sessionID) ??
                asNonEmptyString(parsedData?.session_id) ??
                asNonEmptyString(dataInfo?.sessionID) ??
                asNonEmptyString(dataInfo?.session_id) ??
                undefined;
              const cwd =
                (dirCol ? asNonEmptyString(row[dirCol]) : null) ??
                extractDirFromObject(parsedData) ??
                (sessionId ? sessionCwdById.get(sessionId) ?? null : null);

              // Extract real human-authored text blocks; never fall back to LLM summary.title.
              const textBlocks: string[] = [];
              if (partsCol && row[partsCol] !== null && row[partsCol] !== undefined) {
                extractTextBlocksFromValue(parseJsonMaybe(row[partsCol]), textBlocks);
              }
              if (textBlocks.length === 0 && parsedData && Array.isArray(parsedData.parts)) {
                extractTextBlocksFromValue(parsedData.parts, textBlocks);
              }
              if (textBlocks.length === 0 && dataInnerMsg && Array.isArray(dataInnerMsg.parts)) {
                extractTextBlocksFromValue(dataInnerMsg.parts, textBlocks);
              }
              if (textBlocks.length === 0 && contentCol && row[contentCol] !== null && row[contentCol] !== undefined) {
                extractTextBlocksFromValue(parseJsonMaybe(row[contentCol]), textBlocks);
              }
              if (textBlocks.length === 0 && parsedData) {
                if (parsedData.content !== undefined) {
                  extractTextBlocksFromValue(parsedData.content, textBlocks);
                } else if (typeof parsedData.text === 'string') {
                  extractTextBlocksFromValue(parsedData.text, textBlocks);
                } else if (dataInnerMsg) {
                  extractTextBlocksFromValue(dataInnerMsg.content ?? dataInnerMsg.text, textBlocks);
                }
              }

              if (textBlocks.length === 0 && idCol && asNonEmptyString(row[idCol])) {
                needsPartLookup.push(id);
              }
              pending.push({ id, sessionId, timestampMs: ts, cwd, textBlocks });
            }
          } catch {
            warnings.push(`Skipped unreadable OpenCode SQLite table ${tableName}`);
          }
        }

        if (needsPartLookup.length > 0) {
          const partsByMsgId = loadPartsForMessageIds(db, tables, needsPartLookup);
          for (const item of pending) {
            if (item.textBlocks.length === 0) {
              const found = partsByMsgId.get(item.id);
              if (found && found.length > 0) item.textBlocks.push(...found);
            }
          }
        }

        const messages: OpenCodeSqliteUserMessage[] = pending.filter((m) => m.textBlocks.length > 0);
        return { messages, warnings };
      },
      { busyTimeoutMs },
    );
  } catch {
    warnings.push('Skipped unreadable OpenCode SQLite database');
    return { messages: [], warnings };
  }
}
