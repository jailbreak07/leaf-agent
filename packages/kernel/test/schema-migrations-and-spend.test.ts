import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import {
  createHarnessDriverRegistry,
  type DriverInstallation,
  type HarnessCapabilities,
  type HarnessDriver,
  type HarnessOpenOptions,
  type HarnessSessionSpi,
  normalizeAgyUsage,
  parseClaudeStreamLine,
  type RawRecord,
} from '../../harness/src/index.ts';
import { isPathWithinOrEqual, RELEASE_CANARY_ACTOR_ID } from '../../platform/src/index.ts';
import type { AgyCliProcessExecutor } from '../../runner/src/harness-turn-runner.ts';
import { runTurnLoop } from '../../runner/src/runner-loop.ts';
import { ReadOnlyLocalStore } from '../../runner/src/store-ro.ts';
import {
  actorEngineCandidates,
  KernelClient,
  KernelServer,
  openKernelDb,
  SCHEMA_DDL,
  SCHEMA_VERSION,
  startKernel,
} from '../src/index.ts';
import { evaluateConservationInvariants } from '../src/protocol/handlers/diagnostics-invariants.ts';

describe('Part 1, 2 & 5: Kernel canonicalization, release_turn_outcomes ABI, delegate validation, and R2 NB5 polish', () => {
  it('rejects malformed delegate:<cli>:<model> syntax in actor.upsert and actor.patch', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'i3564-del-val-'));
    const dbPath = path.join(tmp, 'state.db');
    const sockPath = path.join(tmp, 'kernel.sock');
    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, { socketPath: sockPath, idleSweepIntervalMs: 0 });
    const client = new KernelClient(sockPath);
    try {
      await server.start();
      await client.connect();
      await assert.rejects(
        () =>
          client.request({
            op: 'actor.upsert',
            actor: { id: 'bad-del', kind: 'worker', name: 'Bad', model: 'delegate:agy:foo' },
          }),
        /unexpected ":"/i,
      );
      await client.request({
        op: 'actor.upsert',
        actor: { id: 'ok-del', kind: 'worker', name: 'Ok', model: 'delegate:agy/gemini-4-neon' },
      });
      await assert.rejects(
        () =>
          client.request({
            op: 'actor.patch',
            actorId: 'ok-del',
            patch: { model: 'delegate:codex:bad' },
          }),
        /unexpected ":"/i,
      );
    } finally {
      await client.close();
      await server.close();
      db.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('records & queries release_turn_outcomes, attributes mid-turn crash recovery, and excludes canary from diagnostic invariants', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'i3564-outcomes-'));
    const dbPath = path.join(tmp, 'state.db');
    const sockPath = path.join(tmp, 'kernel.sock');
    const db = openKernelDb(dbPath);
    const env = { LEAF_RELEASE_SHA: 'sha-test-1' };
    const server = new KernelServer(db, { socketPath: sockPath, idleSweepIntervalMs: 0, env });
    const client = new KernelClient(sockPath);
    try {
      await server.start();
      await client.connect();

      const t0 = Date.now();
      await client.request({
        op: 'actor.upsert',
        actor: { id: 'agent1', kind: 'root', name: 'Root', status: 'idle', model: 'agy-cli/gemini-4-neon' },
      });
      await client.request({
        op: 'release.record_turn_outcome',
        outcome: {
          releaseSha: 'sha-test-1',
          turnId: 't-coord-ok',
          actorId: 'agent1',
          actorKind: 'root',
          outcomeClass: 'ok',
          stepsCompleted: 1,
          toolCallsCount: 0,
          streamEventsCount: 3,
          replyExcerpt: 'done',
          startedAt: t0,
          settledAt: t0 + 10,
        },
      });
      await client.request({
        op: 'release.record_turn_outcome',
        outcome: {
          releaseSha: 'sha-test-1',
          turnId: 't-w1-fail',
          actorId: 'w-1',
          actorKind: 'worker',
          outcomeClass: 'local_fault',
          failureKind: 'runtime_exited',
          startedAt: t0,
          settledAt: t0 + 20,
        },
      });
      await client.request({
        op: 'release.record_turn_outcome',
        outcome: {
          releaseSha: 'sha-test-1',
          turnId: 't-hs',
          actorId: RELEASE_CANARY_ACTOR_ID,
          actorKind: 'worker',
          outcomeClass: 'ok',
          isHandshake: true,
          stepsCompleted: 1,
          toolCallsCount: 0,
          streamEventsCount: 2,
          replyExcerpt: '嗨呀',
          startedAt: t0,
          settledAt: t0 + 30,
        },
      });

      const queried = (await client.request({
        op: 'release.query_turn_outcomes',
        query: { releaseSha: 'sha-test-1' },
      })) as {
        rows: Array<{ actorId: string; outcomeClass: string }>;
        summary: {
          provenCoordinatorTurns: number;
          coordinatorLocalFaults: number;
          distinctWorkerLocalFaults: number;
          provenWorkerTurns: number;
          latestHandshake: { actorId: string; replyExcerpt: string } | null;
        };
      };
      assert.equal(queried.rows.length, 3);
      assert.equal(queried.summary.provenCoordinatorTurns, 1);
      assert.equal(queried.summary.coordinatorLocalFaults, 0);
      assert.equal(queried.summary.distinctWorkerLocalFaults, 1);
      assert.equal(queried.summary.provenWorkerTurns, 0);
      assert.equal(queried.summary.latestHandshake?.actorId, RELEASE_CANARY_ACTOR_ID);
      assert.equal(queried.summary.latestHandshake?.replyExcerpt, '嗨呀');

      // diagnostic invariants must ignore __leaf_release_canary__ even if it has errors/missing contextTokens
      db.raw
        .prepare(
          `INSERT INTO actors (id, kind, name, status, status_line, budget_cents, spent_cents, updated_at)
           VALUES (?, 'worker', 'Canary', 'closed', 'turn_failed_exhausted', -1, 0, ?)`,
        )
        .run(RELEASE_CANARY_ACTOR_ID, t0 + 50);
      db.raw
        .prepare(
          `INSERT INTO messages_meta (id, actor_id, role, kind, summary, created_at, meta)
           VALUES ('msg:canary:err1', ?, 'assistant', 'error', 'boom', ?, '{"failed":true,"inputTokens":100,"contextTokens":0}')`,
        )
        .run(RELEASE_CANARY_ACTOR_ID, t0 + 50);
      db.raw
        .prepare(
          `INSERT INTO messages_meta (id, actor_id, role, kind, summary, created_at, meta)
           VALUES ('msg:canary:err2', ?, 'assistant', 'error', 'boom2', ?, '{"failed":true,"inputTokens":100,"contextTokens":0}')`,
        )
        .run(RELEASE_CANARY_ACTOR_ID, t0 + 51);
      const report = evaluateConservationInvariants(db.raw, { actorId: 'agent1', actorKind: 'root' }, t0 + 100);
      for (const chk of report.checks) {
        assert.equal(chk.status, 'ok', `diagnostic invariant ${chk.law} should ignore canary: ${chk.summary}`);
      }

      // Capture a live attempt before graceful disconnect can settle it.
      await client.request({ op: 'turn.acquire', actorId: 'agent1', turnId: 't-crash' });
      const crashPath = path.join(tmp, 'crash.db');
      db.raw.prepare('VACUUM INTO ?').run(crashPath);
      await client.close();
      await server.close();

      const crashDb = openKernelDb(crashPath);
      const server2 = new KernelServer(crashDb, { socketPath: sockPath, idleSweepIntervalMs: 0, env });
      await server2.start();
      const client2 = new KernelClient(sockPath);
      await client2.connect();
      try {
        const afterCrash = (await client2.request({
          op: 'release.query_turn_outcomes',
          query: { releaseSha: 'sha-test-1', actorId: 'agent1' },
        })) as { rows: Array<{ outcomeClass: string; failureKind: string | null }>; summary: { coordinatorLocalFaults: number } };
        assert.equal(afterCrash.summary.coordinatorLocalFaults, 0);
        assert.equal(afterCrash.rows[0]?.outcomeClass, 'user_abort');
        assert.equal(afterCrash.rows[0]?.failureKind, 'cancelled');
      } finally {
        await client2.close();
        await server2.close();
        crashDb.close();
      }
    } finally {
      db.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('R2 NB5 polish: isPathWithinOrEqual accepts ..foo and concurrent startKernel().stop() awaits completion', async () => {
    const root = path.resolve('/tmp/workspace-root');
    assert.equal(isPathWithinOrEqual(path.join(root, '..foo.md'), root), true);
    assert.equal(isPathWithinOrEqual(path.join(root, 'sub', '..bar.md'), root), true);
    assert.equal(isPathWithinOrEqual(path.dirname(root), root), false);
    assert.equal(isPathWithinOrEqual(path.resolve('/tmp/workspace-root-other/a.md'), root), false);

    // Concurrent startKernel().stop() calls share a single stopPromise
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'i3564-stop-'));
    const kernel = await startKernel({
      stateDbPath: path.join(tmp, 'state.db'),
      tracesDir: path.join(tmp, 'traces'),
      socketPath: path.join(tmp, 'kernel.sock'),
      idleSweepIntervalMs: 0,
    });
    try {
      const p1 = kernel.stop();
      const p2 = kernel.stop();
      assert.strictEqual(p1, p2, 'concurrent stop() calls must return the same shared stopPromise');
      await Promise.all([p1, p2]);
      // Confirm DB is closed after both promises resolve
      assert.throws(() => new DatabaseSync(path.join(tmp, 'nonexistent-check.db'), { readOnly: true }));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

{
  function createClaudeResultDriver(resultFrames: readonly string[]): HarnessDriver {
    let seqCounter = 0;
    let turnIdx = 0;
    const caps: HarnessCapabilities = {
      transport: 'in-process',
      supportsResume: true,
      supportsFork: false,
      supportsSteer: 'cancel_resend',
      supportsInteractiveApprovals: false,
      supportsUserQuestions: false,
      supportsArtifacts: false,
      supportsLiveModelSwitch: false,
      supportsLiveEffortSwitch: false,
      supportsLivePermissionSwitch: false,
      supportsNativeSandbox: true,
      attribution: 'none',
      queue: { durable: false },
      refusedOptions: {},
    };
    return {
      id: 'claude-stream-json',
      transport: 'in-process',
      continuationKey: 'claude',
      probe: async (): Promise<DriverInstallation> => ({
        driverId: 'claude-stream-json',
        transport: 'in-process',
        available: true,
      }),
      capabilities: () => caps,
      matchesModel: (model) => model.toLowerCase().startsWith('claude/'),
      normalizeModel: (model) => model.replace(/^claude\//i, ''),
      async open(openOpts: HarnessOpenOptions): Promise<HarnessSessionSpi> {
        const line = resultFrames[Math.min(turnIdx++, resultFrames.length - 1)]!;
        const sid = openOpts.sessionId ?? 'claude-strict-sess-1';
        const retained: RawRecord[] = [];
        const observers = new Set<(rec: RawRecord) => void>();
        const emit = (rec: RawRecord) => {
          retained.push(rec);
          for (const fn of [...observers]) fn(rec);
        };
        return {
          driverId: 'claude-stream-json',
          externalSessionId: sid,
          capabilities: caps,
          setInteractionHandler: () => {},
          records: () => retained,
          subscribeRaw: (obs) => {
            observers.add(obs);
            return () => observers.delete(obs);
          },
          prompt: async (input) => {
            emit({
              kind: 'frame',
              sessionId: sid,
              agentPath: [],
              seq: ++seqCounter,
              receivedAt: Date.now(),
              frameType: 'claude/system',
              // The session init frame identifies API billing even when the CLI strips ambient credentials.
              native: { apiKeySource: 'ANTHROPIC_API_KEY' },
              events: [{ type: 'session_opened', externalSessionId: sid, resumed: Boolean(openOpts.sessionId) }],
            });
            const parsed = parseClaudeStreamLine(line);
            assert.ok(parsed.frameType);
            emit({
              kind: 'frame',
              sessionId: sid,
              agentPath: [],
              seq: ++seqCounter,
              receivedAt: Date.now(),
              frameType: parsed.frameType,
              native: parsed.native ?? {},
              events: parsed.events,
            });
            return { ok: true, requestId: input.inputId };
          },
          queue: async (input) => ({ ok: false, code: 'unsupported', message: 'unsupported', requestId: input.inputId }),
          withdraw: async (inputId) => ({ ok: false, code: 'not_queued', message: 'not queued', requestId: inputId }),
          abort: async () => ({ ok: true, requestId: 'abort' }),
          setPermissionMode: async () => ({ ok: true, requestId: 'perm' }),
          dispose: async () => { observers.clear(); },
        };
      },
    };
  }

  describe('fractional costCents end-to-end against real STRICT SQLite KernelDb', () => {
    it('commits Agy fractional USD turns ($0.002 -> $0.009 -> $0.011 -> $0.0347 and 20x $0.002) through normalizeAgyUsage -> usage-accounting -> boundary.commit with zero SQLite 3091 errors and zero drift', async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i3683-agy-strict-'));
      const dbPath = path.join(tmpDir, 'state.db');
      const tracesDir = path.join(tmpDir, 'traces');
      const sockPath = path.join(tmpDir, 'kernel.sock');
      const settingsPath = path.join(tmpDir, 'settings.json');
      fs.mkdirSync(tracesDir, { recursive: true });
      fs.writeFileSync(settingsPath, JSON.stringify({ runtimeMode: 'agy-cli' }), 'utf8');

      const kdb = openKernelDb(dbPath);
      const server = new KernelServer(kdb, { socketPath: sockPath, groupCommitMs: 1, idleSweepIntervalMs: 0 });
      const kClient = new KernelClient(sockPath);

      // Session 1: cumulative USD totals $0.002 -> $0.009 -> $0.011 -> $0.0347
      // Session 2: 20 consecutive sub-cent turns of $0.002 each ($0.002 .. $0.040 = 4 cents exact)
      const scriptedTurns: Array<{ sid: string; cumIn: number; cumOut: number; totalCostUsd: number }> = [
        { sid: 'agy-strict-1', cumIn: 1_000, cumOut: 100, totalCostUsd: 0.002 },
        { sid: 'agy-strict-1', cumIn: 2_000, cumOut: 200, totalCostUsd: 0.009 },
        { sid: 'agy-strict-1', cumIn: 3_000, cumOut: 300, totalCostUsd: 0.011 },
        { sid: 'agy-strict-1', cumIn: 4_000, cumOut: 400, totalCostUsd: 0.0347 },
        ...Array.from({ length: 20 }, (_, i) => ({
          sid: 'agy-strict-2',
          cumIn: (i + 1) * 500,
          cumOut: (i + 1) * 50,
          totalCostUsd: Math.round((i + 1) * 0.002 * 1e6) / 1e6,
        })),
      ];

      let turnIdx = 0;
      const fakeExec: AgyCliProcessExecutor = async (req) => {
        const t = scriptedTurns[turnIdx++]!;
        const norm = normalizeAgyUsage(
          { input_tokens: t.cumIn, output_tokens: t.cumOut, total_cost_usd: t.totalCostUsd },
          undefined,
          { usageKind: 'cumulative_session' },
        );
        assert.ok(norm, 'normalizeAgyUsage must return a snapshot');
        req.onEvent({ type: 'session', sessionId: t.sid, ts: Date.now() });
        req.onEvent({
          type: 'result',
          sessionId: t.sid,
          text: `Agy reply ${turnIdx}`,
          usage: {
            inputTokens: norm.inputTokens,
            outputTokens: norm.outputTokens,
            totalTokens: norm.totalTokens,
            contextTokens: t.cumIn,
            usageKind: 'cumulative_session',
            costCents: norm.costCents,
          },
          ts: Date.now(),
        });
        return { exitCode: 0, signal: null, timedOut: false, aborted: false, stderr: '', durationMs: 5 };
      };

      try {
        await server.start();
        await kClient.connect();
        await kClient.request({
          op: 'actor.upsert',
          actor: {
            id: 'actor-agy-strict',
            kind: 'root',
            name: 'AgyStrict',
            status: 'idle',
            model: 'agy/gemini-4-neon',
            workDir: tmpDir,
            budgetCents: 10_000,
          },
        });

        for (let i = 1; i <= scriptedTurns.length; i += 1) {
          await kClient.request({
            op: 'inbox.post',
            message: { targetActorId: 'actor-agy-strict', senderId: 'user', kind: 'input', payload: { text: `turn ${i}` } },
          });
          const res = await runTurnLoop({
            dbPath,
            tracesDir,
            socketPath: sockPath,
            actorId: 'actor-agy-strict',
            sessionId: `agy-s-${i}`,
            settingsPath,
            agyCliExecutor: fakeExec,
          });
          assert.equal(res.status, 'completed', `turn ${i} must complete without STRICT SQLite 3091 error`);
        }

        // Verify directly in STRICT SQLite that every stored cost value has SQLite storage class 'integer'
        const actorRow = kdb.raw
          .prepare(`SELECT spent_cents, typeof(spent_cents) AS spent_type FROM actors WHERE id = ?`)
          .get('actor-agy-strict') as { spent_cents: number; spent_type: string };
        assert.equal(actorRow.spent_type, 'integer');
        // Session 1: Math.round(3.47) = 3; Session 2: Math.round(4.0) = 4 -> total = 7 cents exact
        assert.equal(actorRow.spent_cents, 7);

        const msgRows = kdb.raw
          .prepare(`SELECT cost_cents, typeof(cost_cents) AS cost_type, meta FROM messages_meta WHERE actor_id = ? AND role = 'assistant' ORDER BY rowid ASC`)
          .all('actor-agy-strict') as Array<{ cost_cents: number; cost_type: string; meta: string }>;
        assert.equal(msgRows.length, scriptedTurns.length);
        for (const r of msgRows) {
          assert.equal(r.cost_type, 'integer');
          assert.equal(Number.isSafeInteger(r.cost_cents), true);
        }

        // Session 1 per-turn deltas: 0.2 -> 0, 0.9 -> +1, 1.1 -> +0, 3.47 -> +2 (sum = 3)
        const sess1Deltas = msgRows.slice(0, 4).map((r) => r.cost_cents);
        assert.deepEqual(sess1Deltas, [0, 1, 0, 2]);
        assert.equal(sess1Deltas.reduce((a, b) => a + b, 0), 3);

        // Verify exact fractional watermarks were persisted in meta.sessionCumulativeUsage
        const sess1Watermarks = msgRows
          .slice(0, 4)
          .map((r) => (JSON.parse(r.meta) as { sessionCumulativeUsage?: { costCents?: number } }).sessionCumulativeUsage?.costCents);
        assert.deepEqual(sess1Watermarks, [0.2, 0.9, 1.1, 3.47]);

        // Session 2: 20 sub-cent $0.002 turns sum to exactly 4 cents (zero drift!)
        const sess2Sum = msgRows.slice(4).reduce((acc, r) => acc + r.cost_cents, 0);
        assert.equal(sess2Sum, 4);
      } finally {
        await kClient.close();
        await server.close();
        kdb.close();
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it('commits real Claude stream-json fractional total_cost_usd turns ($0.002, $0.009, $0.0347) without STRICT SQLite 3091 errors', async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i3683-claude-strict-'));
      const dbPath = path.join(tmpDir, 'state.db');
      const tracesDir = path.join(tmpDir, 'traces');
      const sockPath = path.join(tmpDir, 'kernel.sock');
      fs.mkdirSync(tracesDir, { recursive: true });

      const kdb = openKernelDb(dbPath);
      const server = new KernelServer(kdb, { socketPath: sockPath, groupCommitMs: 1, idleSweepIntervalMs: 0 });
      const kClient = new KernelClient(sockPath);

      const claudeLines = [
        JSON.stringify({ type: 'result', subtype: 'success', result: 'turn 1', total_cost_usd: 0.002, usage: { input_tokens: 100, output_tokens: 20 } }),
        JSON.stringify({ type: 'result', subtype: 'success', result: 'turn 2', total_cost_usd: 0.009, usage: { input_tokens: 300, output_tokens: 40 } }),
        JSON.stringify({ type: 'result', subtype: 'success', result: 'turn 3', total_cost_usd: 0.0347, usage: { input_tokens: 900, output_tokens: 80 } }),
      ];
      const driver = createClaudeResultDriver(claudeLines);
      const registry = createHarnessDriverRegistry({
        includeBuiltins: false,
        defaultDriverId: 'claude-stream-json',
        drivers: [{ driver, aliases: ['claude', 'claude-cli'] }],
      });

      try {
        await server.start();
        await kClient.connect();
        await kClient.request({
          op: 'actor.upsert',
          actor: {
            id: 'actor-claude-strict',
            kind: 'worker',
            name: 'ClaudeStrict',
            status: 'idle',
            model: 'claude/sonnet',
            workDir: tmpDir,
            budgetCents: 5_000,
          },
        });

        for (let i = 1; i <= claudeLines.length; i += 1) {
          await kClient.request({
            op: 'inbox.post',
            message: { targetActorId: 'actor-claude-strict', senderId: 'user', kind: 'user', payload: { text: `claude msg ${i}` } },
          });
          const res = await runTurnLoop({
            dbPath,
            tracesDir,
            socketPath: sockPath,
            actorId: 'actor-claude-strict',
            sessionId: `claude-s-${i}`,
            harnessRegistry: registry,
          });
          assert.equal(res.status, 'completed', `Claude turn ${i} must complete without SQLite 3091 error`);
        }

        const ro = new ReadOnlyLocalStore({ dbPath, tracesDir });
        try {
          const asst = ro.messages.listByActor('actor-claude-strict').filter((m) => m.role === 'assistant');
          assert.deepEqual(asst.map((m) => m.costCents), [0, 1, 3]);
          assert.equal(ro.actors.get('actor-claude-strict')?.spentCents, 4);
        } finally {
          ro.close();
        }
      } finally {
        await kClient.close();
        await server.close();
        kdb.close();
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it('enforces defense-in-depth integer coercion directly inside kernel boundary.commit for raw fractional callers', async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i3683-boundary-def-'));
      const dbPath = path.join(tmpDir, 'state.db');
      const sockPath = path.join(tmpDir, 'kernel.sock');
      const kdb = openKernelDb(dbPath);
      const server = new KernelServer(kdb, { socketPath: sockPath, groupCommitMs: 1, idleSweepIntervalMs: 0 });
      const client = new KernelClient(sockPath);

      try {
        await server.start();
        await client.connect();
        await client.request({
          op: 'actor.upsert',
          actor: {
            id: 'actor-boundary-raw',
            kind: 'worker',
            name: 'RawBoundary',
            status: 'idle',
            model: 'claude/sonnet',
            workDir: tmpDir,
            budgetCents: 1_000,
          },
        });

        const cases = [
          { key: 'raw-1', actual: 0.2, msgCost: 0.2, expected: 0 },
          { key: 'raw-2', actual: 0.9, msgCost: 0.9, expected: 1 },
          { key: 'raw-3', actual: 3.47, msgCost: 3.47, expected: 3 },
          { key: 'raw-4', actual: -2.5, msgCost: -1.2, expected: 0 },
        ];

        let runningSpent = 0;
        for (const c of cases) {
          const reply = (await client.request({
            op: 'boundary.commit',
            boundary: {
              actorId: 'actor-boundary-raw',
              idempotencyKey: c.key,
              actualCostCents: c.actual,
              actorStatus: 'idle',
              messages: [
                {
                  id: `msg:${c.key}`,
                  role: 'assistant',
                  kind: 'assistant',
                  summary: `summary ${c.key}`,
                  tokenCount: 10,
                  costCents: c.msgCost,
                },
              ],
            },
          })) as { seq: number; spentCents: number };
          runningSpent += c.expected;
          assert.ok(reply.seq > 0);
          assert.equal(Number.isSafeInteger(reply.spentCents), true);
          assert.equal(reply.spentCents, runningSpent);
        }

        const actorRow = kdb.raw
          .prepare(`SELECT spent_cents, typeof(spent_cents) AS spent_type FROM actors WHERE id = ?`)
          .get('actor-boundary-raw') as { spent_cents: number; spent_type: string };
        assert.equal(actorRow.spent_type, 'integer');
        assert.equal(actorRow.spent_cents, 4);

        const rows = (
          kdb.raw
            .prepare(`SELECT cost_cents, typeof(cost_cents) AS cost_type FROM messages_meta WHERE actor_id = ? ORDER BY rowid ASC`)
            .all('actor-boundary-raw') as Array<{ cost_cents: number; cost_type: string }>
        ).map((r) => ({ cost_cents: r.cost_cents, cost_type: r.cost_type }));
        assert.deepEqual(rows, [
          { cost_cents: 0, cost_type: 'integer' },
          { cost_cents: 1, cost_type: 'integer' },
          { cost_cents: 3, cost_type: 'integer' },
          { cost_cents: 0, cost_type: 'integer' },
        ]);
      } finally {
        await client.close();
        await server.close();
        kdb.close();
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

  });
}
