// SQLite / DO-178B style fault-injection suite for @leaf/kernel base guarantees:
//   1. Kernel SQLite WAL/SHM crash recovery (missing -shm, torn uncommitted WAL tail frame,
//      corrupted -shm index rebuild, fail-closed corrupt main DB header, self-healing writeback lock DB)
//      with `PRAGMA integrity_check === 'ok'` & `PRAGMA foreign_key_check === []`.
//   2. Kernel stale `kernel.sock` concurrent `KernelServer.start()` competition & startup crash-state self-healing.
//   3. `resetWorkspaceHistory` / Secret Vault / `traces/*.jsonl` crash consistency matrix:
//      - Pre-staging fail-closed (`RESET_BUSY`)
//      - Initial `.journal` ENOSPC (zero leaked `.journal`, Bug #3 regression lock)
//      - Mid-staging ENOSPC / EACCES rollback restoration
//      - Pre-COMMIT hard crash + idempotent double restart reconciliation
//      - Post-COMMIT hard crash & mid-purge partial crash + idempotent double restart reconciliation
//      - Symlink escape & tampered-journal fail-closed boundaries
//      All asserting 100% byte-for-byte preservation of `<dataDir>/vault/feishu` channel credentials.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it, mock, type TestContext } from 'node:test';
import { probeUnixSocket, scrubLiveLeafEnv } from '../../platform/src/index.ts';
import {
  KernelClient,
  KernelServer,
  openKernelDb,
  reconcileHistoryDeleteStaging,
  type KernelDb,
} from '../src/index.ts';
import { tryLockHostWriteback } from '../src/store/db.ts';
import { reconcileWorkspaceStaging } from '../src/store/workspace-staging.ts';
import { createTempEnv, seedRootActor, startTestKernel } from './helpers.ts';

const skipPosix = process.platform === 'win32' && '[PLATFORM_ONLY] requires POSIX Unix sockets/symlinks';

function makeErrno(code: string, message: string): NodeJS.ErrnoException {
  const err = new Error(message) as NodeJS.ErrnoException;
  err.code = code;
  return err;
}

function assertIntegrityOk(db: KernelDb, label: string): void {
  const rows = db.raw.prepare('PRAGMA integrity_check').all() as Array<{ integrity_check: string }>;
  assert.deepEqual(rows.map((r) => r.integrity_check), ['ok'], `${label}: PRAGMA integrity_check failed`);
  const fkRows = db.raw.prepare('PRAGMA foreign_key_check').all();
  assert.deepEqual(fkRows, [], `${label}: PRAGMA foreign_key_check failed`);
}

function buildIsolatedEnv(dir: string, dbPath: string, tracesDir: string, sockPath: string): NodeJS.ProcessEnv {
  const clean = scrubLiveLeafEnv(process.env);
  delete clean.NODE_TEST_CONTEXT;
  return {
    ...clean,
    HOME: dir,
    LEAF_DATA_DIR: dir,
    LEAF_STATE_DB: dbPath,
    LEAF_TRACES_DIR: tracesDir,
    LEAF_KERNEL_SOCK: sockPath,
    LEAF_KERNEL_SOCKET: sockPath,
    LEAF_EXECD_SOCK: path.join(dir, 'execd.sock'),
  };
}

async function createStaleUnixSocketAt(targetPath: string): Promise<void> {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  const ephemeral = path.join(dir, `.seed-${process.pid}-${Math.random().toString(16).slice(2, 10)}.sock`);
  const srv = net.createServer();
  await new Promise<void>((resolve, reject) => {
    srv.once('error', reject);
    srv.listen(ephemeral, () => resolve());
  });
  try {
    fs.linkSync(ephemeral, targetPath);
  } finally {
    await new Promise<void>((resolve) => srv.close(() => resolve()));
    try { fs.unlinkSync(ephemeral); } catch { /* already unlinked */ }
  }
  assert.equal(await probeUnixSocket(targetPath, 300), 'refused');
}

function listResetStagingArtifacts(rootDir: string): string[] {
  return fs
    .readdirSync(rootDir, { recursive: true, encoding: 'utf8' })
    .filter((rel) => /^\.(delete-|restore-)/.test(path.basename(rel)));
}

interface SeededResetWorkspace {
  dir: string;
  dbPath: string;
  tracesDir: string;
  sockPath: string;
  workDir: string;
  vaultDir: string;
  feishuOwnerPath: string;
  feishuTokenPath: string;
  feishuOwnerBytes: Buffer;
  feishuTokenBytes: Buffer;
  traceRootPath: string;
  traceNestedPath: string;
  delivIssueFile: string;
  delivReportFile: string;
  env: NodeJS.ProcessEnv;
}

function seedResetWorkspace(t: TestContext, prefix: string): SeededResetWorkspace {
  const { dir, dbPath, tracesDir, sockPath } = createTempEnv(prefix);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const workDir = path.join(dir, 'work');
  const vaultDir = path.join(dir, 'vault');
  fs.mkdirSync(workDir, { recursive: true });
  fs.mkdirSync(tracesDir, { recursive: true });

  // Paired Feishu channel credentials — MUST survive every fault/reset 100% byte-for-byte
  const feishuAppDir = path.join(vaultDir, 'feishu', 'cli_fi_app');
  fs.mkdirSync(feishuAppDir, { recursive: true, mode: 0o700 });
  const feishuOwnerPath = path.join(feishuAppDir, 'owner.json');
  const feishuTokenPath = path.join(feishuAppDir, 'pairing.token');
  const feishuOwnerBytes = Buffer.from(JSON.stringify({ ownerOpenId: 'ou_fi_keep', chatId: 'oc_fi_keep', rev: 7 }), 'utf8');
  const feishuTokenBytes = Buffer.from('a0b1c2d3e4f5061728394a5b6c7d8e9f\n', 'utf8');
  fs.writeFileSync(feishuOwnerPath, feishuOwnerBytes, { mode: 0o600 });
  fs.writeFileSync(feishuTokenPath, feishuTokenBytes, { mode: 0o600 });

  const env = buildIsolatedEnv(dir, dbPath, tracesDir, sockPath);

  // Traces
  const traceRootPath = path.join(tracesDir, 'root-turn.jsonl');
  const traceNestedPath = path.join(tracesDir, 'sessions', 'worker-turn.jsonl');
  fs.mkdirSync(path.dirname(traceNestedPath), { recursive: true });
  fs.writeFileSync(traceRootPath, '{"turn":"t1","text":"root trace"}\n', 'utf8');
  fs.writeFileSync(traceNestedPath, '{"turn":"t2","text":"nested trace"}\n', 'utf8');

  // Deliverables
  const delivIssueFile = path.join(workDir, 'deliverables', 'I1', 'summary.html');
  const delivReportFile = path.join(workDir, 'deliverables', 'reports', 'audit.md');
  fs.mkdirSync(path.dirname(delivIssueFile), { recursive: true });
  fs.mkdirSync(path.dirname(delivReportFile), { recursive: true });
  fs.writeFileSync(delivIssueFile, '<h1>I1 summary</h1>\n', 'utf8');
  fs.writeFileSync(delivReportFile, '# Audit report\n', 'utf8');

  // Seed SQLite state
  const db = openKernelDb(dbPath);
  try {
    seedRootActor(db, 'agent1', workDir);
    db.raw
      .prepare("INSERT INTO actors(id,kind,name,parent_id,status,work_dir,spent_cents,updated_at) VALUES ('w1','worker','Worker1','agent1','idle',?,42,100)")
      .run(workDir);
    db.raw.exec(`
      INSERT INTO issues(id,num,title,body,status,created_at,updated_at) VALUES
        ('I1',1,'First issue','body 1','doing',100,100),
        ('I2',2,'Vault issue','body 2','todo',101,101);
      INSERT INTO messages_meta(id,actor_id,role,kind,summary,created_at,meta)
        VALUES ('m1','agent1','system','note','remember me',100,'{"systemPin":true,"scope":"global","topic":"t","content":"remember me"}');
      INSERT INTO inbox(target_actor_id,sender_id,kind,ref_id,created_at,deliver_at,payload)
        VALUES ('agent1','user','message','I1',100,100,'{"text":"hello"}');
    `);
    assertIntegrityOk(db, 'seed');
  } finally {
    db.close();
  }

  return {
    dir,
    dbPath,
    tracesDir,
    sockPath,
    workDir,
    vaultDir,
    feishuOwnerPath,
    feishuTokenPath,
    feishuOwnerBytes,
    feishuTokenBytes,
    traceRootPath,
    traceNestedPath,
    delivIssueFile,
    delivReportFile,
    env,
  };
}

function assertFeishuIntact(w: SeededResetWorkspace, label: string): void {
  assert.deepEqual(fs.readFileSync(w.feishuOwnerPath), w.feishuOwnerBytes, `${label}: vault/feishu owner.json altered`);
  assert.deepEqual(fs.readFileSync(w.feishuTokenPath), w.feishuTokenBytes, `${label}: vault/feishu pairing.token altered`);
}

describe('fault-injection (@leaf/kernel): SQLite WAL/SHM recovery, stale socket race, and resetWorkspaceHistory crash consistency', () => {
  it('recovers from uncheckpointed WAL with missing -shm, torn uncommitted WAL tail frame, corrupted -shm, and corrupt writeback lock DB, while failing closed on corrupt main DB header', (t) => {
    const { dir, dbPath } = createTempEnv('leaf-fi-wal-');
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

    // 1. Initialize schema + commit durable data in WAL mode with autocheckpoint disabled so frames stay in `-wal`
    {
      const db = openKernelDb(dbPath, { walAutoCheckpoint: 0 });
      try {
        seedRootActor(db, 'agent1', dir);
        db.inTransaction(() => {
          db.raw.exec(`
            INSERT INTO issues(id,num,title,body,status,created_at,updated_at) VALUES ('I10',10,'WAL durable','survives crash','doing',100,100);
            INSERT INTO messages_meta(id,actor_id,role,kind,summary,created_at,meta) VALUES ('note-wal','agent1','system','note','committed frame',100,'{"systemPin":true,"scope":"global","topic":"durability","content":"committed frame"}');
          `);
        });
      } finally {
        db.close();
      }
    }

    // Re-open with a raw connection that leaves `-wal` populated without clean checkpoint on abrupt exit (simulate via second reader pin)
    const walPath = `${dbPath}-wal`;
    const shmPath = `${dbPath}-shm`;
    {
      const reader = new DatabaseSync(dbPath);
      const writer = new DatabaseSync(dbPath);
      try {
        writer.exec('PRAGMA wal_autocheckpoint = 0;');
        // Pin WAL read snapshot so writer.close() cannot truncate `-wal`
        reader.exec('BEGIN; SELECT count(*) FROM issues;');
        writer.exec(`INSERT INTO issues(id,num,title,body,status,created_at,updated_at) VALUES ('I11',11,'Uncheckpointed WAL row','in wal only','todo',101,101);`);
      } finally {
        writer.close();
        // Copy `-wal` before reader closes (closing last connection auto-checkpoints cleanly)
        const walSnapshot = fs.readFileSync(walPath);
        assert.ok(walSnapshot.length > 32, 'expected non-empty WAL frames before simulated crash');
        const dbSnapshot = fs.readFileSync(dbPath);
        reader.close();
        // Restore crashed state: pre-checkpoint main DB + uncheckpointed WAL, NO `-shm` (power loss)
        fs.writeFileSync(dbPath, dbSnapshot);
        fs.writeFileSync(walPath, walSnapshot);
        try { fs.unlinkSync(shmPath); } catch { /* absent */ }
      }
    }

    // 2. Append torn/half-written uncommitted frame (137 garbage bytes) to tail of `-wal` + missing `-shm`
    const validWal = fs.readFileSync(walPath);
    fs.writeFileSync(walPath, Buffer.concat([validWal, Buffer.alloc(137, 0x5a)]));
    assert.equal(fs.existsSync(shmPath), false);

    {
      const recovered = openKernelDb(dbPath);
      try {
        assertIntegrityOk(recovered, 'torn WAL tail + missing -shm');
        const ids = (recovered.raw.prepare('SELECT id FROM issues ORDER BY num ASC').all() as Array<{ id: string }>).map((r) => r.id);
        assert.deepEqual(ids, ['I10', 'I11']);
        assert.equal(
          (
            recovered.raw
              .prepare("SELECT json_extract(meta, '$.content') AS content FROM messages_meta WHERE id='note-wal'")
              .get() as { content: string }
          ).content,
          'committed frame',
        );

        // Subsequent writes & TRUNCATE checkpoint succeed after WAL recovery
        recovered.inTransaction(() => {
          recovered.raw.exec(`INSERT INTO issues(id,num,title,body,status,created_at,updated_at) VALUES ('I12',12,'Post recovery write','ok','todo',102,102);`);
        });
        const cp = recovered.checkpoint('TRUNCATE');
        assert.equal(cp.busy, 0);
        assertIntegrityOk(recovered, 'post-recovery write + TRUNCATE');
      } finally {
        recovered.close();
      }
    }

    // 3. Corrupted `-shm` file with valid `-wal`: rebuilds WAL index cleanly
    {
      const reader = new DatabaseSync(dbPath);
      const writer = new DatabaseSync(dbPath);
      try {
        writer.exec('PRAGMA wal_autocheckpoint = 0;');
        reader.exec('BEGIN; SELECT count(*) FROM issues;');
        writer.exec(`INSERT INTO issues(id,num,title,body,status,created_at,updated_at) VALUES ('I13',13,'SHM corrupt recovery','ok','todo',103,103);`);
      } finally {
        writer.close();
        const walSnap = fs.readFileSync(walPath);
        const dbSnap = fs.readFileSync(dbPath);
        reader.close();
        fs.writeFileSync(dbPath, dbSnap);
        fs.writeFileSync(walPath, walSnap);
        fs.writeFileSync(shmPath, Buffer.alloc(32_768, 0xff));
      }
    }
    {
      const recovered = openKernelDb(dbPath);
      try {
        assertIntegrityOk(recovered, 'corrupted -shm rebuild');
        assert.equal(
          (recovered.raw.prepare("SELECT title FROM issues WHERE id='I13'").get() as { title: string }).title,
          'SHM corrupt recovery',
        );

        // 4. Corrupted sidecar writeback coordinator DB self-heals without touching state.db
        const writebackLockPath = `${dbPath}-writeback.lock`;
        fs.writeFileSync(writebackLockPath, 'CORRUPT_WRITEBACK_LOCK_HEADER_NOT_SQLITE');
        const release = tryLockHostWriteback(recovered.raw, 'agent1', dir, 'I13', 'publish');
        assert.ok(release, 'tryLockHostWriteback should self-heal corrupt sidecar DB');
        release();
        assertIntegrityOk(recovered, 'post writeback lock self-heal');
      } finally {
        recovered.close();
      }
    }

    // 5. Corrupted main DB header MUST fail closed (never silently overwrite or open empty DB)
    const corruptDbPath = path.join(dir, 'corrupt-state.db');
    fs.writeFileSync(corruptDbPath, Buffer.from('NOT_A_VALID_SQLITE_3_HEADER_BYTES_0123456789'.repeat(8), 'utf8'));
    assert.throws(
      () => openKernelDb(corruptDbPath),
      (err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        const code = (err as { errcode?: number })?.errcode;
        return code === 26 || code === 11 || /not a database|malformed|corrupt/i.test(msg);
      },
    );
  });

  it('serializes concurrent KernelServer.start() on stale kernel.sock and heals crashed running actors/attempts/leases on restart', { skip: skipPosix }, async (t) => {
    const { dir, dbPath, tracesDir, sockPath } = createTempEnv('leaf-fi-kernel-boot-');
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const env = buildIsolatedEnv(dir, dbPath, tracesDir, sockPath);

    // Seed crashed runtime state: running worker actor, running turn_attempt, active local worktree lease
    {
      const db = openKernelDb(dbPath);
      try {
        seedRootActor(db, 'agent1', dir);
        db.raw
          .prepare("INSERT INTO actors(id,kind,name,parent_id,status,work_dir,updated_at) VALUES ('w-crash','worker','CrashWorker','agent1','running',?,100)")
          .run(dir);
        db.raw.exec(`
          INSERT INTO turn_attempts(attempt_id,actor_id,turn_id,lease_epoch,status,started_at,updated_at)
            VALUES ('att-crash','w-crash','turn-crash',1,'running',100,100);
          INSERT INTO worktree_leases(lease_id,node_id,actor_id,turn_id,worktree_path,branch,lease_epoch,status,acquired_at,heartbeat_at,expires_at)
            VALUES ('lease-crash','local','w-crash','att-crash','/tmp/fake-wt','leaf/w-crash',1,'active',100,100,9999999999999);
        `);
      } finally {
        db.close();
      }
    }

    // Run 3 rounds of 3 concurrent KernelServer.start() contenders against a stale kernel.sock
    for (let round = 0; round < 3; round += 1) {
      await createStaleUnixSocketAt(sockPath);

      const instances = Array.from({ length: 3 }, () => {
        const db = openKernelDb(dbPath);
        const server = new KernelServer(db, {
          socketPath: sockPath,
          tracesDir,
          env,
          groupCommitMs: 1,
          idleSweepIntervalMs: 0,
          walCheckpointIntervalMs: 0,
          casGcIntervalMs: 0,
          disableTimers: true,
          logStream: { write: () => {} },
          errorLogStream: { write: () => {} },
        });
        return { db, server };
      });

      const results = await Promise.all(
        instances.map((inst, idx) =>
          inst.server
            .start()
            .then(() => ({ ok: true as const, idx, inst }))
            .catch((err: unknown) => ({ ok: false as const, idx, inst, err })),
        ),
      );

      const winners = results.filter((r): r is { ok: true; idx: number; inst: (typeof instances)[number] } => r.ok);
      const losers = results.filter((r): r is { ok: false; idx: number; inst: (typeof instances)[number]; err: unknown } => !r.ok);

      try {
        assert.equal(winners.length, 1, `round ${round}: expected exactly 1 KernelServer winner on stale socket`);
        assert.equal(losers.length, 2, `round ${round}: expected 2 EADDRINUSE losers`);
        for (const l of losers) {
          assert.equal((l.err as NodeJS.ErrnoException)?.code, 'EADDRINUSE');
        }

        const winner = winners[0]!.inst;
        // Verify winner serves live RPCs and crashed state was healed on round 0
        const client = new KernelClient(sockPath);
        await client.connect();
        try {
          const created = await client.request<{ id: string }>({
            op: 'issue.create',
            issue: { id: `I${100 + round}`, num: 100 + round, title: `Boot round ${round}` },
          });
          assert.equal(created.id, `I${100 + round}`);
        } finally {
          await client.close();
        }

        const runningAttempts = (
          winner.db.raw.prepare("SELECT count(*) AS n FROM turn_attempts WHERE status = 'running'").get() as { n: number }
        ).n;
        assert.equal(runningAttempts, 0, 'startup recovery must sweep all orphaned running turn_attempts');
        const activeLocalLeases = (
          winner.db.raw.prepare("SELECT count(*) AS n FROM worktree_leases WHERE node_id = 'local' AND status = 'active'").get() as { n: number }
        ).n;
        assert.equal(activeLocalLeases, 0, 'startup recovery must release stale local worktree leases');
        assertIntegrityOk(winner.db, `concurrent kernel boot round ${round}`);
      } finally {
        for (const r of results) {
          await r.inst.server.close().catch(() => {});
          try { r.inst.db.close(); } catch { /* already closed */ }
        }
      }
    }
  });

  it('resetWorkspaceHistory enforces fail-closed pre-staging RESET_BUSY, zero-leak initial journal ENOSPC, and complete mid-staging ENOSPC/EACCES rollback while preserving vault/feishu byte-for-byte', async (t) => {
    const w = seedResetWorkspace(t, 'leaf-fi-reset-stage-');

    const kernel = await startTestKernel({
      dir: w.dir,
      serverOptions: {
        socketPath: w.sockPath,
        tracesDir: w.tracesDir,
        env: w.env,
        disableTimers: true,
        logStream: { write: () => {} },
        errorLogStream: { write: () => {} },
      },
    });
    t.after(kernel.cleanup);

    const assertAllSeededIntact = (label: string) => {
      assertFeishuIntact(w, label);
      assert.equal(fs.readFileSync(w.traceRootPath, 'utf8'), '{"turn":"t1","text":"root trace"}\n');
      assert.equal(fs.readFileSync(w.traceNestedPath, 'utf8'), '{"turn":"t2","text":"nested trace"}\n');
      assert.equal(fs.readFileSync(w.delivIssueFile, 'utf8'), '<h1>I1 summary</h1>\n');
      assert.equal(fs.readFileSync(w.delivReportFile, 'utf8'), '# Audit report\n');
      assert.equal((kernel.db.raw.prepare('SELECT count(*) AS n FROM issues').get() as { n: number }).n, 2);
      assert.deepEqual(listResetStagingArtifacts(w.dir), [], `${label}: leaked staging/journal artifacts`);
      assertIntegrityOk(kernel.db, label);
    };

    // 1. Pre-staging fault: active running actor -> RESET_BUSY fail-closed
    kernel.db.raw.prepare("UPDATE actors SET status = 'running' WHERE id = 'w1'").run();
    await assert.rejects(
      () => kernel.client.request({ op: 'history.reset', target: { workspace: w.dbPath, confirm: true } }),
      /RESET_BUSY/,
    );
    kernel.db.raw.prepare("UPDATE actors SET status = 'idle' WHERE id = 'w1'").run();
    assertAllSeededIntact('pre-staging RESET_BUSY');

    // 2. Initial journal ENOSPC (after creating 0-byte `wx` file) -> rolls back with ZERO leaked `.journal` files
    {
      const origWriteFileSync = fs.writeFileSync;
      let hitJournal = false;
      const stub = mock.method(fs, 'writeFileSync', (...args: Parameters<typeof fs.writeFileSync>) => {
        const targetPath = String(args[0]);
        if (targetPath.includes('.delete-reset-') && targetPath.endsWith('.journal')) {
          hitJournal = true;
          // Simulate OS creating the 0-byte O_CREAT|O_EXCL file and then failing on write() with ENOSPC
          const fd = fs.openSync(targetPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
          fs.closeSync(fd);
          throw makeErrno('ENOSPC', 'No space left on device creating reset journal');
        }
        return origWriteFileSync(...args);
      });
      try {
        await assert.rejects(
          () => kernel.client.request({ op: 'history.reset', target: { workspace: w.dbPath, confirm: true } }),
          /No space left on device/i,
        );
      } finally {
        stub.mock.restore();
      }
      assert.equal(hitJournal, true);
      assertAllSeededIntact('initial journal ENOSPC');
    }

    // 3. Mid-staging ENOSPC and EACCES after deliverables have already moved
    for (const errno of ['ENOSPC', 'EACCES'] as const) {
      const origRenameSync = fs.renameSync;
      const canonicalTraceRootPath = fs.realpathSync(w.traceRootPath);
      let stagedBeforeFault = 0;
      let faultHits = 0;
      const stub = mock.method(fs, 'renameSync', (oldPath: fs.PathLike, newPath: fs.PathLike) => {
        const src = String(oldPath);
        const dst = String(newPath);
        if (dst.includes('.delete-reset-')) {
          if (src === canonicalTraceRootPath) {
            faultHits += 1;
            throw makeErrno(errno, `Simulated ${errno} mid-staging`);
          }
          stagedBeforeFault += 1;
        }
        return origRenameSync(oldPath, newPath);
      });
      try {
        await assert.rejects(
          () => kernel.client.request({ op: 'history.reset', target: { workspace: w.dbPath, confirm: true } }),
          new RegExp(`Simulated ${errno} mid-staging`),
        );
      } finally {
        stub.mock.restore();
      }
      assert.ok(stagedBeforeFault >= 2, `expected deliverables staged before ${errno}, got ${stagedBeforeFault}`);
      assert.ok(faultHits >= 1, `expected ${errno} to trigger mid-staging`);
      assertAllSeededIntact(`mid-staging ${errno}`);
    }
  });

  for (const crashPhase of ['before_commit', 'after_commit', 'mid_purge'] as const) {
    it(`resetWorkspaceHistory hard crash (${crashPhase}) reconciles cleanly on restart, is strictly idempotent on 2nd restart, and preserves vault/feishu byte-for-byte`, async (t) => {
      const w = seedResetWorkspace(t, `leaf-fi-reset-${crashPhase}-`);

      // Spawn an isolated child that performs resetWorkspaceHistory and abruptly exits (process.exit(71))
      // at the exact crash boundary with zero JS rollback/cleanup hooks.
      const crashRes = spawnSync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `
import fs from 'node:fs';
import path from 'node:path';
import { openKernelDb } from '../src/index.ts';
import { resetWorkspaceHistory } from '../src/protocol/handlers/history.ts';

const db = openKernelDb(process.env.LEAF_STATE_DB);
const phase = ${JSON.stringify(crashPhase)};
const target = { workspace: process.env.LEAF_STATE_DB, confirm: true, tracesDir: process.env.LEAF_TRACES_DIR };
const outcome = db.inTransaction(() => {
  const res = resetWorkspaceHistory(
    db,
    target,
    { onCommit() {}, onRollback() {} },
    { tracesDir: process.env.LEAF_TRACES_DIR },
  );
  if (phase === 'before_commit') process.exit(71);
  return res;
});
if (phase === 'after_commit') process.exit(71);
// mid_purge: delete only deliverables staging dir while leaving vault/traces staging + kernel_meta + journal
const delivRoot = path.join(process.env.LEAF_DATA_DIR, 'work', 'deliverables');
for (const entry of fs.readdirSync(delivRoot)) {
  if (entry.startsWith('.delete-reset-')) {
    fs.rmSync(path.join(delivRoot, entry), { recursive: true, force: true });
  }
}
process.exit(71);
`,
        ],
        {
          cwd: import.meta.dirname,
          encoding: 'utf8',
          timeout: 15_000,
          env: w.env,
        },
      );
      assert.equal(crashRes.status, 71, crashRes.stderr || crashRes.error?.message);

      // Immediately after crash (before restart): Feishu channel creds are already 100% intact,
      // and staging journal + staging dirs exist on disk.
      assertFeishuIntact(w, `${crashPhase} pre-restart`);
      assert.ok(listResetStagingArtifacts(w.dir).length > 0, `${crashPhase}: expected staging artifacts before restart`);

      // Restart #1: KernelServer.start() automatically runs reconcileHistoryDeleteStaging()
      {
        const kernel1 = await startTestKernel({
          dir: w.dir,
          serverOptions: {
            socketPath: w.sockPath,
            tracesDir: w.tracesDir,
            env: w.env,
            disableTimers: true,
            logStream: { write: () => {} },
            errorLogStream: { write: () => {} },
          },
        });
        try {
          assert.equal(kernel1.server.getMetrics().backgroundErrorCounts.history_delete_staging_reconcile ?? 0, 0);
          assertIntegrityOk(kernel1.db, `${crashPhase} restart #1`);
          assertFeishuIntact(w, `${crashPhase} restart #1`);
          assert.deepEqual(listResetStagingArtifacts(w.dir), [], `${crashPhase}: zero staging artifacts after restart #1`);

          const committed = crashPhase !== 'before_commit';
          const issueCount = (kernel1.db.raw.prepare('SELECT count(*) AS n FROM issues').get() as { n: number }).n;
          assert.equal(issueCount, committed ? 0 : 2);
          assert.equal(fs.existsSync(w.traceRootPath), !committed);
          assert.equal(fs.existsSync(w.traceNestedPath), !committed);
          assert.equal(fs.existsSync(w.delivIssueFile), !committed);
          assert.equal(fs.existsSync(w.delivReportFile), !committed);
          // kernel_meta marker must be completely cleared on committed crashes
          const leftoverMarkers = kernel1.db.raw
            .prepare("SELECT key FROM kernel_meta WHERE key GLOB '.delete-reset-*'")
            .all();
          assert.deepEqual(leftoverMarkers, []);
        } finally {
          await kernel1.cleanup();
        }
      }

      // Restart #2: Re-running reconciliation & full KernelServer restart must be strictly idempotent (zero errors, zero mutations)
      {
        const kernel2 = await startTestKernel({
          dir: w.dir,
          serverOptions: {
            socketPath: w.sockPath,
            tracesDir: w.tracesDir,
            env: w.env,
            disableTimers: true,
            logStream: { write: () => {} },
            errorLogStream: { write: () => {} },
          },
        });
        try {
          const rec2 = reconcileHistoryDeleteStaging(kernel2.db);
          assert.deepEqual(rec2, {
            restoredDeliverablesDirs: 0,
            purgedDeliverablesStagingDirs: 0,
            skippedConflicts: 0,
            errors: [],
          });
          assert.deepEqual(reconcileWorkspaceStaging(kernel2.db, 'delete-reset'), []);
          assertIntegrityOk(kernel2.db, `${crashPhase} restart #2`);
          assertFeishuIntact(w, `${crashPhase} restart #2`);
          assert.deepEqual(listResetStagingArtifacts(w.dir), []);
        } finally {
          await kernel2.cleanup();
        }
      }
    });
  }

  it('blocks symlink escape paths and tampered reset journals fail-closed without touching outside victim files', { skip: skipPosix }, async (t) => {
    const w = seedResetWorkspace(t, 'leaf-fi-reset-symlink-');
    const outsideDir = fs.mkdtempSync(path.join(path.dirname(w.dir), 'leaf-fi-outside-'));
    t.after(() => fs.rmSync(outsideDir, { recursive: true, force: true }));

    // Plant outside victim files that MUST NEVER be deleted, zeroed, or modified
    const victimSecretDir = path.join(outsideDir, 'victim-vault');
    const victimSecretFile = path.join(victimSecretDir, 'secret.json');
    const victimTraceFile = path.join(outsideDir, 'victim.jsonl');
    const victimTraceDir = path.join(outsideDir, 'victim-traces-sub');
    const victimTraceNested = path.join(victimTraceDir, 'keep.jsonl');
    const victimReportFile = path.join(outsideDir, 'victim-report.md');
    const victimDeliverableDir = path.join(outsideDir, 'victim-deliv');
    const victimDeliverableFile = path.join(victimDeliverableDir, 'keep.html');

    for (const d of [victimSecretDir, victimTraceDir, victimDeliverableDir]) fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(victimSecretFile, 'OUTSIDE_VAULT_UNTOUCHED', 'utf8');
    fs.writeFileSync(victimTraceFile, '{"outside":true}\n', 'utf8');
    fs.writeFileSync(victimTraceNested, '{"outside":"nested"}\n', 'utf8');
    fs.writeFileSync(victimReportFile, '# outside report\n', 'utf8');
    fs.writeFileSync(victimDeliverableFile, '<p>outside deliv</p>\n', 'utf8');

    // Inject symlinks across traces and deliverables
    fs.symlinkSync(victimTraceFile, path.join(w.tracesDir, 'escape.jsonl'));
    fs.symlinkSync(victimTraceDir, path.join(w.tracesDir, 'escape-sub'));
    fs.symlinkSync(victimReportFile, path.join(w.workDir, 'deliverables', 'reports', 'escape.md'));
    fs.symlinkSync(victimDeliverableDir, path.join(w.workDir, 'deliverables', 'I99'));

    // Also inject a tampered journal pointing through a symlink & a `..` traversal journal
    const symEscapeParent = path.join(w.dir, 'sym-parent');
    fs.symlinkSync(outsideDir, symEscapeParent);
    const badUuid1 = '11111111-1111-4111-8111-111111111111';
    const badUuid2 = '22222222-2222-4222-8222-222222222222';
    const badJournal1 = path.join(w.dir, `.delete-reset-${badUuid1}.journal`);
    const badJournal2 = path.join(w.dir, `.delete-reset-${badUuid2}.journal`);
    fs.writeFileSync(
      badJournal1,
      `${JSON.stringify(path.basename(w.dbPath))}\n${JSON.stringify({ parent: `${w.dir}/../${path.basename(outsideDir)}`, created: 0 })}\n`,
      { mode: 0o600 },
    );
    // Symlinked staging directory inside outsideDir referenced via symEscapeParent
    const fakeStageInOutside = path.join(outsideDir, `.delete-reset-${badUuid2}`);
    fs.mkdirSync(fakeStageInOutside, { recursive: true });
    fs.writeFileSync(path.join(fakeStageInOutside, 'victim-keep.txt'), 'DO_NOT_DELETE', 'utf8');
    fs.writeFileSync(
      badJournal2,
      `${JSON.stringify(path.basename(w.dbPath))}\n${JSON.stringify({ parent: symEscapeParent, created: 0 })}\n`,
      { mode: 0o600 },
    );
    // Digest-mismatch committed journal must fail closed too
    const badUuid3 = '33333333-3333-4333-8333-333333333333';
    const badJournal3 = path.join(w.dir, `.delete-reset-${badUuid3}.journal`);
    fs.writeFileSync(
      badJournal3,
      `${JSON.stringify(path.basename(w.dbPath))}\n${JSON.stringify({ parent: outsideDir, created: 0 })}\n`,
      { mode: 0o600 },
    );

    {
      const db = openKernelDb(w.dbPath);
      try {
        db.raw
          .prepare('INSERT INTO kernel_meta(key,val,updated_at) VALUES (?,?,?)')
          .run(`.delete-reset-${badUuid3}`, '0'.repeat(64), Date.now());
        const errs = reconcileWorkspaceStaging(db, 'delete-reset');
        assert.equal(errs.length, 3, `expected all 3 malicious journals to fail closed, got: ${JSON.stringify(errs)}`);
        assert.ok(errs.some((e) => /Invalid workspace staging path/.test(e)));
        assert.ok(errs.some((e) => /Workspace staging directory changed/.test(e)));
        assert.ok(errs.some((e) => /Workspace staging journal changed/.test(e)));
      } finally {
        db.close();
      }
    }

    // Clean up synthetic malicious journals before running real history.reset
    for (const f of [badJournal1, badJournal2, badJournal3]) fs.unlinkSync(f);
    fs.unlinkSync(symEscapeParent);

    const kernel = await startTestKernel({
      dir: w.dir,
      serverOptions: {
        socketPath: w.sockPath,
        tracesDir: w.tracesDir,
        env: w.env,
        disableTimers: true,
        logStream: { write: () => {} },
        errorLogStream: { write: () => {} },
      },
    });
    t.after(kernel.cleanup);

    await kernel.client.request({ op: 'history.reset', target: { workspace: w.dbPath, confirm: true } });

    // Every single outside victim file MUST remain 100% byte-for-byte untouched!
    assert.equal(fs.readFileSync(victimSecretFile, 'utf8'), 'OUTSIDE_VAULT_UNTOUCHED');
    assert.equal(fs.readFileSync(victimTraceFile, 'utf8'), '{"outside":true}\n');
    assert.equal(fs.readFileSync(victimTraceNested, 'utf8'), '{"outside":"nested"}\n');
    assert.equal(fs.readFileSync(victimReportFile, 'utf8'), '# outside report\n');
    assert.equal(fs.readFileSync(victimDeliverableFile, 'utf8'), '<p>outside deliv</p>\n');
    assert.equal(fs.readFileSync(path.join(fakeStageInOutside, 'victim-keep.txt'), 'utf8'), 'DO_NOT_DELETE');

    // Inside workspace: feishu preserved, real traces purged, integrity ok
    assertFeishuIntact(w, 'post symlink attack reset');
    assert.equal(fs.existsSync(w.traceRootPath), false);
    assert.equal(fs.existsSync(w.traceNestedPath), false);
    assertIntegrityOk(kernel.db, 'post symlink attack reset');
  });
});
