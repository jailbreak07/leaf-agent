import assert from 'node:assert/strict';
import { it, type TestContext } from 'node:test';
import { createTestStore } from './helpers/kernel.ts';
import { nextApiWorld, restoreApiWorld } from '../src/api-world.ts';
import { parseWorldFrame, renderWorldFrame } from '../src/world-delta.ts';
import { buildWorldSnapshotWithDigest } from '../src/world-snapshot.ts';

function fixture(t: TestContext) {
  const { db: { raw: db }, store, cleanup } = createTestStore();
  t.after(cleanup);
  db.exec(`INSERT INTO actors (id, kind, name, parent_id, status, updated_at) VALUES
    ('root','root','Root',NULL,'idle',1), ('child','worker','Child','root','idle',1)`);
  const actor = store.actors.get('root')!;
  const snapshot = (id = 'root') => buildWorldSnapshotWithDigest(store, store.actors.get(id)!, { nowMs: 2e12 });
  return { db, actor, store, snapshot };
}

it('keeps single issue XML, groups multiple bindings and skips digest-only overflow on both histories', t => {
  const { db, snapshot } = fixture(t);
  for (let i = 1; i <= 2; i++) {
    db.prepare(`INSERT INTO issues (id,num,title,status,priority,created_at,updated_at)
      VALUES (?,?,?,'doing',1,1,1)`).run('I' + i, i, 'Title ' + i);
    db.prepare("INSERT INTO actor_issues VALUES ('child',?,?)").run('I' + i, i);
    if (i === 1) assert.match(snapshot('child').block!, /^<world>\n  <issue .*Title 1<\/issue>\n<\/world>$/);
  }
  const bound = snapshot('child');
  assert.match(bound.block!, /<bound_issues>\n    <issue .*Title 1.*\n    <issue .*Title 2/);
  const initial = renderWorldFrame(bound.block!);
  assert.ok(initial.frame);
  assert.equal(renderWorldFrame(bound.block!, initial.frame, true).text, '');

  for (let i = 1; i <= 22; i++) {
    db.prepare(`INSERT INTO owner_requests (inbox_seq,issue_id,request_num,sender_id,summary,created_at)
      VALUES (?,?,?,'root',?,1)`).run(i, 'I' + 1, i, 'Review this request ' + i);
  }
  const first = snapshot('child');
  db.exec("UPDATE owner_requests SET summary='Changed' WHERE request_num=22");
  const drift = snapshot('child');
  assert.equal(first.block, drift.block);
  assert.notEqual(first.digest, drift.digest);
  const skipped = renderWorldFrame(drift.block!, renderWorldFrame(first.block!).frame);
  assert.equal(skipped.text, '');
  assert.equal(skipped.frame?.age, 1);
  db.exec("UPDATE issues SET title='Visible' WHERE num=2");
  const visible = snapshot('child');
  const update = renderWorldFrame(visible.block!, skipped.frame);
  assert.match(update.text, /^<world-delta [\s\S]*<bound_issues>[\s\S]*Visible/);
  assert.doesNotMatch(update.text, /<open_owner_requests/);
  const history = [nextApiWorld([], first, 'epoch')!];
  const frozen = JSON.stringify(history);
  assert.equal(nextApiWorld(history, drift, 'epoch'), undefined);
  const delta = nextApiWorld(history, visible, 'epoch')!;
  assert.equal(delta.apiWorld.baseDigest, first.digest);
  assert.equal(JSON.stringify(history), frozen);
  restoreApiWorld(history, JSON.parse(JSON.stringify(delta)), 'epoch');
  assert.equal(history.length, 2);
  assert.equal(nextApiWorld(history, visible, 'epoch'), undefined);
});

it('distinguishes eviction, re-entry, true exit and count-only updates across a persisted worker window', t => {
  const { db, snapshot } = fixture(t);
  const insert = db.prepare(`INSERT INTO actors (id,kind,name,parent_id,status,updated_at)
    VALUES (?,'worker',?,'root',?,?)`);
  for (let i = 0; i < 120; i++) insert.run('worker-' + String(i).padStart(3, '0'), 'w'.repeat(59), 'running', 2e12);
  const first = snapshot();
  const ids = [...first.block!.matchAll(/<worker id="([^"]+)"/g)].map(m => m[1]!);
  assert.ok(ids.length > 0 && ids.length < 120);
  const last = ids.at(-1)!;
  const hidden = 120 - ids.length;
  insert.run('priority', 'p'.repeat(59), 'held', 2e12);
  const pushed = snapshot();
  assert.ok(pushed.hiddenWorkerIds?.has(last));
  db.exec("DELETE FROM actors WHERE id='priority'");
  const back = snapshot();
  insert.run('priority', 'p'.repeat(59), 'held', 2e12);
  db.prepare('DELETE FROM actors WHERE id=?').run(last);
  const gone = snapshot();
  db.exec("DELETE FROM actors WHERE id='worker-119'");
  const fewer = snapshot();
  for (const mode of ['cli', 'persisted'] as const) {
    const firstFrame = renderWorldFrame(first.block!).frame;
    const displaced = renderWorldFrame(pushed.block!, firstFrame, false, mode, pushed.hiddenWorkerIds);
    assert.match(displaced.text, /^<world-delta /);
    assert.ok(displaced.text.includes(`truncated="${hidden + 1}"`));
    assert.doesNotMatch(displaced.text, /<remove id=/);
    const saved = parseWorldFrame(JSON.parse(JSON.stringify(displaced.frame)));
    assert.deepEqual(saved?.deferredWorkers, [last]);
    const reentry = renderWorldFrame(back.block!, saved, false, mode, back.hiddenWorkerIds);
    assert.ok(reentry.text.includes(`<worker id="${last}"`));
    assert.ok(reentry.text.includes(`truncated="${hidden}"`));
    const removed = renderWorldFrame(gone.block!, saved, false, mode, gone.hiddenWorkerIds);
    assert.ok(removed.text.includes(`<remove id="${last}"`));
    assert.equal(removed.frame?.deferredWorkers, undefined);
    const count = renderWorldFrame(fewer.block!, removed.frame, false, mode, fewer.hiddenWorkerIds);
    assert.ok(count.text.includes(`truncated="${hidden - 1}"`));
    assert.doesNotMatch(count.text, /<remove id=|<worker id=/);
  }
});
