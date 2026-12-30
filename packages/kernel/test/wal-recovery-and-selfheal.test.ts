import { searchHits } from './search-hits.ts';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { describe, it } from 'node:test';
import {
  GroupCommitQueue,
  openKernelDb,
  openReadOnlyDb,
  stageWorkspaceBackup,
} from '../src/index.ts';
import { deleteHistory, resetWorkspaceHistory } from '../src/protocol/handlers/history.ts';
import {
  acquireKernelWriterLock,
  tryLockHostWriteback,
} from '../src/store/db.ts';
import {
  preExtractDeliverableBodyFromDisk,
  tryHealCorruptDerivedFts,
} from '../src/store/search-index-writer.ts';
import {
  DEFAULT_WAL_TRUNCATE_BUSY_TIMEOUT_MS,
  WalCheckpointer,
} from '../src/store/wal-checkpointer.ts';
import { restoreWorkspaceInTx } from '../src/store/workspace-restore.ts';
import {
  beginWorkspaceStaging,
  reconcileWorkspaceStaging,
} from '../src/store/workspace-staging.ts';
import { makeTmpDir, pollUntil, seedRootActor, startTestKernel } from './helpers.ts';

function payloadBytes(data: string | Buffer) {
  const buf = Buffer.from(data);
  return {
    size: buf.length,
    base64: buf.toString('base64'),
    sha256: createHash('sha256').update(buf).digest('hex'),
  };
}

describe('Kernel regressions (F-01..F-06 backup/WAL/power-loss recovery & corruption self-healing)', () => {
  it('F-01: forces content_mtime=0 on non-relative imported deliverables and blocks out-of-workspace & symlinked paths across startup backfill and search', async () => {
    const dir = makeTmpDir('leaf-i5211-f01-kernel-');
    const outsideDir = makeTmpDir('leaf-i5211-f01-outside-');
    try {
      const dbPath = path.join(dir, 'state.db');
      const workDir = path.join(dir, 'work');
      fs.mkdirSync(path.join(workDir, 'deliverables', 'I1'), { recursive: true });

      const outsideMd = path.join(outsideDir, 'host-secret.md');
      fs.writeFileSync(outsideMd, '# Secret\n\nHOST_OUTSIDE_SECRET_TOKEN_5211\n', 'utf8');

      // Also place an in-workspace symlink escaping to outsideMd
      const inWorkEscapeLink = path.join(workDir, 'deliverables', 'I1', 'symlink-escape.md');
      fs.symlinkSync(outsideMd, inWorkEscapeLink);

      const db1 = openKernelDb(dbPath);
      seedRootActor(db1, 'root', workDir);

      const backupJson = JSON.stringify({
        version: 3,
        exportedAt: new Date().toISOString(),
        attachmentsComplete: true,
        issues: [
          {
            id: 'I1',
            num: 1,
            title: 'Imported workspace with historical deliverables',
            body: '![[deliverables/I1/packaged.md]]',
            status: 'doing',
            priority: 1,
            created_by: 'root',
            created_at: 100,
            updated_at: 100,
            owner_exposed_at: 100,
          },
        ],
        closeEvents: [],
        dependencies: [],
        inbox: [],
        messages: [],
        memories: [],
        deliverables: [
          {
            source_kind: 'issue',
            source_id: 'I1',
            file_n: 1,
            file_path: outsideMd,
            file_name: 'host-secret.md',
            file_format: 'md',
            file_role: 'link',
            message_id: 'body:I1',
            from_actor: 'root',
            at: 100,
            from_feed: 0,
            title: 'Historical absolute path',
            human_exposed_at: 100,
            removed_from_source: 0,
            content_mtime: null,
            content_excerpt: null,
          },
          {
            source_kind: 'issue',
            source_id: 'I1',
            file_n: 2,
            file_path: inWorkEscapeLink,
            file_name: 'symlink-escape.md',
            file_format: 'md',
            file_role: 'link',
            message_id: 'body:I1',
            from_actor: 'root',
            at: 100,
            from_feed: 0,
            title: 'In-workspace escaping symlink',
            human_exposed_at: 100,
            removed_from_source: 0,
            content_mtime: null,
            content_excerpt: null,
          },
          {
            source_kind: 'issue',
            source_id: 'I1',
            file_n: 3,
            file_path: 'deliverables/I1/unbundled.md',
            file_name: 'unbundled.md',
            file_format: 'md',
            file_role: 'link',
            message_id: 'body:I1',
            from_actor: 'root',
            at: 100,
            from_feed: 0,
            title: 'Unbundled relative deliverable',
            human_exposed_at: 100,
            removed_from_source: 0,
            content_mtime: null,
            content_excerpt: null,
          },
          {
            source_kind: 'issue',
            source_id: 'I1',
            file_n: 4,
            file_path: 'deliverables/I1/packaged.md',
            file_name: 'packaged.md',
            file_format: 'md',
            file_role: 'embed',
            message_id: 'body:I1',
            from_actor: 'root',
            at: 100,
            from_feed: 0,
            title: 'Packaged relative deliverable',
            human_exposed_at: 100,
            removed_from_source: 0,
            content_mtime: null,
            content_excerpt: null,
          },
        ],
        reportFiles: [
          {
            path: 'deliverables/I1/packaged.md',
            ...payloadBytes('# Packaged\n\nPACKAGED_AUTHORIZED_BODY_5211\n'),
          },
        ],
        attachments: [],
      });

      await stageWorkspaceBackup(dbPath, [Buffer.from(backupJson)], async (target) => {
        let undo: (() => void) | undefined;
        try {
          const outcome = db1.inTransaction(() =>
            restoreWorkspaceInTx(db1, target, (fn) => {
              undo = fn;
            }),
          );
          outcome.publish?.();
          return outcome;
        } catch (err) {
          undo?.();
          throw err;
        }
      });

      // 1. Verify non-relative and unbundled rows were latched to content_mtime = 0
      const rowsAfterImport = db1.raw
        .prepare('SELECT file_n, file_path, content_mtime, content_excerpt FROM deliverables ORDER BY file_n ASC')
        .all() as Array<{ file_n: number; file_path: string; content_mtime: number | null; content_excerpt: string | null }>;
      assert.equal(rowsAfterImport[0]!.content_mtime, 0, 'absolute file_path must force content_mtime = 0');
      assert.equal(rowsAfterImport[0]!.content_excerpt, null);
      assert.equal(rowsAfterImport[1]!.content_mtime, 0, 'absolute symlink file_path must force content_mtime = 0');
      assert.equal(rowsAfterImport[1]!.content_excerpt, null);
      assert.equal(rowsAfterImport[2]!.content_mtime, 0, 'unbundled relative file_path must force content_mtime = 0');
      assert.ok((rowsAfterImport[3]!.content_mtime ?? 0) > 0, 'packaged relative report must be indexed');
      db1.close();

      // 2. Reopen DB (triggering startup backfillDeliverablesIfNeeded & heal) and verify ZERO leakage of outsideMd!
      // Clear schema_fingerprint once to force full startup backfill path to execute on reopen
      const rawClear = new DatabaseSync(dbPath);
      rawClear.exec("DELETE FROM kernel_meta WHERE key = 'schema_fingerprint'");
      rawClear.close();

      const db2 = openKernelDb(dbPath);
      try {
        assert.equal(preExtractDeliverableBodyFromDisk(outsideMd, { workspaceRoots: [workDir] }), null);
        assert.equal(preExtractDeliverableBodyFromDisk(inWorkEscapeLink, { workspaceRoots: [workDir] }), null);
        assert.equal(searchHits(db2, 'deliverables', 'HOST_OUTSIDE_SECRET_TOKEN_5211', 10).length, 0);
        assert.equal(searchHits(db2, 'deliverables', 'PACKAGED_AUTHORIZED_BODY_5211', 10).length, 1);

        const outsideRow = db2.raw
          .prepare('SELECT content_excerpt FROM deliverables WHERE file_n = 1')
          .get() as { content_excerpt: string | null };
        assert.equal(outsideRow.content_excerpt, null, 'outside file content must never enter deliverables.content_excerpt');
      } finally {
        db2.close();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  it('F-02: stages restore payloads via zero-copy linkSync outside BEGIN IMMEDIATE and isolates restore into a solo GroupCommitQueue batch', async () => {
    const dir = makeTmpDir('leaf-i5211-f02-zerocopy-');
    const dbPath = path.join(dir, 'state.db');
    const workDir = path.join(dir, 'work');
    fs.mkdirSync(workDir, { recursive: true });
    const db = openKernelDb(dbPath);
    const gcq = new GroupCommitQueue(db, { windowMs: 10 });
    const origLinkSync = fs.linkSync;
    try {
      seedRootActor(db, 'root', workDir);
      const txStatesDuringLink: boolean[] = [];
      fs.linkSync = ((existingPath: fs.PathLike, newPath: fs.PathLike) => {
        if (!String(newPath).endsWith('.link-test')) {
          txStatesDuringLink.push(db.raw.isTransaction);
        }
        return origLinkSync(existingPath, newPath);
      }) as typeof fs.linkSync;

      const backupJson = JSON.stringify({
        version: 3,
        exportedAt: new Date().toISOString(),
        attachmentsComplete: true,
        issues: [],
        closeEvents: [],
        dependencies: [],
        inbox: [],
        messages: [],
        memories: [{ id: 'm1', scope: 'global', topic: 'solo', content: 'restored', created_at: 1, updated_at: 1 }],
        deliverables: [],
        reportFiles: [{ path: 'deliverables/I1/zero-copy.md', ...payloadBytes('ZERO_COPY_CONTENT') }],
        attachments: [{ url: '/api/files/att1', name: 'att1.txt', ...payloadBytes('ATTACHMENT_ZERO_COPY') }],
      });

      // Enqueue a normal actor mutation, restoreWorkspaceInTx, and a trailing mutation in the same GroupCommitQueue window!
      let siblingBeforeRuns = 0;
      let siblingAfterRuns = 0;
      await stageWorkspaceBackup(dbPath, [Buffer.from(backupJson)], async (target) => {
        const pBefore = gcq.enqueue((kdb) => {
          siblingBeforeRuns += 1;
          kdb.raw.prepare("UPDATE actors SET status_line = 'before-restore' WHERE id = 'root'").run();
          return 'before-ok';
        });
        const pRestore = gcq.enqueue((kdb, tx) =>
          restoreWorkspaceInTx(kdb, target, (fn) => tx.onRollback(fn)),
        );
        const pAfter = gcq.enqueue((kdb) => {
          siblingAfterRuns += 1;
          kdb.raw.prepare("UPDATE actors SET status_line = 'after-restore' WHERE id = 'root'").run();
          return 'after-ok';
        });
        const [rBefore, outcome, rAfter] = await Promise.all([pBefore, pRestore, pAfter]);
        assert.equal(rBefore, 'before-ok');
        assert.equal(rAfter, 'after-ok');
        outcome.publish?.();
        return outcome;
      });

      assert.equal(siblingBeforeRuns, 1, 'preceding mutation must execute once without replay');
      assert.equal(siblingAfterRuns, 1, 'trailing mutation must be cleanly split into next batch without replay');
      // First 2 linkSync calls are staging report + attachment outside BEGIN IMMEDIATE; last 2 are publish() outside tx
      assert.ok(txStatesDuringLink.length >= 4, `expected >=4 linkSync calls, got ${txStatesDuringLink.length}`);
      assert.ok(
        txStatesDuringLink.every((inTx) => inTx === false),
        `all linkSync staging & publish operations must run outside BEGIN IMMEDIATE, got: ${JSON.stringify(txStatesDuringLink)}`,
      );
      const restoredReport = path.join(workDir, 'deliverables', 'I1', 'zero-copy.md');
      assert.equal(fs.readFileSync(restoredReport, 'utf8'), 'ZERO_COPY_CONTENT');
      assert.equal(fs.statSync(restoredReport).nlink, 1);

      // Now verify a second conflicting restore fails fast in a solo batch WITHOUT rolling back or replaying a concurrent sibling write!
      let siblingOnConflictRuns = 0;
      await assert.rejects(
        stageWorkspaceBackup(dbPath, [Buffer.from(backupJson)], async (target) => {
          const pSibling = gcq.enqueue((kdb) => {
            siblingOnConflictRuns += 1;
            kdb.raw.prepare("UPDATE actors SET status_line = 'survived-conflict' WHERE id = 'root'").run();
            return 'survived';
          });
          const pConflict = gcq.enqueue((kdb, tx) =>
            restoreWorkspaceInTx(kdb, target, (fn) => tx.onRollback(fn)),
          );
          const [sibRes] = await Promise.all([pSibling, pConflict]);
          assert.equal(sibRes, 'survived');
        }),
        /RESTORE_CONFLICT/,
      );
      assert.equal(siblingOnConflictRuns, 1, 'sibling write must commit once even when restore rejects with RESTORE_CONFLICT');
      const rootRow = db.raw.prepare("SELECT status_line FROM actors WHERE id = 'root'").get() as { status_line: string };
      assert.equal(rootRow.status_line, 'survived-conflict');
    } finally {
      fs.linkSync = origLinkSync;
      await gcq.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('F-03a: enforces syncWal barrier before purge/publish, unlinks .journal before kernel_meta marker, and cleans created ancestor dirs on !stat rollback', () => {
    const dir = makeTmpDir('leaf-i5211-f03-durability-');
    const dbPath = path.join(dir, 'state.db');
    const workDir = path.join(dir, 'work');
    const delivRoot = path.join(workDir, 'deliverables');
    fs.mkdirSync(path.join(delivRoot, 'I1'), { recursive: true });
    fs.writeFileSync(path.join(delivRoot, 'I1', 'doc.md'), 'secret-doc', 'utf8');

    const db = openKernelDb(dbPath);
    try {
      seedRootActor(db, 'root', workDir);
      db.raw
        .prepare("INSERT INTO issues(id, num, title, body, created_at, updated_at) VALUES ('I1', 1, 'Delete test', '', 1, 1)")
        .run();

      // 1. Verify deleteHistory calls db.syncWal() BEFORE purging the staged deliverables directory!
      let syncWalSawStagedDeliverableBeforePurge = false;
      const origSyncWal = db.syncWal.bind(db);
      db.syncWal = () => {
        const stagedDirs = fs.readdirSync(delivRoot).filter((name) => name.startsWith('.delete-'));
        if (stagedDirs.length === 1) {
          const stagedDoc = path.join(delivRoot, stagedDirs[0]!, 'I1', 'doc.md');
          if (fs.existsSync(stagedDoc) && fs.readFileSync(stagedDoc, 'utf8') === 'secret-doc') {
            syncWalSawStagedDeliverableBeforePurge = true;
          }
        }
        origSyncWal();
      };
      const delCleanup = db.inTransaction(() =>
        deleteHistory(
          db,
          { kind: 'issue', key: 'I1', confirm: true, workspace: dbPath },
          { onCommit() {}, onRollback() {} },
        ),
      );
      assert.equal(typeof delCleanup, 'function');
      (delCleanup as () => void)();
      assert.equal(
        syncWalSawStagedDeliverableBeforePurge,
        true,
        'db.syncWal() must run BEFORE staged deliverables files are rmSync-erased',
      );
      assert.deepEqual(fs.readdirSync(delivRoot), []);
      db.syncWal = origSyncWal;

      // 2. Verify finish() unlinks .journal BEFORE DELETE FROM kernel_meta WHERE key = ?
      fs.mkdirSync(path.join(workDir, 'deliverables', 'I2'), { recursive: true });
      fs.writeFileSync(path.join(workDir, 'deliverables', 'I2', 'reset-me.md'), 'reset-doc', 'utf8');
      const origPrepare = db.raw.prepare.bind(db.raw);
      let journalExistedDuringMetaDelete: boolean | null = null;
      db.raw.prepare = ((sql: string) => {
        const stmt = origPrepare(sql);
        if (sql.includes('DELETE FROM kernel_meta WHERE key = ?')) {
          const origRun = stmt.run.bind(stmt);
          stmt.run = ((key: unknown, ...rest: unknown[]) => {
            if (typeof key === 'string' && key.startsWith('.delete-reset-')) {
              journalExistedDuringMetaDelete = fs.existsSync(path.join(dir, `${key}.journal`));
            }
            return origRun(key as never, ...(rest as never[]));
          }) as typeof stmt.run;
        }
        return stmt;
      }) as typeof db.raw.prepare;

      const resetOut = db.inTransaction(() =>
        resetWorkspaceHistory(db, { workspace: dbPath, confirm: true }, { onCommit() {}, onRollback() {} }),
      );
      resetOut.purge?.();
      db.raw.prepare = origPrepare;
      assert.equal(
        journalExistedDuringMetaDelete,
        false,
        '.journal MUST already be unlinked before DELETE FROM kernel_meta WHERE key = ? executes',
      );

      // Also verify Pass 3 of reconcileWorkspaceStaging sweeps a leftover kernel_meta commit marker when .journal is already gone
      db.raw
        .prepare("INSERT INTO kernel_meta(key, val, updated_at) VALUES ('.restore-11111111-2222-3333-4444-555555555555', 'deadbeef', 1)")
        .run();
      assert.deepEqual(reconcileWorkspaceStaging(db, 'restore'), []);
      assert.equal(
        db.raw
          .prepare("SELECT val FROM kernel_meta WHERE key = '.restore-11111111-2222-3333-4444-555555555555'")
          .get(),
        undefined,
        'reconcileWorkspaceStaging Pass 3 must sweep orphan commit markers whose .journal was already unlinked',
      );

      // 3. Verify stagePath rollback cleans up newly created ancestor dirs when mkdirSync(.restore-<uuid>) fails with ENOSPC (!stat branch)
      const nestedTarget = path.join(workDir, 'deep-a', 'deep-b', 'deep-c', 'file.md');
      let rollbackHook: (() => void) | undefined;
      const staging = beginWorkspaceStaging(db, 'restore', (fn) => {
        rollbackHook = fn;
      });
      const origMkdirSync = fs.mkdirSync;
      fs.mkdirSync = ((p: fs.PathLike, opts?: fs.MakeDirectoryOptions | fs.Mode) => {
        if (path.basename(String(p)).startsWith('.restore-')) {
          throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
        }
        return origMkdirSync(p, opts as never);
      }) as typeof fs.mkdirSync;
      try {
        assert.throws(() => staging.stagePath(nestedTarget), /ENOSPC/);
      } finally {
        fs.mkdirSync = origMkdirSync;
      }
      // Before rollback, deep-a/deep-b/deep-c were created, while .restore-<uuid> does NOT exist (!stat)
      assert.equal(fs.existsSync(path.join(workDir, 'deep-a', 'deep-b', 'deep-c')), true);
      rollbackHook?.();
      assert.equal(
        fs.existsSync(path.join(workDir, 'deep-a')),
        false,
        '!stat rollback branch must clean up all created empty ancestor directories',
      );
    } finally {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('stages through a parent alias but pins the physical directory for publication and rejects a linked leaf', t => {
    const dir = makeTmpDir('leaf-stage-alias-');
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const db = openKernelDb(path.join(dir, 'state.db'));
    t.after(() => db.close());
    const physical = path.join(dir, 'physical');
    const work = path.join(physical, 'work');
    const alias = path.join(dir, 'alias');
    fs.mkdirSync(work, { recursive: true });
    fs.symlinkSync(physical, alias, 'junction');
    const staging = beginWorkspaceStaging(db, 'restore', () => {});
    assert.throws(() => staging.stagePath(path.join(alias, 'file')), /Invalid workspace directory/);
    const staged = staging.stagePath(path.join(alias, 'work', 'file'));
    assert.equal(path.dirname(path.dirname(staged)), fs.realpathSync(work));
    fs.writeFileSync(staged, 'restored');
    const publish = db.inTransaction(() => staging.seal());
    fs.unlinkSync(alias);
    fs.mkdirSync(path.join(alias, 'work'), { recursive: true });
    publish?.();
    assert.equal(fs.readFileSync(path.join(work, 'file'), 'utf8'), 'restored');
    assert.deepEqual(fs.readdirSync(path.join(alias, 'work')), []);
  });

  it('F-03b: recovers history.reset via SQLITE_FULL escape hatch when disk/page limit blocks 32-table DELETE + FTS tombstones', () => {
    const dir = makeTmpDir('leaf-i5211-f03-sqlite-full-');
    const dbPath = path.join(dir, 'state.db');
    const workDir = path.join(dir, 'work');
    fs.mkdirSync(path.join(workDir, 'deliverables', 'I1'), { recursive: true });
    fs.writeFileSync(path.join(workDir, 'deliverables', 'I1', 'heavy.md'), 'HEAVY_DELIVERABLE', 'utf8');

    const db = openKernelDb(dbPath, { walAutoCheckpoint: 0 });
    try {
      seedRootActor(db, 'root', workDir);
      const epochBefore = (
        db.raw.prepare("SELECT val FROM kernel_meta WHERE key = 'db_epoch'").get() as { val: string }
      ).val;

      // Seed FTS-indexed issues, inbox, and messages_meta rows so AFTER DELETE triggers would generate heavy WAL tombstones
      const bigText = 'full disk escape regression token '.repeat(120);
      db.inTransaction(() => {
        for (let i = 1; i <= 40; i += 1) {
          db.raw
            .prepare(
              'INSERT INTO issues(id, num, title, body, created_at, updated_at) VALUES (?, ?, ?, ?, 1, 1)',
            )
            .run(`I${i}`, i, `Issue ${i}`, bigText);
          db.raw
            .prepare('INSERT INTO issues_fts_v2(rowid, id, title, body) VALUES (?, ?, ?, ?)')
            .run(i, `I${i}`, `Issue ${i}`, bigText);
          db.raw
            .prepare(
              "INSERT INTO inbox(target_actor_id, sender_id, kind, ref_id, payload, deliver_at, created_at) VALUES ('root', 'user', 'message', ?, ?, 1, 1)",
            )
            .run(`I${i}`, JSON.stringify({ text: bigText }));
          db.raw
            .prepare('INSERT INTO inbox_fts_v2(rowid, text) VALUES (?, ?)')
            .run(i, bigText);
        }
      });

      // Clamp SQLite max_page_count tightly to current page_count so normal row-by-row DELETE + FTS tombstones hit real SQLITE_FULL (errcode 13),
      // and also inject SQLITE_FULL on the first normal `DELETE FROM issues` inside the outer transaction while lifting max_page_count
      // only after `wal_checkpoint(TRUNCATE)` runs (modeling a full filesystem where truncating `-wal` frees blocks for schema recreate).
      const origExec = db.raw.exec.bind(db.raw);
      const origPrepare = db.raw.prepare.bind(db.raw);
      let threwSqliteFull = false;
      let sawEscapeTruncate = false;

      db.raw.prepare = ((sql: string) => {
        if (sql.includes('PRAGMA wal_checkpoint(TRUNCATE)')) {
          sawEscapeTruncate = true;
        }
        const stmt = origPrepare(sql);
        if (!threwSqliteFull && sql === 'DELETE FROM issues') {
          const origRun = stmt.run.bind(stmt);
          stmt.run = (() => {
            threwSqliteFull = true;
            void origRun;
            throw Object.assign(new Error('database or disk is full'), {
              code: 'ERR_SQLITE_ERROR',
              errcode: 13,
              errstr: 'database or disk is full',
            });
          }) as typeof stmt.run;
        }
        return stmt;
      }) as typeof db.raw.prepare;
      void origExec;

      const outcome = db.inTransaction(() =>
        resetWorkspaceHistory(
          db,
          { workspace: dbPath, confirm: true },
          { onCommit() {}, onRollback() {} },
        ),
      );
      db.raw.prepare = origPrepare;
      outcome.purge?.();

      assert.equal(threwSqliteFull, true, 'must trigger SQLITE_FULL during primary 32-table DELETE');
      assert.equal(sawEscapeTruncate, true, 'escape hatch must run PRAGMA wal_checkpoint(TRUNCATE) to reclaim WAL blocks');
      assert.equal(outcome.issues, 40);
      assert.equal(outcome.messages, 40);
      assert.equal((db.raw.prepare('SELECT count(*) AS n FROM issues').get() as { n: number }).n, 0);
      assert.equal((db.raw.prepare('SELECT count(*) AS n FROM inbox').get() as { n: number }).n, 0);
      assert.equal(
        (db.raw.prepare("SELECT work_dir FROM actors WHERE id = 'root'").get() as { work_dir: string }).work_dir,
        workDir,
        'root actor must survive SQLITE_FULL reset escape',
      );
      const epochAfter = (
        db.raw.prepare("SELECT val FROM kernel_meta WHERE key = 'db_epoch'").get() as { val: string }
      ).val;
      assert.notEqual(epochAfter, epochBefore, 'db_epoch must rotate');
      assert.equal(fs.existsSync(path.join(workDir, 'deliverables', 'I1', 'heavy.md')), false);

      // FTS virtual tables and triggers must be healthy for fresh writes after escape reset
      db.raw.exec("INSERT INTO issues_fts_v2(issues_fts_v2) VALUES('integrity-check')");
      db.raw
        .prepare("INSERT INTO issues(id, num, title, body, created_at, updated_at) VALUES ('I1', 1, 'Post-escape', 'clean', 2, 2)")
        .run();
      db.raw.prepare('DELETE FROM issues WHERE id = ?').run('I1');
    } finally {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('F-04: WalCheckpointer gates overSizeThreshold TRUNCATE on passiveCaughtUp, resolves symlink/file: walPath, defaults truncateBusyTimeoutMs=20, and db.close() restores busy_timeout', async () => {
    assert.equal(DEFAULT_WAL_TRUNCATE_BUSY_TIMEOUT_MS, 20);

    const dir = makeTmpDir('leaf-i5211-f04-wal-');
    const realDir = path.join(dir, 'real');
    fs.mkdirSync(realDir, { recursive: true });
    const realDbPath = path.join(realDir, 'state.db');
    const symDbPath = path.join(dir, 'symlink-state.db');

    // Initialize real DB first, then create file-level symlink to state.db
    const db = openKernelDb(realDbPath, { walAutoCheckpoint: 0, busyTimeoutMs: 4321 });
    fs.symlinkSync(realDbPath, symDbPath);

    // 1. Verify WalCheckpointer pointed via file: URI to the SYMLINKED state.db resolves realpathSync -wal
    // AND holds back overSizeThreshold TRUNCATE when an older reader keeps (log - checkpointed) > 256!
    const ro = openReadOnlyDb(realDbPath);
    const fileUriToSymlink = pathToFileURL(symDbPath).href;
    const cp = new WalCheckpointer(fileUriToSymlink, {
      intervalMs: 35,
      truncateThresholdBytes: 32 * 1024,
      truncateThresholdFrames: 2000,
      idleTicksForTruncate: 1000,
    });

    try {
      // Commit 1 small frame and pin RO reader at frame 1 so all subsequent frames (> 300 pages) CANNOT be checkpointed by PASSIVE!
      db.raw
        .prepare(
          `INSERT INTO messages_meta(id, actor_id, role, kind, summary, created_at, meta)
           VALUES ('m0', 'root', 'system', 'note', 'pin', 1, '{"systemPin":true,"scope":"global","topic":"pin","content":"pin"}')`,
        )
        .run();
      ro.exec('BEGIN');
      ro.prepare('SELECT count(*) FROM messages_meta').get();

      // Write > 300 distinct pages (> 1.2 MiB WAL) so log - checkpointed > 256 AND walBytes >> 32 KiB
      const chunk = 'w'.repeat(4096);
      const ins = db.raw.prepare(
        `INSERT INTO messages_meta(id, actor_id, role, kind, summary, created_at, meta)
         VALUES (?, 'root', 'system', 'note', 'burst', 2, ?)`,
      );
      db.raw.exec('BEGIN IMMEDIATE');
      for (let i = 1; i <= 340; i += 1) {
        ins.run(
          `m-${i}`,
          JSON.stringify({
            systemPin: true,
            scope: 'global',
            topic: 'burst',
            content: `${chunk}-${i}`,
          }),
        );
      }
      db.raw.exec('COMMIT');

      const realWalPath = `${realDbPath}-wal`;
      assert.ok(fs.statSync(realWalPath).size > 1024 * 1024);

      cp.start();
      await pollUntil(() => cp.getStats().runs >= 3, 3000);
      const pinnedStats = cp.getStats();
      assert.ok(
        pinnedStats.lastLogPages - pinnedStats.lastCheckpointedPages > 256,
        `expected >256 uncheckpointed frames while pinned, got log=${pinnedStats.lastLogPages} ckpt=${pinnedStats.lastCheckpointedPages}`,
      );
      assert.equal(
        pinnedStats.truncateRuns,
        0,
        'overSizeThreshold MUST NOT attempt TRUNCATE (or grab WAL_WRITE_LOCK) while PASSIVE has >256 uncheckpointed frames',
      );

      // Release RO reader: PASSIVE catches up in 1 tick and immediately escalates to TRUNCATE, zeroing the real -wal via symlink!
      ro.exec('COMMIT');
      ro.close();
      cp.notifyWrite();

      const truncated = await pollUntil(
        () => fs.statSync(realWalPath).size === 0 && cp.getStats().truncateSucceeded >= 1,
        5000,
      );
      assert.equal(truncated, true, 'symlink + file: URI WalCheckpointer must truncate real -wal to 0 once PASSIVE catches up');
      await cp.stop();

      // 2. Verify KernelDb.close() restores PRAGMA busy_timeout after PRAGMA optimize
      const execCalls: string[] = [];
      const origExec = db.raw.exec.bind(db.raw);
      db.raw.exec = ((sql: string) => {
        execCalls.push(sql.trim());
        return origExec(sql);
      }) as typeof db.raw.exec;
      db.close();

      assert.ok(
        execCalls.some((s) => s.includes('PRAGMA busy_timeout = 0;') && s.includes('PRAGMA optimize;')),
        `expected close() to run PRAGMA optimize, got: ${JSON.stringify(execCalls)}`,
      );
      assert.equal(
        execCalls[execCalls.length - 1],
        'PRAGMA busy_timeout = 4321;',
        `expected close() finally block to restore busy_timeout=4321 before raw.close(), got: ${JSON.stringify(execCalls)}`,
      );
    } finally {
      await cp.stop();
      try {
        ro.close();
      } catch {
        /* ignore */
      }
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('F-05: restores and resets cleanly across symlinked root directories and repairs legacy case-colliding report/upload backups', async () => {
    const dir = makeTmpDir('leaf-i5211-f05-restore-');
    try {
      const realDataDir = path.join(dir, 'releases', 'v1-data');
      const symDataDir = path.join(dir, 'cutover-current');
      const realWork = path.join(dir, 'real-workspace');
      const symWork = path.join(dir, 'sym-workspace');
      const realUploads = path.join(dir, 'real-uploads');
      const symUploads = path.join(dir, 'sym-uploads');
      const realAttachments = path.join(dir, 'real-attachments');
      const symAttachments = path.join(dir, 'sym-attachments');

      fs.mkdirSync(realDataDir, { recursive: true });
      fs.mkdirSync(realWork, { recursive: true });
      fs.mkdirSync(realUploads, { recursive: true });
      fs.mkdirSync(realAttachments, { recursive: true });

      fs.symlinkSync(realDataDir, symDataDir, 'dir');
      fs.symlinkSync(realWork, symWork, 'dir');
      fs.symlinkSync(realUploads, symUploads, 'dir');
      fs.symlinkSync(realAttachments, symAttachments, 'dir');

      const dbPathViaSymlink = path.join(symDataDir, 'state.db');
      const db = openKernelDb(dbPathViaSymlink);
      try {
        seedRootActor(db, 'root', symWork);

        const pngBytes = Buffer.from('89504e470d0a1a0a', 'hex');
        // Legacy v3 backup exported from case-sensitive Linux with colliding report & upload names
        const legacyCaseCollidingBackup = JSON.stringify({
          version: 3,
          exportedAt: new Date().toISOString(),
          attachmentsComplete: true,
          issues: [
            {
              id: 'I1',
              num: 1,
              title: 'Cross-OS case collision restore',
              body: '![[deliverables/I1/Summary.md]] and ![[deliverables/I1/summary.md]] with [A](/api/files/Readme) and [B](/api/files/readme)',
              status: 'doing',
              priority: 1,
              created_by: 'root',
              created_at: 1,
              updated_at: 1,
            },
          ],
          closeEvents: [],
          dependencies: [],
          inbox: [
            {
              seq: 1,
              target_actor_id: 'root',
              sender_id: 'user',
              kind: 'message',
              ref_id: 'I1',
              created_at: 1,
              deliver_at: 1,
              text: 'Uploads: [A](/api/files/Readme) [B](/api/files/readme)',
              attachmentUrls: ['/api/files/Readme', '/api/files/readme', '/api/attachments/old.png'],
            },
          ],
          messages: [],
          memories: [],
          deliverables: [],
          reportFiles: [
            { path: 'deliverables/I1/Summary.md', ...payloadBytes('UPPER_SUMMARY') },
            { path: 'deliverables/I1/summary.md', ...payloadBytes('LOWER_SUMMARY') },
          ],
          attachments: [
            { url: '/api/files/Readme', name: 'Readme.txt', ...payloadBytes('UPPER_README') },
            { url: '/api/files/readme', name: 'readme.txt', ...payloadBytes('LOWER_README') },
            { url: '/api/attachments/old.png', name: 'old.png', ...payloadBytes(pngBytes) },
          ],
        });

        await stageWorkspaceBackup(dbPathViaSymlink, [Buffer.from(legacyCaseCollidingBackup)], async (target) => {
          let undo: (() => void) | undefined;
          try {
            const outcome = db.inTransaction(() =>
              restoreWorkspaceInTx(
                db,
                { ...target, uploadsDir: symUploads, attachmentsDir: symAttachments },
                (fn) => {
                  undo = fn;
                },
              ),
            );
            outcome.publish?.();
            return outcome;
          } catch (err) {
            undo?.();
            throw err;
          }
        });

        // Both case-colliding reports and uploads must land under realWork / realUploads without collision!
        assert.equal(fs.readFileSync(path.join(realWork, 'deliverables', 'I1', 'Summary.md'), 'utf8'), 'UPPER_SUMMARY');
        assert.equal(fs.readFileSync(path.join(realWork, 'deliverables', 'I1', 'summary-1.md'), 'utf8'), 'LOWER_SUMMARY');
        assert.equal(fs.readFileSync(path.join(realUploads, 'files', 'Readme.bin'), 'utf8'), 'UPPER_README');
        assert.equal(fs.readFileSync(path.join(realUploads, 'files', 'readme-1.bin'), 'utf8'), 'LOWER_README');
        assert.deepEqual(fs.readFileSync(path.join(realAttachments, 'old.png')), pngBytes);

        const restoredIssue = db.raw.prepare("SELECT body FROM issues WHERE id = 'I1'").get() as { body: string };
        assert.match(restoredIssue.body, /deliverables\/I1\/summary-1\.md/);
        assert.match(restoredIssue.body, /\/api\/files\/readme-1\)/);

        // Resetting across those same symlinked roots also cleans up cleanly!
        const resetOut = db.inTransaction(() =>
          resetWorkspaceHistory(
            db,
            { workspace: dbPathViaSymlink, uploadsDir: symUploads, attachmentsDir: symAttachments, confirm: true },
            { onCommit() {}, onRollback() {} },
          ),
        );
        resetOut.purge?.();
        assert.equal(fs.existsSync(path.join(realWork, 'deliverables', 'I1', 'Summary.md')), false);
        assert.equal(fs.existsSync(path.join(realUploads, 'files', 'Readme.bin')), false);
        assert.equal(fs.existsSync(path.join(realAttachments, 'old.png')), false);
      } finally {
        db.close();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('F-06a: self-heals corrupt 0-data -kernel.lock and -writeback-s*.lock sidecar files while preserving EBUSY on live locks', () => {
    const dir = makeTmpDir('leaf-i5211-f06-locks-');
    try {
      const dbPath = path.join(dir, 'state.db');
      const db = openKernelDb(dbPath);
      try {
        const canonical = fs.realpathSync(dbPath);
        const kernelLockPath = `${canonical}-kernel.lock`;
        const slot0LockPath = `${canonical}-writeback-s0.lock`;
        const slot1LockPath = `${canonical}-writeback-s1.lock`;
        const coordLockPath = `${canonical}-writeback.lock`;

        // 1. Corrupt -kernel.lock with half-written non-SQLite bytes -> acquireKernelWriterLock must self-heal!
        fs.writeFileSync(kernelLockPath, 'CORRUPT_HALF_WRITTEN_HEADER_BYTES_5211', 'utf8');
        const writerLock = acquireKernelWriterLock(dbPath);
        assert.ok(writerLock, 'acquireKernelWriterLock must self-heal corrupt -kernel.lock');
        try {
          // Live second lock attempt must still fail with EBUSY (never deleting a live locked sidecar!)
          assert.throws(
            () => acquireKernelWriterLock(dbPath),
            (err: unknown) => (err as { code?: string })?.code === 'EBUSY',
          );
        } finally {
          writerLock.close();
        }

        // 2. Seed a stale publish lock row on slot 1 in coordDb, then corrupt BOTH -writeback-s0.lock (claimWritebackSlot)
        // AND -writeback-s1.lock (isWritebackSlotAlive) with invalid SQLite headers!
        const coordSeed = new DatabaseSync(coordLockPath);
        coordSeed.exec(`
          CREATE TABLE IF NOT EXISTS writeback_locks (
            id TEXT PRIMARY KEY,
            slot INTEGER NOT NULL,
            owner_token TEXT NOT NULL,
            mode TEXT NOT NULL,
            actor_id TEXT NOT NULL,
            issue_id TEXT,
            workspace TEXT,
            deliverables_dir TEXT
          );
          CREATE INDEX IF NOT EXISTS idx_writeback_locks_slot ON writeback_locks(slot);
        `);
        coordSeed
          .prepare(
            "INSERT INTO writeback_locks(id, slot, owner_token, mode, actor_id, issue_id, workspace, deliverables_dir) VALUES ('stale-lock-1', 1, 'dead-owner', 'publish', 'w1', 'I1', ?, NULL)",
          )
          .run(dir);
        coordSeed.close();

        fs.writeFileSync(slot0LockPath, 'CORRUPT_SLOT_0_BYTES_5211', 'utf8');
        fs.writeFileSync(slot1LockPath, 'CORRUPT_SLOT_1_BYTES_5211', 'utf8');

        const releaseLease = tryLockHostWriteback(db.raw, 'w1', dir, 'I1', 'publish');
        assert.equal(
          typeof releaseLease,
          'function',
          'tryLockHostWriteback must self-heal corrupt -writeback-s0.lock and -writeback-s1.lock and reap dead slot 1 row',
        );
        releaseLease?.();
      } finally {
        db.close();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('F-06b: online-heals SQLITE_CORRUPT_VTAB on derived FTS5 virtual tables across writes & DELETE triggers while failing closed on base-table corruption', async () => {
    const dir = makeTmpDir('leaf-i5211-f06-fts-heal-');
    const kernel = await startTestKernel({ dir });
    try {
      const { db, client, dbPath } = kernel;
      await client.request({
        op: 'actor.upsert',
        actor: { id: 'agent1', kind: 'root', name: 'Master', status: 'idle', workDir: dir },
      });
      await client.request({
        op: 'issue.create',
        issue: {
          id: 'I1',
          title: 'Healthy baseline issue',
          body: 'SURVIVING_BASE_ISSUE_TOKEN_5211',
        },
      });
      await client.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'user',
          senderId: 'agent1',
          kind: 'message',
          payload: { text: 'SURVIVING_BASE_INBOX_TOKEN_5211' },
        },
      });
      assert.equal(searchHits(db, 'issues', 'SURVIVING_BASE_ISSUE_TOKEN_5211').length, 1);

      // Corrupt the FTS5 structure record (id = 10) in derived shadow table issues_fts_v2_data via { defensive: false }
      const saboteur = new DatabaseSync(dbPath, { defensive: false });
      try {
        saboteur
          .prepare('UPDATE issues_fts_v2_data SET block = ? WHERE id = 10')
          .run(Buffer.from('corrupt_fts5_structure_blob_5211_xxxxxxxxxxxxxxxx'));
      } finally {
        saboteur.close();
      }

      // Confirm issues_fts_v2 now throws SQLITE_CORRUPT_VTAB before self-heal
      assert.throws(
        () => db.raw.exec("INSERT INTO issues_fts_v2(issues_fts_v2) VALUES('integrity-check')"),
        /malformed|corrupt/i,
      );

      // 1. Live RPC write (issue.create) hits SQLITE_CORRUPT_VTAB inside GroupCommitQueue -> automatically self-heals FTS5,
      // rebuilds all 4 derived FTS tables from intact base tables, and commits I2 cleanly!
      await client.request({
        op: 'issue.create',
        issue: {
          id: 'I2',
          title: 'Created across FTS5 corruption self-heal',
          body: 'NEW_POST_HEAL_ISSUE_TOKEN_5211',
        },
      });

      db.raw.exec("INSERT INTO issues_fts_v2(issues_fts_v2) VALUES('integrity-check')");
      assert.equal(searchHits(db, 'issues', 'SURVIVING_BASE_ISSUE_TOKEN_5211').length, 1, 'existing issue must be reindexed');
      assert.equal(searchHits(db, 'issues', 'NEW_POST_HEAL_ISSUE_TOKEN_5211').length, 1, 'new issue must commit and be FTS-searchable');
      assert.equal(searchHits(db, 'inbox', 'SURVIVING_BASE_INBOX_TOKEN_5211').length, 1, 'inbox FTS must remain intact & searchable');

      // 2. Corrupt inbox_fts_v2_data right before a raw DELETE trigger (via history.reset) -> GroupCommitQueue self-heals and resets!
      const saboteur2 = new DatabaseSync(dbPath, { defensive: false });
      try {
        saboteur2
          .prepare('UPDATE inbox_fts_v2_data SET block = ? WHERE id = 10')
          .run(Buffer.from('corrupt_inbox_fts5_structure_5211_yyyyyyyyyyyyyyyy'));
      } finally {
        saboteur2.close();
      }
      await client.request({
        op: 'history.reset',
        target: { workspace: dbPath, confirm: true },
      });
      db.raw.exec("INSERT INTO inbox_fts_v2(inbox_fts_v2) VALUES('integrity-check')");
      assert.equal((db.raw.prepare('SELECT count(*) AS n FROM issues').get() as { n: number }).n, 0);

      // 3. Base-table fail-closed check: if PRAGMA quick_check("issues") reports non-'ok', tryHealCorruptDerivedFts MUST refuse (return false)!
      const origPrepare = db.raw.prepare.bind(db.raw);
      db.raw.prepare = ((sql: string) => {
        if (sql.includes('PRAGMA quick_check("issues")')) {
          return {
            all: () => [{ quick_check: '*** in table issues *** On tree page 4: cell 0 out of range' }],
          } as never;
        }
        return origPrepare(sql);
      }) as typeof db.raw.prepare;
      try {
        const fakeCorruptErr = Object.assign(new Error('database disk image is malformed'), { errcode: 11 });
        assert.equal(
          tryHealCorruptDerivedFts(db.raw, fakeCorruptErr),
          false,
          'tryHealCorruptDerivedFts MUST fail closed when a base table fails quick_check',
        );
      } finally {
        db.raw.prepare = origPrepare;
      }
    } finally {
      await kernel.cleanup();
    }
  });
});
