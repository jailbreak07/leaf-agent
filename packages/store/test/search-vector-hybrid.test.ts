import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';
import { describe, it, afterEach } from 'node:test';
import { useTempDirs } from './helpers/tmp.ts';
import {
  buildCodeFileEmbeddingDoc,
  indexIssueInTx,
  indexMessageMetaInTx,
  openKernelDb,
  upsertContextEmbeddingInTx,
} from '../../kernel/src/index.ts';
import {
  DEFAULT_EMBEDDING_DIMS,
  computeEmbeddingContentHash,
  cosineSimilarityPreparedInt8,
  cosineSimilarityPreparedPackedInt8,
  extractNormalizedInt8Into,
  prepareInt8Query,
  quantizeFloat32ToInt8Blob,
} from '../../platform/src/index.ts';
import {
  ReadOnlyStoreContext,
  SearchReadOnlyQueries,
  fetchGeminiQueryEmbedding,
  fetchOpenAiQueryEmbedding,
  hasAnyContextEmbeddings,
  type SearchExecutionDiagnostics,
} from '../src/index.ts';
import { getCachedPreparedStatement } from '../src/gateway-search-scopes.ts';

function makeDeterministicVec(dims: number, seed: number): Float32Array {
  const out = new Float32Array(dims);
  let x = seed >>> 0;
  for (let i = 0; i < dims; i += 1) {
    x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
    out[i] = (x / 0xffffffff) * 2 - 1;
  }
  return out;
}

function makeConceptVec(dims: number, concepts: ReadonlyArray<readonly [number, number]>): Float32Array {
  const out = new Float32Array(dims);
  for (const [slot, weight] of concepts) {
    const base = (slot * 8) % dims;
    for (let k = 0; k < 8; k += 1) {
      out[(base + k) % dims] = (out[(base + k) % dims] ?? 0) + weight * (k % 2 === 0 ? 1 : 0.7);
    }
  }
  return out;
}

describe('B3+: packed 384d Int8 matrix cache, local OpenAI provider, hybrid RRF recall lift, and <20ms p95', () => {
  const { makeStoreEnv: makeEnv } = useTempDirs('leaf-i3707-b3-store-');
  const servers: http.Server[] = [];

  afterEach(async () => {
    for (const srv of servers.splice(0)) {
      srv.closeAllConnections?.();
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });

  it('packed Int8 matrix scoring matches per-blob Int8 cosine within 1e-6 across canonical, raw, and edge blobs', () => {
    const dims = DEFAULT_EMBEDDING_DIMS;
    const query = prepareInt8Query(makeDeterministicVec(dims, 1001));
    const count = 24;
    const matrix = new Int8Array(count * dims);
    const invNorms = new Float32Array(count);
    const blobs: Uint8Array[] = [];

    for (let i = 0; i < count; i += 1) {
      const vec = i === 0 ? new Float32Array(dims) : makeDeterministicVec(dims, 2000 + i * 17);
      const canonical = quantizeFloat32ToInt8Blob(vec);
      // Mix canonical 388B blobs and raw 384B Int8 slices
      const blob = i % 3 === 0 ? canonical.subarray(4) : canonical;
      blobs.push(blob);
      invNorms[i] = extractNormalizedInt8Into(blob, dims, matrix, i * dims);
    }

    assert.equal(invNorms[0], 0, 'zero vector must produce invNorm = 0');
    assert.equal(
      extractNormalizedInt8Into(new Uint8Array(12), dims, matrix, 0),
      0,
      'malformed blob length must return invNorm = 0',
    );

    for (let i = 0; i < count; i += 1) {
      const expected = cosineSimilarityPreparedInt8(query, blobs[i]!);
      const actual = cosineSimilarityPreparedPackedInt8(query, matrix, i * dims, invNorms[i]!);
      assert.ok(
        Math.abs(actual - expected) < 1e-6,
        `row ${i}: packed cosine (${actual}) must match blob cosine (${expected})`,
      );
    }
  });

  it('demonstrates measurable hybrid RRF recall lift over lexical-only FTS5 and hydrates code_file embeddings under docs scope', async () => {
    const { dbPath, tracesDir } = makeEnv('leaf-i3707-b3-recall-');
    const db = openKernelDb(dbPath);
    const now = 1_786_000_000_000;
    const dims = DEFAULT_EMBEDDING_DIMS;

    // 4 semantic concepts with zero lexical overlap between colloquial queries and stored docs
    const docs: Array<{
      id: string;
      num: number;
      title: string;
      body: string;
      concept: number;
      query: string;
    }> = [
      {
        id: 'I901',
        num: 901,
        title: 'Credential rotation circuit breaker and backoff policy',
        body: 'Isolates upstream HTTP 429 rate-limit buckets per provider family',
        concept: 1,
        query: '防封号池限流熔断策略',
      },
      {
        id: 'I902',
        num: 902,
        title: 'FrozenHead byte-zero prefix cache immutability invariant',
        body: 'Append dynamic context only at user turn tail to preserve KV reuse',
        concept: 2,
        query: '避免提示词前缀缓存失效的方法',
      },
      {
        id: 'I903',
        num: 903,
        title: 'GroupCommitQueue micro-batch WAL checkpoint serialization',
        body: 'Keeps SQLite write transactions sub-millisecond under high concurrency',
        concept: 3,
        query: '数据库写入锁竞争与批量落盘优化',
      },
      {
        id: 'I904',
        num: 904,
        title: 'Bi-temporal supersession interval filtering for obsolete specs',
        body: 'Excludes invalidated notes while preserving historical as-of replay',
        concept: 4,
        query: '如何过滤过期废止的历史方案',
      },
    ];

    try {
      const insIssue = db.raw.prepare(
        `INSERT INTO issues (id, num, title, body, status, priority, created_at, updated_at, meta)
         VALUES (?, ?, ?, ?, 'todo', 1, ?, ?, '{}')`,
      );
      for (const d of docs) {
        const r = insIssue.run(d.id, d.num, d.title, d.body, now, now);
        indexIssueInTx(db.raw, {
          rowid: Number(r.lastInsertRowid),
          id: d.id,
          title: d.title,
          body: d.body,
        });
        upsertContextEmbeddingInTx(db.raw, {
          docId: `issue:${d.id}`,
          contentHash: computeEmbeddingContentHash(d.id),
          vector: makeConceptVec(dims, [[d.concept, 1.0]]),
          updatedAt: now,
        });
      }

      // Also store a code_file embedding via buildCodeFileEmbeddingDoc
      const codeDoc = buildCodeFileEmbeddingDoc(
        'packages/store/src/deliverables-projection.ts',
        'export function projectActiveDeliverables() { return []; }\n',
      );
      upsertContextEmbeddingInTx(db.raw, {
        docId: codeDoc.docId,
        contentHash: computeEmbeddingContentHash(codeDoc.text),
        vector: makeConceptVec(dims, [[9, 1.0]]),
        updatedAt: now - 10_000,
      });
    } finally {
      db.close();
    }

    const roCtx = new ReadOnlyStoreContext({ dbPath, tracesDir });
    try {
      const queries = new SearchReadOnlyQueries(roCtx);

      let lexicalHits = 0;
      let hybridHits = 0;
      for (const d of docs) {
        const lexRes = await queries.searchAsync(d.query, 5, 'issues', { env: {} });
        if (lexRes.hits.some((h) => h.id === d.id)) lexicalHits += 1;

        const hybRes = await queries.searchAsync(d.query, 5, 'issues', {
          dense: { enabled: true, queryVector: makeConceptVec(dims, [[d.concept, 1.0]]) },
          env: {},
        });
        if (hybRes.hits[0]?.id === d.id) hybridHits += 1;
      }

      assert.equal(lexicalHits, 0, 'lexical-only FTS5 has 0 recall on zero-overlap colloquial queries');
      assert.equal(hybridHits, docs.length, 'hybrid B3+ RRF must lift Top-1 recall to 4/4 (100%)');

      // code_file embedding recalled under `docs` scope, excluded from `issues` scope, respects `asOfTs`
      const codeRes = await queries.searchAsync('deliverable projection', 5, 'docs', {
        dense: { enabled: true, queryVector: makeConceptVec(dims, [[9, 1.0]]) },
        paths: [tracesDir],
        env: {},
      });
      assert.ok(
        codeRes.hits.some(
          (h) => h.kind === 'docs' && h.file_path === 'packages/store/src/deliverables-projection.ts',
        ),
        'code_file embedding must hydrate cleanly under docs scope',
      );

      const issuesOnly = await queries.searchAsync('deliverable projection', 5, 'issues', {
        dense: { enabled: true, queryVector: makeConceptVec(dims, [[9, 1.0]]) },
        env: {},
      });
      assert.equal(
        issuesOnly.hits.filter((h) => h.kind === 'docs').length,
        0,
        'code_file embeddings must not leak into non-docs scopes',
      );

      const asOfBefore = await queries.searchAsync('deliverable projection', 5, 'docs', {
        asOfTs: now - 20_000,
        dense: { enabled: true, queryVector: makeConceptVec(dims, [[9, 1.0]]) },
        paths: [tracesDir],
        env: {},
      });
      assert.equal(
        asOfBefore.hits.filter((h) => h.file_path === 'packages/store/src/deliverables-projection.ts').length,
        0,
        'code_file embedding must honor --as-of timestamp filter',
      );
    } finally {
      roCtx.close();
    }
  });

  it('invalidates packed Int8 matrix cache deterministically across external commits (PRAGMA data_version) and same-connection writes', async () => {
    const { dbPath, tracesDir } = makeEnv('leaf-i3707-b3-cache-inv-');
    const dims = DEFAULT_EMBEDDING_DIMS;
    const now = 1_786_000_000_000;

    const writer = openKernelDb(dbPath);
    const roCtx = new ReadOnlyStoreContext({ dbPath, tracesDir });
    try {
      const insIssue = writer.raw.prepare(
        `INSERT INTO issues (id, num, title, body, status, priority, created_at, updated_at, meta)
         VALUES (?, ?, ?, ?, 'todo', 1, ?, ?, '{}')`,
      );
      const r1 = insIssue.run('I10', 10, 'Initial anchor issue', 'alpha', now, now);
      indexIssueInTx(writer.raw, { rowid: Number(r1.lastInsertRowid), id: 'I10', title: 'Initial anchor issue', body: 'alpha' });
      upsertContextEmbeddingInTx(writer.raw, {
        docId: 'issue:I10',
        contentHash: computeEmbeddingContentHash('I10'),
        vector: makeConceptVec(dims, [[1, 1.0]]),
        updatedAt: now,
      });

      const queries = new SearchReadOnlyQueries(roCtx);
      // Warm cache on RO connection
      const hit1 = await queries.searchAsync('semantic probe', 5, 'issues', {
        dense: { enabled: true, queryVector: makeConceptVec(dims, [[2, 1.0]]) },
        env: {},
      });
      assert.equal(hit1.hits.length, 0, 'concept 2 not yet indexed');

      // External writer commits a new issue + embedding -> PRAGMA data_version must invalidate RO packed cache
      const r2 = insIssue.run('I20', 20, 'Newly committed issue', 'beta', now + 1000, now + 1000);
      indexIssueInTx(writer.raw, { rowid: Number(r2.lastInsertRowid), id: 'I20', title: 'Newly committed issue', body: 'beta' });
      upsertContextEmbeddingInTx(writer.raw, {
        docId: 'issue:I20',
        contentHash: computeEmbeddingContentHash('I20'),
        vector: makeConceptVec(dims, [[2, 1.0]]),
        updatedAt: now + 1000,
      });

      const hit2 = await queries.searchAsync('semantic probe', 5, 'issues', {
        dense: { enabled: true, queryVector: makeConceptVec(dims, [[2, 1.0]]) },
        env: {},
      });
      assert.equal(hit2.hits[0]?.id, 'I20', 'RO packed cache must immediately observe external writer commit');

      // External writer deletes I20 (trigger cleans context_embeddings) -> cache must drop it
      writer.raw.prepare(`DELETE FROM issues WHERE id = 'I20'`).run();
      const hit3 = await queries.searchAsync('semantic probe', 5, 'issues', {
        dense: { enabled: true, queryVector: makeConceptVec(dims, [[2, 1.0]]) },
        env: {},
      });
      assert.equal(hit3.hits.length, 0, 'RO packed cache must immediately observe external delete');

      // Same-connection write invalidation via total_changes()
      const rwCtx = new ReadOnlyStoreContext({ db: writer.raw, dbPath, tracesDir });
      const rwQueries = new SearchReadOnlyQueries(rwCtx);
      const rwBefore = await rwQueries.searchAsync('semantic probe', 5, 'issues', {
        dense: { enabled: true, queryVector: makeConceptVec(dims, [[3, 1.0]]) },
        env: {},
      });
      assert.equal(rwBefore.hits.length, 0);

      const r3 = insIssue.run('I30', 30, 'Same connection issue', 'gamma', now + 2000, now + 2000);
      indexIssueInTx(writer.raw, { rowid: Number(r3.lastInsertRowid), id: 'I30', title: 'Same connection issue', body: 'gamma' });
      upsertContextEmbeddingInTx(writer.raw, {
        docId: 'issue:I30',
        contentHash: computeEmbeddingContentHash('I30'),
        vector: makeConceptVec(dims, [[3, 1.0]]),
        updatedAt: now + 2000,
      });

      const rwAfter = await rwQueries.searchAsync('semantic probe', 5, 'issues', {
        dense: { enabled: true, queryVector: makeConceptVec(dims, [[3, 1.0]]) },
        env: {},
      });
      assert.equal(rwAfter.hits[0]?.id, 'I30', 'same-connection total_changes() must invalidate packed cache');
    } finally {
      roCtx.close();
      writer.close();
    }
  });

  it('supports keyless loopback OpenAI-compatible local server, fails closed on remote without LEAF_EMBEDDING_API_KEY, and falls back gracefully on outage or legacy schema', async () => {
    const { dbPath, tracesDir } = makeEnv('leaf-i3707-b3-openai-');
    const dims = DEFAULT_EMBEDDING_DIMS;
    const now = 1_786_000_000_000;

    let failMode: 'ok' | 'http500' | 'hang' = 'ok';
    let lastAuthHeader: string | undefined;
    let requestCount = 0;

    const srv = http.createServer((req, res) => {
      requestCount += 1;
      lastAuthHeader = req.headers.authorization;
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c as Buffer));
      req.on('end', () => {
        if (failMode === 'http500') {
          res.writeHead(500, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'simulated local runtime crash' }));
          return;
        }
        if (failMode === 'hang') {
          // Intentionally do not respond so 400ms abort fires
          return;
        }
        const vec = Array.from(makeConceptVec(dims, [[5, 1.0]]));
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ data: [{ index: 0, embedding: vec }] }));
      });
    });
    servers.push(srv);
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const addr = srv.address();
    assert.ok(addr && typeof addr === 'object');
    const loopbackBase = `http://127.0.0.1:${addr.port}/v1`;

    const db = openKernelDb(dbPath);
    try {
      const rLex = db.raw
        .prepare(
          `INSERT INTO issues (id, num, title, body, status, priority, created_at, updated_at, meta)
           VALUES ('I701', 701, 'FallbackLexicalAnchor', 'contains FallbackLexicalAnchor verbatim', 'todo', 1, ?, ?, '{}')`,
        )
        .run(now, now);
      indexIssueInTx(db.raw, {
        rowid: Number(rLex.lastInsertRowid),
        id: 'I701',
        title: 'FallbackLexicalAnchor',
        body: 'contains FallbackLexicalAnchor verbatim',
      });

      const rNote = db.raw
        .prepare(
          `INSERT INTO messages_meta (id, actor_id, role, kind, summary, created_at, meta)
           VALUES ('note701', 'agent1', 'assistant', 'note', 'Local vector runtime architecture note', ?, ?)`,
        )
        .run(now, JSON.stringify({ content: 'Local vector runtime architecture note' }));
      indexMessageMetaInTx(db.raw, {
        rowid: Number(rNote.lastInsertRowid),
        id: 'note701',
        actorId: 'agent1',
        role: 'assistant',
        kind: 'note',
        summary: 'Local vector runtime architecture note',
        meta: { content: 'Local vector runtime architecture note' },
      });
      upsertContextEmbeddingInTx(db.raw, {
        docId: 'note:note701',
        model: 'local-bge-small',
        dims,
        contentHash: computeEmbeddingContentHash('note701'),
        vector: makeConceptVec(dims, [[5, 1.0]]),
        updatedAt: now,
      });
    } finally {
      db.close();
    }

    const roCtx = new ReadOnlyStoreContext({ dbPath, tracesDir });
    try {
      const queries = new SearchReadOnlyQueries(roCtx);

      // 1. Keyless loopback OpenAI-compatible runtime succeeds end-to-end
      let diagOk: SearchExecutionDiagnostics | undefined;
      const okRes = await queries.searchAsync(
        'FallbackLexicalAnchor',
        5,
        'issues,messages',
        {
          env: {
            LEAF_SEARCH_DENSE_ENABLED: '1',
            LEAF_EMBEDDING_PROVIDER: 'openai',
            LEAF_EMBEDDING_MODEL: 'local-bge-small',
            LEAF_EMBEDDING_API_BASE: loopbackBase,
          },
        },
        (d) => {
          diagOk = d;
        },
      );
      assert.equal(diagOk?.usedDense, true);
      assert.equal(diagOk?.fallbackReason, null);
      assert.equal(lastAuthHeader, undefined, 'keyless loopback must not send Authorization header');
      assert.ok(okRes.hits.some((h) => h.id === 'I701'), 'lexical hit preserved');
      assert.ok(okRes.hits.some((h) => h.id === 'note701'), 'local OpenAI-compatible dense hit recalled');

      // 2. Non-loopback OpenAI endpoint without LEAF_EMBEDDING_API_KEY fails closed (never reuses OPENAI_API_KEY)
      const countBeforeRemote = requestCount;
      let diagRemote: SearchExecutionDiagnostics | undefined;
      const remoteRes = await queries.searchAsync(
        'FallbackLexicalAnchor',
        5,
        'issues,messages',
        {
          env: {
            LEAF_SEARCH_DENSE_ENABLED: '1',
            LEAF_EMBEDDING_PROVIDER: 'openai',
            LEAF_EMBEDDING_MODEL: 'local-bge-small',
            LEAF_EMBEDDING_API_BASE: 'https://remote.example.invalid/v1',
            OPENAI_API_KEY: 'sk-should-never-be-reused',
          },
        },
        (d) => {
          diagRemote = d;
        },
      );
      assert.equal(requestCount, countBeforeRemote, 'must make 0 requests to unauthenticated remote endpoint');
      assert.equal(diagRemote?.usedDense, false);
      assert.equal(diagRemote?.fallbackReason, 'dense_no_api_key');
      assert.equal(remoteRes.hits[0]?.id, 'I701', 'deterministic FTS5 fallback preserved');

      // 3. HTTP 500 from local runtime degrades silently to FTS5
      failMode = 'http500';
      let diag500: SearchExecutionDiagnostics | undefined;
      const errRes = await queries.searchAsync(
        'FallbackLexicalAnchor',
        5,
        'issues,messages',
        {
          env: {
            LEAF_SEARCH_DENSE_ENABLED: '1',
            LEAF_EMBEDDING_PROVIDER: 'openai',
            LEAF_EMBEDDING_MODEL: 'local-bge-small',
            LEAF_EMBEDDING_API_BASE: loopbackBase,
          },
        },
        (d) => {
          diag500 = d;
        },
      );
      assert.equal(diag500?.usedDense, false);
      assert.equal(diag500?.fallbackReason, 'dense_embed_error');
      assert.equal(errRes.hits[0]?.id, 'I701');

      // 4. Hanging local runtime hits strict <= 400ms abort fallback
      failMode = 'hang';
      const t0 = performance.now();
      let diagHang: SearchExecutionDiagnostics | undefined;
      const hangRes = await queries.searchAsync(
        'FallbackLexicalAnchor',
        5,
        'issues,messages',
        {
          dense: {
            enabled: true,
            provider: 'openai',
            model: 'local-bge-small',
            apiBaseUrl: loopbackBase,
            timeoutMs: 120,
          },
          env: {},
        },
        (d) => {
          diagHang = d;
        },
      );
      const elapsedMs = performance.now() - t0;
      assert.equal(diagHang?.usedDense, false);
      assert.equal(diagHang?.fallbackReason, 'dense_timeout_120ms');
      assert.equal(hangRes.hits[0]?.id, 'I701');
      assert.ok(elapsedMs < 350, `hard timeout must abort hanging HTTP server promptly (took ${elapsedMs.toFixed(1)}ms)`);
    } finally {
      roCtx.close();
    }

    // 5. Legacy DB missing `context_embeddings` table falls back cleanly with zero errors
    const legacyWriter = openKernelDb(dbPath);
    try {
      legacyWriter.raw.exec(`DROP TABLE context_embeddings;`);
    } finally {
      legacyWriter.close();
    }
    const legacyRo = new ReadOnlyStoreContext({ dbPath, tracesDir });
    try {
      const legacyQueries = new SearchReadOnlyQueries(legacyRo);
      const legacyRes = await legacyQueries.searchAsync('FallbackLexicalAnchor', 5, 'issues', {
        dense: { enabled: true, queryVector: makeConceptVec(dims, [[5, 1.0]]) },
        env: {},
      });
      assert.equal(legacyRes.hits[0]?.id, 'I701', 'missing context_embeddings table must degrade cleanly to FTS5');
    } finally {
      legacyRo.close();
    }
  });

  it('maintains <20ms p95 hybrid query latency on a realistic 5,000-document 384d Int8 corpus', async () => {
    const { dbPath, tracesDir } = makeEnv('leaf-i3707-b3-perf-');
    const db = openKernelDb(dbPath);
    const dims = DEFAULT_EMBEDDING_DIMS;
    const now = 1_786_000_000_000;
    const corpusSize = 5_000;

    try {
      db.inTransaction(() => {
        const ins = db.raw.prepare(
          `INSERT INTO issues (id, num, title, body, status, priority, created_at, updated_at, meta)
           VALUES (?, ?, ?, ?, 'todo', 2, ?, ?, '{}')`,
        );
        for (let i = 1; i <= corpusSize; i += 1) {
          const id = `I${i}`;
          const title = `Issue ${i} subsystem_${i % 40}`;
          const body = `Operational trace for issue ${i} domain_${i % 19}`;
          const r = ins.run(id, i, title, body, now - i * 1000, now - i * 1000);
          indexIssueInTx(db.raw, { rowid: Number(r.lastInsertRowid), id, title, body });
          upsertContextEmbeddingInTx(db.raw, {
            docId: `issue:${id}`,
            contentHash: computeEmbeddingContentHash(id),
            vector: makeDeterministicVec(dims, i * 31 + 7),
            updatedAt: now,
          });
        }
      });
    } finally {
      db.close();
    }

    const roCtx = new ReadOnlyStoreContext({ dbPath, tracesDir });
    try {
      const queries = new SearchReadOnlyQueries(roCtx);
      const qVec = makeDeterministicVec(dims, 42 * 31 + 7);

      // Warm packed Int8 matrix cache
      const warmRes = await queries.searchAsync('subsystem_2', 20, 'issues,inbox,memories,deliverables,messages', {
        dense: { enabled: true, queryVector: qVec },
        env: {},
      });
      assert.equal(warmRes.hits[0]?.id, 'I42', 'exact vector match I42 must rank #1');

      const samples: number[] = [];
      const cpuSamples: number[] = [];
      for (let i = 0; i < 40; i += 1) {
        const t0 = performance.now();
        const c0 = process.cpuUsage();
        const res = await queries.searchAsync('subsystem_2', 20, 'issues,inbox,memories,deliverables,messages', {
          dense: { enabled: true, queryVector: qVec },
          env: {},
        });
        const cpu = process.cpuUsage(c0);
        samples.push(performance.now() - t0);
        cpuSamples.push((cpu.user + cpu.system) / 1000);
        assert.equal(res.hits[0]?.id, 'I42');
      }
      samples.sort((a, b) => a - b);
      cpuSamples.sort((a, b) => a - b);
      const p95 = samples[Math.floor(samples.length * 0.95)]!;
      const cpuP95 = cpuSamples[Math.floor(cpuSamples.length * 0.95)]!;
      assert.ok(
        cpuP95 < 20,
        `expected 5,000-doc 384d Int8 hybrid query p95 < 20ms, measured cpu=${cpuP95.toFixed(2)}ms wall=${p95.toFixed(2)}ms`,
      );
    } finally {
      roCtx.close();
    }
  });

  it('R1 Finding #1: direct fetch*QueryEmbedding exports fail closed without key on remote hosts, enforce http(s), and reject 307 redirects', async () => {
    const dims = DEFAULT_EMBEDDING_DIMS;
    let fetchCalls = 0;
    const countingFetch: typeof fetch = async () => {
      fetchCalls += 1;
      return new Response(JSON.stringify({ data: [{ index: 0, embedding: new Array(dims).fill(0.1) }] }), { status: 200 });
    };

    const signal = new AbortController().signal;
    // Keyless or whitespace-only key to non-loopback must throw BEFORE fetch
    await assert.rejects(
      () =>
        fetchOpenAiQueryEmbedding('hello', {
          model: 'm',
          dims,
          apiBaseUrl: 'https://remote.attacker.invalid/v1',
          signal,
          fetchImpl: countingFetch,
        }),
      /require apiKey/,
    );
    await assert.rejects(
      () =>
        fetchOpenAiQueryEmbedding('hello', {
          apiKey: '   ',
          model: 'm',
          dims,
          apiBaseUrl: 'https://remote.attacker.invalid/v1',
          signal,
          fetchImpl: countingFetch,
        }),
      /require apiKey/,
    );
    // Non-HTTP(S) schemes rejected before fetch
    await assert.rejects(
      () =>
        fetchOpenAiQueryEmbedding('hello', {
          apiKey: 'k',
          model: 'm',
          dims,
          apiBaseUrl: 'file:///etc/passwd',
          signal,
          fetchImpl: countingFetch,
        }),
      /http: or https:/,
    );
    await assert.rejects(
      () =>
        fetchGeminiQueryEmbedding('hello', {
          apiKey: 'k',
          model: 'm',
          dims,
          apiBaseUrl: 'ftp://127.0.0.1/v1',
          signal,
          fetchImpl: countingFetch,
        }),
      /http: or https:/,
    );
    await assert.rejects(
      () =>
        fetchGeminiQueryEmbedding('hello', {
          apiKey: '   ',
          model: 'm',
          dims,
          apiBaseUrl: 'https://example.invalid/v1',
          signal,
          fetchImpl: countingFetch,
        }),
      /non-empty apiKey/,
    );
    assert.equal(fetchCalls, 0, 'fail-closed checks must reject before issuing any fetch call');

    // Live 307 redirect server must NOT be followed by either query client
    let targetHits = 0;
    const targetSrv = http.createServer((_req, res) => {
      targetHits += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [{ index: 0, embedding: new Array(dims).fill(0.1) }] }));
    });
    servers.push(targetSrv);
    await new Promise<void>((resolve) => targetSrv.listen(0, '127.0.0.1', resolve));
    const targetPort = (targetSrv.address() as { port: number }).port;

    const redirectSrv = http.createServer((_req, res) => {
      res.writeHead(307, { location: `http://127.0.0.1:${targetPort}/v1/embeddings` });
      res.end();
    });
    servers.push(redirectSrv);
    await new Promise<void>((resolve) => redirectSrv.listen(0, '127.0.0.1', resolve));
    const redirectPort = (redirectSrv.address() as { port: number }).port;
    const redirectBase = `http://127.0.0.1:${redirectPort}/v1`;

    await assert.rejects(
      () =>
        fetchOpenAiQueryEmbedding('hello', {
          model: 'm',
          dims,
          apiBaseUrl: redirectBase,
          signal,
        }),
      /redirect/,
    );
    await assert.rejects(
      () =>
        fetchGeminiQueryEmbedding('hello', {
          apiKey: 'secret-key',
          model: 'm',
          dims,
          apiBaseUrl: redirectBase,
          signal,
        }),
      /redirect/,
    );
    assert.equal(targetHits, 0, 'redirect: manual must prevent following 307 redirects to target host');
  });

  it('R1 Finding #2: survives external DROP TABLE on reused RO handle and invalidates same-connection RW cache via PRAGMA schema_version', async () => {
    const { dbPath, tracesDir } = makeEnv('leaf-i3707-b3-r1-ddl-');
    const dims = DEFAULT_EMBEDDING_DIMS;
    const now = 1_786_000_000_000;
    const writer = openKernelDb(dbPath);
    const roCtx = new ReadOnlyStoreContext({ dbPath, tracesDir });

    try {
      const r = writer.raw
        .prepare(
          `INSERT INTO issues (id, num, title, body, status, priority, created_at, updated_at, meta)
           VALUES ('I801', 801, 'SchemaDropAnchor', 'SchemaDropAnchor lexical text', 'todo', 1, ?, ?, '{}')`,
        )
        .run(now, now);
      indexIssueInTx(writer.raw, {
        rowid: Number(r.lastInsertRowid),
        id: 'I801',
        title: 'SchemaDropAnchor',
        body: 'SchemaDropAnchor lexical text',
      });
      upsertContextEmbeddingInTx(writer.raw, {
        docId: 'code_file:src/a.ts',
        contentHash: computeEmbeddingContentHash('src/a.ts'),
        vector: makeConceptVec(dims, [[1, 1.0]]),
        updatedAt: now,
      });

      // Warm BOTH long-lived RO handle and same-connection RW handle (caching stmt + packed matrix)
      const roQueries = new SearchReadOnlyQueries(roCtx);
      const rwCtx = new ReadOnlyStoreContext({ db: writer.raw, dbPath, tracesDir });
      const rwQueries = new SearchReadOnlyQueries(rwCtx);

      assert.equal(hasAnyContextEmbeddings(roCtx.db), true);
      const roWarm = await roQueries.searchAsync('probe', 5, 'docs', {
        dense: { enabled: true, queryVector: makeConceptVec(dims, [[1, 1.0]]) },
        paths: [tracesDir],
        env: {},
      });
      assert.equal(roWarm.hits[0]?.file_path, 'src/a.ts');

      const rwWarm = await rwQueries.searchAsync('probe', 5, 'docs', {
        dense: { enabled: true, queryVector: makeConceptVec(dims, [[1, 1.0]]) },
        paths: [tracesDir],
        env: {},
      });
      assert.equal(rwWarm.hits[0]?.file_path, 'src/a.ts');

      // DROP TABLE context_embeddings while BOTH handles remain open!
      writer.raw.exec(`DROP TABLE context_embeddings;`);

      // 1. Reused long-lived RO handle must NOT throw ERR_SQLITE_ERROR and must fall back cleanly to FTS5
      assert.equal(hasAnyContextEmbeddings(roCtx.db), false);
      const roAfterDrop = await roQueries.searchAsync('SchemaDropAnchor', 5, 'issues,docs', {
        dense: { enabled: true, queryVector: makeConceptVec(dims, [[1, 1.0]]) },
        paths: [tracesDir],
        env: {},
      });
      assert.equal(roAfterDrop.hits[0]?.id, 'I801');
      assert.equal(roAfterDrop.hits.filter((h) => h.file_path === 'src/a.ts').length, 0);

      // 2. Same-connection RW handle must observe PRAGMA schema_version change and NOT serve stale cached vectors
      assert.equal(hasAnyContextEmbeddings(writer.raw), false);
      const rwAfterDrop = await rwQueries.searchAsync('probe', 5, 'docs', {
        dense: { enabled: true, queryVector: makeConceptVec(dims, [[1, 1.0]]) },
        paths: [tracesDir],
        env: {},
      });
      assert.equal(rwAfterDrop.hits.length, 0, 'same-connection DROP TABLE must invalidate packed cache immediately');
    } finally {
      roCtx.close();
      writer.close();
    }
  });

  it('R1 Finding #4: enforces consistent Top-K tie-breaking across caps and guards NaN/OOB vector inputs', async () => {
    const dims = DEFAULT_EMBEDDING_DIMS;
    // 1. Packed cosine OOB & NaN/Infinity/negative invNorm guards
    const q = prepareInt8Query(new Float32Array([1, 0, 0, 0]));
    const smallMat = new Int8Array([127, 0, 0, 0]);
    assert.equal(cosineSimilarityPreparedPackedInt8(q, smallMat, 2, 1), 0, 'OOB rowOffset must return 0');
    assert.equal(cosineSimilarityPreparedPackedInt8(q, smallMat, -1, 1), 0, 'negative rowOffset must return 0');
    assert.equal(cosineSimilarityPreparedPackedInt8(q, smallMat, 0, Number.NaN), 0, 'NaN invNorm must return 0');
    assert.equal(cosineSimilarityPreparedPackedInt8(q, smallMat, 0, Number.POSITIVE_INFINITY), 0, 'Inf invNorm must return 0');
    assert.equal(cosineSimilarityPreparedPackedInt8(q, smallMat, 0, -1), 0, 'negative invNorm must return 0');

    // 2. Unified tie-breaker (B00..B63 + a00 with identical vectors): limit=20 (topCap=64) must match prefix of limit=100 (topCap=200)
    const { dbPath, tracesDir } = makeEnv('leaf-i3707-b3-r1-ties-');
    const now = 1_786_000_000_000;
    const tiedVec = makeConceptVec(dims, [[4, 1.0]]);
    const db = openKernelDb(dbPath);
    try {
      db.inTransaction(() => {
        const ins = db.raw.prepare(
          `INSERT INTO issues (id, num, title, body, status, priority, created_at, updated_at, meta)
           VALUES (?, ?, ?, ?, 'todo', 1, ?, ?, '{}')`,
        );
        const ids = ['a00', ...Array.from({ length: 64 }, (_, i) => `B${String(i).padStart(2, '0')}`)];
        for (let i = 0; i < ids.length; i += 1) {
          const id = ids[i]!;
          const r = ins.run(id, i + 1, `Tied issue ${id}`, 'TieAnchorToken', now, now);
          indexIssueInTx(db.raw, { rowid: Number(r.lastInsertRowid), id, title: `Tied issue ${id}`, body: 'TieAnchorToken' });
          upsertContextEmbeddingInTx(db.raw, {
            docId: `issue:${id}`,
            contentHash: computeEmbeddingContentHash(id),
            vector: tiedVec,
            updatedAt: now,
          });
        }
      });
    } finally {
      db.close();
    }

    const roCtx = new ReadOnlyStoreContext({ dbPath, tracesDir });
    try {
      const queries = new SearchReadOnlyQueries(roCtx);
      const smallCapRes = await queries.searchAsync('no_lex_match_xyz', 20, 'issues', {
        dense: { enabled: true, queryVector: tiedVec },
        env: {},
      });
      const largeCapRes = await queries.searchAsync('no_lex_match_xyz', 100, 'issues', {
        dense: { enabled: true, queryVector: tiedVec },
        env: {},
      });
      assert.deepEqual(
        smallCapRes.hits.map((h) => h.id),
        largeCapRes.hits.slice(0, 20).map((h) => h.id),
        'min-heap Top-K tie-breaking must be strictly identical to full sorted order',
      );

      // 3. Non-finite queryVector & embedQuery return values degrade cleanly to FTS5 without throwing
      const badVec = new Float32Array(dims);
      badVec[0] = Number.NaN;
      let diagBadDirect: SearchExecutionDiagnostics | undefined;
      const badDirectRes = await queries.searchAsync(
        'TieAnchorToken',
        5,
        'issues',
        {
          dense: { enabled: true, queryVector: badVec },
          env: {},
        },
        (d) => {
          diagBadDirect = d;
        },
      );
      assert.equal(diagBadDirect?.usedDense, false);
      assert.equal(diagBadDirect?.fallbackReason, 'dense_invalid_query_vector');
      assert.ok(badDirectRes.hits.length > 0, 'FTS5 fallback must still return lexical hits');

      const infVec = new Float32Array(dims);
      infVec[3] = Number.POSITIVE_INFINITY;
      let diagBadEmbed: SearchExecutionDiagnostics | undefined;
      const badEmbedRes = await queries.searchAsync(
        'TieAnchorToken',
        5,
        'issues',
        {
          dense: { enabled: true, embedQuery: async () => infVec },
          env: {},
        },
        (d) => {
          diagBadEmbed = d;
        },
      );
      assert.equal(diagBadEmbed?.usedDense, false);
      assert.equal(diagBadEmbed?.fallbackReason, 'dense_invalid_query_vector');
      assert.ok(badEmbedRes.hits.length > 0, 'FTS5 fallback must still return lexical hits');
    } finally {
      roCtx.close();
    }
  });

  it('R2 Finding: long-lived RO/RW handles opened before CREATE TABLE context_embeddings transition seamlessly from lexical fallback to dense retrieval without reopen', async () => {
    const { dbPath, tracesDir } = makeEnv('leaf-i3707-b3-r2-premig-');
    const dims = DEFAULT_EMBEDDING_DIMS;
    const now = 1_786_000_000_000;
    const conceptVec = makeConceptVec(dims, [[7, 1.0]]);

    // 1. Seed DB and DROP context_embeddings BEFORE opening long-lived RO/RW handles
    const writer = openKernelDb(dbPath);
    try {
      const ins = writer.raw.prepare(
        `INSERT INTO issues (id, num, title, body, status, priority, created_at, updated_at, meta)
         VALUES (?, ?, ?, ?, 'todo', 1, ?, ?, '{}')`,
      );
      const rLex = ins.run(
        'I950',
        950,
        'PreMigrationLexicalAnchor',
        'Contains PreMigrationLexicalAnchor for baseline FTS5 fallback',
        now,
        now,
      );
      indexIssueInTx(writer.raw, {
        rowid: Number(rLex.lastInsertRowid),
        id: 'I950',
        title: 'PreMigrationLexicalAnchor',
        body: 'Contains PreMigrationLexicalAnchor for baseline FTS5 fallback',
      });

      const rSem = ins.run(
        'I951',
        951,
        'Credential rotation circuit breaker and backoff policy',
        'Isolates upstream HTTP 429 rate-limit buckets per provider family',
        now + 1000,
        now + 1000,
      );
      indexIssueInTx(writer.raw, {
        rowid: Number(rSem.lastInsertRowid),
        id: 'I951',
        title: 'Credential rotation circuit breaker and backoff policy',
        body: 'Isolates upstream HTTP 429 rate-limit buckets per provider family',
      });

      writer.raw.exec(`DROP TABLE context_embeddings;`);
    } catch (err) {
      writer.close();
      throw err;
    }

    // 2. Open BOTH a long-lived RO handle and a long-lived RW handle before migration
    const roCtx = new ReadOnlyStoreContext({ dbPath, tracesDir });
    const rwCtx = new ReadOnlyStoreContext({ db: writer.raw, dbPath, tracesDir });
    try {
      const roQueries = new SearchReadOnlyQueries(roCtx);
      const rwQueries = new SearchReadOnlyQueries(rwCtx);
      const probeSql = `SELECT 1 AS ok FROM context_embeddings WHERE model = ? AND dims = ? LIMIT 1`;

      // Pre-migration: missing table returns null, never poisons cache, and falls back to FTS5
      assert.equal(getCachedPreparedStatement(roCtx.db, probeSql), null);
      assert.equal(getCachedPreparedStatement(writer.raw, probeSql), null);
      assert.equal(hasAnyContextEmbeddings(roCtx.db), false);
      assert.equal(hasAnyContextEmbeddings(writer.raw), false);

      let roPreLexDiag: SearchExecutionDiagnostics | undefined;
      const roPreLex = await roQueries.searchAsync(
        'PreMigrationLexicalAnchor',
        5,
        'issues',
        { dense: { enabled: true, queryVector: conceptVec }, env: {} },
        (d) => {
          roPreLexDiag = d;
        },
      );
      assert.equal(roPreLexDiag?.usedDense, false);
      assert.equal(roPreLexDiag?.fallbackReason, null);
      assert.equal(roPreLex.hits[0]?.id, 'I950', 'RO pre-migration search must return lexical fallback hit');

      let roPreSemDiag: SearchExecutionDiagnostics | undefined;
      const roPreSem = await roQueries.searchAsync(
        '防封号池限流熔断策略',
        5,
        'issues',
        { dense: { enabled: true, queryVector: conceptVec }, env: {} },
        (d) => {
          roPreSemDiag = d;
        },
      );
      assert.equal(roPreSemDiag?.usedDense, false);
      assert.equal(roPreSem.hits.length, 0, 'RO pre-migration colloquial query has 0 lexical hits');

      let rwPreSemDiag: SearchExecutionDiagnostics | undefined;
      const rwPreSem = await rwQueries.searchAsync(
        '防封号池限流熔断策略',
        5,
        'issues',
        { dense: { enabled: true, queryVector: conceptVec }, env: {} },
        (d) => {
          rwPreSemDiag = d;
        },
      );
      assert.equal(rwPreSemDiag?.usedDense, false);
      assert.equal(rwPreSem.hits.length, 0, 'RW pre-migration colloquial query has 0 lexical hits');

      // 3. Create context_embeddings and populate it WHILE both handles remain open (no reopen!)
      writer.raw.exec(`
        CREATE TABLE IF NOT EXISTS context_embeddings (
          doc_id TEXT PRIMARY KEY,
          model TEXT NOT NULL,
          dims INTEGER NOT NULL,
          content_hash TEXT NOT NULL,
          vec_int8_blob BLOB NOT NULL,
          updated_at INTEGER NOT NULL
        ) STRICT;
        CREATE INDEX IF NOT EXISTS idx_context_embeddings_model_updated
          ON context_embeddings(model, dims, updated_at DESC);
      `);
      upsertContextEmbeddingInTx(writer.raw, {
        docId: 'issue:I951',
        contentHash: computeEmbeddingContentHash('I951'),
        vector: conceptVec,
        updatedAt: now + 2000,
      });

      // 4. Both long-lived handles must immediately observe the new table & retrieve via Int8 dense vectors
      assert.notEqual(
        getCachedPreparedStatement(roCtx.db, probeSql),
        null,
        'RO handle must prepare context_embeddings statement after migration without reopen',
      );
      assert.notEqual(
        getCachedPreparedStatement(writer.raw, probeSql),
        null,
        'RW handle must prepare context_embeddings statement after migration without reopen',
      );
      assert.equal(hasAnyContextEmbeddings(roCtx.db), true);
      assert.equal(hasAnyContextEmbeddings(writer.raw), true);

      let roPostDiag: SearchExecutionDiagnostics | undefined;
      const roPost = await roQueries.searchAsync(
        '防封号池限流熔断策略',
        5,
        'issues',
        { dense: { enabled: true, queryVector: conceptVec }, env: {} },
        (d) => {
          roPostDiag = d;
        },
      );
      assert.equal(roPostDiag?.usedDense, true);
      assert.equal(roPostDiag?.fallbackReason, null);
      assert.equal(roPost.hits[0]?.id, 'I951', 'RO handle must seamlessly transition to dense retrieval');

      let rwPostDiag: SearchExecutionDiagnostics | undefined;
      const rwPost = await rwQueries.searchAsync(
        '防封号池限流熔断策略',
        5,
        'issues',
        { dense: { enabled: true, queryVector: conceptVec }, env: {} },
        (d) => {
          rwPostDiag = d;
        },
      );
      assert.equal(rwPostDiag?.usedDense, true);
      assert.equal(rwPostDiag?.fallbackReason, null);
      assert.equal(rwPost.hits[0]?.id, 'I951', 'RW handle must seamlessly transition to dense retrieval');

      // 5. Dropping the table again invalidates cached prepared statements via PRAGMA schema_version
      writer.raw.exec(`DROP TABLE context_embeddings;`);
      assert.equal(
        getCachedPreparedStatement(roCtx.db, probeSql),
        null,
        'RO handle must invalidate cached statement on PRAGMA schema_version change after DROP TABLE',
      );
      assert.equal(
        getCachedPreparedStatement(writer.raw, probeSql),
        null,
        'RW handle must invalidate cached statement on PRAGMA schema_version change after DROP TABLE',
      );
      assert.equal(hasAnyContextEmbeddings(roCtx.db), false);
      const roAfterRedrop = await roQueries.searchAsync(
        'PreMigrationLexicalAnchor',
        5,
        'issues',
        { dense: { enabled: true, queryVector: conceptVec }, env: {} },
      );
      assert.equal(roAfterRedrop.hits[0]?.id, 'I950', 'RO handle must cleanly degrade back to FTS5 after DROP TABLE');
    } finally {
      roCtx.close();
      writer.close();
    }
  });

  it('R1 Follow-up [P1-1]: first getCachedPreparedStatement on pre-warmed RO handle detects external DROP TABLE without caching a broken statement', () => {
    const { dbPath } = makeEnv('leaf-i3707-p1-1-first-call-drop-');
    const rw = new DatabaseSync(dbPath);
    let ro: DatabaseSync | null = null;
    try {
      rw.exec(`
        PRAGMA journal_mode = WAL;
        CREATE TABLE t1 (id INTEGER PRIMARY KEY);
        CREATE TABLE t2 (id INTEGER PRIMARY KEY);
        INSERT INTO t1 VALUES (1);
        INSERT INTO t2 VALUES (7);
      `);
      ro = new DatabaseSync(dbPath, { readOnly: true });
      // Pre-warm SQLite's connection-level in-memory schema cache BEFORE any getCachedPreparedStatement call
      const preRows = ro.prepare(`SELECT id FROM t1`).all() as Array<{ id: number }>;
      assert.equal(preRows[0]?.id, 1);

      // External writer drops t2 while RO handle stays open
      rw.exec(`DROP TABLE t2;`);

      // Very FIRST getCachedPreparedStatement call must sync schema cache and return null (not a broken StatementSync)
      assert.equal(
        getCachedPreparedStatement(ro, `SELECT id FROM t2`),
        null,
        'first getCachedPreparedStatement after external DROP TABLE must return null',
      );
      assert.equal(
        getCachedPreparedStatement(ro, `SELECT id FROM t2`),
        null,
        'repeated call while table remains dropped must still return null',
      );

      // Recreating t2 must be observed seamlessly on the same RO handle
      rw.exec(`CREATE TABLE t2 (id INTEGER PRIMARY KEY); INSERT INTO t2 VALUES (42);`);
      const recreated = getCachedPreparedStatement(ro, `SELECT id FROM t2`);
      assert.notEqual(recreated, null, 'recreated table must be prepared cleanly on same RO handle');
      const rows = recreated!.all() as Array<{ id: number }>;
      assert.equal(rows[0]?.id, 42);
    } finally {
      ro?.close();
      rw.close();
    }
  });

  it('R1 Follow-up [P2-1]: lazily retries schemaVersionStmt/schemaRefreshStmt after transient SQLITE_BUSY lock and handles closed DB safely', () => {
    const { dbPath } = makeEnv('leaf-i3707-p2-1-busy-retry-');
    const rw = new DatabaseSync(dbPath);
    let ro: DatabaseSync | null = null;
    try {
      rw.exec(`
        PRAGMA journal_mode = DELETE;
        CREATE TABLE t1 (id INTEGER PRIMARY KEY);
        CREATE TABLE t2 (id INTEGER PRIMARY KEY);
        INSERT INTO t1 VALUES (1);
        INSERT INTO t2 VALUES (9);
      `);
      ro = new DatabaseSync(dbPath, { readOnly: true, timeout: 0 });

      // Hold an exclusive write lock during the very first getCachedPreparedStatement call on `ro`
      rw.exec(`BEGIN EXCLUSIVE; INSERT INTO t1 VALUES (2);`);
      assert.equal(
        getCachedPreparedStatement(ro, `SELECT id FROM t2`),
        null,
        'call under transient SQLITE_BUSY lock must return null without throwing',
      );
      rw.exec(`COMMIT;`);

      // After lock release, schema probes must lazily initialize and prepare/cache t2 cleanly
      const stmt = getCachedPreparedStatement(ro, `SELECT id FROM t2`);
      assert.notEqual(stmt, null, 'post-lock call must succeed and lazily initialize schema tracking');
      assert.equal((stmt!.all() as Array<{ id: number }>)[0]?.id, 9);

      // Subsequent external DROP TABLE must still be detected via PRAGMA schema_version
      rw.exec(`DROP TABLE t2;`);
      assert.equal(
        getCachedPreparedStatement(ro, `SELECT id FROM t2`),
        null,
        'schema_version invalidation must remain active after recovering from initial SQLITE_BUSY',
      );

      // Warm t1, then close `ro` — must return null rather than a stale finalized StatementSync
      assert.notEqual(getCachedPreparedStatement(ro, `SELECT id FROM t1`), null);
      ro.close();
      assert.equal(
        getCachedPreparedStatement(ro, `SELECT id FROM t1`),
        null,
        'closed DatabaseSync handle must return null instead of cached finalized StatementSync',
      );
      ro = null;
    } finally {
      try {
        rw.exec(`ROLLBACK;`);
      } catch {
        // ignore if not in tx
      }
      ro?.close();
      rw.close();
    }
  });
});
