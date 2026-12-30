// Pure step-friction extractor shared by boundary CAS externalization,
// RetentionGc legacy steps externalization, and diagnostic friction digest.

const SHELL_TOOLS = new Set(['run_command', 'bash', 'exec_command', 'shell', 'command_execution']);
const TEST_CMD_RE =
  /(?:^|[\s;&|()])(?:node\s+(?:--[^\s]+\s+)*--test\b|vitest\b|jest\b|mocha\b|pytest\b|npm\s+(?:--prefix\s+\S+\s+)?(?:run\s+)?(?:test|verify)\b|pnpm\s+test\b|yarn\s+test\b|run-ratchets\.mjs\b|node:test\b|node:assert\b)/i;
const CTX_HELP_RE = /\bctx(?:\s+[a-z0-9_-]+)*\s+(?:--help|-h)(?:\s|$)/;
const CTX_CMD_RE =
  /(?:^|[;&|(\n]\s*)(?:(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)*)?ctx\s+([a-z][a-z0-9_-]*)(?:\s+([^\n;&|)]*))?/g;
const CTX_SQL_RE = /\bctx\s+sql\b/gi;
const SCHEMA_DISCOVERY_RE = /\bPRAGMA\s+table_info\b|\bsqlite_master\b|--schema\b|--tables\b/i;
const SQL_TABLE_RE =
  /(?:\b(?:FROM|JOIN|INTO|UPDATE)\s+|PRAGMA\s+table_info\s*\(\s*|--schema\s+)["'`]?([a-zA-Z_][a-zA-Z0-9_]*)["'`]?/gi;
const SQL_NON_TABLES = new Set([
  'select', 'where', 'values', 'set', 'sqlite_master', 'sqlite_temp_master',
  'subtree', 'anc', 'json_each', 'json_tree', 'dual', 'stdin', 'file',
]);
const EXIT_NONZERO_RE = /Command exited with code ([1-9]\d*)/;

export interface StepFrictionRecord {
  v: 1;
  sqlCalls: number;
  sqlErrors: number;
  schemaDiscovery: number;
  burstCount: number;
  maxBurstLen: number;
  tables: string[];
  ctxErrors: Array<[string, string]>;
  toolErrors: Array<[string, string]>;
}

export const EMPTY_STEP_FRICTION_RECORD: StepFrictionRecord = Object.freeze({
  v: 1,
  sqlCalls: 0,
  sqlErrors: 0,
  schemaDiscovery: 0,
  burstCount: 0,
  maxBurstLen: 0,
  tables: [],
  ctxErrors: [],
  toolErrors: [],
}) as StepFrictionRecord;

interface RawStep {
  toolName?: unknown;
  name?: unknown;
  detail?: unknown;
  status?: unknown;
  isError?: unknown;
  output?: unknown;
}

const isNonNegFiniteInt = (val: unknown): val is number =>
  typeof val === 'number' && Number.isFinite(val) && val >= 0;

const isStringPairArray = (val: unknown): val is Array<[string, string]> => {
  if (!Array.isArray(val)) return false;
  for (const item of val) {
    if (!Array.isArray(item) || item.length !== 2 || typeof item[0] !== 'string' || typeof item[1] !== 'string') {
      return false;
    }
  }
  return true;
};

export function isStepFrictionRecord(val: unknown): val is StepFrictionRecord {
  if (!val || typeof val !== 'object' || Array.isArray(val)) return false;
  const r = val as Record<string, unknown>;
  if (
    r.v !== 1 ||
    !isNonNegFiniteInt(r.sqlCalls) ||
    !isNonNegFiniteInt(r.sqlErrors) ||
    !isNonNegFiniteInt(r.schemaDiscovery) ||
    !isNonNegFiniteInt(r.burstCount) ||
    !isNonNegFiniteInt(r.maxBurstLen) ||
    !Array.isArray(r.tables) ||
    !isStringPairArray(r.ctxErrors) ||
    !isStringPairArray(r.toolErrors)
  ) {
    return false;
  }
  for (const t of r.tables) {
    if (typeof t !== 'string') return false;
  }
  return true;
}

export function hasFastStepFrictionSignal(meta: string): boolean {
  return (
    meta.includes('ctx sql') ||
    meta.includes('ctx error:') ||
    meta.includes('"error"') ||
    meta.includes('"failed"') ||
    meta.includes('"isError"') ||
    (meta.includes('Command exited with code ') && EXIT_NONZERO_RE.test(meta)) ||
    meta.includes('ENOENT') ||
    meta.includes('EACCES') ||
    meta.includes('ECONN') ||
    meta.includes('ETIMEDOUT')
  );
}

const SQL_EXCLUSIVE_ERROR_RE =
  /\bin ctx sql\b|Only read-only SELECT|Read-only SQL only|SQL syntax error|SQL query is empty|Unbalanced parentheses in SQL query|Unterminated string literal in SQL query/i;
const SQLITE_GENERIC_ERROR_RE =
  /\bno such column:|\bno such table:|\bambiguous column name:|\bnear ".*": syntax error/i;

function extractCtxErrorSignature(
  output: string,
  ctxSubcmds: readonly string[] = [],
): { signature: string; inferredSubcmd?: string } {
  let line =
    output.match(/ctx error:\s*([^\r\n]+)/i)?.[1]?.trim() ??
    output.match(/^(?:Error|TypeError|SyntaxError|SQLiteError):\s*([^\r\n]+)/im)?.[1]?.trim() ??
    '';
  if (!line) {
    const bodyIdx = output.indexOf('Command output:');
    const body = bodyIdx >= 0 ? output.slice(bodyIdx + 15) : output;
    line =
      body
        .split(/\r?\n/)
        .map((s) => s.trim())
        .find((s) => s.length > 0 && !s.startsWith('Command exited') && !s.startsWith('Duration:')) ??
      '';
  }
  const usageSub = line.match(/^Usage:\s*ctx\s+([a-z][a-z0-9_-]*)\b/i)?.[1]?.toLowerCase();
  if (usageSub) return { signature: 'invalid_usage', inferredSubcmd: usageSub };
  let inferredSubcmd = line.match(/\bfor\s+"ctx\s+([a-z][a-z0-9_-]*)"/i)?.[1]?.toLowerCase();
  line = line.replace(/\s+(?:Example|Usage):.*$/i, '').trim();
  if (!line) return { signature: 'command_failed', inferredSubcmd };
  if (!inferredSubcmd) {
    if (SQL_EXCLUSIVE_ERROR_RE.test(line)) {
      inferredSubcmd = 'sql';
    } else if (
      (ctxSubcmds.includes('sql') || ctxSubcmds.length === 0) &&
      SQLITE_GENERIC_ERROR_RE.test(line)
    ) {
      inferredSubcmd = 'sql';
    } else if (
      ctxSubcmds.includes('sql') &&
      /State database not found/i.test(line) &&
      !ctxSubcmds.includes('search')
    ) {
      inferredSubcmd = 'sql';
    }
  }
  if (/^Unknown flag\b/i.test(line)) return { signature: 'Unknown flag', inferredSubcmd };
  if (/^Unknown (?:sub)?command\b/i.test(line)) return { signature: 'Unknown subcommand', inferredSubcmd };
  if (/no such column:/i.test(line)) return { signature: 'no such column', inferredSubcmd };
  if (/no such table:/i.test(line)) return { signature: 'no such table', inferredSubcmd };
  if (/Unsupported time expression/i.test(line)) return { signature: 'Unsupported time expression', inferredSubcmd };
  if (/Timed out waiting for\b/i.test(line)) return { signature: 'wait_timeout', inferredSubcmd };
  const normalized = line
    .replace(/\bfor\s+"ctx\s+[^"]+"/gi, '')
    .replace(/\b(?:del-[a-z0-9-]+|agent\d+)\b/gi, '[actor]')
    .replace(/\bI\d+\b/g, '[issue]')
    .replace(/\b[0-9a-f]{7,40}\b/gi, '[hex]')
    .replace(/\/[^\s'"]+/g, '[path]')
    .replace(/\b\d+(?:ms|s|m|h)?\b/g, '[N]')
    .replace(/\s+/g, ' ')
    .trim();
  return { signature: normalized.slice(0, 64) || 'command_failed', inferredSubcmd };
}

function classifyNonCtxError(toolName: string, isShell: boolean, output: string): string | null {
  const sample = output.slice(0, 1200);
  if (/\bENOENT\b|no such file or directory|cannot access\b|path does not exist/i.test(sample)) return 'ENOENT';
  if (/\bEACCES\b|\bEPERM\b|\bEROFS\b|permission denied|read-?only/i.test(sample)) return 'EACCES/read-only';
  if (/\bETIMEDOUT\b|timed out|\btimeout\b|deadline exceeded/i.test(sample)) return 'timeout';
  if (
    /\bECONNREFUSED\b|\bECONNRESET\b|\bEPIPE\b|\bENOTFOUND\b|socket hang up|connection refused|fetch failed/i.test(
      sample,
    )
  ) {
    return 'socket/connection';
  }
  if (/unable to open database|SQLITE_BUSY|database is locked/i.test(sample)) return 'sqlite/db';
  if (/target.*not found|mismatch/i.test(sample) && toolName === 'edit_file') return 'edit_mismatch';
  if (/SyntaxError|Unexpected token/i.test(sample)) return 'syntax/parse';
  if (isShell) return null;
  return !sample.trim() && toolName === 'read_file' ? 'read_error' : 'tool_error';
}

function findNonHelpCtxSubcmds(detail: string): string[] {
  const results: string[] = [];
  CTX_CMD_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = CTX_CMD_RE.exec(detail)) !== null) {
    const subcmd = m[1].toLowerCase();
    if (!CTX_HELP_RE.test(`ctx ${subcmd} ${m[2] ?? ''}`)) results.push(subcmd);
  }
  return results;
}

function collectSqlCalls(
  detail: string,
  isFailed: boolean,
  tables: string[],
  sqlStats: { sqlCalls: number; sqlErrors: number; schemaDiscovery: number },
): number {
  const matches = detail.match(CTX_SQL_RE);
  if (!matches || matches.length === 0) return 0;
  if (CTX_HELP_RE.test(detail) && matches.length === 1 && !/\bSELECT\b|\bPRAGMA\b|--schema\b|--tables\b/i.test(detail)) {
    return 0;
  }
  sqlStats.sqlCalls += matches.length;
  if (isFailed) sqlStats.sqlErrors += 1;
  if (SCHEMA_DISCOVERY_RE.test(detail)) sqlStats.schemaDiscovery += 1;
  const seenTables = new Set<string>();
  SQL_TABLE_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = SQL_TABLE_RE.exec(detail)) !== null) {
    const tbl = m[1].toLowerCase();
    if (!SQL_NON_TABLES.has(tbl)) seenTables.add(tbl);
  }
  for (const tbl of seenTables) {
    tables.push(tbl);
  }
  return matches.length;
}

export function extractStepFrictionRecord(steps: readonly unknown[]): StepFrictionRecord {
  const stats = { sqlCalls: 0, sqlErrors: 0, schemaDiscovery: 0 };
  const tables: string[] = [];
  const ctxErrors: Array<[string, string]> = [];
  const toolErrors: Array<[string, string]> = [];
  let burstCount = 0;
  let maxBurstLen = 0;
  let sqlStreak = 0;

  const flushStreak = () => {
    if (sqlStreak >= 2) {
      burstCount += 1;
      if (sqlStreak > maxBurstLen) maxBurstLen = sqlStreak;
    }
    sqlStreak = 0;
  };

  for (const rawStep of steps) {
    if (!rawStep || typeof rawStep !== 'object') {
      flushStreak();
      continue;
    }
    const s = rawStep as RawStep;
    const toolName = String(s.toolName ?? s.name ?? '').trim();
    const toolLower = toolName.toLowerCase();
    const detail = typeof s.detail === 'string' ? s.detail : '';
    const output = typeof s.output === 'string' ? s.output : '';
    const isShell = SHELL_TOOLS.has(toolLower);
    if (isShell && TEST_CMD_RE.test(detail)) {
      flushStreak();
      continue;
    }

    const isFailed =
      s.status === 'error' ||
      s.status === 'failed' ||
      s.isError === true ||
      (isShell && EXIT_NONZERO_RE.test(output));
    const sqlCount = isShell ? collectSqlCalls(detail, isFailed, tables, stats) : 0;
    if (sqlCount > 0) sqlStreak += sqlCount;
    else flushStreak();
    if (!isFailed) continue;

    if (isShell) {
      const ctxSubcmds = findNonHelpCtxSubcmds(detail);
      const hasCtxErrOutput = /ctx error:/i.test(output);
      const isSingleCtxCmd = ctxSubcmds.length === 1 && !/[;&|\n]/.test(detail.trim());
      if (ctxSubcmds.length > 0 && (hasCtxErrOutput || isSingleCtxCmd)) {
        const { signature, inferredSubcmd } = extractCtxErrorSignature(output, ctxSubcmds);
        ctxErrors.push([`ctx ${inferredSubcmd ?? ctxSubcmds[ctxSubcmds.length - 1]}`, signature]);
        continue;
      }
      if (CTX_HELP_RE.test(detail) && !hasCtxErrOutput) continue;
    }
    const cat = classifyNonCtxError(toolLower || 'unknown', isShell, output);
    if (cat) toolErrors.push([toolName || 'unknown', cat]);
  }
  flushStreak();

  return {
    v: 1,
    sqlCalls: stats.sqlCalls,
    sqlErrors: stats.sqlErrors,
    schemaDiscovery: stats.schemaDiscovery,
    burstCount,
    maxBurstLen,
    tables,
    ctxErrors,
    toolErrors,
  };
}
