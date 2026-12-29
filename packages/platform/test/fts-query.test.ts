import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import {
  ALL_SEARCH_SCOPES,
  MAX_FTS_PHRASE_TOKENS,
  MAX_SEARCH_QUERY_CHARS,
  broadenCjkRun,
  buildFtsQuery,
  buildLexicalFtsQuery,
  buildLexicalFtsQueryPlan,
  buildMultiTokenLikeWhere,
  escapeFtsToken,
  escapeLikePattern,
  extractSnippetTerms,
  makeSnippet,
  normalizeSearchIndexText,
  parseSearchScopes,
} from '../src/index.ts';

describe('platform fts-query helpers & search scopes', () => {
  it('includes inbox and docs in ALL_SEARCH_SCOPES and parses all/singular/plural scope aliases', () => {
    assert.deepEqual([...ALL_SEARCH_SCOPES], [
      'issues',
      'inbox',
      'memories',
      'deliverables',
      'docs',
      'messages',
    ]);

    assert.deepEqual([...parseSearchScopes()], [...ALL_SEARCH_SCOPES]);
    assert.deepEqual([...parseSearchScopes('')], [...ALL_SEARCH_SCOPES]);
    assert.deepEqual([...parseSearchScopes('all')], [...ALL_SEARCH_SCOPES]);
    assert.deepEqual([...parseSearchScopes('doc')], ['docs']);
    assert.deepEqual([...parseSearchScopes('docs')], ['docs']);
    assert.deepEqual([...parseSearchScopes('files')], ['docs']);
    assert.deepEqual([...parseSearchScopes('inbox')], ['inbox']);
    assert.deepEqual([...parseSearchScopes('issue,inbox,doc,message')], ['issues', 'inbox', 'docs', 'messages']);
    assert.deepEqual([...parseSearchScopes('unknown-scope')], [...ALL_SEARCH_SCOPES]);
  });

  it('builds FTS5 trigram queries for >= 3-char tokens and falls back to null for 1-2 char tokens', () => {
    assert.equal(escapeFtsToken('say "hi"'), '"say ""hi"""');
    assert.equal(buildFtsQuery('架构防腐 report'), '"架构防腐" "report"');
    assert.equal(buildFtsQuery('架构'), null);
    assert.equal(buildFtsQuery('abc xy'), null);
    assert.equal(buildFtsQuery('bad\0nul'), null);
    assert.equal(buildFtsQuery('   '), null);
  });

  it('escapes LIKE wildcards and formats snippets safely', () => {
    assert.equal(escapeLikePattern('100%_a\\b'), '%100\\%\\_a\\\\b%');
    const like = buildMultiTokenLikeWhere(['title', 'excerpt'], ['a', 'b']);
    assert.equal(like.params.length, 4);
    assert.ok(like.whereSql.includes('AND'));
    assert.equal(makeSnippet('prefix 架构防腐指南 suffix', '架构防腐', 40), 'prefix 架构防腐指南 suffix');
  });

  it('keeps index-side normalizeSearchIndexText unchanged and builds phrase-first CJK FTS queries', () => {
    assert.equal(normalizeSearchIndexText('状态机与工单字段'), '状 态 机 与 工 单 字 段');
    const mixed = normalizeSearchIndexText('Wave13状态机 buildLexicalFtsQuery');
    const [primary, extra] = mixed.split('\n');
    assert.equal(primary, 'Wave13 状 态 机 buildLexicalFtsQuery');
    assert.ok(extra?.includes('build') && extra.includes('Lexical') && extra.includes('Fts'));

    assert.equal(buildLexicalFtsQuery('状态机'), '"状 态 机"');
    assert.equal(buildLexicalFtsQuery('负责人'), '"负 责 人"');
    assert.equal(buildLexicalFtsQuery('持球人'), '"持 球 人"');
    assert.equal(buildLexicalFtsQuery('工单 字段'), '"工 单" "字 段"');
    assert.equal(buildLexicalFtsQuery('工单字段'), '"工 单 字 段"');
    assert.equal(buildLexicalFtsQuery('Wave13状态机'), '"wave13" "状 态 机"');
    assert.equal(buildLexicalFtsQuery('桌面端打包'), '"桌 面 端 打 包"');
  });

  it('broadens >=4-char CJK compounds without cross-boundary phantoms and reserves 3-char broadening for zero-hit fallback', () => {
    const fieldPlan = buildLexicalFtsQueryPlan('工单字段');
    assert.equal(fieldPlan.exactQuery, '"工 单 字 段"');
    assert.equal(fieldPlan.broadenedQuery, '"工 单" "字 段"');
    assert.ok(!fieldPlan.broadenedQuery!.includes('"单 字"'), 'must NOT emit cross-boundary phantom "单 字"');
    assert.equal(fieldPlan.zeroHitBroadenedQuery, null);
    assert.equal(fieldPlan.orQuery, '"工 单" OR "字 段"');

    const configPlan = buildLexicalFtsQueryPlan('工单字段配置');
    assert.equal(configPlan.exactQuery, '"工 单 字 段 配 置"');
    assert.equal(configPlan.broadenedQuery, '"工 单" "字 段" "配 置"');
    assert.ok(!configPlan.broadenedQuery!.includes('"单 字"'));

    const desktopPlan = buildLexicalFtsQueryPlan('桌面端打包');
    assert.equal(desktopPlan.exactQuery, '"桌 面 端 打 包"');
    assert.equal(desktopPlan.broadenedQuery, '"桌 面" "端" "打 包"');
    assert.equal(desktopPlan.orQuery, '"桌 面" OR "端" OR "打 包"');

    const recPlan = buildLexicalFtsQueryPlan('主动推荐');
    assert.equal(recPlan.exactQuery, '"主 动 推 荐"');
    assert.equal(recPlan.broadenedQuery, '"主 动" "推 荐"');
    assert.equal(recPlan.orQuery, '"主 动" OR "推 荐"');

    const semPlan = buildLexicalFtsQueryPlan('语义召回');
    assert.equal(semPlan.exactQuery, '"语 义 召 回"');
    assert.equal(semPlan.broadenedQuery, '"语 义" "召 回"');

    assert.deepEqual(broadenCjkRun('持球人交接'), ['持球', '球人', '交接']);

    for (const [term, expectedExact, expectedZeroHit] of [
      ['状态机', '"状 态 机"', '"状 态" "机"'],
      ['负责人', '"负 责 人"', '"负 责" "人"'],
      ['持球人', '"持 球 人"', '"持" "球" "人"'],
    ] as const) {
      const plan = buildLexicalFtsQueryPlan(term);
      assert.equal(plan.exactQuery, expectedExact);
      assert.equal(plan.broadenedQuery, null, `${term} must not broaden in Pass 2`);
      assert.equal(plan.zeroHitBroadenedQuery, expectedZeroHit);
      assert.equal(plan.orQuery, null, `single 3-char ${term} must not emit noisy single-char OR`);
    }

    const wavePlan = buildLexicalFtsQueryPlan('Wave13状态机');
    assert.equal(wavePlan.exactQuery, '"wave13" "状 态 机"');
    assert.equal(wavePlan.broadenedQuery, null);
    assert.equal(wavePlan.zeroHitBroadenedQuery, '"wave13" "状 态" "机"');
    assert.equal(wavePlan.orQuery, '"wave13" OR "状 态"');

    const fixedPlan = buildLexicalFtsQueryPlan('工单字段', { fixed: true });
    assert.equal(fixedPlan.exactQuery, '"工 单 字 段"');
    assert.equal(fixedPlan.broadenedQuery, null);
    assert.equal(fixedPlan.zeroHitBroadenedQuery, null);
    assert.equal(fixedPlan.orQuery, null);
  });

  it('verifies Pass 1 precision and Pass 2 recall against real SQLite FTS5 and caches long CJK broadening', () => {
    const db = new DatabaseSync(':memory:');
    try {
      db.exec(`CREATE VIRTUAL TABLE docs_fts USING fts5(id UNINDEXED, title, body, tokenize='porter unicode61');`);
      const ins = db.prepare(`INSERT INTO docs_fts (id, title, body) VALUES (?, ?, ?)`);
      const seed = (id: string, title: string, body: string) => {
        ins.run(id, normalizeSearchIndexText(title), normalizeSearchIndexText(body));
      };

      seed('doc-fsm-exact', '工单状态机设计', '定义状态机的合法流转与守卫条件。');
      seed('doc-fsm-noise', '节点状态监控', '这台机器当前状态正常，未发生重启。');
      seed('doc-owner-exact', '指派负责人流程', '每个工单必须有唯一负责人。');
      seed('doc-owner-noise', '客服团队职责', '该团队负责接待全部外部人员咨询。');
      seed('doc-ball-exact', '持球人交接规范', '明确当前持球人与下一步动作。');
      seed('doc-ball-noise', '支持全球人员协作', '我们支持全球不同时区的人员协作。');
      seed('doc-field-split', '工单管理模块', '支持自定义扩展字段与过滤条件，不含相邻两字。');
      seed('doc-wave13', 'Wave13状态机重构', '在 Wave13 中引入新的状态机引擎。');

      const matchIds = (ftsQuery: string | null): string[] => {
        if (!ftsQuery) return [];
        const rows = db
          .prepare(`SELECT id FROM docs_fts WHERE docs_fts MATCH ? ORDER BY id`)
          .all(ftsQuery) as Array<{ id: string }>;
        return rows.map((r) => r.id);
      };

      assert.deepEqual(matchIds(buildLexicalFtsQuery('状态机')), ['doc-fsm-exact', 'doc-wave13']);
      assert.ok(!matchIds(buildLexicalFtsQuery('状态机')).includes('doc-fsm-noise'));
      assert.deepEqual(matchIds(buildLexicalFtsQuery('负责人')), ['doc-owner-exact']);
      assert.deepEqual(matchIds(buildLexicalFtsQuery('持球人')), ['doc-ball-exact']);
      assert.deepEqual(matchIds(buildLexicalFtsQuery('Wave13状态机')), ['doc-wave13']);
      assert.deepEqual(matchIds(buildLexicalFtsQuery('工单 字段')), ['doc-field-split']);

      const fieldPlan = buildLexicalFtsQueryPlan('工单字段');
      assert.deepEqual(matchIds(fieldPlan.exactQuery), []);
      assert.deepEqual(matchIds(fieldPlan.broadenedQuery), ['doc-field-split']);

      assert.deepEqual(extractSnippetTerms('工单字段'), ['工单', '字段']);
      const docBody = `${'无关背景信息填充。'.repeat(20)}核心能力：配置工单自定义字段并支持过滤${'尾部说明 '.repeat(15)}`;
      const snippet = makeSnippet(docBody, '工单字段', 80);
      assert.ok(snippet.includes('工单') || snippet.includes('字段'), `unexpected snippet: ${snippet}`);
    } finally {
      db.close();
    }

    const longCjk = '工单系统架构设计权限审计日志告警监控调度队列缓存索引备份恢复容灾演练性能优化压测诊断追踪链路指标看板报表导出导入同步迁移升级发布回滚灰度验证';
    assert.ok([...longCjk].length > 64);
    const start = performance.now();
    const plan = buildLexicalFtsQueryPlan(longCjk);
    const elapsedMs = performance.now() - start;

    assert.ok(plan.exactQuery && plan.exactQuery.length > 0, 'Pass 1 should emit capped broadened terms');
    assert.equal(plan.broadenedQuery, null, 'Pass 2 matches capped Pass 1 so no redundant broadenedQuery');
    assert.equal(plan.zeroHitBroadenedQuery, null);
    assert.ok(plan.orQuery && plan.orQuery.includes(' OR '), 'Pass 3 OR query should join broadened terms');
    assert.ok(elapsedMs < 50, `long CJK query plan took ${elapsedMs.toFixed(1)}ms`);
  });

  it('signals exactQueryTruncated and enforces entity-ID bounds in fixed mode', () => {
    const shortPlan = buildLexicalFtsQueryPlan('compact@handoff', { fixed: true });
    assert.equal(shortPlan.exactQuery, '"compact@handoff"');
    assert.equal(shortPlan.exactQueryTruncated, false);
    assert.equal(shortPlan.broadenedQuery, null);
    assert.equal(shortPlan.zeroHitBroadenedQuery, null);
    assert.equal(shortPlan.orQuery, null);

    const cjk76 =
      '工单精确搜索在核对文件路径命令和原话时必须严格逐字匹配不能把连字符和艾特符号混为一谈也不能在六十四词元处截断忽略长句末尾的差异以确保结果真实准确可靠';
    assert.ok([...cjk76].length >= 70);
    const longPlan = buildLexicalFtsQueryPlan(`${cjk76}并不存在的尾词`, { fixed: true });
    assert.ok(longPlan.exactQuery);
    assert.equal(longPlan.exactQueryTruncated, true);
    const phraseTokens = longPlan.exactQuery.slice(1, -1).trim().split(/\s+/).filter(Boolean);
    assert.equal(phraseTokens.length, MAX_FTS_PHRASE_TOKENS);
    assert.equal(longPlan.exactQuery.includes('尾 词'), false);

    const overLimit = `${'I204 '.repeat(500)}tail_marker`;
    assert.ok(overLimit.length > MAX_SEARCH_QUERY_CHARS);
    const overPlan = buildLexicalFtsQueryPlan(overLimit, { fixed: true });
    assert.equal(overPlan.exactQueryTruncated, true);
    assert.deepEqual(overPlan.entityIds, []);

    const exactEntity = buildLexicalFtsQueryPlan('I204', { fixed: true });
    assert.equal(exactEntity.exactQueryTruncated, false);
    assert.deepEqual(exactEntity.entityIds, [{ kind: 'issue', id: 'I204', num: 204 }]);
  });
});
