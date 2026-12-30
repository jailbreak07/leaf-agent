import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, it, test } from 'node:test';
import {
  UNREAD_CUTOVER_KEY,
  KernelClient,
  KernelServer,
  openKernelDb,
  type KernelDb,
  type WakeupEvent,
} from '../../kernel/src/index.ts';
import { runFixtureTurn } from '../../runner/test/helpers/mock-turn.ts';
import { runTurnLoop } from '../../runner/src/runner-loop.ts';
import {
  INBOX_SEQ_BASE,
  ReadOnlyStoreContext,
  mapInboxFeedRow,
  normalizeInboxSeq,
} from '../../store/src/index.ts';
import { GatewayRoStore, GatewayServer, startGateway } from '../src/index.ts';
import { seedDefaultActors } from './helpers/fixtures.ts';
import { fetchJson, postJson, readSseEvents } from './helpers/http.ts';
import { startGatewayStack } from './helpers/stack.ts';


describe('Gateway routes, Kernel bridge, and Bootstrap/Detail/SSE projections', () => {
  let tmpDir: string;
  let dbPath: string;
  let tracesDir: string;
  let socketPath: string;
  let kernelDb: KernelDb;
  let kernelServer: KernelServer;
  let kernelClient: KernelClient;
  let gateway: GatewayServer;
  let baseUrl: string;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-gw-i3573-'));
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
        .run('root', 'root', 'Leaf Root', null, null, 'idle', 'claude-opus-4-6', '/ws', -1, 0, now);
      kernelDb.raw
        .prepare(
          `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run('proj1', 'worker', 'Project One', 'root', 'proj1', 'running', 'claude-sonnet-4-6', '/ws/p1', 5000, 0, now);
    });

    kernelServer = new KernelServer(kernelDb, {
      socketPath,
      groupCommitMs: 1,
      walCheckpointIntervalMs: 0,
    });
    await kernelServer.start();

    kernelClient = new KernelClient(socketPath);
    await kernelClient.connect();

    gateway = new GatewayServer({
      host: '127.0.0.1',
      port: 0,
      stateDbPath: dbPath,
      tracesDir,
      socketPath,
      ssePollMs: 15,
      sseHeartbeatMs: 60_000,
      buildId: 'leaf-vnext@i3573',
    });
    const addr = await gateway.start();
    baseUrl = addr.url;
  });

  afterEach(async () => {
    if (kernelClient) await kernelClient.close().catch(() => {});
    if (gateway) await gateway.close();
    if (kernelServer) await kernelServer.close();
    if (kernelDb) kernelDb.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('hydrates ownerSignal, notifyAt, latestUnreadSeq, lastReadSeq, manualUnread, tabSeenAt, seenAt, signal, and deliverable updatedAt cutover across bootstrap, list, detail, and SSE', async () => {
    const cutoverRow = kernelDb.raw
      .prepare(`SELECT val FROM kernel_meta WHERE key = ? LIMIT 1`)
      .get(UNREAD_CUTOVER_KEY) as { val: string };
    const cutoverAt = Number(cutoverRow.val);
    assert.ok(cutoverAt > 0, 'i3573_unread_cutover_at must be initialized');

    // 1. Create issue with ownerSignal='notify' and two embedded artifacts on disk
    const deliverDir = path.join(tmpDir, 'deliver');
    fs.mkdirSync(deliverDir, { recursive: true });
    const oldSpecPath = path.join(deliverDir, 'old-spec.md');
    const newSpecPath = path.join(deliverDir, 'new-spec.md');
    fs.writeFileSync(oldSpecPath, '# Old Spec\n', 'utf8');
    fs.writeFileSync(newSpecPath, '# New Spec\n', 'utf8');

    const createRes = await fetchJson(`${baseUrl}/api/issues`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: 'I701',
        num: 701,
        title: 'Design doc review',
        body: `Old spec: ![[${oldSpecPath}]]\nNew spec: ![[${newSpecPath}]]`,
        project: 'proj1',
        assignee: 'proj1',
      }),
    });
    assert.equal(createRes.status, 201);
    assert.ok(Number(createRes.body.seq) > 0);

    // Seed legacy meta.popOpen directly in SQLite to verify Gateway ignores it without crashing or projecting popOpen
    kernelDb.raw
      .prepare(`UPDATE issues SET meta = json_set(meta, '$.popOpen', json(?)) WHERE id = 'I701'`)
      .run(JSON.stringify({ target: newSpecPath, seq: 1 }));

    // Backdate old-spec deliverable strictly before cutover, keep new-spec at/after cutover
    const oldAt = cutoverAt - 60_000;
    const newAt = cutoverAt + 5_000;
    kernelDb.raw
      .prepare(`UPDATE deliverables SET at = ? WHERE source_kind = 'issue' AND source_id = 'I701' AND file_path = ?`)
      .run(oldAt, oldSpecPath);
    kernelDb.raw
      .prepare(`UPDATE deliverables SET at = ? WHERE source_kind = 'issue' AND source_id = 'I701' AND file_path = ?`)
      .run(newAt, newSpecPath);

    // 2. Agent posts one quiet reply and one notify reply to user on I701
    const quietPosted = (await kernelClient.request({
      op: 'inbox.post',
      message: {
        targetActorId: 'user',
        senderId: 'proj1',
        kind: 'issue_say',
        refId: 'I701',
        ownerSignal: 'quiet',
        payload: { text: 'Background telemetry note' },
      },
    })) as { inboxSeq: number; syncSeq: number };
    const notifyPosted = (await kernelClient.request({
      op: 'inbox.post',
      message: {
        targetActorId: 'user',
        senderId: 'proj1',
        kind: 'issue_say',
        refId: 'I701',
        ownerSignal: 'notify',
        payload: { text: 'Ready for your look!' },
      },
    })) as { inboxSeq: number; syncSeq: number };

    // 3. Verify GET /api/bootstrap batched projection
    const bootRes = await fetchJson(`${baseUrl}/api/bootstrap`);
    assert.equal(bootRes.status, 200);
    assert.equal(bootRes.body.unreadCutoverAt, cutoverAt);

    const openIssues = bootRes.body.openIssues as Array<Record<string, unknown>>;
    const i701Boot = openIssues.find((i) => i.id === 'I701');
    assert.ok(i701Boot, 'I701 must appear in /api/bootstrap');
    assert.equal(i701Boot.ownerSignal, 'notify');
    assert.ok(typeof i701Boot.notifyAt === 'number' && (i701Boot.notifyAt as number) > 0);
    assert.equal(i701Boot.latestUnreadSeq, notifyPosted.inboxSeq);
    assert.equal(i701Boot.lastReadSeq, 0);
    assert.equal(i701Boot.lastReadAt, 0);
    assert.equal(i701Boot.manualUnread, false);
    assert.equal(i701Boot.popOpen, undefined);
    assert.equal((i701Boot.meta as Record<string, unknown>).popOpen, undefined);
    assert.equal(i701Boot.popConsumedSeq, undefined);
    assert.deepEqual(i701Boot.tabSeenAt, {});

    // Verify deliverable updatedAt cutover filtering on artifactTabs
    const bootTabs = i701Boot.artifactTabs as Array<Record<string, unknown>>;
    const oldBootTab = bootTabs.find((t) => t.path === oldSpecPath);
    const newBootTab = bootTabs.find((t) => t.path === newSpecPath);
    assert.ok(oldBootTab && newBootTab);
    assert.equal(oldBootTab.updatedAt, undefined, 'pre-cutover deliverable must omit updatedAt');
    assert.equal(newBootTab.updatedAt, newAt, 'post-cutover deliverable must expose updatedAt');

    // Verify seenAt & signal on recentMessages in /api/bootstrap
    const recentMsgs = bootRes.body.recentMessages as Array<Record<string, unknown>>;
    const quietMsg = recentMsgs.find((m) => m.id === `inbox:${quietPosted.inboxSeq}`);
    const notifyMsg = recentMsgs.find((m) => m.id === `inbox:${notifyPosted.inboxSeq}`);
    assert.ok(quietMsg, 'quiet message should be in recentMessages');
    assert.equal(quietMsg.signal, 'quiet');
    assert.ok(typeof quietMsg.seenAt === 'number' && (quietMsg.seenAt as number) > 0, 'quiet reply must already be seen');
    assert.ok(notifyMsg, 'notify message should be in recentMessages');
    assert.equal(notifyMsg.signal, 'notify');
    assert.equal(notifyMsg.seenAt, null, 'unread notify reply must have seenAt = null');

    // 4. Verify GET /api/issues (list) and GET /api/issues/I701 (detail)
    const listRes = await fetchJson(`${baseUrl}/api/issues`);
    assert.equal(listRes.status, 200);
    const listI701 = (listRes.body.issues as Array<Record<string, unknown>>).find((i) => i.id === 'I701');
    assert.ok(listI701);
    assert.equal(listI701.ownerSignal, 'notify');
    assert.equal(listI701.latestUnreadSeq, notifyPosted.inboxSeq);
    assert.equal(listI701.popOpen, undefined);

    const detailRes = await fetchJson(`${baseUrl}/api/issues/I701`);
    assert.equal(detailRes.status, 200);
    assert.equal(detailRes.body.ownerSignal, 'notify');
    assert.equal(detailRes.body.latestUnreadSeq, notifyPosted.inboxSeq);
    assert.equal(detailRes.body.popOpen, undefined);
    const detailTabs = detailRes.body.artifactTabs as Array<Record<string, unknown>>;
    assert.equal(detailTabs.find((t) => t.path === oldSpecPath)?.updatedAt, undefined);
    assert.equal(detailTabs.find((t) => t.path === newSpecPath)?.updatedAt, newAt);
    const detailReplies = detailRes.body.replies as Array<Record<string, unknown>>;
    const detailQuiet = detailReplies.find((r) => r.seq === quietPosted.inboxSeq);
    const detailNotify = detailReplies.find((r) => r.seq === notifyPosted.inboxSeq);
    assert.equal(detailQuiet?.signal, 'quiet');
    assert.ok(typeof detailQuiet?.seenAt === 'number');
    assert.equal(detailNotify?.signal, 'notify');
    assert.equal(detailNotify?.seenAt, null);

    // 5. Verify SSE /api/sync/stream pushes live issue_owner_state updates across tabs/devices
    const beforeReadSeq = Number(bootRes.body.seq);
    const readAt = Date.now();
    const tabSeenTs = newAt + 100;
    const ssePromise = readSseEvents(`${baseUrl}/api/sync/stream?since=${beforeReadSeq}`, {
      count: 1,
      timeoutMs: 4000,
      predicate: (ev) => ev.event === 'sync' && ev.data.entityType === 'issue' && ev.data.entityId === 'I701',
      onConnected: () => {
        void fetchJson(`${baseUrl}/api/issues/I701/read`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            lastReadSeq: notifyPosted.inboxSeq,
            lastReadAt: readAt,
            tabSeen: { 'path:/ws/deliver/new-spec.md': tabSeenTs },
          }),
        });
      },
    });

    const sseEvents = await ssePromise;
    assert.equal(sseEvents.length, 1);
    const syncPayload = sseEvents[0]!.data.payload as Record<string, unknown>;
    assert.equal(sseEvents[0]!.data.op, 'upsert');
    assert.equal(syncPayload.id, 'I701');
    assert.equal(syncPayload.lastReadSeq, notifyPosted.inboxSeq);
    assert.equal(syncPayload.lastReadAt, readAt);
    assert.equal(syncPayload.latestUnreadSeq, 0);
    assert.equal(syncPayload.manualUnread, false);
    assert.deepEqual(syncPayload.tabSeenAt, { 'path:/ws/deliver/new-spec.md': tabSeenTs });

    // Confirm detail cache invalidated & reflects seenAt + owner state immediately
    const detailAfterRead = await fetchJson(`${baseUrl}/api/issues/I701`);
    assert.equal(detailAfterRead.status, 200);
    assert.equal(detailAfterRead.body.lastReadSeq, notifyPosted.inboxSeq);
    assert.equal(detailAfterRead.body.latestUnreadSeq, 0);
    const notifyAfterRead = (detailAfterRead.body.replies as Array<Record<string, unknown>>).find(
      (r) => r.seq === notifyPosted.inboxSeq,
    );
    assert.ok(typeof notifyAfterRead?.seenAt === 'number' && (notifyAfterRead.seenAt as number) > 0);

    // Confirm /api/sync message hydration also carries seenAt & signal
    const syncAll = await fetchJson(`${baseUrl}/api/sync?since=0&limit=500`);
    assert.equal(syncAll.status, 200);
    const syncActions = syncAll.body.actions as Array<Record<string, unknown>>;
    const quietSyncMsg = syncActions.find(
      (a) => a.entityType === 'message' && a.entityId === `inbox:${quietPosted.inboxSeq}`,
    );
    assert.ok(quietSyncMsg);
    assert.equal((quietSyncMsg.payload as Record<string, unknown>).signal, 'quiet');
    assert.ok(typeof (quietSyncMsg.payload as Record<string, unknown>).seenAt === 'number');

    // Confirm EXPLAIN QUERY PLAN for batched deliverable updatedAt & owner_issue_state uses indexes (no SCAN deliverables/inbox)
    const delivPlan = kernelDb.raw
      .prepare(
        `EXPLAIN QUERY PLAN
         SELECT source_id, file_path, MAX(at) AS max_at
         FROM deliverables
         WHERE source_kind = 'issue' AND source_id IN (?, ?) AND removed_from_source = 0
         GROUP BY source_id, file_path`,
      )
      .all('I701', 'I702') as Array<{ detail: string }>;
    assert.ok(
      delivPlan.every((row) => !/\bSCAN\s+deliverables\b/i.test(row.detail)),
      `deliverables batch query must use index, got: ${delivPlan.map((r) => r.detail).join(' | ')}`,
    );
  });

  it('enforces auth/CSRF, monotonic cursors, manualUnread orthogonality, and excludes owner_issue_state from issue history', async () => {
    // 1. Create issue I702
    const createRes = await fetchJson(`${baseUrl}/api/issues`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: 'I702',
        num: 702,
        title: 'Monotonic cursor & orthogonality test',
        project: 'proj1',
        assignee: 'proj1',
      }),
    });
    assert.equal(createRes.status, 201);
    const beforeDetail = await fetchJson(`${baseUrl}/api/issues/I702`);
    const initialHistoryLen = (beforeDetail.body.history as unknown[]).length;
    const initialUpdatedAt = Number(beforeDetail.body.updatedAt);

    // 2. CSRF protections on /read and /unread
    const crossOriginRead = await fetchJson(`${baseUrl}/api/issues/I702/read`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'https://evil.example',
      },
      body: JSON.stringify({ lastReadSeq: 5 }),
    });
    assert.equal(crossOriginRead.status, 403);
    assert.equal(crossOriginRead.body.code, 'CSRF_ORIGIN_DENIED');

    const crossSiteUnread = await fetchJson(`${baseUrl}/api/issues/I702/unread`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Sec-Fetch-Site': 'cross-site',
      },
      body: JSON.stringify({}),
    });
    assert.equal(crossSiteUnread.status, 403);
    assert.equal(crossSiteUnread.body.code, 'CSRF_ORIGIN_DENIED');

    const badContentType = await fetchJson(`${baseUrl}/api/issues/I702/read`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: 'not json',
    });
    assert.equal(badContentType.status, 415);

    // Input validation & 404
    const badSeq = await fetchJson(`${baseUrl}/api/issues/I702/read`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ lastReadSeq: -5 }),
    });
    assert.equal(badSeq.status, 400);

    const protoTab = await fetchJson(`${baseUrl}/api/issues/I702/read`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{"tabSeen":{"__proto__":123}}',
    });
    assert.equal(protoTab.status, 400);

    const notFoundRead = await fetchJson(`${baseUrl}/api/issues/I999999/read`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ lastReadSeq: 1 }),
    });
    assert.equal(notFoundRead.status, 404);

    // 3. Monotonic cursor enforcement on /read
    const r1 = await fetchJson(`${baseUrl}/api/issues/I702/read`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        lastReadSeq: 20,
        lastReadAt: 1_700_000_020_000,
        tabSeen: { 'path:/ws/a.md': 1_700_000_010_000 },
      }),
    });
    assert.equal(r1.status, 200);
    assert.equal(r1.body.lastReadSeq, 20);
    assert.equal(r1.body.lastReadAt, 1_700_000_020_000);
    assert.deepEqual(r1.body.tabSeenAt, { 'path:/ws/a.md': 1_700_000_010_000 });

    // Lower cursors must NEVER regress
    const r2 = await fetchJson(`${baseUrl}/api/issues/I702/read`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        lastReadSeq: 5,
        lastReadAt: 1_700_000_001_000,
        tabSeen: { 'path:/ws/a.md': 1_700_000_000_500, 'path:/ws/b.md': 1_700_000_030_000 },
      }),
    });
    assert.equal(r2.status, 200);
    assert.equal(r2.body.lastReadSeq, 20);
    assert.equal(r2.body.lastReadAt, 1_700_000_020_000);
    assert.deepEqual(r2.body.tabSeenAt, {
      'path:/ws/a.md': 1_700_000_010_000,
      'path:/ws/b.md': 1_700_000_030_000,
    });

    // 4. manualUnread orthogonality: /unread sets manualUnread=true without touching lastReadSeq/tabSeen
    const u1 = await fetchJson(`${baseUrl}/api/issues/I702/unread`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(u1.status, 200);
    assert.equal(u1.body.manualUnread, true);
    assert.equal(u1.body.lastReadSeq, 20);
    assert.equal(u1.body.lastReadAt, 1_700_000_020_000);
    assert.deepEqual(u1.body.tabSeenAt, {
      'path:/ws/a.md': 1_700_000_010_000,
      'path:/ws/b.md': 1_700_000_030_000,
    });

    // Updating tabSeen alone does NOT clear manualUnread
    const rTabOnly = await fetchJson(`${baseUrl}/api/issues/I702/read`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tabSeen: { 'path:/ws/c.md': 1_700_000_040_000 } }),
    });
    assert.equal(rTabOnly.status, 200);
    assert.equal(rTabOnly.body.manualUnread, true);

    // Explicit clearManualUnread clears manualUnread without touching cursors
    const rClear = await fetchJson(`${baseUrl}/api/issues/I702/read`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ clearManualUnread: true }),
    });
    assert.equal(rClear.status, 200);
    assert.equal(rClear.body.manualUnread, false);
    assert.equal(rClear.body.lastReadSeq, 20);

    // 5. owner_issue_state events must NOT appear in issue history or bump issues.updated_at
    const afterDetail = await fetchJson(`${baseUrl}/api/issues/I702`);
    assert.equal(afterDetail.status, 200);
    assert.equal(afterDetail.body.updatedAt, initialUpdatedAt);
    assert.equal((afterDetail.body.history as unknown[]).length, initialHistoryLen);
    assert.ok(
      !(afterDetail.body.history as Array<Record<string, unknown>>).some(
        (ev) => ev.type === 'issue_owner_state' || ev.op === 'issue_owner_state',
      ),
    );

    // 6. Write auth enforcement when requireAuth is enabled
    const authGateway = new GatewayServer({
      host: '127.0.0.1',
      port: 0,
      stateDbPath: dbPath,
      tracesDir,
      socketPath,
      requireAuth: true,
      authPassphrase: 'owner-secret-passphrase-i3573',
      editorToken: 'editor-secret-token-i3573',
      sessionSecret: 'test-auth-secret-i3573-0123456789',
    });
    try {
      const authAddr = await authGateway.start();
      const unauthRead = await fetchJson(`${authAddr.url}/api/issues/I702/read`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ lastReadSeq: 25 }),
      });
      assert.equal(unauthRead.status, 401);

      const unauthUnread = await fetchJson(`${authAddr.url}/api/issues/I702/unread`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      assert.equal(unauthUnread.status, 401);

      const badTokenRead = await fetchJson(`${authAddr.url}/api/issues/I702/read`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer wrong-token' },
        body: JSON.stringify({ lastReadSeq: 25 }),
      });
      assert.equal(badTokenRead.status, 401);

      const ownerRead = await fetchJson(`${authAddr.url}/api/issues/I702/read`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer owner-secret-passphrase-i3573',
        },
        body: JSON.stringify({ lastReadSeq: 25 }),
      });
      assert.equal(ownerRead.status, 200);
      assert.equal(ownerRead.body.lastReadSeq, 25);

      const editorRead = await fetchJson(`${authAddr.url}/api/issues/I702/read`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer editor-secret-token-i3573',
        },
        body: JSON.stringify({ lastReadSeq: 26 }),
      });
      assert.equal(editorRead.status, 403);
      assert.equal(editorRead.body.code, 'FORBIDDEN');

      const editorUnread = await fetchJson(`${authAddr.url}/api/issues/I702/unread`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer editor-secret-token-i3573',
        },
        body: JSON.stringify({}),
      });
      assert.equal(editorUnread.status, 403);
      assert.equal(editorUnread.body.code, 'FORBIDDEN');

      const ownerUnread = await fetchJson(`${authAddr.url}/api/issues/I702/unread`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer owner-secret-passphrase-i3573',
        },
        body: JSON.stringify({}),
      });
      assert.equal(ownerUnread.status, 200);
      assert.equal(ownerUnread.body.manualUnread, true);
    } finally {
      await authGateway.close();
    }
  });

  it('clears needs_decision on Owner reply and close, and preserves it on PATCH deferUntil', async () => {
    const createDecisionIssue = async (id: string, num: number) => {
      const res = await fetchJson(`${baseUrl}/api/issues`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id,
          num,
          title: `Decision issue ${id}`,
          project: 'proj1',
          created_by: 'proj1',
        }),
      });
      assert.equal(res.status, 201);
      await kernelClient.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'user',
          senderId: 'proj1',
          kind: 'issue_say',
          refId: id,
          needsReply: true,
          payload: { issueId: id, text: `Please decide on ${id}` },
        },
      });
      const d = await fetchJson(`${baseUrl}/api/issues/${id}`);
      assert.equal(d.body.ownerSignal, 'needs_decision');
    };

    // 1. Owner reply (POST /api/issues/:id/say) clears needs_decision + marks read + clears manualUnread
    await createDecisionIssue('I710', 710, false);
    await fetchJson(`${baseUrl}/api/issues/I710/read`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tabSeen: { 'path:/ws/a.md': 9 } }),
    });
    await fetchJson(`${baseUrl}/api/issues/I710/unread`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    const sayRes = await fetchJson(`${baseUrl}/api/issues/I710/say`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Go with Option B.', seenSeq: 1 }),
    });
    assert.equal(sayRes.status, 200);
    const d710 = await fetchJson(`${baseUrl}/api/issues/I710`);
    assert.equal(d710.body.ownerSignal, 'quiet');
    assert.equal(d710.body.manualUnread, false);
    assert.deepEqual(d710.body.tabSeenAt, { 'path:/ws/a.md': 9 });
    assert.equal(Number(d710.body.lastReadSeq), 1);

    // 2. Retired business-approval issue routes (/approve and /reject) return 404
    await createDecisionIssue('I711', 711, true);
    const approveRetiredRes = await fetchJson(`${baseUrl}/api/issues/I711/approve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Approved' }),
    });
    assert.equal(approveRetiredRes.status, 404);
    const rejectRetiredRes = await fetchJson(`${baseUrl}/api/issues/I711/reject`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Rejected' }),
    });
    assert.equal(rejectRetiredRes.status, 404);

    // 5. Close clears ownerSignal='quiet'
    await createDecisionIssue('I714', 714, false);
    const closeRes = await fetchJson(`${baseUrl}/api/issues/I714/close`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reason: 'done' }),
    });
    assert.equal(closeRes.status, 200);
    const d714 = await fetchJson(`${baseUrl}/api/issues/I714`);
    assert.equal(d714.body.status, 'done');
    assert.equal(d714.body.ownerSignal, 'quiet');

    // 6. Deferring via PATCH preserves the open request and sets deferUntil
    await createDecisionIssue('I715', 715, false);
    const untilTs = Date.now() + 7_200_000;
    const deferRes = await fetchJson(`${baseUrl}/api/issues/I715`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deferUntil: untilTs }),
    });
    assert.equal(deferRes.status, 200);
    const d715 = await fetchJson(`${baseUrl}/api/issues/I715`);
    assert.equal(d715.body.ownerSignal, 'needs_decision');
    assert.equal(d715.body.deferUntil, untilTs);

    // Verify /api/bootstrap matches quiet state for all open cleared issues
    const bootRes = await fetchJson(`${baseUrl}/api/bootstrap`);
    const byId = new Map(
      (bootRes.body.openIssues as Array<Record<string, unknown>>).map((i) => [String(i.id), i]),
    );
    for (const id of ['I710', 'I715']) {
      assert.equal(byId.get(id)?.ownerSignal, id === 'I715' ? 'needs_decision' : 'quiet');
    }
  });

  it('B1: excludes pre-cutover unseen inbox rows from latestUnreadSeq across bootstrap, list, detail, and sync', async () => {
    const cutoverRow = kernelDb.raw
      .prepare(`SELECT val FROM kernel_meta WHERE key = ? LIMIT 1`)
      .get(UNREAD_CUTOVER_KEY) as { val: string };
    const cutoverAt = Number(cutoverRow.val);
    assert.ok(cutoverAt > 0);

    const createRes = await fetchJson(`${baseUrl}/api/issues`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: 'I720',
        num: 720,
        title: 'Pre-cutover unread phantom test',
        project: 'proj1',
        assignee: 'proj1',
      }),
    });
    assert.equal(createRes.status, 201);

    // Insert historical pre-cutover unseen inbox row directly (simulating legacy inbox history)
    kernelDb.raw
      .prepare(
        `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, read_urgency, deliver_at, console_seen_at, created_at)
         VALUES ('user', 'proj1', 'issue_say', 'I720', ?, 'normal', ?, NULL, ?)`,
      )
      .run(JSON.stringify({ text: 'Historical pre-cutover message' }), cutoverAt - 60_000, cutoverAt - 60_000);

    const boot1 = await fetchJson(`${baseUrl}/api/bootstrap`);
    const i720Boot1 = (boot1.body.openIssues as Array<Record<string, unknown>>).find((i) => i.id === 'I720');
    assert.equal(i720Boot1?.latestUnreadSeq, 0, 'pre-cutover inbox row must NOT create phantom unread badge in bootstrap');

    const list1 = await fetchJson(`${baseUrl}/api/issues`);
    const i720List1 = (list1.body.issues as Array<Record<string, unknown>>).find((i) => i.id === 'I720');
    assert.equal(i720List1?.latestUnreadSeq, 0, 'pre-cutover inbox row must NOT create phantom unread badge in list');

    const detail1 = await fetchJson(`${baseUrl}/api/issues/I720`);
    assert.equal(detail1.body.latestUnreadSeq, 0, 'pre-cutover inbox row must NOT create phantom unread badge in detail');

    // Now post a real post-cutover notify reply -> latestUnreadSeq MUST reflect it
    const postRes = (await kernelClient.request({
      op: 'inbox.post',
      message: {
        targetActorId: 'user',
        senderId: 'proj1',
        kind: 'issue_say',
        refId: 'I720',
        ownerSignal: 'notify',
        payload: { text: 'Fresh post-cutover update' },
      },
    })) as { inboxSeq: number };
    const boot2 = await fetchJson(`${baseUrl}/api/bootstrap`);
    const i720Boot2 = (boot2.body.openIssues as Array<Record<string, unknown>>).find((i) => i.id === 'I720');
    assert.equal(i720Boot2?.latestUnreadSeq, postRes.inboxSeq);
  });

  it('B2: enforces safe-integer bounds (1e30 -> 400 INVALID_PARAMS), key sanitization, and 64-entry tabSeen cap on both Gateway and Kernel', async () => {
    const createRes = await fetchJson(`${baseUrl}/api/issues`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: 'I721',
        num: 721,
        title: 'Owner state bounds test',
        project: 'proj1',
        assignee: 'proj1',
      }),
    });
    assert.equal(createRes.status, 201);

    // 1. 1e30 on lastReadAt and tabSeen -> HTTP 400 INVALID_PARAMS (never 502)
    const hugeLastReadAt = await fetchJson(`${baseUrl}/api/issues/I721/read`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ lastReadAt: 1e30 }),
    });
    assert.equal(hugeLastReadAt.status, 400);
    assert.equal(hugeLastReadAt.body.code, 'INVALID_PARAMS');

    const hugeTabSeen = await fetchJson(`${baseUrl}/api/issues/I721/read`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tabSeen: { 'path:/ws/a.md': 1e30 } }),
    });
    assert.equal(hugeTabSeen.status, 400);
    assert.equal(hugeTabSeen.body.code, 'INVALID_PARAMS');

    // Kernel RPC directly rejects 1e30 as INVALID_PARAMS too
    await assert.rejects(
      () => kernelClient.request({ op: 'issue.owner_state', state: { issueId: 'I721', lastReadAt: 1e30 } }),
      (err: Error & { code?: string }) => err.code === 'INVALID_PARAMS',
    );
    await assert.rejects(
      () => kernelClient.request({ op: 'issue.owner_state', state: { issueId: 'I721', tabSeen: { 'path:/ws/a.md': 1e30 } } }),
      (err: Error & { code?: string }) => err.code === 'INVALID_PARAMS',
    );

    // 2. Blank/whitespace, control-char, and >512-char keys rejected on Gateway & Kernel
    for (const badKey of ['   ', 'bad\nkey', 'bad\0key', 'bad\tkey', 'x'.repeat(513)]) {
      const res = await fetchJson(`${baseUrl}/api/issues/I721/read`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tabSeen: { [badKey]: 1000 } }),
      });
      assert.equal(res.status, 400, `Gateway must reject bad key ${JSON.stringify(badKey.slice(0, 20))}`);
      assert.equal(res.body.code, 'INVALID_PARAMS');

      await assert.rejects(
        () => kernelClient.request({ op: 'issue.owner_state', state: { issueId: 'I721', tabSeen: { [badKey]: 1000 } } }),
        (err: Error & { code?: string }) => err.code === 'INVALID_PARAMS',
      );
    }

    // 3. Per-request > 64 entries rejected with 400 INVALID_PARAMS on Gateway & Kernel
    const tooMany: Record<string, number> = {};
    for (let i = 0; i < 65; i += 1) tooMany[`path:/ws/file-${i}.md`] = 1000 + i;
    const tooManyRes = await fetchJson(`${baseUrl}/api/issues/I721/read`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tabSeen: tooMany }),
    });
    assert.equal(tooManyRes.status, 400);
    assert.equal(tooManyRes.body.code, 'INVALID_PARAMS');
    await assert.rejects(
      () => kernelClient.request({ op: 'issue.owner_state', state: { issueId: 'I721', tabSeen: tooMany } }),
      (err: Error & { code?: string }) => err.code === 'INVALID_PARAMS',
    );

    // 4. Post-merge cardinality cap (<= 64) evicts oldest timestamps cleanly across batches
    const batch1: Record<string, number> = {};
    for (let i = 0; i < 50; i += 1) batch1[`path:/ws/b1-${i}.md`] = 10_000 + i;
    const b1Res = await fetchJson(`${baseUrl}/api/issues/I721/read`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tabSeen: batch1 }),
    });
    assert.equal(b1Res.status, 200);
    assert.equal(Object.keys(b1Res.body.tabSeenAt as Record<string, number>).length, 50);

    const batch2: Record<string, number> = {};
    for (let i = 0; i < 30; i += 1) batch2[`path:/ws/b2-${i}.md`] = 20_000 + i;
    const b2Res = await fetchJson(`${baseUrl}/api/issues/I721/read`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tabSeen: batch2 }),
    });
    assert.equal(b2Res.status, 200);
    const mergedTabs = b2Res.body.tabSeenAt as Record<string, number>;
    assert.equal(Object.keys(mergedTabs).length, 64, 'post-merge tabSeen must cap at 64 entries');
    // Oldest 16 from batch1 (b1-0..b1-15) evicted; newest 34 from batch1 + all 30 from batch2 retained
    assert.equal(mergedTabs['path:/ws/b1-0.md'], undefined);
    assert.equal(mergedTabs['path:/ws/b1-15.md'], undefined);
    assert.equal(mergedTabs['path:/ws/b1-16.md'], 10_016);
    assert.equal(mergedTabs['path:/ws/b2-29.md'], 20_029);
  });

  it('B4 + NB3: blocks editor from modifying ownerSignal on pending approval PUT and blocks ownerSignal on POST /say', async () => {
    const authGateway = new GatewayServer({
      host: '127.0.0.1',
      port: 0,
      stateDbPath: dbPath,
      tracesDir,
      socketPath,
      requireAuth: true,
      authPassphrase: 'owner-pass-b4',
      editorToken: 'editor-tok-b4',
      sessionSecret: 'session-secret-b4-0123456789abcdef',
    });
    try {
      const authAddr = await authGateway.start();
      const ownerHeaders = {
        'Content-Type': 'application/json',
        Authorization: 'Bearer owner-pass-b4',
      };
      const editorHeaders = {
        'Content-Type': 'application/json',
        Authorization: 'Bearer editor-tok-b4',
      };

      const created = await fetchJson(`${authAddr.url}/api/issues`, {
        method: 'POST',
        headers: ownerHeaders,
        body: JSON.stringify({
          id: 'I730',
          num: 730,
          title: 'Pending approval guarded issue',
          project: 'proj1',
          created_by: 'proj1',
        }),
      });
      assert.equal(created.status, 201);
      await kernelClient.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'user',
          senderId: 'proj1',
          kind: 'issue_say',
          refId: 'I730',
          needsReply: true,
          payload: { issueId: 'I730', text: 'Pending approval ask' },
        },
      });

      // Editor PUT ownerSignal on pending approval -> 403
      const edPutSignal = await fetchJson(`${authAddr.url}/api/issues/I730`, {
        method: 'PUT',
        headers: editorHeaders,
        body: JSON.stringify({ ownerSignal: 'quiet' }),
      });
      assert.equal(edPutSignal.status, 403);

      // Owner PUT ownerSignal -> 400
      const ownerPutSignal = await fetchJson(`${authAddr.url}/api/issues/I730`, {
        method: 'PUT',
        headers: ownerHeaders,
        body: JSON.stringify({ ownerSignal: 'notify' }),
      });
      assert.equal(ownerPutSignal.status, 400);

      // Editor POST /say with ownerSignal on pending approval -> 403
      const edSaySignal = await fetchJson(`${authAddr.url}/api/issues/I730/say`, {
        method: 'POST',
        headers: editorHeaders,
        body: JSON.stringify({ text: 'Trying to alter signal', ownerSignal: 'quiet' }),
      });
      assert.equal(edSaySignal.status, 403);

      // Owner POST /say with ownerSignal -> 400
      const ownerSaySignal = await fetchJson(`${authAddr.url}/api/issues/I730/say`, {
        method: 'POST',
        headers: ownerHeaders,
        body: JSON.stringify({ text: 'Owner reply', ownerSignal: 'notify' }),
      });
      assert.equal(ownerSaySignal.status, 400);

      // Confirm I730 remains needs_decision
      const detail = await fetchJson(`${authAddr.url}/api/issues/I730`, { headers: ownerHeaders });
      assert.equal(detail.body.ownerSignal, 'needs_decision');
    } finally {
      await authGateway.close();
    }
  });

  it('NB1: invalidates detailCache on deliverable.at change and applies workPathAliases on bootstrap/sync', async () => {
    const cutoverRow = kernelDb.raw
      .prepare(`SELECT val FROM kernel_meta WHERE key = ? LIMIT 1`)
      .get(UNREAD_CUTOVER_KEY) as { val: string };
    const cutoverAt = Number(cutoverRow.val);

    // Start a Gateway with workPathAliases mapping /alias-root -> /ws/deliver
    const aliasRoot = path.join(tmpDir, 'alias-root');
    const deliverRoot = path.join(tmpDir, 'deliver-mapped');
    fs.mkdirSync(aliasRoot, { recursive: true });
    fs.mkdirSync(deliverRoot, { recursive: true });
    const aliasPlanPath = path.join(aliasRoot, 'plan.md');
    const mappedPlanPath = path.join(deliverRoot, 'plan.md');
    fs.writeFileSync(aliasPlanPath, '# Plan\n', 'utf8');

    const aliasGw = new GatewayServer({
      host: '127.0.0.1',
      port: 0,
      stateDbPath: dbPath,
      tracesDir,
      socketPath,
      workPathAliases: { [aliasRoot]: deliverRoot },
    });
    try {
      const aliasAddr = await aliasGw.start();
      const created = await fetchJson(`${aliasAddr.url}/api/issues`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'I740',
          num: 740,
          title: 'Alias + cache coherence test',
          body: `Artifact: ![[${aliasPlanPath}]]`,
          project: 'proj1',
          assignee: 'proj1',
        }),
      });
      assert.equal(created.status, 201);

      // Set deliverable at = cutoverAt + 2000 under raw alias path
      const ts1 = cutoverAt + 2_000;
      kernelDb.raw
        .prepare(`UPDATE deliverables SET at = ? WHERE source_kind = 'issue' AND source_id = 'I740'`)
        .run(ts1);

      const bootAlias = await fetchJson(`${aliasAddr.url}/api/bootstrap`);
      const i740Boot = (bootAlias.body.openIssues as Array<Record<string, unknown>>).find((i) => i.id === 'I740');
      const bootTabs = i740Boot?.artifactTabs as Array<Record<string, unknown>>;
      assert.equal(bootTabs?.[0]?.path, mappedPlanPath);
      assert.equal(bootTabs?.[0]?.updatedAt, ts1);

      // Warm detailCache, then update deliverables.at directly -> NB1 revision key MUST bust detailCache
      const det1 = await fetchJson(`${aliasAddr.url}/api/issues/I740`);
      assert.equal((det1.body.artifactTabs as Array<Record<string, unknown>>)?.[0]?.updatedAt, ts1);
      const ts2 = cutoverAt + 9_000;
      kernelDb.raw
        .prepare(`UPDATE deliverables SET at = ? WHERE source_kind = 'issue' AND source_id = 'I740'`)
        .run(ts2);
      const det2 = await fetchJson(`${aliasAddr.url}/api/issues/I740`);
      assert.equal((det2.body.artifactTabs as Array<Record<string, unknown>>)?.[0]?.updatedAt, ts2);
    } finally {
      await aliasGw.close();
    }
  });

  it('Bug #4 E2E: normalizes INBOX_SEQ_BASE composite UI seq across feed-mappers -> markIssueRead -> watermarks -> startup repair (LKG-safe user_version)', async () => {
    // 1. Unit assertions for normalizeInboxSeq boundary behavior
    assert.equal(normalizeInboxSeq(0), 0);
    assert.equal(normalizeInboxSeq(-10), 0);
    assert.equal(normalizeInboxSeq(85113), 85113);
    assert.equal(normalizeInboxSeq(INBOX_SEQ_BASE), 0);
    assert.equal(normalizeInboxSeq(INBOX_SEQ_BASE + 85113), 85113);

    // 2. Create a notify issue and post first reply r1 -> mapInboxFeedRow emits composite UI seq = INBOX_SEQ_BASE + r1
    const created = await fetchJson(`${baseUrl}/api/issues`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        num: 750,
        title: 'Unread seq offset E2E regression',
        body: 'Body text',
        project: 'proj1',
        assignee: 'proj1',
      }),
    });
    assert.equal(created.status, 201);

    const r1 = (await kernelClient.request({
      op: 'inbox.post',
      message: {
        targetActorId: 'user',
        senderId: 'proj1',
        kind: 'issue_say',
        refId: 'I750',
        ownerSignal: 'notify',
        payload: { text: 'First reply before owner reads', signal: 'notify' },
      },
    })) as { inboxSeq: number };
    const r2 = (await kernelClient.request({
      op: 'inbox.post',
      message: {
        targetActorId: 'user',
        senderId: 'proj1',
        kind: 'issue_say',
        refId: 'I750',
        ownerSignal: 'notify',
        payload: { text: 'Second reply still below viewport fold', signal: 'notify' },
      },
    })) as { inboxSeq: number };

    // Simulate feed-mappers generating composite UI seq (INBOX_SEQ_BASE + rawSeq) for r1
    const mappedFeedItem = mapInboxFeedRow(
      {
        seq: r1.inboxSeq,
        target_actor_id: 'user',
        sender_id: 'proj1',
        kind: 'issue_say',
        ref_id: 'I750',
        feed_text: 'First reply before owner reads',
        feed_about: 'I750',
        feed_reply_to: null,
        feed_turn_id: null,
        feed_signal: 'notify',
        feed_event: null,
        drained_at: null,
        created_at: Date.now(),
      },
      'agent1',
    );
    assert.equal(mappedFeedItem.seq, INBOX_SEQ_BASE + r1.inboxSeq);

    // 3. Even if an older Console client posts composite UI seq (INBOX_SEQ_BASE + r1), Gateway + Kernel MUST normalize it to raw r1!
    const readRes = await fetchJson(`${baseUrl}/api/issues/I750/read`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ lastReadSeq: mappedFeedItem.seq }),
    });
    assert.equal(readRes.status, 200);
    assert.equal(readRes.body.lastReadSeq, r1.inboxSeq, 'Gateway/Kernel must normalize composite seq back to raw inbox.seq');

    // Persisted DB row MUST hold raw r1 (NOT INBOX_SEQ_BASE + r1), and r2 MUST still be unseen (console_seen_at IS NULL)!
    const stateRow = kernelDb.raw
      .prepare(`SELECT last_read_seq FROM owner_issue_state WHERE issue_id = 'I750'`)
      .get() as { last_read_seq: number };
    assert.equal(stateRow.last_read_seq, r1.inboxSeq);

    const r2InboxRow = kernelDb.raw
      .prepare(`SELECT console_seen_at FROM inbox WHERE seq = ?`)
      .get(r2.inboxSeq) as { console_seen_at: number | null };
    assert.equal(r2InboxRow.console_seen_at, null, 'Marking r1 read must NOT mark later r2 as seen');

    // watermarks.queryLatestUnreadSeqByIssue returns raw r2, and r2 > lastReadSeq -> red dot MUST stay lit!
    const roCtx = new ReadOnlyStoreContext({ dbPath, tracesDir });
    try {
      const unreadMap = roCtx.queryLatestUnreadSeqByIssue(['I750']);
      assert.equal(unreadMap.get('I750'), r2.inboxSeq);
      assert.ok((unreadMap.get('I750') ?? 0) > stateRow.last_read_seq, 'new reply must exceed normalized lastReadSeq');
    } finally {
      roCtx.close();
    }

    // Mark r2 read with normal raw seq -> red dot clears; then post r3 -> red dot lights up again!
    const readR2 = await fetchJson(`${baseUrl}/api/issues/I750/read`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ lastReadSeq: r2.inboxSeq }),
    });
    assert.equal(readR2.status, 200);
    assert.equal(readR2.body.lastReadSeq, r2.inboxSeq);

    const r3 = (await kernelClient.request({
      op: 'inbox.post',
      message: {
        targetActorId: 'user',
        senderId: 'proj1',
        kind: 'issue_say',
        refId: 'I750',
        ownerSignal: 'notify',
        payload: { text: 'New reply after owner read r2', signal: 'notify' },
      },
    })) as { inboxSeq: number };

    const bootAfterR3 = await fetchJson(`${baseUrl}/api/bootstrap`);
    const i750AfterR3 = (bootAfterR3.body.openIssues as Array<Record<string, unknown>>).find((i) => i.id === 'I750');
    assert.equal(i750AfterR3?.lastReadSeq, r2.inboxSeq);
    assert.equal(i750AfterR3?.latestUnreadSeq, r3.inboxSeq);
    assert.ok(Number(i750AfterR3?.latestUnreadSeq) > Number(i750AfterR3?.lastReadSeq));

    // 4. ReadOnlyStoreContext defensively normalizes any dirty composite rows (>= 1_000_000_000) without mutating user_version
    const now = Date.now();
    kernelDb.raw
      .prepare(
        `INSERT OR REPLACE INTO owner_issue_state (issue_id, last_read_seq, last_read_at, manual_unread, tab_seen_json, updated_at)
         VALUES ('I750', ?, ?, 0, '{}', ?), ('I751', ?, ?, 0, '{}', ?)`,
      )
      .run(INBOX_SEQ_BASE + r2.inboxSeq, now, now, 85009, now, now);

    const roPreMig = new ReadOnlyStoreContext({ dbPath, tracesDir });
    try {
      assert.equal(roPreMig.batchLoadOwnerIssueState(['I750']).get('I750')?.lastReadSeq, r2.inboxSeq);
      assert.equal(roPreMig.batchLoadOwnerIssueState(['I751']).get('I751')?.lastReadSeq, 85009);
    } finally {
      roPreMig.close();
    }

    // 5. P2-2: Owner issue_say (context-inbox.ts) also normalizes a dirty composite prev last_read_seq
    kernelDb.raw
      .prepare(
        `UPDATE owner_issue_state SET last_read_seq = ? WHERE issue_id = 'I750'`,
      )
      .run(INBOX_SEQ_BASE + r2.inboxSeq);
    await kernelClient.request({
      op: 'inbox.post',
      message: {
        targetActorId: 'proj1',
        senderId: 'user',
        kind: 'issue_say',
        refId: 'I750',
        seenSeq: r3.inboxSeq,
        payload: { text: 'Owner reply normalizes composite prev last_read_seq' },
      },
    });
    const afterOwnerSayRow = kernelDb.raw
      .prepare(`SELECT last_read_seq FROM owner_issue_state WHERE issue_id = 'I750'`)
      .get() as { last_read_seq: number };
    assert.equal(afterOwnerSayRow.last_read_seq, r3.inboxSeq);
    assert.ok(afterOwnerSayRow.last_read_seq < INBOX_SEQ_BASE, 'owner issue_say must not preserve composite 1e9 offset');

    // Second open is strictly idempotent (never double-subtracts!)
    const migratedDb2 = openKernelDb(dbPath);
    try {
      const fixed750Again = migratedDb2.raw
        .prepare(`SELECT last_read_seq FROM owner_issue_state WHERE issue_id = 'I750'`)
        .get() as { last_read_seq: number };
      assert.equal(fixed750Again.last_read_seq, r3.inboxSeq);
    } finally {
      migratedDb2.close();
    }
  });
});

describe('Gateway Regressions: issue.closed never enters Pending/Unread, Owner reply clears all needsReply/needs_decision, and resolveReturnTarget avoids waking worker filers', () => {
  let tmpDir: string;
  let db: KernelDb;
  let kernel: KernelServer;
  let client: KernelClient;
  let gw: GatewayServer;
  let baseUrl: string;
  let wakeups: WakeupEvent[];

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i3832-i3813-'));
    const dbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    const socketPath = path.join(tmpDir, 'kernel.sock');
    fs.mkdirSync(tracesDir, { recursive: true });

    db = openKernelDb(dbPath);
    const now = Date.now();
    db.raw
      .prepare(
        `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
         VALUES
           ('agent1', 'root', 'Master', NULL, NULL, 'idle', 'gemini-4-neon', '.', -1, 0, ?),
           ('proj-beta', 'worker', 'Beta', 'agent1', 'proj-beta', 'idle', 'gemini-4-neon', '.', -1, 0, ?),
           ('del-sim-81b7289f', 'worker', 'agy:del-sim-81b7289f', 'agent1', NULL, 'idle', 'delegate:agy', '.', -1, 0, ?),
           ('del-sim-exited', 'worker', 'agy:del-sim-exited', 'agent1', NULL, 'exited', 'delegate:agy', '.', -1, 0, ?),
           ('w-active', 'worker', 'ActiveWorker', 'agent1', NULL, 'idle', 'delegate:agy', '.', -1, 0, ?)`,
      )
      .run(now, now, now, now, now);

    kernel = new KernelServer(db, {
      socketPath,
      groupCommitMs: 2,
      walCheckpointIntervalMs: 0,
      idleSweepIntervalMs: 0,
    });
    wakeups = [];
    kernel.scheduler.onWakeup((ev) => wakeups.push(ev));
    await kernel.start();

    client = new KernelClient(socketPath);
    await client.connect();

    gw = await startGateway({
      host: '127.0.0.1',
      port: 0,
      stateDbPath: dbPath,
      tracesDir,
      socketPath,
      requireAuth: false,
    });
    baseUrl = gw.address().url;
  });

  afterEach(async () => {
    await gw.close();
    await client.close();
    await kernel.close();
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('AI-authored issue.closed never creates unread on its own, while unread pre-close AI delivery stays in Pending until Owner reads it', async () => {
    // 1. Create with an unread AI delivery before AI close (done), and with 0 deliveries before AI close (cancelled)
    await client.request({
      op: 'issue.create',
      issue: {
        id: 'I3775',
        num: 3775,
        title: 'Closed done issue with unread pre-close delivery',
        status: 'todo',
        assigneeId: 'agent1',
        createdBy: 'agent1',
      },
    });
    const preCloseSay = await client.request<{ inboxSeq: number }>({
      op: 'inbox.post',
      message: {
        targetActorId: 'user',
        senderId: 'agent1',
        kind: 'issue_say',
        refId: 'I3775',
        payload: { issueId: 'I3775', text: 'Pre-close AI update: ![[deliverables/I3775/report.html]]' },
      },
    });
    await client.request({
      op: 'issue.close',
      callerActorId: 'agent1',
      close: {
        issueId: 'I3775',
        status: 'done',
        summary: 'Merged to main',
        idempotencyKey: 'close-3775',
      },
    });

    await client.request({
      op: 'issue.create',
      issue: {
        id: 'I3776',
        num: 3776,
        title: 'Closed cancelled issue with unread issue.closed',
        status: 'todo',
        assigneeId: 'agent1',
        createdBy: 'user',
      },
    });
    await client.request({
      op: 'issue.close',
      callerActorId: 'agent1',
      close: {
        issueId: 'I3776',
        status: 'cancelled',
        summary: 'Not planned',
        idempotencyKey: 'close-3776',
      },
    });

    // Confirm raw DB indeed has unseen `issue.closed` rows
    const unseenCloseRows = db.raw
      .prepare(`SELECT ref_id, kind, console_seen_at FROM inbox WHERE kind = 'issue.closed' AND target_actor_id = 'user'`)
      .all() as Array<{ ref_id: string; kind: string; console_seen_at: number | null }>;
    assert.equal(unseenCloseRows.length, 2);
    assert.ok(unseenCloseRows.every((r) => r.console_seen_at === null));

    // 2. (unread pre-close delivery) stays in Pending as unread until read; (only issue.closed) stays quiet in Recent
    const railBeforeRead = await fetchJson(`${baseUrl}/api/issues/owner-rail`);
    assert.equal(railBeforeRead.status, 200);
    const pendingBefore = railBeforeRead.body.pending as Array<Record<string, unknown>>;
    const recentBefore = railBeforeRead.body.recent as Array<Record<string, unknown>>;
    assert.deepEqual(
      pendingBefore.map((i) => [i.id, i.attentionKind, i.isUnread, i.openRequestCount, i.latestVisibleSeq]),
      [['I3775', 'unread', true, 0, preCloseSay.inboxSeq]],
    );
    const rec3776 = recentBefore.find((item) => item.id === 'I3776');
    assert.ok(rec3776, 'I3776 should remain quiet in Recent');
    assert.equal(rec3776.isUnread, false);
    assert.equal(rec3776.attentionKind, null);

    const detail3775Unread = await fetchJson(`${baseUrl}/api/issues/I3775`);
    assert.equal(detail3775Unread.status, 200);
    assert.equal(detail3775Unread.body.latestUnreadSeq, preCloseSay.inboxSeq);
    assert.equal(detail3775Unread.body.ownerSignal, 'quiet');

    // Once Owner reads, it sinks immediately to Recent and all closed projections become quiet
    const mark3775Read = await fetchJson(`${baseUrl}/api/issues/I3775/read`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ seenSeq: preCloseSay.inboxSeq }),
    });
    assert.equal(mark3775Read.status, 200);

    const rail = await fetchJson(`${baseUrl}/api/issues/owner-rail`);
    assert.equal(rail.status, 200);
    const pending = rail.body.pending as Array<Record<string, unknown>>;
    const recent = rail.body.recent as Array<Record<string, unknown>>;
    const counts = rail.body.counts as Record<string, number>;
    assert.equal(pending.length, 0, 'Once read, closed issues with unseen issue.closed MUST NOT remain in Pending');
    assert.equal(counts.pending, 0);
    assert.equal(counts.pendingUnread, 0);
    assert.equal(counts.unread, 0);
    for (const id of ['I3775', 'I3776']) {
      const rec = recent.find((item) => item.id === id);
      assert.ok(rec, `${id} should remain visible in Recent`);
      assert.equal(rec.section, 'recent');
      assert.equal(rec.attentionKind, null);
      assert.equal(rec.isUnread, false);
      assert.equal(rec.openRequestCount, 0);
    }

    // 3. GET /api/issues?state=closed, GET /api/issues/:id, GET /api/bootstrap?includeClosed=1
    const closedList = await fetchJson(`${baseUrl}/api/issues?state=closed`);
    assert.equal(closedList.status, 200);
    for (const id of ['I3775', 'I3776']) {
      const item = (closedList.body.issues as Array<Record<string, unknown>>).find((i) => i.id === id);
      assert.ok(item);
      assert.equal(item.latestUnreadSeq, 0, `${id} closed list item must have latestUnreadSeq=0`);
      assert.equal(item.ownerSignal, 'quiet');
      assert.equal(item.manualUnread, false);
      assert.equal(item.hasUnseenDelayed, undefined);
      assert.equal(item.openRequestCount, undefined);
    }

    const detail3775 = await fetchJson(`${baseUrl}/api/issues/I3775`);
    assert.equal(detail3775.status, 200);
    assert.equal(detail3775.body.latestUnreadSeq, 0);
    assert.equal(detail3775.body.ownerSignal, 'quiet');

    const boot = await fetchJson(`${baseUrl}/api/bootstrap?includeClosed=1`);
    assert.equal(boot.status, 200);
    const boot3775 = (boot.body.openIssues as Array<Record<string, unknown>>).find((i) => i.id === 'I3775');
    assert.equal(boot3775?.latestUnreadSeq, 0);

    // 4. Reopening (which only has the historical unseen `issue.closed` row) must STILL NOT treat `issue.closed` as unread!
    const reopen = await fetchJson(`${baseUrl}/api/issues/I3776/reopen`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(reopen.status, 200);

    const detail3776Reopened = await fetchJson(`${baseUrl}/api/issues/I3776`);
    assert.equal(detail3776Reopened.body.latestUnreadSeq, 0, 'Historical unseen issue.closed must not leak unread seq on reopened issue');
    const railAfterReopen = await fetchJson(`${baseUrl}/api/issues/owner-rail`);
    assert.equal(
      (railAfterReopen.body.pending as Array<Record<string, unknown>>).some((i) => i.id === 'I3776'),
      false,
      'Reopened issue with only historical issue.closed must not float into Pending as unread',
    );
    const bootAfterReopen = await fetchJson(`${baseUrl}/api/bootstrap`);

    // 5. Posting a genuine new AI `issue_say` on open STILL properly surfaces unread & Pending
    const newMsg = await client.request<{ inboxSeq: number }>({
      op: 'inbox.post',
      message: {
        targetActorId: 'user',
        senderId: 'agent1',
        kind: 'issue_say',
        refId: 'I3776',
        payload: { issueId: 'I3776', text: 'Reopened follow-up' },
      },
    });
    const detail3776New = await fetchJson(`${baseUrl}/api/issues/I3776`);
    assert.equal(detail3776New.body.latestUnreadSeq, newMsg.inboxSeq);
    const bootNew = await fetchJson(`${baseUrl}/api/bootstrap`);
    const railNew = await fetchJson(`${baseUrl}/api/issues/owner-rail`);
    assert.equal(
      (railNew.body.pending as Array<Record<string, unknown>>).some((i) => i.id === 'I3776'),
      true,
    );
  });

  it('a question delivered between two chunks of an Owner reply stays pending', async t => {
    const id = 'I4690';
    await client.request({
      op: 'issue.create',
      issue: { id, num: 4690, title: 'Preview', assigneeId: 'proj-beta', createdBy: 'agent1' },
    });
    const ask = (text: string) => client.request<{ inboxSeq: number }>({
      op: 'inbox.post',
      message: {
        targetActorId: 'user', senderId: 'agent1', kind: 'issue_say', refId: id,
        needsReply: true, payload: { issueId: id, text },
      },
    });
    const rail = async () => (await fetchJson<{
      pending: { id: string; attentionKind: string; openRequests: { inboxSeq: number }[] }[];
      counts: { pendingNeedsReply: number };
    }>(`${baseUrl}/api/issues/owner-rail`)).body;
    const url = `${baseUrl}/api/issues/${id}/say`;
    const q1 = await ask('Share internally?');
    const seenRequestSeqs = (await rail()).pending[0]!.openRequests.map(r => r.inboxSeq);
    assert.deepEqual(seenRequestSeqs, [q1.inboxSeq]);
    const body = JSON.stringify({ text: 'Yes, internally', seenRequestSeqs });
    const req = http.request(url, { method: 'POST', headers: { 'Content-Type': 'application/json' } });
    t.after(() => { req.destroy(); });
    const response = new Promise<number | undefined>((resolve, reject) => {
      req.on('error', reject);
      req.on('response', res => { res.resume(); resolve(res.statusCode); });
    });
    await new Promise<void>(resolve => req.write(body.slice(0, -1), () => resolve()));
    const q2 = await ask('Publish publicly too?');
    req.end(body.slice(-1));
    assert.equal(await response, 200);

    const requests = db.raw.prepare('SELECT resolved_reason FROM owner_requests WHERE issue_id = ? ORDER BY request_num');
    assert.deepEqual(requests.all(id).map(r => r.resolved_reason), ['answered', null]);
    assert.equal((await fetchJson(`${baseUrl}/api/issues/${id}`)).body.ownerSignal, 'needs_decision');
    const after = await rail();
    assert.equal(after.counts.pendingNeedsReply, 1);
    assert.equal(after.pending[0]!.attentionKind, 'needs_reply');
    assert.deepEqual(after.pending[0]!.openRequests.map(r => r.inboxSeq), [q2.inboxSeq]);

    for (const invalid of [null, 'all', [0], ['2'], [1.5]]) {
      assert.equal((await postJson(url, { text: 'invalid', seenRequestSeqs: invalid })).status, 400);
    }
    assert.equal((await postJson(url, { text: 'No questions seen', seenRequestSeqs: [] })).status, 200);
    assert.equal((await rail()).counts.pendingNeedsReply, 1);
    assert.equal((await postJson(url, { text: 'Legacy reply' })).status, 200);
    assert.deepEqual(requests.all(id).map(r => r.resolved_reason), ['answered', 'answered']);
  });

  it('Owner reply via POST /api/issues/:id/say and POST /api/say (about) clears all needsReply, owner_signal=needs_decision, open owner_requests', async () => {
    // Issue A: Multiple open owner_requests + needs_decision
    await client.request({
      op: 'issue.create',
      issue: {
        id: 'I3832A',
        num: 38321,
        title: 'Multi-ask legacy approval issue',
        status: 'doing',
        assigneeId: 'agent1', exposeToOwner: true,
        createdBy: 'agent1',
        ownerSignal: 'needs_decision',
      },
    });
    const q1 = await client.request<{ inboxSeq: number }>({
      op: 'inbox.post',
      message: {
        targetActorId: 'user',
        senderId: 'agent1',
        kind: 'issue_say',
        refId: 'I3832A',
        needsReply: true,
        payload: { issueId: 'I3832A', text: 'Q1: Pick option A or B?' },
      },
    });
    const q2 = await client.request<{ inboxSeq: number }>({
      op: 'inbox.post',
      message: {
        targetActorId: 'user',
        senderId: 'agent1',
        kind: 'issue_say',
        refId: 'I3832A',
        needsReply: true,
        payload: { issueId: 'I3832A', text: 'Q2: Confirm rollout time?' },
      },
    });
    // Future scheduled ask must NOT be prematurely resolved
    const qFuture = await client.request<{ inboxSeq: number }>({
      op: 'inbox.post',
      message: {
        targetActorId: 'user',
        senderId: 'agent1',
        kind: 'issue_say',
        refId: 'I3832A',
        needsReply: true,
        deliverAt: Date.now() + 120_000,
        payload: { issueId: 'I3832A', text: 'Q3: Future check' },
      },
    });

    const sayRes = await fetchJson(`${baseUrl}/api/issues/I3832A/say`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Option A, deploy tonight', seenSeq: q2.inboxSeq }),
    });
    assert.equal(sayRes.status, 200);

    // All delivered open owner_requests resolved; future request preserved
    const q1Row = db.raw.prepare(`SELECT resolved_reason FROM owner_requests WHERE inbox_seq = ?`).get(q1.inboxSeq) as { resolved_reason: string | null };
    const q2Row = db.raw.prepare(`SELECT resolved_reason FROM owner_requests WHERE inbox_seq = ?`).get(q2.inboxSeq) as { resolved_reason: string | null };
    const qFutureRow = db.raw.prepare(`SELECT resolved_at FROM owner_requests WHERE inbox_seq = ?`).get(qFuture.inboxSeq) as { resolved_at: number | null };
    assert.equal(q1Row.resolved_reason, 'answered');
    assert.equal(q2Row.resolved_reason, 'answered');
    assert.equal(qFutureRow.resolved_at, null);

    const detailA = await fetchJson(`${baseUrl}/api/issues/I3832A`);
    assert.equal(detailA.body.ownerSignal, 'quiet');
    assert.equal((detailA.body.openRequests as unknown[]).length, 0);
    const railAfterA = await fetchJson(`${baseUrl}/api/issues/owner-rail`);
    assert.equal(
      (railAfterA.body.pending as Array<Record<string, unknown>>).some((i) => i.id === 'I3832A'),
      false,
      'Issue A must exit Pending immediately after Owner reply + read',
    );

    // Issue B: Owner replies via POST /api/say with explicit `about` issue ID -> also clears open owner_requests & needs_decision
    await client.request({
      op: 'issue.create',
      issue: {
        id: 'I3832B',
        num: 38322,
        title: 'Cross-chat about reply issue',
        status: 'doing',
        assigneeId: 'agent1', exposeToOwner: true,
        createdBy: 'agent1',
        ownerSignal: 'needs_decision',
      },
    });
    const qB = await client.request<{ inboxSeq: number }>({
      op: 'inbox.post',
      message: {
        targetActorId: 'user',
        senderId: 'agent1',
        kind: 'issue_say',
        refId: 'I3832B',
        needsReply: true,
        payload: { issueId: 'I3832B', text: 'Need decision on B' },
      },
    });
    await fetchJson(`${baseUrl}/api/issues/I3832B/read`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ seenSeq: qB.inboxSeq }),
    });

    const sayAboutRes = await fetchJson(`${baseUrl}/api/say`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Approved B from main chat', about: 'I3832B' }),
    });
    assert.equal(sayAboutRes.status, 200);

    const detailB = await fetchJson(`${baseUrl}/api/issues/I3832B`);
    assert.equal(detailB.body.ownerSignal, 'quiet');
    assert.equal((detailB.body.openRequests as unknown[]).length, 0);
    const railAfterB = await fetchJson(`${baseUrl}/api/issues/owner-rail`);
    assert.equal(
      (railAfterB.body.pending as Array<Record<string, unknown>>).some((i) => i.id === 'I3832B'),
      false,
      'Issue B must exit Pending after Owner reply via POST /api/say?about=I3832B',
    );
  });

  it('resolveReturnTarget routes Owner-visible replies on worker-filed issues to root (agent1) instead of waking idle/exited Discovery Workers', async () => {
    // 1. Exact production scenario: idle read-only Discovery Worker filed issue, assigned to user, project_id=null
    await client.request({
      op: 'issue.create',
      issue: {
        id: 'I3813A',
        num: 38131,
        title: 'Discovery worker filed direction issue (idle worker)',
        status: 'todo',
        assigneeId: 'agent1', exposeToOwner: true,
        createdBy: 'del-sim-81b7289f',
        projectId: null,
        participants: ['del-sim-81b7289f'],
      },
    });

    wakeups.length = 0;
    const sayIdleWorker = await fetchJson(`${baseUrl}/api/issues/I3813A/say`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: '嗯，没什么问题呀，你去搞呗' }),
    });
    assert.equal(sayIdleWorker.status, 200);
    const inputA = sayIdleWorker.body.input as { targetActorId: string; targetActorIds: string[]; ccActorIds?: string[] };
    assert.equal(inputA.targetActorId, 'agent1', 'Primary route must go to root (agent1), NOT idle Discovery Worker');
    assert.deepEqual(inputA.targetActorIds, ['agent1']);
    assert.equal(inputA.ccActorIds, undefined, 'Root is primary target so no duplicate CC row should be created');

    const inboxA = db.raw
      .prepare(`SELECT target_actor_id, read_urgency FROM inbox WHERE ref_id = 'I3813A'`)
      .all() as Array<{ target_actor_id: string; read_urgency: string }>;
    assert.deepEqual(
      inboxA.map((r) => [r.target_actor_id, r.read_urgency]),
      [['agent1', 'now']],
    );
    assert.ok(wakeups.some((w) => w.actorId === 'agent1'));
    assert.ok(!wakeups.some((w) => w.actorId === 'del-sim-81b7289f'), 'Discovery Worker must NEVER be woken');

    // 2. Exited Discovery Worker with meta.created_by -> also routes primary to root (agent1)
    await client.request({
      op: 'issue.create',
      issue: {
        id: 'I3813B',
        num: 38132,
        title: 'Discovery worker filed issue (exited worker)',
        status: 'doing',
        assigneeId: 'agent1', exposeToOwner: true,
        createdBy: 'del-sim-exited',
        projectId: null,
        meta: { created_by: 'del-sim-exited' },
      },
    });
    const sayExitedWorker = await fetchJson(`${baseUrl}/api/issues/I3813B/say`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Go ahead' }),
    });
    assert.equal(sayExitedWorker.status, 200);
    assert.equal((sayExitedWorker.body.input as Record<string, unknown>).targetActorId, 'agent1');

    // 3. Worker-filed issue under an active project coordinator -> routes to project coordinator + silent CC to root (never wakes worker)
    await client.request({
      op: 'issue.create',
      issue: {
        id: 'I3813C',
        num: 38133,
        title: 'Worker filed project issue',
        status: 'doing',
        assigneeId: 'proj-beta', exposeToOwner: true,
        createdBy: 'del-sim-81b7289f',
        projectId: 'proj-beta',
      },
    });
    const sayProject = await fetchJson(`${baseUrl}/api/issues/I3813C/say`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Project lead please handle' }),
    });
    assert.equal(sayProject.status, 200);
    const inputC = sayProject.body.input as { targetActorId: string; ccActorIds?: string[] };
    assert.equal(inputC.targetActorId, 'proj-beta');
    assert.deepEqual(inputC.ccActorIds, ['agent1']);

    // 4. Actively worker-assigned issue (assignee_id = 'w-active', NOT 'user') STILL routes directly to active worker
    await client.request({
      op: 'issue.create',
      issue: {
        id: 'I3813D',
        num: 38134,
        title: 'Actively assigned worker issue',
        status: 'doing',
        assigneeId: 'w-active',
        createdBy: 'del-sim-81b7289f',
        projectId: null,
      },
    });
    const sayActiveWorker = await fetchJson(`${baseUrl}/api/issues/I3813D/say`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Check edge case 2' }),
    });
    assert.equal(sayActiveWorker.status, 200);
    const inputD = sayActiveWorker.body.input as { targetActorId: string; ccActorIds?: string[] };
    assert.equal(inputD.targetActorId, 'w-active');
    assert.deepEqual(inputD.ccActorIds, ['agent1']);
  });

  it('Astra P1 #1: held/parked workers are never auto-routed as primary recipients, hand off to runnable coordinators, preserve explicit to, and resume routing once unpaused', async () => {
    const now = Date.now();
    db.raw
      .prepare(
        `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
         VALUES
           ('w-held', 'worker', 'HeldWorker', 'proj-beta', 'proj-beta', 'held', 'delegate:agy', '.', -1, 0, ?),
           ('w-parked', 'worker', 'ParkedWorker', 'agent1', NULL, 'held', 'delegate:agy', '.', -1, 0, ?)`,
      )
      .run(now, now);

    // 1. executor is `held` under live project coordinator `proj-beta`
    await client.request({
      op: 'issue.create',
      issue: {
        id: 'I3813-HELD-PREV',
        num: 38141,
        title: 'Owner-visible issue with held executor',
        status: 'doing',
        assigneeId: 'w-held', exposeToOwner: true,
        createdBy: 'w-held',
        projectId: 'proj-beta',
      },
    });

    wakeups.length = 0;
    const sayWhileHeld = await fetchJson(`${baseUrl}/api/issues/I3813-HELD-PREV/say`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'First reply while worker is held' }),
    });
    assert.equal(sayWhileHeld.status, 200);
    const heldInput1 = sayWhileHeld.body.input as { targetActorId: string; targetActorIds: string[]; ccActorIds?: string[] };
    assert.equal(heldInput1.targetActorId, 'agent1');
    assert.deepEqual(heldInput1.targetActorIds, ['agent1']);
    assert.ok(wakeups.some((w) => w.actorId === 'agent1'));
    assert.ok(!wakeups.some((w) => w.actorId === 'w-held'), 'Held worker must never be woken by auto-routing');

    // Explicit `to` still honors caller-specified recipient even while paused
    const sayExplicitTo = await fetchJson(`${baseUrl}/api/issues/I3813-HELD-PREV/say`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ to: 'w-held', text: 'Explicitly addressed to held worker' }),
    });
    assert.equal(sayExplicitTo.status, 200);
    const explicitInput = sayExplicitTo.body.input as { targetActorId: string; ccActorIds?: string[] };
    assert.equal(explicitInput.targetActorId, 'w-held');
    assert.deepEqual(explicitInput.ccActorIds, ['agent1']);

    // Resume `w-held` -> Reply #2 (auto-routed) restores routing directly to `w-held`
    db.raw.prepare(`UPDATE actors SET status = 'idle' WHERE id = 'w-held'`).run();
    wakeups.length = 0;
    const sayAfterResume = await fetchJson(`${baseUrl}/api/issues/I3813-HELD-PREV/say`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Second reply after worker resumed' }),
    });
    assert.equal(sayAfterResume.status, 200);
    const resumedInput = sayAfterResume.body.input as { targetActorId: string; targetActorIds: string[]; ccActorIds?: string[] };
    assert.equal(resumedInput.targetActorId, 'w-held');
    assert.deepEqual(resumedInput.targetActorIds, ['w-held']);
    assert.deepEqual(resumedInput.ccActorIds, ['agent1']);
    assert.ok(wakeups.some((w) => w.actorId === 'w-held'), 'Resumed worker should be woken normally');

    // 2. executor is `parked` with no project -> routes to root (`agent1`), then back to `w-parked` after resume
    await client.request({
      op: 'issue.create',
      issue: {
        id: 'I3813-PARKED-PREV',
        num: 38142,
        title: 'Owner-visible issue with parked executor',
        status: 'doing',
        assigneeId: 'w-parked', exposeToOwner: true,
        createdBy: 'w-parked',
        projectId: null,
      },
    });

    wakeups.length = 0;
    const sayWhileParked = await fetchJson(`${baseUrl}/api/issues/I3813-PARKED-PREV/say`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'First reply while worker is parked' }),
    });
    assert.equal(sayWhileParked.status, 200);
    const parkedInput1 = sayWhileParked.body.input as { targetActorId: string; ccActorIds?: string[] };
    assert.equal(parkedInput1.targetActorId, 'agent1');
    assert.equal(parkedInput1.ccActorIds, undefined);
    assert.ok(!wakeups.some((w) => w.actorId === 'w-parked'));

    db.raw.prepare(`UPDATE actors SET status = 'idle' WHERE id = 'w-parked'`).run();
    wakeups.length = 0;
    const sayParkedResumed = await fetchJson(`${baseUrl}/api/issues/I3813-PARKED-PREV/say`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Second reply after parked worker resumed' }),
    });
    assert.equal(sayParkedResumed.status, 200);
    const parkedInput2 = sayParkedResumed.body.input as { targetActorId: string; ccActorIds?: string[] };
    assert.equal(parkedInput2.targetActorId, 'w-parked');
    assert.deepEqual(parkedInput2.ccActorIds, ['agent1']);

    // 3. Active assignee is `held` with an unrelated idle worker filer -> skips BOTH and hands off to runnable coordinator
    db.raw.prepare(`UPDATE actors SET status = 'held' WHERE id = 'w-held'`).run();
    await client.request({
      op: 'issue.create',
      issue: {
        id: 'I3813-HELD-ACTIVE',
        num: 38143,
        title: 'Held active assignee with unrelated idle worker filer',
        status: 'doing',
        assigneeId: 'w-held',
        createdBy: 'del-sim-81b7289f',
        projectId: 'proj-beta',
      },
    });

    const sayHeldActive = await fetchJson(`${baseUrl}/api/issues/I3813-HELD-ACTIVE/say`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Follow-up while active worker is held' }),
    });
    assert.equal(sayHeldActive.status, 200);
    assert.equal((sayHeldActive.body.input as Record<string, unknown>).targetActorId, 'agent1');

    // 4. Closing an Owner-visible issue whose executor is `held` routes quiet `issue.read` ack to runnable coordinator
    await client.request({
      op: 'issue.create',
      issue: {
        id: 'I3813-HELD-CLOSE',
        num: 38144,
        title: 'Close ack skips held executor',
        status: 'doing',
        assigneeId: 'w-held', exposeToOwner: true,
        createdBy: 'w-held',
        projectId: 'proj-beta',
      },
    });
    const closeHeld = await fetchJson(`${baseUrl}/api/issues/I3813-HELD-CLOSE/close`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(closeHeld.status, 200);
    assert.equal(closeHeld.body.readAckTarget, 'agent1');
  });
});

const worker = 'del-sim-w1';
const text = '蓝莓定稿只报价格';
type Message = { id: string; threadId: string; text: string };
type Trigger = { ref: string; from: string; text: string; at: number };
type History = { rounds: { reply?: Trigger; trigger: { messages: Trigger[] } }[]; directMessages?: Trigger[] };

test('direct messages retain their destination through sync, consumption and cold reads', async (t) => {
  const { baseUrl, cleanup, db, dbPath, socketPath, tracesDir, workDir } = await startGatewayStack({
    createWorkDir: true,
    seed: (db, paths) => {
      seedDefaultActors(db);
      db.raw.prepare("UPDATE actors SET model='openai/gpt-5.4', work_dir=?, budget_cents=500").run(paths.workDir);
    },
    gatewayOptions: { requireAuth: false },
  });
  t.after(cleanup);
  const say = async (text: string, to?: string) => {
    const res = await fetchJson<{ input: string; inboxSeq: number }>(baseUrl + '/api/say', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text, to }),
    });
    assert.equal(res.status, 200, res.rawText);
    return res.body;
  };
  const main = await say('黄桃对照仅报价格');
  const direct = await say(text, worker);
  const project = await say('另一个分支', 'proj1');
  const history = async (limit = 80) => {
    const res = await fetchJson<History>(baseUrl + '/api/agents/' + worker + '/rounds?limit=' + limit);
    assert.equal(res.status, 200);
    return res.body;
  };
  const original = db.raw.prepare('SELECT target_actor_id, created_at FROM inbox WHERE seq=?').get(direct.inboxSeq)!;
  assert.equal(original.target_actor_id, worker);
  const expected = { ref: direct.input, from: 'user', text, at: original.created_at };
  await t.test('survives reopening before the runner consumes it', async () => {
    assert.deepEqual((await history()).directMessages, [expected]);
  });

  let prompt = '';
  const turn = await runFixtureTurn({
    dbPath, socketPath, tracesDir, actorId: worker, sessionId: 'branch-session', runtimeMode: 'api',
    runtime: { env: { HOME: workDir } },
    provider: {
      kind: 'mock',
      async generate(req) {
        prompt = JSON.stringify(req.messages);
        return { text: '蓝莓每盒 20 元', stopReason: 'stop', toolCalls: [], usage: { inputTokens: 30, outputTokens: 2, costCents: 1 } };
      },
    },
  });
  assert.equal(turn.status, 'completed', turn.reason);
  assert.match(prompt, /蓝莓定稿只报价格/);
  assert.deepEqual(turn.drainedInboxSeqs, [direct.inboxSeq]);
  await t.test('the final API answer appears only in the worker conversation', async () => {
    const replies = (await history()).rounds.flatMap(r => r.reply ?? []);
    assert.equal(replies.length, 1);
    assert.equal(replies[0].from, worker);
    assert.equal(replies[0].text, '蓝莓每盒 20 元');
    const boot = await fetchJson<{ recentMessages: Message[] }>(baseUrl + '/api/bootstrap');
    assert.ok(!boot.body.recentMessages.some(m => m.text === replies[0].text));
  });
  const search = await fetchJson<{ hits: { target_actor_id: string }[] }>(
    baseUrl + '/api/search?q=' + encodeURIComponent('蓝莓定稿') + '&scope=issues,messages,inbox,deliverables',
  );
  assert.equal(search.body.hits[0]?.target_actor_id, worker);
  await t.test('the consumed trigger uses original text exactly once, even when the turn falls outside the page', async () => {
    const h = await history();
    assert.deepEqual(h.rounds.flatMap(r => r.trigger.messages), [expected]);
    assert.deepEqual(h.directMessages ?? [], []);
    db.raw.prepare(`INSERT INTO messages_meta (id, actor_id, role, kind, summary, created_at)
      VALUES ('tool1', ?, 'tool', 'tool', 'later step', ?)`).run(worker, Date.now() + 1);
    assert.deepEqual((await history(1)).directMessages, [expected]);
  });
  await t.test('excludes issue traffic, copies, non-Owner inputs, cancelled and future deliveries', async () => {
    const now = Date.now();
    const insert = db.raw.prepare(`INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, deliver_at, created_at)
      VALUES (?, ?, 'user_message', ?, ?, ?, ?)`);
    for (const [sender, ref, extra, delay] of [
      ['user', 'I9', {}, 0], ['user', null, { about: 'I9' }, 0], ['user', null, { cc: true }, 0],
      ['agent1', null, {}, 0], ['user', null, { cancelled: true }, 0], ['user', null, {}, 60_000],
    ] as const) {
      insert.run(worker, sender, ref, JSON.stringify({ text: 'hidden', ...extra }), now + delay, now);
    }
    const h = await history();
    assert.deepEqual(h.directMessages ?? [], []);
    assert.deepEqual(h.rounds.flatMap(r => r.trigger.messages), [expected]);
  });
  const threads = (messages: Message[]) => [main, direct, project].map(m => messages.find(x => x.id === m.input)?.threadId);
  const expectedThreads = ['main', 'actor:' + worker, 'actor:proj1'];
  await t.test('bootstrap separates the main chat, worker and project', async () => {
    const boot = await fetchJson<{ recentMessages: Message[] }>(baseUrl + '/api/bootstrap');
    assert.deepEqual(threads(boot.body.recentMessages), expectedThreads);
  });
  await t.test('incremental sync uses the same threads', async () => {
    const sync = await fetchJson<{ actions: { payload: Message }[] }>(baseUrl + '/api/sync?since=0');
    assert.deepEqual(threads(sync.body.actions.flatMap(a => a.payload ?? [])), expectedThreads);
  });
});

test('direct delegate replies survive a page boundary and use the full trace', async (t) => {
  const { baseUrl, cleanup, db, dbPath, socketPath, tracesDir, workDir } = await startGatewayStack({
    createWorkDir: true,
    seed: (db, paths) => {
      seedDefaultActors(db);
      db.raw.prepare("UPDATE actors SET model='delegate:codex', work_dir=?, budget_cents=500 WHERE id=?").run(paths.workDir, worker);
    },
    gatewayOptions: { requireAuth: false },
  });
  t.after(cleanup);
  const sent = await postJson(baseUrl + '/api/say', { text: '啥进度了，兄弟？', to: worker });
  assert.equal(sent.status, 200, sent.rawText);
  const text = '完成第一步。'.repeat(800) + '\n\n正在回归。';
  const turn = await runTurnLoop({
    dbPath, socketPath, tracesDir, actorId: worker, sessionId: 'node:branch', runtime: { env: { HOME: workDir } },
    delegateExecutor: {
      async runDelegate() {
        return { exitCode: 0, text, stderr: '', durationMs: 5, events: [] };
      },
    },
  });
  assert.equal(turn.status, 'completed', turn.reason);
  const row = db.raw.prepare("SELECT id, turn_id, created_at, summary FROM messages_meta WHERE actor_id=? AND kind='delegate'").get(worker)!;
  assert.ok(Buffer.byteLength(String(row.summary), 'utf8') <= 4096);
  assert.ok(String(row.summary).startsWith('完成第一步。'));
  assert.ok(String(row.summary).length < text.length);
  const replies = async (id: string, limit = 80) => {
    const res = await fetchJson<History>(baseUrl + '/api/agents/' + id + '/rounds?limit=' + limit);
    assert.equal(res.status, 200);
    return res.body.rounds.flatMap(r => r.reply ?? []);
  };
  const expected = { ref: row.id, from: worker, at: row.created_at, text };
  assert.deepEqual(await replies(worker, 1), [expected]);
  const insert = db.raw.prepare(`INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, created_at, meta)
    VALUES (?, ?, ?, ?, ?, 'hidden', ?, ?)`);
  const now = Date.now();
  insert.run('background', worker, 'other-turn', 'assistant', 'delegate', now, '{}');
  insert.run('system', worker, row.turn_id, 'system', 'system', now, '{}');
  db.raw.prepare("UPDATE messages_meta SET meta=json_set(meta, '$.endedByCtxPost', json('true')) WHERE id=?").run(row.id);
  insert.run('aborted', worker, row.turn_id, 'assistant', 'delegate', now, '{"aborted":true}');
  insert.run('timeout', worker, row.turn_id, 'assistant', 'delegate', now, '{"timedOut":true}');
  insert.run('mid-turn', worker, row.turn_id, 'assistant', 'assistant', now, '{"toolCalls":[{"name":"post"}]}');
  insert.run('report', worker, row.turn_id, 'assistant', 'delegate', now, '{"to":"parent"}');
  insert.run('empty-output', worker, row.turn_id, 'assistant', 'delegate', now, '{"delegateProvider":"codex","text":"delegate:codex completed"}');
  insert.run('failed', worker, row.turn_id, 'assistant', 'delegate', now, '{"failed":true}');
  insert.run('root-output', 'agent1', row.turn_id, 'assistant', 'assistant', now, '{}');
  insert.run('project-output', 'proj1', row.turn_id, 'assistant', 'delegate', now, '{}');
  assert.deepEqual(await replies(worker), [expected]);
  assert.deepEqual(await replies('agent1'), []);
  assert.deepEqual(await replies('proj1'), []);
  await t.test('suppress only a full copy of a visible parent report from the same turn', async () => {
    const report = db.raw.prepare(`INSERT INTO inbox (target_actor_id, sender_id, kind, payload, deliver_at, created_at)
      VALUES ('agent1', ?, 'message', ?, ?, ?)`);
    report.run(worker, JSON.stringify({ turnId: 'other-turn', body: text }), now, now);
    report.run(worker, JSON.stringify({ turnId: row.turn_id, body: '正在回归。' }), now, now);
    assert.deepEqual(await replies(worker), [expected]);
    report.run(worker, JSON.stringify({ turnId: row.turn_id, body: '  ' + text + '\n' }), now, now);
    assert.deepEqual(await replies(worker), []);
  });
  db.raw.prepare('UPDATE messages_meta SET trace_id = NULL WHERE id = ?').run(row.id);
  assert.deepEqual(await replies(worker), [{ ...expected, text: row.summary }]);
});

test('a running worker exposes the delivered brief before commit, then the same trigger before tools and follow-ups', async t => {
  const stack = await startGatewayStack({
    createWorkDir: true,
    seed(db, paths) {
      seedDefaultActors(db);
      db.raw.prepare(`INSERT INTO issues (id,num,title,body,status,priority,assignee_id,created_at,updated_at)
        VALUES ('I1',1,'Market','Issue summary','doing',1,?,?,?)`).run(worker, Date.now(), Date.now());
      db.raw.prepare("UPDATE actors SET issue_id='I1', model='delegate:codex', work_dir=?, budget_cents=500 WHERE id=?")
        .run(paths.workDir, worker);
    },
    gatewayOptions: { requireAuth: false },
  });
  t.after(stack.cleanup);
  const { dbPath, socketPath, tracesDir, workDir, baseUrl } = stack;
  const client = new KernelClient(socketPath);
  await client.connect();
  t.after(() => client.close());
  const post = (kind: string, payload: Record<string, unknown>) => client.request({
    op: 'inbox.post', message: { targetActorId: worker, senderId: 'agent1', kind, refId: 'I1', readUrgency: 'now', payload },
  });
  const read = async () => {
    const res = await fetchJson<History & { workerMessages?: Trigger[] }>(baseUrl + '/api/agents/' + worker + '/rounds');
    assert.equal(res.status, 200);
    return res.body;
  };
  const goal = '查清蓝莓供应地。'.repeat(550) + '最后一行';
  await post('delegate', { goal, cli: 'codex' });
  const brief = (await read()).workerMessages?.[0];
  assert.equal(brief?.text, goal);
  assert.equal(brief?.from, 'agent1');
  let during: Awaited<ReturnType<typeof read>> | undefined;
  const turn = await runTurnLoop({
    dbPath, socketPath, tracesDir, actorId: worker, sessionId: 'node:brief', runtime: { env: { HOME: workDir } },
    delegateExecutor: {
      async runDelegate(_params, emit) {
        emit?.({ type: 'tool_started', toolName: 'commandExecution', callId: 'one', input: { summary: 'run checks' } });
        emit?.({ type: 'tool_ended', toolName: 'commandExecution', callId: 'one', output: { raw: 'ok' } });
        during = await read();
        return { exitCode: 0, text: 'unpublished assistant output', stderr: '', durationMs: 5, events: [] };
      },
    },
  });
  assert.equal(turn.status, 'completed', turn.reason);
  assert.deepEqual(during?.rounds, []);
  assert.deepEqual(during?.workerMessages, [brief]);
  await post('message', { body: '再查本周数据' });
  const after = await read();
  assert.deepEqual(after.rounds.flatMap(r => r.trigger.messages), [brief]);
  assert.deepEqual(after.workerMessages?.map(m => m.text), ['再查本周数据']);
  assert.match(JSON.stringify(after), /run checks/);
  assert.doesNotMatch(JSON.stringify(after), /unpublished assistant output/);
  const boot = await fetchJson<{ recentMessages: Message[] }>(baseUrl + '/api/bootstrap');
  assert.ok(!boot.body.recentMessages.some(m => m.text.includes('蓝莓供应地') || m.text.includes('再查本周数据')));
});

test('a worker taking direct chat mid-turn links the answer to the consumed input even with --end', async t => {
  const { baseUrl, cleanup, db, dbPath, socketPath, tracesDir, workDir } = await startGatewayStack({
    createWorkDir: true,
    seed(db, paths) {
      seedDefaultActors(db);
      db.raw.prepare("UPDATE actors SET model='delegate:codex', work_dir=?, budget_cents=500 WHERE id=?").run(paths.workDir, worker);
    },
    gatewayOptions: { requireAuth: false },
  });
  t.after(cleanup);
  const client = new KernelClient(socketPath);
  await client.connect();
  t.after(() => client.close());
  const post = (senderId: string, kind: string, payload: Record<string, unknown>) =>
    client.request<{ inboxSeq: number }>({ op: 'inbox.post', message: { targetActorId: worker, senderId, kind, payload } });
  await post('agent1', 'message', { body: '验证进度' });
  let seq = 0;
  const turn = await runTurnLoop({
    dbPath, socketPath, tracesDir, actorId: worker, sessionId: 'node:take', runtime: { env: { HOME: workDir } },
    delegateExecutor: {
      async runDelegate({ turnId, dispatchGuard }) {
        seq = (await post('user', 'user_message', { text: '进度如何？', noInterrupt: true })).inboxSeq;
        const env = {
          PATH: process.env.PATH, HOME: workDir, TMPDIR: workDir, XDG_DATA_HOME: workDir,
          ...(process.env.NODE_COMPILE_CACHE ? { NODE_COMPILE_CACHE: process.env.NODE_COMPILE_CACHE } : {}),
          ...(process.env.LEAF_TEST_FAST_SQLITE ? { LEAF_TEST_FAST_SQLITE: process.env.LEAF_TEST_FAST_SQLITE } : {}),
          LEAF_STATE_DB: dbPath, LEAF_DATA_DIR: workDir, LEAF_TRACES_DIR: tracesDir,
          LEAF_KERNEL_SOCK: socketPath, LEAF_KERNEL_SOCKET: socketPath, LEAF_ACTOR_ID: worker,
          LEAF_TURN_ID: turnId, LEAF_LEASE_EPOCH: String(dispatchGuard?.leaseEpoch),
        };
        const cli = path.resolve(import.meta.dirname, '../../cli/bin/ctx.mjs');
        const ctx = (...args: string[]) => promisify(execFile)(process.execPath, [cli, ...args], { env, cwd: workDir });
        assert.match((await ctx('inbox', '--take', '--json')).stdout, /进度如何/);
        await ctx('post', '--to', 'parent', '--end', '-m', '上级报告');
        return { exitCode: 0, text: '已验证', stderr: '', durationMs: 5, events: [] };
      },
    },
  });
  assert.equal(turn.status, 'completed', turn.reason);
  const rows = db.raw.prepare("SELECT turn_id, kind, meta FROM messages_meta WHERE actor_id=? AND (id=? OR kind='delegate')").all(worker, 'inbox:' + worker + ':' + seq);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].turn_id, rows[1].turn_id);
  assert.equal(JSON.parse(String(rows.find(r => r.kind === 'user')?.meta)).midTurnInjected, true);
  assert.equal(JSON.parse(String(rows.find(r => r.kind === 'delegate')?.meta)).endedByCtxPost, true);
  const parentPost = db.raw.prepare("SELECT seq FROM inbox WHERE target_actor_id='agent1' AND sender_id=? ORDER BY seq DESC LIMIT 1").get(worker) as { seq: number };
  assert.ok(parentPost);
  const { body } = await fetchJson<History>(baseUrl + '/api/agents/' + worker + '/rounds');
  assert.deepEqual(
    body.rounds.flatMap(r => r.reply ?? []).map(r => r.text),
    [`已验证\n\n[outbound post to=agent1 id=inbox:agent1:${parentPost.seq}]\n上级报告`],
  );
  assert.deepEqual(body.rounds.flatMap(r => r.trigger.messages).filter(m => m.from === 'user').map(m => m.text), ['进度如何？']);
});
