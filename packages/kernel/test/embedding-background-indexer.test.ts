import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, it } from 'node:test';
import { computeEmbeddingContentHash, DEFAULT_EMBEDDING_DIMS } from '../../platform/src/index.ts';
import { ReadOnlyStoreContext, SearchReadOnlyQueries } from '../../store/src/index.ts';
import {
  buildCodeFileEmbeddingDoc,
  fetchGeminiBatchEmbeddings,
  fetchOpenAiBatchEmbeddings,
  indexContextEmbeddingsBatch,
  indexIssueInTx,
  KernelClient,
  KernelServer,
  openKernelDb,
  SCHEMA_VERSION,
  upsertContextEmbeddingInTx,
} from '../src/index.ts';
import { createTempEnv, deterministicVec, openTempKernelDb, startTestKernel } from './helpers.ts';

describe('ContextEmbeddingBackgroundIndexer Async Lifecycle & Security Contract', () => {
  const servers: http.Server[] = [];

  async function listenHttp(handler: http.RequestListener): Promise<number> {
    const srv = http.createServer(handler);
    servers.push(srv);
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const addr = srv.address();
    assert.ok(addr && typeof addr === 'object');
    return addr.port;
  }

  afterEach(async () => {
    for (const srv of servers.splice(0)) {
      srv.closeAllConnections?.();
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });

  it('defaults to disabled with zero startup overhead, zero HTTP calls, and zero schema regression', async () => {
    const env = createTempEnv('leaf-emb-default-');
    const db = openKernelDb(env.dbPath);
    const server = new KernelServer(db, {
      socketPath: env.sockPath,
      tracesDir: env.tracesDir,
      disableTimers: true,
      env: {},
    });

    try {
      const t0 = performance.now();
      await server.start();
      const startMs = performance.now() - t0;
      assert.ok(startMs < 500, `KernelServer.start() must stay non-blocking (took ${startMs.toFixed(1)}ms)`);

      const metrics = server.getMetrics();
      assert.equal(metrics.embeddingIndexer.enabled, false);
      assert.equal(metrics.embeddingIndexer.runs, 0);
      assert.equal(await server.triggerEmbeddingIndex(), null);

      const userVer = (db.raw.prepare(`PRAGMA user_version`).get() as { user_version: number }).user_version;
      assert.equal(userVer, SCHEMA_VERSION, 'must not bump PRAGMA user_version (LKG rollback safe)');
      const integrity = (db.raw.prepare(`PRAGMA integrity_check`).get() as { integrity_check: string }).integrity_check;
      assert.equal(integrity, 'ok');
    } finally {
      await server.close();
      db.close();
      fs.rmSync(env.dir, { recursive: true, force: true });
    }
  });

  it('indexes asynchronously off the SQLite write-lock critical path via GroupCommitQueue without blocking concurrent live RPCs', async () => {
    const dims = DEFAULT_EMBEDDING_DIMS;
    let batchDelayMs = 60;
    let httpBatchCalls = 0;

    const port = await listenHttp((req, res) => {
      httpBatchCalls += 1;
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c as Buffer));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          input?: string | string[];
        };
        const inputs = Array.isArray(body.input) ? body.input : [String(body.input ?? '')];
        const t = setTimeout(() => {
          if (res.writableEnded || res.destroyed) return;
          const data = inputs.map((text, index) => ({
            index,
            embedding: Array.from(deterministicVec(text, dims)),
          }));
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ data }));
        }, batchDelayMs);
        t.unref();
      });
    });
    const apiBaseUrl = `http://127.0.0.1:${port}/v1`;

    const k = await startTestKernel({
      prefix: 'leaf-emb-async-',
      serverOptions: {
        disableTimers: true,
        env: {},
        embeddingIndexer: {
          enabled: true,
          provider: 'openai',
          model: 'local-test-384',
          dims,
          apiBaseUrl,
          batchSize: 4,
          intervalMs: 0,
          pruneOrphans: true,
          env: {},
        },
      },
    });
    try {
      await k.client.request({
        op: 'actor.upsert',
        actor: { id: 'agent1', kind: 'root', name: 'Master', status: 'idle' },
      });
      await k.client.request({
        op: 'actor.upsert',
        actor: { id: 'w1', kind: 'worker', name: 'Worker1', parentId: 'agent1', status: 'idle' },
      });

      for (let i = 1; i <= 10; i += 1) {
        await k.client.request({
          op: 'issue.create',
          issue: {
            title: `Async vector test issue ${i}`,
            body: `Detailed body for async indexing test ${i}`,
            createdBy: 'agent1',
          },
        });
      }

      await k.client.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'agent1',
          senderId: 'user',
          kind: 'user_message',
          payload: { text: 'Owner primary message that should be indexed' },
        },
      });
      await k.client.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'w1',
          senderId: 'agent1',
          kind: 'message',
          payload: { text: 'CC mirror message that must be excluded', cc: true },
        },
      });

      const indexPromise = k.server.triggerEmbeddingIndex();

      const rpcLatencies: number[] = [];
      for (let kIdx = 1; kIdx <= 5; kIdx += 1) {
        const t0 = performance.now();
        await k.client.request({
          op: 'issue.create',
          issue: {
            title: `Concurrent live RPC issue ${kIdx}`,
            body: `Committed while background embedding HTTP call was in flight`,
            createdBy: 'agent1',
          },
        });
        rpcLatencies.push(performance.now() - t0);
      }

      const firstRun = await indexPromise;
      assert.ok(firstRun, 'first background indexing run must succeed');
      assert.equal(firstRun.aborted, false);
      assert.equal(firstRun.batches, 3, '11 docs at batchSize 4 => 3 micro-batches');
      assert.equal(firstRun.indexed, 11, '10 issues + 1 non-CC inbox indexed (CC mirror excluded)');
      assert.ok(
        Math.max(...rpcLatencies) < 150,
        `concurrent live RPC writes must never block behind embedding HTTP I/O (max=${Math.max(...rpcLatencies).toFixed(1)}ms)`,
      );

      const ccRow = k.db.raw
        .prepare(`SELECT seq FROM inbox WHERE json_extract(payload, '$.cc') = 1 LIMIT 1`)
        .get() as { seq: number } | undefined;
      assert.ok(ccRow, 'CC mirror row exists in inbox');
      const ccEmb = k.db.raw
        .prepare(`SELECT doc_id FROM context_embeddings WHERE doc_id = ?`)
        .get(`inbox:${ccRow.seq}`);
      assert.equal(ccEmb, undefined, 'CC mirror inbox rows must be excluded from context_embeddings');

      const blobSizes = k.db.raw
        .prepare(`SELECT DISTINCT length(vec_int8_blob) AS sz FROM context_embeddings`)
        .all() as Array<{ sz: number }>;
      assert.deepEqual(blobSizes.map((r) => r.sz), [dims + 4], 'all stored blobs must be 388-byte canonical Int8 blobs');

      const callsBeforeSecond = httpBatchCalls;
      const secondRun = await k.server.triggerEmbeddingIndex();
      assert.ok(secondRun);
      assert.equal(secondRun.indexed, 5);
      assert.equal(secondRun.skippedUnchanged, 11);

      const callsBeforeThird = httpBatchCalls;
      const thirdRun = await k.server.triggerEmbeddingIndex();
      assert.ok(thirdRun);
      assert.equal(thirdRun.indexed, 0);
      assert.equal(thirdRun.skippedUnchanged, 16);
      assert.equal(httpBatchCalls, callsBeforeThird, 'unchanged corpus must make 0 HTTP embedding calls');
      assert.ok(callsBeforeThird > callsBeforeSecond);

      const m = k.server.getMetrics().embeddingIndexer;
      assert.equal(m.enabled, true);
      assert.equal(m.inFlight, false);
      assert.equal(m.runs, 3);
      assert.equal(m.errors, 0);
      assert.equal(m.indexed, 16);

      batchDelayMs = 1;
      const roCtx = new ReadOnlyStoreContext({ dbPath: k.dbPath, tracesDir: k.tracesDir });
      try {
        const queries = new SearchReadOnlyQueries(roCtx);
        const targetText = 'I1 Async vector test issue 1\nDetailed body for async indexing test 1';
        const hitRes = await queries.searchAsync(targetText, 5, 'issues', {
          dense: {
            enabled: true,
            provider: 'openai',
            model: 'local-test-384',
            dims,
            apiBaseUrl,
          },
          env: {},
        });
        assert.equal(hitRes.hits[0]?.id, 'I1', 'RO search must recall freshly background-indexed issue');
      } finally {
        roCtx.close();
      }
    } finally {
      await k.cleanup();
    }
  });

  it('aborts in-flight background indexing cleanly on KernelServer.close() without hanging or leaking errors', async () => {
    const dims = DEFAULT_EMBEDDING_DIMS;
    let abortObserved = false;
    let embedStartedResolve!: () => void;
    const embedStarted = new Promise<void>((resolve) => {
      embedStartedResolve = resolve;
    });

    const k = await startTestKernel({
      prefix: 'leaf-emb-abort-',
      serverOptions: {
        disableTimers: true,
        env: {},
        embeddingIndexer: {
          enabled: true,
          dims,
          intervalMs: 0,
          embedBatch: (_texts, opts) =>
            new Promise((resolve, reject) => {
              embedStartedResolve();
              const timer = setTimeout(() => resolve([]), 5_000);
              timer.unref();
              opts.signal?.addEventListener('abort', () => {
                abortObserved = true;
                clearTimeout(timer);
                reject(new Error('aborted'));
              });
            }),
          env: {},
        },
      },
    });
    try {
      await k.client.request({
        op: 'actor.upsert',
        actor: { id: 'agent1', kind: 'root', name: 'Master', status: 'idle' },
      });
      await k.client.request({
        op: 'issue.create',
        issue: {
          title: 'Abort test issue',
          body: 'Verifies clean shutdown cancellation',
          createdBy: 'agent1',
        },
      });

      const pendingIndex = k.server.triggerEmbeddingIndex();
      await embedStarted;

      const t0 = performance.now();
      await k.client.close();
      await k.server.close();
      const closeMs = performance.now() - t0;
      const res = await pendingIndex;

      assert.equal(abortObserved, true, 'KernelServer.close() must trigger AbortSignal on in-flight embedBatch');
      assert.equal(res?.aborted, true, 'aborted background run must settle cleanly with aborted=true');
      assert.ok(closeMs < 500, `KernelServer.close() must not block on 5s embedder (took ${closeMs.toFixed(1)}ms)`);
      assert.equal(k.server.getMetrics().embeddingIndexer.errors, 0, 'clean shutdown abort must not count as error');
    } finally {
      await k.cleanup();
    }
  });

  it('batch clients fail closed without key on remote hosts, reject 307 redirects, and validate OpenAI index bijection', async () => {
    const dims = DEFAULT_EMBEDDING_DIMS;
    let fetchCalls = 0;
    const countingFetch: typeof fetch = async () => {
      fetchCalls += 1;
      return new Response('{}', { status: 200 });
    };

    await assert.rejects(
      () =>
        fetchOpenAiBatchEmbeddings(['doc1'], {
          model: 'm',
          dims,
          apiBaseUrl: 'https://remote.attacker.invalid/v1',
          fetchImpl: countingFetch,
        }),
      /requires apiKey/,
    );
    await assert.rejects(
      () =>
        fetchOpenAiBatchEmbeddings(['doc1'], {
          apiKey: '   ',
          model: 'm',
          dims,
          apiBaseUrl: 'https://remote.attacker.invalid/v1',
          fetchImpl: countingFetch,
        }),
      /requires apiKey/,
    );
    await assert.rejects(
      () =>
        fetchOpenAiBatchEmbeddings(['doc1'], {
          apiKey: 'k',
          model: 'm',
          dims,
          apiBaseUrl: 'file:///tmp/x',
          fetchImpl: countingFetch,
        }),
      /http: or https:/,
    );
    await assert.rejects(
      () =>
        fetchGeminiBatchEmbeddings(['doc1'], {
          apiKey: '  ',
          model: 'm',
          dims,
          apiBaseUrl: 'https://example.invalid/v1',
          fetchImpl: countingFetch,
        }),
      /non-empty apiKey/,
    );
    assert.equal(fetchCalls, 0);

    const vec = new Array(dims).fill(0.2);
    await assert.rejects(
      () =>
        fetchOpenAiBatchEmbeddings(['a', 'b'], {
          model: 'm',
          dims,
          apiBaseUrl: 'http://127.0.0.1:9999/v1',
          fetchImpl: async () =>
            new Response(
              JSON.stringify({
                data: [
                  { index: 0, embedding: vec },
                  { index: 0, embedding: vec },
                ],
              }),
              { status: 200, headers: { 'content-type': 'application/json' } },
            ),
        }),
      /invalid or duplicate batch index/,
    );
    await assert.rejects(
      () =>
        fetchOpenAiBatchEmbeddings(['a', 'b'], {
          model: 'm',
          dims,
          apiBaseUrl: 'http://127.0.0.1:9999/v1',
          fetchImpl: async () =>
            new Response(
              JSON.stringify({
                data: [
                  { index: 0, embedding: vec },
                  { index: 5, embedding: vec },
                ],
              }),
              { status: 200, headers: { 'content-type': 'application/json' } },
            ),
        }),
      /invalid or duplicate batch index/,
    );

    let targetHits = 0;
    const targetPort = await listenHttp((_req, res) => {
      targetHits += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [{ index: 0, embedding: vec }] }));
    });
    const redirectPort = await listenHttp((_req, res) => {
      res.writeHead(307, { location: `http://127.0.0.1:${targetPort}/v1/embeddings` });
      res.end();
    });
    const redirectBase = `http://127.0.0.1:${redirectPort}/v1`;

    await assert.rejects(
      () => fetchOpenAiBatchEmbeddings(['a'], { model: 'm', dims, apiBaseUrl: redirectBase }),
      /redirect/,
    );
    await assert.rejects(
      () => fetchGeminiBatchEmbeddings(['a'], { apiKey: 'secret-key', model: 'm', dims, apiBaseUrl: redirectBase }),
      /redirect/,
    );
    assert.equal(targetHits, 0, 'batch clients must reject 307 redirects without contacting target host');
  });

  it('scopes pruneOrphans strictly to scanned prefixes so code_file/message and workspace rows are never wiped across modes', async () => {
    const t = openTempKernelDb('leaf-emb-prune-');
    const dims = DEFAULT_EMBEDDING_DIMS;
    const now = 1_786_000_000_000;
    try {
      t.db.raw
        .prepare(
          `INSERT INTO issues (id, num, title, body, status, priority, created_at, updated_at, meta)
           VALUES ('I1', 1, 'Live issue', 'Active issue body', 'todo', 1, ?, ?, '{}')`,
        )
        .run(now, now);

      upsertContextEmbeddingInTx(t.db.raw, {
        docId: 'code_file:packages/a.ts',
        contentHash: computeEmbeddingContentHash('a.ts'),
        vector: deterministicVec('a.ts', dims),
        updatedAt: now,
      });
      upsertContextEmbeddingInTx(t.db.raw, {
        docId: 'message:msg-preserve-1',
        contentHash: computeEmbeddingContentHash('msg-preserve-1'),
        vector: deterministicVec('msg-preserve-1', dims),
        updatedAt: now,
      });
      upsertContextEmbeddingInTx(t.db.raw, {
        docId: 'issue:I999-stale',
        contentHash: computeEmbeddingContentHash('stale'),
        vector: deterministicVec('stale', dims),
        updatedAt: now,
      });

      const fakeEmbed = async (texts: readonly string[], opts: { dims: number }) =>
        texts.map((text) => deterministicVec(text, opts.dims));

      const wsRes = await indexContextEmbeddingsBatch(t.db.raw, {
        pruneOrphans: true,
        embedBatch: fakeEmbed,
      });
      assert.equal(wsRes.indexed, 1);
      assert.equal(wsRes.pruned, 1, 'must prune only stale workspace issue, never code_file:* or message:*');

      const afterWs = (
        t.db.raw.prepare(`SELECT doc_id FROM context_embeddings ORDER BY doc_id`).all() as Array<{ doc_id: string }>
      ).map((r) => r.doc_id);
      assert.deepEqual(afterWs, ['code_file:packages/a.ts', 'issue:I1', 'message:msg-preserve-1']);

      const newCodeDoc = buildCodeFileEmbeddingDoc('packages/b.ts', 'export function bFn() {}\n');
      const extraRes = await indexContextEmbeddingsBatch(t.db.raw, {
        extraDocsOnly: true,
        extraDocs: [newCodeDoc],
        pruneOrphans: true,
        embedBatch: fakeEmbed,
      });
      assert.equal(extraRes.indexed, 1);
      assert.equal(extraRes.pruned, 1);

      const afterExtra = (
        t.db.raw.prepare(`SELECT doc_id FROM context_embeddings ORDER BY doc_id`).all() as Array<{ doc_id: string }>
      ).map((r) => r.doc_id);
      assert.deepEqual(afterExtra, ['code_file:packages/b.ts', 'issue:I1', 'message:msg-preserve-1']);

      const emptyExtraRes = await indexContextEmbeddingsBatch(t.db.raw, {
        extraDocsOnly: true,
        extraDocs: [],
        pruneOrphans: true,
        embedBatch: fakeEmbed,
      });
      assert.equal(emptyExtraRes.pruned, 0);
    } finally {
      t.cleanup();
    }
  });

  it('enforces per-batch timeout in ContextEmbeddingBackgroundIndexer so a hung endpoint cannot wedge inFlightPromise', async () => {
    const dims = DEFAULT_EMBEDDING_DIMS;
    let hangFirst = true;

    const port = await listenHttp((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c as Buffer));
      req.on('end', () => {
        if (hangFirst) {
          hangFirst = false;
          return;
        }
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { input?: string[] };
        const inputs = Array.isArray(body.input) ? body.input : [];
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            data: inputs.map((text, index) => ({
              index,
              embedding: Array.from(deterministicVec(text, dims)),
            })),
          }),
        );
      });
    });
    const apiBaseUrl = `http://127.0.0.1:${port}/v1`;

    const k = await startTestKernel({
      prefix: 'leaf-emb-timeout-',
      serverOptions: {
        disableTimers: true,
        env: {},
        embeddingIndexer: {
          enabled: true,
          provider: 'openai',
          model: 'local-timeout-384',
          dims,
          apiBaseUrl,
          batchSize: 4,
          batchTimeoutMs: 120,
          intervalMs: 0,
          env: {},
        },
      },
    });
    try {
      await k.client.request({
        op: 'actor.upsert',
        actor: { id: 'agent1', kind: 'root', name: 'Master', status: 'idle' },
      });
      await k.client.request({
        op: 'issue.create',
        issue: {
          title: 'Timeout recovery issue',
          body: 'Ensures hung batch releases inFlightPromise cleanly',
          createdBy: 'agent1',
        },
      });

      const t0 = performance.now();
      const timedOutRun = await k.server.triggerEmbeddingIndex();
      const elapsedMs = performance.now() - t0;
      assert.equal(timedOutRun, null, 'timed-out background run returns null without crashing kernel');
      assert.ok(elapsedMs < 400, `hung batch must abort via batchTimeoutMs promptly (took ${elapsedMs.toFixed(1)}ms)`);

      const m1 = k.server.getMetrics().embeddingIndexer;
      assert.equal(m1.inFlight, false, 'inFlightPromise must be released after batch timeout');
      assert.equal(m1.errors, 1);
      assert.match(m1.lastError ?? '', /timed out/);

      const recoveredRun = await k.server.triggerEmbeddingIndex();
      assert.ok(recoveredRun, 'subsequent trigger after timeout must not be wedged');
      assert.equal(recoveredRun.indexed, 1);
      const m2 = k.server.getMetrics().embeddingIndexer;
      assert.equal(m2.inFlight, false);
      assert.equal(m2.runs, 1);
      assert.equal(m2.lastError, null);
    } finally {
      await k.cleanup();
    }
  });
});

describe('ContextEmbeddingBackgroundIndexer Incremental Watermark & O(1) Skip Contract', () => {
  it('skips full table scan and SHA-256 hashing in O(1) on zero-change cycles and incrementally indexes only delta inserts/updates', async () => {
    const dims = DEFAULT_EMBEDDING_DIMS;
    let embedCalls = 0;
    const embeddedTexts: string[] = [];
    const t0 = 1_786_000_000_000;
    const TOTAL_INITIAL = 240;

    const k = await startTestKernel({
      prefix: 'leaf-emb-incr-',
      seed: (db) => {
        db.inTransaction(() => {
          const insIssue = db.raw.prepare(
            `INSERT INTO issues (id, num, title, body, status, priority, created_at, updated_at, meta)
             VALUES (?, ?, ?, ?, 'todo', 2, ?, ?, '{}')`,
          );
          for (let i = 1; i <= 100; i += 1) {
            insIssue.run(`I${i}`, i, `Seed issue ${i}`, `Body content for issue ${i}`, t0, t0);
          }

          const insInbox = db.raw.prepare(
            `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, deliver_at, created_at)
             VALUES ('agent1', 'user', 'user_message', NULL, ?, ?, ?)`,
          );
          for (let i = 1; i <= 100; i += 1) {
            insInbox.run(JSON.stringify({ text: `Seed inbox message ${i}` }), t0, t0);
          }

          const insNote = db.raw.prepare(
            `INSERT INTO messages_meta (id, actor_id, role, kind, summary, created_at, meta)
             VALUES (?, 'agent1', 'assistant', 'note', ?, ?, '{}')`,
          );
          for (let i = 1; i <= 20; i += 1) {
            insNote.run(`note-seed-${i}`, `Seed note summary ${i}`, t0);
          }

          const insDeliv = db.raw.prepare(
            `INSERT INTO deliverables (
               source_kind, source_id, file_n, file_path, file_name, file_format, file_role,
               message_id, from_actor, at, title, content_mtime, content_excerpt
             ) VALUES ('issue', ?, 1, ?, ?, 'md', 'report', ?, 'agent1', ?, ?, ?, ?)`,
          );
          for (let i = 1; i <= 10; i += 1) {
            insDeliv.run(
              `I${i}`,
              `deliverables/I${i}/report.md`,
              'report.md',
              `msg-d-${i}`,
              t0,
              `Report ${i}`,
              t0,
              `Initial excerpt ${i}`,
            );
          }

          const insPin = db.raw.prepare(
            `INSERT INTO messages_meta (id, actor_id, role, kind, summary, created_at, meta)
             VALUES (?, 'agent1', 'system', 'note', ?, ?, ?)`,
          );
          for (let i = 1; i <= 10; i += 1) {
            insPin.run(
              `pin-seed-${i}`,
              `Topic ${i}`,
              t0,
              JSON.stringify({
                systemPin: true,
                scope: 'global',
                topic: `Topic ${i}`,
                content: `Memory content ${i}`,
                pinnedBy: 'agent1',
                pinnedAt: t0,
              }),
            );
          }
        });
      },
      serverOptions: {
        disableTimers: true,
        groupCommitMs: 1,
        env: {},
        embeddingIndexer: {
          enabled: true,
          model: 'local-i4086-test',
          dims,
          batchSize: 64,
          maxDocsPerRun: 500,
          intervalMs: 0,
          pruneOrphans: true,
          embedBatch: async (texts, opts) => {
            embedCalls += 1;
            embeddedTexts.push(...texts);
            return texts.map((text) => deterministicVec(text, opts.dims));
          },
          env: {},
        },
      },
    });
    try {
      await k.client.request({
        op: 'actor.upsert',
        actor: { id: 'agent1', kind: 'root', name: 'Master', status: 'idle' },
      });

      const run1 = await k.server.triggerEmbeddingIndex();
      assert.ok(run1);
      assert.equal(run1.scanMode, 'full');
      assert.equal(run1.scanned, TOTAL_INITIAL);
      assert.equal(run1.hashedDocs, TOTAL_INITIAL);
      assert.equal(run1.indexed, TOTAL_INITIAL);
      assert.equal(run1.remainingPending, 0);

      await k.client.request({
        op: 'actor.upsert',
        actor: { id: 'worker-unrelated', kind: 'worker', name: 'WorkerUnrelated', status: 'idle' },
      });

      const embedCallsBeforeNoop = embedCalls;
      const run2 = await k.server.triggerEmbeddingIndex();
      assert.ok(run2);
      assert.equal(run2.scanMode, 'noop');
      assert.equal(run2.scanned, 0, 'zero-change cycle must scan 0 docs');
      assert.equal(run2.hashedDocs, 0, 'zero-change cycle must compute 0 SHA-256 hashes');
      assert.equal(run2.indexed, 0);
      assert.equal(run2.batches, 0);
      assert.equal(run2.skippedUnchanged, TOTAL_INITIAL);
      assert.equal(embedCalls, embedCallsBeforeNoop);

      const createdIssue = await k.client.request<{ id: string }>({
        op: 'issue.create',
        issue: {
          title: 'Incremental issue delta',
          body: 'Only this new issue should be scanned and embedded',
          createdBy: 'agent1',
        },
      });
      const postedInbox = await k.client.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: {
          targetActorId: 'agent1',
          senderId: 'user',
          kind: 'user_message',
          payload: { text: 'Incremental inbox message delta' },
        },
      });
      await k.client.request({
        op: 'note.create',
        note: {
          id: 'pin-incr-1',
          actorId: 'agent1',
          systemPin: true,
          scope: 'global',
          topic: 'Incremental topic',
          content: 'Incremental memory content',
        },
      });

      embeddedTexts.length = 0;
      const run3 = await k.server.triggerEmbeddingIndex();
      assert.ok(run3);
      assert.equal(run3.scanMode, 'incremental');
      assert.equal(run3.scanned, 3, 'incremental pass must scan ONLY the 3 new docs, not the 240 existing docs');
      assert.equal(run3.hashedDocs, 3, 'incremental pass must hash ONLY the 3 new docs');
      assert.equal(run3.indexed, 3);
      assert.equal(run3.skippedUnchanged, TOTAL_INITIAL);

      for (const docId of [`issue:${createdIssue.id}`, `inbox:${postedInbox.inboxSeq}`, 'note:pin-incr-1']) {
        const row = k.db.raw
          .prepare(`SELECT doc_id FROM context_embeddings WHERE doc_id = ?`)
          .get(docId) as { doc_id: string } | undefined;
        assert.equal(row?.doc_id, docId, `expected ${docId} to be indexed`);
      }

      const tUpdate = Date.now() + 5_000;
      await k.client.request({
        op: 'issue.update',
        issue: { id: 'I50', body: 'Updated body content for I50' },
      });
      await k.client.request({
        op: 'note.pin',
        noteId: 'pin-seed-1',
        actorId: 'agent1',
        scope: 'global',
        topic: 'Updated Topic 1',
      });
      k.db.raw
        .prepare(
          `UPDATE deliverables
           SET content_excerpt = ?, content_mtime = ?
           WHERE file_path = 'deliverables/I1/report.md'`,
        )
        .run('Updated deliverable excerpt 1', tUpdate);

      const run4 = await k.server.triggerEmbeddingIndex();
      assert.ok(run4);
      assert.equal(run4.scanMode, 'incremental');
      assert.equal(run4.scanned, 3, 'incremental update pass must scan ONLY the 3 modified docs');
      assert.equal(run4.hashedDocs, 3);
      assert.equal(run4.indexed, 3);
      assert.equal(run4.skippedUnchanged, TOTAL_INITIAL + 3 - 3);

      const expectedI50Text = `I50 Seed issue 50\nUpdated body content for I50`;
      const i50Emb = k.db.raw
        .prepare(`SELECT content_hash FROM context_embeddings WHERE doc_id = 'issue:I50'`)
        .get() as { content_hash: string };
      assert.equal(i50Emb.content_hash, computeEmbeddingContentHash(expectedI50Text));

      const run5 = await k.server.triggerEmbeddingIndex();
      assert.ok(run5);
      assert.equal(run5.scanMode, 'noop');
      assert.equal(run5.scanned, 0);
      assert.equal(run5.hashedDocs, 0);
      assert.equal(run5.indexed, 0);
      assert.equal(run5.skippedUnchanged, TOTAL_INITIAL + 3);

      const metrics = k.server.getMetrics().embeddingIndexer;
      assert.equal(metrics.runs, 5);
      assert.equal(metrics.fullScans, 1);
      assert.equal(metrics.incrementalRuns, 2);
      assert.equal(metrics.noopSkips, 2);

      k.db.raw.prepare(`DELETE FROM context_embeddings WHERE doc_id = 'issue:I2'`).run();
      const run6 = await k.server.triggerEmbeddingIndex();
      assert.ok(run6);
      assert.equal(run6.scanMode, 'full', 'external context_embeddings mutation must fall back to full scan to self-heal');
      assert.equal(run6.indexed, 1);
      const restoredI2 = k.db.raw
        .prepare(`SELECT doc_id FROM context_embeddings WHERE doc_id = 'issue:I2'`)
        .get() as { doc_id: string } | undefined;
      assert.equal(restoredI2?.doc_id, 'issue:I2');
    } finally {
      await k.cleanup();
    }
  });

  it('does not advance clean watermark prematurely when maxDocsPerRun leaves remainingPending > 0', async () => {
    const dims = DEFAULT_EMBEDDING_DIMS;
    const k = await startTestKernel({
      prefix: 'leaf-emb-backlog-',
      serverOptions: {
        disableTimers: true,
        groupCommitMs: 1,
        env: {},
        embeddingIndexer: {
          enabled: true,
          model: 'local-i4086-cap',
          dims,
          batchSize: 2,
          maxDocsPerRun: 2,
          intervalMs: 0,
          embedBatch: async (texts, opts) => texts.map((text) => deterministicVec(text, opts.dims)),
          env: {},
        },
      },
    });
    try {
      await k.client.request({
        op: 'actor.upsert',
        actor: { id: 'agent1', kind: 'root', name: 'Master', status: 'idle' },
      });
      for (let i = 1; i <= 5; i += 1) {
        await k.client.request({
          op: 'issue.create',
          issue: { title: `Backlog issue ${i}`, body: `Body ${i}`, createdBy: 'agent1' },
        });
      }

      const r1 = await k.server.triggerEmbeddingIndex();
      assert.ok(r1);
      assert.equal(r1.indexed, 2);
      assert.equal(r1.remainingPending, 3);

      const r2 = await k.server.triggerEmbeddingIndex();
      assert.ok(r2);
      assert.equal(r2.indexed, 2);
      assert.equal(r2.remainingPending, 1);

      const r3 = await k.server.triggerEmbeddingIndex();
      assert.ok(r3);
      assert.equal(r3.indexed, 1);
      assert.equal(r3.remainingPending, 0);

      const r4 = await k.server.triggerEmbeddingIndex();
      assert.ok(r4);
      assert.equal(r4.scanMode, 'noop');
      assert.equal(r4.scanned, 0);
      assert.equal(r4.hashedDocs, 0);
      assert.equal(r4.skippedUnchanged, 5);
    } finally {
      await k.cleanup();
    }
  });
});

{
  function makeVec(dims: number, seed: number): Float32Array {
    const out = new Float32Array(dims);
    let x = (seed + 1) >>> 0;
    for (let i = 0; i < dims; i += 1) {
      x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
      out[i] = (x / 0xffffffff) * 2 - 1;
    }
    return out;
  }

  describe('SQLite migration-order upgrade, bi-temporal note.unpin supersession, and incremental context_embeddings indexer', () => {
    const tempDirs: string[] = [];

    function makeEnv(prefix = 'leaf-i3707-w1-kernel-') {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
      tempDirs.push(dir);
      const dbPath = path.join(dir, 'state.db');
      const tracesDir = path.join(dir, 'traces');
      fs.mkdirSync(tracesDir, { recursive: true });
      return { dir, dbPath, tracesDir };
    }

    afterEach(() => {
      for (const dir of tempDirs.splice(0)) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    it('extends note.unpin with supersededBy & invalidAt, enforces 0% stale leakage on default search, and preserves point-in-time --as-of recall', async () => {
      const { dir, dbPath, tracesDir } = makeEnv('leaf-i3707-w1-unpin-');
      const db = openKernelDb(dbPath);
      const sockPath = path.join(dir, 'kernel.sock');
      const server = new KernelServer(db, { socketPath: sockPath, tracesDir, groupCommitMs: 2 });
      const client = new KernelClient(sockPath);

      try {
        await server.start();
        await client.connect();
        await client.request({
          op: 'actor.upsert',
          actor: { id: 'root', kind: 'root', name: 'Root', status: 'idle' },
        });

        const oldNote = await client.request<{ id: string }>({
          op: 'note.create',
          note: {
            actorId: 'root',
            content: 'BitemporalGateToken42 v1 legacy policy rule',
            systemPin: true,
            scope: 'global',
            topic: 'Bitemporal Rule v1',
          },
        });
        const newNote = await client.request<{ id: string }>({
          op: 'note.create',
          note: {
            actorId: 'root',
            content: 'BitemporalGateToken42 v2 replacement policy rule',
            systemPin: true,
            scope: 'global',
            topic: 'Bitemporal Rule v2',
          },
        });

        const createdRow = db.raw
          .prepare(`SELECT created_at FROM messages_meta WHERE id = ?`)
          .get(oldNote.id) as { created_at: number };
        const createdAt = Number(createdRow.created_at);
        // Backdate created_at slightly so TBeforeInvalid < TInvalid <= Date.now()
        const backdatedValidAt = createdAt - 20_000;
        db.raw
          .prepare(`UPDATE messages_meta SET created_at = ? WHERE id IN (?, ?)`)
          .run(backdatedValidAt, oldNote.id, newNote.id);
        const TBeforeInvalid = backdatedValidAt + 5_000;
        const TInvalid = backdatedValidAt + 10_000;

        // Create a third note to verify plain unpin (P1-1) keeps still-valid notes searchable
        const plainNote = await client.request<{ id: string }>({
          op: 'note.create',
          note: {
            actorId: 'root',
            content: 'BitemporalGateToken42 plain unpinned still-valid rule',
            systemPin: true,
            scope: 'global',
            topic: 'Plain Rule',
          },
        });
        const plainUnpin = await client.request<{ unpinned: boolean; invalidAt?: number }>({
          op: 'note.unpin',
          noteId: plainNote.id,
          actorId: 'root',
          reason: 'L0 budget hygiene',
        });
        assert.equal(plainUnpin.unpinned, true);
        assert.equal(plainUnpin.invalidAt, undefined, 'plain unpin must NOT stamp invalidAt');

        // Reject self-supersession (including case-variant NOTE1)
        await assert.rejects(
          () =>
            client.request({
              op: 'note.unpin',
              noteId: oldNote.id,
              actorId: 'root',
              supersededBy: oldNote.id.toUpperCase(),
            }),
          (err: unknown) => {
            assert.equal((err as { code?: string }).code, 'INVALID_ARGUMENT');
            return true;
          },
        );

        // Reject non-existent target
        await assert.rejects(
          () =>
            client.request({
              op: 'note.unpin',
              noteId: oldNote.id,
              actorId: 'root',
              supersededBy: 'note999999',
            }),
          (err: unknown) => {
            assert.equal((err as { code?: string }).code, 'INVALID_ARGUMENT');
            return true;
          },
        );

        // Reject invalidAt < validAt
        await assert.rejects(
          () =>
            client.request({
              op: 'note.unpin',
              noteId: oldNote.id,
              actorId: 'root',
              invalidAt: 1,
            }),
          (err: unknown) => {
            assert.equal((err as { code?: string }).code, 'INVALID_ARGUMENT');
            return true;
          },
        );

        // Unpin oldNote with explicit case-variant supersededBy (NOTE2 -> note2) + valid past invalidAt
        const unpinRes = await client.request<{
          unpinned: boolean;
          id: string;
          invalidAt?: number;
          supersededBy?: string;
        }>({
          op: 'note.unpin',
          noteId: oldNote.id,
          actorId: 'root',
          reason: 'replaced by v2',
          supersededBy: newNote.id.toUpperCase(),
          invalidAt: TInvalid,
        });
        assert.equal(unpinRes.unpinned, true);
        assert.equal(unpinRes.invalidAt, TInvalid);
        assert.equal(unpinRes.supersededBy, newNote.id);

        // Reject direct supersession cycle (newNote -> oldNote when oldNote -> newNote)
        await assert.rejects(
          () =>
            client.request({
              op: 'note.unpin',
              noteId: newNote.id,
              actorId: 'root',
              supersededBy: oldNote.id,
            }),
          (err: unknown) => {
            assert.equal((err as { code?: string }).code, 'INVALID_ARGUMENT');
            return true;
          },
        );

        // Verify search_temporal & search_edges (`supersedes` edge direction is `new -> old`)
        const tempRow = db.raw
          .prepare(
            `SELECT valid_at, invalid_at FROM search_temporal WHERE entity_kind = 'note' AND entity_id = ?`,
          )
          .get(oldNote.id) as { valid_at: number; invalid_at: number | null };
        assert.equal(tempRow.invalid_at, TInvalid);

        const supEdge = db.raw
          .prepare(
            `SELECT src_kind, src_id, dst_kind, dst_id, edge_type FROM search_edges
             WHERE src_kind = 'note' AND src_id = ? AND dst_kind = 'note' AND dst_id = ? AND edge_type = 'supersedes'`,
          )
          .get(newNote.id, oldNote.id) as {
          src_kind: string;
          src_id: string;
          dst_kind: string;
          dst_id: string;
          edge_type: string;
        } | undefined;
        assert.ok(supEdge, 'supersedes edge must point new -> old');
        assert.equal(supEdge?.src_id, newNote.id);
        assert.equal(supEdge?.dst_id, oldNote.id);

        // Verify future invalidAt does NOT prematurely hide a currently-valid note in live search
        const futureNote = await client.request<{ id: string }>({
          op: 'note.create',
          note: {
            actorId: 'root',
            content: 'BitemporalGateToken42 future-scheduled sunset rule',
            systemPin: true,
            scope: 'global',
            topic: 'Future Sunset Rule',
          },
        });
        await client.request({
          op: 'note.unpin',
          noteId: futureNote.id,
          actorId: 'root',
          invalidAt: Date.now() + 3_600_000,
        });

        // Verify default search has 0% stale leakage while preserving plain-unpinned, future-invalidated, and --as-of recall
        const roCtx = new ReadOnlyStoreContext({ dbPath, tracesDir });
        try {
          const queries = new SearchReadOnlyQueries(roCtx);

          const live = queries.search('BitemporalGateToken42', 10, 'messages');
          const liveIds = live.hits.map((h) => h.id);
          assert.ok(!liveIds.includes(oldNote.id), 'default live search must exclude superseded oldNote (0% stale leakage)');
          assert.ok(liveIds.includes(newNote.id), 'default live search must include replacement newNote');
          assert.ok(liveIds.includes(plainNote.id), 'P1-1: plain unpinned note must remain searchable by default');
          assert.ok(liveIds.includes(futureNote.id), 'P2-2: future invalidAt must not prematurely hide currently-valid note');

          const histBefore = queries.search('BitemporalGateToken42', 10, 'messages', {
            asOfTs: TBeforeInvalid,
          });
          assert.ok(
            histBefore.hits.some((h) => h.id === oldNote.id),
            'point-in-time --as-of before invalidAt must still see oldNote',
          );

          const histAfter = queries.search('BitemporalGateToken42', 10, 'messages', {
            asOfTs: TInvalid + 1_000,
          });
          assert.ok(
            !histAfter.hits.some((h) => h.id === oldNote.id),
            'point-in-time --as-of at/after invalidAt must exclude oldNote',
          );

          const incInv = queries.search('BitemporalGateToken42', 10, 'messages', {
            includeInvalidated: true,
          });
          assert.ok(incInv.hits.some((h) => h.id === newNote.id));
          assert.ok(incInv.hits.some((h) => h.id === oldNote.id));
        } finally {
          roCtx.close();
        }

        // Re-pinning clears invalidAt, supersededBy, and the incoming supersedes edge with zero orphans
        await client.request({
          op: 'note.pin',
          noteId: oldNote.id,
          actorId: 'root',
          scope: 'global',
        });
        const repinnedTemp = db.raw
          .prepare(`SELECT invalid_at FROM search_temporal WHERE entity_kind = 'note' AND entity_id = ?`)
          .get(oldNote.id) as { invalid_at: number | null };
        assert.equal(repinnedTemp.invalid_at, null);
        const orphanSupEdge = db.raw
          .prepare(`SELECT 1 FROM search_edges WHERE dst_kind = 'note' AND dst_id = ? AND edge_type = 'supersedes'`)
          .get(oldNote.id);
        assert.equal(orphanSupEdge, undefined, 're-pinning must remove incoming supersedes edge');

        // LKG rollback/roll-forward safety (P2-3): even if stale invalid_at remains in search_temporal
        // while systemPin = true in messages_meta, live search must NEVER hide an actively pinned L0 note
        db.raw
          .prepare(
            `UPDATE search_temporal SET invalid_at = ? WHERE entity_kind = 'note' AND entity_id = ?`,
          )
          .run(TInvalid, oldNote.id);
        const roAfterLkg = new ReadOnlyStoreContext({ dbPath, tracesDir });
        try {
          const lkgHits = new SearchReadOnlyQueries(roAfterLkg).search('BitemporalGateToken42', 10, 'messages').hits;
          assert.ok(
            lkgHits.some((h) => h.id === oldNote.id),
            'P2-3: actively pinned L0 note must never be hidden by stale invalid_at after LKG rollback',
          );
        } finally {
          roAfterLkg.close();
        }
      } finally {
        await client.close();
        await server.close();
        db.close();
      }
    });

    it('batch-indexes context_embeddings incrementally by content_hash and supports orphan pruning', async () => {
      const { dbPath } = makeEnv('leaf-i3707-w1-embed-idx-');
      const db = openKernelDb(dbPath);
      const now = 1_785_000_000_000;
      try {
        const insIssue = db.raw.prepare(
          `INSERT INTO issues (id, num, title, body, status, priority, created_at, updated_at, meta)
           VALUES (?, ?, ?, ?, 'todo', 1, ?, ?, '{}')`,
        );
        const r1 = insIssue.run('I101', 101, 'Vector index design', '384d Int8 quantization', now, now);
        const r2 = insIssue.run('I102', 102, 'Shadow recommender', 'TrivialGate and SeenRegistry', now, now);
        indexIssueInTx(db.raw, { rowid: Number(r1.lastInsertRowid), id: 'I101', title: 'Vector index design', body: '384d Int8 quantization' });
        indexIssueInTx(db.raw, { rowid: Number(r2.lastInsertRowid), id: 'I102', title: 'Shadow recommender', body: 'TrivialGate and SeenRegistry' });

        const codeDoc = buildCodeFileEmbeddingDoc(
          'packages/store/src/deliverables.ts',
          `${'import { a } from "./b";\n'.repeat(200)}\nexport function queryActiveDeliverables() {}\n`,
        );
        assert.ok(codeDoc.text.includes('queryActiveDeliverables'));

        let embedCalls = 0;
        const fakeEmbedBatch = async (texts: readonly string[], opts: { dims: number }) => {
          embedCalls += 1;
          return texts.map((t, idx) => makeVec(opts.dims, t.length + idx));
        };

        // First run: indexes all 3 docs in 2 batches (batchSize=2)
        const res1 = await indexContextEmbeddingsBatch(db.raw, {
          batchSize: 2,
          extraDocs: [codeDoc],
          embedBatch: fakeEmbedBatch,
        });
        assert.equal(res1.scanned, 3);
        assert.equal(res1.indexed, 3);
        assert.equal(res1.skippedUnchanged, 0);
        assert.equal(res1.batches, 2);
        assert.equal(embedCalls, 2);

        // Second run with unchanged content: skips all 3, 0 embed calls!
        const res2 = await indexContextEmbeddingsBatch(db.raw, {
          batchSize: 2,
          extraDocs: [codeDoc],
          embedBatch: fakeEmbedBatch,
        });
        assert.equal(res2.indexed, 0);
        assert.equal(res2.skippedUnchanged, 3);
        assert.equal(embedCalls, 2);

        // Update I101 + seed an orphaned workspace issue embedding: workspace-only pruneOrphans
        // re-indexes ONLY I101, prunes the stale issue orphan, and preserves unscanned code_file:* docs!
        db.raw
          .prepare(`UPDATE issues SET body = 'Updated 384d Int8 cosine design' WHERE id = 'I101'`)
          .run();
        upsertContextEmbeddingInTx(db.raw, {
          docId: 'issue:I999-ORPHAN',
          contentHash: 'deadbeef00000000',
          vector: makeVec(384, 999),
          updatedAt: now,
        });
        const res3 = await indexContextEmbeddingsBatch(db.raw, {
          batchSize: 16,
          pruneOrphans: true,
          embedBatch: fakeEmbedBatch,
        });
        assert.equal(res3.indexed, 1);
        assert.equal(res3.skippedUnchanged, 1);
        assert.equal(res3.pruned, 1, 'must prune orphaned workspace issue without wiping unscanned code_file:*');
        assert.equal(embedCalls, 3);

        const remainingAfterWorkspacePrune = (
          db.raw.prepare(`SELECT doc_id, length(vec_int8_blob) AS bytes FROM context_embeddings ORDER BY doc_id`).all() as Array<{
            doc_id: string;
            bytes: number;
          }>
        );
        assert.deepEqual(
          remainingAfterWorkspacePrune.map((r) => [r.doc_id, r.bytes]),
          [
            ['code_file:packages/store/src/deliverables.ts', 388],
            ['issue:I101', 388],
            ['issue:I102', 388],
          ],
        );

        // Explicit prunePrefixes: ['code_file:'] prunes codeDoc without touching workspace embeddings
        const res4 = await indexContextEmbeddingsBatch(db.raw, {
          batchSize: 16,
          extraDocsOnly: true,
          pruneOrphans: true,
          prunePrefixes: ['code_file:'],
          embedBatch: fakeEmbedBatch,
        });
        assert.equal(res4.pruned, 1);

        const remaining = (
          db.raw.prepare(`SELECT doc_id, length(vec_int8_blob) AS bytes FROM context_embeddings ORDER BY doc_id`).all() as Array<{
            doc_id: string;
            bytes: number;
          }>
        );
        assert.deepEqual(
          remaining.map((r) => [r.doc_id, r.bytes]),
          [
            ['issue:I101', 388],
            ['issue:I102', 388],
          ],
        );
      } finally {
        db.close();
      }
    });
  });
}
