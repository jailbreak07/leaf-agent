import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import {
  openKernelDb,
  stageWorkspaceBackup,
} from '../src/index.ts';
import { reconcileWorkspaceStaging } from '../src/store/workspace-staging.ts';
import { createTempEnv, seedRootActor, startTestKernel } from './helpers.ts';

const png = Buffer.from('89504e470d0a1a0a', 'hex');
function bytes(data: string | Buffer) {
  const buf = Buffer.from(data);
  return { size: buf.length, base64: buf.toString('base64'), sha256: createHash('sha256').update(buf).digest('hex') };
}
const overview = 'intro '.repeat(300) + 'replayneedle';
const backup = JSON.stringify({
  version: 3, exportedAt: new Date().toISOString(), issues: [], closeEvents: [], dependencies: [],
  inbox: [], messages: [], deliverables: ['overview.html', 'missing.md'].map((name, i) => ({
    source_kind: 'issue', source_id: 'I1', file_n: i + 1, file_path: 'deliverables/' + name,
    file_name: name, file_format: i ? 'md' : 'html', file_role: 'deliverable', message_id: 'm1',
    from_actor: 'root', title: 'test', at: 1, from_feed: 0, removed_from_source: 0, content_mtime: i ? null : 1,
    content_excerpt: i ? 'historicalneedle' : 'intro',
  })), attachmentsComplete: true,
  memories: [{ id: 'm1', scope: 'global', topic: 'test', content: 'saved', created_at: 1, updated_at: 1 }],
  reportFiles: [
    { path: 'deliverables/overview.html', ...bytes(overview) },
    { path: 'deliverables/reports/q4.md', ...bytes('quarter') },
  ],
  attachments: [
    { url: '/api/files/doc', name: 'hello.txt', ...bytes('hello') },
    { url: '/api/attachments/old.png', name: 'old.png', ...bytes(png) },
  ],
});

function workspace(t: TestContext) {
  const { dir, dbPath, tracesDir, sockPath } = createTempEnv('leaf-i4919-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const work = path.join(dir, 'work');
  const project = path.join(dir, 'project');
  fs.mkdirSync(work);
  fs.mkdirSync(project);
  const uploadsDir = path.join(dir, 'custom-uploads');
  const attachmentsDir = path.join(dir, 'custom-attachments');
  const target = { workspace: dbPath, uploadsDir, attachmentsDir };
  const db = openKernelDb(dbPath);
  seedRootActor(db, 'root', work);
  db.raw.prepare("INSERT INTO actors(id,kind,name,work_dir,updated_at) VALUES ('p','root','project',?,1)").run(project);
  db.close();

  const files = new Map<string, string | Buffer>([
    [path.join(work, 'deliverables/overview.html'), overview],
    [path.join(work, 'deliverables/reports/q4.md'), 'quarter'],
    [path.join(uploadsDir, 'files/doc.bin'), 'hello'],
    [path.join(attachmentsDir, 'old.png'), png],
  ]);
  const assertFiles = (present: boolean) => {
    for (const [file, data] of files) {
      if (present) assert.deepEqual(fs.readFileSync(file), Buffer.from(data), file);
      else assert.equal(fs.existsSync(file), false, file);
    }
  };
  const noStaging = () => assert.deepEqual(fs.readdirSync(dir, { recursive: true, encoding: 'utf8' })
    .filter(f => /^\.(delete-|restore-)/.test(path.basename(f))), []);

  function crash(op: 'reset' | 'restore', phase: 'before' | 'after' | 'publishing') {
    // No finally, onRollback, or onCommit callbacks. The next process must
    // make its decision from SQLite's recovered WAL and the filesystem.
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', `
      import fs from 'node:fs';
      import { openKernelDb, stageWorkspaceBackup } from '../src/index.ts';
      import { resetWorkspaceHistory } from '../src/protocol/handlers/history.ts';
      import { restoreWorkspaceInTx } from '../src/store/workspace-restore.ts';
      const db = openKernelDb(process.env.LEAF_STATE_DB);
      const target = ${JSON.stringify(target)};
      const cut = (phase) => { if (phase === '${phase}') process.exit(71); };
      if ('${op}' === 'reset') {
        db.inTransaction(() => {
          resetWorkspaceHistory(db, { ...target, confirm: true }, { onCommit() {}, onRollback() {} });
          cut('before');
        });
        cut('after');
      } else {
        await stageWorkspaceBackup(db.dbPath, [Buffer.from(${JSON.stringify(backup)})], async input => {
          const result = db.inTransaction(() => {
            const outcome = restoreWorkspaceInTx(db, { ...input, ...target }, () => {});
            cut('before');
            return outcome;
          });
          cut('after');
          const link = fs.linkSync;
          let published = 0;
          fs.linkSync = (...args) => {
            link(...args);
            if (++published === 2) cut('publishing');
          };
          result.publish();
        });
      }
    `], {
      cwd: import.meta.dirname, encoding: 'utf8', timeout: 15000,
      env: { ...process.env, HOME: dir, LEAF_CTX_PROXY_SOCK: undefined, LEAF_DATA_DIR: dir, LEAF_STATE_DB: dbPath,
        LEAF_TRACES_DIR: tracesDir, LEAF_KERNEL_SOCK: sockPath, LEAF_KERNEL_SOCKET: sockPath },
    });
    assert.equal(result.status, 71, result.stderr || result.error?.message);
  }

  const start = async () => {
    const kernel = await startTestKernel({ dir, serverOptions: {
      disableTimers: true, uploadsDir, attachmentsDir, errorLogStream: { write: () => {} },
    } });
    t.after(kernel.cleanup);
    return kernel;
  };
  return { dir, project, work, target, files, assertFiles, noStaging, crash, start };
}

test('restore accepts only historical identities, never replaces local actors or takes runtime settings', async t => {
  const w = workspace(t);
  const { db, client } = await w.start();
  async function* records(actors: unknown[]) {
    yield Buffer.from(JSON.stringify({ ...JSON.parse(backup), actors, reportFiles: [], attachments: [] }));
  }
  const restore = (actors: unknown[]) => stageWorkspaceBackup(db.dbPath, records(actors),
    target => client.request({ op: 'history.restore', target }));
  const worker = {
    id: 'worker', kind: 'worker', name: 'Worker', parent_id: 'root', model: 'delegate:codex', updated_at: Date.now(),
    status: 'running', work_dir: '/untrusted', workspace_json: '{}', status_line: 'running', hold_reason: 'held',
    read_only: 1, context_generation: 5, budget_cents: 200, spent_cents: 50,
  };
  for (const invalid of [
    { id: 'bad', kind: 'root' }, { id: 'root' }, { id: 'user' }, { id: 'im:owner' }, { id: 'p' }, { id: worker.id },
  ]) {
    await assert.rejects(restore([worker, { ...worker, ...invalid }]), /Invalid workspace backup|RESTORE_CONFLICT/);
    assert.equal(db.raw.prepare("SELECT 1 FROM actors WHERE id='worker'").get(), undefined);
    assert.equal(db.raw.prepare("SELECT 1 FROM messages_meta WHERE id='m1'").get(), undefined);
  }
  await restore([worker]);
  const row = db.raw.prepare("SELECT * FROM actors WHERE id='worker'").get()!;
  assert.equal(row.status, 'exited');
  assert.equal(row.parent_id, 'root');
  assert.equal(row.model, 'delegate:codex');
  for (const key of ['work_dir', 'workspace_json', 'status_line', 'hold_reason']) assert.equal(row[key], null);
  assert.equal(row.read_only, 0);
  assert.equal(row.context_generation, 0);
  assert.equal(row.budget_cents, -1);
  assert.equal(row.spent_cents, 0);
  assert.equal(db.raw.prepare("SELECT work_dir FROM actors WHERE id='root'").get()?.work_dir, w.work);
  assert.equal(db.raw.prepare("SELECT work_dir FROM actors WHERE id='p'").get()?.work_dir, w.project);
  w.noStaging();
});

for (const phase of ['before', 'after'] as const) {
  test(`history.reset interrupted ${phase} COMMIT reconciles file-only history and project directories`, async t => {
    const w = workspace(t);
    w.files.set(path.join(w.project, 'deliverables/reports/project.md'), 'project');
    w.files.set(path.join(w.work, 'deliverables/I23/notes.txt'), 'issue folder');
    w.files.set(path.join(w.target.uploadsDir, 'images/img.png'), png);
    w.files.set(path.join(w.dir, 'traces/turn.jsonl'), '{"msg":"crash"}\n');
    for (const [file, data] of w.files) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, data);
    }
    const feishuOwner = path.join(w.dir, 'vault/feishu/app1/owner.json');
    fs.mkdirSync(path.dirname(feishuOwner), { recursive: true, mode: 0o700 });
    fs.writeFileSync(feishuOwner, '{"ownerOpenId":"ou_keep","chatId":"oc_keep"}', { mode: 0o600 });
    const sibling = path.join(w.work, 'deliverables/reports/.local.md');
    fs.writeFileSync(sibling, 'keep');
    const outside = path.join(w.dir, 'outside.md');
    fs.writeFileSync(outside, 'safe');
    fs.symlinkSync(outside, path.join(w.work, 'deliverables/reports/link.md'));
    w.crash('reset', phase);
    w.assertFiles(false);
    assert.equal(fs.readFileSync(feishuOwner, 'utf8'), '{"ownerOpenId":"ou_keep","chatId":"oc_keep"}');
    const { db, client } = await w.start();
    assert.equal(!!db.raw.prepare("SELECT 1 FROM actors WHERE id='p'").get(), true);
    w.assertFiles(phase === 'before');
    assert.equal(fs.readFileSync(feishuOwner, 'utf8'), '{"ownerOpenId":"ou_keep","chatId":"oc_keep"}');
    w.noStaging();
    assert.equal(fs.readFileSync(sibling, 'utf8'), 'keep');
    assert.equal(fs.readFileSync(outside, 'utf8'), 'safe');
    assert.ok(fs.lstatSync(path.join(w.work, 'deliverables/reports/link.md')).isSymbolicLink());
    await client.request({ op: 'history.reset', target: { workspace: w.target.workspace, confirm: true } });
    w.assertFiles(false);
    assert.equal(fs.readFileSync(feishuOwner, 'utf8'), '{"ownerOpenId":"ou_keep","chatId":"oc_keep"}');
    w.noStaging();
  });
}

for (const phase of ['before', 'after', 'publishing'] as const) {
  test(`history.restore interrupted ${phase === 'publishing' ? 'during publication' : phase + ' COMMIT'} replays on startup`, async t => {
    const w = workspace(t);
    w.crash('restore', phase);
    const names = fs.readdirSync(w.dir);
    assert.ok(names.some(name => name.startsWith('.restore-') && name.endsWith('.journal')));
    assert.ok(names.some(name => name.startsWith('.restore-') && !name.endsWith('.journal')));
    if (phase !== 'publishing') w.assertFiles(false);
    const { db, client } = await w.start();
    const memory = () =>
      (
        db.raw
          .prepare(
            "SELECT json_extract(meta, '$.content') AS content FROM messages_meta WHERE id='m1' AND kind='note' AND json_extract(meta, '$.systemPin')=1",
          )
          .get() as { content?: string } | undefined
      )?.content;
    assert.equal(memory(), phase === 'before' ? undefined : 'saved');
    w.assertFiles(phase !== 'before');
    w.noStaging();
    assert.deepEqual(reconcileWorkspaceStaging(db, 'restore'), []);
    const retry = () => stageWorkspaceBackup(db.dbPath, (async function* () { yield Buffer.from(backup); })(),
      input => client.request({ op: 'history.restore', target: input }));
    if (phase === 'before') {
      for (const dir of [path.join(w.work, 'deliverables'), w.target.attachmentsDir, w.target.uploadsDir]) {
        assert.equal(fs.existsSync(dir), false);
      }
      await retry();
    } else {
      // A fully restored workspace must still reject a second import.
      await assert.rejects(retry(), /RESTORE_CONFLICT/);
    }
    assert.equal(memory(), 'saved');
    const search = db.raw.prepare('SELECT rowid FROM deliverables_fts_v3 WHERE deliverables_fts_v3 MATCH ?');
    assert.ok(search.get('replayneedle'));
    assert.ok(search.get('historicalneedle'));
    w.assertFiles(true);
    assert.equal(JSON.parse(fs.readFileSync(path.join(w.target.uploadsDir, 'files/doc.meta.json'), 'utf8')).name, 'hello.txt');
    for (const file of w.files.keys()) assert.equal(fs.statSync(file).nlink, 1);
    await client.request({ op: 'history.reset', target: { workspace: w.target.workspace, confirm: true } });
    await retry();
    w.assertFiles(true);
    w.noStaging();
  });
}

test('startup reconciles legacy upload and attachment staging at configured roots and removes orphan input', async t => {
  const w = workspace(t);
  for (const root of [w.target.uploadsDir, w.target.attachmentsDir]) fs.mkdirSync(root);
  const stage = () => {
    const files = fs.mkdtempSync(path.join(w.target.uploadsDir, '.delete-'));
    fs.mkdirSync(path.join(files, 'files'));
    fs.writeFileSync(path.join(files, 'files/doc.bin'), 'hello');
    const attachments = fs.mkdtempSync(path.join(w.target.attachmentsDir, '.delete-'));
    fs.writeFileSync(path.join(attachments, 'old.png'), png);
  };
  stage();
  fs.writeFileSync(path.join(w.dir, '.restore-' + randomUUID()), 'orphaned file');
  const orphan = path.join(w.dir, '.restore-' + randomUUID());
  fs.mkdirSync(orphan);
  fs.writeFileSync(path.join(orphan, 'records'), 'incomplete upload');
  const db = openKernelDb(w.target.workspace);
  db.raw.exec("INSERT INTO issues(id,num,title,created_at,updated_at) VALUES ('I1',1,'test',1,1)");
  db.close();
  const kernel = await w.start();
  assert.equal(fs.readFileSync(path.join(w.target.uploadsDir, 'files/doc.bin'), 'utf8'), 'hello');
  assert.deepEqual(fs.readFileSync(path.join(w.target.attachmentsDir, 'old.png')), png);
  w.noStaging();
  await kernel.client.request({ op: 'history.reset', target: { ...w.target, confirm: true } });
  await kernel.cleanup();
  stage();
  await w.start();
  w.assertFiles(false);
  w.noStaging();
});

test('conflicting report paths introduced after validation fail before COMMIT without leaving files, directories or history', async t => {
  const w = workspace(t);
  const { db, client } = await w.start();
  await assert.rejects(stageWorkspaceBackup(db.dbPath, (async function* () { yield Buffer.from(backup); })(),
    input => {
      const spool = path.join(w.dir, '.restore-' + input.token, 'records');
      fs.writeFileSync(spool, fs.readFileSync(spool, 'utf8').replace('reports/q4.md', 'overview.html/q4.md'));
      return client.request({ op: 'history.restore', target: { ...input, ...w.target } });
    }), /Conflicting workspace backup paths/);
  assert.equal(db.raw.prepare("SELECT 1 FROM messages_meta WHERE id='m1'").get(), undefined);
  assert.equal(fs.existsSync(path.join(w.work, 'deliverables')), false);
  w.noStaging();
});

test('replay preserves a replacement and can finish after the conflict is resolved', async t => {
  const w = workspace(t);
  w.crash('restore', 'after');
  const replacement = path.join(w.work, 'deliverables/overview.html');
  fs.writeFileSync(replacement, 'external edit');
  const db = openKernelDb(w.target.workspace);
  t.after(() => db.close());
  assert.match(reconcileWorkspaceStaging(db, 'restore').join(' '), /destination changed/);
  assert.equal(fs.readFileSync(replacement, 'utf8'), 'external edit');
  fs.renameSync(replacement, path.join(w.dir, 'saved'));
  assert.deepEqual(reconcileWorkspaceStaging(db, 'restore'), []);
  w.assertFiles(true);
  w.noStaging();
});

test('a confirmed reset cancels blocked publications so startup cannot resurrect old reports', async t => {
  const w = workspace(t);
  w.crash('restore', 'after');
  const replacement = path.join(w.work, 'deliverables/overview.html');
  fs.writeFileSync(replacement, 'external edit');
  const kernel = await w.start();
  assert.equal(kernel.server.getMetrics().backgroundErrorCounts.workspace_restore_reconcile, 1);
  assert.equal(fs.readFileSync(replacement, 'utf8'), 'external edit');
  await kernel.client.request({ op: 'history.reset', target: { ...w.target, confirm: true } });
  w.noStaging();
  await kernel.cleanup();
  await w.start();
  w.assertFiles(false);
});

test('history.reset preserves channel vault credentials, removes issue vaults and plaintext traces safely, and clears spend/lease tables', async t => {
  const { dir, dbPath, tracesDir, sockPath } = createTempEnv('leaf-i4987-');
  const outside = fs.mkdtempSync(path.join(path.dirname(dir), 'leaf-i4987-outside-'));
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  });

  const work = path.join(dir, 'work');
  const vaultDir = path.join(dir, 'vault');
  fs.mkdirSync(work, { recursive: true });
  fs.mkdirSync(tracesDir, { recursive: true });

  // Seed paired channel credentials under vault/feishu and a second channel adapter dir.
  const feishuAppDir = path.join(vaultDir, 'feishu', 'cli_a1b2c3');
  const feishuOwnerFile = path.join(feishuAppDir, 'owner.json');
  const feishuTokenFile = path.join(feishuAppDir, 'pairing.token');
  const feishuOwnerJson = JSON.stringify({ ownerOpenId: 'ou_owner123', chatId: 'oc_chat123' });
  fs.mkdirSync(feishuAppDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(feishuOwnerFile, feishuOwnerJson, { mode: 0o600 });
  fs.writeFileSync(feishuTokenFile, '0123456789abcdef0123456789abcdef\n', { mode: 0o600 });

  const telegramDir = path.join(vaultDir, 'telegram', 'bot_1');
  const telegramOwnerFile = path.join(telegramDir, 'owner.json');
  fs.mkdirSync(telegramDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(telegramOwnerFile, '{"owner":"tg_1"}', { mode: 0o600 });

  // Seed plaintext .jsonl trace files, nested .jsonl, dotfiles, CAS shard, and symlink decoys.
  const rootTrace = path.join(tracesDir, 'root.jsonl');
  const upperTrace = path.join(tracesDir, 'turn-1.JSONL');
  const nestedTrace = path.join(tracesDir, 'turns', 'sub.jsonl');
  const dotLedger = path.join(tracesDir, '.node-uploads.jsonl');
  const casShardFile = path.join(tracesDir, 'ab', `${'a'.repeat(64)}.zst`);
  const outsideJsonl = path.join(outside, 'outside-secret.jsonl');
  const outsideSubDir = path.join(outside, 'outside-sub');
  const outsideSubJsonl = path.join(outsideSubDir, 'keep.jsonl');
  fs.mkdirSync(path.dirname(nestedTrace), { recursive: true });
  fs.mkdirSync(path.dirname(casShardFile), { recursive: true });
  fs.mkdirSync(outsideSubDir, { recursive: true });
  fs.writeFileSync(rootTrace, '{"role":"user","text":"sensitive history"}\n');
  fs.writeFileSync(upperTrace, '{"role":"assistant","text":"reply"}\n');
  fs.writeFileSync(nestedTrace, '{"turn":"nested"}\n');
  fs.writeFileSync(dotLedger, '["node1","sha",12]\n');
  fs.writeFileSync(casShardFile, 'cas-blob');
  fs.writeFileSync(outsideJsonl, '{"keep":true}\n');
  fs.writeFileSync(outsideSubJsonl, '{"keep":"subdir"}\n');
  fs.symlinkSync(outsideJsonl, path.join(tracesDir, 'symlink-escape.jsonl'));
  fs.symlinkSync(outsideSubDir, path.join(tracesDir, 'symlink-dir'));

  const kernel = await startTestKernel({
    dir,
    seed: (db) => {
      seedRootActor(db, 'root', work);
      db.raw.prepare("UPDATE actors SET spent_cents = 150 WHERE id = 'root'").run();
      db.raw
        .prepare("INSERT INTO actors(id,kind,name,parent_id,status,work_dir,spent_cents,updated_at) VALUES ('w1','worker','W1','root','idle',?,80,1)")
        .run(work);
      db.raw.exec(`
        INSERT INTO issues(id,num,title,created_at,updated_at) VALUES ('I1',1,'Old task',1,1), ('I2',2,'Secret task',2,2);
        INSERT INTO api_spend(accounting_id,actor_id,cost_microcents,cost_cents,remainder,created_at,meta)
          VALUES ('acct-1','root',12000000,12,0,100,'{"issueId":"I1","billingMode":"billed"}');
        INSERT INTO provider_spend_accounting(accounting_id,actor_id,turn_id,lease_epoch,kind,cost_cents,input_tokens,output_tokens,created_at)
          VALUES ('acct-1','root','t1',1,'main',12,100,50,100);
        INSERT INTO worktree_leases(lease_id,node_id,actor_id,turn_id,worktree_path,branch,lease_epoch,status,acquired_at,heartbeat_at,expires_at,released_at)
          VALUES ('lease-1','local','w1','t1','/tmp/wt-1','leaf/w1',1,'released',10,20,30,25);
        INSERT INTO release_turn_outcomes(release_sha,turn_id,actor_id,actor_kind,outcome_class,reply_excerpt,started_at,settled_at)
          VALUES ('sha1','t1','root','root','ok','private reply excerpt',10,20);
      `);
    },
    serverOptions: {
      socketPath: sockPath,
      tracesDir,
      disableTimers: true,
      env: {
        HOME: dir,
        LEAF_DATA_DIR: dir,
        LEAF_STATE_DB: dbPath,
        LEAF_TRACES_DIR: tracesDir,
        LEAF_KERNEL_SOCK: sockPath,
        LEAF_KERNEL_SOCKET: sockPath,
      },
      errorLogStream: { write: () => {} },
    },
  });
  t.after(kernel.cleanup);

  // Verify pre-reset ledger state reflects seeded spend.
  assert.equal(kernel.server.ledger.getActor('root')?.spentCents, 150);
  assert.equal(kernel.server.ledger.getActor('w1')?.spentCents, 80);

  // Verify rollback restores traces/*.jsonl and DB rows intact while leaving feishu untouched.
  kernel.db.raw.exec(`
    CREATE TABLE reject_i4987(id TEXT REFERENCES issues(id) DEFERRABLE INITIALLY DEFERRED);
    CREATE TEMP TRIGGER trg_reject_i4987 AFTER DELETE ON issues BEGIN INSERT INTO reject_i4987 VALUES (old.id); END;
  `);
  await assert.rejects(
    kernel.client.request({ op: 'history.reset', target: { workspace: dbPath, confirm: true } }),
  );
  assert.equal(fs.readFileSync(feishuOwnerFile, 'utf8'), feishuOwnerJson);
  assert.equal(fs.readFileSync(rootTrace, 'utf8'), '{"role":"user","text":"sensitive history"}\n');
  assert.equal(fs.readFileSync(nestedTrace, 'utf8'), '{"turn":"nested"}\n');
  assert.equal(kernel.db.raw.prepare('SELECT count(*) AS n FROM api_spend').get()?.n, 1);
  assert.equal(kernel.db.raw.prepare('SELECT count(*) AS n FROM provider_spend_accounting').get()?.n, 1);
  assert.equal(kernel.db.raw.prepare('SELECT count(*) AS n FROM worktree_leases').get()?.n, 1);
  kernel.db.raw.exec('DROP TRIGGER trg_reject_i4987; DROP TABLE reject_i4987');

  // Execute successful reset.
  await kernel.client.request({ op: 'history.reset', target: { workspace: dbPath, confirm: true } });

  // 1. Paired channel credentials preserved.
  assert.equal(fs.readFileSync(feishuOwnerFile, 'utf8'), feishuOwnerJson);
  assert.equal(fs.readFileSync(feishuTokenFile, 'utf8'), '0123456789abcdef0123456789abcdef\n');
  assert.equal(fs.readFileSync(telegramOwnerFile, 'utf8'), '{"owner":"tg_1"}');
  assert.deepEqual(fs.readdirSync(vaultDir).sort(), ['feishu', 'telegram']);

  // 2. Plaintext .jsonl traces deleted without following symlinks or deleting dot-ledger / CAS shards.
  assert.equal(fs.existsSync(rootTrace), false);
  assert.equal(fs.existsSync(upperTrace), false);
  assert.equal(fs.existsSync(nestedTrace), false);
  assert.equal(fs.readFileSync(dotLedger, 'utf8'), '["node1","sha",12]\n');
  assert.equal(fs.readFileSync(casShardFile, 'utf8'), 'cas-blob');
  assert.equal(fs.readFileSync(outsideJsonl, 'utf8'), '{"keep":true}\n');
  assert.equal(fs.readFileSync(outsideSubJsonl, 'utf8'), '{"keep":"subdir"}\n');
  assert.ok(fs.lstatSync(path.join(tracesDir, 'symlink-escape.jsonl')).isSymbolicLink());
  assert.ok(fs.lstatSync(path.join(tracesDir, 'symlink-dir')).isSymbolicLink());

  // 3. Historical spend, accounting, worktree leases, outcomes, and in-memory ledger are zeroed.
  for (const table of ['api_spend', 'provider_spend_accounting', 'worktree_leases', 'release_turn_outcomes']) {
    assert.equal(kernel.db.raw.prepare(`SELECT count(*) AS n FROM ${table}`).get()?.n, 0, `${table} must be empty`);
  }
  assert.equal(kernel.db.raw.prepare("SELECT spent_cents FROM actors WHERE id = 'root'").get()?.spent_cents, 0);
  assert.equal(kernel.server.ledger.getActor('root')?.spentCents, 0);
  assert.equal(kernel.server.ledger.getActor('w1'), undefined);

  // 4. Symlinked tracesDir itself is never followed on reset.
  const symTracesRoot = path.join(dir, 'traces-symlink');
  fs.symlinkSync(outsideSubDir, symTracesRoot);
  await kernel.client.request({
    op: 'history.reset',
    target: { workspace: dbPath, confirm: true, tracesDir: symTracesRoot },
  });
  assert.equal(fs.readFileSync(outsideSubJsonl, 'utf8'), '{"keep":"subdir"}\n');

  // No leftover staging directories anywhere.
  assert.deepEqual(
    fs.readdirSync(dir, { recursive: true, encoding: 'utf8' }).filter(f => /^\.(delete-|restore-)/.test(path.basename(f))),
    [],
  );
});
