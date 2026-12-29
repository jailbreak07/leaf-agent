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

it('three joint restarts after receipt persistence deliver the original answer and usage once', async (t) => {
  const { dir, dbPath, tracesDir } = makeTmpEnv('receipt-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const socketPath = path.join(dir, 'kernel.sock');
  const nodeId = 'node-restart';
  const token = 'restart-test';
  const calls: string[] = [];
  const usage = { inputTokens: 2000, outputTokens: 100, costUsd: 0.12 };
  const receipts: string[] = [];
  for (let boot = 0; boot <= 3; boot++) {
    const db = openKernelDb(dbPath);
    const kernel = new KernelServer(db, { socketPath, tracesDir, dataDir: dir, env: {} });
    let gw: Awaited<ReturnType<typeof startGateway>> | undefined;
    let client: LeafNodeClient | undefined;
    try {
      await kernel.start();
      let interrupted = false;
      let grants = 0;
      let replayed = false;
      const handle = kernel.handleRequest.bind(kernel);
      t.mock.method(kernel, 'handleRequest', async (...args: Parameters<typeof handle>) => {
        if (args[0].op === 'turn.recover_remote_receipt' && boot === 1 && ++grants === 1) {
          await handle(...args);
          throw new Error('lost recovery grant reply');
        }
        if (args[0].op === 'boundary.commit') {
          if (boot < 3) {
            interrupted = true;
            throw new Error('shutdown before boundary.commit');
          }
          const [first, retry] = await Promise.all([handle(...args), handle(...args)]);
          replayed = (retry as { idempotent?: boolean }).idempotent === true;
          return first;
        }
        return handle(...args);
      });
      gw = await startGateway({
        host: '127.0.0.1', port: 0, stateDbPath: dbPath, socketPath, tracesDir,
        nodeTokens: { [nodeId]: token }, getNodeDispatchPolicy: () => ({ mode: 'active' }),
        nodeTurnDispatcher: { tickMs: 40, syncPollMs: 25, onTurnResult: result => {
          if (result.outcome === 'ok') receipts.push(result.turnId);
        } },
        autoDiscoverPlugins: false, env: {},
      });
      const { url } = gw.address();
      client = new LeafNodeClient({
        url: url.replace(/^http/, 'ws') + '/ws/node', nodeId, authToken: token, transportMode: 'remote-cas',
        runtimes: [{ agentType: 'default', maxConcurrency: 1, availableConcurrency: 1, health: 'healthy' }],
        onTurn: async turn => {
          calls.push(turn.turnId);
          const body = Buffer.from(JSON.stringify({
            schemaVersion: 1, turnId: turn.turnId, actorId: turn.actorId, nodeId, runtimeId: 'codex',
            inputBlobRefs: [turn.inputManifestSha256], artifacts: [], text: 'ANSWER-' + calls.length, usage,
          }));
          const sha = computeSha256(body);
          const upload = await fetch(url + '/api/node/cas/' + sha, {
            method: 'PUT', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/octet-stream' }, body,
          });
          assert.equal(upload.status, 200);
          return { outcome: 'ok', outputSha256: sha };
        },
      });
      await client.connect();
      if (!boot) {
        const now = Date.now();
        db.raw.prepare(`INSERT INTO actors (id, kind, name, status, updated_at)
          VALUES ('coord', 'root', 'Coord', 'idle', ?)`).run(now);
        db.raw.prepare(`INSERT INTO actors (id, kind, name, parent_id, status, model, read_only, workspace_json, updated_at)
          VALUES ('worker', 'worker', 'Worker', 'coord', 'idle', 'default', 1, '{"kind":"none"}', ?)`).run(now);
        db.raw.prepare(`INSERT INTO inbox (target_actor_id, sender_id, kind, payload, read_urgency, deliver_at, created_at)
          VALUES ('worker', 'coord', 'delegate', ?, 'now', ?, ?)`).run(JSON.stringify({ text: 'answer once', preferredNodeId: nodeId }), now, now);
      }
      if (boot < 3) {
        await waitFor(() => interrupted, 5_000, 'pre-commit interruption');
        assert.equal(gw.nodeTurnResultStore.pendingDrains().length, 1);
        assert.equal(workspaceBudget(db.raw, budgetLimits({})).daily.spentCents, 0);
        continue;
      }
      const answers = db.raw.prepare("SELECT summary, meta FROM messages_meta WHERE role='assistant'");
      const outbox = gw.nodeTurnResultStore;
      await waitFor(() => answers.get() && !outbox.pendingDrains().length, 5_000, 'answer');
      assert.ok(replayed);
      const spent = workspaceBudget(db.raw, budgetLimits({})).daily.spentCents;
      const replies = db.raw.prepare("SELECT payload FROM inbox WHERE target_actor_id='coord'").all();
      assert.deepEqual({
        calls: calls.length, successes: receipts.length, spent,
        answers: answers.all().map(r => r.summary),
        replies: replies.map(r => JSON.parse(String(r.payload)).body),
      }, { calls: 1, successes: 1, spent: 12, answers: ['ANSWER-1'], replies: ['ANSWER-1'] });
      assert.deepEqual(receipts, calls);
      assert.deepEqual(JSON.parse(String(answers.get()!.meta)).usage, {
        ...usage, costCents: 12, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 2100,
      });
      assert.equal(db.raw.prepare("SELECT spent_cents FROM actors WHERE id='worker'").get()?.spent_cents, 12);
      assert.equal(db.raw.prepare("SELECT count(*) n FROM inbox WHERE target_actor_id='worker' AND drained_at IS NULL").get()?.n, 0);
      assert.deepEqual(db.raw.prepare("SELECT turn_id FROM turn_attempts WHERE status='completed'").all().map(r => r.turn_id), calls);
      assert.deepEqual(db.raw.prepare('SELECT remote_receipt_epoch FROM turn_attempts ORDER BY lease_epoch').all()
        .map(r => r.remote_receipt_epoch), [null, 1, 1, 1]);
    } finally {
      await client?.close();
      await gw?.close();
      await kernel.close();
      db.close();
    }
  }
});
