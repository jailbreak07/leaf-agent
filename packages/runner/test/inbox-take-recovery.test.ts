import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { it } from 'node:test';
import { KernelServer, openKernelDb } from '../../kernel/src/index.ts';
import { BoundaryClient } from '../src/boundary-client.ts';
import { runFixtureTurn } from './helpers/mock-turn.ts';
import { waitFor } from './helpers/async.ts';

for (const source of ['runner_disconnect', 'kernel_restart']) {
  it(`replays a leased --take lost before the tool result on ${source}`, { timeout: 20_000 }, async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-take-'));
    const actorId = 'child';
    const dbPath = path.join(dir, 'state.db');
    const config = { socketPath: path.join(dir, 'kernel.sock'), tracesDir: path.join(dir, 'traces'), groupCommitMs: 1 };
    const input = { ...config, actorId, dbPath };
    let db = openKernelDb(dbPath);
    let kernel = new KernelServer(db, config);
    t.after(async () => {
      await kernel.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });
    await kernel.start();
    const admin = new BoundaryClient(config.socketPath);
    await admin.connect();
    await admin.upsertActor({ id: 'root', kind: 'root', name: 'Master' });
    await admin.upsertActor({ id: actorId, kind: 'worker', name: actorId, parentId: 'root', model: 'openai/gpt-5.4', budgetCents: 500 });
    const first = await admin.postInbox({
      senderId: 'root', targetActorId: actorId, kind: 'message', payload: { body: 'report on BUILD-V1' },
    });
    await admin.close();

    const child = fork(new URL('./helpers/take-before-crash.ts', import.meta.url), [JSON.stringify(input)]);
    const exited = once(child, 'exit');
    t.after(() => { if (!child.killed) child.kill('SIGKILL'); });
    const [correction] = await Promise.race([once(child, 'message'), exited.then(() => [])]);
    assert.ok(correction > first.inboxSeq, 'Runner exited before completing --take');
    if (source === 'kernel_restart') await kernel.close();
    child.kill('SIGKILL');
    await exited;
    if (source === 'kernel_restart') {
      db.close();
      db = openKernelDb(dbPath);
      kernel = new KernelServer(db, config);
      await kernel.start();
    }
    await waitFor(() => !!db.raw.prepare(
      "SELECT 1 FROM turn_attempts WHERE actor_id = ? AND status = 'interrupted' AND recovery_source = ?",
    ).get(actorId, source));

    let prompt = '';
    const resumed = await runFixtureTurn({
      ...input, sessionId: 'after-crash',
      provider: {
        kind: 'mock',
        async generate(req) {
          prompt = req.messages.map(m => m.content).join('\n');
          return { text: 'done', stopReason: 'stop', toolCalls: [], usage: { inputTokens: 30, outputTokens: 5, costCents: 1 } };
        },
      },
    });
    assert.equal(resumed.status, 'completed', resumed.reason);
    assert.match(prompt, /BUILD-V1/);
    assert.ok(prompt.includes('ONLY-V2'), 'missing correction in retry prompt');
    assert.deepEqual(resumed.drainedInboxSeqs, [first.inboxSeq, correction]);
    const attempts = db.raw.prepare(
      'SELECT attempt_num, status FROM turn_attempt_inbox WHERE actor_id = ? AND inbox_seq = ?',
    ).all(actorId, correction);
    assert.deepEqual(attempts.map(row => [row.attempt_num, row.status]), [[1, 'completed']]);
  });
}
