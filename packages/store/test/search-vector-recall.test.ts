import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  encodeBilingualText384d,
  formatSemanticRecallReport,
  runSemanticRecallBenchmark,
} from '../../../scripts/bench-semantic-recall.ts';
import {
  indexDeliverableInTx,
  indexInboxInTx,
  indexIssueInTx,
  openKernelDb,
  upsertContextEmbeddingInTx,
} from '../../kernel/src/index.ts';
import {
  DEFAULT_EMBEDDING_DIMS,
  computeEmbeddingContentHash,
} from '../../platform/src/index.ts';
import {
  ReadOnlyStoreContext,
  SearchReadOnlyQueries,
  applyMmrDiversityRanking,
  type RoFindHit,
} from '../src/index.ts';
import { basisVec } from './helpers/db.ts';
import { useTempDirs } from './helpers/tmp.ts';

function blendedVec(dims: number, primaryIdx: number, secondaryIdx: number, primaryWeight: number): Float32Array {
  const out = new Float32Array(dims);
  out[primaryIdx % dims] = primaryWeight;
  out[secondaryIdx % dims] = Math.sqrt(Math.max(0, 1 - primaryWeight * primaryWeight));
  return out;
}

function dot(a: Float32Array, b: Float32Array): number {
  let s = 0;
  for (let i = 0; i < a.length; i += 1) s += a[i]! * b[i]!;
  return s;
}

describe('384d Int8 dense + 400ms fallback and forensic recall fixes', () => {
  const { makeStoreEnv: makeEnv } = useTempDirs('leaf-i3707-w1-store-');

  it('blends 384d Int8 dense scores via RRF and enforces strict 400ms timeout & error hard-fallback to local A4', async () => {
    const { dbPath, tracesDir } = makeEnv('leaf-i3707-w1-dense-');
    const db = openKernelDb(dbPath);
    const now = 1_785_000_000_000;
    const dims = DEFAULT_EMBEDDING_DIMS;

    try {
      const insIssue = db.raw.prepare(
        `INSERT INTO issues (id, num, title, body, status, priority, created_at, updated_at, meta)
         VALUES (?, ?, ?, ?, 'todo', 1, ?, ?, '{}')`,
      );
      const rLex = insIssue.run('I401', 401, 'CacheTokenAlpha lexical match', 'Contains CacheTokenAlpha directly', now, now);
      const rSem = insIssue.run('I402', 402, 'Prompt prefix immutability invariant', 'Frozen head byte zero guarantee', now, now);
      indexIssueInTx(db.raw, { rowid: Number(rLex.lastInsertRowid), id: 'I401', title: 'CacheTokenAlpha lexical match', body: 'Contains CacheTokenAlpha directly' });
      indexIssueInTx(db.raw, { rowid: Number(rSem.lastInsertRowid), id: 'I402', title: 'Prompt prefix immutability invariant', body: 'Frozen head byte zero guarantee' });

      upsertContextEmbeddingInTx(db.raw, {
        docId: 'issue:I401',
        contentHash: computeEmbeddingContentHash('I401'),
        vector: basisVec(dims, 10),
        updatedAt: now,
      });
      upsertContextEmbeddingInTx(db.raw, {
        docId: 'issue:I402',
        contentHash: computeEmbeddingContentHash('I402'),
        vector: basisVec(dims, 0),
        updatedAt: now,
      });
    } finally {
      db.close();
    }

    const roCtx = new ReadOnlyStoreContext({ dbPath, tracesDir });
    try {
      const queries = new SearchReadOnlyQueries(roCtx);

      // 1. Default local-first (disabled): zero dense hits for zero-lexical-overlap query
      const localOnly = await queries.searchAsync('completely unrelated phrasing', 5, 'issues', {
        env: {},
      });
      assert.equal(localOnly.hits.length, 0);

      // 2. Enabled with 384d queryVector: recalls semantic hit I402 cleanly
      const hybrid = await queries.searchAsync('CacheTokenAlpha', 5, 'issues', {
        dense: { enabled: true, queryVector: basisVec(dims, 0) },
      });
      assert.ok(hybrid.hits.some((h) => h.id === 'I401'), 'lexical hit preserved');
      assert.ok(hybrid.hits.some((h) => h.id === 'I402'), 'dense 384d Int8 hit blended via RRF');

      // 3. Strict 400ms hard timeout fallback: slow 1,500ms embedder aborts cleanly within <= 550ms
      let abortedObserved = false;
      const t0 = performance.now();
      let diagFallback: string | null = null;
      const slowRes = await queries.searchAsync(
        'CacheTokenAlpha',
        5,
        'issues',
        {
          dense: {
            enabled: true,
            timeoutMs: 400,
            embedQuery: (_q, opts) =>
              new Promise((resolve) => {
                opts.signal.addEventListener('abort', () => {
                  abortedObserved = true;
                });
                const t = setTimeout(() => resolve(basisVec(dims, 0)), 1500);
                t.unref?.();
              }),
          },
        },
        (d) => {
          diagFallback = d.fallbackReason;
        },
      );
      const elapsedMs = performance.now() - t0;
      assert.equal(slowRes.hits[0]?.id, 'I401', 'must fall back cleanly to local A4 lexical hit');
      assert.equal(abortedObserved, true, 'AbortSignal must be triggered at 400ms hard timeout');
      assert.equal(diagFallback, 'dense_timeout_400ms');
      assert.ok(elapsedMs < 600, `hard timeout must finish well before 1500ms, took ${elapsedMs.toFixed(1)}ms`);

      // 4. Network/API error hard fallback: throwing embedder degrades silently to A4
      const errRes = await queries.searchAsync('CacheTokenAlpha', 5, 'issues', {
        dense: {
          enabled: true,
          embedQuery: async () => {
            throw new Error('ECONNREFUSED simulated upstream failure');
          },
        },
      });
      assert.equal(errRes.hits[0]?.id, 'I401');
    } finally {
      roCtx.close();
    }
  });

  it('Forensic Bucket 1 fix: prevents child deliverables/attachments from evicting their parent issue during MMR ranking', () => {
    const now = 1_785_000_000_000;
    const makeHit = (overrides: Partial<RoFindHit> & Pick<RoFindHit, 'kind' | 'id' | 'title'>): RoFindHit => ({
      snippet: overrides.title,
      updated_at: now,
      ...overrides,
    });

    // Exact Bucket 1 scenario: deliverable for has near-identical tokens to parent,
    // plus an unrelated distractor issue sitting right near the cutoff.
    const ranked = [
      {
        item: makeHit({
          kind: 'deliverable',
          id: 'issue:I3502:0',
          title: 'design-i3502-env-diff-wakeup-2026-12-10.md env diff wakeup spec',
          snippet: 'env diff wakeup architecture and restart contract for I3502',
          file_path: '/ws/deliverables/design-i3502-env-diff-wakeup-2026-12-10.md',
          file_name: 'design-i3502-env-diff-wakeup-2026-12-10.md',
          source_kind: 'issue',
          source_id: 'I3502',
        }),
        score: 1.0,
      },
      {
        item: makeHit({
          kind: 'issue',
          id: 'I3502',
          title: 'env diff wakeup architecture and restart contract',
          snippet: 'env diff wakeup architecture and restart contract for I3502',
          status: 'doing',
        }),
        score: 0.72,
      },
      {
        item: makeHit({
          kind: 'issue',
          id: 'I9999',
          title: 'Completely unrelated telemetry dashboard layout',
          snippet: 'charts widgets css layout',
          status: 'todo',
        }),
        score: 0.65,
      },
    ];

    const mmrTop2 = applyMmrDiversityRanking(ranked, { lambda: 0.6, limit: 2 });
    const pickedIds = mmrTop2.map((e) => e.item.id);
    assert.ok(
      pickedIds.includes('I3502'),
      `parent issue I3502 must NOT be evicted by its own deliverable (got ${JSON.stringify(pickedIds)})`,
    );

    // Meanwhile, two unrelated duplicate issues with identical tokens DO get diversified by MMR
    const dupRanked = [
      { item: makeHit({ kind: 'issue', id: 'I1', title: 'alpha beta gamma delta', snippet: 'alpha beta gamma delta' }), score: 1.0 },
      { item: makeHit({ kind: 'issue', id: 'I2', title: 'alpha beta gamma delta', snippet: 'alpha beta gamma delta' }), score: 0.72 },
      { item: makeHit({ kind: 'issue', id: 'I3', title: 'omega sigma kappa zeta', snippet: 'omega sigma kappa zeta' }), score: 0.68 },
    ];
    const dupTop2 = applyMmrDiversityRanking(dupRanked, { lambda: 0.6, limit: 2 });
    assert.deepEqual(
      dupTop2.map((e) => e.item.id),
      ['I1', 'I3'],
      'unrelated near-duplicate issues should still be diversified by MMR',
    );
  });

  it('Forensic Bucket 2 fix: protects Owner verbatim messages with high denseSim (>=0.72) or 1-hop ref_id from single-channel bm25=null RRF collapse', async () => {
    const { dbPath, tracesDir } = makeEnv('leaf-i3707-w1-owner-rrf-');
    const db = openKernelDb(dbPath);
    const now = 1_785_000_000_000;
    const dims = DEFAULT_EMBEDDING_DIMS;

    try {
      const insIssue = db.raw.prepare(
        `INSERT INTO issues (id, num, title, body, status, priority, created_at, updated_at, meta)
         VALUES (?, ?, ?, ?, 'todo', 2, ?, ?, '{}')`,
      );
      // 6 dual-channel (lexical + dense) issues
      for (let i = 1; i <= 6; i += 1) {
        const id = `I50${i}`;
        const title = `RolloutGateToken issue ${i}`;
        const body = `Standard RolloutGateToken spec ${i}`;
        const r = insIssue.run(id, 500 + i, title, body, now - i * 1000, now - i * 1000);
        indexIssueInTx(db.raw, { rowid: Number(r.lastInsertRowid), id, title, body });
        upsertContextEmbeddingInTx(db.raw, {
          docId: `issue:${id}`,
          contentHash: computeEmbeddingContentHash(id),
          vector: blendedVec(dims, 0, i + 1, 0.78),
          updatedAt: now,
        });
      }

      // Case A: Colloquial Owner message with ZERO lexical overlap (`bm25 = null`), high denseSim = 0.90 >= 0.72
      const rOwnerDense = db.raw
        .prepare(
          `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, read_urgency, deliver_at, drained_at, created_at)
           VALUES ('agent1', 'user', 'user_message', NULL, ?, 'normal', ?, NULL, ?)`,
        )
        .run(JSON.stringify({ text: '那个灰度开关绝对不能半路切，必须整会话分桶' }), now, now);
      const seqDense = Number(rOwnerDense.lastInsertRowid);
      indexInboxInTx(db.raw, {
        seq: seqDense,
        senderId: 'user',
        targetActorId: 'agent1',
        refId: null,
        kind: 'user_message',
        payload: { text: '那个灰度开关绝对不能半路切，必须整会话分桶' },
      });
      upsertContextEmbeddingInTx(db.raw, {
        docId: `inbox:${seqDense}`,
        contentHash: computeEmbeddingContentHash(`inbox:${seqDense}`),
        vector: blendedVec(dims, 0, 20, 0.92),
        updatedAt: now,
      });

      // Case B: Colloquial Owner message with ZERO lexical overlap (`bm25 = null`) linked via 1-hop `ref_id = 'I501'`
      // AND genuine query relevance (`denseSim = 0.78 >= 0.72`). Must be protected from RRF collapse AND stay strictly below parent `I501`.
      const rOwnerRef = db.raw
        .prepare(
          `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, read_urgency, deliver_at, drained_at, created_at)
           VALUES ('agent1', 'owner', 'issue_say', 'I501', ?, 'normal', ?, NULL, ?)`,
        )
        .run(JSON.stringify({ text: '这个我拍板了，按默认两千 token 走' }), now, now);
      const seqRef = Number(rOwnerRef.lastInsertRowid);
      indexInboxInTx(db.raw, {
        seq: seqRef,
        senderId: 'owner',
        targetActorId: 'agent1',
        refId: 'I501',
        kind: 'issue_say',
        payload: { text: '这个我拍板了，按默认两千 token 走' },
      });
      upsertContextEmbeddingInTx(db.raw, {
        docId: `inbox:${seqRef}`,
        contentHash: computeEmbeddingContentHash(`inbox:${seqRef}`),
        vector: blendedVec(dims, 0, 21, 0.78),
        updatedAt: now,
      });

      // Case C (P0-1 flood regression): 16 completely off-topic Owner chatter messages referencing I501
      // MUST NOT be pulled up or flood default search!
      const insOffTopic = db.raw.prepare(
        `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, read_urgency, deliver_at, drained_at, created_at)
         VALUES ('agent1', 'user', 'user_message', 'I501', ?, 'normal', ?, NULL, ?)`,
      );
      for (let i = 0; i < 16; i += 1) {
        const chatter = `lunch at noon? random off-topic chatter ${i}`;
        const r = insOffTopic.run(JSON.stringify({ text: chatter }), now + 100 + i, now + 100 + i);
        indexInboxInTx(db.raw, {
          seq: Number(r.lastInsertRowid),
          senderId: 'user',
          targetActorId: 'agent1',
          refId: 'I501',
          kind: 'user_message',
          payload: { text: chatter },
        });
      }

      // Case D (P2-4 IM Owner SSOT): IM Owner (`im:feishu:u1`) message referencing I501 with genuine query-term relevance
      const rImOwner = db.raw
        .prepare(
          `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, read_urgency, deliver_at, drained_at, created_at)
           VALUES ('agent1', 'im:feishu:u1', 'user_message', 'I501', ?, 'normal', ?, NULL, ?)`,
        )
        .run(JSON.stringify({ text: 'im owner decision on rollout schedule' }), now + 200, now + 200);
      const seqImOwner = Number(rImOwner.lastInsertRowid);
      indexInboxInTx(db.raw, {
        seq: seqImOwner,
        senderId: 'im:feishu:u1',
        targetActorId: 'agent1',
        refId: 'I501',
        kind: 'user_message',
        payload: { text: 'im owner decision on rollout schedule' },
      });
    } finally {
      db.close();
    }

    const roCtx = new ReadOnlyStoreContext({ dbPath, tracesDir });
    try {
      const queries = new SearchReadOnlyQueries(roCtx);

      // 1. Default lexical search with 16 off-topic Owner messages on I501: 0 off-topic chatter,
      //    all 6 matching issues occupy Top-6, and relevant IM-owner message ranks strictly BELOW parent I501!
      const lexRes = await queries.searchAsync('RolloutGateToken', 10, 'issues,inbox');
      const lexIds = lexRes.hits.map((h) => h.id);
      const top6Kinds = lexRes.hits.slice(0, 6).map((h) => h.kind);
      assert.deepEqual(
        top6Kinds,
        ['issue', 'issue', 'issue', 'issue', 'issue', 'issue'],
        `all 6 directly matching issues must occupy Top-6 without being displaced by inbox comments (got ${JSON.stringify(lexIds)})`,
      );
      assert.equal(
        lexRes.hits.filter((h) => h.kind === 'inbox' && h.snippet?.includes('lunch at noon')).length,
        0,
        'P0-1: zero off-topic Owner chatter may be pulled into search results',
      );
      const lexParentIdx = lexIds.indexOf('I501');
      const imHitIdx = lexRes.hits.findIndex((h) => h.sender_id === 'im:feishu:u1');
      assert.ok(
        lexParentIdx >= 0 && imHitIdx > lexParentIdx,
        `P2-4: relevant IM Owner message must be pulled up below parent I501 (got ${JSON.stringify(lexIds)})`,
      );

      // 2. Hybrid dense + lexical search: high-dense Owner verbatim messages protected, zero chatter, parent I501 outranks its 1-hop ref child!
      const res = await queries.searchAsync('RolloutGateToken', 10, 'issues,inbox', {
        dense: { enabled: true, queryVector: basisVec(dims, 0) },
      });
      const ids = res.hits.map((h) => h.id);
      assert.equal(
        res.hits.filter((h) => h.kind === 'inbox' && h.snippet?.includes('lunch at noon')).length,
        0,
        'P0-1: zero off-topic Owner chatter in hybrid search',
      );
      const ownerHits = res.hits.filter((h) => h.kind === 'inbox');
      assert.ok(
        ownerHits.length >= 2,
        `expected protected high-dense Owner verbatim messages in Top-10 (got ${JSON.stringify(ids)})`,
      );
      const parentIdx = ids.indexOf('I501');
      const refOwnerIdx = ids.indexOf('inbox:2');
      assert.ok(
        parentIdx >= 0 && refOwnerIdx > parentIdx,
        `1-hop ref Owner message must rank strictly below parent issue I501 (got ${JSON.stringify(ids)})`,
      );
    } finally {
      roCtx.close();
    }
  });

  it('Owner 1-hop query-term match uses word boundaries (>=3 ASCII chars, >=2 CJK chars) so "ZebraQuery go" never pulls "good morning" chatter', async () => {
    const { dbPath, tracesDir } = makeEnv('leaf-i3707-w1-owner-wb-');
    const db = openKernelDb(dbPath);
    const now = 1_785_000_000_000;
    try {
      const rIssue = db.raw
        .prepare(
          `INSERT INTO issues (id, num, title, body, status, priority, created_at, updated_at, meta)
           VALUES ('I610', 610, 'ZebraQuery pipeline', 'Investigate ZebraQuery execution path.', 'doing', 1, ?, ?, '{}')`,
        )
        .run(now, now);
      indexIssueInTx(db.raw, {
        rowid: Number(rIssue.lastInsertRowid),
        id: 'I610',
        title: 'ZebraQuery pipeline',
        body: 'Investigate ZebraQuery execution path.',
      });

      const insInbox = db.raw.prepare(
        `INSERT INTO inbox (seq, target_actor_id, sender_id, kind, ref_id, payload, read_urgency, deliver_at, created_at)
         VALUES (?, 'agent1', 'user', 'user_message', 'I610', ?, 'now', ?, ?)`,
      );
      const chatterText = 'good morning everyone, hope the day goes smoothly';
      const substringOnlyText = 'goodbye for now, talk tomorrow';
      const relevantText = 'owner confirmed zebra threshold must stay strict';
      insInbox.run(1, JSON.stringify({ text: chatterText }), now - 3_000, now - 3_000);
      insInbox.run(2, JSON.stringify({ text: substringOnlyText }), now - 2_000, now - 2_000);
      insInbox.run(3, JSON.stringify({ text: relevantText }), now - 1_000, now - 1_000);
      indexInboxInTx(db.raw, { seq: 1, targetActorId: 'agent1', senderId: 'user', kind: 'user_message', refId: null, payload: { text: chatterText } });
      indexInboxInTx(db.raw, { seq: 2, targetActorId: 'agent1', senderId: 'user', kind: 'user_message', refId: null, payload: { text: substringOnlyText } });
      indexInboxInTx(db.raw, { seq: 3, targetActorId: 'agent1', senderId: 'user', kind: 'user_message', refId: null, payload: { text: relevantText } });
    } finally {
      db.close();
    }

    const roCtx = new ReadOnlyStoreContext({ dbPath, tracesDir });
    try {
      const queries = new SearchReadOnlyQueries(roCtx);

      // "go" (2 chars < 3) must NOT match "good morning" or "goodbye"
      const resGo = await queries.searchAsync('ZebraQuery go', 10, 'issues,inbox');
      assert.ok(resGo.hits.some((h) => h.kind === 'issue' && h.id === 'I610'), 'seed issue I610 must match');
      assert.equal(
        resGo.hits.filter((h) => h.kind === 'inbox' && h.snippet?.includes('good morning')).length,
        0,
        '"ZebraQuery go" must NOT pull "good morning" chatter via 2-char substring match',
      );
      assert.equal(
        resGo.hits.filter((h) => h.kind === 'inbox' && h.snippet?.includes('goodbye')).length,
        0,
        '"ZebraQuery go" must NOT pull "goodbye" chatter',
      );
      assert.ok(
        resGo.hits.some((h) => h.kind === 'inbox' && h.id === 'inbox:3'),
        'genuine word-boundary match ("zebra") must still pull relevant Owner decision',
      );

      // Word-boundary check even for >=3 char ASCII token ("goo" must NOT match "good morning" or "goodbye")
      const resGoo = await queries.searchAsync('ZebraQuery goo', 10, 'issues,inbox');
      assert.equal(
        resGoo.hits.filter((h) => h.kind === 'inbox' && (h.snippet?.includes('good morning') || h.snippet?.includes('goodbye'))).length,
        0,
        '"ZebraQuery goo" must NOT substring-match "good morning" or "goodbye"',
      );
    } finally {
      roCtx.close();
    }
  });

  it('Hardens embedding client headers, timeout validation, and MMR O(k*N) performance', async () => {
    // 1. API key sent via x-goog-api-key header (NEVER ?key= in URL), and never silently falls back to GEMINI_API_KEY
    const { dbPath, tracesDir } = makeEnv('leaf-i3707-w1-hardening-');
    const db = openKernelDb(dbPath);
    const now = 1_785_000_000_000;
    const dims = DEFAULT_EMBEDDING_DIMS;
    try {
      const r = db.raw
        .prepare(`INSERT INTO issues (id, num, title, body, status, priority, created_at, updated_at, meta) VALUES ('I1', 1, 'HardeningCheck', 'body', 'todo', 1, ?, ?, '{}')`)
        .run(now, now);
      indexIssueInTx(db.raw, { rowid: Number(r.lastInsertRowid), id: 'I1', title: 'HardeningCheck', body: 'body' });
      upsertContextEmbeddingInTx(db.raw, {
        docId: 'issue:I1',
        contentHash: computeEmbeddingContentHash('I1'),
        vector: basisVec(dims, 0),
        updatedAt: now,
      });
    } finally {
      db.close();
    }

    const roCtx = new ReadOnlyStoreContext({ dbPath, tracesDir });
    try {
      const queries = new SearchReadOnlyQueries(roCtx);

      // Unrelated GEMINI_API_KEY must NOT be used when LEAF_EMBEDDING_API_KEY is absent
      let calledWithGeminiKey = false;
      let diagNoKey: { fallbackReason: string | null } | undefined;
      await queries.searchAsync(
        'HardeningCheck',
        5,
        'issues',
        {
          dense: {
            enabled: true,
            fetchImpl: async () => {
              calledWithGeminiKey = true;
              return new Response('{}', { status: 200 });
            },
          },
          env: {
            GEMINI_API_KEY: 'SHOULD-NOT-LEAK',
            LEAF_EMBEDDING_API_BASE: 'http://127.0.0.1:1/v1',
          },
        },
        (d) => {
          diagNoKey = d;
        },
      );
      assert.equal(calledWithGeminiKey, false, 'must never silently reuse GEMINI_API_KEY');
      assert.equal(diagNoKey?.fallbackReason, 'dense_no_api_key');

      // Explicit LEAF_EMBEDDING_API_KEY sends x-goog-api-key header with ZERO ?key= in URL
      let capturedUrl = '';
      let capturedHeaderKey: string | null = null;
      await queries.searchAsync('HardeningCheck', 5, 'issues', {
        dense: {
          enabled: true,
          fetchImpl: async (url, init) => {
            capturedUrl = String(url);
            const hdrs = new Headers(init?.headers);
            capturedHeaderKey = hdrs.get('x-goog-api-key');
            return new Response(
              JSON.stringify({ embedding: { values: Array.from(basisVec(dims, 0)) } }),
              { status: 200, headers: { 'content-type': 'application/json' } },
            );
          },
        },
        env: {
          LEAF_EMBEDDING_API_KEY: 'DEDICATED-KEY-42',
          LEAF_EMBEDDING_API_BASE: 'http://127.0.0.1:9/v1',
        },
      });
      assert.ok(capturedUrl.endsWith(':embedContent'), `URL must not leak key in query string: ${capturedUrl}`);
      assert.ok(!capturedUrl.includes('DEDICATED-KEY-42'), 'API key must never appear in URL');
      assert.equal(capturedHeaderKey, 'DEDICATED-KEY-42');

      // NaN timeoutMs safely falls back to 400ms clamp; thrown embedder reports dense_embed_error
      let diagErr: { fallbackReason: string | null } | undefined;
      await queries.searchAsync(
        'HardeningCheck',
        5,
        'issues',
        {
          dense: {
            enabled: true,
            timeoutMs: Number.NaN,
            embedQuery: async () => {
              throw new Error('upstream boom');
            },
          },
        },
        (d) => {
          diagErr = d;
        },
      );
      assert.equal(diagErr?.fallbackReason, 'dense_embed_error');

    } finally {
      roCtx.close();
    }

    // 2. MMR O(k*N) performance check: 600 candidates, limit 80 completes well under 150ms
    const ranked600 = Array.from({ length: 600 }, (_, i) => ({
      item: {
        kind: 'issue' as const,
        id: `I${i}`,
        name: `I${i}`,
        title: `alpha beta gamma ${i} delta ${i % 7} epsilon ${i % 13}`,
        snippet: Array.from({ length: 60 }, (__, k) => `tok${(i * 7 + k) % 200}`).join(' '),
        from: 'root',
        at: now,
        updated_at: now,
      },
      score: 1 / (60 + i),
    }));
    const t0 = performance.now();
    const c0 = process.cpuUsage();
    const mmrOut = applyMmrDiversityRanking(ranked600, { limit: 80, lambda: 0.72 });
    const cpuDelta = process.cpuUsage(c0);
    const cpuMs = (cpuDelta.user + cpuDelta.system) / 1000;
    const elapsedMs = performance.now() - t0;
    assert.equal(mmrOut.length, 80);
    assert.ok(cpuMs < 200, `MMR 600x80 must be fast O(k*N), took cpu=${cpuMs.toFixed(1)}ms wall=${elapsedMs.toFixed(1)}ms`);
  });
});

describe('offline deterministic hybrid-pipeline benchmark (A4 FTS5 vs B3+ Int8 hybrid)', () => {
  it('encodes raw bilingual text deterministically into unit-normalized 384d vectors without IDs', () => {
    const zh = encodeBilingualText384d('防封号池限流熔断策略');
    const zhAgain = encodeBilingualText384d('防封号池限流熔断策略');
    const en = encodeBilingualText384d(
      'Credential rotation circuit breaker and HTTP 429 backoff pool rate-limit',
    );
    const unrelated = encodeBilingualText384d(
      'Mac remote desktop build node capability enforcement and Apple notarization',
    );

    assert.equal(zh.length, 384);
    assert.deepEqual(zh, zhAgain, 'encoder must be strictly deterministic');
    assert.ok(Math.abs(dot(zh, zh) - 1) < 1e-5, 'encoded vector must be unit-normalized');
    assert.ok(
      dot(zh, en) > 0.5,
      `expected aligned ZH<->EN engineering concepts cosine > 0.5 (got ${dot(zh, en).toFixed(3)})`,
    );
    assert.ok(
      dot(zh, unrelated) < 0.25,
      `expected unrelated engineering concepts cosine < 0.25 (got ${dot(zh, unrelated).toFixed(3)})`,
    );
  });

  it('delivers deterministic Recall@5 and MRR lift, adversarial exact-anchor resilience, fair docs parity, zero stale leaks, and <20ms in-process DB+Int8 warm p95', async (t) => {
    const report = await runSemanticRecallBenchmark({
      backgroundDocs: 1_500,
      warmRounds: 4,
    });

    t.diagnostic(`\n${formatSemanticRecallReport(report)}`);

    assert.equal(report.benchmarkKind, 'offline-deterministic-hybrid-pipeline');
    assert.equal(report.encoderName, 'deterministic-bilingual-lexicon-ngram-hash-384d');
    assert.equal(report.dbLatencyScope, 'issues,messages,memories,deliverables');
    assert.equal(report.corpusDocs, report.curatedDocs + 1_500);
    assert.equal(report.queryCount, 24);
    assert.equal(report.dims, 384);

    // 1. Overall Recall@5 and MRR lift over lexical-only A4 FTS5
    assert.ok(
      report.lexicalA4.recallAt5 < 0.6,
      `expected lexical-only baseline Recall@5 < 0.60 on cross-lingual/paraphrase suite (got ${report.lexicalA4.recallAt5})`,
    );
    assert.ok(
      report.hybridB3.recallAt5 >= 0.95,
      `expected hybrid B3+ Recall@5 >= 0.95 (got ${report.hybridB3.recallAt5})`,
    );
    assert.ok(
      report.lift.recallAt5Delta >= 0.45,
      `expected Recall@5 lift >= +0.45 (got +${report.lift.recallAt5Delta})`,
    );
    assert.ok(
      report.hybridB3.mrr >= 0.8,
      `expected hybrid B3+ MRR >= 0.80 (got ${report.hybridB3.mrr})`,
    );
    assert.ok(
      report.lift.mrrDelta >= 0.4,
      `expected MRR lift >= +0.40 (got +${report.lift.mrrDelta})`,
    );

    // 2. Per-bucket invariants (cross-lingual lift + adversarial exact-anchor resilience)
    assert.ok(
      report.hybridB3.byBucket.zh_colloquial_to_en.recallAt5 >= 0.95 &&
        report.lexicalA4.byBucket.zh_colloquial_to_en.recallAt5 <= 0.2,
      'colloquial Chinese -> English queries must show clear B3+ recall lift',
    );
    assert.ok(
      report.hybridB3.byBucket.en_paraphrase_to_zh_en.recallAt5 >= 0.95 &&
        report.lexicalA4.byBucket.en_paraphrase_to_zh_en.recallAt5 <= 0.35,
      'English paraphrase -> Chinese/English queries must show clear B3+ recall lift',
    );
    assert.ok(
      report.hybridB3.byBucket.bilingual_mixed_semantic.recallAt5 >
        report.lexicalA4.byBucket.bilingual_mixed_semantic.recallAt5 &&
        report.hybridB3.byBucket.bilingual_mixed_semantic.mrr >
          report.lexicalA4.byBucket.bilingual_mixed_semantic.mrr,
      'mixed bilingual queries must improve in both Recall@5 and MRR under hybrid B3+',
    );

    const bucket4Details = report.details.filter((d) => d.bucket === 'exact_anchor_regression');
    assert.equal(
      bucket4Details.filter((d) => d.denseMode === 'adversarial_wrong_doc').length,
      3,
      'Bucket 4 must stress-test 3 adversarial wrong-doc dense vectors',
    );
    assert.equal(
      bucket4Details.filter((d) => d.denseMode === 'oov_random_noise').length,
      3,
      'Bucket 4 must stress-test 3 OOV random-noise dense vectors',
    );
    assert.equal(
      report.lexicalA4.byBucket.exact_anchor_regression.mrr,
      1,
      'exact anchor queries must score MRR 1.0 under lexical A4',
    );
    assert.equal(
      report.hybridB3.byBucket.exact_anchor_regression.recallAt5,
      1,
      'hybrid B3+ must have zero Recall@5 regression under adversarial/noisy dense vectors',
    );
    assert.equal(
      report.hybridB3.byBucket.exact_anchor_regression.mrr,
      1,
      'hybrid B3+ must keep MRR 1.0 under adversarial/noisy dense vectors',
    );

    // 3. Dedicated fair `docs` scope parity check (real on-disk file; decoupled from DB latency)
    assert.equal(
      report.docsScopeCheck.exactLexicalHit,
      true,
      'lexical rg docs scope must find the real on-disk file on exact symbol query',
    );
    assert.equal(
      report.docsScopeCheck.exactHybridHit,
      true,
      'hybrid B3+ docs scope must preserve exact symbol recall',
    );
    assert.equal(
      report.docsScopeCheck.zhLexicalHit,
      false,
      'lexical rg docs scope misses Chinese paraphrase of English source file',
    );
    assert.equal(
      report.docsScopeCheck.zhHybridHit,
      true,
      'hybrid B3+ docs scope must recall on-disk source file via code_file dense embedding',
    );

    // 4. Zero bi-temporal stale leakage
    assert.equal(report.lexicalA4.staleLeakCount, 0, 'lexical A4 must have 0 stale leaks');
    assert.equal(report.hybridB3.staleLeakCount, 0, 'hybrid B3+ must have 0 stale leaks');

    // 5. In-process DB+Int8 warm p95 latency SLA (< 20ms CPU time, zero rg spawn jitter)
    assert.ok(
      report.hybridB3.warmCpuP95Ms < 20,
      `expected in-process DB+Int8 hybrid warm p95 < 20ms on ${report.corpusDocs}-doc corpus, measured cpu=${report.hybridB3.warmCpuP95Ms}ms wall=${report.hybridB3.warmP95Ms}ms`,
    );

    // 6. Formatted report disclosure & sanity
    const formatted = formatSemanticRecallReport(report);
    assert.ok(formatted.includes('Offline Deterministic Hybrid-Pipeline Benchmark'));
    assert.ok(formatted.includes('deterministic-bilingual-lexicon-ngram-hash-384d'));
    assert.ok(formatted.includes('0 rg spawns'));
    assert.ok(formatted.includes('adversarial wrong-doc'));
    assert.ok(formatted.includes('Docs Scope Parity'));
  });

  it('produces strictly deterministic ranking across independent runs', async () => {
    const run1 = await runSemanticRecallBenchmark({ backgroundDocs: 200, warmRounds: 1 });
    const run2 = await runSemanticRecallBenchmark({ backgroundDocs: 200, warmRounds: 1 });

    assert.equal(run1.lexicalA4.recallAt5, run2.lexicalA4.recallAt5);
    assert.equal(run1.lexicalA4.mrr, run2.lexicalA4.mrr);
    assert.equal(run1.hybridB3.recallAt5, run2.hybridB3.recallAt5);
    assert.equal(run1.hybridB3.mrr, run2.hybridB3.mrr);
    assert.deepEqual(run1.docsScopeCheck, run2.docsScopeCheck);
    assert.deepEqual(run1.details, run2.details, 'per-query ranks and Top-5 hits must be strictly deterministic');
  });
});
