import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { KernelClient, KernelServer, RetentionGc, openKernelDb, restoreWorkspaceOffline, stageWorkspaceBackup } from '../../kernel/src/index.ts';
import { GatewayServer } from '../src/index.ts';
import { fetchJson, postJson } from './helpers/http.ts';
import { startGatewayStack } from './helpers/stack.ts';
import { waitFor } from './helpers/async.ts';

test('owner export and confirmed deletion through Gateway and kernel IPC', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-history-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const stateDbPath = path.join(dir, 'state.db');
  const socketPath = path.join(dir, 'kernel.sock');
  const db = openKernelDb(stateDbPath);
  t.after(() => db.close());
  const kernel = new KernelServer(db, { socketPath, groupCommitMs: 1 });
  await kernel.start();
  t.after(() => kernel.close());
  const gateway = new GatewayServer({
    host: '127.0.0.1', port: 0, stateDbPath, socketPath, tracesDir: path.join(dir, 'traces'),
    requireAuth: true, authPassphrase: 'test-owner-passphrase', editorToken: 'test-editor',
  });
  const { url } = await gateway.start();
  t.after(() => gateway.close());
  db.raw.prepare("INSERT INTO actors(id,kind,name,work_dir,updated_at) VALUES ('root','root','root',?,1)").run(dir);
  const reportText = 'report' + Date.now();
  const reports = path.join(dir, 'deliverables');
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-outside-'));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  fs.writeFileSync(path.join(outside, 'keep'), 'safe');
  fs.mkdirSync(path.join(reports, 'I2'), { recursive: true });
  fs.writeFileSync(path.join(reports, 'I2', 'report.md'), reportText);
  fs.symlinkSync(outside, path.join(reports, 'I2', 'nested'), 'dir');
  fs.symlinkSync(outside, path.join(reports, 'I3'), 'dir');
  db.raw.exec(`
    INSERT INTO issues(id,num,title,body,created_at,updated_at,meta) VALUES
      ('I1',1,'keep','Basic guide to /etc/leaf/config. Token: 500 used. Cookie: privatevalue',1,1,'{}'),('I2',2,'remove','needle',1,1,'{"token":"privatevalue"}');
    INSERT INTO issue_deps VALUES ('I1','I2',1);
    INSERT INTO inbox(target_actor_id,sender_id,kind,ref_id,payload,deliver_at,created_at) VALUES
      ('root','user','message','I1','{"body":"preserve"}',1,1),
      ('root','user','message','I2','{"text":"needle","token":"privatevalue"}',1,1),
      ('root','user','message',NULL,'{"text":"separate"}',1,1);
    INSERT INTO messages_meta(id,actor_id,role,kind,summary,created_at,meta) VALUES
      ('note1','root','assistant','note','needle',1,'{"issue":"I2"}'),
      ('msg2','root','assistant','message','separate',1,'{}'),
      ('msg3','root','assistant','message','preserve',1,'{}');
    INSERT INTO messages_meta(id,actor_id,role,kind,summary,created_at,meta) VALUES
      ('inbox:root:3','root','user','user','separate',1,'{"inboxSeq":3,"midTurnInjected":true}'),
      ('tool','root','tool','tool_result','result separate',1,
       '{"midTurnUserUpdates":[{"id":"inbox:root:3","text":"separate"}]}');
    INSERT INTO trace_index(id,sha256,bytes,created_at) VALUES ('shared','a',1,1), ('private','b',1,1);
    UPDATE messages_meta SET trace_id=CASE WHEN id='note1' THEN 'private' ELSE 'shared' END;
    INSERT INTO issues_fts_v2(rowid,body) SELECT rowid,body FROM issues;
    INSERT INTO inbox_fts_v2(rowid,text) SELECT seq,payload FROM inbox;
    INSERT INTO messages_meta_fts_v2(rowid,text) SELECT rowid,summary FROM messages_meta;
  `);
  const client = new KernelClient(socketPath);
  await client.connect();
  t.after(() => client.close());
  assert.equal(await client.request({ op: 'history.delete',
    target: { kind: 'issue', key: 'I2', confirm: true, workspace: stateDbPath + '.other' } }), false);
  const headers = { Authorization: 'Bearer test-owner-passphrase' };
  for (const [route, method] of [['workspace/export', 'GET'], ['issues/I2?confirm=true', 'DELETE']]) {
    const denied = await fetch(url + '/api/' + route, { method, headers: { Authorization: 'Bearer test-editor' } });
    assert.equal(denied.status, 403, await denied.text());
  }
  const remove = (route: string) => fetch(url + '/api/' + route, { method: 'DELETE', headers });
  for (const origin of ['https://foreign.invalid', 'null']) {
    const blocked = await fetch(url + '/api/issues/I2?confirm=true', {
      method: 'DELETE', headers: { ...headers, Origin: origin },
    });
    assert.equal(blocked.status, 403, await blocked.text());
  }
  await assert.rejects(client.request({ op: 'history.delete', target: null as never }), /target object/);
  const headExport = await fetch(url + '/api/workspace/export', { method: 'HEAD', headers });
  assert.equal(headExport.status, 200);
  assert.match(headExport.headers.get('content-type')!, /application\/json/);
  assert.equal((await fetch(url + '/api/workspace/export', { method: 'HEAD', headers: { Authorization: 'Bearer test-editor' } })).status, 403);
  const snapshot = await fetch(url + '/api/workspace/export', { headers });
  assert.equal(snapshot.status, 200);
  assert.match(snapshot.headers.get('content-disposition')!, /attachment/);
  const snapshotText = await snapshot.text();
  assert.doesNotMatch(snapshotText, /privatevalue/);
  assert.equal(JSON.parse(snapshotText).issues[0].body, 'Basic guide to /etc/leaf/config. Token: 500 used. Cookie: [REDACTED]');
  for (const route of ['issues/I2','inbox/3','messages/msg2']) {
    assert.equal((await remove(route)).status, 400);
    assert.equal((await remove(route + '?confirm=false')).status, 400);
  }
  const hits = (word: string) => ['issues','inbox','messages_meta'].map(table =>
    db.raw.prepare(`SELECT rowid FROM ${table}_fts_v2(?)`).all(word).length);
  const search = async (query: string) => {
    const res = await fetch(url + '/api/search?q=' + query, { headers });
    assert.equal(res.status, 200);
    return res.text();
  };
  assert.match(await search(reportText), /report\.md/);
  // Force a deferred constraint failure after the directory has been staged.
  db.raw.exec(`
    CREATE TABLE reject_commit(id TEXT REFERENCES issues(id) DEFERRABLE INITIALLY DEFERRED);
    CREATE TEMP TRIGGER reject_delete AFTER DELETE ON issues BEGIN
      INSERT INTO reject_commit VALUES (old.id);
    END;
  `);
  const failed = await remove('issues/I2?confirm=true');
  assert.ok(failed.status >= 400);
  assert.match(await failed.text(), /FOREIGN KEY/i);
  assert.equal(fs.readFileSync(path.join(reports, 'I2', 'report.md'), 'utf8'), reportText);
  db.raw.exec('DROP TRIGGER reject_delete; DROP TABLE reject_commit');
  assert.deepEqual(hits('needle'), [1,1,1]);
  for (const route of ['inbox/3','messages/msg2','issues/I2']) {
    const result = await remove(route + '?confirm=true');
    assert.equal(result.status, 200, await result.text());
    assert.equal((await remove(route + '?confirm=true')).status, 404);
  }
  assert.equal(fs.existsSync(path.join(reports, 'I2')), false);
  assert.doesNotMatch(await search(reportText), /report\.md/);
  assert.deepEqual(hits('needle'), [0,0,0]);
  assert.deepEqual(hits('separate'), [0,0,0]);
  assert.deepEqual(hits('preserve'), [0,1,1]);
  assert.equal(db.raw.prepare('SELECT * FROM issue_deps').get(), undefined);
  const after = await (await fetch(url + '/api/workspace/export', { headers })).text();
  assert.match(after, /preserve/);
  assert.match(after, /I1/);
  assert.doesNotMatch(after, /needle|separate|I2/);
  assert.deepEqual(db.raw.prepare('SELECT id FROM trace_index').all().map(row => row.id), ['shared']);
  await client.request({ op: 'issue.create', issue: { title: 'new' } });
  assert.equal(db.raw.prepare("SELECT id FROM issues WHERE title='new'").get()?.id, 'I3');

  db.raw.exec(`
    INSERT INTO messages_meta(id,actor_id,role,kind,created_at,meta) VALUES
      ('protected-role','root','system','message',1,'{"issue":"I3"}'),
      ('protected-kind','root','assistant','compact',1,'{"issue":"I3"}'),
      ('protected-pin','root','assistant','note',1,'{"systemPin":true,"about":"I3"}'),
      ('dirty','root','assistant','message',1,'invalid'),
      ('ordinary','root','assistant','message',1,'{"issueId":"I3"}');
    INSERT INTO actor_waits(id,actor_id,wait_kind,target_id,created_at) VALUES
      ('a','root','issue','I3',1),('b','root','issue','I1',1),('c','root','agent','I3',1);
    INSERT INTO deliverables(source_kind,source_id,file_n,file_path,file_name,file_format,file_role,message_id,from_actor,at)
      VALUES ('message','ordinary',1,'example.txt','example.txt','txt','file','ordinary','root',1);
  `);
  for (const id of ['protected-role', 'protected-kind', 'protected-pin']) {
    const denied = await remove('messages/' + id + '?confirm=true');
    assert.equal(denied.status, 403, await denied.text());
  }
  const { dbEpoch } = (await fetchJson(url + '/api/bootstrap', { headers })).body;
  const deleted = await fetch(url + '/api/issues/I3?confirm=true&dbEpoch=' + dbEpoch, {
    method: 'DELETE', headers: { ...headers, Origin: new URL(url).origin },
  });
  assert.equal(deleted.status, 200, await deleted.text());
  assert.equal(fs.existsSync(path.join(reports, 'I3')), false);
  assert.equal(fs.readFileSync(path.join(outside, 'keep'), 'utf8'), 'safe');
  assert.equal(db.raw.prepare("SELECT count(*) AS n FROM messages_meta WHERE id LIKE 'protected-%'").get()?.n, 3);
  assert.equal(db.raw.prepare("SELECT id FROM messages_meta WHERE id='ordinary'").get(), undefined);
  assert.equal(db.raw.prepare("SELECT 1 FROM deliverables WHERE message_id='ordinary'").get(), undefined);
  assert.deepEqual(db.raw.prepare('SELECT id FROM actor_waits ORDER BY id').all().map(row => row.id), ['b','c']);
  assert.equal(await client.request({ op: 'history.delete', target: {
    kind: 'message', key: 'dirty', confirm: true, workspace: path.relative(process.cwd(), stateDbPath),
  } }), true);
  fs.rmdirSync(reports);
  fs.mkdirSync(path.join(outside, 'I1'));
  fs.symlinkSync(outside, reports, 'dir');
  assert.equal((await remove('issues/I1?confirm=true')).status, 200);
  assert.ok(fs.existsSync(path.join(outside, 'I1')));

  const actorId = 'root';
  const turnId = 'reply-turn';
  const { leaseEpoch } = await client.request<{ leaseEpoch: number }>({ op: 'turn.acquire', actorId, turnId });
  await client.request({ op: 'inbox.post', message: {
    targetActorId: 'user', senderId: actorId, kind: 'message', payload: { text: 'same reply' },
  } });
  const secret = 'reply' + Date.now();
  const post = 'post' + Date.now();
  await client.request({ op: 'boundary.commit', boundary: {
    actorId, turnId, leaseEpoch,
    messages: [
      { id: 'reply', role: 'assistant', kind: 'assistant', summary: secret },
      { id: 'repeated', role: 'assistant', kind: 'assistant', summary: 'same reply' },
      { id: 'sibling', role: 'assistant', kind: 'assistant', summary: 'retain' },
      { id: 'calls', role: 'assistant', kind: 'assistant', summary: '', meta: {
        toolCalls: [{ callId: 'c1', tool: 'post', args: { to: 'user', body: post } }],
      } },
    ],
    viewEntries: ['reply','sibling','calls'].map((entryId, position) => ({ entryId, position, entryKind: 'assistant', active: true })),
    outboundInbox: [secret, post].map(text => ({ targetActorId: 'user', senderId: actorId, kind: 'message', payload: { text } })),
  } });
  await client.request({ op: 'turn.release', actorId, turnId, leaseEpoch });
  db.raw.exec(`
    INSERT INTO messages_meta(id,actor_id,turn_id,role,kind,summary,created_at,meta) VALUES
      ('previous','root','previous-turn','assistant','assistant','same reply',1,'{}');
    INSERT INTO messages_meta(id,actor_id,role,kind,summary,created_at,meta)
      SELECT 'pinned','root','assistant','assistant',summary,created_at,'{"systemPin":true}'
      FROM messages_meta WHERE id='repeated';
  `);
  const active = () => db.raw.prepare('SELECT entry_id FROM view_entries WHERE active=1 ORDER BY position').all().map(r => r.entry_id);
  const exported = async () => (await fetch(url + '/api/workspace/export', { headers })).text();
  assert.deepEqual(active(), ['reply','sibling','calls']);
  assert.match(await exported(), new RegExp(secret));
  assert.match(await search(secret), new RegExp(secret));
  assert.equal(hits(secret)[2], 1);
  for (const text of [secret, post, 'same reply']) {
    const seq = db.raw.prepare("SELECT seq FROM inbox WHERE payload ->> '$.text'=?").get(text)?.seq;
    const result = await remove('inbox/' + seq + '?confirm=true');
    assert.equal(result.status, 200, await result.text());
    if (text !== 'same reply') {
      assert.doesNotMatch(await search(text), new RegExp(text));
      assert.equal(hits(text)[2], 0);
    }
  }
  assert.deepEqual(db.raw.prepare("SELECT id FROM messages_meta WHERE summary='same reply' ORDER BY id").all()
    .map(r => r.id), ['pinned', 'previous']);
  assert.deepEqual(active(), ['sibling','calls']);
  assert.doesNotMatch(await exported(), new RegExp(secret + '|' + post));
});

test('a stalled HTTP export blocks only other exports and releases its slot on disconnect', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-stream-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const stateDbPath = path.join(dir, 'state.db');
  const db = openKernelDb(stateDbPath);
  t.after(() => db.close());
  const socketPath = path.join(dir, 'kernel.sock');
  const kernel = new KernelServer(db, { socketPath, groupCommitMs: 1 });
  await kernel.start();
  t.after(() => kernel.close());
  const gateway = new GatewayServer({
    host: '127.0.0.1', port: 0, stateDbPath, socketPath, tracesDir: path.join(dir, 'traces'),
    requireAuth: false, authPassphrase: '',
  });
  const { url } = await gateway.start();
  t.after(() => gateway.close());
  db.raw.exec(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<2048)
    INSERT INTO messages_meta(id,actor_id,role,kind,summary,created_at,meta)
    SELECT 'n'||i,'root','system','note',printf('%08192d',i),1,'{"systemPin":true,"scope":"global","topic":"example"}' FROM n`);
  const endpoint = url + '/api/workspace/export';
  const slow = await fetch(endpoint);
  try {
    assert.equal(slow.status, 200);
    assert.equal(slow.headers.get('content-length'), null);
    assert.equal((await fetch(endpoint)).status, 429);
  } finally {
    await slow.body?.cancel();
  }
  db.raw.exec('DELETE FROM messages_meta');
  for (let i = 0; i < 50; i++) {
    const next = await fetch(endpoint);
    if (next.status === 200) {
      const body = await next.json();
      assert.deepEqual(body.messages, []);
      assert.equal(body.memories, undefined);
      return;
    }
    assert.equal(next.status, 429);
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.fail('stale export slot after disconnect');
});

test('owner can export chat uploads and read the original report and screenshot offline', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-chat-export-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const stateDbPath = path.join(dir, 'state.db');
  const socketPath = path.join(dir, 'kernel.sock');
  const db = openKernelDb(stateDbPath);
  t.after(() => db.close());
  db.raw.prepare("INSERT INTO actors(id,kind,name,work_dir,updated_at) VALUES ('root','root','root',?,1)").run(dir);
  const kernel = new KernelServer(db, { socketPath, groupCommitMs: 1 });
  await kernel.start();
  t.after(() => kernel.close());
  const gateway = new GatewayServer({
    host: '127.0.0.1', port: 0, stateDbPath, socketPath, tracesDir: path.join(dir, 'traces'),
    uploadsDir: path.join(dir, 'custom-uploads'),
    requireAuth: true, authPassphrase: 'test-owner-passphrase', editorToken: 'test-editor',
  });
  const { url } = await gateway.start();
  t.after(() => gateway.close());
  const headers = { Authorization: 'Bearer test-owner-passphrase' };
  const post = async (route: string, body: string | Buffer, type: string) => {
    const res = await fetch(url + route, { method: 'POST', headers: { ...headers, 'Content-Type': type }, body });
    const text = await res.text();
    assert.equal(res.status, 200, text);
    return JSON.parse(text);
  };
  const report = '一月金额31459';
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aZYoAAAAASUVORK5CYII=', 'base64');
  const file = await post('/api/files?name=jan.txt', report, 'text/plain');
  const image = await post('/api/images', png, 'image/png');
  const input = await post('/api/say', JSON.stringify({
    text: `金额多少？\n[jan.txt](${file.url})\n![screen.png](${image.url})`,
    files: [file.url], images: [image.url],
  }), 'application/json');
  const endpoint = url + '/api/workspace/export';
  assert.equal((await (await fetch(endpoint, { headers })).json()).attachments, undefined);
  const portable = endpoint + '?attachments=true';
  assert.equal((await fetch(portable, { headers: { Authorization: 'Bearer test-editor' } })).status, 403);
  const data = await (await fetch(portable, { headers })).json();
  assert.equal(data.version, 3);
  assert.equal(data.attachmentsComplete, true);
  assert.deepEqual(data.inbox.find(row => row.seq === input.inboxSeq).attachmentUrls.sort(), [file.url, image.url]);
  assert.equal(data.attachments.length, 2);
  const saved = data.attachments.find(a => a.url === file.url);
  assert.equal(saved.name, 'jan.txt');
  assert.equal(Buffer.from(saved.base64, 'base64').toString(), report);
  assert.deepEqual(Buffer.from(data.attachments.find(a => a.url === image.url).base64, 'base64'), png);
  assert.equal((await fetch(url + '/api/inbox/' + input.inboxSeq + '?confirm=true', { method: 'DELETE', headers })).status, 200);
  assert.deepEqual((await (await fetch(portable, { headers })).json()).attachments, []);
});

test('portable backup restores an empty Gateway through the kernel and reopens report links and uploads', async t => {
  const make = async (git = false) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-recover-'));
    const work = path.join(dir, 'project');
    fs.mkdirSync(work);
    const stateDbPath = path.join(dir, 'state.db'), socketPath = path.join(dir, 'kernel.sock');
    if (git) execFileSync('git', ['init', '-q', work]);
    const env = { HOME: dir, LEAF_DATA_DIR: dir };
    const db = openKernelDb(stateDbPath, { env });
    db.raw.prepare("INSERT INTO actors(id,kind,name,work_dir,updated_at) VALUES ('root','root','root',?,1)").run(work);
    const kernel = new KernelServer(db, { socketPath, groupCommitMs: 1 });
    await kernel.start();
    const gateway = new GatewayServer({ host: '127.0.0.1', port: 0, stateDbPath, socketPath,
      tracesDir: path.join(dir, 'traces'), uploadsDir: path.join(dir, 'custom'), env, ...(git ? {} : { workFileRoots: [work] }),
      requireAuth: true, authPassphrase: 'owner-workspace', editorToken: 'other' });
    const { url } = await gateway.start();
    t.after(async () => {
      await gateway.close();
      await kernel.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });
    return { dir, work, db: db.raw, url };
  };
  const headers = { Authorization: 'Bearer owner-workspace' };
  const source = await make(), dest = await make();
  const html = '<!doctype html><h1>季度图表</h1>' + 'intro '.repeat(300) + '<p>deepneedle</p><script>notindexed</script>';
  const file = 'deliverables/I1/report.html';
  const link = '![[deliverables/I1/report.html|Report]]';
  fs.mkdirSync(path.join(source.work, 'deliverables/I1'), { recursive: true });
  fs.writeFileSync(path.join(source.work, file), html);
  fs.writeFileSync(path.join(source.work, 'deliverables/I1/notes.md'), 'unindexed');
  const upload = async (endpoint: string, body: Buffer, mime: string) => {
    const res = await fetch(source.url + '/api/' + endpoint, { method: 'POST', headers: { ...headers, 'Content-Type': mime }, body });
    assert.equal(res.status, 200);
    return (await res.json()).url;
  };
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aZYoAAAAASUVORK5CYII=', 'base64');
  const image = await upload('images', png, 'image/png');
  const document = await upload('files?name=a.txt', Buffer.from('input data'), 'text/plain');
  source.db.exec(`
    INSERT INTO issues(id,num,title,body,created_at,updated_at,owner_exposed_at) VALUES ('I1',1,'Example','${link}',1,1,1);
    INSERT INTO inbox(target_actor_id,sender_id,kind,payload,deliver_at,created_at) VALUES
      ('root','user','message','{"text":"Hello [a](${document})","images":["${image}"]}',1,1),
      ('user','root','message','{"text":"${link}"}',2,2);
    INSERT INTO messages_meta(id,actor_id,role,kind,summary,created_at,meta) VALUES
      ('test-pin','root','system','note','示例',1,'{"systemPin":true,"scope":"global","topic":"memory","content":"示例"}'),
      ('msg','root','assistant','message','Reply ${link}',3,'{"to":"user","issue":"I1"}');
    INSERT INTO deliverables(source_kind,source_id,file_n,file_path,file_name,file_format,file_role,message_id,from_actor,at,title,human_exposed_at)
      VALUES ('issue','I1',1,'${file}','report.html','html','deliverable','msg','root',3,'Quarter',3);
  `);
  source.db.exec("UPDATE deliverables SET content_mtime=123, content_hash='old', content_excerpt='intro'");
  const backup = await (await fetch(source.url + '/api/workspace/export?attachments=true', { headers })).json();
  assert.equal(backup.attachmentsComplete, true);
  assert.equal(backup.reportFiles.length, 2);
  assert.equal(backup.deliverables.length, 1);
  fs.rmSync(source.work, { recursive: true });
  fs.rmSync(path.join(source.dir, 'custom'), { recursive: true });
  const restore = (data = backup, extra = {}) => fetch(dest.url + '/api/workspace/import', {
    method: 'POST', headers: { ...headers, 'Content-Type': 'application/json', ...extra }, body: JSON.stringify(data),
  });
  const get = async (url: string) => {
    const response = await fetch(dest.url + url, { headers });
    assert.equal(response.status, 200, url);
    return response;
  };
  const before = (await (await get('/api/bootstrap')).json()).dbEpoch;
  assert.equal((await restore(backup, { Authorization: 'Bearer other' })).status, 403);
  assert.equal((await restore(backup, { Origin: 'https://foreign.invalid' })).status, 403);
  for (const bad of [{ version: 99 }, { issues: [...backup.issues, ...backup.issues] },
    { reportFiles: [{ ...backup.reportFiles[0], path: 'deliverables/../escape.md' }] },
    { reportFiles: [{ ...backup.reportFiles[0], sha256: 'a'.repeat(64) }] },
    { attachments: [{ ...backup.attachments[0], url: '/api/attachments/..%2fescape.png' }] }]) {
    assert.equal((await restore({ ...backup, ...bad })).status, 400);
  }
  const report = path.join(dest.work, file);
  fs.mkdirSync(path.dirname(report), { recursive: true });
  fs.writeFileSync(report, 'existing');
  assert.equal((await restore()).status, 409);
  assert.equal(fs.readFileSync(report, 'utf8'), 'existing');
  assert.equal(dest.db.prepare('SELECT 1 FROM issues').get(), undefined);
  assert.equal(fs.existsSync(path.join(dest.dir, 'custom')), false);
  fs.unlinkSync(report);
  const other = path.join(dest.dir, 'outside');
  fs.mkdirSync(other);
  fs.symlinkSync(other, path.join(dest.work, 'deliverables/I1/assets'), 'dir');
  const redirected = { ...backup.reportFiles[0], path: 'deliverables/I1/assets/escape.md' };
  assert.equal((await restore({ ...backup, reportFiles: [redirected] })).status, 400);
  assert.deepEqual(fs.readdirSync(other), []);
  dest.db.exec(`
    CREATE TABLE restore_check (id TEXT REFERENCES issues(id) DEFERRABLE INITIALLY DEFERRED);
    CREATE TEMP TRIGGER reject_restore AFTER INSERT ON issues BEGIN INSERT INTO restore_check VALUES ('missing'); END;
  `);
  assert.equal((await restore()).status, 400);
  assert.equal(dest.db.prepare('SELECT 1 FROM issues').get(), undefined);
  assert.equal(fs.existsSync(report), false);
  assert.equal(fs.existsSync(path.join(dest.dir, 'custom')), false);
  dest.db.exec('DROP TRIGGER reject_restore; DROP TABLE restore_check');
  const res = await restore();
  assert.equal(res.status, 200, await res.text());
  assert.equal((await restore()).status, 409);
  assert.notEqual((await (await get('/api/bootstrap')).json()).dbEpoch, before);
  assert.equal(dest.db.prepare('SELECT 1 FROM inbox WHERE drained_at IS NULL').get(), undefined);
  assert.equal(dest.db.prepare('SELECT title FROM deliverables').get()?.title, 'Quarter');
  const search = dest.db.prepare('SELECT rowid FROM deliverables_fts_v3 WHERE deliverables_fts_v3 MATCH ?');
  assert.ok(search.get('deepneedle'));
  const hits = await (await get('/api/search?q=deepneedle&scope=deliverables')).json();
  assert.equal(hits.hits[0]?.file_name, 'report.html');
  assert.equal(search.get('notindexed'), undefined);
  assert.equal(
    dest.db
      .prepare(
        "SELECT json_extract(meta, '$.content') AS content FROM messages_meta WHERE id='test-pin' AND kind='note' AND json_extract(meta, '$.systemPin')=1",
      )
      .get()?.content,
    '示例',
  );
  assert.ok((await (await get('/api/issues/I1')).text()).includes(link));
  assert.ok((await (await get('/api/feed')).text()).includes('Reply ' + link));
  assert.equal(await (await get('/api/deliverables/' + encodeURIComponent(file) + '/1/raw')).text(), html);
  assert.match(await (await get('/api/deliverables/' + encodeURIComponent(file) + '/1/page')).text(), /季度图表/);
  assert.equal(await (await get('/api/deliverables/' + encodeURIComponent('deliverables/I1/notes.md') + '/1/raw')).text(), 'unindexed');
  assert.deepEqual(Buffer.from(await (await get(image)).arrayBuffer()), png);
  assert.equal(await (await get(document)).text(), 'input data');
  assert.equal(fs.readdirSync(dest.dir).some(name => name.startsWith('.restore-')), false);

  const repo = await make(true);
  const imported = await fetch(repo.url + '/api/workspace/import', {
    method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(backup),
  });
  assert.equal(imported.status, 200, await imported.text());
  const download = () => fetch(repo.url + '/api/deliverables/' + encodeURIComponent(file) + '/1/raw', { headers });
  assert.equal(await (await download()).text(), html);
  assert.equal(fs.existsSync(path.join(repo.work, 'deliverables')), false);
  assert.ok(repo.db.prepare("SELECT rowid FROM deliverables_fts_v3 WHERE deliverables_fts_v3 MATCH 'deepneedle'").get());
  const removed = await fetch(repo.url + '/api/issues/I1?confirm=true', { method: 'DELETE', headers });
  assert.equal(removed.status, 200, await removed.text());
  assert.equal((await download()).status, 404);
});

async function startRestoreTarget(t: TestContext) {
  const stack = await startGatewayStack({ createWorkDir: true, gatewayOptions: { requireAuth: false } });
  t.after(stack.cleanup);
  stack.db.raw.prepare("INSERT INTO actors(id,kind,name,work_dir,updated_at) VALUES ('root','root','root',?,1)").run(stack.workDir);
  return stack;
}

test('a pre-reset DELETE cannot erase a reused inbox sequence', async t => {
  const { db, baseUrl } = await startRestoreTarget(t);
  const say = async (text: string) => {
    const res = await postJson(baseUrl + '/api/say', { text });
    assert.equal(res.status, 200, res.raw);
    return res.body.inboxSeq;
  };
  const seq = await say('before reset');
  const old = (await fetchJson(baseUrl + '/api/bootstrap')).body.dbEpoch;
  const reset = await postJson(baseUrl + '/api/workspace/reset?confirm=true', { confirm: true });
  assert.equal(reset.status, 200, reset.raw);
  const current = reset.body.dbEpoch;
  assert.ok(old && current && current !== old);
  assert.equal(await say('after reset'), seq);
  await say('other message');
  const origin = { Origin: new URL(baseUrl).origin };
  const remove = (query: string, headers: Record<string, string> = origin) =>
    fetchJson(`${baseUrl}/api/inbox/${seq}?confirm=true${query}`, { method: 'DELETE', headers });
  for (const param of ['dbEpoch', 'db_epoch']) {
    const stale = await remove(`&${param}=${old}`);
    assert.equal(stale.status, 409, stale.raw);
    assert.equal(stale.body.code, 'DB_EPOCH_MISMATCH');
  }
  for (const headers of [origin, { 'Sec-Fetch-Site': 'same-origin' }, { Cookie: 'session=old' }]) {
    const missing = await remove('', headers);
    assert.equal(missing.status, 409, missing.raw);
    assert.equal(missing.body.code, 'DB_EPOCH_REQUIRED');
  }
  assert.equal((await remove('&dbEpoch=')).status, 400);
  assert.equal((await remove(`&dbEpoch=${current}&dbEpoch=${old}`)).status, 400);
  assert.equal((await remove(`&dbEpoch=${current}&db_epoch=${old}`)).status, 400);
  const rows = () => db.raw.prepare("SELECT payload ->> '$.text' AS text FROM inbox ORDER BY seq").all().map(row => row.text);
  assert.deepEqual(rows(), ['after reset', 'other message']);
  assert.equal(db.raw.prepare("SELECT 1 FROM sync_actions WHERE entity_type='inbox' AND op='delete'").get(), undefined);
  assert.equal((await remove(`&dbEpoch=${current}`)).status, 200);
  assert.deepEqual(rows(), ['other message']);
});

test('a file and a project directory with the same path survive all restore routes', async t => {
  const source = await startRestoreTarget(t);
  const project = path.join(source.dir, 'project');
  const file = 'deliverables/data.csv';
  const part = file + '/part-00000.csv';
  const renamed = 'deliverables/data-1.csv';
  fs.mkdirSync(path.join(source.workDir, 'deliverables'));
  fs.mkdirSync(path.join(project, file), { recursive: true });
  fs.writeFileSync(path.join(source.workDir, file), 'root,1\n');
  fs.writeFileSync(path.join(project, part), 'project,2\n');
  source.db.raw.prepare("INSERT INTO actors(id,kind,name,work_dir,updated_at) VALUES ('p','root','secondary',?,0)").run(project);
  source.db.raw.exec(`
    INSERT INTO inbox(target_actor_id,sender_id,kind,payload,deliver_at,created_at) VALUES
      ('root','user','message','{"text":"keep me"}',1,1);
    INSERT INTO issues(id,num,title,body,created_at,updated_at) VALUES
      ('I1',1,'test','![[${file}|Data]] ![[${part}]]',1,1);
    INSERT INTO deliverables(source_kind,source_id,file_n,file_path,file_name,file_format,file_role,message_id,from_actor,at,title)
      VALUES ('issue','I1',1,'${file}','data.csv','csv','deliverable','m1','root',1,'Data');
  `);
  const response = await fetch(source.baseUrl + '/api/workspace/export?attachments=true');
  assert.equal(response.status, 200);
  const body = await response.text();
  const backup = JSON.parse(body);
  assert.equal(backup.attachmentsComplete, true);
  assert.deepEqual(backup.reportFiles.map((row: { path: string }) => row.path).sort(), [renamed, part]);
  const verify = (db: ReturnType<typeof openKernelDb>, root: string) => {
    assert.equal(db.raw.prepare("SELECT json_extract(payload,'$.text') AS text FROM inbox").get()?.text, 'keep me');
    assert.equal(db.raw.prepare('SELECT body FROM issues').get()?.body, `![[${renamed}|Data]] ![[${part}]]`);
    const row = db.raw.prepare('SELECT file_name,file_path FROM deliverables').get();
    assert.equal(row?.file_path, renamed);
    assert.equal(row?.file_name, path.basename(renamed));
    assert.equal(fs.readFileSync(path.join(root, renamed), 'utf8'), 'root,1\n');
    assert.equal(fs.readFileSync(path.join(root, part), 'utf8'), 'project,2\n');
  };
  const post = (url: string, body: string) => fetch(url, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body,
  });
  const restore = async (stack: typeof source, data: string) => {
    const res = await post(stack.baseUrl + '/api/workspace/import', data);
    const text = await res.text();
    assert.equal(res.status, 200, text);
    const result = JSON.parse(text);
    assert.equal(result.files, 2);
    assert.equal(result.incomplete, false);
    verify(stack.db, stack.workDir);
  };
  await restore(await startRestoreTarget(t), body);
  const reset = await post(source.baseUrl + '/api/workspace/reset?confirm=true', '{"confirm":true}');
  assert.equal(reset.status, 200, await reset.text());
  assert.equal(fs.existsSync(path.join(source.workDir, file)), false);
  assert.equal(fs.existsSync(path.join(project, part)), false);
  assert.equal(source.db.raw.prepare('SELECT 1 FROM inbox').get(), undefined);
  await restore(source, body);

  const offline = path.join(source.dir, 'offline');
  fs.mkdirSync(offline);
  const dbPath = path.join(offline, 'state.db');
  const restored = await stageWorkspaceBackup(dbPath, (async function* () { yield Buffer.from(body); })(),
    async target => restoreWorkspaceOffline(target, offline));
  assert.equal(restored.result.messages, 1);
  const db = openKernelDb(dbPath);
  try { verify(db, offline); } finally { db.close(); }

  // Older v3 exporters emitted the unmodified paths.
  const legacy = JSON.parse(body.replaceAll('data-1.csv', 'data.csv'));
  legacy.reportFiles.reverse();
  await restore(await startRestoreTarget(t), JSON.stringify(legacy));
});

test('v3 restores owner decisions, schedules, stars, cancelled messages and retired issue numbers', async t => {
  const source = await startRestoreTarget(t), dest = await startRestoreTarget(t);
  const later = Date.now() + 86_400_000;
  source.db.raw.exec(`
    INSERT INTO issues(id,num,title,created_at,updated_at,owner_exposed_at,owner_signal,notify_at,defer_until,meta) VALUES
      ('I1',1,'Decision',1,1,1,'needs_decision',22,NULL,'{}'),
      ('I2',2,'Later',1,1,1,'notify',12,${later},'{"deferReason":"wait","secret":"privatevalue"}'),
      ('I3',3,'Hold',1,1,1,'quiet',0,-1,'{}'),
      ('I4',4,'Park',1,1,1,'quiet',0,NULL,'{"stage":"parked","revisitAt":{"at":${later},"reason":"review","token":"privatevalue"}}'),
      ('I5',5,'Remove',1,1,1,'quiet',0,NULL,'{}');
    INSERT INTO owner_issue_state(issue_id,starred,updated_at) VALUES ('I1',1,22);
    INSERT INTO inbox(seq,target_actor_id,sender_id,kind,ref_id,payload,created_at,deliver_at,drained_at) VALUES
      (1,'user','root','issue_say','I1','{"text":"first"}',1,1,1),
      (2,'user','root','issue_say','I1','{"text":"second","needsReply":true,"requestRef":"Q2"}',2,2,NULL),
      (3,'user','root','message',NULL,'{"text":"cancelledtimer"}',1,9,3),
      (4,'user','root','message',NULL,'{"text":"deliveredtimer"}',1,9,10);
    INSERT INTO owner_requests VALUES (1,'I1',1,'root','token=privatevalue',1,2,'answered','user',2),
      (2,'I1',2,'root','second',2,NULL,NULL,NULL,NULL);
  `);
  assert.equal((await fetch(source.baseUrl + '/api/issues/I5?confirm=true', { method: 'DELETE' })).status, 200);
  const backup = await (await fetch(source.baseUrl + '/api/workspace/export?attachments=true')).text();
  assert.doesNotMatch(backup, /privatevalue/);
  const restore = (body: string, url = dest.baseUrl) => fetch(url + '/api/workspace/import', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body,
  });
  await t.test('malformed state rolls back before a clean retry', async () => {
    const data = JSON.parse(backup);
    for (const patch of [{ deletedIssueMax: -1 }, { deletedIssueMax: '5' },
      { ownerRequests: [...data.ownerRequests, ...data.ownerRequests] },
      { issues: [{ ...data.issues[0], owner_signal: 'invalid' }] },
      { inbox: [{ ...data.inbox[0], drained_at: '4' }] }]) {
      assert.equal((await restore(JSON.stringify({ ...data, ...patch }))).status, 400);
      assert.equal(dest.db.raw.prepare('SELECT 1 FROM issues').get(), undefined);
      assert.equal(dest.db.raw.prepare('SELECT 1 FROM owner_requests').get(), undefined);
    }
  });
  const res = await restore(backup);
  assert.equal(res.status, 200, await res.text());
  const get = async (route: string) => (await fetch(dest.baseUrl + '/api/' + route)).json();
  const sql = dest.db.raw;
  await t.test('open Q2 and resolved Q1', async () => {
    assert.equal((await get('issues/owner-rail')).counts.pendingNeedsReply, 1);
    const issue = await get('issues/I1');
    assert.equal(issue.openRequests[0].requestRef, 'Q2');
    assert.equal(issue.notifyAt, 22);
    assert.equal(issue.openRequestCount, 1);
    assert.equal(issue.openRequests[0].summary, 'second');
    assert.equal(sql.prepare('SELECT resolved_reason FROM owner_requests WHERE request_num=1').get()?.resolved_reason, 'answered');
  });
  await t.test('star', async () => assert.equal((await get('issues/I1')).starred, true));
  await t.test('deferred and parked', async () => {
    const laterIssue = await get('issues/I2');
    assert.equal(laterIssue.defer_until, later);
    assert.equal(laterIssue.ownerSignal, 'notify');
    assert.equal(laterIssue.meta.deferReason, 'wait');
    assert.equal((await get('issues/I3')).defer_until, -1);
    assert.deepEqual((await get('issues/I4')).revisitAt, { at: later, reason: 'review' });
  });
  await t.test('history only, no cancelled timers', async () => {
    assert.equal(sql.prepare('SELECT 1 FROM inbox WHERE drained_at IS NULL').get(), undefined);
    const feed = JSON.stringify(await get('feed'));
    assert.match(feed, /deliveredtimer/);
    assert.doesNotMatch(feed, /cancelledtimer/);
  });
  await t.test('answering the restored question clears the rail', async () => {
    const response = await fetch(dest.baseUrl + '/api/issues/I1/say', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'Proceed', seenRequestSeqs: [2] }),
    });
    assert.equal(response.status, 200, await response.text());
    assert.equal((await get('issues/owner-rail')).counts.pendingNeedsReply, 0);
  });
  await t.test('next issue skips deleted highest number', async () => {
    const client = new KernelClient(dest.socketPath);
    await client.connect();
    t.after(() => client.close());
    await client.request({ op: 'issue.create', issue: { title: 'Next' } });
    assert.equal(sql.prepare("SELECT id FROM issues WHERE title='Next'").get()?.id, 'I6');
  });
  await t.test('old v3 defaults still work and the target watermark never decreases', async () => {
    const target = await startRestoreTarget(t);
    target.db.raw.exec("INSERT INTO kernel_meta VALUES ('deleted_issue_max','10',1)");
    const data = JSON.parse(backup);
    delete data.ownerRequests;
    delete data.ownerIssueState;
    for (const issue of data.issues) {
      for (const key of ['owner_signal', 'notify_at', 'defer_until']) delete issue[key];
    }
    for (const message of data.inbox) delete message.drained_at;
    const response = await restore(JSON.stringify(data), target.baseUrl);
    assert.equal(response.status, 200, await response.text());
    assert.equal(target.db.raw.prepare("SELECT val FROM kernel_meta WHERE key='deleted_issue_max'").get()?.val, '10');
    assert.equal(target.db.raw.prepare('SELECT 1 FROM inbox WHERE drained_at IS NULL').get(), undefined);
    assert.equal(target.db.raw.prepare('SELECT notify_at FROM issues').get()?.notify_at, 0);
  });
  await t.test('online restore arms due revisits without a restart or idle sweep', async () => {
    const target = await startRestoreTarget(t);
    const data = JSON.parse(backup);
    Object.assign(data.issues[1], { defer_until: Date.now() + 100, assignee_id: 'root' });
    const response = await restore(JSON.stringify(data), target.baseUrl);
    assert.equal(response.status, 200, await response.text());
    await waitFor(() => !!target.db.raw.prepare("SELECT 1 FROM inbox WHERE kind='issue.revisit' AND ref_id='I2'").get(), 3000);
  });
});

test('DELETE /api/inbox/:seq clears pending owner_signal in /api/issues/:id and /api/sync and allocates Q2 next', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i4825-gw-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const stateDbPath = path.join(dir, 'state.db');
  const socketPath = path.join(dir, 'kernel.sock');
  const db = openKernelDb(stateDbPath);
  t.after(() => db.close());
  db.raw.prepare("INSERT INTO actors(id,kind,name,work_dir,updated_at) VALUES ('root','root','root',?,1)").run(dir);
  const kernel = new KernelServer(db, { socketPath, groupCommitMs: 1 });
  await kernel.start();
  t.after(() => kernel.close());
  const gateway = new GatewayServer({
    host: '127.0.0.1', port: 0, stateDbPath, socketPath, tracesDir: path.join(dir, 'traces'),
    requireAuth: true, authPassphrase: 'test-owner-passphrase',
  });
  const { url } = await gateway.start();
  t.after(() => gateway.close());
  const headers = { Authorization: 'Bearer test-owner-passphrase' };
  const client = new KernelClient(socketPath);
  await client.connect();
  t.after(() => client.close());

  await client.request({ op: 'issue.create', issue: { id: 'I1', num: 1, title: 'release', status: 'todo', assigneeId: 'root' } });
  const q1 = await client.request<{ inboxSeq: number; syncSeq: number }>({
    op: 'inbox.post',
    message: { targetActorId: 'user', senderId: 'root', kind: 'issue_say', refId: 'I1', needsReply: true, payload: { text: '周五上线？' } },
  });

  const beforeDetail = await (await fetch(`${url}/api/issues/I1`, { headers })).json();
  assert.equal(beforeDetail.issue.ownerSignal, 'needs_decision');
  assert.equal(beforeDetail.issue.openRequestCount, 1);

  const cursorBeforeDelete = q1.syncSeq;
  const delRes = await fetch(`${url}/api/inbox/${q1.inboxSeq}?confirm=true`, { method: 'DELETE', headers });
  assert.equal(delRes.status, 200, await delRes.text());

  const railAfter = await (await fetch(`${url}/api/issues/owner-rail`, { headers })).json();
  assert.equal(railAfter.counts.pendingNeedsReply, 0);

  const afterDetail = await (await fetch(`${url}/api/issues/I1`, { headers })).json();
  assert.equal(afterDetail.issue.ownerSignal, 'quiet');
  assert.equal(afterDetail.issue.openRequestCount ?? 0, 0);

  const syncAfter = await (await fetch(`${url}/api/sync?since=${cursorBeforeDelete}`, { headers })).json();
  const issueSync = syncAfter.actions.filter((a: { entityType: string; entityId: string; op: string }) =>
    a.entityType === 'issue' && a.entityId === 'I1' && a.op === 'upsert');
  assert.ok(issueSync.length >= 1, 'expected /api/sync to push refreshed I1 summary after deleting Q1');
  assert.equal(issueSync[issueSync.length - 1].payload.ownerSignal, 'quiet');
  assert.equal(issueSync[issueSync.length - 1].payload.openRequestCount ?? 0, 0);

  await client.request({
    op: 'inbox.post',
    message: { targetActorId: 'user', senderId: 'root', kind: 'issue_say', refId: 'I1', needsReply: true, payload: { text: '是否发布英文版？' } },
  });
  const railAfterQ2 = await (await fetch(`${url}/api/issues/owner-rail`, { headers })).json();
  assert.equal(railAfterQ2.pending[0]?.openRequests[0]?.requestRef, 'Q2');
});

test('POST /api/workspace/reset enforces auth, CSRF, confirm, active-task guard, rollback safety, and enables immediate backup restore', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-reset-'));
  const work = path.join(dir, 'project');
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-reset-outside-'));
  fs.mkdirSync(work, { recursive: true });
  fs.writeFileSync(path.join(work, 'README.md'), 'keep user code');
  fs.writeFileSync(path.join(outside, 'keep.txt'), 'safe');
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  });

  const stateDbPath = path.join(dir, 'state.db');
  const socketPath = path.join(dir, 'kernel.sock');
  const tracesDir = path.join(dir, 'traces');
  const vaultDir = path.join(dir, 'vault');
  const uploadsDir = path.join(dir, 'uploads');
  const env = {
    HOME: dir,
    LEAF_DATA_DIR: dir,
    LEAF_STATE_DB: stateDbPath,
    LEAF_TRACES_DIR: tracesDir,
    LEAF_KERNEL_SOCK: socketPath,
    LEAF_KERNEL_SOCKET: socketPath,
  };
  const db = openKernelDb(stateDbPath, { env });
  t.after(() => db.close());
  db.raw.prepare("INSERT INTO actors(id,kind,name,work_dir,model,spent_cents,updated_at) VALUES ('root','root','Leaf',?,'test-model',42,1)").run(work);
  db.raw.prepare("INSERT INTO actors(id,kind,name,parent_id,status,work_dir,spent_cents,updated_at) VALUES ('w1','worker','Worker 1','root','idle',?,18,1)").run(work);

  const kernel = new KernelServer(db, { socketPath, groupCommitMs: 1, tracesDir, env });
  await kernel.start();
  t.after(() => kernel.close());

  const gateway = new GatewayServer({
    host: '127.0.0.1',
    port: 0,
    stateDbPath,
    socketPath,
    tracesDir,
    uploadsDir,
    workFileRoots: [work],
    env,
    requireAuth: true,
    ssePollMs: 60_000, sseHeartbeatMs: 60_000,
    authPassphrase: 'owner-reset-passphrase',
    editorToken: 'editor-token',
  });
  const { url } = await gateway.start();
  t.after(() => gateway.close());

  const headers = { Authorization: 'Bearer owner-reset-passphrase' };
  const upload = async (endpoint: string, body: Buffer, mime: string) => {
    const res = await fetch(`${url}/api/${endpoint}`, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': mime },
      body,
    });
    assert.equal(res.status, 200);
    return (await res.json()).url as string;
  };
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aZYoAAAAASUVORK5CYII=', 'base64');
  const imageUrl = await upload('images', png, 'image/png');
  const docUrl = await upload('files?name=spec.txt', Buffer.from('reset spec'), 'text/plain');
  const legacy = path.join(dir, 'attachments', 'old.png');
  fs.mkdirSync(path.dirname(legacy));
  fs.writeFileSync(legacy, png);
  const overview = path.join(work, 'deliverables/overview.html');
  const quarterly = path.join(work, 'deliverables/reports/q4.md');
  const unrelated = path.join(work, 'deliverables/reports/keep.txt');
  fs.mkdirSync(path.dirname(quarterly), { recursive: true });
  fs.writeFileSync(overview, '<h1>Overview</h1>');
  fs.writeFileSync(quarterly, '# Q4');
  fs.writeFileSync(unrelated, 'not a backup report');

  const html = '<!doctype html><h1>Reset Roundtrip</h1>';
  const reportRel = 'deliverables/I1/report.html';
  fs.mkdirSync(path.join(work, 'deliverables/I1'), { recursive: true });
  fs.writeFileSync(path.join(work, reportRel), html);

  const feishuVaultDir = path.join(vaultDir, 'feishu', 'cli_test_app');
  const feishuOwnerFile = path.join(feishuVaultDir, 'owner.json');
  const feishuTokenFile = path.join(feishuVaultDir, 'pairing.token');
  fs.mkdirSync(feishuVaultDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(feishuOwnerFile, '{"ownerOpenId":"ou_1","chatId":"oc_1"}', { mode: 0o600 });
  fs.writeFileSync(feishuTokenFile, 'abcdef0123456789abcdef0123456789\n', { mode: 0o600 });

  fs.mkdirSync(tracesDir, { recursive: true });
  const traceJsonl = path.join(tracesDir, 'root-history.jsonl');
  const outsideTrace = path.join(outside, 'keep.jsonl');
  const traceSymlink = path.join(tracesDir, 'link-outside.jsonl');
  fs.writeFileSync(traceJsonl, '{"text":"plaintext trace"}\n');
  fs.writeFileSync(outsideTrace, '{"outside":true}\n');
  fs.symlinkSync(outsideTrace, traceSymlink);

  db.raw.exec(`
    INSERT INTO issues(id,num,title,body,created_at,updated_at,owner_exposed_at) VALUES
      ('I1',1,'Reset me','needlebody ![[${reportRel}|Report]] ![[deliverables/overview.html]] ![[deliverables/reports/q4.md]]',1,1,1);
    INSERT INTO inbox(target_actor_id,sender_id,kind,ref_id,payload,deliver_at,created_at) VALUES
      ('root','user','message','I1','{"text":"hello [spec](${docUrl})","images":["${imageUrl}"],"attachments":["/api/attachments/old.png"]}',1,1),
      ('user','root','message','I1','{"text":"done ![[${reportRel}|Report]]"}',2,2);
    INSERT INTO messages_meta(id,actor_id,role,kind,summary,created_at,meta) VALUES
      ('m1','root','assistant','message','needlesummary',3,'{"to":"user","issue":"I1"}'),
      ('mem1','root','system','note','stay concise',1,'{"systemPin":true,"scope":"global","topic":"pref","content":"stay concise"}');
    INSERT INTO deliverables(source_kind,source_id,file_n,file_path,file_name,file_format,file_role,message_id,from_actor,at,title,human_exposed_at)
      VALUES ('issue','I1',1,'${reportRel}','report.html','html','deliverable','m1','root',3,'Reset Report',3);
    INSERT INTO api_spend(accounting_id,actor_id,cost_microcents,cost_cents,remainder,created_at,meta)
      VALUES ('acct-i1','root',42000000,42,0,3,'{"issueId":"I1","billingMode":"billed"}');
    INSERT INTO provider_spend_accounting(accounting_id,actor_id,turn_id,lease_epoch,kind,cost_cents,input_tokens,output_tokens,created_at)
      VALUES ('acct-i1','root','t-i1',1,'main',42,100,50,3);
    INSERT INTO worktree_leases(lease_id,node_id,actor_id,turn_id,worktree_path,branch,lease_epoch,status,acquired_at,heartbeat_at,expires_at,released_at)
      VALUES ('lease-i1','local','w1','t-i1','/tmp/wt-i1','leaf/w1',1,'released',1,2,3,2);
    INSERT INTO issues_fts_v2(rowid,body) SELECT rowid,body FROM issues;
    INSERT INTO messages_meta_fts_v2(rowid,text) SELECT rowid,summary FROM messages_meta;
  `);

  // Prime /api/monitor/spend?window=all cache before reset to verify post-reset cache invalidation.
  const spendBefore = await (await fetch(`${url}/api/monitor/spend?window=all`, { headers })).json();
  assert.equal(spendBefore.billedCostCents, 42);
  assert.ok(spendBefore.byIssue.some((it: { issueId: string }) => it.issueId === 'I1'));

  const localPath = path.join(dir, 'attachments', 'om_合同.pdf');
  fs.writeFileSync(localPath, 'contract');
  const livePath = path.join(dir, 'attachments', 'om_附件.pdf');
  fs.writeFileSync(livePath, 'live');
  const sha256 = createHash('sha256').update('live').digest('hex');
  const liveUrl = '/api/attachments/' + encodeURIComponent(path.basename(livePath)) + '?download=' + sha256;
  const link = '[file: 附件.pdf](' + liveUrl + ')';
  db.raw.prepare("UPDATE messages_meta SET summary = summary || ? WHERE id = 'm1'").run(' ' + link);
  const combined = '合同कि.png';
  const raw = '/api/attachments/' + combined;
  const encoded = '/api/attachments/' + encodeURIComponent(combined);
  fs.writeFileSync(path.join(dir, 'attachments', combined), png);
  db.raw.prepare("INSERT INTO inbox(target_actor_id,sender_id,kind,payload,deliver_at,created_at) VALUES ('root','im:feishu:test','user_message',?,1,1)")
    .run(JSON.stringify({
      text: link + ' [file: 合同.pdf] (' + localPath + ') ![a](' + raw + ') ![b](' + encoded + ')',
      attachments: [
        { localPath, name: '合同.pdf', kind: 'file', sha256: createHash('sha256').update('contract').digest('hex') },
        { localPath: livePath, name: '附件.pdf', kind: 'file', sha256, url: liveUrl },
      ],
    }));

  // Export backup before resetting so we can verify reset -> immediate import round-trip.
  const backup = await (await fetch(`${url}/api/workspace/export?attachments=true`, { headers })).json();
  assert.equal(backup.attachmentsComplete, true);
  assert.equal(backup.issues.length, 1);
  assert.equal(backup.attachments.length, 6);
  const imFile = backup.attachments.find(a => a.name === '合同.pdf');
  const liveFile = backup.attachments.find(a => a.name === '附件.pdf');
  assert.match(liveFile.url, /^\/api\/files\/im-[a-f0-9]{64}$/);
  assert.match(imFile.url, /^\/api\/files\//);
  assert.deepEqual(backup.inbox.at(-1).attachmentUrls, [liveFile.url, imFile.url, encoded]);
  assert.ok(backup.messages[0].summary.includes('[file: 附件.pdf](' + liveFile.url + ')'));
  assert.ok(!JSON.stringify(backup).includes(liveUrl));
  assert.ok(!JSON.stringify(backup).includes(localPath));
  assert.deepEqual(backup.reportFiles.map((row: { path: string }) => row.path).sort(),
    [reportRel, 'deliverables/overview.html', 'deliverables/reports/q4.md']);

  // Add a symlinked deliverables/I2 directory to verify reset unlinks only the symlink and never touches outside.
  fs.symlinkSync(outside, path.join(work, 'deliverables/I2'), 'dir');

  // Importing into non-empty workspace conflicts with 409.
  const conflictImport = await fetch(`${url}/api/workspace/import`, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify(backup),
  });
  assert.equal(conflictImport.status, 409);

  // Auth, CSRF, and explicit confirm gates.
  assert.equal((await fetch(`${url}/api/workspace/reset?confirm=true`, {
    method: 'POST',
    headers: { Authorization: 'Bearer editor-token', 'Content-Type': 'application/json' },
    body: JSON.stringify({ confirm: true }),
  })).status, 403);
  assert.equal((await fetch(`${url}/api/workspace/reset?confirm=true`, {
    method: 'POST',
    headers: { ...headers, Origin: 'https://evil.invalid', 'Content-Type': 'application/json' },
    body: JSON.stringify({ confirm: true }),
  })).status, 403);
  assert.equal((await fetch(`${url}/api/workspace/reset`, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ confirm: true }),
  })).status, 400);
  assert.equal((await fetch(`${url}/api/workspace/reset?confirm=true`, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ confirm: false }),
  })).status, 400);

  const callReset = () => fetch(`${url}/api/workspace/reset?confirm=true`, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ confirm: true }),
  });

  // Active turn must block reset fail-closed (409 RESET_BUSY) without touching data/files.
  const client = new KernelClient(socketPath);
  await client.connect();
  t.after(() => client.close());
  const { leaseEpoch } = await client.request<{ leaseEpoch: number }>({ op: 'turn.acquire', actorId: 'root', turnId: 't-active' });
  const busyRes = await callReset();
  assert.equal(busyRes.status, 409);
  assert.equal((await busyRes.json()).code, 'RESET_BUSY');
  assert.equal(fs.existsSync(path.join(work, reportRel)), true);
  await client.request({ op: 'turn.release', actorId: 'root', turnId: 't-active', leaseEpoch });

  // Rollback safety: a deferred constraint failure restores all staged files intact.
  db.raw.exec(`
    CREATE TABLE reject_reset(id TEXT REFERENCES issues(id) DEFERRABLE INITIALLY DEFERRED);
    CREATE TEMP TRIGGER trg_reject_reset AFTER DELETE ON issues BEGIN INSERT INTO reject_reset VALUES (old.id); END;
  `);
  const failedReset = await callReset();
  assert.ok(failedReset.status >= 400);
  assert.equal(fs.readFileSync(path.join(work, reportRel), 'utf8'), html);
  assert.equal(fs.readFileSync(overview, 'utf8'), '<h1>Overview</h1>');
  assert.equal(fs.readFileSync(quarterly, 'utf8'), '# Q4');
  assert.deepEqual(fs.readFileSync(legacy), png);
  assert.equal(db.raw.prepare('SELECT count(*) AS n FROM issues').get()?.n, 1);
  db.raw.exec('DROP TRIGGER trg_reject_reset; DROP TABLE reject_reset');

  // Successful reset clears history, files, vault secrets, and non-root actors while preserving root & user code.
  const bootstrap = async () => (await fetch(`${url}/api/bootstrap`, { headers })).json();
  const streams = async ({ seq, dbEpoch }: { seq: number; dbEpoch: string }) => {
    const responses = await Promise.all([`sync/stream?since=${seq}&dbEpoch=${dbEpoch}&batch=1`, `sync/stream?since=${seq}`].map(
      route => fetch(`${url}/api/${route}`, { headers, signal: AbortSignal.timeout(5000) })));
    return async (next: string) => {
      assert.notEqual(next, dbEpoch);
      for (const [i, response] of responses.entries()) {
        assert.equal(response.status, 200);
        const frames = [...(await response.text()).matchAll(/^event: db_epoch\ndata: (.+)$/gm)];
        assert.deepEqual(frames.map(m => JSON.parse(m[1]!).dbEpoch), i === 0 ? [dbEpoch, next] : [next]);
      }
    };
  };
  const checkReset = await streams(await bootstrap());
  const okReset = await callReset();
  const resetBody = await okReset.text();
  assert.equal(okReset.status, 200, resetBody);
  const resetJson = JSON.parse(resetBody);
  assert.equal(resetJson.ok, true);
  assert.equal(resetJson.issues, 1);
  assert.equal(resetJson.messages, 5);

  const empty = await bootstrap();
  assert.equal(resetJson.dbEpoch, empty.dbEpoch);
  await checkReset(empty.dbEpoch);
  const checkRestore = await streams(empty);
  for (const table of ['issues', 'inbox', 'messages_meta', 'deliverables', 'api_spend', 'provider_spend_accounting', 'worktree_leases']) {
    assert.equal(db.raw.prepare(`SELECT 1 FROM ${table} LIMIT 1`).get(), undefined, `${table} should be empty`);
  }
  assert.equal(db.raw.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'memories'`).get(), undefined);
  assert.deepEqual(
    db.raw.prepare('SELECT id, kind, work_dir, model, status, spent_cents FROM actors').all().map(row => ({ ...row })),
    [{ id: 'root', kind: 'root', work_dir: work, model: 'test-model', status: 'idle', spent_cents: 0 }],
  );
  assert.equal(fs.existsSync(path.join(work, reportRel)), false);
  for (const file of [overview, quarterly, legacy]) assert.equal(fs.existsSync(file), false);
  assert.equal(fs.readFileSync(unrelated, 'utf8'), 'not a backup report');
  assert.equal(fs.existsSync(path.join(work, 'deliverables/I2')), false);
  assert.equal(fs.readFileSync(path.join(outside, 'keep.txt'), 'utf8'), 'safe');
  assert.equal(fs.readFileSync(path.join(work, 'README.md'), 'utf8'), 'keep user code');
  assert.deepEqual(fs.readdirSync(vaultDir), ['feishu']);
  assert.equal(fs.readFileSync(feishuOwnerFile, 'utf8'), '{"ownerOpenId":"ou_1","chatId":"oc_1"}');
  assert.equal(fs.readFileSync(feishuTokenFile, 'utf8'), 'abcdef0123456789abcdef0123456789\n');
  assert.equal(fs.existsSync(traceJsonl), false);
  assert.equal(fs.readFileSync(outsideTrace, 'utf8'), '{"outside":true}\n');
  assert.ok(fs.lstatSync(traceSymlink).isSymbolicLink());
  const spendAfter = await (await fetch(`${url}/api/monitor/spend?window=all`, { headers })).json();
  assert.equal(spendAfter.billedCostCents, 0);
  assert.equal(spendAfter.lifetimeSpentCents, 0);
  assert.deepEqual(spendAfter.byIssue, []);
  assert.doesNotMatch(await (await fetch(`${url}/api/search?q=needlebody`, { headers })).text(), /needlebody/);

  assert.equal(fs.existsSync(localPath), false);
  // Legacy exports may have duplicated the very same target under a raw URL.
  const duplicate = { ...backup.attachments.find(a => a.url === encoded), url: raw };
  const different = Buffer.concat([png, Buffer.of(1)]);
  const conflict = { ...duplicate, size: different.length, base64: different.toString('base64'),
    sha256: createHash('sha256').update(different).digest('hex') };
  const bad = await fetch(url + '/api/workspace/import', {
    method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...backup, attachments: [...backup.attachments, conflict] }),
  });
  assert.equal(bad.status, 409);
  backup.attachments.push(duplicate);
  backup.inbox.at(-1).attachmentUrls.push(raw);

  // Immediate backup restore succeeds with ZERO conflicts (both DB and previously existing file paths).
  const restored = await fetch(`${url}/api/workspace/import`, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify(backup),
  });
  assert.equal(restored.status, 200, await restored.text());
  await checkRestore((await bootstrap()).dbEpoch);
  const restoredSpend = await (await fetch(`${url}/api/monitor/spend?window=all`, { headers })).json();
  assert.equal(restoredSpend.billedCostCents, spendBefore.billedCostCents);
  const stale = await fetchJson(`${url}/api/issues/I1?confirm=true&dbEpoch=${empty.dbEpoch}`, { method: 'DELETE', headers });
  assert.equal(stale.status, 409, stale.raw);
  assert.equal(stale.body.code, 'DB_EPOCH_MISMATCH');
  assert.equal(fs.readFileSync(overview, 'utf8'), '<h1>Overview</h1>');
  assert.equal(fs.readFileSync(quarterly, 'utf8'), '# Q4');
  assert.deepEqual(fs.readFileSync(legacy), png);
  assert.equal(await (await fetch(`${url}/api/deliverables/${encodeURIComponent(reportRel)}/1/raw`, { headers })).text(), html);
  assert.deepEqual(Buffer.from(await (await fetch(`${url}${imageUrl}`, { headers })).arrayBuffer()), png);
  assert.equal(await (await fetch(`${url}${docUrl}`, { headers })).text(), 'reset spec');

  const message = db.raw.prepare("SELECT payload FROM inbox WHERE sender_id='im:feishu:test'").get();
  const payload = JSON.parse(String(message?.payload));
  assert.ok(payload.text.includes('[file: 合同.pdf](' + imFile.url + ')'));
  assert.ok(payload.text.includes('[file: 附件.pdf](' + liveFile.url + ')'));
  assert.deepEqual(payload.files, [liveFile.url, imFile.url]);
  assert.deepEqual(payload.attachments, [encoded]);
  assert.equal(await (await fetch(url + imFile.url, { headers })).text(), 'contract');
  assert.equal(await (await fetch(url + liveFile.url, { headers })).text(), 'live');
  assert.deepEqual(Buffer.from(await (await fetch(url + encoded, { headers })).arrayBuffer()), png);
  const again = await (await fetch(url + '/api/workspace/export?attachments=true', { headers })).json();
  assert.equal(again.attachmentsComplete, true);
  assert.equal(again.attachments.length, 6);

  // Resetting again lets a fresh session start cleanly at I1 without stale spend cache bleed.
  assert.equal((await callReset()).status, 200);
  db.raw.exec(`
    INSERT INTO api_spend(accounting_id,actor_id,cost_microcents,cost_cents,remainder,created_at,meta)
      VALUES ('acct-post','root',3000000,3,0,${Date.now()},'{"billingMode":"billed"}');
  `);
  const spendPostReset = await (await fetch(`${url}/api/monitor/spend?window=all`, { headers })).json();
  assert.equal(spendPostReset.billedCostCents, 3);
  await client.request({ op: 'issue.create', issue: { title: 'Fresh start' } });
  assert.equal(db.raw.prepare("SELECT id FROM issues WHERE title='Fresh start'").get()?.id, 'I1');
});

test('repeated workspace resets discard live and RetentionGc spend history across restart', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-spend-gc-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const now = Date.now();
  const stack = await startGatewayStack({
    dir,
    createWorkDir: true,
    seed: (db, paths) => {
      const insert = db.raw.prepare(`
        INSERT INTO actors
          (id, kind, name, parent_id, project_id, status, model, work_dir, spent_cents, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, 'test-model', ?, ?, ?)
      `);
      insert.run('root', 'root', 'Root', null, null, 'idle', paths.workDir, 0, now);
      insert.run('project-spend-gc', 'worker', 'Budget group', 'root', null, 'idle', paths.workDir, 0, now);
      insert.run('worker-live-spend-gc', 'worker', 'Live worker', 'root', 'project-spend-gc', 'idle', paths.workDir, 18, now);
      insert.run('worker-reaped-spend-gc', 'worker', 'Reaped worker', 'root', 'project-spend-gc', 'closed', paths.workDir, 77, now - 10_000);
    },
    gatewayOptions: { requireAuth: false },
    kernelOptions: { idleSweepIntervalMs: 0 },
  });
  t.after(() => stack.cleanup());

  const gc = new RetentionGc(stack.db, { terminalWorkerTtlMs: 1, workerBatchLimit: 10 });
  assert.deepEqual(gc.reapIdleWorkersInTx(now + 10_000).deletedWorkerIds, ['worker-reaped-spend-gc']);
  assert.deepEqual(
    stack.db.raw.prepare('SELECT actor_id, project_id, spent_cents FROM actor_spend_tombstones').all()
      .map(row => ({ ...row })),
    [{ actor_id: 'worker-reaped-spend-gc', project_id: 'project-spend-gc', spent_cents: 77 }],
  );

  const readSpend = async () => {
    const response = await fetch(`${stack.baseUrl}/api/monitor/spend?window=all`);
    assert.equal(response.status, 200);
    return response.json() as Promise<{ lifetimeSpentCents: number }>;
  };
  assert.equal((await readSpend()).lifetimeSpentCents, 95);

  const reset = async () => {
    const response = await fetch(`${stack.baseUrl}/api/workspace/reset?confirm=true`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ confirm: true }),
    });
    assert.equal(response.status, 200, await response.text());
  };
  await reset();
  assert.equal(stack.db.raw.prepare('SELECT count(*) AS n FROM actor_spend_tombstones').get()?.n, 0);
  assert.equal((await readSpend()).lifetimeSpentCents, 0);

  await reset();
  assert.equal(stack.db.raw.prepare('SELECT count(*) AS n FROM actor_spend_tombstones').get()?.n, 0);
  // A full restore into the now-empty history must also discard any stale
  // tombstones left by a prior epoch before importing the root actor.
  const backup = await (await fetch(`${stack.baseUrl}/api/workspace/export?attachments=true`)).text();
  stack.db.raw.prepare(`
    INSERT INTO actor_spend_tombstones(actor_id, project_id, spent_cents, deleted_at)
    VALUES ('stale-spend-gc', 'project-spend-gc', 33, ?)
  `).run(Date.now());
  const restored = await fetch(`${stack.baseUrl}/api/workspace/import`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: backup,
  });
  assert.equal(restored.status, 200, await restored.text());
  assert.equal(stack.db.raw.prepare('SELECT count(*) AS n FROM actor_spend_tombstones').get()?.n, 0);
  await stack.cleanup();

  const restarted = await startGatewayStack({ dir, createWorkDir: true, gatewayOptions: { requireAuth: false } });
  t.after(() => restarted.cleanup());
  assert.equal((await (async () => {
    const response = await fetch(`${restarted.baseUrl}/api/monitor/spend?window=all`);
    assert.equal(response.status, 200);
    return (await response.json() as { lifetimeSpentCents: number }).lifetimeSpentCents;
  })()), 0);
});

test('GET /api/workspace/export?format=markdown redacts credentials, emits target-actor anchors, excludes timers, and includes issue discussions', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-gw-md-export-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const stripeKey = ['sk', 'live', '9876543210fedcba98765432'].join('_');
  const githubKey = ['ghp', 'abcdef1234567890abcd'].join('_');

  const stack = await startGatewayStack({
    dir,
    createWorkDir: true,
    seed: (db, paths) => {
      db.raw.prepare("INSERT INTO actors(id,kind,name,work_dir,updated_at) VALUES ('root','root','Leaf',?,1)").run(paths.workDir);
      db.raw.prepare("INSERT INTO issues(id,num,title,body,status,created_at,updated_at) VALUES ('I1',1,?,?,'doing',100,100)")
        .run(`Secret ${stripeKey}`, `Body with ${githubKey}`);
      const ins = db.raw.prepare(
        `INSERT INTO inbox(target_actor_id,sender_id,kind,ref_id,payload,deliver_at,created_at) VALUES (?,?,?,?,?,?,?)`,
      );
      ins.run('root', 'user', 'user_message', null, JSON.stringify({ text: `Hello ${stripeKey}` }), 10, 10);
      ins.run('root', 'root', 'timer', null, JSON.stringify({ text: 'internal-gw-timer' }), 15, 15);
      ins.run('user', 'root', 'message', null, JSON.stringify({ text: 'Ack from root' }), 20, 20);
      ins.run('user', 'root', 'issue.request', 'I1', JSON.stringify({ text: `Confirm ${githubKey}` }), 30, 30);
      ins.run('root', 'user', 'issue.comment', 'I1', JSON.stringify({ text: 'Looks good' }), 40, 40);
    },
    gatewayOptions: { requireAuth: false },
    kernelOptions: { idleSweepIntervalMs: 0 },
  });
  t.after(() => stack.cleanup());

  const fullRes = await fetch(`${stack.baseUrl}/api/workspace/export?format=markdown`);
  assert.equal(fullRes.status, 200);
  const fullMd = await fullRes.text();
  assert.match(fullMd, /\[inbox:root:1\]/);
  assert.match(fullMd, /\[inbox:user:3\]/);
  assert.match(fullMd, /\[inbox:user:4\]/);
  assert.match(fullMd, /\[inbox:root:5\]/);
  assert.doesNotMatch(fullMd, /internal-gw-timer/);
  assert.match(fullMd, /Confirm \[REDACTED\]/);
  assert.match(fullMd, /Looks good/);
  assert.equal(fullMd.includes(stripeKey), false);
  assert.equal(fullMd.includes(githubKey), false);

  const issueRes = await fetch(`${stack.baseUrl}/api/workspace/export?format=markdown&issue=I1`);
  assert.equal(issueRes.status, 200);
  const issueMd = await issueRes.text();
  assert.match(issueMd, /^## I1 · Secret \[REDACTED\]$/m);
  assert.match(issueMd, /\[inbox:user:4\]/);
  assert.match(issueMd, /\[inbox:root:5\]/);
  assert.match(issueMd, /Confirm \[REDACTED\]/);
  assert.match(issueMd, /Looks good/);
  assert.equal(issueMd.includes(stripeKey), false);
  assert.equal(issueMd.includes(githubKey), false);
});
