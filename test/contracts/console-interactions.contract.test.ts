// Full-Stack Console Interaction Regression Contract Suite (Slice F8)
// Boots a real KernelServer + GatewayServer + GatewayRoStore stack and exercises
// end-to-end Console parity interactions across:
//   1. Owner requests and issue replies
//   2. Retired model-outage & live-tide routes return 404 NOT_FOUND
//   3. Timers board (alarm, periodic, wait -> GET /api/timers + cancel)
//   4. Settings & graceful 404 degradation (GET/POST /api/settings, scopes, revert,
//      secret rejection, GET /api/chains 404, POST/GET /api/ultra 404)
//   5. Agent interrupt and retired menu operations
//   6. Agent rounds list & file download (GET /api/agents/:agent/rounds,
//      POST /api/files + GET /api/files/:id inline vs attachment)

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { GatewayRoStore, GatewayServer } from '../../packages/gateway/src/index.ts';
import {
  KernelClient,
  KernelServer,
  openKernelDb,
  type KernelDb,
} from '../../packages/kernel/src/index.ts';

async function fetchJson(
  url: string,
  init?: RequestInit,
): Promise<{ status: number; headers: Headers; body: Record<string, unknown> }> {
  const res = await fetch(url, init);
  const body = (await res.json()) as Record<string, unknown>;
  return { status: res.status, headers: res.headers, body };
}

describe('Console Interactions End-to-End Regression Contract Suite (KernelServer + GatewayServer)', () => {
  const OWNER_PASS = 'console-contract-owner-2026';
  const EDITOR_TOKEN = 'console-contract-editor-2026';
  const AVAILABLE_MODELS = ['gemini-4-neon', 'claude-sonnet-4', 'gpt-5'];

  let tmpDir: string;
  let dbPath: string;
  let tracesDir: string;
  let uploadsDir: string;
  let settingsPath: string;
  let socketPath: string;
  let kernelDb: KernelDb;
  let kernelServer: KernelServer;
  let gateway: GatewayServer;
  let roStore: GatewayRoStore;
  let baseUrl: string;

  const ownerHeaders = (): Record<string, string> => ({
    'Content-Type': 'application/json',
    Authorization: `Bearer ${OWNER_PASS}`,
  });

  const editorHeaders = (): Record<string, string> => ({
    'Content-Type': 'application/json',
    Authorization: `Bearer ${EDITOR_TOKEN}`,
  });

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-console-interactions-'));
    dbPath = path.join(tmpDir, 'state.db');
    tracesDir = path.join(tmpDir, 'traces');
    uploadsDir = path.join(tmpDir, 'uploads');
    settingsPath = path.join(tmpDir, 'settings.json');
    socketPath = path.join(tmpDir, 'kernel.sock');

    kernelDb = openKernelDb(dbPath);
    const now = Date.now();
    kernelDb.inTransaction(() => {
      const insActor = kernelDb.raw.prepare(
        `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      insActor.run('root', 'root', 'root', null, null, 'idle', 'gemini-4-neon', '.', -1, 0, now);
      insActor.run(
        'proj-core',
        'worker',
        'core',
        'root',
        'proj-core',
        'running',
        'gemini-4-neon',
        '.',
        50000,
        0,
        now,
      );
      insActor.run(
        'proj-alt',
        'worker',
        'alt',
        'root',
        'proj-alt',
        'idle',
        'claude-sonnet-4',
        '.',
        50000,
        0,
        now,
      );
      insActor.run(
        'worker-a',
        'worker',
        'worker-a',
        'root',
        'proj-core',
        'idle',
        'gemini-4-neon',
        '.',
        10000,
        0,
        now,
      );
      insActor.run(
        'worker-b',
        'worker',
        'worker-b',
        'root',
        'proj-core',
        'idle',
        'claude-sonnet-4',
        '.',
        10000,
        0,
        now,
      );
    });

    const sharedEnv: NodeJS.ProcessEnv = {
      ...process.env,
      LEAF_MODE: 'server',
    };

    kernelServer = new KernelServer(kernelDb, {
      socketPath,
      groupCommitMs: 1,
      walCheckpointIntervalMs: 0,
      env: sharedEnv,
    });
    await kernelServer.start();

    gateway = new GatewayServer({
      host: '127.0.0.1',
      port: 0,
      stateDbPath: dbPath,
      tracesDir,
      uploadsDir,
      settingsPath,
      socketPath,
      availableModels: AVAILABLE_MODELS,
      defaultModel: 'gemini-4-neon',
      requireAuth: true,
      authPassphrase: OWNER_PASS,
      editorToken: EDITOR_TOKEN,
      sessionSecret: 'console-interactions-hmac-secret',
      ssePollMs: 15,
      sseHeartbeatMs: 10_000,
      env: sharedEnv,
    });
    const addr = await gateway.start();
    baseUrl = addr.url;

    roStore = new GatewayRoStore({ dbPath, tracesDir });
  });

  afterEach(async () => {
    roStore.close();
    await gateway.close();
    await kernelServer.close();
    kernelDb.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // --------------------------------------------------------------------------
  // 1. Owner requests and issue replies
  // --------------------------------------------------------------------------
  it('1. Only the Owner can resolve requests through issue replies', async () => {
    const client = new KernelClient(socketPath);
    await client.connect();

    try {
      const created = await fetchJson(`${baseUrl}/api/issues`, {
        method: 'POST',
        headers: ownerHeaders(),
        body: JSON.stringify({
          title: 'Production gateway restart',
          project: 'proj-core',
          assignee: 'worker-a',
        }),
      });
      assert.equal(created.status, 201);
      const issueId = (created.body.issue as Record<string, unknown>).id as string;

      // All 4 deleted business-approval issue routes return 404 even for Owner
      for (const route of [
        `/api/issues/${encodeURIComponent(issueId)}/challenge/approve`,
        `/api/issues/${encodeURIComponent(issueId)}/challenge/reject`,
        `/api/issues/${encodeURIComponent(issueId)}/approve`,
        `/api/issues/${encodeURIComponent(issueId)}/reject`,
      ]) {
        const retiredRes = await fetchJson(`${baseUrl}${route}`, {
          method: 'POST',
          headers: ownerHeaders(),
          body: JSON.stringify({ text: 'retired route' }),
        });
        assert.equal(retiredRes.status, 404, `expected retired route ${route} to return 404`);
      }

      // Authoritative decision path: issue owner_requests resolved by Owner /say (editor blocked with 403)
      await client.request<{ inboxSeq: number; syncSeq: number }>({
        op: 'inbox.post',
        message: {
          targetActorId: 'user',
          senderId: 'root',
          kind: 'issue_say',
          refId: issueId,
          needsReply: true,
          payload: { issueId, text: 'Confirm gateway restart window?' },
        },
      });
      const openBefore = roStore.listIssueOwnerRequests(issueId, { openOnly: true });
      assert.equal(openBefore.length, 1, 'expected 1 open owner_request before Owner reply');

      const editorSay = await fetchJson(`${baseUrl}/api/issues/${encodeURIComponent(issueId)}/say`, {
        method: 'POST',
        headers: editorHeaders(),
        body: JSON.stringify({ text: 'Editor cannot answer owner request' }),
      });
      assert.equal(editorSay.status, 403);
      assert.equal(editorSay.body.code, 'FORBIDDEN');

      const ownerSay = await fetchJson(`${baseUrl}/api/issues/${encodeURIComponent(issueId)}/say`, {
        method: 'POST',
        headers: ownerHeaders(),
        body: JSON.stringify({ text: 'Approved in chat, proceed with restart' }),
      });
      assert.equal(ownerSay.status, 200);
      assert.equal(ownerSay.body.ok, true);
      const openAfter = roStore.listIssueOwnerRequests(issueId, { openOnly: true });
      assert.equal(openAfter.length, 0, 'owner /say should resolve open owner_requests on the issue');
    } finally {
      await client.close();
    }
  });

  // --------------------------------------------------------------------------
  // 2. Retired model-outage & live-tide routes
  // --------------------------------------------------------------------------
  it('2. Retired /api/model-outage and /api/live/tide routes return 404 NOT_FOUND', async () => {
    const outage = await fetchJson(`${baseUrl}/api/model-outage`, {
      headers: { Authorization: `Bearer ${OWNER_PASS}` },
    });
    assert.equal(outage.status, 404);
    assert.equal(outage.body.code, 'NOT_FOUND');

    const tideDefault = await fetchJson(`${baseUrl}/api/live/tide`, {
      headers: { Authorization: `Bearer ${OWNER_PASS}` },
    });
    assert.equal(tideDefault.status, 404);
    assert.equal(tideDefault.body.code, 'NOT_FOUND');
  });

  // --------------------------------------------------------------------------
  // 3. Timers board (alarm, periodic, wait)
  // --------------------------------------------------------------------------
  it('3. Timers board returns WireTimer entries for alarm and wait with <= 120-char text truncation', async () => {
    const now = Date.now();
    const longAlarmText = `ALARM_HEADER: ${'a'.repeat(160)}\nsecond line ignored`;
    const longWaitHint = `WAIT_HINT: ${'w'.repeat(155)}`;

    // 3a. Schedule future alarm via real KernelClient inbox.post
    const client = new KernelClient(socketPath);
    await client.connect();
    const alarmDeliverAt = now + 600_000;
    const alarmRes = (await client.request({
      op: 'inbox.post',
      message: {
        targetActorId: 'worker-a',
        senderId: 'proj-core',
        kind: 'alarm',
        deliverAt: alarmDeliverAt,
        payload: {
          text: longAlarmText,
          to: ['worker-a', 'worker-b'],
          every: 3_600_000,
        },
      },
    })) as { inboxSeq: number };
    await client.close();

    // 3b. Seed waiting actor_waits row in KernelDb
    const waitUntilAt = now + 900_000;
    kernelDb.inTransaction(() => {
      kernelDb.raw
        .prepare(
          `INSERT INTO actor_waits (id, actor_id, wait_kind, target_id, until_at, next_hint, status, created_at)
           VALUES (?, ?, 'until', NULL, ?, ?, 'waiting', ?)`,
        )
        .run('wait-1', 'worker-b', waitUntilAt, longWaitHint, now);
    });

    const res = await fetchJson(`${baseUrl}/api/timers`, {
      headers: { Authorization: `Bearer ${OWNER_PASS}` },
    });
    assert.equal(res.status, 200);
    const timers = res.body.timers as Array<Record<string, unknown>>;
    assert.ok(Array.isArray(timers));
    assert.equal(timers.length, 2);

    const byKind = new Map(timers.map((t) => [String(t.kind), t]));
    assert.ok(byKind.has('alarm'), 'expected alarm timer');
    assert.ok(byKind.has('wait'), 'expected wait timer');

    // Validate shared WireTimer contract across both entries
    for (const timer of timers) {
      assert.equal(typeof timer.from, 'string');
      assert.ok((timer.from as string).length > 0);
      assert.ok(Array.isArray(timer.to), 'timer.to must be string[]');
      assert.ok(
        (timer.to as unknown[]).every((item) => typeof item === 'string' && item.length > 0),
        'timer.to entries must be non-empty strings',
      );
      assert.equal(typeof timer.at, 'number');
      assert.ok(Number.isFinite(timer.at as number) && (timer.at as number) > 0);
      assert.ok(timer.every === null || typeof timer.every === 'number');
      assert.equal(typeof timer.text, 'string');
      assert.ok(
        (timer.text as string).length <= 120,
        `expected timer.text length <= 120, got ${(timer.text as string).length}`,
      );
      assert.ok((timer.text as string).endsWith('…'), 'long timer.text should truncate with ellipsis');
      assert.ok(!(timer.text as string).includes('\n'), 'timer.text should be single-line');
    }

    // Validate kind-specific fields
    const alarm = byKind.get('alarm')!;
    assert.equal(alarm.id, `inbox:${alarmRes.inboxSeq}`);
    assert.equal(alarm.from, 'proj-core');
    assert.deepEqual(alarm.to, ['worker-a', 'worker-b']);
    assert.equal(alarm.at, alarmDeliverAt);
    assert.equal(alarm.every, 3_600_000);
    assert.ok((alarm.text as string).startsWith('ALARM_HEADER: '));

    const wait = byKind.get('wait')!;
    assert.equal(wait.id, 'wait-1');
    assert.equal(wait.from, 'worker-b');
    assert.deepEqual(wait.to, ['worker-b']);
    assert.equal(wait.at, waitUntilAt);
    assert.equal(wait.every, null);
    assert.ok((wait.text as string).startsWith('WAIT_HINT: '));

    // Cancel alarm via Gateway and verify it disappears from GET /api/timers
    const cancelRes = await fetchJson(
      `${baseUrl}/api/timers/${encodeURIComponent(`inbox:${alarmRes.inboxSeq}`)}/cancel`,
      { method: 'POST', headers: ownerHeaders() },
    );
    assert.equal(cancelRes.status, 200);
    assert.equal(cancelRes.body.ok, true);

    const afterCancel = await fetchJson(`${baseUrl}/api/timers`, {
      headers: { Authorization: `Bearer ${OWNER_PASS}` },
    });
    const remainingIds = (afterCancel.body.timers as Array<Record<string, unknown>>).map(
      (t) => t.id,
    );
    assert.ok(!remainingIds.includes(`inbox:${alarmRes.inboxSeq}`));
    assert.equal(remainingIds.length, 1);
  });

  // --------------------------------------------------------------------------
  // 4. Settings & graceful 404 degradation
  // --------------------------------------------------------------------------
  it('4. Settings supports WireSetting fields, scoped persistence/isolation, null revert, secret rejection, and graceful 404s', async () => {
    // 4a. GET /api/settings returns fields: WireSetting[]
    const initial = await fetchJson(`${baseUrl}/api/settings`, {
      headers: { Authorization: `Bearer ${OWNER_PASS}` },
    });
    assert.equal(initial.status, 200);
    const initialFields = initial.body.fields as Array<Record<string, unknown>>;
    assert.ok(Array.isArray(initialFields) && initialFields.length > 0);
    for (const f of initialFields) {
      assert.equal(typeof f.key, 'string');
      assert.ok(f.applies === 'now' || f.applies === 'new');
      assert.ok('value' in f && 'file' in f);
    }

    // 4b. POST /api/settings with scope persists and isolates scoped keys
    const setGlobal = await fetchJson(`${baseUrl}/api/settings`, {
      method: 'POST',
      headers: ownerHeaders(),
      body: JSON.stringify({ key: 'worker', value: 'gemini-4-neon' }),
    });
    assert.equal(setGlobal.status, 200);

    const setScopeCore = await fetchJson(`${baseUrl}/api/settings`, {
      method: 'POST',
      headers: ownerHeaders(),
      body: JSON.stringify({ key: 'worker', scope: 'proj-core', value: 'claude-sonnet-4' }),
    });
    assert.equal(setScopeCore.status, 200);

    const setScopeAlt = await fetchJson(`${baseUrl}/api/settings`, {
      method: 'POST',
      headers: ownerHeaders(),
      body: JSON.stringify({ key: 'worker', scope: 'proj-alt', value: 'gpt-5' }),
    });
    assert.equal(setScopeAlt.status, 200);

    const afterSet = await fetchJson(`${baseUrl}/api/settings`, {
      headers: { Authorization: `Bearer ${OWNER_PASS}` },
    });
    const fieldsAfterSet = afterSet.body.fields as Array<Record<string, unknown>>;
    const globalWorker = fieldsAfterSet.find((f) => f.key === 'worker' && !f.scope);
    const coreWorker = fieldsAfterSet.find((f) => f.key === 'worker' && f.scope === 'proj-core');
    const altWorker = fieldsAfterSet.find((f) => f.key === 'worker' && f.scope === 'proj-alt');
    assert.equal(globalWorker?.value, 'gemini-4-neon');
    assert.equal(coreWorker?.value, 'claude-sonnet-4');
    assert.equal(altWorker?.value, 'gpt-5');
    assert.ok(coreWorker?.changed, 'expected changed metadata on scoped override');

    // Verify persisted on disk in settingsPath with isolated scoped keys
    const persistedJson = JSON.parse(fs.readFileSync(settingsPath, 'utf8')) as Record<string, unknown>;
    assert.equal(persistedJson['worker'], 'gemini-4-neon');
    assert.equal(persistedJson['worker::proj-core'], 'claude-sonnet-4');
    assert.equal(persistedJson['worker::proj-alt'], 'gpt-5');

    // 4c. value: null reverts the scoped override without touching other scopes
    const revertCore = await fetchJson(`${baseUrl}/api/settings`, {
      method: 'POST',
      headers: ownerHeaders(),
      body: JSON.stringify({ key: 'worker', scope: 'proj-core', value: null }),
    });
    assert.equal(revertCore.status, 200);
    const fieldsAfterRevert = revertCore.body.fields as Array<Record<string, unknown>>;
    assert.equal(
      fieldsAfterRevert.find((f) => f.key === 'worker' && f.scope === 'proj-core'),
      undefined,
      'reverted scoped override should be removed from fields',
    );
    assert.equal(
      fieldsAfterRevert.find((f) => f.key === 'worker' && f.scope === 'proj-alt')?.value,
      'gpt-5',
      'other scoped key must stay isolated and intact',
    );
    const persistedAfterRevert = JSON.parse(fs.readFileSync(settingsPath, 'utf8')) as Record<
      string,
      unknown
    >;
    assert.equal('worker::proj-core' in persistedAfterRevert, false);
    assert.equal(persistedAfterRevert['worker::proj-alt'], 'gpt-5');

    // 4d. Secret value and secret key rejected with 400 SECRET_NOT_ALLOWED
    const secretValRes = await fetchJson(`${baseUrl}/api/settings`, {
      method: 'POST',
      headers: ownerHeaders(),
      body: JSON.stringify({
        key: 'worker',
        value: 'sk-ant-' + 'api03-secretvalue1234567890abcdef',
      }),
    });
    assert.equal(secretValRes.status, 400);
    assert.equal(secretValRes.body.code, 'SECRET_NOT_ALLOWED');

    const secretKeyRes = await fetchJson(`${baseUrl}/api/settings`, {
      method: 'POST',
      headers: ownerHeaders(),
      body: JSON.stringify({
        key: 'provider_api_key',
        value: 'not-allowed',
      }),
    });
    assert.equal(secretKeyRes.status, 400);
    assert.equal(secretKeyRes.body.code, 'SECRET_NOT_ALLOWED');

    // 4e. Graceful 404 degradation: GET /api/chains, POST /api/ultra, GET /api/ultra -> 404 NOT_FOUND
    const chainsRes = await fetchJson(`${baseUrl}/api/chains`, {
      headers: { Authorization: `Bearer ${OWNER_PASS}` },
    });
    assert.equal(chainsRes.status, 404);
    assert.equal(chainsRes.body.code, 'NOT_FOUND');

    const ultraPostRes = await fetchJson(`${baseUrl}/api/ultra`, {
      method: 'POST',
      headers: ownerHeaders(),
      body: JSON.stringify({ goal: 'should 404' }),
    });
    assert.equal(ultraPostRes.status, 404);
    assert.equal(ultraPostRes.body.code, 'NOT_FOUND');

    const ultraGetRes = await fetchJson(`${baseUrl}/api/ultra`, {
      headers: { Authorization: `Bearer ${OWNER_PASS}` },
    });
    assert.equal(ultraGetRes.status, 404);
    assert.equal(ultraGetRes.body.code, 'NOT_FOUND');
  });

  // --------------------------------------------------------------------------
  // 5. Agent interrupt
  // --------------------------------------------------------------------------
  it('5. Retired agent menu operations leave the worker intact and interrupt accepts body.input', async () => {
    for (const [method, action] of [['GET', 'model'], ['POST', 'model'], ['POST', 'move']]) {
      const res = await fetchJson(`${baseUrl}/api/agents/worker-a/${action}`, {
        method,
        headers: ownerHeaders(),
        ...(method === 'POST' ? { body: '{}' } : {}),
      });
      assert.equal(res.status, 404);
      assert.equal(res.body.code, 'NOT_FOUND');
    }

    const interruptRes = await fetchJson(`${baseUrl}/api/agents/worker-a/interrupt`, {
      method: 'POST',
      headers: ownerHeaders(),
      body: JSON.stringify({ input: 'Stop current task and inspect metrics' }),
    });
    assert.equal(interruptRes.status, 200);
    assert.equal(interruptRes.body.ok, true);
    assert.ok(interruptRes.body.data && typeof interruptRes.body.data === 'object');
  });

  // --------------------------------------------------------------------------
  // 6. Agent rounds list & file download
  // --------------------------------------------------------------------------
  it('6. Agent rounds list returns committed rounds (retired /:roundId returns 404) and file download enforces inline vs attachment', async () => {
    // 6a. Seed a real round via KernelClient boundary.commit
    const client = new KernelClient(socketPath);
    await client.connect();
    const acq = (await client.request({
      op: 'turn.acquire',
      actorId: 'worker-a',
      turnId: 'turn-console-1',
    })) as { ok: boolean; leaseEpoch?: number };
    assert.equal(acq.ok, true);
    await client.request({
      op: 'boundary.commit',
      boundary: {
        actorId: 'worker-a',
        turnId: 'turn-console-1',
        leaseEpoch: acq.leaseEpoch,
        actualCostCents: 12,
        actorStatus: 'idle',
        messages: [
          {
            id: 'tool101',
            role: 'tool',
            kind: 'tool',
            summary: 'run_tests ok',
            tokenCount: 80,
            costCents: 4,
            meta: { tool: 'bash', verb: 'run_tests', ok: true },
          },
          {
            id: 'message102',
            role: 'assistant',
            kind: 'message',
            summary: 'All checks passed',
            tokenCount: 120,
            costCents: 8,
            meta: { to: 'user', text: 'All 42 checks passed cleanly.' },
          },
        ],
      },
    });
    await client.request({
      op: 'turn.release',
      actorId: 'worker-a',
      turnId: 'turn-console-1',
      leaseEpoch: acq.leaseEpoch,
    });
    await client.close();

    const roundsRes = await fetchJson(`${baseUrl}/api/agents/worker-a/rounds`, {
      headers: { Authorization: `Bearer ${OWNER_PASS}` },
    });
    assert.equal(roundsRes.status, 200);
    assert.equal(roundsRes.body.agent, 'worker-a');
    const rounds = roundsRes.body.rounds as Array<Record<string, unknown>>;
    assert.equal(rounds.length, 2);
    assert.ok(rounds.some((r) => r.roundId === 'tool101' && r.calls === 1));
    assert.ok(rounds.some((r) => r.roundId === 'message102' && r.tokens === 120));

    // Retired round detail route returns 404 NOT_FOUND
    const retiredDetail = await fetchJson(
      `${baseUrl}/api/agents/worker-a/rounds/turn-console-1`,
      { headers: { Authorization: `Bearer ${OWNER_PASS}` } },
    );
    assert.equal(retiredDetail.status, 404);
    assert.equal(retiredDetail.body.code, 'NOT_FOUND');

    // 6b. File upload & download: text/plain inline by default, attachment with ?download=1
    const txtContent = '你好，世界！Leaf Console contract test\n';
    const txtUpload = await fetchJson(`${baseUrl}/api/files`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${OWNER_PASS}`,
        'Content-Type': 'text/plain; charset=utf-8',
        'X-File-Name': 'report.txt',
      },
      body: txtContent,
    });
    assert.equal(txtUpload.status, 200);
    assert.equal(txtUpload.body.ok, true);
    assert.equal(txtUpload.body.mime, 'text/plain');
    const txtId = txtUpload.body.id as string;

    const txtInline = await fetch(`${baseUrl}/api/files/${encodeURIComponent(txtId)}`, {
      headers: { Authorization: `Bearer ${OWNER_PASS}` },
    });
    assert.equal(txtInline.status, 200);
    assert.equal(txtInline.headers.get('content-type'), 'text/plain; charset=utf-8');
    assert.equal(txtInline.headers.get('content-disposition'), 'inline; filename="report.txt"');
    assert.equal(txtInline.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(txtInline.headers.get('content-security-policy'), 'sandbox');
    assert.equal(await txtInline.text(), txtContent);

    const txtDownload = await fetch(
      `${baseUrl}/api/files/${encodeURIComponent(txtId)}?download=1`,
      { headers: { Authorization: `Bearer ${OWNER_PASS}` } },
    );
    assert.equal(txtDownload.status, 200);
    assert.equal(txtDownload.headers.get('content-type'), 'text/plain');
    assert.equal(
      txtDownload.headers.get('content-disposition'),
      'attachment; filename="report.txt"',
    );
    assert.equal(await txtDownload.text(), txtContent);

    // 6c. text/html forced to attachment even without ?download=1 (active MIME XSS defense)
    const htmlContent = '<!doctype html><html><body><script>alert(1)</script></body></html>';
    const htmlUpload = await fetchJson(`${baseUrl}/api/files`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${OWNER_PASS}`,
        'Content-Type': 'text/html',
        'X-File-Name': 'preview.html',
      },
      body: htmlContent,
    });
    assert.equal(htmlUpload.status, 200);
    assert.equal(htmlUpload.body.mime, 'text/html');
    const htmlId = htmlUpload.body.id as string;

    const htmlFetch = await fetch(`${baseUrl}/api/files/${encodeURIComponent(htmlId)}`, {
      headers: { Authorization: `Bearer ${OWNER_PASS}` },
    });
    assert.equal(htmlFetch.status, 200);
    assert.equal(htmlFetch.headers.get('content-type'), 'text/html');
    assert.equal(
      htmlFetch.headers.get('content-disposition'),
      'attachment; filename="preview.html"',
    );
    assert.equal(htmlFetch.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(htmlFetch.headers.get('content-security-policy'), 'sandbox');
    assert.equal(await htmlFetch.text(), htmlContent);
  });
});
