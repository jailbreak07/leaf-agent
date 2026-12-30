import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import {
  EXPIRED_TOOL_PLACEHOLDER,
  KernelServer,
  openKernelDb,
  putTrace,
  type KernelDb,
} from '../../kernel/src/index.ts';
import { scrubLiveLeafEnv } from '../../platform/src/index.ts';
import {
  GatewayServer,
  type ImAdapter,
  type ImAdapterContext,
  type ImDeliveryReceipt,
  type ImOutboundMessage,
} from '../src/index.ts';
import { fetchJson, readSseEvents } from './helpers/http.ts';

describe('@leaf/gateway E2E (RO SQLite + Kernel Unix Socket + HTTP/SSE)', () => {
  let tmpDir: string;
  let dbPath: string;
  let tracesDir: string;
  let socketPath: string;
  let kernelDb: KernelDb;
  let kernelServer: KernelServer;
  let gateway: GatewayServer;
  let baseUrl: string;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-gw-e2e-'));
    dbPath = path.join(tmpDir, 'state.db');
    tracesDir = path.join(tmpDir, 'traces');
    socketPath = path.join(tmpDir, 'kernel.sock');

    kernelDb = openKernelDb(dbPath);
    const now = Date.now();
    kernelDb.inTransaction(() => {
      kernelDb.raw
        .prepare(
          `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run('root', 'root', 'root', null, null, 'idle', 'gemini-4-neon', '.', -1, 0, now);
      kernelDb.raw
        .prepare(
          `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run('proj-core', 'worker', 'core', 'root', 'proj-core', 'idle', 'gemini-4-neon', '.', 10000, 250, now);
    });

    kernelServer = new KernelServer(kernelDb, {
      socketPath,
      groupCommitMs: 1,
      walCheckpointIntervalMs: 0,
    });
    await kernelServer.start();

    gateway = new GatewayServer({
      host: '127.0.0.1',
      port: 0,
      stateDbPath: dbPath,
      tracesDir,
      settingsPath: path.join(tmpDir, 'settings.json'),
      socketPath,
      workFileRoots: [],
      ssePollMs: 15,
      sseHeartbeatMs: 5000,
      env: { ...scrubLiveLeafEnv(process.env, [], ['FEISHU_']), LEAF_DATA_DIR: tmpDir },
    });
    const addr = await gateway.start();
    baseUrl = addr.url;
  });

  afterEach(async () => {
    await gateway.close();
    await kernelServer.close();
    kernelDb.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('supports /api/issues CRUD and strips sources on write and list projections', async () => {
    // Create issue with legacy sources field -> must be stripped
    const createRes = await fetchJson(`${baseUrl}/api/issues`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: '读写分离网关集成测试',
        body: '验证工单创建、更新与 sources 剥离',
        priority: 1,
        project: 'proj-core',
        assignee: 'proj-core',
        sources: ['tool1', 'note2'],
        meta: { stage: 'doing', sources: ['should-be-dropped'] },
      }),
    });
    assert.equal(createRes.status, 201);
    assert.equal(createRes.body.ok, true);
    const created = createRes.body.issue as Record<string, unknown>;
    assert.equal(created.id, 'I1');
    assert.deepEqual(created.sources, []);
    assert.equal((created.meta as Record<string, unknown>).sources, undefined);
    assert.equal((created.meta as Record<string, unknown>).stage, 'doing');

    // Verify SQLite issues table has NO sources column and meta has NO sources
    const cols = kernelDb.raw.prepare(`PRAGMA table_info(issues)`).all() as Array<{ name: string }>;
    assert.ok(!cols.some((c) => c.name === 'sources'));
    const rawRow = kernelDb.raw.prepare(`SELECT meta FROM issues WHERE id = 'I1'`).get() as {
      meta: string;
    };
    assert.ok(!rawRow.meta.includes('should-be-dropped'));

    // GET /api/issues list omits retired sources projection
    const listRes = await fetchJson(`${baseUrl}/api/issues?state=open&project=proj-core`);
    assert.equal(listRes.status, 200);
    const issues = listRes.body.issues as Array<Record<string, unknown>>;
    assert.equal(issues.length, 1);
    assert.equal(issues[0].sources, undefined);

    // PUT /api/issues/I1 with sources -> stripped
    const putRes = await fetchJson(`${baseUrl}/api/issues/I1`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: '读写分离网关集成测试（已更新）',
        priority: 0,
        sources: ['tool99'],
      }),
    });
    assert.equal(putRes.status, 200);
    const updated = putRes.body.issue as Record<string, unknown>;
    assert.equal(updated.priority, 0);
    assert.deepEqual(updated.sources, []);

    // POST /api/issues/I1/say
    const sayRes = await fetchJson(`${baseUrl}/api/issues/I1/say`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: '请跑一遍压测' }),
    });
    assert.equal(sayRes.status, 200);
    assert.equal(sayRes.body.ok, true);

    // GET /api/issues/I1 detail includes replies & history
    const detailRes = await fetchJson(`${baseUrl}/api/issues/I1`);
    assert.equal(detailRes.status, 200);
    assert.equal((detailRes.body.replies as unknown[]).length, 1);
    assert.ok((detailRes.body.history as unknown[]).length >= 2);
    assert.deepEqual((detailRes.body.issue as Record<string, unknown>).sources, []);

    // POST /api/issues/I1/close & reopen
    const closeRes = await fetchJson(`${baseUrl}/api/issues/I1/close`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reason: 'done' }),
    });
    assert.equal(closeRes.status, 200);
    assert.equal((closeRes.body.issue as Record<string, unknown>).status, 'done');

    const reopenRes = await fetchJson(`${baseUrl}/api/issues/I1/reopen`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(reopenRes.status, 200);
    assert.equal((reopenRes.body.issue as Record<string, unknown>).status, 'todo');
  });

  it('serves /api/bootstrap, /api/sync pagination, and /api/sync/stream SSE Last-Event-ID catch-up', async () => {
    // Create 3 issues through gateway write path
    for (let i = 1; i <= 3; i += 1) {
      const r = await fetchJson(`${baseUrl}/api/issues`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: `Issue #${i}`, project: 'proj-core' }),
      });
      assert.equal(r.status, 201);
    }

    // Bootstrap
    const boot = await fetchJson(`${baseUrl}/api/bootstrap`);
    assert.equal(boot.status, 200);
    assert.equal((boot.body.openIssues as unknown[]).length, 3);
    assert.equal(boot.body.seq, 3);

    // Sync pagination
    const sync1 = await fetchJson(`${baseUrl}/api/sync?since=0&limit=2`);
    assert.equal(sync1.status, 200);
    assert.equal((sync1.body.actions as unknown[]).length, 2);
    assert.equal(sync1.body.hasMore, true);

    const sync2 = await fetchJson(`${baseUrl}/api/sync?since=${sync1.body.seq}&limit=2`);
    assert.equal(sync2.status, 200);
    assert.equal((sync2.body.actions as unknown[]).length, 1);
    assert.equal(sync2.body.hasMore, false);

    // SSE stream: connect with Last-Event-ID: 1 -> immediately catches up seq 2 & 3, then receives live seq 4
    const ssePromise = readSseEvents(`${baseUrl}/api/sync/stream?since=0`, {
      headers: { 'Last-Event-ID': '1' },
      count: 3,
      timeoutMs: 4000,
    });

    // Give SSE a moment to flush 2 & 3, then write #4 live
    await new Promise((r) => setTimeout(r, 40));
    const r4 = await fetchJson(`${baseUrl}/api/issues`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Issue #4 live SSE', project: 'proj-core' }),
    });
    assert.equal(r4.status, 201);

    const events = await ssePromise;
    assert.deepEqual(
      events.map((e) => e.id),
      ['2', '3', '4'],
    );
    assert.equal(events[0].event, 'sync');
  });

  it('serves /api/record/toolN live CAS decompression and silent HTTP 200 expired placeholder', async () => {
    const now = Date.now();
    putTrace(kernelDb, tracesDir, 'tool501', 'alpha\nbeta\ngamma', {
      retentionDays: 14,
      now,
    });
    putTrace(kernelDb, tracesDir, 'tool502', 'old data', {
      expiresAt: now - 5000,
      now: now - 10_000,
    });

    const liveRes = await fetchJson(`${baseUrl}/api/record/tool501`);
    assert.equal(liveRes.status, 200);
    assert.equal(liveRes.body.expired, false);
    assert.equal(liveRes.body.text, 'alpha\nbeta\ngamma');

    const lineRes = await fetchJson(`${baseUrl}/api/record/tool501?lines=2-2`);
    assert.equal(lineRes.status, 200);
    assert.equal(lineRes.body.text, 'beta');

    // Expired toolN -> HTTP 200 silent placeholder
    const expRes = await fetchJson(`${baseUrl}/api/record/tool502`);
    assert.equal(expRes.status, 200);
    assert.equal(expRes.body.expired, true);
    assert.equal(expRes.body.text, EXPIRED_TOOL_PLACEHOLDER);

    // Purged/missing toolN -> HTTP 200 silent placeholder
    const purgedRes = await fetchJson(`${baseUrl}/api/record/tool99999`);
    assert.equal(purgedRes.status, 200);
    assert.equal(purgedRes.body.expired, true);
    assert.equal(purgedRes.body.text, EXPIRED_TOOL_PLACEHOLDER);
  });

  it('supports /api/search CJK, /api/overview, /api/settings, /api/agents, and /healthz', async () => {
    await fetchJson(`${baseUrl}/api/issues`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: '高并发压测与只读缓存优化',
        body: '三千五百张工单检索延迟低于十六毫秒',
        project: 'proj-core',
      }),
    });

    const s1 = await fetchJson(`${baseUrl}/api/search?q=${encodeURIComponent('只读缓存')}`);
    assert.equal(s1.status, 200);
    assert.equal((s1.body.hits as unknown[]).length, 1);

    const s2 = await fetchJson(`${baseUrl}/api/search?q=${encodeURIComponent('压测')}`);
    assert.equal(s2.status, 200);
    assert.equal((s2.body.hits as unknown[]).length, 1);

    const ov = await fetchJson(`${baseUrl}/api/overview`);
    assert.equal(ov.status, 404);

    const setRes = await fetchJson(`${baseUrl}/api/settings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key: 'theme', value: 'dark' }),
    });
    assert.equal(setRes.status, 200);
    const getSet = await fetchJson(`${baseUrl}/api/settings`);
    assert.equal((getSet.body.settings as Record<string, unknown>).theme, 'dark');

    const agents = await fetchJson(`${baseUrl}/api/agents?project=proj-core`);
    assert.equal(agents.status, 200);
    assert.equal((agents.body.agents as unknown[]).length, 1);

    const health = await fetchJson(`${baseUrl}/healthz`);
    assert.equal(health.status, 200);
    assert.equal(health.body.ok, true);
  });

  it('enforces session auth and the unified error contract', async () => {
    const secured = new GatewayServer({
      host: '127.0.0.1',
      port: 0,
      stateDbPath: dbPath,
      tracesDir,
      settingsPath: path.join(tmpDir, 'settings.json'),
      socketPath,
      authPassphrase: 'owner-secret-pass',
      editorToken: 'editor-tok-123',
      requireAuth: true,
      env: { ...scrubLiveLeafEnv(process.env, [], ['FEISHU_']), LEAF_DATA_DIR: tmpDir },
    });
    const addr = await secured.start();

    try {
      // Unauthenticated read -> 401 { ok: false, error, code: 'signin' }
      const unauth = await fetchJson(`${addr.url}/api/bootstrap`);
      assert.equal(unauth.status, 401);
      assert.equal(unauth.body.ok, false);
      assert.equal(unauth.body.code, 'signin');

      // Login with owner passphrase -> cookie
      const login = await fetchJson(`${addr.url}/api/session`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ passphrase: 'owner-secret-pass' }),
      });
      assert.equal(login.status, 200);
      const cookie = login.headers.get('set-cookie')?.split(';')[0] ?? '';
      assert.ok(cookie.startsWith('leaf_session='));

      // Browser-authenticated (Cookie) issue mutations require x-leaf-db-epoch from /api/bootstrap
      const boot = await fetchJson(`${addr.url}/api/bootstrap`, {
        headers: { Cookie: cookie },
      });
      assert.equal(boot.status, 200);
      const dbEpoch = boot.body.dbEpoch as string;
      assert.equal(typeof dbEpoch, 'string');
      assert.ok(dbEpoch.length > 0);

      const missingEpochCreate = await fetchJson(`${addr.url}/api/issues`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ title: 'Missing epoch browser mutation' }),
      });
      assert.equal(missingEpochCreate.status, 409);
      assert.equal(missingEpochCreate.body.code, 'DB_EPOCH_MISMATCH');

      // Create issue with owner cookie + workspace dbEpoch
      const created = await fetchJson(`${addr.url}/api/issues`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie, 'x-leaf-db-epoch': dbEpoch },
        body: JSON.stringify({ title: 'Approval gated issue' }),
      });
      assert.equal(created.status, 201);

      // Business approval route /api/issues/:id/approve is retired (404).
      const retiredApprove = await fetchJson(`${addr.url}/api/issues/I1/approve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ text: 'retired route' }),
      });
      assert.equal(retiredApprove.status, 404);

      // Owner cookie succeeds on ordinary issue reply (/say) when carrying workspace dbEpoch
      const ownerSay = await fetchJson(`${addr.url}/api/issues/I1/say`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie, 'x-leaf-db-epoch': dbEpoch },
        body: JSON.stringify({ text: 'approved by owner via conversation' }),
      });
      assert.equal(ownerSay.status, 200);
    } finally {
      await secured.close();
    }
  });

  it('supports Console login contract (POST /api/session returns key + token, x-session-key/x-token headers, and authenticated /api/bootstrap & /api/sync/stream)', async () => {
    const secured = new GatewayServer({
      host: '127.0.0.1',
      port: 0,
      stateDbPath: dbPath,
      tracesDir,
      settingsPath: path.join(tmpDir, 'settings.json'),
      socketPath,
      authPassphrase: 'owner-secret-pass',
      editorToken: 'editor-tok-123',
      requireAuth: true,
      env: { ...scrubLiveLeafEnv(process.env, [], ['FEISHU_']), LEAF_DATA_DIR: tmpDir },
    });
    const addr = await secured.start();

    try {
      // Unauthenticated /api/bootstrap and /api/sync/stream -> 401 signin
      const unauthBoot = await fetchJson(`${addr.url}/api/bootstrap`);
      assert.equal(unauthBoot.status, 401);
      assert.equal(unauthBoot.body.code, 'signin');

      const unauthStream = await fetch(`${addr.url}/api/sync/stream?since=0`);
      assert.equal(unauthStream.status, 401);
      await unauthStream.body?.cancel();

      // Console POST /api/session -> returns both `key` and `token` plus Set-Cookie
      const login = await fetchJson(`${addr.url}/api/session`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ passphrase: 'owner-secret-pass' }),
      });
      assert.equal(login.status, 200);
      assert.equal(login.body.ok, true);
      assert.equal(typeof login.body.key, 'string');
      assert.ok((login.body.key as string).length > 0);
      assert.equal(login.body.key, login.body.token);
      const cookie = login.headers.get('set-cookie')?.split(';')[0] ?? '';
      assert.ok(cookie.startsWith('leaf_session='));

      // Authenticate /api/bootstrap via x-session-key alone
      const bootBySessionKey = await fetchJson(`${addr.url}/api/bootstrap`, {
        headers: { 'x-session-key': login.body.key as string },
      });
      assert.equal(bootBySessionKey.status, 200);
      assert.ok(Array.isArray(bootBySessionKey.body.openIssues));

      // Authenticate /api/bootstrap via x-token (opening URL token)
      const bootByXToken = await fetchJson(`${addr.url}/api/bootstrap`, {
        headers: { 'x-token': 'editor-tok-123' },
      });
      assert.equal(bootByXToken.status, 200);

      // Mixed headers: carrying multiple auth headers in one request fails closed with 401 (F-01)
      const bootMixed = await fetchJson(`${addr.url}/api/bootstrap`, {
        headers: {
          'x-token': 'stale-opening-token',
          'x-session-key': login.body.key as string,
        },
      });
      assert.equal(bootMixed.status, 401);

      // GET /api/session recognizes x-session-key as signedIn
      const inspectByKey = await fetchJson(`${addr.url}/api/session`, {
        headers: { 'x-session-key': login.body.key as string },
      });
      assert.equal(inspectByKey.status, 200);
      assert.equal(inspectByKey.body.signedIn, true);
      assert.equal(inspectByKey.body.role, 'owner');

      // EventSource /api/sync/stream succeeds with session cookie set by POST /api/session
      const ac = new AbortController();
      const sseRes = await fetch(`${addr.url}/api/sync/stream?since=0`, {
        headers: { Cookie: cookie },
        signal: ac.signal,
      });
      assert.equal(sseRes.status, 200);
      assert.ok(sseRes.headers.get('content-type')?.includes('text/event-stream'));
      const reader = sseRes.body!.getReader();
      const firstChunk = await reader.read();
      const text = new TextDecoder().decode(firstChunk.value);
      assert.ok(text.includes(': connected seq='), `Expected SSE connected comment, got: ${text}`);
      ac.abort();
      await reader.cancel().catch(() => {});
    } finally {
      await secured.close();
    }
  });

  it('routes external IM adapter inbound/outbound transparently via ImAdapterRegistry', async () => {
    const sent: ImOutboundMessage[] = [];
    const capture: { value?: ImAdapterContext } = {};

    const feishuStub: ImAdapter = {
      channel: 'feishu',
      displayName: 'Feishu Stub',
      async start(ctx) {
        capture.value = ctx;
      },
      async stop() {},
      async send(msg): Promise<ImDeliveryReceipt> {
        sent.push(msg);
        return {
          ok: true,
          channel: 'feishu',
          externalMessageId: `om_${sent.length}`,
          deliveredAt: Date.now(),
        };
      },
      health() {
        return { channel: 'feishu', status: 'ready' };
      },
    };

    gateway.adapters.register(feishuStub);
    await gateway.adapters.startAll();
    assert.ok(capture.value);

    // Seed target issue I1 so GatewayServer's store-backed ImAdapterRegistry binds inbound issue_say to existing I1
    const seededIssue = await fetchJson(`${baseUrl}/api/issues`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: '外部 IM 适配器路由工单',
        project: 'proj-core',
        assignee: 'proj-core',
      }),
    });
    assert.equal(seededIssue.status, 201);
    assert.equal((seededIssue.body.issue as { id: string }).id, 'I1');

    const inboundRes = await capture.value.onInbound({
      channel: 'feishu',
      externalMessageId: 'msg-feishu-001',
      conversationId: 'oc_chat_1',
      senderId: 'ou_owner',
      senderName: 'Owner',
      text: '同步一下进度',
      receivedAt: Date.now(),
      routeHint: { targetActorId: 'proj-core', issueId: 'I1' },
    });
    assert.ok(inboundRes.inboxSeq >= 1);

    // Verify inbox row landed in state.db via leaf-kernel without vendor schema leak
    const row = kernelDb.raw
      .prepare(`SELECT target_actor_id, sender_id, kind, ref_id, payload FROM inbox WHERE seq = ?`)
      .get(inboundRes.inboxSeq) as {
      target_actor_id: string;
      sender_id: string;
      kind: string;
      ref_id: string | null;
      payload: string;
    };
    assert.equal(row.target_actor_id, 'proj-core');
    assert.equal(row.sender_id, 'im:local:feishu:ou_owner');
    assert.equal(row.kind, 'issue_say');
    assert.equal(row.ref_id, 'I1');
    assert.equal(JSON.parse(row.payload).text, '同步一下进度');

    // Non-existent issueHint is downgraded to user_message (ref_id = null) rather than orphan issue_say
    const missingIssueInbound = await capture.value.onInbound({
      channel: 'feishu',
      externalMessageId: 'msg-feishu-002',
      conversationId: 'oc_chat_1',
      senderId: 'ou_owner',
      senderName: 'Owner',
      text: '过期工单号引用',
      receivedAt: Date.now(),
      routeHint: { targetActorId: 'proj-core', issueId: 'I999' },
    });
    const missingRow = kernelDb.raw
      .prepare(`SELECT target_actor_id, kind, ref_id FROM inbox WHERE seq = ?`)
      .get(missingIssueInbound.inboxSeq) as {
      target_actor_id: string;
      kind: string;
      ref_id: string | null;
    };
    assert.equal(missingRow.target_actor_id, 'proj-core');
    assert.equal(missingRow.kind, 'user_message');
    assert.equal(missingRow.ref_id, null);

    const receipt = await gateway.adapters.sendOutbound({
      channel: 'feishu',
      conversationId: 'oc_chat_1',
      text: '已完成压测',
    });
    assert.equal(receipt.ok, true);
    assert.equal(sent.length, 1);
  });

  it('serves Console conversation feed (/api/feed, POST /api/say) and deliverables/work-file with security guards', async () => {
    const workRoot = path.join(tmpDir, 'work-root');
    const projDir = path.join(workRoot, 'demo-proj');
    fs.mkdirSync(projDir, { recursive: true });

    const mdPath = path.join(projDir, 'report.md');
    fs.writeFileSync(
      mdPath,
      '# Demo Report\n\nResult OK.\nLeak test: sk-' + '1234567890abcdefghijklmnop\n',
      'utf8',
    );
    const htmlPath = path.join(projDir, 'dashboard.html');
    fs.writeFileSync(
      htmlPath,
      '<!doctype html><html><head><title>Dash</title></head><body><script src="app.js"></script></body></html>',
      'utf8',
    );
    fs.writeFileSync(path.join(projDir, 'app.js'), 'console.log("ok");', 'utf8');
    fs.writeFileSync(path.join(projDir, '.env'), 'SECRET=123', 'utf8');
    const outsideFile = path.join(tmpDir, 'outside.txt');
    fs.writeFileSync(outsideFile, 'outside-secret', 'utf8');

    const gw = new GatewayServer({
      host: '127.0.0.1',
      port: 0,
      stateDbPath: dbPath,
      tracesDir,
      settingsPath: path.join(tmpDir, 'settings.json'),
      socketPath,
      requireAuth: false,
      workFileRoots: [workRoot],
      env: { ...scrubLiveLeafEnv(process.env, [], ['FEISHU_']), LEAF_DATA_DIR: tmpDir },
    });
    const addr = await gw.start();

    try {
      // Seed an issue referencing both report.md and dashboard.html
      const issueRes = await fetchJson(`${addr.url}/api/issues`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: 'Deliverable test issue',
          body: `See [[${mdPath}]] and [[${htmlPath}]]`,
          project: 'proj-core',
        }),
      });
      assert.equal(issueRes.status, 201);
      const issueId = (issueRes.body.issue as { id: string }).id;

      // Seed internal agent-to-agent message (must NOT appear in user-facing feed)
      await gateway.bridge.postInbox({
        targetActorId: 'proj-core',
        senderId: 'agent1',
        kind: 'message',
        payload: { text: 'internal agent chatter' },
      });

      // User says something via POST /api/say -> returns string input ref `inbox:<seq>`
      const sayRes = await fetchJson(`${addr.url}/api/say`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: '帮我看下报告' }),
      });
      assert.equal(sayRes.status, 200);
      assert.equal(typeof sayRes.body.input, 'string');
      assert.ok((sayRes.body.input as string).startsWith('inbox:'));

      // Agent replies to user with a file link
      const replyPost = await gateway.bridge.postInbox({
        targetActorId: 'user',
        senderId: 'agent1',
        kind: 'message',
        payload: { text: `已整理好报告：[[${mdPath}]]` },
      });

      // 1 & 2. /api/feed returns real feed (user + report, no internal chatter) + history pagination
      const feedInit = await fetchJson(`${addr.url}/api/feed`);
      assert.equal(feedInit.status, 200);
      assert.equal(typeof feedInit.body.at, 'number');
      const graphFeed = feedInit.body.feed as Array<{
        kind: string;
        text: string;
        ref: string;
        seq: number;
        files?: Array<{ path: string; format: string }>;
      }>;
      assert.equal(graphFeed.length, 2);
      assert.equal(graphFeed[0].kind, 'user');
      assert.equal(graphFeed[0].text, '帮我看下报告');
      assert.equal(graphFeed[1].kind, 'report');
      assert.equal(graphFeed[1].ref, `inbox:${replyPost.inboxSeq}`);
      assert.equal(graphFeed[1].files?.[0]?.path, mdPath);

      const feedHist = await fetchJson(
        `${addr.url}/api/feed?before=${graphFeed[1].seq}&limit=10`,
      );
      assert.equal(feedHist.status, 200);
      assert.equal('at' in feedHist.body, false, 'History page must not carry `at`');
      assert.equal((feedHist.body.feed as Array<{ ref: string }>).length, 1);
      assert.equal((feedHist.body.feed as Array<{ ref: string }>)[0].ref, graphFeed[0].ref);

      // 3. /api/work-file reads real file, remaps legacy macOS path, masks secrets, blocks .env & outside root
      const wfRes = await fetchJson(
        `${addr.url}/api/work-file?path=${encodeURIComponent(mdPath)}`,
      );
      assert.equal(wfRes.status, 200);
      assert.equal(wfRes.body.kind, 'markdown');
      assert.ok((wfRes.body.text as string).includes('# Demo Report'));
      assert.ok((wfRes.body.text as string).includes('[redacted openai-key]'));
      assert.ok(!(wfRes.body.text as string).includes('sk-1234567890'));

      const legacyMacPath = `/Users/mac/LeafAgent/projects/demo-proj/report.md`;
      const wfRemap = await fetchJson(
        `${addr.url}/api/work-file?path=${encodeURIComponent(legacyMacPath)}`,
      );
      assert.equal(wfRemap.status, 200);
      assert.equal(wfRemap.body.name, 'report.md');

      const wfEnv = await fetchJson(
        `${addr.url}/api/work-file?path=${encodeURIComponent(path.join(projDir, '.env'))}`,
      );
      assert.equal(wfEnv.status, 403);

      const wfOut = await fetchJson(
        `${addr.url}/api/work-file?path=${encodeURIComponent(outsideFile)}`,
      );
      assert.equal(wfOut.status, 403);

      // 5. /api/deliverables/:path/:v, /page, /raw, /page/:cap/:rel, and /api/files/:msg/:n
      const delivMeta = await fetchJson(
        `${addr.url}/api/deliverables/${encodeURIComponent(mdPath)}/1`,
      );
      assert.equal(delivMeta.status, 200);
      assert.equal(delivMeta.body.format, 'md');
      assert.ok((delivMeta.body.text as string).includes('# Demo Report'));

      const htmlPageRes = await fetch(
        `${addr.url}/api/deliverables/${encodeURIComponent(htmlPath)}/1/page`,
      );
      assert.equal(htmlPageRes.status, 200);
      const htmlText = await htmlPageRes.text();
      const baseMatch = /<base href="([^"]+)">/.exec(htmlText);
      assert.ok(baseMatch, 'Expected injected <base href="..."> in HTML deliverable page');

      const assetRes = await fetch(`${addr.url}${baseMatch[1]}app.js`);
      assert.equal(assetRes.status, 200);
      assert.equal(await assetRes.text(), 'console.log("ok");');

      const forgedAssetRes = await fetch(
        `${addr.url}/api/deliverables/${encodeURIComponent(htmlPath)}/1/page/00000000000000000000000000000000/app.js`,
      );
      assert.equal(forgedAssetRes.status, 403);

      const msgFileRes = await fetchJson(
        `${addr.url}/api/files/${encodeURIComponent(`body:${issueId}`)}/0`,
      );
      assert.equal(msgFileRes.status, 404);
    } finally {
      await gw.close();
    }
  });

  it('Wave 7 P0-1 & P1-1: /api/feed omits retired v1 issues projection and /api/ultra returns 404', async () => {
    const bigBody = `${'Detail paragraph. '.repeat(200)} [[~/deliver/slim-test.md]]`;
    const created = await fetchJson(`${baseUrl}/api/issues`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: 'User-assigned issue for bootDelta parity',
        body: bigBody,
        priority: 1,
      }),
    });
    assert.equal(created.status, 201);

    const feedRes = await fetchJson(`${baseUrl}/api/feed?limit=50`);
    assert.equal(feedRes.status, 200);
    assert.deepEqual(feedRes.body.issues, []);

    // GET and POST /api/ultra are retired and both return 404
    const ultraGet = await fetchJson(`${baseUrl}/api/ultra`);
    assert.equal(ultraGet.status, 404);
    assert.equal(ultraGet.body.code, 'NOT_FOUND');

    const ultraPost = await fetchJson(`${baseUrl}/api/ultra`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(ultraPost.status, 404);
    assert.equal(ultraPost.body.code, 'NOT_FOUND');
  });

  it('supports assignee_id when transitioning or reopening an unassigned issue to doing', async () => {
    const createRes = await fetchJson(`${baseUrl}/api/issues`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: '先记下来的无负责人待办', priority: 2, assignee: null }),
    });
    assert.equal(createRes.status, 201);
    const issueId = (createRes.body.issue as Record<string, unknown>).id as string;
    assert.equal((createRes.body.issue as Record<string, unknown>).assignee_id ?? null, null);

    // PATCH to doing with assignee_id succeeds
    const patchRes = await fetchJson(`${baseUrl}/api/issues/${issueId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'doing', defer_until: null, stage: null, assignee_id: 'root' }),
    });
    assert.equal(patchRes.status, 200);
    assert.equal((patchRes.body.issue as Record<string, unknown>).status, 'doing');
    assert.equal((patchRes.body.issue as Record<string, unknown>).assignee_id, 'root');

    // Create a second unassigned issue, close it, then reopen directly to doing
    const createRes2 = await fetchJson(`${baseUrl}/api/issues`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: '关闭后重开到进行中的无负责人待办', priority: 2, assignee: null }),
    });
    assert.equal(createRes2.status, 201);
    const issueId2 = (createRes2.body.issue as Record<string, unknown>).id as string;

    const closeRes = await fetchJson(`${baseUrl}/api/issues/${issueId2}/close`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reason: 'done' }),
    });
    assert.equal(closeRes.status, 200);

    // Reopen without assignee_id -> 400 BAD_REQUEST
    const badReopen = await fetchJson(`${baseUrl}/api/issues/${issueId2}/reopen`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'doing' }),
    });
    assert.equal(badReopen.status, 400);

    // Reopen with assignee_id -> 200 OK
    const goodReopen = await fetchJson(`${baseUrl}/api/issues/${issueId2}/reopen`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'doing', assignee_id: 'root' }),
    });
    assert.equal(goodReopen.status, 200);
    assert.equal((goodReopen.body.issue as Record<string, unknown>).status, 'doing');
    assert.equal((goodReopen.body.issue as Record<string, unknown>).assignee_id, 'root');
  });
});
