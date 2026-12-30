import { HAS_ALNUM_RE } from './index-text.ts';

/** Matches a contiguous run of CJK characters. */
const CJK_RUN_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu;

/** Matches a string composed entirely of CJK characters. */
export const FULL_CJK_RE = /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+$/u;

/** Cached V8/ICU C++ word segmenter for unspaced multi-word CJK runs (zero npm deps). */
const ZH_WORD_SEGMENTER = new Intl.Segmenter('zh', { granularity: 'word' });

/**
 * Splits a single unquoted search token into ordered CJK and non-CJK segments.
 * Example: `"讨论raft算法"` -> `["讨论", "raft", "算法"]`.
 */
export function splitMixedCjkLatinToken(token: string): string[] {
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
