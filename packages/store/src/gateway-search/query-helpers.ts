import type { DatabaseSync, StatementSync } from 'node:sqlite';
import {
  MAX_FTS_TOTAL_PHRASE_TOKENS,
  MAX_LIKE_PATTERN_CHARS,
  buildMultiTokenLikeWhere,
  escapeLikePattern,
  extractQueryCodeAnchors,
  extractSnippetTerms,
  isSearchStopword,
  normalizeSearchQuery,
  type LexicalFtsQueryPlan,
  type RrfCandidateList,
} from '../../../platform/src/index.ts';
import { getCachedPreparedStatement } from '../db.ts';
import { MAX_SEARCH_OFFSET, type RoFindHit, type RoSearchResult } from './types.ts';

export const LONG_QUERY_SCAN_CAP_CHARS = 4096;
const LONG_QUERY_SEGMENT_MAX_TOKENS = 96;
const LONG_QUERY_TAIL1_WEIGHT = 1.35;
const LONG_QUERY_TAIL2_WEIGHT = 0.75;
const LONG_QUERY_SEGMENT_SPLIT_RE = /[\r\n]+|[。！？!?；;]+/;
const FTS_TOKEN_SCAN_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]|[a-zA-Z0-9]+/gu;
const OR_CONTENT_CJK_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;

const MIN_OR_ONLY_CONTENT_OVERLAP = 2;

export interface TailQuerySegment {
  readonly text: string;
  readonly weight: number;
}

// Normalize only standalone references. Fixed-string searches must retain
// their literal punctuation and ordinary numeric queries keep their tokens.
export function normalizeExplicitIssueLookup(query: string): string {
  const trimmed = query.trim();
  const ref = /^＃i?(\d+)$/i.exec(trimmed) ?? /^\[\[\s*i(\d+)\s*(?:\|[^\]]*)?\]\]$/i.exec(trimmed);
  return ref ? `I${ref[1]}` : query;
}

export function parseCursorOffset(cursor?: string | null): number {
  if (!cursor) return 0;
  const m = /^f(\d+)t\d*$/.exec(cursor.trim());
  if (!m) return 0;
  const n = Number.parseInt(m[1]!, 10);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

export function makeOffsetCappedSearchResult(
  offset: number,
  existingWarnings?: readonly string[],
): RoSearchResult {
  const warning = `Search pagination offset ${offset} reached the maximum supported limit (${MAX_SEARCH_OFFSET}); narrow your query or scope to inspect further matches.`;
  const warnings = existingWarnings && existingWarnings.length > 0 ? [...existingWarnings, warning] : [warning];
  return {
    hits: [],
    next: null,
    truncated: true,
    warnings,
  };
}

export function isPureCommitShaQuery(trimmedQuery: string): boolean {
  const { commits } = extractQueryCodeAnchors(trimmedQuery);
  if (commits.length === 0) return false;
  const commitSet = new Set(commits);
  const tokens = trimmedQuery
    .split(/\s+/)
    .map((t) => t.replace(/^["'`(（\[]+|["'`)）\],.;:!?]+$/g, '').toLowerCase())
    .filter(Boolean);
  return tokens.length > 0 && tokens.every((t) => commitSet.has(t));
}

export function combineRowFilters<T>(
  a?: (row: T) => boolean,
  b?: (row: T) => boolean,
): ((row: T) => boolean) | undefined {
  if (!a) return b;
  if (!b) return a;
  return (row: T) => a(row) && b(row);
}

export function querySearchEntity<T>(
  db: DatabaseSync,
  qCtx: {
    plan: LexicalFtsQueryPlan;
    trimmed: string;
    tokens: readonly string[];
    candidateLimit: number;
    fixed: boolean;
  },
  spec: {
    ftsV2: StatementSync | null;
    ftsRunner?: (match: string, limit: number) => T[];
    like: StatementSync | null;
    table: string;
    selectCols: string;
    likeCols: readonly string[];
    fixedCols?: readonly string[];
    fixedCjkSupplement?: {
      query: (limit: number) => Iterable<T>;
      matches: (row: T) => boolean;
    };
    jsonColumn?: string;
    includeCloseSummaries?: boolean;
    orderCol: string;
    extraWhereSql?: string | null;
    getRowKey: (row: T) => string;
    extraParams?: readonly (string | number)[];
    rowFilter?: (row: T) => boolean;
    prepareBatch?: (rows: readonly T[]) => void;
    dedupePass?: boolean;
    ftsMatchWrap?: (queryStr: string) => string;
  },
): { primary: T[]; broadened: T[]; fallback: T[]; truncated: boolean } {
  const { plan, trimmed, tokens, candidateLimit, fixed } = qCtx;
  const extraParams = spec.extraParams ?? [];
  const fetchLimit = candidateLimit + 1;
  const sqlLimit = spec.rowFilter
    ? fixed
      ? Math.min(Math.max(fetchLimit * 10, 1000), 5000)
      : Math.min(Math.max(fetchLimit * 5, 500), 5000)
    : spec.dedupePass
      ? Math.min(Math.max(fetchLimit * 3, 120), Math.max(fetchLimit, 2000))
      : fetchLimit;
  const runFts = spec.ftsRunner
    ? (queryStr: string): T[] => {
        const match = spec.ftsMatchWrap ? spec.ftsMatchWrap(queryStr) : queryStr;
        return spec.ftsRunner!(match, sqlLimit);
      }
    : spec.ftsV2
      ? (queryStr: string): T[] => {
          const match = spec.ftsMatchWrap ? spec.ftsMatchWrap(queryStr) : queryStr;
          return spec.ftsV2!.all(match, ...extraParams, sqlLimit) as unknown as T[];
        }
      : null;

  const filterAndDedupe = (rawRows: Iterable<T>, seen: Set<string>, cap: number, matches?: (row: T) => boolean) => {
    const out: T[] = [];
    let scanned = 0;
    for (const row of rawRows) {
      // Fixed deliverable search may overfetch 5000 candidates. Bound
      // excerpt memory and stop fetching once the result budget is full.
      if (spec.prepareBatch && Array.isArray(rawRows) && scanned % 128 === 0) {
        spec.prepareBatch(rawRows.slice(scanned, scanned + 128));
      }
      scanned++;
      if (matches && !matches(row)) continue;
      if (spec.rowFilter && !spec.rowFilter(row)) continue;
      const key = spec.getRowKey(row);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(row);
      if (out.length >= cap) break;
    }
    return { rows: out, scanned };
  };

  const runLike = (streaming = false): Iterable<T> => {
    if (!fixed && tokens.length <= 1 && spec.like && extraParams.length === 0) {
      const pat = escapeLikePattern(normalizeSearchQuery(tokens[0] ?? trimmed, MAX_LIKE_PATTERN_CHARS));
      const args = [...spec.likeCols.map(() => pat), sqlLimit];
      return (streaming && !spec.prepareBatch ? spec.like.iterate(...args) : spec.like.all(...args)) as unknown as Iterable<T>;
    }
    const columns = fixed ? [...spec.likeCols, ...(spec.fixedCols ?? [])] : spec.likeCols;
    const terms = fixed || !tokens.length ? [trimmed] : tokens;
    const { whereSql, params } = buildMultiTokenLikeWhere(columns, terms);
    let predicate = whereSql;
    const needle = normalizeSearchQuery(trimmed, MAX_LIKE_PATTERN_CHARS);
    if (fixed && spec.includeCloseSummaries) {
      predicate += ` OR i.id IN (SELECT issue_id FROM issue_close_events WHERE summary LIKE ? ESCAPE '\\')`;
      params.push(escapeLikePattern(needle));
    }
    if (fixed && spec.jsonColumn) {
      // Serialized payloads escape quotes, backslashes and line breaks.
      const encoded = JSON.stringify(needle).slice(1, -1);
      if (encoded !== needle) {
        predicate += ` OR ${spec.jsonColumn} LIKE ? ESCAPE '\\'`;
        params.push(escapeLikePattern(encoded));
      }
    }
    // Evaluate cheap structural predicates (role/kind/actor filters) before multi-column LIKE scans.
    if (spec.extraWhereSql) predicate = `${spec.extraWhereSql} AND (${predicate})`;
    const sql = `SELECT ${spec.selectCols} FROM ${spec.table} WHERE ${predicate} ORDER BY ${spec.orderCol} DESC LIMIT ?`;
    const stmt = getCachedPreparedStatement(db, sql) ?? db.prepare(sql);
    const args = spec.extraWhereSql ? [...extraParams, ...params, sqlLimit] : [...params, sqlLimit];
    return (streaming && !spec.prepareBatch ? stmt.iterate(...args) : stmt.all(...args)) as unknown as Iterable<T>;
  };

  if (plan.exactQuery && runFts) {
    try {
      // Pass 1 ranks a single MATCH expression. BM25 scores from a broader
      // prefix query are not comparable with scores for the exact terms.
      const exactPass = runFts(plan.exactQuery);
      const seen = new Set<string>();
      const pass1 = filterAndDedupe(exactPass, seen, fetchLimit).rows;
      let rawHitLimit = exactPass.length >= sqlLimit;
      // Porter indexes whole words. Even a successful MATCH can omit infixes
      // (e.g. a short SHA also present as a standalone word). Keep BM25 hits
      // first, then fill the remaining budget with verified literal matches.
      // CJK characters are indexed individually, but only within the indexed prefix.
      const supplement = plan.fixedCjkOnly ? spec.fixedCjkSupplement : undefined;
      if (fixed && pass1.length < fetchLimit && (!plan.fixedCjkOnly || supplement)) {
        const raw = supplement ? supplement.query(sqlLimit) : runLike(true);
        const { rows, scanned } = filterAndDedupe(raw, seen, fetchLimit - pass1.length, supplement?.matches);
        pass1.push(...rows);
        if (scanned >= sqlLimit && pass1.length < fetchLimit) rawHitLimit = true;
      }
      const broadened: T[] = [];
      const fallback: T[] = [];

      const collectInto = (target: T[], queryStr: string) => {
        const remaining = fetchLimit - pass1.length - broadened.length - fallback.length;
        if (remaining <= 0) return;
        const ftsRun = runFts(queryStr);
        if (ftsRun.length >= sqlLimit) rawHitLimit = true;
        target.push(...filterAndDedupe(ftsRun, seen, remaining).rows);
      };

      // Pass 2 (weight 0.65): broadened CJK compound / split-identifier AND when Pass 1 < fetchLimit
      if (plan.broadenedQuery && pass1.length < fetchLimit) {
        collectInto(broadened, plan.broadenedQuery);
      }
      // Pass 2b (weight 0.65): 3-char CJK broadening ONLY when Pass 1 (and Pass 2) returned 0 hits
      if (plan.zeroHitBroadenedQuery && pass1.length === 0 && broadened.length === 0) {
        collectInto(broadened, plan.zeroHitBroadenedQuery);
      }

      // Pass 3 (weight 0.35): multi-term OR fallback when Pass 1 + Pass 2 are sparse
      if (plan.orQuery && pass1.length + broadened.length < fetchLimit) {
        collectInto(fallback, plan.orQuery);
      }

      const truncated = pass1.length + broadened.length + fallback.length > candidateLimit || rawHitLimit;
      const primary = pass1.slice(0, candidateLimit);
      const remAfterPrimary = Math.max(0, candidateLimit - primary.length);
      const cappedBroadened = broadened.slice(0, remAfterPrimary);
      const remAfterBroadened = Math.max(0, remAfterPrimary - cappedBroadened.length);
      return {
        primary,
        broadened: cappedBroadened,
        fallback: fallback.slice(0, remAfterBroadened),
        truncated,
      };
    } catch {
      // Fall through to LIKE on runtime/syntax/corrupt-vtab errors
    }
  }
  if (spec.rowFilter || spec.dedupePass) {
    const rawRows = runLike(true);
    const { rows, scanned } = filterAndDedupe(rawRows, new Set<string>(), fetchLimit);
    return {
      primary: rows.slice(0, candidateLimit),
      broadened: [],
      fallback: [],
      truncated: rows.length > candidateLimit || (scanned >= sqlLimit && rows.length < fetchLimit),
    };
  }
  const rows = runLike(false) as T[];
  return {
    primary: rows.slice(0, candidateLimit),
    broadened: [],
    fallback: [],
    truncated: rows.length > candidateLimit,
  };
}

/**
 * Estimates the FTS5 token count (each CJK char = 1 token, each ASCII alnum run = 1 token)
 * within a bounded prefix/suffix scan so pathological inputs stay O(1).
 */
function estimateFtsTokenCount(text: string): number {
  if (!text) return 0;
  const sample = text.length > LONG_QUERY_SCAN_CAP_CHARS ? text.slice(0, LONG_QUERY_SCAN_CAP_CHARS) : text;
  let count = 0;
  FTS_TOKEN_SCAN_RE.lastIndex = 0;
  while (FTS_TOKEN_SCAN_RE.exec(sample) !== null) {
    count += 1;
    if (count > MAX_FTS_TOTAL_PHRASE_TOKENS + 1) break;
  }
  return count;
}

function trimToTailTokens(seg: string, maxTokens: number): { tail: string; prefix: string } {
  const bounded = seg.length > LONG_QUERY_SCAN_CAP_CHARS ? seg.slice(-LONG_QUERY_SCAN_CAP_CHARS) : seg;
  const tokenStarts: number[] = [];
  FTS_TOKEN_SCAN_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = FTS_TOKEN_SCAN_RE.exec(bounded)) !== null) {
    tokenStarts.push(m.index);
  }
  if (tokenStarts.length <= maxTokens) {
    return { tail: bounded.trim(), prefix: '' };
  }
  const splitPos = tokenStarts[tokenStarts.length - maxTokens]!;
  return {
    tail: bounded.slice(splitPos).trim(),
    prefix: bounded.slice(0, splitPos).trim(),
  };
}

/**
 * Tail-first segmented retrieval for >128-token multi-paragraph queries.
 * When a non-fixed query exceeds `MAX_FTS_TOTAL_PHRASE_TOKENS` (128), leading background
 * paragraphs would exhaust the FTS5 token budget and drop the tail question completely.
 * Returns up to 2 tail-first segments weighted `[1.35, 0.75]` (or `null` for normal queries).
 */
export function extractTailSegmentsForLongQuery(rawQuery: string): readonly TailQuerySegment[] | null {
  if (!rawQuery || estimateFtsTokenCount(rawQuery) <= MAX_FTS_TOTAL_PHRASE_TOKENS) {
    return null;
  }
  const bounded =
    rawQuery.length > LONG_QUERY_SCAN_CAP_CHARS
      ? rawQuery.slice(-LONG_QUERY_SCAN_CAP_CHARS)
      : rawQuery;
  const parts = bounded
    .split(LONG_QUERY_SEGMENT_SPLIT_RE)
    .map((s) => s.trim())
    .filter((s) => s.length >= 2);
  // Only segment genuine multi-paragraph / multi-sentence long queries (>= 2 segments);
  // single-line pathological separator runs stay on the bounded single-query FTS5 path.
  if (parts.length < 2) return null;

  const last = trimToTailTokens(parts[parts.length - 1]!, LONG_QUERY_SEGMENT_MAX_TOKENS).tail;
  const prev = trimToTailTokens(parts[parts.length - 2]!, LONG_QUERY_SEGMENT_MAX_TOKENS).tail;
  const out: TailQuerySegment[] = [];
  if (last) out.push({ text: last, weight: LONG_QUERY_TAIL1_WEIGHT });
  if (prev && prev !== last) out.push({ text: prev, weight: LONG_QUERY_TAIL2_WEIGHT });
  return out.length > 0 ? out : null;
}

/**
 * Extracts distinct non-stopword content terms (>= 2 chars) for the
 * OR-only `>= 2` content-term overlap floor.
 */
function extractOrContentTerms(query: string): string[] {
  const rawTerms = extractSnippetTerms(query, 24);
  const out: string[] = [];
  const seen = new Set<string>();
  const addTerm = (candidate: string) => {
    const low = candidate.trim().toLowerCase();
    if (!low || seen.has(low) || isSearchStopword(low)) return;
    const isCjk = OR_CONTENT_CJK_RE.test(low);
    const charLen = [...low].length;
    if (isCjk ? charLen < 2 : charLen < 3) return;
    seen.add(low);
    out.push(low);
  };
  for (const term of rawTerms) {
    if (OR_CONTENT_CJK_RE.test(term)) {
      addTerm(term);
    } else {
      for (const part of term.split(/[^a-zA-Z0-9]+/)) {
        if (part) addTerm(part);
      }
    }
  }
  return out;
}

function countOrContentTermOverlap(
  item: RoFindHit,
  snippetSources: ReadonlyMap<string, string>,
  contentTerms: readonly string[],
  repeatedTokenPhrase?: string | null,
): number {
  const rawSnippet = snippetSources.get(`${item.kind}:${item.id}`) ?? item.snippet ?? '';
  const hay = `${item.title ?? ''}\n${rawSnippet}\n${item.id ?? ''}`.toLowerCase();
  if (!hay.trim()) return 0;
  let matched = 0;
  for (const term of contentTerms) {
    if (OR_CONTENT_CJK_RE.test(term)) {
      if (hay.includes(term)) {
        matched += 1;
        if (matched >= MIN_OR_ONLY_CONTENT_OVERLAP) return matched;
      }
    } else if (hay.includes(term)) {
      matched += 1;
      if (matched >= MIN_OR_ONLY_CONTENT_OVERLAP) return matched;
    } else if (term.length >= 5) {
      // Allow basic English Porter stem overlap (e.g. "caching" vs "cache", "optimizing" vs "optimization")
      const stem = term.slice(0, Math.max(4, term.length - 2));
      if (hay.includes(stem)) {
        matched += 1;
        if (matched >= MIN_OR_ONLY_CONTENT_OVERLAP) return matched;
      }
    }
  }
  if (repeatedTokenPhrase) {
    const normHay = hay.slice(0, 2048).replace(/[^a-z0-9]+/g, ' ');
    if (normHay.includes(repeatedTokenPhrase)) {
      return MIN_OR_ONLY_CONTENT_OVERLAP;
    }
  }
  return matched;
}

function detectRepeatedShortTokenPhrase(query: string): string | null {
  const sample = query.length > 2048 ? query.slice(0, 2048) : query;
  const parts = sample.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  let runLen = 0;
  let prev = '';
  for (const p of parts) {
    if (p.length <= 2 && p === prev) {
      runLen += 1;
      if (runLen >= 4) return `${p} ${p} ${p} ${p}`;
    } else {
      prev = p;
      runLen = 1;
    }
  }
  return null;
}

/**
 * When a query has ZERO strong hits (no Pass-1, Pass-2 broadened, entity_id,
 * docs, or dense/semantic hits) — i.e., every candidate came strictly from Pass-3 `:or`
 * fallback — require `>= 2` distinct non-stopword query content terms to overlap the
 * candidate's title/body so negative samples and single-word incidental hits are dropped.
 */
export function filterWeakOrOnlyCandidateLists(
  lists: readonly RrfCandidateList<RoFindHit>[],
  effectiveQuery: string,
  snippetSources: ReadonlyMap<string, string>,
): RrfCandidateList<RoFindHit>[] {
  if (lists.length === 0) return [];
  const hasNonOrHit = lists.some((l) => !l.source.endsWith(':or') && l.items.length > 0);
  if (hasNonOrHit) return [...lists];

  const contentTerms = extractOrContentTerms(effectiveQuery);
  if (contentTerms.length < MIN_OR_ONLY_CONTENT_OVERLAP) return [...lists];
  const repeatedPhrase = detectRepeatedShortTokenPhrase(effectiveQuery);

  const filtered: RrfCandidateList<RoFindHit>[] = [];
  for (const list of lists) {
    const kept = list.items.filter(
      (item) =>
        countOrContentTermOverlap(item, snippetSources, contentTerms, repeatedPhrase) >=
        MIN_OR_ONLY_CONTENT_OVERLAP,
    );
    if (kept.length > 0) {
      filtered.push({ ...list, items: kept });
    }
  }
  return filtered;
}
