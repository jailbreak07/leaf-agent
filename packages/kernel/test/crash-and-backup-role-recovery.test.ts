import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { KernelClient, KernelServer, openKernelDb, stageWorkspaceBackup } from '../src/index.ts';
import { restoreWorkspaceInTx } from '../src/store/workspace-restore.ts';
import { runCtxMain } from '../../cli/src/ctx/index.ts';

function workspace(prefix: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return { dir, dbPath: path.join(dir, 'state.db'), socketPath: path.join(dir, 'kernel.sock') };
}

test('kernel restart recovers leased inbox takes for root and worker actors', async (t) => {
  const h = workspace('leaf-recovery-');
  const db = openKernelDb(h.dbPath);
  let server = new KernelServer(db, { socketPath: h.socketPath, groupCommitMs: 1 });
  await server.start();
  t.after(async () => {
    await server.close().catch(() => {});
    if (!db.closed) db.close();
    fs.rmSync(h.dir, { recursive: true, force: true });
  });
  const admin = new KernelClient(h.socketPath);
  await admin.connect();
  await admin.request({ op: 'actor.upsert', actor: { id: 'root', kind: 'root', name: 'Root' } });
  await admin.request({ op: 'actor.upsert', actor: { id: 'worker', kind: 'worker', name: 'Worker', parentId: 'root' } });

  for (const actorId of ['root', 'worker']) {
    const turnId = `turn-${actorId}`;
    const acquired = await admin.request<{ ok: boolean; leaseEpoch?: number }>({
      op: 'turn.acquire', actorId, turnId, maxInboxBatch: 10,
    });
    assert.equal(acquired.ok, true);
    const leaseEpoch = acquired.leaseEpoch!;
    const posted = await admin.request<{ inboxSeq: number }>({
      op: 'inbox.post',
      message: { targetActorId: actorId, senderId: 'root', kind: 'message', payload: { body: `hello ${actorId}` } },
    });
    const tracesDir = path.join(h.dir, 'traces');
    fs.mkdirSync(tracesDir, { recursive: true });
    const taken = await runCtxMain(['inbox', '--take', '--json'], {
      env: {
        LEAF_STATE_DB: h.dbPath, LEAF_KERNEL_SOCK: h.socketPath, LEAF_TRACES_DIR: tracesDir,
        LEAF_ACTOR_ID: actorId, LEAF_TURN_ID: turnId, LEAF_LEASE_EPOCH: String(leaseEpoch),
      },
    });
    assert.equal(taken.exitCode, 0, taken.stderr);
    assert.equal(JSON.parse(taken.stdout).drained, 1, `${taken.stdout}\n${taken.stderr}`);
  }
  await admin.close();
  await server.close();
  db.close();
  const restartedDb = openKernelDb(h.dbPath);
  server = new KernelServer(restartedDb, { socketPath: h.socketPath, groupCommitMs: 1 });
  await server.start();
  const recovered = restartedDb.raw.prepare(
    `SELECT a.id, a.status, i.drained_at
       FROM actors a JOIN inbox i ON i.target_actor_id = a.id
      WHERE a.id IN ('root', 'worker') ORDER BY a.id`,
  ).all() as Array<{ id: string; status: string; drained_at: number | null }>;
  assert.deepEqual(recovered.map((r) => [r.id, r.status, r.drained_at]), [
    ['root', 'idle', null], ['worker', 'idle', null],
  ]);
  restartedDb.close();
});

test('workspace restore normalizes historical project and command actor roles', async (t) => {
  const h = workspace('leaf-restore-');
  const db = openKernelDb(h.dbPath);
  const workDir = path.join(h.dir, 'work');
  fs.mkdirSync(workDir, { recursive: true });
  db.raw.prepare(
    `INSERT INTO actors(id, kind, name, work_dir, updated_at, status) VALUES ('root', 'root', 'Root', ?, ?, 'idle')`,
  ).run(workDir, Date.now());
  t.after(() => { db.close(); fs.rmSync(h.dir, { recursive: true, force: true }); });
  const backup = {
    version: 3, exportedAt: new Date().toISOString(), attachmentsComplete: true,
    actors: [
      { id: 'legacy-project', kind: 'project', name: 'Legacy project', parent_id: 'root', project_id: 'legacy-project', issue_id: null, model: null, updated_at: 1, status: 'running' },
      { id: 'legacy-command', kind: 'command', name: 'Legacy command', parent_id: 'root', project_id: null, issue_id: null, model: null, updated_at: 1, status: 'running' },
    ],
    issues: [], closeEvents: [], dependencies: [], inbox: [], messages: [],
    deliverables: [], reportFiles: [], attachments: [],
  };
  await stageWorkspaceBackup(h.dbPath, [Buffer.from(JSON.stringify(backup))], async (target) => {
    const outcome = db.inTransaction(() => restoreWorkspaceInTx(db, target, () => {}));
    outcome.publish?.();
    return outcome;
  });
  const rows = db.raw.prepare(
    `SELECT id, kind, status FROM actors WHERE id IN ('legacy-project', 'legacy-command') ORDER BY id`,
  ).all() as Array<{ id: string; kind: string; status: string }>;
  assert.deepEqual(rows.map((row) => ({ ...row })), [
    { id: 'legacy-command', kind: 'worker', status: 'exited' },
    { id: 'legacy-project', kind: 'worker', status: 'exited' },
  ]);
});
