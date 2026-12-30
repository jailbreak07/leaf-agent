import { queryActiveDeliverables } from '../../store/src/index.ts';
import { searchHits } from './search-hits.ts';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it, mock } from 'node:test';
import { extractCleanHtmlText, ReadOnlyStoreContext, SearchReadOnlyQueries } from '../../store/src/index.ts';
import {
  FTS5_LEXICAL_V2_SENTINEL,
  GroupCommitQueue,
  indexDeliverableInTx,
  indexMessageMetaInTx,
  KernelClient,
  KernelServer,
  openKernelDb,
  SCHEMA_VERSION,
} from '../src/index.ts';
import {
  isIssueHumanExposed,
  stripCodeFromMarkdown,
  syncIssueDeliverablesInTx,
} from '../src/store/deliverables-backfill.ts';
import {
  flushPendingDeliverableBodies,
  getPendingDeliverableBodyCount,
  preExtractDeliverableBodyFromDisk,
  preExtractDeliverableBodyFromDiskAsync,
  readBoundedUtf8File,
  rebuildAllSearchIndexesInTx,
} from '../src/store/search-index-writer.ts';
import { makeTmpDir, seedRootActor } from './helpers.ts';
import { assertFtsIntegrity } from './helpers/fixtures.ts';

describe('FTS5 lexical indexes for deliverables (v3) and messages_meta (v2)', () => {
  it('keeps SCHEMA_VERSION >= 4 and creates deliverables_fts_v3 + messages_meta_fts_v2 tables + pure-SQL AFTER DELETE triggers on fresh DB', () => {
    const dir = makeTmpDir();
    const db = openKernelDb(path.join(dir, 'state.db'));
    try {
      assert.ok(SCHEMA_VERSION >= 4);
      const userVersion = Number(
        (db.raw.prepare('PRAGMA user_version').get() as { user_version: number }).user_version,
      );
      assert.equal(userVersion, SCHEMA_VERSION);

      const tables = new Set(
        (
          db.raw
            .prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`)
            .all() as Array<{ name: string }>
        ).map((r) => r.name),
      );
      assert.ok(tables.has('deliverables_fts_v3'), 'deliverables_fts_v3 must exist');
      assert.ok(tables.has('messages_meta_fts_v2'), 'messages_meta_fts_v2 must exist');
      assert.ok(!tables.has('deliverables_fts_v2'), 'obsolete deliverables_fts_v2 must not exist');
      assert.ok(!tables.has('deliverables_fts'), 'legacy trigram deliverables_fts must not exist');
      assert.ok(!tables.has('messages_meta_fts'), 'legacy trigram messages_meta_fts must not exist');

      const triggers = new Set(
        (
          db.raw
            .prepare(`SELECT name FROM sqlite_master WHERE type = 'trigger'`)
            .all() as Array<{ name: string }>
        ).map((r) => r.name),
      );
      for (const trg of ['trg_deliverables_fts_v3_ad', 'trg_messages_meta_fts_v2_ad']) {
        assert.ok(triggers.has(trg), `Trigger ${trg} must exist`);
      }
      assert.ok(!triggers.has('trg_deliverables_fts_v2_ad'), 'obsolete trg_deliverables_fts_v2_ad must not exist');

      assertFtsIntegrity(db.raw, 'deliverables_fts_v3');
      assertFtsIntegrity(db.raw, 'messages_meta_fts_v2');
    } finally {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('syncs INSERT, UPDATE, DELETE, and INSERT OR REPLACE on deliverables_fts_v3 with CJK, English, and BM25', () => {
    const dir = makeTmpDir();
    const db = openKernelDb(path.join(dir, 'state.db'));
    try {
      const now = Date.now();
      const ins = db.raw.prepare(
        `INSERT INTO deliverables
          (source_kind, source_id, file_n, file_path, file_name, file_format, file_role, message_id, from_actor, at, from_feed, title)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );

      const addDeliv = (
        sourceKind: string,
        sourceId: string,
        fileN: number,
        filePath: string,
        fileName: string,
        fileFormat: string,
        fileRole: string,
        messageId: string,
        fromActor: string,
        at: number,
        fromFeed: number,
        title: string,
      ) => {
        const res = ins.run(
          sourceKind,
          sourceId,
          fileN,
          filePath,
          fileName,
          fileFormat,
          fileRole,
          messageId,
          fromActor,
          at,
          fromFeed,
          title,
        );
        indexDeliverableInTx(db.raw, {
          rowid: Number(res.lastInsertRowid),
          sourceKind,
          sourceId,
          fileN,
          filePath,
          fileName,
          fromActor,
          title,
        });
      };

      addDeliv(
        'issue',
        'I601',
        0,
        'docs/arch/架构防腐-核心规范.md',
        '架构防腐-核心规范.md',
        'md',
        'link',
        'body:I601',
        'arch-lead',
        now + 1,
        0,
        '架构防腐体系与架构防腐检查清单',
      );
      addDeliv(
        'issue',
        'I4002',
        0,
        'docs/notes/weekly-summary-2026.md',
        'weekly-summary-2026.md',
        'md',
        'link',
        'body:I4002',
        'worker-beta',
        now + 2,
        0,
        '本周工程周报包含若干常规发布记录与少量架构防腐讨论以及杂项任务列表说明',
      );
      addDeliv(
        'inbox',
        '501',
        0,
        'plugins/feishu/飞书插件_100%_pstack.ts',
        '飞书插件_100%_pstack.ts',
        'other',
        'embed',
        'inbox:501',
        'feishu-bot',
        now + 3,
        1,
        '飞书插件 pstack boundary 诊断报告',
      );

      // CJK FTS5 with BM25 ranking
      const archHits = searchHits(db, 'deliverables', '架构防腐');
      assert.equal(archHits.length, 2);
      assert.equal(archHits[0]!.source_id, 'I601', 'higher BM25 match should rank first');
      assert.equal(archHits[1]!.source_id, 'I4002');

      // Limit respected
      assert.equal(searchHits(db, 'deliverables', '架构防腐', 1).length, 1);

      // CJK + English queries across indexed columns (including 2-char CJK directly via FTS5!)
      assert.equal(searchHits(db, 'deliverables', '飞书插件').length, 1);
      assert.equal(searchHits(db, 'deliverables', '飞书插件')[0]!.source_id, '501');
      assert.equal(searchHits(db, 'deliverables', 'pstack').length, 1);
      assert.equal(searchHits(db, 'deliverables', 'boundary').length, 1);
      assert.equal(searchHits(db, 'deliverables', 'I601').length, 1);
      assert.equal(searchHits(db, 'deliverables', 'arch-lead').length, 1);
      assert.equal(searchHits(db, 'deliverables', '防腐').length, 2);
      assert.equal(searchHits(db, 'deliverables', '飞书').length, 1);
      assert.equal(searchHits(db, 'deliverables', '100%').length, 1);
      assert.equal(searchHits(db, 'deliverables', '100%')[0]!.source_id, '501');
      assert.equal(searchHits(db, 'deliverables', '   ').length, 0);

      // UPDATE + indexDeliverableInTx keeps FTS5 v2 in sync
      db.raw
        .prepare(
          `UPDATE deliverables
           SET title = '全新分布式调度边界白皮书', file_name = 'scheduler-boundary.md'
           WHERE source_kind = 'issue' AND source_id = 'I4002'`,
        )
        .run();
      indexDeliverableInTx(db.raw, {
        sourceKind: 'issue',
        sourceId: 'I4002',
        fileN: 0,
        filePath: 'docs/notes/weekly-summary-2026.md',
        fileName: 'scheduler-boundary.md',
        fromActor: 'worker-beta',
        title: '全新分布式调度边界白皮书',
      });
      assert.equal(searchHits(db, 'deliverables', '架构防腐').length, 1);
      assert.equal(searchHits(db, 'deliverables', '分布式调度').length, 1);
      assert.equal(searchHits(db, 'deliverables', 'boundary').length, 2);
      assertFtsIntegrity(db.raw, 'deliverables_fts_v3');

      // INSERT OR REPLACE fires AFTER DELETE trigger + new rowid index update cleanly
      const replRes = db.raw
        .prepare(
          `INSERT OR REPLACE INTO deliverables
            (source_kind, source_id, file_n, file_path, file_name, file_format, file_role, message_id, from_actor, at, from_feed, title)
           VALUES ('inbox', '501', 0, 'plugins/feishu/飞书插件_100%_pstack.ts', '飞书插件_v2.ts', 'other', 'embed', 'inbox:501', 'feishu-bot', ?, 1, '飞书插件新版诊断')`,
        )
        .run(now + 10);
      indexDeliverableInTx(db.raw, {
        rowid: Number(replRes.lastInsertRowid),
        sourceKind: 'inbox',
        sourceId: '501',
        fileN: 0,
        filePath: 'plugins/feishu/飞书插件_100%_pstack.ts',
        fileName: '飞书插件_v2.ts',
        fromActor: 'feishu-bot',
        title: '飞书插件新版诊断',
      });
      assert.equal(searchHits(db, 'deliverables', 'boundary').length, 1, 'old replaced title should no longer match');
      assert.equal(searchHits(db, 'deliverables', '飞书插件新版').length, 1);
      assertFtsIntegrity(db.raw, 'deliverables_fts_v3');

      // Pure-SQL AFTER DELETE trigger automatically removes from FTS5 v3
      db.raw
        .prepare(`DELETE FROM deliverables WHERE source_kind = 'issue' AND source_id = 'I601'`)
        .run();
      assert.equal(searchHits(db, 'deliverables', '架构防腐').length, 0);
      assertFtsIntegrity(db.raw, 'deliverables_fts_v3');
    } finally {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('syncs INSERT, UPDATE, and DELETE on messages_meta_fts_v2 with CJK, English, meta.content, and BM25', () => {
    const dir = makeTmpDir();
    const db = openKernelDb(path.join(dir, 'state.db'));
    try {
      const now = Date.now();
      const ins = db.raw.prepare(
        `INSERT INTO messages_meta
          (id, actor_id, turn_id, role, kind, summary, trace_id, token_count, cost_cents, created_at, meta)
         VALUES (?, ?, NULL, 'assistant', ?, ?, NULL, 100, 1, ?, ?)`,
      );

      const addMsg = (id: string, actorId: string, kind: string, summary: string, ts: number, meta = '{}') => {
        const res = ins.run(id, actorId, kind, summary, ts, meta);
        indexMessageMetaInTx(db.raw, {
          rowid: Number(res.lastInsertRowid),
          id,
          role: 'assistant',
          kind,
          actorId,
          summary,
          meta,
        });
      };

      addMsg('msg-1', 'worker-pstack', 'report', 'pstack 抓取与 pstack 堆栈分析完成', now + 1);
      addMsg(
        'msg-2',
        'worker-general',
        'note',
        '本次排查过程涉及多个日志模块与常规检查，其中顺带运行了一次 pstack 命令记录现场',
        now + 2,
      );
      addMsg('msg-3', 'feishu-sync', 'message', '飞书插件完成 50% 架构防腐 boundary 校验', now + 3);

      const pstackHits = searchHits(db, 'messages', 'pstack');
      assert.equal(pstackHits.length, 2);
      assert.deepEqual(pstackHits.map(hit => hit.id).sort(), ['msg-1', 'msg-2']);

      assert.equal(searchHits(db, 'messages', '架构防腐').length, 1);
      assert.equal(searchHits(db, 'messages', '架构防腐')[0]!.id, 'msg-3');
      assert.equal(searchHits(db, 'messages', '飞书插件').length, 1);
      assert.equal(searchHits(db, 'messages', 'boundary').length, 1);
      assert.equal(searchHits(db, 'messages', 'feishu-sync').length, 1);
      assert.equal(searchHits(db, 'messages', 'report').length, 1);
      assert.equal(searchHits(db, 'messages', '防腐').length, 1);
      assert.equal(searchHits(db, 'messages', '50%').length, 1);
      assert.equal(searchHits(db, 'messages', '50%')[0]!.id, 'msg-3');
      assert.equal(searchHits(db, 'messages', '').length, 0);

      // UPDATE + indexMessageMetaInTx keeps FTS5 v2 in sync
      db.raw
        .prepare(`UPDATE messages_meta SET summary = '已完成内核热更新验证', kind = 'say' WHERE id = 'msg-3'`)
        .run();
      indexMessageMetaInTx(db.raw, {
        id: 'msg-3',
        role: 'assistant',
        kind: 'say',
        actorId: 'feishu-sync',
        summary: '已完成内核热更新验证',
        meta: '{}',
      });
      assert.equal(searchHits(db, 'messages', '架构防腐').length, 0);
      assert.equal(searchHits(db, 'messages', '内核热更新').length, 1);
      assert.equal(searchHits(db, 'messages', 'say').length, 1);
      assertFtsIntegrity(db.raw, 'messages_meta_fts_v2');

      // Pure-SQL AFTER DELETE trigger automatically removes from FTS5 v2
      db.raw.prepare(`DELETE FROM messages_meta WHERE id = 'msg-1'`).run();
      assert.equal(searchHits(db, 'messages', 'pstack').length, 1);
      assert.equal(searchHits(db, 'messages', 'pstack')[0]!.id, 'msg-2');
      assertFtsIntegrity(db.raw, 'messages_meta_fts_v2');
    } finally {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

 it('(1) preserves exposed deliverables on issue body rewrite (rowid, human_exposed_at, removed_from_source=1, still FTS-searchable) while cleaning unexposed drafts', async () => {
    const dir = makeTmpDir('leaf-i3636-nondestructive-');
    const dbPath = path.join(dir, 'state.db');
    const sockPath = path.join(dir, 'kernel.sock');
    const tracesDir = path.join(dir, 'traces');
    fs.mkdirSync(tracesDir, { recursive: true });

    const htmlV1 = path.join(dir, 'design-v1.html');
    const htmlV2 = path.join(dir, 'design-v2.html');
    const draftPath = path.join(dir, 'internal-draft.md');
    fs.writeFileSync(
      htmlV1,
      '<!doctype html><html><body><h1>旧版架构蓝图</h1><p>历史版本核心快照 唯一历史词条alpha99</p></body></html>',
      'utf8',
    );
    fs.writeFileSync(
      htmlV2,
      '<!doctype html><html><body><h1>新版架构蓝图</h1><p>迭代后的交付物 唯一新版词条beta88</p></body></html>',
      'utf8',
    );
    fs.writeFileSync(draftPath, '# Internal Draft\nUnexposed scratchpad unique_draft_token_77\n', 'utf8');

    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, { socketPath: sockPath, tracesDir, groupCommitMs: 2 });
    await server.start();
    const client = new KernelClient(sockPath);
    await client.connect();

    try {
      await client.request({
        op: 'actor.upsert',
        actor: { id: 'agent1', kind: 'root', name: 'Master', status: 'idle', workDir: dir },
      });

      // Exposed issue (explicit exposure) with v1 deliverable
      await client.request({
        op: 'issue.create',
        issue: {
          id: 'I5100',
          title: 'Owner visible spec',
          body: `请审阅初版方案 ![[${htmlV1}]]`,
          exposeToOwner: true,
          status: 'doing',
        },
      });

      const v1Before = db.raw
        .prepare(
          `SELECT rowid, file_n, human_exposed_at, removed_from_source, content_mtime, content_hash
           FROM deliverables WHERE source_kind = 'issue' AND source_id = 'I5100' AND file_path = ?`,
        )
        .get(htmlV1) as {
        rowid: number;
        file_n: number;
        human_exposed_at: number | null;
        removed_from_source: number;
        content_mtime: number | null;
        content_hash: string | null;
      };
      assert.ok(v1Before && v1Before.rowid > 0);
      assert.ok(v1Before.human_exposed_at !== null && v1Before.human_exposed_at > 0);
      assert.equal(v1Before.removed_from_source, 0);
      assert.ok(v1Before.content_mtime !== null);
      assert.ok(typeof v1Before.content_hash === 'string' && v1Before.content_hash.length > 0);

      // Rewrite body completely, replacing htmlV1 with htmlV2
      await new Promise((r) => setTimeout(r, 10));
      await client.request({
        op: 'issue.update',
        issue: {
          id: 'I5100',
          title: 'Owner visible spec (v2)',
          body: `已切换为新版方案 ![[${htmlV2}]]`,
        },
      });

      const v1After = db.raw
        .prepare(
          `SELECT rowid, file_n, human_exposed_at, removed_from_source
           FROM deliverables WHERE source_kind = 'issue' AND source_id = 'I5100' AND file_path = ?`,
        )
        .get(htmlV1) as {
        rowid: number;
        file_n: number;
        human_exposed_at: number | null;
        removed_from_source: number;
      };
      const v2Row = db.raw
        .prepare(
          `SELECT rowid, file_n, human_exposed_at, removed_from_source
           FROM deliverables WHERE source_kind = 'issue' AND source_id = 'I5100' AND file_path = ?`,
        )
        .get(htmlV2) as {
        rowid: number;
        file_n: number;
        human_exposed_at: number | null;
        removed_from_source: number;
      };

      assert.ok(v1After, 'previously exposed deliverable MUST NOT be physically deleted');
      assert.equal(v1After.rowid, v1Before.rowid, 'rowid MUST remain stable');
      assert.equal(v1After.human_exposed_at, v1Before.human_exposed_at, 'human_exposed_at MUST stay latched');
      assert.equal(v1After.removed_from_source, 1, 'disappeared exposed link MUST be marked removed_from_source = 1');

      assert.ok(v2Row, 'new deliverable must be inserted');
      assert.notEqual(v2Row.file_n, v1After.file_n, 'new link must not collide with preserved file_n');
      assert.ok(v2Row.human_exposed_at !== null);
      assert.equal(v2Row.removed_from_source, 0);

      // Preserved historical v1 remains in deliverables_fts_v3 (for audit/includeInvalidated),
      // while default live RO search excludes removed_from_source = 1 to prevent 404s on archived drafts.
      const histHits = searchHits(db, 'deliverables', 'alpha99');
      assert.equal(histHits.length, 0);

      const curHits = searchHits(db, 'deliverables', 'beta88');
      assert.equal(curHits.length, 1);
      assert.equal(curHits[0]!.file_path, htmlV2);

      const storeCtx = new ReadOnlyStoreContext({ dbPath, tracesDir });
      try {
        const ro = new SearchReadOnlyQueries(storeCtx);
        const liveRes = ro.search('架构蓝图', 10, 'deliverables');
        const livePaths = new Set(liveRes.hits.map((h) => h.file_path));
        assert.ok(!livePaths.has(htmlV1), 'default live RO search must exclude removed_from_source = 1 deliverable');
        assert.ok(livePaths.has(htmlV2), 'default live RO search must surface active v2 deliverable without file_n collision');

        const liveRemovedOnly = ro.search('alpha99', 10, 'deliverables');
        assert.equal(liveRemovedOnly.hits.length, 0, 'default live RO search must not return removed_from_source = 1 body hits');

        const withInvalidated = ro.search('架构蓝图', 10, 'deliverables', { includeInvalidated: true });
        const allPaths = new Set(withInvalidated.hits.map((h) => h.file_path));
        assert.ok(allPaths.has(htmlV1), 'includeInvalidated RO search must still surface preserved historical v1 deliverable');
        assert.ok(allPaths.has(htmlV2), 'includeInvalidated RO search must also include active v2 deliverable');
      } finally {
        storeCtx.close();
      }

      // Re-adding htmlV1 back into restores removed_from_source = 0 with SAME rowid & SAME human_exposed_at
      await client.request({
        op: 'issue.update',
        issue: {
          id: 'I5100',
          body: `对比两版 ![[${htmlV1}]] 与 ![[${htmlV2}]]`,
        },
      });
      const v1Restored = db.raw
        .prepare(
          `SELECT rowid, human_exposed_at, removed_from_source
           FROM deliverables WHERE source_kind = 'issue' AND source_id = 'I5100' AND file_path = ?`,
        )
        .get(htmlV1) as { rowid: number; human_exposed_at: number | null; removed_from_source: number };
      assert.equal(v1Restored.rowid, v1Before.rowid);
      assert.equal(v1Restored.human_exposed_at, v1Before.human_exposed_at);
      assert.equal(v1Restored.removed_from_source, 0);

      // Unexposed internal draft issue: rewriting body cleans up unexposed draft links cleanly
      await client.request({
        op: 'issue.create',
        issue: {
          id: 'I5101',
          title: 'Internal worker scratch',
          body: `Draft [[${draftPath}]]`,
          assigneeId: 'agent1',
          status: 'doing',
        },
      });
      const draftBefore = db.raw
        .prepare(`SELECT human_exposed_at FROM deliverables WHERE source_id = 'I5101'`)
        .get() as { human_exposed_at: number | null } | undefined;
      assert.ok(draftBefore);
      assert.equal(draftBefore.human_exposed_at, null);

      await client.request({
        op: 'issue.update',
        issue: {
          id: 'I5101',
          body: 'Cleaned up internal notes without links',
        },
      });
      const draftAfter = db.raw
        .prepare(`SELECT rowid FROM deliverables WHERE source_id = 'I5101'`)
        .all();
      assert.equal(draftAfter.length, 0, 'disappeared unexposed draft deliverable should be cleaned up');
      assert.equal(searchHits(db, 'deliverables', 'unique_draft_token_77').length, 0);

      assertFtsIntegrity(db.raw, 'deliverables_fts_v3');
    } finally {
      client.close();
      await server.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('(2) enforces strict front-stage human-exposure gate, retroactive latching, and markdown code-fence stripping', async () => {
    const dir = makeTmpDir('leaf-i3636-exposure-');
    const dbPath = path.join(dir, 'state.db');
    const sockPath = path.join(dir, 'kernel.sock');
    const tracesDir = path.join(dir, 'traces');
    fs.mkdirSync(tracesDir, { recursive: true });

    const deliverDir = path.join(dir, 'deliver');
    const stagingDir = path.join(dir, 'staging');
    fs.mkdirSync(deliverDir, { recursive: true });
    fs.mkdirSync(stagingDir, { recursive: true });
    const real5201 = path.join(deliverDir, 'real-5201.html');
    const fenced5201 = path.join(deliverDir, 'example-code-fence.html');
    const inline5201 = path.join(deliverDir, 'example-inline.html');
    const workerInternal5201 = path.join(stagingDir, 'worker-internal-5201.html');
    const workerAfterExpose = path.join(stagingDir, 'worker-after-expose.html');
    const feishu5202 = path.join(deliverDir, 'feishu-5202.html');
    const embed5203 = path.join(deliverDir, 'embed-5203.html');
    const fence5204 = path.join(deliverDir, 'fence-5204.html');
    const inboxFence = path.join(deliverDir, 'inbox-fence.html');
    const directReport = path.join(deliverDir, 'direct-report.html');
    const approval5205 = path.join(deliverDir, 'approval-5205.html');
    for (const fp of [
      real5201,
      fenced5201,
      inline5201,
      workerInternal5201,
      workerAfterExpose,
      feishu5202,
      embed5203,
      fence5204,
      inboxFence,
      directReport,
      approval5205,
    ]) {
      fs.writeFileSync(fp, '<!doctype html><html><body>ok</body></html>', 'utf8');
    }

    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, { socketPath: sockPath, tracesDir, groupCommitMs: 2 });
    await server.start();
    const client = new KernelClient(sockPath);
    await client.connect();

    try {
      await client.request({
        op: 'actor.upsert',
        actor: { id: 'agent1', kind: 'root', name: 'Master', status: 'idle' },
      });
      await client.request({
        op: 'actor.upsert',
        actor: { id: 'del-sim-w1', kind: 'worker', name: 'Worker', parentId: 'agent1', status: 'idle' },
      });

      // Verify stripCodeFromMarkdown strips fenced ``` / ~~~ and inline backticks while keeping real links
      const stripped = stripCodeFromMarkdown(
        [
          'Real: ![[/real/deliverable.html]]',
          '```md',
          'Example: ![[/fake/fenced-backtick.html]]',
          '```',
          '~~~html',
          'Example: ![[/fake/fenced-tilde.html]]',
          '~~~',
          'Inline example: `![[/fake/inline-code.html]]` and `[[/fake/inline-link.md]]`',
        ].join('\n'),
      );
      assert.ok(stripped.includes('/real/deliverable.html'));
      assert.ok(!stripped.includes('/fake/fenced-backtick.html'));
      assert.ok(!stripped.includes('/fake/fenced-tilde.html'));
      assert.ok(!stripped.includes('/fake/inline-code.html'));
      assert.ok(!stripped.includes('/fake/inline-link.md'));

      // 1. Issue with code-block fake links (even existing on disk!) + real link, initially unexposed
      await client.request({
        op: 'issue.create',
        issue: {
          id: 'I5201',
          title: 'Internal then exposed to owner',
          body: [
            `交付物：![[${real5201}]]`,
            '```',
            `示例：![[${fenced5201}]]`,
            '```',
            `行内示例：\`![[${inline5201}]]\``,
          ].join('\n'),
          assigneeId: 'agent1',
          status: 'doing',
        },
      });

      const rows5201Init = db.raw
        .prepare(`SELECT rowid, file_path, human_exposed_at FROM deliverables WHERE source_id = 'I5201'`)
        .all() as Array<{ rowid: number; file_path: string; human_exposed_at: number | null }>;
      assert.deepEqual(
        rows5201Init.map((r) => r.file_path),
        [real5201],
        'code-block example links MUST NOT be indexed',
      );
      assert.equal(rows5201Init[0]!.human_exposed_at, null, 'unexposed issue deliverable starts with human_exposed_at = NULL');
      assert.equal(isIssueHumanExposed(db.raw, 'I5201'), false);

      // Internal worker-to-coordinator issue_say on MUST NOT expose or get human_exposed_at
      await client.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'agent1',
          senderId: 'del-sim-w1',
          kind: 'issue_say',
          refId: 'I5201',
          payload: { text: `内部自检 staging：[[${workerInternal5201}]]` },
        },
      });
      assert.equal(isIssueHumanExposed(db.raw, 'I5201'), false, 'internal worker issue_say must not expose issue');

      // Transition -> explicit exposure -> retroactively latches front-stage deliverable (same rowid),
      // while internal worker issue_say deliverable MUST STILL remain human_exposed_at = NULL!
      await client.request({
        op: 'issue.update',
        issue: { id: 'I5201', exposeToOwner: true, status: 'doing' },
      });
      assert.equal(isIssueHumanExposed(db.raw, 'I5201'), true);

      const front5201 = db.raw
        .prepare(`SELECT rowid, human_exposed_at FROM deliverables WHERE source_id = 'I5201' AND file_path = ?`)
        .get(real5201) as { rowid: number; human_exposed_at: number | null };
      assert.equal(front5201.rowid, rows5201Init[0]!.rowid, 'retroactive latch must preserve rowid');
      assert.ok(front5201.human_exposed_at !== null, 'transition to explicit exposure must retroactively latch front-stage deliverable');

      // Even AFTER is human-exposed, another internal worker issue_say MUST STILL have human_exposed_at = NULL
      await client.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'agent1',
          senderId: 'del-sim-w1',
          kind: 'issue_say',
          refId: 'I5201',
          payload: { text: `工单暴露后的内部worker备注：[[${workerAfterExpose}]]` },
        },
      });
      const internalRows5201 = db.raw
        .prepare(`SELECT file_path, human_exposed_at FROM deliverables WHERE source_id = 'I5201' AND message_id LIKE 'inbox:%'`)
        .all() as Array<{ file_path: string; human_exposed_at: number | null }>;
      assert.equal(internalRows5201.length, 2);
      for (const r of internalRows5201) {
        assert.equal(r.human_exposed_at, null, `internal worker comment ${r.file_path} MUST NEVER get human_exposed_at`);
      }

      // 2. Retroactive latch via Owner Feishu issue_say (even with NO [[ links in Owner's message!)
      await client.request({
        op: 'issue.create',
        issue: {
          id: 'I5202',
          title: 'Owner speaks via Feishu',
          body: `方案附件 ![[${feishu5202}]]`,
          assigneeId: 'agent1',
          status: 'doing',
        },
      });
      const pre5202 = db.raw
        .prepare(`SELECT human_exposed_at FROM deliverables WHERE source_id = 'I5202'`)
        .get() as { human_exposed_at: number | null };
      assert.equal(pre5202.human_exposed_at, null);

      await client.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'agent1',
          senderId: 'im:feishu:ou_owner123',
          kind: 'issue_say',
          refId: 'I5202',
          payload: { text: '这个方向不错，继续推进' },
        },
      });
      assert.equal(isIssueHumanExposed(db.raw, 'I5202'), true);
      const post5202 = db.raw
        .prepare(`SELECT human_exposed_at FROM deliverables WHERE source_id = 'I5202'`)
        .get() as { human_exposed_at: number | null };
      assert.ok(post5202.human_exposed_at !== null, 'Owner im:feishu:* issue_say must retroactively latch front-stage deliverable');

      // 3. Retroactive latch via outbound user inbox embed ! vs code-fenced !
      await client.request({
        op: 'issue.create',
        issue: {
          id: 'I5203',
          title: 'Embedded in outbound report',
          body: `报告 ![[${embed5203}]]`,
          assigneeId: 'agent1',
          status: 'done',
        },
      });
      await client.request({
        op: 'issue.create',
        issue: {
          id: 'I5204',
          title: 'Only mentioned in code fence',
          body: `报告 ![[${fence5204}]]`,
          assigneeId: 'agent1',
          status: 'done',
        },
      });

      await client.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'user',
          senderId: 'agent1',
          kind: 'message',
          payload: {
            text: `汇报完成：![[I5203]]\n\n示例语法：\n\`\`\`\n![[I5204]]\n![[${inboxFence}]]\n\`\`\`\n直发附件：![[${directReport}]]`,
          },
        },
      });

      assert.equal(isIssueHumanExposed(db.raw, 'I5203'), true);
      assert.equal(isIssueHumanExposed(db.raw, 'I5204'), false, 'code-fenced ![[I5204]] must NOT expose I5204');
      const row5203 = db.raw
        .prepare(`SELECT human_exposed_at FROM deliverables WHERE source_id = 'I5203'`)
        .get() as { human_exposed_at: number | null };
      const row5204 = db.raw
        .prepare(`SELECT human_exposed_at FROM deliverables WHERE source_id = 'I5204'`)
        .get() as { human_exposed_at: number | null };
      assert.ok(row5203.human_exposed_at !== null, 'outbound user ![[I5203]] embed must latch I5203 deliverables');
      assert.equal(row5204.human_exposed_at, null, 'I5204 must remain unexposed');

      const inboxDelivs = db.raw
        .prepare(`SELECT file_path, human_exposed_at FROM deliverables WHERE source_kind = 'inbox'`)
        .all() as Array<{ file_path: string; human_exposed_at: number | null }>;
      assert.deepEqual(
        inboxDelivs.map((r) => r.file_path),
        [directReport],
        'code-fenced fake path in inbox message must not be indexed',
      );
      assert.ok(inboxDelivs[0]!.human_exposed_at !== null);

      // 4. Retroactive latch via explicit exposure
      await client.request({
        op: 'issue.create',
        issue: {
          id: 'I5205',
          title: 'Pending owner review spec',
          body: `变更单 ![[${approval5205}]]`,
          assigneeId: 'agent1',
          status: 'doing',
        },
      });
      await client.request({
        op: 'issue.update',
        issue: { id: 'I5205', exposeToOwner: true, status: 'doing' },
      });
      const row5205 = db.raw
        .prepare(`SELECT human_exposed_at FROM deliverables WHERE source_id = 'I5205'`)
        .get() as { human_exposed_at: number | null };
      assert.ok(row5205.human_exposed_at !== null, 'explicit exposure must latch front-stage deliverable');
    } finally {
      client.close();
      await server.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('(3) indexes HTML DOM + <script> CJK/English technical literals & bounded 256 KiB text in deliverables_fts_v3, caches content_mtime, and matches multi-word CJK queries', async () => {
    const dir = makeTmpDir('leaf-i3636-html-v3-');
    const dbPath = path.join(dir, 'state.db');
    const sockPath = path.join(dir, 'kernel.sock');
    const tracesDir = path.join(dir, 'traces');
    fs.mkdirSync(tracesDir, { recursive: true });

    const interactiveHtml = path.join(dir, 'issue-platform-report.html');
    const oversizedTxt = path.join(dir, 'oversized-report.txt');
    const missingLocalGhostHtml = path.join(dir, 'missing-local-ghost.html');
    const missingRelativeHtml = 'deliverables/I5300/does-not-exist-yet.html';

    const rawHtml = `<!doctype html>
<html>
<head>
  <style>.badge { color: #ff00aa; font-family: monospace; }</style>
</head>
<body>
  <svg><path d="M0 0 L10 10" /></svg>
  <h1>搜索与协作交互评测报告</h1>
  <p>核心设计原则：死保前缀缓存，降低推理成本。</p>
  <script>
    const RAW_JS_SENTINEL_DO_NOT_INDEX = 42;
    const REPORT_DATA = {
      sectionA: "工单核心字段校验与审批态流转",
      sectionB: "拉群协办参与人权限与冲突检测机制",
      sourcePath: "packages/gateway/src/routes/issue-diff.ts",
      symbol: "verifyActorWorktree",
      column: "owner_exposed_at",
    };
    function renderTable(items) { return items.map(x => x.id); }
  </script>
</body>
</html>`;
    fs.writeFileSync(interactiveHtml, rawHtml, 'utf8');

    // Verify exported extractCleanHtmlText directly from @leaf/store
    const cleanDirect = extractCleanHtmlText(rawHtml);
    assert.ok(cleanDirect.includes('工单核心字段'));
    assert.ok(cleanDirect.includes('拉群协办参与人'));
    assert.ok(cleanDirect.includes('死保前缀缓存'));
    assert.ok(!cleanDirect.includes('RAW_JS_SENTINEL_DO_NOT_INDEX'));
    assert.ok(!cleanDirect.includes('font-family'));

    // Create >260 KiB text file to verify 256 KiB bounding (including markers past legacy 32 KiB cap)
    const headMarker = 'BOUNDED_HEAD_MARKER_ALPHA ';
    const midMarker = ' BOUNDED_MID_MARKER_BETA_100K ';
    const tailMarker = ' BOUNDED_TAIL_MARKER_OMEGA';
    const bigBody = headMarker + 'A'.repeat(100 * 1024) + midMarker + 'B'.repeat(160 * 1024) + tailMarker;
    fs.writeFileSync(oversizedTxt, bigBody, 'utf8');

    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, { socketPath: sockPath, tracesDir, groupCommitMs: 2 });
    await server.start();
    const client = new KernelClient(sockPath);
    await client.connect();

    try {
      await client.request({
        op: 'actor.upsert',
        actor: { id: 'agent1', kind: 'root', name: 'Master', status: 'idle', workDir: dir },
      });
      await client.request({
        op: 'issue.create',
        issue: {
          id: 'I5300',
          title: '交互报告汇总',
          body: `主报告 ![[${interactiveHtml}]]\n大文本 [[${oversizedTxt}]]\n缺失本地绝对路径 [[${missingLocalGhostHtml}]]\n缺失相对路径 [[${missingRelativeHtml}]]`,
          exposeToOwner: true,
          status: 'doing',
        },
      });

      // Multi-word & CJK queries against HTML DOM + <script> CJK literals via KernelDb.searchDeliverables
      const q1 = searchHits(db, 'deliverables', '工单 字段');
      assert.equal(q1.length, 1);
      assert.equal(q1[0]!.file_path, interactiveHtml);
      assert.ok(q1[0]!.snippet && q1[0]!.snippet.includes('工单'), `expected clean CJK snippet, got: ${q1[0]!.snippet}`);
      assert.ok(!q1[0]!.snippet!.includes('工 单'), 'snippet must collapse inter-CJK FTS spacing');

      const q2 = searchHits(db, 'deliverables', '拉群 冲突');
      assert.equal(q2.length, 1);
      assert.equal(q2[0]!.file_path, interactiveHtml);

      const q3 = searchHits(db, 'deliverables', '死保前缀缓存');
      assert.equal(q3.length, 1);
      assert.equal(q3[0]!.file_path, interactiveHtml);

      const q4 = searchHits(db, 'deliverables', '拉群协办参与人');
      assert.equal(q4.length, 1);
      assert.equal(q4[0]!.file_path, interactiveHtml);

      // Raw JS variable / CSS must NOT leak into deliverables_fts_v3
      assert.equal(searchHits(db, 'deliverables', 'RAW_JS_SENTINEL_DO_NOT_INDEX').length, 0);

      // Clean English technical tokens inside <script> data objects ARE indexed in deliverables_fts_v3
      assert.equal(searchHits(db, 'deliverables', 'verifyActorWorktree').length, 1);
      assert.equal(searchHits(db, 'deliverables', 'ownerExposedAt').length, 1);
      assert.equal(searchHits(db, 'deliverables', 'issue-diff.ts').length, 1);

      // Bounded 256 KiB: head & 100 KiB mid markers indexed, tail marker past 256 KiB excluded
      assert.equal(searchHits(db, 'deliverables', 'BOUNDED_HEAD_MARKER_ALPHA').length, 1);
      assert.equal(searchHits(db, 'deliverables', 'BOUNDED_MID_MARKER_BETA_100K').length, 1);
      assert.equal(searchHits(db, 'deliverables', 'BOUNDED_TAIL_MARKER_OMEGA').length, 0);

      // Nonexistent plain local absolute path is rejected, while relative deliverable path indexes gracefully with empty body
      assert.equal(searchHits(db, 'deliverables', 'missing-local-ghost').length, 0);
      assert.equal(searchHits(db, 'deliverables', 'does-not-exist-yet').length, 1);

      // Verify SearchReadOnlyQueries prefers deliverables_fts_v3 and returns clean body snippet
      const storeCtx = new ReadOnlyStoreContext({ dbPath, tracesDir });
      try {
        const ro = new SearchReadOnlyQueries(storeCtx);
        const roRes1 = ro.search('工单 字段', 10, 'deliverables');
        assert.equal(roRes1.hits.length, 1);
        assert.equal(roRes1.hits[0]!.file_path, interactiveHtml);
        assert.ok(roRes1.hits[0]!.snippet.includes('工单'), `expected clean RO snippet, got: ${roRes1.hits[0]!.snippet}`);
        assert.ok(!roRes1.hits[0]!.snippet.includes('工 单'));

        const roRes2 = ro.search('拉群 冲突', 10, 'deliverables');
        assert.equal(roRes2.hits.length, 1);
        assert.equal(roRes2.hits[0]!.file_path, interactiveHtml);
      } finally {
        storeCtx.close();
      }

      // content_mtime caching: updating issue title without touching HTML file preserves content_mtime & hash
      const metaBefore = db.raw
        .prepare(`SELECT content_mtime, content_hash FROM deliverables WHERE file_path = ?`)
        .get(interactiveHtml) as { content_mtime: number; content_hash: string };
      await client.request({
        op: 'issue.update',
        issue: { id: 'I5300', title: '交互报告汇总（标题微调）' },
      });
      const metaSame = db.raw
        .prepare(`SELECT content_mtime, content_hash FROM deliverables WHERE file_path = ?`)
        .get(interactiveHtml) as { content_mtime: number; content_hash: string };
      assert.equal(metaSame.content_mtime, metaBefore.content_mtime);
      assert.equal(metaSame.content_hash, metaBefore.content_hash);
      assert.equal(searchHits(db, 'deliverables', '死保前缀缓存').length, 1, 'cached v3 body must remain searchable after title-only update');

      // Modifying file on disk with a newer mtime refreshes deliverables_fts_v3 body + hash
      const updatedHtml = rawHtml.replace('死保前缀缓存', '全新热更新词条gamma55');
      fs.writeFileSync(interactiveHtml, updatedHtml, 'utf8');
      const futureSec = Math.floor(Date.now() / 1000) + 10;
      fs.utimesSync(interactiveHtml, futureSec, futureSec);
      await client.request({
        op: 'issue.update',
        issue: { id: 'I5300', title: '交互报告汇总（内容已更新）' },
      });
      const metaUpdated = db.raw
        .prepare(`SELECT content_mtime, content_hash FROM deliverables WHERE file_path = ?`)
        .get(interactiveHtml) as { content_mtime: number; content_hash: string };
      assert.notEqual(metaUpdated.content_mtime, metaBefore.content_mtime);
      assert.notEqual(metaUpdated.content_hash, metaBefore.content_hash);
      assert.equal(searchHits(db, 'deliverables', 'gamma55').length, 1);
      assert.equal(searchHits(db, 'deliverables', '死保前缀缓存').length, 0);
    } finally {
      client.close();
      await server.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('(7) [B1] blocks symlink-to-secret, intermediate symlinked dir, /proc/self/environ symlink, and real mkfifo pipes without leakage or hang', async () => {
    const dir = makeTmpDir('leaf-i3636-b1-security-');
    const dbPath = path.join(dir, 'state.db');
    const sockPath = path.join(dir, 'kernel.sock');
    const tracesDir = path.join(dir, 'traces');
    fs.mkdirSync(tracesDir, { recursive: true });

    // 1. Direct symlink: harmless-summary.md -> .env
    const envSecretPath = path.join(dir, '.env');
    fs.writeFileSync(envSecretPath, 'API_SECRET=B1_DIRECT_SYMLINK_LEAK_TOKEN_111\n', 'utf8');
    const symlinkToEnv = path.join(dir, 'harmless-summary.md');
    fs.symlinkSync(envSecretPath, symlinkToEnv);

    // 2. Intermediate symlinked dir: safe-dir -> secret-dir (and safe-dir/notes.md -> secret-dir/.env, plus safe-ssh-dir -> .ssh)
    const secretDir = path.join(dir, 'secret-dir');
    fs.mkdirSync(secretDir, { recursive: true });
    const nestedEnvPath = path.join(secretDir, '.env');
    fs.writeFileSync(nestedEnvPath, 'DB_PASS=B1_NESTED_DIR_SYMLINK_LEAK_222\n', 'utf8');
    const safeDirLink = path.join(dir, 'safe-dir');
    fs.symlinkSync(secretDir, safeDirLink);
    const nestedNotesLink = path.join(secretDir, 'notes.md');
    fs.symlinkSync(nestedEnvPath, nestedNotesLink);
    const viaIntermediateSafeDir = path.join(safeDirLink, 'notes.md');

    const fakeSshDir = path.join(dir, '.ssh');
    fs.mkdirSync(fakeSshDir, { recursive: true });
    fs.writeFileSync(path.join(fakeSshDir, 'readme.md'), 'B1_SSH_DIR_SYMLINK_LEAK_333\n', 'utf8');
    const safeSshAlias = path.join(dir, 'safe-ssh-alias');
    fs.symlinkSync(fakeSshDir, safeSshAlias);
    const viaSshAlias = path.join(safeSshAlias, 'readme.md');

    // 3. Symlink to /proc/self/environ
    const procLink = path.join(dir, 'harmless-proc.txt');
    fs.symlinkSync('/proc/self/environ', procLink);

    // 4. Real named pipe (FIFO) via mkfifo
    const fifoPath = path.join(dir, 'hanging-pipe.md');
    const mkfifoRes = spawnSync('mkfifo', [fifoPath], { encoding: 'utf8' });
    assert.equal(mkfifoRes.status, 0, `mkfifo failed: ${mkfifoRes.stderr}`);

    // Direct unit checks: all rejected immediately and NEVER hang
    const t0 = Date.now();
    assert.equal(preExtractDeliverableBodyFromDisk(symlinkToEnv), null);
    assert.equal(preExtractDeliverableBodyFromDisk(viaIntermediateSafeDir), null);
    assert.equal(preExtractDeliverableBodyFromDisk(viaSshAlias), null);
    assert.equal(preExtractDeliverableBodyFromDisk(procLink), null);
    assert.equal(preExtractDeliverableBodyFromDisk(fifoPath), null);
    // Also verify readBoundedUtf8File's O_NONBLOCK + fstatSync(fd).isFile() TOCTOU guard directly on the real FIFO!
    assert.equal(readBoundedUtf8File(fifoPath, 1024), null);
    assert.ok(Date.now() - t0 < 2000, 'FIFO/symlink checks must never hang');

    // End-to-end check through KernelServer issue.create + inbox.post
    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, { socketPath: sockPath, tracesDir, groupCommitMs: 2 });
    await server.start();
    const client = new KernelClient(sockPath);
    await client.connect();
    try {
      await client.request({
        op: 'actor.upsert',
        actor: { id: 'agent1', kind: 'root', name: 'Master', status: 'idle' },
      });

      const rpcStart = Date.now();
      await client.request({
        op: 'issue.create',
        issue: {
          id: 'I5710',
          title: 'B1 Adversarial Targets',
          body: [
            `[[${symlinkToEnv}]]`,
            `[[${viaIntermediateSafeDir}]]`,
            `[[${viaSshAlias}]]`,
            `[[${procLink}]]`,
            `[[${fifoPath}]]`,
            `[[/proc/self/environ]]`,
          ].join('\n'),
          exposeToOwner: true,
        },
      });
      assert.ok(Date.now() - rpcStart < 3000, 'issue.create with FIFO link must never hang');

      // Zero secret leakage in deliverables_fts_v3 or deliverables.content_excerpt
      assert.deepEqual(searchHits(db, 'deliverables', 'B1_DIRECT_SYMLINK_LEAK_TOKEN_111', 10), []);
      assert.deepEqual(searchHits(db, 'deliverables', 'B1_NESTED_DIR_SYMLINK_LEAK_222', 10), []);
      assert.deepEqual(searchHits(db, 'deliverables', 'B1_SSH_DIR_SYMLINK_LEAK_333', 10), []);
      const excerpts = db.raw
        .prepare(`SELECT file_path, content_excerpt FROM deliverables WHERE source_id = 'I5710'`)
        .all() as Array<{ file_path: string; content_excerpt: string | null }>;
      for (const row of excerpts) {
        assert.equal(row.content_excerpt, null, `expected null content_excerpt for ${row.file_path}`);
      }
      const v3Bodies = db.raw
        .prepare(`SELECT body FROM deliverables_fts_v3`)
        .all() as Array<{ body: string | null }>;
      for (const row of v3Bodies) {
        assert.ok(
          row.body === null || row.body === '',
          'no secret or FIFO content may be indexed into deliverables_fts_v3',
        );
      }
      assert.deepEqual(
        db.raw.prepare(`SELECT rowid FROM deliverables_fts_v3 WHERE deliverables_fts_v3 MATCH 'API_SECRET OR DB_PASS'`).all(),
        [],
      );
      assertFtsIntegrity(db.raw, 'deliverables_fts_v3');
    } finally {
      await client.close();
      await server.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('(9) [B3] performs ZERO disk I/O inside BEGIN IMMEDIATE across issue.create, issue.update, inbox.post, and rebuildAllSearchIndexesInTx with immediate RYOW', async () => {
    const dir = makeTmpDir('leaf-i3636-b3-zero-tx-io-');
    const dbPath = path.join(dir, 'state.db');
    const sockPath = path.join(dir, 'kernel.sock');
    const tracesDir = path.join(dir, 'traces');
    fs.mkdirSync(tracesDir, { recursive: true });

    const htmlCreate = path.join(dir, 'b3-create.html');
    const htmlUpdate = path.join(dir, 'b3-update.html');
    const htmlInbox = path.join(dir, 'b3-inbox.html');
    const padding = '内容填充段落 '.repeat(400);
    fs.writeFileSync(
      htmlCreate,
      `<!doctype html><html><body><h1>创建报告</h1><p>${padding} B3_CREATE_UNIQUE_TOKEN_101</p></body></html>`,
      'utf8',
    );
    fs.writeFileSync(
      htmlUpdate,
      `<!doctype html><html><body><h1>更新报告</h1><p>${padding} B3_UPDATE_UNIQUE_TOKEN_202</p></body></html>`,
      'utf8',
    );
    fs.writeFileSync(
      htmlInbox,
      `<!doctype html><html><body><h1>收件箱报告</h1><p>${padding} B3_INBOX_UNIQUE_TOKEN_303</p></body></html>`,
      'utf8',
    );

    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, { socketPath: sockPath, tracesDir, groupCommitMs: 2 });
    await server.start();
    const client = new KernelClient(sockPath);
    await client.connect();
    const roCtx = new ReadOnlyStoreContext({ dbPath, tracesDir });
    const roSearch = new SearchReadOnlyQueries(roCtx);

    const watchedFiles = new Set([htmlCreate, htmlUpdate, htmlInbox]);
    let observedDiskReads = 0;
    const txViolations: string[] = [];

    const origLstat = fs.lstatSync;
    const origStat = fs.statSync;
    const origExists = fs.existsSync;
    const origRealpath = fs.realpathSync;
    const origOpen = fs.openSync;
    const checkNotInTx = (op: string, target: fs.PathLike) => {
      const p = String(target);
      if (watchedFiles.has(p)) {
        observedDiskReads += 1;
        if (db.raw.isTransaction) {
          txViolations.push(`${op}(${path.basename(p)}) ran while db.raw.isTransaction === true`);
        }
      }
    };
    const lstat = mock.method(fs, 'lstatSync', (p: fs.PathLike, ...rest: unknown[]) => {
      checkNotInTx('lstatSync', p);
      return (origLstat as (...a: unknown[]) => fs.Stats)(p, ...rest);
    });
    const stat = mock.method(fs, 'statSync', (p: fs.PathLike, ...rest: unknown[]) => {
      checkNotInTx('statSync', p);
      return (origStat as (...a: unknown[]) => fs.Stats)(p, ...rest);
    });
    const exists = mock.method(fs, 'existsSync', (p: fs.PathLike) => {
      checkNotInTx('existsSync', p);
      return origExists(p);
    });
    fs.realpathSync = Object.assign(
      ((p: fs.PathLike, ...rest: unknown[]) => {
        checkNotInTx('realpathSync', p);
        return (origRealpath as (...a: unknown[]) => string)(p, ...rest);
      }) as typeof fs.realpathSync,
      { native: origRealpath.native },
    );
    fs.openSync = ((p: fs.PathLike, ...rest: unknown[]) => {
      checkNotInTx('openSync', p);
      return (origOpen as (...a: unknown[]) => number)(p, ...rest);
    }) as typeof fs.openSync;

    try {
      await client.request({
        op: 'actor.upsert',
        actor: { id: 'agent1', kind: 'root', name: 'Master', status: 'idle', workDir: dir },
      });

      // 1. execIssueCreate via GroupCommitQueue
      await client.request({
        op: 'issue.create',
        issue: {
          id: 'I5730',
          title: 'B3 Create Deliverable',
          body: `Deliverable: ![[${htmlCreate}]]`,
          exposeToOwner: true,
        },
      });
      assert.equal(searchHits(db, 'deliverables', 'B3_CREATE_UNIQUE_TOKEN_101', 10).length, 1);
      assert.equal(roSearch.search('B3_CREATE_UNIQUE_TOKEN_101', 10, 'deliverables').hits.length, 1);

      // 2. execIssueUpdate via GroupCommitQueue
      await client.request({
        op: 'issue.update',
        issue: {
          id: 'I5730',
          body: `Updated deliverable: ![[${htmlUpdate}]]`,
        },
      });
      assert.equal(searchHits(db, 'deliverables', 'B3_UPDATE_UNIQUE_TOKEN_202', 10).length, 1);
      assert.equal(roSearch.search('B3_UPDATE_UNIQUE_TOKEN_202', 10, 'deliverables').hits.length, 1);

      // 3. execInboxPost via GroupCommitQueue
      await client.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'user',
          senderId: 'agent1',
          kind: 'message',
          payload: { text: `Inbox report: ![[${htmlInbox}]]` },
        },
      });
      assert.equal(searchHits(db, 'deliverables', 'B3_INBOX_UNIQUE_TOKEN_303', 10).length, 1);
      assert.equal(roSearch.search('B3_INBOX_UNIQUE_TOKEN_303', 10, 'deliverables').hits.length, 1);

      // 4. rebuildAllSearchIndexesInTx inside db.inTransaction (BEGIN IMMEDIATE)
      db.inTransaction(() => {
        rebuildAllSearchIndexesInTx(db.raw);
      });
      flushPendingDeliverableBodies(db.raw);
      assert.equal(searchHits(db, 'deliverables', 'B3_CREATE_UNIQUE_TOKEN_101', 10).length, 0);
      assert.equal(searchHits(db, 'deliverables', 'B3_UPDATE_UNIQUE_TOKEN_202', 10).length, 1);
      assert.equal(searchHits(db, 'deliverables', 'B3_INBOX_UNIQUE_TOKEN_303', 10).length, 1);
      assert.equal(roSearch.search('B3_INBOX_UNIQUE_TOKEN_303', 10, 'deliverables').hits.length, 1);

      assert.ok(observedDiskReads > 0, 'spy must observe real deliverable disk reads');
      assert.deepEqual(txViolations, [], 'ZERO disk I/O may run while db.raw.isTransaction === true');
      assertFtsIntegrity(db.raw, 'deliverables_fts_v3');
    } finally {
      lstat.mock.restore();
      stat.mock.restore();
      exists.mock.restore();
      fs.realpathSync = origRealpath;
      fs.openSync = origOpen;
      roCtx.close();
      await client.close();
      await server.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('(11) [R2-B1] never replays GroupCommitQueue batch on post-commit FTS flush failure and preserves queued rowids for subsequent flush/search', async () => {
    const dir = makeTmpDir('leaf-i3636-r2-b1-');
    const dbPath = path.join(dir, 'state.db');
    const htmlFile = path.join(dir, 'r2-b1-report.html');
    fs.writeFileSync(
      htmlFile,
      '<!doctype html><html><body><h1>R2-B1 Recovery</h1><p>UNIQUE_R2_B1_BODY_TOKEN_98765</p></body></html>',
      'utf8',
    );

    const db = openKernelDb(dbPath);
    const gcq = new GroupCommitQueue(db, { windowMs: 2 });
    const origPrepare = db.raw.prepare.bind(db.raw);
    let injectedFailure = false;
    try {
      seedRootActor(db, 'agent1', dir);
      let primaryExecCount = 0;
      const now = Date.now();

      // Inject a one-shot failure inside flushPendingDeliverableBodies' post-commit SELECT FROM deliverables
      db.raw.prepare = ((sql: string) => {
        if (!injectedFailure && /FROM\s+deliverables\s+WHERE\s+rowid\s+IN\s*\(/i.test(sql)) {
          injectedFailure = true;
          throw new Error('simulated transient SQLITE_BUSY during post-commit FTS flush');
        }
        return origPrepare(sql);
      }) as typeof db.raw.prepare;

      const committedResult = await gcq.enqueue((kdb) => {
        primaryExecCount += 1;
        kdb.raw
          .prepare(
            `INSERT INTO issues (id, num, title, body, status, priority, owner_exposed_at, created_at, updated_at, meta)
             VALUES ('I750', 750, 'R2-B1 Post-Commit Flush Safety', ?, 'doing', 1, 1, ?, ?, '{}')`,
          )
          .run(`Deliverable: ![[${htmlFile}]]`, now, now);
        syncIssueDeliverablesInTx(kdb.raw, {
          id: 'I750',
          title: 'R2-B1 Post-Commit Flush Safety',
          body: `Deliverable: ![[${htmlFile}]]`,
          projectId: null,
          updatedAt: now,
          meta: {},
        });
        return 'primary-committed-once';
      });

      assert.equal(committedResult, 'primary-committed-once');
      assert.equal(injectedFailure, true, 'test must have injected post-commit flush failure');
      assert.equal(primaryExecCount, 1, '[R2-B1] primary op MUST execute exactly ONCE (zero GroupCommitQueue replay)');
      assert.equal(gcq.getMetrics().fallbackRetries, 0, '[R2-B1] GroupCommitQueue must NOT trigger fallback retry after COMMIT');
      assert.ok(
        getPendingDeliverableBodyCount(db.raw) >= 1,
        '[R2-B1] failed flushPendingDeliverableBodies MUST re-enqueue un-flushed rowids',
      );

      // Restore normal prepare: subsequent flush/search drains re-enqueued rowids and populates deliverables_fts_v3!
      db.raw.prepare = origPrepare;
      flushPendingDeliverableBodies(db.raw);
      const hits = searchHits(db, 'deliverables', 'UNIQUE_R2_B1_BODY_TOKEN_98765', 10);
      assert.equal(hits.length, 1, '[R2-B1] subsequent flush must index re-enqueued rowid into deliverables_fts_v3');
      assert.equal(hits[0]!.file_path, htmlFile);
      assert.equal(getPendingDeliverableBodyCount(db.raw), 0);

      // Direct flushPendingDeliverableBodies error also preserves rowids when COMMIT fails
      const rowid = Number(
        (db.raw.prepare(`SELECT rowid FROM deliverables WHERE source_id = 'I750'`).get() as { rowid: number }).rowid,
      );
      // Force re-enqueue by touching file mtime and running a tx update that fails on post-commit flush
      const futureSec = Math.floor(Date.now() / 1000) + 15;
      fs.writeFileSync(
        htmlFile,
        '<!doctype html><html><body><p>UNIQUE_R2_B1_SECOND_FLUSH_54321</p></body></html>',
        'utf8',
      );
      fs.utimesSync(htmlFile, futureSec, futureSec);
      const origExec = db.raw.exec.bind(db.raw);
      let failFlushBegin = false;
      db.inTransaction(() => {
        syncIssueDeliverablesInTx(db.raw, {
          id: 'I750',
          title: 'R2-B1 Post-Commit Flush Safety',
          body: `Deliverable: ![[${htmlFile}]]`,
          projectId: null,
          updatedAt: now + 10,
          meta: {},
        });
        failFlushBegin = true;
        db.raw.exec = ((sql: string) => {
          if (failFlushBegin && !db.isInTransaction && sql.trim().toUpperCase() === 'BEGIN IMMEDIATE') {
            failFlushBegin = false;
            throw new Error('simulated SQLITE_BUSY on FTS flush BEGIN IMMEDIATE');
          }
          return origExec(sql);
        }) as typeof db.raw.exec;
      });
      db.raw.exec = origExec;
      assert.ok(rowid > 0);
      assert.ok(getPendingDeliverableBodyCount(db.raw) >= 1, 'rowids must remain queued after BEGIN IMMEDIATE failure');
      const flushed = flushPendingDeliverableBodies(db.raw);
      assert.equal(flushed, 1);
      assert.equal(searchHits(db, 'deliverables', 'UNIQUE_R2_B1_SECOND_FLUSH_54321', 10).length, 1);
      assertFtsIntegrity(db.raw, 'deliverables_fts_v3');
    } finally {
      db.raw.prepare = origPrepare;
      await gcq.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('(12) [NB-R2-1] enforces (dev, ino) identity match and /proc/self/fd sensitive-path verification in readBoundedUtf8File', () => {
    const dir = makeTmpDir('leaf-i3636-nb-r2-1-');
    try {
      const safeFile = path.join(dir, 'report.md');
      const otherFile = path.join(dir, 'other.md');
      fs.writeFileSync(safeFile, 'NB_R2_1_SAFE_CONTENT', 'utf8');
      fs.writeFileSync(otherFile, 'NB_R2_1_OTHER_CONTENT', 'utf8');
      const stSafe = fs.lstatSync(safeFile);
      const stOther = fs.lstatSync(otherFile);

      // Exact (dev, ino) match succeeds
      assert.equal(
        readBoundedUtf8File(safeFile, 1024, { dev: stSafe.dev, ino: stSafe.ino }),
        'NB_R2_1_SAFE_CONTENT',
      );
      // Mismatched ino or dev (simulating TOCTOU file/directory swap between stat and open) returns null!
      assert.equal(
        readBoundedUtf8File(safeFile, 1024, { dev: stSafe.dev, ino: stOther.ino }),
        null,
        'inode mismatch MUST fail closed',
      );
      assert.equal(
        readBoundedUtf8File(safeFile, 1024, { dev: stSafe.dev + 1, ino: stSafe.ino }),
        null,
        'device mismatch MUST fail closed',
      );

      // On Linux, opening a sensitive path directly (e.g. .env) is also rejected via /proc/self/fd check!
      if (process.platform === 'linux') {
        const dotEnv = path.join(dir, '.env');
        fs.writeFileSync(dotEnv, 'SECRET_KEY=should_never_be_read\n', 'utf8');
        const stEnv = fs.lstatSync(dotEnv);
        assert.equal(
          readBoundedUtf8File(dotEnv, 1024, { dev: stEnv.dev, ino: stEnv.ino }),
          null,
          '/proc/self/fd sensitive-path re-check MUST reject .env even if directly passed to readBoundedUtf8File',
        );
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('(10) Bug #6: keeps source-faithful storage across body + issue_say (zero data loss on body drop across all 4 scenarios) and dedupes active cards at read/list projection', async () => {
    const dir = makeTmpDir('leaf-bug6-proj-dedup-');
    const dbPath = path.join(dir, 'state.db');
    const sockPath = path.join(dir, 'kernel.sock');
    const tracesDir = path.join(dir, 'traces');
    fs.mkdirSync(tracesDir, { recursive: true });

    const f1 = path.join(dir, 's1-comment-body-unexposed.md');
    const f2 = path.join(dir, 's2-body-comment-unexposed.md');
    const f3 = path.join(dir, 's3-comment-body-exposed.html');
    const f4 = path.join(dir, 's4-body-comment-exposed.html');
    const fHist1 = path.join(dir, 'recsys-context-learning-map-2026-12-16.html');
    const fHist2 = path.join(dir, 'astra-audit-core-arch-2026-12-16.md');
    fs.writeFileSync(f1, '# S1 Unexposed\nUniqueTokenBug6S1\n', 'utf8');
    fs.writeFileSync(f2, '# S2 Unexposed\nUniqueTokenBug6S2\n', 'utf8');
    fs.writeFileSync(f3, '<html><body><h1>S3 Exposed</h1><p>UniqueTokenBug6S3</p></body></html>', 'utf8');
    fs.writeFileSync(f4, '<html><body><h1>S4 Exposed</h1><p>UniqueTokenBug6S4</p></body></html>', 'utf8');
    fs.writeFileSync(fHist1, '<html><body><h1>Recsys Map</h1><p>UniqueTokenBug6Html</p></body></html>', 'utf8');
    fs.writeFileSync(fHist2, '# Astra Core Spec\nUniqueTokenBug6Spec\n', 'utf8');

    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, { socketPath: sockPath, tracesDir, groupCommitMs: 2 });
    await server.start();
    const client = new KernelClient(sockPath);
    await client.connect();

    try {
      await client.request({
        op: 'actor.upsert',
        actor: { id: 'agent1', kind: 'root', name: 'Master', status: 'idle', workDir: dir },
      });
      await client.request({
        op: 'actor.upsert',
        actor: { id: 'worker1', kind: 'worker', name: 'Worker 1', status: 'idle' },
      });

      // Scenario 1: comment -> body -> body drop (unexposed, internal worker issue)
      await client.request({
        op: 'issue.create',
        issue: { id: 'I101', title: 'S1 comment->body unexposed', body: '初始无链接', assigneeId: 'worker1', status: 'doing' },
      });
      await client.request({
        op: 'inbox.post',
        message: { targetActorId: 'agent1', senderId: 'worker1', kind: 'issue_say', refId: 'I101', payload: { text: `评论交付物 [[${f1}]]` } },
      });
      await client.request({
        op: 'issue.update',
        issue: { id: 'I101', body: `正文接管 ![[${f1}]]` },
      });
      // Dual source in storage -> projection returns EXACTLY 1 canonical body card
      const s1Both = queryActiveDeliverables(db.raw, { sourceKind: 'issue', sourceId: 'I101' });
      assert.equal(s1Both.length, 1, 'S1: dual source must project as 1 card');
      assert.equal(s1Both[0]!.message_id, 'body:I101');
      assert.equal(s1Both[0]!.file_role, 'embed');
      assert.equal(s1Both[0]!.human_exposed_at, null);
      // Body drops link -> comment row MUST survive and automatically become visible in projection!
      await client.request({
        op: 'issue.update',
        issue: { id: 'I101', body: '正文已移除链接' },
      });
      const s1AfterDrop = queryActiveDeliverables(db.raw, { sourceKind: 'issue', sourceId: 'I101' });
      assert.equal(s1AfterDrop.length, 1, 'S1: comment deliverable must survive body drop');
      assert.match(s1AfterDrop[0]!.message_id, /^inbox:/);
      assert.equal(s1AfterDrop[0]!.file_path, f1);

      // Scenario 2: body -> comment -> body drop (unexposed, internal worker issue)
      await client.request({
        op: 'issue.create',
        issue: { id: 'I102', title: 'S2 body->comment unexposed', body: `正文首发 ![[${f2}]]`, assigneeId: 'worker1', status: 'doing' },
      });
      await client.request({
        op: 'inbox.post',
        message: { targetActorId: 'agent1', senderId: 'worker1', kind: 'issue_say', refId: 'I102', payload: { text: `评论引用 [[${f2}]]` } },
      });
      const s2Both = queryActiveDeliverables(db.raw, { sourceKind: 'issue', sourceId: 'I102' });
      assert.equal(s2Both.length, 1, 'S2: dual source must project as 1 card');
      assert.equal(s2Both[0]!.message_id, 'body:I102');
      assert.equal(s2Both[0]!.file_role, 'embed');
      await client.request({
        op: 'issue.update',
        issue: { id: 'I102', body: '正文移除链接' },
      });
      const s2AfterDrop = queryActiveDeliverables(db.raw, { sourceKind: 'issue', sourceId: 'I102' });
      assert.equal(s2AfterDrop.length, 1, 'S2: comment deliverable must survive body drop');
      assert.match(s2AfterDrop[0]!.message_id, /^inbox:/);
      assert.equal(s2AfterDrop[0]!.file_path, f2);

      // Scenario 3: comment -> body -> body drop (exposed, human_exposed_at set)
      await client.request({
        op: 'issue.create',
        issue: { id: 'I103', title: 'S3 comment->body exposed', body: '初始正文', exposeToOwner: true, status: 'doing' },
      });
      await client.request({
        op: 'inbox.post',
        message: { targetActorId: 'user', senderId: 'agent1', kind: 'issue_say', refId: 'I103', payload: { text: `先在评论展示 [[${f3}]]` } },
      });
      const s3CommentOnly = queryActiveDeliverables(db.raw, { sourceKind: 'issue', sourceId: 'I103' });
      assert.equal(s3CommentOnly.length, 1);
      const s3CommentExposedAt = s3CommentOnly[0]!.human_exposed_at;
      assert.ok(s3CommentExposedAt !== null && s3CommentExposedAt > 0);
      await new Promise((r) => setTimeout(r, 10));
      await client.request({
        op: 'issue.update',
        issue: { id: 'I103', body: `正文接管 ![[${f3}]]` },
      });
      const s3Both = queryActiveDeliverables(db.raw, { sourceKind: 'issue', sourceId: 'I103' });
      assert.equal(s3Both.length, 1, 'S3: dual source must project as 1 card');
      assert.equal(s3Both[0]!.message_id, 'body:I103');
      assert.equal(s3Both[0]!.file_role, 'embed');
      assert.equal(s3Both[0]!.human_exposed_at, s3CommentExposedAt, 'S3: earliest human_exposed_at must be merged');
      // Body drops link -> exposed body row is soft-retired, comment row stays active and visible!
      await client.request({
        op: 'issue.update',
        issue: { id: 'I103', body: '正文改写去掉链接' },
      });
      const s3AfterDrop = queryActiveDeliverables(db.raw, { sourceKind: 'issue', sourceId: 'I103' });
      assert.equal(s3AfterDrop.length, 1, 'S3: exposed comment deliverable must remain active after body drop');
      assert.match(s3AfterDrop[0]!.message_id, /^inbox:/);
      assert.equal(s3AfterDrop[0]!.human_exposed_at, s3CommentExposedAt);
      const s3BodyRetired = db.raw
        .prepare(`SELECT removed_from_source FROM deliverables WHERE source_kind = 'issue' AND source_id = 'I103' AND message_id = 'body:I103'`)
        .get() as { removed_from_source: number } | undefined;
      assert.equal(s3BodyRetired?.removed_from_source, 1);

      // Scenario 4: body -> comment -> body drop (exposed, human_exposed_at set)
      await client.request({
        op: 'issue.create',
        issue: { id: 'I104', title: 'S4 body->comment exposed', body: `正文首发 ![[${f4}]]`, exposeToOwner: true, status: 'doing' },
      });
      await new Promise((r) => setTimeout(r, 10));
      await client.request({
        op: 'inbox.post',
        message: { targetActorId: 'user', senderId: 'agent1', kind: 'issue_say', refId: 'I104', payload: { text: `评论同步 [[${f4}]]` } },
      });
      const s4Both = queryActiveDeliverables(db.raw, { sourceKind: 'issue', sourceId: 'I104' });
      assert.equal(s4Both.length, 1, 'S4: dual source must project as 1 card');
      assert.equal(s4Both[0]!.message_id, 'body:I104');
      assert.equal(s4Both[0]!.file_role, 'embed');
      await client.request({
        op: 'issue.update',
        issue: { id: 'I104', body: '正文移除链接' },
      });
      const s4AfterDrop = queryActiveDeliverables(db.raw, { sourceKind: 'issue', sourceId: 'I104' });
      assert.equal(s4AfterDrop.length, 1, 'S4: exposed comment deliverable must remain active after body drop');
      assert.match(s4AfterDrop[0]!.message_id, /^inbox:/);
      assert.ok(s4AfterDrop[0]!.human_exposed_at !== null);
      // searchDeliverables keeps file-body searchability AND dedupes same-issue hits to the active comment row
      const s4BodySearch = searchHits(db, 'deliverables', 'UniqueTokenBug6S4');
      assert.equal(s4BodySearch.length, 1);
      const s4IssueSearch = searchHits(db, 'deliverables', 'I104');
      assert.equal(s4IssueSearch.length, 1);
      assert.match(s4IssueSearch[0]!.message_id, /^inbox:/);
      assertFtsIntegrity(db.raw, 'deliverables_fts_v3');
    } finally {
      client.close();
      await server.close();
      db.close();
    }

    // Historical prod-style duplicate rows (I706 body+inbox, I348 3x inbox):
    // storage stays source-faithful & user_version untouched, while projection returns 1 merged card each!
    const rawSeed = new DatabaseSync(dbPath);
    const versionBefore = Number(
      (rawSeed.prepare('PRAGMA user_version').get() as { user_version: number }).user_version,
    );
    const insLegacy = rawSeed.prepare(
      `INSERT INTO deliverables
        (source_kind, source_id, file_n, file_path, file_name, file_format, file_role, message_id, from_actor, at, from_feed, title, human_exposed_at, removed_from_source)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, 0)`,
    );
    const legacySeeds = [
      ['issue', 'I706', 1, fHist1, 'recsys-context-learning-map-2026-12-16.html', 'html', 'link', 'body:I706', 'agent1', 10_000, 'I706 title', 9_500],
      ['issue', 'I706', 84269000, fHist1, 'recsys-context-learning-map-2026-12-16.html', 'html', 'embed', 'inbox:84259', 'agent1', 12_000, 'I706 title', 9_000],
      ['issue', 'I348', 81012000, fHist2, 'astra-audit-core-arch-2026-12-16.md', 'md', 'link', 'inbox:81002', 'agent1', 20_000, 'I348', 20_000],
      ['issue', 'I348', 81013000, fHist2, 'astra-audit-core-arch-2026-12-16.md', 'md', 'link', 'inbox:81003', 'agent1', 21_000, 'I348', 21_000],
      ['issue', 'I348', 81014000, fHist2, 'astra-audit-core-arch-2026-12-16.md', 'md', 'link', 'inbox:81004', 'agent1', 22_000, 'I348', 22_000],
    ] as const;
    for (const row of legacySeeds) {
      const res = insLegacy.run(...row);
      indexDeliverableInTx(rawSeed, {
        rowid: Number(res.lastInsertRowid),
        sourceKind: row[0],
        sourceId: row[1],
        fileN: row[2],
        filePath: row[3],
        fileName: row[4],
        fromActor: row[8],
        title: row[10],
        preExtractedBody: preExtractDeliverableBodyFromDisk(row[3], { workspaceRoots: [dir] }),
      });
    }
    rawSeed.close();

    const reopened = openKernelDb(dbPath);
    try {
      const versionAfter = Number(
        (reopened.raw.prepare('PRAGMA user_version').get() as { user_version: number }).user_version,
      );
      assert.equal(versionAfter, versionBefore, 'projection dedupe MUST NOT bump PRAGMA user_version');

      // Storage keeps all source-faithful rows intact (non-destructive!)
      const i706RawCount = Number(
        (reopened.raw.prepare(`SELECT COUNT(*) AS cnt FROM deliverables WHERE source_kind = 'issue' AND source_id = 'I706' AND removed_from_source = 0`).get() as { cnt: number }).cnt,
      );
      assert.equal(i706RawCount, 2, 'storage must preserve both body and comment rows non-destructively');

      // Projection collapses I706 to 1 canonical card with merged role/at/human_exposed_at
      const i706Proj = queryActiveDeliverables(reopened.raw, { sourceKind: 'issue', sourceId: 'I706' });
      assert.equal(i706Proj.length, 1);
      assert.equal(i706Proj[0]!.file_n, 1);
      assert.equal(i706Proj[0]!.message_id, 'body:I706');
      assert.equal(i706Proj[0]!.file_role, 'embed');
      assert.equal(i706Proj[0]!.at, 12_000);
      assert.equal(i706Proj[0]!.human_exposed_at, 9_000);

      // Projection collapses I348 3x inbox rows to 1 card with MAX(at) and earliest human_exposed_at
      const i348Proj = queryActiveDeliverables(reopened.raw, { sourceKind: 'issue', sourceId: 'I348' });
      assert.equal(i348Proj.length, 1);
      assert.equal(i348Proj[0]!.file_n, 81012000);
      assert.equal(i348Proj[0]!.at, 22_000);
      assert.equal(i348Proj[0]!.human_exposed_at, 20_000);

      assert.equal(searchHits(reopened, 'deliverables', 'UniqueTokenBug6Html').length > 0, true);
      assert.equal(searchHits(reopened, 'deliverables', 'UniqueTokenBug6Spec').length > 0, true);
      assertFtsIntegrity(reopened.raw, 'deliverables_fts_v3');
    } finally {
      reopened.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('masks credentials before persisting deliverables.content_excerpt and deliverables_fts_v3 (sync, async, and legacy excerpt fallback)', async () => {
    const dir = makeTmpDir('leaf-deliv-fts-redact-');
    const dbPath = path.join(dir, 'state.db');
    const delivDir = path.join(dir, 'deliverables', 'sample');
    fs.mkdirSync(delivDir, { recursive: true });

    const apiKey = ['sk', 'ant', 'api03-DeliverableFtsSecret987654'].join('-');
    const ghToken = ['ghp', 'DeliverableFtsToken1234567890'].join('_');
    const awsKey = ['AK', 'IA9876543210ABCDEF'].join('');
    const envSecretVal = 'opaque-deliverable-env-secret-4411';

    const mdPath = path.join(delivDir, 'audit.md');
    const htmlPath = path.join(delivDir, 'audit.html');
    fs.writeFileSync(
      mdPath,
      [
        '# Credential Audit Report',
        '',
        `Anchor: DELIV_REDACT_MD_ANCHOR_8812`,
        `Anthropic: ${apiKey}`,
        `GitHub: ${ghToken}`,
        `OPENAI_API_KEY=${envSecretVal}`,
      ].join('\n'),
      'utf8',
    );
    fs.writeFileSync(
      htmlPath,
      `<!doctype html><html><body><h1>HTML Audit</h1><p>DELIV_REDACT_HTML_ANCHOR_8813</p><pre>AWS=${awsKey}\nOPENAI_API_KEY=${envSecretVal}</pre></body></html>`,
      'utf8',
    );

    const syncExtracted = preExtractDeliverableBodyFromDisk('deliverables/sample/audit.md', { workspaceRoots: [dir] });
    const asyncExtracted = await preExtractDeliverableBodyFromDiskAsync('deliverables/sample/audit.html', { workspaceRoots: [dir] });
    assert.ok(syncExtracted);
    assert.ok(asyncExtracted);

    for (const secret of [apiKey, ghToken, envSecretVal]) {
      assert.equal(syncExtracted.excerpt.includes(secret), false, `sync excerpt must redact ${secret}`);
      assert.equal(syncExtracted.normBody.includes(secret.toLowerCase()), false, `sync normBody must redact ${secret}`);
    }
    assert.ok(syncExtracted.excerpt.includes('[REDACTED]'));
    assert.ok(syncExtracted.excerpt.includes('DELIV_REDACT_MD_ANCHOR_8812'));

    for (const secret of [awsKey, envSecretVal]) {
      assert.equal(asyncExtracted.excerpt.includes(secret), false, `async excerpt must redact ${secret}`);
      assert.equal(asyncExtracted.normBody.includes(secret.toLowerCase()), false, `async normBody must redact ${secret}`);
    }
    assert.ok(asyncExtracted.excerpt.includes('[REDACTED]'));
    assert.ok(asyncExtracted.excerpt.includes('DELIV_REDACT_HTML_ANCHOR_8813'));

    const db = openKernelDb(dbPath);
    try {
      const now = Date.now();
      seedRootActor(db, dir);
      const ins = db.raw.prepare(
        `INSERT INTO deliverables
          (source_kind, source_id, file_n, file_path, file_name, file_format, file_role, message_id, from_actor, at, from_feed, title, content_mtime, content_excerpt)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`,
      );
      const mdRowid = Number(
        ins.run('issue', 'sample-1', 1, 'deliverables/sample/audit.md', 'audit.md', 'md', 'report', 'm1', 'agent1', now, 'Audit MD', null, null).lastInsertRowid,
      );
      indexDeliverableInTx(db.raw, {
        rowid: mdRowid,
        sourceKind: 'issue',
        sourceId: 'sample-1',
        fileN: 1,
        filePath: 'deliverables/sample/audit.md',
        fileName: 'audit.md',
        fromActor: 'agent1',
        title: 'Audit MD',
        preExtractedBody: syncExtracted,
      });

      const htmlRowid = Number(
        ins.run('issue', 'sample-1', 2, 'deliverables/sample/audit.html', 'audit.html', 'html', 'report', 'm2', 'agent1', now, 'Audit HTML', null, null).lastInsertRowid,
      );
      indexDeliverableInTx(db.raw, {
        rowid: htmlRowid,
        sourceKind: 'issue',
        sourceId: 'sample-1',
        fileN: 2,
        filePath: 'deliverables/sample/audit.html',
        fileName: 'audit.html',
        fromActor: 'agent1',
        title: 'Audit HTML',
        preExtractedBody: asyncExtracted,
      });

      // Legacy missing-on-disk row with pre-existing unredacted content_excerpt must also redact when re-indexed
      const legacySecret = ['sk', 'proj', 'LegacyRowSecretValue1234567890'].join('-');
      const legacyRowid = Number(
        ins.run(
          'issue',
          'sample-2',
          1,
          'deliverables/sample/missing-legacy.md',
          'missing-legacy.md',
          'md',
          'report',
          'm3',
          'agent1',
          now,
          'Legacy Missing Report',
          now,
          `LEGACY_ANCHOR_8814 OPENAI_API_KEY=${legacySecret}`,
        ).lastInsertRowid,
      );
      indexDeliverableInTx(db.raw, {
        rowid: legacyRowid,
        sourceKind: 'issue',
        sourceId: 'sample-2',
        fileN: 1,
        filePath: 'deliverables/sample/missing-legacy.md',
        fileName: 'missing-legacy.md',
        fromActor: 'agent1',
        title: 'Legacy Missing Report',
        preExtractedBody: null,
      });

      const storedExcerpts = db.raw
        .prepare(`SELECT file_path, content_excerpt FROM deliverables WHERE file_path IN ('deliverables/sample/audit.md', 'deliverables/sample/audit.html')`)
        .all() as Array<{ file_path: string; content_excerpt: string | null }>;
      assert.equal(storedExcerpts.length, 2);
      for (const row of storedExcerpts) {
        const excerpt = row.content_excerpt ?? '';
        for (const secret of [apiKey, ghToken, awsKey, envSecretVal]) {
          assert.equal(excerpt.includes(secret), false, `persisted content_excerpt for ${row.file_path} must not contain raw secret`);
        }
      }

      for (const secret of [apiKey, ghToken, awsKey, envSecretVal, legacySecret]) {
        assert.equal(
          searchHits(db, 'deliverables', secret).length,
          0,
          `deliverables_fts_v3 must not match raw secret ${secret}`,
        );
      }
      assert.equal(searchHits(db, 'deliverables', 'DELIV_REDACT_MD_ANCHOR_8812').length, 1);
      assert.equal(searchHits(db, 'deliverables', 'DELIV_REDACT_HTML_ANCHOR_8813').length, 1);
      assert.equal(searchHits(db, 'deliverables', 'LEGACY_ANCHOR_8814').length, 1);
      assertFtsIntegrity(db.raw, 'deliverables_fts_v3');
    } finally {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
