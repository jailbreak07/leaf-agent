import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { it } from 'node:test';
import { runLeafSetupCli } from '../../cli/src/doctor-setup.ts';
import { fetchJson, postJson } from './helpers/http.ts';
import { startGatewayStack } from './helpers/stack.ts';

it('previews CLI history, indexes only selected projects, excludes imports from backups and clears the index', async t => {
  const { baseUrl, dir, db, cleanup } = await startGatewayStack({
    prefix: 'leaf-history-',
    gatewayOptions: ({ dir }) => ({ requireAuth: false, env: { HOME: dir, USERPROFILE: dir } }),
  });
  t.after(cleanup);
  const home = fs.realpathSync(dir);
  const projectPath = path.join(home, 'workspace');
  const otherPath = path.join(home, 'other');
  const sessionDir = path.join(home, '.claude', 'projects', 'demo');
  for (const folder of [projectPath, otherPath, sessionDir]) fs.mkdirSync(folder, { recursive: true });
  const marker = 'orchidworkspace';
  const history = [projectPath, otherPath].map((cwd, i) => JSON.stringify({
    type: 'user', cwd, timestamp: new Date().toISOString(),
    message: { role: 'user', content: i ? 'other project' : `continue ${marker}` },
  })).join('\n');
  const file = path.join(sessionDir, 'session.jsonl');
  fs.writeFileSync(file, history + '\n');

  const endpoint = baseUrl + '/api/onboarding/cli-history';
  const search = async () => {
    const result = await fetchJson<{
      hits: { id: string; message_kind?: string; source_kind?: string; source_id?: string; from?: string }[];
    }>(`${baseUrl}/api/search?q=${marker}&scope=messages&view=console`);
    assert.equal(result.status, 200);
    return result.body.hits;
  };
  const indexed = () => db.raw.prepare('SELECT rowid FROM messages_meta_fts_v2 WHERE messages_meta_fts_v2 MATCH ?').all(marker);
  const preview = await fetchJson<{ projects: { projectPath: string; segmentCount: number }[] }>(endpoint);
  assert.equal(preview.status, 200);
  assert.equal(preview.body.projects.length, 2);
  assert.equal(preview.body.projects.find(project => project.projectPath === projectPath)?.segmentCount, 1);
  assert.equal((preview.body.projects[0] as Record<string, unknown>).segments, undefined);
  assert.deepEqual(indexed(), []);
  assert.equal((await fetchJson(endpoint + '/import')).status, 405);

  const selection = { projects: [projectPath] };
  const imported = await postJson(endpoint + '/import', selection);
  assert.equal(imported.status, 200, imported.rawText);
  assert.deepEqual(imported.body, { ok: true, imported: 1, skipped: 0 });
  assert.deepEqual((await postJson(endpoint, selection)).body, { ok: true, imported: 0, skipped: 1 });
  assert.equal(indexed().length, 1);
  const hits = await search();
  assert.equal(hits.length, 1);
  assert.match(hits[0]!.id, /^cli-history-/);
  assert.equal(hits[0]!.message_kind, 'cli_history');
  assert.equal(hits[0]!.source_kind, 'claude');
  assert.equal(hits[0]!.source_id, projectPath);
  assert.equal(hits[0]!.from, 'claude');

  const record = await fetchJson<{ text: string; from: string; refs?: { source?: string; projectPath?: string } }>(
    `${baseUrl}/api/record/${encodeURIComponent(hits[0]!.id)}`,
  );
  assert.equal(record.status, 200);
  assert.equal(record.body.text, `continue ${marker}`);
  assert.equal(record.body.from, 'claude');
  assert.equal(record.body.refs?.source, 'claude');
  assert.equal(record.body.refs?.projectPath, projectPath);

  const backup = await fetchJson(baseUrl + '/api/workspace/export');
  assert.equal(backup.status, 200);
  assert.ok(Array.isArray(backup.body.messages));
  assert.ok(!backup.rawText.includes(marker));
  assert.ok(!backup.rawText.includes(hits[0]!.id));

  assert.equal((await fetchJson(endpoint + '/import', { method: 'DELETE' })).status, 405);
  const deleted = await fetchJson(endpoint, { method: 'DELETE' });
  assert.equal(deleted.status, 200);
  assert.equal(deleted.body.deleted, 1);
  assert.deepEqual(indexed(), []);
  assert.deepEqual(await search(), []);
  assert.equal(fs.readFileSync(file, 'utf8'), history + '\n');
});

it('leaf setup import-history preserves source filters with separate and inline flag values', async t => {
  const { baseUrl, dir, cleanup } = await startGatewayStack({
    prefix: 'leaf-source-',
    gatewayOptions: ({ dir }) => ({ requireAuth: false, env: { HOME: dir, USERPROFILE: dir } }),
  });
  t.after(cleanup);
  const cwd = fs.realpathSync(dir);
  const write = (folder: string, record: object) => {
    const dest = path.join(cwd, folder);
    fs.mkdirSync(dest, { recursive: true });
    fs.writeFileSync(path.join(dest, 'session.jsonl'), JSON.stringify({ cwd, ...record }) + '\n');
  };
  write('.claude/projects/demo', { type: 'user', message: { role: 'user', content: 'review changes' } });
  write('.codex/sessions', { type: 'event_msg', payload: { type: 'user_message', message: 'review tests' } });
  const run = async (args: string[], expected = 0) => {
    let output = '', error = '';
    const exit = await runLeafSetupCli(['import-history', '--gateway-url', baseUrl, ...args], {
      env: { HOME: cwd, USERPROFILE: cwd, LEAF_GATEWAY_URL: baseUrl + '/wrong' },
      stdout: chunk => { output += chunk; }, stderr: chunk => { error += chunk; },
    });
    assert.equal(exit, expected, error);
    return output && JSON.parse(output);
  };
  assert.equal((await run(['--apply', '--project', cwd])).imported, 2);
  await run(['--clear', '--source'], 2);
  await run(['--clear', '--source='], 2);
  assert.equal((await run(['--clear', '--source', 'claude'])).deleted, 1);
  assert.equal((await run(['--clear', '--source=codex'])).deleted, 1);
});

it('imports only the exact selected project when git repositories are nested', async t => {
  const { baseUrl, dir, db, cleanup } = await startGatewayStack({
    prefix: 'leaf-history-nested-',
    gatewayOptions: ({ dir }) => ({ requireAuth: false, env: { HOME: dir, USERPROFILE: dir } }),
  });
  t.after(cleanup);
  const home = fs.realpathSync(dir);
  const outer = path.join(home, 'Outer');
  const inner = path.join(outer, 'Inner');
  const claudeDir = path.join(home, '.claude', 'projects', 'nested');
  const codexDir = path.join(home, '.codex', 'sessions', '2026', '12', '29');
  for (const folder of [outer, inner, claudeDir, codexDir]) fs.mkdirSync(folder, { recursive: true });
  // Minimal git markers are sufficient for the scanner's read-only discovery.
  for (const repo of [outer, inner]) {
    fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  }
  const now = new Date().toISOString();
  const writeClaude = (cwd: string, text: string, file: string) => fs.writeFileSync(
    path.join(claudeDir, file), JSON.stringify({ type: 'user', cwd, timestamp: now,
      message: { role: 'user', content: text } }) + '\n',
  );
  writeClaude(outer, 'outer-claude-nested-regression', 'outer.jsonl');
  writeClaude(inner, 'inner-claude-nested-regression', 'inner.jsonl');
  const writeCodex = (cwd: string, text: string, file: string) => fs.writeFileSync(
    path.join(codexDir, file), JSON.stringify({ type: 'response_item', cwd, timestamp: now,
      payload: { type: 'message', role: 'user', content: text } }) + '\n',
  );
  writeCodex(outer, 'outer-codex-nested-regression', 'outer-codex.jsonl');
  writeCodex(inner, 'inner-codex-nested-regression', 'inner-codex.jsonl');

  const endpoint = baseUrl + '/api/onboarding/cli-history';
  const preview = await fetchJson<{ projects: { projectPath: string; segmentCount: number }[] }>(endpoint);
  assert.equal(preview.status, 200);
  assert.deepEqual(preview.body.projects.map(project => [project.projectPath, project.segmentCount]), [
    [outer, 2], [inner, 2],
  ]);

  const search = async (query: string) => {
    const result = await fetchJson<{ hits: { id: string }[] }>(`${baseUrl}/api/search?q=${query}&scope=messages`);
    assert.equal(result.status, 200);
    return result.body.hits;
  };
  const outerImport = await postJson(endpoint + '/import', { projects: [outer] });
  assert.equal(outerImport.status, 200, outerImport.rawText);
  assert.deepEqual(outerImport.body, { ok: true, imported: 2, skipped: 0 });
  assert.equal((await search('outer-claude-nested-regression')).length, 1);
  assert.equal((await search('outer-codex-nested-regression')).length, 1);
  assert.equal((await search('inner-claude-nested-regression')).length, 0);
  assert.equal((await search('inner-codex-nested-regression')).length, 0);
  const innerRows = db.raw.prepare(
    "SELECT COUNT(*) AS count FROM messages_meta WHERE kind = 'cli_history' AND json_extract(meta, '$.projectPath') = ?",
  ).get(inner);
  assert.equal(Number(innerRows?.count ?? 0), 0);

  const bothImport = await postJson(endpoint + '/import', { projects: [outer, inner] });
  assert.equal(bothImport.status, 200, bothImport.rawText);
  assert.deepEqual(bothImport.body, { ok: true, imported: 2, skipped: 2 });
  assert.equal((await search('inner-claude-nested-regression')).length, 1);
  assert.equal((await search('inner-codex-nested-regression')).length, 1);
});

it('imports explicitly selected valid projects even when more than 32 projects exist without breaking nested isolation', async t => {
  const { baseUrl, dir, cleanup } = await startGatewayStack({
    prefix: 'leaf-history-top32-',
    gatewayOptions: ({ dir }) => ({ requireAuth: false, env: { HOME: dir, USERPROFILE: dir } }),
  });
  t.after(cleanup);
  const home = fs.realpathSync(dir);
  const sessionDir = path.join(home, '.claude', 'projects', 'many');
  fs.mkdirSync(sessionDir, { recursive: true });
  const now = Date.now();
  const lines: string[] = [];
  const projects: string[] = [];

  // Create 36 projects with duplicate basenames; team-00/web is the oldest (rank #36).
  for (let i = 0; i < 36; i += 1) {
    const projectDir = path.join(home, `team-${String(i).padStart(2, '0')}`, 'web');
    fs.mkdirSync(projectDir, { recursive: true });
    projects.push(projectDir);
    lines.push(JSON.stringify({
      type: 'user',
      cwd: projectDir,
      timestamp: new Date(now - (36 - i) * 60_000).toISOString(),
      message: { role: 'user', content: `marker-project-${String(i).padStart(2, '0')}-token` },
    }));
  }

  // Also nest a child git repo inside team-00/web so we verify nearest-root isolation still holds.
  fs.mkdirSync(path.join(projects[0]!, '.git'), { recursive: true });
  fs.writeFileSync(path.join(projects[0]!, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  const nestedChild = path.join(projects[0]!, 'nested-child');
  fs.mkdirSync(path.join(nestedChild, '.git'), { recursive: true });
  fs.writeFileSync(path.join(nestedChild, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  lines.push(JSON.stringify({
    type: 'user',
    cwd: nestedChild,
    timestamp: new Date(now - 37 * 60_000).toISOString(),
    message: { role: 'user', content: 'marker-nested-child-excluded-token' },
  }));

  fs.writeFileSync(path.join(sessionDir, 'session.jsonl'), `${lines.join('\n')}\n`);

  const endpoint = baseUrl + '/api/onboarding/cli-history';
  const imported = await postJson(endpoint + '/import', { projects: [projects[0]!] });
  assert.equal(imported.status, 200, imported.rawText);
  assert.deepEqual(imported.body, { ok: true, imported: 1, skipped: 0 });

  const search = async (query: string) => {
    const result = await fetchJson<{ hits: { id: string }[] }>(`${baseUrl}/api/search?q=${query}&scope=messages`);
    assert.equal(result.status, 200);
    return result.body.hits;
  };
  assert.equal((await search('marker-project-00-token')).length, 1);
  assert.equal((await search('marker-nested-child-excluded-token')).length, 0);

  // Importing the same project a second time reports skipped: 1, imported: 0.
  const duplicate = await postJson(endpoint + '/import', { projects: [projects[0]!] });
  assert.equal(duplicate.status, 200, duplicate.rawText);
  assert.deepEqual(duplicate.body, { ok: true, imported: 0, skipped: 1 });
});

it('rejects cross-site DELETE /api/onboarding/cli-history with 403 CSRF_ORIGIN_DENIED while allowing same-origin deletes', async t => {
  const { baseUrl, dir, db, cleanup } = await startGatewayStack({
    prefix: 'leaf-history-csrf-',
    gatewayOptions: ({ dir }) => ({
      requireAuth: true,
      authPassphrase: 'owner-history-passphrase',
      env: { HOME: dir, USERPROFILE: dir },
    }),
  });
  t.after(cleanup);

  const home = fs.realpathSync(dir);
  const projectPath = path.join(home, 'workspace');
  const sessionDir = path.join(home, '.claude', 'projects', 'csrf-demo');
  for (const folder of [projectPath, sessionDir]) fs.mkdirSync(folder, { recursive: true });
  const marker = 'csrfguardmarker';
  fs.writeFileSync(
    path.join(sessionDir, 'session.jsonl'),
    `${JSON.stringify({
      type: 'user',
      cwd: projectPath,
      timestamp: new Date().toISOString(),
      message: { role: 'user', content: `preserve ${marker}` },
    })}\n`,
  );

  // Establish an authenticated owner session cookie.
  const loginRes = await fetch(`${baseUrl}/api/session`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: baseUrl, 'Sec-Fetch-Site': 'same-origin' },
    body: JSON.stringify({ passphrase: 'owner-history-passphrase' }),
  });
  assert.equal(loginRes.status, 200);
  const setCookie = loginRes.headers.get('set-cookie');
  assert.ok(setCookie, 'expected owner session cookie');
  const cookieHeader = setCookie.split(';')[0]!;

  const endpoint = `${baseUrl}/api/onboarding/cli-history`;
  const imported = await fetchJson(endpoint + '/import', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Cookie: cookieHeader,
      Origin: baseUrl,
      'Sec-Fetch-Site': 'same-origin',
    },
    body: JSON.stringify({ projects: [projectPath] }),
  });
  assert.equal(imported.status, 200, imported.rawText);
  const indexed = () => db.raw.prepare('SELECT rowid FROM messages_meta_fts_v2 WHERE messages_meta_fts_v2 MATCH ?').all(marker);
  assert.equal(indexed().length, 1);

  // Cross-site DELETE with evil Origin + Sec-Fetch-Site: cross-site must be rejected before deletion.
  const crossSiteDelete = await fetchJson<{ code?: string }>(endpoint, {
    method: 'DELETE',
    headers: {
      Cookie: cookieHeader,
      Origin: 'https://evil.example',
      'Sec-Fetch-Site': 'cross-site',
    },
  });
  assert.equal(crossSiteDelete.status, 403, crossSiteDelete.rawText);
  assert.equal(crossSiteDelete.body.code, 'CSRF_ORIGIN_DENIED');
  assert.equal(indexed().length, 1, 'cross-site DELETE must not delete CLI history');

  // Sandboxed opaque Origin: null must also be rejected.
  const opaqueDelete = await fetchJson<{ code?: string }>(endpoint, {
    method: 'DELETE',
    headers: {
      Cookie: cookieHeader,
      Origin: 'null',
    },
  });
  assert.equal(opaqueDelete.status, 403, opaqueDelete.rawText);
  assert.equal(opaqueDelete.body.code, 'CSRF_ORIGIN_DENIED');
  assert.equal(indexed().length, 1);

  // Same-origin owner DELETE succeeds and clears indexed CLI history.
  const sameOriginDelete = await fetchJson<{ ok?: boolean; deleted?: number }>(endpoint, {
    method: 'DELETE',
    headers: {
      Cookie: cookieHeader,
      Origin: baseUrl,
      'Sec-Fetch-Site': 'same-origin',
    },
  });
  assert.equal(sameOriginDelete.status, 200, sameOriginDelete.rawText);
  assert.equal(sameOriginDelete.body.ok, true);
  assert.equal(sameOriginDelete.body.deleted, 1);
  assert.equal(indexed().length, 0);
});
