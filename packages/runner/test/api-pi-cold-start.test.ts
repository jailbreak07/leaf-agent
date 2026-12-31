import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { it, type TestContext } from 'node:test';
import { startBundledPiExecd } from '../src/bundled-pi-execd.ts';
import { createControlledPiSocketDir } from '../src/api-pi-turn.ts';
import { getPosixSunPathMaxBytes } from '../../platform/src/index.ts';
import { PiAiModelProvider } from '../src/pi-core/provider.ts';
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
  } = {}) => {
    const kind = opts.kind ?? 'custom';
    const actorId = opts.worker ? 'worker' : 'root';
    const model = opts.external ? 'delegate:pi/sample' : 'api:' + kind + '/sample';
    await client.request({ op: 'actor.upsert', actor: { id: actorId, name: actorId,
      kind: opts.worker ? 'worker' : 'root', ...(opts.worker ? { parentId: 'root' } : {}),
      workDir, model, status: 'idle' } });
    await client.request({ op: 'inbox.post', message: { targetActorId: actorId,
      senderId: opts.worker ? 'root' : 'user', kind: 'message', payload: { text: 'test ' + sessionId } } });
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
        const data = { id: 'chat', model: 'sample', choices: [{ index: 0, finish_reason: 'stop',
          delta: { role: 'assistant', content: '<think>hidden</think>answer ' + sessionId } }],
          usage: { prompt_tokens: 10, completion_tokens: 4 } };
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
  return { db, turn, replies, calls: () => calls };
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
