import assert from 'node:assert/strict';
import path from 'node:path';
import { it, type TestContext } from 'node:test';
import { openKernelDb } from '../../kernel/src/index.ts';
import { deletedReplySpendPrefix, getMonitorSpendQueries } from '../../store/src/index.ts';
import { GatewayRoStore } from '../src/ro-store.ts';
import { buildMonitorSpendAsync, SPEND_WINDOWS } from '../src/routes/monitor-spend.ts';
import { createTmpDirTracker } from './helpers/tmp.ts';

function setup(t: TestContext) {
  const temp = createTmpDirTracker('leaf-spend-incremental-');
  const dir = temp.makeTmpDir();
  const paths = { dbPath: path.join(dir, 'state.db'), tracesDir: dir };
  const writer = openKernelDb(paths.dbPath);
  const db = writer.raw;
  const hot = new GatewayRoStore(paths);
  t.after(() => {
    hot.close();
    writer.close();
    temp.cleanup();
  });
  const now = Date.now();
  db.prepare(`INSERT INTO actors (id, kind, name, project_id, issue_id, updated_at)
    VALUES ('worker', 'worker', 'Worker', 'one', 'I100', ?)`).run(now);
  const provider = db.prepare(`INSERT INTO provider_spend_accounting
    (accounting_id, actor_id, turn_id, lease_epoch, kind, cost_cents, created_at)
    VALUES (?, 'worker', ?, 0, 'main', 7, ?)`);
  const reply = db.prepare(`INSERT INTO messages_meta
    (id, actor_id, turn_id, role, kind, cost_cents, created_at, meta)
    VALUES (?, 'worker', ?, 'assistant', ?, ?, ?, ?)`);
  const api = db.prepare(`INSERT INTO api_spend
    (accounting_id, actor_id, cost_microcents, cost_cents, remainder, created_at, meta)
    VALUES (?, 'worker', 1250000, 1, 250000, ?, '{}')`);
  return { paths, db, hot, now, provider, reply, api };
}

it('reuses 100k billed turns when actors change and ordinary replies follow provider spend', async t => {
  const { paths, db, hot, now, provider, reply, api } = setup(t);
  db.exec(`WITH RECURSIVE n(i) AS (VALUES (1) UNION ALL SELECT i+1 FROM n WHERE i < 100000)
    INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, cost_cents, created_at, meta)
    SELECT 'm-' || i, 'worker', 't-' || i, 'assistant', 'assistant', 1, ${now} - i,
      CASE WHEN i % 4 = 0 THEN '{"issueId":"I101","inputTokens":5}' ELSE '{"inputTokens":10}' END
    FROM n`);
  provider.run('checkpoint', 'pending', now);
  const spec = SPEND_WINDOWS.get('all')!;
  const read = () => buildMonitorSpendAsync(hot, spec, now);
  const cold = async () => {
    const fresh = new GatewayRoStore(paths);
    try {
      return await buildMonitorSpendAsync(fresh, spec, now);
    } finally {
      fresh.close();
    }
  };
  const started = performance.now();
  assert.equal((await read()).billedCostCents, 100_007);
  t.diagnostic(`cold ${(performance.now() - started).toFixed(2)}ms`);
  const pages = t.mock.method(getMonitorSpendQueries(hot.db), 'readMessagesAllChunk');
  const measure = async (label: string) => {
    const start = performance.now();
    const result = await read();
    const elapsed = performance.now() - start;
    t.diagnostic(`${label} ${elapsed.toFixed(2)}ms`);
    assert.deepStrictEqual(result, await cold(), label);
    return result;
  };
  db.prepare(`INSERT INTO actors (id, kind, name, updated_at)
    VALUES ('new', 'worker', 'New', ?)`).run(now + 1);
  await measure('empty actor');
  db.exec("UPDATE actors SET issue_id = 'I102', project_id = 'two' WHERE id = 'worker'");
  const rebound = await measure('rebind all turns');
  assert.equal(rebound.byIssue.find(i => i.issueId === 'I102')?.turnCount, 75_001);
  assert.equal(rebound.byIssue.find(i => i.issueId === 'I101')?.turnCount, 25_000);
  assert.equal(pages.mock.callCount(), 0);
  reply.run('other', 'ordinary', 'assistant', 3, now, '{"inputTokens":12}');
  await measure('ordinary reply');
  api.run('unrelated', now - 1);
  await measure('unrelated API debit');
  assert.deepEqual(pages.mock.calls.map(call => call.arguments.slice(0, 2)), [[100_000, 100_001]]);

  const samples: number[] = [];
  for (let i = 0; i < 9; i++) {
    db.exec(`UPDATE actors SET issue_id = 'I${200 + i}' WHERE id = 'worker'`);
    reply.run(`extra-${i}`, `new-${i}`, 'assistant', 2, now, '{}');
    const start = performance.now();
    await read();
    samples.push(performance.now() - start);
  }
  const median = samples.sort((a, b) => a - b)[4]!;
  t.diagnostic(`rebind + append median ${median.toFixed(2)}ms`);
  assert.ok(median < 5, `rebind + append median ${median}ms`);
  assert.deepStrictEqual(await read(), await cold());
});

it('reconciles only covered provider charges across rolling windows and a later expansion', async t => {
  const { paths, db, hot, now, provider, reply, api } = setup(t);
  const old = now - 2 * 86_400_000;
  provider.run('run:s1:call0', 'steps', now);
  provider.run('run:s2:call0', 'steps', now);
  provider.run('run:e1:harness:a1', 'steps', now);
  provider.run('run:e1:delegate', 'delegated', now);
  provider.run('direct', 'mirrored', now);
  provider.run('restore:s1:call0', 'deleted', now);
  provider.run('older', 'historical', old);
  reply.run('subscription', 'sub', 'assistant', 0, now, '{"subscriptionEstimatedCents":3}');
  reply.run('local', 'local', 'assistant', 0, now, '{"localFree":true,"inputTokens":9,"issueId":"I101"}');
  const check = async (label: string, expected: number, windows = ['24h'], at = now) => {
    for (const win of windows) {
      const spec = SPEND_WINDOWS.get(win)!;
      const actual = await buildMonitorSpendAsync(hot, spec, at);
      const fresh = new GatewayRoStore(paths);
      try {
        assert.deepStrictEqual(actual, await buildMonitorSpendAsync(fresh, spec, at), `${label} ${win}`);
        assert.equal(actual.billedCostCents, expected, label);
      } finally {
        fresh.close();
      }
    }
  };
  await check('initial', 42);
  reply.run('reply:a1', 'steps', 'assistant', 0, now, '{}');
  await check('zero-cost reply only covers step 1', 35);
  reply.run('same-turn', 'delegated', 'assistant', 2, now, '{}');
  await check('wrong reply kind', 37);
  reply.run('delegated-reply', 'delegated', 'delegate', 4, now, '{}');
  api.run('direct', now);
  await check('delegate and exact mirror', 28.25);
  api.run(deletedReplySpendPrefix('worker', 'deleted') + '1:restored', now);
  reply.run('old-reply', 'historical', 'assistant', 0, old, '{}');
  await check('preserved debit and expanded history', 22.5, ['24h', 'all']);
  db.exec("UPDATE actors SET issue_id = 'I101', kind = 'root' WHERE id = 'worker'");
  await check('mixed explicit/inherited assignments', 22.5, ['all', '24h', '7d']);
  reply.run('reply:a2', 'steps', 'assistant', 6, now, '{}');
  await check('step 2 leaves separately billed discarded attempt', 21.5, ['all', '24h', '7d']);
  await check('rolling expiry', 0, ['24h'], now + 86_400_001);
});
