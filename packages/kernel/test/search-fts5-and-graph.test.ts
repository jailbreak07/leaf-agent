import { searchHits } from './search-hits.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import { ReadOnlyStoreContext, SearchReadOnlyQueries } from '../../store/src/index.ts';
import {
  indexInboxInTx,
  indexMessageMetaInTx,
  KernelClient,
  KernelServer,
  MESSAGES_META_FTS_SUMMARY_MAX_CHARS,
  FTS5_LEXICAL_V2_SENTINEL,
  openKernelDb,
  rebuildAllSearchIndexesInTx,
  rebuildSearchGraphInTx,
  RetentionGc,
  SCHEMA_VERSION,
} from '../src/index.ts';
import type { KernelHandlerContext } from '../src/protocol/handlers/handler-context.ts';
import { execIssueCreate, execIssueUpdate } from '../src/protocol/handlers/issues.ts';
import { prepareKernelStatements } from '../src/protocol/statements.ts';
import { GroupCommitQueue, isSqliteInfraError } from '../src/store/group-commit.ts';
import {
  DEFAULT_BOUNDARY_BATCHES_RETENTION_MS,
  DEFAULT_INACTIVE_VIEW_ENTRIES_RETENTION_MS,
} from '../src/store/retention-gc.ts';
import {
  beginPendingDeliverableBodyTx,
  flushPendingDeliverableBodies,
  getPendingDeliverableBodyCount,
  indexDeliverableInTx,
  preExtractDeliverableBodyFromDisk,
  readBoundedUtf8File,
  rollbackPendingDeliverableBodyTx,
  truncateUtf8Bytes,
} from '../src/store/search-index-writer.ts';
import { assertFtsIntegrity, makeTmpDir, openTempKernelDb, startTestKernel } from './helpers.ts';

function mkTmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function readEdgeKeys(raw: DatabaseSync, srcKind: string, srcId: string): Set<string> {
  const rows = raw
    .prepare(`SELECT edge_type, dst_kind, dst_id FROM search_edges WHERE src_kind = ? AND src_id = ?`)
    .all(srcKind, srcId) as Array<{ edge_type: string; dst_kind: string; dst_id: string }>;
  return new Set(rows.map((e) => `${e.edge_type}:${e.dst_kind}:${e.dst_id}`));
}

describe('Search FTS5 Lexical v2 & Cross-Scope Ranking Contract', () => {
  it('ranks exact "raft" with 0% draft/craft noise, weighted bm25(id,title,body), and sub-20ms CJK & mixed CJK+English FTS5', async () => {
    const k = await startTestKernel({ prefix: 'leaf-search-fts-rank-' });
    try {
      for (let i = 1; i <= 40; i += 1) {
        await k.client.request({
          op: 'issue.create',
          issue: {
            id: `I${100 + i}`,
            title: `Blog draft ${i} & craft notes`,
            body: `Overdraft spacecraft drafts draft draft item ${i}`,
          },
        });
      }
      await k.client.request({
        op: 'issue.create',
        issue: {
          id: 'I551',
          title: 'Code Raft consensus engine',
          body: 'Distributed raft state machine replication.',
        },
      });
      await k.client.request({
        op: 'issue.create',
        issue: {
          id: 'I574',
          title: '搜索栈架构演进',
          body: '讨论raft算法与SQLite路由优化，彻底消除draft误召回。hello RunnerCtxProxy world.',
        },
      });

      const raftHits = searchHits(k.db, 'issues', 'raft', 50);
      assert.deepEqual(
        raftHits.map((r) => r.id),
        ['I551', 'I574'],
        'raft must match ONLY true raft issues with 0% draft/craft noise and title ranked above body',
      );

      assert.deepEqual(
        searchHits(k.db, 'issues', '"RunnerCtxProxy world"', 10).map((r) => r.id),
        ['I574'],
        'exact quoted phrase across camelCase token must preserve adjacency',
      );
      assert.deepEqual(
        searchHits(k.db, 'issues', 'Ctx', 10).map((r) => r.id),
        ['I574'],
        'split camelCase sub-token must still match',
      );

      const idHits = searchHits(k.db, 'issues', 'I574', 10);
      assert.equal(idHits.length, 1);
      assert.equal(idHits[0]!.id, 'I574');

      const t0 = performance.now();
      const routeHits = searchHits(k.db, 'issues', '路由', 10);
      const archHits = searchHits(k.db, 'issues', '架构', 10);
      const mixedHits = searchHits(k.db, 'issues', '讨论raft算法', 10);
      const elapsedMs = performance.now() - t0;

      assert.deepEqual(routeHits.map((r) => r.id), ['I574']);
      assert.deepEqual(archHits.map((r) => r.id), ['I574']);
      assert.deepEqual(mixedHits.map((r) => r.id), ['I574', 'I551']);
      assert.ok(elapsedMs < 20, `expected fast FTS5 CJK+mixed queries, took ${elapsedMs.toFixed(2)}ms`);

      const directFts = k.db.raw
        .prepare(`SELECT rowid FROM issues_fts_v2 WHERE issues_fts_v2 MATCH '"路 由"'`)
        .all();
      assert.equal(directFts.length, 1);
    } finally {
      await k.cleanup();
    }
  });

  it('prevents cross-scope starvation via RRF (k=60) when issues has 55 hits', async () => {
    const k = await startTestKernel({ prefix: 'leaf-search-fts-rrf-' });
    const wsDir = path.join(k.dir, 'ws');
    fs.mkdirSync(wsDir, { recursive: true });
    try {
      await k.client.request({
        op: 'actor.upsert',
        actor: { id: 'root', kind: 'root', name: 'Root', status: 'idle', workDir: wsDir },
      });

      fs.writeFileSync(
        path.join(wsDir, 'spec.md'),
        '# Consensus Specification\n\nLive workspace file mentioning consensus.\n',
        'utf8',
      );

      for (let i = 1; i <= 55; i += 1) {
        await k.client.request({
          op: 'issue.create',
          issue: {
            id: `I${i}`,
            title: `Consensus issue ${i}`,
            body: `Detailed consensus protocol discussion ${i} with [[${path.join(wsDir, 'spec.md')}]]`,
          },
        });
      }
      await k.client.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'root',
          senderId: 'worker-1',
          kind: 'issue_say',
          refId: 'I1',
          payload: { text: 'Critical consensus quorum decision in issue_say comment.' },
        },
      });
      await k.client.request({
        op: 'note.create',
        note: {
          id: 'mem-rrf',
          actorId: 'root',
          systemPin: true,
          scope: 'global',
          topic: 'Consensus rule',
          content: 'Always verify consensus quorum before failover.',
        },
      });
      await k.client.request({
        op: 'note.create',
        note: {
          actorId: 'root',
          content: 'Pinned consensus architecture summary stored in meta.content.',
        },
      });

      const storeCtx = new ReadOnlyStoreContext({ dbPath: k.dbPath, tracesDir: k.tracesDir });
      try {
        const queries = new SearchReadOnlyQueries(storeCtx);
        const res = await queries.searchAsync('consensus', 20, 'all', { cwd: wsDir });
        assert.equal(res.hits.length, 20);
        assert.equal(res.truncated, true);
        assert.ok(typeof res.next === 'string' && res.next.startsWith('f20t'), `expected cursor token f20t..., got ${res.next}`);
        const page2 = await queries.searchAsync('consensus', 20, 'all', { cwd: wsDir, cursor: res.next });
        assert.equal(page2.hits.length, 20);
        const page1Ids = new Set(res.hits.map((h) => `${h.kind}:${h.id}`));
        assert.ok(page2.hits.every((h) => !page1Ids.has(`${h.kind}:${h.id}`)), 'cursor page 2 must not overlap page 1');
        const kinds = new Set(res.hits.map((h) => h.kind));
        assert.ok(kinds.has('issue'), 'expected issues in top 20');
        assert.ok(kinds.has('inbox'), 'expected inbox NOT starved by 55 issues');
        assert.ok(res.hits.some((h) => h.id === 'mem-rrf'), 'expected systemPin memory note NOT starved by 55 issues');
        assert.ok(kinds.has('deliverable'), 'expected deliverables NOT starved by 55 issues');
        assert.ok(kinds.has('docs'), 'expected docs NOT starved by 55 issues');
        assert.ok(kinds.has('message'), 'expected messages NOT starved by 55 issues');
      } finally {
        storeCtx.close();
      }
    } finally {
      await k.cleanup();
    }
  });

  it('indexes inbox (issue_say) + messages_meta (meta.content compact/say/note), updates cleanly, and cleans up via pure-SQL AFTER DELETE triggers without JS UDFs', async () => {
    const dir = makeTmpDir('leaf-search-fts-writers-');
    const k = await startTestKernel({ dir });
    try {
      try {
        await k.client.request({
          op: 'actor.upsert',
          actor: { id: 'root', kind: 'root', name: 'Root', status: 'idle' },
        });

        await k.client.request({
          op: 'issue.create',
          issue: { id: 'I500', title: 'Initial alpha', body: 'Old body alpha_old_token' },
        });
        assert.equal(searchHits(k.db, 'issues', 'alpha_old_token').length, 1);
        await k.client.request({
          op: 'issue.update',
          issue: { id: 'I500', title: 'Updated beta', body: 'New body beta_new_token' },
        });
        assert.equal(searchHits(k.db, 'issues', 'alpha_old_token').length, 0);
        assert.equal(searchHits(k.db, 'issues', 'beta_new_token').length, 1);

        const posted = await k.client.request<{ inboxSeq: number }>({
          op: 'inbox.post',
          message: {
            targetActorId: 'root',
            senderId: 'worker-a',
            kind: 'issue_say',
            refId: 'I500',
            payload: { text: '架构评审通过 issue_say_unique_token' },
          },
        });
        await k.client.request({
          op: 'inbox.post',
          message: {
            targetActorId: 'root',
            senderId: 'worker-a',
            kind: 'issue_say',
            refId: 'I500',
            payload: { text: '架构评审通过 issue_say_unique_token', cc: 1 },
          },
        });
        const inboxHits = searchHits(k.db, 'inbox', 'issue_say_unique_token');
        assert.equal(inboxHits.length, 1, 'primary issue_say indexed and cc:1 duplicate skipped');
        assert.equal(inboxHits[0]!.id, 'inbox:' + posted.inboxSeq);

        await k.client.request({
          op: 'boundary.commit',
          boundary: {
            actorId: 'root',
            actorStatus: 'idle',
            messages: [
              {
                id: 'say-empty-sum',
                role: 'assistant',
                kind: 'say',
                summary: '',
                meta: { content: 'Detailed say body only in meta_content_say_token' },
              },
            ],
          },
        });
        await k.client.request({
          op: 'compact.commit',
          compact: {
            actorId: 'root',
            notes: [{ content: 'Compact checkpoint containing compact_meta_token_xyz' }],
          },
        });
        assert.equal(searchHits(k.db, 'messages', 'meta_content_say_token').length, 1);
        assert.equal(searchHits(k.db, 'messages', 'compact_meta_token_xyz').length, 1);
      } finally {
        await k.cleanup();
      }

      // Open raw DatabaseSync (simulating external sqlite3 CLI with ZERO JS UDFs registered)
      const rawDb = new DatabaseSync(k.dbPath);
      try {
        rawDb.exec(`
          DELETE FROM issues WHERE id = 'I500';
          DELETE FROM inbox WHERE kind = 'issue_say';
          DELETE FROM messages_meta WHERE id = 'say-empty-sum';
        `);
        assert.equal(
          rawDb.prepare(`SELECT rowid FROM issues_fts_v2 WHERE issues_fts_v2 MATCH '"beta_new_token"'`).all().length,
          0,
        );
        assert.equal(
          rawDb.prepare(`SELECT rowid FROM inbox_fts_v2 WHERE inbox_fts_v2 MATCH '"issue_say_unique_token"'`).all().length,
          0,
        );
        assert.equal(
          rawDb
            .prepare(`SELECT rowid FROM messages_meta_fts_v2 WHERE messages_meta_fts_v2 MATCH '"meta_content_say_token"'`)
            .all().length,
          0,
        );
        for (const tbl of [
          'issues_fts_v2',
          'inbox_fts_v2',
          'messages_meta_fts_v2',
          'deliverables_fts_v3',
        ]) {
          rawDb.exec(`INSERT INTO ${tbl}(${tbl}) VALUES('integrity-check');`);
        }
      } finally {
        rawDb.close();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('resolves unspaced multi-word CJK queries via ICU segmentation + 2-pass AND->OR bm25 fallback without breaking -F fixed mode', async () => {
    const k = await startTestKernel({ prefix: 'leaf-search-fts-cjk-' });
    try {
      await k.client.request({
        op: 'issue.create',
        issue: {
          id: 'I574',
          title: '统一搜索栈演进',
          body: '探索推荐式语义/混合召回与主动召回方案。',
        },
      });
      await k.client.request({
        op: 'issue.create',
        issue: {
          id: 'I575',
          title: '召回日志汇总',
          body: '仅记录召回延迟。',
        },
      });
      await k.client.request({
        op: 'issue.create',
        issue: {
          id: 'I2680',
          title: '写盘 ~80–90 GB/天 优化',
          body: '排查数据库高频写入导致硬盘写放大与磨损问题。',
        },
      });

      const storeCtx = new ReadOnlyStoreContext({ dbPath: k.dbPath, tracesDir: k.tracesDir });
      try {
        const queries = new SearchReadOnlyQueries(storeCtx);

        const semRes = queries.search('语义召回 主动推荐', 10, 'issues');
        assert.deepEqual(semRes.hits.map((h) => h.id), ['I574', 'I575']);

        const diskRes = queries.search('如何降低数据库频繁写入硬盘损耗', 10, 'issues');
        assert.equal(diskRes.hits[0]!.id, 'I2680');

        assert.equal(queries.search('如何降低数据库频繁写入硬盘损耗', 10, 'issues', { fixed: true }).hits.length, 0);
        assert.equal(queries.search('语义召回 主动推荐', 10, 'issues', { fixed: true }).hits.length, 0);
      } finally {
        storeCtx.close();
      }
    } finally {
      await k.cleanup();
    }
  });
});

describe('Search Graph Indexing & Backfill Contract (close summaries, compact handoffs, inbox)', () => {
  it('indexes unexposed issue_close_events.summary into issues_fts_v2 and search_edges on close and preserves them across rebuilds', async () => {
    const k = await startTestKernel({ prefix: 'leaf-search-graph-close-' });
    try {
      await k.client.request({
        op: 'actor.upsert',
        actor: { id: 'root', kind: 'root', name: 'Root', status: 'idle' },
      });

      const created = await k.client.request<{ id: string }>({
        op: 'issue.create',
        issue: {
          title: 'Delegate timeout handling cleanup',
          body: 'Fix timeout edge case cleanly.',
        },
      });

      const closeSummary =
        '已合入 main（7a25c9cf4）：在 packages/execd/src/delegate/rpc-runner.ts 补齐超时回收并联动 I4200。';
      await k.client.request({
        op: 'issue.update',
        issue: {
          id: created.id,
          status: 'done',
          closeSummary,
        },
      });

      const closeRow = k.db.raw
        .prepare(`SELECT summary, inbox_seq FROM issue_close_events WHERE issue_id = ? LIMIT 1`)
        .get(created.id) as { summary: string; inbox_seq: number | null } | undefined;
      assert.equal(closeRow?.inbox_seq, null);
      assert.equal(closeRow?.summary, closeSummary);

      const ftsHits = k.db.raw
        .prepare(`SELECT i.id FROM issues_fts_v2 f JOIN issues i ON i.rowid = f.rowid WHERE issues_fts_v2 MATCH ?`)
        .all('"7a25c9cf4"') as Array<{ id: string }>;
      assert.deepEqual(ftsHits.map((r) => r.id), [created.id]);

      const edgeKeys = readEdgeKeys(k.db.raw, 'issue', created.id);
      assert.ok(edgeKeys.has('mentions_commit:commit:7a25c9cf4'));
      assert.ok(edgeKeys.has('mentions_file:code_file:packages/execd/src/delegate/rpc-runner.ts'));
      assert.ok(edgeKeys.has('mentions_issue:issue:I4200'));

      k.db.inTransaction(() => {
        rebuildAllSearchIndexesInTx(k.db.raw);
      });
      const afterRebuildFts = k.db.raw
        .prepare(`SELECT i.id FROM issues_fts_v2 f JOIN issues i ON i.rowid = f.rowid WHERE issues_fts_v2 MATCH ?`)
        .all('"7a25c9cf4"') as Array<{ id: string }>;
      assert.deepEqual(afterRebuildFts.map((r) => r.id), [created.id]);

      const rebuildEdgeKeys = readEdgeKeys(k.db.raw, 'issue', created.id);
      assert.ok(rebuildEdgeKeys.has('mentions_commit:commit:7a25c9cf4'));
      assert.ok(rebuildEdgeKeys.has('mentions_file:code_file:packages/execd/src/delegate/rpc-runner.ts'));
    } finally {
      await k.cleanup();
    }
  });

  it('indexes kind=compact and issue_say / Owner user_message into search_edges and cleans up on inbox delete', () => {
    const t = openTempKernelDb('leaf-search-graph-backfill-');
    const now = 1_790_000_000_000;
    try {
      const rCompact = t.db.raw
        .prepare(
          `INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, trace_id, token_count, cost_cents, created_at, meta)
           VALUES ('note501', 'agent1', NULL, 'system', 'compact', 'Compact handoff for I4300', NULL, 50, 0, ?, ?)`,
        )
        .run(
          now,
          JSON.stringify({
            content: 'Compact handoff for I4300 touching skills/compact/SKILL.md and commit 76641baf5.',
            sources: ['I4300'],
          }),
        );
      indexMessageMetaInTx(t.db.raw, {
        rowid: Number(rCompact.lastInsertRowid),
        id: 'note501',
        role: 'system',
        kind: 'compact',
        actorId: 'agent1',
        summary: 'Compact handoff for I4300',
        meta: {
          content: 'Compact handoff for I4300 touching skills/compact/SKILL.md and commit 76641baf5.',
          sources: ['I4300'],
        },
      });

      const compactTemp = t.db.raw
        .prepare(`SELECT valid_at FROM search_temporal WHERE entity_kind = 'note' AND entity_id = 'note501'`)
        .get() as { valid_at: number } | undefined;
      assert.equal(compactTemp?.valid_at, now, 'kind=compact must be recorded in search_temporal');

      const compactEdges = readEdgeKeys(t.db.raw, 'note', 'note501');
      assert.ok(compactEdges.has('mentions_issue:issue:I4300'));
      assert.ok(compactEdges.has('mentions_file:code_file:skills/compact/SKILL.md'));
      assert.ok(compactEdges.has('mentions_commit:commit:76641baf5'));

      const insInbox = t.db.raw.prepare(
        `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, read_urgency, deliver_at, drained_at, created_at)
         VALUES ('agent1', ?, ?, ?, ?, 'normal', ?, NULL, ?)`,
      );
      const seqIssueSay = Number(
        insInbox.run(
          'user',
          'issue_say',
          'I4300',
          JSON.stringify({ text: 'Owner拍板：skills/compact/SKILL.md 保留 24c79d95b 口径' }),
          now,
          now,
        ).lastInsertRowid,
      );
      indexInboxInTx(t.db.raw, {
        seq: seqIssueSay,
        senderId: 'user',
        targetActorId: 'agent1',
        refId: 'I4300',
        kind: 'issue_say',
        payload: { text: 'Owner拍板：skills/compact/SKILL.md 保留 24c79d95b 口径' },
      });

      const seqOwnerMsg = Number(
        insInbox.run(
          'im:feishu:u1',
          'user_message',
          null,
          JSON.stringify({ text: 'Check I4353 and packages/store/src/search-graph.ts' }),
          now,
          now,
        ).lastInsertRowid,
      );
      indexInboxInTx(t.db.raw, {
        seq: seqOwnerMsg,
        senderId: 'im:feishu:u1',
        targetActorId: 'agent1',
        refId: null,
        kind: 'user_message',
        payload: { text: 'Check I4353 and packages/store/src/search-graph.ts' },
      });

      const seqSpoofed = Number(
        insInbox.run(
          'worker-1',
          'user_message',
          'I4300',
          JSON.stringify({ text: 'Spoofed worker message mentioning skills/compact/SKILL.md' }),
          now,
          now,
        ).lastInsertRowid,
      );
      indexInboxInTx(t.db.raw, {
        seq: seqSpoofed,
        senderId: 'worker-1',
        targetActorId: 'agent1',
        refId: 'I4300',
        kind: 'user_message',
        payload: { text: 'Spoofed worker message mentioning skills/compact/SKILL.md' },
      });

      const sayEdges = readEdgeKeys(t.db.raw, 'inbox', `inbox:${seqIssueSay}`);
      assert.ok(sayEdges.has('mentions_issue:issue:I4300'));
      assert.ok(sayEdges.has('mentions_file:code_file:skills/compact/SKILL.md'));
      assert.ok(sayEdges.has('mentions_commit:commit:24c79d95b'));

      const ownerEdges = readEdgeKeys(t.db.raw, 'inbox', `inbox:${seqOwnerMsg}`);
      assert.ok(ownerEdges.has('mentions_issue:issue:I4353'));
      assert.ok(ownerEdges.has('mentions_file:code_file:packages/store/src/search-graph.ts'));

      const spoofedCount = Number(
        (
          t.db.raw
            .prepare(`SELECT COUNT(*) AS c FROM search_edges WHERE src_kind = 'inbox' AND src_id = ?`)
            .get(`inbox:${seqSpoofed}`) as { c: number }
        ).c,
      );
      assert.equal(spoofedCount, 0, 'non-Owner user_message must NOT produce graph edges');

      t.db.raw.prepare(`DELETE FROM inbox WHERE seq = ?`).run(seqOwnerMsg);
      const afterDelCount = Number(
        (
          t.db.raw
            .prepare(`SELECT COUNT(*) AS c FROM search_edges WHERE src_kind = 'inbox' AND src_id = ?`)
            .get(`inbox:${seqOwnerMsg}`) as { c: number }
        ).c,
      );
      assert.equal(afterDelCount, 0);

      t.db.inTransaction(() => {
        rebuildSearchGraphInTx(t.db.raw);
      });
      assert.ok(
        t.db.raw
          .prepare(`SELECT 1 FROM search_edges WHERE src_kind = 'inbox' AND src_id = ? AND dst_id = 'skills/compact/SKILL.md'`)
          .get(`inbox:${seqIssueSay}`),
      );
    } finally {
      t.cleanup();
    }
  });
});

{
  function make16KbToolOutput(index: number): string {
    const lines: string[] = [];
    for (let j = 0; j < 220; j += 1) {
      lines.push(
        `[2026-12-12T16:${String(index % 60).padStart(2, '0')}:${String(j % 60).padStart(2, '0')}Z] ` +
          `execd/tool_${index}/line_${j} status=ok hash=${(index * 997 + j * 31).toString(36)} ` +
          `TOOL_NOISE_TOKEN_${index}_${j}`,
      );
    }
    return lines.join('\n').slice(0, 16_384);
  }

  describe('FTS5 large-tool-log slimming, cold/hot GC, active=1 filters, and note.unpin CAS fix', () => {
    it('excludes tool/noise rows, truncates >2KB summaries, preserves all raw data & transitions, and cuts DB size & WAL write amplification 55%+', () => {
      const dir = makeTmpDir('leaf-i3542-fts-bench-');
      try {
        // 1. Functional & trigger transition correctness on a fresh KernelDb
        const db = openKernelDb(path.join(dir, 'functional.db'));
        try {
          const now = Date.now();
          const ins = db.raw.prepare(
            `INSERT INTO messages_meta
              (id, actor_id, turn_id, role, kind, summary, trace_id, token_count, cost_cents, created_at, meta)
             VALUES (?, ?, ?, ?, ?, ?, ?, 100, 0, ?, '{}')`,
          );

          const addMsg = (
            id: string,
            actorId: string,
            turnId: string,
            role: string,
            kind: string,
            summary: string,
            traceId: string | null,
            ts: number,
          ) => {
            const res = ins.run(id, actorId, turnId, role, kind, summary, traceId, ts);
            indexMessageMetaInTx(db.raw, {
              rowid: Number(res.lastInsertRowid),
              id,
              role,
              kind,
              actorId,
              summary,
              meta: '{}',
            });
          };

          const toolBody = make16KbToolOutput(1);
          addMsg('tool-1', 'worker-a', 'turn-1', 'tool', 'tool', toolBody, 'tr-tool-1', now + 1);
          addMsg('tool-2', 'worker-a', 'turn-1', 'user', 'tool_result', 'TOOL_RESULT_SECRET_999', 'tr-tool-2', now + 2);
          addMsg('cmd-1', 'worker-a', 'turn-1', 'system', 'command', 'COMMAND_STDOUT_SECRET_888', null, now + 3);
          addMsg('nf-1', 'worker-a', 'turn-1', 'system', 'note-files', 'NOTE_FILES_MANIFEST_777', null, now + 4);
          addMsg('empty-1', 'worker-a', 'turn-1', 'assistant', 'say', '', null, now + 5);

          // Long assistant message (>4KB): prefix within 4096 chars is searchable, tail beyond 4096 chars is NOT in FTS
          const prefixToken = 'PREFIX_SEARCHABLE_ALPHA';
          const tailToken = 'TAIL_TRUNCATED_OMEGA';
          const longSummary =
            `${prefixToken} ` +
            'x'.repeat(MESSAGES_META_FTS_SUMMARY_MAX_CHARS + 500) +
            ` ${tailToken}`;
          addMsg('msg-long', 'worker-a', 'turn-2', 'assistant', 'say', longSummary, 'tr-long', now + 6);
          addMsg('msg-note', 'worker-b', 'turn-3', 'system', 'note', '架构优化与冷热分层治理报告', 'tr-note', now + 7);
          addMsg('msg-user', 'worker-b', 'turn-3', 'user', 'input', '请核查分布式追踪索引体积', null, now + 8);

          // Raw data & exact lookups in messages_meta stay 100% untouched
          const rawTool = db.raw
            .prepare(`SELECT id, actor_id, turn_id, trace_id, length(summary) AS len FROM messages_meta WHERE id = 'tool-1'`)
            .get() as { id: string; actor_id: string; turn_id: string; trace_id: string; len: number };
          assert.equal(rawTool.id, 'tool-1');
          assert.equal(rawTool.actor_id, 'worker-a');
          assert.equal(rawTool.turn_id, 'turn-1');
          assert.equal(rawTool.trace_id, 'tr-tool-1');
          assert.equal(rawTool.len, toolBody.length);

          const rawLong = db.raw
            .prepare(`SELECT summary FROM messages_meta WHERE id = 'msg-long'`)
            .get() as { summary: string };
          assert.equal(rawLong.summary.length, longSummary.length);
          assert.ok(rawLong.summary.includes(tailToken), 'raw summary must never be truncated');

          // FTS excludes tool/tool_result/command/note-files/empty rows
          assert.equal(searchHits(db, 'messages', 'TOOL_NOISE_TOKEN_1_0').length, 0);
          assert.equal(searchHits(db, 'messages', 'TOOL_RESULT_SECRET_999').length, 0);
          assert.equal(searchHits(db, 'messages', 'COMMAND_STDOUT_SECRET_888').length, 0);
          assert.equal(searchHits(db, 'messages', 'NOTE_FILES_MANIFEST_777').length, 0);

          // FTS indexes <= 2048 chars of assistant/user/note summaries and skips > 2048 tail
          assert.deepEqual(searchHits(db, 'messages', prefixToken).map((r) => r.id), ['msg-long']);
          assert.equal(searchHits(db, 'messages', tailToken).length, 0);
          assert.deepEqual(searchHits(db, 'messages', '冷热分层').map((r) => r.id), ['msg-note']);
          assert.deepEqual(searchHits(db, 'messages', '追踪索引').map((r) => r.id), ['msg-user']);

          // Verify messages_meta_fts_v2 columns & tool exclusion
          const ftsCols = (db.raw.prepare(`PRAGMA table_info(messages_meta_fts_v2)`).all() as Array<{ name: string }>).map(
            (c) => c.name,
          );
          assert.deepEqual(ftsCols, ['id', 'kind', 'actor_id', 'text']);
          assert.ok(searchHits(db, 'messages', 'worker-b').some((r) => r.id === 'msg-note'));
          assert.ok(searchHits(db, 'messages', 'note').some((r) => r.id === 'msg-note'));
          assert.equal(searchHits(db, 'messages', 'tool').length, 0, 'exact kind=tool lookup must exclude tool rows');

          // Single-writer index transitions (indexable <-> non-indexable, tail-only edit, pure-SQL delete trigger)
          assertFtsIntegrity(db.raw);
          // 1. Edit only beyond 4096 chars -> stays indexed & valid
          const updatedLong = `${prefixToken} ` + 'x'.repeat(MESSAGES_META_FTS_SUMMARY_MAX_CHARS + 500) + ' DIFFERENT_TAIL';
          db.raw
            .prepare(`UPDATE messages_meta SET summary = ? WHERE id = 'msg-long'`)
            .run(updatedLong);
          indexMessageMetaInTx(db.raw, {
            id: 'msg-long',
            role: 'assistant',
            kind: 'say',
            actorId: 'worker-a',
            summary: updatedLong,
            meta: '{}',
          });
          assert.deepEqual(searchHits(db, 'messages', prefixToken).map((r) => r.id), ['msg-long']);
          assertFtsIntegrity(db.raw);
          // 2. Non-indexable -> indexable (empty-1 gets text)
          db.raw
            .prepare(`UPDATE messages_meta SET summary = 'TRANSITION_BECAME_INDEXABLE' WHERE id = 'empty-1'`)
            .run();
          indexMessageMetaInTx(db.raw, {
            id: 'empty-1',
            role: 'assistant',
            kind: 'say',
            actorId: 'worker-a',
            summary: 'TRANSITION_BECAME_INDEXABLE',
            meta: '{}',
          });
          assert.deepEqual(searchHits(db, 'messages', 'TRANSITION_BECAME_INDEXABLE').map((r) => r.id), ['empty-1']);
          assertFtsIntegrity(db.raw);
          // 3. Indexable -> non-indexable (kind changed to tool)
          db.raw
            .prepare(`UPDATE messages_meta SET kind = 'tool' WHERE id = 'empty-1'`)
            .run();
          indexMessageMetaInTx(db.raw, {
            id: 'empty-1',
            role: 'assistant',
            kind: 'tool',
            actorId: 'worker-a',
            summary: 'TRANSITION_BECAME_INDEXABLE',
            meta: '{}',
          });
          assert.equal(searchHits(db, 'messages', 'TRANSITION_BECAME_INDEXABLE').length, 0);
          assertFtsIntegrity(db.raw);
          // 4. Delete both indexed and non-indexed rows (pure-SQL AFTER DELETE trigger cleans FTS5 v2)
          db.raw.prepare(`DELETE FROM messages_meta WHERE id IN ('tool-1', 'msg-long', 'empty-1')`).run();
          assert.equal(searchHits(db, 'messages', prefixToken).length, 0);
          assertFtsIntegrity(db.raw);
        } finally {
          db.close();
        }

        // 2. Realistic size & WAL write amplification benchmark (200 x 16KB tool logs + 100 normal messages)
        const measureFixture = (legacy: boolean): { dbBytes: number; walBytes: number; ftsBytes: number } => {
          const dbPath = path.join(dir, legacy ? 'bench-legacy.db' : 'bench-slim.db');
          const db = openKernelDb(dbPath);
          try {
            if (legacy) {
              // Reinstall legacy v5 FTS5 definition (indexes all rows incl. tool, full summary, kind, actor_id)
              db.raw.exec(`
                DROP TRIGGER IF EXISTS trg_messages_meta_ai;
                DROP TRIGGER IF EXISTS trg_messages_meta_ad;
                DROP TRIGGER IF EXISTS trg_messages_meta_au;
                DROP TABLE IF EXISTS messages_meta_fts;
                DROP VIEW IF EXISTS messages_meta_search_view;
                CREATE VIRTUAL TABLE messages_meta_fts USING fts5(
                  summary, kind, actor_id, content='messages_meta', content_rowid='rowid', tokenize='trigram'
                );
                CREATE TRIGGER trg_messages_meta_ai AFTER INSERT ON messages_meta BEGIN
                  INSERT INTO messages_meta_fts(rowid, summary, kind, actor_id)
                  VALUES (new.rowid, new.summary, new.kind, new.actor_id);
                END;
              `);
            }
            db.checkpoint('TRUNCATE');
            const baseDbBytes = fs.statSync(dbPath).size;

            const ins = db.raw.prepare(
              `INSERT INTO messages_meta
                (id, actor_id, turn_id, role, kind, summary, trace_id, token_count, cost_cents, created_at, meta)
               VALUES (?, ?, ?, ?, ?, ?, NULL, 100, 0, ?, '{}')`,
            );
            db.inTransaction(() => {
              for (let i = 0; i < 200; i += 1) {
                const res = ins.run(
                  `tool-${i}`,
                  `worker-${i % 5}`,
                  `turn-${i % 20}`,
                  'tool',
                  'tool',
                  make16KbToolOutput(i),
                  10_000 + i,
                );
                if (!legacy) {
                  indexMessageMetaInTx(db.raw, {
                    rowid: Number(res.lastInsertRowid),
                    id: `tool-${i}`,
                    role: 'tool',
                    kind: 'tool',
                    actorId: `worker-${i % 5}`,
                    summary: make16KbToolOutput(i),
                    meta: '{}',
                  });
                }
              }
              for (let i = 0; i < 100; i += 1) {
                const role = i % 2 === 0 ? 'assistant' : 'user';
                const kind = i % 3 === 0 ? 'note' : 'say';
                const summary = `Verified architecture milestone ${i} with clean storage boundaries and index latency.`;
                const res = ins.run(
                  `msg-${i}`,
                  `worker-${i % 5}`,
                  `turn-${i % 20}`,
                  role,
                  kind,
                  summary,
                  20_000 + i,
                );
                if (!legacy) {
                  indexMessageMetaInTx(db.raw, {
                    rowid: Number(res.lastInsertRowid),
                    id: `msg-${i}`,
                    role,
                    kind,
                    actorId: `worker-${i % 5}`,
                    summary,
                    meta: '{}',
                  });
                }
              }
            });
            const walBytes = fs.existsSync(`${dbPath}-wal`) ? fs.statSync(`${dbPath}-wal`).size : 0;
            db.checkpoint('TRUNCATE');
            const dbBytes = Math.max(1, fs.statSync(dbPath).size - baseDbBytes);
            const ftsDataTbl = legacy ? 'messages_meta_fts_data' : 'messages_meta_fts_v2_data';
            const ftsBytes = Number(
              (
                db.raw
                  .prepare(`SELECT COALESCE(SUM(length(block)), 0) AS b FROM ${ftsDataTbl}`)
                  .get() as { b: number }
              ).b,
            );
            return { dbBytes, walBytes, ftsBytes };
          } finally {
            db.close();
          }
        };

        const legacyMetrics = measureFixture(true);
        const slimMetrics = measureFixture(false);
        const dbReductionPct = (1 - slimMetrics.dbBytes / legacyMetrics.dbBytes) * 100;
        const walReductionPct = (1 - slimMetrics.walBytes / legacyMetrics.walBytes) * 100;
        const ftsReductionPct = (1 - slimMetrics.ftsBytes / legacyMetrics.ftsBytes) * 100;

        assert.ok(
          dbReductionPct >= 55,
          `Expected >=55% DB size reduction on 16KB tool fixture, got ${dbReductionPct.toFixed(1)}%`,
        );
        assert.ok(
          walReductionPct >= 55,
          `Expected >=55% WAL write amplification reduction, got ${walReductionPct.toFixed(1)}%`,
        );
        assert.ok(
          ftsReductionPct >= 95,
          `Expected >=95% FTS shadow-table size reduction, got ${ftsReductionPct.toFixed(1)}%`,
        );
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    it('A.2: GroupCommitQueue fast-fails SQLite infra errors without 32x retries, preserves business-error isolation, guards maxBatchSize & throwing onHookError', async () => {
      assert.equal(isSqliteInfraError(Object.assign(new Error('database is locked'), { errcode: 5 })), true);
      assert.equal(isSqliteInfraError(Object.assign(new Error('busy snapshot'), { errcode: 517 })), true);
      assert.equal(isSqliteInfraError(Object.assign(new Error('disk full'), { code: 'SQLITE_FULL' })), true);
      assert.equal(isSqliteInfraError(Object.assign(new Error('readonly'), { errcode: 8 })), true);
      assert.equal(isSqliteInfraError(Object.assign(new Error('ioerr'), { errcode: 10 })), true);
      assert.equal(isSqliteInfraError(Object.assign(new Error('corrupt'), { errcode: 11 })), true);
      assert.equal(isSqliteInfraError(Object.assign(new Error('cantopen'), { errcode: 14 })), true);
      assert.equal(isSqliteInfraError(Object.assign(new Error('cantopen isdir'), { errcode: 526 })), true);
      assert.equal(isSqliteInfraError(Object.assign(new Error('cantopen code'), { code: 'SQLITE_CANTOPEN' })), true);
      assert.equal(isSqliteInfraError(Object.assign(new Error('UNIQUE constraint failed'), { errcode: 2067 })), false);
      assert.equal(isSqliteInfraError(Object.assign(new Error('stale'), { code: 'STALE' })), false);

      const dir = mkTmp('leaf-w2-gcq-');
      const db = openKernelDb(path.join(dir, 'state.db'));
      try {
        // 1. SQLite infra error fast-fails entire batch in 1 tx (0 fallback retries!)
        let txCalls = 0;
        const fakeDb = {
          get isInTransaction() {
            return false;
          },
          inTransaction<T>(_fn: () => T): T {
            txCalls += 1;
            const err = new Error('database is locked') as Error & { errcode: number; code: string };
            err.errcode = 5;
            err.code = 'ERR_SQLITE_ERROR';
            throw err;
          },
        } as unknown as typeof db;

        const qInfra = new GroupCommitQueue(fakeDb, { windowMs: 10, maxBatchSize: 32 });
        const promises = Array.from({ length: 16 }, () => qInfra.enqueue(() => 'ok'));
        qInfra.flushNow();
        const settled = await Promise.allSettled(promises);
        assert.equal(txCalls, 1, 'infra error must NOT retry BEGIN IMMEDIATE 16x/32x');
        assert.equal(qInfra.getMetrics().fallbackRetries, 0);
        assert.ok(settled.every((r) => r.status === 'rejected'));

        // 2. Business error (STALE/FORBIDDEN) still isolates failing item & commits healthy siblings,
        //    even when onHookError itself throws!
        const qBiz = new GroupCommitQueue(db, {
          windowMs: 10,
          maxBatchSize: 0, // guarded to >= 1!
          onHookError: () => {
            throw new Error('hook reporter blew up');
          },
        });
        const p1 = qBiz.enqueue((_d, tx) => {
          tx.onCommit(() => {
            throw new Error('commit hook fail');
          });
          return 'healthy-1';
        });
        const p2 = qBiz.enqueue((_d, tx) => {
          tx.onRollback?.(() => {
            throw new Error('rollback hook fail');
          });
          const err = new Error('stale version') as Error & { code: string };
          err.code = 'STALE';
          throw err;
        });
        const p3 = qBiz.enqueue(() => 'healthy-3');
        qBiz.flushNow();
        const [r1, r2, r3] = await Promise.allSettled([p1, p2, p3]);
        assert.equal(r1.status, 'fulfilled');
        assert.equal(r1.value, 'healthy-1');
        assert.equal(r2.status, 'rejected');
        assert.equal(r3.status, 'fulfilled');
        assert.equal(r3.value, 'healthy-3');

        // Confirm maxBatchSize: 0 did not hang and drained all pending items
        assert.equal(qBiz.getMetrics().pendingOps, 0);
      } finally {
        db.close();
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });
  });
}
