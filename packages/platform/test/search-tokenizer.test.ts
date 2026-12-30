import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import {
  MAX_FTS_PHRASE_TOKENS,
  MAX_FTS_TOTAL_PHRASE_TOKENS,
  MAX_SEARCH_QUERY_CHARS,
  MAX_SEARCH_TOKENS,
  broadenCjkRun,
  buildLexicalFtsQuery,
  buildLexicalFtsQueryPlan,
  extractExplicitEntityIds,
  extractSnippetTerms,
  fuseRankedLists,
  isSearchStopword,
  makeSnippet,
  normalizeSearchIndexText,
  normalizeSearchQuery,
  spaceCjkChars,
  splitIdentifierParts,
} from '../src/index.ts';
import { MAX_OR_SEARCH_TOKENS, countFtsTokens, segmentCjkRun } from '../src/search-tokenizer.ts';

describe('platform search-tokenizer, unified FTS5 query builder, multi-token snippets & RRF', () => {
  it('spaces CJK chars and splits camelCase/PascalCase while preserving full identifiers', () => {
    assert.equal(spaceCjkChars('讨论raft算法').replace(/\s+/g, ' ').trim(), '讨 论 raft 算 法');

    assert.deepEqual(splitIdentifierParts('buildFtsQuery'), ['build', 'Fts', 'Query']);
    assert.deepEqual(splitIdentifierParts('HTMLParser'), ['HTML', 'Parser']);
    assert.deepEqual(splitIdentifierParts('gateway_search_ro'), ['gateway', 'search', 'ro']);
    assert.deepEqual(splitIdentifierParts('I204'), ['I204']);

    const norm = normalizeSearchIndexText('hello RunnerCtxProxy world 讨论raft算法 buildFtsQuery I204 draft');
    const [primary, extra] = norm.split('\n');
    assert.ok(primary!.includes('hello RunnerCtxProxy world'), 'primary stream must preserve exact phrase adjacency');
    assert.ok(primary!.includes('讨 论 raft 算 法'));
    assert.ok(primary!.includes('buildFtsQuery I204 draft'));
    assert.ok(extra?.includes('Runner') && extra.includes('Ctx') && extra.includes('Proxy'));
    assert.ok(extra?.includes('build') && extra.includes('Fts') && extra.includes('Query'));
    // Ordinary lowercase words are not duplicated
    assert.equal(norm.split(/\s+/).filter((t) => t === 'draft').length, 1);
  });

  it('builds exact word, 1-2 char CJK, mixed CJK+English, quoted phrase, and prefix FTS5 queries', () => {
    assert.equal(buildLexicalFtsQuery('raft'), '"raft"');
    assert.equal(buildLexicalFtsQuery('路由'), '"路 由"');
    assert.equal(buildLexicalFtsQuery('锁'), '"锁"');
    assert.equal(buildLexicalFtsQuery('讨论raft算法'), '"讨 论" "raft" "算 法"');
    assert.equal(buildLexicalFtsQuery('"code raft" 架构'), '"code raft" "架 构"');
    assert.equal(buildLexicalFtsQuery('sql*'), '"sql"*');
    assert.equal(buildLexicalFtsQuery('讨论raft算法', { fixed: true }), '"讨 论 raft 算 法"');
    assert.equal(buildLexicalFtsQuery('   '), null);
    assert.equal(buildLexicalFtsQuery('bad\0nul'), null);
    assert.equal(buildLexicalFtsQuery('%_---'), null);
  });

  it('builds phrase-first Pass 1, broadened Pass 2, OR Pass 3, deduplicates clauses, and preserves fixed mode', () => {
    // Pass 1: contiguous CJK runs stay exact phrases; Pass 2 broadens >=4-char runs cleanly
    assert.equal(buildLexicalFtsQuery('主动推荐'), '"主 动 推 荐"');
    assert.equal(buildLexicalFtsQueryPlan('主动推荐').broadenedQuery, '"主 动" "推 荐"');
    assert.equal(buildLexicalFtsQuery('语义召回 主动推荐'), '"语 义 召 回" "主 动 推 荐"');
    assert.equal(buildLexicalFtsQueryPlan('语义召回 主动推荐').broadenedQuery, '"语 义" "召 回" "主 动" "推 荐"');
    assert.equal(
      buildLexicalFtsQuery('语义召回 主动推荐', { operator: 'OR' }),
      '"语 义" OR "召 回" OR "主 动" OR "推 荐"',
    );

    const longCjkPlan = buildLexicalFtsQueryPlan('如何降低数据库频繁写入硬盘损耗');
    const longCjkOr = buildLexicalFtsQuery('如何降低数据库频繁写入硬盘损耗', { operator: 'OR' });
    assert.equal(longCjkPlan.exactQuery, '"如 何 降 低 数 据 库 频 繁 写 入 硬 盘 损 耗"');
    assert.ok(
      longCjkPlan.broadenedQuery &&
        longCjkPlan.broadenedQuery.includes('"数 据"') &&
        longCjkPlan.broadenedQuery.includes('"硬 盘"') &&
        longCjkPlan.broadenedQuery.includes('"损 耗"'),
    );
    assert.ok(longCjkOr && longCjkOr.includes('"数 据" OR ') && longCjkOr.includes(' OR "硬 盘"'));

    // fixed: true (-F) preserves exact full-run contiguous phrase 100% unchanged
    assert.equal(
      buildLexicalFtsQuery('语义召回 主动推荐', { fixed: true }),
      '"语 义 召 回 主 动 推 荐"',
    );
    assert.equal(
      buildLexicalFtsQuery('如何降低数据库频繁写入硬盘损耗', { fixed: true }),
      '"如 何 降 低 数 据 库 频 繁 写 入 硬 盘 损 耗"',
    );

    // Quoted phrase stays exact across both Pass 1 and Pass 2 while unquoted >=4-char CJK broadens in Pass 2
    assert.equal(buildLexicalFtsQuery('"语义召回" 主动推荐'), '"语 义 召 回" "主 动 推 荐"');
    assert.equal(buildLexicalFtsQueryPlan('"语义召回" 主动推荐').broadenedQuery, '"语 义 召 回" "主 动" "推 荐"');

    // Deduplication, stopword stripping in broadened pass, & maxTokens cap
    assert.equal(buildLexicalFtsQueryPlan('raft Raft 主动推荐 主动').broadenedQuery, '"raft" "主 动" "推 荐"');
    assert.equal(
      buildLexicalFtsQueryPlan('如何降低数据库频繁写入硬盘损耗', { maxTokens: 3 }).broadenedQuery,
      '"降 低" "数 据" "库"',
    );

    // NB-R2-1 & NB5: segmentCjkRun deduplicates unseen terms before decrementing budget and short-circuits at 0
    const hugeUnspacedCjk = '如何降低数据库频繁写入硬盘损耗'.repeat(3000);
    assert.deepEqual(segmentCjkRun(hugeUnspacedCjk, 0), []);
    assert.deepEqual(segmentCjkRun(hugeUnspacedCjk, 3), ['如何', '降低', '数据']);
    assert.equal(buildLexicalFtsQuery(hugeUnspacedCjk, { maxTokens: 3 }), '"如 何" "降 低" "数 据"');
    assert.equal(extractSnippetTerms(hugeUnspacedCjk, 4).length, 4);

    // Repeated words do not prematurely exhaust budget before collecting 3 unique terms
    assert.deepEqual(segmentCjkRun('主动主动推荐算法', 3), ['主动', '推荐', '算法']);
    assert.equal(buildLexicalFtsQueryPlan('主动主动推荐算法', { maxTokens: 3 }).broadenedQuery, '"主 动" "推 荐" "算 法"');
    assert.equal(buildLexicalFtsQueryPlan('主动 主动主动推荐算法', { maxTokens: 3 }).broadenedQuery, '"主 动" "推 荐" "算 法"');
    assert.deepEqual(extractSnippetTerms('主动主动推荐算法', 3), ['主动', '推荐', '算法']);
    assert.equal(buildLexicalFtsQuery('主动'.repeat(10000), { maxTokens: 3 }), '"主 动"');

    // OR mode returns '' when fewer than 2 distinct clauses exist (avoids redundant 2nd query)
    assert.equal(buildLexicalFtsQuery('raft', { operator: 'OR' }), '');
    assert.equal(buildLexicalFtsQuery('raft Raft', { operator: 'OR' }), '');
    assert.equal(buildLexicalFtsQuery('路由', { operator: 'OR' }), '');
    assert.equal(buildLexicalFtsQuery('锁', { operator: 'OR' }), '');
    assert.equal(buildLexicalFtsQuery('   ', { operator: 'OR' }), '');
  });

  it('extracts ICU-segmented CJK snippet terms and anchors makeSnippet on multi-char matched words', () => {
    const terms = extractSnippetTerms('语义召回 主动推荐');
    assert.ok(terms.includes('召回'));
    assert.ok(terms.includes('主动'));
    assert.ok(terms.includes('推荐'));

    // Prefers multi-char ICU word ("数据"/"硬盘") over incidental earlier single-char ("写")
    const doc = `${'前言：我们写了一段简短背景说明。'.repeat(12)}核心发现：数据库高频写入导致硬盘写放大问题分析${'后续细节 '.repeat(12)}`;
    const snippet = makeSnippet(doc, '如何降低数据库频繁写入硬盘损耗', 80);
    assert.ok(snippet.includes('数据库高频写入导致硬盘写放大'), `expected snippet around matched ICU words, got: ${snippet}`);

    const semanticDoc = `${'背景介绍内容 '.repeat(25)}方案采用推荐式语义/混合召回与主动召回机制${' 尾部说明'.repeat(15)}`;
    const semanticSnippet = makeSnippet(semanticDoc, '语义召回 主动推荐', 80);
    assert.ok(semanticSnippet.includes('推荐式语义/混合召回'), `expected snippet around matched CJK words, got: ${semanticSnippet}`);

    // NB2: 2,000-char pasted query is capped at MAX_SEARCH_TOKENS (24) for O(1) snippet anchoring
    const hugeQuery = Array.from({ length: 260 }, (_, i) => `tok${i}语义`).join(' ');
    assert.ok(hugeQuery.length > 2000);
    const cappedTerms = extractSnippetTerms(hugeQuery);
    assert.equal(cappedTerms.length, 24);
    const boundedSnippet = makeSnippet(`intro ${'filler '.repeat(40)}tok0语义 anchor tail`, hugeQuery, 80);
    assert.ok(boundedSnippet.includes('tok0'));
  });

  it('anchors makeSnippet on earliest matched token for multi-token and mixed CJK+English queries', () => {
    const longDoc = `${'intro filler text '.repeat(25)}这里开始讨论raft算法与状态机复制细节${' trailing '.repeat(15)}`;
    const snippet = makeSnippet(longDoc, '状态机 raft', 80);
    assert.ok(snippet.includes('raft'), `expected snippet to anchor around matched token, got: ${snippet}`);
    assert.ok(snippet.startsWith('…'));
    assert.ok(snippet.endsWith('…'));

    const mixedSnippet = makeSnippet(longDoc, '讨论raft算法', 80);
    assert.ok(mixedSnippet.includes('讨论raft算法'));

    // Long prose (>10,000 chars) and ultra-long (>256K chars) tail matches must anchor cleanly
    const tenKDoc = `${'会议纪要背景讨论细节。'.repeat(1000)}最终决定：撤销南岸上线并归档 ROLLBACK_SOUTH_ANCHOR。`;
    assert.ok(tenKDoc.length > 10_000);
    const tenKSnippet = makeSnippet(tenKDoc, '撤销南岸上线', 120);
    assert.ok(tenKSnippet.includes('撤销南岸上线'), `expected >10K tail snippet, got: ${tenKSnippet}`);
    assert.ok(tenKSnippet.startsWith('…'));

    const ultraLongDoc = `${'a'.repeat(262_144 + 4096)} 终稿决策：拒绝青藤试点 ULTRA_TAIL_NEEDLE`;
    const ultraSnippet = makeSnippet(ultraLongDoc, '拒绝青藤试点', 120);
    assert.ok(ultraSnippet.includes('拒绝青藤试点'), `expected >256K tail snippet, got: ${ultraSnippet}`);
    assert.ok(ultraSnippet.startsWith('…'));
  });

  it('fuses multiple ranked lists via RRF (k=60) without starving downstream scopes and deduplicates shared keys', () => {
    const issues = Array.from({ length: 50 }, (_, i) => ({
      id: `issue:I${i + 1}`,
      scope: 'issues',
      ts: 1000 - i,
    }));
    const inbox = [{ id: 'inbox:1', scope: 'inbox', ts: 2000 }];
    const docs = [{ id: 'docs:a.md', scope: 'docs', ts: 1500 }];
    const memories = [{ id: 'memory:m1', scope: 'memories', ts: 1200 }];

    const fused = fuseRankedLists(
      [
        { source: 'issues', weight: 1.02, items: issues },
        { source: 'docs', weight: 1.01, items: docs },
        { source: 'inbox', weight: 1.0, items: inbox },
        { source: 'memories', weight: 1.0, items: memories },
      ],
      {
        k: 60,
        getKey: (x) => x.id,
        getTimestamp: (x) => x.ts,
        limit: 10,
      },
    );

    assert.equal(fused.length, 10);
    const scopes = new Set(fused.map((f) => f.item.scope));
    assert.ok(scopes.has('issues'));
    assert.ok(scopes.has('docs'));
    assert.ok(scopes.has('inbox'));
    assert.ok(scopes.has('memories'));

    // Multi-list overlap boosts shared item above single-list rank-0 items
    const shared = { id: 'shared:1', scope: 'both', ts: 500 };
    const overlap = fuseRankedLists(
      [
        { source: 'bm25', weight: 1.0, items: [{ id: 'a', scope: 'bm25', ts: 900 }, shared] },
        { source: 'vec', weight: 1.0, items: [{ id: 'b', scope: 'vec', ts: 900 }, shared] },
      ],
      { k: 60, getKey: (x) => x.id, getTimestamp: (x) => x.ts },
    );
    assert.equal(overlap[0]!.item.id, 'shared:1');
    assert.deepEqual(overlap[0]!.sources, ['bm25', 'vec']);
    assert.ok(Math.abs(overlap[0]!.score - 2 / 62) < 1e-12);
  });

  it('bounds pathological multi-KB separator-joined, quoted, and fixed queries without degrading normal queries', () => {
    // 1. normalizeSearchQuery preserves normal English & CJK queries and avoids splitting UTF-16 surrogate pairs
    assert.equal(normalizeSearchQuery('  raft consensus 工单状态机  '), 'raft consensus 工单状态机');
    const emojiPair = '🚀';
    const surrogateEdge = `${'x'.repeat(MAX_SEARCH_QUERY_CHARS - 1)}${emojiPair}tail`;
    const normEmoji = normalizeSearchQuery(surrogateEdge);
    assert.equal(normEmoji.length, MAX_SEARCH_QUERY_CHARS - 1);
    assert.ok(!normEmoji.endsWith('\ud83d'), 'must not leave dangling high surrogate');

    // 2. Unquoted pathological separator-joined queries collapse to bounded deduplicated sub-tokens
    const dotHostile = 'a.'.repeat(5000);
    const dotPlan = buildLexicalFtsQueryPlan(dotHostile);
    assert.equal(dotPlan.exactQuery, '"a"');
    assert.equal(dotPlan.broadenedQuery, null);
    assert.equal(dotPlan.orQuery, null);

    const commaHostile = 'a,'.repeat(5000);
    assert.equal(buildLexicalFtsQueryPlan(commaHostile).exactQuery, '"a"');

    const distinctHostile = Array.from({ length: 200 }, (_, i) => `tok${i}`).join('.');
    const distinctPlan = buildLexicalFtsQueryPlan(distinctHostile);
    assert.ok(distinctPlan.exactQuery);
    assert.equal(distinctPlan.exactQuery.split(' ').length, MAX_SEARCH_TOKENS);
    assert.ok(distinctPlan.exactQuery.startsWith('"tok0" "tok1"'));

    // 3. Quoted & fixed pathological phrases cap internal FTS5 tokens at MAX_FTS_PHRASE_TOKENS (64)
    const fixedPlan = buildLexicalFtsQueryPlan(dotHostile, { fixed: true });
    assert.ok(fixedPlan.exactQuery);
    const fixedInternalTokens = fixedPlan.exactQuery.match(/[a-z0-9]+/gi) ?? [];
    assert.equal(fixedInternalTokens.length, MAX_FTS_PHRASE_TOKENS);

    const quotedPlan = buildLexicalFtsQueryPlan(`"${dotHostile}"`);
    assert.ok(quotedPlan.exactQuery);
    const quotedInternalTokens = quotedPlan.exactQuery.match(/[a-z0-9]+/gi) ?? [];
    assert.equal(quotedInternalTokens.length, MAX_FTS_PHRASE_TOKENS);

    // 4. Multi-phrase fan-out & Unicode combining-mark / PUA queries enforce MAX_FTS_TOTAL_PHRASE_TOKENS (128)
    //    and MAX_FTS_PHRASE_TOKENS (64) measured with SQLite's real `porter unicode61` tokenizer via fts5vocab.
    const vocabDb = new DatabaseSync(':memory:');
    try {
      vocabDb.exec(`CREATE VIRTUAL TABLE tk USING fts5(x, tokenize='porter unicode61')`);
      vocabDb.exec(`CREATE VIRTUAL TABLE tkv USING fts5vocab(tk, instance)`);
      const insTok = vocabDb.prepare('INSERT INTO tk(rowid, x) VALUES (?, ?)');
      const cntTok = vocabDb.prepare('SELECT count(*) c FROM tkv WHERE doc = ?');
      const delTok = vocabDb.prepare('DELETE FROM tk WHERE rowid = ?');
      let tokRowId = 0;
      const countRealPhraseTokens = (phrase: string): number => {
        tokRowId += 1;
        insTok.run(tokRowId, phrase);
        const count = Number((cntTok.get(tokRowId) as { c: number }).c);
        delTok.run(tokRowId);
        return count;
      };
      const measureRealPassTokens = (q: string | null): { tokens: number; maxPhrase: number } => {
        if (!q) return { tokens: 0, maxPhrase: 0 };
        let tokens = 0;
        let maxPhrase = 0;
        for (const match of q.matchAll(/"((?:[^"]|"")*)"\*?/g)) {
          const n = countRealPhraseTokens(match[1]!.replace(/""/g, '"'));
          tokens += n;
          maxPhrase = Math.max(maxPhrase, n);
        }
        return { tokens, maxPhrase };
      };

      const runs = Array.from({ length: 40 }, (_, i) => 'a.'.repeat(63 - i).slice(0, -1));
      const commaUnderscoreRuns = Array.from({ length: 24 }, (_, i) => `${'a,'.repeat(62 - i)}a_x${i}`);
      const camelApostropheRuns = Array.from({ length: 24 }, (_, i) => `xa'${'a\''.repeat(60 - i)}aYy${i}`);
      const thaiMarkHostile = 'a\u0E31'.repeat(1000);
      const loneCombiningMarkHostile = `a${' \u0301'.repeat(200)}`;
      const puaSplitHostile = 'a\uE000'.repeat(1000);
      const unassignedCnHostile = `a${' \u0378'.repeat(1000)}`;
      const post61SymbolHostile = `a${' \u058D'.repeat(1000)}`;
      const post61EmojiHostile = `a${' \u{1FAE8}'.repeat(1000)}`;
      const recategorizedLoSplitterHostile = 'a\u19B0'.repeat(1000);

      for (const multiPhraseQuery of [
        runs.join(' '),
        runs.map((r) => `"${r}"`).join(' '),
        runs.map((r) => r.replaceAll('.', ',')).join(' '),
        runs.map((r) => `${r.replaceAll('.', '-')}*`).join(' '),
        commaUnderscoreRuns.join(' '),
        camelApostropheRuns.join(' '),
        thaiMarkHostile,
        loneCombiningMarkHostile,
        puaSplitHostile,
        unassignedCnHostile,
        post61SymbolHostile,
        post61EmojiHostile,
        recategorizedLoSplitterHostile,
      ]) {
        const mpPlan = buildLexicalFtsQueryPlan(multiPhraseQuery);
        assert.ok(mpPlan.exactQuery, 'multi-phrase query must still emit a valid exactQuery');
        for (const passQuery of [mpPlan.exactQuery, mpPlan.broadenedQuery, mpPlan.zeroHitBroadenedQuery, mpPlan.orQuery]) {
          const stats = measureRealPassTokens(passQuery);
          assert.ok(
            stats.maxPhrase <= MAX_FTS_PHRASE_TOKENS,
            `expected <= ${MAX_FTS_PHRASE_TOKENS} real unicode61 tokens per phrase, got ${stats.maxPhrase}`,
          );
          assert.ok(
            stats.tokens <= MAX_FTS_TOTAL_PHRASE_TOKENS,
            `expected <= ${MAX_FTS_TOTAL_PHRASE_TOKENS} real unicode61 total phrase tokens, got ${stats.tokens}`,
          );
        }
      }

      for (const fixedHostile of [
        dotHostile,
        thaiMarkHostile,
        loneCombiningMarkHostile,
        puaSplitHostile,
        unassignedCnHostile,
        post61SymbolHostile,
        post61EmojiHostile,
        recategorizedLoSplitterHostile,
      ]) {
        const fp = buildLexicalFtsQueryPlan(fixedHostile, { fixed: true });
        assert.ok(fp.exactQuery, 'fixed hostile query must emit a valid exactQuery');
        const stats = measureRealPassTokens(fp.exactQuery);
        assert.ok(
          stats.maxPhrase <= MAX_FTS_PHRASE_TOKENS && stats.tokens <= MAX_FTS_PHRASE_TOKENS,
          `expected fixed query <= ${MAX_FTS_PHRASE_TOKENS} real unicode61 tokens, got ${stats.tokens} (maxPhrase=${stats.maxPhrase})`,
        );
      }
    } finally {
      vocabDb.close();
    }

    // 5. Snippet extraction bounds pathological separator-joined and non-matching queries cleanly
    assert.deepEqual(extractSnippetTerms(dotHostile), ['a']);
    const bigBody = 'a.'.repeat(60000);
    const t0 = performance.now();
    const snip = makeSnippet(bigBody, `${'a.'.repeat(4999)}b`, 120);
    const dt = performance.now() - t0;
    assert.ok(snip.length > 0 && snip.length <= 122);
    assert.ok(dt < 500, `makeSnippet took ${dt.toFixed(2)}ms on 120KB body with 10KB query`);
  });

  it('proves countFtsTokens is a strict upper bound over SQLite unicode61 across all 1,112,063 Unicode codepoints', () => {
    // 1. Ordinary ASCII & common non-ASCII punctuation/whitespace must never be inflated into tokens
    assert.equal(countFtsTokens('   \t\n .,-_/:;\'"()[]{}*+=!?@#$%^&~`|\\<> '), 0);
    assert.equal(countFtsTokens('，。、：「」（）《》【】；！？“”’—…→×÷─│'), 0);
    assert.equal(countFtsTokens('Distributed consensus Raft leader election'), 5);
    assert.equal(countFtsTokens('packages/store/src/gateway-search-ro.ts'), 7);
    assert.equal(countFtsTokens('工 单 状 态 机'), 5);
    assert.equal(countFtsTokens('résumé café 한국어 カタカナ'), 4);
    assert.equal(countFtsTokens('µ ² 々 〇'), 4);

    // 2. Exhaustive codepoint sweep (U+0001..U+10FFFF excluding surrogates) against real SQLite `porter unicode61`
    //    Proving (a) no codepoint with countFtsTokens(ch) === 0 emits a SQLite token, and
    //    (b) no codepoint with countFtsTokens('a'+ch+'b') === 1 splits a SQLite token run into >1 tokens,
    //    guarantees countFtsTokens(s) >= actualSqliteTokens(s) for EVERY arbitrary Unicode string.
    const db = new DatabaseSync(':memory:');
    try {
      db.exec(`CREATE VIRTUAL TABLE tk USING fts5(x, tokenize='porter unicode61')`);
      db.exec(`CREATE VIRTUAL TABLE tkv USING fts5vocab(tk, instance)`);
      const ins = db.prepare('INSERT INTO tk(rowid, x) VALUES (?, ?)');
      const cnt = db.prepare('SELECT count(*) c FROM tkv WHERE doc = ?');
      const del = db.prepare('DELETE FROM tk WHERE rowid = ?');
      const actualTokens = (s: string): number => {
        ins.run(1, s);
        const n = Number((cnt.get(1) as { c: number }).c);
        del.run(1);
        return n;
      };

      // 1b. Non-ASCII punctuation prose parity & non-truncation of 64-token Chinese `--fixed` phrase
      const zhProse = spaceCjkChars('架构设计（核心）：工单、状态机与检索「边界」——确保零回归。');
      assert.equal(countFtsTokens(zhProse), actualTokens(zhProse));
      const smartQuotedEn = '“Don’t panic”—wait… check α→β (2×3÷1)';
      assert.equal(countFtsTokens(smartQuotedEn), actualTokens(smartQuotedEn));

      // 56 CJK chars + 14 full-width/CJK punctuation marks = 70 chars total, 56 real SQLite tokens (<= 64): must NOT truncate!
      const zhFixedQuery =
        '状态机，工单：字段、配置。「核心」架构，日志：回放、索引。「边界」守卫，检索：召回、排序。「终态」校验，并发：锁表、重试。「收口」验收！';
      const zhFixedSpaced = spaceCjkChars(zhFixedQuery);
      assert.ok([...zhFixedQuery].length > 64, 'test fixture must exceed 64 codepoints including punctuation');
      assert.ok(actualTokens(zhFixedSpaced) <= MAX_FTS_PHRASE_TOKENS);
      assert.equal(countFtsTokens(zhFixedSpaced), actualTokens(zhFixedSpaced));
      const zhFixedPlan = buildLexicalFtsQueryPlan(zhFixedQuery, { fixed: true });
      assert.ok(zhFixedPlan.exactQuery);
      assert.equal(
        actualTokens(zhFixedPlan.exactQuery.slice(1, -1)),
        actualTokens(zhFixedSpaced),
        '<=64 real-token Chinese --fixed query with CJK punctuation must not be truncated',
      );
      assert.ok(zhFixedPlan.exactQuery.includes('验 收'), 'tail tokens must remain intact after --fixed normalization');

      const underCountSolo: string[] = [];
      const underCountSplit: string[] = [];
      const zeroSoloBatch: number[] = [];
      const mergedMidBatch: number[] = [];

      const flushSolo = () => {
        if (zeroSoloBatch.length === 0) return;
        const joined = zeroSoloBatch.map((cp) => String.fromCodePoint(cp)).join(' ');
        if (actualTokens(joined) > 0) {
          for (const cp of zeroSoloBatch) {
            if (actualTokens(String.fromCodePoint(cp)) > 0) {
              underCountSolo.push(`U+${cp.toString(16).toUpperCase().padStart(4, '0')}`);
            }
          }
        }
        zeroSoloBatch.length = 0;
      };

      const flushMid = () => {
        if (mergedMidBatch.length === 0) return;
        const joined = mergedMidBatch.map((cp) => `a${String.fromCodePoint(cp)}b`).join(' ');
        if (actualTokens(joined) > mergedMidBatch.length) {
          for (const cp of mergedMidBatch) {
            if (actualTokens(`a${String.fromCodePoint(cp)}b`) > 1) {
              underCountSplit.push(`U+${cp.toString(16).toUpperCase().padStart(4, '0')}`);
            }
          }
        }
        mergedMidBatch.length = 0;
      };

      for (let cp = 1; cp <= 0x10ffff; cp += 1) {
        if (cp >= 0xd800 && cp <= 0xdfff) continue;
        const ch = String.fromCodePoint(cp);
        if (countFtsTokens(ch) === 0) {
          zeroSoloBatch.push(cp);
          if (zeroSoloBatch.length >= 1000) flushSolo();
        }
        if (countFtsTokens(`a${ch}b`) === 1) {
          mergedMidBatch.push(cp);
          if (mergedMidBatch.length >= 1000) flushMid();
        }
      }
      flushSolo();
      flushMid();

      assert.deepEqual(
        underCountSolo,
        [],
        `codepoints with countFtsTokens(ch)=0 but SQLite tokens>0: ${underCountSolo.slice(0, 10).join(', ')}`,
      );
      assert.deepEqual(
        underCountSplit,
        [],
        `codepoints with countFtsTokens('a'+ch+'b')=1 but SQLite splits into >1 tokens: ${underCountSplit.slice(0, 10).join(', ')}`,
      );

      // 3. Direct pair/run verification on the 3 concrete boundary probes + Unicode 8.0+ recategorized splitter + unpaired surrogates
      for (const sample of [
        `a${' \u0378'.repeat(1000)}`,
        `a${' \u058D'.repeat(1000)}`,
        `a${' \u{1FAE8}'.repeat(1000)}`,
        'a\u19B0'.repeat(1000),
        'a\u0E31'.repeat(1000),
        'a\uD800b',
      ]) {
        const est = countFtsTokens(sample);
        const act = actualTokens(sample);
        assert.ok(est >= act, `countFtsTokens under-counted: est=${est} < act=${act}`);
      }
    } finally {
      db.close();
    }
  });

  it('retains single-char content words in broadenCjkRun, applies stopwords only in broadened/OR passes, and expands 3-char CJK compounds', () => {
    assert.deepEqual(broadenCjkRun('为什么热复用会变蠢'), ['为什么', '热复', '复用', '会变', '蠢']);
    const hotReusePlan = buildLexicalFtsQueryPlan('为什么热复用会变蠢');
    assert.equal(hotReusePlan.exactQuery, '"为 什 么 热 复 用 会 变 蠢"');
    assert.equal(hotReusePlan.broadenedQuery, '"热 复" "复 用" "蠢"');
    assert.equal(hotReusePlan.orQuery, '"热 复" OR "复 用" OR "蠢"');

    assert.deepEqual(broadenCjkRun('冷启动盲审'), ['冷', '启动', '盲审']);
    const coldAuditPlan = buildLexicalFtsQueryPlan('冷启动盲审');
    assert.equal(coldAuditPlan.exactQuery, '"冷 启 动 盲 审"');
    assert.equal(coldAuditPlan.broadenedQuery, '"冷" "启 动" "盲 审"');
    assert.equal(coldAuditPlan.orQuery, '"冷" OR "启 动" OR "盲 审"');

    assert.deepEqual(broadenCjkRun('双时态覆写'), ['双', '时态', '覆写']);
    const bitemporalPlan = buildLexicalFtsQueryPlan('双时态覆写');
    assert.equal(bitemporalPlan.exactQuery, '"双 时 态 覆 写"');
    assert.equal(bitemporalPlan.broadenedQuery, '"双" "时 态" "覆 写"');
    assert.equal(bitemporalPlan.orQuery, '"双" OR "时 态" OR "覆 写"');

    assert.equal(isSearchStopword('为什么'), true);
    assert.equal(isSearchStopword('之前'), true);
    assert.equal(isSearchStopword('the'), true);
    assert.equal(isSearchStopword('复用'), false);
    assert.equal(isSearchStopword('冷'), false);

    const limitPlan = buildLexicalFtsQueryPlan('之前那个 500 字限制？');
    assert.equal(limitPlan.exactQuery, '"之 前 那 个" "500" "字 限 制"');
    assert.equal(limitPlan.broadenedQuery, '"500" "字 限 制"');
    assert.equal(limitPlan.zeroHitBroadenedQuery, '"500" "字" "限 制"');
    assert.equal(limitPlan.orQuery, '"500" OR "限 制"');

    const enPlan = buildLexicalFtsQueryPlan('why the cache is cold');
    assert.equal(enPlan.exactQuery, '"why" "the" "cache" "is" "cold"');
    assert.equal(enPlan.broadenedQuery, '"cache" "cold"');
    assert.equal(enPlan.orQuery, '"cache" OR "cold"');

    const pureStop = buildLexicalFtsQueryPlan('之前那个');
    assert.equal(pureStop.exactQuery, '"之 前 那 个"');
    assert.equal(pureStop.broadenedQuery, '"之 前" "那 个"');
    assert.equal(pureStop.orQuery, '"之 前" OR "那 个"');

    const sqlitePlan = buildLexicalFtsQueryPlan('SQLite迁移序');
    assert.equal(sqlitePlan.exactQuery, '"sqlite" "迁 移 序"');
    assert.equal(sqlitePlan.broadenedQuery, null);
    assert.equal(sqlitePlan.zeroHitBroadenedQuery, '"sqlite" "迁 移" "序"');
    assert.equal(sqlitePlan.orQuery, '"sqlite" OR "迁 移"');

    assert.equal(
      buildLexicalFtsQueryPlan('书桌/分拣台/悬浮框/看板').orQuery,
      '"书 桌" OR "分 拣 台" OR "悬 浮" OR "看 板"',
    );
  });

  it('splits camelCase/snake_case identifiers, deduplicates per-token extras, extracts entity IDs, and guards maxTokens saturation', () => {
    const plan = buildLexicalFtsQueryPlan('searchIndexWriter');
    assert.equal(plan.exactQuery, '("searchindexwriter" OR "search index writer")');
    assert.equal(plan.broadenedQuery, '"search" "index" "writer"');
    assert.equal(plan.orQuery, null);

    const snakeSymPlan = buildLexicalFtsQueryPlan('ownerExposedAt');
    assert.equal(snakeSymPlan.exactQuery, '("ownerexposedat" OR "owner exposed at")');
    assert.equal(snakeSymPlan.broadenedQuery, '"owner" "exposed"');

    const multiPlan = buildLexicalFtsQueryPlan('FrozenHead 前缀缓存');
    assert.equal(multiPlan.exactQuery, '("frozenhead" OR "frozen head") AND "前 缀 缓 存"');
    assert.equal(multiPlan.broadenedQuery, '"frozen" "head" "前 缀" "缓 存"');
    assert.equal(multiPlan.orQuery, '"frozen" OR "head" OR "前 缀" OR "缓 存"');

    const fixedPlan = buildLexicalFtsQueryPlan('searchIndexWriter', { fixed: true });
    assert.equal(fixedPlan.exactQuery, '("searchindexwriter" OR "search index writer")');
    assert.equal(fixedPlan.broadenedQuery, null);
    assert.equal(fixedPlan.orQuery, null);

    const fixedOwnerPlan = buildLexicalFtsQueryPlan('ownerExposedAt', { fixed: true });
    assert.equal(fixedOwnerPlan.exactQuery, '("ownerexposedat" OR "owner exposed at")');

    const norm = normalizeSearchIndexText('SearchReadOnlyQueries searchQuery');
    const [primary, extra] = norm.split('\n');
    assert.equal(primary, 'SearchReadOnlyQueries searchQuery');
    assert.equal(extra, 'Search Read Only Queries search Query');

    const db = new DatabaseSync(':memory:');
    try {
      db.exec(`CREATE VIRTUAL TABLE t USING fts5(id UNINDEXED, body, tokenize='porter unicode61');`);
      db.prepare(`INSERT INTO t (id, body) VALUES (?, ?)`).run(
        'file-1',
        normalizeSearchIndexText('Modified packages/kernel/src/store/search-index-writer.ts for FTS5'),
      );
      db.prepare(`INSERT INTO t (id, body) VALUES (?, ?)`).run('doc-1', norm);
      db.prepare(`INSERT INTO t (id, body) VALUES (?, ?)`).run(
        'snake-1',
        normalizeSearchIndexText('SELECT owner_exposed_at FROM issues WHERE status = done'),
      );
      db.prepare(`INSERT INTO t (id, body) VALUES (?, ?)`).run(
        'camel-1',
        normalizeSearchIndexText('const ts = row.ownerExposedAt;'),
      );
      db.prepare(`INSERT INTO t (id, body) VALUES (?, ?)`).run(
        'nonadj-1',
        normalizeSearchIndexText('owner was later exposed somewhere at runtime'),
      );
      db.prepare(`INSERT INTO t (id, body) VALUES (?, ?)`).run(
        'multi-1',
        normalizeSearchIndexText('frozen_head 前缀缓存命中率'),
      );
      // Pass-1 exactQuery now matches both camelCase and adjacent kebab/snake_case at 1.0x weight
      assert.deepEqual(
        (db.prepare(`SELECT id FROM t WHERE t MATCH ?`).all(plan.exactQuery!) as Array<{ id: string }>).map((r) => r.id),
        ['file-1'],
      );
      assert.deepEqual(
        (db.prepare(`SELECT id FROM t WHERE t MATCH ?`).all(plan.broadenedQuery!) as Array<{ id: string }>).map((r) => r.id),
        ['file-1'],
      );
      // Symmetric camelCase <-> snake_case exact adjacency (excludes scattered non-adjacent words)
      assert.deepEqual(
        (db.prepare(`SELECT id FROM t WHERE t MATCH ?`).all(snakeSymPlan.exactQuery!) as Array<{ id: string }>).map((r) => r.id).sort(),
        ['camel-1', 'snake-1'],
      );
      assert.deepEqual(
        (db.prepare(`SELECT id FROM t WHERE t MATCH ?`).all(fixedOwnerPlan.exactQuery!) as Array<{ id: string }>).map((r) => r.id).sort(),
        ['camel-1', 'snake-1'],
      );
      assert.deepEqual(
        (db.prepare(`SELECT id FROM t WHERE t MATCH ?`).all(buildLexicalFtsQueryPlan('owner_exposed_at').exactQuery!) as Array<{ id: string }>).map((r) => r.id).sort(),
        ['camel-1', 'snake-1'],
      );
      assert.deepEqual(
        (db.prepare(`SELECT id FROM t WHERE t MATCH ?`).all(multiPlan.exactQuery!) as Array<{ id: string }>).map((r) => r.id),
        ['multi-1'],
      );
      assert.deepEqual(
        (db.prepare(`SELECT id FROM t WHERE t MATCH '"search query"'`).all() as Array<{ id: string }>).map((r) => r.id),
        ['doc-1'],
      );
    } finally {
      db.close();
    }

    assert.deepEqual(extractExplicitEntityIds('check I204 and note145 plus inbox:84586 and i204'), [
      { kind: 'issue', id: 'I204', num: 204 },
      { kind: 'note', id: 'note145', num: 145 },
      { kind: 'inbox', id: 'inbox:84586', num: 84586 },
    ]);
    assert.deepEqual(extractExplicitEntityIds('i18n fooI204 mynote145 inbox:0'), []);

    const inboxPlan = buildLexicalFtsQueryPlan('inbox:84586');
    assert.equal(inboxPlan.exactQuery, '"inbox:84586"');
    assert.equal(inboxPlan.broadenedQuery, null);
    assert.equal(inboxPlan.orQuery, null);
    assert.deepEqual(inboxPlan.entityIds, [{ kind: 'inbox', id: 'inbox:84586', num: 84586 }]);
    assert.deepEqual(buildLexicalFtsQueryPlan('I204', { fixed: true }).entityIds, [{ kind: 'issue', id: 'I204', num: 204 }]);
    assert.deepEqual(buildLexicalFtsQueryPlan('note145', { fixed: true }).entityIds, [{ kind: 'note', id: 'note145', num: 145 }]);
    assert.deepEqual(buildLexicalFtsQueryPlan('inbox:84586', { fixed: true }).entityIds, [{ kind: 'inbox', id: 'inbox:84586', num: 84586 }]);
    assert.deepEqual(buildLexicalFtsQueryPlan('I204 nonexistent_phrase', { fixed: true }).entityIds, []);

    const longSnake = Array.from({ length: 48 }, (_, i) => `part${i + 1}`).join('_');
    const defaultPlan = buildLexicalFtsQueryPlan(`${longSnake} 工单字段`);
    assert.equal(defaultPlan.exactQuery, `"${longSnake}" "工 单 字 段"`);
    assert.ok(defaultPlan.broadenedQuery?.startsWith('"part1"'));
    assert.ok(defaultPlan.orQuery?.startsWith('"part1"'));

    const smallPlan = buildLexicalFtsQueryPlan('alpha_beta_gamma_delta 工单字段', { maxTokens: 2 });
    assert.equal(smallPlan.exactQuery, '"alpha_beta_gamma_delta" "工 单 字 段"');
    assert.equal(smallPlan.broadenedQuery, '"alpha" "beta"');
    assert.equal(smallPlan.orQuery, '"alpha" OR "beta"');
  });

  it('caps Pass-3 OR query to 8 discriminative terms with tail-biased CJK and enforces maxOrTokens', () => {
    const splitOrClauses = (orQuery: string | null) =>
      orQuery ? orQuery.split(' OR ').map((s) => s.trim()).filter(Boolean) : [];

    assert.equal(MAX_OR_SEARCH_TOKENS, 8);
    const longSnake = Array.from({ length: 48 }, (_, i) => `part${i + 1}`).join('_');
    assert.deepEqual(splitOrClauses(buildLexicalFtsQueryPlan(`${longSnake} 工单字段`).orQuery), [
      '"part1"',
      '"part2"',
      '"part3"',
      '"part4"',
      '"part5"',
      '"part6"',
      '"part7"',
      '"part8"',
    ]);

    const mixedLongQuery = [
      '今天先同步一下前端页面布局调整和按钮颜色细节以及构建脚本日志清理，',
      '另外文档目录结构和本地环境变量校验也顺手整理好了，',
      '最后问一下之前 I208 和 note145 里提到的 RetentionGc 以及 node-capabilities.json 主聊删除方案是什么？',
    ].join('\n');
    const mixedPlan = buildLexicalFtsQueryPlan(mixedLongQuery);
    const mixedOrClauses = splitOrClauses(mixedPlan.orQuery);
    assert.ok(mixedOrClauses.length <= 8);
    for (const expected of ['"i208"', '"note145"', '"retention"', '"gc"', '"capabilities"']) {
      assert.ok(mixedOrClauses.includes(expected), `expected ${expected} in OR: ${mixedPlan.orQuery}`);
    }

    const fillerPara1 =
      '今天上午把控制台左侧边栏的折叠动画、卡片阴影间距、深色主题对比度、字体行高以及滚动条圆角全部微调了一遍，整体视觉层次清晰了不少，构建产物大小也基本稳定没有明显膨胀。';
    const fillerPara2 =
      '中午顺便检查了本地测试脚本的并发参数、临时目录清理钩子、日志轮转策略和端口占用提示信息，目前本地全量回归跑下来耗时比上周缩短了一些，体验还算顺畅。';
    const tailQuestion = '顺便问下之前主聊消息归档和冷备裁剪策略是怎么设计的？';
    const tailPlan = buildLexicalFtsQueryPlan(`${fillerPara1}\n\n${fillerPara2}\n\n${tailQuestion}`);
    const tailOrClauses = splitOrClauses(tailPlan.orQuery);
    assert.equal(tailOrClauses.length, 8);
    assert.ok(
      tailOrClauses.some((c) => c.includes('归 档') || c.includes('裁 剪') || c.includes('冷 备') || c.includes('策 略')),
      `expected tail CJK terms in OR query, got: ${tailPlan.orQuery}`,
    );

    const db = new DatabaseSync(':memory:');
    try {
      db.exec(`CREATE VIRTUAL TABLE docs USING fts5(id UNINDEXED, body, tokenize='porter unicode61');`);
      db.prepare(`INSERT INTO docs (id, body) VALUES (?, ?)`).run('target-tail', normalizeSearchIndexText('主聊消息归档与冷备裁剪策略设计方案'));
      db.prepare(`INSERT INTO docs (id, body) VALUES (?, ?)`).run('noise-head', normalizeSearchIndexText('控制台左侧边栏折叠动画与深色主题对比度微调'));
      const rows = db.prepare(`SELECT id FROM docs WHERE docs MATCH ? ORDER BY bm25(docs)`).all(tailPlan.orQuery!) as Array<{ id: string }>;
      assert.equal(rows[0]?.id, 'target-tail');
    } finally {
      db.close();
    }

    const query = 'alpha beta gamma delta epsilon zeta eta theta iota kappa';
    assert.deepEqual(splitOrClauses(buildLexicalFtsQueryPlan(query, { maxOrTokens: 4 }).orQuery), ['"eta"', '"theta"', '"iota"', '"kappa"']);
    assert.equal(splitOrClauses(buildLexicalFtsQueryPlan(query, { maxTokens: 3, maxOrTokens: 8 }).orQuery).length, 3);
  });
});

it('recognizes standalone issue numbers without treating quantities or literal searches as IDs', () => {
  for (const q of ['I201', '#I201', 'i201', '#i201', '201', ' #201 ']) {
    assert.deepEqual(buildLexicalFtsQueryPlan(q).entityIds, [{ kind: 'issue', id: 'I201', num: 201 }], q);
  }
  for (const q of ['0', '#0', '9007199254740992', '201 ms', 'code #201', '201.3', '"201"']) {
    assert.deepEqual(buildLexicalFtsQueryPlan(q).entityIds, [], q);
  }
  assert.deepEqual(buildLexicalFtsQueryPlan('#201', { fixed: true }).entityIds, []);
  assert.deepEqual(extractExplicitEntityIds('201'), []);
  assert.equal(buildLexicalFtsQueryPlan('201').exactQuery, '"201"');
});
