import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { getTraceBlobPath, KernelClient, KernelServer, openKernelDb, putTrace } from '../../kernel/src/index.ts';
import type { ModelProvider } from '../src/pi-core/provider.ts';
import { buildSystemPrompt } from '../src/prompt-builder.ts';
import { runFixtureTurn } from './helpers/mock-turn.ts';
import { runTurnLoop } from '../src/runner-loop.ts';
import { EXPIRED_TOOL_PLACEHOLDER, ReadOnlyLocalStore } from '../src/store-ro.ts';

describe('ReadOnlyLocalStore against real @leaf/kernel state.db + zstd CAS', () => {
  const tempDirs: string[] = [];

  function makeDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-ro-store-'));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    for (const d of tempDirs.splice(0)) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  it('reads inline messages, active zstd CAS toolN traces, and caches repeated CAS reads with 0 IPC', () => {
    const dir = makeDir();
    const dbPath = path.join(dir, 'state.db');
    const tracesDir = path.join(dir, 'traces');
    const now = 1_700_000_000_000;
    const db = openKernelDb(dbPath);

    try {
      db.raw
        .prepare(
          `INSERT INTO messages_meta (id, actor_id, role, kind, summary, created_at)
           VALUES ('input1', 'agent1', 'user', 'input', 'hello leaf-vnext', ?)`,
        )
        .run(now);
      putTrace(db, tracesDir, 'tool42', 'stdout line 1\nstdout line 2\n', {
        now,
        retentionDays: 14,
      });

      const ro = new ReadOnlyLocalStore({ dbPath, tracesDir, now: () => now });
      try {
        const inlineRes = ro.messages.readBody('input1');
        assert.equal(inlineRes.text, 'hello leaf-vnext');
        assert.equal(inlineRes.corrupt, false);
        assert.equal(inlineRes.expired, false);

        const cold1 = ro.traces.readBody('tool42');
        assert.equal(cold1.text, 'stdout line 1\nstdout line 2\n');
        assert.equal(cold1.expired, false);
        assert.equal(cold1.fromCache, false);

        // Second read hits immutable in-memory CAS cache
        const cold2 = ro.traces.readBody('tool42');
        assert.equal(cold2.text, 'stdout line 1\nstdout line 2\n');
        assert.equal(cold2.fromCache, true);

        // withReadBatch eliminates duplicate SQLite lookups inside a render pass
        const beforeSql = ro.stats().sqliteReads;
        ro.withReadBatch(() => {
          assert.equal(ro.messages.get('input1')?.id, 'input1');
          assert.equal(ro.messages.get('input1')?.id, 'input1');
          assert.equal(ro.messages.get('input1')?.id, 'input1');
        });
        assert.equal(ro.stats().sqliteReads - beforeSql, 1);
        assert.equal(ro.stats().casReads, 1);
        assert.equal(ro.stats().casHits, 1);
        assert.equal(ro.stats().ipcReads, 0);
      } finally {
        ro.close();
      }
    } finally {
      db.close();
    }
  });

  it('silently returns EXPIRED_TOOL_PLACEHOLDER for expired or GC-purged toolN with zero errors/warnings', () => {
    const dir = makeDir();
    const dbPath = path.join(dir, 'state.db');
    const tracesDir = path.join(dir, 'traces');
    const now = 1_700_000_000_000;
    const db = openKernelDb(dbPath);

    try {
      // 1. Expired unpinned trace
      putTrace(db, tracesDir, 'tool100', 'expired payload', {
        now,
        expiresAt: now - 1000,
        pinned: false,
      });
      // 2. Active trace whose CAS blob file was removed on disk
      const purged = putTrace(db, tracesDir, 'tool101', 'purged payload', {
        now,
        expiresAt: now + 86_400_000,
        pinned: false,
      });
      fs.unlinkSync(getTraceBlobPath(tracesDir, purged.sha256));
      // 3. Pinned trace past expires_at MUST still read normally
      putTrace(db, tracesDir, 'tool102', 'pinned permanent evidence', {
        now,
        expiresAt: now - 1000,
        pinned: true,
      });

      const ro = new ReadOnlyLocalStore({ dbPath, tracesDir, now: () => now });
      try {
        const r100 = ro.traces.readBody('tool100');
        assert.equal(r100.expired, true);
        assert.equal(r100.corrupt, false);
        assert.equal(r100.text, EXPIRED_TOOL_PLACEHOLDER);

        const r101 = ro.traces.readBody('tool101');
        assert.equal(r101.expired, true);
        assert.equal(r101.corrupt, false);
        assert.equal(r101.text, EXPIRED_TOOL_PLACEHOLDER);

        const r102 = ro.traces.readBody('tool102');
        assert.equal(r102.expired, false);
        assert.equal(r102.corrupt, false);
        assert.equal(r102.text, 'pinned permanent evidence');

        const r999 = ro.traces.readBody('tool999');
        assert.equal(r999.expired, true);
        assert.equal(r999.corrupt, false);
        assert.equal(r999.text, EXPIRED_TOOL_PLACEHOLDER);

        assert.equal(ro.stats().expiredPlaceholders, 3);
        assert.equal(ro.stats().ipcReads, 0);
      } finally {
        ro.close();
      }
    } finally {
      db.close();
    }
  });

  it('memories.listByScopes matches JSON-array scopes, multi-element arrays, plain strings, and handles malformed JSON safely', () => {
    const dir = makeDir();
    const dbPath = path.join(dir, 'state.db');
    const tracesDir = path.join(dir, 'traces');
    const now = 1_700_000_000_000;
    const db = openKernelDb(dbPath);

    try {
      const insPinStmt = db.raw.prepare(
        `INSERT INTO messages_meta (id, actor_id, role, kind, summary, created_at, meta)
         VALUES (?, 'root', 'system', 'note', ?, ?, ?)`,
      );
      let seq = 0;
      const ins = {
        run: (id: string, scope: string, topic: string, content: string, rawSources: string) => {
          const ts = now - seq;
          seq += 1;
          insPinStmt.run(
            id,
            topic,
            ts,
            JSON.stringify({
              systemPin: true,
              scope,
              topic,
              content,
              sources: JSON.parse(rawSources),
              pinnedBy: 'root',
              pinnedAt: ts,
            }),
          );
        },
      };
      ins.run('m-json-all', '["all"]', 'global-rule', 'Applies everywhere', '["s1"]');
      ins.run('m-json-multi', '["project","master"]', 'proj-master-rule', 'Shared project/master rule', '[]');
      ins.run('m-json-spaces', '["worker", "proj-alpha"]', 'worker-rule', 'Worker specific rule', '[]');
      ins.run('m-plain-all', 'all', 'plain-all', 'Plain string all scope', '[]');
      ins.run('m-plain-proj', 'project', 'plain-proj', 'Plain string project scope', '[]');
      ins.run('m-malformed', '["all"', 'broken-json', 'Malformed JSON scope', '[]');
      ins.run('m-json-obj', '{"role":"project"}', 'obj-scope', 'JSON object non-array scope', '[]');
      ins.run('m-other', '["root-only"]', 'other-rule', 'Should not match project/all', '[]');

      const ro = new ReadOnlyLocalStore({ dbPath, tracesDir, now: () => now });
      try {
        // 1. Matches both JSON-array and plain string scopes
        const projAndAll = ro.memories.listByScopes(['all', 'project']);
        assert.deepEqual(
          projAndAll.map((m) => m.id),
          ['m-json-all', 'm-json-multi', 'm-plain-all', 'm-plain-proj'],
        );
        assert.deepEqual(projAndAll[0]?.sourceIds, ['s1']);

        // 2. Multi-element JSON array matches via second element ("master")
        const masterOnly = ro.memories.listByScopes(['master']);
        assert.deepEqual(
          masterOnly.map((m) => m.id),
          ['m-json-multi'],
        );

        // 3. JSON array with whitespace matches cleanly
        const workerOnly = ro.memories.listByScopes(['worker']);
        assert.deepEqual(
          workerOnly.map((m) => m.id),
          ['m-json-spaces'],
        );

        // 4. Non-matching scopes return empty array without crashing on malformed JSON
        assert.deepEqual(ro.memories.listByScopes(['nonexistent']), []);

        // 5. Malformed JSON falls back to plain exact string match without throwing
        const malformedExact = ro.memories.listByScopes(['["all"']);
        assert.deepEqual(
          malformedExact.map((m) => m.id),
          ['m-malformed'],
        );

        // 6. Preserves ordering and respects limit
        const limited = ro.memories.listByScopes(['all', 'project'], 2);
        assert.deepEqual(
          limited.map((m) => m.id),
          ['m-json-all', 'm-json-multi'],
        );

        // 7. Empty scopes or non-positive limit returns empty
        assert.deepEqual(ro.memories.listByScopes([]), []);
        assert.deepEqual(ro.memories.listByScopes(['all'], 0), []);
      } finally {
        ro.close();
      }
    } finally {
      db.close();
    }
  });

  it('memories.listByScopes matches real production object-array scope rules (roles, include, exclude, wildcard) and optional actorId/projectId', () => {
    const dir = makeDir();
    const dbPath = path.join(dir, 'state.db');
    const tracesDir = path.join(dir, 'traces');
    const now = 1_700_000_000_000;
    const db = openKernelDb(dbPath);

    try {
      const insPinStmt = db.raw.prepare(
        `INSERT INTO messages_meta (id, actor_id, role, kind, summary, created_at, meta)
         VALUES (?, 'root', 'system', 'note', ?, ?, ?)`,
      );
      let seq = 0;
      const ins = {
        run: (id: string, scope: string, topic: string, content: string) => {
          const ts = now - seq;
          seq += 1;
          insPinStmt.run(
            id,
            topic,
            ts,
            JSON.stringify({
              systemPin: true,
              scope,
              topic,
              content,
              sources: [],
              pinnedBy: 'root',
              pinnedAt: ts,
            }),
          );
        },
      };
      ins.run('m-roles-pr', '[{"roles":["project","root"]}]', 't1', 'Project and root rule');
      ins.run('m-roles-prw', '[{"roles":["project","root","worker"]}]', 't2', 'All roles rule');
      ins.run('m-inc-agent1', '[{"include":["agent1"]}]', 't3', 'Master agent1 only');
      ins.run('m-excl-agent9', '[{"roles":["project"],"exclude":["agent9"]}]', 't4', 'Project except agent9');
      ins.run('m-inc-proj', '[{"include":["proj-42"]}]', 't5', 'Specific project include');
      ins.run('m-wild', '[{"roles":["*"],"exclude":["agent9"]}]', 't6', 'Wildcard except agent9');
      ins.run('m-str-arr', '["project","root"]', 't7', 'String array scope');
      ins.run('m-plain', 'project', 't8', 'Plain string scope');
      ins.run('m-bad-json', '[{"roles":["project"]', 't9', 'Malformed object-array JSON');

      const ro = new ReadOnlyLocalStore({ dbPath, tracesDir, now: () => now });
      try {
        // Project role (without agent9): matches roles, exclude-not-triggered, wildcard, string-array, plain
        const projIds = ro.memories.listByScopes(['project', 'all']).map((m) => m.id).sort();
        assert.deepEqual(projIds, [
          'm-excl-agent9',
          'm-plain',
          'm-roles-pr',
          'm-roles-prw',
          'm-str-arr',
          'm-wild',
        ]);

        // Project role for excluded actor agent9 (via scopes or opts.actorId)
        const projAgent9ViaScopes = ro.memories.listByScopes(['project', 'agent9', 'all']).map((m) => m.id).sort();
        assert.deepEqual(projAgent9ViaScopes, [
          'm-plain',
          'm-roles-pr',
          'm-roles-prw',
          'm-str-arr',
        ]);
        const projAgent9ViaOpts = ro.memories.listByScopes(['project'], 50, { actorId: 'agent9' }).map((m) => m.id).sort();
        assert.deepEqual(projAgent9ViaOpts, [
          'm-plain',
          'm-roles-pr',
          'm-roles-prw',
          'm-str-arr',
        ]);

        // Root + agent1 via scopes or opts.actorId
        const rootAgent1 = ro.memories.listByScopes(['root', 'agent1', 'all']).map((m) => m.id).sort();
        assert.deepEqual(rootAgent1, [
          'm-inc-agent1',
          'm-roles-pr',
          'm-roles-prw',
          'm-str-arr',
          'm-wild',
        ]);
        const rootViaOpts = ro.memories.listByScopes(['root'], 50, { actorId: 'agent1', projectId: 'proj-42' }).map((m) => m.id).sort();
        assert.deepEqual(rootViaOpts, [
          'm-inc-agent1',
          'm-inc-proj',
          'm-roles-pr',
          'm-roles-prw',
          'm-str-arr',
          'm-wild',
        ]);

        // Worker role only gets worker + wildcard
        const workerIds = ro.memories.listByScopes(['worker']).map((m) => m.id).sort();
        assert.deepEqual(workerIds, ['m-roles-prw', 'm-wild']);

        // Malformed JSON still falls back to exact string equality without throwing
        const exactMalformed = ro.memories.listByScopes(['[{"roles":["project"]']).map((m) => m.id).sort();
        assert.deepEqual(exactMalformed, ['m-bad-json', 'm-wild']);
      } finally {
        ro.close();
      }
    } finally {
      db.close();
    }
  });

  it('persists structured meta.usage telemetry on real boundary commits (assistant, delegate, and direct RPC)', async () => {
    const dir = makeDir();
    const dbPath = path.join(dir, 'state.db');
    const tracesDir = path.join(dir, 'traces');
    const socketPath = path.join(dir, 'kernel.sock');
    fs.mkdirSync(tracesDir, { recursive: true });

    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, { socketPath, tracesDir });
    await server.start();
    const kc = new KernelClient(socketPath);
    await kc.connect();

    try {
      // 1. Native assistant turn via runTurnLoop
      await kc.request({
        op: 'actor.upsert',
        actor: { id: 'a-usage', kind: 'worker', name: 'usage-worker', status: 'idle', model: 'mock/m1', budgetCents: 1000 },
      });
      await kc.request({
        op: 'inbox.post',
        message: { targetActorId: 'a-usage', senderId: 'root', kind: 'message', payload: { text: 'hello' } },
      });

      const provider: ModelProvider = {
        kind: 'mock',
        async generate() {
          return {
            text: 'done',
            stopReason: 'stop', toolCalls: [],
            finishReason: 'stop',
            usage: {
              inputTokens: 4200,
              outputTokens: 310,
              cacheReadTokens: 3600,
              cacheWriteTokens: 400,
              costCents: 3,
            },
          };
        },
      };

      const res1 = await runFixtureTurn({
        dbPath,
        tracesDir,
        socketPath,
        actorId: 'a-usage',
        sessionId: 'sess-u1',
        provider,
      });
      assert.equal(res1.status, 'completed');

      // 2. Delegate turn via runTurnLoop
      await kc.request({
        op: 'issue.create',
        issue: { id: 'I3509', num: 3509, title: 'RO store delegate usage test', status: 'doing' },
      });
      await kc.request({
        op: 'actor.upsert',
        actor: { id: 'a-del-usage', kind: 'worker', name: 'del-worker', status: 'idle', model: 'delegate:agy', budgetCents: 1000, issueId: 'I3509' },
      });
      await kc.request({
        op: 'inbox.post',
        message: { targetActorId: 'a-del-usage', senderId: 'root', kind: 'delegate', refId: 'I3509', payload: { goal: 'ship it' } },
      });

      const res2 = await runTurnLoop({
        dbPath,
        tracesDir,
        socketPath,
        actorId: 'a-del-usage',
        sessionId: 'sess-u2',
        delegateExecutor: {
          async runDelegate() {
            return {
              exitCode: 0,
              text: 'delegate ok',
              usage: {
                inputTokens: 9000,
                outputTokens: 500,
                cacheReadTokens: 7500,
                cacheWriteTokens: 250,
                costCents: 5,
              },
            };
          },
        },
      });
      assert.equal(res2.status, 'completed');

      // 3. Direct boundary.commit with flat token fields only
      await kc.request({
        op: 'boundary.commit',
        boundary: {
          actorId: 'a-usage',
          messages: [
            {
              id: 'msg:direct:a1',
              role: 'assistant',
              kind: 'assistant',
              summary: 'direct commit',
              tokenCount: 50,
              meta: {
                inputTokens: 800,
                outputTokens: 50,
                cacheReadTokens: 600,
                cacheWriteTokens: 100,
              },
            },
          ],
        },
      });

      // Verify all 3 via real SQLite json_extract against state.db
      const query = db.raw.prepare(`
        SELECT
          json_extract(meta, '$.usage.inputTokens') AS inputTokens,
          json_extract(meta, '$.usage.outputTokens') AS outputTokens,
          json_extract(meta, '$.usage.cacheReadTokens') AS cacheReadTokens,
          json_extract(meta, '$.usage.cacheWriteTokens') AS cacheWriteTokens,
          json_extract(meta, '$.usage.totalTokens') AS totalTokens
        FROM messages_meta
        WHERE id = ?
      `);

      const row1 = query.get('msg:sess-u1:a1') as Record<string, number>;
      assert.deepEqual({ ...row1 }, {
        inputTokens: 4200,
        outputTokens: 310,
        cacheReadTokens: 3600,
        cacheWriteTokens: 400,
        totalTokens: 4510,
      });

      const row2 = query.get('msg:sess-u2:delegate1') as Record<string, number>;
      assert.deepEqual({ ...row2 }, {
        inputTokens: 9000,
        outputTokens: 500,
        cacheReadTokens: 7500,
        cacheWriteTokens: 250,
        totalTokens: 17250,
      });

      const row3 = query.get('msg:direct:a1') as Record<string, number>;
      assert.deepEqual({ ...row3 }, {
        inputTokens: 800,
        outputTokens: 50,
        cacheReadTokens: 600,
        cacheWriteTokens: 100,
        totalTokens: 850,
      });
    } finally {
      await kc.close();
      await server.close();
      db.close();
    }
  });
});
