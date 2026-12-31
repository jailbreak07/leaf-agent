// Deterministic, zero-dependency, character-class-aware BPE token estimator.
// Uses integer fixed-point weights (hundredths of a token per Unicode codepoint)
// so estimates are O(N), locale-independent, and wall-clock-free.

const WEIGHT_ASCII_WHITESPACE = 16; // 0.16 tok/char
const WEIGHT_ASCII_ALNUM = 25; // 0.25 tok/char (~4 chars/tok for English/identifiers)
const WEIGHT_ASCII_TRANSITION = 12; // +0.12 tok on digit<->alpha or lower->upper boundaries
const WEIGHT_ASCII_PUNCT = 50; // 0.50 tok/char (JSON/code punctuation & operators)
const WEIGHT_CJK = 68; // 0.68 tok/cp (CJK ideographs, Kana, Hangul, CJK punct/fullwidth)
const WEIGHT_OTHER_NON_ASCII = 60; // 0.60 tok/cp (Latin ext, Cyrillic, Greek, Arabic, BMP symbols)
const WEIGHT_ASTRAL = 150; // 1.50 tok/cp (astral emoji & supplementary symbols)

const CLASS_OTHER = 0;
const CLASS_LOWER = 1;
const CLASS_UPPER = 2;
const CLASS_DIGIT = 3;

function isCjkCodePoint(cp: number): boolean {
  return (
    (cp >= 0x1100 && cp <= 0x11ff) || // Hangul Jamo
    (cp >= 0x2e80 && cp <= 0x9fff) || // CJK Radicals, Symbols, Kana, Bopomofo, Ext A, Unified Ideographs
    (cp >= 0xa960 && cp <= 0xa97f) || // Hangul Jamo Extended-A
    (cp >= 0xac00 && cp <= 0xd7ff) || // Hangul Syllables & Jamo Extended-B
    (cp >= 0xf900 && cp <= 0xfaff) || // CJK Compatibility Ideographs
    (cp >= 0xfe30 && cp <= 0xfe6f) || // CJK Compatibility & Small Form Variants
    (cp >= 0xff00 && cp <= 0xffef) // Halfwidth and Fullwidth Forms
  );
}

/**
 * Compute fixed-point token weight in hundredths of a token (`100` = `1.00` token).
 * Single O(N) Unicode codepoint pass with zero allocations.
 */
export function estimateTokenHundredths(text: string): number {
  if (!text) return 0;
  let hundredths = 0;
  let prevClass = CLASS_OTHER;
  const len = text.length;
  for (let i = 0; i < len;) {
    const cp = text.codePointAt(i)!;
    i += cp > 0xffff ? 2 : 1;
    if (cp <= 0x7f) {
      if (cp >= 0x61 && cp <= 0x7a) {
        hundredths += WEIGHT_ASCII_ALNUM + (prevClass === CLASS_DIGIT ? WEIGHT_ASCII_TRANSITION : 0);
        prevClass = CLASS_LOWER;
      } else if (cp >= 0x41 && cp <= 0x5a) {
        hundredths += WEIGHT_ASCII_ALNUM + (prevClass === CLASS_LOWER || prevClass === CLASS_DIGIT ? WEIGHT_ASCII_TRANSITION : 0);
        prevClass = CLASS_UPPER;
      } else if (cp >= 0x30 && cp <= 0x39) {
        hundredths += WEIGHT_ASCII_ALNUM + (prevClass === CLASS_LOWER || prevClass === CLASS_UPPER ? WEIGHT_ASCII_TRANSITION : 0);
        prevClass = CLASS_DIGIT;
      } else if (cp === 0x20 || cp === 0x09 || cp === 0x0a || cp === 0x0d || cp === 0x0b || cp === 0x0c) {
        hundredths += WEIGHT_ASCII_WHITESPACE;
        prevClass = CLASS_OTHER;
      } else {
        hundredths += WEIGHT_ASCII_PUNCT;
        prevClass = CLASS_OTHER;
      }
    } else {
      prevClass = CLASS_OTHER;
      if (cp > 0xffff) {
        hundredths += WEIGHT_ASTRAL;
      } else if (isCjkCodePoint(cp)) {
        hundredths += WEIGHT_CJK;
      } else {
        hundredths += WEIGHT_OTHER_NON_ASCII;
      }
    }
  }
  return hundredths;
}

/**
 * Estimate BPE token count for `text` using character-class fixed-point weights.
 * Returns `0` for empty strings and at least `1` for any non-empty string.
 */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  return Math.max(1, Math.ceil(estimateTokenHundredths(text) / 100));
}

/**
 * Return the largest codepoint-safe prefix of `text` whose `estimateTokens(prefix) <= maxTokens`.
 */
export function slicePrefixToTokenBudget(text: string, maxTokens: number): string {
  if (!text || !Number.isFinite(maxTokens) || maxTokens <= 0) return '';
  const maxHundredths = Math.floor(maxTokens) * 100;
  if (maxHundredths <= 0) return '';
  let hundredths = 0;
  let prevClass = CLASS_OTHER;
  let end = 0;
  const len = text.length;
  for (let i = 0; i < len;) {
    const cp = text.codePointAt(i)!;
    const step = cp > 0xffff ? 2 : 1;
    let delta: number;
    let nextClass = CLASS_OTHER;
    if (cp <= 0x7f) {
      if (cp >= 0x61 && cp <= 0x7a) {
        delta = WEIGHT_ASCII_ALNUM + (prevClass === CLASS_DIGIT ? WEIGHT_ASCII_TRANSITION : 0);
        nextClass = CLASS_LOWER;
      } else if (cp >= 0x41 && cp <= 0x5a) {
        delta = WEIGHT_ASCII_ALNUM + (prevClass === CLASS_LOWER || prevClass === CLASS_DIGIT ? WEIGHT_ASCII_TRANSITION : 0);
        nextClass = CLASS_UPPER;
      } else if (cp >= 0x30 && cp <= 0x39) {
        delta = WEIGHT_ASCII_ALNUM + (prevClass === CLASS_LOWER || prevClass === CLASS_UPPER ? WEIGHT_ASCII_TRANSITION : 0);
        nextClass = CLASS_DIGIT;
      } else if (cp === 0x20 || cp === 0x09 || cp === 0x0a || cp === 0x0d || cp === 0x0b || cp === 0x0c) {
        delta = WEIGHT_ASCII_WHITESPACE;
      } else {
        delta = WEIGHT_ASCII_PUNCT;
      }
    } else if (cp > 0xffff) {
      delta = WEIGHT_ASTRAL;
    } else if (isCjkCodePoint(cp)) {
      delta = WEIGHT_CJK;
    } else {
      delta = WEIGHT_OTHER_NON_ASCII;
    }
    if (hundredths + delta > maxHundredths) break;
    hundredths += delta;
    prevClass = nextClass;
    i += step;
    end = i;
  }
  return text.slice(0, end);
}
