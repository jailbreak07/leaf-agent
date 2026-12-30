import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { openKernelDb } from '../../kernel/src/index.ts';

test('leaf --help and leaf export --help both advertise markdown and issue export flags', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-export-help-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cli = path.resolve(import.meta.dirname, '../bin/leaf.mjs');
  const env = { PATH: process.env.PATH || '/usr/bin:/bin', HOME: dir, TMPDIR: dir };
  for (const args of [['--help'], ['export', '--help']]) {
    const res = spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', env });
    assert.equal(res.status, 0, `${args.join(' ')}: ${res.stderr}`);
    assert.ok(
      res.stdout.includes('leaf export [--markdown [--issue <I...>]] [--include-attachments]'),
      `missing markdown export synopsis in leaf ${args.join(' ')}:\n${res.stdout}`,
    );
  }
});

test('leaf export and import return 2 for usage errors and leave the destination untouched', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-backup-args-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const data = path.join(dir, 'data');
  const backup = path.join(dir, 'backup.json');
  const run = (...args: string[]) => spawnSync(process.execPath, [
    path.resolve(import.meta.dirname, '../bin/leaf.mjs'), ...args,
  ], { encoding: 'utf8', env: { ...process.env, HOME: dir, LEAF_DATA_DIR: data, LEAF_STATE_DB: path.join(data, 'state.db') } });
  for (const args of [
    ['export', '--unknown'], ['export', 'extra'], ['export', '--state-db', ' '],
    ['export', '--data-dir', data, '--state-db', 'db'],
    ['import'], ['import', backup, '--bad'], ['import', backup, 'extra'],
    ['import', ' '], ['import', backup, '--data-dir', ''], ['import', backup, '--state-db'],
    ['import', backup, '--data-dir', data, '--state-db', 'db'],
  ]) {
    const result = run(...args);
    assert.equal(result.status, 2, `${args.join(' ')}: ${result.stderr}`);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /^leaf (export|import):/);
  }
  const invalid = [backup, dir];
  if (process.platform !== 'win32' && process.getuid?.() !== 0) {
    const unreadable = path.join(dir, 'unreadable.json');
    fs.writeFileSync(unreadable, '{}', { mode: 0 });
    invalid.push(unreadable);
  }
  for (const input of invalid) {
    const result = run('import', '--data-dir', data, input);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /backup/i);
    assert.ok(result.stderr.includes(input), result.stderr);
  }
  assert.equal(fs.existsSync(data), false);
});

test('leaf export writes complete JSON even beyond pipe capacity and never creates a missing DB', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-cli-export-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'state.db');
  const run = (...args: string[]) => spawnSync(process.execPath, [
    path.resolve(import.meta.dirname, '../bin/leaf.mjs'), 'export', ...args,
  ], { encoding: 'utf8', env: { ...process.env, LEAF_STATE_DB: file, API_KEY: 'privatevalue' } });
  const missing = run('--data-dir', dir);
  assert.equal(missing.status, 1);
  assert.equal(missing.stdout, '');
  assert.ok(missing.stderr.includes(file), missing.stderr);
  assert.match(missing.stderr, /leaf up/);
  assert.match(missing.stderr, /--state-db/);
  assert.equal(fs.existsSync(file), false);
  const db = openKernelDb(file);
  const content = 'local '.repeat(30000);
  db.raw.prepare("INSERT INTO issues(id,num,title,body,created_at,updated_at) VALUES ('I1',1,'token=privatevalue',?,1,1)").run(content);
  db.raw.exec(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<1200)
    INSERT INTO messages_meta(id,actor_id,role,kind,summary,created_at,meta)
    SELECT 'n'||i,'root','system','note',printf('%0256d',i),1,'{"systemPin":true,"scope":"global","topic":"example"}' FROM n`);
  db.close();
  for (const result of [run(), run('--data-dir', dir), run('--state-db', file)]) {
    assert.equal(result.status, 0, result.stderr);
    const snapshot = JSON.parse(result.stdout);
    assert.equal(snapshot.issues[0].body, content);
    assert.equal(snapshot.messages.length, 1200);
    assert.equal(snapshot.memories, undefined);
    assert.doesNotMatch(result.stdout, /privatevalue/);
  }
});

test('leaf export embeds referenced uploads only on request and warns about omissions on stderr', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-export-uploads-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const db = openKernelDb(path.join(dir, 'state.db'));
  db.raw.exec(`INSERT INTO inbox(target_actor_id,sender_id,kind,payload,deliver_at,created_at)
    VALUES ('root','user','message','{"files":["/api/files/jan","/api/files/gone"]}',1,1)`);
  db.close();
  const uploads = path.join(dir, 'custom');
  fs.mkdirSync(path.join(uploads, 'files'), { recursive: true });
  fs.writeFileSync(path.join(uploads, 'files', 'jan.txt'), '一月金额31459');
  const run = (...args: string[]) => spawnSync(process.execPath, [
    path.resolve(import.meta.dirname, '../bin/leaf.mjs'), 'export', '--data-dir', dir, ...args,
  ], { encoding: 'utf8', env: { ...process.env, LEAF_UPLOADS_DIR: uploads } });
  const records = run();
  assert.equal(JSON.parse(records.stdout).attachments, undefined);
  assert.match(records.stderr, /--include-attachments/);
  const portable = run('--include-attachments');
  assert.equal(portable.status, 0, portable.stderr);
  assert.match(portable.stderr, /omitted/);
  const snapshot = JSON.parse(portable.stdout);
  assert.equal(Buffer.from(snapshot.attachments[0].base64, 'base64').toString(), '一月金额31459');
  assert.equal(snapshot.attachments[1].omitted, 'unavailable');
});

test('leaf import restores large portable backups to a new data directory without a running service', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-offline-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const source = path.join(dir, 'source'), target = path.join(dir, 'target');
  const file = path.join(dir, 'backup.json');
  const db = openKernelDb(path.join(source, 'state.db'));
  db.raw.prepare("INSERT INTO actors(id,kind,name,work_dir,updated_at) VALUES ('root','root','root',?,1)").run(source);
  const inputs = path.join(source, 'uploads/files');
  fs.mkdirSync(inputs, { recursive: true });
  const urls = Array.from({ length: 6 }, (_, i) => {
    const name = path.join(inputs, i + '.bin');
    fs.writeFileSync(name, String(i));
    fs.truncateSync(name, 20 * 1024 ** 2);
    return '/api/files/' + i;
  });
  const report = 'deliverables/I1/guide.md';
  fs.mkdirSync(path.join(source, 'deliverables/I1'), { recursive: true });
  const body = '示例 '.repeat(600) + ' offlineneedle';
  fs.writeFileSync(path.join(source, report), body);
  db.raw.exec(`INSERT INTO deliverables(source_kind,source_id,file_n,file_path,file_name,file_format,file_role,message_id,from_actor,at,content_mtime,content_excerpt)
    VALUES ('issue','I1',1,'${report}','guide.md','md','deliverable','m','root',1,123,'示例')`);
  db.raw.prepare("INSERT INTO inbox(target_actor_id,sender_id,kind,payload,deliver_at,created_at) VALUES ('root','user','message',?,1,1)")
    .run(JSON.stringify({ files: urls, text: 'test \\"[}中文' }));
  db.raw.exec(`INSERT INTO issues(id,num,title,body,created_at,updated_at) VALUES ('I1',1,'Example','![[${report}]]',1,1)`);
  db.close();
  const cli = path.resolve(import.meta.dirname, '../bin/leaf.mjs');
  const env = { ...process.env, LEAF_UPLOADS_DIR: '', LEAF_ATTACHMENTS_DIR: '', HOME: dir };
  const fd = fs.openSync(file, 'wx');
  const backup = spawnSync(process.execPath, [cli, 'export', '--data-dir', source, '--include-attachments'],
    { env, encoding: 'utf8', stdio: ['ignore', fd, 'pipe'] });
  fs.closeSync(fd);
  assert.equal(backup.status, 0, backup.stderr);
  assert.ok(fs.statSync(file).size > 159 * 1024 ** 2);
  fs.rmSync(source, { recursive: true });
  const restore = () => spawnSync(process.execPath, ['--max-old-space-size=192', cli, 'import', file, '--data-dir', target],
    { env, encoding: 'utf8' });
  const imported = restore();
  assert.equal(imported.status, 0, imported.stderr);
  assert.match(imported.stdout, /7 files/);
  const dest = openKernelDb(path.join(target, 'state.db'));
  try {
    const work = String(dest.raw.prepare("SELECT work_dir FROM actors WHERE kind='root'").get()?.work_dir);
    assert.equal(fs.readFileSync(path.join(work, report), 'utf8'), body);
    assert.ok(dest.raw.prepare("SELECT rowid FROM deliverables_fts_v3 WHERE deliverables_fts_v3 MATCH 'offlineneedle'").get());
    for (let i = 0; i < urls.length; i++) {
      const restored = path.join(target, 'uploads/files', i + '.bin');
      assert.equal(fs.statSync(restored).size, 20 * 1024 ** 2);
      const first = Buffer.alloc(1);
      const fd = fs.openSync(restored, 'r');
      fs.readSync(fd, first);
      fs.closeSync(fd);
      assert.equal(first.toString(), String(i));
    }
    assert.equal(dest.raw.prepare('SELECT body FROM issues').get()?.body, '![[deliverables/I1/guide.md]]');
  } finally { dest.close(); }
});

test('leaf import reads v1/v2 history, reports legacy omissions and rejects truncated input', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-legacy-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'backup.json');
  const cli = path.resolve(import.meta.dirname, '../bin/leaf.mjs');
  const run = (target: string) => spawnSync(process.execPath, [cli, 'import', file, '--data-dir', target],
    { encoding: 'utf8', env: { ...process.env, LEAF_UPLOADS_DIR: '', HOME: dir } });
  for (const version of [1, 2]) {
    const target = path.join(dir, String(version));
    fs.writeFileSync(file, JSON.stringify({ version, exportedAt: new Date().toISOString(),
      issues: [], closeEvents: [], dependencies: [], inbox: [], messages: [],
      memories: [{ id: 'm', scope: 'global', topic: 'test', content: 'hello', created_at: 1, updated_at: 1 }],
      ...(version === 2 ? { attachments: [{ url: '/api/files/test', name: 'note.txt', size: 2, base64: 'aGk=' }], attachmentsComplete: true } : {}),
    }, null, 2));
    const result = run(target);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, /Legacy/);
    if (version === 2) assert.equal(fs.readFileSync(path.join(target, 'uploads/files/test.bin'), 'utf8'), 'hi');
    const duplicate = run(target);
    assert.notEqual(duplicate.status, 0);
    assert.match(duplicate.stderr, /RESTORE_CONFLICT/);
  }
  fs.truncateSync(file, 70);
  assert.notEqual(run(path.join(dir, 'broken')).status, 0);
  assert.equal(fs.existsSync(path.join(dir, 'broken/state.db')), false);
});

test('leaf export --include-attachments and leaf import round-trip API-turn image and file uploads with attachmentsComplete true', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-api-upload-roundtrip-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const source = path.join(dir, 'source');
  const target = path.join(dir, 'target');
  const backupFile = path.join(dir, 'backup.json');
  fs.mkdirSync(path.join(source, 'uploads', 'images'), { recursive: true });
  fs.mkdirSync(path.join(source, 'uploads', 'files'), { recursive: true });

  const pngBytes = Buffer.from(
    '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
    'hex',
  );
  const actualSha = createHash('sha256').update(pngBytes).digest('hex');
  const imgPath = path.join(source, 'uploads', 'images', `${actualSha}.png`);
  fs.writeFileSync(imgPath, pngBytes);
  fs.writeFileSync(
    path.join(source, 'uploads', 'images', `${actualSha}.meta.json`),
    JSON.stringify({ id: actualSha, name: 'pixel.png', size: pngBytes.length, mime: 'image/png', ext: '.png', createdAt: 1 }),
  );
  const fileText = 'sample uploaded file body\n';
  fs.writeFileSync(path.join(source, 'uploads', 'files', 'upload-1.txt'), fileText, 'utf8');
  fs.writeFileSync(
    path.join(source, 'uploads', 'files', 'upload-1.meta.json'),
    JSON.stringify({ id: 'upload-1', name: 'sample.txt', size: Buffer.byteLength(fileText), mime: 'text/plain', ext: '.txt', createdAt: 1 }),
  );

  const db = openKernelDb(path.join(source, 'state.db'));
  db.raw.prepare("INSERT INTO actors(id,kind,name,work_dir,updated_at) VALUES ('root','root','root',?,1)").run(source);
  db.raw.prepare("INSERT INTO inbox(target_actor_id,sender_id,kind,payload,deliver_at,created_at) VALUES ('root','user','message',?,1,1)")
    .run(JSON.stringify({
      text: 'attached pixel and doc',
      images: [`/api/images/${actualSha}`],
      files: [{ url: '/api/files/upload-1', name: 'sample.txt' }],
    }));
  db.raw.prepare("INSERT INTO messages_meta(id,actor_id,role,kind,summary,created_at,meta) VALUES ('inbox:root:1','root','user','user','attached pixel and doc',1,?)")
    .run(JSON.stringify({
      inboxSeq: 1,
      senderId: 'user',
      inboxKind: 'message',
      inboxPayloadMeta: {
        images: [`/api/images/${actualSha}`],
        files: [{ url: '/api/files/upload-1', name: 'sample.txt' }],
      },
      attachments: [{ type: 'image', localPath: imgPath, imageProfile: 'screen-v2' }],
    }));
  db.close();

  const cli = path.resolve(import.meta.dirname, '../bin/leaf.mjs');
  const env = { ...process.env, LEAF_UPLOADS_DIR: '', LEAF_ATTACHMENTS_DIR: '', HOME: dir };
  const exported = spawnSync(process.execPath, [cli, 'export', '--data-dir', source, '--include-attachments'], {
    env,
    encoding: 'utf8',
  });
  assert.equal(exported.status, 0, exported.stderr);
  assert.doesNotMatch(exported.stderr, /omitted/i);
  const snapshot = JSON.parse(exported.stdout) as {
    attachmentsComplete: boolean;
    attachments: Array<{ url?: string; omitted?: string }>;
  };
  assert.equal(snapshot.attachmentsComplete, true);
  assert.equal(snapshot.attachments.length, 2);
  assert.equal(snapshot.attachments.some((a) => a.omitted !== undefined), false);

  fs.writeFileSync(backupFile, exported.stdout, 'utf8');
  const imported = spawnSync(process.execPath, [cli, 'import', backupFile, '--data-dir', target], {
    env,
    encoding: 'utf8',
  });
  assert.equal(imported.status, 0, imported.stderr);
  assert.doesNotMatch(imported.stderr, /incomplete|omitted/i);
  assert.deepEqual(fs.readFileSync(path.join(target, 'uploads', 'images', `${actualSha}.bin`)), pngBytes);
  assert.equal(fs.readFileSync(path.join(target, 'uploads', 'files', 'upload-1.bin'), 'utf8'), fileText);
});

test('leaf export --markdown redacts credentials, excludes timers, includes issue discussions, and emits ctx show anchors that resolve rc=0', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-md-export-cli-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const stateDb = path.join(dir, 'state.db');
  const stripeKey = ['sk', 'live', '1234567890abcdef12345678'].join('_');
  const githubKey = ['ghp', '1234567890abcdefghij'].join('_');
  const awsKey = ['AK', 'IAIOSFODNN7EXAMPLE'].join('');

  const db = openKernelDb(stateDb);
  db.raw.prepare("INSERT INTO actors(id,kind,name,work_dir,updated_at) VALUES ('root','root','root',?,1)").run(dir);
  db.raw.prepare("INSERT INTO issues(id,num,title,body,status,created_at,updated_at) VALUES ('I1',1,?,?,'doing',100,100)")
    .run(`Rotate ${stripeKey}`, `Issue body with ${awsKey}`);
  const insInbox = db.raw.prepare(
    `INSERT INTO inbox(target_actor_id,sender_id,kind,ref_id,payload,deliver_at,created_at) VALUES (?,?,?,?,?,?,?)`,
  );
  insInbox.run('root', 'user', 'user_message', null, JSON.stringify({ text: `Main prompt ${stripeKey}` }), 10, 10);
  insInbox.run('root', 'root', 'timer', null, JSON.stringify({ text: 'internal-timer-entry' }), 15, 15);
  insInbox.run('user', 'root', 'message', null, JSON.stringify({ text: 'Main reply ok' }), 20, 20);
  insInbox.run('user', 'root', 'issue.request', 'I1', JSON.stringify({ text: `Approve rotation for ${githubKey}?` }), 30, 30);
  insInbox.run('root', 'user', 'issue_say', 'I1', JSON.stringify({ text: 'Approved in thread.' }), 40, 40);
  insInbox.run('user', 'root', 'issue.comment', 'I1', JSON.stringify({ text: `Comment note ${awsKey}` }), 50, 50);
  db.close();

  const leafCli = path.resolve(import.meta.dirname, '../bin/leaf.mjs');
  const ctxCli = path.resolve(import.meta.dirname, '../bin/ctx.mjs');
  const env = {
    PATH: process.env.PATH || '/usr/bin:/bin',
    HOME: dir,
    TMPDIR: dir,
    LEAF_STATE_DB: stateDb,
    LEAF_DATA_DIR: dir,
    LEAF_ACTOR_ID: 'root',
  };

  const jsonExport = spawnSync(process.execPath, [leafCli, 'export', '--state-db', stateDb], { encoding: 'utf8', env });
  assert.equal(jsonExport.status, 0, jsonExport.stderr);
  for (const secret of [stripeKey, githubKey, awsKey]) {
    assert.equal(jsonExport.stdout.includes(secret), false, `JSON export leaked ${secret}`);
  }

  const fullMd = spawnSync(process.execPath, [leafCli, 'export', '--markdown', '--state-db', stateDb], { encoding: 'utf8', env });
  assert.equal(fullMd.status, 0, fullMd.stderr);
  const issueMd = spawnSync(process.execPath, [leafCli, 'export', '--markdown', '--issue', 'I1', '--state-db', stateDb], { encoding: 'utf8', env });
  assert.equal(issueMd.status, 0, issueMd.stderr);

  assert.doesNotMatch(fullMd.stdout, /internal-timer-entry/);
  assert.match(fullMd.stdout, /Main prompt \[REDACTED\]/);
  assert.match(fullMd.stdout, /Approve rotation for \[REDACTED\]\?/);
  assert.match(fullMd.stdout, /Comment note \[REDACTED\]/);
  assert.match(issueMd.stdout, /Approve rotation for \[REDACTED\]\?/);
  assert.match(issueMd.stdout, /Approved in thread\./);
  assert.match(issueMd.stdout, /Comment note \[REDACTED\]/);

  for (const [label, output] of [['full', fullMd.stdout], ['issue', issueMd.stdout]] as const) {
    for (const secret of [stripeKey, githubKey, awsKey]) {
      assert.equal(output.includes(secret), false, `${label} markdown export leaked ${secret}`);
    }
    const anchors = [...output.matchAll(/\[(inbox:[^\]]+)\]/g)].map(m => m[1]!);
    assert.ok(anchors.length >= 3, `${label} markdown export should emit ctx show anchors`);
    for (const anchorId of anchors) {
      const shown = spawnSync(process.execPath, [ctxCli, 'show', anchorId], { encoding: 'utf8', env });
      assert.equal(shown.status, 0, `ctx show ${anchorId} failed (${label}): ${shown.stderr}`);
    }
  }
});
