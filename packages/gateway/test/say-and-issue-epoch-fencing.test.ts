import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { KernelClient, type KernelDb } from '../../kernel/src/index.ts';
import { fetchJson, postJson } from './helpers/http.ts';
import { startGatewayStack } from './helpers/stack.ts';

describe("Browser interrupt epoch fencing and idle provider circuit reset", () => {
  function seedRootAndCodexWorkers(db: KernelDb): void {
    const now = Date.now();
    const insert = db.raw.prepare(
      `INSERT INTO actors (id, kind, name, parent_id, status, model, budget_cents, spent_cents, updated_at)
       VALUES (?, ?, ?, ?, 'idle', 'codex-cli/default', 0, 0, ?)`,
    );
    insert.run('root', 'root', 'Root', null, now);
    for (let i = 1; i <= 10; i += 1) {
      insert.run(`codex-worker-${i}`, 'worker', `Codex worker ${i}`, 'root', now);
    }
  }

  test('stale browser interrupt is fenced after workspace reset and cannot drain fresh chat input', async (t) => {
    const stack = await startGatewayStack({
      prefix: 'leaf-i5382-interrupt-epoch-',
      seed: (db) => {
        const now = Date.now();
        db.raw
          .prepare(
            `INSERT INTO actors (id, kind, name, status, model, budget_cents, spent_cents, updated_at)
             VALUES ('root', 'root', 'Root', 'idle', 'mock/leaf-agent', 0, 0, ?)`,
          )
          .run(now);
      },
    });
    t.after(() => stack.cleanup());

    const oldEpoch = (await fetchJson<{ dbEpoch: string }>(`${stack.baseUrl}/api/bootstrap`)).body.dbEpoch;
    assert.ok(oldEpoch);
    const before = await postJson<{ inboxSeq: number }>(`${stack.baseUrl}/api/say`, { text: 'before reset' });
    assert.equal(before.status, 200, before.rawText);

    const reset = await postJson<{ ok: boolean; dbEpoch: string }>(
      `${stack.baseUrl}/api/workspace/reset?confirm=true`,
      { confirm: true },
    );
    assert.equal(reset.status, 200, reset.rawText);
    assert.equal(reset.body.ok, true);
    const newEpoch = reset.body.dbEpoch;
    assert.ok(newEpoch && newEpoch !== oldEpoch);

    const freshMessage = await postJson<{ inboxSeq: number }>(`${stack.baseUrl}/api/say`, { text: 'after reset' });
    assert.equal(freshMessage.status, 200, freshMessage.rawText);
    const freshSeq = freshMessage.body.inboxSeq;
    const browserHeaders = {
      'Content-Type': 'application/json',
      Origin: new URL(stack.baseUrl).origin,
    };

    const stale = await fetchJson<{ code?: string }>(`${stack.baseUrl}/api/agents/root/interrupt`, {
      method: 'POST',
      headers: { ...browserHeaders, 'X-Leaf-Db-Epoch': oldEpoch },
      body: JSON.stringify({ reason: 'panic_stop' }),
    });
    assert.equal(stale.status, 409, stale.raw);
    assert.equal(stale.body.code, 'DB_EPOCH_MISMATCH');
    assert.equal(
      (stack.db.raw.prepare('SELECT drained_at FROM inbox WHERE seq = ?').get(freshSeq) as { drained_at: number | null }).drained_at,
      null,
      'stale browser interrupt must not drain a post-reset chat message',
    );

    const fresh = await fetchJson<{ ok?: boolean }>(`${stack.baseUrl}/api/agents/root/interrupt`, {
      method: 'POST',
      headers: { ...browserHeaders, 'X-Leaf-Db-Epoch': newEpoch },
      body: JSON.stringify({ reason: 'panic_stop' }),
    });
    assert.equal(fresh.status, 200, fresh.raw);
    assert.equal(fresh.body.ok, true);
    assert.notEqual(
      (stack.db.raw.prepare('SELECT drained_at FROM inbox WHERE seq = ?').get(freshSeq) as { drained_at: number | null }).drained_at,
      null,
      'current-epoch interrupt should drain the selected pending chat message',
    );
  });

  test('idle root resume and settings save reset an open provider circuit', async (t) => {
    const stack = await startGatewayStack({
      prefix: 'leaf-i5422-idle-circuit-',
      seed: seedRootAndCodexWorkers,
      kernelOptions: {
        providerCbThreshold: 5,
        providerCbWindowMs: 60_000,
        providerCbPauseMs: 300_000,
      },
    });
    t.after(() => stack.cleanup());

    const client = new KernelClient(stack.socketPath);
    await client.connect();
    t.after(() => client.close());

    const openCircuit = async (actorIds: string[]) => {
      for (const actorId of actorIds) {
        await client.request({
          op: 'actor.quarantine',
          actorId,
          reason: 'HTTP 503 provider outage',
          fatal: false,
          backoffMs: 300_000,
          faultDomain: 'provider_outage',
        });
      }
      const status = stack.kernel.scheduler.getProviderCircuitStatus('pool:codex');
      assert.equal(status.state, 'open');
      assert.equal(status.failuresInWindow, 5);
    };
    const acquireRoot = async (turnId: string) =>
      client.request<{ ok: boolean; reason?: string; leaseEpoch?: number }>({
        op: 'turn.acquire',
        actorId: 'root',
        turnId,
      });

    await openCircuit(['codex-worker-1', 'codex-worker-2', 'codex-worker-3', 'codex-worker-4', 'codex-worker-5']);
    const blockedBeforeResume = await acquireRoot('i5422-before-resume');
    assert.equal(blockedBeforeResume.ok, false);
    assert.equal(blockedBeforeResume.reason, 'provider_circuit_open');

    const resumed = await postJson<{
      ok: boolean;
      resumed: boolean;
      circuitReset: boolean;
      status: string;
    }>(`${stack.baseUrl}/api/actors/root/resume`, {});
    assert.equal(resumed.status, 200, resumed.rawText);
    assert.equal(resumed.body.ok, true);
    assert.equal(resumed.body.resumed, false, 'idle resume remains idempotent at the HTTP contract');
    assert.equal(resumed.body.status, 'idle');
    assert.equal(resumed.body.circuitReset, true);
    const afterResume = await acquireRoot('i5422-after-resume');
    assert.equal(afterResume.ok, true, afterResume.reason);
    await client.request({
      op: 'turn.release',
      actorId: 'root',
      turnId: 'i5422-after-resume',
      leaseEpoch: afterResume.leaseEpoch,
    });

    await openCircuit(['codex-worker-6', 'codex-worker-7', 'codex-worker-8', 'codex-worker-9', 'codex-worker-10']);
    const blockedBeforeSettings = await acquireRoot('i5422-before-settings');
    assert.equal(blockedBeforeSettings.ok, false);
    assert.equal(blockedBeforeSettings.reason, 'provider_circuit_open');

    const settings = await fetchJson<{ ok: boolean }>(`${stack.baseUrl}/api/settings`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ settings: { 'model.root': 'codex-cli/default' } }),
    });
    assert.equal(settings.status, 200, settings.raw);
    assert.equal(settings.body.ok, true);
    const afterSettings = await acquireRoot('i5422-after-settings');
    assert.equal(afterSettings.ok, true, afterSettings.reason);
    await client.request({
      op: 'turn.release',
      actorId: 'root',
      turnId: 'i5422-after-settings',
      leaseEpoch: afterSettings.leaseEpoch,
    });
  });
});

describe("Issue PATCH workspace epoch fencing", () => {
  test('a pre-reset browser PATCH cannot overwrite a reused issue id', async (t) => {
    const stack = await startGatewayStack({ prefix: 'leaf-i5404-issue-epoch-' });
    t.after(stack.cleanup);

    const oldEpoch = (await fetchJson<{ dbEpoch: string }>(`${stack.baseUrl}/api/bootstrap`)).body.dbEpoch;
    const oldIssue = await postJson(`${stack.baseUrl}/api/issues`, { id: 'I1', num: 1, title: 'old workspace issue' });
    assert.equal(oldIssue.status, 201, oldIssue.raw);

    const reset = await postJson(`${stack.baseUrl}/api/workspace/reset?confirm=true`, { confirm: true });
    assert.equal(reset.status, 200, reset.raw);
    const newEpoch = typeof reset.body.dbEpoch === 'string' ? reset.body.dbEpoch : '';
    assert.ok(oldEpoch && newEpoch && newEpoch !== oldEpoch);

    const newIssue = await postJson(`${stack.baseUrl}/api/issues`, { id: 'I1', num: 1, title: 'new workspace issue' });
    assert.equal(newIssue.status, 201, newIssue.raw);

    const browserHeaders = { 'Content-Type': 'application/json', Origin: new URL(stack.baseUrl).origin };
    const staleMissing = await fetchJson(`${stack.baseUrl}/api/issues/I1`, {
      method: 'PATCH',
      headers: browserHeaders,
      body: JSON.stringify({ title: 'late old tab overwrite' }),
    });
    assert.equal(staleMissing.status, 409, staleMissing.raw);
    assert.equal(staleMissing.body.code, 'DB_EPOCH_MISMATCH');

    const staleHeader = await fetchJson(`${stack.baseUrl}/api/issues/I1`, {
      method: 'PATCH',
      headers: { ...browserHeaders, 'X-Leaf-Db-Epoch': oldEpoch },
      body: JSON.stringify({ title: 'late old header overwrite' }),
    });
    assert.equal(staleHeader.status, 409, staleHeader.raw);
    assert.equal(staleHeader.body.code, 'DB_EPOCH_MISMATCH');

    const unchanged = await fetchJson<{ title: string }>(`${stack.baseUrl}/api/issues/I1`);
    assert.equal(unchanged.status, 200, unchanged.raw);
    assert.equal(unchanged.body.title, 'new workspace issue');

    const fresh = await fetchJson(`${stack.baseUrl}/api/issues/I1`, {
      method: 'PATCH',
      headers: { ...browserHeaders, 'X-Leaf-Db-Epoch': newEpoch },
      body: JSON.stringify({ title: 'current workspace update' }),
    });
    assert.equal(fresh.status, 200, fresh.raw);
    assert.equal((fresh.body.issue as { title?: string }).title, 'current workspace update');

    const bodyEpoch = await fetchJson(`${stack.baseUrl}/api/issues/I1`, {
      method: 'PATCH',
      headers: browserHeaders,
      body: JSON.stringify({ dbEpoch: newEpoch, title: 'body epoch update' }),
    });
    assert.equal(bodyEpoch.status, 200, bodyEpoch.raw);

    const duplicateEpoch = await fetchJson(`${stack.baseUrl}/api/issues/I1`, {
      method: 'PATCH',
      headers: browserHeaders,
      body: JSON.stringify({ dbEpoch: newEpoch, db_epoch: newEpoch, title: 'duplicate epoch update' }),
    });
    assert.equal(duplicateEpoch.status, 400, duplicateEpoch.raw);
    assert.equal(duplicateEpoch.body.code, 'INVALID_ARGUMENT');
  });
});

describe("Chat /api/say workspace epoch fencing", () => {
  test('/api/say fences stale workspace epochs while preserving headless callers', async t => {
    const stack = await startGatewayStack({
      prefix: 'leaf-i5405-say-epoch-',
      gatewayOptions: { requireAuth: false },
    });
    t.after(stack.cleanup);

    const bootstrap = await fetchJson<{ dbEpoch?: string }>(`${stack.baseUrl}/api/bootstrap`);
    assert.equal(bootstrap.status, 200, bootstrap.raw);
    const oldDbEpoch = bootstrap.body.dbEpoch;
    assert.ok(oldDbEpoch, 'bootstrap must expose the current dbEpoch');

    const beforeReset = await postJson(`${stack.baseUrl}/api/say`, { text: 'before reset' });
    assert.equal(beforeReset.status, 200, beforeReset.raw);

    const reset = await postJson(`${stack.baseUrl}/api/workspace/reset?confirm=true`, { confirm: true });
    assert.equal(reset.status, 200, reset.raw);
    const newDbEpoch = (reset.body as { dbEpoch?: string }).dbEpoch;
    assert.ok(newDbEpoch && newDbEpoch !== oldDbEpoch, 'workspace reset must rotate dbEpoch');

    const staleBody = await postJson(`${stack.baseUrl}/api/say`, {
      text: 'late old tab body epoch',
      dbEpoch: oldDbEpoch,
    });
    assert.equal(staleBody.status, 409, staleBody.raw);
    assert.equal((staleBody.body as { code?: string }).code, 'DB_EPOCH_MISMATCH');
    assert.equal((staleBody.body as { dbEpoch?: string }).dbEpoch, newDbEpoch);

    const staleHeader = await postJson(
      `${stack.baseUrl}/api/say`,
      { text: 'late old tab header epoch' },
      { 'X-Leaf-Db-Epoch': oldDbEpoch },
    );
    assert.equal(staleHeader.status, 409, staleHeader.raw);
    assert.equal((staleHeader.body as { code?: string }).code, 'DB_EPOCH_MISMATCH');

    const staleBrowserWithoutEpoch = await postJson(
      `${stack.baseUrl}/api/say`,
      { text: 'late old tab without epoch' },
      { Origin: stack.baseUrl, Cookie: 'leaf_session=pre-reset' },
    );
    assert.equal(staleBrowserWithoutEpoch.status, 409, staleBrowserWithoutEpoch.raw);
    assert.equal((staleBrowserWithoutEpoch.body as { code?: string }).code, 'DB_EPOCH_REQUIRED');

    // Legacy/headless integrations do not send browser credentials or Origin and remain accepted.
    const headless = await postJson(`${stack.baseUrl}/api/say`, { text: 'headless after reset' });
    assert.equal(headless.status, 200, headless.raw);

    const currentBody = await postJson(`${stack.baseUrl}/api/say`, {
      text: 'current body epoch',
      dbEpoch: newDbEpoch,
    });
    assert.equal(currentBody.status, 200, currentBody.raw);

    const currentHeader = await postJson(
      `${stack.baseUrl}/api/say`,
      { text: 'current header epoch' },
      { 'X-Leaf-Db-Epoch': newDbEpoch },
    );
    assert.equal(currentHeader.status, 200, currentHeader.raw);

    const conflicting = await postJson(
      `${stack.baseUrl}/api/say`,
      { text: 'conflicting epoch values', dbEpoch: newDbEpoch },
      { 'X-Leaf-Db-Epoch': oldDbEpoch },
    );
    assert.equal(conflicting.status, 400, conflicting.raw);
    assert.equal((conflicting.body as { code?: string }).code, 'INVALID_ARGUMENT');

    const texts = (stack.db.raw
      .prepare("SELECT payload ->> '$.text' AS text FROM inbox ORDER BY seq")
      .all() as Array<{ text?: string }>).map(row => row.text);
    assert.deepEqual(texts, ['headless after reset', 'current body epoch', 'current header epoch']);
    assert.equal(texts.some(text => text?.includes('late old tab')), false);
  });
});

describe("Terminal-actor 409 mapping on POST /api/say", () => {
  test('POST /api/say maps terminal-actor FAILED_PRECONDITION to 409 ACTOR_TERMINATED instead of 502', async t => {
    const now = Date.now();
    const stack = await startGatewayStack({
      prefix: 'leaf-i5451-say-terminal-',
      gatewayOptions: { requireAuth: false },
      seed: (db) => {
        db.raw
          .prepare(
            `INSERT INTO actors (id, name, kind, status, model, updated_at)
             VALUES ('agent1', 'Master', 'root', 'idle', 'mock', ?)`,
          )
          .run(now);
        const insertActor = db.raw.prepare(`
          INSERT INTO actors (id, name, kind, parent_id, status, model, updated_at)
          VALUES (?, ?, 'worker', 'agent1', ?, 'mock', ?)
        `);
        insertActor.run('worker-exited', 'Exited Worker', 'exited', now);
        insertActor.run('worker-killed', 'Killed Worker', 'killed', now);
        insertActor.run('worker-closed', 'Closed Worker', 'closed', now);
        insertActor.run('worker-idle', 'Idle Worker', 'idle', now);
      },
    });
    t.after(stack.cleanup);

    for (const [actorId, expectedStatus] of [
      ['worker-exited', 'exited'],
      ['worker-killed', 'killed'],
      ['worker-closed', 'closed'],
    ] as const) {
      const res = await postJson<{
        ok?: boolean;
        code?: string;
        error?: string;
        targetActorId?: string;
        actorStatus?: string;
      }>(`${stack.baseUrl}/api/say`, {
        to: actorId,
        text: `follow up for ${actorId}`,
        clientMutationId: `cmid-${actorId}`,
      });

      assert.equal(res.status, 409, `expected 409 instead of 502 for ${actorId}: ${res.raw}`);
      assert.equal(res.body.ok, false);
      assert.equal(res.body.code, 'ACTOR_TERMINATED');
      assert.equal(res.body.targetActorId, actorId);
      assert.equal(res.body.actorStatus, expectedStatus);
      assert.match(res.body.error ?? '', /Cannot post inbox message to terminal actor/i);
    }

    const activeRes = await postJson<{ ok?: boolean; targetActorId?: string }>(
      `${stack.baseUrl}/api/say`,
      {
        to: 'worker-idle',
        text: 'still alive',
        clientMutationId: 'cmid-worker-idle',
      },
    );
    assert.equal(activeRes.status, 200, activeRes.raw);
    assert.equal(activeRes.body.ok, true);
    assert.equal(activeRes.body.targetActorId, 'worker-idle');
  });
});
