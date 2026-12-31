import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import {
  KernelClient,
  KernelServer,
  indexDeliverableInTx,
  indexInboxInTx,
  indexIssueInTx,
  indexMessageMetaInTx,
  openKernelDb,
  rebuildAllSearchIndexesInTx,
} from '../../kernel/src/index.ts';
import {
  MAX_FTS_PHRASE_TOKENS,
  MAX_FTS_TOTAL_PHRASE_TOKENS,
  buildLexicalFtsQueryPlan,
} from '../../platform/src/index.ts';
import {
  INBOX_FTS_MAX_CHARS,
  MESSAGES_META_FTS_CONTENT_MAX_CHARS,
  MESSAGES_META_FTS_SUMMARY_MAX_CHARS,
  ReadOnlyStoreContext,
  SearchReadOnlyQueries,
  buildDeliverableSnippet,
  inboxFtsSourceText,
} from '../src/index.ts';
import {
  buildWindowedInboxFtsSql,
  consoleFeedInboxSearchFilterSql,
  inboxBaseWhereSql,
} from '../src/gateway-search-scopes.ts';
import { createFullStoreFixture, explainPlan } from './helpers/db.ts';
import { useTempDirs } from './helpers/tmp.ts';

function addIndexedIssue(
  db: DatabaseSync,
  id: string,
  num: number,
  title: string,
  body: string,
  ts: number,
  priority = 1,
): void {
  const r = db
    .prepare(
      `INSERT INTO issues (id, num, title, body, status, priority, created_at, updated_at, meta)
       VALUES (?, ?, ?, ?, 'todo', ?, ?, ?, '{}')`,
    )
    .run(id, num, title, body, priority, ts, ts);
  indexIssueInTx(db, { rowid: Number(r.lastInsertRowid), id, title, body });
}

function createRealFtsTokenOracle() {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE VIRTUAL TABLE tk USING fts5(x, tokenize='porter unicode61')`);
  db.exec(`CREATE VIRTUAL TABLE tkv USING fts5vocab(tk, instance)`);
  const ins = db.prepare('INSERT INTO tk(rowid, x) VALUES (?, ?)');
  const cnt = db.prepare('SELECT count(*) c FROM tkv WHERE doc = ?');
  const del = db.prepare('DELETE FROM tk WHERE rowid = ?');
  let rowId = 0;

  const measurePass = (query: string | null): { tokens: number; maxPhrase: number } => {
    if (!query) return { tokens: 0, maxPhrase: 0 };
    let tokens = 0;
    let maxPhrase = 0;
    for (const match of query.matchAll(/"((?:[^"]|"")*)"\*?/g)) {
      rowId += 1;
      ins.run(rowId, match[1]!.replace(/""/g, '"'));
      const n = Number((cnt.get(rowId) as { c: number }).c);
      del.run(rowId);
      tokens += n;
      maxPhrase = Math.max(maxPhrase, n);
    }
    return { tokens, maxPhrase };
  };

  return { measurePass, close: () => db.close() };
}

describe('ICU CJK segmentation, 2-pass/3-pass layered RRF, -F fixed mode & RBAC cache isolation', () => {
  const { makeStoreEnv: makeEnv } = useTempDirs('leaf-search-cjk-');

  it('supplements sparse fixed inbox hits at the UTF-16 boundary using the partial index', async (t) => {
    const { dbPath, tracesDir } = makeEnv();
    const db = openKernelDb(dbPath);
    const add = (body: string, extra = {}, indexed = true) => {
      const payload = JSON.stringify({ body, ...extra });
      const seq = Number(db.raw.prepare(`INSERT INTO inbox (sender_id, target_actor_id, kind, payload, created_at, deliver_at)
        VALUES ('user', 'root', 'message', ?, 1, 1)`).run(payload).lastInsertRowid);
      if (indexed) indexInboxInTx(db.raw, { seq, senderId: 'user', targetActorId: 'root', refId: null, kind: 'message', payload });
      return `inbox:${seq}`;
    };
    let crossing: string, repeated: string;
    try {
      const surrogatePad = '🌱'.repeat(INBOX_FTS_MAX_CHARS / 2 - 1);
      const asciiPad = 'a'.repeat(INBOX_FTS_MAX_CHARS);
      crossing = add(surrogatePad + '跨界检索');
      repeated = add('首尾同词' + asciiPad + '首尾同词');
      add(asciiPad + '跨界检索', { cc: 1 });
      // Padding on a short unindexed message must never trigger a tail hit.
      add('跨界检索', { padding: 'x'.repeat(INBOX_FTS_MAX_CHARS + 1024) }, false);
      add('a'.repeat(INBOX_FTS_MAX_CHARS - 4) + '跨界检索', {}, false);
      for (let n = 0; n < 31; n++) add(`短消息满额${n}`);
      const match = buildLexicalFtsQueryPlan('跨界检索', { fixed: true }).exactQuery!;
      assert.deepEqual(db.raw.prepare('SELECT rowid FROM inbox_fts_v2 WHERE inbox_fts_v2 MATCH ?').all(match), []);
    } finally {
      db.close();
    }

    const ctx = new ReadOnlyStoreContext({ dbPath, tracesDir });
    try {
      const queries = new SearchReadOnlyQueries(ctx);
      const prepare = t.mock.method(ctx.db, 'prepare');
      const tailQueries = () => prepare.mock.calls.map(c => c.arguments[0]).filter(sql => sql.includes('idx_inbox_fts_tail'));
      const fixed = (q: string) => queries.searchAsync(q, 10, 'inbox', { fixed: true });
      assert.equal((await fixed('短消息满额')).hits.length, 10);
      assert.deepEqual((await queries.searchAsync('检索', 10, 'inbox')).hits, []);
      assert.deepEqual((await queries.searchAsync('跨界检索', 10, 'inbox', { fixed: true, actorId: 'unknown' })).hits, []);
      assert.deepEqual(tailQueries(), []);
      const crossingRes = await fixed('跨界检索');
      assert.deepEqual(crossingRes.hits.map(h => h.id), [crossing]);
      assert.ok(crossingRes.hits[0]!.snippet.includes('跨界检索'));
      const plan = explainPlan(ctx.db, tailQueries()[0]!, ['跨界检索', 1000]).join('\n');
      assert.match(plan, /USING INDEX idx_inbox_fts_tail/);
      assert.doesNotMatch(plan, /TEMP B-TREE/);
      assert.deepEqual((await fixed('首尾同词')).hits.map(h => h.id), [repeated]);
    } finally {
      ctx.close();
    }
  });

  it('indexes >10,000-char main chat messages, issue replies, and notes for default non-fixed lexical search and highlights tail snippets', async () => {
    const { dbPath, tracesDir } = makeEnv();
    const db = openKernelDb(dbPath);
    const now = 1_785_000_000_000;
    let mainChatId = '';
    let issueReplyId = '';
    try {
      db.raw
        .prepare(`INSERT INTO actors (id, kind, name, status, updated_at) VALUES ('root', 'root', 'Root', 'idle', ?)`)
        .run(now);
      addIndexedIssue(db.raw, 'I77', 77, '发布评审讨论', '讨论各区域上线节奏。', now);

      const longMeetingBody = `${'会议纪要与背景材料说明，记录前置调研细节。'.repeat(500)}\n最终决定：撤销南岸上线 SOUTH_ROLLOUT_REVOKE_2026。`;
      const longReplyBody = `${'工单讨论背景与验收记录，逐项核对风险清单。'.repeat(500)}\n结论确认：拒绝青藤试点 QINGTENG_PILOT_REJECT_2026。`;
      assert.ok(longMeetingBody.length > 10_000);
      assert.ok(longReplyBody.length > 10_000);

      const mainPayload = JSON.stringify({ text: longMeetingBody });
      const mainSeq = Number(
        db.raw
          .prepare(
            `INSERT INTO inbox (sender_id, target_actor_id, kind, ref_id, payload, created_at, deliver_at)
             VALUES ('user', 'root', 'user_message', NULL, ?, ?, ?)`,
          )
          .run(mainPayload, now + 1, now + 1).lastInsertRowid,
      );
      indexInboxInTx(db.raw, {
        seq: mainSeq,
        senderId: 'user',
        targetActorId: 'root',
        refId: null,
        kind: 'user_message',
        payload: mainPayload,
      });
      mainChatId = `inbox:${mainSeq}`;

      const replyPayload = JSON.stringify({ text: longReplyBody });
      const replySeq = Number(
        db.raw
          .prepare(
            `INSERT INTO inbox (sender_id, target_actor_id, kind, ref_id, payload, created_at, deliver_at)
             VALUES ('user', 'root', 'issue_say', 'I77', ?, ?, ?)`,
          )
          .run(replyPayload, now + 2, now + 2).lastInsertRowid,
      );
      indexInboxInTx(db.raw, {
        seq: replySeq,
        senderId: 'user',
        targetActorId: 'root',
        refId: 'I77',
        kind: 'issue_say',
        payload: replyPayload,
      });
      issueReplyId = `inbox:${replySeq}`;

      const longNoteContent = `${'架构评审长记录内容说明。'.repeat(900)}\n归档决议：冻结灰度网关开关 FREEZE_CANARY_GATE_2026。`;
      assert.ok(longNoteContent.length > 10_000);
      const noteMeta = JSON.stringify({ content: longNoteContent });
      const noteRowid = Number(
        db.raw
          .prepare(
            `INSERT INTO messages_meta (id, actor_id, role, kind, summary, token_count, cost_cents, created_at, meta)
             VALUES ('note77', 'root', 'assistant', 'note', '长会议笔记', 100, 0, ?, ?)`,
          )
          .run(now + 3, noteMeta).lastInsertRowid,
      );
      indexMessageMetaInTx(db.raw, {
        rowid: noteRowid,
        id: 'note77',
        role: 'assistant',
        kind: 'note',
        actorId: 'root',
        summary: '长会议笔记',
        meta: noteMeta,
      });
    } finally {
      db.close();
    }

    const ctx = new ReadOnlyStoreContext({ dbPath, tracesDir });
    try {
      const queries = new SearchReadOnlyQueries(ctx);
      for (const [q, expectedId] of [
        ['撤销南岸上线', mainChatId],
        ['SOUTH_ROLLOUT_REVOKE_2026', mainChatId],
        ['拒绝青藤试点', issueReplyId],
        ['QINGTENG_PILOT_REJECT_2026', issueReplyId],
      ] as const) {
        const defaultInbox = await queries.searchAsync(q, 20, 'inbox');
        assert.deepEqual(defaultInbox.hits.map((h) => h.id), [expectedId], `default inbox search missed ${q}`);
        assert.ok(defaultInbox.hits[0]!.snippet.includes(q), `default inbox snippet missed ${q}: ${defaultInbox.hits[0]!.snippet}`);

        const consoleAll = await queries.searchAsync(q, 60, 'issues,messages,inbox,deliverables', { consoleFeed: true });
        const hit = consoleAll.hits.find((h) => h.id === expectedId);
        assert.ok(hit, `console default search missed ${q}`);
        assert.ok(hit.snippet.includes(q), `console snippet missed ${q}: ${hit.snippet}`);
      }

      for (const q of ['冻结灰度网关开关', 'FREEZE_CANARY_GATE_2026']) {
        const res = await queries.searchAsync(q, 20, 'messages');
        assert.deepEqual(res.hits.map((h) => h.id), ['note77'], `default messages search missed ${q}`);
        assert.ok(res.hits[0]!.snippet.includes(q), `default messages snippet missed ${q}: ${res.hits[0]!.snippet}`);
      }
    } finally {
      ctx.close();
    }
  });

  it('matches "语义召回 主动推荐" in Pass 1 (AND) and ranks it strictly above Pass 2 (OR) partial-match hits across scopes', async () => {
    const { dbPath, tracesDir } = makeEnv();
    const db = openKernelDb(dbPath);
    try {
      const now = 1_700_000_000_000;
      addIndexedIssue(db.raw, 'I3574', 3574, '搜索栈架构演进', 'Phase 2 采用推荐式语义/混合召回以及主动召回机制提升检索命中率。', now);
      addIndexedIssue(db.raw, 'I9001', 9001, '召回召回召回统计', '仅记录召回指标和召回日志，不含其他查询词。', now + 5000);

      const memMeta = JSON.stringify({
        pinned: true,
        systemPin: true,
        scope: 'global',
        topic: '召回笔记',
        content: '只提到召回两个字。',
      });
      const rMem = db.raw
        .prepare(
          `INSERT INTO messages_meta (id, actor_id, role, kind, summary, token_count, cost_cents, created_at, meta)
           VALUES ('mem-partial', 'root', 'assistant', 'note', '召回笔记 只提到召回两个字。', 10, 0, ?, ?)`,
        )
        .run(now + 6000, memMeta);
      indexMessageMetaInTx(db.raw, {
        rowid: Number(rMem.lastInsertRowid),
        id: 'mem-partial',
        role: 'assistant',
        kind: 'note',
        actorId: 'root',
        summary: '召回笔记 只提到召回两个字。',
        meta: memMeta,
      });
    } finally {
      db.close();
    }

    const storeCtx = new ReadOnlyStoreContext({ dbPath, tracesDir });
    try {
      const queries = new SearchReadOnlyQueries(storeCtx);
      const issueRes = await queries.searchAsync('语义召回 主动推荐', 10, 'issues');
      assert.deepEqual(issueRes.hits.map((h) => h.id), ['I3574', 'I9001']);
      assert.ok((issueRes.hits[0]!.score ?? 0) > (issueRes.hits[1]!.score ?? 0));
      assert.ok(issueRes.hits[0]!.snippet.includes('推荐式语义/混合召回'));

      const crossRes = await queries.searchAsync('语义召回 主动推荐', 10, 'issues,memories');
      assert.equal(crossRes.hits[0]!.id, 'I3574');
      assert.deepEqual(crossRes.hits.map((h) => h.id).sort(), ['I3574', 'I9001', 'mem-partial']);
      assert.ok((crossRes.hits[0]!.score ?? 0) > (crossRes.hits[1]!.score ?? 0));

      const fixedRes = await queries.searchAsync('语义召回 主动推荐', 10, 'issues', { fixed: true });
      assert.equal(fixedRes.hits.length, 0);
    } finally {
      storeCtx.close();
    }
  });

  it('matches "如何降低数据库频繁写入硬盘损耗" via Pass 2 native FTS5 bm25() OR fallback while -F remains strict literal', async () => {
    const { dbPath, tracesDir } = makeEnv();
    const db = openKernelDb(dbPath);
    try {
      const now = 1_700_000_000_000;
      addIndexedIssue(db.raw, 'I2680', 2680, 'SQLite WAL 写盘优化', '分析数据库高频写入导致硬盘写放大与 SSD 磨损，降低写盘流量。', now);
      addIndexedIssue(db.raw, 'I2681', 2681, '电池损耗观察', '记录本周设备损耗说明。', now + 2000);
      addIndexedIssue(db.raw, 'I2682', 2682, 'FAQ', '如何降低数据库频繁写入硬盘损耗的完整指南。', now - 1000);
    } finally {
      db.close();
    }

    const storeCtx = new ReadOnlyStoreContext({ dbPath, tracesDir });
    try {
      const queries = new SearchReadOnlyQueries(storeCtx);
      const res = await queries.searchAsync('如何降低数据库频繁写入硬盘损耗', 10, 'issues');
      assert.deepEqual(res.hits.map((h) => h.id), ['I2682', 'I2680', 'I2681']);
      assert.ok(res.hits[1]!.snippet.includes('数据库高频写入导致硬盘写放大'));

      const fixedRes = await queries.searchAsync('如何降低数据库频繁写入硬盘损耗', 10, 'issues', { fixed: true });
      assert.deepEqual(fixedRes.hits.map((h) => h.id), ['I2682']);
    } finally {
      storeCtx.close();
    }
  });

  it('enforces 3-pass layered RRF in SearchReadOnlyQueries: exact 3-char precision, zero-hit 3-char fallback, and >=4-char compound recall', async () => {
    const { dbPath, tracesDir } = makeEnv('leaf-i3634-fts-');
    const db = openKernelDb(dbPath);
    try {
      const now = 1_700_000_000_000;
      addIndexedIssue(db.raw, 'I1001', 1001, '工单状态机流转', '明确状态机的合法转换规则。', now + 100);
      addIndexedIssue(db.raw, 'I1002', 1002, '监控状态巡检', '这台机器目前状态稳定，运行良好。', now + 200);
      addIndexedIssue(db.raw, 'I1003', 1003, '工单负责人机制', '指定默认负责人自动接单。', now + 300);
      addIndexedIssue(db.raw, 'I1004', 1004, '客服负责接待', '外部人员来访由客服负责。', now + 400);
      addIndexedIssue(db.raw, 'I1005', 1005, '持球人交接', '当前持球人需在完成前更新状态。', now + 500);
      addIndexedIssue(db.raw, 'I1006', 1006, '支持全球人员', '面向全球多时区人员协作。', now + 600);
      addIndexedIssue(db.raw, 'I1007', 1007, '审批规则说明', '请先提交审批再进入下一流程。', now + 700);
      addIndexedIssue(db.raw, 'I2001', 2001, '工单字段总览', '列出全部工单字段定义。', now + 100);
      addIndexedIssue(db.raw, 'I2002', 2002, '工单列表视图', '支持在详情页展示自定义字段和排序条件。', now + 500);
      addIndexedIssue(db.raw, 'I2003', 2003, '工单归档策略', '仅讨论归档生命周期与清理任务。', now + 900);
    } finally {
      db.close();
    }

    const storeCtx = new ReadOnlyStoreContext({ dbPath, tracesDir });
    try {
      const queries = new SearchReadOnlyQueries(storeCtx);
      assert.deepEqual((await queries.searchAsync('状态机', 10, 'issues')).hits.map((h) => h.id), ['I1001']);
      assert.deepEqual((await queries.searchAsync('负责人', 10, 'issues')).hits.map((h) => h.id), ['I1003']);
      assert.deepEqual((await queries.searchAsync('持球人', 10, 'issues')).hits.map((h) => h.id), ['I1005']);
      assert.deepEqual((await queries.searchAsync('审批流', 10, 'issues')).hits.map((h) => h.id), ['I1007']);

      const compoundRes = await queries.searchAsync('工单字段', 10, 'issues');
      assert.equal(compoundRes.hits[0]!.id, 'I2001');
      assert.equal(compoundRes.hits[1]!.id, 'I2002');
      assert.ok((compoundRes.hits[0]!.score ?? 0) > (compoundRes.hits[1]!.score ?? 0));
      const orHit = compoundRes.hits.find((h) => h.id === 'I2003');
      assert.ok(orHit, 'Pass 3 OR fallback should still surface partial hits');
      assert.ok((compoundRes.hits[1]!.score ?? 0) > (orHit!.score ?? 0));

      const spacedRes = await queries.searchAsync('工单 字段', 10, 'issues');
      assert.deepEqual(new Set(spacedRes.hits.slice(0, 2).map((h) => h.id)), new Set(['I2001', 'I2002']));
    } finally {
      storeCtx.close();
    }
  });

  it('enforces upfront RBAC project & worker isolation identically on Pass 1 (AND) and Pass 2 (OR) fallback', async () => {
    const { dbPath, tracesDir } = makeEnv();
    const db = openKernelDb(dbPath);
    try {
      const now = 1_700_000_000_000;
      const insActor = db.raw.prepare(
        `INSERT INTO actors (id, kind, name, parent_id, project_id, status, updated_at)
         VALUES (?, ?, ?, ?, ?, 'idle', ?)`,
      );
      insActor.run('agent1', 'root', 'Root', null, null, now);
      insActor.run('proj1', 'worker', 'Project One', 'agent1', 'proj1', now);
      insActor.run('proj2', 'worker', 'Project Two', 'agent1', 'proj2', now);
      insActor.run('w1', 'worker', 'Worker One', 'proj1', 'proj1', now);
      insActor.run('w1-child', 'worker', 'Worker One Child', 'w1', 'proj1', now);
      insActor.run('w2', 'worker', 'Worker Two', 'proj1', 'proj1', now);
      insActor.run('w-proj2', 'worker', 'Project Two Worker', 'proj2', 'proj2', now);

      const insInbox = db.raw.prepare(
        `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, read_urgency, deliver_at, drained_at, created_at)
         VALUES (?, ?, 'issue_say', ?, ?, 'normal', ?, NULL, ?)`,
      );
      const addInbox = (target: string, sender: string, refId: string, text: string, ts: number) => {
        const r = insInbox.run(target, sender, refId, JSON.stringify({ text }), ts, ts);
        const seq = Number(r.lastInsertRowid);
        indexInboxInTx(db.raw, { seq, senderId: sender, targetActorId: target, refId, kind: 'issue_say', payload: { text } });
        return `inbox:${seq}`;
      };

      const rootInboxId = addInbox('agent1', 'user', 'I1', 'PRIVATE_ROOT_SECRET 数据库高频写入导致硬盘写放大与损耗', now + 1);
      const proj2InboxId = addInbox('w-proj2', 'proj2', 'I2', 'PRIVATE_PROJ2_SECRET 数据库高频写入导致硬盘写放大与损耗', now + 2);
      const w1InboxId = addInbox('w1', 'proj1', 'I3', 'PROJ1_W1_NOTE 数据库高频写入导致硬盘写放大', now + 3);
      const w1ChildInboxId = addInbox('w1-child', 'w1', 'I4', 'PROJ1_W1_CHILD 硬盘写入优化', now + 4);
      const w2InboxId = addInbox('w2', 'proj1', 'I5', 'PROJ1_W2_NOTE 硬盘损耗监控', now + 5);

      const insMsg = db.raw.prepare(
        `INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, trace_id, token_count, cost_cents, created_at, meta)
         VALUES (?, ?, NULL, 'assistant', 'say', '', NULL, 20, 0, ?, ?)`,
      );
      const addMsg = (id: string, actorId: string, content: string, ts: number) => {
        const r = insMsg.run(id, actorId, ts, JSON.stringify({ content }));
        indexMessageMetaInTx(db.raw, {
          rowid: Number(r.lastInsertRowid),
          id,
          actorId,
          role: 'assistant',
          kind: 'say',
          summary: '',
          meta: { content },
        });
      };
      addMsg('msg-root-secret', 'agent1', 'PRIVATE_ROOT_MSG 数据库高频写入导致硬盘写放大', now + 10);
      addMsg('msg-proj2-secret', 'w-proj2', 'PRIVATE_PROJ2_MSG 数据库高频写入导致硬盘写放大', now + 11);
      addMsg('msg-w1-ok', 'w1', 'PROJ1_W1_MSG 数据库高频写入导致硬盘写放大', now + 12);
      addMsg('msg-w2-ok', 'w2', 'PROJ1_W2_MSG 数据库硬盘写放大分析', now + 13);

      const storeCtx = new ReadOnlyStoreContext({ dbPath, tracesDir });
      try {
        const queries = new SearchReadOnlyQueries(storeCtx);
        const orQuery = '如何降低数据库频繁写入硬盘损耗';

        const rootIds = new Set((await queries.searchAsync(orQuery, 20, 'inbox,messages', { actorId: 'agent1' })).hits.map((h) => h.id));
        for (const id of [rootInboxId, proj2InboxId, w1InboxId, 'msg-root-secret', 'msg-proj2-secret']) {
          assert.ok(rootIds.has(id));
        }

        const proj1Ids = new Set((await queries.searchAsync(orQuery, 20, 'inbox,messages', { actorId: 'proj1' })).hits.map((h) => h.id));
        for (const id of [w1InboxId, w1ChildInboxId, w2InboxId, 'msg-w1-ok', 'msg-w2-ok', rootInboxId, proj2InboxId, 'msg-root-secret', 'msg-proj2-secret']) {
          assert.ok(proj1Ids.has(id));
        }

        const w1Ids = new Set((await queries.searchAsync(orQuery, 20, 'inbox,messages', { actorId: 'w1' })).hits.map((h) => h.id));
        for (const id of [w1InboxId, w1ChildInboxId, 'msg-w1-ok', w2InboxId, 'msg-w2-ok', rootInboxId, proj2InboxId]) {
          assert.ok(w1Ids.has(id));
        }

        assert.equal((await queries.searchAsync(orQuery, 20, 'inbox,messages', { actorId: '   ' })).hits.length, 0);
        assert.equal((await queries.searchAsync(orQuery, 20, 'inbox,messages', { actorId: 'ghost-actor' })).hits.length, 0);
      } finally {
        storeCtx.close();
      }
    } finally {
      db.close();
    }
  });

  it('B1 & NB1: isolates searchCache across actorId undefined vs empty-string and invalidates cache on actors mutations', async () => {
    const { dbPath, tracesDir } = makeEnv();
    const db = openKernelDb(dbPath);
    const now = 1_700_000_000_000;
    try {
      const insActor = db.raw.prepare(
        `INSERT INTO actors (id, kind, name, parent_id, project_id, status, updated_at)
         VALUES (?, ?, ?, ?, ?, 'idle', ?)`,
      );
      insActor.run('agent1', 'root', 'Root', null, null, now);
      insActor.run('proj1', 'worker', 'Project One', 'agent1', 'proj1', now);
      insActor.run('w-move', 'worker', 'Movable Worker', 'agent1', null, now);

      const insInbox = db.raw.prepare(
        `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, read_urgency, deliver_at, drained_at, created_at)
         VALUES (?, ?, 'issue_say', ?, ?, 'normal', ?, NULL, ?)`,
      );
      const addInbox = (target: string, sender: string, text: string, ts: number) => {
        const r = insInbox.run(target, sender, 'I1', JSON.stringify({ text }), ts, ts);
        indexInboxInTx(db.raw, {
          seq: Number(r.lastInsertRowid),
          senderId: sender,
          targetActorId: target,
          refId: 'I1',
          kind: 'issue_say',
          payload: { text },
        });
      };
      addInbox('agent1', 'user', 'cache_collision_alpha_token PRIVATE_ROOT_SECRET', now + 1);
      addInbox('agent1', 'user', 'cache_collision_beta_token PRIVATE_ROOT_SECRET', now + 2);
      addInbox('w-move', 'user', 'actor_wm_reparent_token worker private payload', now + 3);

      const storeCtx = new ReadOnlyStoreContext({ dbPath, tracesDir });
      try {
        const queries = new SearchReadOnlyQueries(storeCtx);
        assert.equal((await queries.searchAsync('cache_collision_alpha_token', 20, 'inbox')).hits.length, 1);
        assert.equal((await queries.searchAsync('cache_collision_alpha_token', 20, 'inbox', { actorId: '' })).hits.length, 0);

        assert.equal((await queries.searchAsync('cache_collision_beta_token', 20, 'inbox', { actorId: '' })).hits.length, 0);
        assert.equal((await queries.searchAsync('cache_collision_beta_token', 20, 'inbox')).hits.length, 1);

        assert.equal((await queries.searchAsync('actor_wm_reparent_token', 20, 'inbox', { actorId: 'w-late-reg' })).hits.length, 0);
        insActor.run('w-late-reg', 'worker', 'Late Registered Worker', 'proj1', 'proj1', now + 10_000);
        assert.equal((await queries.searchAsync('actor_wm_reparent_token', 20, 'inbox', { actorId: 'w-late-reg' })).hits.length, 1);
      } finally {
        storeCtx.close();
      }
    } finally {
      db.close();
    }
  });
});

describe('removed_from_source deliverables filtering in SearchReadOnlyQueries', () => {
  const { makeStoreEnv: makeEnv } = useTempDirs('leaf-i3714-removed-deliv-');

  it('excludes removed_from_source = 1 deliverables across FTS5, 1-hop graph expansion, and searchAsync while preserving includeInvalidated and restore', async () => {
    const { dir, dbPath, tracesDir } = makeEnv();
    const sockPath = path.join(dir, 'kernel.sock');
    const oldDraft = path.join(dir, 'old-draft-v1.html');
    const finalReport = path.join(dir, 'final-report-v2.html');

    fs.writeFileSync(oldDraft, '<!doctype html><html><body><h1>Draft Report</h1><p>UniqueRetiredTokenAlpha714 shared_deliv_family_714</p></body></html>', 'utf8');
    fs.writeFileSync(finalReport, '<!doctype html><html><body><h1>Final Report</h1><p>UniqueActiveTokenBeta714 shared_deliv_family_714</p></body></html>', 'utf8');

    const isoEnv: NodeJS.ProcessEnv = { LEAF_DATA_DIR: dir, LEAF_STATE_DB: dbPath, LEAF_TRACES_DIR: tracesDir, LEAF_KERNEL_SOCK: sockPath };
    const db = openKernelDb(dbPath, { env: isoEnv });
    const server = new KernelServer(db, { socketPath: sockPath, tracesDir, dataDir: dir, env: isoEnv, authToken: null, groupCommitMs: 2 });
    await server.start();
    const client = new KernelClient(sockPath, { env: isoEnv, authToken: null });
    await client.connect();

    try {
      await client.request({ op: 'actor.upsert', actor: { id: 'agent1', kind: 'root', name: 'Master', status: 'idle', workDir: dir } });
      await client.request({
        op: 'issue.create',
        issue: {
          id: 'I7140',
          title: 'Deliverable Retirement Spec UniqueIssueAnchor714',
          body: `Initial draft ![[${oldDraft}]]`,
          exposeToOwner: true,
          status: 'doing',
        },
      });

      const roCtx = new ReadOnlyStoreContext({ dbPath, tracesDir });
      try {
        const ro = new SearchReadOnlyQueries(roCtx);
        assert.equal((await ro.searchAsync('UniqueRetiredTokenAlpha714', 10, 'deliverables')).hits.length, 1);

        await new Promise((r) => setTimeout(r, 10));
        await client.request({
          op: 'issue.update',
          issue: {
            id: 'I7140',
            title: 'Deliverable Retirement Spec UniqueIssueAnchor714',
            body: `Finalized report ![[${finalReport}]]`,
          },
        });

        const retiredRow = db.raw.prepare(`SELECT removed_from_source FROM deliverables WHERE file_path = ?`).get(oldDraft) as { removed_from_source: number } | undefined;
        assert.equal(retiredRow?.removed_from_source, 1);

        const tempRetired = db.raw.prepare(`SELECT invalid_at FROM search_temporal WHERE entity_kind = 'deliverable' AND entity_id = ?`).get(oldDraft) as { invalid_at: number | null } | undefined;
        assert.ok(tempRetired && tempRetired.invalid_at !== null, 'search_temporal.invalid_at must be set on retire');

        db.raw.prepare(`UPDATE search_temporal SET invalid_at = NULL WHERE entity_kind = 'deliverable' AND entity_id = ?`).run(oldDraft);
        db.raw.prepare(`UPDATE search_edges SET invalid_at = NULL WHERE src_kind = 'deliverable' AND src_id = ?`).run(oldDraft);

        assert.equal((await ro.searchAsync('UniqueRetiredTokenAlpha714', 10, 'deliverables')).hits.length, 0);
        assert.deepEqual((await ro.searchAsync('shared_deliv_family_714', 10, 'deliverables')).hits.map((h) => h.file_path), [finalReport]);

        const globalRes = await ro.searchAsync('UniqueIssueAnchor714', 20, 'issues,deliverables');
        const globalDelivPaths = globalRes.hits.filter((h) => h.kind === 'deliverable').map((h) => h.file_path);
        assert.ok(!globalDelivPaths.includes(oldDraft));
        assert.ok(globalDelivPaths.includes(finalReport));

        assert.equal((await ro.searchAsync('UniqueRetiredTokenAlpha714', 10, 'deliverables', { includeInvalidated: true })).hits[0]?.file_path, oldDraft);

        await client.request({
          op: 'issue.update',
          issue: { id: 'I7140', body: `Compare ![[${oldDraft}]] and ![[${finalReport}]]` },
        });
        assert.equal((await ro.searchAsync('UniqueRetiredTokenAlpha714', 10, 'deliverables')).hits[0]?.file_path, oldDraft);
      } finally {
        roCtx.close();
      }
    } finally {
      client.close();
      await server.close();
      db.close();
    }
  });

  it('excludes removed_from_source = 1 on single-token and multi-token LIKE fallbacks and stays compatible with pre-Wave-15 schemas', async () => {
    const { dbPath, tracesDir } = makeEnv('leaf-i3714-like-fallback-');
    const now = 1_770_000_000_000;

    const kdb = openKernelDb(dbPath);
    try {
      kdb.inTransaction(() => {
        kdb.raw.exec(`DROP TRIGGER IF EXISTS trg_deliverables_fts_v3_ad; DROP TABLE IF EXISTS deliverables_fts_v3;`);
        const ins = kdb.raw.prepare(
          `INSERT INTO deliverables
            (source_kind, source_id, file_n, file_path, file_name, file_format, file_role, message_id, from_actor, at, from_feed, title, human_exposed_at, removed_from_source)
           VALUES ('issue', 'I7141', ?, ?, ?, 'html', 'embed', 'body:I7141', 'agent1', ?, 0, ?, ?, ?)`,
        );
        ins.run(0, '/docs/retired-like-draft.html', 'retired-like-draft.html', now, 'OrphanLikeAlpha MultiTokenZeta', now, 1);
        ins.run(1, '/docs/active-like-report.html', 'active-like-report.html', now + 10, 'ActiveLikeBeta MultiTokenZeta', now + 10, 0);
      });
    } finally {
      kdb.close();
    }

    const roCtx = new ReadOnlyStoreContext({ dbPath, tracesDir });
    try {
      const ro = new SearchReadOnlyQueries(roCtx);
      assert.equal((await ro.searchAsync('OrphanLikeAlpha', 10, 'deliverables')).hits.length, 0);
      assert.deepEqual((await ro.searchAsync('MultiTokenZeta', 10, 'deliverables')).hits.map((h) => h.file_path), ['/docs/active-like-report.html']);
      assert.equal((await ro.searchAsync('OrphanLikeAlpha MultiTokenZeta', 10, 'deliverables')).hits.length, 0);
      assert.deepEqual((await ro.searchAsync('ActiveLikeBeta MultiTokenZeta', 10, 'deliverables')).hits.map((h) => h.file_path), ['/docs/active-like-report.html']);
      assert.deepEqual(
        (await ro.searchAsync('OrphanLikeAlpha MultiTokenZeta', 10, 'deliverables', { includeInvalidated: true })).hits.map((h) => h.file_path),
        ['/docs/retired-like-draft.html'],
      );
    } finally {
      roCtx.close();
    }

    const legacyEnv = makeEnv('leaf-i3714-legacy-');
    const legacySeed = openKernelDb(legacyEnv.dbPath);
    try {
      legacySeed.raw.exec(`
        DROP TRIGGER IF EXISTS trg_deliverables_fts_v3_ad;
        DROP TRIGGER IF EXISTS trg_deliverables_search_graph_ad;
        DROP TRIGGER IF EXISTS trg_deliverables_context_embeddings_ad;
        DROP TABLE IF EXISTS deliverables_fts_v3;
        DROP TABLE IF EXISTS deliverables;
        CREATE TABLE deliverables (
          source_kind TEXT NOT NULL, source_id TEXT NOT NULL, file_n INTEGER NOT NULL,
          file_path TEXT NOT NULL, file_name TEXT NOT NULL, file_format TEXT NOT NULL,
          file_role TEXT NOT NULL DEFAULT 'link', message_id TEXT NOT NULL DEFAULT '',
          from_actor TEXT NOT NULL DEFAULT 'root', at INTEGER NOT NULL DEFAULT 0,
          from_feed INTEGER NOT NULL DEFAULT 0, title TEXT NOT NULL DEFAULT '',
          PRIMARY KEY (source_kind, source_id, file_n)
        );
      `);
      legacySeed.raw
        .prepare(
          `INSERT INTO deliverables
            (source_kind, source_id, file_n, file_path, file_name, file_format, file_role, message_id, from_actor, at, from_feed, title)
           VALUES ('issue', 'I100', 0, '/docs/legacy-pre-wave15.md', 'legacy-pre-wave15.md', 'md', 'link', 'body:I100', 'agent1', ?, 0, 'LegacyPreWave15Title')`,
        )
        .run(now);
    } finally {
      legacySeed.close();
    }

    const legacyCtx = new ReadOnlyStoreContext({ dbPath: legacyEnv.dbPath, tracesDir: legacyEnv.tracesDir });
    try {
      const legacyRo = new SearchReadOnlyQueries(legacyCtx);
      assert.deepEqual((await legacyRo.searchAsync('LegacyPreWave15Title', 10, 'deliverables')).hits.map((h) => h.file_path), ['/docs/legacy-pre-wave15.md']);
    } finally {
      legacyCtx.close();
    }
  });

  it('promotes canonical FTS body to surviving active comment row when exposed body row is retired', async () => {
    const { dir, dbPath, tracesDir } = makeEnv('leaf-i3714-dual-source-');
    const sockPath = path.join(dir, 'kernel.sock');
    const sharedFile = path.join(dir, 'shared-body-comment.html');
    fs.writeFileSync(sharedFile, '<!doctype html><html><body><h1>Shared Report</h1><p>UniqueDualSourceBodyToken714</p></body></html>', 'utf8');

    const isoEnv: NodeJS.ProcessEnv = { LEAF_DATA_DIR: dir, LEAF_STATE_DB: dbPath, LEAF_TRACES_DIR: tracesDir, LEAF_KERNEL_SOCK: sockPath };
    const db = openKernelDb(dbPath, { env: isoEnv });
    const server = new KernelServer(db, { socketPath: sockPath, tracesDir, dataDir: dir, env: isoEnv, authToken: null, groupCommitMs: 2 });
    await server.start();
    const client = new KernelClient(sockPath, { env: isoEnv, authToken: null });
    await client.connect();

    try {
      await client.request({ op: 'actor.upsert', actor: { id: 'agent1', kind: 'root', name: 'Master', status: 'idle', workDir: dir } });
      await client.request({
        op: 'issue.create',
        issue: { id: 'I7142', title: 'Dual source deliverable survival', body: `Body link ![[${sharedFile}]]`, exposeToOwner: true, status: 'doing' },
      });
      await client.request({
        op: 'inbox.post',
        message: { targetActorId: 'user', senderId: 'agent1', kind: 'issue_say', refId: 'I7142', payload: { text: `Comment also links [[${sharedFile}]]` } },
      });
      await client.request({
        op: 'issue.update',
        issue: { id: 'I7142', body: 'Body link removed; comment link still active' },
      });

      const roCtx = new ReadOnlyStoreContext({ dbPath, tracesDir });
      try {
        const ro = new SearchReadOnlyQueries(roCtx);
        assert.deepEqual((await ro.searchAsync('UniqueDualSourceBodyToken714', 10, 'deliverables')).hits.map((h) => h.file_path), [sharedFile]);
      } finally {
        roCtx.close();
      }
    } finally {
      client.close();
      await server.close();
      db.close();
    }
  });
});

describe('bounded pathological search query normalization, multi-phrase budget & strict -F literal contracts', () => {
  const { makeStoreEnv } = useTempDirs('leaf-search-bounds-');

  function createHostileSearchDb() {
    const { dir, dbPath, tracesDir } = makeStoreEnv('leaf-i3740-hostile-db-');
    const db = openKernelDb(dbPath);
    try {
      const now = Date.now();
      const bigBody = 'a.'.repeat(60_000);
      db.raw.exec('BEGIN IMMEDIATE');
      for (let i = 1; i <= 200; i += 1) {
        const id = `I${i}`;
        let title = `Regular issue ${i}`;
        let body = `Standard issue body ${i} discussing telemetry pipeline and scheduler queues.`;
        if (i <= 3) {
          title = `Hostile payload issue ${i}`;
          body = bigBody;
        } else if (i === 4) {
          title = 'Distributed consensus Raft leader election';
          body = 'Detailed analysis of Raft log replication, heartbeat quorum, snapshot compaction, and leader lease stability.';
        } else if (i === 5) {
          title = '工单状态机设计规范';
          body = '定义工单流转状态机、自定义扩展字段以及双时态检索守卫条件。';
        } else if (i === 6) {
          title = 'Multi-token English coverage benchmark';
          body = 'alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi rho sigma tau upsilon phi chi psi omega';
        }
        addIndexedIssue(db.raw, id, i, title, body, now - i * 1000, 2);
      }
      db.raw.exec('COMMIT');
    } finally {
      db.close();
    }
    return { dir, dbPath, tracesDir };
  }

  it('preserves exact English & CJK recall while bounding 10KB pathological and multi-phrase queries', async () => {
    const { dbPath, tracesDir } = createHostileSearchDb();
    const roCtx = new ReadOnlyStoreContext({ dbPath, tracesDir });
    const ftsOracle = createRealFtsTokenOracle();
    try {
      const queries = new SearchReadOnlyQueries(roCtx);

      const enRes = await queries.searchAsync('Distributed consensus Raft leader election', 10, 'issues');
      assert.equal(enRes.hits[0]?.id, 'I4');
      assert.ok(enRes.hits[0]!.snippet.includes('Raft'));

      const twentyFourWordQuery =
        'alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi rho sigma tau upsilon phi chi psi omega';
      assert.equal((await queries.searchAsync(twentyFourWordQuery, 10, 'issues')).hits[0]?.id, 'I6');

      const cjkExact = await queries.searchAsync('工单状态机', 10, 'issues');
      assert.equal(cjkExact.hits[0]?.id, 'I5');
      assert.ok(cjkExact.hits[0]!.snippet.includes('状态机'));
      assert.equal((await queries.searchAsync('工单字段', 10, 'issues')).hits[0]?.id, 'I5');

      const hostileQuery = 'a.'.repeat(5000);
      const hostilePlan = buildLexicalFtsQueryPlan(hostileQuery);
      assert.equal(hostilePlan.exactQuery, '"a"');
      assert.equal(hostilePlan.broadenedQuery, null);
      assert.equal(hostilePlan.orQuery, null);

      assert.equal(ftsOracle.measurePass(buildLexicalFtsQueryPlan(`"${hostileQuery}"`).exactQuery).tokens, MAX_FTS_PHRASE_TOKENS);
      assert.equal(ftsOracle.measurePass(buildLexicalFtsQueryPlan(hostileQuery, { fixed: true }).exactQuery).tokens, MAX_FTS_PHRASE_TOKENS);

      const assertBounded = async (label: string, fn: () => Promise<{ hits: Array<{ id: string }> }>, expectIds?: string[]) => {
        const t0 = performance.now();
        const c0 = process.cpuUsage();
        const res = await fn();
        const cpu = process.cpuUsage(c0);
        const cpuMs = (cpu.user + cpu.system) / 1000;
        const dt = performance.now() - t0;
        if (expectIds) {
          assert.deepEqual(new Set(res.hits.map((h) => h.id)), new Set(expectIds));
        } else {
          assert.equal(res.hits.length, 3);
        }
        assert.ok(cpuMs < 1000, `${label} took cpu=${cpuMs.toFixed(2)}ms wall=${dt.toFixed(2)}ms (expected < 1000ms)`);
      };

      await assertBounded('issues', () => queries.searchAsync(hostileQuery, 20, 'issues'), ['I1', 'I2', 'I3']);
      await assertBounded('all', () => queries.searchAsync(hostileQuery, 20));
      const cAsync0 = process.cpuUsage();
      const hostileAsync = await queries.searchAsync(hostileQuery, 20, 'issues,messages,memories,inbox,deliverables');
      const cAsync = process.cpuUsage(cAsync0);
      assert.equal(hostileAsync.hits.length, 3);
      assert.ok((cAsync.user + cAsync.system) / 1000 < 1000);
      await assertBounded('comma', () => queries.searchAsync('a,'.repeat(5000), 20, 'issues'));
      await assertBounded('quoted', () => queries.searchAsync(`"${hostileQuery}"`, 20, 'issues'));
      await assertBounded('fixed', () => queries.searchAsync(hostileQuery, 20, 'issues', { fixed: true }));
      await assertBounded('dots LIKE', () => queries.searchAsync('.'.repeat(5000), 20, 'issues'), []);

      const runs = Array.from({ length: 40 }, (_, i) => 'a.'.repeat(63 - i).slice(0, -1));
      const commaUnderscoreRuns = Array.from({ length: 24 }, (_, i) => `${'a,'.repeat(61 - i)}a_x${i}`);
      const camelApostropheRuns = Array.from({ length: 24 }, (_, i) => `a'${'a\''.repeat(59 - i)}aYy${i}`);
      const thaiMarkHostile = 'a\u0E31'.repeat(1000);
      const loneCombiningMarkHostile = `a${' \u0301'.repeat(200)}`;
      const multiPhraseCases: Array<{ label: string; q: string; expectHits: number; fixed?: boolean }> = [
        { label: 'unquoted dot fan-out', q: runs.join(' '), expectHits: 3 },
        { label: 'quoted dot fan-out', q: runs.map((r) => `"${r}"`).join(' '), expectHits: 3 },
        { label: 'unquoted comma fan-out', q: runs.map((r) => r.replaceAll('.', ',')).join(' '), expectHits: 3 },
        { label: 'prefix dash* fan-out', q: runs.map((r) => `${r.replaceAll('.', '-')}*`).join(' '), expectHits: 3 },
        { label: 'identifier-split comma+_x fan-out', q: commaUnderscoreRuns.join(' '), expectHits: 3 },
        { label: 'identifier-split camelCase+apostrophe fan-out', q: camelApostropheRuns.join(' '), expectHits: 3 },
        { label: 'Thai non-diacritic Mn split (default)', q: thaiMarkHostile, expectHits: 3 },
        { label: 'Thai non-diacritic Mn split (--fixed)', q: thaiMarkHostile, expectHits: 0, fixed: true },
        { label: 'lone combining mark Mn (default)', q: loneCombiningMarkHostile, expectHits: 3 },
        { label: 'lone combining mark Mn (--fixed)', q: loneCombiningMarkHostile, expectHits: 0, fixed: true },
      ];
      for (const { label, q, expectHits, fixed } of multiPhraseCases) {
        const plan = buildLexicalFtsQueryPlan(q, fixed ? { fixed: true } : undefined);
        const passCap = fixed ? MAX_FTS_PHRASE_TOKENS : MAX_FTS_TOTAL_PHRASE_TOKENS;
        for (const pass of [plan.exactQuery, plan.broadenedQuery, plan.zeroHitBroadenedQuery, plan.orQuery]) {
          const stats = ftsOracle.measurePass(pass);
          assert.ok(stats.maxPhrase <= MAX_FTS_PHRASE_TOKENS, `${label} maxPhrase=${stats.maxPhrase}`);
          assert.ok(stats.tokens <= passCap, `${label} tokens=${stats.tokens} > ${passCap}`);
        }
        const tMp0 = performance.now();
        const cMp0 = process.cpuUsage();
        const mpRes = await queries.searchAsync(q, 20, 'issues', fixed ? { fixed: true } : undefined);
        const cMp = process.cpuUsage(cMp0);
        const mpCpuMs = (cMp.user + cMp.system) / 1000;
        assert.equal(mpRes.hits.length, expectHits, `${label} hit count mismatch`);
        assert.ok(mpCpuMs < 1000, `${label} exceeded 1000ms (cpu=${mpCpuMs.toFixed(2)}ms wall=${(performance.now() - tMp0).toFixed(2)}ms)`);
      }
    } finally {
      ftsOracle.close();
      roCtx.close();
    }
  });

  it('A: preserves repeated-token LIKE fallback recall for punctuation and unmigrated non-FTS DBs', async () => {
    const { dbPath, tracesDir } = makeStoreEnv('leaf-i3740-like-dup-');
    const db = openKernelDb(dbPath);
    try {
      const now = Date.now();
      addIndexedIssue(db.raw, 'I1', 1, 'Arrow transition', 'state A --> state B and flag --force', now - 1000, 2);
      addIndexedIssue(db.raw, 'I2', 2, 'CLI separator', 'pass -- before positional args with foo token', now - 2000, 2);
      addIndexedIssue(db.raw, 'I3', 3, 'Ellipsis note', 'loading... please wait', now - 3000, 2);
    } finally {
      db.close();
    }

    const roCtx = new ReadOnlyStoreContext({ dbPath, tracesDir });
    try {
      const queries = new SearchReadOnlyQueries(roCtx);
      const hitIds = async (q: string) => new Set((await queries.searchAsync(q, 20, 'issues')).hits.map((h) => h.id));
      assert.deepEqual(await hitIds('--'), new Set(['I1', 'I2']));
      assert.deepEqual(await hitIds('-- --'), new Set(['I1', 'I2']));
      assert.deepEqual(await hitIds('...'), new Set(['I3']));
      assert.deepEqual(await hitIds('... ...'), new Set(['I3']));
      assert.deepEqual(await hitIds('-->'), new Set(['I1']));
      assert.deepEqual(await hitIds('--> -->'), new Set(['I1']));
    } finally {
      roCtx.close();
    }

    const legacyDb = openKernelDb(dbPath);
    try {
      legacyDb.raw.exec('DROP TABLE issues_fts_v2');
    } finally {
      legacyDb.close();
    }

    const legacyRoCtx = new ReadOnlyStoreContext({ dbPath, tracesDir });
    try {
      const legacyQueries = new SearchReadOnlyQueries(legacyRoCtx);
      assert.deepEqual((await legacyQueries.searchAsync('foo foo', 20, 'issues')).hits.map((h) => h.id), ['I2']);
      assert.deepEqual((await legacyQueries.searchAsync('foo '.repeat(500), 20, 'issues')).hits.map((h) => h.id), ['I2']);
    } finally {
      legacyRoCtx.close();
    }
  });

  it('bounds buildDeliverableSnippet against pathological 5000-token non-matching queries (no O(Q*N) blowup)', () => {
    const bigExcerpt = 'lorem ipsum dolor sit amet '.repeat(1200);
    const hostileMultiTokenQuery = Array.from({ length: 5000 }, (_, i) => `miss${i}`).join(' ');
    const t0 = performance.now();
    const snippet = buildDeliverableSnippet(bigExcerpt, '/nonexistent/deliverable.md', hostileMultiTokenQuery, '');
    const dt = performance.now() - t0;
    assert.ok(snippet.length > 0);
    assert.ok(dt < 500, `buildDeliverableSnippet took ${dt.toFixed(2)}ms (expected < 500ms)`);
  });

  it('-F rejects separator-confused paths (compact@handoff vs compact-handoff), long >64-token Chinese tail mismatches, Porter stems, and preserves truncation flags', async () => {
    const { dir, dbPath, tracesDir } = makeStoreEnv('leaf-i4119-');
    const db = openKernelDb(dbPath);
    const now = 1_770_000_000_000;
    const cjk76Prefix =
      '工作区绑定机制在创建或复用独立分支时需要严格记录基础提交哈希并校验路径边界避免把其他目录误认为托管工作树同时在回放历史记录时保持字段一致与状态完整';
    assert.ok([...cjk76Prefix].length >= 70, 'prefix must exceed 64 CJK chars');
    const realTail = '并且落盘校验通过';
    const fakeTail = '并不存在的尾词';
    const longExactOver2048 = `${'段落甲乙丙丁'.repeat(350)}核心终点标记`;
    assert.ok(longExactOver2048.length > 2048);

    const delivFile = path.join(dir, 'report-compact.md');
    fs.writeFileSync(delivFile, 'This report documents compact-handoff only, never at-sign.\n', 'utf8');

    try {
      addIndexedIssue(db.raw, 'I3822', 3822, '工作区绑定回归', `${cjk76Prefix}${realTail}`, now - 10_000, 2);
      addIndexedIssue(db.raw, 'I3823', 3823, '超长精确文本', `前置说明 ${longExactOver2048} 后置说明`, now - 9_000, 2);
      addIndexedIssue(db.raw, 'I4100', 4100, 'Hyphen path note', 'Use docs/compact-handoff.md and run fast checks.', now - 8_000, 2);
      addIndexedIssue(db.raw, 'I4101', 4101, 'Slash path note', 'Use docs/compact/handoff.md in pipeline.', now - 7_000, 2);
      addIndexedIssue(db.raw, 'I4102', 4102, 'Space phrase note', 'Trigger compact handoff cleanly.', now - 6_000, 2);
      addIndexedIssue(db.raw, 'I4103', 4103, 'Running check', 'The worker is running fast now.', now - 5_000, 2);

      const rIb = db.raw
        .prepare(`INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, deliver_at, created_at) VALUES ('agent1', 'user', 'issue_say', 'I4100', ?, ?, ?)`)
        .run(JSON.stringify({ text: 'check compact-handoff path' }), now - 4_000, now - 4_000);
      indexInboxInTx(db.raw, { seq: Number(rIb.lastInsertRowid), senderId: 'user', targetActorId: 'agent1', refId: 'I4100', kind: 'issue_say', payload: { text: 'check compact-handoff path' } });

      const noteMeta = JSON.stringify({ content: 'see compact-handoff spec', systemPin: true, scope: 'global' });
      const rNote = db.raw
        .prepare(`INSERT INTO messages_meta (id, actor_id, role, kind, summary, token_count, cost_cents, created_at, meta) VALUES ('note1', 'agent1', 'assistant', 'note', 'see compact-handoff spec', 10, 0, ?, ?)`)
        .run(now - 3_000, noteMeta);
      indexMessageMetaInTx(db.raw, { rowid: Number(rNote.lastInsertRowid), id: 'note1', actorId: 'agent1', role: 'assistant', kind: 'note', summary: 'see compact-handoff spec', meta: noteMeta });

      const rDeliv = db.raw
        .prepare(
          `INSERT INTO deliverables (source_kind, source_id, file_n, file_path, file_name, file_format, file_role, message_id, from_actor, at, from_feed, title, content_excerpt)
           VALUES ('issue', 'I4100', 1, ?, 'report-compact.md', 'markdown', 'report', 'm1', 'agent1', ?, 0, 'Compact Handoff Report', 'This report documents compact-handoff only.')`,
        )
        .run(delivFile, now - 2_000);
      indexDeliverableInTx(db.raw, {
        rowid: Number(rDeliv.lastInsertRowid),
        sourceKind: 'issue',
        sourceId: 'I4100',
        fileN: 1,
        fromActor: 'agent1',
        title: 'Compact Handoff Report',
        fileName: 'report-compact.md',
        filePath: delivFile,
      });
    } finally {
      db.close();
    }

    const roCtx = new ReadOnlyStoreContext({ dbPath, tracesDir });
    try {
      const queries = new SearchReadOnlyQueries(roCtx);
      assert.deepEqual((await queries.searchAsync('compact@handoff', 20, 'issues', { fixed: true })).hits, []);
      assert.equal((await queries.searchAsync('compact@handoff', 20, 'issues', { fixed: true })).truncated, false);
      const atResAll = await queries.searchAsync('compact@handoff', 20, 'issues,inbox,memories,deliverables,messages', { fixed: true });
      assert.deepEqual(atResAll.hits, []);
      assert.equal(atResAll.truncated, false);

      const dashRes = await queries.searchAsync('compact-handoff', 20, 'issues', { fixed: true });
      assert.deepEqual(dashRes.hits.map((h) => h.id), ['I4100']);
      assert.equal(dashRes.truncated, false);

      assert.deepEqual((await queries.searchAsync(`${cjk76Prefix}${fakeTail}`, 20, 'issues', { fixed: true })).hits, []);
      assert.deepEqual((await queries.searchAsync(`${cjk76Prefix}${realTail}`, 20, 'issues', { fixed: true })).hits.map((h) => h.id), ['I3822']);

      assert.deepEqual((await queries.searchAsync(longExactOver2048, 20, 'issues', { fixed: true })).hits.map((h) => h.id), ['I3823']);
      assert.deepEqual((await queries.searchAsync(`${longExactOver2048}额外尾词`, 20, 'issues', { fixed: true })).hits, []);

      assert.deepEqual((await queries.searchAsync('running fast', 20, 'issues', { fixed: true })).hits.map((h) => h.id), ['I4103']);
    } finally {
      roCtx.close();
    }

    const db2 = openKernelDb(dbPath);
    try {
      db2.inTransaction(() => addIndexedIssue(db2.raw, 'I4199', 4199, 'Exact at-sign', 'literal compact@handoff match', now, 2));
    } finally {
      db2.close();
    }

    const roCtx2 = new ReadOnlyStoreContext({ dbPath, tracesDir });
    try {
      const hitAt = await new SearchReadOnlyQueries(roCtx2).searchAsync('compact@handoff', 20, 'issues', { fixed: true });
      assert.deepEqual(hitAt.hits.map((h) => h.id), ['I4199']);
      assert.equal(hitAt.truncated, false);
    } finally {
      roCtx2.close();
    }

    const db3 = openKernelDb(dbPath);
    try {
      db3.inTransaction(() => {
        for (let i = 5000; i < 6050; i += 1) {
          addIndexedIssue(db3.raw, `I${i}`, i, `Noise ${i}`, 'prefix compact-handoff suffix', now - i, 2);
        }
      });
    } finally {
      db3.close();
    }

    const roCtx3 = new ReadOnlyStoreContext({ dbPath, tracesDir });
    try {
      const saturated = await new SearchReadOnlyQueries(roCtx3).searchAsync('compact#handoff', 20, 'issues', { fixed: true });
      assert.deepEqual(saturated.hits, []);
      assert.equal(saturated.truncated, true, 'must set truncated=true when FTS candidate cap is hit');
    } finally {
      roCtx3.close();
    }

    const dbNoFts = openKernelDb(dbPath);
    try {
      dbNoFts.raw.exec('DROP TABLE issues_fts_v2');
    } finally {
      dbNoFts.close();
    }

    const roCtxNoFts = new ReadOnlyStoreContext({ dbPath, tracesDir });
    try {
      const queriesNoFts = new SearchReadOnlyQueries(roCtxNoFts);
      assert.deepEqual((await queriesNoFts.searchAsync('Hyphen checks', 20, 'issues', { fixed: true })).hits, []);
      assert.deepEqual((await queriesNoFts.searchAsync('compact@handoff', 20, 'issues', { fixed: true })).hits.map((h) => h.id), ['I4199']);
    } finally {
      roCtxNoFts.close();
    }
  });

  it('handles 5,100 rows with 2026 epoch ms timestamps without ERR_OUT_OF_RANGE in RO watermarks & search', async () => {
    const { dir, dbPath, tracesDir, rw } = createFullStoreFixture('leaf-search-p0-1-');
    try {
      const baseTs = 1_776_000_000_000; // 5100 * 1.776e12 = 9.0576e15 > Number.MAX_SAFE_INTEGER (9.007e15)
      rw.exec('BEGIN');
      const insIssue = rw.prepare(
        `INSERT INTO issues (id, num, title, body, status, priority, created_at, updated_at, meta)
         VALUES (?, ?, ?, ?, 'todo', 2, ?, ?, '{}')`,
      );
      const insMem = rw.prepare(
        `INSERT INTO messages_meta (id, actor_id, role, kind, summary, created_at, meta)
         VALUES (?, 'root', 'system', 'note', ?, ?, ?)`,
      );
      const insDeliv = rw.prepare(
        `INSERT INTO deliverables (source_kind, source_id, file_n, file_path, file_name, file_format, at, title, content_mtime)
         VALUES ('issue', ?, 0, ?, ?, 'md', ?, ?, ?)`,
      );
      for (let i = 1; i <= 5100; i += 1) {
        const ts = baseTs + i;
        insIssue.run(`I${i}`, i, i === 5100 ? 'OverflowNeedle issue' : `Issue ${i}`, `Body ${i}`, ts, ts);
        insMem.run(
          `mem${i}`,
          `Topic ${i}`,
          ts,
          JSON.stringify({
            systemPin: true,
            scope: 'global',
            topic: `Topic ${i}`,
            content: `Memory content ${i}`,
          }),
        );
        insDeliv.run(`I${i}`, `docs/f${i}.md`, `f${i}.md`, ts, `Title ${i}`, ts);
      }
      rw.exec('COMMIT');

      const ctx = new ReadOnlyStoreContext({ dbPath, tracesDir });
      try {
        const searchRo = new SearchReadOnlyQueries(ctx);
        const res1 = await searchRo.searchAsync('OverflowNeedle', 10, 'issues');
        assert.equal(res1.hits.length, 1);
        assert.equal(res1.hits[0]?.id, 'I5100');

        // Mutating an older row's updated_at (same max_ts & count) must still refresh lexical results
        rw.prepare(`UPDATE issues SET title = 'UpdatedNeedle', updated_at = ? WHERE id = 'I1'`).run(baseTs + 500);
        const res2 = await searchRo.searchAsync('UpdatedNeedle', 10, 'issues');
        assert.equal(res2.hits.length, 1);
        assert.equal(res2.hits[0]?.id, 'I1');
      } finally {
        ctx.close();
      }
    } finally {
      rw.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('SearchReadOnlyQueries paginates past offset 2000 and marks truncated: true honestly at the hard offset cap', async () => {
    const { dir, dbPath, tracesDir, rw } = createFullStoreFixture('leaf-search-p1-19-');
    try {
      rw.exec('BEGIN');
      const ins = rw.prepare(
        `INSERT INTO issues (id, num, title, body, status, priority, created_at, updated_at, meta)
         VALUES (?, ?, ?, ?, 'todo', 2, ?, ?, '{}')`,
      );
      for (let i = 1; i <= 2050; i += 1) {
        ins.run(`I${i}`, i, `pagcaptest issue ${i}`, 'body', 1_700_000_000_000 + i, 1_700_000_000_000 + i);
      }
      rw.exec('COMMIT');

      const ctx = new ReadOnlyStoreContext({ dbPath, tracesDir });
      try {
        const searchRo = new SearchReadOnlyQueries(ctx);
        const pageAt1980 = searchRo.search('pagcaptest', 20, 'issues', { cursor: 'f1980t0' });
        assert.equal(pageAt1980.hits.length, 20);
        assert.equal(pageAt1980.truncated, true);
        assert.ok(typeof pageAt1980.next === 'string' && pageAt1980.next.startsWith('f2000t'));

        const pageAt2000 = searchRo.search('pagcaptest', 20, 'issues', { cursor: pageAt1980.next! });
        assert.equal(pageAt2000.hits.length, 20);
        assert.equal(pageAt2000.truncated, true);
        assert.ok(typeof pageAt2000.next === 'string' && pageAt2000.next.startsWith('f2020t'));

        const pageAt2040 = searchRo.search('pagcaptest', 20, 'issues', { cursor: 'f2040t0' });
        assert.equal(pageAt2040.hits.length, 10);
        assert.equal(pageAt2040.truncated, false);
        assert.equal(pageAt2040.next, null);

        const atCapSync = searchRo.search('pagcaptest', 20, 'issues', { cursor: 'f20000t0' });
        assert.equal(atCapSync.hits.length, 0);
        assert.equal(atCapSync.next, null);
        assert.equal(atCapSync.truncated, true);
        assert.ok(Array.isArray(atCapSync.warnings) && atCapSync.warnings.length > 0);

        const pastCapSync = searchRo.search('pagcaptest', 20, 'issues', { cursor: 'f25000t0' });
        assert.equal(pastCapSync.hits.length, 0);
        assert.equal(pastCapSync.next, null);
        assert.equal(pastCapSync.truncated, true);

        const asyncAt2000 = await searchRo.searchAsync('pagcaptest', 20, 'issues', { cursor: 'f2000t0' });
        assert.equal(asyncAt2000.hits.length, 20);
        assert.equal(asyncAt2000.truncated, true);
        assert.ok(typeof asyncAt2000.next === 'string' && asyncAt2000.next.startsWith('f2020t'));

        const atCapAsync = await searchRo.searchAsync('pagcaptest', 20, 'issues', { cursor: 'f20000t0' });
        assert.equal(atCapAsync.hits.length, 0);
        assert.equal(atCapAsync.next, null);
        assert.equal(atCapAsync.truncated, true);
      } finally {
        ctx.close();
      }
    } finally {
      rw.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('supplements >256K messages_meta pure CJK -F tail hits via idx_messages_fts_tail and redacts secrets on FTS index write', async (t) => {
    const dir = fs.mkdtempSync(path.join('/tmp', 'leaf-cjk-tail-'));
    const dbPath = path.join(dir, 'state.db');
    const tracesDir = path.join(dir, 'traces');
    fs.mkdirSync(tracesDir, { recursive: true });
    try {
      const db = openKernelDb(dbPath);
      const now = 1_780_000_000_000;
      const rawSecret = 'sk-proj-' + 'fixture' + 'SecretTokenValue9876543210ABCDEF';
      try {
        db.raw
          .prepare(
            `INSERT INTO actors (id, kind, name, status, updated_at)
             VALUES ('root', 'root', 'Root', 'idle', ?)`,
          )
          .run(now);
        const insMsg = db.raw.prepare(
          `INSERT INTO messages_meta (id, actor_id, role, kind, summary, token_count, cost_cents, created_at, meta)
           VALUES (?, 'root', ?, ?, ?, 100, 0, ?, ?)`,
        );
        const addMsg = (
          id: string,
          role: string,
          kind: string,
          summary: string,
          metaObj: Record<string, unknown>,
          ts: number,
          indexed = true,
        ) => {
          const meta = JSON.stringify(metaObj);
          const rowid = Number(insMsg.run(id, role, kind, summary, ts, meta).lastInsertRowid);
          if (indexed) {
            indexMessageMetaInTx(db.raw, { rowid, id, role, kind, actorId: 'root', summary, meta });
          }
        };

        const pad = 'a'.repeat(MESSAGES_META_FTS_CONTENT_MAX_CHARS + 512);
        const summaryPad = 'a'.repeat(MESSAGES_META_FTS_SUMMARY_MAX_CHARS + 512);
        const crossingPad = '🌱'.repeat(MESSAGES_META_FTS_CONTENT_MAX_CHARS / 2 - 1);
        addMsg('note60', 'assistant', 'note', '长笔记', { content: `${pad} 星际跃迁坐标 TAIL_ASCII_NOTE_NEEDLE_60` }, now + 1);
        addMsg(
          'note61',
          'assistant',
          'note',
          '置顶长记忆',
          { systemPin: true, scope: 'global', content: `${pad} 深空脉冲导航 TAIL_ASCII_PIN_NEEDLE_61` },
          now + 2,
        );
        addMsg('compact62', 'assistant', 'compact', '压缩交接', { content: `${pad} 折跃边界交接 TAIL_ASCII_COMPACT_NEEDLE_62` }, now + 3);
        addMsg('msg_301', 'assistant', 'assistant', '长回复', { content: `${pad} 量子纠缠校准 TAIL_ASCII_MSG_NEEDLE_301` }, now + 4);
        addMsg('note63', 'assistant', 'note', `${summaryPad} 摘要尾部锚点`, {}, now + 5);
        addMsg('note64', 'assistant', 'note', '跨界测试', { content: `${crossingPad}跨界笔记词` }, now + 6);
        // Unindexed short content with >256K unrelated JSON padding must NEVER trigger a false tail hit.
        addMsg('note65', 'assistant', 'note', '短笔记', { content: '星际跃迁坐标', padding: 'x'.repeat(MESSAGES_META_FTS_CONTENT_MAX_CHARS + 1024) }, now + 7, false);
        // Secret redaction defense-in-depth in indexMessageMetaInTx
        addMsg(
          'note66',
          'assistant',
          'note',
          `配置审计 OPENAI_API_KEY=${rawSecret} 保留可搜锚点`,
          { content: `凭证泄露防线 ${rawSecret} 保留可搜锚点` },
          now + 8,
        );

        // Verify >8 KiB CJK tail needles are genuinely absent from the truncated FTS5 prefix
        const matchTail = buildLexicalFtsQueryPlan('星际跃迁坐标', { fixed: true }).exactQuery!;
        assert.deepEqual(
          db.raw.prepare('SELECT rowid FROM messages_meta_fts_v2 WHERE messages_meta_fts_v2 MATCH ?').all(matchTail),
          [],
        );
        // Verify secret token was redacted before entering messages_meta_fts_v2
        const secretFtsPlan = buildLexicalFtsQueryPlan(rawSecret, { fixed: true }).exactQuery!;
        assert.deepEqual(
          db.raw.prepare('SELECT rowid FROM messages_meta_fts_v2 WHERE messages_meta_fts_v2 MATCH ?').all(secretFtsPlan),
          [],
          'raw secret must never be indexed into messages_meta_fts_v2',
        );
        const benignFtsPlan = buildLexicalFtsQueryPlan('保留可搜锚点', { fixed: true }).exactQuery!;
        assert.equal(
          db.raw.prepare('SELECT rowid FROM messages_meta_fts_v2 WHERE messages_meta_fts_v2 MATCH ?').all(benignFtsPlan).length,
          1,
          'benign text adjacent to redacted secret must remain indexed in messages_meta_fts_v2',
        );
      } finally {
        db.close();
      }

      const ctx = new ReadOnlyStoreContext({ dbPath, tracesDir });
      try {
        const queries = new SearchReadOnlyQueries(ctx);
        const prepare = t.mock.method(ctx.db, 'prepare');
        const tailQueries = () =>
          prepare.mock.calls.map((c) => c.arguments[0]).filter((sql) => sql.includes('idx_messages_fts_tail'));

        // Unknown actor must fail closed without touching tail index
        assert.deepEqual((await queries.searchAsync('星际跃迁坐标', 10, 'messages', { fixed: true, actorId: 'unknown' })).hits, []);
        assert.deepEqual(tailQueries(), []);

        // Pure CJK -F matches >8 KiB notes, systemPin memories, compact handoffs, assistant messages, >4 KiB summaries, and boundary-straddling phrases
        assert.deepEqual(
          (await queries.searchAsync('星际跃迁坐标', 10, 'messages', { fixed: true })).hits.map((h) => h.id),
          ['note60'],
        );
        assert.deepEqual(
          (await queries.searchAsync('TAIL_ASCII_NOTE_NEEDLE_60', 10, 'messages', { fixed: true })).hits.map((h) => h.id),
          ['note60'],
        );
        assert.deepEqual(
          (await queries.searchAsync('深空脉冲导航', 10, 'memories', { fixed: true })).hits.map((h) => h.id),
          ['note61'],
        );
        assert.deepEqual(
          (await queries.searchAsync('深空脉冲导航', 10, 'messages', { fixed: true })).hits.map((h) => h.id),
          ['note61'],
        );
        assert.deepEqual(
          (await queries.searchAsync('折跃边界交接', 10, 'messages', { fixed: true })).hits.map((h) => h.id),
          ['compact62'],
        );
        assert.deepEqual(
          (await queries.searchAsync('量子纠缠校准', 10, 'messages', { fixed: true })).hits.map((h) => h.id),
          ['msg_301'],
        );
        assert.deepEqual(
          (await queries.searchAsync('TAIL_ASCII_MSG_NEEDLE_301', 10, 'messages', { fixed: true })).hits.map((h) => h.id),
          ['msg_301'],
        );
        assert.deepEqual(
          (await queries.searchAsync('摘要尾部锚点', 10, 'messages', { fixed: true })).hits.map((h) => h.id),
          ['note63'],
        );
        assert.deepEqual(
          (await queries.searchAsync('跨界笔记词', 10, 'messages', { fixed: true })).hits.map((h) => h.id),
          ['note64'],
        );

        // Verify query plan uses partial index idx_messages_fts_tail with zero TEMP B-TREE
        const capturedTailSql = tailQueries()[0]!;
        assert.ok(capturedTailSql, 'expected fixed CJK tail query against idx_messages_fts_tail');
        const plan = explainPlan(ctx.db, capturedTailSql, ['星际跃迁坐标', '星际跃迁坐标', 1000]).join('\n');
        assert.match(plan, /USING INDEX idx_messages_fts_tail/);
        assert.doesNotMatch(plan, /TEMP B-TREE/);
      } finally {
        ctx.close();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('excludes cancelled inbox payloads and stale FTS rows across lexical search, fixed-string search, and FTS rebuild', async () => {
    assert.equal(inboxFtsSourceText('user_message', { text: 'recalled draft', cancelled: true }), '');
    assert.equal(inboxFtsSourceText('user_message', { text: 'recalled numeric', cancelled: 1 }), '');
    assert.equal(inboxFtsSourceText('message', { text: 'cancelled sched', _schedule: { cancelled: true } }), '');
    assert.equal(inboxFtsSourceText('message', { text: 'cancelled sched numeric', _schedule: { cancelled: 1 } }), '');
    assert.equal(inboxFtsSourceText('user_message', { text: 'live message' }), 'live message');

    const dir = fs.mkdtempSync(path.join(process.env.TMPDIR ?? '/tmp', 'leaf-cancelled-inbox-fts-'));
    const dbPath = path.join(dir, 'state.db');
    const tracesDir = path.join(dir, 'traces');
    fs.mkdirSync(tracesDir, { recursive: true });
    const now = Date.now();
    try {
      const db = openKernelDb(dbPath);
      let cancelledSeq = 0;
      let schedCancelledSeq = 0;
      let preDueCancelledSeq = 0;
      let liveSeq = 0;
      try {
        db.raw
          .prepare(`INSERT INTO actors (id, kind, name, status, updated_at) VALUES ('root', 'root', 'Master', 'idle', ?)`)
          .run(now);
        const ins = db.raw.prepare(
          `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, deliver_at, drained_at, created_at)
           VALUES ('root', 'user', 'user_message', NULL, ?, ?, ?, ?)`,
        );
        cancelledSeq = Number(
          ins.run(JSON.stringify({ text: 'stale cancelled needle alpha', cancelled: true }), now, now, now).lastInsertRowid,
        );
        schedCancelledSeq = Number(
          ins.run(JSON.stringify({ text: 'stale schedule needle beta', _schedule: { cancelled: true } }), now, now, now)
            .lastInsertRowid,
        );
        preDueCancelledSeq = Number(
          ins.run(JSON.stringify({ text: 'stale predue needle gamma' }), now + 60_000, now + 1_000, now).lastInsertRowid,
        );
        liveSeq = Number(
          ins.run(JSON.stringify({ text: 'authoritative live needle delta' }), now, now, now).lastInsertRowid,
        );

        // Simulate legacy/stale FTS5 entries left behind before write-time deletion existed
        const insFts = db.raw.prepare(
          `INSERT INTO inbox_fts_v2 (rowid, sender_id, target_actor_id, ref_id, kind, text) VALUES (?, 'user', 'root', '', 'user_message', ?)`,
        );
        insFts.run(cancelledSeq, 'stale cancelled needle alpha');
        insFts.run(schedCancelledSeq, 'stale schedule needle beta');
        insFts.run(preDueCancelledSeq, 'stale predue needle gamma');
        insFts.run(liveSeq, 'authoritative live needle delta');
      } finally {
        db.close();
      }

      const roCtx = new ReadOnlyStoreContext({ dbPath, tracesDir });
      try {
        const queries = new SearchReadOnlyQueries(roCtx);
        // Even with stale inbox_fts_v2 entries still present, candidate SQL filters out cancelled rows
        assert.deepEqual((await queries.searchAsync('stale cancelled needle alpha', 10, 'inbox')).hits, []);
        assert.deepEqual((await queries.searchAsync('stale cancelled needle alpha', 10, 'inbox', { fixed: true })).hits, []);
        assert.deepEqual((await queries.searchAsync('stale schedule needle beta', 10, 'inbox')).hits, []);
        assert.deepEqual((await queries.searchAsync('stale predue needle gamma', 10, 'inbox')).hits, []);
        assert.deepEqual(
          (await queries.searchAsync('authoritative live needle delta', 10, 'inbox')).hits.map((h) => h.id),
          [`inbox:${liveSeq}`],
        );
      } finally {
        roCtx.close();
      }

      const db2 = openKernelDb(dbPath);
      try {
        db2.inTransaction(() => {
          rebuildAllSearchIndexesInTx(db2.raw);
        });
        const indexedRowids = (
          db2.raw.prepare(`SELECT rowid FROM inbox_fts_v2 ORDER BY rowid ASC`).all() as Array<{ rowid: number }>
        ).map((r) => Number(r.rowid));
        assert.deepEqual(indexedRowids, [liveSeq]);
      } finally {
        db2.close();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('windowed inbox_fts_v2 avoids pre-LIMIT inbox joins, preserves recall past >300 filtered matches, and enforces unicode-escaped JSON exclusions', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-windowed-inbox-fts-'));
    const dbPath = path.join(dir, 'state.db');
    const tracesDir = path.join(dir, 'traces');
    fs.mkdirSync(tracesDir, { recursive: true });
    try {
      const db = openKernelDb(dbPath);
      const now = Date.now();
      const liveConsoleSeqs: number[] = [];
      let escapedCcSeq = 0;
      let escapedCancelledSeq = 0;
      try {
        db.inTransaction(() => {
          db.raw
            .prepare(`INSERT INTO actors (id, kind, name, status, updated_at) VALUES ('root', 'root', 'Master', 'idle', ?), ('w1', 'worker', 'Worker', 'idle', ?)`)
            .run(now, now);
          const ins = db.raw.prepare(
            `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, deliver_at, drained_at, created_at)
             VALUES (?, ?, ?, NULL, ?, ?, ?, ?)`,
          );
          const insFts = db.raw.prepare(
            `INSERT INTO inbox_fts_v2 (rowid, sender_id, target_actor_id, ref_id, kind, text) VALUES (?, ?, ?, '', ?, ?)`,
          );
          // Seed 350 high-BM25 internal worker messages (excluded by consoleFeed)
          for (let i = 0; i < 350; i++) {
            const text = 'windowprobe windowprobe windowprobe internal chatter ' + i;
            const seq = Number(
              ins.run('root', 'w1', 'message', JSON.stringify({ text }), now - i, now - i, now - i).lastInsertRowid,
            );
            insFts.run(seq, 'w1', 'root', 'message', text);
          }
          // Seed 50 stale cancelled rows in FTS (excluded by inboxBaseWhereSql)
          for (let i = 0; i < 50; i++) {
            const text = 'windowprobe windowprobe windowprobe cancelled ' + i;
            const seq = Number(
              ins.run('root', 'user', 'user_message', JSON.stringify({ text, cancelled: true }), now - i, now - i, now - i)
                .lastInsertRowid,
            );
            insFts.run(seq, 'user', 'root', 'user_message', text);
          }
          // Seed unicode-escaped JSON keys (`\u0063c` -> "cc", `\u0063ancelled` -> "cancelled")
          escapedCcSeq = Number(
            ins.run('root', 'user', 'user_message', '{"text":"windowprobe escapedcc","\\u0063c":1}', now, now, now)
              .lastInsertRowid,
          );
          insFts.run(escapedCcSeq, 'user', 'root', 'user_message', 'windowprobe escapedcc');
          escapedCancelledSeq = Number(
            ins.run('root', 'user', 'user_message', '{"text":"windowprobe escapedcancel","\\u0063ancelled":1}', now, now, now)
              .lastInsertRowid,
          );
          insFts.run(escapedCancelledSeq, 'user', 'root', 'user_message', 'windowprobe escapedcancel');

          // Seed 5 lower-BM25 console-visible rows (must still be found past the 350+ filtered rows!)
          for (let i = 0; i < 5; i++) {
            const text = 'Long background context paragraph '.repeat(6) + ' windowprobe console live ' + i;
            const seq = Number(
              ins.run('user', 'root', 'message', JSON.stringify({ text }), now - 5000 - i, now - 5000 - i, now - 5000 - i)
                .lastInsertRowid,
            );
            insFts.run(seq, 'root', 'user', 'message', text);
            liveConsoleSeqs.push(seq);
          }
        });
      } finally {
        db.close();
      }

      const roCtx = new ReadOnlyStoreContext({ dbPath, tracesDir });
      try {
        // Verify EXPLAIN QUERY PLAN executes pure FTS5 inside the coroutine before LEFT JOIN inbox
        for (const filterSql of [inboxBaseWhereSql('ib'), consoleFeedInboxSearchFilterSql('ib')]) {
          const plan = (
            roCtx.db
              .prepare(`EXPLAIN QUERY PLAN ${buildWindowedInboxFtsSql(filterSql)}`)
              .all('"windowprobe"', 128, 0) as Array<{ detail: string }>
          )
            .map((r) => r.detail)
            .join('\n');
          assert.match(plan, /inbox_fts_v2 VIRTUAL TABLE INDEX/i, plan);
          assert.match(plan, /SEARCH ib USING INTEGER PRIMARY KEY \(rowid=\?\) LEFT-JOIN/i, plan);
          assert.doesNotMatch(plan, /\bSCAN\s+(?:TABLE\s+)?inbox\b/i, plan);
        }

        const queries = new SearchReadOnlyQueries(roCtx);
        // consoleFeed must look past the 350 worker rows + 50 cancelled rows + 2 escaped rows and return all 5 live rows
        const consoleRes = await queries.searchAsync('windowprobe', 20, 'inbox', { consoleFeed: true });
        const consoleIds = new Set(consoleRes.hits.map((h) => h.id));
        for (const seq of liveConsoleSeqs) {
          assert.equal(consoleIds.has(`inbox:${seq}`), true, `expected console hit inbox:${seq}`);
        }
        assert.equal(consoleIds.has(`inbox:${escapedCcSeq}`), false, 'unicode-escaped cc must be excluded');
        assert.equal(consoleIds.has(`inbox:${escapedCancelledSeq}`), false, 'unicode-escaped cancelled must be excluded');

        // General search must also exclude unicode-escaped cc and cancelled rows
        const escapedCcRes = await queries.searchAsync('escapedcc', 10, 'inbox');
        assert.deepEqual(escapedCcRes.hits, []);
        const escapedCancelRes = await queries.searchAsync('escapedcancel', 10, 'inbox');
        assert.deepEqual(escapedCancelRes.hits, []);
      } finally {
        roCtx.close();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('offloadDbSearch worker matches synchronous results, refreshes on schema changes, honors AbortSignal, and cleans up on close()', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-search-worker-'));
    const dbPath = path.join(dir, 'state.db');
    const tracesDir = path.join(dir, 'traces');
    fs.mkdirSync(tracesDir, { recursive: true });
    try {
      const kdb = openKernelDb(dbPath);
      const now = Date.now();
      try {
        kdb.inTransaction(() => {
          kdb.raw
            .prepare(`INSERT INTO actors (id, kind, name, status, updated_at) VALUES ('root', 'root', 'Master', 'idle', ?)`)
            .run(now);
          const issueRow = kdb.raw
            .prepare(
              `INSERT INTO issues (id, num, title, body, status, priority, created_at, updated_at)
               VALUES ('I1', 1, 'Worker Offload Alpha', 'Async thread verification body', 'doing', 2, ?, ?)`,
            )
            .run(now, now);
          indexIssueInTx(kdb.raw, {
            rowid: Number(issueRow.lastInsertRowid),
            id: 'I1',
            title: 'Worker Offload Alpha',
            body: 'Async thread verification body',
          });
          const inboxRow = kdb.raw
            .prepare(
              `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, deliver_at, drained_at, created_at)
               VALUES ('user', 'root', 'message', 'I1', ?, ?, ?, ?)`,
            )
            .run(JSON.stringify({ text: 'Offload worker delivered reply alpha' }), now, now, now);
          indexInboxInTx(kdb.raw, {
            seq: Number(inboxRow.lastInsertRowid),
            senderId: 'root',
            targetActorId: 'user',
            refId: 'I1',
            kind: 'message',
            payload: JSON.stringify({ text: 'Offload worker delivered reply alpha' }),
            isNew: true,
          });
        });
      } finally {
        kdb.close();
      }

      const roCtx = new ReadOnlyStoreContext({ dbPath, tracesDir });
      const syncQueries = new SearchReadOnlyQueries(roCtx, { offloadDbSearch: false });
      const offloadedQueries = new SearchReadOnlyQueries(roCtx, { offloadDbSearch: true });
      try {
        const [syncRes, offloadedRes] = await Promise.all([
          syncQueries.searchAsync('Offload', 10, 'issues,inbox', { consoleFeed: true }),
          offloadedQueries.searchAsync('Offload', 10, 'issues,inbox', { consoleFeed: true }),
        ]);
        assert.deepEqual(
          offloadedRes.hits.map((h) => `${h.kind}:${h.id}`),
          syncRes.hits.map((h) => `${h.kind}:${h.id}`),
        );
        assert.ok(offloadedRes.hits.some((h) => h.kind === 'issue' && h.id === 'I1'));
        assert.ok(offloadedRes.hits.some((h) => h.kind === 'inbox'));

        // Pre-aborted signal returns empty cleanly
        const ac = new AbortController();
        ac.abort();
        const abortedRes = await offloadedQueries.searchAsync('Offload', 10, 'issues,inbox', { signal: ac.signal });
        assert.deepEqual(abortedRes.hits, []);

        // Schema change (dropping inbox_fts_v2) is picked up by the worker via PRAGMA schema_version -> LIKE fallback
        const writer = openKernelDb(dbPath);
        try {
          writer.raw.exec('DROP TABLE inbox_fts_v2;');
        } finally {
          writer.close();
        }
        const afterSchemaDrop = await offloadedQueries.searchAsync('delivered reply alpha', 10, 'inbox');
        assert.ok(afterSchemaDrop.hits.some((h) => h.kind === 'inbox'), 'worker must fall back to LIKE after FTS drop');
      } finally {
        offloadedQueries.close();
        syncQueries.close();
        roCtx.close();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
