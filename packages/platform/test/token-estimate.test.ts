import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  estimateTokenHundredths,
  estimateTokens,
  slicePrefixToTokenBudget,
} from '../src/index.ts';

describe('estimateTokens character-class fixed-point estimator', () => {
  it('returns 0 for empty string and >= 1 for any non-empty string', () => {
    assert.equal(estimateTokens(''), 0);
    assert.equal(estimateTokenHundredths(''), 0);
    assert.equal(estimateTokens(' '), 1);
    assert.equal(estimateTokens('a'), 1);
    assert.equal(estimateTokens('中'), 1);
    assert.equal(estimateTokens('🍃'), 2);
  });

  it('tracks English prose closely around ~4 chars/token without inflating whitespace', () => {
    const prose = 'The quick brown fox jumps over the lazy dog while keeping prompt caching deterministic.';
    const tokens = estimateTokens(prose);
    const naiveChars = Math.ceil(prose.length / 4);
    assert.ok(tokens >= 18 && tokens <= 24, `expected English prose in [18, 24], got ${tokens}`);
    assert.ok(Math.abs(tokens - naiveChars) <= 3);
  });

  it('prices CJK prose (Chinese, Kana, Hangul, fullwidth punct) far more accurately than chars/4 and tighter than bytes/4', () => {
    const cjk = '统一全仓词元估算算法，区分中日韩文字、假名かなカタカナ、한글以及全角标点符号。'.repeat(20);
    const tokens = estimateTokens(cjk);
    const naiveChars = Math.ceil(cjk.length / 4);
    const naiveUtf8Bytes = Math.ceil(Buffer.byteLength(cjk, 'utf8') / 4);
    // 0.68 tok/cp for CJK is ~2.7x higher than blind chars/4 and ~10% leaner than blind utf8-bytes/4.
    assert.ok(tokens > naiveChars * 2.4, `expected CJK tokens (${tokens}) >> chars/4 (${naiveChars})`);
    assert.ok(tokens < naiveUtf8Bytes, `expected CJK tokens (${tokens}) < utf8-bytes/4 (${naiveUtf8Bytes})`);
    assert.equal(estimateTokens('中'.repeat(1_000)), 680);
  });

  it('charges symbol-heavy JSON and TypeScript diffs above blind bytes/4 and chars/4', () => {
    const denseJson = JSON.stringify(
      Array.from({ length: 40 }, (_, i) => ({
        id: `item${i}`,
        ok: i % 2 === 0,
        flags: [1, 2, 3],
        meta: { a: 'x', b: 'y' },
      })),
    );
    const tsDiff = [
      '@@ -10,6 +10,8 @@ export function parseNodeSpec(rawInput: Record<string, unknown>): ParsedNode {',
      '-  const tokenCap = Math.ceil(rawInput.length / 4);',
      '+  const tokenCap = estimateTokens(String(rawInput.payload ?? ""));',
      '+  if (tokenCap <= 0 || !Number.isFinite(tokenCap)) return { ok: false, items: [] };',
    ].join('\n');

    const jsonTokens = estimateTokens(denseJson);
    const jsonNaiveBytes = Math.ceil(Buffer.byteLength(denseJson, 'utf8') / 4);
    assert.ok(
      jsonTokens > jsonNaiveBytes * 1.35,
      `expected dense JSON estimate (${jsonTokens}) > 1.35x bytes/4 (${jsonNaiveBytes})`,
    );

    const diffTokens = estimateTokens(tsDiff);
    const diffNaiveBytes = Math.ceil(Buffer.byteLength(tsDiff, 'utf8') / 4);
    assert.ok(
      diffTokens > diffNaiveBytes * 1.1,
      `expected TypeScript diff estimate (${diffTokens}) > 1.1x bytes/4 (${diffNaiveBytes})`,
    );

    // CamelCase and alpha<->digit transitions add a modest split cost vs pure lowercase runs.
    assert.ok(estimateTokenHundredths('fooBar123Baz') > estimateTokenHundredths('foobarbazbaz'));
  });

  it('prices astral emoji and non-ASCII scripts deterministically', () => {
    const emojis = '🍃🚀🧪🔥'.repeat(25); // 100 astral codepoints
    assert.equal(estimateTokens(emojis), 150);
    assert.ok(estimateTokens(emojis) > Math.ceil(Buffer.byteLength(emojis, 'utf8') / 4));

    const latinExt = 'éàüñçöøß'.repeat(25); // 200 BMP non-ASCII codepoints
    assert.equal(estimateTokens(latinExt), 120);
  });

  it('is strictly additive across newline boundaries and codepoint-safe when slicing to a token budget', () => {
    const lines = ['firstLine123', '{"k":"v","n":42}', '第三行内容🍃', 'fourth line'];
    const joined = lines.join('\n');
    const summed =
      lines.reduce((acc, line) => acc + estimateTokenHundredths(line), 0) +
      (lines.length - 1) * estimateTokenHundredths('\n');
    assert.equal(estimateTokenHundredths(joined), summed);

    const mixed = '界🍃{"a":1}'.repeat(50);
    for (const budget of [0, 1, 2, 5, 17, 100]) {
      const sliced = slicePrefixToTokenBudget(mixed, budget);
      assert.equal(sliced.isWellFormed(), true, `budget=${budget} must not split surrogate pairs`);
      assert.ok(estimateTokens(sliced) <= budget, `expected <= ${budget} tokens, got ${estimateTokens(sliced)}`);
    }
    assert.equal(slicePrefixToTokenBudget('🍃', 1), '');
    assert.equal(slicePrefixToTokenBudget('hello', -5), '');
    assert.equal(slicePrefixToTokenBudget('hello', Number.NaN), '');
  });
});
