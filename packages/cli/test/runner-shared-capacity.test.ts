import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { it } from 'node:test';
import { resolveNodeDispatchPolicy } from '../../platform/src/index.ts';
import { RuntimeRegistry, type RuntimeProfile } from '../../runner/src/index.ts';
import { createDynamicRuntimesTracker } from '../src/node-daemon-runtime.ts';
import { createRunnerAffinity } from '../src/runner-affinity.ts';
import { evaluateRunnerFallbackEligibility } from '../src/runner-daemon-helpers.ts';

const profile: RuntimeProfile = {
  id: 'synthetic', agentType: 'codex', enabled: true, maxConcurrency: 6, weight: 1, seedHomeDir: '',
};
function acquire(registry: RuntimeRegistry, actorId: string, actorKind: 'worker' | 'root' = 'worker') {
  return registry.acquire({
    agentType: 'codex', actorId, actorKind, nowMs: Date.now(), hostInFlight: registry.getTotalInFlight(),
    priorRuntimeId: null, priorSessionId: null, priorLastTurnAtMs: null, priorCompacted: false,
  });
}

it('three 5s fallbacks share six Codex slots with the local node', (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-standby-cap-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const create = () => new RuntimeRegistry({ profiles: [profile], dataDir, env: {} });
  const node = create();
  const runners = [create(), create(), create()];
  const nodeDispatch = resolveNodeDispatchPolicy(
    { schemaVersion: 1, runtimePolicy: { nodeDispatch: { mode: 'active' } } }, { env: {} },
  );
  const tracker = createDynamicRuntimesTracker({ runtimeRegistry: node, runtimes: undefined, explicitAgents: false });
  const leases = Array.from({ length: 6 }, (_, i) => {
    const result = acquire(node, 'node-' + i);
    assert.ok(result.ok);
    return result.lease;
  });
  const busy = { ok: false, reason: 'all_at_capacity' };
  assert.deepEqual(acquire(node, 'seventh'), busy);
  // These synthetic IDs hash to runners 1, 2 and 3 respectively.
  const actors = ['del-worker-1', 'del-worker-4', 'del-worker-8'];
  const fallback = (waitMs: number) => {
    if (!evaluateRunnerFallbackEligibility({ actorKind: 'worker', waitMs, nodeDispatch }).claim) return [];
    return runners.flatMap((runner, i) => {
      const defer = createRunnerAffinity(i + 1, 3, 50)!(waitMs);
      const eligible = actors.filter((id) => !defer(id));
      assert.deepEqual(eligible, [actors[i]]);
      return eligible.map((id) => acquire(runner, id));
    });
  };
  assert.deepEqual(fallback(4999), []);
  const results = fallback(5000);
  assert.deepEqual([node, ...runners].map((r) => r.getTotalInFlight()), [6, 0, 0, 0]);
  assert.deepEqual(results, [busy, busy, busy]);

  // The existing interactive exception is also shared, never one per standby.
  const root = acquire(runners[0]!, 'root-1', 'root');
  assert.ok(root.ok);
  assert.deepEqual(acquire(runners[1]!, 'root-2', 'root'), busy);
  root.lease.release();
  leases[0]!.release();
  leases[0]!.release();
  const retry = fallback(5000);
  assert.deepEqual(retry.map((r) => r.ok), [true, false, false]);
  assert.deepEqual(acquire(node, 'node-retry'), busy);
  assert.equal(tracker.compute()[0]!.availableConcurrency, 0);
  leases[1]!.release();
  assert.equal(tracker.compute()[0]!.availableConcurrency, 1);
  tracker.claimTurnSlot('codex');
  assert.equal(tracker.compute()[0]!.availableConcurrency, 1);
  for (const lease of leases) lease.release();
  // One pending node assignment plus one admitted runner turn.
  assert.equal(tracker.compute()[0]!.availableConcurrency, 4);
  for (const r of retry) if (r.ok) r.lease.release();
  assert.equal(tracker.compute()[0]!.availableConcurrency, 5);
});

it('simultaneous processes share the last slot and a crash frees it without a timeout', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-cap-race-'));
  const standby = new RuntimeRegistry({ profiles: [profile], dataDir });
  const peers = Array.from({ length: 3 }, () => spawn(process.execPath, ['--input-type=module', '-e', `
    import { RuntimeRegistry } from ${JSON.stringify(new URL('../../runner/src/runtime-registry.ts', import.meta.url).href)};
    const registry = new RuntimeRegistry({ profiles: [${JSON.stringify(profile)}], dataDir: process.argv[1] });
    process.on('message', () => {
      const result = registry.acquire({
        agentType: 'codex', actorId: 'worker-' + process.pid, actorKind: 'worker', nowMs: Date.now(),
        priorRuntimeId: null, priorSessionId: null, priorLastTurnAtMs: null, priorCompacted: false,
      });
      process.send(result.ok ? 'admitted' : result.reason);
    });
    process.send('ready');
  `, dataDir], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] }));
  const receive = () => Promise.all(peers.map(async (peer) => {
    const [message] = await once(peer, 'message', { signal: AbortSignal.timeout(10_000) });
    return message;
  }));
  try {
    assert.deepEqual(await receive(), ['ready', 'ready', 'ready']);
    for (let i = 0; i < 5; i++) assert.ok(acquire(standby, 'worker-' + i).ok);
    const replies = receive();
    for (const peer of peers) peer.send('acquire');
    const results = await replies;
    assert.deepEqual([...results].sort(), ['admitted', 'all_at_capacity', 'all_at_capacity']);
    assert.deepEqual(acquire(standby, 'queued'), { ok: false, reason: 'all_at_capacity' });
    const winner = peers[results.indexOf('admitted')]!;
    const exited = once(winner, 'exit');
    winner.kill('SIGKILL');
    await exited;
    assert.equal(standby.getAggregateCapabilities()[0]!.availableConcurrency, 1);
    assert.ok(acquire(standby, 'queued').ok);
    assert.deepEqual(acquire(standby, 'extra'), { ok: false, reason: 'all_at_capacity' });
  } finally {
    await Promise.all(peers.map(async (peer) => {
      if (peer.exitCode !== null || peer.signalCode !== null) return;
      const exited = once(peer, 'exit');
      peer.kill('SIGKILL');
      await exited;
    }));
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
