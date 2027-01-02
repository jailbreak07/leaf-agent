import assert from 'node:assert/strict';
import { it, type TestContext } from 'node:test';
import { resolveLiveTurnIssueId, resolveTurnIssueId } from '../src/boundary-client.ts';
import { runDelegateTurn, type DelegateExecutor } from '../src/harness-turn-runner.ts';
import { createTestKernel } from './helpers/kernel.ts';

async function session(t: TestContext, issueRole: 'lead' | 'candidate' = 'lead') {
  const k = await createTestKernel('lead-delivery-');
  t.after(k.cleanup);
  const { client, store, db, workDir } = k;
  const actorId = 'writer';
  const refId = 'I1';
  await client.upsertActor({ id: 'boss', kind: 'root', name: 'Coordinator', status: 'idle', workDir });
  await client.createIssue({ id: refId, title: 'Draft', createdBy: 'user', assigneeId: 'boss', status: 'doing' });
  await client.upsertActor({
    id: actorId, name: 'Writer', kind: 'worker', parentId: 'boss', status: 'idle', issueId: refId,
    issueRole, workDir, model: 'delegate:agy',
  });
  const question = await client.postInbox({
    targetActorId: actorId, senderId: issueRole === 'lead' ? 'user' : 'boss', kind: 'issue_say',
    refId, readUrgency: 'now', payload: { text: 'Continue' },
  });
  const turnId = 'draft-turn';
  const lease = await client.acquireTurn(actorId, turnId, { inboxSeqs: [question.inboxSeq] });
  assert.equal(lease.ok, true);
  const leaseEpoch = lease.leaseEpoch;
  const run = async (delegateRun: DelegateExecutor['runDelegate']) => {
    try {
      const result = await runDelegateTurn({
        store, client, actor: store.actors.get(actorId)!, peekedInbox: store.inbox.peek(actorId),
        tracesDir: k.tracesDir, sessionId: 'draft', turnId, leaseEpoch, reserveCents: 0, committedSeq: 0,
        sealedCalls: 0, readTraceBodies: {}, dbPath: k.dbPath, env: { LEAF_STATE_DB: k.dbPath },
        requireSandboxedDelegate: true, getInterrupted: () => ({ interrupted: false }),
        turnAbort: new AbortController(), delegateExecutor: { delegateRun },
      });
      assert.equal(result.status, 'completed', result.reason);
    } finally {
      await client.releaseTurn(actorId, turnId, leaseEpoch, { outcome: 'released' });
    }
  };
  return { client, store, db, actorId, turnId, leaseEpoch, refId, run, question };
}

it('keeps simultaneous Owner issues unscoped instead of inheriting one scalar issue', () => {
  const inputs = [
    { kind: 'issue_say', refId: 'I1', readUrgency: 'now', payload: { issueId: 'I1', text: 'first' } },
    { kind: 'issue_say', refId: 'I2', readUrgency: 'now', payload: { issueId: 'I2', text: 'second' } },
  ];
  assert.equal(resolveTurnIssueId(inputs), null);
  assert.equal(resolveLiveTurnIssueId({ actor: { kind: 'worker', issueId: 'I1' }, peekedInbox: inputs }), null);
});

it('does not let a fenced old lead settle an input after handoff', async t => {
  const { client, db, workDir, leaseEpoch: initialEpoch } = await session(t);
  await client.releaseTurn('writer', 'draft-turn', initialEpoch, { outcome: 'released' });
  const question = (await client.postInbox({
    targetActorId: 'writer', senderId: 'user', kind: 'issue_say', refId: 'I1', readUrgency: 'now',
    payload: { text: 'New question' },
  })).inboxSeq;
  const lease = await client.acquireTurn('writer', 'old-turn', { inboxSeqs: [question] });
  assert.equal(lease.ok, true);
  await client.upsertActor({
    id: 'writer2', name: 'Writer 2', kind: 'worker', parentId: 'boss', status: 'idle', issueId: 'I1',
    issueRole: 'helper', workDir, model: 'delegate:agy',
  });
  await client.updateIssue({ id: 'I1', leadActorId: 'writer2' });
  const before = db.raw.prepare('SELECT answered_seq,delivery_seq FROM issue_reply_inputs WHERE input_seq=?').get(question)!;
  assert.equal(before.answered_seq, null);
  assert.notEqual(before.delivery_seq, question);
  await client.postInbox({
    targetActorId: 'user', senderId: 'writer', kind: 'issue_say', refId: 'I1',
    payload: { text: 'Late stale answer' },
  });
  assert.equal(db.raw.prepare('SELECT answered_seq FROM issue_reply_inputs WHERE input_seq=?').get(question)?.answered_seq, null);
  if (lease.ok) await client.releaseTurn('writer', 'old-turn', lease.leaseEpoch, { outcome: 'interrupted' });
});

it('assigns a newly created issue from the active root turn and transfers its main input', async t => {
  const k = await createTestKernel('lead-main-assign-');
  t.after(k.cleanup);
  const { client, db, workDir } = k;
  await client.upsertActor({ id: 'boss', kind: 'root', name: 'Coordinator', status: 'idle', workDir });
  await client.upsertActor({
    id: 'writer', name: 'Writer', kind: 'worker', parentId: 'boss', status: 'idle', workDir, model: 'delegate:agy',
  });
  const main = await client.postInbox({
    targetActorId: 'boss', senderId: 'user', kind: 'user_message', readUrgency: 'now', payload: { text: 'Please handle this' },
  });
  const lease = await client.acquireTurn('boss', 'main-turn', { inboxSeqs: [main.inboxSeq] });
  assert.equal(lease.ok, true);
  await client.createIssue({
    id: 'I2', title: 'Created from main', createdBy: 'user', assigneeId: 'boss', status: 'doing', leadActorId: 'writer',
  });
  assert.equal(db.raw.prepare("SELECT lead_actor_id FROM issues WHERE id='I2'").get()?.lead_actor_id, 'writer');
  const routed = db.raw.prepare('SELECT issue_id,delivery_seq FROM issue_reply_inputs WHERE input_seq=?').get(main.inboxSeq);
  assert.equal(routed?.issue_id, 'I2');
  assert.notEqual(routed?.delivery_seq, main.inboxSeq);
  assert.equal(db.raw.prepare('SELECT target_actor_id FROM inbox WHERE seq=?').get(routed?.delivery_seq)?.target_actor_id, 'writer');
  if (lease.ok) await client.releaseTurn('boss', 'main-turn', lease.leaseEpoch, { outcome: 'released' });
});

for (const target of ['user', 'im:dingtalk:owner']) {
  it('settles a direct lead answer to ' + target + ' without a parent report', async t => {
    const { run, client, store, actorId, refId, db } = await session(t);
    await run(async () => {
      if (target === 'user') {
        await client.postInbox({ senderId: actorId, targetActorId: target, kind: 'issue_say', refId, payload: { text: 'Done' } });
      } else {
        // An IM delivery may have no coordinator copy. Exercise the
        // committed row alone, independently of Console receipt handling.
        db.raw.prepare(`INSERT INTO inbox (target_actor_id,sender_id,kind,ref_id,payload,read_urgency,deliver_at,created_at)
          VALUES (?,?,'issue_say',?,'{"text":"Done"}','now',?,?)`).run(target, actorId, refId, Date.now(), Date.now());
      }
      return { exitCode: 0, text: 'unposted notes' };
    });
    assert.deepEqual(store.inbox.peek(actorId), []);
    assert.ok(store.inbox.peek('boss').every(row => row.readUrgency === 'next' && row.payload.cc));
    assert.equal(store.inbox.peek(target)[0]?.payload.text, 'Done');
  });
}

for (const text of ['', 'unposted draft']) {
  it('asks the lead to deliver after a clean ' + (text ? 'text-only' : 'empty') + ' native turn', async t => {
    const { run, store, actorId, refId, question } = await session(t);
    await run(async () => ({ exitCode: 0, text }));
    const [hint] = store.inbox.peek(actorId);
    assert.equal(hint?.kind, 'delivery_hint');
    assert.equal(hint.readUrgency, 'now');
    assert.equal(hint.refId, refId);
    assert.deepEqual(hint.payload.inboxSeqs, [question.inboxSeq]);
    assert.match(String(hint.payload.text), /ctx issue say I1 --to user/);
    assert.deepEqual(store.inbox.peek('user'), []);
    assert.ok(store.inbox.peek('boss').every(row => row.readUrgency === 'next'));
  });
}

it('continues a compacted lead session on its issue without an end instruction', async t => {
  const { run, client, store, actorId, turnId, leaseEpoch } = await session(t);
  await run(async (_req, onEvent, signal) => {
    onEvent?.({ type: 'tool_started', toolName: 'bash', callId: 'compact', input: { raw: { command: 'ctx compact' } } });
    await client.request({ op: 'compact.commit', compact: {
      actorId, turnId, leaseEpoch,
      notes: [{ content: 'Finish the draft', sources: store.view.entries(actorId, true).map(e => e.entryId) }],
    } });
    onEvent?.({ type: 'tool_ended', toolName: 'bash', callId: 'compact', output: { text: 'compacted' } });
    return { exitCode: signal?.aborted ? null : 0, aborted: Boolean(signal?.aborted), text: 'rotated' };
  });
  const [next] = store.inbox.peek(actorId);
  assert.equal(next?.kind, 'compact_continue');
  assert.match(String(next.payload.text), /ctx issue say I1 --to user/);
  assert.doesNotMatch(String(next.payload.text), /--end/);
});

it('still forwards unposted candidate results only to the coordinator', async t => {
  const { run, store, actorId } = await session(t, 'candidate');
  await run(async () => ({ exitCode: 0, text: 'candidate draft' }));
  assert.equal(store.inbox.peek('boss')[0]?.payload.text, 'candidate draft');
  assert.deepEqual(store.inbox.peek(actorId), []);
  assert.deepEqual(store.inbox.peek('user'), []);
});
