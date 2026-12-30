/** Matches any single CJK ideograph / Kana / Hangul character. */
export const CJK_CHAR_RE = /([\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}])/gu;

/** Matches any Unicode letter or decimal number (indexable by SQLite unicode61). */
export const HAS_ALNUM_RE = /[\p{L}\p{N}]/u;

/** Matches camelCase / PascalCase word boundaries (e.g. `buildFtsQuery`, `HTMLParser`, `v2Ready`). */
const CAMEL_BOUNDARY_RE = /[a-z0-9][A-Z]|[A-Z]{2}[a-z]/;

/**
 * Inserts spaces around every CJK character so SQLite `unicode61` indexes each CJK
 * character as an individual token (enabling exact 1-2 char and N-char phrase matches
 * and detaching Latin words glued to CJK like `讨论raft算法`).
 */
export function spaceCjkChars(text: string): string {
  if (!text) return '';
  return text.replace(CJK_CHAR_RE, ' $1 ');
}

/**
 * Splits a single Latin/identifier token on camelCase, PascalCase, and separator boundaries.
 * Examples:
 * - `buildFtsQuery` -> `['build', 'Fts', 'Query']`
 * - `HTMLParser` -> `['HTML', 'Parser']`
 * - `gateway_search_ro` -> `['gateway', 'search', 'ro']`
 * - `v2` -> `['v2']`
 */
export function splitIdentifierParts(token: string): string[] {
  if (!token) return [];
  const camelSplit = token
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2');
  return camelSplit
    .split(/[\s_\-./:\\]+/)
    .map((p) => p.trim())
    .filter((p) => p.length > 0 && HAS_ALNUM_RE.test(p));
}

/**
 * Normalizes text for SQLite FTS5 `unicode61` / `porter unicode61` indexing:
 * 1. Spaces every CJK character so mixed bilingual text (`讨论raft算法`) splits cleanly.
 * 2. Preserves the primary token sequence intact (so quoted/`-F` phrase adjacency like
 *    `"RunnerCtxProxy world"` always matches) and appends split camelCase/PascalCase
 *    sub-tokens at the tail after a newline separator (so sub-terms like `"Ctx"` also match).
 *    Deduplication of split sub-tokens is per-token so subsequent camelCase identifiers
 *    keep their own sub-token sequence intact.
 * 3. Collapses whitespace cleanly.
 */
export function normalizeSearchIndexText(text: string): string {
  if (!text) return '';
  const spaced = spaceCjkChars(text);
  const rawTokens = spaced.split(/\s+/);
  const primary: string[] = [];
  const extraParts: string[] = [];

  for (let i = 0; i < rawTokens.length; i += 1) {
    const tok = rawTokens[i]!;
    if (!tok) continue;
    primary.push(tok);

    // Only extract sub-tokens for camelCase / PascalCase transitions.
    // Appending them at the tail (after `\n`) preserves exact phrase adjacency in `primary`.
    if (CAMEL_BOUNDARY_RE.test(tok)) {
      const parts = splitIdentifierParts(tok);
      if (parts.length > 1) {
        const tokLower = tok.toLowerCase();
        const seenInToken = new Set<string>();
        for (const part of parts) {
          const lower = part.toLowerCase();
          if (lower !== tokLower && !seenInToken.has(lower)) {
            seenInToken.add(lower);
            extraParts.push(part);
          }
        }
      }
    }
  }

  if (extraParts.length === 0) {
    return primary.join(' ');
  }
  return `${primary.join(' ')}\n${extraParts.join(' ')}`;
}
