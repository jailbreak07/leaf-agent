import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import {
  openNodeTurnResultsRwStore,
  openReadOnlyDb,
  resolveNodeTurnResultsDbPath,
} from '../src/index.ts';

function makeTmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe('node-turn-results-rw (@leaf/store adapter)', () => {
  it('resolves sibling standalone node-turn-results.db path and preserves :memory:', () => {
    assert.equal(resolveNodeTurnResultsDbPath(undefined), ':memory:');
    assert.equal(resolveNodeTurnResultsDbPath(null), ':memory:');
    assert.equal(resolveNodeTurnResultsDbPath(''), ':memory:');
    assert.equal(resolveNodeTurnResultsDbPath('   '), ':memory:');
    assert.equal(resolveNodeTurnResultsDbPath(':memory:'), ':memory:');

    const resolved = resolveNodeTurnResultsDbPath('/tmp/leaf-example/state.db');
    assert.equal(resolved, path.join(path.resolve('/tmp/leaf-example'), 'node-turn-results.db'));
    assert.notEqual(path.basename(resolved), 'state.db');
    assert.notEqual(path.basename(resolved), 'im-state.db');
  });

  it('creates standalone WAL database schema, supports CRUD, prefix listing, and prefix deletion', (t) => {
    const dir = makeTmpDir('leaf-turn-rw-crud-');
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

    const dbPath = path.join(dir, 'nested', 'node-turn-results.db');
    const store = openNodeTurnResultsRwStore(dbPath);
    t.after(() => store.close());

    assert.equal(store.dbPath, path.resolve(dbPath));
    assert.equal(store.isClosed(), false);
    assert.equal(fs.existsSync(dbPath), true);

    // Inspect schema and journal mode through an independent read-only handle.
    const ro = openReadOnlyDb(dbPath);
    t.after(() => ro.close());
    const journalMode = ro.prepare('PRAGMA journal_mode').get() as { journal_mode?: string } | undefined;
    assert.equal(journalMode?.journal_mode?.toLowerCase(), 'wal');
    const indexRow = ro
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_node_turn_kv_recent'")
      .get() as { name?: string } | undefined;
    assert.equal(indexRow?.name, 'idx_node_turn_kv_recent');

    // JSON & raw CRUD + upsert
    assert.equal(store.getKvJson('turn:t1'), null);
    store.setKvJson('turn:t1', { outcome: 'ok', v: 1 }, 100);
    assert.deepEqual(store.getKvJson('turn:t1'), { outcome: 'ok', v: 1 });
    store.setKvJson('turn:t1', { outcome: 'ok', v: 2 }, 200);
    assert.deepEqual(store.getKvJson('turn:t1'), { outcome: 'ok', v: 2 });

    // Malformed JSON returns null from getKvJson while remaining readable as raw text
    store.setKvRaw('broken:1', '{not-json', 150);
    assert.equal(store.getKvRaw('broken:1'), '{not-json');
    assert.equal(store.getKvJson('broken:1'), null);

    // Prefix listing ordering (updated_at DESC, key ASC) and strict upper bound
    store.setKvJson('actor:b', ['t2'], 300);
    store.setKvJson('actor:a', ['t1'], 300);
    store.setKvJson('actor:c', ['t3'], 500);
    store.setKvJson('actor;outside', ['nope'], 999);

    assert.deepEqual(store.listKeysByPrefix('actor:'), [
      { key: 'actor:c', updatedAt: 500 },
      { key: 'actor:a', updatedAt: 300 },
      { key: 'actor:b', updatedAt: 300 },
    ]);
    assert.deepEqual(store.listKeysByPrefix('actor:', 2), [
      { key: 'actor:c', updatedAt: 500 },
      { key: 'actor:a', updatedAt: 300 },
    ]);
    assert.deepEqual(store.listKeysByPrefix(''), []);

    // Delete single key and delete by prefix
    store.deleteKv('actor:b');
    assert.equal(store.getKvJson('actor:b'), null);

    const deleted = store.deleteKeysByPrefix('actor:');
    assert.equal(deleted, 2);
    assert.deepEqual(store.listKeysByPrefix('actor:'), []);
    assert.deepEqual(store.getKvJson('actor;outside'), ['nope']);
    assert.equal(store.deleteKeysByPrefix(''), 0);
  });

  it('commits atomic immediate transactions and rolls back cleanly on error', () => {
    const store = openNodeTurnResultsRwStore(':memory:');
    try {
      store.setKvJson('turn:keep', { n: 1 }, 10);
      store.setKvJson('turn:drop', { n: 2 }, 20);

      // Failed transaction must roll back all mutations
      assert.throws(() => {
        store.withImmediateTx(() => {
          store.deleteKv('turn:keep');
          store.setKvJson('turn:new', { n: 3 }, 30);
          throw new Error('simulated_tx_failure');
        });
      }, /simulated_tx_failure/);

      assert.deepEqual(store.getKvJson('turn:keep'), { n: 1 });
      assert.equal(store.getKvJson('turn:new'), null);

      // Successful transaction commits atomically
      const removed = store.withImmediateTx(() => {
        const count = store.deleteKeysByPrefix('turn:');
        store.setKvJson('recent', [], 40);
        return count;
      });
      assert.equal(removed, 2);
      assert.deepEqual(store.listKeysByPrefix('turn:'), []);
      assert.deepEqual(store.getKvJson('recent'), []);
    } finally {
      store.close();
    }
  });

  it('supports PASSIVE and TRUNCATE WAL checkpoints, size-based truncation escalation, and non-blocking behavior under active readers', (t) => {
    const dir = makeTmpDir('leaf-turn-rw-wal-');
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

    // In-memory store returns null from checkpointWal and closes cleanly
    const mem = openNodeTurnResultsRwStore(':memory:');
    assert.equal(mem.dbPath, ':memory:');
    assert.equal(mem.checkpointWal('PASSIVE'), null);
    assert.equal(mem.checkpointWal('TRUNCATE'), null);
    mem.close();
    assert.equal(mem.isClosed(), true);

    const dbPath = path.join(dir, 'node-turn-results.db');
    const store = openNodeTurnResultsRwStore(dbPath, {
      walTruncateThresholdBytes: 1_024,
    });
    t.after(() => store.close());

    // Hold a concurrent read transaction before writing WAL frames to verify checkpointWal does not block
    store.setKvRaw('turn:wal-init', 'seed', 999);
    const reader = new DatabaseSync(dbPath, { readOnly: true });
    t.after(() => {
      try {
        reader.exec('ROLLBACK');
      } catch {
        // Already committed.
      }
      reader.close();
    });
    reader.exec('BEGIN DEFERRED');
    reader.prepare('SELECT count(*) AS n FROM node_turn_kv').get();

    // Generate enough WAL frames to exceed the 1 KiB threshold
    const payload = 'x'.repeat(2_048);
    for (let i = 0; i < 12; i += 1) {
      store.setKvRaw(`turn:wal-${i}`, payload, 1_000 + i);
    }

    const startMs = Date.now();
    const passiveUnderRead = store.checkpointWal('PASSIVE');
    const truncUnderRead = store.checkpointWal('TRUNCATE');
    const elapsedMs = Date.now() - startMs;

    assert.ok(passiveUnderRead !== null);
    assert.ok(truncUnderRead !== null);
    assert.equal(truncUnderRead.truncated, false);
    assert.ok(elapsedMs < 1_000, `checkpointWal must stay non-blocking under reader (took ${elapsedMs}ms)`);

    // Release reader -> PASSIVE escalates to TRUNCATE when WAL >= threshold
    reader.exec('COMMIT');
    store.setKvRaw('turn:wal-after-reader', payload, 2_000);
    const escalated = store.checkpointWal('PASSIVE');
    assert.ok(escalated !== null);
    assert.equal(escalated.busy, 0);
    assert.equal(escalated.truncated, true);
    assert.equal(fs.statSync(`${dbPath}-wal`).size, 0);

    // Explicit TRUNCATE also succeeds cleanly
    const explicitTrunc = store.checkpointWal('TRUNCATE');
    assert.ok(explicitTrunc !== null);
    assert.equal(explicitTrunc.busy, 0);
    assert.equal(explicitTrunc.truncated, true);

    // Reopen verifies persistence across close/restart
    store.close();
    const reopened = openNodeTurnResultsRwStore(dbPath, { walTruncateThresholdBytes: 0 });
    t.after(() => reopened.close());
    assert.equal(reopened.getKvRaw('turn:wal-after-reader'), payload);

    // With threshold 0, PASSIVE does not escalate to TRUNCATE
    reopened.setKvRaw('turn:no-escalate', payload, 3_000);
    const passiveOnly = reopened.checkpointWal('PASSIVE');
    assert.ok(passiveOnly !== null);
    assert.equal(passiveOnly.truncated, false);
  });

  it('handles closed state idempotently and cleans up handles on corrupt file open failure', (t) => {
    const dir = makeTmpDir('leaf-turn-rw-fail-');
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

    // Corrupt non-SQLite file must fail closed on open
    const corruptPath = path.join(dir, 'corrupt-turn-results.db');
    fs.writeFileSync(corruptPath, 'definitely-not-a-sqlite-header');
    assert.throws(() => openNodeTurnResultsRwStore(corruptPath));

    // Caller can cleanly fall back to :memory:
    const fallback = openNodeTurnResultsRwStore(':memory:');
    assert.equal(fallback.dbPath, ':memory:');
    fallback.setKvJson('turn:fallback', { ok: true }, 123);
    assert.deepEqual(fallback.getKvJson('turn:fallback'), { ok: true });

    // Post-close operations are safe and idempotent
    fallback.close();
    fallback.close();
    assert.equal(fallback.isClosed(), true);
    assert.equal(fallback.getKvRaw('turn:fallback'), null);
    assert.equal(fallback.getKvJson('turn:fallback'), null);
    assert.deepEqual(fallback.listKeysByPrefix('turn:'), []);
    assert.equal(fallback.deleteKeysByPrefix('turn:'), 0);
    fallback.setKvRaw('turn:after-close', 'ignored', 456);
    fallback.setKvJson('turn:after-close-json', { ignored: true }, 456);
    fallback.deleteKv('turn:fallback');
    assert.equal(fallback.checkpointWal('PASSIVE'), null);
    assert.throws(() => fallback.withImmediateTx(() => 1), /node_turn_results_db_closed/);
  });
});
