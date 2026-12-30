import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { it } from 'node:test';
import { KernelServer, openKernelDb } from '../../kernel/src/index.ts';
import { LeafNodeClient, computeSha256 } from '../../node/src/index.ts';
import { budgetLimits, workspaceBudget } from '../../store/src/index.ts';
import { startGateway } from '../src/server.ts';
import { waitFor } from './helpers/async.ts';
import { makeTmpEnv } from './helpers/tmp.ts';

const mixedRuntimes = [
  'ollama', 'lmstudio', 'lm_studio', 'lm-studio', 'rt-ollama', 'rt-lmstudio', 'api', 'vllm', 'custom', 'codex',
];
for (const [costUsd, cents, runtimes] of [[0.004, 4], [0.005, 5], [0.006, 6], [0.01, 8, mixedRuntimes]] as const) {
  it(runtimes ? 'only waives Remote-CAS receipt costs for exact local runtime IDs'
    : `totals ten successful Remote-CAS workers at $${costUsd} before rounding`, async t => {
    const { dir, dbPath, tracesDir } = makeTmpEnv('remote-spend-');
    const socketPath = path.join(dir, 'kernel.sock');
    const db = openKernelDb(dbPath);
    const kernel = new KernelServer(db, { socketPath, tracesDir, dataDir: dir, env: {} });
    let gateway: Awaited<ReturnType<typeof startGateway>> | undefined;
    let client: LeafNodeClient | undefined;
    t.after(async () => {
      await client?.close();
      await gateway?.close();
      await kernel.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });
    await kernel.start();
    const nodeId = 'remote-spend', token = 'test-token';
    gateway = await startGateway({
      host: '127.0.0.1', port: 0, stateDbPath: dbPath, socketPath, tracesDir,
      nodeTokens: { [nodeId]: token }, getNodeDispatchPolicy: () => ({ mode: 'active' }),
      nodeTurnDispatcher: { tickMs: 40, syncPollMs: 25 }, autoDiscoverPlugins: false, env: {},
    });
    const { url } = gateway.address();
    const calls = new Set<string>();
    client = new LeafNodeClient({
      url: url.replace(/^http/, 'ws') + '/ws/node', nodeId, authToken: token, transportMode: 'remote-cas',
      runtimes: [{ agentType: 'default', maxConcurrency: 10, availableConcurrency: 10, health: 'healthy' }],
      onTurn: async turn => {
        calls.add(turn.actorId);
        const body = Buffer.from(JSON.stringify({
          schemaVersion: 1, turnId: turn.turnId, actorId: turn.actorId, nodeId,
          runtimeId: runtimes?.[Number(turn.actorId.slice('worker-'.length))] ?? 'codex',
          inputBlobRefs: [turn.inputManifestSha256], artifacts: [], text: 'done',
          usage: { inputTokens: 20, outputTokens: 3, costUsd },
        }));
        const sha = computeSha256(body);
        const response = await fetch(url + '/api/node/cas/' + sha, {
          method: 'PUT', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/octet-stream' }, body,
        });
        assert.equal(response.status, 200);
        return { outcome: 'ok', outputSha256: sha };
      },
    });
    await client.connect();
    const now = Date.now();
    db.raw.prepare("INSERT INTO actors (id, kind, name, status, updated_at) VALUES ('root','root','Root','idle',?)").run(now);
    const worker = db.raw.prepare(`INSERT INTO actors (id, kind, name, parent_id, status, model, read_only, workspace_json, updated_at)
      VALUES (?, 'worker', ?, 'root', 'idle', 'default', 1, '{"kind":"none"}', ?)`);
    const task = db.raw.prepare(`INSERT INTO inbox (target_actor_id, sender_id, kind, payload, read_urgency, deliver_at, created_at)
      VALUES (?, 'root', 'delegate', ?, 'now', ?, ?)`);
    for (let i = 0; i < 10; i++) {
      const id = 'worker-' + i;
      worker.run(id, id, now);
      task.run(id, JSON.stringify({ text: 'task', preferredNodeId: nodeId }), now, now);
    }
    const completed = db.raw.prepare("SELECT count(*) n FROM turn_attempts WHERE status='completed'");
    await waitFor(() => completed.get()?.n === 10, 10_000, 'ten completed remote turns');
    assert.equal(calls.size, 10);
    const charges = db.raw.prepare(`SELECT count(*) n FROM api_spend s JOIN turn_attempts t
      ON s.accounting_id = 'remote-cas:' || t.turn_id AND s.actor_id = t.actor_id WHERE cost_microcents = ?`);
    assert.equal(charges.get(Math.round(costUsd * 1e8))?.n, runtimes ? 8 : 10);
    if (runtimes) {
      const free = db.raw.prepare("SELECT actor_id FROM messages_meta WHERE json_extract(meta, '$.localFree') = 1 ORDER BY actor_id").all();
      assert.deepEqual(free.map(row => row.actor_id), ['worker-0', 'worker-1']);
    }
    for (const window of ['24h', 'all']) {
      const response = await fetch(url + '/api/monitor/spend?window=' + window);
      assert.equal(response.status, 200);
      const report = await response.json();
      assert.equal(report.totalUsd, cents / 100);
      assert.equal(report.billedCostCents, cents);
      assert.equal(report.budget.daily.spentCents, cents);
      assert.equal(report.budget.monthly.spentCents, cents);
      assert.equal(report.lifetimeSpentCents, cents);
      assert.equal(report.tokens.inputTokens, 200);
      assert.equal(report.tokens.turnCount, 10);
    }
    const budget = workspaceBudget(db.raw, budgetLimits({ dailyBudgetCents: cents, monthlyBudgetCents: cents + 1 }));
    assert.equal(budget.daily.exceeded, true);
    assert.equal(budget.monthly.exceeded, false);
  });
}
