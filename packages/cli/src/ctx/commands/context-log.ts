import type { DatabaseSync } from 'node:sqlite';
import { normalizeCliTextInput, parseJsonSafe } from '../../cli-output.ts';
import { parseDurationMs } from '../../../../platform/src/time-parser.ts';
import {
  buildFtsQuery,
  buildLexicalFtsQuery,
  buildMultiTokenLikeWhere,
} from '../../../../platform/src/index.ts';
import {
  parseExtractedJsonTuple,
  resolveCatEntry,
  type CatEntryResult,
} from '../../../../store/src/index.ts';
import {
  assertAllowedFlags,
  getBoolFlag,
  parseCatTarget,
  parseCliArgs,
  parsePositiveLimitFlag,
  requireCsvFlagValues,
  requireOptionalStringFlag,
  withReadOnlyDbOrProxy,
  writeOutput,
  type CtxEnv,
  type ParsedCatTarget,
} from '../env.ts';

export { parseCatTarget, type ParsedCatTarget };

export interface LogRowStats {
  createdAt: number;
  at: string;
  durationMs: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  contextTokens: number | null;
  exitCode: number | null;
  failed: boolean;
  aborted: boolean;
  timedOut: boolean;
  errorCode: string | null;
  turnRetry: boolean;
  accountFatal: boolean;
  model: string | null;
}

export const DEFAULT_CAT_MAX_LINES = 120;
const CAT_FLAGS = new Set(['help', 'json', 'n', 'number', 'lines', 'range', 'all', 'full']);
const LOG_FLAGS = new Set([
  'help', 'json', 'all', 'full', 'actor', 'from', 'kind', 'kinds', 'failed', 'since', 'stats',
  'grep', 'query', 'q', 'limit', 'l',
]);

const LOG_BASE_SELECT_COLS =
  `m.id, m.actor_id, m.turn_id, m.role, m.kind, m.summary, m.trace_id, m.token_count, m.created_at,
   CASE WHEN json_valid(m.meta) = 1 AND json_extract(m.meta, '$.detailsReclaimed') = 1
        THEN 1 ELSE 0 END AS detailsReclaimed`;

const LOG_STATS_EXTRACT_EXPR =
  `CASE WHEN json_valid(m.meta) = 1 THEN json_extract(m.meta,` +
  `'$.timing.turnWallMs','$.durationMs','$.usage.inputTokens','$.inputTokens',` +
  `'$.usage.outputTokens','$.outputTokens','$.usage.cacheReadTokens','$.cacheReadTokens',` +
  `'$.contextTokens','$.usage.contextTokens','$.exitCode','$.failed','$.aborted',` +
  `'$.timedOut','$.errorCode','$.turnRetry','$.accountFatal','$.model','$.engine') END AS _ext`;

const LOG_FAILED_PREDICATE_SQL =
  `(m.kind IN ('error', 'turn_interrupted') OR CASE WHEN json_valid(m.meta) = 1 THEN (` +
  `json_extract(m.meta, '$.failed') IN (1, 'true') OR json_extract(m.meta, '$.aborted') IN (1, 'true') ` +
  `OR json_extract(m.meta, '$.timedOut') IN (1, 'true') ` +
  `OR (json_extract(m.meta, '$.turnRetry') IS NOT NULL AND json_type(m.meta, '$.turnRetry') != 'false' AND json_extract(m.meta, '$.turnRetry') NOT IN (0, 'false', '')) ` +
  `OR (json_extract(m.meta, '$.accountFatal') IS NOT NULL AND json_type(m.meta, '$.accountFatal') != 'false' AND json_extract(m.meta, '$.accountFatal') NOT IN (0, 'false', ''))` +
  `) ELSE 0 END = 1)`;

const ISO_DATE_RE =
  /^\d{4}-\d{2}-\d{2}(?:[T\s]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/i;

const pad2 = (n: number): string => String(n).padStart(2, '0');

export function formatCompactTimestamp(ms: number): string {
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return String(ms);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

/**
 * Parses a `--since <DUR|ISO|EPOCH_MS>` argument into an inclusive epoch-ms cutoff.
 */
export function parseSinceCutoffMs(raw: string, nowMs: number = Date.now()): number {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error(
      `Invalid --since value ${JSON.stringify(raw)}. Expected duration (e.g. 2h, 24h, 7d), ISO date/time, or epoch ms.`,
    );
  }
  const dur = parseDurationMs(trimmed);
  if (dur !== null && Number.isFinite(dur) && Number.isFinite(nowMs - dur)) {
    return nowMs - dur;
  }
  if (/^\d+$/.test(trimmed)) {
    const epoch = Number.parseInt(trimmed, 10);
    if (Number.isSafeInteger(epoch) && epoch >= 0) return epoch;
  }
  if (ISO_DATE_RE.test(trimmed)) {
    const parsed = Date.parse(trimmed);
    if (Number.isFinite(parsed)) return Math.trunc(parsed);
  }
  throw new Error(
    `Invalid --since value ${JSON.stringify(raw)}. Expected duration (e.g. 2h, 24h, 7d), ISO date/time (e.g. 2026-12-13T00:00:00Z), or epoch ms.`,
  );
}

export async function cmdCat(argv: string[], ctxEnv: CtxEnv): Promise<number> {
  const parsed = parseCliArgs(argv, { booleanFlags: ['number', 'all', 'full'] });
  if (getBoolFlag(parsed, 'help')) {
    process.stdout.write(
      'Usage: ctx show <id>[#L1-L20] [<id> ...] [-n] [--lines A-B] [--all|--full] [--all-children] [--comments N] [--json]\n',
    );
    return 0;
  }
  assertAllowedFlags(parsed, CAT_FLAGS, 'ctx show', 'Example: ctx show [-n] tool42#L1-L40 [--all|--full] [--json]', { inline: true });
  const asJson = getBoolFlag(parsed, 'json');
  const numbered = getBoolFlag(parsed, 'n', 'number');
  const showAll = getBoolFlag(parsed, 'all', 'full');
  const targetRaw = parsed.positionals[0];
  if (!targetRaw) {
    throw new Error('Missing entry id for "ctx show". Example: ctx show [-n] tool42#L1-L40 [--json]');
  }
  if (parsed.positionals.length > 1) {
    throw new Error(
      `Unexpected extra argument ${JSON.stringify(parsed.positionals[1])} for "ctx show". Example: ctx show [-n] tool42#L1-L40 [--json]`,
    );
  }
  const linesFlag = requireOptionalStringFlag(parsed, ['lines', 'range'], '--lines');
  if (linesFlag !== undefined && targetRaw.includes('#')) {
    throw new Error(
      `Cannot combine --lines/--range with inline line range in ${JSON.stringify(targetRaw)}.`,
    );
  }
  if (showAll && (linesFlag !== undefined || targetRaw.includes('#'))) {
    throw new Error(
      'Cannot combine --all/--full with a line range (--lines or #L...) on "ctx show".',
    );
  }
  const target = parseCatTarget(
    linesFlag ? `${targetRaw}#${linesFlag}` : targetRaw,
  );

  const resolved = await withReadOnlyDbOrProxy(
    ctxEnv,
    (db) => resolveCatEntry(db, ctxEnv.tracesDir, target.id, undefined, { viewerActorId: ctxEnv.actorId }),
    (client) => client.request<CatEntryResult | null>({ op: 'entry.show', entryId: target.id }),
  );

  if (!resolved) {
    throw new Error(`Entry not found: ${target.id}`);
  }

  let outputText = normalizeCliTextInput(resolved.content);
  let linesSlice: Array<{ line: number; text: string }> | null = null;
  let truncated = false;
  let totalLines = 0;

  if (!resolved.expired) {
    const allLines = outputText.split('\n');
    totalLines = allLines.length;
    const isDefaultCapped = target.startLine === null && !showAll && allLines.length > DEFAULT_CAT_MAX_LINES;
    const start = target.startLine ?? 1;
    const end = isDefaultCapped ? DEFAULT_CAT_MAX_LINES : (target.endLine ?? allLines.length);
    const clampedStart = Math.max(1, start);
    const clampedEnd = Math.min(allLines.length, end);

    if (target.startLine !== null || numbered || isDefaultCapped) {
      linesSlice = [];
      for (let ln = clampedStart; ln <= clampedEnd; ln += 1) {
        linesSlice.push({ line: ln, text: allLines[ln - 1] ?? '' });
      }
      outputText = numbered
        ? linesSlice.map((l) => `${l.line}: ${l.text}`).join('\n')
        : linesSlice.map((l) => l.text).join('\n');
    }
    if (isDefaultCapped) {
      truncated = true;
      const nextStart = DEFAULT_CAT_MAX_LINES + 1;
      const nextEnd = Math.min(allLines.length, DEFAULT_CAT_MAX_LINES * 2);
      outputText += `\n... [truncated: showing lines 1-${DEFAULT_CAT_MAX_LINES} of ${allLines.length}; use --lines ${nextStart}-${nextEnd} or --all]`;
    }
  }

  const cliHistoryHeaderLines: string[] = [];
  if (resolved.kind === 'cli_history' || resolved.source || resolved.projectPath) {
    if (resolved.source) cliHistoryHeaderLines.push(`Source: ${resolved.source}`);
    if (resolved.projectPath) cliHistoryHeaderLines.push(`Project: ${resolved.projectPath}`);
    if (typeof resolved.createdAt === 'number' && Number.isFinite(resolved.createdAt) && resolved.createdAt > 0) {
      cliHistoryHeaderLines.push(`Timestamp: ${new Date(resolved.createdAt).toISOString()}`);
    }
  }
  const humanOutput =
    cliHistoryHeaderLines.length > 0 && !resolved.expired
      ? `${cliHistoryHeaderLines.join('\n')}\n\n${outputText}`
      : outputText;

  writeOutput(
    {
      id: resolved.id,
      expired: resolved.expired,
      ...(resolved.detailsReclaimed ? { detailsReclaimed: true } : {}),
      ...(resolved.kind ? { kind: resolved.kind } : {}),
      ...(resolved.source ? { source: resolved.source } : {}),
      ...(resolved.projectPath ? { projectPath: resolved.projectPath } : {}),
      ...(resolved.projectName ? { projectName: resolved.projectName } : {}),
      ...(resolved.sessionId ? { sessionId: resolved.sessionId } : {}),
      ...(resolved.createdAt !== undefined ? { createdAt: resolved.createdAt } : {}),
      startLine: target.startLine,
      endLine: target.endLine,
      ...(truncated ? { truncated: true, totalLines, shownLines: DEFAULT_CAT_MAX_LINES } : {}),
      content: outputText,
    },
    asJson,
    humanOutput,
  );
  return 0;
}

const nonNegIntOrNull = (v: unknown): number | null =>
  typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.round(v) : null;

const isSqlTruthy = (v: unknown): boolean => v === true || v === 1 || v === 'true';

const isPresentNonFalse = (v: unknown): boolean =>
  v !== null && v !== undefined && v !== false && v !== 0 && v !== 'false' && v !== '';

function parseNestedStringField(raw: unknown, field: string): string | null {
  if (!raw) return null;
  if (typeof raw === 'object' && !Array.isArray(raw)) {
    const val = (raw as Record<string, unknown>)[field];
    return typeof val === 'string' && val.trim() ? val.trim() : null;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed.startsWith('{')) {
      const obj = parseJsonSafe<Record<string, unknown>>(trimmed);
      const val = obj?.[field];
      return typeof val === 'string' && val.trim() ? val.trim() : null;
    }
  }
  return null;
}

function buildRowStats(createdAt: number, rawExt: unknown): LogRowStats {
  const t = parseExtractedJsonTuple(rawExt);
  const durationMs = nonNegIntOrNull(t?.[0] ?? t?.[1]);
  const inputTokens = nonNegIntOrNull(t?.[2] ?? t?.[3]);
  const outputTokens = nonNegIntOrNull(t?.[4] ?? t?.[5]);
  const cacheReadTokens = nonNegIntOrNull(t?.[6] ?? t?.[7]);
  const contextTokens = nonNegIntOrNull(t?.[8] ?? t?.[9]);
  const rawExit = t?.[10];
  const exitCode =
    typeof rawExit === 'number' && Number.isFinite(rawExit) ? Math.trunc(rawExit) : null;
  const failed = isSqlTruthy(t?.[11]);
  const aborted = isSqlTruthy(t?.[12]);
  const timedOut = isSqlTruthy(t?.[13]);
  const turnRetry = isPresentNonFalse(t?.[15]);
  const accountFatal = isPresentNonFalse(t?.[16]);
  const explicitErr = typeof t?.[14] === 'string' && t[14].trim() ? t[14].trim() : null;
  const fatalErr = parseNestedStringField(t?.[16], 'errorCode');
  const errorCode =
    explicitErr ?? fatalErr ?? (timedOut ? 'timeout' : aborted ? 'aborted' : null);
  const rawModel =
    typeof t?.[17] === 'string' && t[17].trim()
      ? t[17].trim()
      : typeof t?.[18] === 'string' && t[18].trim()
        ? t[18].trim()
        : null;

  return {
    createdAt, at: formatCompactTimestamp(createdAt),
    durationMs, inputTokens, outputTokens, cacheReadTokens, contextTokens,
    exitCode, failed, aborted, timedOut, errorCode, turnRetry, accountFatal, model: rawModel,
  };
}

function formatStatsBracket(stats: LogRowStats): string {
  const parts: string[] = [stats.at];
  if (stats.durationMs !== null) parts.push(`dur=${stats.durationMs}ms`);
  if (stats.inputTokens !== null) parts.push(`in=${stats.inputTokens}`);
  if (stats.outputTokens !== null) parts.push(`out=${stats.outputTokens}`);
  if (stats.contextTokens !== null) parts.push(`ctx=${stats.contextTokens}`);
  if (stats.exitCode !== null) parts.push(`exit=${stats.exitCode}`);
  if (stats.errorCode) parts.push(`err=${stats.errorCode}`);
  else if (stats.failed) parts.push('failed=1');
  if (stats.turnRetry) parts.push('retry=1');
  if (stats.accountFatal) parts.push('fatal=1');
  return `[${parts.join(' ')}]`;
}

interface ExtendedLogQueryOptions {
  actorId: string;
  showAll: boolean;
  grep?: string;
  kinds: readonly string[];
  failedOnly: boolean;
  sinceMs?: number;
  includeStats: boolean;
  limit: number;
}

function queryMessagesMetaLog(
  db: DatabaseSync,
  opts: ExtendedLogQueryOptions,
): Array<Record<string, unknown>> {
  const selectCols = opts.includeStats
    ? `${LOG_BASE_SELECT_COLS}, ${LOG_STATS_EXTRACT_EXPR}`
    : LOG_BASE_SELECT_COLS;
  const filterClauses: string[] = [];
  const filterParams: Array<string | number> = [];

  if (!opts.showAll) {
    filterClauses.push('m.actor_id = ?');
    filterParams.push(opts.actorId);
  }
  if (opts.kinds.length > 0) {
    filterClauses.push(`m.kind IN (${opts.kinds.map(() => '?').join(', ')})`);
    filterParams.push(...opts.kinds);
  }
  if (opts.sinceMs !== undefined) {
    filterClauses.push('m.created_at >= ?');
    filterParams.push(opts.sinceMs);
  }
  if (opts.failedOnly) {
    filterClauses.push(LOG_FAILED_PREDICATE_SQL);
  }

  const extraAndSql = filterClauses.length > 0 ? ` AND ${filterClauses.join(' AND ')}` : '';
  const trimmedGrep = opts.grep?.trim() ?? '';

  if (trimmedGrep) {
    const tokens = trimmedGrep.split(/\s+/).filter(Boolean);
    const { whereSql: idWhereSql, params: idParams } = buildMultiTokenLikeWhere(['m.id'], tokens);
    const ftsAttempts: Array<{ table: string; query: string | null }> = [
      { table: 'messages_meta_fts_v2', query: buildLexicalFtsQuery(trimmedGrep) },
      { table: 'messages_meta_fts', query: buildFtsQuery(trimmedGrep) },
    ];
    for (const attempt of ftsAttempts) {
      if (!attempt.query) continue;
      try {
        const sql = `SELECT ${selectCols}
           FROM ${attempt.table} f
           JOIN messages_meta m ON m.rowid = f.rowid
           WHERE ${attempt.table} MATCH ?${extraAndSql}
           UNION
           SELECT ${selectCols}
           FROM messages_meta m
           WHERE ${idWhereSql}${extraAndSql}
           ORDER BY created_at DESC
           LIMIT ?`;
        return db
          .prepare(sql)
          .all(attempt.query, ...filterParams, ...idParams, ...filterParams, opts.limit) as Array<
          Record<string, unknown>
        >;
      } catch {
        // Fall through to legacy FTS or LIKE on unmigrated DBs
      }
    }
  }

  const allClauses = [...filterClauses];
  const allParams: Array<string | number> = [...filterParams];
  if (trimmedGrep) {
    const tokens = trimmedGrep.split(/\s+/).filter(Boolean);
    const { whereSql, params: likeParams } = buildMultiTokenLikeWhere(
      ['m.summary', 'm.id', 'm.kind', 'm.meta'],
      tokens,
    );
    allClauses.push(whereSql);
    allParams.push(...likeParams);
  }
  const where = allClauses.length > 0 ? `WHERE ${allClauses.join(' AND ')}` : '';
  allParams.push(opts.limit);

  return db
    .prepare(
      `SELECT ${selectCols}
       FROM messages_meta m ${where}
       ORDER BY m.created_at DESC
       LIMIT ?`,
    )
    .all(...allParams) as Array<Record<string, unknown>>;
}

export async function cmdLog(argv: string[], ctxEnv: CtxEnv): Promise<number> {
  const parsed = parseCliArgs(argv, {
    booleanFlags: ['all', 'full', 'failed', 'stats'],
    shortValueFlags: ['l', 'q'],
  });
  if (getBoolFlag(parsed, 'help')) {
    process.stdout.write(
      'Usage: ctx log [--actor ID | --from ID] [--kind K1,K2] [--failed] [--since DUR|ISO] [--stats] [--grep Q] [--limit N] [--all] [--full] [--json]\n',
    );
    return 0;
  }
  assertAllowedFlags(
    parsed,
    LOG_FLAGS,
    'ctx log',
    'Example: ctx log [--actor ID] [--kind assistant,error] [--failed] [--since 24h] [--stats] [--grep Q] [--limit 20] [--all] [--json]',
    { inline: true },
  );
  if (parsed.positionals.length > 0) {
    throw new Error(
      `Unexpected argument ${JSON.stringify(parsed.positionals[0])} for "ctx log". Example: ctx log [--actor ID] [--grep Q] [--limit 20] [--json]`,
    );
  }
  const rawSince = requireOptionalStringFlag(parsed, ['since'], '--since');
  const explicitActor = requireOptionalStringFlag(parsed, ['actor', 'from'], '--actor');
  const showAll = getBoolFlag(parsed, 'all');
  if (showAll && explicitActor !== undefined) {
    throw new Error('Cannot combine --all with --actor/--from on "ctx log".');
  }
  const grep = requireOptionalStringFlag(parsed, ['grep', 'query', 'q'], '--grep');

  const asJson = getBoolFlag(parsed, 'json');
  const showFull = getBoolFlag(parsed, 'full');
  const failedOnly = getBoolFlag(parsed, 'failed');
  const showStats = getBoolFlag(parsed, 'stats');
  const actorId = explicitActor ?? ctxEnv.actorId;
  const limit = parsePositiveLimitFlag(parsed, 'limit', {
    aliases: ['l'],
    defaultValue: 50,
    max: 500,
  });
  const kinds =
    requireCsvFlagValues(parsed, ['kind', 'kinds'], '--kind', {
      conflictAliases: false,
      missingMessage: 'Missing value for --kind. Example: ctx log --kind assistant,error',
      emptyMessage: () => 'Missing value for --kind. Example: ctx log --kind assistant,error',
    }) ?? [];
  const sinceMs = rawSince !== undefined ? parseSinceCutoffMs(rawSince) : undefined;
  const includeStats = showStats || (!asJson && failedOnly);

  const rawRows = await withReadOnlyDbOrProxy(
    ctxEnv,
    (db) =>
      queryMessagesMetaLog(db, {
        actorId,
        showAll,
        grep,
        kinds,
        failedOnly,
        sinceMs,
        includeStats,
        limit,
      }),
    (client) =>
      client.request<Array<Record<string, unknown>>>({
        op: 'log.list',
        ...(explicitActor ? { targetActorId: explicitActor } : {}),
        ...(showAll ? { showAll: true } : {}),
        ...(grep !== undefined ? { grep } : {}),
        ...(kinds.length > 0 ? { kinds } : {}),
        ...(failedOnly ? { failedOnly: true } : {}),
        ...(sinceMs !== undefined ? { sinceMs } : {}),
        ...(includeStats ? { includeStats: true } : {}),
        limit,
      }),
  );

  if (asJson) {
    if (!showStats) {
      writeOutput(rawRows, true);
      return 0;
    }
    const enriched = rawRows.map((r) => {
      const { _ext, ...base } = r;
      return { ...base, stats: buildRowStats(Number(r.created_at), _ext) };
    });
    writeOutput(enriched, true);
    return 0;
  }

  if (rawRows.length === 0) {
    writeOutput(rawRows, false, '(no log entries)');
    return 0;
  }
  const lines = rawRows.map((r) => {
    const summary = String(r.summary ?? '').replace(/\s+/g, ' ').trim().slice(0, 120);
    const statsSuffix = includeStats
      ? `\t${formatStatsBracket(buildRowStats(Number(r.created_at), r._ext))}`
      : '';
    if (showFull) {
      return `${r.id}\t${r.actor_id}\t${r.role}/${r.kind}\t${summary}${statsSuffix}`;
    }
    const tag = r.role === r.kind ? String(r.kind) : `${r.role}/${r.kind}`;
    return showAll
      ? `${r.id}\t${r.actor_id}\t${tag}\t${summary}${statsSuffix}`
      : `${r.id}\t${tag}\t${summary}${statsSuffix}`;
  });
  writeOutput(rawRows, false, lines.join('\n'));
  return 0;
}
