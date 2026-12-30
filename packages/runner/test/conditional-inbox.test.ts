import assert from 'node:assert/strict';
import { it } from 'node:test';
import { runCtxMain } from '../../cli/src/ctx/index.ts';
import { KernelServer, type BoundaryMessageInput } from '../../kernel/src/index.ts';
import { hydrateTurnContext } from './helpers/mock-turn-context.ts';
import { collectHarnessTurnInboxBatch } from '../src/harness-turn-goal.ts';
import { drainMidTurnInboxIntoLastToolResult, formatMidTurnUserUpdateNote, type MidTurnUpdateEntry } from '../src/step-inbox-drain.ts';
import { waitFor } from './helpers/async.ts';
import { createKernelWithClient } from './helpers/kernel.ts';
import { makeIsolatedEnv } from './helpers/tmp.ts';

for (const { when, sender, outcome, restart } of [
  { when: 'if firstjob:idle for 10m timeout 1h', sender: 'root', outcome: 'watched_actor_terminal' },
  { when: 'if firstjob:idle timeout 60ms', sender: 'nextjob', outcome: 'timeout' },
  { when: 'if firstjob:idle timeout 60ms', sender: 'nextjob', outcome: 'timeout', restart: true },
  { when: 'if load5>=0 timeout 1h', sender: 'nextjob', outcome: 'satisfied' },
]) {
  it(`conditional post preserves ${outcome}${restart ? ' on restart' : ''} across runner and ctx`, async t => {
    const k = await createKernelWithClient('leaf-cond-', { idleSweepIntervalMs: 0 });
    let restarted: KernelServer | undefined;
    t.after(async () => {
      await restarted?.close();
      await k.cleanup();
    });
    const { store, kClient, server } = k;
    server.timers.setConditionPollMs(restart ? 60_000 : 15);
    k.db.raw.exec(`
      INSERT INTO actors (id, kind, name, status, parent_id, updated_at) VALUES
        ('root', 'root', 'root', 'idle', NULL, 1),
        ('firstjob', 'worker', 'firstjob', 'running', 'root', 1),
        ('nextjob', 'worker', 'nextjob', 'idle', 'root', 1)`);
    const env = makeIsolatedEnv(k.dir, {
      LEAF_STATE_DB: k.dbPath, LEAF_TRACES_DIR: k.tracesDir,
      LEAF_KERNEL_SOCK: k.sockPath, LEAF_KERNEL_SOCKET: k.sockPath,
      TMPDIR: k.dir, XDG_DATA_HOME: k.dir, LEAF_ACTOR_ID: 'nextjob',
    });
    const ctx = async (args: string[], actor = 'nextjob') => {
      const res = await runCtxMain(args, { env: { ...env, LEAF_ACTOR_ID: actor }, cwd: k.workDir });
      assert.equal(res.exitCode, 0, res.stderr);
      return res.stdout;
    };
    const body = '开始第二批';
    const post = await ctx(['post', '--to', 'nextjob', '--when', when, '-m', body, '--json'], sender);
    const seq = JSON.parse(post).posted.inboxSeq;
    const show = ['show', `inbox:nextjob:${seq}`];
    if (outcome === 'watched_actor_terminal') {
      assert.equal(store.inbox.peek('nextjob', 1).length, 0);
      await kClient.request({ op: 'actor.kill', actorId: 'firstjob', reason: 'crashed' });
    }
    if (restart) {
      const { deliverAt } = JSON.parse(await ctx([...show, '--json']));
      await kClient.close();
      await server.close();
      await waitFor(() => Date.now() >= deliverAt);
      // No consumer should see a bare instruction between deadline and timer commit.
      assert.ok(!store.findCandidateActors(Date.now()).includes('nextjob'));
      assert.deepEqual(store.inbox.peek('nextjob', 1), []);
      assert.equal(JSON.parse(await ctx([...show, '--json'])).status, 'scheduled');
      assert.equal(JSON.parse(await ctx(['inbox', '--take', '--json'])).drained, 0);
      restarted = new KernelServer(k.db, { socketPath: k.sockPath, tracesDir: k.tracesDir, idleSweepIntervalMs: 0 });
      await restarted.start();
    }
    await waitFor(() => store.inbox.peek('nextjob', 1)[0]?.seq === seq);
    const peekedInbox = store.inbox.peek('nextjob', 1);
    const { payload } = peekedInbox[0]!;
    assert.equal(payload.body, body);
    const failed = outcome !== 'satisfied';
    const terminal = outcome === 'watched_actor_terminal';
    assert.equal(payload.timedOut, failed ? true : undefined);
    assert.equal(payload.terminatedReason, terminal ? outcome : undefined);
    assert.equal(payload.terminatedActorId, terminal ? 'firstjob' : undefined);
    assert.equal(typeof payload.conditionSatisfiedAt, failed ? 'undefined' : 'number');

    const params = { store, peekedInbox, env, readTraceBodies: {} };
    const actor = store.actors.get('nextjob')!;
    const api = hydrateTurnContext({ ...params, actorId: actor.id });
    const harness = (isDelegate: boolean) => collectHarnessTurnInboxBatch({
      ...params, actor, existingViewIds: new Set(), isDelegate,
    });
    const item = JSON.parse(await ctx([...show, '--json']));
    const check = (text: string) => {
      assert.ok(text.includes(body), text);
      if (failed) {
        assert.match(text, /条件未满足.*\n开始第二批/);
        assert.ok(text.includes(when), text);
        assert.ok(text.includes('(' + outcome + ')'), text);
        if (terminal) assert.match(text, /firstjob.*已退出或被终止/);
      } else {
        assert.doesNotMatch(text, /条件未满足|timeout|watched_actor_terminal/);
      }
    };
    for (const envelope of [
      String(api.modelMessages.at(-1)!.content),
      harness(false).inboxPromptParts[0]!,
      harness(true).inboxPromptParts[0]!,
    ]) {
      assert.match(envelope, sender === 'root' ? /^<ch:parent / : /^<sys kind="timer" /);
      check(envelope);
    }
    check(await ctx(show));
    assert.equal(item.status, 'queued');
    assert.equal(item.body, body);
    assert.equal(item.when, when);
    assert.ok(item.preview.includes(body), item.preview);
    assert.equal(item.preview.startsWith('[条件未满足'), failed);
    assert.equal(JSON.parse(await ctx(['inbox', '--json'])).queued[0].first, item.preview);
    for (const key of ['timedOut', 'terminatedReason', 'terminatedActorId', 'conditionSatisfiedAt']) {
      assert.equal(item[key], payload[key], key);
      assert.equal(api.pendingInboxPersist[0]!.inboxPayloadMeta?.[key], payload[key], key);
    }
    if (terminal) {
      const tool: BoundaryMessageInput = { id: 'tool1', role: 'tool', kind: 'tool' };
      const result = drainMidTurnInboxIntoLastToolResult({
        store, env, actorId: actor.id, seenInboxSeqs: new Set(), mode: 'tool_result_note',
        modelMessages: [{ role: 'tool', content: 'ok' }], stepMessages: [tool],
      });
      check(result.noteText!);
      check(formatMidTurnUserUpdateNote(tool.meta!.midTurnUserUpdates as MidTurnUpdateEntry[]));
    }
    check(await ctx(['inbox', '--take']));
  });
}

it('a caller cannot prefill a conditional verdict or turn a plain timeout report into a timer', async t => {
  const k = await createKernelWithClient('leaf-cond-', { idleSweepIntervalMs: 0 });
  t.after(k.cleanup);
  k.server.timers.setConditionPollMs(15);
  k.db.raw.exec("INSERT INTO actors (id, kind, name, status, updated_at) VALUES ('root', 'root', 'root', 'idle', 1)");
  const payload = {
    body: 'job result', timedOut: true, conditionSatisfiedAt: 1,
    terminatedReason: 'watched_actor_terminal', terminatedActorId: 'other',
  };
  for (const when of [undefined, 'if load1>=0 timeout 1h']) {
    await k.kClient.request({ op: 'inbox.post', message: {
      targetActorId: 'root', senderId: 'root', kind: 'message', payload: { ...payload, when },
    } });
  }
  await waitFor(() => k.store.inbox.peek('root', 2).length === 2);
  const peekedInbox = k.store.inbox.peek('root', 2);
  assert.equal(peekedInbox[0]!.payload.timedOut, true);
  const actual = peekedInbox[1]!.payload;
  assert.ok(Number(actual.conditionSatisfiedAt) > 1);
  assert.equal(actual.timedOut, undefined);
  assert.equal(actual.terminatedReason, undefined);
  assert.equal(actual.terminatedActorId, undefined);
  const api = hydrateTurnContext({ store: k.store, actorId: 'root', peekedInbox, readTraceBodies: {} });
  for (const msg of api.modelMessages) assert.doesNotMatch(String(msg.content), /条件未满足/);
});
