import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { it, type TestContext } from 'node:test';
import { startBundledPiExecd } from '../src/bundled-pi-execd.ts';
import { createControlledPiSocketDir } from '../src/api-pi-turn.ts';
import { RELEASE_CANARY_ACTOR_ID, getPosixSunPathMaxBytes } from '../../platform/src/index.ts';
import { KeyPoolModelProvider, ProviderKeyPool } from '../src/pi-core/key-pool.ts';
import { PiAiModelProvider } from '../src/pi-core/provider.ts';
import { verifiedReadSteps } from '../src/harness-turn-finalize/read-reply.ts';
import { runTurnLoop } from '../src/runner-loop.ts';
import { createTestKernel } from './helpers/kernel.ts';
import { makeIsolatedEnv } from './helpers/tmp.ts';

async function workspace(t: TestContext, extraEnv: NodeJS.ProcessEnv = {}) {
  const kernel = await createTestKernel('pi-start-');
  const { dir, workDir, dbPath, tracesDir, sockPath: socketPath, client, db } = kernel;
  t.after(kernel.cleanup);
  const env = makeIsolatedEnv(dir, {
    LEAF_MODE: 'local', LEAF_KERNEL_SOCK: socketPath, LEAF_BWRAP_BIN: path.join(dir, 'missing-bwrap'),
    ...extraEnv,
  });
  const settingsPath = path.join(dir, 'settings.json');
  await fs.writeFile(settingsPath, JSON.stringify({
    onboardingCompleted: true, rootRuntime: 'api', 'desktop.imports': { codingCliIds: [] },
  }));
  const execd = await startBundledPiExecd({ dataDir: dir, dbPath, socketPath, env });
  t.after(() => execd.close());
  let calls = 0;
  const turn = async (sessionId: string, opts: {
    kind?: 'openai' | 'anthropic' | 'custom'; worker?: boolean; status?: number; external?: boolean;
    sandboxMode?: 'workspace_write' | 'full_access'; blocked?: boolean;
    hintOnly?: boolean; issue?: string; lead?: boolean; tool?: { name: string; args: Record<string, unknown> };
    answer?: string; finish?: string; beforeAnswer?: () => Promise<void>;
  } = {}) => {
    const kind = opts.kind ?? 'custom';
    const actorId = opts.worker ? 'worker' : 'root';
    const model = opts.external ? 'delegate:pi/sample' : 'api:' + kind + '/sample';
    await client.request({ op: 'actor.upsert', actor: { id: actorId, name: actorId,
      kind: opts.worker ? 'worker' : 'root', ...(opts.worker ? { parentId: 'root' } : {}),
      ...(opts.lead ? { issueRole: 'lead', issueId: opts.issue } : {}),
      workDir, model, status: 'idle' } });
    if (!opts.hintOnly) await client.request({ op: 'inbox.post', message: { targetActorId: actorId,
      senderId: opts.lead ? 'im:feishu:owner' : opts.worker ? 'root' : 'user', kind: opts.issue ? 'issue_say' : 'message',
      refId: opts.issue, payload: { text: 'test ' + sessionId } } });
    let tool = opts.tool;
    const provider = new PiAiModelProvider({
      kind, api: kind === 'anthropic' ? 'anthropic-messages' : 'openai-completions',
      apiKey: 'fixture-token', env, retry: false,
      baseUrl: opts.blocked ? 'http://169.254.169.254/v1' : 'http://127.0.0.1:11434/v1',
      fetchImpl: async () => {
        calls++;
        if (opts.status) return Response.json({ error: {
          type: opts.status === 403 ? 'permission_error' : 'provider_error',
          message: 'fixture failure ' + opts.status,
        } }, { status: opts.status });
        if (!tool) await opts.beforeAnswer?.();
        const delta = tool ? { role: 'assistant', tool_calls: [{ index: 0, id: 'call_' + sessionId, type: 'function',
          function: { name: tool.name, arguments: JSON.stringify(tool.args) } }] }
          : { role: 'assistant', content: opts.answer ?? '<think>hidden</think>answer ' + sessionId };
        const data = { id: 'chat', model: 'sample', choices: [{ index: 0, finish_reason: tool ? 'tool_calls' : opts.finish ?? 'stop',
          delta }],
          usage: { prompt_tokens: 10, completion_tokens: 4 } };
        tool = undefined;
        return new Response('data: ' + JSON.stringify(data) + '\n\ndata: [DONE]\n\n',
          { headers: { 'content-type': 'text/event-stream' } });
      },
    });
    return runTurnLoop({
      dbPath, tracesDir, socketPath, settingsPath, actorId, sessionId, env, provider, existingClient: client,
      getBundledPiExecutor: async () => execd.client, sandboxMode: opts.sandboxMode,
      timeoutMs: 30000, retryMaxAttempts: 1, retryBackoffMs: [0],
    });
  };
  const replies = () => db.raw.prepare("SELECT payload ->> 'text' text FROM inbox WHERE target_actor_id='user' ORDER BY seq")
    .all().map(r => r.text);
  const hints = () => kernel.store.inbox.peek('root').filter(row => row.kind === 'delivery_hint');
  const createIssue = () => client.request({ op: 'issue.create', issue: {
    id: 'I42', num: 42, title: 'Test topic', createdBy: 'root', assigneeId: 'root',
  } });
  return { db, client, workDir, turn, replies, hints, createIssue, calls: () => calls };
}

const readFile = { name: 'read', args: { path: 'fact.txt' } };
const catFile = { name: 'bash', args: { command: 'cat fact.txt' } };
it('requires a complete one-to-one match between controlled calls and successful read steps', async t => {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'read-step-'));
  t.after(() => fs.rm(cwd, { recursive: true, force: true }));
  await fs.writeFile(path.join(cwd, 'fact.txt'), 'Mango');
  const step = { kind: 'tool' as const, callId: 'a', toolName: 'bash', status: 'done' as const, exitCode: 0, ts: 1 };
  const call = { tool: 'bash', callId: 'a', args: catFile.args };
  const pi = { cwd, toolCalls: [call] };
  assert.equal(verifiedReadSteps(pi, [step], 1), true);
  assert.equal(verifiedReadSteps(pi, [], 1), false);
  assert.equal(verifiedReadSteps(pi, [step], 2), false);
  for (const change of [{ callId: 'other' }, { status: 'running' as const }, { status: 'error' as const },
    { toolName: 'write' }, { exitCode: 1 }, { exitCode: undefined }]) {
    assert.equal(verifiedReadSteps(pi, [{ ...step, ...change }], 1), false);
  }
  for (const command of ['cat -', 'cat .', 'cat missing', 'cat fact.txt && true', 'cat fact.txt; echo x',
    'cat fact.txt > out', 'cat fact.txt | head', 'cat *.txt', 'cat $(echo fact.txt)', 'cat "$file"',
    'cat fact.txt\ntrue', 'env cat fact.txt', 'cat fact.txt' + ' '.repeat(5000) + '; true']) {
    assert.equal(verifiedReadSteps({ cwd, toolCalls: [{ ...call, args: { command } }] },
      [{ ...step, summary: 'cat fact.txt' }], 1), false, command);
  }
});

for (const read of [false, true]) {
  it('delivers the controlled lead reply only on the bound issue' + (read ? ' after a verified read' : ''), async t => {
    const { db, client, workDir, turn, replies, createIssue } = await workspace(t);
    await client.request({ op: 'actor.upsert', actor: { id: 'root', name: 'Root', kind: 'root', workDir } });
    await createIssue();
    await fs.writeFile(path.join(workDir, 'fact.txt'), 'Mango');
    const result = await turn('question', {
      worker: true, lead: true, issue: 'I42', ...(read ? { tool: readFile } : {}),
      answer: read ? 'internal draft' : '<think>private</think>Mango',
    });
    assert.equal(result.status, 'completed', result.reason);
    if (read) {
      assert.deepEqual(replies(), []);
      const hint = db.raw.prepare("SELECT * FROM inbox WHERE kind='delivery_hint'").get()!;
      assert.equal(hint?.target_actor_id, 'worker');
      assert.equal(hint.ref_id, 'I42');
      assert.equal(JSON.parse(String(hint.payload)).plainTextReply, true);
      const next = await turn('reply', { worker: true, hintOnly: true, answer: 'Mango' });
      assert.equal(next.status, 'completed', next.reason);
    }
    assert.deepEqual(replies(), ['Mango']);
    const sent = db.raw.prepare("SELECT * FROM inbox WHERE sender_id='worker' ORDER BY seq").all();
    assert.deepEqual(sent.map(row => [row.kind, row.ref_id, row.target_actor_id, row.read_urgency]),
      [['issue_say', 'I42', 'user', 'now'], ['issue_say', 'I42', 'root', 'next']]);
    assert.equal(db.raw.prepare("SELECT status FROM actors WHERE id='worker'").get()?.status, 'idle');
  });
}

for (const tool of [readFile, catFile]) {
  it('delivers only the controlled reply following a successful ' + tool.name, async t => {
    const { db, client, workDir, turn, replies, hints, createIssue } = await workspace(t);
    const issue = tool === readFile ? undefined : 'I42';
    if (issue) await createIssue();
    await fs.writeFile(path.join(workDir, 'fact.txt'), 'Mango');
    const first = await turn('read', { tool, issue, answer: 'internal draft' });
    assert.equal(first.status, 'completed', first.reason);
    assert.deepEqual(replies(), []);
    const [hint] = hints();
    assert.equal(hint?.readUrgency, 'now');
    assert.match(String(hint.payload.text), /delivered to the Owner as the final answer/);
    const second = await turn('answer', { hintOnly: true, answer: '<think>private</think>Mango' });
    assert.equal(second.status, 'completed', second.reason);
    assert.deepEqual(second.drainedInboxSeqs, [hint.seq]);
    assert.deepEqual(replies(), ['Mango']);
    const posted = db.raw.prepare("SELECT kind,ref_id,payload ->> 'turnId' AS turn FROM inbox WHERE target_actor_id='user'").get();
    assert.equal(posted?.kind, issue ? 'issue_say' : 'message');
    assert.equal(posted?.ref_id, issue ?? null);
    assert.equal(posted?.turn, second.turnId);
    assert.deepEqual(hints(), []);

    await client.postInbox({ targetActorId: 'root', senderId: 'system', kind: hint.kind, readUrgency: 'now',
      payload: hint.payload, refId: hint.refId, dedupKey: hint.dedupKey });
    assert.equal((await turn('replay', { hintOnly: true })).status, 'completed');
    assert.deepEqual(replies(), ['Mango']);
    assert.deepEqual(hints(), []);
  });
}

for (const [from, to] of [[undefined, 'I42'], ['I42', undefined], [undefined, undefined]]) {
  it(`does not redirect a ${from ?? 'main'} answer to a fresh ${to ?? 'main'} question`, async t => {
    const { workDir, turn, replies, hints, createIssue } = await workspace(t);
    await createIssue();
    await fs.writeFile(path.join(workDir, 'fact.txt'), 'Mango');
    assert.equal((await turn('read', { tool: readFile, issue: from })).status, 'completed');
    const [hint] = hints();
    assert.equal(hint?.readUrgency, 'now');
    const mixed = await turn('new', { issue: to, answer: 'Mango' });
    assert.equal(mixed.status, 'completed', mixed.reason);
    assert.equal(mixed.drainedInboxSeqs.length, 2);
    assert.ok(mixed.drainedInboxSeqs.includes(hint.seq));
    assert.deepEqual(replies(), []);
    assert.equal(hints().length, 1);
    assert.equal(hints()[0]!.readUrgency, 'next');
    assert.equal(hints()[0]!.refId, to ?? null);
    assert.deepEqual(hints()[0]!.payload.inboxSeqs, mixed.drainedInboxSeqs.filter(seq => seq !== hint.seq));
  });
}

for (const [label, tool] of [
  ['failed read', readFile],
  ['write', { name: 'write', args: { path: 'note.txt', content: 'sample' } }],
  ['issue creation', { name: 'bash', args: { command: 'ctx issue create --title sample --assignee none' } }],
] as const) {
  it('requires explicit delivery after ' + label, async t => {
    const { db, workDir, turn, replies, hints } = await workspace(t);
    const first = await turn('task', { tool });
    assert.equal(first.status, 'completed', first.reason);
    if (label === 'write') assert.equal(await fs.readFile(path.join(workDir, 'note.txt'), 'utf8'), 'sample');
    if (label === 'issue creation') assert.ok(db.raw.prepare("SELECT 1 FROM issues WHERE title='sample'").get());
    assert.deepEqual(replies(), []);
    assert.equal(hints()[0]?.readUrgency, 'now');
    assert.doesNotMatch(String(hints()[0]!.payload.text), /delivered to the Owner as the final answer/);
    assert.equal((await turn('followup', { hintOnly: true })).status, 'completed');
    assert.deepEqual(replies(), []);
    assert.deepEqual(hints(), []);
  });
}

for (const phase of ['source', 'followup']) {
  it('blocks a worker handoff during the ' + phase + ' turn', async t => {
    const { client, workDir, turn, replies, hints, createIssue } = await workspace(t);
    await createIssue();
    await fs.writeFile(path.join(workDir, 'fact.txt'), 'Mango');
    await client.upsertActor({ id: 'child', name: 'Child', kind: 'worker', parentId: 'root', status: 'idle', workDir });
    const handoff = async () => {
      await client.postInbox({ targetActorId: 'child', senderId: 'root', kind: 'delegate', readUrgency: 'now', refId: 'I42',
        payload: { goal: 'Review notes' } });
    };
    const first = await turn('source', { tool: readFile, beforeAnswer: phase === 'source' ? handoff : undefined });
    assert.equal(first.status, 'completed', first.reason);
    if (phase === 'followup') {
      assert.equal(hints()[0]?.readUrgency, 'now');
      const second = await turn('followup', { hintOnly: true, beforeAnswer: handoff });
      assert.equal(second.status, 'completed', second.reason);
    }
    assert.deepEqual(replies(), []);
    assert.deepEqual(hints(), []);
  });
}

it('does not grant a read follow-up after a late worker report', async t => {
  const { client, workDir, turn, replies, hints } = await workspace(t);
  await fs.writeFile(path.join(workDir, 'fact.txt'), 'Mango');
  await client.upsertActor({ id: 'child', name: 'Child', kind: 'worker', parentId: 'root', status: 'idle', workDir });
  const first = await turn('source', { tool: readFile, beforeAnswer: async () => {
    await client.postInbox({ targetActorId: 'root', senderId: 'child', kind: 'message', payload: { text: 'Worker report' } });
  } });
  assert.equal(first.status, 'completed', first.reason);
  const [hint] = hints();
  assert.equal(hint?.readUrgency, 'now');
  assert.doesNotMatch(String(hint?.payload.text), /delivered to the Owner as the final answer/);
  assert.equal((await turn('followup', { hintOnly: true })).status, 'completed');
  assert.deepEqual(replies(), []);
  assert.deepEqual(hints(), []);
});

it('consumes a hint without forwarding when a new input arrives during the reply', async t => {
  const { client, workDir, turn, replies, hints } = await workspace(t);
  await fs.writeFile(path.join(workDir, 'fact.txt'), 'Mango');
  await turn('read', { tool: readFile });
  const [hint] = hints();
  assert.equal(hint?.readUrgency, 'now');
  const result = await turn('answer', { hintOnly: true, beforeAnswer: async () => {
    await client.postInbox({ targetActorId: 'root', senderId: 'user', kind: 'message', payload: { text: 'New request' } });
  } });
  assert.equal(result.status, 'completed', result.reason);
  assert.deepEqual(result.drainedInboxSeqs, [hint.seq]);
  assert.deepEqual(replies(), []);
  assert.deepEqual(hints(), []);
});

for (const [label, options] of [
  ['protocol markup', { answer: '<analysis>private</analysis>draft' }],
  ['tool JSON', { answer: '{"name":"bash","arguments":{"command":"pwd"}}' }],
  ['a non-stop finish', { answer: 'partial answer', finish: 'content_filter' }],
  ['another tool', { tool: catFile }],
  ['a different provider', { kind: 'openai' }],
] as const) {
  it('consumes the single opportunity without a post or another wakeup on ' + label, async t => {
    const { workDir, turn, replies, hints } = await workspace(t);
    await fs.writeFile(path.join(workDir, 'fact.txt'), 'Mango');
    await turn('read', { tool: readFile });
    const [hint] = hints();
    assert.equal(hint?.readUrgency, 'now');
    const result = await turn('reply', { hintOnly: true, ...options });
    assert.deepEqual(result.drainedInboxSeqs, [hint.seq]);
    assert.deepEqual(replies(), []);
    assert.deepEqual(hints(), []);
  });
}

it('keeps bundled Pi Unix sockets within the host sun_path budget under long data and temp roots', async (t) => {
  if (process.platform === 'win32') return t.skip('Windows uses named pipes and loopback TCP');
  const root = await fs.mkdtemp(path.join('/tmp', 'leaf-pi-long-root-'));
  const longRoot = path.join(root, 'x'.repeat(140));
  await fs.mkdir(longRoot, { recursive: true });
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  const providerDir = await createControlledPiSocketDir(longRoot);
  assert.equal(path.basename(providerDir).startsWith('leaf-pi-'), true);
  assert.ok(Buffer.byteLength(path.join(providerDir, 'provider.sock'), 'utf8') <= getPosixSunPathMaxBytes());
  await fs.rm(providerDir, { recursive: true, force: true });

  const kernel = await createTestKernel('pi-long-root-');
  t.after(kernel.cleanup);
  const dataDir = path.join(longRoot, 'data');
  await fs.mkdir(dataDir, { recursive: true });
  const env = makeIsolatedEnv(dataDir, {
    LEAF_MODE: 'local', LEAF_KERNEL_SOCK: kernel.sockPath,
    LEAF_BWRAP_BIN: path.join(dataDir, 'missing-bwrap'),
  });
  const execd = await startBundledPiExecd({
    dataDir, dbPath: path.join(dataDir, 'state.db'), socketPath: kernel.sockPath, env,
  });
  t.after(() => execd.close());
  assert.ok(Buffer.byteLength(execd.client.socketPath, 'utf8') <= getPosixSunPathMaxBytes());
});

for (const container of [false, true]) {
  it('delivers two bundled API replies without imported CLIs or bwrap in ' + (container ? 'Compose' : 'local mode'), async t => {
    const { turn, replies, calls } = await workspace(t, container ? {
      LEAF_MODE: 'server', LEAF_SANDBOX_MODE: 'lightweight', LEAF_CONTAINER_ISOLATED: '1',
    } : {});
    for (const id of ['first', 'followup']) {
      const result = await turn(id, { kind: container ? 'openai' : 'custom' });
      assert.equal(result.status, 'completed', JSON.stringify(result));
    }
    assert.equal(calls(), 2);
    assert.deepEqual(replies(), ['answer first', 'answer followup']);
    const external = await turn('external', { external: true, worker: true });
    assert.equal(external.status, 'blocked');
    assert.match(external.reason ?? '', /^cli_not_authorized:pi/);
    assert.equal(calls(), 2);
  });
}

it('fails closed for explicit strict or restricted Pi turns without bwrap', { skip: process.platform !== 'linux' }, async t => {
  for (const strict of [true, false]) {
    const { turn, calls } = await workspace(t, strict ? { LEAF_SANDBOX_MODE: 'strict', LEAF_CONTAINER_ISOLATED: '1' } : {});
    const result = await turn('restricted', { sandboxMode: strict ? 'full_access' : 'workspace_write' });
    assert.equal(result.status, 'failed');
    assert.match(result.failureDetail ?? '', /bwrap/);
    assert.equal(calls(), 0);
  }
});

for (const status of [402, 429]) {
  it('attributes HTTP ' + status + ' to the configured OpenAI provider', async t => {
    const { turn, replies } = await workspace(t);
    const result = await turn('failure', { status, kind: 'openai' });
    assert.equal(result.status, 'failed');
    assert.equal(result.reason, status === 402 ? 'billing_required:api:openai' : 'delegate_rate_limited_429:api:openai');
    if (status === 402) assert.match(String(replies()[0]), /api:openai.*402/);
  });
}

it('isolates fatal worker engine health from other API providers and external Pi', async t => {
  const { db, turn } = await workspace(t);
  const result = await turn('denied', { worker: true, kind: 'anthropic', status: 403 });
  assert.equal(result.status, 'failed');
  const halted = db.raw.prepare("SELECT engine FROM engine_health WHERE state='halted_fatal'").all();
  assert.deepEqual(halted.map(r => r.engine), ['api:anthropic'], JSON.stringify(result));
  assert.equal((await turn('other', { kind: 'openai' })).status, 'completed');
});

it('delivers a single terminal URL rejection without contacting the blocked endpoint', async t => {
  const { db, turn, replies, calls } = await workspace(t);
  const result = await turn('blocked', { blocked: true });
  assert.equal(result.reason, 'ssrf_blocked', JSON.stringify(result));
  assert.equal(result.retryExhausted, true);
  assert.equal(calls(), 0);
  assert.equal(replies().length, 1);
  assert.match(String(replies()[0]), /SSRF.*400/);
  assert.equal(db.raw.prepare("SELECT COUNT(*) n FROM inbox WHERE target_actor_id='root' AND drained_at IS NULL").get()?.n, 0);
});

it('settles bundled Pi output-length truncation as output_truncated for worker and root without forwarding partial replies', async t => {
  const kernel = await createTestKernel('pi-trunc-');
  const { dir, workDir, dbPath, tracesDir, sockPath: socketPath, client, db } = kernel;
  t.after(kernel.cleanup);
  const env = makeIsolatedEnv(dir, {
    LEAF_MODE: 'local', LEAF_KERNEL_SOCK: socketPath, LEAF_BWRAP_BIN: path.join(dir, 'missing-bwrap'),
  });
  const settingsPath = path.join(dir, 'settings.json');
  await fs.writeFile(settingsPath, JSON.stringify({
    onboardingCompleted: true, rootRuntime: 'api', 'desktop.imports': { codingCliIds: [] },
  }));
  const execd = await startBundledPiExecd({ dataDir: dir, dbPath, socketPath, env });
  t.after(() => execd.close());

  await client.request({ op: 'actor.upsert', actor: { id: 'root', name: 'root', kind: 'root',
    workDir, model: 'api:custom/sample', status: 'idle' } });
  await client.request({ op: 'actor.upsert', actor: { id: 'worker-trunc', name: 'worker-trunc', kind: 'worker',
    parentId: 'root', workDir, model: 'api:custom/sample', status: 'idle' } });
  await client.request({ op: 'actor.upsert', actor: { id: 'worker-recover', name: 'worker-recover', kind: 'worker',
    parentId: 'root', workDir, model: 'api:custom/sample', status: 'idle' } });

  const makeStreamProvider = (
    text: string,
    finishReason: 'length' | 'stop',
    seenBodies?: string[],
  ) => new PiAiModelProvider({
    kind: 'custom', api: 'openai-completions', apiKey: 'fixture-token', env, retry: false,
    baseUrl: 'http://127.0.0.1:11434/v1',
    fetchImpl: async (_url, init) => {
      if (seenBodies) seenBodies.push(String(init?.body ?? ''));
      const chunk1 = { id: 'chat', model: 'sample', choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }] };
      const chunk2 = { id: 'chat', model: 'sample', choices: [{ index: 0, delta: {}, finish_reason: finishReason }],
        usage: { prompt_tokens: 12, completion_tokens: 6 } };
      return new Response(
        'data: ' + JSON.stringify(chunk1) + '\n\ndata: ' + JSON.stringify(chunk2) + '\n\ndata: [DONE]\n\n',
        { headers: { 'content-type': 'text/event-stream' } },
      );
    },
  });

  const runPiTurn = (actorId: string, sessionId: string, provider: PiAiModelProvider) => runTurnLoop({
    dbPath, tracesDir, socketPath, settingsPath, actorId, sessionId, env, provider, existingClient: client,
    getBundledPiExecutor: async () => execd.client, timeoutMs: 30000,
    retryMaxAttempts: 3, retryBackoffMs: [100, 200, 300],
  });

  // 1. Worker -> parent: Attempt 1 truncates -> failed/output_truncated, inbox preserved, no parent message
  const workerMsg = (await client.request({ op: 'inbox.post', message: { targetActorId: 'worker-trunc',
    senderId: 'root', kind: 'message', payload: { text: 'Return three cities as JSON' } } })) as { inboxSeq: number };
  const w1 = await runPiTurn('worker-trunc', 'w-trunc-1', makeStreamProvider('["Tokyo", "Par', 'length'));
  assert.equal(w1.status, 'failed');
  assert.equal(w1.reason, 'output_truncated');
  assert.equal(w1.finalReplyText, undefined);
  assert.equal(w1.stepsCompleted, 0);
  assert.deepEqual(w1.drainedInboxSeqs, []);
  assert.equal(w1.retryAttempt, 1);
  assert.equal(w1.retryExhausted, false);
  assert.ok((w1.retryAfterMs ?? 0) > 0);
  assert.equal(w1.externalSessionId, undefined);

  const workerAttempt1 = db.raw.prepare(
    "SELECT status, failure_reason, consecutive_same_error FROM turn_attempts WHERE actor_id = 'worker-trunc' ORDER BY lease_epoch DESC LIMIT 1",
  ).get() as { status: string; failure_reason: string | null; consecutive_same_error: number };
  assert.equal(workerAttempt1.status, 'failed');
  assert.equal(workerAttempt1.failure_reason, 'output_truncated');
  assert.equal(workerAttempt1.consecutive_same_error, 1);

  const workerInbox1 = db.raw.prepare(
    "SELECT drained_at FROM inbox WHERE target_actor_id = 'worker-trunc' AND seq = ?",
  ).get(workerMsg.inboxSeq) as { drained_at: number | null };
  assert.equal(workerInbox1.drained_at, null);

  const parentInboxAfterW1 = db.raw.prepare(
    "SELECT kind, payload FROM inbox WHERE target_actor_id = 'root' AND sender_id = 'worker-trunc'",
  ).all() as Array<{ kind: string; payload: string }>;
  assert.equal(parentInboxAfterW1.length, 0);

  const workerMetaRow1 = db.raw.prepare(
    "SELECT summary, meta FROM messages_meta WHERE actor_id = 'worker-trunc' AND role = 'assistant' ORDER BY rowid DESC LIMIT 1",
  ).get() as { summary: string; meta: string };
  const workerMeta1 = JSON.parse(workerMetaRow1.meta) as Record<string, unknown>;
  assert.equal(workerMetaRow1.summary, '["Tokyo", "Par');
  assert.equal(workerMeta1.stopReason, 'length');
  assert.equal(workerMeta1.outputTruncated, true);
  assert.equal(workerMeta1.failed, true);
  assert.equal(workerMeta1.errorCode, 'output_truncated');
  assert.equal(workerMeta1.sessionInvalidated, true);

  assert.equal(
    (db.raw.prepare("SELECT COUNT(*) n FROM view_entries WHERE actor_id = 'worker-trunc' AND active = 1").get() as { n: number }).n,
    0,
  );
  const workerOutcome1 = db.raw.prepare(
    "SELECT outcome_class, failure_kind FROM release_turn_outcomes WHERE actor_id = 'worker-trunc' ORDER BY settled_at DESC LIMIT 1",
  ).get() as { outcome_class: string; failure_kind: string | null };
  assert.equal(workerOutcome1.outcome_class, 'local_fault');
  assert.equal(workerOutcome1.failure_kind, 'output_truncated');

  // 2. Worker -> parent: Attempt 2 repeats truncation -> circuit breaker trips, drains inbox, alerts parent (no normal message)
  await client.request({ op: 'actor.resume', actorId: 'worker-trunc' });
  const w2 = await runPiTurn('worker-trunc', 'w-trunc-2', makeStreamProvider('["Tokyo", "Par', 'length'));
  assert.equal(w2.status, 'failed');
  assert.equal(w2.reason, 'output_truncated');
  assert.equal(w2.finalReplyText, undefined);
  assert.equal(w2.retryAttempt, 2);
  assert.equal(w2.retryExhausted, true);
  assert.equal(w2.retryCircuitBreakerTripped, true);
  assert.deepEqual(w2.drainedInboxSeqs, [workerMsg.inboxSeq]);

  const workerAttempt2 = db.raw.prepare(
    "SELECT status, failure_reason, consecutive_same_error FROM turn_attempts WHERE actor_id = 'worker-trunc' ORDER BY lease_epoch DESC LIMIT 1",
  ).get() as { status: string; failure_reason: string | null; consecutive_same_error: number };
  assert.equal(workerAttempt2.status, 'exhausted');
  assert.equal(workerAttempt2.failure_reason, 'output_truncated');
  assert.equal(workerAttempt2.consecutive_same_error, 2);

  const parentInboxAfterW2 = db.raw.prepare(
    "SELECT kind, payload FROM inbox WHERE target_actor_id = 'root' AND sender_id = 'worker-trunc' ORDER BY seq",
  ).all() as Array<{ kind: string; payload: string }>;
  assert.equal(parentInboxAfterW2.length, 1);
  assert.equal(parentInboxAfterW2[0]!.kind, 'alert');
  const parentAlert = JSON.parse(parentInboxAfterW2[0]!.payload) as Record<string, unknown>;
  assert.equal(parentAlert.event, 'turn.retry_exhausted');
  assert.equal(parentAlert.reason, 'output_truncated');
  assert.equal(parentAlert.circuitBreakerTripped, true);
  assert.equal(
    (db.raw.prepare(
      "SELECT COUNT(*) n FROM view_entries WHERE actor_id = 'worker-trunc' AND entry_kind = 'assistant' AND active = 1",
    ).get() as { n: number }).n,
    0,
  );

  // 3. Worker recovery on Attempt 2: fresh unpoisoned Pi session receives recovery notice and delivers clean JSON
  const recMsg = (await client.request({ op: 'inbox.post', message: { targetActorId: 'worker-recover',
    senderId: 'root', kind: 'message', payload: { text: 'Return three cities as JSON' } } })) as { inboxSeq: number };
  const r1 = await runPiTurn('worker-recover', 'w-rec-1', makeStreamProvider('["Tokyo", "Par', 'length'));
  assert.equal(r1.status, 'failed');
  assert.equal(r1.reason, 'output_truncated');
  assert.deepEqual(r1.drainedInboxSeqs, []);

  await client.request({ op: 'actor.resume', actorId: 'worker-recover' });
  const seenAttempt2Bodies: string[] = [];
  const r2 = await runPiTurn(
    'worker-recover',
    'w-rec-2',
    makeStreamProvider('["Tokyo", "Paris", "London"]', 'stop', seenAttempt2Bodies),
  );
  assert.equal(r2.status, 'completed');
  assert.equal(r2.reason, undefined);
  assert.equal(r2.finalReplyText, '["Tokyo", "Paris", "London"]');
  assert.deepEqual(r2.drainedInboxSeqs, [recMsg.inboxSeq]);
  assert.equal(seenAttempt2Bodies.length, 1);
  assert.match(seenAttempt2Bodies[0]!, /output_truncated/);
  assert.doesNotMatch(seenAttempt2Bodies[0]!, /\["Tokyo", "Par/);
  const recoveredParentMsgs = (db.raw.prepare(
    "SELECT kind, payload ->> 'text' text FROM inbox WHERE target_actor_id = 'root' AND sender_id = 'worker-recover'",
  ).all() as Array<{ kind: string; text: string }>).map(r => ({ kind: r.kind, text: r.text }));
  assert.deepEqual(recoveredParentMsgs, [{ kind: 'message', text: '["Tokyo", "Paris", "London"]' }]);

  // 4. Root -> user: Attempt 1 fails without bogus zero_delivery_clean_exit; Attempt 2 alerts user; stop control completes
  // Clear prior worker alerts from root inbox first so root only sees the owner prompt.
  db.raw.prepare("UPDATE inbox SET drained_at = ? WHERE target_actor_id = 'root' AND drained_at IS NULL").run(Date.now());
  const ownerMsg = (await client.request({ op: 'inbox.post', message: { targetActorId: 'root',
    senderId: 'user', kind: 'message', payload: { text: 'Return three cities as JSON' } } })) as { inboxSeq: number };
  const root1 = await runPiTurn('root', 'root-trunc-1', makeStreamProvider('["Tokyo", "Par', 'length'));
  assert.equal(root1.status, 'failed');
  assert.equal(root1.reason, 'output_truncated');
  assert.equal(root1.finalReplyText, undefined);
  assert.deepEqual(root1.drainedInboxSeqs, []);
  assert.equal(root1.retryAttempt, 1);
  assert.equal(root1.retryExhausted, false);

  assert.equal(
    (db.raw.prepare("SELECT COUNT(*) n FROM inbox WHERE target_actor_id = 'user'").get() as { n: number }).n,
    0,
  );
  assert.equal(
    (db.raw.prepare("SELECT COUNT(*) n FROM inbox WHERE target_actor_id = 'root' AND kind = 'delivery_hint'").get() as { n: number }).n,
    0,
  );
  const rootMeta1 = JSON.parse((db.raw.prepare(
    "SELECT meta FROM messages_meta WHERE actor_id = 'root' AND role = 'assistant' ORDER BY rowid DESC LIMIT 1",
  ).get() as { meta: string }).meta) as Record<string, unknown>;
  assert.equal(rootMeta1.stopReason, 'length');
  assert.equal(rootMeta1.outputTruncated, true);
  assert.equal(rootMeta1.failed, true);
  assert.equal(rootMeta1.errorCode, 'output_truncated');
  assert.equal(rootMeta1.zeroDeliveryGuard, undefined);

  await client.request({ op: 'actor.resume', actorId: 'root' });
  const root2 = await runPiTurn('root', 'root-trunc-2', makeStreamProvider('["Tokyo", "Par', 'length'));
  assert.equal(root2.status, 'failed');
  assert.equal(root2.reason, 'output_truncated');
  assert.equal(root2.retryAttempt, 2);
  assert.equal(root2.retryExhausted, true);
  assert.equal(root2.retryCircuitBreakerTripped, true);
  assert.deepEqual(root2.drainedInboxSeqs, [ownerMsg.inboxSeq]);

  const userInboxAfterR2 = db.raw.prepare(
    "SELECT kind, payload FROM inbox WHERE target_actor_id = 'user' ORDER BY seq",
  ).all() as Array<{ kind: string; payload: string }>;
  assert.equal(userInboxAfterR2.length, 1);
  assert.equal(userInboxAfterR2[0]!.kind, 'alert');
  const userAlert = JSON.parse(userInboxAfterR2[0]!.payload) as Record<string, unknown>;
  assert.equal(userAlert.event, 'turn.retry_exhausted');
  assert.equal(userAlert.reason, 'output_truncated');
  assert.equal(userAlert.circuitBreakerTripped, true);
  assert.match(String(userAlert.text ?? ''), /stopReason=length/);
  assert.equal(
    (db.raw.prepare("SELECT COUNT(*) n FROM inbox WHERE target_actor_id = 'root' AND kind = 'delivery_hint'").get() as { n: number }).n,
    0,
  );

  // Control: stopReason='stop' completes and delivers cleanly to user
  const ownerMsg2 = (await client.request({ op: 'inbox.post', message: { targetActorId: 'root',
    senderId: 'user', kind: 'message', payload: { text: 'Retry: return three cities as JSON' } } })) as { inboxSeq: number };
  const root3 = await runPiTurn('root', 'root-stop-3', makeStreamProvider('["Tokyo", "Paris", "London"]', 'stop'));
  assert.equal(root3.status, 'completed');
  assert.equal(root3.reason, undefined);
  assert.equal(root3.finalReplyText, '["Tokyo", "Paris", "London"]');
  assert.deepEqual(root3.drainedInboxSeqs, [ownerMsg2.inboxSeq]);
  const rootMeta3 = JSON.parse((db.raw.prepare(
    "SELECT meta FROM messages_meta WHERE actor_id = 'root' AND role = 'assistant' ORDER BY rowid DESC LIMIT 1",
  ).get() as { meta: string }).meta) as Record<string, unknown>;
  assert.equal(rootMeta3.stopReason, 'stop');
  assert.equal(rootMeta3.outputTruncated, undefined);
  assert.equal(rootMeta3.failed, undefined);
  const userMsgsAfterR3 = (db.raw.prepare(
    "SELECT kind, payload ->> 'text' text FROM inbox WHERE target_actor_id = 'user' AND kind = 'message' ORDER BY seq",
  ).all() as Array<{ kind: string; text: string }>).map(r => ({ kind: r.kind, text: r.text }));
  assert.deepEqual(userMsgsAfterR3, [{ kind: 'message', text: '["Tokyo", "Paris", "London"]' }]);

  // 5. Canary handshake actor: stopReason='length' fails immediately without retry, alert, or parent fallback message
  await client.request({ op: 'actor.upsert', actor: { id: RELEASE_CANARY_ACTOR_ID, name: 'canary', kind: 'worker',
    parentId: 'root', workDir, model: 'api:custom/sample', status: 'idle' } });
  const canaryMsg = (await client.request({ op: 'inbox.post', message: { targetActorId: RELEASE_CANARY_ACTOR_ID,
    senderId: 'system', kind: 'message', payload: { text: 'Reply PONG' } } })) as { inboxSeq: number };
  const canary = await runPiTurn(RELEASE_CANARY_ACTOR_ID, 'canary-trunc-1', makeStreamProvider('PO', 'length'));
  assert.equal(canary.status, 'failed');
  assert.equal(canary.reason, 'output_truncated');
  assert.equal(canary.finalReplyText, undefined);
  assert.equal(canary.retryAttempt, undefined);
  assert.deepEqual(canary.drainedInboxSeqs, [canaryMsg.inboxSeq]);
  const canaryAttempt = db.raw.prepare(
    'SELECT status, failure_reason FROM turn_attempts WHERE actor_id = ? ORDER BY lease_epoch DESC LIMIT 1',
  ).get(RELEASE_CANARY_ACTOR_ID) as { status: string; failure_reason: string | null };
  assert.equal(canaryAttempt.status, 'failed');
  assert.equal(canaryAttempt.failure_reason, 'output_truncated');
  assert.equal(
    (db.raw.prepare('SELECT COUNT(*) n FROM inbox WHERE sender_id = ?').get(RELEASE_CANARY_ACTOR_ID) as { n: number }).n,
    0,
  );
});

for (const slotCount of [1, 2] as const) {
  it(`preserves 429 cooldown attribution and user inbox across retries for ${slotCount === 1 ? 'single-slot' : 'dual-slot'} bundled Pi pools`, async t => {
    const kernel = await createTestKernel(`pi-rl-${slotCount}-`);
    const { dir, workDir, dbPath, tracesDir, sockPath: socketPath, client, db } = kernel;
    t.after(kernel.cleanup);
    const env = makeIsolatedEnv(dir, {
      LEAF_MODE: 'local', LEAF_KERNEL_SOCK: socketPath, LEAF_BWRAP_BIN: path.join(dir, 'missing-bwrap'),
    });
    const settingsPath = path.join(dir, 'settings.json');
    await fs.writeFile(settingsPath, JSON.stringify({
      onboardingCompleted: true, rootRuntime: 'api', 'desktop.imports': { codingCliIds: [] },
    }));
    const execd = await startBundledPiExecd({ dataDir: dir, dbPath, socketPath, env });
    t.after(() => execd.close());

    await client.request({ op: 'actor.upsert', actor: { id: 'root', name: 'root', kind: 'root',
      workDir, model: 'api:custom/sample', status: 'idle' } });
    const msg = (await client.request({ op: 'inbox.post', message: { targetActorId: 'root',
      senderId: 'user', kind: 'message', payload: { text: 'Please reply once the rate limit clears' } } })) as { inboxSeq: number };

    let now = 2_000_000;
    const slotIds = slotCount === 1 ? ['slot-a'] : ['slot-a', 'slot-b'];
    const callsBySlot = new Map<string, number>();
    const baseConfig = {
      kind: 'custom', api: 'openai-completions', baseUrl: 'http://127.0.0.1:11434/v1', env, retry: false,
    } as const;
    const pool = new ProviderKeyPool({
      provider: 'custom', env, now: () => now,
      slots: slotIds.map(id => ({ id, apiKey: 'fixture-' + id })),
    });
    const provider = new KeyPoolModelProvider({
      kind: 'custom', pool, baseProvider: new PiAiModelProvider({ ...baseConfig, apiKey: '' }),
      createSlotProvider: slot => new PiAiModelProvider({
        ...baseConfig, apiKey: slot.apiKey,
        fetchImpl: async () => {
          const count = (callsBySlot.get(slot.id) ?? 0) + 1;
          callsBySlot.set(slot.id, count);
          if (count === 1) {
            return new Response(JSON.stringify({ error: { message: 'rate limited' } }), {
              status: 429, headers: { 'content-type': 'application/json', 'retry-after': '120' },
            });
          }
          const data = {
            id: 'chat-ok', model: 'sample',
            choices: [{ index: 0, delta: { role: 'assistant', content: `recovered-${slotCount}` }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 10, completion_tokens: 4 },
          };
          return new Response('data: ' + JSON.stringify(data) + '\n\ndata: [DONE]\n\n',
            { headers: { 'content-type': 'text/event-stream' } });
        },
      }),
    });

    const run = (sessionId: string) => runTurnLoop({
      dbPath, tracesDir, socketPath, settingsPath, actorId: 'root', sessionId, env, provider, existingClient: client,
      getBundledPiExecutor: async () => execd.client, timeoutMs: 30000,
      retryMaxAttempts: 3, retryBackoffMs: [5_000, 15_000, 45_000],
    });

    // Turn 1: hits each slot once, receives 429 Retry-After: 120, preserves inbox and honors ~120s backoff.
    const t1 = await run('rl-1');
    assert.equal(t1.status, 'failed');
    assert.equal(t1.reason, 'delegate_rate_limited_429:api:custom');
    assert.deepEqual(t1.drainedInboxSeqs, []);
    assert.equal(t1.retryExhausted, undefined);
    assert.ok((t1.retryAfterMs ?? 0) >= 115_000 && (t1.retryAfterMs ?? 0) <= 120_000, JSON.stringify(t1));
    assert.ok((t1.quarantinedBackoffMs ?? 0) >= 115_000, JSON.stringify(t1));
    for (const id of slotIds) assert.equal(callsBySlot.get(id), 1);

    // Turns 2 & 3 during the 120s cooldown: local proxy returns 429 without hitting upstream;
    // must keep delegate_rate_limited_429 attribution, never become delegate_exit_code:1, never drain inbox or alert user.
    for (const [idx, advanceMs] of [[2, 5_000], [3, 5_000]] as const) {
      now += advanceMs;
      await client.request({ op: 'actor.resume', actorId: 'root' });
      const res = await run(`rl-${idx}`);
      assert.equal(res.status, 'failed');
      assert.equal(res.reason, 'delegate_rate_limited_429:api:custom', JSON.stringify(res));
      assert.deepEqual(res.drainedInboxSeqs, []);
      assert.equal(res.retryExhausted, undefined);
      assert.equal(res.retryCircuitBreakerTripped, undefined);
      const expectedRemaining = 120_000 - (idx - 1) * 5_000;
      assert.ok(
        (res.retryAfterMs ?? 0) >= expectedRemaining - 5_000 && (res.retryAfterMs ?? 0) <= expectedRemaining,
        JSON.stringify(res),
      );
      for (const id of slotIds) assert.equal(callsBySlot.get(id), 1);
      const attempt = db.raw.prepare(
        "SELECT status, failure_reason FROM turn_attempts WHERE actor_id = 'root' ORDER BY lease_epoch DESC LIMIT 1",
      ).get() as { status: string; failure_reason: string | null };
      assert.equal(attempt.status, 'released');
      assert.equal(attempt.failure_reason, 'delegate_rate_limited_429:api:custom');
    }

    const inboxDuringCooldown = db.raw.prepare(
      "SELECT drained_at FROM inbox WHERE target_actor_id = 'root' AND seq = ?",
    ).get(msg.inboxSeq) as { drained_at: number | null };
    assert.equal(inboxDuringCooldown.drained_at, null);
    assert.equal(
      (db.raw.prepare("SELECT COUNT(*) n FROM inbox WHERE target_actor_id = 'user'").get() as { n: number }).n,
      0,
    );

    // After the 120s cooldown expires, the preserved user message completes cleanly and delivers the reply.
    now += 115_000;
    await client.request({ op: 'actor.resume', actorId: 'root' });
    const t4 = await run('rl-recovered');
    assert.equal(t4.status, 'completed', JSON.stringify(t4));
    assert.deepEqual(t4.drainedInboxSeqs, [msg.inboxSeq]);
    const userMsgs = (db.raw.prepare(
      "SELECT kind, payload ->> 'text' text FROM inbox WHERE target_actor_id = 'user' ORDER BY seq",
    ).all() as Array<{ kind: string; text: string }>).map(r => ({ kind: r.kind, text: r.text }));
    assert.deepEqual(userMsgs, [{ kind: 'message', text: `recovered-${slotCount}` }]);
  });
}
