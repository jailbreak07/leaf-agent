import { FULL_CJK_RE, broadenCjkRun, splitMixedCjkLatinToken } from './cjk.ts';
import { MAX_FTS_PHRASE_TOKENS, exceedsFtsPhraseTokenLimit, extractBoundedFtsSubTokens } from './fts-phrases.ts';
import { MAX_SEARCH_TOKENS, normalizeSearchQuery, parseQueryClauses } from './query-input.ts';

/** Max query length for exact-substring anchoring in `makeSnippet` (longer queries anchor via bounded terms). */
const MAX_SNIPPET_EXACT_QUERY_CHARS = 256;

/** Max document prefix scanned by `makeSnippet` to keep highlight extraction strictly bounded. */
const MAX_SNIPPET_SCAN_CHARS = 256 * 1024;

/**
 * Extracts readable highlight/snippet anchor tokens from a raw query
 * (preserving quoted phrases, splitting mixed CJK+Latin terms, keeping 1-3 char CJK terms
 * intact, and broadening >=4-char unspaced CJK compounds without cross-boundary phantoms).
 */
export function extractSnippetTerms(query: string, maxTokens = MAX_SEARCH_TOKENS): string[] {
  const trimmed = normalizeSearchQuery(query);
  if (!trimmed) return [];
  const cap = Math.max(1, maxTokens);
  const clauses = parseQueryClauses(trimmed);
  const terms: string[] = [];
  const seen = new Set<string>();

  const pushTerm = (t: string) => {
    if (terms.length >= cap) return;
    const clean = t.replace(/\*+$/, '').trim();
    if (!clean) return;
    const key = clean.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    terms.push(clean);
  };

  for (const clause of clauses) {
    if (terms.length >= cap) break;
    if (clause.quoted) {
      if (
        clause.text.length > MAX_SNIPPET_EXACT_QUERY_CHARS ||
        exceedsFtsPhraseTokenLimit(clause.text, MAX_FTS_PHRASE_TOKENS)
      ) {
        for (const part of extractBoundedFtsSubTokens(clause.text, cap - terms.length)) {
          if (terms.length >= cap) break;
          pushTerm(part);
        }
      } else {
        pushTerm(clause.text);
      }
    } else {
      const segs = splitMixedCjkLatinToken(clause.text);
      if (segs.length > 0) {
        for (const s of segs) {
          if (terms.length >= cap) break;
          if (FULL_CJK_RE.test(s)) {
            const expanded =
              [...s].length >= 4
                ? broadenCjkRun(s, cap - terms.length, {
                    seenKeys: seen,
                    normalizeKey: (w) => w.replace(/\*+$/, '').trim().toLowerCase() || null,
                  })
                : [s];
            for (const word of expanded) {
              if (terms.length >= cap) break;
              pushTerm(word);
            }
          } else if (exceedsFtsPhraseTokenLimit(s, MAX_FTS_PHRASE_TOKENS)) {
            for (const part of extractBoundedFtsSubTokens(s, cap - terms.length)) {
              if (terms.length >= cap) break;
              pushTerm(part);
            }
          } else {
            pushTerm(s);
          }
        }
      } else {
        pushTerm(clause.text);
      }
    }
  }

  return terms;
}

let lastSnippetQuery = '';
let lastSnippetMultiLower: string[] = [];
let lastSnippetSingleLower: string[] = [];

function getLowerSnippetTerms(trimmedQuery: string): { multi: readonly string[]; single: readonly string[] } {
  if (trimmedQuery === lastSnippetQuery) {
    return { multi: lastSnippetMultiLower, single: lastSnippetSingleLower };
  }
  const terms = extractSnippetTerms(trimmedQuery);
  const multi: string[] = [];
  const single: string[] = [];
  for (const term of terms) {
    const low = term.toLowerCase();
    if ([...term].length >= 2) multi.push(low);
    else single.push(low);
  }
  lastSnippetQuery = trimmedQuery;
  lastSnippetMultiLower = multi;
  lastSnippetSingleLower = single;
  return { multi, single };
}

/**
 * Multi-token aware snippet extractor:
 * Anchors around the exact query if present, otherwise around the earliest matched
 * multi-character query token (falling back to single-character tokens), or the text prefix.
 */
export function makeSnippet(text: string, query: string, maxLen = 160): string {
  if (!text) return '';
  const trimmedQuery = normalizeSearchQuery(query);
  if (!trimmedQuery) {
    return text.length <= maxLen ? text : `${text.slice(0, maxLen)}…`;
  }

  const fullLower = trimmedQuery.toLowerCase();
  const caseInvariant = fullLower === trimmedQuery.toUpperCase();
  const findBestInSlice = (slice: string): number => {
    const haystack = caseInvariant ? slice : slice.toLowerCase();
    let idx = fullLower.length <= MAX_SNIPPET_EXACT_QUERY_CHARS ? haystack.indexOf(fullLower) : -1;
    if (idx !== -1) return idx;
    const { multi, single } = getLowerSnippetTerms(trimmedQuery);
    const findEarliest = (list: readonly string[]): number => {
      let earliest = -1;
      for (const term of list) {
        const hit = haystack.indexOf(term);
        if (hit !== -1 && (earliest === -1 || hit < earliest)) earliest = hit;
      }
      return earliest;
    };
    idx = findEarliest(multi);
    if (idx === -1) idx = findEarliest(single);
    return idx;
  };

  let bestIdx = findBestInSlice(
    text.length > MAX_SNIPPET_SCAN_CHARS ? text.slice(0, MAX_SNIPPET_SCAN_CHARS) : text,
  );
  if (bestIdx === -1 && text.length > MAX_SNIPPET_SCAN_CHARS) {
    const tailStart = text.length - MAX_SNIPPET_SCAN_CHARS;
    const tailIdx = findBestInSlice(text.slice(tailStart));
    if (tailIdx !== -1) {
      bestIdx = tailStart + tailIdx;
    }
  }

  if (bestIdx === -1) {
    return text.length <= maxLen ? text : `${text.slice(0, maxLen)}…`;
  }

  const lead = Math.min(40, Math.floor(maxLen / 4));
  const start = Math.max(0, bestIdx - lead);
  const end = Math.min(text.length, start + maxLen);
  const prefix = start > 0 ? '…' : '';
  const suffix = end < text.length ? '…' : '';
  return `${prefix}${text.slice(start, end)}${suffix}`;
}
