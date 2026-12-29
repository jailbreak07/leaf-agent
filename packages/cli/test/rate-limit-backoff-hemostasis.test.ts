import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { computeRateLimitBackoffMs } from '../src/runner-daemon-helpers.ts';
import { settleRunnerTurnSummary, type RunnerTurnState } from '../src/runner-turn-outcome.ts';
import type { BoundaryClient, ReadOnlyLocalStore, TurnSummary } from '../../runner/src/index.ts';

describe('P0 429 rate-limit backoff hemostasis (runner-turn-outcome)', () => {
  it('escalates exponential backoff, quarantines via kernel with countTowardsGlobalCb=false, and emits visibility alert at streak >= 5', async () => {
    assert.equal(computeRateLimitBackoffMs(1), 5_000);
    assert.equal(computeRateLimitBackoffMs(2), 15_000);
    assert.equal(computeRateLimitBackoffMs(3), 30_000);
    assert.equal(computeRateLimitBackoffMs(4), 60_000);
    assert.equal(computeRateLimitBackoffMs(5), 180_000);
    assert.equal(computeRateLimitBackoffMs(6), 300_000);

    const requests: Array<Record<string, unknown>> = [];
    const client = {
      async request(req: Record<string, unknown>) {
        requests.push(req);
        return { ok: true };
      },
    } as unknown as BoundaryClient;
    const store = {} as unknown as ReadOnlyLocalStore;
    const state: RunnerTurnState = {
      actorCooldownUntil: new Map(),
      actorFailures: new Map(),
      actorErrorStatusVisible: new Set(),
    };
    const emitted: Array<Record<string, unknown>> = [];
    let wakeups = 0;

    const makeSummary = (retryAfterMs?: number): TurnSummary => ({
      status: 'failed',
      reason: 'delegate_rate_limited_429:agy',
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
      actorId: 'w-opus-1',
      sessionId: 'sess-1',
      turnId: 'turn-1',
      stepsCompleted: 1,
      drainedInboxSeqs: [],
      readTraceBodies: {},
      sealedCalls: 0,
      storeStats: { sqliteReads: 0, casReads: 0, casHits: 0, expiredPlaceholders: 0, ipcReads: 0 as const },
      ipcSent: {},
      committedSeq: 1,
    });

    for (let i = 1; i <= 5; i += 1) {
      await settleRunnerTurnSummary({
        summary: makeSummary(),
        actorId: 'w-opus-1',
        actorName: 'opus-worker',
        parentId: 'agent1',
        client,
        store,
        runnerId: 'runner-1',
        pollMs: 100,
        busySkipCooldownMs: 500,
        emit: (ev) => emitted.push(ev),
        signalWakeup: () => { wakeups += 1; },
        state,
        flags: { quarantinedDuringTurn: false, circuitBrokenDuringTurn: false, providerCircuitOpenDuringTurn: false },
      });
    }

    // Must NEVER spam signalWakeup on 429 backoff
    assert.equal(wakeups, 0);
    assert.equal(state.actorFailures.get('w-opus-1'), 5);
    assert.equal(emitted.length, 5);

    // Backoff must escalate cleanly (within +/-20% jitter)
    assert.ok(Number(emitted[0]!.backoffMs) >= 4_000 && Number(emitted[0]!.backoffMs) <= 6_000);
    assert.ok(Number(emitted[1]!.backoffMs) >= 12_000 && Number(emitted[1]!.backoffMs) <= 18_000);
    assert.ok(Number(emitted[4]!.backoffMs) >= 144_000 && Number(emitted[4]!.backoffMs) <= 216_000);

    // Every single 429 MUST call kernel actor.quarantine with countTowardsGlobalCb=false
    const quarantineCalls = requests.filter((r) => r.op === 'actor.quarantine');
    assert.equal(quarantineCalls.length, 5);
    for (const q of quarantineCalls) {
      assert.equal(q.actorId, 'w-opus-1');
      assert.equal(q.fatal, false);
      assert.equal(q.countTowardsGlobalCb, false);
      assert.ok(Number(q.backoffMs) >= 4_000);
    }

    // At streak === 5, visibility status line + parent alert MUST be sent
    const alertPosts = requests.filter((r) => r.op === 'inbox.post');
    assert.equal(alertPosts.length, 1);
    assert.equal(state.actorErrorStatusVisible.has('w-opus-1'), true);
  });

  it('honors explicit fast co-duty failover retryAfterMs=1000 for up to 3 hops without incrementing actorFailures, then escalates to prevent spin loops', async () => {
    const requests: Array<Record<string, unknown>> = [];
    const client = {
      async request(req: Record<string, unknown>) {
        requests.push(req);
        return { ok: true };
      },
    } as unknown as BoundaryClient;
    const state: RunnerTurnState = {
      actorCooldownUntil: new Map(),
      actorFailures: new Map(),
      actorErrorStatusVisible: new Set(),
      actorFastFailoverHops: new Map(),
    };
    const emitted: Array<Record<string, unknown>> = [];

    for (let i = 1; i <= 4; i += 1) {
      await settleRunnerTurnSummary({
        summary: {
          status: 'failed',
          reason: 'delegate_rate_limited_429:agy',
          retryAfterMs: 1_000,
          actorId: 'w-coduty',
          sessionId: 'sess-1',
          turnId: `turn-${i}`,
          stepsCompleted: 1,
          drainedInboxSeqs: [],
          readTraceBodies: {},
          sealedCalls: 0,
          storeStats: { sqliteReads: 0, casReads: 0, casHits: 0, expiredPlaceholders: 0, ipcReads: 0 as const },
          ipcSent: {},
          committedSeq: i,
        },
        actorId: 'w-coduty',
        client,
        store: {} as unknown as ReadOnlyLocalStore,
        runnerId: 'runner-1',
        pollMs: 100,
        busySkipCooldownMs: 500,
        emit: (ev) => emitted.push(ev),
        signalWakeup: () => {},
        state,
        flags: { quarantinedDuringTurn: false, circuitBrokenDuringTurn: false, providerCircuitOpenDuringTurn: false },
      });
    }

    // Hops 1, 2, 3 (e.g. rt-a -> rt-b -> standby) honor explicit 1000ms failover (+/-20%) without incrementing actorFailures
    for (let h = 0; h < 3; h += 1) {
      assert.ok(Number(emitted[h]!.backoffMs) >= 800 && Number(emitted[h]!.backoffMs) <= 1_200, `hop ${h + 1} backoff must stay ~1s`);
      assert.equal(emitted[h]!.consecutiveFailures, 0, `hop ${h + 1} must not increment actorFailures`);
    }
    // Hop 4 (hops >= 3) falls back to computeRateLimitBackoffMs(1) = 5s (+/-20%) and increments actorFailures
    assert.ok(Number(emitted[3]!.backoffMs) >= 4_000 && Number(emitted[3]!.backoffMs) <= 6_000);
    assert.equal(state.actorFailures.get('w-coduty'), 1);

    // Completion resets fast-failover hops and actorFailures
    await settleRunnerTurnSummary({
      summary: {
        status: 'completed',
        actorId: 'w-coduty',
        sessionId: 'sess-1',
        turnId: 'turn-5',
        stepsCompleted: 1,
        drainedInboxSeqs: [1],
        readTraceBodies: {},
        sealedCalls: 0,
        storeStats: { sqliteReads: 0, casReads: 0, casHits: 0, expiredPlaceholders: 0, ipcReads: 0 as const },
        ipcSent: {},
        committedSeq: 5,
      },
      actorId: 'w-coduty',
      client,
      store: {} as unknown as ReadOnlyLocalStore,
      runnerId: 'runner-1',
      pollMs: 100,
      busySkipCooldownMs: 500,
      emit: (ev) => emitted.push(ev),
      signalWakeup: () => {},
      state,
      flags: { quarantinedDuringTurn: false, circuitBrokenDuringTurn: false, providerCircuitOpenDuringTurn: false },
    });
    assert.equal(state.actorFastFailoverHops!.has('w-coduty'), false);
    assert.equal(state.actorFailures.has('w-coduty'), false);
  });

  it('handles runtime_at_capacity (busy) and ENGINE_HALTED_FATAL without incrementing actorFailures or spamming alerts', async () => {
    const requests: Array<Record<string, unknown>> = [];
    const client = {
      async request(req: Record<string, unknown>) {
        requests.push(req);
        return { ok: true };
      },
    } as unknown as BoundaryClient;
    const state: RunnerTurnState = {
      actorCooldownUntil: new Map(),
      actorFailures: new Map(),
      actorErrorStatusVisible: new Set(),
      actorFastFailoverHops: new Map(),
    };
    const emitted: Array<Record<string, unknown>> = [];
    let wakeups = 0;

    // 1) busy / runtime_at_capacity -> skips cleanly, wakes dispatcher, zero failures, zero quarantine/alerts
    await settleRunnerTurnSummary({
      summary: {
        status: 'busy',
        reason: 'runtime_at_capacity',
        actorId: 'w-busy',
        sessionId: 's-1',
        turnId: 't-1',
        stepsCompleted: 0,
        drainedInboxSeqs: [],
        readTraceBodies: {},
        sealedCalls: 0,
        storeStats: { sqliteReads: 0, casReads: 0, casHits: 0, expiredPlaceholders: 0, ipcReads: 0 as const },
        ipcSent: {},
        committedSeq: 0,
      },
      actorId: 'w-busy',
      parentId: 'root',
      client,
      store: {} as unknown as ReadOnlyLocalStore,
      runnerId: 'runner-1',
      pollMs: 100,
      busySkipCooldownMs: 500,
      emit: (ev) => emitted.push(ev),
      signalWakeup: () => { wakeups += 1; },
      state,
      flags: { quarantinedDuringTurn: false, circuitBrokenDuringTurn: false, providerCircuitOpenDuringTurn: false },
    });
    assert.equal(wakeups, 1);
    assert.equal(state.actorFailures.has('w-busy'), false);
    assert.equal(requests.length, 0);

    // 2) ENGINE_HALTED_FATAL -> blocked cooldown, zero actorFailures, zero quarantine/alert spam
    await settleRunnerTurnSummary({
      summary: {
        status: 'blocked',
        reason: 'ENGINE_HALTED_FATAL:pool:agy:all_runtimes_halted_fatal',
        actorId: 'w-halted',
        sessionId: 's-2',
        turnId: 't-2',
        stepsCompleted: 0,
        drainedInboxSeqs: [],
        readTraceBodies: {},
        sealedCalls: 0,
        storeStats: { sqliteReads: 0, casReads: 0, casHits: 0, expiredPlaceholders: 0, ipcReads: 0 as const },
        ipcSent: {},
        committedSeq: 0,
      },
      actorId: 'w-halted',
      parentId: 'root',
      client,
      store: {} as unknown as ReadOnlyLocalStore,
      runnerId: 'runner-1',
      pollMs: 100,
      busySkipCooldownMs: 500,
      emit: (ev) => emitted.push(ev),
      signalWakeup: () => { wakeups += 1; },
      state,
      flags: { quarantinedDuringTurn: false, circuitBrokenDuringTurn: false, providerCircuitOpenDuringTurn: false },
    });
    assert.equal(state.actorFailures.has('w-halted'), false);
    assert.equal(requests.length, 0);
    assert.equal(emitted.at(-1)?.status, 'blocked');
  });

  it('A4: honors full 300s retryAfterMs across 429, actor_quarantined, and provider_circuit_open (never clamped to 1s/5s or jittered down)', async () => {
    const requests: Array<Record<string, unknown>> = [];
    const client = {
      async request(req: Record<string, unknown>) {
        requests.push(req);
        return { ok: true };
      },
    } as unknown as BoundaryClient;
    const state: RunnerTurnState = {
      actorCooldownUntil: new Map(),
      actorFailures: new Map(),
      actorErrorStatusVisible: new Set(),
      actorFastFailoverHops: new Map(),
    };
    const emitted: Array<Record<string, unknown>> = [];

    const baseSummary = {
      sessionId: 's-300',
      turnId: 't-300',
      stepsCompleted: 0,
      drainedInboxSeqs: [],
      readTraceBodies: {},
      sealedCalls: 0,
      storeStats: { sqliteReads: 0, casReads: 0, casHits: 0, expiredPlaceholders: 0, ipcReads: 0 as const },
      ipcSent: {},
      committedSeq: 0,
    };

    // 1. 429 with 300s retryAfterMs -> cooldown MUST be >= 300_000ms (never jittered down to 240s or clamped to 5s)
    const t0 = Date.now();
    await settleRunnerTurnSummary({
      summary: { ...baseSummary, actorId: 'w-rl-300', status: 'failed', reason: 'agy_cli_rate_limited_429', retryAfterMs: 300_000 },
      actorId: 'w-rl-300',
      client,
      store: {} as unknown as ReadOnlyLocalStore,
      runnerId: 'runner-1',
      pollMs: 50,
      busySkipCooldownMs: 1_000,
      emit: (ev) => emitted.push(ev),
      signalWakeup: () => {},
      state,
      flags: { quarantinedDuringTurn: false, circuitBrokenDuringTurn: false, providerCircuitOpenDuringTurn: false },
    });
    const rlWait = (state.actorCooldownUntil.get('w-rl-300') ?? 0) - t0;
    assert.ok(rlWait >= 299_000 && rlWait <= 320_000, `expected >= 300s cooldown for 429, got ${rlWait}ms`);
    assert.ok(Number(emitted.at(-1)?.backoffMs) >= 300_000, `emitted backoffMs must be >= 300s, got ${emitted.at(-1)?.backoffMs}`);

    // 2. 429 with 900s retryAfterMs -> capped cleanly at 600_000ms
    const tCap = Date.now();
    await settleRunnerTurnSummary({
      summary: { ...baseSummary, actorId: 'w-rl-900', status: 'failed', reason: 'agy_cli_rate_limited_429', retryAfterMs: 900_000 },
      actorId: 'w-rl-900',
      client,
      store: {} as unknown as ReadOnlyLocalStore,
      runnerId: 'runner-1',
      pollMs: 50,
      busySkipCooldownMs: 1_000,
      emit: (ev) => emitted.push(ev),
      signalWakeup: () => {},
      state,
      flags: { quarantinedDuringTurn: false, circuitBrokenDuringTurn: false, providerCircuitOpenDuringTurn: false },
    });
    const capWait = (state.actorCooldownUntil.get('w-rl-900') ?? 0) - tCap;
    assert.ok(capWait >= 599_000 && capWait <= 605_000, `expected 900s retryAfterMs capped at 600s, got ${capWait}ms`);

    // 3. actor_quarantined with 300s retryAfterMs -> MUST wait 300s, NOT 1s busySkipCooldownMs!
    const tQ = Date.now();
    await settleRunnerTurnSummary({
      summary: { ...baseSummary, actorId: 'w-q-300', status: 'idle', reason: 'actor_quarantined', retryAfterMs: 300_000 },
      actorId: 'w-q-300',
      client,
      store: {} as unknown as ReadOnlyLocalStore,
      runnerId: 'runner-1',
      pollMs: 50,
      busySkipCooldownMs: 1_000,
      emit: (ev) => emitted.push(ev),
      signalWakeup: () => {},
      state,
      flags: { quarantinedDuringTurn: false, circuitBrokenDuringTurn: false, providerCircuitOpenDuringTurn: false },
    });
    const qWait = (state.actorCooldownUntil.get('w-q-300') ?? 0) - tQ;
    assert.ok(qWait >= 299_000 && qWait <= 305_000, `expected 300s cooldown on actor_quarantined, got ${qWait}ms`);

    // 4. provider_circuit_open with 300s retryAfterMs -> MUST wait 300s, NOT 5s!
    const tCb = Date.now();
    await settleRunnerTurnSummary({
      summary: { ...baseSummary, actorId: 'w-cb-300', status: 'idle', reason: 'provider_circuit_open', retryAfterMs: 300_000 },
      actorId: 'w-cb-300',
      client,
      store: {} as unknown as ReadOnlyLocalStore,
      runnerId: 'runner-1',
      pollMs: 50,
      busySkipCooldownMs: 1_000,
      emit: (ev) => emitted.push(ev),
      signalWakeup: () => {},
      state,
      flags: { quarantinedDuringTurn: false, circuitBrokenDuringTurn: false, providerCircuitOpenDuringTurn: false },
    });
    const cbWait = (state.actorCooldownUntil.get('w-cb-300') ?? 0) - tCb;
    assert.ok(cbWait >= 299_000 && cbWait <= 305_000, `expected 300s cooldown on provider_circuit_open, got ${cbWait}ms`);
  });
});
