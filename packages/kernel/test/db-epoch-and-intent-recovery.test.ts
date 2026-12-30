import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, test, type TestContext } from 'node:test';
import { startGateway } from '../../gateway/src/index.ts';
import { fetchJson, postJson } from '../../gateway/test/helpers/http.ts';
import { openKernelDb, startKernel, type KernelDb } from '../src/index.ts';
import { createTempEnv, seedRootActor } from './helpers.ts';

function fixture(t: TestContext) {
  const { dir, dbPath, tracesDir, sockPath } = createTempEnv('leaf-i5365-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const env = {
    HOME: dir, PATH: process.env.PATH, LEAF_DATA_DIR: dir, LEAF_STATE_DB: dbPath,
    LEAF_TRACES_DIR: tracesDir, LEAF_KERNEL_SOCK: sockPath, LEAF_KERNEL_SOCKET: sockPath,
  };
  const work = path.join(dir, 'work');
  fs.mkdirSync(work);
  const db = openKernelDb(dbPath, { env });
  seedRootActor(db, 'root', work);
  const epoch = readEpoch(db.raw);
  assert.equal(db.checkpoint('TRUNCATE').busy, 0);
  db.close();

  async function serve<T>(run: (url: string, db: KernelDb) => Promise<T>) {
    const kernel = await startKernel({ disableTimers: true, groupCommitMs: 1 }, env);
    try {
      const gateway = await startGateway({
        env, stateDbPath: dbPath, tracesDir, socketPath: kernel.config.socketPath,
        host: '127.0.0.1', port: 0, requireAuth: false, autoDiscoverPlugins: false,
      });
      try { return await run(gateway.address().url, kernel.db); }
      finally { await gateway.close(); }
    } finally { await kernel.stop(); }
  }
  return { env, serve, dbPath, epoch, snapshot: path.join(dir, 'snapshot.db') };
}

function readEpoch(sql: DatabaseSync): string {
  const epoch = sql.prepare("SELECT val FROM kernel_meta WHERE key='db_epoch'").get()?.val;
  assert.ok(typeof epoch === 'string' && epoch);
  return epoch;
}

function identity(file: string) {
  const { dev, ino, birthtimeNs } = fs.statSync(file, { bigint: true });
  return { dev, ino, birthtimeNs };
}

function interruptWalSwitch(env: NodeJS.ProcessEnv, mode: 'kill' | 'busy') {
  // Cut immediately after the real journal change, before any subsequent
  // statement can commit. The lock holder is a separate SQLite connection.
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { DatabaseSync } from 'node:sqlite';
    import { openKernelDb } from '../src/index.ts';
    const file = process.env.LEAF_STATE_DB;
    const exec = DatabaseSync.prototype.exec;
    let lock;
    DatabaseSync.prototype.exec = function (sql) {
      exec.call(this, sql);
      if (!/PRAGMA journal_mode\\s*=\\s*WAL/i.test(sql)) return;
      if ('${mode}' === 'kill') process.kill(process.pid, 'SIGKILL');
      lock = new DatabaseSync(file);
      lock.exec('BEGIN IMMEDIATE');
    };
    try { openKernelDb(file, { busyTimeoutMs: 25 }); }
    catch (err) {
      if (!lock || err.errcode !== 5) throw err;
      process.exit(71);
    }
  `], { env, cwd: import.meta.dirname, encoding: 'utf8', timeout: 15_000 });
  if (mode === 'busy') assert.equal(child.status, 71, child.stderr);
  else assert.equal(child.signal, 'SIGKILL', child.stderr);
  const sql = new DatabaseSync(env.LEAF_STATE_DB!, { readOnly: true });
  try {
    assert.equal(sql.prepare('PRAGMA journal_mode').get()?.journal_mode, 'wal');
    return readEpoch(sql);
  } finally { sql.close(); }
}

async function say(url: string, text: string) {
  const sent = await postJson(url + '/api/say', { text });
  assert.equal(sent.status, 200, sent.raw);
  assert.equal(sent.body.inboxSeq, 1);
  const boot = await fetchJson<{ seq: number; epoch: string; dbEpoch: string }>(url + '/api/bootstrap');
  assert.equal(boot.status, 200);
  assert.ok(boot.body.dbEpoch && boot.body.epoch && boot.body.seq > 0);
  return boot.body;
}

for (const mode of ['offline WAL', 'live TRUNCATE', 'kill', 'busy'] as const) {
  test(`stale sync, stream and DELETE after same-inode restore (${mode})`, async t => {
    const { env, serve, dbPath, snapshot, epoch } = fixture(t);
    if (mode === 'offline WAL') fs.copyFileSync(dbPath, snapshot);
    const old = await serve(async (url, db) => {
      if (mode === 'live TRUNCATE') {
        assert.equal(db.checkpoint('TRUNCATE').busy, 0);
        fs.copyFileSync(dbPath, snapshot);
      }
      if (mode === 'kill' || mode === 'busy') db.raw.prepare('VACUUM INTO ?').run(snapshot);
      return say(url, 'old message');
    });
    assert.equal(old.dbEpoch, epoch);
    for (const suffix of ['-wal', '-shm']) assert.equal(fs.existsSync(dbPath + suffix), false);
    const before = identity(dbPath);
    fs.copyFileSync(snapshot, dbPath);
    assert.deepEqual(identity(dbPath), before);
    const interrupted = mode === 'kill' || mode === 'busy' ? interruptWalSwitch(env, mode) : null;
    if (interrupted) assert.notEqual(interrupted, old.dbEpoch, 'WAL must never expose the snapshot epoch');

    const current = await serve(async url => {
      const next = await say(url, 'new message');
      assert.equal(next.epoch, old.epoch);
      assert.equal(next.seq, old.seq, 'the new log has caught up to the stale cursor');
      const query = `since=${old.seq}&epoch=${old.epoch}&dbEpoch=${old.dbEpoch}`;
      const sync = await fetchJson(`${url}/api/sync?${query}`);
      const stream = await fetch(`${url}/api/sync/stream?${query}`, { signal: AbortSignal.timeout(3000) });
      await stream.body?.cancel();
      const deletion = await fetchJson(`${url}/api/inbox/1?confirm=true&dbEpoch=${old.dbEpoch}`, { method: 'DELETE' });
      assert.deepEqual([sync.status, stream.status, deletion.status], [410, 410, 409]);
      assert.equal(sync.body.reason, 'db_epoch_mismatch');
      assert.equal(deletion.body.code, 'DB_EPOCH_MISMATCH');
      assert.notEqual(next.dbEpoch, old.dbEpoch);
      if (interrupted) assert.equal(next.dbEpoch, interrupted);
      return next.dbEpoch;
    });
    const reopened = openKernelDb(dbPath, { env });
    try {
      assert.equal(readEpoch(reopened.raw), current);
      assert.equal(reopened.raw.prepare("SELECT payload ->> '$.text' AS text FROM inbox WHERE seq=1").get()?.text, 'new message');
      assert.deepEqual(reopened.raw.prepare('PRAGMA foreign_key_check').all(), []);
      assert.equal(reopened.raw.prepare('PRAGMA integrity_check').get()?.integrity_check, 'ok');
    } finally { reopened.close(); }
  });
}

test('normal writes, pruning, checkpoints and repeated reopens preserve dbEpoch', t => {
  const { env, dbPath, epoch } = fixture(t);
  for (const mode of ['PASSIVE', 'FULL', 'RESTART', 'TRUNCATE'] as const) {
    const db = openKernelDb(dbPath, { env, walAutoCheckpoint: 0 });
    try {
      assert.equal(readEpoch(db.raw), epoch);
      if (mode === 'PASSIVE') {
        assert.equal(db.raw.prepare('SELECT total_changes() AS n').get()?.n, 0, 'clean reopen stays read-only');
      }
      db.appendSyncAction('actor', 'root', 'upsert', {});
      if (mode === 'TRUNCATE') db.raw.exec('DELETE FROM sync_actions');
      assert.equal(db.checkpoint(mode).busy, 0);
      assert.equal(readEpoch(db.raw), epoch);
    } finally { db.close(); }
  }
  const db = openKernelDb(dbPath, { env });
  try { assert.equal(readEpoch(db.raw), epoch); }
  finally { db.close(); }
});

test('checkpointed same-inode rollback is detected by the commit high-water mark', t => {
  const { env, dbPath, snapshot, epoch } = fixture(t);
  const writer = openKernelDb(dbPath, { env, walAutoCheckpoint: 0 });
  let snapshotGeneration = 0;
  try {
    writer.inTransaction(() => writer.appendSyncAction('actor', 'root', 'upsert', { phase: 'snapshot' }));
    assert.equal(writer.checkpoint('TRUNCATE').busy, 0);
    fs.copyFileSync(dbPath, snapshot);
    snapshotGeneration = Number(
      (writer.raw.prepare("SELECT val FROM kernel_meta WHERE key='db_commit_generation'").get() as { val: string }).val,
    );

    writer.inTransaction(() => writer.appendSyncAction('actor', 'root', 'upsert', { phase: 'after-snapshot' }));
    assert.equal(writer.checkpoint('TRUNCATE').busy, 0);
    const highWater = Number(fs.readFileSync(`${dbPath}-epoch-generation`, 'utf8').trim());
    assert.ok(highWater > snapshotGeneration, 'each committed transaction must advance the external high-water mark');
    assert.equal(readEpoch(writer.raw), epoch);
  } finally {
    writer.close();
  }

  fs.copyFileSync(snapshot, dbPath);
  const restored = openKernelDb(dbPath, { env });
  try {
    assert.notEqual(readEpoch(restored.raw), epoch, 'restoring an older checkpoint must rotate db_epoch');
    assert.equal(
      Number((restored.raw.prepare("SELECT val FROM kernel_meta WHERE key='db_commit_generation'").get() as { val: string }).val),
      Number(fs.readFileSync(`${dbPath}-epoch-generation`, 'utf8').trim()),
      'reopen must rebase the database generation above the stale snapshot',
    );
  } finally { restored.close(); }
});

test('SIGKILL after checkpointed writes rotates db_epoch after same-inode restore', async t => {
  const { env, dbPath, snapshot, epoch } = fixture(t);
  const checkpoint = openKernelDb(dbPath, { env, walAutoCheckpoint: 0 });
  try {
    assert.equal(checkpoint.checkpoint('TRUNCATE').busy, 0);
    fs.copyFileSync(dbPath, snapshot);
  } finally { checkpoint.close(); }

  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import { openKernelDb } from '../src/index.ts';
    const db = openKernelDb(process.env.LEAF_STATE_DB, { env: process.env, walAutoCheckpoint: 0 });
    db.inTransaction(() => db.appendSyncAction('actor', 'root', 'upsert', { phase: 'post-snapshot-1' }));
    if (db.checkpoint('TRUNCATE').busy !== 0) process.exit(71);
    db.inTransaction(() => db.appendSyncAction('actor', 'root', 'upsert', { phase: 'post-snapshot-2' }));
    if (db.checkpoint('TRUNCATE').busy !== 0) process.exit(72);
    process.stdout.write('ready\\n');
    setInterval(() => {}, 1000);
  `], {
    cwd: import.meta.dirname,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let exitPromise: Promise<{ code: number | null; signal: NodeJS.Signals | null }> | undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      let output = '';
      child.stdout?.setEncoding('utf8');
      child.stdout?.on('data', chunk => {
        output += String(chunk);
        if (output.includes('ready')) resolve();
      });
      child.stderr?.setEncoding('utf8');
      child.stderr?.on('data', () => {});
      child.once('error', reject);
      child.once('exit', (code, signal) => reject(new Error(`child exited before ready: ${code}/${signal}`)));
    });
    exitPromise = new Promise(resolve => {
      child.once('exit', (code, signal) => resolve({ code, signal }));
    });
    assert.equal(child.kill('SIGKILL'), true);
    assert.deepEqual(await exitPromise, { code: null, signal: 'SIGKILL' });
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL');
      if (exitPromise) await exitPromise;
    }
  }

  const before = identity(dbPath);
  fs.copyFileSync(snapshot, dbPath);
  assert.deepEqual(identity(dbPath), before, 'restore must preserve the database inode');
  const restored = openKernelDb(dbPath, { env });
  try {
    assert.notEqual(readEpoch(restored.raw), epoch, 'SIGKILL plus an old snapshot must rotate db_epoch');
  } finally { restored.close(); }
});

test('repeated restores rotate even with unchanged sync and inbox sequences', t => {
  const { env, dbPath, snapshot, epoch } = fixture(t);
  fs.copyFileSync(dbPath, snapshot);
  const writer = openKernelDb(dbPath, { env });
  writer.raw.exec("UPDATE actors SET name='renamed' WHERE id='root'");
  writer.close();
  const seen = new Set([epoch]);
  for (let i = 0; i < 2; i++) {
    fs.copyFileSync(snapshot, dbPath);
    const restored = openKernelDb(dbPath, { env });
    try {
      const current = readEpoch(restored.raw);
      assert.ok(!seen.has(current), 'a snapshot must never resurrect a published epoch');
      seen.add(current);
    } finally { restored.close(); }
  }
});

test('a legacy WAL database adopts the marker without invalidating current clients', t => {
  const { env, dbPath, epoch } = fixture(t);
  const sql = new DatabaseSync(dbPath);
  sql.exec("DELETE FROM kernel_meta WHERE key='db_marker'");
  sql.close();
  fs.unlinkSync(dbPath + '-epoch');
  const db = openKernelDb(dbPath, { env });
  try {
    assert.equal(readEpoch(db.raw), epoch);
    db.inTransaction(() => db.appendSyncAction('actor', 'root', 'event'));
  } finally { db.close(); }
  const next = openKernelDb(dbPath, { env });
  try { assert.equal(readEpoch(next.raw), epoch); }
  finally { next.close(); }
});

test('interrupted marker publication and ordinary WAL crash recovery preserve dbEpoch', t => {
  const { env, dbPath, epoch } = fixture(t);
  for (const cut of ['before rename', 'after write']) {
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
      import fs from 'node:fs';
      import { openKernelDb } from '../src/index.ts';
      const db = openKernelDb(process.env.LEAF_STATE_DB, { walAutoCheckpoint: 0 });
      if ('${cut}' === 'before rename') fs.renameSync = () => process.exit(71);
      db.inTransaction(() => db.appendSyncAction('actor', 'root', 'event'));
      process.exit(72);
    `], { env, cwd: import.meta.dirname, encoding: 'utf8', timeout: 15_000 });
    assert.equal(child.status, cut === 'before rename' ? 71 : 72, child.stderr);
    assert.ok(fs.statSync(dbPath + '-wal').size > 0);
    const db = openKernelDb(dbPath, { env });
    try {
      assert.equal(readEpoch(db.raw), epoch);
      assert.equal(db.getLatestSyncSeq(), cut === 'before rename' ? 0 : 1);
    } finally { db.close(); }
  }
});

describe('db_epoch commit generation concurrency and sidecar FD hygiene', () => {
  function concurrencyFixture(t: TestContext) {
    const { dir, dbPath, tracesDir, sockPath } = createTempEnv('leaf-epoch-concurrency-');
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const env = {
      HOME: dir,
      PATH: process.env.PATH,
      TMPDIR: process.env.TMPDIR,
      LEAF_DATA_DIR: dir,
      LEAF_STATE_DB: dbPath,
      LEAF_TRACES_DIR: tracesDir,
      LEAF_KERNEL_SOCK: sockPath,
      LEAF_KERNEL_SOCKET: sockPath,
    } satisfies NodeJS.ProcessEnv;
    return { dir, dbPath, env };
  }

  function readGeneration(db: DatabaseSync): number {
    const value = db.prepare("SELECT val FROM kernel_meta WHERE key='db_commit_generation'").get()?.val;
    assert.equal(typeof value, 'string');
    return Number(value);
  }

  function readHighWater(dbPath: string): number {
    return Number(fs.readFileSync(`${dbPath}-epoch-generation`, 'utf8').trim());
  }

  test('failed writer cleanup cannot lower a concurrent committed generation', (t) => {
    const { dbPath, env } = concurrencyFixture(t);
    const a = openKernelDb(dbPath, { env, walAutoCheckpoint: 0 });
    const b = openKernelDb(dbPath, { env, walAutoCheckpoint: 0 });
    const snapshot = `${dbPath}.snapshot`;
    try {
      a.appendSyncAction('actor', 'a', 'event', { writer: 'a-1' });
      b.appendSyncAction('actor', 'b', 'event', { writer: 'b-1' });
      assert.equal(a.checkpoint('TRUNCATE').busy, 0);
      fs.copyFileSync(dbPath, snapshot);

      const exec = a.raw.exec.bind(a.raw);
      let interleaved = false;
      (a.raw as unknown as { exec: typeof a.raw.exec }).exec = (sql: string, ...args: never[]) => {
        const result = exec(sql, ...args);
        if (!interleaved && /^ROLLBACK$/i.test(sql)) {
          interleaved = true;
          b.appendSyncAction('actor', 'b', 'event', { writer: 'b-2' });
          assert.equal(b.checkpoint('TRUNCATE').busy, 0);
        }
        return result;
      };

      assert.throws(() => a.inTransaction(() => {
        a.raw.exec('PRAGMA defer_foreign_keys=ON');
        a.raw.exec(
          "INSERT INTO turn_attempt_takes (actor_id, attempt_id, inbox_seq) VALUES ('r','a',123)",
        );
      }), /FOREIGN KEY/);
      assert.equal(interleaved, true);

      const dbGeneration = readGeneration(a.raw);
      assert.equal(readHighWater(dbPath), dbGeneration);
    } finally {
      a.close();
      b.close();
    }

    const beforeRestore = new DatabaseSync(dbPath, { readOnly: true });
    let beforeEpoch: string;
    try { beforeEpoch = readEpoch(beforeRestore); } finally { beforeRestore.close(); }
    fs.copyFileSync(snapshot, dbPath);
    const restored = openKernelDb(dbPath, { env, walAutoCheckpoint: 0 });
    try {
      assert.notEqual(readEpoch(restored.raw), beforeEpoch);
      assert.equal(restored.getLatestSyncSeq(), 2);
    } finally {
      restored.close();
    }
  });

  test('killed pre-commit and post-rollback intents preserve dbEpoch', (t) => {
    const { dbPath, env } = concurrencyFixture(t);
    const initial = openKernelDb(dbPath, { env, walAutoCheckpoint: 0 });
    initial.appendSyncAction('actor', 'root', 'event', { phase: 'baseline' });
    assert.equal(initial.checkpoint('TRUNCATE').busy, 0);
    const epoch = readEpoch(initial.raw);
    initial.close();

    const childScript = (mode: 'before-commit' | 'after-rollback') => `
      import { openKernelDb } from '../src/index.ts';
      const db = openKernelDb(process.env.LEAF_STATE_DB, { env: process.env, walAutoCheckpoint: 0 });
      const realExec = db.raw.exec.bind(db.raw);
      let commits = 0;
      let rollbacks = 0;
      db.raw.exec = function (sql, ...args) {
        if (/^COMMIT$/i.test(String(sql))) {
          commits += 1;
          if ('${mode}' === 'before-commit' && commits === 3) process.kill(process.pid, 'SIGKILL');
        }
        const result = realExec(sql, ...args);
        if (/^ROLLBACK$/i.test(String(sql))) {
          rollbacks += 1;
          if ('${mode}' === 'after-rollback' && rollbacks === 1) process.kill(process.pid, 'SIGKILL');
        }
        if ('${mode}' === 'before-commit' && commits === 3) process.kill(process.pid, 'SIGKILL');
        return result;
      };
      if ('${mode}' === 'before-commit') {
        db.inTransaction(() => db.appendSyncAction('actor', 'root', 'event', { phase: 'killed' }), { commitGeneration: true });
      } else {
        try {
          db.inTransaction(() => {
            db.raw.exec('PRAGMA defer_foreign_keys=ON');
            db.raw.exec(
              "INSERT INTO turn_attempt_takes (actor_id, attempt_id, inbox_seq) VALUES ('r','a',123)",
            );
          }, { commitGeneration: true });
        } catch {}
      }
    `;

    for (const mode of ['before-commit', 'after-rollback'] as const) {
      const child = spawnSync(
        process.execPath,
        ['--input-type=module', '-e', childScript(mode)],
        { cwd: import.meta.dirname, env, encoding: 'utf8', timeout: 15_000 },
      );
      assert.equal(child.signal, 'SIGKILL', `${mode}: ${child.stderr}`);
      const reopened = openKernelDb(dbPath, { env, walAutoCheckpoint: 0 });
      try {
        assert.equal(readEpoch(reopened.raw), epoch, mode);
        assert.equal(reopened.getLatestSyncSeq(), 1, mode);
        assert.equal(fs.existsSync(`${dbPath}-epoch-generation-intent`), false, mode);
      } finally {
        reopened.close();
      }
    }
  });

  test('failed construction closes the generation sidecar descriptor', (t) => {
    const { dir, dbPath, env } = concurrencyFixture(t);
    const ready = openKernelDb(dbPath, { env });
    ready.close();

    // Darwin exposes file descriptors in /dev/fd as device nodes, not symlinks.
    const fdRoot = process.platform === 'darwin' ? '/dev/fd' : '/proc/self/fd';
    if (!fs.existsSync(fdRoot)) return t.skip('[PLATFORM_ONLY] requires an enumerable file descriptor directory');
    const countSidecarFds = (file = dbPath) => {
      const sidecar = fs.statSync(file + '-epoch-generation', { bigint: true });
      return fs.readdirSync(fdRoot).filter(entry => {
        try {
          const st = fs.fstatSync(Number(entry), { bigint: true });
          return st.dev === sidecar.dev && st.ino === sidecar.ino;
        } catch { return false; } // The directory descriptor itself may have closed.
      }).length;
    };
    const probe = fs.openSync(dbPath + '-epoch-generation', 'r');
    try { assert.equal(countSidecarFds(), 1); } finally { fs.closeSync(probe); }

    const lock = new DatabaseSync(dbPath, { timeout: 10 });
    try {
      lock.exec('PRAGMA journal_mode=DELETE');
      lock.exec('BEGIN');
      lock.prepare('SELECT * FROM kernel_meta').all();
      assert.equal(countSidecarFds(), 0);
      for (let i = 0; i < 10; i += 1) {
        assert.throws(() => openKernelDb(dbPath, { env, busyTimeoutMs: 10 }), /busy|locked/i);
      }
      assert.equal(countSidecarFds(), 0);
    } finally {
      try { lock.exec('ROLLBACK'); } catch { /* already closed */ }
      lock.close();
    }

    const badPath = path.join(dir, 'bad.db');
    const malformed = new DatabaseSync(badPath);
    malformed.exec('CREATE TABLE kernel_meta (key TEXT PRIMARY KEY)');
    malformed.close();
    for (let i = 0; i < 5; i += 1) {
      assert.throws(() => openKernelDb(badPath, { env, busyTimeoutMs: 10 }));
    }
    assert.equal(countSidecarFds(badPath), 0);
  });
});

describe('epoch generation intent rollback and transaction cleanup', () => {
  function intentFixture(t: TestContext) {
    const { dir, dbPath, tracesDir, sockPath } = createTempEnv('leaf-epoch-intent-');
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const env = {
      PATH: process.env.PATH,
      HOME: dir,
      TMPDIR: dir,
      LEAF_STATE_DB: dbPath,
      LEAF_DATA_DIR: dir,
      LEAF_TRACES_DIR: tracesDir,
      LEAF_ATTACHMENTS_DIR: path.join(dir, 'attachments'),
      LEAF_UPLOADS_DIR: path.join(dir, 'uploads'),
      LEAF_KERNEL_SOCK: sockPath,
      LEAF_KERNEL_SOCKET: sockPath,
    };
    const highWater = () => Number(fs.readFileSync(`${dbPath}-epoch-generation`, 'utf8').trim());
    const intent = path.join(fs.realpathSync(dir), path.basename(dbPath) + '-epoch-generation-intent');
    return { dir, dbPath, env, highWater, intent };
  }

  function meta(sql: DatabaseSync, key: string) {
    const value = sql.prepare('SELECT val FROM kernel_meta WHERE key=?').get(key)?.val;
    assert.ok(typeof value === 'string' && value.length > 0);
    return value;
  }

  function latest(sql: DatabaseSync) {
    return sql.prepare('SELECT MAX(seq) AS seq FROM sync_actions').get()?.seq;
  }

  const cannotRestrictDir = process.platform === 'win32' || process.getuid?.() === 0;

  for (const cut of ['before COMMIT', 'after COMMIT', 'unlink failed', 'torn intent'] as const) {
    for (const restore of [false, true]) {
      test(`SIGKILL (${cut}), ${restore ? 'in-place rollback' : 'no rollback'}`, (t) => {
        if (cut === 'unlink failed' && cannotRestrictDir) return t.skip('requires non-root POSIX permissions');
        const { dir, dbPath, env, highWater, intent } = intentFixture(t);
        const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
          import assert from 'node:assert/strict';
          import fs from 'node:fs';
          import { openKernelDb } from '../src/index.ts';
          const cut = process.argv[1];
          const file = process.env.LEAF_STATE_DB;
          const db = openKernelDb(file, { env: process.env, walAutoCheckpoint: 0 });
          assert.equal(db.appendSyncAction('actor', 'snapshot', 'event'), 1);
          assert.equal(db.checkpoint('TRUNCATE').busy, 0);
          fs.copyFileSync(file, file + '.snapshot');
          const exec = db.raw.exec.bind(db.raw);
          if (cut === 'unlink failed') {
            db.raw.exec = sql => {
              exec(sql);
              if (sql === 'COMMIT') fs.chmodSync(process.env.LEAF_DATA_DIR, 0o500);
            };
          }
          assert.equal(db.inTransaction(() => db.appendSyncAction('actor', 'confirmed', 'event'), { commitGeneration: true }), 2);
          assert.equal(db.checkpoint('TRUNCATE').busy, 0);
          if (cut === 'unlink failed') process.kill(process.pid, 'SIGKILL');
          if (cut === 'torn intent') {
            const open = fs.openSync;
            fs.openSync = (target, flags, ...args) => {
              const fd = open(target, flags, ...args);
              if (target === process.argv[2] && (flags & fs.constants.O_CREAT)) {
                process.kill(process.pid, 'SIGKILL');
              }
              return fd;
            };
          }
          db.raw.exec = sql => {
            if (sql !== 'COMMIT') return exec(sql);
            if (cut === 'after COMMIT') {
              exec(sql);
              assert.equal(db.checkpoint('TRUNCATE').busy, 0);
            }
            process.kill(process.pid, 'SIGKILL');
          };
          db.inTransaction(() => db.appendSyncAction('actor', 'interrupted', 'event'), { commitGeneration: true });
        `, cut, intent], { cwd: import.meta.dirname, env, encoding: 'utf8', timeout: 15_000 });
        if (cut === 'unlink failed') fs.chmodSync(dir, 0o700);
        assert.equal(child.signal, 'SIGKILL', child.stderr);
        const pending = highWater();
        assert.ok(fs.statSync(intent).isFile());
        if (cut === 'torn intent') assert.equal(fs.statSync(intent).size, 0);
        if (cut === 'before COMMIT' || cut === 'after COMMIT') {
          assert.equal(Number(fs.readFileSync(intent, 'utf8').split(':')[0]), pending);
        }
        const committed = cut === 'after COMMIT' ? 3 : 2;
        const before = new DatabaseSync(dbPath, { readOnly: true });
        let epoch: string;
        try {
          epoch = meta(before, 'db_epoch');
          assert.equal(latest(before), committed);
          assert.equal(Number(meta(before, 'db_commit_generation')), cut === 'before COMMIT' ? pending - 1 : pending);
        } finally { before.close(); }

        if (restore) {
          const inode = fs.statSync(dbPath).ino;
          fs.copyFileSync(`${dbPath}.snapshot`, dbPath);
          assert.equal(fs.statSync(dbPath).ino, inode);
        }
        const db = openKernelDb(dbPath, { env, walAutoCheckpoint: 0 });
        try {
          assert.equal(fs.existsSync(intent), false);
          assert.equal(highWater(), Number(meta(db.raw, 'db_commit_generation')));
          assert.equal(db.getLatestSyncSeq(), restore ? 1 : committed);
          if (restore) {
            assert.notEqual(meta(db.raw, 'db_epoch'), epoch);
            assert.ok(highWater() > pending, 'the new epoch must advance past the reservation');
            assert.equal(db.appendSyncAction('actor', 'replacement', 'event'), 2);
          } else {
            assert.equal(meta(db.raw, 'db_epoch'), epoch);
            assert.equal(db.appendSyncAction('actor', 'next', 'event'), committed + 1);
          }
        } finally { db.close(); }
      });
    }
  }

  test('late cleanup cannot invalidate another pending generation', (t) => {
    const { dbPath, env, intent, highWater } = intentFixture(t);
    const db = openKernelDb(dbPath, { env, busyTimeoutMs: 25 });
    const peer = new DatabaseSync(dbPath, { timeout: 25 });
    const exec = db.raw.exec.bind(db.raw);
    let nextIntent = '';
    try {
      const epoch = meta(db.raw, 'db_epoch');
      db.raw.exec = (sql) => {
        exec(sql);
        if (sql !== 'COMMIT' || nextIntent) return;
        // A second writer replaces the first intent, then dies before COMMIT.
        // Hold the lock so the first writer's finalization has to fall back.
        const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
          import { openKernelDb } from '../src/index.ts';
          const db = openKernelDb(process.env.LEAF_STATE_DB, { env: process.env });
          db.inTransaction(() => {}); // Publish the session marker before arming the cut.
          const exec = db.raw.exec.bind(db.raw);
          db.raw.exec = sql => {
            if (sql === 'COMMIT') process.kill(process.pid, 'SIGKILL');
            exec(sql);
          };
          db.inTransaction(() => db.appendSyncAction('actor', 'interrupted', 'event'), { commitGeneration: true });
        `], { cwd: import.meta.dirname, env, encoding: 'utf8', timeout: 15_000 });
        assert.equal(child.signal, 'SIGKILL', child.stderr);
        nextIntent = fs.readFileSync(intent, 'utf8');
        peer.exec('BEGIN IMMEDIATE');
      };
      assert.equal(db.inTransaction(() => db.appendSyncAction('actor', 'confirmed', 'event'), { commitGeneration: true }), 1);
      db.raw.exec = exec;
      peer.exec('ROLLBACK');
      const pending = highWater();
      assert.ok(nextIntent.startsWith(`${pending}:`));
      assert.equal(fs.readFileSync(intent, 'utf8'), nextIntent);
      db.inTransaction(() => {});
      assert.equal(highWater(), pending - 1);
      assert.equal(meta(db.raw, 'db_epoch'), epoch);
      assert.equal(latest(peer), 1);
    } finally {
      db.raw.exec = exec;
      peer.close();
      db.close();
    }
  });

  test('failed BEGIN leaves a caller-owned transaction intact', (t) => {
    const { dbPath, env } = intentFixture(t);
    const db = openKernelDb(dbPath, { env });
    try {
      db.raw.exec('BEGIN IMMEDIATE');
      assert.throws(() => db.inTransaction(() => assert.fail('unexpected body')), /within a transaction/);
      assert.equal(db.isInTransaction, false);
      assert.equal(db.raw.isTransaction, true);
      db.raw.exec('ROLLBACK');
    } finally { db.close(); }
  });

  test('a failed ROLLBACK cannot leave a locked connection accepting appends', (t) => {
    const { dbPath, env, intent } = intentFixture(t);
    const db = openKernelDb(dbPath, { env });
    const peer = new DatabaseSync(dbPath, { timeout: 25 });
    try {
      const exec = db.raw.exec.bind(db.raw);
      db.raw.exec = (sql) => {
        if (sql === 'ROLLBACK') throw new Error('injected rollback failure');
        exec(sql);
      };
      fs.mkdirSync(intent);
      assert.throws(() => db.inTransaction(() => 42), { code: 'NON_REGULAR' });
      assert.equal(db.raw.isOpen, false);
      peer.exec('BEGIN IMMEDIATE');
      peer.exec('ROLLBACK');
      assert.throws(() => db.appendSyncAction('actor', 'uncommitted', 'event'), /not open/);
      assert.equal(latest(peer), null);
    } finally {
      peer.close();
      db.close();
    }
  });

  for (const fault of ['EACCES', 'NON_REGULAR', 'SQLITE_FULL recovery'] as const) {
    test(`intent cleanup failure releases the writer and permits retry (${fault})`, (t) => {
      if (fault === 'EACCES' && cannotRestrictDir) {
        return t.skip('chmod 0500 requires a non-root POSIX process');
      }
      const { dir, dbPath, env, intent } = intentFixture(t);
      const db = openKernelDb(dbPath, { env, walAutoCheckpoint: 0 });
      const peer = new DatabaseSync(dbPath, { timeout: 25 });
      const exec = db.raw.exec.bind(db.raw);
      try {
        if (fault === 'EACCES') {
          db.raw.exec = (sql) => {
            exec(sql);
            if (sql === 'COMMIT') fs.chmodSync(dir, 0o500);
          };
        }
        assert.equal(db.inTransaction(() => db.appendSyncAction('actor', 'confirmed', 'event'), { commitGeneration: true }), 1);
        db.raw.exec = exec;
        assert.equal(latest(peer), 1);
        if (fault === 'SQLITE_FULL recovery') {
          assert.throws(() => db.inTransaction(() => {
            db.registerSqliteFullEscape(() => fs.mkdirSync(intent));
            throw Object.assign(new Error('database or disk is full'), { errcode: 13 });
          }), { code: 'NON_REGULAR' });
        } else {
          if (fault === 'NON_REGULAR') fs.mkdirSync(intent);
          else assert.ok(fs.statSync(intent).isFile());
          assert.throws(() => db.inTransaction(() => assert.fail('unexpected transaction body')), { code: fault });
        }
        assert.equal(db.raw.isTransaction, false);
        assert.equal(db.isInTransaction, false);
        peer.exec('BEGIN IMMEDIATE');
        peer.exec('ROLLBACK');
        assert.throws(() => db.appendSyncAction('actor', 'blocked', 'event'), {
          code: fault === 'EACCES' ? 'EACCES' : 'NON_REGULAR',
        });
        assert.equal(db.raw.isTransaction, false);
        if (fault === 'EACCES') fs.chmodSync(dir, 0o700);
        else fs.rmdirSync(intent);
        assert.equal(db.appendSyncAction('actor', 'direct', 'event'), 2);
        assert.equal(latest(peer), 2);
        assert.equal(db.inTransaction(() => db.appendSyncAction('actor', 'wrapped', 'event')), 3);
        assert.equal(latest(peer), 3);
        assert.equal(fs.existsSync(intent), false);
      } finally {
        db.raw.exec = exec;
        if (fault === 'EACCES') fs.chmodSync(dir, 0o700);
        peer.close();
        db.close();
      }
    });
  }

  test('ordinary writes execute a single COMMIT with persistent-fd high-water bump; db_epoch bumps persist with intent', (t) => {
    const { dbPath, env, intent, highWater } = intentFixture(t);
    const db = openKernelDb(dbPath, { env });
    try {
      assert.equal(
        Number((db.raw.prepare('PRAGMA wal_autocheckpoint').get() as { wal_autocheckpoint: number }).wal_autocheckpoint),
        0,
      );
      const genBefore = Number(meta(db.raw, 'db_commit_generation'));
      const hwBefore = highWater();

      const realExec = db.raw.exec.bind(db.raw);
      let commitCount = 0;
      (db.raw as unknown as { exec: typeof db.raw.exec }).exec = (sql: string, ...args: never[]) => {
        if (/^COMMIT$/i.test(sql)) commitCount += 1;
        return realExec(sql, ...args);
      };

      const realOpen = fs.openSync;
      let intentCreates = 0;
      fs.openSync = ((target: fs.PathLike, flags: fs.OpenMode, ...rest: unknown[]) => {
        if (String(target) === intent && typeof flags === 'number' && (flags & fs.constants.O_CREAT)) {
          intentCreates += 1;
        }
        return (realOpen as (...a: unknown[]) => number)(target, flags, ...rest);
      }) as typeof fs.openSync;

      try {
        for (let i = 0; i < 10; i += 1) {
          db.inTransaction(() => db.appendSyncAction('actor', 'root', 'event', { i }));
        }
      } finally {
        db.raw.exec = realExec;
        fs.openSync = realOpen;
      }

      assert.equal(commitCount, 10, 'each ordinary write transaction must execute exactly one COMMIT');
      assert.equal(intentCreates, 0, 'ordinary writes must not create or unlink epoch-generation-intent files');
      assert.equal(fs.existsSync(intent), false);
      assert.equal(Number(meta(db.raw, 'db_commit_generation')), genBefore + 10);
      assert.equal(highWater(), hwBefore + 10);

      // Rotating db_epoch inside inTransaction automatically triggers intent-backed generation persistence.
      db.inTransaction(() => {
        db.raw.prepare("UPDATE kernel_meta SET val = ?, updated_at = ? WHERE key = 'db_epoch'").run('epoch-rotated-auto', Date.now());
      });
      assert.equal(Number(meta(db.raw, 'db_commit_generation')), genBefore + 11);
      assert.equal(highWater(), hwBefore + 11);
      assert.equal(fs.existsSync(intent), false);
    } finally {
      db.close();
    }
  });

  test('independent WalCheckpointer TRUNCATE after ordinary write + SIGKILL + same-inode snapshot overwrite rotates db_epoch', (t) => {
    const { dbPath, env, highWater } = intentFixture(t);
    const snapshot = `${dbPath}.wal-ckpt-snapshot`;
    const db = openKernelDb(dbPath, { env, walAutoCheckpoint: 0 });
    let epochBefore = '';
    try {
      // 1. First write + TRUNCATE -> save raw byte snapshot S
      db.inTransaction(() => db.appendSyncAction('actor', 'root', 'event', { phase: 'before-snapshot' }));
      assert.equal(db.checkpoint('TRUNCATE').busy, 0);
      epochBefore = meta(db.raw, 'db_epoch');
      const snapGen = Number(meta(db.raw, 'db_commit_generation'));
      const snapshotBytes = fs.readFileSync(dbPath);
      fs.writeFileSync(snapshot, snapshotBytes);

      // 2. Ordinary write appends a confirmed sync action (single COMMIT + persistent-fd high-water bump)
      db.inTransaction(() => db.appendSyncAction('actor', 'root', 'event', { phase: 'after-snapshot' }));
      assert.ok(highWater() > snapGen, 'ordinary write must advance external high-water mark beyond snapshot generation');

      // 3. Separate independent SQLite connection (like background WalCheckpointer) runs TRUNCATE directly
      const checkpointerConn = new DatabaseSync(dbPath, { timeout: 2000 });
      try {
        const res = checkpointerConn.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get() as { busy: number };
        assert.equal(Number(res.busy), 0);
      } finally {
        checkpointerConn.close();
      }
      // 4. Simulate SIGKILL: close raw fd without calling KernelDb.close() (so close-time advanceDbMarker never runs)
      db.raw.close();
    } catch (err) {
      try { db.raw.close(); } catch { /* ignore */ }
      throw err;
    }

    // 5. Same-inode overwrite back to old snapshot S
    const inodeBefore = fs.statSync(dbPath).ino;
    fs.writeFileSync(dbPath, fs.readFileSync(snapshot));
    assert.equal(fs.statSync(dbPath).ino, inodeBefore, 'restore must preserve inode');

    // 6. Reopen KernelDb: external high-water > S.generation MUST force db_epoch rotation!
    const reopened = openKernelDb(dbPath, { env, walAutoCheckpoint: 0 });
    try {
      assert.notEqual(meta(reopened.raw, 'db_epoch'), epochBefore, 'same-inode rollback after independent TRUNCATE + SIGKILL must rotate db_epoch');
      assert.equal(reopened.getLatestSyncSeq(), 1);
    } finally {
      reopened.close();
    }
  });

  test('nested commitGeneration bubbles to outer tx and failed COMMIT does not poison cachedDbEpoch', (t) => {
    const { dbPath, env, intent } = intentFixture(t);
    const db = openKernelDb(dbPath, { env });
    try {
      const realExec = db.raw.exec.bind(db.raw);
      let commitCount = 0;
      (db.raw as unknown as { exec: typeof db.raw.exec }).exec = (sql: string, ...args: never[]) => {
        if (/^COMMIT$/i.test(sql)) commitCount += 1;
        return realExec(sql, ...args);
      };

      const realOpen = fs.openSync;
      let intentCreates = 0;
      fs.openSync = ((target: fs.PathLike, flags: fs.OpenMode, ...rest: unknown[]) => {
        if (String(target) === intent && typeof flags === 'number' && (flags & fs.constants.O_CREAT)) {
          intentCreates += 1;
        }
        return (realOpen as (...a: unknown[]) => number)(target, flags, ...rest);
      }) as typeof fs.openSync;

      try {
        // (a) Nested { commitGeneration: true } must bubble up to outer transaction
        db.inTransaction(() => {
          db.inTransaction(() => {
            db.appendSyncAction('actor', 'root', 'event', { nested: true });
          }, { commitGeneration: true });
        });
        assert.equal(commitCount, 2, 'nested commitGeneration must trigger full intent+finalize 2-COMMIT path');
        assert.equal(intentCreates, 1, 'nested commitGeneration must create intent file');

        // (b) Failed COMMIT after modifying db_epoch must NOT poison cachedDbEpoch
        commitCount = 0;
        intentCreates = 0;
        assert.throws(() => {
          db.inTransaction(() => {
            db.raw.exec('PRAGMA defer_foreign_keys=ON');
            db.raw.prepare("UPDATE kernel_meta SET val = ?, updated_at = ? WHERE key = 'db_epoch'").run('epoch-uncommitted', Date.now());
            db.raw.exec("INSERT INTO turn_attempt_takes (actor_id, attempt_id, inbox_seq) VALUES ('r','a',999)");
          });
        }, /FOREIGN KEY/);

        // Subsequent real commit to the same target epoch must still detect epochChanged and trigger intent commit
        commitCount = 0;
        intentCreates = 0;
        db.inTransaction(() => {
          db.raw.prepare("UPDATE kernel_meta SET val = ?, updated_at = ? WHERE key = 'db_epoch'").run('epoch-uncommitted', Date.now());
        });
        assert.equal(commitCount, 2, 'cachedDbEpoch must not be poisoned by rolled-back COMMIT');
        assert.equal(intentCreates, 1);
      } finally {
        db.raw.exec = realExec;
        fs.openSync = realOpen;
      }
    } finally {
      db.close();
    }
  });
});
