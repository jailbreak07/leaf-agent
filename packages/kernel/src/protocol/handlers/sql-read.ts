import { fork } from 'node:child_process';
import path from 'node:path';
import { resolveLeafRuntimeRoot } from '../../../../platform/src/index.ts';
import { constants as sqliteConstants, type DatabaseSync } from 'node:sqlite';
import {
  canActorReadInboxRow,
  matchesPinnedScopes,
  openReadOnlyDb,
  type ActorVisibilityScope,
  resolveActorVisibilityScope,
} from '../../../../store/src/index.ts';
import { makeCodedError, makeInvalidParams, makeFailedPrecondition } from './handler-context.ts';
import { resolveCallerIdentity, type KernelCallerIdentity } from './subtree-authz.ts';
import type { KernelHandlerContext } from './handler-context.ts';
import type { SqlReadRequest } from '../context-read.ts';

export const DEFAULT_SQL_PROXY_ROW_LIMIT = 200;
export const MAX_SQL_PROXY_ROW_LIMIT = 10_000;
export const DEFAULT_SQL_PROXY_BYTES = 4 * 1024 * 1024;
export const MAX_SQL_PROXY_BYTES = 16 * 1024 * 1024;

const READONLY_PRAGMAS = new Set([
  'table_info', 'table_xinfo', 'table_list', 'index_list', 'index_info',
  'index_xinfo', 'foreign_key_list', 'data_version',
]);

const WORKER_SAFE_VIEWS = new Set([
  'ctx_actors', 'ctx_issues', 'ctx_messages', 'ctx_notes', 'ctx_inbox', 'ctx_trace_index',
]);
const WORKER_SAFE_TABLES = new Set([
  'sqlite_master', 'sqlite_schema', 'sqlite_temp_master', 'sqlite_temp_schema',
  'issues', 'issue_deps', 'issue_close_events', 'owner_requests', 'deliverables', 'deliverables_meta',
  'actors', 'actor_issues', 'actor_issue_sessions', 'actor_waits', 'trace_index', 'trace_annotations', 'search_edges', 'search_temporal',
]);

function isWorkerSafeTable(table: string): boolean {
  return WORKER_SAFE_VIEWS.has(table) || WORKER_SAFE_TABLES.has(table) ||
    /^(?:issues_fts_v2|deliverables_fts_v3)(?:_(?:data|idx|content|docsize|config))?$/.test(table);
}

function installAuthorizer(db: DatabaseSync, worker: boolean, query: string): void {
  if (typeof db.setAuthorizer !== 'function') {
    throw makeFailedPrecondition('SQL proxy requires SQLite authorizer support');
  }
  // SQLite also labels reads in a CTE with its name. Never accept a view
  // name as authority for a private table explicitly named in a WITH query.
  const hasWith = /\bwith\b/i.test(query);
  const allowMessages = !hasWith || !/\bmessages_meta\b/i.test(query);
  const allowInbox = !hasWith || !/\binbox\b/i.test(query);
  db.setAuthorizer((actionCode, arg1, _arg2, _dbName, source) => {
    if (
      actionCode === sqliteConstants.SQLITE_SELECT ||
      actionCode === sqliteConstants.SQLITE_FUNCTION ||
      actionCode === sqliteConstants.SQLITE_RECURSIVE
    ) return sqliteConstants.SQLITE_OK;
    if (actionCode === sqliteConstants.SQLITE_READ) {
      const table = typeof arg1 === 'string' ? arg1.toLowerCase() : '';
      const origin = typeof source === 'string' ? source.toLowerCase() : '';
      if (!worker || isWorkerSafeTable(table)) return sqliteConstants.SQLITE_OK;
      if (table === 'messages_meta' && allowMessages && (origin === 'ctx_notes' || origin === 'ctx_messages')) {
        return sqliteConstants.SQLITE_OK;
      }
      if (table === 'inbox' && allowInbox && origin === 'ctx_inbox') return sqliteConstants.SQLITE_OK;
      return sqliteConstants.SQLITE_DENY;
    }
    if (
      actionCode === sqliteConstants.SQLITE_PRAGMA &&
      typeof arg1 === 'string' &&
      READONLY_PRAGMAS.has(arg1.toLowerCase())
    ) return sqliteConstants.SQLITE_OK;
    return sqliteConstants.SQLITE_DENY;
  });
}

function noteIsVisible(meta: unknown, visibility: ActorVisibilityScope): boolean {
  if (typeof meta !== 'string' || visibility.denied || !visibility.actorExists) return false;
  try {
    const parsed = JSON.parse(meta);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
    if (parsed.scope == null) return !parsed.systemPin;
    const scope = typeof parsed.scope === 'string' ? parsed.scope : JSON.stringify(parsed.scope);
    return matchesPinnedScopes(scope, visibility.pinnedScopes, {
      actorId: visibility.actorId,
      projectId: visibility.projectId,
      ancestorIds: visibility.ancestorIds,
    });
  } catch {
    return false;
  }
}

function normalizeValue(value: unknown): unknown {
  if (value === undefined || value === null) return null;
  if (typeof value === 'bigint') {
    const asNumber = Number(value);
    return Number.isSafeInteger(asNumber) ? asNumber : value.toString();
  }
  if (value instanceof Uint8Array) return `<blob:${value.byteLength}B>`;
  return value;
}

function normalizeLimit(value: unknown): number {
  if (value === undefined) return DEFAULT_SQL_PROXY_ROW_LIMIT;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > MAX_SQL_PROXY_ROW_LIMIT) {
    throw makeInvalidParams(`Expected SQL row limit in 1..${MAX_SQL_PROXY_ROW_LIMIT}`);
  }
  return value;
}

function normalizeMaxBytes(value: unknown): number {
  if (value === undefined) return DEFAULT_SQL_PROXY_BYTES;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > MAX_SQL_PROXY_BYTES) {
    throw makeInvalidParams(`Expected SQL byte limit in 1..${MAX_SQL_PROXY_BYTES}`);
  }
  return value;
}

function assertSingleReadStatement(db: DatabaseSync, query: string): ReturnType<DatabaseSync['prepare']> {
  const trimmed = query.trim();
  if (!trimmed) throw makeInvalidParams('SQL query is empty');
  if (!/^(?:select|with|explain|pragma)\b/i.test(trimmed)) {
    throw makeInvalidParams('ctx sql only permits SELECT, WITH ... SELECT, EXPLAIN, or read-only PRAGMA statements');
  }
  let stmt;
  try {
    stmt = db.prepare(trimmed);
  } catch (err) {
    throw makeInvalidParams(err instanceof Error ? err.message : String(err));
  }
  const sourceSql = typeof stmt.sourceSQL === 'string' ? stmt.sourceSQL : trimmed;
  const tail = trimmed.slice(sourceSql.length).trim();
  if (tail) {
    try {
      db.prepare(tail);
      throw makeInvalidParams('Multi-statement SQL is not allowed in ctx sql');
    } catch (err) {
      if (err instanceof Error && /Multi-statement SQL/.test(err.message)) throw err;
      if (!(err instanceof Error && /contains no statements/i.test(err.message))) {
        throw makeInvalidParams('Multi-statement SQL is not allowed in ctx sql');
      }
    }
  }
  return stmt;
}

export interface SqlReadJob {
  dbPath: string;
  actorId: string;
  isRoot: boolean;
  query: string;
  limit: number;
  maxBytes: number;
}

type SqlResult = ReturnType<typeof runSqlReadJob>;
export type SqlReadReply = { result: SqlResult } | { error: string; code: string };

const QUERY_TIMEOUT_MS = 5_000;
const MAX_CONCURRENT_READS = 4;
let activeReads = 0;

// SQLite's busy_timeout covers lock waits only. DatabaseSync cannot interrupt
// a running statement, so keep it off the writer loop and enforce a wall limit
// even for aggregates that never yield a first row.
export async function execSqlRead(
  ctx: KernelHandlerContext,
  req: SqlReadRequest,
  callerOverride?: KernelCallerIdentity,
): Promise<SqlResult> {
  const caller = resolveCallerIdentity(ctx.db.raw, callerOverride);
  if (!caller?.isRegistered) throw makeFailedPrecondition('Context reads require a registered caller');
  if (typeof req.query !== 'string') throw makeInvalidParams('Expected a SQL query string');
  const job: SqlReadJob = {
    dbPath: ctx.db.dbPath, actorId: caller.callerActorId, isRoot: caller.isRoot,
    query: req.query, limit: normalizeLimit(req.limit), maxBytes: normalizeMaxBytes(req.maxBytes),
  };
  if (activeReads >= MAX_CONCURRENT_READS) throw makeFailedPrecondition('Too many concurrent SQL reads');
  const entry = new URL(import.meta.url).pathname.endsWith('.ts')
    ? new URL('./sql-read-worker.ts', import.meta.url)
    : path.join(resolveLeafRuntimeRoot(import.meta.url, '../../../..'), 'packages/kernel/dist/protocol/handlers/sql-read-worker.js');
  activeReads++;
  try {
    return await new Promise<SqlResult>((resolve, reject) => {
      const child = fork(entry, [], {
        execArgv: [], stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
        timeout: QUERY_TIMEOUT_MS, killSignal: 'SIGKILL',
      });
      child.once('error', reject);
      child.once('exit', (_code, signal) => {
        reject(makeFailedPrecondition(signal === 'SIGKILL'
          ? `SQL query timed out after ${QUERY_TIMEOUT_MS} ms`
          : 'SQL reader exited before returning a result'));
      });
      child.once('message', (reply: SqlReadReply) => {
        if ('error' in reply) reject(makeCodedError(reply.code, reply.error));
        else resolve(reply.result);
      });
      child.send(job);
    });
  } finally {
    activeReads--;
  }
}

export function runSqlReadJob(job: SqlReadJob) {
  const { dbPath, actorId, isRoot, query, limit, maxBytes } = job;
  const db = openReadOnlyDb(dbPath, { busyTimeoutMs: 2_000, cacheSizeKb: 8_192 });
  try {
    const visibility = resolveActorVisibilityScope(db, actorId);
    db.function('ctx_sql_actor_id', () => actorId);
    db.function('ctx_sql_is_root', () => Number(isRoot));
    db.function('ctx_sql_can_read_note', (meta) => Number(isRoot || noteIsVisible(meta, visibility)));
    db.function('ctx_sql_can_read_inbox', (target, sender) => {
      if (isRoot) return 1;
      // The general workspace reader currently grants registered actors broad
      // access. SQL exposes raw payloads, so also require a direct participant.
      if (typeof target !== 'string' || typeof sender !== 'string' || (target !== actorId && sender !== actorId)) return 0;
      return Number(canActorReadInboxRow(db, actorId, { target_actor_id: target, sender_id: sender }));
    });
    // FTS5 opens shadow-table statements while connecting its virtual tables.
    // Bind the fixed schema before applying the user-query authorizer, so that
    // reads of a virtual table are decided on the table itself.
    if (/_fts_v[23]/i.test(query)) {
      for (const table of ['issues_fts_v2', 'deliverables_fts_v3', 'inbox_fts_v2', 'messages_meta_fts_v2']) {
        db.prepare(`SELECT rowid FROM ${table} LIMIT 0`);
      }
    }
    installAuthorizer(db, !isRoot, query);
    const stmt = assertSingleReadStatement(db, query);
    const names = stmt.columns().map((column) => column.name);
    const reserved = new Set(names);
    const suffixes = new Map<string, number>();
    const columns = names.map((name) => {
      let suffix = suffixes.get(name) ?? 1;
      let key = name;
      if (suffix > 1) {
        while (reserved.has(`${name}_${suffix}`)) suffix += 1;
        key = `${name}_${suffix}`;
        reserved.add(key);
      }
      suffixes.set(name, suffix + 1);
      return key;
    });
    stmt.setReturnArrays(true);
    const rows: Array<Record<string, unknown>> = [];
    let truncated = false;
    let totalBytes = Buffer.byteLength(JSON.stringify(columns));
    if (totalBytes > maxBytes) throw makeInvalidParams('SQL column names exceed the result byte limit');
    for (const values of stmt.iterate() as unknown as Iterable<unknown[]>) {
      if (rows.length >= limit) {
        truncated = true;
        break;
      }
      const row = Object.fromEntries(columns.map((name, i) => [name, normalizeValue(values[i])]));
      const rowBytes = Buffer.byteLength(JSON.stringify(row), 'utf8') + 1;
      if (totalBytes + rowBytes > maxBytes) {
        truncated = true;
        break;
      }
      totalBytes += rowBytes;
      rows.push(row);
    }
    return { columns, rows, rowCount: rows.length, limit, truncated };
  } finally {
    db.close();
  }
}
