import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { it } from 'node:test';
import { KernelServer, openKernelDb } from '../../kernel/src/index.ts';
import { LazyKernelUdsRpcClient, LocalCasBlobStore, computeSha256, packageWorkspaceAsync, rollbackHostUndo } from '../../node/src/index.ts';
import { GatewayNodeTurnDispatcher, NodeTurnResultStoreDb } from '../../node/src/index.ts';
import { GatewayRoStore } from '../src/ro-store.ts';
import { createMockBridge } from './helpers/bridge.ts';
import { makeTmpEnv } from './helpers/tmp.ts';

// Exit inside the syscall wrapper, before the next checkpoint or any finally block.
function interruptPublication(imPath: string, tracesDir: string, point: string) {
  const source = `
    import fsp from 'node:fs/promises';
    import fs from 'node:fs';
    import path from 'node:path';
    import { LocalCasBlobStore, prepareWorkspaceApply } from '${import.meta.resolve('../../node/src/index.ts')}';
    import { NodeTurnResultStoreDb } from '${import.meta.resolve('../../node/src/index.ts')}';
    const [imPath, tracesDir, point] = process.argv.slice(1);
    const journal = new NodeTurnResultStoreDb(imPath);
    const [receipt] = journal.pendingDrains();
    const store = { cas: new LocalCasBlobStore({ rootDir: tracesDir }), excluded: [] };
    const plan = await prepareWorkspaceApply(store, receipt.workspaceBinding, receipt);
    const root = receipt.workspaceBinding.root;
    const lib = path.join(root, 'lib');
    const secondTemp = file => path.dirname(file) === lib && path.basename(file).startsWith('.leaf-') &&
      fs.existsSync(path.join(lib, 'index.js'));
    const { mkdir, lstat, rename, open } = fsp;
    fsp.mkdir = async (dir, opts) => {
      const result = await mkdir(dir, opts);
      if (point === 'mkdir' && path.dirname(dir) === root) process.exit(73);
      return result;
    };
    fsp.rename = async (from, to) => {
      if (point === 'before file rename' && to === path.join(root, 'a.txt')) process.exit(73);
      await rename(from, to);
      if (point === 'directory rename' && to === lib) process.exit(73);
    };
    fsp.open = async (file, ...args) => {
      const fh = await open(file, ...args);
      if (secondTemp(file)) {
        if (point === 'exclusive open') process.exit(73);
        if (point === 'partial write') {
          const write = fh.write.bind(fh);
          fh.write = async (buf, offset) => {
            await write(buf, offset, 2);
            process.exit(73);
          };
        }
      }
      return fh;
    };
    fsp.lstat = async (file, opts) => {
      const st = await lstat(file, opts);
      if (point === 'second temp' && secondTemp(file) && st.isFile() && st.size) process.exit(73);
      return st;
    };
    await plan.commit(undefined, workspace => journal.saveHostUndo(receipt.turnId, {
      actorId: receipt.actorId, epoch: receipt.kernelTurnLeaseEpoch, phase: 'publishing', workspace,
    }));
  `;
  const dir = path.dirname(imPath);
  const child = spawnSync(process.execPath, ['--conditions=@leaf/source', '--input-type=module', '-e', source, imPath, tracesDir, point], {
    encoding: 'utf8', timeout: 10_000,
    env: {
      HOME: dir, PATH: process.env.PATH, LEAF_STATE_DB: path.join(dir, 'state.db'),
      LEAF_DATA_DIR: dir, LEAF_TRACES_DIR: tracesDir, LEAF_KERNEL_SOCK: path.join(dir, 'kernel.sock'),
      LEAF_KERNEL_SOCKET: path.join(dir, 'kernel.sock'),
    },
  });
  assert.equal(child.status, 73, child.error?.message ?? child.stderr);
}

for (const point of [
  'second temp', 'mkdir', 'directory rename', 'exclusive open', 'partial write', 'before file rename', 'normal commit',
]) {
  it('workspace publication and receipt recovery at ' + point, async t => {
    const { dir, dbPath, tracesDir } = makeTmpEnv('leaf-i5150-');
    const root = path.join(fs.realpathSync(dir), 'work');
    const lib = path.join(root, 'lib');
    const entry = path.join(root, 'a.txt');
    const imPath = path.join(dir, 'node-turn-results.db');
    const socketPath = path.join(dir, 'kernel.sock');
    const db = openKernelDb(dbPath);
    const kernel = new KernelServer(db, { socketPath, tracesDir, dataDir: dir, env: {} });
    const rpc = new LazyKernelUdsRpcClient(socketPath);
    const store = new GatewayRoStore({ dbPath, tracesDir });
    let im = new NodeTurnResultStoreDb(imPath);
    t.after(async () => {
      im.close();
      store.close();
      await rpc.close();
      await kernel.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });
    await kernel.start();
    const actorId = 'worker', turnId = 'turn-i5150', nodeId = 'node-i5150';
    const now = Date.now();
    fs.mkdirSync(root);
    const originalEntry = point === 'before file rename' ? 'a'.repeat(128 * 1024) : 'original';
    fs.writeFileSync(entry, originalEntry);
    const replace = point === 'mkdir' || point === 'directory rename' || point === 'partial write';
    if (replace) fs.writeFileSync(lib, 'old library');
    const cas = new LocalCasBlobStore({ rootDir: tracesDir });
    const workspaceStore = { cas, excluded: [] };
    const pkg = await packageWorkspaceAsync(workspaceStore, root);
    assert.ok(pkg);
    const manifest = (await cas.put(JSON.stringify({ files: pkg.files }))).sha256;
    const workspaceBinding = { ...pkg.binding, manifest };
    const userFile = '.leaf-00000000-0000-4000-8000-000000000001';
    fs.writeFileSync(path.join(root, userFile), 'mine');
    const blob = (text: string) => ({ sha256: cas.putSync(Buffer.from(text)).sha256, sizeBytes: text.length });
    const outputSha256 = (await cas.put(JSON.stringify({
      schemaVersion: 1, actorId, turnId, nodeId, inputBlobRefs: [manifest], text: 'done',
      artifacts: [
        { path: 'a.txt', action: 'modified', baseSha256: computeSha256(originalEntry), ...blob('lib/index.js') },
        ...(replace ? [{ path: 'lib', action: 'deleted', baseSha256: computeSha256('old library'), sha256: null, sizeBytes: 0 }] : []),
        { path: 'lib/index.js', action: 'added', ...blob('code') },
        { path: 'lib/tests.js', action: 'added', ...blob('tests') },
      ],
    }))).sha256;
    db.raw.prepare(`INSERT INTO actors (id, kind, name, status, model, work_dir, updated_at)
      VALUES (?, 'worker', 'Worker', 'idle', 'codex/gpt-5', ?, ?)`).run(actorId, root, now);
    db.raw.prepare(`INSERT INTO inbox (target_actor_id, sender_id, kind, read_urgency, payload, created_at, deliver_at)
      VALUES (?, 'root', 'delegate', 'now', '{"text":"edit"}', ?, ?)`).run(actorId, now, now);
    await rpc.request({ op: 'node.register', nodeId, os: 'linux', arch: 'x64', placement: 'desktop',
      transportMode: 'remote-cas', runtimes: [{ agentType: 'codex', maxConcurrency: 1, availableConcurrency: 1, health: 'healthy' }] });
    const lease = await rpc.request<{ ok: boolean; leaseEpoch: number; claimedInboxSeqs: number[] }>({
      op: 'turn.acquire', actorId, turnId, remoteNodeId: nodeId,
    });
    assert.ok(lease.ok);
    assert.equal(lease.claimedInboxSeqs.length, 1);
    im.set(turnId, {
      actorId, turnId, nodeId, workspaceBinding, outputSha256, transportMode: 'remote-cas', outcome: 'ok',
      completedAt: now, kernelTurnLeaseEpoch: lease.leaseEpoch, inboxSeqs: lease.claimedInboxSeqs,
    });
    const logs: unknown[] = [];
    const resume = async () => {
      const dispatcher = new GatewayNodeTurnDispatcher({
        store, workspaceStore, nodeBridge: createMockBridge([]).bridge, env: {},
        kernelRequest: (req, opts) => rpc.request(req, opts),
        turnResultStore: im, log: e => logs.push(e),
        commitBoundary: boundary => rpc.request({ op: 'boundary.commit', boundary }),
      });
      dispatcher.start();
      await dispatcher.stop();
      assert.ok(!im.getHostUndo(turnId), JSON.stringify(logs));
    };
    if (point !== 'normal commit') {
      im.close();
      interruptPublication(imPath, tracesDir, point);
      assert.equal(fs.readFileSync(entry, 'utf8'), point === 'before file rename' ? originalEntry : 'lib/index.js');
      im = new NodeTurnResultStoreDb(imPath);
      const journal = im;
      const pending = journal.getHostUndo(turnId);
      assert.equal(pending?.phase, 'publishing');
      assert.ok(pending.workspace?.kind === 'files');
      const undo = pending.workspace;
      const replay = () => rollbackHostUndo(undo, workspaceBinding, () => {}, undefined, workspaceStore);
      if (point === 'second temp' || point === 'exclusive open' || point === 'partial write') {
        assert.equal(fs.readFileSync(path.join(lib, 'index.js'), 'utf8'), 'code');
        const stage = undo.ops.at(-1);
        assert.ok(stage?.kind === 'stage');
        const prefix = point === 'exclusive open' ? '' : point === 'partial write' ? 'te' : 'tests';
        assert.equal(fs.readFileSync(stage.temp, 'utf8'), prefix);
        if (point === 'partial write') {
          // Same inode and length but different bytes, then identical bytes on a different inode.
          fs.writeFileSync(stage.temp, 'my');
          await assert.rejects(replay(), /remote_cas_rollback_conflict/);
          assert.equal(fs.readFileSync(stage.temp, 'utf8'), 'my');
          fs.writeFileSync(stage.temp, prefix);
          const original = path.join(dir, 'original-temp');
          fs.renameSync(stage.temp, original);
          fs.copyFileSync(original, stage.temp);
          await assert.rejects(replay(), /remote_cas_rollback_conflict/);
          assert.equal(fs.readFileSync(stage.temp, 'utf8'), prefix);
          fs.renameSync(original, stage.temp);
        }
      }
      if (point === 'directory rename') {
        const original = path.join(dir, 'original-directory');
        fs.renameSync(lib, original);
        fs.mkdirSync(lib);
        await assert.rejects(replay(), /remote_cas_rollback_conflict/);
        fs.rmdirSync(lib);
        fs.renameSync(original, lib);
      }
      await resume();
      assert.equal(journal.pendingDrains!().length, 1, JSON.stringify(logs));
      assert.equal(fs.readFileSync(entry, 'utf8'), originalEntry);
      if (replace) assert.equal(fs.readFileSync(lib, 'utf8'), 'old library');
      assert.deepEqual(fs.readdirSync(root).sort(), [userFile, 'a.txt', ...(replace ? ['lib'] : [])]);
      // A second interruption can occur after compensation but before the journal is cleared.
      await replay();
    }
    await resume();
    assert.equal(im.pendingDrains().length, 0, JSON.stringify(logs));
    assert.equal(db.raw.prepare("SELECT count(*) n FROM messages_meta WHERE role='assistant'").get()?.n, 1, JSON.stringify(logs));
    assert.equal(db.raw.prepare('SELECT count(*) n FROM inbox WHERE target_actor_id=? AND drained_at IS NULL').get(actorId)?.n, 0);
    assert.deepEqual(fs.readdirSync(root).sort(), [userFile, 'a.txt', 'lib']);
    assert.equal(fs.readFileSync(entry, 'utf8'), 'lib/index.js');
    assert.deepEqual(fs.readdirSync(lib).sort(), ['index.js', 'tests.js']);
    assert.equal(fs.readFileSync(path.join(lib, 'index.js'), 'utf8'), 'code');
    assert.equal(fs.readFileSync(path.join(lib, 'tests.js'), 'utf8'), 'tests');
    assert.equal(fs.readFileSync(path.join(root, userFile), 'utf8'), 'mine');
  });
}
