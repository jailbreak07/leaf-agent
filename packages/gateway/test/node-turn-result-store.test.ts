import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { KernelServer, openKernelDb } from '../../kernel/src/index.ts';
import {
  NodeTurnResultStoreDb,
  resolveNodeTurnResultsDbPath,
  type PendingHostUndo,
} from '../../node/src/index.ts';
import { GatewayServer } from '../src/server.ts';
import { makeTmpEnv } from './helpers/tmp.ts';

describe('NodeTurnResultStoreDb decoupling and external undo blobs', () => {
  it('offloads large restore_file undo payloads to external CAS files, verifies integrity, deduplicates shared blobs, and cleans up on finishDrain', (t) => {
    const { dir } = makeTmpEnv('leaf-turn-result-blobs-');
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

    const dbPath = path.join(dir, 'node-turn-results.db');
    const store = new NodeTurnResultStoreDb(dbPath, { inlineUndoMaxBytes: 1024 });
    t.after(() => store.close());

    assert.ok(store.undoBlobDir, 'file-backed store must allocate an external undoBlobDir');

    const smallPayload = Buffer.from('small-inline-content');
    const largePayload = Buffer.alloc(64 * 1024, 0x5a);
    const sharedLargePayload = Buffer.alloc(48 * 1024, 0x3c);

    const undoA: PendingHostUndo = {
      actorId: 'worker-a',
      epoch: 1,
      phase: 'published',
      workspace: {
        kind: 'files',
        ops: [
          { kind: 'restore_file', target: '/work/small.txt', data: smallPayload, mode: 0o644 },
          { kind: 'restore_file', target: '/work/large.bin', data: largePayload, mode: 0o600 },
          { kind: 'restore_file', target: '/work/shared.bin', data: sharedLargePayload, mode: 0o644 },
        ],
      },
    };
    const undoB: PendingHostUndo = {
      actorId: 'worker-b',
      epoch: 2,
      phase: 'published',
      workspace: {
        kind: 'files',
        ops: [
          { kind: 'restore_file', target: '/work/shared-copy.bin', data: sharedLargePayload, mode: 0o644 },
        ],
      },
    };

    store.saveHostUndo('turn-a', undoA);
    store.saveHostUndo('turn-b', undoB);

    // SQLite row must store compact blob references rather than 64 KiB+ base64 strings.
    const rawA = store.getRawKey<Record<string, unknown>>('undo:turn-a');
    assert.ok(rawA);
    const rawJsonSize = JSON.stringify(rawA).length;
    assert.ok(rawJsonSize < 4_096, `expected compact undo JSON with external blob refs, got ${rawJsonSize} bytes`);

    // Round-trip read reconstructs exact buffers for both inline and externalized entries.
    const loadedA = store.getHostUndo('turn-a');
    assert.ok(loadedA?.workspace?.kind === 'files');
    assert.deepEqual(
      loadedA.workspace.ops.map((op) => (op.kind === 'restore_file' ? op.data : null)),
      [smallPayload, largePayload, sharedLargePayload],
    );

    const listBlobFiles = (): string[] => {
      if (!store.undoBlobDir || !fs.existsSync(store.undoBlobDir)) return [];
      const found: string[] = [];
      for (const shard of fs.readdirSync(store.undoBlobDir, { withFileTypes: true })) {
        if (!shard.isDirectory()) continue;
        for (const entry of fs.readdirSync(path.join(store.undoBlobDir, shard.name))) {
          if (entry.endsWith('.bin')) found.push(path.join(store.undoBlobDir, shard.name, entry));
        }
      }
      return found.sort();
    };

    // 2 unique large payloads -> 2 external blob files on disk.
    const blobsBeforeFinish = listBlobFiles();
    assert.equal(blobsBeforeFinish.length, 2);

    // Finishing turn-a deletes its exclusive large blob but retains the blob still shared with turn-b.
    store.finishDrain('turn-a');
    assert.equal(store.getHostUndo('turn-a'), null);
    assert.equal(listBlobFiles().length, 1);

    const loadedB = store.getHostUndo('turn-b');
    assert.ok(loadedB?.workspace?.kind === 'files');
    const opB = loadedB.workspace.ops[0];
    assert.ok(opB?.kind === 'restore_file');
    assert.deepEqual(opB.data, sharedLargePayload);

    // Tampering with the on-disk external blob file must fail closed on read.
    const remainingBlobPath = listBlobFiles()[0]!;
    const originalBlobBytes = fs.readFileSync(remainingBlobPath);
    const corrupted = Buffer.from(originalBlobBytes);
    corrupted[0] ^= 0xff;
    fs.writeFileSync(remainingBlobPath, corrupted);
    assert.throws(() => store.getHostUndo('turn-b'), /remote_cas_journal_invalid/);

    // Restore valid bytes and finish turn-b -> all external blob files reclaimed.
    fs.writeFileSync(remainingBlobPath, originalBlobBytes);
    store.finishDrain('turn-b');
    assert.equal(listBlobFiles().length, 0);
  });

  it('GatewayServer isolates nodeTurnResultStore in node-turn-results.db with zero writes to im-state.db', async (t) => {
    const { dir, dbPath, tracesDir } = makeTmpEnv('leaf-gw-turn-store-');
    const socketPath = path.join(dir, 'kernel.sock');
    const db = openKernelDb(dbPath);
    const kernel = new KernelServer(db, { socketPath, tracesDir, dataDir: dir, env: {} });
    await kernel.start();
    const gw = new GatewayServer({
      host: '127.0.0.1',
      port: 0,
      stateDbPath: dbPath,
      tracesDir,
      socketPath,
      settingsPath: path.join(dir, 'settings.json'),
      autoDiscoverPlugins: false,
      env: {},
    });
    t.after(async () => {
      await gw.close();
      await kernel.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });

    assert.equal(gw.nodeTurnResultStore.dbPath, resolveNodeTurnResultsDbPath(dbPath));
    assert.notEqual(gw.nodeTurnResultStore.dbPath, gw.imStateStore.dbPath);

    // Idle GatewayServer keeps node-turn-results.db lazy until first write.
    assert.equal(fs.existsSync(gw.nodeTurnResultStore.dbPath), false);
    assert.equal(gw.nodeTurnResultStore.get('turn-gw-missing'), null);
    assert.equal(fs.existsSync(gw.nodeTurnResultStore.dbPath), false);

    gw.nodeTurnResultStore.set('turn-gw-1', {
      turnId: 'turn-gw-1',
      actorId: 'worker-gw',
      nodeId: 'node-gw',
      outcome: 'ok',
      completedAt: Date.now(),
    });

    assert.equal(fs.existsSync(gw.nodeTurnResultStore.dbPath), true);
    assert.equal(gw.nodeTurnResultStore.get('turn-gw-1')?.actorId, 'worker-gw');
    assert.equal(gw.imStateStore.getPluginKv('gateway.node_turn_results', 'turn:turn-gw-1'), null);
    assert.equal(gw.imStateStore.countPluginKvByPrefix('gateway.node_turn_results', 'turn:'), 0);
  });
});
