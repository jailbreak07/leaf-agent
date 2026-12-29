import { constants as sqliteConstants, type DatabaseSync } from 'node:sqlite';
import {
  assertAllowedFlags,
  assertReadableStateDb,
  canUseReadProxyFallback,
  formatCliFlag,
  getBoolFlag,
  getIntFlag,
  parseCliArgs,
  readStdinText,
  withReadOnlyDb,
  withKernelClient,
  writeOutput,
  type CtxEnv,
} from '../env.ts';
import { HOST_OPS_HELP_HINT } from '../oss-boundary.ts';
import { enrichSqliteQueryError } from './sql-error-hints.ts';

const READONLY_PRAGMAS = new Set([
  'table_info',
  'table_xinfo',
  'table_list',
  'index_list',
  'index_info',
  'index_xinfo',
  'foreign_key_list',
]);

function installReadOnlyAuthorizer(db: DatabaseSync): void {
  if (typeof db.setAuthorizer !== 'function') return;
  db.setAuthorizer((actionCode, arg1) => {
    if (
      actionCode === sqliteConstants.SQLITE_SELECT ||
      actionCode === sqliteConstants.SQLITE_READ ||
      actionCode === sqliteConstants.SQLITE_FUNCTION ||
      actionCode === sqliteConstants.SQLITE_RECURSIVE
    ) {
      return sqliteConstants.SQLITE_OK;
    }
    if (
      actionCode === sqliteConstants.SQLITE_PRAGMA &&
      typeof arg1 === 'string' &&
      READONLY_PRAGMAS.has(arg1.toLowerCase())
    ) {
      return sqliteConstants.SQLITE_OK;
    }
    return sqliteConstants.SQLITE_DENY;
  });
}

export const DEFAULT_SQL_ROW_LIMIT = 200;
export const MAX_SQL_ROW_LIMIT = 10_000;
const DEFAULT_MAX_CELL_WIDTH = 72;

const SQL_HELP_TEXT = `Usage:
  ctx sql "<SELECT ...>" [--limit N] [--full] [--json]
  ctx sql - [--limit N] [--full] [--json] (read SQL from stdin)
  ctx sql --tables [--json]               (list tables and views)
  ctx sql --schema [TABLE] [--json]       (show schema DDL)

Notes:
  - Opens LEAF_STATE_DB strictly read-only (readOnly: true + PRAGMA query_only = ON).
  - Permits single-statement SELECT, WITH ... SELECT, EXPLAIN [QUERY PLAN], and read-only
    PRAGMA table_info / table_list / index_list / index_info / foreign_key_list queries.
  - Repeated column names receive unique suffixes (_2, _3, ...) in projection order.
  - Default row cap is ${DEFAULT_SQL_ROW_LIMIT} (override with --limit N, max ${MAX_SQL_ROW_LIMIT}).
  - Table cells wider than ${DEFAULT_MAX_CELL_WIDTH} chars are truncated unless --full (--no-truncate) or --json
    is passed (1x1 single-cell scalar queries are never truncated by default).
  - ${HOST_OPS_HELP_HINT}
`;

function toJsonSafeValue(val: unknown): unknown {
  if (val === null || val === undefined) return null;
  if (typeof val === 'bigint') {
    const asNum = Number(val);
    return Number.isSafeInteger(asNum) ? asNum : val.toString();
  }
  if (val instanceof Uint8Array) {
    return `<blob:${val.byteLength}B>`;
  }
  return val;
}

function normalizeRow(raw: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw)) {
    out[k] = toJsonSafeValue(v);
  }
  return out;
}

function formatCell(
  val: unknown,
  maxWidth: number | null,
  preserveNewlines = false,
): { text: string; truncated: boolean } {
  let s: string;
  if (val === null || val === undefined) {
    s = 'NULL';
  } else if (typeof val === 'string') {
    s = preserveNewlines ? val : val.replace(/\r?\n/g, '\\n').replace(/\t/g, ' ');
  } else {
    s = String(val);
  }
  if (maxWidth !== null && s.length > maxWidth) {
    return { text: `${s.slice(0, Math.max(1, maxWidth - 1))}…`, truncated: true };
  }
  return { text: s, truncated: false };
}

export function formatSqlTable(
  columns: readonly string[],
  rows: readonly Record<string, unknown>[],
  opts: { truncated?: boolean; limit?: number; maxCellWidth?: number | null; full?: boolean } = {},
): string {
  const cols = columns.length > 0 ? [...columns] : rows.length > 0 ? Object.keys(rows[0]) : [];
  if (rows.length === 0) {
    return '(0 rows)';
  }

  const isSingleCell = rows.length === 1 && cols.length === 1;
  const maxWidth: number | null =
    opts.full || opts.maxCellWidth === null || (opts.maxCellWidth === undefined && isSingleCell)
      ? null
      : (opts.maxCellWidth ?? DEFAULT_MAX_CELL_WIDTH);

  let anyCellTruncated = false;
  if (isSingleCell && maxWidth === null) {
    const header = cols[0];
    const cell = formatCell(rows[0][header], null, true);
    const firstLineLen = cell.text.split(/\r?\n/, 1)[0]?.length ?? 0;
    const sepWidth = Math.max(1, header.length, Math.min(firstLineLen, DEFAULT_MAX_CELL_WIDTH));
    const lines = [header, '-'.repeat(sepWidth), cell.text];
    if (opts.truncated) {
      const cap = opts.limit ?? rows.length;
      lines.push(`... truncated at ${cap} rows (pass --limit N to raise cap)`);
    }
    return lines.join('\n');
  }

  const formattedRows = rows.map((r) =>
    cols.map((c) => {
      const res = formatCell(r[c], maxWidth);
      if (res.truncated) anyCellTruncated = true;
      return res.text;
    }),
  );
  const formattedHeaders = cols.map((c) => {
    const res = formatCell(c, maxWidth);
    if (res.truncated) anyCellTruncated = true;
    return res.text;
  });
  const widths = formattedHeaders.map((h, idx) => {
    let w = h.length;
    for (const row of formattedRows) {
      if (row[idx].length > w) w = row[idx].length;
    }
    return w;
  });

  const pad = (text: string, width: number) => text.padEnd(width, ' ');
  const header = formattedHeaders.map((h, idx) => pad(h, widths[idx])).join(' | ');
  const sep = widths.map((w) => '-'.repeat(Math.max(1, w))).join('-+-');
  const body = formattedRows.map((row) => row.map((cell, idx) => pad(cell, widths[idx])).join(' | '));
  const lines = [header, sep, ...body];

  if (opts.truncated) {
    const cap = opts.limit ?? rows.length;
    lines.push(`... truncated at ${cap} rows (pass --limit N to raise cap)`);
  }
  if (anyCellTruncated) {
    lines.push('Tip: pass --full or --json for untruncated values.');
  }

  return lines.join('\n');
}

const KNOWN_SQL_FLAGS = new Set(['help', 'json', 'tables', 'schema', 'limit', 'l', 'full', 'no-truncate']);

function ensureDbExists(stateDbPath: string): void {
  assertReadableStateDb(stateDbPath);
}

interface ProxySqlResult {
  columns: string[];
  rows: Array<Record<string, unknown>>;
  rowCount: number;
  limit: number;
  truncated: boolean;
}

function installActorFunction(db: DatabaseSync, actorId: string): void {
  db.function('ctx_sql_actor_id', () => actorId);
  // Direct local operator reads already have filesystem access to this DB.
  // Keep the projection functions unrestricted for that explicit mode.
  db.function('ctx_sql_is_root', () => 1);
  db.function('ctx_sql_can_read_note', (_meta) => 1);
  db.function('ctx_sql_can_read_inbox', (_target, _sender) => 1);
}

async function runProxySql(
  ctxEnv: CtxEnv,
  query: string,
  limit: number,
): Promise<ProxySqlResult> {
  return withKernelClient(ctxEnv, (client) =>
    client.request<ProxySqlResult>({ op: 'sql.query', query, limit }),
  );
}

export async function cmdSql(argv: string[], ctxEnv: CtxEnv): Promise<number> {
  const parsed = parseCliArgs(argv, { booleanFlags: ['tables', 'full', 'no-truncate'] });
  if (getBoolFlag(parsed, 'help') || parsed.positionals[0] === 'help') {
    process.stdout.write(SQL_HELP_TEXT);
    return 0;
  }

  assertAllowedFlags(
    parsed,
    KNOWN_SQL_FLAGS,
    'ctx sql',
    'Example: ctx sql "SELECT id, status FROM actors" [--limit 200] [--full] [--json]',
    { inline: true },
  );

  const asJson = getBoolFlag(parsed, 'json');
  const full = getBoolFlag(parsed, 'full', 'no-truncate');
  const showTables = getBoolFlag(parsed, 'tables');
  if ((parsed.multiFlags.get('schema')?.length ?? 0) > 1) {
    throw new Error('Duplicate --schema flag (specify only one).');
  }
  const rawSchemaFlag = parsed.flags.get('schema');
  const trimmedSchema = typeof rawSchemaFlag === 'string' ? rawSchemaFlag.trim() : '';
  if (typeof rawSchemaFlag === 'string' && trimmedSchema === '') {
    throw new Error('Missing value for --schema. Example: ctx sql --schema [TABLE]');
  }
  const lowerSchema = trimmedSchema.toLowerCase();
  const showSchema =
    rawSchemaFlag === true ||
    (typeof rawSchemaFlag === 'string' && lowerSchema !== 'false' && lowerSchema !== '0');
  const schemaTableFilter =
    showSchema &&
    typeof rawSchemaFlag === 'string' &&
    lowerSchema !== 'true' &&
    lowerSchema !== '1'
      ? trimmedSchema
      : null;
  if (schemaTableFilter !== null) {
    if (
      schemaTableFilter === '-' ||
      /[\s;()]/.test(schemaTableFilter) ||
      /^(?:select|with|explain|pragma|values|insert|update|delete|replace|drop|alter|create|attach|detach|vacuum|reindex|analyze|begin|commit|rollback)\b/i.test(
        schemaTableFilter,
      )
    ) {
      throw new Error('Cannot combine --tables, --schema, and a SQL query; choose one mode.');
    }
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(schemaTableFilter)) {
      throw new Error(
        `Invalid table name ${JSON.stringify(schemaTableFilter)} for --schema (expected a SQLite table/view identifier, or omit the argument to inspect all tables).`,
      );
    }
  }

  if (parsed.flags.get('limit') === true || parsed.flags.get('l') === true) {
    throw new Error(`Missing value for --limit. Expected integer between 1 and ${MAX_SQL_ROW_LIMIT}.`);
  }
  const limitRaw = getIntFlag(parsed, 'limit', 'l');
  const limit = limitRaw ?? DEFAULT_SQL_ROW_LIMIT;
  if (!Number.isInteger(limit) || limit <= 0 || limit > MAX_SQL_ROW_LIMIT) {
    throw new Error(`Invalid --limit value (${limit}). Expected integer between 1 and ${MAX_SQL_ROW_LIMIT}.`);
  }

  const hasQueryArg = parsed.positionals.length > 0;
  const modeCount = Number(showTables) + Number(showSchema) + Number(hasQueryArg);
  if (modeCount === 0) {
    throw new Error(
      'Missing SQL query for "ctx sql". Example: ctx sql "SELECT id, name FROM actors" | ctx sql --tables | ctx sql --schema [TABLE]',
    );
  }
  if (modeCount > 1) {
    throw new Error('Cannot combine --tables, --schema, and a SQL query; choose one mode.');
  }
  if (showTables || showSchema) {
    const queryOnlyProvided = (['limit', 'l', 'full', 'no-truncate'] as const).filter((k) =>
      k === 'full' || k === 'no-truncate' ? getBoolFlag(parsed, k) : parsed.flags.has(k),
    );
    if (queryOnlyProvided.length > 0) {
      const modeFlag = showTables ? '--tables' : '--schema';
      throw new Error(
        `${queryOnlyProvided.map(formatCliFlag).join('/')} cannot be combined with ${modeFlag} on "ctx sql" (only applies to SQL queries).`,
      );
    }
  }

  // A capability proxy is authoritative even when the host process happens to
  // share the controller UID and can open state.db.  Direct reads are reserved
  // for explicit offline/operator invocations with no proxy route.
  const useProxy = canUseReadProxyFallback(ctxEnv);
  if (useProxy) {
    if (showTables) {
      const result = await runProxySql(
        ctxEnv,
        `SELECT type, name FROM sqlite_master
         WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%'
         ORDER BY type ASC, name ASC`,
        10_000,
      );
      const tables = result.rows;
      const payload = { tables, count: tables.length };
      if (asJson) writeOutput(payload, true);
      else writeOutput(payload, false, tables.length === 0 ? '(no tables)' : formatSqlTable(['type', 'name'], tables));
      return 0;
    }

    if (showSchema) {
      const tableClause = schemaTableFilter
        ? ` AND tbl_name = '${schemaTableFilter.replaceAll("'", "''")}'`
        : ` AND name NOT LIKE 'sqlite_%'`;
      const result = await runProxySql(
        ctxEnv,
        `SELECT type, name, tbl_name, sql FROM sqlite_master
         WHERE sql IS NOT NULL${tableClause}
         ORDER BY CASE type WHEN 'table' THEN 0 WHEN 'view' THEN 1 WHEN 'index' THEN 2 ELSE 3 END, name ASC`,
        10_000,
      );
      const schema = result.rows;
      const payload = { ...(schemaTableFilter ? { table: schemaTableFilter } : {}), schema, count: schema.length };
      if (asJson) {
        writeOutput(payload, true);
      } else if (schema.length === 0) {
        writeOutput(payload, false, schemaTableFilter ? `(no schema found for table "${schemaTableFilter}")` : '(no schema objects)');
      } else {
        writeOutput(payload, false, schema.map((row) => {
          const stmt = String(row.sql ?? '').trim();
          return stmt.endsWith(';') ? stmt : `${stmt};`;
        }).join('\n\n'));
      }
      return 0;
    }

    const rawQuery = parsed.positionals.length === 1 && parsed.positionals[0] === '-'
      ? await readStdinText()
      : parsed.positionals.join(' ');
    const cleanSql = rawQuery.trim();
    if (!cleanSql) throw new Error('SQL query is empty.');
    const result = await runProxySql(ctxEnv, cleanSql, limit);
    if (asJson) {
      writeOutput(result, true);
      return 0;
    }
    writeOutput(result, false, formatSqlTable(result.columns, result.rows, {
      truncated: result.truncated,
      limit: result.limit,
      full,
    }));
    return 0;
  }

  ensureDbExists(ctxEnv.stateDbPath);

  if (showTables) {
    const tables = withReadOnlyDb(ctxEnv, (db) => {
      installActorFunction(db, ctxEnv.actorId);
      const rawRows = db
        .prepare(
          `SELECT type, name
           FROM sqlite_master
           WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%'
           ORDER BY type ASC, name ASC`,
        )
        .all() as Array<Record<string, unknown>>;
      return rawRows.map(normalizeRow);
    });

    const payload = { tables, count: tables.length };
    if (asJson) {
      writeOutput(payload, true);
      return 0;
    }
    const formatted =
      tables.length === 0 ? '(no tables)' : formatSqlTable(['type', 'name'], tables);
    writeOutput(payload, false, formatted);
    return 0;
  }

  if (showSchema) {
    const schemaRows = withReadOnlyDb(ctxEnv, (db) => {
      installActorFunction(db, ctxEnv.actorId);
      const sql = schemaTableFilter
        ? `SELECT type, name, tbl_name, sql
           FROM sqlite_master
           WHERE sql IS NOT NULL AND tbl_name = ?
           ORDER BY CASE type WHEN 'table' THEN 0 WHEN 'view' THEN 1 WHEN 'index' THEN 2 ELSE 3 END, name ASC`
        : `SELECT type, name, tbl_name, sql
           FROM sqlite_master
           WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%'
           ORDER BY CASE type WHEN 'table' THEN 0 WHEN 'view' THEN 1 WHEN 'index' THEN 2 ELSE 3 END, name ASC`;
      const rawRows = (
        schemaTableFilter ? db.prepare(sql).all(schemaTableFilter) : db.prepare(sql).all()
      ) as Array<Record<string, unknown>>;
      return rawRows.map(normalizeRow);
    });

    const payload = {
      ...(schemaTableFilter ? { table: schemaTableFilter } : {}),
      schema: schemaRows,
      count: schemaRows.length,
    };
    if (asJson) {
      writeOutput(payload, true);
      return 0;
    }
    if (schemaRows.length === 0) {
      writeOutput(
        payload,
        false,
        schemaTableFilter ? `(no schema found for table "${schemaTableFilter}")` : '(no schema objects)',
      );
      return 0;
    }
    const ddl = schemaRows
      .map((r) => {
        const stmt = String(r.sql ?? '').trim();
        return stmt.endsWith(';') ? stmt : `${stmt};`;
      })
      .join('\n\n');
    writeOutput(payload, false, ddl);
    return 0;
  }

  // Query mode
  const rawQuery =
    parsed.positionals.length === 1 && parsed.positionals[0] === '-'
      ? await readStdinText()
      : parsed.positionals.join(' ');
  const cleanSql = rawQuery.trim();
  if (!cleanSql) {
    throw new Error('SQL query is empty.');
  }

  const result = withReadOnlyDb(ctxEnv, (db) => {
    installActorFunction(db, ctxEnv.actorId);
    installReadOnlyAuthorizer(db);
    try {
      const stmt = db.prepare(cleanSql);
      const tail = cleanSql.slice(stmt.sourceSQL.length).trim();
      if (tail.length > 0) {
        let hasTrailingStatement = true;
        try {
          db.prepare(tail);
        } catch (tailErr) {
          if (tailErr instanceof Error && /contains no statements/i.test(tailErr.message)) {
            hasTrailingStatement = false;
          }
        }
        if (hasTrailingStatement) {
          throw new Error('Multi-statement SQL is not allowed in "ctx sql". Run one statement at a time.');
        }
      }
      // Object-mode iteration already overwrites duplicate names. Read by position
      // and reserve explicit aliases before naming any repeated columns.
      const names = stmt.columns().map(c => c.name);
      const reserved = new Set(names);
      const suffixes = new Map<string, number>();
      const columns = names.map(name => {
        let suffix = suffixes.get(name) ?? 1;
        let key = name;
        if (suffix > 1) {
          while (reserved.has(`${name}_${suffix}`)) suffix++;
          key = `${name}_${suffix}`;
          reserved.add(key);
        }
        suffixes.set(name, suffix + 1);
        return key;
      });
      stmt.setReturnArrays(true);
      const rows: Array<Record<string, unknown>> = [];
      let truncated = false;
      for (const values of stmt.iterate() as unknown as Iterable<unknown[]>) {
        if (rows.length >= limit) {
          truncated = true;
          break;
        }
        rows.push(Object.fromEntries(columns.map((name, i) => [name, toJsonSafeValue(values[i])])));
      }
      return { columns, rows, rowCount: rows.length, limit, truncated };
    } catch (err) {
      throw enrichSqliteQueryError(db, cleanSql, err);
    }
  });

  if (asJson) {
    writeOutput(result, true);
    return 0;
  }

  const formatted = formatSqlTable(result.columns, result.rows, {
    truncated: result.truncated,
    limit: result.limit,
    full,
  });
  writeOutput(result, false, formatted);
  return 0;
}
