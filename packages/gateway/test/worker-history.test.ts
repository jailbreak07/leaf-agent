import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { runFixtureTurn } from '../../runner/test/helpers/mock-turn.ts';
import { seedDefaultActors } from './helpers/fixtures.ts';
import { fetchJson, postJson } from './helpers/http.ts';
import { startGatewayStack } from './helpers/stack.ts';

const worker = 'del-sim-w1';
type Message = { ref: string; from: string; text: string; at: number };
type History = {
  rounds: { reply?: Message; trigger: { messages: Message[] } }[];
  directMessages?: Message[];
  workerMessages?: Message[];
};

async function branch(t: TestContext) {
  const stack = await startGatewayStack({
    createWorkDir: true,
    gatewayOptions: { requireAuth: false },
    seed(db, paths) {
      seedDefaultActors(db);
      db.raw.prepare("UPDATE actors SET model='openai/gpt-5.4', work_dir=?, budget_cents=500").run(paths.workDir);
    },
  });
  t.after(stack.cleanup);
  const { baseUrl, dbPath, socketPath, tracesDir, workDir } = stack;
  const api = baseUrl + '/api/';
  const agent = api + 'agents/' + worker;
  const read = async () => {
    const res = await fetchJson<History>(agent + '/rounds');
    assert.equal(res.status, 200, res.rawText);
    const { rounds, directMessages = [], workerMessages = [] } = res.body;
    return {
      replies: rounds.flatMap(r => r.reply ?? []),
      inputs: [...directMessages, ...rounds.flatMap(r => r.trigger.messages)],
      workerMessages,
    };
  };
  async function pair(question: string, answer: string, delegate = false) {
    const sent = await postJson<{ inboxSeq: number }>(api + 'say', { text: question, to: worker });
    assert.equal(sent.status, 200, sent.rawText);
    const seq = sent.body.inboxSeq;
    const turn = await runFixtureTurn({
      dbPath, socketPath, tracesDir, actorId: worker, sessionId: 'branch-' + seq,
      env: {
        HOME: workDir, TMPDIR: workDir, LEAF_STATE_DB: dbPath, LEAF_DATA_DIR: stack.dir,
        LEAF_TRACES_DIR: tracesDir, LEAF_KERNEL_SOCK: socketPath, LEAF_KERNEL_SOCKET: socketPath,
      },
      ...(delegate ? {
        delegateExecutor: {
          async runDelegate() { return { exitCode: 0, text: answer, stderr: '', durationMs: 5, events: [] }; },
        },
      } : {
        runtimeMode: 'api' as const,
        provider: {
          kind: 'mock' as const,
          async generate() {
            return { text: answer, stopReason: 'stop' as const, toolCalls: [], usage: { inputTokens: 30, outputTokens: 2, costCents: 1 } };
          },
        },
      }),
    });
    assert.equal(turn.status, 'completed', turn.reason);
    assert.deepEqual(turn.drainedInboxSeqs, [seq]);
    return seq;
  }
  async function remove(route: string) {
    const res = await fetchJson(api + route + '?confirm=true', { method: 'DELETE' });
    assert.equal(res.status, 200, res.rawText);
  }
  return { api, agent, read, pair, remove, sql: stack.db.raw };
}

for (const count of [1, 2]) {
  test(`deleting just the first question preserves the answer on cold reads (${count} turns)`, async t => {
    const { read, pair, remove, sql } = await branch(t);
    const seq = await pair('蓝莓定稿只报价格', '蓝莓每盒 20 元');
    if (count === 2) await pair('另报蜜桃', '蜜桃每个 6 元');
    const before = await read();
    assert.equal(before.replies.length, count);
    const first = before.replies.find(m => m.text === '蓝莓每盒 20 元')!;
    const mirror = 'inbox:' + worker + ':' + seq;
    await remove(count === 1 ? 'inbox/' + seq : 'messages/' + encodeURIComponent(mirror));
    assert.equal(sql.prepare('SELECT 1 FROM inbox WHERE seq=?').get(seq), undefined);
    assert.equal(sql.prepare('SELECT 1 FROM messages_meta WHERE id=?').get(mirror), undefined);
    const after = await read();
    assert.deepEqual(after.inputs, before.inputs.filter(m => m.ref !== 'inbox:' + seq));
    assert.deepEqual(after.replies, before.replies);
    await remove('messages/' + encodeURIComponent(first.ref));
    assert.deepEqual((await read()).replies, before.replies.filter(m => m.ref !== first.ref));
  });
}

test('deleting unrelated deliveries cannot publish background output', async t => {
  const { read, remove, sql } = await branch(t);
  const input = sql.prepare(`INSERT INTO inbox(target_actor_id,sender_id,kind,payload,created_at,deliver_at)
    VALUES (?,?,'user_message',?,1,?)`);
  const message = sql.prepare(`INSERT INTO messages_meta(id,actor_id,turn_id,role,kind,summary,created_at,meta)
    VALUES (?,?,?,?,?,'hidden',1,?)`);
  for (const [sender, extra, due] of [
    ['agent1', {}, 1], ['user', { cc: true }, 1], ['user', { issueId: 'I1' }, 1],
    ['user', { cancelled: true }, 1], ['user', {}, Date.now() + 60_000],
  ] as const) {
    const seq = input.run(worker, sender, JSON.stringify({ text: 'hidden', ...extra }), due).lastInsertRowid;
    const turn = 'turn' + seq;
    message.run('inbox:' + worker + ':' + seq, worker, turn, 'user', 'user', JSON.stringify({ inboxSeq: seq }));
    message.run('answer' + seq, worker, turn, 'assistant', 'delegate', '{}');
    await remove('inbox/' + seq);
  }
  assert.deepEqual((await read()).replies, []);
});

test('v3 export, reset and restore keep exited actors and their direct conversations', async t => {
  const { api, agent, read, pair, remove, sql } = await branch(t);
  const main = await postJson(api + 'say', { text: '主聊对照' });
  assert.equal(main.status, 200, main.rawText);
  const seq = await pair('只删这条提问', '保留第一条回答');
  await remove('inbox/' + seq);
  sql.prepare("UPDATE actors SET model='delegate:codex' WHERE id=?").run(worker);
  const longAnswer = '完成第一步。'.repeat(800) + '最后一行 token=1234567';
  const second = await pair('任务有什么进展？', longAnswer, true);
  const row = sql.prepare("SELECT summary,turn_id FROM messages_meta WHERE actor_id=? AND kind='delegate'").get(worker)!;
  assert.ok(Buffer.byteLength(String(row.summary), 'utf8') <= 4096);
  assert.ok(String(row.summary).startsWith('完成第一步。'));
  assert.ok(String(row.summary).length < longAnswer.length);
  // Neither discarded runner metadata nor the loss of a question can turn
  // intermediate steps, failed attempts or background work into answers.
  const step = sql.prepare(`INSERT INTO messages_meta(id,actor_id,turn_id,role,kind,summary,created_at,meta)
    VALUES (?,?,?,'assistant','assistant','hidden',?,?)`);
  step.run('failed', worker, row.turn_id, Date.now(), '{"failed":true}');
  step.run('tool-step', worker, row.turn_id, Date.now(), '{"toolCalls":[{"name":"private-tool"}]}');
  step.run('background', worker, 'other-turn', Date.now(), '{}');
  step.run('report-copy', worker, row.turn_id, Date.now(), '{"text":"上级报告"}');
  const post = sql.prepare(`INSERT INTO inbox(target_actor_id,sender_id,kind,payload,created_at,deliver_at)
    VALUES ('agent1',?,'message',?,1,1)`);
  post.run(worker, JSON.stringify({ body: '上级报告', turnId: row.turn_id }));
  post.run(worker, JSON.stringify({ body: '不显示抄送', cc: true, turnId: row.turn_id }));
  const input = sql.prepare(`INSERT INTO inbox(target_actor_id,sender_id,kind,payload,created_at,deliver_at)
    VALUES (?,'user','user_message',?,1,1)`);
  input.run(worker, '{"text":"不是直聊","issueId":"I1"}');
  input.run(worker, '{"text":"已取消","_schedule":{"cancelled":true}}');
  const before = await read();
  assert.deepEqual(before.replies.map(m => m.text), [longAnswer, '保留第一条回答']);
  assert.deepEqual(before.inputs.map(m => m.text), ['任务有什么进展？']);
  assert.deepEqual(before.workerMessages.map(m => m.text), ['上级报告']);
  const snapshot = await fetchJson(api + 'workspace/export?attachments=true');
  assert.equal(snapshot.status, 200);
  assert.equal(snapshot.body.version, 3);
  assert.doesNotMatch(snapshot.rawText, /只删这条提问|private-tool|token=1234567|"worker_meta"|"trace_id"/);
  const reset = await postJson(api + 'workspace/reset?confirm=true', { confirm: true });
  assert.equal(reset.status, 200, reset.rawText);
  assert.equal((await fetchJson(agent)).status, 404);
  const restored = await postJson(api + 'workspace/import', snapshot.body);
  assert.equal(restored.status, 200, restored.rawText);
  assert.equal(restored.body.incomplete, false);
  const list = await fetchJson<{ agents: { id: string; status: string }[] }>(api + 'agents?limit=100');
  assert.equal(list.body.agents.find(a => a.id === worker)?.status, 'exited');
  assert.equal(list.body.agents.find(a => a.id === 'proj1')?.status, 'exited');
  const detail = await fetchJson<{ agent: { name: string; status: string } }>(agent);
  assert.equal(detail.status, 200, detail.rawText);
  assert.equal(detail.body.agent.name, 'Worker 1');
  assert.equal(detail.body.agent.status, 'exited');
  const boot = await fetchJson<{ recentMessages: Message[] }>(api + 'bootstrap');
  assert.ok(boot.body.recentMessages.some(m => m.text === '主聊对照'));
  const replies = before.replies.map(m => ({ ...m, text: m.text.replace('token=1234567', 'token=[REDACTED]') }));
  assert.deepEqual(await read(), { ...before, replies });
  assert.equal(sql.prepare('SELECT 1 FROM inbox WHERE drained_at IS NULL').get(), undefined);
  await remove('inbox/' + second);
  assert.deepEqual(await read(), { ...before, inputs: [], replies });
});
