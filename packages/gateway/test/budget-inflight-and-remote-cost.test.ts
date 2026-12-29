import assert from 'node:assert/strict';
import fs from 'node:fs';
import { describe, it } from 'node:test';
import { openKernelDb, type BoundaryRequest } from '../../kernel/src/index.ts';
import { LocalCasBlobStore } from '../../node/src/index.ts';
import { getWorkspaceBudgetInFlightCents } from '../../store/src/index.ts';
import { GatewayNodeTurnDispatcher } from '../../node/src/index.ts';
import { createMockBridge, makeNode } from './helpers/bridge.ts';
import { waitFor } from './helpers/async.ts';
import { makeTmpEnv } from './helpers/tmp.ts';

describe('In-flight workspace budget reservation & failed remote-cas cost accounting', () => {
  it('1. prevents concurrent same-tick dispatches from bypassing workspace API budget cap and releases reservation on settle', async () => {
    const { dir, dbPath } = makeTmpEnv('leaf-r65-inflight-budget-');
    const kdb = openKernelDb(dbPath);
    const now = Date.UTC(2026, 11, 20, 12, 0, 0);
    const logs: Array<Record<string, unknown>> = [];

    try {
      // Seed 10c committed spend with a 30c daily cap -> 20c remaining (default reserve = 25c -> clamps to 20c for 1st turn).
      kdb.raw
        .prepare(
          `INSERT INTO messages_meta (id, actor_id, role, kind, summary, cost_cents, created_at, meta)
           VALUES ('msg-seed', 'root', 'assistant', 'assistant', 'seed', 10, ?, '{}')`,
        )
        .run(now - 1_000);

      const node = makeNode('node-1', [
        { agentType: 'default', maxConcurrency: 4, availableConcurrency: 4, health: 'healthy' },
      ]);
      const mock = createMockBridge([node], { now: () => now });

      let turnSeq = 0;
      let runnable = [
        {
          actorId: 'worker-a',
          kind: 'worker' as const,
          model: 'openai/gpt-5',
          oldestInboxSeq: 1,
          oldestInboxCreatedAt: now - 500,
        },
        {
          actorId: 'worker-b',
          kind: 'worker' as const,
          model: 'openai/gpt-5',
          oldestInboxSeq: 2,
          oldestInboxCreatedAt: now - 400,
        },
      ];
      const dispatcher = new GatewayNodeTurnDispatcher({
        nodeBridge: mock.bridge,
        store: { db: kdb.raw },
        getNodeDispatchPolicy: () => ({ mode: 'active' }),
        getSettings: () => ({ dailyBudgetCents: 30 }),
        getSchedulerState: () => ({
          activeTurnActorIds: [],
          quarantinedActorIds: [],
          haltedEngines: [],
          openProviderCircuits: [],
        }),
        listRunnable: () => runnable,
        generateTurnId: (actorId) => `turn-${actorId}-${++turnSeq}`,
        now: () => now,
        env: { OPENAI_API_KEY: 'sk-test-billed' },
        log: (entry) => logs.push(entry),
      });
      try {
        // First tick: only worker-a can be dispatched; worker-b must be blocked by the in-flight reservation!
        const dispatched1 = await dispatcher.tickOnce();
        assert.equal(dispatched1, 1);
        assert.equal(mock.dispatches.length, 1);
        assert.equal(mock.dispatches[0]!.frame.actorId, 'worker-a');
        assert.equal(getWorkspaceBudgetInFlightCents(kdb.raw, now), 20);
        assert.ok(
          logs.some((e) => e.event === 'gateway.node_turn_dispatcher.budget_blocked' && e.actorId === 'worker-b'),
          'worker-b should be blocked by in-flight workspace budget reservation',
        );

        // Settle worker-a's turn (cancelled / no extra spend) -> reservation must be released.
        const cancelRes = dispatcher.cancelActorTurn('worker-a', 'test_done', { skipBackoff: true });
        assert.equal(cancelRes.cancelled, true);
        assert.equal(getWorkspaceBudgetInFlightCents(kdb.raw, now), 0);
        runnable = runnable.filter((r) => r.actorId !== 'worker-a');

        // Next tick: headroom is restored, so worker-b can now be dispatched.
        const dispatched2 = await dispatcher.tickOnce();
        assert.equal(dispatched2, 1);
        assert.equal(mock.dispatches.length, 2);
        assert.equal(mock.dispatches[1]!.frame.actorId, 'worker-b');
        assert.equal(getWorkspaceBudgetInFlightCents(kdb.raw, now), 20);
      } finally {
        await dispatcher.stop();
        // Stopping dispatcher releases all remaining tracked in-flight reservations.
        assert.equal(getWorkspaceBudgetInFlightCents(kdb.raw, now), 0);
      }
    } finally {
      kdb.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('2. parses and reports real usage & costCents on terminal failed remote-cas turn when output.usage is present', async () => {
    const { dir, dbPath, tracesDir } = makeTmpEnv('leaf-r65-remote-fail-cost-');
    const kdb = openKernelDb(dbPath);
    const cas = new LocalCasBlobStore({ rootDir: tracesDir });
    const now = Date.UTC(2026, 11, 20, 12, 0, 0);
    const committedBoundaries: BoundaryRequest[] = [];

    try {
      kdb.raw
        .prepare(
          `INSERT INTO actors (id, kind, name, parent_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
           VALUES ('root', 'root', 'Root', NULL, 'idle', 'codex/gpt-5', ?, -1, 0, ?)`,
        )
        .run(dir, now);
      kdb.raw
        .prepare(
          `INSERT INTO actors (id, kind, name, parent_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
           VALUES ('worker-fail', 'worker', 'Worker Fail', 'root', 'idle', 'codex/gpt-5', ?, -1, 0, ?)`,
        )
        .run(dir, now);
      kdb.raw
        .prepare(
          `INSERT INTO inbox (target_actor_id, sender_id, kind, payload, read_urgency, created_at, deliver_at)
           VALUES ('worker-fail', 'root', 'user', '{"text":"run task"}', 'now', ?, ?)`,
        )
        .run(now - 500, now - 500);
      const inboxRow = kdb.raw
        .prepare(`SELECT seq FROM inbox WHERE target_actor_id = 'worker-fail' LIMIT 1`)
        .get() as { seq: number };

      const node = makeNode(
        'mac-remote-1',
        [{ agentType: 'codex', maxConcurrency: 2, availableConcurrency: 2, health: 'healthy' }],
        { transportMode: 'remote-cas' },
      );
      const mock = createMockBridge([node], { now: () => now });

      const dispatcher = new GatewayNodeTurnDispatcher({
        nodeBridge: mock.bridge,
        store: { db: kdb.raw },
        workspaceStore: { cas },
        putInputManifest: (data) => cas.putSync(data).sha256,
        commitBoundary: async (boundary) => {
          committedBoundaries.push(boundary);
          return { ok: true };
        },
        getNodeDispatchPolicy: () => ({ mode: 'active' }),
        getSettings: () => ({ dailyBudgetCents: 100 }),
        getSchedulerState: () => ({
          activeTurnActorIds: [],
          quarantinedActorIds: [],
          haltedEngines: [],
          openProviderCircuits: [],
        }),
        listRunnable: () => [
          {
            actorId: 'worker-fail',
            kind: 'worker',
            model: 'codex/gpt-5',
            preferredNodeId: 'mac-remote-1',
            remotePrompt: 'run task',
            oldestInboxSeq: inboxRow.seq,
            inboxSeqs: [inboxRow.seq],
            oldestInboxCreatedAt: now - 500,
          },
        ],
        generateTurnId: () => 'turn-remote-fail-1',
        now: () => now,
        env: { OPENAI_API_KEY: 'sk-test-billed' },
        log: () => {},
      });
      dispatcher.start();

      try {
        await waitFor(() => mock.dispatches.length === 1, 3_000);

        // Remote node uploads output JSON containing partial diagnostics + real token/cost usage before failing.
        const outputBlob = cas.putSync(
          Buffer.from(
            JSON.stringify({
              schemaVersion: 1,
              turnId: 'turn-remote-fail-1',
              actorId: 'worker-fail',
              nodeId: 'mac-remote-1',
              runtimeId: 'codex',
              model: 'gpt-5',
              durationMs: 4_200,
              text: 'Partial output before failure',
              stderr: 'Error: command timed out after 4.2s',
              usage: {
                inputTokens: 12_000,
                contextTokens: 6_100,
                outputTokens: 1_500,
                cacheReadTokens: 3_000,
                costUsd: 0.18,
              },
            }),
            'utf8',
          ),
        );

        mock.leaseMachine.completeTurn(
          'turn-remote-fail-1',
          'mac-remote-1',
          1,
          'error',
          now + 4_200,
          {
            outputSha256: outputBlob.sha256,
            error: 'remote_cas_capability_denied:missing_tool',
          },
        );

        await waitFor(() => committedBoundaries.length === 1, 3_000);
        const boundary = committedBoundaries[0]!;
        assert.equal(boundary.actorId, 'worker-fail');
        assert.equal(boundary.actorStatus, 'held');
        assert.equal(boundary.actualCostCents, 18);

        const assistantMsg = boundary.messages?.find((m) => m.role === 'assistant');
        assert.ok(assistantMsg, 'assistant failure message must be present');
        assert.equal(assistantMsg.costCents, 18);
        assert.match(assistantMsg.summary ?? '', /远端任务失败/);
        const meta = assistantMsg.meta as Record<string, unknown>;
        assert.equal(meta.failed, true);
        assert.equal(meta.model, 'gpt-5');
        assert.equal(meta.durationMs, 4_200);
        assert.equal(meta.billingMode, 'billed');
        assert.equal(meta.contextTokens, 6_100);
        assert.deepEqual(meta.usage, {
          inputTokens: 12_000,
          contextTokens: 6_100,
          outputTokens: 1_500,
          cacheReadTokens: 3_000,
          costUsd: 0.18,
          costCents: 18,
        });
      } finally {
        await dispatcher.stop();
      }
    } finally {
      kdb.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('3. reconciles real usage & costCents on non-terminal timeout remote-cas turn via spendReconciliationOnly', async () => {
    const { dir, dbPath, tracesDir } = makeTmpEnv('leaf-r65-remote-timeout-cost-');
    const kdb = openKernelDb(dbPath);
    const cas = new LocalCasBlobStore({ rootDir: tracesDir });
    const now = Date.UTC(2026, 11, 20, 12, 0, 0);
    const committedBoundaries: BoundaryRequest[] = [];

    try {
      kdb.raw
        .prepare(
          `INSERT INTO actors (id, kind, name, parent_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
           VALUES ('worker-timeout', 'worker', 'Worker Timeout', NULL, 'idle', 'codex/gpt-5', ?, -1, 0, ?)`,
        )
        .run(dir, now);
      kdb.raw
        .prepare(
          `INSERT INTO inbox (target_actor_id, sender_id, kind, payload, read_urgency, created_at, deliver_at)
           VALUES ('worker-timeout', 'user', 'user', '{"text":"slow task"}', 'now', ?, ?)`,
        )
        .run(now - 500, now - 500);
      const inboxRow = kdb.raw
        .prepare(`SELECT seq FROM inbox WHERE target_actor_id = 'worker-timeout' LIMIT 1`)
        .get() as { seq: number };

      const node = makeNode(
        'mac-remote-2',
        [{ agentType: 'codex', maxConcurrency: 2, availableConcurrency: 2, health: 'healthy' }],
        { transportMode: 'remote-cas' },
      );
      const mock = createMockBridge([node], { now: () => now });

      const dispatcher = new GatewayNodeTurnDispatcher({
        nodeBridge: mock.bridge,
        store: { db: kdb.raw },
        workspaceStore: { cas },
        putInputManifest: (data) => cas.putSync(data).sha256,
        commitBoundary: async (boundary) => {
          committedBoundaries.push(boundary);
          return { ok: true };
        },
        getNodeDispatchPolicy: () => ({ mode: 'active' }),
        getSettings: () => ({ dailyBudgetCents: 100 }),
        getSchedulerState: () => ({
          activeTurnActorIds: [],
          quarantinedActorIds: [],
          haltedEngines: [],
          openProviderCircuits: [],
        }),
        listRunnable: () => [
          {
            actorId: 'worker-timeout',
            kind: 'worker',
            model: 'codex/gpt-5',
            preferredNodeId: 'mac-remote-2',
            remotePrompt: 'slow task',
            oldestInboxSeq: inboxRow.seq,
            inboxSeqs: [inboxRow.seq],
            oldestInboxCreatedAt: now - 500,
          },
        ],
        generateTurnId: () => 'turn-remote-timeout-1',
        now: () => now,
        env: { OPENAI_API_KEY: 'sk-test-billed' },
        log: () => {},
      });
      dispatcher.start();

      try {
        await waitFor(() => mock.dispatches.length === 1, 3_000);
        // R64 #1: subscription CLI (codex) strips ambient OPENAI_API_KEY, so no API in-flight reservation is taken.
        assert.equal(getWorkspaceBudgetInFlightCents(kdb.raw, now), 0);

        const outputBlob = cas.putSync(
          Buffer.from(
            JSON.stringify({
              schemaVersion: 1,
              turnId: 'turn-remote-timeout-1',
              actorId: 'worker-timeout',
              nodeId: 'mac-remote-2',
              runtimeId: 'codex',
              model: 'gpt-5',
              usage: {
                inputTokens: 8_000,
                outputTokens: 1_000,
                cacheReadTokens: 500,
                costUsd: 0.12,
              },
            }),
            'utf8',
          ),
        );

        // First timeout attempt is non-terminal (will retry), yet its real usage must still be reconciled!
        mock.leaseMachine.completeTurn(
          'turn-remote-timeout-1',
          'mac-remote-2',
          1,
          'error',
          now + 10_000,
          {
            outputSha256: outputBlob.sha256,
            error: 'turn_timeout',
          },
        );

        await waitFor(() => committedBoundaries.length === 1, 3_000);
        const boundary = committedBoundaries[0]!;
        assert.equal(boundary.actorId, 'worker-timeout');
        assert.equal(boundary.spendReconciliationOnly, true);
        assert.equal(boundary.spendItems?.length, 1);
        const item = boundary.spendItems![0]!;
        assert.equal(item.accountingId, 'remote-cas:turn-remote-timeout-1');
        assert.equal(item.costCents, 12);
        assert.equal(item.inputTokens, 8_000);
        assert.equal(item.outputTokens, 1_000);
        assert.equal(item.apiUsage?.costMicrocents, 12_000_000);
        assert.equal(item.apiUsage?.model, 'gpt-5');
        assert.equal(item.apiUsage?.cacheReadTokens, 500);

        // Reservation must be released once spend reconciliation settles.
        await waitFor(() => getWorkspaceBudgetInFlightCents(kdb.raw, now) === 0, 3_000);
      } finally {
        await dispatcher.stop();
      }
    } finally {
      kdb.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('4. gracefully falls back to costCents=0 on failed remote-cas turn when CAS output blob is missing', async () => {
    const { dir, dbPath, tracesDir } = makeTmpEnv('leaf-r65-remote-fail-missing-cas-');
    const kdb = openKernelDb(dbPath);
    const cas = new LocalCasBlobStore({ rootDir: tracesDir });
    const now = Date.UTC(2026, 11, 20, 12, 0, 0);
    const committedBoundaries: BoundaryRequest[] = [];

    try {
      kdb.raw
        .prepare(
          `INSERT INTO actors (id, kind, name, parent_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
           VALUES ('worker-missing', 'worker', 'Worker Missing', NULL, 'idle', 'codex/gpt-5', ?, -1, 0, ?)`,
        )
        .run(dir, now);
      kdb.raw
        .prepare(
          `INSERT INTO inbox (target_actor_id, sender_id, kind, payload, read_urgency, created_at, deliver_at)
           VALUES ('worker-missing', 'user', 'user', '{"text":"run task"}', 'now', ?, ?)`,
        )
        .run(now - 500, now - 500);
      const inboxRow = kdb.raw
        .prepare(`SELECT seq FROM inbox WHERE target_actor_id = 'worker-missing' LIMIT 1`)
        .get() as { seq: number };

      const node = makeNode(
        'mac-remote-3',
        [{ agentType: 'codex', maxConcurrency: 2, availableConcurrency: 2, health: 'healthy' }],
        { transportMode: 'remote-cas' },
      );
      const mock = createMockBridge([node], { now: () => now });

      const dispatcher = new GatewayNodeTurnDispatcher({
        nodeBridge: mock.bridge,
        store: { db: kdb.raw },
        workspaceStore: { cas },
        putInputManifest: (data) => cas.putSync(data).sha256,
        commitBoundary: async (boundary) => {
          committedBoundaries.push(boundary);
          return { ok: true };
        },
        getNodeDispatchPolicy: () => ({ mode: 'active' }),
        getSchedulerState: () => ({
          activeTurnActorIds: [],
          quarantinedActorIds: [],
          haltedEngines: [],
          openProviderCircuits: [],
        }),
        listRunnable: () => [
          {
            actorId: 'worker-missing',
            kind: 'worker',
            model: 'codex/gpt-5',
            preferredNodeId: 'mac-remote-3',
            remotePrompt: 'run task',
            oldestInboxSeq: inboxRow.seq,
            inboxSeqs: [inboxRow.seq],
            oldestInboxCreatedAt: now - 500,
          },
        ],
        generateTurnId: () => 'turn-remote-missing-1',
        now: () => now,
        log: () => {},
      });
      dispatcher.start();

      try {
        await waitFor(() => mock.dispatches.length === 1, 3_000);
        mock.leaseMachine.completeTurn(
          'turn-remote-missing-1',
          'mac-remote-3',
          1,
          'error',
          now + 1_000,
          {
            outputSha256: 'a'.repeat(64),
            error: 'remote_cas_capability_denied:missing_tool',
          },
        );

        await waitFor(() => committedBoundaries.length === 1, 3_000);
        const boundary = committedBoundaries[0]!;
        assert.equal(boundary.actualCostCents, 0);
        assert.equal(boundary.actorStatus, 'held');
      } finally {
        await dispatcher.stop();
      }
    } finally {
      kdb.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('short-circuits 64-worker budget-exhausted tickOnce to <= 1 api_spend query (<10ms), invalidates on new spend, and resumes immediately when budget is raised', async (t) => {
    const { dir, dbPath } = makeTmpEnv('leaf-i5022-budget-exhausted-');
    const kdb = openKernelDb(dbPath);
    const now = Date.UTC(2026, 11, 20, 12, 0, 0);
    const monthStart = Date.UTC(2026, 11, 1, -8);

    try {
      // Seed 50,000 api_spend rows in the current month totaling 5,000 cents ($50).
      const insertSpend = kdb.raw.prepare(
        `INSERT INTO api_spend (accounting_id, actor_id, cost_microcents, cost_cents, remainder, created_at, meta)
         VALUES (?, ?, 100000, 0, 0, ?, '{"model":"gpt-5","billingMode":"billed"}')`,
      );
      const insertInbox = kdb.raw.prepare(
        `INSERT INTO inbox (seq, target_actor_id, sender_id, kind, payload, read_urgency, created_at, deliver_at)
         VALUES (?, ?, 'root', 'message', '{"text":"task"}', 'now', ?, ?)`,
      );
      kdb.inTransaction(() => {
        for (let i = 0; i < 50_000; i += 1) {
          insertSpend.run(`spend-${i}`, `worker-${i % 64}`, monthStart + Math.floor(((now - monthStart) * i) / 50_000));
        }
        for (let i = 0; i < 64; i += 1) {
          insertInbox.run(i + 1, `worker-${i}`, now - 1_000, now - 1_000);
        }
        insertInbox.run(999, 'worker-sub-cli', now - 500, now - 500);
      });
      kdb.raw.exec('ANALYZE');

      // Instrument DB prepare to count actual api_spend aggregation executions.
      let apiSpendQueryCount = 0;
      const origPrepare = kdb.raw.prepare.bind(kdb.raw);
      kdb.raw.prepare = ((sql: string) => {
        const stmt = origPrepare(sql);
        if (sql.includes('FROM api_spend')) {
          const origGet = stmt.get.bind(stmt);
          stmt.get = ((...args: unknown[]) => {
            apiSpendQueryCount += 1;
            return origGet(...(args as Parameters<typeof origGet>));
          }) as typeof stmt.get;
        }
        return stmt;
      }) as typeof kdb.raw.prepare;

      const node = makeNode(
        'remote-node-1',
        [
          { agentType: 'default', maxConcurrency: 64, availableConcurrency: 64, health: 'healthy' },
          { agentType: 'codex', maxConcurrency: 4, availableConcurrency: 4, health: 'healthy' },
        ],
        { transportMode: 'remote-cas' },
      );
      const mock = createMockBridge([node], { now: () => now });

      let currentNow = now;
      let currentSettings: Record<string, unknown> = { monthlyBudgetCents: 4_000 };
      let turnSeq = 0;
      const manifestSha = 'e'.repeat(64);
      const workers64 = Array.from({ length: 64 }, (_, i) => ({
        actorId: `worker-${i}`,
        kind: 'worker' as const,
        model: 'gpt-5',
        preferredNodeId: 'remote-node-1',
        inputManifestSha256: manifestSha,
        remotePrompt: `task ${i}`,
        oldestInboxSeq: i + 1,
        inboxSeqs: [i + 1],
        oldestInboxCreatedAt: now - 1_000,
      }));
      let runnable: typeof workers64 = workers64;

      const dispatcher = new GatewayNodeTurnDispatcher({
        nodeBridge: mock.bridge,
        store: { db: kdb.raw },
        getNodeDispatchPolicy: () => ({ mode: 'active' }),
        getSettings: () => currentSettings,
        getSchedulerState: () => ({
          activeTurnActorIds: [],
          quarantinedActorIds: [],
          haltedEngines: [],
          openProviderCircuits: [],
        }),
        listRunnable: () => runnable,
        generateTurnId: (actorId) => `turn-${actorId}-${++turnSeq}`,
        now: () => currentNow,
        env: { OPENAI_API_KEY: 'sk-test-billed' },
        log: () => {},
      });

      try {
        // Tick 1: 64 waiting billed workers + exhausted monthly budget -> <= 1 api_spend query & fast!
        const t0 = performance.now();
        const dispatched1 = await dispatcher.tickOnce();
        const elapsedMs1 = performance.now() - t0;
        assert.equal(dispatched1, 0);
        assert.equal(mock.dispatches.length, 0);
        assert.equal(apiSpendQueryCount, 1, `Expected <= 1 api_spend query across 64 candidates, got ${apiSpendQueryCount}`);
        assert.ok(elapsedMs1 < 50, `Expected single-digit ms tickOnce (ceiling 50ms for CI), got ${elapsedMs1.toFixed(2)}ms`);

        // Tick 2 (250ms later, unchanged DB & budget): hits exhausted cache with 0 api_spend queries!
        currentNow += 250;
        const t1 = performance.now();
        const dispatched2 = await dispatcher.tickOnce();
        const elapsedMs2 = performance.now() - t1;
        assert.equal(dispatched2, 0);
        assert.equal(apiSpendQueryCount, 1, `Expected 0 extra api_spend queries while cached, got ${apiSpendQueryCount}`);
        t.diagnostic(`tickOnce(50k api_spend, 64 workers): cold=${elapsedMs1.toFixed(2)}ms cached=${elapsedMs2.toFixed(2)}ms`);
        assert.ok(elapsedMs2 < 30, `Cached tickOnce should be near-instant, got ${elapsedMs2.toFixed(2)}ms`);

        // New spend committed to DB -> immediately invalidates budget-exhausted cache (re-queries once).
        currentNow += 250;
        insertSpend.run('spend-new-1', 'worker-0', currentNow);
        const dispatched3 = await dispatcher.tickOnce();
        assert.equal(dispatched3, 0);
        assert.equal(apiSpendQueryCount, 2, `Expected immediate invalidation on new spend write (1 fresh query), got ${apiSpendQueryCount}`);

        // Subscription CLI candidate is never starved while API budget is exhausted.
        runnable = [
          ...workers64,
          {
            actorId: 'worker-sub-cli',
            kind: 'worker' as const,
            model: 'codex/gpt-5',
            preferredNodeId: 'remote-node-1',
            inputManifestSha256: manifestSha,
            remotePrompt: 'subscription cli task',
            oldestInboxSeq: 999,
            inboxSeqs: [999],
            oldestInboxCreatedAt: now - 500,
          },
        ];
        currentNow += 250;
        const dispatchedFree = await dispatcher.tickOnce();
        assert.equal(dispatchedFree, 1);
        assert.equal(mock.dispatches.length, 1);
        assert.equal(mock.dispatches[0]!.frame.actorId, 'worker-sub-cli');
        assert.equal(apiSpendQueryCount, 2, 'Subscription dispatch with unchanged DB must not re-scan api_spend');

        // Raise monthly budget above total spend -> immediately invalidates and resumes normal dispatch!
        runnable = workers64.slice(0, 2);
        currentSettings = { monthlyBudgetCents: 10_000 };
        currentNow += 250;
        const dispatchedAfterRaise = await dispatcher.tickOnce();
        assert.equal(dispatchedAfterRaise, 2);
        assert.equal(mock.dispatches.length, 3);
        assert.deepEqual(
          mock.dispatches.slice(1).map((d) => d.frame.actorId).sort(),
          ['worker-0', 'worker-1'],
        );
      } finally {
        await dispatcher.stop();
      }
    } finally {
      kdb.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('DB-backed polling timer backs off during budget-exhausted idle and wakes immediately when budget is raised', async () => {
    const { dir, dbPath } = makeTmpEnv('leaf-i5022-timer-backoff-');
    const kdb = openKernelDb(dbPath);
    const baseNow = Date.UTC(2026, 11, 20, 12, 0, 0);

    try {
      kdb.inTransaction(() => {
        kdb.raw
          .prepare(
            `INSERT INTO api_spend (accounting_id, actor_id, cost_microcents, cost_cents, remainder, created_at, meta)
             VALUES ('spend-cap', 'worker-0', 500000000, 500, 0, ?, '{"model":"gpt-5","billingMode":"billed"}')`,
          )
          .run(baseNow - 1_000);
        for (let i = 0; i < 4; i += 1) {
          kdb.raw
            .prepare(
              `INSERT INTO actors (id, kind, name, parent_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
               VALUES (?, 'worker', ?, NULL, 'idle', 'gpt-5', ?, -1, 0, ?)`,
            )
            .run(`worker-${i}`, `Worker ${i}`, dir, baseNow - 1_000);
          kdb.raw
            .prepare(
              `INSERT INTO inbox (target_actor_id, sender_id, kind, payload, read_urgency, created_at, deliver_at)
               VALUES (?, 'root', 'message', ?, 'now', ?, ?)`,
            )
            .run(
              `worker-${i}`,
              JSON.stringify({
                text: 'go',
                preferredNodeId: 'remote-backoff-node',
                inputManifestSha256: 'e'.repeat(64),
              }),
              baseNow - 500,
              baseNow - 500,
            );
        }
      });

      const node = makeNode(
        'remote-backoff-node',
        [{ agentType: 'default', maxConcurrency: 4, availableConcurrency: 4, health: 'healthy' }],
        { transportMode: 'remote-cas' },
      );
      const mock = createMockBridge([node], { now: () => baseNow });

      let schedulerStateCalls = 0;
      let currentSettings: Record<string, unknown> = { monthlyBudgetCents: 100 };
      let currentNow = baseNow;

      const dispatcher = new GatewayNodeTurnDispatcher({
        nodeBridge: mock.bridge,
        store: { db: kdb.raw },
        tickMs: 25,
        getNodeDispatchPolicy: () => ({ mode: 'active' }),
        getSettings: () => currentSettings,
        getSchedulerState: () => {
          schedulerStateCalls += 1;
          return {
            activeTurnActorIds: [],
            quarantinedActorIds: [],
            haltedEngines: [],
            openProviderCircuits: [],
          };
        },
        now: () => currentNow,
        env: { OPENAI_API_KEY: 'sk-test-billed' },
        log: () => {},
      });

      dispatcher.start();
      try {
        await waitFor(() => schedulerStateCalls >= 1, 2_000);
        const callsAfterInitial = schedulerStateCalls;
        // Let multiple 25ms timer intervals elapse with frozen budget-exhausted state:
        // backoff must prevent redundant schedulerState RPCs / runnable scans.
        await new Promise((r) => setTimeout(r, 150));
        assert.equal(
          schedulerStateCalls,
          callsAfterInitial,
          `Expected timer backoff to skip redundant ticks during budget exhaustion, got ${schedulerStateCalls - callsAfterInitial} extra passes`,
        );
        assert.equal(mock.dispatches.length, 0);

        // Raising budget immediately invalidates backoff and dispatches waiting workers on next tick.
        currentSettings = { monthlyBudgetCents: 1_000 };
        dispatcher.onSettingsUpdated();
        await waitFor(() => mock.dispatches.length === 4, 2_000);
        assert.equal(mock.dispatches.length, 4);
      } finally {
        await dispatcher.stop();
      }
    } finally {
      kdb.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
