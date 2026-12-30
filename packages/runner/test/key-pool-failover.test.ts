import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import { runFixtureTurn } from './helpers/mock-turn.ts';
import {
  classifyError,
  classifySlotFailureReason,
  ContextWindowExceededError,
  createModelProvider,
  DEFAULT_AISTUDIO_CONTEXT_WINDOW,
  DEFAULT_CREDIT_LADDER_MS,
  DEFAULT_QUOTA_COOLDOWN_MS,
  isFatalActorRequestError,
  KeyPoolExhaustedError,
  KeyPoolModelProvider,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  ProviderHttpError,
  ProviderKeyPool,
} from '../src/index.ts';
import { DEFAULT_PROBE_TIMEOUT_MS, DEFAULT_RELOAD_THROTTLE_MS } from '../src/pi-core/key-pool.ts';
import { createTestKernel } from './helpers/kernel.ts';

function makeRequest(overrides: Partial<ModelRequest> = {}): ModelRequest {
  return {
    model: 'gemini-4-neon',
    system: 'You are a helpful assistant.',
    messages: [{ role: 'user', content: 'Hello world' }],
    tools: [],
    ...overrides,
  };
}

function makeOkResponse(text: string): ModelResponse {
  return {
    text,
    toolCalls: [],
    usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0, costCents: 1 },
    stopReason: 'stop',
  };
}

describe('multi-key sequential failover, hot-reload & 400K cap', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-key-pool-test-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('rotates equal-load healthy keys across successive turns', async () => {
    const usedSlots: string[] = [];
    const pool = new ProviderKeyPool({
      provider: 'aistudio',
      slots: [
        { id: 'aistudio-1', apiKey: 'AI' + 'za-secret-key-primary-0001' },
        { id: 'aistudio-2', apiKey: 'AI' + 'za-secret-key-backup-0002' },
        { id: 'aistudio-3', apiKey: 'AI' + 'za-secret-key-backup-0003' },
      ],
    });

    const provider = new KeyPoolModelProvider({
      kind: 'gemini',
      pool,
      createSlotProvider: (slot): ModelProvider => ({
        kind: 'gemini',
        async generate() {
          usedSlots.push(slot.id);
          return makeOkResponse(`ok:${slot.id}`);
        },
      }),
    });

    for (let i = 0; i < 12; i += 1) {
      const res = await provider.generate(makeRequest());
      assert.equal(res.text, `ok:aistudio-${i % 3 + 1}`);
    }

    assert.equal(usedSlots.length, 12);
    const snap = pool.snapshot();
    assert.equal(snap.activeSlotId, 'aistudio-1');
    assert.deepEqual(snap.slots.map(s => s.totalRequests), [4, 4, 4]);
  });

  it('balances a burst and reuses the least busy key after abort, error and success', async () => {
    const pool = new ProviderKeyPool({
      provider: 'openai', env: {},
      slots: Array.from({ length: 6 }, (_, i) => ({ id: String(i), apiKey: 'test-' + i })),
    });
    const pending = Array.from({ length: 36 }, () => pool.selectSlot());
    assert.deepEqual(pool.snapshot().slots.map(s => s.totalRequests), [6, 6, 6, 6, 6, 6]);
    pool.markSuccess(pending[3]!);
    pool.markSuccess(pending[3]!);
    assert.equal(pool.selectSlot().id, '3');
    pool.markFailure(pending[2]!, classifyError(new Error('invalid input')));
    assert.equal(pool.selectSlot().id, '2');
    const controller = new AbortController();
    const provider = new KeyPoolModelProvider({
      kind: 'openai', pool,
      createSlotProvider: () => ({
        kind: 'openai', async generate() { controller.abort(); throw new Error('aborted'); },
      }),
    });
    await assert.rejects(provider.generate(makeRequest(), controller.signal), /aborted/);
    assert.equal(pool.selectSlot().id, '4');
  });

  it('fails over sequentially on 429 with Gemini retryDelay cooldown, recovers on expiry, and fails fast when exhausted', async () => {
    let clock = 1_000_000;
    const failovers: Array<{ fromSlotId: string; newState: string; kind: string }> = [];
    const callsBySlot: string[] = [];
    const behavior = new Map<string, () => ModelResponse>();

    const pool = new ProviderKeyPool({
      provider: 'aistudio',
      now: () => clock,
      slots: [
        { id: 'aistudio-1', apiKey: 'AI' + 'za-key-one-1111' },
        { id: 'aistudio-2', apiKey: 'AI' + 'za-key-two-2222' },
        { id: 'aistudio-3', apiKey: 'AI' + 'za-key-three-3333' },
      ],
    });

    const provider = new KeyPoolModelProvider({
      kind: 'gemini',
      pool,
      onFailover: (info) =>
        failovers.push({ fromSlotId: info.fromSlotId, newState: info.newState, kind: info.reason.kind }),
      createSlotProvider: (slot): ModelProvider => ({
        kind: 'gemini',
        async generate() {
          callsBySlot.push(slot.id);
          const fn = behavior.get(slot.id);
          if (fn) return fn();
          return makeOkResponse(`served-by:${slot.id}`);
        },
      }),
    });

    // Slot 1 hits 429 with Gemini body retryDelay = 15s -> immediate failover to Slot 2
    behavior.set('aistudio-1', () => {
      throw new ProviderHttpError({
        provider: 'gemini',
        status: 429,
        body: '{"error":{"code":429,"status":"RESOURCE_EXHAUSTED","details":[{"retryDelay":"15s"}]}}',
      });
    });

    const r1 = await provider.generate(makeRequest());
    assert.equal(r1.text, 'served-by:aistudio-2');
    assert.deepEqual(callsBySlot, ['aistudio-1', 'aistudio-2']);
    assert.equal(failovers.length, 1);
    assert.deepEqual(failovers[0], { fromSlotId: 'aistudio-1', newState: 'cooldown', kind: 'throttle' });

    const snapAfter429 = pool.snapshot();
    assert.equal(snapAfter429.slots[0].state, 'cooldown');
    assert.equal(snapAfter429.slots[0].cooldownRemainingMs, 15_000);
    assert.equal(snapAfter429.activeSlotId, 'aistudio-3');

    // While Slot 1 is cooling down (t + 5s), rotate to Slot 3
    clock += 5_000;
    const r2 = await provider.generate(makeRequest());
    assert.equal(r2.text, 'served-by:aistudio-3');
    assert.deepEqual(callsBySlot, ['aistudio-1', 'aistudio-2', 'aistudio-3']);

    // Slot 2 also hits 429 (20s) -> fails over to Slot 3
    behavior.set('aistudio-2', () => {
      throw new ProviderHttpError({
        provider: 'gemini',
        status: 429,
        body: 'Quota exceeded. Please retry in 20s.',
      });
    });
    const r3 = await provider.generate(makeRequest());
    assert.equal(r3.text, 'served-by:aistudio-3');

    // Slot 3 also hits 429 (30s) -> all slots in cooldown -> fail fast with KeyPoolExhaustedError
    behavior.set('aistudio-3', () => {
      throw new ProviderHttpError({
        provider: 'gemini',
        status: 429,
        body: '{"error":{"status":"RESOURCE_EXHAUSTED","details":[{"retryDelay":"30s"}]}}',
      });
    });
    await assert.rejects(
      () => provider.generate(makeRequest()),
      (err: unknown) => {
        assert.ok(err instanceof KeyPoolExhaustedError);
        assert.equal(err.provider, 'aistudio');
        // Slot 1 had 10_000ms left (15s - 5s)
        assert.equal(err.retryAfterMs, 10_000);
        assert.equal(err.slots.length, 3);
        assert.ok(!err.message.includes('AI' + 'za-key-one-1111'), 'must never leak raw key');
        return true;
      },
    );

    // Advance past Slot 1 cooldown (t + 10s -> total 15s) and restore Slot 1 health -> auto-return!
    clock += 10_000;
    behavior.delete('aistudio-1');
    const r4 = await provider.generate(makeRequest());
    assert.equal(r4.text, 'served-by:aistudio-1');
    const snapRecovered = pool.snapshot();
    assert.equal(snapRecovered.slots[0].state, 'active');
    assert.equal(snapRecovered.slots[0].consecutiveFailures, 0);
    assert.equal(snapRecovered.activeSlotId, 'aistudio-1');
  });

  for (const kind of ['root', 'worker'] as const) {
    it(`keeps ${kind} input pending if A recovers from 429 while B fails auth`, async (t) => {
      const { client, dbPath, tracesDir, sockPath, workDir, cleanup } = await createTestKernel('leaf-i4929-');
      t.after(cleanup);
      const actorId = kind;
      await client.upsertActor({ id: actorId, kind, name: kind, model: 'openai/gpt-5', budgetCents: 1000, workDir });
      const { inboxSeq } = await client.postInbox({
        targetActorId: actorId, senderId: 'user', kind: 'user_message', payload: { text: 'hello' },
      });
      let now = 10_000;
      const calls: string[] = [];
      const pool = new ProviderKeyPool({
        provider: 'openai', now: () => now, env: {},
        slots: [{ id: 'a', apiKey: 'test-a' }, { id: 'b', apiKey: 'test-b' }],
      });
      const provider = new KeyPoolModelProvider({
        kind: 'openai', pool,
        createSlotProvider: ({ id }) => ({
          kind: 'openai',
          async generate() {
            calls.push(id);
            if (calls.length === 1) throw new ProviderHttpError({ provider: 'openai', status: 429, body: 'busy', retryAfterMs: 1000 });
            if (id === 'b') {
              now += 1150;
              throw new ProviderHttpError({ provider: 'openai', status: 401, body: 'invalid_api_key' });
            }
            return makeOkResponse('recovered');
          },
        }),
      });
      const turn = (sessionId: string) => runFixtureTurn({
        dbPath, tracesDir, socketPath: sockPath, actorId, sessionId, runtimeMode: 'api', provider,
      });
      const first = await turn('initial');
      assert.deepEqual(calls, ['a', 'b']);
      assert.deepEqual(pool.snapshot().slots.map(s => s.state), ['active', 'disabled_auth']);
      assert.equal(first.status, 'failed');
      assert.ok(first.retryAfterMs !== undefined && first.retryAfterMs > 0 && first.retryAfterMs <= 1000, first.reason);
      assert.ok(!first.apiConfigHeld && !first.retryExhausted);
      assert.deepEqual(first.drainedInboxSeqs, []);

      now += first.retryAfterMs;
      const next = await turn('retry');
      assert.equal(next.status, 'completed', next.reason);
      assert.deepEqual(next.drainedInboxSeqs, [inboxSeq]);
      assert.deepEqual(calls, ['a', 'b', 'a']);
      assert.equal(pool.snapshot().slots[0].consecutiveFailures, 0);
    });
  }

  for (const status of [429, 401]) {
    it(`returns a concurrent success without undoing a later HTTP ${status}`, async () => {
      const pool = new ProviderKeyPool({
        provider: 'openai', now: () => 10_000, env: {},
        slots: [{ id: 'a', apiKey: 'test-a' }, { id: 'b', apiKey: 'test-b' }],
      });
      const slow = Promise.withResolvers<ModelResponse>();
      const calls: string[] = [];
      const provider = new KeyPoolModelProvider({
        kind: 'openai', pool,
        createSlotProvider: ({ id }) => ({
          kind: 'openai',
          async generate() {
            calls.push(id);
            if (calls.length === 1) return slow.promise;
            if (calls.length === 3) throw new ProviderHttpError({ provider: 'openai', status, body: 'failed', retryAfterMs: 120_000 });
            return makeOkResponse(id);
          },
        }),
      });
      const pending = provider.generate(makeRequest());
      const second = provider.generate(makeRequest());
      const third = provider.generate(makeRequest());
      assert.equal((await second).text, 'b');
      assert.equal((await third).text, 'b');
      const failed = pool.snapshot().slots[0];
      assert.equal(failed.state, status === 429 ? 'cooldown' : 'disabled_auth');
      assert.equal(failed.cooldownRemainingMs, status === 429 ? 120_000 : 0);
      slow.resolve(makeOkResponse('slow success'));
      assert.equal((await pending).text, 'slow success');
      assert.deepEqual(pool.snapshot().slots[0], failed);
      assert.equal((await provider.generate(makeRequest())).text, 'b');
      assert.deepEqual(calls, ['a', 'b', 'a', 'b', 'b']);
    });
  }

  it('restores full concurrency after a successful probe outlives its lease without a successor', async () => {
    let now = 1000;
    const pool = new ProviderKeyPool({
      provider: 'openai', now: () => now, env: {}, slots: [{ id: 'a', apiKey: 'test-a' }],
    });
    pool.markFailure('a', classifyError(new ProviderHttpError({ provider: 'openai', status: 429, body: 'busy', retryAfterMs: 1000 })));
    now += 1000;
    const provider = new KeyPoolModelProvider({
      kind: 'openai', pool,
      createSlotProvider: () => ({
        kind: 'openai',
        async generate() {
          assert.equal(pool.snapshot().slots[0].state, 'probing');
          now += DEFAULT_PROBE_TIMEOUT_MS + 1;
          return makeOkResponse('slow');
        },
      }),
    });
    assert.equal((await provider.generate(makeRequest())).text, 'slow');
    const slot = pool.snapshot().slots[0];
    assert.equal(slot.lastSuccessAt, now);
    assert.equal(slot.consecutiveFailures, 0);
    assert.equal(pool.selectSlot().recoveredFromCooldown, false);
    assert.equal(pool.selectSlot().id, 'a');
  });

  it('updates retry policy on 1 → 2 → 1 slot reloads with the same primary', async () => {
    const configPath = path.join(tmpDir, 'pool.json');
    const slots = [{ id: 'a', apiKey: 'test-a' }, { id: 'b', apiKey: 'test-b' }];
    const write = (count: number) => fs.writeFileSync(configPath, JSON.stringify({ slots: slots.slice(0, count) }));
    write(1);
    const pool = new ProviderKeyPool({ provider: 'openai', configPath, reloadThrottleMs: 0, env: {} });
    const calls: unknown[] = [];
    let failNext = false;
    const provider = createModelProvider({
      kind: 'openai', keyPool: pool, env: {}, retry: { maxRetries: 1, baseDelayMs: 1, maxDelayMs: 1 },
      piAiRuntime: {
        normalizeContext: ctx => ctx,
        loadApi: async () => ({
          stream(_model, _ctx, opts) {
            calls.push(opts?.apiKey);
            return {
              async *[Symbol.asyncIterator]() {
                if (failNext) {
                  failNext = false;
                  throw new ProviderHttpError({ provider: 'openai', status: 503, body: 'unavailable' });
                }
                yield { type: 'text_delta', delta: 'ok' };
              },
              async result() { return { content: [{ type: 'text', text: 'ok' }], stopReason: 'stop' }; },
            };
          },
        }),
      },
    });
    const request = makeRequest({ model: 'gpt-4o-mini' });
    await provider.generate(request);
    write(2);
    failNext = true;
    await provider.generate(request);
    assert.deepEqual(calls.splice(0), ['test-a', 'test-a', 'test-b']);
    write(1);
    pool.resetSlot('a');
    failNext = true;
    await provider.generate(request);
    assert.deepEqual(calls, ['test-a', 'test-a']);
  });

  it('only lets the current half-open probe restore the slot', async () => {
    let now = 10_000;
    const pool = new ProviderKeyPool({
      provider: 'openai', now: () => now, probeTimeoutMs: 500, env: {},
      slots: [{ id: 'a', apiKey: 'test-a' }],
    });
    const old = Promise.withResolvers<ModelResponse>();
    const current = Promise.withResolvers<ModelResponse>();
    let calls = 0;
    const provider = new KeyPoolModelProvider({
      kind: 'openai', pool,
      createSlotProvider: () => ({
        kind: 'openai',
        async generate() { return ++calls === 1 ? old.promise : current.promise; },
      }),
    });
    pool.markFailure('a', classifyError(new ProviderHttpError({ provider: 'openai', status: 429, body: 'busy', retryAfterMs: 1000 })));
    now += 1000;
    const first = provider.generate(makeRequest());
    now += 500;
    const second = provider.generate(makeRequest());
    old.resolve(makeOkResponse('late'));
    assert.equal((await first).text, 'late');
    assert.equal(pool.snapshot().slots[0].state, 'probing');
    await assert.rejects(provider.generate(makeRequest()), (err: unknown) => {
      assert.ok(err instanceof KeyPoolExhaustedError);
      assert.equal(err.retryAfterMs, 500);
      const classified = classifyError(err);
      assert.equal(classified.kind, 'throttle');
      assert.equal(classified.retryAfterMs, 500);
      return true;
    });
    current.resolve(makeOkResponse('current'));
    assert.equal((await second).text, 'current');
    assert.equal(pool.snapshot().slots[0].state, 'active');
    assert.equal(pool.snapshot().slots[0].consecutiveFailures, 0);
    assert.equal(calls, 2);
  });

  it('fences late settlements across reload, removal and reuse of a slot ID', () => {
    const configPath = path.join(tmpDir, 'pool.json');
    const writeSlots = (apiKey?: string) => fs.writeFileSync(configPath, JSON.stringify({
      slots: apiKey ? [{ id: 'a', apiKey }] : [],
    }));
    writeSlots('original');
    const pool = new ProviderKeyPool({ provider: 'openai', configPath, env: {}, now: () => 1000 });
    const original = pool.selectSlot();
    assert.ok(pool.reload());
    assert.equal(pool.selectSlot().generation, original.generation);
    writeSlots('rotated');
    assert.ok(pool.reload());
    const rotated = pool.selectSlot();
    assert.ok(rotated.generation > original.generation);
    pool.markSuccess(original);
    assert.equal(pool.snapshot().slots[0].lastSuccessAt, undefined);

    writeSlots();
    assert.ok(pool.reload());
    writeSlots('rotated');
    assert.ok(pool.reload());
    const replacement = pool.selectSlot();
    assert.ok(replacement.generation > rotated.generation);
    pool.markFailure(rotated, classifyError(new ProviderHttpError({ provider: 'openai', status: 401, body: 'invalid_api_key' })));
    assert.equal(pool.snapshot().slots[0].state, 'active');
    pool.markSuccess(replacement);
    assert.equal(pool.snapshot().slots[0].lastSuccessAt, 1000);
  });

  it('permanently disables slot on Gemini 400 API_KEY_INVALID and account ban without retrying', async () => {
    let clock = 2_000_000;
    const calls: string[] = [];
    const pool = new ProviderKeyPool({
      provider: 'aistudio',
      now: () => clock,
      slots: [
        { id: 'slot-invalid', apiKey: 'AI' + 'za-bad-key-9999' },
        { id: 'slot-banned', apiKey: 'AI' + 'za-banned-key-8888' },
        { id: 'slot-good', apiKey: 'AI' + 'za-good-key-7777' },
      ],
    });

    const provider = new KeyPoolModelProvider({
      kind: 'gemini',
      pool,
      createSlotProvider: (slot): ModelProvider => ({
        kind: 'gemini',
        async generate() {
          calls.push(slot.id);
          if (slot.id === 'slot-invalid') {
            throw new ProviderHttpError({
              provider: 'gemini',
              status: 400,
              body: '{"error":{"code":400,"message":"API key not valid. Key AI' + 'za-bad-key-9999 rejected.","status":"INVALID_ARGUMENT","details":[{"reason":"API_KEY_INVALID"}]}}',
            });
          }
          if (slot.id === 'slot-banned') {
            throw new ProviderHttpError({
              provider: 'gemini',
              status: 403,
              body: '{"error":{"code":403,"message":"PERMISSION_DENIED: Consumer suspended due to abuse"}}',
            });
          }
          return makeOkResponse('ok-from-good');
        },
      }),
    });

    const res = await provider.generate(makeRequest());
    assert.equal(res.text, 'ok-from-good');
    assert.deepEqual(calls, ['slot-invalid', 'slot-banned', 'slot-good']);

    // Even after 24 hours, permanently disabled slots are NEVER retried
    clock += 86_400_000;
    const res2 = await provider.generate(makeRequest());
    assert.equal(res2.text, 'ok-from-good');
    assert.deepEqual(calls, ['slot-invalid', 'slot-banned', 'slot-good', 'slot-good']);

    const snap = pool.snapshot();
    assert.equal(snap.slots[0].state, 'disabled_auth');
    assert.equal(snap.slots[1].state, 'disabled_revoked');
    assert.equal(snap.slots[2].state, 'active');
    assert.equal(snap.slots[0].keyFingerprint, '****9999');
    // Raw secret must be scrubbed from lastError and snapshot JSON
    const snapJson = JSON.stringify(snap);
    assert.ok(!snapJson.includes('AI' + 'za-bad-key-9999'));
    assert.ok(!snapJson.includes('AI' + 'za-banned-key-8888'));
    assert.ok(!snapJson.includes('AI' + 'za-good-key-7777'));
  });

  it('applies differentiated cooldowns: quotaRest (15m), creditLadder (30m->2h), rateForget (30m), and 502 permission_error -> disabled_revoked', async () => {
    let clock = 5_000_000;
    const pool = new ProviderKeyPool({
      provider: 'aistudio',
      now: () => clock,
      defaultCooldownMs: 30_000,
      rateForgetMs: 30 * 60_000,
      slots: [
        { id: 'slot-quota', apiKey: 'AI' + 'za-quota-key-1111' },
        { id: 'slot-credit', apiKey: 'AI' + 'za-credit-key-2222' },
        { id: 'slot-502ban', apiKey: 'AI' + 'za-ban502-key-3333' },
        { id: 'slot-rate', apiKey: 'AI' + 'za-rate-key-4444' },
        { id: 'slot-ok', apiKey: 'AI' + 'za-ok-key-5555' },
      ],
    });

    // 1) Daily quota exhaustion without Retry-After -> quotaRest (15m)
    const quotaErr = classifyError(
      new ProviderHttpError({ provider: 'gemini', status: 429, body: '{"error":{"status":"RESOURCE_EXHAUSTED","message":"GenerateRequestsPerDay exceeded"}}' }),
      'gemini',
    );
    const dQuota = pool.markFailure('slot-quota', quotaErr);
    assert.equal(dQuota.reason, 'quota');
    assert.equal(dQuota.newState, 'cooldown');
    assert.equal(pool.snapshot().slots[0].cooldownRemainingMs, DEFAULT_QUOTA_COOLDOWN_MS);

    // 2) Out of credit (402 / insufficient_quota) -> creditLadder (30m -> 2h)
    const creditErr = classifyError(
      new ProviderHttpError({ provider: 'openai', status: 402, body: 'insufficient_quota: credit balance is too low' }),
      'openai',
    );
    const dCredit1 = pool.markFailure('slot-credit', creditErr);
    assert.equal(dCredit1.reason, 'credit');
    assert.equal(pool.snapshot().slots[1].cooldownRemainingMs, DEFAULT_CREDIT_LADDER_MS[0]);
    assert.equal(pool.snapshot().slots[1].creditRung, 1);
    const dCredit2 = pool.markFailure('slot-credit', creditErr);
    assert.equal(dCredit2.reason, 'credit');
    assert.equal(pool.snapshot().slots[1].cooldownRemainingMs, DEFAULT_CREDIT_LADDER_MS[1]);
    assert.equal(pool.snapshot().slots[1].creditRung, 2);

    // 3) 502 permission_error -> permanent disabled_revoked
    const ban502Err = classifyError(
      new ProviderHttpError({ provider: 'gemini', status: 502, body: '{"error":{"type":"permission_error","message":"Account suspended"}}' }),
      'gemini',
    );
    const dBan = pool.markFailure('slot-502ban', ban502Err);
    assert.equal(dBan.reason, 'revoked');
    assert.equal(dBan.newState, 'disabled_revoked');

    // 4) rateForget: rate failure #1 -> 30s; recover & stay healthy >= 30m -> next rate failure resets to 30s (not 60s)
    const rateErr = classifyError(
      new ProviderHttpError({ provider: 'gemini', status: 429, body: 'Too Many Requests' }),
      'gemini',
    );
    pool.markFailure('slot-rate', rateErr);
    assert.equal(pool.snapshot().slots[3].cooldownRemainingMs, 30_000);
    // Expire cooldown (t + 30s) and probe slot-rate via selectSlot (ignoring earlier slots)
    clock += 30_000;
    const exclude = new Set(['slot-quota', 'slot-credit', 'slot-502ban']);
    const probed = pool.selectSlot(exclude);
    assert.equal(probed.id, 'slot-rate');
    assert.equal(probed.recoveredFromCooldown, true);
    // Advance past rateForget (30m) without markSuccess -> streak resets on next rate failure!
    clock += 30 * 60_000;
    pool.markFailure('slot-rate', rateErr);
    assert.equal(pool.snapshot().slots[3].cooldownRemainingMs, 30_000);
    assert.equal(pool.snapshot().slots[3].consecutiveFailures, 1);
  });

  it('hot-reloads keys and contextWindow via mtime check without restart, preserving unchanged slot state', async () => {
    const cfgPath = path.join(tmpDir, 'keys.json');
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        version: 1,
        providers: {
          aistudio: {
            contextWindow: 400_000,
            slots: [
              { id: 'k1', apiKey: 'AI' + 'za-initial-key-1111' },
              { id: 'k2', apiKey: 'AI' + 'za-initial-key-2222' },
            ],
          },
        },
      }),
      'utf8',
    );

    let clock = 10_000_000;
    const seenKeys: string[] = [];
    const pool = new ProviderKeyPool({ provider: 'aistudio', configPath: cfgPath, now: () => clock });
    assert.equal(pool.getContextWindow(), 400_000);

    const provider = new KeyPoolModelProvider({
      kind: 'gemini',
      pool,
      createSlotProvider: (slot): ModelProvider => ({
        kind: 'gemini',
        async generate() {
          seenKeys.push(`${slot.id}:${slot.apiKey.slice(-4)}`);
          if (slot.apiKey === 'AI' + 'za-initial-key-1111') {
            throw new ProviderHttpError({ provider: 'gemini', status: 401, body: 'Unauthorized: invalid_api_key' });
          }
          return makeOkResponse(`ok:${slot.id}`);
        },
      }),
    });

    // k1 fails auth -> permanently disabled; fails over to k2
    const r1 = await provider.generate(makeRequest());
    assert.equal(r1.text, 'ok:k2');
    assert.equal(pool.snapshot().slots[0].state, 'disabled_auth');

    // Hot-reload #1: add k3 and lower contextWindow to 50_000 WITHOUT rotating k1 -> k1 MUST stay disabled_auth
    const mtime1 = new Date(Date.now() + 2_000);
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        version: 1,
        providers: {
          aistudio: {
            contextWindow: 50_000,
            slots: [
              { id: 'k1', apiKey: 'AI' + 'za-initial-key-1111' },
              { id: 'k2', apiKey: 'AI' + 'za-initial-key-2222' },
              { id: 'k3', apiKey: 'AI' + 'za-added-key-3333' },
            ],
          },
        },
      }),
      'utf8',
    );
    fs.utimesSync(cfgPath, mtime1, mtime1);
    clock += DEFAULT_RELOAD_THROTTLE_MS;

    assert.equal(pool.getContextWindow(), 50_000);
    const snap1 = pool.snapshot();
    assert.equal(snap1.reloadCount, 1);
    assert.equal(snap1.totalSlots, 3);
    assert.equal(snap1.slots[0].state, 'disabled_auth');
    assert.equal(snap1.activeSlotId, 'k2');

    // Hot-reload #2: rotate k1 to a fresh valid key and raise contextWindow to 300_000 -> k1 resets to active!
    const mtime2 = new Date(Date.now() + 4_000);
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        version: 1,
        providers: {
          aistudio: {
            contextWindow: 300_000,
            slots: [
              { id: 'k1', apiKey: 'AI' + 'za-rotated-key-9999' },
              { id: 'k2', apiKey: 'AI' + 'za-initial-key-2222' },
              { id: 'k3', apiKey: 'AI' + 'za-added-key-3333' },
            ],
          },
        },
      }),
      'utf8',
    );
    fs.utimesSync(cfgPath, mtime2, mtime2);
    clock += DEFAULT_RELOAD_THROTTLE_MS;

    const r2 = await provider.generate(makeRequest());
    assert.equal(r2.text, 'ok:k1');
    assert.equal(pool.getContextWindow(), 300_000);
    assert.equal(pool.snapshot().reloadCount, 2);
    assert.equal(pool.snapshot().slots[0].state, 'active');
    assert.deepEqual(seenKeys, ['k1:1111', 'k2:2222', 'k1:9999']);

    // Malformed JSON write during hot-reload keeps last known-good config without throwing
    const mtime3 = new Date(Date.now() + 6_000);
    fs.writeFileSync(cfgPath, '{invalid json', 'utf8');
    fs.utimesSync(cfgPath, mtime3, mtime3);
    clock += DEFAULT_RELOAD_THROTTLE_MS;
    const r3 = await provider.generate(makeRequest());
    assert.equal(r3.text, 'ok:k2');
    assert.ok(pool.snapshot().lastReloadError);
  });

  it('enforces hard 400K contextWindow cap BEFORE dispatching to provider and classifies as context_length', async () => {
    let dispatched = 0;
    const pool = new ProviderKeyPool({
      provider: 'aistudio',
      slots: [{ id: 'aistudio-1', apiKey: 'AI' + 'za-cap-key-1234' }],
    });
    assert.equal(pool.getContextWindow(), DEFAULT_AISTUDIO_CONTEXT_WINDOW);

    const provider = new KeyPoolModelProvider({
      kind: 'gemini',
      pool,
      createSlotProvider: (): ModelProvider => ({
        kind: 'gemini',
        async generate() {
          dispatched += 1;
          return makeOkResponse('should-not-run');
        },
      }),
    });

    // ~405_000 tokens (405_000 * 4 bytes = 1_620_000 chars) > 400_000 hard cap
    const oversized = makeRequest({
      messages: [{ role: 'user', content: 'x'.repeat(1_620_000) }],
    });

    await assert.rejects(
      () => provider.generate(oversized),
      (err: unknown) => {
        assert.ok(err instanceof ContextWindowExceededError);
        assert.equal(err.contextWindow, 400_000);
        assert.ok(err.estimatedTokens > 400_000);
        const classified = classifyError(err, 'aistudio');
        assert.equal(classified.kind, 'context_length');
        assert.equal(classified.retryable, false);
        assert.equal(isFatalActorRequestError(err, 'aistudio'), false);
        return true;
      },
    );

    // Zero calls reached upstream provider and slot remains completely healthy
    assert.equal(dispatched, 0);
    assert.equal(pool.snapshot().slots[0].state, 'active');
    assert.equal(pool.snapshot().slots[0].totalRequests, 0);

    // Hot-updated smaller cap via config file blocks smaller requests immediately
    const cfgPath = path.join(tmpDir, 'cap.json');
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({ contextWindow: 100, slots: [{ id: 's1', apiKey: 'AI' + 'za-cap-small-5678' }] }),
      'utf8',
    );
    const smallPool = new ProviderKeyPool({ provider: 'aistudio', configPath: cfgPath });
    const smallProvider = new KeyPoolModelProvider({
      kind: 'gemini',
      pool: smallPool,
      createSlotProvider: (): ModelProvider => ({
        kind: 'gemini',
        async generate() {
          dispatched += 1;
          return makeOkResponse('ok');
        },
      }),
    });
    await assert.rejects(
      () => smallProvider.generate(makeRequest({ messages: [{ role: 'user', content: 'a'.repeat(500) }] })),
      ContextWindowExceededError,
    );
    assert.equal(dispatched, 0);
  });

  it('wires createModelProvider with keyPoolConfig over real HTTP mock server (failover during cooldown)', async () => {
    const receivedAuths: string[] = [];
    const server = http.createServer((req, res) => {
      const auth = String(req.headers.authorization ?? '');
      receivedAuths.push(auth);
      req.resume();
      req.on('end', () => {
        if (auth === 'Bearer sk-slot-1-throttled') {
          res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '10' });
          res.end(JSON.stringify({ error: { message: 'Rate limit exceeded' } }));
          return;
        }
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(
          `data: ${JSON.stringify({
            id: 'c1',
            object: 'chat.completion.chunk',
            choices: [{ index: 0, delta: { content: 'failover-ok' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 12, completion_tokens: 4 },
          })}\n\n`,
        );
        res.write('data: [DONE]\n\n');
        res.end();
      });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${addr.port}/v1`;

    try {
      const provider = createModelProvider({
        kind: 'openai',
        apiMode: 'chat',
        baseUrl,
        keyPoolConfig: {
          slots: [
            { id: 'slot-1', apiKey: 'sk-slot-1-throttled' },
            { id: 'slot-2', apiKey: 'sk-slot-2-healthy' },
          ],
          contextWindow: 400_000,
        },
      });

      const r1 = await provider.generate(makeRequest({ model: 'gpt-4o-mini' }));
      assert.equal(r1.text, 'failover-ok');
      const r2 = await provider.generate(makeRequest({ model: 'gpt-4o-mini' }));
      assert.equal(r2.text, 'failover-ok');

      // Turn 1 tried slot-1 (429) -> failed over to slot-2; Turn 2 stuck to slot-2 while slot-1 cooled down
      assert.deepEqual(receivedAuths, [
        'Bearer sk-slot-1-throttled',
        'Bearer sk-slot-2-healthy',
        'Bearer sk-slot-2-healthy',
      ]);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('8. Gemini 503 UNAVAILABLE (high demand) enters temporary cooldown + fails over without permanent disable', async () => {
    let clock = 1_700_000_000_000;
    const pool = new ProviderKeyPool({
      provider: 'aistudio',
      now: () => clock,
      defaultCooldownMs: 30_000,
      transportCooldownMs: 10_000,
      slots: [
        { id: 'aistudio-1', apiKey: 'AI' + 'zaSy-slot-1-503-test' },
        { id: 'aistudio-2', apiKey: 'AI' + 'zaSy-slot-2-503-test' },
      ],
    });

    const rawGemini503 = new Error(
      JSON.stringify({
        error: {
          code: 503,
          message:
            'This model is currently experiencing high demand. Spikes in demand are usually temporary. Please try again later.',
          status: 'UNAVAILABLE',
        },
      }),
    );

    const calls: string[] = [];
    let failSlot1 = true;
    const provider = new KeyPoolModelProvider({
      kind: 'gemini',
      pool,
      createSlotProvider: (slot) => ({
        kind: 'gemini',
        async generate() {
          calls.push(slot.id);
          if (slot.id === 'aistudio-1' && failSlot1) throw rawGemini503;
          return { text: `ok:${slot.id}`, stopReason: 'stop', toolCalls: [], usage: { inputTokens: 10, outputTokens: 5, costCents: 0 } };
        },
      }),
    });

    // Turn 1: slot-1 hits raw JSON 503 UNAVAILABLE -> temporary cooldown + immediate failover to slot-2
    const r1 = await provider.generate(makeRequest({ model: 'gemini-4-neon' }));
    assert.equal(r1.text, 'ok:aistudio-2');
    assert.deepEqual(calls, ['aistudio-1', 'aistudio-2']);

    const snap1 = pool.snapshot();
    assert.equal(snap1.slots[0].state, 'cooldown');
    assert.ok(snap1.slots[0].cooldownRemainingMs >= 10_000, 'must back off instead of tight-looping');

    // Turn 2 during cooldown: sticks to slot-2 without hammering slot-1
    const r2 = await provider.generate(makeRequest({ model: 'gemini-4-neon' }));
    assert.equal(r2.text, 'ok:aistudio-2');
    assert.deepEqual(calls, ['aistudio-1', 'aistudio-2', 'aistudio-2']);

    // Turn 3 after cooldown expires: recovers cleanly back to primary slot-1
    failSlot1 = false;
    clock += snap1.slots[0].cooldownRemainingMs + 1000;
    const r3 = await provider.generate(makeRequest({ model: 'gemini-4-neon' }));
    assert.equal(r3.text, 'ok:aistudio-1');
    assert.equal(pool.snapshot().slots[0].state, 'active');
    assert.equal(pool.snapshot().activeSlotId, 'aistudio-1');

    // Next healthy turn stays sticky on the freshly recovered primary before resuming rotation
    const r4 = await provider.generate(makeRequest({ model: 'gemini-4-neon' }));
    assert.equal(r4.text, 'ok:aistudio-1');
    assert.equal(pool.snapshot().activeSlotId, 'aistudio-2');

    // Also verify HTTP 503 ProviderHttpError enters transport cooldown (never disabled_auth/ban)
    const http503Decision = pool.markFailure(
      'aistudio-1',
      classifyError(
        new ProviderHttpError({ provider: 'aistudio', status: 503, body: 'Service Unavailable' }),
        'aistudio',
      ),
    );
    assert.equal(http503Decision.failover, true);
    assert.equal(http503Decision.newState, 'cooldown');
  });

  it('classifies Gemini "exceeded your current quota" as quota/rate (NOT credit ladder), keeping 402/billing as credit', () => {
    let clock = 20_000_000;
    const pool = new ProviderKeyPool({
      provider: 'aistudio',
      now: () => clock,
      slots: [
        { id: 'gemini-quota', apiKey: 'AI' + 'za-quota-test-1111' },
        { id: 'gemini-rate', apiKey: 'AI' + 'za-rate-test-2222' },
        { id: 'billing-402', apiKey: 'sk-billing-402-3333' },
        { id: 'billing-msg', apiKey: 'sk-billing-msg-4444' },
      ],
    });

    // Gemini temporary quota error without retryDelay -> 'quota' (15m), NOT 'credit' (30m->7d)
    const geminiQuotaErr = classifyError(
      new ProviderHttpError({
        provider: 'gemini',
        status: 429,
        body: '{"error":{"code":429,"message":"You exceeded your current quota, please check your plan and billing details.","status":"RESOURCE_EXHAUSTED"}}',
      }),
      'gemini',
    );
    assert.equal(classifySlotFailureReason(geminiQuotaErr), 'quota');
    const dQuota = pool.markFailure('gemini-quota', geminiQuotaErr);
    assert.equal(dQuota.reason, 'quota');
    assert.equal(dQuota.newState, 'cooldown');
    const snapQuota = pool.snapshot().slots[0];
    assert.equal(snapQuota.cooldownRemainingMs, DEFAULT_QUOTA_COOLDOWN_MS);
    assert.equal(snapQuota.creditRung, 0);

    // Plain 429 with "You exceeded your current quota" (no RESOURCE_EXHAUSTED) -> still 'quota', NOT 'credit'
    const plainQuotaErr = classifyError(
      new ProviderHttpError({
        provider: 'gemini',
        status: 429,
        body: 'You exceeded your current quota. Please try again later.',
      }),
      'gemini',
    );
    assert.equal(classifySlotFailureReason(plainQuotaErr), 'quota');

    // Gemini "exceeded your current quota" WITH retryDelay -> 'rate' (short vendor backoff), NOT 'credit'
    const geminiQuotaWithRetry = classifyError(
      new ProviderHttpError({
        provider: 'gemini',
        status: 429,
        body: '{"error":{"code":429,"message":"You exceeded your current quota.","details":[{"retryDelay":"12s"}]}}',
      }),
      'gemini',
    );
    assert.equal(classifySlotFailureReason(geminiQuotaWithRetry), 'rate');
    const dRate = pool.markFailure('gemini-rate', geminiQuotaWithRetry);
    assert.equal(dRate.reason, 'rate');
    assert.equal(pool.snapshot().slots[1].cooldownRemainingMs, 12_000);
    assert.equal(pool.snapshot().slots[1].creditRung, 0);

    // HTTP 402 -> 'credit' ladder (30m -> 2h)
    const http402Err = classifyError(
      new ProviderHttpError({ provider: 'openai', status: 402, body: 'Payment required' }),
      'openai',
    );
    assert.equal(classifySlotFailureReason(http402Err), 'credit');
    const d402 = pool.markFailure('billing-402', http402Err);
    assert.equal(d402.reason, 'credit');
    assert.equal(pool.snapshot().slots[2].cooldownRemainingMs, DEFAULT_CREDIT_LADDER_MS[0]);
    assert.equal(pool.snapshot().slots[2].creditRung, 1);

    // Explicit billing/insufficient credit messages -> 'credit'
    for (const msg of [
      'insufficient credit on account',
      'Your credit balance is too low to access this API',
      'Account is out of credit',
      'You have reached your billing hard limit',
      'Payment required to continue',
    ]) {
      const err = classifyError(new ProviderHttpError({ provider: 'openai', status: 429, body: msg }), 'openai');
      assert.equal(classifySlotFailureReason(err), 'credit', `expected credit for: ${msg}`);
    }
    const dBilling = pool.markFailure(
      'billing-msg',
      classifyError(new ProviderHttpError({ provider: 'openai', status: 429, body: 'insufficient credit' }), 'openai'),
    );
    assert.equal(dBilling.reason, 'credit');
    assert.equal(pool.snapshot().slots[3].cooldownRemainingMs, DEFAULT_CREDIT_LADDER_MS[0]);
  });

  it('enforces half-open single-probe recovery on cooldown expiry, failure backoff, and probe lease timeout', async () => {
    let clock = 30_000_000;
    const pool = new ProviderKeyPool({
      provider: 'aistudio',
      now: () => clock,
      defaultCooldownMs: 10_000,
      probeTimeoutMs: 15_000,
      slots: [
        { id: 'slot-1', apiKey: 'AI' + 'za-probe-key-1111' },
        { id: 'slot-2', apiKey: 'AI' + 'za-probe-key-2222' },
      ],
    });
    assert.equal(DEFAULT_PROBE_TIMEOUT_MS, 30_000);

    const rateErr = classifyError(
      new ProviderHttpError({ provider: 'gemini', status: 429, body: 'Too Many Requests' }),
      'gemini',
    );

    // Put slot-1 into 10s cooldown
    pool.markFailure('slot-1', rateErr);
    assert.equal(pool.snapshot().slots[0].state, 'cooldown');

    // Expire cooldown: caller #1 acquires slot-1 in 'probing' state
    clock += 10_000;
    const probe1 = pool.selectSlot();
    assert.equal(probe1.id, 'slot-1');
    assert.equal(probe1.recoveredFromCooldown, true);
    assert.equal(pool.snapshot().slots[0].state, 'probing');
    assert.equal(pool.snapshot().availableSlots, 1); // only slot-2 is available

    // Concurrent caller #2 skips probing slot-1 and falls back to healthy slot-2
    const concurrent2 = pool.selectSlot();
    assert.equal(concurrent2.id, 'slot-2');
    assert.equal(concurrent2.recoveredFromCooldown, false);

    // Probe fails -> clears probing and applies normal exponential backoff (20s for 2nd consecutive failure)
    const failDecision = pool.markFailure(probe1, rateErr);
    assert.equal(failDecision.newState, 'cooldown');
    assert.equal(pool.snapshot().slots[0].state, 'cooldown');
    assert.equal(pool.snapshot().slots[0].cooldownRemainingMs, 20_000);

    // Expire 20s cooldown -> caller #3 probes slot-1, caller #4 uses slot-2, then probe succeeds -> full concurrency restored
    clock += 20_000;
    const probe3 = pool.selectSlot();
    assert.equal(probe3.id, 'slot-1');
    assert.equal(pool.snapshot().slots[0].state, 'probing');
    assert.equal(pool.selectSlot().id, 'slot-2');

    pool.markSuccess(probe3);
    assert.equal(pool.snapshot().slots[0].state, 'active');
    assert.equal(pool.snapshot().availableSlots, 2);
    // Two calls on slot-2 are still outstanding, so fill slot-1 first.
    assert.equal(pool.selectSlot().id, 'slot-1');
    assert.equal(pool.selectSlot().id, 'slot-1');

    // Crashed/abandoned probe lease test: put both slots in cooldown, expire slot-1, acquire probe and never report
    pool.markFailure('slot-1', rateErr); // 10s cooldown
    pool.markFailure('slot-2', rateErr); // 10s cooldown (actually slot-2 cooldown is at same clock + 10s)
    clock += 10_000;
    const crashedProbe = pool.selectSlot(new Set(['slot-2']));
    assert.equal(crashedProbe.id, 'slot-1');
    assert.equal(pool.snapshot().slots[0].state, 'probing');

    // Exclude slot-2 to verify single-slot exhaustion reports remaining probe lease
    assert.throws(
      () => pool.selectSlot(new Set(['slot-2'])),
      (err: unknown) => {
        assert.ok(err instanceof KeyPoolExhaustedError);
        assert.equal(err.retryAfterMs, 15_000);
        assert.equal(err.slots[0].state, 'probing');
        return true;
      },
    );

    // Advance past probeTimeoutMs (15s) -> slot-1 is NOT wedged; a new single caller can re-probe it
    clock += 15_000;
    const recoveryProbe = pool.selectSlot(new Set(['slot-2']));
    assert.equal(recoveryProbe.id, 'slot-1');
    assert.equal(recoveryProbe.recoveredFromCooldown, true);
    pool.releaseProbe(crashedProbe);
    assert.equal(pool.snapshot().slots[0].state, 'probing');
    // Still only ONE caller allowed during the renewed probe lease
    assert.throws(() => pool.selectSlot(new Set(['slot-2'])), KeyPoolExhaustedError);
    pool.markSuccess(recoveryProbe);

    // End-to-end concurrent KeyPoolModelProvider.generate(): 2 concurrent calls after cooldown expiry
    pool.resetSlot('slot-2');
    pool.markFailure('slot-1', rateErr); // 10s cooldown
    clock += 10_000;
    let releaseSlot1!: () => void;
    const slot1Gate = new Promise<void>((resolve) => { releaseSlot1 = resolve; });
    const startedOn: string[] = [];
    const provider = new KeyPoolModelProvider({
      kind: 'gemini',
      pool,
      createSlotProvider: (slot): ModelProvider => ({
        kind: 'gemini',
        async generate() {
          startedOn.push(slot.id);
          if (slot.id === 'slot-1') await slot1Gate;
          return makeOkResponse(`ok:${slot.id}`);
        },
      }),
    });

    const p1 = provider.generate(makeRequest());
    const p2 = provider.generate(makeRequest());
    const r2 = await p2;
    assert.equal(r2.text, 'ok:slot-2');
    assert.deepEqual(startedOn, ['slot-1', 'slot-2']);
    releaseSlot1();
    const r1 = await p1;
    assert.equal(r1.text, 'ok:slot-1');
    assert.equal(pool.snapshot().slots[0].state, 'active');
  });

  it('preserves recovered slot affinity after half-open probe success without disrupting rotation on probe abort/failure', async () => {
    let clock = 50_000_000;
    const pool = new ProviderKeyPool({
      provider: 'aistudio',
      now: () => clock,
      defaultCooldownMs: 10_000,
      slots: [
        { id: 'slot-1', apiKey: 'AI' + 'za-affinity-1111' },
        { id: 'slot-2', apiKey: 'AI' + 'za-affinity-2222' },
        { id: 'slot-3', apiKey: 'AI' + 'za-affinity-3333' },
      ],
    });
    const rateErr = classifyError(
      new ProviderHttpError({ provider: 'gemini', status: 429, body: 'Too Many Requests' }),
      'gemini',
    );

    // slot-1 fails -> failover to slot-2; cursor moves to slot-3; slot-3 serves -> cursor moves to slot-1;
    // slot-2 serves -> cursor is now at slot-3 when slot-1's cooldown expires.
    const s1 = pool.selectSlot();
    assert.equal(s1.id, 'slot-1');
    pool.markFailure(s1, rateErr);
    const s2a = pool.selectSlot(new Set(['slot-1']));
    assert.equal(s2a.id, 'slot-2');
    pool.markSuccess(s2a);
    const s3 = pool.selectSlot();
    assert.equal(s3.id, 'slot-3');
    pool.markSuccess(s3);
    const s2b = pool.selectSlot();
    assert.equal(s2b.id, 'slot-2');
    pool.markSuccess(s2b);
    assert.equal(pool.snapshot().activeSlotId, 'slot-3');

    // Expire slot-1 cooldown, abort the probe -> cursor stays on slot-3 (not perturbed)
    clock += 10_000;
    const abortedProbe = pool.selectSlot();
    assert.equal(abortedProbe.id, 'slot-1');
    assert.equal(abortedProbe.recoveredFromCooldown, true);
    pool.releaseProbe(abortedProbe);
    const nextHealthy = pool.selectSlot(new Set(['slot-1']));
    assert.equal(nextHealthy.id, 'slot-3');
    pool.markSuccess(nextHealthy);

    // Probe slot-1 and succeed -> activeSlotId and next equal-load turn stick to slot-1 before resuming rotation
    const goodProbe = pool.selectSlot();
    assert.equal(goodProbe.id, 'slot-1');
    assert.equal(goodProbe.recoveredFromCooldown, true);
    pool.markSuccess(goodProbe);
    assert.equal(pool.snapshot().slots[0].state, 'active');
    assert.equal(pool.snapshot().activeSlotId, 'slot-1');

    const afterRecovery1 = pool.selectSlot();
    assert.equal(afterRecovery1.id, 'slot-1');
    assert.equal(afterRecovery1.recoveredFromCooldown, false);
    pool.markSuccess(afterRecovery1);
    assert.equal(pool.snapshot().activeSlotId, 'slot-2');
  });

  it('throttles reloadIfChanged() statSync calls to 5000ms and supports force=true', () => {
    let clock = 40_000_000;
    const cfgPath = path.join(tmpDir, 'throttled-keys.json');
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({ contextWindow: 100_000, slots: [{ id: 's1', apiKey: 'AI' + 'za-throttle-key-1111' }] }),
      'utf8',
    );

    const statSpy = mock.method(fs, 'statSync');
    try {
      const pool = new ProviderKeyPool({ provider: 'aistudio', configPath: cfgPath, now: () => clock });
      const initialStats = statSpy.mock.callCount();
      assert.equal(initialStats, 1);
      assert.equal(pool.getContextWindow(), 100_000);

      // Hot-path calls within 5000ms must NOT invoke fs.statSync
      for (let i = 0; i < 10; i += 1) {
        clock += 400; // total +4000ms < 5000ms
        pool.selectSlot();
        pool.getContextWindow();
        pool.snapshot();
        assert.equal(pool.reloadIfChanged(), false);
      }
      assert.equal(statSpy.mock.callCount(), initialStats, 'must throttle fs.statSync within 5000ms window');

      // Update file while still within 5000ms window -> throttled reloadIfChanged() ignores it
      const mtime1 = new Date(Date.now() + 2_000);
      fs.writeFileSync(
        cfgPath,
        JSON.stringify({ contextWindow: 200_000, slots: [{ id: 's1', apiKey: 'AI' + 'za-throttle-key-1111' }] }),
        'utf8',
      );
      fs.utimesSync(cfgPath, mtime1, mtime1);

      assert.equal(pool.reloadIfChanged(), false);
      assert.equal(pool.getContextWindow(), 100_000);
      assert.equal(statSpy.mock.callCount(), initialStats);

      // Explicit force=true bypasses throttle immediately
      assert.equal(pool.reloadIfChanged(true), true);
      assert.equal(pool.getContextWindow(), 200_000);
      assert.equal(statSpy.mock.callCount(), initialStats + 1);

      // Update file again -> throttled until 5000ms elapses from the forced check
      const mtime2 = new Date(Date.now() + 4_000);
      fs.writeFileSync(
        cfgPath,
        JSON.stringify({ contextWindow: 300_000, slots: [{ id: 's1', apiKey: 'AI' + 'za-throttle-key-1111' }] }),
        'utf8',
      );
      fs.utimesSync(cfgPath, mtime2, mtime2);

      clock += DEFAULT_RELOAD_THROTTLE_MS - 1;
      assert.equal(pool.reloadIfChanged(), false);
      assert.equal(pool.getContextWindow(), 200_000);
      assert.equal(statSpy.mock.callCount(), initialStats + 1);

      // At exactly +5000ms, statSync runs once and reloads the new config
      clock += 1;
      assert.equal(pool.reloadIfChanged(), true);
      assert.equal(pool.getContextWindow(), 300_000);
      assert.equal(statSpy.mock.callCount(), initialStats + 2);
      assert.equal(pool.snapshot().reloadCount, 2);
    } finally {
      statSpy.mock.restore();
    }
  });
});

it('exempts a provider pool only when every possible endpoint is local', () => {
  for (const baseUrl of ['http://localhost:1234/v1', 'https://example.org/v1']) {
    const provider = createModelProvider({
      kind: 'custom', baseUrl: 'http://127.0.0.1:11434/v1', env: {},
      keyPoolConfig: { slots: [{ id: 'primary', apiKey: 'test' }, { id: 'backup', apiKey: 'test2', baseUrl }] },
    });
    assert.equal(provider.localFree, baseUrl.startsWith('http://localhost'));
  }
});
