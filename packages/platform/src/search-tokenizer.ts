/**
 * Unified lexical search tokenization, FTS5 query building, multi-token snippet extraction,
 * and Reciprocal Rank Fusion (RRF, k=60).
 *
 * Pure JS/TS with zero native or npm dependencies. Designed for SQLite FTS5
 * `content='', contentless_delete=1` tables using `porter unicode61` / `unicode61`.
 */

import {
  MAX_SEARCH_TOKENS,
  escapeFtsToken,
  normalizeSearchQuery,
} from './fts-query.ts';

/** Matches any single CJK ideograph / Kana / Hangul character. */
const CJK_CHAR_RE = /([\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}])/gu;

/** Matches a contiguous run of CJK characters. */
const CJK_RUN_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu;

/** Matches a string composed entirely of CJK characters. */
const FULL_CJK_RE = /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+$/u;

/** Cached V8/ICU C++ word segmenter for unspaced multi-word CJK runs (zero npm deps). */
const ZH_WORD_SEGMENTER = new Intl.Segmenter('zh', { granularity: 'word' });

/** Matches any Unicode letter or decimal number (indexable by SQLite unicode61). */
const HAS_ALNUM_RE = /[\p{L}\p{N}]/u;

/** Matches camelCase / PascalCase word boundaries (e.g. `buildFtsQuery`, `HTMLParser`, `v2Ready`). */
const CAMEL_BOUNDARY_RE = /[a-z0-9][A-Z]|[A-Z]{2}[a-z]/;

/** Matches safe prefix wildcard token like `sql*` or `raft_1*`. */
const SAFE_PREFIX_TOKEN_RE = /^[\p{L}\p{N}_-]+\*$/u;

/** Matches explicit Leaf entity IDs (`I\d+`, `note\d+`, `inbox:\d+`) with clean boundaries. */
const EXPLICIT_ISSUE_ID_RE = /(?<![A-Za-z0-9_])I(\d+)(?![A-Za-z0-9_])/gi;
const EXPLICIT_NOTE_ID_RE = /(?<![A-Za-z0-9_])note(\d+)(?![A-Za-z0-9_])/gi;
const EXPLICIT_INBOX_ID_RE = /(?<![A-Za-z0-9_])inbox:(\d+)(?![A-Za-z0-9_])/gi;
const EXACT_ENTITY_TOKEN_RE = /^(?:I\d+|note\d+|inbox:\d+)$/i;

/**
 * Compact, deterministic Chinese/English stopword list applied ONLY in broadened / OR passes.
 * Exact phrase queries (`Pass 1` / `fixed: true` / quoted phrases) NEVER drop stopwords.
 */
const SEARCH_STOPWORDS: ReadonlySet<string> = new Set([
  // Chinese multi-char interrogatives, demonstratives, and conversational fillers
  '为什么',
  '怎么',
  '怎样',
  '怎么样',
  '如何',
  '什么',
  '哪个',
  '哪些',
  '那个',
  '这个',
  '那些',
  '这些',
  '之前',
  '之后',
  '以前',
  '以后',
  '时候',
  '会变',
  '一下',
  '一些',
  '一个',
  '一样',
  '是不是',
  '有没有',
  '能不能',
  '可以吗',
  '我们',
  '你们',
  '他们',
  '它们',
  '这里',
  '那里',
  '哪里',
  // Chinese single-char particles, prepositions, pronouns, and generic suffixes
  '的',
  '了',
  '吗',
  '呢',
  '吧',
  '啊',
  '呀',
  '哦',
  '嗯',
  '么',
  '是',
  '在',
  '有',
  '和',
  '与',
  '或',
  '及',
  '就',
  '都',
  '也',
  '很',
  '把',
  '被',
  '让',
  '给',
  '到',
  '对',
  '于',
  '这',
  '那',
  '他',
  '她',
  '它',
  '我',
  '你',
  '您',
  '之',
  '其',
  '个',
  '只',
  '还',
  '又',
  '再',
  '但',
  '却',
  '而',
  '并',
  '且',
  '为',
  '以',
  '从',
  '向',
  '会',
  '要',
  '式',
  // English high-frequency function words
  'a',
  'an',
  'the',
  'and',
  'or',
  'but',
  'if',
  'in',
  'on',
  'at',
  'to',
  'for',
  'of',
  'with',
  'by',
  'from',
  'as',
  'is',
  'are',
  'was',
  'were',
  'be',
  'been',
  'being',
  'have',
  'has',
  'had',
  'do',
  'does',
  'did',
  'will',
  'would',
  'could',
  'should',
  'can',
  'may',
  'might',
  'this',
  'that',
  'these',
  'those',
  'it',
  'its',
  'we',
  'you',
  'they',
  'he',
  'she',
  'i',
  'my',
  'our',
  'your',
  'their',
  'what',
  'which',
  'who',
  'whom',
  'why',
  'how',
  'when',
  'where',
  'not',
  'no',
  'so',
  'than',
  'too',
  'very',
  'just',
  'about',
  'into',
  'over',
  'after',
  'before',
]);

/** Max codepoints in a single unquoted exact CJK phrase before falling back to broadened terms. */
const MAX_EXACT_CJK_PHRASE_CHARS = 64;

/**
 * Max internal SQLite FTS5 `unicode61` tokens allowed inside a single quoted FTS5 phrase.
 * Prevents pathological separator-joined / quoted / `--fixed` queries (e.g. `'a.'.repeat(5000)`)
 * from triggering O(phrase_tokens * doc_tokens) multi-second FTS5 position-list scans.
 */
export const MAX_FTS_PHRASE_TOKENS = 64;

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
function classifyOrTermTier(ftsTerm: string, isQuoted = false, isPrefix = false): number {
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

/** Max query length for exact-substring anchoring in `makeSnippet` (longer queries anchor via bounded terms). */
const MAX_SNIPPET_EXACT_QUERY_CHARS = 256;

/** Max document prefix scanned by `makeSnippet` to keep highlight extraction strictly bounded. */
const MAX_SNIPPET_SCAN_CHARS = 256 * 1024;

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

export interface DetectedEntityId {
  kind: 'issue' | 'note' | 'inbox';
  /** Canonical normalized ID (e.g. `'I42'`, `'note42'`, `'inbox:84586'`). */
  id: string;
  /** Numeric identifier (e.g. `42`, `145`, `84586`). */
  num: number;
}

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

export interface RrfCandidateList<T> {
  /** Logical source/scope name (e.g. 'issues', 'inbox', 'docs', 'memories', 'deliverables', 'messages'). */
  source: string;
  /** Weight multiplier for this ranked list (default: 1.0). */
  weight?: number;
  /** Items already sorted in descending relevance order (index 0 = rank 1). */
  items: readonly T[];
}

export interface RrfFuseOptions<T> {
  /** RRF smoothing constant k (default: 60). */
  k?: number;
  /** Unique deduplication key for each item across ranked lists. */
  getKey: (item: T) => string;
  /** Optional timestamp (ms) extractor used only as a subtle recency tie-breaker. */
  getTimestamp?: (item: T) => number;
  /** Optional max number of fused items to return. */
  limit?: number;
}

export interface RrfFusedItem<T> {
  item: T;
  score: number;
  sources: string[];
}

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
 * - `I42` -> `['I42']`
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
function buildCamelCaseExactClause(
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
function splitQueryIdentifierParts(token: string): string[] {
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

export function isSearchStopword(term: string): boolean {
  if (!term) return false;
  return SEARCH_STOPWORDS.has(term.trim().toLowerCase());
}

/**
 * Extracts explicit Leaf entity IDs (`I\d+`, `note\d+`, `inbox:\d+`) from a raw query
 * in deterministic left-to-right appearance order (deduplicated).
 */
export function extractExplicitEntityIds(rawQuery: string): DetectedEntityId[] {
  const bounded = normalizeSearchQuery(rawQuery);
  if (!bounded) return [];
  const found: Array<{ index: number; item: DetectedEntityId }> = [];
  const seen = new Set<string>();

  const scan = (
    re: RegExp,
    kind: DetectedEntityId['kind'],
    formatId: (digits: string) => string,
  ) => {
    re.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = re.exec(bounded)) !== null) {
      const digits = match[1]!;
      const num = Number.parseInt(digits, 10);
      if (!Number.isSafeInteger(num) || num <= 0) continue;
      const id = formatId(digits);
      const key = `${kind}:${id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      found.push({ index: match.index, item: { kind, id, num } });
    }
  };

  scan(EXPLICIT_ISSUE_ID_RE, 'issue', (d) => `I${d}`);
  scan(EXPLICIT_NOTE_ID_RE, 'note', (d) => `note${d}`);
  scan(EXPLICIT_INBOX_ID_RE, 'inbox', (d) => `inbox:${d}`);
  found.sort((a, b) => a.index - b.index);
  return found.map((entry) => entry.item);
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

/**
 * Splits a single unquoted search token into ordered CJK and non-CJK segments.
 * Example: `"讨论raft算法"` -> `["讨论", "raft", "算法"]`.
 */
function splitMixedCjkLatinToken(token: string): string[] {
  const segments: string[] = [];
  let lastIndex = 0;
  CJK_RUN_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = CJK_RUN_RE.exec(token)) !== null) {
    if (match.index > lastIndex) {
      const latin = token.slice(lastIndex, match.index).trim();
      if (latin && HAS_ALNUM_RE.test(latin)) segments.push(latin);
    }
    segments.push(match[0]);
    lastIndex = match.index + match[0].length;
  }
  if (lastIndex < token.length) {
    const tail = token.slice(lastIndex).trim();
    if (tail && HAS_ALNUM_RE.test(tail)) segments.push(tail);
  }
  return segments;
}

/**
 * Parses a raw user query into quoted phrases and unquoted terms.
 */
function parseQueryClauses(raw: string): Array<{ text: string; quoted: boolean }> {
  const clauses: Array<{ text: string; quoted: boolean }> = [];
  let i = 0;
  const n = raw.length;
  while (i < n) {
    while (i < n && /\s/.test(raw[i]!)) i += 1;
    if (i >= n) break;
    if (raw[i] === '"') {
      i += 1;
      const start = i;
      while (i < n && raw[i] !== '"') i += 1;
      const phrase = raw.slice(start, i).trim();
      if (i < n && raw[i] === '"') i += 1;
      if (phrase) clauses.push({ text: phrase, quoted: true });
    } else {
      const start = i;
      while (i < n && !/\s/.test(raw[i]!) && raw[i] !== '"') i += 1;
      const word = raw.slice(start, i).trim();
      if (word) clauses.push({ text: word, quoted: false });
    }
  }
  return clauses;
}

export interface SegmentCjkRunOptions {
  /** Optional set of already-accepted normalized keys (never mutated) so duplicates do not consume budget. */
  seenKeys?: ReadonlySet<string>;
  /** Optional normalizer mapping a segmented word to its deduplication key (returns `null` to skip). */
  normalizeKey?: (word: string) => string | null;
}

function createWordAcceptor(opts?: SegmentCjkRunOptions): (word: string) => boolean {
  const externalSeen = opts?.seenKeys;
  const normalizeKey = opts?.normalizeKey;
  const localSeen = new Set<string>();
  return (word: string): boolean => {
    const key = normalizeKey ? normalizeKey(word) : word.toLowerCase();
    if (!key || externalSeen?.has(key) || localSeen.has(key)) return false;
    localSeen.add(key);
    return true;
  };
}

/**
 * Segments an unspaced multi-word (>2 char) CJK run via V8/ICU `Intl.Segmenter('zh')`.
 * Preserves 1-2 char CJK terms intact as a single exact phrase (e.g. `"路由"` -> `["路由"]`),
 * deduplicates repeated words so only unseen terms consume `remainingBudget`, and short-circuits
 * as soon as `remainingBudget` reaches `0` (with an O(budget) scan cap against adversarial repetition).
 */
export function segmentCjkRun(
  run: string,
  remainingBudget: number = Number.POSITIVE_INFINITY,
  opts?: SegmentCjkRunOptions,
): string[] {
  let remaining = Number.isFinite(remainingBudget) ? Math.floor(remainingBudget) : Number.POSITIVE_INFINITY;
  if (remaining <= 0) return [];
  const acceptWord = createWordAcceptor(opts);
  if (run.length <= 4 && [...run].length <= 2) {
    return acceptWord(run) ? [run] : [];
  }
  const words: string[] = [];
  let scanned = 0;
  const maxScanned = Number.isFinite(remaining) ? Math.max(remaining * 8, 64) : Number.POSITIVE_INFINITY;
  for (const part of ZH_WORD_SEGMENTER.segment(run)) {
    const text = part.segment.trim();
    if (!text) continue;
    if (part.isWordLike !== false || HAS_ALNUM_RE.test(text)) {
      scanned += 1;
      if (acceptWord(text)) {
        words.push(text);
        remaining -= 1;
        if (remaining <= 0) break;
      }
      if (scanned >= maxScanned) break;
    }
  }
  return words.length > 0 ? words : scanned > 0 ? [] : (acceptWord(run) ? [run] : []);
}

export function countFtsTokens(text: string): number {
  return countFtsTokensCapped(text, Number.POSITIVE_INFINITY);
}

function countFtsTokensCapped(text: string, cap: number): number {
  FTS_TOKEN_RE.lastIndex = 0;
  let count = 0;
  while (FTS_TOKEN_RE.exec(text) !== null) {
    count += 1;
    if (count >= cap) return count;
  }
  return count;
}

function exceedsFtsPhraseTokenLimit(text: string, limit = MAX_FTS_PHRASE_TOKENS): boolean {
  return countFtsTokensCapped(text, limit + 1) > limit;
}

function extractBoundedFtsSubTokens(text: string, maxUnique: number): string[] {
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

function formatCjkPhraseForFtsWithInfo(
  segment: string,
  maxPhraseTokens = MAX_FTS_PHRASE_TOKENS,
): { phrase: string | null; truncated: boolean } {
  const spaced = spaceCjkChars(segment).replace(/\s+/g, ' ').trim().toLowerCase();
  if (!spaced || !HAS_ALNUM_RE.test(spaced)) return { phrase: null, truncated: false };
  const bounded = truncateSpacedPhraseByFtsTokensWithInfo(spaced, maxPhraseTokens);
  return { phrase: escapeFtsToken(bounded.text), truncated: bounded.truncated };
}

function formatCjkPhraseForFts(segment: string, maxPhraseTokens = MAX_FTS_PHRASE_TOKENS): string | null {
  return formatCjkPhraseForFtsWithInfo(segment, maxPhraseTokens).phrase;
}

/**
 * Detects an isolated `1-char + 2-char + 1-char` cross-boundary phantom sandwich
 * produced by ICU `Intl.Segmenter('zh')` (e.g. `工单字段` -> `["工", "单字", "段"]`,
 * `工单字段配置` -> `["工", "单字", "段", "配置"]`), without false-triggering on
 * longer natural sentences whose middle 1-char suffixes attach to adjacent words.
 */
function hasIsolatedOneCharSandwich(segments: readonly string[]): boolean {
  const lens = segments.map((s) => [...s].length);
  for (let i = 1; i + 1 < lens.length; i += 1) {
    if (lens[i]! < 2 || lens[i - 1]! !== 1 || lens[i + 1]! !== 1) continue;
    if (lens.length === 3) return true;
    if (i === 1 && (i + 2 >= lens.length || lens[i + 2]! >= 2)) return true;
    if (i === lens.length - 2 && (i - 2 < 0 || lens[i - 2]! >= 2)) return true;
  }
  return false;
}

/**
 * Broadens an unspaced `>= 4`-char CJK compound run for Pass 2 recall:
 * - If ICU `Intl.Segmenter('zh')` yields an isolated `1-2-1` cross-boundary phantom
 *   sandwich (e.g. `工单字段` -> `["工", "单字", "段"]`), falls back to non-crossing
 *   2-char pairs (`["工单", "字段"]`) without emitting false cross-boundary `"单字"`.
 * - Otherwise preserves all multi-char ICU segments AND retains single-char content
 *   words: a single 1-char segment is kept intact (`冷` in `冷启动盲审`, `双` in
 *   `双时态覆写`, `蠢` in `为什么热复用会变蠢`), 2 adjacent 1-char segments pair up
 *   (`盲审`, `覆写`, `语义`), and 3+ adjacent 1-char segments emit adjacent 2-grams
 *   (`热复用` -> `["热复", "复用"]`, odd runs keep the final overlapping pair).
 * - Runs of `< 4` chars are returned intact (3-char terms only broaden on 0 Pass-1 hits).
 */
export function broadenCjkRun(
  run: string,
  remainingBudget: number = Number.POSITIVE_INFINITY,
  opts?: SegmentCjkRunOptions,
): string[] {
  let remaining = Number.isFinite(remainingBudget) ? Math.floor(remainingBudget) : Number.POSITIVE_INFINITY;
  if (remaining <= 0) return [];

  const acceptWord = createWordAcceptor(opts);
  const collectUnique = (candidates: readonly string[]): string[] => {
    const out: string[] = [];
    for (const word of candidates) {
      if (remaining <= 0) break;
      if (acceptWord(word)) {
        out.push(word);
        remaining -= 1;
      }
    }
    return out;
  };

  const chars = [...run];
  if (chars.length < 4) {
    return acceptWord(run) ? [run] : [];
  }

  const rawSegments: string[] = [];
  let scanned = 0;
  const maxScanned = Number.isFinite(remaining) ? Math.max(remaining * 8, 64) : Number.POSITIVE_INFINITY;
  for (const part of ZH_WORD_SEGMENTER.segment(run)) {
    const text = part.segment.trim();
    if (!text) continue;
    if (part.isWordLike !== false || HAS_ALNUM_RE.test(text)) {
      rawSegments.push(text);
      scanned += 1;
      if (scanned >= maxScanned) break;
    }
  }

  const multiChar = rawSegments.filter((s) => [...s].length >= 2);
  const sandwich = hasIsolatedOneCharSandwich(rawSegments);
  if (!sandwich && multiChar.length >= 1) {
    const grouped: string[] = [];
    let pendingSingle = '';
    const flushPending = () => {
      if (!pendingSingle) return;
      const pendingChars = [...pendingSingle];
      if (pendingChars.length <= 2) {
        grouped.push(pendingSingle);
      } else {
        for (let i = 0; i + 1 < pendingChars.length; i += 2) {
          grouped.push(`${pendingChars[i]!}${pendingChars[i + 1]!}`);
        }
        if (pendingChars.length % 2 === 1) {
          grouped.push(`${pendingChars[pendingChars.length - 2]!}${pendingChars[pendingChars.length - 1]!}`);
        }
      }
      pendingSingle = '';
    };
    for (const seg of rawSegments) {
      if ([...seg].length === 1) {
        pendingSingle += seg;
      } else {
        flushPending();
        grouped.push(seg);
      }
    }
    flushPending();
    if (grouped.length >= 2) {
      return collectUnique(grouped);
    }
  }

  const pairCandidates: string[] = [];
  const pairLimit = Number.isFinite(remaining) ? Math.min(chars.length, Math.max(remaining * 8, 64) * 2) : chars.length;
  for (let i = 0; i + 1 < pairLimit; i += 2) {
    pairCandidates.push(`${chars[i]!}${chars[i + 1]!}`);
  }
  if (pairLimit >= 3 && pairLimit % 2 === 1) {
    pairCandidates.push(`${chars[pairLimit - 2]!}${chars[pairLimit - 1]!}`);
  }
  return collectUnique(pairCandidates);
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

  interface CollectedTerm {
    fts: string;
    stopword: boolean;
    tier: number;
    groupIdx: number;
    withinGroupIdx: number;
    tokenCost: number;
  }

  const makeCollector = (entryCap: number, enforceTotalTokenCap = true) => {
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
    return { entries, seen, has, isFull, canFit, push, resolveTerms, resolveOrTerms };
  };

  const exactCol = makeCollector(maxTokens, true);
  const broadenedCol = makeCollector(maxTokens * 2, true);
  const zeroHitCol = makeCollector(maxTokens * 2, true);
  const orCol = makeCollector(Math.max(maxTokens * 2, MAX_OR_CANDIDATE_ENTRIES), false);
  const allCols = [exactCol, broadenedCol, zeroHitCol, orCol] as const;
  let hasBroadenedExpansion = false;
  let hasCjkBroadening = false;
  let hasThreeCharCjk = false;
  let nextOrGroupIdx = 0;

  const normalizeFtsKey = (w: string): string | null => formatCjkPhraseForFts(w)?.toLowerCase() ?? null;

  const pushPhraseOrSubTokens = (
    col: ReturnType<typeof makeCollector>,
    term: string | null,
    stopword: boolean,
    getSubTokens: () => readonly string[],
    applyStopwordToSubTokens: boolean,
    orMeta?: { tier?: number; groupIdx: number; withinGroupIdx?: number },
  ) => {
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
  };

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

/**
 * Pure Reciprocal Rank Fusion (RRF, default k = 60).
 * Combines multiple pre-ranked candidate lists (e.g. across DB scopes, streaming `rg`,
 * and future Phase-2 vector KNN) without sequential bucket starvation.
 */
export function fuseRankedLists<T>(
  lists: readonly RrfCandidateList<T>[],
  opts: RrfFuseOptions<T>,
): RrfFusedItem<T>[] {
  const k = opts.k ?? 60;
  const byKey = new Map<
    string,
    { item: T; score: number; sources: string[]; ts: number; order: number }
  >();
  let orderCounter = 0;

  for (const list of lists) {
    const weight = list.weight ?? 1.0;
    if (weight <= 0 || list.items.length === 0) continue;
    for (let rank = 0; rank < list.items.length; rank += 1) {
      const item = list.items[rank]!;
      const key = opts.getKey(item);
      const contrib = weight / (k + rank + 1);
      const existing = byKey.get(key);
      if (existing) {
        existing.score += contrib;
        if (!existing.sources.includes(list.source)) {
          existing.sources.push(list.source);
        }
      } else {
        byKey.set(key, {
          item,
          score: contrib,
          sources: [list.source],
          ts: opts.getTimestamp ? opts.getTimestamp(item) : 0,
          order: orderCounter,
        });
        orderCounter += 1;
      }
    }
  }

  const fused = [...byKey.values()];
  fused.sort((a, b) => {
    const scoreDiff = b.score - a.score;
    if (Math.abs(scoreDiff) > 1e-12) return scoreDiff;
    if (b.ts !== a.ts) return b.ts - a.ts;
    return a.order - b.order;
  });

  const sliced = opts.limit !== undefined ? fused.slice(0, Math.max(0, opts.limit)) : fused;
  return sliced.map((entry) => ({
    item: entry.item,
    score: entry.score,
    sources: entry.sources,
  }));
}
