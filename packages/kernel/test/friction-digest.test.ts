import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import {
  evaluateFrictionDigest,
} from '../src/protocol/handlers/friction-digest.ts';
import {
  evaluateConservationInvariants,
} from '../src/protocol/handlers/diagnostics-invariants.ts';
import { openTempKernelDb } from './helpers.ts';

function measureMedian<T>(fn: () => T, warmup = false): { ms: number; result: T } {
  if (warmup) fn();
  const samples: number[] = [];
  let last!: T;
  for (let r = 0; r < 3; r += 1) {
    const t0 = performance.now();
    last = fn();
    samples.push(performance.now() - t0);
  }
  samples.sort((a, b) => a - b);
  return { ms: samples[1]!, result: last };
}

describe('Diagnostics friction digest and 48h decay window', () => {
  it('aggregates all 4 friction clusters accurately while filtering unit tests and --help checks', () => {
    const { db, cleanup } = openTempKernelDb('leaf-diagnostics-friction-');

    try {
      const now = 1_797_000_000_000;
      const hourMs = 3_600_000;
      const dayMs = 86_400_000;

      const insActor = db.raw.prepare(
        `INSERT INTO actors (id, kind, name, parent_id, project_id, status, updated_at) VALUES (?, ?, ?, ?, ?, 'idle', ?)`,
      );
      insActor.run('root', 'root', 'Master', null, null, now);
      insActor.run('proj-a', 'worker', 'Alpha', 'root', 'proj-a', now);
      insActor.run('proj-b', 'worker', 'Beta', 'root', 'proj-b', now);
      insActor.run('w-a1', 'worker', 'WA1', 'proj-a', 'proj-a', now);
      insActor.run('w-a2', 'worker', 'WA2', 'proj-a', 'proj-a', now);
      insActor.run('w-b1', 'worker', 'WB1', 'proj-b', 'proj-b', now);

      const insMsg = db.raw.prepare(
        `INSERT INTO messages_meta (id, actor_id, role, kind, summary, created_at, meta) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      );

      insMsg.run(
        'turn-a1-1',
        'w-a1',
        'assistant',
        'delegate',
        'work 1',
        now - 2 * hourMs,
        JSON.stringify({
          steps: [
            {
              toolName: 'run_command',
              detail: 'ctx inbox --actor w-a1 --limit 5',
              status: 'done',
              output: 'Command exited with code 1.\n\nCommand output:\nctx error: Unknown flag --actor for "ctx inbox".',
            },
            {
              toolName: 'run_command',
              detail: 'ctx sql --schema inbox',
              status: 'done',
              output: 'Command exited with code 0.\n\nCommand output:\nCREATE TABLE inbox (...)',
            },
            {
              toolName: 'run_command',
              detail: 'ctx sql "SELECT seq, payload FROM inbox WHERE target_actor_id = \'proj-a\' LIMIT 10"',
              status: 'done',
              output: 'Command exited with code 0.\n\nCommand output:\n[]',
            },
            {
              toolName: 'run_command',
              detail: 'ctx sql "SELECT COUNT(*) FROM inbox JOIN actors ON actors.id = inbox.target_actor_id"',
              status: 'done',
              output: 'Command exited with code 1.\n\nCommand output:\nctx error: no such column: bad_col',
            },
            {
              toolName: 'run_command',
              detail: 'cat /tmp/missing-1.txt',
              status: 'done',
              output: 'Command exited with code 1.\n\nCommand output:\ncat: /tmp/missing-1.txt: No such file or directory',
            },
            {
              toolName: 'run_command',
              detail: 'node --test packages/cli/test/ctx-errors.test.ts',
              status: 'done',
              output: 'Command exited with code 1.\n\nCommand output:\nctx error: Unknown flag --bogus for "ctx log"\nENOENT',
            },
            {
              toolName: 'run_command',
              detail: 'vitest run packages/kernel/test/foo.test.ts',
              status: 'done',
              output: 'Command exited with code 1.\n\nCommand output:\nctx error: Unknown flag --bogus for "ctx log"\nctx sql "SELECT * FROM inbox"',
            },
            {
              toolName: 'run_command',
              detail: 'ctx issue --help',
              status: 'done',
              output: 'Command exited with code 1.\n\nCommand output:\nUsage: ctx issue ...',
            },
            {
              toolName: 'run_command',
              detail: 'git grep -n "does_not_exist" packages/',
              status: 'done',
              output: 'Command exited with code 1.\n\nNo output from the command.',
            },
          ],
        }),
      );

      insMsg.run(
        'turn-a2-1',
        'w-a2',
        'assistant',
        'assistant',
        'work 2',
        now - 3 * hourMs,
        JSON.stringify({
          steps: [
            {
              toolName: 'run_command',
              detail: 'ctx inbox --limit 10',
              status: 'done',
              output: 'Command exited with code 1.\n\nCommand output:\nctx error: Unknown flag --limit for "ctx inbox".',
            },
            {
              toolName: 'run_command',
              detail: 'ctx sql "PRAGMA table_info(inbox)"',
              status: 'done',
              output: 'Command exited with code 0.\n\nCommand output:\nseq|INTEGER',
            },
            {
              toolName: 'run_command',
              detail: 'ctx sql "SELECT seq FROM inbox ORDER BY seq DESC LIMIT 5"',
              status: 'done',
              output: 'Command exited with code 0.\n\nCommand output:\n82001',
            },
            {
              toolName: 'run_command',
              detail: 'ls /no/such/path',
              status: 'done',
              output: 'Command exited with code 2.\n\nCommand output:\nls: cannot access \'/no/such/path\': No such file or directory',
            },
            {
              toolName: 'run_command',
              detail: 'touch /readonly/file',
              status: 'done',
              output: 'Command exited with code 1.\n\nCommand output:\ntouch: cannot touch \'/readonly/file\': Read-only file system',
            },
          ],
        }),
      );

      insMsg.run(
        'turn-a1-2',
        'w-a1',
        'assistant',
        'assistant',
        'work 3',
        now - 3 * dayMs,
        JSON.stringify({
          steps: [
            {
              toolName: 'run_command',
              detail: 'ctx inbox --foo',
              status: 'done',
              output: 'Command exited with code 1.\n\nCommand output:\nctx error: Unknown flag --foo for "ctx inbox".',
            },
            {
              toolName: 'run_command',
              detail: 'cat /missing-3.txt',
              status: 'done',
              output: 'Command exited with code 1.\n\nCommand output:\nENOENT: no such file or directory',
            },
            {
              toolName: 'run_command',
              detail: 'ctx post --when "badexpr" --to root --body hi',
              status: 'done',
              output: 'Command exited with code 1.\n\nCommand output:\nctx error: Unsupported time expression: badexpr',
            },
          ],
        }),
      );

      insMsg.run(
        'turn-b1-1',
        'w-b1',
        'assistant',
        'delegate',
        'proj b work',
        now - hourMs,
        JSON.stringify({
          steps: [
            {
              toolName: 'run_command',
              detail: 'ctx post --when "bogus1" --to root --body hi',
              status: 'done',
              output: 'Command exited with code 1.\n\nCommand output:\nctx error: Unsupported time expression: bogus1',
            },
            {
              toolName: 'run_command',
              detail: 'ctx post --when "bogus2" --to root --body hi',
              status: 'done',
              output: 'Command exited with code 1.\n\nCommand output:\nctx error: Unsupported time expression: bogus2',
            },
          ],
        }),
      );

      for (let i = 0; i < 5; i += 1) {
        insMsg.run(`cmp-${i}`, 'proj-a', 'system', 'compact', `compact ${i}`, now - (i < 3 ? hourMs * (i + 1) : 4 * dayMs), '{}');
      }
      insMsg.run(
        'oversized-a1',
        'w-a1',
        'assistant',
        'delegate',
        'big meta',
        now - hourMs,
        JSON.stringify({ payload: 'x'.repeat(130_000) }),
      );
      const insView = db.raw.prepare(
        `INSERT INTO view_entries (actor_id, entry_id, entry_kind, position, active, token_count, created_at, updated_at)
         VALUES (?, ?, 'assistant', ?, ?, ?, ?, ?)`,
      );
      insView.run('w-a1', 've-big', 1, 1, 165_000, now - hourMs, now - hourMs);
      insView.run('w-a1', 've-inactive-huge', 2, 0, 500_000, now - hourMs, now - hourMs);
      insView.run('w-a2', 've-normal', 1, 1, 40_000, now - hourMs, now - hourMs);

      const projDigest = evaluateFrictionDigest(
        db.raw,
        { actorId: 'proj-a', actorKind: 'project', projectId: 'proj-a' },
        now,
      );
      assert.equal(projDigest.scopeLabel, 'project:proj-a');

      assert.equal(projDigest.ctxErrorClusters.length, 1);
      assert.equal(projDigest.ctxErrorClusters[0].key, 'ctx inbox :: Unknown flag');
      assert.equal(projDigest.ctxErrorClusters[0].count, 3);
      assert.equal(projDigest.ctxErrorClusters[0].recent48h, 2);
      assert.equal(projDigest.ctxErrorClusters[0].distinctTurns, 3);
      assert.equal(projDigest.ctxErrorClusters[0].distinctActors, 2);

      assert.equal(projDigest.ctxSql.totalCalls, 5);
      assert.equal(projDigest.ctxSql.errorCalls, 1);
      assert.equal(projDigest.ctxSql.burstCount, 2);
      assert.equal(projDigest.ctxSql.maxBurstLen, 3);
      assert.equal(projDigest.ctxSql.schemaDiscoveryCount, 2);
      assert.equal(projDigest.ctxSql.topTables[0].table, 'inbox');
      assert.equal(projDigest.ctxSql.topTables[0].count, 5);

      assert.equal(projDigest.toolErrorClusters.length, 1);
      assert.equal(projDigest.toolErrorClusters[0].key, 'run_command :: ENOENT');
      assert.equal(projDigest.toolErrorClusters[0].count, 3);
      assert.equal(projDigest.toolErrorClusters[0].recent48h, 2);

      assert.deepEqual(projDigest.contextBloat.highCompacts, [{ actorId: 'proj-a', count7d: 5, count48h: 3 }]);
      assert.equal(projDigest.contextBloat.largeActiveViews.length, 1);
      assert.equal(projDigest.contextBloat.largeActiveViews[0].actorId, 'w-a1');
      assert.equal(projDigest.contextBloat.largeActiveViews[0].maxTokens, 165_000);
      assert.equal(projDigest.contextBloat.oversizedMeta.length, 1);
      assert.equal(projDigest.contextBloat.oversizedMeta[0].actorId, 'w-a1');
      assert.equal(projDigest.contextBloat.oversizedMeta[0].kind, 'delegate');
      assert.ok(projDigest.contextBloat.oversizedMeta[0].maxBytes > 100 * 1024);

      const globalDigest = evaluateFrictionDigest(
        db.raw,
        { actorId: 'root', actorKind: 'root', projectId: null },
        now,
      );
      assert.equal(globalDigest.scopeLabel, 'global');
      assert.ok(globalDigest.ctxErrorClusters.some((c) => c.key === 'ctx post :: Unsupported time expression' && c.count === 3));
    } finally {
      cleanup();
    }
  });

  it('implements 48h primary window + 7d legacy baseline on telemetry_conservation', () => {
    const { db, cleanup } = openTempKernelDb('leaf-diagnostics-tel-window-');

    try {
      const now = 1_797_000_000_000;
      const hourMs = 3_600_000;
      const dayMs = 86_400_000;

      db.raw
        .prepare(`INSERT INTO actors (id, kind, name, parent_id, project_id, status, updated_at) VALUES (?, ?, ?, ?, ?, 'idle', ?)`)
        .run('root', 'root', 'Master', null, null, now);
      db.raw
        .prepare(`INSERT INTO actors (id, kind, name, parent_id, project_id, status, updated_at) VALUES (?, ?, ?, ?, ?, 'idle', ?)`)
        .run('proj-tel', 'worker', 'Tel', 'root', 'proj-tel', now);

      const insMsg = db.raw.prepare(
        `INSERT INTO messages_meta (id, actor_id, role, kind, summary, created_at, meta) VALUES (?, ?, 'assistant', 'assistant', 'reply', ?, ?)`,
      );
      const badMeta = JSON.stringify({ usage: { inputTokens: 500, contextTokens: 0 } });

      const clean = evaluateConservationInvariants(db.raw, { actorId: 'proj-tel', actorKind: 'project', projectId: 'proj-tel' }, now)
        .checks.find((c) => c.law === 'telemetry_conservation')!;
      assert.equal(clean.status, 'ok');
      assert.equal(clean.count, 0);
      assert.ok(clean.summary.includes('0 anomalies in 48h'));

      insMsg.run('m-legacy-1', 'proj-tel', now - 3 * dayMs, badMeta);
      insMsg.run('m-legacy-2', 'proj-tel', now - 4 * dayMs, badMeta);
      const legacyOnly = evaluateConservationInvariants(db.raw, { actorId: 'proj-tel', actorKind: 'project', projectId: 'proj-tel' }, now);
      const telLegacy = legacyOnly.checks.find((c) => c.law === 'telemetry_conservation')!;
      assert.equal(telLegacy.status, 'ok', 'resolved >48h anomalies must not alert');
      assert.equal(telLegacy.count, 0);
      assert.deepEqual(telLegacy.samples, []);
      assert.equal(telLegacy.summary, '0 anomalies in 48h (2 resolved legacy in 7d)');

      insMsg.run('m-fresh-1', 'proj-tel', now - 2 * hourMs, badMeta);
      const freshReport = evaluateConservationInvariants(db.raw, { actorId: 'proj-tel', actorKind: 'project', projectId: 'proj-tel' }, now);
      const telFresh = freshReport.checks.find((c) => c.law === 'telemetry_conservation')!;
      assert.equal(telFresh.status, 'violation');
      assert.equal(telFresh.count, 1);
      assert.deepEqual(telFresh.samples, ['proj-tel(1)']);
      assert.ok(telFresh.summary.includes('1 assistant message(s) in 48h (3 in 7d)'));
    } finally {
      cleanup();
    }
  });

  it('meets <30ms latency budget on 2,000 synthetic messages_meta rows and degrades fail-safe on bare DB', () => {
    const bareDb = new DatabaseSync(':memory:');
    try {
      const bareReport = evaluateFrictionDigest(bareDb, { actorId: 'root', actorKind: 'root' }, Date.now());
      assert.equal(bareReport.scannedRows, 0);
    } finally {
      bareDb.close();
    }

    const { db, cleanup } = openTempKernelDb('leaf-diagnostics-friction-perf-');
    try {
      const now = 1_797_000_000_000;
      db.raw.exec('BEGIN');
      const insActor = db.raw.prepare(
        `INSERT INTO actors (id, kind, name, parent_id, project_id, status, updated_at) VALUES (?, ?, ?, ?, ?, 'idle', ?)`,
      );
      insActor.run('root', 'root', 'Master', null, null, now);
      for (let i = 0; i < 10; i += 1) {
        insActor.run(`proj-${i}`, 'worker', `P${i}`, 'root', `proj-${i}`, now);
      }

      const insMsg = db.raw.prepare(
        `INSERT INTO messages_meta (id, actor_id, role, kind, summary, created_at, meta) VALUES (?, ?, ?, ?, 'ok', ?, ?)`,
      );
      const normalMeta = JSON.stringify({
        usage: { inputTokens: 200, contextTokens: 4000 },
        steps: [
          { toolName: 'read_file', detail: '{"Path":"/repo/a.ts"}', status: 'done', output: '100 lines' },
          { toolName: 'run_command', detail: 'git status', status: 'done', output: 'Command exited with code 0.' },
        ],
      });
      const frictionMeta = JSON.stringify({
        steps: [
          { toolName: 'run_command', detail: 'ctx sql "SELECT seq FROM inbox LIMIT 5"', status: 'done', output: 'Command exited with code 0.' },
          { toolName: 'run_command', detail: 'ctx sql "SELECT bad FROM inbox"', status: 'done', output: 'Command exited with code 1.\n\nCommand output:\nctx error: no such column: bad' },
          { toolName: 'run_command', detail: 'cat /missing', status: 'done', output: 'Command exited with code 1.\n\nCommand output:\nENOENT: no such file' },
        ],
      });

      for (let i = 0; i < 2_000; i += 1) {
        const actor = `proj-${i % 10}`;
        const kind = i % 200 === 0 ? 'compact' : i % 3 === 0 ? 'delegate' : 'assistant';
        const meta = kind === 'compact' ? '{}' : i % 25 === 0 ? frictionMeta : normalMeta;
        insMsg.run(`bm-${i}`, actor, kind === 'compact' ? 'system' : 'assistant', kind, now - (2_000 - i) * 60_000, meta);
      }
      db.raw.exec('COMMIT');

      evaluateFrictionDigest(db.raw, { actorId: 'root', actorKind: 'root' }, now);

      const { ms: globalMs, result: globalReport } = measureMedian(() =>
        evaluateFrictionDigest(db.raw, { actorId: 'root', actorKind: 'root' }, now),
      );
      const { ms: projMs, result: projReport } = measureMedian(() =>
        evaluateFrictionDigest(db.raw, { actorId: 'proj-0', actorKind: 'project', projectId: 'proj-0' }, now),
      );

      assert.equal(globalReport.scannedRows, 2_000);
      assert.ok(globalReport.ctxSql.totalCalls >= 100);
      assert.ok(globalReport.ctxErrorClusters.some((c) => c.key === 'ctx sql :: no such column'));
      assert.ok(globalReport.toolErrorClusters.some((c) => c.key === 'run_command :: ENOENT'));
      assert.ok(globalMs < 30, `global 2,000-row friction digest must run in <30ms, took ${globalMs.toFixed(2)}ms`);
      assert.ok(projMs < 30, `project 2,000-row friction digest must run in <30ms, took ${projMs.toFixed(2)}ms`);
      assert.ok(projReport.scannedRows > 0);
    } finally {
      cleanup();
    }
  });

  it('captures exit codes 4-9 & pretty-printed JSON and survives malformed meta shapes', () => {
    const { db, cleanup } = openTempKernelDb('leaf-diagnostics-friction-nb-');

    try {
      const now = 1_797_000_000_000;
      const hourMs = 3_600_000;
      const insActor = db.raw.prepare(
        `INSERT INTO actors (id, kind, name, parent_id, project_id, status, updated_at) VALUES (?, ?, ?, ?, ?, 'idle', ?)`,
      );
      insActor.run('root', 'root', 'Master', null, null, now);
      insActor.run('proj-nb', 'worker', 'NB', 'root', 'proj-nb', now);

      const insMsg = db.raw.prepare(
        `INSERT INTO messages_meta (id, actor_id, role, kind, summary, created_at, meta) VALUES (?, ?, 'assistant', 'assistant', 'nb', ?, ?)`,
      );
      insMsg.run('bad-json-1', 'proj-nb', now - hourMs, '{"steps": [invalid');
      insMsg.run('bad-json-2', 'proj-nb', now - hourMs, 'null');
      insMsg.run('bad-json-3', 'proj-nb', now - hourMs, '12345');
      insMsg.run('bad-json-4', 'proj-nb', now - hourMs, '["steps","error"]');
      insMsg.run('bad-json-5', 'proj-nb', now - hourMs, '"steps error"');

      for (let i = 0; i < 3; i += 1) {
        insMsg.run(
          `pretty-${i}`,
          'proj-nb',
          now - (i + 1) * hourMs,
          JSON.stringify(
            {
              steps: [
                {
                  toolName: 'read_file',
                  detail: '{"Path":"/repo/missing.ts"}',
                  status: 'error',
                  output: '',
                },
                {
                  toolName: 'run_command',
                  detail: 'ctx custom-cmd',
                  status: 'done',
                  output: 'Command exited with code 5.\n\nCommand output:\nweird failure 42',
                },
              ],
            },
            null,
            2,
          ),
        );
      }

      const report = evaluateFrictionDigest(
        db.raw,
        { actorId: 'proj-nb', actorKind: 'project', projectId: 'proj-nb' },
        now,
      );
      assert.ok(report.toolErrorClusters.some((c) => c.key === 'read_file :: read_error' && c.count === 3));
      assert.ok(report.ctxErrorClusters.some((c) => c.key === 'ctx custom-cmd :: weird failure [N]' && c.count === 3));
    } finally {
      cleanup();
    }
  });

  it('enforces covering-index & partial-index plans and <30ms budgets on large synthetic fixture without touching prod DB', () => {
    const { db, cleanup } = openTempKernelDb('leaf-diagnostics-friction-scale-');

    try {
      const now = 1_797_000_000_000;
      const pad3k = 'p'.repeat(3_000);
      const paddedMeta = JSON.stringify({
        usage: { inputTokens: 200, contextTokens: 4000 },
        pad: pad3k,
        steps: [{ toolName: 'read_file', detail: '{}', status: 'done', output: 'ok' }],
      });
      const frictionMeta = JSON.stringify({
        pad: pad3k,
        steps: [
          { toolName: 'run_command', detail: 'ctx sql "SELECT seq FROM inbox LIMIT 5"', status: 'done', output: 'Command exited with code 0.' },
          { toolName: 'run_command', detail: 'ctx sql "SELECT bad FROM inbox"', status: 'done', output: 'Command exited with code 1.\n\nCommand output:\nctx error: no such column: bad' },
        ],
      });

      db.raw.exec('BEGIN');
      const insActor = db.raw.prepare(
        `INSERT INTO actors (id, kind, name, parent_id, project_id, status, updated_at) VALUES (?, ?, ?, ?, ?, 'idle', ?)`,
      );
      insActor.run('root', 'root', 'Master', null, null, now);
      insActor.run('proj-hot', 'worker', 'Hot', 'root', 'proj-hot', now);
      for (let w = 0; w < 5; w += 1) {
        insActor.run(`w-hot-${w}`, 'worker', `WH${w}`, 'proj-hot', 'proj-hot', now);
      }
      for (let i = 0; i < 10; i += 1) {
        insActor.run(`proj-other-${i}`, 'worker', `PO${i}`, 'root', `proj-other-${i}`, now);
      }

      const insMsg = db.raw.prepare(
        `INSERT INTO messages_meta (id, actor_id, role, kind, summary, created_at, meta) VALUES (?, ?, 'assistant', 'assistant', 'ok', ?, ?)`,
      );
      for (let i = 0; i < 30_000; i += 1) {
        const isHot = i >= 20_000;
        const actor = isHot ? `w-hot-${i % 5}` : `proj-other-${i % 10}`;
        const meta = isHot && i % 200 === 0 ? frictionMeta : paddedMeta;
        insMsg.run(`scale-${i}`, actor, now - (30_000 - i) * 5_000, meta);
      }

      const insView = db.raw.prepare(
        `INSERT INTO view_entries (actor_id, entry_id, entry_kind, position, active, token_count, created_at, updated_at)
         VALUES (?, ?, 'assistant', ?, ?, ?, ?, ?)`,
      );
      for (let i = 0; i < 10_000; i += 1) {
        const active = i >= 9_990 ? 1 : 0;
        insView.run(`proj-other-${i % 10}`, `ve-${i}`, i, active, active && i === 9_999 ? 150_000 : 1_000, now - i * 100, now - i * 100);
      }
      db.raw.exec('COMMIT');

      const viewPlan = (
        db.raw
          .prepare(
            `EXPLAIN QUERY PLAN
             SELECT actor_id, COUNT(*) AS entry_cnt, MAX(token_count) AS max_tok, SUM(token_count) AS sum_tok
             FROM view_entries
             WHERE active = 1 AND token_count > 100000 AND +actor_id != ?
             GROUP BY +actor_id ORDER BY max_tok DESC, actor_id ASC LIMIT 5`,
          )
          .all('canary') as Array<{ detail: string }>
      )
        .map((r) => r.detail)
        .join(' | ');
      assert.ok(
        viewPlan.includes('idx_view_entries_active_entry'),
        `global view_entries query must use partial index idx_view_entries_active_entry pre-ANALYZE, got: ${viewPlan}`,
      );

      const projMsgPlan = (
        db.raw
          .prepare(
            `EXPLAIN QUERY PLAN
             WITH RECURSIVE subtree(id, depth) AS (
               SELECT ? AS id, 0 AS depth
               UNION
               SELECT a.id, s.depth + 1 FROM actors a
               JOIN subtree s ON (a.parent_id = s.id OR a.project_id = s.id)
               WHERE s.depth < 16 AND a.id != s.id
             )
             SELECT m.id, m.actor_id, m.kind, m.created_at, m.meta
             FROM (
               SELECT m2.rowid AS rid
               FROM messages_meta m2
               WHERE m2.actor_id IN (SELECT id FROM subtree) AND m2.created_at >= ? AND m2.actor_id != ?
               ORDER BY m2.created_at DESC
               LIMIT 2000
             ) top
             JOIN messages_meta m ON m.rowid = top.rid`,
          )
          .all('proj-hot', now - 7 * 86_400_000, 'canary') as Array<{ detail: string }>
      )
        .map((r) => r.detail)
        .join(' | ');
      assert.ok(
        projMsgPlan.includes('COVERING INDEX idx_messages_actor_created'),
        `project messages_meta query must use covering index before LIMIT 2000, got: ${projMsgPlan}`,
      );

      db.raw.exec('ANALYZE');

      const { ms: projMs, result: projRes } = measureMedian(
        () => evaluateFrictionDigest(db.raw, { actorId: 'proj-hot', actorKind: 'project', projectId: 'proj-hot' }, now),
        true,
      );
      const { ms: globalMs, result: globalRes } = measureMedian(
        () => evaluateFrictionDigest(db.raw, { actorId: 'root', actorKind: 'root' }, now),
        true,
      );
      assert.equal(projRes.scannedRows, 2_000);
      assert.equal(globalRes.scannedRows, 2_000);
      assert.equal(globalRes.contextBloat.largeActiveViews.length, 1);
      assert.ok(projMs < 30, `B2: project-scoped friction digest on 10k 3KB-blob subtree must run in <30ms, took ${projMs.toFixed(2)}ms`);
      assert.ok(globalMs < 30, `global friction digest on 30k 3KB-blob DB must run in <30ms, took ${globalMs.toFixed(2)}ms`);
    } finally {
      cleanup();
    }
  });
});
