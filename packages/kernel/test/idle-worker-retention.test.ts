import assert from 'node:assert/strict';
import { it } from 'node:test';
import { openKernelDb, RetentionGc } from '../src/index.ts';
import { preserveIdleWorkerArchives } from '../src/store/idle-worker-archive.ts';
import { openTempKernelDb, startTestKernel } from './helpers.ts';

it('upgrades only proven idle closes before sync rotation and pins the last live window', t => {
  const tmp = openTempKernelDb();
  const now = Date.now();
  const closedAt = now - 10 * 86_400_000;
  const { db } = tmp;
  db.raw.exec(`
    INSERT INTO actors (id, kind, name, status, updated_at) VALUES ('archived','worker','worker','closed',1);
    INSERT INTO view_entries (actor_id, entry_id, entry_kind, position, active, created_at, updated_at)
      VALUES ('archived','discard','user',0,0,1,2),
             ('archived','keep','user',1,0,1,${closedAt}),
             ('archived','compact','compact',2,0,1,${closedAt});
  `);
  db.appendSyncAction('actor', 'archived', 'upsert', { status: 'closed', reapedBy: 'retention_gc' }, closedAt);
  // Simulate an upgrade from a schema without archive evidence.
  db.raw.exec('DROP TRIGGER clear_idle_worker_archive; DROP TABLE idle_worker_archives');
  db.close();
  const upgraded = openKernelDb(tmp.dbPath);
  t.after(() => { upgraded.close(); tmp.cleanup(); });
  const gc = new RetentionGc(upgraded);
  upgraded.raw.exec('DELETE FROM sync_actions');
  gc.sweepTerminalActorActiveViewsInTx(now);
  assert.deepEqual(gc.reapIdleWorkersInTx(now).deletedWorkerIds, []);
  assert.deepEqual(upgraded.raw.prepare('SELECT entry_id FROM view_entries WHERE active = 1 ORDER BY position')
    .all().map(row => row.entry_id), ['keep', 'compact']);
});

it('revives a proven idle close only on a new direct post and admits one lease for concurrent follow-ups', async t => {
  const env: NodeJS.ProcessEnv = {};
  const k = await startTestKernel({ serverOptions: { env, idleSweepIntervalMs: 0 } });
  t.after(k.cleanup);
  const { db, client } = k;
  const now = Date.now();
  db.raw.exec(`
    INSERT INTO actors (id, kind, name, parent_id, status, spent_cents, updated_at)
    VALUES ('root','root','parent',NULL,'idle',0,1), ('w','worker','child','root','idle',45,1),
           ('manual','worker','manual','root','closed',0,1), ('held','worker','held','root','held',0,1),
           ('killed','worker','killed','root','killed',0,1), ('expired','worker','expired','root','closed',0,1);
    INSERT INTO actor_waits (id, actor_id, wait_kind, target_id, status, created_at, fired_at)
      VALUES ('settled','root','agent','w','fired',1,2);
    INSERT INTO actor_issues VALUES ('w','review',1);
  `);
  const post = (id: string, extra: Record<string, unknown> = {}, callerActorId = 'root') =>
    client.request<{ inboxSeq: number; deduplicated?: boolean }>({
      op: 'inbox.post', callerActorId,
      message: { senderId: callerActorId, targetActorId: id, kind: 'message', payload: { body: 'continue' }, ...extra },
    });
  const status = (id: string) => db.raw.prepare('SELECT status FROM actors WHERE id = ?').get(id)?.status;
  const receipt = await post('w', { clientMutationId: 'first' });
  db.raw.exec("UPDATE inbox SET drained_at = 2; UPDATE actors SET status = 'closed', updated_at = 3 WHERE id = 'w'");
  const payload = { status: 'closed', reapedBy: 'retention_gc' };
  db.appendSyncAction('actor', 'w', 'upsert', payload, now);
  db.appendSyncAction('actor', 'expired', 'upsert', { ...payload, reapReason: 'held_missing_work_dir' }, now);
  preserveIdleWorkerArchives(db.raw);
  assert.equal((await post('w', { clientMutationId: 'first' })).inboxSeq, receipt.inboxSeq);
  assert.equal(status('w'), 'closed');
  for (const id of ['manual', 'expired', 'killed']) await assert.rejects(post(id), { code: 'FAILED_PRECONDITION' });
  await post('held');
  assert.equal(status('held'), 'held');
  await assert.rejects(post('w', {}, 'held'), { code: 'PERMISSION_DENIED' });
  for (const extra of [{ payload: { cc: true } }, { preflightTargetActorIds: ['held'] },
    { kind: 'wait.satisfied' }, { deliverAt: Date.now() + 60000 }]) {
    await assert.rejects(post('w', extra), { code: 'FAILED_PRECONDITION' });
  }
  await assert.rejects(post('w', { needsReply: true }));
  assert.equal(status('w'), 'closed', 'failed post must roll back the status change');
  env.LEAF_STATE_DB_MAX_BYTES = '1';
  await assert.rejects(post('w'), { code: 'STATE_DB_QUOTA_EXCEEDED' });
  assert.equal(status('w'), 'closed');
  assert.equal(db.raw.prepare("SELECT 1 FROM inbox WHERE target_actor_id = 'w' AND drained_at IS NULL").get(), undefined);
  env.LEAF_STATE_DB_MAX_BYTES = '0';
  const responses = await Promise.all([post('w'), post('w')]);
  assert.notEqual(responses[0].inboxSeq, responses[1].inboxSeq);
  assert.equal(status('w'), 'idle');
  assert.equal(db.raw.prepare("SELECT count(*) n FROM inbox WHERE target_actor_id = 'w' AND drained_at IS NULL").get()?.n, 2);
  assert.equal(db.raw.prepare("SELECT 1 FROM actors WHERE id = 'w' AND parent_id = 'root' AND spent_cents = 45").get()?.['1'], 1);
  assert.equal(db.raw.prepare("SELECT issue_id FROM actor_issues WHERE actor_id = 'w'").get()?.issue_id, 'review');
  assert.equal(db.raw.prepare("SELECT status FROM actor_waits WHERE id = 'settled'").get()?.status, 'fired');
  const contenders = await Promise.all(['turn-a', 'turn-b'].map(turnId =>
    client.request<{ ok: boolean }>({ op: 'turn.acquire', actorId: 'w', turnId })));
  assert.equal(contenders.filter(r => r.ok).length, 1);
});
