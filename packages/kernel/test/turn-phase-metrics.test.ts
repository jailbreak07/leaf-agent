import assert from 'node:assert/strict';
import { createHistogram } from 'node:perf_hooks';
import { describe, it } from 'node:test';
import { TurnPhaseMetrics } from '../src/protocol/turn-phases.ts';
import type { ActiveTurn } from '../src/scheduler/turn-scheduler.ts';

function turn(): ActiveTurn {
  return {
    actorId: 'worker-one', turnId: 'turn-one', leaseEpoch: 3, attemptId: 'attempt-one', ownerConnId: 'conn-one',
    startedAt: 1_000, lastHeartbeatAt: 1_000, leaseTtlMs: 60_000, expiresAt: 61_000, providerKey: 'provider/model',
  };
}

describe('kernel turn phase metrics', () => {
  it('contains native recording failures in the commit hook and leaves the empty bucket readable', t => {
    const metrics = new TurnPhaseMetrics(() => null);
    const record = t.mock.method(Object.getPrototypeOf(createHistogram()), 'record', () => {
      throw new RangeError('histogram failure');
    });
    assert.doesNotThrow(() => metrics.finish(turn(), 2_000, 'completed'));
    assert.equal(record.mock.callCount(), 1);
    record.mock.restore();
    assert.deepEqual(metrics.snapshot(2_000).lifetime.totalMs, { count: 0, p50: null, p95: null, max: null });
    metrics.finish(turn(), 2_000, 'completed');
    assert.equal(metrics.snapshot(2_000).lifetime.totalMs.p95, 1_000);
  });

  it('omits invalid elapsed times without breaking settlement or recording negative percentiles', () => {
    const metrics = new TurnPhaseMetrics(() => null);
    const at = 1_800_000_000_000;
    for (const startedAt of [NaN, Infinity, -Infinity, 0]) {
      assert.doesNotThrow(() => metrics.finish({ ...turn(), startedAt }, at, 'stalled'));
    }
    const snapshot = metrics.snapshot(at);
    const empty = { count: 0, p50: null, p95: null, max: null };
    assert.deepEqual(snapshot.window1h.totalMs, empty);
    assert.deepEqual(snapshot.lifetime.totalMs, empty);
    assert.equal(snapshot.recent.length, 4);
    assert.ok(snapshot.recent.every(sample => sample.totalMs === null));
    metrics.finish({ ...turn(), startedAt: at - 10.4 }, at, 'completed');
    assert.equal(metrics.snapshot(at).window1h.totalMs.p50, 10);
  });

  it('rounds fractional timestamps and uses the current minute for non-finite clocks', t => {
    const metrics = new TurnPhaseMetrics(() => null);
    let now = 2_000;
    t.mock.method(Date, 'now', () => now);
    metrics.finish(turn(), 2_000.5, 'failed');
    assert.equal(metrics.snapshot(now).recent[0]?.at, 2_001);
    assert.equal(metrics.snapshot(now).lifetime.totalMs.max, 1_001);
    for (const at of [NaN, Infinity, -Infinity]) {
      metrics.finish(turn(), at, 'failed');
      assert.equal(metrics.snapshot(now).recent[0]?.at, now);
    }
    assert.equal(metrics.snapshot(NaN).window1h.totalMs.count, 4);
    now += 3_600_000;
    assert.equal(metrics.snapshot(NaN).window1h.totalMs.count, 0);
    assert.equal(metrics.snapshot(now).window1h.totalMs.count, 0);
    assert.equal(metrics.snapshot(now).lifetime.totalMs.count, 4);
  });

  it('records one committed lease, keeps phase percentiles, and deduplicates release callbacks', () => {
    const metrics = new TurnPhaseMetrics(() => 'model-name');
    const active = turn();
    metrics.finish(active, 2_000, 'completed', undefined, {
      actorId: active.actorId,
      messages: [{
        id: 'message-one', role: 'assistant', kind: 'step',
        meta: { model: 'model-name', timing: { inboxQueueWaitMs: 25, harnessSpawnMs: 40, llmTtftMs: 120, toolExecMs: 55, turnWallMs: 900 } },
      }],
    });
    metrics.finish(active, 3_000, 'failed', 'provider_error: secret text', {
      actorId: active.actorId,
      messages: [{ id: 'message-two', role: 'assistant', kind: 'step', meta: { timing: { turnWallMs: 2_000 } } }],
    });
    const snapshot = metrics.snapshot(2_000);
    assert.equal(snapshot.window1h.totalMs.count, 1);
    assert.equal(snapshot.window1h.totalMs.p50, 925);
    assert.equal(snapshot.window1h.llmTtftMs.p95, 120);
    assert.equal(snapshot.recent.length, 0);
    assert.equal(snapshot.lifetime.totalMs.count, 1);
  });

  it('keeps slow and retried turns in a bounded recent ring without free-form errors', () => {
    const metrics = new TurnPhaseMetrics(() => 'model-name');
    const active = turn();
    metrics.finish(active, 62_000, 'failed', 'rate_limited: provider detail', {
      actorId: active.actorId,
      messages: [{ id: 'message-one', role: 'assistant', kind: 'step', meta: { model: 'model-name', timing: { turnWallMs: 61_000 } } }],
    });
    const recent = metrics.snapshot(62_000).recent;
    assert.equal(recent.length, 1);
    assert.equal(recent[0]?.retryReason, 'rate_limited');
    assert.equal(recent[0]?.actor, 'worker-one');
    assert.equal(recent[0]?.model, 'model-name');
    assert.equal(Object.values(recent[0] ?? {}).some((value) => typeof value === 'string' && value.includes('provider detail')), false);
  });

  it('expires minute buckets without losing lifetime totals, excludes estimates and caps retry samples', () => {
    const metrics = new TurnPhaseMetrics(() => null);
    for (let i = 0; i < 62; i++) {
      metrics.finish(turn(), i * 60_000, 'completed', undefined, {
        actorId: 'worker-one',
        messages: [{ id: 'step', role: 'assistant', kind: 'assistant', meta: {
          timing: { inboxQueueWaitMs: 0, turnWallMs: 100, attemptCount: 2, priorAttemptsWallMs: 50,
            spawnReadyMeasured: false, harnessSpawnMs: 0, llmTtftMs: null },
        } }],
      });
    }
    const snapshot = metrics.snapshot(61 * 60_000);
    assert.equal(snapshot.lifetime.totalMs.count, 62);
    assert.equal(snapshot.window1h.totalMs.count, 60);
    assert.equal(snapshot.window1h.totalMs.max, 150);
    assert.equal(snapshot.window1h.queueWaitMs.p50, 0);
    assert.equal(snapshot.lifetime.harnessSpawnMs.count, 0);
    assert.equal(snapshot.lifetime.llmTtftMs.p50, null);
    assert.equal(snapshot.recent.length, 20);
    assert.equal(snapshot.recent[0]?.retryReason, 'driver_retry');
    assert.equal(snapshot.recent.at(-1)?.at, 42 * 60_000);
    assert.equal(metrics.snapshot(122 * 60_000).window1h.totalMs.count, 0);
  });
});
