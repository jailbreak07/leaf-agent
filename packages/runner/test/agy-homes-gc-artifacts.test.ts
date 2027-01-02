import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { it } from 'node:test';
import { loadStateDbSnapshot, recheckActorStateReadOnly } from '../src/agy-homes-gc-artifacts.ts';
import { runAgyHomesGc } from '../src/agy-homes-gc.ts';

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

it('protects recoverable issue sessions and idle archives in agy-homes GC and reclaims after archiving or unbinding', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-agy-issue-sessions-'));
  const dbPath = path.join(dir, 'state.db');
  const homesDir = path.join(dir, 'agy-homes');
  const db = new DatabaseSync(dbPath);
  t.after(() => {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const leadWorkDir = path.join(dir, 'wt', 'del-lead-exited');
  fs.mkdirSync(leadWorkDir, { recursive: true });
  db.exec(`
    CREATE TABLE actors(id TEXT PRIMARY KEY, kind TEXT, status TEXT, work_dir TEXT);
    CREATE TABLE idle_worker_archives(actor_id TEXT PRIMARY KEY, closed_at INTEGER NOT NULL);
    CREATE TABLE actor_issue_sessions(actor_id TEXT NOT NULL, issue_id TEXT NOT NULL, role TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY(actor_id, issue_id));
    INSERT INTO actors VALUES
      ('root', 'root', 'idle', NULL),
      ('del-lead-exited', 'worker', 'exited', '${leadWorkDir.replace(/'/g, "''")}'),
      ('del-cand-closed', 'worker', 'closed', NULL),
      ('del-idle-archived', 'worker', 'closed', NULL),
      ('del-lead-killed', 'worker', 'killed', NULL),
      ('del-helper-exited', 'worker', 'exited', NULL);
    INSERT INTO actor_issue_sessions VALUES
      ('del-lead-exited', 'issue-1', 'lead', 100),
      ('del-cand-closed', 'issue-1', 'candidate', 100),
      ('del-lead-killed', 'issue-1', 'lead', 100),
      ('del-helper-exited', 'issue-1', 'helper', 100);
    INSERT INTO idle_worker_archives VALUES ('del-idle-archived', 100);
  `);

  const now = Date.now();
  const oldTime = new Date(now - 2 * 60 * 60 * 1000);
  const mkHome = (actorId: string) => {
    const home = path.join(homesDir, 'slot-1', actorId);
    fs.mkdirSync(path.join(home, '.gemini', 'antigravity-cli'), { recursive: true });
    fs.writeFileSync(path.join(home, '.gemini', 'antigravity-cli', 'state.json'), '{}');
    fs.utimesSync(home, oldTime, oldTime);
    return home;
  };
  const leadHome = mkHome('del-lead-exited');
  const candHome = mkHome('del-cand-closed');
  const archiveHome = mkHome('del-idle-archived');
  const killedHome = mkHome('del-lead-killed');
  const helperHome = mkHome('del-helper-exited');

  const snap = loadStateDbSnapshot(dbPath, 1000, now, 60_000);
  assert.equal(snap.actorsById.get('del-lead-exited')?.status, 'idle');
  assert.equal(snap.actorsById.get('del-cand-closed')?.status, 'idle');
  assert.equal(snap.actorsById.get('del-idle-archived')?.status, 'idle');
  assert.equal(snap.actorsById.get('del-lead-killed')?.status, 'killed');
  assert.equal(snap.actorsById.get('del-helper-exited')?.status, 'exited');
  assert.equal(snap.protectedActorWorkDirs.has(fs.realpathSync(leadWorkDir)), true);
  assert.equal(recheckActorStateReadOnly(dbPath, 1000, 'del-lead-exited', now, 60_000)?.status, 'idle');
  assert.equal(recheckActorStateReadOnly(dbPath, 1000, 'del-cand-closed', now, 60_000)?.status, 'idle');
  assert.equal(recheckActorStateReadOnly(dbPath, 1000, 'del-lead-killed', now, 60_000)?.status, 'killed');

  const first = await runAgyHomesGc({ dbPath, homesDir, apply: true, now, uid: 1000 });
  assert.equal(first.deletedCount, 2);
  assert.equal(fs.existsSync(leadHome), true, 'exited lead home must be preserved');
  assert.equal(fs.existsSync(candHome), true, 'closed candidate home must be preserved');
  assert.equal(fs.existsSync(archiveHome), true, 'idle archive home must be preserved');
  assert.equal(fs.existsSync(killedHome), false, 'killed lead home must be reclaimed');
  assert.equal(fs.existsSync(helperHome), false, 'exited helper home must be reclaimed');

  // Archive lead, unbind candidate, and clear idle archive -> second pass reclaims all three.
  db.exec(`
    UPDATE actor_issue_sessions SET role = 'archived' WHERE actor_id = 'del-lead-exited';
    DELETE FROM actor_issue_sessions WHERE actor_id = 'del-cand-closed';
    DELETE FROM idle_worker_archives WHERE actor_id = 'del-idle-archived';
  `);
  assert.equal(recheckActorStateReadOnly(dbPath, 1000, 'del-lead-exited', now, 60_000)?.status, 'exited');
  assert.equal(recheckActorStateReadOnly(dbPath, 1000, 'del-cand-closed', now, 60_000)?.status, 'closed');

  const second = await runAgyHomesGc({ dbPath, homesDir, apply: true, now, uid: 1000 });
  assert.equal(second.deletedCount, 3);
  assert.equal(fs.existsSync(leadHome), false, 'archived lead home must be reclaimed');
  assert.equal(fs.existsSync(candHome), false, 'unbound candidate home must be reclaimed');
  assert.equal(fs.existsSync(archiveHome), false, 'cleared idle archive home must be reclaimed');
});
