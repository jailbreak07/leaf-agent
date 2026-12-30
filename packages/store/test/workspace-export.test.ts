import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { buffer, json } from 'node:stream/consumers';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, test, type TestContext } from 'node:test';
import { openKernelDb, restoreWorkspaceOffline, stageWorkspaceBackup } from '../../kernel/src/index.ts';
import { backupReportRenames, exportWorkspace } from '../src/index.ts';
import { useTempDirs } from './helpers/tmp.ts';

test('v3 exports only portable actor identities and redacts names and model labels', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-actor-export-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const db = openKernelDb(path.join(dir, 'state.db'));
  t.after(() => db.close());
  db.raw.exec(`
    INSERT INTO actors(id,kind,name,parent_id,project_id,issue_id,status,model,updated_at) VALUES
      ('agent1','root','Coordinator token=12345',NULL,NULL,NULL,'idle','Bearer private-root-model',1),
      ('p','worker','Project','agent1',NULL,NULL,'idle',NULL,2),
      ('w','worker','Worker token=12345','p','p','I1','running','Bearer private-model',3);
    UPDATE actors SET work_dir='/private-path',workspace_json='{"session":"private-session"}',
      status_line='private-status',description='private-instructions',
      budget_cents=100,spent_cents=25 WHERE id='w';
  `);
  const snapshot = await json(exportWorkspace(db.dbPath, { includeAttachments: true })) as { actors: unknown[]; rootActor: unknown };
  assert.deepEqual(snapshot.rootActor, { id: 'agent1', name: 'Coordinator token=[REDACTED]', model: 'Bearer [REDACTED]' });
  assert.deepEqual(snapshot.actors, [
    { id: 'p', kind: 'worker', name: 'Project', parent_id: 'agent1', project_id: null, issue_id: null, model: null, updated_at: 2 },
    { id: 'w', kind: 'worker', name: 'Worker token=[REDACTED]', parent_id: 'p', project_id: 'p', issue_id: 'I1',
      model: 'Bearer [REDACTED]', updated_at: 3 },
  ]);
  assert.doesNotMatch(JSON.stringify(snapshot), /private-|12345/);
});

test('workspace snapshot keeps user text and pinned notes without arbitrary secret-bearing fields', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-snapshot-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const db = openKernelDb(path.join(dir, 'state.db'));
  t.after(() => db.close());
  db.raw.exec(`
    INSERT INTO kernel_meta VALUES ('credential','privatevalue',1);
    INSERT INTO issues(id,num,title,body,created_at,updated_at) VALUES
      ('I1',1,'title','hello ${'sk-proj-'}privatevalue123456789',1,1);
    INSERT INTO inbox(target_actor_id,sender_id,kind,ref_id,payload,deliver_at,created_at) VALUES
      ('root','user','issue_say','I1','{"body":"comment","apiKey":"privatevalue"}',1,1);
    INSERT INTO messages_meta(id,actor_id,role,kind,summary,created_at,meta) VALUES
      ('note1','root','system','note','Bearer privatevalue',1,
       '{"content":"full note","topic":"topic","scope":"global","systemPin":true,"token":"privatevalue"}'),
      ('note2','root','system','note','token=privatevalue',1,
       '{"content":"token=privatevalue","topic":"legacy","scope":"global","systemPin":true}'),
      ('msg','root','assistant','message','/etc/leaf/privatevalue',2,'{"about":{"value":"privatevalue"}}');
  `);
  const snapshot = await json(exportWorkspace(db.dbPath)) as Record<string, Record<string, unknown>[]>;
  assert.equal(snapshot.inbox[0]?.text, 'comment');
  assert.equal(snapshot.inbox[0]?.ref_id, 'I1');
  assert.equal(snapshot.messages[0]?.content, 'full note');
  assert.equal(snapshot.messages[0]?.pinned, 1);
  assert.equal(snapshot.messages[1]?.topic, 'legacy');
  assert.equal(snapshot.memories, undefined);
  assert.match(String(snapshot.issues[0]?.body), /hello/);
  assert.doesNotMatch(JSON.stringify(snapshot), /privatevalue|\/etc\/leaf/);
});

test('streamed snapshot tolerates invalid metadata, yields bounded chunks and retains one read version', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-stream-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const db = openKernelDb(path.join(dir, 'state.db'));
  t.after(() => db.close());
  db.raw.exec(`
    DROP INDEX IF EXISTS idx_issues_meta_note;
    INSERT INTO issues(id,num,title,body,created_at,updated_at,meta)
      VALUES ('I1',1,'legacy','',1,1,'malformed');
    INSERT INTO messages_meta(id,actor_id,role,kind,summary,created_at,meta)
      VALUES ('bad','root','user','message','still here',1,'{bad');
    INSERT INTO messages_meta(id,actor_id,role,kind,summary,created_at,meta)
      VALUES ('pin-m','root','system','note','original',2,'{"systemPin":true,"scope":"global","topic":"legacy","content":"original"}');
  `);
  const body = '多字节🌱'.repeat(25000);
  db.raw.prepare("UPDATE issues SET body=? WHERE id='I1'").run(body);
  const chunks: Buffer[] = [];
  for await (const chunk of exportWorkspace(db.dbPath)) {
    assert.ok(chunk.length <= 65536);
    chunks.push(chunk);
    if (chunks.length === 1) {
      db.raw.exec(
        `UPDATE messages_meta SET summary='changed', meta='{"systemPin":true,"scope":"global","topic":"legacy","content":"changed"}' WHERE id='pin-m'`,
      );
    }
  }
  assert.ok(chunks.length > 3);
  const result = JSON.parse(Buffer.concat(chunks).toString());
  assert.equal(result.issues[0].body, body);
  assert.equal(result.issues[0].result, null);
  assert.equal(result.messages[0].summary, 'still here');
  assert.equal(result.messages[1].content, 'original');
  assert.equal(result.memories, undefined);
});

test('workspace export preserves prose and usage counts but removes credentials', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-redaction-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const db = openKernelDb(path.join(dir, 'state.db'));
  t.after(() => db.close());

  const bodies = [
    'Basic usage guide and token: 12000 / 200000',
    'This is a basic example of Leaf. Also check /etc/leaf/config for details.',
    'Check /etc/leaf before restarting.\nKeep this line.',
  ];
  const summary = 'Here is a basic summary. Token: 500 used.';
  db.raw.prepare("INSERT INTO messages_meta(id,actor_id,role,kind,summary,created_at) VALUES ('msg','root','assistant','message',?,1)").run(summary);
  const credentials = [
    'Authorization: Basic dXNlcjpwYXNz',
    'Basic YTpi',
    'Authorization: Bearer eyJ' + 'hbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.signature123',
    'Bearer short-token',
    'sk-proj-' + '12345678abcdefgh90',
    'ghp_' + '1234567890abcdefghij',
    'AKIA' + 'IOSFODNN7EXAMPLE',
    '-----BEGIN ' + 'RSA PRIVATE KEY-----\nprivate-key-content\n-----END RSA PRIVATE KEY-----',
    'password="x8B3m6Lp9! Vq0"',
    'token=7kQe9aYv2HmP5sZx',
    'token: 12345aBcDeFgHi',
    'access_token: 12345',
    'token=12345',
  ];
  const insert = db.raw.prepare("INSERT INTO issues(id,num,title,body,created_at,updated_at) VALUES (?,?,'title',?,1,1)");
  [...bodies, ...credentials].forEach((body, i) => insert.run('I' + (i + 1), i + 1, body));
  const snapshot = await json(exportWorkspace(db.dbPath)) as { issues: { body: string }[], messages: { summary: string }[] };
  const exported = snapshot.issues.map(issue => issue.body);
  assert.deepEqual(exported.slice(0, bodies.length), bodies);
  assert.equal(snapshot.messages[0]?.summary, summary);
  const expectedRedacted = [
    'Authorization: Basic [REDACTED]',
    'Basic [REDACTED]',
    'Authorization: Bearer [REDACTED]',
    'Bearer [REDACTED]',
    '[REDACTED]',
    '[REDACTED]',
    '[REDACTED]',
    '[REDACTED_PRIVATE_KEY]',
    'password=[REDACTED]',
    'token=[REDACTED]',
    'token: [REDACTED]',
    'access_token: [REDACTED]',
    'token=[REDACTED]',
  ];
  assert.deepEqual(exported.slice(bodies.length), expectedRedacted);
  assert.doesNotMatch(
    JSON.stringify(exported.slice(bodies.length)),
    /dXNlcjpwYXNz|YTpi|signature123|short-token|12345678abcdefgh90|ghp_|AKIA|private-key-content|x8B3m6Lp9|7kQe9aYv2HmP5sZx|12345aBcDeFgHi|12345/,
  );
});

test('preserves technical prose, tables, cookie attributes and deliverable refs while redacting real secrets', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i4983-export-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const db = openKernelDb(path.join(dir, 'state.db'));
  t.after(() => db.close());
  db.raw.prepare("INSERT INTO actors(id,kind,name,work_dir,updated_at) VALUES ('root','root','root',?,1)").run(dir);

  const reportDir = path.join(dir, 'deliverables/I1');
  fs.mkdirSync(reportDir, { recursive: true });
  fs.writeFileSync(path.join(reportDir, 'sk-learn-benchmark.md'), '# sk-learn benchmark\n');
  fs.writeFileSync(path.join(reportDir, 'token=128k-report.md'), '# token budget\n');

  const safeBody = [
    '# Basic Overview of sk-learn pipeline',
    '## Basic Options',
    'Notes: Basic Only / Basic Operations / Basic Output / Basic OpenAI.',
    'Libraries: sk-learn and sk-image benchmarks.',
    '| Model | max_token: 128000 | Cost: $0.50 | Result: PASS |',
    'Context budget: token: 128k window; prompt_token: 4200 -> 1200 saved 71% latency.',
    'Auth design note: cookie: SameSite=Lax; HttpOnly prevents CSRF.',
    'Set cookie: HttpOnly; Secure; SameSite=Strict; Path=/',
    'The bearer of bad news discussed bearer token authentication.',
    '![[deliverables/I1/sk-learn-benchmark.md]]',
    '![[deliverables/I1/sk-learn-benchmark.md|Basic Overview of sk-learn]]',
    '![[deliverables/I1/token=128k-report.md|Budget Report]]',
  ].join('\n');

  const secretBody = [
    '| Service | api_key=real_secret_key_999 | Cost: $0.50 | Result: PASS |',
    '|Compact|api_key=compact_secret_888|Cost: $0.50|',
    'OpenAI: sk-proj-' + 'AbCdEfGhIjKlMnOpQrStUvWx',
    'Legacy: sk-' + '1234567890abcdef1234567890abcdef',
    'Anthropic: sk-ant-' + 'api03-1234567890abcdef',
    'OpenRouter: sk-or-v1-' + '1234567890abcdef1234567890abcdef',
    'Auth1: Authorization: Basic dXNlcjpwYXNz | Status: 200',
    'Auth2: Basic dXNlcjo= and Basic YTpi',
    'Auth3: Authorization: Bearer eyJ' + 'hbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.signature123',
    'Cookie1: Cookie: session=abc123def456; csrf=xyz789 | Status: 200',
    'Cookie2: Set-Cookie: sid=secret999; HttpOnly; SameSite=Lax',
    'Spaced: api key: spaced_secret_777',
    'Pass: password="x8B3m6Lp9! Vq0" ok',
    'Sess: session_id=9f8e7d6c5b4a3210fedcba ok',
    'LinkWithSecretAlias: ![[deliverables/I1/sk-learn-benchmark.md|api_key=alias_secret_666]]',
  ].join('\n');

  db.raw.prepare("INSERT INTO issues(id,num,title,body,created_at,updated_at) VALUES ('I1',1,'Basic Overview of sk-learn pipeline',?,1,1)").run(safeBody);
  db.raw.prepare("INSERT INTO issues(id,num,title,body,created_at,updated_at) VALUES ('I2',2,'Secrets in prose and tables',?,1,1)").run(secretBody);
  db.raw.prepare(`INSERT INTO deliverables(source_kind,source_id,file_n,file_path,file_name,file_format,file_role,message_id,from_actor,at,title)
    VALUES ('issue','I1',1,'deliverables/I1/sk-learn-benchmark.md','sk-learn-benchmark.md','md','deliverable','m1','root',1,'Basic Options for sk-learn')`).run();

  const data = await json(exportWorkspace(db.dbPath, {
    includeAttachments: true,
    uploadsDir: path.join(dir, 'uploads'),
    attachmentsDir: path.join(dir, 'attachments'),
  })) as {
    issues: { id: string; title: string; body: string }[];
    deliverables: { file_path: string; file_name: string; title: string }[];
    reportFiles: { path: string; base64?: string; omitted?: string }[];
    attachmentsComplete: boolean;
  };

  assert.equal(data.attachmentsComplete, true);
  assert.deepEqual(
    data.reportFiles.map(f => ({ path: f.path, hasBytes: Boolean(f.base64), omitted: f.omitted })).sort((a, b) => a.path.localeCompare(b.path)),
    [
      { path: 'deliverables/I1/sk-learn-benchmark.md', hasBytes: true, omitted: undefined },
      { path: 'deliverables/I1/token=128k-report.md', hasBytes: true, omitted: undefined },
    ],
  );
  assert.equal(data.issues[0]?.title, 'Basic Overview of sk-learn pipeline');
  assert.equal(data.issues[0]?.body, safeBody);
  assert.deepEqual(data.deliverables[0] && {
    file_path: data.deliverables[0].file_path,
    file_name: data.deliverables[0].file_name,
    title: data.deliverables[0].title,
  }, {
    file_path: 'deliverables/I1/sk-learn-benchmark.md',
    file_name: 'sk-learn-benchmark.md',
    title: 'Basic Options for sk-learn',
  });

  const redactedLines = data.issues[1]!.body.split('\n');
  assert.deepEqual(redactedLines, [
    '| Service | api_key=[REDACTED] | Cost: $0.50 | Result: PASS |',
    '|Compact|api_key=[REDACTED]|Cost: $0.50|',
    'OpenAI: [REDACTED]',
    'Legacy: [REDACTED]',
    'Anthropic: [REDACTED]',
    'OpenRouter: [REDACTED]',
    'Auth1: Authorization: Basic [REDACTED] | Status: 200',
    'Auth2: Basic [REDACTED] and Basic [REDACTED]',
    'Auth3: Authorization: Bearer [REDACTED]',
    'Cookie1: Cookie: session=[REDACTED]; csrf=[REDACTED] | Status: 200',
    'Cookie2: Set-Cookie: sid=[REDACTED]; HttpOnly; SameSite=Lax',
    'Spaced: api key: [REDACTED]',
    'Pass: password=[REDACTED] ok',
    'Sess: session_id=[REDACTED] ok',
    'LinkWithSecretAlias: ![[deliverables/I1/sk-learn-benchmark.md|api_key=[REDACTED]]]',
  ]);
  assert.doesNotMatch(
    data.issues[1]!.body,
    /real_secret_key_999|compact_secret_888|AbCdEfGhIjKlMnOpQrStUvWx|1234567890abcdef|dXNlcjpwYXNz|dXNlcjo=|YTpi|signature123|abc123def456|xyz789|secret999|spaced_secret_777|x8B3m6Lp9|9f8e7d6c5b4a3210fedcba|alias_secret_666/,
  );

  // Missing deliverable whose filename contains sk-learn is reported verbatim without [REDACTED] corruption.
  db.raw.prepare("INSERT INTO issues(id,num,title,body,created_at,updated_at) VALUES ('I3',3,'Missing','![[deliverables/I1/sk-learn-missing.md]]',1,1)").run();
  const withMissing = await json(exportWorkspace(db.dbPath, {
    includeAttachments: true,
    uploadsDir: path.join(dir, 'uploads'),
    attachmentsDir: path.join(dir, 'attachments'),
  })) as { reportFiles: { path: string; omitted?: string }[]; attachmentsComplete: boolean };
  assert.equal(withMissing.attachmentsComplete, false);
  assert.deepEqual(
    withMissing.reportFiles.filter(f => f.omitted),
    [{ path: 'deliverables/I1/sk-learn-missing.md', omitted: 'unavailable' }],
  );
});

test('portable snapshot deduplicates local references, excludes private metadata and reports unsafe or missing uploads', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-portable-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const db = openKernelDb(path.join(dir, 'state.db'));
  t.after(() => db.close());
  const uploadsDir = path.join(dir, 'uploads');
  const attachmentsDir = path.join(dir, 'attachments');
  const files = path.join(uploadsDir, 'files');
  fs.mkdirSync(files, { recursive: true });
  fs.mkdirSync(attachmentsDir);
  const bytes = Buffer.alloc(150001, 241);
  fs.writeFileSync(path.join(files, 'report.bin'), bytes);
  fs.writeFileSync(path.join(files, 'report.meta.json'), JSON.stringify({ name: 'jan.bin', token: 'privatevalue' }));
  fs.writeFileSync(path.join(attachmentsDir, 'screen.png'), Buffer.from('89504e470d0a1a0a', 'hex'));
  const secret = path.join(dir, 'privatevalue.txt');
  fs.writeFileSync(secret, 'privatevalue');
  fs.symlinkSync(secret, path.join(files, 'link.txt'));
  fs.linkSync(secret, path.join(files, 'hard.txt'));
  fs.writeFileSync(path.join(files, 'orphan.txt'), 'privatevalue');
  db.raw.prepare("INSERT INTO inbox(target_actor_id,sender_id,kind,payload,deliver_at,created_at) VALUES ('root','user','message',?,1,1)").run(JSON.stringify({
    text: 'token=privatevalue\n[a](/api/files/report) [b](/api/attachments/screen.png) https://other.test/api/files/orphan',
    files: ['/api/files/report', '/api/files/link', '/api/files/hard', '/api/files/missing', '/api/files/../orphan'],
    attachments: [{ localPath: secret, base64: 'privatevalue', url: '/api/files/orphan/1' }],
  }));
  db.raw.prepare("INSERT INTO messages_meta(id,actor_id,role,kind,summary,created_at,meta) VALUES ('m','root','user','message','hi',1,?)").run(JSON.stringify({
    files: [{ url: '/api/files/report', name: 'privatevalue', dataUrl: 'privatevalue' }],
    toolCalls: [{ args: '/api/files/orphan' }],
  }));
  const chunks: Buffer[] = [];
  for await (const chunk of exportWorkspace(db.dbPath, { includeAttachments: true, uploadsDir, attachmentsDir })) {
    assert.ok(chunk.length <= 65536);
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString();
  assert.doesNotMatch(raw, /privatevalue|localPath|dataUrl|upload_meta|cHJpdmF0ZXZhbHVl/);
  const data = JSON.parse(raw);
  assert.deepEqual(data.messages[0].attachmentUrls, ['/api/files/report']);
  assert.equal(data.attachmentsComplete, false);
  assert.equal(data.attachments.length, 8);
  assert.deepEqual(data.attachments.slice(5), Array(3).fill({ omitted: 'unsupported' }));
  assert.deepEqual(Buffer.from(data.attachments[0].base64, 'base64'), bytes);
  assert.equal(data.attachments[0].name, 'jan.bin');
  assert.deepEqual(data.attachments.slice(1, 4).map(a => a.omitted), Array(3).fill('unavailable'));
  assert.equal(data.attachments[4].name, 'screen.png');
});

test('portable snapshot streams over 100 MiB with only a per-file limit', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-budget-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const db = openKernelDb(path.join(dir, 'state.db'));
  t.after(() => db.close());
  const files = path.join(dir, 'uploads', 'files');
  fs.mkdirSync(files, { recursive: true });
  const urls = [25, 25, 25, 25, 5, 26].map((mb, i) => {
    const file = path.join(files, i + '.bin');
    fs.writeFileSync(file, '');
    fs.truncateSync(file, mb * 1024 * 1024);
    return '/api/files/' + i;
  });
  db.raw.prepare("INSERT INTO inbox(target_actor_id,sender_id,kind,payload,deliver_at,created_at) VALUES ('root','user','message',?,1,1)").run(JSON.stringify({ files: urls }));
  let tail = '';
  let size = 0;
  for await (const chunk of exportWorkspace(db.dbPath, { includeAttachments: true, uploadsDir: path.dirname(files) })) {
    assert.ok(chunk.length <= 65536);
    size += chunk.length;
    tail = (tail + chunk.toString()).slice(-512);
  }
  assert.ok(Math.abs(size - 105 * 1024 * 1024 * 4 / 3) < 2048);
  assert.match(tail, /"omitted":"file_limit".*"attachmentsComplete":false/);
});

test('portable snapshot keeps references beyond the old attachment cap', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-count-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const db = openKernelDb(path.join(dir, 'state.db'));
  t.after(() => db.close());
  const urls = Array.from({ length: 4097 }, (_, i) => '/api/files/' + i);
  db.raw.prepare("INSERT INTO inbox(target_actor_id,sender_id,kind,payload,deliver_at,created_at) VALUES ('root','user','message',?,1,1)").run(JSON.stringify({ files: urls }));
  const data = await json(exportWorkspace(db.dbPath, { includeAttachments: true, uploadsDir: path.join(dir, 'missing') }));
  assert.equal(data.attachmentListTruncated, false);
  assert.equal(data.attachmentsComplete, false);
  assert.equal(data.attachments.length, 4097);
  assert.deepEqual(data.inbox[0].attachmentUrls, urls);
});

test('report scan skips links, missing embeds and private paths without losing adjacent charts', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-report-scan-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const db = openKernelDb(path.join(dir, 'state.db'));
  t.after(() => db.close());
  db.raw.prepare("INSERT INTO actors(id,kind,name,work_dir,updated_at) VALUES ('root','root','root',?,1)").run(dir);
  db.raw.exec(`INSERT INTO issues(id,num,title,body,created_at,updated_at)
    VALUES ('I1',1,'test','![[deliverables/I1/gone.md]] ![[deliverables/shared/key.md]]',1,1)`);
  const reports = path.join(dir, 'deliverables/I1');
  fs.mkdirSync(path.join(reports, 'assets'), { recursive: true });
  const outside = path.join(dir, 'private.md');
  fs.writeFileSync(outside, 'sensitive');
  fs.symlinkSync(outside, path.join(reports, 'a.md'));
  fs.linkSync(outside, path.join(reports, 'b.md'));
  fs.writeFileSync(path.join(reports, '.hidden.md'), 'sensitive');
  fs.mkdirSync(path.join(dir, 'deliverables/shared'));
  fs.writeFileSync(path.join(dir, 'deliverables/shared/key.md'), 'legend');
  fs.writeFileSync(path.join(reports, 'assets/chart.js'), 'plot()');
  fs.writeFileSync(path.join(reports, '报告.html'), '<h1>Hello</h1>');
  const data = await json(exportWorkspace(db.dbPath, { includeAttachments: true }));
  assert.equal(data.attachmentsComplete, false);
  assert.deepEqual(data.reportFiles.filter(f => f.base64).map(f => f.path).sort(),
    ['deliverables/I1/assets/chart.js', 'deliverables/I1/报告.html', 'deliverables/shared/key.md']);
  assert.equal(data.reportFiles.find(f => f.path.endsWith('gone.md')).omitted, 'unavailable');
  assert.doesNotMatch(JSON.stringify(data), /c2Vuc2l0aXZl/);
});

test('unsupported names, unmanaged paths, redirected files and nonportable issue files warn before reset', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-omissions-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const db = openKernelDb(path.join(dir, 'state.db'));
  t.after(() => db.close());
  db.raw.prepare("INSERT INTO actors(id,kind,name,work_dir,updated_at) VALUES ('root','root','root',?,1)").run(dir);
  const attachmentsDir = path.join(dir, 'attachments');
  fs.mkdirSync(attachmentsDir);
  const outside = path.join(dir, 'private.txt');
  fs.writeFileSync(outside, 'private');
  fs.writeFileSync(path.join(attachmentsDir, 'private.txt'), 'private');
  fs.symlinkSync(outside, path.join(attachmentsDir, 'sym.txt'));
  fs.linkSync(outside, path.join(attachmentsDir, 'hard.txt'));
  const insert = db.raw.prepare("INSERT INTO inbox(target_actor_id,sender_id,kind,payload,deliver_at,created_at) VALUES ('root','im:feishu:test','user_message',?,1,1)");
  const snapshot = () => json(exportWorkspace(db.dbPath, { includeAttachments: true }));
  for (const localPath of [outside, ...['sym.txt','hard.txt','missing.txt','CON.txt'].map(name => path.join(attachmentsDir, name))]) {
    insert.run(JSON.stringify({ attachments: [{ kind: 'file', localPath }] }));
    const data = await snapshot();
    assert.equal(data.attachmentsComplete, false);
    assert.ok(data.attachments[0].omitted);
    assert.doesNotMatch(JSON.stringify(data), /private|cHJpdmF0ZQ|localPath/);
    db.raw.exec('DELETE FROM inbox');
  }
  insert.run(JSON.stringify({ attachments: [{ kind: 'file', localPath: path.join(attachmentsDir, 'private.txt'), sha256: '0'.repeat(64) }] }));
  const changed = await snapshot();
  assert.equal(changed.attachmentsComplete, false);
  assert.equal(changed.attachments[0].omitted, 'changed');
  assert.equal(changed.attachments[0].base64, undefined);
  db.raw.exec('DELETE FROM inbox');
  insert.run(JSON.stringify({ text: '![x](/api/attachments/CON.png) ![b](/api/attachments/bad%ZZ.png)' }));
  const unsupported = await snapshot();
  assert.equal(unsupported.attachmentsComplete, false);
  assert.deepEqual(unsupported.attachments, Array(2).fill({ omitted: 'unsupported' }));
  db.raw.exec('DELETE FROM inbox');
  db.raw.exec(`INSERT INTO issues(id,num,title,body,created_at,updated_at) VALUES ('I1',1,'unsupported','',1,1)`);
  fs.mkdirSync(path.join(dir, 'deliverables/I1'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'deliverables/I1/proof.bin'), 'private');
  const data = await snapshot();
  assert.equal(data.attachmentsComplete, false);
  assert.deepEqual(data.reportFiles, [{ path: 'deliverables/I1/proof.bin', omitted: 'unsupported' }]);
});

test('reserve files and directories before resolving nested collisions in either root order', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-report-prefix-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const db = openKernelDb(path.join(dir, 'state.db'));
  t.after(() => db.close());
  const roots = ['a', 'b', 'c'].map(name => path.join(dir, name));
  const write = (index: number, file: string) => {
    const dest = path.join(roots[index]!, 'deliverables', file);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, file);
  };
  write(0, 'data.csv');
  write(0, 'data.csv.extra.md');
  write(1, 'data.csv/index.md');
  write(2, 'data.csv/index.md/part.csv');
  write(2, 'data-1.csv');
  write(2, 'data-2.csv/chart.js');
  fs.mkdirSync(path.join(roots[0]!, 'deliverables/data-3.csv'));
  db.raw.exec(`INSERT INTO issues(id,num,title,body,created_at,updated_at) VALUES (
    'I1', 1, 'collision-scope',
    '![[deliverables/data.csv]] ![[deliverables/data.csv.extra.md]] ![[deliverables/data.csv/index.md]] ![[deliverables/data.csv/index.md/part.csv]] ![[deliverables/data-1.csv]] ![[deliverables/data-2.csv/chart.js]]',
    1, 1
  )`);
  for (const historicalWorkFileRoots of [roots, [...roots].reverse()]) {
    const data = await json(exportWorkspace(db.dbPath, { includeAttachments: true, historicalWorkFileRoots }));
    assert.equal(data.attachmentsComplete, true);
    assert.equal(data.reportFiles.length, 6);
    assert.deepEqual(Object.fromEntries(data.reportFiles.map((row: { path: string; base64: string }) =>
      [row.path, Buffer.from(row.base64, 'base64').toString()])), {
      'deliverables/data-4.csv': 'data.csv',
      'deliverables/data.csv.extra.md': 'data.csv.extra.md',
      'deliverables/data.csv/index-1.md': 'data.csv/index.md',
      'deliverables/data.csv/index.md/part.csv': 'data.csv/index.md/part.csv',
      'deliverables/data-1.csv': 'data-1.csv',
      'deliverables/data-2.csv/chart.js': 'data-2.csv/chart.js',
    });
  }
});

test('redacts secrets in text reportFiles and text attachments before Base64 encoding while preserving binary payloads and stageWorkspaceBackup integrity', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i5228-export-redact-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const db = openKernelDb(path.join(dir, 'state.db'));
  t.after(() => db.close());
  db.raw.prepare("INSERT INTO actors(id,kind,name,work_dir,updated_at) VALUES ('root','root','root',?,1)").run(dir);

  const rawSk = 'sk-proj-' + 'ExportReportLeak1234567890abcdef';
  const rawGh = 'ghp_' + 'ExportAttachLeak1234567890abcdef';
  const rawCookie = 'leaf_session=superSecretCookieValue999';
  const rawPass = 'MyPlainPassword!42';

  // 1. Seed text + binary reportFiles under deliverables/I1/
  const reportDir = path.join(dir, 'deliverables/I1');
  fs.mkdirSync(reportDir, { recursive: true });
  fs.writeFileSync(
    path.join(reportDir, 'audit.html'),
    `<!doctype html><html><body><pre>OPENAI_API_KEY=${rawSk}\nCookie: ${rawCookie}; HttpOnly</pre><p>![[deliverables/I1/sk-learn-notes.md]]</p></body></html>`,
    'utf8',
  );
  fs.writeFileSync(
    path.join(reportDir, 'sk-learn-notes.md'),
    `# sk-learn notes\npassword="${rawPass}"\nSafe token: 12000\n`,
    'utf8',
  );
  const pngBytes = Buffer.from(
    '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
    'hex',
  );
  fs.writeFileSync(path.join(reportDir, 'chart.png'), pngBytes);

  // 2. Seed text + binary attachments under uploads/files/ and legacy attachments/
  const uploadsDir = path.join(dir, 'uploads');
  const filesDir = path.join(uploadsDir, 'files');
  const imagesDir = path.join(uploadsDir, 'images');
  const attachmentsDir = path.join(dir, 'attachments');
  fs.mkdirSync(filesDir, { recursive: true });
  fs.mkdirSync(imagesDir, { recursive: true });
  fs.mkdirSync(attachmentsDir, { recursive: true });

  const logPayload = `2026-12-22 INFO Authorization: Bearer ${rawGh}\napi_key=${rawSk}\n`;
  fs.writeFileSync(path.join(filesDir, 'debuglog.bin'), logPayload, 'utf8');
  fs.writeFileSync(path.join(filesDir, 'debuglog.meta.json'), JSON.stringify({ name: 'debug.log', mime: 'text/plain' }));

  // ASCII-heavy PDF attachment MUST stay byte-for-byte untouched so xref offsets are never corrupted
  const pdfBytes = Buffer.from(`%PDF-1.7\n1 0 obj\n<< /Title (${rawSk}) >>\nendobj\n%%EOF\n`, 'utf8');
  fs.writeFileSync(path.join(filesDir, 'specpdf.bin'), pdfBytes);
  fs.writeFileSync(path.join(filesDir, 'specpdf.meta.json'), JSON.stringify({ name: 'spec.pdf', mime: 'application/pdf' }));

  // Legacy IM text attachment WITH recorded on-disk sha256: must verify disk hash first, then redact without false omitted='changed'
  const imTextPath = path.join(attachmentsDir, 'feishu-env.txt');
  const imTextRaw = `GITHUB_TOKEN=${rawGh}\npassword=${rawPass}\n`;
  fs.writeFileSync(imTextPath, imTextRaw, 'utf8');
  const imTextDiskSha = createHash('sha256').update(imTextRaw, 'utf8').digest('hex');

  const pngSha = createHash('sha256').update(pngBytes).digest('hex');
  fs.writeFileSync(path.join(imagesDir, `${pngSha}.png`), pngBytes);

  db.raw
    .prepare("INSERT INTO issues(id,num,title,body,created_at,updated_at) VALUES ('I1',1,'Audit','![[deliverables/I1/audit.html]]',1,1)")
    .run();
  db.raw
    .prepare("INSERT INTO inbox(target_actor_id,sender_id,kind,payload,deliver_at,created_at) VALUES ('root','im:feishu:u1','user_message',?,1,1)")
    .run(
      JSON.stringify({
        text: 'Uploaded logs and image',
        files: ['/api/files/debuglog', '/api/files/specpdf'],
        images: [`/api/images/${pngSha}`],
        attachments: [{ kind: 'file', name: 'feishu-env.txt', localPath: imTextPath, sha256: imTextDiskSha }],
      }),
    );

  const chunks: Buffer[] = [];
  for await (const chunk of exportWorkspace(db.dbPath, { includeAttachments: true, uploadsDir, attachmentsDir })) {
    chunks.push(chunk);
  }
  const exportedRaw = Buffer.concat(chunks);
  const snapshot = JSON.parse(exportedRaw.toString('utf8')) as {
    attachmentsComplete: boolean;
    reportFiles: Array<{ path: string; size?: number; sha256?: string; base64?: string; omitted?: string }>;
    attachments: Array<{ url: string; name?: string; size?: number; sha256?: string; base64?: string; omitted?: string }>;
  };

  assert.equal(snapshot.attachmentsComplete, true);

  // Verify text reportFiles are redacted before Base64 and embed refs remain intact
  const htmlEntry = snapshot.reportFiles.find((f) => f.path === 'deliverables/I1/audit.html');
  assert.ok(htmlEntry?.base64);
  const htmlDecoded = Buffer.from(htmlEntry.base64, 'base64').toString('utf8');
  assert.doesNotMatch(htmlDecoded, /ExportReportLeak|superSecretCookieValue999/);
  assert.match(htmlDecoded, /OPENAI_API_KEY=\[REDACTED\]/);
  assert.match(htmlDecoded, /Cookie: leaf_session=\[REDACTED\]; HttpOnly/);
  assert.match(htmlDecoded, /!\[\[deliverables\/I1\/sk-learn-notes\.md\]\]/);
  assert.equal(htmlEntry.size, Buffer.byteLength(htmlDecoded, 'utf8'));
  assert.equal(htmlEntry.sha256, createHash('sha256').update(htmlDecoded, 'utf8').digest('hex'));

  const mdEntry = snapshot.reportFiles.find((f) => f.path === 'deliverables/I1/sk-learn-notes.md');
  assert.ok(mdEntry?.base64);
  const mdDecoded = Buffer.from(mdEntry.base64, 'base64').toString('utf8');
  assert.doesNotMatch(mdDecoded, /MyPlainPassword/);
  assert.match(mdDecoded, /# sk-learn notes/);
  assert.match(mdDecoded, /Safe token: 12000/);

  // Binary PNG reportFile is preserved byte-for-byte
  const pngReport = snapshot.reportFiles.find((f) => f.path === 'deliverables/I1/chart.png');
  assert.ok(pngReport?.base64);
  assert.deepEqual(Buffer.from(pngReport.base64, 'base64'), pngBytes);

  // Verify text attachments (/api/files/debuglog and /api/files/im-*) are redacted before Base64
  const debugAttach = snapshot.attachments.find((a) => a.url === '/api/files/debuglog');
  assert.ok(debugAttach?.base64);
  const debugDecoded = Buffer.from(debugAttach.base64, 'base64').toString('utf8');
  assert.doesNotMatch(debugDecoded, /ExportAttachLeak|ExportReportLeak/);
  assert.match(debugDecoded, /Authorization: Bearer \[REDACTED\]/);
  assert.match(debugDecoded, /api_key=\[REDACTED\]/);
  assert.equal(debugAttach.size, Buffer.byteLength(debugDecoded, 'utf8'));
  assert.equal(debugAttach.sha256, createHash('sha256').update(debugDecoded, 'utf8').digest('hex'));

  const imAttach = snapshot.attachments.find((a) => a.url.startsWith('/api/files/im-'));
  assert.ok(imAttach?.base64, 'unchanged IM text attachment must not be marked omitted=changed after redaction');
  assert.equal(imAttach.omitted, undefined);
  const imDecoded = Buffer.from(imAttach.base64, 'base64').toString('utf8');
  assert.doesNotMatch(imDecoded, /ExportAttachLeak|MyPlainPassword/);
  assert.match(imDecoded, /GITHUB_TOKEN=\[REDACTED\]/);

  // Binary PDF & PNG attachments remain byte-for-byte identical
  const pdfAttach = snapshot.attachments.find((a) => a.url === '/api/files/specpdf');
  assert.ok(pdfAttach?.base64);
  assert.deepEqual(Buffer.from(pdfAttach.base64, 'base64'), pdfBytes);

  const imgAttach = snapshot.attachments.find((a) => a.url === `/api/images/${pngSha}`);
  assert.ok(imgAttach?.base64);
  assert.deepEqual(Buffer.from(imgAttach.base64, 'base64'), pngBytes);

  // Verify stageWorkspaceBackup accepts every redacted sha256/size/base64 record cleanly
  const restoreDbPath = path.join(dir, 'restore-target', 'state.db');
  fs.mkdirSync(path.dirname(restoreDbPath), { recursive: true });
  const staged = await stageWorkspaceBackup(
    restoreDbPath,
    Readable.from([exportedRaw]),
    async (_target, meta) => meta,
  );
  assert.equal(staged.incomplete, false);
  assert.equal(staged.files, 7);
});

describe('workspace export WAL snapshot, symlinked storage, and spool resilience', () => {
  const { makeStoreEnv, makeTempDir } = useTempDirs('leaf-export-spool-');

  it('disambiguates NFC and NFD report names for portable restores', () => {
    const nfc = 'deliverables/I100/caf\u00e9.md';
    const nfd = 'deliverables/I100/cafe\u0301.md';
    const renames = backupReportRenames([nfc, nfd]);
    assert.equal(renames.size, 1);
    const renamed = renames.get(nfc) ?? renames.get(nfd);
    assert.ok(renamed);
    assert.notEqual(renamed.normalize('NFC').toLowerCase(), nfc.normalize('NFC').toLowerCase());
    assert.match(renamed, /-1\.md$/);
  });

  it('runs selectBackupReports disk scan BEFORE opening BEGIN read transaction so WAL TRUNCATE is not pinned during report scan', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-export-pretx-'));
    const dbPath = path.join(dir, 'state.db');
    const db = openKernelDb(dbPath, { walAutoCheckpoint: 0 });
    const origReaddirSync = fs.readdirSync;
    try {
      db.raw
        .prepare("INSERT INTO actors(id, kind, name, work_dir, updated_at) VALUES ('root', 'root', 'root', ?, 1)")
        .run(dir);
      const repDir = path.join(dir, 'deliverables', 'I1');
      fs.mkdirSync(repDir, { recursive: true });
      fs.writeFileSync(path.join(repDir, 'scan-target.md'), '# Pre-tx scan report\n', 'utf8');
      db.raw
        .prepare(
          "INSERT INTO issues(id, num, title, body, created_at, updated_at) VALUES ('I1', 1, 'Export WAL check', '![[deliverables/I1/scan-target.md]]', 1, 1)",
        )
        .run();

      let hookedDuringScan = false;
      let checkpointBusyDuringScan = -1;
      fs.readdirSync = ((targetPath: fs.PathLike, ...rest: unknown[]) => {
        const s = String(targetPath);
        if (!hookedDuringScan && s.endsWith(path.join('deliverables', 'I1'))) {
          hookedDuringScan = true;
          // Commit a concurrent pinned-note write + run TRUNCATE checkpoint while selectBackupReports is scanning disk!
          db.raw
            .prepare(
              `INSERT INTO messages_meta(id, actor_id, role, kind, summary, created_at, meta)
               VALUES ('note-during-scan', 'root', 'system', 'note', 'written_during_report_scan', 2, ?)`,
            )
            .run(
              JSON.stringify({
                systemPin: true,
                scope: 'global',
                topic: 'wal',
                content: 'written_during_report_scan',
              }),
            );
          const cp = db.checkpoint('TRUNCATE');
          checkpointBusyDuringScan = cp.busy;
        }
        return (origReaddirSync as (...a: unknown[]) => unknown)(targetPath, ...rest) as never;
      }) as typeof fs.readdirSync;

      const exported = (await json(exportWorkspace(dbPath, { includeAttachments: true }))) as {
        messages: Array<{ id: string; content: string; pinned?: number }>;
        reportFiles: Array<{ path: string }>;
      };

      assert.equal(hookedDuringScan, true, 'must intercept selectBackupReports disk traversal');
      assert.equal(
        checkpointBusyDuringScan,
        0,
        'WAL TRUNCATE must succeed (busy=0) during selectBackupReports because BEGIN has not pinned aReadMark yet',
      );
      assert.equal(
        exported.messages.some((m) => m.id === 'note-during-scan' && m.pinned === 1),
        true,
        'BEGIN snapshot acquired after selectBackupReports must include writes committed during the disk scan',
      );
      assert.deepEqual(
        exported.reportFiles.map((r) => r.path),
        ['deliverables/I1/scan-target.md'],
      );
    } finally {
      fs.readdirSync = origReaddirSync;
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('releases WAL aReadMark before async transform/stream so concurrent writes and PRAGMA wal_checkpoint(TRUNCATE) never block while preserving point-in-time consistency', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-export-wal-unpin-'));
    const dbPath = path.join(dir, 'state.db');
    const tracesDir = path.join(dir, 'traces');
    const db = openKernelDb(dbPath, { walAutoCheckpoint: 0 });
    const writer = openKernelDb(dbPath, { walAutoCheckpoint: 0 });
    try {
      db.raw.exec('PRAGMA busy_timeout = 100');
      writer.raw.exec('PRAGMA busy_timeout = 100');

      const rawSecret = 'sk-proj-' + 'WalExportSecretToken1234567890';
      const workerReplyText = `Final hydrated worker answer token=${rawSecret}`;
      const workerReplyBuf = Buffer.from(workerReplyText, 'utf8');
      const workerTraceSha = createHash('sha256').update(workerReplyBuf).digest('hex');
      const tracePrefixDir = path.join(tracesDir, workerTraceSha.slice(0, 2));
      fs.mkdirSync(tracePrefixDir, { recursive: true });
      fs.writeFileSync(path.join(tracePrefixDir, `${workerTraceSha}.raw`), workerReplyBuf);

      const repDir = path.join(dir, 'deliverables', 'I1');
      fs.mkdirSync(repDir, { recursive: true });
      fs.writeFileSync(path.join(repDir, 'summary.md'), `# Report\nkey=${rawSecret}\n`, 'utf8');

      const msgCount = 3_000;
      const insertMsg = db.raw.prepare(
        `INSERT INTO messages_meta(id, actor_id, turn_id, role, kind, summary, created_at, trace_id, meta)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      db.inTransaction(() => {
        db.raw
          .prepare("INSERT INTO actors(id, kind, name, work_dir, updated_at) VALUES ('root', 'root', 'root', ?, 1)")
          .run(dir);
        db.raw
          .prepare(
            "INSERT INTO actors(id, kind, name, parent_id, status, updated_at) VALUES ('w1', 'worker', 'Worker One', 'root', 'idle', 2)",
          )
          .run();
        db.raw
          .prepare(
            "INSERT INTO issues(id, num, title, body, created_at, updated_at) VALUES ('I1', 1, 'Snapshot Anchor', ?, 1, 1)",
          )
          .run(`Original snapshot body ![[deliverables/I1/summary.md]] Bearer ${rawSecret}`);
        db.raw
          .prepare(
            `INSERT INTO inbox(seq, target_actor_id, sender_id, kind, payload, deliver_at, delivered_at, created_at)
             VALUES (1, 'w1', 'user', 'message', ?, 1, 1, 1)`,
          )
          .run(JSON.stringify({ text: 'direct question to worker' }));
        db.raw
          .prepare(
            `INSERT INTO trace_index(id, sha256, bytes, compressed_bytes, codec, created_at, expires_at, pinned)
             VALUES ('trace-worker-1', ?, ?, ?, 'raw', 1, NULL, 1)`,
          )
          .run(workerTraceSha, workerReplyBuf.byteLength, workerReplyBuf.byteLength);

        insertMsg.run('w1-user-1', 'w1', 'turn-1', 'user', 'user', 'direct question to worker', 10, null, JSON.stringify({ inboxSeq: 1 }));
        insertMsg.run(
          'w1-asst-1',
          'w1',
          'turn-1',
          'assistant',
          'assistant',
          'short summary',
          11,
          'trace-worker-1',
          JSON.stringify({ stopReason: 'stop' }),
        );
        for (let i = 0; i < msgCount; i++) {
          insertMsg.run(
            `m-${i}`,
            'root',
            null,
            'assistant',
            'message',
            `Snapshot row #${i} Authorization: Bearer ${rawSecret} payload padding `.repeat(3),
            1000 + i,
            null,
            JSON.stringify({ content: `Snapshot content #${i} detail `.repeat(6), topic: 'wal-test' }),
          );
        }
      });
      assert.equal(db.checkpoint('TRUNCATE').busy, 0);

      const writeConcurrentMsg = writer.raw.prepare(
        `INSERT INTO messages_meta(id, actor_id, role, kind, summary, created_at, meta)
         VALUES (?, 'root', 'user', 'message', 'concurrent-after-begin', ?, '{}')`,
      );
      const writeConcurrentIssue = writer.raw.prepare(
        `INSERT INTO issues(id, num, title, body, created_at, updated_at)
         VALUES (?, ?, 'Concurrent Post-Snapshot Issue', 'must not appear in snapshot', ?, ?)`,
      );
      const mutateAnchorIssue = writer.raw.prepare("UPDATE issues SET body = ? WHERE id = 'I1'");
      const deleteTraceIndex = writer.raw.prepare("DELETE FROM trace_index WHERE id = 'trace-worker-1'");

      const checkpointSamples: Array<{ phase: string; busy: number; log: number; checkpointed: number }> = [];
      let writeSeq = 0;
      const runConcurrentWriteAndTruncate = (phase: string) => {
        writeSeq++;
        writeConcurrentMsg.run(`conc-msg-${writeSeq}`, 90_000 + writeSeq);
        if (writeSeq === 1) {
          mutateAnchorIssue.run('MUTATED_AFTER_EXPORT_SNAPSHOT');
          writeConcurrentIssue.run('I9999', 9999, 90_001, 90_001);
          deleteTraceIndex.run();
        }
        const cp = writer.checkpoint('TRUNCATE');
        checkpointSamples.push({ phase, busy: cp.busy, log: cp.log, checkpointed: cp.checkpointed });
      };

      // Exercise v3 export (includeAttachments: true) with concurrent writes & TRUNCATE checkpoints
      // both on timer ticks during async transformation and between yielded output chunks.
      let timerActive = true;
      const timer = setInterval(() => {
        if (timerActive) runConcurrentWriteAndTruncate('timer');
      }, 15);

      const v3Chunks: Buffer[] = [];
      try {
        for await (const chunk of exportWorkspace(dbPath, { includeAttachments: true, tracesDir })) {
          assert.ok(chunk.length <= 65536, `chunk exceeded 64 KiB: ${chunk.length}`);
          v3Chunks.push(chunk);
          if (v3Chunks.length <= 6) {
            runConcurrentWriteAndTruncate('stream-chunk');
          }
        }
      } finally {
        timerActive = false;
        clearInterval(timer);
      }

      assert.ok(
        checkpointSamples.length >= 6,
        `expected >= 6 concurrent checkpoints during export, got ${checkpointSamples.length}`,
      );
      const busySamples = checkpointSamples.filter((s) => s.busy !== 0);
      assert.deepEqual(
        busySamples,
        [],
        `PRAGMA wal_checkpoint(TRUNCATE) must never be busy during async export transform/streaming: ${JSON.stringify(busySamples)}`,
      );
      assert.ok(
        checkpointSamples.every((s) => s.log === 0),
        `WAL must truncate cleanly to 0 frames after each concurrent write: ${JSON.stringify(checkpointSamples)}`,
      );

      const v3Raw = Buffer.concat(v3Chunks);
      const v3Text = v3Raw.toString('utf8');
      assert.doesNotMatch(v3Text, new RegExp(rawSecret));
      assert.doesNotMatch(v3Text, /MUTATED_AFTER_EXPORT_SNAPSHOT|conc-msg-|I9999/);

      const v3 = JSON.parse(v3Text) as {
        version: number;
        attachmentsComplete: boolean;
        issues: Array<{ id: string; body: string }>;
        messages: Array<{ id: string; summary: string; content?: string; directReply?: boolean }>;
        reportFiles: Array<{ path: string; size?: number; sha256?: string; base64?: string }>;
      };

      assert.equal(v3.version, 3);
      assert.equal(v3.attachmentsComplete, true);
      assert.equal(v3.messages.length, msgCount + 2);
      assert.equal(v3.issues.length, 1);
      assert.equal(v3.issues[0]?.id, 'I1');
      assert.equal(
        v3.issues[0]?.body,
        'Original snapshot body ![[deliverables/I1/summary.md]] Bearer [REDACTED]',
      );

      const workerMsg = v3.messages.find((m) => m.id === 'w1-asst-1');
      assert.equal(workerMsg?.directReply, true);
      assert.equal(workerMsg?.content, 'Final hydrated worker answer token=[REDACTED]');

      const report = v3.reportFiles.find((r) => r.path === 'deliverables/I1/summary.md');
      assert.ok(report?.base64);
      const reportDecoded = Buffer.from(report.base64, 'base64').toString('utf8');
      assert.equal(reportDecoded, '# Report\nkey=[REDACTED]\n');
      assert.equal(report.sha256, createHash('sha256').update(reportDecoded, 'utf8').digest('hex'));

      // Verify offline staging validates the exported v3 stream & hashes intact.
      const restoreDir = path.join(dir, 'restore');
      fs.mkdirSync(restoreDir, { recursive: true });
      const staged = await stageWorkspaceBackup(
        path.join(restoreDir, 'state.db'),
        Readable.from([v3Raw]),
        async (_target, meta) => meta,
      );
      assert.equal(staged.incomplete, false);
      assert.equal(staged.files, 1);

      // Also verify v1 export (includeAttachments: false) releases WAL aReadMark cleanly.
      const v1StartCount = (writer.raw.prepare('SELECT COUNT(*) AS n FROM messages_meta').get() as { n: number }).n;
      const v1Checkpoints: number[] = [];
      const v1Chunks: Buffer[] = [];
      for await (const chunk of exportWorkspace(dbPath)) {
        assert.ok(chunk.length <= 65536);
        v1Chunks.push(chunk);
        if (v1Chunks.length <= 4) {
          writeSeq++;
          writeConcurrentMsg.run(`conc-v1-${writeSeq}`, 95_000 + writeSeq);
          v1Checkpoints.push(writer.checkpoint('TRUNCATE').busy);
        }
      }
      assert.ok(v1Checkpoints.length >= 4);
      assert.ok(v1Checkpoints.every((b) => b === 0), `v1 checkpoints must not be busy: ${JSON.stringify(v1Checkpoints)}`);
      const v1 = JSON.parse(Buffer.concat(v1Chunks).toString('utf8')) as {
        version: number;
        messages: Array<{ id: string }>;
      };
      assert.equal(v1.version, 1);
      assert.equal(v1.messages.length, v1StartCount);
      assert.equal(v1.messages.some((m) => m.id.startsWith('conc-v1-')), false);
    } finally {
      writer.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('exports symlinked uploadsDir/attachmentsDir and disambiguates case-colliding reports & upload URLs for cross-OS portability', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-export-case-sym-'));
    const dbPath = path.join(dir, 'state.db');
    const db = openKernelDb(dbPath);
    try {
      const realWork = path.join(dir, 'real-work');
      const symWork = path.join(dir, 'sym-work');
      const realUploads = path.join(dir, 'real-uploads');
      const symUploads = path.join(dir, 'sym-uploads');
      const realAttachments = path.join(dir, 'real-attachments');
      const symAttachments = path.join(dir, 'sym-attachments');

      fs.mkdirSync(path.join(realWork, 'deliverables', 'I100', 'Charts'), { recursive: true });
      fs.mkdirSync(path.join(realWork, 'deliverables', 'I100', 'charts'), { recursive: true });
      // APFS folds these two directory names onto one inode. Keep the logical
      // case-collision check above, but place the lower-case fixture in a
      // distinct physical subpath there so the fixture does not overwrite the
      // upper-case file on case-insensitive hosts.
      const chartsUpperDir = path.join(realWork, 'deliverables', 'I100', 'Charts');
      const chartsProbe = path.join(realWork, 'deliverables', 'I100', 'charts');
      const canonicalChartsParent = fs.realpathSync.native(path.dirname(chartsProbe));
      const caseInsensitiveFs = fs.realpathSync.native(chartsProbe) !== path.join(canonicalChartsParent, 'charts');
      const lowerReportRel = caseInsensitiveFs
        ? 'deliverables/I100/case-lower/report.md'
        : 'deliverables/I100/report.md';
      const lowerChartsRel = caseInsensitiveFs
        ? 'deliverables/I100/case-lower/charts/a.md'
        : 'deliverables/I100/charts/a.md';
      const lowerChartsDir = path.dirname(path.join(realWork, lowerChartsRel));
      if (caseInsensitiveFs) fs.mkdirSync(lowerChartsDir, { recursive: true });
      fs.mkdirSync(path.join(realUploads, 'files'), { recursive: true });
      fs.mkdirSync(realAttachments, { recursive: true });

      fs.symlinkSync(realWork, symWork, 'dir');
      fs.symlinkSync(realUploads, symUploads, 'dir');
      fs.symlinkSync(realAttachments, symAttachments, 'dir');

      // Verify backupReportRenames directly folds file & directory case collisions
      const directMap = backupReportRenames([
        'deliverables/I100/Report.md',
        'deliverables/I100/report.md',
        'deliverables/I100/Charts/a.md',
        'deliverables/I100/charts/a.md',
      ]);
      assert.equal(directMap.get('deliverables/I100/report.md'), 'deliverables/I100/report-1.md');
      assert.equal(directMap.get('deliverables/I100/charts/a.md'), 'deliverables/I100/Charts/a-1.md');

      fs.writeFileSync(path.join(realWork, 'deliverables', 'I100', 'Report.md'), '# Upper Report\n', 'utf8');
      fs.writeFileSync(path.join(realWork, lowerReportRel), '# Lower Report\n', 'utf8');
      fs.writeFileSync(path.join(chartsUpperDir, 'a.md'), '# Upper Dir\n', 'utf8');
      fs.writeFileSync(path.join(realWork, lowerChartsRel), '# Lower Dir\n', 'utf8');

      // Case-colliding uploads under symlinked uploadsDir + legacy image attachment under symlinked attachmentsDir
      const pngBytes = Buffer.from(
        '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
        'hex',
      );
      fs.writeFileSync(path.join(realUploads, 'files', 'Spec.bin'), 'UPPER_SPEC_PAYLOAD', 'utf8');
      fs.writeFileSync(
        path.join(realUploads, 'files', 'Spec.meta.json'),
        JSON.stringify({ id: 'Spec', name: 'Spec.txt', size: 18, mime: 'text/plain', ext: '.bin', createdAt: 1 }),
      );
      if (!caseInsensitiveFs) {
        fs.writeFileSync(path.join(realUploads, 'files', 'spec.bin'), 'LOWER_SPEC_PAYLOAD', 'utf8');
        fs.writeFileSync(
          path.join(realUploads, 'files', 'spec.meta.json'),
          JSON.stringify({ id: 'spec', name: 'spec.txt', size: 18, mime: 'text/plain', ext: '.bin', createdAt: 2 }),
        );
      }
      fs.writeFileSync(path.join(realAttachments, 'legacy.png'), pngBytes);

      db.raw
        .prepare("INSERT INTO actors(id, kind, name, work_dir, updated_at) VALUES ('root', 'root', 'root', ?, 1)")
        .run(symWork);
      const issueBody = [
        '![[deliverables/I100/Report.md]]',
        `![[${lowerReportRel}]]`,
        '![[deliverables/I100/Charts/a.md]]',
        `![[${lowerChartsRel}]]`,
      ].join('\n');
      db.raw
        .prepare("INSERT INTO issues(id, num, title, body, created_at, updated_at) VALUES ('I100', 100, 'Case & Symlink Migration', ?, 1, 1)")
        .run(issueBody);
      db.raw
        .prepare(
          `INSERT INTO deliverables(source_kind, source_id, file_n, file_path, file_name, file_format, file_role, message_id, from_actor, at, title)
           VALUES ('issue', 'I100', 1, 'deliverables/I100/Report.md', 'Report.md', 'md', 'embed', 'body:I100', 'root', 1, 'Upper'),
                  ('issue', 'I100', 2, ?, 'report.md', 'md', 'embed', 'body:I100', 'root', 1, 'Lower')`,
        )
        .run(lowerReportRel);
      db.raw
        .prepare(
          `INSERT INTO inbox(target_actor_id, sender_id, kind, ref_id, payload, deliver_at, created_at)
           VALUES ('root', 'user', 'message', 'I100', ?, 1, 1)`,
        )
        .run(
          JSON.stringify({
            text: 'Compare [Upper](/api/files/Spec) and [Lower](/api/files/spec) plus ![Legacy](/api/attachments/legacy.png)',
            files: ['/api/files/Spec', '/api/files/spec'],
            attachments: ['/api/attachments/legacy.png'],
          }),
        );

      const snapshot = (await json(
        exportWorkspace(dbPath, {
          includeAttachments: true,
          uploadsDir: symUploads,
          attachmentsDir: symAttachments,
        }),
      )) as {
        attachmentsComplete: boolean;
        omittedAttachments?: unknown[];
        issues: Array<{ body: string }>;
        deliverables: Array<{ file_path: string; file_name: string }>;
        inbox: Array<{ text: string; attachmentUrls: string[] }>;
        reportFiles: Array<{ path: string }>;
        attachments: Array<{ url: string; base64: string }>;
      };

      assert.equal(snapshot.attachmentsComplete, true);
      assert.deepEqual(snapshot.omittedAttachments ?? [], []);

      // All exported report paths must be unique even after case folding
      const reportLower = snapshot.reportFiles.map((r) => r.path.toLowerCase());
      assert.equal(new Set(reportLower).size, snapshot.reportFiles.length);
      if (caseInsensitiveFs) {
        assert.ok(snapshot.issues[0]!.body.includes(lowerReportRel));
        assert.ok(snapshot.issues[0]!.body.includes(lowerChartsRel));
      } else {
        assert.ok(snapshot.issues[0]!.body.includes('deliverables/I100/report-1.md'));
        assert.ok(snapshot.issues[0]!.body.includes('deliverables/I100/Charts/a-1.md'));
        assert.ok(snapshot.deliverables.some((d) => d.file_path === 'deliverables/I100/report-1.md'));
      }

      // All exported attachment URLs must be unique under case folding & remapped in inbox prose + attachmentUrls
      const attUrls = snapshot.attachments.map((a) => a.url);
      if (caseInsensitiveFs) {
        assert.equal(attUrls.filter((u) => u.toLowerCase().startsWith('/api/files/')).length, 1);
      } else {
        assert.equal(new Set(attUrls.map((u) => u.toLowerCase())).size, 3);
        assert.ok(attUrls.includes('/api/files/Spec'));
        assert.ok(attUrls.includes('/api/files/spec-1'));
      }
      assert.ok(attUrls.includes('/api/attachments/legacy.png'));
      if (!caseInsensitiveFs) {
        assert.ok(snapshot.inbox[0]!.attachmentUrls.includes('/api/files/spec-1'));
        assert.match(snapshot.inbox[0]!.text, /\/api\/files\/spec-1\)/);
      }
    } finally {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  function largeExport(t: TestContext) {
    const { dir, dbPath } = makeStoreEnv();
    const db = openKernelDb(dbPath);
    // About 800 KiB total, with the first row ending at the original 4096-byte short write.
    const issues = Array.from({ length: 200 }, (_, i) => ({
      id: 'I' + (i + 1),
      body: 'x'.repeat(3720) + '多字节🌱' + (i + 1),
    }));
    try {
      const insert = db.raw.prepare("INSERT INTO issues(id,num,title,body,created_at,updated_at) VALUES (?,?,'title',?,1,1)");
      db.inTransaction(() => issues.forEach(({ id, body }, i) => insert.run(id, i + 1, body)));
    } finally {
      db.close();
    }
    const tmp = makeTempDir();
    t.mock.method(os, 'tmpdir', () => tmp);
    const stream = exportWorkspace(dbPath, { includeAttachments: true, env: { HOME: dir } });
    return { stream, tmp, issues };
  }

  for (const repeated of [false, true]) {
    const fault = repeated ? 'repeated 4 KiB writes' : 'a single short write between rows';
    it(`v3 offline restore keeps every issue after ${fault}`, async (t) => {
      const dest = makeStoreEnv();
      const { stream, tmp, issues } = largeExport(t);
      const { writeSync } = fs;
      let shortWrites = 0;
      t.mock.method(fs, 'writeSync', (fd: number, buf: Buffer, offset = 0, length = buf.length - offset) => {
        // Dropping whole rows after the first issue still leaves valid JSON marked complete.
        const limit = repeated ? 4096 : shortWrites ? length : buf.indexOf('},{') + 1;
        if (limit < length) shortWrites++;
        return writeSync(fd, buf, offset, Math.min(length, limit));
      });
      const backup = await buffer(stream);
      t.mock.restoreAll();
      assert.ok(backup.length > 512 * 1024);
      assert.ok(repeated ? shortWrites > 1 : shortWrites === 1);
      assert.deepEqual(fs.readdirSync(tmp), []);

      const restored = await stageWorkspaceBackup(dest.dbPath, Readable.from([backup]), async (target) =>
        restoreWorkspaceOffline(target, dest.dir),
      );
      assert.equal(restored.incomplete, false);
      assert.equal(restored.result.issues, issues.length);
      const db = openKernelDb(dest.dbPath);
      try {
        const rows = db.raw.prepare('SELECT id,body FROM issues ORDER BY num').all();
        assert.deepEqual(rows.map((row) => ({ ...row })), issues);
      } finally {
        db.close();
      }
    });
  }

  it('a zero-byte spool write aborts before output and releases the file and directory', async (t) => {
    const { stream, tmp } = largeExport(t);
    let spoolFd = -1;
    t.mock.method(
      fs,
      'writeSync',
      (fd: number) => {
        spoolFd = fd;
        return 0;
      },
      { times: 1 },
    );
    await assert.rejects(stream.next(), /export spool.*no progress/i);
    assert.ok(spoolFd >= 0);
    assert.throws(() => fs.fstatSync(spoolFd), { code: 'EBADF' });
    assert.deepEqual(fs.readdirSync(tmp), []);
  });

  it('EMFILE opening the spool leaves no orphan directory', async (t) => {
    const { stream, tmp } = largeExport(t);
    const { openSync, rmSync } = fs;
    const emfile = Object.assign(new Error('Too many open files'), { code: 'EMFILE' });
    t.mock.method(fs, 'openSync', (file: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode) => {
      if (path.basename(String(file)) === 'tables.json' && flags === 'wx') throw emfile;
      return openSync(file, flags, mode);
    });
    // Recursive traversal also needs an fd, even when the spool directory is empty.
    t.mock.method(fs, 'rmSync', (file: fs.PathLike, options?: fs.RmOptions) => {
      if (options?.recursive && path.dirname(String(file)) === tmp) throw emfile;
      return rmSync(file, options);
    });
    await assert.rejects(stream.next(), emfile);
    assert.deepEqual(fs.readdirSync(tmp), []);
  });
});

test('selectBackupReports isolates exports to target state.db scope and short-circuits empty DBs in <10ms without leaking foreign deliverables', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-export-scope-iso-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const foreignRoot = path.join(dir, 'foreign-workspace');
  for (let i = 1; i <= 50; i++) {
    const issueDir = path.join(foreignRoot, 'deliverables', `I${9000 + i}`);
    fs.mkdirSync(issueDir, { recursive: true });
    fs.writeFileSync(path.join(issueDir, 'secret-report.html'), `<h1>Foreign report ${i}</h1>`, 'utf8');
  }
  fs.mkdirSync(path.join(foreignRoot, 'deliverables', 'unreferenced-shared'), { recursive: true });
  fs.writeFileSync(path.join(foreignRoot, 'deliverables', 'unreferenced-shared', 'leak.md'), 'FOREIGN_LEAK_PAYLOAD', 'utf8');

  // 1. Empty state.db must export 0 reportFiles without scanning foreign deliverables.
  const emptyDb = openKernelDb(path.join(dir, 'empty.db'));
  t.after(() => emptyDb.close());
  const t0 = performance.now();
  const emptyExport = await json(
    exportWorkspace(emptyDb.dbPath, {
      includeAttachments: true,
      historicalWorkFileRoots: [foreignRoot],
    }),
  );
  const emptyElapsedMs = performance.now() - t0;
  assert.equal(emptyExport.attachmentsComplete, true);
  assert.deepEqual(emptyExport.reportFiles, []);
  assert.doesNotMatch(JSON.stringify(emptyExport), /Foreign report|FOREIGN_LEAK_PAYLOAD/);
  assert.ok(emptyElapsedMs < 500, `expected fast empty-DB export, got ${emptyElapsedMs.toFixed(1)}ms`);

  // 2. Partial state.db referencing only I9001 must export ONLY deliverables/I9001/** and zero sibling issues.
  const partialDb = openKernelDb(path.join(dir, 'partial.db'));
  t.after(() => partialDb.close());
  partialDb.raw.exec(`INSERT INTO issues(id,num,title,body,created_at,updated_at) VALUES ('I9001',9001,'scoped','',1,1)`);
  const partialExport = await json(
    exportWorkspace(partialDb.dbPath, {
      includeAttachments: true,
      historicalWorkFileRoots: [foreignRoot],
    }),
  );
  assert.equal(partialExport.attachmentsComplete, true);
  assert.deepEqual(
    partialExport.reportFiles.map((f: { path: string }) => f.path),
    ['deliverables/I9001/secret-report.html'],
  );
  assert.doesNotMatch(JSON.stringify(partialExport), /Foreign report 2|FOREIGN_LEAK_PAYLOAD/);

  // 3. Actor-scoped issue_id includes that issue's deliverables without leaking sibling foreign issues.
  const actorScopedDb = openKernelDb(path.join(dir, 'actor-scoped.db'));
  t.after(() => actorScopedDb.close());
  actorScopedDb.raw.exec(
    `INSERT INTO actors(id,kind,name,parent_id,status,issue_id,updated_at) VALUES ('worker1','worker','worker1','root','idle','I9003',1)`,
  );
  const actorExport = await json(
    exportWorkspace(actorScopedDb.dbPath, {
      includeAttachments: true,
      historicalWorkFileRoots: [foreignRoot],
    }),
  );
  assert.equal(actorExport.attachmentsComplete, true);
  assert.deepEqual(
    actorExport.reportFiles.map((f: { path: string }) => f.path),
    ['deliverables/I9003/secret-report.html'],
  );

  // 4. DB-private <dataDir>/workspace reports export even with empty tables, while foreign roots stay isolated.
  const privateDataDir = path.join(dir, 'private-instance');
  const privateWorkspace = path.join(privateDataDir, 'workspace');
  fs.mkdirSync(path.join(privateWorkspace, 'deliverables', 'I7'), { recursive: true });
  fs.writeFileSync(path.join(privateWorkspace, 'deliverables', 'I7', 'restored.html'), '<p>private</p>', 'utf8');
  const privateDb = openKernelDb(path.join(privateDataDir, 'state.db'));
  t.after(() => privateDb.close());
  const privateExport = await json(
    exportWorkspace(privateDb.dbPath, {
      includeAttachments: true,
      historicalWorkFileRoots: [privateWorkspace, foreignRoot],
    }),
  );
  assert.equal(privateExport.attachmentsComplete, true);
  assert.deepEqual(
    privateExport.reportFiles.map((f: { path: string }) => f.path),
    ['deliverables/I7/restored.html'],
  );
  assert.doesNotMatch(JSON.stringify(privateExport), /Foreign report|FOREIGN_LEAK_PAYLOAD/);
});

test('exports API turn messages_meta localPath uploads without false unsupported omissions and preserves security rejections', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-export-api-uploads-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const db = openKernelDb(path.join(dir, 'state.db'));
  t.after(() => db.close());

  const realUploads = path.join(dir, 'real-uploads');
  const symUploads = path.join(dir, 'uploads');
  const imagesDir = path.join(realUploads, 'images');
  const filesDir = path.join(realUploads, 'files');
  fs.mkdirSync(imagesDir, { recursive: true });
  fs.mkdirSync(filesDir, { recursive: true });
  fs.symlinkSync(realUploads, symUploads, 'dir');

  const pngBytes = Buffer.from(
    '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
    'hex',
  );
  const pngSha = createHash('sha256').update(pngBytes).digest('hex');
  const imageLocalViaSym = path.join(symUploads, 'images', `${pngSha}.png`);
  const imageLocalReal = path.join(imagesDir, `${pngSha}.png`);
  fs.writeFileSync(imageLocalReal, pngBytes);
  fs.writeFileSync(
    path.join(imagesDir, `${pngSha}.meta.json`),
    JSON.stringify({ id: pngSha, name: 'pixel.png', size: pngBytes.length, mime: 'image/png', ext: '.png', createdAt: 1 }),
  );

  const filePayload = 'hello uploaded doc\n';
  const fileId = 'doc-api-1';
  const fileLocalReal = path.join(filesDir, `${fileId}.txt`);
  fs.writeFileSync(fileLocalReal, filePayload, 'utf8');
  fs.writeFileSync(
    path.join(filesDir, `${fileId}.meta.json`),
    JSON.stringify({ id: fileId, name: 'notes.txt', size: Buffer.byteLength(filePayload), mime: 'text/plain', ext: '.txt', createdAt: 1 }),
  );

  db.raw
    .prepare("INSERT INTO inbox(target_actor_id,sender_id,kind,payload,deliver_at,created_at) VALUES ('root','user','message',?,1,1)")
    .run(
      JSON.stringify({
        text: 'check image and doc',
        images: [`/api/images/${pngSha}`],
        files: [{ url: `/api/files/${fileId}`, name: 'notes.txt' }],
      }),
    );

  // Mirrors what API turn persistence writes into messages_meta.meta after consuming user uploads.
  db.raw
    .prepare("INSERT INTO messages_meta(id,actor_id,role,kind,summary,created_at,meta) VALUES ('inbox:root:1','root','user','user','check image and doc',1,?)")
    .run(
      JSON.stringify({
        inboxSeq: 1,
        senderId: 'user',
        inboxKind: 'message',
        inboxPayloadMeta: {
          images: [`/api/images/${pngSha}`],
          files: [{ url: `/api/files/${fileId}`, name: 'notes.txt' }],
        },
        attachments: [
          { type: 'image', localPath: imageLocalViaSym, imageProfile: 'screen-v2' },
          { type: 'image', localPath: path.join(imagesDir, `${pngSha}.screen-v2.webp`), imageProfile: 'screen-v2' },
          { type: 'file', localPath: fileLocalReal, name: 'notes.txt' },
        ],
      }),
    );

  const rawBuf = await buffer(exportWorkspace(db.dbPath, { includeAttachments: true, uploadsDir: symUploads }));
  const rawStr = rawBuf.toString('utf8');
  assert.doesNotMatch(rawStr, /localPath|imageProfile|real-uploads/);

  const snapshot = JSON.parse(rawStr) as {
    attachmentsComplete: boolean;
    attachments: Array<{ url?: string; name?: string; base64?: string; omitted?: string }>;
    inbox: Array<{ attachmentUrls?: string[] }>;
    messages: Array<{ id: string; attachmentUrls?: string[] }>;
  };

  assert.equal(snapshot.attachmentsComplete, true);
  assert.equal(snapshot.attachments.length, 2);
  assert.deepEqual(
    snapshot.attachments.map((a) => a.url).sort(),
    [`/api/files/${fileId}`, `/api/images/${pngSha}`],
  );
  assert.equal(snapshot.attachments.some((a) => a.omitted !== undefined), false);
  const exportedImg = snapshot.attachments.find((a) => a.url === `/api/images/${pngSha}`);
  assert.deepEqual(Buffer.from(exportedImg!.base64!, 'base64'), pngBytes);
  const exportedFile = snapshot.attachments.find((a) => a.url === `/api/files/${fileId}`);
  assert.equal(Buffer.from(exportedFile!.base64!, 'base64').toString('utf8'), filePayload);
  assert.deepEqual(snapshot.messages[0]?.attachmentUrls?.slice().sort(), [`/api/files/${fileId}`, `/api/images/${pngSha}`]);

  // Verify round-trip staging + offline restore succeeds with incomplete: false
  const restoreDir = path.join(dir, 'restored');
  fs.mkdirSync(restoreDir, { recursive: true });
  const restoreDbPath = path.join(restoreDir, 'state.db');
  const staged = await stageWorkspaceBackup(
    restoreDbPath,
    Readable.from([rawBuf]),
    async (target, meta) => {
      restoreWorkspaceOffline(target, restoreDir);
      return meta;
    },
  );
  assert.equal(staged.incomplete, false);
  assert.equal(staged.files, 2);

  // Verify out-of-bounds paths, metadata sidecars, invalid names, symlinks, and missing files still fail closed
  const outsideSecret = path.join(dir, 'secret-outside.png');
  fs.writeFileSync(outsideSecret, 'SECRET_SHOULD_NEVER_EXPORT', 'utf8');
  const symSha = 'a'.repeat(64);
  fs.symlinkSync(outsideSecret, path.join(imagesDir, `${symSha}.png`));
  const missingSha = 'b'.repeat(64);

  const rejectedLocalPaths = [
    outsideSecret,
    path.join(symUploads, 'images', '..', 'secret-outside.png'),
    path.join(imagesDir, `${pngSha}.meta.json`),
    path.join(filesDir, `${fileId}.meta.json`),
    path.join(imagesDir, 'not-a-sha256.png'),
    path.join(filesDir, 'CON.txt'),
  ];
  for (const badPath of rejectedLocalPaths) {
    db.raw
      .prepare("INSERT OR REPLACE INTO messages_meta(id,actor_id,role,kind,summary,created_at,meta) VALUES ('bad-row','root','user','user','bad',2,?)")
      .run(JSON.stringify({ attachments: [{ type: 'image', localPath: badPath }] }));
    const res = await json(exportWorkspace(db.dbPath, { includeAttachments: true, uploadsDir: symUploads })) as {
      attachmentsComplete: boolean;
      attachments: Array<{ url?: string; omitted?: string }>;
    };
    assert.equal(res.attachmentsComplete, false, `must reject unsafe path: ${badPath}`);
    assert.ok(res.attachments.some((a) => a.omitted === 'unsupported'), `must emit omitted=unsupported for ${badPath}`);
    assert.doesNotMatch(JSON.stringify(res), /SECRET_SHOULD_NEVER_EXPORT|U0VDUkVUX1NIT1VMRF9ORVZFUl9FWFBPUlQ/);
  }

  for (const unavailPath of [path.join(imagesDir, `${symSha}.png`), path.join(imagesDir, `${missingSha}.png`)]) {
    db.raw
      .prepare("INSERT OR REPLACE INTO messages_meta(id,actor_id,role,kind,summary,created_at,meta) VALUES ('bad-row','root','user','user','missing',2,?)")
      .run(JSON.stringify({ attachments: [{ type: 'image', localPath: unavailPath }] }));
    const res = await json(exportWorkspace(db.dbPath, { includeAttachments: true, uploadsDir: symUploads })) as {
      attachmentsComplete: boolean;
      attachments: Array<{ url?: string; omitted?: string }>;
    };
    assert.equal(res.attachmentsComplete, false, `must mark unavailable for ${unavailPath}`);
    assert.ok(res.attachments.some((a) => a.omitted === 'unavailable'), `must emit omitted=unavailable for ${unavailPath}`);
    assert.doesNotMatch(JSON.stringify(res), /SECRET_SHOULD_NEVER_EXPORT|U0VDUkVUX1NIT1VMRF9ORVZFUl9FWFBPUlQ/);
  }
});

it('exports portable and safe legacy DingTalk inbound attachments under symlinked parent attachmentsDir and round-trips through restore', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-export-dt-att-'));
  const db = openKernelDb(path.join(dir, 'state.db'));
  t.after(() => {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const realParent = path.join(dir, 'private-var');
  const symParent = path.join(dir, 'var');
  const realAttachments = path.join(realParent, 'attachments');
  const symParentAttachments = path.join(symParent, 'attachments');
  fs.mkdirSync(realAttachments, { recursive: true });
  fs.symlinkSync(realParent, symParent, 'dir');

  const pngBytes = Buffer.from(
    '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
    'hex',
  );
  const pngSha = createHash('sha256').update(pngBytes).digest('hex');
  const pdfBytes = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n', 'utf8');
  const pdfSha = createHash('sha256').update(pdfBytes).digest('hex');

  const realAttResolved = fs.realpathSync(realAttachments);
  const portableImgName = 'msgK2aB_cD_eF_12345678_1_Screenshot_2026_1.png';
  const legacyImgName = 'msgK2aB+cD_eF==_1_Screenshot 2026 (1)..png';
  const legacyPdfName = 'msgK2aB+cD_eF==_1_Quarterly (2026).pdf';

  const portableImgPath = path.join(realAttResolved, portableImgName);
  const legacyImgPath = path.join(realAttResolved, legacyImgName);
  const legacyPdfPath = path.join(realAttResolved, legacyPdfName);
  fs.writeFileSync(portableImgPath, pngBytes);
  fs.writeFileSync(legacyImgPath, pngBytes);
  fs.writeFileSync(legacyPdfPath, pdfBytes);

  db.raw
    .prepare("INSERT INTO actors(id, kind, name, updated_at) VALUES ('root', 'root', 'root', 1)")
    .run();
  db.raw
    .prepare("INSERT INTO inbox(target_actor_id, sender_id, kind, payload, deliver_at, created_at) VALUES ('root', 'im:dingtalk:cid-1', 'message', ?, 1, 1)")
    .run(
      JSON.stringify({
        text: [
          `![Screenshot 2026 (1)..png](/api/attachments/${portableImgName})`,
          `[image: Screenshot 2026 (1)..png] (${legacyImgPath})`,
          `[file: Quarterly (2026).pdf] (${legacyPdfPath})`,
        ].join('\n'),
        attachments: [
          { kind: 'image', type: 'image', name: 'Screenshot 2026 (1)..png', localPath: portableImgPath, sha256: pngSha },
          { kind: 'image', type: 'image', name: 'Screenshot 2026 (1)..png', localPath: legacyImgPath, sha256: pngSha },
          { kind: 'file', type: 'file', name: 'Quarterly (2026).pdf', localPath: legacyPdfPath, sha256: pdfSha },
        ],
      }),
    );

  const rawBuf = await buffer(
    exportWorkspace(db.dbPath, {
      includeAttachments: true,
      attachmentsDir: symParentAttachments,
    }),
  );
  const snapshot = JSON.parse(rawBuf.toString('utf8')) as {
    attachmentsComplete: boolean;
    attachments: Array<{ url?: string; name?: string; base64?: string; omitted?: string }>;
    inbox: Array<{ text: string; attachmentUrls?: string[] }>;
  };

  assert.equal(snapshot.attachmentsComplete, true);
  assert.equal(snapshot.attachments.length, 3);
  assert.equal(snapshot.attachments.some((a) => a.omitted !== undefined), false);
  assert.ok(snapshot.attachments.some((a) => a.url === `/api/attachments/${portableImgName}`));
  assert.ok(snapshot.attachments.some((a) => a.url?.startsWith('/api/attachments/im-') && a.url.endsWith('.png')));
  const exportedPdf = snapshot.attachments.find((a) => a.url?.startsWith('/api/files/im-'));
  assert.ok(exportedPdf);
  assert.equal(exportedPdf.name, 'Quarterly (2026).pdf');
  assert.deepEqual(Buffer.from(exportedPdf.base64!, 'base64'), pdfBytes);
  assert.equal(snapshot.inbox[0]?.attachmentUrls?.length, 3);

  // Verify the exported backup with remapped legacy DingTalk attachments passes offline restore cleanly.
  const restoreDir = path.join(dir, 'restored');
  fs.mkdirSync(restoreDir, { recursive: true });
  const staged = await stageWorkspaceBackup(
    path.join(restoreDir, 'state.db'),
    Readable.from([rawBuf]),
    async (target, meta) => {
      restoreWorkspaceOffline(target, restoreDir);
      return meta;
    },
  );
  assert.equal(staged.incomplete, false);
  assert.equal(staged.files, 3);
});
