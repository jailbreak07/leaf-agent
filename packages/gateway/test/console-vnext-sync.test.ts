import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import { KernelClient, KernelServer, openKernelDb, type KernelDb } from '../../kernel/src/index.ts';
import { inspectDeliverableMeta } from '../src/deliverables.ts';
import { GatewayRoStore, GatewayServer } from '../src/index.ts';
import { IssueNotesIndex, ReadOnlyStoreContext } from '../../store/src/index.ts';
import { publishLiveEvent } from '../src/routes/sync-and-sse.ts';
import { fetchJson, postJson, readSseEvents } from './helpers/http.ts';
import { makeTmpDir as makeTempDir } from './helpers/tmp.ts';

describe('Console vNext Wave 0 sync + live SSE compatibility (Slice C-S1)', () => {
  let tmpDir: string;
  let dbPath: string;
  let tracesDir: string;
  let socketPath: string;
  let kernelDb: KernelDb;
  let kernelServer: KernelServer;
  let gateway: GatewayServer;
  let baseUrl: string;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-gw-vnext-sync-'));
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
        .run('root', 'root', 'Leaf Root', null, null, 'idle', 'claude-opus-4-6', '/ws', -1, 120, now);
      kernelDb.raw
        .prepare(
          `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          'proj-console',
          'worker',
          'example-console',
          'root',
          'proj-console',
          'running',
          'claude-sonnet-4-6',
          '/ws/console',
          5000,
          450,
          now + 10,
        );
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
      socketPath,
      ssePollMs: 15,
      sseHeartbeatMs: 60_000,
      buildId: 'leaf-vnext@test',
    });
    const addr = await gateway.start();
    baseUrl = addr.url;
  });

  afterEach(async () => {
    if (gateway) await gateway.close();
    if (kernelServer) await kernelServer.close();
    if (kernelDb) kernelDb.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('deduplicates concurrent create retries and forwards both close and reopen key aliases', async () => {
    const url = `${baseUrl}/api/issues`;
    const title = 'Network retry';
    const [first, retry] = await Promise.all([
      postJson(url, { title, clientMutationId: 'new-issue' }),
      postJson(url, { title, idempotencyKey: 'new-issue' }),
    ]);
    assert.equal(first.status, 201);
    assert.equal(retry.status, 201);
    assert.deepEqual(first.body, retry.body);
    const id = (first.body.issue as { id: string }).id;
    assert.equal((await postJson(url, { title, clientMutationId: 'new-issue' })).body.seq, first.body.seq);
    assert.equal((await postJson(url, { title: 'Changed', clientMutationId: 'new-issue' })).status, 409);
    assert.equal(kernelDb.raw.prepare('SELECT id FROM issues WHERE title = ?').all(title).length, 1);
    for (const verb of ['close', 'reopen']) {
      const path = `${url}/${id}/${verb}`;
      const a = await postJson(path, { clientMutationId: verb });
      const b = await postJson(path, { idempotencyKey: verb });
      assert.equal(a.status, 200, a.raw);
      assert.equal(b.status, 200, b.raw);
      assert.equal(a.body.seq, b.body.seq);
    }
  });

  it('resumes partially completed dependency writes on the original issue', async t => {
    const url = `${baseUrl}/api/issues`;
    const dependency = await postJson(url, { title: 'Dependency' });
    const id = (dependency.body.issue as { id: string }).id;
    const input = { title: 'Dependent', blockedBy: [id], clientMutationId: 'with-deps' };
    const add = t.mock.method(gateway.bridge, 'addIssueDep');
    add.mock.mockImplementationOnce(async () => { throw new Error('disconnected'); });
    const failed = await postJson(url, input);
    assert.ok(failed.status >= 400);
    const retried = await postJson(url, input);
    assert.equal(retried.status, 201);
    assert.deepEqual((retried.body.issue as { blockedBy: string[] }).blockedBy, [id]);
    assert.equal(kernelDb.raw.prepare('SELECT id FROM issues WHERE title = ?').all(input.title).length, 1);
  });

  it('delivers a 20-worker burst without holes, then replays all 600 words to a new subscriber', async t => {
    // Kernel startup clears running flags left over from the previous process.
    const client = new KernelClient(socketPath);
    await client.connect();
    t.after(() => client.close());
    const turn = await client.request<{ ok: boolean }>({ op: 'turn.acquire', actorId: 'proj-console', turnId: 'reply' });
    assert.equal(turn.ok, true);
    const stream = `${baseUrl}/api/sync/stream?since=0&batch=1&liveBatch=1`;
    const workers = Array.from({ length: 20 }, (_, i) => i ? `worker-${i}` : 'proj-console');
    const words = Array.from({ length: 600 }, (_, i) => `W${String(i + 1).padStart(3, '0')} `);
    const replies = new Map<string, string>();
    let batches = 0;
    await readSseEvents(stream, {
      count: 1,
      onConnected: () => {
        for (const text of words) {
          for (const actorId of workers) publishLiveEvent(gateway.store, { actorId, turnId: 'reply', kind: 'token', text, ts: Date.now() });
        }
      },
      predicate: ev => {
        if (ev.event !== 'live' && ev.event !== 'live_batch') return false;
        assert.equal(ev.id, null);
        const items = ev.event === 'live_batch'
          ? (ev.data as unknown as { actorId: string; text: string }[])
          : [ev.data as unknown as { actorId: string; text: string }];
        if (ev.event === 'live_batch') batches++;
        for (const { actorId, text } of items) {
          replies.set(actorId, (replies.get(actorId) ?? '') + text);
        }
        return replies.size === workers.length && [...replies.values()].every(s => s.endsWith('W600 '));
      },
    });
    assert.ok(batches > 0 && batches < words.length);
    assert.deepEqual([...replies.keys()], workers);
    for (const text of replies.values()) assert.equal(text, words.join(''));
    const replay = await readSseEvents(stream, { count: 1, predicate: ev => ev.event === 'live' });
    assert.equal(replay[0]!.data.text, words.join(''));
    assert.equal(replay[0]!.data.liveSeq, 600);
  });

  it('GET /api/bootstrap returns active collections, lean issue summaries and epoch/minSeq', async () => {
    const now = Date.now();
    // A scheduled alarm should not add a separate collection to bootstrap.
    const i1 = await fetchJson(`${baseUrl}/api/issues`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: 'I101',
        num: 101,
        title: 'Blocker issue',
        body: 'Detailed blocker description for preview',
        project: 'proj-console',
        created_by: 'root',
        priority: 1,
      }),
    });
    assert.equal(i1.status, 201);

    const i2 = await fetchJson(`${baseUrl}/api/issues`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: 'I102',
        num: 102,
        title: 'Blocked issue',
        body: 'Waiting on I101',
        project: 'proj-console',
        assignee: 'proj-console',
        parent: 'I101',
        blockedBy: ['I101'],
        priority: 2,
      }),
    });
    assert.equal(i2.status, 201);

    kernelDb.inTransaction(() => {
      kernelDb.raw
        .prepare(
          `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, read_urgency, deliver_at, created_at)
           VALUES (?, ?, ?, ?, ?, 'normal', ?, ?)`,
        )
        .run(
          'proj-console',
          'user',
          'alarm',
          'I101',
          JSON.stringify({ title: 'Check build status', text: 'Check build status' }),
          now + 60_000,
          now,
        );

      kernelDb.raw
        .prepare(
          `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, read_urgency, deliver_at, created_at)
           VALUES (?, ?, ?, ?, ?, 'normal', ?, ?)`,
        )
        .run(
          'user',
          'root',
          'post',
          null,
          JSON.stringify({ text: 'Hello from Leaf Root' }),
          now,
          now,
        );
    });

    const res = await fetchJson(`${baseUrl}/api/bootstrap`);
    assert.equal(res.status, 200);
    const boot = res.body;

    // Top-level Wave 0 envelope
    assert.equal(typeof boot.epoch, 'string');
    assert.ok((boot.epoch as string).length > 0);
    assert.equal(typeof boot.minSeq, 'number');
    assert.ok((boot.minSeq as number) >= 0);
    assert.equal(typeof boot.seq, 'number');
    assert.ok((boot.seq as number) >= 2);
    assert.equal(typeof boot.serverTime, 'number');
    assert.equal(boot.build, 'leaf-vnext@test');

    assert.ok(Array.isArray(boot.actors));
    assert.ok(Array.isArray(boot.openIssues));
    assert.ok(Array.isArray(boot.issueDeps));
    for (const key of ['pendingApprovals', 'overview', 'reminders']) assert.ok(!Object.hasOwn(boot, key), key);
    assert.ok(Array.isArray(boot.recentMessages));

    // Actors: canonical camelCase only (budget -1 -> null; no legacy snake_case duplicates)
    const actors = boot.actors as Array<Record<string, unknown>>;
    const rootActor = actors.find((a) => a.id === 'root');
    const projActor = actors.find((a) => a.id === 'proj-console');
    assert.ok(rootActor);
    assert.equal(rootActor.parentId, null);
    assert.equal(rootActor.projectId, null);
    assert.equal(rootActor.workDir, '/ws');
    assert.equal(rootActor.budgetCents, null);
    assert.equal(rootActor.spentCents, 120);
    assert.equal(typeof rootActor.updatedAt, 'number');

    assert.ok(projActor);
    assert.equal(projActor.parentId, 'root');
    assert.equal(projActor.projectId, 'proj-console');
    assert.equal(projActor.budgetCents, 5000);
    for (const actor of [rootActor, projActor]) {
      for (const key of [
        'parent_id', 'project_id', 'issue_id', 'status_line', 'hold_reason',
        'work_dir', 'budget_cents', 'spent_cents', 'updated_at', 'delegated_at', 'workspace_json',
      ]) {
        assert.ok(!Object.hasOwn(actor, key), `actor must not emit duplicate legacy key ${key}`);
      }
    }

    // Issue summaries expose one set of identifiers and dependency edges.
    const issues = boot.openIssues as Array<Record<string, unknown>>;
    const issue102 = issues.find((i) => i.id === 'I102');
    assert.ok(issue102);
    assert.equal(issue102.assigneeId, 'proj-console');
    assert.equal(issue102.parentId, 'I101');
    assert.equal(issue102.bodyPreview, 'Waiting on I101');
    assert.equal(issue102.hasArtifacts, false);
    assert.equal(issue102.artifactCount, 0);
    assert.deepEqual(issue102.artifactTabs, []);
    assert.equal(issue102.latestReceipt, null);
    assert.deepEqual(issue102.blockedBy, ['I101']);
    assert.equal(typeof issue102.createdAt, 'number');
    assert.equal(typeof issue102.updatedAt, 'number');
    for (const key of [
      'project_id', 'assignee_id', 'parent_id', 'created_by', 'owner_exposed_at', 'defer_until',
      'owner_signal', 'notify_at', 'dependsOn', 'sources',
    ]) assert.ok(!Object.hasOwn(issue102, key), key);

    // issueDeps: blockerId -> blockedId
    const deps = boot.issueDeps as Array<Record<string, unknown>>;
    assert.equal(deps.length, 1);
    assert.equal(deps[0]!.id, 'I101->I102');
    assert.equal(deps[0]!.blockerId, 'I101');
    assert.equal(deps[0]!.blockedId, 'I102');
    assert.equal(deps[0]!.kind, 'blocks');
    assert.equal(typeof deps[0]!.createdAt, 'number');

    // recentMessages
    const messages = boot.recentMessages as Array<Record<string, unknown>>;
    assert.ok(messages.length >= 1);
    const rootMsg = messages.find((m) => m.text === 'Hello from Leaf Root');
    assert.ok(rootMsg);
    assert.equal(rootMsg.threadId, 'main');
    assert.equal(rootMsg.senderId, 'root');
    assert.equal(rootMsg.role, 'assistant');
    assert.equal(typeof rootMsg.createdAt, 'number');
  });

  it('GET /api/sync emits camelCase actions, advances past internal work, and enforces 410 reset on epoch/minSeq mismatch', async () => {
    const bootRes = await fetchJson(`${baseUrl}/api/bootstrap`);
    const epoch = bootRes.body.epoch as string;
    const startSeq = bootRes.body.seq as number;

    await fetchJson(`${baseUrl}/api/issues`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: 'I201',
        num: 201,
        title: 'Sync action test issue',
        project: 'proj-console',
      }),
    });

    const now = Date.now();
    kernelDb.appendSyncAction('issue_dep', 'I201:I200', 'upsert', { issueId: 'I201', blockedById: 'I200' }, now);
    kernelDb.appendSyncAction('issue_dep', 'I201:I200', 'delete', { issueId: 'I201', blockedById: 'I200' }, now);
    kernelDb.appendSyncAction('issue_dep', 'I201:I199', 'delete', {}, now);
    kernelDb.appendSyncAction('inbox', '998', 'delete', { id: '998', cancelled: true, reason: 'recalled' }, now);
    kernelDb.appendSyncAction('actor', 'proj-console', 'event', { turnId: 'turn-sync-1' }, now + 1);
    kernelDb.appendSyncAction('memory', 'mem-internal-1', 'upsert', { topic: 'internal' }, now + 2);
    const waitSeq = kernelDb.appendSyncAction('wait', 'w1', 'upsert', { nextHint: 'internal wait' }, now + 3);
    const commandSeq = kernelDb.appendSyncAction('command', 'cmd1', 'upsert', { command: 'internal command' }, now + 4);
    const lastSeq = kernelDb.appendSyncAction('wait', 'w1', 'delete', { waitId: 'w1' }, now + 5);

    const syncRes = await fetchJson(
      `${baseUrl}/api/sync?since=${startSeq}&epoch=${encodeURIComponent(epoch)}&limit=50`,
    );
    assert.equal(syncRes.status, 200);
    assert.equal(syncRes.body.epoch, epoch);
    assert.equal(typeof syncRes.body.minSeq, 'number');
    assert.equal(typeof syncRes.body.seq, 'number');
    assert.equal(syncRes.body.hasMore, false);

    const actions = syncRes.body.actions as Array<Record<string, unknown>>;
    assert.equal(syncRes.body.seq, lastSeq);
    assert.deepEqual(actions.slice(-3).map(({ seq, entityType, entityId, op, payload }) =>
      [seq, entityType, entityId, op, payload]), [
      [waitSeq, 'message', 'internal:wait:w1', 'delete', null],
      [commandSeq, 'message', 'internal:command:cmd1', 'delete', null],
      [lastSeq, 'message', 'internal:wait:w1', 'delete', null],
    ]);

    const validTypes = new Set(['issue', 'issueDep', 'actor', 'message']);
    for (const a of actions) {
      assert.ok(validTypes.has(String(a.entityType)), `Unexpected entityType: ${String(a.entityType)}`);
      assert.ok(a.op === 'upsert' || a.op === 'delete', `Unexpected op: ${String(a.op)}`);
      assert.equal(typeof a.entityId, 'string');
      assert.ok(!Object.hasOwn(a, 'entity_type') && !Object.hasOwn(a, 'entity_id'));
    }

    // Issue action has hydrated WireIssueSummary fields
    const issueAct = actions.find((a) => a.entityType === 'issue' && a.entityId === 'I201');
    assert.ok(issueAct);
    const issuePayload = issueAct.payload as Record<string, unknown>;
    assert.equal(issuePayload.id, 'I201');
    assert.equal(issuePayload.title, 'Sync action test issue');
    assert.equal(issuePayload.ownerSignal, 'quiet');
    assert.ok(!Object.hasOwn(issuePayload, 'sources'));

    // issue_dep mapped to issueDep with blockerId/blockedId
    const depAct = actions.find((a) => a.entityType === 'issueDep');
    assert.ok(depAct);
    assert.equal(depAct.entityId, 'I200->I201');
    const depPayload = depAct.payload as Record<string, unknown>;
    assert.equal(depPayload.blockerId, 'I200');
    assert.equal(depPayload.blockedId, 'I201');
    assert.ok(!Object.hasOwn(depPayload, 'issueId') && !Object.hasOwn(depPayload, 'blockedById'));
    const depDeletes = actions.filter((a) => a.entityType === 'issueDep' && a.op === 'delete');
    assert.deepEqual(depDeletes.map(({ entityId, payload }) => [entityId, payload]), [
      [depAct.entityId, null],
      ['I199->I201', null],
    ]);

    const cancelled = actions.find((a) => a.entityId === 'inbox:998');
    assert.equal(cancelled?.op, 'delete');
    assert.deepEqual(cancelled?.payload, { reason: 'recalled' });

    // actor event hydrated with actor name (prevents SyncStore sort crash) AND preserves turnId
    const actorAct = actions.find(
      (a) => a.entityType === 'actor' && (a.payload as Record<string, unknown>).turnId === 'turn-sync-1',
    );
    assert.ok(actorAct);
    assert.equal(actorAct.op, 'upsert');
    assert.equal((actorAct.payload as Record<string, unknown>).name, 'example-console');

    // Epoch mismatch -> HTTP 410 Gone with reset_required
    const badEpoch = await fetchJson(`${baseUrl}/api/sync?since=0&epoch=wrong-epoch-xyz`);
    assert.equal(badEpoch.status, 410);
    assert.equal(badEpoch.body.ok, false);
    assert.equal(badEpoch.body.code, 'reset_required');
    assert.equal(badEpoch.body.epoch, epoch);
    assert.equal(typeof badEpoch.body.minSeq, 'number');
  });

  it('streams a newly delegated worker and its running transition after bootstrap', async () => {
    const client = new KernelClient(socketPath);
    await client.connect();
    try {
      const { body } = await fetchJson(`${baseUrl}/api/bootstrap`);
      const id = 'del-sim-2186456e';
      const connected = Promise.withResolvers<void>();
      const stream = readSseEvents(`${baseUrl}/api/sync/stream?since=${body.seq}&epoch=${body.epoch}`, {
        count: 2, onConnected: connected.resolve, predicate: ev => ev.event === 'sync' && ev.data.entityId === id,
      });
      await Promise.race([connected.promise, stream]);
      await client.request({ op: 'actor.upsert', actor: { id, kind: 'worker', name: id, parentId: 'root', status: 'idle' } });
      const turn = await client.request<{ ok: boolean }>({ op: 'turn.acquire', actorId: id, turnId: 'turn-worker' });
      assert.equal(turn.ok, true);
      const events = await stream;
      assert.equal(events.length, 2);
      const action = events[1]!.data;
      assert.equal(action.entityType, 'actor');
      assert.equal(action.op, 'upsert');
      assert.equal((action.payload as Record<string, unknown>).status, 'running');
      assert.equal((action.payload as Record<string, unknown>).kind, 'worker');
    } finally {
      await client.close();
    }
  });

  it('SSE /api/sync/stream emits Wave 0 SyncActions, event: reset on epoch mismatch, and non-persistent event: live frames without advancing seq', async () => {
    const bootRes = await fetchJson(`${baseUrl}/api/bootstrap`);
    const epoch = bootRes.body.epoch as string;
    const startSeq = bootRes.body.seq as number;

    // 1. Epoch mismatch triggers event: reset
    const resetEvents = await readSseEvents(
      `${baseUrl}/api/sync/stream?since=0&epoch=stale-epoch-123`,
      { count: 1, timeoutMs: 3000 },
    );
    assert.equal(resetEvents.length, 1);
    assert.equal(resetEvents[0]!.event, 'reset');
    assert.equal(resetEvents[0]!.data.epoch, epoch);
    assert.equal(typeof resetEvents[0]!.data.minSeq, 'number');

    // 2. Normal stream receives both non-persistent event: live frames AND persistent event: sync frames
    let deliveredLive = 0;
    const streamPromise = readSseEvents(
      `${baseUrl}/api/sync/stream?since=${startSeq}&epoch=${encodeURIComponent(epoch)}`,
      {
        count: 3,
        timeoutMs: 4000,
        onConnected: () => {
          // Give subscriber registration a tick, then publish 2 live frames + 1 persistent issue sync
          setTimeout(() => {
            deliveredLive += publishLiveEvent(gateway.store, {
              actorId: 'proj-console',
              turnId: 'turn-live-1',
              kind: 'thinking',
              text: 'Inspecting Wave 0 contract',
              ts: Date.now(),
              meta: { issueId: 'I3507' },
            });
            deliveredLive += publishLiveEvent(gateway.store, {
              actorId: 'proj-console',
              turnId: 'turn-live-1',
              kind: 'tool_stdout',
              toolName: 'bash',
              text: 'PASS 6/6 ratchets',
              ts: Date.now() + 1,
              meta: { issueId: null },
            });
            void fetchJson(`${baseUrl}/api/issues`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                id: 'I301',
                num: 301,
                title: 'After live frames',
                project: 'proj-console',
              }),
            });
          }, 30);
        },
      },
    );

    const events = await streamPromise;
    assert.ok(deliveredLive >= 2);
    assert.equal(events.length, 3);

    const liveFrames = events.filter((e) => e.event === 'live');
    const syncFrames = events.filter((e) => e.event === 'sync');
    assert.equal(liveFrames.length, 2);
    assert.equal(syncFrames.length, 1);

    // Non-persistent live frames MUST NOT carry SSE id: and MUST NOT advance SQLite sync_actions seq
    for (const lf of liveFrames) {
      assert.equal(lf.id, null);
      assert.equal(lf.data.actorId, 'proj-console');
      assert.equal(lf.data.turnId, 'turn-live-1');
      assert.equal(typeof lf.data.ts, 'number');
    }
    assert.equal(liveFrames[0]!.data.kind, 'thinking');
    assert.deepEqual(liveFrames[0]!.data.meta, { issueId: 'I3507' });
    assert.equal(liveFrames[1]!.data.kind, 'tool_stdout');
    assert.equal(liveFrames[1]!.data.toolName, 'bash');
    assert.deepEqual(liveFrames[1]!.data.meta, { issueId: null });

    // Persistent sync frame has id = startSeq + 1 (not bumped by live frames) and Wave 0 camelCase fields
    const sf = syncFrames[0]!;
    assert.equal(sf.id, String(startSeq + 1));
    assert.equal(sf.data.seq, startSeq + 1);
    assert.equal(sf.data.entityType, 'issue');
    assert.equal(sf.data.entityId, 'I301');
    assert.ok(!Object.hasOwn(sf.data, 'entity_type') && !Object.hasOwn(sf.data, 'entity_id'));
    assert.equal(sf.data.op, 'upsert');
    assert.equal((sf.data.payload as Record<string, unknown>).title, 'After live frames');
    assert.equal(gateway.store.getLatestSyncSeq(), startSeq + 1);
  });

  it('P0: POST /api/say and POST /api/issues/:id/say hydrate real text & clientMutationId over /api/sync and SSE, while filtering internal harness events', async () => {
    const bootRes = await fetchJson(`${baseUrl}/api/bootstrap`);
    const epoch = bootRes.body.epoch as string;
    const startSeq = bootRes.body.seq as number;

    // Create an issue for /api/issues/:id/say
    const created = await fetchJson(`${baseUrl}/api/issues`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'I401', num: 401, title: 'Chat sync test', project: 'proj-console' }),
    });
    assert.equal(created.status, 201);

    // 1. POST /api/say with clientMutationId
    const sayRes = await fetchJson(`${baseUrl}/api/say`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Hello from main chat!', clientMutationId: 'mut-main-1' }),
    });
    assert.equal(sayRes.status, 200);
    assert.equal(sayRes.body.clientMutationId, 'mut-main-1');

    // 2. POST /api/issues/I401/say with clientMutationId
    const issueSayRes = await fetchJson(`${baseUrl}/api/issues/I401/say`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Reply on issue I401', clientMutationId: 'mut-issue-1' }),
    });
    assert.equal(issueSayRes.status, 200);
    assert.equal(issueSayRes.body.clientMutationId, 'mut-issue-1');

    // 3. Inject internal harness / system inbox events that MUST NOT pollute chat stream
    const now = Date.now();
    kernelDb.inTransaction(() => {
      const ins = kernelDb.raw.prepare(
        `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, read_urgency, deliver_at, created_at)
         VALUES (?, ?, ?, ?, ?, 'normal', ?, ?)`,
      );
      const r1 = ins.run('proj-console', 'harness', 'wait.satisfied', 'I401', JSON.stringify({ note: 'internal' }), now, now);
      kernelDb.appendSyncAction('inbox', String(r1.lastInsertRowid), 'upsert', {
        seq: Number(r1.lastInsertRowid), targetActorId: 'proj-console', senderId: 'harness', kind: 'wait.satisfied', refId: 'I401',
      }, now + 1);

      const r2 = ins.run('proj-console', 'harness', 'idle_sweep', 'I401', '{}', now, now);
      kernelDb.appendSyncAction('inbox', String(r2.lastInsertRowid), 'upsert', {
        seq: Number(r2.lastInsertRowid), targetActorId: 'proj-console', senderId: 'harness', kind: 'idle_sweep', refId: 'I401',
      }, now + 2);

      const r3 = ins.run('proj-console', 'root', 'memory.changed', null, '{}', now, now);
      kernelDb.appendSyncAction('inbox', String(r3.lastInsertRowid), 'upsert', {
        seq: Number(r3.lastInsertRowid), targetActorId: 'proj-console', senderId: 'root', kind: 'memory.changed', refId: null,
      }, now + 3);
    });

    const syncRes = await fetchJson(
      `${baseUrl}/api/sync?since=${startSeq}&epoch=${encodeURIComponent(epoch)}&limit=50`,
    );
    assert.equal(syncRes.status, 200);
    const actions = syncRes.body.actions as Array<Record<string, unknown>>;

    // Verify /api/say action carries non-empty text + clientMutationId
    const mainMsgAct = actions.find((a) => a.clientMutationId === 'mut-main-1');
    assert.ok(mainMsgAct, 'Expected sync action with clientMutationId=mut-main-1');
    assert.equal(mainMsgAct.entityType, 'message');
    assert.equal(mainMsgAct.op, 'upsert');
    const mainPayload = mainMsgAct.payload as Record<string, unknown>;
    assert.equal(mainPayload.text, 'Hello from main chat!');
    assert.equal(mainPayload.senderId, 'user');
    assert.equal(mainPayload.role, 'user');
    assert.equal(mainPayload.threadId, 'main');
    assert.equal(mainPayload.clientMutationId, 'mut-main-1');

    // Verify /api/issues/I401/say action carries non-empty text + issueId + clientMutationId
    const issueMsgAct = actions.find((a) => a.clientMutationId === 'mut-issue-1');
    assert.ok(issueMsgAct, 'Expected sync action with clientMutationId=mut-issue-1');
    assert.equal(issueMsgAct.entityType, 'message');
    assert.equal(issueMsgAct.op, 'upsert');
    const issuePayload = issueMsgAct.payload as Record<string, unknown>;
    assert.equal(issuePayload.text, 'Reply on issue I401');
    assert.equal(issuePayload.issueId, 'I401');
    assert.equal(issuePayload.threadId, 'I401');
    assert.equal(issuePayload.clientMutationId, 'mut-issue-1');

    // Verify internal harness/system events are mapped to internal no-op deletes (ZERO blank message upserts)
    const messageUpserts = actions.filter((a) => a.entityType === 'message' && a.op === 'upsert');
    assert.equal(messageUpserts.length, 2, 'Only the 2 real user messages should be message upserts');
    for (const m of messageUpserts) {
      const text = String((m.payload as Record<string, unknown>).text ?? '');
      assert.ok(text.trim().length > 0, 'Message upsert must never have blank text');
    }
    const internalDeletes = actions.filter(
      (a) => a.entityType === 'message' && a.op === 'delete' && String(a.entityId).startsWith('internal:'),
    );
    assert.ok(internalDeletes.length >= 3, 'Expected >= 3 internal harness events mapped to no-op delete');
  });

  it('keeps delegatedAt stable across bootstrap and actor sync updates', async () => {
    kernelDb.raw.exec(`
      INSERT INTO actors (id, kind, name, parent_id, issue_id, status, updated_at)
        VALUES ('worker', 'worker', 'Research', 'proj-console', 'I501', 'running', 200);
      INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, deliver_at, created_at)
        VALUES ('worker', 'proj-console', 'delegate', 'I501', '{"goal":"private assignment"}', 100, 100);
    `);
    const boot = await fetchJson(`${baseUrl}/api/bootstrap`);
    assert.equal(boot.status, 200);
    const actors = boot.body.actors as Array<Record<string, unknown>>;
    assert.equal(actors.find(a => a.id === 'worker')?.delegatedAt, 100);
    kernelDb.raw.exec("UPDATE actors SET updated_at = 300 WHERE id = 'worker'");
    kernelDb.appendSyncAction('actor', 'worker', 'upsert', {}, 300);
    const sync = await fetchJson(`${baseUrl}/api/sync?since=${boot.body.seq}&epoch=${boot.body.epoch}`);
    assert.equal(sync.status, 200);
    const actions = sync.body.actions as Array<{ entityId: string; payload: Record<string, unknown> }>;
    const worker = actions.find(a => a.entityId === 'worker')?.payload;
    assert.equal(worker?.updatedAt, 300);
    assert.equal(worker?.delegatedAt, 100);
    assert.doesNotMatch(JSON.stringify(worker), /private assignment/);
  });

  it('P1: extracts artifactTabs/hasArtifacts from issue meta.files & body links, preserves artifactTabs on /api/sync, and filters exited actors from /api/bootstrap', async () => {
    const now = Date.now();
    // Insert exited worker and exited project actors + one active worker
    kernelDb.inTransaction(() => {
      const insActor = kernelDb.raw.prepare(
        `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      insActor.run('worker-exited-1', 'worker', 'Old Worker', 'proj-console', 'proj-console', 'exited', 'claude-sonnet-4-6', '/ws', -1, 0, now);
      insActor.run('worker-closed-1', 'worker', 'Closed Worker', 'proj-console', 'proj-console', 'closed', 'claude-sonnet-4-6', '/ws', -1, 0, now);
      insActor.run('worker-active-1', 'worker', 'Active Worker', 'proj-console', 'proj-console', 'running', 'claude-sonnet-4-6', '/ws', -1, 0, now);
    });

    // Create issue with meta.files, explicit ![[embed]], and plain [[link]] (plain link MUST NOT enter artifactTabs)
    const created = await fetchJson(`${baseUrl}/api/issues`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: 'I501',
        num: 501,
        title: 'Issue with artifacts',
        body: 'Mentioned earlier at [[/ws/deliver/report.md]], embedded as primary ![[/ws/deliver/report.md|主报告]], plus unembedded [[/ws/deliver/draft.md]] and inline `![[/ws/deliver/code-example.md]]`.',
        project: 'proj-console',
        meta: {
          files: [{ path: '/ws/deliver/chart.html', name: 'chart.html', format: 'html' }],
        },
      }),
    });
    assert.equal(created.status, 201);

    // 1. /api/bootstrap filters exited/closed workers and populates hasArtifacts/artifactTabs
    const bootRes = await fetchJson(`${baseUrl}/api/bootstrap`);
    assert.equal(bootRes.status, 200);
    const actors = bootRes.body.actors as Array<Record<string, unknown>>;
    const actorIds = new Set(actors.map((a) => a.id));
    assert.ok(actorIds.has('root'));
    assert.ok(actorIds.has('proj-console'));
    assert.ok(actorIds.has('worker-active-1'));
    assert.ok(!actorIds.has('worker-exited-1'), 'Exited worker must be filtered from bootstrap');
    assert.ok(!actorIds.has('worker-closed-1'), 'Closed worker must be filtered from bootstrap');

    const openIssues = bootRes.body.openIssues as Array<Record<string, unknown>>;
    const i501 = openIssues.find((i) => i.id === 'I501');
    assert.ok(i501);
    assert.equal(i501.hasArtifacts, true);
    assert.equal(i501.artifactCount, 2);
    const bootTabs = i501.artifactTabs as Array<Record<string, unknown>>;
    assert.equal(bootTabs.length, 2);
    assert.ok(bootTabs.some((t) => t.path === '/ws/deliver/chart.html' && t.kind === 'html'));
    assert.ok(bootTabs.some((t) => t.path === '/ws/deliver/report.md' && t.kind === 'md'));
    assert.ok(!bootTabs.some((t) => t.path === '/ws/deliver/draft.md'), 'plain [[...]] link must not auto-expand into artifactTabs');
    assert.ok(!bootTabs.some((t) => t.path === '/ws/deliver/code-example.md'), 'inline backtick ![[...]] must not enter artifactTabs');

    // 2. /api/sync issue update MUST preserve artifactTabs (never wipe to [])
    const syncRes = await fetchJson(`${baseUrl}/api/sync?since=0&limit=50`);
    assert.equal(syncRes.status, 200);
    const actions = syncRes.body.actions as Array<Record<string, unknown>>;
    const issueAct = actions.find((a) => a.entityType === 'issue' && a.entityId === 'I501');
    assert.ok(issueAct);
    const issuePayload = issueAct.payload as Record<string, unknown>;
    assert.equal(issuePayload.hasArtifacts, true);
    assert.equal(issuePayload.artifactCount, 2);
    assert.equal((issuePayload.artifactTabs as unknown[]).length, 2);
  });

  it('emits delete on /api/sync when non-root actors become killed/closed/exited so incremental sync matches /api/bootstrap', async () => {
    const now = Date.now();
    kernelDb.inTransaction(() => {
      const insActor = kernelDb.raw.prepare(
        `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      insActor.run('worker-live-keep', 'worker', 'Keep Worker', 'proj-console', 'proj-console', 'idle', 'claude-sonnet-4-6', '/ws', -1, 0, now);
      insActor.run('worker-to-kill', 'worker', 'Kill Worker', 'proj-console', 'proj-console', 'running', 'claude-sonnet-4-6', '/ws', -1, 0, now);
      insActor.run('worker-to-close', 'worker', 'Close Worker', 'proj-console', 'proj-console', 'idle', 'claude-sonnet-4-6', '/ws', -1, 0, now);
      insActor.run('worker-already-exited', 'worker', 'Historical Exited', 'proj-console', 'proj-console', 'exited', 'claude-sonnet-4-6', '/ws', -1, 0, now - 5000);
    });

    const bootBefore = await fetchJson(`${baseUrl}/api/bootstrap`);
    assert.equal(bootBefore.status, 200);
    const beforeSeq = Number(bootBefore.body.seq);
    const syncedActors = new Set((bootBefore.body.actors as Array<{ id: string }>).map((a) => a.id));
    assert.ok(syncedActors.has('worker-live-keep'));
    assert.ok(syncedActors.has('worker-to-kill'));
    assert.ok(syncedActors.has('worker-to-close'));
    assert.ok(!syncedActors.has('worker-already-exited'));

    // Transition workers to terminal states + emit a historical upsert for already-exited actor + keep active actor updating
    kernelDb.inTransaction(() => {
      kernelDb.raw.prepare(`UPDATE actors SET status = 'killed', updated_at = ? WHERE id = 'worker-to-kill'`).run(now + 100);
      kernelDb.raw.prepare(`UPDATE actors SET status = 'closed', updated_at = ? WHERE id = 'worker-to-close'`).run(now + 200);
      kernelDb.raw.prepare(`UPDATE actors SET status = 'running', updated_at = ? WHERE id = 'worker-live-keep'`).run(now + 300);
    });
    kernelDb.appendSyncAction('actor', 'worker-to-kill', 'upsert', { status: 'killed' }, now + 100);
    kernelDb.appendSyncAction('actor', 'worker-to-close', 'upsert', { status: 'closed' }, now + 200);
    kernelDb.appendSyncAction('actor', 'worker-already-exited', 'upsert', { status: 'running' }, now + 250);
    kernelDb.appendSyncAction('actor', 'worker-live-keep', 'upsert', { status: 'running' }, now + 300);

    const syncRes = await fetchJson(`${baseUrl}/api/sync?since=${beforeSeq}&limit=50`);
    assert.equal(syncRes.status, 200);
    const actions = syncRes.body.actions as Array<{ entityType: string; entityId: string; op: string; payload: unknown }>;

    const killAct = actions.find((a) => a.entityType === 'actor' && a.entityId === 'worker-to-kill');
    const closeAct = actions.find((a) => a.entityType === 'actor' && a.entityId === 'worker-to-close');
    const histAct = actions.find((a) => a.entityType === 'actor' && a.entityId === 'worker-already-exited');
    const keepAct = actions.find((a) => a.entityType === 'actor' && a.entityId === 'worker-live-keep');

    assert.equal(killAct?.op, 'delete');
    assert.equal(closeAct?.op, 'delete');
    assert.equal(histAct?.op, 'delete');
    assert.equal(keepAct?.op, 'upsert');

    // Apply incremental sync actions to the pre-change bootstrap set and compare against fresh bootstrap
    for (const a of actions) {
      if (a.entityType !== 'actor') continue;
      if (a.op === 'delete') syncedActors.delete(a.entityId);
      else if (a.op === 'upsert') syncedActors.add(a.entityId);
    }

    const bootAfter = await fetchJson(`${baseUrl}/api/bootstrap`);
    assert.equal(bootAfter.status, 200);
    const freshActors = new Set((bootAfter.body.actors as Array<{ id: string }>).map((a) => a.id));
    assert.deepEqual([...syncedActors].sort(), [...freshActors].sort());
  });

  it('unifies canonical deliverable paths & counts between /api/bootstrap and /api/issues/:id', async () => {
    const created = await fetchJson(`${baseUrl}/api/issues`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: 'I3309',
        num: 3309,
        title: 'Canonical deliverable dedup test',
        body: [
          '![[/tmp/leaf-test/LeafAgent/projects/demo/report.html]]',
          '![[/tmp/leaf-test/LeafAgent/projects/demo/brief.md]]',
          '![[mac:~/LeafAgent/projects/demo/brief.md]]',
          '![[/tmp/leaf-test/LeafAgent/projects/demo/track-a.md]]',
          '[[/tmp/leaf-test/LeafAgent/projects/demo/unembedded-draft.md]]',
        ].join('\n'),
        project: 'proj-console',
      }),
    });
    assert.equal(created.status, 201);

    const bootRes = await fetchJson(`${baseUrl}/api/bootstrap`);
    const detailRes = await fetchJson(`${baseUrl}/api/issues/I3309`);
    assert.equal(bootRes.status, 200);
    assert.equal(detailRes.status, 200);

    const bootIssue = (bootRes.body.openIssues as Array<Record<string, unknown>>).find((i) => i.id === 'I3309');
    assert.ok(bootIssue);
    const bootTabs = bootIssue.artifactTabs as Array<Record<string, unknown>>;
    const detailTabs = detailRes.body.artifactTabs as Array<Record<string, unknown>>;
    const detailFiles = detailRes.body.files as Array<Record<string, unknown>>;

    assert.equal(bootIssue.artifactCount, 3);
    assert.equal(detailRes.body.artifactCount, 3);
    assert.equal(bootTabs.length, 3);
    assert.equal(detailTabs.length, 3);
    assert.equal(detailFiles.length, 4);
    assert.deepEqual(
      bootTabs.map((t) => t.path),
      detailTabs.map((t) => t.path),
    );
    assert.ok(!bootTabs.some((t) => String(t.path).includes('unembedded-draft.md')));
    assert.ok(!detailTabs.some((t) => String(t.path).includes('unembedded-draft.md')));
  });

  it('bootstrap, sync, issue detail and the artifact library agree on viewer kinds, including reply attachments', async () => {
    const expected = {
      'deliverables/I4936/sample.diff': 'diff',
      'deliverables/I4936/fix.patch': 'diff',
      'deliverables/I4936/logs.json': 'code',
      'deliverables/I4936/app.ts': 'code',
      'deliverables/I4936/readme.md': 'md',
      'deliverables/I4936/report.html': 'html',
      'deliverables/I4936/chart.png': 'image',
      'deliverables/I4936/doc.pdf': 'pdf',
      'deliverables/I4936/archive.zip': 'binary',
      'deliverables/I4936/data.csv': 'csv',
      'deliverables/I4936/notes.txt': 'txt',
    };
    const replies = {
      'deliverables/I4936/review.PATCH': 'diff',
      'deliverables/I4936/revised.json': 'code',
      'deliverables/I4936/final.pdf': 'pdf',
    };
    const metadataOnly = {
      'deliverables/I4936/thumbnail': 'image',
      'deliverables/I4936/preview': 'html',
      'deliverables/I4936/manual': 'pdf',
      'deliverables/I4936/download': 'binary',
    };
    const embeds = (files: Record<string, string>) => Object.keys(files).map((p) => `![[${p}]]`).join('\n');
    const bodyUpdatedAt = Date.now() - 1000;
    // Metadata takes precedence over duplicate embeds. Cover both legacy paths and typed files.
    const files = [
      'deliverables/I4936/fix.patch',
      { path: 'deliverables/I4936/app.ts', format: 'other' },
      { path: 'deliverables/I4936/report.html', kind: 'embed' },
      ...Object.entries(metadataOnly).map(([path, format]) => ({ path, format })),
    ];
    kernelDb.raw.prepare(
      `INSERT INTO issues (id, num, title, body, status, priority, assignee_id, created_at, updated_at, owner_exposed_at, meta)
       VALUES ('I4936', 4936, 'Artifact kinds', ?, 'doing', 2, 'root', ?, ?, ?, ?)`,
    ).run(embeds(expected), bodyUpdatedAt, bodyUpdatedAt, bodyUpdatedAt, JSON.stringify({ bodyUpdatedAt, files }));
    kernelDb.raw.prepare(
      `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, created_at, deliver_at)
       VALUES ('user', 'root', 'issue_say', 'I4936', ?, ?, 0)`,
    ).run(JSON.stringify({ text: embeds(replies) }), bodyUpdatedAt + 100);
    kernelDb.appendSyncAction('issue', 'I4936', 'upsert', {}, bodyUpdatedAt);

    type Tab = { path: string; kind: string };
    type Summary = { id: string; artifactTabs: Tab[] };
    const kinds = (tabs: Tab[]) => Object.fromEntries(tabs.map((tab) => [tab.path, tab.kind]));
    const boot = await fetchJson<{ openIssues: Summary[] }>(`${baseUrl}/api/bootstrap`);
    const sync = await fetchJson<{ actions: { entityId: string; payload: Summary }[] }>(`${baseUrl}/api/sync?since=0`);
    const detail = await fetchJson<{ artifactTabs: Tab[]; unsyncedReplyArtifacts: Tab[] }>(`${baseUrl}/api/issues/I4936`);
    const library = await fetchJson<{ items: Tab[] }>(`${baseUrl}/api/artifacts`);
    assert.equal(boot.status, 200);
    assert.equal(sync.status, 200);
    assert.equal(detail.status, 200);
    assert.equal(library.status, 200);
    const summary = boot.body.openIssues.find((issue) => issue.id === 'I4936');
    const update = sync.body.actions.find((action) => action.entityId === 'I4936');
    assert.ok(summary);
    assert.ok(update);
    assert.deepEqual(kinds(library.body.items), { ...expected, ...replies });
    assert.deepEqual(kinds(summary.artifactTabs), { ...expected, ...metadataOnly });
    assert.deepEqual(kinds(update.payload.artifactTabs), { ...expected, ...metadataOnly });
    assert.deepEqual(kinds(detail.body.artifactTabs), { ...expected, ...metadataOnly });
    assert.deepEqual(kinds(detail.body.unsyncedReplyArtifacts), replies);
  });

  it('persists a database epoch across reopens and separates rebuilt, copied and in-place restored databases', async () => {
    const file = path.join(tmpDir, 'epoch.db');
    const snapshot = path.join(tmpDir, 'vacuum.db');
    const copy = path.join(tmpDir, 'copy.db');
    const readEpoch = (file: string, snapshotPath?: string) => {
      const db = openKernelDb(file);
      try {
        if (snapshotPath) db.raw.prepare('VACUUM INTO ?').run(snapshotPath);
        const id = db.raw.prepare("SELECT val FROM kernel_meta WHERE key = 'db_epoch'").get()?.val;
        assert.ok(typeof id === 'string' && id);
        return id;
      } finally { db.close(); }
    };
    const original = readEpoch(file, snapshot);
    assert.equal(readEpoch(file), original);
    fs.copyFileSync(file, copy);
    assert.notEqual(readEpoch(copy), original);
    fs.copyFileSync(snapshot, file);
    const restored = readEpoch(file);
    assert.notEqual(restored, original);
    assert.equal(readEpoch(file), restored);
    fs.unlinkSync(file);
    assert.notEqual(readEpoch(file), restored);
  });

  it('triggers HTTP 410 reset_required on /api/sync and event: reset (sync_gap_too_large) on /api/sync/stream when latestSeq - since > LEAF_MAX_INCREMENTAL_SYNC_GAP', async () => {
    const prevGap = process.env.LEAF_MAX_INCREMENTAL_SYNC_GAP;
    process.env.LEAF_MAX_INCREMENTAL_SYNC_GAP = '5';
    try {
      const bootRes = await fetchJson(`${baseUrl}/api/bootstrap`);
      assert.equal(bootRes.status, 200);
      const epoch = bootRes.body.epoch as string;
      const startSeq = bootRes.body.seq as number;

      // Append 8 sync actions so latestSeq - startSeq = 8 > 5
      const now = Date.now();
      for (let i = 1; i <= 8; i++) {
        kernelDb.appendSyncAction(
          'actor',
          'proj-console',
          'event',
          { turnId: `turn-gap-${i}` },
          now + i,
        );
      }

      const latestSeq = gateway.store.getLatestSyncSeq();
      assert.ok(latestSeq - startSeq > 5);

      // Gap <= 5 returns HTTP 200 incremental delta
      const okSync = await fetchJson(
        `${baseUrl}/api/sync?since=${latestSeq - 5}&epoch=${encodeURIComponent(epoch)}&limit=50`,
      );
      assert.equal(okSync.status, 200);
      assert.equal(okSync.body.epoch, epoch);

      // Gap > 5 returns HTTP 410 reset_required on /api/sync
      const resetSync = await fetchJson(
        `${baseUrl}/api/sync?since=${startSeq}&epoch=${encodeURIComponent(epoch)}&limit=50`,
      );
      assert.equal(resetSync.status, 410);
      assert.equal(resetSync.body.ok, false);
      assert.equal(resetSync.body.code, 'reset_required');
      assert.equal(resetSync.body.epoch, epoch);
      assert.equal(typeof resetSync.body.minSeq, 'number');

      // Gap > 5 emits event: reset with reason sync_gap_too_large on /api/sync/stream
      const resetEvents = await readSseEvents(
        `${baseUrl}/api/sync/stream?since=${startSeq}&epoch=${encodeURIComponent(epoch)}`,
        { count: 1, timeoutMs: 3000 },
      );
      assert.equal(resetEvents.length, 1);
      assert.equal(resetEvents[0]!.event, 'reset');
      assert.equal(resetEvents[0]!.data.epoch, epoch);
      assert.equal(resetEvents[0]!.data.reason, 'sync_gap_too_large');
      assert.equal(typeof resetEvents[0]!.data.minSeq, 'number');
    } finally {
      if (prevGap === undefined) delete process.env.LEAF_MAX_INCREMENTAL_SYNC_GAP;
      else process.env.LEAF_MAX_INCREMENTAL_SYNC_GAP = prevGap;
    }
  });

  it('widens default MAX_INCREMENTAL_SYNC_GAP to 10,000 and chunks open issue_deps in buildCompatBootstrap without scanning closed-only edges', async () => {
    const prevGap = process.env.LEAF_MAX_INCREMENTAL_SYNC_GAP;
    delete process.env.LEAF_MAX_INCREMENTAL_SYNC_GAP;
    try {
      const now = Date.now();
      kernelDb.inTransaction(() => {
        const insIssue = kernelDb.raw.prepare(
          `INSERT INTO issues (id, num, title, body, status, priority, created_at, updated_at)
           VALUES (?, ?, ?, '', ?, 2, ?, ?)`,
        );
        insIssue.run('I201', 201, 'Open A', 'todo', now, now);
        insIssue.run('I202', 202, 'Open B', 'doing', now + 1, now + 1);
        insIssue.run('I203', 203, 'Closed C', 'done', now + 2, now + 2);
        insIssue.run('I204', 204, 'Closed D', 'done', now + 3, now + 3);

        const insDep = kernelDb.raw.prepare(
          `INSERT INTO issue_deps (issue_id, blocked_by_id, created_at) VALUES (?, ?, ?)`,
        );
        // Closed -> Closed (must be excluded when !includeClosed without scanning all closed edges)
        insDep.run('I204', 'I203', now + 10);
        // Closed -> Open
        insDep.run('I201', 'I203', now + 20);
        // Open -> Open
        insDep.run('I202', 'I201', now + 30);
        // Open -> Closed
        insDep.run('I204', 'I202', now + 40);
      });

      const bootRes = await fetchJson(`${baseUrl}/api/bootstrap`);
      assert.equal(bootRes.status, 200);
      const epoch = bootRes.body.epoch as string;
      const startSeq = bootRes.body.seq as number;
      const deps = bootRes.body.issueDeps as Array<{ id: string; createdAt: number }>;
      assert.deepEqual(
        deps.map((d) => d.id),
        ['I203->I201', 'I201->I202', 'I202->I204'],
      );
      const openIssues = bootRes.body.openIssues as Array<{ id: string; blockedBy?: string[] }>;
      assert.deepEqual(openIssues.find((i) => i.id === 'I201')?.blockedBy, ['I203']);
      assert.deepEqual(openIssues.find((i) => i.id === 'I202')?.blockedBy, ['I201']);

      // Append 2,500 sync actions (> old 2,000 threshold, <= new 10,000 threshold): must succeed with HTTP 200
      kernelDb.inTransaction(() => {
        for (let i = 1; i <= 2_500; i += 1) {
          kernelDb.appendSyncAction('actor', 'proj-console', 'event', { turnId: `t-${i}` }, now + 100 + i);
        }
      });
      const ok2500 = await fetchJson(
        `${baseUrl}/api/sync?since=${startSeq}&epoch=${encodeURIComponent(epoch)}&limit=50`,
      );
      assert.equal(ok2500.status, 200, 'Gap of 2,500 must be served incrementally under default 10,000 gap limit');
      assert.equal(ok2500.body.hasMore, true);

      // Advance past 10,000 total gap -> must trigger HTTP 410 reset_required
      kernelDb.inTransaction(() => {
        for (let i = 2_501; i <= 10_005; i += 1) {
          kernelDb.appendSyncAction('actor', 'proj-console', 'event', { turnId: `t-${i}` }, now + 100 + i);
        }
      });
      const reset10005 = await fetchJson(
        `${baseUrl}/api/sync?since=${startSeq}&epoch=${encodeURIComponent(epoch)}&limit=50`,
      );
      assert.equal(reset10005.status, 410);
      assert.equal(reset10005.body.code, 'reset_required');
    } finally {
      if (prevGap === undefined) delete process.env.LEAF_MAX_INCREMENTAL_SYNC_GAP;
      else process.env.LEAF_MAX_INCREMENTAL_SYNC_GAP = prevGap;
    }
  });

  it('rejects old DB cursors before, at and beyond the old seq after SQLite snapshot rollback on the same path/build', async () => {
    const now = Date.now();
    // 1. Seed initial actions up to seq ~10 with root idle, then take a SQLite snapshot via VACUUM INTO
    kernelDb.inTransaction(() => {
      for (let i = 1; i <= 10; i += 1) {
        kernelDb.appendSyncAction('issue', `I-snap-${i}`, 'upsert', { n: i }, now + i);
      }
    });
    const snapPath = path.join(tmpDir, 'snapshot.db');
    kernelDb.raw.exec(`VACUUM INTO '${snapPath.replace(/'/g, "''")}'`);

    // 2. Advance live DB: mark root running and write actions up to seq ~50
    kernelDb.inTransaction(() => {
      kernelDb.raw.prepare(`UPDATE actors SET status = 'running', updated_at = ? WHERE id = 'root'`).run(now + 100);
      kernelDb.appendSyncAction('actor', 'root', 'upsert', { status: 'running' }, now + 100);
      for (let i = 11; i <= 50; i += 1) {
        kernelDb.appendSyncAction('issue', `I-live-${i}`, 'upsert', { n: i }, now + 100 + i);
      }
    });

    const beforeBoot = await fetchJson(`${baseUrl}/api/bootstrap`);
    assert.equal(beforeBoot.status, 200);
    const epoch = String(beforeBoot.body.epoch);
    const highSeq = Number(beforeBoot.body.seq);
    assert.ok(highSeq >= 50);
    assert.equal(
      (beforeBoot.body.actors as Array<{ id: string; status: string }>).find((a) => a.id === 'root')?.status,
      'running',
    );

    // 3. Stop gateway & kernel, restore snapshot to the exact same dbPath, and restart with the same buildId
    await gateway.close();
    await kernelServer.close();
    kernelDb.close();
    for (const suffix of ['', '-wal', '-shm']) {
      fs.rmSync(`${dbPath}${suffix}`, { force: true });
    }
    fs.copyFileSync(snapPath, dbPath);

    kernelDb = openKernelDb(dbPath);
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
      socketPath,
      ssePollMs: 15,
      sseHeartbeatMs: 60_000,
      buildId: 'leaf-vnext@test',
    });
    const addr = await gateway.start();
    baseUrl = addr.url;

    // 4. Client still holding highSeq + same epoch MUST receive HTTP 410 reset_required (cursor_ahead_of_latest)
    const syncRes = await fetchJson(
      `${baseUrl}/api/sync?since=${highSeq}&epoch=${encodeURIComponent(epoch)}&limit=500`,
    );
    assert.equal(syncRes.status, 410);
    assert.equal(syncRes.body.code, 'reset_required');
    assert.equal(syncRes.body.reason, 'cursor_ahead_of_latest');
    assert.equal(syncRes.body.epoch, epoch);

    // 5. SSE /api/sync/stream with highSeq + same epoch MUST immediately emit event: reset and close
    const resetEvents = await readSseEvents(
      `${baseUrl}/api/sync/stream?since=${highSeq}&epoch=${encodeURIComponent(epoch)}`,
      { count: 1, timeoutMs: 3000 },
    );
    assert.equal(resetEvents.length, 1);
    assert.equal(resetEvents[0]!.event, 'reset');
    assert.equal(resetEvents[0]!.data.reason, 'cursor_ahead_of_latest');
    assert.equal(resetEvents[0]!.data.epoch, epoch);

    // 6. Full /api/bootstrap recovers rolled-back snapshot (seq < highSeq, root idle)
    const afterBoot = await fetchJson(`${baseUrl}/api/bootstrap`);
    assert.equal(afterBoot.status, 200);
    assert.equal(afterBoot.body.epoch, epoch);
    assert.ok(Number(afterBoot.body.seq) < highSeq);
    assert.equal(
      (afterBoot.body.actors as Array<{ id: string; status: string }>).find((a) => a.id === 'root')?.status,
      'idle',
    );

    // A restored snapshot already contained the old kernel_meta. Even once
    // unrelated writes catch up and pass the old cursor, it must stay fenced.
    const oldId = beforeBoot.body.dbEpoch, newId = afterBoot.body.dbEpoch;
    assert.ok(typeof oldId === 'string' && typeof newId === 'string' && oldId !== newId);
    const query = `since=${highSeq}&epoch=${encodeURIComponent(epoch)}`;
    type SyncResponse = { status: number; body: Record<string, unknown> };
    for (const target of [Number(afterBoot.body.seq), highSeq, highSeq + 1]) {
      kernelDb.inTransaction(() => {
        for (let n = kernelDb.getLatestSyncSeq() + 1; n <= target; n++) {
          kernelDb.appendSyncAction('actor', 'root', 'event', { n }, now + 200 + n);
        }
      });
      assert.equal(gateway.store.getLatestSyncSeq(), target);
      if (target >= highSeq) {
        const delta: SyncResponse = await fetchJson(`${baseUrl}/api/sync?${query}&dbEpoch=${newId}`);
        assert.equal(delta.status, 200);
        assert.equal(delta.body.dbEpoch, newId);
        assert.equal(delta.body.seq, target);
        assert.equal((await fetchJson(`${baseUrl}/api/sync?${query}`)).status, 200);
      }
      for (const route of ['sync', 'sync/stream']) {
        const stale: SyncResponse = await fetchJson(`${baseUrl}/api/${route}?${query}&dbEpoch=${oldId}`, {
          signal: AbortSignal.timeout(3000), headers: { 'Last-Event-ID': String(target) },
        });
        assert.equal(stale.status, 410);
        assert.equal(stale.body.code, 'reset_required');
        assert.equal(stale.body.reason, 'db_epoch_mismatch');
        assert.equal(stale.body.dbEpoch, newId);
      }
    }
    const resumed = await readSseEvents(`${baseUrl}/api/sync/stream?${query}&dbEpoch=${newId}`, { count: 2 });
    assert.equal(resumed[0]?.event, 'db_epoch');
    assert.equal(resumed[0]?.data.dbEpoch, newId);
    assert.equal(resumed[1]?.event, 'sync');
    assert.equal(resumed[1]?.id, String(highSeq + 1));

    // 7. Compaction edge case: empty sync_actions with min_retained_sync_seq watermark must NOT false-reset at minSeq - 1
    kernelDb.inTransaction(() => {
      kernelDb.raw.prepare(`DELETE FROM sync_actions`).run();
      kernelDb.raw
        .prepare(`INSERT OR REPLACE INTO kernel_meta (key, val, updated_at) VALUES ('min_retained_sync_seq', '50', ?)`)
        .run(now + 200);
    });
    const compactedBoot = await fetchJson(`${baseUrl}/api/bootstrap`);
    assert.equal(compactedBoot.status, 200);
    assert.equal(compactedBoot.body.seq, 49);
    const okAtWatermark = await fetchJson(
      `${baseUrl}/api/sync?since=49&epoch=${encodeURIComponent(epoch)}&limit=50`,
    );
    assert.equal(okAtWatermark.status, 200);
    const aheadOfWatermark = await fetchJson(
      `${baseUrl}/api/sync?since=100&epoch=${encodeURIComponent(epoch)}&limit=50`,
    );
    assert.equal(aheadOfWatermark.status, 410);
    assert.equal(aheadOfWatermark.body.reason, 'cursor_ahead_of_latest');
  });

  it('populates message receipt (deliveredAt/wokenAt/readAt/readerName) and issue latestReceipt across /api/bootstrap, /api/feed, /api/sync, and /api/issues/:id', async () => {
    const createRes = await fetchJson(`${baseUrl}/api/issues`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Receipt test issue', project: 'proj-console', assignee: 'proj-console' }),
    });
    assert.equal(createRes.status, 201);
    const issueId = String((createRes.body.issue as Record<string, unknown>).id);

    const bootBefore = await fetchJson(`${baseUrl}/api/bootstrap`);
    const sinceSeq = bootBefore.body.seq as number;
    const epoch = bootBefore.body.epoch as string;

    // 1. User posts to issueId via POST /api/issues/:id/say (undrained, target actor idle -> delivered only)
    const sayRes = await fetchJson(`${baseUrl}/api/issues/${issueId}/say`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: '请确认这条消息的回执状态', clientMutationId: 'mut-receipt-1' }),
    });
    assert.equal(sayRes.status, 200);

    // Check /api/sync delivers receipt with deliveredAt & readerName (not yet woken/read)
    const sync1 = await fetchJson(
      `${baseUrl}/api/sync?since=${sinceSeq}&epoch=${encodeURIComponent(epoch)}&limit=50`,
    );
    assert.equal(sync1.status, 200);
    const syncActions = sync1.body.actions as Array<Record<string, unknown>>;
    const msgAction = syncActions.find(
      (a) => a.entityType === 'message' && a.clientMutationId === 'mut-receipt-1',
    );
    assert.ok(msgAction, 'expected inbox message sync action');
    const msgRef = String(msgAction.entityId);
    const inboxSeq = Number(msgRef.replace(/^inbox:/, ''));
    assert.ok(inboxSeq > 0);
    const msgPayload = msgAction.payload as Record<string, unknown>;
    const syncReceipt = msgPayload.receipt as Record<string, unknown>;
    assert.ok(syncReceipt, 'expected receipt on user sync message');
    assert.equal(typeof syncReceipt.deliveredAt, 'number');
    assert.equal(syncReceipt.readAt, undefined);
    assert.equal(typeof syncReceipt.readerName, 'string');

    // Check /api/bootstrap populates recentMessages[].receipt and openIssues[].latestReceipt
    const boot1 = await fetchJson(`${baseUrl}/api/bootstrap`);
    assert.equal(boot1.status, 200);
    const bootMsgs = boot1.body.recentMessages as Array<Record<string, unknown>>;
    const bootMsg = bootMsgs.find((m) => m.id === `inbox:${inboxSeq}`);
    assert.ok(bootMsg?.receipt, 'expected receipt on bootstrap recentMessages');
    const bootIssues = boot1.body.openIssues as Array<Record<string, unknown>>;
    const bootI = bootIssues.find((i) => i.id === issueId);
    assert.ok(bootI?.latestReceipt, 'expected latestReceipt on open issue in bootstrap');
    assert.equal((bootI.latestReceipt as Record<string, unknown>).replyId, `inbox:${inboxSeq}`);

    // Check /api/feed populates receipt
    const feed1 = await fetchJson(`${baseUrl}/api/feed?limit=20`);
    assert.equal(feed1.status, 200);
    const feedItems = feed1.body.feed as Array<Record<string, unknown>>;
    const feedItem = feedItems.find((f) => f.ref === `inbox:${inboxSeq}`);
    assert.ok(feedItem?.receipt, 'expected receipt on /api/feed user item');

    // Check /api/issues/:id populates latestReceipt and replies[].receipt
    const detail1 = await fetchJson(`${baseUrl}/api/issues/${issueId}`);
    assert.equal(detail1.status, 200);
    assert.ok(detail1.body.latestReceipt, 'expected latestReceipt on /api/issues/:id');
    const replies1 = detail1.body.replies as Array<Record<string, unknown>>;
    const userReply1 = replies1.find((r) => r.ref === `inbox:${inboxSeq}`);
    assert.ok(userReply1?.receipt, 'expected receipt on /api/issues/:id user reply');

    // 2. Drain inbox row via kernel `inbox.drain` (as `ctx inbox --take` does) ->
    //    /api/sync immediately emits a message upsert with receipt.readAt, and
    //    /api/issues/:id & /api/feed agree on readAt/wokenAt without fabricating repliedAt.
    const beforeDrainSync = await fetchJson(`${baseUrl}/api/sync?since=${sinceSeq}&epoch=${encodeURIComponent(epoch)}&limit=50`);
    const cursorBeforeDrain = Number(beforeDrainSync.body.seq);
    const drainRes = await kernelServer.handleRequest({
      id: 'drain-owner-receipt',
      op: 'inbox.drain',
      ownerActorId: 'proj-console',
      seqs: [inboxSeq],
    }) as { drained?: number };
    assert.equal(drainRes.drained, 1);
    const drainedRow = kernelDb.raw.prepare(`SELECT drained_at FROM inbox WHERE seq = ?`).get(inboxSeq) as { drained_at: number };
    const drainedAt = Number(drainedRow.drained_at);
    assert.ok(drainedAt > 0, 'inbox.drain must stamp drained_at');

    const syncAfterDrain = await fetchJson(
      `${baseUrl}/api/sync?since=${cursorBeforeDrain}&epoch=${encodeURIComponent(epoch)}&limit=50`,
    );
    const drainMsgAction = (syncAfterDrain.body.actions as Array<Record<string, unknown>>).find(
      (a) => a.entityType === 'message' && a.op === 'upsert' && a.entityId === `inbox:${inboxSeq}`,
    );
    assert.ok(drainMsgAction, 'inbox.drain on Owner message must emit message upsert over /api/sync');
    const drainSyncReceipt = (drainMsgAction.payload as Record<string, unknown>).receipt as Record<string, unknown>;
    assert.equal(drainSyncReceipt.readAt, drainedAt);
    assert.equal(drainSyncReceipt.repliedAt, undefined);

    const detail2 = await fetchJson(`${baseUrl}/api/issues/${issueId}`);
    assert.equal(detail2.status, 200);
    const latest2 = detail2.body.latestReceipt as Record<string, unknown>;
    assert.equal(latest2.readAt, drainedAt);
    assert.equal(typeof latest2.wokenAt, 'number');

    const feed2 = await fetchJson(`${baseUrl}/api/feed?limit=20`);
    const feedItem2 = (feed2.body.feed as Array<Record<string, unknown>>).find(
      (f) => f.ref === `inbox:${inboxSeq}`,
    );
    assert.equal((feedItem2?.receipt as Record<string, unknown>)?.readAt, drainedAt);

    // Failed terminal settlement removes the inbox item without acknowledging a successful read.
    await fetchJson(`${baseUrl}/api/issues/${issueId}/say`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'failed message', clientMutationId: 'mut-failed' }),
    });
    const { seq: failedSeq } = kernelDb.raw.prepare(
      `SELECT seq FROM inbox WHERE ref_id = ? AND sender_id = 'user' AND target_actor_id = 'proj-console' ORDER BY seq DESC LIMIT 1`,
    ).get(issueId) as { seq: number };
    assert.ok(failedSeq > inboxSeq);
    const failedRef = `inbox:${failedSeq}`;
    const failedDrainedAt = Math.max(Date.now() + 1_000, drainedAt + 1_000);
    kernelDb.raw.prepare('UPDATE inbox SET drained_at = ? WHERE seq = ?').run(failedDrainedAt, failedSeq);
    kernelDb.raw.prepare(`INSERT INTO turn_attempts (attempt_id, actor_id, turn_id, lease_epoch, status, started_at, updated_at)
      SELECT 'failed-cli', target_actor_id, 'test-cli', 1, 'exhausted', ?, ? FROM inbox WHERE seq = ?`).run(failedDrainedAt, failedDrainedAt, failedSeq);
    kernelDb.raw.prepare(`INSERT INTO turn_attempt_inbox (attempt_id, actor_id, inbox_seq, attempt_num, status, updated_at)
      SELECT 'failed-cli', target_actor_id, seq, 1, 'exhausted', ? FROM inbox WHERE seq = ?`).run(failedDrainedAt, failedSeq);
    const failedFeed = await fetchJson(`${baseUrl}/api/feed?limit=20`);
    const failedItem = (failedFeed.body.feed as Array<Record<string, unknown>>).find((f) => f.ref === failedRef);
    const failedSync = await fetchJson(`${baseUrl}/api/sync?since=${cursorBeforeDrain}&epoch=${encodeURIComponent(epoch)}&limit=50`);
    const failedAction = (failedSync.body.actions as Array<Record<string, unknown>>).find((a) => a.entityId === failedRef);
    const failedDetail = await fetchJson(`${baseUrl}/api/issues/${issueId}`);
    const failedReply = (failedDetail.body.replies as Array<Record<string, unknown>>).find((r) => r.ref === failedRef);
    for (const receipt of [failedReply?.receipt, failedDetail.body.latestReceipt, failedItem?.receipt, (failedAction?.payload as Record<string, unknown>).receipt] as Record<string, unknown>[]) {
      assert.equal(receipt.failed, true);
      assert.equal(receipt.readAt, undefined);
    }

    // 3. Close issue -> latestReceipt clears on /api/issues/:id
    await fetchJson(`${baseUrl}/api/issues/${issueId}/close`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reason: 'done' }),
    });
    const detailClosed = await fetchJson(`${baseUrl}/api/issues/${issueId}`);
    assert.equal(detailClosed.status, 200);
    assert.equal(detailClosed.body.latestReceipt, null);
  });

  it('exposes onboardingDone boolean on /api/bootstrap (ignoring blank import strings) and returns lightweight replyMeta on ?replies=none', async () => {
    // Blank strings in desktop.imports must NOT flip onboardingDone to true
    await fetchJson(`${baseUrl}/api/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ settings: { 'desktop.imports': { codingCliIds: ['  ', ''], modelRuntimeIds: [''] } } }),
    });
    const bootBlank = await fetchJson(`${baseUrl}/api/bootstrap`);
    assert.equal(bootBlank.status, 200);
    assert.equal(typeof bootBlank.body.onboardingDone, 'boolean');

    // Configure onboarding via PUT /api/settings -> bootstrap immediately reflects onboardingDone: true
    const putRes = await fetchJson(`${baseUrl}/api/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ settings: { onboardingCompleted: true } }),
    });
    assert.equal(putRes.status, 200);
    const bootAfter = await fetchJson(`${baseUrl}/api/bootstrap`);
    assert.equal(bootAfter.status, 200);
    assert.equal(bootAfter.body.onboardingDone, true);

    // B1: GET /api/issues/:id?replies=none returns replies: [] + lightweight replyMeta for replies newer than bodyUpdatedAt
    const bodyAt = Date.now() - 5_000;
    const createRes = await fetchJson(`${baseUrl}/api/issues`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: 'Living spec drift under replies=none',
        priority: 1,
        body: 'Spec v1',
        meta: { bodyUpdatedAt: bodyAt },
      }),
    });
    assert.equal(createRes.status, 201);
    const issueId = String((createRes.body.issue as { id?: string } | undefined)?.id ?? createRes.body.id ?? '');
    assert.ok(issueId, 'expected created issue id');
    const sayRes = await fetchJson(`${baseUrl}/api/issues/${issueId}/say`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Owner follow-up after body edit' }),
    });
    assert.equal(sayRes.status, 200);
    const noRepliesRes = await fetchJson(`${baseUrl}/api/issues/${issueId}?replies=none`);
    assert.equal(noRepliesRes.status, 200);
    assert.deepEqual(noRepliesRes.body.replies, []);
    const replyMeta = noRepliesRes.body.replyMeta as Array<{ id: string; createdAt: number }> | undefined;
    assert.ok(Array.isArray(replyMeta) && replyMeta.length === 1, `expected 1 replyMeta item, got ${JSON.stringify(replyMeta)}`);
    assert.ok(replyMeta[0]!.createdAt > bodyAt);
    assert.equal((replyMeta[0] as Record<string, unknown>).text, undefined);
  });
});

describe('Slice V6-D: Gateway backend fixes (Items #3, #4, #7, #8)', () => {
  let tmpDir: string;
  let dbPath: string;
  let tracesDir: string;
  let workRoot: string;
  let server: GatewayServer;
  let baseUrl: string;
  const slowLogs: Array<Record<string, unknown>> = [];

  before(async () => {
    tmpDir = makeTempDir('leaf-v6d-');
    dbPath = path.join(tmpDir, 'state.db');
    tracesDir = path.join(tmpDir, 'traces');
    workRoot = path.join(tmpDir, 'work');
    fs.mkdirSync(tracesDir, { recursive: true });
    fs.mkdirSync(workRoot, { recursive: true });

    const kdb = openKernelDb(dbPath);
    const db = kdb.raw;
    const now = Date.now();

    // Seed actors
    db.prepare(
      `INSERT INTO actors (id, kind, name, status, updated_at) VALUES (?, ?, ?, ?, ?)`,
    ).run('agent1', 'root', 'Master', 'idle', now);
    db.prepare(
      `INSERT INTO actors (id, kind, name, parent_id, project_id, status, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run('agent200', 'worker', 'Platform', 'agent1', 'agent200', 'idle', now);

    // Seed issues with varied meta.stage + issue_deps
    const insertIssue = db.prepare(
      `INSERT INTO issues (id, num, title, body, status, priority, assignee_id, created_at, updated_at, meta)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    insertIssue.run('I10', 10, 'Doing task', 'Body of I10', 'doing', 1, 'agent200', now - 5000, now - 1000, JSON.stringify({ stage: 'doing', note: 'note1010' }));
    insertIssue.run('I11', 11, 'Review task', 'Body of I11', 'doing', 1, 'agent200', now - 4000, now - 900, JSON.stringify({ stage: 'doing' }));
    insertIssue.run('I12', 12, 'Todo task', 'Body of I12', 'todo', 2, 'agent200', now - 3000, now - 800, JSON.stringify({ stage: 'todo', blockedBy: ['I10'] }));
    insertIssue.run('I13', 13, 'Parked task', 'Body of I13', 'todo', 3, 'agent200', now - 2000, now - 700, JSON.stringify({ stage: 'parked' }));
    insertIssue.run('I14', 14, 'Null stage task', 'Body of I14', 'todo', 2, 'agent200', now - 1000, now - 600, JSON.stringify({}));

    // Add dependency in issue_deps: I11 is blocked by I10; I12 is also blocked by I11 (in addition to meta.blockedBy I10)
    db.prepare(`INSERT INTO issue_deps (issue_id, blocked_by_id, created_at) VALUES (?, ?, ?)`).run('I11', 'I10', now - 500);
    db.prepare(`INSERT INTO issue_deps (issue_id, blocked_by_id, created_at) VALUES (?, ?, ?)`).run('I12', 'I11', now - 400);

    // Seed messages_meta: real Owner input, Hook alert, Pi Plus system alert, external alert
    const insertMsg = db.prepare(
      `INSERT INTO messages_meta (id, actor_id, role, kind, summary, trace_id, token_count, cost_cents, created_at, meta)
       VALUES (?, ?, ?, ?, ?, ?, 0, 0, ?, ?)`,
    );
    insertMsg.run(
      'input9001',
      'agent1',
      'user',
      'input',
      'Owner real request',
      null,
      now - 4000,
      JSON.stringify({ content: 'Owner real request', block: 'user-aaaa' }),
    );
    insertMsg.run(
      'input9002',
      'agent1',
      'user',
      'input',
      'Hook serve-probe (serve-probe, warning): stall-seconds is 10',
      null,
      now - 3000,
      JSON.stringify({
        content: 'Hook serve-probe (serve-probe, warning): stall-seconds is 10, at or above 1 for 0s.',
        block: 'harness-5293',
      }),
    );
    insertMsg.run(
      'input9003',
      'agent1',
      'user',
      'input',
      '[Pi Plus] The deployment handoff interrupted your previous model request.',
      null,
      now - 2000,
      JSON.stringify({
        content: '[Pi Plus] The deployment handoff interrupted your previous model request.',
        block: 'harness-5294',
      }),
    );
    insertMsg.run(
      'input9004',
      'agent1',
      'user',
      'input',
      'External webhook notification payload',
      null,
      now - 1000,
      JSON.stringify({
        content: 'External webhook notification payload',
        block: 'external-d895',
      }),
    );

    // Seed inbox row referenced by ref_id
    db.prepare(
      `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, deliver_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run('agent1', 'agent200', 'message', 'message9999', JSON.stringify({ text: 'Inbox ref lookup works' }), now, now);

    // Seed view_entries row without a corresponding messages_meta row
    db.prepare(
      `INSERT INTO view_entries (actor_id, entry_id, entry_kind, position, active, token_count, trace_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, 1, 0, NULL, ?, ?)`,
    ).run('agent1', 'input9998', 'input', 1, now, now);

    kdb.close();

    server = new GatewayServer({
      host: '127.0.0.1',
      port: 0,
      stateDbPath: dbPath,
      tracesDir,
      workFileRoots: [workRoot],
      slowRequestThresholdMs: 0,
      slowLog: (entry) => slowLogs.push(entry),
    });
    const addr = await server.start();
    baseUrl = addr.url;
  });

  after(async () => {
    await server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('1. Record lookup resolves inbox ref_id, issue ID, note, view_entries, and returns structured 404 JSON for missing records', async () => {
    // Missing historical input -> structured 404 JSON
    const missRes = await fetch(`${baseUrl}/api/record/input3100764`);
    assert.equal(missRes.status, 404);
    const missBody = (await missRes.json()) as Record<string, unknown>;
    assert.equal(missBody.found, false);
    assert.equal(missBody.id, 'input3100764');
    assert.equal(missBody.kind, 'input');
    assert.equal(missBody.reason, 'not_present_in_store');
    assert.equal((missBody.error as Record<string, unknown>)?.code, 'NOT_FOUND');

    // ?quote=1 still returns graceful HTTP 200 archived fallback
    const quoteRes = await fetch(`${baseUrl}/api/record/input3100764?quote=1`);
    assert.equal(quoteRes.status, 200);
    const quoteBody = (await quoteRes.json()) as Record<string, unknown>;
    assert.equal(quoteBody.expired, true);

    // inbox.ref_id lookup
    const refRes = await fetch(`${baseUrl}/api/record/message9999`);
    assert.equal(refRes.status, 200);
    const refBody = (await refRes.json()) as Record<string, unknown>;
    assert.equal(refBody.text, 'Inbox ref lookup works');

    // direct issue ID lookup
    const issueRes = await fetch(`${baseUrl}/api/record/I10`);
    assert.equal(issueRes.status, 200);
    const issueBody = (await issueRes.json()) as Record<string, unknown>;
    assert.equal(issueBody.kind, 'issue');
    assert.equal(issueBody.text, 'Body of I10');

    // view_entries fallback lookup
    const veRes = await fetch(`${baseUrl}/api/record/input9998`);
    assert.equal(veRes.status, 200);
    const veBody = (await veRes.json()) as Record<string, unknown>;
    assert.equal(veBody.name, 'input9998');
    assert.equal(veBody.kind, 'input');
  });

  it('2. Exposes issue stage and dependencies accurately in GET /api/bootstrap and GET /api/issues', async () => {
    const bootRes = await fetch(`${baseUrl}/api/bootstrap`);
    assert.equal(bootRes.status, 200);
    const boot = (await bootRes.json()) as { openIssues: Array<Record<string, unknown>> };
    const byId = new Map(boot.openIssues.map((i) => [String(i.id), i]));

    assert.equal(byId.get('I10')?.stage, 'doing');
    assert.equal(byId.get('I10')?.column, 'doing');
    assert.deepEqual(byId.get('I10')?.blockedBy, []);

    assert.equal(byId.get('I11')?.stage, 'doing');
    assert.deepEqual(byId.get('I11')?.blockedBy, ['I10']);

    assert.equal(byId.get('I12')?.stage, 'todo');
    assert.deepEqual(byId.get('I12')?.blockedBy, ['I11', 'I10']);

    assert.equal(byId.get('I13')?.stage, 'parked');
    assert.equal(byId.get('I14')?.stage, null);

    // The list merges the same dependency edges as bootstrap.
    const listRes = await fetch(`${baseUrl}/api/issues?state=open`);
    assert.equal(listRes.status, 200);
    const list = (await listRes.json()) as { issues: Array<Record<string, unknown>> };
    const listById = new Map(list.issues.map((i) => [String(i.id), i]));
    assert.equal(listById.get('I10')?.stage, 'doing');
    assert.equal(listById.get('I11')?.stage, 'doing');
    const dependent = listById.get('I12');
    assert.ok(dependent);
    assert.deepEqual(dependent.blockedBy, ['I11', 'I10']);
    assert.equal('dependsOn' in dependent, false);
    assert.deepEqual(listById.get('I11')?.blocks, ['I12']);
    assert.equal(listById.get('I13')?.stage, 'parked');
    assert.equal(listById.get('I14')?.stage, null);
  });

  it('3. Classifies hook, system, and external alerts as role=system (never role=user / Owner)', async () => {
    const bootRes = await fetch(`${baseUrl}/api/bootstrap`);
    assert.equal(bootRes.status, 200);
    const boot = (await bootRes.json()) as { recentMessages: Array<Record<string, unknown>> };
    const msgById = new Map(boot.recentMessages.map((m) => [String(m.id), m]));

    // Real Owner message remains role='user'
    assert.equal(msgById.get('input9001')?.role, 'user');
    assert.equal(msgById.get('input9001')?.senderName, 'Owner');

    // Hook alert is role='system', kind='hook', NOT Owner
    assert.equal(msgById.get('input9002')?.role, 'system');
    assert.equal(msgById.get('input9002')?.kind, 'hook');
    assert.notEqual(msgById.get('input9002')?.senderName, 'Owner');

    // Pi Plus system notice is role='system'
    assert.equal(msgById.get('input9003')?.role, 'system');
    assert.equal(msgById.get('input9003')?.kind, 'system');

    // External alert is role='system', kind='external'
    assert.equal(msgById.get('input9004')?.role, 'system');
    assert.equal(msgById.get('input9004')?.kind, 'external');

    // GET /api/feed also marks hook/system/external items as kind='event' with human=false
    const feedRes = await fetch(`${baseUrl}/api/feed`);
    const feedBody = (await feedRes.json()) as { feed: Array<Record<string, unknown>> };
    const feedByRef = new Map(feedBody.feed.map((f) => [String(f.ref), f]));
    assert.equal(feedByRef.get('input9001')?.kind, 'user');
    assert.equal(feedByRef.get('input9002')?.kind, 'event');
    assert.equal((feedByRef.get('input9002')?.author as Record<string, unknown>)?.kind, 'hook');
    assert.equal((feedByRef.get('input9002')?.author as Record<string, unknown>)?.human, false);
  });

  it('4. Emits structured slow-request JSON with phase timings and skips sync multi-MB file reads', async () => {
    slowLogs.length = 0;
    const res = await fetch(`${baseUrl}/api/issues/I10`);
    assert.equal(res.status, 200);
    const log = slowLogs.find((e) => e.route === '/api/issues/:id' && e.issueId === 'I10');
    assert.ok(log, 'expected structured slow-request log entry');
    assert.equal(log.event, 'gateway.slow_request');
    assert.equal(log.method, 'GET');
    assert.equal(log.status, 200);
    assert.equal(typeof log.totalMs, 'number');
    const phases = log.phases as Record<string, number>;
    assert.equal(typeof phases.issueByIdMs, 'number');
    assert.equal(typeof phases.depsMs, 'number');
    assert.equal(typeof phases.historyMs, 'number');
    assert.equal(typeof phases.repliesMs, 'number');
    assert.equal(typeof phases.filesMs, 'number');

    // Large binary file (>1 MiB) uses stat-based hash without reading whole file
    const bigFile = path.join(workRoot, 'promo.mp4');
    fs.writeFileSync(bigFile, Buffer.alloc(1_200_000, 0x41));
    const bigMeta = inspectDeliverableMeta(bigFile, 'other', { roots: [workRoot] });
    assert.ok(bigMeta);
    assert.equal(bigMeta.size, 1_200_000);
    assert.equal(bigMeta.hash.length, 64);

    // Small markdown file (<=1 MiB) still computes exact content SHA-256 + title
    const smallFile = path.join(workRoot, 'report.md');
    const smallContent = '# Hello Report\nBody text\n';
    fs.writeFileSync(smallFile, smallContent);
    const smallMeta = inspectDeliverableMeta(smallFile, 'md', { roots: [workRoot] });
    assert.ok(smallMeta);
    assert.equal(smallMeta.title, 'Hello Report');
    assert.equal(smallMeta.hash, crypto.createHash('sha256').update(smallContent).digest('hex'));

    // Unindexed DB incremental update check for IssueNotesIndex
    const ro = new GatewayRoStore({ dbPath, tracesDir });
    const d1 = ro.getIssueDetail('I10');
    assert.ok(d1);
    ro.close();
  });

  it('5. IssueNotesIndex fallback sorts deterministically before truncating and rescans on maxRowid regression', () => {
    const fbDbPath = path.join(tmpDir, 'issue-notes-fallback.db');
    const kdb = openKernelDb(fbDbPath);
    const db = kdb.raw;
    const base = 1_700_000_000_000;

    // Force fallback mode by dropping the partial note indexes
    db.exec(`DROP INDEX IF EXISTS idx_messages_note_issue; DROP INDEX IF EXISTS idx_messages_note_about;`);

    const insertNote = db.prepare(
      `INSERT INTO messages_meta (id, actor_id, role, kind, summary, trace_id, token_count, cost_cents, created_at, meta)
       VALUES (?, 'agent1', 'assistant', 'note', ?, NULL, 0, 0, ?, ?)`,
    );
    const insertNoteWithRowid = db.prepare(
      `INSERT INTO messages_meta (rowid, id, actor_id, role, kind, summary, trace_id, token_count, cost_cents, created_at, meta)
       VALUES (?, ?, 'agent1', 'assistant', 'note', ?, NULL, 0, 0, ?, ?)`,
    );

    // Seed 210 notes for I99 in ascending created_at order (exceeds MAX_NOTES_PER_ISSUE=200)
    kdb.inTransaction(() => {
      for (let i = 1; i <= 210; i += 1) {
        insertNote.run(`fnote${i}`, `Fallback note ${i}`, base + i, JSON.stringify({ issue: 'I99' }));
      }
    });

    const ctx = new ReadOnlyStoreContext({ dbPath: fbDbPath, tracesDir, excludeClosedFromUnread: true });
    try {
      const idx = new IssueNotesIndex(ctx);

      // 1) Initial full scan must sort before truncating and keep the newest 200 (fnote11..fnote210)
      const first = idx.getNotesForIssue('I99', 200);
      assert.equal(first.length, 200);
      assert.equal(first[0]?.note, 'fnote11');
      assert.equal(first[199]?.note, 'fnote210');
      assert.equal(idx.getCacheStats().issueNotesFullScans, 1);
      assert.equal(idx.getCacheStats().issueNotesIncrementalUpdates, 0);

      // 2) Incremental delta at cap=200 must still incorporate newer notes and tie-break equal timestamps by rowid
      kdb.inTransaction(() => {
        insertNote.run('fnote211a', 'Tie A', base + 211, JSON.stringify({ issue: 'I99' }));
        insertNote.run('fnote211b', 'Tie B', base + 211, JSON.stringify({ issue: 'I99' }));
      });
      const second = idx.getNotesForIssue('I99', 200);
      assert.equal(second.length, 200);
      assert.equal(second[0]?.note, 'fnote13');
      assert.equal(second[198]?.note, 'fnote211a');
      assert.equal(second[199]?.note, 'fnote211b');
      assert.equal(idx.getCacheStats().issueNotesFullScans, 1);
      assert.equal(idx.getCacheStats().issueNotesIncrementalUpdates, 1);

      // 3) Insert a high-rowid note, then replace it with a lower-rowid note (same count & msgSyncSeq, lower maxRowid)
      insertNoteWithRowid.run(500, 'high_rowid_note', 'High rowid', base + 500, JSON.stringify({ issue: 'I99' }));
      const third = idx.getNotesForIssue('I99', 200);
      assert.equal(third[199]?.note, 'high_rowid_note');
      assert.equal(idx.getCacheStats().issueNotesFullScans, 1);
      assert.equal(idx.getCacheStats().issueNotesIncrementalUpdates, 2);

      // Simulate DB compaction/reset lowering maxRowid from 500 to 300 while keeping count identical
      kdb.inTransaction(() => {
        db.prepare(`DELETE FROM messages_meta WHERE rowid = 500`).run();
        insertNoteWithRowid.run(300, 'compacted_note', 'Compacted', base + 300, JSON.stringify({ issue: 'I99' }));
      });
      const fourth = idx.getNotesForIssue('I99', 200);
      assert.equal(idx.getCacheStats().issueNotesFullScans, 2, 'maxRowid regression must trigger full rescan');
      assert.ok(!fourth.some((n) => n.note === 'high_rowid_note'), 'deleted high-rowid note must not linger');
      assert.equal(fourth[199]?.note, 'compacted_note');
    } finally {
      ctx.close();
      kdb.close();
    }
  });

  it('6. preserves >400 char messages verbatim and classifies im:feishu:* as Owner in bootstrap and sync', async () => {
    const kdb = openKernelDb(dbPath);
    const longBody = `${'A'.repeat(420)} **关键结论完整保留** ${'B'.repeat(120)}`;
    const now = Date.now();
    try {
      kdb.inTransaction(() => {
        kdb.raw
          .prepare(
            `INSERT INTO inbox (target_actor_id, sender_id, kind, payload, deliver_at, created_at)
             VALUES ('root', 'im:feishu:ou_owner123', 'user_message', ?, ?, ?)`,
          )
          .run(JSON.stringify({ text: longBody }), now - 200, now - 200);
        const inboxRow = kdb.raw
          .prepare(`SELECT seq FROM inbox WHERE sender_id = 'im:feishu:ou_owner123' ORDER BY seq DESC LIMIT 1`)
          .get() as { seq: number };
        kdb.raw
          .prepare(
            `INSERT INTO sync_actions (entity_type, entity_id, op, payload, ts)
             VALUES ('inbox', ?, 'upsert', ?, ?)`,
          )
          .run(`inbox:${inboxRow.seq}`, JSON.stringify({ senderId: 'im:feishu:ou_owner123', text: longBody }), now - 100);
      });
    } finally {
      kdb.close();
    }

    const boot = (await (await fetch(`${baseUrl}/api/bootstrap`)).json()) as {
      recentMessages: Array<{ senderId: string; senderName: string; role: string; text: string }>;
    };
    const bootMsg = boot.recentMessages.find((m) => m.text.includes('关键结论完整保留'));
    assert.ok(bootMsg, 'bootstrap must include full >400 char message without truncation');
    assert.equal(bootMsg.text, longBody);
    assert.equal(bootMsg.role, 'user');
    assert.equal(bootMsg.senderId, 'user');
    assert.equal(bootMsg.senderName, 'Owner');

    const syncRes = (await (await fetch(`${baseUrl}/api/sync?since=0`)).json()) as {
      actions: Array<{ entityType: string; payload?: { senderId?: string; senderName?: string; role?: string; text?: string } }>;
    };
    const syncMsg = syncRes.actions.find((a) => a.entityType === 'message' && a.payload?.text?.includes('关键结论完整保留'));
    assert.ok(syncMsg?.payload, 'sync must include full >400 char message');
    assert.equal(syncMsg.payload.text, longBody);
    assert.equal(syncMsg.payload.role, 'user');
    assert.equal(syncMsg.payload.senderId, 'user');
    assert.equal(syncMsg.payload.senderName, 'Owner');
  });

  it('7. filters internal agent-to-agent inbox rows from sync', async () => {
    const kdb = openKernelDb(dbPath);
    const now = Date.now();
    try {
      kdb.inTransaction(() => {
        kdb.raw
          .prepare(
            `INSERT INTO inbox (target_actor_id, sender_id, kind, payload, deliver_at, created_at)
             VALUES ('agent208', 'del-sim-claude-opus-5-5-e939ec59', 'message', ?, ?, ?)`,
          )
          .run(JSON.stringify({ text: 'INTERNAL_DELEGATE_LEAK_GUARD' }), now - 50, now - 50);
        const internalRow = kdb.raw
          .prepare(`SELECT seq FROM inbox WHERE sender_id = 'del-sim-claude-opus-5-5-e939ec59' ORDER BY seq DESC LIMIT 1`)
          .get() as { seq: number };
        kdb.raw
          .prepare(
            `INSERT INTO sync_actions (entity_type, entity_id, op, payload, ts)
             VALUES ('inbox', ?, 'upsert', ?, ?)`,
          )
          .run(`inbox:${internalRow.seq}`, JSON.stringify({ senderId: 'del-sim-claude-opus-5-5-e939ec59', text: 'INTERNAL_DELEGATE_LEAK_GUARD' }), now - 40);
      });
    } finally {
      kdb.close();
    }

    const syncRes = (await (await fetch(`${baseUrl}/api/sync?since=0`)).json()) as {
      actions: Array<{ entityType: string; entityId: string; op: string; payload?: { text?: string } | null }>;
    };
    const leaked = syncRes.actions.find(
      (a) => a.entityType === 'message' && a.op === 'upsert' && a.payload?.text?.includes('INTERNAL_DELEGATE_LEAK_GUARD'),
    );
    assert.equal(leaked, undefined, 'internal agent-to-agent inbox message must NOT upsert into main chat sync');
    const noop = syncRes.actions.find((a) => a.entityId.startsWith('internal:inbox:'));
    assert.ok(noop, 'suppressed internal inbox action must emit an internal:inbox: delete noop');
    assert.equal(noop?.op, 'delete');
    assert.equal(noop?.payload, null);
    assert.equal(
      JSON.stringify(syncRes).includes('INTERNAL_DELEGATE_LEAK_GUARD'),
      false,
      'suppressed internal inbox action must not leak payload body',
    );
  });

  it('8. hydrates turn steps on both issue reply and main chat report across /api/feed, /api/feed?scope=main, /api/issues/:id, /api/bootstrap, and /api/sync', async () => {
    const kdb = openKernelDb(dbPath);
    const tBase = Date.now() - 2_000;
    const turnId = 'turn-cross-surface-http';
    const steps = [
      { kind: 'thinking', text: 'Inspecting workspace', status: 'done', ts: tBase + 100 },
      { kind: 'tool', toolName: 'read_file', detail: 'README.md', status: 'done', ts: tBase + 250 },
      { kind: 'tool', toolName: 'run_command', detail: 'npm test', status: 'done', ts: tBase + 400 },
    ];
    let issueSeq = 0;
    let mainSeq = 0;
    try {
      kdb.inTransaction(() => {
        kdb.raw
          .prepare(
            `INSERT INTO issues (id, num, title, status, priority, created_at, updated_at, owner_exposed_at)
             VALUES ('I777', 777, 'Cross-surface steps check', 'doing', 1, ?, ?, ?)`,
          )
          .run(tBase, tBase, tBase);
        kdb.raw
          .prepare(
            `INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, created_at, meta)
             VALUES ('msg-cross-surface', 'root', ?, 'assistant', 'delegate', 'done', ?, ?)`,
          )
          .run(turnId, tBase + 700, JSON.stringify({ steps, durationMs: 700 }));
        const insInbox = kdb.raw.prepare(
          `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, deliver_at, created_at)
           VALUES ('user', 'root', ?, ?, ?, ?, ?)`,
        );
        issueSeq = Number(
          insInbox.run('issue_say', 'I777', JSON.stringify({ text: 'Issue report body', turnId }), tBase + 500, tBase + 500)
            .lastInsertRowid,
        );
        mainSeq = Number(
          insInbox.run('message', null, JSON.stringify({ text: 'Main report body', turnId }), tBase + 579, tBase + 579)
            .lastInsertRowid,
        );
        const insSync = kdb.raw.prepare(
          `INSERT INTO sync_actions (entity_type, entity_id, op, payload, ts) VALUES ('inbox', ?, 'upsert', ?, ?)`,
        );
        insSync.run(`inbox:${issueSeq}`, JSON.stringify({ seq: issueSeq, turnId }), tBase + 500);
        insSync.run(`inbox:${mainSeq}`, JSON.stringify({ seq: mainSeq, turnId }), tBase + 579);
      });
    } finally {
      kdb.close();
    }

    const feedAll = (await (await fetch(`${baseUrl}/api/feed?includeSteps=1`)).json()) as {
      feed: Array<{ text: string; steps?: unknown[]; durationMs?: number }>;
    };
    const feedIssue = feedAll.feed.find((m) => m.text === 'Issue report body');
    const feedMain = feedAll.feed.find((m) => m.text === 'Main report body');
    assert.equal(feedIssue?.steps?.length, 3, '/api/feed issue report must retain pre-delivery steps');
    assert.equal(feedMain?.steps?.length, 3, '/api/feed main report must not be starved by issue report');

    const feedMainOnly = (await (await fetch(`${baseUrl}/api/feed?scope=main&includeSteps=1`)).json()) as {
      feed: Array<{ text: string; steps?: unknown[]; durationMs?: number }>;
    };
    const scopedMain = feedMainOnly.feed.find((m) => m.text === 'Main report body');
    assert.equal(scopedMain?.steps?.length, 3, '/api/feed?scope=main must retain pre-delivery steps');

    const issueDetail = (await (await fetch(`${baseUrl}/api/issues/I777`)).json()) as {
      replies: Array<{ text?: string; steps?: unknown[]; durationMs?: number }>;
    };
    const detailReply = issueDetail.replies.find((r) => r.text === 'Issue report body');
    assert.equal(detailReply?.steps?.length, 3, '/api/issues/:id reply must retain pre-delivery steps');

    const boot = (await (await fetch(`${baseUrl}/api/bootstrap`)).json()) as {
      recentMessages: Array<{ text: string; meta?: { steps?: unknown[]; durationMs?: number } }>;
    };
    const bootIssue = boot.recentMessages.find((m) => m.text === 'Issue report body');
    const bootMain = boot.recentMessages.find((m) => m.text === 'Main report body');
    assert.equal(bootIssue?.meta?.steps?.length, 3, '/api/bootstrap issue report must retain steps');
    assert.equal(bootMain?.meta?.steps?.length, 3, '/api/bootstrap main report must retain steps');

    const syncRes = (await (await fetch(`${baseUrl}/api/sync?since=0`)).json()) as {
      actions: Array<{ entityType: string; payload?: { text?: string; meta?: { steps?: unknown[] } } }>;
    };
    const syncIssue = syncRes.actions.find((a) => a.entityType === 'message' && a.payload?.text === 'Issue report body');
    const syncMain = syncRes.actions.find((a) => a.entityType === 'message' && a.payload?.text === 'Main report body');
    assert.equal(syncIssue?.payload?.meta?.steps?.length, 3, '/api/sync issue report must retain steps');
    assert.equal(syncMain?.payload?.meta?.steps?.length, 3, '/api/sync main report must retain steps');
  });

  it('9. streams and delta-syncs issue_say replies with deliverables, needs_decision, and lowercase ref_id immediately under write churn without stale /api/sync coalescing', async () => {
    const kdb = openKernelDb(dbPath);
    const tBase = Date.now();
    try {
      kdb.raw
        .prepare(
          `INSERT INTO issues (id, num, title, status, priority, created_at, updated_at, owner_exposed_at)
           VALUES ('I888', 888, 'Live issue reply sync regression', 'doing', 1, ?, ?, ?)`,
        )
        .run(tBase, tBase, tBase);

      // Trigger active write churn (>= 6 SQLite data_version bumps within 500ms) so response-cache churn detection is active.
      for (let i = 0; i < 6; i += 1) {
        kdb.raw.prepare(`UPDATE issues SET updated_at = ? WHERE id = 'I888'`).run(tBase + i + 1);
        const churnRes = await fetchJson<{ seq: number }>(`${baseUrl}/api/sync?since=0&limit=500`);
        assert.equal(churnRes.status, 200);
      }

      const boot = await fetchJson<{ epoch: string; dbEpoch: string; seq: number }>(`${baseUrl}/api/bootstrap`);
      assert.equal(boot.status, 200);
      const cursor = boot.body.seq;

      // Warm GET /api/sync?since=<cursor> with an empty delta right before the out-of-band issue_say commit.
      const emptyBefore = await fetchJson<{ seq: number; actions: unknown[] }>(
        `${baseUrl}/api/sync?since=${cursor}&epoch=${encodeURIComponent(boot.body.epoch)}&limit=500`,
      );
      assert.equal(emptyBefore.status, 200);
      assert.equal(emptyBefore.body.actions.length, 0);

      let insertedInboxSeq = 0;
      const ssePromise = readSseEvents(
        `${baseUrl}/api/sync/stream?since=${cursor}&epoch=${encodeURIComponent(boot.body.epoch)}&batch=1&liveBatch=1`,
        {
          count: 1,
          timeoutMs: 4_000,
          onConnected: () => {
            const replyAt = Date.now();
            kdb.inTransaction(() => {
              const insInbox = kdb.raw.prepare(
                `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, deliver_at, created_at)
                 VALUES ('user', 'root', 'issue_say', 'i888', ?, ?, ?)`,
              );
              insertedInboxSeq = Number(
                insInbox.run(
                  JSON.stringify({
                    text: '交付结论已就绪，请拍板：\n\n![[deliverables/I888/plan.html]]',
                    signal: 'needs_decision',
                  }),
                  replyAt,
                  replyAt,
                ).lastInsertRowid,
              );
              kdb.raw
                .prepare(`UPDATE issues SET owner_signal = 'needs_decision', notify_at = ?, updated_at = ? WHERE id = 'I888'`)
                .run(replyAt, replyAt);
              kdb.appendSyncAction(
                'inbox',
                String(insertedInboxSeq),
                'upsert',
                {
                  seq: insertedInboxSeq,
                  targetActorId: 'user',
                  senderId: 'root',
                  kind: 'issue_say',
                  refId: 'i888',
                  signal: 'needs_decision',
                },
                replyAt,
              );
              kdb.appendSyncAction(
                'issue',
                'I888',
                'event',
                { id: 'I888', updatedAt: replyAt, touchOnly: true, ownerSignal: 'needs_decision', notifyAt: replyAt },
                replyAt,
              );
            });
          },
          predicate: (ev) => {
            if (ev.event === 'sync') {
              return (ev.data as { entityType?: string }).entityType === 'message';
            }
            if (ev.event === 'sync_batch' && Array.isArray(ev.data)) {
              return (ev.data as Array<{ entityType?: string }>).some((a) => a.entityType === 'message');
            }
            return false;
          },
        },
      );

      const sseEvents = await ssePromise;
      assert.equal(sseEvents.length, 1);
      const sseActions = Array.isArray(sseEvents[0]!.data)
        ? (sseEvents[0]!.data as Array<Record<string, unknown>>)
        : [sseEvents[0]!.data];
      const sseMsg = sseActions.find((a) => a.entityType === 'message' && a.entityId === `inbox:${insertedInboxSeq}`);
      assert.ok(sseMsg, 'SSE must push newly persisted issue_say immediately');
      const ssePayload = sseMsg.payload as Record<string, unknown>;
      assert.equal(ssePayload.issueId, 'I888', 'lowercase ref_id must be canonicalized to uppercase I888');
      assert.equal(ssePayload.threadId, 'I888');
      assert.equal(ssePayload.signal, 'needs_decision');
      assert.match(String(ssePayload.text ?? ''), /deliverables\/I888\/plan\.html/);

      // Immediately fetch the SAME /api/sync URL (inside the old 250ms coalesce window): must NOT serve stale empty cache.
      const deltaAfter = await fetchJson<{
        seq: number;
        actions: Array<{ entityType: string; entityId: string; op: string; payload?: Record<string, unknown> }>;
      }>(`${baseUrl}/api/sync?since=${cursor}&epoch=${encodeURIComponent(boot.body.epoch)}&limit=500`);
      assert.equal(deltaAfter.status, 200);
      assert.ok(deltaAfter.body.seq > cursor, '/api/sync must advance cursor immediately under write churn');
      const syncMsg = deltaAfter.body.actions.find(
        (a) => a.entityType === 'message' && a.entityId === `inbox:${insertedInboxSeq}` && a.op === 'upsert',
      );
      assert.ok(syncMsg, '/api/sync must return the newly committed issue_say without waiting for coalesce window');
      assert.equal(syncMsg.payload?.issueId, 'I888');
      assert.equal(syncMsg.payload?.threadId, 'I888');
      assert.equal(syncMsg.payload?.signal, 'needs_decision');
    } finally {
      kdb.close();
    }
  });
});
