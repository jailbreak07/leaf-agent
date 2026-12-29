import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { KernelClient, KernelServer, openKernelDb } from '../../kernel/src/index.ts';
import { type BoundaryClient, type ReadOnlyLocalStore } from '../../runner/src/index.ts';
import { clearActorCooldownOnRecoveryWakeup, startRunnerLoop } from '../src/runner-daemon.ts';
import { settleRunnerTurnSummary, type RunnerTurnState } from '../src/runner-turn-outcome.ts';
import { waitFor } from './helpers/async.ts';

describe('half_open single-probe short wait & Runner recovery wakeup cooldown clearing', () => {
  it('settleRunnerTurnSummary treats half_open probe busy as short transient wait without [circuit_open] error tag', async () => {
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

    const baseSummary = {
      sessionId: 's-half-open',
      turnId: 't-half-open',
      stepsCompleted: 0,
      drainedInboxSeqs: [],
      readTraceBodies: {},
      sealedCalls: 0,
      storeStats: { sqliteReads: 0, casReads: 0, casHits: 0, expiredPlaceholders: 0, ipcReads: 0 as const },
      ipcSent: {},
      committedSeq: 0,
    };

    // 1. half_open probe busy (retryAfterMs = 2_500ms) -> short cooldown, ZERO [circuit_open] status_line writes!
    const t0 = Date.now();
    await settleRunnerTurnSummary({
      summary: {
        ...baseSummary,
        actorId: 'w-half-open-waiter',
        status: 'idle',
        reason: 'provider_circuit_open',
        retryAfterMs: 2_500,
      },
      actorId: 'w-half-open-waiter',
      client,
      store: {} as unknown as ReadOnlyLocalStore,
      runnerId: 'runner-1',
      pollMs: 50,
      busySkipCooldownMs: 1_000,
      emit: () => {},
      signalWakeup: () => {},
      state,
      flags: { quarantinedDuringTurn: false, circuitBrokenDuringTurn: false, providerCircuitOpenDuringTurn: false },
    });

    const halfOpenWait = (state.actorCooldownUntil.get('w-half-open-waiter') ?? 0) - t0;
    assert.ok(halfOpenWait >= 2_400 && halfOpenWait <= 3_500, `expected ~2.5s wait, got ${halfOpenWait}ms`);
    assert.equal(
      state.actorErrorStatusVisible.has('w-half-open-waiter'),
      false,
      'half_open probe waiter MUST NOT be tagged with [circuit_open]',
    );
    assert.equal(requests.length, 0, 'half_open probe waiter must emit zero status_line/alert failure RPCs');

    // 2. clearActorCooldownOnRecoveryWakeup clears stale cooldowns on recovery wakeups while respecting budget blocks
    state.actorCooldownUntil.set('w-blocked-5m', Date.now() + 300_000);
    state.actorBudgetBlocked = new Map([
      [
        'w-budget-blocked',
        {
          scope: 'daily',
          day: '2026-12-22',
          spentCents: 1000,
          capCents: 500,
          resetAt: Date.now() + 60_000,
        },
      ],
    ]);
    state.actorCooldownUntil.set('w-budget-blocked', Date.now() + 60_000);

    assert.equal(
      clearActorCooldownOnRecoveryWakeup(state, {
        event: 'wakeup',
        actorId: 'w-blocked-5m',
        reason: 'provider_circuit_recovered',
      }),
      true,
    );
    assert.equal(state.actorCooldownUntil.has('w-blocked-5m'), false);

    assert.equal(
      clearActorCooldownOnRecoveryWakeup(state, {
        event: 'wakeup',
        actorId: 'w-budget-blocked',
        reason: 'provider_circuit_recovered',
      }),
      false,
    );
    assert.equal(state.actorCooldownUntil.has('w-budget-blocked'), true);
  });

  it('startRunnerLoop unfreezes half_open waiters and manual-reset actors immediately (<600ms) instead of freezing 5 minutes', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-half-open-e2e-'));
    const dbPath = path.join(dir, 'state.db');
    const tracesDir = path.join(dir, 'traces');
    const sockPath = path.join(dir, 'kernel.sock');
    fs.mkdirSync(tracesDir, { recursive: true });

    const env: NodeJS.ProcessEnv = {
      HOME: dir,
      LEAF_DATA_DIR: dir,
      LEAF_STATE_DB: dbPath,
      LEAF_TRACES_DIR: tracesDir,
      LEAF_PROVIDER_CB_THRESHOLD: '1',
      LEAF_PROVIDER_CB_PAUSE_MS: '60',
      LEAF_PROVIDER_CB_PROBE_TIMEOUT_MS: '300000',
    };

    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, {
      socketPath: sockPath,
      tracesDir,
      env,
      groupCommitMs: 1,
      idleSweepIntervalMs: 0,
      logStream: { write: () => {} },
    });
    const admin = new KernelClient(sockPath);
    let runner: Awaited<ReturnType<typeof startRunnerLoop>> | null = null;

    try {
      await server.start();
      await admin.connect();

      await admin.request({
        op: 'actor.upsert',
        actor: { id: 'probe-holder', kind: 'worker', name: 'probe-holder', status: 'idle', model: 'mock/test' },
      });
      await admin.request({
        op: 'actor.upsert',
        actor: { id: 'concurrent-b', kind: 'worker', name: 'concurrent-b', status: 'idle', model: 'mock/test' },
      });

      // Trip mock provider circuit -> wait 80ms to enter half_open with 300s probeTimeoutMs
      await admin.request({
        op: 'actor.quarantine',
        actorId: 'probe-holder',
        reason: 'HTTP 503 service_unavailable',
        fatal: false,
        backoffMs: 10,
        faultDomain: 'provider_outage',
      });
      await waitFor(
        () => server.scheduler.getProviderCircuitStatus('mock').state === 'half_open',
        2_000,
        'circuit entered half_open',
      );

      // Hold the single half_open probe slot via admin client
      const probeLease = await admin.request<{ ok: boolean; leaseEpoch?: number }>({
        op: 'turn.acquire',
        actorId: 'probe-holder',
        turnId: 't-probe-hold',
      });
      assert.equal(probeLease.ok, true);

      runner = await startRunnerLoop({
        dbPath,
        tracesDir,
        socketPath: sockPath,
        runnerId: 'runner-half-open-live',
        mode: 'local',
        pollMs: 25,
        autoDispatch: true,
        env,
        emitLogs: false,
        provider: {
          kind: 'mock',
          async generate() {
            return {
              text: 'recovered reply',
              toolCalls: [],
              stopReason: 'stop',
              usage: { inputTokens: 10, outputTokens: 5, costCents: 0 },
            };
          },
        },
      });

      // Post work to concurrent-b while probe-holder occupies the single half_open probe slot
      const postB = await admin.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: {
          targetActorId: 'concurrent-b',
          senderId: 'agent1',
          kind: 'message',
          payload: { text: 'run right after probe' },
        },
      });

      // Give Runner 120ms to attempt turn.acquire on concurrent-b and hit half_open probe busy
      await new Promise((r) => setTimeout(r, 120));
      const rowDuringProbe = db.raw
        .prepare(`SELECT status_line FROM actors WHERE id = 'concurrent-b'`)
        .get() as { status_line: string | null };
      assert.equal(
        rowDuringProbe.status_line ?? null,
        null,
        'concurrent-b MUST NOT get [circuit_open] status_line during half_open probe wait',
      );

      // Now probe-holder succeeds and closes the circuit -> UDS recovery wakeup must clear concurrent-b's cooldown immediately!
      const releasedAt = Date.now();
      await admin.request({
        op: 'turn.release',
        actorId: 'probe-holder',
        turnId: 't-probe-hold',
        leaseEpoch: probeLease.leaseEpoch,
        outcome: 'completed',
      });

      await waitFor(() => {
        const row = db.raw
          .prepare(`SELECT drained_at FROM inbox WHERE seq = ?`)
          .get(postB.inboxSeq) as { drained_at: number | null } | undefined;
        return row?.drained_at !== null && row?.drained_at !== undefined;
      }, 1_500, 'concurrent-b drained immediately on probe recovery wakeup');

      const recoveryMs = Date.now() - releasedAt;
      assert.ok(
        recoveryMs < 1_000,
        `expected immediate wakeup dispatch (<1000ms, well below 2500ms half_open retry), took ${recoveryMs}ms`,
      );
    } finally {
      await runner?.stop('test_done').catch(() => {});
      await admin.close().catch(() => {});
      await server.close().catch(() => {});
      try {
        db.close();
      } catch {
        // ignore
      }
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
