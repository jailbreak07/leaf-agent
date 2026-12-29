import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { createHarnessContextGuard } from '../src/harness-context-guard.ts';
import { clearEmittedCompactHints, consumeOneShotCompactHint, resetNativeCompactHints } from '../src/pi-core/compact.ts';

describe('harness context guard lifecycle', () => {
  it('drains an in-flight steer acknowledgement before disposal', async () => {
    const attemptAbort = new AbortController();
    const pending = Promise.withResolvers<{ ok: boolean }>();
    const guard = createHarnessContextGuard({
      scopeKey: 'guard-lifecycle',
      compactBoundary: 'genesis',
      compactAtTokens: 100_000,
      contextWindowTokens: 100_000,
      isCompactedInTurn: () => false,
    }).beginAttempt({ attemptAbort, initialResumeSessionId: 'session-1' });

    guard.onStepContextTokens(70_000, 'message-1', 100_000, () => pending.promise);
    let drained = false;
    const draining = guard.drainSteers().then(() => { drained = true; });
    await Promise.resolve();
    assert.equal(drained, false);

    pending.resolve({ ok: true });
    await draining;
    assert.equal(drained, true);
    guard.dispose();
    clearEmittedCompactHints('guard-lifecycle');
  });

  for (const result of ['accepted', 'rejected', 'error', 'reset'] as const) {
    it(`settles a late steer after the bounded drain and disposal (${result})`, async t => {
      t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
      const scopeKey = `late-ack::${result}`;
      t.after(() => clearEmittedCompactHints(scopeKey));
      const opts = { scopeKey, compactBoundary: 'genesis', compactAtTokens: 100_000 };
      const guard = createHarnessContextGuard({ ...opts, isCompactedInTurn: () => false });
      const attempt = guard.beginAttempt({ attemptAbort: new AbortController(), initialResumeSessionId: 'session' });
      const ack = Promise.withResolvers<{ ok: boolean }>();
      attempt.onStepContextTokens(70_000, 'm1', undefined, () => ack.promise);
      let done = false;
      const draining = attempt.drainSteers().then(() => { done = true; });
      t.mock.timers.tick(499);
      await setImmediate();
      assert.equal(done, false);
      t.mock.timers.tick(1);
      await draining;
      attempt.dispose();

      if (result === 'reset') {
        resetNativeCompactHints(scopeKey, opts.compactBoundary);
        const fresh = guard.beginAttempt({ attemptAbort: new AbortController(), initialResumeSessionId: 'session' });
        fresh.onStepContextTokens(70_000, 'm2');
        fresh.dispose();
      }
      if (result === 'error') ack.reject(new Error('socket closed'));
      else ack.resolve({ ok: result !== 'rejected' });
      await setImmediate();
      const consume = (currentTokens: number) => consumeOneShotCompactHint({ ...opts, currentTokens, externalCli: true });
      assert.equal(consume(0).level, result === 'accepted' ? 'none' : 'hint_65');
      assert.equal(consume(70_000).level, 'none');
    });
  }
});
