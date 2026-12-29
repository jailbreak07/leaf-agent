import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { it, type TestContext } from 'node:test';
import { runCtxMain } from '../../cli/src/ctx/index.ts';
import { runTurnLoop } from '../src/index.ts';
import { createPostEndObserver } from '../src/post-end-observer.ts';
import { createTurnWatchdog, DEFAULT_TURN_TIMEOUT_POLICY as policy } from '../src/turn-watchdog.ts';
import { createTestKernel, createTestStore } from './helpers/kernel.ts';

function captureLogs(t: TestContext) {
  const logs: Record<string, unknown>[] = [];
  const capture = (line: string) => {
    if (typeof line === 'string' && (line.includes('"turn.post_end_') || line.includes('"turn.post_report_'))) {
      logs.push(JSON.parse(line));
    }
  };
  t.mock.method(console, 'warn', capture);
  t.mock.method(console, 'info', capture);
  return logs;
}

function setup(t: TestContext) {
  const k = createTestStore('leaf-post-end-');
  t.after(k.cleanup);
  const logs = captureLogs(t);
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 100_000 });
  const watchdog = createTurnWatchdog(policy, () => assert.fail('unexpected timeout'));
  t.after(() => watchdog.dispose());
  const controller = new AbortController();
  k.db.raw.exec(`INSERT INTO turn_attempts(attempt_id, actor_id, turn_id, lease_epoch, started_at, updated_at)
    VALUES ('a', 'worker', 't', 1, 100000, 100000)`);
  const observe = createPostEndObserver({
    actor: { id: 'worker', parentId: 'parent' }, turnId: 't', leaseEpoch: 1,
    turnStartedAt: Date.now(), preTurnSentMaxSeq: 1, store: k.store, driver: 'codex', policy, env: {},
  });
  const reap = t.mock.fn();
  const finish = observe(watchdog, controller.signal, reap)!;
  const post = (payload = {}, target = 'parent', delay = 0) =>
    k.db.raw.prepare(`INSERT INTO inbox(target_actor_id, sender_id, kind, payload, deliver_at, created_at)
      VALUES (?, 'worker', 'message', ?, ?, ?)`).run(target,
        JSON.stringify({ body: 'private report', turnId: 't', end: true, ...payload }), Date.now() + delay, Date.now());
  post(); // Same-millisecond row from before dispatch.
  return { k, logs, watchdog, controller, post, finish, observe, reap };
}

it('warns and reaps once 60s from the first committed end even with no more events', t => {
  const { logs, watchdog, controller, post, finish, observe, reap } = setup(t);
  t.mock.timers.tick(275);
  watchdog.onRuntimeEvent?.('prompt_pending', 'oar-codex');
  watchdog.onRuntimeEvent?.('tool_use');
  watchdog.onToolStart('id', 'shell', 'private command');
  post();
  t.mock.timers.tick(725);
  assert.equal(logs[0]?.event, 'turn.post_end_observed');
  post();
  t.mock.timers.tick(59_274);
  assert.equal(logs.length, 1);
  assert.equal(reap.mock.callCount(), 0);
  t.mock.timers.tick(1);
  assert.equal(reap.mock.callCount(), 1);
  const warning = logs[1]!;
  assert.equal(warning.event, 'turn.post_end_stall_warning');
  assert.equal(warning.postEndElapsedMs, 60_000);
  assert.equal(warning.hardTurnTimeoutMs, 10_800_000);
  assert.equal(warning.driver, 'oar-codex');
  assert.equal(warning.postSeq, 2);
  assert.equal(warning.inFlightTools, 1);
  assert.equal(warning.lastEventKind, 'tool_use');
  assert.equal(warning.lastEventAgeMs, 60_000);
  assert.equal(warning.promptSettled, false);
  assert.equal(warning.turnEnded, false);
  assert.doesNotMatch(JSON.stringify(logs), /private/);
  t.mock.timers.tick(120_000);
  assert.equal(logs.length, 2);
  assert.equal(reap.mock.callCount(), 1);
  assert.equal(controller.signal.aborted, false);
  assert.equal(watchdog.activeToolCount(), 1);
  watchdog.onToolEnd('id');
  watchdog.onRuntimeEvent?.('turn_ended');
  finish();
  assert.equal(logs[2]?.postEndSettleMs, 180_000);
  assert.equal(logs[2]?.turnEnded, true);
  assert.equal(observe(watchdog, controller.signal), undefined);
});

for (const mode of ['fast', 'normal', 'abort'] as const) {
  it(`${mode} clears the diagnostic timer and never warns`, t => {
    const { logs, controller, post, finish } = setup(t);
    const clear = t.mock.method(globalThis, 'clearTimeout');
    post();
    const elapsed = mode === 'fast' ? 52 : 5_000;
    t.mock.timers.tick(elapsed);
    const before = clear.mock.callCount();
    if (mode === 'abort') controller.abort();
    else finish();
    assert.ok(clear.mock.callCount() > before);
    assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
    t.mock.timers.tick(120_000);
    assert.deepEqual(logs.map(l => l.event), ['turn.post_end_observed',
      mode === 'abort' ? 'turn.post_end_abort' : 'turn.post_end_settled']);
    if (mode !== 'abort') assert.equal(logs[1]?.postEndSettleMs, elapsed);
    finish();
    assert.equal(logs.filter(l => l.event === 'turn.post_end_settled').length, 1);
  });
}

it('ignores progress, timers, other turns, missing stamps, empty bodies and non-parent messages', t => {
  const { logs, post, finish } = setup(t);
  post({ end: false });
  post({ turnId: 'old' });
  post({ turnId: undefined });
  post({ body: '  ' });
  post({}, 'parent', 500);
  post({ when: 'every 1h' });
  post({}, 'other');
  t.mock.timers.tick(70_000);
  finish();
  assert.equal(logs.length, 0);
});

it('a transient read error does not move the deadline or abort execution', t => {
  const { k, logs, controller, post, finish } = setup(t);
  const reads = t.mock.method(k.store.inbox, 'sentSince');
  reads.mock.mockImplementationOnce(() => { throw new Error('busy'); });
  post();
  t.mock.timers.tick(1_000);
  assert.equal(logs.length, 0);
  t.mock.timers.tick(1_000);
  t.mock.timers.tick(58_000);
  assert.equal(reads.mock.callCount(), 2);
  assert.equal(logs[1]?.event, 'turn.post_end_stall_warning');
  assert.equal(logs[1]?.postEndElapsedMs, 60_000);
  assert.equal(controller.signal.aborted, false);
  finish();
});

it('rechecks the lease when the timer fires', t => {
  const { logs, post, k, finish, reap } = setup(t);
  post();
  t.mock.timers.tick(1_000);
  k.db.raw.exec("UPDATE turn_attempts SET status = 'superseded'");
  t.mock.timers.tick(60_000);
  finish();
  assert.deepEqual(logs.map(l => l.event), ['turn.post_end_observed']);
  assert.equal(reap.mock.callCount(), 0);
});

async function runPostEndTurn(t: TestContext, stall: boolean) {
  const k = await createTestKernel('leaf-post-end-');
  t.after(k.cleanup);
  const logs = captureLogs(t);
  const actorId = 'worker-post-end';
  await k.client.upsertActor({ id: 'root', kind: 'root', name: 'root', status: 'idle', model: 'mock' });
  const { id: issueId } = await k.client.request<{ id: string }>({
    op: 'issue.create', issue: { title: 'Report', createdBy: 'user', assigneeId: 'root' },
  });
  await k.client.upsertActor({
    id: actorId, kind: 'worker', name: actorId, parentId: 'root', status: 'idle',
    model: 'delegate:codex', workDir: k.workDir, issueId,
  });
  const { inboxSeq } = await k.client.postInbox({
    targetActorId: actorId, senderId: 'root', kind: 'delegate', refId: issueId, payload: { goal: 'Report' },
  });
  const summary = await runTurnLoop({
    actorId, sessionId: 'sess-post-end', dbPath: k.dbPath, tracesDir: k.tracesDir, socketPath: k.sockPath,
    env: { ...process.env, LEAF_TURN_POST_END_WARNING_MS: '40', LEAF_TURN_POST_END_REAP_MS: stall ? '80' : '5000' },
    delegateExecutor: {
      async runDelegate(req, onEvent, signal) {
        onEvent?.({ type: 'runtime_phase', phase: 'prompt_pending', driver: 'oar-codex' });
        onEvent?.({ type: 'tool_use', name: 'shell', callId: 'post' });
        const res = await runCtxMain(['post', '--to', 'parent', '--read', 'soon', '--end', '-m', 'done'],
          { env: req.runtimeEnv, cwd: req.cwd });
        assert.equal(res.exitCode, 0);
        if (stall) {
          await new Promise<void>((resolve, reject) => {
            if (signal!.aborted) return resolve();
            const timer = setTimeout(() => reject(new Error('delegate was never stopped')), 2000);
            signal!.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
          });
          assert.equal(signal!.reason, 'ctx_post_end_cutoff');
          throw Object.assign(new Error('aborted'), { code: 'ABORTED' });
        }
        await new Promise(resolve => setTimeout(resolve, 150));
        assert.equal(signal?.aborted, false);
        onEvent?.({ type: 'tool_result', name: 'shell', callId: 'post', output: 'ok' });
        onEvent?.({ type: 'runtime_phase', phase: 'turn_ended', driver: 'oar-codex' });
        onEvent?.({ type: 'runtime_phase', phase: 'prompt_settled', driver: 'oar-codex' });
        return { exitCode: 0, text: 'done' };
      },
    },
  });
  assert.equal(summary.status, 'completed', summary.reason);
  assert.deepEqual(summary.drainedInboxSeqs, [inboxSeq]);
  if (stall) {
    assert.deepEqual(logs.map(l => l.event), [
      'turn.post_end_observed', 'turn.post_end_stall_warning', 'turn.post_end_abort', 'turn.post_end_settled',
    ]);
    assert.equal(logs[3]?.aborted, true);
    return;
  }
  assert.deepEqual(logs.map(l => l.event), ['turn.post_end_observed', 'turn.post_end_stall_warning', 'turn.post_end_settled']);
  const warning = logs[1]!;
  assert.equal(warning.actorId, actorId);
  assert.equal(warning.turnId, summary.turnId);
  assert.equal(warning.driver, 'oar-codex');
  assert.equal(warning.thresholdMs, 40);
  assert.equal(warning.inFlightTools, 1);
  assert.equal(warning.lastEventKind, 'tool_use');
  assert.equal(logs[2]?.inFlightTools, 0);
  assert.equal(logs[2]?.promptSettled, true);
  assert.equal(logs[2]?.turnEnded, true);
  assert.equal(logs[2]?.aborted, false);
}

it('real ctx post --end settles successfully after reaping a stuck delegate', t => runPostEndTurn(t, true));
it('real ctx post --end settles successfully after a normal exit', t => runPostEndTurn(t, false));

it('reaps non-end parent reports after sliding quiet window only when zero tools are in flight and no progress arrives', t => {
  const k = createTestStore('leaf-post-report-');
  t.after(k.cleanup);
  const logs = captureLogs(t);
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 200_000 });
  const watchdog = createTurnWatchdog(policy, () => assert.fail('unexpected timeout'));
  t.after(() => watchdog.dispose());
  const controller = new AbortController();
  k.db.raw.exec(`INSERT INTO turn_attempts(attempt_id, actor_id, turn_id, lease_epoch, started_at, updated_at)
    VALUES ('a-soft', 'worker', 't-soft', 1, 200000, 200000)`);
  const observe = createPostEndObserver({
    actor: { id: 'worker', parentId: 'parent' }, turnId: 't-soft', leaseEpoch: 1,
    turnStartedAt: Date.now(), preTurnSentMaxSeq: 0, store: k.store, driver: 'codex', policy,
    env: { LEAF_TURN_POST_REPORT_IDLE_REAP_MS: '10000' },
  });
  const reap = t.mock.fn();
  const finish = observe(watchdog, controller.signal, reap)!;

  // Worker sends a parent report WITHOUT --end (e.g. `ctx post --to parent` or `ctx issue say --to parent`).
  k.db.raw.prepare(`INSERT INTO inbox(target_actor_id, sender_id, kind, payload, deliver_at, created_at)
    VALUES ('parent', 'worker', 'message', ?, ?, ?)`).run(
    JSON.stringify({ body: 'milestone update', turnId: 't-soft', end: false }), Date.now(), Date.now(),
  );

  // Negative 1: while a tool is in flight, the non-end quiet timer must NEVER reap even past 10s.
  watchdog.onToolStart('cmd-1', 'bash', 'npm test');
  t.mock.timers.tick(25_000);
  assert.equal(reap.mock.callCount(), 0);

  // Negative 2: tool finishes, then worker emits ongoing progress frames -> sliding timer resets!
  watchdog.onToolEnd('cmd-1');
  t.mock.timers.tick(6_000);
  assert.equal(reap.mock.callCount(), 0);
  watchdog.onActivity(); // fresh streaming progress at +6s
  t.mock.timers.tick(6_000); // only 6s quiet since last progress (< 10s)
  assert.equal(reap.mock.callCount(), 0);

  // Positive: after full 10s quiet with zero in-flight tools and no further frames, observer reaps cleanly.
  t.mock.timers.tick(4_500);
  assert.equal(reap.mock.callCount(), 1);
  assert.equal(logs.at(-1)?.event, 'turn.post_report_idle_reap');
  assert.equal(logs.at(-1)?.inFlightTools, 0);
  finish();
});
