import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { withFileLock } from '../../platform/src/index.ts';
import { makeTmpDir, startTestKernel } from './helpers.ts';

test('manual engine reset waits outside the writer queue and clears only the matching runtime pool', async t => {
  const dir = makeTmpDir('engine-reset-');
  const kernel = await startTestKernel({ dir, serverOptions: { dataDir: dir, disableTimers: true } });
  t.after(async () => {
    await kernel.cleanup();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const { client, server } = kernel;
  const locks = path.join(dir, 'locks');
  fs.mkdirSync(locks, { recursive: true });
  const statePath = path.join(dir, 'runtime-state.json');
  const state = {
    version: 1,
    stateRevision: 5,
    pools: { codex: ['a', 'b', 'c'], claude: ['other'] },
    runtimes: {
      a: {
        agentType: 'codex', lastUsedAt: 30, reauthEpoch: 42,
        haltedAt: 1, haltReason: 'fatal', haltErrorCode: '403',
        authQuarantinedAt: 3, authQuarantinedUntil: 100, authQuarantineReason: 'expired',
        authQuarantineErrorCode: '401', authQuarantineSeedMtimeMs: 5, authQuarantineSeedHash: 'hash',
        lastAuthAlertAt: 4, authId: 'q', authRev: 1,
        authProbationAt: 5, authProbationUntil: 101, authProbationReason: 'timeout',
        authProbationStrikes: 2, authProbationId: 'p', authProbationRev: 2,
      },
      b: {
        last429At: 8, cooldownUntil: 102, consecutive429s: 4,
        globalFailureId: 'g', globalFailureRev: 3, cooldownByFamily: { test: {} },
        modelUnavailableByFamily: { test: {} },
      },
      c: {
        cooldownByFamily: { gpt: { cooldownUntil: 102, consecutive429s: 2 } },
        modelUnavailableByFamily: { gpt: { unavailableAtMs: 10 } },
      },
      other: { agentType: 'claude', haltedAt: 2, authProbationStrikes: 3 },
    },
  };
  fs.writeFileSync(statePath, JSON.stringify(state));
  const sentinel = (id: string) => path.join(locks, `runtime-halted-${id}.json`);
  for (const id of ['a', 'other']) fs.writeFileSync(sentinel(id), JSON.stringify({ runtimeId: id }));
  await client.request({ op: 'engine.halt', engine: 'delegate:codex', reason: 'account fatal' });
  let reset: Promise<unknown>;
  await withFileLock(path.join(locks, 'runtime-state.lock'), async () => {
    const start = performance.now();
    reset = client.request({ op: 'engine.reset', engine: 'pool:codex' });
    await delay(40);
    await client.request({ op: 'actor.upsert', actor: { id: 'peer', kind: 'worker', name: 'peer' } });
    assert.ok(performance.now() - start < 1500, 'an unrelated write must not wait for the runtime lock');
    assert.equal(server.scheduler.getEngineStatus('pool:codex').state, 'halted_fatal');
    assert.ok(fs.existsSync(sentinel('a')));
  });
  await reset!;
  assert.equal(server.scheduler.getEngineStatus('delegate:codex').state, 'healthy');
  const updated = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  assert.equal(updated.stateRevision, 6);
  const healthy = { cooldownUntil: null, last429At: null, consecutive429s: 0 };
  assert.deepEqual(updated.runtimes.a, { ...healthy, agentType: 'codex', lastUsedAt: 30, reauthEpoch: 42 });
  assert.deepEqual(updated.runtimes.b, healthy);
  assert.deepEqual(updated.runtimes.c, healthy);
  assert.deepEqual(updated.runtimes.other, state.runtimes.other);
  assert.equal(fs.existsSync(sentinel('a')), false);
  assert.equal(fs.existsSync(sentinel('other')), true);

  fs.writeFileSync(statePath, '{');
  await client.request({ op: 'engine.halt', engine: 'pool:claude', reason: 'account fatal' });
  await assert.rejects(client.request({ op: 'engine.reset', engine: 'pool:claude' }), /runtime state/);
  assert.equal(server.scheduler.getEngineStatus('pool:claude').state, 'halted_fatal');
  assert.equal(fs.existsSync(sentinel('other')), true);
});
