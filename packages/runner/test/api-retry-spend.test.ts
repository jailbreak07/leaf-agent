import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { it, type TestContext } from 'node:test';
import { KernelServer, openKernelDb } from '../../kernel/src/index.ts';
import { workspaceBudget } from '../../store/src/index.ts';
import { BoundaryClient, LiveEventPublisher, type LiveEvent } from '../src/boundary-client.ts';
import { withRetry } from '../src/pi-core/classify.ts';
import { createModelProvider, type StreamEvent } from '../src/pi-core/provider.ts';
import { runFixtureTurn } from './helpers/mock-turn.ts';

async function setup(t: TestContext, dailyBudgetCents: number, options: {
  retry?: boolean; first?: 'partial' | 'no-usage' | 'hang' | 'response.failed'; keyPool?: boolean; reportedUsd?: number[];
} = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'retry-spend-'));
  const dbPath = path.join(tmp, 'state.db'), socketPath = path.join(tmp, 'k.sock');
  const tracesDir = path.join(tmp, 'traces'), settingsPath = path.join(tmp, 'settings.json');
  fs.mkdirSync(tracesDir);
  fs.writeFileSync(settingsPath, JSON.stringify({ dailyBudgetCents }));
  const db = openKernelDb(dbPath);
  const server = new KernelServer(db, { socketPath, tracesDir, groupCommitMs: 2, idleSweepIntervalMs: 0 });
  await server.start();
  const client = new BoundaryClient(socketPath);
  await client.connect();
  t.after(async () => {
    await client.close();
    await server.close();
    db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const events: StreamEvent[] = [], live: LiveEvent[] = [];
  server.onLocalLive(event => live.push(event));
  const responses = options.first === 'response.failed';
  const model = responses ? 'gpt-5' : 'claude-sonnet-4-5';
  const charges = () => db.raw.prepare('SELECT cost_microcents FROM api_spend ORDER BY rowid').all().map(r => r.cost_microcents);
  const beforeFetch: number[] = [];
  const mockFetch: typeof fetch = async (_url: unknown, init?: RequestInit) => {
    beforeFetch.push(charges().length);
    const cost = options.reportedUsd?.[beforeFetch.length - 1];
    const first = beforeFetch.length === 1 ? options.first : undefined;
    const events: Record<string, unknown>[] = responses ? [
      { type: 'response.failed', response: {
        id: 'resp_failed', status: 'failed', error: { code: 'server_error', message: 'HTTP 503 unavailable' },
        usage: { input_tokens: 100000, output_tokens: 5, input_tokens_details: { cached_tokens: 5000, cache_write_tokens: 200 } },
      } },
    ] : first === 'no-usage' ? [
      { type: 'error', message: 'stream ended before message_stop' },
    ] : first === 'partial' ? [
      { type: 'message_start', message: { id: 'partial', model, usage: {
        input_tokens: 100, cache_read_input_tokens: 200, cache_creation_input_tokens: 300,
      } } },
    ] : [
      { type: 'message_start', message: { id: 'msg_' + beforeFetch.length, model, usage: { input_tokens: 100000, output_tokens: 1 } } },
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ok' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 5, ...(cost !== undefined ? { cost, is_byok: false } : {}) } },
    ];
    if (beforeFetch.length >= 3) events.push({ type: 'message_stop' });
    const sse = events.map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join('');
    const body = first === 'hang' ? new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(sse));
        init!.signal!.addEventListener('abort', () => {
          setTimeout(() => controller.error(new DOMException('cancelled', 'AbortError')), 50);
        }, { once: true });
      },
    }) : sse;
    return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
  };
  t.mock.method(globalThis, 'fetch', mockFetch);
  const provider = createModelProvider({
    ...(responses ? { kind: 'openai', apiMode: 'responses', baseUrl: 'https://api.openai.invalid/v1' } as const : { kind: 'anthropic' } as const),
    apiKey: 'test', env: {},
    fetchImpl: mockFetch,
    ...(options.reportedUsd ? { baseUrl: 'https://openrouter.ai.invalid/api/v1' } : {}),
    ...(options.keyPool ? { keyPoolConfig: { slots: [
      { id: 'a', apiKey: 'test-a' }, { id: 'b', apiKey: 'test-b' }, { id: 'c', apiKey: 'test-c' },
    ] } } : {}),
    retry: options.retry === false ? false : { baseDelayMs: 1, maxDelayMs: 1 },
  });
  async function turn(actorId: string, externalSignal?: AbortSignal) {
    await client.upsertActor({ id: actorId, kind: 'worker', name: actorId, model, budgetCents: 10000, workDir: tmp });
    await client.postInbox({ targetActorId: actorId, senderId: 'user', kind: 'user_message', payload: { text: 'hello' } });
    return run(actorId, externalSignal);
  }
  function run(actorId: string, externalSignal?: AbortSignal) {
    return runFixtureTurn({
      externalSignal, onEvent: event => events.push(event), retryBackoffMs: [50],
      ...(options.first === 'hang' ? { timeoutPolicy: {
        setupTimeoutMs: 5000, idleNoOutputTimeoutMs: 700, activeToolGraceMs: 5000,
        hardTurnTimeoutMs: 10000, cancelGraceMs: 50,
      } } : {}),
      dbPath, socketPath, tracesDir, settingsPath, actorId, sessionId: 'session-' + actorId,
      runtimeMode: 'api', provider, existingClient: client, reserveCents: 10, env: { HOME: tmp, LEAF_HOME: tmp },
    });
  }
  const daily = () => workspaceBudget(db.raw, { dailyBudgetCents, monthlyBudgetCents: null }).daily;
  return { turn, run, events, live, beforeFetch, charges, daily, db: db.raw, client };
}

for (const keyPool of [false, true]) {
  it(`resets truncated streams before ${keyPool ? 'slot failover' : 'retry'} only after a delta`, async t => {
    const { turn, events, live } = await setup(t, 100, { keyPool, first: 'no-usage' });
    const result = await turn('worker');
    assert.equal(result.status, 'completed', result.reason);
    assert.deepEqual(events.map(e => e.type), ['text_delta', 'stream_reset', 'text_delta', 'usage', 'done']);
    assert.equal(live.filter(e => e.kind === 'status' && e.text === 'stream_reset').length, 1);
    assert.equal(live.filter(e => e.kind === 'token').at(-1)?.text, 'ok');
  });
}

it('discards pending deltas at a live reset and preserves turn metadata', t => {
  const client = new BoundaryClient('unused');
  const live: LiveEvent[] = [];
  t.mock.method(client, 'publishLive', (event: LiveEvent) => live.push(event));
  const publisher = new LiveEventPublisher(client, 'worker', 'turn', 60000, 'I4951');
  publisher.emitDelta('thinking', 'partial');
  publisher.resetStream();
  publisher.emitDelta('thinking', 'clean');
  publisher.close();
  assert.deepEqual(live.map(e => [e.kind, e.text, e.meta?.issueId]), [
    ['status', 'stream_reset', 'I4951'], ['thinking', 'clean', 'I4951'],
  ]);
});

it('checkpoints each truncated Anthropic stream once and blocks the next actor after success', async t => {
  const { turn, beforeFetch, charges, daily, db } = await setup(t, 90);
  const result = await turn('first');
  assert.equal(result.status, 'completed', result.reason);
  assert.deepEqual(beforeFetch, [0, 1, 2]);
  assert.deepEqual(charges(), [30007500, 30007500, 30007500]);
  assert.equal(result.usage?.totalTokens, 300015);
  assert.equal(result.usage?.costCents, 90.0225);
  assert.equal(result.usage?.contextTokens, 100000);
  const row = db.prepare("SELECT meta, cost_cents FROM messages_meta WHERE kind='assistant'").get()!;
  assert.equal(row.cost_cents, 90);
  assert.equal(db.prepare("SELECT spent_cents FROM actors WHERE id='first'").get()?.spent_cents, 90);
  const meta = JSON.parse(String(row.meta));
  assert.equal(meta.usage.totalTokens, 300015);
  assert.equal(meta.contextTokens, 100000);
  assert.equal(daily().spentCents, 90.0225);
  assert.equal((await turn('second')).workspaceBudgetBlocked, true);
  assert.equal(beforeFetch.length, 3);
});

it('uses each reported OpenRouter charge, including a free retry, before gating the next actor', async t => {
  const { turn, beforeFetch, charges, daily } = await setup(t, 32, { reportedUsd: [0.12345678, 0, 0.20] });
  const result = await turn('first');
  assert.equal(result.status, 'completed', result.reason);
  assert.deepEqual(charges(), [12345678, 0, 20000000]);
  assert.equal(result.usage?.totalTokens, 300015);
  assert.equal(result.usage?.costCents, 32.345678);
  assert.equal(daily().spentCents, 32.345678);
  assert.equal((await turn('second')).workspaceBudgetBlocked, true);
  assert.deepEqual(beforeFetch, [0, 1, 2]);
});

it('stops before retrying when failed streams alone exhaust the daily budget', async t => {
  const { turn, beforeFetch, charges, daily } = await setup(t, 60);
  const result = await turn('first');
  assert.equal(result.workspaceBudgetBlocked, true, result.reason);
  assert.equal(result.usage?.totalTokens, 200010);
  assert.deepEqual(charges(), [30007500, 30007500]);
  assert.equal(daily().spentCents, 60.015);
  assert.equal((await turn('second')).workspaceBudgetBlocked, true);
  assert.deepEqual(beforeFetch, [0, 1]);
});

it('retains usage on terminal truncation with retries disabled', async t => {
  const { turn, charges, beforeFetch } = await setup(t, 30, { retry: false });
  const result = await turn('first');
  assert.equal(result.status, 'failed', result.reason);
  assert.equal(result.usage?.totalTokens, 100005);
  assert.deepEqual(charges(), [30007500]);
  assert.equal((await turn('second')).workspaceBudgetBlocked, true);
  assert.deepEqual(beforeFetch, [0]);
});

it('counts input and cache usage even if the stream ends before the first text delta', async t => {
  const { turn, charges, daily } = await setup(t, 100, { first: 'partial' });
  const result = await turn('first');
  assert.equal(result.status, 'completed', result.reason);
  assert.deepEqual(charges(), [148500, 30007500, 30007500]);
  assert.equal(result.usage?.inputTokens, 200600);
  assert.equal(result.usage?.outputTokens, 10);
  assert.equal(result.usage?.cacheReadTokens, 200);
  assert.equal(result.usage?.cacheWriteTokens, 300);
  assert.equal(daily().spentCents, 60.1635);
});

it('skips empty failures and checkpoints reported usage across key failover', async t => {
  const { turn, beforeFetch, charges } = await setup(t, 100, { first: 'no-usage', keyPool: true });
  const result = await turn('first');
  assert.equal(result.status, 'completed', result.reason);
  assert.deepEqual(beforeFetch, [0, 0, 1]);
  assert.deepEqual(charges(), [30007500, 30007500]);
  assert.equal(result.usage?.totalTokens, 200010);
});

it('preserves the exact checkpoint error across concurrent cancellation', async () => {
  const abort = new AbortController();
  const failure = Object.assign(new Error('HTTP 503'), { code: 'SPEND_CHECKPOINT_FAILED' });
  await assert.rejects(withRetry(async () => {
    abort.abort('runner_sigterm');
    throw failure;
  }, { signal: abort.signal }), err => err === failure);
});

for (const fault of ['none', 'actor.interrupt', 'runner_sigterm', 'terminal 503', 'terminal lost ack', 'alert unavailable', 'alert unavailable + drain 503']) {
  it(`never replays a paid input after a lost checkpoint acknowledgement (additional fault: ${fault})`, async t => {
    const { turn, run, beforeFetch, charges, client, db } = await setup(t, 200);
    const abort = new AbortController();
    const commit = client.commitBoundary.bind(client);
    const terminalKeys: string[] = [];
    const drainKeys: string[] = [];
    const failAlert = fault.startsWith('alert unavailable');
    let interrupted = false;
    const injection = t.mock.method(client, 'commitBoundary', async (boundary: Parameters<typeof commit>[0]) => {
      const key = boundary.idempotencyKey ?? '';
      if (key.startsWith('spend-stop:')) {
        drainKeys.push(key);
        if (fault.endsWith('drain 503') && drainKeys.length === 1) throw new Error('HTTP 503');
      }
      if (key.startsWith('api-config:')) {
        terminalKeys.push(key);
        if (fault === 'terminal 503' && terminalKeys.length === 1) throw new Error('HTTP 503');
      }
      const reply = await commit(boundary);
      if (key.startsWith('api-config:') && fault === 'terminal lost ack' && terminalKeys.length === 1) {
        throw new Error('HTTP 503');
      }
      if (key.startsWith('acct-checkpoint:')) {
        if (fault === 'actor.interrupt') {
          const result = await client.request<{ interrupted: boolean }>({
            op: 'actor.interrupt', actorId: 'first', reason: 'turn_cancelled',
          });
          interrupted = result.interrupted;
        }
        if (fault === 'runner_sigterm') abort.abort('runner_sigterm');
        if (failAlert) {
          db.exec(`CREATE TRIGGER fail_alert BEFORE INSERT ON inbox WHEN NEW.kind='alert'
            BEGIN SELECT RAISE(ABORT, 'alert unavailable'); END`);
        }
        throw new Error('HTTP 503 service unavailable');
      }
      return reply;
    });
    const result = await turn('first', abort.signal);
    injection.mock.restore();
    if (failAlert) db.exec('DROP TRIGGER fail_alert');
    if (fault === 'actor.interrupt') assert.equal(interrupted, true);

    // Reacquire the same actor after backoff without posting any new input.
    await delay(120);
    const next = await run('first');
    assert.equal(next.status, 'idle', next.reason);
    assert.deepEqual(beforeFetch, [0]);
    assert.deepEqual(charges(), [30007500]);
    assert.equal(result.status, interrupted || abort.signal.aborted ? 'interrupted' : 'failed', result.reason);
    assert.match(result.reason ?? '', /checkpoint failed/i);
    assert.doesNotMatch(result.reason ?? '', /^provider_error/);
    assert.equal(result.retryAfterMs, undefined);
    assert.equal(result.retryAttempt, undefined);
    assert.equal(result.retryExhausted, true);
    assert.equal(db.prepare("SELECT count(*) AS n FROM inbox WHERE target_actor_id='first' AND drained_at IS NULL").get()?.n, 0);
    if (fault.endsWith('drain 503')) {
      assert.equal(drainKeys.length, 2);
      assert.equal(drainKeys[0], drainKeys[1]);
    }
    if (fault.startsWith('terminal') || failAlert) {
      assert.equal(terminalKeys.length, 2);
      assert.equal(terminalKeys[0], terminalKeys[1]);
    }
    const alerts = db.prepare("SELECT count(*) AS n FROM inbox WHERE kind='alert'").get()?.n;
    assert.equal(alerts, failAlert ? 0 : 1);
    if (failAlert) {
      const attempt = db.prepare("SELECT failure_reason FROM turn_attempts WHERE actor_id='first' AND status='failed'").get();
      assert.match(String(attempt?.failure_reason), /alert_unconfirmed/);
    }
  });
}

it('accounts for raw OpenAI response.failed usage before allowing another dispatch', async t => {
  const { turn, charges, beforeFetch, daily } = await setup(t, 23, { first: 'response.failed' });
  const result = await turn('first');
  assert.deepEqual(charges(), [23880000], result.reason);
  assert.equal(result.workspaceBudgetBlocked, true, result.reason);
  assert.equal(result.usage?.totalTokens, 100005);
  assert.equal(result.usage?.cacheReadTokens, 5000);
  assert.equal(result.usage?.cacheWriteTokens, 200);
  assert.equal(daily().spentCents, 23.88);
  assert.equal((await turn('second')).workspaceBudgetBlocked, true);
  assert.deepEqual(beforeFetch, [0]);
});

it('seals pending usage before watchdog release even when the SDK reports abort late', async t => {
  const { turn, charges, beforeFetch, client } = await setup(t, 30, { first: 'hang' });
  const checkpoints: string[] = [];
  const commit = client.commitBoundary.bind(client);
  t.mock.method(client, 'commitBoundary', async (boundary: Parameters<typeof commit>[0]) => {
    if (boundary.idempotencyKey?.startsWith('acct-checkpoint:')) checkpoints.push(boundary.idempotencyKey);
    return commit(boundary);
  });
  const atRelease: number[][] = [];
  const release = client.releaseTurn.bind(client);
  t.mock.method(client, 'releaseTurn', async (...args: Parameters<typeof release>) => {
    atRelease.push(charges() as number[]);
    return release(...args);
  });
  const result = await turn('first');
  assert.equal(result.status, 'interrupted', result.reason);
  assert.match(result.reason ?? '', /turn_timeout/);
  await delay(120);
  assert.deepEqual(atRelease, [[30007500]]);
  assert.equal(checkpoints.length, 1);
  assert.deepEqual(charges(), [30007500]);
  assert.equal(result.usage?.totalTokens, 100005);
  assert.equal((await turn('second')).workspaceBudgetBlocked, true);
  assert.deepEqual(beforeFetch, [0]);
});
