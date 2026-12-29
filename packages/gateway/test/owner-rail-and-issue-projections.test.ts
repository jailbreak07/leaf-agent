import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  KernelClient,
  KernelServer,
  openKernelDb,
} from '../../kernel/src/index.ts';
import {
  getHumanArtifactsFreshnessToken,
  getOwnerRailFreshnessToken,
  queryIssueDetail,
  queryOwnerLeftRail,
} from '../../store/src/index.ts';
import { GatewayRoStore, startGateway } from '../src/index.ts';
import { toCompatSyncActions } from '../src/routes/sync-vnext-compat.ts';
import { toCompatMessageFromFeed } from '../src/routes/sync-vnext-mappers.ts';
import { sleep, waitFor } from './helpers/async.ts';
import { createAuthedFetchJson } from './helpers/http.ts';
import { makeTmpDir } from './helpers/tmp.ts';

const fetchJson = createAuthedFetchJson('owner-secret');

async function jsonReq(
  baseUrl: string,
  method: string,
  pathname: string,
  body?: unknown,
): Promise<{ status: number; json: any }> {
  const res = await fetch(`${baseUrl}${pathname}`, {
    method,
    headers: {
      Authorization: 'Bearer owner-secret',
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, json: await res.json() };
}

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    await fn();
  }
});

async function bootOwnerRailStack(prefix: string, opts?: { ssePollMs?: number }) {
  const dir = makeTmpDir(prefix);
  const dbPath = path.join(dir, 'state.db');
  const tracesDir = path.join(dir, 'traces');
  const socketPath = path.join(dir, 'kernel.sock');
  fs.mkdirSync(tracesDir, { recursive: true });
  const db = openKernelDb(dbPath);
  const kernel = new KernelServer(db, { socketPath, tracesDir, groupCommitMs: 2 });
  await kernel.start();
  const client = new KernelClient(socketPath);
  await client.connect();
  const gateway = await startGateway({
    host: '127.0.0.1',
    port: 0,
    stateDbPath: dbPath,
    tracesDir,
    socketPath,
    authPassphrase: 'owner-secret',
    ...(opts?.ssePollMs !== undefined ? { ssePollMs: opts.ssePollMs } : {}),
  });
  const url = `http://127.0.0.1:${gateway.address().port}`;
  cleanups.push(async () => {
    await gateway.close().catch(() => {});
    await client.close().catch(() => {});
    await kernel.close().catch(() => {});
    try { db.close(); } catch { /* ignore */ }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const upsertActor = (actor: Record<string, unknown>) => client.request({ op: 'actor.upsert', actor });
  const createIssue = (issue: Record<string, unknown>) => client.request<{ id: string }>({ op: 'issue.create', issue });
  const postInbox = (message: Record<string, unknown>) =>
    client.request<{ inboxSeq: number; syncSeq: number }>({ op: 'inbox.post', message });
  return { dir, dbPath, tracesDir, db, kernel, client, gateway, url, baseUrl: url, upsertActor, createIssue, postInbox };
}

describe('Owner 2-Section Left-Rail (2-Tier Pending + Pure-Read Recent), Exact seenSeq & Request Resolution', () => {
  it('enforces 2-tier Pending (needs_reply > unread within same priority), auto-sink on read, re-float on new activity/close, and pure-read Recent', async () => {
    const { db, client, baseUrl, upsertActor, createIssue, postInbox } = await bootOwnerRailStack('leaf-owner-rail-');
    await upsertActor({ id: 'agent1', kind: 'root', name: 'Master', status: 'idle' });

    const ownerZero = await createIssue({ title: 'Owner 0-comment idea', createdBy: 'user', assigneeId: 'agent1', priority: 2 });
    const aiExposedZero = await createIssue({ title: 'Newly exposed AI issue', createdBy: 'agent1', assigneeId: 'agent1', priority: 1, exposeToOwner: true });
    const p1NeedsReply = await createIssue({ title: 'P1 needs_reply', createdBy: 'agent1', assigneeId: 'agent1', priority: 1 });
    const p1UnreadProgress = await createIssue({ title: 'P1 unread progress', createdBy: 'agent1', assigneeId: 'agent1', priority: 1 });
    const p0Unread = await createIssue({ title: 'P0 unread update', createdBy: 'agent1', assigneeId: 'agent1', priority: 0 });
    const p2NeedsReply = await createIssue({ title: 'P2 waiting on Owner', createdBy: 'agent1', assigneeId: 'agent1', priority: 2 });
    const internal = await createIssue({ title: 'Internal hidden task', createdBy: 'agent1', assigneeId: 'agent1', priority: 0 });

    const qP1 = await postInbox({ targetActorId: 'user', senderId: 'agent1', kind: 'issue_say', refId: p1NeedsReply.id, needsReply: true, payload: { issueId: p1NeedsReply.id, text: 'P1 question?' } });
    const msgP1Progress = await postInbox({ targetActorId: 'user', senderId: 'agent1', kind: 'issue_say', refId: p1UnreadProgress.id, payload: { issueId: p1UnreadProgress.id, text: 'P1 newer progress update' } });
    const msgP0 = await postInbox({ targetActorId: 'user', senderId: 'agent1', kind: 'issue_say', refId: p0Unread.id, payload: { issueId: p0Unread.id, text: 'P0 status update' } });
    const qP2 = await postInbox({ targetActorId: 'user', senderId: 'agent1', kind: 'issue_say', refId: p2NeedsReply.id, needsReply: true, payload: { issueId: p2NeedsReply.id, text: 'P2 question?' } });

    const rail1 = await jsonReq(baseUrl, 'GET', '/api/issues/owner-rail');
    assert.equal(rail1.status, 200);
    assert.deepEqual(
      rail1.json.pending.map((i: any) => [i.id, i.priority, i.attentionKind]),
      [
        [p0Unread.id, 0, 'unread'],
        [p1NeedsReply.id, 1, 'needs_reply'],
        [p1UnreadProgress.id, 1, 'unread'],
        [aiExposedZero.id, 1, 'unread'],
        [p2NeedsReply.id, 2, 'needs_reply'],
      ],
    );
    assert.deepEqual(rail1.json.recent.map((i: any) => i.id), [ownerZero.id]);
    assert.equal(rail1.json.counts.pendingNeedsReply, 2);
    assert.equal(rail1.json.counts.pendingUnread, 3);
    assert.equal([...rail1.json.pending, ...rail1.json.recent].some((i: any) => i.id === internal.id), false);

    assert.equal((await jsonReq(baseUrl, 'POST', `/api/issues/${p1NeedsReply.id}/read`, { seenSeq: qP1.inboxSeq })).status, 200);
    const p1NeedsItem = (await jsonReq(baseUrl, 'GET', '/api/issues/owner-rail')).json.pending.find((i: any) => i.id === p1NeedsReply.id);
    assert.ok(p1NeedsItem);
    assert.equal(p1NeedsItem.isUnread, false);
    assert.equal(p1NeedsItem.attentionKind, 'needs_reply');

    await jsonReq(baseUrl, 'POST', `/api/issues/${p0Unread.id}/read`, { seenSeq: msgP0.inboxSeq });
    await jsonReq(baseUrl, 'POST', `/api/issues/${aiExposedZero.id}/read`, { seenSeq: 0 });
    await jsonReq(baseUrl, 'POST', `/api/issues/${p1UnreadProgress.id}/read`, { seenSeq: msgP1Progress.inboxSeq });
    const railAfterSinks = await jsonReq(baseUrl, 'GET', '/api/issues/owner-rail');
    assert.deepEqual(railAfterSinks.json.pending.map((i: any) => i.id), [p1NeedsReply.id, p2NeedsReply.id]);
    assert.equal(railAfterSinks.json.recent.every((i: any) => !i.isUnread && i.attentionKind === null), true);
    assert.deepEqual(
      new Set(railAfterSinks.json.recent.map((i: any) => i.id)),
      new Set([ownerZero.id, p0Unread.id, p1UnreadProgress.id]),
    );

    const m1 = await postInbox({ targetActorId: 'user', senderId: 'agent1', kind: 'issue_say', refId: ownerZero.id, payload: { issueId: ownerZero.id, text: 'Progress 1' } });
    const m2 = await postInbox({ targetActorId: 'user', senderId: 'agent1', kind: 'issue_say', refId: ownerZero.id, payload: { issueId: ownerZero.id, text: 'Progress 2 arrived concurrently' } });
    const readPartial = await jsonReq(baseUrl, 'POST', `/api/issues/${ownerZero.id}/read`, { seenSeq: m1.inboxSeq, starred: true });
    assert.equal(readPartial.status, 200);
    assert.equal(readPartial.json.lastReadSeq, m1.inboxSeq);
    assert.equal(readPartial.json.starred, true);
    const ownerZeroPartial = (await jsonReq(baseUrl, 'GET', '/api/issues/owner-rail')).json.pending.find((i: any) => i.id === ownerZero.id);
    assert.ok(ownerZeroPartial);
    assert.equal(ownerZeroPartial.attentionKind, 'unread');
    assert.equal(ownerZeroPartial.isUnread, true);
    assert.equal(ownerZeroPartial.starred, true);

    await jsonReq(baseUrl, 'POST', `/api/issues/${ownerZero.id}/read`, { seenSeq: m2.inboxSeq });
    const railAfterFullRead = await jsonReq(baseUrl, 'GET', '/api/issues/owner-rail');
    assert.equal(railAfterFullRead.json.pending.some((i: any) => i.id === ownerZero.id), false);
    assert.equal(railAfterFullRead.json.recent.some((i: any) => i.id === ownerZero.id), true);

    assert.equal((await jsonReq(baseUrl, 'POST', `/api/issues/${ownerZero.id}/close`, { summary: 'Shipped via gateway close', idempotencyKey: 'gw-close-1' })).status, 200);
    const ownerClosedRecent = (await jsonReq(baseUrl, 'GET', '/api/issues/owner-rail')).json.recent.find((i: any) => i.id === ownerZero.id);
    assert.ok(ownerClosedRecent);
    assert.equal(ownerClosedRecent.isUnread, false);
    assert.equal(ownerClosedRecent.attentionKind, null);
    assert.equal(ownerClosedRecent.result, 'Shipped via gateway close');

    await client.request({
      op: 'issue.close',
      callerActorId: 'agent1',
      close: { issueId: aiExposedZero.id, status: 'done', summary: 'Completed by AI', idempotencyKey: 'ai-close-1' },
    });
    const railAfterAiClose = await jsonReq(baseUrl, 'GET', '/api/issues/owner-rail');
    assert.equal(railAfterAiClose.json.pending.some((i: any) => i.id === aiExposedZero.id), false);
    assert.equal(railAfterAiClose.json.recent.some((i: any) => i.id === aiExposedZero.id), false);
    const aiClosedDetail = await jsonReq(baseUrl, 'GET', `/api/issues/${aiExposedZero.id}`);
    assert.equal(aiClosedDetail.status, 200);
    assert.equal(aiClosedDetail.json.result, 'Completed by AI');

    await jsonReq(baseUrl, 'POST', `/api/issues/${p0Unread.id}/unread`, {});
    const railManualUnread = await jsonReq(baseUrl, 'GET', '/api/issues/owner-rail');
    assert.equal(railManualUnread.json.pending[0].id, p0Unread.id);
    assert.equal(railManualUnread.json.pending[0].attentionKind, 'unread');
    await jsonReq(baseUrl, 'POST', `/api/issues/${p0Unread.id}/read`, { seenSeq: msgP0.inboxSeq });

    assert.equal((await jsonReq(baseUrl, 'POST', `/api/issues/${p2NeedsReply.id}/say`, {
      text: 'Resolved P2',
      resolveRequests: [{ issueId: p2NeedsReply.id, requestSeq: qP2.inboxSeq, reason: 'answered' }],
    })).status, 200);
    await jsonReq(baseUrl, 'POST', `/api/issues/${p2NeedsReply.id}/read`, { seenSeq: qP2.inboxSeq });

    const mainSay = await jsonReq(baseUrl, 'POST', '/api/say', {
      text: 'Yes go ahead on P1!',
      resolveRequests: [{ issueId: p1NeedsReply.id, requestRef: 'Q1', reason: 'answered' }],
    });
    assert.equal(mainSay.status, 200);

    const finalRail = await jsonReq(baseUrl, 'GET', '/api/issues/owner-rail');
    assert.equal(finalRail.json.pending.length, 0);
    assert.equal(finalRail.json.recent.length, 5);
    assert.deepEqual(
      new Set(finalRail.json.recent.map((i: any) => i.id)),
      new Set([ownerZero.id, p0Unread.id, p1UnreadProgress.id, p1NeedsReply.id, p2NeedsReply.id]),
    );
    assert.equal(finalRail.json.recent.every((i: any) => !i.isUnread && i.attentionKind === null), true);
    for (let idx = 1; idx < finalRail.json.recent.length; idx += 1) {
      const prev = finalRail.json.recent[idx - 1];
      const curr = finalRail.json.recent[idx];
      assert.ok(prev.lastActivityAt > curr.lastActivityAt || (prev.lastActivityAt === curr.lastActivityAt && prev.num >= curr.num));
    }

    const reqRows = db.raw
      .prepare('SELECT resolved_reason, resolved_source_seq FROM owner_requests WHERE issue_id = ?')
      .all(p1NeedsReply.id) as Array<{ resolved_reason: string | null; resolved_source_seq: number | null }>;
    assert.equal(reqRows.length, 1);
    assert.equal(reqRows[0]!.resolved_reason, 'answered');
    assert.equal(reqRows[0]!.resolved_source_seq, mainSay.json.inboxSeq);

    const body = 'Review ![[deliverables/I4459/plan.html]]';
    const opened = await createIssue({ title: 'Review plan', body, createdBy: 'agent1', exposeToOwner: true, needsReply: true });
    const detailPath = `/api/issues/${opened.id}`;
    const detail = await jsonReq(baseUrl, 'GET', detailPath);
    assert.equal(detail.status, 200);
    assert.equal(detail.json.body, body);
    assert.equal(detail.json.openRequests[0].requestRef, 'Q1');
    assert.deepEqual(detail.json.replies, []);
    assert.equal(detail.json.repliesTotal, 0);
    const feed = await jsonReq(baseUrl, 'GET', '/api/feed');
    assert.equal(feed.status, 200);
    assert.equal(JSON.stringify(feed.json.feed).includes(body), false);
    const sync = await jsonReq(baseUrl, 'GET', '/api/sync?since=0&limit=500');
    assert.equal(sync.status, 200);
    assert.equal(sync.json.actions.some((a: any) => a.entityType === 'message' && JSON.stringify(a.payload).includes(body)), false);

    await postInbox({ targetActorId: 'user', senderId: 'agent1', kind: 'issue_say', refId: opened.id, payload: { issueId: opened.id, text: body } });
    const updated = await jsonReq(baseUrl, 'GET', detailPath);
    assert.equal(updated.json.repliesTotal, 1);
    assert.equal(updated.json.replies[0].text, body);
  });
});

describe('issue detail visibility & issue.closed compat mapping across bootstrap/sync', () => {
  it('hydrates a standalone root close and suppresses numeric cancellations without leaking sync payloads', () => {
    const dir = makeTmpDir('leaf-rail-single-');
    const dbPath = path.join(dir, 'state.db');
    const db = openKernelDb(dbPath);
    cleanups.push(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
    const ts = Date.now() - 5000;
    const actions = db.inTransaction(() => {
      db.raw.prepare(`INSERT INTO actors (id, kind, name, status, model, work_dir, budget_cents, spent_cents, updated_at) VALUES ('agent1', 'root', 'Master', 'idle', 'gemini-4-neon', '.', -1, 0, ?)`).run(ts);
      const insert = db.raw.prepare(`INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, read_urgency, deliver_at, created_at) VALUES ('user', 'root', 'issue.closed', 'I779', ?, 'normal', ?, ?)`);
      return [{}, { cancelled: 1 }, { _schedule: { cancelled: 1 } }, { cc: 1 }].map((flags, index) => {
        const payload = { senderId: 'root', targetActorId: 'user', kind: 'issue.closed', text: '', summary: index === 0 ? 'Standalone summary' : 'DO_NOT_EMIT', ...flags };
        const seq = Number(insert.run(JSON.stringify(payload), ts, ts).lastInsertRowid);
        return { seq, ts, entity_type: 'inbox', entity_id: String(seq), op: 'upsert', payload };
      });
    });
    const store = new GatewayRoStore({ dbPath, tracesDir: dir });
    cleanups.push(() => store.close());
    const [close] = toCompatSyncActions(store, [actions[0]!]);
    const message = close!.payload as Record<string, unknown>;
    assert.deepEqual([message.senderId, message.senderName, message.text], ['agent1', 'Master', 'Standalone summary']);
    const hidden = toCompatSyncActions(store, actions.slice(1));
    assert.deepEqual(hidden.map((action) => action.op), ['delete', 'delete', 'delete']);
    assert.ok(!JSON.stringify(hidden).includes('DO_NOT_EMIT'));
  });

  it('GET /api/issues/:id strictly blocks internal agent->worker dispatches and synthetic kinds', async () => {
    const { db, url } = await bootOwnerRailStack('leaf-gw-replies-');
    const now = Date.now() - 5_000;
    db.inTransaction(() => {
      const insActor = db.raw.prepare(`INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at) VALUES (?, ?, ?, ?, ?, 'idle', 'gemini-4-neon', '.', -1, 0, ?)`);
      insActor.run('agent1', 'root', 'Master', null, null, now);
      insActor.run('del-sim-w1', 'worker', 'Worker 1', 'agent1', null, now);
      db.raw.prepare(`INSERT INTO issues (id, num, title, body, status, priority, assignee_id, parent_id, created_at, updated_at, meta) VALUES ('I901', 901, 'Leak test', 'Body', 'doing', 1, 'agent1', NULL, ?, ?, '{}')`).run(now, now);
      const insInbox = db.raw.prepare(`INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, read_urgency, deliver_at, drained_at, created_at) VALUES (?, ?, ?, 'I901', ?, 'normal', ?, ?, ?)`);
      let ts = now;
      const post = (target: string, sender: string, kind: string, text: string) => {
        ts += 100;
        insInbox.run(target, sender, kind, JSON.stringify({ text }), ts, ts, ts);
      };
      post('del-sim-w1', 'agent1', 'message', 'SECRET_DISPATCH_PROMPT');
      post('agent1', 'del-sim-w1', 'issue_say', 'SECRET_WORKER_REPORT');
      post('user', 'harness', 'alarm', 'SECRET_ALARM');
      post('user', 'harness', 'idle_sweep', 'SECRET_SWEEP');
      post('user', 'harness', 'wait.satisfied', 'SECRET_WAIT');
      post('user', 'agent1', 'dream', 'SECRET_DREAM');
      post('user', 'agent1', 'compact', 'SECRET_COMPACT');
      post('agent1', 'user', 'issue_say', 'VISIBLE_OWNER_MSG');
      post('user', 'agent1', 'issue_say', 'VISIBLE_AGENT_REPLY');
    });

    const res = await fetchJson(`${url}/api/issues/I901`);
    assert.equal(res.status, 200);
    const replies = (res.body.replies as Array<{ text: string }>) ?? [];
    assert.equal(replies.length, 2);
    assert.deepEqual(replies.map((r) => r.text), ['VISIBLE_OWNER_MSG', 'VISIBLE_AGENT_REPLY']);
    assert.equal(JSON.stringify(res.body).includes('SECRET_'), false);
  });

  it('emits role="system", kind="issue.closed", and meta.status across both /api/bootstrap and /api/sync when Owner closes without summary', async () => {
    const { upsertActor, createIssue, url } = await bootOwnerRailStack('leaf-gw-close-');
    await upsertActor({ id: 'root', kind: 'root', name: 'Master', status: 'idle' });
    await createIssue({ id: 'I902', title: 'Owner close test', assigneeId: 'root', createdBy: 'user' });

    const sinceSeq = Number((await fetchJson(`${url}/api/sync?since=0&limit=500`)).body.seq ?? 0);
    assert.equal((await fetchJson(`${url}/api/issues/I902/close`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ status: 'done', summary: '' }) })).status, 200);

    const actions = ((await fetchJson(`${url}/api/sync?since=${sinceSeq}&limit=500`)).body.actions as Array<Record<string, unknown>>) ?? [];
    const syncClose = actions.find((a) => a.entityType === 'message' && (a.payload as Record<string, unknown> | null)?.issueId === 'I902' && (a.payload as Record<string, unknown> | null)?.kind === 'issue.closed');
    assert.ok(syncClose);
    const syncPayload = syncClose.payload as Record<string, unknown>;
    assert.equal(syncPayload.role, 'system');
    assert.equal(syncPayload.kind, 'issue.closed');
    assert.equal(syncPayload.senderName, 'Owner');
    assert.equal((syncPayload.meta as Record<string, unknown> | undefined)?.status, 'done');

    const recent = ((await fetchJson(`${url}/api/bootstrap`)).body.recentMessages as Array<Record<string, unknown>>) ?? [];
    const bootClose = recent.find((m) => m.issueId === 'I902' && m.kind === 'issue.closed');
    assert.ok(bootClose);
    assert.equal(bootClose.role, 'system');
    assert.equal(bootClose.senderName, 'Owner');
    assert.equal((bootClose.meta as Record<string, unknown> | undefined)?.status, 'done');
  });

  it('toCompatMessageFromFeed maps inboxKind="issue.closed" to role="system" with kind and meta.status', () => {
    const compat = toCompatMessageFromFeed(
      { kind: 'event', inboxKind: 'issue.closed', status: 'cancelled', at: 1_765_000_000_000, text: '', ref: 'inbox:55', from: 'user', about: 'I903', seq: 1_000_000_055 },
      new Map([['agent1', 'Master']]),
    );
    assert.equal(compat.role, 'system');
    assert.equal(compat.kind, 'issue.closed');
    assert.equal(compat.senderName, 'Owner');
    assert.deepEqual(compat.meta, { status: 'cancelled' });
  });

  it('GET /api/issues/:id?replies=none omits issue.closed from replyMeta and emits role+kind on remaining entries', async () => {
    const { db, url } = await bootOwnerRailStack('leaf-gw-reply-meta-');
    const baseTs = Date.now() - 10_000;
    db.inTransaction(() => {
      db.raw.prepare(`INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at) VALUES ('agent1', 'root', 'Master', NULL, NULL, 'idle', 'gemini-4-neon', '.', -1, 0, ?)`).run(baseTs);
      db.raw.prepare(`INSERT INTO issues (id, num, title, body, status, priority, assignee_id, parent_id, created_at, updated_at, meta) VALUES ('I777', 777, 'Closed only', 'Spec body', 'done', 1, 'agent1', NULL, ?, ?, ?)`).run(
        baseTs, baseTs + 1000, JSON.stringify({ bodyUpdatedAt: baseTs + 1000, replies: [{ id: 'legacy-close', kind: 'issue.closed', createdAt: baseTs + 2000, text: '' }, { id: 'legacy-close-2', kind: 'issue_close', createdAt: baseTs + 2500, text: '' }] }),
      );
      db.raw.prepare(`INSERT INTO issues (id, num, title, body, status, priority, assignee_id, parent_id, created_at, updated_at, meta) VALUES ('I778', 778, 'Closed with alert and reply', 'Spec body', 'done', 1, 'agent1', NULL, ?, ?, ?)`).run(baseTs, baseTs + 1000, JSON.stringify({ bodyUpdatedAt: baseTs + 1000 }));
      const insInbox = db.raw.prepare(`INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, read_urgency, deliver_at, drained_at, created_at) VALUES (?, ?, ?, ?, ?, 'normal', ?, ?, ?)`);
      insInbox.run('user', 'user', 'issue.closed', 'I777', JSON.stringify({ status: 'done', summary: '' }), baseTs + 5000, baseTs + 5000, baseTs + 5000);
      insInbox.run('user', 'user', 'issue.closed', 'I778', JSON.stringify({ status: 'done', summary: '' }), baseTs + 5000, baseTs + 5000, baseTs + 5000);
      insInbox.run('user', 'system', 'alert', 'I778', JSON.stringify({ text: 'WARN: Runtime degraded' }), baseTs + 6000, baseTs + 6000, baseTs + 6000);
      insInbox.run('agent1', 'user', 'issue_say', 'I778', JSON.stringify({ text: 'Follow-up note' }), baseTs + 7000, baseTs + 7000, baseTs + 7000);
    });

    const res777 = await fetchJson(`${url}/api/issues/I777?replies=none`);
    assert.equal(res777.status, 200);
    assert.equal(res777.body.replyMeta, undefined);

    const res778 = await fetchJson(`${url}/api/issues/I778?replies=none`);
    assert.equal(res778.status, 200);
    const meta778 = (res778.body.replyMeta as Array<Record<string, unknown>>) ?? [];
    assert.equal(meta778.length, 2);
    assert.deepEqual(meta778.map((m) => [m.role, m.kind]), [['system', 'alert'], ['user', 'user']]);
  });

  it('/api/sync and /api/bootstrap keep kind="issue.closed" for system/alert-like text, resolve root->rootId, and fallback payload.summary', async () => {
    const { db, url } = await bootOwnerRailStack('leaf-gw-sync-parity-');
    const baseTs = Date.now() - 5_000;
    db.inTransaction(() => {
      db.raw.prepare(`INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at) VALUES ('agent1', 'root', 'Master', NULL, NULL, 'idle', 'gemini-4-neon', '.', -1, 0, ?)`).run(baseTs);
      db.raw.prepare(`INSERT INTO issues (id, num, title, body, status, priority, assignee_id, parent_id, created_at, updated_at, meta) VALUES ('I779', 779, 'Sync parity close', 'Body', 'done', 1, 'agent1', NULL, ?, ?, '{}')`).run(baseTs, baseTs);
      const insInbox = db.raw.prepare(`INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, read_urgency, deliver_at, drained_at, created_at) VALUES ('user', ?, 'issue.closed', 'I779', ?, 'normal', ?, ?, ?)`);
      const insSync = db.raw.prepare(`INSERT INTO sync_actions (ts, entity_type, entity_id, op, payload) VALUES (?, 'inbox', ?, 'upsert', ?)`);
      for (const c of [
        { sender: 'system', payload: { status: 'cancelled', text: 'WARN: Runtime auto-closed', summary: 'WARN: Runtime auto-closed' }, ts: baseTs + 1000 },
        { sender: 'root', payload: { status: 'done', text: 'Hook finalize (ok)', summary: 'Hook finalize (ok)' }, ts: baseTs + 2000 },
        { sender: 'agent1', payload: { status: 'done', summary: 'Summary-only close' }, ts: baseTs + 3000 },
      ]) {
        const seq = Number(insInbox.run(c.sender, JSON.stringify(c.payload), c.ts, c.ts, c.ts).lastInsertRowid);
        insSync.run(c.ts, String(seq), JSON.stringify({ seq, targetActorId: 'user', senderId: c.sender, kind: 'issue.closed', refId: 'I779', ...c.payload }));
      }
    });

    const boot = await fetchJson(`${url}/api/bootstrap`);
    const sync = await fetchJson(`${url}/api/sync?since=0&limit=500`);
    const issueDetail = await fetchJson(`${url}/api/issues/I779`);
    const bootCloses = ((boot.body.recentMessages as Array<Record<string, unknown>>) ?? []).filter((m) => m.issueId === 'I779');
    const syncCloses = ((sync.body.actions as Array<Record<string, unknown>>) ?? []).filter((a) => a.entityType === 'message' && (a.payload as Record<string, unknown> | null)?.issueId === 'I779').map((a) => a.payload as Record<string, unknown>);
    const project = (m: Record<string, unknown>) => ({
      id: m.id, senderId: m.senderId, senderName: m.senderName, role: m.role, kind: m.kind, text: m.text,
      status: (m.meta as Record<string, unknown> | undefined)?.status, metaKind: (m.meta as Record<string, unknown> | undefined)?.kind,
    });

    assert.equal(bootCloses.length, 3);
    assert.equal(syncCloses.length, 3);
    assert.deepEqual(syncCloses.map(project), bootCloses.map(project));
    assert.deepEqual(
      syncCloses.map((m) => [m.senderId, m.senderName, m.role, m.kind, m.text, (m.meta as Record<string, unknown> | undefined)?.status]),
      [
        ['system', 'system', 'system', 'issue.closed', 'WARN: Runtime auto-closed', 'cancelled'],
        ['agent1', 'Master', 'system', 'issue.closed', 'Hook finalize (ok)', 'done'],
        ['agent1', 'Master', 'system', 'issue.closed', 'Summary-only close', 'done'],
      ],
    );
    assert.ok(((issueDetail.body.replies as Array<{ text: string }>) ?? []).some((r) => r.text === 'Summary-only close'));
  });

  it('GatewayRoStore caches expire automatically for future-delivered Owner issue message and main-thread message', async () => {
    const dir = makeTmpDir('leaf-gw-ttl-');
    const dbPath = path.join(dir, 'state.db');
    const tracesDir = path.join(dir, 'traces');
    fs.mkdirSync(tracesDir, { recursive: true });
    const db = openKernelDb(dbPath);
    const store = new GatewayRoStore({ dbPath, tracesDir });
    cleanups.push(() => { store.close(); db.close(); fs.rmSync(dir, { recursive: true, force: true }); });

    const now = Date.now();
    const deliverAt = now + 120;
    db.inTransaction(() => {
      db.raw.prepare(`INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at) VALUES ('agent1', 'root', 'Master', NULL, NULL, 'idle', 'gemini-4-neon', '.', -1, 0, ?)`).run(now);
      db.raw.prepare(`INSERT INTO issues (id, num, title, body, status, priority, assignee_id, parent_id, created_at, updated_at, meta) VALUES ('I880', 880, 'Future TTL issue', 'Body', 'doing', 1, 'agent1', NULL, ?, ?, '{}')`).run(now, now);
      const insInbox = db.raw.prepare(`INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, read_urgency, deliver_at, drained_at, created_at) VALUES (?, ?, ?, ?, ?, 'normal', ?, NULL, ?)`);
      insInbox.run('agent1', 'user', 'issue_say', 'I880', JSON.stringify({ text: 'FUTURE_OWNER_ISSUE_TTL' }), deliverAt, now);
      insInbox.run('user', 'agent1', 'message', null, JSON.stringify({ text: 'FUTURE_MAIN_THREAD_TTL' }), deliverAt, now);
    });

    assert.equal(store.getIssueDetail('I880')?.replies.some((r) => r.text === 'FUTURE_OWNER_ISSUE_TTL'), false);
    assert.equal(store.getFeed({ limit: 50, includeIssues: false }).feed.some((f) => f.text === 'FUTURE_MAIN_THREAD_TTL'), false);

    await sleep(Math.max(10, deliverAt - Date.now() + 40));
    assert.equal(store.getIssueDetail('I880')?.replies.some((r) => r.text === 'FUTURE_OWNER_ISSUE_TTL'), true);
    assert.equal(store.getFeed({ limit: 50, includeIssues: false }).feed.some((f) => f.text === 'FUTURE_MAIN_THREAD_TTL'), true);
  });

  it('suppresses internal message payloads, trims whitespace-only text before summary fallback, and resolves standalone root alias on normal inbox messages', async () => {
    const { db, dbPath, tracesDir, url } = await bootOwnerRailStack('leaf-gw-p2-closure-');
    const ts = Date.now() - 5_000;
    const syncSeqs: number[] = [];
    db.inTransaction(() => {
      db.raw.prepare(`INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at) VALUES ('agent1', 'root', 'Master', NULL, NULL, 'idle', 'gemini-4-neon', '.', -1, 0, ?)`).run(ts);
      db.raw.prepare(`INSERT INTO issues (id, num, title, body, status, priority, assignee_id, parent_id, created_at, updated_at, meta) VALUES ('I881', 881, 'Root alias and trim', 'Body', 'doing', 1, 'agent1', NULL, ?, ?, '{}')`).run(ts, ts);
      db.raw.prepare(`INSERT INTO messages_meta (id, actor_id, role, kind, summary, trace_id, token_count, cost_cents, meta, created_at) VALUES ('note-secret', 'agent1', 'assistant', 'note', 'INTERNAL_NOTE_SECRET', NULL, 2, 0, '{}', ?), ('cmp-secret', 'agent1', 'system', 'compact', 'INTERNAL_COMPACT_SECRET', NULL, 5, 0, '{}', ?)`).run(ts, ts + 1);
      const insSync = db.raw.prepare(`INSERT INTO sync_actions (ts, entity_type, entity_id, op, payload) VALUES (?, ?, ?, 'upsert', ?)`);
      insSync.run(ts, 'message', 'note-secret', JSON.stringify({ kind: 'note', summary: 'INTERNAL_NOTE_SECRET' }));
      insSync.run(ts + 1, 'message', 'cmp-secret', JSON.stringify({ kind: 'compact', summary: 'INTERNAL_COMPACT_SECRET' }));

      const seq1 = Number(db.raw.prepare(`INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, read_urgency, deliver_at, drained_at, created_at) VALUES ('user', 'root', 'issue_say', 'I881', ?, 'normal', ?, ?, ?)`).run(JSON.stringify({ text: '   ', summary: 'REAL_SUMMARY_FROM_ROOT' }), ts + 10, ts + 10, ts + 10).lastInsertRowid);
      syncSeqs.push(seq1);
      insSync.run(ts + 10, 'inbox', String(seq1), JSON.stringify({ seq: seq1, targetActorId: 'user', senderId: 'root', kind: 'issue_say', refId: 'I881', text: '   ', summary: 'REAL_SUMMARY_FROM_ROOT' }));
    });

    const boot = await fetchJson(`${url}/api/bootstrap`);
    const sync = await fetchJson(`${url}/api/sync?since=0&limit=500`);
    const syncRaw = JSON.stringify(sync.body);
    assert.equal(syncRaw.includes('INTERNAL_NOTE_SECRET'), false);
    assert.equal(syncRaw.includes('INTERNAL_COMPACT_SECRET'), false);
    const syncActions = (sync.body.actions as Array<Record<string, unknown>>) ?? [];
    assert.equal(syncActions.find((a) => a.entityId === 'internal:message:note-secret')?.op, 'delete');
    assert.equal(syncActions.find((a) => a.entityId === 'internal:message:note-secret')?.payload, null);
    assert.equal(syncActions.find((a) => a.entityId === 'internal:message:cmp-secret')?.op, 'delete');
    assert.equal(syncActions.find((a) => a.entityId === 'internal:message:cmp-secret')?.payload, null);

    const bootMsg = ((boot.body.recentMessages as Array<Record<string, unknown>>) ?? []).find((m) => m.issueId === 'I881');
    const syncMsg = syncActions.find((a) => a.entityType === 'message' && a.op === 'upsert' && (a.payload as Record<string, unknown> | null)?.issueId === 'I881')?.payload as Record<string, unknown> | undefined;
    assert.ok(bootMsg && syncMsg);
    assert.deepEqual([syncMsg.senderId, syncMsg.senderName, syncMsg.role, syncMsg.text], ['agent1', 'Master', 'agent', 'REAL_SUMMARY_FROM_ROOT']);
    assert.deepEqual([syncMsg.senderId, syncMsg.senderName, syncMsg.role, syncMsg.text], [bootMsg.senderId, bootMsg.senderName, bootMsg.role, bootMsg.text]);

    const seqWsOnly = Number(db.raw.prepare(`INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, read_urgency, deliver_at, drained_at, created_at) VALUES ('user', 'root', 'issue_say', 'I881', ?, 'normal', ?, ?, ?)`).run(JSON.stringify({ text: '   ' }), ts + 20, ts + 20, ts + 20).lastInsertRowid);
    const store = new GatewayRoStore({ dbPath, tracesDir });
    cleanups.push(() => store.close());
    const [standalone, wsFallback] = toCompatSyncActions(store, [
      { seq: 999, ts: ts + 10, entity_type: 'inbox', entity_id: String(syncSeqs[0]), op: 'upsert', payload: { senderId: 'root', targetActorId: 'user', kind: 'issue_say', refId: 'I881', text: '   ', summary: 'REAL_SUMMARY_FROM_ROOT' } },
      { seq: 1000, ts: ts + 20, entity_type: 'inbox', entity_id: String(seqWsOnly), op: 'upsert', payload: { senderId: 'root', targetActorId: 'user', kind: 'issue_say', refId: 'I881', summary: 'ORIG_SYNC_SUMMARY' } },
    ]);
    assert.deepEqual([(standalone!.payload as any).senderId, (standalone!.payload as any).senderName, (standalone!.payload as any).role, (standalone!.payload as any).text], ['agent1', 'Master', 'agent', 'REAL_SUMMARY_FROM_ROOT']);
    assert.deepEqual([(wsFallback!.payload as any).senderId, (wsFallback!.payload as any).senderName, (wsFallback!.payload as any).role, (wsFallback!.payload as any).text], ['agent1', 'Master', 'agent', 'ORIG_SYNC_SUMMARY']);
  });
});

describe('Gateway + Kernel scheduled delivery and read cursors', () => {
  it('real Gateway /api/sync and SSE deliver scheduled ask at deliver_at to already-synced clients', async () => {
    const { upsertActor, createIssue, postInbox, baseUrl } = await bootOwnerRailStack('leaf-r4-b3-sync-sse-', { ssePollMs: 15 });
    await upsertActor({ id: 'root', kind: 'root', name: 'Master', status: 'idle' });
    await createIssue({ id: 'I301', title: 'Scheduled sync delivery issue', createdBy: 'user', assigneeId: 'root' });

    await postInbox({ targetActorId: 'user', senderId: 'root', kind: 'issue_say', refId: 'I301', needsReply: true, deliverAt: Date.now() + 250, payload: { text: 'Scheduled Q1: approve release window?' } });

    const preSync = await fetchJson(`${baseUrl}/api/sync?since=0&limit=100`);
    assert.equal(preSync.status, 200);
    const preCursor = Number(preSync.body.seq ?? 0);
    assert.ok(preCursor > 0);
    assert.equal(((preSync.body.actions as Array<Record<string, unknown>>) ?? []).some((a) => JSON.stringify(a).includes('Scheduled Q1')), false);

    const sseChunks: string[] = [];
    const sseUrl = new URL(`${baseUrl}/api/sync/stream?since=${preCursor}`);
    const sseReq = http.request(
      { hostname: sseUrl.hostname, port: sseUrl.port, path: sseUrl.pathname + sseUrl.search, method: 'GET', headers: { Authorization: 'Bearer owner-secret' } },
      (res) => { res.setEncoding('utf8'); res.on('data', (chunk) => sseChunks.push(chunk)); },
    );
    sseReq.end();
    cleanups.push(() => sseReq.destroy());

    await sleep(450);

    const postSync = await fetchJson(`${baseUrl}/api/sync?since=${preCursor}&limit=100`);
    assert.equal(postSync.status, 200);
    const postActions = (postSync.body.actions as Array<Record<string, unknown>>) ?? [];
    assert.ok(postActions.length >= 2);
    assert.ok(postActions.find((a) => a.entityType === 'message' && a.op === 'upsert' && JSON.stringify(a.payload).includes('Scheduled Q1')));
    const issueAction = postActions.find((a) => a.entityType === 'issue' && a.entityId === 'I301' && a.op === 'upsert');
    assert.ok(issueAction);
    const issuePayload = issueAction.payload as Record<string, unknown>;
    assert.equal(issuePayload.ownerSignal, 'needs_decision');
    assert.equal(issuePayload.hasUnseenDelayed, true);
    assert.ok(Number(issuePayload.latestUnreadSeq ?? 0) > 0);

    const sseCombined = sseChunks.join('');
    assert.ok(sseCombined.includes('Scheduled Q1') && sseCombined.includes('"I301"'));

    const bootI301 = ((await fetchJson(`${baseUrl}/api/bootstrap`)).body.openIssues as Array<Record<string, unknown>>).find((i) => i.id === 'I301');
    assert.ok(bootI301);
    assert.equal(bootI301.ownerSignal, 'needs_decision');
    assert.equal(bootI301.hasUnseenDelayed, true);
  });

  it('stale seenSeq reply and stale issue.owner_state must NOT mark newly-arrived delayed message as read', async () => {
    const { db, client, upsertActor, createIssue, postInbox } = await bootOwnerRailStack('leaf-r4-b4-stale-seen-', { ssePollMs: 15 });
    await upsertActor({ id: 'root', kind: 'root', name: 'Master', status: 'idle' });
    for (const id of ['I401', 'I402']) await createIssue({ id, title: `Delayed stale cursor ${id}`, createdBy: 'user', assigneeId: 'root' });

    const deliverAt = Date.now() + 200;
    const delayed401 = await postInbox({ targetActorId: 'user', senderId: 'root', kind: 'issue_say', refId: 'I401', deliverAt, payload: { text: 'Delayed update on I401', signal: 'notify' } });
    const normal401 = await postInbox({ targetActorId: 'user', senderId: 'root', kind: 'issue_say', refId: 'I401', payload: { text: 'Immediate message on I401', signal: 'notify' } });
    const delayed402 = await postInbox({ targetActorId: 'user', senderId: 'root', kind: 'issue_say', refId: 'I402', deliverAt, payload: { text: 'Delayed update on I402', signal: 'notify' } });
    const normal402 = await postInbox({ targetActorId: 'user', senderId: 'root', kind: 'issue_say', refId: 'I402', payload: { text: 'Immediate message on I402', signal: 'notify' } });

    await client.request({ op: 'issue.owner_state', issueId: 'I401', lastReadSeq: normal401.inboxSeq });
    await client.request({ op: 'issue.owner_state', issueId: 'I402', lastReadSeq: normal402.inboxSeq });
    await sleep(320);

    const railBefore = queryOwnerLeftRail(db.raw);
    assert.ok(railBefore.pending.some((i) => i.id === 'I401'));
    assert.ok(railBefore.pending.some((i) => i.id === 'I402'));

    await postInbox({ targetActorId: 'root', senderId: 'user', kind: 'issue_say', refId: 'I401', seenSeq: normal401.inboxSeq, payload: { text: 'Owner reply with stale pre-delivery seenSeq' } });
    await client.request({ op: 'issue.owner_state', issueId: 'I402', lastReadSeq: normal402.inboxSeq, lastReadAt: deliverAt - 50 });
    await client.request({ op: 'issue.owner_state', issueId: 'I402', lastReadSeq: normal402.inboxSeq });

    assert.equal((db.raw.prepare(`SELECT console_seen_at FROM inbox WHERE seq = ?`).get(delayed401.inboxSeq) as any).console_seen_at, null);
    assert.equal((db.raw.prepare(`SELECT console_seen_at FROM inbox WHERE seq = ?`).get(delayed402.inboxSeq) as any).console_seen_at, null);
    const railAfterStale = queryOwnerLeftRail(db.raw);
    assert.ok(railAfterStale.pending.some((i) => i.id === 'I401'));
    assert.ok(railAfterStale.pending.some((i) => i.id === 'I402'));

    await client.request({ op: 'issue.owner_state', issueId: 'I402', lastReadSeq: delayed402.inboxSeq });
    assert.ok((db.raw.prepare(`SELECT console_seen_at FROM inbox WHERE seq = ?`).get(delayed402.inboxSeq) as any).console_seen_at !== null);
    assert.equal((db.raw.prepare(`SELECT last_read_seq FROM owner_issue_state WHERE issue_id = 'I402'`).get() as any).last_read_seq, normal402.inboxSeq);
    assert.ok(queryOwnerLeftRail(db.raw).recent.some((i) => i.id === 'I402'));
  });

  it('cross-sender dedup preserves timer, conditional ask latches exposure, and warm /api/issues cache expires at deliver_at', async () => {
    const { db, upsertActor, createIssue, postInbox, url } = await bootOwnerRailStack('leaf-r3-f01-f02-');
    await upsertActor({ id: 'root', kind: 'root', name: 'Master', status: 'idle' });
    await upsertActor({ id: 'projA', kind: 'worker', name: 'ProjA', parentId: 'root', status: 'idle' });
    await upsertActor({ id: 'projB', kind: 'worker', name: 'ProjB', parentId: 'root', status: 'idle' });
    await upsertActor({ id: 'worker-cond', kind: 'worker', name: 'CondWorker', parentId: 'root', status: 'idle' });

    await createIssue({ id: 'I10', title: 'Cross-sender dedup timer', assigneeId: 'projA' });
    await postInbox({ targetActorId: 'user', senderId: 'projA', kind: 'issue_say', refId: 'I10', needsReply: true, deliverAt: Date.now() + 220, dedupKey: 'shared-key', payload: { text: 'Scheduled Q1 from projA' } });
    await postInbox({ targetActorId: 'user', senderId: 'projB', kind: 'message', dedupKey: 'shared-key', payload: { text: 'Unrelated msg from projB with same dedupKey' } });

    const i10Before = ((await fetchJson(`${url}/api/issues?state=open`)).body.issues as Array<Record<string, unknown>>).find((i) => i.id === 'I10');
    assert.equal(i10Before?.ownerSignal, 'quiet');

    await waitFor(async () => (((await fetchJson(`${url}/api/issues/owner-rail`)).body.pending as Array<Record<string, unknown>>) ?? []).some((p) => p.id === 'I10' && Number(p.openRequestCount) === 1));
    assert.equal(((await fetchJson(`${url}/api/issues?state=open`)).body.issues as Array<Record<string, unknown>>).find((i) => i.id === 'I10')?.ownerSignal, 'needs_decision');

    await createIssue({ id: 'I11', title: 'Conditional ask issue', assigneeId: 'projA' });
    await postInbox({ targetActorId: 'user', senderId: 'projA', kind: 'issue_say', refId: 'I11', needsReply: true, when: 'agent_idle:worker-cond', payload: { text: 'Conditional Q1 once worker-cond is idle' } });
    await waitFor(async () => Boolean((db.raw.prepare(`SELECT owner_exposed_at FROM issues WHERE id = 'I11'`).get() as any)?.owner_exposed_at !== null));
    assert.ok((((await fetchJson(`${url}/api/issues/owner-rail`)).body.pending as Array<Record<string, unknown>>) ?? []).some((p) => p.id === 'I11' && Number(p.openRequestCount) === 1));
  });

  it('hides future & pre-due-drained asks across /api/{sync,feed,bootstrap,replies/unseen}, queryIssueDetail, RPC list, and rejects premature resolve', async () => {
    const { db, client, upsertActor, createIssue, postInbox, url } = await bootOwnerRailStack('leaf-r3-f03-');
    await upsertActor({ id: 'root', kind: 'root', name: 'Master', status: 'idle' });
    await createIssue({ id: 'I20', title: 'Future visibility test', assigneeId: 'root', createdBy: 'user' });

    const futureText = 'SECRET_FUTURE_ASK_BODY_9911';
    const posted = await postInbox({ targetActorId: 'user', senderId: 'root', kind: 'issue_say', refId: 'I20', needsReply: true, deliverAt: Date.now() + 60_000, payload: { text: futureText } });

    const assertAllHidden = async (phase: string) => {
      assert.equal(JSON.stringify((await fetchJson(`${url}/api/sync?since=0&limit=500`)).body).includes(futureText), false, `${phase}: sync`);
      assert.equal(JSON.stringify((await fetchJson(`${url}/api/feed`)).body).includes(futureText), false, `${phase}: feed`);
      const boot = await fetchJson(`${url}/api/bootstrap`);
      assert.equal(JSON.stringify(boot.body).includes(futureText), false, `${phase}: bootstrap`);
      assert.equal((boot.body.openIssues as Array<Record<string, unknown>>).find((i) => i.id === 'I20')?.latestUnreadSeq, 0);
      assert.equal(JSON.stringify((await fetchJson(`${url}/api/issues/I20`)).body).includes(futureText), false);
      assert.equal(JSON.stringify(queryIssueDetail(db.raw, 'I20', 20)?.replies ?? []).includes(futureText), false);
      assert.equal(((await client.request({ op: 'issue.request.list', issueId: 'I20', openOnly: true })) as unknown[]).length, 0);
      assert.equal((await fetchJson(`${url}/api/issues/I20/requests/resolve`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ requestRef: 'Q1', reason: 'answered' }) })).status, 404);
    };

    await assertAllHidden('before_due');
    const timers = await fetchJson(`${url}/api/timers`);
    assert.equal(timers.status, 200);
    assert.equal(JSON.stringify(timers.body).includes(futureText), false);
    assert.equal((await fetchJson(`${url}/api/timers/inbox:${posted.inboxSeq}/cancel`, { method: 'POST' })).status, 404);

    await client.request({ op: 'inbox.drain', seqs: [posted.inboxSeq] });
    await assertAllHidden('after_pre_due_drain');
  });

  it('delayed hole projects Console red-dot (hasUnseenDelayed) and Owner reply without seenSeq does not clear it', async () => {
    const { db, upsertActor, createIssue, postInbox, url } = await bootOwnerRailStack('leaf-r3-f04-');
    await upsertActor({ id: 'root', kind: 'root', name: 'Master', status: 'idle' });
    await createIssue({ id: 'I30', title: 'Delayed hole issue', assigneeId: 'root', createdBy: 'user' });

    const delayed = await postInbox({ targetActorId: 'user', senderId: 'root', kind: 'issue_say', refId: 'I30', deliverAt: Date.now() + 200, payload: { text: 'Delayed message (lower seq)' } });
    const immediate = await postInbox({ targetActorId: 'user', senderId: 'root', kind: 'issue_say', refId: 'I30', payload: { text: 'Immediate message (higher seq)' } });
    assert.ok(delayed.inboxSeq < immediate.inboxSeq);

    assert.equal((await fetchJson(`${url}/api/issues/I30/read`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ lastReadSeq: immediate.inboxSeq }) })).status, 200);
    await waitFor(async () => (((await fetchJson(`${url}/api/issues/owner-rail`)).body.pending as Array<Record<string, unknown>>) ?? []).some((p) => p.id === 'I30'));

    const detail1 = await fetchJson(`${url}/api/issues/I30`);
    assert.equal(detail1.body.lastReadSeq, immediate.inboxSeq);
    assert.equal(detail1.body.latestUnreadSeq, delayed.inboxSeq);
    assert.equal(detail1.body.hasUnseenDelayed, true);

    assert.equal((await fetchJson(`${url}/api/issues/I30/say`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: 'Replying without seenSeq' }) })).status, 200);
    assert.equal((db.raw.prepare(`SELECT console_seen_at FROM inbox WHERE seq = ?`).get(delayed.inboxSeq) as any).console_seen_at, null);
    assert.ok((((await fetchJson(`${url}/api/issues/owner-rail`)).body.pending as Array<Record<string, unknown>>) ?? []).some((p) => p.id === 'I30'));
    assert.equal((await fetchJson(`${url}/api/issues/I30`)).body.hasUnseenDelayed, true);

    await fetchJson(`${url}/api/issues/I30/read`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ lastReadSeq: immediate.inboxSeq }) });
    assert.equal((await fetchJson(`${url}/api/issues/I30`)).body.hasUnseenDelayed, true);

    await fetchJson(`${url}/api/issues/I30/read`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ lastReadSeq: delayed.inboxSeq }) });
    const detailCleared = await fetchJson(`${url}/api/issues/I30`);
    assert.equal(detailCleared.body.hasUnseenDelayed, undefined);
    assert.equal(detailCleared.body.lastReadSeq, immediate.inboxSeq);
  });

  it('read and reply keep unseen messages unread without querying a second cursor table', async (t) => {
    const { db, upsertActor, createIssue, postInbox, url } = await bootOwnerRailStack('leaf-owner-read-');
    await upsertActor({ id: 'root', kind: 'root', name: 'Master', status: 'idle' });
    await createIssue({ id: 'I50', title: 'Read cursor', assigneeId: 'root', createdBy: 'user' });
    const msg = { targetActorId: 'user', senderId: 'root', kind: 'issue_say', refId: 'I50' };
    const first = await postInbox({ ...msg, payload: { text: 'Read this' } });
    const second = await postInbox({ ...msg, payload: { text: 'New update' } });

    // Catch even failed prepare attempts that a write handler might silently ignore.
    const prepare = t.mock.method(db.raw, 'prepare');
    assert.equal((await jsonReq(url, 'POST', '/api/issues/I50/read', { lastReadSeq: first.inboxSeq })).status, 200);
    assert.equal((await jsonReq(url, 'POST', '/api/issues/I50/say', { text: 'Reply', seenSeq: first.inboxSeq })).status, 200);
    assert.ok(!prepare.mock.calls.some(({ arguments: [sql] }) => sql.includes('owner_read_checkpoints')));
    assert.equal(db.raw.prepare("SELECT last_read_seq FROM owner_issue_state WHERE issue_id = 'I50'").get()?.last_read_seq, first.inboxSeq);
    const seen = db.raw.prepare('SELECT console_seen_at FROM inbox WHERE seq = ?');
    assert.ok(seen.get(first.inboxSeq)?.console_seen_at);
    assert.equal(seen.get(second.inboxSeq)?.console_seen_at, null);
  });

  it('reading keeps a request open while same-key replacement clears it', async () => {
    const { client, upsertActor, createIssue, postInbox, url } = await bootOwnerRailStack('leaf-r3-f08-');
    await upsertActor({ id: 'root', kind: 'root', name: 'Master', status: 'idle' });

    await createIssue({ id: 'I60', title: 'Field-only needs_decision', assigneeId: 'root' });
    await client.request({ op: 'issue.update', issue: { id: 'I60', ownerSignal: 'needs_decision' } });
    assert.equal((await fetchJson(`${url}/api/issues/I60`)).body.ownerSignal, 'needs_decision');

    await fetchJson(`${url}/api/issues/I60/read`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ lastReadAt: Date.now() + 10 }) });
    assert.equal((await fetchJson(`${url}/api/issues/I60`)).body.ownerSignal, 'needs_decision');
    assert.equal(((await fetchJson(`${url}/api/issues?state=open`)).body.issues as Array<Record<string, unknown>>).find((i) => i.id === 'I60')?.ownerSignal, 'needs_decision');

    await createIssue({ id: 'I61', title: 'Same-key replacement', assigneeId: 'root' });
    await postInbox({ targetActorId: 'user', senderId: 'root', kind: 'issue_say', refId: 'I61', needsReply: true, dedupKey: 'k-replace', payload: { text: 'Original Q1 ask' } });
    const replacement = await postInbox({ targetActorId: 'user', senderId: 'root', kind: 'issue_say', refId: 'I61', dedupKey: 'k-replace', ownerSignal: 'notify', payload: { text: 'Ordinary update replacing Q1' } });
    await fetchJson(`${url}/api/issues/I61/read`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ lastReadSeq: replacement.inboxSeq }) });
    assert.notEqual((await fetchJson(`${url}/api/issues/I61`)).body.ownerSignal, 'needs_decision');
  });

  it('empty PUT reclose strips obsolete meta.result and /api/sync keeps empty-text issue.closed events', async () => {
    const { upsertActor, createIssue, url } = await bootOwnerRailStack('leaf-r3-f16-f18-');
    await upsertActor({ id: 'root', kind: 'root', name: 'Master', status: 'idle' });
    await createIssue({ id: 'I80', title: 'Empty reclose test', assigneeId: 'root', createdBy: 'user' });

    await fetchJson(`${url}/api/issues/I80/close`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ status: 'done', summary: 'First close summary' }) });
    await fetchJson(`${url}/api/issues/I80/reopen`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({}) });
    const sinceSeq = Number((await fetchJson(`${url}/api/sync?since=0&limit=500`)).body.seq ?? 0);

    assert.equal((await fetchJson(`${url}/api/issues/I80`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ status: 'done', closeSummary: '' }) })).status, 200);
    const detail = await fetchJson(`${url}/api/issues/I80`);
    assert.equal(detail.body.result, undefined);
    assert.equal((detail.body.meta as Record<string, unknown> | undefined)?.result, undefined);

    const actions = ((await fetchJson(`${url}/api/sync?since=${sinceSeq}&limit=500`)).body.actions as Array<Record<string, unknown>>) ?? [];
    assert.ok(actions.find((a) => a.entityType === 'message' && (a.payload as Record<string, unknown> | null)?.kind === 'issue.closed' && (a.payload as Record<string, unknown> | null)?.issueId === 'I80'));
  });

  it('/api/issues/owner-rail bounds closed history while keeping pending/active/starred, caches >512KiB payloads across internal churn, and sync emits ownerExposedAt', async () => {
    const { db, gateway, upsertActor, url } = await bootOwnerRailStack('leaf-i4865-rail-');
    await upsertActor({ id: 'root', kind: 'root', name: 'Master', status: 'idle' });
    await upsertActor({ id: 'worker1', kind: 'worker', name: 'W1', status: 'idle' });

    const now = Date.now() - 1_000_000;
    const longTitle = 'A'.repeat(240);
    db.inTransaction(() => {
      const insIssue = db.raw.prepare(
        `INSERT INTO issues (id, num, title, body, status, priority, assignee_id, created_by, created_at, updated_at, owner_exposed_at, meta)
         VALUES (?, ?, ?, '', ?, 2, 'root', ?, ?, ?, ?, '{}')`,
      );
      const insInbox = db.raw.prepare(
        `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, read_urgency, deliver_at, drained_at, created_at)
         VALUES (?, ?, ?, ?, ?, 'normal', ?, ?, ?)`,
      );
      const insReq = db.raw.prepare(
        `INSERT INTO owner_requests (inbox_seq, issue_id, request_num, sender_id, summary, created_at)
         VALUES (?, ?, 1, 'root', 'Need confirmation', ?)`,
      );
      const insState = db.raw.prepare(
        `INSERT INTO owner_issue_state (issue_id, last_read_seq, last_read_at, manual_unread, starred, tab_seen_json, updated_at)
         VALUES (?, 0, 0, 0, ?, '{}', ?)`,
      );
      const insClose = db.raw.prepare(
        `INSERT INTO issue_close_events (issue_id, status, summary, closed_by, created_at)
         VALUES (?, 'done', ?, 'root', ?)`,
      );

      // 3 pending issues
      for (let i = 1; i <= 3; i += 1) {
        const ts = now + i * 10;
        insIssue.run(`I${i}`, i, `Pending ${i}`, 'doing', 'user', ts, ts, ts);
        const seq = Number(insInbox.run('user', 'root', 'issue_say', `I${i}`, '{"text":"Please confirm"}', ts, ts, ts).lastInsertRowid);
        insReq.run(seq, `I${i}`, ts);
      }
      // 4 active non-closed recent issues (read)
      for (let i = 4; i <= 7; i += 1) {
        const ts = now + i * 10;
        insIssue.run(`I${i}`, i, `Active Recent ${i}`, 'doing', 'user', ts, ts, ts);
      }
      // 2 oldest starred closed issues (must NEVER be truncated even when 650 newer closed issues exist)
      for (let i = 8; i <= 9; i += 1) {
        const ts = now + i * 10;
        insIssue.run(`I${i}`, i, `Starred Old ${i}`, 'done', 'user', ts, ts, ts);
        insState.run(`I${i}`, 1, ts);
        insClose.run(`I${i}`, `Starred summary ${i}`, ts);
      }
      // 650 newer closed issues (>512 KiB when includeAllClosed=1)
      for (let i = 10; i <= 659; i += 1) {
        const ts = now + i * 100;
        insIssue.run(`I${i}`, i, `Closed ${i} ${longTitle}`, 'done', 'user', ts, ts, ts);
        insClose.run(`I${i}`, `Summary ${i} ${longTitle}`, ts);
      }
      // 1 unexposed internal issue
      insIssue.run('I9999', 9999, 'Internal Unexposed', 'doing', 'worker1', now + 900_000, now + 900_000, null);
      db.appendSyncAction('issue', 'I9999', 'upsert', {}, now + 900_000);
      db.appendSyncAction('issue', 'I1', 'upsert', {}, now + 900_001);
    });

    // Default bounded response: all 3 pending + 4 active + 2 starred + 200 newest closed = 206 recent, hasMoreRecent=true
    const bounded = await fetchJson(`${url}/api/issues/owner-rail`);
    assert.equal(bounded.status, 200);
    const pending = bounded.body.pending as Array<{ id: string }>;
    const recent = bounded.body.recent as Array<{ id: string; starred: boolean }>;
    const counts = bounded.body.counts as { pending: number; recent: number; totalExposed: number };
    assert.equal(pending.length, 3);
    assert.equal(recent.length, 206);
    assert.equal(bounded.body.hasMoreRecent, true);
    assert.equal(counts.totalExposed, 659);
    assert.equal(counts.recent, 656);
    assert.ok(recent.some((it) => it.id === 'I8' && it.starred), 'Old starred closed issue I8 must be preserved');
    assert.ok(recent.some((it) => it.id === 'I9' && it.starred), 'Old starred closed issue I9 must be preserved');
    for (let i = 4; i <= 7; i += 1) {
      assert.ok(recent.some((it) => it.id === `I${i}`), `Active issue I${i} must be preserved`);
    }

    // Explicit paging with limitClosedRecent & offsetRecent
    const page2 = await fetchJson(`${url}/api/issues/owner-rail?limitClosedRecent=50&offsetRecent=10`);
    assert.equal(page2.status, 200);
    assert.equal((page2.body.recent as Array<unknown>).length, 50);
    assert.equal(page2.body.hasMoreRecent, true);

    // Large >512 KiB includeAllClosed=1 payload MUST cache cleanly (0 recomputations across internal churn)
    const store = (gateway as unknown as { store: { getOwnerLeftRail: (...args: unknown[]) => unknown } }).store;
    const origRail = store.getOwnerLeftRail.bind(store);
    let railComputes = 0;
    store.getOwnerLeftRail = (...args: unknown[]) => {
      railComputes += 1;
      return origRail(...args);
    };

    const authHeaders = { Authorization: 'Bearer owner-secret' };
    const full1 = await fetch(`${url}/api/issues/owner-rail?includeAllClosed=1`, { headers: authHeaders });
    assert.equal(full1.status, 200);
    const full1Text = await full1.text();
    assert.ok(Buffer.byteLength(full1Text, 'utf8') > 512 * 1024, 'Expected includeAllClosed payload to exceed 512 KiB');
    const etag = full1.headers.get('etag');
    assert.ok(etag);
    assert.equal(railComputes, 1);

    const handledBeforeInternal = await fetch(`${url}/api/issues?state=handled&limit=50`, { headers: authHeaders });
    assert.equal(handledBeforeInternal.status, 200);
    const handledEtag = handledBeforeInternal.headers.get('etag');
    assert.ok(handledEtag);
    const handledBeforeInternalJson = await handledBeforeInternal.json() as {
      at: number;
      counts: { open: number; closed: number };
    };

    // Large pure-internal batches must NOT invalidate owner-rail cache. This covers the
    // historical 64-inbox / 50-issue threshold failure mode.
    db.inTransaction(() => {
      const insInternal = db.raw.prepare(
        `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, read_urgency, deliver_at, drained_at, created_at)
         VALUES ('worker1', 'root', 'message', 'I9999', '{"text":"internal"}', 'normal', ?, ?, ?)`,
      );
      for (let i = 0; i < 70; i += 1) {
        const ts = now + 950_000 + i;
        const seq = Number(insInternal.run(ts, ts, ts).lastInsertRowid);
        db.appendSyncAction('inbox', String(seq), 'upsert', {}, ts);
      }
      for (let i = 0; i < 55; i += 1) {
        const ts = now + 951_000 + i;
        db.raw.prepare(`UPDATE issues SET title = ?, updated_at = ? WHERE id = 'I9999'`).run(`Internal Updated ${i}`, ts);
        db.appendSyncAction('issue', 'I9999', 'upsert', {}, ts);
      }
    });

    const full2 = await fetch(`${url}/api/issues/owner-rail?includeAllClosed=1`, {
      headers: { ...authHeaders, 'If-None-Match': etag },
    });
    assert.equal(full2.status, 304);
    assert.equal(railComputes, 1, 'Expected >512 KiB owner-rail response to remain cached across internal writes');

    const handledAfterInternal = await fetch(`${url}/api/issues?state=handled&limit=50`, {
      headers: { ...authHeaders, 'If-None-Match': handledEtag },
    });
    assert.equal(handledAfterInternal.status, 200, 'handled page must refresh its global summary across internal churn');
    const handledAfterInternalJson = await handledAfterInternal.json() as {
      at: number;
      counts: { open: number; closed: number };
    };
    assert.ok(handledAfterInternalJson.at > handledBeforeInternalJson.at, 'handled page must refresh its global sync watermark');
    assert.deepEqual(handledAfterInternalJson.counts, handledBeforeInternalJson.counts, 'internal updates do not change issue counts');

    // Updating an exposed issue MUST invalidate immediately
    db.inTransaction(() => {
      db.raw.prepare(`UPDATE issues SET title = 'Pending 1 Updated', updated_at = ? WHERE id = 'I1'`).run(now + 960_000);
      db.appendSyncAction('issue', 'I1', 'upsert', {}, now + 960_000);
    });
    const full3 = await fetch(`${url}/api/issues/owner-rail?includeAllClosed=1`, {
      headers: { ...authHeaders, 'If-None-Match': etag },
    });
    assert.equal(full3.status, 200);
    assert.equal(railComputes, 2);

    // Verify /api/sync emits ownerExposedAt (null for internal unexposed, number for exposed)
    const syncRes = await fetchJson(`${url}/api/sync?since=0&limit=500`);
    const syncActions = (syncRes.body.actions as Array<{ entityType: string; entityId: string; payload: Record<string, unknown> | null }>) ?? [];
    const internalAction = syncActions.find((a) => a.entityType === 'issue' && a.entityId === 'I9999');
    const exposedAction = syncActions.find((a) => a.entityType === 'issue' && a.entityId === 'I1');
    assert.equal(internalAction?.payload?.ownerExposedAt, null);
    assert.equal(typeof exposedAction?.payload?.ownerExposedAt, 'number');
  });

  it('handled issue-list cache follows the effective status filter and global summary freshness', async () => {
    const { baseUrl, upsertActor, createIssue } = await bootOwnerRailStack('leaf-i5395-issues-cache-');
    await upsertActor({ id: 'agent1', kind: 'root', name: 'Master', status: 'idle' });

    type IssueListPayload = {
      at: number;
      counts: { open: number; closed: number };
      total: number;
      issues: Array<{ id: string }>;
    };
    const handledBefore = await fetchJson<IssueListPayload>(`${baseUrl}/api/issues?state=handled&limit=50`);
    const todoBefore = await fetchJson<IssueListPayload>(`${baseUrl}/api/issues?state=handled&status=todo&limit=50`);
    assert.equal(handledBefore.status, 200);
    assert.equal(todoBefore.status, 200);
    assert.equal(todoBefore.body.total, 0);
    const handledBeforeEtag = handledBefore.headers.get('etag');
    const todoBeforeEtag = todoBefore.headers.get('etag');
    assert.ok(handledBeforeEtag);
    assert.ok(todoBeforeEtag);

    const created = await createIssue({
      title: 'Internal todo created after cache warmup',
      status: 'todo',
      createdBy: 'agent1',
      assigneeId: 'agent1',
    });

    const handledAfter = await fetchJson<IssueListPayload>(`${baseUrl}/api/issues?state=handled&limit=50`, {
      headers: { 'If-None-Match': handledBeforeEtag },
    });
    const todoAfter = await fetchJson<IssueListPayload>(`${baseUrl}/api/issues?state=handled&status=todo&limit=50`, {
      headers: { 'If-None-Match': todoBeforeEtag },
    });
    assert.equal(handledAfter.status, 200, 'global at/open summary must not remain cached after internal issue creation');
    assert.equal(todoAfter.status, 200, 'status=todo must use its effective filter freshness');
    assert.ok(handledAfter.body.at > handledBefore.body.at);
    assert.equal(handledAfter.body.counts.open, handledBefore.body.counts.open + 1);
    assert.equal(todoAfter.body.total, 1);
    assert.ok(todoAfter.body.issues.some((issue) => issue.id === created.id));
  });

  it('getOwnerRailFreshnessToken & getHumanArtifactsFreshnessToken use strictly O(1) sync_actions/B-tree edge seeks with zero table scans across background churn', async () => {
    const dir = makeTmpDir('leaf-i5192-freshness-');
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const dbPath = path.join(dir, 'state.db');
    const tracesDir = path.join(dir, 'traces');
    fs.mkdirSync(tracesDir, { recursive: true });

    const kdb = openKernelDb(dbPath);
    cleanups.push(() => kdb.close());
    const roStore = new GatewayRoStore({ dbPath, tracesDir });
    cleanups.push(() => roStore.close());

    const now = Date.now() - 100_000;
    let workerInboxSeq = 0;
    let userInboxSeq = 0;
    kdb.inTransaction(() => {
      kdb.raw
        .prepare(`INSERT INTO actors (id, name, kind, status, updated_at) VALUES ('root', 'Master', 'root', 'idle', ?), ('w1', 'W1', 'worker', 'running', ?)`)
        .run(now, now);
      const insIssue = kdb.raw.prepare(
        `INSERT INTO issues (id, num, title, body, status, priority, assignee_id, created_by, created_at, updated_at, owner_exposed_at, meta)
         VALUES (?, ?, ?, ?, 'doing', 2, 'root', ?, ?, ?, ?, '{}')`,
      );
      insIssue.run('I1', 1, 'Exposed With Artifact', 'See ![[deliverables/I1/report.html]]', 'user', now, now, now);
      insIssue.run('I2', 2, 'Exposed Plain', 'No deliverable', 'user', now, now, now);
      insIssue.run('I3', 3, 'Internal Worker Issue', 'Internal only', 'w1', now, now, null);

      kdb.raw
        .prepare(
          `INSERT INTO deliverables (source_kind, source_id, file_n, file_path, file_name, file_format, file_role, message_id, from_actor, at, from_feed, human_exposed_at, removed_from_source)
           VALUES ('issue', 'I1', 1, 'deliverables/I1/report.html', 'report.html', 'html', 'embed', 'body:I1', 'root', ?, 0, ?, 0)`,
        )
        .run(now, now);

      const insInbox = kdb.raw.prepare(
        `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, read_urgency, deliver_at, drained_at, console_seen_at, created_at)
         VALUES (?, ?, 'issue_say', ?, '{"text":"msg"}', 'normal', ?, ?, NULL, ?)`,
      );
      userInboxSeq = Number(insInbox.run('user', 'root', 'I1', now, now, now).lastInsertRowid);
      workerInboxSeq = Number(insInbox.run('w1', 'root', 'I3', now, null, now).lastInsertRowid);

      kdb.raw
        .prepare(`INSERT INTO owner_requests (inbox_seq, issue_id, request_num, sender_id, summary, created_at) VALUES (?, 'I1', 1, 'root', 'Confirm?', ?)`)
        .run(userInboxSeq, now);
      kdb.raw
        .prepare(`INSERT INTO owner_issue_state (issue_id, last_read_seq, last_read_at, manual_unread, starred, tab_seen_json, updated_at) VALUES ('I1', 0, 0, 0, 0, '{}', ?)`)
        .run(now);
      kdb.appendSyncAction('issue', 'I1', 'upsert', {}, now);
      kdb.appendSyncAction('inbox', String(userInboxSeq), 'upsert', {}, now);
      kdb.appendSyncAction('inbox', String(workerInboxSeq), 'upsert', {}, now);
    });

    // Capture every SQL SELECT prepared on a dedicated read-only handle and assert zero table/index SCANs
    const executedSqls: Array<{ sql: string; params: unknown[] }> = [];
    const origPrepare = roStore.db.prepare.bind(roStore.db);
    const proxyDb = new Proxy(roStore.db, {
      get(target, prop, receiver) {
        if (prop === 'prepare') {
          return (sql: string) => {
            const stmt = origPrepare(sql);
            if (!/^SELECT\b/i.test(sql.trim())) return stmt;
            return new Proxy(stmt, {
              get(stTarget, stProp) {
                if (stProp === 'get' || stProp === 'all') {
                  return (...params: unknown[]) => {
                    executedSqls.push({ sql, params });
                    return (stTarget[stProp] as (...a: unknown[]) => unknown).apply(stTarget, params);
                  };
                }
                const val = Reflect.get(stTarget, stProp, stTarget);
                return typeof val === 'function' ? val.bind(stTarget) : val;
              },
            });
          };
        }
        const v = Reflect.get(target, prop, receiver);
        return typeof v === 'function' ? v.bind(target) : v;
      },
    });

    const railT0 = getOwnerRailFreshnessToken(proxyDb);
    const artT0 = getHumanArtifactsFreshnessToken(proxyDb);

    // 1. Unrelated background writes (messages_meta, actors, view_entries, internal worker inbox post+drain, unexposed issue update)
    kdb.inTransaction(() => {
      for (let i = 0; i < 20; i += 1) {
        const ts = now + 1_000 + i;
        kdb.raw
          .prepare(`INSERT INTO messages_meta (id, actor_id, role, kind, summary, created_at, meta) VALUES (?, 'w1', 'assistant', 'assistant', 'step', ?, '{}')`)
          .run(`msg-bg-${i}`, ts);
        kdb.appendSyncAction('message', `msg-bg-${i}`, 'upsert', {}, ts);
      }
      kdb.raw.prepare(`UPDATE actors SET updated_at = ? WHERE id = 'w1'`).run(now + 2_000);
      kdb.appendSyncAction('actor', 'w1', 'upsert', {}, now + 2_000);

      // Worker drains its existing internal inbox row + receives a new internal inbox row
      kdb.raw.prepare(`UPDATE inbox SET drained_at = ? WHERE seq = ?`).run(now + 2_100, workerInboxSeq);
      kdb.appendSyncAction('inbox', String(workerInboxSeq), 'event', { drained: 1 }, now + 2_100);
      const nextWorkerSeq = Number(
        kdb.raw
          .prepare(
            `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, read_urgency, deliver_at, drained_at, created_at)
             VALUES ('w1', 'root', 'message', 'I3', '{"text":"internal"}', 'normal', ?, ?, ?)`,
          )
          .run(now + 2_200, now + 2_200, now + 2_200).lastInsertRowid,
      );
      kdb.appendSyncAction('inbox', String(nextWorkerSeq), 'upsert', {}, now + 2_200);

      // Internal unexposed issue update
      kdb.raw.prepare(`UPDATE issues SET title = 'Internal v2', updated_at = ? WHERE id = 'I3'`).run(now + 2_300);
      kdb.appendSyncAction('issue', 'I3', 'upsert', {}, now + 2_300);
    });

    assert.equal(getOwnerRailFreshnessToken(proxyDb), railT0, 'Owner-rail token must ignore unrelated churn');
    assert.equal(getHumanArtifactsFreshnessToken(proxyDb), artT0, 'Artifacts token must ignore unrelated churn');

    // Verify EVERY executed SELECT in both freshness tokens (excluding one-time sqlite_master schema probes)
    // has zero table or covering-index SCANs
    for (const { sql, params } of executedSqls) {
      const plan = kdb.raw
        .prepare(`EXPLAIN QUERY PLAN ${sql}`)
        .all(...(params as Array<string | number | null>)) as Array<{ detail: string }>;
      for (const row of plan) {
        const detail = row.detail.trim();
        if (/^SCAN (?:CONSTANT ROW|sqlite_master)\b/i.test(detail)) continue;
        assert.doesNotMatch(
          detail,
          /\bSCAN\b/i,
          `Freshness token query must be O(1) SEARCH (zero SCAN), got "${detail}" for SQL:\n${sql}`,
        );
      }
    }

    // Pure messages_meta churn executes ONLY the single O(1) stmtProbe per token call (zero delta queries, zero scans)
    executedSqls.length = 0;
    kdb.inTransaction(() => {
      kdb.raw
        .prepare(`INSERT INTO messages_meta (id, actor_id, role, kind, summary, created_at, meta) VALUES ('msg-only-1', 'w1', 'assistant', 'assistant', 'step', ?, '{}')`)
        .run(now + 2_500);
      kdb.appendSyncAction('message', 'msg-only-1', 'upsert', {}, now + 2_500);
    });
    assert.equal(getOwnerRailFreshnessToken(proxyDb), railT0);
    assert.equal(getHumanArtifactsFreshnessToken(proxyDb), artT0);
    const tableQueries = executedSqls.filter((q) => /\bFROM\b/i.test(q.sql));
    assert.equal(tableQueries.length, 2, 'Pure messages_meta churn must run strictly 1 O(1) probe query per token call');

    // 2. Non-artifact exposed issue I2 update invalidates owner-rail ONLY, leaving artifacts token warm
    kdb.inTransaction(() => {
      kdb.raw.prepare(`UPDATE issues SET title = 'Exposed Plain v2', updated_at = ? WHERE id = 'I2'`).run(now + 3_000);
      kdb.appendSyncAction('issue', 'I2', 'upsert', {}, now + 3_000);
    });
    const railT1 = getOwnerRailFreshnessToken(proxyDb);
    assert.notEqual(railT1, railT0, 'Exposed issue update must invalidate owner-rail token');
    assert.equal(getHumanArtifactsFreshnessToken(proxyDb), artT0, 'Artifact-free issue update must keep artifacts token warm');

    // 3. owner_issue_state starred toggle (emits issue event sync_action) invalidates owner-rail
    kdb.inTransaction(() => {
      kdb.raw.prepare(`UPDATE owner_issue_state SET starred = 1, updated_at = ? WHERE issue_id = 'I1'`).run(now + 4_000);
      kdb.appendSyncAction('issue', 'I1', 'event', { action: 'owner_state' }, now + 4_000);
    });
    const railT2 = getOwnerRailFreshnessToken(proxyDb);
    const artT1 = getHumanArtifactsFreshnessToken(proxyDb);
    assert.notEqual(railT2, railT1, 'owner_issue_state mutation must invalidate owner-rail token');
    assert.notEqual(artT1, artT0, 'Artifact-bearing issue event must invalidate artifacts token');

    // 4. Marking user inbox console_seen_at (emits inbox event sync_action) invalidates both
    kdb.inTransaction(() => {
      kdb.raw.prepare(`UPDATE inbox SET console_seen_at = ? WHERE seq = ?`).run(now + 5_000, userInboxSeq);
      kdb.appendSyncAction('inbox', String(userInboxSeq), 'event', { seen: 1, seqs: [userInboxSeq] }, now + 5_000);
    });
    const railT3 = getOwnerRailFreshnessToken(proxyDb);
    const artT2 = getHumanArtifactsFreshnessToken(proxyDb);
    assert.notEqual(railT3, railT2, 'Marking user inbox seen must invalidate owner-rail token');
    assert.notEqual(artT2, artT1, 'Owner inbox event must invalidate artifacts token');

    // 5. Resolving open owner_request invalidates both
    kdb.inTransaction(() => {
      kdb.raw.prepare(`UPDATE owner_requests SET resolved_at = ?, resolved_reason = 'answered' WHERE inbox_seq = ?`).run(now + 6_000, userInboxSeq);
      kdb.appendSyncAction('issue', 'I1', 'event', { action: 'request_resolved' }, now + 6_000);
    });
    const railT4 = getOwnerRailFreshnessToken(proxyDb);
    const artT3 = getHumanArtifactsFreshnessToken(proxyDb);
    assert.notEqual(railT4, railT3);
    assert.notEqual(artT3, artT2);
  });
});
