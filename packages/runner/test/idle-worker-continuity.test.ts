import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { it } from 'node:test';
import { RetentionGc } from '../../kernel/src/index.ts';
import { buildDelegateResumeRecoveryPrompt, findPriorDelegateSession } from '../src/harness-session-continuity.ts';
import { runAttemptWithSessionRecovery } from '../src/harness-turn-executors.ts';
import { createTestKernel } from './helpers/kernel.ts';

it('resumes after two days, rebuilding the exact retained window once only if native state is missing', async t => {
  const k = await createTestKernel('leaf-idle-session-');
  t.after(k.cleanup);
  const actorId = 'worker';
  const { client, store, db } = k;
  await client.upsertActor({ id: 'root', kind: 'root', name: 'parent' });
  await client.upsertActor({ id: actorId, kind: 'worker', name: actorId, parentId: 'root' });
  await client.request({
    op: 'boundary.commit',
    boundary: {
      actorId, messages: [
        { id: 'keep', role: 'user', kind: 'user', summary: 'Retained constraint', meta: { senderId: 'root' } },
        { id: 'discard', role: 'user', kind: 'user', summary: 'Discarded instruction' },
      ],
      viewEntries: ['keep', 'discard'].map(entryId => ({ entryId, entryKind: 'user', active: true })),
    },
  });
  await client.request({
    op: 'compact.commit',
    compact: { actorId, keepIds: ['keep'], notes: [{ id: 'boundary', content: 'Latest handoff', sources: ['discard'] }] },
  });
  const messages = Array.from({ length: 260 }, (_, i) => ({
    id: 'after-' + i, role: 'assistant', kind: 'delegate', summary: 'Progress [' + i + ']',
    meta: { externalSessionId: 'native', sessionCompactBoundary: 'boundary', sessionCompactSeq: 1 },
  }));
  await client.request({
    op: 'boundary.commit', boundary: { actorId, messages,
      viewEntries: messages.map(m => ({ entryId: m.id, entryKind: 'assistant', active: true })) },
  });
  const future = Date.now() + 48 * 3600000;
  const gc = new RetentionGc(db);
  assert.deepEqual(gc.reapIdleWorkersInTx(future).closedWorkerIds, []);
  gc.sweepTerminalActorActiveViewsInTx(future);
  assert.equal(store.view.entries(actorId, true).length, 262);
  await client.postInbox({ targetActorId: actorId, senderId: 'root', kind: 'message', payload: { body: 'New follow-up' } });
  const prompt = String(store.inbox.peek(actorId)[0]!.payload.body);
  const session = findPriorDelegateSession(store, actorId);
  assert.equal(session?.sessionId, 'native');
  const file = path.join(k.dir, 'session');
  fs.writeFileSync(file, 'native');
  const calls: Array<[string | null, string]> = [];
  const attempt = (sideEffects = false) => runAttemptWithSessionRecovery<boolean>({
    actorId, turnId: 'follow-up', env: {}, turnAbortSignal: new AbortController().signal,
    watchdogTimedOutReason: () => null, effectiveResumeSessionId: session!.sessionId,
    initialAttemptPrompt: prompt, allowRecovery: true, allowSilentMismatchCheck: true,
    runAttempt: async (sid, body) => {
      calls.push([sid, body]);
      return !sid || fs.existsSync(file);
    },
    getRetainedHandle: () => null, clearRetainedHandle: () => {},
    getCapturedSessionId: ok => ok ? 'native' : null,
    getFailureSignals: ok => ({ exitCode: ok ? 0 : 1, aborted: false, timedOut: false,
      hasAccountFatal: false, code: ok ? undefined : 'session_not_found' }),
    hasSideEffects: () => sideEffects, onDiscardAttempt: () => {}, onResetAttempt: () => {},
    buildFreshPrompt: () => buildDelegateResumeRecoveryPrompt(store, actorId, prompt),
  });
  assert.equal((await attempt()).recoveredToFreshSession, false);
  assert.deepEqual(calls, [['native', prompt]]);
  fs.unlinkSync(file);
  calls.length = 0;
  assert.equal((await attempt(true)).recoveredToFreshSession, false);
  assert.equal(calls.length, 1);
  const activePrompt = buildDelegateResumeRecoveryPrompt(store, actorId, prompt);
  db.raw.prepare('UPDATE view_entries SET active = 0, updated_at = ? WHERE actor_id = ? AND active = 1').run(future, actorId);
  calls.length = 0;
  assert.equal((await attempt()).recoveredToFreshSession, true);
  assert.equal(calls.length, 2);
  assert.equal(calls[1]![0], null);
  const fresh = calls[1]![1];
  assert.equal(fresh, activePrompt);
  assert.ok(!fresh.includes('Discarded instruction'));
  let pos = -1;
  for (const text of ['<compact-handoff>', 'Retained constraint', 'Latest handoff', '</compact-handoff>',
    ...messages.map(m => m.summary), 'New follow-up']) {
    assert.equal(fresh.split(text).length, 2, text);
    assert.ok(fresh.indexOf(text) > pos, text);
    pos = fresh.indexOf(text);
  }
});
