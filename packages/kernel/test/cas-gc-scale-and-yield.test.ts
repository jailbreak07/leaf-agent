import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { GroupCommitQueue, putTrace, runCasGcAsync, writeTraceBlobAtomic } from '../src/index.ts';
import { openTempKernelDb } from './helpers.ts';

function fixture(t: TestContext) {
  const { db, dir, cleanup } = openTempKernelDb();
  const traces = path.join(dir, 'traces');
  const queue = new GroupCommitQueue(db);
  t.after(async () => { await queue.close(); cleanup(); });
  return { db, traces, queue };
}

test('charges each file once, uses the newest alias age and verifies disk size before eviction', async t => {
  const { db, traces } = fixture(t);
  const now = Date.now();
  const oldest = putTrace(db, traces, 'old', 'old data', { now: now - 400 });
  const raw = oldest.blobPath.slice(0, -4) + '.raw';
  fs.writeFileSync(raw, Buffer.alloc(96));
  const alias = putTrace(db, traces, 'old-alias', 'shared', { now: now - 500 });
  putTrace(db, traces, 'new-alias', 'shared', { now: now - 100 });
  const middle = putTrace(db, traces, 'middle', 'middle', { now: now - 300 });
  const orphan = writeTraceBlobAtomic(traces, 'stale orphan');
  fs.utimesSync(orphan.blobPath, 1, 1);
  const total = oldest.compressedBytes + 96 + alias.compressedBytes + middle.compressedBytes;
  db.raw.prepare('UPDATE trace_index SET compressed_bytes = ? WHERE id = ?').run(9999, middle.id);
  const first = await runCasGcAsync(db, traces, { now, maxBytes: total });
  assert.equal(first.sweptBlobFiles, 1);
  assert.equal(first.sweptIndexRows, 0);
  assert.equal(fs.existsSync(orphan.blobPath), false);
  const opts = { now, maxBytes: total - 1, targetBytes: alias.compressedBytes + middle.compressedBytes };
  const dry = await runCasGcAsync(db, traces, { ...opts, dryRun: true });
  assert.ok(fs.existsSync(raw));
  const actual = await runCasGcAsync(db, traces, opts);
  assert.deepEqual(dry, { ...actual, dryRun: true });
  assert.equal(actual.freedBytes, oldest.compressedBytes + 96);
  assert.equal(actual.keptIndexRows, 3);
  assert.equal(actual.sweptBlobFiles, 2);
  assert.ok(fs.existsSync(alias.blobPath) && fs.existsSync(middle.blobPath));
  assert.ok(!fs.existsSync(raw) && !fs.existsSync(oldest.blobPath));
});

test('protects new references on both sides of the serialized delete, even same-row UPSERTs', async t => {
  const { db, queue, traces } = fixture(t);
  const now = Date.now();
  const ids = ['plain', 'reuse', 'steps:owner', 'view', 'pinned', 'body', 'note', 'late', 'victim'];
  const files = ids.map(id => putTrace(db, traces, id, id, { now: now - 10 }));
  const insert = db.raw.prepare(`INSERT INTO view_entries
    (actor_id,entry_id,trace_id,entry_kind,position,created_at,updated_at)
    VALUES ('root',?,?, 'tool',0,0,0)`);
  let injected = false;
  let restored = false;
  const result = await runCasGcAsync(db, traces, {
    now, maxBytes: 1, targetBytes: 0, indexBatchLimit: 2,
    enqueueWrite: fn => queue.enqueue((_, tx) => {
      if (!injected) {
        injected = true;
        putTrace(db, traces, 'new-alias', 'plain', { now });
        putTrace(db, traces, 'reuse', 'reuse', { now });
        insert.run('owner', null);
        insert.run('different-id', 'view');
        db.raw.exec(`
          UPDATE trace_index SET pinned = 1 WHERE id = 'pinned';
          INSERT INTO messages_meta (id,actor_id,role,kind,trace_id,created_at)
          VALUES ('delegate','root','assistant','delegate','body',0),('note','root','user','note',NULL,0);
        `);
      }
      const value = fn(tx);
      if (!restored && !db.raw.prepare("SELECT 1 FROM trace_index WHERE id = 'late'").get()) {
        restored = true;
        putTrace(db, traces, 'after-delete', 'late', { now });
      }
      return value;
    }),
  });
  assert.ok(injected && restored);
  for (const file of files) assert.equal(fs.existsSync(file.blobPath), file.id !== 'victim', file.id);
  assert.equal(result.sweptBlobFiles, 1);
  assert.equal(result.sweptIndexRows, 2);
  assert.equal(result.keptIndexRows, ids.length);
  assert.equal(db.raw.prepare("SELECT 1 FROM sqlite_temp_master WHERE name GLOB 'cas_gc_*'").get(), undefined);
});

test('equal-expiry pages make progress through protected rows and recheck new pins on the queue', async t => {
  const { db, traces, queue } = fixture(t);
  const now = Date.now();
  const body = putTrace(db, traces, 'retained', 'body', { now, expiresAt: now });
  const toPin = putTrace(db, traces, 'pin', 'new pin', { now, expiresAt: now });
  db.raw.exec(`
    INSERT INTO messages_meta(id,actor_id,role,kind,trace_id,created_at)
      VALUES('message','root','assistant','delegate','retained',0);
    WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i < 600)
      INSERT INTO trace_index(id,sha256,bytes,created_at,expires_at)
        SELECT 'tool-'||i, printf('%064x',i),1,0,1 FROM n;
    INSERT INTO view_entries(actor_id,entry_id,entry_kind,position,created_at,updated_at)
      SELECT 'root',id,'tool',rowid,0,0 FROM trace_index WHERE expires_at=1 AND rowid<=402;
  `);
  const preview = await runCasGcAsync(db, traces, { now, dryRun: true, maxBytes: 0, indexBatchLimit: 37 });
  assert.equal(preview.sweptIndexRows, 201);
  let writes = 0;
  const result = await runCasGcAsync(db, traces, {
    now, indexBatchLimit: 37, maxBytes: 0,
    enqueueWrite: fn => queue.enqueue((_, tx) => {
      if (!writes++) db.raw.exec("UPDATE trace_index SET pinned = 1 WHERE id = 'pin'");
      const deleted = fn(tx);
      assert.ok(Number(deleted) <= 37);
      return deleted;
    }),
  });
  assert.equal(result.sweptIndexRows, 200);
  assert.equal(result.keptIndexRows, 402);
  assert.ok(fs.existsSync(body.blobPath) && fs.existsSync(toPin.blobPath));
});

test('rechecks a whole turn when a context pin or new edge arrives after planning', async t => {
  const { db, queue, traces } = fixture(t);
  const now = Date.now();
  const link = db.raw.prepare('INSERT INTO trace_context_refs(message_id,sha256) VALUES(?,?)');
  const context = (id: string) => {
    const file = putTrace(db, traces, id, id, { now });
    db.raw.prepare("UPDATE trace_index SET id = 'context:' || sha256 WHERE id = ?").run(id);
    return file;
  };
  const files = ['a', 'b', 'c', 'd'].map(context);
  db.raw.exec(`
    INSERT INTO messages_meta(id,actor_id,role,kind,created_at)
    VALUES('turn1','root','assistant','assistant',1),('turn2','root','assistant','assistant',2);
  `);
  link.run('turn1', files[0]!.sha256);
  link.run('turn1', files[1]!.sha256);
  link.run('turn2', files[2]!.sha256);
  let injected = false;
  const result = await runCasGcAsync(db, traces, {
    maxBytes: 1, targetBytes: 0, now,
    enqueueWrite: fn => queue.enqueue((_, tx) => {
      if (!injected) {
        injected = true;
        db.raw.prepare('UPDATE trace_index SET pinned=1 WHERE sha256=?').run(files[0]!.sha256);
        link.run('turn2', files[3]!.sha256);
      }
      return fn(tx);
    }),
  });
  assert.ok(injected);
  assert.equal(result.sweptBlobFiles, 0);
  assert.equal(db.raw.prepare('SELECT count(*) AS n FROM trace_context_refs').get()!.n, 4);
  assert.equal(db.raw.prepare("SELECT count(*) AS n FROM messages_meta WHERE meta != '{}'").get()!.n, 0);
  for (const file of files) assert.ok(fs.existsSync(file.blobPath));
});

test('rechecks a diagnostic step when its note becomes a system pin after planning', async t => {
  const { db, queue, traces } = fixture(t);
  const now = Date.now();
  const step = putTrace(db, traces, 'steps:pin-race', 'diagnostic step', { now });
  db.raw.prepare(`
    INSERT INTO messages_meta(id,actor_id,role,kind,trace_id,created_at,meta)
    VALUES('pin-note','root','note','note','steps:pin-race',0,'{}')
  `).run();
  let injected = false;
  const result = await runCasGcAsync(db, traces, {
    maxBytes: 1, targetBytes: 0, now,
    enqueueWrite: fn => queue.enqueue((_, tx) => {
      if (!injected) {
        injected = true;
        db.raw.prepare('UPDATE messages_meta SET meta = ? WHERE id = ?')
          .run(JSON.stringify({ systemPin: true }), 'pin-note');
      }
      return fn(tx);
    }),
  });
  assert.ok(injected);
  assert.equal(result.sweptBlobFiles, 0);
  assert.equal(db.raw.prepare("SELECT count(*) AS n FROM trace_index WHERE id = 'steps:pin-race'").get()?.n, 1);
  assert.ok(fs.existsSync(step.blobPath));
});

test('a failed batch leaves no temporary change tracking or uncommitted deletions', async t => {
  const { db, traces, queue } = fixture(t);
  const file = putTrace(db, traces, 'one', 'one');
  await assert.rejects(runCasGcAsync(db, traces, {
    maxBytes: 1,
    enqueueWrite: fn => queue.enqueue((_, tx) => {
      fn(tx);
      throw new Error('rollback');
    }),
  }), /rollback/);
  assert.ok(fs.existsSync(file.blobPath));
  assert.equal(db.raw.prepare("SELECT 1 FROM sqlite_temp_master WHERE name GLOB 'cas_gc_*'").get(), undefined);
  assert.equal((await runCasGcAsync(db, traces, { maxBytes: 1 })).sweptIndexRows, 1);
});

// LEAF_TEST_CAS_GC_SCALE=1 exercises 50k index rows, 50k messages, 20k
// context references and 5k files. Keep CI assertions independent of host load.
test('no stat per known zstd blob under budget, bounded yielding writes above budget', async t => {
  const { db, queue, traces } = fixture(t);
  const full = process.env.LEAF_TEST_CAS_GC_SCALE === '1';
  const count = full ? 5000 : 400;
  const now = Date.now();
  const payload = Buffer.alloc(4096, 7);
  const hashes = Array.from({ length: count }, (_, i) => createHash('sha256').update(String(i)).digest('hex'));
  const insert = db.raw.prepare(`INSERT INTO trace_index(id,sha256,bytes,compressed_bytes,created_at)
    VALUES(?,?,?,?,?)`);
  const msg = db.raw.prepare(`INSERT INTO messages_meta(id,actor_id,role,kind,created_at,meta)
    VALUES(?,'root','assistant','assistant',?,?)`);
  const link = db.raw.prepare('INSERT INTO trace_context_refs(message_id,sha256) VALUES(?,?)');
  db.inTransaction(() => {
    for (const [i, sha] of hashes.entries()) {
      const shard = path.join(traces, sha.slice(0, 2));
      fs.mkdirSync(shard, { recursive: true });
      fs.writeFileSync(path.join(shard, sha + '.zst'), payload);
      for (let k = 0; k < 10; k++) {
        const created = now - count * 10 + i * 10 + k;
        const id = `m${i}_${k}`;
        msg.run(id, created, k < 2 ? JSON.stringify({ contextManifestCasSha256: sha }) : '{}');
        if (k < 2) {
          link.run(id, sha);
          link.run(id, hashes[i ^ 1]!);
        }
        const trace = k === 0 ? 'context:' + sha : (k < 5 ? 'steps:' : 'tool:') + id;
        insert.run(trace, sha, payload.length, payload.length, created);
      }
    }
  });

  const asyncStat = t.mock.method(fs.promises, 'stat');
  const syncStat = t.mock.method(fs, 'statSync');
  async function measure(maxBytes: number) {
    const start = performance.now();
    let previous = start;
    let gap = 0;
    let longestWrite = 0;
    let writes = 0;
    const sample = () => {
      const tick = performance.now();
      gap = Math.max(gap, tick - previous);
      previous = tick;
    };
    const timer = setInterval(sample, 5);
    try {
      const result = await runCasGcAsync(db, traces, {
        now, maxBytes, targetBytes: maxBytes,
        enqueueWrite: fn => queue.enqueue((_, tx) => {
          writes++;
          const before = performance.now();
          const value = fn(tx);
          longestWrite = Math.max(longestWrite, performance.now() - before);
          return value;
        }),
      });
      sample();
      t.diagnostic(JSON.stringify({ ms: previous - start, maxGapMs: gap, longestWrite, writes, ...result }));
      return { result, writes };
    } finally {
      clearInterval(timer);
    }
  }

  const ordinary = await measure(1 << 30);
  assert.equal(ordinary.result.keptIndexRows, count * 10);
  assert.equal(ordinary.result.keptBlobFiles, count);
  assert.equal(ordinary.writes, 0);
  for (const spy of [asyncStat, syncStat]) {
    assert.equal(spy.mock.calls.filter(c => String(c.arguments[0]).endsWith('.zst')).length, 0);
    spy.mock.restore();
  }

  const half = count * payload.length / 2;
  const pressure = await measure(half);
  assert.ok(pressure.writes > 1);
  assert.equal(pressure.result.sweptIndexRows, count * 5);
  assert.equal(pressure.result.keptIndexRows, count * 5);
  assert.equal(pressure.result.sweptBlobFiles, count / 2);
  assert.equal(pressure.result.freedBytes, half);
  assert.equal(db.raw.prepare('SELECT count(*) AS n FROM trace_context_refs').get()?.n, count * 2);
  for (const [i, sha] of hashes.entries()) {
    assert.equal(fs.existsSync(path.join(traces, sha.slice(0, 2), sha + '.zst')), i >= count / 2);
  }
});
