import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import path from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { promisify } from 'node:util';
import { createSandboxDriver } from '../../execd/src/index.ts';
import { FeedReadOnlyQueries, ReadOnlyStoreContext } from '../../store/src/index.ts';
import { runFixtureTurn } from './helpers/mock-turn.ts';
import { runTurnLoop } from '../src/runner-loop.ts';
import { ToolExecutorBridge, type ModelResponse } from '../src/index.ts';
import { createTestKernel } from './helpers/kernel.ts';

async function setup(t: TestContext) {
  const k = await createTestKernel('leaf-i4793-', { idleSweepIntervalMs: 0 });
  t.after(k.cleanup);
  const actorId = 'agent1';
  await k.client.upsertActor({ id: actorId, name: 'Master', kind: 'root', status: 'idle',
    workDir: k.workDir, model: 'openai/gpt-4o' });
  await k.client.createIssue({ id: 'I111', title: 'First', createdBy: 'user', assigneeId: actorId });
  const config = { actorId, dbPath: k.dbPath, tracesDir: k.tracesDir, socketPath: k.sockPath,
    retryMaxAttempts: 3, retryBackoffMs: [0, 0, 0] };
  const ask = async (refId?: string) => (await k.client.postInbox({
    targetActorId: actorId, senderId: 'user', kind: refId ? 'issue_say' : 'user_message',
    refId, payload: { noInterrupt: true, text: 'question ' + (refId ?? 'chat') },
  })).inboxSeq;
  const alerts = () => k.store.inbox.peek('user').filter(m => m.payload.event === 'turn.zero_delivery_guard');
  const alertTargets = () => alerts().map(m => [m.refId, m.payload.inboxSeqs]);
  const hints = () => k.store.inbox.peek('agent1').filter(m => m.kind === 'delivery_hint');
  const targets = () => {
    assert.deepEqual(alerts(), [], 'clean-exit zero delivery must never inject a user-facing alert');
    return hints().flatMap(m =>
      ((m.payload.unansweredThreads as Array<{ issueId: string | null; inboxSeqs: number[] }> | undefined) ?? [])
        .map(t => [t.issueId, t.inboxSeqs]),
    );
  };
  const api = (sessionId: string, generate: (step: number) => Promise<Record<string, unknown> | Record<string, unknown>[]>) => {
    let step = 0;
    return runFixtureTurn({
      ...config, sessionId, runtimeMode: 'api', midTurnInjectMode: 'tool_result_note',
      toolExecutor: new ToolExecutorBridge({ tracesDir: k.tracesDir, runtime: {
        worktreeRoot: k.workDir, writeScope: ['.'], actorId, actorKind: 'root',
        sandbox: createSandboxDriver({ mode: 'local' }),
      } }),
      provider: { kind: 'mock', async generate(): Promise<ModelResponse> {
        const args = await generate(++step);
        const toolCalls = (Array.isArray(args) ? args : [args]).map((post, index) =>
          ({ tool: 'post', callId: sessionId + step + '-' + index, args: post }));
        return { text: '', stopReason: 'tool_calls', toolCalls,
          usage: { inputTokens: 1, outputTokens: 1, costCents: 0 } };
      } },
    });
  };
  const ctx = async (turnEnv: NodeJS.ProcessEnv, ...args: string[]) => {
    const cli = path.resolve(import.meta.dirname, '../../cli/bin/ctx.mjs');
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH, HOME: k.dir, TMPDIR: k.dir,
      ...(process.env.NODE_COMPILE_CACHE ? { NODE_COMPILE_CACHE: process.env.NODE_COMPILE_CACHE } : {}),
      ...(process.env.NODE_DISABLE_COMPILE_CACHE ? { NODE_DISABLE_COMPILE_CACHE: process.env.NODE_DISABLE_COMPILE_CACHE } : {}),
      ...(process.env.LEAF_TEST_FAST_SQLITE ? { LEAF_TEST_FAST_SQLITE: process.env.LEAF_TEST_FAST_SQLITE } : {}),
      LEAF_STATE_DB: k.dbPath, LEAF_DATA_DIR: k.dir, LEAF_TRACES_DIR: k.tracesDir,
      LEAF_KERNEL_SOCK: k.sockPath, LEAF_KERNEL_SOCKET: k.sockPath, LEAF_ACTOR_ID: 'agent1',
      LEAF_TURN_ID: turnEnv.LEAF_TURN_ID, LEAF_LEASE_EPOCH: turnEnv.LEAF_LEASE_EPOCH,
    };
    return (await promisify(execFile)(process.execPath, [cli, ...args], { env, cwd: k.workDir })).stdout;
  };
  return { ...k, config, ask, alerts, alertTargets, hints, targets, api, ctx };
}

const success = { exitCode: 0, signal: null, timedOut: false, aborted: false, stderr: '', durationMs: 1 };

describe('owner reply progress', { concurrency: 4 }, () => {

for (const mode of ['delegate', 'delegate-wait', 'wait']) {
  it('clean CLI yield with real ctx ' + mode + ' does not settle chat with a failure', async t => {
    const k = await setup(t);
    const main = await k.ask();
    const result = await runTurnLoop({
      ...k.config, sessionId: mode, runtimeMode: 'agy-cli',
      agyCliExecutor: async req => {
        if (mode !== 'wait') {
          await k.ctx(req.env, 'delegate', 'agy', 'inspect', '--issue', 'I111', '--id', 'child');
        }
        if (mode !== 'delegate') {
          await k.ctx(req.env, 'wait', mode === 'wait' ? 'until:5m' : 'child', '--register-only');
        }
        req.onEvent({ type: 'result', sessionId: mode, text: 'Waiting' });
        return success;
      },
    });
    assert.equal(result.status, 'completed', result.reason);
    assert.deepEqual(result.drainedInboxSeqs, [main]);
    assert.deepEqual(k.targets(), []);
    assert.equal(k.store.inbox.peek('agent1').some(m => m.kind === 'delivery_hint'), false);
    assert.equal(k.store.messages.listByActor('agent1').some(m => m.meta?.zeroDeliveryGuard), false);
  });
}

it('API wait and end commit together, cancelled waits no longer defer the guard', async t => {
  const k = await setup(t);
  await k.ask();
  const yielded = await k.api('api-wait', async () => ({ waits: 'until:5m', end: true }));
  assert.equal(yielded.status, 'completed', yielded.reason);
  assert.deepEqual(k.targets(), []);
  const wait = k.db.raw.prepare("SELECT id FROM actor_waits WHERE actor_id='agent1' AND status='waiting'").get();
  assert.ok(wait);
  await k.client.request({ op: 'wait.cancel', waitId: String(wait.id) });
  const later = await k.ask();
  const silent = await k.api('api-cancelled', async () => ({ end: true }));
  assert.equal(silent.status, 'completed', silent.reason);
  assert.deepEqual(k.targets(), [[null, [later]]]);
});

it('running child defers only its own question, a finished child cannot hide silence', async t => {
  const k = await setup(t);
  await k.client.upsertActor({ id: 'child', name: 'Child', kind: 'worker', parentId: 'agent1', issueId: 'I111', status: 'idle' });
  const main = await k.ask();
  await k.ask('I111');
  k.db.raw.exec("UPDATE actors SET status='running' WHERE id='child'");
  const silent = (sessionId: string) => k.api(sessionId, async () => ({ end: true }));
  assert.equal((await silent('running')).status, 'completed');
  assert.deepEqual(k.targets(), [[null, [main]]]);
  await k.ask();
  assert.equal((await silent('yield')).status, 'completed');
  assert.deepEqual(k.targets(), []);
  k.db.raw.exec("UPDATE actors SET status='idle' WHERE id='child'");
  const later = await k.ask();
  assert.equal((await silent('idle')).status, 'completed');
  assert.deepEqual(k.targets(), [[null, [later]]]);
});

it('failed CLI writeback details stay internal, including the entire issue feed payload', async t => {
  const k = await setup(t);
  const main = await k.ask();
  const issue = await k.ask('I111');
  const result = await runTurnLoop({
    ...k.config, sessionId: 'draft', runtimeMode: 'agy-cli',
    agyCliExecutor: async req => {
      req.onEvent({ type: 'tool_start', toolName: 'bash', callId: 'c1',
        input: { command: 'ctx post --to user --body PRIVATE_DRAFT' } });
      req.onEvent({ type: 'tool_end', toolName: 'bash', callId: 'c1', isError: true });
      req.onEvent({ type: 'result', sessionId: 'draft', text: 'UNPOSTED' });
      return success;
    },
  });
  assert.equal(result.status, 'completed', result.reason);
  assert.deepEqual(k.alertTargets(), [[null, [main]], ['I111', [issue]]]);
  const meta = k.store.messages.listByActor('agent1').find(m => m.meta?.zeroDeliveryGuard)?.meta;
  assert.match(JSON.stringify(meta?.failedWriteback), /PRIVATE_DRAFT/);
  const unsafe = /failedWriteback|sampleError|PRIVATE_DRAFT|UNPOSTED|ctx post/;
  for (const row of k.alerts()) assert.doesNotMatch(JSON.stringify(row.payload), unsafe);
  // Older releases may already have written a diagnostic into the inbox.
  const legacyAlert = await k.client.postInbox({ targetActorId: 'user', senderId: 'agent1', kind: 'alert', refId: 'I111',
    payload: { text: 'Legacy', failedWriteback: { sampleError: 'PRIVATE_DRAFT' } } });
  const ro = new ReadOnlyStoreContext({ dbPath: k.dbPath, tracesDir: k.tracesDir });
  try {
    const feed = new FeedReadOnlyQueries(ro);
    const mappedAlert = feed.getInboxRowBySeq(legacyAlert.inboxSeq);
    assert.equal(mappedAlert?.target_actor_id, 'user');
    assert.doesNotMatch(JSON.stringify(mappedAlert), unsafe);
    assert.doesNotMatch(JSON.stringify(feed.readUnifiedRecentFeed(50, 'agent1')), unsafe);
  } finally {
    ro.close();
  }
});

it('recovered API post error plus a real issue close and another final reply never alert main', async t => {
  const k = await setup(t);
  await k.client.createIssue({ id: 'I222', title: 'Second', createdBy: 'user', assigneeId: 'agent1' });
  await k.ask('I111');
  await k.ask('I222');
  const result = await k.api('close', async step => {
    if (step === 1) return { to: 'user', kind: 'issue_say', issueId: 'bad', body: 'invalid' };
    await k.client.request({ op: 'issue.close', close: { issueId: 'I111', closedBy: 'agent1',
      status: 'done', summary: 'Completed', exposeToOwner: true } });
    return { to: 'user', kind: 'issue_say', issueId: 'I222', body: 'Replied', end: true };
  });
  assert.equal(result.status, 'completed', result.reason);
  assert.equal(result.stepsCompleted, 2);
  assert.deepEqual(k.store.inbox.sentSince('agent1', 0).map(m => [m.kind, m.refId]), [['issue.closed', 'I111'], ['issue_say', 'I222']]);
  assert.deepEqual(k.targets(), []);
});

for (const reply of [false, true]) {
  it('an API post generated before a same-thread follow-up cannot answer it, later answer=' + reply, async t => {
    const k = await setup(t);
    await k.ask();
    let mid = 0;
    const result = await k.api('mid', async step => {
      if (step === 1) {
        mid = await k.ask();
        return { to: 'user', body: 'Answer to the initial question' };
      }
      return reply ? { to: 'user', body: 'Answer to the follow-up', end: true } : { end: true };
    });
    assert.equal(result.status, 'completed', result.reason);
    assert.ok(result.drainedInboxSeqs.includes(mid));
    assert.ok(k.store.inbox.peek('user')[0]!.seq > mid);
    assert.deepEqual(k.targets(), reply ? [] : [[null, [mid]]]);
  });
}

it('API retry preserves both the answered claim and the consumed unanswered mid-turn issue', async t => {
  const k = await setup(t);
  const main = await k.ask();
  let issue = 0;
  const first = await k.api('api-first', async step => {
    if (step === 1) {
      issue = await k.ask('I111');
      return { to: 'user', body: 'Chat answered' };
    }
    if (step === 2) return { to: 'agent1', body: 'Internal progress', read: 'next' };
    throw new Error('502 bad gateway');
  });
  assert.equal(first.status, 'failed');
  assert.deepEqual(first.drainedInboxSeqs, [issue]);
  const retryMeta = k.store.messages.listByActor('agent1').find(m => m.meta?.ownerReplyState)?.meta;
  assert.deepEqual(retryMeta?.ownerReplyState, { answered: [main], pending: [issue] });
  assert.deepEqual(k.targets(), []);
  const retry = await k.api('api-retry', async () => ({ end: true }));
  assert.equal(retry.status, 'completed', retry.reason);
  assert.ok(retry.drainedInboxSeqs.includes(main));
  assert.deepEqual(k.targets(), [['I111', [issue]]]);
});

it('CLI retry does not revive a chat message answered before a 502', async t => {
  const k = await setup(t);
  const main = await k.ask();
  const first = await runTurnLoop({
    ...k.config, sessionId: 'cli-first', runtimeMode: 'agy-cli',
    agyCliExecutor: async () => {
      await k.client.postInbox({ targetActorId: 'user', senderId: 'agent1', kind: 'message', payload: { body: 'Answer' } });
      return { ...success, exitCode: 1, stderr: 'transient 502 bad gateway' };
    },
  });
  assert.equal(first.status, 'failed');
  assert.deepEqual(first.drainedInboxSeqs, []);
  const retry = await runTurnLoop({
    ...k.config, sessionId: 'cli-retry', runtimeMode: 'agy-cli',
    agyCliExecutor: async req => {
      req.onEvent({ type: 'result', sessionId: 'cli-retry', text: 'Finished' });
      return success;
    },
  });
  assert.equal(retry.status, 'completed', retry.reason);
  assert.ok(retry.drainedInboxSeqs.includes(main));
  assert.deepEqual(k.targets(), []);
});

it('real ctx inbox --take during a CLI turn includes the newly consumed issue', async t => {
  const k = await setup(t);
  await k.ask();
  let issue = 0;
  let taken = '';
  const result = await runTurnLoop({
    ...k.config, sessionId: 'cli-take', runtimeMode: 'agy-cli',
    agyCliExecutor: async req => {
      await k.client.postInbox({ targetActorId: 'user', senderId: 'agent1', kind: 'message', payload: { body: 'Answer' } });
      issue = await k.ask('I111');
      // This post was in flight before the model read the follow-up. Its higher
      // seq alone cannot cover the question.
      await k.client.postInbox({ targetActorId: 'user', senderId: 'agent1', kind: 'issue_say',
        refId: 'I111', payload: { text: 'Earlier update' } });
      taken = await k.ctx(req.env, 'inbox', '--take', '--json');
      req.onEvent({ type: 'result', sessionId: 'cli-take', text: 'Done' });
      return success;
    },
  });
  assert.equal(result.status, 'completed', result.reason);
  assert.match(taken, /question I111/);
  assert.deepEqual(k.targets(), [['I111', [issue]]]);
});

it('scheduled API end post leaves chat unanswered', async t => {
  const k = await setup(t);
  const main = await k.ask();
  const result = await k.api('scheduled', async () => ({ to: 'user', end: true, body: 'Later', when: 'every 30m' }));
  assert.equal(result.status, 'completed', result.reason);
  assert.deepEqual(k.targets(), [[null, [main]]]);
  const post = k.store.inbox.sentSince('agent1', 0).find(m => m.kind === 'message');
  assert.ok(post);
  assert.ok(post.deliverAt > post.createdAt);
});

for (const payload of [{}, { text: '   ' }]) {
  it('empty user inbox row leaves chat unanswered ' + JSON.stringify(payload), async t => {
    const k = await setup(t);
    const main = await k.ask();
    const result = await k.api('empty-row', async () => {
      await k.client.postInbox({ targetActorId: 'user', senderId: 'agent1', kind: 'message', payload });
      return { end: true };
    });
    assert.equal(result.status, 'completed', result.reason);
    assert.deepEqual(k.targets(), [[null, [main]]]);
    const post = k.store.inbox.sentSince('agent1', 0).find(m => m.kind === 'message');
    assert.ok(post);
    assert.equal(String(post.payload.text ?? '').trim(), '');
  });
}

it('ctx post --reply-to quotes a message without moving it out of the main feed', async t => {
  const k = await setup(t);
  const main = await k.ask();
  const issue = await k.ask('I111');
  const result = await runTurnLoop({
    ...k.config, sessionId: 'cli-quote', runtimeMode: 'agy-cli',
    agyCliExecutor: async req => {
      await k.ctx(req.env, 'post', '--to', 'user', '--reply-to', 'inbox:' + main, '-m', 'Chat reply');
      await k.ctx(req.env, 'post', '--to', 'user', '--reply-to', 'inbox:' + issue, '--ref', 'I111', '-m', 'Issue reply');
      req.onEvent({ type: 'result', sessionId: 'cli-quote', text: 'Done' });
      return success;
    },
  });
  assert.equal(result.status, 'completed', result.reason);
  assert.deepEqual(k.store.inbox.peek('user').map(m => [m.refId, m.payload.replyTo]),
    [[null, 'inbox:' + main], ['I111', 'inbox:' + issue]]);
  assert.deepEqual(k.targets(), []);
  const ro = new ReadOnlyStoreContext({ dbPath: k.dbPath, tracesDir: k.tracesDir });
  try {
    const feed = new FeedReadOnlyQueries(ro);
    const chat = feed.readUnifiedRecentFeed(50, 'agent1', undefined, { scope: 'main' });
    assert.deepEqual(chat.filter(m => m.replyTo).map(m => [m.text, m.replyTo]), [['Chat reply', 'inbox:' + main]]);
    const all = feed.readUnifiedRecentFeed(50, 'agent1');
    assert.ok(all.some(m => m.text === 'Issue reply' && m.about === 'I111' && m.replyTo === 'inbox:' + issue));
  } finally {
    ro.close();
  }
});

for (const args of [
  { refId: 'inbox:1', body: 'Invisible quote' },
  { kind: 'issue.request', body: 'Request' },
  { kind: 'issue.closed', issueId: 'I111', body: 'Not a close event' },
]) {
  it('invisible or synthetic API post cannot cover a reply ' + JSON.stringify(args), async t => {
    const k = await setup(t);
    const seq = await k.ask(args.issueId);
    const result = await k.api('hidden', async () => ({ to: 'user', end: true, ...args }));
    assert.equal(result.status, 'completed', result.reason);
    assert.deepEqual(k.targets(), [[args.issueId ?? null, [seq]]]);
    assert.ok(k.store.inbox.peek('user').some(m => m.kind === (args.kind ?? 'message')));
  });
}

it('empty synthetic issue.closed row cannot cover a reply', async t => {
  const k = await setup(t);
  const seq = await k.ask('I111');
  const result = await k.api('hidden-empty-close', async () => {
    await k.client.postInbox({ targetActorId: 'user', senderId: 'agent1', kind: 'issue.closed', refId: 'I111', payload: {} });
    return { end: true };
  });
  assert.equal(result.status, 'completed', result.reason);
  assert.deepEqual(k.targets(), [['I111', [seq]]]);
  assert.ok(k.store.inbox.peek('user').some(m => m.kind === 'issue.closed'));
});

it('a fabricated issue.closed row cannot reuse an actual close event id', async t => {
  const k = await setup(t);
  await k.client.createIssue({ id: 'I222', title: 'Other issue', createdBy: 'user', assigneeId: 'agent1' });
  await k.client.request({ op: 'issue.close', close: { issueId: 'I222', closedBy: 'agent1',
    status: 'done', summary: 'Completed', exposeToOwner: true } });
  const real = k.store.inbox.sentSince('agent1', 0).find(m => m.kind === 'issue.closed')!;
  assert.ok(real.payload.closeEventId);
  const issue = await k.ask('I111');
  const result = await k.api('spoof', async () => {
    await k.client.postInbox({ targetActorId: 'user', senderId: 'agent1', refId: 'I111', kind: 'issue.closed',
      payload: { ...real.payload, issueId: 'I111' } });
    return { end: true };
  });
  assert.equal(result.status, 'completed', result.reason);
  assert.deepEqual(k.targets(), [['I111', [issue]]]);
});

for (const key of ['cmid:reuse', 'im:reuse', 'replace']) {
  it('a reused key only covers a sampled follow-up if it creates a new reply ' + key, async t => {
    const k = await setup(t);
    await k.ask();
    let mid = 0;
    let old = 0;
    const result = await k.api('repeat', async step => {
      if (step === 1) {
        mid = await k.ask();
        return { to: 'user', body: 'OLD', key };
      }
      old = k.store.inbox.peek('user')[0]!.seq;
      return { to: 'user', body: 'NEW', key, end: true };
    });
    assert.equal(result.status, 'completed', result.reason);
    assert.ok(old > mid && result.drainedInboxSeqs.includes(mid));
    const replies = k.store.inbox.peek('user').filter(m => m.dedupKey === key);
    assert.equal(replies.length, 1);
    const replaced = key === 'replace';
    assert.equal(replies[0]!.payload.text, replaced ? 'NEW' : 'OLD');
    assert.equal(replies[0]!.seq > old, replaced);
    assert.deepEqual(k.targets(), replaced ? [] : [[null, [mid]]]);
  });
}

for (const key of ['normal_key', 'cmid:chat']) {
  it('only the surviving conversation is answered after cross-thread key reuse ' + key, async t => {
    const k = await setup(t);
    const main = await k.ask();
    const issue = await k.ask('I111');
    const result = await k.api('move', async step => step === 1
      ? { to: 'user', body: 'CHAT', key }
      : { to: 'user', kind: 'issue_say', issueId: 'I111', body: 'ISSUE', key, end: true });
    assert.equal(result.status, 'completed', result.reason);
    const changed = key === 'normal_key';
    assert.deepEqual(k.store.inbox.peek('user').filter(m => m.dedupKey === key).map(m => m.payload.text),
      [changed ? 'ISSUE' : 'CHAT']);
    assert.deepEqual(k.targets(), changed ? [[null, [main]]] : [['I111', [issue]]]);
  });
}

it('a permanent key used before the turn does not answer a new input', async t => {
  const k = await setup(t);
  await k.client.postInbox({ targetActorId: 'user', senderId: 'agent1', kind: 'message',
    payload: { text: 'Earlier' }, dedupKey: 'cmid:earlier' });
  const main = await k.ask();
  const result = await k.api('prior', async () => ({ to: 'user', key: 'cmid:earlier', body: 'No-op', end: true }));
  assert.equal(result.status, 'completed', result.reason);
  assert.deepEqual(k.targets(), [[null, [main]]]);
});

for (const replace of [false, true]) {
  it('recheck replaceable answers across retries, replaced=' + replace, async t => {
    const k = await setup(t);
    const main = await k.ask();
    await k.ask('I111');
    const first = await k.api('before', async step => {
      if (step === 1) return { to: 'user', body: 'CHAT', key: 'old' };
      throw new Error('502 bad gateway');
    });
    assert.equal(first.status, 'failed');
    const second = await k.api('retry', async () => ({
      to: 'user', kind: 'issue_say', issueId: 'I111', body: 'ISSUE', key: replace ? 'old' : 'new', end: true,
    }));
    assert.equal(second.status, 'completed', second.reason);
    assert.equal(k.store.inbox.peek('user').some(m => m.payload.text === 'CHAT'), !replace);
    assert.deepEqual(k.targets(), replace ? [[null, [main]]] : []);
  });
}

for (const key of ['batch', 'cmid:batch']) {
  it('posts sharing a key in one final batch count only the surviving reply ' + key, async t => {
    const k = await setup(t);
    const main = await k.ask();
    const issue = await k.ask('I111');
    const result = await k.api('batch', async () => [
      { to: 'user', body: 'First', key },
      { to: 'user', kind: 'issue_say', issueId: 'I111', body: 'Last', key, end: true },
    ]);
    assert.equal(result.status, 'completed', result.reason);
    assert.equal(result.stepsCompleted, 1);
    const replaced = key === 'batch';
    assert.deepEqual(k.store.inbox.peek('user').filter(m => m.dedupKey === key).map(m => m.payload.text),
      [replaced ? 'Last' : 'First']);
    assert.deepEqual(k.targets(), replaced ? [[null, [main]]] : [['I111', [issue]]]);
  });
}

for (const drained of [true, false]) {
  it('ordinary key reuse keeps drained replies and open requests on other issues, drained=' + drained, async t => {
    const k = await setup(t);
    await k.ask();
    await k.ask('I111');
    const result = await k.api('keep', async () => {
      const { inboxSeq } = await k.client.postInbox({
        targetActorId: 'user', senderId: 'agent1', kind: 'issue_say', refId: 'I111',
        payload: { text: 'Issue answer' }, dedupKey: 'keep', needsReply: !drained,
      });
      if (drained) await k.client.request({ op: 'inbox.drain', seqs: [inboxSeq], ownerActorId: 'user' });
      return { to: 'user', body: 'Chat answer', key: 'keep', end: true };
    });
    assert.equal(result.status, 'completed', result.reason);
    assert.deepEqual(k.store.inbox.sentSince('agent1', 0).filter(m => m.dedupKey === 'keep').map(m => m.refId), ['I111', null]);
    assert.deepEqual(k.targets(), []);
  });
}

it('waking an existing idle worker via ctx post --ref defers that issue with zero user alert and zero delivery_hint', async t => {
  const k = await setup(t);
  await k.client.upsertActor({
    id: 'carbon', name: 'Carbon', kind: 'worker', parentId: 'agent1', issueId: null, status: 'idle',
  });
  const issueSeq = await k.ask('I111');
  const result = await runTurnLoop({
    ...k.config, sessionId: 'i5104-wake-existing', runtimeMode: 'agy-cli',
    agyCliExecutor: async req => {
      await k.ctx(req.env, 'post', '--to', 'carbon', '--ref', 'I111', '-m', 'Extract technical spec and real context');
      req.onEvent({ type: 'result', sessionId: 'i5104-wake-existing', text: 'Waiting for Carbon on I111.' });
      return success;
    },
  });
  assert.equal(result.status, 'completed', result.reason);
  assert.deepEqual(result.drainedInboxSeqs, [issueSeq]);
  assert.deepEqual(k.alerts(), [], 'waking an existing idle worker must NEVER leak a system alert to Owner');
  assert.deepEqual(k.store.inbox.peek('agent1').filter(m => m.kind === 'delivery_hint'), []);
  assert.equal(k.store.messages.listByActor('agent1').some(m => m.meta?.zeroDeliveryGuard), false);
});

it('API final-step worker dispatch and unrelated non-writeback CLI tool errors both defer cleanly without user alert', async t => {
  const k = await setup(t);
  await k.client.upsertActor({
    id: 'carbon', name: 'Carbon', kind: 'worker', parentId: 'agent1', issueId: 'I111', status: 'idle',
  });
  await k.ask('I111');
  const apiRes = await k.api('i5104-api-worker', async () => ({
    to: 'carbon', body: 'Investigate I111', end: true,
  }));
  assert.equal(apiRes.status, 'completed', apiRes.reason);
  assert.deepEqual(k.alerts(), []);
  assert.deepEqual(k.store.inbox.peek('agent1').filter(m => m.kind === 'delivery_hint'), []);

  await k.ask('I111');
  const cliRes = await runTurnLoop({
    ...k.config, sessionId: 'i5104-nonwriteback-err', runtimeMode: 'agy-cli',
    agyCliExecutor: async req => {
      req.onEvent({ type: 'tool_start', toolName: 'bash', callId: 'rg1', input: { command: 'rg nonexistent src/' } });
      req.onEvent({ type: 'tool_end', toolName: 'bash', callId: 'rg1', isError: true });
      await k.ctx(req.env, 'post', '--to', 'carbon', '--ref', 'I111', '-m', 'Check branch logs');
      req.onEvent({ type: 'result', sessionId: 'i5104-nonwriteback-err', text: 'Waiting for Carbon.' });
      return success;
    },
  });
  assert.equal(cliRes.status, 'completed', cliRes.reason);
  assert.deepEqual(k.alerts(), [], 'unrelated rg exit-1 plus worker dispatch must not alert Owner');
  assert.deepEqual(k.store.inbox.peek('agent1').filter(m => m.kind === 'delivery_hint'), []);
});

it('clean-exit forgotten reply hints the model (waking once to self-heal, bounded against loops) and NEVER injects a user system alert', async t => {
  const k = await setup(t);
  const issueSeq = await k.ask('I111');
  let turn = 0;
  let secondPrompt = '';
  const runBareOrHeal = (sessionId: string, replyOnTurn2: boolean) => runTurnLoop({
    ...k.config, sessionId, runtimeMode: 'agy-cli',
    agyCliExecutor: async req => {
      turn += 1;
      if (turn === 2) {
        const raw = req.stdin ?? '';
        secondPrompt = raw.trim().startsWith('{')
          ? String((JSON.parse(raw) as { message?: { content?: string } }).message?.content ?? raw)
          : raw;
        if (replyOnTurn2) {
          await k.ctx(req.env, 'issue', 'say', 'I111', '--to', 'user', '-m', 'Here is the real reply.');
        }
      }
      req.onEvent({ type: 'result', sessionId, text: 'Bare unposted text' });
      return success;
    },
  });

  // Turn 1: model forgets ctx issue say -> 0 user alerts, waking delivery_hint to model
  const t1 = await runBareOrHeal('i5104-t1', true);
  assert.equal(t1.status, 'completed', t1.reason);
  assert.deepEqual(t1.drainedInboxSeqs, [issueSeq]);
  assert.deepEqual(k.alerts(), [], 'zero_delivery_clean_exit must NEVER inject system alert into Owner feed');
  const hints1 = k.store.inbox.peek('agent1').filter(m => m.kind === 'delivery_hint');
  assert.equal(hints1.length, 1);
  assert.equal(hints1[0]!.readUrgency, 'now');
  assert.equal(hints1[0]!.refId, 'I111');
  assert.deepEqual(hints1[0]!.payload.unansweredThreads, [{ issueId: 'I111', inboxSeqs: [issueSeq] }]);
  assert.equal(k.store.messages.listByActor('agent1').some(m => m.meta?.zeroDeliveryGuard === true), true);

  // Turn 2: wakes automatically via delivery_hint, model sends real reply to Owner
  const t2 = await runBareOrHeal('i5104-t2', true);
  assert.equal(t2.status, 'completed', t2.reason);
  assert.match(secondPrompt, /<sys kind="delivery_hint"[^>]*issue="I111"/);
  assert.match(secondPrompt, /ctx issue say I111 --to user/);
  assert.deepEqual(k.alerts(), []);
  assert.deepEqual(k.store.inbox.peek('agent1').filter(m => m.kind === 'delivery_hint'), []);
  assert.equal(k.store.inbox.peek('user').some(m => m.kind === 'issue_say' && m.refId === 'I111'), true);

  // Anti-loop: if model ignores the self-heal hint, Turn 3 stays idle (no infinite loop)
  turn = 0;
  await k.ask('I111');
  const m1 = await runBareOrHeal('i5104-loop-1', false);
  assert.equal(m1.status, 'completed');
  assert.equal(k.store.inbox.peek('agent1').filter(m => m.kind === 'delivery_hint').length, 1);
  const m2 = await runBareOrHeal('i5104-loop-2', false);
  assert.equal(m2.status, 'completed');
  assert.deepEqual(k.store.inbox.peek('agent1').filter(m => m.kind === 'delivery_hint'), []);
  const m3 = await runBareOrHeal('i5104-loop-3', false);
  assert.equal(m3.status, 'idle');
  assert.deepEqual(k.alerts(), []);

  // Consecutive miss: a new Owner message batched with an existing delivery_hint downgrades
  // the next hint to readUrgency='next' (never self-wake looping) and still emits zero user alerts.
  const firstMiss = await k.ask('I111');
  assert.equal((await k.api('i5104-consec-1', async () => ({ end: true }))).status, 'completed');
  assert.deepEqual(k.hints().map(h => [h.readUrgency, h.payload.inboxSeqs]), [['now', [firstMiss]]]);
  const secondMiss = await k.ask('I111');
  assert.equal((await k.api('i5104-consec-2', async () => ({ end: true }))).status, 'completed');
  assert.deepEqual(k.hints().map(h => [h.readUrgency, h.payload.inboxSeqs]), [['next', [secondMiss]]]);
  assert.deepEqual(k.alerts(), []);
});

it('waking a worker bound to I111 without --ref defers only I111 and still hints model for unanswered main chat', async t => {
  const k = await setup(t);
  await k.client.upsertActor({
    id: 'carbon', name: 'Carbon', kind: 'worker', parentId: 'agent1', issueId: 'I111', status: 'idle',
  });
  const main = await k.ask();
  await k.ask('I111');
  const result = await runTurnLoop({
    ...k.config, sessionId: 'i5104-mixed-worker', runtimeMode: 'agy-cli',
    agyCliExecutor: async req => {
      await k.ctx(req.env, 'post', '--to', 'carbon', '-m', 'Continue I111 investigation');
      req.onEvent({ type: 'result', sessionId: 'i5104-mixed-worker', text: 'Delegated I111' });
      return success;
    },
  });
  assert.equal(result.status, 'completed', result.reason);
  assert.deepEqual(k.alerts(), []);
  assert.deepEqual(k.targets(), [[null, [main]]]);
});
});
