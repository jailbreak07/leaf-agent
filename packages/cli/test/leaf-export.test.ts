import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { KernelClient, KernelServer, openKernelDb } from '../../kernel/src/index.ts';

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

test('portable v3 survives moving reports and restarts with recurring timers, request numbers and spend intact', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-v3-'));
  let kernel: KernelServer | undefined;
  let client: KernelClient | undefined;
  let destDb: ReturnType<typeof openKernelDb> | undefined;
  t.after(async () => {
    await client?.close();
    await kernel?.close();
    destDb?.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const source = path.join(dir, 'source'), target = path.join(dir, 'target');
  const work = path.join(source, 'workspace');
  const archive = path.join(dir, 'backup.json');
  const cli = path.resolve(import.meta.dirname, '../bin/leaf.mjs');
  const run = (...args: string[]) => {
    const res = spawnSync(process.execPath, [cli, ...args], {
      env: { PATH: process.env.PATH, HOME: dir, TMPDIR: dir, LEAF_CTX_USE_SRC: '1' }, encoding: 'utf8',
    });
    assert.equal(res.status, 0, res.stderr);
    assert.doesNotMatch(res.stderr, /omitted|incomplete/i);
    return res.stdout;
  };
  const prefix = 'deliverables/I1/';
  const abs = path.join(work, prefix, 'deep.md');
  const link = `![[${abs}#part|Read]]`;
  const portable = `![[${prefix}deep.md#part|Read]]`;
  const deep = 'detail '.repeat(500);
  const pdf = Buffer.concat([Buffer.from('%PDF-1.7\nbinaryneedle token=12345'), Buffer.of(0xff, 0, 0xfe)]);
  const files = new Map<string, string | Buffer>([
    ['deep.md', deep + 'markdownneedle'], ['metrics.txt', deep + 'plaintextneedle'],
    ['eval.jsonl', JSON.stringify({ value: deep + 'jsonlinesneedle' })],
    ['summary.pdf', pdf], ['data.csv', 'key,value\n1,csvneedle'], ['chart.svg', '<svg><title>chartneedle</title></svg>'],
    ['points.tsv', 'key\tvalue'], ['settings.yaml', 'flag: true'], ['results.log', 'complete'],
    ['details.docx', Buffer.of(0x50, 0x4b, 3, 4, 0, 0xfe)], ['more.md', link],
  ]);
  const at = Date.now() - 60_000;
  const later = at + 3_600_000;
  const periodic = { kind: 'periodic', everyMs: 3_600_000, raw: 'every 1h' };
  const conditional = { kind: 'conditional', condition: {
    clauses: [{ kind: 'load1', op: '<', threshold: 0 }], holdMs: 0, timeoutMs: 3_600_000, timeoutAt: later,
  } };
  const src = openKernelDb(path.join(source, 'state.db'));
  try {
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    src.raw.prepare("INSERT INTO actors(id,kind,name,model,work_dir,updated_at) VALUES ('lead','root','Coordinator','mock/model',?,1)").run(work);
    src.raw.exec(`INSERT INTO actors(id,kind,name,parent_id,updated_at) VALUES ('w','worker','Helper','lead',2);
      INSERT INTO kernel_meta VALUES ('deleted_issue_max','4',1),('deleted_request_max','{"I1":7}',1);
      INSERT INTO api_spend VALUES
        ('first','lead',1500000,2,-500000,2,'{"model":"mock/model","billingMode":"billed","debug":"privatevalue"}'),
        ('second','lead',1200000,1,-300000,1,'{"billingMode":"billed"}');
      INSERT INTO provider_spend_accounting VALUES ('first','lead','t',1,'main',2,10,20,2);
      INSERT INTO actor_spend_tombstones VALUES ('former','project',3,3)`);
    src.raw.prepare(`INSERT INTO issues(id,num,title,body,status,assignee_id,created_by,created_at,updated_at,meta)
      VALUES ('I1',1,'Report',?,'doing','lead','lead',1,2,?)`).run(link, JSON.stringify({ result: link }));
    src.raw.exec(`INSERT INTO owner_issue_state(issue_id,tab_seen_json,updated_at) VALUES ('I1','{"comments":5,"reports":3}',3)`);
    const post = src.raw.prepare(`INSERT INTO inbox(seq,target_actor_id,sender_id,kind,ref_id,payload,created_at,deliver_at,delivered_at,console_seen_at)
      VALUES (?,?,'lead',?,'I1',?,${at},?,?,?)`);
    post.run(1, 'user', 'issue_say', JSON.stringify({ text: link }), at, at, null);
    post.run(2, 'user', 'message', '{"text":"seen"}', at, at, at + 5);
    post.run(3, 'lead', 'message', JSON.stringify({ text: 'hourly', _schedule: { ...periodic, debug: 'privatevalue' } }), later, null, null);
    post.run(4, 'lead', 'message', JSON.stringify({ text: 'wait', _schedule: conditional }), later, null, null);
    src.raw.exec(`INSERT INTO owner_requests VALUES (1,'I1',1,'lead','first',1,2,'answered','user',2)`);
    src.raw.prepare(`INSERT INTO messages_meta(id,actor_id,role,kind,summary,created_at,meta)
      VALUES ('m','lead','assistant','message',?,3,?)`).run(link, JSON.stringify({ content: link }));
    const insert = src.raw.prepare(`INSERT INTO deliverables(source_kind,source_id,file_n,file_path,file_name,file_format,file_role,
      message_id,from_actor,at,content_mtime,content_excerpt) VALUES ('issue','I1',?,?,?,?,'embed','body:I1','lead',2,123,'detail')`);
    let n = 0;
    for (const [name, bytes] of files) {
      const file = path.join(work, prefix, name);
      fs.writeFileSync(file, bytes);
      insert.run(n++, file, name, path.extname(name).slice(1));
    }
  } finally { src.close(); }
  const output = run('export', '--data-dir', source, '--include-attachments');
  const snapshot = JSON.parse(output);
  assert.equal(snapshot.attachmentsComplete, true);
  assert.equal(snapshot.reportFiles.length, files.size);
  assert.ok(!output.includes(JSON.stringify(source).slice(1, -1)));
  assert.doesNotMatch(output, /privatevalue/);
  fs.writeFileSync(archive, output);
  fs.rmSync(source, { recursive: true });
  run('import', archive, '--data-dir', target);
  const db = destDb = openKernelDb(path.join(target, 'state.db'));
  const sql = db.raw;
  const dest = String(sql.prepare("SELECT work_dir FROM actors WHERE kind='root'").get()?.work_dir);
  assert.equal(fs.realpathSync(dest), fs.realpathSync(path.join(target, 'workspace')));
  assert.deepEqual(sql.prepare("SELECT id,name,model FROM actors WHERE kind='root'").all().map(row => ({ ...row })),
    [{ id: 'lead', name: 'Coordinator', model: 'mock/model' }]);
  assert.equal(sql.prepare("SELECT parent_id FROM actors WHERE id='w'").get()?.parent_id, 'lead');
  assert.equal(sql.prepare("SELECT assignee_id FROM issues WHERE id='I1'").get()?.assignee_id, 'lead');
  assert.equal(sql.prepare('SELECT body FROM issues').get()?.body, portable);
  assert.equal(sql.prepare("SELECT json_extract(meta,'$.result') AS result FROM issues").get()?.result, portable);
  assert.equal(sql.prepare("SELECT json_extract(meta,'$.content') AS content FROM messages_meta WHERE id='m'").get()?.content, portable);
  assert.equal(sql.prepare("SELECT json_extract(payload,'$.text') AS text FROM inbox WHERE seq=1").get()?.text, portable);
  assert.equal(sql.prepare("SELECT 1 FROM deliverables WHERE file_path NOT LIKE 'deliverables/%'").get(), undefined);
  for (const [name, bytes] of files) {
    const file = path.join(dest, prefix, name);
    assert.deepEqual(fs.readFileSync(file), Buffer.from(name === 'more.md' ? portable : bytes));
  }
  const hit = sql.prepare(`SELECT d.file_path, d.content_mtime FROM deliverables_fts_v3 f
    JOIN deliverables d ON d.rowid=f.rowid WHERE deliverables_fts_v3 MATCH ?`);
  for (const [needle, name] of [['markdownneedle', 'deep.md'], ['plaintextneedle', 'metrics.txt'],
    ['jsonlinesneedle', 'eval.jsonl'], ['csvneedle', 'data.csv'], ['chartneedle', 'chart.svg']]) {
    const row = hit.get(needle);
    assert.equal(row?.file_path, prefix + name, needle);
    assert.equal(row.content_mtime, Math.trunc(fs.statSync(path.join(dest, prefix, name)).mtimeMs));
  }
  assert.equal(hit.get('binaryneedle'), undefined);
  assert.deepEqual(sql.prepare('SELECT console_seen_at FROM inbox ORDER BY seq').all().map(r => r.console_seen_at),
    [null, at + 5, null, null]);
  assert.equal(sql.prepare('SELECT tab_seen_json FROM owner_issue_state').get()?.tab_seen_json, '{"comments":5,"reports":3}');
  assert.deepEqual(sql.prepare('SELECT remainder FROM api_spend ORDER BY rowid').all().map(r => r.remainder), [-500000, -300000]);
  assert.equal(sql.prepare('SELECT input_tokens FROM provider_spend_accounting').get()?.input_tokens, 10);
  assert.equal(sql.prepare('SELECT spent_cents FROM actor_spend_tombstones').get()?.spent_cents, 3);
  const timer = sql.prepare("SELECT payload FROM inbox WHERE seq=? AND target_actor_id='lead' AND drained_at IS NULL AND delivered_at IS NULL");
  assert.deepEqual(JSON.parse(String(timer.get(3)?.payload))._schedule, periodic);
  assert.deepEqual(JSON.parse(String(timer.get(4)?.payload))._schedule, conditional);
  // Advance only the first deadline, then let the real scheduler hydrate and rearm it.
  sql.prepare('UPDATE inbox SET deliver_at=? WHERE seq=3').run(Date.now() - 1);
  const socketPath = path.join(dir, 'kernel.sock');
  kernel = new KernelServer(db, { socketPath, groupCommitMs: 1 });
  await kernel.start();
  client = new KernelClient(socketPath);
  await client.connect();
  await client.request({ op: 'inbox.post', message: {
    targetActorId: 'user', senderId: 'lead', kind: 'issue_say', refId: 'I1', needsReply: true, payload: { text: 'Next?' },
  } });
  assert.equal(sql.prepare('SELECT max(request_num) AS num FROM owner_requests').get()?.num, 8);
  const next = sql.prepare(`SELECT deliver_at FROM inbox WHERE seq>4 AND target_actor_id='lead'
    AND json_extract(payload,'$._schedule.kind')='periodic' AND drained_at IS NULL`);
  for (let i = 0; i < 100 && !next.get(); i++) await sleep(20);
  assert.ok(Number(next.get()?.deliver_at) > Date.now());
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

test('leaf export --markdown includes main-chat deliverable_reply with inbox ref and isolates single-issue exports', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-md-export-deliv-reply-cli-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const stateDb = path.join(dir, 'state.db');

  const db = openKernelDb(stateDb);
  db.raw.prepare("INSERT INTO actors(id,kind,name,work_dir,updated_at) VALUES ('root','root','root',?,1)").run(dir);
  db.raw.prepare("INSERT INTO issues(id,num,title,body,status,created_at,updated_at) VALUES ('I1',1,'Release plan','Issue body','doing',100,100)").run();
  const insInbox = db.raw.prepare(
    `INSERT INTO inbox(target_actor_id,sender_id,kind,ref_id,payload,deliver_at,created_at) VALUES (?,?,?,?,?,?,?)`,
  );
  insInbox.run('user', 'root', 'message', null, JSON.stringify({ text: '主对话报告 ![[deliverables/main.html]]' }), 10, 10);
  insInbox.run(
    'root',
    'user',
    'deliverable_reply',
    'inbox:1',
    JSON.stringify({
      text: '暂缓发布主对话方案',
      deliverablePath: 'deliverables/main.html',
      about: 'inbox:1',
      source: 'deliverable_page_reply',
    }),
    20,
    20,
  );
  insInbox.run(
    'root',
    'user',
    'deliverable_reply',
    'I1',
    JSON.stringify({
      text: '批准工单 I1 报告',
      deliverablePath: 'deliverables/I1/release.html',
      source: 'deliverable_page_reply',
    }),
    30,
    30,
  );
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

  const fullMd = spawnSync(process.execPath, [leafCli, 'export', '--markdown', '--state-db', stateDb], { encoding: 'utf8', env });
  assert.equal(fullMd.status, 0, fullMd.stderr);
  const issueSectionIdx = fullMd.stdout.indexOf('\n## 工单\n');
  assert.ok(issueSectionIdx > 0);
  const mainPart = fullMd.stdout.slice(0, issueSectionIdx);
  const issuePart = fullMd.stdout.slice(issueSectionIdx);

  assert.match(mainPart, /\[inbox:user:1\]/);
  assert.match(mainPart, /\[inbox:root:2\]/);
  assert.match(mainPart, /回复目标：`inbox:1` · 交付物：`deliverables\/main\.html`/);
  assert.match(mainPart, /暂缓发布主对话方案/);
  assert.ok(mainPart.indexOf('[inbox:user:1]') < mainPart.indexOf('[inbox:root:2]'));
  assert.doesNotMatch(issuePart, /暂缓发布主对话方案/);
  assert.doesNotMatch(issuePart, /### inbox:1/);
  assert.equal(fullMd.stdout.split('批准工单 I1 报告').length - 1, 1);
  assert.match(issuePart, /\[inbox:root:3\]/);

  const issueMd = spawnSync(process.execPath, [leafCli, 'export', '--markdown', '--issue', 'I1', '--state-db', stateDb], { encoding: 'utf8', env });
  assert.equal(issueMd.status, 0, issueMd.stderr);
  assert.equal(issueMd.stdout.split('批准工单 I1 报告').length - 1, 1);
  assert.doesNotMatch(issueMd.stdout, /暂缓发布主对话方案/);

  for (const [label, output] of [['full', fullMd.stdout], ['issue', issueMd.stdout]] as const) {
    const anchors = [...output.matchAll(/\[(inbox:[^\]]+)\]/g)].map(m => m[1]!);
    assert.ok(anchors.length >= 1, `${label} markdown export should emit ctx show anchors`);
    for (const anchorId of anchors) {
      const shown = spawnSync(process.execPath, [ctxCli, 'show', anchorId], { encoding: 'utf8', env });
      assert.equal(shown.status, 0, `ctx show ${anchorId} failed (${label}): ${shown.stderr}`);
    }
  }
});
