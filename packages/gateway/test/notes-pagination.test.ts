import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { it } from 'node:test';
import { startKernel } from '../../kernel/src/index.ts';
import { buildSystemPrompt } from '../../runner/src/prompt-builder.ts';
import type { PromptTruncationInfo } from '../../runner/src/turn-telemetry.ts';
import { remoteContextAsync } from '../../node/src/index.ts';
import { ReadOnlyLocalStore, listPinnedNotesForActor } from '../../store/src/index.ts';
import { startGateway } from '../src/server.ts';

it('owner can manage workspace pins without modifying ordinary notes or widening existing scopes', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-pins-'));
  const paths = { stateDbPath: path.join(dir, 'state.db'), tracesDir: path.join(dir, 'traces'), socketPath: path.join(dir, 'kernel.sock') };
  const kernel = await startKernel(paths, {});
  try {
    kernel.db.raw.exec(`
      INSERT INTO messages_meta (id, actor_id, role, kind, summary, token_count, cost_cents, created_at, meta)
      VALUES ('n1', 'root', 'assistant', 'note', 'one', 0, 0, 100, '{}'),
             ('note7', 'worker', 'system', 'note', 'two', 0, 0, 100, '{"systemPin":true,"scope":"actor:worker","topic":"topic","pinnedBy":"worker","sources":["n1"]}')
    `);
    const gw = await startGateway({ ...paths, host: '127.0.0.1', port: 0, requireAuth: true, authPassphrase: 'test-owner-passphrase', editorToken: 'test-editor-token' });
    try {
      const url = gw.address().url + '/api/notes';
      const editor = { authorization: 'Bearer test-editor-token' };
      assert.equal((await fetch(url + '?systemPin=true', { headers: editor })).status, 403);
      assert.equal((await fetch(url, { method: 'POST' })).status, 401);
      for (const method of ['PUT', 'DELETE']) {
        assert.equal((await fetch(url + '/note7', { method, headers: editor })).status, 403);
      }
      const login = await fetch(gw.address().url + '/api/session', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ passphrase: 'test-owner-passphrase' }),
      });
      const cookie = login.headers.get('set-cookie')?.split(';')[0];
      assert.ok(cookie);
      const write = (method: string, suffix: string, text?: string) => fetch(url + suffix, {
        method, headers: { cookie, 'content-type': 'application/json' }, body: text === undefined ? undefined : JSON.stringify({ text }),
      });
      const list = async () => (await (await fetch(url + '?systemPin=true', { headers: { cookie } })).json() as { notes: unknown[] }).notes;
      assert.deepEqual(await list(), [{ id: 'note7', text: 'two' }]);
      assert.equal((await write('POST', '', '  ')).status, 400);
      assert.equal((await write('PUT', '/n1', 'bad')).status, 404);
      assert.equal((await write('DELETE', '/n1')).status, 404);
      const created = await write('POST', '', '# Hello');
      const data = await created.json() as { id: string };
      assert.equal(created.status, 200, JSON.stringify(data));
      const text = '  Markdown\n' + '正文'.repeat(600);
      const edited = await write('PUT', '/note7', text);
      assert.equal(edited.status, 200, await edited.text());
      assert.deepEqual(await list(), [{ id: data.id, text: '# Hello' }, { id: 'note7', text }]);
      const row = kernel.db.raw.prepare("SELECT actor_id, meta FROM messages_meta WHERE id='note7'").get()!;
      assert.equal(row.actor_id, 'worker');
      const { pinnedAt, ...meta } = JSON.parse(String(row.meta));
      assert.ok(pinnedAt > 0);
      assert.deepEqual(meta, {
        content: text, systemPin: true, scope: 'actor:worker', topic: 'topic', topicSource: 'explicit', pinnedBy: 'worker', sources: ['n1'],
      });
      // A custom topic stays custom even when an intermediate edit matches it.
      assert.equal((await write('PUT', '/note7', 'topic')).status, 200);
      assert.equal((await write('PUT', '/note7', 'replacement')).status, 200);
      assert.equal(listPinnedNotesForActor(kernel.db.raw, { id: 'worker', kind: 'worker' })
        .find(pin => pin.id === 'note7')?.topic, 'topic');
      const denied = await fetch(url + '/note7', { method: 'DELETE', headers: { cookie, origin: 'https://unrelated.example' } });
      assert.equal(denied.status, 403);
      assert.equal((await write('DELETE', '/note7')).status, 200);
      assert.equal((await write('DELETE', '/note7')).status, 404);
      assert.deepEqual(await list(), [{ id: data.id, text: '# Hello' }]);
      // Console edits send only text. Both fresh audiences must see the edited topic.
      kernel.db.raw.prepare("UPDATE messages_meta SET meta=json_remove(meta, '$.topicSource') WHERE id=?").run(data.id);
      for (const rule of ['所有周报都用英文。', '所有周报都用中文。']) {
        assert.equal((await write('PUT', '/' + data.id, rule)).status, 200);
        assert.deepEqual(await list(), [{ id: data.id, text: rule }]);
        for (const actor of [{ id: 'root', kind: 'root' }, { id: 'worker-1', kind: 'worker', parentId: 'root' }]) {
          const [pin] = listPinnedNotesForActor(kernel.db.raw, actor);
          assert.equal(pin.topic, rule);
          assert.equal(pin.content, rule);
        }
      }
      assert.equal((await fetch(url + '/note7', { headers: { cookie } })).status, 200);
    } finally { await gw.close(); }
  } finally {
    await kernel.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it('fresh prompts follow Settings order and report only omitted in-scope pins', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-pins-limit-'));
  const paths = { stateDbPath: path.join(dir, 'state.db'), tracesDir: path.join(dir, 'traces'), socketPath: path.join(dir, 'kernel.sock') };
  const kernel = await startKernel(paths, {});
  const db = kernel.db.raw;
  db.exec(`INSERT INTO actors (id, kind, name, parent_id, status, updated_at)
    VALUES ('root', 'root', 'Master', NULL, 'idle', 1), ('w', 'worker', 'Worker', 'root', 'idle', 1)`);
  const gw = await startGateway({ ...paths, host: '127.0.0.1', port: 0, requireAuth: false });
  const store = new ReadOnlyLocalStore({ dbPath: paths.stateDbPath, tracesDir: paths.tracesDir });
  t.after(async () => {
    store.close();
    await gw.close();
    await kernel.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const url = gw.address().url + '/api/notes';
  async function write(method: string, suffix: string, text?: string) {
    const res = await fetch(url + suffix, {
      method, headers: { 'content-type': 'application/json' }, body: text && JSON.stringify({ text }),
    });
    assert.equal(res.status, 200, await res.text());
  }
  const ids = (prompt: string) => Array.from(prompt.matchAll(/^- \[(note\d+)\]/gm), m => m[1]);
  async function check(total: 50 | 51, newest: string) {
    const { notes } = await (await fetch(url + '?systemPin=true')).json() as { notes: { id: string; text: string }[] };
    assert.equal(notes.length, total);
    assert.deepEqual(notes[0], { id: 'note51', text: newest });
    const expected = notes.slice(0, 50).map(n => n.id);
    for (const id of ['root', 'w']) {
      const truncations: PromptTruncationInfo[] = [];
      const prompt = buildSystemPrompt({
        actor: store.actors.get(id)!, model: 'test', store, onTruncation: info => truncations.push(info),
      });
      assert.deepEqual(ids(prompt), expected);
      assert.ok(prompt.includes(newest));
      if (total > 50) assert.match(prompt, /1 more pinned note omitted due to 50-note limit/);
      else assert.doesNotMatch(prompt, /pinned notes? omitted/);
      assert.equal(truncations.length, total - 50);
      if (total > 50) {
        assert.equal(truncations[0].droppedEntries, 1);
        assert.deepEqual(truncations[0].sources, ['pinned_memories']);
        assert.ok(truncations[0].rawBytes > truncations[0].keptBytes);
      }
    }
    const candidate = { actorId: 'w', kind: 'worker' };
    const remote = await remoteContextAsync(candidate, db);
    assert.deepEqual(ids(remote.systemPrompt), expected);
    assert.equal(remote.systemPrompt.includes('omitted'), total > 50);
    assert.match(remote.systemPrompt, /no local `ctx` control-plane channel[\s\S]*never invoke `ctx`/);
  }

  for (let n = 1; n <= 50; n++) await write('POST', '', '规则' + n);
  await write('POST', '', '周报用中文');
  await check(51, '周报用中文');
  await write('PUT', '/note51', '周报用简体中文');
  // Same-millisecond writes must use the same tiebreaker as Settings.
  db.exec("UPDATE messages_meta SET created_at = 100 WHERE kind = 'note'");
  await check(51, '周报用简体中文');
  await write('DELETE', '/note1');
  await check(50, '周报用简体中文');
});
