import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { describe, it } from 'node:test';
import { INBOX_FTS_MAX_CHARS, indexDeliverableInTx, indexInboxInTx, indexIssueInTx, type KernelServerOptions, openKernelDb, rebuildAllSearchIndexesInTx } from '../../kernel/src/index.ts';
import { buildBoundedFtsSql } from '../../store/src/gateway-search-scopes.ts';
import { GatewayRoStore, GatewayServer, type GatewayServerOptions } from '../src/index.ts';
import { createStubKernelBridge } from './helpers/bridge.ts';
import { fetchJson } from './helpers/http.ts';
import { type GatewayStackHandle, startGatewayStack } from './helpers/stack.ts';
import { makeTmpDir as tmpDir } from './helpers/tmp.ts';

describe("Global search FTS5, path security, and pagination", () => {
  async function startSearchStack(opts: {
    prefix: string;
    kernelOptions?: Omit<KernelServerOptions, 'socketPath'>;
    gatewayOptions?: Partial<GatewayServerOptions>;
    seed?: (db: GatewayStackHandle['db']) => void;
  }): Promise<GatewayStackHandle & { store: GatewayRoStore }> {
    let store!: GatewayRoStore;
    const stack = await startGatewayStack({
      prefix: opts.prefix,
      seed: opts.seed ? (db) => opts.seed!(db) : undefined,
      kernelOptions: opts.kernelOptions,
      gatewayOptions: (paths) => {
        store = new GatewayRoStore({ dbPath: paths.dbPath, tracesDir: paths.tracesDir });
        return {
          requireAuth: false,
          store,
          outbound: { log: () => {} },
          ...opts.gatewayOptions,
        };
      },
    });
    const origCleanup = stack.cleanup;
    return {
      ...stack,
      store,
      cleanup: async () => {
        await stack.gateway.close().catch(() => {});
        store.close();
        await origCleanup();
      },
    };
  }

  describe('Gateway /api/search FTS5, path security, pagination, cancelWait errors, and diagnostics error counters', () => {
    it('finds fixed CJK phrases beyond the inbox FTS prefix with Console visibility and pagination', async () => {
      const { db, baseUrl, cleanup } = await startSearchStack({ prefix: 'leaf-console-search-tail-' });
      try {
        const now = Date.now() - 1000;
        const insert = db.raw.prepare(`INSERT INTO inbox
          (sender_id, target_actor_id, kind, payload, created_at, deliver_at) VALUES (?, ?, 'message', ?, ?, ?)`);
        const post = (text: string, from = 'user', to = 'root', extra = {}, due = now) =>
          `inbox:${insert.run(from, to, JSON.stringify({ text, ...extra }), now, due).lastInsertRowid}`;
        const tail = 'a'.repeat(INBOX_FTS_MAX_CHARS + 512) + '远山终稿海棠复核';
        const longId = post(tail);
        const shortId = post('海棠复核');
        post(tail, 'worker', 'agent1');
        post(tail, 'agent1', 'user', {}, now + 3600000);
        post(tail, 'agent1', 'user', { _schedule: { cancelled: true } });
        post(tail, 'user', 'agent1', { cc: true });
        post('a'.repeat(INBOX_FTS_MAX_CHARS + 512), 'user', 'agent1', { metadata: '远山终稿' });
        rebuildAllSearchIndexesInTx(db.raw);

        const search = async (q: string, opts = '') => {
          const res = await fetchJson<{ hits: { id: string; snippet: string; feed_seq: number }[]; truncated: boolean; next: string | null }>(
            `${baseUrl}/api/search?scope=inbox&view=console&fixed=1&q=${encodeURIComponent(q)}${opts}`,
          );
          assert.equal(res.status, 200);
          return res.body;
        };
        const only = await search('远山终稿');
        assert.deepEqual(only.hits.map(h => h.id), [longId]);
        assert.ok(only.hits[0]!.snippet.includes('远山终稿'));
        assert.ok(only.hits[0]!.feed_seq);
        assert.equal(only.truncated, false);
        const first = await search('海棠复核', '&limit=1');
        assert.deepEqual(first.hits.map(h => h.id), [shortId]);
        assert.equal(first.truncated, true);
        assert.ok(first.next);
        const second = await search('海棠复核', `&limit=1&cursor=${first.next}`);
        assert.deepEqual(second.hits.map(h => h.id), [longId]);
        assert.equal(second.truncated, false);
        assert.equal(second.next, null);
      } finally { await cleanup(); }
    });

    it('finds >10,000-char main chat messages and issue reply tails via default Ctrl+K /api/search query shape without fixed=1', async () => {
      const { db, baseUrl, cleanup } = await startSearchStack({ prefix: 'leaf-console-long-prose-' });
      try {
        const now = Date.now() - 1000;
        const issueRow = db.raw
          .prepare(
            `INSERT INTO issues (id, num, title, body, status, priority, created_by, owner_exposed_at, created_at, updated_at, meta)
             VALUES ('I88', 88, '南岸与青藤试点评审', '评审概览', 'doing', 1, 'user', ?, ?, ?, '{}')`,
          )
          .run(now, now, now);
        indexIssueInTx(db.raw, { rowid: Number(issueRow.lastInsertRowid), id: 'I88', title: '南岸与青藤试点评审', body: '评审概览' });

        const longMainChat = `${'会议纪要背景材料记录与前置讨论内容。'.repeat(650)}\n最终拍板：撤销南岸上线 SOUTH_CUT_DECISION_88。`;
        const longIssueReply = `${'工单长回复背景评估与联调验证细节。'.repeat(650)}\n终审意见：拒绝青藤试点 QINGTENG_HOLD_DECISION_88。`;
        assert.ok(longMainChat.length > 10_000);
        assert.ok(longIssueReply.length > 10_000);

        const mainPayload = JSON.stringify({ text: longMainChat });
        const mainSeq = Number(
          db.raw
            .prepare(
              `INSERT INTO inbox (sender_id, target_actor_id, kind, ref_id, payload, created_at, deliver_at)
               VALUES ('user', 'root', 'user_message', NULL, ?, ?, ?)`,
            )
            .run(mainPayload, now + 1, now + 1).lastInsertRowid,
        );
        indexInboxInTx(db.raw, { seq: mainSeq, senderId: 'user', targetActorId: 'root', refId: null, kind: 'user_message', payload: mainPayload });

        const replyPayload = JSON.stringify({ text: longIssueReply });
        const replySeq = Number(
          db.raw
            .prepare(
              `INSERT INTO inbox (sender_id, target_actor_id, kind, ref_id, payload, created_at, deliver_at)
               VALUES ('user', 'root', 'issue_say', 'I88', ?, ?, ?)`,
            )
            .run(replyPayload, now + 2, now + 2).lastInsertRowid,
        );
        indexInboxInTx(db.raw, { seq: replySeq, senderId: 'user', targetActorId: 'root', refId: 'I88', kind: 'issue_say', payload: replyPayload });

        const searchPalette = async (q: string) => {
          const res = await fetchJson<{ hits: Array<{ id: string; kind: string; snippet: string; feed_seq?: number; ref_id?: string | null }> }>(
            `${baseUrl}/api/search?q=${encodeURIComponent(q)}&scope=issues,messages,inbox,deliverables,files&view=console&limit=60`,
          );
          assert.equal(res.status, 200);
          return res.body.hits;
        };

        for (const q of ['撤销南岸上线', 'SOUTH_CUT_DECISION_88']) {
          const hits = await searchPalette(q);
          const match = hits.find((h) => h.id === `inbox:${mainSeq}`);
          assert.ok(match, `default Ctrl+K /api/search must match >10K main chat tail for ${q}`);
          assert.ok(match.snippet.includes(q), `snippet must highlight tail match ${q}: ${match.snippet}`);
          assert.ok(match.feed_seq && match.feed_seq > 0, 'main chat hit must preserve feed_seq');
        }
        for (const q of ['拒绝青藤试点', 'QINGTENG_HOLD_DECISION_88']) {
          const hits = await searchPalette(q);
          const match = hits.find((h) => h.id === `inbox:${replySeq}`);
          assert.ok(match, `default Ctrl+K /api/search must match >10K issue reply tail for ${q}`);
          assert.ok(match.snippet.includes(q), `snippet must highlight tail match ${q}: ${match.snippet}`);
          assert.equal(match.ref_id, 'I88', 'issue reply hit must preserve ref_id');
        }
      } finally { await cleanup(); }
    });

    it('filters Console inbox candidates before ranking and resolves old feed anchors without narrowing agent search', async () => {
      const { db, store, baseUrl, cleanup } = await startSearchStack({ prefix: 'leaf-console-search-' });
      try {
        const now = Date.now() - 1000;
        const insert = db.raw.prepare(`INSERT INTO inbox
          (sender_id, target_actor_id, kind, payload, created_at, deliver_at, drained_at) VALUES (?, ?, 'message', ?, ?, ?, ?)`);
        const post = (from: string, to: string, text: string, due = now, drained: number | null = null, extra = {}) =>
          Number(insert.run(from, to, JSON.stringify({ text, ...extra }), now, due, drained).lastInsertRowid);
        const report = post('agent1', 'user', '远山简报 ' + '详细说明 '.repeat(65) + '最终确认稿', now, now);
        for (let n = 0; n < 80; n++) post('worker', 'agent1', '远山简报', now, now);
        const sent = post('user', 'root', '海棠复核');
        const future = post('agent1', 'user', '海棠复核', now + 3600000);
        post('agent1', 'user', '海棠复核', now + 500, now + 200);
        post('agent1', 'user', '海棠复核', now, null, { _schedule: { cancelled: true } });
        const branch = post('user', 'worker', '分支直发');
        const old = post('user', 'root', '旧版交接纪要 以蓝本为准');
        post('user', 'root', '旧版交接纪要 以黄本为准');
        db.raw.exec(`WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM n WHERE x<4000)
          INSERT INTO inbox(sender_id,target_actor_id,kind,payload,created_at,deliver_at)
          SELECT 'user','root','message','{"text":"新消息"}',${now},${now} FROM n`);
        const legacy = db.raw.prepare("INSERT INTO messages_meta(id,actor_id,role,kind,summary,created_at,meta) VALUES ('legacy','agent1','user','say','历史迁移',1,'{}')").run();
        rebuildAllSearchIndexesInTx(db.raw);
        const search = async (q: string, opts = '&view=console') => {
          const res = await fetchJson(`${baseUrl}/api/search?q=${encodeURIComponent(q)}&scope=issues,messages,inbox,deliverables${opts}`);
          assert.equal(res.status, 200);
          return res.body.hits as Array<{ id: string; feed_seq?: number }>;
        };
        for (const q of ['远山简报', '远山']) {
          assert.deepEqual((await search(q)).map(h => h.id), [`inbox:${report}`]);
        }
        assert.equal((await search('远山简报', '')).length, 20);
        assert.deepEqual((await search('海棠复核')).map(h => h.id), [`inbox:${sent}`]);
        assert.ok(!(await search(`inbox:${future}`)).some(h => h.id === `inbox:${future}`));
        assert.ok((await search('分支直发')).some(h => h.id === `inbox:${branch}` && h.feed_seq === undefined));
        assert.equal((await search('历史迁移'))[0]?.feed_seq, Number(legacy.lastInsertRowid));
        // A non-lexical retriever must not be able to reintroduce a hidden row.
        const semantic = await store.searchAsync('unrelated', 20, 'inbox', {
          consoleFeed: true,
          semanticRetriever: { retrieve: async () => ({
            source: 'semantic',
            items: [future, report + 1, sent].map(seq => ({
              id: `inbox:${seq}`, kind: 'inbox' as const, title: 'semantic', snippet: '', updated_at: now,
            })),
          }) },
        });
        assert.deepEqual(semantic.hits.map(h => h.id), [`inbox:${sent}`]);
        const hits = await search('旧版交接纪要');
        assert.equal(hits.length, 2);
        for (const seq of [old, old + 1]) {
          const hit = hits.find(h => h.id === `inbox:${seq}`)!;
          assert.equal(hit.feed_seq, 1_000_000_000 + seq);
          const page = await fetchJson(`${baseUrl}/api/feed?scope=main&before=${hit.feed_seq + 1}&limit=21`);
          assert.equal((page.body.feed as { ref: string }[]).at(-1)?.ref, hit.id);
        }
      } finally { await cleanup(); }
    });

    it('searches deliverables_fts & messages_meta_fts (3+ char CJK/Latin FTS5, 1-2 char LIKE fallback, wildcard escaping, scope filter, watermark invalidation)', async () => {
      const stack = await startSearchStack({ prefix: 'leaf-search-fts-' });
      const { db: kdb, store, baseUrl } = stack;

      try {
        const now = Date.now();
        const insDeliv = kdb.raw.prepare(
          `INSERT INTO deliverables (source_kind, source_id, file_n, file_path, file_name, file_format, file_role, message_id, from_actor, at, from_feed, title)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        );
        insDeliv.run('note', 'note10', 1, '/work/reports/architecture-audit.md', 'architecture-audit.md', 'md', 'result', 'msg10', 'worker-a', now, 1, '量子路由性能评测报告 100%_exact');
        insDeliv.run('note', 'note11', 1, '/work/reports/other.md', 'other.md', 'md', 'result', 'msg11', 'worker-b', now - 10, 0, 'unrelated 100X exact');

        const insMsg = kdb.raw.prepare(
          `INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, trace_id, token_count, cost_cents, created_at, meta)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        );
        insMsg.run('msg-fts-1', 'worker-a', 't1', 'assistant', 'say', '完成了分布式链路追踪压测 benchmark_suite 100%_check', null, 12, 0, now, '{}');
        insMsg.run('msg-fts-2', 'worker-b', 't2', 'assistant', 'say', 'unrelated 100Z check', null, 8, 0, now - 20, '{}');

        rebuildAllSearchIndexesInTx(kdb.raw);

        // 1. 3+ char CJK FTS5 search hits deliverable & message
        const cjkDeliv = await fetchJson(`${baseUrl}/api/search?q=${encodeURIComponent('性能评测')}&scope=deliverables`);
        assert.equal(cjkDeliv.status, 200);
        const delivHits = cjkDeliv.body.hits as Array<Record<string, unknown>>;
        assert.equal(delivHits.length, 1);
        assert.equal(delivHits[0]!.kind, 'deliverable');
        assert.equal(delivHits[0]!.file_name, 'architecture-audit.md');

        const cjkMsg = await fetchJson(`${baseUrl}/api/search?q=${encodeURIComponent('链路追踪')}&scope=messages`);
        assert.equal(cjkMsg.status, 200);
        const msgHits = cjkMsg.body.hits as Array<Record<string, unknown>>;
        assert.equal(msgHits.length, 1);
        assert.equal(msgHits[0]!.kind, 'message');
        assert.equal(msgHits[0]!.id, 'msg-fts-1');

        // 2. 3+ char Latin FTS5 search across default (all) scope
        const latinAll = await fetchJson(`${baseUrl}/api/search?q=architecture-audit`);
        assert.equal(latinAll.status, 200);
        assert.ok((latinAll.body.hits as Array<Record<string, unknown>>).some((h) => h.kind === 'deliverable' && h.file_name === 'architecture-audit.md'));

        // 3. 1-2 char CJK LIKE fallback
        const shortCjk = await fetchJson(`${baseUrl}/api/search?q=${encodeURIComponent('量子')}&scope=deliverables`);
        assert.equal(shortCjk.status, 200);
        assert.equal((shortCjk.body.hits as Array<Record<string, unknown>>).length, 1);

        const shortMsg = await fetchJson(`${baseUrl}/api/search?q=${encodeURIComponent('压测')}&scope=messages`);
        assert.equal(shortMsg.status, 200);
        assert.equal((shortMsg.body.hits as Array<Record<string, unknown>>).length, 1);

        // 4. Wildcard % and _ escaping in 1-2 char / multi-token LIKE path (must NOT match 100X or 100Z)
        const wildDeliv = await fetchJson(`${baseUrl}/api/search?q=${encodeURIComponent('%_')}&scope=deliverables`);
        assert.equal(wildDeliv.status, 200);
        const wildDelivHits = wildDeliv.body.hits as Array<Record<string, unknown>>;
        assert.equal(wildDelivHits.length, 1);
        assert.equal(wildDelivHits[0]!.file_name, 'architecture-audit.md');

        const wildMsg = await fetchJson(`${baseUrl}/api/search?q=${encodeURIComponent('%_')}&scope=messages`);
        assert.equal(wildMsg.status, 200);
        const wildMsgHits = wildMsg.body.hits as Array<Record<string, unknown>>;
        assert.equal(wildMsgHits.length, 1);
        assert.equal(wildMsgHits[0]!.id, 'msg-fts-1');

        // 5. Watermark invalidation: inserting a new deliverable invalidates cached search immediately
        const beforeInsert = await fetchJson(`${baseUrl}/api/search?q=freshly-added-artifact&scope=deliverables`);
        assert.equal((beforeInsert.body.hits as unknown[]).length, 0);
        const insDelivRes = insDeliv.run(
          'note',
          'note12',
          1,
          '/work/freshly-added-artifact.txt',
          'freshly-added-artifact.txt',
          'txt',
          'result',
          'msg12',
          'worker-a',
          now + 100,
          1,
          'freshly-added-artifact',
        );
        indexDeliverableInTx(kdb.raw, {
          rowid: Number(insDelivRes.lastInsertRowid),
          sourceKind: 'note',
          sourceId: 'note12',
          fileN: 1,
          filePath: '/work/freshly-added-artifact.txt',
          fileName: 'freshly-added-artifact.txt',
          fromActor: 'worker-a',
          title: 'freshly-added-artifact',
        });
        const afterInsert = await fetchJson(`${baseUrl}/api/search?q=freshly-added-artifact&scope=deliverables`);
        assert.equal((afterInsert.body.hits as unknown[]).length, 1);

        // 6. Empty query stays backward-compatible
        const empty = await fetchJson(`${baseUrl}/api/search?q=`);
        assert.deepEqual(empty.body, { hits: [], next: null, truncated: false });

        // 7. NUL-byte query must NEVER crash FTS5 with HTTP 500
        for (const q of ['architecture\0audit', '\0']) {
          const res = await fetchJson(`${baseUrl}/api/search?q=${encodeURIComponent(q)}`);
          assert.equal(res.status, 200);
          assert.ok(Array.isArray(res.body.hits));
        }

        // 8. >1,000 short tokens must NEVER hit SQLite expression tree depth limit (HTTP 500)
        const manyShortTokens = Array.from({ length: 1200 }, (_, i) => (i % 2 === 0 ? 'a' : 'b')).join(' ');
        const manyShortRes = await fetchJson(`${baseUrl}/api/search?q=${encodeURIComponent(manyShortTokens)}&scope=messages`);
        assert.equal(manyShortRes.status, 200);
        assert.ok(Array.isArray(manyShortRes.body.hits));

        const manyLongTokens = Array.from({ length: 1200 }, () => 'audit').join(' ');
        const manyLongRes = await fetchJson(`${baseUrl}/api/search?q=${encodeURIComponent(manyLongTokens)}&scope=deliverables`);
        assert.equal(manyLongRes.status, 200);
        assert.equal((manyLongRes.body.hits as unknown[]).length, 1);

        // 9. Runtime FTS5 error (FTS table dropped / SQLITE_CORRUPT_VTAB) falls back cleanly to LIKE
        kdb.raw.exec(`
          DROP TRIGGER IF EXISTS trg_deliverables_fts_v2_ad;
          DROP TABLE IF EXISTS deliverables_fts_v2;
        `);
        assert.throws(() => {
          kdb.raw.prepare(`SELECT rowid FROM deliverables_fts_v2 WHERE deliverables_fts_v2 MATCH '"architecture"'`).all();
        }, 'dropped deliverables_fts_v2 must fail FTS5 query');
        const runtimeFallback = await fetchJson(
          `${baseUrl}/api/search?q=${encodeURIComponent('architecture-audit')}&scope=deliverables&limit=19`,
        );
        assert.equal(runtimeFallback.status, 200);
        const runtimeHits = runtimeFallback.body.hits as Array<Record<string, unknown>>;
        assert.equal(runtimeHits.length, 1);
        assert.equal(runtimeHits[0]!.file_name, 'architecture-audit.md');

        const searchStoreAny = (
          store as unknown as {
            searchStore: {
              stmts?: { stmtSearchMessagesFtsV2: { all: (...args: unknown[]) => unknown } };
              stmtSearchMessagesFtsV2?: { all: (...args: unknown[]) => unknown };
            };
          }
        ).searchStore;
        const msgFtsStmt = (searchStoreAny.stmts ?? searchStoreAny).stmtSearchMessagesFtsV2!;
        const origMsgFtsAll = msgFtsStmt.all;
        let msgFtsCalled = false;
        msgFtsStmt.all = () => {
          msgFtsCalled = true;
          throw Object.assign(new Error('database disk image is malformed'), { errcode: 267, errstr: 'SQLITE_CORRUPT_VTAB' });
        };
        try {
          const corruptFallback = await fetchJson(
            `${baseUrl}/api/search?q=${encodeURIComponent('benchmark_suite')}&scope=messages&limit=19`,
          );
          assert.equal(msgFtsCalled, true, 'must attempt FTS5 statement before falling back');
          assert.equal(corruptFallback.status, 200);
          const corruptHits = corruptFallback.body.hits as Array<Record<string, unknown>>;
          assert.equal(corruptHits.length, 1);
          assert.equal(corruptHits[0]!.id, 'msg-fts-1');
        } finally {
          msgFtsStmt.all = origMsgFtsAll;
        }
      } finally {
        await stack.cleanup();
      }
    });

    it('POST /api/timers/:id/cancel returns non-200 with { ok: false, error } when kernel cancelWait fails', async () => {
      const dir = tmpDir('leaf-search-cancel-');
      const dbPath = path.join(dir, 'state.db');
      const tracesDir = path.join(dir, 'traces');
      fs.mkdirSync(tracesDir, { recursive: true });

      const kdb = openKernelDb(dbPath);
      const store = new GatewayRoStore({ dbPath, tracesDir });

      let nextErr: Error & { code?: string } = Object.assign(new Error('kernel wait.cancel boom'), { code: 'KERNEL_BUSY' });
      const failingBridge = createStubKernelBridge({
        cancelWait: async () => {
          throw nextErr;
        },
      });

      const gw = new GatewayServer({
        host: '127.0.0.1',
        port: 0,
        requireAuth: false,
        store,
        bridge: failingBridge,
        tracesDir,
        settingsPath: path.join(dir, 'settings.json'),
        socketPath: path.join(dir, 'kernel.sock'),
        outbound: { log: () => {} },
      });

      const stderrChunks: string[] = [];
      const origWrite = process.stderr.write.bind(process.stderr);
      process.stderr.write = ((chunk: unknown) => {
        stderrChunks.push(String(chunk));
        return true;
      }) as typeof process.stderr.write;

      try {
        const addr = await gw.start();

        const r502 = await fetchJson(`${addr.url}/api/timers/wait-fail-1/cancel`, { method: 'POST' });
        assert.equal(r502.status, 502);
        assert.equal(r502.body.ok, false);
        assert.match(String(r502.body.error), /kernel wait\.cancel boom/);

        nextErr = Object.assign(new Error('invalid wait id'), { code: 'BAD_REQUEST' });
        const r400 = await fetchJson(`${addr.url}/api/timers/wait-bad/cancel`, { method: 'POST' });
        assert.equal(r400.status, 400);
        assert.equal(r400.body.ok, false);
        assert.equal(r400.body.code, 'BAD_REQUEST');

        assert.ok(stderrChunks.some((line) => line.includes('gateway.wait_cancel.error')));

        process.stderr.write = (() => {
          throw Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
        }) as typeof process.stderr.write;
        nextErr = Object.assign(new Error('kernel down during epipe'), { code: 'KERNEL_UNAVAILABLE' });
        const rEpipe = await fetchJson(`${addr.url}/api/timers/wait-epipe/cancel`, { method: 'POST' });
        assert.equal(rEpipe.status, 502);
        assert.equal(rEpipe.body.ok, false);
        assert.match(String(rEpipe.body.error), /kernel down during epipe/);
      } finally {
        process.stderr.write = origWrite;
        await gw.close();
        store.close();
        kdb.close();
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    it('GET /api/diagnostics surfaces kernel backgroundErrorCounts and execd admissionErrorCounts', async () => {
      const errLogs: string[] = [];
      const execdDir = tmpDir('leaf-search-diag-execd-');
      const execdSock = path.join(execdDir, 'execd.sock');
      const mockExecd = net.createServer((sock) => {
        sock.on('data', (chunk) => {
          for (const line of chunk.toString('utf8').split('\n').filter(Boolean)) {
            const req = JSON.parse(line) as { id: string };
            sock.write(
              `${JSON.stringify({
                id: req.id,
                ok: true,
                result: {
                  ok: true,
                  pid: 4321,
                  uptimeMs: 100,
                  admissionErrorTotal: 2,
                  admissionErrorCounts: { cgroup_rm: 2 },
                },
              })}\n`,
            );
          }
        });
      });
      await new Promise<void>((resolve) => mockExecd.listen(execdSock, () => resolve()));

      const stack = await startSearchStack({
        prefix: 'leaf-search-diag-',
        kernelOptions: { errorLogStream: { write: (c) => errLogs.push(c) } },
        gatewayOptions: { env: { LEAF_EXECD_SOCK: execdSock } },
      });
      try {
        (stack.kernel as unknown as { recordBackgroundError: (s: string, e: unknown) => void }).recordBackgroundError(
          'sync_actor_status_disconnect',
          new Error('simulated_disconnect_db_err'),
        );

        const res = await fetchJson(`${stack.baseUrl}/api/diagnostics`);
        assert.equal(res.status, 200);
        const kernelMetrics = (res.body.kernel as { metrics: Record<string, unknown> }).metrics;
        assert.deepEqual(kernelMetrics.backgroundErrorCounts, { sync_actor_status_disconnect: 1 });
        const execdPing = (res.body.execd as { ping: Record<string, unknown> }).ping;
        assert.equal(execdPing.admissionErrorTotal, 2);
        assert.deepEqual(execdPing.admissionErrorCounts, { cgroup_rm: 2 });
        assert.equal('admission' in (res.body.execd as Record<string, unknown>), false);
        assert.ok(errLogs.some((l) => l.includes('simulated_disconnect_db_err')));
      } finally {
        await new Promise<void>((resolve) => mockExecd.close(() => resolve()));
        await stack.cleanup();
        fs.rmSync(execdDir, { recursive: true, force: true });
      }
    });

    it('rejects out-of-root, forbidden, sensitive, symlink-escape, and oversized HTTP search path/glob params while allowing in-root paths and cursor pagination', async () => {
      const dir = tmpDir('leaf-search-sec-');
      const workRoot = path.join(dir, 'work-root');
      const subDir = path.join(workRoot, 'sub');
      const outsideDir = path.join(dir, 'outside-secret');
      for (const d of [subDir, outsideDir]) fs.mkdirSync(d, { recursive: true });

      fs.writeFileSync(path.join(subDir, 'allowed.md'), '# Allowed\nneedle_in_authorized_sub\n', 'utf8');
      fs.writeFileSync(path.join(workRoot, '.env'), 'SECRET_KEY=needle_in_authorized_sub\n', 'utf8');
      fs.writeFileSync(path.join(outsideDir, 'outside.txt'), 'needle_outside_root\n', 'utf8');
      const symEscape = path.join(workRoot, 'escape-link');
      fs.symlinkSync(outsideDir, symEscape);

      const stack = await startSearchStack({
        prefix: 'leaf-search-sec-stack-',
        gatewayOptions: { workFileRoots: [workRoot] },
        seed: (kdb) => {
          const now = Date.now();
          for (let i = 1; i <= 3; i += 1) {
            const r = kdb.raw
              .prepare(
                `INSERT INTO issues (id, num, title, body, status, priority, created_at, updated_at, meta)
                 VALUES (?, ?, ?, ?, 'todo', 1, ?, ?, '{}')`,
              )
              .run(`I${i}`, i, `Pagination target ${i}`, `paginate_anchor_token ${i}`, now + i, now + i);
            indexIssueInTx(kdb.raw, {
              rowid: Number(r.lastInsertRowid),
              id: `I${i}`,
              title: `Pagination target ${i}`,
              body: `paginate_anchor_token ${i}`,
            });
          }
        },
      });

      try {
        for (const badPath of ['/etc/hosts', '/', outsideDir, symEscape, path.join(workRoot, '.env')]) {
          const res = await fetchJson(
            `${stack.baseUrl}/api/search?q=needle&scope=docs&path=${encodeURIComponent(badPath)}`,
          );
          assert.equal(res.status, 403, `expected 403 for path=${badPath}, got ${res.status}: ${JSON.stringify(res.body)}`);
        }

        assert.equal((await fetchJson(`${stack.baseUrl}/api/search?q=needle&scope=docs&path=`)).status, 400);
        assert.equal(
          (await fetchJson(`${stack.baseUrl}/api/search?q=needle&scope=docs&path=${encodeURIComponent(path.join(workRoot, 'does-not-exist'))}`)).status,
          400,
        );
        const tooManyPaths = Array.from({ length: 17 }, () => `path=${encodeURIComponent(subDir)}`).join('&');
        assert.equal((await fetchJson(`${stack.baseUrl}/api/search?q=needle&scope=docs&${tooManyPaths}`)).status, 400);
        const tooManyGlobs = Array.from({ length: 33 }, () => `glob=*.md`).join('&');
        assert.equal((await fetchJson(`${stack.baseUrl}/api/search?q=needle&scope=docs&${tooManyGlobs}`)).status, 400);
        assert.equal(
          (await fetchJson(`${stack.baseUrl}/api/search?q=needle&scope=docs&glob=${encodeURIComponent('*.md\0')}`)).status,
          400,
        );

        const okRes = await fetchJson(
          `${stack.baseUrl}/api/search?q=needle_in_authorized_sub&scope=docs&path=${encodeURIComponent(subDir)}`,
        );
        assert.equal(okRes.status, 200);
        const okHits = okRes.body.hits as Array<{ file_name: string }>;
        assert.equal(okHits.length, 1);
        assert.equal(okHits[0]!.file_name, 'allowed.md');

        const p1 = await fetchJson(`${stack.baseUrl}/api/search?q=paginate_anchor_token&scope=issues&limit=1`);
        assert.equal(p1.status, 200);
        assert.equal(p1.body.truncated, true);
        assert.ok(typeof p1.body.next === 'string' && (p1.body.next as string).startsWith('f1t'));
        const p1Hits = p1.body.hits as Array<{ id: string }>;
        assert.equal(p1Hits.length, 1);

        const p2 = await fetchJson(
          `${stack.baseUrl}/api/search?q=paginate_anchor_token&scope=issues&limit=1&cursor=${encodeURIComponent(p1.body.next as string)}`,
        );
        assert.equal(p2.status, 200);
        const p2Hits = p2.body.hits as Array<{ id: string }>;
        assert.equal(p2Hits.length, 1);
        assert.notEqual(p2Hits[0]!.id, p1Hits[0]!.id);
        assert.equal(p2.body.truncated, true);
        assert.ok(typeof p2.body.next === 'string' && (p2.body.next as string).startsWith('f2t'));

        const p3 = await fetchJson(
          `${stack.baseUrl}/api/search?q=paginate_anchor_token&scope=issues&limit=1&cursor=${encodeURIComponent(p2.body.next as string)}`,
        );
        assert.equal(p3.status, 200);
        assert.equal((p3.body.hits as unknown[]).length, 1);
        assert.equal(p3.body.truncated, false);
        assert.equal(p3.body.next, null);
      } finally {
        await stack.cleanup();
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    it('rejects ?path=... with 403 when Gateway has 0 authorized roots and never falls back to process.cwd()', async () => {
      const stack = await startSearchStack({
        prefix: 'leaf-search-noroot-',
        gatewayOptions: { workFileRoots: [] },
      });
      try {
        const denied = await fetchJson(
          `${stack.baseUrl}/api/search?q=localhost&scope=docs&path=${encodeURIComponent('/etc/hosts')}`,
        );
        assert.equal(denied.status, 403);

        const noLeak = await fetchJson(`${stack.baseUrl}/api/search?q=validateHttpSearchParams&scope=docs`);
        assert.equal(noLeak.status, 200);
        assert.equal((noLeak.body.hits as unknown[]).length, 0);
      } finally {
        await stack.cleanup();
      }
    });
  });
});

describe("High-volume search watermark, bounded FTS, and request coalescing", () => {
  const HIGH_FREQUENCY_ROWS = 100_000;
  const CONCURRENT_REQUESTS = 40;

  interface PlanRow {
    readonly detail: string;
  }

  function explain(db: { prepare: (sql: string) => { all: (...params: unknown[]) => unknown[] } }, sql: string, ...params: unknown[]): string {
    return (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as PlanRow[])
      .map((row) => String(row.detail ?? ''))
      .join('\n');
  }

  function insertHighFrequencyFixture(raw: { exec: (sql: string) => void }): void {
    raw.exec('BEGIN');
    raw.exec(`
      INSERT INTO issues (id, num, title, body, status, priority, created_at, updated_at, meta)
      VALUES ('I000000', 0, 'legacy-title needle', 'legacy-title needle', 'doing', 1, 1700000000000, 1700000000000, '{}');
      WITH RECURSIVE n(i) AS (
        VALUES (1)
        UNION ALL
        SELECT i + 1 FROM n WHERE i < ${HIGH_FREQUENCY_ROWS}
      )
      INSERT INTO issues (id, num, title, body, status, priority, created_at, updated_at, meta)
      SELECT
        'I' || printf('%06d', i),
        i,
        'needle high-frequency issue ' || i,
        'needle body ' || i,
        CASE WHEN i % 3 = 0 THEN 'doing' ELSE 'todo' END,
        2,
        1700000000000 + i,
        1700000000000 + i,
        '{}'
      FROM n;
      WITH RECURSIVE n(i) AS (
        VALUES (1)
        UNION ALL
        SELECT i + 1 FROM n WHERE i < ${HIGH_FREQUENCY_ROWS}
      )
      INSERT INTO messages_meta (id, actor_id, role, kind, summary, created_at, meta)
      SELECT
        'm' || printf('%06d', i),
        'root',
        'assistant',
        'say',
        'needle high-frequency message ' || i,
        1700000000000 + i,
        '{}'
      FROM n;
    `);
  }

  describe('global search watermark, bounded FTS, and console request coalescing', () => {
    it('keeps 100k-row high-frequency search bounded and coalesces 40 console requests', async () => {
      let store!: GatewayRoStore;
      const stack = await startGatewayStack({
        prefix: 'leaf-i5462-search-latency-',
        seed: (db) => {
          insertHighFrequencyFixture(db.raw);
          // The fixture has no deliverables or graph edges. Skip the graph backfill so
          // setup measures the same lexical indexes used by the hot search path.
          rebuildAllSearchIndexesInTx(db.raw, { skipGraphRebuild: true });
          db.raw.exec('COMMIT');
        },
        gatewayOptions: (paths) => {
          store = new GatewayRoStore({ dbPath: paths.dbPath, tracesDir: paths.tracesDir });
          return {
            requireAuth: false,
            store,
            outbound: { log: () => {} },
          };
        },
      });

      try {
        const url = `${stack.baseUrl}/api/search?q=needle&scope=issues,messages&view=console`;
        const coldStarted = performance.now();
        const cold = await fetchJson<{ hits: Array<{ id: string }>; truncated: boolean }>(url);
        const coldMs = performance.now() - coldStarted;
        assert.equal(cold.status, 200);
        assert.equal(cold.body.hits.length, 20);
        assert.ok(coldMs < 500, `bounded high-frequency search took ${coldMs.toFixed(1)}ms`);
        assert.ok(cold.body.hits.some((hit) => /^I\d+$/.test(hit.id)), 'expected issue hits from the 100k fixture');

        // The earliest issue is still discoverable by its title prefix.
        const legacy = await fetchJson<{ hits: Array<{ id: string }> }>(
          `${stack.baseUrl}/api/search?q=legacy&scope=issues&view=console&limit=1`,
        );
        assert.equal(legacy.status, 200);
        assert.deepEqual(legacy.body.hits.map((hit) => hit.id), ['I000000']);

        const timings: number[] = [];
        const batchStarted = performance.now();
        await Promise.all(
          Array.from({ length: CONCURRENT_REQUESTS }, async () => {
            const started = performance.now();
            const response = await fetchJson<{ hits: Array<{ id: string }> }>(url);
            timings.push(performance.now() - started);
            assert.equal(response.status, 200);
            assert.equal(response.body.hits.length, 20);
          }),
        );
        const batchMs = performance.now() - batchStarted;
        timings.sort((a, b) => a - b);
        const p95 = timings[Math.ceil(timings.length * 0.95) - 1]!;
        assert.ok(batchMs < 400, `40 concurrent console searches took ${batchMs.toFixed(1)}ms`);
        assert.ok(p95 < 400, `40 concurrent console search p95 was ${p95.toFixed(1)}ms`);

        // A committed writer revision invalidates the short-lived console cache.
        const insert = stack.db.raw.prepare(
          `INSERT INTO issues (id, num, title, body, status, priority, created_at, updated_at, meta)
           VALUES (?, ?, ?, ?, 'doing', 1, ?, ?, '{}')`,
        );
        const now = Date.now();
        const inserted = insert.run('I100001', 100001, 'needle newest issue', 'needle newest body', now, now);
        indexIssueInTx(stack.db.raw, {
          rowid: Number(inserted.lastInsertRowid),
          id: 'I100001',
          title: 'needle newest issue',
          body: 'needle newest body',
        });
        const afterWrite = await fetchJson<{ hits: Array<{ id: string }> }>(url);
        assert.equal(afterWrite.status, 200);
        assert.ok(afterWrite.body.hits.some((hit) => hit.id === 'I100001'), 'search cache did not invalidate on a DB commit');

        const boundedIssueSql = buildBoundedFtsSql({
          ftsTable: 'issues_fts_v2',
          bm25Weights: '10.0, 5.0, 1.0',
          projectedCols: 'i.id',
          candidateJoinSql: 'JOIN issues i_candidate ON i_candidate.rowid = issues_fts_v2.rowid',
          resultJoinSql: 'JOIN issues i ON i.rowid = f.__search_rowid',
        });
        const boundedMessageSql = buildBoundedFtsSql({
          ftsTable: 'messages_meta_fts_v2',
          bm25Weights: '15.0, 0.0, 1.0, 2.0',
          projectedCols: 'm.id',
          candidateJoinSql: 'JOIN messages_meta m_candidate ON m_candidate.rowid = messages_meta_fts_v2.rowid',
          resultJoinSql: 'JOIN messages_meta m ON m.rowid = f.__search_rowid',
        });
        for (const [label, sql] of [
          ['issues FTS', boundedIssueSql],
          ['messages FTS', boundedMessageSql],
        ] as const) {
          const plan = explain(store.db, sql, 'needle', 64);
          assert.doesNotMatch(plan, /\bSCAN\s+(?:TABLE\s+)?(?:issues|messages_meta|actors|deliverables)\b/i, `${label} plan must stay bounded:\n${plan}`);
          assert.match(sql, /ORDER BY __search_rank/i, `${label} SQL must rank the full FTS match set by BM25`);
        }

        // These are the only scalar freshness probes used by SearchReadOnlyQueries.
        // MAX over INTEGER PRIMARY KEY / rowid is a tail seek, with no large-table scan.
        for (const [label, sql] of [
          ['sync tail', 'SELECT COALESCE(MAX(seq), 0) AS seq FROM sync_actions'],
          ['inbox tail', 'SELECT COALESCE(MAX(seq), 0) AS seq FROM inbox'],
          ['message tail', 'SELECT COALESCE(MAX(rowid), 0) AS rowid FROM messages_meta'],
        ] as const) {
          const plan = explain(store.db, sql);
          assert.doesNotMatch(plan, /\bSCAN\s+(?:TABLE\s+)?(?:issues|messages_meta|actors|deliverables)\b/i, `${label} watermark must be O(1):\n${plan}`);
        }
      } finally {
        store.close();
        await stack.cleanup();
      }
    });

    it('wires GET /api/search client disconnect to AbortSignal without prematurely aborting normal GET requests', async () => {
      const stack = await startGatewayStack({ prefix: 'leaf-search-abort-' });
      const origSearchAsync = stack.gateway.store.searchAsync.bind(stack.gateway.store);
      let observedSignal: AbortSignal | undefined;
      let signalAbortedOnDisconnect = false;
      let enteredSearch!: () => void;
      const searchEntered = new Promise<void>((resolve) => { enteredSearch = resolve; });
      let sawAbort!: () => void;
      const abortObserved = new Promise<void>((resolve) => { sawAbort = resolve; });

      try {
        // 1. Normal GET request must complete with signal.aborted === false
        const okRes = await fetchJson<{ hits: unknown[] }>(`${stack.baseUrl}/api/search?q=alpha&scope=issues`);
        assert.equal(okRes.status, 200);

        // 2. Client disconnect mid-flight must immediately abort the AbortSignal passed to searchAsync
        stack.gateway.store.searchAsync = (async (q, limit, scope, opts) => {
          observedSignal = opts?.signal;
          enteredSearch();
          return new Promise((resolve) => {
            if (opts?.signal?.aborted) {
              signalAbortedOnDisconnect = true;
              sawAbort();
              resolve({ hits: [], next: null, truncated: false });
              return;
            }
            const timer = setTimeout(() => resolve({ hits: [], next: null, truncated: false }), 5_000);
            opts?.signal?.addEventListener('abort', () => {
              clearTimeout(timer);
              signalAbortedOnDisconnect = true;
              sawAbort();
              resolve({ hits: [], next: null, truncated: false });
            }, { once: true });
          });
        }) as typeof stack.gateway.store.searchAsync;

        const clientAc = new AbortController();
        const reqPromise = fetch(`${stack.baseUrl}/api/search?q=slow-query&scope=docs`, {
          signal: clientAc.signal,
        }).catch(() => {});
        await searchEntered;
        assert.ok(observedSignal, 'GET /api/search must pass AbortSignal into store.searchAsync');
        assert.equal(observedSignal.aborted, false, 'signal must not abort on normal GET request completion');

        clientAc.abort();
        await Promise.race([
          abortObserved,
          new Promise((_, reject) => setTimeout(() => reject(new Error('Timed out waiting for server AbortSignal')), 3_000)),
        ]);
        await reqPromise;
        assert.equal(signalAbortedOnDisconnect, true, 'client disconnect must abort searchAsync AbortSignal');
      } finally {
        stack.gateway.store.searchAsync = origSearchAsync;
        await stack.cleanup();
      }
    });

    it('redacts credentials in GET /api/search snippets across indexed deliverables, legacy excerpts, disk fallbacks, and docs for authenticated read-only callers', async () => {
      const workRoot = tmpDir('leaf-search-redact-work-');
      const delivDir = path.join(workRoot, 'deliverables', 'sample');
      fs.mkdirSync(delivDir, { recursive: true });

      const apiKey = ['sk', 'ant', 'api03-GatewaySearchSecret123456'].join('-');
      const ghToken = ['ghp', 'GatewaySearchToken9876543210'].join('_');
      const envSecret = 'opaque-gateway-search-secret-9091';

      const mdDiskPath = path.join(delivDir, 'live-report.md');
      const htmlDiskPath = path.join(delivDir, 'console-report.html');
      fs.writeFileSync(
        mdDiskPath,
        `# Live Report\n\nSEARCH_REDACT_DISK_ANCHOR_9901 ${apiKey} OPENAI_API_KEY=${envSecret}\n`,
        'utf8',
      );
      fs.writeFileSync(
        htmlDiskPath,
        `<!doctype html><html><body><h1>Console Report</h1><p>SEARCH_REDACT_HTML_ANCHOR_9902 ${ghToken} OPENAI_API_KEY=${envSecret}</p></body></html>`,
        'utf8',
      );

      const editorToken = 'readonly-search-editor-token-test';
      const stack = await startGatewayStack({
        prefix: 'leaf-search-redact-',
        gatewayOptions: {
          requireAuth: true,
          authPassphrase: 'owner-search-passphrase-test',
          editorToken,
          workFileRoots: [workRoot],
        },
        seed: (kdb) => {
          const now = Date.now();
          kdb.raw
            .prepare(
              `INSERT OR REPLACE INTO actors (id, kind, name, model, status, work_dir, updated_at)
               VALUES ('agent1', 'root', 'Root', 'test', 'idle', ?, ?)`,
            )
            .run(workRoot, now);
          const ins = kdb.raw.prepare(
            `INSERT INTO deliverables
              (source_kind, source_id, file_n, file_path, file_name, file_format, file_role, message_id, from_actor, at, from_feed, title, content_excerpt)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'agent1', ?, 0, ?, ?)`,
          );
          // 1. Freshly indexed disk deliverable
          const liveRowid = Number(
            ins.run('issue', 'sample-1', 1, 'deliverables/sample/live-report.md', 'live-report.md', 'md', 'report', 'm1', now, 'Live Report', null).lastInsertRowid,
          );
          indexDeliverableInTx(kdb.raw, {
            rowid: liveRowid,
            sourceKind: 'issue',
            sourceId: 'sample-1',
            fileN: 1,
            filePath: 'deliverables/sample/live-report.md',
            fileName: 'live-report.md',
            fromActor: 'agent1',
            title: 'Live Report',
          });

          // 2. Legacy unredacted row in SQLite (simulates pre-fix indexed row)
          const legacyRowid = Number(
            ins.run(
              'issue',
              'sample-2',
              1,
              'deliverables/sample/legacy-missing.md',
              'legacy-missing.md',
              'md',
              'report',
              'm2',
              now,
              `Legacy Report ${ghToken}`,
              `SEARCH_REDACT_LEGACY_ANCHOR_9903 ${apiKey} OPENAI_API_KEY=${envSecret}`,
            ).lastInsertRowid,
          );
          kdb.raw
            .prepare(
              `INSERT INTO deliverables_fts_v3 (rowid, title, ref_or_path, issue_id, body)
               VALUES (?, 'Legacy Report', 'legacy-missing.md deliverables/sample/legacy-missing.md agent1', 'sample-2', 'search redact legacy anchor 9903')`,
            )
            .run(legacyRowid);

          // 3. Disk-fallback deliverable with NULL content_excerpt (console HTML)
          const htmlRowid = Number(
            ins.run(
              'issue',
              'sample-3',
              1,
              'deliverables/sample/console-report.html',
              'console-report.html',
              'html',
              'report',
              'm3',
              now,
              'Console Report',
              null,
            ).lastInsertRowid,
          );
          kdb.raw
            .prepare(
              `INSERT INTO deliverables_fts_v3 (rowid, title, ref_or_path, issue_id, body)
               VALUES (?, 'Console Report', 'console-report.html deliverables/sample/console-report.html agent1', 'sample-3', 'search redact html anchor 9902')`,
            )
            .run(htmlRowid);
        },
      });

      try {
        const headers = { Authorization: `Bearer ${editorToken}` };
        const queries = [
          `/api/search?q=SEARCH_REDACT_DISK_ANCHOR_9901&scope=deliverables`,
          `/api/search?q=SEARCH_REDACT_LEGACY_ANCHOR_9903&scope=deliverables`,
          `/api/search?q=SEARCH_REDACT_HTML_ANCHOR_9902&scope=deliverables&view=console`,
          `/api/search?q=SEARCH_REDACT_DISK_ANCHOR_9901&scope=docs`,
        ];

        for (const reqPath of queries) {
          const res = await fetchJson<{ hits: Array<{ title: string; snippet: string }> }>(`${stack.baseUrl}${reqPath}`, { headers });
          assert.equal(res.status, 200, `expected 200 for ${reqPath}`);
          assert.ok(res.body.hits.length >= 1, `expected hit for ${reqPath}`);
          const serialized = JSON.stringify(res.body);
          for (const secret of [apiKey, ghToken, envSecret]) {
            assert.equal(serialized.includes(secret), false, `${reqPath} must never expose raw secret ${secret}`);
          }
          assert.ok(serialized.includes('[REDACTED]'), `${reqPath} should contain redaction marker`);
        }

        // Raw secret search against freshly indexed deliverable must return 0 hits
        const secretQueryRes = await fetchJson<{ hits: unknown[] }>(
          `${stack.baseUrl}/api/search?q=${encodeURIComponent(apiKey)}&scope=deliverables`,
          { headers },
        );
        assert.equal(secretQueryRes.status, 200);
        assert.equal(secretQueryRes.body.hits.length, 0);
      } finally {
        await stack.cleanup();
        fs.rmSync(workRoot, { recursive: true, force: true });
      }
    });

    it('offloads heavy /api/search DB scopes off the main event loop so concurrent /api/settings stays responsive', async () => {
      const stack = await startGatewayStack({
        prefix: 'leaf-search-offload-',
        seed: (kdb) => {
          const now = Date.now();
          const ins = kdb.raw.prepare(
            `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, deliver_at, drained_at, created_at)
             VALUES (?, ?, ?, NULL, ?, ?, ?, ?)`,
          );
          const insFts = kdb.raw.prepare(
            `INSERT INTO inbox_fts_v2 (rowid, sender_id, target_actor_id, ref_id, kind, text)
             VALUES (?, ?, ?, '', ?, ?)`,
          );
          const pad = 'Background status payload details for concurrent gateway responsiveness. '.repeat(12);
          for (let i = 1; i <= 4000; i++) {
            const target = i % 4 === 0 ? 'user' : 'agent1';
            const sender = target === 'user' ? 'agent1' : 'user';
            const kind = sender === 'user' ? 'user_message' : 'message';
            const text = `Concurrent offloadprobe message ${i} ${pad}`;
            const seq = Number(ins.run(target, sender, kind, JSON.stringify({ text }), now - i, now - i, now - i).lastInsertRowid);
            insFts.run(seq, sender, target, kind, text);
          }
        },
      });
      try {
        // Warm worker once so startup cost is separate from steady-state search concurrency
        const warm = await fetchJson<{ hits: unknown[] }>(`${stack.baseUrl}/api/search?q=responsiveness&limit=10&scope=inbox`);
        assert.equal(warm.status, 200);

        const searchPromise = fetchJson<{ hits: Array<{ kind: string }> }>(
          `${stack.baseUrl}/api/search?q=offloadprobe&view=console&limit=20&scope=issues,inbox,messages`,
        );
        const settingsStart = performance.now();
        const settingsRes = await fetchJson<Record<string, unknown>>(`${stack.baseUrl}/api/settings`);
        const settingsMs = performance.now() - settingsStart;
        const searchRes = await searchPromise;

        assert.equal(settingsRes.status, 200);
        assert.equal(searchRes.status, 200);
        assert.ok(searchRes.body.hits.length >= 1, 'offloaded /api/search must return inbox hits');
        assert.ok(settingsMs < 150, `concurrent /api/settings should not be blocked by /api/search (took ${settingsMs.toFixed(1)}ms)`);
      } finally {
        await stack.cleanup();
      }
    });
  });
});
