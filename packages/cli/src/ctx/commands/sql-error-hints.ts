import type { DatabaseSync } from 'node:sqlite';

const NO_SUCH_TABLE_RE = /no such table:\s*([^\s,;)]+)/i;
const NO_SUCH_COLUMN_RE = /no such column:\s*([^\s,;)]+)/i;
const MALFORMED_JSON_RE = /\bmalformed JSON\b/i;
const MESSAGES_META_JSON_COL_RE = /token|cost|usage|model|turn|step/i;
const MAX_HINT_TABLES = 3;

const MALFORMED_JSON_HINT =
  'Hint: guard JSON SQL functions with "json_valid(<col>) = 1" before calling json_extract / json_type / json_array_length.';
const MESSAGES_META_JSON_HINT =
  "(JSON fields live in meta, e.g. json_extract(meta, '$.usage.inputTokens'), '$.contextTokens')";

const NATIVE_CLI_TIPS: ReadonlyArray<{ table: string; tip: string; aliasRe: RegExp }> = [
  {
    table: 'messages_meta',
    tip: 'messages_meta: "ctx log [--kind/--failed/--since/--stats]"',
    aliasRe: /^(?:messages_meta|messages)$/i,
  },
  {
    table: 'inbox',
    tip: 'inbox: "ctx inbox [--history/--from/--since/--kind]"',
    aliasRe: /^inbox$/i,
  },
  {
    table: 'actors',
    tip: 'actors: "ctx ps [--parent/--grep/--since/--status]"',
    aliasRe: /^(?:actors|actor|agents|workers)$/i,
  },
  {
    table: 'actor_waits',
    tip: 'actor_waits: "ctx wait list"',
    aliasRe: /^(?:actor_waits|actor_wait|waits)$/i,
  },
  {
    table: 'issues',
    tip: 'issues: "ctx issue list"',
    aliasRe: /^issues?$/i,
  },
];

function extractRawTableNames(sql: string): string[] {
  const cleaned = stripSqlCommentsAndStrings(sql);
  const names: string[] = [];
  TABLE_REF_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = TABLE_REF_RE.exec(cleaned)) !== null) {
    const name = unquoteIdent(m[2] ?? '');
    if (name && !names.includes(name)) names.push(name);
  }
  return names;
}

function buildNativeCliTipLine(candidates: readonly string[]): string | null {
  const matched: string[] = [];
  for (const cand of candidates) {
    const norm = cand.trim().toLowerCase();
    if (!norm) continue;
    for (const entry of NATIVE_CLI_TIPS) {
      if ((entry.table === norm || entry.aliasRe.test(norm)) && !matched.includes(entry.tip)) {
        matched.push(entry.tip);
      }
    }
  }
  return matched.length > 0 ? `Tip: prefer native CLI — ${matched.join(', ')}.` : null;
}

const SQL_CLAUSE_KEYWORDS = new Set([
  'where', 'on', 'using', 'join', 'inner', 'left', 'right', 'full', 'outer', 'cross', 'natural',
  'group', 'order', 'having', 'limit', 'offset', 'union', 'intersect', 'except', 'values', 'set',
  'select', 'from', 'as', 'and', 'or', 'when', 'then', 'else', 'end', 'window',
]);

function stripSqlCommentsAndStrings(sql: string): string {
  let out = '';
  const n = sql.length;
  let i = 0;
  while (i < n) {
    const ch = sql[i];
    const next = sql[i + 1];
    if (ch === '-' && next === '-') {
      i += 2;
      while (i < n && sql[i] !== '\n') i += 1;
      out += ' ';
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < n && !(sql[i] === '*' && sql[i + 1] === '/')) i += 1;
      i = Math.min(n, i + 2);
      out += ' ';
      continue;
    }
    if (ch === "'") {
      i += 1;
      while (i < n) {
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") { i += 2; continue; }
          i += 1;
          break;
        }
        i += 1;
      }
      out += "''";
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function unquoteIdent(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2) {
    if (
      (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith('`') && trimmed.endsWith('`'))
    ) {
      const q = trimmed[0];
      return trimmed.slice(1, -1).replace(new RegExp(`${q}${q}`, 'g'), q);
    }
    if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
      return trimmed.slice(1, -1);
    }
  }
  return trimmed.replace(/^["'`\[]+|["'`\]]+$/g, '');
}

const IDENT_PART = `(?:"[^"]+"|\`[^\`]+\`|\\[[^\\]]+\\]|[A-Za-z_][A-Za-z0-9_]*)`;
const TABLE_REF_RE = new RegExp(
  `\\b(?:FROM|JOIN)\\s+(?:(${IDENT_PART})\\s*\\.\\s*)?(${IDENT_PART})`,
  'gi',
);
const ALIAS_AFTER_TABLE_RE = new RegExp(`^\\s+(?:AS\\s+)?(${IDENT_PART})`, 'i');

function extractReferencedTables(
  sql: string,
  realTableMap: ReadonlyMap<string, string>,
): { tables: string[]; aliasToTable: Map<string, string> } {
  const cleaned = stripSqlCommentsAndStrings(sql);
  const tables: string[] = [];
  const seen = new Set<string>();
  const aliasToTable = new Map<string, string>();

  TABLE_REF_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = TABLE_REF_RE.exec(cleaned)) !== null) {
    const tableName = unquoteIdent(m[2] ?? '');
    const actual = realTableMap.get(tableName.toLowerCase());
    if (!actual) continue;
    if (!seen.has(actual)) {
      seen.add(actual);
      tables.push(actual);
    }
    const aliasMatch = ALIAS_AFTER_TABLE_RE.exec(cleaned.slice(TABLE_REF_RE.lastIndex));
    const rawAlias = aliasMatch?.[1] ? unquoteIdent(aliasMatch[1]) : '';
    if (rawAlias && !SQL_CLAUSE_KEYWORDS.has(rawAlias.toLowerCase())) {
      aliasToTable.set(rawAlias.toLowerCase(), actual);
    }
  }
  return { tables, aliasToTable };
}

function listTableColumns(db: DatabaseSync, tableName: string): string[] {
  const escaped = tableName.replace(/"/g, '""');
  const rows = db.prepare(`PRAGMA table_info("${escaped}")`).all() as Array<{ name?: unknown }>;
  return rows.map((r) => String(r.name ?? '')).filter(Boolean);
}

function withAppendedHint(err: unknown, message: string, hintBlock: string): Error {
  const enriched = new Error(`${message}${hintBlock}`);
  if (err && typeof err === 'object') {
    const src = err as Record<string, unknown>;
    const dst = enriched as unknown as Record<string, unknown>;
    if ('code' in src) dst.code = src.code;
    if ('errcode' in src) dst.errcode = src.errcode;
    if ('errstr' in src) dst.errstr = src.errstr;
  }
  return enriched;
}

/**
 * Enriches read-only SQLite `no such table` / `no such column` errors with actionable
 * schema hints queried from the open read-only DB handle. Strictly fail-safe: never
 * masks the original error message or throws from hint generation.
 */
export function enrichSqliteQueryError(db: DatabaseSync, sql: string, err: unknown): unknown {
  const message = err instanceof Error ? err.message : String(err);
  if (MALFORMED_JSON_RE.test(message)) {
    return withAppendedHint(err, message, `\n${MALFORMED_JSON_HINT}`);
  }
  const noTableMatch = NO_SUCH_TABLE_RE.exec(message);
  const noColMatch = !noTableMatch ? NO_SUCH_COLUMN_RE.exec(message) : null;
  if (!noTableMatch && !noColMatch) return err;

  try {
    const realTables = (
      db
        .prepare(
          `SELECT name FROM sqlite_master WHERE type IN ('table','view') AND name NOT LIKE 'sqlite_%' ORDER BY name`,
        )
        .all() as Array<{ name?: unknown }>
    )
      .map((r) => String(r.name ?? ''))
      .filter(Boolean);

    if (noTableMatch) {
      const displayTables = realTables.filter(
        (t) => !/_fts(?:_v\d+)?_(?:config|content|data|docsize|idx)$/i.test(t),
      );
      const list = displayTables.length > 0 ? displayTables : realTables;
      const missingName = unquoteIdent(noTableMatch[1]);
      const tipLine = buildNativeCliTipLine([missingName, ...extractRawTableNames(sql)]);
      const lines: string[] = [];
      if (list.length > 0) lines.push(`Hint: available tables: ${list.join(', ')}`);
      if (tipLine) lines.push(tipLine);
      if (lines.length === 0) return err;
      return withAppendedHint(err, message, `\n${lines.join('\n')}`);
    }

    const rawColToken = noColMatch![1];
    const dotIdx = rawColToken.lastIndexOf('.');
    const qualifier = dotIdx > 0 ? unquoteIdent(rawColToken.slice(0, dotIdx)) : null;
    const bareCol = dotIdx > 0 ? unquoteIdent(rawColToken.slice(dotIdx + 1)) : unquoteIdent(rawColToken);

    const realTableMap = new Map<string, string>();
    for (const tbl of realTables) realTableMap.set(tbl.toLowerCase(), tbl);

    const { tables, aliasToTable } = extractReferencedTables(sql, realTableMap);
    const prioritized: string[] = [];
    const pushUnique = (tbl: string | undefined) => {
      if (tbl && !prioritized.includes(tbl)) prioritized.push(tbl);
    };

    if (qualifier) {
      const qLower = qualifier.toLowerCase();
      pushUnique(realTableMap.get(qLower) ?? aliasToTable.get(qLower));
    }
    for (const tbl of tables) pushUnique(tbl);

    const matched = prioritized.slice(0, MAX_HINT_TABLES);
    const wantsJsonMetaHint =
      matched.includes('messages_meta') || MESSAGES_META_JSON_COL_RE.test(bareCol);

    const hintLines: string[] = [];
    let attachedJsonHint = false;
    for (const tbl of matched) {
      const cols = listTableColumns(db, tbl);
      if (cols.length === 0) continue;
      if (tbl === 'messages_meta' && wantsJsonMetaHint) {
        hintLines.push(`Hint: columns on ${tbl}: ${cols.join(', ')} ${MESSAGES_META_JSON_HINT}`);
        attachedJsonHint = true;
      } else {
        hintLines.push(`Hint: columns on ${tbl}: ${cols.join(', ')}`);
      }
    }

    if (wantsJsonMetaHint && !attachedJsonHint) {
      hintLines.push(`Hint: ${MESSAGES_META_JSON_HINT}`);
    }

    const cliTip = buildNativeCliTipLine(matched);
    if (cliTip) {
      hintLines.push(cliTip);
    }

    if (hintLines.length === 0) return err;
    return withAppendedHint(err, message, `\n${hintLines.join('\n')}`);
  } catch {
    return err;
  }
}
