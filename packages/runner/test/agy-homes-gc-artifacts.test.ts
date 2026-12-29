import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { it } from 'node:test';
import { loadStateDbSnapshot, recheckActorStateReadOnly } from '../src/agy-homes-gc-artifacts.ts';

it('batches persistent homes and preserves compact boundaries through the locked recheck', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-home-sessions-'));
  const dbPath = path.join(dir, 'state.db');
  const db = new DatabaseSync(dbPath);
  t.after(() => {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  db.exec(`
    CREATE TABLE actors(id TEXT PRIMARY KEY, kind TEXT, status TEXT, work_dir TEXT);
    CREATE TABLE messages_meta(actor_id TEXT, kind TEXT, created_at INTEGER, meta TEXT);
    CREATE INDEX ordered ON messages_meta(actor_id, created_at);
    WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<501)
    INSERT INTO actors SELECT 'worker'||i, 'worker', 'closed', NULL FROM n;
    INSERT INTO actors VALUES ('del-temp', 'worker', 'closed', NULL);
    INSERT INTO messages_meta VALUES
      ('worker1', 'assistant', 1, '{"agySessionId":"OLD"}'),
      ('worker1', 'assistant', 2, '{"agySessionId":"LIVE"}'),
      ('worker1', 'assistant', 100, '{"externalSessionId":"retired"}'),
      ('worker1', 'compact', 100, '{"conversationId":"marker"}'),
      ('worker1', 'assistant', 100, '{"agySessionId":" live ", "conversationId":"ignored"}'),
      ('worker1', 'turn_interrupted', 200, '{"externalSessionId":"interrupted"}'),
      ('worker1', 'assistant', 300, 'malformed'),
      ('worker1', 'turn_interrupted', 999, '{"conversationId":"recent"}'),
      ('worker2', 'assistant', 800, '{"agySessionId":"boundary"}'),
      ('worker2', 'assistant', 850, '{"agySessionId":"keep"}'),
      ('worker2', 'compact', 900, NULL),
      ('worker3', 'assistant', 50, '{"agySession\\u0049d":"escaped"}');
  `);
  const prepare = t.mock.method(DatabaseSync.prototype, 'prepare');
  const snapshot = loadStateDbSnapshot(dbPath, 1000, 1000, 200);
  assert.equal(prepare.mock.calls.filter(c => /FROM messages_meta/i.test(c.arguments[0])).length, 1);
  assert.equal(snapshot.sessionsByActor.size, 501);
  assert.ok(!snapshot.sessionsByActor.has('del-temp'));
  assert.deepEqual(snapshot.sessionsByActor.get('worker1'), {
    hasCompact: true,
    protectedSessionIds: new Set(['live', 'recent']),
    supersededSessionIds: new Set(['old', 'retired', 'marker']),
  });
  assert.deepEqual(snapshot.sessionsByActor.get('worker2'), {
    hasCompact: true, protectedSessionIds: new Set(['keep']), supersededSessionIds: new Set(['boundary']),
  });
  assert.deepEqual(snapshot.sessionsByActor.get('worker3')?.protectedSessionIds, new Set(['escaped']));
  assert.deepEqual(snapshot.sessionsByActor.get('worker501')?.protectedSessionIds, new Set());
  db.exec(`INSERT INTO messages_meta VALUES ('worker1','assistant',1000,'{"agySessionId":"OLD"}')`);
  const recheck = recheckActorStateReadOnly(dbPath, 1000, 'worker1', 1000, 200);
  assert.ok(recheck?.sessionSnap.protectedSessionIds.has('old'));
  assert.equal(recheck.sessionSnap.supersededSessionIds.has('old'), false);
});
