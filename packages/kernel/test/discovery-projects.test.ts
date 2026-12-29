import assert from 'node:assert/strict';
import path from 'node:path';
import { it, type TestContext } from 'node:test';
import { currentDiscoverySelection, readDiscoveryProjects } from '../../store/src/index.ts';
import { bindDiscoveryIssue, claimDiscoveryProjects } from '../src/protocol/handlers/discovery-projects.ts';
import { openTempKernelDb } from './helpers.ts';

function inventory(t: TestContext) {
  const { db, dir, cleanup } = openTempKernelDb();
  t.after(cleanup);
  const shop = path.join(dir, 'shop');
  const alpha = path.join(dir, 'alpha');
  const app = path.join(dir, 'export app');
  const chinese = path.join(dir, '商城项目');
  const roots = [shop, alpha, app, path.join(dir, 'other', 'export app'), chinese, path.join(dir, '当前')];
  db.raw.prepare("INSERT INTO actors(id, kind, name, work_dir, updated_at) VALUES ('root','root','Master',?,1)").run(dir);
  const post = db.raw.prepare(`INSERT INTO inbox(target_actor_id, sender_id, kind, payload, ref_id, deliver_at, created_at)
    VALUES ('root','user',?,?,?,1,1)`);
  function route(payload: object, issue: string | null = null) {
    const seq = Number(post.run(issue ? 'issue_say' : 'user_message', JSON.stringify(payload), issue).lastInsertRowid);
    return { seq, ref_id: issue, created_at: 1, mutation_id: null, main_chat: 1 };
  }
  function claim(payload: object) {
    claimDiscoveryProjects(db.raw, 'root', [route(payload)], 1);
    return readDiscoveryProjects(db.raw, 'root')?.selected;
  }
  const scan = (projects = roots) => claim({ discovery: {
    id: crypto.randomUUID(), started: 1, results: [{ kind: 'repo', dir }],
    takeover: { projects: projects.map(path => ({ path, sources: ['root'] })) },
  } });
  scan();
  const state = () => readDiscoveryProjects(db.raw, 'root')!;
  function reply(...issues: string[]) {
    claimDiscoveryProjects(db.raw, 'root', issues.map(id => route({ text: '确认' }, id)), 1);
    return currentDiscoverySelection(state());
  }
  return { db, shop, alpha, app, chinese, state, scan, reply, say: (text: string) => claim({ text }) };
}

it('retains only existing issues at the same authorized paths across inventories in one workspace', (t) => {
  const { db, shop, alpha, state, scan, reply, say } = inventory(t);
  db.raw.exec(`INSERT INTO issues(id, num, title, status, created_at, updated_at) VALUES
    ('I1', 1, 'first', 'doing', 1, 1), ('I2', 2, 'second', 'doing', 1, 1), ('I3', 3, 'third', 'done', 1, 1)`);
  say('shop');
  bindDiscoveryIssue(db.raw, 'root', 'I1', 'first', 1);
  bindDiscoveryIssue(db.raw, 'root', 'I3', 'third', 1);
  bindDiscoveryIssue(db.raw, 'root', 'I4', 'deleted', 1);
  say('切到 alpha');
  bindDiscoveryIssue(db.raw, 'root', 'I2', 'second', 1);
  assert.equal(reply('I1'), shop);
  scan([shop, path.join(state().workspace, 'other', 'alpha')]);
  assert.deepEqual(state().issues, { I1: shop, I3: shop });
  assert.equal(state().selected, undefined);
  assert.equal(state().turn, undefined);
  scan([alpha, shop]);
  assert.equal(reply('I2'), undefined);
  assert.equal(reply('I1'), shop);
  db.raw.prepare("UPDATE actors SET work_dir = ? WHERE id = 'root'").run(alpha);
  scan([alpha, shop]);
  assert.equal(reply('I1'), undefined);
});

it('keeps the claimed project through negations, questions, incidental mentions and subsequent edits', (t) => {
  const { shop, say } = inventory(t);
  assert.equal(say('继续推进 shop'), shop);
  for (const text of [
    '接着做当前项目', '不要切到 alpha，继续当前项目', '别切到 alpha', '不是切到 alpha',
    '这次发的是 alpha 版吗？', '参考 alpha 的实现', 'alpha', '切到 alpha 吗', '切到 alpha？',
    '切到 alpha 版', '文档里写着“切到 alpha”', '不要切到别处，继续当前项目',
    '切到 alpha-old', '切到 https://example.org/alpha', '切到 /other/alpha', '切到 alpha 或 shop',
    '切到 alpha，还是留在 shop？', '切到 alpha，再切回 shop', 'do not switch to alpha',
    '继续推进当前项目，参考 alpha', '继续推进 alpha 版发布',
    '把当前项目标题里的 draft 改成 ready',
  ]) assert.equal(say(text), shop, text);
});

it('accepts an initial name and explicit changes to a unique project or exact path', (t) => {
  const { shop, alpha, app, chinese, say } = inventory(t);
  assert.equal(say('这次发的是 alpha 版吗？'), undefined);
  assert.equal(say('shop'), shop);
  assert.equal(say('切到 alpha'), alpha);
  assert.equal(say('接着做当前项目'), alpha);
  assert.equal(say('请切换到 `shop` 项目。'), shop);
  assert.equal(say('继续推进 alpha'), alpha);
  assert.equal(say('切到 export app'), alpha);
  assert.equal(say(`切到 ${app}`), app);
  assert.equal(say('切换到商城项目，继续推进'), chinese);
  assert.equal(say('Please switch to alpha.'), alpha);
});

it('limits parallel reads to unique requested roots and preserves the main selection', (t) => {
  const { shop, alpha, say, state } = inventory(t);
  say('shop');
  say('shop 和 alpha 分工推进');
  assert.deepEqual(state().turn?.reads, [shop, alpha]);
  assert.equal(currentDiscoverySelection(state()), undefined);
  for (const text of ['继续', '不要同时推进 shop 和 alpha', '同时推进 shop 和 alpha？', '分别推进 shop 和 export app']) {
    say(text);
    assert.equal(state().turn, undefined, text);
    assert.equal(currentDiscoverySelection(state()), shop);
  }
});

it('does not inherit main chat for an unbound issue or a batch of unrelated replies', (t) => {
  const { shop, say, reply } = inventory(t);
  say('shop');
  assert.equal(reply('I1'), undefined);
  assert.equal(reply('I1', 'I2'), undefined);
  assert.equal(say('继续'), shop);
});
