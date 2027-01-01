import assert from 'node:assert/strict';
import { it } from 'node:test';
import { KernelClient, KernelServer, type AcquireTurnResult } from '../src/index.ts';
import { openTempKernelDb } from './helpers.ts';
import path from 'node:path';

it('leaves persistent sessions dormant and retires one-shot helpers on completed turns', async t => {
  const env = openTempKernelDb('leaf-session-');
  const socketPath = path.join(env.dir, 'kernel.sock');
  const server = new KernelServer(env.db, { socketPath, tracesDir: path.join(env.dir, 'traces'), idleSweepIntervalMs: 0 });
  const client = new KernelClient(socketPath);
  t.after(async () => {
    await client.close();
    await server.close();
    env.cleanup();
  });
  await server.start();
  await client.connect();
  await client.request({ op: 'actor.upsert', actor: { id: 'boss', kind: 'root', name: 'Coordinator' } });
  await client.request({ op: 'issue.create', issue: { title: 'Draft', status: 'doing', assigneeId: 'boss' } });
  for (const issueRole of ['lead', 'candidate', 'ephemeral'] as const) {
    const actorId = 'worker-' + issueRole;
    await client.request({ op: 'actor.upsert', actor: {
      id: actorId, kind: 'worker', name: actorId, parentId: 'boss', issueId: 'I1', issueRole, requireOpenIssue: true,
    } });
    const { inboxSeq } = await client.request<{ inboxSeq: number }>({
      op: 'inbox.post', message: { targetActorId: actorId, senderId: 'boss', refId: 'I1', kind: 'delegate', payload: { goal: 'Review' } },
    });
    const turnId = 'turn-' + actorId;
    const { leaseEpoch } = await client.request<AcquireTurnResult>({ op: 'turn.acquire', actorId, turnId });
    await client.request({ op: 'boundary.commit', boundary: {
      actorId, turnId, leaseEpoch, actorStatus: issueRole === 'ephemeral' ? 'idle' : 'exited',
      turnAttemptSettlement: { status: 'completed', hadProgress: true, stepsCompleted: 1 },
      messages: [{ id: 'output-' + actorId, role: 'assistant', kind: 'delegate', summary: 'Checked' }],
      drainInboxSeqs: [inboxSeq],
    } });
    const row = env.db.raw.prepare('SELECT status FROM actors WHERE id=?').get(actorId);
    assert.equal(row?.status, issueRole === 'ephemeral' ? 'closed' : 'idle');
    await client.request({ op: 'turn.release', actorId, turnId, leaseEpoch });
  }
});
