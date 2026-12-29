import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { it } from 'node:test';
import { startGatewayStack } from '../../../packages/gateway/test/helpers/stack.ts';
import { KernelClient } from '../../../packages/kernel/src/index.ts';
import { DesktopSidecarHost, HostBridgeError } from '../src/index.ts';

it('panic and busy probe never aggregate a running root’s history, even after append', async t => {
  // Opt into the original ~1 GiB reproduction without charging every suite run for it.
  const stress = process.env.LEAF_TEST_PANIC_STRESS === '1';
  const pairs = stress ? 260_000 : 30_000;
  const stack = await startGatewayStack({ prefix: 'leaf-panic-', seed({ raw }) {
    raw.exec("INSERT INTO actors (id, kind, name, status, updated_at) VALUES ('root','root','Master','idle',1)");
  } });
  const { db, gateway, baseUrl, dir } = stack;
  const client = new KernelClient(stack.socketPath);
  const reads: number[] = [], syncs: number[] = [], posts: string[] = [], interrupts: string[] = [];
  let concurrentSync: Promise<void> | undefined;
  const host = new DesktopSidecarHost({
    homeDir: dir, platform: 'linux', enableHotReloadWatcher: false,
    env: { HOME: dir, PATH: '', LEAF_GATEWAY_URL: baseUrl },
    scanOptions: { skipLocalModels: true },
    fetchImpl: async (input, init) => {
      const url = new URL(String(input));
      const start = performance.now();
      const pending = fetch(input, init);
      // Queue sync behind the actual lookup, not ahead of panic's async disarm.
      if (url.pathname === '/api/agents' && reads.length > 0) concurrentSync = sync();
      const response = await pending;
      if (url.pathname === '/api/agents') reads.push(performance.now() - start);
      if (init?.method === 'POST') posts.push(`${url.pathname} ${response.status}`);
      return response;
    },
  });
  t.after(async () => {
    await host.close();
    await client.close();
    await stack.cleanup();
  });
  const panicAudits: string[] = [];
  host.subscribe(event => {
    if (event.type === 'audit' && event.entry.kind === 'panic_stop') panicAudits.push(event.entry.summary);
  });
  await client.connect();
  client.onNotify(n => {
    if (n.event === 'interrupt') interrupts.push(String((n.payload as { reason: string }).reason));
  });
  db.raw.prepare(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i < ?)
    INSERT INTO messages_meta(id,actor_id,role,kind,created_at,meta)
    SELECT 'm'||i,'root',role,role,i,'{"seq":'||i||',"content":'||?||'}'
    FROM (SELECT i, CASE i%2 WHEN 0 THEN 'assistant' ELSE 'tool' END role FROM n)`)
    .run(2 * pairs, JSON.stringify(Array.from({ length: stress ? 36 : 6 },
      () => ({ type: 'text', text: 'x'.repeat(18) }))));
  const append = db.raw.prepare(`INSERT INTO messages_meta(id,actor_id,role,kind,created_at)
    VALUES (?, 'root','assistant','assistant',?)`);
  const sync = async () => {
    const start = performance.now();
    const res = await fetch(baseUrl + '/api/sync?since=0');
    assert.equal(res.status, 200);
    await res.json();
    syncs.push(performance.now() - start);
  };
  const turn = { actorId: 'root', turnId: 'busy-root' };
  const lease = await client.request<{ ok: boolean; leaseEpoch: number }>({ op: 'turn.acquire', ...turn });
  assert.ok(lease.ok);
  const fullMs: number[] = [];
  const full = async () => {
    const start = performance.now();
    const res = await fetch(baseUrl + '/api/agents?activeOnly=1');
    assert.equal(res.status, 200);
    const data = await res.json() as { agents: { requests: number }[] };
    fullMs.push(performance.now() - start);
    return data.agents[0]?.requests;
  };
  assert.equal(await full(), pairs);
  const fullLists = t.mock.method(gateway.store, 'listAgents');
  append.run('probe', 2 * pairs + 1);
  const status = await host.getNodeStatus();
  assert.equal(status.activeTaskCountKnown, true);
  assert.equal(status.activeTaskCount, 1);
  for (let i = 0; i < 3; i++) {
    // Refresh the full cache so each hotkey follows exactly one new message.
    assert.equal(fullLists.mock.callCount(), i);
    assert.equal(await full(), pairs + i + 1);
    append.run('extra' + i, 2 * pairs + 2 + i);
    const cfg = await host.panicStop({ source: 'hotkey' });
    await concurrentSync;
    assert.ok(cfg.panic.engaged);
    assert.equal(cfg.panic.localAbort, 'confirmed');
    assert.equal(panicAudits.length, i + 1);
    assert.match(panicAudits[i]!, /已中止 1 个/);
  }
  assert.equal(fullLists.mock.callCount(), 3);
  assert.equal(await full(), pairs + 4);
  await client.request({ op: 'turn.release', ...turn, leaseEpoch: lease.leaseEpoch });
  const bytes = db.raw.prepare('SELECT page_count * page_size AS bytes FROM pragma_page_count, pragma_page_size').get()?.bytes;
  t.diagnostic(JSON.stringify({ pairs, bytes, reads, syncs, posts, interrupts, fullMs }));
  assert.deepEqual(posts, Array(3).fill('/api/agents/root/interrupt 200'));
  assert.deepEqual(interrupts, Array(3).fill('panic_stop:hotkey'));
  assert.equal(reads.length, 4);
  assert.ok(Math.max(...reads, ...syncs) < (stress ? 50 : 500));
  assert.equal(syncs.length, 3);
});

it('a timed-out lookup disarms capabilities but cannot acknowledge the native panic cutoff', async t => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-timeout-'));
  const calls: string[] = [];
  const host = new DesktopSidecarHost({
    homeDir, platform: 'linux', enableHotReloadWatcher: false,
    env: { HOME: homeDir, PATH: '', LEAF_GATEWAY_URL: 'http://127.0.0.1:17832' },
    scanOptions: { skipLocalModels: true },
    fetchImpl: async (input, init) => {
      calls.push(String(input));
      if (calls.length === 1) return new Promise<Response>((_, reject) => {
        const timer = setTimeout(() => reject(new Error('missing abort')), 2_000);
        init?.signal?.addEventListener('abort', () => { clearTimeout(timer); reject(init.signal?.reason); });
      });
      return Response.json({ agents: [] });
    },
  });
  t.after(async () => { await host.close(); fs.rmSync(homeDir, { recursive: true, force: true }); });
  const request = { source: 'hotkey' as const, requestedAt: Date.now() };
  await assert.rejects(host.panicStop(request), (err: unknown) =>
    err instanceof HostBridgeError && err.code === 'unavailable' && /超时/.test(err.message));
  assert.equal((await host.getCapabilityConfig()).panic.engaged, true);
  assert.equal((await host.getCapabilityConfig()).panic.localAbort, 'unconfirmed');
  await host.panicStop({ ...request, reconcile: true });
  const callsAfterReconcile = calls.length;
  assert.ok(calls.some((u) => u.endsWith('/api/settings')), JSON.stringify(calls));
  assert.ok(calls.some((u) => u.endsWith('/api/desktop/update-drain')), JSON.stringify(calls));
  assert.ok(calls.some((u) => u.includes('/api/agents?activeOnly=1&view=activity')), JSON.stringify(calls));
  await host.panicStop({ ...request, reconcile: true });
  assert.equal(calls.length, callsAfterReconcile);
});
