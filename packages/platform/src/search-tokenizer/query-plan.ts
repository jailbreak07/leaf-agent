import { FULL_CJK_RE, broadenCjkRun, segmentCjkRun, splitMixedCjkLatinToken } from './cjk.ts';
import {
  MAX_FTS_PHRASE_TOKENS,
  buildCamelCaseExactClause,
  countFtsTokens,
  countFtsTokensCapped,
  escapeFtsToken,
  extractBoundedFtsSubTokens,
  formatCjkPhraseForFts,
  formatCjkPhraseForFtsWithInfo,
  splitQueryIdentifierParts,
} from './fts-phrases.ts';
import { CJK_CHAR_RE, HAS_ALNUM_RE, spaceCjkChars } from './index-text.ts';
import {
  type DetectedEntityId,
  EXACT_ENTITY_TOKEN_RE,
  MAX_SEARCH_TOKENS,
  extractExplicitEntityIds,
  normalizeSearchQuery,
  parseQueryClauses,
} from './query-input.ts';
import { isSearchStopword } from './stopwords.ts';
import {
  MAX_OR_SEARCH_TOKENS,
  classifyOrTermTier,
  createTermCollectors,
  pushPhraseOrSubTokens,
} from './term-collector.ts';

/** Matches safe prefix wildcard token like `sql*` or `raft_1*`. */
const SAFE_PREFIX_TOKEN_RE = /^[\p{L}\p{N}_-]+\*$/u;

/** Max codepoints in a single unquoted exact CJK phrase before falling back to broadened terms. */
const MAX_EXACT_CJK_PHRASE_CHARS = 64;

export interface LexicalFtsQueryOptions {
  /** Treat the entire query as a single ordered phrase (matches `-F/--fixed` semantics). */
  fixed?: boolean;
  /** Max query terms to emit (default: MAX_SEARCH_TOKENS). */
  maxTokens?: number;
  /** Max terms to emit in Pass-3 OR fallback (default: MAX_OR_SEARCH_TOKENS = 8, bounded by `maxTokens`). */
  maxOrTokens?: number;
  /** Top-level boolean operator between emitted clauses (default: `'AND'`). */
  operator?: 'AND' | 'OR';
}

export interface LexicalFtsQueryPlan {
  /** Pass 1 (weight 1.0): exact contiguous CJK phrase AND query. */
  exactQuery: string | null;
  /** True when `exactQuery` in `fixed: true` mode was truncated at `MAX_FTS_PHRASE_TOKENS` or `MAX_SEARCH_QUERY_CHARS`. */
  exactQueryTruncated?: boolean;
  /** Each character is indexed separately, so MATCH already covers word-internal substrings. */
  fixedCjkOnly?: boolean;
  /** Pass 2 (weight 0.65): broadened CJK compound / split-identifier AND query. */
  broadenedQuery: string | null;
  /** Pass 2b (weight 0.65): zero-hit broadened query for 3-char CJK runs (only when Pass 1 returns 0 hits). */
  zeroHitBroadenedQuery: string | null;
  /** Pass 3 (weight 0.35): multi-term OR fallback query (null if <2 distinct clauses or fixed mode). */
  orQuery: string | null;
  /** Explicit entity IDs (`I\d+`, `note\d+`, `inbox:\d+`) detected in the raw query. */
  entityIds: readonly DetectedEntityId[];
}

/**
 * Builds the 3-pass layered lexical FTS5 query plan targeting CJK-spaced `unicode61` /
 * `porter unicode61` indexes (`*_fts_v2`) without requiring any index rebuild:
 *
 * - Pass 1 (`exactQuery`, weight `1.0`): exact contiguous CJK phrase per whitespace token
 *   (`状态机` -> `"状 态 机"`, `工单 字段` -> `"工 单" "字 段"`, `Build13状态机` -> `"build13" "状 态 机"`).
 * - Pass 2 (`broadenedQuery`, weight `0.65`): broadened CJK compound & split-identifier AND
 *   with stopword filtering (`工单字段` -> `"工 单" "字 段"`, `searchIndexWriter` -> `"search" "index" "writer"`).
 * - Pass 2b (`zeroHitBroadenedQuery`, weight `0.65`): 3-char CJK broadening triggered ONLY
 *   when Pass 1 returns 0 hits across the scope.
 * - Pass 3 (`orQuery`, weight `0.35`): multi-term OR fallback merging broadened & 3-char
 *   expanded clauses when `>= 2` distinct clauses exist.
 */
export function buildLexicalFtsQueryPlan(
  rawQuery: string,
  opts: LexicalFtsQueryOptions = {},
): LexicalFtsQueryPlan {
  const empty: LexicalFtsQueryPlan = {
    exactQuery: null,
    broadenedQuery: null,
    zeroHitBroadenedQuery: null,
    orQuery: null,
    entityIds: [],
  };
  const rawTrimmed = rawQuery.trim();
  const trimmed = normalizeSearchQuery(rawQuery);
  if (!trimmed || rawTrimmed.includes('\0')) return empty;

  if (opts.fixed) {
    const { phrase, truncated } = formatCjkPhraseForFtsWithInfo(trimmed);
    const charTruncated = rawTrimmed.length > trimmed.length;
    const camelExact = !truncated && !charTruncated ? buildCamelCaseExactClause(trimmed) : null;
    return {
      exactQuery: camelExact ? camelExact.expr : phrase,
      exactQueryTruncated: truncated || charTruncated,
      fixedCjkOnly: FULL_CJK_RE.test(trimmed),
      broadenedQuery: null,
      zeroHitBroadenedQuery: null,
      orQuery: null,
      entityIds: !charTruncated && EXACT_ENTITY_TOKEN_RE.test(trimmed) ? extractExplicitEntityIds(trimmed) : [],
    };
  }

  // Only a whole search query can use the number shortcut. Keep the literal
  // FTS terms and explicit-ID detection in ordinary messages unchanged.
  const entityIds = extractExplicitEntityIds(trimmed.replace(/^#?(\d+)$/, 'I$1'));
  const maxTokens = Math.max(1, opts.maxTokens ?? MAX_SEARCH_TOKENS);

  const clauses = parseQueryClauses(trimmed);
  if (clauses.length === 0) return empty;

  const { exactCol, broadenedCol, zeroHitCol, orCol } = createTermCollectors(maxTokens);
  const allCols = [exactCol, broadenedCol, zeroHitCol, orCol] as const;
  let hasBroadenedExpansion = false;
  let hasCjkBroadening = false;
  let hasThreeCharCjk = false;
  let nextOrGroupIdx = 0;

  const normalizeFtsKey = (w: string): string | null => formatCjkPhraseForFts(w)?.toLowerCase() ?? null;

  for (const clause of clauses) {
    if (
      exactCol.isFull() &&
      broadenedCol.isFull() &&
      zeroHitCol.isFull() &&
      orCol.isFull()
    ) {
      break;
    }

    if (clause.quoted) {
      const phrase = formatCjkPhraseForFts(clause.text);
      if (!phrase) continue;
      const groupIdx = nextOrGroupIdx++;
      const tier = classifyOrTermTier(phrase, true, false);
      let cachedQuotedSubs: string[] | null = null;
      const getQuotedSubs = () => {
        if (cachedQuotedSubs === null) {
          cachedQuotedSubs = extractBoundedFtsSubTokens(spaceCjkChars(clause.text), maxTokens * 2);
        }
        return cachedQuotedSubs;
      };
      for (const col of allCols) {
        pushPhraseOrSubTokens(col, phrase, false, getQuotedSubs, false, { tier, groupIdx, withinGroupIdx: 0 });
      }
      continue;
    }

    if (SAFE_PREFIX_TOKEN_RE.test(clause.text)) {
      const prefix = clause.text.slice(0, -1);
      if (HAS_ALNUM_RE.test(prefix) && !CJK_CHAR_RE.test(prefix)) {
        CJK_CHAR_RE.lastIndex = 0;
        const prefixTokens = countFtsTokensCapped(prefix, MAX_FTS_PHRASE_TOKENS + 1);
        if (prefixTokens <= MAX_FTS_PHRASE_TOKENS) {
          const prefixTerm = `${escapeFtsToken(prefix.toLowerCase())}*`;
          const groupIdx = nextOrGroupIdx++;
          const tier = classifyOrTermTier(prefixTerm, false, true);
          let cachedPrefixSubs: string[] | null = null;
          const getPrefixSubs = () => {
            if (cachedPrefixSubs === null) {
              cachedPrefixSubs = extractBoundedFtsSubTokens(prefix, maxTokens * 2);
            }
            return cachedPrefixSubs;
          };
          for (const col of allCols) {
            pushPhraseOrSubTokens(col, prefixTerm, false, getPrefixSubs, false, { tier, groupIdx, withinGroupIdx: 0 });
          }
          continue;
        }
      }
      CJK_CHAR_RE.lastIndex = 0;
    }

    const segments = splitMixedCjkLatinToken(clause.text);
    for (const seg of segments) {
      if (FULL_CJK_RE.test(seg)) {
        const segCharLen = [...seg].length;
        const exactNeedsDegrade =
          segCharLen > MAX_EXACT_CJK_PHRASE_CHARS || !exactCol.canFit(segCharLen);
        const needBroadened =
          segCharLen >= 4 &&
          ((exactNeedsDegrade && !exactCol.isFull()) ||
            !broadenedCol.isFull() ||
            !zeroHitCol.isFull() ||
            !orCol.isFull());
        const cachedBroadenedWords = needBroadened
          ? broadenCjkRun(seg, maxTokens * 2, { normalizeKey: normalizeFtsKey })
          : null;

        // Pass 1 (exact contiguous CJK phrase; degrade >64-char or over-budget runs to broadened terms)
        if (!exactCol.isFull()) {
          if (exactNeedsDegrade && cachedBroadenedWords) {
            for (const word of cachedBroadenedWords) {
              if (exactCol.isFull()) break;
              const formatted = formatCjkPhraseForFts(word);
              exactCol.push(formatted, false);
            }
          } else {
            const exactTerm = formatCjkPhraseForFts(seg);
            pushPhraseOrSubTokens(
              exactCol,
              exactTerm,
              false,
              () => [...seg].slice(0, maxTokens * 2),
              false,
            );
          }
        }

        // Pass 2 (broaden >=4-char unspaced CJK runs; keep <=3-char runs exact)
        if (!broadenedCol.isFull()) {
          if (segCharLen >= 4) {
            hasBroadenedExpansion = true;
            hasCjkBroadening = true;
            for (const word of cachedBroadenedWords!) {
              if (broadenedCol.isFull()) break;
              broadenedCol.push(formatCjkPhraseForFts(word), isSearchStopword(word));
            }
          } else {
            broadenedCol.push(formatCjkPhraseForFts(seg), isSearchStopword(seg));
          }
        }

        // Pass 2b (zero-hit broadening for 3-char CJK terms; >=4-char reuses cached broadened terms)
        // Pass 3 (OR merges broadened terms and multi-char segments from 3-char CJK splits; each CJK word gets a rising groupIdx for tail priority)
        if (segCharLen === 3) {
          hasThreeCharCjk = true;
          const threeWords = segmentCjkRun(seg, maxTokens * 2, {
            normalizeKey: normalizeFtsKey,
          });
          let addedMultiToOr = false;
          for (const word of threeWords) {
            const formatted = formatCjkPhraseForFts(word);
            const stop = isSearchStopword(word);
            const wordLen = [...word].length;
            if (!zeroHitCol.isFull()) {
              zeroHitCol.push(formatted, stop);
            }
            if (wordLen >= 2 && !orCol.isFull()) {
              orCol.push(formatted, stop, { groupIdx: nextOrGroupIdx++, withinGroupIdx: 0 });
              addedMultiToOr = true;
            }
          }
          if (!addedMultiToOr && !orCol.isFull()) {
            orCol.push(formatCjkPhraseForFts(seg), isSearchStopword(seg), {
              groupIdx: nextOrGroupIdx++,
              withinGroupIdx: 0,
            });
          }
        } else if (segCharLen >= 4 && cachedBroadenedWords) {
          hasCjkBroadening = true;
          for (const word of cachedBroadenedWords) {
            const formatted = formatCjkPhraseForFts(word);
            const stop = isSearchStopword(word);
            if (!zeroHitCol.isFull()) zeroHitCol.push(formatted, stop);
            if (!orCol.isFull()) {
              orCol.push(formatted, stop, { groupIdx: nextOrGroupIdx++, withinGroupIdx: 0 });
            }
          }
        } else {
          const formatted = formatCjkPhraseForFts(seg);
          const stop = isSearchStopword(seg);
          if (!zeroHitCol.isFull()) zeroHitCol.push(formatted, stop);
          if (!orCol.isFull()) {
            orCol.push(formatted, stop, { groupIdx: nextOrGroupIdx++, withinGroupIdx: 0 });
          }
        }
      } else {
        const segTokenCount = countFtsTokensCapped(seg, MAX_FTS_PHRASE_TOKENS + 1);
        if (segTokenCount > MAX_FTS_PHRASE_TOKENS) {
          // Cap pathological separator-joined non-CJK runs (e.g. `'a.'.repeat(5000)`, `'a,'.repeat(5000)`)
          // to bounded deduplicated sub-tokens instead of emitting a giant multi-thousand-token FTS5 phrase.
          const subTokens = extractBoundedFtsSubTokens(seg, maxTokens * 2);
          const segGroup = nextOrGroupIdx++;
          for (let partIdx = 0; partIdx < subTokens.length; partIdx += 1) {
            const part = subTokens[partIdx]!;
            const partTerm = formatCjkPhraseForFts(part);
            const stop = isSearchStopword(part);
            exactCol.push(partTerm, false);
            broadenedCol.push(partTerm, stop);
            zeroHitCol.push(partTerm, stop);
            orCol.push(partTerm, stop, { groupIdx: segGroup, withinGroupIdx: partIdx });
          }
        } else {
          const term = formatCjkPhraseForFts(seg);
          let cachedSegSubs: string[] | null = null;
          const getSegSubs = () => {
            if (cachedSegSubs === null) {
              cachedSegSubs = extractBoundedFtsSubTokens(seg, maxTokens * 2);
            }
            return cachedSegSubs;
          };
          const camelExact = buildCamelCaseExactClause(seg);
          if (camelExact && exactCol.canFit(countFtsTokens(camelExact.expr))) {
            exactCol.push(camelExact.expr, false);
          } else {
            pushPhraseOrSubTokens(exactCol, term, false, getSegSubs, false);
          }

          const isEntity = EXACT_ENTITY_TOKEN_RE.test(seg);
          const idParts = !isEntity ? splitQueryIdentifierParts(seg) : [];
          const segGroup = nextOrGroupIdx++;
          if (idParts.length >= 2) {
            hasBroadenedExpansion = true;
            for (let partIdx = 0; partIdx < idParts.length; partIdx += 1) {
              const part = idParts[partIdx]!;
              const partTerm = formatCjkPhraseForFts(part);
              if (!partTerm) continue;
              const stop = isSearchStopword(part);
              let cachedPartSubs: string[] | null = null;
              const getPartSubs = () => {
                if (cachedPartSubs === null) {
                  cachedPartSubs = extractBoundedFtsSubTokens(part, maxTokens * 2);
                }
                return cachedPartSubs;
              };
              pushPhraseOrSubTokens(broadenedCol, partTerm, stop, getPartSubs, true);
              pushPhraseOrSubTokens(zeroHitCol, partTerm, stop, getPartSubs, true);
              pushPhraseOrSubTokens(orCol, partTerm, stop, getPartSubs, true, {
                groupIdx: segGroup,
                withinGroupIdx: partIdx,
              });
            }
          } else {
            const stop = !isEntity && isSearchStopword(seg);
            pushPhraseOrSubTokens(broadenedCol, term, stop, getSegSubs, !isEntity);
            pushPhraseOrSubTokens(zeroHitCol, term, stop, getSegSubs, !isEntity);
            pushPhraseOrSubTokens(orCol, term, stop, getSegSubs, !isEntity, {
              tier: isEntity ? 4 : undefined,
              groupIdx: segGroup,
              withinGroupIdx: 0,
            });
          }
        }
      }
    }
  }

  const exactTerms = exactCol.resolveTerms(false);
  const broadenedTerms = broadenedCol.resolveTerms(true);
  const zeroHitTerms = zeroHitCol.resolveTerms(true);
  const orTerms = orCol.resolveOrTerms(opts.maxOrTokens ?? MAX_OR_SEARCH_TOKENS);

  const exactQuery =
    exactTerms.length > 0
      ? exactTerms.some((t) => t.startsWith('('))
        ? exactTerms.join(' AND ')
        : exactTerms.join(' ')
      : null;
  const rawBroadened =
    (hasBroadenedExpansion || broadenedTerms.length < exactTerms.length) && broadenedTerms.length > 0
      ? broadenedTerms.join(' ')
      : null;
  const broadenedQuery = rawBroadened && rawBroadened !== exactQuery ? rawBroadened : null;
  const rawZeroHit = hasThreeCharCjk && zeroHitTerms.length > 0 ? zeroHitTerms.join(' ') : null;
  const zeroHitBroadenedQuery =
    rawZeroHit && rawZeroHit !== exactQuery && rawZeroHit !== broadenedQuery ? rawZeroHit : null;

  // Avoid flooding OR results from splitting a single standalone Latin identifier
  // (e.g. `cache_collision_alpha_token` or `gateway-search-ro.ts` should match all parts
  // via `broadenedQuery` AND, not match every doc containing `"token"` or `"search"`).
  const allowOr = exactTerms.length >= 2 || hasCjkBroadening;
  const orQuery = allowOr && orTerms.length >= 2 ? orTerms.join(' OR ') : null;

  return {
    exactQuery,
    broadenedQuery,
    zeroHitBroadenedQuery,
    orQuery,
    entityIds,
  };
}

/**
 * Builds a safe SQLite FTS5 MATCH expression targeting CJK-spaced `unicode61` /
 * `porter unicode61` indexes (`*_fts_v2`).
 *
 * - Default (`operator: 'AND'`) emits Pass 1 exact contiguous CJK phrases
 *   (`状态机` -> `"状 态 机"`, `工单 字段` -> `"工 单" "字 段"`, `Build13状态机` -> `"build13" "状 态 机"`).
 * - `operator: 'OR'` emits the Pass 3 multi-term OR query (returns `''` when `< 2` distinct clauses exist).
 * - For layered multi-pass search (Pass 1 exact -> Pass 2 broadened -> Pass 3 OR), use `buildLexicalFtsQueryPlan`.
 * - Returns `null` for empty, NUL-containing, or pure-punctuation `AND` queries (LIKE fallback).
 */
export function buildLexicalFtsQuery(
  rawQuery: string,
  opts: LexicalFtsQueryOptions = {},
): string | null {
  const plan = buildLexicalFtsQueryPlan(rawQuery, opts);
  if (opts.operator === 'OR') {
    return plan.orQuery ?? '';
  }
  return plan.exactQuery;
}
