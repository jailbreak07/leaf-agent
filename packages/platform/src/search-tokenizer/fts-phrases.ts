import { HAS_ALNUM_RE, spaceCjkChars, splitIdentifierParts } from './index-text.ts';
import { EXACT_ENTITY_TOKEN_RE } from './query-input.ts';

/**
 * Max internal SQLite FTS5 `unicode61` tokens allowed inside a single quoted FTS5 phrase.
 * Prevents pathological separator-joined / quoted / `--fixed` queries (e.g. `'a.'.repeat(5000)`)
 * from triggering O(phrase_tokens * doc_tokens) multi-second FTS5 position-list scans.
 */
export const MAX_FTS_PHRASE_TOKENS = 64;

/**
 * Strict upper-bound matcher for SQLite `unicode61` tokens across all Unicode codepoints:
 * - All ASCII non-alphanumerics, Unicode `\p{Z}` spaces, and verified Unicode 6.1 punctuation/symbol
 *   separator blocks (Latin-1 punct/×/÷, General Punctuation, Arrows & Math Operators, Box Drawing,
 *   CJK Symbols & Punctuation, CJK Compatibility Forms, and Full-width punctuation) are guaranteed
 *   SQLite `unicode61` separators (0 tokens, preventing ~2× inflation on CJK/smart-quoted prose).
 * - All `[\p{L}\p{N}]` codepoints EXCEPT the 21 Unicode 8.0+ `Mc`->`Lo` recategorized vowel/sign
 *   codepoints (`U+19B0..U+19C0`, `U+19C8..U+19C9`, `U+1CF2..U+1CF3`) are guaranteed SQLite
 *   `unicode61` non-separators (contiguous runs merge into 1 token; matches before the fallback branch
 *   so `\p{L}`/`\p{N}` characters inside Latin-1 / CJK punctuation blocks such as `µ`, `²`, `々`, `〇`
 *   still count as tokens).
 * - Every remaining non-ASCII codepoint (unassigned `Cn`, post-Unicode-6.1 `S*`/`P*`/emoji,
 *   combining marks `\p{M}`, Private Use `\p{Co}`, and the 21 recategorized splitters) is counted
 *   individually (1 token each), mathematically guaranteeing `countFtsTokens(s) >= actual` for
 *   every possible Unicode string without catastrophic backtracking.
 */
const FTS_TOKEN_RE =
  /(?:(?![\u19B0-\u19C0\u19C8\u19C9\u1CF2\u1CF3])[\p{L}\p{N}])+|[^\x00-\x7F\p{Z}\u00A1-\u00BF\u00D7\u00F7\u2010-\u205E\u2190-\u22FF\u2500-\u257F\u3001-\u303F\uFE30-\uFE4F\uFF01-\uFF0F\uFF1A-\uFF20\uFF3B-\uFF40\uFF5B-\uFF65]/gu;

export function countFtsTokens(text: string): number {
  return countFtsTokensCapped(text, Number.POSITIVE_INFINITY);
}

export function countFtsTokensCapped(text: string, cap: number): number {
  FTS_TOKEN_RE.lastIndex = 0;
  let count = 0;
  while (FTS_TOKEN_RE.exec(text) !== null) {
    count += 1;
    if (count >= cap) return count;
  }
  return count;
}

export function exceedsFtsPhraseTokenLimit(text: string, limit = MAX_FTS_PHRASE_TOKENS): boolean {
  return countFtsTokensCapped(text, limit + 1) > limit;
}

export function extractBoundedFtsSubTokens(text: string, maxUnique: number): string[] {
  const cap = Math.max(1, Math.floor(maxUnique));
  const out: string[] = [];
  const seen = new Set<string>();
  const maxScanned = Math.max(cap * 8, 64);
  let scanned = 0;
  FTS_TOKEN_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = FTS_TOKEN_RE.exec(text)) !== null) {
    scanned += 1;
    const tok = match[0];
    if (HAS_ALNUM_RE.test(tok)) {
      const key = tok.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        out.push(tok);
        if (out.length >= cap) break;
      }
    }
    if (scanned >= maxScanned) break;
  }
  return out;
}

function truncateSpacedPhraseByFtsTokensWithInfo(
  spaced: string,
  maxTokens = MAX_FTS_PHRASE_TOKENS,
): { text: string; truncated: boolean } {
  FTS_TOKEN_RE.lastIndex = 0;
  let count = 0;
  let cutoffEnd = -1;
  let match: RegExpExecArray | null;
  while ((match = FTS_TOKEN_RE.exec(spaced)) !== null) {
    count += 1;
    if (count === maxTokens) {
      cutoffEnd = match.index + match[0].length;
    } else if (count > maxTokens) {
      return { text: spaced.slice(0, cutoffEnd).trim(), truncated: true };
    }
  }
  return { text: spaced, truncated: false };
}

export function escapeFtsToken(token: string): string {
  return `"${token.replaceAll('"', '""')}"`;
}

export function formatCjkPhraseForFtsWithInfo(
  segment: string,
  maxPhraseTokens = MAX_FTS_PHRASE_TOKENS,
): { phrase: string | null; truncated: boolean } {
  const spaced = spaceCjkChars(segment).replace(/\s+/g, ' ').trim().toLowerCase();
  if (!spaced || !HAS_ALNUM_RE.test(spaced)) return { phrase: null, truncated: false };
  const bounded = truncateSpacedPhraseByFtsTokensWithInfo(spaced, maxPhraseTokens);
  return { phrase: escapeFtsToken(bounded.text), truncated: bounded.truncated };
}

export function formatCjkPhraseForFts(segment: string, maxPhraseTokens = MAX_FTS_PHRASE_TOKENS): string | null {
  return formatCjkPhraseForFtsWithInfo(segment, maxPhraseTokens).phrase;
}

/** Matches explicit separator characters in snake_case / kebab-case / dotted identifiers. */
const IDENTIFIER_SEP_RE = /[_\-./:\\]/;

/** Matches a pure alphanumeric camelCase/PascalCase token (no separators or punctuation). */
const PURE_ASCII_ALNUM_IDENT_RE = /^[A-Za-z0-9]+$/;

/**
 * For a pure camelCase/PascalCase identifier (e.g. `ownerExposedAt`), builds an exact-adjacency
 * FTS5 OR group `("ownerexposedat" OR "owner exposed at")` so Pass-1 exact queries hit both
 * camelCase (`ownerExposedAt`) and separator-split snake_case/kebab-case (`owner_exposed_at`,
 * `owner-exposed-at`) at full 1.0x weight without altering the SQLite FTS5 tokenizer.
 */
export function buildCamelCaseExactClause(
  token: string,
  maxPhraseTokens = MAX_FTS_PHRASE_TOKENS,
): { expr: string; tokenCount: number } | null {
  if (!token || !PURE_ASCII_ALNUM_IDENT_RE.test(token)) return null;
  const parts = splitQueryIdentifierParts(token);
  if (parts.length < 2) return null;
  const fullPhrase = formatCjkPhraseForFts(token, maxPhraseTokens);
  const splitPhrase = formatCjkPhraseForFts(parts.join(' '), maxPhraseTokens);
  if (!fullPhrase || !splitPhrase || fullPhrase === splitPhrase) return null;
  const tokenCount = 1 + parts.length;
  if (tokenCount > maxPhraseTokens) return null;
  return {
    expr: `(${fullPhrase} OR ${splitPhrase})`,
    tokenCount,
  };
}

/**
 * Splits a Latin/code identifier for query-side broadened / OR expansion ONLY when
 * the split is meaningful:
 * - Contains an explicit separator (`snake_case`, `kebab-case`, file paths/names), OR
 * - Has a camelCase/PascalCase `[a-z0-9][A-Z]` boundary with `>= 2` parts of length `>= 2`
 *   (e.g. `searchIndexWriter` -> `['search', 'Index', 'Writer']`, `FrozenHead` -> `['Frozen', 'Head']`), OR
 * - Has an acronym+word `[A-Z]{3,}[A-Z][a-z]` boundary where the acronym part is `>= 3` chars
 *   (e.g. `HTMLParser` -> `['HTML', 'Parser']`, while keeping `SQLite` intact instead of `SQ`+`Lite`).
 */
export function splitQueryIdentifierParts(token: string): string[] {
  if (!token || EXACT_ENTITY_TOKEN_RE.test(token)) return [];
  const hasSep = IDENTIFIER_SEP_RE.test(token);
  const hasLowerUpper = /[a-z0-9][A-Z]/.test(token);
  const hasLongAcronymSplit = /[A-Z]{3,}[A-Z][a-z]/.test(token);
  if (!hasSep && !hasLowerUpper && !hasLongAcronymSplit) return [];
  const parts = splitIdentifierParts(token);
  if (parts.length < 2) return [];
  if (!hasSep) {
    const multiCharCount = parts.filter((p) => p.length >= 2).length;
    if (multiCharCount < 2) return [];
  }
  return parts;
}
