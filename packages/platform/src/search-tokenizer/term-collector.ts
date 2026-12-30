import { countFtsTokens, formatCjkPhraseForFts } from './fts-phrases.ts';
import { EXACT_ENTITY_TOKEN_RE } from './query-input.ts';
import { isSearchStopword } from './stopwords.ts';

/**
 * Max total internal SQLite FTS5 `unicode61` phrase tokens allowed across all terms in a single
 * FTS5 query pass (`exactQuery`, `broadenedQuery`, `zeroHitBroadenedQuery`, `orQuery`).
 * Prevents multi-phrase fan-out storms (e.g. 20+ distinct <=63-token phrases) while keeping
 * normal 1–32 token English, CJK, and mixed queries completely intact.
 */
export const MAX_FTS_TOTAL_PHRASE_TOKENS = 128;

/**
 * Max terms emitted in Pass-3 OR fallback (`orQuery`).
 * Tightened from 24–48 terms to 8 high-discriminative terms prioritized as:
 * explicit entity IDs > Latin/numeric/path identifiers > tail-biased multi-char CJK > single-char terms.
 */
export const MAX_OR_SEARCH_TOKENS = 8;

/** Bounded candidate pool scanned for Pass-3 OR selection so long queries still capture tail keywords safely. */
const MAX_OR_CANDIDATE_ENTRIES = 256;

const OR_ASCII_ALNUM_RE = /[a-z0-9]/i;
const OR_EDGE_PUNCT_RE = /^[^a-z0-9]+|[^a-z0-9]+$/gi;

/**
 * Classifies a formatted FTS5 OR term by discriminative priority:
 * - 4: Explicit Leaf entity ID (`I\d+`, `note\d+`, `inbox:\d+`)
 * - 3: Quoted phrase, prefix wildcard, or multi-char Latin/numeric/path identifier
 * - 2: Multi-char non-stopword CJK phrase (>=2 CJK chars)
 * - 1: Single-char CJK or single-char alnum term
 */
export function classifyOrTermTier(ftsTerm: string, isQuoted = false, isPrefix = false): number {
  const raw = ftsTerm.endsWith('*') ? ftsTerm.slice(0, -1) : ftsTerm;
  const unquoted =
    raw.length >= 2 && raw.startsWith('"') && raw.endsWith('"')
      ? raw.slice(1, -1).replaceAll('""', '"').trim()
      : raw.trim();
  const trimmedEntity = unquoted.replace(OR_EDGE_PUNCT_RE, '');
  if (trimmedEntity && EXACT_ENTITY_TOKEN_RE.test(trimmedEntity)) {
    return 4;
  }
  if (isQuoted || isPrefix) {
    return 3;
  }
  if (OR_ASCII_ALNUM_RE.test(unquoted)) {
    return unquoted.length >= 2 ? 3 : 1;
  }
  let cjkCount = 0;
  for (const ch of unquoted) {
    if (ch !== ' ') {
      cjkCount += 1;
      if (cjkCount >= 2) return 2;
    }
  }
  return 1;
}

interface CollectedTerm {
  fts: string;
  stopword: boolean;
  tier: number;
  groupIdx: number;
  withinGroupIdx: number;
  tokenCost: number;
}

function makeCollector(maxTokens: number, entryCap: number, enforceTotalTokenCap = true) {
  const entries: CollectedTerm[] = [];
  const seen = new Set<string>();
  let usedTokens = 0;
  const has = (term: string | null): boolean =>
    term !== null && seen.has(term.toLowerCase());
  const isFull = (): boolean =>
    entries.length >= entryCap || (enforceTotalTokenCap && usedTokens >= MAX_FTS_TOTAL_PHRASE_TOKENS);
  const canFit = (tokenCount: number): boolean =>
    entries.length < entryCap &&
    (!enforceTotalTokenCap || usedTokens + Math.max(1, tokenCount) <= MAX_FTS_TOTAL_PHRASE_TOKENS);
  const push = (
    term: string | null,
    stopword = false,
    meta?: { tier?: number; groupIdx?: number; withinGroupIdx?: number },
  ): boolean => {
    if (!term || entries.length >= entryCap) return false;
    const key = term.toLowerCase();
    if (seen.has(key)) return true;
    const cost = Math.max(1, countFtsTokens(term));
    if (enforceTotalTokenCap && usedTokens + cost > MAX_FTS_TOTAL_PHRASE_TOKENS) return false;
    seen.add(key);
    entries.push({
      fts: term,
      stopword,
      tier: meta?.tier ?? classifyOrTermTier(term),
      groupIdx: meta?.groupIdx ?? 0,
      withinGroupIdx: meta?.withinGroupIdx ?? 0,
      tokenCost: cost,
    });
    usedTokens += cost;
    return true;
  };
  const resolveTerms = (stripStopwords: boolean): string[] => {
    if (!stripStopwords) {
      return entries.slice(0, maxTokens).map((e) => e.fts);
    }
    const kept = entries.filter((e) => !e.stopword).slice(0, maxTokens);
    if (kept.length > 0) return kept.map((e) => e.fts);
    return entries.slice(0, maxTokens).map((e) => e.fts);
  };
  const resolveOrTerms = (orCap: number): string[] => {
    const nonStop = entries.filter((e) => !e.stopword);
    const pool = nonStop.length > 0 ? nonStop : entries;
    if (pool.length === 0) return [];
    const cap = Math.max(1, Math.min(maxTokens, orCap));
    if (pool.length <= cap) {
      const out: string[] = [];
      let tokens = 0;
      for (const e of pool) {
        if (tokens + e.tokenCost > MAX_FTS_TOTAL_PHRASE_TOKENS) continue;
        out.push(e.fts);
        tokens += e.tokenCost;
      }
      return out;
    }
    const ranked = pool
      .map((entry, origIdx) => ({ entry, origIdx }))
      .sort((a, b) => {
        if (b.entry.tier !== a.entry.tier) return b.entry.tier - a.entry.tier;
        if (b.entry.groupIdx !== a.entry.groupIdx) return b.entry.groupIdx - a.entry.groupIdx;
        if (a.entry.withinGroupIdx !== b.entry.withinGroupIdx) {
          return a.entry.withinGroupIdx - b.entry.withinGroupIdx;
        }
        return a.origIdx - b.origIdx;
      });
    const picked: Array<{ entry: CollectedTerm; origIdx: number }> = [];
    let tokens = 0;
    for (const item of ranked) {
      if (picked.length >= cap) break;
      if (tokens + item.entry.tokenCost > MAX_FTS_TOTAL_PHRASE_TOKENS) continue;
      picked.push(item);
      tokens += item.entry.tokenCost;
    }
    picked.sort((a, b) => a.origIdx - b.origIdx);
    return picked.map((p) => p.entry.fts);
  };
  return { has, isFull, canFit, push, resolveTerms, resolveOrTerms };
}

export function createTermCollectors(maxTokens: number) {
  const exactCol = makeCollector(maxTokens, maxTokens);
  const broadenedCol = makeCollector(maxTokens, maxTokens * 2);
  const zeroHitCol = makeCollector(maxTokens, maxTokens * 2);
  const orCol = makeCollector(maxTokens, Math.max(maxTokens * 2, MAX_OR_CANDIDATE_ENTRIES), false);
  return { exactCol, broadenedCol, zeroHitCol, orCol };
}

export function pushPhraseOrSubTokens(
  col: ReturnType<typeof makeCollector>,
  term: string | null,
  stopword: boolean,
  getSubTokens: () => readonly string[],
  applyStopwordToSubTokens: boolean,
  orMeta?: { tier?: number; groupIdx: number; withinGroupIdx?: number },
): void {
  if (!term || col.isFull()) return;
  if (col.has(term)) return;
  const termTokens = Math.max(1, countFtsTokens(term));
  if (termTokens <= 1 || col.canFit(termTokens)) {
    col.push(term, stopword, orMeta);
    return;
  }
  let subPos = orMeta?.withinGroupIdx ?? 0;
  for (const sub of getSubTokens()) {
    if (col.isFull()) break;
    const subTerm = formatCjkPhraseForFts(sub);
    if (!subTerm) continue;
    col.push(subTerm, applyStopwordToSubTokens && isSearchStopword(sub), {
      groupIdx: orMeta?.groupIdx ?? 0,
      withinGroupIdx: subPos,
    });
    subPos += 1;
  }
}
